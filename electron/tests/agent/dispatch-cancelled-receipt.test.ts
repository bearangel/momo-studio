// electron/tests/agent/dispatch-cancelled-receipt.test.ts
//
// 用户止损的三条路径落回执行并立即投递（Task 6，设计 2026-11-26 §6.5 / D14）：
// 在途任务面板停止单链（cancelChain）/ 停掉子 agent 运行（settleChainsOnAgentStop）/
// 任务面板取消或暂停（settleChainForTaskUserAction）——三种都落回执行（结构化状态
// cancelled）并作为例外立即叫起主 agent；会话停止（stopAll）不投递、不补行
//（stop-all-emergency.test.ts 锁）。
//
// AL-R19（2026-11-27 控制方裁定）：userStopped 回执的落库尾注统一为
// 「不要重新派发这条链，等用户指示后再处理。」——这是「不得重派」唯一的结构化
// 载体（自退役的 toPmReceipt 转发通道迁入）；cancelChain 的 settleUserStop 正文
// 只留第一句「【系统回执】该子 agent 已被用户停止。」，另两条路径的 W4 正文
// （真实产出统计）一字不改。
//
// AL-R15 后半：同一回执只走一条通道——止损回执只经 deliverReceipt（忙则注入、
// 闲则例外叫起）；旧 notifyTaskReply 直推退役（又转发又注入会双份呈现），在册
// wait_chains 等待由回执注入解除（Task 4）。
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 RouterService /
// dispatchRegistry / dispatch-task-ledger / 真实 routeEvent 事件路由（dispatch
// 注册链 + 锚点落库）/ 真实 stopAgentRuntime；mock 只落 runner 进程边界
//（executeTask / steer / hasActiveForSession 结构子集）与 electron BrowserWindow。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级（同款模式）。
const { mockSend } = vi.hoisted(() => ({
  mockSend: vi.fn<(channel: string, payload?: unknown) => void>(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import {
  RouterService,
  setAgentStopHandler,
  type InternalEvent,
} from '../../src/main/agent/router-service';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { DISPATCH_EVENT_TYPE, TASK_REPLY_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { stopAgentRuntime } from '../../src/main/agent/runtime-registry';
import { __clearLaneForTest, registerLane } from '../../src/main/agent/session-lane';
import { __resetCycleStateForTest } from '../../src/main/agent/dispatch-wait';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-dispatch-cancelled-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sess1 = '';

/** mock runner：进程边界结构子集——executeTask 捕获 TaskConfig、steer / 忙碌可控 */
function mkRunner(): AgentRunner {
  const executeTask = vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
    streamSessionId: t.streamSessionId,
  }));
  const steer = vi.fn((): boolean => true);
  let activeForSession = false;
  return {
    executeTask,
    steer,
    notifyTaskReply: vi.fn(async (): Promise<void> => undefined),
    abortTasksBySession: vi.fn((): boolean => false),
    hasActiveForSession: (_sessionId: string): boolean => activeForSession,
    setActiveForSession: (busy: boolean): void => {
      activeForSession = busy;
    },
  } as unknown as AgentRunner;
}

let pm: { runner: AgentRunner; executeTask: ReturnType<typeof vi.fn> };
let sub: { runner: AgentRunner; executeTask: ReturnType<typeof vi.fn> };
let svc: RouterService;
const runners = new Map<string, AgentRunner>();

/** 内部事件构造（receipt-delivery-flow 同款：真实 routeEvent 入口的 event 形状） */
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

/** 单链派发（真实 routeDispatch：注册链 + 锚点落库 + 账本投影 + 子 runner 派发） */
async function dispatchOne(): Promise<void> {
  await svc.routeEvent(
    mkEvent(
      DISPATCH_EVENT_TYPE,
      {
        body: '任务 t-1',
        task_id: 't-1',
        dispatch_from: 'inst-pm',
        dispatch_to: 'inst-sub',
        sub_stream_session_id: 'ss-t-1',
      },
      sess1,
      'agent-inst-pm',
    ),
    'owner',
    null,
    'inst-sub',
  );
}

/** 子 agent 终态回执（真实 routeTaskReply：settle + 落行 + 投递队列） */
async function replyIn(
  taskId: string,
  status: 'completed' | 'failed' | 'needs_input',
  body: string,
): Promise<void> {
  await svc.routeEvent(
    mkEvent(
      TASK_REPLY_EVENT_TYPE,
      { task_id: taskId, status, body, reply_to: 'inst-pm' },
      sess1,
      'agent-inst-sub',
    ),
    'owner',
    null,
    'inst-pm',
  );
}

/** wake 派发是异步落地的（占道循环 / executeTask 均 await）——等稳再断言 */
async function expectWakeCount(n: number): Promise<void> {
  await vi.waitFor(() => {
    expect(wakeCount()).toBe(n);
  });
}

function wakeCount(): number {
  return pm.executeTask.mock.calls
    .map((c) => c[0] as TaskConfig)
    .filter((t) => t.turnKind === 'wake' && t.executionSessionId === sess1).length;
}

/** 时序最后的链回执行行（system + taskId；测试断言用的窄形状） */
interface ReceiptRowView {
  streamSessionId: string | null;
  contextJson: string | null;
  body: string;
}

function latestReceiptRow(sessionId: string, taskId: string): ReceiptRowView {
  const row = getDb()
    .prepare(
      `SELECT stream_session_id AS streamSessionId, context_json AS contextJson, body
       FROM messages
       WHERE session_id = ? AND task_id = ? AND sender = 'system'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(sessionId, taskId) as ReceiptRowView | undefined;
  if (!row) throw new Error(`fixture：链回执行不存在（sess=${sessionId} task=${taskId}）`);
  return row;
}

/** 会话内某链的回执行条数（system + 回执标题前缀） */
function countReceiptRows(sessionId: string, taskId: string): number {
  return listMessagesBySession(sessionId).filter(
    (r) => r.taskId === taskId && r.sender === 'system' && r.body.startsWith('【dispatch 回执自动送达】'),
  ).length;
}

beforeEach(() => {
  mockSend.mockClear();
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
    },
  });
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
  const s1 = insertSession({ workspaceId: 'ws', title: 'cancelled-receipt' });
  addSessionMember(s1.id, 'inst-pm', true);
  addSessionMember(s1.id, 'inst-sub', false);
  sess1 = s1.id;
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
  __resetCycleStateForTest();
  // executeTask spy 从 runner 上取回（mkRunner 内部 vi.fn——保持同一引用计数）
  const pmRunner = mkRunner();
  pm = { runner: pmRunner, executeTask: (pmRunner as unknown as { executeTask: ReturnType<typeof vi.fn> }).executeTask };
  const subRunner = mkRunner();
  sub = { runner: subRunner, executeTask: (subRunner as unknown as { executeTask: ReturnType<typeof vi.fn> }).executeTask };
  runners.clear();
  runners.set('inst-pm', pm.runner);
  runners.set('inst-sub', sub.runner);
  svc = new RouterService({ runners, ensureRunner: vi.fn(async (): Promise<void> => undefined) });
});

afterEach(() => {
  setAgentStopHandler(null); // 用例内绑定必须在收尾解绑（模块级单例跨用例共享）
  svc.stop();
  __setElectronApisForTest(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
  __resetCycleStateForTest();
});

// ════════════════════════════════════════════════════════════════════════
// 任务书 Step 1：四种用户止损——落回执行（cancelled）+ 例外立即叫起
// ════════════════════════════════════════════════════════════════════════

describe('用户止损落回执行并立即投递（§6.5 / D14）', () => {
  it.each([
    ['在途任务面板停止单链', (r: RouterService) => r.cancelChain({ taskId: 't-1' })],
    ['停掉子 agent 运行', (r: RouterService) => r.settleChainsOnAgentStop('inst-sub', { by: 'user', cause: '用户停止' })],
    ['任务面板取消', (r: RouterService) => r.settleChainForTaskUserAction('t-1', 'cancelled')],
    ['任务面板暂停', (r: RouterService) => r.settleChainForTaskUserAction('t-1', 'paused')],
  ])('%s：落回执行并立即投递', async (_name, act) => {
    await dispatchOne();
    act(svc);
    const row = latestReceiptRow(sess1, 't-1');
    expect(JSON.parse(row.contextJson!).status).toBe('cancelled');
    expect(row.body).toMatch(/已被用户(停止|取消|暂停)/);
    // 标题无叠字：状态词不接「已」字，拼装处统一加（曾产生「已已」叠字）
    expect(row.body).not.toContain('已已');
    expect(row.body).toContain('不要重新派发');
    await expectWakeCount(1);
  });

  it.each([
    ['在途任务面板停止单链', (r: RouterService) => r.cancelChain({ taskId: 't-1' })],
    ['停掉子 agent 运行', (r: RouterService) => r.settleChainsOnAgentStop('inst-sub', { by: 'user', cause: '用户停止' })],
    ['任务面板取消', (r: RouterService) => r.settleChainForTaskUserAction('t-1', 'cancelled')],
    ['任务面板暂停', (r: RouterService) => r.settleChainForTaskUserAction('t-1', 'paused')],
  ])('%s：「不要重新派发」在落库行里恰好出现一次（AL-R19：尾注唯一载体，防正文重复）', async (_name, act) => {
    await dispatchOne();
    act(svc);
    const body = latestReceiptRow(sess1, 't-1').body;
    expect(body.split('不要重新派发')).toHaveLength(2); // 1 次出现 → 恰 2 段
  });

  it('主 agent 忙碌：止损注入当前回合（steer 带 cancelled 回执、正文含「不要重新派发」、零叫起）', async () => {
    // L10（Task 13）：忙碌开关 setActiveForSession 此前从未被使用——上方
    // it.each 只锁「主 agent 空闲 → 止损例外叫起」半边。本变体锁忙碌半边
    // （§6.4 判定表第 2 行：主 agent 在忙 → 注入当前回合）：PM 车道在位 +
    // hasActiveForSession 真值 → decideDelivery 走 inject，steer 载荷带
    // cancelled 回执与落库行全文（「不要重新派发」随 fullBody 下发），零新回合。
    registerLane(sess1, { taskId: null, streamSessionId: 'ss-pm-busy', assignmentId: 'inst-pm' });
    (pm.runner as unknown as { setActiveForSession: (busy: boolean) => void }).setActiveForSession(true);
    await dispatchOne();
    await svc.cancelChain({ taskId: 't-1' });

    // 注入通道：steer 恰一次，receipt 三键与正文（全文含尾注）对得上
    // （F44：恰 1 次与下方「零叫起」两条在本夹具不是判别点——忙时注入分支
    // 删掉后走叫起路径，占位循环对已登记车道 steer 成功即返回，同样零
    // executeTask；咬合靠上面的注入 kind / receipt 三键断言）
    const pmSteer = (pm.runner as unknown as { steer: ReturnType<typeof vi.fn> }).steer;
    expect(pmSteer).toHaveBeenCalledTimes(1);
    const [stream, body, , kind, , extra] = pmSteer.mock.calls[0] as [
      string,
      string,
      unknown,
      string,
      unknown,
      { receipt?: { taskId?: string; status?: string }; forceRoll?: boolean },
    ];
    expect(stream).toBe('ss-pm-busy');
    expect(kind).toBe('receipt');
    expect(extra.receipt).toMatchObject({ taskId: 't-1', status: 'cancelled' });
    expect(extra.forceRoll).toBe(true);
    expect(body).toContain('不要重新派发');
    // 零叫起：忙碌注入不派发新回合（20ms 沉降——异步派发完全落地后仍为零）。
    // F44：这两条在本夹具不是判别点（变异下走叫起路径、占位循环对已登记
    // 车道 steer 成功即返回，同样零 executeTask）——留作口径自证，咬合靠
    // 上方注入 kind / receipt 三键断言
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pm.executeTask).not.toHaveBeenCalled();
    expect(wakeCount()).toBe(0);
  });

  it('cancelChain：正文只留第一句（AL-R19 第 2 条），链 done+userStopped，账本投影不变', async () => {
    await dispatchOne();
    const res = svc.cancelChain({ taskId: 't-1' });
    expect(res).toEqual({ status: 'cancelled' }); // 返回形状不变
    expect(latestReceiptRow(sess1, 't-1').body).toContain('【系统回执】该子 agent 已被用户停止。');
    // 链终态：done + userStopped（旧 registry cancelled 终态退役——迟到回执幂等
    // 门同样关死：settle 的非 in_flight 门禁两种终态等效）
    expect(dispatchRegistry.get('t-1')?.status).toBe('done');
    expect(dispatchRegistry.get('t-1')?.userStopped).toBe(true);
    expect(dispatchRegistry.get('t-1')?.userStopKind).toBe('runtime-stopped');
    // D4 账本投影保持：tasks 行 cancelled（ledgerCancelDispatch 原样保留）
    expect(getTask('t-1')?.status).toBe('cancelled');
  });

  it.each([
    ['在途任务面板停止单链', (r: RouterService) => r.cancelChain({ taskId: 't-1' })],
    ['停掉子 agent 运行', (r: RouterService) => r.settleChainsOnAgentStop('inst-sub', { by: 'user', cause: '用户停止' })],
    ['任务面板取消', (r: RouterService) => r.settleChainForTaskUserAction('t-1', 'cancelled')],
    ['任务面板暂停', (r: RouterService) => r.settleChainForTaskUserAction('t-1', 'paused')],
  ])('%s 止损后迟到的真实回执：幂等忽略——不新增回执行、不二次叫起', async (_name, act) => {
    await dispatchOne();
    act(svc);
    await expectWakeCount(1);
    // 20ms 沉降：叫起的异步派发（占道循环 / executeTask）完全落地后迟到回执
    // 才入场——此后若再叫起必是迟到回执所致，幂等断言才有效
    await new Promise((resolve) => setTimeout(resolve, 20));
    const rowsBefore = countReceiptRows(sess1, 't-1');
    // 子 agent 迟到的 completed 回执（真实 routeTaskReply 入口——注册表幂等门：
    // 非 in_flight 一律忽略，迟到回执不得对已止损的链补行或再叫起）
    await replyIn('t-1', 'completed', '迟到的结果');
    expect(countReceiptRows(sess1, 't-1')).toBe(rowsBefore);
    await expectWakeCount(1);
  });
});

// ════════════════════════════════════════════════════════════════════════
// abort / 会话级取消族（registry.cancel——cancelled 恒不投递语义保持）
// ════════════════════════════════════════════════════════════════════════

describe('registry.cancel 族（abort_dispatch / cancelBySession）：cancelled 恒不落行不投递', () => {
  it('链已 abort 取消：迟到的 failed (中断) 回执幂等忽略——零落行、零投递', async () => {
    await dispatchOne();
    // abort_dispatch 的注册表侧动作（routeAbortDispatch 消费同入口）：status='cancelled'，
    // 不带 userStopped——cancelled 恒不投递的既有语义（stopAll / endCascade 同族）
    dispatchRegistry.cancel('t-1');

    // 子 agent 被中止后自发的 failed (中断) 迟到回执（runtime-entry 中止路径产物）
    await replyIn('t-1', 'failed', '(中断)');

    // 链终态保持 cancelled；无止损回执行（cancel 族不落行不投递——与单链止损
    // settleUserStop 族的区别正是本文件的被测面）
    expect(dispatchRegistry.get('t-1')?.status).toBe('cancelled');
    expect(countReceiptRows(sess1, 't-1')).toBe(0);
    await expectWakeCount(0);
  });

  it('正常终结的链：回执行含原文与工具数透传，完成类走普通投递', async () => {
    await dispatchOne();
    await replyIn('t-1', 'completed', '结果正文');
    expect(dispatchRegistry.get('t-1')?.status).toBe('done');
    expect(dispatchRegistry.get('t-1')?.userStopped).toBeFalsy();
    expect(countReceiptRows(sess1, 't-1')).toBe(1);
    expect(latestReceiptRow(sess1, 't-1').body).toContain('结果正文');
    // 遥测不丢：完成类正文带真实工具调用数（此处 routeEvent 未带 tool_calls_used → 诚实 0）
    expect(latestReceiptRow(sess1, 't-1').body).toContain('工具调用 0 次');
    await expectWakeCount(1);
  });
});

// ════════════════════════════════════════════════════════════════════════
// 生产接线形态：stopAgentRuntime → notifyAgentStopped → settleChainsOnAgentStop
//（bootstrap 把 RouterService 方法绑到模块级停止处理器——真实入口全链）
// ════════════════════════════════════════════════════════════════════════

describe('stopAgentRuntime 真实入口联动', () => {
  it('停止子 agent 运行 → 链落回执行 + 例外叫起（W4 事故回归：绝不报心跳超时）', async () => {
    await dispatchOne();
    setAgentStopHandler((instanceId, trigger) => svc.settleChainsOnAgentStop(instanceId, trigger));

    await stopAgentRuntime({ kind: 'member', instanceId: 'inst-sub' }, { by: 'user', cause: '用户停止' });

    const row = latestReceiptRow(sess1, 't-1');
    expect(JSON.parse(row.contextJson!).status).toBe('cancelled');
    // W4 反面断言：用户停止是独立事实，绝不出现超时误判文案
    expect(row.body).toContain('用户已主动停止子 agent 运行');
    expect(row.body).not.toContain('心跳超时');
    expect(row.body).toContain('不要重新派发');
    await expectWakeCount(1);
    // 同一回执只走一条通道（AL-R15 后半）：直推通道退役——notifyTaskReply 零调用
    const notify = (
      pm.runner as unknown as { notifyTaskReply: ReturnType<typeof vi.fn> }
    ).notifyTaskReply;
    expect(notify).not.toHaveBeenCalled();
  });
});

// ════════════════════════════════════════════════════════════════════════
// AL-R21 止损触发源透传：stopAgentRuntime 不只由用户「停止」触发，插件重载 /
// 能力变更 / 空闲换芯等系统动作同样走到 settleChainsOnAgentStop（router-bootstrap
// 钩子）——系统触发的回执必须如实写「被系统重启（原因）」并标「已被系统中止」，
// 而非错误归因为「用户已主动停止」
// ════════════════════════════════════════════════════════════════════════

describe('系统触发的止损回执（AL-R21 触发源透传）', () => {
  it('settleChainsOnAgentStop(system)：正文写「已被系统重启（插件重载）」，标题「已被系统中止」无叠字，照常投递', async () => {
    await dispatchOne();
    svc.settleChainsOnAgentStop('inst-sub', { by: 'system', cause: '插件重载' });
    const row = latestReceiptRow(sess1, 't-1');
    // 结构化状态仍是 cancelled（与用户止损同族——context_json 口径不变）
    expect(JSON.parse(row.contextJson!).status).toBe('cancelled');
    // 正文如实归因：系统重启 + 括注原因，绝不写「用户已主动停止」
    expect(row.body).toContain('子 agent 运行时已被系统重启（插件重载）');
    expect(row.body).not.toContain('用户已主动停止');
    // 标题「已被系统中止」且无叠字（状态词不接「已」字，拼装处统一加）
    expect(row.body).toContain('已被系统中止');
    expect(row.body).not.toContain('已已');
    // 尾注沿用：不重派 + 等用户指示（系统重启后保守等待示意）
    expect(row.body).toContain('不要重新派发这条链，等用户指示后再处理。');
    // 照常投递：例外立即叫起一次
    await expectWakeCount(1);
  });

  it('stopAgentRuntime 透传 trigger（真实入口全链）：系统触发原因沿钩子到达回执正文', async () => {
    await dispatchOne();
    setAgentStopHandler((instanceId, trigger) => svc.settleChainsOnAgentStop(instanceId, trigger));

    await stopAgentRuntime({ kind: 'member', instanceId: 'inst-sub' }, { by: 'system', cause: '成员能力变更' });

    const row = latestReceiptRow(sess1, 't-1');
    // 钩子确实把 trigger 透传到位（正文出现括注的 cause）
    expect(row.body).toContain('已被系统重启（成员能力变更）');
    expect(row.body).toContain('已被系统中止');
    expect(row.body).not.toContain('用户已主动停止');
    await expectWakeCount(1);
  });

  it('user 触发的正文一字不改（W4 原文——既有逐字断言保持绿）', async () => {
    await dispatchOne();
    svc.settleChainsOnAgentStop('inst-sub', { by: 'user', cause: '用户停止' });
    const row = latestReceiptRow(sess1, 't-1');
    expect(row.body).toContain('用户已主动停止子 agent 运行');
    expect(row.body).toContain('已被用户停止');
    expect(row.body).not.toContain('已被系统重启');
    expect(row.body).not.toContain('已被系统中止');
    await expectWakeCount(1);
  });
});
