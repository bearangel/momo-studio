// electron/tests/agent/wait-chains.test.ts
//
// 对话周期模型 C2 Task 1：wait_chains 工具回归锁（C1 终审 Important-1——
// 兄弟链恢复等待原语）。问题：resolveCycleInject 按流全量中断 pending——
// 裁决链 X 时兄弟链 Y/Z 一并 injected，队长决策后无「恢复等待」手段
// （dispatch 恒新 taskId 重复劳动 / followup 异步即返 → 纯确认场景退化为
// P2 唤醒风暴）。四向行为锁（brief）+ 错误路径专项：
//   ① 3 链挂起 → 注入中断 → wait_chains(3) → 兄弟链继续 → settle 回注 →
//      全程零独立唤醒消息（runChatLoop 级：零 steer 唤醒 + 回执以工具结果
//      回注；RouterService 级：消费 ack → registry delivered → 空闲零补投
//      零 system 唤醒行——C1-I1 验收句）
//   ② 已 settle 链立即返回缓存回执（注入中断后链在决策轮期间 settle →
//      迟到终态回执子进程侧缓存）
//   ③ 混合态（1 settle + 2 在途）部分即时部分等待；周期语境等待无 stage
//      超时（远超 9min 仍挂起——①的伴生锁）
//   ④ 无周期语境 = 集外拒绝（会话不在周期表 → 一切链集外，note 不整体
//      失败、不注册等待）；被中断链不再是准入条件（只作迟到回执入缓存的
//      身份来源）；P4 清场后本执行体已无后台句柄分支
//
// P1 Task 7（设计 2026-11-24 §6.5）：准入从「本流被中断的链」扩为「本会话
// 当前周期的链集」——集外 / 已返回过的链 / 裁决等待中的链三种都必须立即
// 返回，绝不注册等待（挂住的等待只能靠硬超时解）；completed 条目在 notes
// 追加一行验收指引（accept_task）。
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 repo；mock 只落进程
// 边界（process.send / llm-provider / electron BrowserWindow）与 RouterService
// 的 runner 注入。dispatch / handleTaskReply / resolveCycleInject / waitForTaskReply
// / runChatLoop 并行段全部真实实现；task_id 由真实 buildDispatchMessage 生成。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（cycle-inject.test.ts 同款；routeDispatch → lane-status 链路消费）
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import {
  executeDispatch,
  executeWaitChains,
  handleTaskReply,
  handleCycleContextIpc,
  handleCycleGuardResponseIpc,
  resolveCycleInject,
  applyCycleContext,
  cacheReplayReceipts,
  completedSystemNote,
  waitForTaskReply,
  __resetCycleStateForTest,
  __pendingWaitCountForTest,
  type WaitChainsResult,
  type DispatchReply,
} from '../../src/main/agent/dispatch-wait';
import {
  RouterService,
  type InternalEvent,
} from '../../src/main/agent/router-service';
import { clearLaneIfMatch, getLane } from '../../src/main/agent/session-lane';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import { dispatchRegistry, __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import {
  TASK_REPLY_EVENT_TYPE,
  DISPATCH_EVENT_TYPE,
  TASK_REPLY_ACK_EVENT_TYPE,
} from '../../src/main/agent/dispatch';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import { createLLMProvider } from '../../src/main/agent/llm-provider';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import { runChatLoop, doExecuteTool, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import { getOrchestrationToolDefs } from '../../src/main/agent/builtin-tools';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';

// === 共享夹具（cycle-inject.test.ts 同款） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-wait-chains-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const sentEvents: InternalEventMsg[] = [];
const originalSend = process.send;
/** beforeEach seed 的会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessChatId = '';

/** seed agent 定义 + workspace 成员行（agent_user_id = `agent-<inst>`） */
function seedAgentInstance(instanceId: string): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
        default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
  ).run(instanceId, instanceId, instanceId);
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES (?, 'ws', ?, ?)`,
  ).run(instanceId, instanceId, `agent-${instanceId}`);
}

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-pm',
    agentUserId: 'agent-inst-pm',
    systemPrompt: 'x',
    modelName: 'm',
    llmApiKey: 'k',
    workspaceDir: '/tmp',
    workspaceId: 'ws',
    role: 'main',
    subAgents: [
      { slug: 'ui', assignmentId: 'inst-sub1', description: 'UI' },
      { slug: 'fe', assignmentId: 'inst-sub2', description: 'FE' },
    ],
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

/** 拦截 process.send：内部事件入 sentEvents（runChatLoop 级另收全部消息） */
function installSendInterceptor(onMessage?: (msg: unknown) => void): void {
  process.send = ((msg: unknown): boolean => {
    const m = msg as InternalEventMsg;
    if (m?.type === INTERNAL_EVENT_MSG) sentEvents.push(m);
    onMessage?.(msg);
    return true;
  }) as NonNullable<typeof process.send>;
}

/** 已发出的 dispatch 内部事件 content（按发出顺序） */
function dispatchContents(): Array<Record<string, unknown>> {
  return sentEvents
    .filter((e) => e.eventType === 'io.momo-studio.dispatch')
    .map((e) => e.content);
}

/**
 * 派发不等待（2026-11-26 §6.2）后的等待载体：真实 executeDispatch 发出派发
 * 事件，waitForTaskReply 显式注册等待（wait_chains 的阻塞等待原语）——
 * 原以「executeDispatch 挂起等待」为载体的用例以此保留断言意图（taskId 取
 * 本调用派发事件的 task_id；pmStream 匹配键与原 executeDispatch 第 5 参同值）。
 */
function dispatchAndWait(
  subSlug: string,
  task: string,
  cfg: RuntimeConfig,
  ssR: string,
  ssPm: string,
): Promise<DispatchReply> {
  executeDispatch(subSlug, task, cfg, ssR, ssPm, sessChatId);
  const taskId = dispatchContents().at(-1)!.task_id as string;
  return waitForTaskReply(taskId, subSlug, cfg, sessChatId, ssR, undefined, undefined, ssPm);
}

/** 已发出的 task_reply_ack 内部事件 content（wait_chains 消费确认——防主进程补投唤醒） */
function ackContents(): Array<Record<string, unknown>> {
  return sentEvents
    .filter((e) => e.eventType === TASK_REPLY_ACK_EVENT_TYPE)
    .map((e) => e.content);
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-sub1', 'inst-sub2']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'wait-chains' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub1', false);
  addSessionMember(sess.id, 'inst-sub2', false);
  sessChatId = sess.id;

  __resetCycleStateForTest();
  __resetDispatchRegistryForTest();
  sentEvents.length = 0;
  installSendInterceptor();
});

afterEach(() => {
  process.send = originalSend;
  __resetCycleStateForTest();
  __resetDispatchRegistryForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ══════════════════════════════════════════════════════════════════════════
// ②③④（dispatch-wait 级）：缓存回执 / 混合态 / 前台链收割同款 / 超时规则
// ══════════════════════════════════════════════════════════════════════════

describe('②③④ wait_chains 执行体（dispatch-wait 级）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('② 已 settle 链立即返回缓存回执（决策轮期间 settle 的迟到终态 → 子进程缓存）+ 消费确认 ack', async () => {
    const cfg = makeConfig();
    const p1 = dispatchAndWait('ui', 'A 任务', cfg, 'ss-r1', 'ss-pm-w2');
    const taskId = dispatchContents()[0]!.task_id as string;
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });
    const snap = resolveCycleInject('ss-pm-w2', '决策注入');
    expect(snap).toHaveLength(1);
    expect((JSON.parse((await p1).body) as { status: string }).status).toBe('injected');

    // 队长决策轮期间链 settle：无等待者在册 → 迟到路径 → 子进程缓存（不丢失）
    handleTaskReply({ task_id: taskId, status: 'completed', body: '结果A', tool_calls_used: 2 });

    // wait_chains：立即返回缓存回执（不挂起）
    let result: WaitChainsResult | undefined;
    await Promise.race([
      executeWaitChains([taskId], cfg, sessChatId, 'ss-pm-w2').then((r) => {
        result = r;
      }),
      vi.advanceTimersByTimeAsync(5).then(() => undefined),
    ]);
    expect(result).toBeDefined();
    expect(result!.done).toEqual([{ taskId, status: 'completed', body: '结果A', toolCallsUsed: 2 }]);
    // completed 条目在 notes 追加一行验收指引（设计 §6.5——与 §6.2 附注同文）
    expect(result!.notes).toHaveLength(1);
    expect(result!.notes[0]).toContain('accept_task');
    expect(result!.notes[0]).toContain(taskId);
    // 「不该等的一律立即返回」：不注册等待
    expect(__pendingWaitCountForTest()).toBe(0);
    // 消费确认（防主进程空闲补投唤醒——C1-I1）
    expect(ackContents().some((c) => c.task_id === taskId)).toBe(true);
  });

  it('② 补：中断链迟到终态回执不走「迟到」warn 路径——入子进程缓存（P4 测试补强①）', async () => {
    const cfg = makeConfig();
    const p1 = dispatchAndWait('ui', 'A 任务', cfg, 'ss-r1b', 'ss-pm-w2b');
    const taskId = dispatchContents()[0]!.task_id as string;
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });
    expect(resolveCycleInject('ss-pm-w2b', '决策注入')).toHaveLength(1);
    await p1;

    // 中断链迟到终态：中断册（resolveCycleInject 登记）命中 → 子进程缓存，
    // 不丢失也不 warn——dispatch-wait 的「迟到 task_reply」console.warn 只服务
    // 集外真迟到回执。咬合点：若中断册分支被删/失配，回执会跌进 warn 路径
    // （handleTaskReply 无等待者兜底分支）→ 本断言红
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      handleTaskReply({ task_id: taskId, status: 'completed', body: '结果A', tool_calls_used: 2 });
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
    // 正面 sanity：回执已入缓存——wait_chains 立即收割（不挂起、不注册等待）
    let result: WaitChainsResult | undefined;
    await Promise.race([
      executeWaitChains([taskId], cfg, sessChatId, 'ss-pm-w2b').then((r) => {
        result = r;
      }),
      vi.advanceTimersByTimeAsync(5).then(() => undefined),
    ]);
    expect(result).toBeDefined();
    expect(result!.done).toEqual([{ taskId, status: 'completed', body: '结果A', toolCallsUsed: 2 }]);
  });

  it('③ 混合态：1 链决策轮 settle（缓存即时）+ 2 链在途（注册等待）→ 全部 settle 后一并回注；周期语境无 stage 超时', async () => {
    const cfg = makeConfig();
    const p1 = dispatchAndWait('ui', '任务一', cfg, 'ss-r1', 'ss-pm-w3');
    const p2 = dispatchAndWait('fe', '任务二', cfg, 'ss-r2', 'ss-pm-w3');
    const p3 = dispatchAndWait('ui', '任务三', cfg, 'ss-r3', 'ss-pm-w3');
    const ids = dispatchContents().map((c) => c.task_id as string);
    expect(ids).toHaveLength(3);
    // P1 Task 7：周期语境必须带链集快照——wait_chains 准入改按周期链集判定
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1, taskIds: ids });
    expect(resolveCycleInject('ss-pm-w3', '决策注入')).toHaveLength(3);
    await Promise.all([p1, p2, p3]);

    // 链 1 在决策轮期间 settle → 缓存；链 0 / 2 仍在途
    handleTaskReply({ task_id: ids[1]!, status: 'completed', body: '结果二', tool_calls_used: 1 });

    let result: WaitChainsResult | undefined;
    const waitPromise = executeWaitChains(ids, cfg, sessChatId, 'ss-pm-w3').then((r) => {
      result = r;
    });
    // 周期语境：等待不武装渐进式 stage 超时——远超 3+6=9 分钟仍挂起（不误判超时）
    await vi.advanceTimersByTimeAsync(600_000);
    expect(result).toBeUndefined();

    // 兄弟链继续跑完：settle 回注（一个 completed 一个 failed——失败正文不被吞）
    handleTaskReply({ task_id: ids[0]!, status: 'completed', body: '结果一', tool_calls_used: 3 });
    handleTaskReply({ task_id: ids[2]!, status: 'failed', body: '失败正文三' });
    await vi.advanceTimersByTimeAsync(0);
    await waitPromise;
    expect(result).toBeDefined();
    // 顺序即入参顺序；混合来源（缓存即时 + 注册等待）
    expect(result!.done.map((d) => d.taskId)).toEqual(ids);
    expect(result!.done[0]).toMatchObject({ status: 'completed', body: '结果一', toolCallsUsed: 3 });
    expect(result!.done[1]).toEqual({ taskId: ids[1]!, status: 'completed', body: '结果二', toolCallsUsed: 1 });
    expect(result!.done[2]).toMatchObject({ status: 'failed' });
    expect(result!.done[2]!.body).toContain('失败正文三');
    // 两条 completed（缓存即时 + 注册等待）各带一行验收指引；failed 不带
    expect(result!.notes).toHaveLength(2);
    expect(result!.notes.every((n) => n.includes('accept_task'))).toBe(true);
    // 三链消费确认全部发出（等待注册路径 settle 即 ack——handleTaskReply 既有语义）
    for (const id of ids) {
      expect(ackContents().some((c) => c.task_id === id)).toBe(true);
    }
  });

  it('④ 前台链收割同款：已出结果链（缓存）立即收 / 周期集内在途链注册等待 / 集外链 note 不整体失败', async () => {
    const cfg = makeConfig();
    // 已出结果的链：真实前台 dispatch + settle（settle 路径入缓存——Task 2）
    const pA = dispatchAndWait('ui', '前台A', cfg, 'ss-fa', 'ss-pm-w4');
    const idA = dispatchContents()[0]!.task_id as string;
    // 周期链集快照：'t-left' = 上一回合留下的在途链（本进程无等待记录，
    // 唯一准入依据是链集快照）；ghost-9 集外
    applyCycleContext(sessChatId, 1, ['t-left']);
    handleTaskReply({ task_id: idA, status: 'completed', body: '前台A结果', tool_calls_used: 3 });
    await pA;

    let result: WaitChainsResult | undefined;
    const waitPromise = executeWaitChains([idA, 't-left', 'ghost-9'], cfg, sessChatId, 'ss-pm-w4').then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toBeUndefined(); // t-left 集内在途 → 注册等待挂起（idA 缓存即时、ghost-9 集外 note）
    expect(__pendingWaitCountForTest()).toBe(1);

    handleTaskReply({ task_id: 't-left', status: 'completed', body: '在途结果', tool_calls_used: 1 });
    await vi.advanceTimersByTimeAsync(0);
    await waitPromise;
    expect(result).toBeDefined();
    expect(result!.done.map((d) => d.taskId)).toEqual([idA, 't-left']);
    expect(result!.done[0]).toMatchObject({ status: 'completed', body: '前台A结果', toolCallsUsed: 3 });
    expect(result!.done[1]).toMatchObject({ status: 'completed', body: '在途结果', toolCallsUsed: 1 });
    // 集外链：note 不整体失败（gather not_found 先例）；两条 completed 各带一行验收指引
    expect(result!.notes.filter((n) => n.includes('ghost-9'))).toHaveLength(1);
    expect(result!.notes.filter((n) => n.includes('ghost-9'))[0]).toContain('不存在');
    expect(result!.notes.filter((n) => n.includes('accept_task'))).toHaveLength(2);
  });

  it('④ 无周期语境（会话不在周期表）：一切链集外 → note 拒绝，不注册等待', async () => {
    const cfg = makeConfig();
    const p1 = dispatchAndWait('ui', 'A 任务', cfg, 'ss-r1', 'ss-pm-w5');
    const taskId = dispatchContents()[0]!.task_id as string;
    // 不入周期表（无 cycle-context）——注入仍按流中断（裁决注入不分周期），
    // 但中断链不再是准入条件：无周期语境 = 空链集，一律集外拒绝
    resolveCycleInject('ss-pm-w5', '裁决注入');
    await p1;

    let result: WaitChainsResult | undefined;
    await Promise.race([
      executeWaitChains([taskId], cfg, sessChatId, 'ss-pm-w5').then((r) => {
        result = r;
      }),
      vi.advanceTimersByTimeAsync(5).then(() => undefined),
    ]);
    expect(result).toBeDefined();
    expect(result!.done).toHaveLength(0);
    expect(result!.notes[0]).toContain(taskId);
    expect(result!.notes[0]).toContain('不存在');
    // 「不该等的一律立即返回」：绝不注册等待（挂住的等待只能靠硬超时解）
    expect(__pendingWaitCountForTest()).toBe(0);
  });

  it('幂等与去重：已缓存链重复等待返回同一回执；同 taskId 重复入参只计一条', async () => {
    const cfg = makeConfig();
    const p1 = dispatchAndWait('ui', 'A 任务', cfg, 'ss-r1', 'ss-pm-w6');
    const taskId = dispatchContents()[0]!.task_id as string;
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });
    resolveCycleInject('ss-pm-w6', '决策注入');
    await p1;
    handleTaskReply({ task_id: taskId, status: 'completed', body: '结果A', tool_calls_used: 1 });

    const r1 = await executeWaitChains([taskId], cfg, sessChatId, 'ss-pm-w6');
    const r2 = await executeWaitChains([taskId, taskId], cfg, sessChatId, 'ss-pm-w6');
    expect(r1.done).toHaveLength(1);
    expect(r2.done).toHaveLength(1); // 去重
    expect(r2.done[0]).toEqual(r1.done[0]); // 幂等——同一缓存回执
  });

  it('在途 dispatch 持有的链（同轮并行）→ 不重复注册，note 说明', async () => {
    const cfg = makeConfig();
    const p1 = dispatchAndWait('ui', 'A 任务', cfg, 'ss-r1', 'ss-pm-w7');
    const taskId = dispatchContents()[0]!.task_id as string;
    // 判定序 ② 集门在 ③ pendingReplies 之前：链需先入周期链集，才会到达
    // 「已在本轮 wait_chains 等待中」note（唯一注册等待的是 wait_chains 自己
    // ——派发不等待后 dispatch 不再注册等待，旧文案「dispatch 等待中」失真）
    applyCycleContext(sessChatId, 1, [taskId]);

    const r = await executeWaitChains([taskId], cfg, sessChatId, 'ss-pm-w7');
    expect(r.done).toHaveLength(0);
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toContain(taskId);
    expect(r.notes[0]).toContain('已在本轮 wait_chains 等待中');
    expect(r.notes[0]).not.toContain('dispatch 等待中');
    expect(__pendingWaitCountForTest()).toBe(1); // 只有原 wait_chains 的注册，未重复

    // 原等待不受扰：settle 正常送达
    handleTaskReply({ task_id: taskId, status: 'completed', body: '结果A' });
    expect((await p1).body).toBe('结果A');
  });

  // === 错误路径与边界（momo-test-rules：专项用例） ===

  it('空数组 → no-op 空结果（不报错不挂起）', async () => {
    const r = await executeWaitChains([], makeConfig(), sessChatId, 'ss-pm-w8');
    expect(r).toEqual({ done: [], notes: [] });
  });

  it('超过 8 条上限 → 明确报错（防滥用）', async () => {
    const nine = Array.from({ length: 9 }, (_, i) => `t-${i}`);
    await expect(executeWaitChains(nine, makeConfig(), sessChatId, 'ss-pm-w8')).rejects.toThrow('上限');
  });

  it('未知链（无缓存 / 不在周期链集）→ note 不整体失败', async () => {
    const r = await executeWaitChains(['never-dispatched'], makeConfig(), sessChatId, 'ss-pm-w8');
    expect(r.done).toHaveLength(0);
    expect(r.notes[0]).toContain('never-dispatched');
  });

  // === 周期链集准入（P1 Task 7，设计 §6.5——brief Step 1） ===

  it('周期链集内的在途链可等待，包括上一回合留下的', async () => {
    const cfg = makeConfig();
    // 上一回合留下的在途链：本进程无等待记录（无 pending / 无缓存），唯一
    // 准入依据是周期链集快照（§6.7 周期同步下发的形态；'t-old' 即快照成员）
    applyCycleContext(sessChatId, 7, ['t-old']);
    const p = executeWaitChains(['t-old'], cfg, sessChatId, 'ss-pm-w9');
    await vi.advanceTimersByTimeAsync(0);
    // 集内在途链 → 注册等待（挂起等回执，不是立即返回）
    expect(__pendingWaitCountForTest()).toBe(1);
    handleTaskReply({ task_id: 't-old', status: 'completed', body: '旧链结果', tool_calls_used: 3 });
    await expect(p).resolves.toEqual({
      done: [{ taskId: 't-old', status: 'completed', body: '旧链结果', toolCallsUsed: 3 }],
      notes: [expect.stringContaining('accept_task')],
    });
    expect(__pendingWaitCountForTest()).toBe(0);
  });

  it.each([
    ['不在周期链集', ['t-x'], /不存在/],
  ] as Array<[string, string[], RegExp]>)('%s 的链立即返回 note，不注册等待', async (_label, ids, re) => {
    const cfg = makeConfig();
    applyCycleContext(sessChatId, 7, ['t-old']);
    const p = executeWaitChains(ids, cfg, sessChatId, 'ss-pm-w9');
    await expect(p).resolves.toMatchObject({ notes: [expect.stringMatching(re)] });
    expect(__pendingWaitCountForTest()).toBe(0);
  });

  it('上一回合已出结果的链：命中重放缓存立即返回，不挂起', async () => {
    const cfg = makeConfig();
    // Task 8（§6.7 回合启动的回执重放）：生产链路里周期语境 + 重放缓存由
    // applyCycleCtxFromTaskConfig 在队长回合启动（首次 LLM 请求前）灌入——
    // 此处直接调生产入口组合两者，模拟「新回合已应用周期语境」后的稳态
    applyCycleContext(sessChatId, 7, ['t-done']);
    cacheReplayReceipts([{ taskId: 't-done', status: 'completed', body: '上一轮的结果', toolCallsUsed: 2 }]);

    // wait_chains：缓存命中 → done 条目立即返回 + 验收指引行；已出结果的链
    // 绝不注册等待（挂住的等待只能靠硬超时解）
    let result: WaitChainsResult | undefined;
    await Promise.race([
      executeWaitChains(['t-done'], cfg, sessChatId, 'ss-pm-w9').then((r) => {
        result = r;
      }),
      vi.advanceTimersByTimeAsync(5).then(() => undefined),
    ]);
    expect(result).toBeDefined();
    expect(result!.done).toEqual([{ taskId: 't-done', status: 'completed', body: '上一轮的结果', toolCallsUsed: 2 }]);
    expect(result!.notes).toEqual([expect.stringContaining('accept_task')]);
    expect(__pendingWaitCountForTest()).toBe(0);
  });

  it('本回合已返回过结果的链：命中缓存立即返回', async () => {
    const cfg = makeConfig();
    // 先完成一次真实 dispatch 等待——settle 路径把回执写入缓存（Task 2）
    const p1 = dispatchAndWait('ui', 'A 任务', cfg, 'ss-r1', 'ss-pm-w10');
    const taskId = dispatchContents()[0]!.task_id as string;
    handleTaskReply({ task_id: taskId, status: 'completed', body: '结果A', tool_calls_used: 2 });
    await p1;

    // 再对同链 wait_chains：缓存命中立即返回（「已返回过」绝不挂起）
    let result: WaitChainsResult | undefined;
    await Promise.race([
      executeWaitChains([taskId], cfg, sessChatId, 'ss-pm-w10').then((r) => {
        result = r;
      }),
      vi.advanceTimersByTimeAsync(5).then(() => undefined),
    ]);
    expect(result).toBeDefined();
    expect(result!.done).toEqual([{ taskId, status: 'completed', body: '结果A', toolCallsUsed: 2 }]);
    expect(result!.notes).toEqual([expect.stringContaining('accept_task')]);
    expect(__pendingWaitCountForTest()).toBe(0);
  });

  it('裁决等待中的链：以 needs_input 立即返回（不挂起）', async () => {
    const cfg = makeConfig();
    // 构造：链派出 → 裁决类注入打断队长等待 → 子 agent needs_input 回执迟到
    // 到达（无等待者在册）→ 中断链身份入缓存（既有迟到路径）
    const p1 = dispatchAndWait('ui', '裁决任务', cfg, 'ss-r1', 'ss-pm-w11');
    const taskId = dispatchContents()[0]!.task_id as string;
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1, taskIds: [taskId] });
    resolveCycleInject('ss-pm-w11', '裁决注入');
    await p1;
    handleTaskReply({ task_id: taskId, status: 'needs_input', body: '需要你裁决：方案 A 还是 B？', tool_calls_used: 1 });

    // wait_chains：缓存命中 → needs_input 立即返回（队长据此去 dispatch_followup，
    // 不对裁决等待中的链空等）
    let result: WaitChainsResult | undefined;
    await Promise.race([
      executeWaitChains([taskId], cfg, sessChatId, 'ss-pm-w11').then((r) => {
        result = r;
      }),
      vi.advanceTimersByTimeAsync(5).then(() => undefined),
    ]);
    expect(result).toBeDefined();
    expect(result!.done).toEqual([
      { taskId, status: 'needs_input', body: '需要你裁决：方案 A 还是 B？', toolCallsUsed: 1 },
    ]);
    expect(result!.notes).toEqual([]); // 非完成态——无验收指引行
    expect(__pendingWaitCountForTest()).toBe(0);
    // 消费确认（防主进程空闲补投唤醒）
    expect(ackContents().some((c) => c.task_id === taskId)).toBe(true);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 路由层（doExecuteTool）：实参校验 + 执行体接线
// ══════════════════════════════════════════════════════════════════════════

describe('wait_chains 路由（doExecuteTool）', () => {
  function makeRoutingCtx(): RuntimeContext {
    const mockWsFs = {} as unknown as WorkspaceFS;
    return {
      wsFs: mockWsFs,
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

  it('taskIds 非字符串数组 → 明确报错', async () => {
    await expect(
      doExecuteTool(
        { id: 'cw-1', name: 'wait_chains', arguments: { taskIds: 'not-array' } },
        makeRoutingCtx(),
        makeConfig(),
        undefined,
        'ss-pm',
        sessChatId,
      ),
    ).rejects.toThrow('taskIds');
    await expect(
      doExecuteTool(
        { id: 'cw-2', name: 'wait_chains', arguments: { taskIds: ['ok', 42] } },
        makeRoutingCtx(),
        makeConfig(),
        undefined,
        'ss-pm',
        sessChatId,
      ),
    ).rejects.toThrow('taskIds');
  });

  it('空数组经路由 → 空结果 JSON（执行体被调）', async () => {
    const out = await doExecuteTool(
      { id: 'cw-3', name: 'wait_chains', arguments: { taskIds: [] } },
      makeRoutingCtx(),
      makeConfig(),
      undefined,
      'ss-pm',
      sessChatId,
    );
    expect(JSON.parse(out)).toEqual({ done: [], notes: [] });
  });

  it('工具面：getOrchestrationToolDefs 含 wait_chains，schema {taskIds} 必填，描述含等待本周期链', () => {
    const defs = getOrchestrationToolDefs([
      { slug: 'ui', assignmentId: 'inst-sub1', description: 'UI' },
    ]);
    const def = defs.find((d) => d.name === 'wait_chains');
    expect(def).toBeDefined();
    const schema = def!.inputSchema as { properties: Record<string, unknown>; required?: string[] };
    expect(Object.keys(schema.properties)).toEqual(['taskIds']);
    expect(schema.required).toEqual(['taskIds']);
    expect(def!.description).toContain('等待本周期仍在执行的链给出结果');
    expect(def!.description).toContain('已出结果的链立即返回');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ①（runChatLoop 级）：「3 链挂起 → 注入中断 → wait_chains 恢复 → settle 回注」
//    的**注入半边**已随派发不等待退役（2026-11-26 §6.2）——runChatLoop 的派发
//    段不再注册等待，注入中断无等待批可打；等待被注入打断与恢复等待的语义由
//    本文件 dispatch-wait 级用例（waitForTaskReply 载体）锁定，runChatLoop 级
//    注入接线锁由 cycle-inject.test.ts 承担（后续任务接手）。
//
//    **回填半边**（wait_chains 非空结果经真实 runChatLoop 回填为 tool 消息 +
//    消费 ack + 零独立 steer）仍然有效（wait_chains 按设计保留 D7）——由下方
//    「wait_chains 非空结果回填（runChatLoop 级特征锁）」用例保留：链裸派出
//    （无等待者）入周期链集，runChatLoop 首轮 wait_chains 走准入门 ② + ④
//    注册等待挂起，handleTaskReply settle 后解除并回注——派发不等待后在途链
//    唯一的生产等待路径。
// ══════════════════════════════════════════════════════════════════════════

/** MemoryProvider stub（dispatch-parallel.test.ts 同款）：空对话 + 无 task（不落库） */
const stubMemoryProvider: MemoryProvider = {
  getTaskContext: async () => null,
  getConversationContext: async () => ({ messages: [] }),
  getAgentContext: async () => ({ preferences: [], learnedPatterns: [] }),
  getUserContext: async () => ({ preferences: [] }),
  getWorkspaceContext: async () => null,
  getPinnedContext: async () => ({ hint: '', truncatedCount: 0, pinnedIds: [] }),
  searchMemories: async () => {
    throw new Error('测试 stub 不落库');
  },
  saveMemory: async () => {
    throw new Error('测试 stub 不落库');
  },
  deleteMemory: async () => {
    throw new Error('测试 stub 不落库');
  },
};

const sentChunks: unknown[] = [];

function steerChunks(): Array<{ body?: string }> {
  return sentChunks.filter((c) => (c as { type?: string }).type === 'steer') as Array<{
    body?: string;
  }>;
}

/** runChatLoop 测试用 ctx（makeContext——工具面含 wait_chains + 权限放行） */
function makeLoopContext(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  const mockWsFs = {
    readFile: vi.fn().mockResolvedValue(Buffer.from('mock file content')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    listDir: vi.fn().mockResolvedValue([]),
    assertInWorkspace: (p: string) => path.resolve('/tmp/test', p),
  } as unknown as WorkspaceFS;
  const mockSkillRegistry = {
    list: () => [],
    getIndex: () => '',
  } as unknown as RuntimeContext['skillRegistry'];
  return {
    wsFs: mockWsFs,
    skillRegistry: mockSkillRegistry,
    tools: [],
    systemPrompt: 'You are a helpful assistant.',
    workspaceId: 'ws',
    workspaceDir: '/tmp/test',
    creatorUserId: '@owner:test',
    roomId: '!room:localhost',
    streamSessionId: 'test-session',
    sendStreamChunk: () => {},
    toolModules: buildToolRegistry({
      wsFs: mockWsFs,
      workspaceId: 'ws',
      workspaceDir: '/tmp/test',
      creatorUserId: '@owner:test',
      skillRegistry: mockSkillRegistry,
      streamSessionId: 'test-session',
      roomId: '!room:localhost',
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [], deniedTools: [] },
    }),
    ...overrides,
  };
}

function makeMainConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return makeConfig({ isLeader: true, ...overrides });
}

/** 读取 chatStream 各轮调用参数（messages） */
function chatStreamMessages(): Array<Array<{ role: string; toolCallId?: string; content: string }>> {
  const provider = vi.mocked(createLLMProvider).mock.results[0]!.value as {
    chatStream: ReturnType<typeof vi.fn>;
  };
  return provider.chatStream.mock.calls.map(
    (call) => call[0] as Array<{ role: string; toolCallId?: string; content: string }>,
  );
}

describe('① wait_chains 非空结果回填（runChatLoop 级特征锁——退役用例的回填半边，真实等待注册路径）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sentChunks.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);
    installSendInterceptor((msg) => sentChunks.push(msg));
  });
  afterEach(() => {
    vi.useRealTimers();
    __resetMemoryProviderForTest();
  });

  it('首轮直接调 wait_chains（裸派发 3 链入周期链集）→ ④ 注册等待挂起 → settle 解除并回注 tool 消息 = WaitChainsResult JSON + 各链全文 + ack + 零独立 steer', async () => {
    const cfg = makeConfig();
    // 派发不等待（2026-11-26 §6.2）：链裸派出（真实派发事件，不注册等待者），
    // 周期链集快照是 wait_chains 准入门 ② 的前提——dispatch-wait 级用例已锁
    // 「pendingReplies 已有等待 → ③ note 不重复注册」，本用例锁的是 ④：
    // loop 内 wait_chains 对集内无等待者的链注册等待挂起、settle 解除并回注。
    executeDispatch('ui', '任务一', cfg, 'ss-rn1', 'ss-pm-waitnew', sessChatId);
    executeDispatch('fe', '任务二', cfg, 'ss-rn2', 'ss-pm-waitnew', sessChatId);
    executeDispatch('ui', '任务三', cfg, 'ss-rn3', 'ss-pm-waitnew', sessChatId);
    const ids = dispatchContents().map((c) => c.task_id as string);
    expect(ids).toHaveLength(3);
    // 真实 IPC 形态：主进程 routeDispatch 落锚点后经 cycle-context 通知下发链集快照
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1, taskIds: ids });

    const cW = { id: 'cW', name: 'wait_chains', arguments: { taskIds: ids } };
    let callIndex = 0;
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        if (callIndex === 0) {
          callIndex++;
          // 首轮：直接对周期链集内的在途链注册等待（挂起等回执——派发不等待
          // 后在途链唯一的生产等待路径）
          yield { type: 'tool_use', toolCall: cW };
          yield { type: 'done', finishReason: 'tool_use' };
          return;
        }
        yield { type: 'text', content: '三链结果已收齐，汇总回复' };
        yield { type: 'done', finishReason: 'stop' };
      }),
    });

    const loopPromise = runChatLoop(
      sessChatId,
      '并行查',
      makeMainConfig(),
      makeLoopContext(),
      undefined,
      undefined,
      undefined,
      'ss-wait-new',
    );

    // 首轮 LLM + wait_chains 注册等待挂起（微任务冲刷）——④ 真实发生：
    // 三条链的等待全部在册（dispatchExecutionId 经 doExecuteTool 透传进
    // executeWaitChains，准入门 ② 与注册路径都在真实链路上受检）
    await vi.advanceTimersByTimeAsync(0);
    expect(__pendingWaitCountForTest()).toBe(3);
    // 无等待者路径（裸派发 + 链未 settle）不发 ack——此刻的 ack 只可能为空，
    // 后面出现的 ack 全部来自 wait_chains 注册的等待者在 settle 时的消费确认
    expect(ackContents()).toEqual([]);

    // 兄弟链跑完 → settle：wait_chains 注册的等待解除，结果回注为工具结果
    //（回合继续，不另起唤醒）
    handleTaskReply({ task_id: ids[0]!, status: 'completed', body: '结果一', tool_calls_used: 2 });
    handleTaskReply({ task_id: ids[1]!, status: 'completed', body: '结果二', tool_calls_used: 1 });
    handleTaskReply({ task_id: ids[2]!, status: 'completed', body: '结果三', tool_calls_used: 4 });
    await vi.advanceTimersByTimeAsync(0);
    // 周期链集非空 → 回合末守卫真实发火。按真实主进程行为应答 allow（三链
    // 均已 settle 并消费 ack，无未决链）；直接调生产消费函数
    // handleCycleGuardResponseIpc——IPC 分发面另由 cycle-lifecycle /
    // cycle-closing-guard 契约锁覆盖，此处不重复装配
    handleCycleGuardResponseIpc({
      type: 'cycle-guard-response',
      sessionId: sessChatId,
      cycleNo: 1,
      decision: 'allow',
    });
    const loopResult = await loopPromise;
    expect(loopResult).toContain('三链结果已收齐，汇总回复');

    // 回注核心断言：第二轮上下文的 tool 消息 = WaitChainsResult JSON，
    // done 含各链全文（顺序即入参顺序），completed 各带一行验收指引
    const round2 = chatStreamMessages()[1]!;
    const waitResultMsg = round2.find((m) => m.role === 'tool' && m.toolCallId === 'cW');
    expect(waitResultMsg).toBeDefined();
    const parsed = JSON.parse(waitResultMsg!.content) as WaitChainsResult;
    expect(parsed.done.map((d) => d.taskId)).toEqual(ids);
    expect(parsed.done.every((d) => d.status === 'completed')).toBe(true);
    const bodies = parsed.done.map((d) => d.body);
    expect(bodies).toEqual(['结果一', '结果二', '结果三']);
    expect(parsed.notes).toHaveLength(3);
    expect(parsed.notes.every((n) => n.includes('accept_task'))).toBe(true);

    // 零独立唤醒：回执 settle 不产生任何 steer / 唤醒 chunk
    expect(steerChunks()).toHaveLength(0);
    // 消费确认：三链 ack 全部发出（wait_chains 等待者 settle 时发——主进程据此
    // delivered，不触发空闲补投唤醒）
    for (const id of ids) {
      expect(ackContents().some((c) => c.task_id === id)).toBe(true);
    }
    // 等待全部解除：settle 后无残留等待（注册与解除配对）
    expect(__pendingWaitCountForTest()).toBe(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ①（RouterService 级）：wait_chains 消费确认 → registry delivered →
//    空闲快照后零补投、零 system 唤醒行（对照：无 ack 则唤醒机器照常）
// ══════════════════════════════════════════════════════════════════════════

/** 结构子集 mock runner（adjudication-routing.test.ts 同款） */
function mkMockRunner(): { runner: AgentRunner; executeTask: ReturnType<typeof vi.fn> } {
  const executeTask = vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
    streamSessionId: t.streamSessionId,
  }));
  const notifyTaskReply = vi.fn(async (): Promise<void> => undefined);
  const steer = vi.fn((): boolean => true);
  const runner = { executeTask, notifyTaskReply, steer } as unknown as AgentRunner;
  return { runner, executeTask };
}

function mkEvent(type: string, content: Record<string, unknown>, sender: string): InternalEvent {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => sessChatId,
  };
}

describe('① 主进程侧：消费确认与投递（RouterService 级，2026-11-26 投递队列接线改写）', () => {
  it('wait_chains 消费链 ack → 已投递回执在空闲边沿零重投（攒齐批次恰好一次）；对照组（新链归零）照常叫起', async () => {
    const pm = mkMockRunner();
    const sub = mkMockRunner();
    const svc = new RouterService({
      runners: new Map([
        ['inst-pm', pm.runner],
        ['inst-sub1', sub.runner],
      ]),
    });
    const seed = async (taskId: string): Promise<void> => {
      await svc.routeEvent(
        mkEvent(
          DISPATCH_EVENT_TYPE,
          {
            body: '实现登录模块',
            task_id: taskId,
            dispatch_from: 'inst-pm',
            dispatch_to: 'inst-sub1',
            sub_stream_session_id: `ss-${taskId}`,
            tool_stream_session_id: 'ss-pm-cycle',
          },
          'agent-inst-pm',
        ),
        'owner',
        null,
        'inst-sub1',
      );
    };
    const reply = async (taskId: string): Promise<void> => {
      await svc.routeEvent(
        mkEvent(
          TASK_REPLY_EVENT_TYPE,
          { task_id: taskId, status: 'completed', body: `结果-${taskId}`, reply_to: 'inst-pm' },
          'agent-inst-sub1',
        ),
        'owner',
        null,
        'inst-pm',
      );
    };

    // 3 链 settle（决策轮期间——PM 仍活跃，无投递）
    const ids = ['T-wc-1', 'T-wc-2', 'T-wc-3'];
    for (const id of ids) await seed(id);
    for (const id of ids) await reply(id);
    for (const id of ids) {
      expect(dispatchRegistry.get(id)?.status).toBe('done');
    }

    // wait_chains 消费确认（真实路径：routeEvent TASK_REPLY_ACK → markConsumed）
    for (const id of ids) {
      await svc.routeEvent(
        mkEvent(TASK_REPLY_ACK_EVENT_TYPE, { task_id: id }, 'agent-inst-pm'),
        'owner',
        null,
        'inst-pm',
      );
    }

    // 3 链在途归零 → 投递队列攒齐一次叫起（批次含全部 3 条——decideDelivery
    // 的 held 并入语义）；回执行在 settle 时已落库（D11）
    await new Promise((r) => setTimeout(r, 20));
    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    const wakeBody = (pm.executeTask.mock.calls[0]![0] as { body: string }).body;
    for (const id of ids) expect(wakeBody).toContain(`- ${id}（已完成）`);
    expect(
      listMessagesBySession(sessChatId).filter(
        (r) => r.sender === 'system' && r.body.includes('回执自动送达'),
      ),
    ).toHaveLength(3); // routeDispatch 落的周期锚点行是周期簿记产物，不计入

    // 空闲边沿（markPmIdle / 补投机器已退役）：已消费（ack）且已投递的链零重投
    svc.onPmIdle('inst-pm', false, 0, 'stop');
    await new Promise((r) => setTimeout(r, 20));
    expect(pm.executeTask).toHaveBeenCalledTimes(1);

    // 对照组（3 新链，无 ack）：在途归零 → 攒齐再叫一次（只含新 3 条——
    // 旧回执已投递不重复；wait_chains 不吞结果语义不变）。第一次叫起的回合
    // 真实收尾（清车道条目）——否则第二次叫起会按 D20 注入仍在场的回合
    //（mock 的 steer 恒真、回合永不结束，生产中由 agent-runner 收尾清除）
    const wakeLane = getLane(sessChatId);
    if (wakeLane) clearLaneIfMatch(sessChatId, wakeLane.streamSessionId);
    const ids2 = ['T-wc-4', 'T-wc-5', 'T-wc-6'];
    for (const id of ids2) await seed(id);
    for (const id of ids2) await reply(id);
    await new Promise((r) => setTimeout(r, 20));
    expect(pm.executeTask).toHaveBeenCalledTimes(2);
    const wakeBody2 = (pm.executeTask.mock.calls[1]![0] as { body: string }).body;
    for (const id of ids2) expect(wakeBody2).toContain(`- ${id}（已完成）`);
    expect(wakeBody2).not.toContain('T-wc-1（已完成）'); // 旧回执不重复
  });
});

// ══════════════════════════════════════════════════════════════════════════
// completedSystemNote 文案锁——自 dispatch-result-shape.test.ts 迁入
// （2026-11-26 派发不等待：该文件随 replyToToolResult 退役；附注仍被 wait_chains
// 的 completed 条目 notes（上方 result!.notes 断言）与测试夹具 completed-tool-result
// 消费，文案单源于此，逐字锁定防漂移）
// ══════════════════════════════════════════════════════════════════════════

describe('completedSystemNote 验收附注（设计 2026-11-24 §6.2 原文）', () => {
  it('四处内插真实任务链 ID，不留占位符', () => {
    const out = completedSystemNote('t-note');
    expect(out).toBe(
      '---【系统附注】taskId=t-note。该子 agent 已提交交付，等待你验收：' +
        '通过用 accept_task(t-note)；打回用 reject_task(t-note, reason)，' +
        '打回后用 dispatch_followup(t-note, …) 下达返工要求并等待结果。',
    );
    expect(out).not.toContain('<taskId>');
    expect(out).not.toContain('(taskId');
  });
});
