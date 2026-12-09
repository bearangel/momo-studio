// electron/tests/agent/mcp-turn-start-refresh.test.ts
//
// 2026-12-09 mcp-session-recovery · 乙（设计 R9 / R10 / R12 / R17、§6.2）：
// 常驻 runtime 在回合起点补做启动时失败的 MCP 工具发现——恢复出来的工具按与
// 启动发现**同源**的规则并入白名单（unionDynamicToolNames）与模型可见面
// （filterVisibleToolDefs），且必须早于 runTaskChatLoop 的 taskConfig / runCtx
// 浅拷贝（否则本回合用不上）。
//   B5 合并：白名单并入 / deniedTools 通配仍过滤 / ctx.tools 追加 / 换新数组
//   B6a 零开销：没有到期的重试时零 IPC、同步返回
//   B6b 单飞：并发回合起点共用一次重试与一次合并，工具只追加一次
//   B6c R17 单飞全景：A 等待重试被中止收尾、B 共用同一次重试拿到工具，全链只有
//      两条 mcp:listTools（整分支评审补锁）
//   B7 接线锁：真实 runTaskChatLoop——首次模型请求的 tools 含恢复工具、
//      工具调用不被白名单拒绝；同一个 config / ctx 连跑两个回合都成立；
//      停止闩每回合装上、回合结束（含等待被中止）即摘除
//   B8 停止闩：重试等待期间注入本流的 abort → 等待立即结束、回合以「已中断」
//      收尾、runChatLoop 首次模型请求拿到的信号已中止；刷新本身不被取消（R17）
//   B9 R15：登记了发现失败的服务器被白名单拒绝时，执行期文案改为说明真实原因；
//      deniedTools 命中仍报「被禁止使用」；未登记的服务器文案不变；
//      线协议名同样说明真实原因（B9d / B9e，真机验收 D2——工具不在本回合
//      工具表时模型用的是消毒后的线协议名，编解码器无从回映；编解码器本体
//      的消毒出站 / 透传两步由 llm-provider.test.ts 的 W2 锁）；
//      真机的连字符形状与归属精度由 B9f / B9g / B9h 锁
//
// fixture 保真度（momo-test-rules）：真实的 discoverMcpTools /
// retryFailedMcpDiscovery / refreshFailedMcpDiscovery / runTaskChatLoop；
// mock 只落进程边界（process.send 记录桩 + child-ipc-sim 应答）、electron、
// LLM provider 与 MemoryProvider（照抄 cycle-turn-start.test.ts 的接线锁一组）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）。
// partial mock（importActual 拼装）：只把 createLLMProvider 换成桩——runtime-entry
// 的 R15 拒绝分支还引真实的 toWireToolName（消毒规则单源，真机验收 D2），B9d / B9e
// 要锁的就是这条真实链路。
vi.mock('../../src/main/agent/llm-provider', async () => {
  const actual =
    await vi.importActual<typeof import('../../src/main/agent/llm-provider')>(
      '../../src/main/agent/llm-provider',
    );
  return { ...actual, createLLMProvider: vi.fn() };
});

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import {
  runTaskChatLoop,
  doExecuteTool,
  refreshFailedMcpDiscovery,
  __resetMcpRefreshForTest,
  type RuntimeContext,
} from '../../src/main/agent/runtime-entry';
import {
  discoverMcpTools,
  mcpDiscoveryFailureOf,
  __resetMcpDiscoveryStateForTest,
} from '../../src/main/agent/mcp-bridge';
import { createLLMProvider } from '../../src/main/agent/llm-provider';
import type { StreamDelta, LLMToolCall } from '../../src/main/agent/llm-provider';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import type { McpToolInfo } from '../../src/main/mcp/types';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import { emitChildIpcMessage } from './child-ipc-sim';

// === 进程边界记录桩 ===

/** 子进程 → 主进程的 IPC 消息（只关心 type / id / mcpName） */
interface IpcMessage {
  type?: string;
  id?: string;
  mcpName?: string;
  [key: string]: unknown;
}

/** process.send 记录：每个用例重新赋值（不就地清空，便于持有快照） */
let sentMessages: IpcMessage[] = [];

interface ChildIpcStubOptions {
  /** mcp:listTools 的应答；返回 error 或 tools 二者其一 */
  listTools: (msg: IpcMessage) => { error: string } | { tools: McpToolInfo[] };
  /** mcp:callTool 的应答（缺省不应答） */
  callTool?: (msg: IpcMessage) => { result: string; isError: boolean };
}

/**
 * 安装 process.send 记录桩：记录每条下行消息，并对 MCP 两个通道经
 * emitChildIpcMessage 同步应答（生产由主进程应答，这里是进程边界 mock）。
 */
function installChildIpcStub(opts: ChildIpcStubOptions): void {
  sentMessages = [];
  const stub = (msg: IpcMessage): boolean => {
    sentMessages.push(msg);
    if (msg.type === 'mcp:listTools') {
      emitChildIpcMessage({ id: msg.id, ...opts.listTools(msg) });
    } else if (msg.type === 'mcp:callTool' && opts.callTool) {
      emitChildIpcMessage({ id: msg.id, ...opts.callTool(msg) });
    }
    return true;
  };
  process.send = stub as unknown as NonNullable<typeof process.send>;
}

/** 本用例里发出的 mcp:listTools 请求 */
function listToolsRequests(): IpcMessage[] {
  return sentMessages.filter((m) => m.type === 'mcp:listTools');
}

/** 模拟的 MCP server 工具面（工具名在 LLM 面是 mcp:ms:query） */
const MS_TOOLS: McpToolInfo[] = [
  { name: 'query', description: '查询', inputSchema: { type: 'object', properties: {} } },
];

const originalSend = process.send;
const originalRuntimeChild = process.env.MOMO_RUNTIME_CHILD;

// === 共享夹具（cycle-turn-start.test.ts 同款） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-mcp-turn-start-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** beforeEach seed 的会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessChatId = '';

/** seed agent 定义 + workspace 成员行（session_members 的外键目标） */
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

let restoreStderr: (() => void) | undefined;

beforeEach(() => {
  // 真实实现会写 stderr 的「发现失败（已跳过）」行——测试输出保持干净
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  restoreStderr = () => stderrSpy.mockRestore();

  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  seedAgentInstance('inst-pm');
  const sess = insertSession({ workspaceId: 'ws', title: 'mcp-turn-start' });
  addSessionMember(sess.id, 'inst-pm', true);
  sessChatId = sess.id;

  __resetMcpDiscoveryStateForTest();
  __resetMcpRefreshForTest();
});

afterEach(() => {
  __resetMcpDiscoveryStateForTest();
  __resetMcpRefreshForTest();
  __resetMemoryProviderForTest();
  vi.useRealTimers();
  process.send = originalSend;
  if (originalRuntimeChild === undefined) delete process.env.MOMO_RUNTIME_CHILD;
  else process.env.MOMO_RUNTIME_CHILD = originalRuntimeChild;
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  restoreStderr?.();
});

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

// ══════════════════════════════════════════════════════════════════════════
// B5 / B6：refreshFailedMcpDiscovery（合并、零开销、单飞）
// ══════════════════════════════════════════════════════════════════════════

describe('refreshFailedMcpDiscovery（回合起点补发现）', () => {
  it('B5 合并：白名单并入、ctx.tools 追加、两者都换新数组（旧引用内容不变）', async () => {
    let listToolsCalls = 0;
    installChildIpcStub({
      listTools: () => {
        listToolsCalls += 1;
        // 第一次（启动发现）失败；第二次（回合起点重试）成功
        return listToolsCalls === 1 ? { error: '连接被拒绝' } : { tools: MS_TOOLS };
      },
    });

    const config = makeRunConfig({ mcpNames: ['ms'], allowedTools: ['read_file'] });
    const ctx = makeRunContext();
    expect(await discoverMcpTools(config)).toEqual([]);
    expect(mcpDiscoveryFailureOf('ms')).toBe('连接被拒绝');

    // 调用前留的旧引用（并发回合手里的数组）——合并必须换新数组
    const oldAllowedTools = config.allowedTools;
    const oldCtxTools = ctx.tools;

    await refreshFailedMcpDiscovery(config, ctx);

    expect(config.allowedTools).toEqual(['read_file', 'mcp:ms:query']);
    expect(config.allowedTools).not.toBe(oldAllowedTools);
    expect(oldAllowedTools).toEqual(['read_file']);

    expect(ctx.tools.map((t) => t.name)).toContain('mcp:ms:query');
    expect(ctx.tools).not.toBe(oldCtxTools);
    expect(oldCtxTools).toEqual([]);

    // 恢复成功删登记（下一回合零开销）
    expect(mcpDiscoveryFailureOf('ms')).toBeNull();
  });

  it('B5 deniedTools 通配：白名单并入，但可见面仍被过滤掉（不进 ctx.tools）', async () => {
    let listToolsCalls = 0;
    installChildIpcStub({
      listTools: () => {
        listToolsCalls += 1;
        return listToolsCalls === 1 ? { error: '连接被拒绝' } : { tools: MS_TOOLS };
      },
    });

    const config = makeRunConfig({
      mcpNames: ['ms'],
      allowedTools: ['read_file'],
      deniedTools: ['mcp:ms:*'],
    });
    const ctx = makeRunContext();
    await discoverMcpTools(config);
    const oldCtxTools = ctx.tools;

    await refreshFailedMcpDiscovery(config, ctx);

    // 白名单并入与 denied 无关（unionDynamicToolNames 不看 denied）
    expect(config.allowedTools).toEqual(['read_file', 'mcp:ms:query']);
    // 可见面按 denied 过滤——工具不进模型可见面
    expect(ctx.tools.map((t) => t.name)).not.toContain('mcp:ms:query');
    expect(oldCtxTools).toEqual([]);
  });

  it('B6a 零开销：没有登记失败时零 IPC、同步返回', async () => {
    installChildIpcStub({ listTools: () => ({ tools: MS_TOOLS }) });
    const config = makeRunConfig({ mcpNames: ['ms'], allowedTools: ['read_file'] });
    const ctx = makeRunContext();

    await refreshFailedMcpDiscovery(config, ctx);

    expect(listToolsRequests()).toHaveLength(0);
    expect(config.allowedTools).toEqual(['read_file']);
    expect(ctx.tools).toEqual([]);
  });

  it('B6b 单飞：并发两次只发一条 mcp:listTools，工具只追加一次', async () => {
    let listToolsCalls = 0;
    installChildIpcStub({
      listTools: () => {
        listToolsCalls += 1;
        return listToolsCalls === 1 ? { error: '连接被拒绝' } : { tools: MS_TOOLS };
      },
    });

    const config = makeRunConfig({ mcpNames: ['ms'], allowedTools: ['read_file'] });
    const ctx = makeRunContext();
    await discoverMcpTools(config); // 启动失败登记
    // 之后只数回合起点的重试请求
    sentMessages = [];

    const first = refreshFailedMcpDiscovery(config, ctx);
    const second = refreshFailedMcpDiscovery(config, ctx);
    await Promise.all([first, second]);

    expect(listToolsRequests()).toHaveLength(1);
    expect(ctx.tools.filter((t) => t.name === 'mcp:ms:query')).toHaveLength(1);
    expect(config.allowedTools.filter((n) => n === 'mcp:ms:query')).toHaveLength(1);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// B9：R15——发现失败的工具被调用时说明原因（不改变白名单判定逻辑）
// ══════════════════════════════════════════════════════════════════════════

describe('doExecuteTool 白名单拒绝文案（R15）', () => {
  const toolCall = (name: string): LLMToolCall => ({ id: `call-${name}`, name, arguments: {} });

  /** 经真实 discoverMcpTools 登记 ms 的发现失败（错误应答走 child-ipc-sim） */
  async function registerMsDiscoveryFailure(): Promise<void> {
    installChildIpcStub({ listTools: () => ({ error: '连不上' }) });
    expect(await discoverMcpTools(makeRunConfig({ mcpNames: ['ms'] }))).toEqual([]);
    expect(mcpDiscoveryFailureOf('ms')).toBe('连不上');
  }

  /** 捕获拒绝原因（文案要逐字断言，不走正则） */
  async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
    try {
      await promise;
    } catch (e) {
      return e as Error;
    }
    throw new Error('预期被拒绝，实际成功');
  }

  it('B9a 登记了发现失败的服务器 + 白名单不含 → 说明真实原因，不再报权限口吻', async () => {
    await registerMsDiscoveryFailure();
    const config = makeRunConfig({ mcpNames: ['ms'], allowedTools: ['read_file'] });

    const err = await rejectionOf(doExecuteTool(toolCall('mcp:ms:query'), makeRunContext(), config));

    expect(err.message).toBe(
      'MCP "ms" 的工具本回合不可用：工具发现失败（连不上）。请把这个情况告诉用户，不要重复调用。',
    );
  });

  it('B9b deniedTools 命中仍报「被禁止使用」（denied 优先于发现失败说明）', async () => {
    await registerMsDiscoveryFailure();
    const config = makeRunConfig({
      mcpNames: ['ms'],
      allowedTools: ['read_file'],
      deniedTools: ['mcp:ms:*'],
    });

    const err = await rejectionOf(doExecuteTool(toolCall('mcp:ms:query'), makeRunContext(), config));

    expect(err.message).toBe('工具 mcp:ms:query 被禁止使用（匹配 denied 模式 mcp:ms:*）');
  });

  it('B9c 没有登记发现失败的服务器 → 仍报原文案「不在允许列表中」', async () => {
    const config = makeRunConfig({ allowedTools: ['read_file'] });
    expect(mcpDiscoveryFailureOf('other')).toBeNull();

    const err = await rejectionOf(doExecuteTool(toolCall('mcp:other:query'), makeRunContext(), config));

    expect(err.message).toBe('工具 mcp:other:query 不在允许列表中');
  });

  it('B9d 线协议名同样说明真实原因：工具不在本回合工具表时模型用的是消毒后的名字（真机验收 D2）', async () => {
    await registerMsDiscoveryFailure();
    const config = makeRunConfig({ mcpNames: ['ms'], allowedTools: ['read_file'] });

    // `mcp:ms:query` 不在本回合工具表里 → 编解码器 decode 查不到映射、线协议名
    // 原样透传（真机 T3 实录：模型调的是 `mcp_ms-qa_query`），拒绝分支必须也认它
    const err = await rejectionOf(doExecuteTool(toolCall('mcp_ms_query'), makeRunContext(), config));

    expect(err.message).toBe(
      'MCP "ms" 的工具本回合不可用：工具发现失败（连不上）。请把这个情况告诉用户，不要重复调用。',
    );
  });

  it('B9f 真机形状（连字符）：登记 ms-qa、调消毒后的 mcp_ms-qa_query → 逐字新文案（真机验收 D2）', async () => {
    // B9d 的 `mcp_ms_query` 不含连字符，锁不住「拒绝分支用的是 toWireToolName」——
    // 私有一份「连字符也替换」的规则时它仍然绿（真机 T3 的 `mcp_ms-qa_query`
    // 再次进不去）。本条用真机的形状锁住连字符保留。
    installChildIpcStub({ listTools: () => ({ error: '连不上' }) });
    expect(await discoverMcpTools(makeRunConfig({ mcpNames: ['ms-qa'] }))).toEqual([]);
    expect(mcpDiscoveryFailureOf('ms-qa')).toBe('连不上');
    const config = makeRunConfig({ mcpNames: ['ms-qa'], allowedTools: ['read_file'] });

    const err = await rejectionOf(doExecuteTool(toolCall('mcp_ms-qa_query'), makeRunContext(), config));

    expect(err.message).toBe(
      'MCP "ms-qa" 的工具本回合不可用：工具发现失败（连不上）。请把这个情况告诉用户，不要重复调用。',
    );
  });

  it('B9g 前缀不匹配不误归：只登记 ms、调 mcp_other_query → 仍报原文案「不在允许列表中」', async () => {
    // 锁归属判断的精度：不是「任何被拒名字都归登记表里的某个服务器」——
    // 前缀对不上的名字必须原样走权限口吻的拒绝。
    await registerMsDiscoveryFailure();
    const config = makeRunConfig({ mcpNames: ['ms'], allowedTools: ['read_file'] });

    const err = await rejectionOf(doExecuteTool(toolCall('mcp_other_query'), makeRunContext(), config));

    expect(err.message).toBe('工具 mcp_other_query 不在允许列表中');
  });

  it('B9h 归属按前缀匹配：登记 ms 与 qa、调 mcp_qa_query → 归属 qa（不是先登记的 ms）', async () => {
    // 锁归属判断的精度：find 是前缀匹配，不是「取登记表第一个」——
    // 两个服务器都登记失败时，被调的名字要归到前缀命中的那个。
    installChildIpcStub({ listTools: () => ({ error: '连不上' }) });
    expect(await discoverMcpTools(makeRunConfig({ mcpNames: ['ms', 'qa'] }))).toEqual([]);
    expect(mcpDiscoveryFailureOf('qa')).toBe('连不上');
    const config = makeRunConfig({ mcpNames: ['ms', 'qa'], allowedTools: ['read_file'] });

    const err = await rejectionOf(doExecuteTool(toolCall('mcp_qa_query'), makeRunContext(), config));

    expect(err.message).toBe(
      'MCP "qa" 的工具本回合不可用：工具发现失败（连不上）。请把这个情况告诉用户，不要重复调用。',
    );
  });
});

// ══════════════════════════════════════════════════════════════════════════
// B7 接线锁：真实 runTaskChatLoop，恢复的工具进入首次模型请求与工具执行；
// B9e：R15 说明文案对线协议名生效（runTaskChatLoop → runChatLoop →
// doExecuteTool 真实链路，真机验收 D2）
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

describe('runTaskChatLoop 接线锁（回合起点补发现早于浅拷贝）', () => {
  beforeEach(() => {
    // 子进程哨兵：sendStreamChunk / 审计上报才会真正经 process.send 发出
    process.env.MOMO_RUNTIME_CHILD = '1';
    vi.useFakeTimers();
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);
  });

  it('B7：恢复的工具进入首次模型请求、mcp:callTool 不被白名单拒绝；两回合都成立', async () => {
    let listToolsCalls = 0;
    installChildIpcStub({
      listTools: () => {
        listToolsCalls += 1;
        return listToolsCalls === 1 ? { error: '连接被拒绝' } : { tools: MS_TOOLS };
      },
      callTool: () => ({ result: 'ok', isError: false }),
    });

    const config = makeRunConfig({ mcpNames: ['ms'], allowedTools: ['read_file'] });
    const ctx = makeRunContext();
    await discoverMcpTools(config); // 启动发现失败 → 登记（回合起点退避到期立即重试）

    // chatStream：每回合首次请求断言模型可见面含恢复工具并触发一次工具调用；
    // 之后的请求正常收尾。callInTurn 每回合复位。
    let callInTurn = 0;
    const firstRequestToolNames: string[][] = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (
        _messages: unknown,
        tools: Array<{ name: string }> | undefined,
      ): AsyncGenerator<StreamDelta> {
        callInTurn += 1;
        if (callInTurn === 1) {
          firstRequestToolNames.push((tools ?? []).map((t) => t.name));
          yield {
            type: 'tool_use',
            toolCall: { id: 'c1', name: 'mcp:ms:query', arguments: {} },
          };
          yield { type: 'done', finishReason: 'tool_use' };
        } else {
          yield { type: 'text', content: '已查询' };
          yield { type: 'done', finishReason: 'stop' };
        }
      }),
    });

    const runTurn = async (streamSessionId: string): Promise<void> => {
      callInTurn = 0;
      const turn = runTaskChatLoop(
        {
          type: 'task-config',
          taskId: null,
          executionSessionId: sessChatId,
          body: '查询一下',
          streamSessionId,
        },
        config,
        ctx,
      );
      // 冲刷真实 IO 轮次（ensureSandboxProbed 的 spawn 探测）
      await vi.advanceTimersByTimeAsync(500);
      await turn;
    };

    const listenersBeforeTurns = process.listeners('message').length;
    await runTurn('ss-mcp-turn-1');
    await runTurn('ss-mcp-turn-2');

    // ① 两回合的首次模型请求都看得到恢复出来的工具（接线点早于浅拷贝）
    expect(firstRequestToolNames).toHaveLength(2);
    expect(firstRequestToolNames[0]).toContain('mcp:ms:query');
    expect(firstRequestToolNames[1]).toContain('mcp:ms:query');

    // ② 两回合的工具调用都真正执行成功（白名单已并入，不是「不在允许列表中」）
    const toolResults = sentMessages.filter((m) => m.type === 'tool_result');
    expect(toolResults).toHaveLength(2);
    for (const result of toolResults) {
      expect(result.success).toBe(true);
      expect(String(result.result)).not.toContain('不在允许列表中');
    }

    // ③ 启动失败只重试一次：第一回合起点一条 mcp:listTools，第二回合零 IPC
    expect(listToolsRequests()).toHaveLength(2); // 1 次启动 + 1 次回合起点重试
    const callToolRequests = sentMessages.filter((m) => m.type === 'mcp:callTool');
    expect(callToolRequests).toHaveLength(2);

    // ④ 停止闩每回合装上、等待结束即摘（R16）：两个非中止回合跑完，process 上
    //    的 message 监听器数回到回合开始前的原值——摘掉 finally 里的 detach 即红
    expect(process.listeners('message').length).toBe(listenersBeforeTurns);
  });

  it('B8 停止闩：重试等待期间的本流 abort 立即结束等待，回合走既有「已中断」路径，刷新不被取消', async () => {
    // 进程边界桩：启动发现直接失败（登记）；回合起点的重试请求**不应答**，
    // 让它一直挂着——模拟服务器挂起不响应时那段最长 30 秒的等待。
    sentMessages = [];
    let listToolsCalls = 0;
    let pendingListToolsId = '';
    const stub = (msg: IpcMessage): boolean => {
      sentMessages.push(msg);
      if (msg.type === 'mcp:listTools') {
        listToolsCalls += 1;
        if (listToolsCalls === 1) {
          emitChildIpcMessage({ id: msg.id, error: '连接被拒绝' });
        } else {
          pendingListToolsId = String(msg.id);
        }
      }
      return true;
    };
    process.send = stub as unknown as NonNullable<typeof process.send>;

    const config = makeRunConfig({ mcpNames: ['ms'], allowedTools: ['read_file'] });
    const ctx = makeRunContext();
    await discoverMcpTools(config); // 启动发现失败 → 登记（回合起点重试立即到期）

    // chatStream：首次调用断言收到的信号已中止，并像真实 provider 一样以
    // AbortError 拒绝——runChatLoop 据此走既有「已中断」出口。
    const seenSignalAborted: boolean[] = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (
        _messages: unknown,
        _tools: unknown,
        signal?: AbortSignal,
      ): AsyncGenerator<StreamDelta> {
        seenSignalAborted.push(signal?.aborted === true);
        throw Object.assign(new Error('已中断'), { name: 'AbortError' });
      }),
    });

    const streamSessionId = 'ss-mcp-turn-abort';
    const listenersBeforeTurn = process.listeners('message').length;
    const turn = runTaskChatLoop(
      {
        type: 'task-config',
        taskId: null,
        executionSessionId: sessChatId,
        body: 'x',
        streamSessionId,
      },
      config,
      ctx,
    );
    // 冲刷真实 IO 轮次（ensureSandboxProbed 的 spawn 探测，B7 同款）
    await vi.advanceTimersByTimeAsync(500);
    // 回合起点的重试请求已发出且不应答——正处在等待里
    await vi.waitFor(() => expect(listToolsRequests()).toHaveLength(2));
    expect(pendingListToolsId).not.toBe('');

    // 等待期间点停止：本流 abort
    emitChildIpcMessage({ type: 'abort', streamSessionId });

    // ① 等待立即结束并进入 runChatLoop：首次模型请求拿到的信号已中止
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(seenSignalAborted).toEqual([true]));
    await turn;
    expect(seenSignalAborted).toEqual([true]);
    // ② 回合按既有「已中断」出口收尾
    const endChunk = sentMessages.find((m) => m.type === 'end');
    expect(endChunk?.finishReason).toBe('interrupted');

    // ③ R17：停止只结束本回合的等待，刷新本身照常跑完——挂起的请求最终应答，
    //    恢复出来的工具仍然并入启动时的 ctx（并发的其它回合要用这份结果）。
    emitChildIpcMessage({
      id: pendingListToolsId,
      tools: [{ name: 'query', description: 'd', inputSchema: {} }],
    });
    await vi.waitFor(() => {
      expect(ctx.tools.map((t) => t.name)).toContain('mcp:ms:query');
    });

    // ④ 等待被中止也摘闩（R16）：本回合的 message 监听器数回到回合前基线——
    //    把 finally 里的 detach 移到「只在非中止路径」即红
    expect(process.listeners('message').length).toBe(listenersBeforeTurn);
  });

  it('B6c R17 单飞全景：A 等待重试被中止收尾、B 共用同一次重试拿到工具；全链只有两条 mcp:listTools', async () => {
    // 整分支评审补的 R17 直接用例（B8 只锁单回合）：两个回合共用同一次在途刷新
    // ——A 的停止只结束 A 的等待（刷新不被取消），B 等到同一份结果继续跑。
    // 进程边界桩：启动发现应答失败（登记）；回合起点的重试请求**不应答**，
    // 挂住两回合共用的单飞刷新（B8 同款）。
    sentMessages = [];
    let listToolsCalls = 0;
    let pendingListToolsId = '';
    const stub = (msg: IpcMessage): boolean => {
      sentMessages.push(msg);
      if (msg.type === 'mcp:listTools') {
        listToolsCalls += 1;
        if (listToolsCalls === 1) {
          emitChildIpcMessage({ id: msg.id, error: '连接被拒绝' });
        } else {
          pendingListToolsId = String(msg.id);
        }
      }
      return true;
    };
    process.send = stub as unknown as NonNullable<typeof process.send>;

    const config = makeRunConfig({ mcpNames: ['ms'], allowedTools: ['read_file'] });
    const ctx = makeRunContext();
    await discoverMcpTools(config); // 启动发现失败 → 登记（回合起点重试立即到期）

    // chatStream：记录每次调用拿到的工具面与信号状态——A 被中止后的请求信号
    // 已中止、看不到恢复工具；B 的首次请求要看到恢复出来的工具。
    const chatStreamCalls: Array<{ tools: string[]; aborted: boolean }> = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (
        _messages: unknown,
        tools: Array<{ name: string }> | undefined,
        signal?: AbortSignal,
      ): AsyncGenerator<StreamDelta> {
        chatStreamCalls.push({
          tools: (tools ?? []).map((t) => t.name),
          aborted: signal?.aborted === true,
        });
        if (chatStreamCalls.length === 1) {
          // A：等待被中止后进入模型请求——照真实 provider 的样子以 AbortError 拒绝
          throw Object.assign(new Error('已中断'), { name: 'AbortError' });
        }
        yield { type: 'text', content: '已查询' };
        yield { type: 'done', finishReason: 'stop' };
      }),
    });

    const startTurn = (streamSessionId: string): Promise<void> =>
      runTaskChatLoop(
        {
          type: 'task-config',
          taskId: null,
          executionSessionId: sessChatId,
          body: '查询一下',
          streamSessionId,
        },
        config,
        ctx,
      );

    const listenersBefore = process.listeners('message').length;
    const turnA = startTurn('ss-b6c-a');
    // 冲刷真实 IO 轮次（ensureSandboxProbed 的 spawn 探测，B7 同款）
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(listToolsRequests()).toHaveLength(2)); // A 的回合起点重试发出且不应答

    const turnB = startTurn('ss-b6c-b'); // 同一 config / ctx 的第二回合
    await vi.advanceTimersByTimeAsync(500);
    expect(listToolsRequests()).toHaveLength(2); // B 没有再发（单飞）：挂起的仍是同一条

    // ① 对 A 注入本流 abort：等待立即结束，A 以「已中断」收尾；此刻模型请求只发出 1 次
    emitChildIpcMessage({ type: 'abort', streamSessionId: 'ss-b6c-a' });
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(chatStreamCalls).toHaveLength(1));
    await turnA;
    const endOf = (sid: string): unknown =>
      sentMessages.find((m) => m.type === 'end' && m.streamSessionId === sid);
    expect(endOf('ss-b6c-a')).toMatchObject({ finishReason: 'interrupted' });

    // ② 应答那条挂起的 mcp:listTools：刷新照常跑完（R17——A 的停止不取消刷新），
    //    B 共用它的结果继续跑完
    emitChildIpcMessage({ id: pendingListToolsId, tools: MS_TOOLS });
    await vi.advanceTimersByTimeAsync(500);
    await turnB;
    expect(endOf('ss-b6c-b')).toMatchObject({ finishReason: 'stop' });

    // ③ 全链只有两条 mcp:listTools：1 条登记失败时的启动发现 + 1 条两回合共用的重试
    expect(listToolsRequests()).toHaveLength(2);
    // A：中止后的请求看不到恢复工具；B：首次请求拿到共用刷新的结果
    expect(chatStreamCalls).toHaveLength(2);
    expect(chatStreamCalls[0]!.aborted).toBe(true);
    expect(chatStreamCalls[0]!.tools).not.toContain('mcp:ms:query');
    expect(chatStreamCalls[1]!.aborted).toBe(false);
    expect(chatStreamCalls[1]!.tools).toContain('mcp:ms:query');
    // 工具只追加一次（单飞合并，不是各回合各并一次）
    expect(ctx.tools.filter((t) => t.name === 'mcp:ms:query')).toHaveLength(1);
    expect(config.allowedTools.filter((n) => n === 'mcp:ms:query')).toHaveLength(1);

    // ④ 两回合（含被中止的 A）都摘闩：监听器数回到回合前基线
    expect(process.listeners('message').length).toBe(listenersBefore);
  });

  it('B9e 经真实链路锁：线协议名的工具调用拿到「本回合不可用」说明，而非「不在允许列表中」（真机验收 D2）', async () => {
    // 进程边界桩：启动发现失败（登记）；回合起点的重试也失败（登记更新）
    installChildIpcStub({ listTools: () => ({ error: '连接被拒绝' }) });
    const config = makeRunConfig({ mcpNames: ['ms'], allowedTools: ['read_file'] });
    const ctx = makeRunContext();
    await discoverMcpTools(config); // 启动发现失败 → 登记

    // chatStream：首次请求先断言本回合工具表里没有发现失败的工具（先断言再产出
    // 调用），再按模型凭历史调用的样子产出消毒后的线协议名——真实 provider 里
    // decode 查不到映射会把它原样透传，桩直接给出透传后的名字。
    let sawWireCall = false;
    let requestNo = 0;
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (
        _messages: unknown,
        tools: Array<{ name: string }> | undefined,
      ): AsyncGenerator<StreamDelta> {
        requestNo += 1;
        if (requestNo === 1) {
          expect((tools ?? []).map((t) => t.name)).not.toContain('mcp:ms:query');
          sawWireCall = true;
          yield { type: 'tool_use', toolCall: { id: 'c9', name: 'mcp_ms_query', arguments: {} } };
          yield { type: 'done', finishReason: 'tool_use' };
        } else {
          yield { type: 'text', content: '已向用户说明' };
          yield { type: 'done', finishReason: 'stop' };
        }
      }),
    });

    const turn = runTaskChatLoop(
      {
        type: 'task-config',
        taskId: null,
        executionSessionId: sessChatId,
        body: '查询一下',
        streamSessionId: 'ss-mcp-wire-name',
      },
      config,
      ctx,
    );
    // 冲刷真实 IO 轮次（ensureSandboxProbed 的 spawn 探测，B7 同款）
    await vi.advanceTimersByTimeAsync(500);
    await turn;

    // 兜底：桩确实走到了产出线协议名调用的一步
    expect(sawWireCall).toBe(true);

    // 工具结果走的是 R15 说明文案——逐字断言整句（含服务器名与回合起点重试的
    // 原因），权限口吻的「不在允许列表中」不再透传给模型
    const toolResults = sentMessages.filter((m) => m.type === 'tool_result');
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]!.success).toBe(false);
    expect(String(toolResults[0]!.result)).toBe(
      '工具执行失败: MCP "ms" 的工具本回合不可用：工具发现失败（连接被拒绝）。请把这个情况告诉用户，不要重复调用。',
    );
    expect(String(toolResults[0]!.result)).not.toContain('不在允许列表中');
    // 拒绝发生在白名单处：零 mcp:callTool 请求（越权调用零副作用）
    expect(sentMessages.filter((m) => m.type === 'mcp:callTool')).toHaveLength(0);
  });
});
