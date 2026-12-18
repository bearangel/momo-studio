// electron/tests/agent/cycle-lifecycle.test.ts
//
// 对话周期模型 C1 Task 5：周期中止与硬超时回归锁（spec §5.4）。四向覆盖：
//   ① endCycle 主路径——RouterService 级（在途链 routeAbortDispatch 族收口 +
//      零 steer〔P2 停止语义改写——Task 2：user = 停止不注入聚合标记〕+
//      cycle-closed 子进程语境清广播 + 锚点 closed + 硬超时定时器取消）；
//      dispatch-wait 级（真实子进程语义：resolveCycleEnded
//      回填 {status:'cycle_ended',reason} + applyCycleClosed 清 cycleSessions 后
//      下一次 dispatch 恢复 stage 超时——T2 评审 Important 门禁锁）；runChatLoop 级
//      （挂起等待以 cycle_ended 回填 → 回合进入聚合，部分结果语境）
//   ② 幂等——closed 后二次 endCycle no-op（steer 不重发、锚点保持 closed）
//   ③ 硬超时——fake 时钟触发同路径（settings 默认 60）；0=关；settings 读写往返
//   ④ boot 孤儿锚点收口——超时已过且无在途链 → closed + warn；未超时 / 在途链 /
//      0=关 → 保持 open；RouterService.start() 接线
//   ⑤ P2 停止切片 Task 2——endCycle('user') 停止语义锁：零问题包登记（spy +
//      行为）、零 steer、verdicts 全 interrupted、user_ended 汇总卡「由用户停止」
//   ⑥ Task 13（13-D1a 及其修复环）：中止循环逐链隔离（B4——一条链 abortStream
//      抛错 → 其余链收口、锚点闭合、warn 带 error 留痕）与硬超时回调 fail-soft
//      （B4——endCycle 抛错不丢收尾叫起，半闭合状态钉住：锚点仍 open / 无汇总卡 /
//      看门狗表空）
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 repo + 真实 routeDispatch /
// routeEvent / dispatchRegistry / dispatch-wait；mock 只落在进程边界（process.send /
// llm-provider / electron BrowserWindow）与 RouterService 的 runner 注入（结构 mock
// ——adjudication-routing / cycle-inject 范式）。task_id 由真实 buildDispatchMessage
// 生成（唯一性契约）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（同 cycle-inject.test.ts 模式；routeDispatch → lane-status 链路消费）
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

// P2 Task 2 行为 spy：registerCycleEscalations / registerCycleEscalation 透传记录
// （登记面状态与生产行为均不变——纯观察者包装，不吞实现不造状态）
const { cycleGuardSpy } = vi.hoisted(() => ({
  cycleGuardSpy: {
    registerCycleEscalations: vi.fn<(...args: unknown[]) => unknown>(),
    registerCycleEscalation: vi.fn<(...args: unknown[]) => void>(),
  },
}));
vi.mock('../../src/main/agent/cycle-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/cycle-guard')>();
  return {
    ...actual,
    registerCycleEscalations: (
      ...args: Parameters<typeof actual.registerCycleEscalations>
    ): string[] => {
      cycleGuardSpy.registerCycleEscalations(...args);
      return actual.registerCycleEscalations(...args);
    },
    registerCycleEscalation: (
      ...args: Parameters<typeof actual.registerCycleEscalation>
    ): void => {
      cycleGuardSpy.registerCycleEscalation(...args);
      actual.registerCycleEscalation(...args);
    },
  };
});

// ③-D5（终审 Minor 1 修复环）：cycleTaskIds 故障开关——armed 时抛错，模拟
// 顺延判定读库失败；③-D6：pushCycleRow 记录 spy（透传真实实现——只观察不改
// 行为）。两者 armed/log 清空前对全部既有用例零影响
const { cycleTaskIdsFailState, cycleRowPushLog } = vi.hoisted(() => ({
  cycleTaskIdsFailState: { armed: false },
  cycleRowPushLog: [] as Array<{ sessionId: string; eventType: string }>,
}));
vi.mock('../../src/main/agent/cycle-state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/cycle-state')>();
  return {
    ...actual,
    cycleTaskIds: (
      ...args: Parameters<typeof actual.cycleTaskIds>
    ): string[] => {
      if (cycleTaskIdsFailState.armed) throw new Error('模拟顺延判定读库失败');
      return actual.cycleTaskIds(...args);
    },
    pushCycleRow: (row: Parameters<typeof actual.pushCycleRow>[0]): void => {
      cycleRowPushLog.push({ sessionId: row.sessionId, eventType: row.eventType });
      actual.pushCycleRow(row);
    },
  };
});

// ③-D7：insertMessage 故障开关——armed 时抛错，模拟顺延提示行落库失败
//（其余导出透传真实实现，armed=false 对全部既有用例零影响）
const { insertMessageFailState } = vi.hoisted(() => ({
  insertMessageFailState: { armed: false },
}));
vi.mock('../../src/main/storage/messages/repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/storage/messages/repo')>();
  return {
    ...actual,
    insertMessage: (
      ...args: Parameters<typeof actual.insertMessage>
    ): ReturnType<typeof actual.insertMessage> => {
      if (insertMessageFailState.armed) throw new Error('模拟落行失败');
      return actual.insertMessage(...args);
    },
  };
});

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import { logger } from '../../src/main/logger';
import {
  executeDispatch,
  applyCycleContext,
  applyCycleClosed,
  handleCycleContextIpc,
  handleCycleClosedIpc,
  sessionCycleCtx,
  resolveCycleEnded,
  waitForTaskReply,
  __pendingWaitCountForTest,
  __resetCycleStateForTest,
} from '../../src/main/agent/dispatch-wait';
import { insertCycleAnchor, hasOpenCycle, cycleTaskIds } from '../../src/main/agent/cycle-state';
import {
  sweepOrphanCycleAnchors,
  __resetCycleTimersForTest,
  __cycleHardTimersForTest,
} from '../../src/main/agent/cycle-lifecycle';
import { getCycleSummary } from '../../src/main/agent/cycle-summary';
import {
  listCycleEscalations,
  isChainEscalated,
  __resetCycleGuardForTest,
} from '../../src/main/agent/cycle-guard';
import { RouterService, type InternalEvent } from '../../src/main/agent/router-service';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { TASK_REPLY_EVENT_TYPE, DISPATCH_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { registerLane, __clearLaneForTest } from '../../src/main/agent/session-lane';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import { createLLMProvider } from '../../src/main/agent/llm-provider';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import { runChatLoop, createTaskMessageListener, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import { emitChildIpcMessage } from './child-ipc-sim';
import { getGlobalSettings, updateGlobalSettings } from '../../src/main/settings/crud';

// === 共享夹具（cycle-inject.test.ts 同款） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-lifecycle-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const sentEvents: InternalEventMsg[] = [];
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

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-pm',
    agentUserId: 'agent-inst-pm',
    systemPrompt: 'x',
    modelName: 'm',
    llmApiKey: 'k',
    workspaceDir: '/tmp',
    workspaceId: 'ws',
    role: 'main',
    subAgents: [
      { slug: 'ui', assignmentId: 'inst-sub1', description: 'UI' },
      { slug: 'fe', assignmentId: 'inst-sub2', description: 'FE' },
    ],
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

/** 拦截 process.send：内部事件入 sentEvents */
function installSendInterceptor(onMessage?: (msg: unknown) => void): void {
  process.send = ((msg: unknown): boolean => {
    const m = msg as InternalEventMsg;
    if (m?.type === INTERNAL_EVENT_MSG) sentEvents.push(m);
    onMessage?.(msg);
    return true;
  }) as NonNullable<typeof process.send>;
}

/** 已发出的 dispatch 内部事件 content（按发出顺序） */
function dispatchContents(): Array<Record<string, unknown>> {
  return sentEvents
    .filter((e) => e.eventType === DISPATCH_EVENT_TYPE)
    .map((e) => e.content);
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-sub1', 'inst-sub2']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'cycle-lifecycle' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub1', false);
  addSessionMember(sess.id, 'inst-sub2', false);
  sessChatId = sess.id;

  __resetCycleStateForTest();
  __resetDispatchRegistryForTest();
  __resetCycleTimersForTest();
  __clearLaneForTest();
  sentEvents.length = 0;
  installSendInterceptor();
});

afterEach(() => {
  process.send = originalSend;
  __resetCycleStateForTest();
  __resetDispatchRegistryForTest();
  __resetCycleTimersForTest();
  __clearLaneForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// === RouterService 级夹具 ===

/** 结构子集 mock runner——本套件需要的全部周期面（steer/notifyCycleClosed/abortStream） */
function mkLifecycleRunner(opts: { steerResult?: boolean } = {}): {
  runner: AgentRunner;
  executeTask: ReturnType<typeof vi.fn>;
  steer: ReturnType<typeof vi.fn>;
  hasActiveForSession: ReturnType<typeof vi.fn>;
  notifyCycleContext: ReturnType<typeof vi.fn>;
  notifyCycleClosed: ReturnType<typeof vi.fn>;
  abortStream: ReturnType<typeof vi.fn>;
} {
  const executeTask = vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
    streamSessionId: t.streamSessionId ?? 'ss-mock',
  }));
  const notifyTaskReply = vi.fn(async (): Promise<void> => undefined);
  const steer = vi.fn((): boolean => opts.steerResult ?? true);
  const notifyCycleContext = vi.fn();
  const notifyCycleClosed = vi.fn();
  const abortStream = vi.fn();
  // hasActiveForSession（Task 7 超时收尾的判忙端口）：车道条目登记即视为有
  // 活跃回合（真实 AgentRunner 面的保守对齐——缺此方法时 RouterService 保守
  // 判闲，超时收尾会叫起并在占道循环被注入同一流，steer 计数翻倍）
  const hasActiveForSession = vi.fn((): boolean => true);
  const runner = {
    executeTask,
    notifyTaskReply,
    steer,
    hasActiveForSession,
    notifyCycleContext,
    notifyCycleClosed,
    abortStream,
  } as unknown as AgentRunner;
  return {
    runner,
    executeTask,
    steer,
    hasActiveForSession,
    notifyCycleContext,
    notifyCycleClosed,
    abortStream,
  };
}

function mkEvent(type: string, content: Record<string, unknown>, sender: string): InternalEvent {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => sessChatId,
  };
}

/** 组装 PM + 子 agent 双 mock runner 的真实 RouterService（真实 routeDispatch 注册链） */
function mkRouter(): {
  svc: RouterService;
  pm: ReturnType<typeof mkLifecycleRunner>;
  sub: ReturnType<typeof mkLifecycleRunner>;
} {
  const pm = mkLifecycleRunner();
  const sub = mkLifecycleRunner();
  const svc = new RouterService({
    runners: new Map([
      ['inst-pm', pm.runner],
      ['inst-sub1', sub.runner],
    ]),
  });
  return { svc, pm, sub };
}

/** 经 routeEvent 走真实 routeDispatch（真实注册链 + 锚点追加/落库 + 硬超时武装） */
async function seedDispatch(
  svc: RouterService,
  taskId: string,
  opts: { pmStream?: string } = {},
): Promise<void> {
  await svc.routeEvent(
    mkEvent(
      DISPATCH_EVENT_TYPE,
      {
        body: '实现登录模块',
        task_id: taskId,
        dispatch_from: 'inst-pm',
        dispatch_to: 'inst-sub1',
        sub_stream_session_id: `ss-${taskId}`,
        ...(opts.pmStream ? { tool_stream_session_id: opts.pmStream } : {}),
      },
      'agent-inst-pm',
    ),
    'owner',
    null,
    'inst-sub1',
  );
}

// ══════════════════════════════════════════════════════════════════════════
// ①②③ RouterService 级：endCycle 主路径 / 幂等 / 硬超时
// ══════════════════════════════════════════════════════════════════════════

describe('①②③ endCycle / 幂等 / 硬超时（RouterService 级）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    cycleRowPushLog.length = 0; // ③-D6 push 记录 spy 的用例隔离
  });
  afterEach(() => vi.useRealTimers());

  /** 标准场景：队长车道 + 2 条真实注册链（首条 dispatch 落锚点并武装看门狗——生产时序） */
  async function setupCycle(): Promise<{
    svc: RouterService;
    pm: ReturnType<typeof mkLifecycleRunner>;
    sub: ReturnType<typeof mkLifecycleRunner>;
  }> {
    const { svc, pm, sub } = mkRouter();
    registerLane(sessChatId, {
      taskId: null,
      streamSessionId: 'ss-lane-lead',
      assignmentId: 'inst-pm',
    });
    await seedDispatch(svc, 'T-cyc-a', { pmStream: 'ss-lane-lead' });
    await seedDispatch(svc, 'T-cyc-b', { pmStream: 'ss-lane-lead' });
    return { svc, pm, sub };
  }

  it('① endCycle(user)：在途链收口 + 零 steer（P2 停止语义）+ cycle-closed 广播 + 锚点 closed + 硬超时定时器取消', async () => {
    const { svc, pm, sub } = await setupCycle();
    // routeDispatch 已把两条链追加进锚点 + 按默认 60min 武装硬超时
    expect(cycleTaskIds(sessChatId, 1)).toEqual(['T-cyc-a', 'T-cyc-b']);
    expect(__cycleHardTimersForTest().map((t) => t.sessionId)).toEqual([sessChatId]);

    const out = svc.endCycle(sessChatId, 'user');

    // 在途链收口（routeAbortDispatch 族语义）：registry cancelled + 账本 cancelled
    expect(out).toEqual({ status: 'closed', cycleNo: 1, abortedChains: ['T-cyc-a', 'T-cyc-b'] });
    expect(dispatchRegistry.get('T-cyc-a')?.status).toBe('cancelled');
    expect(dispatchRegistry.get('T-cyc-b')?.status).toBe('cancelled');
    expect(getTask('T-cyc-a')?.status).toBe('cancelled');
    expect(getTask('T-cyc-b')?.status).toBe('cancelled');
    // 子 agent 流中止广播（broadcastAbortDispatch 同构——按链 subStreamSessionId）
    expect(sub.abortStream).toHaveBeenCalledWith('ss-T-cyc-a');
    expect(sub.abortStream).toHaveBeenCalledWith('ss-T-cyc-b');

    // P2 停止语义（Task 2）：user = 停止——零 steer 注入（不再要求队长以部分结果
    // 聚合收尾；停止时队长流由 stopAll 的 abort 层直接中断，接线见 Task 3/7。
    // timeout 仍照发——③ 即锁）
    expect(pm.steer).not.toHaveBeenCalled();

    // 子进程周期语境清（C1 门禁项）：cycle-closed 通知广播到 runner 面
    expect(pm.notifyCycleClosed).toHaveBeenCalledWith(sessChatId, 1);
    expect(sub.notifyCycleClosed).toHaveBeenCalledWith(sessChatId, 1);

    // 锚点 closed + 该周期硬超时定时器取消
    expect(hasOpenCycle(sessChatId).open).toBe(false);
    expect(__cycleHardTimersForTest()).toEqual([]);
  });

  it('①-B4 逐链隔离：一条链收口抛错（abortStream）→ 其余链仍收口、锚点仍闭合，warn 留痕', async () => {
    // B4（清单 C22 同族）：中止循环此前裸奔——链 A 的 abort 广播抛错时异常
    // 从 endCycle 逃出，链 B 不收口、后续步骤（注解 / 汇总卡 / 锚点 closed）
    // 全部不执行。真实边界：mock runner 的 abortStream（广播面——mock 仅
    // runner，进程边界）。修复前：本用例在 endCycle 调用处直接炸（异常未捕获）
    const { svc, pm, sub } = await setupCycle();
    sub.abortStream.mockImplementation((ssi: string) => {
      if (ssi === 'ss-T-cyc-a') throw new Error('abort 广播炸了');
      return undefined;
    });
    const warnSpy = vi.spyOn(logger, 'warn');

    const out = svc.endCycle(sessChatId, 'user');

    expect(out.status).toBe('closed');
    // 链 A 已 cancel 但广播炸——如实不在 abortedChains（收口未完成）；链 B
    // 照常收口（修复前：循环在链 A 中断，链 B 停在 in_flight）
    expect(out.abortedChains).toEqual(['T-cyc-b']);
    expect(dispatchRegistry.get('T-cyc-a')?.status).toBe('cancelled');
    expect(dispatchRegistry.get('T-cyc-b')?.status).toBe('cancelled');
    expect(getTask('T-cyc-b')?.status).toBe('cancelled');
    expect(sub.abortStream).toHaveBeenCalledWith('ss-T-cyc-b');
    // 循环后的步骤照常执行：cycle-closed 广播 + 锚点 closed
    expect(pm.notifyCycleClosed).toHaveBeenCalledWith(sessChatId, 1);
    expect(hasOpenCycle(sessChatId).open).toBe(false);
    // warn 带上下文（taskId / sessionId / cycleNo / 错误）留痕——不静默吞
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('收口失败'),
      expect.objectContaining({
        taskId: 'T-cyc-a',
        sessionId: sessChatId,
        cycleNo: 1,
        error: 'abort 广播炸了', // 修复环 Minor 5：error 字段非空（精确到注入的错）
      }),
    );
  });

  it('② 幂等：closed 后二次 endCycle no-op（steer 不重发、返回 no_open_cycle）', async () => {
    const { svc, pm } = await setupCycle();
    expect(svc.endCycle(sessChatId, 'user').status).toBe('closed');
    const second = svc.endCycle(sessChatId, 'user');
    expect(second).toEqual({ status: 'no_open_cycle', abortedChains: [] });
    // P2 停止语义：user 本就零注入（「不重发」随语义更新为恒零）；二次调用不引入注入
    expect(pm.steer).not.toHaveBeenCalled();
    expect(hasOpenCycle(sessChatId).open).toBe(false); // 锚点保持 closed
  });

  it('③ 默认 60min：到点无在途链 → 照旧闭合（timeout 收口回归锁）', async () => {
    expect(getGlobalSettings().cycleHardTimeoutMin).toBe(60); // settings 默认值
    const { pm } = await setupCycle();
    // 链先落定（registry 级直翻，不走回执投递机器）——到点无在途 → 照旧闭合
    dispatchRegistry.settle('T-cyc-a', 'completed', '测试落定');
    dispatchRegistry.settle('T-cyc-b', 'completed', '测试落定');

    // 60min−1ms：周期仍 open
    await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
    expect(hasOpenCycle(sessChatId).open).toBe(true);

    // 到点：同一 endCycle 路径（注入 reason='timeout' + 锚点 closed；无在途可中止）
    await vi.advanceTimersByTimeAsync(1);
    expect(hasOpenCycle(sessChatId).open).toBe(false);
    expect(dispatchRegistry.get('T-cyc-a')?.status).toBe('done'); // 落定态不翻转
    expect(pm.steer).toHaveBeenCalledTimes(1);
    const [, , , , sEnded] = pm.steer.mock.calls[0]! as [string, string, unknown, string, string];
    expect(sEnded).toBe('timeout');
    // 调用点矩阵第 1 行「否」（设计 2026-12-16 测试面）：周期超时聚合注入是系统
    // 收尾指令，不带回应义务——五参而止、无第 6 参（误加 respond 即红）
    expect((pm.steer.mock.calls[0] as unknown[]).length).toBe(5);
    expect(pm.notifyCycleClosed).toHaveBeenCalledWith(sessChatId, 1);
  });

  it('③-D1 到点周期内仍有在途链 → 顺延不闭合（活着不砍）：链不被中止、看门狗重挂', async () => {
    const infoSpy = vi.spyOn(logger, 'info');
    const { pm } = await setupCycle();
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
    expect(hasOpenCycle(sessChatId).open).toBe(true);
    expect(dispatchRegistry.get('T-cyc-a')?.status).toBe('in_flight');
    expect(dispatchRegistry.get('T-cyc-b')?.status).toBe('in_flight');
    expect(pm.steer).not.toHaveBeenCalled();
    expect(__cycleHardTimersForTest().map((t) => t.sessionId)).toEqual([sessChatId]); // 重挂
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('顺延'),
      expect.objectContaining({ sessionId: sessChatId, cycleNo: 1, inFlightCount: 2 }),
    );
  });

  it('③-D2 顺延后链全部落定、再到点 → 照旧闭合（无链可中止，纯收口）', async () => {
    const { pm } = await setupCycle();
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1); // 第一轮顺延
    dispatchRegistry.settle('T-cyc-a', 'completed', '测试落定');
    dispatchRegistry.settle('T-cyc-b', 'completed', '测试落定');
    await vi.advanceTimersByTimeAsync(60 * 60_000); // 第二轮到点：无在途 → fire
    expect(hasOpenCycle(sessChatId).open).toBe(false);
    expect(dispatchRegistry.get('T-cyc-a')?.status).toBe('done'); // 落定态不翻转
    expect(pm.steer).toHaveBeenCalledTimes(1);
    const [, , , , sEnded] = pm.steer.mock.calls[0]! as [string, string, unknown, string, string];
    expect(sEnded).toBe('timeout');
    expect(pm.notifyCycleClosed).toHaveBeenCalledWith(sessChatId, 1);
  });

  it('③-D3 排队中 / 等裁决链在途 → 顺延（与 endCycle 中止集同口径）', async () => {
    await setupCycle();
    dispatchRegistry.settle('T-cyc-a', 'needs_input', '等队长裁决');
    dispatchRegistry.markQueued('T-cyc-b');
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
    expect(hasOpenCycle(sessChatId).open).toBe(true);
    expect(__cycleHardTimersForTest().map((t) => t.sessionId)).toEqual([sessChatId]);
  });

  it('③-D4 顺延重挂现读设置：窗口内改为 0 → 到点顺延读 0 不再武装（0=关意图）', async () => {
    await setupCycle();
    updateGlobalSettings({ cycleHardTimeoutMin: 0 });
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
    expect(hasOpenCycle(sessChatId).open).toBe(true); // 周期不闭合
    expect(__cycleHardTimersForTest()).toEqual([]); // 重挂读到 0 → 不再武装
    await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60_000);
    expect(hasOpenCycle(sessChatId).open).toBe(true); // 一周后也无人收口
  });

  it('③-D5 顺延判定读库失败 → 保守按顺延处理不闭合（fail-soft：活性探测失败不砍链）', async () => {
    const { pm } = await setupCycle();
    cycleTaskIdsFailState.armed = true;
    const warnSpy = vi.spyOn(logger, 'warn');
    try {
      await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
      // 读库失败按顺延兜底：周期不闭合、链活着、看门狗重挂、warn 留痕
      expect(hasOpenCycle(sessChatId).open).toBe(true);
      expect(dispatchRegistry.get('T-cyc-a')?.status).toBe('in_flight');
      expect(__cycleHardTimersForTest().map((t) => t.sessionId)).toEqual([sessChatId]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('顺延判定读库失败'),
        expect.objectContaining({ sessionId: sessChatId, cycleNo: 1 }),
      );
      expect(pm.steer).not.toHaveBeenCalled();
    } finally {
      cycleTaskIdsFailState.armed = false;
    }
  });

  it('③-D6 顺延落可见性行：cycle_deferred system 行 + pushCycleRow 推送 + 日志字段 expiredTimeoutMin', async () => {
    const infoSpy = vi.spyOn(logger, 'info');
    await setupCycle();
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
    // 行落库：sender / eventType / body 三断言（body ≤80 字符——SystemEventCard 完整显示）
    const rows = listMessagesBySession(sessChatId).filter((m) => m.eventType === 'cycle_deferred');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sender).toBe('system');
    expect(rows[0]!.body).toContain('【周期顺延】');
    expect(rows[0]!.body).toContain('周期 #1');
    expect(rows[0]!.body).toContain('2 条链在途');
    // 实时推送（live 会话可见性的交付面——与锚点 / 汇总卡同通道）
    expect(cycleRowPushLog).toContainEqual({ sessionId: sessChatId, eventType: 'cycle_deferred' });
    // 日志字段改名：记的是刚到期的旧窗口值（重挂现读设置，新窗口可能已变）
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('顺延'),
      expect.objectContaining({
        sessionId: sessChatId,
        cycleNo: 1,
        inFlightCount: 2,
        expiredTimeoutMin: 60,
      }),
    );
    expect(hasOpenCycle(sessChatId).open).toBe(true); // 顺延主链路不受可见性附属物影响
  });

  it('③-D7 顺延提示行落库失败 → fail-soft：顺延照旧、warn 留痕（不中断不重试）', async () => {
    const warnSpy = vi.spyOn(logger, 'warn');
    await setupCycle(); // 开周期 + 武装看门狗（开关关闭——锚点 / 派发行正常落库）
    insertMessageFailState.armed = true; // 只让 defer 提示行的 insert 抛错
    try {
      await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
      expect(hasOpenCycle(sessChatId).open).toBe(true); // 顺延照旧
      expect(dispatchRegistry.get('T-cyc-a')?.status).toBe('in_flight');
      expect(__cycleHardTimersForTest().map((t) => t.sessionId)).toEqual([sessChatId]); // 重挂照旧
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('顺延提示行落库失败'),
        expect.objectContaining({ sessionId: sessChatId, cycleNo: 1 }),
      );
    } finally {
      insertMessageFailState.armed = false;
    }
  });

  it('③-D8 顺延重挂窗口随设置正向变化：窗口内 60→30，第二跳恰在 30min（行为锁）', async () => {
    const infoSpy = vi.spyOn(logger, 'info');
    const deferCount = (): number =>
      infoSpy.mock.calls.filter((c) => String(c[0]).includes('顺延')).length;
    await setupCycle();
    updateGlobalSettings({ cycleHardTimeoutMin: 30 });
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1); // 第一跳（旧窗口 60 到期）→ 顺延 #1（重挂读 30，回调在 60min 整执行）
    expect(deferCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 2); // 距第二跳（90min 处）还剩 1ms：不触发
    expect(deferCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1); // 恰到 90min：第二跳 → 顺延 #2
    expect(deferCount()).toBe(2);
    expect(hasOpenCycle(sessChatId).open).toBe(true); // 链恒在途：两轮顺延未闭合
  });

  it('③-D9 顺延后链落定 + natural 闭合先于下一跳：重挂定时器被 disarm、无迟到触发', async () => {
    const { svc, pm } = await setupCycle();
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1); // 顺延 #1 → 重挂在位
    expect(__cycleHardTimersForTest().map((t) => t.sessionId)).toEqual([sessChatId]); // 前提自证
    dispatchRegistry.settle('T-cyc-a', 'completed', '测试落定');
    dispatchRegistry.settle('T-cyc-b', 'completed', '测试落定');
    expect(svc.endCycle(sessChatId, 'natural').status).toBe('closed');
    expect(__cycleHardTimersForTest()).toEqual([]); // 闭合 disarm 掉重挂定时器
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1_000); // 推进过下一跳点
    expect(hasOpenCycle(sessChatId).open).toBe(false); // 周期保持 closed
    expect(pm.steer).not.toHaveBeenCalled(); // 无 timeout 补发注入（迟到定时器也过不了 cycleNo 复核）
  });

  it('③-B4 硬超时回调 fail-soft：endCycle 抛错不逃出回调——warn 留痕，收尾叫起仍发出', async () => {
    // B4：onCycleHardTimeout 的 endCycle 调用此前没有包——闭合抛错时异常冒到
    // 看门狗 fire 的兜底 catch（记 error 吞掉），收尾叫起随之丢失：主 agent 与
    // 用户都不知道周期到了时限（docstring「各步 fail-soft」失实）。真实抛点：
    // mock runner 的 notifyCycleClosed（d 步广播循环内无保护——mock 仅 runner，
    // 进程边界）。场景无车道：收尾叫起直接派发 executeTask（可观察）
    const { svc, pm } = mkRouter();
    await seedDispatch(svc, 'T-b4-t'); // 落锚点 + 武装看门狗（生产时序）
    dispatchRegistry.settle('T-b4-t', 'failed', '测试落定'); // 到点无在途才真正触发 fire 路径（顺延语义）
    pm.notifyCycleClosed.mockImplementation(() => {
      throw new Error('cycle-closed 广播炸了');
    });
    const warnSpy = vi.spyOn(logger, 'warn');
    const errorSpy = vi.spyOn(logger, 'error');

    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1_000);

    // 修复前：异常逃出 onCycleHardTimeout → fire 兜底记 error；收尾叫起永不
    // 发生（executeTask 0 次）——两条断言均红。修复后：闭合失败自兜底
    // （warn 带上下文），fire 的 error 兜底不再触发
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('硬超时'),
      expect.objectContaining({
        sessionId: sessChatId,
        cycleNo: 1,
        assignmentId: 'inst-pm',
        error: 'cycle-closed 广播炸了', // 修复环 Minor 5：error 字段非空（精确到注入的错）
      }),
    );
    // 闭合失败之后仍然执行收尾叫起——让主 agent 和用户知道周期到了时限
    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    const cfg = pm.executeTask.mock.calls[0]![0] as TaskConfig;
    expect(cfg.turnKind).toBe('wake');
    // 修复环 Minor 4：半闭合状态钉住（评审探针实测的三项）——闭合失败后锚点
    // 仍 open、没有汇总卡、看门狗表已清。有意识的决定（控制方裁定）：**不在**
    // catch 里补一次闭合或重挂看门狗——主 agent 已被收尾叫起通知一次，周期
    // 由下一个空闲边沿（idle 判定的 closeOrRemindOnIdle / 用户急停）收口
    // （对照：正常闭合路径落的最终汇总卡变体是 `normal` 而不是 `timeout`——
    // 本用例断言的是「没有汇总卡」这一事实，与变体取值无关）
    expect(hasOpenCycle(sessChatId).open).toBe(true);
    expect(getCycleSummary(sessChatId, 1)).toBeNull();
    expect(__cycleHardTimersForTest()).toEqual([]);
  });

  it('③ 0=关：settings 关闭看门狗——锚点落库不武装，超时不触发', async () => {
    updateGlobalSettings({ cycleHardTimeoutMin: 0 });
    expect(getGlobalSettings().cycleHardTimeoutMin).toBe(0);
    await setupCycle();

    expect(__cycleHardTimersForTest()).toEqual([]); // 不武装
    await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60_000); // 一周后
    expect(hasOpenCycle(sessChatId).open).toBe(true); // 周期不受看门狗影响
    expect(dispatchRegistry.get('T-cyc-a')?.status).toBe('in_flight');
  });

  it('③ settings 读写往返：自定义值经 global settings 既有读写面生效', () => {
    updateGlobalSettings({ cycleHardTimeoutMin: 90 });
    expect(getGlobalSettings().cycleHardTimeoutMin).toBe(90);
    updateGlobalSettings({ cycleHardTimeoutMin: 0 });
    expect(getGlobalSettings().cycleHardTimeoutMin).toBe(0);
  });

  it('③-续 超时触发时周期已闭合（用户先行 endCycle）→ 定时器不重复作用', async () => {
    const { svc, pm } = await setupCycle();
    svc.endCycle(sessChatId, 'user');
    // 定时器已被 endCycle 取消——时钟推进不再触发注入（user 零注入；若看门狗
    // 迟发会以 timeout 补一发 steer，此断言同时锁住「不补发」）
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 5_000);
    expect(pm.steer).not.toHaveBeenCalled();
    expect(hasOpenCycle(sessChatId).open).toBe(false);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ⑤ P2 停止切片 Task 2：endCycle('user') = 停止语义（零登记 / 零 steer / interrupted）
// ══════════════════════════════════════════════════════════════════════════

describe('⑤ endCycle(user) 停止语义（P2 Task 2）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetCycleGuardForTest();
    cycleGuardSpy.registerCycleEscalations.mockClear();
    cycleGuardSpy.registerCycleEscalation.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    __resetCycleGuardForTest();
  });

  /** 队长车道 + 2 条真实注册链（同 ①②③ 的 setupCycle 形状，任务 id 独立隔离） */
  async function setupStopCycle(): Promise<{
    svc: RouterService;
    pm: ReturnType<typeof mkLifecycleRunner>;
    sub: ReturnType<typeof mkLifecycleRunner>;
  }> {
    const { svc, pm, sub } = mkRouter();
    registerLane(sessChatId, {
      taskId: null,
      streamSessionId: 'ss-lane-stop',
      assignmentId: 'inst-pm',
    });
    await seedDispatch(svc, 'T-p2-a', { pmStream: 'ss-lane-stop' });
    await seedDispatch(svc, 'T-p2-b', { pmStream: 'ss-lane-stop' });
    return { svc, pm, sub };
  }

  it('⑤a 停止：零 registerCycleEscalations 调用（spy）+ 零登记（行为）+ 零 steer + verdicts 全 interrupted + user_ended 卡含「由用户停止」', async () => {
    const { svc, pm, sub } = await setupStopCycle();
    expect(cycleTaskIds(sessChatId, 1)).toEqual(['T-p2-a', 'T-p2-b']);

    const out = svc.endCycle(sessChatId, 'user');
    expect(out).toEqual({ status: 'closed', cycleNo: 1, abortedChains: ['T-p2-a', 'T-p2-b'] });

    // 零登记（P2 语义：停止不升级——旧 b0「user/timeout 未决链升级人工」对 user 退役）
    expect(cycleGuardSpy.registerCycleEscalations).not.toHaveBeenCalled();
    expect(cycleGuardSpy.registerCycleEscalation).not.toHaveBeenCalled();
    expect(listCycleEscalations(sessChatId, 1)).toHaveLength(0);
    expect(isChainEscalated('T-p2-a')).toBe(false);

    // 零 steer：停止不注入聚合标记（队长不进部分结果聚合轮）
    expect(pm.steer).not.toHaveBeenCalled();

    // 链收口照旧（b 步族三件套不受停止语义影响）
    expect(dispatchRegistry.get('T-p2-a')?.status).toBe('cancelled');
    expect(getTask('T-p2-b')?.status).toBe('cancelled');
    expect(sub.abortStream).toHaveBeenCalledWith('ss-T-p2-a');

    // 汇总卡：user_ended 变体 + 未收口链（abort 收口 cancelled）一律 interrupted
    // + 文案含「由用户停止」且四段计数含「2 已中断」——删「未决链已升级人工」尾注
    const summary = getCycleSummary(sessChatId, 1);
    expect(summary).not.toBeNull();
    expect(summary!.variant).toBe('user_ended');
    expect(summary!.verdicts).toEqual([
      { taskId: 'T-p2-a', outcome: 'interrupted', note: '已中断（用户停止）' },
      { taskId: 'T-p2-b', outcome: 'interrupted', note: '已中断（用户停止）' },
    ]);
    expect(summary!.conclusion).toBe(
      '周期 #1 由用户停止——2 条链：0 已返回 / 0 未完成 / 0 升级人工 / 2 已中断。',
    );
    // cycle-closed 广播照旧（d 步）+ 锚点闭合
    expect(pm.notifyCycleClosed).toHaveBeenCalledWith(sessChatId, 1);
    expect(hasOpenCycle(sessChatId).open).toBe(false);
  });

  it('⑤b 已完成链保留原结论：交回即完成（completed）的链 verdict=accepted（完成是真实终局，不随停止改写）', async () => {
    const { svc, pm } = await setupStopCycle();
    // 链 A 回执到达时队长回合已收尾（hasActiveForSession=false）——回执走
    // 攒齐暂存而非忙时注入，endCycle 的「零 steer」断言不被回执注入污染
    pm.hasActiveForSession.mockReturnValue(false);
    // 链 A 回执 → 落定直达 completed（交回即完成，2026-11-29 设计 §5.2）
    await svc.routeEvent(
      mkEvent(
        TASK_REPLY_EVENT_TYPE,
        { task_id: 'T-p2-a', status: 'completed', body: '回执:A', reply_to: 'inst-pm' },
        'agent-inst-sub1',
      ),
      'owner',
      null,
      'inst-sub1',
    );
    await vi.advanceTimersByTimeAsync(20);
    expect(getTask('T-p2-a')?.status).toBe('completed');

    const out = svc.endCycle(sessChatId, 'user');
    expect(out).toEqual({ status: 'closed', cycleNo: 1, abortedChains: ['T-p2-b'] });

    // 已验收链保留 accepted；在途链 interrupted——零登记零 steer 照旧
    const summary = getCycleSummary(sessChatId, 1);
    expect(summary).not.toBeNull();
    const byTask = new Map(summary!.verdicts.map((v) => [v.taskId, v.outcome] as const));
    expect(byTask.get('T-p2-a')).toBe('accepted');
    expect(byTask.get('T-p2-b')).toBe('interrupted');
    expect(cycleGuardSpy.registerCycleEscalations).not.toHaveBeenCalled();
    expect(cycleGuardSpy.registerCycleEscalation).not.toHaveBeenCalled();
    expect(pm.steer).not.toHaveBeenCalled();
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ① 子进程真实语义（dispatch-wait 级）：cycle_ended 回填 + cycleSessions 清
// ══════════════════════════════════════════════════════════════════════════

describe('① 子进程真实语义（dispatch-wait 级）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('① resolveCycleEnded：挂起批回填 {"status":"cycle_ended","reason"}；applyCycleClosed 清语境 → 下一次 dispatch 恢复 stage 超时（门禁锁）', async () => {
    const cfg = makeConfig();
    // 派发不等待（2026-11-26 §6.2）后等待由 waitForTaskReply 显式注册——
    // 本组（dispatch-wait 级）锁的 cycle_ended 回填 / 语境清语义不受影响
    executeDispatch('ui', 'A 任务', cfg, 'ss-c1', 'ss-pm-lead', sessChatId);
    executeDispatch('fe', 'B 任务', cfg, 'ss-c2', 'ss-pm-lead', sessChatId);
    const contents = dispatchContents();
    expect(contents).toHaveLength(2);
    const p1 = waitForTaskReply(contents[0]!.task_id as string, 'ui', cfg, sessChatId, 'ss-c1', undefined, undefined, 'ss-pm-lead');
    const p2 = waitForTaskReply(contents[1]!.task_id as string, 'fe', cfg, sessChatId, 'ss-c2', undefined, undefined, 'ss-pm-lead');
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });
    expect(sessionCycleCtx(sessChatId)).toEqual({ cycleNo: 1 });

    // 周期中止：本流挂起批全量回填 cycle_ended
    const interrupted = resolveCycleEnded('ss-pm-lead', 'user');
    expect([...interrupted].sort()).toEqual(
      contents.map((c) => c.task_id as string).sort(),
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(JSON.parse(r1.body)).toEqual({ status: 'cycle_ended', reason: 'user' });
    expect(JSON.parse(r2.body)).toEqual({ status: 'cycle_ended', reason: 'user' });
    expect(r1.toolCallsUsed).toBe(0);

    // cycle-closed 通道子进程半边：applyCycleClosed 清 cycleSessions
    applyCycleClosed(sessChatId, 1);
    expect(sessionCycleCtx(sessChatId)).toBeUndefined();

    // 迟到 / 异 cycleNo 闭合不清新周期语境（防陈旧闭合误伤）
    applyCycleContext(sessChatId, 2);
    applyCycleClosed(sessChatId, 1);
    expect(sessionCycleCtx(sessChatId)).toEqual({ cycleNo: 2 });
    applyCycleClosed(sessChatId, 2);
    expect(sessionCycleCtx(sessChatId)).toBeUndefined();

    // 门禁锁：语境清后，同会话新等待不再携带周期语境 → stage 超时恢复（3+6min 拒绝）。
    // 派发不等待（2026-11-26 §6.2）后 executeDispatch 不注册等待——超时恢复的
    // 载体是 waitForTaskReply（wait_chains 的阻塞等待原语，cycleCtx 同为第 7 参）。
    // ctx 解析照生产链（runtime-entry doExecuteTool：sessionCycleCtx(executionSessionId)
    // 解析后透传）——先断言解析结果为 undefined 再透传，
    // 防「不传参恰好也不装超时」的假等价（T5 评审 2a）。
    // 断言先挂再推时钟——reject 在时钟推进中落地，晚挂 handler 会留一个
    // microtask 边界的无主 rejection（vitest 报 Unhandled）
    executeDispatch('ui', 'C 任务', cfg, 'ss-c3', 'ss-pm-lead', sessChatId);
    const p3ctx = sessionCycleCtx(sessChatId);
    expect(p3ctx).toBeUndefined();
    const p3 = waitForTaskReply(
      dispatchContents().at(-1)!.task_id as string,
      'ui',
      cfg,
      sessChatId,
      'ss-c3',
      undefined,
      p3ctx,
      'ss-pm-lead',
    );
    const p3rejection = expect(p3).rejects.toThrow('回执超时');
    await vi.advanceTimersByTimeAsync(180_000 + 360_000);
    await p3rejection;
  });

  it('① handleCycleClosedIpc：非法载荷静默忽略（不抛不误清）；合法载荷清语境', () => {
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });
    expect(() => handleCycleClosedIpc(null)).not.toThrow();
    expect(() => handleCycleClosedIpc({ type: 'cycle-closed' })).not.toThrow();
    expect(() =>
      handleCycleClosedIpc({ type: 'cycle-closed', sessionId: 1, cycleNo: 1 }),
    ).not.toThrow();
    expect(() =>
      handleCycleClosedIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 }),
    ).not.toThrow(); // 异类型不误消费
    expect(sessionCycleCtx(sessChatId)).toEqual({ cycleNo: 1 });

    handleCycleClosedIpc({ type: 'cycle-closed', sessionId: sessChatId, cycleNo: 1 });
    expect(sessionCycleCtx(sessChatId)).toBeUndefined();
  });

  it('① cycle-closed 走真实 child IPC 监听器：createTaskMessageListener 分发表 + emitChildIpcMessage 投递（T5 评审 2b）', () => {
    // 生产装配形态：runtime-entry main() 经 createTaskMessageListener 注册
    // process.on('message')——此处注册同款工厂产出，消息经 emitChildIpcMessage
    // 直投全部 'message' 监听者（同 diff 内 steer 分支先例）。消费不经过手写
    // 调用——分发表本体（cycle-context → applyCycleContext / cycle-closed →
    // applyCycleClosed）在真实监听器上执行。
    const listener = createTaskMessageListener(makeConfig(), makeContext());
    process.on('message', listener);
    try {
      emitChildIpcMessage({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 3 });
      expect(sessionCycleCtx(sessChatId)).toEqual({ cycleNo: 3 });

      emitChildIpcMessage({ type: 'cycle-closed', sessionId: sessChatId, cycleNo: 3 });
      expect(sessionCycleCtx(sessChatId)).toBeUndefined();

      // 迟到旧周期闭合不清新周期语境（监听器内 applyCycleClosed 的 cycleNo 匹配防御）
      emitChildIpcMessage({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 4 });
      emitChildIpcMessage({ type: 'cycle-closed', sessionId: sessChatId, cycleNo: 3 });
      expect(sessionCycleCtx(sessChatId)).toEqual({ cycleNo: 4 });

      // 非法载荷经监听器静默忽略（NaN cycleNo——T6 收紧后的 Number.isFinite 门）
      emitChildIpcMessage({ type: 'cycle-context', sessionId: sessChatId, cycleNo: Number.NaN });
      expect(sessionCycleCtx(sessChatId)).toEqual({ cycleNo: 4 });
    } finally {
      process.off('message', listener);
    }
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ① runChatLoop 级：周期中止标记 → cycle_ended 回填 → 回合进入聚合
// ══════════════════════════════════════════════════════════════════════════

/** MemoryProvider stub（dispatch-parallel.test.ts 同款） */
const stubMemoryProvider: MemoryProvider = {
  getTaskContext: async () => null,
  getConversationContext: async () => ({ messages: [] }),
  getAgentContext: async () => ({ preferences: [], learnedPatterns: [] }),
  getUserContext: async () => ({ preferences: [] }),
  getWorkspaceContext: async () => null,
  getPinnedContext: async () => ({ hint: '', truncatedCount: 0, pinnedIds: [] }),
  searchMemories: async () => { throw new Error('测试 stub 不落库'); },
  saveMemory: async () => { throw new Error('测试 stub 不落库'); },
  deleteMemory: async () => { throw new Error('测试 stub 不落库'); },
};

const sentChunks: unknown[] = [];

function steerChunks(): Array<{ body?: string }> {
  return sentChunks.filter((c) => (c as { type?: string }).type === 'steer') as Array<{
    body?: string;
  }>;
}

function makeMainConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return makeConfig({ isLeader: true, ...overrides });
}

function makeContext(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  const mockWsFs = {
    readFile: vi.fn().mockResolvedValue(Buffer.from('mock file content')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    listDir: vi.fn().mockResolvedValue([]),
    assertInWorkspace: (p: string) => path.resolve('/tmp/test', p),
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
    roomId: '!room:localhost',
    streamSessionId: 'test-session',
    sendStreamChunk: () => {},
    toolModules: buildToolRegistry({
      wsFs: mockWsFs,
      workspaceId: 'ws',
      workspaceDir: '/tmp/test',
      creatorUserId: '@owner:test',
      skillRegistry: mockSkillRegistry,
      streamSessionId: 'test-session',
      roomId: '!room:localhost',
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [], deniedTools: [] },
    }),
    ...overrides,
  };
}

/** 读取 chatStream 各轮调用参数（messages） */
function chatStreamMessages(): Array<Array<{ role: string; toolCallId?: string; content: string }>> {
  const provider = vi.mocked(createLLMProvider).mock.results[0]!.value as {
    chatStream: ReturnType<typeof vi.fn>;
  };
  return provider.chatStream.mock.calls.map(
    (call) => call[0] as Array<{ role: string; toolCallId?: string; content: string }>,
  );
}

describe('① 周期中止标记 → 回合聚合（runChatLoop 级）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sentChunks.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);
    // runChatLoop 的流 chunk（含 steer 事件）经 process.send——并入 sentChunks 收集
    installSendInterceptor((msg) => sentChunks.push(msg));
  });
  afterEach(() => {
    vi.useRealTimers();
    __resetMemoryProviderForTest();
  });

  it('① 挂起中周期中止（steer cycleEnded）→ wait_chains 两链等待全量 cycle_ended 解除 + 决策轮含周期结束注入行 + 聚合收尾', async () => {
    // 载体重建（Task 7/C 段第 9 条——只换载体、保留断言意图）：派发不再等待
    // （2026-11-26 §6.2）后「队内挂起等待」的唯一入口是 wait_chains——队长
    // 回合在跑、对两条裸派发链 wait_chains 挂起在册，收到 cycleEnded 的
    // steer 后两个等待以 cycle_ended 解除，周期结束的注入行进入上下文。
    // （原载体 = dispatch 工具各自挂起，派发不等待后失效，2026-11-26 起红。）
    const cfg = makeConfig();
    // 裸派发两链（真实派发事件，不注册等待者）+ 周期链集快照（wait_chains
    // 准入门的前提，主进程 routeDispatch 落锚点后下发的生产时序）
    executeDispatch('ui', 'A 任务', cfg, 'ss-c1', 'ss-pm-lead', sessChatId);
    executeDispatch('fe', 'B 任务', cfg, 'ss-c2', 'ss-pm-lead', sessChatId);
    const contents = dispatchContents();
    expect(contents).toHaveLength(2);
    const ids = contents.map((c) => c.task_id as string);
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1, taskIds: ids });

    // 队长回合首轮：对两链 wait_chains（挂起等回执）
    const cW = { id: 'cW', name: 'wait_chains', arguments: { taskIds: ids } };
    let callIndex = 0;
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        if (callIndex === 0) {
          callIndex++;
          yield { type: 'tool_use', toolCall: cW };
          yield { type: 'done', finishReason: 'tool_use' };
          return;
        }
        yield { type: 'text', content: '阶段性总结：A 链部分结果可用，B 链被中止' };
        yield { type: 'done', finishReason: 'stop' };
      }),
    });

    const loopPromise = runChatLoop(
      sessChatId,
      '并行查',
      makeMainConfig(),
      makeContext(),
      undefined,
      undefined,
      undefined,
      'ss-cyc-1',
    );

    // 首轮 LLM + wait_chains 注册等待挂起（微任务冲刷）——两链等待全部在册
    await vi.advanceTimersByTimeAsync(0);
    expect(__pendingWaitCountForTest()).toBe(2);

    // 周期中止注入到达（endCycle 注入载荷的子进程消费半边：user_note + cycleEnded）
    emitChildIpcMessage({
      type: 'steer',
      streamSessionId: 'ss-cyc-1',
      body: '【周期结束】用户已手动结束本对话周期。请基于已收回的部分结果聚合收尾。',
      injectKind: 'user_note',
      cycleEnded: 'user',
    });

    const loopResult = await loopPromise;
    // wait_chains 等待以 cycle_ended 解除：两链都被回填（不是 injected、不是
    // reject——工具结果正常回填，allSettled 并行段不进中断分支）
    const round2 = chatStreamMessages()[1]!;
    const waitResultMsg = round2.find((m) => m.role === 'tool' && m.toolCallId === 'cW');
    expect(waitResultMsg).toBeDefined();
    const parsed = JSON.parse(waitResultMsg!.content) as {
      done: Array<{ taskId: string; status: string; body: string }>;
      notes: string[];
    };
    expect(parsed.done.map((d) => d.taskId)).toEqual(ids);
    for (const entry of parsed.done) {
      expect(entry.status).toBe('cycle_ended');
      expect(JSON.parse(entry.body)).toEqual({ status: 'cycle_ended', reason: 'user' });
    }
    // 周期结束说明经 [用户中途补充] 进入聚合轮上下文（部分结果语境）
    expect(
      round2.some(
        (m) => m.role === 'user' && m.content.includes('[用户中途补充]') && m.content.includes('周期结束'),
      ),
    ).toBe(true);
    // 回合以聚合终文收尾 + steer 事件已 emit（持久化链路由 drain 统一发出）
    expect(loopResult).toContain('阶段性总结');
    expect(steerChunks().some((c) => (c.body ?? '').includes('周期结束'))).toBe(true);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ④ boot 孤儿锚点收口（崩溃防线——Review Focus ③ 最后一层）
// ══════════════════════════════════════════════════════════════════════════

describe('④ boot 孤儿锚点收口', () => {
  /** 回拨锚点行 created_at（messages.created_at 为 ms 纪元） */
  function backdateAnchors(sessionId: string, minusMs: number): void {
    getDb()
      .prepare(
        `UPDATE messages SET created_at = created_at - ? WHERE session_id = ? AND event_type = 'cycle_anchor'`,
      )
      .run(minusMs, sessionId);
  }

  it('④ 超时已过 + 无在途链 → 扫描闭合（防 hasOpenCycle 永真退化）', () => {
    insertCycleAnchor(sessChatId, ['T-gone']);
    backdateAnchors(sessChatId, 61 * 60_000); // 默认 60min 已过
    const closed = sweepOrphanCycleAnchors();
    expect(closed).toBe(1);
    expect(hasOpenCycle(sessChatId).open).toBe(false);
  });

  it('④ 未超时（新鲜锚点）→ 保持 open（周期可被恢复语义唤醒）', () => {
    insertCycleAnchor(sessChatId, []);
    expect(sweepOrphanCycleAnchors()).toBe(0);
    expect(hasOpenCycle(sessChatId).open).toBe(true);
  });

  it('④ 超时已过但在途链在场 → 保持 open（链仍活，周期不误闭）', async () => {
    insertCycleAnchor(sessChatId, []);
    const { svc } = mkRouter();
    await seedDispatch(svc, 'T-orphan-live');
    backdateAnchors(sessChatId, 61 * 60_000);
    expect(dispatchRegistry.get('T-orphan-live')?.status).toBe('in_flight');
    expect(sweepOrphanCycleAnchors()).toBe(0);
    expect(hasOpenCycle(sessChatId).open).toBe(true);
  });

  it('④ 0=关：看门狗停用——孤儿锚点不自动闭合', () => {
    updateGlobalSettings({ cycleHardTimeoutMin: 0 });
    insertCycleAnchor(sessChatId, []);
    backdateAnchors(sessChatId, 30 * 24 * 60 * 60_000);
    expect(sweepOrphanCycleAnchors()).toBe(0);
    expect(hasOpenCycle(sessChatId).open).toBe(true);
  });

  it('④ RouterService.start() 接线：boot 启动即扫（超时孤儿闭合）', () => {
    insertCycleAnchor(sessChatId, []);
    backdateAnchors(sessChatId, 61 * 60_000);
    const { svc } = mkRouter();
    svc.start();
    svc.stop();
    expect(hasOpenCycle(sessChatId).open).toBe(false);
  });
});
