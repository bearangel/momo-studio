// electron/tests/agent/dispatch-wait.test.ts
//
// executeDispatch 会话路由测试。
// 回归锁（P0-8）：派单内部事件必须发往 PM 当前执行的会话（用户发消息的会话），
// 而非 runtime 配置的 teamSessionId——否则子 agent 消息行落在团队会话，
// 用户所在会话的 dispatch chip 反查不到子流，展开区永远为空
// （用户在普通会话中测试时复现；容器 harness sess-chat 复现实证）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { insertMessage } from '../../src/main/storage/messages/repo';
import * as dispatchWaitMod from '../../src/main/agent/dispatch-wait';
import {
  executeDispatch,
  executeFollowup,
  clearLocalInFlight,
  clearCachedReceipt,
  getCachedReceipt,
  handleTaskReply,
  handleTaskReplyIpc,
  waitForTaskReply,
  resolveCycleInject,
  resolveCycleEnded,
  applyCycleContext,
  applyCycleClosed,
  WAIT_RECEIPTS_CAP,
  __localInFlightForTest,
  __pendingWaitCountForTest,
  __resetCycleStateForTest,
  type DispatchReply,
} from '../../src/main/agent/dispatch-wait';
import { TASK_REPLY_ACK_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-dispatch-wait-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const sentEvents: InternalEventMsg[] = [];
const originalSend = process.send;
/** beforeEach seed 的会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessChatId = '';

/** 已发出的 dispatch 内部事件（按发出顺序）——「派出即返回」用例的派出计数 */
function sentDispatchEvents(): InternalEventMsg[] {
  return sentEvents.filter((e) => e.eventType === 'io.momo-studio.dispatch');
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

// 会话边界校验（2026-09-07 修复）要求真实 session_members 行——seed 提升到文件
// 顶层（派发不等待用例组同文件共享夹具；insertSession 自生成 uuid 即测试的 sessChatId）
beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-sub', 'inst-worker']) {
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
  const sess = insertSession({ workspaceId: 'ws', title: 'chat' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub', false);
  addSessionMember(sess.id, 'inst-worker', false);
  sessChatId = sess.id;

  // 派发不等待后的状态账本（pendingReplies / 本地在途集）用例隔离清空
  __resetCycleStateForTest();
  sentEvents.length = 0;
  process.send = ((msg: unknown): boolean => {
    const m = msg as InternalEventMsg;
    if (m?.type === INTERNAL_EVENT_MSG) sentEvents.push(m);
    return true;
  }) as NonNullable<typeof process.send>;
});

afterEach(() => {
  process.send = originalSend;
  __resetCycleStateForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('executeDispatch 会话路由（P0-8）', () => {
  it('dispatch 事件发往当前执行会话（executionSessionId），而非 config.teamSessionId', async () => {
    const res = await executeDispatch('ui', '任务', makeConfig(), 'ss-sub', 'ss-pm', sessChatId);
    expect(typeof res.taskId).toBe('string');

    const dispatchEvt = sentEvents.find((e) => e.eventType === 'io.momo-studio.dispatch');
    expect(dispatchEvt).toBeDefined();
    expect(dispatchEvt!.sessionId).toBe(sessChatId);
    expect(dispatchEvt!.sessionId).not.toBe('sess-team');
    // P0-7 字段同步携带
    expect(dispatchEvt!.content.sub_stream_session_id).toBe('ss-sub');
    expect(dispatchEvt!.content.tool_stream_session_id).toBe('ss-pm');
  });

  it('abort_dispatch 事件同样发往当前执行会话', async () => {
    // 派发不等待（2026-11-26 §6.2）后 abort 只作用于显式注册的等待——
    // waitForTaskReply（wait_chains 的阻塞等待原语）承载本断言的载体
    const controller = new AbortController();
    executeDispatch('ui', '任务', makeConfig(), 'ss-sub', 'ss-pm', sessChatId);
    const dispatchEvt = sentEvents.find((e) => e.eventType === 'io.momo-studio.dispatch');
    expect(dispatchEvt).toBeDefined();
    const taskId = dispatchEvt!.content.task_id as string;
    const p = waitForTaskReply(taskId, 'ui', makeConfig(), sessChatId, 'ss-sub', controller.signal);
    controller.abort();
    await p.catch(() => null);

    const abortEvt = sentEvents.find((e) => e.eventType === 'io.momo-studio.abort_dispatch');
    expect(abortEvt).toBeDefined();
    expect(abortEvt!.sessionId).toBe(sessChatId);
  });

  it('minor-10 回归锁：reply 到达 settle 后再触发 abort → 不再发 abort_dispatch / 无 unhandledRejection', async () => {
    const controller = new AbortController();
    const config = makeConfig({
      role: 'main',
      subAgents: [{ slug: 'worker', assignmentId: 'inst-worker', description: '执行者' }],
    });

    // 派发不等待后等待由 waitForTaskReply 显式注册（与派发事件同 taskId）——
    // abort listener 的清理语义锁在注册 / settle 路径上
    executeDispatch('worker', '干活', config, 'ss-sub', 'ss-pm', sessChatId);
    const dispatchEvt = sentEvents.find((e) => e.eventType === 'io.momo-studio.dispatch');
    expect(dispatchEvt).toBeDefined();
    const taskId = dispatchEvt!.content.task_id as string;
    const p = waitForTaskReply(taskId, 'worker', config, sessChatId, 'ss-sub', controller.signal);

    // 模拟子 agent 完成 reply
    handleTaskReplyIpc({
      type: 'task-reply',
      reply: { taskId, status: 'completed', body: 'ok' },
    });
    await p; // promise 已 settle

    // settle 后再触发 abort——旧实现因 listener 未清理会再次触发 onAbort 发出
    // abort_dispatch 给不存在的子 agent
    const abortCountBefore = sentEvents.filter((e) => e.eventType === 'io.momo-studio.abort_dispatch').length;
    controller.abort();
    // 给事件循环一帧时间让（不应触发的）handler 跑完
    await new Promise((r) => setTimeout(r, 5));
    const abortCountAfter = sentEvents.filter((e) => e.eventType === 'io.momo-studio.abort_dispatch').length;
    expect(abortCountAfter).toBe(abortCountBefore); // 关键断言：settle 后不再发
  });
});

describe('模块导出面不含 bg 派发族（P4 清场退役锁）', () => {
  it('dispatch-wait 导出不含 executeDispatchBg / executeGather / bgHandles / gatherWaiters / __resetBgStateForTest', () => {
    // P4 清场（spec §14 切片 4）删除了后台派发执行体族（dispatch_bg /
    // dispatch_gather 及其 bg 句柄表、gather 等待者、测试复位逃生门）——
    // 本文件只剩同步 dispatch / followup / wait_chains 三条等待路径。
    // 导出面锁防回潮：任何一名重新出现在 Object.keys 即红。
    const exportedKeys = Object.keys(dispatchWaitMod);
    for (const banned of [
      'executeDispatchBg',
      'executeGather',
      'bgHandles',
      'gatherWaiters',
      '__resetBgStateForTest',
    ]) {
      expect(exportedKeys).not.toContain(banned);
    }
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 派发与追问不等待（设计 2026-11-26 §6.2）：派出即返回确认形状，
// 在途判定由本地在途集承载（终态回执到达即清除——有没有等待者都算）
// ══════════════════════════════════════════════════════════════════════════

describe('派发与追问不等待（设计 2026-11-26 §6.2）', () => {
  /** seed 一条链首子行（sender = inst-sub 的 agent_user_id）——追问校验 a/c 的链行前提 */
  function seedChainFirstRow(taskId: string): void {
    insertMessage({
      sessionId: sessChatId,
      sender: 'agent-inst-sub',
      eventType: 'm.room.message',
      body: '链首子行',
      taskId,
    });
  }

  it('executeDispatch 派出后立即返回任务号且不注册等待', async () => {
    const before = sentDispatchEvents().length;
    const res = await executeDispatch('ui', '做点事', makeConfig(), 's-sub', 's-pm', sessChatId);
    expect(typeof res.taskId).toBe('string');
    expect(sentDispatchEvents().length).toBe(before + 1);
    expect(__pendingWaitCountForTest()).toBe(0);
  });

  it('executeFollowup 立即返回确认文案且不注册等待', async () => {
    const CHAIN = 'T-followup-ack';
    seedChainFirstRow(CHAIN);
    await expect(
      executeFollowup(CHAIN, '继续', makeConfig(), sessChatId, 's-pm'),
    ).resolves.toContain('已发出追问：' + CHAIN);
    expect(__pendingWaitCountForTest()).toBe(0);
  });

  it('同链结果未回时追问被人话拒绝，结果到达后可再追问', async () => {
    const { taskId } = await executeDispatch('ui', '做点事', makeConfig(), 's-sub', 's-pm', sessChatId);
    // 链行按派发生成的真实链 id 落库（校验 a/c 前提）
    seedChainFirstRow(taskId);
    await expect(executeFollowup(taskId, '继续', makeConfig(), sessChatId, 's-pm')).rejects.toThrow('上一轮仍在进行中');
    clearLocalInFlight(taskId); // Task 4 起由回执被读到时自动清除
    await expect(executeFollowup(taskId, '继续', makeConfig(), sessChatId, 's-pm')).resolves.toContain('已发出追问');
  });

  it('AL-R10：派出后不注册等待，直接投递终态 task_reply（无等待者路径）——本地在途标记被清除，追问不再被拒', async () => {
    // 派出（不注册等待）——回执此后几乎总走无等待者路径
    const { taskId } = await executeDispatch('ui', '做点事', makeConfig(), 's-sub', 's-pm', sessChatId);
    // 链行按派发生成的真实链 id 落库（校验 a/c 前提）
    seedChainFirstRow(taskId);
    expect(__localInFlightForTest()).toContain(taskId);
    // 直接投递终态回执：无等待者、不在周期链集——走「迟到回执」路径，
    // 但本地在途标记必须在解析成功后即被清除（有没有等待者都算）
    handleTaskReply({ task_id: taskId, status: 'completed', body: '结果', tool_calls_used: 0 });
    expect(__localInFlightForTest()).not.toContain(taskId);
    // 追问不再被「上一轮仍在进行中」拒绝
    await expect(executeFollowup(taskId, '继续', makeConfig(), sessChatId, 's-pm')).resolves.toContain('已发出追问');
  });

  it('AL-R10 补：畸形或未知状态的回执不清除本地在途标记（清除点在解析成功且非 in_progress 之后）', async () => {
    const { taskId } = await executeDispatch('ui', '做点事', makeConfig(), 's-sub', 's-pm', sessChatId);
    seedChainFirstRow(taskId);
    // 未知状态值（parseTaskReply 拒收）→ 解析失败早退，不清除
    handleTaskReply({ task_id: taskId, status: 'mystery', body: 'x', tool_calls_used: 0 });
    expect(__localInFlightForTest()).toContain(taskId);
    // 畸形载荷（缺 body / 缺 status）→ 同样早退，不清除
    handleTaskReply({ task_id: taskId });
    handleTaskReply({ task_id: taskId, status: 'completed' });
    expect(__localInFlightForTest()).toContain(taskId);
    // in_progress 心跳不是终态 → 不清除
    handleTaskReply({ task_id: taskId, status: 'in_progress', body: '跑着', tool_calls_used: 1 });
    expect(__localInFlightForTest()).toContain(taskId);
    // 正常终态仍清除（特征对照）
    handleTaskReply({ task_id: taskId, status: 'completed', body: '结果', tool_calls_used: 0 });
    expect(__localInFlightForTest()).not.toContain(taskId);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 等待机器语义（waitForTaskReply 原语）——自 dispatch-result-shape.test.ts 迁入
// （2026-11-26 派发不等待：该文件随 replyToToolResult 退役，等待层锁迁此保留；
// waitForTaskReply 仍是 wait_chains 阻塞等待的原语，锁定的行为不被设计推翻）
// ══════════════════════════════════════════════════════════════════════════

describe('等待机器语义（waitForTaskReply 原语）', () => {
  /** console.warn 拦截：既保测试输出干净，又让「记 warn」成为可断言的行为 */
  let warnSpy: ReturnType<typeof vi.spyOn>;
  function warns(): string[] {
    return warnSpy.mock.calls.map((c) => String(c[0]));
  }

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warnSpy.mockRestore();
  });

  /**
   * 以**指定的** taskId 起一次等待（executeDispatch 的 taskId 由
   * buildDispatchMessage 单点生成，调用方指定不了）——与 waitForTaskReply
   * 注册形态一致，跳过派发事件的发送（process.send 桩只用于收集 ack）。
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

  /** 「等待 30ms 仍未 settle」断言（挂起语义——resolve/reject 前的等待保持） */
  async function expectStillPending(p: Promise<unknown>): Promise<void> {
    await expect(Promise.race([p, new Promise((r) => setTimeout(() => r('pending'), 30))])).resolves.toBe('pending');
  }

  it('completed 回执 resolve 为带状态的 DispatchReply', async () => {
    const p = registerWaitForTest('t1', 'sess-1');
    handleTaskReply({ task_id: 't1', status: 'completed', body: '报告正文', tool_calls_used: 4 });
    expect(await p).toEqual({ taskId: 't1', status: 'completed', body: '报告正文', toolCallsUsed: 4 });
  });

  it.each(['failed', 'needs_input', 'cancelled'] as const)('%s 回执 resolve 而不是 reject', async (status) => {
    const p = registerWaitForTest('t1', 'sess-1');
    handleTaskReply({ task_id: 't1', status, body: '正文', tool_calls_used: 0 });
    await expect(p).resolves.toMatchObject({ taskId: 't1', status, body: '正文' });
  });

  it('未知状态值：不 resolve、不缓存', async () => {
    const p = registerWaitForTest('t1', 'sess-1');
    handleTaskReply({ task_id: 't1', status: 'mystery', body: 'x' });
    expect(getCachedReceipt('t1')).toBeUndefined();
    await expectStillPending(p);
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
    expect(reply.taskId).toBe('t1'); // 被打断的等待各自带自己的链 ID（裁定 R9）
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
      taskId: 't1',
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

  it.each(['completed', 'failed', 'needs_input', 'cancelled'] as const)(
    '%s 回执 resolve 后照旧发 task_reply_ack，身份与派发事件同源',
    async (status) => {
      // 预检 R2：resolve 化不得丢 ack——主进程靠它知道回执已被内联消费，
      // 不发则所有链都会在队长空闲时被落行
      executeDispatch('ui', '任务', makeConfig(), 'ss-sub', 'ss-pm', sessChatId);
      const dispatchEvt = sentDispatchEvents()[0]!;
      const taskId = dispatchEvt.content.task_id as string;
      const p = waitForTaskReply(taskId, 'ui', makeConfig(), sessChatId, 'ss-sub', undefined, undefined, 'ss-pm');
      handleTaskReply({ task_id: taskId, status, body: '正文', tool_calls_used: 0 });
      expect(await p).toMatchObject({ taskId, status, body: '正文' });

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
    await expectStillPending(p);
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
    expect(await p).toEqual({ taskId: 't1', status: 'completed', body: '完成', toolCallsUsed: 0 });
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
    await expectStillPending(p);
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

  it('集外回执：不进缓存、不发 ack、零 warn（派发不等待后这是常态路径——D19 主进程只推给在跑回合）', () => {
    applyCycleContext('sess-1', 1, ['t1']);
    handleTaskReply({ task_id: 't2', status: 'completed', body: '无关', tool_calls_used: 0 });
    expect(getCachedReceipt('t2')).toBeUndefined();
    expect(ackEvents()).toEqual([]);
    // 无等待者且不在任何周期链集的终态回执是常态路径（派发不等待后队长几乎
    // 总走这条）——warn 降级为 trace，不再刷日志面；回执不丢：主进程投递队列
    // / 空闲补投按 D19 重投，子进程按需重放
    expect(warns()).toEqual([]);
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

  // ── 多链并行（自 dispatch-result-shape.test.ts 迁入）：返回值的 taskId 各归各
  //（裁定 R9——附注要内插真实 ID，ID 不能串链）

  /** 经真实 executeDispatch 派发两条链（真实 UUID）+ waitForTaskReply 注册等待 */
  function dispatchTwo(): { pA: Promise<DispatchReply>; pB: Promise<DispatchReply>; idA: string; idB: string } {
    executeDispatch('ui', '任务 A', makeConfig(), 'ss-sub-a', 'ss-pm', sessChatId);
    executeDispatch('ui', '任务 B', makeConfig(), 'ss-sub-b', 'ss-pm', sessChatId);
    const ids = sentDispatchEvents().map((e) => e.content.task_id);
    const [idA, idB] = ids;
    if (typeof idA !== 'string' || typeof idB !== 'string') throw new Error('派发事件缺 task_id');
    return {
      pA: waitForTaskReply(idA, 'ui', makeConfig(), sessChatId, 'ss-sub-a', undefined, undefined, 'ss-pm'),
      pB: waitForTaskReply(idB, 'ui', makeConfig(), sessChatId, 'ss-sub-b', undefined, undefined, 'ss-pm'),
      idA,
      idB,
    };
  }

  it('两条链的等待同时挂起、各自 resolve：taskId 与各自派发事件的 task_id 一致', async () => {
    const { pA, pB, idA, idB } = dispatchTwo();
    expect(idA).not.toBe(idB);

    // 逆序到达：B 先完成，A 后请求裁决
    handleTaskReply({ task_id: idB, status: 'completed', body: 'B 正文', tool_calls_used: 2 });
    handleTaskReply({ task_id: idA, status: 'needs_input', body: 'A 正文', tool_calls_used: 1 });

    await expect(pA).resolves.toEqual({ taskId: idA, status: 'needs_input', body: 'A 正文', toolCallsUsed: 1 });
    await expect(pB).resolves.toEqual({ taskId: idB, status: 'completed', body: 'B 正文', toolCallsUsed: 2 });
  });

  it('两条链同被注入打断：共用同一份快照 body，taskId 仍各归各', async () => {
    const { pA, pB, idA, idB } = dispatchTwo();
    resolveCycleInject('ss-pm', '注入说明');
    const [replyA, replyB] = await Promise.all([pA, pB]);
    expect(replyA).toMatchObject({ taskId: idA, status: 'injected', toolCallsUsed: 0 });
    expect(replyB).toMatchObject({ taskId: idB, status: 'injected', toolCallsUsed: 0 });
    // body 是同一份快照（与改动前一致），不因携带 taskId 而改写
    expect(replyA.body).toBe(replyB.body);
    expect((JSON.parse(replyA.body) as { pendingChains: unknown }).pendingChains).toEqual([
      { taskId: idA, status: 'waiting' },
      { taskId: idB, status: 'waiting' },
    ]);
  });

  it('两条链同被周期结束打断：taskId 仍各归各', async () => {
    const { pA, pB, idA, idB } = dispatchTwo();
    expect(resolveCycleEnded('ss-pm', 'user')).toEqual([idA, idB]);
    const [replyA, replyB] = await Promise.all([pA, pB]);
    expect(replyA).toMatchObject({ taskId: idA, status: 'cycle_ended' });
    expect(replyB).toMatchObject({ taskId: idB, status: 'cycle_ended' });
    expect(replyA.body).toBe(JSON.stringify({ status: 'cycle_ended', reason: 'user' }));
  });
});
