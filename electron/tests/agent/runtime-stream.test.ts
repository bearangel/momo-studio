// electron/tests/agent/runtime-stream.test.ts
//
// 测试 runChatLoop 的流式 chunk 发送、预算管理、abort 逻辑。
// 不测完整 Matrix 集成——mock createLLMProvider 的 chatStream + MatrixClient + process.send。
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import type { LLMMessage, LLMToolDef, StreamDelta } from '../../src/main/agent/llm-provider';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { emitChildIpcMessage } from './child-ipc-sim';

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { createLLMProvider } from '../../src/main/agent/llm-provider';
import { runChatLoop, type RuntimeContext, type RunChatLoopStats } from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import { executeDispatch, handleTaskReply } from '../../src/main/agent/dispatch-wait';
import { formatBudgetHint } from '../../src/main/agent/prompt-hints';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';

// B11：MemoryProvider stub。默认空对话 + 无 task（messages = [system, user]）；单测通过 mockProviderOverride 覆盖。
let mockProviderOverride: Partial<MemoryProvider> | null = null;
const stubMemoryProvider: MemoryProvider = {
  getTaskContext: async (taskId: string) =>
    mockProviderOverride?.getTaskContext
      ? mockProviderOverride.getTaskContext(taskId)
      : null,
  getConversationContext: async (roomId: string, opts) =>
    mockProviderOverride?.getConversationContext
      ? mockProviderOverride.getConversationContext(roomId, opts)
      : { messages: [] },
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

// runChatLoop 会话边界过滤（2026-09-07 二段修复）每轮触 DB——文件级兜底：
// 未显式设 AP_USER_DATA_DIR 的 describe 也指向临时目录（防惰性 getDb 落到
// 默认用户目录缓存句柄，污染后续 describe 的 seed）；每用例后 closeDb 防句柄泄漏
const fallbackTmp = path.join(
  os.tmpdir(),
  `ap-stream-fallback-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
beforeEach(() => {
  if (!process.env.AP_USER_DATA_DIR) {
    fs.mkdirSync(fallbackTmp, { recursive: true });
    process.env.AP_USER_DATA_DIR = fallbackTmp;
  }
});
afterEach(() => {
  closeDb();
});
afterAll(() => {
  fs.rmSync(fallbackTmp, { recursive: true, force: true });
});

/** 从 sentChunks 中过滤出流式 chunk（排除 audit:toolCall 等 IPC 消息） */
function streamChunks(): StreamChunk[] {
  const types = new Set(['start', 'thinking', 'text', 'tool_call', 'tool_result', 'end']);
  return sentChunks.filter((c) => {
    const t = (c as { type?: string }).type;
    return t !== undefined && types.has(t);
  }) as StreamChunk[];
}

/** 构造 mock chatStream——每次调用返回下一个预置的 delta 序列 */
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

/** 构造 mock chatStream——单次调用返回指定 delta 序列 */
function mockProvider(deltas: StreamDelta[]): void {
  mockProviderMultiRound([deltas]);
}

// === 内部事件捕获（dispatch 经 process.send 的 momo-internal-event 信封发出） ===

/** 从 sentChunks（含全部 IPC 消息）里找指定 eventType 的内部事件 content */
function findInternalEventContent(eventType: string): Record<string, unknown> | undefined {
  const evt = sentChunks.find(
    (m) =>
      (m as { type?: string }).type === 'momo-internal-event' &&
      (m as { eventType?: string }).eventType === eventType,
  ) as { content?: Record<string, unknown> } | undefined;
  return evt?.content;
}

// === Mock RuntimeConfig ===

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
    subAgents: [],
    skills: [],
    mcpNames: [],
    allowedTools: [],
    deniedTools: [],
    isLeader: false,
    devMode: false,
    maxToolCalls: 10,
    contextWindow: 0,
    outputTokens: 0,
    ...overrides,
  };
}

// === Mock RuntimeContext ===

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
    // v1.5：FileTools 经 ctx.toolModules 路由；其他新增字段留占位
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

// === 测试 ===

describe('runChatLoop streaming', () => {
  const originalSend = process.send;

  beforeEach(() => {
    sentChunks.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    mockProviderOverride = null;
    __setMemoryProviderForTest(stubMemoryProvider);
    process.send = ((msg: unknown): boolean => {
      sentChunks.push(msg);
      return true;
    }) as NonNullable<typeof process.send>;
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
  });

  it('正常完成：发 start → text → end(stop)', async () => {
    mockProvider([
      { type: 'text', content: 'Hello' },
      { type: 'text', content: ' world' },
      { type: 'done', finishReason: 'stop' },
    ]);

    const result = await runChatLoop(
      '!room:localhost',
      'hi',
      makeConfig(),
      makeContext(),
    );

    expect(result).toBe('Hello world');

    const chunks = streamChunks();
    expect(chunks[0]!.type).toBe('start');
    expect(chunks.filter((c) => c.type === 'text')).toHaveLength(2);
    expect((chunks[1] as { delta: string }).delta).toBe('Hello');
    expect((chunks[2] as { delta: string }).delta).toBe(' world');
    const endChunk = chunks.find((c) => c.type === 'end') as { finishReason: string };
    expect(endChunk.finishReason).toBe('stop');
  });

  it('thinking 增量：发 thinking chunk 并持久化到最终消息', async () => {
    mockProvider([
      { type: 'thinking', content: 'Let me think...' },
      { type: 'text', content: 'Answer' },
      { type: 'done', finishReason: 'stop' },
    ]);

    await runChatLoop('!room:localhost', 'hi', makeConfig(), makeContext());

    const chunks = streamChunks();
    const thinking = chunks.filter((c) => c.type === 'thinking');
    expect(thinking).toHaveLength(1);
    expect((thinking[0] as { delta: string }).delta).toBe('Let me think...');
  });

  it('工具调用：发 tool_call → tool_result → text → end(stop)', async () => {
    const toolCall: { id: string; name: string; arguments: Record<string, unknown> } = {
      id: 'call_1',
      name: 'read_file',
      arguments: { path: 'test.txt' },
    };

    mockProviderMultiRound([
      // 第一轮：LLM 返回工具调用
      [{ type: 'tool_use', toolCall }, { type: 'done', finishReason: 'tool_use' }],
      // 第二轮：工具结果回传后 LLM 给出最终回复
      [{ type: 'text', content: 'Done' }, { type: 'done', finishReason: 'stop' }],
    ]);

    const ctx = makeContext({
      tools: [
        {
          name: 'read_file',
          description: 'read a file',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    });

    const result = await runChatLoop(
      '!room:localhost',
      'read test.txt',
      makeConfig(),
      ctx,
    );

    expect(result).toBe('Done');

    const chunks = streamChunks();
    // start → tool_call → tool_result → text → end
    const toolCallChunk = chunks.find((c) => c.type === 'tool_call') as {
      toolName: string;
      args: Record<string, unknown>;
    };
    expect(toolCallChunk.toolName).toBe('read_file');
    expect(toolCallChunk.args).toEqual({ path: 'test.txt' });

    const toolResultChunk = chunks.find((c) => c.type === 'tool_result') as {
      toolName: string;
      result: string;
      success: boolean;
    };
    expect(toolResultChunk.toolName).toBe('read_file');
    expect(toolResultChunk.success).toBe(true);
  });

  it('预算耗尽：发 end(budget_exhausted)', async () => {
    // maxToolCalls=1：第一次工具调用后预算归零，第二次工具调用触发 budget_exhausted
    const toolCall1 = { id: 'c1', name: 'read_file', arguments: { path: 'a.txt' } };
    const toolCall2 = { id: 'c2', name: 'read_file', arguments: { path: 'b.txt' } };

    mockProviderMultiRound([
      [{ type: 'tool_use', toolCall: toolCall1 }, { type: 'done', finishReason: 'tool_use' }],
      [{ type: 'tool_use', toolCall: toolCall2 }, { type: 'done', finishReason: 'tool_use' }],
      [{ type: 'text', content: 'final' }, { type: 'done', finishReason: 'stop' }],
    ]);

    const result = await runChatLoop(
      '!room:localhost',
      'hi',
      makeConfig({ maxToolCalls: 1 }),
      makeContext({ tools: [{ name: 'read_file', description: '', inputSchema: { type: 'object', properties: {} } }] }),
    );

    const chunks = streamChunks();
    const endChunk = chunks.find((c) => c.type === 'end') as { finishReason: string };
    expect(endChunk.finishReason).toBe('budget_exhausted');

    // 只执行了 1 次工具（第一次后预算归零，第二次触发 budget_exhausted）
    const toolResults = chunks.filter((c) => c.type === 'tool_result');
    expect(toolResults).toHaveLength(1);
  });

  it('maxToolCalls=0：不向 LLM 暴露工具（纯对话模式）', async () => {
    mockProvider([
      { type: 'text', content: 'No tools needed' },
      { type: 'done', finishReason: 'stop' },
    ]);

    const result = await runChatLoop(
      '!room:localhost',
      'hi',
      makeConfig({ maxToolCalls: 0 }),
      makeContext({ tools: [{ name: 'read_file', description: '', inputSchema: { type: 'object', properties: {} } }] }),
    );

    expect(result).toBe('No tools needed');
    // chatStream 的 tools 参数应为 undefined
    const mockCall = vi.mocked(createLLMProvider).mock.results[0]!.value as {
      chatStream: ReturnType<typeof vi.fn>;
    };
    const chatStreamCall = mockCall.chatStream.mock.calls[0]!;
    expect(chatStreamCall[1]).toBeUndefined(); // tools 参数
  });

  it('maxToolCalls=-1：无限预算（Infinity）', async () => {
    const rounds: StreamDelta[][] = [];
    for (let i = 0; i < 15; i++) {
      rounds.push([
        { type: 'tool_use', toolCall: { id: `c${i}`, name: 'read_file', arguments: { path: `${i}.txt` } } },
        { type: 'done', finishReason: 'tool_use' as const },
      ]);
    }
    rounds.push([{ type: 'text', content: 'done' }, { type: 'done', finishReason: 'stop' as const }]);

    mockProviderMultiRound(rounds);

    const result = await runChatLoop(
      '!room:localhost',
      'hi',
      makeConfig({ maxToolCalls: -1 }),
      makeContext({ tools: [{ name: 'read_file', description: '', inputSchema: { type: 'object', properties: {} } }] }),
    );

    expect(result).toBe('done');
    const chunks = streamChunks();
    const endChunk = chunks.find((c) => c.type === 'end') as { finishReason: string };
    expect(endChunk.finishReason).toBe('stop');
    // 15 次工具调用全部执行（预算无限）
    expect(chunks.filter((c) => c.type === 'tool_result')).toHaveLength(15);
  });

  it('abort：发 end(interrupted)', async () => {
    // chatStream 先 yield 一个 text delta，然后等待 50ms（让测试触发 abort）
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (_msgs, _tools, signal): AsyncGenerator<StreamDelta> {
        yield { type: 'text', content: 'partial' };
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        if (signal.aborted) {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          throw err;
        }
        yield { type: 'text', content: ' rest' };
        yield { type: 'done', finishReason: 'stop' };
      }),
    });

    const promise = runChatLoop(
      '!room:localhost',
      'hi',
      makeConfig(),
      makeContext(),
    );

    // 等待 start chunk
    await vi.waitFor(() => {
      expect(streamChunks().some((c) => c.type === 'start')).toBe(true);
    });

    // 触发 abort——模拟主进程通过 IPC 发送 abort 消息
    // （经 child-ipc-sim 逐监听直投——forks 池下 vitest 反序列化监听在场）
    const startChunk = streamChunks().find((c) => c.type === 'start') as { streamSessionId: string };
    emitChildIpcMessage({ type: 'abort', streamSessionId: startChunk.streamSessionId });

    const result = await promise;

    const chunks = streamChunks();
    expect(result).toBe('partial');
    const endChunk = chunks.find((c) => c.type === 'end') as { finishReason: string };
    expect(endChunk.finishReason).toBe('interrupted');
  });

  it('stats：跟踪工具调用次数', async () => {
    const tc1 = { id: 'c1', name: 'read_file', arguments: { path: 'a.txt' } };
    const tc2 = { id: 'c2', name: 'read_file', arguments: { path: 'b.txt' } };

    mockProviderMultiRound([
      [{ type: 'tool_use', toolCall: tc1 }, { type: 'tool_use', toolCall: tc2 }, { type: 'done', finishReason: 'tool_use' }],
      [{ type: 'text', content: 'done' }, { type: 'done', finishReason: 'stop' }],
    ]);

    const stats: RunChatLoopStats = { toolCallsUsed: 0 };
    await runChatLoop(
      '!room:localhost',
      'hi',
      makeConfig({ maxToolCalls: 10 }),
      makeContext({ tools: [{ name: 'read_file', description: '', inputSchema: { type: 'object', properties: {} } }] }),
      stats,
    );

    expect(stats.toolCallsUsed).toBe(2);
  });

  it('start chunk 携带 sessionId 和 senderAgentId（Task 6 字段迁移）', async () => {
    mockProvider([{ type: 'text', content: 'hi' }, { type: 'done', finishReason: 'stop' }]);

    await runChatLoop(
      '!special:localhost',
      'hello',
      makeConfig({ agentUserId: 'agent-mybot-x1' }),
      makeContext(),
    );

    const startChunk = streamChunks().find((c) => c.type === 'start') as {
      sessionId: string;
      senderAgentId: string;
    };
    expect(startChunk.sessionId).toBe('!special:localhost');
    expect(startChunk.senderAgentId).toBe('agent-mybot-x1');
  });
});

describe('formatBudgetHint', () => {
  it('maxToolCalls=-1（无限）→ 空字符串', () => {
    expect(formatBudgetHint(-1)).toBe('');
  });

  it('maxToolCalls=0（禁用）→ 禁用提示', () => {
    expect(formatBudgetHint(0)).toContain('禁止使用任何工具');
  });

  it('maxToolCalls=N → 含次数提示', () => {
    const hint = formatBudgetHint(5);
    expect(hint).toContain('5');
    expect(hint).toContain('工具调用上限');
  });
});

describe('dispatch 共享预算扣减', () => {
  const originalSend = process.send;
  /** 会话边界校验（2026-09-07 修复）要求真实 session_members 行——seed 的会话 id */
  let boundarySessId = '';

  beforeEach(() => {
    sentChunks.length = 0;
    // executeDispatch 会话边界校验需真实 DB：seed ws + agent 链 + 多成员会话
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-stream-boundary-'));
    process.env.AP_USER_DATA_DIR = tmp;
    runMigrations();
    const db = getDb();
    db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
    for (const inst of ['inst-bot', 'inst-researcher']) {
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
    const sess = insertSession({ workspaceId: 'ws', title: 'boundary' });
    addSessionMember(sess.id, 'inst-bot', true);
    addSessionMember(sess.id, 'inst-researcher', false);
    boundarySessId = sess.id;
    process.send = ((msg: unknown): boolean => {
      sentChunks.push(msg);
      return true;
    }) as NonNullable<typeof process.send>;
  });

  afterEach(() => {
    process.send = originalSend;
    closeDb();
    fs.rmSync(process.env.AP_USER_DATA_DIR ?? '', { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('executeDispatch + handleTaskReply 正确传递 toolCallsUsed', async () => {
    const config = makeConfig({
      role: 'main',
      subAgents: [{ slug: 'researcher', assignmentId: 'inst-researcher', description: 'Research' }],
    });

    const dispatchPromise = executeDispatch(
      'researcher', '帮我查资料', config, undefined, undefined, boundarySessId,
    );

    const dispatchContent = findInternalEventContent('io.momo-studio.dispatch') as {
      task_id: string;
    };
    handleTaskReply({
      task_id: dispatchContent.task_id,
      body: '资料已找到',
      status: 'completed',
      tool_calls_used: 5,
    });

    const result = await dispatchPromise;
    expect(result).toEqual({ taskId: dispatchContent.task_id, status: 'completed', body: '资料已找到', toolCallsUsed: 5 });
  });

  it('tool_calls_used 缺省时默认为 0', async () => {
    const config = makeConfig({
      role: 'main',
      subAgents: [{ slug: 'researcher', assignmentId: 'inst-researcher', description: 'Research' }],
    });

    const dispatchPromise = executeDispatch(
      'researcher', '任务', config, undefined, undefined, boundarySessId,
    );

    const dispatchContent = findInternalEventContent('io.momo-studio.dispatch') as {
      task_id: string;
    };
    handleTaskReply({
      task_id: dispatchContent.task_id,
      body: '完成了',
      status: 'completed',
    });

    const result = await dispatchPromise;
    expect(result).toEqual({ taskId: dispatchContent.task_id, status: 'completed', body: '完成了', toolCallsUsed: 0 });
  });
});

describe('v1.4 嵌套：dispatch 流式 chip', () => {
  const originalSend = process.send;
  /** seed 会话的真实 id（runChatLoop 以它为 roomId = executionSessionId） */
  let nestedSessId = '';

  beforeEach(() => {
    sentChunks.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    mockProviderOverride = null;
    __setMemoryProviderForTest(stubMemoryProvider);
    // executeDispatch 会话边界校验需真实 DB：seed ws + agent 链 + 多成员会话
    // （会话 id = runChatLoop 的 roomId '!room:localhost'——runtime 用它作 executionSessionId）
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-nested-boundary-'));
    process.env.AP_USER_DATA_DIR = tmp;
    runMigrations();
    const db = getDb();
    db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
    for (const inst of ['inst-bot', 'inst-researcher']) {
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
    const sess = insertSession({ workspaceId: 'ws', title: 'nested' });
    addSessionMember(sess.id, 'inst-bot', true);
    addSessionMember(sess.id, 'inst-researcher', false);
    nestedSessId = sess.id;
    process.send = ((msg: unknown): boolean => {
      sentChunks.push(msg);
      return true;
    }) as NonNullable<typeof process.send>;
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
    closeDb();
    fs.rmSync(process.env.AP_USER_DATA_DIR ?? '', { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('dispatch tool_call chunk 携带 isDispatch + subStreamSessionId + subAgent 信息', async () => {
    const toolCall = {
      id: 'c1',
      name: 'dispatch:researcher',
      arguments: { task: '查资料' },
    };

    mockProviderMultiRound([
      [{ type: 'tool_use', toolCall }, { type: 'done', finishReason: 'tool_use' }],
      [{ type: 'text', content: '汇总完成' }, { type: 'done', finishReason: 'stop' }],
    ]);

    // process.send 拦截 dispatch 内部事件，自动回 task_reply 来 resolve pending。
    // executeDispatch 同步注册 pending 后同步 send——事件到达时 pending 已就绪。
    const dispatchInterceptor = (msg: unknown): boolean => {
      const m = msg as { type?: string; eventType?: string; content?: { task_id?: string } };
      if (m?.type === 'momo-internal-event' && m.eventType === 'io.momo-studio.dispatch') {
        const taskId = m.content?.task_id;
        if (taskId) {
          setTimeout(() => {
            handleTaskReply({
              task_id: taskId,
              body: '资料已找到',
              status: 'completed',
              tool_calls_used: 0,
            });
          }, 0);
        }
      }
      sentChunks.push(msg);
      return true;
    };
    process.send = dispatchInterceptor as NonNullable<typeof process.send>;

    const config = makeConfig({
      role: 'main',
      subAgents: [{ slug: 'researcher', assignmentId: 'inst-researcher', name: '研究员', description: '查资料、读文档' }],
    });

    await runChatLoop(nestedSessId, '帮我查资料', config, makeContext());

    const chunks = streamChunks();
    const toolCallChunk = chunks.find(
      (c) => c.type === 'tool_call',
    ) as {
      toolName: string;
      isDispatch?: boolean;
      subStreamSessionId?: string;
      subAgentName?: string;
      subAgentAvatar?: string;
    };
    expect(toolCallChunk.toolName).toBe('dispatch:researcher');
    expect(toolCallChunk.isDispatch).toBe(true);
    expect(toolCallChunk.subStreamSessionId).toBeTruthy();
    expect(toolCallChunk.subAgentName).toBe('研究员');
    expect(toolCallChunk.subAgentAvatar).toBe('🤖');
  });

  // P2-2（2026-10-15 会话验收）：name 缺省（旧快照）→ 回退 slug；description 全文
  // 永不冒充显示名（验收实录：chip 显示「什么都可以问：问答、写作…」整段描述）
  it('dispatch chip 显示名：name 缺省回退 slug，description 不进名字', async () => {
    const toolCall = {
      id: 'c-p22',
      name: 'dispatch:researcher',
      arguments: { task: '查资料' },
    };
    mockProviderMultiRound([
      [{ type: 'tool_use', toolCall }, { type: 'done', finishReason: 'tool_use' }],
      [{ type: 'text', content: '汇总完成' }, { type: 'done', finishReason: 'stop' }],
    ]);
    const dispatchInterceptor = (msg: unknown): boolean => {
      const m = msg as { type?: string; eventType?: string; content?: { task_id?: string } };
      if (m?.type === 'momo-internal-event' && m.eventType === 'io.momo-studio.dispatch') {
        const taskId = m.content?.task_id;
        if (taskId) {
          setTimeout(() => {
            handleTaskReply({
              task_id: taskId,
              body: '资料已找到',
              status: 'completed',
              tool_calls_used: 0,
            });
          }, 0);
        }
      }
      sentChunks.push(msg);
      return true;
    };
    process.send = dispatchInterceptor as NonNullable<typeof process.send>;

    // 旧快照形态：SubAgentRef 无 name（name?: string 可缺省）
    const config = makeConfig({
      role: 'main',
      subAgents: [{ slug: 'researcher', assignmentId: 'inst-researcher', description: '什么都可以问：问答、写作、日常小任务' }],
    });

    await runChatLoop(nestedSessId, '帮我查资料', config, makeContext());

    const chunks = streamChunks();
    const toolCallChunk = chunks.find((c) => c.type === 'tool_call') as { subAgentName?: string };
    expect(toolCallChunk.subAgentName).toBe('researcher');
    expect(toolCallChunk.subAgentName).not.toContain('什么都可以问');
  });

  it('dispatch 成功后 tool_result chunk 携带 subStatus=completed', async () => {
    const toolCall = {
      id: 'c1',
      name: 'dispatch:researcher',
      arguments: { task: '查资料' },
    };

    mockProviderMultiRound([
      [{ type: 'tool_use', toolCall }, { type: 'done', finishReason: 'tool_use' }],
      [{ type: 'text', content: '完成' }, { type: 'done', finishReason: 'stop' }],
    ]);

    const dispatchInterceptor = (msg: unknown): boolean => {
      const m = msg as { type?: string; eventType?: string; content?: { task_id?: string } };
      if (m?.type === 'momo-internal-event' && m.eventType === 'io.momo-studio.dispatch') {
        const taskId = m.content?.task_id;
        if (taskId) {
          setTimeout(() => {
            handleTaskReply({ task_id: taskId, body: 'ok', status: 'completed', tool_calls_used: 0 });
          }, 0);
        }
      }
      sentChunks.push(msg);
      return true;
    };
    process.send = dispatchInterceptor as NonNullable<typeof process.send>;

    const config = makeConfig({
      role: 'main',
      subAgents: [{ slug: 'researcher', assignmentId: 'inst-researcher', description: 'R' }],
    });

    await runChatLoop(nestedSessId, 'hi', config, makeContext());

    const chunks = streamChunks();
    const toolResultChunk = chunks.find(
      (c) => c.type === 'tool_result',
    ) as { subStatus?: string; success: boolean };
    expect(toolResultChunk.success).toBe(true);
    expect(toolResultChunk.subStatus).toBe('completed');
  });

  it('子 agent start chunk 携带 parentStreamSessionId + subAgentName/Avatar', async () => {
    mockProvider([{ type: 'text', content: 'done' }, { type: 'done', finishReason: 'stop' }]);

    await runChatLoop(
      '!room:localhost',
      'task',
      makeConfig({ botName: '研究员', botAvatar: '🔬' }),
      makeContext(),
      undefined,
      'parent-session-123',
    );

    const startChunk = streamChunks().find(
      (c) => c.type === 'start',
    ) as {
      parentStreamSessionId?: string;
      subAgentName?: string;
      subAgentAvatar?: string;
    };
    expect(startChunk.parentStreamSessionId).toBe('parent-session-123');
    expect(startChunk.subAgentName).toBe('研究员');
    expect(startChunk.subAgentAvatar).toBe('🔬');
  });

  it('无 parentStreamSessionId 时 start chunk 不含嵌套字段', async () => {
    mockProvider([{ type: 'text', content: 'done' }, { type: 'done', finishReason: 'stop' }]);

    await runChatLoop('!room:localhost', 'hi', makeConfig(), makeContext());

    const startChunk = streamChunks().find(
      (c) => c.type === 'start',
    ) as {
      parentStreamSessionId?: string;
      subAgentName?: string;
    };
    expect(startChunk.parentStreamSessionId).toBeUndefined();
    expect(startChunk.subAgentName).toBeUndefined();
  });

  it('子 agent start chunk 携带 parentStreamSessionId（嵌套关系由 stream chunk 承载）', async () => {
    mockProvider([{ type: 'text', content: 'result' }, { type: 'done', finishReason: 'stop' }]);

    await runChatLoop(
      '!room:localhost',
      'task',
      makeConfig(),
      makeContext(),
      undefined,
      'parent-session-456',
    );

    // parent_stream_session_id 由 start chunk 携带，routeChunkToBuffer 据此写入
    // messages.parent_stream_session_id 列。
    const startChunk = streamChunks().find((c) => c.type === 'start') as {
      parentStreamSessionId?: string;
    };
    expect(startChunk.parentStreamSessionId).toBe('parent-session-456');
  });
});
