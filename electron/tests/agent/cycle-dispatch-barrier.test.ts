// electron/tests/agent/cycle-dispatch-barrier.test.ts
//
// 对话周期模型 C1 Task 2：dispatch 等待周期化回归锁（spec §4/§5.1）。
// 四向覆盖（brief）：
//   ① 周期语境 3 链并行挂起 >6min（fake 时钟快进 7min）→ stage 超时不触发、
//      工具未返回 → 逐链 settle → allSettled 回填进聚合轮
//      - dispatch-wait 级：首批判（cycle-context 通知后到——applyCycleContext
//        扫描 disarm 已注册 pending）+ 后续轮（executeDispatch 显式 cycleCtx）
//        + in_progress 心跳不重挂计时器
//      - runtime-entry 级：runChatLoop 并行段（Promise.allSettled）真实回填
//   ② 非周期语境 stage 超时原样（零回归硬门禁）：3/6min 渐进超时按既有边界触发
//   ③ 首次派发落锚点：routeDispatch 无 open 锚点 + 派发者为会话 leader →
//      insertCycleAnchor；同周期追加链 append 生效；追问轮不豁免锚点门
//      （同周期追问幂等不追加、跨周期追问旧链追加进当前周期）；
//      非 leader 派发不落锚点；PM runner 收到 cycle-context 通知
//   ④ cycleNo MAX+1 派生：删除一条 anchor 后新插入不复用号
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实 repo；mock 只落在
// 进程边界（process.send / llm-provider / electron BrowserWindow）与
// RouterService 的 runner 注入（结构 mock——routeDispatchCapture 范式）。
// dispatch 等待 / handleTaskReply / handleCycleContextIpc / runChatLoop
// 并行段全部走真实实现；task_id 由真实 buildDispatchMessage 生成。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（同 dispatch-followup.test.ts 模式；routeDispatch → lane-status 链路消费）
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
import {
  executeDispatch,
  handleTaskReply,
  handleCycleContextIpc,
  waitForTaskReply,
  __pendingWaitCountForTest,
  __resetCycleStateForTest,
} from '../../src/main/agent/dispatch-wait';

import {
  insertCycleAnchor,
  appendCycleTask,
  hasOpenCycle,
  cycleTaskIds,
  updateCycleAnchorStatus,
} from '../../src/main/agent/cycle-state';
import { RouterService } from '../../src/main/agent/router-service';
import type { AgentRunner } from '../../src/main/agent/agent-runner';
import { AgentRunner as AgentRunnerCtor } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import { createLLMProvider } from '../../src/main/agent/llm-provider';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';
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

// === 共享夹具 ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-barrier-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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
      { slug: 'be', assignmentId: 'inst-sub3', description: 'BE' },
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

function anchorRows(sessionId = sessChatId): number {
  return listMessagesBySession(sessionId).filter((m) => m.eventType === 'cycle_anchor').length;
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-sub1', 'inst-sub2', 'inst-sub3']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'cycle-barrier' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub1', false);
  addSessionMember(sess.id, 'inst-sub2', false);
  addSessionMember(sess.id, 'inst-sub3', false);
  sessChatId = sess.id;

  __resetCycleStateForTest();
  __resetDispatchRegistryForTest();
  sentEvents.length = 0;
  installSendInterceptor();
});

afterEach(() => {
  process.send = originalSend;
  __resetCycleStateForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ══════════════════════════════════════════════════════════════════════════
// ① 周期语境等待屏障（dispatch-wait 级，fake 时钟）
// ══════════════════════════════════════════════════════════════════════════

describe('① 周期语境等待屏障（dispatch-wait 级）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  // 派发不等待（2026-11-26 §6.2）后 executeDispatch 不注册等待——周期语境
  // 「不武装 stage 超时」的载体是 waitForTaskReply（wait_chains 的阻塞等待
  // 原语）：真实派发事件 + 显式注册，锁定的行为不被设计推翻。

  it('首批 3 链并行（cycle-context 通知后到）——7min 快进 stage 超时不触发；心跳不重挂；逐链 settle 后全部回填', async () => {
    const cfg = makeConfig();
    // 首批判：注册在通知到达之前（生产时序——主进程 routeDispatch 落锚点晚于
    // 子进程注册 pending），cycle-context 通知到达时扫描 disarm
    executeDispatch('ui', 'A 任务', cfg, 'ss-a', 'ss-pm', sessChatId);
    executeDispatch('fe', 'B 任务', cfg, 'ss-b', 'ss-pm', sessChatId);
    executeDispatch('be', 'C 任务', cfg, 'ss-c', 'ss-pm', sessChatId);
    const contents = dispatchContents();
    expect(contents).toHaveLength(3);
    const ps = contents.map((c, i) =>
      waitForTaskReply(
        c.task_id as string,
        ['ui', 'fe', 'be'][i]!,
        cfg,
        sessChatId,
        `ss-${['a', 'b', 'c'][i]}`,
        undefined,
        undefined,
        'ss-pm',
      ),
    );
    const settled = [false, false, false];
    ps.forEach((p, i) => p.then(() => { settled[i] = true; }, () => { settled[i] = true; }));

    // 主进程锚点通知到达（routeDispatch insertCycleAnchor 后下发，cycleNo=1）
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });
    // 快进 7min（> 第二阶段 6min 上限）——stage 超时不得触发
    await vi.advanceTimersByTimeAsync(7 * 60_000);
    expect(settled).toEqual([false, false, false]);

    // in_progress 心跳到达——周期语境不得借心跳重挂 stage 计时器
    for (const c of dispatchContents()) {
      handleTaskReply({ task_id: c.task_id, status: 'in_progress', body: '运行中' });
    }
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(settled).toEqual([false, false, false]);

    // 逐链 settle → 全部回填（各链拿到自己的 body）
    for (const [i, c] of contents.entries()) {
      handleTaskReply({ task_id: c.task_id, status: 'completed', body: `结果${i}` });
    }
    const results = await Promise.all(ps);
    expect(results.map((r) => r.body)).toEqual(['结果0', '结果1', '结果2']);
  });

  it('后续轮派发（通知已入 sessionCycle 表）——注册携带 cycleCtx 即无计时器', async () => {
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });
    // 生产链路：doExecuteTool 经 sessionCycleCtx(executionSessionId) 解析后透传
    //（该接线由 runChatLoop 级用例锁）——此处直测等待原语的 cycleCtx 接口语义
    executeDispatch('ui', '任务', makeConfig(), 'ss-x', 'ss-pm', sessChatId);
    const p = waitForTaskReply(
      dispatchContents()[0]!.task_id as string,
      'ui',
      makeConfig(),
      sessChatId,
      'ss-x',
      undefined,
      { cycleNo: 1 },
      'ss-pm',
    );
    let done = false;
    p.then(() => { done = true; }, () => { done = true; });

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(done).toBe(false);

    handleTaskReply({ task_id: dispatchContents()[0]!.task_id, status: 'completed', body: '后续轮结果' });
    await expect(p).resolves.toEqual({ taskId: dispatchContents()[0]!.task_id, status: 'completed', body: '后续轮结果', toolCallsUsed: 0 });
  });

  it('非法 cycle-context 载荷（缺字段/类型错）——静默忽略不抛错、不改变等待语义', () => {
    expect(() => handleCycleContextIpc({ type: 'cycle-context' })).not.toThrow();
    expect(() => handleCycleContextIpc({ type: 'cycle-context', sessionId: 42, cycleNo: 'x' })).not.toThrow();
    expect(() => handleCycleContextIpc(null)).not.toThrow();
    // 未生效的会话上下文：不影响非周期语境（由 ② 用例单独锁超时行为）
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ② 非周期语境 stage 超时原样（零回归硬门禁）
// ══════════════════════════════════════════════════════════════════════════

describe('② 非周期语境 stage 超时原样（3/6min 渐进超时）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('无 cycleCtx → 3min 进 stage1 不拒绝，6min 后最终拒绝（超时文案面向 agent 可操作）', async () => {
    // 派发不等待后等待由 waitForTaskReply 显式注册（wait_chains 同款原语）
    executeDispatch('ui', '任务', makeConfig(), 'ss-t', 'ss-pm', sessChatId);
    const p = waitForTaskReply(
      dispatchContents()[0]!.task_id as string,
      'ui',
      makeConfig(),
      sessChatId,
      'ss-t',
      undefined,
      undefined,
      'ss-pm',
    );
    let settledFlag = '';
    p.then(() => { settledFlag = 'resolved'; }, () => { settledFlag = 'rejected'; });

    // 第一阶段 3min：边界前 1ms 不触发
    await vi.advanceTimersByTimeAsync(180_000 - 1);
    expect(settledFlag).toBe('');
    await vi.advanceTimersByTimeAsync(1);
    expect(settledFlag).toBe(''); // stage 0 → 1（升级不拒绝）

    // 第二阶段 6min：边界前 1ms 不触发，跨界即最终拒绝
    await vi.advanceTimersByTimeAsync(360_000 - 1);
    expect(settledFlag).toBe('');
    await vi.advanceTimersByTimeAsync(1);
    expect(settledFlag).toBe('rejected');

    await expect(p).rejects.toThrow(/超时.*已等待 9 分钟/s);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ①（续）runtime-entry 级：runChatLoop 并行段周期屏障 + allSettled 回填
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

function streamChunks(): StreamChunk[] {
  const types = new Set(['start', 'thinking', 'text', 'tool_call', 'tool_result', 'end']);
  return sentChunks.filter((c) => {
    const t = (c as { type?: string }).type;
    return t !== undefined && types.has(t);
  }) as StreamChunk[];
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

describe('① runChatLoop 并行段周期屏障（runtime-entry 级）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sentChunks.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);
    // runChatLoop 的流 chunk 经 process.send——并入 sentChunks 收集
    installSendInterceptor((msg) => sentChunks.push(msg));
  });
  afterEach(() => {
    vi.useRealTimers();
    __resetMemoryProviderForTest();
  });

  it('3 链并行派出各自立即返回确认文案（subStatus=dispatched）→ 聚合轮上下文为确认文案、零挂起', async () => {
    // 派发不等待（2026-11-26 §6.2）后的新行为锁：runChatLoop 并行段派发即返回
    // ——回合不再被挂起，工具结果是确认文案；周期屏障语义由上方 dispatch-wait
    // 级用例（waitForTaskReply 载体）与 wait_chains 锁定
    const cA = { id: 'cA', name: 'dispatch:ui', arguments: { task: 'A 任务' } };
    const cB = { id: 'cB', name: 'dispatch:fe', arguments: { task: 'B 任务' } };
    const cC = { id: 'cC', name: 'dispatch:be', arguments: { task: 'C 任务' } };
    let callIndex = 0;
    const rounds: StreamDelta[][] = [
      [
        { type: 'tool_use', toolCall: cA },
        { type: 'tool_use', toolCall: cB },
        { type: 'tool_use', toolCall: cC },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [{ type: 'text', content: '汇总完成' }, { type: 'done', finishReason: 'stop' }],
    ];
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        const deltas = rounds[callIndex] ?? rounds[rounds.length - 1]!;
        callIndex++;
        for (const d of deltas) yield d;
      }),
    });

    const loopPromise = runChatLoop(sessChatId, '并行查', makeMainConfig(), makeContext()).then(
      (t) => t,
    );

    // 第一轮 LLM + 3 个 dispatch 事件发出（微任务冲刷）
    await vi.advanceTimersByTimeAsync(0);
    const contents = dispatchContents();
    expect(contents).toHaveLength(3);

    // 周期语境通知到达（主进程 routeDispatch 落锚点后下发）——语境表照常维护
    handleCycleContextIpc({ type: 'cycle-context', sessionId: sessChatId, cycleNo: 1 });

    const loopResult = await loopPromise;
    expect(loopResult).toContain('汇总完成');

    // tool_result chip 全部就位：非终态 dispatched + 确认文案（派出即返回）
    for (const id of ['cA', 'cB', 'cC']) {
      const r = streamChunks().find(
        (c): c is Extract<StreamChunk, { type: 'tool_result' }> =>
          c.type === 'tool_result' && c.callId === id,
      );
      expect(r).toBeDefined();
      expect(r!.success).toBe(true);
      expect(r!.subStatus).toBe('dispatched');
      expect(r!.result).toContain('已派出：');
    }

    // 回填按原 toolCalls 顺序（协议 id 对应），聚合轮上下文含 3 份确认文案
    const toolMsgs = chatStreamMessages()[1]!.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(['cA', 'cB', 'cC']);
    for (const m of toolMsgs) {
      expect(m.content).toContain('结果回来后系统会自动通知你');
    }
    // 派发不注册等待（等待面退役——pendingReplies 恒空）
    expect(__pendingWaitCountForTest()).toBe(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ③ routeDispatch 派发时锚点
// ══════════════════════════════════════════════════════════════════════════

describe('③ routeDispatch 派发时锚点', () => {
  /** 经真实 RouterService 路由一条 dispatch（routeDispatchCapture 范式） */
  async function routeDispatch(
    content: Record<string, unknown>,
    opts?: { runnerKey?: string },
  ): Promise<AgentRunner> {
    const runner = {
      executeTask: vi.fn(async () => ({ streamSessionId: 'ss-sub' })),
      notifyCycleContext: vi.fn(),
    } as unknown as AgentRunner;
    const svc = new RouterService({ runners: new Map([[opts?.runnerKey ?? 'inst-sub1', runner]]) });
    await svc.routeEvent(
      {
        getType: () => 'io.momo-studio.dispatch',
        getContent: () => content,
        getSender: () => `agent-${content.dispatch_from}`,
        getRoomId: () => sessChatId,
      },
      'owner',
      null,
      opts?.runnerKey ?? 'inst-sub1',
    );
    // 同链在途注册会拒绝下一轮——每个用例内多次派发前重置注册表
    __resetDispatchRegistryForTest();
    return runner;
  }

  it('首次周期派发（leader PM）→ 落锚点行（taskIds 含链 id）+ 通知 PM 周期语境', async () => {
    const runner = await routeDispatch({
      body: '任务', task_id: 'T-cycle-1', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub1',
      sub_stream_session_id: 'ss-c1',
    });

    expect(anchorRows()).toBe(1);
    expect(hasOpenCycle(sessChatId)).toMatchObject({ open: true, cycleNo: 1 });
    expect(cycleTaskIds(sessChatId, 1)).toEqual(['T-cycle-1']);
    expect(runner.executeTask).toHaveBeenCalledTimes(1);
    // PM runner（runners key = dispatch_from）不在注入表里（只有 sub runner）——
    // 通知走 pmRunner 分支，本用例 runners 只注册了 sub，通知静默跳过。
    // 通知断言见下用例（PM 与 sub 同 runner 注入的场景）。
    expect(runner.notifyCycleContext).not.toHaveBeenCalled();
  });

  it('锚点通知送达 PM runner——notifyCycleContext(sessionId, cycleNo, taskIds 快照)', async () => {
    // PM 与目标 sub 各注入 runner：锚点通知发往 PM（dispatch_from）
    const pmRunner = {
      executeTask: vi.fn(async () => ({ streamSessionId: 'ss-pm' })),
      notifyCycleContext: vi.fn(),
    } as unknown as AgentRunner;
    const subRunner = {
      executeTask: vi.fn(async () => ({ streamSessionId: 'ss-sub' })),
      notifyCycleContext: vi.fn(),
    } as unknown as AgentRunner;
    const svc = new RouterService({
      runners: new Map([['inst-pm', pmRunner], ['inst-sub1', subRunner]]),
    });
    await svc.routeEvent(
      {
        getType: () => 'io.momo-studio.dispatch',
        getContent: () => ({
          body: '任务', task_id: 'T-cycle-notify', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub1',
          sub_stream_session_id: 'ss-cn',
        }),
        getSender: () => 'agent-inst-pm',
        getRoomId: () => sessChatId,
      },
      'owner',
      null,
      'inst-sub1',
    );
    __resetDispatchRegistryForTest();
    // C2 Task 3：通知携带链集快照（子进程侧周期链集语境——wait_chains 准入
    // 与迟到回执入缓存的判定面；回合末守卫已退役）
    expect(pmRunner.notifyCycleContext).toHaveBeenCalledWith(sessChatId, 1, ['T-cycle-notify']);
    expect(subRunner.notifyCycleContext).not.toHaveBeenCalled();
  });

  it('同周期追加链 → 不落新锚点，taskIds 追加（appendCycleTask 生效）', async () => {
    await routeDispatch({
      body: '任务一', task_id: 'T-cycle-a1', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub1',
      sub_stream_session_id: 'ss-ca1',
    });
    await routeDispatch({
      body: '任务二', task_id: 'T-cycle-a2', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub2',
      sub_stream_session_id: 'ss-ca2',
    }, { runnerKey: 'inst-sub2' });

    expect(anchorRows()).toBe(1);
    expect(cycleTaskIds(sessChatId, 1)).toEqual(['T-cycle-a1', 'T-cycle-a2']);
  });

  it('同周期追问：锚点 taskIds 不重复追加', async () => {
    // 先 routeDispatch(t1)，再以 followup_round:true 重派 t1——锚点门不豁免
    // 追问轮，走 appendCycleTask 幂等分支（taskId 已在集合，不重复追加）
    await routeDispatch({
      body: '任务', task_id: 't1', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub1',
      sub_stream_session_id: 'ss-fu1',
    });
    await routeDispatch({
      body: '追问', task_id: 't1', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub1',
      sub_stream_session_id: 'ss-fu2', followup_round: true,
    });

    expect(anchorRows()).toBe(1);
    expect(cycleTaskIds(sessChatId, 1)).toEqual(['t1']);
  });

  it('followup_round 且无 open 周期 → 照过锚点门开新周期（豁免撤销防回潮，P4 测试补强⑦）', async () => {
    // 设计 2026-11-24 §6.3 撤销 followup_round 豁免：原假设「追问沿用原链
    // taskId，已在锚点集合」只对同周期追问成立。防回潮锁：若锚点门重新豁免
    // followup_round（无 open 周期时跳过锚点维护），本用例全断言红——追问轮
    // 退回渐进超时、回执在周期外唤醒队长（正是豁免期的老毛病）
    const pmRunner = {
      executeTask: vi.fn(async () => ({ streamSessionId: 'ss-pm' })),
      notifyCycleContext: vi.fn(),
    } as unknown as AgentRunner;
    const subRunner = {
      executeTask: vi.fn(async () => ({ streamSessionId: 'ss-sub' })),
      notifyCycleContext: vi.fn(),
    } as unknown as AgentRunner;
    const svc = new RouterService({
      runners: new Map([['inst-pm', pmRunner], ['inst-sub1', subRunner]]),
    });
    await svc.routeEvent(
      {
        getType: () => 'io.momo-studio.dispatch',
        getContent: () => ({
          body: '跨周期追问', task_id: 't-fu-new', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub1',
          sub_stream_session_id: 'ss-fu-new', followup_round: true,
        }),
        getSender: () => 'agent-inst-pm',
        getRoomId: () => sessChatId,
      },
      'owner',
      null,
      'inst-sub1',
    );
    __resetDispatchRegistryForTest();

    expect(anchorRows()).toBe(1);
    expect(hasOpenCycle(sessChatId)).toMatchObject({ open: true, cycleNo: 1 });
    expect(cycleTaskIds(sessChatId, 1)).toEqual(['t-fu-new']);
    // 新锚点分支照发周期语境通知（链刚 register 必在册——快照即 [taskId]）
    expect(pmRunner.notifyCycleContext).toHaveBeenCalledWith(sessChatId, 1, ['t-fu-new']);
  });

  it('旧链变体（生产真实组合）：周期 1 的 t1 闭合后以 followup_round 重派同链 id → 开周期 2 锚点收编', async () => {
    // 上一用例的 t-fu-new 是全新链 id——生产追问轮不会出现该组合
    // （executeFollowup 沿用原链 taskId 重派）。本变体补生产真实形态：
    // t1 落周期 1 → 闭合 → 无 open 周期时以 followup_round:true 重派
    // **同一个 t1**——锚点门照过（豁免撤销），insertCycleAnchor 开周期 2
    // 并把旧链收编进新周期锚点集（routeDispatch 只看 hasOpenCycle，
    // 不看链 id 是否属已闭合旧周期）。若锚点门重新豁免 followup_round
    // 或对已闭合周期的旧链 id 误走「已在锚点集合」短路，本用例全断言红
    // ——追问轮退回渐进超时、回执在周期外唤醒队长（豁免期老毛病）。
    await routeDispatch({
      body: '任务一', task_id: 't1', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub1',
      sub_stream_session_id: 'ss-oc1',
    });
    expect(hasOpenCycle(sessChatId)).toMatchObject({ open: true, cycleNo: 1 });
    // 闭合取锚点状态翻转原语（endCycle 闭合机器的权威终态信号）
    updateCycleAnchorStatus(sessChatId, 1, 'closed');

    await routeDispatch({
      body: '追问', task_id: 't1', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub1',
      sub_stream_session_id: 'ss-oc2', followup_round: true,
    });

    expect(anchorRows()).toBe(2);
    expect(hasOpenCycle(sessChatId)).toMatchObject({ open: true, cycleNo: 2 });
    expect(cycleTaskIds(sessChatId, 2)).toEqual(['t1']);
  });

  it('跨周期追问旧链：旧链追加进当前周期', async () => {
    // 周期 1 含 t1 且已闭合；开启周期 2 含 t2；再以 followup_round:true 重派
    // t1——旧链必须加入当前周期锚点集，否则其等待退回渐进超时且回执在
    // 周期外唤醒队长（设计 2026-11-24 §6.3）。闭合取锚点状态翻转原语
    // （endCycle 闭合机器的权威终态信号，其余面与本门无关）
    await routeDispatch({
      body: '任务一', task_id: 't1', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub1',
      sub_stream_session_id: 'ss-xc1',
    });
    updateCycleAnchorStatus(sessChatId, 1, 'closed');
    await routeDispatch({
      body: '任务二', task_id: 't2', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub2',
      sub_stream_session_id: 'ss-xc2',
    }, { runnerKey: 'inst-sub2' });
    await routeDispatch({
      body: '追问', task_id: 't1', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub1',
      sub_stream_session_id: 'ss-xc3', followup_round: true,
    });

    expect(anchorRows()).toBe(2);
    expect(hasOpenCycle(sessChatId)).toMatchObject({ open: true, cycleNo: 2 });
    expect(cycleTaskIds(sessChatId, 2)).toEqual(['t2', 't1']);
  });

  it('非 leader 派发 → 不落锚点（周期语境不开启，等待保持既有超时语义）', async () => {
    await routeDispatch({
      body: '越权任务', task_id: 'T-cycle-nonleader', dispatch_from: 'inst-sub2', dispatch_to: 'inst-sub3',
      sub_stream_session_id: 'ss-cnl',
    }, { runnerKey: 'inst-sub3' });

    expect(anchorRows()).toBe(0);
    expect(hasOpenCycle(sessChatId).open).toBe(false);
  });

  it('appendCycleTask：幂等追加（重复 taskId 不重复入集）；未知 cycleNo no-op 不抛', () => {
    insertCycleAnchor(sessChatId, ['T-ap-1']);
    appendCycleTask(sessChatId, 1, 'T-ap-2');
    appendCycleTask(sessChatId, 1, 'T-ap-2'); // 幂等
    expect(cycleTaskIds(sessChatId, 1)).toEqual(['T-ap-1', 'T-ap-2']);

    expect(() => appendCycleTask(sessChatId, 99, 'T-ap-x')).not.toThrow();
    expect(cycleTaskIds(sessChatId, 1)).toEqual(['T-ap-1', 'T-ap-2']);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ④ cycleNo MAX+1 派生（删除一条 anchor 后新插入不复用号）
// ══════════════════════════════════════════════════════════════════════════

describe('④ cycleNo MAX+1 派生', () => {
  it('删除中间锚点行后新插入 → MAX+1（COUNT+1 会复用已占号，必红）', () => {
    insertCycleAnchor(sessChatId, ['T-1']);
    insertCycleAnchor(sessChatId, ['T-2']);
    insertCycleAnchor(sessChatId, ['T-3']);
    expect(hasOpenCycle(sessChatId).cycleNo).toBe(3);

    // 物理删除 cycleNo=2 的锚点行（模拟异常清理/人工删行）
    const rows = listMessagesBySession(sessChatId).filter(
      (m) => m.eventType === 'cycle_anchor' && JSON.parse(m.body).cycleNo === 2,
    );
    expect(rows).toHaveLength(1);
    getDb().prepare('DELETE FROM messages WHERE id = ?').run(rows[0]!.id);

    // 既有号 {1,3}：COUNT+1 = 3（复用冲突）；MAX+1 = 4
    const next = insertCycleAnchor(sessChatId, ['T-4']);
    expect(next).toBe(4);
    expect(cycleTaskIds(sessChatId, 4)).toEqual(['T-4']);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// AgentRunner.notifyCycleContext 接线（主进程 → PM 子进程 wire 形状）
// ══════════════════════════════════════════════════════════════════════════

describe('AgentRunner.notifyCycleContext 接线', () => {
  function mkChild(): ChildProcess & { send: ReturnType<typeof vi.fn> } {
    return {
      pid: 12345,
      on: vi.fn(),
      off: vi.fn(),
      send: vi.fn(() => true),
      kill: vi.fn(),
      connected: true,
      exitCode: null,
    } as unknown as ChildProcess & { send: ReturnType<typeof vi.fn> };
  }

  it('活跃回合的子进程收到 {type:"cycle-context", sessionId, cycleNo}', async () => {
    const child = mkChild();
    const pool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await pool.warm('inst-pm');
    const runner = new AgentRunnerCtor({
      agentAssignmentId: 'inst-pm',
      agentUserId: 'agent-inst-pm',
      workspaceId: 'ws',
      warmPool: pool,
    });
    // ephemeral chat 回合派发（mock child 无 end chunk → 活跃表保持在场）
    await runner.executeTask({
      taskId: null,
      executionSessionId: sessChatId,
      body: 'hi',
      streamSessionId: 'ss-cyc-wire',
    });

    runner.notifyCycleContext(sessChatId, 7);

    // safeSend 形态：child.send(msg, callback)——按首参断言 wire 形状
    const calls = (child.send as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const cycMsg = calls.map((c) => c[0] as { type?: string }).find((m) => m?.type === 'cycle-context');
    expect(cycMsg).toEqual({
      type: 'cycle-context',
      sessionId: sessChatId,
      cycleNo: 7,
    });
  });
});
