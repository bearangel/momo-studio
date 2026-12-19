// electron/tests/agent/runtime-entry-todo-reconcile.test.ts
//
// F1（mandate 死锁）回归锁：终文前仍有 user-source in_progress 待办时，
// 注入一次性「待办收尾校验」合成 user 消息，模型先 todowrite 对齐状态再收尾。
// 症状（2026-09-18 实测会话）：agent 忘记中途标完成 → mandate 每轮宣称
// 「用户请求未完成」→ 模型把滞留状态误读为新的用户请求，同一条指令被完整执行两遍。
// 契约：
//   1. 校验消息以 '[系统] 待办收尾校验' 开头（进 COMPACTION_SYNTHETIC_USER_PREFIXES，
//      不成为压缩锚点）
//   2. 一次性门：无论模型是否修正，最多注入一次（防循环）
//   3. 仅顶层 chat 路径触发（currentTaskId / parentStreamSessionId 路径不触发）
//   4. 预算耗尽不触发（模型需要 todowrite 工具才有意义）
//   5. 回应先于对账（设计 2026-12-16-user-interjection-response R2）：带回应义务的
//      用户插话与滞留待办并存时，先走一轮无工具的回应，再带着工具进入校验轮
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { LLMMessage, LLMToolDef, StreamDelta } from '../../src/main/agent/llm-provider';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import type { TodoItem } from '../../src/main/agent/tools/todo-types';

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
  __setTodosForTest,
  getTodosForSession,
} from '../../src/main/agent/tools/todo-tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import { emitChildIpcMessage } from './child-ipc-sim';

interface SentChunk {
  type: string;
  finishReason?: string;
  todos?: TodoItem[];
}

const SSI = 'todo-reconcile-ssi';
const ROOM = '!room:todo-reconcile';
const sentChunks: unknown[] = [];
/** 每次 chatStream 调用捕获的 messages（断言合成条注入形态） */
const capturedCalls: LLMMessage[][] = [];
/** 每次 chatStream 调用捕获的 tools（回应轮 tools === undefined、恢复后是数组） */
const capturedTools: Array<LLMToolDef[] | undefined> = [];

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
    roomId: ROOM,
    streamSessionId: SSI,
    sendStreamChunk: () => {},
    toolModules: buildToolRegistry({
      wsFs: mockWsFs,
      workspaceId: 'ws-1',
      workspaceDir: '/tmp/test',
      skillRegistry: mockSkillRegistry,
      streamSessionId: SSI,
      roomId: ROOM,
      sendStreamChunk: () => {},
      creatorUserId: '@owner:test',
      permissionConfig: { allowedTools: [], deniedTools: [] },
    }),
    ...overrides,
  };
}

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

/** 脚本化 provider：每次调用弹出下一个生成器；同时捕获当次 messages */
function scriptProvider(scripts: Array<() => AsyncGenerator<StreamDelta>>): ReturnType<typeof vi.fn> {
  let call = 0;
  return vi.fn(async function* (
    messages: LLMMessage[],
    tools?: LLMToolDef[],
  ): AsyncGenerator<StreamDelta> {
    capturedCalls.push(messages.map((m) => ({ ...m })));
    capturedTools.push(tools);
    const gen = scripts[Math.min(call, scripts.length - 1)]!;
    call++;
    yield* gen();
  }) as never;
}

const finalText = (t: string) => async function* (): AsyncGenerator<StreamDelta> {
  yield { type: 'text', content: t };
  yield { type: 'done', finishReason: 'stop' };
};

describe('runChatLoop 收尾校验轮（F1 mandate 死锁）', () => {
  const originalSend = process.send;

  beforeEach(() => {
    sentChunks.length = 0;
    capturedCalls.length = 0;
    capturedTools.length = 0;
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
    __setTodosForTest(SSI, []);
  });

  it('滞留 in_progress user 待办 → 注入一次性校验消息，模型修正后正常收尾', async () => {
    __setTodosForTest(SSI, [
      { id: 't1', subject: '委派 CodeForge', status: 'completed', source: 'user' },
      { id: 't2', subject: '委派 PixelMuse', status: 'in_progress', source: 'user' },
    ]);
    const chatStream = scriptProvider([
      finalText('第一段总结'),
      async function* (): AsyncGenerator<StreamDelta> {
        yield {
          type: 'tool_use',
          toolCall: {
            id: 'tc-fix',
            name: 'todowrite',
            arguments: {
              todos: [
                { subject: '委派 CodeForge', status: 'completed', source: 'user' },
                { subject: '委派 PixelMuse', status: 'completed', source: 'user' },
              ],
            },
          },
        };
        yield { type: 'done', finishReason: 'tool_use' };
      },
      finalText('最终总结'),
    ]);
    vi.mocked(createLLMProvider).mockReturnValue({ chat: vi.fn(), chatStream } as never);

    await runChatLoop(ROOM, '测试请求', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    expect(chatStream).toHaveBeenCalledTimes(3);
    // 第二次调用注入了合成校验条（前缀进合成清单，不成为压缩锚点）
    const secondCall = capturedCalls[1]!;
    const reconcileMsg = secondCall.find(
      (m) => m.role === 'user' && m.content.startsWith('[系统] 待办收尾校验'),
    );
    expect(reconcileMsg).toBeDefined();
    expect(reconcileMsg!.content).toContain('委派 PixelMuse');
    expect(reconcileMsg!.content).toContain('严禁重复执行已完成的工作');
    // 模型已在校验轮自行标完成 → 终局无多余收敛 chunk，正常 end
    const all = sentChunks as SentChunk[];
    expect(all.find((c) => c.type === 'end')!.finishReason).toBe('stop');
    expect(getTodosForSession(SSI).every((t) => t.status === 'completed')).toBe(true);
  });

  it('一次性门：模型不修正也只注入一次（两轮 LLM 后机械收尾 + 兜底收敛）', async () => {
    __setTodosForTest(SSI, [
      { id: 't1', subject: '滞留项', status: 'in_progress', source: 'user' },
    ]);
    const chatStream = scriptProvider([finalText('总结'), finalText('补充总结')]);
    vi.mocked(createLLMProvider).mockReturnValue({ chat: vi.fn(), chatStream } as never);

    await runChatLoop(ROOM, '测试请求', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    expect(chatStream).toHaveBeenCalledTimes(2);
    const reconcileCount = capturedCalls.filter((msgs) =>
      msgs.some((m) => m.role === 'user' && m.content.startsWith('[系统] 待办收尾校验')),
    ).length;
    expect(reconcileCount).toBe(1);
    // 兜底收敛：终局前 completeInProgressTodos 机械标完成（todo_update 先于 end）
    const all = sentChunks as SentChunk[];
    const endIdx = all.findIndex((c) => c.type === 'end');
    expect(all[endIdx - 1]!.type).toBe('todo_update');
    expect(getTodosForSession(SSI)[0]!.status).toBe('completed');
  });

  it('task 域路径（currentTaskId 非空）不触发校验轮', async () => {
    __setTodosForTest(SSI, [
      { id: 't1', subject: '任务项', status: 'in_progress', source: 'user' },
    ]);
    const chatStream = scriptProvider([finalText('任务正文')]);
    vi.mocked(createLLMProvider).mockReturnValue({ chat: vi.fn(), chatStream } as never);

    await runChatLoop(
      ROOM,
      '测试请求',
      makeConfig({ currentTaskId: 'T-1' }),
      makeContext(),
      undefined,
      undefined,
      undefined,
      SSI,
    );

    expect(chatStream).toHaveBeenCalledTimes(1);
    expect(
      capturedCalls.some((msgs) =>
        msgs.some((m) => m.role === 'user' && m.content.startsWith('[系统] 待办收尾校验')),
      ),
    ).toBe(false);
  });

  it('无滞留 in_progress user 待办时不注入校验轮（零开销）', async () => {
    __setTodosForTest(SSI, [
      { id: 't1', subject: '已完成', status: 'completed', source: 'user' },
      { id: 't2', subject: 'agent 备忘', status: 'pending', source: 'agent' },
    ]);
    const chatStream = scriptProvider([finalText('总结')]);
    vi.mocked(createLLMProvider).mockReturnValue({ chat: vi.fn(), chatStream } as never);

    await runChatLoop(ROOM, '测试请求', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    expect(chatStream).toHaveBeenCalledTimes(1);
    expect(
      capturedCalls.some((msgs) =>
        msgs.some((m) => m.role === 'user' && m.content.startsWith('[系统] 待办收尾校验')),
      ),
    ).toBe(false);
  });

  it('回应先于对账：带回应义务的插话 + 滞留 user 待办 → 先无工具回应一轮，再带工具进入校验轮', async () => {
    __setTodosForTest(SSI, [
      { id: 't1', subject: '委派 PixelMuse', status: 'in_progress', source: 'user' },
    ]);
    const chatStream = scriptProvider([
      // 第 1 次：compact 内联工具把回合衔接到下一轮；done 后到达带 respond 的插话
      async function* (): AsyncGenerator<StreamDelta> {
        yield { type: 'tool_use', toolCall: { id: 'tc-compact', name: 'compact', arguments: {} } };
        yield { type: 'done', finishReason: 'tool_use' };
        emitChildIpcMessage({ type: 'steer', streamSessionId: SSI, body: '进度如何？', respond: true });
      },
      finalText('还在进行，委派 PixelMuse 之后会核对。'), // 第 2 次：回应轮
      finalText('已核对，继续。'), // 第 3 次：恢复工具后的终文——返回后才触发校验
      finalText('最终总结'), // 第 4 次：校验轮
    ]);
    vi.mocked(createLLMProvider).mockReturnValue({ chat: vi.fn(), chatStream } as never);

    await runChatLoop(ROOM, '测试请求', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    expect(chatStream).toHaveBeenCalledTimes(4);
    const hasReconcileNotice = (msgs: LLMMessage[]): boolean =>
      msgs.some((m) => m.role === 'user' && m.content.startsWith('[系统] 待办收尾校验'));
    // 第 2 次请求 = 回应轮：无工具，也还没有校验条（回应轮的正文不被当作终文）
    expect(capturedTools[1]).toBeUndefined();
    expect(hasReconcileNotice(capturedCalls[1]!)).toBe(false);
    // 第 3 次请求恢复工具：回应已在上下文里，校验条在它返回之后才注入
    expect(Array.isArray(capturedTools[2])).toBe(true);
    const responseIdx = capturedCalls[2]!.findIndex(
      (m) => m.role === 'assistant' && m.content.includes('还在进行'),
    );
    expect(responseIdx).toBeGreaterThan(-1);
    expect(hasReconcileNotice(capturedCalls[2]!)).toBe(false);
    // 第 4 次请求 = 校验轮：带工具，校验条排在回应之后（先回应、再对账）
    expect(Array.isArray(capturedTools[3])).toBe(true);
    const r4 = capturedCalls[3]!;
    expect(r4.findIndex((m) => m.role === 'user' && m.content.startsWith('[系统] 待办收尾校验'))).toBeGreaterThan(
      r4.findIndex((m) => m.role === 'assistant' && m.content.includes('还在进行')),
    );
  });

  it('回合末插话 + 滞留待办：先回应、再带工具对账——校验条在前、插话殿后，回应轮不带工具、其后恢复', async () => {
    __setTodosForTest(SSI, [
      { id: 't1', subject: '委派 PixelMuse', status: 'in_progress', source: 'user' },
    ]);
    const chatStream = scriptProvider([
      // 第 1 次：终文落定之后插话才到（done 之后 emit——「回合正写最后一段时到达的
      // 插话」）。此时还没 drain、不欠回应 → F1 校验条先注入并 continue；插话在
      // 下一轮顶部才被 drain 读到、置回应义务
      async function* (): AsyncGenerator<StreamDelta> {
        yield { type: 'text', content: '第一段进展' };
        yield { type: 'done', finishReason: 'stop' };
        emitChildIpcMessage({ type: 'steer', streamSessionId: SSI, body: '进度如何？', respond: true });
      },
      finalText('还在进行，委派 PixelMuse 之后会核对。'), // 第 2 次：回应轮
      finalText('已核对，继续。'), // 第 3 次：恢复工具之后的校验轮
    ]);
    vi.mocked(createLLMProvider).mockReturnValue({ chat: vi.fn(), chatStream } as never);

    await runChatLoop(ROOM, '测试请求', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    expect(chatStream).toHaveBeenCalledTimes(3);
    // 工具形态逐轮：普通轮带工具 → 回应轮不带 → 其后恢复
    expect(capturedTools.map((t) => t === undefined)).toEqual([false, true, false]);
    expect(Array.isArray(capturedTools[0])).toBe(true);
    // 第 2 次请求 = 回应轮：校验条（第 1 次返回后注入）排在插话之前、插话是末条
    //——模型这一轮面对的是插话（回应轮的正文不被当作终文或对账材料）
    const second = capturedCalls[1]!;
    const reconcileAt = second.findIndex(
      (m) => m.role === 'user' && m.content.startsWith('[系统] 待办收尾校验'),
    );
    const steerAt = second.findIndex(
      (m) => m.role === 'user' && m.content === '[用户中途补充] 进度如何？',
    );
    expect(reconcileAt).toBeGreaterThan(-1);
    expect(steerAt).toBeGreaterThan(reconcileAt);
    expect(second[second.length - 1]).toMatchObject({
      role: 'user',
      content: '[用户中途补充] 进度如何？',
    });
    // 第 3 次请求带工具，回应已压回上下文、排在插话之后——对账发生在回应之后
    expect(Array.isArray(capturedTools[2])).toBe(true);
    const third = capturedCalls[2]!;
    const responseAt = third.findIndex(
      (m) => m.role === 'assistant' && m.content.includes('还在进行'),
    );
    const steerAt3 = third.findIndex(
      (m) => m.role === 'user' && m.content === '[用户中途补充] 进度如何？',
    );
    expect(responseAt).toBeGreaterThan(-1);
    expect(responseAt).toBeGreaterThan(steerAt3);
  });
});
