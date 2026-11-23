// electron/tests/agent/cycle-summary.test.ts
//
// 对话周期模型 C2 Task 4：汇总卡（数据层）+ 问题包锚点引用 回归锁
//（spec §6 汇总卡生成 / §8.4 问题包 + T3 评审两加固）。六向覆盖：
//   ① 正常闭合 → normal 卡（verdicts 与 lifecycle accept 记录一致）
//   ② endCycle('user') → user_ended 变体 + 未决链 escalated
//   ③ 硬超时 → timeout 变体（fake 时钟走真看门狗）
//   ④ 问题包卡带锚点引用（request_human 周期语境——payload.cycleRef +
//      contextNote 前缀「周期 #N 收尾」；非周期会话零变化）
//   ⑤ 幂等（闭合后二次产卡 no-op；endCycle 二次调用 no_open_cycle）
//   ⑥ T3 评审两加固：非 leader 守卫查询被拒（warn+不响应，周期保持 open）+
//      守卫响应周期号错位 → 丢弃迟到响应（不 resolve 当前等待者，超时兜底放行）
//   ⑦ T5 minor 三清理：insertCycleSummary 落库失败返回 {status:'failed'} 诚实
//      语义（SELECT 挪 try 后整函数 fail-soft）+ getCycleSummary verdicts
//      outcome 枚举校验（损坏载荷防御）
//   ⑧ 汇总卡实时推送（验收 P0 回归锁——cycle-state 锚点行同款断链补齐）：
//      产卡即推送全行（载荷含 verdicts JSON）；幂等 exists no-op 零推送；
//      推送抛错不外溢（fire-safe）
//
// 夹具保真度（momo-test-rules）：真实 SQLite + 真实 repo + 真实 RouterService /
// 内部事件桥 / routeDispatch / routeTaskReply / routeCycleGuardQuery / endCycle；
// mock 只落在进程边界（process.send / llm-provider / electron BrowserWindow）与
// PM runner（结构 mock——cycle-closing-guard.test.ts 同款）。
//
// 备查（协议裁定，报告在案）：问题包卡的锚点引用落 payloadJson.cycleRef 而
// 非 human_requests.task_id——task_id 有 tasks(id) 外键（ON DELETE CASCADE，
// FK 恒开），锚点行是 messages 行非任务行，task_id 放锚点 id 必然违约
//（ELECTRON_RUN_AS_NODE + better-sqlite3 实证 FOREIGN KEY constraint failed）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（cycle-closing-guard.test.ts 同款）
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// ⑧ 推送 spy：pushSessionMessage 换记录用 mock（进程边界——cycle-state.test.ts
// 同款），其余导出保持真实实现；此前经 mock electron 已是静默 no-op，行为等价
const { pushSessionMessageMock } = vi.hoisted(() => ({
  pushSessionMessageMock: vi.fn<(msg: unknown) => void>(),
}));
vi.mock('../../src/main/agent/stream-relay', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  pushSessionMessage: pushSessionMessageMock,
}));

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { insertMessage, type MessageRow } from '../../src/main/storage/messages/repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import { acceptTask } from '../../src/main/task/lifecycle-runs';
import {
  RouterService,
  __resetCycleInjectForTest,
} from '../../src/main/agent/router-service';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import { setBridgeRouter, handleChildMessage } from '../../src/main/agent/internal-event-bridge';
import {
  isChainEscalated,
  listCycleEscalations,
  __resetCycleGuardForTest,
} from '../../src/main/agent/cycle-guard';
import { hasOpenCycle, insertCycleAnchor } from '../../src/main/agent/cycle-state';
import {
  insertCycleSummary,
  getCycleSummary,
  type CycleVerdict,
} from '../../src/main/agent/cycle-summary';
import {
  __resetCycleStateForTest,
  waitForCycleGuardDecision,
  handleCycleGuardResponseIpc,
  GUARD_QUERY_TIMEOUT_MS,
} from '../../src/main/agent/dispatch-wait';
import { __resetCycleTimersForTest } from '../../src/main/agent/cycle-lifecycle';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import { requestHumanFromAgent } from '../../src/main/agent/tools/task-tools';
import { __clearLaneForTest } from '../../src/main/agent/session-lane';
import { emitChildIpcMessage } from './child-ipc-sim';

// === 夹具（cycle-closing-guard.test.ts 同款骨架） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-summary-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const sentEvents: InternalEventMsg[] = [];
const originalSend = process.send;
let sessChatId = '';
/** 无周期的第二会话（④ 非周期回归对照） */
let sessBareId = '';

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

/** PM 结构 mock runner：下行 IPC 按 AgentRunner 线协议直投本进程监听面 */
function mkPmRunner(): { runner: AgentRunner; guardRespond: ReturnType<typeof vi.fn> } {
  const guardRespond = vi.fn();
  const runner = {
    executeTask: vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
      streamSessionId: t.streamSessionId,
    })),
    steer: vi.fn((): boolean => false),
    hasActiveForSession: vi.fn((): boolean => true),
    notifyTaskReply: vi.fn(async (reply: { taskId: string; status: string; body: string }): Promise<void> => {
      emitChildIpcMessage({ type: 'task-reply', reply: { ...reply, toolCallsUsed: 0 } });
    }),
    notifyCycleContext: vi.fn((sessionId: string, cycleNo: number, taskIds?: string[]) => {
      emitChildIpcMessage({ type: 'cycle-context', sessionId, cycleNo, ...(taskIds !== undefined ? { taskIds } : {}) });
    }),
    notifyCycleClosed: vi.fn((sessionId: string, cycleNo: number) => {
      emitChildIpcMessage({ type: 'cycle-closed', sessionId, cycleNo });
    }),
    notifyCycleGuardResponse: guardRespond.mockImplementation(
      (sessionId: string, cycleNo: number, decision: string, instruction?: string) => {
        emitChildIpcMessage({
          type: 'cycle-guard-response',
          sessionId,
          cycleNo,
          decision,
          ...(instruction !== undefined ? { instruction } : {}),
        });
      },
    ),
  } as unknown as AgentRunner;
  return { runner, guardRespond };
}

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

/** fake 时钟下的确定性收敛：小步推进直至谓词成立 */
async function settleUntil(pred: () => boolean, what: string, maxMs = 4_000): Promise<void> {
  for (let elapsed = 0; elapsed < maxMs; elapsed += 20) {
    if (pred()) return;
    await vi.advanceTimersByTimeAsync(20);
  }
  if (!pred()) throw new Error(`settleUntil 超时：${what}`);
}

/** 经真实内部事件桥种一条链（routeDispatch：注册 + 落锚点 + 武装硬超时看门狗） */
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

/** 经真实内部事件桥回执一条链（routeTaskReply：registry settle + 账本两段式投影） */
function replyChain(taskId: string, status: string, body: string): void {
  handleChildMessage({
    type: INTERNAL_EVENT_MSG,
    eventType: 'io.momo-studio.task_reply',
    sessionId: sessChatId,
    sender: 'agent-inst-sub1',
    content: { task_id: taskId, status, body, reply_to: 'inst-pm' },
  });
}

/** 经真实内部事件桥发守卫查询（sender 可指定——⑥ 非 leader 用例换 sub 身份） */
function guardQuery(taskIds: string[], sender = 'agent-inst-pm'): void {
  handleChildMessage({
    type: INTERNAL_EVENT_MSG,
    eventType: 'io.momo-studio.cycle-guard-query',
    sessionId: sessChatId,
    sender,
    content: { session_id: sessChatId, cycle_no: 1, task_ids: taskIds },
  });
}

/** 汇总卡行数（幂等断言源） */
function cycleSummaryRowCount(): number {
  return (
    getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM messages
         WHERE session_id = ? AND sender = 'system' AND event_type = 'cycle_summary'`,
      )
      .get(sessChatId) as { n: number }
  ).n;
}

/** 锚点行 rowid（与 hasOpenCycle.anchorRowId 同源——汇总卡 questionBundleRef 对账键） */
function anchorRowIdOf(sessionId: string, cycleNo: number): number {
  const row = getDb()
    .prepare(
      `SELECT rowid AS rid FROM messages
       WHERE session_id = ? AND sender = 'system' AND event_type = 'cycle_anchor'
         AND json_extract(body, '$.cycleNo') = ? LIMIT 1`,
    )
    .get(sessionId, cycleNo) as { rid: number } | undefined;
  if (!row) throw new Error(`锚点行不存在：session=${sessionId} cycleNo=${cycleNo}`);
  return row.rid;
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-sub1']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'cycle-summary' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub1', false);
  sessChatId = sess.id;
  const bare = insertSession({ workspaceId: 'ws', title: 'bare' });
  addSessionMember(bare.id, 'inst-pm', true);
  sessBareId = bare.id;

  __resetDispatchRegistryForTest();
  __resetCycleStateForTest();
  __resetCycleGuardForTest();
  __resetCycleInjectForTest();
  __resetCycleTimersForTest();
  __clearLaneForTest();
  sentEvents.length = 0;
  vi.useFakeTimers();

  // process.send 桩（cycle-closing-guard 同款）：内部事件进真实桥
  process.env.MOMO_RUNTIME_CHILD = '1';
  process.send = ((msg: unknown, callback?: (err: Error | null) => void): boolean => {
    const m = msg as InternalEventMsg;
    if (m?.type === INTERNAL_EVENT_MSG) {
      sentEvents.push(m);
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
  __resetCycleInjectForTest();
  __resetCycleTimersForTest();
  __clearLaneForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ══════════════════════════════════════════════════════════════════════════
// ①②③⑤ 汇总卡三变体 + 幂等（RouterService 级真实闭合路径）
// ══════════════════════════════════════════════════════════════════════════

describe('①②③⑤ 汇总卡（数据层）', () => {
  it('① 正常闭合 → normal 卡：verdicts 与 lifecycle accept 记录一致', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-n-a', 'ss-n-a');
    seedChain('T-n-b', 'ss-n-b');
    await settleUntil(() => dispatchRegistry.get('T-n-a')?.status === 'in_flight', '链注册');
    // 两链都 settle completed → 账本两段式第一段 submitted；队长逐链 accept
    replyChain('T-n-a', 'completed', '回执:A');
    replyChain('T-n-b', 'completed', '回执:B');
    await settleUntil(() => getTask('T-n-a')?.status === 'submitted', 'A submitted');
    await settleUntil(() => getTask('T-n-b')?.status === 'submitted', 'B submitted');
    await acceptTask('T-n-a');
    await acceptTask('T-n-b');
    expect(getTask('T-n-a')?.status).toBe('completed');
    expect(getTask('T-n-b')?.status).toBe('completed');

    // 守卫查询：全部已表态 → natural 闭合 + 产卡
    guardQuery(['T-n-a', 'T-n-b']);
    await settleUntil(() => pm.guardRespond.mock.calls.length >= 1, '裁决到达');
    expect((pm.guardRespond.mock.calls[0] as unknown[])[2]).toBe('allow');
    expect(hasOpenCycle(sessChatId).open).toBe(false);

    // normal 卡：verdicts 与 accept 记录一致（taskId + outcome 逐链对账）
    const summary = getCycleSummary(sessChatId, 1);
    expect(summary).not.toBeNull();
    expect(summary!.variant).toBe('normal');
    expect(summary!.cycleNo).toBe(1);
    expect(summary!.verdicts).toEqual([
      { taskId: 'T-n-a', outcome: 'accepted', note: expect.any(String) },
      { taskId: 'T-n-b', outcome: 'accepted', note: expect.any(String) },
    ]);
    expect(typeof summary!.conclusion).toBe('string');
    expect(summary!.conclusion.length).toBeGreaterThan(0);
    // 全部 accepted → 无升级 → 不带问题包引用
    expect(summary!.questionBundleRef).toBeUndefined();
    expect(cycleSummaryRowCount()).toBe(1);
  });

  it('② endCycle(user) → user_ended 变体 + 未决链 escalated（在途链与已提交未验收链都收口升级）', async () => {
    const pm = mkPmRunner();
    const svc = mkSvc(pm);
    seedChain('T-u-fly', 'ss-u-fly');
    seedChain('T-u-sub', 'ss-u-sub');
    await settleUntil(() => dispatchRegistry.get('T-u-fly')?.status === 'in_flight', '链注册');
    replyChain('T-u-sub', 'completed', '回执:sub');
    await settleUntil(() => getTask('T-u-sub')?.status === 'submitted', 'submitted');

    const out = svc.endCycle(sessChatId, 'user');
    expect(out.status).toBe('closed');

    // 未决链（在途 + submitted 未验收）全部登记问题包 → 周期视角合法终态
    expect(isChainEscalated('T-u-fly')).toBe(true);
    expect(isChainEscalated('T-u-sub')).toBe(true);
    expect(listCycleEscalations(sessChatId, 1)).toHaveLength(2);

    const summary = getCycleSummary(sessChatId, 1);
    expect(summary).not.toBeNull();
    expect(summary!.variant).toBe('user_ended');
    const byTask = new Map(summary!.verdicts.map((v) => [v.taskId, v.outcome]));
    expect(byTask.get('T-u-fly')).toBe('escalated');
    expect(byTask.get('T-u-sub')).toBe('escalated');
    // 有升级链 → 问题包引用 = 锚点行 rowid（与问题卡 payload.cycleRef 同键）
    expect(hasOpenCycle(sessChatId).open).toBe(false);
    expect(typeof summary!.questionBundleRef).toBe('number');
    expect(anchorRowIdOf(sessChatId, 1)).toBe(summary!.questionBundleRef);
  });

  it('③ 硬超时 → timeout 变体（fake 时钟走真看门狗：routeDispatch 武装 → 到点 endCycle(timeout)）', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-t-fly', 'ss-t-fly');
    await settleUntil(() => dispatchRegistry.get('T-t-fly')?.status === 'in_flight', '链注册');
    expect(hasOpenCycle(sessChatId).open).toBe(true);

    // 默认 60min 硬超时：fake 时钟推进到点（留 +1s 裕量）
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1_000);
    await settleUntil(() => hasOpenCycle(sessChatId).open === false, '看门狗闭合周期');

    const summary = getCycleSummary(sessChatId, 1);
    expect(summary).not.toBeNull();
    expect(summary!.variant).toBe('timeout');
    expect(summary!.verdicts).toEqual([
      { taskId: 'T-t-fly', outcome: 'escalated', note: expect.any(String) },
    ]);
    // 在途链被 abort 收口（cancelled）
    expect(dispatchRegistry.get('T-t-fly')?.status).toBe('cancelled');
  });

  it('⑤ 幂等：闭合后二次产卡 no-op（行数不增）；endCycle 二次调用 no_open_cycle', async () => {
    const pm = mkPmRunner();
    const svc = mkSvc(pm);
    seedChain('T-idem', 'ss-idem');
    await settleUntil(() => dispatchRegistry.get('T-idem')?.status === 'in_flight', '链注册');
    expect(svc.endCycle(sessChatId, 'user').status).toBe('closed');
    expect(cycleSummaryRowCount()).toBe(1);

    // 同周期二次直接产卡 → exists no-op
    const second = insertCycleSummary(sessChatId, 1, [], 'normal');
    expect(second.status).toBe('exists');
    expect(cycleSummaryRowCount()).toBe(1);

    // endCycle 幂等门（既有语义）——不再产卡不再登记
    const third = svc.endCycle(sessChatId, 'user');
    expect(third.status).toBe('no_open_cycle');
    expect(cycleSummaryRowCount()).toBe(1);
    // 首卡的 verdicts 不被二次调用清写
    expect(getCycleSummary(sessChatId, 1)!.verdicts).toHaveLength(1);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ④ 问题包锚点引用（request_human 周期语境）
// ══════════════════════════════════════════════════════════════════════════

describe('④ 问题包卡带锚点引用', () => {
  it('周期内 leader 调用（无显式 relatedTaskId、会话无活动任务）→ task_id null + payload.cycleRef 指锚点 + contextNote 前缀', () => {
    // 直接落锚点（无链——leader 会话无活动任务，task_id 保持 null）
    const cycleNo = insertCycleAnchor(sessChatId, []);
    expect(cycleNo).toBe(1);
    const anchorRowId = anchorRowIdOf(sessChatId, 1);

    const row = requestHumanFromAgent({
      sessionId: sessChatId,
      kind: 'question',
      title: '两个方案选哪个',
      prompt: 'A 还是 B？',
      contextNote: '链 X 的实现取舍',
    });

    expect(row.taskId).toBeNull();
    const payload = JSON.parse(row.payloadJson ?? '{}') as {
      cycleRef?: { cycleNo: number; anchorRowId: number };
      contextNote?: string;
    };
    expect(payload.cycleRef).toEqual({ cycleNo: 1, anchorRowId });
    expect(payload.contextNote).toBe('周期 #1 收尾：链 X 的实现取舍');
  });

  it('周期内无 contextNote → 前缀独占为注；带 relatedTaskId 的代问卡同样带锚点引用', async () => {
    mkSvc(mkPmRunner());
    seedChain('T-q-chain', 'ss-q-chain');
    await settleUntil(() => hasOpenCycle(sessChatId).open, '锚点落库');
    const anchorRowId = anchorRowIdOf(sessChatId, 1);

    // 无 contextNote：前缀独占
    const bare = requestHumanFromAgent({
      sessionId: sessChatId,
      kind: 'question',
      title: '需要拍板',
      prompt: 'p',
    });
    const barePayload = JSON.parse(bare.payloadJson ?? '{}') as {
      cycleRef?: { cycleNo: number; anchorRowId: number };
      contextNote?: string;
    };
    expect(barePayload.cycleRef).toEqual({ cycleNo: 1, anchorRowId });
    expect(barePayload.contextNote).toBe('周期 #1 收尾');

    // 显式 relatedTaskId（P2 代问链任务）：锚点引用同样在场（聚合键与任务绑定正交）
    const chained = requestHumanFromAgent({
      sessionId: sessChatId,
      kind: 'question',
      title: '代问链取舍',
      prompt: 'p',
      relatedTaskId: 'T-q-chain',
    });
    expect(chained.taskId).toBe('T-q-chain');
    const chainedPayload = JSON.parse(chained.payloadJson ?? '{}') as {
      cycleRef?: { cycleNo: number; anchorRowId: number };
    };
    expect(chainedPayload.cycleRef).toEqual({ cycleNo: 1, anchorRowId });
  });

  it('非周期会话调用 → 零变化（无 cycleRef，contextNote 原样）', () => {
    const row = requestHumanFromAgent({
      sessionId: sessBareId,
      kind: 'question',
      title: '普通提问',
      prompt: 'p',
      contextNote: '备注',
    });
    expect(row.taskId).toBeNull();
    const payload = JSON.parse(row.payloadJson ?? '{}') as Record<string, unknown>;
    expect(payload['cycleRef']).toBeUndefined();
    expect(payload['contextNote']).toBe('备注');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ⑥ T3 评审两加固回归
// ══════════════════════════════════════════════════════════════════════════

describe('⑥ 两加固回归', () => {
  it('⑥a 非 leader 查询被拒：warn + 不响应（零 notifyCycleGuardResponse），周期保持 open', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-nl', 'ss-nl');
    await settleUntil(() => dispatchRegistry.get('T-nl')?.status === 'in_flight', '链注册');

    // 成员（非 leader）以自身身份发守卫查询——sender 反查通过但非会话 leader
    guardQuery(['T-nl'], 'agent-inst-sub1');
    await vi.advanceTimersByTimeAsync(50);

    // 不响应：守卫裁决面零调用；周期保持 open；未产卡
    expect(pm.guardRespond).not.toHaveBeenCalled();
    expect(hasOpenCycle(sessChatId).open).toBe(true);
    expect(cycleSummaryRowCount()).toBe(0);

    // 对照：leader 身份同查询 → 正常裁决（intercept，链未决）
    guardQuery(['T-nl']);
    await settleUntil(() => pm.guardRespond.mock.calls.length >= 1, 'leader 裁决到达');
    expect((pm.guardRespond.mock.calls[0] as unknown[])[2]).toBe('intercept');
  });

  it('⑥b 守卫响应周期号错位 → 丢弃迟到响应：不 resolve 当前等待者，5s 超时兜底放行', async () => {
    // 不挂 RouterService（桥上无路由——查询事件被安全丢弃），单锁子进程等待面
    const config = {
      agentAssignmentId: 'inst-pm',
      agentUserId: 'agent-inst-pm',
      systemPrompt: 'x',
      modelName: 'm',
      llmApiKey: 'k',
      workspaceDir: '/tmp',
      workspaceId: 'ws',
      role: 'main',
      isLeader: true,
      subAgents: [],
      skills: [],
      mcpNames: [],
      allowedTools: [],
      deniedTools: [],
      devMode: false,
      maxToolCalls: -1,
      contextWindow: 0,
      outputTokens: 0,
    } as RuntimeConfig;

    let resolved: { decision: string; degraded?: boolean } | undefined;
    const wait = waitForCycleGuardDecision(sessChatId, { cycleNo: 2, taskIds: [] }, config);
    void wait.then((d) => {
      resolved = { decision: d.decision, ...(d.degraded ? { degraded: d.degraded } : {}) };
    });
    await vi.advanceTimersByTimeAsync(20);

    // 迟到的旧周期（cycleNo=1）intercept 响应——必须被丢弃：等待者仍挂起
    handleCycleGuardResponseIpc({
      type: 'cycle-guard-response',
      sessionId: sessChatId,
      cycleNo: 1,
      decision: 'intercept',
      instruction: '旧周期迟到指令',
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(resolved).toBeUndefined();

    // 匹配周期号（cycleNo=2）的响应正常 resolve（不因加固误伤）
    handleCycleGuardResponseIpc({
      type: 'cycle-guard-response',
      sessionId: sessChatId,
      cycleNo: 2,
      decision: 'intercept',
      instruction: '当前周期指令',
    });
    await settleUntil(() => resolved !== undefined, '匹配响应 resolve');
    expect(resolved).toEqual({ decision: 'intercept' });

    // 再造一个等待者：只有错位响应到达 → 5s 超时 fail-open 放行
    let timedOut: { decision: string; degraded?: boolean } | undefined;
    const wait2 = waitForCycleGuardDecision(sessChatId, { cycleNo: 3, taskIds: [] }, config);
    void wait2.then((d) => {
      timedOut = { decision: d.decision, ...(d.degraded ? { degraded: d.degraded } : {}) };
    });
    await vi.advanceTimersByTimeAsync(20);
    handleCycleGuardResponseIpc({
      type: 'cycle-guard-response',
      sessionId: sessChatId,
      cycleNo: 2,
      decision: 'intercept',
    });
    await vi.advanceTimersByTimeAsync(GUARD_QUERY_TIMEOUT_MS + 100);
    expect(timedOut).toEqual({ decision: 'allow', degraded: true });
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ⑦ T5 minor 三清理（错误路径专项——momo-test-rules 铁律 3）
// ══════════════════════════════════════════════════════════════════════════

describe('⑦ T5 minor 三清理', () => {
  it('⑦a insertCycleSummary 落库失败 → {status:"failed"} 诚实返回不抛（SELECT 挪 try 后整函数 fail-soft）', () => {
    // messages 表被 drop = 真实 DB 层故障（幂等 SELECT 与 INSERT 均不可达）——
    // 清理前实现里 SELECT 在 try 外会直接抛穿调用方（endCycle 各步 fail-soft
    // 纪律被击穿），且失败仍谎报 inserted
    getDb().exec('DROP TABLE messages');
    const out = insertCycleSummary(sessChatId, 1, [], 'normal');
    expect(out).toEqual({ status: 'failed' });
  });

  it('⑦b getCycleSummary verdicts 损坏（枚举外 outcome / taskId 非串 / note 缺失）→ 整卡 null；合法三枚举完整解析', () => {
    const put = (cycleNo: number, verdicts: unknown): void => {
      insertMessage({
        sessionId: sessChatId,
        sender: 'system',
        eventType: 'cycle_summary',
        body: JSON.stringify({ cycleNo, variant: 'normal', verdicts, conclusion: 'c' }),
      });
    };
    // 三种损坏形态（不同 cycleNo 隔离）：整卡判废——不做条目过滤（过滤会从
    // 残缺数据捏造「看似合法」的卡，宁降级不造假）
    put(1, [{ taskId: 'T-1', outcome: 'meh', note: 'n' }]);
    expect(getCycleSummary(sessChatId, 1)).toBeNull();
    put(2, [{ taskId: 42, outcome: 'accepted', note: 'n' }]);
    expect(getCycleSummary(sessChatId, 2)).toBeNull();
    put(3, [{ taskId: 'T-3', outcome: 'accepted' }]);
    expect(getCycleSummary(sessChatId, 3)).toBeNull();

    // 对照：三枚举合法载荷完整解析（字段原样）
    put(4, [
      { taskId: 'T-a', outcome: 'accepted', note: '验收通过' },
      { taskId: 'T-r', outcome: 'rejected', note: '任务已取消' },
      { taskId: 'T-e', outcome: 'escalated', note: '升级人工' },
    ]);
    const ok = getCycleSummary(sessChatId, 4);
    expect(ok).not.toBeNull();
    expect(ok!.verdicts.map((v) => v.outcome)).toEqual(['accepted', 'rejected', 'escalated']);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ⑧ 汇总卡实时推送（验收 P0 回归锁——cycle-state 锚点行同款断链补齐）
// ══════════════════════════════════════════════════════════════════════════

describe('⑧ 汇总卡实时推送（验收 P0 回归锁）', () => {
  beforeEach(() => {
    pushSessionMessageMock.mockReset();
  });

  it('⑧a insertCycleSummary 产卡即推送全行：sender/event_type 正确，body JSON 含 verdicts', () => {
    const verdicts: CycleVerdict[] = [
      { taskId: 'T-p-a', outcome: 'accepted', note: '验收通过' },
      { taskId: 'T-p-e', outcome: 'escalated', note: '升级人工' },
    ];
    const out = insertCycleSummary(sessChatId, 1, verdicts, 'normal');
    expect(out).toEqual({ status: 'inserted' });
    expect(pushSessionMessageMock).toHaveBeenCalledTimes(1);
    const pushed = pushSessionMessageMock.mock.calls[0]![0] as MessageRow;
    expect(pushed.id).toBeTruthy();
    expect(pushed.sessionId).toBe(sessChatId);
    expect(pushed.sender).toBe('system');
    expect(pushed.eventType).toBe('cycle_summary');
    const body = JSON.parse(pushed.body) as {
      cycleNo: number;
      variant: string;
      verdicts: CycleVerdict[];
      conclusion: string;
    };
    expect(body.cycleNo).toBe(1);
    expect(body.variant).toBe('normal');
    expect(body.verdicts).toEqual(verdicts);
    expect(typeof body.conclusion).toBe('string');
    expect(body.conclusion.length).toBeGreaterThan(0);
  });

  it('⑧b 幂等 exists no-op 零推送（首卡推 1 次，同周期二次产卡不推）', () => {
    insertCycleSummary(sessChatId, 1, [], 'normal');
    expect(pushSessionMessageMock).toHaveBeenCalledTimes(1);
    pushSessionMessageMock.mockReset();

    const second = insertCycleSummary(sessChatId, 1, [], 'normal');
    expect(second.status).toBe('exists');
    expect(pushSessionMessageMock).not.toHaveBeenCalled();
    // 首卡 verdicts 不被二次调用清写
    expect(getCycleSummary(sessChatId, 1)!.verdicts).toHaveLength(0);
  });

  it('⑧c 推送抛错不外溢（fire-safe）：不抛，落库与 inserted 语义照常', () => {
    pushSessionMessageMock.mockImplementation(() => {
      throw new Error('webContents 推送失败');
    });
    expect(() => insertCycleSummary(sessChatId, 1, [], 'normal')).not.toThrow();
    expect(getCycleSummary(sessChatId, 1)).not.toBeNull();
  });
});
