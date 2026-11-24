// electron/tests/agent/dispatch-result-shape.test.ts
//
// 单回合应答模型 P1 Task 2（设计 2026-11-24 §6.2）：派发等待统一为带状态的 resolve。
//
// 变更前：只有 completed 回执 resolve（仅 body + toolCallsUsed），failed / needs_input
// 回执 reject——回执的真实状态在等待层丢失，只能靠异常文案传递。
// 变更后：终态回执（completed / failed / needs_input / cancelled）一律 resolve 为
// DispatchReply{ status, body, toolCallsUsed }；队长可见的成功 / 失败映射后移到
// replyToToolResult（文案不变）；等待返回即入回执缓存 chainReceipts（后续任务的
// wait_chains 准入 / 周期同步依赖它）。
//
// 驱动方式（momo-test-rules 保真度）：dispatch-wait / runtime-entry 全部真实实现，
// 真实 SQLite + 真实 session_members 行（会话边界校验）；mock 只落进程边界
// （process.send 收集内部事件、llm-provider）。
//   - 经真实 executeDispatch 的用例：task_id 由真实 buildDispatchMessage 生成。
//   - 需要固定 taskId 的用例：经 waitForTaskReply 直接注册——它是 executeDispatch
//     内部调用的同一个注册函数、同一实参形态（见 registerWaitForTest）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';

// 必须在 import runtime-entry 之前 mock（vi.mock 会被 hoist）——同 runtime-orchestration-tools.test.ts
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import {
  executeDispatch,
  handleTaskReply,
  resolveCycleInject,
  resolveCycleEnded,
  applyCycleContext,
  applyCycleClosed,
  waitForTaskReply,
  replyToToolResult,
  getCachedReceipt,
  clearCachedReceipt,
  __resetCycleStateForTest,
  WAIT_RECEIPTS_CAP,
  type DispatchReply,
} from '../../src/main/agent/dispatch-wait';
import { doExecuteTool, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import { DISPATCH_EVENT_TYPE, TASK_REPLY_ACK_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-dispatch-result-shape-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const sentEvents: InternalEventMsg[] = [];
const originalSend = process.send;
/** beforeEach seed 的会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessChatId = '';
/** console.warn 拦截：既保测试输出干净，又让「记 warn」成为可断言的行为 */
let warnSpy: ReturnType<typeof vi.spyOn>;

function warns(): string[] {
  return warnSpy.mock.calls.map((c) => String(c[0]));
}

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-pm',
    agentUserId: 'agent-pm-01',
    systemPrompt: 'x',
    modelName: 'm',
    llmApiKey: 'k',
    workspaceDir: '/tmp',
    workspaceId: 'ws',
    role: 'main',
    subAgents: [{ slug: 'ui', assignmentId: 'inst-sub', description: 'UI' }],
    skills: [],
    mcpNames: [],
    allowedTools: [],
    deniedTools: [],
    isLeader: false,
    devMode: false,
    maxToolCalls: -1,
    contextWindow: 0,
    outputTokens: 0,
    ...overrides,
  };
}

/** doExecuteTool 直调所需的最小 RuntimeContext（同 wait-chains.test.ts 路由层夹具） */
function makeRoutingCtx(): RuntimeContext {
  return {
    wsFs: {} as unknown as WorkspaceFS,
    skillRegistry: { list: () => [] } as unknown as RuntimeContext['skillRegistry'],
    tools: [],
    systemPrompt: '',
    workspaceId: 'ws',
    workspaceDir: '/tmp/test',
    creatorUserId: '@owner:test',
    roomId: sessChatId,
    streamSessionId: 'ss-pm',
    sendStreamChunk: () => {},
    toolModules: [],
  };
}

/**
 * 测试辅助（仅存在于本文件）：照 executeDispatch 注册等待的同一方式，为**指定的**
 * taskId 起一次等待，返回等待的 Promise。
 *
 * 为何不直接调 executeDispatch：它的 taskId 由 buildDispatchMessage 单点生成
 * （randomUUID），调用方无法指定；而本文件要用固定 taskId 驱动 handleTaskReply。
 * 故直接调 executeDispatch 内部 onBuilt 调用的同一注册函数（实参顺序 / 形态一致），
 * 并跳过派发事件的发送（不调 dispatchOnce）——process.send 桩只用于收集 ack。
 */
function registerWaitForTest(taskId: string, ackSessionId: string): Promise<DispatchReply> {
  return waitForTaskReply(
    taskId,
    'ui',
    makeConfig(),
    ackSessionId,
    'ss-sub-test',
    undefined,
    undefined,
    'ss-pm-test',
  );
}

/** 已发出的 task_reply_ack 内部事件（队长内联消费确认——主进程据此置 delivered） */
function ackEvents(): InternalEventMsg[] {
  return sentEvents.filter((e) => e.eventType === TASK_REPLY_ACK_EVENT_TYPE);
}

/** 取本用例那一次派发事件的 task_id（每用例只派发一次；buildDispatchMessage 单点生成的真实链 ID） */
function dispatchedTaskId(): string {
  const dispatchEvt = sentEvents.find((e) => e.eventType === DISPATCH_EVENT_TYPE);
  const taskId = dispatchEvt?.content.task_id;
  if (typeof taskId !== 'string') throw new Error('派发事件缺 task_id');
  return taskId;
}

beforeEach(() => {
  // 会话边界校验要求真实 session_members 行（dispatch-wait.test.ts 同款）：
  // seed ws + agent 链 + 会话（inst-pm leader + 成员 inst-sub）
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-sub']) {
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run(inst, inst, inst);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws', ?, ?)`,
    ).run(inst, inst, `agent-${inst}`);
  }
  const sess = insertSession({ workspaceId: 'ws', title: 'result-shape' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub', false);
  sessChatId = sess.id;

  __resetCycleStateForTest();
  sentEvents.length = 0;
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  process.send = ((msg: unknown): boolean => {
    const m = msg as InternalEventMsg;
    if (m?.type === INTERNAL_EVENT_MSG) sentEvents.push(m);
    return true;
  }) as NonNullable<typeof process.send>;
});

afterEach(() => {
  process.send = originalSend;
  warnSpy.mockRestore();
  __resetCycleStateForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ══════════════════════════════════════════════════════════════════════════
// 等待结果形状（dispatch-wait 级）
// ══════════════════════════════════════════════════════════════════════════

describe('等待结果形状（dispatch-wait 级）', () => {
  it('completed 回执 resolve 为带状态的 DispatchReply', async () => {
    const p = registerWaitForTest('t1', 'sess-1');
    handleTaskReply({ task_id: 't1', status: 'completed', body: '报告正文', tool_calls_used: 4 });
    expect(await p).toEqual({ status: 'completed', body: '报告正文', toolCallsUsed: 4 });
  });

  it.each(['failed', 'needs_input', 'cancelled'] as const)('%s 回执 resolve 而不是 reject', async (status) => {
    const p = registerWaitForTest('t1', 'sess-1');
    handleTaskReply({ task_id: 't1', status, body: '正文', tool_calls_used: 0 });
    await expect(p).resolves.toMatchObject({ status, body: '正文' });
  });

  it('replyToToolResult：completed 返回正文加验收附注', () => {
    const out = replyToToolResult({ status: 'completed', body: '报告', toolCallsUsed: 1 });
    expect(out.startsWith('报告')).toBe(true);
    expect(out).toContain('accept_task(taskId)');
    expect(out).toContain('dispatch_followup(taskId');
  });

  it('replyToToolResult：非成功状态抛错并保留原文案', () => {
    expect(() => replyToToolResult({ status: 'failed', body: '出错', toolCallsUsed: 0 }))
      .toThrow('子 agent 回复状态 "failed": 出错');
  });

  it.each(['injected', 'cycle_ended'] as const)('控制标记 %s 作为成功结果返回', (status) => {
    expect(replyToToolResult({ status, body: '{"status":"injected"}', toolCallsUsed: 0 })).toContain('status');
  });

  it('未知状态值：不 resolve、不缓存', async () => {
    const p = registerWaitForTest('t1', 'sess-1');
    handleTaskReply({ task_id: 't1', status: 'mystery', body: 'x' });
    expect(getCachedReceipt('t1')).toBeUndefined();
    await expect(Promise.race([p, new Promise((r) => setTimeout(() => r('pending'), 30))])).resolves.toBe('pending');
  });

  it('无等待者但属于周期链集的回执进缓存；集外的不进', () => {
    applyCycleContext('sess-1', 1, ['t1']);
    handleTaskReply({ task_id: 't1', status: 'needs_input', body: '裁决材料', tool_calls_used: 0 });
    handleTaskReply({ task_id: 't2', status: 'completed', body: '无关', tool_calls_used: 0 });
    expect(getCachedReceipt('t1')?.body).toBe('裁决材料');
    expect(getCachedReceipt('t2')).toBeUndefined();
  });

  it('resolveCycleInject 的 resolve 值 status=injected，body 含被中断链快照 pendingChains', async () => {
    const p = registerWaitForTest('t1', 'sess-1');
    const pendingChains = resolveCycleInject('ss-pm-test', '注入说明');
    const reply = await p;
    expect(reply.status).toBe('injected');
    // body 与变更前逐字节一致（控制标记的队长可见文本不变）
    expect(reply.body).toBe(
      JSON.stringify({ status: 'injected', pendingChains: [{ taskId: 't1', status: 'waiting' }], note: '注入说明' }),
    );
    expect((JSON.parse(reply.body) as { pendingChains: unknown }).pendingChains).toEqual([
      { taskId: 't1', status: 'waiting' },
    ]);
    expect(reply.toolCallsUsed).toBe(0);
    expect(pendingChains).toEqual([{ taskId: 't1', status: 'waiting' }]);
    // 控制标记不是回执：不进缓存、不发 ack（否则 wait_chains 会把标记当回执立即返回）
    expect(getCachedReceipt('t1')).toBeUndefined();
    expect(ackEvents()).toEqual([]);
  });

  it('resolveCycleEnded 的 resolve 值 status=cycle_ended', async () => {
    const p = registerWaitForTest('t1', 'sess-1');
    expect(resolveCycleEnded('ss-pm-test', 'user')).toEqual(['t1']);
    expect(await p).toEqual({
      status: 'cycle_ended',
      body: JSON.stringify({ status: 'cycle_ended', reason: 'user' }),
      toolCallsUsed: 0,
    });
    expect(getCachedReceipt('t1')).toBeUndefined();
    expect(ackEvents()).toEqual([]);
  });

  it('等待正常返回后 getCachedReceipt(taskId) 有值', async () => {
    const p = registerWaitForTest('t1', 'sess-1');
    handleTaskReply({ task_id: 't1', status: 'completed', body: '报告正文', tool_calls_used: 4 });
    await p;
    // ack 身份取注册时的 entry（与派发事件同源）——wait_chains 收割时据此发消费确认
    expect(getCachedReceipt('t1')).toEqual({
      status: 'completed',
      body: '报告正文',
      toolCallsUsed: 4,
      ackSessionId: 'sess-1',
      ackAgentUserId: makeConfig().agentUserId,
    });
  });

  it.each(['failed', 'needs_input', 'cancelled'] as const)(
    '%s 回执等待返回同样入缓存（真实状态 + 原文正文）',
    async (status) => {
      const p = registerWaitForTest('t1', 'sess-1');
      handleTaskReply({ task_id: 't1', status, body: '正文', tool_calls_used: 2 });
      await p;
      expect(getCachedReceipt('t1')).toMatchObject({ status, body: '正文', toolCallsUsed: 2 });
    },
  );
});

// ══════════════════════════════════════════════════════════════════════════
// 消费确认（task_reply_ack）与回执缓存契约
// ══════════════════════════════════════════════════════════════════════════

describe('消费确认与回执缓存契约', () => {
  it.each(['completed', 'failed', 'needs_input', 'cancelled'] as const)(
    '%s 回执 resolve 后照旧发 task_reply_ack，身份与派发事件同源',
    async (status) => {
      // 预检 R2：resolve 化不得丢 ack——主进程靠它知道回执已被内联消费，
      // 不发则所有链都会在队长空闲时被落行
      const p = executeDispatch('ui', '任务', makeConfig(), 'ss-sub', 'ss-pm', sessChatId);
      const dispatchEvt = sentEvents.find((e) => e.eventType === DISPATCH_EVENT_TYPE)!;
      const taskId = dispatchEvt.content.task_id as string;
      handleTaskReply({ task_id: taskId, status, body: '正文', tool_calls_used: 0 });
      expect(await p).toMatchObject({ status, body: '正文' });

      const acks = ackEvents();
      expect(acks).toHaveLength(1);
      expect(acks[0]!.content).toEqual({ task_id: taskId });
      expect(acks[0]!.sessionId).toBe(sessChatId);
      expect(acks[0]!.sessionId).toBe(dispatchEvt.sessionId);
      expect(acks[0]!.sender).toBe(dispatchEvt.sender);
    },
  );

  it('in_progress 心跳：不 resolve、不缓存、不发 ack；终态到达后照常返回', async () => {
    const p = registerWaitForTest('t1', 'sess-1');
    handleTaskReply({ task_id: 't1', status: 'in_progress', body: '', progress_pct: 30 });
    await expect(Promise.race([p, new Promise((r) => setTimeout(() => r('pending'), 30))])).resolves.toBe('pending');
    expect(getCachedReceipt('t1')).toBeUndefined();
    expect(ackEvents()).toEqual([]);

    handleTaskReply({ task_id: 't1', status: 'completed', body: '完成' });
    expect((await p).status).toBe('completed');
    expect(ackEvents()).toHaveLength(1);
  });

  it('未知状态值：记 warn 留痕、不发 ack；不破坏在册等待', async () => {
    const p = registerWaitForTest('t1', 'sess-1');
    handleTaskReply({ task_id: 't1', status: 'mystery', body: 'x' });
    // 静默丢弃会让对应等待挂到硬超时且无从排查——必须留痕
    expect(warns()).toHaveLength(1);
    expect(warns()[0]).toContain('t1');
    expect(warns()[0]).toContain('mystery');
    expect(ackEvents()).toEqual([]);

    handleTaskReply({ task_id: 't1', status: 'completed', body: '完成' });
    expect(await p).toEqual({ status: 'completed', body: '完成', toolCallsUsed: 0 });
  });

  it.each([
    ['正文类型错（状态合法）', { task_id: 't1', status: 'completed', body: 42 }],
    ['缺 task_id', { status: 'completed', body: '正文' }],
  ])('畸形载荷（%s）：静默丢弃，不误报「状态值未知」', async (_label, content) => {
    const p = registerWaitForTest('t1', 'sess-1');
    applyCycleContext('sess-1', 1, ['t1']);
    handleTaskReply(content);
    expect(getCachedReceipt('t1')).toBeUndefined();
    expect(ackEvents()).toEqual([]);
    // 留痕只针对状态值未知——其余畸形载荷保持既有的静默忽略，不扩大日志面
    expect(warns()).toEqual([]);
    await expect(Promise.race([p, new Promise((r) => setTimeout(() => r('pending'), 30))])).resolves.toBe('pending');
  });

  it.each(['in_progress', 'mystery'] as const)('非终态（%s）即使属于周期链集也不进缓存', (status) => {
    applyCycleContext('sess-1', 1, ['t1']);
    handleTaskReply({ task_id: 't1', status, body: 'x' });
    expect(getCachedReceipt('t1')).toBeUndefined();
  });

  it('周期链集缓存的条目：状态 / 正文 / 计数照搬，ack 身份留空串，缓存时不发 ack', () => {
    applyCycleContext('sess-1', 1, ['t1']);
    handleTaskReply({ task_id: 't1', status: 'needs_input', body: '裁决材料', tool_calls_used: 3 });
    expect(getCachedReceipt('t1')).toEqual({
      status: 'needs_input',
      body: '裁决材料',
      toolCallsUsed: 3,
      ackSessionId: '',
      ackAgentUserId: '',
    });
    // 队长尚未消费（无等待者匹配）——此刻发 ack 会让主进程误标 delivered，结果丢失
    expect(ackEvents()).toEqual([]);
    expect(warns()).toEqual([]);
  });

  it('集外回执：不进缓存、不发 ack，按迟到回执记 warn', () => {
    applyCycleContext('sess-1', 1, ['t1']);
    handleTaskReply({ task_id: 't2', status: 'completed', body: '无关', tool_calls_used: 0 });
    expect(getCachedReceipt('t2')).toBeUndefined();
    expect(ackEvents()).toEqual([]);
    expect(warns()).toHaveLength(1);
    expect(warns()[0]).toContain('t2');
  });

  it('周期闭合后到达的回执不再进缓存（链集随周期语境一并失效）', () => {
    applyCycleContext('sess-1', 1, ['t1']);
    applyCycleClosed('sess-1', 1);
    handleTaskReply({ task_id: 't1', status: 'completed', body: '迟到', tool_calls_used: 0 });
    expect(getCachedReceipt('t1')).toBeUndefined();
  });

  it('缓存超上限按插入序驱逐最旧（WAIT_RECEIPTS_CAP）', () => {
    const ids = Array.from({ length: WAIT_RECEIPTS_CAP + 1 }, (_, i) => `t-${i}`);
    applyCycleContext('sess-1', 1, ids);
    for (const id of ids) {
      handleTaskReply({ task_id: id, status: 'completed', body: '正文', tool_calls_used: 0 });
    }
    expect(getCachedReceipt(ids[0]!)).toBeUndefined();
    for (const id of ids.slice(1)) expect(getCachedReceipt(id)?.body).toBe('正文');
  });

  it('clearCachedReceipt：清掉指定链回执；不存在的 taskId 不抛', async () => {
    const p = registerWaitForTest('t1', 'sess-1');
    handleTaskReply({ task_id: 't1', status: 'completed', body: '报告正文' });
    await p;
    expect(getCachedReceipt('t1')).toBeDefined();
    clearCachedReceipt('t1');
    expect(getCachedReceipt('t1')).toBeUndefined();
    expect(() => clearCachedReceipt('never-cached')).not.toThrow();
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 队长可见文本（doExecuteTool 的 dispatch: 分支，经真实 executeDispatch）
// ══════════════════════════════════════════════════════════════════════════

describe('doExecuteTool dispatch: 分支——队长可见文本与预算追扣', () => {
  function startDispatchCall(): { taskId: string; promise: Promise<string>; dispatchInfo: { toolCallsUsed: number } } {
    const dispatchInfo = { toolCallsUsed: 0 };
    const promise = doExecuteTool(
      { id: 'call-1', name: 'dispatch:ui', arguments: { task: '任务' } },
      makeRoutingCtx(),
      makeConfig(),
      dispatchInfo,
      'ss-sub',
      'ss-pm',
      sessChatId,
    );
    // executeDispatch 同步段已发出派发事件——taskId 此刻可取
    return { taskId: dispatchedTaskId(), promise, dispatchInfo };
  }

  it('completed：返回正文 + 设计 §6.2 系统附注原文；toolCallsUsed 计入预算追扣', async () => {
    const { taskId, promise, dispatchInfo } = startDispatchCall();
    handleTaskReply({ task_id: taskId, status: 'completed', body: '报告', tool_calls_used: 3 });
    await expect(promise).resolves.toBe(
      '报告\n\n' +
        '---【系统附注】taskId=<taskId>。该子 agent 已提交交付，等待你验收：' +
        '通过用 accept_task(taskId)；打回用 reject_task(taskId, reason)，' +
        '打回后用 dispatch_followup(taskId, …) 下达返工要求并等待结果。',
    );
    expect(dispatchInfo.toolCallsUsed).toBe(3);
  });

  it.each(['failed', 'needs_input', 'cancelled'] as const)(
    '%s：以失败结果返回，文案沿用「子 agent 回复状态」，不计入预算追扣',
    async (status) => {
      const { taskId, promise, dispatchInfo } = startDispatchCall();
      handleTaskReply({ task_id: taskId, status, body: '出错', tool_calls_used: 7 });
      await expect(promise).rejects.toThrow(`子 agent 回复状态 "${status}": 出错`);
      // 预算追扣只认 completed（设计 §6.2）
      expect(dispatchInfo.toolCallsUsed).toBe(0);
    },
  );

  it('cycle_ended 控制标记：正文原样返回（不追加附注），不计入预算追扣', async () => {
    const { promise, dispatchInfo } = startDispatchCall();
    expect(resolveCycleEnded('ss-pm', 'timeout')).toEqual([dispatchedTaskId()]);
    await expect(promise).resolves.toBe(JSON.stringify({ status: 'cycle_ended', reason: 'timeout' }));
    expect(dispatchInfo.toolCallsUsed).toBe(0);
  });
});
