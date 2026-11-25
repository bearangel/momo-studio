// electron/tests/agent/cycle-closing-guard.test.ts
//
// 对话周期模型 C2 Task 3：回合结束守卫回归锁（spec §6 闭合不变量 / §6.3
// 三次拦截上限 / §6.4 三态终局 + §7 守卫拦截行）。六向覆盖（brief 五向 +
// Review Focus ⑤ 通道隔离）：
//   ① 带 1 条 submitted 尝试闭合 → 拦截 → 续跑轮（指令含未决链清单）→
//      队长 accept_task → 二次闭合通过（natural 闭合 + 锚点 closed）
//   ② 3 次拦截 → 升级闭合（未决链 escalated 登记问题包 + 锚点 closed +
//      在途链被 endCycle('guard') 收口）
//   ③ waiting_leader 链（registry in_flight + needs_input）= 未决（拦截）
//   ④ waiting_user 已登记问题包 = 合法放行（allow + natural 闭合）
//   ⑤ 错误路径（runTaskChatLoop catch）同样守卫——查询过账 + 拦截计数 +
//      失败回执 / task-end 照发（死亡向上传播）
//   ⑥ 守卫注入与用户注入通道隔离：守卫指令随响应立即下发（零 steer、不排
//      8s 防抖队），用户注入队列不受守卫拦截影响、按窗口原样投递
//
// 夹具保真度（momo-test-rules）：真实 SQLite + 真实 repo + 真实 RouterService
// / 内部事件桥 / routeDispatch / routeTaskReply / routeCycleGuardQuery；mock
// 只落在进程边界（process.send / llm-provider / electron BrowserWindow）与
// PM runner（结构 mock——notifyCycleContext / notifyCycleGuardResponse /
// notifyTaskReply / steer 按 AgentRunner 线协议经 emitChildIpcMessage 直投，
// 生产 child.send 的等价到达面）。PM 回合经真实 runChatLoop / runTaskChatLoop
// 驱动；链 id 由真实 routeDispatch 生成（跨模块 ID 单点生成契约）。
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（cycle-inject.test.ts 同款；routeDispatch → lane-status 链路消费）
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
import { getTask } from '../../src/main/storage/tasks/repo';
import { runChatLoop, runTaskChatLoop, createTaskMessageListener, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import {
  RouterService,
  INJECT_DEBOUNCE_MS,
  __resetCycleInjectForTest,
} from '../../src/main/agent/router-service';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import { createLLMProvider } from '../../src/main/agent/llm-provider';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import { setBridgeRouter, handleChildMessage } from '../../src/main/agent/internal-event-bridge';
import {
  GUARD_INTERCEPT_LIMIT,
  guardInterceptCount,
  isChainEscalated,
  listCycleEscalations,
  listUndecidedCycleChains,
  buildGuardInstruction,
  registerCycleEscalation,
  __resetCycleGuardForTest,
} from '../../src/main/agent/cycle-guard';
import { insertHumanRequest, tryAnswer } from '../../src/main/storage/tasks/human-requests-repo';
import { hasOpenCycle } from '../../src/main/agent/cycle-state';
import { cycleGuardScope, __resetCycleStateForTest } from '../../src/main/agent/dispatch-wait';
import { __resetCycleTimersForTest } from '../../src/main/agent/cycle-lifecycle';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import { buildToolRegistry } from '../../src/main/agent/tools';
import { registerLane, __clearLaneForTest } from '../../src/main/agent/session-lane';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { emitChildIpcMessage } from './child-ipc-sim';

// === 夹具 ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-guard-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const sentEvents: InternalEventMsg[] = [];
/** 非内部事件上行（chunk / task-end） */
const childUpstream: Array<Record<string, unknown>> = [];
const originalSend = process.send;
let sessChatId = '';
let exitSpy: MockInstance<typeof process.exit>;
let prodListener: ((msg: unknown) => Promise<void>) | null = null;

/** PM 结构 mock runner：下行 IPC 按 AgentRunner 线协议直投本进程监听面 */
function mkPmRunner(steerResult = false): {
  runner: AgentRunner;
  guardRespond: ReturnType<typeof vi.fn>;
  cycleNotify: ReturnType<typeof vi.fn>;
  steer: ReturnType<typeof vi.fn>;
} {
  const guardRespond = vi.fn();
  const cycleNotify = vi.fn();
  const steer = vi.fn((): boolean => steerResult);
  const runner = {
    executeTask: vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
      streamSessionId: t.streamSessionId,
    })),
    steer,
    hasActiveForSession: vi.fn((): boolean => true),
    notifyTaskReply: vi.fn(async (reply: { taskId: string; status: string; body: string }): Promise<void> => {
      emitChildIpcMessage({ type: 'task-reply', reply: { ...reply, toolCallsUsed: 0 } });
    }),
    notifyCycleContext: cycleNotify.mockImplementation((sessionId: string, cycleNo: number, taskIds?: string[]) => {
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
  return { runner, guardRespond, cycleNotify, steer };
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

function makeMainConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-pm',
    agentUserId: 'agent-inst-pm',
    systemPrompt: 'x',
    modelName: 'pm-model',
    llmApiKey: 'k',
    workspaceDir: '/tmp',
    workspaceId: 'ws',
    role: 'main',
    isLeader: true,
    subAgents: [
      { slug: 'ui', assignmentId: 'inst-sub1', description: 'UI' },
    ],
    skills: [],
    mcpNames: [],
    allowedTools: [],
    deniedTools: [],
    devMode: false,
    maxToolCalls: -1,
    contextWindow: 0,
    outputTokens: 0,
    ...overrides,
  };
}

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

function makeContext(): RuntimeContext {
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
  };
}

/** 已发出的内部事件 content（按 eventType 过滤） */
function eventContents(eventType: string): Array<Record<string, unknown>> {
  return sentEvents.filter((e) => e.eventType === eventType).map((e) => e.content);
}

function dispatchContents(): Array<Record<string, unknown>> {
  return eventContents('io.momo-studio.dispatch');
}

/** PM provider 的 chatStream 各轮调用（messages 快照断言源） */
function pmChatCalls(): Array<Array<{ role: string; toolCallId?: string; content: string }>> {
  const provider = vi.mocked(createLLMProvider).mock.results[0]!.value as {
    chatStream: ReturnType<typeof vi.fn>;
  };
  return provider.chatStream.mock.calls.map(
    (call) => call[0] as Array<{ role: string; toolCallId?: string; content: string }>,
  );
}

/** 真实事件循环让步句柄：模块加载时（任何 useFakeTimers 之前）捕获的函数值
 * （vitest fake timers 会一并 fake setImmediate——须用 faking 前捕获的真身） */
const realSetImmediate = setImmediate.bind(globalThis);

/** fake 时钟下的确定性收敛（cycle-sync-roundtrip 同款加固）：每步先真实事件
 * 循环让步（微任务+macrotask 双冲刷）再推进 fake 时钟；预算 4000→20000 */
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

/** 经真实内部事件桥回执一条链（routeTaskReply：registry settle + 账本投影） */
function replyChain(taskId: string, status: string, body: string): void {
  handleChildMessage({
    type: INTERNAL_EVENT_MSG,
    eventType: 'io.momo-studio.task_reply',
    sessionId: sessChatId,
    sender: 'agent-inst-sub1',
    content: { task_id: taskId, status, body, reply_to: 'inst-pm' },
  });
}

/** 经真实内部事件桥发守卫查询（RouterService 级用例） */
function guardQuery(taskIds: string[]): void {
  handleChildMessage({
    type: INTERNAL_EVENT_MSG,
    eventType: 'io.momo-studio.cycle-guard-query',
    sessionId: sessChatId,
    sender: 'agent-inst-pm',
    content: { session_id: sessChatId, cycle_no: 1, task_ids: taskIds },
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
  __resetCycleInjectForTest();
  __resetCycleTimersForTest();
  __clearLaneForTest();
  sentEvents.length = 0;
  childUpstream.length = 0;
  __setMemoryProviderForTest(stubMemoryProvider);
  vi.useFakeTimers();

  // process.send 桩（cycle-sync-roundtrip 同款）：内部事件进真实桥；其余上行收集
  process.env.MOMO_RUNTIME_CHILD = '1';
  process.send = ((msg: unknown, callback?: (err: Error | null) => void): boolean => {
    const m = msg as InternalEventMsg;
    if (m?.type === INTERNAL_EVENT_MSG) {
      sentEvents.push(m);
      handleChildMessage(msg, m.sender);
    } else {
      childUpstream.push(msg as Record<string, unknown>);
    }
    if (callback) callback(null);
    return true;
  }) as NonNullable<typeof process.send>;

  // 生产子进程下行 IPC 消费面（runtime-entry main() 同款监听器）
  prodListener = createTaskMessageListener(makeMainConfig(), makeContext());
  process.on('message', prodListener);
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
});

afterEach(() => {
  if (prodListener) {
    process.off('message', prodListener);
    prodListener = null;
  }
  setBridgeRouter(null);
  process.send = originalSend;
  delete process.env.MOMO_RUNTIME_CHILD;
  exitSpy.mockRestore();
  vi.useRealTimers();
  __resetMemoryProviderForTest();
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
// ① runChatLoop 级：拦截续跑 → accept → natural 闭合（+ ⑥ 即时性面）
// ══════════════════════════════════════════════════════════════════════════

describe('① 拦截 → 续跑 accept → 二次闭合通过（runChatLoop 级）', () => {
  it('submitted 未决 → 拦截（指令含未决链清单）→ accept_task → natural 闭合 + 锚点 closed', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);

    // PM 脚本（动态：accept 轮需要真实链 id——dispatch 事件发出后捕获）
    let chainId = '';
    let callIndex = 0;
    vi.mocked(createLLMProvider).mockReset();
    vi.mocked(createLLMProvider).mockImplementation(((model: { model?: string }) => {
      if (model?.model !== 'pm-model') {
        return {
          chat: vi.fn(),
          chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
            yield { type: 'done', finishReason: 'stop' };
          }),
        };
      }
      return {
        chat: vi.fn(),
        chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
          callIndex++;
          if (callIndex === 1) {
            yield { type: 'tool_use', toolCall: { id: 'c-a', name: 'dispatch:ui', arguments: { task: '实现A' } } };
            yield { type: 'done', finishReason: 'tool_use' };
            return;
          }
          if (callIndex === 2) {
            yield { type: 'text', content: '初版结论' };
            yield { type: 'done', finishReason: 'stop' };
            return;
          }
          if (callIndex === 3) {
            // 守卫续跑轮：按真实链 id 验收
            yield {
              type: 'tool_use',
              toolCall: { id: 'c-acc', name: 'accept_task', arguments: { taskId: chainId } },
            };
            yield { type: 'done', finishReason: 'tool_use' };
            return;
          }
          yield { type: 'text', content: '已验收，最终结论' };
          yield { type: 'done', finishReason: 'stop' };
        }),
      };
    }) as unknown as typeof createLLMProvider);

    const loopPromise = runChatLoop(
      sessChatId,
      '派单',
      makeMainConfig(),
      makeContext(),
      undefined,
      undefined,
      undefined,
      'ss-guard-1',
    );

    // 派发事件经真实桥 → routeDispatch（锚点 + cycle-context 快照通知）
    await settleUntil(() => dispatchContents().length >= 1, 'dispatch 事件发出');
    chainId = dispatchContents()[0]!.task_id as string;
    await settleUntil(() => dispatchRegistry.get(chainId)?.status === 'in_flight', '链注册');
    // 周期语境已带链集快照到达子进程面（真实 routeDispatch → notifyCycleContext）
    await settleUntil(
      () => cycleGuardScope(sessChatId)?.taskIds.includes(chainId) === true,
      'cycle-context 快照到达',
    );

    // 链 settle（completed → 账本两段式第一段 submitted）
    replyChain(chainId, 'completed', '回执:实现A');
    await settleUntil(() => getTask(chainId)?.status === 'submitted', '链 submitted');

    // 聚合轮终文 → 守卫拦截 → 续跑轮（accept）→ 二次终文 → 放行
    const loopResult = await loopPromise;
    expect(loopResult).toContain('已验收，最终结论');

    const calls = pmChatCalls();
    expect(calls.length).toBe(4);
    // 续跑轮上下文：守卫指令为裸指令行（非 [用户中途补充] 包装）且含未决链
    // 清单（P1 Task 9 起按处置方式分组——submitted 链归「已提交待验收」组）
    const contRound = calls[2]!;
    const guardRow = contRound.find(
      (m) => m.role === 'user' && m.content.includes('【回合结束守卫】'),
    );
    expect(guardRow).toBeDefined();
    expect(guardRow!.content).toContain(chainId);
    expect(guardRow!.content).toContain('已提交待验收（accept_task / reject_task）');
    expect(guardRow!.content).not.toContain('[用户中途补充]');
    // accept 生效：任务 completed
    expect(getTask(chainId)?.status).toBe('completed');
    // 二次闭合通过 → natural 闭合：锚点 closed + 未升级 + 计数重置
    expect(hasOpenCycle(sessChatId).open).toBe(false);
    expect(isChainEscalated(chainId)).toBe(false);
    expect(guardInterceptCount(sessChatId, 1)).toBe(0);
    // 守卫裁决面：一次拦截 + 一次放行
    const decisions = pm.guardRespond.mock.calls.map((c) => (c as unknown[])[2]);
    expect(decisions).toEqual(['intercept', 'allow']);
    // 守卫联动查询 wire 级发出锁（P4 测试补强③，本条承接收紧为载荷断言）：
    // 锁 wire 条数与载荷 = 周期语境快照（裁决面断言只覆盖主进程应答侧）——
    // 漏发 / 错发查询（如通道门倒置退化为本地 allow）、或快照字段错位
    // （session_id / cycle_no / task_ids 任一失真）此断言红
    const guardQueries = eventContents('io.momo-studio.cycle-guard-query');
    expect(guardQueries).toHaveLength(2);
    expect(guardQueries.map((q) => [q.session_id, q.cycle_no, q.task_ids])).toEqual([
      [sessChatId, 1, [chainId]],
      [sessChatId, 1, [chainId]],
    ]);
    // ⑥ 即时性：守卫指令不经 steer 通道（与用户注入通道隔离）
    expect(pm.steer).not.toHaveBeenCalled();
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ②③④⑥ RouterService 级：裁决面行为锁
// ══════════════════════════════════════════════════════════════════════════

describe('②③④⑥ 主进程裁决面（RouterService 级）', () => {
  it('② 3 次拦截 → 第 4 次升级闭合：未决链 escalated 登记 + 在途链 endCycle 收口 + 锚点 closed', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-g-sub', 'ss-g-sub');
    seedChain('T-g-fly', 'ss-g-fly');
    replyChain('T-g-sub', 'completed', '回执');
    await settleUntil(() => getTask('T-g-sub')?.status === 'submitted', '链 submitted');
    const anchorTaskIds = ['T-g-sub', 'T-g-fly'];

    // 三次拦截：逐次计数 + 指令携带未决链清单
    for (let i = 1; i <= GUARD_INTERCEPT_LIMIT; i++) {
      guardQuery(anchorTaskIds);
      await settleUntil(() => pm.guardRespond.mock.calls.length >= i, `第 ${i} 次裁决`);
      expect(guardInterceptCount(sessChatId, 1)).toBe(i);
      const last = pm.guardRespond.mock.calls.at(-1) as unknown as [string, number, string, string?];
      expect(last[2]).toBe('intercept');
      expect(last[3]).toContain('T-g-sub');
      expect(last[3]).toContain('T-g-fly');
    }

    // 第 4 次：升级闭合
    guardQuery(anchorTaskIds);
    await settleUntil(() => pm.guardRespond.mock.calls.length >= 4, '第 4 次裁决');
    const escalated = pm.guardRespond.mock.calls.at(-1) as unknown as [string, number, string];
    expect(escalated[2]).toBe('escalated');
    // 未决链全部登记问题包（source=guard）；任务行保持 submitted（登记面归守卫，
    // 汇总卡渲染归 Task 4）
    expect(isChainEscalated('T-g-sub')).toBe(true);
    expect(isChainEscalated('T-g-fly')).toBe(true);
    expect(listCycleEscalations(sessChatId, 1)).toHaveLength(2);
    expect(getTask('T-g-sub')?.status).toBe('submitted');
    // 在途链被 endCycle('guard') 收口（族三件套）
    expect(dispatchRegistry.get('T-g-fly')?.status).toBe('cancelled');
    // 锚点 closed + 计数重置
    expect(hasOpenCycle(sessChatId).open).toBe(false);
    expect(guardInterceptCount(sessChatId, 1)).toBe(0);
  });

  it('③ waiting_leader 链（in_flight + needs_input）= 未决（拦截，指令带裁决标签）', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-wl', 'ss-wl');
    replyChain(
      'T-wl',
      'needs_input',
      JSON.stringify({ adjudication: { title: '二选一', prompt: 'p', options: [] } }),
    );
    await settleUntil(() => dispatchRegistry.get('T-wl')?.outcome === 'needs_input', 'needs_input 落定');

    guardQuery(['T-wl']);
    await settleUntil(() => pm.guardRespond.mock.calls.length >= 1, '裁决到达');
    const last = pm.guardRespond.mock.calls.at(-1) as unknown as [string, number, string, string?];
    expect(last[2]).toBe('intercept');
    expect(last[3]).toContain('T-wl');
    expect(last[3]).toContain('等待你的裁决');
    // 周期未闭合（拦截不放行）
    expect(hasOpenCycle(sessChatId).open).toBe(true);
  });

  it('④ waiting_user 已登记问题包 = 合法放行（allow + natural 闭合）', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-wu', 'ss-wu');
    replyChain(
      'T-wu',
      'needs_input',
      JSON.stringify({ adjudication: { title: 't', prompt: 'p', options: [] } }),
    );
    await settleUntil(() => dispatchRegistry.get('T-wu')?.outcome === 'needs_input', 'needs_input 落定');
    // 队长周期内主动升级（5.3 决议 A）：登记问题包 → 周期视角合法终态
    registerCycleEscalation('T-wu', { sessionId: sessChatId, cycleNo: 1, source: 'leader', note: '需用户拍板' });

    guardQuery(['T-wu']);
    await settleUntil(() => pm.guardRespond.mock.calls.length >= 1, '裁决到达');
    const last = pm.guardRespond.mock.calls.at(-1) as unknown as [string, number, string];
    expect(last[2]).toBe('allow');
    // 全部已表态 → natural 闭合
    expect(hasOpenCycle(sessChatId).open).toBe(false);
  });

  it('⑥ 通道隔离：守卫指令立即响应（零 steer），用户注入队列不受扰、按 8s 窗口投递', async () => {
    const pm = mkPmRunner(true);
    const svc = mkSvc(pm);
    seedChain('T-iso', 'ss-iso');
    await settleUntil(() => dispatchRegistry.get('T-iso')?.status === 'in_flight', '链注册');
    registerLane(sessChatId, { taskId: null, streamSessionId: 'ss-lane-iso', assignmentId: 'inst-pm' });

    // 用户消息进 8s 合批窗口（锚点 open + 车道活）
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '用户补充说明' });
    await vi.advanceTimersByTimeAsync(50);
    expect(pm.steer).not.toHaveBeenCalled();

    // 守卫查询（未决链在场 → 拦截）：立即裁决下发，不等任何定时器
    guardQuery(['T-iso']);
    await settleUntil(() => pm.guardRespond.mock.calls.length >= 1, '守卫裁决到达');
    expect((pm.guardRespond.mock.calls[0] as unknown[])[2]).toBe('intercept');
    // 守卫不经 steer 通道 / 不消费注入队列
    expect(pm.steer).not.toHaveBeenCalled();

    // 用户注入照旧按窗口投递（队列未被守卫触碰）
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS - 50 - 1);
    expect(pm.steer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(pm.steer).toHaveBeenCalledTimes(1);
    const [stream, body, , kind] = pm.steer.mock.calls[0] as [string, string, unknown, string];
    expect(stream).toBe('ss-lane-iso');
    expect(body).toBe('用户补充说明');
    expect(kind).toBe('user_note');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ⑤ 错误路径（runTaskChatLoop catch）同样守卫
// ══════════════════════════════════════════════════════════════════════════

describe('⑤ 错误路径守卫（runTaskChatLoop 级）', () => {
  it('顶层队长回合异常死亡 → 守卫查询过账（拦截计数）+ task-end 照发（死亡向上传播）', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    // 真实链（in_flight → 未决）+ 周期语境（链集快照经真实 routeDispatch 通知到达）
    seedChain('T-err', 'ss-err');
    await settleUntil(
      () => cycleGuardScope(sessChatId)?.taskIds.includes('T-err') === true,
      'cycle-context 快照到达',
    );

    // LLM 首轮流即抛错（非 abort）→ runChatLoop throw → runTaskChatLoop catch
    vi.mocked(createLLMProvider).mockReset();
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        throw new Error('provider 崩溃');
      }),
    });

    await runTaskChatLoop(
      {
        type: 'task-config',
        taskId: null,
        executionSessionId: sessChatId,
        body: '派单后崩溃',
        streamSessionId: 'ss-err-round',
      },
      makeMainConfig(),
      makeContext(),
    );

    // 守卫查询已发出且过账（拦截计数 1——回合死亡同样吃守卫账）
    expect(eventContents('io.momo-studio.cycle-guard-query')).toHaveLength(1);
    expect(guardInterceptCount(sessChatId, 1)).toBe(1);
    // 周期仍 open（拦截不放行，兜底交给看门狗 / 下回合）
    expect(hasOpenCycle(sessChatId).open).toBe(true);
    // 死亡向上传播：end(error) chunk + task-end + exit(1)
    expect(
      childUpstream.some(
        (c) => c.type === 'end' && c.streamSessionId === 'ss-err-round' && c.finishReason === 'error',
      ),
    ).toBe(true);
    expect(
      childUpstream.some((c) => c.type === 'task-end' && c.streamSessionId === 'ss-err-round'),
    ).toBe(true);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ⑦ 队长主动升级接通（P1 Task 9）：守卫承认队长登记的问题包 + 拦截指令分组
// ══════════════════════════════════════════════════════════════════════════

describe('⑦ 队长主动升级：守卫承认队长代问的问题包 + 拦截指令按处置方式分组', () => {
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
   *  已答复路径不在此翻状态——用真实 tryAnswer 原子门闩，见对应用例） */
  function seedLeaderQuestion(overrides: {
    cycleNo?: number;
    kind?: 'question' | 'manual_action' | 'tool_gate';
    payloadJson?: string | null;
  } = {}): { id: string } {
    return insertHumanRequest({
      sessionId: sessChatId,
      kind: overrides.kind ?? 'question',
      title: '验收口径',
      prompt: '按原口径验收吗？',
      taskId: 'T-leader-q',
      payloadJson:
        overrides.payloadJson !== undefined
          ? overrides.payloadJson
          : JSON.stringify({ cycleRef: { cycleNo: overrides.cycleNo ?? 1, anchorRowId: anchorRowId() } }),
    });
  }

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

  it('拦截指令按处置方式分组：需恢复等待 → 待你裁决 → 已提交待验收（固定顺序，「确认中断」已删）', () => {
    const text = buildGuardInstruction([
      { taskId: 'a', state: 'in_flight' },
      { taskId: 'b', state: 'waiting_leader' },
      { taskId: 'c', state: 'submitted' },
      { taskId: 'd', state: 'waiting_user' },
    ]);
    expect(text).toContain('需恢复等待');
    expect(text).toContain('待你裁决');
    expect(text).toContain('已提交待验收');
    expect(text.indexOf('需恢复等待')).toBeLessThan(text.indexOf('待你裁决'));
    expect(text.indexOf('待你裁决')).toBeLessThan(text.indexOf('已提交待验收'));
    expect(text).not.toContain('确认中断');
    // 链不丢：waiting_user 归「待你裁决」组（等待人工拍板一族）
    expect(text.indexOf('d（')).toBeGreaterThan(text.indexOf('待你裁决'));
    // submitted 组行格式与解析方（roundtrip guardSubmittedIds 正则）兼容
    expect(text).toContain('- c（已提交待验收）');
  });

  it('空输入：零链指令如实计数、不抛', () => {
    const text = buildGuardInstruction([]);
    expect(text).toContain('以下 0 条链');
  });
});
