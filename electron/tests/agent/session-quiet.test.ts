// electron/tests/agent/session-quiet.test.ts
//
// 会话安静边沿的托盘监听口（spec 2026-12-29-system-tray §5.2.2 / §5.2.3）：
// onPmIdle 按表逐行发射 SessionQuietEvent——预算耗尽挂起 / 其它强制收尾 /
// 闭合判定结果（no-cycle / closed 发 done；waiting / reminded 不发）；用户
// 自己按的停止（stopAll 打的 stoppedSessions 标记）不通知；非 leader 边沿、
// 回执投递 / 提醒叫起了回合的边沿都不发。监听器异常被隔离，收尾路径照常。
//
// fixture 保真度（momo-test-rules）：沿用 cycle-idle-edge.test.ts——真实 SQLite
// + 真实 RouterService / dispatchRegistry / cycle-lifecycle / 真实看门狗（fake
// 时钟推进）全链；mock 只落在 runner 进程边界与 electron BrowserWindow。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { insertCycleAnchor, hasOpenCycle } from '../../src/main/agent/cycle-state';
import {
  __resetDispatchRegistryForTest,
  dispatchRegistry,
} from '../../src/main/agent/dispatch-registry';
import {
  DISPATCH_EVENT_TYPE,
  TASK_REPLY_EVENT_TYPE,
} from '../../src/main/agent/dispatch';
import {
  RouterService,
  __resetCycleInjectForTest,
  __resetIdleEdgeStateForTest,
  addSessionQuietListener,
  notifySessionQuiet,
  type SessionQuietKind,
  type InternalEvent,
} from '../../src/main/agent/router-service';
import { registerLane, clearLaneIfMatch, getLaneOf, __clearLaneForTest } from '../../src/main/agent/session-lane';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import { __resetCycleStateForTest } from '../../src/main/agent/dispatch-wait';
import { __resetCycleTimersForTest } from '../../src/main/agent/cycle-lifecycle';
import { __resetCycleGuardForTest } from '../../src/main/agent/cycle-guard';
import { updateGlobalSettings } from '../../src/main/settings/crud';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-session-quiet-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const DEFAULT_TIMEOUT_MIN = 60;

/** 双成员会话（inst-pm leader + inst-sub）——周期 / 派发场景 */
let sess1 = '';
/** 单 agent 会话（只有 leader 一个成员）——无周期的快速会话形态 */
let quickSess = '';

/** mock runner：进程边界结构子集——executeTask 捕获 TaskConfig、steer / 忙碌可控 */
interface MockRunner {
  runner: AgentRunner;
  executeTask: ReturnType<typeof vi.fn>;
  steer: ReturnType<typeof vi.fn>;
  setActiveForSession: (busy: boolean) => void;
}

function mkRunner(opts: { steerResult?: boolean } = {}): MockRunner {
  const executeTask = vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
    streamSessionId: t.streamSessionId,
  }));
  const steer = vi.fn((): boolean => opts.steerResult ?? true);
  let activeForSession = false;
  const runner = {
    executeTask,
    steer,
    notifyTaskReply: vi.fn(async (): Promise<void> => undefined),
    abortTasksBySession: vi.fn((): boolean => false),
    hasActiveForSession: (_sessionId: string): boolean => activeForSession,
    setActiveForSession: (busy: boolean): void => {
      activeForSession = busy;
    },
  } as unknown as AgentRunner;
  return {
    runner,
    executeTask,
    steer,
    setActiveForSession: (busy) => {
      activeForSession = busy;
    },
  };
}

let pm: MockRunner;
let sub: MockRunner;
let svc: RouterService;
let ensureRunner: ReturnType<typeof vi.fn>;
const runners = new Map<string, AgentRunner>();

/** 监听器收集器（逐例重建，beforeEach 里接） */
let quietEvents: Array<{ sessionId: string; kind: SessionQuietKind }> = [];

function mkEvent(
  type: string,
  content: Record<string, unknown>,
  roomId: string,
  sender: string,
): InternalEvent {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => roomId,
  };
}

/** PM 派发（真实 routeDispatch：注册链 + 落锚点） */
async function dispatchIn(sessionId: string, taskId: string): Promise<void> {
  await svc.routeEvent(
    mkEvent(
      DISPATCH_EVENT_TYPE,
      {
        body: `任务 ${taskId}`,
        task_id: taskId,
        dispatch_from: 'inst-pm',
        dispatch_to: 'inst-sub',
        sub_stream_session_id: `ss-${taskId}`,
      },
      sessionId,
      'agent-inst-pm',
    ),
    'owner',
    null,
    'inst-sub',
  );
}

async function dispatchOne(sessionId: string, taskId = 't-1'): Promise<void> {
  await dispatchIn(sessionId, taskId);
}

/** 子 agent 终态回执（真实 routeTaskReply：settle + 落行 + 投递队列） */
async function settleIn(
  sessionId: string,
  taskId: string,
  status: 'completed' | 'failed' | 'needs_input' = 'completed',
): Promise<void> {
  await svc.routeEvent(
    mkEvent(
      TASK_REPLY_EVENT_TYPE,
      {
        task_id: taskId,
        status,
        body: status === 'completed' ? '做完了' : status === 'failed' ? '失败了' : '需要输入',
        tool_calls_used: 0,
        reply_to: 'inst-pm',
      },
      sessionId,
      'agent-inst-sub',
    ),
    'owner',
    null,
    'inst-pm',
  );
}

/** 例外回执落定（needs_input → 例外立即叫起一次） */
async function settleNeedsInput(sessionId: string, taskId: string): Promise<void> {
  await dispatchIn(sessionId, taskId);
  await settleIn(sessionId, taskId, 'needs_input');
}

/** PM 空闲入口（cycle-idle-edge 同款）：仿真「回合结束」的完整语义再调 onPmIdle */
function idle(
  sessionId: string,
  opts: { forcedExit?: boolean; finishReason?: 'stop' | 'budget_exhausted' | 'error' | 'interrupted' } = {},
): void {
  const lane = getLaneOf(sessionId, 'inst-pm');
  if (lane) clearLaneIfMatch(sessionId, lane.streamSessionId);
  pm.setActiveForSession(false);
  svc.onPmIdle(sessionId, 'inst-pm', opts.forcedExit ?? false, 0, opts.finishReason ?? 'stop');
}

/** wake 派发是异步落地的——等稳再断言 */
async function flushWake(): Promise<void> {
  await vi.advanceTimersByTimeAsync(20);
}

function wakeCallsFor(sessionId: string): TaskConfig[] {
  return pm.executeTask.mock.calls
    .map((c) => c[0] as TaskConfig)
    .filter((t) => t.turnKind === 'wake' && t.executionSessionId === sessionId);
}

function wakeCount(sessionId: string = sess1): number {
  return wakeCallsFor(sessionId).length;
}

function lastWake(sessionId: string = sess1): TaskConfig {
  const calls = wakeCallsFor(sessionId);
  return calls[calls.length - 1]!;
}

/** 主 agent 在忙（有活跃回合） */
function leaderBusyWithStream(streamSessionId: string, sessionId: string = sess1): void {
  pm.setActiveForSession(true);
  registerLane(sessionId, { taskId: null, streamSessionId, assignmentId: 'inst-pm' });
}

/** 主 agent 回合真实收尾（清车道条目 + 活跃表归零） */
function leaderRoundEnded(streamSessionId: string, sessionId: string = sess1): void {
  pm.setActiveForSession(false);
  clearLaneIfMatch(sessionId, streamSessionId);
}

/** fireHardTimeout：fake 时钟推进过默认硬超时（走真看门狗——不造状态） */
async function fireHardTimeout(): Promise<void> {
  await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MIN * 60_000 + 1_000);
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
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
  const s1 = insertSession({ workspaceId: 'ws', title: 'session-quiet' });
  addSessionMember(s1.id, 'inst-pm', true);
  addSessionMember(s1.id, 'inst-sub', false);
  sess1 = s1.id;
  // 单 agent 会话（快速会话形态）：只有 leader 一个成员
  const sq = insertSession({ workspaceId: 'ws', title: 'session-quiet-quick' });
  addSessionMember(sq.id, 'inst-pm', true);
  quickSess = sq.id;
  updateGlobalSettings({ cycleHardTimeoutMin: DEFAULT_TIMEOUT_MIN });
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
  __resetCycleStateForTest();
  __resetCycleTimersForTest();
  __resetCycleGuardForTest();
  __resetCycleInjectForTest();
  // 同时清空会话安静监听器集（__resetIdleEdgeStateForTest 的扩展职责）
  __resetIdleEdgeStateForTest();
  quietEvents = [];
  addSessionQuietListener((e) => quietEvents.push(e));
  pm = mkRunner();
  sub = mkRunner();
  ensureRunner = vi.fn(async (): Promise<void> => undefined);
  runners.clear();
  runners.set('inst-pm', pm.runner);
  runners.set('inst-sub', sub.runner);
  svc = new RouterService({ runners, ensureRunner });
  vi.useFakeTimers();
});

afterEach(() => {
  svc.stop();
  vi.useRealTimers();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
  __resetCycleStateForTest();
  __resetCycleTimersForTest();
  __resetCycleGuardForTest();
  __resetCycleInjectForTest();
  __resetIdleEdgeStateForTest();
});

describe('会话安静边沿（spec §5.2.2 表，逐行）', () => {
  it('单 agent 会话（无周期）leader 正常收尾 → 恰一次 { kind: "done" }', () => {
    expect(hasOpenCycle(quickSess).open).toBe(false); // 前提：无周期
    idle(quickSess, { finishReason: 'stop' });
    expect(quietEvents).toEqual([{ sessionId: quickSess, kind: 'done' }]);
  });

  it('周期 natural 闭合 → 恰一次 done', () => {
    insertCycleAnchor(sess1, []);
    expect(hasOpenCycle(sess1).open).toBe(true);
    idle(sess1, { finishReason: 'stop' });
    expect(hasOpenCycle(sess1).open).toBe(false); // 前提自证：确实闭合
    expect(quietEvents).toEqual([{ sessionId: sess1, kind: 'done' }]);
  });

  it('硬超时闭合后的收尾回合 → 恰一次 done', async () => {
    await dispatchOne(sess1); // 落锚点 + 在途链
    dispatchRegistry.settle('t-1', 'completed', '测试落定（硬超时收尾前提：周期内已无在途链）');
    await fireHardTimeout(); // endCycle('timeout') 闭合 + 叫起收尾回合
    await flushWake();
    // 硬超时闭合本身不经过 onPmIdle——不通知
    expect(quietEvents).toEqual([]);
    expect(wakeCount()).toBe(1); // 前提自证：收尾回合确实被叫起
    leaderRoundEnded(lastWake().streamSessionId); // 收尾回合结束
    idle(sess1, { finishReason: 'stop' }); // 收尾回合的空闲边沿：周期已被闭合 → no-cycle
    expect(quietEvents).toEqual([{ sessionId: sess1, kind: 'done' }]); // 恰一次
  });

  it('仍有在途链 → 不发', async () => {
    await dispatchOne(sess1);
    idle(sess1, { finishReason: 'stop' });
    await flushWake();
    expect(hasOpenCycle(sess1).open).toBe(true); // 前提自证：周期开着（waiting）
    expect(quietEvents).toEqual([]);
  });

  it('回执投递叫起了回合 → 不发', async () => {
    // 忙时注入未确认回执（不回已读确认）→ 空闲边沿 onLeaderIdle 重投叫起新回合
    await dispatchIn(sess1, 't-redeliver');
    leaderBusyWithStream('ssi-t-redeliver');
    await settleIn(sess1, 't-redeliver'); // 忙时注入（steer），未确认
    leaderRoundEnded('ssi-t-redeliver');
    idle(sess1, { finishReason: 'stop' }); // 空闲边沿：重投叫起
    await flushWake();
    expect(wakeCount()).toBe(1); // 前提自证：确实叫起了回合（还有回合在跑）
    expect(quietEvents).toEqual([]);
  });

  it('首次收尾提醒叫起了回合 → 不发', async () => {
    await settleNeedsInput(sess1, 't-rem'); // 例外回执立即叫起一次
    await flushWake();
    leaderRoundEnded(lastWake().streamSessionId); // 例外回合收尾
    idle(sess1, { finishReason: 'stop' }); // 空闲边沿：首次收尾提醒（reminded）
    await flushWake();
    expect(wakeCount()).toBe(2); // 例外 1 + 提醒 1（前提自证：提醒叫起了回合）
    expect(quietEvents).toEqual([]);
  });

  it('非 leader 的空闲边沿 → 不发', () => {
    // 无周期无链的干净会话：非 leader（子 agent 流收尾）边沿必须零动作
    //（去掉 leader 门的变异会落到闭合判定 → no-cycle → 误发 done）
    svc.onPmIdle(sess1, 'inst-sub', false, 0, 'stop');
    expect(quietEvents).toEqual([]);
  });

  it('stopAll（用户停止）后的强制收尾 → 不发', () => {
    svc.stopAll(sess1); // 用户急停：打 stoppedSessions 标记
    idle(sess1, { forcedExit: true, finishReason: 'error' }); // 强制收尾边沿
    expect(quietEvents).toEqual([]); // 用户自己按的停止，不通知
  });

  it('stopAll 后预算耗尽挂起 → 不发（B1 波及评审：判定在步骤 1 的挂起分支内）', () => {
    svc.stopAll(sess1); // 用户急停：打 stoppedSessions 标记
    idle(sess1, { forcedExit: true, finishReason: 'budget_exhausted' }); // 预算耗尽挂起边沿
    expect(quietEvents).toEqual([]); // stoppedSessions 判定先于挂起通知
  });

  it('出错的强制收尾（finishReason "error"）→ { kind: "forced" }', () => {
    idle(sess1, { forcedExit: true, finishReason: 'error' }); // 会话不在 stoppedSessions
    expect(quietEvents).toEqual([{ sessionId: sess1, kind: 'forced' }]);
  });

  it('预算耗尽挂起 → { kind: "budget_exhausted" }', async () => {
    idle(sess1, { forcedExit: true, finishReason: 'budget_exhausted' }); // 会话不在 stoppedSessions
    expect(quietEvents).toEqual([{ sessionId: sess1, kind: 'budget_exhausted' }]);
    // 挂起照常生效（前提自证：通知不改变 D16 挂起行为——不叫起）
    await flushWake();
    expect(wakeCount()).toBe(0);
  });

  it('监听器抛错 → 周期照常闭合（锚点 closed）', () => {
    insertCycleAnchor(sess1, []);
    addSessionQuietListener(() => {
      throw new Error('监听器坏了');
    });
    const good = vi.fn();
    addSessionQuietListener(good);
    expect(() => idle(sess1, { finishReason: 'stop' })).not.toThrow();
    expect(hasOpenCycle(sess1).open).toBe(false); // 闭合照常（监听器异常不打断收尾）
    expect(good).toHaveBeenCalledWith({ sessionId: sess1, kind: 'done' }); // 其它监听器照常收到
  });

  it('__resetIdleEdgeStateForTest 清空后不再收到', () => {
    const listener = vi.fn();
    addSessionQuietListener(listener);
    notifySessionQuiet(sess1, 'done');
    expect(listener).toHaveBeenCalledTimes(1);
    __resetIdleEdgeStateForTest();
    notifySessionQuiet(sess1, 'done');
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
