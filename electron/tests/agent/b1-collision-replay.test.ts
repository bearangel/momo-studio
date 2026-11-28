// electron/tests/agent/b1-collision-replay.test.ts
//
// B1 撞车注入的端到端回归锁（13-D1c 修复环 Important 2 / Minor 4）——评审探针
// （S1 / S2 时序）转正式用例。链路全真实：主进程侧真实 RouterService + 投递
// 队列 + 占道循环 → mock runner 的 steer 与 AgentRunner.steer 线协议逐字同形
// → 直接投进真实 runtime-entry 的 runChatLoop 监听器 → 子进程 drain 贴标签 →
// steer chunk 经真实 stream-relay 落 message_events → 真实 rebuildSessionContext
// 重建「之后回合」的上下文。
//
// 断言四件事（每格）：
//   ① 注入载荷带 injectKind='receipt' + receipt 载荷 + forceRoll（§6.8）；
//   ② 库里**不带** receipt 标记的 steer 事件 0 条（用户补充行不因回执产生）；
//   ③ 重建后的历史无 [用户中途补充]（§6.9：只有用户插话叫用户中途补充）；
//   ④ 之后回合的上下文里该回执**恰好一次**（D18 / §5 INV——回执行与注入行
//      只呈现一份；S2 形态修复前是两次，评审探针实测 receiptTitle_count=2）。
//
// fixture 保真度（momo-test-rules）：真实 SQLite + 真实投递/占道/重建全链；
// mock 只落在 LLM provider（chatStream 流形）与 runner 进程边界（steer 直接
// 投真实子进程监听器——与生产 child.send 同一载荷形状）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { RouterService, type InternalEvent, __resetCycleInjectForTest } from '../../src/main/agent/router-service';
import { registerLane, tryClaimLane, __clearLaneForTest } from '../../src/main/agent/session-lane';
import { insertMessage, hasReceiptRow } from '../../src/main/storage/messages/repo';
import { DISPATCH_EVENT_TYPE, TASK_REPLY_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import { __resetCycleStateForTest } from '../../src/main/agent/dispatch-wait';
import { runChatLoop, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import { createLLMProvider } from '../../src/main/agent/llm-provider';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import { buildToolRegistry } from '../../src/main/agent/tools';
import { __setMemoryProviderForTest, __resetMemoryProviderForTest } from '../../src/main/memory';
import { emitChildIpcMessage } from './child-ipc-sim';
import {
  __routeChunkToBufferForTest,
  __flushEventBufferForTest,
  __resetEventBufferForTest,
} from '../../src/main/agent/stream-relay';
import { rebuildSessionContext } from '../../src/main/agent/turn-reconstructor';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-b1-collision-replay-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sess = '';
const steerIpc: Array<Record<string, unknown>> = [];
const sentChunks: StreamChunk[] = [];
const originalSend = process.send;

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

/** 与 AgentRunner.steer 的线协议逐字同形（agent-runner.ts 的 child.send 载荷）——
 * steer 直接投真实子进程监听器（emitChildIpcMessage） */
function mkRunner(): { runner: AgentRunner; executeTask: ReturnType<typeof vi.fn>; steer: ReturnType<typeof vi.fn> } {
  const executeTask = vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
    streamSessionId: t.streamSessionId,
  }));
  const steer = vi.fn(
    (
      streamSessionId: string,
      body: string,
      context?: unknown,
      injectKind?: string,
      cycleEnded?: string,
      opts?: { receipt?: unknown; forceRoll?: boolean },
    ): boolean => {
      const payload = {
        type: 'steer',
        streamSessionId,
        body,
        ...(context ? { context } : {}),
        ...(injectKind ? { injectKind } : {}),
        ...(cycleEnded ? { cycleEnded } : {}),
        ...(opts?.receipt ? { receipt: opts.receipt } : {}),
        ...(opts?.forceRoll === true ? { forceRoll: true } : {}),
      };
      steerIpc.push(payload);
      emitChildIpcMessage(payload);
      return true;
    },
  );
  const runner = {
    executeTask,
    steer,
    notifyTaskReply: vi.fn(async (): Promise<void> => undefined),
    abortTasksBySession: vi.fn((): boolean => false),
    hasActiveForSession: (): boolean => false,
  } as unknown as AgentRunner;
  return { runner, executeTask, steer };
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
    subAgents: [],
    skills: [],
    mcpNames: [],
    allowedTools: [],
    deniedTools: [],
    isLeader: true,
    devMode: false,
    maxToolCalls: -1,
    contextWindow: 0,
    outputTokens: 0,
    ...overrides,
  };
}

function makeLoopContext(ssi: string): RuntimeContext {
  const mockWsFs = {
    readFile: vi.fn().mockResolvedValue(Buffer.from('mock file content')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    listDir: vi.fn().mockResolvedValue([]),
    assertInWorkspace: (p: string) => path.resolve('/tmp/test', p),
  } as unknown as WorkspaceFS;
  const mockSkillRegistry = { list: () => [], getIndex: () => '' } as unknown as RuntimeContext['skillRegistry'];
  return {
    wsFs: mockWsFs,
    skillRegistry: mockSkillRegistry,
    tools: [],
    systemPrompt: 'You are a helpful assistant.',
    workspaceId: 'ws',
    workspaceDir: '/tmp/test',
    creatorUserId: '@owner:test',
    roomId: sess,
    streamSessionId: ssi,
    sendStreamChunk: () => {},
    toolModules: buildToolRegistry({
      wsFs: mockWsFs,
      workspaceId: 'ws',
      workspaceDir: '/tmp/test',
      creatorUserId: '@owner:test',
      skillRegistry: mockSkillRegistry,
      streamSessionId: ssi,
      roomId: sess,
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [], deniedTools: [] },
    }),
  };
}

function text(content: string): StreamDelta {
  return { type: 'text', content };
}
function done(finishReason: 'stop'): StreamDelta {
  return { type: 'done', finishReason };
}

function chatStreamCalls(): Array<Array<{ role: string; content: string }>> {
  const provider = vi.mocked(createLLMProvider).mock.results[0]!.value as {
    chatStream: ReturnType<typeof vi.fn>;
  };
  return provider.chatStream.mock.calls.map((call) => call[0] as Array<{ role: string; content: string }>);
}

/** 库里 steer 事件的无标记条数（回执注入 payload 带 receipt 字段；用户补充不带） */
function unmarkedSteerEventCount(): number {
  const events = getDb()
    .prepare(
      `SELECT e.payload_json AS payload
         FROM message_events e JOIN messages m ON m.id = e.message_id
        WHERE m.session_id = ? AND e.event_type = 'steer'`,
    )
    .all(sess) as Array<{ payload: string }>;
  return events.filter((e) => !/"receipt"\s*:/.test(e.payload)).length;
}

/** 端到端四断言（每格共用）：注入形状 + 无用户补充行 + 历史无标签 + 回执恰一次 */
function assertCollisionReplay(expectations: {
  taskId: string;
  bodyNeedle: string;
}): void {
  __flushEventBufferForTest();
  // ② 库里无标记 steer 事件 0 条（回执注入带 receipt 标记——用户补充行不因回执产生）
  expect(unmarkedSteerEventCount()).toBe(0);
  // ① 注入载荷形状（§6.8）
  expect(steerIpc).toHaveLength(1);
  expect(steerIpc[0]).toMatchObject({ injectKind: 'receipt', forceRoll: true });
  // ③④ 之后回合的重建（与 T+1 同口径）：无用户补充标签、回执恰好一次
  const ctx = rebuildSessionContext(sess);
  const all = ctx.messages.map((m) => `[${m.role}] ${m.content}`).join('\n');
  expect(all.includes('[用户中途补充]')).toBe(false);
  const titleOccurrences = (all.match(/【dispatch 回执自动送达】任务链/g) ?? []).length;
  expect(titleOccurrences).toBe(1);
  expect(all).toContain(expectations.bodyNeedle);
}

describe('B1 撞车注入端到端（主进程 → 子进程监听器 → 落库 → 历史重建）', () => {
  let svc: RouterService;
  let pm: ReturnType<typeof mkRunner>;
  let sub: ReturnType<typeof mkRunner>;

  beforeEach(() => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    process.env.AP_USER_DATA_DIR = tmpRoot;
    runMigrations();
    __resetEventBufferForTest();
    const db = getDb();
    db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
    for (const inst of ['inst-pm', 'inst-sub']) seedAgentInstance(inst);
    const s = insertSession({ workspaceId: 'ws', title: 'b1-collision-replay' });
    addSessionMember(s.id, 'inst-pm', true);
    addSessionMember(s.id, 'inst-sub', false);
    sess = s.id;
    __resetCycleStateForTest();
    __resetDispatchRegistryForTest();
    __resetCycleInjectForTest();
    __clearLaneForTest();
    steerIpc.length = 0;
    sentChunks.length = 0;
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
    } as never);
    // 子进程上行：chunk → 真实 stream-relay 落库
    process.send = ((msg: unknown): boolean => {
      const m = msg as { type?: string };
      if (m?.type && m.type !== 'runtime-ready' && m.type !== 'momo-internal-event') {
        sentChunks.push(msg as StreamChunk);
        __routeChunkToBufferForTest(msg as StreamChunk);
      }
      return true;
    }) as NonNullable<typeof process.send>;

    pm = mkRunner();
    sub = mkRunner();
    const runners = new Map<string, AgentRunner>();
    runners.set('inst-pm', pm.runner);
    runners.set('inst-sub', sub.runner);
    svc = new RouterService({ runners, ensureRunner: vi.fn(async (): Promise<void> => undefined) });
  });

  afterEach(() => {
    __flushEventBufferForTest();
    svc.stop();
    process.send = originalSend;
    __resetMemoryProviderForTest();
    __resetEventBufferForTest();
    __resetCycleStateForTest();
    __resetDispatchRegistryForTest();
    __resetCycleInjectForTest();
    __clearLaneForTest();
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('S2 生产形态：占道在握（车道未登记）→ 回执落定叫起等登记 → 第 2 趟注入 → 后续回合回执恰一次、无用户补充行', async () => {
    // 生产撞车的真实时序（评审探针 S2）：tryClaimLane 占道在握（activeTasks 未
    // 置、车道未登记）→ 回执落定判空闲 → 叫起 → 占道循环 c 步等登记 → 用户回合
    // executeTask resolve 后 registerLane 唤醒 → 第 2 趟 a 步按 §6.8 通道注入。
    // 该形态下回执行早于回合首行（窗外）——修复前「窗内才去重」会让回执行与
    // 注入行双份呈现（探针实测 receiptTitle_count=2）
    let call = 0;
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => { releaseGate = r; });
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        call += 1;
        if (call === 1) {
          await gate; // 首轮 LLM 请求挂起——等主进程侧完成车道登记与注入
          yield text('正在处理你的消息');
          yield done('stop');
        } else {
          yield text('收到结果，去验收');
          yield done('stop');
        }
      }),
    } as never);
    const SSI = 'ssi-replay-s2';
    // ① 用户消息落行 + 派发占道（生产：dispatchChatTask 的 tryClaimLane 已握、
    //    executeTask 卡在运行时拉起上——车道尚未登记）
    insertMessage({ sessionId: sess, sender: 'owner', eventType: 'm.room.message', body: '帮我把活派出去' });
    const release = tryClaimLane(sess, 'inst-pm');
    expect(release).not.toBeNull();
    // ② 派一条链（真实 routeDispatch：注册链 + 周期锚点）——队长车道仍未登记
    await svc.routeEvent(
      {
        getType: () => DISPATCH_EVENT_TYPE,
        getContent: () => ({ body: '任务 t-s2', task_id: 't-s2', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub', sub_stream_session_id: 'ss-t-s2' }),
        getSender: () => 'agent-inst-pm',
        getRoomId: () => sess,
      } as InternalEvent,
      'owner', null, 'inst-sub',
    );
    // ③ 回执落定：行先落库；判空闲 → 叫起 → 占道循环 c 步等登记
    await svc.routeEvent(
      {
        getType: () => TASK_REPLY_EVENT_TYPE,
        getContent: () => ({ task_id: 't-s2', status: 'completed', body: '做完了：改了三个文件', tool_calls_used: 2, reply_to: 'inst-pm' }),
        getSender: () => 'agent-inst-sub',
        getRoomId: () => sess,
      } as InternalEvent,
      'owner', null, 'inst-pm',
    );
    expect(steerIpc).toHaveLength(0); // 登记前不注入
    expect(hasReceiptRow(sess, 't-s2', 1, 'completed')).toBe(true);
    await new Promise((r) => setTimeout(r, 8)); // 让回合首行的 created_at 严格晚于回执行（生产的真实间隔）
    // ④ 用户回合启动：真实 runChatLoop（首轮请求挂起在 gate 上，监听器已注册）
    const loop = runChatLoop(sess, '帮我把活派出去', makeConfig(), makeLoopContext(SSI), undefined, undefined, undefined, SSI);
    await vi.waitFor(() => expect(chatStreamCalls().length).toBe(1));
    // ⑤ 用户回合 executeTask resolve 后的车道登记（生产 registerLane 的位置）
    //    ——叫起的等待方被唤醒 → 第 2 趟 a 步注入
    registerLane(sess, { taskId: null, streamSessionId: SSI, assignmentId: 'inst-pm' });
    await vi.waitFor(() => { if (steerIpc.length !== 1) throw new Error(`steerIpc=${steerIpc.length}`); });
    releaseGate();
    await loop;
    await vi.waitFor(() => { if (chatStreamCalls().length < 2) throw new Error('第 2 轮未到'); });
    const round2User = (chatStreamCalls()[1] ?? []).filter((m) => m.role === 'user').map((m) => m.content);
    expect(round2User.some((c) => c.startsWith('[子 agent 已返回]'))).toBe(true); // 注入进了本回合
    assertCollisionReplay({ taskId: 't-s2', bodyNeedle: '做完了：改了三个文件' });
  });

  it('S1 形态（车道先登记、忙态探测为假）：撞车注入 → 后续回合回执恰一次（行为不变锁）', async () => {
    // 人工时序（原 B1 夹具形态）：车道条目在场、hasActiveForSession 仍 false。
    // 生产里到不了（activeTasks.set 早于 registerLane），保留为行为不变锁：
    // 修复 Important 2 后该形态依旧「恰一次」（本就窗内跳过）
    let call = 0;
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => { releaseGate = r; });
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        call += 1;
        if (call === 1) {
          await gate;
          yield text('正在处理你的消息');
          yield done('stop');
        } else {
          yield text('收到结果，去验收');
          yield done('stop');
        }
      }),
    } as never);
    const SSI = 'ssi-replay-s1';
    insertMessage({ sessionId: sess, sender: 'owner', eventType: 'm.room.message', body: '开工' });
    // 派一条链 + 车道条目先行登记（S1 的人工形状）
    await svc.routeEvent(
      {
        getType: () => DISPATCH_EVENT_TYPE,
        getContent: () => ({ body: '任务 t-s1', task_id: 't-s1', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub', sub_stream_session_id: 'ss-t-s1' }),
        getSender: () => 'agent-inst-pm',
        getRoomId: () => sess,
      } as InternalEvent,
      'owner', null, 'inst-sub',
    );
    registerLane(sess, { taskId: null, streamSessionId: SSI, assignmentId: 'inst-pm' });
    const loop = runChatLoop(sess, '开工', makeConfig(), makeLoopContext(SSI), undefined, undefined, undefined, SSI);
    await vi.waitFor(() => expect(chatStreamCalls().length).toBe(1));
    // 回执落定：decideDelivery 判空闲（hasActiveForSession=false）→ 叫起 →
    // 占道循环 a 步（车道在场）→ 注入当前回合
    await svc.routeEvent(
      {
        getType: () => TASK_REPLY_EVENT_TYPE,
        getContent: () => ({ task_id: 't-s1', status: 'completed', body: '做完了：改了三个文件', tool_calls_used: 2, reply_to: 'inst-pm' }),
        getSender: () => 'agent-inst-sub',
        getRoomId: () => sess,
      } as InternalEvent,
      'owner', null, 'inst-pm',
    );
    await vi.waitFor(() => { if (steerIpc.length !== 1) throw new Error(`steerIpc=${steerIpc.length}`); });
    releaseGate();
    await loop;
    await vi.waitFor(() => { if (chatStreamCalls().length < 2) throw new Error('第 2 轮未到'); });
    assertCollisionReplay({ taskId: 't-s1', bodyNeedle: '做完了：改了三个文件' });
  });

  it('叫起送达（无注入事件）的回执：之后回合的上下文里从回执行恰一次', async () => {
    // D18 / §6.7：经叫起送达的回执没有注入事件——回执行是唯一呈现形态，
    // 去重放开后不得被误跳（Elsewhere：families 无同键注入 → 回执行保留）
    await svc.routeEvent(
      {
        getType: () => DISPATCH_EVENT_TYPE,
        getContent: () => ({ body: '任务 t-wake', task_id: 't-wake', dispatch_from: 'inst-pm', dispatch_to: 'inst-sub', sub_stream_session_id: 'ss-t-wake' }),
        getSender: () => 'agent-inst-pm',
        getRoomId: () => sess,
      } as InternalEvent,
      'owner', null, 'inst-sub',
    );
    // 回执落定（无占道、无车道 → 正常叫起路径）
    await svc.routeEvent(
      {
        getType: () => TASK_REPLY_EVENT_TYPE,
        getContent: () => ({ task_id: 't-wake', status: 'completed', body: '做完了：改了三个文件', tool_calls_used: 2, reply_to: 'inst-pm' }),
        getSender: () => 'agent-inst-sub',
        getRoomId: () => sess,
      } as InternalEvent,
      'owner', null, 'inst-pm',
    );
    await vi.waitFor(() => { if (pm.executeTask.mock.calls.length !== 1) throw new Error(`wake turns=${pm.executeTask.mock.calls.length}`); });
    expect(steerIpc).toHaveLength(0); // 叫起送达：零注入
    __flushEventBufferForTest();
    const ctx = rebuildSessionContext(sess);
    const all = ctx.messages.map((m) => `[${m.role}] ${m.content}`).join('\n');
    const titleOccurrences = (all.match(/【dispatch 回执自动送达】任务链/g) ?? []).length;
    expect(titleOccurrences).toBe(1); // 回执行恰一次（未被误跳）
    expect(all).toContain('做完了：改了三个文件');
  });
});
