// electron/tests/agent/runtime-entry-steer.test.ts
//
// chat loop steer 注入（v2.3 spec §5.2）：每轮构建 LLM 请求前 drain pendingSteers。
// 两轮结构用 compact 内联工具衔接（不依赖 toolModules）：第一轮 LLM 返回
// compact 工具调用（内联处理继续循环），轮内 emit steer 消息；第二轮捕获
// messages 断言补充已注入。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { LLMMessage, StreamDelta } from '../../src/main/agent/llm-provider';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

// 执行者探针的 DB 边界打桩（P2-R9 跟进）：runChatLoop 每回合开跑调 hasActiveBoardTask
// → listTasks——本文件无 DB，在 DB 边界给空清单（七文件共用工厂，先例
// runtime-entry-todo-wrapup.test.ts），不依赖生产代码的容错 catch 兜「no such table」
// 注意：vi.mock 会被 hoist 到 import 之前——工厂体内经动态 import 取工厂函数
//（工厂执行时机在模块图解析期，不依赖本文件静态 import 的初始化顺序）
vi.mock('../../src/main/storage/tasks/repo', async (importOriginal) => {
  const { stubExecutorProbeTasksRepo } = await import('./stub-executor-probe');
  return stubExecutorProbeTasksRepo(importOriginal);
});

import { createLLMProvider } from '../../src/main/agent/llm-provider';
import { runChatLoop, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import { emitChildIpcMessage } from './child-ipc-sim';

// === runChatLoop 测试夹具（沿用 runtime-segment.test.ts 模式）===

// 子进程下行 IPC 模拟——经 child-ipc-sim 逐监听直投（forks 池下 vitest 反序列化
// 监听在场，process.emit 直发必产生 unhandled rejection，见该文件头注）
const emitChildMessage = emitChildIpcMessage;

const sentChunks: unknown[] = [];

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
    // 0 = 窗口未知 → 不触发内联压缩（与本文件 steer 语义一致；此前缺省 undefined 同样不触发）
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

function makeContext(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  const mockWsFs = {
    readFile: vi.fn().mockResolvedValue(Buffer.from('mock')),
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
      skillRegistry: mockSkillRegistry,
      streamSessionId: 'test-session',
      roomId: '!room:localhost',
      sendStreamChunk: () => {},
      creatorUserId: '@owner:test',
      permissionConfig: { allowedTools: [], deniedTools: [] },
    }),
    ...overrides,
  };
}

// === runChatLoop steer 注入测试 ===

// 模块级共享 stub：两个 describe 都必须注入（abort 回归 describe 原先漏注，
// 走默认 SQLiteMemoryProvider 读到宿主真实 ~/.momo-studio/state.db——
// 库表随迁移版本漂移即炸（压缩改造 Task 4 实证：session_compactions 缺表），
// 且存在污染真实用户数据的隐患）
const stubProvider: MemoryProvider = {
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

describe('runChatLoop steer 注入', () => {
  const originalSend = process.send;

  beforeEach(() => {
    sentChunks.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubProvider);
    process.send = ((msg: unknown): boolean => {
      sentChunks.push(msg);
      return true;
    }) as NonNullable<typeof process.send>;
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
  });

  it('流式期间 steer 消息在下一轮 LLM 请求以 [用户中途补充] user message 注入', async () => {
    let callIndex = 0;
    let round2Messages: LLMMessage[] = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (messages: LLMMessage[]): AsyncGenerator<StreamDelta> {
        callIndex++;
        if (callIndex === 1) {
          yield { type: 'text', content: '先总结' };
          yield {
            type: 'tool_use',
            toolCall: { id: 'c1', name: 'compact', arguments: { summary: 'S'.repeat(60) } },
          };
          yield { type: 'done', finishReason: 'tool_use' };
          // compact 内联处理在 generator 结束后、下一轮 drain 前执行——此刻注入 steer
          emitChildMessage({ type: 'steer', streamSessionId: 's-steer', body: '补充说明 X' });
          return;
        }
        round2Messages = [...messages];
        yield { type: 'text', content: '收到补充' };
        yield { type: 'done', finishReason: 'stop' };
      }) as never,
    });

    const stats = { toolCallsUsed: 0 } as { toolCallsUsed: number; aborted?: boolean };
    await runChatLoop('!room:t', '初始问题', makeConfig(), makeContext(), stats, undefined, undefined, 's-steer');

    const supplement = round2Messages.find(
      (m) => m.role === 'user' && m.content.includes('[用户中途补充] 补充说明 X'),
    );
    expect(supplement).toBeDefined();
  });

  it('多条 steer FIFO 依次注入为独立 user messages', async () => {
    // 同上结构；第一轮 generator 结束前连续 emit 两条 steer（body1 / body2），
    // 断言 round2Messages 中两条 [用户中途补充] 消息按 emit 顺序出现
    // （filter 后 index0.content 以 body1 结尾、index1 以 body2 结尾）
    let callIndex = 0;
    let round2Messages: LLMMessage[] = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (messages: LLMMessage[]): AsyncGenerator<StreamDelta> {
        callIndex++;
        if (callIndex === 1) {
          yield { type: 'text', content: '先总结' };
          yield {
            type: 'tool_use',
            toolCall: { id: 'c1', name: 'compact', arguments: { summary: 'S'.repeat(60) } },
          };
          yield { type: 'done', finishReason: 'tool_use' };
          // compact 内联处理在 generator 结束后、下一轮 drain 前执行——此刻连续注入两条 steer
          emitChildMessage({ type: 'steer', streamSessionId: 's-steer', body: 'body1' });
          emitChildMessage({ type: 'steer', streamSessionId: 's-steer', body: 'body2' });
          return;
        }
        round2Messages = [...messages];
        yield { type: 'text', content: '收到补充' };
        yield { type: 'done', finishReason: 'stop' };
      }) as never,
    });

    const stats = { toolCallsUsed: 0 } as { toolCallsUsed: number; aborted?: boolean };
    await runChatLoop('!room:t', '初始问题', makeConfig(), makeContext(), stats, undefined, undefined, 's-steer');

    const supplements = round2Messages.filter((m) => m.role === 'user' && m.content.startsWith('[用户中途补充]'));
    expect(supplements).toHaveLength(2);
    expect(supplements[0]!.content).toBe('[用户中途补充] body1');
    expect(supplements[1]!.content).toBe('[用户中途补充] body2');
  });

  it('streamSessionId 不匹配的 steer 消息被忽略', async () => {
    // 同上结构；emit streamSessionId:'s-other' 的 steer，
    // 断言 round2Messages 无任何 [用户中途补充] 消息
    let callIndex = 0;
    let round2Messages: LLMMessage[] = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (messages: LLMMessage[]): AsyncGenerator<StreamDelta> {
        callIndex++;
        if (callIndex === 1) {
          yield { type: 'text', content: '先总结' };
          yield {
            type: 'tool_use',
            toolCall: { id: 'c1', name: 'compact', arguments: { summary: 'S'.repeat(60) } },
          };
          yield { type: 'done', finishReason: 'tool_use' };
          // 注入 streamSessionId 不匹配的 steer——应当被 abortListener 过滤
          emitChildMessage({ type: 'steer', streamSessionId: 's-other', body: '其他流的补充' });
          return;
        }
        round2Messages = [...messages];
        yield { type: 'text', content: '收到补充' };
        yield { type: 'done', finishReason: 'stop' };
      }) as never,
    });

    const stats = { toolCallsUsed: 0 } as { toolCallsUsed: number; aborted?: boolean };
    await runChatLoop('!room:t', '初始问题', makeConfig(), makeContext(), stats, undefined, undefined, 's-steer');

    const supplements = round2Messages.filter((m) => m.role === 'user' && m.content.startsWith('[用户中途补充]'));
    expect(supplements).toHaveLength(0);
  });

  // === v2.3.1 steer 消息滚动（spec §2.2）：drain 时按 hasNewTextSinceLastRoll
  //     决定是否 emit message_roll chunk——切点安全（drain 在工具循环结束后） ===
});

describe('runChatLoop steer 消息滚动（message_roll）', () => {
  const originalSend = process.send;

  const stubProvider: MemoryProvider = {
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

  beforeEach(() => {
    sentChunks.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubProvider);
    process.send = ((msg: unknown): boolean => {
      sentChunks.push(msg);
      return true;
    }) as NonNullable<typeof process.send>;
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
  });

  it('drain 时有新文本 → 先发 message_roll chunk 再注入补充', async () => {
    // 复用既有两轮结构：round1 text + compact + steer emit；round2 捕获 messages + stop
    // 断言：sentChunks 中存在 { type: 'message_roll', streamSessionId: 's-steer' }
    //       且其出现在 round2 的 text chunk 之前
    let callIndex = 0;
    let round2Messages: LLMMessage[] = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (messages: LLMMessage[]): AsyncGenerator<StreamDelta> {
        callIndex++;
        if (callIndex === 1) {
          yield { type: 'text', content: '先总结' };
          yield {
            type: 'tool_use',
            toolCall: { id: 'c1', name: 'compact', arguments: { summary: 'S'.repeat(60) } },
          };
          yield { type: 'done', finishReason: 'tool_use' };
          // compact 内联处理 + emit steer——下一轮 drain 应当先发 roll chunk 再注入
          emitChildMessage({ type: 'steer', streamSessionId: 's-steer', body: '补充说明 X' });
          return;
        }
        round2Messages = [...messages];
        yield { type: 'text', content: '收到补充' };
        yield { type: 'done', finishReason: 'stop' };
      }) as never,
    });

    const stats = { toolCallsUsed: 0 } as { toolCallsUsed: number; aborted?: boolean };
    await runChatLoop('!room:t', '初始问题', makeConfig(), makeContext(), stats, undefined, undefined, 's-steer');

    // 断言 1：存在 message_roll chunk，streamSessionId 正确
    const rollChunks = sentChunks.filter(
      (c): c is { type: 'message_roll'; streamSessionId: string } =>
        typeof c === 'object' &&
        c !== null &&
        (c as { type?: string }).type === 'message_roll',
    );
    expect(rollChunks).toHaveLength(1);
    expect(rollChunks[0]!.streamSessionId).toBe('s-steer');

    // 断言 2：message_roll 出现在 round2 的 text chunk 之前（drain 在 LLM 调用前）
    const rollIdx = sentChunks.findIndex(
      (c) => typeof c === 'object' && c !== null && (c as { type?: string }).type === 'message_roll',
    );
    const round2TextIdx = sentChunks.findIndex(
      (c, i) =>
        i > rollIdx &&
        typeof c === 'object' &&
        c !== null &&
        (c as { type?: string }).type === 'text' &&
        ((c as { delta?: string }).delta ?? '').includes('收到补充'),
    );
    expect(rollIdx).toBeGreaterThanOrEqual(0);
    expect(round2TextIdx).toBeGreaterThan(rollIdx);

    // 断言 3：补充仍正常注入（drain 后半段未受影响）
    const supplement = round2Messages.find(
      (m) => m.role === 'user' && m.content.includes('[用户中途补充] 补充说明 X'),
    );
    expect(supplement).toBeDefined();
  });

  it('drain 时无新文本（round1 未产 text）→ 不发 roll，补充仍注入', async () => {
    // round1 只 yield tool_use(compact)（无 text delta）+ steer emit；
    // round2 捕获 messages + stop
    // 断言：sentChunks 无 message_roll；round2 messages 仍含 [用户中途补充]
    let callIndex = 0;
    let round2Messages: LLMMessage[] = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (messages: LLMMessage[]): AsyncGenerator<StreamDelta> {
        callIndex++;
        if (callIndex === 1) {
          // 故意只 yield tool_use(compact)，不 yield text——验证 hasNewTextSinceLastRoll=false
          yield {
            type: 'tool_use',
            toolCall: { id: 'c1', name: 'compact', arguments: { summary: 'S'.repeat(60) } },
          };
          yield { type: 'done', finishReason: 'tool_use' };
          emitChildMessage({ type: 'steer', streamSessionId: 's-steer', body: '补充说明 X' });
          return;
        }
        round2Messages = [...messages];
        yield { type: 'text', content: 'round2 text' };
        yield { type: 'done', finishReason: 'stop' };
      }) as never,
    });

    const stats = { toolCallsUsed: 0 } as { toolCallsUsed: number; aborted?: boolean };
    await runChatLoop('!room:t', '初始问题', makeConfig(), makeContext(), stats, undefined, undefined, 's-steer');

    // 断言 1：无 message_roll chunk（无文本不换行——防空新行，spec §2.2）
    const rollChunks = sentChunks.filter(
      (c) => typeof c === 'object' && c !== null && (c as { type?: string }).type === 'message_roll',
    );
    expect(rollChunks).toHaveLength(0);

    // 断言 2：补充仍注入（drain 后半段不受 hasNewTextSinceLastRoll 守卫影响）
    const supplements = round2Messages.filter(
      (m) => m.role === 'user' && m.content.startsWith('[用户中途补充]'),
    );
    expect(supplements).toHaveLength(1);
    expect(supplements[0]!.content).toBe('[用户中途补充] 补充说明 X');
  });

  it('两次 drain（两轮各 steer 一次，中间有 text）→ 各发一次 roll', async () => {
    // 三轮结构：r1(text+compact+steer1) → r2(text+compact+steer2) → r3(stop)
    // 断言：sentChunks 中 message_roll 出现 2 次（每次 roll 计数+1，streamSessionId 一致）
    let callIndex = 0;
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        callIndex++;
        if (callIndex === 1) {
          yield { type: 'text', content: 'r1 text' };
          yield {
            type: 'tool_use',
            toolCall: { id: 'c1', name: 'compact', arguments: { summary: 'S'.repeat(60) } },
          };
          yield { type: 'done', finishReason: 'tool_use' };
          emitChildMessage({ type: 'steer', streamSessionId: 's-steer', body: 'steer1' });
          return;
        }
        if (callIndex === 2) {
          yield { type: 'text', content: 'r2 text' };
          yield {
            type: 'tool_use',
            toolCall: { id: 'c2', name: 'compact', arguments: { summary: 'T'.repeat(60) } },
          };
          yield { type: 'done', finishReason: 'tool_use' };
          emitChildMessage({ type: 'steer', streamSessionId: 's-steer', body: 'steer2' });
          return;
        }
        // round 3: 自然停止，无新文本也无新 steer
        yield { type: 'done', finishReason: 'stop' };
      }) as never,
    });

    const stats = { toolCallsUsed: 0 } as { toolCallsUsed: number; aborted?: boolean };
    await runChatLoop('!room:t', '初始问题', makeConfig(), makeContext(), stats, undefined, undefined, 's-steer');

    // 断言：message_roll 出现 2 次（每次 drain 各自一次，streamSessionId 都是 's-steer'）
    const rollChunks = sentChunks.filter(
      (c): c is { type: 'message_roll'; streamSessionId: string } =>
        typeof c === 'object' &&
        c !== null &&
        (c as { type?: string }).type === 'message_roll',
    );
    expect(rollChunks).toHaveLength(2);
    expect(rollChunks[0]!.streamSessionId).toBe('s-steer');
    expect(rollChunks[1]!.streamSessionId).toBe('s-steer');
  });
});

describe('runChatLoop abort 语义回归（v2.3.1 留位，abort 仍正交）', () => {
  // 简单回归：v2.3.1 改动不应改变 abort 路径——
  // 拆到独立 describe 仅为避免上方 message_roll 测试的 beforeEach/afterEach 影响

  beforeEach(() => {
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubProvider);
  });

  afterEach(() => {
    __resetMemoryProviderForTest();
  });

  it('abort 语义与 steer 正交：abort 消息仍触发 interrupted 收尾', async () => {
    // 第一轮 emit steer + 第二轮 generator 开头 emit abort 后抛
    // Object.assign(new Error('中断'), { name: 'AbortError' })
    // 断言：stats.aborted === true、返回值为已累积文本、
    //       round2 messages 中补充已注入（steer 不阻塞不改变 abort 路径）
    let callIndex = 0;
    let round2Messages: LLMMessage[] = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (messages: LLMMessage[]): AsyncGenerator<StreamDelta> {
        callIndex++;
        if (callIndex === 1) {
          yield { type: 'text', content: '先总结' };
          yield {
            type: 'tool_use',
            toolCall: { id: 'c1', name: 'compact', arguments: { summary: 'S'.repeat(60) } },
          };
          yield { type: 'done', finishReason: 'tool_use' };
          // compact 内联处理后注入 steer——下一轮 drain 应当消费
          emitChildMessage({ type: 'steer', streamSessionId: 's-steer', body: '补充说明 X' });
          return;
        }
        // 第二轮 generator：先捕获 messages（验证 drain 已注入 steer），再 emit abort 后抛
        round2Messages = [...messages];
        emitChildMessage({ type: 'abort', streamSessionId: 's-steer' });
        throw Object.assign(new Error('中断'), { name: 'AbortError' });
      }) as never,
    });

    const stats = { toolCallsUsed: 0 } as { toolCallsUsed: number; aborted?: boolean };
    const result = await runChatLoop('!room:t', '初始问题', makeConfig(), makeContext(), stats, undefined, undefined, 's-steer');

    // stats.aborted === true
    expect(stats.aborted).toBe(true);
    // 返回值为已累积文本：round 1 末尾 assistant push 后 accumulatedText 已重置为 ''，
    // round 2 generator 在开头 emit abort + 抛 AbortError 前未产出 text delta，
    // 故 raw accumulatedText 为 ''（abort 分支无 '(空回复)' 兜底）
    expect(result).toBe('');
    // round2 messages 中补充已注入（drain 在 for round 顶部已完成）
    const supplement = round2Messages.find(
      (m) => m.role === 'user' && m.content.includes('[用户中途补充] 补充说明 X'),
    );
    expect(supplement).toBeDefined();
  });
});

// === 多模态 steer 图片消费（Task 9 D6，spec §7/§9 同 vision 门 + caps）===
// steer 载荷 ExpandedContext.images 此前无消费点（中途补充图静默丢）——现在
// vision=true 附到 steer 合成 user 消息；vision=false 注入降级行（与 T8 同文案）。
describe('runChatLoop steer 图片消费（Task 9 D6）', () => {
  const originalSend = process.send;

  /** 带 1 图的 ExpandedContext（线协议形状） */
  const steerImgContext = {
    skills: [],
    files: [],
    images: [{ path: 'assets/s1.png', mime: 'image/png', base64: 'aW1n', w: 320, h: 240 }],
    droppedImages: [],
  };

  beforeEach(() => {
    sentChunks.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubProvider);
    process.send = ((msg: unknown): boolean => {
      sentChunks.push(msg);
      return true;
    }) as NonNullable<typeof process.send>;
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
  });

  /** 两轮 chatStream：round1 末注入带图 steer，round2 捕获 messages */
  function twoRoundSteer(round2Messages: LLMMessage[]): void {
    let callIndex = 0;
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (messages: LLMMessage[]): AsyncGenerator<StreamDelta> {
        callIndex++;
        if (callIndex === 1) {
          yield { type: 'text', content: '先总结' };
          yield {
            type: 'tool_use',
            toolCall: { id: 'c1', name: 'compact', arguments: { summary: 'S'.repeat(60) } },
          };
          yield { type: 'done', finishReason: 'tool_use' };
          emitChildMessage({
            type: 'steer',
            streamSessionId: 's-steer',
            body: '补这张图',
            context: steerImgContext,
          });
          return;
        }
        Object.assign(round2Messages, messages);
        yield { type: 'text', content: '收到补充' };
        yield { type: 'done', finishReason: 'stop' };
      }) as never,
    });
  }

  it('vision=true → steer 合成 user 消息携带 images（provider 可见）', async () => {
    const round2Messages: LLMMessage[] = [];
    twoRoundSteer(round2Messages);
    const stats = { toolCallsUsed: 0 } as { toolCallsUsed: number; aborted?: boolean };

    await runChatLoop(
      '!room:t', '初始问题', makeConfig({ vision: true }), makeContext(), stats, undefined, undefined, 's-steer',
    );

    const supplement = round2Messages.find(
      (m) => m.role === 'user' && m.content.includes('[用户中途补充] 补这张图'),
    );
    expect(supplement).toBeDefined();
    expect(supplement!.images).toEqual([
      { mime: 'image/png', base64: 'aW1n', w: 320, h: 240, path: 'assets/s1.png' },
    ]);
    // 正文无降级行（vision 分支干净）
    expect(supplement!.content).not.toContain('[图片已省略');
  });

  it('vision=false → 剥图 + 降级行（[图片已省略：当前模型不支持视觉]），无 images 字段', async () => {
    const round2Messages: LLMMessage[] = [];
    twoRoundSteer(round2Messages);
    const stats = { toolCallsUsed: 0 } as { toolCallsUsed: number; aborted?: boolean };

    await runChatLoop(
      '!room:t', '初始问题', makeConfig({ vision: false }), makeContext(), stats, undefined, undefined, 's-steer',
    );

    const supplement = round2Messages.find(
      (m) => m.role === 'user' && m.content.includes('[用户中途补充] 补这张图'),
    );
    expect(supplement).toBeDefined();
    expect(supplement!.images).toBeUndefined();
    expect(supplement!.content).toContain('[图片已省略：当前模型不支持视觉]');
  });

  it('无图 steer 载荷 → 合成消息逐字节不变（零回归锁）', async () => {
    let callIndex = 0;
    let round2Messages: LLMMessage[] = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (messages: LLMMessage[]): AsyncGenerator<StreamDelta> {
        callIndex++;
        if (callIndex === 1) {
          yield { type: 'text', content: '先总结' };
          yield {
            type: 'tool_use',
            toolCall: { id: 'c1', name: 'compact', arguments: { summary: 'S'.repeat(60) } },
          };
          yield { type: 'done', finishReason: 'tool_use' };
          // 旧线协议：context 无 images/droppedImages 字段
          emitChildMessage({
            type: 'steer',
            streamSessionId: 's-steer',
            body: '纯文本补充',
            context: { skills: [], files: [] },
          });
          return;
        }
        round2Messages = [...messages];
        yield { type: 'text', content: '收到补充' };
        yield { type: 'done', finishReason: 'stop' };
      }) as never,
    });

    const stats = { toolCallsUsed: 0 } as { toolCallsUsed: number; aborted?: boolean };
    await runChatLoop(
      '!room:t', '初始问题', makeConfig({ vision: true }), makeContext(), stats, undefined, undefined, 's-steer',
    );

    const supplement = round2Messages.find(
      (m) => m.role === 'user' && m.content.startsWith('[用户中途补充]'),
    );
    expect(supplement).toEqual({ role: 'user', content: '[用户中途补充] 纯文本补充' });
  });

  it('fix I1 预算共享：当前轮 4 图 + steer 带 5 图 → steer 只附余量 2，请求总量 ≤6', async () => {
    // 5 图 steer 载荷（fix I1 红灯形：旧实现 slice(0,6) 会附满 5 → 总 9 破 6 上限）
    const fiveImgContext = {
      skills: [],
      files: [],
      images: [1, 2, 3, 4, 5].map((n) => ({
        path: `assets/s${n}.png`, mime: 'image/png', base64: `b${n}`, w: 100, h: 100,
      })),
      droppedImages: [],
    };
    const fourTurnImages = [1, 2, 3, 4].map((n) => ({
      path: `assets/t${n}.png`, mime: 'image/png', base64: `t${n}`, w: 100, h: 100,
    }));
    let callIndex = 0;
    let round2Messages: LLMMessage[] = [];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (messages: LLMMessage[]): AsyncGenerator<StreamDelta> {
        callIndex++;
        if (callIndex === 1) {
          yield { type: 'text', content: '先总结' };
          yield {
            type: 'tool_use',
            toolCall: { id: 'c1', name: 'compact', arguments: { summary: 'S'.repeat(60) } },
          };
          yield { type: 'done', finishReason: 'tool_use' };
          emitChildMessage({
            type: 'steer', streamSessionId: 's-steer', body: '再看五张', context: fiveImgContext,
          });
          return;
        }
        round2Messages = [...messages];
        yield { type: 'text', content: '收到补充' };
        yield { type: 'done', finishReason: 'stop' };
      }) as never,
    });

    const stats = { toolCallsUsed: 0 } as { toolCallsUsed: number; aborted?: boolean };
    await runChatLoop(
      '!room:t', '初始问题', makeConfig({ vision: true }), makeContext(), stats,
      undefined, undefined, 's-steer',
      undefined, // resumeTurn
      undefined, // historyPrefix
      // T8 当前轮载荷：4 图（vision=true 附到当前轮 user 消息）
      { images: fourTurnImages, droppedImages: [] },
    );

    const total = round2Messages.reduce((n, m) => n + (m.images?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(6);
    const supplement = round2Messages.find(
      (m) => m.role === 'user' && m.content.includes('[用户中途补充] 再看五张'),
    );
    // 余量 = 6 - 4（当前轮）= 2 → steer 只附前 2 张
    expect(supplement!.images).toHaveLength(2);
    expect(supplement!.images!.map((i) => i.path)).toEqual(['assets/s1.png', 'assets/s2.png']);
    // 当前轮 4 图原样保留
    const current = round2Messages.find((m) => m.role === 'user' && m.content === '初始问题');
    expect(current!.images).toHaveLength(4);
  });
});
