// electron/tests/integration/cycle-sync-roundtrip.test.ts
//
// 周期同步端到端回归锁（2026-11-26 自主主 agent 改写：派发不等待——旧「单回合
// 同步挂起/聚合」与「回合结束守卫」已随阻塞模型退役，断言换载到投递队列模型）。
// 四场景在真实全链（RouterService + internal-event-bridge + AgentRunner/WarmPool +
// runTaskChatLoop + dispatchRegistry + 回执投递队列 + 真实 SQLite）上走完周期闭环：
//
//   ① 攒齐再叫 + 收尾提醒一次 + 交接行闭合（§6.4 攒齐 / §6.6 D22 / §7.5）——
//      3 链并行派出（立即返回）→ 队长收工（INV-5 不被拦截）→ 回执行即时落行
//      （D11）→ 前两条暂存、在途归零一次叫起 → wake 回合收工不验收 → 空闲边沿
//      收尾提醒一次（【以下事项还在等你处理】）→ 提醒回合仍不处理 → 落交接行
//      （【待验收】×3，handoff 标记）+ natural 闭合（verdicts 未获验收结论升级
//      人工——D15）+ 闭合后队长销毁
//   ② 中途修正（§6.9 用户插话不变 + AL-R15 注入解除等待）——wait_chains 挂住
//      回合等两链 → 挂起中用户输入 → 8s 合批窗口内不打扰 → steer 注入 →
//      等待以 injected 解除 → 决策轮（上下文含 [用户中途补充]）重派修正链
//      （锚点追加）→ 回合收工 → 三链回执攒齐叫起 → wake 回合验收×3 → natural 闭合
//   ③ 停止（P2 §8 语义改写，2026-11-25 Task 2 + D14）——endCycle('user') →
//      在途链收口（registry/账本 cancelled + 子流 abort 广播）+ 零 steer + 汇总卡
//      user_ended / 未收口链一律 interrupted + 锚点 closed + 子进程周期语境清 +
//      停止的链零回执行不投递（D14）+ 已完链回执行保持在库；迟到回执幂等忽略
//   ④ 恢复（§5.2 / Review Focus ③，2026-11-25 既有锁原样保留）——挂起期 kill
//      队长 → 锚点行在库（周期不丢）→ 重启对账 reconcileDispatchTasksAtBoot
//      收口未完链 + 已完链回执在库 → 用户消息唤醒经注入回落派发（车道已随进程
//      消亡——steer 不可达）
//   ⑤ 停止全链（P2 §8.2，2026-11-25 Task 7 + D14 队列清空）——stopAll 急停
//      真链路收口：2 链并行在途（队长回合已自然收工——派发不等待）→ stopAll →
//      链全 cancelled + 两条子流 aborted + 锚点 closed + user_ended 汇总卡 +
//      零 steer + 人工请求全 cancelled（会话内 scope）+ 投递队列清空 →
//      停止后用户发新消息开新周期（新锚点 #2 + 队长新回合 + 回执叫起验收闭合）
//
// 夹具保真度（momo-test-rules）：真实 RouterService / 桥 / runner / runTaskChatLoop
// 全链——PM 与子 agent 的「子进程」是收 task-config 即在本进程跑真实回合的壳；
// mock 只落在 LLM provider、子进程壳与 process.send 桩。周期簿记断言直查
// messages 表。空闲边沿按生产接线（onIdle = notifyRunnerIdle +
// setRunnerIdleHandler——§6.6 闭合 / §6.7 叫起挂在这条边沿上）。
//
// 红绿对照协议（Task 6 交付 ④）：本文件在 C1 前基线（15e6e0b2）上运行时场景①
// 为**断言级红**（锚点行 0 条 / 系统行 0 条——周期簿记不存在，其余全链机器照跑），
// 场景②③④为行为级红（注入合批/周期语境/endCycle 机器缺位）。为此本文件对 C1
// 新增导出（cycle-state / cycle-lifecycle / dispatch-wait 周期面 / runtime-entry
// 监听器工厂）一律经命名空间可选访问，不静态具名导入——基线上这些导出为
// undefined，测试主体仍可执行到断言。
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

// mock electron：routeDispatch → lane-status → stream-relay 的 BrowserWindow 推送
// 在测试环境静默降级（cycle-lifecycle.test.ts 同款）
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// extraction 最小 mock，防真实提取链跨模块读写测试库（adjudication-roundtrip 同款）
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
  sendDispatchEvent,
  sendTaskReplyEvent,
  type InternalEventMsg,
} from '../../src/main/agent/internal-event';
import * as dispatchWaitMod from '../../src/main/agent/dispatch-wait';
import { __clearLaneForTest } from '../../src/main/agent/session-lane';
import { reconcileDispatchTasksAtBoot } from '../../src/main/agent/dispatch-task-ledger';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  insertSession,
  addSessionMember,
} from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import type { MessageRow } from '../../src/main/storage/messages/repo';
import { parseReceiptMeta, parseHandoffMeta } from '../../src/main/agent/receipt-meta';
import { handleStreamChunk, __resetEventBufferForTest } from '../../src/main/agent/stream-relay';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';
import { getTask } from '../../src/main/storage/tasks/repo';
import {
  insertHumanRequest,
  getHumanRequest,
} from '../../src/main/storage/tasks/human-requests-repo';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { emitChildIpcMessage } from '../agent/child-ipc-sim';
import { completedToolResult } from '../agent/completed-tool-result';

const { runTaskChatLoop } = runtimeEntryMod;

// === 常量（与生产对齐；具名导入 C1 新导出会破坏基线运行，故常量化） ===

/** 周期用户注入合批窗口（router-service INJECT_DEBOUNCE_MS，spec §5.3 决议④） */
const INJECT_DEBOUNCE_MS = 8_000;

// === 夹具 ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-sync-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessId = '';

/** process.send 捕获的内部事件信封（生产信封原样） */
const internalEvents: InternalEventMsg[] = [];

/** 子 runtime 的非内部上行（chunk / task-end——广播给全部 runner 侧 handler） */
const childUpstream: Array<Record<string, unknown>> = [];

/** 各「子进程」壳注册的 runner 侧 message handler（上行广播目标——各自按流过滤） */
const childMessageHandlers = new Set<(msg: unknown) => void>();

/** 生产 taskMessageListener（C1 监听器工厂产出；基线上工厂缺失 → null，周期 IPC 消息按基线语义丢弃） */
let prodListener: ((msg: unknown) => Promise<void>) | null = null;

/** routeUserChat 的实例 spy（mkCycleRigs 装配时挂——保真实调用语义，仅记录；
 *  内部唤醒路径（deliver* → this.routeUserChat）复活时同样被计入） */
let routeChatSpy: MockInstance<typeof RouterService.prototype.routeUserChat> | null = null;

/** 队长（PM）的 agentUserId——顶层消息行断言的 sender 口径（makeConfig 同源） */
const LEADER_AGENT_USER_ID = 'agent-inst-pm';

/** PM provider 的 chatStream 各轮调用（messages 断言源） */
const pmChatCalls: Array<Array<{ role: string; toolCallId?: string; content: string }>> = [];

/** 挂起闸门：命中的子回合停在 gate 上（场景②③的慢链），测试显式放行 */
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
  for (const inst of ['inst-pm', 'inst-sub1', 'inst-sub2', 'inst-sub3']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: '周期同步全链', kind: 'chat' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub1', false);
  addSessionMember(sess.id, 'inst-sub2', false);
  addSessionMember(sess.id, 'inst-sub3', false);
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
      { slug: 'be', assignmentId: 'inst-sub3', description: 'BE' },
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
 *  其余下行（task-reply / cycle-context / cycle-closed / steer / abort）经
 *  emitChildIpcMessage 直投 process 'message' 监听者（生产子进程同款到达面）。 */
function mkRoundChild(config: RuntimeConfig): { child: ChildProcess; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  const child = {
    pid: 4300 + Math.floor(Math.random() * 1000),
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
        void runTaskChatLoop(msg as TaskConfig, config, makeCtx());
      } else {
        emitChildIpcMessage(msg);
      }
      return true;
    }),
  } as unknown as ChildProcess;
  return { child, sent };
}

/** 纯记录壳（不跑回合——场景④的崩溃前宿主与对账后唤醒宿主） */
function mkPlainChild(): { child: ChildProcess; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  const child = {
    pid: 4600 + Math.floor(Math.random() * 1000),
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

/** 已发出的 dispatch 内部事件 content（按发出顺序） */
function dispatchContents(): Array<Record<string, unknown>> {
  return internalEvents
    .filter((e) => e.eventType === 'io.momo-studio.dispatch')
    .map((e) => e.content);
}

/** 链 id → 子 agent assignment（dispatch 顺序 0→inst-sub1 / 1→inst-sub2 / 2→inst-sub3
 *  ——task_reply 的 B2 身份校验按「sender 反查 = 链目标」放行） */
function subOf(taskId: string, chainIds: string[]): string {
  const idx = chainIds.indexOf(taskId);
  return `inst-sub${idx + 1}`;
}

/** 会话内系统行（sender='system'——周期簿记断言的权威面） */
function systemRows(): Array<{ eventType: string; body: string; taskId: string | null }> {
  return listMessagesBySession(sessId)
    .filter((m) => m.sender === 'system')
    .map((m) => ({ eventType: m.eventType ?? '', body: m.body, taskId: m.taskId ?? null }));
}

/** 周期锚点行 body 载荷（无锚点 → null） */
function anchorPayload(): { cycleNo: number; taskIds: string[]; status: string } | null {
  const row = systemRows().find((r) => r.eventType === 'cycle_anchor');
  return row ? JSON.parse(row.body) : null;
}

/** 指定周期的锚点行 body（无该周期 → null）——⑤ 多周期场景（停止后新消息开
 *  新周期）的断言源：anchorPayload 只取首条锚点行，周期 #2 起须按 cycleNo 定位 */
function anchorPayloadOf(cycleNo: number): { cycleNo: number; taskIds: string[]; status: string } | null {
  const row = systemRows().find((r) => {
    if (r.eventType !== 'cycle_anchor') return false;
    try {
      return (JSON.parse(r.body) as { cycleNo?: number }).cycleNo === cycleNo;
    } catch {
      return false;
    }
  });
  return row ? (JSON.parse(row.body) as { cycleNo: number; taskIds: string[]; status: string }) : null;
}

/** 全程以 systemKickoff 调用 routeUserChat 的次数（P1 Task 13 断言源）：
 *  唤醒通道退役后应为零——deliver* 若复活唤醒会经 this.routeUserChat 被计入。
 *  spy 未挂（mkCycleRigs 装配被重构拆除）时直接抛错——断言 ① 的零计数
 *  必须来自真实测量，不允许经 null 兜底静默空洞绿 */
function routeUserChatKickoffCount(): number {
  if (!routeChatSpy) {
    throw new Error('routeChatSpy 未挂载：systemKickoff 计数源缺失（mkCycleRigs 装配漂移）');
  }
  return routeChatSpy.mock.calls.filter(([input]) => input.systemKickoff === true).length;
}

/** 队长的顶层消息行（P1 Task 13 断言源；isTopLevelMessage 的 electron 侧判等：
 *  m.room.message + 无 parent + 无 segment——子 agent 行带 parentStreamSessionId
 *  天然出局，system 周期行 / 回执行 sender ≠ 队长同样出局。spec §2「一个回合
 *  = 一条顶层 agent 消息行」：唤醒复活的第二个回合会把本计数翻成 2） */
function topLevelLeaderRows(sessionId: string): MessageRow[] {
  return listMessagesBySession(sessionId).filter(
    (m) =>
      m.sender === LEADER_AGENT_USER_ID &&
      m.eventType === 'm.room.message' &&
      m.parentStreamSessionId === null &&
      m.segmentOf === null,
  );
}

/** 会话内 body 以指定前缀过滤的消息行（P1 Task 13 断言源；【待验收】/
 *  【需裁决】类系统行的判别口径 = isLaneMilestoneRow 的 body 前缀面——
 *  deliverAcceptanceToPm 通道退役后周期内应为零） */
function messageRowsWithBodyPrefix(sessionId: string, prefix: string): MessageRow[] {
  return listMessagesBySession(sessionId).filter((m) => m.body.startsWith(prefix));
}

/** 回执行行（context_json 带 receipt 结构化标记的 system 行——D11 断言源） */
function receiptRows(sessionId: string): MessageRow[] {
  return listMessagesBySession(sessionId).filter(
    (m) => m.sender === 'system' && parseReceiptMeta(m.contextJson) !== null,
  );
}

/** 交接行（context_json 带 handoff 结构化标记——§7.5 断言源） */
function handoffRows(sessionId: string): Array<{ row: MessageRow; state: string }> {
  return listMessagesBySession(sessionId)
    .map((m) => ({ row: m, meta: parseHandoffMeta(m.contextJson) }))
    .filter((x): x is { row: MessageRow; meta: NonNullable<ReturnType<typeof parseHandoffMeta>> } => x.meta !== null)
    .map(({ row, meta }) => ({ row, state: meta.state }));
}

/** 汇总卡行 body 载荷（无 → null） */
function summaryPayload(sessionId: string): {
  cycleNo: number;
  variant: string;
  verdicts: Array<{ taskId: string; outcome: string; note: string }>;
  conclusion: string;
  questionBundleRef?: number;
} | null {
  const row = listMessagesBySession(sessionId).find((m) => m.eventType === 'cycle_summary');
  return row ? JSON.parse(row.body) : null;
}

function sentTaskConfigs(sent: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return sent.filter((m) => m?.type === 'task-config');
}

/** 壳 child 的 kill 调用计数（壳内 kill 是 vi.fn——常驻/销毁断言源） */
function killCalls(child: ChildProcess): number {
  return (child.kill as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
}

/** 真实事件循环让步句柄：模块加载时（任何 useFakeTimers 之前）捕获的函数值。
 * vitest fake timers 会一并 fake setImmediate——测试体内裸写
 * `new Promise(r => setImmediate(r))` 挂在 fake 时钟上，无 clock 推进永不
 * resolve（终审 I-3 实证 probe），必须用 faking 前捕获的真身 */
const realSetImmediate = setImmediate.bind(globalThis);

/** fake 时钟下的确定性收敛：小步推进直至谓词成立。每步先真实事件循环让步
 * （微任务+macrotask 双冲刷）再推进 fake 时钟——fork 池高负载下真实 hop
 * 慢于 fake 时钟步进，纯 fake 步进会饿死链路中的真实回调段（终审 I-3①）；
 * 预算 4000→20000（I-3②）。 */
async function settleUntil(pred: () => boolean, what: string, maxMs = 20_000): Promise<void> {
  for (let elapsed = 0; elapsed < maxMs; elapsed += 20) {
    if (pred()) return;
    await new Promise<void>((resolve) => realSetImmediate(resolve));
    await vi.advanceTimersByTimeAsync(20);
  }
  if (!pred()) {
    // 超时诊断快照（事件面/上行面/队长轮次——失败排查的一手现场）
    // eslint-disable-next-line no-console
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

// === LLM mock：脚本轮 + 函数轮 ===

type ChatMsg = { role: string; toolCallId?: string; content: string };

/** 单轮脚本：静态 delta 序列，或按本轮 messages 动态产出（真实 taskId 驱动） */
type RoundScript = StreamDelta[] | ((msgs: ChatMsg[]) => StreamDelta[]);

/** 静态终文轮（恒为数组形态） */
function textRound(text: string): StreamDelta[] {
  return [
    { type: 'text', content: text } as StreamDelta,
    { type: 'done', finishReason: 'stop' } as StreamDelta,
  ];
}

/** 从派发确认文案解析链 taskId（§6.2「已派出：<taskId>（<名>）」——生产队长的
 *  信息来源，跨模块 ID 契约） */
function dispatchedAckIds(msgs: ChatMsg[]): string[] {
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

/** 装配 LLM mock：PM 按脚本逐轮；子 agent 按任务正文回执（可被闸门挂起/中止） */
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
          // 后续轮追加的 tool 行，断言口径失真
          pmChatCalls.push(
            (msgs as Array<{ role: string; toolCallId?: string; content: string }>).map((m) => ({
              ...m,
            })),
          );
          const entry = pmRounds[pmRound];
          const deltas =
            entry === undefined
              ? [
                  { type: 'text', content: '（脚本耗尽兜底）' } as StreamDelta,
                  { type: 'done', finishReason: 'stop' } as StreamDelta,
                ]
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
          // 与 abort race：中止到达即放行（chatStream 检测 aborted 抛 AbortError）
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

/** 组装四 runner 真实 RouterService（PM + 三子；spawn 各自产新壳） */
function mkCycleRigs(): {
  svc: RouterService;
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
  // 每个目标 agent 独立 spawn 闭包：壳的 config.agentUserId 必须与 runner 的
  // assignment 一致——task_reply 的 B2 身份校验（resolveSender 反查 ≠ 链目标
  // 即拒）与 routeDispatch 的成员判定都按它对账
  const mkSpawnSub = (assignmentId: string) =>
    vi.fn(async (): Promise<ChildProcess> => {
      const rig = mkRoundChild(subConfigOf(assignmentId));
      subRigs.push(rig);
      return rig.child;
    });
  const mkRunner = (assignmentId: string, spawn: () => Promise<ChildProcess>): AgentRunner =>
    new AgentRunner({
      agentAssignmentId: assignmentId,
      agentUserId: `agent-${assignmentId}`,
      workspaceId: 'ws',
      warmPool: new WarmPool({ spawn }),
      taskEndGraceMs: 60_000,
      // 空闲边沿按生产接线（runtime-registry 同款）——§6.6 闭合判定 / D22 收尾
      // 提醒 / D19 重投都挂在 notifyRunnerIdle → setRunnerIdleHandler 这条线上
      onIdle: notifyRunnerIdle,
    });
  const svc = new RouterService({
    runners: new Map<string, AgentRunner>([
      ['inst-pm', mkRunner('inst-pm', spawnPm)],
      ['inst-sub1', mkRunner('inst-sub1', mkSpawnSub('inst-sub1'))],
      ['inst-sub2', mkRunner('inst-sub2', mkSpawnSub('inst-sub2'))],
      ['inst-sub3', mkRunner('inst-sub3', mkSpawnSub('inst-sub3'))],
    ]),
  });
  // P1 Task 13：kickoff 计数 spy（spy 保留真实实现——本用例自身的用户消息
  // 调用（不带 systemKickoff）不计入，内部唤醒路径复活时被计入）
  routeChatSpy = vi.spyOn(svc, 'routeUserChat');
  // 空闲边沿接线（router-bootstrap 同款）：runner 归零边沿 → onPmIdle 按会话生效
  setRunnerIdleHandler((assignmentId, forcedExit, roundStartedAt, sessionId, finishReason) => {
    svc.onPmIdle(sessionId, assignmentId, forcedExit, roundStartedAt, finishReason);
  });
  return { svc, pmRigs, subRigs };
}

// === 全局 beforeEach / afterEach ===

describe('周期同步端到端回归锁（周期模型 C1，spec §4/§5 + §11）', () => {
  let exitSpy: MockInstance<typeof process.exit>;
  const originalSend = process.send;
  let svc: RouterService | null = null;

  beforeEach(() => {
    internalEvents.length = 0;
    childUpstream.length = 0;
    childMessageHandlers.clear();
    gateMatch = null;
    gatePromise = Promise.resolve();
    routeChatSpy = null;
    setupDb();
    __resetDispatchRegistryForTest();
    __clearLaneForTest();
    dispatchWaitMod.__resetCycleStateForTest?.();
    // stream-relay 落库链单例复位（orchestration-e2e 同款）：上一用例的
    // pending 事件 / ssi→messageId 缓存不跨用例（每用例全新库）
    __resetEventBufferForTest();
    __setMemoryProviderForTest(stubMemoryProvider);
    vi.useFakeTimers();

    // process.send 桩：内部事件信封进真实桥（信封 sender 即生产 spawner 闭包
    // 身份的等价物——adjudication-roundtrip 同款）；其余上行广播给 runner 侧
    // handler，并接真实 handleStreamChunk 落库链（生产 spawn 的 onChunk 同款
    // 接线——P1 Task 13：队长回合的顶层 agent 消息行因此真实落库可断言；
    // task-end / browser-op 等非 chunk 上行在 routeChunkToBuffer 的 switch 无
    // 命中分支，天然 no-op）
    process.env.MOMO_RUNTIME_CHILD = '1';
    process.send = ((msg: unknown, callback?: (err: Error | null) => void): boolean => {
      const m = msg as { type?: string };
      if (m?.type === INTERNAL_EVENT_MSG) {
        const env = msg as InternalEventMsg;
        internalEvents.push(env);
        handleChildMessage(msg, env.sender);
      } else {
        childUpstream.push(msg as Record<string, unknown>);
        handleStreamChunk(msg as StreamChunk);
        for (const h of [...childMessageHandlers]) h(msg);
      }
      if (callback) callback(null);
      return true;
    }) as NonNullable<typeof process.send>;

    // 生产子进程下行 IPC 消费面（runtime-entry main() 同款监听器）：
    // task-reply → 回执 resolve；cycle-context / cycle-closed → 周期语境。
    // 基线（pre-C1）未导出监听器工厂——回退仅分发 task-reply（基线 main()
    // 内联监听器的相关段等价装配），使红绿对照的红落在周期簿记断言而非
    // 回执不可达的夹具假象上。
    const factory = runtimeEntryMod.createTaskMessageListener;
    if (typeof factory === 'function') {
      prodListener = factory(makeConfig(), makeCtx());
    } else {
      prodListener = (msg: unknown): Promise<void> => {
        dispatchWaitMod.handleTaskReplyIpc(msg);
        return Promise.resolve();
      };
    }
    process.on('message', prodListener);

    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    if (prodListener) {
      process.off('message', prodListener);
      prodListener = null;
    }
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
    // 销毁 stream-relay 落库链单例（含 flush 定时器）——防真实定时器在
    // closeDb 之后触发批量落库报错
    __resetEventBufferForTest();
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('① 攒齐再叫 + 收尾提醒一次 + 交接行闭合：3 链派出 → 收工 → 归零叫起 → 不验收 → 提醒 → 交接行 + natural 闭合', async () => {
    installLlm([
      [
        {
          type: 'tool_use',
          toolCall: { id: 'c-ui', name: 'dispatch:ui', arguments: { task: '实现UI模块' } },
        },
        {
          type: 'tool_use',
          toolCall: { id: 'c-fe', name: 'dispatch:fe', arguments: { task: '实现FE模块' } },
        },
        {
          type: 'tool_use',
          toolCall: { id: 'c-be', name: 'dispatch:be', arguments: { task: '实现BE模块' } },
        },
        { type: 'done', finishReason: 'tool_use' },
      ],
      // 收工轮（INV-5：不被拦截——回合结束守卫已退役，收工即收工）
      [
        { type: 'text', content: '三链已派出，结果回来我接着汇总' },
        { type: 'done', finishReason: 'stop' },
      ],
      // 叫起回合：不表态直接收工（触发语在案——脚本耗尽兜底前的显式终文）
      [
        { type: 'text', content: '（本回合没有要对用户说的话）' },
        { type: 'done', finishReason: 'stop' },
      ],
      // 第 4 轮（收尾提醒回合）走「脚本耗尽兜底」——仍不处理
    ]);
    // 子 agent 回合恒挂闸门——回执由测试经 task_reply 手工驱动，保证
    // 「收工在前、回执在后」的生产时序可确定性重放
    gatePromise = new Promise<void>(() => {});
    gateMatch = () => true;

    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '并行实现三个模块',
      streamSessionId: 'ss-pm-cyc1',
    });

    // 3 链派出（立即返回确认文案）+ 队长收工（回合结束守卫不拦截——INV-5）
    await settleUntil(() => dispatchContents().length >= 3, '3 条 dispatch 事件发出');
    const chainIds = dispatchContents().map((c) => c.task_id as string);
    await settleUntil(
      () =>
        childUpstream.some(
          (c) => c.type === 'end' && c.streamSessionId === 'ss-pm-cyc1' && c.finishReason === 'stop',
        ),
      '队长收工（回合 end(stop)——不被拦截）',
    );
    expect(pmChatCalls).toHaveLength(2);
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'open' });

    // 回执落定：A/B 暂存（攒齐——仍有在途），C 归零一次叫起（§6.4 / INV-3）
    for (const id of chainIds.slice(0, 2)) {
      sendTaskReplyEvent(sessId, `agent-${subOf(id, chainIds)}`, {
        task_id: id,
        status: 'completed',
        body: `回执:${id}`,
        tool_calls_used: 1,
        reply_to: 'inst-pm',
      });
    }
    await settleUntil(() => receiptRows(sessId).length >= 2, '前两条回执行落库');
    expect(rigs.svc.__receiptDeliveryForTest().heldItems(sessId)).toHaveLength(2);
    expect(rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent))).toHaveLength(1); // 未叫起

    sendTaskReplyEvent(sessId, `agent-${subOf(chainIds[2]!, chainIds)}`, {
      task_id: chainIds[2]!,
      status: 'completed',
      body: `回执:${chainIds[2]!}`,
      tool_calls_used: 1,
      reply_to: 'inst-pm',
    });

    // 在途归零 → 攒齐批次一次叫起（wake 回合，触发语逐链列清单）
    await settleUntil(
      () =>
        rigs.pmRigs
          .flatMap((r) => sentTaskConfigs(r.sent))
          .some((m) => (m as { turnKind?: string }).turnKind === 'wake'),
      '攒齐归零叫起 wake 回合',
    );
    const wakeCfg = rigs.pmRigs
      .flatMap((r) => sentTaskConfigs(r.sent))
      .find((m) => (m as { turnKind?: string }).turnKind === 'wake') as { body?: string };
    expect(String(wakeCfg?.body).startsWith('【子 agent 结果已返回】')).toBe(true);
    for (const id of chainIds) {
      expect(String(wakeCfg?.body)).toContain(`- ${id}（已完成）：`);
    }
    // 叫起回合收工（不验收）→ 空闲边沿：已提交待验收 ×3 → 收尾提醒一次（D22）
    await settleUntil(
      () =>
        rigs.pmRigs
          .flatMap((r) => sentTaskConfigs(r.sent))
          .some((m) => String((m as { body?: string }).body ?? '').startsWith('【以下事项还在等你处理】')),
      '收尾提醒叫起一次',
    );
    const reminderCfg = rigs.pmRigs
      .flatMap((r) => sentTaskConfigs(r.sent))
      .find((m) => String((m as { body?: string }).body ?? '').startsWith('【以下事项还在等你处理】')) as {
      body?: string;
    };
    for (const id of chainIds) {
      expect(String(reminderCfg?.body)).toContain(`- ${id}：待验收`);
    }
    // 提醒回合仍不处理（兜底终文）→ 空闲边沿：已提醒过 → 落交接行 + natural 闭合
    await settleUntil(() => handoffRows(sessId).length >= 3, '交接行落库');
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'closed' });

    // 交接行形状（§7.5 / AL-R23）：【待验收】前缀 + handoff 结构化标记 state=submitted
    const handoffs = handoffRows(sessId);
    expect(handoffs.map((h) => h.state)).toEqual(['submitted', 'submitted', 'submitted']);
    for (const h of handoffs) {
      expect(h.row.body.startsWith('【待验收】')).toBe(true);
      expect(h.row.taskId).not.toBeNull();
    }

    // 汇总卡：natural 闭合 normal 变体；未验收链按 D15 落「未获验收结论，升级人工」
    // （verdicts escalated ×3 + 兜底登记 + questionBundleRef 指锚点）
    const summary = summaryPayload(sessId);
    expect(summary).toMatchObject({ cycleNo: 1, variant: 'normal' });
    expect(summary!.verdicts.map((v) => v.outcome)).toEqual(['escalated', 'escalated', 'escalated']);
    expect(summary!.verdicts.every((v) => v.note.includes('升级人工'))).toBe(true);
    expect(summary!.questionBundleRef).toBeDefined();
    // 链账本保持两段式第一段（submitted——交接给用户，验收动作仍可随时发生）
    for (const id of chainIds) expect(getTask(id)!.status).toBe('submitted');
    // 回执行恰 3 条（每链一条，D11）
    expect(receiptRows(sessId)).toHaveLength(3);

    // P1 断言保留：零 systemKickoff 唤醒（叫起经 wakeLeader 专用入口，不经
    // routeUserChat——计数必须来自真实测量）
    expect(routeUserChatKickoffCount()).toBe(0);

    // 周期闭合不销毁主 agent 运行时（AL-R33，设计 §6.7）：闭合挂在空闲边沿、
    // 晚于回合收尾的常驻判定（agent-runner end 分支先按 hasWaitingDispatchWork
    // 决定去留，彼时锚点仍 open → releaseResident 保活），闭合本身无销毁动作；
    // 闭合后运行时按常驻池既有规则回收（同 agent 只留一条 / 空闲 10 分钟 / 池
    // 上限）。守卫时代「闭合后销毁」的锁是闭合先于回合收尾判定的时序副产物，
    // 非设计行为——本锁按 AL-R33 翻转为「不销毁」
    await settleUntil(() => anchorPayload()?.status === 'closed', '周期闭合落定');
    await new Promise<void>((resolve) => realSetImmediate(resolve));
    expect(killCalls(rigs.pmRigs[0]!.child)).toBe(0);
  });

  it('② 中途修正：wait_chains 挂住回合 → 用户 8s 合批注入 → 等待 injected 解除 → 决策轮重派（锚点追加）→ 攒齐叫起验收闭合', async () => {
    installLlm([
      [
        {
          type: 'tool_use',
          toolCall: { id: 'c-a', name: 'dispatch:ui', arguments: { task: '实现UI模块' } },
        },
        {
          type: 'tool_use',
          toolCall: { id: 'c-b', name: 'dispatch:fe', arguments: { task: '实现FE模块（初版）' } },
        },
        { type: 'done', finishReason: 'tool_use' },
      ],
      // 队长想在本回复里等到结果再继续（D7 可选工具）：挂住回合等两链
      (msgs) => {
        const ids = dispatchedAckIds(msgs);
        if (ids.length === 0) return textRound('（未见派发确认——兜底终文）');
        return [
          {
            type: 'tool_use',
            toolCall: { id: 'c-wait', name: 'wait_chains', arguments: { taskIds: ids } },
          } as StreamDelta,
          { type: 'done', finishReason: 'tool_use' } as StreamDelta,
        ];
      },
      // 决策轮：用户方向修正已注入（[用户中途补充]），等待被 injected 解除——
      // B 链按修正重派（锚点追加）
      (msgs) => {
        const note = msgs.some(
          (m) => m.role === 'user' && m.content.includes('[用户中途补充]') && m.content.includes('方向修正'),
        );
        if (!note) return textRound('（未见用户修正注入——兜底终文）');
        return [
          {
            type: 'tool_use',
            toolCall: { id: 'c-d', name: 'dispatch:fe', arguments: { task: 'FE模块修正重派' } },
          } as StreamDelta,
          { type: 'done', finishReason: 'tool_use' } as StreamDelta,
        ];
      },
      // 收工（修正链已派出，结果回来再汇总——INV-5）
      [
        { type: 'text', content: '修正已下达，等结果回来统一汇总' },
        { type: 'done', finishReason: 'stop' },
      ],
      // wake 回合：按触发语逐链验收（A / B / D）
      acceptFromWakeRound(),
      [
        { type: 'text', content: '三链验收完成，修正已落实' },
        { type: 'done', finishReason: 'stop' },
      ],
    ]);
    // 三条子链全挂闸门——回执由测试在回合边界后手工驱动（确定性时序）
    let releaseGate!: () => void;
    gatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    gateMatch = () => true;

    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '并行两个模块',
      streamSessionId: 'ss-pm-cyc2',
    });
    await settleUntil(() => dispatchContents().length >= 2, '2 条 dispatch 事件发出');
    const chainA = dispatchContents()[0]!.task_id as string;
    const chainB = dispatchContents()[1]!.task_id as string;
    // wait_chains 注册等待（回合保持在忙——挂住而非结束）
    await settleUntil(() => dispatchWaitMod.__pendingWaitCountForTest() >= 2, 'wait_chains 注册两链等待');
    expect(pmChatCalls).toHaveLength(2);

    // 挂起中用户方向性输入 → 8s 合批窗口：窗口内不打扰（不派发新回合）
    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '方向修正：FE 改用方案B',
      streamSessionId: 'ss-user-inject',
    });
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS - 1);
    expect(pmChatCalls).toHaveLength(2); // 窗口内不打扰
    await vi.advanceTimersByTimeAsync(1);

    // 注入 → 在册等待以 injected 解除（AL-R15）→ 队长决策轮（上下文含注入行）
    await settleUntil(() => dispatchWaitMod.__pendingWaitCountForTest() === 0, '等待被注入解除');
    await settleUntil(() => pmChatCalls.length >= 3, '队长进入决策轮');
    const decisionRound = pmChatCalls[2]!;
    expect(
      decisionRound.some(
        (m) => m.role === 'user' && m.content.includes('[用户中途补充]') && m.content.includes('方向修正'),
      ),
    ).toBe(true);
    const injectedTool = decisionRound.filter((m) => m.role === 'tool').at(-1)!;
    // wait_chains 工具结果的序列化形状：{done: [{taskId, status, body}], notes}——
    // injected 条目的 body 是解除标记 JSON（resolveCycleInject 的返回体）
    const waitResult = JSON.parse(injectedTool.content) as {
      done: Array<{ taskId: string; status: string; body?: string }>;
      notes: string[];
    };
    const injectedEntry = waitResult.done.find((d) => d.status === 'injected');
    expect(injectedEntry).toBeDefined();
    const injected = JSON.parse(injectedEntry!.body ?? '{}') as {
      status: string;
      pendingChains: Array<{ taskId: string; status: string }>;
      note: string;
    };
    expect(injected.status).toBe('injected');
    expect([...injected.pendingChains.map((p) => p.taskId)].sort()).toEqual([chainA, chainB].sort());
    expect(injected.note).toContain('用户输入已注入');

    // 决策轮重派修正链 D → 锚点追加（appendCycleTask 幂等入集）
    await settleUntil(() => dispatchContents().length >= 3, '重派链 D 发出');
    const chainD = dispatchContents()[2]!.task_id as string;
    expect(anchorPayload()?.taskIds).toEqual([chainA, chainB, chainD]);

    // 队长收工（回合结束守卫不拦截）→ 三链回执攒齐 → 归零一次叫起 → wake 验收
    await settleUntil(
      () =>
        childUpstream.some(
          (c) => c.type === 'end' && c.streamSessionId === 'ss-pm-cyc2' && c.finishReason === 'stop',
        ),
      '队长回合收工',
    );
    releaseGate();
    await settleUntil(() => receiptRows(sessId).length >= 3, '三链回执行落库');
    await settleUntil(
      () =>
        rigs.pmRigs
          .flatMap((r) => sentTaskConfigs(r.sent))
          .some((m) => (m as { turnKind?: string }).turnKind === 'wake'),
      '攒齐归零叫起 wake 回合',
    );

    // wake 回合验收 A/B/D → 终文 → 空闲边沿 natural 闭合（无未决链）
    await settleUntil(() => anchorPayload()?.status === 'closed', '周期 natural 闭合');
    const summary = summaryPayload(sessId);
    expect(summary).toMatchObject({ cycleNo: 1, variant: 'normal' });
    expect([...summary!.verdicts.map((v) => v.outcome)].sort()).toEqual(
      ['accepted', 'accepted', 'accepted'],
    );
    for (const id of [chainA, chainB, chainD]) {
      expect(getTask(id)!.status).toBe('completed');
    }
    // 全程两回合（首回合 + wake 回合）——派发与重派不另起回合（零独立唤醒）
    const pmTaskConfigs = rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent));
    expect(pmTaskConfigs).toHaveLength(2);
    expect(routeUserChatKickoffCount()).toBe(0);
  });

  it('③ 停止（P2 语义改写 + D14）：endCycle(user) → 在途链收口 + 零 steer + interrupted 汇总卡 + 锚点 closed + 语境清 + 停止链零回执行', async () => {
    installLlm([
      [
        {
          type: 'tool_use',
          toolCall: { id: 'c-a', name: 'dispatch:ui', arguments: { task: '实现UI模块' } },
        },
        {
          type: 'tool_use',
          toolCall: { id: 'c-b', name: 'dispatch:fe', arguments: { task: '实现FE模块（慢链）' } },
        },
        { type: 'done', finishReason: 'tool_use' },
      ],
      // 收工轮：A 已回（暂存），B 仍在途——收工不被拦截（INV-5）
      [
        { type: 'text', content: '先收工，等 FE 结果回来再汇总' },
        { type: 'done', finishReason: 'stop' },
      ],
    ]);
    let releaseSlow!: () => void;
    gatePromise = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    gateMatch = () => true;

    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '两个模块，其中 FE 是慢链',
      streamSessionId: 'ss-pm-cyc3',
    });
    await settleUntil(() => dispatchContents().length >= 2, '2 条 dispatch 事件发出');
    const chainA = dispatchContents()[0]!.task_id as string;
    const chainB = dispatchContents()[1]!.task_id as string;
    await settleUntil(
      () =>
        childUpstream.some(
          (c) => c.type === 'end' && c.streamSessionId === 'ss-pm-cyc3' && c.finishReason === 'stop',
        ),
      '队长收工（B 在途，周期不闭合）',
    );
    // A 完成：主 agent 空闲且 B 在途 → 攒齐只落行（回执行即时落库，D11）
    sendTaskReplyEvent(sessId, 'agent-inst-sub1', {
      task_id: chainA,
      status: 'completed',
      body: '链A结果',
      tool_calls_used: 1,
      reply_to: 'inst-pm',
    });
    await settleUntil(() => receiptRows(sessId).length >= 1, 'A 回执行落库');
    expect(getTask(chainA)!.status).toBe('submitted');
    expect(dispatchRegistry.get(chainB)?.status).toBe('in_flight');

    // 用户停止周期（P2 §8）：族三件套收口在途链 + 零 steer + 投递队列清空（D14）
    const out = svc!.endCycle(sessId, 'user');
    expect(out).toEqual({ status: 'closed', cycleNo: 1, abortedChains: [chainB] });
    expect(dispatchRegistry.get(chainB)?.status).toBe('cancelled');
    expect(getTask(chainB)!.status).toBe('cancelled');
    expect(getTask(chainA)!.status).toBe('submitted'); // 已完链不被误伤
    // D14：用户点「停止」之后不投递、不补行——B 零回执行；A 的行保持在库
    expect(receiptRows(sessId)).toHaveLength(1);
    expect(receiptRows(sessId)[0]!.taskId).toBe(chainA);
    // 暂存的 A 回执随队列清空（不叫起）
    expect(svc!.__receiptDeliveryForTest().heldItems(sessId)).toHaveLength(0);

    // P2 停止语义核心锁：零 steer——不向队长注入 cycle_ended 聚合标记（传输面
    // 断言：runner.steer 落 child.send type='steer'，rigs.sent 即观测面）
    expect(rigs.pmRigs.flatMap((r) => r.sent).some((m) => m?.type === 'steer')).toBe(false);

    // 汇总卡：user_ended 变体 + 未收口链（submitted 快链 / cancelled 慢链）一律
    // interrupted + conclusion「由用户停止」+ 零升级登记（问题包零新增——无
    // questionBundleRef）
    const summary = summaryPayload(sessId);
    expect(summary).toMatchObject({ cycleNo: 1, variant: 'user_ended' });
    const byTask = new Map(summary!.verdicts.map((v) => [v.taskId, v.outcome] as const));
    expect(byTask.get(chainA)).toBe('interrupted'); // submitted 未验收 = 未收口
    expect(byTask.get(chainB)).toBe('interrupted'); // abort 收口 cancelled = 未收口
    expect(summary!.conclusion).toContain('由用户停止');
    expect(summary!.conclusion).toContain('2 已中断');
    expect(summary!.questionBundleRef).toBeUndefined();

    // 慢链子回合被 abort 广播收口（chatStream 的 abort race 即放行——中断回执
    // 被已取消链幂等改写；此后再无 steer 类周期事件）
    const slowRig = rigs.subRigs.find((r) =>
      r.sent.some((m) => m.type === 'task-config' && String((m as { body?: unknown }).body).includes('慢链')),
    );
    expect(slowRig).toBeDefined();
    expect(slowRig!.sent.some((m) => m.type === 'abort')).toBe(true);
    releaseSlow();
    await settleUntil(
      () => childUpstream.some((c) => c.type === 'task-end' && dispatchRegistry.get(chainB)?.status === 'cancelled'),
      '慢链子回合收口',
    );
    // 迟到的中断回执幂等忽略：链已落定 → 不落行、不投递（仍恰 1 条 A 的回执行）
    await new Promise<void>((resolve) => realSetImmediate(resolve));
    expect(receiptRows(sessId)).toHaveLength(1);

    // 锚点 closed + 子进程周期语境清（下一次同会话 dispatch 恢复 stage 超时——T2 门禁）
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'closed' });
    if (typeof dispatchWaitMod.sessionCycleCtx === 'function') {
      expect(dispatchWaitMod.sessionCycleCtx(sessId)).toBeUndefined();
    }
  });

  it('④ 恢复：挂起期 kill 队长 → 锚点在库 → 重启对账收口未完链 → 唤醒经注入回落派发', async () => {
    // 崩溃段宿主 = 纯记录壳（真实 runner + mock child——cycle-residency ③ 范式）
    const crashPm = mkPlainChild();
    const crashSub = mkPlainChild();
    const mkPlainRunner = (assignmentId: string, child: ChildProcess): AgentRunner =>
      new AgentRunner({
        agentAssignmentId: assignmentId,
        agentUserId: `agent-${assignmentId}`,
        workspaceId: 'ws',
        warmPool: new WarmPool({ spawn: vi.fn(async () => child) }),
        taskEndGraceMs: 60_000,
      });
    svc = new RouterService({
      runners: new Map<string, AgentRunner>([
        ['inst-pm', mkPlainRunner('inst-pm', crashPm.child)],
        ['inst-sub1', mkPlainRunner('inst-sub1', crashSub.child)],
      ]),
    });
    setBridgeRouter(svc);

    // 队长回合经真实 routeUserChat 派发（占车道）；链 A/B 经真实桥 routeDispatch
    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '周期回合',
      streamSessionId: 'ss-crash',
    });
    const seed = (taskId: string, to: string): void => {
      sendDispatchEvent(sessId, 'agent-inst-pm', {
        body: `任务${taskId}`,
        task_id: taskId,
        dispatch_from: 'inst-pm',
        dispatch_to: to,
        sub_stream_session_id: `ss-${taskId}`,
        tool_stream_session_id: 'ss-crash',
      });
    };
    seed('T-rec-a', 'inst-sub1');
    await settleUntil(() => dispatchRegistry.get('T-rec-a')?.status === 'in_flight', '链 A 注册');
    seed('T-rec-b', 'inst-sub1');
    await settleUntil(() => dispatchRegistry.get('T-rec-b')?.status === 'in_flight', '链 B 注册');
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'open' });
    expect(anchorPayload()!.taskIds).toEqual(['T-rec-a', 'T-rec-b']);

    // 链 A 完成（真实 task_reply 路由 → settle + 两段式 submitted）；B 在途
    sendTaskReplyEvent(sessId, 'agent-inst-sub1', {
      task_id: 'T-rec-a',
      status: 'completed',
      body: '链A结果',
      tool_calls_used: 1,
      reply_to: 'inst-pm',
    });
    await settleUntil(() => getTask('T-rec-a')?.status === 'submitted', '链 A submitted');
    // 已完链聚合材料：子 agent 输出行在库（mock 子回合无流行——手工代表）
    getDb()
      .prepare(
        `INSERT INTO messages (id, session_id, sender, event_type, body, task_id, status, created_at, updated_at)
         VALUES ('m-receipt-a', ?, 'agent-inst-sub1', 'm.room.message', '链A结果回执', 'T-rec-a', 'done', ?, ?)`,
      )
      .run(sessId, Date.now(), Date.now());

    // 挂起期崩溃：SIGKILL 语义（无 end/task-end、无收尾）→ 关库
    crashPm.child.kill!();
    closeDb();

    // 重启：重开库 + 内存态清零（进程级注册表/车道不跨重启）
    runMigrations();
    __resetDispatchRegistryForTest();
    __clearLaneForTest();
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'open' }); // 周期不丢
    expect(anchorPayload()!.taskIds).toEqual(['T-rec-a', 'T-rec-b']);
    expect(getTask('T-rec-a')!.status).toBe('submitted');

    // 启动对账（P1 机器）：未完链 B 收口 + 【任务链中断】里程碑；已完链 A 原样
    reconcileDispatchTasksAtBoot();
    const runB = getDb()
      .prepare('SELECT status, outcome FROM task_runs WHERE task_id = ?')
      .get('T-rec-b') as { status: string; outcome: string | null };
    expect(runB).toEqual({ status: 'failed', outcome: 'interrupted' });
    expect(getTask('T-rec-b')!.status).toBe('in_progress'); // 可续派
    const milestone = listMessagesBySession(sessId).find(
      (m) => m.taskId === 'T-rec-b' && m.sender === 'system' && m.body.includes('【任务链中断】'),
    );
    expect(milestone).toBeDefined();
    expect(
      listMessagesBySession(sessId).some((m) => m.taskId === 'T-rec-a' && m.body === '链A结果回执'),
    ).toBe(true);
    expect(getTask('T-rec-a')!.status).toBe('submitted');

    // 唤醒：重启后用户消息 → 周期 open 注入合批 → 车道已随进程消亡 → 回落正常派发
    const wakePm = mkPlainChild();
    const svc2 = new RouterService({
      runners: new Map<string, AgentRunner>([
        ['inst-pm', mkPlainRunner('inst-pm', wakePm.child)],
      ]),
    });
    await svc2.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '继续汇总',
      streamSessionId: 'ss-wake',
    });
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);
    const wakeCfg = sentTaskConfigs(wakePm.sent);
    expect(wakeCfg).toHaveLength(1); // 回落派发——消息不丢（Review Focus ③）
    expect((wakeCfg[0] as { body?: unknown }).body).toBe('继续汇总');
    expect((wakeCfg[0] as { executionSessionId?: unknown }).executionSessionId).toBe(sessId);
    // 唤醒不翻周期：锚点仍 open（闭合归 C2 回合守卫 / 用户 endCycle）
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'open' });
    svc2.stop();
  });

  it('⑤ 停止全链（P2 §8.2 + D14）：队长在忙（wait_chains 挂住回合）时 stopAll 急停 → 队长流 aborted + 销毁 → 链收口 + 队列清空 → 新消息开新周期', async () => {
    installLlm([
      [
        {
          type: 'tool_use',
          toolCall: { id: 'k-a', name: 'dispatch:ui', arguments: { task: '实现模块A（慢链）' } },
        },
        {
          type: 'tool_use',
          toolCall: { id: 'k-b', name: 'dispatch:fe', arguments: { task: '实现模块B（慢链）' } },
        },
        { type: 'done', finishReason: 'tool_use' },
      ],
      // 队长在本回复里等结果（D7 wait_chains）——回合挂住、队长在忙：恢复
      // 「队长在忙时急停」的前提（AL-R33 末句：用户停止中止在跑回合不受
      // 「闭合不销毁」影响；P2 §8 stopAll 急停含队长流 abort + 回收）
      (msgs) => {
        const ids = dispatchedAckIds(msgs);
        if (ids.length === 0) return textRound('（未见派发确认——兜底终文）');
        return [
          {
            type: 'tool_use',
            toolCall: { id: 'k-wait', name: 'wait_chains', arguments: { taskIds: ids } },
          } as StreamDelta,
          { type: 'done', finishReason: 'tool_use' } as StreamDelta,
        ];
      },
      // 停止后新回合（新周期 #2）：派一条快链（不挂闸门，立即完成）
      [
        {
          type: 'tool_use',
          toolCall: { id: 'k-c', name: 'dispatch:be', arguments: { task: '停止后的新链' } },
        },
        { type: 'done', finishReason: 'tool_use' },
      ],
      // 新周期收工（等待回执——攒齐叫起）
      [
        { type: 'text', content: '新链已派出，等结果回来汇总' },
        { type: 'done', finishReason: 'stop' },
      ],
      // 新周期 wake 回合：验收 + 终文 → natural 闭合
      acceptFromWakeRound(),
      [
        { type: 'text', content: '新周期聚合完成' },
        { type: 'done', finishReason: 'stop' },
      ],
    ]);
    // 双慢链闸门：仅 A/B 挂闸（正文含「慢链」）——新周期链 C 不挂闸，停止后的
    // 新周期可以完整走完「派出 → 回执 → 叫起验收 → 闭合」。队长回合被
    // wait_chains 挂住（在忙），A/B 的子回合在闸门上；stopAll 急停时队长流与
    // 两条子流同批 abort（chatStream race 的 abort 腿——wait_chains 的等待批
    // 与子回合随 abort 中断收敛）
    gatePromise = new Promise<void>(() => {});
    gateMatch = (content) => content.includes('慢链');

    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '并行两个慢链模块',
      streamSessionId: 'ss-pm-stop1',
    });
    await settleUntil(
      () =>
        dispatchContents().length >= 2 &&
        dispatchContents().every((c) => dispatchRegistry.get(c.task_id as string)?.status === 'in_flight'),
      '2 条慢链均派出并 in_flight',
    );
    const chainA = dispatchContents()[0]!.task_id as string;
    const chainB = dispatchContents()[1]!.task_id as string;
    // 队长回合挂住（wait_chains 在册——队长在忙的可观测证据）
    await settleUntil(() => dispatchWaitMod.__pendingWaitCountForTest() >= 2, '队长 wait_chains 挂住回合');
    expect(anchorPayloadOf(1)).toMatchObject({ cycleNo: 1, status: 'open' });
    expect(anchorPayloadOf(1)!.taskIds).toEqual([chainA, chainB]);

    // ④ 前置夹具：队长提问形态的 pending 人工请求（taskId=null）+ 会话外对照
    //    （scope 证据——stopAll 只关本会话请求，看板验收卡不在急停 scope）
    const leaderQuestion = insertHumanRequest({
      sessionId: sessId,
      taskId: null,
      kind: 'question',
      title: '队长提问',
      prompt: '停止前挂起的提问',
    });
    const otherSession = insertSession({ workspaceId: 'ws', title: '会话外验收卡' });
    const outOfScope = insertHumanRequest({
      sessionId: otherSession.id,
      taskId: null,
      kind: 'acceptance',
      title: '看板验收卡',
      prompt: '与本次停止无关',
    });

    // ── 急停（真链路；返回形状 = 命中流 runner 数 / 取消链数——队长回合在忙，
    //    队长流与两条子流同批中止，共 3 条）──
    const out = svc.stopAll(sessId);
    expect(out).toEqual({ stoppedStreams: 3, cancelledChains: 2 });

    // 队长流 aborted：恰一条顶层队长消息行（P2 §8——stopAll ③ 步直接 abort
    // 队长 ephemeral 流，无收尾轮；AL-R33 末句：用户停止中止在跑回合不受
    // 「闭合不销毁」影响）
    await settleUntil(
      () => topLevelLeaderRows(sessId).length === 1 && topLevelLeaderRows(sessId)[0]!.status === 'aborted',
      '队长流 aborted（恰一条顶层队长消息行）',
    );
    // abort IPC 命中队长 ephemeral 流（③ 步 abortTasksBySession 按 executionSessionId）
    expect(
      rigs.pmRigs[0]!.sent.some((m) => m.type === 'abort' && m.streamSessionId === 'ss-pm-stop1'),
    ).toBe(true);
    // 两条子流同样 aborted（② 广播 + ③ 会话广播双路命中；行经真实 handleStreamChunk 落库）
    await settleUntil(
      () =>
        dispatchContents().every((c) => {
          const row = listMessagesBySession(sessId).find(
            (m) => m.streamSessionId === c.sub_stream_session_id,
          );
          return row?.status === 'aborted';
        }),
      '两条子流 aborted',
    );

    // 链全部 cancelled（registry + 账本投影——任务行不显式取消，经 ledger 投影落 cancelled）
    expect(dispatchRegistry.get(chainA)?.status).toBe('cancelled');
    expect(dispatchRegistry.get(chainB)?.status).toBe('cancelled');
    expect(getTask(chainA)!.status).toBe('cancelled');
    expect(getTask(chainB)!.status).toBe('cancelled');

    // 锚点 closed + 汇总卡 user_ended（⑤ 步 endCycle('user')——Task 2 停止语义：
    // 未收口链一律 interrupted + 零问题包登记）
    expect(anchorPayloadOf(1)).toMatchObject({ cycleNo: 1, status: 'closed', taskIds: [chainA, chainB] });
    const summary = summaryPayload(sessId);
    expect(summary).toMatchObject({ cycleNo: 1, variant: 'user_ended' });
    const byTask = new Map(summary!.verdicts.map((v) => [v.taskId, v.outcome] as const));
    expect(byTask.get(chainA)).toBe('interrupted');
    expect(byTask.get(chainB)).toBe('interrupted');
    expect(summary!.conclusion).toContain('由用户停止');
    expect(summary!.conclusion).toContain('2 已中断');
    expect(summary!.questionBundleRef).toBeUndefined();

    // D14：停止的链零回执行、投递队列清空（不投递不补行）
    expect(receiptRows(sessId)).toHaveLength(0);
    expect(svc.__receiptDeliveryForTest().heldItems(sessId)).toHaveLength(0);

    // ④ 人工请求全 cancelled（会话内）——会话外看板验收卡不在 scope（对照）
    expect(getHumanRequest(leaderQuestion.id)?.status).toBe('cancelled');
    expect(getHumanRequest(outOfScope.id)?.status).toBe('pending');

    // 零 systemKickoff 唤醒 + 零聚合 steer（含注入面——停止不注入任何标记；
    // spy 抛错防空洞绿：计数必须来自真实 routeUserChat 测量）
    expect(routeUserChatKickoffCount()).toBe(0);
    expect(
      [...rigs.pmRigs, ...rigs.subRigs].flatMap((r) => r.sent).some((m) => m?.type === 'steer'),
    ).toBe(false);

    // 队长流被中止（非正常收尾）→ ephemeral 回收判定锚点已 closed → 无等待工作
    // → release → kill（停止后销毁——在跑回合的急停回收，非 AL-R33 的闭合销毁）
    await settleUntil(() => killCalls(rigs.pmRigs[0]!.child) > 0, '停止后队长销毁（在跑回合急停回收）');

    // ── 停止后用户发新消息 → 新周期（合法新周期非唤醒）：新锚点 #2 + 队长新回合 ──
    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '换一个模块继续',
      streamSessionId: 'ss-pm-stop2',
    });
    await settleUntil(() => dispatchContents().length >= 3, '新周期链派出');
    const chainC = dispatchContents()[2]!.task_id as string;
    // 新锚点（新周期 #2——由新派发生成，非旧周期续用）
    expect(anchorPayloadOf(2)).toMatchObject({ cycleNo: 2, taskIds: [chainC] });
    // 旧周期不被新消息翻动：锚点 #1 仍 closed、旧链仍 cancelled
    expect(anchorPayloadOf(1)).toMatchObject({ cycleNo: 1, status: 'closed' });
    expect(dispatchRegistry.get(chainA)?.status).toBe('cancelled');
    // 新回合 + 回执叫起的验收回合 → 两条新顶层队长行（各自一个流族首行）
    await settleUntil(() => topLevelLeaderRows(sessId).length >= 2, '新回合与叫起回合落行');
    expect(topLevelLeaderRows(sessId)[0]!.streamSessionId).toBe('ss-pm-stop1');
    expect(topLevelLeaderRows(sessId)[1]!.streamSessionId).toBe('ss-pm-stop2');
    // 新周期 C 回执叫起 → wake 验收 → natural 闭合
    await settleUntil(() => anchorPayloadOf(2)?.status === 'closed', '新周期 natural 闭合');
    expect(getTask(chainC)!.status).toBe('completed');
    // 新回合来自用户消息——合法新周期非唤醒（全程零 systemKickoff 成立）
    expect(routeUserChatKickoffCount()).toBe(0);
  });
});
