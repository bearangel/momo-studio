// electron/tests/agent/turn-model-override-runtime.test.ts
//
// 会话临时模型按轮下发——运行时子进程侧接线锁（spec
// docs/specs/2026-12-15-member-session-model-override-design.md §6.1 / §6.2 / D20）。
// 锁什么：
//   - runtime 合并：runTaskChatLoop 收到带 model 的 task-config → createLLMProvider 收到临时
//     模型的 model / baseUrl / provider / 密钥（以及随模型的思维配置、输出上限、流空闲超时）；
//     同一个常驻配置（AGENT_CONFIG）下，带 model 的回合与不带的回合各用各的模型，互不串扰
//   - 坏形状（D20）：task-config 监听不得因 model 字段抛错——缺字段 / 类型错 / null 一律整块
//     忽略、回落 AGENT_CONFIG 的模型、stderr 一行告警（不含密钥）、回合正常结束、进程不退出
//   - 自动压缩阈值读临时模型的窗口：AGENT_CONFIG 窗口未知而临时模型窗口已知 → 照常触发；
//     反之临时模型窗口未知 → fail-safe 跳过（不被 AGENT_CONFIG 的大窗口带偏）
//   - vision 位随临时模型并入；task-config 的 vision 专字段在场时优先
//
// 夹具保真度（momo-test-rules）：真实 runTaskChatLoop / createTaskMessageListener / 会话历史
// 重建 / token 估算；mock 只落在进程与网络边界（LLM provider、压缩 IPC、process.send /
// process.exit、electron 推送）。task-config 载荷经 JSON 往返——与真实父子 IPC 同形。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { StreamDelta, LLMMessage } from '../../src/main/agent/llm-provider';

vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

const { requestCompactionMock } = vi.hoisted(() => ({
  requestCompactionMock: vi.fn(),
}));

// 压缩 IPC 副作用边界（compact-auto.test.ts 同款）：尾部选择 / 序列化 / 估算走真实实现
vi.mock('../../src/main/agent/compaction-ipc', () => ({
  requestCompaction: requestCompactionMock,
  handleCompactionResultIpc: vi.fn(),
  COMPACTION_REQUEST_TIMEOUT_MS: 10_000,
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { MockInstance } from 'vitest';
import { createLLMProvider } from '../../src/main/agent/llm-provider';
import {
  createTaskMessageListener,
  runTaskChatLoop,
  type RuntimeContext,
} from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig, TaskConfig, TurnModelOverride, ExpandedImageItem } from '../../src/main/agent/runtime-config';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import {
  __resetEventBufferForTest,
  __routeChunkToBufferForTest,
  __flushEventBufferForTest,
} from '../../src/main/agent/stream-relay';

// ─── 夹具（runtime-task-driven.test.ts 同款） ───────────────────────────────

const ROOM = '!room:turn-model';
const tmpRoot = path.join(
  os.tmpdir(),
  `ap-turn-model-rt-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const sentChunks: unknown[] = [];
let exitSpy: MockInstance<typeof process.exit>;
const originalSend = process.send;

/** 一份合法的 model 块（设计 §6.2 十字段全必填）——临时模型换到了另一家供应商 */
const TEMP_MODEL: TurnModelOverride = {
  modelName: 'm-temp',
  modelBaseUrl: 'https://prov-b.test/v1',
  modelPlatform: 'anthropic',
  llmApiKey: 'key-b',
  thinking: { wire: 'anthropic-budget', kind: 'effort', mode: 'on', effort: 'high' },
  contextWindow: 200_000,
  outputTokens: 8192,
  modelMaxTokensParam: 'max_tokens',
  streamIdleTimeoutMs: 0,
  vision: true,
};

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

function mockProvider(deltas: StreamDelta[]): void {
  vi.mocked(createLLMProvider).mockReturnValue({
    chat: vi.fn(),
    chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
      for (const d of deltas) yield d;
    }),
  });
}

/** 捕获首轮 LLM 请求 messages 的 provider mock（单轮 stop 收口） */
function captureProvider(): { messages: () => LLMMessage[] } {
  let captured: LLMMessage[] = [];
  vi.mocked(createLLMProvider).mockReturnValue({
    chat: vi.fn(),
    chatStream: vi.fn(async function* (messages: LLMMessage[]): AsyncGenerator<StreamDelta> {
      captured = [...messages];
      yield { type: 'text', content: 'ok' };
      yield { type: 'done', finishReason: 'stop' };
    }),
  });
  return { messages: () => captured };
}

/** AGENT_CONFIG：配置模型 test-model（openai、无思维配置、窗口未知、非视觉） */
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
    vision: false,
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

function makeContext(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  const mockWsFs = {
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    listDir: vi.fn().mockResolvedValue([]),
  } as unknown as WorkspaceFS;
  const mockSkillRegistry = {
    list: () => [],
    getIndex: () => '',
  } as unknown as RuntimeContext['skillRegistry'];
  const ctxBase = {
    wsFs: mockWsFs,
    workspaceId: 'ws-1',
    workspaceDir: '/tmp/test',
    creatorUserId: '@owner:test',
    skillRegistry: mockSkillRegistry,
    sendStreamChunk: () => {},
  };
  return {
    ...ctxBase,
    tools: [],
    systemPrompt: 'You are a helpful assistant.',
    roomId: ROOM,
    streamSessionId: 'test-session',
    toolModules: buildToolRegistry({
      ...ctxBase,
      permissionConfig: { allowedTools: [], deniedTools: [] },
      streamSessionId: 'test-session',
      roomId: ROOM,
    }),
    ...overrides,
  };
}

function makeTaskConfig(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
    type: 'task-config',
    taskId: null,
    executionSessionId: ROOM,
    body: 'hi',
    streamSessionId: 'task-session-001',
    ...overrides,
  };
}

/** 经 JSON 往返（与真实父子 IPC 同形：undefined 键被丢掉、对象是纯数据） */
function overTheWire(cfg: TaskConfig): TaskConfig {
  return JSON.parse(JSON.stringify(cfg)) as TaskConfig;
}

function streamChunks(): StreamChunk[] {
  const types = new Set(['start', 'thinking', 'text', 'tool_call', 'tool_result', 'end']);
  return sentChunks.filter((c) => {
    const t = (c as { type?: string }).type;
    return t !== undefined && types.has(t);
  }) as StreamChunk[];
}

/** createLLMProvider 第 n 次调用的三参 */
function llmCall(index: number): { model: Record<string, unknown>; apiKey: string; opts: unknown } {
  const call = vi.mocked(createLLMProvider).mock.calls[index];
  if (!call) throw new Error(`createLLMProvider 未被调用（第 ${index + 1} 次）`);
  return { model: call[0] as Record<string, unknown>, apiKey: call[1], opts: call[2] };
}

function withoutKey<T extends object, K extends keyof T>(obj: T, key: K): Omit<T, K> {
  const copy: Partial<Record<keyof T, unknown>> = { ...obj };
  delete copy[key];
  return copy as Omit<T, K>;
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  __resetEventBufferForTest();
  sentChunks.length = 0;
  vi.mocked(createLLMProvider).mockReset();
  __setMemoryProviderForTest(stubMemoryProvider);
  requestCompactionMock.mockReset();
  requestCompactionMock.mockResolvedValue('结构化摘要MOCK');

  process.send = ((msg: unknown, callback?: (err: Error | null) => void): boolean => {
    const m = msg as { type?: string };
    if (m.type && ['start', 'thinking', 'text', 'tool_call', 'tool_result', 'end'].includes(m.type)) {
      sentChunks.push(msg);
    }
    if (callback) callback(null);
    return true;
  }) as NonNullable<typeof process.send>;

  // 只记录调用、不真正退出（退出与否用 exitSpy 的调用记录断言）
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
});

afterEach(() => {
  process.send = originalSend;
  __resetMemoryProviderForTest();
  exitSpy.mockRestore();
  vi.restoreAllMocks();
  __resetEventBufferForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ─── 会话历史（压缩阈值用例的数据源——compact-auto.test.ts 同款） ──────────

/** CJK 大消息：20000 字 ÷1.6 ≈ 12500 token > KEEP(8000)——保证 head 非空 */
const BIG = '史'.repeat(20_000);

function seedBigHistory(): void {
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
      VALUES ('ws-1', 'WS', '', '/tmp', 0, '@owner:s', 'x')`,
    )
    .run();
  getDb()
    .prepare(
      `INSERT INTO sessions (id, workspace_id, title, kind, created_at, updated_at)
      VALUES (?, 'ws-1', 't', 'chat', 1000, 1000)`,
    )
    .run(ROOM);
  const T0 = Date.now();
  getDb()
    .prepare(
      `INSERT INTO session_compactions (session_id, summary, covered_until, updated_at)
      VALUES (?, '旧摘要正文-PRIOR', ?, ?)`,
    )
    .run(ROOM, T0 + 100, T0 + 100);
  __routeChunkToBufferForTest({
    type: 'start',
    streamSessionId: 's-big-1',
    sessionId: ROOM,
    senderAgentId: 'agent-history',
  });
  __flushEventBufferForTest();
  getDb().prepare('UPDATE messages SET created_at = ? WHERE stream_session_id = ?').run(T0 + 200, 's-big-1');
  __routeChunkToBufferForTest({ type: 'text', streamSessionId: 's-big-1', delta: BIG });
  __flushEventBufferForTest();
  __routeChunkToBufferForTest({ type: 'end', streamSessionId: 's-big-1', finishReason: 'stop' });
  __flushEventBufferForTest();
}

// ══════════════════════════════════════════════════════════════════════════════

describe('runtime 合并：带 model 的回合用临时模型（spec §6.1 / §6.2）', () => {
  it('createLLMProvider 收到临时模型的 model / baseUrl / provider / 密钥，思维配置、输出上限、流空闲超时随模型', async () => {
    mockProvider([{ type: 'text', content: 'ok' }, { type: 'done', finishReason: 'stop' }]);

    await runTaskChatLoop(
      overTheWire(makeTaskConfig({ body: '用临时模型回答', model: TEMP_MODEL })),
      makeConfig(),
      makeContext(),
    );

    const { model, apiKey, opts } = llmCall(0);
    expect(model).toEqual({ model: 'm-temp', baseUrl: 'https://prov-b.test/v1', provider: 'anthropic' });
    expect(apiKey).toBe('key-b');
    // runChatLoop 从本轮 config 派生的第三参：思维配置 / max_tokens（outputTokens）/ 流空闲超时
    //（合法的 0 = 不限制，照传）；maxTokensParam 只在 max_completion_tokens 时出现
    expect(opts).toEqual({ thinking: TEMP_MODEL.thinking, maxTokens: 8192, streamIdleTimeoutMs: 0 });
    expect(vi.mocked(createLLMProvider)).toHaveBeenCalledTimes(1);
    // 回合照常走完
    const end = streamChunks().find((c) => c.type === 'end');
    expect(end).toMatchObject({ type: 'end', streamSessionId: 'task-session-001', finishReason: 'stop' });
  });

  it('常驻进程互不串扰：同一份 AGENT_CONFIG 下，带 model 的回合用临时模型，不带的回合用 AGENT_CONFIG 的模型', async () => {
    mockProvider([{ type: 'text', content: 'ok' }, { type: 'done', finishReason: 'stop' }]);
    const config = makeConfig({
      modelBaseUrl: 'https://prov-a.test/v1',
      modelPlatform: 'openai',
      streamIdleTimeoutMs: 30_000,
      contextWindow: 100_000,
    });

    // ① 会话甲：带临时模型
    await runTaskChatLoop(overTheWire(makeTaskConfig({ streamSessionId: 'ss-a', model: TEMP_MODEL })), config, makeContext());
    // ② 会话乙：不带 model（旧载荷）
    await runTaskChatLoop(makeTaskConfig({ streamSessionId: 'ss-b' }), config, makeContext());

    expect(llmCall(0)).toMatchObject({
      model: { model: 'm-temp', baseUrl: 'https://prov-b.test/v1', provider: 'anthropic' },
      apiKey: 'key-b',
    });
    // ② 用的是 AGENT_CONFIG 的模型与其供应商的那一份配置（超时未被 ① 的 0 污染；无思维配置、
    // 输出上限未知 → 第三参里没有这两个键）
    expect(llmCall(1)).toMatchObject({
      model: { model: 'test-model', baseUrl: 'https://prov-a.test/v1', provider: 'openai' },
      apiKey: 'test-key',
    });
    expect(llmCall(1).opts).toEqual({ streamIdleTimeoutMs: 30_000 });
  });

  it('vision 位随临时模型并入：AGENT_CONFIG 非视觉、临时模型可视觉 → 图片照常附上', async () => {
    const cap = captureProvider();
    const img = (relPath: string, base64: string): ExpandedImageItem => ({
      path: relPath,
      mime: 'image/png',
      base64,
      w: 100,
      h: 80,
    });

    await runTaskChatLoop(
      overTheWire(
        makeTaskConfig({
          streamSessionId: 'ss-vision-temp',
          context: { skills: [], files: [], images: [img('a.png', 'QVFB')], droppedImages: [] },
          model: TEMP_MODEL,
        }),
      ),
      makeConfig({ vision: false }),
      makeContext(),
    );

    const user = cap.messages().find((m) => m.role === 'user');
    expect(user?.images).toHaveLength(1);
    expect(user?.content).not.toContain('图片已省略');
  });

  it('task-config 的 vision 专字段在场时优先于 model.vision（每消息现解析压过按轮下发的快照）', async () => {
    const cap = captureProvider();
    const img = (relPath: string, base64: string): ExpandedImageItem => ({
      path: relPath,
      mime: 'image/png',
      base64,
      w: 100,
      h: 80,
    });

    await runTaskChatLoop(
      overTheWire(
        makeTaskConfig({
          streamSessionId: 'ss-vision-field',
          vision: false,
          context: { skills: [], files: [], images: [img('a.png', 'QVFB')], droppedImages: [] },
          model: { ...TEMP_MODEL, vision: true },
        }),
      ),
      makeConfig({ vision: true }),
      makeContext(),
    );

    const user = cap.messages().find((m) => m.role === 'user');
    expect(user && 'images' in user).toBe(false);
    expect(user?.content).toContain('[图片已省略：当前模型不支持视觉]');
  });
});

// ══════════════════════════════════════════════════════════════════════════════

describe('坏形状整块忽略（D20：监听不得因 model 字段抛错）', () => {
  it('缺字段 / 类型错 / null → 回落 AGENT_CONFIG 的模型、stderr 一行告警（不含密钥）、回合正常结束、进程不退出', async () => {
    const stderrLines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });
    const listener = createTaskMessageListener(makeConfig(), makeContext());
    const badShapes: Array<[string, unknown]> = [
      ['缺 llmApiKey', withoutKey(TEMP_MODEL, 'llmApiKey')],
      ['modelPlatform 为 foo', { ...TEMP_MODEL, modelPlatform: 'foo' }],
      ['contextWindow 为字符串', { ...TEMP_MODEL, contextWindow: '200000' }],
      ['缺 streamIdleTimeoutMs', withoutKey(TEMP_MODEL, 'streamIdleTimeoutMs')],
      ['thinking 坏形状', { ...TEMP_MODEL, thinking: { mode: 'auto' } }],
      ['null', null],
      ['字符串', 'm-temp'],
    ];

    for (const [label, model] of badShapes) {
      vi.mocked(createLLMProvider).mockReset();
      mockProvider([{ type: 'text', content: 'ok' }, { type: 'done', finishReason: 'stop' }]);
      sentChunks.length = 0;
      stderrLines.length = 0;

      await listener(
        JSON.parse(
          JSON.stringify({ type: 'task-config', taskId: null, executionSessionId: ROOM, body: 'hi', streamSessionId: 'ss-bad', model }),
        ),
      );

      // 不抛、不退出——同一常驻进程里其它会话的在跑回合不受影响
      expect(exitSpy, label).not.toHaveBeenCalled();
      // 回落 AGENT_CONFIG 的模型与密钥
      expect(llmCall(0).model, label).toEqual({ model: 'test-model', baseUrl: undefined });
      expect(llmCall(0).apiKey, label).toBe('test-key');
      // 回合照常结束
      expect(streamChunks().at(-1), label).toMatchObject({ type: 'end', streamSessionId: 'ss-bad', finishReason: 'stop' });
      // 整块忽略、不做部分采用：告警恰一行；密钥不进 stderr
      const warnings = stderrLines.filter((l) => l.includes('task-config') && l.includes('model'));
      expect(warnings, label).toHaveLength(1);
      expect(stderrLines.join(''), label).not.toContain('key-b');
    }
  });

  it('不带 model 的旧载荷零变化：无告警，用 AGENT_CONFIG 的模型', async () => {
    const stderrLines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });
    mockProvider([{ type: 'text', content: 'ok' }, { type: 'done', finishReason: 'stop' }]);
    const listener = createTaskMessageListener(makeConfig(), makeContext());

    await listener(overTheWire(makeTaskConfig({ streamSessionId: 'ss-legacy' })));

    expect(llmCall(0).model).toEqual({ model: 'test-model', baseUrl: undefined });
    expect(stderrLines.filter((l) => l.includes('model 块'))).toHaveLength(0);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(streamChunks().at(-1)).toMatchObject({ type: 'end', finishReason: 'stop' });
  });

  it('坏块之后的回合不受影响：同一监听器接着跑一个带合法 model 的回合，用的是临时模型', async () => {
    mockProvider([{ type: 'text', content: 'ok' }, { type: 'done', finishReason: 'stop' }]);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const listener = createTaskMessageListener(makeConfig(), makeContext());

    // 块只有一个键的坏载荷——不经类型化夹具（TaskConfig.model 的类型是十个字段齐全的形状）
    await listener(
      JSON.parse(
        JSON.stringify({
          type: 'task-config',
          taskId: null,
          executionSessionId: ROOM,
          body: 'hi',
          streamSessionId: 'ss-bad',
          model: { modelName: 'm-temp' },
        }),
      ),
    );
    await listener(overTheWire(makeTaskConfig({ streamSessionId: 'ss-good', model: TEMP_MODEL })));

    expect(llmCall(0).model).toEqual({ model: 'test-model', baseUrl: undefined });
    expect(llmCall(1).model).toEqual({ model: 'm-temp', baseUrl: 'https://prov-b.test/v1', provider: 'anthropic' });
    expect(exitSpy).not.toHaveBeenCalled();
  });
});

// ══════════════════════════════════════════════════════════════════════════════

describe('自动压缩阈值用临时模型窗口（spec §6.1：阈值读该轮 config.contextWindow）', () => {
  beforeEach(() => {
    seedBigHistory();
    mockProvider([{ type: 'text', content: '继续处理。' }, { type: 'done', finishReason: 'stop' }]);
  });

  it('AGENT_CONFIG 窗口未知（0）、临时模型窗口 1000 → 照常触发压缩（不被 AGENT_CONFIG 的未知窗口带成跳过）', async () => {
    await runTaskChatLoop(
      overTheWire(makeTaskConfig({ body: '请继续处理任务', model: { ...TEMP_MODEL, contextWindow: 1000, outputTokens: 0 } })),
      makeConfig({ contextWindow: 0 }),
      makeContext(),
    );

    expect(requestCompactionMock).toHaveBeenCalledTimes(1);
  });

  it('对照：同一份历史、不带 model（AGENT_CONFIG 窗口未知）→ 不触发（fail-safe）', async () => {
    await runTaskChatLoop(makeTaskConfig({ body: '请继续处理任务' }), makeConfig({ contextWindow: 0 }), makeContext());

    expect(requestCompactionMock).not.toHaveBeenCalled();
  });

  it('反向：AGENT_CONFIG 窗口 1000、临时模型窗口未知（0）→ 不触发（阈值读的是临时模型的窗口）', async () => {
    await runTaskChatLoop(
      overTheWire(makeTaskConfig({ body: '请继续处理任务', model: { ...TEMP_MODEL, contextWindow: 0 } })),
      makeConfig({ contextWindow: 1000 }),
      makeContext(),
    );

    expect(requestCompactionMock).not.toHaveBeenCalled();
  });
});
