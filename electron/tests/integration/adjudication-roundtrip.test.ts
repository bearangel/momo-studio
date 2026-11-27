// electron/tests/integration/adjudication-roundtrip.test.ts
//
// P2 调度线性化收官回归锁（spec 2026-11-22-dispatch-scheduling-linearization-design
// §5.1-§5.4 全链）——一条用例走完裁决协议闭环，证明 T1-T5 五件交付在真实消费链
// 上贯通：
//
//   ① dispatch 建链（routeDispatch 真实链：registry register + ledgerInsertDispatch
//      → task in_progress + run#1 + assignee 落列）
//   ② 子 agent 回合内真实执行 request_adjudication（runTaskChatLoop 直调范式参照
//      task-reply-return-chain.test.ts：mock child 收 task-config 后在本进程跑真实
//      runtime-entry 循环，LLM mock 产出工具调用；signalAdjudication 由
//      runTaskChatLoop 按 dispatchContext 注入——不经手写构造）→ 回合以
//      needs_input + adjudication 载荷收尾（runtime-entry §5.2 换装逻辑真实执行）
//   ③ 信封经真实 internal-event-bridge（process.send 桩 → handleChildMessage →
//      RouterService.routeEvent）→ routeTaskReply：链 in_flight+outcome='needs_input'
//      （不进 done）+ run#1/task waiting_human + **human_requests 零行**（队长不是
//      human）+ 统一回执行即时落库（D11：正文含裁决模板）+ **例外回执立即叫起**
//      （INV-4：PM child 恰一条 turnKind='wake' 回合——旧「链事件不唤醒队长」随
//      阻塞模型退役）；迟到 task-end 的 runner 自动提交被 run 状态机非法边
//      （waiting_human → submitted）拦下——等人态原样保留
//   ④ 队长拍板：dispatch followup(taskId) 带裁决指令（同桥真实 routeDispatch）→
//      run#1 cancelled('followup 重派复位') + run#2 产生 + 链回 in_flight（round=2，
//      outcome 清零）+ 子 agent 原 runtime 常驻复用（releaseResident → acquire 不
//      再 spawn——P1 §4.1 常驻在裁决等待期生效的端到端证据）
//   ⑤ 子 agent run#2 交付（task_reply completed → ledgerSettleDispatch → submitRun）
//      → run#2 submitted + **全程零用户验收卡**（human_requests 仍零行）+ 回执
//      即时落行（D11 / AL-R16：与第 1 轮 needs_input 各一行——旧 A9「同链只落
//      一行」查重口径已退役）；周期已闭合 → 投递判定按迟到丢弃（§6.4 出队第 1 步，
//      零叫起）；run#2 迟到 task-end 是同 run 重复钩子（submitted 幂等闸）
//   ⑥ 队长 accept_task（真实 TaskTools.execute，ctx 无 taskId——验收权限闸放行）
//      → run#2 accepted + 任务 completed（两段式验收闭环）
//
// fixture 保真度（momo-test-rules）：真实 SQLite（tmp + AP_USER_DATA_DIR +
// runMigrations）+ 真实 RouterService / internal-event-bridge / dispatchRegistry /
// dispatch-task-ledger / lifecycle-runs / AgentRunner / WarmPool / runTaskChatLoop /
// TaskTools 全链；mock 只落在 LLM provider、子进程壳（child 对象）与 process.send
// 桩（信封按生产信封原样转发进真实桥）——task-reply-return-chain.test.ts +
// dispatch-race-regression.test.ts 同款拼装。
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';

// extraction 最小 mock，防真实提取链跨模块读写测试库（dispatch-race 同款）
vi.mock('../../src/main/memory/extraction', () => ({
  scheduleExtraction: vi.fn(),
}));

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { createLLMProvider } from '../../src/main/agent/llm-provider';
import { runTaskChatLoop, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig, TaskConfig } from '../../src/main/agent/runtime-config';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import { AgentRunner } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { RouterService } from '../../src/main/agent/router-service';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import {
  setBridgeRouter,
  handleChildMessage,
} from '../../src/main/agent/internal-event-bridge';
import {
  INTERNAL_EVENT_MSG,
  sendDispatchEvent,
} from '../../src/main/agent/internal-event';
import { TASK_REPLY_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { updateCycleAnchorStatus } from '../../src/main/agent/cycle-state';
import { TaskTools } from '../../src/main/agent/tools/task-tools';
import type { ToolContext } from '../../src/main/agent/tools/types';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  insertSession,
  addSessionMember,
} from '../../src/main/storage/sessions/repo';
import {
  listMessagesBySession,
  hasReceiptRow,
} from '../../src/main/storage/messages/repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import { getActiveRun, listRuns } from '../../src/main/storage/tasks/runs-repo';
import { listByTask } from '../../src/main/storage/tasks/human-requests-repo';

// === 夹具 ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-adj-roundtrip-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** beforeEach seed 的协作会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessId = '';

/** process.send 捕获的内部事件信封（生产信封原样） */
const internalEvents: Array<{
  eventType: string;
  sender: string;
  content: Record<string, unknown>;
}> = [];

/** 子 runtime 的非内部上行（chunk / task-end / audit——转发给 runner 侧 handler） */
const childUpstream: Array<Record<string, unknown>> = [];

/**
 * 非 internal 上行 → 各 sub child 的 'message' handler 广播表（模拟生产双 handler
 * 挂载：runner handler 消费 chunk 生命周期，各 runner 按 streamSessionId 自行
 * 过滤）。多链并存（A 收尾 + B 挂闸）时单槽会被后到壳覆盖，先前壳的 task-end
 * 将被丢进错误 handler 而永远无法收尾——必须广播。
 */
const relayTargets = new Set<(msg: unknown) => void>();

/** 最近一次 sub 回合 promise（mkSubChild 的 send 在收到 task-config 时更新） */
/** 按 taskId 记录的子回合 promise（链 B 恒挂闸门不收尾——lastRoundRef 单槽会被
 *  B 的 task-config 覆盖，A 的收尾 await 会挂死） */
const roundByTask = new Map<string, Promise<void>>();

/** beforeEach 里 LLM mock 的回合 gate 放行句柄（中段快照断言后调用——防 mock LLM
 *  全速跑完导致「建链时 task 仍 in_progress」等中段状态无法确定性断言） */
let releaseRound1Ref: (() => void) | null = null;
let releaseRound2Ref: (() => void) | null = null;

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

function setupDb(): void {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  // agent_user_id 走 task-reply-return-chain 同款本地风格（'agent-<inst>'）——
  // routeDispatch/routeTaskReply 的 B2 身份反查（resolveSender）按它命中
  for (const inst of ['inst-pm', 'inst-sub']) {
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run(inst, inst, inst);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws', ?, ?)`,
    ).run(inst, inst, `agent-${inst}`);
  }
  const sess = insertSession({ workspaceId: 'ws', title: '裁决全链', kind: 'chat' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub', false);
  sessId = sess.id;
}

function makeConfig(): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-sub',
    agentUserId: 'agent-inst-sub',
    systemPrompt: 'You are a test bot.',
    modelName: 'test-model',
    llmApiKey: 'test-key',
    workspaceDir: '/tmp/test',
    workspaceId: 'ws',
    role: 'sub',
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
  };
}

function makeSubContext(): RuntimeContext {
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
    creatorUserId: '@o',
    roomId: sessId,
    streamSessionId: 'test-session',
    sendStreamChunk: () => {},
    toolModules: buildToolRegistry({
      wsFs: mockWsFs,
      workspaceId: 'ws',
      workspaceDir: '/tmp/test',
      creatorUserId: '@o',
      skillRegistry: mockSkillRegistry,
      streamSessionId: 'test-session',
      roomId: sessId,
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [], deniedTools: [] },
    }),
  };
}

/** SUB 子进程壳：收 task-config 即在本进程跑真实 runTaskChatLoop（含真实工具面） */
function mkSubChild(
  subConfig: RuntimeConfig,
  subCtx: RuntimeContext,
): { child: ChildProcess; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  const handlers: Record<string, (...args: unknown[]) => void> = {};
  const child = {
    pid: 4202,
    on: vi.fn((event: string, h: (...args: unknown[]) => void) => {
      handlers[event] = h;
      if (event === 'message') relayTargets.add(h);
    }),
    off: vi.fn((event: string, h: (...args: unknown[]) => void) => {
      if (event === 'message') relayTargets.delete(h);
    }),
    connected: true,
    exitCode: null,
    kill: vi.fn(),
    send: vi.fn((msg: unknown): boolean => {
      sent.push(msg as Record<string, unknown>);
      const m = msg as { type?: string };
      if (m?.type === 'task-config') {
        const cfg = msg as TaskConfig;
        roundByTask.set(cfg.taskId ?? '', runTaskChatLoop(cfg, subConfig, subCtx));
      }
      return true;
    }),
  } as unknown as ChildProcess;
  return { child, sent };
}

/** PM 子进程壳：纯记录派发（队长 LLM 回合不在本锁范围——断言止于唤醒信封） */
function mkPmChild(): { child: ChildProcess; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  const child = {
    pid: 4201,
    on: vi.fn(),
    off: vi.fn(),
    connected: true,
    exitCode: null,
    kill: vi.fn(),
    send: vi.fn((msg: unknown): boolean => {
      sent.push(msg as Record<string, unknown>);
      return true;
    }),
  } as unknown as ChildProcess;
  return { child, sent };
}

/** child.send 收到的 task-config 消息（按发送序） */
function sentTaskConfigs(sent: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return sent.filter((m) => m?.type === 'task-config');
}

/** 会话内找该任务的系统消息（sender='system' + task_id 归泳道 + 含关键字） */
function findSystemRow(taskId: string, keyword: string) {
  return listMessagesBySession(sessId).find(
    (m) => m.sender === 'system' && m.taskId === taskId && m.body.includes(keyword),
  );
}

/** 队长侧工具执行上下文（accept_task 为队长工具——无任务上下文，闸①放行；
 * agentInstanceId 仿真 runtime-entry 注入形状——dispatch_from=inst-pm 即创建者） */
function leaderCtx(): ToolContext {
  return {
    wsFs: {} as ToolContext['wsFs'],
    workspaceId: 'ws',
    workspaceDir: '/tmp/ws',
    skillRegistry: {} as ToolContext['skillRegistry'],
    streamSessionId: 'ss-leader',
    roomId: sessId,
    sendStreamChunk: () => undefined,
    permissionConfig: { allowedTools: [], deniedTools: [] },
    creatorUserId: '@o',
    agentInstanceId: 'inst-pm',
  };
}

// === 裁决载荷（子 agent 呈报 / 队长注入送达 / 全链断言共用） ===

const ADJUDICATION = {
  title: '登录方案二选一',
  prompt: 'JWT 与 session 两套登录方案冲突，请拍板择一推进',
  options: [
    { id: 'opt-a', label: '方案A JWT', description: '无状态，扩缩容友好' },
    { id: 'opt-b', label: '方案B Session' },
  ],
};

describe('裁决协议端到端回归锁（spec 2026-11-22-dispatch-scheduling P2 §5）', () => {
  let exitSpy: MockInstance<typeof process.exit>;
  const originalSend = process.send;

  beforeEach(() => {
    internalEvents.length = 0;
    childUpstream.length = 0;
    relayTargets.clear();
    releaseRound1Ref = null;
    releaseRound2Ref = null;
    roundByTask.clear();
    relayTargets.clear();
    setupDb();
    __resetDispatchRegistryForTest();
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);

    // LLM mock：按链正文分派（子 agent 壳收 task-config 即跑真实回合）——
    //   链 A（'实现登录模块'）：轮① request_adjudication（gate 挂住，测试放行后
    //     呈报）、轮② 收尾文本；run#2 followup（正文含'方案B'）：gate 挂住 → 交付
    //   链 B（'长任务在途'）：恒挂闸门——INV-4 夹具：A 的 needs_input 落定时
    //     周期内仍有一条在途链，例外叫起与攒齐才可区分（评审 I-4.2）
    const round1Gate = new Promise<void>((resolve) => {
      releaseRound1Ref = resolve;
    });
    const round2Gate = new Promise<void>((resolve) => {
      releaseRound2Ref = resolve;
    });
    const slowChainGate = new Promise<void>(() => {}); // 恒不放行——B 全程在途
    const callsByContent = new Map<string, number>();
    vi.mocked(createLLMProvider).mockImplementation(((model: unknown) => {
      void model;
      return {
        chat: vi.fn(),
        chatStream: vi.fn(async function* (
          msgs: Array<{ role: string; content?: string }>,
        ): AsyncGenerator<StreamDelta> {
          // 分支判定按「任一 user 消息含关键词」——followup 轮带 historyPrefix，
          // 首条 user 是链历史而非追问正文（firstUser 会误入链 A 分支）
          const hitChainB = msgs.some((m) => m.role === 'user' && (m.content ?? '').includes('长任务在途'));
          const hitFollowup = msgs.some((m) => m.role === 'user' && (m.content ?? '').includes('方案B'));
          const firstUser = String(msgs.find((m) => m.role === 'user')?.content ?? '');
          if (hitChainB) {
            // 链 B：恒挂在闸门上（回执永不产生——测试尾部也不放行，子回合随
            // closeDb 收摊；闸门 promise 悬挂无害）
            await slowChainGate;
            yield { type: 'text', content: '（不可达）' } as StreamDelta;
            yield { type: 'done', finishReason: 'stop' } as StreamDelta;
            return;
          }
          if (hitFollowup) {
            // run#2（followup 交付轮）：gate 挂住，测试放行后交付
            await round2Gate;
            yield { type: 'text', content: '已按裁决方案B落地：登录模块完成（session + 刷新令牌轮换）' } as StreamDelta;
            yield { type: 'done', finishReason: 'stop' } as StreamDelta;
            return;
          }
          // 链 A：轮① 呈报裁决（gate 挂住）/ 轮② 收尾文本——按同正文调用次数区分
          const n = (callsByContent.get('chain-a') ?? 0) + 1;
          callsByContent.set('chain-a', n);
          if (n === 1) {
            await round1Gate;
            yield {
              type: 'tool_use',
              toolCall: {
                id: 'call-roundtrip-adj',
                name: 'request_adjudication',
                arguments: {
                  title: ADJUDICATION.title,
                  prompt: ADJUDICATION.prompt,
                  options: ADJUDICATION.options,
                },
              },
            } as StreamDelta;
            yield { type: 'done', finishReason: 'tool_use' } as StreamDelta;
            return;
          }
          yield { type: 'text', content: '已呈报队长，等待裁决' } as StreamDelta;
          yield { type: 'done', finishReason: 'stop' } as StreamDelta;
        }),
      };
    }) as unknown as typeof createLLMProvider);

    // process.send 桩：internal-event 信封进真实桥（B2 绑定按信封 sender——生产
    // spawner 闭包身份的等价物）；chunk/task-end 上行转发给 sub runner handler
    process.env.MOMO_RUNTIME_CHILD = '1';
    process.send = ((
      msg: unknown,
      callback?: (err: Error | null) => void,
    ): boolean => {
      const m = msg as { type?: string };
      if (m?.type === INTERNAL_EVENT_MSG) {
        const env = msg as {
          eventType: string;
          sender: string;
          content: Record<string, unknown>;
        };
        internalEvents.push({
          eventType: env.eventType,
          sender: env.sender,
          content: env.content,
        });
        handleChildMessage(msg, env.sender);
      } else {
        childUpstream.push(msg as Record<string, unknown>);
        for (const relay of [...relayTargets]) relay(msg);
      }
      if (callback) callback(null);
      return true;
    }) as NonNullable<typeof process.send>;

    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    process.send = originalSend;
    delete process.env.MOMO_RUNTIME_CHILD;
    __resetMemoryProviderForTest();
    exitSpy.mockRestore();
    setBridgeRouter(null);
    __resetDispatchRegistryForTest();
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('request_adjudication → 队长拍板 followup → 常驻续跑交付 → accept_task，全程零用户卡', async () => {
    const CHAIN = 'T-adj-roundtrip';
    const CHAIN_B = 'T-adj-inflight';
    const subConfig = makeConfig();
    const subCtx = makeSubContext();
    // 每次 spawn 产出独立壳（区分冷启动 runtime 与预热补充的备机——常驻复用
    // 断言依赖「两回合都落在首个 runtime 上」）
    const subRigs: Array<{ child: ChildProcess; sent: Array<Record<string, unknown>> }> = [];
    const spawnSub = vi.fn(async () => {
      const rig = mkSubChild(subConfig, subCtx);
      subRigs.push(rig);
      return rig.child;
    });
    const pmRig = mkPmChild();
    const spawnPm = vi.fn(async () => pmRig.child);
    const subPool = new WarmPool({ spawn: spawnSub });
    const subSent = (): Array<Record<string, unknown>> => subRigs.flatMap((r) => r.sent);

    const subRunner = new AgentRunner({
      agentAssignmentId: 'inst-sub',
      agentUserId: 'agent-inst-sub',
      workspaceId: 'ws',
      warmPool: subPool,
      taskEndGraceMs: 60_000,
    });
    const pmRunner = new AgentRunner({
      agentAssignmentId: 'inst-pm',
      agentUserId: 'agent-inst-pm',
      workspaceId: 'ws',
      warmPool: new WarmPool({ spawn: spawnPm }),
      taskEndGraceMs: 60_000,
    });
    const svc = new RouterService({
      runners: new Map([
        ['inst-pm', pmRunner],
        ['inst-sub', subRunner],
      ]),
    });
    setBridgeRouter(svc);

    // ── ① dispatch 建链（真实 routeDispatch：桥 → routeEvent）——链 A（裁决）
    //    + 链 B（在途挂住，INV-4 夹具：A 落定时周期内仍有在途链）──
    sendDispatchEvent(sessId, 'agent-inst-pm', {
      body: '实现登录模块',
      task_id: CHAIN,
      dispatch_from: 'inst-pm',
      dispatch_to: 'inst-sub',
      sub_stream_session_id: 'ss-roundtrip-r1',
    });
    await vi.waitFor(() => expect(sentTaskConfigs(subSent())).toHaveLength(1));
    sendDispatchEvent(sessId, 'agent-inst-pm', {
      body: '长任务在途',
      task_id: CHAIN_B,
      dispatch_from: 'inst-pm',
      dispatch_to: 'inst-sub',
      sub_stream_session_id: 'ss-roundtrip-b',
    });
    await vi.waitFor(() => expect(sentTaskConfigs(subSent())).toHaveLength(2));
    expect(getTask(CHAIN)!.status).toBe('in_progress');
    expect(getTask(CHAIN)!.assigneeAgentId).toBe('inst-sub');
    expect(getActiveRun(CHAIN)!.runNo).toBe(1);
    expect(getActiveRun(CHAIN)!.status).toBe('running');
    expect(dispatchRegistry.get(CHAIN)!.status).toBe('in_flight');
    // 链 B 同批在途（INV-4 前提）
    expect(getTask(CHAIN_B)!.status).toBe('in_progress');
    expect(dispatchRegistry.get(CHAIN_B)!.status).toBe('in_flight');
    // task-config 携 dispatchContext（生产中 signalAdjudication 的注入依据）
    const cfg1 = sentTaskConfigs(subSent())[0]!;
    expect(cfg1.taskId).toBe(CHAIN);
    expect((cfg1.dispatchContext as { task_id: string }).task_id).toBe(CHAIN);

    // ── ② 子 agent 回合：真实 request_adjudication → needs_input 收尾 ──
    expect(roundByTask.get(CHAIN)).toBeDefined();
    releaseRound1Ref!();
    await roundByTask.get(CHAIN)!;

    // 工具真实执行过（tool_result 成功——T1 契约）
    const toolResult = childUpstream.find(
      (c) => c.type === 'tool_result' && c.toolName === 'request_adjudication',
    ) as { success?: boolean; result?: string } | undefined;
    expect(toolResult).toBeDefined();
    expect(toolResult!.success).toBe(true);
    expect(JSON.parse(toolResult!.result!)).toEqual({
      status: 'round_end_adjudication',
      note: expect.any(String),
    });

    // 回执信封（runtime-entry §5.2 换装真实产出）：needs_input + adjudication 载荷
    const needsReply = internalEvents.find(
      (e) => e.eventType === TASK_REPLY_EVENT_TYPE && e.content.status === 'needs_input',
    );
    expect(needsReply).toBeDefined();
    expect(needsReply!.sender).toBe('agent-inst-sub');
    expect(needsReply!.content.task_id).toBe(CHAIN);
    expect(needsReply!.content.reply_to).toBe('inst-pm');
    expect(JSON.parse(needsReply!.content.body as string)).toEqual({
      adjudication: ADJUDICATION,
    });

    // ── ③ 裁决路由（routeTaskReply 真实消费）：等待态 + PM 投递 + 零用户卡 ──
    expect(getActiveRun(CHAIN)!.status).toBe('waiting_human');
    expect(getTask(CHAIN)!.status).toBe('waiting_human');
    // 队长不是 human——不创建 human_requests 行
    expect(listByTask(CHAIN)).toHaveLength(0);
    // registry：链不进 done（等队长拍板 followup 复位）
    const h1 = dispatchRegistry.get(CHAIN)!;
    expect(h1.status).toBe('in_flight');
    expect(h1.outcome).toBe('needs_input');
    // PM 会话落统一回执行（D11 即时落库；正文内层 = 裁决通知模板——title/prompt/
    // options 摘要，标题行仍为【dispatch 回执自动送达】前缀，D13 不改）
    const adjRow = findSystemRow(CHAIN, '【需裁决】');
    expect(adjRow).toBeDefined();
    expect(adjRow!.body).toContain('【dispatch 回执自动送达】');
    expect(adjRow!.body).toContain(ADJUDICATION.title);
    expect(adjRow!.body).toContain(ADJUDICATION.prompt);
    expect(adjRow!.body).toContain('方案A JWT');
    // 例外回执立即叫起（§6.5 / INV-4）：A 的 needs_input 落定时 B 仍在途
    //（inFlightCount = 1 > 0）——普通回执此刻只能暂存（INV-3），例外不受攒齐
    // 约束仍立即叫起，PM child 恰一条 turnKind='wake' 回合、触发语列「待你裁决」。
    // 叫起经 runner→WarmPool spawn 数个异步跳，vi.waitFor 等它落地
    expect(dispatchRegistry.get(CHAIN_B)!.status).toBe('in_flight');
    await vi.waitFor(() => expect(sentTaskConfigs(pmRig.sent)).toHaveLength(1), { timeout: 2000 });
    const wakeCfg = sentTaskConfigs(pmRig.sent)[0] as { turnKind?: string; body?: string };
    expect(wakeCfg?.turnKind).toBe('wake');
    expect(String(wakeCfg?.body).startsWith('【子 agent 结果已返回】')).toBe(true);
    expect(String(wakeCfg?.body)).toContain(`- ${CHAIN}（待你裁决）：`);
    // 常驻（P1 §4.1）：task-end 收尾经 hasWaitingDispatchWork 判定转 standby——
    // 未 kill、入常驻表。三个壳：A 冷启动、B 冷启动（replenish 竞态下的先后
    // 不定），备机零派活；B 的子回合仍挂在闸门上
    for (const rig of subRigs) expect(rig.child.kill).not.toHaveBeenCalled();
    expect(spawnSub).toHaveBeenCalledTimes(3); // A 冷启动 + 池预热补充 + B 冷启动
    const busyRigs = subRigs.filter((r) => sentTaskConfigs(r.sent).length > 0);
    expect(busyRigs).toHaveLength(2); // A 与 B 的壳各派 1 条；备机零派活
    // （B 的子回合收尾态由上方 CHAIN_B in_flight 断言承担——A 的 task-end 收尾
    // 是异步上行，activeTaskCount 精确计数时序敏感不作断言）

    // ── ④ 队长拍板：dispatch followup(taskId) 带裁决指令（真实 routeDispatch） ──
    sendDispatchEvent(sessId, 'agent-inst-pm', {
      body: '队长裁决：选方案B（Session 稳妥），按 B 落地刷新令牌轮换后提交',
      task_id: CHAIN,
      dispatch_from: 'inst-pm',
      dispatch_to: 'inst-sub',
      sub_stream_session_id: 'ss-roundtrip-r2',
      followup_round: true,
    });
    await vi.waitFor(() => expect(listRuns(CHAIN)).toHaveLength(2));
    // run#1 复位终态 + run#2 产生（交付前中段快照——run#2 LLM 被 gate 挂起）
    const runsMid = listRuns(CHAIN);
    expect(runsMid[0]!.status).toBe('cancelled');
    expect(runsMid[0]!.rejectReason).toBe('followup 重派复位');
    expect(getActiveRun(CHAIN)!.runNo).toBe(2);
    expect(getActiveRun(CHAIN)!.status).toBe('running');
    expect(getTask(CHAIN)!.status).toBe('in_progress');
    // 链回 in_flight（round+1，outcome/awaitWake 清零）
    const h2 = dispatchRegistry.get(CHAIN)!;
    expect(h2.status).toBe('in_flight');
    expect(h2.outcome).toBeUndefined();
    expect(h2.round).toBe(2);
    // 常驻复用：第二轮派发未再 spawn（releaseResident → acquire 命中常驻表——
    // spawn 计数停在 ③ 段的 3 次，followup 复用 A 的常驻 runtime 零冷启动）。
    // 先等 A 的收尾常驻落位（task-end → finalizeActiveTask → releaseResident 是
    // 异步上行链），否则 followup 会冷 spawn
    await vi.waitFor(() => expect(subPool.residentCount()).toBe(1), { timeout: 3000 });
    expect(spawnSub).toHaveBeenCalledTimes(3);
    await vi.waitFor(() =>
      expect(sentTaskConfigs(subSent()).filter((m) => m.taskId === CHAIN)).toHaveLength(2),
    );
    const cfg2 = sentTaskConfigs(subSent())
      .filter((m) => m.taskId === CHAIN)[1]!;
    expect(cfg2.taskId).toBe(CHAIN);
    expect(String(cfg2.body)).toContain('方案B');

    // ── ⑤ 子 agent run#2 交付（task_reply completed → submitRun → PM 待验收） ──
    // C4 退役门语境修正：周期内提交经聚合轮（deliverAcceptanceToPm 跳过——退役
    // 锁在 cycle-delivery-retirement）。本锁验证「周期收口后的迟到提交」语境：
    // 闭合锚点后再放行 run#2 交付（followup 回执投递不受周期影响，照常送达）。
    updateCycleAnchorStatus(sessId, 1, 'closed');
    releaseRound2Ref!();
    await roundByTask.get(CHAIN)!;

    const doneReply = internalEvents.find(
      (e) => e.eventType === TASK_REPLY_EVENT_TYPE && e.content.status === 'completed',
    );
    expect(doneReply).toBeDefined();
    expect(doneReply!.content.task_id).toBe(CHAIN);
    expect(String(doneReply!.content.body)).toContain('方案B');
    // run#2 submitted（两段式第一段）+ 任务投影 submitted
    expect(getActiveRun(CHAIN)!.runNo).toBe(2);
    expect(getActiveRun(CHAIN)!.status).toBe('submitted');
    expect(getTask(CHAIN)!.status).toBe('submitted');
    // 全程零用户卡：验收权归队长，不建 acceptance 用户卡（§5.4）
    expect(listByTask(CHAIN)).toHaveLength(0);
    // 【待验收】行零落（deliverAcceptanceToPm 通道退役，零唤醒——completed 回执
    // 在本场景被按迟到丢弃，见下）
    expect(findSystemRow(CHAIN, '【待验收】')).toBeUndefined();
    // D11 / AL-R16（取代旧 A9「同链只落一行」查重口径）：回执按 (链, 轮次, 状态)
    // 三元组落行——第 1 轮 needs_input（③）与第 2 轮 completed（本步）各一行，
    // 两行正文都以【dispatch 回执自动送达】为标题前缀（D13）
    const receiptRowsForChain = listMessagesBySession(sessId).filter(
      (r) => r.taskId === CHAIN && r.body.includes('【dispatch 回执自动送达】'),
    );
    expect(receiptRowsForChain).toHaveLength(2);
    expect(hasReceiptRow(sessId, CHAIN)).toBe(true);
    // 周期已闭合 → completed 回执按迟到丢弃（§6.4 出队第 1 步：只落行不投递）——
    // PM child 仍是 ③ 的那一条叫起回合，零增量；注入通道也零触发（迟到回执
    // 不经 steer 呈现——恰一次呈现的反面锁，I-4.1）
    expect(sentTaskConfigs(pmRig.sent)).toHaveLength(1);
    expect(pmRig.sent.filter((m) => m?.type === 'steer')).toHaveLength(0);
    // run#2 迟到 task-end 是同 run 重复钩子（submitted 幂等闸——不重试 submitRun）
    expect(listRuns(CHAIN)).toHaveLength(2);
    expect(getActiveRun(CHAIN)!.status).toBe('submitted');

    // ── ⑥ 队长 accept_task（真实 TaskTools.execute，ctx 无 taskId） ──
    const tools = new TaskTools();
    const out = JSON.parse(await tools.execute('accept_task', { taskId: CHAIN }, leaderCtx()));
    expect(out).toEqual({ ok: true, taskId: CHAIN, status: 'completed' });
    expect(getTask(CHAIN)!.status).toBe('completed');
    expect(getTask(CHAIN)!.completedAt).not.toBeNull();
    const runsFinal = listRuns(CHAIN);
    expect(runsFinal).toHaveLength(2);
    expect(runsFinal[runsFinal.length - 1]!.status).toBe('accepted');
    // 链终态落定；子 runtime 全程存活（常驻语义——未被 kill）
    expect(dispatchRegistry.get(CHAIN)!.status).toBe('done');
    // 收尾语义（P1 §4.1）：交付提交后无等待工作 → run#2 的 runtime 按约销毁
    // （kill ×1，发生在 run#2 task-end 收尾）；B 的壳挂闸门（子回合活着）、
    // 预热备机未派活——两者全程未被 kill
    const killedRigs = subRigs.filter(
      (r) => (r.child.kill as unknown as ReturnType<typeof vi.fn>).mock.calls.length > 0,
    );
    expect(killedRigs).toHaveLength(1); // 仅 run#2 所在壳被销毁
    expect(killedRigs[0]!.sent.some((m) => m.type === 'task-config' && m.taskId === CHAIN)).toBe(true);
    for (const rig of subRigs) {
      if (!killedRigs.includes(rig)) expect(rig.child.kill).not.toHaveBeenCalled();
    }
    expect(spawnSub).toHaveBeenCalledTimes(3); // 全程无新增 spawn
  });
});
