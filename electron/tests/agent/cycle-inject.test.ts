// electron/tests/agent/cycle-inject.test.ts
//
// 对话周期模型 C1 Task 3：挂起可中断注入回归锁（spec §5.3，裁定 1「注入=可中断
// 等待」——裁决与用户输入共用通道）。六向覆盖（brief 五向 + Review Focus ① 双序竞态）：
//   ① 挂起中用户修正注入 → pending dispatch 工具返回 injected 标记 → 下一轮
//      pendingSteers drain（决策轮上下文含 [用户中途补充] 合成行）
//   ② 挂起中裁决注入（adjudication kind）→ 同路径；主进程链 waiting_leader
//      语义不变（registry in_flight + outcome=needs_input + run/task waiting_human）
//   ③ 合批：8s 窗口内 3 条 → 单次注入单条合成消息；会话清理钩子回收窗口
//   ④ 非挂起时注入（等待批尚未形成）→ 退化为既有 pendingSteers 排队零回归
//   ⑤ 注入失败回落（runner 不活跃 / steer 通道关）→ 用户消息正常派发新回合；
//      裁决回落既有系统行 + systemKickoff 唤醒（spec §5.3 兜底分支保留）
//   ⑥ 双序竞态锁：task-reply 与注入同瞬到达——先到先处理（两序各一用例）+
//      注入先到时后到回执的主进程收割路径（B4(ii) 补投既有语义）
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 repo；mock 只落在进程边界
// （process.send / llm-provider / electron BrowserWindow）与 RouterService 的
// runner 注入（结构 mock——adjudication-routing 范式）。dispatch 等待 /
// handleTaskReply / resolveCycleInject / handleCycleContextIpc / runChatLoop
// 并行段全部走真实实现；task_id 由真实 buildDispatchMessage 生成（唯一性契约）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（同 cycle-dispatch-barrier.test.ts 模式；routeDispatch → lane-status 链路消费）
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
import { getTask } from '../../src/main/storage/tasks/repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import { listByTask } from '../../src/main/storage/tasks/human-requests-repo';
import {
  executeDispatch,
  handleTaskReply,
  handleCycleContextIpc,
  resolveCycleInject,
  waitForTaskReply,
  __pendingWaitCountForTest,
  __resetCycleStateForTest,
  type WaitChainsResult,
} from '../../src/main/agent/dispatch-wait';
import { insertCycleAnchor } from '../../src/main/agent/cycle-state';
import {
  RouterService,
  INJECT_DEBOUNCE_MS,
  clearPendingCycleInject,
  __resetCycleInjectForTest,
  type InternalEvent,
} from '../../src/main/agent/router-service';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import { dispatchRegistry, __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import { TASK_REPLY_EVENT_TYPE, DISPATCH_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { registerLane, __clearLaneForTest } from '../../src/main/agent/session-lane';
import { steerEventRendersRow } from '../../src/main/agent/steer-evidence';
import { getDispatchToolDefs, getOrchestrationToolDefs } from '../../src/main/agent/builtin-tools';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import { createLLMProvider } from '../../src/main/agent/llm-provider';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import { runChatLoop, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import { emitChildIpcMessage } from './child-ipc-sim';
import { deleteSessionOp } from '../../src/main/im/session-ops';

// === 共享夹具（cycle-dispatch-barrier.test.ts 同款） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-inject-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-sub1', 'inst-sub2']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'cycle-inject' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub1', false);
  addSessionMember(sess.id, 'inst-sub2', false);
  sessChatId = sess.id;

  __resetCycleStateForTest();
  __resetDispatchRegistryForTest();
  __resetCycleInjectForTest();
  __clearLaneForTest();
  sentEvents.length = 0;
  installSendInterceptor();
});

afterEach(() => {
  process.send = originalSend;
  __resetCycleStateForTest();
  __resetDispatchRegistryForTest();
  __resetCycleInjectForTest();
  __clearLaneForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ══════════════════════════════════════════════════════════════════════════
// ①②④⑥（runtime 侧）：runChatLoop 挂起中注入 / 非挂起退化 / 双序竞态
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

describe('①②④ 等待批注入 / 非挂起退化（runChatLoop 级·wait_chains 载体）', () => {
  // 载体迁移说明（2026-11-26 派发不等待 §6.2）：本组原本以「executeDispatch 挂起
  // 等待」为可被注入打断的等待——派发即返回后该载体退役（工具结果恒为确认文案，
  // 注入无法把它翻成 injected）。断言意图逐条保留，载体换成唯一的生产等待路径：
  // 裸派发入周期链集 → loop 首轮 LLM 调 wait_chains 注册等待（executeWaitChains
  // → waitForTaskReply）→ 注入打断 → 等待以 injected 解除并回注为工具结果。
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

  /** wait_chains 载体公共段：裸派发 K 条 → 周期链集快照含全部链 */
  function seedChainSet(cfg: RuntimeConfig, tasks: string[], ssis: string[]): string[] {
    for (let i = 0; i < tasks.length; i++) {
      executeDispatch('ui', tasks[i]!, cfg, ssis[i]!, `ss-pm-set-${i}`, sessChatId);
    }
    const ids = dispatchContents().map((c) => c.task_id as string);
    expect(ids).toHaveLength(tasks.length);
    // 真实 IPC 形态：主进程 routeDispatch 落锚点后经 cycle-context 通知下发链集快照
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1, taskIds: ids });
    return ids;
  }

  it('① 挂起中用户修正注入 → 两链 pending 全量 injected + 决策轮上下文含 [用户中途补充] 合成行', async () => {
    const cfg = makeMainConfig();
    const ids = seedChainSet(cfg, ['A 任务', 'B 任务'], ['ss-r-i1a', 'ss-r-i1b']);
    const cW = { id: 'cW', name: 'wait_chains', arguments: { taskIds: ids } };
    let callIndex = 0;
    const rounds: StreamDelta[][] = [
      [
        { type: 'tool_use', toolCall: cW },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [{ type: 'text', content: '收到修正，已按方案B调整计划' }, { type: 'done', finishReason: 'stop' }],
    ];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        const deltas = rounds[callIndex] ?? rounds[rounds.length - 1]!;
        callIndex++;
        for (const d of deltas) yield d;
      }),
    });

    const loopPromise = runChatLoop(
      sessChatId,
      '并行查',
      cfg,
      makeContext(),
      undefined,
      undefined,
      undefined,
      'ss-inject-1',
    );

    // 首轮 LLM + wait_chains 对两链注册等待挂起（微任务冲刷）
    await vi.advanceTimersByTimeAsync(0);
    expect(__pendingWaitCountForTest()).toBe(2);

    // 挂起中注入到达（user_note）
    emitChildIpcMessage({
      type: 'steer',
      streamSessionId: 'ss-inject-1',
      body: '方向修正：登录改用方案B',
      injectKind: 'user_note',
    });

    await vi.advanceTimersByTimeAsync(0);
    const loopResult = await loopPromise;

    // 决策轮上下文：注入合成行在（drain 既有机器）
    const round2 = chatStreamMessages()[1]!;
    const steerRow = round2.find(
      (m) => m.role === 'user' && m.content.includes('[用户中途补充]') && m.content.includes('方向修正：登录改用方案B'),
    );
    expect(steerRow).toBeDefined();
    // 工具结果 = injected 标记：两链都被中断，pendingChains 双条目 + 注入摘要
    const waitMsg = round2.find((m) => m.role === 'tool' && m.toolCallId === 'cW')!;
    const parsed = JSON.parse(waitMsg.content) as WaitChainsResult;
    expect(parsed.done).toHaveLength(2);
    expect(parsed.done.every((d) => d.status === 'injected')).toBe(true);
    // 被中断链 id 与真实派发事件一致（跨模块 ID 单点生成契约）；
    // 注入摘要共用同一份快照 body（pendingChains 双条目 + note）
    const dispatchedIds = ids;
    for (const d of parsed.done) {
      const body = JSON.parse(d.body!) as {
        status: string;
        pendingChains: Array<{ taskId: string; status: string }>;
        note: string;
      };
      expect(body.status).toBe('injected');
      expect(body.pendingChains).toHaveLength(2);
      expect(body.pendingChains.every((p) => p.status === 'waiting')).toBe(true);
      expect(body.note).toContain('用户输入已注入');
      expect(dispatchedIds).toContain(body.pendingChains[0]!.taskId);
      expect(dispatchedIds).toContain(body.pendingChains[1]!.taskId);
    }
    // 回合以决策终文收尾 + steer 事件已 emit（持久化链路由 drain 统一发出）
    expect(loopResult).toContain('收到修正，已按方案B调整计划');
    expect(steerChunks().some((c) => (c.body ?? '').includes('方向修正：登录改用方案B'))).toBe(true);
  });

  it('② 挂起中裁决注入（adjudication kind）→ 同路径（injected + drain），note 带裁决语义', async () => {
    const cfg = makeMainConfig();
    const ids = seedChainSet(cfg, ['X 任务'], ['ss-r-i2a']);
    const cW = { id: 'cW', name: 'wait_chains', arguments: { taskIds: ids } };
    let callIndex = 0;
    const rounds: StreamDelta[][] = [
      [{ type: 'tool_use', toolCall: cW }, { type: 'done', finishReason: 'tool_use' }],
      [{ type: 'text', content: '已拍板方案A' }, { type: 'done', finishReason: 'stop' }],
    ];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        const deltas = rounds[callIndex] ?? rounds[rounds.length - 1]!;
        callIndex++;
        for (const d of deltas) yield d;
      }),
    });

    const loopPromise = runChatLoop(
      sessChatId,
      '委派',
      cfg,
      makeContext(),
      undefined,
      undefined,
      undefined,
      'ss-inject-2',
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(__pendingWaitCountForTest()).toBe(1);

    emitChildIpcMessage({
      type: 'steer',
      streamSessionId: 'ss-inject-2',
      body: '【需裁决】任务链 X：JWT 与 session 二选一',
      injectKind: 'adjudication',
    });

    await vi.advanceTimersByTimeAsync(0);
    const loopResult = await loopPromise;
    const round2 = chatStreamMessages()[1]!;
    // 同路径：裁决材料经 [用户中途补充] 进入决策轮上下文
    expect(
      round2.some((m) => m.role === 'user' && m.content.includes('[用户中途补充]') && m.content.includes('【需裁决】')),
    ).toBe(true);
    const waitMsg = round2.find((m) => m.role === 'tool' && m.toolCallId === 'cW')!;
    const parsed = JSON.parse(waitMsg.content) as WaitChainsResult;
    expect(parsed.done).toHaveLength(1);
    expect(parsed.done[0]!.status).toBe('injected');
    const body = JSON.parse(parsed.done[0]!.body!) as { status: string; note: string; pendingChains: unknown[] };
    expect(body.note).toContain('裁决请求已注入');
    expect(body.pendingChains).toHaveLength(1);
    expect(loopResult).toContain('已拍板方案A');
  });

  it('④ 非挂起时注入（等待批尚未形成）→ 退化为 pendingSteers 排队，wait_chains 结果不受扰', async () => {
    const cfg = makeMainConfig();
    const ids = seedChainSet(cfg, ['A 任务'], ['ss-r-i4a']);
    const taskId = ids[0]!;
    const cW = { id: 'cW', name: 'wait_chains', arguments: { taskIds: [taskId] } };
    let callIndex = 0;
    let releaseText!: () => void;
    const textGate = new Promise<void>((r) => {
      releaseText = r;
    });
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        if (callIndex === 0) {
          callIndex++;
          yield { type: 'text', content: '正在分析' };
          await textGate; // 受控暂停：此刻本流无任何 pending 等待（非挂起）
          yield { type: 'tool_use', toolCall: cW };
          yield { type: 'done', finishReason: 'tool_use' };
          return;
        }
        callIndex++;
        yield { type: 'text', content: '结合补充继续' };
        yield { type: 'done', finishReason: 'stop' };
      }),
    });

    const loopPromise = runChatLoop(
      sessChatId,
      '开始',
      cfg,
      makeContext(),
      undefined,
      undefined,
      undefined,
      'ss-inject-4',
    );
    // 轮1 LLM 流到受控暂停点（非挂起——wait_chains 尚未注册等待）
    await vi.advanceTimersByTimeAsync(0);
    // 注入到达：无 pending 可中断 → 纯排队（既有 steer 语义，零回归）
    emitChildIpcMessage({
      type: 'steer',
      streamSessionId: 'ss-inject-4',
      body: '补充：目标平台是 Windows',
      injectKind: 'user_note',
    });
    releaseText();
    await vi.advanceTimersByTimeAsync(0);
    // wait_chains 已注册等待 → 正常回执 settle（结果不被注入改写）
    expect(__pendingWaitCountForTest()).toBe(1);
    handleTaskReply({ task_id: taskId, status: 'completed', body: '结果A' });

    const loopResult = await loopPromise;
    const round2 = chatStreamMessages()[1]!;
    expect(
      round2.some((m) => m.role === 'user' && m.content.includes('[用户中途补充]') && m.content.includes('目标平台是 Windows')),
    ).toBe(true);
    const waitMsg = round2.find((m) => m.role === 'tool' && m.toolCallId === 'cW')!;
    // 真实回执，不是 injected 标记：done[0] 带回执原文 + completed 的交回附注
    const parsed = JSON.parse(waitMsg.content) as WaitChainsResult;
    expect(parsed.done).toHaveLength(1);
    expect(parsed.done[0]).toMatchObject({ taskId, status: 'completed', body: '结果A' });
    expect(parsed.notes.some((n) => n.includes(taskId) && n.includes('dispatch_followup'))).toBe(true);
    expect(loopResult).toContain('结合补充继续');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ⑥ 双序竞态锁（Review Focus ①：cycle-inject 与 task-reply 同瞬到达）
// ══════════════════════════════════════════════════════════════════════════

describe('⑥ 双序竞态（dispatch-wait 级，先到先处理）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('⑥a task-reply 先到 → 已 settle 链不在注入快照；仍挂起的链被中断；全 settle 后注入空转', async () => {
    const cfg = makeConfig();
    // 派发不等待（2026-11-26 §6.2）后等待由 waitForTaskReply 显式注册——
    // 本组（dispatch-wait 级）锁的「回执 / 注入双序竞态」语义不受影响
    executeDispatch('ui', 'A 任务', cfg, 'ss-r1', 'ss-pm-6a', sessChatId);
    executeDispatch('fe', 'B 任务', cfg, 'ss-r2', 'ss-pm-6a', sessChatId);
    const contents = dispatchContents();
    expect(contents).toHaveLength(2);
    const p1 = waitForTaskReply(contents[0]!.task_id as string, 'ui', cfg, sessChatId, 'ss-r1', undefined, undefined, 'ss-pm-6a');
    const p2 = waitForTaskReply(contents[1]!.task_id as string, 'fe', cfg, sessChatId, 'ss-r2', undefined, undefined, 'ss-pm-6a');
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });

    // 回执先到：链1 settle（结果落定）
    handleTaskReply({ task_id: contents[0]!.task_id, status: 'completed', body: '结果一' });
    // 注入后到：链1 已 settle 不进快照（「settle 的不含」）；链2 仍挂起 → 被中断
    const snap = resolveCycleInject('ss-pm-6a', '竞态测试注入');
    expect(snap).toHaveLength(1);
    expect(snap[0]!.taskId).toBe(contents[1]!.task_id);
    expect(snap[0]!.status).toBe('waiting');

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.body).toBe('结果一'); // settle 结果不受后到注入影响
    const parsed = JSON.parse(r2.body) as { status: string; pendingChains: Array<{ taskId: string }> };
    expect(parsed.status).toBe('injected');
    expect(parsed.pendingChains.map((p) => p.taskId)).toEqual([contents[1]!.task_id]);

    // 全 settle 后注入到达 → 空快照（退化为纯 pendingSteers 排队语义）
    expect(resolveCycleInject('ss-pm-6a', '迟到注入')).toEqual([]);
  });

  it('⑥b 注入先到 → 挂起批全量 injected；后到回执走迟到路径不二次翻转', async () => {
    const cfg = makeConfig();
    executeDispatch('ui', 'A 任务', cfg, 'ss-r1', 'ss-pm-6b', sessChatId);
    const contents = dispatchContents();
    const p1 = waitForTaskReply(contents[0]!.task_id as string, 'ui', cfg, sessChatId, 'ss-r1', undefined, undefined, 'ss-pm-6b');
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });

    const snap = resolveCycleInject('ss-pm-6b', '先手注入');
    expect(snap).toHaveLength(1);
    // 后到的 completed 回执：pending 已被注入消费 → 迟到路径（warn 留痕）——不抛、不改已 settle 的值
    expect(() =>
      handleTaskReply({ task_id: contents[0]!.task_id, status: 'completed', body: '迟到结果' }),
    ).not.toThrow();
    const r1 = await p1;
    expect((JSON.parse(r1.body) as { status: string }).status).toBe('injected');
  });

  it('⑥ 流隔离：注入只中断目标流的等待批，他流等待不受扰', async () => {
    const cfg = makeConfig();
    executeDispatch('ui', '本流任务', cfg, 'ss-m1', 'ss-pm-mine', sessChatId);
    executeDispatch('fe', '他流任务', cfg, 'ss-o1', 'ss-pm-other', sessChatId);
    const contents = dispatchContents();
    const pMine = waitForTaskReply(contents[0]!.task_id as string, 'ui', cfg, sessChatId, 'ss-m1', undefined, undefined, 'ss-pm-mine');
    const pOther = waitForTaskReply(contents[1]!.task_id as string, 'fe', cfg, sessChatId, 'ss-o1', undefined, undefined, 'ss-pm-other');
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });

    const snap = resolveCycleInject('ss-pm-mine', '定向注入');
    expect(snap).toHaveLength(1);
    expect(snap[0]!.taskId).toBe(contents[0]!.task_id);

    // 他流随后正常 settle（不受注入影响）
    handleTaskReply({ task_id: contents[1]!.task_id, status: 'completed', body: '他流结果' });
    const rOther = await pOther;
    expect(rOther.body).toBe('他流结果');
    const rMine = await pMine;
    expect((JSON.parse(rMine.body) as { status: string }).status).toBe('injected');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ②（主进程侧）裁决注入分流 + ⑤ 裁决回落 + ⑥b 主进程收割（RouterService 级）
// ══════════════════════════════════════════════════════════════════════════

/** 结构子集 mock runner（adjudication-routing.test.ts 同款，steer 返回值可注入）。
 * alive 可选：提供时 mock 带 hasActiveForSession（C1-I2 探活面）——真实语义
 * 「挂起中的队长回合 = runner 上该会话有活跃任务」；缺省不带（保旧结构子集形状，
 * RouterService 探活 typeof guard 保守视为活）。alive=false 须配 steerResult=false
 * （死流 = 无活跃回合 + steer 通道关，与真实 steer() 对无活跃流返回 false 同构）。 */
function mkMockRunner(
  steerResult = false,
  alive?: boolean,
): {
  runner: AgentRunner;
  executeTask: ReturnType<typeof vi.fn>;
  steer: ReturnType<typeof vi.fn>;
} {
  const executeTask = vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
    streamSessionId: t.streamSessionId,
  }));
  const notifyTaskReply = vi.fn(async (): Promise<void> => undefined);
  const steer = vi.fn((): boolean => steerResult);
  const runner = {
    executeTask,
    notifyTaskReply,
    steer,
    ...(alive !== undefined ? { hasActiveForSession: vi.fn((): boolean => alive) } : {}),
  } as unknown as AgentRunner;
  return { runner, executeTask, steer };
}

function mkEvent(type: string, content: Record<string, unknown>, sender: string): InternalEvent {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => sessChatId,
  };
}

/** 裁决载荷（Task 1 线协议契约：{adjudication:{title,prompt,options}}） */
const ADJUDICATION = {
  title: '登录方案二选一',
  prompt: 'JWT 与 session 两套登录方案冲突，请拍板择一推进',
  options: [{ id: 'opt-a', label: '方案A JWT' }],
};
const ADJUDICATION_BODY = JSON.stringify({ adjudication: ADJUDICATION });

/** 组装 PM + 子 agent 双 mock runner 的真实 RouterService；pmAlive = 队长在忙
 * （hasActiveForSession=true——投递队列 isLeaderBusy 端口的真实读面） */
function mkRouter(pmSteer = false, pmAlive?: boolean): {
  svc: RouterService;
  pmExec: ReturnType<typeof vi.fn>;
  pmSteerFn: ReturnType<typeof vi.fn>;
  subExec: ReturnType<typeof vi.fn>;
} {
  const pm = mkMockRunner(pmSteer, pmAlive);
  const sub = mkMockRunner(false);
  const svc = new RouterService({
    runners: new Map([
      ['inst-pm', pm.runner],
      ['inst-sub1', sub.runner],
    ]),
  });
  return { svc, pmExec: pm.executeTask, pmSteerFn: pm.steer, subExec: sub.executeTask };
}

/** 经 routeEvent 走真实 routeDispatch（tool_stream_session_id 可选——裁决注入定位键）。
 * 链注册保留（裁决 settle 判定依赖 in-flight 句柄）；用例间隔离靠 beforeEach 重置 */
async function seedDispatch(
  svc: RouterService,
  taskId: string,
  opts: { followupRound?: boolean; pmStream?: string } = {},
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
        ...(opts.followupRound ? { followup_round: true } : {}),
      },
      'agent-inst-pm',
    ),
    'owner',
    null,
    'inst-sub1',
  );
}

/** 经 routeEvent 走真实 routeTaskReply */
async function reply(
  svc: RouterService,
  taskId: string,
  status: string,
  body: string,
): Promise<void> {
  await svc.routeEvent(
    mkEvent(
      TASK_REPLY_EVENT_TYPE,
      { task_id: taskId, status, body, reply_to: 'inst-pm' },
      'agent-inst-sub1',
    ),
    'owner',
    null,
    'inst-pm',
  );
}

describe('②⑤⑥b 主进程侧：裁决 steer 注入 / 回落 / 收割（RouterService 级）', () => {
  it('② 需裁决回执经统一投递：例外立即叫起（旧裁决专用 steer 直投退役），不 systemKickoff、不落【需裁决】行；链 waiting_leader 语义不变', async () => {
    const { svc, pmExec, pmSteerFn } = mkRouter(true);
    await seedDispatch(svc, 'T-adj-inject', { pmStream: 'ss-pm-cur' });

    await reply(svc, 'T-adj-inject', 'needs_input', ADJUDICATION_BODY);
    await new Promise((r) => setTimeout(r, 20)); // 耗尽投递叫起的微任务

    // 统一投递（§6.4：需裁决属例外——立即叫起；deliverAdjudicationToPm 的
    // pmStream 专用 steer 直投退役，pmSteerFn 恒零调用）。mock 无
    // hasActiveForSession → 视为空闲 → 例外叫起一次 turnKind='wake'
    expect(pmSteerFn).not.toHaveBeenCalled();
    expect(pmExec).toHaveBeenCalledTimes(1);
    const wakeTask = pmExec.mock.calls[0]![0] as TaskConfig;
    expect(wakeTask.turnKind).toBe('wake');
    expect(wakeTask.body).toContain('- T-adj-inject（待你裁决）：');
    // 不落独立【需裁决】行：存在性判定按行首前缀（AL-R4——统一回执正文内层
    // 含裁决模板标题，子串判定会误判）
    expect(
      listMessagesBySession(sessChatId).some((r) => r.body.startsWith('【需裁决】')),
    ).toBe(false);
    // 链 waiting_leader 语义不变：in_flight + outcome=needs_input + run/task waiting_human
    const h = dispatchRegistry.get('T-adj-inject');
    expect(h?.status).toBe('in_flight');
    expect(h?.outcome).toBe('needs_input');
    expect(getActiveRun('T-adj-inject')?.status).toBe('waiting_human');
    expect(getTask('T-adj-inject')?.status).toBe('waiting_human');
    expect(listByTask('T-adj-inject')).toHaveLength(0);
  });

  it('⑤ I-4：队长在忙、注入通道关（steer 返回 false）→ 真尝试注入后回落空闲路径，材料不丢（行在 + 叫起）', async () => {
    const { svc, pmExec, pmSteerFn } = mkRouter(false, true); // steer 关 + 队长在忙
    await seedDispatch(svc, 'T-adj-fallback', { pmStream: 'ss-pm-dead' });
    // 车道条目在位（注入目标 = 队长自己的在跑流，AL-R9 表）
    registerLane(sessChatId, { taskId: null, streamSessionId: 'ss-pm-dead', assignmentId: 'inst-pm' });

    await reply(svc, 'T-adj-fallback', 'needs_input', ADJUDICATION_BODY);
    await new Promise((r) => setTimeout(r, 20));

    // §6.8 安全网：忙 → inject 真尝试（steer 载荷带 injectKind='receipt'）→
    // 通道关 → 回落空闲路径 → 需裁决属例外 → 立即叫起（批次不丢、材料不丢）
    expect(pmSteerFn).toHaveBeenCalled();
    const attempt = pmSteerFn.mock.calls[0] as unknown as [
      string, string, unknown, string, unknown, { receipt?: unknown },
    ];
    expect(attempt[3]).toBe('receipt');
    expect(attempt[5]?.receipt).toMatchObject({ taskId: 'T-adj-fallback', round: 1, status: 'needs_input' });
    // 统一回执行即时落库（D11）：该链恰一条 system 行，裁决材料在正文内
    const rows = listMessagesBySession(sessChatId).filter(
      (r) => r.sender === 'system' && r.taskId === 'T-adj-fallback',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body.startsWith('【dispatch 回执自动送达】')).toBe(true);
    // §8 结构化标记（与「链无 pmStream」用例的 meta 断言同类锁）
    const meta = JSON.parse(rows[0]!.contextJson ?? '{}') as Record<string, unknown>;
    expect(meta).toMatchObject({
      kind: 'receipt',
      taskId: 'T-adj-fallback',
      status: 'needs_input',
    });
    expect(rows[0]!.body).toContain(ADJUDICATION.title);
    // 回落叫起（§6.4）：批次不丢
    expect(pmExec).toHaveBeenCalledTimes(1);
    expect((pmExec.mock.calls[0]![0] as TaskConfig).turnKind).toBe('wake');
    expect((pmExec.mock.calls[0]![0] as TaskConfig).body).toContain('- T-adj-fallback（待你裁决）：');
  });

  it('⑤ 链无 pmStream 定位键（旧消息残链）→ 统一回执行即时落库 + 例外叫起（定位键不再参与投递），零回归', async () => {
    const { svc, pmExec, pmSteerFn } = mkRouter(true);
    await seedDispatch(svc, 'T-adj-nostream'); // 无 tool_stream_session_id

    await reply(svc, 'T-adj-nostream', 'needs_input', ADJUDICATION_BODY);
    await new Promise((r) => setTimeout(r, 20));
    // 旧「无定位键不尝试 steer」的门槛随统一投递退役——无定位键的链同样经
    // 投递队列例外叫起（注入目标由车道在跑表决定，与链上的 pmStream 无关）
    expect(pmSteerFn).not.toHaveBeenCalled();
    expect(pmExec).toHaveBeenCalledTimes(1);
    expect((pmExec.mock.calls[0]![0] as TaskConfig).turnKind).toBe('wake');
    // 统一回执行：恰一条 system 行，needs_input 标记 + 裁决材料
    const rows = listMessagesBySession(sessChatId).filter(
      (r) => r.sender === 'system' && r.taskId === 'T-adj-nostream',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body.startsWith('【dispatch 回执自动送达】')).toBe(true);
    const meta = JSON.parse(rows[0]!.contextJson ?? '{}') as Record<string, unknown>;
    expect(meta).toMatchObject({
      kind: 'receipt',
      taskId: 'T-adj-nostream',
      status: 'needs_input',
    });
    expect(rows[0]!.body).toContain(ADJUDICATION.prompt);
  });

  it('⑥b-续 主进程收割：注入中断的链 settle done → 回执行即时落库 + 投递队列叫起；下一轮重派不新增行', async () => {
    const { svc, pmExec } = mkRouter(true);
    await seedDispatch(svc, 'T-race-harvest', { pmStream: 'ss-pm-hv' });
    // 模拟注入先到（runtime 侧消费为 injected）→ 随后真实回执到达：主进程照常 settle
    await reply(svc, 'T-race-harvest', 'completed', '迟到结果全文');
    await new Promise((r) => setTimeout(r, 20));
    expect(dispatchRegistry.get('T-race-harvest')?.status).toBe('done');

    // D11 即时落行：settle 时行已在库（回执标题开头 + completed 标记）；
    // 投递队列在途归零 → 叫起一次（「settle done 未落行待补落」与「不唤醒」
    // 的旧口径随补投机器退役——D2 回执经队列回到队长）
    const rowsBefore = listMessagesBySession(sessChatId).filter(
      (r) =>
        r.taskId === 'T-race-harvest' &&
        r.sender === 'system' &&
        r.body.startsWith('【dispatch 回执自动送达】'),
    );
    expect(rowsBefore).toHaveLength(1);
    expect(rowsBefore[0]!.body).toContain('迟到结果全文');
    const meta = JSON.parse(rowsBefore[0]!.contextJson ?? '{}') as Record<string, unknown>;
    expect(meta).toMatchObject({ kind: 'receipt', taskId: 'T-race-harvest', status: 'completed' });
    expect(pmExec).toHaveBeenCalledTimes(1);
    expect((pmExec.mock.calls[0]![0] as TaskConfig).turnKind).toBe('wake');

    // 队长下一轮工具重派（followup）→ 不新增行（行在重派之前就已存在、重派零增量）
    await seedDispatch(svc, 'T-race-harvest', { followupRound: true, pmStream: 'ss-pm-hv' });
    const rowsAfter = listMessagesBySession(sessChatId).filter(
      (r) =>
        r.taskId === 'T-race-harvest' &&
        r.sender === 'system' &&
        r.body.startsWith('【dispatch 回执自动送达】'),
    );
    expect(rowsAfter).toHaveLength(1);
    expect(pmExec).toHaveBeenCalledTimes(1); // 重派不触发投递（无回执产生）
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ③⑤ 用户输入注入：8s 合批 / 会话清理 / 失败回落（RouterService 级）
// ══════════════════════════════════════════════════════════════════════════

describe('③⑤ 用户输入注入合批与回落（RouterService 级）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** 周期中会话 + 车道（挂起中的队长回合）+ 可注入 runner（探活活——真实语义：
   * 可注入状态 = runner 上该会话有活跃任务） */
  function setupLane(steerResult: boolean): {
    svc: RouterService;
    exec: ReturnType<typeof vi.fn>;
    steer: ReturnType<typeof vi.fn>;
  } {
    insertCycleAnchor(sessChatId, []);
    const { runner, executeTask, steer } = mkMockRunner(steerResult, true);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    registerLane(sessChatId, {
      taskId: null,
      streamSessionId: 'ss-lane-cycle',
      assignmentId: 'inst-pm',
    });
    return { svc, exec: executeTask, steer };
  }

  it('③ 8s 窗口内 3 条 → 单次注入单条合成消息（不派发新回合）', async () => {
    const { svc, exec, steer } = setupLane(true);
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '第一条修正' });
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '第二条补充' });
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '第三条紧急' });

    // 窗口内：不注入不派发
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS - 1);
    expect(steer).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();

    // 到期：单次注入，合成消息带序号
    await vi.advanceTimersByTimeAsync(1);
    expect(steer).toHaveBeenCalledTimes(1);
    const [stream, body, , kind] = steer.mock.calls[0] as [string, string, unknown, string];
    expect(stream).toBe('ss-lane-cycle');
    expect(kind).toBe('user_note');
    expect(body).toContain('[用户补充 1/3] 第一条修正');
    expect(body).toContain('[用户补充 2/3] 第二条补充');
    expect(body).toContain('[用户补充 3/3] 第三条紧急');
    // 回应义务（2026-12-16 R1，调用点矩阵第 4 行）：周期进行中的用户输入带 respond
    expect((steer.mock.calls[0] as unknown[])[5]).toEqual({ respond: true });
    expect(exec).not.toHaveBeenCalled(); // 零新回合
  });

  it('③b 合批体往返锁（R8 匹配收紧）：真实合批路径拼出的正文，证据函数认出每条原文、不认无关短句', async () => {
    // 生产者真实产出 → 消费者直接消费：合批体由 router-service.mergedInjectBody 经
    // 真实 8s 合批路径拼出（不经手写），喂给 turn-reconstructor 步骤② 的证据判定
    //（steerEventRendersRow）——每条原文都被认出（含自带空行的多段原文），只是
    // 原文子串的无关短句不被认出
    const { svc, steer } = setupLane(true);
    const bodies = ['第一段说明\n\n第二段说明', '继续', '请继续推进，不用等我确认'];
    for (const body of bodies) {
      await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body });
    }
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);

    expect(steer).toHaveBeenCalledTimes(1);
    const merged = (steer.mock.calls[0] as unknown[])[1] as string;
    for (const body of bodies) {
      expect(steerEventRendersRow(merged, body), `应认出原文：${JSON.stringify(body)}`).toBe(true);
    }
    for (const stranger of ['继续推进', '说明', '第二段说明']) {
      expect(steerEventRendersRow(merged, stranger), `不应认出：${JSON.stringify(stranger)}`).toBe(false);
    }
  });

  it('③ 窗口后新消息开新窗（第二次注入独立单发）', async () => {
    const { svc, steer } = setupLane(true);
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '第一批' });
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);
    expect(steer).toHaveBeenCalledTimes(1);
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '第二批' });
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);
    expect(steer).toHaveBeenCalledTimes(2);
    expect((steer.mock.calls[1] as unknown[])[1]).toBe('第二批'); // 单条不套序号
  });

  it('I-5（AL-R9 注入路径）：队长回合在跑、单条目被成员覆盖 → 周期用户消息注入队长的流而非成员的流', async () => {
    insertCycleAnchor(sessChatId, []);
    const leader = mkMockRunner(true, true); // steer 可注入 + 队长回合活跃
    // 成员死流（不活跃 + steer 通道关——同文件约定 alive=false 须配
    // steerResult=false）：探活若回退到单条目 getLane 会命中成员条目并判死
    //（死流 → 落穿派发），用例即红；走 AL-R9 在跑表则命中队长条目（活跃）
    // → 注入队长的流
    const other = mkMockRunner(false, false);
    const svc = new RouterService({
      runners: new Map([
        ['inst-pm', leader.runner],
        ['inst-other', other.runner],
      ]),
    });
    // 队长回合注册（在跑表写入）→ 成员回合覆盖单条目车道
    registerLane(sessChatId, { taskId: null, streamSessionId: 'ssi-leader', assignmentId: 'inst-pm' });
    registerLane(sessChatId, { taskId: null, streamSessionId: 'ssi-other', assignmentId: 'inst-other' });

    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '给队长的修正' });
    // L9（Task 13）：防抖语义进锁——窗口内零注入。防抖被移除的变异（入队即
    // 同步 fire）下本断言先红，而非只能靠到期后的调用次数分辨注入次数
    expect(leader.steer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);

    // 注入目标 = 队长自己的在跑流（AL-R9 在跑表——单条目已指向成员），
    // user_note 语义与防抖合批不变
    expect(leader.steer).toHaveBeenCalledTimes(1);
    const [stream, , , kind] = leader.steer.mock.calls[0] as [string, string, unknown, string];
    expect(stream).toBe('ssi-leader');
    expect(kind).toBe('user_note');
    expect(leader.steer.mock.calls[0]![1]).toBe('给队长的修正');
    // 回应义务（2026-12-16 R1）：注入队长的流同样带 respond
    expect(leader.steer.mock.calls[0]![5]).toEqual({ respond: true });
    // 不落到成员的流、不派发新回合
    expect(other.steer).not.toHaveBeenCalled();
    expect(leader.executeTask).not.toHaveBeenCalled();
    expect(other.executeTask).not.toHaveBeenCalled();
  });

  it('③-续 会话清理钩子：窗口内清理 → 到期不注入不派发（deleteSessionOp 接线 + 直接钩子）', async () => {
    const { svc, steer, exec } = setupLane(true);
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '将被清理' });
    // 直接钩子：清理后到期静默
    clearPendingCycleInject(sessChatId);
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);
    expect(steer).not.toHaveBeenCalled();

    // deleteSessionOp 接线：入队 → 删会话 → 到期不注入不派发（清理钩子生效）
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '随会话而去' });
    deleteSessionOp(sessChatId);
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);
    expect(steer).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('③-续 服务级停服：窗口内 stop() → 到期不注入不派发（RouterService.stop() 接线锁）', async () => {
    const { svc, steer, exec } = setupLane(true);
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '随停服而去' });
    svc.stop();
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);
    expect(steer).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('⑤ 注入失败（steer 返回 false）→ 回落正常派发新回合（消息不丢）', async () => {
    const { svc, exec, steer } = setupLane(false);
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '回落派发正文' });
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);

    expect(steer).toHaveBeenCalledTimes(1); // 尝试过注入
    expect(exec).toHaveBeenCalledTimes(1); // 回落：正常派发新回合
    const task = exec.mock.calls[0]?.[0] as TaskConfig;
    expect(task.body).toBe('回落派发正文');
    expect(task.executionSessionId).toBe(sessChatId);
  });

  it('⑤ 无车道（周期孤儿锚点 / runner 不活跃）→ 回落正常派发新回合', async () => {
    insertCycleAnchor(sessChatId, []);
    const { runner, executeTask, steer } = mkMockRunner(true);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    // 不注册车道——hasOpenCycle=true 但无挂起回合
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '孤儿周期消息' });
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);
    expect(steer).not.toHaveBeenCalled();
    expect(executeTask).toHaveBeenCalledTimes(1);
    const task = executeTask.mock.calls[0]?.[0] as TaskConfig;
    expect(task.body).toBe('孤儿周期消息');
  });

  // ════════════════════════════════════════════════════════════════════════
  // 终审 I-1：natural 闭合丢弃防抖窗口内用户消息——闭合清队列改回流。
  // 队长终文/闭合恰是用户追问高发时刻，旧实现 clearPendingCycleInject 只删
  // 队列不回流 → 入队后 ≤8s 内周期闭合的消息永不被处理
  // ════════════════════════════════════════════════════════════════════════

  it('终审 I-1 闭合回流：窗口内入队 → natural 闭合 → 待注入条目回落派发新回合（消息不丢、不走 steer）', async () => {
    const { svc, exec, steer } = setupLane(true);
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '闭合前追问一' });
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '闭合前追问二' });

    // 窗口内：已入队，未注入未派发（防抖语义不变）
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS - 1);
    expect(steer).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();

    // 周期自然闭合（队长终文时刻）→ 队列不丢：回落派发新回合
    const out = svc.endCycle(sessChatId, 'natural');
    expect(out.status).toBe('closed');

    // 回落走 dispatchChatTask 新回合（周期已闭合=正常语境），绝不 steer——
    // 闭合后车道可能仍在（队长聚合轮收尾中），注入只会打进已死上下文
    expect(steer).not.toHaveBeenCalled();
    expect(exec).toHaveBeenCalledTimes(1);
    const task = exec.mock.calls[0]?.[0] as TaskConfig;
    expect(task.executionSessionId).toBe(sessChatId);
    expect(task.body).toContain('闭合前追问一');
    expect(task.body).toContain('闭合前追问二');

    // 队列已原子取走：到期后无二次派发、无延迟注入
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(steer).not.toHaveBeenCalled();
  });

  // ════════════════════════════════════════════════════════════════════════
  // C2 Task 2（C1 终审 Important-2）：入队前死流探活——锚点 open 但队长流
  // 已死时跳过 8s 防抖立即回落派发；流活则防抖注入语义不变
  // ════════════════════════════════════════════════════════════════════════

  /** 锚点 + 车道 + 探活受控 runner（alive=false = 死流：无活跃回合 + steer 通道关） */
  function setupProbedLane(alive: boolean): {
    svc: RouterService;
    exec: ReturnType<typeof vi.fn>;
    steer: ReturnType<typeof vi.fn>;
  } {
    insertCycleAnchor(sessChatId, []);
    const { runner, executeTask, steer } = mkMockRunner(alive, alive);
    const svc = new RouterService({ runners: new Map([['inst-pm', runner]]) });
    registerLane(sessChatId, {
      taskId: null,
      streamSessionId: 'ss-lane-probe',
      assignmentId: 'inst-pm',
    });
    return { svc, exec: executeTask, steer };
  }

  it('C2-① 死流（探活失败）→ 跳过 8s 防抖立即派发（100ms 内新回合已在途）', async () => {
    const { svc, exec, steer } = setupProbedLane(false);
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '死流消息' });

    // 行为锁：远小于 8s 防抖窗口的 100ms 内派发已发生（旧实现此时尚在等窗口）
    await vi.advanceTimersByTimeAsync(100);
    expect(exec).toHaveBeenCalledTimes(1);
    const task = exec.mock.calls[0]?.[0] as TaskConfig;
    expect(task.body).toBe('死流消息');
    expect(task.executionSessionId).toBe(sessChatId);

    // 防抖窗口未开（无定时器残留）——到期后无第二次派发、无延迟注入
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);
    expect(exec).toHaveBeenCalledTimes(1);
    // 仅 steer 分流对死流的一次 no-op 尝试（既有死通道回退路径），非 user_note 注入：
    // a 步形状（无 injectKind；2026-12-16 R1 起六参、带 respond），不是合批的 user_note 注入
    expect(steer).toHaveBeenCalledTimes(1);
    const deadAttempt = steer.mock.calls[0] as unknown[];
    expect(deadAttempt.length).toBe(6);
    expect(deadAttempt[3]).toBeUndefined();
    expect(deadAttempt[5]).toEqual({ respond: true });
  });

  it('C2-② 活流（探活命中）→ 防抖语义不变：窗口内不派发，8s 到期单发 user_note 注入', async () => {
    const { svc, exec, steer } = setupProbedLane(true);
    await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '活流修正' });

    // 探活命中 → 照旧入队防抖：窗口过半不派发（若探活误判死流此处会立即派发）
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS - 1);
    expect(exec).not.toHaveBeenCalled();

    // 到期单发注入，零新回合
    await vi.advanceTimersByTimeAsync(1);
    expect(exec).not.toHaveBeenCalled();
    expect(steer).toHaveBeenCalledTimes(1);
    const [stream, body, , kind] = steer.mock.calls[0] as [string, string, unknown, string];
    expect(stream).toBe('ss-lane-probe');
    expect(body).toBe('活流修正');
    expect(kind).toBe('user_note');
    // 回应义务（2026-12-16 R1，调用点矩阵第 4 行）：第 6 参带 respond
    expect((steer.mock.calls[0] as unknown[])[5]).toEqual({ respond: true });
  });
});

// ══════════════════════════════════════════════════════════════════════════
// Task 8（2026-11-26 §6.10）：派发工具描述不等待口径回归锁——dispatch:<slug> 与
// wait_chains 描述防回归（旧「恢复等待纪律」「回合结束守卫」说法不得回潮）
// ══════════════════════════════════════════════════════════════════════════

describe('派发工具描述不等待口径（getDefs 断言，Task 8）', () => {
  it('dispatch:<slug> 描述带不等待口径（显名描述与缺省 fallback 两分支都带）', () => {
    const defs = getDispatchToolDefs([
      { slug: 'ui', assignmentId: 'inst-sub1', description: 'UI 专家' },
      { slug: 'fe', assignmentId: 'inst-sub2', description: '' },
    ]);
    expect(defs).toHaveLength(2);
    for (const d of defs) {
      expect(d.description).toContain('派出后立即返回');
      expect(d.description).toContain('结果到达后系统会自动通知你');
    }
    expect(defs[0]!.description).toContain('UI 专家');
  });

  it('wait_chains 描述为可选阻塞口径（不再指涉已退役的回合结束守卫）', () => {
    const defs = getOrchestrationToolDefs([
      { slug: 'ui', assignmentId: 'inst-sub1', description: 'UI' },
    ]);
    const wait = defs.find((d) => d.name === 'wait_chains');
    expect(wait).toBeDefined();
    expect(wait!.description).toContain('可选。在本次回复里阻塞等待指定链的结果');
    expect(wait!.description).toContain('已出结果的链立即返回');
    expect(wait!.description).not.toContain('回合结束守卫');
  });
});
