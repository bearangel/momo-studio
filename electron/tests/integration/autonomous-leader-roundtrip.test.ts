// electron/tests/integration/autonomous-leader-roundtrip.test.ts
//
// 自主主 agent（派发不等待）整链往返回归锁（spec
// 2026-11-26-autonomous-leader-continuous-reply §6.3–§6.8 / §5 不变量 / 附录 A）。
// 四条用例在真实全链（RouterService + internal-event-bridge + AgentRunner/WarmPool +
// runTaskChatLoop + dispatchRegistry + 周期锚点 + 回执投递队列 + 真实 SQLite）上
// 走完「派发 → 回执行落库 → 投递（攒齐/注入）→ 叫起 → 验收 → 周期闭合」：
//
//   ① 派两个子 agent、收工、结果齐了叫起一次、验收后周期闭合
//      （§6.4 攒齐再叫 / INV-3 / §6.7 叫起回合 / §6.6 空闲边沿闭合 / D22 前提：
//       验收后无未决链 → natural 闭合，无提醒）
//   ② 忙时注入：回执行排在主 agent 回应之前
//      （§6.8 忙时注入 + D12 forceRoll → INV-6「回执行排在回应之前」；
//       wait_chains 等待被注入以 injected 解除——§6.1 D7 / AL-R15）
//   ③ 用户插话断开：插话前后的两段分属两个回复组（电子侧载体：顶层行种类序列；
//       分组归渲染层 groupTimelineRows——Task 9/11 已锁，见文件尾注）
//   ④ 历史重建：每条回执在后续回合的上下文里恰好一次
//      （D11 回执行即时落库 + D18 不带流 id → 作为用户轮进上下文，恰一次；
//       INV-1 反面：不双送——注入与回执行不同时出现）
//
// 夹具保真度（momo-test-rules）：与 cycle-sync-roundtrip.test.ts 同款——真实
// RouterService / 桥 / runner / runTaskChatLoop / 投递队列全链，「子进程」是收
// task-config 即在本进程跑真实回合的壳；mock 只落在 LLM provider、子进程壳与
// process.send 桩。行是主进程真实写入的（回执行 / 锚点 / 汇总卡 / 用户行按生产
// 时序落库），不手插带任意时间戳的行。
//
// 空闲边沿接线（与生产对齐）：AgentRunner opts.onIdle = notifyRunnerIdle +
// setRunnerIdleHandler(svc.onPmIdle)——生产在 runtime-registry / router-bootstrap
// 完成，测试夹具在此显式接线，否则周期闭合（§6.6）不会发生。
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

// mock electron：routeDispatch → lane-status → stream-relay 的 BrowserWindow 推送
// 在测试环境静默降级（cycle-sync-roundtrip 同款）
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// extraction 最小 mock，防真实提取链跨模块读写测试库（cycle-sync-roundtrip 同款）
vi.mock('../../src/main/memory/extraction', () => ({
  scheduleExtraction: vi.fn(),
}));

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { createLLMProvider } from '../../src/main/agent/llm-provider';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import * as runtimeEntryMod from '../../src/main/agent/runtime-entry';
import type { RuntimeContext } from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig, TaskConfig } from '../../src/main/agent/runtime-config';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';
import { AgentRunner } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import {
  RouterService,
  notifyRunnerIdle,
  setRunnerIdleHandler,
} from '../../src/main/agent/router-service';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { setBridgeRouter, handleChildMessage } from '../../src/main/agent/internal-event-bridge';
import {
  INTERNAL_EVENT_MSG,
  sendTaskReplyEvent,
  type InternalEventMsg,
} from '../../src/main/agent/internal-event';
import * as dispatchWaitMod from '../../src/main/agent/dispatch-wait';
import { __clearLaneForTest } from '../../src/main/agent/session-lane';
import { hasOpenCycle } from '../../src/main/agent/cycle-state';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { getTask } from '../../src/main/storage/tasks/repo';
import {
  insertSession,
  addSessionMember,
} from '../../src/main/storage/sessions/repo';
import {
  listMessagesBySession,
  type MessageRow,
} from '../../src/main/storage/messages/repo';
import { insertMessage } from '../../src/main/storage/messages/repo';
import { handleStreamChunk, __resetEventBufferForTest } from '../../src/main/agent/stream-relay';
import { rebuildSessionContext } from '../../src/main/agent/turn-reconstructor';
import { parseReceiptMeta } from '../../src/main/agent/receipt-meta';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { emitChildIpcMessage } from '../agent/child-ipc-sim';

const { runTaskChatLoop } = runtimeEntryMod;

// === 夹具（cycle-sync-roundtrip.test.ts 同款骨架） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-al-roundtrip-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessId = '';

/** process.send 捕获的内部事件信封（生产信封原样） */
const internalEvents: InternalEventMsg[] = [];

/** 子 runtime 的非内部上行（chunk / task-end——广播给全部 runner 侧 handler） */
const childUpstream: Array<Record<string, unknown>> = [];

/** 各「子进程」壳注册的 runner 侧 message handler（上行广播目标——各自按流过滤） */
const childMessageHandlers = new Set<(msg: unknown) => void>();

// ── 在途回合收干登记（2026-11-27 事故整改 A5，cycle-closing-roundtrip 同款）──
// 目标：一条用例中途失败时不留异步到下一条——残留续体不得跨用例经 getDb()
// 缓存连接把夹具数据写进错误的库。
/** 壳侧启动过的回合流 id（mkRoundChild 收 task-config 时登记）——afterEach
 *  广播 abort 的目标集；runChatLoop 的 abortListener 按 streamSessionId 自过滤，
 *  已收尾流广播空转，Set 语义自动去重 */
const activeLoopSsis = new Set<string>();
/** 本文件创建的全部 AgentRunner / WarmPool——afterEach 统一 destroy /
 *  destroyAll（runner.destroy 清活跃表与 safetyTimer；pool.destroyAll 回收壳 child） */
const liveRunners: AgentRunner[] = [];
const livePools: WarmPool[] = [];

/** 生产 taskMessageListener（监听器工厂产出——cycle-context / steer 消费面） */
let prodListener: ((msg: unknown) => Promise<void>) | null = null;

/** 队长（PM）的 agentUserId——顶层消息行断言的 sender 口径（makeConfig 同源） */
const LEADER_AGENT_USER_ID = 'agent-inst-pm';

/** PM provider 的 chatStream 各轮调用（messages 断言源） */
const pmChatCalls: Array<Array<{ role: string; toolCallId?: string; content: string }>> = [];

/** 挂起闸门：命中的子回合停在 gate 上（子 agent 永不自行完成——回执由测试经
 *  reply() 手工注入，保证「收工在前、回执在后」的生产时序可确定性重放） */
let gateMatch: ((firstUserContent: string) => boolean) | null = null;
let gatePromise: Promise<void> = Promise.resolve();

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

function setupDb(): void {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  for (const inst of ['inst-pm', 'inst-sub1', 'inst-sub2']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: '自主主 agent 整链往返', kind: 'chat' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub1', false);
  addSessionMember(sess.id, 'inst-sub2', false);
  sessId = sess.id;
}

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-pm',
    agentUserId: 'agent-inst-pm',
    systemPrompt: 'x',
    modelName: 'pm-model',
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
    isLeader: true,
    devMode: false,
    maxToolCalls: -1,
    contextWindow: 0,
    outputTokens: 0,
    ...overrides,
  };
}

function subConfigOf(assignmentId: string): RuntimeConfig {
  return makeConfig({
    agentAssignmentId: assignmentId,
    agentUserId: `agent-${assignmentId}`,
    modelName: 'sub-model',
    role: 'sub',
    subAgents: [],
    isLeader: false,
    maxToolCalls: 10,
  });
}

function makeCtx(): RuntimeContext {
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

/** 会跑真实回合的「子进程」壳：task-config → 本进程 runTaskChatLoop；
 *  其余下行（steer / cycle-context / cycle-closed / abort）经 emitChildIpcMessage
 *  直投 process 'message' 监听者（生产子进程同款到达面）。 */
function mkRoundChild(config: RuntimeConfig): { child: ChildProcess; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  const child = {
    pid: 4700 + Math.floor(Math.random() * 1000),
    on: vi.fn((event: string, h: (...args: unknown[]) => void) => {
      if (event === 'message') childMessageHandlers.add(h as (msg: unknown) => void);
    }),
    off: vi.fn((event: string, h: (...args: unknown[]) => void) => {
      if (event === 'message') childMessageHandlers.delete(h as (msg: unknown) => void);
    }),
    connected: true,
    exitCode: null,
    kill: vi.fn(),
    send: vi.fn((msg: unknown): boolean => {
      sent.push(msg as Record<string, unknown>);
      const m = msg as { type?: string };
      if (m?.type === 'task-config') {
        activeLoopSsis.add(String((msg as TaskConfig).streamSessionId ?? ''));
        void runTaskChatLoop(msg as TaskConfig, config, makeCtx());
      } else {
        emitChildIpcMessage(msg);
      }
      return true;
    }),
  } as unknown as ChildProcess;
  return { child, sent };
}

function sentTaskConfigs(sent: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return sent.filter((m) => m?.type === 'task-config');
}

/** 已发出的 dispatch 内部事件 content（按发出顺序） */
function dispatchContents(): Array<Record<string, unknown>> {
  return internalEvents
    .filter((e) => e.eventType === 'io.momo-studio.dispatch')
    .map((e) => e.content);
}

/** 真实事件循环让步句柄：模块加载时（任何 useFakeTimers 之前）捕获的函数值
 *  （cycle-sync-roundtrip 同款——fake 时钟下裸 setImmediate 永不 resolve） */
const realSetImmediate = setImmediate.bind(globalThis);

/** fake 时钟下的确定性收敛：小步推进直至谓词成立（cycle-sync-roundtrip 同款） */
async function settleUntil(pred: () => boolean, what: string, maxMs = 20_000): Promise<void> {
  for (let elapsed = 0; elapsed < maxMs; elapsed += 20) {
    if (pred()) return;
    await new Promise<void>((resolve) => realSetImmediate(resolve));
    await vi.advanceTimersByTimeAsync(20);
  }
  if (!pred()) {
    console.error('settleUntil 超时现场', {
      what,
      internalEvents: internalEvents.map(
        (e) => `${e.eventType}:${String((e.content as { task_id?: string }).task_id ?? '')}`,
      ),
      upstreamTypes: childUpstream.map(
        (c) => `${String(c.type)}:${String(c.streamSessionId ?? '')}`,
      ),
      pmCalls: pmChatCalls.length,
    });
    throw new Error(`settleUntil 超时：${what}`);
  }
}

// === LLM mock：PM 脚本轮 + 函数轮；子 agent 按任务正文回执（可被闸门挂起） ===

type ChatMsg = { role: string; toolCallId?: string; content: string };

/** 单轮脚本：静态 delta 序列，或按本轮 messages 动态产出（真实 taskId 驱动） */
type RoundScript = StreamDelta[] | ((msgs: ChatMsg[]) => StreamDelta[]);

/** 静态终文轮 */
function textRound(text: string): StreamDelta[] {
  return [
    { type: 'text', content: text } as StreamDelta,
    { type: 'done', finishReason: 'stop' } as StreamDelta,
  ];
}

/** 从工具结果解析「已派出：<taskId>（<slug>）」——dispatch 确认文案（§6.2） */
function dispatchedIds(msgs: ChatMsg[]): string[] {
  const ids: string[] = [];
  for (const m of msgs) {
    if (m.role !== 'tool') continue;
    ids.push(...[...m.content.matchAll(/已派出：(\S+)（/g)].map((x) => x[1]!));
  }
  return ids;
}

/** 从叫起触发语解析已完成链 taskId（§6.7 清单行 `- <taskId>（已完成）：<首行>`） */
function wakeCompletedIds(msgs: ChatMsg[]): string[] {
  const wakeMsg = [...msgs]
    .reverse()
    .find((m) => m.role === 'user' && m.content.includes('【子 agent 结果已返回】'));
  if (!wakeMsg) return [];
  return [...wakeMsg.content.matchAll(/^- (\S+)（已完成）：/gm)].map((m) => m[1]!);
}

/** 从回执注入 steer 解析已完成链 taskId（§6.8 标签 + 回执行标题「任务链 X（第 N 轮）」） */
function injectedReceiptIds(msgs: ChatMsg[]): string[] {
  const ids: string[] = [];
  for (const m of msgs) {
    if (m.role !== 'user') continue;
    if (!m.content.includes('[子 agent 已返回]')) continue;
    ids.push(...[...m.content.matchAll(/任务链 (\S+)（第 \d+ 轮）/g)].map((x) => x[1]!));
  }
  return ids;
}

/** 函数轮：按叫起触发语逐链 accept_task（两段式第二段——验收归队长） */
function acceptFromWakeRound(): RoundScript {
  return (msgs) => {
    const ids = wakeCompletedIds(msgs);
    if (ids.length === 0) {
      return textRound('（叫起触发语未见已完成链——兜底终文）');
    }
    return [
      ...ids.map(
        (taskId, i) =>
          ({
            type: 'tool_use',
            toolCall: { id: `c-acc-${i}`, name: 'accept_task', arguments: { taskId } },
          }) as StreamDelta,
      ),
      { type: 'done', finishReason: 'tool_use' } as StreamDelta,
    ];
  };
}

/** 装配 LLM mock：PM 按脚本逐轮（脚本耗尽 → 终文兜底）；子 agent 按任务正文
 *  回执，命中闸门即挂起（回执由测试 reply() 手工驱动） */
function installLlm(pmRounds: RoundScript[]): void {
  vi.mocked(createLLMProvider).mockReset();
  pmChatCalls.length = 0;
  let pmRound = 0;
  vi.mocked(createLLMProvider).mockImplementation(((model: { model?: string }) => {
    const isPm = model?.model === 'pm-model';
    if (isPm) {
      return {
        chat: vi.fn(),
        chatStream: vi.fn(async function* (msgs: unknown): AsyncGenerator<StreamDelta> {
          // 快照：runChatLoop 跨轮复用并增长同一 messages 数组——按引用存会看到
          // 后续轮追加的 tool 行，断言口径失真（cycle-sync 同款）
          pmChatCalls.push(
            (msgs as ChatMsg[]).map((m) => ({ ...m })),
          );
          const entry = pmRounds[pmRound];
          const deltas =
            entry === undefined
              ? textRound('（脚本耗尽兜底）')
              : typeof entry === 'function'
                ? entry((msgs as ChatMsg[]).map((m) => ({ ...m })))
                : entry;
          pmRound += 1;
          for (const d of deltas) yield d;
        }),
      };
    }
    return {
      chat: vi.fn(),
      chatStream: vi.fn(async function* (
        msgs: Array<{ role: string; content?: string }>,
        _tools: unknown,
        signal?: AbortSignal,
      ): AsyncGenerator<StreamDelta> {
        const firstUser = String(msgs.find((m) => m.role === 'user')?.content ?? '');
        if (gateMatch?.(firstUser)) {
          await Promise.race([
            gatePromise,
            new Promise<void>((resolve) => {
              signal?.addEventListener('abort', () => resolve(), { once: true });
            }),
          ]);
          if (signal?.aborted) {
            const e = new Error('The operation was aborted');
            e.name = 'AbortError';
            throw e;
          }
        }
        yield { type: 'text', content: `回执:${firstUser}` };
        yield { type: 'done', finishReason: 'stop' };
      }),
    };
  }) as unknown as typeof createLLMProvider);
}

/** 组装三 runner 真实 RouterService（PM + 两子；spawn 各自产新壳）。
 *  onIdle 接线 = 生产 runtime-registry 同款（notifyRunnerIdle——空闲边沿驱动
 *  §6.6 闭合 / §6.7 叫起；不接线则周期永不闭合）。 */
function mkCycleRigs(): {
  svc: RouterService;
  pmRunner: AgentRunner;
  pmRigs: Array<{ child: ChildProcess; sent: Array<Record<string, unknown>> }>;
  subRigs: Array<{ child: ChildProcess; sent: Array<Record<string, unknown>> }>;
} {
  const pmRigs: Array<{ child: ChildProcess; sent: Array<Record<string, unknown>> }> = [];
  const subRigs: Array<{ child: ChildProcess; sent: Array<Record<string, unknown>> }> = [];
  const spawnPm = vi.fn(async (): Promise<ChildProcess> => {
    const rig = mkRoundChild(makeConfig());
    pmRigs.push(rig);
    return rig.child;
  });
  const mkSpawnSub = (assignmentId: string) =>
    vi.fn(async (): Promise<ChildProcess> => {
      const rig = mkRoundChild(subConfigOf(assignmentId));
      subRigs.push(rig);
      return rig.child;
    });
  const mkRunner = (assignmentId: string, spawn: () => Promise<ChildProcess>): AgentRunner => {
    const pool = new WarmPool({ spawn });
    livePools.push(pool);
    const runner = new AgentRunner({
      agentAssignmentId: assignmentId,
      agentUserId: `agent-${assignmentId}`,
      workspaceId: 'ws',
      warmPool: pool,
      taskEndGraceMs: 60_000,
      onIdle: notifyRunnerIdle,
    });
    liveRunners.push(runner);
    return runner;
  };
  const runners = new Map<string, AgentRunner>([
    ['inst-pm', mkRunner('inst-pm', spawnPm)],
    ['inst-sub1', mkRunner('inst-sub1', mkSpawnSub('inst-sub1'))],
    ['inst-sub2', mkRunner('inst-sub2', mkSpawnSub('inst-sub2'))],
  ]);
  const svc = new RouterService({ runners });
  setRunnerIdleHandler((assignmentId, forcedExit, roundStartedAt, sessionId, finishReason) => {
    svc.onPmIdle(sessionId, assignmentId, forcedExit, roundStartedAt, finishReason);
  });
  const pmRunner = runners.get('inst-pm')!;
  return { svc, pmRunner, pmRigs, subRigs };
}

// === 断言助手（任务书 Step 1 的助手面） ===

/** 会话顶层行：剔除周期行（cycle_anchor / cycle_summary 等非 m.room.message 行）、
 *  分段行与子 agent 行（parent 非空）——回复组的分组输入面（§7.1） */
function topLevelRows(sessionId: string): MessageRow[] {
  return listMessagesBySession(sessionId).filter(
    (m) =>
      m.eventType === 'm.room.message' &&
      m.parentStreamSessionId === null &&
      m.segmentOf === null,
  );
}

/** 顶层行种类：带回执结构化标记的系统行 → `receipt:<taskId>`（§8 标记）；
 *  用户行 / 无标记系统行 → 'user'（spec §5.4 system → user 轮）；队长行 → 'agent' */
function rowKind(m: MessageRow): string {
  const meta = parseReceiptMeta(m.contextJson);
  if (meta) return `receipt:${meta.taskId}`;
  if (m.sender === LEADER_AGENT_USER_ID) return 'agent';
  return 'user';
}

/** 回执行行（parseReceiptMeta 命中的 system 行——D11 即时落库断言源） */
function receiptRows(sessionId: string): MessageRow[] {
  return listMessagesBySession(sessionId).filter(
    (m) => m.sender === 'system' && parseReceiptMeta(m.contextJson) !== null,
  );
}

/** 行的物理 rowid（L25：created_at 并列时的落库次序仲裁——先后断言的显式依据） */
function rowidOf(id: string): number {
  return (
    getDb().prepare('SELECT rowid AS rid FROM messages WHERE id = ?').get(id) as { rid: number }
  ).rid;
}

/** 汇总卡行 body（无 → null） */
function summaryPayload(sessionId: string): { cycleNo: number; variant: string } | null {
  const row = listMessagesBySession(sessionId).find((m) => m.eventType === 'cycle_summary');
  return row ? (JSON.parse(row.body) as { cycleNo: number; variant: string }) : null;
}

// === 全局 beforeEach / afterEach ===

describe('自主主 agent 整链往返回归锁（spec 2026-11-26 §6.3–§6.8）', () => {
  let exitSpy: MockInstance<typeof process.exit>;
  const originalSend = process.send;
  let svc: RouterService | null = null;

  beforeEach(() => {
    // 整改 A5：先关掉上一条用例可能残留的缓存连接（getDb 单例跨用例存活——
    // 若上条用例死后残留续体已把连接指到回落目录，不关则本条 setupDb 之后
    // 拿到的仍是那个库，事故即从这里放大）。
    closeDb();
    activeLoopSsis.clear();
    liveRunners.length = 0;
    livePools.length = 0;
    internalEvents.length = 0;
    childUpstream.length = 0;
    childMessageHandlers.clear();
    gateMatch = null;
    gatePromise = Promise.resolve();
    setupDb();
    __resetDispatchRegistryForTest();
    __clearLaneForTest();
    dispatchWaitMod.__resetCycleStateForTest?.();
    __resetEventBufferForTest();
    __setMemoryProviderForTest(stubMemoryProvider);
    vi.useFakeTimers();

    // process.send 桩：内部事件信封进真实桥（信封 sender = 生产 spawner 闭包身份
    // 等价物）；其余上行广播给 runner 侧 handler，并接真实 handleStreamChunk 落库
    // 链（生产 spawn 的 onChunk 同款接线——队长回合的顶层消息行真实落库可断言）
    process.env.MOMO_RUNTIME_CHILD = '1';
    process.send = ((msg: unknown, callback?: (err: Error | null) => void): boolean => {
      const m = msg as { type?: string };
      if (m?.type === INTERNAL_EVENT_MSG) {
        const env = msg as InternalEventMsg;
        internalEvents.push(env);
        handleChildMessage(msg, env.sender);
      } else {
        childUpstream.push(msg as Record<string, unknown>);
        handleStreamChunk(msg as Parameters<typeof handleStreamChunk>[0]);
        for (const h of [...childMessageHandlers]) h(msg);
      }
      if (callback) callback(null);
      return true;
    }) as NonNullable<typeof process.send>;

    // 生产子进程下行 IPC 消费面（runtime-entry main() 同款监听器）：
    // cycle-context / cycle-closed / steer 兜底消费
    const factory = runtimeEntryMod.createTaskMessageListener;
    if (typeof factory === 'function') {
      prodListener = factory(makeConfig(), makeCtx());
      process.on('message', prodListener);
    }

    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(async () => {
    if (prodListener) {
      process.off('message', prodListener);
      prodListener = null;
    }
    // ── 在途回合收干（整改 A5，先于一切 env / 临时目录拆除；cycle-closing
    //    同款三步）──
    // 用例中途失败时，壳侧 runTaskChatLoop 的 promise 链还在跑；下方既有同步
    // 复位链跑完后，残留续体会在 AP_USER_DATA_DIR 已删的窗口里 getDb() 落到
    // 回落目录（事故本体）。按真实中止面收口：
    // ① 广播 abort——runChatLoop 的 abortListener 按 streamSessionId 自过滤，
    //    挂起闸门里等着的 loop 同样被解除；
    // ② 真实宏任务冲刷——abort 收尾（终态落库 / end chunk / task-end 上行）
    //    在 env 与库仍在位的窗口内走完。注意 10 轮让步不是收敛保证：此刻假
    //    时钟还装着，挂在 fake timer 上的续体不会被冲刷，而是随后被
    //    vi.useRealTimers() 丢弃（13-A 复审实测：10 轮让步后首条用例剩 2 个、
    //    其余 1 个）——真正的中止靠 ① 的 abort 与 ③ 的 destroy，冲刷只是
    //    给它们一个落地窗口；
    // ③ runner.destroy() 清活跃表与 safetyTimer、WarmPool.destroyAll() 回收
    //    壳 child、svc.stop() 清 RouterService 计时器（下方既有调用）。
    for (const ssi of activeLoopSsis) {
      emitChildIpcMessage({ type: 'abort', streamSessionId: ssi });
    }
    for (let flush = 0; flush < 10; flush += 1) {
      await new Promise<void>((resolve) => realSetImmediate(resolve));
    }
    for (const runner of liveRunners) runner.destroy();
    for (const pool of livePools) pool.destroyAll();
    setRunnerIdleHandler(null);
    svc?.stop();
    svc = null;
    setBridgeRouter(null);
    process.send = originalSend;
    delete process.env.MOMO_RUNTIME_CHILD;
    exitSpy.mockRestore();
    vi.useRealTimers();
    __resetMemoryProviderForTest();
    __resetDispatchRegistryForTest();
    __clearLaneForTest();
    dispatchWaitMod.__resetCycleStateForTest?.();
    __resetEventBufferForTest();
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  // === 助手（依赖 describe 内状态——svc / sessId / gates） ===

  /** 生产时序的用户消息：owner 行先落库（session-service 同序），再经 routeUserChat
   *  派发——行时间戳与派发时序与生产一致，不手插凑场景 */
  async function userSays(body: string, streamSessionId?: string): Promise<void> {
    insertMessage({
      sessionId: sessId,
      sender: 'owner',
      eventType: 'm.room.message',
      body,
    });
    await svc!.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body,
      ...(streamSessionId !== undefined ? { streamSessionId } : {}),
    });
  }

  /** 子 agent 回执（生产时序：子 agent task_reply → 桥 → routeTaskReply →
   *  链落定 → 回执行即时落库 → 投递队列） */
  function reply(taskId: string, status: 'completed' | 'failed' | 'needs_input', body: string): void {
    sendTaskReplyEvent(sessId, `agent-${taskIdToSub(taskId)}`, {
      task_id: taskId,
      status,
      body,
      tool_calls_used: 1,
      reply_to: 'inst-pm',
    });
  }

  /** 测试内 t-N 形态 taskId → 子 agent（dispatch 顺序 1→sub1 / 2→sub2）。
   *  B2 身份校验要求回执 sender = 链的目标子 agent */
  function taskIdToSub(taskId: string): string {
    const order = dispatchContents().findIndex((c) => c.task_id === taskId);
    return order === 0 ? 'inst-sub1' : 'inst-sub2';
  }

  /** 队长已开启的回合数（PM child 收到的 task-config 数——每回合恰一条） */
  function leaderTurnCount(rigs: { pmRigs: Array<{ sent: Array<Record<string, unknown>> }> }): number {
    return rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent)).length;
  }

  /** 等队长第 n 回合结束：task-config 已到 n 条且 runner 活跃表清空（空闲边沿
   *  已可触发——闭合 / 重投都挂在这一边沿之后） */
  async function leaderTurnDone(
    rigs: { pmRunner: AgentRunner; pmRigs: Array<{ sent: Array<Record<string, unknown>> }> },
    n: number,
  ): Promise<void> {
    await settleUntil(
      () =>
        leaderTurnCount(rigs) >= n &&
        !rigs.pmRunner.hasActiveForSession(sessId),
      `队长第 ${n} 回合结束`,
    );
  }

  it('① 派两个子 agent、收工、结果齐了叫起一次、验收后周期闭合', async () => {
    // 脚本：r1 派两链（立即返回确认文案）→ r2 收工（INV-5：不被拦截）；
    // 叫起回合：r3 按触发语逐链 accept_task → r4 终文 → 空闲边沿 natural 闭合
    installLlm([
      [
        { type: 'tool_use', toolCall: { id: 'c-ui', name: 'dispatch:ui', arguments: { task: '实现UI模块' } } },
        { type: 'tool_use', toolCall: { id: 'c-fe', name: 'dispatch:fe', arguments: { task: '实现FE模块' } } },
        { type: 'done', finishReason: 'tool_use' },
      ],
      textRound('两个子 agent 还在跑，结果回来我接着汇总'),
      acceptFromWakeRound(),
      textRound('两条结果都已验收汇总'),
    ]);
    // 子 agent 回合恒挂闸门——回执由 reply() 手工驱动，保证「收工在前、回执在后」
    gatePromise = new Promise<void>(() => {});
    gateMatch = () => true;

    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await userSays('并行实现两个模块', 'ss-al-t1');
    await settleUntil(() => dispatchContents().length >= 2, '两条链派出');
    const chainIds = dispatchContents().map((c) => c.task_id as string);
    await leaderTurnDone(rigs, 1);
    expect(leaderTurnCount(rigs)).toBe(1);
    // 锚点在首派时落库（§6.6 闭合判定的链集载体，C1 周期地基沿用）
    expect(hasOpenCycle(sessId)).toMatchObject({ open: true, cycleNo: 1 });

    // t-1 完成：主 agent 空闲且 t-2 仍在途 → 攒齐只落行不叫起（§6.4 / INV-3）
    reply(chainIds[0]!, 'completed', '结果甲');
    await settleUntil(() => receiptRows(sessId).length >= 1, 't-1 回执行落库');
    expect(leaderTurnCount(rigs)).toBe(1); // t-2 仍在途——不叫
    expect(svc!.__receiptDeliveryForTest().heldItems(sessId)).toHaveLength(1);

    // t-2 完成：在途归零 → 连同暂存的一次叫起（§6.4 出队第 5 步）
    reply(chainIds[1]!, 'completed', '结果乙');
    await leaderTurnDone(rigs, 2);
    expect(leaderTurnCount(rigs)).toBe(2);

    // 叫起回合形状（§6.7）：turnKind='wake'，触发语以【子 agent 结果已返回】开头、
    // 两条链各一行，不双送回执正文
    const wakeCfg = sentTaskConfigs(rigs.pmRigs[0]!.sent)[1] as {
      turnKind?: string;
      body?: string;
    };
    expect(wakeCfg?.turnKind).toBe('wake');
    expect(String(wakeCfg?.body).startsWith('【子 agent 结果已返回】')).toBe(true);
    for (const id of chainIds) {
      expect(String(wakeCfg?.body)).toContain(`- ${id}（已完成）：`);
    }
    expect(String(wakeCfg?.body)).not.toContain('--- 回执正文 ---');

    // 验收轮 accept×2 → 终文 → 空闲边沿：无在途、无未决 → natural 闭合（§6.6 b 步）
    await settleUntil(() => hasOpenCycle(sessId).open === false, '周期 natural 闭合');
    // 两段式第二段完成（验收归队长）：任务行 completed（lifecycle accept 投影）+
    // registry done + 汇总卡 verdicts 逐链 accepted（cycle-summary 判定序第 1 步）
    for (const id of chainIds) {
      expect(getTask(id)!.status).toBe('completed');
      expect(dispatchRegistry.get(id)?.status).toBe('done');
    }
    const summary1 = summaryPayload(sessId) as {
      cycleNo: number;
      variant: string;
      verdicts: Array<{ taskId: string; outcome: string }>;
    };
    expect(summary1.verdicts.map((v) => v.outcome)).toEqual(['accepted', 'accepted']);
    expect([...summary1.verdicts.map((v) => v.taskId)].sort()).toEqual([...chainIds].sort());
    // 汇总卡：normal 变体（natural 闭合；无 guard 变体——守卫已退役）
    expect(summaryPayload(sessId)).toMatchObject({ cycleNo: 1, variant: 'normal' });
    // 回执行恰两条（每链一条，D11）；无收尾提醒叫起（验收后无未决链）
    expect(receiptRows(sessId)).toHaveLength(2);
    expect(leaderTurnCount(rigs)).toBe(2);
  });

  it('② 忙时注入：回执行排在主 agent 回应之前', async () => {
    // 脚本（单回合持续在忙）：r1 派链 → r2 wait_chains 挂住本回合（D7——主 agent
    // 想在本回复里等结果）→ 注入到达解除等待（AL-R15 injected）→ r3 按注入验收
    // → r4 终文 → 空闲边沿 natural 闭合（无提醒）
    installLlm([
      [
        { type: 'tool_use', toolCall: { id: 'c-ui', name: 'dispatch:ui', arguments: { task: '实现UI模块' } } },
        { type: 'done', finishReason: 'tool_use' },
      ],
      (msgs) => {
        const ids = dispatchedIds(msgs);
        if (ids.length === 0) return textRound('（未见派发确认——兜底终文）');
        return [
          { type: 'tool_use', toolCall: { id: 'c-wait', name: 'wait_chains', arguments: { taskIds: ids } } } as StreamDelta,
          { type: 'done', finishReason: 'tool_use' } as StreamDelta,
        ];
      },
      (msgs) => {
        const ids = injectedReceiptIds(msgs);
        if (ids.length === 0) return textRound('（未见注入回执——兜底终文）');
        return [
          { type: 'tool_use', toolCall: { id: 'c-acc', name: 'accept_task', arguments: { taskId: ids[0] } } } as StreamDelta,
          { type: 'done', finishReason: 'tool_use' } as StreamDelta,
        ];
      },
      textRound('结果已收到并验收，汇总完成'),
    ]);
    gatePromise = new Promise<void>(() => {});
    gateMatch = () => true;

    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await userSays('实现UI模块，等结果出来直接验收', 'ss-al-t2');
    await settleUntil(() => dispatchContents().length >= 1, '链派出');
    const chainId = dispatchContents()[0]!.task_id as string;
    // 回执到达时主 agent 仍在回合里：wait_chains 已注册等待（回合活跃的确定性证据）
    await settleUntil(() => dispatchWaitMod.__pendingWaitCountForTest() >= 1, 'wait_chains 等待注册');

    // L25：reply 前推进时钟——回执行与其前行的落库时刻分开。注意这不足以
    // 把回执行与承接行拉开（注入 roll 前后两行仍可同一毫秒）：行种类序列
    // 断言仍按 created_at 读序，真正咬合「回执行在承接行之前」的是下方
    // 新增的 rowid 断言
    await vi.advanceTimersByTimeAsync(10);
    reply(chainId, 'completed', '结果甲');
    // 忙 → 注入当前回合（§6.4 出队第 2 步）；steer 载荷带 receipt 标记 + forceRoll
    await settleUntil(
      () =>
        rigs.pmRigs[0]!.sent.some(
          (m) =>
            m?.type === 'steer' &&
            (m as { receipt?: { taskId?: string } }).receipt?.taskId === chainId &&
            (m as { forceRoll?: unknown }).forceRoll === true,
        ),
      '回执注入 steer（receipt + forceRoll）',
    );
    // 注入解除 wait_chains 在册等待（AL-R15），回合继续 → accept → 终文 → 闭合
    await settleUntil(() => dispatchWaitMod.__pendingWaitCountForTest() === 0, '等待被注入解除');
    await leaderTurnDone(rigs, 1);
    await settleUntil(() => hasOpenCycle(sessId).open === false, '周期 natural 闭合');

    // INV-6 核心锁：顶层行序依次为——派发那一行（被注入前滚动定格）、回执行、
    // 承接行（含对回执的处理）。回执行落在两行之间 = 因果顺序与阅读顺序一致
    const kinds = topLevelRows(sessId).map(rowKind);
    expect(kinds.slice(-3)).toEqual(['agent', `receipt:${chainId}`, 'agent']);
    // L25：行种类序列之外，「回执行在承接行之前」显式落成 rowid 断言——
    // 注入 roll 前后两行的落库时刻可能并列（同一毫秒），先后此前只靠隐式的
    // rowid 返回序；变异「承接行先于回执行落库 / 读取序倒挂」下本断言红
    const lastThree = topLevelRows(sessId).slice(-3);
    expect(rowidOf(lastThree[1]!.id)).toBeLessThan(rowidOf(lastThree[2]!.id));
    // 注入正文 = 回执全文（§6.8 自包含——回合内看不到回执行）
    const steerMsg = rigs.pmRigs[0]!.sent.find((m) => m?.type === 'steer') as { body?: string };
    expect(String(steerMsg?.body)).toContain('【dispatch 回执自动送达】');
    expect(String(steerMsg?.body)).toContain('结果甲');
  });

  it('③ 用户插话断开：插话前后与回执续写分属不同的顶层段（分组归渲染层）', async () => {
    // 电子侧载体：只断言顶层行种类序列（回执行落在插话回应之后、叫起续写之前）。
    // 外框分组断言留在渲染层（groupTimelineRows——Task 9/11 已锁；electron 测试
    // 不跨 workspace import 渲染层模块）
    installLlm([
      [
        { type: 'tool_use', toolCall: { id: 'c-ui', name: 'dispatch:ui', arguments: { task: '实现UI模块' } } },
        { type: 'done', finishReason: 'tool_use' },
      ],
      textRound('已派出，先等结果'),
      textRound('收到补充，一并纳入'),
      acceptFromWakeRound(),
      textRound('结果已验收，汇总完成'),
    ]);
    gatePromise = new Promise<void>(() => {});
    gateMatch = () => true;

    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await userSays('实现UI模块', 'ss-al-t3');
    await settleUntil(() => dispatchContents().length >= 1, '链派出');
    const chainId = dispatchContents()[0]!.task_id as string;
    await leaderTurnDone(rigs, 1);

    // 用户插话：主 agent 已收工 → 插话开启一次回应（D6 沿用——新回合非注入）。
    // L25：插话前推进时钟——插话行与其前行的落库时刻分开
    await vi.advanceTimersByTimeAsync(10);
    await userSays('顺便补一句', 'ss-al-t3-user2');
    await leaderTurnDone(rigs, 2);

    // 回执到达：主 agent 空闲且在途归零 → 叫起续写（§6.4 出队第 5 步）。
    // L25：reply 前推进时钟——回执行与回应行的落库时刻分开
    await vi.advanceTimersByTimeAsync(10);
    reply(chainId, 'completed', '结果甲');
    await leaderTurnDone(rigs, 3);
    await settleUntil(() => hasOpenCycle(sessId).open === false, '周期 natural 闭合');

    // 顶层行种类序列：用户行 / 队长行 / 插话 / 回应 / 回执行 / 叫起续写——
    // 插话行断开组（INV-7：外框只在用户消息处断开）；回执行归插话回应之后的组
    const topRows = topLevelRows(sessId);
    expect(topRows.map(rowKind)).toEqual([
      'user',
      'agent',
      'user',
      'agent',
      `receipt:${chainId}`,
      'agent',
    ]);
    // L25：「插话在回应之前」「回执行在叫起续写之前」显式落成 rowid 断言——
    // 插话行与回应行、回执行与续写行的落库时刻可能并列（同一毫秒），先后
    // 此前只靠隐式的 rowid 返回序；变异「写入序或读取序倒挂」下本断言红
    expect(rowidOf(topRows[2]!.id)).toBeLessThan(rowidOf(topRows[3]!.id));
    expect(rowidOf(topRows[4]!.id)).toBeLessThan(rowidOf(topRows[5]!.id));
  });

  it('④ 历史重建：每条回执在后续回合的上下文里恰好一次', async () => {
    installLlm([
      [
        { type: 'tool_use', toolCall: { id: 'c-ui', name: 'dispatch:ui', arguments: { task: '实现UI模块' } } },
        { type: 'tool_use', toolCall: { id: 'c-fe', name: 'dispatch:fe', arguments: { task: '实现FE模块' } } },
        { type: 'done', finishReason: 'tool_use' },
      ],
      textRound('两个子 agent 还在跑，结果回来我接着汇总'),
      acceptFromWakeRound(),
      textRound('两条结果都已验收汇总'),
    ]);
    gatePromise = new Promise<void>(() => {});
    gateMatch = () => true;

    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await userSays('并行实现两个模块', 'ss-al-t4');
    await settleUntil(() => dispatchContents().length >= 2, '两条链派出');
    const chainIds = dispatchContents().map((c) => c.task_id as string);
    await leaderTurnDone(rigs, 1);

    // 两条回执先后落定（攒齐暂存 → 归零叫起）；回执行即时落库（D11）
    reply(chainIds[0]!, 'completed', '结果甲');
    reply(chainIds[1]!, 'completed', '结果乙');
    await leaderTurnDone(rigs, 2);
    await settleUntil(() => hasOpenCycle(sessId).open === false, '周期 natural 闭合');
    expect(receiptRows(sessId)).toHaveLength(2);

    // 叫起回合的上下文重建（§6.7：不带 excludeTrailingOwnerRow——最后的用户轮
    // 正是最新一条回执行）：每条回执作为用户轮恰好出现一次（D18：回执行不带
    // 流 id → 不被流族丢弃；不双送——本回合无注入，回执行是唯一载体）
    // F54：这里的库状态与真实叫起时**不同**——叫起行与回执行同毫秒落库，
    // 回执行落进叫起族的时间窗，真实重建会把窗内回执行丢掉；它恰好因此成为
    // 「窗内回执行被丢」的唯一锁。不要「对齐夹具」把它改成真实叫起的时序，
    // 否则这层巧合就没了（真实叫起面的断言在下方 L24 的 LLM 输入锁上）
    const ctx = rebuildSessionContext(sessId, { limitTurns: 20, excludeTrailingOwnerRow: false });
    const userMessagesContaining = (needle: string): number =>
      ctx.messages.filter((m) => m.role === 'user' && m.content.includes(needle)).length;
    expect(userMessagesContaining('结果甲')).toBe(1);
    expect(userMessagesContaining('结果乙')).toBe(1);

    // L24（Task 13）：上面断言的是测试自建的重建结果——真实叫起回合读到的
    // 上下文由 runtime-entry 组装（turnKind='wake' 不带 excludeTrailingOwnerRow，
    // runtime-entry 叫起回合分支），以夹具快照的 LLM 输入为准。注意真实输入
    // 有两层提到回执正文：叫起清单行（§6.7 itemLine 引用正文首行，设计如此）
    // 与重建的历史回执行——D18「每条回执恰好一次」锁的是**回执行形态**这一层
    // （按【dispatch 回执自动送达】标记过滤）：变异「叫起回合也带
    // excludeTrailingOwnerRow」下末条回执行从历史消失（清单行仍在，过滤后
    // 不受干扰）、流族过滤（回执行不带流 id 被丢）或双份落行都会偏离恰一次。
    // F54：按结构识别叫起回合（末条 user 以【子 agent 结果已返回】开头——
    // wakeCompletedIds 同款解析），不按下标取：夹具轮次演化时下标会静默漂移
    const wakeRound = [...pmChatCalls]
      .reverse()
      .find((round) => {
        const lastUser = [...round].reverse().find((m) => m.role === 'user');
        return lastUser !== undefined && lastUser.content.startsWith('【子 agent 结果已返回】');
      });
    expect(wakeRound).toBeDefined();
    const wakeInput = wakeRound!;
    // F54：带标记的行恰 2 条——堵住「两条回执被并进一条 user 消息仍各计 1」
    // 的盲点（下方按 needle 计数的断言在并行情况下也各命中 1，只有行数锁
    // 能分辨「两行」与「一行含两标记」）
    expect(
      wakeInput.filter(
        (m) => m.role === 'user' && m.content.includes('【dispatch 回执自动送达】'),
      ),
    ).toHaveLength(2);
    const receiptRowsInWake = (needle: string): number =>
      wakeInput!.filter(
        (m) =>
          m.role === 'user' &&
          m.content.includes('【dispatch 回执自动送达】') &&
          m.content.includes(needle),
      ).length;
    expect(receiptRowsInWake('结果甲')).toBe(1);
    expect(receiptRowsInWake('结果乙')).toBe(1);
  });
});
