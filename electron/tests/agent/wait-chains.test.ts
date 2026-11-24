// electron/tests/agent/wait-chains.test.ts
//
// 对话周期模型 C2 Task 1：wait_chains 工具回归锁（C1 终审 Important-1——
// 兄弟链恢复等待原语）。问题：resolveCycleInject 按流全量中断 pending——
// 裁决链 X 时兄弟链 Y/Z 一并 injected，队长决策后无「恢复等待」手段
// （dispatch 恒新 taskId 重复劳动 / followup 异步即返 → 纯确认场景退化为
// P2 唤醒风暴）。四向行为锁（brief）+ 错误路径专项：
//   ① 3 链挂起 → 注入中断 → wait_chains(3) → 兄弟链继续 → settle 回注 →
//      全程零独立唤醒消息（runChatLoop 级：零 steer 唤醒 + 回执以工具结果
//      回注；RouterService 级：消费 ack → registry delivered → 空闲零补投
//      零 system 唤醒行——C1-I1 验收句）
//   ② 已 settle 链立即返回缓存回执（注入中断后链在决策轮期间 settle →
//      迟到终态回执子进程侧缓存——bgHandles 语义参照）
//   ③ 混合态（1 settle + 2 在途）部分即时部分等待；周期语境等待无 stage
//      超时（远超 9min 仍挂起——①的伴生锁）
//   ④ 无周期语境 = dispatch_bg 收割同款（bg 句柄 gather waiter / 终态立即
//      收 / 未知链 note 不整体失败）；被中断链恢复等待渐进超时原样（3+6min）
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 repo；mock 只落进程
// 边界（process.send / llm-provider / electron BrowserWindow）与 RouterService
// 的 runner 注入。dispatch / handleTaskReply / resolveCycleInject / waitForTaskReply
// / runChatLoop 并行段全部真实实现；task_id 由真实 buildDispatchMessage 生成。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import {
  executeDispatch,
  executeDispatchBg,
  executeWaitChains,
  handleTaskReply,
  handleCycleContextIpc,
  resolveCycleInject,
  __resetBgStateForTest,
  __resetCycleStateForTest,
  type WaitChainsResult,
} from '../../src/main/agent/dispatch-wait';
import {
  RouterService,
  type InternalEvent,
} from '../../src/main/agent/router-service';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import { dispatchRegistry, __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import {
  TASK_REPLY_EVENT_TYPE,
  DISPATCH_EVENT_TYPE,
  TASK_REPLY_ACK_EVENT_TYPE,
} from '../../src/main/agent/dispatch';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import { createLLMProvider } from '../../src/main/agent/llm-provider';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import { runChatLoop, doExecuteTool, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import { getOrchestrationToolDefs } from '../../src/main/agent/builtin-tools';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import { emitChildIpcMessage } from './child-ipc-sim';

// === 共享夹具（cycle-inject.test.ts 同款） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-wait-chains-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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

/** 拦截 process.send：内部事件入 sentEvents（runChatLoop 级另收全部消息） */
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
    .filter((e) => e.eventType === 'io.momo-studio.dispatch')
    .map((e) => e.content);
}

/** 已发出的 task_reply_ack 内部事件 content（wait_chains 消费确认——防主进程补投唤醒） */
function ackContents(): Array<Record<string, unknown>> {
  return sentEvents
    .filter((e) => e.eventType === TASK_REPLY_ACK_EVENT_TYPE)
    .map((e) => e.content);
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-sub1', 'inst-sub2']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'wait-chains' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub1', false);
  addSessionMember(sess.id, 'inst-sub2', false);
  sessChatId = sess.id;

  __resetBgStateForTest();
  __resetCycleStateForTest();
  __resetDispatchRegistryForTest();
  sentEvents.length = 0;
  installSendInterceptor();
});

afterEach(() => {
  process.send = originalSend;
  __resetBgStateForTest();
  __resetCycleStateForTest();
  __resetDispatchRegistryForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ══════════════════════════════════════════════════════════════════════════
// ②③④（dispatch-wait 级）：缓存回执 / 混合态 / bg 收割同款 / 超时规则
// ══════════════════════════════════════════════════════════════════════════

describe('②③④ wait_chains 执行体（dispatch-wait 级）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('② 已 settle 链立即返回缓存回执（决策轮期间 settle 的迟到终态 → 子进程缓存）+ 消费确认 ack', async () => {
    const cfg = makeConfig();
    const p1 = executeDispatch('ui', 'A 任务', cfg, 'ss-r1', 'ss-pm-w2', sessChatId);
    const taskId = dispatchContents()[0]!.task_id as string;
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });
    const snap = resolveCycleInject('ss-pm-w2', '决策注入');
    expect(snap).toHaveLength(1);
    expect((JSON.parse((await p1).body) as { status: string }).status).toBe('injected');

    // 队长决策轮期间链 settle：无等待者在册 → 迟到路径 → 子进程缓存（不丢失）
    handleTaskReply({ task_id: taskId, status: 'completed', body: '结果A', tool_calls_used: 2 });

    // wait_chains：立即返回缓存回执（不挂起）
    let result: WaitChainsResult | undefined;
    await Promise.race([
      executeWaitChains([taskId], cfg, sessChatId, 'ss-pm-w2').then((r) => {
        result = r;
      }),
      vi.advanceTimersByTimeAsync(5).then(() => undefined),
    ]);
    expect(result).toBeDefined();
    expect(result!.done).toEqual([{ taskId, status: 'completed', body: '结果A', toolCallsUsed: 2 }]);
    expect(result!.notes).toEqual([]);
    // 消费确认（防主进程空闲补投唤醒——C1-I1）
    expect(ackContents().some((c) => c.task_id === taskId)).toBe(true);
  });

  it('③ 混合态：1 链决策轮 settle（缓存即时）+ 2 链在途（注册等待）→ 全部 settle 后一并回注；周期语境无 stage 超时', async () => {
    const cfg = makeConfig();
    const p1 = executeDispatch('ui', '任务一', cfg, 'ss-r1', 'ss-pm-w3', sessChatId);
    const p2 = executeDispatch('fe', '任务二', cfg, 'ss-r2', 'ss-pm-w3', sessChatId);
    const p3 = executeDispatch('ui', '任务三', cfg, 'ss-r3', 'ss-pm-w3', sessChatId);
    const ids = dispatchContents().map((c) => c.task_id as string);
    expect(ids).toHaveLength(3);
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });
    expect(resolveCycleInject('ss-pm-w3', '决策注入')).toHaveLength(3);
    await Promise.all([p1, p2, p3]);

    // 链 1 在决策轮期间 settle → 缓存；链 0 / 2 仍在途
    handleTaskReply({ task_id: ids[1]!, status: 'completed', body: '结果二', tool_calls_used: 1 });

    let result: WaitChainsResult | undefined;
    const waitPromise = executeWaitChains(ids, cfg, sessChatId, 'ss-pm-w3').then((r) => {
      result = r;
    });
    // 周期语境：等待不武装渐进式 stage 超时——远超 3+6=9 分钟仍挂起（不误判超时）
    await vi.advanceTimersByTimeAsync(600_000);
    expect(result).toBeUndefined();

    // 兄弟链继续跑完：settle 回注（一个 completed 一个 failed——失败正文不被吞）
    handleTaskReply({ task_id: ids[0]!, status: 'completed', body: '结果一', tool_calls_used: 3 });
    handleTaskReply({ task_id: ids[2]!, status: 'failed', body: '失败正文三' });
    await vi.advanceTimersByTimeAsync(0);
    await waitPromise;
    expect(result).toBeDefined();
    // 顺序即入参顺序；混合来源（缓存即时 + 注册等待）
    expect(result!.done.map((d) => d.taskId)).toEqual(ids);
    expect(result!.done[0]).toMatchObject({ status: 'completed', body: '结果一', toolCallsUsed: 3 });
    expect(result!.done[1]).toEqual({ taskId: ids[1]!, status: 'completed', body: '结果二', toolCallsUsed: 1 });
    expect(result!.done[2]).toMatchObject({ status: 'failed' });
    expect(result!.done[2]!.body).toContain('失败正文三');
    // 三链消费确认全部发出（等待注册路径 settle 即 ack——handleTaskReply 既有语义）
    for (const id of ids) {
      expect(ackContents().some((c) => c.task_id === id)).toBe(true);
    }
  });

  it('④ bg 句柄收割同款：done 立即收 / in_flight 挂 gather waiter / 未知链 note 不整体失败', async () => {
    const cfg = makeConfig();
    const { taskId: bg1 } = await executeDispatchBg('ui', '后台一', cfg, 'ss-bg1', 'ss-pm-w4', sessChatId);
    const { taskId: bg2 } = await executeDispatchBg('fe', '后台二', cfg, 'ss-bg2', 'ss-pm-w4', sessChatId);
    // bg1 已 settle（句柄翻 done，结果缓存于句柄——既有机器）
    handleTaskReply({ task_id: bg1, status: 'completed', body: '后台一结果', tool_calls_used: 3 });

    let result: WaitChainsResult | undefined;
    const waitPromise = executeWaitChains([bg1, bg2, 'ghost-9'], cfg, sessChatId, 'ss-pm-w4').then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toBeUndefined(); // bg2 在途 → 挂起（不新建等待语义——复用 gather waiter）

    handleTaskReply({ task_id: bg2, status: 'failed', body: '后台二失败' });
    await vi.advanceTimersByTimeAsync(0);
    await waitPromise;
    expect(result).toBeDefined();
    expect(result!.done.map((d) => d.taskId)).toEqual([bg1, bg2]);
    expect(result!.done[0]).toMatchObject({ status: 'completed', body: '后台一结果', toolCallsUsed: 3 });
    expect(result!.done[1]).toMatchObject({ status: 'failed' });
    expect(result!.done[1]!.body).toContain('后台二失败');
    // 未知链：note 不整体失败（gather not_found 先例）
    expect(result!.notes).toHaveLength(1);
    expect(result!.notes[0]).toContain('ghost-9');
  });

  it('④ 无周期语境：被中断链恢复等待 → 渐进式 stage 超时原样（3+6min 后超时回填，非无限挂起）', async () => {
    const cfg = makeConfig();
    const p1 = executeDispatch('ui', 'A 任务', cfg, 'ss-r1', 'ss-pm-w5', sessChatId);
    const taskId = dispatchContents()[0]!.task_id as string;
    // 不入周期表（无 cycle-context）——注入仍按流中断（裁决注入不分周期）
    resolveCycleInject('ss-pm-w5', '裁决注入');
    await p1;

    let result: WaitChainsResult | undefined;
    const waitPromise = executeWaitChains([taskId], cfg, sessChatId, 'ss-pm-w5').then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(180_000); // stage 1（3min）
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(360_000); // stage 2（6min）到期
    await waitPromise;
    expect(result).toBeDefined();
    expect(result!.done).toHaveLength(1);
    expect(result!.done[0]).toMatchObject({ taskId, status: 'failed' });
    expect(result!.done[0]!.body).toContain('超时');
  });

  it('幂等与去重：已缓存链重复等待返回同一回执；同 taskId 重复入参只计一条', async () => {
    const cfg = makeConfig();
    const p1 = executeDispatch('ui', 'A 任务', cfg, 'ss-r1', 'ss-pm-w6', sessChatId);
    const taskId = dispatchContents()[0]!.task_id as string;
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });
    resolveCycleInject('ss-pm-w6', '决策注入');
    await p1;
    handleTaskReply({ task_id: taskId, status: 'completed', body: '结果A', tool_calls_used: 1 });

    const r1 = await executeWaitChains([taskId], cfg, sessChatId, 'ss-pm-w6');
    const r2 = await executeWaitChains([taskId, taskId], cfg, sessChatId, 'ss-pm-w6');
    expect(r1.done).toHaveLength(1);
    expect(r2.done).toHaveLength(1); // 去重
    expect(r2.done[0]).toEqual(r1.done[0]); // 幂等——同一缓存回执
  });

  it('在途 dispatch 持有的链（同轮并行）→ 不重复注册，note 说明', async () => {
    const cfg = makeConfig();
    const p1 = executeDispatch('ui', 'A 任务', cfg, 'ss-r1', 'ss-pm-w7', sessChatId);
    const taskId = dispatchContents()[0]!.task_id as string;

    const r = await executeWaitChains([taskId], cfg, sessChatId, 'ss-pm-w7');
    expect(r.done).toHaveLength(0);
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toContain(taskId);
    expect(r.notes[0]).toContain('等待');

    // 原等待不受扰：settle 正常送达
    handleTaskReply({ task_id: taskId, status: 'completed', body: '结果A' });
    expect((await p1).body).toBe('结果A');
  });

  // === 错误路径与边界（momo-test-rules：专项用例） ===

  it('空数组 → no-op 空结果（不报错不挂起）', async () => {
    const r = await executeWaitChains([], makeConfig(), sessChatId, 'ss-pm-w8');
    expect(r).toEqual({ done: [], notes: [] });
  });

  it('超过 8 条上限 → 明确报错（防滥用）', async () => {
    const nine = Array.from({ length: 9 }, (_, i) => `t-${i}`);
    await expect(executeWaitChains(nine, makeConfig(), sessChatId, 'ss-pm-w8')).rejects.toThrow('上限');
  });

  it('未知链（无缓存 / 无句柄 / 未被本流中断）→ note 不整体失败', async () => {
    const r = await executeWaitChains(['never-dispatched'], makeConfig(), sessChatId, 'ss-pm-w8');
    expect(r.done).toHaveLength(0);
    expect(r.notes[0]).toContain('never-dispatched');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 路由层（doExecuteTool）：实参校验 + 执行体接线
// ══════════════════════════════════════════════════════════════════════════

describe('wait_chains 路由（doExecuteTool）', () => {
  function makeRoutingCtx(): RuntimeContext {
    const mockWsFs = {} as unknown as WorkspaceFS;
    return {
      wsFs: mockWsFs,
      skillRegistry: { list: () => [] } as unknown as RuntimeContext['skillRegistry'],
      tools: [],
      systemPrompt: '',
      workspaceId: 'ws',
      workspaceDir: '/tmp/test',
      creatorUserId: '@owner:test',
      roomId: sessChatId,
      streamSessionId: 'ss-pm',
      sendStreamChunk: () => {},
      toolModules: [],
    };
  }

  it('taskIds 非字符串数组 → 明确报错', async () => {
    await expect(
      doExecuteTool(
        { id: 'cw-1', name: 'wait_chains', arguments: { taskIds: 'not-array' } },
        makeRoutingCtx(),
        makeConfig(),
        undefined,
        undefined,
        'ss-pm',
        sessChatId,
      ),
    ).rejects.toThrow('taskIds');
    await expect(
      doExecuteTool(
        { id: 'cw-2', name: 'wait_chains', arguments: { taskIds: ['ok', 42] } },
        makeRoutingCtx(),
        makeConfig(),
        undefined,
        undefined,
        'ss-pm',
        sessChatId,
      ),
    ).rejects.toThrow('taskIds');
  });

  it('空数组经路由 → 空结果 JSON（执行体被调）', async () => {
    const out = await doExecuteTool(
      { id: 'cw-3', name: 'wait_chains', arguments: { taskIds: [] } },
      makeRoutingCtx(),
      makeConfig(),
      undefined,
      undefined,
      'ss-pm',
      sessChatId,
    );
    expect(JSON.parse(out)).toEqual({ done: [], notes: [] });
  });

  it('工具面：getOrchestrationToolDefs 含 wait_chains，schema {taskIds} 必填，描述含等待本周期链', () => {
    const defs = getOrchestrationToolDefs([
      { slug: 'ui', assignmentId: 'inst-sub1', description: 'UI' },
    ]);
    const def = defs.find((d) => d.name === 'wait_chains');
    expect(def).toBeDefined();
    const schema = def!.inputSchema as { properties: Record<string, unknown>; required?: string[] };
    expect(Object.keys(schema.properties)).toEqual(['taskIds']);
    expect(schema.required).toEqual(['taskIds']);
    expect(def!.description).toContain('等待本周期仍在执行的链给出结果');
    expect(def!.description).toContain('已出结果的链立即返回');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ①（runChatLoop 级）：3 链注入中断 → 决策轮 wait_chains → settle 回注 →
//    全程零独立唤醒（唯一 steer = 注入本身；回执以工具结果回注）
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

const sentChunks: unknown[] = [];

function steerChunks(): Array<{ body?: string }> {
  return sentChunks.filter((c) => (c as { type?: string }).type === 'steer') as Array<{
    body?: string;
  }>;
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

function makeMainConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return makeConfig({ isLeader: true, ...overrides });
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

/** 从决策轮 messages 解析被中断链快照 taskId（真实队长信息来源——injected 标记回填） */
function extractInterruptedIds(messages: Array<{ role: string; content: string }>): string[] {
  for (const m of messages) {
    if (m.role !== 'tool') continue;
    try {
      const parsed = JSON.parse(m.content) as { status?: string; pendingChains?: Array<{ taskId: string }> };
      if (parsed.status === 'injected' && parsed.pendingChains && parsed.pendingChains.length > 0) {
        return parsed.pendingChains.map((p) => p.taskId);
      }
    } catch {
      // 非 JSON 工具结果（真实回执等）——继续找 injected 标记
    }
  }
  return [];
}

describe('① 恢复等待全链（runChatLoop 级）——零独立唤醒', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sentChunks.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);
    installSendInterceptor((msg) => sentChunks.push(msg));
  });
  afterEach(() => {
    vi.useRealTimers();
    __resetMemoryProviderForTest();
  });

  it('3 链挂起 → 注入中断 → 队长决策轮 wait_chains(3) → settle 回注工具结果 → 零独立唤醒消息', async () => {
    const cA = { id: 'cA', name: 'dispatch:ui', arguments: { task: '任务一' } };
    const cB = { id: 'cB', name: 'dispatch:fe', arguments: { task: '任务二' } };
    const cC = { id: 'cC', name: 'dispatch:ui', arguments: { task: '任务三' } };
    const cW = { id: 'cW', name: 'wait_chains', arguments: { taskIds: [] as string[] } };
    let callIndex = 0;
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (
        messages: Array<{ role: string; content: string }>,
      ): AsyncGenerator<StreamDelta> {
        if (callIndex === 0) {
          callIndex++;
          yield { type: 'tool_use', toolCall: cA };
          yield { type: 'tool_use', toolCall: cB };
          yield { type: 'tool_use', toolCall: cC };
          yield { type: 'done', finishReason: 'tool_use' };
          return;
        }
        if (callIndex === 1) {
          callIndex++;
          // 决策轮：无需改动链 → 对被中断的 3 条兄弟链恢复等待（taskId 取自
          // injected 标记回填——真实队长的信息来源，跨模块 ID 契约）
          cW.arguments.taskIds = extractInterruptedIds(messages);
          yield { type: 'tool_use', toolCall: cW };
          yield { type: 'done', finishReason: 'tool_use' };
          return;
        }
        yield { type: 'text', content: '三链结果已收齐，汇总回复' };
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
      'ss-wait-1',
    );

    // 轮 1：3 个 dispatch 派出（微任务冲刷）
    await vi.advanceTimersByTimeAsync(0);
    const contents = dispatchContents();
    expect(contents).toHaveLength(3);
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });

    // 挂起中注入（user_note）→ 3 等待全量 injected → 决策轮
    emitChildIpcMessage({
      type: 'steer',
      streamSessionId: 'ss-wait-1',
      body: '方向修正：按原计划即可',
      injectKind: 'user_note',
    });
    await vi.advanceTimersByTimeAsync(50);

    // 决策轮上下文：3 个 injected 标记 + [用户中途补充]
    const round2 = chatStreamMessages()[1]!;
    expect(cW.arguments.taskIds).toHaveLength(3);
    const dispatchedIds = contents.map((c) => c.task_id as string);
    expect(cW.arguments.taskIds.every((id) => dispatchedIds.includes(id))).toBe(true);
    expect(
      round2.some((m) => m.role === 'user' && m.content.includes('[用户中途补充]')),
    ).toBe(true);

    // 兄弟链继续跑完 → settle 回注为 wait_chains 工具结果（回合继续，不另起唤醒）
    handleTaskReply({ task_id: dispatchedIds[0]!, status: 'completed', body: '结果一', tool_calls_used: 2 });
    handleTaskReply({ task_id: dispatchedIds[1]!, status: 'completed', body: '结果二', tool_calls_used: 1 });
    handleTaskReply({ task_id: dispatchedIds[2]!, status: 'completed', body: '结果三', tool_calls_used: 4 });
    const loopResult = await loopPromise;

    // 回执以工具结果回注（第三轮上下文）——三链全文在场
    const round3 = chatStreamMessages()[2]!;
    const waitResultMsg = round3.find((m) => m.role === 'tool' && m.toolCallId === 'cW');
    expect(waitResultMsg).toBeDefined();
    const parsed = JSON.parse(waitResultMsg!.content) as WaitChainsResult;
    expect(parsed.done.map((d) => d.taskId).sort()).toEqual([...dispatchedIds].sort());
    expect(parsed.done.every((d) => d.status === 'completed')).toBe(true);
    const bodies = parsed.done.map((d) => d.body);
    expect(bodies).toContain('结果一');
    expect(bodies).toContain('结果二');
    expect(bodies).toContain('结果三');

    // C1-I1 验收句：全程零独立唤醒——唯一 steer 事件 = 注入本身；settle 不产生
    // 任何新 steer / 唤醒 chunk（若有独立唤醒消息，此处 > 1 即红）
    expect(steerChunks()).toHaveLength(1);
    expect(steerChunks()[0]!.body).toContain('方向修正：按原计划即可');
    // 消费确认：三链 ack 全部发出（主进程据此 delivered——不触发空闲补投唤醒）
    for (const id of dispatchedIds) {
      expect(ackContents().some((c) => c.task_id === id)).toBe(true);
    }
    expect(loopResult).toContain('三链结果已收齐，汇总回复');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ①（RouterService 级）：wait_chains 消费确认 → registry delivered →
//    空闲快照后零补投、零 system 唤醒行（对照：无 ack 则唤醒机器照常）
// ══════════════════════════════════════════════════════════════════════════

/** 结构子集 mock runner（adjudication-routing.test.ts 同款） */
function mkMockRunner(): { runner: AgentRunner; executeTask: ReturnType<typeof vi.fn> } {
  const executeTask = vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
    streamSessionId: t.streamSessionId,
  }));
  const notifyTaskReply = vi.fn(async (): Promise<void> => undefined);
  const steer = vi.fn((): boolean => true);
  const runner = { executeTask, notifyTaskReply, steer } as unknown as AgentRunner;
  return { runner, executeTask };
}

function mkEvent(type: string, content: Record<string, unknown>, sender: string): InternalEvent {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => sessChatId,
  };
}

describe('① 主进程侧：消费确认防唤醒风暴（RouterService 级）', () => {
  it('wait_chains 消费链 ack → registry delivered → 空闲零补投零唤醒行；对照组（无 ack）唤醒机器照常', async () => {
    const pm = mkMockRunner();
    const sub = mkMockRunner();
    const svc = new RouterService({
      runners: new Map([
        ['inst-pm', pm.runner],
        ['inst-sub1', sub.runner],
      ]),
    });
    const seed = async (taskId: string): Promise<void> => {
      await svc.routeEvent(
        mkEvent(
          DISPATCH_EVENT_TYPE,
          {
            body: '实现登录模块',
            task_id: taskId,
            dispatch_from: 'inst-pm',
            dispatch_to: 'inst-sub1',
            sub_stream_session_id: `ss-${taskId}`,
            tool_stream_session_id: 'ss-pm-cycle',
          },
          'agent-inst-pm',
        ),
        'owner',
        null,
        'inst-sub1',
      );
    };
    const reply = async (taskId: string): Promise<void> => {
      await svc.routeEvent(
        mkEvent(
          TASK_REPLY_EVENT_TYPE,
          { task_id: taskId, status: 'completed', body: `结果-${taskId}`, reply_to: 'inst-pm' },
          'agent-inst-sub1',
        ),
        'owner',
        null,
        'inst-pm',
      );
    };

    // 3 链 settle（决策轮期间——PM 仍活跃，无投递）
    const ids = ['T-wc-1', 'T-wc-2', 'T-wc-3'];
    for (const id of ids) await seed(id);
    for (const id of ids) await reply(id);
    for (const id of ids) {
      expect(dispatchRegistry.get(id)?.status).toBe('done');
    }

    // wait_chains 消费确认（真实路径：routeEvent TASK_REPLY_ACK → markConsumed）
    for (const id of ids) {
      await svc.routeEvent(
        mkEvent(TASK_REPLY_ACK_EVENT_TYPE, { task_id: id }, 'agent-inst-pm'),
        'owner',
        null,
        'inst-pm',
      );
    }

    // 回合结束（PM 空闲快照 + 强制截断补投窗口全开）→ 零补投、零唤醒行、零新回合
    dispatchRegistry.markPmIdle('inst-pm', { deliverSettledUndelivered: true, roundStartedAt: 0 });
    expect(dispatchRegistry.takeDeliverable('inst-pm')).toEqual([]);
    expect(pm.executeTask).not.toHaveBeenCalled();
    // C1-I1 验收句：零独立唤醒——无任何「回执自动送达」唤醒 system 行
    //（routeDispatch 落的周期锚点行是周期模型合法产物，不计入唤醒）
    expect(
      listMessagesBySession(sessChatId).filter(
        (r) => r.sender === 'system' && r.body.includes('回执自动送达'),
      ),
    ).toHaveLength(0);

    // 对照组（3 新链，PM 未消费无 ack）：空闲后唤醒机器照常——wait_chains
    // 不吞结果语义，只防「已消费回执的重复唤醒风暴」
    const ids2 = ['T-wc-4', 'T-wc-5', 'T-wc-6'];
    for (const id of ids2) await seed(id);
    for (const id of ids2) await reply(id);
    dispatchRegistry.markPmIdle('inst-pm', { deliverSettledUndelivered: true, roundStartedAt: 0 });
    const deliverable = dispatchRegistry.takeDeliverable('inst-pm');
    expect(deliverable).toHaveLength(3);
    expect(deliverable.every((h) => ids2.includes(h.taskId))).toBe(true);
  });
});
