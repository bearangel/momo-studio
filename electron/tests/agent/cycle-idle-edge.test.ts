// electron/tests/agent/cycle-idle-edge.test.ts
//
// 周期闭合挂主 agent 空闲边沿（设计 2026-11-26-autonomous-leader-continuous-reply
// §6.6 / §6.7 / D16 / D17 / D22 / §7.5）——回合结束守卫退役后的闭合主路径：
//   · 正常收尾（forcedExit=false）才有闭合判定：无未决 → natural 闭合；
//     有等它处理的链 → 提醒一次（D22）→ 已提醒过则落交接行再闭合
//   · 强制收尾一律不做闭合判定（D16）：预算耗尽先挂起（挂起期间暂停投递），
//     出错 / 被中断不闭合、投护照常
//   · 硬超时（D17）：clear 投递队列 → endCycle('timeout') → 队长闲则叫起
//     收尾一次；忙则不另起回合（既有聚合指令注入照旧）
//   · 停止标记复核：叫起派发的异步链（await ensureRunner）挂起期间被 stopAll
//     → 放弃叫起（停止之后不投递，INV-9）
//   · Task 13 补锁（13-D1a 及其修复环）：提醒标记闭合清除的存储面直锁（L16）；
//     RouterService.stop() 归零两容器（B5——stop() 前标记在场自证，两个 clear
//     各有独立变异红点）；回执正文每条只算一次、注入与空闲重投各恰一条 info
//     （B8——spy 计数）；用户发消息清除停止标记（L38——routeUserChat 主路径
//     的运行期清除点，此后叫起不再被复核放弃）
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 RouterService /
// dispatchRegistry / cycle-lifecycle / 真实看门狗（fake 时钟推进）全链；mock
// 只落在 runner 进程边界（executeTask / steer / hasActiveForSession 结构子集）
// 与 electron BrowserWindow（stream-relay 推送降级）。夹具与
// receipt-delivery-flow.test.ts 同款。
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
import { listMessagesBySession, insertMessage } from '../../src/main/storage/messages/repo';
import { insertEvent } from '../../src/main/storage/messages/events-repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import { requestHuman } from '../../src/main/task/lifecycle-runs';
import { rebuildSessionContext } from '../../src/main/agent/turn-reconstructor';
import { buildHandoffMeta } from '../../src/main/agent/receipt-meta';
import {
  __resetDispatchRegistryForTest,
  dispatchRegistry,
} from '../../src/main/agent/dispatch-registry';
import {
  DISPATCH_EVENT_TYPE,
  TASK_REPLY_EVENT_TYPE,
  RECEIPT_READ_EVENT_TYPE,
} from '../../src/main/agent/dispatch';
import { RouterService, __resetCycleInjectForTest, __resetIdleEdgeStateForTest, __idleEdgeStateForTest, type InternalEvent } from '../../src/main/agent/router-service';
import { logger } from '../../src/main/logger';
import { registerLane, clearLaneIfMatch, getLaneOf, __clearLaneForTest } from '../../src/main/agent/session-lane';
import { baseScope } from '../../src/main/agent/runtime-scope';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import { __resetCycleStateForTest } from '../../src/main/agent/dispatch-wait';
import { __resetCycleTimersForTest } from '../../src/main/agent/cycle-lifecycle';
import { __resetCycleGuardForTest } from '../../src/main/agent/cycle-guard';
import { updateGlobalSettings } from '../../src/main/settings/crud';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-idle-edge-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const DEFAULT_TIMEOUT_MIN = 60;

let sess1 = '';
/** 同一主 agent 的第二个会话（AL-R22 双会话用例） */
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

/** PM 派发（真实 routeDispatch：注册链 + 落锚点 + 武装硬超时看门狗） */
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
        body:
          status === 'completed'
            ? '做完了'
            : status === 'needs_input'
              ? JSON.stringify({
                  adjudication: { title: '二选一', prompt: '请拍板', options: [{ id: 'a', label: 'A' }] },
                })
              : '失败了',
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

async function settle(taskId: string): Promise<void> {
  await settleIn(sess1, taskId);
}

/** 队长子进程已读确认（Task 4 线协议 content = { task_id, round }） */
async function receiptRead(taskId: string, round: number): Promise<void> {
  await svc.routeEvent(
    mkEvent(RECEIPT_READ_EVENT_TYPE, { task_id: taskId, round }, sess1, 'agent-inst-pm'),
    'owner',
    null,
    'inst-pm',
  );
}

/**
 * submitChain：让该链交回即完成（任务行落 completed）、周期里没有在途链。
 * 回执经真实的忙时注入 + 已读确认路径被队长「读过」（task_reply_ACK 同义）——
 * 不产生叫起，也不留待确认项（已完成态进入空闲边沿判定的干净前提）。
 * （2026-11-29 设计 §5.2：settle 直达 completed——旧「落 submitted」形态退役）
 */
async function submitChain(sessionId: string, taskId: string): Promise<void> {
  await dispatchIn(sessionId, taskId);
  leaderBusyWithStream(`ssi-${taskId}`, sessionId);
  await settleIn(sessionId, taskId);
  await receiptRead(taskId, 1);
  leaderRoundEnded(`ssi-${taskId}`, sessionId);
}

/** 例外回执落定（needs_input → 例外立即叫起一次） */
async function settleNeedsInput(sessionId: string, taskId: string): Promise<void> {
  await dispatchIn(sessionId, taskId);
  await settleIn(sessionId, taskId, 'needs_input');
}

/**
 * PM 空闲入口（任务书 idle 助手，F-1 保真度修订）：如实仿真「回合结束」的
 * 完整语义再调 onPmIdle——清该队长在跑的车道条目 + 活跃表归零（agent-runner
 * 收尾同款），然后带结束回合的会话 id 调 onPmIdle（AL-R22：空闲边沿按会话
 * 生效）。此前忽略 _pmId 且不清车道，让「第二次 idle 在叫起回合车道仍登记时
 * 调用」这种生产中不会出现的边沿进了用例。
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

/** wake 派发是异步落地的（ensureRunner / 占道循环 / executeTask 均 await）——等稳再断言 */
async function flushWake(): Promise<void> {
  await vi.advanceTimersByTimeAsync(20);
}

function wakeCallsFor(sessionId: string): TaskConfig[] {
  return pm.executeTask.mock.calls
    .map((c) => c[0] as TaskConfig)
    .filter((t) => t.turnKind === 'wake' && t.executionSessionId === sessionId);
}

function wakeCount(): number {
  return wakeCallsFor(sess1).length;
}

function lastWake(sessionId: string = sess1): TaskConfig {
  const calls = wakeCallsFor(sessionId);
  return calls[calls.length - 1]!;
}

function heldItemsOf(sessionId: string): Array<{ taskId: string }> {
  return svc.__receiptDeliveryForTest().heldItems(sessionId);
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

/** leaderTurnStarts：续期回合开启（registerLane 触发 onLaneRegistered 监听方） */
function leaderTurnStarts(streamSessionId: string, sessionId: string = sess1): void {
  registerLane(sessionId, { taskId: null, streamSessionId, assignmentId: 'inst-pm' });
}

/** 会话内该链的系统行（交接行断言源） */
function latestSystemRowsFor(sessionId: string, taskId: string): Array<{ body: string }> {
  return listMessagesBySession(sessionId)
    .filter((m) => m.taskId === taskId && m.sender === 'system')
    .map((m) => ({ body: m.body }));
}

/** fireHardTimeout：fake 时钟推进过默认硬超时（走真看门狗——不造状态） */
async function fireHardTimeout(sessionId: string): Promise<void> {
  void sessionId;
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
  const s1 = insertSession({ workspaceId: 'ws', title: 'idle-edge' });
  addSessionMember(s1.id, 'inst-pm', true);
  addSessionMember(s1.id, 'inst-sub', false);
  sess1 = s1.id;
  // 双会话夹具（AL-R22 用例）：同一主 agent 的第二个会话（B）
  const s2 = insertSession({ workspaceId: 'ws', title: 'idle-edge-b' });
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

describe('空闲边沿闭合（设计 §6.6 / D22）', () => {
  it('正常收工且无未决链：周期自然闭合', async () => {
    insertCycleAnchor(sess1, []);
    expect(hasOpenCycle(sess1).open).toBe(true);
    idle(sess1, { finishReason: 'stop' });
    expect(hasOpenCycle(sess1).open).toBe(false);
  });

  it('链全部交付完成后空闲边沿 natural 闭合（§6.6 b 步的实链前提——不提醒、零叫起）', async () => {
    // L14（Task 13）：退役前「链全部验收后空闲边沿 natural 闭合」的用例没随
    // 迁移带过来——上一条用空链集锚点（没有链）。旧「已提交未验收」的链会先
    // 提醒再闭合；交回即完成（2026-11-29 设计 §5.2）后唯一能让 b 步（无未决 →
    // natural 闭合）在**有链**时命中的前提就是链已全部交付完成：settle 直达
    // completed（= 判定序已表态）→ 空闲边沿直接闭合，一次提醒都不走。
    // 判定序把 completed 误判未决的变异下，本条与 guard 文件的 completed
    // 直接锁同红。
    await submitChain(sess1, 't-1');
    expect(hasOpenCycle(sess1).open).toBe(true);
    expect(getDb().prepare('SELECT status FROM tasks WHERE id = ?').get('t-1')).toMatchObject({
      status: 'completed',
    });
    idle(sess1, { finishReason: 'stop' });
    await flushWake();
    // 已交付完成 = 无未决：不走提醒（c 步）、不落交接行，直接 b 步闭合
    expect(wakeCount()).toBe(0);
    expect(hasOpenCycle(sess1).open).toBe(false);
  });

  it('仍有在途链：不闭合、不提醒', async () => {
    await dispatchOne(sess1);
    idle(sess1, { finishReason: 'stop' });
    await flushWake();
    expect(hasOpenCycle(sess1).open).toBe(true);
    expect(wakeCount()).toBe(0);
  });

  it('裁决等待链（needs_input）：第一次收工提醒一次，第二次闭合并落交接行', async () => {
    // 交回即完成后「已提交待验收」形态退役——提醒/交接行机器的未决载体改为
    // 幸存的裁决等待形态（needs_input → waiting_leader，§5.3 裁决路由）
    await settleNeedsInput(sess1, 't-1'); // 例外回执立即叫起一次（D10）
    await flushWake();
    idle(sess1, { finishReason: 'stop' }); // 提醒
    await flushWake();
    expect(wakeCount()).toBe(2); // 例外叫起 1 + 收工提醒 1
    expect(lastWake().body).toContain('【以下事项还在等你处理】');
    expect(lastWake().body).toContain('- t-1：待你裁决');
    expect(lastWake().body).toContain(
      '请处理后再结束；确实需要用户先决定的，说明后结束，系统会把这些事项转给用户。',
    );
    expect(hasOpenCycle(sess1).open).toBe(true);
    idle(sess1, { finishReason: 'stop' });
    await flushWake();
    expect(wakeCount()).toBe(2); // 第二次不重复提醒，改走闭合并落交接行
    expect(hasOpenCycle(sess1).open).toBe(false);
    expect(latestSystemRowsFor(sess1, 't-1').map((r) => r.body)).toContainEqual(
      expect.stringContaining('【需裁决】子 agent 在等一个裁决，主 agent 结束时未处理，该链已随周期结束中止。'),
    );
    // N-2 写侧标记锁：经真实闭合落库的交接行带 handoff 结构化标记（逐键等于
    // buildHandoffMeta 输出）——读侧「窗内去重豁免」的依据；删写侧 contextJson
    // 此断言红（I-3 无声复发）
    const handoffRow = listMessagesBySession(sess1).find(
      (r) => r.sender === 'system' && r.taskId === 't-1' && r.body.startsWith('【需裁决】'),
    );
    expect(handoffRow).toBeDefined();
    expect(handoffRow!.contextJson).toBe(
      buildHandoffMeta({ kind: 'handoff', taskId: 't-1', state: 'waiting_leader' }),
    );
  });

  it('N-2：闭合落库的交接行经 rebuildSessionContext 恰一次进入上下文（真实闭合路径 + 族窗内场景）', async () => {
    await settleNeedsInput(sess1, 't-1'); // 例外回执立即叫起一次（D10）
    await flushWake();
    idle(sess1, { finishReason: 'stop' }); // 提醒
    await flushWake();
    idle(sess1, { finishReason: 'stop' }); // 闭合并落交接行（真实写路径）
    await flushWake();
    // 种一条前一流族（真实流行 + 输出事件形态），并把交接行与族首行的落库
    // 时刻改写到**同一毫秒**（UPDATE 一并拨两行——收尾调用链同步写库的真实
    // 边界；flushWake 推进 fake 时钟后两者天然错开，显式改写复现同毫秒竞态）
    const familyRow = insertMessage({
      sessionId: sess1,
      sender: 'agent-inst-pm',
      eventType: 'm.room.message',
      body: '阶段性回应',
      streamSessionId: 'ss-family',
    });
    insertEvent({ messageId: familyRow.id, seq: 1, eventType: 'text_delta', payload: { delta: '阶段性回应' } });
    const handoff = listMessagesBySession(sess1).find(
      (r) => r.sender === 'system' && r.taskId === 't-1' && r.body.startsWith('【需裁决】'),
    );
    expect(handoff).toBeDefined(); // 前提自证：真实闭合确实落了交接行
    getDb()
      .prepare('UPDATE messages SET created_at = ? WHERE id IN (?, ?)')
      .run(handoff!.createdAt, familyRow.id, handoff!.id);
    const ctx = rebuildSessionContext(sess1);
    const handoffRows = ctx.messages.filter(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('【需裁决】子 agent 在等一个裁决'),
    );
    expect(handoffRows).toHaveLength(1); // 恰一次
  });

  it('提醒标记按周期计：新周期重新提醒', async () => {
    await settleNeedsInput(sess1, 't-1'); // 例外叫起一次（非提醒边沿——标记不在场）
    await flushWake();
    idle(sess1, { finishReason: 'stop' }); // 提醒
    await flushWake();
    idle(sess1, { finishReason: 'stop' }); // 闭合
    await flushWake();
    expect(wakeCount()).toBe(2); // 第一周期：例外 1 + 提醒 1，提醒一次后闭合
    await settleNeedsInput(sess1, 't-2'); // 新周期（锚点翻新）+ 例外叫起
    await flushWake();
    idle(sess1, { finishReason: 'stop' }); // 新周期重新提醒
    await flushWake();
    expect(wakeCount()).toBe(4); // 第二周期重新提醒（例外 1 + 提醒 1）
  });

  it('L16：提醒标记在周期闭合时被清除（存储面直锁——闭合路径的 cycleReminderMarks.delete）', async () => {
    // L16（Task 13）：既有「新周期重新提醒」用例锁不住闭合清除——键含周期号，
    // cycleNo 会话内递增永不复用，旧周期的残留标记与新周期键永不碰撞（变异
    // 「去掉闭合路径的 delete」下该用例照绿）。本条经 __idleEdgeStateForTest
    // 直读容器，把「闭合 → 标记被删」本身锁住
    await settleNeedsInput(sess1, 't-l16'); // 例外叫起（非提醒边沿——标记不在场）
    await flushWake();
    expect(__idleEdgeStateForTest().reminders).toEqual([]); // 前提自证：例外叫起不记提醒标记
    idle(sess1, { finishReason: 'stop' }); // c 分支：记标记 + 叫起提醒
    await flushWake();
    expect(__idleEdgeStateForTest().reminders).toEqual([`${sess1}#1`]); // 前置自证：标记=本周期键
    idle(sess1, { finishReason: 'stop' }); // d 分支：落交接行 + natural 闭合
    await flushWake();
    expect(hasOpenCycle(sess1).open).toBe(false); // 前提自证：确实闭合
    // 锁本体：闭合清除本周期标记——变异「去掉闭合路径的 delete」下仍残留 → 红
    expect(__idleEdgeStateForTest().reminders).toEqual([]);
  });

  it('B5：RouterService.stop() 归零停止标记与提醒标记（服务级停止退出时归零模块态——同进程重建不继承旧态）', async () => {
    // B5 核实结论（2026-11-28）：router-service.ts 的 clear 语句在
    // __resetIdleEdgeStateForTest（模块级测试隔离函数）里，不在任何 stop 里。
    // 语义区分：stopAll（会话急停）对 stoppedSessions 的正确动作是**打标**
    // （INV-9：叫起恢复后复核放弃；运行期清除点 = 用户发消息 / 新周期开启，
    // 各有既有用例锁着）——在 stopAll 里 clear 是行为回归，不做；本条修的是
    // RouterService.stop()（服务级停止）不清模块级容器：生产触发点是 before-quit，
    // 退出时把模块态归零（残留的停止标记 / 提醒标记只活在进程内存，随退出
    // 一起消失——不归零则同进程内重建 RouterService 的场景会继承旧态）
    svc.stopAll(sess1); // 会话急停：打停止标记（INV-9 语义本身）
    expect(__idleEdgeStateForTest().stopped).toContain(sess1); // 前置自证：急停打了标
    // 新周期（needs_input 锚点翻新的既有清除点会清 sess1 标记）+ 例外叫起
    await settleNeedsInput(sess1, 't-b5');
    await flushWake();
    idle(sess1, { finishReason: 'stop' }); // 提醒边沿：记提醒标记
    await flushWake();
    expect(__idleEdgeStateForTest().reminders).toHaveLength(1); // 前置自证
    // 修复环 1（Important）：needs_input 落新周期已把 sess1 的停止标记清掉，
    // stop() 时刻容器若为空，「摘掉 stoppedSessions.clear()」的变异照样全绿
    //（半边空转）——stop() 之前让一个标记**确实在场**：急停 sess2 再自证
    svc.stopAll(sess2);
    // 前置自证：标记在场。本自证兼锁 maintainCycleAnchor 新周期开启的运行期
    // 清除点（router-service.ts「新周期开启：该会话的停止标记清除」）——上方
    // needs_input 落新周期已走过它（sess1 标记被清才使容器恰为 [sess2]），
    // 摘掉该清除点此处变 [sess1, sess2] 红（L38 的「新周期清除点」变异证据）
    expect(__idleEdgeStateForTest().stopped).toEqual([sess2]);
    svc.stop(); // 服务级停止：实例生命周期结束
    // 锁本体：两容器归零——变异「只摘 stoppedSessions.clear()」红在紧随其后
    // 的 stopped 断言、「只摘 cycleReminderMarks.clear()」红在再下一条
    // reminders 断言（红点是下方两条锁断言自身；各自独立，已在副本验证）
    expect(__idleEdgeStateForTest().stopped).toEqual([]);
    expect(__idleEdgeStateForTest().reminders).toEqual([]);
  });

  it('L38：用户发消息清除停止标记（routeUserChat 主路径的运行期清除点）——此后叫起不再被复核放弃', async () => {
    // L38（Task 13）：routeUserChat 主路径派发前的 stoppedSessions.delete 没有
    // 专锁（摘掉它 electron 全量零红）。锁两点：
    //  ① 标记确实消失（锁本体——变异「摘掉主路径的 delete」红在这条断言；
    //     断言时序在 settleNeedsInput 的锚点翻新**之前**，不受 :1552 兜底干扰：
    //     stopAll 已把周期闭合，此后的清除只可能来自主路径本身）；
    //  ② 清除之后的叫起放行（变异「复核放弃不查标记、恒放弃」红在 wake 计数
    //     ——锁的是 wakeLeader 复核点在标记消失后放行的行为本身）。
    // stopAll 会闭合周期（⑤ 步 user 闭合），routeUserChat 走主路径；
    // settleNeedsInput 为 t-b 落新锚点（maintainCycleAnchor 的 :1552 清除点
    // 幂等再清一次——锁①已在它之前红过变异）。
    await submitChain(sess1, 't-a'); // 周期 open、t-a 已交回（completed）、车道已收尾
    svc.stopAll(sess1); // 会话急停：打停止标记（INV-9）+ 闭合周期 + 取消链
    expect(__idleEdgeStateForTest().stopped).toContain(sess1); // 前置自证：标记在场
    await svc.routeUserChat({ sessionId: sess1, assignmentId: 'inst-pm', body: '继续' });
    // 锁本体①：用户发消息清除停止标记
    expect(__idleEdgeStateForTest().stopped).not.toContain(sess1);
    idle(sess1); // 用户回合真实收尾（清车道 + 活跃归零）——否则叫起被 D20 注入该回合而非另开
    await settleNeedsInput(sess1, 't-b'); // 新周期锚点 + needs_input 例外回执 → 立即叫起
    await flushWake();
    // 锁本体②：此后的叫起不被复核放弃拦下
    expect(wakeCount()).toBe(1);
    expect(lastWake().body).toContain('- t-b（待你裁决）：');
  });

  it('需裁决链在主 agent 表态前阻止闭合', async () => {
    await settleNeedsInput(sess1, 't-1'); // 例外叫起一次
    await flushWake();
    idle(sess1, { finishReason: 'stop' }); // 提醒
    await flushWake();
    idle(sess1, { finishReason: 'stop' }); // 闭合并交接
    await flushWake();
    expect(hasOpenCycle(sess1).open).toBe(false);
    expect(latestSystemRowsFor(sess1, 't-1').map((r) => r.body)).toContainEqual(
      expect.stringContaining('【需裁决】子 agent 在等一个裁决，主 agent 结束时未处理'),
    );
  });

  it('等用户答复且未登记问题包的链：提醒后闭合并落「等用户答复」交接行', async () => {
    await dispatchOne(sess1, 't-wu');
    // 真实载体（waiting_user 未决形态；整分支评审 F-R2 之后仍在生产的路径）：
    // 链先因未决人工请求挂起——manual_action 类代问经服务入口 requestHuman →
    // enterWaitingHuman（任务行 waiting_human），随后子 agent 回合结束的 completed
    // 回执到达：账本层「run 已等待中」幂等闸跳过（不落定、不改绑），registry 链
    // 已 settle（done）。请求是 manual_action（非 question），不构成队长代问登记
    //（hasOpenLeaderQuestion 只认 question）——周期视角「等用户答复，未登记问题包」。
    // （旧载体「run 仍 running 时 completed 回执撞未决请求 → 转等待」已随 F-R2
    // 退役：那种回执现在改绑会话级后落定 completed，见 dispatch-task-ledger.test.ts）
    const run = getActiveRun('t-wu')!;
    requestHuman({
      sessionId: sess1,
      kind: 'manual_action',
      title: '需要人工操作',
      prompt: '在运行面板确认',
      taskId: 't-wu',
      runId: run.id,
    });
    expect(getActiveRun('t-wu')!.status, '链先挂起（run waiting_human）').toBe('waiting_human');
    await settle('t-wu');
    expect(getTask('t-wu')!.status, '回执不改绑不落定：任务行仍等待').toBe('waiting_human');
    await flushWake();
    // 回执叫起回合真实收尾（mock runner 无自动收尾——不清车道会让提醒叫起
    // 被占道循环 a 步注入到残留流而不派发，D20 语义；flow 文件同款做法）
    leaderRoundEnded(lastWake().streamSessionId);
    idle(sess1, { finishReason: 'stop' }); // 提醒
    await flushWake();
    expect(lastWake().body).toContain('- t-wu：等用户答复，未登记问题包');
    idle(sess1, { finishReason: 'stop' }); // 闭合并交接
    await flushWake();
    expect(hasOpenCycle(sess1).open).toBe(false);
    expect(latestSystemRowsFor(sess1, 't-wu').map((r) => r.body)).toContainEqual(
      expect.stringContaining('【需裁决】子 agent 在等用户答复，主 agent 结束时没有登记问题包'),
    );
  });
});

describe('B8 回执正文单一来源与投递日志去重', () => {
  it('回执正文每条只计算一次；注入与空闲重投各恰一条 info', async () => {
    // B8（清单 L16 同批）：buildChainReceiptBody 此前被计算两遍（persistChainReceipt
    // 落库一次 + deliverReceipt 投递一次）；注入动作打两条 info（ReceiptDelivery
    // 「回执已注入主 agent 当前回合」+ RouterService「回执注入已发出」）、空闲
    // 重投同样两条（ReceiptDelivery「空闲边沿重投未确认回执」+ RouterService
    // 「…（叫起新回合）」）。收敛后：每条回执算一次、每个投递动作一条 info
    // （动作日志单一来源在 ReceiptDelivery）；投递项正文与落库行的同源不变
    //（buildChainReceiptBody 单一来源，既有逐字断言全量咬合）
    const svcSpyTarget = svc as unknown as {
      buildChainReceiptBody: (h: unknown) => unknown;
    };
    const buildSpy = vi.spyOn(svcSpyTarget, 'buildChainReceiptBody');
    const infoSpy = vi.spyOn(logger, 'info');

    // 注入路径：派发 → 队长在忙（车道 + 活跃表）→ 回执 settle → 忙时注入
    await dispatchIn(sess1, 't-b8');
    leaderBusyWithStream('ssi-t-b8');
    await settleIn(sess1, 't-b8');
    expect(buildSpy).toHaveBeenCalledTimes(1); // 修复前：2（落库 + 投递各一次）
    const injectInfos = infoSpy.mock.calls.filter((c) => String(c[0]).includes('回执已注入主 agent'));
    expect(injectInfos).toHaveLength(1);
    expect(infoSpy.mock.calls.some((c) => String(c[0]).includes('回执注入已发出'))).toBe(false);

    // 空闲重投路径：不回已读确认 → 空闲边沿 → onLeaderIdle 重投（叫起新回合）
    infoSpy.mockClear();
    leaderRoundEnded('ssi-t-b8');
    idle(sess1, { finishReason: 'stop' });
    await flushWake();
    const redeliverInfos = infoSpy.mock.calls.filter((c) =>
      String(c[0]).includes('空闲边沿重投未确认回执'),
    );
    expect(redeliverInfos).toHaveLength(1); // 修复前：2
  });
});

describe('强制收尾不闭合（设计 D16）', () => {
  it('AL-R22 门（N-1）(a)：非 leader 的正常空闲边沿零动作——子 agent 不被叫起、周期仍开、无交接行；队长的边沿才提醒并闭合', async () => {
    // 一条裁决等待链（交回即完成后「已提交待验收」形态退役——未决载体改为
    // needs_input → waiting_leader；队长忙时例外回执走注入，零叫起）
    await dispatchOne(sess1, 't-1');
    leaderBusyWithStream('ssi-t1');
    await settleIn(sess1, 't-1', 'needs_input');
    await flushWake();
    await receiptRead('t-1', 1); // 已读确认——未确认项会在空闲边沿重投叫起
    await flushWake();
    expect(wakeCount()).toBe(0); // 前提自证：忙时注入（steer），不叫起
    expect(hasOpenCycle(sess1).open).toBe(true);
    // 子 agent 的 dispatch 流在子 agent 的 runner 上执行、executionSessionId 是
    // 队长的会话——其收尾边沿以 (会话, 'inst-sub') 到达。非 leader 边沿必须
    // no-op（N-1：无门时提醒被派给子 agent、再一拍落交接行并误闭合）
    svc.onPmIdle(sess1, 'inst-sub', false, 0, 'stop');
    await flushWake();
    svc.onPmIdle(sess1, 'inst-sub', false, 0, 'stop');
    await flushWake();
    // L15（改前 → 改后，收紧）：旧断言 `expect(wakeCallsFor(sess2)).toHaveLength(0)`
    // 读的是主 agent runner 的 executeTask 按 sess2 过滤的结果——无门变异下提醒
    // 落在**子 agent 的 runner**（wake 以 (sess1, 'inst-sub') 派给 sub.executeTask），
    // 旧断言恒真、是全用例唯一的空转半边（紧随其后的「周期仍开 / 零交接行」
    // 断言在门变异下本就会红）。改为直接断言子 agent runner 的 executeTask 零
    // wake 调用（其 dispatch 轮次的 turnKind 不是 wake——过滤后恒空，变异下 ≥1）
    const subWakes = sub.executeTask.mock.calls
      .map((c) => c[0] as TaskConfig)
      .filter((t) => t.turnKind === 'wake');
    expect(subWakes).toHaveLength(0); // 子 agent 零叫起
    expect(hasOpenCycle(sess1).open).toBe(true); // 周期仍开
    // 交接行 0 条（latestSystemRowsFor 含回执行——按交接行正文过滤）
    expect(
      latestSystemRowsFor(sess1, 't-1').filter((r) =>
        r.body.includes('【需裁决】子 agent 在等一个裁决'),
      ),
    ).toHaveLength(0);
    expect(wakeCount()).toBe(0); // 队长也零叫起（提醒未被非 leader 边沿消耗）
    // 队长自己的边沿才走提醒 → 闭合
    idle(sess1, { finishReason: 'stop' });
    await flushWake();
    expect(wakeCount()).toBe(1);
    expect(lastWake().body).toContain('- t-1：待你裁决');
    idle(sess1, { finishReason: 'stop' });
    await flushWake();
    expect(hasOpenCycle(sess1).open).toBe(false);
    expect(latestSystemRowsFor(sess1, 't-1').map((r) => r.body)).toContainEqual(
      expect.stringContaining('【需裁决】子 agent 在等一个裁决，主 agent 结束时未处理，该链已随周期结束中止。'),
    );
  });

  it('AL-R22 门（N-1）(b)：非 leader 的预算耗尽边沿不挂起队长的队列——needs_input 例外照常叫起队长', async () => {
    await submitChain(sess1, 't-1');
    await dispatchOne(sess1, 't-2');
    // 子 agent 自己的流以预算耗尽收尾（它没有队列可挂——队长的队列不得被挂起）
    svc.onPmIdle(sess1, 'inst-sub', true, 0, 'budget_exhausted');
    await flushWake();
    await settleIn(sess1, 't-2', 'needs_input'); // 需队长裁决 = 例外，应立即叫起队长
    await flushWake();
    expect(wakeCount()).toBe(1);
    expect(heldItemsOf(sess1)).toEqual([]); // 待发集合为空（未被挂起吞掉）
  });

  it('预算耗尽收尾：不闭合、不提醒、挂起期间不叫起；续期回合开启后恢复', async () => {
    await submitChain(sess1, 't-1');
    await dispatchOne(sess1, 't-2');
    idle(sess1, { forcedExit: true, finishReason: 'budget_exhausted' });
    await flushWake();
    expect(hasOpenCycle(sess1).open).toBe(true);
    expect(wakeCount()).toBe(0);
    await settle('t-2');
    await flushWake();
    expect(wakeCount()).toBe(0); // 挂起中：回执只进待发集合
    expect(heldItemsOf(sess1).map((i) => i.taskId)).toEqual(['t-2']);
    leaderTurnStarts('ss-renew'); // 续期
    expect(heldItemsOf(sess1)).toEqual([]);
  });

  it('出错收尾：不闭合，后续回执照常投递', async () => {
    await submitChain(sess1, 't-1');
    await dispatchOne(sess1, 't-2');
    idle(sess1, { forcedExit: true, finishReason: 'error' });
    await flushWake();
    expect(hasOpenCycle(sess1).open).toBe(true);
    await settle('t-2');
    await flushWake();
    expect(wakeCount()).toBe(1);
  });

  it('强制收尾一律不做闭合判定：唯一链裁决等待、无在途，forcedExit 仍保持周期开着；正常收尾才提醒', async () => {
    // 一条裁决等待链（needs_input → waiting_leader 未决形态；忙时例外回执走
    // 注入零叫起——与「在途而不闭合」的分辨同构：此刻无在途链）
    await dispatchOne(sess1, 't-1');
    leaderBusyWithStream('ssi-t1');
    await settleIn(sess1, 't-1', 'needs_input');
    await flushWake();
    await receiptRead('t-1', 1); // 已读确认——未确认项会在空闲边沿重投叫起
    await flushWake();
    idle(sess1, { forcedExit: true, finishReason: 'error' });
    await flushWake();
    // 与「在途而不闭合」的分辨：此刻无在途链，不闭合只因强制收尾
    expect(hasOpenCycle(sess1).open).toBe(true);
    expect(wakeCount()).toBe(0);
    idle(sess1, { finishReason: 'stop' }); // 随后的正常收尾
    await flushWake();
    expect(wakeCount()).toBe(1); // 才走提醒
    expect(lastWake().body).toContain('- t-1：待你裁决');
  });

  it('AL-R22 双会话 (a)：A 预算耗尽收尾只挂起 A，B 的回执照常叫起（挂起不波及同主 agent 其它会话）', async () => {
    // 会话 A：一条链（交回即完成——挂起按会话生效，链形态无关判定）；会话 B：
    // 一条在途链
    await submitChain(sess1, 't-a1');
    await dispatchIn(sess2, 't-b1');
    idle(sess1, { forcedExit: true, finishReason: 'budget_exhausted' }); // A 挂起
    await flushWake();
    // B 归零落定：挂起若按主 agent 生效（旧实现），B 会被一并挂起 → 回执进
    // 待发集合、零叫起——此断言红
    await settleIn(sess2, 't-b1');
    await flushWake();
    expect(wakeCallsFor(sess2)).toHaveLength(1); // B 的回执照常叫起
    expect(lastWake(sess2).executionSessionId).toBe(sess2);
    expect(heldItemsOf(sess2)).toEqual([]); // B 无待发残留
    // 对照：A 的队列不因 B 的叫起受扰
    expect(wakeCallsFor(sess1)).toHaveLength(0);
  });

  it('AL-R22 双会话 (b)：B 的正常收尾不对挂起中的 A 走闭合判定（A 仍开着、待发还在）', async () => {
    // A：一条链（交回即完成）+ 挂起 + 挂起中落的待发回执；B：在途链归零后正常收工
    await submitChain(sess1, 't-a1');
    await dispatchIn(sess2, 't-b1');
    idle(sess1, { forcedExit: true, finishReason: 'budget_exhausted' }); // A 挂起
    await dispatchIn(sess1, 't-a2');
    await settleIn(sess1, 't-a2'); // 挂起中：A 的回执只进待发集合
    await flushWake();
    expect(heldItemsOf(sess1).map((i) => i.taskId)).toEqual(['t-a2']);
    // B 归零并正常收工（B 无未决链 → B 自己的周期闭合）
    await settleIn(sess2, 't-b1');
    await flushWake();
    idle(sess2, { finishReason: 'stop' });
    await flushWake();
    // B 的收尾不得波及 A：A 周期仍开着（旧实现遍历主 agent 名下会话会对 A
    // 走闭合判定——A 有未决链时会被叫起一个绕过续期卡的提醒回合）、零 A 叫起
    expect(hasOpenCycle(sess1).open).toBe(true);
    expect(wakeCallsFor(sess1)).toHaveLength(0);
    // A 的待发集合仍在（续期后从历史读到）
    expect(heldItemsOf(sess1).map((i) => i.taskId)).toEqual(['t-a2']);
  });

  it('AL-R22 + Minor-10 (c)：预算耗尽的边沿上有未确认注入——不重投、零叫起、直接挂起', async () => {
    // 忙时注入未确认（回合正要结束时队列里仍有回执的形态）
    await dispatchOne(sess1, 't-1');
    leaderBusyWithStream('ssi-1');
    await settleIn(sess1, 't-1');
    expect(pm.steer).toHaveBeenCalledTimes(1); // 前提自证：忙时注入已发生
    idle(sess1, { forcedExit: true, finishReason: 'budget_exhausted' });
    await flushWake();
    // 旧序（重投排在预算判定前）会在挂起前把未确认项重投叫起一个绕过续期卡
    // 的回合——零叫起即「预算优先」的锁
    expect(wakeCount()).toBe(0);
    // 挂起已生效：挂起中的落定只进待发集合
    await dispatchIn(sess1, 't-2');
    await settleIn(sess1, 't-2');
    await flushWake();
    expect(wakeCount()).toBe(0);
    expect(heldItemsOf(sess1).map((i) => i.taskId)).toEqual(['t-2']);
  });
});

describe('硬超时收尾（设计 D17）', () => {
  it('硬超时：周期闭合后主 agent 空闲则被叫起收尾', async () => {
    await dispatchOne(sess1);
    dispatchRegistry.settle('t-1', 'completed', '测试落定（硬超时收尾前提：周期内已无在途链）');
    await fireHardTimeout(sess1);
    await flushWake();
    expect(hasOpenCycle(sess1).open).toBe(false);
    expect(wakeCount()).toBe(1);
    expect(lastWake().body).toContain('【周期已到时限】周期 #1 已到硬超时');
    expect(lastWake().turnKind).toBe('wake');
  });

  it('硬超时：主 agent 在忙则注入队长自己的流，不另起回合（I-2 注入目标锁）', async () => {
    await dispatchOne(sess1);
    dispatchRegistry.settle('t-1', 'completed', '测试落定（硬超时收尾前提：周期内已无在途链）');
    leaderBusyWithStream('ssi-1');
    await fireHardTimeout(sess1);
    await flushWake();
    expect(wakeCount()).toBe(0);
    // I-2：聚合指令注入目标是队长自己的流（steer 第一实参 = 队长流 id）且
    // 恰一次——注到成员流 / 重复注入即红（变异锁）
    expect(pm.steer).toHaveBeenCalledTimes(1);
    expect(pm.steer.mock.calls[0]![0]).toBe('ssi-1');
  });

  it('硬超时：车道单条目被成员覆盖，聚合指令仍注进队长自己的流（不叫起、不误注成员流）', async () => {
    await dispatchOne(sess1);
    dispatchRegistry.settle('t-1', 'completed', '测试落定（硬超时收尾前提：周期内已无在途链）');
    leaderBusyWithStream('ssi-1');
    // 另一成员的回合覆盖单条目车道（队长回合仍在跑）
    registerLane(sess1, { taskId: null, streamSessionId: 'ssi-sub', assignmentId: 'inst-sub' });
    await fireHardTimeout(sess1);
    await flushWake();
    // 注入目标 = 队长自己的在跑流（getLaneOf 按 (会话, 队长) 查——I-2 前单条目
    // getLane 会把「请聚合收尾」+ cycle_ended 注进成员流，队长整轮收不到超时指令）
    expect(pm.steer).toHaveBeenCalledTimes(1);
    expect(pm.steer.mock.calls[0]![0]).toBe('ssi-1');
    expect(pm.steer.mock.calls[0]![1]).toContain('聚合收尾');
    expect(wakeCount()).toBe(0); // 注入成功 → 不另起回合
    // 成员的流零注入（对照面——注入目标错到成员时此断言红）
    expect(sub.steer).not.toHaveBeenCalled();
  });

  it('硬超时叫起不受投递队列已清影响（先 clear 后叫起——复核只判停止标记）', async () => {
    await dispatchOne(sess1);
    dispatchRegistry.settle('t-1', 'completed', '测试落定（硬超时收尾前提：周期内已无在途链）');
    // 超时回调的序列：clear → endCycle → 叫起。投递状态在 clear 后不存在，
    // 叫起仍必须发生（超时收尾不进回执队列——唯一例外投递）
    svc.__receiptDeliveryForTest().clear(sess1);
    await fireHardTimeout(sess1);
    await flushWake();
    expect(hasOpenCycle(sess1).open).toBe(false);
    expect(wakeCount()).toBe(1);
  });

  it('硬超时叫起派发的挂起期间会话被 stopAll → 放弃叫起（停止标记复核）', async () => {
    await dispatchOne(sess1);
    dispatchRegistry.settle('t-1', 'completed', '测试落定（硬超时收尾前提：周期内已无在途链）');
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>((r) => {
      releaseEnsure = r;
    });
    runners.delete('inst-pm');
    ensureRunner.mockImplementation(async () => {
      await ensureGate;
      runners.set('inst-pm', pm.runner);
    });
    const timeoutPromise = fireHardTimeout(sess1);
    // 超时回调卡在 ensureRunner 的 await 上时 stopAll：打停止标记 + 清队列
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MIN * 60_000);
    svc.stopAll(sess1);
    releaseEnsure();
    await timeoutPromise;
    await flushWake();
    // 前提自证：ensureRunner 确实被调（叫起确实发起过）、周期已闭合
    expect(ensureRunner).toHaveBeenCalledWith('inst-pm', baseScope('inst-pm'), { sessionId: sess1 });
    expect(hasOpenCycle(sess1).open).toBe(false);
    expect(wakeCount()).toBe(0);
  });
});
