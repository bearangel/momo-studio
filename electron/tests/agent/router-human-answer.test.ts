// electron/tests/agent/router-human-answer.test.ts
//
// 人工答复忙时排队（fix/agent-wake-reliability Task 3）：用户答复 question /
// tool_gate 时队长的回合还在收尾——旧路径 deliverHumanAnswer → routeUserChat
// 把答复 steer 进一个即将结束的回合，答复丢失。routeHumanAnswer 的分流：
//   · 队长忙（车道条目或占道标记在场）→ 排队，不再 steer（B1）
//   · 未闭合周期 → 走既有 routeUserChat 注入合批路径，不排队（B6）
//   · 队长闲 → 直接 routeUserChat 派发（B5）
//   · 空闲边沿按 assignmentId 遍历**所有**有排队项的会话叫起（B2 / B8，R-P6）
//   · 排队期间用户消息开了新回合 → 更早排队项被清除（B3——并发回合的历史
//     已含答复行，不再补叫；「task-config 已发、子进程未读历史」的窄窗口
//     可能重复叫起一次，按 at-least-once 接受）
//   · stopAll / 会话解散 / RouterService.stop() 清队列，之后的 idle 不再叫起（B4 / B7 / B14）
//   · 同一会话里其他成员开回合、flush 只见另一作用域车道 → 队长的排队项保留（B9 / B10）
//   · 多条排队项合并一次叫起：正文按入队顺序拼接、流 id 取最后一条带的（B11）
//   · 同一 agent 的多个会话各有排队项 → 空闲边沿各自叫起、各用自己的正文（B12）
//   · 结束会话有未闭合周期 → 先叫起，周期闭合留给叫起回合自己的空闲边沿（B13）
//   · 叫起失败只 warn 留痕、不产生未处理拒绝，排队项出队（B15）
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 RouterService；mock 只落
// 在 runner 进程边界（executeTask / steer / hasActiveForSession 结构子集）。夹具
// 与 cycle-idle-edge.test.ts 同款。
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
  RouterService,
  clearPendingHumanAnswers,
  __pendingHumanAnswersForTest,
  __resetPendingHumanAnswersForTest,
  __resetCycleInjectForTest,
  __resetIdleEdgeStateForTest,
} from '../../src/main/agent/router-service';
import {
  registerLane,
  clearLaneIfMatch,
  getLaneOf,
  __clearLaneForTest,
} from '../../src/main/agent/session-lane';
import { __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import { __resetCycleStateForTest } from '../../src/main/agent/dispatch-wait';
import { __resetCycleTimersForTest } from '../../src/main/agent/cycle-lifecycle';
import { __resetCycleGuardForTest } from '../../src/main/agent/cycle-guard';
import { updateGlobalSettings } from '../../src/main/settings/crud';
import { logger } from '../../src/main/logger';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-router-human-answer-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const DEFAULT_TIMEOUT_MIN = 60;

let sess1 = '';
/** 同一主 agent 的第二个会话（B8 多会话用例） */
let sess2 = '';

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

/**
 * PM 空闲入口（cycle-idle-edge.test.ts 同款 idle 助手）：如实仿真「回合结束」
 * 的完整语义再调 onPmIdle——清该队长在跑的车道条目 + 活跃表归零（agent-runner
 * 收尾同款），然后带结束回合的会话 id 调 onPmIdle。
 */
function idle(
  sessionId: string,
  opts: { forcedExit?: boolean; finishReason?: 'stop' | 'budget_exhausted' | 'error' | 'interrupted' } = {},
): void {
  const lane = getLaneOf(sessionId, 'inst-pm');
  if (lane) clearLaneIfMatch(sessionId, lane.streamSessionId);
  pm.setActiveForSession(false);
  svc.onPmIdle(sessionId, 'inst-pm', opts.forcedExit ?? false, 0, opts.finishReason ?? 'stop');
}

/** wake / 叫起派发是异步落地的（占道循环 / executeTask 均 await）——等稳再断言 */
async function flushWake(): Promise<void> {
  await vi.advanceTimersByTimeAsync(20);
}

/** 主 agent 在忙（有活跃回合）：hasActiveForSession=true + 车道条目（注入目标） */
function leaderBusyWithStream(streamSessionId: string, sessionId: string = sess1): void {
  pm.setActiveForSession(true);
  registerLane(sessionId, { taskId: null, streamSessionId, assignmentId: 'inst-pm' });
}

/** 主 agent 回合真实收尾（agent-runner 收尾同款：清车道条目 + 活跃表归零） */
function leaderRoundEnded(streamSessionId: string, sessionId: string = sess1): void {
  pm.setActiveForSession(false);
  clearLaneIfMatch(sessionId, streamSessionId);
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
  const s1 = insertSession({ workspaceId: 'ws', title: 'human-answer' });
  addSessionMember(s1.id, 'inst-pm', true);
  addSessionMember(s1.id, 'inst-sub', false);
  sess1 = s1.id;
  // 双会话夹具（B8 用例）：同一主 agent 的第二个会话
  const s2 = insertSession({ workspaceId: 'ws', title: 'human-answer-b' });
  addSessionMember(s2.id, 'inst-pm', true);
  addSessionMember(s2.id, 'inst-sub', false);
  sess2 = s2.id;
  updateGlobalSettings({ cycleHardTimeoutMin: DEFAULT_TIMEOUT_MIN });
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
  __resetCycleStateForTest();
  __resetCycleTimersForTest();
  __resetCycleGuardForTest();
  __resetCycleInjectForTest();
  __resetIdleEdgeStateForTest();
  __resetPendingHumanAnswersForTest();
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
  __resetPendingHumanAnswersForTest();
});

describe('人工答复忙时排队（Task 3）', () => {
  it('B1 队长回合在跑：不入 steer、不派发，队列 1 条', async () => {
    leaderBusyWithStream('s-live');
    await svc.routeHumanAnswer({
      sessionId: sess1,
      assignmentId: 'inst-pm',
      body: '【人工答复】批准',
      streamSessionId: 's-ans',
    });
    expect(pm.steer).not.toHaveBeenCalled();
    expect(pm.executeTask).not.toHaveBeenCalled();
    expect(__pendingHumanAnswersForTest().get(sess1)).toHaveLength(1);
  });

  it('B2 回合结束的空闲边沿：叫起新回合，正文与流 id 取自排队项', async () => {
    leaderBusyWithStream('s-live');
    await svc.routeHumanAnswer({
      sessionId: sess1,
      assignmentId: 'inst-pm',
      body: '【人工答复】批准',
      streamSessionId: 's-ans',
    });
    idle(sess1);
    await flushWake();
    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    const task = pm.executeTask.mock.calls[0]![0] as TaskConfig;
    expect(task.body).toBe('【人工答复】批准');
    expect(task.streamSessionId).toBe('s-ans');
    expect(__pendingHumanAnswersForTest().get(sess1)).toBeUndefined();
  });

  it('B3 排队期间用户消息开了新回合：历史已含答复行，不再补叫', async () => {
    leaderBusyWithStream('s-live');
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
    leaderRoundEnded('s-live');
    await svc.routeUserChat({ sessionId: sess1, assignmentId: 'inst-pm', body: '用户新消息' });
    await flushWake();
    expect(pm.executeTask).toHaveBeenCalledTimes(1); // 只有用户消息那一回合
    idle(sess1);
    await flushWake();
    expect(pm.executeTask).toHaveBeenCalledTimes(1); // 队列已被新回合清除
  });

  it('B4 stopAll 清空队列：idle 不再叫起', async () => {
    leaderBusyWithStream('s-live');
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
    svc.stopAll(sess1);
    idle(sess1);
    await flushWake();
    expect(pm.executeTask).not.toHaveBeenCalled();
    expect(__pendingHumanAnswersForTest().get(sess1)).toBeUndefined();
  });

  it('B5 空闲时直接答复：立即派发，队列空', async () => {
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
    await flushWake();
    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    expect(__pendingHumanAnswersForTest().get(sess1)).toBeUndefined();
  });

  it('B6 未闭合周期：走既有 routeUserChat 注入路径，不进入新队列', async () => {
    insertCycleAnchor(sess1, []);
    leaderBusyWithStream('s-live');
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
    expect(__pendingHumanAnswersForTest().get(sess1)).toBeUndefined();
    expect(pm.executeTask).not.toHaveBeenCalled(); // 8s 合批窗口未到期
    // 正向锁（最终评审 I-1②）：8s 合批窗口到期必须走既有注入路径——steer 到
    // 在跑回合（user_note、带答复正文），不开新回合；open-cycle 分支换成裸
    // return（不进 routeUserChat）会让下面的 steer 断言翻红
    await vi.advanceTimersByTimeAsync(8000);
    await flushWake();
    const noteCall = pm.steer.mock.calls.find((c) => c[3] === 'user_note');
    expect(noteCall).toBeDefined();
    expect(noteCall![0]).toBe('s-live');
    expect(String(noteCall![1])).toContain('【人工答复】批准');
    expect(pm.executeTask).not.toHaveBeenCalled();
  });

  it('B7 会话解散清队列：idle 不再叫起', async () => {
    leaderBusyWithStream('s-live');
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
    clearPendingHumanAnswers(sess1);
    idle(sess1);
    await flushWake();
    expect(pm.executeTask).not.toHaveBeenCalled();
  });

  it('B8 同一 agent 的多会话：A 的回合先结束、B 仍在跑 → B 的空闲边沿也 flush A 的排队答复，且不吞掉 B 的周期闭合', async () => {
    // A（sess1）排队一条；B（sess2）也登记一个在跑回合，模拟「A 先结束但 runner 仍忙」
    leaderBusyWithStream('s-a', sess1);
    leaderBusyWithStream('s-b', sess2);
    insertCycleAnchor(sess2, []); // B 有未闭合周期——兄弟会话的叫起不能跳过 B 的闭合
    await svc.routeHumanAnswer({
      sessionId: sess1,
      assignmentId: 'inst-pm',
      body: '【人工答复】A 的答复',
    });
    // A 的回合结束，但 runner 仍有 B 的回合 → 没有 A 的 onPmIdle
    leaderRoundEnded('s-a', sess1);
    // B 的回合结束 → runner 空闲，onPmIdle(sess2) 也要把 A 的排队项叫起
    idle(sess2);
    await flushWake();
    const bodies = pm.executeTask.mock.calls.map((c) => (c[0] as TaskConfig).body);
    expect(bodies).toContain('【人工答复】A 的答复');
    expect(__pendingHumanAnswersForTest().get(sess1)).toBeUndefined();
    // 兄弟会话的叫起不跳过结束会话（B）的周期闭合（R-P9：返回值只看结束会话）
    expect(hasOpenCycle(sess2).open).toBe(false);
  });

  it('B9 同一会话里别的成员开回合：不清队长的排队项', async () => {
    // 队长排队一条；同一会话的成员 inst-sub 被 kickoff（systemKickoff）→ 不能清队长的队列
    leaderBusyWithStream('s-live');
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
    leaderRoundEnded('s-live');
    await svc.routeUserChat({
      sessionId: sess1,
      assignmentId: 'inst-sub',
      body: '成员 kickoff',
      systemKickoff: true,
    });
    await flushWake();
    expect(__pendingHumanAnswersForTest().get(sess1)).toHaveLength(1);
    idle(sess1);
    await flushWake();
    const bodies = pm.executeTask.mock.calls.map((c) => (c[0] as TaskConfig).body);
    expect(bodies).toContain('【人工答复】批准');
  });

  it('B10 flush 时只有另一作用域的在跑车道、没有本会话的在途派发：保留队列不丢', async () => {
    // 模拟：A 的 base-scope 回合仍在跑（车道在场），team-scope 的空闲边沿到达
    leaderBusyWithStream('s-live');
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
    // 不经 idle() 清车道；直接调 onPmIdle，让 flush 看到 getLaneOf 在场但没有 claim
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
    await flushWake();
    expect(pm.executeTask).not.toHaveBeenCalled();
    expect(__pendingHumanAnswersForTest().get(sess1)).toHaveLength(1);
  });

  it('B11 同一会话多条排队项：合并成一次叫起，正文按入队顺序拼接，流 id 取最后一条带的', async () => {
    // 中间带 id、末条不带：只看最后一条（或取第一条带的）的实现都会漏掉带 id
    // 的中间项——顺序与缺位的组合让「倒序找最后一条带的」有牙
    leaderBusyWithStream('s-live');
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】第一条', streamSessionId: 's-ans-1' });
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】第二条', streamSessionId: 's-ans-2' });
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】第三条' });
    expect(__pendingHumanAnswersForTest().get(sess1)).toHaveLength(3);
    idle(sess1);
    await flushWake();
    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    const task = pm.executeTask.mock.calls[0]![0] as TaskConfig;
    expect(task.body).toBe('【人工答复】第一条\n\n【人工答复】第二条\n\n【人工答复】第三条');
    expect(task.streamSessionId).toBe('s-ans-2');
    expect(__pendingHumanAnswersForTest().size).toBe(0);
  });

  it('B12 同一 agent 的两个会话都有排队项：空闲边沿把两个会话都叫起，各用自己的正文', async () => {
    leaderBusyWithStream('s-a', sess1);
    leaderBusyWithStream('s-b', sess2);
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】给 A' });
    await svc.routeHumanAnswer({ sessionId: sess2, assignmentId: 'inst-pm', body: '【人工答复】给 B' });
    leaderRoundEnded('s-a', sess1); // A 的回合先结束，runner 仍忙 → 没有 A 的空闲边沿
    idle(sess2);
    await flushWake();
    expect(pm.executeTask).toHaveBeenCalledTimes(2);
    const bySession = new Map(
      pm.executeTask.mock.calls
        .map((c) => c[0] as TaskConfig)
        .map((t): [string, string] => [t.executionSessionId, t.body]),
    );
    expect(bySession).toEqual(new Map([[sess1, '【人工答复】给 A'], [sess2, '【人工答复】给 B']]));
    expect(__pendingHumanAnswersForTest().size).toBe(0);
  });

  it('B13 结束会话有未闭合周期且有排队项：先叫起，周期闭合留给叫起回合自己的空闲边沿', async () => {
    leaderBusyWithStream('s-live');
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
    insertCycleAnchor(sess1, []); // 回合进行中周期被打开
    const { cycleNo } = hasOpenCycle(sess1);
    idle(sess1);
    await flushWake();
    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    // cycleNo 一并钉住：只断言 open 分不出「保持打开」与「关了又开」——防夹具
    // 将来重开周期时假绿
    expect(hasOpenCycle(sess1)).toMatchObject({ open: true, cycleNo });
  });

  it('B14 服务级 stop() 清空队列：之后到达的空闲边沿不再叫起', async () => {
    leaderBusyWithStream('s-live');
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
    expect(__pendingHumanAnswersForTest().size).toBe(1);
    svc.stop();
    expect(__pendingHumanAnswersForTest().size).toBe(0);
    idle(sess1);
    await flushWake();
    expect(pm.executeTask).not.toHaveBeenCalled();
  });

  it('B15 叫起失败：只 warn 留痕、不产生未处理拒绝，排队项已出队', async () => {
    leaderBusyWithStream('s-live');
    await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    // 故障注入落在进程边界（runner 的 executeTask 拒绝）——真实的叫起失败从这里上抛
    pm.executeTask.mockRejectedValueOnce(new Error('boom'));
    idle(sess1);
    await flushWake();
    expect(warnSpy).toHaveBeenCalledWith(
      '人工答复叫起失败（答复行已落库）',
      expect.objectContaining({ sessionId: sess1, error: 'boom' }),
    );
    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    expect(__pendingHumanAnswersForTest().size).toBe(0);
    warnSpy.mockRestore();
  });
});
