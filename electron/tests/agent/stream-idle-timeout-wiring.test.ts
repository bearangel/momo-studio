// electron/tests/agent/stream-idle-timeout-wiring.test.ts
//
// 供应商流空闲超时跨进程透传接线锁（spec 2026-12-14 §5.1 / §2 A6 / Review Focus #2）：
//   model_providers.stream_idle_timeout_sec
//     → buildSpawnOpts（resolveStreamIdleTimeoutMsOverride，主进程单点解析）
//     → AGENT_CONFIG JSON 序列化 → parseConfig（子进程反序列化边界校验）
//     → runTaskChatLoop → runChatLoop → createLLMProvider 第三参 opts.streamIdleTimeoutMs。
//
// 保真度（momo-test-rules）：
//   - DB 走真实迁移链（隔离到临时 AP_USER_DATA_DIR，永不触碰 ~/.momo-studio/state.db）；
//   - 钥匙串走 setKeychainImpl 内存实现（永不触碰真实系统钥匙串）；
//   - 仅 mock createLLMProvider 与 MemoryProvider 外部边界，覆盖 custom 与 builtin 两类定义。

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// 静音 logger 避免 96 条迁移日志刷屏
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// 必须在 import runtime-entry 之前 mock llm-provider（保留其余导出如 toWireToolName）
vi.mock('../../src/main/agent/llm-provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/llm-provider')>();
  return {
    ...actual,
    createLLMProvider: vi.fn(),
  };
});

import {
  createLLMProvider,
  type StreamDelta,
} from '../../src/main/agent/llm-provider';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  setKeychainImpl,
  __resetKeychainImplForTest,
  type KeychainImpl,
} from '../../src/main/storage/keychain';
import { createProvider } from '../../src/main/agent/provider-crud';
import { buildSpawnOpts } from '../../src/main/agent/spawn-helpers';
import {
  parseConfig,
  type RuntimeConfig,
  type TaskConfig,
} from '../../src/main/agent/runtime-config';
import {
  runTaskChatLoop,
  type RuntimeContext,
} from '../../src/main/agent/runtime-entry';
import { buildToolRegistry } from '../../src/main/agent/tools';
import type { AgentDefinition } from '../../src/main/agent/types';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';

// === 测试夹具 ===

/** 最小合法 AGENT_CONFIG 原始载荷（用于 parseConfig 边界测试） */
function makeRawPayload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentAssignmentId: 'inst-1',
    agentUserId: 'agent-test-001',
    systemPrompt: '你是测试助手',
    modelName: 'test-model',
    llmApiKey: 'sk-test',
    workspaceDir: '/tmp/ws',
    workspaceId: 'ws-1',
    ...extra,
  };
}

function makeMemKeychain(): KeychainImpl {
  const secrets = new Map<string, string>();
  return {
    setSecret: async (key, value) => {
      secrets.set(key, value);
    },
    getSecret: async (key) => secrets.get(key) ?? null,
    deleteSecret: async (key) => {
      secrets.delete(key);
    },
  };
}

function seedWorkspace(wsId: string): void {
  getDb()
    .prepare(
      `INSERT INTO workspaces
         (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
       VALUES (?, 'WS', '', '/tmp', 0, '@owner:s', '📁')`,
    )
    .run(wsId);
}

function seedAgentDef(
  defId: string,
  slug: string,
  source: 'custom' | 'builtin',
  providerId: string,
  modelName: string,
): AgentDefinition {
  getDb()
    .prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt,
          default_tools, default_mcps, default_skills,
          source, description, icon_emoji,
          model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1', 'declarative', '你是测试助手', '[]', '[]', '[]',
          ?, 'desc', '🤖', ?, ?, 1)`,
    )
    .run(defId, `Agent-${slug}`, slug, source, providerId, modelName);

  return {
    id: defId,
    name: `Agent-${slug}`,
    slug,
    version: '1',
    runtime: 'declarative',
    systemPrompt: '你是测试助手',
    defaultTools: [],
    defaultMcps: [],
    defaultSkills: [],
    source,
    description: 'desc',
    iconEmoji: '🤖',
    workspaceId: null,
    modelProviderId: providerId,
    modelName,
  };
}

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

function mockLlmOneTurn(text = 'ok'): void {
  vi.mocked(createLLMProvider).mockReturnValue({
    chat: vi.fn(),
    chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
      yield { type: 'text', content: text };
      yield { type: 'done', finishReason: 'stop' };
    }),
  });
}

function makeRuntimeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-bot',
    agentUserId: '@bot:localhost',
    systemPrompt: 'You are a test bot.',
    modelName: 'my-unknown-model',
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

function makeRuntimeContext(): RuntimeContext {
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
  };
}

function makeTaskConfig(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
    type: 'task-config',
    taskId: null,
    executionSessionId: '!room:localhost',
    body: 'hi',
    streamSessionId: 'stream-timeout-wiring-001',
    ...overrides,
  };
}

// === 1. parseConfig 边界测试 ===

describe('parseConfig：AGENT_CONFIG 线协议解析 streamIdleTimeoutMs', () => {
  it('旧载荷缺省 streamIdleTimeoutMs 时归一为 undefined', () => {
    const cfg = parseConfig(makeRawPayload());
    expect(cfg.streamIdleTimeoutMs).toBeUndefined();
  });

  it('合法值 0（不限制）原样透传为 0', () => {
    const cfg = parseConfig(makeRawPayload({ streamIdleTimeoutMs: 0 }));
    expect(cfg.streamIdleTimeoutMs).toBe(0);
  });

  it('合法正数 900_000 原样透传为 900_000', () => {
    const cfg = parseConfig(makeRawPayload({ streamIdleTimeoutMs: 900_000 }));
    expect(cfg.streamIdleTimeoutMs).toBe(900_000);
  });

  it.each([
    ['负数 -1', -1],
    ['NaN', Number.NaN],
    ['字符串 "600"', '600'],
    ['正无穷 Infinity', Number.POSITIVE_INFINITY],
    ['负无穷 -Infinity', Number.NEGATIVE_INFINITY],
    ['null', null],
  ])('脏值 %s 一律归一为 undefined', (_label, badValue) => {
    const cfg = parseConfig(makeRawPayload({ streamIdleTimeoutMs: badValue }));
    expect(cfg.streamIdleTimeoutMs).toBeUndefined();
  });
});

// === 2. buildSpawnOpts（真实 DB + 假钥匙串，覆盖 custom 与 builtin 定义） ===

describe('buildSpawnOpts：供应商 streamIdleTimeoutSec 透传至 AgentRuntimeOpts', () => {
  let tmpRoot = '';
  let prevUserDataDir: string | undefined;

  beforeEach(() => {
    prevUserDataDir = process.env.AP_USER_DATA_DIR;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-timeout-wiring-'));
    process.env.AP_USER_DATA_DIR = tmpRoot;
    setKeychainImpl(makeMemKeychain());
    runMigrations();
    seedWorkspace('ws-1');
  });

  afterEach(() => {
    closeDb();
    __resetKeychainImplForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (prevUserDataDir !== undefined) {
      process.env.AP_USER_DATA_DIR = prevUserDataDir;
    } else {
      delete process.env.AP_USER_DATA_DIR;
    }
  });

  it('供应商 streamIdleTimeoutSec = null（默认）→ opts.streamIdleTimeoutMs 为 undefined 且不附多余键', async () => {
    const provider = await createProvider({
      name: '默认超时供应商',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-default',
      platform: 'openai',
      streamIdleTimeoutSec: null,
    });
    const customDef = seedAgentDef('def-custom-null', 'custom-null', 'custom', provider.id, 'my-unknown-model');
    const builtinDef = seedAgentDef('def-builtin-null', 'builtin-null', 'builtin', provider.id, 'my-unknown-model');

    for (const def of [customDef, builtinDef]) {
      const opts = await buildSpawnOpts({
        instanceId: `inst-${def.slug}`,
        agentUserId: `agent-${def.slug}`,
        workspaceId: 'ws-1',
        workspaceDir: tmpRoot,
        def,
        llmApiKey: 'sk-default',
      });
      expect(opts.streamIdleTimeoutMs).toBeUndefined();
      expect('streamIdleTimeoutMs' in opts).toBe(false);

      const parsed = parseConfig(JSON.parse(JSON.stringify(opts)));
      expect(parsed.streamIdleTimeoutMs).toBeUndefined();
    }
  });

  it('供应商 streamIdleTimeoutSec = 1800（custom 与 builtin 定义）→ opts.streamIdleTimeoutMs === 1_800_000', async () => {
    const provider = await createProvider({
      name: '慢模型供应商',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-slow',
      platform: 'openai',
      streamIdleTimeoutSec: 1800,
    });
    const customDef = seedAgentDef('def-custom-1800', 'custom-1800', 'custom', provider.id, 'my-unknown-model');
    const builtinDef = seedAgentDef('def-builtin-1800', 'builtin-1800', 'builtin', provider.id, 'my-unknown-model');

    for (const def of [customDef, builtinDef]) {
      const opts = await buildSpawnOpts({
        instanceId: `inst-${def.slug}`,
        agentUserId: `agent-${def.slug}`,
        workspaceId: 'ws-1',
        workspaceDir: tmpRoot,
        def,
        llmApiKey: 'sk-slow',
      });
      expect(opts.streamIdleTimeoutMs).toBe(1_800_000);

      // 模拟 AGENT_CONFIG 环境变量 JSON 序列化与子进程 parseConfig
      const parsed = parseConfig(JSON.parse(JSON.stringify(opts)));
      expect(parsed.streamIdleTimeoutMs).toBe(1_800_000);
    }
  });

  it('供应商 streamIdleTimeoutSec = 0（不限制，custom 与 builtin 定义）→ opts.streamIdleTimeoutMs === 0', async () => {
    const provider = await createProvider({
      name: '不限时供应商',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-zero',
      platform: 'anthropic',
      streamIdleTimeoutSec: 0,
    });
    const customDef = seedAgentDef('def-custom-zero', 'custom-zero', 'custom', provider.id, 'my-unknown-model');
    const builtinDef = seedAgentDef('def-builtin-zero', 'builtin-zero', 'builtin', provider.id, 'my-unknown-model');

    for (const def of [customDef, builtinDef]) {
      const opts = await buildSpawnOpts({
        instanceId: `inst-${def.slug}`,
        agentUserId: `agent-${def.slug}`,
        workspaceId: 'ws-1',
        workspaceDir: tmpRoot,
        def,
        llmApiKey: 'sk-zero',
      });
      expect(opts.streamIdleTimeoutMs).toBe(0);

      const parsed = parseConfig(JSON.parse(JSON.stringify(opts)));
      expect(parsed.streamIdleTimeoutMs).toBe(0);
    }
  });

  it('存量库手工写入越界脏值 5 → opts.streamIdleTimeoutMs 为 undefined（安全回落 600s）', async () => {
    const provider = await createProvider({
      name: '脏值供应商',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-dirty',
      platform: 'openai',
    });
    // 绕过写入校验，模拟存量库越界脏值
    getDb()
      .prepare('UPDATE model_providers SET stream_idle_timeout_sec = 5 WHERE id = ?')
      .run(provider.id);

    const def = seedAgentDef('def-dirty', 'dirty', 'custom', provider.id, 'my-unknown-model');
    const opts = await buildSpawnOpts({
      instanceId: 'inst-dirty',
      agentUserId: 'agent-dirty',
      workspaceId: 'ws-1',
      workspaceDir: tmpRoot,
      def,
      llmApiKey: 'sk-dirty',
    });

    expect(opts.streamIdleTimeoutMs).toBeUndefined();
    expect('streamIdleTimeoutMs' in opts).toBe(false);
  });
});

// === 3. runTaskChatLoop → runChatLoop → createLLMProvider 接线测试 ===

describe('runTaskChatLoop → createLLMProvider：streamIdleTimeoutMs 透传与 A6 契约锁', () => {
  let tmpRoot = '';
  let prevUserDataDir: string | undefined;
  let exitSpy: MockInstance<typeof process.exit>;
  const originalSend = process.send;

  beforeEach(() => {
    prevUserDataDir = process.env.AP_USER_DATA_DIR;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-timeout-loop-'));
    process.env.AP_USER_DATA_DIR = tmpRoot;
    setKeychainImpl(makeMemKeychain());
    runMigrations();
    seedWorkspace('ws-1');

    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);

    process.send = ((
      _msg: unknown,
      callback?: (err: Error | null) => void,
    ): boolean => {
      if (callback) callback(null);
      return true;
    }) as NonNullable<typeof process.send>;

    exitSpy = vi.spyOn(process, 'exit').mockImplementation((): never => undefined as never);
  });

  afterEach(() => {
    process.send = originalSend;
    exitSpy.mockRestore();
    __resetMemoryProviderForTest();
    closeDb();
    __resetKeychainImplForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (prevUserDataDir !== undefined) {
      process.env.AP_USER_DATA_DIR = prevUserDataDir;
    } else {
      delete process.env.AP_USER_DATA_DIR;
    }
  });

  it('config.streamIdleTimeoutMs === 1_800_000 → createLLMProvider 第三参含 { streamIdleTimeoutMs: 1_800_000 }', async () => {
    mockLlmOneTurn();

    await runTaskChatLoop(
      makeTaskConfig(),
      makeRuntimeConfig({ streamIdleTimeoutMs: 1_800_000 }),
      makeRuntimeContext(),
    );

    expect(createLLMProvider).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'my-unknown-model' }),
      'test-key',
      { streamIdleTimeoutMs: 1_800_000 },
    );
  });

  it('config.streamIdleTimeoutMs === 0 → createLLMProvider 第三参含 { streamIdleTimeoutMs: 0 }', async () => {
    mockLlmOneTurn();

    await runTaskChatLoop(
      makeTaskConfig(),
      makeRuntimeConfig({ streamIdleTimeoutMs: 0 }),
      makeRuntimeContext(),
    );

    expect(createLLMProvider).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'my-unknown-model' }),
      'test-key',
      { streamIdleTimeoutMs: 0 },
    );
  });

  it('config.streamIdleTimeoutMs === undefined（且无 thinking/outputTokens）→ 第三参仍为 undefined（A6 旧 wire 契约锁）', async () => {
    mockLlmOneTurn();

    await runTaskChatLoop(
      makeTaskConfig(),
      makeRuntimeConfig({ streamIdleTimeoutMs: undefined }),
      makeRuntimeContext(),
    );

    expect(createLLMProvider).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'my-unknown-model' }),
      'test-key',
      undefined,
    );
  });

  it('config.streamIdleTimeoutMs 与 outputTokens 共存时第三参完整合并两者', async () => {
    mockLlmOneTurn();

    await runTaskChatLoop(
      makeTaskConfig(),
      makeRuntimeConfig({ outputTokens: 8192, streamIdleTimeoutMs: 900_000 }),
      makeRuntimeContext(),
    );

    expect(createLLMProvider).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'my-unknown-model' }),
      'test-key',
      { maxTokens: 8192, streamIdleTimeoutMs: 900_000 },
    );
  });

  it('全链路闭环：buildSpawnOpts → AGENT_CONFIG JSON → parseConfig → runTaskChatLoop → createLLMProvider', async () => {
    const provider = await createProvider({
      name: '闭环验证供应商',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-e2e',
      platform: 'openai',
      streamIdleTimeoutSec: 1800,
    });
    const def = seedAgentDef('def-e2e', 'e2e', 'builtin', provider.id, 'my-unknown-model');
    const opts = await buildSpawnOpts({
      instanceId: 'inst-e2e',
      agentUserId: 'agent-e2e',
      workspaceId: 'ws-1',
      workspaceDir: tmpRoot,
      def,
      llmApiKey: 'sk-e2e',
    });
    const runtimeConfig = parseConfig(JSON.parse(JSON.stringify(opts)));

    mockLlmOneTurn();
    await runTaskChatLoop(makeTaskConfig(), runtimeConfig, makeRuntimeContext());

    expect(createLLMProvider).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'openai', model: 'my-unknown-model' }),
      'sk-e2e',
      expect.objectContaining({ streamIdleTimeoutMs: 1_800_000 }),
    );
  });
});
