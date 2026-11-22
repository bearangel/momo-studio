// electron/tests/agent/dispatch-parallel.test.ts
//
// v2 dispatch 同轮并发执行回归锁（docs/specs/2026-08-25-dispatch-parallel-design.md §9）。
//
// 驱动方式（momo-test-rules 保真度）：
//   - 只 mock 进程/LLM 边界：createLLMProvider（chatStream 预置轮次）+ process.send 拦截
//   - dispatch 回执经真实 handleTaskReply 驱动（resolve 真实 pendingReplies），
//     不 mock executeDispatch 内部；subStreamSessionId / task_id 均由真实实现生成
//
// 核心断言（串行实现必红 → 并发实现转绿）：
//   同一轮发出 2 个 dispatch 时，B 的派发事件必须先于 A 的回执结果被发出
//   （串行下 B 的 dispatch 事件根本不会在 A 回执前发出）。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import type { LLMMessage, StreamDelta } from '../../src/main/agent/llm-provider';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { createLLMProvider } from '../../src/main/agent/llm-provider';
import { runChatLoop, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import { handleTaskReply } from '../../src/main/agent/dispatch-wait';
import { buildToolRegistry } from '../../src/main/agent/tools';
import { formatDispatchHint } from '../../src/main/agent/prompt-hints';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import { emitChildIpcMessage } from './child-ipc-sim';

// MemoryProvider stub：空对话 + 无 task（与 runtime-stream.test.ts 同款）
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

// === Mock 状态 ===

const sentChunks: unknown[] = [];

/** 从 sentChunks 中过滤出流式 chunk（排除 momo-internal-event / audit 等 IPC 消息） */
function streamChunks(): StreamChunk[] {
  const types = new Set(['start', 'thinking', 'text', 'tool_call', 'tool_result', 'end']);
  return sentChunks.filter((c) => {
    const t = (c as { type?: string }).type;
    return t !== undefined && types.has(t);
  }) as StreamChunk[];
}

/** 构造 mock chatStream——每次调用返回下一个预置的 delta 序列（与 runtime-stream.test.ts 同款） */
function mockProviderMultiRound(rounds: StreamDelta[][]): void {
  let callIndex = 0;
  vi.mocked(createLLMProvider).mockReturnValue({
    chat: vi.fn(),
    chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
      const deltas = rounds[callIndex] ?? rounds[rounds.length - 1]!;
      callIndex++;
      for (const d of deltas) yield d;
    }),
  });
}

// === 内部事件拦截 ===

interface ReplyPlan {
  /** 派发事件发出后延迟多少 ms 回执 */
  delayMs: number;
  body: string;
  toolCallsUsed?: number;
  /** failed 供「单成员失败不拖垮兄弟成员」用例（spec §12 #3） */
  status?: 'completed' | 'failed';
}

/**
 * 拦截 process.send：dispatch 内部事件按目标 assignmentId 的计划延迟回执
 * （经真实 handleTaskReply 驱动 pendingReplies——不 mock executeDispatch 内部）。
 * onSecondDispatch 在第 2 个 dispatch 事件发出时同步触发（并发中断用例的 abort 钩子）。
 * 返回 dispatched 数组（按发出顺序记录 dispatch_to），供断言。
 */
function installDispatchInterceptor(
  plans: Record<string, ReplyPlan>,
  onSecondDispatch?: () => void,
): string[] {
  const dispatched: string[] = [];
  process.send = ((msg: unknown): boolean => {
    const m = msg as {
      type?: string;
      eventType?: string;
      content?: { dispatch_to?: string; task_id?: string };
    };
    if (m?.type === 'momo-internal-event' && m.eventType === 'io.momo-studio.dispatch') {
      const target = m.content?.dispatch_to ?? '?';
      const taskId = m.content?.task_id;
      dispatched.push(target);
      const plan = plans[target];
      if (taskId && plan) {
        setTimeout(() => {
          handleTaskReply({
            task_id: taskId,
            body: plan.body,
            status: plan.status ?? 'completed',
            tool_calls_used: plan.toolCallsUsed ?? 0,
          });
        }, plan.delayMs);
      }
      if (dispatched.length === 2 && onSecondDispatch) onSecondDispatch();
    }
    sentChunks.push(msg);
    return true;
  }) as NonNullable<typeof process.send>;
  return dispatched;
}

/** sentChunks 中指定目标（dispatch_to）的 dispatch 内部事件下标；不存在返回 -1 */
function idxOfDispatchEvent(target: string): number {
  return sentChunks.findIndex(
    (c) =>
      (c as { type?: string }).type === 'momo-internal-event' &&
      (c as { content?: { dispatch_to?: string } }).content?.dispatch_to === target,
  );
}

/** sentChunks 中指定 callId 的 tool_call / tool_result chunk 下标；不存在返回 -1 */
function idxOfChunk(type: 'tool_call' | 'tool_result', callId: string): number {
  return sentChunks.findIndex(
    (c) => (c as { type?: string }).type === type && (c as { callId?: string }).callId === callId,
  );
}

/** 读取 chatStream 的各轮调用参数（messages / tools） */
function chatStreamCalls(): Array<{ messages: LLMMessage[]; tools?: unknown }> {
  const provider = vi.mocked(createLLMProvider).mock.results[0]!.value as {
    chatStream: ReturnType<typeof vi.fn>;
  };
  return provider.chatStream.mock.calls.map((call) => ({
    messages: call[0] as LLMMessage[],
    tools: call[1] as unknown,
  }));
}

// === Mock RuntimeConfig / RuntimeContext（与 runtime-stream.test.ts 同款） ===

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-bot',
    agentUserId: '@bot:localhost',
    systemPrompt: 'You are a test bot.',
    modelName: 'test-model',
    llmApiKey: 'test-key',
    workspaceDir: '/tmp/test',
    workspaceId: 'ws-1',
    role: 'standalone',
    contextWindow: 0,
    outputTokens: 0,
    subAgents: [],
    skills: [],
    mcpNames: [],
    allowedTools: [],
    deniedTools: [],
    isLeader: false,
    devMode: false,
    maxToolCalls: 10,
    ...overrides,
  };
}

/** 多成员会话 leader + 两个子 agent（researcher / writer）——dispatch 工具注册的前提（v25 会话快照判定） */
function makeMainConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return makeConfig({
    isLeader: true,
    subAgents: [
      { slug: 'researcher', assignmentId: 'inst-researcher', description: '研究员' },
      { slug: 'writer', assignmentId: 'inst-writer', description: '撰稿人' },
    ],
    ...overrides,
  });
}

function makeContext(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  const mockWsFs = {
    readFile: vi.fn().mockResolvedValue(Buffer.from('mock file content')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    listDir: vi.fn().mockResolvedValue([]),
    // v2.3 read_file 标记已读走 assertInWorkspace 归一化键——仿真真实 WorkspaceFS
    // 的被消费语义：相对路径 join workspace 根后 normalize 返回绝对路径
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
    workspaceId: 'ws-1',
    workspaceDir: '/tmp/test',
    creatorUserId: '@owner:test',
    roomId: '!room:localhost',
    streamSessionId: 'test-session',
    sendStreamChunk: () => {},
    toolModules: buildToolRegistry({
      wsFs: mockWsFs,
      workspaceId: 'ws-1',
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

// === 用例（spec §9） ===

describe('dispatch 同轮并发执行（spec 2026-08-25）', () => {
  const originalSend = process.send;
  /** seed 会话的真实 id（runChatLoop 以它为 roomId = executionSessionId，会话边界校验用） */
  let parallelSessId = '';

  beforeEach(() => {
    sentChunks.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);
    // executeDispatch 会话边界校验（2026-09-07 修复）需真实 session_members 行：
    // seed ws + agent 链 + 多成员会话（inst-bot leader + researcher / writer）
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-parallel-boundary-'));
    process.env.AP_USER_DATA_DIR = tmp;
    runMigrations();
    const db = getDb();
    db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
    for (const inst of ['inst-bot', 'inst-researcher', 'inst-writer']) {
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
    const sess = insertSession({ workspaceId: 'ws', title: 'parallel' });
    addSessionMember(sess.id, 'inst-bot', true);
    addSessionMember(sess.id, 'inst-researcher', false);
    addSessionMember(sess.id, 'inst-writer', false);
    parallelSessId = sess.id;
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
    closeDb();
    fs.rmSync(process.env.AP_USER_DATA_DIR ?? '', { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('同轮两个 dispatch 并发执行——B 的派发事件先于 A 的结果（串行实现必红）', async () => {
    const cA = { id: 'cA', name: 'dispatch:researcher', arguments: { task: 'A 任务' } };
    const cB = { id: 'cB', name: 'dispatch:writer', arguments: { task: 'B 任务' } };
    mockProviderMultiRound([
      [
        { type: 'tool_use', toolCall: cA },
        { type: 'tool_use', toolCall: cB },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [{ type: 'text', content: '汇总完成' }, { type: 'done', finishReason: 'stop' }],
    ]);
    // A 慢（50ms）B 快（10ms）——并发下 B 的派发事件必须在 A 回执处理完成之前发出
    installDispatchInterceptor({
      'inst-researcher': { delayMs: 50, body: 'A 结果' },
      'inst-writer': { delayMs: 10, body: 'B 结果' },
    });

    await runChatLoop(parallelSessId, '并行查', makeMainConfig(), makeContext());

    expect(idxOfDispatchEvent('inst-writer')).toBeGreaterThanOrEqual(0);
    expect(idxOfDispatchEvent('inst-writer')).toBeLessThan(idxOfChunk('tool_result', 'cA'));
  });

  it('并发批次 chip 同时出现——两个 tool_call chunk 均先于任何 tool_result', async () => {
    const cA = { id: 'cA', name: 'dispatch:researcher', arguments: { task: 'A 任务' } };
    const cB = { id: 'cB', name: 'dispatch:writer', arguments: { task: 'B 任务' } };
    mockProviderMultiRound([
      [
        { type: 'tool_use', toolCall: cA },
        { type: 'tool_use', toolCall: cB },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [{ type: 'text', content: '完成' }, { type: 'done', finishReason: 'stop' }],
    ]);
    installDispatchInterceptor({
      'inst-researcher': { delayMs: 50, body: 'A 结果' },
      'inst-writer': { delayMs: 10, body: 'B 结果' },
    });

    await runChatLoop(parallelSessId, '并行查', makeMainConfig(), makeContext());

    const firstResultIdx = Math.min(
      idxOfChunk('tool_result', 'cA'),
      idxOfChunk('tool_result', 'cB'),
    );
    expect(idxOfChunk('tool_call', 'cA')).toBeLessThan(firstResultIdx);
    expect(idxOfChunk('tool_call', 'cB')).toBeLessThan(firstResultIdx);
    // 完成顺序可见：B（10ms）的结果先于 A（50ms）
    expect(idxOfChunk('tool_result', 'cB')).toBeLessThan(idxOfChunk('tool_result', 'cA'));
  });

  it('消息回填按原 toolCalls 顺序——B 先完成仍排在 A 之后（协议 id 对应）', async () => {
    const cA = { id: 'cA', name: 'dispatch:researcher', arguments: { task: 'A 任务' } };
    const cB = { id: 'cB', name: 'dispatch:writer', arguments: { task: 'B 任务' } };
    mockProviderMultiRound([
      [
        { type: 'tool_use', toolCall: cA },
        { type: 'tool_use', toolCall: cB },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [{ type: 'text', content: '完成' }, { type: 'done', finishReason: 'stop' }],
    ]);
    installDispatchInterceptor({
      'inst-researcher': { delayMs: 50, body: 'A 结果' },
      'inst-writer': { delayMs: 10, body: 'B 结果' },
    });

    await runChatLoop(parallelSessId, '并行查', makeMainConfig(), makeContext());

    const calls = chatStreamCalls();
    const toolMsgs = calls[1]!.messages.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => (m as { toolCallId?: string }).toolCallId)).toEqual(['cA', 'cB']);
  });

  it('sub-budget 均分（D3）——budget=5 双 dispatch 各拿 3，追扣后预算耗尽', async () => {
    const cA = { id: 'cA', name: 'dispatch:researcher', arguments: { task: 'A 任务' } };
    const cB = { id: 'cB', name: 'dispatch:writer', arguments: { task: 'B 任务' } };
    mockProviderMultiRound([
      [
        { type: 'tool_use', toolCall: cA },
        { type: 'tool_use', toolCall: cB },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [{ type: 'text', content: '完成' }, { type: 'done', finishReason: 'stop' }],
    ]);
    installDispatchInterceptor({
      'inst-researcher': { delayMs: 10, body: 'A 结果', toolCallsUsed: 3 },
      'inst-writer': { delayMs: 10, body: 'B 结果', toolCallsUsed: 3 },
    });

    await runChatLoop(
      parallelSessId,
      '并行查',
      makeMainConfig({ maxToolCalls: 5 }),
      makeContext(),
    );

    const budgetOf = (target: string): unknown =>
      (
        sentChunks.find(
          (c) =>
            (c as { type?: string }).type === 'momo-internal-event' &&
            (c as { content?: { dispatch_to?: string } }).content?.dispatch_to === target,
        ) as { content?: { tool_budget?: unknown } } | undefined
      )?.content?.tool_budget;
    // 2026-11-22 起不再写入 tool_budget——子任务预算跟随用户预设（PM 自身段预扣
    // 与回执追扣的共享预算记账不受影响，见下方第二轮无工具断言）
    expect(budgetOf('inst-researcher')).toBeUndefined();
    expect(budgetOf('inst-writer')).toBeUndefined();
    // 5 - 2（段预扣）- 3 - 3（回执追扣）= -3 ≤ 0 → 第二轮不带工具
    expect(chatStreamCalls()[1]!.tools).toBeUndefined();
  });

  it('预算不足截断——budget=1 段长 2 只发 1 个 + budget_exhausted，被截成员无 chip', async () => {
    const cA = { id: 'cA', name: 'dispatch:researcher', arguments: { task: 'A 任务' } };
    const cB = { id: 'cB', name: 'dispatch:writer', arguments: { task: 'B 任务' } };
    mockProviderMultiRound([
      [
        { type: 'tool_use', toolCall: cA },
        { type: 'tool_use', toolCall: cB },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [{ type: 'text', content: '完成' }, { type: 'done', finishReason: 'stop' }],
    ]);
    const dispatched = installDispatchInterceptor({
      'inst-researcher': { delayMs: 10, body: 'A 结果' },
      'inst-writer': { delayMs: 10, body: 'B 结果' },
    });

    const result = await runChatLoop(
      parallelSessId,
      '并行查',
      makeMainConfig({ maxToolCalls: 1 }),
      makeContext(),
    );

    expect(dispatched).toEqual(['inst-researcher']);
    expect(idxOfChunk('tool_call', 'cB')).toBe(-1);
    const endChunk = streamChunks().find((c) => c.type === 'end') as { finishReason: string };
    expect(endChunk.finishReason).toBe('budget_exhausted');
    expect(result).toBe('(工具预算耗尽)');
  });

  it('并发批次中断——两成员均中断、无 tool_result 回填、end(interrupted)', async () => {
    const cA = { id: 'cA', name: 'dispatch:researcher', arguments: { task: 'A 任务' } };
    const cB = { id: 'cB', name: 'dispatch:writer', arguments: { task: 'B 任务' } };
    mockProviderMultiRound([
      [
        { type: 'tool_use', toolCall: cA },
        { type: 'tool_use', toolCall: cB },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [{ type: 'text', content: '完成' }, { type: 'done', finishReason: 'stop' }],
    ]);
    // 回执 500ms 不会到达——abort 在第 2 个派发事件发出时同步触发（先于任何回执）
    installDispatchInterceptor(
      {
        'inst-researcher': { delayMs: 500, body: 'A 结果' },
        'inst-writer': { delayMs: 500, body: 'B 结果' },
      },
      () => {
        // 模拟主进程 IPC 下发 abort。必须异步派发（真实 IPC 是跨进程异步投递）：
        // 同步重入会在 executeDispatch 的 async 包装 adopt 等待 Promise 之前触发
        // onAbort reject——产生生产不可能出现的「reject 先于 handler 挂接」窗口，
        // 被 vitest 记为 unhandled rejection（exit 1 假红）。setTimeout(0) 对齐
        // 真实 IPC 的下一轮事件循环送达语义（回执 delayMs=500 仍远在其后）。
        const startChunk = streamChunks().find((c) => c.type === 'start') as {
          streamSessionId: string;
        };
        setTimeout(() => {
          emitChildIpcMessage({ type: 'abort', streamSessionId: startChunk.streamSessionId });
        }, 0);
      },
    );

    const result = await runChatLoop(parallelSessId, '并行查', makeMainConfig(), makeContext());

    expect(result).toBe('(中断)');
    // 2026-11-19 abort-tool-inflight 契约变更：中断退出补合成 tool_result chip
    //（success=false「用户停止」——悬空 start 是 UI 悬转现场）；LLM 侧仍不回填
    //（chatStream 只被调用 1 轮 = 无第二轮请求，「中断-重试」死循环防线不变）
    const resA = streamChunks().find((c) => c.type === 'tool_result' && (c as { callId?: string }).callId === 'cA') as { success: boolean; result: string };
    expect(resA.success).toBe(false);
    expect(resA.result).toContain('用户停止');
    expect(idxOfChunk('tool_result', 'cB')).toBeGreaterThanOrEqual(0);
    expect(chatStreamCalls()).toHaveLength(1);
    const endChunk = streamChunks().find((c) => c.type === 'end') as { finishReason: string };
    expect(endChunk.finishReason).toBe('interrupted');
  });

  it('单成员失败不拖垮兄弟成员——A 回 failed、B 正常完成（spec §12 #3）', async () => {
    const cA = { id: 'cA', name: 'dispatch:researcher', arguments: { task: 'A 任务' } };
    const cB = { id: 'cB', name: 'dispatch:writer', arguments: { task: 'B 任务' } };
    mockProviderMultiRound([
      [
        { type: 'tool_use', toolCall: cA },
        { type: 'tool_use', toolCall: cB },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [{ type: 'text', content: '完成' }, { type: 'done', finishReason: 'stop' }],
    ]);
    installDispatchInterceptor({
      'inst-researcher': { delayMs: 10, body: 'A 失败原因', status: 'failed' },
      'inst-writer': { delayMs: 50, body: 'B 结果' },
    });

    await runChatLoop(parallelSessId, '并行查', makeMainConfig(), makeContext());

    // A 失败：失败 chip + 失败文案回填；B 不受影响：成功 chip
    const resultOf = (callId: string): { success: boolean; subStatus?: string } =>
      sentChunks[idxOfChunk('tool_result', callId)] as { success: boolean; subStatus?: string };
    expect(resultOf('cA')).toMatchObject({ success: false, subStatus: 'failed' });
    expect(resultOf('cB')).toMatchObject({ success: true, subStatus: 'completed' });
    // 失败属非 abort 错误——回填按原序保留两条 tool 消息，A 的内容含失败原因
    const calls = chatStreamCalls();
    const toolMsgs = calls[1]!.messages.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => (m as { toolCallId?: string }).toolCallId)).toEqual(['cA', 'cB']);
    expect((toolMsgs[0] as { content: string }).content).toContain('A 失败原因');
    // chat loop 正常收敛到 stop（非 interrupted / budget_exhausted）
    const endChunk = streamChunks().find((c) => c.type === 'end') as { finishReason: string };
    expect(endChunk.finishReason).toBe('stop');
  });

  it('混排——dispatch / read_file / dispatch 各自原位，read_file 串行保序', async () => {
    const cA = { id: 'cA', name: 'dispatch:researcher', arguments: { task: 'A 任务' } };
    const cR = { id: 'cR', name: 'read_file', arguments: { path: 'a.txt' } };
    const cB = { id: 'cB', name: 'dispatch:writer', arguments: { task: 'B 任务' } };
    mockProviderMultiRound([
      [
        { type: 'tool_use', toolCall: cA },
        { type: 'tool_use', toolCall: cR },
        { type: 'tool_use', toolCall: cB },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [{ type: 'text', content: '完成' }, { type: 'done', finishReason: 'stop' }],
    ]);
    installDispatchInterceptor({
      'inst-researcher': { delayMs: 10, body: 'A 结果' },
      'inst-writer': { delayMs: 10, body: 'B 结果' },
    });

    await runChatLoop(parallelSessId, '混合任务', makeMainConfig(), makeContext());

    // 两段各长 1（A 单独一段、B 单独一段），read_file 原位串行——回填顺序不变
    const calls = chatStreamCalls();
    const toolMsgs = calls[1]!.messages.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => (m as { toolCallId?: string }).toolCallId)).toEqual([
      'cA',
      'cR',
      'cB',
    ]);
    for (const callId of ['cA', 'cR', 'cB']) {
      const idx = idxOfChunk('tool_result', callId);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect((sentChunks[idx] as { success?: boolean }).success).toBe(true);
    }
  });

  it('重复检测在段内截断——3 个相同 dispatch 执行 2 个后终止', async () => {
    const mk = (id: string): { id: string; name: string; arguments: Record<string, unknown> } => ({
      id,
      name: 'dispatch:researcher',
      arguments: { task: '同一任务' },
    });
    mockProviderMultiRound([
      [
        { type: 'tool_use', toolCall: mk('c1') },
        { type: 'tool_use', toolCall: mk('c2') },
        { type: 'tool_use', toolCall: mk('c3') },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [{ type: 'text', content: '完成' }, { type: 'done', finishReason: 'stop' }],
    ]);
    const dispatched = installDispatchInterceptor({
      'inst-researcher': { delayMs: 10, body: 'ok' },
    });

    const result = await runChatLoop(parallelSessId, '重复任务', makeMainConfig(), makeContext());

    // 第 3 个成员在段扫描时命中重复检测（窗口内同签名计数 = 3）→ 段截断为前 2 个
    expect(dispatched).toEqual(['inst-researcher', 'inst-researcher']);
    const endChunk = streamChunks().find((c) => c.type === 'end') as { finishReason: string };
    expect(endChunk.finishReason).toBe('stop');
    expect(result).toContain('重复');
  });
});

describe('formatDispatchHint 并行教学（spec §7.2）', () => {
  it('多成员会话 leader + 有 subAgents → 含同轮连发并行教学', () => {
    const hint = formatDispatchHint(makeMainConfig());
    expect(hint).toContain('同一次回复中连续发出多个 dispatch');
    expect(hint).toContain('并行执行');
  });

  it('非 leader / 无 subAgents → 空串（普通 agent 不受影响）', () => {
    expect(formatDispatchHint(makeConfig())).toBe('');
  });

  it('isLeader 但 subAgents 为空 → 空串（OR 早退条件的另一半）', () => {
    expect(formatDispatchHint(makeConfig({ isLeader: true }))).toBe('');
  });
});

// pm-agent.yaml 定位文案锁（spec 2026-10-08 重定位）随 2026-11-02 内置资源极简化
// 整体退役——pm-agent 预置已下架，该锁不再有主体；dispatch 并行教学语义由上方
// formatDispatchHint 用例组独立锁定，不受影响。
