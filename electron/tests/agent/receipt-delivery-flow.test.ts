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
//   · Task 13 补锁（13-D1b / 13-D1c）：心跳判死收口逐链隔离（B12）；注入端口
//     抛错按未注入处理回落（B13）；清单行取清单句不重复裁决标题（B6）；
//     落库失败叫起正文自包含（B2）；叫起撞车走回执注入通道（B1）
//   · Task 13-D2a：尾注改写只动模板尾部（B19 N6）+ 空 title 裁决 JSON 清单句
//     取 prompt（B19 N7）
//   · Task 13-D2b：清单句 title 非空时优先取 title（B21）；修复环 1 补——
//     纯空白的 title 不作清单句，回落 prompt 的第一个非空行（B21 补）
//   · Task 13-E1（L44）：B20 流程锁的闭合载体必须是生产可达的——「子发起链
//     t-9」与「占道挂起窗口里的 natural 闭合」都生产到不了（前者派发入口三道
//     门都拒绝非 leader；后者空闲边沿只源于回合收尾同步链，占道在握、车道未
//     登记的窗口里没有回合收尾边沿），换成生产可达的硬超时闭合载体：周期 1
//     代问链按 AL-R35 放过 → 周期 2 撞车叫起挂占道循环 c 步期间硬超时闭合
//     清队列 → 闭合后 cancelChain 落回执重建状态（B20 用例）
//   · Task 13-E1（B22）：parsed 分支的纯空白 title 不作清单句——回落 prompt
//     首行（配合法 options、parse 放行的形态；B21 补用例只覆盖 parse 整体
//     拒绝侧）；副作用格——空白 title + prompt 缺失（parse 整体拒绝）清单句
//     为原始 JSON 首行，锁定既有回落链（B22 两格）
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

// getSession 经 vi.fn 包装（mock 透传真实实现）——degrade 用例单次注入抛错
// 造「环境性 DB 失败」（closeDb 造不了：getDb 惰性重开会破解 degrade 场景）
vi.mock('../../src/main/storage/sessions/repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/storage/sessions/repo')>();
  return { ...actual, getSession: vi.fn(actual.getSession) };
});

// insertMessage 经 vi.fn 包装（mock 透传真实实现）——B2 用例单次注入抛错
// 造「落库环境性失败」（存储端口，mock 边界合规；其余用例透传真实实现零变化）
vi.mock('../../src/main/storage/messages/repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/storage/messages/repo')>();
  return { ...actual, insertMessage: vi.fn(actual.insertMessage) };
});

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { getSession } from '../../src/main/storage/sessions/repo';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession, hasReceiptRow, insertMessage } from '../../src/main/storage/messages/repo';
import { buildReceiptMeta } from '../../src/main/agent/receipt-meta';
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
import { registerLane, clearLaneIfMatch, tryClaimLane, getLaneOf, hasLaneClaim, __clearLaneForTest } from '../../src/main/agent/session-lane';
import { baseScope } from '../../src/main/agent/runtime-scope';
import { hasOpenCycle } from '../../src/main/agent/cycle-state';
import { requestHumanFromAgent } from '../../src/main/agent/tools/task-tools';
import { updateGlobalSettings } from '../../src/main/settings/crud';
import { logger } from '../../src/main/logger';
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
  setActiveForSession: (busy: boolean, sessionId?: string) => void;
}

function mkRunner(opts: { steerResult?: boolean } = {}): MockRunner {
  // 保真度两处（F5）：①忙碌按会话记——生产 hasActiveForSession 按 sessionId
  // 判，旧单旗标会把 sess1 的忙假溢出到 sess2；②executeTask 在跑即置忙——
  // 生产回合派发后会话进入活跃态，直到回合收尾（测试里由 leaderRoundEnded
  // 显式收尾，与生产 agent-runner 收尾清活跃同相）
  const activeBySession = new Map<string, boolean>();
  const executeTask = vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => {
    activeBySession.set(t.executionSessionId ?? '', true);
    return { streamSessionId: t.streamSessionId };
  });
  const steer = vi.fn((): boolean => opts.steerResult ?? true);
  const runner = {
    executeTask,
    steer,
    notifyTaskReply: vi.fn(async (): Promise<void> => undefined),
    abortTasksBySession: vi.fn((): boolean => false),
    hasActiveForSession: (sessionId: string): boolean => activeBySession.get(sessionId) ?? false,
    setActiveForSession: (busy: boolean, sessionId?: string): void => {
      if (sessionId === undefined) {
        // 未指名会话 = 对全部已知会话置位（等价旧单旗标的整体语义）
        for (const key of activeBySession.keys()) activeBySession.set(key, busy);
        return;
      }
      activeBySession.set(sessionId, busy);
    },
  } as unknown as AgentRunner;
  return {
    runner,
    executeTask,
    steer,
    setActiveForSession: (busy, sessionId) => {
      if (sessionId === undefined) {
        for (const key of activeBySession.keys()) activeBySession.set(key, busy);
        return;
      }
      activeBySession.set(sessionId, busy);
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
  pm.setActiveForSession(true, sessionId);
  registerLane(sessionId, { taskId: null, streamSessionId, assignmentId: 'inst-pm' });
}

/** 主 agent 回合真实收尾（agent-runner 收尾同款：清车道条目 + 活跃表归零） */
function leaderRoundEnded(streamSessionId: string, sessionId: string = sess1): void {
  pm.setActiveForSession(false, sessionId);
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
  vi.useRealTimers(); // 心跳判死用例开 fake timers——逐用例还原，防泄漏到后续用例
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
    // I-6：清单行的首行是**结果本身**（句柄内层正文），不是落库包装标题；
    // 触发语只列清单不重复整段回执正文（§6.7 反目标「不双送」）
    expect(lastWake().body).toContain('- t-1（已完成）：做完了');
    expect(lastWake().body).toContain('- t-2（已完成）：做完了');
    expect(lastWake().body).not.toContain('【dispatch 回执自动送达】');
    // 本批的链 settle 后即交回完成（终态，不在未决清单）——不得再以清单行重复
    // 列出（每条出现两次）
    expect(lastWake().body).not.toContain('：待验收');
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

  it('B12：心跳判死收口逐链隔离——第一条判死链处理抛错，其余判死链仍有账本投影、回执行与投递', async () => {
    // B12（13-D1b）：sweepOnce 的循环体没有逐链隔离——sweepDead 在循环前已把
    // 全部死亡链置终态，循环体一条炸掉，其余判死链全部没有账本投影、回执行与
    // 投递（主 agent 永远不知道它们死了）。抛点用 isLeaderBusy 端口的环境性
    // 失败（hasActiveForSession 第一次调用抛错——循环体其余步骤
    // ledgerFailDispatch / maybePushLaneStatus 自带吞错，只有投递队列的端口
    // 调用会传播）。照 B3 的做法逐链包 try/catch + 带上下文 warn，继续下一条。
    vi.useFakeTimers();
    svc.start();
    await dispatchIn(sess1, 't-1');
    await dispatchIn(sess1, 't-2');
    const busySpy = vi.spyOn(pm.runner, 'hasActiveForSession');
    let busyCalls = 0;
    busySpy.mockImplementation((sessionId: string) => {
      busyCalls += 1;
      if (busyCalls === 1) throw new Error('runtime 注册表损坏（环境性失败桩）');
      void sessionId;
      return false;
    });
    const warnSpy = vi.spyOn(logger, 'warn');
    await vi.advanceTimersByTimeAsync(HEARTBEAT_DEAD_THRESHOLD_MS + HEARTBEAT_INTERVAL_MS);
    // 前提自证：两条链都已被 sweepDead 判死（registry 终态）——隔离的是收口，不是判死本身
    expect(dispatchRegistry.get('t-1')?.status).toBe('done');
    expect(dispatchRegistry.get('t-2')?.status).toBe('done');
    // 锁本体：第二条判死链完整收口（账本投影 + 回执行 + 投递）——修复前
    // 循环死在 t-1 的收口（settle 内端口抛错向上传播），t-2 三样全无
    expect(getDb().prepare('SELECT status FROM tasks WHERE id = ?').get('t-2')).toMatchObject({ status: 'failed' });
    expect(hasReceiptRowIn(sess1, 't-2')).toBe(true);
    expect(wakeCount()).toBe(1);
    expect(lastWake().body).toContain('- t-2（失败）：');
    // 抛错链带上下文 warn（taskId + pmAssignmentId + error），不静默吞（既有
    //「心跳超时判死」warn 不带 error 字段——本断言只被修复后的逐链隔离 warn
    // 命中；B17：pmAssignmentId 收紧——sweepDead 的返回自带，摘掉字段即红）
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('判死'),
      expect.objectContaining({ taskId: 't-1', pmAssignmentId: 'inst-pm', error: expect.stringContaining('runtime 注册表损坏') }),
    );
    busySpy.mockRestore();
    warnSpy.mockRestore();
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
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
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
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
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
    // 前提自证：t-1 已在待发集合（clear 的直接作用对象——摘掉 stopAll 的
    // receiptDelivery.clear 本断言即红，D14 / INV-9 的唯一接线锁）
    expect(heldItemsOf(sess1)).toHaveLength(1);
    svc.stopAll(sess1); // ② cancelBySession 把 t-2 一并取消 + ⓪ 队列 clear
    expect(heldItemsOf(sess1)).toEqual([]);
    await settleIn(sess1, 't-2'); // registry 已 cancelled——settle 幂等忽略，零投递
    await expectWakeCount(0);
  });

  it('忙时注入未确认 → stopAll → 回合收尾 → 空闲边沿零叫起', async () => {
    await dispatchOne();
    leaderBusyWithStream('ssi-stop');
    await settleIn(sess1, 't-1'); // 忙 → 注入（待确认）
    svc.stopAll(sess1); // ⓪ clear 连未确认表一并清
    leaderRoundEnded('ssi-stop'); // 回合收尾
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
    // 停止之后产生的空闲边沿不叫起（D14 / INV-9）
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
    // 第三实参是叫起回合所在的会话（未配置成员的冷启动出路按它查会话临时模型，spec 2026-12-15 附录 C R-P14）
    expect(ensureRunner).toHaveBeenCalledWith('inst-pm', baseScope('inst-pm'), { sessionId: sess1 });
    await expectWakeCount(1);
  });

  it('叫起派发的 ensureRunner 挂起期间会话被 stopAll → 恢复后放弃叫起（AL-R17 / I-3 延伸）', async () => {
    // ensureRunner 受控挂起：wake 进入 await 期间，stopAll 清掉队列；await
    // 返回后必须复核投递状态，已清除则放弃（否则停止后仍叫起——INV-9 违例）
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>((r) => {
      releaseEnsure = r;
    });
    runners.delete('inst-pm');
    ensureRunner.mockImplementation(async () => {
      await ensureGate;
      runners.set('inst-pm', pm.runner);
    });
    await dispatchOne();
    await settleIn(sess1, 't-1'); // 触发叫起（卡在 ensureRunner 的 await 上）
    svc.stopAll(sess1); // await 期间清队列
    releaseEnsure();
    // 给 wake 的 continuation 一个完整的执行窗口——releaseEnsure 之后的
    // 微任务里 wake 会恢复并（若无复核）派发；先冲刷再断言才是有效锁
    await new Promise((r) => setTimeout(r, 20));
    await expectWakeCount(0);
    await expectWakeCount(0);
    // 队列确实被清过、ensureRunner 确实被调（双前提自证——排除假绿）
    expect(ensureRunner).toHaveBeenCalledWith('inst-pm', baseScope('inst-pm'), { sessionId: sess1 });
  });

  it('叫起回合里再派发：新链结果回来再次叫起，旧回执不重复', async () => {
    await dispatchOne();
    await settleIn(sess1, 't-1'); // 第一次叫起
    await expectWakeCount(1);
    await dispatchIn(sess1, 't-9'); // 叫起回合里派了新活
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop'); // 叫起回合收工（无未确认注入 → 零额外叫起）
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
    // 2026-12-16 回应义务（R1，调用点矩阵第 2 行）：a 步用户 steer 六参、第 6 参带 respond
    expect(pm.steer).toHaveBeenCalledWith('ssi-leader', '给队长的补充', undefined, undefined, undefined, {
      respond: true,
    });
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

  it('B1（S1 形态）：车道条目在场、忙态探测仍为假 → 占道循环 a 步按回执注入通道注入（injectKind=receipt + 全文 + forceRoll）', async () => {
    // B1（13-D1c）S1 时序：先登记车道、hasActiveForSession 仍 false（竞态窗口
    // 的人工形状——生产里 activeTasks.set 早于 registerLane，到不了这个形状；
    // 保留为夹具面锁，生产形态见下方 S2 用例）
    await dispatchOne();
    // 竞态窗口的真实形状：车道条目在场（队长回合刚开）、hasActiveForSession 仍 false
    registerLane(sess1, { taskId: null, streamSessionId: 'ssi-b1', assignmentId: 'inst-pm' });
    await settleIn(sess1, 't-1');
    await expectWakeCount(0); // 撞车：不另开回合
    // 注入走 §6.8 通道——六参 steer，载荷形状与忙时注入逐字同款（正文自包含
    // = 落库行全文，模型在忙时回合内读不到回执行）
    expect(pm.steer).toHaveBeenCalledTimes(1);
    expect(pm.steer).toHaveBeenCalledWith(
      'ssi-b1',
      expect.stringContaining('--- 回执正文 ---'),
      undefined,
      'receipt',
      undefined,
      { receipt: { taskId: 't-1', round: 1, status: 'completed', toolCallsUsed: 0 }, forceRoll: true },
    );
    expect(pm.executeTask).not.toHaveBeenCalled(); // 不另开队长回合（INV-2）
  });

  it('B1（S2 生产形态）：占道在握（车道未登记）→ 回执判空闲叫起 → c 步等登记 → 第 2 趟按回执注入通道注入', async () => {
    // 生产撞车的真实时序（评审探针 S2 / P8）：主 agent 回合在跑、tryClaimLane
    // 占道在握（activeTasks 未置、车道未登记）→ 回执落定判空闲 → wake → 占道
    // 循环 c 步等登记 → registerLane（executeTask resolve 后）唤醒 → 第 2 趟
    // a 步按 §6.8 通道注入。设计 §6.4（AL-R6/R8/R9）「该主 agent 的回合在跑
    // 则注入」——生产里唯一到得了 a 步的撞车形态
    await dispatchOne();
    const release = tryClaimLane(sess1, 'inst-pm');
    expect(release).not.toBeNull();
    expect(pm.runner.hasActiveForSession(sess1)).toBe(false); // activeTasks 未置
    await settleIn(sess1, 't-1', 'failed'); // 判空闲 → wake → c 步等登记
    expect(pm.steer).toHaveBeenCalledTimes(0); // 登记前不注入
    expect(wakeCount()).toBe(0);
    // 用户回合完成登记（生产里 registerLane 在 executeTask resolve 之后）——
    // 此刻队长在忙（activeTasks 已置）
    registerLane(sess1, { taskId: null, streamSessionId: 'ssi-b1-s2', assignmentId: 'inst-pm' });
    pm.setActiveForSession(true, sess1);
    await vi.waitFor(() => { if (pm.steer.mock.calls.length !== 1) throw new Error(`steer=${pm.steer.mock.calls.length}`); });
    expect(pm.steer).toHaveBeenCalledTimes(1);
    expect(pm.steer).toHaveBeenCalledWith(
      'ssi-b1-s2',
      expect.stringContaining('--- 回执正文 ---'),
      undefined,
      'receipt',
      undefined,
      { receipt: { taskId: 't-1', round: 1, status: 'failed', toolCallsUsed: 0 }, forceRoll: true },
    );
    expect(pm.executeTask).not.toHaveBeenCalled(); // 撞车注入不另开回合（INV-2）
  });

  it('Important 1（D19）：S2 撞车注入未回已读 → 回合收尾空闲边沿重投一次', async () => {
    // 评审探针 P8 实测（未登记形态）：awaitingConfirm 空、回合收尾空闲边沿
    // 零重投——失败类回执静默丢失（既无即时通知也无兜底叫起）。设计 §6.8 D19：
    // 「调用成功不等于送达，以子进程回的已读确认为准；回合结束时仍未确认的
    // 回执，回到空闲路径重投」——撞车注入必须登记进待确认
    await dispatchOne();
    const release = tryClaimLane(sess1, 'inst-pm');
    expect(release).not.toBeNull();
    await settleIn(sess1, 't-1', 'failed'); // 判空闲 → wake → c 步等登记
    registerLane(sess1, { taskId: null, streamSessionId: 'ssi-d19', assignmentId: 'inst-pm' });
    pm.setActiveForSession(true, sess1);
    await vi.waitFor(() => { if (pm.steer.mock.calls.length !== 1) throw new Error(`steer=${pm.steer.mock.calls.length}`); });
    // 前提自证：注入已发生（摘掉 markInjected 时本用例红在收尾零重投）
    expect(pm.steer).toHaveBeenCalledTimes(1);
    leaderRoundEnded('ssi-d19'); // 撞车回合真实收尾（清车道 + 活跃归零）——子进程没回已读
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
    await expectWakeCount(1); // 未确认 → 空闲边沿重投一次
    expect(lastWake().body).toContain('- t-1（失败）：'); // 重投批次带该回执
  });

  it('Important 1（D19）：S2 撞车注入已回已读 → 不重投', async () => {
    await dispatchOne();
    const release = tryClaimLane(sess1, 'inst-pm');
    expect(release).not.toBeNull();
    await settleIn(sess1, 't-1', 'failed'); // 判空闲 → wake → c 步等登记
    registerLane(sess1, { taskId: null, streamSessionId: 'ssi-d19b', assignmentId: 'inst-pm' });
    pm.setActiveForSession(true, sess1);
    await vi.waitFor(() => { if (pm.steer.mock.calls.length !== 1) throw new Error(`steer=${pm.steer.mock.calls.length}`); });
    await receiptRead('t-1', 1); // 子进程回已读（Task 4 线协议）
    leaderRoundEnded('ssi-d19b'); // 撞车回合收尾
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
    await expectWakeCount(0); // 已确认 → 零重投
  });

  it('B20：撞车叫起等登记期间周期硬超时闭合（队列已清）→ 迟到的第 2 趟登记不生效——闭合后零次叫起', async () => {
    // B20（13-D2a 评审 / B18 的残余窗口；L44 修复环 1 如实改标载体 2026-11-28）：
    // B18 只挡「闭合后无任何落定」的迟到登记——闭合与迟到登记之间若有回执经
    // settle 进队列，settle 首句的 stateOf 会重建状态，旧批照样登记并在收尾
    // 边沿重投。流程级锁（类级锁见 receipt-delivery ④ 的 B20 用例）。
    //
    // 载体可达性（为什么是硬超时、不是 natural）：空闲边沿（onPmIdle）只有一
    // 个来源——回合收尾的同步链（agent-runner maybeFireIdle :510/:797/:1084 →
    // notifyRunnerIdle router-service:130 → router-bootstrap :84 → onPmIdle），
    // 而回合收尾的车道让步（clearLaneIfMatch）与 maybeFireIdle 同在收尾同步块
    // 里（:506→:510）；已登记的回合挡住占道（session-lane tryClaimLane 查在跑
    // 表），所以「占道在握、车道未登记」的窗口里不可能有回合收尾边沿——叫起
    // 挂在占道循环 c 步等登记期间，natural 闭合到不了（本用例旧载体直接调
    // svc.onPmIdle 驱动闭合，生产无对应事件——夹具面，13-E 修复环 1 改建）。
    // 生产可达的闭合 = 硬超时看门狗：定时器驱动（armCycleHardTimeout 的
    // setTimeout → onCycleHardTimeout 真实入口），与回合生命周期解耦，可落在
    // 挂起窗口里；硬超时只中止本周期链集的在途链（endCycle b 步按锚点链集
    // 过滤），上一周期 AL-R35 放过的 t-2 不在其中。逐步事件来源见报告。
    // ── 周期 1：队长就 t-2 代问 → natural 闭合按 AL-R35 放过 t-2 ──
    await dispatchIn(sess1, 't-2');
    // 主 agent 代问的绑卡规则（派发链摘出任务看板 P2 Task 6）：队长只对已停下等
    // 决定的链绑卡——先让 t-2 呈报裁决（needs_input → 链等待），队长再就它代问。
    // 代问走生产入口 requestHumanFromAgent（cycleRef / runId 绑定自动落，
    // 与 IPC dispatch:cancelChain 同为真实服务入口——不手写 payload）
    await settleIn(sess1, 't-2', 'needs_input');
    requestHumanFromAgent({
      sessionId: sess1,
      kind: 'question',
      title: '验收口径',
      prompt: '按原口径验收吗？',
      relatedTaskId: 't-2',
    });
    await expectWakeCount(1); // 前提自证：例外已叫起（下称 wake #1）
    // wake #1 派发完全落地（executeTask resolve 后 registerLane 注册车道、收口
    // 占道标记）——不等稳，后面的用户插话派发会撞上尚未收口的占道标记
    await vi.waitFor(() => { if (getLaneOf(sess1, 'inst-pm') === null) throw new Error('wake #1 车道未注册'); });
    // wake #1 回合真实收尾（正常收尾：清车道条目 + 活跃归零）→ 空闲边沿闭合：
    // t-2 已代问（规则 1.5 判已表态）→ natural 闭合，AL-R35 放过 t-2
    leaderRoundEnded(lastWake().streamSessionId);
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
    // 前提自证 A（其一）：周期 1 闭合确已发生、t-2 未被中止（它是「闭合后仍能
    // 落回执的链」的载体——路由层若收紧，这里先红，锁不会静默退化）
    expect(hasOpenCycle(sess1).open).toBe(false);
    expect(dispatchRegistry.get('t-2')?.status).toBe('in_flight');
    // ── 周期 2：硬超时 1 分钟（真实看门狗定时器，fake timers 推进到点）──
    updateGlobalSettings({ cycleHardTimeoutMin: 1 });
    vi.useFakeTimers();
    await dispatchIn(sess1, 't-1'); // 新锚点 → 周期 2 开启 → 看门狗武装
    // 队长开新回合（用户插话，routeUserChat 真实入口）：executeTask 挂起模拟
    // 「占道在握、车道未登记」的生产窗口（warmPool.acquire 的异步间隙——
    // 生产里活跃表置位与车道登记都发生在 executeTask 内/后，见 dispatchChatTask）
    let releaseUserTurn!: () => void;
    const userTurnGate = new Promise<void>((resolve) => { releaseUserTurn = resolve; });
    let userTurnStreamId = '';
    pm.executeTask.mockImplementationOnce((task: TaskConfig) =>
      userTurnGate.then(() => {
        userTurnStreamId = task.streamSessionId; // 生产流 id 在 TaskConfig（input 缺省即 randomUUID）
        pm.setActiveForSession(true, sess1); // 生产 executeTask 派发即置忙（F5）
        return { streamSessionId: task.streamSessionId };
      }),
    );
    void svc.routeUserChat({ sessionId: sess1, assignmentId: 'inst-pm', body: '用户插话' });
    await vi.advanceTimersByTimeAsync(1); // 只冲微任务（60s 看门狗未到点）
    expect(hasLaneClaim(sess1, 'inst-pm')).toBe(true); // 前提自证：占道在握、车道未登记
    // t-1 失败 → 例外立即 → 判空闲（回合未置忙）→ 叫起 → 占道循环 c 步等登记
    //（撞车挂起，批次 [t-1 failed]）
    await settleIn(sess1, 't-1', 'failed');
    expect(pm.steer).toHaveBeenCalledTimes(0); // 登记前不注入
    expect(wakeCount()).toBe(1); // 仍是 wake #1——撞车叫起不另派回合
    // 周期 2 硬超时到点（onCycleHardTimeout 真实入口，定时器直火——落在挂起
    // 窗口里）：先清投递队列（整份作废）→ endCycle('timeout')（本周期链集
    // {t-1} 已落定、无在途可中止；上一周期的 t-2 不在链集内不被中止）→ 队长
    // 流不可注入 → 超时收尾叫起（同样挂 c 步等登记）
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    // 前提自证 A（其二）：硬超时闭合确已发生、t-2 仍未被中止（两个周期都闭合，
    // t-2 是「闭合后仍能落回执」的唯一活链）
    expect(hasOpenCycle(sess1).open).toBe(false);
    expect(dispatchRegistry.get('t-2')?.status).toBe('in_flight');
    // 闭合后用户取消上一周期放过的链（IPC dispatch:cancelChain 的服务入口——
    // 用户在链 chip 上点取消）→ 落回执 → settle 判 drop 只落行，但 stateOf 已
    // 重建状态、t-2(cancelled) 的键入处理集
    const settleSpy = vi.spyOn(svc.__receiptDeliveryForTest(), 'settle');
    expect(svc.cancelChain({ taskId: 't-2' }).status).toBe('cancelled');
    // 前提自证 B（状态确已重建）：settle 收到 t-2#1#cancelled，且重建的队列
    // 状态处理集恰含该键、不含已随周期作废旧批的键（变异：路由层不投递 /
    // 队列层不落状态 → 两断言各红）
    expect(settleSpy).toHaveBeenCalledWith(expect.objectContaining({ key: 't-2#1#cancelled' }));
    expect(svc.__receiptDeliveryForTest().__processedKeysForTest(sess1)).toEqual(['t-2#1#cancelled']);
    expect(dispatchRegistry.get('t-2')?.status).toBe('done'); // 止损落定形态
    expect(hasReceiptRow(sess1, 't-2', 1, 'cancelled')).toBe(true); // cancelled 行已落
    // 用户回合完成登记（executeTask resolve → registerLane 无条件收口占道并
    // 唤醒两趟挂起的叫起）：回执批走 a 步 §6.8 注入；超时收尾叫起走普通插话
    // 注入。撞车回执的登记被「该键仍在处理集」条件拦下（重建的状态只含
    // t-2(cancelled) 的键）
    releaseUserTurn();
    await vi.waitFor(() => { if (pm.steer.mock.calls.length !== 2) throw new Error(`steer=${pm.steer.mock.calls.length}`); });
    // 前提自证：注入恰 2 次（回执批 + 超时收尾插话），两趟叫起都被吸收不另派回合
    expect(pm.steer).toHaveBeenCalledTimes(2);
    expect(wakeCount()).toBe(1);
    // 用户回合真实收尾（子进程未回已读）→ 收尾空闲边沿：闭合后零次叫起
    leaderRoundEnded(userTurnStreamId);
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
    // 先冲净微任务再断言：变异形态下本边沿会重投叫起（纯微任务链——宏任务
    // 边界前必已落地），直接 waitFor 会被「当前计数恰为 1」首查放过（漏掉
    // 迟到的重投派发）
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expectWakeCount(1); // 全程仅 wake #1——锁本体：迟到的登记不生效
  });

  it('B1 混合成败：撞车批次第 1 条注入成功、第 2 条失败 → 落回叫起回合（批次不丢）', async () => {
    // every 短路换 some 时（任一成功即视为送达）本用例红——「全部成功才算
    // 已注入」的方向锁；失败条目随新回合从 cycleCtx.receipts 重放读到
    await dispatchTwo();
    let n = 0;
    pm.steer.mockImplementation(() => {
      n += 1;
      return n === 1; // 第 1 条成功、第 2 条失败
    });
    registerLane(sess1, { taskId: null, streamSessionId: 'ssi-mix', assignmentId: 'inst-pm' });
    await settleIn(sess1, 't-1'); // 在途 [t-2] → 暂存
    expect(heldItemsOf(sess1)).toHaveLength(1);
    await settleIn(sess1, 't-2'); // 归零 → 批次叫起 [t-1, t-2] → 撞车注入：1 成 1 败
    await vi.waitFor(async () => {
      if (wakeCount() !== 1) throw new Error(`wake=${wakeCount()}`);
    });
    expect(pm.steer).toHaveBeenCalledTimes(2); // 两条都试过注入（批次序）
    expect((pm.steer.mock.calls[0]![5] as { receipt?: { taskId: string } }).receipt?.taskId).toBe('t-1');
    expect((pm.steer.mock.calls[1]![5] as { receipt?: { taskId: string } }).receipt?.taskId).toBe('t-2');
    const task = lastWake();
    expect(task.body).toContain('- t-1（已完成）：'); // 叫起清单含全部条目（批次不丢）
    expect(task.body).toContain('- t-2（已完成）：');
    expect(task.cycleCtx?.receipts.map((r) => r.taskId)).toContain('t-1'); // 新回合从重放读到
    expect(task.cycleCtx?.receipts.map((r) => r.taskId)).toContain('t-2');
  });

  it('B1：撞车注入端口抛错 → 按未注入处理（warn 留痕），批次落回叫起判定不丢', async () => {
    // Minor（修复环 1）：a 步直调 injectReceipt 的抛错此前无包护——会冒到
    // wakeLeader 的 catch 把整批叫起变成 error 留痕（零派发）。照 B13 同款
    // 包护：抛错按「未注入」处理（warn 带上下文）→ 全批落回 b/c/d 叫起
    const warnSpy = vi.spyOn(logger, 'warn');
    await dispatchOne();
    let n = 0;
    pm.steer.mockImplementation(() => {
      n += 1;
      if (n === 1) throw new Error('撞车注入通道炸了（桩）');
      return true;
    });
    registerLane(sess1, { taskId: null, streamSessionId: 'ssi-b1-throw', assignmentId: 'inst-pm' });
    await settleIn(sess1, 't-1'); // 叫起 → 撞车 a 步注入抛错 → 落回 b/c/d
    await vi.waitFor(() => { if (wakeCount() !== 1) throw new Error(`wake=${wakeCount()}`); });
    expect(pm.steer).toHaveBeenCalledTimes(1); // 抛错那次（b 步已收死条目，不再重试注入）
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('撞车注入端口抛错'),
      expect.objectContaining({ taskId: 't-1', error: expect.stringContaining('撞车注入通道炸了') }),
    );
    // 批次不丢：叫起回合真实派出（清单带该回执）
    expect(lastWake().body).toContain('- t-1（已完成）：');
    warnSpy.mockRestore();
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

  it('AL-R13 后半（止损路径）：用户停掉的链在叫起的 cycleCtx.receipts 回放为 cancelled', async () => {
    await dispatchOne();
    // 用户止损（settleChainsOnAgentStop：done + failed + userStopped）→ 例外
    // 立即叫起。周期回放若只看链 status（done）会把止损链报成 failed——主
    // agent 据此向用户报「失败」而非「已停止」（Task 6 评审延后项）
    svc.settleChainsOnAgentStop('inst-sub', { by: 'user', cause: '用户停止' });
    await expectWakeCount(1);
    const task = lastWake();
    expect(task.turnKind).toBe('wake');
    const replayed = task.cycleCtx?.receipts.find((r) => r.taskId === 't-1');
    expect(replayed).toBeDefined();
    expect(replayed!.status).toBe('cancelled');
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

  it('I-4：忙但注入通道已关（steer 返回 false）→ 回落空闲路径，批次不丢', async () => {
    // 替换 pm 为 steer 恒败的 runner，并把它的 hasActiveForSession 置忙
    //（isLeaderBusy 端口读 runners 里在位的 runner——替换后 leaderBusyWithStream
    // 操作的 pm 已不在位，忙碌标记直接打在新 runner 上）
    const deadPm = mkRunner({ steerResult: false });
    runners.set('inst-pm', deadPm.runner);
    deadPm.setActiveForSession(true, sess1);
    await dispatchOne();
    registerLane(sess1, { taskId: null, streamSessionId: 'ssi-dead', assignmentId: 'inst-pm' });
    await settleIn(sess1, 't-1');
    // 注入尝试过（ReceiptDelivery.inject 一次 + 回落叫起经占道循环 a 步再试
    // 一次——steer 通道恒败），批次不丢。派发发生在替换后的 deadPm 上
    //（wakeCount 统计 pm 的 mock，此处不适用）
    expect(deadPm.steer.mock.calls.length).toBeGreaterThanOrEqual(1);
    await vi.waitFor(() => {
      const wakes = deadPm.executeTask.mock.calls
        .map((c) => c[0] as TaskConfig)
        .filter((t) => t.turnKind === 'wake');
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.body).toContain('- t-1（已完成）：');
    });
    expect(heldItemsOf(sess1)).toEqual([]);
  });

  it('B13：忙时注入端口抛错（steer 抛错）→ 按未注入处理、回落空闲路径，批次不丢', async () => {
    // B13（13-D1b）：此前只有注入端口**返回 false** 才回落（I-4）；**抛错**
    // 则向上传播到 routeEvent 的兜底 catch（吞成「RouterService 路由失败」的
    // error 日志），且该回执的键已进 processedKeys——既不在待确认、也不在
    // 暂存，永远不会重投（链已 done、回执行已落——丢的是队列的投递与叫起，
    // 下一回合会从历史重放读到正文，但即时通知没了）。设计 §6.8：「steer
    // 调用失败（流恰好结束）→ 回落到空闲路径（§6.4 第 4 步）」——抛错是调用
    // 失败的一种。抛点在真实边界（runner.steer 本身抛错），投递队列与
    // RouterService 全链真实；回落叫起的占道循环 a 步对同一死车道再试（D20），
    // 此后通道已关返回 false 走 b/d 步派发。
    const warnSpy = vi.spyOn(logger, 'warn');
    const throwPm = mkRunner();
    runners.set('inst-pm', throwPm.runner);
    throwPm.steer.mockImplementationOnce(() => {
      throw new Error('steer 通道异常（桩）');
    });
    throwPm.steer.mockReturnValue(false);
    throwPm.setActiveForSession(true, sess1);
    await dispatchOne();
    registerLane(sess1, { taskId: null, streamSessionId: 'ssi-throw', assignmentId: 'inst-pm' });
    // 锁本体 1：settle 不抛（修复前异常逃出 settle 后被 routeEvent 的兜底 catch
    // 吞成 error 日志——此行并不炸，但键已进 processedKeys，批次静默丢失）
    await settleIn(sess1, 't-1');
    // 抛错按未注入处理：带上下文 warn 留痕（不静默吞）；B17：round / status
    // 收紧（同文件查重日志同款字段——摘掉任一字段即红）
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('注入'),
      expect.objectContaining({ sessionId: sess1, taskId: 't-1', round: 1, status: 'completed', error: expect.stringContaining('steer 通道异常') }),
    );
    // 锁本体 2：批次不丢——回落空闲路径叫起，主 agent 最终收到该回执
    await vi.waitFor(() => {
      const wakes = throwPm.executeTask.mock.calls
        .map((c) => c[0] as TaskConfig)
        .filter((t) => t.turnKind === 'wake');
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.body).toContain('- t-1（已完成）：');
    });
    expect(heldItemsOf(sess1)).toEqual([]);
    warnSpy.mockRestore();
  });

  it('AL-R17：叫起时 ensureRunner 拉起失败 → 不抛、error 留痕含任务号、零派发不重试', async () => {
    runners.delete('inst-pm'); // 只删队长——dispatchOne 仍需 inst-sub 在位
    ensureRunner.mockRejectedValue(new Error('供应商 API key 丢失'));
    const errorSpy = vi.spyOn(logger, 'error');
    await dispatchOne();
    await settleIn(sess1, 't-1'); // 触发叫起（内部 ensureRunner reject——不外抛）
    await new Promise((r) => setTimeout(r, 20));
    // 不抛（routeEvent 正常返回）、留痕含会话与任务号、零派发（不自动重试）
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(errorSpy.mock.calls[0]?.[1] ?? {});
    expect(logged).toContain('t-1');
    expect(errorSpy.mock.calls[0]?.[0]).toContain('不重试');
    expect(wakeCount()).toBe(0);
    expect(ensureRunner).toHaveBeenCalledTimes(1); // 只试一次
    errorSpy.mockRestore();
  });

  it('AL-R17（第三分支）：ensureRunner 成功返回但 runner 仍未注册 → error 留痕含任务号、零派发', async () => {
    runners.delete('inst-pm');
    // 拉起「成功」返回但 runners 里仍没有该实例（注册失败的病态形态）
    ensureRunner.mockImplementation(async () => undefined);
    const errorSpy = vi.spyOn(logger, 'error');
    await dispatchOne();
    await settleIn(sess1, 't-1');
    await new Promise((r) => setTimeout(r, 20));
    expect(ensureRunner).toHaveBeenCalledTimes(1); // 只试一次
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toContain('不重试');
    const logged = JSON.stringify(errorSpy.mock.calls[0]?.[1] ?? {});
    expect(logged).toContain('t-1');
    expect(wakeCount()).toBe(0); // 零派发（不自动重试）
    errorSpy.mockRestore();
  });

  it('AL-R17：叫起派发 executeTask 失败 → 不抛、error 留痕含任务号、不重试', async () => {
    pm.executeTask.mockRejectedValueOnce(new Error('runtime 崩溃'));
    const errorSpy = vi.spyOn(logger, 'error');
    await dispatchOne();
    await settleIn(sess1, 't-1'); // 叫起派发（executeTask reject——不外抛）
    await new Promise((r) => setTimeout(r, 20));
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(errorSpy.mock.calls[0]?.[1] ?? {});
    expect(logged).toContain('t-1');
    expect(errorSpy.mock.calls[0]?.[0]).toContain('不重试');
    // 不重试：批次已出队，失败后不二次派发（派发调用恰一次即证）
    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('I-4：receipt_read 形状非法 → 丢弃（未确认项保留，空闲边沿照常重投）', async () => {
    await dispatchOne();
    leaderBusyWithStream('ssi-shape');
    await settleIn(sess1, 't-1');
    // round 类型非法但值可匹配（'1' → receiptKey('t-1', 1) 同键）——形状门
    // 必须在键匹配之前拦下（弱锁修正：round: 0 的键 t-1#0 本就不匹配，无判别力）
    await svc.routeEvent(
      mkEvent(RECEIPT_READ_EVENT_TYPE, { task_id: 't-1', round: '1' }, sess1, 'agent-inst-pm'),
      'owner', null, 'inst-pm',
    );
    leaderRoundEnded('ssi-shape');
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
    await expectWakeCount(1); // 未被伪造确认标记 → 照常重投
  });

  it('I-4：receipt_read 指向不在册链 → 丢弃（不误标任何链）', async () => {
    await dispatchOne();
    leaderBusyWithStream('ssi-ghost');
    await settleIn(sess1, 't-1');
    // 幽灵 taskId 的确认（registry 无此链——无法验证身份，fail-closed）
    await svc.routeEvent(
      mkEvent(RECEIPT_READ_EVENT_TYPE, { task_id: 't-ghost', round: 1 }, sess1, 'agent-inst-pm'),
      'owner', null, 'inst-pm',
    );
    leaderRoundEnded('ssi-ghost');
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
    await expectWakeCount(1); // t-1 的未确认状态不受幽灵确认影响
  });

  it('I-4：receipt_read 的 resolveSender 环境性失败（degrade）→ 丢弃', async () => {
    await dispatchOne();
    leaderBusyWithStream('ssi-degrade');
    await settleIn(sess1, 't-1');
    leaderRoundEnded('ssi-degrade'); // 回合真实收尾——重投才能派发新回合
    // 环境性 DB 失败：resolveSender 的 getSession 单次抛错 → SenderLookup degrade
    vi.mocked(getSession).mockImplementationOnce(() => {
      throw new Error('db down');
    });
    await svc.routeEvent(
      mkEvent(RECEIPT_READ_EVENT_TYPE, { task_id: 't-1', round: 1 }, sess1, 'agent-inst-pm'),
      'owner', null, 'inst-pm',
    );
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
    await expectWakeCount(1); // degrade 丢弃——宁重投不误读
  });

  it('I-7：在途链重复派发且目标 runner 缺失 → 按重复轮拒绝处理，不强制落 failed', async () => {
    await dispatchIn(sess1, 't-dup'); // 链已注册在途
    runners.delete('inst-sub'); // 目标 runner 缺失（且拉起失败）
    ensureRunner.mockRejectedValue(new Error('拉起失败'));
    await svc.routeEvent(
      mkEvent(
        DISPATCH_EVENT_TYPE,
        {
          body: '重复派发同链',
          task_id: 't-dup',
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-sub',
          sub_stream_session_id: 'ss-t-dup-2',
          tool_stream_session_id: 'ss-pm-cur',
        },
        sess1,
        'agent-inst-pm',
      ),
      'owner',
      null,
      'inst-sub',
    );
    await new Promise((r) => setTimeout(r, 20));
    // 链保持在途（不被目标 runner 缺失的失败分支强制落 failed——I-7）
    expect(dispatchRegistry.get('t-dup')?.status).toBe('in_flight');
    expect(dispatchRegistry.get('t-dup')?.round).toBe(1);
    // 走既有重复轮拒绝：steer 提示 PM（不静默丢）
    expect(pm.steer).toHaveBeenCalledTimes(1);
    expect(pm.steer.mock.calls[0]![1]).toContain('已有在途轮次');
    // 调用点矩阵第 5 行「否」（设计 2026-12-16 测试面）：拒绝提示是系统耳语，
    // 不带回应义务——两参而止（误加 respond 即红）
    expect((pm.steer.mock.calls[0] as unknown[]).length).toBe(2);
    // L18（Task 13）：拒绝提示整句逐字（目标 runner 缺失分支——router-service
    // routeDispatch 的 register 被拒路径）。文案漂移（哪怕只动一个词）即红
    expect(pm.steer.mock.calls[0]![1]).toBe(
      '【系统提示】任务链 t-dup 已有在途轮次，本次重复派发被拒绝——该链仍在执行，结果到了系统会自动通知你，无需重发。',
    );
    // 零落行、零叫起
    expect(hasReceiptRowIn(sess1, 't-dup')).toBe(false);
    await expectWakeCount(0);
  });

  it('L18：在途链重复派发（runner 在位）→ 拒绝提示 steer 到 PM 当前流——整句逐字，不静默丢', async () => {
    // router-service routeDispatch 的正常路径 register 被拒分支（与上方 I-7 的
    // 「目标 runner 缺失」分支同文案、不同代码路径）此前完全没有锁——
    // 拒绝被改成静默丢（删掉 steer 提示）时全量零红。本条锁该分支：
    // steer 恰一次、目标是 PM 当前流（tool_stream_session_id）、正文整句逐字。
    await dispatchIn(sess1, 't-dup2'); // 链已注册在途
    await svc.routeEvent(
      mkEvent(
        DISPATCH_EVENT_TYPE,
        {
          body: '重复派发同链',
          task_id: 't-dup2',
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-sub',
          sub_stream_session_id: 'ss-t-dup2-2',
          tool_stream_session_id: 'ss-pm-cur',
        },
        sess1,
        'agent-inst-pm',
      ),
      'owner',
      null,
      'inst-sub',
    );
    await new Promise((r) => setTimeout(r, 20));
    // 链保持在途（重复轮不改变既有链状态）、轮次不前进
    expect(dispatchRegistry.get('t-dup2')?.status).toBe('in_flight');
    expect(dispatchRegistry.get('t-dup2')?.round).toBe(1);
    // 拒绝不静默：steer 恰一次、注入目标是 PM 的当前流、正文整句逐字
    expect(pm.steer).toHaveBeenCalledTimes(1);
    expect(pm.steer.mock.calls[0]![0]).toBe('ss-pm-cur');
    expect(pm.steer.mock.calls[0]![1]).toBe(
      '【系统提示】任务链 t-dup2 已有在途轮次，本次重复派发被拒绝——该链仍在执行，结果到了系统会自动通知你，无需重发。',
    );
    // 调用点矩阵第 6 行「否」（设计 2026-12-16 测试面）：同上——两参而止
    expect((pm.steer.mock.calls[0] as unknown[]).length).toBe(2);
    // 零落行、零叫起（拒绝只是提示，不产生投递面副作用）
    expect(hasReceiptRowIn(sess1, 't-dup2')).toBe(false);
    await expectWakeCount(0);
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
    svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
    // 未被伪造确认标记 → 空闲边沿照常重投
    await expectWakeCount(1);
  });

  it('B6：叫起清单行——needs_input 不重复裁决标题；首行空的 completed 取第一个非空行；failed 行不变', async () => {
    // B6（13-D1b）：清单行是 `- <taskId>（<状态词>）：<正文首行>`，此前取
    // item.body（内层正文）的首行——needs_input 的内层正文首行本身就是一行
    // 标题（【需裁决】任务链 <taskId>（第 N 轮）：<标题>），清单行变成
    // 「- X（待你裁决）：【需裁决】任务链 X（第 1 轮）：…」——任务号与「裁决」
    // 各出现两次；内层正文以空行开头时首行为空，冒号后什么都没有。设计
    // §6.7：清单是摘要（「触发语只列清单、不重复整段回执正文」）——修复在
    // 生成正文的地方给出清单句（buildChainReceiptBody 返回 listLine），
    // needs_input 直接用裁决标题、首行取第一个非空行并修剪。
    // 格 1：needs_input——清单行冒号后直接是裁决标题
    await dispatchIn(sess1, 't-adj');
    await settleIn(sess1, 't-adj', 'needs_input');
    await expectWakeCount(1);
    expect(lastWake().body.split('\n')).toContain('- t-adj（待你裁决）：二选一');
    expect(lastWake().body).not.toContain('【需裁决】任务链');
    leaderRoundEnded(lastWake().streamSessionId); // 叫起回合真实收尾（下一格才能再叫起）
    // 格 2：首行为空的 completed——取第一个非空行并修剪首尾空白
    await dispatchIn(sess1, 't-blank');
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        { task_id: 't-blank', status: 'completed', body: '\n\n  做完了  ', tool_calls_used: 0, reply_to: 'inst-pm' },
        sess1,
        'agent-inst-sub',
      ),
      'owner', null, 'inst-pm',
    );
    await expectWakeCount(2);
    expect(lastWake().body.split('\n')).toContain('- t-blank（已完成）：做完了');
    leaderRoundEnded(lastWake().streamSessionId); // 叫起回合真实收尾
    // 格 3（回归）：正常 completed 清单行形态不变（逐字）
    await dispatchIn(sess1, 't-ok');
    await settleIn(sess1, 't-ok');
    await expectWakeCount(3);
    expect(lastWake().body.split('\n')).toContain('- t-ok（已完成）：做完了');
    leaderRoundEnded(lastWake().streamSessionId); // 叫起回合真实收尾
    // 格 4（回归）：failed 清单行形态不变（逐字）；cancelled 的固定指示
    //（AL-R20）由 receipt-delivery.test.ts 既有两例逐字锁
    await dispatchIn(sess1, 't-f');
    await settleIn(sess1, 't-f', 'failed');
    await expectWakeCount(4);
    expect(lastWake().body.split('\n')).toContain('- t-f（失败）：失败了');
  });

  it('B2：落库失败时叫起正文自包含（带完整回执正文），不再指回「上方回执行」', async () => {
    // B2（13-D1c）：deliverReceipt 先 persistChainReceipt 再入队；落库失败只
    // warn，而叫起的清单行只有正文首行、结尾是「完整回执见上方回执行与运行
    // 面板」——可那一行并不存在（§6.7「正文已由回执行进入历史」的前提被打破），
    // 完整结果到不了主 agent（忙时注入走全文，不受影响）。修复：persistChainReceipt
    // 把「行是否真的落下去了」告诉调用方，未落行的条目在触发语里自包含
    //（§6.8 忙时注入同款：带全文）、尾行不再指回。抛点在真实边界（messages/repo
    // 的 insertMessage——存储端口，mock 边界合规；被测链路全真实）。装桩在
    // dispatchOne 之后——dispatch 阶段的周期锚点行也走 insertMessage，先让它
    // 正常落，桩只命中回执行那一次。
    await dispatchOne();
    vi.mocked(insertMessage).mockImplementationOnce(() => {
      throw new Error('db full（桩）');
    });
    const warnSpy = vi.spyOn(logger, 'warn');
    await settleIn(sess1, 't-1');
    await expectWakeCount(1);
    const body = lastWake().body;
    // 前提自证：行确实没落（修复前后的共同形态——落库失败只 warn 不抛）
    expect(hasReceiptRowIn(sess1, 't-1')).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('落库失败'),
      expect.objectContaining({ taskId: 't-1' }),
    );
    // 锁本体 1：叫起正文自包含——带落库行全文的标志段（标题行 + 回执正文 + 交回附注）
    expect(body).toContain('【dispatch 回执自动送达】任务链 t-1（第 1 轮）');
    expect(body).toContain('--- 回执正文 ---');
    expect(body).toContain('做完了');
    // 完成态全文的尾注整句锁（收尾文案收口后的现役完成尾——含 dispatch_followup
    // 追问指引与持久化说明；此前只锁「dispatch_followup(t-1)」子串时，失败尾的
    // 「中断收口」形态也能满足，锁不住完成态的完整尾注）。本用例是落库失败
    // 形态：尾注取「未能持久化」变体（persistChainReceipt 失败时改准构造——
    // 「已持久化」在此不属实）
    expect(body).toContain(
      '该子 agent 已交回结果。如需追问或返工，使用 dispatch_followup(t-1)；本通知未能持久化到会话历史（落库失败），完整正文随本条触发语送达。',
    );
    // 锁本体 2：尾行不再指回「上方回执行」的旧句（那一行不存在）；修复环 1
    // Minor：尾行文案对混合批次改准——只对未落库条目说「已附」、已落库条目
    // 仍指回「上方回执行」
    expect(body).not.toContain('完整回执见上方回执行与运行面板');
    expect(body.split('\n')).toContain(
      '未落库的回执正文已附在对应条目内；其余见上方回执行与运行面板。请继续处理。',
    );
    // 修复环 1 Minor：全文续行缩进两格——正文里顶格的 `- ` 行不被读成同批
    // 另一个条目（首行接在清单行冒号后不缩进）
    expect(body).toContain('\n  --- 回执正文 ---');
    expect(body).toContain('\n  --- 回执结束 ---');
    warnSpy.mockRestore();
  });

  it('修复环 1 Minor：未落行的 failed 回执触发语不再说「已持久化到会话历史」', async () => {
    // failed 态的尾注原句「本通知已持久化到会话历史。」在落库失败路径上不属实
    // ——persistChainReceipt 的 catch 改准构造产物（settle 消费之前）
    await dispatchOne();
    vi.mocked(insertMessage).mockImplementationOnce(() => {
      throw new Error('db full（桩）');
    });
    await settleIn(sess1, 't-1', 'failed');
    await expectWakeCount(1);
    const body = lastWake().body;
    expect(body).toContain('--- 回执正文 ---'); // 自包含形态（B2 前提）
    expect(body).not.toContain('本通知已持久化到会话历史');
    expect(body).toContain('本通知未能持久化到会话历史（落库失败），完整正文随本条触发语送达。');
  });

  it('B19 N6：落库失败改尾注只替换模板尾部那一处——正文里（子 agent 原文）的同句不被误改', async () => {
    // 整句子串 replace 从头找首个命中——子 agent 正文引用了同一句时改的是
    // 内层正文、模板尾注漏改。钉「只替换尾部那一处」：内层同句保持原样、
    // 尾注改准（桩抛点与上方 B2 用例同款：存储端口单次注入失败）
    await dispatchIn(sess1, 't-tailnote');
    vi.mocked(insertMessage).mockImplementationOnce(() => {
      throw new Error('db full（桩）');
    });
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        {
          task_id: 't-tailnote',
          status: 'failed',
          body: '内层正文引用模板句：本通知已持久化到会话历史。（子 agent 原文）',
          tool_calls_used: 0,
          reply_to: 'inst-pm',
        },
        sess1,
        'agent-inst-sub',
      ),
      'owner', null, 'inst-pm',
    );
    await expectWakeCount(1);
    const body = lastWake().body;
    // 内层正文的原句保持原样（未被误改）
    expect(body).toContain('内层正文引用模板句：本通知已持久化到会话历史。（子 agent 原文）');
    // 模板尾注改准
    expect(body).toContain('本通知未能持久化到会话历史（落库失败），完整正文随本条触发语送达。');
  });

  it('B19 N7：旧格式 needs_input 形状不合法（空 title）→ 清单句取载荷里的 prompt，不回落原始 JSON', async () => {
    // parseAdjudicationBody 对空 title 整体拒绝 → 落旧格式分支；清单句原取
    // 「正文第一个非空行」= 原始 JSON 文本（序列化噪声当正文）——改取载荷
    // 里的 prompt 字段
    await dispatchIn(sess1, 't-badtitle');
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        {
          task_id: 't-badtitle',
          status: 'needs_input',
          body: JSON.stringify({ adjudication: { title: '', prompt: '先回答范围问题再动手', options: [] } }),
          tool_calls_used: 0,
          reply_to: 'inst-pm',
        },
        sess1,
        'agent-inst-sub',
      ),
      'owner', null, 'inst-pm',
    );
    await expectWakeCount(1);
    expect(lastWake().body.split('\n')).toContain('- t-badtitle（待你裁决）：先回答范围问题再动手');
  });

  it('B21：形状不合法但 title 合法（options 非法）→ 清单句优先取 title，不取 prompt', async () => {
    // parseAdjudicationBody 对 options 形状不合法整体拒绝（title 本身合法可用）
    // ——清单句此前取 prompt（裁决问题全文）；title 非空时优先取 title（标题
    // 才是清单句该有的一句话）。变异「清单句链路去掉 title 优先」→ 红在下方
    await dispatchIn(sess1, 't-badopt');
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        {
          task_id: 't-badopt',
          status: 'needs_input',
          body: JSON.stringify({
            adjudication: { title: '选部署窗口', prompt: '先回答范围问题再动手', options: [{ id: 1, label: 'x' }] },
          }),
          tool_calls_used: 0,
          reply_to: 'inst-pm',
        },
        sess1,
        'agent-inst-sub',
      ),
      'owner', null, 'inst-pm',
    );
    await expectWakeCount(1);
    expect(lastWake().body.split('\n')).toContain('- t-badopt（待你裁决）：选部署窗口');
  });

  it('B21 补（修复环 1）：纯空白的 title 不作清单句——清单句回落 prompt 的第一个非空行', async () => {
    // title 只含空白（length > 0）此前被当成非空可用：fallbackTitle='   ' →
    // listLine=firstNonEmptyLine('   ')='' → itemLine 回落 item.body 第一个
    // 非空行 = 内层模板首行「【需裁决】任务链…：需裁决」——比取 prompt 更差
    // （重复标题噪声）。裁定：空白 title 与空 title 同样没有清单句价值，
    // 回落到 prompt（title 的可用判据 = trim 后非空）
    await dispatchIn(sess1, 't-blanktitle');
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        {
          task_id: 't-blanktitle',
          status: 'needs_input',
          body: JSON.stringify({
            adjudication: { title: '   ', prompt: '先回答范围问题再动手', options: [{ id: 1, label: 'x' }] },
          }),
          tool_calls_used: 0,
          reply_to: 'inst-pm',
        },
        sess1,
        'agent-inst-sub',
      ),
      'owner', null, 'inst-pm',
    );
    await expectWakeCount(1);
    // 清单句 = prompt 的第一个非空行（内层模板首行「【需裁决】…：需裁决」不出现）
    expect(lastWake().body.split('\n')).toContain('- t-blanktitle（待你裁决）：先回答范围问题再动手');
  });

  it('B22：纯空白 title 配合法 options（parse 放行）→ 清单句仍回落 prompt，不重复内层通知标题', async () => {
    // B22（13-D2b 复审，13-E1；13-E 修复环 1 注释改准）：B21 补用例的 options
    // 是非法的（parse 整体拒绝、走 else 分支回落）——「title 纯空白 + options
    // 合法」时 parseAdjudicationBody 的 length===0 门放行，parsed 分支此前直接
    // listLine=parsed.title（'   '），itemLine 兜底回落回执正文第一个非空行 =
    // 内层通知标题「【需裁决】任务链 t-…（第 1 轮）：<空白 title>」（清单句里
    // 任务号与「裁决」各写两遍——AL-R37 要消除的形态；修前版本确实含该串，
    // 见下方否定断言）。修法与 else 分支 B21 同方向：parsed 分支里 title 修剪
    // 后为空 → 回落 prompt 的第一个非空行。
    // 变异「parsed 分支摘掉 trim 门（listLine=parsed.title）」→ 红在下方断言
    await dispatchIn(sess1, 't-blanktitle-okopt');
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        {
          task_id: 't-blanktitle-okopt',
          status: 'needs_input',
          body: JSON.stringify({
            adjudication: { title: '   ', prompt: '先回答范围问题再动手', options: [{ id: 'a', label: 'A' }] },
          }),
          tool_calls_used: 0,
          reply_to: 'inst-pm',
        },
        sess1,
        'agent-inst-sub',
      ),
      'owner', null, 'inst-pm',
    );
    await expectWakeCount(1);
    // 清单句 = prompt 首行；内层通知标题「【需裁决】任务链 …」不进清单行
    expect(lastWake().body.split('\n')).toContain('- t-blanktitle-okopt（待你裁决）：先回答范围问题再动手');
    expect(lastWake().body).not.toContain('（待你裁决）：【需裁决】任务链');
  });

  it('B22 副作用格：纯空白 title 且 prompt 缺失（parse 整体拒绝）→ 清单句为原始 JSON 首行（与空 title 既有行为对齐）', async () => {
    // B21 补的未披露副作用补锁（13-E1）：title 纯空白 + prompt 缺失时
    // parseAdjudicationBody 因「prompt 非 string」整体拒绝——走 else 分支：
    // fallbackTitle / fallbackPrompt 均 undefined → listLine 取原始 JSON 串
    // （h.body）的第一个非空行。这与空 title 的既有行为对齐（该回落链是 B19
    // N7 定下的形状，不另改行为——本格锁定现状，防日后再动回落链时无锁）
    await dispatchIn(sess1, 't-blanktitle-noprompt');
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        {
          task_id: 't-blanktitle-noprompt',
          status: 'needs_input',
          body: JSON.stringify({ adjudication: { title: '   ', options: [{ id: 'a', label: 'A' }] } }),
          tool_calls_used: 0,
          reply_to: 'inst-pm',
        },
        sess1,
        'agent-inst-sub',
      ),
      'owner', null, 'inst-pm',
    );
    await expectWakeCount(1);
    // 清单句 = 原始 JSON（h.body）首行——JSON.stringify 单行串，整个即首行
    expect(lastWake().body).toContain(
      `- t-blanktitle-noprompt（待你裁决）：{"adjudication":{"title":"   ","options":[{"id":"a","label":"A"}]}}`,
    );
  });

  it('Minor 11：查重命中（同键行已在历史）→ persistChainReceipt 返回 true，触发语保持清单形态', async () => {
    // persistChainReceipt 的「查重命中返回 true」分支此前无锁——变异改回 false
    // 时触发语会误切全文形态（把已在历史里的回执行当成未落行）
    await dispatchOne();
    insertMessage({
      sessionId: sess1,
      sender: 'system',
      eventType: 'm.room.message',
      body: '【dispatch 回执自动送达】任务链 t-1（第 1 轮）已完成（预插的同键行）。',
      taskId: 't-1',
      contextJson: buildReceiptMeta({ kind: 'receipt', taskId: 't-1', round: 1, status: 'completed' }),
    });
    await settleIn(sess1, 't-1'); // persistChainReceipt 查重命中 → true（跳过落行）
    await expectWakeCount(1);
    const body = lastWake().body;
    expect(hasReceiptRowIn(sess1, 't-1')).toBe(true);
    // 行已在历史 → 触发语保持清单形态（不切全文、尾行照常指回）
    expect(body.split('\n')).toContain('- t-1（已完成）：做完了');
    expect(body).toContain('完整回执见上方回执行与运行面板。请继续处理。');
    expect(body).not.toContain('--- 回执正文 ---');
  });

  it('修复环 1 Minor：旧格式 needs_input（无 adjudication 结构）清单句取正文首行，不再重复「需裁决」', async () => {
    // parse 失败的旧格式（纯文本 body）：fallback 标题「需裁决」与状态词重复
    // 且无信息——清单句改取正文第一个非空行（prompt 本身）
    await dispatchIn(sess1, 't-legacy');
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        { task_id: 't-legacy', status: 'needs_input', body: '请拍板：REST 还是 GraphQL', tool_calls_used: 0, reply_to: 'inst-pm' },
        sess1,
        'agent-inst-sub',
      ),
      'owner', null, 'inst-pm',
    );
    await expectWakeCount(1);
    expect(lastWake().body.split('\n')).toContain('- t-legacy（待你裁决）：请拍板：REST 还是 GraphQL');
  });

  it('B2 回归：落库成功时叫起正文逐字不变（清单行 + 原尾行）', async () => {
    // 逐字锁：绿灯路径的触发语一个字都不动——只有「未落行」的条目才改走
    // 自包含形态（§6.7 清单式触发语的原形态由本条锁死）
    await dispatchOne();
    await settleIn(sess1, 't-1');
    await expectWakeCount(1);
    expect(lastWake().body).toBe(
      '【子 agent 结果已返回】\n- t-1（已完成）：做完了\n完整回执见上方回执行与运行面板。请继续处理。',
    );
  });
});
