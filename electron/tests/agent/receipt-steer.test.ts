// electron/tests/agent/receipt-steer.test.ts
//
// 回执注入（设计 2026-11-26-autonomous-leader-continuous-reply §6.8 忙时注入 +
// D19 已读确认 + §6.7 叫起回合 D9 安静收工）——子进程侧接收与消费的回归锁：
//   ① 回执注入以「子 agent 已返回」标签进入上下文，读入即回已读确认
//     （io.momo-studio.receipt_read，content = { task_id, round }）
//   ② forceRoll：没有新文本也先滚动（旧行定格，回执行落新行——INV-6）
//   ③ 回合正要结束时队列里仍有回执 → 不结束再走一轮；本轮终文先压回上下文
//     （守卫拦截分支同款——不压则终文从后续请求消失）
//   ④ 需裁决回执注入打断 wait_chains 挂起等待（真实 runChatLoop 驱动——
//     resolveCycleInject 唯一调用点是 runChatLoop 注册的 abortListener，
//     循环外直调 executeWaitChains 没有东西能打断它）
//   ⑤ 叫起回合（turnKind='wake'）安静收工：无文本无工具 → 终文空串
//   ⑥ 注入路径追扣子链工具用量（回执按 toolCallsUsed 追扣预算——AL-R14 起
//     不分状态；派发段预扣与回执追扣同一处账）
//   ⑦ 两条回执（completed + failed）先后注入：都进上下文、各自成行，互不吞并
//   ⑧ 载荷形状校验：不合法回执不入队、不发已读确认、记 warn 留痕
//     （主进程按未读补投兜底——宁重投不误读）
//   ⑨ Task 5 修复轮（0c869ef0）四条补锁：并行双链各扣各的（均分重建）/
//     AL-R14 failed 回执同扣 / AL-R15 completed 回执解除在册等待 /
//     I-4b 注入清除本地在途
//   ⑩ Task 13 补锁：空 / 非字符串正文两格形状门（L4——空正文照常注入并回
//     已读；非字符串整条被 typeof 门忽略）与 AL-R15 的 failed 变体（L31——
//     解除在册等待不分状态，completed / needs_input 见 ④⑨，cancelled 见 L33）
//   ⑪ Task 13 三段补锁：预算追扣的方向分辨（L34「=」锁——第 3 轮 2 工具把
//     追扣后余量恰好耗到 0，「多扣」红在第 4 轮请求长度断言、「少扣」红在其
//     finishReason 断言；L35——发生过非零追扣而余量为正的回合收尾必为 stop，
//     误报 budget_exhausted 红在该断言；L37——追扣后余量为正的下一轮请求
//     仍带 tools 且内容断言锁到 wait_chains 在场（13-D1b 起，L39 加固为与
//     第 1 轮逐字相等的完整工具面），「追扣后即便余量 > 0 也不传 tools」与
//     「追扣后只保留 wait_chains」两种变异红在该断言）
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 repo；runChatLoop /
// executeDispatch（派出即返回）/ handleTaskReply 全走真实实现；mock 只落
// 进程边界（process.send / llm-provider / electron BrowserWindow）。
// llm-provider 的 mockReturnValue 以 as never 逃逸完整 LLMProvider 形状检查
// （chatStream 是生成器桩；yield 的 delta 仍是真实 StreamDelta 形状）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（cycle-inject.test.ts 同款）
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
import { insertMessage } from '../../src/main/storage/messages/repo';
import {
  executeDispatch,
  handleCycleContextIpc,
  __localInFlightForTest,
  __pendingWaitCountForTest,
  __resetCycleStateForTest,
} from '../../src/main/agent/dispatch-wait';
import { RECEIPT_READ_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { __resetCycleInjectForTest } from '../../src/main/agent/router-service';
import { __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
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
} from '../../src/main/memory';
import { emitChildIpcMessage } from './child-ipc-sim';
import type { WaitChainsResult } from '../../src/main/agent/dispatch-wait';

// === 共享夹具（cycle-inject.test.ts / wait-chains.test.ts 同款） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-receipt-steer-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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

function makeMainConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return makeConfig({ isLeader: true, ...overrides });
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

/** 已发出的内部事件（dispatch / receipt_read 等） */
function internalEvents(): InternalEventMsg[] {
  return sentEvents;
}

/** 已发出的 dispatch 内部事件 content（按发出顺序） */
function dispatchContents(): Array<Record<string, unknown>> {
  return sentEvents
    .filter((e) => e.eventType === 'io.momo-studio.dispatch')
    .map((e) => e.content);
}

const sentChunks: unknown[] = [];

function endChunks(): Array<{ finishReason?: string }> {
  return sentChunks.filter((c) => (c as { type?: string }).type === 'end') as Array<{
    finishReason?: string;
  }>;
}

function steerChunks(): Array<{ body?: string; receipt?: Record<string, unknown> }> {
  return sentChunks.filter((c) => (c as { type?: string }).type === 'steer') as Array<{
    body?: string;
    receipt?: Record<string, unknown>;
  }>;
}

/** runChatLoop 测试用 ctx（工具面含 read_file / 编排工具 + 权限放行） */
function makeLoopContext(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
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

/** 读取 chatStream 各轮调用的 tools 实参（第 2 参——L37 追扣后余量为正仍带工具的锁） */
function chatStreamToolsArgs(): Array<unknown> {
  const provider = vi.mocked(createLLMProvider).mock.results[0]!.value as {
    chatStream: ReturnType<typeof vi.fn>;
  };
  return provider.chatStream.mock.calls.map((call) => call[1]);
}

// === 轮次脚本助手 ===

interface RoundSpec {
  deltas: StreamDelta[];
  /** 本轮流开始前等待的门（测试体控制时序） */
  gate?: Promise<void>;
  /** 流末（最后一个 delta yield 后、generator 返回前）执行——本轮终文生成期的注入点 */
  emitAtEnd?: () => void;
}

/** 按 RoundSpec 序列 mock createLLMProvider（每轮一个 generator） */
function mockRounds(rounds: RoundSpec[]): void {
  let callIndex = 0;
  vi.mocked(createLLMProvider).mockReturnValue({
    chat: vi.fn(),
    chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
      const spec = rounds[Math.min(callIndex, rounds.length - 1)]!;
      callIndex++;
      if (spec.gate) await spec.gate;
      for (const d of spec.deltas) yield d;
      spec.emitAtEnd?.();
    }),
  } as never);
}

function text(content: string): StreamDelta {
  return { type: 'text', content };
}

function done(finishReason: 'stop' | 'tool_use'): StreamDelta {
  return { type: 'done', finishReason };
}

function toolUse(id: string, name: string, args: Record<string, unknown>): StreamDelta {
  return { type: 'tool_use', toolCall: { id, name, arguments: args } };
}

/** 注入一条回执 steer（主进程 → 子进程 IPC 真实形状，Task 5 接线的发送方载荷） */
function emitReceiptSteer(
  ssi: string,
  taskId: string,
  status: 'completed' | 'failed' | 'needs_input' | 'cancelled',
  body: string,
  extra?: { toolCallsUsed?: number; forceRoll?: true; round?: number },
): void {
  emitChildIpcMessage({
    type: 'steer',
    streamSessionId: ssi,
    body,
    injectKind: 'receipt',
    receipt: {
      taskId,
      round: extra?.round ?? 1,
      status,
      toolCallsUsed: extra?.toolCallsUsed ?? 0,
    },
    ...(extra?.forceRoll ? { forceRoll: true } : {}),
  });
}

/** 注入一条任意形状的 steer 载荷（载荷校验用例的畸形输入通道） */
function emitRawSteer(ssi: string, fields: Record<string, unknown>): void {
  emitChildIpcMessage({ type: 'steer', streamSessionId: ssi, body: 'x', ...fields });
}

/** 以给定选项启动顶层队长回合（parentStreamSessionId 缺省——历史重建真实路径） */
function runLoop(
  ssi: string,
  opts: { maxToolCalls?: number; turnKind?: 'wake' } = {},
): Promise<string> {
  return runChatLoop(
    sessChatId,
    '开工',
    makeMainConfig(opts.maxToolCalls !== undefined ? { maxToolCalls: opts.maxToolCalls } : {}),
    makeLoopContext(),
    undefined,
    undefined,
    undefined,
    ssi,
    undefined,
    undefined,
    undefined,
    opts.turnKind,
  );
}

describe('回执注入 / 已读确认 / 强制滚动 / 未读再走一轮 / 叫起回合', () => {
  beforeEach(() => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    process.env.AP_USER_DATA_DIR = tmpRoot;
    runMigrations();
    const db = getDb();
    db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
    for (const inst of ['inst-pm', 'inst-sub1', 'inst-sub2']) seedAgentInstance(inst);
    const sess = insertSession({ workspaceId: 'ws', title: 'receipt-steer' });
    addSessionMember(sess.id, 'inst-pm', true);
    addSessionMember(sess.id, 'inst-sub1', false);
    addSessionMember(sess.id, 'inst-sub2', false);
    sessChatId = sess.id;

    __resetCycleStateForTest();
    __resetDispatchRegistryForTest();
    __resetCycleInjectForTest();
    sentEvents.length = 0;
    sentChunks.length = 0;
    vi.useFakeTimers();
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest({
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
    });
    installSendInterceptor((msg) => sentChunks.push(msg));
  });

  afterEach(() => {
    vi.useRealTimers();
    process.send = originalSend;
    __resetMemoryProviderForTest();
    __resetCycleStateForTest();
    __resetDispatchRegistryForTest();
    __resetCycleInjectForTest();
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('回执注入以「子 agent 已返回」标签进入上下文并回已读确认', async () => {
    mockRounds([
      {
        deltas: [text('先做着'), done('stop')],
        emitAtEnd: () => emitReceiptSteer('ss-rc-1', 't-1', 'completed', 'R1', { toolCallsUsed: 3 }),
      },
      { deltas: [text('收到结果，继续'), done('stop')] },
    ]);
    const final = await runLoop('ss-rc-1');
    expect(final).toContain('收到结果，继续');
    expect(chatStreamMessages()).toHaveLength(2);
    // 标签精确形状：完成态 → [子 agent 已返回]（无 [用户中途补充] 前缀混用）
    expect(chatStreamMessages()[1]).toContainEqual({ role: 'user', content: '[子 agent 已返回] R1' });
    // D19 已读确认：读到即回，content = { task_id, round }
    expect(internalEvents()).toContainEqual(
      expect.objectContaining({
        eventType: RECEIPT_READ_EVENT_TYPE,
        content: { task_id: 't-1', round: 1 },
      }),
    );
    // 落库的 steer 事件带 receipt（历史重建同键去重与标签的输入）
    expect(steerChunks()).toContainEqual(
      expect.objectContaining({
        body: 'R1',
        receipt: { taskId: 't-1', round: 1, status: 'completed' },
      }),
    );
  });

  it('forceRoll：没有新文本也先滚动', async () => {
    mockRounds([
      {
        deltas: [toolUse('c1', 'read_file', { path: 'a.txt' }), done('tool_use')],
        // 注入点在首轮流末（工具游标执行前）——次轮 drain 前队列已含 forceRoll 项；
        // 本轮无任何文本输出（hasNewTextSinceLastRoll=false），滚动只能来自 forceRoll
        emitAtEnd: () =>
          emitReceiptSteer('ss-rc-2', 't-1', 'completed', 'R1', { forceRoll: true }),
      },
      { deltas: [text('读完了'), done('stop')] },
    ]);
    await runLoop('ss-rc-2');
    expect(sentChunks).toContainEqual(expect.objectContaining({ type: 'message_roll' }));
  });

  it('回合正要结束时收到回执注入：不结束，再走一轮；本轮终文先压回上下文', async () => {
    mockRounds([
      {
        deltas: [text('快说完了'), done('stop')],
        emitAtEnd: () => emitReceiptSteer('ss-rc-3', 't-1', 'completed', 'R1'),
      },
      { deltas: [text('收到回执，补充说明'), done('stop')] },
    ]);
    await runLoop('ss-rc-3');
    // 未带着未读回执结束：两次 LLM 请求
    expect(chatStreamMessages()).toHaveLength(2);
    const round2 = chatStreamMessages()[1]!;
    expect(round2).toContainEqual(
      expect.objectContaining({ role: 'user', content: '[子 agent 已返回] R1' }),
    );
    // continue 前本轮终文（assistant 消息）已压回 messages——否则刚生成的终文
    // 从后续请求的上下文里消失；且在回执 user 消息之前（时序正确）
    const finalIdx = round2.findIndex((m) => m.role === 'assistant' && m.content === '快说完了');
    const receiptIdx = round2.findIndex((m) => m.role === 'user' && m.content === '[子 agent 已返回] R1');
    expect(finalIdx).toBeGreaterThanOrEqual(0);
    expect(receiptIdx).toBeGreaterThan(finalIdx);
  });

  it('需裁决回执注入打断 wait_chains 等待（真实 runChatLoop 驱动）', async () => {
    const cfg = makeConfig();
    // 裸派发（不注册等待者）+ 链入周期链集——wait_chains 准入门 ② 的前提
    executeDispatch('ui', '要裁决的任务', cfg, 'ss-r-rc4', 'ss-pm-rc4', sessChatId);
    const taskId = dispatchContents()[0]!.task_id as string;
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1, taskIds: [taskId] });

    const cW = { id: 'cW', name: 'wait_chains', arguments: { taskIds: [taskId] } };
    mockRounds([
      { deltas: [toolUse(cW.id, cW.name, cW.arguments), done('tool_use')] },
      { deltas: [text('已把裁决材料并入本轮'), done('stop')] },
    ]);
    const loopPromise = runLoop('ss-pm-rc4');
    // 首轮 LLM + wait_chains 注册等待挂起（微任务冲刷）
    await vi.advanceTimersByTimeAsync(0);
    expect(__pendingWaitCountForTest()).toBe(1);
    // 注入 needs_input 回执：先唤醒挂起等待批（injected 标记），再入队
    emitReceiptSteer('ss-pm-rc4', taskId, 'needs_input', '裁决材料');
    await vi.advanceTimersByTimeAsync(0);
    // F49（Task 13）有界断言（同 F41 三变体的写法）：解除变异下本断言先红，
    // 而非 loopPromise 挂到用例超时（15s，不可定位）
    expect(__pendingWaitCountForTest()).toBe(0);
    const final = await loopPromise;
    expect(final).toContain('已把裁决材料并入本轮');

    const round2 = chatStreamMessages()[1]!;
    // 等待以 injected 解除：工具结果 = WaitChainsResult JSON，body 含注入摘要
    const waitResultMsg = round2.find((m) => m.role === 'tool' && m.toolCallId === 'cW');
    expect(waitResultMsg).toBeDefined();
    const parsed = JSON.parse(waitResultMsg!.content) as WaitChainsResult;
    expect(parsed.done).toHaveLength(1);
    expect(parsed.done[0]).toMatchObject({ taskId, status: 'injected' });
    expect(parsed.done[0]!.body).toContain('裁决请求已注入');
    // 裁决材料同步进上下文：需裁决 → [子 agent 请求裁决] 标签
    expect(round2).toContainEqual({ role: 'user', content: '[子 agent 请求裁决] 裁决材料' });
  });

  it('叫起回合安静收工：没有文本也没有工具时终文为空串', async () => {
    mockRounds([{ deltas: [done('stop')] }]);
    const wakeFinal = await runLoop('ss-rc-5', { turnKind: 'wake' });
    expect(wakeFinal).toBe('');
    expect(wakeFinal).not.toContain('空回复');
    // 对照（变异另一半）：普通回合同样静默 → 既有「(空回复)」兜底不变
    mockRounds([{ deltas: [done('stop')] }]);
    const normalFinal = await runLoop('ss-rc-5b');
    expect(normalFinal).toBe('(空回复)');
  });

  it('注入路径追扣子链工具用量（completed 变体——追扣不分状态由下方 AL-R14 用例锁）', async () => {
    // 变体一：预算 10 = 派发预扣 1（余 9）+ 回执追扣 7（余 2）→ 第 3 个工具前耗尽
    mockRounds([
      {
        deltas: [toolUse('cD', 'dispatch:ui', { task: '子任务' }), done('tool_use')],
        emitAtEnd: () => emitReceiptSteer('ss-rc-6', 't-1', 'completed', 'R1', { toolCallsUsed: 7 }),
      },
      {
        deltas: [
          toolUse('cT1', 'read_file', { path: 'a.txt' }),
          toolUse('cT2', 'read_file', { path: 'b.txt' }),
          toolUse('cT3', 'read_file', { path: 'c.txt' }),
          done('tool_use'),
        ],
      },
      { deltas: [text('收尾'), done('stop')] },
    ]);
    await runLoop('ss-rc-6', { maxToolCalls: 10 });
    expect(endChunks().at(-1)!.finishReason).toBe('budget_exhausted');

    // 变体二：回执 toolCallsUsed=0 不追扣——余 9 走完 3 工具 + 终文 → stop
    vi.mocked(createLLMProvider).mockReset();
    mockRounds([
      {
        deltas: [toolUse('cD', 'dispatch:ui', { task: '子任务' }), done('tool_use')],
        emitAtEnd: () => emitReceiptSteer('ss-rc-6b', 't-1', 'completed', 'R1', { toolCallsUsed: 0 }),
      },
      {
        deltas: [
          toolUse('cT1', 'read_file', { path: 'a.txt' }),
          toolUse('cT2', 'read_file', { path: 'b.txt' }),
          toolUse('cT3', 'read_file', { path: 'c.txt' }),
          done('tool_use'),
        ],
      },
      { deltas: [text('收尾'), done('stop')] },
    ]);
    await runLoop('ss-rc-6b', { maxToolCalls: 10 });
    expect(endChunks().at(-1)!.finishReason).toBe('stop');
  });

  it('两条回执（completed + failed）先后注入：都进上下文、各自成行互不吞并，各回各的已读确认', async () => {
    mockRounds([
      {
        deltas: [text('开工'), done('stop')],
        emitAtEnd: () => {
          emitReceiptSteer('ss-rc-7', 't-1', 'completed', 'R1');
          emitReceiptSteer('ss-rc-7', 't-2', 'failed', 'R2 失败详情');
        },
      },
      { deltas: [text('两条都收到'), done('stop')] },
    ]);
    await runLoop('ss-rc-7');
    const round2 = chatStreamMessages()[1]!;
    // FIFO 各自成行：completed 与 failed 都以「子 agent 已返回」标签进上下文，
    // 不被后者吞并（合并成单条即此断言红）
    expect(round2).toContainEqual({ role: 'user', content: '[子 agent 已返回] R1' });
    expect(round2).toContainEqual({ role: 'user', content: '[子 agent 已返回] R2 失败详情' });
    expect(internalEvents()).toContainEqual(
      expect.objectContaining({
        eventType: RECEIPT_READ_EVENT_TYPE,
        content: { task_id: 't-1', round: 1 },
      }),
    );
    expect(internalEvents()).toContainEqual(
      expect.objectContaining({
        eventType: RECEIPT_READ_EVENT_TYPE,
        content: { task_id: 't-2', round: 1 },
      }),
    );
  });

  it('不合法回执载荷不入队、不发已读确认（主进程按未读补投兜底）', async () => {
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      mockRounds([
        {
          deltas: [text('干活'), done('stop')],
          emitAtEnd: () => {
            // 四种非法形态：缺 taskId / round 非正整数 / 非法状态 / toolCallsUsed 非有限非负
            emitRawSteer('ss-rc-8', {
              injectKind: 'receipt',
              receipt: { round: 1, status: 'completed', toolCallsUsed: 0 },
            });
            emitRawSteer('ss-rc-8', {
              injectKind: 'receipt',
              receipt: { taskId: 't-1', round: 0, status: 'completed', toolCallsUsed: 0 },
            });
            emitRawSteer('ss-rc-8', {
              injectKind: 'receipt',
              receipt: { taskId: 't-1', round: 1, status: 'weird', toolCallsUsed: 0 },
            });
            emitRawSteer('ss-rc-8', {
              injectKind: 'receipt',
              receipt: { taskId: 't-1', round: 1, status: 'completed', toolCallsUsed: -1 },
            });
          },
        },
        // F40（Task 13）：第二个 spec 不带 emitAtEnd——mockRounds 越轮重复末位
        // spec，只此一个 spec 时载荷校验回归（放行）会每轮重发同一批载荷：
        // 第 1 条被放行 → 注入 → 续轮 → 再重发，无限续轮饿死事件循环、15 秒
        // 超时到不了。终止 spec 让续轮停在第二轮：放行的载荷注入进上下文，
        // 下面的长度断言即在一条红线上失败（而非整文件挂死）
        { deltas: [text('收工'), done('stop')] },
      ]);
      const final = await runLoop('ss-rc-8');
      // 四条全部被拒：回合正常收工（1 次请求），无注入行、无已读确认
      expect(chatStreamMessages()).toHaveLength(1);
      expect(final).toContain('干活');
      expect(internalEvents().filter((e) => e.eventType === RECEIPT_READ_EVENT_TYPE)).toHaveLength(0);
      expect(steerChunks()).toHaveLength(0);
      // 每条非法载荷一条 warn 留痕（排查注入丢失的抓手）
      const warns = errSpy.mock.calls.filter((c) => String(c[0]).includes('回执注入载荷'));
      expect(warns).toHaveLength(4);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('不合法载荷不入队（drain 真实发生路径）：后续工具轮顶 drain 后仍零注入行、零已读确认', async () => {
    // L3（Task 13）收紧：上一条用例的回合在首轮即收工，「不入队」经由「回合数
    // 不变」间接体现。本用例让 drain 真实发生（首轮工具调用 → 第二轮顶 drain），
    // 非法载荷若被误入队会在 drain 时贴标签注入——注入行与已读确认直接红。
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      mockRounds([
        {
          deltas: [toolUse('cT', 'read_file', { path: 'a.txt' }), done('tool_use')],
          emitAtEnd: () => {
            emitRawSteer('ss-rc-8b', {
              injectKind: 'receipt',
              receipt: { round: 1, status: 'completed', toolCallsUsed: 0 }, // 缺 taskId——非法
            });
          },
        },
        { deltas: [text('工具轮后的终文'), done('stop')] },
      ]);
      const final = await runLoop('ss-rc-8b');
      expect(final).toContain('工具轮后的终文');
      // drain 已真实发生（第 2 轮请求存在）：误入队的载荷此刻必然已被消费
      expect(chatStreamMessages()).toHaveLength(2);
      // 零注入行（steer 事件）与零已读确认——「不入队」的直接断言
      expect(steerChunks()).toHaveLength(0);
      expect(internalEvents().filter((e) => e.eventType === RECEIPT_READ_EVENT_TYPE)).toHaveLength(0);
      // warn 留痕恰 1 条（校验拒绝即留痕，放行变异下为 0 → 同红）
      const warns = errSpy.mock.calls.filter((c) => String(c[0]).includes('回执注入载荷'));
      expect(warns).toHaveLength(1);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('回执正文为空串：不抛错，照常入队注入并回已读确认（正文空不拦注入）', async () => {
    // L4（Task 13）：空正文不是校验拒绝条件（形状校验只看 receipt 三键 +
    // toolCallsUsed）——注入行以「标签 + 空正文」形态进上下文，已读照回。
    mockRounds([
      {
        deltas: [text('干活'), done('stop')],
        emitAtEnd: () => emitReceiptSteer('ss-rc-13', 't-empty', 'completed', ''),
      },
      { deltas: [text('收到空正文回执'), done('stop')] },
    ]);
    const final = await runLoop('ss-rc-13');
    expect(final).toContain('收到空正文回执');
    expect(chatStreamMessages()).toHaveLength(2);
    // 注入行 = 标签 + 空正文（无异常兜底文案混入）
    expect(chatStreamMessages()[1]).toContainEqual({ role: 'user', content: '[子 agent 已返回] ' });
    // 已读确认照发（空正文不按未读补投）
    expect(internalEvents()).toContainEqual(
      expect.objectContaining({
        eventType: RECEIPT_READ_EVENT_TYPE,
        content: { task_id: 't-empty', round: 1 },
      }),
    );
  });

  it('回执正文非字符串：整条注入被 typeof 门忽略——零注入行、零已读、回合数不变', async () => {
    // L4（Task 13）：非字符串 body 连 steer 分支都不进（abortListener 的
    // typeof m.body === 'string' 门在 injectKind 判定之前）——不抛错、不注入、
    // 不回已读（主进程按未读补投），回合正常收工。第二个 spec 无 emitAtEnd：
    // mockRounds 越轮会重复末位 spec——若被误入队，重复注入将无限续轮（变异
    // 下以此形态红，而非挂死单轮断言）。
    mockRounds([
      {
        deltas: [text('干活'), done('stop')],
        emitAtEnd: () => {
          emitRawSteer('ss-rc-13b', {
            body: 123, // 非字符串正文（receipt 本身合法）
            injectKind: 'receipt',
            receipt: { taskId: 't-num', round: 1, status: 'completed', toolCallsUsed: 0 },
          });
        },
      },
      { deltas: [text('收工'), done('stop')] },
    ]);
    const final = await runLoop('ss-rc-13b');
    expect(final).toContain('干活');
    expect(chatStreamMessages()).toHaveLength(1);
    expect(steerChunks()).toHaveLength(0);
    expect(internalEvents().filter((e) => e.eventType === RECEIPT_READ_EVENT_TYPE)).toHaveLength(0);
  });

  it('D19 线协议形状钉死：receipt_read 事件类型字面量为 io.momo-studio.receipt_read', () => {
    // L5（Task 13）：既有用例以导入常量比较 eventType——常量改名测试照绿，
    // 线协议字面量本身无锁。子进程回给主进程的已读确认走 INTERNAL_EVENT_MSG
    // 信封 + 该 eventType，主进程 receipt-delivery 按字面量路由，漂移即全断。
    expect(RECEIPT_READ_EVENT_TYPE).toBe('io.momo-studio.receipt_read');
  });

  it('两条并行链的回执各扣各的（均分重建）：预算 10 = 预扣 2 + 追扣 3+4 = 余 1 → 恰好耗尽', async () => {
    // L6（Task 13）「=」锁收紧：第二轮只调 1 个工具，并断言其结果进入第 3 轮
    // 请求。旧 2 工具版只能判定「追扣后余量 ≤ 2」——「少扣 1」（3+4 误记
    // 3+3）时两工具后恰归 0，仍是 budget_exhausted（≥ 锁不红）。1 工具版把
    // 追扣后余量钉死在 1：正确行为下该工具执行后归 0 → 第 3 轮请求不带
    // tools、模型机械收尾（budget_exhausted）；任一追扣丢失或算术缩水则余量
    // ≥ 1 → 第 3 轮带 tools → 终文 stop，finishReason 断言即红。工具结果
    // 断言锁收尾 B 形态：预算归 0 前最后执行的工具，其结果必须先进入下一轮
    // 请求（模型先看到结果再机械收尾），而不是被掐断不呈现。
    // L8（Task 13）夹具保真：注入用真实链 id + 受控门时序——流末 emitAtEnd
    // 早于 dispatch 工具执行（taskId 尚未生成，旧静态 taskId 使 drain 的
    // clearLocalInFlight 空转）；round-2 门停靠点在派发之后、第 3 轮 drain
    // 之前，与生产「回执到达时链在途」一致。
    let releaseRound2!: () => void;
    const round2Gate = new Promise<void>((r) => {
      releaseRound2 = r;
    });
    mockRounds([
      {
        deltas: [
          toolUse('cD1', 'dispatch:ui', { task: '链一' }),
          toolUse('cD2', 'dispatch:fe', { task: '链二' }),
          done('tool_use'),
        ],
      },
      {
        deltas: [toolUse('cT1', 'read_file', { path: 'a.txt' }), done('tool_use')],
        gate: round2Gate,
      },
      { deltas: [text('收尾'), done('stop')] },
    ]);
    const loopPromise = runLoop('ss-rc-9', { maxToolCalls: 10 });
    // round-1 派发完成：真实链 id 已知（buildDispatchMessage 单点生成——
    // 夹具自证：两条链都真实派出，缺一后续追扣断言即失真）
    await vi.advanceTimersByTimeAsync(0);
    const ids = dispatchContents().map((c) => c.task_id as string);
    expect(ids).toHaveLength(2);
    emitReceiptSteer('ss-rc-9', ids[0]!, 'completed', '链一结果', { toolCallsUsed: 3 });
    emitReceiptSteer('ss-rc-9', ids[1]!, 'completed', '链二结果', { toolCallsUsed: 4 });
    releaseRound2();
    await loopPromise;
    expect(endChunks().at(-1)!.finishReason).toBe('budget_exhausted');
    // L6＝锁：第 3 轮请求存在，且 round-2 工具的结果在其中（收尾 B——预算
    // 归 0 后模型不带工具，先看到该工具结果再机械收尾）
    // F46（Task 13）：先断言第 3 轮请求存在——缺失时以断言失败呈现，而不是
    // 下方 [2]! 解引用抛 TypeError（断言消息丢失）
    expect(chatStreamMessages()).toHaveLength(3);
    const round3 = chatStreamMessages()[2]!;
    expect(round3).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: 'cT1' }));
  });

  it('AL-R14：failed 回执带 toolCallsUsed 同样追扣（用量不得凭空消失——不分状态）', async () => {
    // 预算 10：派发预扣 1（余 9）→ round-2 两个工具（余 7）→ 第 3 轮请求前
    // drain 追扣 failed 回执 7（余 0）→ 第 3 轮不带 tools 机械收尾。
    // 只认 completed 的旧口径下不追扣（余 7 → 第 3 轮带 tools → 终文 stop），
    // 断言 budget_exhausted 即红。
    // L8（Task 13）夹具保真：注入用真实链 id + 受控门时序（同 I-1 用例注——
    // 流末 emitAtEnd 早于 dispatch 工具执行，静态 taskId 使 clearLocalInFlight
    // 空转）。
    let releaseRound2!: () => void;
    const round2Gate = new Promise<void>((r) => {
      releaseRound2 = r;
    });
    mockRounds([
      { deltas: [toolUse('cD', 'dispatch:ui', { task: '子任务' }), done('tool_use')] },
      {
        deltas: [
          toolUse('cT1', 'read_file', { path: 'a.txt' }),
          toolUse('cT2', 'read_file', { path: 'b.txt' }),
          done('tool_use'),
        ],
        gate: round2Gate,
      },
      { deltas: [text('收尾'), done('stop')] },
    ]);
    const loopPromise = runLoop('ss-rc-10', { maxToolCalls: 10 });
    await vi.advanceTimersByTimeAsync(0);
    const chainId = dispatchContents()[0]!.task_id as string;
    // L8（Task 13）：动态 taskId 后本用例真实行使「注入清本地在途」链路——
    // 门内时点派发已完成（在途在位），drain 消费后必须清空；clearLocalInFlight
    // 删除的变异下，结束后仍含 chainId，收尾断言红（静态 't-1' 夹具下此链路
    // 空转、变异零红）
    expect(__localInFlightForTest()).toContain(chainId);
    emitReceiptSteer('ss-rc-10', chainId, 'failed', '失败详情', { toolCallsUsed: 7 });
    releaseRound2();
    await loopPromise;
    expect(__localInFlightForTest()).toHaveLength(0);
    expect(endChunks().at(-1)!.finishReason).toBe('budget_exhausted');
  });

  it('AL-R15：completed 回执注入同样解除 wait_chains 在册等待，回执行经注入呈现一次', async () => {
    const cfg = makeConfig();
    // 裸派发（不注册等待者）+ 链入周期链集——wait_chains 准入门 ② 的前提
    executeDispatch('ui', '已完成的任务', cfg, 'ss-r-rc11', 'ss-pm-rc11', sessChatId);
    const taskId = dispatchContents()[0]!.task_id as string;
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1, taskIds: [taskId] });

    const cW = { id: 'cW', name: 'wait_chains', arguments: { taskIds: [taskId] } };
    mockRounds([
      { deltas: [toolUse(cW.id, cW.name, cW.arguments), done('tool_use')] },
      { deltas: [text('结果已在手，继续推进'), done('stop')] },
    ]);
    const loopPromise = runLoop('ss-pm-rc11');
    // 首轮 LLM + wait_chains 注册等待挂起（微任务冲刷）
    await vi.advanceTimersByTimeAsync(0);
    expect(__pendingWaitCountForTest()).toBe(1);
    // 主进程只注入 completed 回执（不推 task-reply）——等待必须被注入解除，
    // 否则挂到无超时的周期语境里永不返回（AL-R15 裁定的悬挂面）
    emitReceiptSteer('ss-pm-rc11', taskId, 'completed', '结果A');
    await vi.advanceTimersByTimeAsync(0);
    // F41（Task 13）有界断言：注入冲刷后在册等待必须已清零——解除变异
    // （resolveCycleInject 不跑）下下方 loopPromise 会挂到用例超时（15s，
    // 不可定位），本断言让失败先落在一条确定的红线上（C9 同款写法）
    expect(__pendingWaitCountForTest()).toBe(0);
    const final = await loopPromise;
    expect(final).toContain('结果已在手，继续推进');

    const round2 = chatStreamMessages()[1]!;
    // 等待以 injected 解除（与裁决注入同一机制——不悬挂）
    const waitMsg = round2.find((m) => m.role === 'tool' && m.toolCallId === 'cW');
    expect(waitMsg).toBeDefined();
    const parsed = JSON.parse(waitMsg!.content) as WaitChainsResult;
    expect(parsed.done).toHaveLength(1);
    expect(parsed.done[0]).toMatchObject({ taskId, status: 'injected' });
    // 回执只经注入呈现一次：上下文得到 [子 agent 已返回] 行（不再是等待回执双份）
    expect(round2).toContainEqual({ role: 'user', content: '[子 agent 已返回] 结果A' });
  });

  it('AL-R15（不分状态）：failed 回执注入同样解除 wait_chains 在册等待', async () => {
    // L31（Task 13）：解除在册等待声称「不分状态」（AL-R15——任何状态的合法
    // 回执注入一律先 resolveCycleInject 再入队）。needs_input 变体见上方
    // 「需裁决回执注入打断 wait_chains」、completed 变体见上一条；本条补
    // failed 变体——只解除 needs_input 的旧口径下，failed 注入后本用例的
    // wait_chains 挂到无超时的周期语境里永不返回（用例超时即红）。
    const cfg = makeConfig();
    executeDispatch('ui', '会失败的任务', cfg, 'ss-r-rc14', 'ss-pm-rc14', sessChatId);
    const taskId = dispatchContents()[0]!.task_id as string;
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1, taskIds: [taskId] });

    const cW = { id: 'cW', name: 'wait_chains', arguments: { taskIds: [taskId] } };
    mockRounds([
      { deltas: [toolUse(cW.id, cW.name, cW.arguments), done('tool_use')] },
      { deltas: [text('失败结果已在手，继续推进'), done('stop')] },
    ]);
    const loopPromise = runLoop('ss-pm-rc14');
    await vi.advanceTimersByTimeAsync(0);
    expect(__pendingWaitCountForTest()).toBe(1);
    // 主进程只注入 failed 回执——等待必须被注入解除，回执进 round-2 上下文
    emitReceiptSteer('ss-pm-rc14', taskId, 'failed', '失败结果');
    await vi.advanceTimersByTimeAsync(0);
    // F41（Task 13）有界断言（同 completed 变体）：解除变异下本断言先红，
    // 而非 loopPromise 挂到用例超时
    expect(__pendingWaitCountForTest()).toBe(0);
    const final = await loopPromise;
    expect(final).toContain('失败结果已在手，继续推进');

    const round2 = chatStreamMessages()[1]!;
    // 等待以 injected 解除（不悬挂）
    const waitMsg = round2.find((m) => m.role === 'tool' && m.toolCallId === 'cW');
    expect(waitMsg).toBeDefined();
    const parsed = JSON.parse(waitMsg!.content) as WaitChainsResult;
    expect(parsed.done).toHaveLength(1);
    expect(parsed.done[0]).toMatchObject({ taskId, status: 'injected' });
    // failed 回执照常进上下文（终态 → 「子 agent 已返回」标签）
    expect(round2).toContainEqual({ role: 'user', content: '[子 agent 已返回] 失败结果' });
  });

  it('AL-R15（四态补全）：cancelled 回执注入同样解除 wait_chains 在册等待', async () => {
    // L33（Task 13）：解除在册等待声称四态不分家（AL-R15），但 cancelled 此前
    // 没有变体——把 resolveCycleInject 包进 if (receipt.status !== 'cancelled')
    // 后全量零红（缺口实证）。needs_input 见「需裁决回执注入打断 wait_chains」、
    // completed / failed 见上两条；本条补 cancelled 变体并用 F41 的有界断言
    // 写法：cancelled 门变异下 pendingWaitCount 恒 1，此处红线先于超时。
    const cfg = makeConfig();
    executeDispatch('ui', '被止损的任务', cfg, 'ss-r-rc15', 'ss-pm-rc15', sessChatId);
    const taskId = dispatchContents()[0]!.task_id as string;
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1, taskIds: [taskId] });

    const cW = { id: 'cW', name: 'wait_chains', arguments: { taskIds: [taskId] } };
    mockRounds([
      { deltas: [toolUse(cW.id, cW.name, cW.arguments), done('tool_use')] },
      { deltas: [text('止损结果已在手，继续推进'), done('stop')] },
    ]);
    const loopPromise = runLoop('ss-pm-rc15');
    await vi.advanceTimersByTimeAsync(0);
    expect(__pendingWaitCountForTest()).toBe(1);
    // 主进程只注入 cancelled 回执——等待必须被注入解除（四态不分家），
    // 回执进 round-2 上下文
    emitReceiptSteer('ss-pm-rc15', taskId, 'cancelled', '止损结果');
    await vi.advanceTimersByTimeAsync(0);
    // F41 有界断言：cancelled 被状态门挡掉（不解除等待）的变异下恒 1，
    // 本断言先红
    expect(__pendingWaitCountForTest()).toBe(0);
    const final = await loopPromise;
    expect(final).toContain('止损结果已在手，继续推进');

    const round2 = chatStreamMessages()[1]!;
    // 等待以 injected 解除（不悬挂）
    const waitMsg = round2.find((m) => m.role === 'tool' && m.toolCallId === 'cW');
    expect(waitMsg).toBeDefined();
    const parsed = JSON.parse(waitMsg!.content) as WaitChainsResult;
    expect(parsed.done).toHaveLength(1);
    expect(parsed.done[0]).toMatchObject({ taskId, status: 'injected' });
    // cancelled 回执照常进上下文（终态 → 「子 agent 已返回」标签——receipt-meta.ts 的 receiptInjectLabel 四态映射）
    expect(round2).toContainEqual({ role: 'user', content: '[子 agent 已返回] 止损结果' });
  });

  it('追扣后余量仍为正的变体：预算 12 = 预扣 2 + 1 工具 + 追扣 3+4 → 余 2 → 第 3 轮恰耗完', async () => {
    // L34（Task 13）：I-1 的「=」锁咬不到「多扣」方向——追扣 ×2（多扣）此前
    // 在全量下零红（runtime-entry 写明「预算也只记 drain 一处」，若将来到达
    // 点与 drain 各扣一次没有任何用例会红）；本变体收紧后该形态红在下方第 4
    // 轮请求长度断言，「少扣」方向也红在本变体的 finishReason 断言。
    // 修复环 1 收紧为「=」锁：第 3 轮调 2 个工具，把追扣后的余量恰好耗到 0——
    // 正确行为下两工具都执行、两个工具结果都进入第 4 轮请求（budget 归 0 后
    // 第 4 轮不带 tools，机械收尾 budget_exhausted）。变异「第一笔追扣多扣 1」
    // （余 9-8=1）：第 3 轮第 2 个工具执行前的预算检查（:2083）直接终止回合
    // ——不发第 4 轮请求，第 4 轮长度断言与两工具结果断言红；追扣 ×2（余
    // 9-14=-5）第 3 轮第 1 个工具前即终止，同样红。「少扣 / 丢追扣」（余量
    // >0）本变体同样分辨（少扣时第 4 轮带 tools → 模型正常收尾 stop，
    // finishReason 断言红）；「发生过非零追扣而余量为正就误报
    // budget_exhausted」由下方 L35 变体专锁（I-1 变体二的追扣为零，锁不到
    // 这个方向）。注入时序与 I-1 同款（受控门——round-2 流开始前
    // 停靠，派发已完成、真实链 id 在位）。
    let releaseRound2!: () => void;
    const round2Gate = new Promise<void>((r) => {
      releaseRound2 = r;
    });
    mockRounds([
      {
        deltas: [
          toolUse('cD1', 'dispatch:ui', { task: '链一' }),
          toolUse('cD2', 'dispatch:fe', { task: '链二' }),
          done('tool_use'),
        ],
      },
      { deltas: [toolUse('cT1', 'read_file', { path: 'a.txt' }), done('tool_use')], gate: round2Gate },
      {
        deltas: [
          toolUse('cT3a', 'read_file', { path: 'b.txt' }),
          toolUse('cT3b', 'read_file', { path: 'c.txt' }),
          done('tool_use'),
        ],
      },
      { deltas: [text('预算恰好用完，收尾'), done('stop')] },
    ]);
    const loopPromise = runLoop('ss-rc-16', { maxToolCalls: 12 });
    // round-1 派发完成：真实链 id 已知（buildDispatchMessage 单点生成）
    await vi.advanceTimersByTimeAsync(0);
    const ids = dispatchContents().map((c) => c.task_id as string);
    expect(ids).toHaveLength(2);
    emitReceiptSteer('ss-rc-16', ids[0]!, 'completed', '链一结果', { toolCallsUsed: 3 });
    emitReceiptSteer('ss-rc-16', ids[1]!, 'completed', '链二结果', { toolCallsUsed: 4 });
    releaseRound2();
    await loopPromise;
    // ＝锁：第 4 轮请求存在，且 round-3 两个工具的结果都在其中（两工具都
    // 真实执行、预算逐工具扣减 2→0）；第一笔追扣多扣 1 / 追扣 ×2 的变异下
    // 回合在第 3 轮工具执行前终止、第 4 轮请求不存在，长度断言先红
    expect(chatStreamMessages()).toHaveLength(4);
    const round4 = chatStreamMessages()[3]!;
    expect(round4).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: 'cT3a' }));
    expect(round4).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: 'cT3b' }));
    // 预算恰耗尽后的机械收尾（budgetRemaining=0 → 第 4 轮不带 tools →
    // budget_exhausted）：任一追扣丢失或算术缩水则余量 >0 → 第 4 轮带 tools
    // → 模型正常收尾 stop，此断言红（「少扣」方向的兜底分辨力）
    expect(endChunks().at(-1)!.finishReason).toBe('budget_exhausted');
  });

  it('L35：发生过非零追扣而余量仍为正 → 正常收尾 stop（误报 budget_exhausted 专锁）', async () => {
    // L35（Task 13）：L34 的「=」锁在算术上锁不了「余量为正」方向——
    // 「发生过追扣就误报 budget_exhausted」的回归在既有用例里零红：I-1 变体
    // 二的回执 toolCallsUsed=0（零追扣，其 stop 断言锁的是「无追扣」形态）、
    // L34 / L6 / AL-R14 的收尾本就预期 budget_exhausted。本变体补上窄锁：
    // 非零追扣（3+4）之后余量 2 > 0，第 3 轮文本收尾 → finishReason 必须是
    // stop。变异「收尾判定混入『发生过追扣』条件」（任何发生过追扣的回合都
    // 报 budget_exhausted）全文件仅本变体红。
    // 预算 12 = 预扣 2（双链派发）+ 1 工具 + 追扣 3+4 → 余 2。注入时序与
    // L34 / I-1 同款（受控门——round-2 流开始前停靠，派发已完成、真实链 id
    // 在位）。
    let releaseRound2!: () => void;
    const round2Gate = new Promise<void>((r) => {
      releaseRound2 = r;
    });
    mockRounds([
      {
        deltas: [
          toolUse('cD1', 'dispatch:ui', { task: '链一' }),
          toolUse('cD2', 'dispatch:fe', { task: '链二' }),
          done('tool_use'),
        ],
      },
      { deltas: [toolUse('cT1', 'read_file', { path: 'a.txt' }), done('tool_use')], gate: round2Gate },
      { deltas: [text('余量充足，正常收尾'), done('stop')] },
    ]);
    const loopPromise = runLoop('ss-rc-18', { maxToolCalls: 12 });
    // round-1 派发完成：真实链 id 已知（buildDispatchMessage 单点生成）
    await vi.advanceTimersByTimeAsync(0);
    const ids = dispatchContents().map((c) => c.task_id as string);
    expect(ids).toHaveLength(2);
    emitReceiptSteer('ss-rc-18', ids[0]!, 'completed', '链一结果', { toolCallsUsed: 3 });
    emitReceiptSteer('ss-rc-18', ids[1]!, 'completed', '链二结果', { toolCallsUsed: 4 });
    releaseRound2();
    await loopPromise;
    // 前提自证：只证明 drain 已消费两条回执（第 3 轮请求里两条回执行在场）
    // ——追扣本身在本夹具不可观测（「不追扣」变异下本用例照绿，该方向由
    // I-1 / L6 / AL-R14 / L34 锁着），注释只声明这里证明得了的部分
    expect(chatStreamMessages()).toHaveLength(3);
    const round3 = chatStreamMessages()[2]!;
    expect(round3).toContainEqual({ role: 'user', content: '[子 agent 已返回] 链一结果' });
    expect(round3).toContainEqual({ role: 'user', content: '[子 agent 已返回] 链二结果' });
    // 余量 2 > 0 → 正常收尾 stop：收尾判定混入「发生过追扣」的变异下此处
    // 变 budget_exhausted，即此断言红
    expect(endChunks().at(-1)!.finishReason).toBe('stop');
  });

  it('L37：发生过非零追扣而余量仍为正 → 下一轮请求仍带 tools（追扣不没收后续工具权）', async () => {
    // L37（13-C3b 必做）：「余量为正 → 下一轮仍带工具」此前全仓无锁——变异
    // 「发生过追扣后即便余量 > 0 也不传 tools」（runtime-entry 的 tools 三元
    // 判定混入追扣条件）下 electron 全量零红，后果是主 agent 被追扣过之后
    // 调不了任何工具（回执附注指路的 dispatch_followup 也无从调用）。夹具与
    // L35 同款起步（非零追扣 3+4 后余 2），扩展出第 3 轮 1 工具（余 1）与
    // 第 4 轮——断言第 4 轮请求的 tools 实参在场（chatStream 第 2 参）。
    // 变异下第 4 轮 tools 变 undefined 而 finishReason 仍是 stop（模型桩按
    // 脚本收尾）——只有 tools 实参断言能分辨。
    let releaseRound2!: () => void;
    const round2Gate = new Promise<void>((r) => {
      releaseRound2 = r;
    });
    mockRounds([
      {
        deltas: [
          toolUse('cD1', 'dispatch:ui', { task: '链一' }),
          toolUse('cD2', 'dispatch:fe', { task: '链二' }),
          done('tool_use'),
        ],
      },
      { deltas: [toolUse('cT1', 'read_file', { path: 'a.txt' }), done('tool_use')], gate: round2Gate },
      { deltas: [toolUse('cT2', 'read_file', { path: 'd.txt' }), done('tool_use')] },
      { deltas: [text('余量仍为正，收尾'), done('stop')] },
    ]);
    const loopPromise = runLoop('ss-rc-19', { maxToolCalls: 12 });
    // round-1 派发完成：真实链 id 已知（buildDispatchMessage 单点生成）
    await vi.advanceTimersByTimeAsync(0);
    const ids = dispatchContents().map((c) => c.task_id as string);
    expect(ids).toHaveLength(2);
    emitReceiptSteer('ss-rc-19', ids[0]!, 'completed', '链一结果', { toolCallsUsed: 3 });
    emitReceiptSteer('ss-rc-19', ids[1]!, 'completed', '链二结果', { toolCallsUsed: 4 });
    releaseRound2();
    await loopPromise;
    // 前置自证：恰 4 轮请求（预算 12 = 预扣 2（双链派发）+ 1 工具 + 追扣 3+4
    // → 余 2；第 3 轮 1 工具 → 余 1），第 3 轮的工具结果进入第 4 轮请求
    expect(chatStreamMessages()).toHaveLength(4);
    const round4 = chatStreamMessages()[3]!;
    expect(round4).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: 'cT2' }));
    // 锁本体：余量 1 > 0 → 第 4 轮请求带 tools，且是**完整工具面**（L39，
    // 13-D1b：与第 1 轮请求的 tools 实参逐字相等——既有 arrayContaining 只
    // 锁到 wait_chains 在场，「追扣后只保留 wait_chains（丢 dispatch_followup
    // 等其余工具）」的变异照绿；逐字相等下该变异红）。复核探针确认第 4 轮与
    // 第 1 轮的 tools 逐字相同（同一 builtin 工具面构造，两轮间无工具面变更）。
    // 修复环 Minor 2 历史注：toBeDefined() 太弱——变异
    // 「追扣后传空数组 []」照绿（同样调不了工具）；内容断言下「不传 tools」
    // 与「传空数组」两种变异都红，报错也直接落在 tools 实参上
    expect(chatStreamToolsArgs()[3]).toEqual(chatStreamToolsArgs()[0]);
    // 余量未耗尽 → 正常收尾 stop（顺带锁；变异下此断言不红——上面的 tools
    // 内容断言才是分辨点）
    expect(endChunks().at(-1)!.finishReason).toBe('stop');
  });

  it('I-4b 接线锁：注入清除本地在途——派出 → 注入 → 同链追问成功（不再被「上一轮仍在进行中」拒绝）', async () => {
    // 时序对齐生产：注入在 round-2 期间到达（LLM 调用中）→ round-3 顶 drain
    // 清本地在途 + 注入行进上下文 → round-3 LLM 调 dispatch_followup——
    // 校验 b（同链无在途轮）必须通过。动态 taskId：round-1 派发后测试体才
    // 知道链 id——round-2 用受控门停靠，测试体在门内 seed 链行（校验 a/c
    // 前提）+ 注入回执。
    let releaseRound2!: () => void;
    const round2Gate = new Promise<void>((r) => {
      releaseRound2 = r;
    });
    let chainedTaskId = '';
    let callIndex = 0;
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        callIndex++;
        if (callIndex === 1) {
          yield toolUse('cD', 'dispatch:ui', { task: '子任务' });
          yield done('tool_use');
          return;
        }
        if (callIndex === 2) {
          await round2Gate;
          yield toolUse('cT', 'read_file', { path: 'a.txt' });
          yield done('tool_use');
          return;
        }
        if (callIndex === 3) {
          yield toolUse('cF', 'dispatch_followup', { taskId: chainedTaskId, question: '进展如何' });
          yield done('tool_use');
          return;
        }
        yield text('追问已发，等回复');
        yield done('stop');
      }),
    } as never);

    const loopPromise = runLoop('ss-rc-12');
    await vi.advanceTimersByTimeAsync(0);
    // round-1 派发完成：真实链 id 已知（buildDispatchMessage 单点生成）
    chainedTaskId = dispatchContents()[0]!.task_id as string;
    expect(__localInFlightForTest()).toContain(chainedTaskId);
    // 链行落库（executeFollowup 校验 a：messages 表 (task_id, session_id) 双键；
    // 校验 c：sender 反查 assignment——夹具 seedAgentInstance('inst-sub1') + subAgents ui）。
    // L8（Task 13）：带 streamSessionId 与生产链行对齐——生产的链行由子 agent
    // 流落库（stream-relay 按 start chunk 建行，stream_session_id = 子流 id），
    // 无流 id 是回执行的形状（persistChainReceipt D18），不是链行的。
    // F48（Task 13）：对齐补全——streamSessionId 取真实派发事件的
    // sub_stream_session_id（不再手写常量），并补 parentStreamSessionId
    //（生产 start chunk 建行两字段同源，stream-relay.ts insertMessage 处）
    const subStreamId = dispatchContents()[0]!.sub_stream_session_id as string;
    insertMessage({
      sessionId: sessChatId,
      sender: 'agent-inst-sub1',
      eventType: 'm.room.message',
      body: '链首子行',
      taskId: chainedTaskId,
      streamSessionId: subStreamId,
      parentStreamSessionId: 'ss-rc-12',
    });
    // 注入该链回执（round-2 期间到达）→ round-3 顶 drain 清本地在途（被测接线）
    emitReceiptSteer('ss-rc-12', chainedTaskId, 'completed', '子任务结果');
    releaseRound2();
    await vi.advanceTimersByTimeAsync(0);
    await loopPromise;

    // 追问事件已发出：同链（taskId 沿用）+ followup_round 标记（DispatchRegistry 恒投递输入）
    const followups = dispatchContents().slice(1);
    expect(followups).toHaveLength(1);
    expect(followups[0]!.task_id).toBe(chainedTaskId);
    expect(followups[0]!.followup_round).toBe(true);
    // 工具结果是确认文案而非「上一轮仍在进行中」拒绝（round-4 请求的 messages）
    const round4 = chatStreamMessages()[3]!;
    const followMsg = round4.find((m) => m.role === 'tool' && m.toolCallId === 'cF');
    expect(followMsg).toBeDefined();
    expect(followMsg!.content).toContain('已发出追问');
    expect(followMsg!.content).not.toContain('上一轮仍在进行中');
  });

  it('C9：已读的回执写进缓存——同回合再次 wait_chains 该链立即返回（不注册无生产者的等待）', async () => {
    // 场景（Task 5 报告 §必带项 9）：链注入并确认后仍在周期链集内（链已落定、
    // 已读回执入缓存——交回即完成后验收环节不复存在），
    // 同回合再次 wait_chains 时准入只查缓存 / 周期链集 / 在册——无缓存会在册
    // 命中并注册一个没有任何生产者的等待（主进程不会重投已确认的回执）。
    // drain 消费回执即写缓存后，再次 wait_chains 命中缓存立即返回。
    const cfg = makeConfig();
    // 裸派发 + 链入周期链集（wait_chains 准入门 ② 的前提）
    executeDispatch('ui', '已完成再等的任务', cfg, 'ss-r-c9', 'ss-pm-c9', sessChatId);
    const taskId = dispatchContents()[0]!.task_id as string;
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1, taskIds: [taskId] });

    const cW1 = { id: 'cW1', name: 'wait_chains', arguments: { taskIds: [taskId] } };
    const cW2 = { id: 'cW2', name: 'wait_chains', arguments: { taskIds: [taskId] } };
    mockRounds([
      { deltas: [toolUse(cW1.id, cW1.name, cW1.arguments), done('tool_use')] },
      // round-2：drain 已在回执（写缓存）→ 本轮 LLM 再次 wait_chains 同链
      { deltas: [toolUse(cW2.id, cW2.name, cW2.arguments), done('tool_use')] },
      { deltas: [text('结果在手，收尾'), done('stop')] },
    ]);
    const loopPromise = runLoop('ss-pm-c9');
    // round-1：wait_chains 注册等待挂起
    await vi.advanceTimersByTimeAsync(0);
    expect(__pendingWaitCountForTest()).toBe(1);
    // 回执注入 → 解除挂起（injected 标记）→ 回执进 round-2 上下文并回已读
    emitReceiptSteer('ss-pm-c9', taskId, 'completed', '结果A 全文');
    await vi.advanceTimersByTimeAsync(0);
    expect(internalEvents().filter((e) => e.eventType === RECEIPT_READ_EVENT_TYPE)).toHaveLength(1);
    // round-2 的再次 wait_chains 命中缓存立即返回——不再注册等待
    await vi.advanceTimersByTimeAsync(0);
    expect(__pendingWaitCountForTest()).toBe(0);
    const final = await loopPromise;
    expect(final).toContain('结果在手，收尾');

    // round-3 的请求里 wait_chains 的 tool 结果 = completed 条目（缓存收割，
    // 而非挂起超时的降级文案）
    const round3 = chatStreamMessages()[2]!;
    const wait2 = round3.find((m) => m.role === 'tool' && m.toolCallId === 'cW2');
    expect(wait2).toBeDefined();
    const parsed = JSON.parse(wait2!.content) as WaitChainsResult;
    expect(parsed.done).toHaveLength(1);
    expect(parsed.done[0]).toMatchObject({ taskId, status: 'completed' });
    expect(parsed.done[0]!.body).toBe('结果A 全文');
  });

  it('C11：静默叫起回合末到达回执 → 再走一轮不压空正文的 assistant 消息', async () => {
    // 静默回合（正文与 toolCalls 皆空——叫起回合的常见形态）+ 回合末恰有回执
    // 到达：回合末「压回上下文」的守卫若无条件 push，第二次请求会含
    // assistant content: '' 并把一个空行定格
    mockRounds([
      {
        deltas: [done('stop')], // 静默：无文本无工具
        emitAtEnd: () => emitReceiptSteer('ss-c11', 't-c11', 'completed', '迟到的结果'),
      },
      { deltas: [text('基于结果继续'), done('stop')] },
    ]);
    await runLoop('ss-c11', { turnKind: 'wake' });
    const round2 = chatStreamMessages()[1]!;
    // 空正文的 assistant 消息不存在（无 push）
    expect(
      round2.some((m) => m.role === 'assistant' && (m.content === '' || m.content === undefined)),
    ).toBe(false);
    // 回执照常进上下文、回合继续
    expect(round2).toContainEqual({ role: 'user', content: '[子 agent 已返回] 迟到的结果' });
  });
});
