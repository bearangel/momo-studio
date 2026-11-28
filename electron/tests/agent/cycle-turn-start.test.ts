// electron/tests/agent/cycle-turn-start.test.ts
//
// P1 Task 8（设计 2026-11-24 §6.7）：新回合周期语境与回执重放回归锁。
// 场景：上一回合异常结束、周期未闭合时，续作新回合的 task-config 携带
// { cycleNo, taskIds, receipts }——队长 runtime 启动（首次 LLM 请求前）应用
// 周期语境并把非在途链的回执灌入缓存（wait_chains 命中即返，已出结果的链
// 绝不空等）。七向：
//   ① buildCycleTurnContext：无周期 → undefined；有周期 → 周期号 + 链集 +
//      非在途链回执（纯 in_flight 跳过；done / needs_input / 已消费的都重放）
//   ② cancelled 链如实重放 cancelled；链不在 registry（容量驱逐 / 重启丢失）
//      不进链集、不伪造回执（R17），新回合 wait_chains 对其立即 note 拒绝
//   ③ RouterService.dispatchChatTask：周期未闭合 → 新回合 TaskConfig 带周期
//      语境（mock runner 捕获）；无周期 → 字段缺席（旧形态零变化）
//   ④ AgentRunner child.send：task-config IPC 载荷透传 cycleCtx（跨进程契约
//      锁——boundary-rules 生产者/消费者同一提交）；旧 TaskConfig 无该字段
//      → 载荷不带（向后兼容）
//   ⑤ cacheReplayReceipts：写入缓存 / 不发 ack / 超限驱逐与 cacheChainReceipt
//      同一不变量；空数组 no-op
//   ⑥ applyCycleCtxFromTaskConfig：应用周期语境 + 缓存回执；缺字段 no-op 不抛
//   ⑦ runTaskChatLoop 接线锁：首次 LLM 请求前周期语境与回执缓存已就位
//      （chatStream mock 内快照——应用点晚于首次请求则红）；无 cycleCtx 的
//      旧 task-config → 首次请求时无周期语境（no-op 不破坏既有行为）
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 cycle-state（锚点行）
// / 真实 dispatchRegistry / 真实 RouterService.routeUserChat / 真实
// runTaskChatLoop；mock 只落进程边界（process.send / llm-provider / electron
// BrowserWindow）与 runner 注入（结构 mock——router-service.test.ts 范式）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（cycle-lifecycle.test.ts 同款；insertCycleAnchor 锚点行推送链路消费）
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
import { insertMessage } from '../../src/main/storage/messages/repo';
import { buildCycleTurnContext } from '../../src/main/agent/cycle-lifecycle';
import { buildReceiptMeta } from '../../src/main/agent/receipt-meta';
import {
  cacheReplayReceipts,
  getCachedReceipt,
  sessionCycleCtx,
  cycleGuardScope,
  executeWaitChains,
  markLocalInFlight,
  __localInFlightForTest,
  WAIT_RECEIPTS_CAP,
  __resetCycleStateForTest,
  __pendingWaitCountForTest,
} from '../../src/main/agent/dispatch-wait';
import type { CycleReplayReceipt, CycleTurnContext } from '../../src/main/agent/dispatch';
import {
  applyCycleCtxFromTaskConfig,
  runTaskChatLoop,
  type RuntimeContext,
} from '../../src/main/agent/runtime-entry';
import { RouterService } from '../../src/main/agent/router-service';
import { AgentRunner, type TaskConfig as RunnerTaskConfig } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { insertCycleAnchor, updateCycleAnchorStatus } from '../../src/main/agent/cycle-state';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { __clearLaneForTest } from '../../src/main/agent/session-lane';
import { createLLMProvider } from '../../src/main/agent/llm-provider';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';

// === 共享夹具（cycle-lifecycle.test.ts 同款） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-turn-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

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

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  for (const inst of ['inst-pm', 'inst-sub1']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'cycle-turn-start' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub1', false);
  sessChatId = sess.id;

  __resetCycleStateForTest();
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
});

afterEach(() => {
  __resetCycleStateForTest();
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 构造周期 2 open（周期 1 已闭合）——链集 taskIds 写入锚点行 body */
function seedOpenCycle(taskIds: string[]): void {
  insertCycleAnchor(sessChatId, []);
  updateCycleAnchorStatus(sessChatId, 1, 'closed');
  insertCycleAnchor(sessChatId, taskIds); // cycleNo = 2
}

/** 真实注册一条 dispatch 链（in_flight 起步） */
function seedChain(taskId: string): void {
  dispatchRegistry.register({
    taskId,
    pmAssignmentId: 'inst-pm',
    subAssignmentId: 'inst-sub1',
    sessionId: sessChatId,
    isFollowupRound: false,
  });
}

// ══════════════════════════════════════════════════════════════════════════
// ①② buildCycleTurnContext（cycle-lifecycle 级）
// ══════════════════════════════════════════════════════════════════════════

describe('buildCycleTurnContext（新回合周期语境构造）', () => {
  it('无未闭合周期：不产生 cycleCtx', () => {
    expect(buildCycleTurnContext(sessChatId)).toBeUndefined();
  });

  it('有未闭合周期：带周期号、链集与非在途链的回执（纯 in_flight 跳过 / needs_input 重放 / 已消费的 done 链也重放）', () => {
    seedOpenCycle(['t-done', 't-run', 't-ask']);
    seedChain('t-done');
    seedChain('t-run');
    seedChain('t-ask');
    dispatchRegistry.settle('t-done', 'completed', '结果', 5);
    // 已 ack（已消费）——设计 §6.7：不论是否已消费都重放（新队长进程无该缓存）
    dispatchRegistry.markConsumed('t-done');
    // needs_input：链保持 in_flight + outcome='needs_input'（子 agent standby 挂起中）
    dispatchRegistry.settle('t-ask', 'needs_input', '裁决材料', 1);
    // t-run 纯在途（无 outcome）——等待本回合自然 settle，不生成回执

    expect(buildCycleTurnContext(sessChatId)).toEqual({
      cycleNo: 2,
      taskIds: ['t-done', 't-run', 't-ask'],
      receipts: [
        { taskId: 't-done', status: 'completed', body: '结果', toolCallsUsed: 5 },
        { taskId: 't-ask', status: 'needs_input', body: '裁决材料', toolCallsUsed: 1 },
      ],
    });
  });

  it('cancelled 链：如实重放 cancelled（用户中止的链不被报成完成）', () => {
    seedOpenCycle(['t-cancel']);
    seedChain('t-cancel');
    dispatchRegistry.cancel('t-cancel');

    expect(buildCycleTurnContext(sessChatId)?.receipts).toEqual([
      { taskId: 't-cancel', status: 'cancelled', body: '', toolCallsUsed: 0 },
    ]);
  });

  it('链不在 registry（settled 容量驱逐 / 重启丢失）：不进链集、不伪造回执（R17）', () => {
    seedOpenCycle(['t-evicted']);
    // 不注册链——锚点链集里有、registry 无（无可证明的状态来源）

    // R17：taskIds 收敛为「锚点链集 ∩ registry 在册链」——丢失链不进集
    //（进集会让 wait_chains 注册无生产者、无 stage 超时的等待）
    expect(buildCycleTurnContext(sessChatId)).toEqual({ cycleNo: 2, taskIds: [], receipts: [] });
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ③ RouterService.dispatchChatTask 填充
// ══════════════════════════════════════════════════════════════════════════

/** 结构子集 mock runner（router-service.test.ts 范式）——无 steer：周期注入分流探活失败落穿正常派发 */
function mkCaptureRunner(): { runner: AgentRunner; executeTask: ReturnType<typeof vi.fn> } {
  const executeTask = vi.fn(async (t: RunnerTaskConfig): Promise<{ streamSessionId: string }> => ({
    streamSessionId: t.streamSessionId,
  }));
  const notifyTaskReply = vi.fn(async (): Promise<void> => undefined);
  const runner = { executeTask, notifyTaskReply } as unknown as AgentRunner;
  return { runner, executeTask };
}

describe('RouterService.dispatchChatTask 填充 cycleCtx', () => {
  it('上一回合异常结束、周期未闭合：新回合的 task-config 仍带 cycleCtx', async () => {
    // 周期 2 未闭合（上一回合异常结束——无在途链被收割也无闭合），
    // t-done 已 settle 已消费；队长流已死（无车道 + mock 无 steer → 注入
    // 探活失败落穿 dispatchChatTask——routeUserChat 主路径）
    seedOpenCycle(['t-done']);
    seedChain('t-done');
    dispatchRegistry.settle('t-done', 'completed', '结果', 5);
    dispatchRegistry.markConsumed('t-done');

    const pm = mkCaptureRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', pm.runner]]) });
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '继续' });

    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    const captured = pm.executeTask.mock.calls[0]![0] as RunnerTaskConfig;
    expect(captured.cycleCtx?.cycleNo).toBe(2);
    expect(captured.cycleCtx?.taskIds).toEqual(['t-done']);
    expect(captured.cycleCtx?.receipts).toEqual([
      { taskId: 't-done', status: 'completed', body: '结果', toolCallsUsed: 5 },
    ]);
  });

  it('无周期：TaskConfig 不带 cycleCtx 字段（旧形态零变化）', async () => {
    const pm = mkCaptureRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', pm.runner]]) });
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '你好' });

    const captured = pm.executeTask.mock.calls[0]![0] as RunnerTaskConfig;
    expect(captured).not.toHaveProperty('cycleCtx');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ④ AgentRunner task-config IPC 透传（跨进程契约锁）
// ══════════════════════════════════════════════════════════════════════════

function mkMockChild(): ChildProcess & {
  kill: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
} {
  return {
    pid: 12345,
    on: vi.fn(),
    off: vi.fn(),
    send: vi.fn(() => true),
    kill: vi.fn(),
    connected: true,
    exitCode: null,
  } as unknown as ChildProcess & {
    kill: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
  };
}

/** 从 child.send 调用记录里取最新一条 task-config 载荷（agent-runner-budget.test.ts 同款） */
function taskConfigPayload(child: ChildProcess): Record<string, unknown> {
  const calls = (child.send as unknown as ReturnType<typeof vi.fn>).mock.calls;
  const payloads = calls
    .map((c) => c[0])
    .filter(
      (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'task-config',
    );
  const payload = payloads[payloads.length - 1];
  if (!payload) throw new Error('task-config 未发送');
  return payload as Record<string, unknown>;
}

async function mkRunner(): Promise<{ runner: AgentRunner; child: ChildProcess }> {
  const child = mkMockChild();
  const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
  await warmPool.warm('inst1');
  return {
    runner: new AgentRunner({
      agentAssignmentId: 'inst1',
      agentUserId: 'agent-bot-x1',
      workspaceId: 'ws',
      warmPool,
    }),
    child,
  };
}

describe('AgentRunner task-config IPC 透传（跨进程契约锁）', () => {
  it('TaskConfig.cycleCtx → child.send 载荷携带 cycleCtx 原样透传', async () => {
    const { runner, child } = await mkRunner();
    const cycleCtx: CycleTurnContext = {
      cycleNo: 2,
      taskIds: ['t-done'],
      receipts: [{ taskId: 't-done', status: 'completed', body: '结果', toolCallsUsed: 5 }],
    };
    await runner.executeTask({
      taskId: null,
      executionSessionId: sessChatId,
      body: '继续',
      streamSessionId: 'ss-cycle-1',
      cycleCtx,
    });

    expect(taskConfigPayload(child)).toMatchObject({
      type: 'task-config',
      streamSessionId: 'ss-cycle-1',
      cycleCtx,
    });
  });

  it('TaskConfig 无 cycleCtx（旧形态）→ 载荷不带该字段（向后兼容）', async () => {
    const { runner, child } = await mkRunner();
    await runner.executeTask({
      taskId: null,
      executionSessionId: sessChatId,
      body: 'hi',
      streamSessionId: 'ss-plain-1',
    });

    expect(taskConfigPayload(child)).not.toHaveProperty('cycleCtx');
  });

  it('TaskConfig.turnKind → child.send 载荷携带 turnKind: \'wake\' 原样透传（叫起回合线协议锁）', async () => {
    const { runner, child } = await mkRunner();
    await runner.executeTask({
      taskId: null,
      executionSessionId: sessChatId,
      body: '叫起',
      streamSessionId: 'ss-wake-tk',
      turnKind: 'wake',
    });

    expect(taskConfigPayload(child)).toMatchObject({
      type: 'task-config',
      streamSessionId: 'ss-wake-tk',
      turnKind: 'wake',
    });
  });

  it('TaskConfig 无 turnKind（普通回合）→ 载荷不带该字段（旧线协议零变化）', async () => {
    const { runner, child } = await mkRunner();
    await runner.executeTask({
      taskId: null,
      executionSessionId: sessChatId,
      body: 'hi',
      streamSessionId: 'ss-plain-tk',
    });

    expect(taskConfigPayload(child)).not.toHaveProperty('turnKind');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ⑤ cacheReplayReceipts（dispatch-wait 级）
// ══════════════════════════════════════════════════════════════════════════

describe('cacheReplayReceipts（回执重放入缓存）', () => {
  it('写入缓存且不触发 ack（ack 身份空串——重放时刻无可证明身份）', () => {
    const sendSpy = vi.fn();
    process.send = sendSpy as NonNullable<typeof process.send>;
    try {
      cacheReplayReceipts([
        { taskId: 't-done', status: 'completed', body: '结果', toolCallsUsed: 5 },
      ]);
      expect(getCachedReceipt('t-done')?.body).toBe('结果');
      expect(getCachedReceipt('t-done')).toMatchObject({
        status: 'completed',
        toolCallsUsed: 5,
        ackSessionId: '',
        ackAgentUserId: '',
      });
      // 不发 ack：队长尚未消费，发了会被主进程误标 delivered
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      process.send = originalSend;
    }
  });

  it('重放回执逐条清除本地在途标记（AL-R13：队长空闲→链完成→叫起→追问不被「上一轮仍在进行中」拒绝）', () => {
    // 场景：上一回合派出的链在其空闲期落定（终态回执进不了 handleTaskReply
    // 的清除点——主进程只把回执推给正在跑的回合）；队长的运行时是常驻的，
    // 本地在途集跨回合存活。不清的话新回合重放该链回执后，追问会被永久拒绝。
    markLocalInFlight('t-9');
    expect(__localInFlightForTest()).toContain('t-9');
    cacheReplayReceipts([
      { taskId: 't-9', status: 'completed', body: '结果', toolCallsUsed: 5 },
    ]);
    // 重放即视为该链本轮已落定——本地在途标记逐条清除（AL-R13 控制方裁定）
    expect(__localInFlightForTest()).not.toContain('t-9');
  });

  it('空数组 → no-op 不抛不写', () => {
    expect(() => cacheReplayReceipts([])).not.toThrow();
    expect(getCachedReceipt('t-none')).toBeUndefined();
  });

  it('超限驱逐：灌入超过 WAIT_RECEIPTS_CAP 条 → 最旧被驱逐（与 cacheChainReceipt 同一不变量）', () => {
    const many: CycleReplayReceipt[] = Array.from(
      { length: WAIT_RECEIPTS_CAP + 1 },
      (_, i): CycleReplayReceipt => ({
        taskId: `t-rp-${i}`,
        status: 'completed',
        body: `结果${i}`,
        toolCallsUsed: 0,
      }),
    );
    cacheReplayReceipts(many);
    expect(getCachedReceipt('t-rp-0')).toBeUndefined(); // 最旧驱逐
    expect(getCachedReceipt(`t-rp-${WAIT_RECEIPTS_CAP}`)).toBeDefined(); // 最新保留
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ⑥ applyCycleCtxFromTaskConfig（runtime-entry 级）
// ══════════════════════════════════════════════════════════════════════════

describe('applyCycleCtxFromTaskConfig（task-config 消费）', () => {
  it('应用周期语境并缓存回执；缺字段时 no-op', () => {
    applyCycleCtxFromTaskConfig({
      type: 'task-config',
      taskId: null,
      executionSessionId: 'sess-1',
      body: '继续',
      streamSessionId: 'ss-apply-1',
      cycleCtx: {
        cycleNo: 2,
        taskIds: ['t-done'],
        receipts: [{ taskId: 't-done', status: 'completed', body: '结果', toolCallsUsed: 5 }],
      },
    });
    expect(sessionCycleCtx('sess-1')).toEqual({ cycleNo: 2 });
    expect(cycleGuardScope('sess-1')).toEqual({ cycleNo: 2, taskIds: ['t-done'] });
    expect(getCachedReceipt('t-done')?.body).toBe('结果');

    // 缺 cycleCtx（旧 task-config）→ no-op 不抛（不污染其它会话的周期语境）
    applyCycleCtxFromTaskConfig({
      type: 'task-config',
      taskId: null,
      executionSessionId: 'sess-2',
      body: '你好',
      streamSessionId: 'ss-apply-2',
    });
    expect(sessionCycleCtx('sess-2')).toBeUndefined();
  });

  it('executionSessionId 空串（占位态）→ no-op 不抛', () => {
    expect(() =>
      applyCycleCtxFromTaskConfig({
        type: 'task-config',
        taskId: null,
        executionSessionId: '',
        body: '占位',
        streamSessionId: 'ss-apply-3',
        cycleCtx: { cycleNo: 3, taskIds: [], receipts: [] },
      }),
    ).not.toThrow();
  });

  // ── 终审 N1（修复波）：无 cycleCtx 的顶层回合启动清本会话的本地在途标记 ──
  // 场景：队长空闲等待子 agent 时用户点「停止」——会话停止按 D14 不落回执、
  // 不投递，常驻运行时里的本地在途标记因此永不清除（生产清除点只有回执注入
  // drain 与回合启动重放〔仅当周期未闭合〕），之后对被停的链 dispatch_followup
  // 一律被「上一轮仍在进行中」拒绝。依据：会话没有未闭合周期时不可能有合法
  // 在途链（主进程注册表仍是重复轮的权威），顶层回合（taskId=null）启动即整
  // 会话清除；子任务派发回合（taskId 非空）与带 cycleCtx 的回合不受此判定。
  it('无 cycleCtx 的顶层回合（taskId=null）启动清掉本会话的在途标记；别的会话不动', () => {
    markLocalInFlight('t-n1-self', sessChatId);
    markLocalInFlight('t-n1-other', 'sess-n1-another');
    expect(__localInFlightForTest()).toContain('t-n1-self');

    applyCycleCtxFromTaskConfig({
      type: 'task-config',
      taskId: null,
      executionSessionId: sessChatId,
      body: '让刚才那条继续做，改用方案 B',
      streamSessionId: 'ss-apply-n1',
    });

    // 本会话：周期已闭合（无 cycleCtx）→ 不可能有合法在途链——整会话清除
    expect(__localInFlightForTest()).not.toContain('t-n1-self');
    // 别的会话的标记不受本回合启动影响
    expect(__localInFlightForTest()).toContain('t-n1-other');
  });

  it('子任务派发回合（taskId 非空、无 cycleCtx）不清本会话的在途标记', () => {
    markLocalInFlight('t-n1-sub', sessChatId);

    applyCycleCtxFromTaskConfig({
      type: 'task-config',
      taskId: 'T-host-task',
      executionSessionId: sessChatId,
      body: '子任务',
      streamSessionId: 'ss-apply-n1-sub',
    });

    // 子任务派发回合的在途链不属于顶层会话语境——不清理
    expect(__localInFlightForTest()).toContain('t-n1-sub');
  });

  it('周期未闭合（带 cycleCtx）→ 在途标记只按回执重放逐条清，未重放的在途链保留', () => {
    markLocalInFlight('t-n1-replayed', sessChatId);
    markLocalInFlight('t-n1-still', sessChatId);

    applyCycleCtxFromTaskConfig({
      type: 'task-config',
      taskId: null,
      executionSessionId: sessChatId,
      body: '继续',
      streamSessionId: 'ss-apply-n1-cyc',
      cycleCtx: {
        cycleNo: 2,
        taskIds: ['t-n1-replayed', 't-n1-still'],
        receipts: [
          { taskId: 't-n1-replayed', status: 'completed', body: '结果', toolCallsUsed: 0 },
        ],
      },
    });

    // 重放的链本轮已落定——逐条清（既有 AL-R13 语义）
    expect(__localInFlightForTest()).not.toContain('t-n1-replayed');
    // 周期未闭合：未重放的链可能真的在途——保留，不得整会话清除
    expect(__localInFlightForTest()).toContain('t-n1-still');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ⑥b R17 行为锁：锚点含丢失链 + registry 无记录 → 新回合 wait_chains
//    立即返回、不注册等待（丢失链不进重放链集——非阻塞语义）
// ══════════════════════════════════════════════════════════════════════════

describe('R17 行为锁：丢失链在新回合 wait_chains 非阻塞', () => {
  it('锚点含丢失链 + registry 无记录 → wait_chains 集外立即 note 拒绝，不注册等待', async () => {
    // 场景：周期 2 未闭合（上一回合异常结束——主进程崩溃重启，registry 已丢，
    // 锚点行持久仍开）。锚点链集 [t-lost, t-live]，registry 只有 t-live
    // （t-live 模拟重启后已恢复在册的链；t-lost = 容量驱逐 / 重启丢失）。
    // 周期语境经生产链路构造（buildCycleTurnContext）+ 生产入口
    // （applyCycleCtxFromTaskConfig）应用——不经手构中间数据（契约测试面）
    seedOpenCycle(['t-lost', 't-live']);
    seedChain('t-live');
    const ctx = buildCycleTurnContext(sessChatId);
    expect(ctx).toEqual({ cycleNo: 2, taskIds: ['t-live'], receipts: [] });
    applyCycleCtxFromTaskConfig({
      type: 'task-config',
      taskId: null,
      executionSessionId: sessChatId,
      body: '继续',
      streamSessionId: 'ss-r17-1',
      cycleCtx: ctx!,
    });

    // 新回合 wait_chains 对丢失链：不在链集 → 立即 note 拒绝（调用方立即拿到
    // 「不存在」可见信号），绝不注册等待——否则等待无生产者、无 stage 超时
    // （cycleCtx 在场不武装），只能靠用户注入/停止解除（评审 Important-1）
    const r = await executeWaitChains(['t-lost'], makeRunConfig(), sessChatId, 'ss-r17-1');
    expect(r.done).toHaveLength(0);
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toContain('t-lost');
    expect(r.notes[0]).toContain('不存在');
    expect(__pendingWaitCountForTest()).toBe(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ⑦ runTaskChatLoop 接线锁：首次 LLM 请求前周期语境与回执缓存已就位
// ══════════════════════════════════════════════════════════════════════════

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

function makeRunConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-pm',
    agentUserId: 'agent-inst-pm',
    systemPrompt: 'x',
    modelName: 'm',
    llmApiKey: 'k',
    workspaceDir: '/tmp',
    workspaceId: 'ws',
    role: 'main',
    subAgents: [],
    skills: [],
    mcpNames: [],
    allowedTools: [],
    deniedTools: [],
    isLeader: true,
    devMode: false,
    maxToolCalls: 10,
    contextWindow: 0,
    outputTokens: 0,
    ...overrides,
  };
}

function makeRunContext(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  const mockWsFs = {
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    listDir: vi.fn().mockResolvedValue([]),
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
    roomId: sessChatId,
    streamSessionId: 'test-session',
    sendStreamChunk: () => {},
    toolModules: buildToolRegistry({
      wsFs: mockWsFs,
      workspaceId: 'ws',
      workspaceDir: '/tmp/test',
      creatorUserId: '@owner:test',
      skillRegistry: mockSkillRegistry,
      streamSessionId: 'test-session',
      roomId: sessChatId,
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [], deniedTools: [] },
    }),
    ...overrides,
  };
}

describe('runTaskChatLoop 接线锁（首次 LLM 请求前应用周期语境）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);
    // process.send 拦截：内部事件照收（回合末守卫查询已随守卫退役——无需应答）
    process.send = ((): boolean => true) as NonNullable<typeof process.send>;
  });
  afterEach(() => {
    vi.useRealTimers();
    __resetMemoryProviderForTest();
    process.send = originalSend;
  });

  it('带 cycleCtx 的 task-config：首次 LLM 请求时周期语境与回执缓存均已就位', async () => {
    // chatStream mock 在被调用（= 首次 LLM 请求）时快照周期语境与缓存——
    // 若应用点晚于首次请求，快照里是 undefined → 红（接线锁语义）
    const snapshots: Array<{ cycle: unknown; receiptBody: string | undefined }> = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        snapshots.push({
          cycle: sessionCycleCtx(sessChatId),
          receiptBody: getCachedReceipt('t-done')?.body,
        });
        yield { type: 'text', content: '收到' };
        yield { type: 'done', finishReason: 'stop' };
      }),
    });

    const loopPromise = runTaskChatLoop(
      {
        type: 'task-config',
        taskId: null,
        executionSessionId: sessChatId,
        body: '继续',
        streamSessionId: 'ss-ctx-apply-1',
        cycleCtx: {
          cycleNo: 2,
          taskIds: ['t-done'],
          receipts: [{ taskId: 't-done', status: 'completed', body: '结果', toolCallsUsed: 5 }],
        },
      },
      makeRunConfig(),
      makeRunContext(),
    );
    // 冲刷真实 IO 轮次（ensureSandboxProbed 的 spawn 探测）——回合直接收尾，
    // 无守卫查询（守卫已退役）
    await vi.advanceTimersByTimeAsync(500);
    await loopPromise;

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.cycle).toEqual({ cycleNo: 2 });
    expect(snapshots[0]!.receiptBody).toBe('结果');
  });

  it('无 cycleCtx 的旧 task-config：首次 LLM 请求时无周期语境（no-op 不破坏既有行为）', async () => {
    const snapshots: Array<{ cycle: unknown; receiptBody: string | undefined }> = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        snapshots.push({
          cycle: sessionCycleCtx(sessChatId),
          receiptBody: getCachedReceipt('t-ghost')?.body,
        });
        yield { type: 'text', content: '收到' };
        yield { type: 'done', finishReason: 'stop' };
      }),
    });

    const loopPromise = runTaskChatLoop(
      {
        type: 'task-config',
        taskId: null,
        executionSessionId: sessChatId,
        body: '你好',
        streamSessionId: 'ss-ctx-apply-2',
      },
      makeRunConfig(),
      makeRunContext(),
    );
    await vi.advanceTimersByTimeAsync(0);
    await loopPromise;

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.cycle).toBeUndefined();
    expect(snapshots[0]!.receiptBody).toBeUndefined();
  });

  it('叫起回合（turnKind wake）历史重建带最新回执行；普通回合剔除（I-4 接线锁，经真实 runTaskChatLoop）', async () => {
    // 锁两处接线：① runTaskChatLoop 第 12 参 turnKind 透传（:2738——摘掉即
    // turnKind 恒 undefined，wake 用例落入普通分支）；② runChatLoop 的 wake
    // 重建选项（:1082——摘掉即恒 excludeTrailingOwnerRow，最新回执行被剔）。
    // 预置回执行（生产标记 buildReceiptMeta，D18 修复后形态：system 行 +
    // context_json 结构化标记 + 无流 id）——它是时序最后的用户轮：
    //   普通回合 excludeTrailingOwnerRow 剔掉它（当前轮输入防双拼的既有语义）
    //   wake 回合不剔（时序末位用户轮正是本轮输入的最新回执行）
    // 正文用回执行专属标记（本轮 body 不含）——断言只认回执行，不被当前轮
    // 输入污染。
    insertMessage({
      sessionId: sessChatId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '【dispatch 回执自动送达】任务链 t-rc（第 1 轮）已完成。--- 回执正文 ---\nRXQ7 回执行专属正文\n--- 回执结束 ---',
      taskId: 't-rc',
      contextJson: buildReceiptMeta({ kind: 'receipt', taskId: 't-rc', round: 1, status: 'completed' }),
    });

    const captureFirstRound = (): { messages: Array<{ role: string; content: string }> } => {
      const state: { messages: Array<{ role: string; content: string }> } = { messages: [] };
      vi.mocked(createLLMProvider).mockReturnValue({
        chat: vi.fn(),
        chatStream: vi.fn(async function* (
          messages: Array<{ role: string; content: string }>,
        ): AsyncGenerator<StreamDelta> {
          state.messages = messages.map((m) => ({ role: m.role, content: m.content ?? '' }));
          yield { type: 'text', content: '已读到回执' };
          yield { type: 'done', finishReason: 'stop' };
        }),
      } as never);
      return state;
    };

    // wake 回合：首轮请求含回执行（历史重建不剔时序末位用户轮）
    const wakeState = captureFirstRound();
    const wakeLoop = runTaskChatLoop(
      {
        type: 'task-config',
        taskId: null,
        executionSessionId: sessChatId,
        body: '【子 agent 结果已返回】\n- t-rc（已完成）：结果 R 首行\n请继续处理。',
        streamSessionId: 'ss-wake-wire-1',
        turnKind: 'wake',
      },
      makeRunConfig(),
      makeRunContext(),
    );
    await vi.advanceTimersByTimeAsync(0);
    await wakeLoop;
    expect(
      wakeState.messages.some((m) => m.role === 'user' && m.content.includes('RXQ7')),
    ).toBe(true);

    // 对照（变异另一半）：普通回合同一 DB 形态 → 时序末位用户轮被剔（不含回执行）
    const normalState = captureFirstRound();
    const normalLoop = runTaskChatLoop(
      {
        type: 'task-config',
        taskId: null,
        executionSessionId: sessChatId,
        body: '继续',
        streamSessionId: 'ss-wake-wire-2',
      },
      makeRunConfig(),
      makeRunContext(),
    );
    await vi.advanceTimersByTimeAsync(0);
    await normalLoop;
    expect(
      normalState.messages.some((m) => m.role === 'user' && m.content.includes('RXQ7')),
    ).toBe(false);
  });
});
