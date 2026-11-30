// electron/tests/agent/cycle-closing-guard.test.ts
//
// 周期未决判定回归锁（设计 2026-11-26-autonomous-leader-continuous-reply §6.6）。
//
// 历史注记：本文件原为「回合结束守卫」回归锁（C2 Task 3）——守卫已随非阻塞
// 模型退役（Task 7，设计 §6.6「回合结束守卫退役」）：子进程不再在回合结束时
// 发起守卫查询，主进程的守卫查询路由、拦截计数、升级闭合全部移除；「自然闭
// 合」行为迁至主 agent 空闲边沿（cycle-idle-edge.test.ts）。保留下来的是
// `listUndecidedCycleChains`——空闲边沿闭合判定与硬超时收口仍消费的未决判定
// 面（含问题包登记表与队长代问的「判定即登记」收口）。
//
// 覆盖（原 ⑦ 队长主动升级组）：
//   - 队长已就该链向用户提问（绑链 question、周期号一致、待答复）→ 判为已
//     表态并就地登记问题包（source=leader）
//   - 提问属于别的周期 / 已答复 / kind 非 question / 载荷损坏或缺席 → 不算
//     已表态（链仍未决）
//
// 夹具保真度（momo-test-rules）：真实 SQLite + 真实 repo + 真实 RouterService /
// 内部事件桥 / routeDispatch（链 id 由真实 routeDispatch 注册——跨模块 ID 单点
// 生成契约）；mock 只落在进程边界（electron BrowserWindow）与 PM runner
// （结构子集）。判定面是纯主进程函数，不驱动子进程回合。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（routeDispatch → lane-status 链路消费）
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { RouterService } from '../../src/main/agent/router-service';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import { setBridgeRouter, handleChildMessage } from '../../src/main/agent/internal-event-bridge';
import {
  awaitingLeaderChains,
  listCycleEscalations,
  listUndecidedCycleChains,
  __resetCycleGuardForTest,
} from '../../src/main/agent/cycle-guard';
import { logger } from '../../src/main/logger';
import { insertHumanRequest, tryAnswer, getHumanRequest } from '../../src/main/storage/tasks/human-requests-repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import { requestHuman } from '../../src/main/task/lifecycle-runs';
import { hasOpenCycle } from '../../src/main/agent/cycle-state';
import { __resetCycleStateForTest } from '../../src/main/agent/dispatch-wait';
import { __resetCycleTimersForTest } from '../../src/main/agent/cycle-lifecycle';

// === 夹具 ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-guard-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const originalSend = process.send;
let sessChatId = '';

/** PM 结构 mock runner：本文件只装配 RouterService，不驱动子进程回合 */
function mkPmRunner(): { runner: AgentRunner; cycleNotify: ReturnType<typeof vi.fn> } {
  const cycleNotify = vi.fn();
  const runner = {
    executeTask: vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
      streamSessionId: t.streamSessionId,
    })),
    steer: vi.fn((): boolean => false),
    hasActiveForSession: vi.fn((): boolean => true),
    notifyTaskReply: vi.fn(async (): Promise<void> => {}),
    notifyCycleContext: cycleNotify,
    notifyCycleClosed: vi.fn(),
  } as unknown as AgentRunner;
  return { runner, cycleNotify };
}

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

/** fake 时钟下的确定性收敛：小步推进直至谓词成立。
 * realSetImmediate 在模块装载（真时钟）时捕获——本文件 beforeEach 先装假
 * 定时器，函数体内现取会拿到假的 setImmediate（不捕获会挂到用例超时） */
const realSetImmediate = setImmediate.bind(globalThis);
async function settleUntil(pred: () => boolean, what: string, maxMs = 20_000): Promise<void> {
  for (let elapsed = 0; elapsed < maxMs; elapsed += 20) {
    if (pred()) return;
    await new Promise<void>((resolve) => realSetImmediate(resolve));
    await vi.advanceTimersByTimeAsync(20);
  }
  if (!pred()) throw new Error(`settleUntil 超时：${what}`);
}

/** 经真实内部事件桥种一条链（routeDispatch：注册 + 落锚点 + cycle-context 通知） */
function seedChain(taskId: string, subStreamId: string): void {
  handleChildMessage({
    type: INTERNAL_EVENT_MSG,
    eventType: 'io.momo-studio.dispatch',
    sessionId: sessChatId,
    sender: 'agent-inst-pm',
    content: {
      body: `任务 ${taskId}`,
      task_id: taskId,
      dispatch_from: 'inst-pm',
      dispatch_to: 'inst-sub1',
      sub_stream_session_id: subStreamId,
    },
  });
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-sub1']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'cycle-guard' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub1', false);
  sessChatId = sess.id;

  __resetDispatchRegistryForTest();
  __resetCycleStateForTest();
  __resetCycleGuardForTest();
  __resetCycleTimersForTest();
  vi.useFakeTimers();

  // process.send 桩：内部事件照收并驱动 RouterService（handleChildMessage 是
  // 本文件装配真实链的唯一事件入口），不收集、不断言——防通道缺失噪声
  process.env.MOMO_RUNTIME_CHILD = '1';
  process.send = ((msg: unknown, callback?: (err: Error | null) => void): boolean => {
    const m = msg as InternalEventMsg;
    if (m?.type === INTERNAL_EVENT_MSG) {
      handleChildMessage(msg, m.sender);
    }
    if (callback) callback(null);
    return true;
  }) as NonNullable<typeof process.send>;
});

afterEach(() => {
  setBridgeRouter(null);
  process.send = originalSend;
  delete process.env.MOMO_RUNTIME_CHILD;
  vi.useRealTimers();
  __resetDispatchRegistryForTest();
  __resetCycleStateForTest();
  __resetCycleGuardForTest();
  __resetCycleTimersForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 组装 RouterService（PM 结构 mock + sub 结构 mock）并挂真实桥 */
function mkSvc(pm: ReturnType<typeof mkPmRunner>): RouterService {
  const sub = {
    executeTask: vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
      streamSessionId: t.streamSessionId,
    })),
  } as unknown as AgentRunner;
  const svc = new RouterService({ runners: new Map([['inst-pm', pm.runner], ['inst-sub1', sub]]) });
  setBridgeRouter(svc);
  return svc;
}

// ══════════════════════════════════════════════════════════════════════════
// 未决判定：队长主动升级（判定即登记）与各类不命中形态
// ══════════════════════════════════════════════════════════════════════════

/** 真实锚点行 rowid（生产 payloadJson.cycleRef 的对账键——按真实形状构造） */
function anchorRowId(): number {
  const row = getDb()
    .prepare(
      `SELECT rowid AS rid FROM messages
       WHERE session_id = ? AND sender = 'system' AND event_type = 'cycle_anchor' LIMIT 1`,
    )
    .get(sessChatId) as { rid: number } | undefined;
  if (!row) throw new Error('锚点行不存在');
  return row.rid;
}

/** 种一条队长代问的 human_requests 行（周期号 / kind / payload 按用例变化；
 *  已答复路径不在此翻状态——用真实 tryAnswer 原子门闩，见对应用例）。
 *  卡按生产形态（AL-R36）绑该链的活动 run——task-tools 的 request_human 落卡
 *  时，被问链是本会话活动任务即绑 activeRun.id（executionSessionId 对上本会话）；
 *  链被中止时该卡先命中 cancelActiveRun 的按 run 顶替（superseded）。判定面
 *  用例的链经真实 routeDispatch 已有活动 run，本文件的 seed 实际都会绑上
 *  activeRun.id——「无活动 run 则不绑」的生产 boundRunId=null 回落分支在本
 *  文件走不到，别把它当本桩的既有覆盖面。 */
function seedLeaderQuestion(overrides: {
  cycleNo?: number;
  kind?: 'question' | 'manual_action' | 'tool_gate';
  payloadJson?: string | null;
} = {}): { id: string } {
  const activeRun = getActiveRun('T-leader-q');
  return insertHumanRequest({
    sessionId: sessChatId,
    kind: overrides.kind ?? 'question',
    title: '验收口径',
    prompt: '按原口径验收吗？',
    taskId: 'T-leader-q',
    ...(activeRun ? { runId: activeRun.id } : {}),
    payloadJson:
      overrides.payloadJson !== undefined
        ? overrides.payloadJson
        : JSON.stringify({ cycleRef: { cycleNo: overrides.cycleNo ?? 1, anchorRowId: anchorRowId() } }),
  });
}

describe('listUndecidedCycleChains：队长代问的问题包与各类不命中形态', () => {
  it('队长已就该链向用户提问（绑链 question、周期号一致、待答复）→ 判为已表态并登记问题包（source=leader）', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-leader-q', 'ss-leader-q');
    await settleUntil(() => dispatchRegistry.get('T-leader-q')?.status === 'in_flight', '链注册');
    seedLeaderQuestion();

    expect(listUndecidedCycleChains(sessChatId, 1)).toEqual([]);
    expect(listCycleEscalations(sessChatId, 1)[0]).toMatchObject({
      taskId: 'T-leader-q',
      cycleNo: 1,
      sessionId: sessChatId,
      source: 'leader',
      note: '队长已代问用户，等待答复',
    });
  });

  it('提问属于别的周期：不算已表态（链仍未决，不登记）', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-leader-q', 'ss-leader-q');
    await settleUntil(() => dispatchRegistry.get('T-leader-q')?.status === 'in_flight', '链注册');
    seedLeaderQuestion({ cycleNo: 2 });

    expect(listUndecidedCycleChains(sessChatId, 1)).toEqual([
      { taskId: 'T-leader-q', state: 'in_flight' },
    ]);
    expect(listCycleEscalations(sessChatId, 1)).toHaveLength(0);
  });

  it('提问已经答复：不算已表态（链仍未决）', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-leader-q', 'ss-leader-q');
    await settleUntil(() => dispatchRegistry.get('T-leader-q')?.status === 'in_flight', '链注册');
    const row = seedLeaderQuestion();
    expect(tryAnswer(row.id, JSON.stringify({ answer: '按原口径' }), 'node-1')).toEqual({ ok: true });

    expect(listUndecidedCycleChains(sessChatId, 1)).toEqual([
      { taskId: 'T-leader-q', state: 'in_flight' },
    ]);
    expect(listCycleEscalations(sessChatId, 1)).toHaveLength(0);
  });

  it('kind 非 question（manual_action / tool_gate）：不算已表态', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-leader-q', 'ss-leader-q');
    await settleUntil(() => dispatchRegistry.get('T-leader-q')?.status === 'in_flight', '链注册');
    seedLeaderQuestion({ kind: 'manual_action' });
    seedLeaderQuestion({ kind: 'tool_gate' });

    expect(listUndecidedCycleChains(sessChatId, 1)).toEqual([
      { taskId: 'T-leader-q', state: 'in_flight' },
    ]);
    expect(listCycleEscalations(sessChatId, 1)).toHaveLength(0);
  });

  it('payloadJson 损坏或缺席：不抛、不算已表态（错误路径专项）', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-leader-q', 'ss-leader-q');
    await settleUntil(() => dispatchRegistry.get('T-leader-q')?.status === 'in_flight', '链注册');
    seedLeaderQuestion({ payloadJson: 'not-json{' });
    seedLeaderQuestion({ payloadJson: null });

    expect(() => listUndecidedCycleChains(sessChatId, 1)).not.toThrow();
    expect(listUndecidedCycleChains(sessChatId, 1)).toEqual([
      { taskId: 'T-leader-q', state: 'in_flight' },
    ]);
    expect(listCycleEscalations(sessChatId, 1)).toHaveLength(0);
  });

  it('已交付完成（completed = 交回即完成）：判为已表态——闭合判定不再等它（L14 直接锁）', async () => {
    // 判定序「completed=accepted = 已表态」的直接锁：既有用例
    // 只覆盖在途（未决）与 needs_input（裁决等待）两格。本条走真实全链
    // ——settle → 落定直达 completed（交回即完成，2026-11-29 设计 §5.2）——
    // 把「已表态」格钉进锁面：判定序把 completed 误判
    // 未决的变异下，本条与 idle-edge 的「链全部交付后 natural 闭合」同红。
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-accepted', 'ss-accepted');
    await settleUntil(() => dispatchRegistry.get('T-accepted')?.status === 'in_flight', '链注册');
    handleChildMessage({
      type: INTERNAL_EVENT_MSG,
      eventType: 'io.momo-studio.task_reply',
      sessionId: sessChatId,
      sender: 'agent-inst-sub1',
      content: {
        task_id: 'T-accepted',
        status: 'completed',
        body: '交付完成',
        tool_calls_used: 1,
        reply_to: 'inst-pm',
      },
    });
    await settleUntil(
      () =>
        (getDb().prepare('SELECT status FROM tasks WHERE id = ?').get('T-accepted') as
          | { status: string }
          | undefined)?.status === 'completed',
      '链交回即完成（completed）',
    );
    expect(
      (getDb().prepare('SELECT status FROM tasks WHERE id = ?').get('T-accepted') as { status: string }).status,
    ).toBe('completed');
    // 已完成 = 已表态：未决判定为空、无问题包登记
    expect(listUndecidedCycleChains(sessChatId, 1)).toEqual([]);
    expect(listCycleEscalations(sessChatId, 1)).toHaveLength(0);
  });

  it('任务行 submitted 的派发链不再算未决：warn 后按已表态（不变量违例路径）', async () => {
    // 交回即完成（2026-11-29 设计 §5.2）后生产不再产生「链 settle 而任务行停
    // 在 submitted」的形态——该形态只剩不变量违例（历史残留 / 写路径缺陷）。
    // 判定对它 warn 后按已表态跳过（不楔死周期），未决清单不再有 submitted 类。
    // 夹具经真实全链 settle 直达 completed 后，测试直写 DB 把任务行翻回
    // submitted 构造违例形态（lifecycle-runs-dispatch-complete 同款先例）。
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-stuck', 'ss-stuck');
    await settleUntil(() => dispatchRegistry.get('T-stuck')?.status === 'in_flight', '链注册');
    handleChildMessage({
      type: INTERNAL_EVENT_MSG,
      eventType: 'io.momo-studio.task_reply',
      sessionId: sessChatId,
      sender: 'agent-inst-sub1',
      content: {
        task_id: 'T-stuck',
        status: 'completed',
        body: '交付完成',
        tool_calls_used: 1,
        reply_to: 'inst-pm',
      },
    });
    await settleUntil(
      () =>
        (getDb().prepare('SELECT status FROM tasks WHERE id = ?').get('T-stuck') as
          | { status: string }
          | undefined)?.status === 'completed',
      '链交回即完成（completed）',
    );
    // 不变量违例构造：链已 done、任务行被翻回 submitted（生产写路径不可达）
    getDb().prepare(`UPDATE tasks SET status = 'submitted' WHERE id = ?`).run('T-stuck');
    expect(dispatchRegistry.get('T-stuck')?.status).toBe('done');
    const warnSpy = vi.spyOn(logger, 'warn');

    expect(listUndecidedCycleChains(sessChatId, 1)).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      '未决判定：派发链处于 submitted（不变量违例），按已表态处理',
      expect.objectContaining({ sessionId: sessChatId, cycleNo: 1, taskId: 'T-stuck' }),
    );
    warnSpy.mockRestore();
  });

  it('awaitingLeaderChains 只返回 waiting_leader（waiting_user 等用户答复，不进清单）', async () => {
    // 一条 needs_input 在途链（registry in_flight + needs_input → waiting_leader）
    // + 一条等用户答复链（registry done + 任务行 waiting_human → waiting_user）
    // ——收窄后叫起清单只剩 waiting_leader 一种载体
    const pm = mkPmRunner();
    mkSvc(pm);
    // waiting_leader：needs_input 带裁决结构（保持 in_flight 等队长拍板）
    seedChain('T-adj', 'ss-adj');
    await settleUntil(() => dispatchRegistry.get('T-adj')?.status === 'in_flight', '链注册');
    handleChildMessage({
      type: INTERNAL_EVENT_MSG,
      eventType: 'io.momo-studio.task_reply',
      sessionId: sessChatId,
      sender: 'agent-inst-sub1',
      content: {
        task_id: 'T-adj',
        status: 'needs_input',
        body: JSON.stringify({
          adjudication: { title: '二选一', prompt: '请拍板', options: [] },
        }),
        reply_to: 'inst-pm',
      },
    });
    await settleUntil(() => dispatchRegistry.get('T-adj')?.outcome === 'needs_input', '链进入裁决等待');
    // waiting_user：链在途时先挂一条未决人工请求——manual_action 类代问经服务入口
    // requestHuman → enterWaitingHuman（任务行 waiting_human；kind 非 question，
    // 判定序 1.5 不命中），随后交回：账本层「run 已等待中」幂等闸跳过（不落定、
    // 不改绑）而 registry 已 settle（done）——周期视角「等用户答复，未登记问题包」
    // （cycle-idle-edge 同款真实载体。整分支评审 F-R2 之后的口径：run 仍 running
    // 时 completed 回执撞未决请求不再转等待，而是改绑会话级后落定——那种形态
    // 见 dispatch-task-ledger.test.ts）
    seedChain('T-wait-user', 'ss-wait-user');
    await settleUntil(() => dispatchRegistry.get('T-wait-user')?.status === 'in_flight', '链注册');
    const waitUserReq = requestHuman({
      sessionId: sessChatId,
      kind: 'manual_action',
      title: '需要人工操作',
      prompt: '在运行面板确认',
      taskId: 'T-wait-user',
      runId: getActiveRun('T-wait-user')!.id,
    });
    handleChildMessage({
      type: INTERNAL_EVENT_MSG,
      eventType: 'io.momo-studio.task_reply',
      sessionId: sessChatId,
      sender: 'agent-inst-sub1',
      content: {
        task_id: 'T-wait-user',
        status: 'completed',
        body: '做完了',
        tool_calls_used: 0,
        reply_to: 'inst-pm',
      },
    });
    await settleUntil(
      () => dispatchRegistry.get('T-wait-user')?.status === 'done',
      '链交回（registry settle）',
    );
    // 回执到达后链仍在等待：任务行 waiting_human、请求仍绑在任务上（未被改绑、
    // 链未被落定——run 已等待中的回执由幂等闸承接）
    expect(getTask('T-wait-user')!.status).toBe('waiting_human');
    expect(getHumanRequest(waitUserReq.id)!.taskId).toBe('T-wait-user');
    expect(dispatchRegistry.get('T-wait-user')?.status).toBe('done');

    expect(listUndecidedCycleChains(sessChatId, 1)).toEqual([
      { taskId: 'T-adj', state: 'waiting_leader' },
      { taskId: 'T-wait-user', state: 'waiting_user' },
    ]);
    expect(awaitingLeaderChains(sessChatId, 1)).toEqual([
      { taskId: 'T-adj', state: 'waiting_leader' },
    ]);
  });

  it('守卫线协议已退役：内部事件桥不再接受 cycle-guard-query 路由（回归锁）', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-retired', 'ss-retired');
    await settleUntil(() => dispatchRegistry.get('T-retired')?.status === 'in_flight', '链注册');

    // 旧线协议事件直投桥：无路由消费（RouterService.routeEvent 的守卫分支已删）
    // ——周期不得被旧形态查询闭合或拦截，runner 无任何守卫应答
    handleChildMessage({
      type: INTERNAL_EVENT_MSG,
      eventType: 'io.momo-studio.cycle-guard-query',
      sessionId: sessChatId,
      sender: 'agent-inst-pm',
      content: { session_id: sessChatId, cycle_no: 1, task_ids: ['T-retired'] },
    });
    await settleUntil(() => hasOpenCycle(sessChatId).open, '周期状态稳定');
    expect(hasOpenCycle(sessChatId).open).toBe(true);
    expect(listUndecidedCycleChains(sessChatId, 1)).toEqual([
      { taskId: 'T-retired', state: 'in_flight' },
    ]);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 闭合中止步骤对「已代问的链」的放行（AL-R35，设计 §6.6）
// ══════════════════════════════════════════════════════════════════════════

describe('endCycle 中止步骤：已代问的链按 AL-R35 放行', () => {
  /** 种链 + 真实 task_reply（needs_input + 裁决载荷）→ 裁决分流 + 例外投递。
   *  与文件内其余用例同口径：真实桥 + 真实 routeTaskReply（registry / 账本 /
   *  回执行 / 投递队列全真实），不驱动子进程回合。 */
  async function seedAdjudicationChain(taskId: string): Promise<void> {
    seedChain(taskId, `ss-${taskId}`);
    await settleUntil(() => dispatchRegistry.get(taskId)?.status === 'in_flight', '链注册');
    handleChildMessage({
      type: INTERNAL_EVENT_MSG,
      eventType: 'io.momo-studio.task_reply',
      sessionId: sessChatId,
      sender: 'agent-inst-sub1',
      content: {
        task_id: taskId,
        status: 'needs_input',
        body: JSON.stringify({
          adjudication: { title: '登录方案二选一', prompt: '请拍板', options: [] },
        }),
        reply_to: 'inst-pm',
      },
    });
    await settleUntil(
      () => dispatchRegistry.get(taskId)?.outcome === 'needs_input',
      '链进入裁决等待（needs_input）',
    );
  }

  it('(a) natural 闭合：已代问的在途裁决链被放行——registry 仍在途、任务行 waiting_human、问题卡 pending、不在 abortedChains', async () => {
    const pm = mkPmRunner();
    const svc = mkSvc(pm);
    await seedAdjudicationChain('T-leader-q');
    seedLeaderQuestion();

    // 生产空闲边沿的第一步：closeOrRemindOnIdle → listUndecidedCycleChains——
    // 规则 1.5「判定即登记」（队长代问 → 就地登记问题包 → 判为已表态）在此
    // 发生；AL-R35 放行的正是这条已登记的链。未决为空即判定的直接证据
    expect(listUndecidedCycleChains(sessChatId, 1)).toEqual([]);

    const out = svc.endCycle(sessChatId, 'natural');
    expect(out).toMatchObject({ status: 'closed', cycleNo: 1 });
    expect(out.abortedChains).not.toContain('T-leader-q');
    // AL-R35：链继续等用户（registry 在途 + 裁决态、任务行等人、卡待答复）
    expect(dispatchRegistry.get('T-leader-q')).toMatchObject({
      status: 'in_flight',
      outcome: 'needs_input',
    });
    expect(
      getDb().prepare('SELECT status FROM tasks WHERE id = ?').get('T-leader-q'),
    ).toMatchObject({ status: 'waiting_human' });
    const card = getDb()
      .prepare(`SELECT status, payload_json FROM human_requests WHERE task_id = ? AND kind = 'question'`)
      .get('T-leader-q') as { status: string; payload_json: string | null };
    expect(card.status).toBe('pending');
    expect(JSON.parse(card.payload_json ?? '{}')).toMatchObject({
      cycleRef: { cycleNo: 1, anchorRowId: anchorRowId() },
    });
    // 汇总卡对该链落「队长已代问用户」（cycle-summary 判定序：escalationRegistry 命中）
    const summaryRow = getDb()
      .prepare(`SELECT body FROM messages WHERE session_id = ? AND event_type = 'cycle_summary'`)
      .get(sessChatId) as { body: string };
    const summary = JSON.parse(summaryRow.body) as {
      verdicts: Array<{ taskId: string; outcome: string; note: string }>;
    };
    expect(summary.verdicts).toEqual([
      { taskId: 'T-leader-q', outcome: 'escalated', note: '队长已代问用户，等待答复' },
    ]);
    // 锚点 closed、登记面在案
    expect(hasOpenCycle(sessChatId)).toMatchObject({ open: false });
    expect(listCycleEscalations(sessChatId, 1)).toHaveLength(1);
  });

  it('(b) natural 闭合：needs_input 但没有队长问题（提醒后仍未表态）→ 照旧被中止', async () => {
    const pm = mkPmRunner();
    const svc = mkSvc(pm);
    await seedAdjudicationChain('T-noq');

    const out = svc.endCycle(sessChatId, 'natural');
    expect(out.abortedChains).toEqual(['T-noq']);
    expect(dispatchRegistry.get('T-noq')?.status).toBe('cancelled');
    expect(
      getDb().prepare('SELECT status FROM tasks WHERE id = ?').get('T-noq'),
    ).toMatchObject({ status: 'cancelled' });
  });

  it('(c) user 闭合：代问过的链照旧被中止（急停不受 AL-R35 影响）', async () => {
    const pm = mkPmRunner();
    const svc = mkSvc(pm);
    await seedAdjudicationChain('T-leader-q');
    seedLeaderQuestion();

    const out = svc.endCycle(sessChatId, 'user');
    expect(out.abortedChains).toEqual(['T-leader-q']);
    expect(dispatchRegistry.get('T-leader-q')?.status).toBe('cancelled');
    // 结局与 (b) 的任务行口径对称：中止走 ledgerCancelDispatch → markTaskCancelled
    // ——任务行 cancelled
    expect(
      getDb().prepare('SELECT status FROM tasks WHERE id = ?').get('T-leader-q'),
    ).toMatchObject({ status: 'cancelled' });
    // 代问卡结局（AL-R36 按生产形态）：生产代问的卡绑了链的活动 run（task-tools
    // 的 request_human 落卡——被问链是本会话活动任务即绑 runId），链被中止时
    // cancelActiveRun 的 supersedePendingByRun 先命中按 run 顶替 → superseded；
    // markTaskCancelled 的 cancelPendingByTask 只兜底未绑 run 的卡
    expect(
      getDb()
        .prepare(`SELECT status FROM human_requests WHERE task_id = ? AND kind = 'question'`)
        .get('T-leader-q'),
    ).toMatchObject({ status: 'superseded' });
  });

  it('(d) timeout 闭合：代问过的链照旧被中止（到点仍中止在途链）', async () => {
    const pm = mkPmRunner();
    const svc = mkSvc(pm);
    await seedAdjudicationChain('T-leader-q');
    seedLeaderQuestion();

    const out = svc.endCycle(sessChatId, 'timeout', 'inst-pm');
    expect(out.abortedChains).toEqual(['T-leader-q']);
    expect(dispatchRegistry.get('T-leader-q')?.status).toBe('cancelled');
    // 结局与 (c) 对称：任务行 cancelled + 代问卡 superseded（卡绑链的活动 run，
    // 中止时先命中按 run 顶替——同 (c) 的生产形态依据）
    expect(
      getDb().prepare('SELECT status FROM tasks WHERE id = ?').get('T-leader-q'),
    ).toMatchObject({ status: 'cancelled' });
    expect(
      getDb()
        .prepare(`SELECT status FROM human_requests WHERE task_id = ? AND kind = 'question'`)
        .get('T-leader-q'),
    ).toMatchObject({ status: 'superseded' });
    // timeout 的未决登记兜底仍在（b0——硬超时无人在场）
    expect(listCycleEscalations(sessChatId, 1).find((e) => e.taskId === 'T-leader-q')).toBeDefined();
  });

  it('(e) 未绑 run 的卡走任务级兜底：链账本 settle 落下的「等待人工输入」卡（无 runId）在闭合中止后 → cancelled', async () => {
    // L27（必做，Task 12 熔断后控制方裁定延后）：markTaskCancelled →
    // cancelPendingByTask 的任务级兜底此前走不到——(c)(d) 的代问卡按生产
    // 形态绑了链的活动 run，中止时 cancelActiveRun 的按 run 顶替
    //（supersedePendingByRun）先命中，撤掉 cancelPendingByTask 全套件零红。
    // 本条按生产形态构造未绑 run 的卡：链账本 settle 的 needs_input **无
    // adjudication 结构** → dispatch-task-ledger requestHuman 落卡（不传 runId
    // → run_id=null），链被中止时按 run 顶替命中不了它——只有
    // cancelPendingByTask 能把它关掉。变异撤该调用 → 卡恒 pending，此断言红。
    const pm = mkPmRunner();
    const svc = mkSvc(pm);
    seedChain('T-norun', 'ss-T-norun');
    await settleUntil(() => dispatchRegistry.get('T-norun')?.status === 'in_flight', '链注册');
    // needs_input + 普通文本 body（无 adjudication）→ 账本走 requestHuman 落卡
    handleChildMessage({
      type: INTERNAL_EVENT_MSG,
      eventType: 'io.momo-studio.task_reply',
      sessionId: sessChatId,
      sender: 'agent-inst-sub1',
      content: {
        task_id: 'T-norun',
        status: 'needs_input',
        body: '需要人工补充凭据（无裁决结构）',
        reply_to: 'inst-pm',
      },
    });
    // 前提自证（生产形态）：卡 pending 且未绑 run；任务行经 requestHuman 的
    // enterWaitingHuman 落 waiting_human
    await settleUntil(() => {
      const card = getDb()
        .prepare(`SELECT status, run_id FROM human_requests WHERE task_id = 'T-norun' AND kind = 'question'`)
        .get() as { status: string; run_id: string | null } | undefined;
      return card !== undefined && card.status === 'pending';
    }, '链账本落卡（等待人工输入）');
    const cardBefore = getDb()
      .prepare(`SELECT status, run_id FROM human_requests WHERE task_id = 'T-norun' AND kind = 'question'`)
      .get() as { status: string; run_id: string | null };
    expect(cardBefore.run_id).toBeNull();
    expect(
      getDb().prepare('SELECT status FROM tasks WHERE id = ?').get('T-norun'),
    ).toMatchObject({ status: 'waiting_human' });

    const out = svc.endCycle(sessChatId, 'user');
    expect(out.abortedChains).toEqual(['T-norun']);
    expect(dispatchRegistry.get('T-norun')?.status).toBe('cancelled');
    // 任务级兜底：卡未绑 run（按 run 顶替命中不了）→ cancelPendingByTask
    // 把它关成 cancelled。变异撤 markTaskCancelled 尾行的 cancelPendingByTask
    // → 卡恒 pending，此断言红
    expect(
      getDb()
        .prepare(`SELECT status FROM human_requests WHERE task_id = 'T-norun' AND kind = 'question'`)
        .get(),
    ).toMatchObject({ status: 'cancelled' });
  });
});
