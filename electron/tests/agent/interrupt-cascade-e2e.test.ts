// electron/tests/agent/interrupt-cascade-e2e.test.ts
//
// T0 复现 harness（spec 2026-10-13 §7.4 / §11.3-11，P0-B 首任务）：
// spring-mcp 实测病理——PM 派发 researcher 后用户停止 PM（~16:27），researcher
// 子流继续运行 22 分钟至自然完成（16:48）。三假设裁决：
//
//   H1：routeAbortDispatch 广播的 subStreamSessionId 与子 runner activeTasks 键不匹配
//       （routeDispatch 侧 ID 回收再生成——P0-7 病理复发）
//   H2：abort 消息到达子进程，但 chat loop 仅取消当前 LLM fetch，工具循环不检查 abort
//   H3：该链为 dispatch_bg 派发（fire-and-forget，PM 中止根本不产生 abort_dispatch）
//
// 驱动方式（momo-test-rules 保真度——mock 只收窄到进程/LLM 边界）：
//   - PM 角色 = 本测试进程内真实 runChatLoop（dispatch-parallel.test.ts 模式）：
//     真实 executeDispatch（派出即返回，dispatch-wait 全真实）
//   - 真实内部事件桥：process.send → handleChildMessage → RouterService.routeEvent →
//     routeDispatch / routeAbortDispatch（真）→ AgentRunner（真）→ mock 子进程壳
//   - mock 子进程壳 capture-only：记录 task-config 与 {type:'abort'} 下发——abort 下发
//     仅在 runner.activeTasks 键命中时发生（abortStream 未命中 no-op），因此「壳收到
//     abort」⟺「H1 键匹配成立 + 广播到达」
//   - abort 触发 = 子进程 IPC 通道注入 {type:'abort', streamSessionId}
//     （与 dispatch-parallel.test.ts / runtime-stream.test.ts 同款——生产中主进程
//     abortStreamBySessionId → runner.abortStream → child.send 即此消息；PM 侧
//     abortListener → AbortController.abort() 的真实运行时语义由本进程内真实
//     runChatLoop 的 abortListener 承担）
//
// 裁决结论（证据详见 docs/plans/2026-10-13-t0-findings.md）：
//   - H1 不成立（场景 1 绿：ID 链 PM 预生成 → dispatch 事件 → routeDispatch →
//     activeTasks 键 → abort 广播目标全对齐）
//   - H2 不成立（chat loop 三检查点 + LLM fetch 全程 signal 感知；
//     dispatch-parallel.test.ts「并发批次中断」既有锁 + 定向代码审查）
//   - H3 成立（生产 DB 实证 dispatch_bg:researcher + 场景 2 红点复现：PM abort 后
//     bg 链零 abort_dispatch、零广播、registry 恒 in_flight——22 分钟病理的实验室版）。
//     复审补注（2026-11-27，按现码）：abort 钩子仍在（dispatch-wait onAbort 仍发
//     abort_dispatch）；不携带 sub_stream_session_id 的链，其 abort 事件会被
//     routeAbortDispatch 的关键字段门丢弃（warn 不抛错）——「零广播」在现码上
//     由形状门兜底成立，stopAll 级联侧则按 registry 无 subStreamSessionId 跳过广播
//
// 场景 2 红点原为 it.fails（锁病理机制）。B3 落地后已按 findings §5.3 转正：
// abort 入口改接主进程级联 API（harness 的 PM 是进程内 runChatLoop、不经
// routeUserChat——车道由测试手工 registerLane 补注册，与生产 routeUserChat
// 占道语义一致）+ 保留 abortPmStream 进程内注入停 PM 本流（两注入并存即贴近
// 生产全链：主进程级联断子链 + IPC 尾段停 PM 本流）。P2 停止切片（2026-11-25）
// 起 abortTurn 入口退役，级联驱动统一改 stopAll 急停（cancelBySession 族 +
// runner 流中止，spec 2026-11-24 §8）。
// P4 清场（2026-11-25）：dispatch_bg 执行体族整体删除——原场景 2「bg 链 stopAll
// 级联」随之退役，本文件保留场景 1（同步链级联）与下方 B3 单测继续锁定级联语义
//（历史病理机制对照表保留在 findings §4.3）。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// 必须在 import runtime-entry 之前 mock（vi.mock 会被 hoist）——LLM 边界预置轮次
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { createLLMProvider } from '../../src/main/agent/llm-provider';
import { runChatLoop, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { handleTaskReply } from '../../src/main/agent/dispatch-wait';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { RouterService } from '../../src/main/agent/router-service';
import { AgentRunner } from '../../src/main/agent/agent-runner';
import { registerLane, getLane, __clearLaneForTest } from '../../src/main/agent/session-lane';
import { setAbortResolver } from '../../src/main/agent/stream-relay';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { setBridgeRouter, handleChildMessage } from '../../src/main/agent/internal-event-bridge';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import { emitChildIpcMessage } from './child-ipc-sim';

// === 公共 stub（与 dispatch-parallel.test.ts / orchestration-e2e.test.ts 同款） ===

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

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-interrupt-cascade-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** process.send 捕获的全部 IPC 消息（chunk + 内部事件信封） */
const sentMsgs: unknown[] = [];

/** 内部事件信封（dispatch / abort_dispatch 等） */
function internalEvents(eventType?: string): InternalEventMsg[] {
  return sentMsgs.filter(
    (m): m is InternalEventMsg =>
      (m as { type?: string }).type === INTERNAL_EVENT_MSG &&
      (eventType === undefined || (m as { eventType?: string }).eventType === eventType),
  );
}

/** 子进程壳收到的 {type:'abort'} 下发（routeAbortDispatch 广播 / runner.abortStream 产物） */
interface AbortDelivery { streamSessionId?: string }
const subChildAborts: AbortDelivery[] = [];

/** 子进程壳捕获的 task-config（routeDispatch 实际 spawn 用的流 id 等观察点） */
interface CapturedTaskConfig {
  type?: string;
  taskId?: string | null;
  streamSessionId?: string;
  body?: string;
}
const capturedConfigs: CapturedTaskConfig[] = [];

let sessChatId = '';
const originalSend = process.send;
/** 本测试构造的 RouterService（afterEach stop——清扫计时器防迟触发重开 DB） */
let routerSvc: RouterService | null = null;
/** beforeEach 构造的子 agent runner（B3 用例在其上种活跃流观察级联交付） */
let subRunner: AgentRunner | null = null;

/** seed agent 定义 + workspace 成员行（sender 反查键 agent-<inst>） */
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

/**
 * mock 子进程壳（capture-only）。仿真运行中语义（connected / exitCode=null——
 * WarmPool isChildAlive 需要）；记录主进程下发：task-config 进 capturedConfigs、
 * {type:'abort'} 进 subChildAborts。不模拟任何 runtime 行为——子 agent 是否响应
 * abort 属 H2 域，由真实 runChatLoop 既有测试（dispatch-parallel「并发批次中断」）
 * + 代码审查裁决，不在本壳伪造。
 */
function mkSubChild(): ChildProcess {
  return {
    pid: 4302,
    on: vi.fn(),
    off: vi.fn(),
    connected: true,
    exitCode: null,
    kill: vi.fn(),
    send: vi.fn((msg: unknown): boolean => {
      const m = msg as { type?: string };
      if (m?.type === 'task-config') capturedConfigs.push(msg as CapturedTaskConfig);
      if (m?.type === 'abort') subChildAborts.push(msg as AbortDelivery);
      return true;
    }),
  } as unknown as ChildProcess;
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
    subAgents: [{ slug: 'researcher', assignmentId: 'inst-researcher', description: '研究员' }],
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

function makeContext(streamSessionId: string): RuntimeContext {
  const mockWsFs = {
    readFile: vi.fn().mockResolvedValue(Buffer.from('mock file content')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    listDir: vi.fn().mockResolvedValue([]),
    assertInWorkspace: (p: string) => path.resolve('/tmp', p),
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
    workspaceDir: '/tmp',
    creatorUserId: '@owner:test',
    roomId: sessChatId,
    streamSessionId,
    sendStreamChunk: () => {},
    toolModules: buildToolRegistry({
      wsFs: mockWsFs,
      workspaceId: 'ws',
      workspaceDir: '/tmp',
      creatorUserId: '@owner:test',
      skillRegistry: mockSkillRegistry,
      streamSessionId,
      roomId: sessChatId,
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [] as string[], deniedTools: [] as string[] },
    }),
  };
}

/** mock chatStream——每次调用返回下一个预置 delta 序列 */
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

/** 等待子进程壳捕获第 n 个 task-config（桥→路由→executeTask 异步跳） */
async function waitForCapture(n: number): Promise<void> {
  await vi.waitFor(
    () => { expect(capturedConfigs.length).toBeGreaterThanOrEqual(n); },
    { timeout: 3000 },
  );
}

/**
 * 模拟主进程停止按钮的 IPC 下发（生产链：abortStreamBySessionId → runner.abortStream
 * → child.send；本进程即 PM 子进程——runtime-entry abortListener 真实实现匹配
 * streamSessionId 后 abortController.abort()）。
 */
function abortPmStream(streamSessionId: string): void {
  emitChildIpcMessage({ type: 'abort', streamSessionId });
}

/** 流式 chunk 过滤（排除内部事件信封等） */
function streamChunks(): StreamChunk[] {
  const types = new Set(['start', 'thinking', 'text', 'tool_call', 'tool_result', 'end']);
  return sentMsgs.filter((c) => {
    const t = (c as { type?: string }).type;
    return t !== undefined && types.has(t);
  }) as StreamChunk[];
}

/**
 * PM 本回合真实流 id：runChatLoop 未传 override 时自生成（abortListener 按它
 * 精确匹配），从 start chunk 读取（runtime-stream.test.ts abort 用例同款）。
 */
function pmStreamIdFromStartChunk(): string {
  const startChunk = streamChunks().find((c) => c.type === 'start') as { streamSessionId?: string };
  if (typeof startChunk?.streamSessionId !== 'string') {
    throw new Error('start chunk 未发出——PM chat loop 尚未启动');
  }
  return startChunk.streamSessionId;
}

beforeEach(() => {
  // ── DB：真实 SQLite + 会话边界数据域（inst-pm leader + inst-researcher 成员） ──
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-researcher']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'interrupt-cascade' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-researcher', false);
  sessChatId = sess.id;

  // ── 真实路由链：bridge → RouterService → AgentRunner → mock 子进程壳 ──
  __resetDispatchRegistryForTest();
  __clearLaneForTest();
  __setMemoryProviderForTest(stubMemoryProvider);
  sentMsgs.length = 0;
  capturedConfigs.length = 0;
  subChildAborts.length = 0;
  vi.mocked(createLLMProvider).mockReset();
  subRunner = new AgentRunner({
    agentAssignmentId: 'inst-researcher',
    agentUserId: 'agent-inst-researcher',
    workspaceId: 'ws',
    warmPool: new WarmPool({ spawn: vi.fn().mockResolvedValue(mkSubChild()) }),
  });
  // 占位主 agent runner（纯记录、无断言消费）：单链止损 / stopAll 的例外投递
  // 会叫起队长（inst-pm）——夹具不注册时每次落定都走 AL-R17 的 error 留痕
  //（绿用例的日志噪声）。executeTask 立即返回即回合落幕，不注册车道、不触碰
  // 被断言状态；stopAll 错误路径用例自建空 Map 的 RouterService，不受此影响
  const pmPlaceholder = {
    executeTask: vi.fn(async (t: { streamSessionId?: string }): Promise<{ streamSessionId: string }> => ({
      streamSessionId: t.streamSessionId ?? 'ss-pm-placeholder',
    })),
    steer: vi.fn((): boolean => false),
    hasActiveForSession: vi.fn((): boolean => false),
  } as unknown as AgentRunner;
  routerSvc = new RouterService({
    runners: new Map([
      ['inst-researcher', subRunner],
      ['inst-pm', pmPlaceholder],
    ]),
  });
  setBridgeRouter(routerSvc);

  // ── process.send：全部 IPC 记录 + 内部事件转交真实桥（orchestration-e2e 模式） ──
  process.send = ((msg: unknown): boolean => {
    sentMsgs.push(msg);
    const m = msg as InternalEventMsg;
    if (m?.type === INTERNAL_EVENT_MSG) handleChildMessage(msg);
    return true;
  }) as NonNullable<typeof process.send>;
});

afterEach(async () => {
  process.send = originalSend;
  setBridgeRouter(null);
  routerSvc?.stop();
  routerSvc = null;
  subRunner = null;
  setAbortResolver(null);
  __clearLaneForTest();
  // 兜底清理在途 dispatch（失败注入幂等——已 settle 的走 miss 路径仅 warn）
  for (const cfg of capturedConfigs) {
    if (cfg.taskId) handleTaskReply({ task_id: cfg.taskId, status: 'failed', body: '测试清理' });
  }
  __resetMemoryProviderForTest();
  // 等清理注入驱动的仍在途 PM chat loop 落幕（用例中适数抛错时 loopDone 未 await）——
  // 否则 straggler 在 closeDb 后懒重开 DB，下一用例 beforeEach 撞 UNIQUE workspaces.id
  await new Promise((resolve) => setTimeout(resolve, 50));
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ══════════════════════════════════════════════════════════════════════════
// 场景 1（H1 裁决·预期绿）：同步 dispatch 链的中断级联——ID 全链对齐 + 广播到达
// ══════════════════════════════════════════════════════════════════════════

describe('T0 场景 1：同步 dispatch——中止 PM 流后 ID 全链对齐、子链不受级联（H1 裁决）', () => {
  it('PM 流在派发后被中止 → PM 回合落幕 + subStreamSessionId 全链对齐 + 在途子链不受影响（非阻塞模型）', async () => {
    // PM 首轮：一个 dispatch:researcher（派发不等待——Task 3 起 PM 回合不再
    // 挂起等子链；mock LLM 每轮重复同一 dispatch，由真实防循环守卫落幕）
    mockProviderMultiRound([
      [
        {
          type: 'tool_use',
          toolCall: { id: 'c-sync', name: 'dispatch:researcher', arguments: { task: '调研 X' } },
        },
        { type: 'done', finishReason: 'tool_use' },
      ],
    ]);
    const pmSsi = 'ss-pm-sync';
    const loopDone = runChatLoop(sessChatId, '去调研', makeConfig(), makeContext(pmSsi));

    // 等派发链闭合：dispatch 事件 → 真桥 → routeDispatch → 子 runner executeTask
    await waitForCapture(1);
    const subCfg = capturedConfigs[0]!;
    const chainId = subCfg.taskId;
    if (typeof chainId !== 'string') throw new Error('TaskConfig 缺 taskId——派发链未闭合');
    const dispatchEvt = internalEvents('io.momo-studio.dispatch')[0]!;
    const spawnedSubSsi = subCfg.streamSessionId;
    const realPmSsi = pmStreamIdFromStartChunk();

    // 用户按下停止（中止 PM 本流——旧阻塞模型此处在等子链）
    abortPmStream(realPmSsi);
    const result = await loopDone;

    // ── PM 侧收尾：回合落幕（载体换新——Task 3 派发不等待后 PM 不再阻塞在
    //    dispatch 上，旧『(中断)』文案属阻塞等待模型；本 mock 忽略 abort 信号，
    //    回合由真实防循环守卫强制终止，落幕本身即被锁对象）
    expect(typeof result).toBe('string');
    const endChunk = streamChunks().find((c) => c.type === 'end') as { finishReason: string };
    expect(endChunk?.finishReason).toBeDefined();

    // ── H1 裁决点：ID 全链对齐（PM 预生成 → dispatch 事件 → routeDispatch
    //    spawn 用值 → 注册表，四点同值——P0-7 ID 回收病理不复发；原第五点
    //    abort_dispatch 广播目标随阻塞等待退役，见下方非级联断言）
    expect(dispatchEvt.content.sub_stream_session_id).toBe(spawnedSubSsi);
    expect(dispatchRegistry.get(chainId)?.subStreamSessionId).toBe(spawnedSubSsi);

    // ── 非阻塞模型语义：中止 PM 本流不级联子链——无 abort_dispatch 事件、
    //    子壳零 abort 下发、链保持 in_flight（单链止损归 cancelChain，见下方
    //    B3 用例；会话止损归 stopAll——D14 口径）
    expect(internalEvents('io.momo-studio.abort_dispatch')).toHaveLength(0);
    expect(subChildAborts).toHaveLength(0);
    expect(dispatchRegistry.get(chainId)?.status).toBe('in_flight');
  }, 10_000);
});

// ══════════════════════════════════════════════════════════════════════════
// B3 中断级联单测（spec 2026-10-13 §7.5 / §7.6；P2 停止切片起 §7.3 回合级
// abortTurn 退役，其级联断言并入 stopAll，spec 2026-11-24 §8）：
// stopAll / cancelChain——seed 车道 + 链注册表 + subRunner 活跃流，
// 直接驱动主进程 API（IPC 接线是 B2 范畴，此处锁 RouterService 语义）
// ══════════════════════════════════════════════════════════════════════════

function seedChain(input: {
  taskId: string;
  subStreamSessionId?: string;
  pmStreamSessionId?: string;
  sessionId?: string;
}): void {
  dispatchRegistry.register({
    taskId: input.taskId,
    pmAssignmentId: 'inst-pm',
    subAssignmentId: 'inst-researcher',
    sessionId: input.sessionId ?? sessChatId,
    ...(input.subStreamSessionId !== undefined ? { subStreamSessionId: input.subStreamSessionId } : {}),
    ...(input.pmStreamSessionId !== undefined ? { pmStreamSessionId: input.pmStreamSessionId } : {}),
    isFollowupRound: false,
  });
}

/** 在 subRunner 上种一条活跃流（观察 broadcastAbortDispatch 的 abort 交付） */
async function seedActiveStream(streamSessionId: string, executionSessionId = sessChatId): Promise<void> {
  await subRunner!.executeTask({
    taskId: `task-${streamSessionId}`,
    executionSessionId,
    body: `子任务 ${streamSessionId}`,
    streamSessionId,
  });
}

/** 经真实 routeDispatch 注册一条链（锚点落库 + 账本投影 + 子 runner 真实派发） */
async function dispatchEvtIn(taskId: string, subStreamSessionId?: string): Promise<void> {
  await routerSvc!.routeEvent(
    {
      getType: () => 'io.momo-studio.dispatch',
      getContent: () => ({
        body: `任务 ${taskId}`,
        task_id: taskId,
        dispatch_from: 'inst-pm',
        dispatch_to: 'inst-researcher',
        ...(subStreamSessionId !== undefined ? { sub_stream_session_id: subStreamSessionId } : {}),
      }),
      getSender: () => 'agent-inst-pm',
      getRoomId: () => sessChatId,
    },
    'owner',
    null,
    'inst-researcher',
  );
}

/** 经真实 routeTaskReply 落定一条链（settle + 落行 + 投递队列） */
async function settleEvtIn(taskId: string, body: string): Promise<void> {
  await routerSvc!.routeEvent(
    {
      getType: () => 'io.momo-studio.task_reply',
      getContent: () => ({ task_id: taskId, status: 'completed', body, reply_to: 'inst-pm' }),
      getSender: () => 'agent-inst-researcher',
      getRoomId: () => sessChatId,
    },
    'owner',
    null,
    'inst-pm',
  );
}

describe('B3 中断级联：stopAll / cancelChain（abortTurn 已退役，级联断言并入 stopAll）', () => {
  it('stopAll 级联：链取消 + 流中止 + 零补投零新唤醒（原 abortTurn 执行序用例并入，spec §7.5 / §11.3-11）', async () => {
    registerLane(sessChatId, { taskId: null, streamSessionId: 'ss-pm-turn', assignmentId: 'inst-pm' });
    seedChain({ taskId: 't-a', subStreamSessionId: 'ss-sub-a', pmStreamSessionId: 'ss-pm-turn' });
    seedChain({ taskId: 't-old', pmStreamSessionId: 'ss-pm-ancient' });
    dispatchRegistry.settle('t-old', 'completed', '陈年回执');
    await seedActiveStream('ss-sub-a');
    await new Promise((resolve) => setTimeout(resolve, 3)); // 保证 t-old.completedAt < 本回合窗口锚点

    // 执行序（先断链再断流）由 stopAll 步骤②→③结构保证（router-service 六步
    // 注释）；原 abortTurn 的 resolver 探针随方法退役拆除，此处锁级联结果：
    // 链 cancelled + 子流 abort 到达 + PM 车道不因此唤醒
    const routeChatSpy = vi.spyOn(routerSvc!, 'routeUserChat');

    const r = routerSvc!.stopAll(sessChatId);
    expect(r).toEqual({ stoppedStreams: 1, cancelledChains: 1 });
    expect(subChildAborts.some((a) => a.streamSessionId === 'ss-sub-a')).toBe(true);
    expect(dispatchRegistry.get('t-a')?.status).toBe('cancelled');

    // PM forcedExit 空闲边沿：老链在补投窗口外不被落行 + cancelled 链迟到回执幂等忽略
    routerSvc!.onPmIdle(sessChatId, 'inst-pm', true, Date.now());
    expect(dispatchRegistry.settle('t-a', 'completed', '迟到回执')).toBeUndefined();
    expect(dispatchRegistry.get('t-a')?.status).toBe('cancelled');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(routeChatSpy).not.toHaveBeenCalled();
  }, 10_000);

  it('stopAll 无在途/无车道会话 → 幂等 no-op（原 abortTurn 车道空闲用例并入）', () => {
    expect(routerSvc!.stopAll('sess-no-lane')).toEqual({ stoppedStreams: 0, cancelledChains: 0 });
    expect(subChildAborts.length).toBe(0);
  });

  it('stopAll：全部流 aborted + 全链 cancelled + 投递队列清空（spec §7.5，Task 5 载体 receiptDelivery.clear）', async () => {
    // 三条链全部经真实 routeDispatch 注册（锚点落库——t-q 的回执要进「攒齐」
    // 待发集合，前提是同周期仍有在途链；直连注册不进锚点集，攒齐判定数不到）
    await dispatchEvtIn('t-s1', 'ss-sub-s1');
    await dispatchEvtIn('t-s2'); // 无 subStreamSessionId——取消时不广播
    await dispatchEvtIn('t-q');
    // t-q 先落一轮回执：同周期 t-s1/t-s2 在途 → INV-3 攒齐暂存（前提自证——
    // 摘掉本前提 stopAll 的 clear 断言即空转）
    await settleEvtIn('t-q', '排队回执');
    expect(routerSvc!.__receiptDeliveryForTest().heldItems(sessChatId).map((i) => i.taskId)).toEqual([
      't-q',
    ]);
    await seedActiveStream('ss-sub-other', 'sess-other'); // 他会话活跃流——不误杀
    const routeChatSpy = vi.spyOn(routerSvc!, 'routeUserChat');

    const r = routerSvc!.stopAll(sessChatId);
    expect(r).toEqual({ stoppedStreams: 1, cancelledChains: 2 });
    expect(dispatchRegistry.get('t-s1')?.status).toBe('cancelled');
    expect(dispatchRegistry.get('t-s2')?.status).toBe('cancelled');
    expect(subChildAborts.some((a) => a.streamSessionId === 'ss-sub-s1')).toBe(true);
    expect(subChildAborts.some((a) => a.streamSessionId === 'ss-sub-other')).toBe(false);

    // 待投递队列已清空（⓪ receiptDelivery.clear——stopAll 的队列态整会话删除，
    // 替代旧 pendingDeliveries 私有字段）——下一 idle 边沿不再投递排队回执
    expect(routerSvc!.__receiptDeliveryForTest().heldItems(sessChatId)).toEqual([]);
    routerSvc!.onPmIdle(sessChatId, 'inst-pm');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(routeChatSpy).not.toHaveBeenCalled();
  }, 10_000);

  it('cancelChain：subStreamSessionId / taskId 双入口 → 落回执行 + 广播；查无 / 已终态 / 空参 → not_found（spec §7.6）', async () => {
    seedChain({ taskId: 't-c1', subStreamSessionId: 'ss-sub-c1' });
    seedChain({ taskId: 't-c2', subStreamSessionId: 'ss-sub-c2' });
    seedChain({ taskId: 't-c3', subStreamSessionId: 'ss-sub-c3' });
    dispatchRegistry.settle('t-c3', 'failed', '已终态');
    await seedActiveStream('ss-sub-c1');

    expect(routerSvc!.cancelChain({ subStreamSessionId: 'ss-sub-c1' })).toEqual({ status: 'cancelled' });
    // 广播语义不变：subStreamSessionId 入口命中活跃流 → abort 下发
    expect(subChildAborts.some((a) => a.streamSessionId === 'ss-sub-c1')).toBe(true);
    // 链终态：Task 6 起单链止损落回执行（done + userStopped）——旧 cancelled
    // 终态退役；迟到回执幂等门（非 in_flight → undefined）两种终态等效
    expect(dispatchRegistry.get('t-c1')?.status).toBe('done');
    expect(dispatchRegistry.get('t-c1')?.userStopped).toBe(true);

    expect(routerSvc!.cancelChain({ taskId: 't-c2' })).toEqual({ status: 'cancelled' });
    expect(dispatchRegistry.get('t-c2')?.status).toBe('done');
    expect(dispatchRegistry.get('t-c2')?.userStopped).toBe(true);

    expect(routerSvc!.cancelChain({ subStreamSessionId: 'ss-sub-c1' })).toEqual({ status: 'not_found' }); // 已终态（幂等）
    expect(routerSvc!.cancelChain({ subStreamSessionId: 'ss-none' })).toEqual({ status: 'not_found' }); // 查无
    expect(routerSvc!.cancelChain({ taskId: 't-c3' })).toEqual({ status: 'not_found' }); // 已终态
    expect(routerSvc!.cancelChain({})).toEqual({ status: 'not_found' }); // 空参
  }, 10_000);

  // ── B6 补齐（spec §11.3-12 主进程侧 / §11.3-15 两分支）────────────────────
  // 上方 cancelChain 用例锁「双入口 + not_found 幂等」，但 t-c2 随即被自身
  // 调用取消——从未断言「停止单链时兄弟链与 PM 流不受影响」。下方两用例补齐：
  //   1. 链级隔离（§11.3-12）：单链 cancelChain 后兄弟链仍 in_flight、PM 车道
  //      与 PM 流零触碰（renderer 侧 DispatchChip 行为由 B5 测试覆盖，此处锁
  //      主进程 cancelChain 的隔离语义）
  //   2. stopAll 错误路径（§11.3-15，原 abortTurn 用例并入）：无车道会话已有
  //      专项——此处补「runner 缺失」（runners 空 Map——用户停掉全部 agent /
  //      重启中）与「链已终态」两分支的幂等 no-op

  it('cancelChain 单链停止：兄弟链仍 in_flight + PM 流/车道零触碰（spec §11.3-12 主进程侧）', async () => {
    // 同一 PM 流名下两条在途链——DispatchChip「停止单链」的主进程侧形态
    registerLane(sessChatId, { taskId: null, streamSessionId: 'ss-pm-chips', assignmentId: 'inst-pm' });
    seedChain({ taskId: 't-x1', subStreamSessionId: 'ss-sub-x1', pmStreamSessionId: 'ss-pm-chips' });
    seedChain({ taskId: 't-x2', subStreamSessionId: 'ss-sub-x2', pmStreamSessionId: 'ss-pm-chips' });
    await seedActiveStream('ss-sub-x1');
    await seedActiveStream('ss-sub-x2');
    // PM 流中止解析器探针——cancelChain 不得触碰 PM 流（生产链 abortStreamBySessionId）
    const pmAbortProbe = vi.fn(() => false);
    setAbortResolver(pmAbortProbe);

    expect(routerSvc!.cancelChain({ subStreamSessionId: 'ss-sub-x1' })).toEqual({ status: 'cancelled' });

    // 单链：aborted + 落回执行（done + userStopped，Task 6）
    expect(subChildAborts.some((a) => a.streamSessionId === 'ss-sub-x1')).toBe(true);
    expect(dispatchRegistry.get('t-x1')?.status).toBe('done');
    expect(dispatchRegistry.get('t-x1')?.userStopped).toBe(true);

    // 兄弟链不受影响：仍 in_flight、零 abort 下发
    expect(dispatchRegistry.get('t-x2')?.status).toBe('in_flight');
    expect(subChildAborts.some((a) => a.streamSessionId === 'ss-sub-x2')).toBe(false);

    // PM 流不受影响：车道仍占（PM chat loop 继续在 dispatch-wait 等兄弟回执）+
    // PM 流中止解析器从未被调用 + 无 PM ssi 的 abort 下发
    expect(getLane(sessChatId)?.streamSessionId).toBe('ss-pm-chips');
    expect(pmAbortProbe).not.toHaveBeenCalled();
    expect(subChildAborts.some((a) => a.streamSessionId === 'ss-pm-chips')).toBe(false);
  }, 10_000);

  it('stopAll 错误路径：runner 缺失 / 链已终态——幂等 no-op 不抛错（spec §11.3-15，原 abortTurn 用例并入）', () => {
    // 车道占 + 本会话名下：一条已终态链（completed）+ 一条在途孤儿链（其子
    // agent 无 runner 持有）。runner 缺失 = runners 空 Map（用户停掉全部 agent /
    // 进程重启中的 boot 形态）——构造专用 RouterService，registry 与 lane 为
    // 模块级共享态，与生产单实例视角一致
    registerLane(sessChatId, { taskId: null, streamSessionId: 'ss-pm-err', assignmentId: 'inst-pm' });
    seedChain({ taskId: 't-done', subStreamSessionId: 'ss-sub-done', pmStreamSessionId: 'ss-pm-err' });
    dispatchRegistry.settle('t-done', 'completed', '已终态回执');
    seedChain({ taskId: 't-orphan', subStreamSessionId: 'ss-sub-orphan', pmStreamSessionId: 'ss-pm-err' });
    const noRunnerSvc = new RouterService({ runners: new Map() });

    // 不抛错；无 runner 持有流（步骤③零中止），孤儿链仍在 registry 层取消
    expect(noRunnerSvc.stopAll(sessChatId)).toEqual({ stoppedStreams: 0, cancelledChains: 1 });

    // 链已终态：cancelBySession 跳过非在途链——保持 done 不被翻转（settle 将
    // completed/failed 统一收敛为内部态 'done'）
    expect(dispatchRegistry.get('t-done')?.status).toBe('done');
    // 在途孤儿链：registry 层仍取消（迟到回执不再唤醒 PM）——广播空循环无害
    expect(dispatchRegistry.get('t-orphan')?.status).toBe('cancelled');
    // 零 abort 下发（无 runner 持有流）
    expect(subChildAborts.length).toBe(0);
  });
});
