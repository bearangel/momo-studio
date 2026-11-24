// electron/tests/agent/cycle-snapshot-convergence.test.ts
//
// 裁定 R18（2026-11-24）回归锁：routeDispatch 经 notifyCycleContext 下发的
// 周期链集快照收敛为「锚点链集 ∩ registry 在册链」——与 buildCycleTurnContext
// （task-config.cycleCtx.taskIds，R17）完全同一口径。不收敛则丢失链
// （CHAIN_SETTLED_CAP 驱逐 / 主进程崩溃重启后 registry 无记录）会经本通道
// 重新进集：子进程 wait_chains 对其注册等待而回执生产者已不存在，R17 堵住的
// 挂起复发。三点覆盖：
//   ① 新锚点分支：首链派发后下发的快照含该链
//   ② append 分支：锚点含 registry 无记录的丢失链时，后续派发的快照不含该链
//   ③ 同口径互证：routeDispatch 快照与 buildCycleTurnContext().taskIds 一致
//      （两处共享 registeredCycleChainIds——测试直接对账两个消费面）
//
// 夹具保真度（momo-test-rules）：与 cycle-closing-guard.test.ts 同款——真实
// SQLite + 真实 RouterService / 内部事件桥 / routeDispatch；链 id 经真实
// routeDispatch 注册（跨模块 ID 单点生成契约）；丢失链经真实 appendCycleTask
// 落锚点（锚点为权威、registry 为内存态——真实成因「驱逐 / 崩溃重启」在
// 锚点-registry 失配这一可见面上等价）。mock 只落在进程边界（process.send /
// llm-provider / electron BrowserWindow）与 PM runner（结构 mock——
// notifyCycleContext 按 AgentRunner 线协议经 emitChildIpcMessage 直投）。
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（cycle-closing-guard.test.ts 同款；routeDispatch → lane-status 链路消费）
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
import { createTaskMessageListener, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import { RouterService, __resetCycleInjectForTest } from '../../src/main/agent/router-service';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { appendCycleTask } from '../../src/main/agent/cycle-state';
import { buildCycleTurnContext, __resetCycleTimersForTest } from '../../src/main/agent/cycle-lifecycle';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import { setBridgeRouter, handleChildMessage } from '../../src/main/agent/internal-event-bridge';
import { __resetCycleStateForTest } from '../../src/main/agent/dispatch-wait';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import { buildToolRegistry } from '../../src/main/agent/tools';
import { __clearLaneForTest } from '../../src/main/agent/session-lane';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { emitChildIpcMessage } from './child-ipc-sim';

// === 夹具（cycle-closing-guard.test.ts RouterService 级同款骨架） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-snap-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const sentEvents: InternalEventMsg[] = [];
const originalSend = process.send;
let sessChatId = '';
let exitSpy: MockInstance<typeof process.exit>;
let prodListener: ((msg: unknown) => Promise<void>) | null = null;

/** PM 结构 mock runner：cycle-context 通知按 AgentRunner 线协议直投本进程监听面 */
function mkPmRunner(): {
  runner: AgentRunner;
  cycleNotify: ReturnType<typeof vi.fn>;
} {
  const cycleNotify = vi.fn();
  const runner = {
    executeTask: vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
      streamSessionId: t.streamSessionId,
    })),
    steer: vi.fn((): boolean => false),
    hasActiveForSession: vi.fn((): boolean => true),
    notifyTaskReply: vi.fn(async (): Promise<void> => {}),
    notifyCycleContext: cycleNotify.mockImplementation((sessionId: string, cycleNo: number, taskIds?: string[]) => {
      emitChildIpcMessage({ type: 'cycle-context', sessionId, cycleNo, ...(taskIds !== undefined ? { taskIds } : {}) });
    }),
    notifyCycleClosed: vi.fn(),
    notifyCycleGuardResponse: vi.fn(),
  } as unknown as AgentRunner;
  return { runner, cycleNotify };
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

/** 真实事件循环让步句柄：模块加载时（任何 useFakeTimers 之前）捕获的函数值
 *  （vitest fake timers 会一并 fake setImmediate——须用 faking 前捕获的真身） */
const realSetImmediate = setImmediate.bind(globalThis);

/** fake 时钟下的确定性收敛（cycle-closing-guard 同款）：每步先真实事件循环
 *  让步（微任务+macrotask 双冲刷）再推进 fake 时钟 */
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

/** 最近一次 notifyCycleContext 的 taskIds 快照（断言源） */
function lastNotifiedTaskIds(cycleNotify: ReturnType<typeof vi.fn>): string[] {
  const last = cycleNotify.mock.calls.at(-1) as [string, number, string[]] | undefined;
  if (!last) throw new Error('尚无 cycle-context 通知');
  return last[2];
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-sub1']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'cycle-snapshot' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub1', false);
  sessChatId = sess.id;

  __resetDispatchRegistryForTest();
  __resetCycleStateForTest();
  __resetCycleInjectForTest();
  __resetCycleTimersForTest();
  __clearLaneForTest();
  sentEvents.length = 0;
  __setMemoryProviderForTest(stubMemoryProvider);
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

  // 生产子进程下行 IPC 消费面（runtime-entry main() 同款监听器）——
  // cycle-context 通知按真实到达面消费（applyCycleContext 落子进程周期语境）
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

// runChatLoop 装配面不进本文件（RouterService 级用例不驱动 PM 回合）

describe('R18 周期快照收敛（routeDispatch → notifyCycleContext 与 buildCycleTurnContext 同口径）', () => {
  it('① 新锚点分支：首链派发后下发的快照含该链', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-snap-1', 'ss-snap-1');
    await settleUntil(() => dispatchRegistry.get('T-snap-1')?.status === 'in_flight', '链注册');
    await settleUntil(() => pm.cycleNotify.mock.calls.length >= 1, 'cycle-context 通知');
    expect(lastNotifiedTaskIds(pm.cycleNotify)).toEqual(['T-snap-1']);
  });

  it('② append 分支：锚点含 registry 无记录的丢失链时，快照不含该链（R18）', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-snap-1', 'ss-snap-1');
    await settleUntil(() => pm.cycleNotify.mock.calls.length >= 1, '首链通知');
    // 丢失链：锚点在册、registry 无记录（真实成因 = 驱逐 / 崩溃重启内存态清零；
    // 夹具经真实 appendCycleTask 直接落锚点，不经 dispatchRegistry——两可见面等价）
    appendCycleTask(sessChatId, 1, 'T-snap-lost');
    seedChain('T-snap-2', 'ss-snap-2');
    await settleUntil(() => dispatchRegistry.get('T-snap-2')?.status === 'in_flight', '第二链注册');
    await settleUntil(() => pm.cycleNotify.mock.calls.length >= 2, '第二链 cycle-context 通知');
    // 锚点全量 = [T-snap-1, T-snap-lost, T-snap-2]；快照收敛后不含 T-snap-lost
    expect(lastNotifiedTaskIds(pm.cycleNotify)).toEqual(['T-snap-1', 'T-snap-2']);
  });

  it('③ 同口径互证：routeDispatch 快照与 buildCycleTurnContext().taskIds 一致（共享单一实现）', async () => {
    const pm = mkPmRunner();
    mkSvc(pm);
    seedChain('T-snap-1', 'ss-snap-1');
    appendCycleTask(sessChatId, 1, 'T-snap-lost');
    seedChain('T-snap-2', 'ss-snap-2');
    await settleUntil(() => dispatchRegistry.get('T-snap-2')?.status === 'in_flight', '第二链注册');
    await settleUntil(() => pm.cycleNotify.mock.calls.length >= 2, '第二链 cycle-context 通知');
    const ctx = buildCycleTurnContext(sessChatId);
    expect(ctx).toBeDefined();
    expect(ctx!.cycleNo).toBe(1);
    expect(ctx!.taskIds).toEqual(['T-snap-1', 'T-snap-2']);
    expect(lastNotifiedTaskIds(pm.cycleNotify)).toEqual(ctx!.taskIds);
  });
});
