// electron/tests/agent/runtime-steer-respond.test.ts
//
// 用户插话回应轮回归锁（设计 2026-12-16-user-interjection-response R2 / R3）：
// chat loop 的 drain 读到带 respond 标记的插话（Task 1 已从主进程透传到子进程
// 队列）后，下一次 LLM 请求不带 tools、system 在 mandate 段之后追加回应指令；
// 回应轮返回后回合不结束、下一次请求恢复 tools（INV-R1 / INV-R2）。不带 respond
// 的 steer（裸补充 / 裁决 / 周期超时聚合）不触发回应轮（INV-R5）。回应轮之后压一条
// 续作提示，使下一次请求以 user 消息收尾（规格 R2 实施期修订）；该提示的前缀登记
// 进合成条前缀表、不成为压缩锚点——那一半的行为锁在 compact-auto.test.ts (h)。
// 文件末第二个 describe 锁 R4「回合末不收工」：回合结束判定时队列里仍有带回应
// 义务的插话 → 不收工、再走一轮（那一轮自然就是回应轮）；不带 respond 的裸 steer
// 在回合末照旧不触发（09-08 §5.4 旧行为）。
//
// 夹具照 runtime-entry-steer.test.ts（逐文件自持，仓库惯例）：真实 runChatLoop +
// 假 LLM（只 mock 进程 / 网络边界），每次 chatStream 调用把 (messages, tools)
// 记进 captured。三轮结构：第一轮 LLM 返回 compact 内联工具调用把回合衔接到下一轮
// （无可压历史 → 回执失败但不中止、扣 1 次预算），generator 结束前 emit steer
// ——下一轮循环顶部 drain 消费，与生产里「工具执行期间到达的插话」同一时序。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { LLMMessage, LLMToolDef, StreamDelta } from '../../src/main/agent/llm-provider';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

// 执行者探针的 DB 边界打桩：runChatLoop 每回合开跑经 resolveRuntimeRoles →
// hasActiveBoardTask → listTasks，本文件无 DB——先例 runtime-entry-steer.test.ts
// 注意：vi.mock 会被 hoist 到 import 之前——工厂体内经动态 import 取工厂函数
//（工厂执行时机在模块图解析期，不依赖本文件静态 import 的初始化顺序）
vi.mock('../../src/main/storage/tasks/repo', async (importOriginal) => {
  const { stubExecutorProbeTasksRepo } = await import('./stub-executor-probe');
  return stubExecutorProbeTasksRepo(importOriginal);
});

import { createLLMProvider } from '../../src/main/agent/llm-provider';
import {
  runChatLoop,
  __setStreamRetryDelaysForTest,
  type RuntimeContext,
} from '../../src/main/agent/runtime-entry';
import { buildSteerRespondHint } from '../../src/main/agent/prompt-hints';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import type { RebuiltTurn } from '../../src/main/agent/turn-reconstructor';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import { emitChildIpcMessage } from './child-ipc-sim';

/** 流 id：runChatLoop 第 8 参（覆盖值）与 ctx.streamSessionId 同值（生产里两处恒相等） */
const SSI = 's-respond';
const ROOM = '!room:respond';

/** 设计稿「回应轮指令（系统消息追加段）」引用块原文——文案锁的期望值（逐字） */
const SPEC_RESPOND_HINT =
  '【用户插话】用户在你执行任务期间发来了消息（见对话中最近的 [用户中途补充]）。' +
  '本轮不提供工具：请直接用正文回应——是问题就回答，是指令或补充就用一两句话确认你的理解和接下来的做法（不认同就说明理由）。' +
  '不要总结整个任务，不要宣布任务完成；下一轮恢复工具后继续原任务。' +
  '只依据已掌握的信息作答，不确定的地方直说，并说明你接下来会核实。';

/**
 * 回应轮之后的续作提示（规格 R2 实施期修订）——回应压回上下文后再压这一条，使
 * 下一次请求以 user 消息收尾（不以 assistant 收尾：Anthropic 方言下那是 prefill，
 * 且显式提示对「答完就停」的模型更稳）。文案逐字。
 */
const STEER_RESPONDED_NOTICE =
  '[系统] 上述回应已发给用户，请继续完成原任务；用户插话里如有新要求，一并处理。';

/**
 * 标记工具：只进请求的 tools 列表（无对应模块，假 LLM 不会调）——「恢复工具」
 * 断言的是它回来了，而不是一个空数组占位。
 */
const MARKER_TOOL: LLMToolDef = {
  name: 'lookup',
  description: '测试标记工具',
  inputSchema: { type: 'object', properties: {} },
};

/** 带回应义务的插话（主进程 → 子进程 IPC 载荷；设计 R1：respond 仅在为 true 时携带） */
const respondSteer = (body: string): Record<string, unknown> => ({
  type: 'steer',
  streamSessionId: SSI,
  body,
  respond: true,
});

type Captured = { messages: LLMMessage[]; tools: LLMToolDef[] | undefined };
/** 每次 chatStream 调用的请求——下标 = 第几次 LLM 请求 − 1 */
const captured: Captured[] = [];
/** runChatLoop 经模块级 sendStreamChunk（= process.send）发出的全部 chunk */
const sentChunks: unknown[] = [];

/**
 * 每轮脚本（第 i 次 chatStream 调用弹第 i 条；用尽后回「(完)」+ stop 让回合收尾）
 *   - text：文本增量（未给则不产 text delta）
 *   - compact：回一个 compact 工具调用（内联工具，无需注册表）——把回合衔接到下一轮
 *   - error：生成前直接抛错（流中断脚本）
 *   - emits：done 之后、generator 结束前投递的子进程 IPC 消息（流式循环取下一项时
 *     执行）——早于 compact 的内联处理，由下一轮循环顶部的 drain 消费（与生产里
 *     工具执行期间到达的插话同一消费时序）
 */
type Round = { text?: string; compact?: boolean; error?: Error; emits?: unknown[] };
let script: Round[] = [];

function installScriptedProvider(): void {
  let call = 0;
  vi.mocked(createLLMProvider).mockReturnValue({
    chat: vi.fn(),
    chatStream: vi.fn(async function* (
      messages: LLMMessage[],
      tools: LLMToolDef[] | undefined,
    ): AsyncGenerator<StreamDelta> {
      captured.push({ messages: [...messages], tools });
      const step = script.shift() ?? { text: '(完)' };
      call++;
      if (step.error) throw step.error;
      if (step.text !== undefined) yield { type: 'text', content: step.text };
      if (step.compact) {
        yield {
          type: 'tool_use',
          toolCall: { id: `c${call}`, name: 'compact', arguments: {} },
        };
      }
      yield { type: 'done', finishReason: step.compact ? 'tool_use' : 'stop' };
      for (const msg of step.emits ?? []) emitChildIpcMessage(msg);
    }) as never,
  });
}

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
    // 0 = 窗口未知 → 不触发自动压缩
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

function makeContext(): RuntimeContext {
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
    tools: [MARKER_TOOL],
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
  };
}

// 模块级 stub：每个用例经 __setMemoryProviderForTest 注入——不注入会走默认
// SQLiteMemoryProvider 读宿主真实 ~/.momo-studio/state.db（库表随迁移版本漂移
// 即炸，且存在污染真实用户数据的隐患）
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

// === 断言小工具 ===

function chunkType(chunk: unknown): unknown {
  return typeof chunk === 'object' && chunk !== null
    ? (chunk as { type?: unknown }).type
    : undefined;
}

/** 按 type 过滤 sentChunks */
function chunksOf(type: string): Array<Record<string, unknown>> {
  return sentChunks.filter((c): c is Record<string, unknown> => chunkType(c) === type);
}

/** 每次 LLM 请求是否未带 tools（true = 该次请求 tools === undefined） */
const toolsWithheld = (): boolean[] => captured.map((c) => c.tools === undefined);

/** 恢复工具的请求：tools 是数组，且带着标记工具 */
function expectToolsRestored(index: number): void {
  expect(Array.isArray(captured[index]!.tools)).toBe(true);
  expect(captured[index]!.tools).toContainEqual(MARKER_TOOL);
}

/** 回合只在最后结束一次（end chunk 恰 1 个）并返回其 finishReason */
function expectSingleEnd(): string {
  const ends = chunksOf('end');
  expect(ends).toHaveLength(1);
  return ends[0]!.finishReason as string;
}

describe('runChatLoop 用户插话回应轮（R2 / R3）', () => {
  const originalSend = process.send;

  beforeEach(() => {
    captured.length = 0;
    sentChunks.length = 0;
    script = [];
    vi.mocked(createLLMProvider).mockReset();
    installScriptedProvider();
    __setMemoryProviderForTest(stubProvider);
    // 真实 Node 的 process.send 读 this.connected——裸调用即崩，桩同样校验绑定
    process.send = function (this: unknown, msg: unknown): boolean {
      if (this !== process) throw new Error('process.send 丢失 this 绑定');
      sentChunks.push(msg);
      return true;
    } as NonNullable<typeof process.send>;
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
    // 流中断重试用例改过退避——无条件还原缺省值（用例中途失败也不外泄）
    __setStreamRetryDelaysForTest([2_000, 8_000, 30_000]);
  });

  it('读到带 respond 的插话 → R2 无 tools + system 带回应指令；R3 恢复 tools 且上下文含回应（INV-R1 / INV-R2）', async () => {
    script = [
      { text: '先查一下', compact: true, emits: [respondSteer('现在起了哪些服务？')] },
      { text: '现在跑着 gateway 8000 和 FC 8011' },
      { text: '继续排查' },
    ];
    await runChatLoop(ROOM, '初始任务', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    expect(captured).toHaveLength(3);
    // INV-R1：读到插话后的第一次 LLM 请求不带 tools
    expect(captured[1]!.tools).toBeUndefined();
    // system：mandate 段之后追加回应指令（文案逐字、自成尾段）
    const sys = captured[1]!.messages[0]!.content;
    expect(sys).toContain('本轮用户授权');
    expect(sys.endsWith(`\n\n${SPEC_RESPOND_HINT}`)).toBe(true);
    // INV-R2：回应轮返回后回合不结束，下一次请求恢复 tools、回应指令撤下
    expectToolsRestored(2);
    expect(captured[2]!.messages[0]!.content).not.toContain('【用户插话】');
    // 回应压回上下文，紧跟在插话 user 消息之后；其后是续作提示——下一次请求
    // 以 user 消息收尾（不以 assistant 收尾），提示是最后一条
    const r3 = captured[2]!.messages;
    const steerIdx = r3.findIndex(
      (m) => m.role === 'user' && m.content.endsWith('[用户中途补充] 现在起了哪些服务？'),
    );
    expect(steerIdx).toBeGreaterThan(-1);
    expect(r3[steerIdx + 1]).toEqual({ role: 'assistant', content: '现在跑着 gateway 8000 和 FC 8011' });
    expect(r3[steerIdx + 2]).toEqual({ role: 'user', content: STEER_RESPONDED_NOTICE });
    expect(r3).toHaveLength(steerIdx + 3);
    // 回合只在最后结束一次
    expect(expectSingleEnd()).toBe('stop');
  });

  it('R3 强制换行：R1 只有 compact（无文本）→ drain 仍发 message_roll，且排在回应文本之前', async () => {
    script = [
      { compact: true, emits: [respondSteer('现在起了哪些服务？')] },
      { text: '现在跑着 gateway 8000 和 FC 8011' },
      { text: '继续排查' },
    ];
    await runChatLoop(ROOM, '初始任务', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    // 无新文本也换行（R3：队列里有 respond 项时不看 hasNewTextSinceLastRoll）；
    // 回应轮之后的 drain 不再发生——全程恰 1 次
    expect(chunksOf('message_roll')).toHaveLength(1);
    const rollIdx = sentChunks.findIndex((c) => chunkType(c) === 'message_roll');
    const responseIdx = sentChunks.findIndex(
      (c) =>
        chunkType(c) === 'text' &&
        typeof (c as { delta?: unknown }).delta === 'string' &&
        (c as { delta: string }).delta.includes('现在跑着 gateway 8000'),
    );
    expect(rollIdx).toBeGreaterThanOrEqual(0);
    expect(responseIdx).toBeGreaterThan(rollIdx);
  });

  it('回应轮多回 tool_calls → 丢弃不执行、不重试；下一轮恢复工具', async () => {
    script = [
      { text: '先查一下', compact: true, emits: [respondSteer('现在起了哪些服务？')] },
      { text: '现在跑着 gateway 8000 和 FC 8011', compact: true },
      { text: '继续排查' },
    ];
    await runChatLoop(ROOM, '初始任务', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    // 全程只有 R1 那次 compact（c1）的 tool_call / tool_result——回应轮多回的
    // compact（c2）没有执行
    expect(chunksOf('tool_call').map((c) => c.callId)).toEqual(['c1']);
    expect(chunksOf('tool_result').map((c) => c.callId)).toEqual(['c1']);
    // 不重试：第 3 次请求即恢复工具
    expect(captured).toHaveLength(3);
    expectToolsRestored(2);
    // assistant 消息只保留正文（无 toolCalls）、没有孤儿 tool 结果
    const r3 = captured[2]!.messages;
    expect(r3).toContainEqual({ role: 'assistant', content: '现在跑着 gateway 8000 和 FC 8011' });
    expect(r3.some((m) => m.role === 'tool' && m.toolCallId === 'c2')).toBe(false);
    expect(expectSingleEnd()).toBe('stop');
  });

  it('回应轮空回应（只有 done stop）→ 不 push、清标记继续：共 3 次 LLM、end 恰 1 个', async () => {
    script = [
      { text: '先查一下', compact: true, emits: [respondSteer('现在起了哪些服务？')] },
      {}, // 只有 done stop
      { text: '继续排查' },
    ];
    await runChatLoop(ROOM, '初始任务', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    expect(captured).toHaveLength(3);
    expect(toolsWithheld()).toEqual([false, true, false]);
    // 空回应不压回上下文（无空 assistant 占位）；插话仍在上下文里
    const r3 = captured[2]!.messages;
    expect(r3.some((m) => m.role === 'assistant' && m.content === '')).toBe(false);
    expect(
      r3.filter((m) => m.role === 'user' && m.content.startsWith('[用户中途补充]')),
    ).toHaveLength(1);
    // 空回应也压续作提示：它是最后一条，紧跟在插话之后（中间没有 assistant）
    expect(r3.slice(-2)).toEqual([
      { role: 'user', content: '[用户中途补充] 现在起了哪些服务？' },
      { role: 'user', content: STEER_RESPONDED_NOTICE },
    ]);
    expect(expectSingleEnd()).toBe('stop');
  });

  it('同一等待期两条 respond → 合成一次回应轮（只有第 2 次请求无 tools）', async () => {
    script = [
      {
        text: '先查一下',
        compact: true,
        emits: [respondSteer('现在起了哪些服务？'), respondSteer('日志在哪？')],
      },
      { text: '跑着 gateway 和 FC；日志在 /var/log/app.log' },
      { text: '继续排查' },
    ];
    await runChatLoop(ROOM, '初始任务', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    expect(captured).toHaveLength(3);
    expect(toolsWithheld()).toEqual([false, true, false]);
    // 两条插话按到达顺序都在回应轮的上下文里
    const steers = captured[1]!.messages.filter(
      (m) => m.role === 'user' && m.content.startsWith('[用户中途补充]'),
    );
    expect(steers.map((m) => m.content)).toEqual([
      '[用户中途补充] 现在起了哪些服务？',
      '[用户中途补充] 日志在哪？',
    ]);
  });

  it('回应轮进行中再来一条 → 本轮照常收尾，下一条再回应一轮（第 2、3 次请求都无 tools）', async () => {
    script = [
      { text: '先查一下', compact: true, emits: [respondSteer('现在起了哪些服务？')] },
      { text: '现在跑着 gateway 8000 和 FC 8011', emits: [respondSteer('日志在哪？')] },
      { text: '日志在 /var/log/app.log' },
      { text: '继续排查' },
    ];
    await runChatLoop(ROOM, '初始任务', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    expect(captured).toHaveLength(4);
    expect(toolsWithheld()).toEqual([false, true, true, false]);
    expectToolsRestored(3);
    // 两条回应各压回上下文，且各自落在对应插话之后；每次回应之后跟一条续作提示
    expect(captured[3]!.messages.slice(-6)).toEqual([
      { role: 'user', content: '[用户中途补充] 现在起了哪些服务？' },
      { role: 'assistant', content: '现在跑着 gateway 8000 和 FC 8011' },
      { role: 'user', content: STEER_RESPONDED_NOTICE },
      { role: 'user', content: '[用户中途补充] 日志在哪？' },
      { role: 'assistant', content: '日志在 /var/log/app.log' },
      { role: 'user', content: STEER_RESPONDED_NOTICE },
    ]);
  });

  it('回应轮流中断重试：重发的那次请求仍无 tools', async () => {
    __setStreamRetryDelaysForTest([0, 0, 0]);
    script = [
      { text: '先查一下', compact: true, emits: [respondSteer('现在起了哪些服务？')] },
      { error: new Error('terminated') },
      { text: '现在跑着 gateway 8000 和 FC 8011' },
      { text: '继续排查' },
    ];
    await runChatLoop(ROOM, '初始任务', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    // 4 次请求：R1 / 回应轮首发（中断）/ 回应轮重发 / 恢复工具
    expect(captured).toHaveLength(4);
    expect(toolsWithheld()).toEqual([false, true, true, false]);
    // 重发请求的 system 仍带回应指令；被掐的半截没留——回应原样压回上下文
    expect(captured[2]!.messages[0]!.content.endsWith(`\n\n${SPEC_RESPOND_HINT}`)).toBe(true);
    expect(captured[3]!.messages).toContainEqual({
      role: 'assistant',
      content: '现在跑着 gateway 8000 和 FC 8011',
    });
    expect(expectSingleEnd()).toBe('stop');
  });

  it('预算耗尽：回应轮照常（与预算耗尽同一出口），回合最终按 budget_exhausted 收尾', async () => {
    script = [
      { text: '先查一下', compact: true, emits: [respondSteer('现在起了哪些服务？')] },
      { text: '现在跑着 gateway 8000 和 FC 8011' },
      { text: '继续排查' },
    ];
    await runChatLoop(
      ROOM, '初始任务', makeConfig({ maxToolCalls: 1 }), makeContext(), undefined, undefined, undefined, SSI,
    );

    // compact 扣完预算（1 → 0）：回应轮的请求无 tools、上下文含插话、system 带回应指令
    expect(captured).toHaveLength(3);
    expect(captured[1]!.tools).toBeUndefined();
    expect(JSON.stringify(captured[1]!.messages)).toContain('[用户中途补充] 现在起了哪些服务？');
    expect(captured[1]!.messages[0]!.content.endsWith(`\n\n${SPEC_RESPOND_HINT}`)).toBe(true);
    // 回应轮不扣预算、回合不在回应轮结束——回应压回上下文，终文按预算耗尽收尾
    expect(captured[2]!.messages).toContainEqual({
      role: 'assistant',
      content: '现在跑着 gateway 8000 和 FC 8011',
    });
    expect(expectSingleEnd()).toBe('budget_exhausted');
  });

  it('回应轮不扣工具预算：预算 2 → compact 后剩 1，回应轮之后的请求仍带工具、回合按 stop 收尾', async () => {
    script = [
      { text: '先查一下', compact: true, emits: [respondSteer('现在起了哪些服务？')] },
      { text: '现在跑着 gateway 8000 和 FC 8011' },
      { text: '继续排查' },
    ];
    await runChatLoop(
      ROOM, '初始任务', makeConfig({ maxToolCalls: 2 }), makeContext(), undefined, undefined, undefined, SSI,
    );

    // 回应轮没有工具调用、不扣预算：第 3 次请求预算仍剩 1——工具已恢复、不按预算耗尽收尾
    expect(captured).toHaveLength(3);
    expect(toolsWithheld()).toEqual([false, true, false]);
    expectToolsRestored(2);
    expect(expectSingleEnd()).toBe('stop');
  });

  it('回应指令文案与设计稿引用块逐字相等', () => {
    expect(buildSteerRespondHint()).toBe(SPEC_RESPOND_HINT);
  });

  /**
   * INV-R5 公共骨架：不带 respond 的 steer 照常注入（R2 的上下文含它），但三次
   * 请求都带 tools、system 不带回应指令。R2 再回一个 compact 把回合衔接到 R3。
   */
  async function expectNoRespondRound(steer: Record<string, unknown>): Promise<void> {
    script = [
      { text: '先查一下', compact: true, emits: [steer] },
      { text: '先处理补充', compact: true },
      { text: '继续排查' },
    ];
    await runChatLoop(ROOM, '初始任务', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    expect(captured).toHaveLength(3);
    expect(toolsWithheld()).toEqual([false, false, false]);
    expect(JSON.stringify(captured[1]!.messages)).toContain('[用户中途补充]');
    expect(captured[1]!.messages[0]!.content).not.toContain('【用户插话】');
  }

  it('不带 respond 的裸 steer → 无回应轮（三次请求都带 tools）', async () => {
    await expectNoRespondRound({ type: 'steer', streamSessionId: SSI, body: '现在起了哪些服务？' });
  });

  it('不带 respond 的裁决注入 → 无回应轮（INV-R5）', async () => {
    await expectNoRespondRound({
      type: 'steer',
      streamSessionId: SSI,
      body: '【需裁决】任务链 X：JWT 与 session 二选一',
      injectKind: 'adjudication',
    });
  });

  it('不带 respond 的周期超时聚合 → 无回应轮（INV-R5）', async () => {
    // 真实载荷形状（cycle-lifecycle.ts 聚合注入）：injectKind='user_note' + cycleEnded
    await expectNoRespondRound({
      type: 'steer',
      streamSessionId: SSI,
      body: '【周期结束】本对话周期已达硬超时上限，已自动结束。被中止链的等待已以 cycle_ended 标记回填——请基于当前已收回的结果聚合收尾，输出阶段性总结。',
      injectKind: 'user_note',
      cycleEnded: 'timeout',
    });
  });
});

// === 回合末不收工（R4 / INV-R3）=====================================================
//
// 与上一段共用文件级夹具（captured / sentChunks / script / 假 LLM）。时序上的
// 关键差别：插话在 generator 结束前（done 之后）emit、本轮 drain 已经跑过——回合
// 结束判定时它还躺在队列里，考的是「回合末不收工」那道判定，而不是回应轮本身。
// vitest 的 hooks 按 describe 作用域生效、不跨 describe 继承；既有 describe 不动，
// 这里按同款装配一份。

describe('runChatLoop 回合末不收工（R4 / INV-R3）', () => {
  const originalSend = process.send;

  beforeEach(() => {
    captured.length = 0;
    sentChunks.length = 0;
    script = [];
    vi.mocked(createLLMProvider).mockReset();
    installScriptedProvider();
    __setMemoryProviderForTest(stubProvider);
    // 真实 Node 的 process.send 读 this.connected——裸调用即崩，桩同样校验绑定
    process.send = function (this: unknown, msg: unknown): boolean {
      if (this !== process) throw new Error('process.send 丢失 this 绑定');
      sentChunks.push(msg);
      return true;
    } as NonNullable<typeof process.send>;
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
    // 本段不改退避——无条件还原缺省值，防上一段的流中断用例中途失败时外泄
    __setStreamRetryDelaysForTest([2_000, 8_000, 30_000]);
  });

  it('回合末仍有未回应的插话 → 不收工：终文压回上下文、下一轮是回应轮', async () => {
    script = [
      // R1 正在写最后一段时到达插话：generator 结束前 emit，回合结束判定时队列里只有它
      { text: '排查完成', emits: [respondSteer('现在起了哪些服务？')] },
      { text: '现在跑着 gateway 8000 和 FC 8011' },
      { text: '继续排查' },
    ];
    await runChatLoop(ROOM, '初始任务', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    // R1 → 回合末不收工 → R2（回应轮）→ R3（恢复工具后收尾）：LLM 共 3 次
    expect(captured).toHaveLength(3);
    // R2 是回应轮：请求不带 tools；终文「排查完成」已压回上下文、插话在其后
    expect(captured[1]!.tools).toBeUndefined();
    const r2 = captured[1]!.messages;
    expect(r2).toContainEqual({ role: 'assistant', content: '排查完成' });
    const steerIdx = r2.findIndex(
      (m) => m.role === 'user' && m.content === '[用户中途补充] 现在起了哪些服务？',
    );
    expect(steerIdx).toBeGreaterThan(-1);
    // 终文在前、插话紧随其后——回应轮的请求以这条 user 消息收尾
    expect(r2[steerIdx - 1]).toEqual({ role: 'assistant', content: '排查完成' });
    expect(r2).toHaveLength(steerIdx + 1);
    expect(toolsWithheld()).toEqual([false, true, false]);
    // 回合只在最后结束一次（R1 之后没有提前发 end）
    expect(expectSingleEnd()).toBe('stop');
  });

  it('静默回合末仍有未回应的插话 → 不压空正文的 assistant、照常再走回应轮', async () => {
    script = [
      // 只有 done stop：无正文无工具（叫起回合的常见形态）
      { emits: [respondSteer('进度如何？')] },
      { text: '还在排查，gateway 已起' },
      { text: '继续排查' },
    ];
    // turnKind 是 runChatLoop 的末位参数（第 12 参）：stats / parent / signal /
    // SSI / resumeTurn / historyPrefix / imageTurn 在前
    await runChatLoop(
      ROOM, '收尾提醒', makeConfig(), makeContext(),
      undefined, undefined, undefined, SSI, undefined, undefined, undefined, 'wake',
    );

    expect(captured).toHaveLength(3);
    expect(captured[1]!.tools).toBeUndefined();
    // 静默回合不 push 空正文的 assistant（与回执的 C11 守卫同体）；插话照常进上下文
    expect(
      captured[1]!.messages.some(
        (m) => m.role === 'assistant' && (m.content === '' || m.content === undefined),
      ),
    ).toBe(false);
    expect(captured[1]!.messages).toContainEqual({ role: 'user', content: '[用户中途补充] 进度如何？' });
    expect(expectSingleEnd()).toBe('stop');
  });

  it('不带 respond 的裸 steer 在回合末 → 不触发：LLM 只调用 1 次、end 恰 1 个（旧行为）', async () => {
    script = [
      { text: '排查完成', emits: [{ type: 'steer', streamSessionId: SSI, body: '顺便看看日志' }] },
    ];
    await runChatLoop(ROOM, '初始任务', makeConfig(), makeContext(), undefined, undefined, undefined, SSI);

    // 09-08 §5.4：最后一轮自然结束后未消费的补充留在会话历史，不重派发——
    // 脚本只给 1 轮，若多走一轮假 LLM 会回「(完)」、captured 变 2
    expect(captured).toHaveLength(1);
    expect(expectSingleEnd()).toBe('stop');
  });

  it('续跑首轮重放带 respond 的插话 → 首个请求即回应轮，start 后第一个业务 chunk 是 message_roll', async () => {
    script = [
      { text: '先回答：gateway 在 8000' },
      { text: '继续原任务' },
    ];
    const resumeTurn: RebuiltTurn = {
      messages: [{ role: 'user', content: '原始指令' }],
      toolCallsUsed: 0,
      steers: [{ body: '先回答我', respond: true }],
      degenerate: false,
    };
    await runChatLoop(
      ROOM, '原始指令', makeConfig(), makeContext(),
      undefined, undefined, undefined, SSI, resumeTurn,
    );

    expect(captured).toHaveLength(2);
    expect(captured[0]!.tools).toBeUndefined();
    expect(captured[0]!.messages).toContainEqual({ role: 'user', content: '[用户中途补充] 先回答我' });
    // 第一个业务 chunk（start 之后、任何 text / tool_call 之前）是 message_roll：
    // 续跑首轮的 drain 开头必然先换行（R3——队列里有 respond 项，不看有没有新文本）
    const startIdx = sentChunks.findIndex((c) => chunkType(c) === 'start');
    expect(startIdx).toBe(0);
    expect(sentChunks[startIdx + 1]).toEqual({ type: 'message_roll', streamSessionId: SSI });
    expect(expectSingleEnd()).toBe('stop');
  });
});
