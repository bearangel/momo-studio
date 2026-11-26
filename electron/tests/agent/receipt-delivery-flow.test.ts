// electron/tests/agent/receipt-delivery-flow.test.ts
//
// 每会话回执投递接线（设计 2026-11-26-autonomous-leader-continuous-reply §6.4–§6.8
// / INV-2 / INV-3 / INV-6）——真实 RouterService + dispatchRegistry + 路由全链：
//   · 攒齐再叫：在途 > 0 暂存，归零一次叫起（INV-3 / D3）
//   · 例外立即：失败（含心跳判死）/ 需裁决 / 追问轮（§6.5 / D10）
//   · 忙则注入：六参 steer + 已读确认 + 空闲边沿重投（D19 / INV-6）
//   · AL-R9：按 (会话, agent) 的在跑回合表——单条目被覆盖后仍注入队长回合
//   · AL-R13：叫起 TaskConfig.cycleCtx.receipts 带本次回执
//   · AL-R15 后半：同一回执只走一条通道（notifyTaskReply 转发退役）
//   · 叫起走共享占道循环（D20）：竞态窗口注入当前回合而不另开回合
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 RouterService /
// dispatchRegistry / cycle-lifecycle 全链；mock 只落在 runner 进程边界
// （executeTask / steer / hasActiveForSession 结构子集）与 electron
// BrowserWindow（stream-relay 推送降级）。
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
import { listMessagesBySession, hasReceiptRow } from '../../src/main/storage/messages/repo';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
  HEARTBEAT_DEAD_THRESHOLD_MS,
  HEARTBEAT_INTERVAL_MS,
} from '../../src/main/agent/dispatch-registry';
import {
  DISPATCH_EVENT_TYPE,
  TASK_REPLY_EVENT_TYPE,
  RECEIPT_READ_EVENT_TYPE,
} from '../../src/main/agent/dispatch';
import { RouterService, type InternalEvent } from '../../src/main/agent/router-service';
import { registerLane, clearLaneIfMatch, __clearLaneForTest } from '../../src/main/agent/session-lane';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import { __resetCycleStateForTest } from '../../src/main/agent/dispatch-wait';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-receipt-delivery-flow-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sess1 = '';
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
/** RouterService 持有同一 Map 引用——测试直接增删以模拟运行时不在位 */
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

/** PM 派发（真实 routeDispatch：注册链 + 锚点 + 账本投影） */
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

/** 队长子进程已读确认（Task 4 线协议 content = { task_id, round }） */
async function receiptRead(taskId: string, round: number): Promise<void> {
  await svc.routeEvent(
    mkEvent(
      RECEIPT_READ_EVENT_TYPE,
      { task_id: taskId, round },
      sess1,
      'agent-inst-pm',
    ),
    'owner',
    null,
    'inst-pm',
  );
}

/** wake 派发是异步落地的（ensureRunner / 占道循环 / executeTask 均 await）——等稳再断言 */
async function expectWakeCount(n: number): Promise<void> {
  await vi.waitFor(() => {
    expect(wakeCount()).toBe(n);
  });
}

function wakeCallsFor(sessionId: string): TaskConfig[] {
  return pm.executeTask.mock.calls
    .map((c) => c[0] as TaskConfig)
    .filter((t) => t.turnKind === 'wake' && t.executionSessionId === sessionId);
}

function wakeCount(): number {
  return wakeCallsFor(sess1).length + wakeCallsFor(sess2).length;
}

function wakeCountFor(sessionId: string): number {
  return wakeCallsFor(sessionId).length;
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

function hasReceiptRowIn(sessionId: string, taskId: string): boolean {
  return hasReceiptRow(sessionId, taskId, 1);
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
  const s1 = insertSession({ workspaceId: 'ws', title: 'flow-1' });
  addSessionMember(s1.id, 'inst-pm', true);
  addSessionMember(s1.id, 'inst-sub', false);
  const s2 = insertSession({ workspaceId: 'ws', title: 'flow-2' });
  addSessionMember(s2.id, 'inst-pm', true);
  addSessionMember(s2.id, 'inst-sub', false);
  sess1 = s1.id;
  sess2 = s2.id;
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
  __resetCycleStateForTest();
  pm = mkRunner();
  sub = mkRunner();
  ensureRunner = vi.fn(async (): Promise<void> => undefined);
  runners.clear();
  runners.set('inst-pm', pm.runner);
  runners.set('inst-sub', sub.runner);
  svc = new RouterService({ runners, ensureRunner });
});

afterEach(() => {
  svc.stop();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
  __resetCycleStateForTest();
});

/** 两条在途链、主 agent 空闲（任务书 dispatchTwo） */
async function dispatchTwo(): Promise<void> {
  await dispatchIn(sess1, 't-1');
  await dispatchIn(sess1, 't-2');
}

async function dispatchOne(): Promise<void> {
  await dispatchIn(sess1, 't-1');
}

describe('receipt-delivery-flow 攒齐再叫与例外', () => {
  it('两条回执前后脚到达只叫起一次', async () => {
    await dispatchTwo();
    await settleIn(sess1, 't-1');
    await expectWakeCount(0); // t-2 仍在途 → 暂存（INV-3）
    expect(heldItemsOf(sess1).map((i) => i.taskId)).toEqual(['t-1']);
    await settleIn(sess1, 't-2');
    await expectWakeCount(1);
    expect(lastWake().body).toContain('- t-1（已完成）：');
    expect(lastWake().body).toContain('- t-2（已完成）：');
    expect(lastWake().turnKind).toBe('wake');
  });

  it('例外回执立即叫起，并列出仍在执行的链', async () => {
    await dispatchTwo();
    await settleIn(sess1, 't-1', 'failed');
    await expectWakeCount(1);
    expect(lastWake().body).toContain('仍在执行，结果到了会再通知你：t-2');
    expect(lastWake().body).toContain('- t-1（失败）：');
  });

  it('心跳判死的链：落回执行并作为例外立即投递', async () => {
    vi.useFakeTimers();
    svc.start();
    await dispatchOne();
    // 跨过死亡阈值（3 拍心跳间隔）——sweep interval 自动判死
    await vi.advanceTimersByTimeAsync(HEARTBEAT_DEAD_THRESHOLD_MS + HEARTBEAT_INTERVAL_MS);
    expect(hasReceiptRowIn(sess1, 't-1')).toBe(true);
    expect(wakeCount()).toBe(1);
    expect(lastWake().body).toContain('- t-1（失败）：');
  });

  it('主 agent 在忙时注入并标记待确认；确认后不再重投（steer 六实参形状锁）', async () => {
    await dispatchOne();
    leaderBusyWithStream('ssi-1');
    await settleIn(sess1, 't-1');
    // 任务书第 131–132 行断言逐字：六参 steer + receipt 载荷 + forceRoll
    expect(pm.steer).toHaveBeenCalledWith('ssi-1', expect.stringContaining('t-1'), undefined, 'receipt', undefined,
      { receipt: { taskId: 't-1', round: 1, status: 'completed', toolCallsUsed: 0 }, forceRoll: true });
    // 同一回执只走一条通道：notifyTaskReply 转发已退役（AL-R15 后半）
    expect(pm.runner.notifyTaskReply).not.toHaveBeenCalled();
    await receiptRead('t-1', 1);
    svc.onPmIdle('inst-pm', false, 0, 'stop');
    await expectWakeCount(0);
  });

  it('主 agent 在忙时失败回执立即注入，不进待发集合', async () => {
    await dispatchTwo();
    leaderBusyWithStream('ssi-1');
    await settleIn(sess1, 't-1', 'failed');
    expect(pm.steer).toHaveBeenCalledTimes(1);
    expect(heldItemsOf(sess1)).toEqual([]);
  });

  it('未确认的注入在空闲边沿重投', async () => {
    await dispatchOne();
    leaderBusyWithStream('ssi-1');
    await settleIn(sess1, 't-1');
    // 回合真实收尾（agent-runner 收尾同款：清车道条目 + 活跃归零）——重投
    // 经占道循环才会派发新回合（条目在场时循环 a 步会注入当前回合，D20）
    leaderRoundEnded('ssi-1');
    svc.onPmIdle('inst-pm', false, 0, 'stop');
    await expectWakeCount(1);
    expect(lastWake().body).toContain('- t-1（已完成）：');
  });

  it('主 agent 开启新回合后待发集合清空', async () => {
    await dispatchTwo();
    await settleIn(sess1, 't-1');
    expect(heldItemsOf(sess1)).toHaveLength(1);
    await svc.routeUserChat({ sessionId: sess1, assignmentId: 'inst-pm', body: '继续' });
    expect(heldItemsOf(sess1)).toEqual([]);
  });

  it('挂起期间不叫起，回执留在待发集合', async () => {
    await dispatchOne();
    svc.__receiptDeliveryForTest().suspend(sess1);
    await settleIn(sess1, 't-1');
    expect(wakeCount()).toBe(0);
    expect(heldItemsOf(sess1).map((i) => i.taskId)).toEqual(['t-1']);
  });

  it('周期闭合后：暂存中的回执不再投递；闭合后的迟到回执零投递', async () => {
    await dispatchTwo();
    await settleIn(sess1, 't-1'); // 在途 [t-2] → 暂存（落行已发生）
    expect(heldItemsOf(sess1)).toHaveLength(1);
    svc.endCycle(sess1, 'natural'); // 闭合：在途 t-2 被中止、周期 closed
    // 暂存不因闭合投递（迟到回执只落行不投递——§6.6；decideDelivery 的
    // cycleOpen=false → drop 分支已在 receipt-delivery.test.ts 表格锁定）
    await expectWakeCount(0);
    expect(hasReceiptRowIn(sess1, 't-1')).toBe(true);
    // 闭合竞态窗口的迟到 completed 回执：链已被闭合中止（cancelled）→ registry
    // settle 幂等忽略 → 不落行不投递（行仍只有 t-1 那条）
    await settleIn(sess1, 't-2');
    await expectWakeCount(0);
    expect(hasReceiptRowIn(sess1, 't-2')).toBe(false);
  });

  it('会话停止后队列清空，不再叫起', async () => {
    await dispatchTwo();
    await settleIn(sess1, 't-1');
    svc.stopAll(sess1); // ② cancelBySession 把 t-2 一并取消 + 队列 clear
    await settleIn(sess1, 't-2'); // registry 已 cancelled——settle 幂等忽略，零投递
    await expectWakeCount(0);
  });

  it('重复的已读确认与重复落定不产生第二次投递', async () => {
    await dispatchOne();
    await settleIn(sess1, 't-1');
    await expectWakeCount(1);
    await settleIn(sess1, 't-1'); // registry settle 幂等 → handle undefined → 零二次投递
    await expectWakeCount(1);
    await receiptRead('t-1', 1); // 重复已读确认无副作用
    await expectWakeCount(1);
  });

  it('叫起时主 agent 运行时不在位：自动拉起', async () => {
    runners.delete('inst-pm');
    ensureRunner.mockImplementation(async () => {
      runners.set('inst-pm', pm.runner);
    });
    await dispatchOne();
    await settleIn(sess1, 't-1');
    expect(ensureRunner).toHaveBeenCalledWith('inst-pm');
    await expectWakeCount(1);
  });

  it('叫起回合里再派发：新链结果回来再次叫起，旧回执不重复', async () => {
    await dispatchOne();
    await settleIn(sess1, 't-1'); // 第一次叫起
    await expectWakeCount(1);
    await dispatchIn(sess1, 't-9'); // 叫起回合里派了新活
    svc.onPmIdle('inst-pm', false, 0, 'stop'); // 叫起回合收工（无未确认注入 → 零额外叫起）
    await expectWakeCount(1);
    // 叫起回合真实收尾（agent-runner 收尾同款清车道）——否则 t-9 的回执会按
    // D20 注入仍在场的叫起回合而非另开（注入不进 wake 计数，断言即假红）
    leaderRoundEnded(lastWake().streamSessionId);
    await settleIn(sess1, 't-9');
    await expectWakeCount(2);
    expect(lastWake().body).not.toContain('t-1（已完成）');
    expect(lastWake().body).toContain('- t-9（已完成）：');
  });

  it('同一个主 agent 的两个会话互不影响', async () => {
    await dispatchIn(sess1, 't-1');
    await dispatchIn(sess1, 't-2');
    await dispatchIn(sess2, 't-3');
    await settleIn(sess1, 't-1'); // sess-1 在途 [t-2] → 暂存
    await settleIn(sess2, 't-3'); // sess-2 在途归零 → 叫起（只 sess-2）
    await expectWakeCount(1);
    expect(wakeCountFor(sess2)).toBe(1);
    expect(wakeCountFor(sess1)).toBe(0);
    expect(lastWake(sess2).executionSessionId).toBe(sess2);
  });
});

describe('receipt-delivery-flow 忙时注入与占道循环（AL-R9 / D20）', () => {
  it('AL-R9：队长回合在跑、车道单条目被另一成员覆盖后，发给队长的消息注入队长回合而不另开回合', async () => {
    // 队长回合注册（在跑表写入）→ 另一成员的回合覆盖单条目车道
    registerLane(sess1, { taskId: null, streamSessionId: 'ssi-leader', assignmentId: 'inst-pm' });
    registerLane(sess1, { taskId: null, streamSessionId: 'ssi-other', assignmentId: 'inst-sub' });
    await svc.routeUserChat({ sessionId: sess1, assignmentId: 'inst-pm', body: '给队长的补充' });
    expect(pm.steer).toHaveBeenCalledWith('ssi-leader', '给队长的补充', undefined);
    expect(pm.executeTask).not.toHaveBeenCalled(); // 不另开队长回合（INV-2）
    expect(sub.executeTask).not.toHaveBeenCalled();
  });

  it('叫起走共享占道循环：判定空闲之后回合才变忙的竞态窗口 → 注入当前回合而非另开回合', async () => {
    await dispatchOne();
    // 判定空闲（isLeaderBusy=false）之后、叫起派发之前，队长的回合恰好在场：
    // 车道条目指向队长流，但 hasActiveForSession 仍 false（竞态窗口的真实形状）
    registerLane(sess1, { taskId: null, streamSessionId: 'ssi-race', assignmentId: 'inst-pm' });
    await settleIn(sess1, 't-1');
    // 占道循环 a 步注入当前回合——不派发新回合（LaneBusyError 由循环内部处理）
    await expectWakeCount(0);
    expect(pm.steer).toHaveBeenCalledTimes(1);
    expect(pm.executeTask).not.toHaveBeenCalled();
  });

  it('AL-R13 后半：叫起的 TaskConfig.cycleCtx.receipts 包含本次投递的回执', async () => {
    await dispatchOne();
    await settleIn(sess1, 't-1');
    await expectWakeCount(1);
    const task = lastWake();
    expect(task.turnKind).toBe('wake');
    expect(task.cycleCtx).toBeDefined();
    expect(task.cycleCtx?.receipts.map((r) => r.taskId)).toContain('t-1');
  });
});

describe('receipt-delivery-flow 统一投递面（AL-R15 / Step 5）', () => {
  it('routeDispatch「子 agent 未能启动」的失败回执：注册链 → 落回执行 → 例外立即投递', async () => {
    // 目标子 agent 无法启动：runners 无 inst-sub 且 ensureRunner 抛错
    runners.delete('inst-sub');
    ensureRunner.mockRejectedValue(new Error('spawn 失败'));
    await svc.routeEvent(
      mkEvent(
        DISPATCH_EVENT_TYPE,
        {
          body: '任务 t-fail',
          task_id: 't-fail',
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-sub',
          sub_stream_session_id: 'ss-t-fail',
        },
        sess1,
        'agent-inst-pm',
      ),
      'owner',
      null,
      'inst-sub',
    );
    // 链已注册且以 failed 落定（队长不再永远看不到这个失败）
    expect(dispatchRegistry.get('t-fail')?.status).toBe('done');
    expect(dispatchRegistry.get('t-fail')?.outcome).toBe('failed');
    expect(hasReceiptRowIn(sess1, 't-fail')).toBe(true);
    await expectWakeCount(1);
    expect(lastWake().body).toContain('- t-fail（失败）：');
  });

  it('需裁决回执经统一投递：落行 + 例外叫起（deliverAdjudicationToPm 直投退役）', async () => {
    await dispatchIn(sess1, 't-adj');
    await settleIn(sess1, 't-adj', 'needs_input');
    // 链保持裁决等待态（in_flight + needs_input——语义不变）
    expect(dispatchRegistry.get('t-adj')?.outcome).toBe('needs_input');
    expect(hasReceiptRowIn(sess1, 't-adj')).toBe(true);
    await expectWakeCount(1);
    expect(lastWake().body).toContain('- t-adj（待你裁决）：');
    // 统一回执行的正文内层仍是裁决模板（正文自包含）
    const row = listMessagesBySession(sess1).find(
      (r) => r.taskId === 't-adj' && r.sender === 'system',
    );
    expect(row?.body).toContain('请拍板');
  });

  it('已读确认的发送者不是该链主 agent → 丢弃（fail-closed）', async () => {
    await dispatchOne();
    leaderBusyWithStream('ssi-1');
    await settleIn(sess1, 't-1');
    // 他人（非该链 pmAssignmentId）冒发已读确认 → 不标记
    await svc.routeEvent(
      mkEvent(RECEIPT_READ_EVENT_TYPE, { task_id: 't-1', round: 1 }, sess1, 'agent-inst-sub'),
      'owner',
      null,
      'inst-pm',
    );
    leaderRoundEnded('ssi-1'); // 回合真实收尾——重投才能派发新回合
    svc.onPmIdle('inst-pm', false, 0, 'stop');
    // 未被伪造确认标记 → 空闲边沿照常重投
    await expectWakeCount(1);
  });
});
