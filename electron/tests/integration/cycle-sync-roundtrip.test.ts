// electron/tests/integration/cycle-sync-roundtrip.test.ts
//
// 对话周期模型 C1 Task 6：周期同步端到端回归锁（spec 2026-11-22 §4/§5 + §11 锁 1/4/5/6）。
// 五场景在真实全链（RouterService + internal-event-bridge + AgentRunner/WarmPool +
// runTaskChatLoop + dispatchRegistry + lifecycle 账本 + 真实 SQLite）上走完周期闭环：
//
//   ① 周期同步（§11 锁 1）——用户消息开周期 → 队长一回合内并行派 3 链 → 同步挂起
//      （周期内 messages 系统行只有 cycle_anchor 一条——无待验收/回执刷屏、
//      队长零独立唤醒 task-config）→ 全 settle → 聚合轮一次拿到 3 份回执
//   ② 中途修正（§5.3 决议④修正版）——挂起中用户输入 → 8s 合批 → steer 注入 →
//      已 settle 链不受扰、挂起链以 injected 回填 → 队长决策轮（上下文含注入）
//      → 重派修正链（锚点追加）→ 周期继续 → 最终聚合——全程同一回合
//   ③ 停止（§5.4 → P2 §8 语义改写，2026-11-25 Task 2）——endCycle('user') →
//      在途链收口（registry/账本 cancelled + 子流 abort 广播）+ **零 steer**
//     （user = 停止：不注入 cycle_ended——队长挂起等待由 abort 级联回执收敛，
//      收尾轮上下文无周期结束注入行 / 工具结果非 cycle_ended 标记）+ 汇总卡
//      user_ended / 未收口链一律 interrupted + 锚点 closed + 子进程周期语境清。
//      旧「用户结束周期 → 部分结果语境聚合」全链已随 P2 退役（真实停止入口
//      stopAll 的 abort 层直接中断队长流——⑤ 锁全链）
//   ④ 恢复（§5.2 / Review Focus ③）——挂起期 kill 队长 → 锚点行在库（周期不丢）
//      → 重启对账 reconcileDispatchTasksAtBoot（P1 机器）收口未完链 + 已完链
//      回执在库 → 用户消息唤醒经注入回落派发（车道已随进程消亡——steer 不可达）
//   ⑤ 停止全链（P2 §8.2，2026-11-25 Task 7）——stopAll 六步急停真链路收口：
//      2 链并行挂起 → stopAll → 队长流 aborted（恰一条顶层队长消息行——与 ③ 裸
//      endCycle 的关键区别：③ abort 级联回执驱动收尾轮，⑤ 直接 abort 队长流、
//      无收尾轮零新行）+ 链全 cancelled + 锚点 closed + user_ended 汇总卡（未收口
//      链 interrupted）+ 零 systemKickoff / 零 steer + 人工请求全 cancelled →
//      停止后用户发新消息开新周期（新锚点 #2 + 队长新回合——合法新周期非唤醒）
//
// 夹具保真度（momo-test-rules）：真实 RouterService / 桥 / runner / runTaskChatLoop
// 全链——PM 与子 agent 的「子进程」是收 task-config 即在本进程跑真实回合的壳
// （adjudication-roundtrip 同款）；mock 只落在 LLM provider、子进程壳与
// process.send 桩。周期簿记断言直查 messages 表（spec §10 数据契约），不经
// cycle-state 转发。P2 待验收直投（deliverAcceptanceToPm 的 systemKickoff 立即
// 唤醒）不装配 acceptance sink——那是 C4 退役清单项（spec §9），与本锁的周期
// 机器正交；C1 各套件（cycle-lifecycle / cycle-inject / cycle-dispatch-barrier）
// 同口径。
//
// P1 Task 13（单回合响应）：process.send 桩的上行 chunk 另接真实
// handleStreamChunk 落库链（生产 spawn 的 onChunk 同款接线）——队长回合的
// 顶层 agent 消息行（spec §2「一个回合 = 一条顶层消息行」）因此在库可查，
// 场景①补三条 P1 断言：零 systemKickoff 唤醒 / 队长恰一条顶层消息行 /
// 周期内零【待验收】行。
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
import { RouterService } from '../../src/main/agent/router-service';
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
import { TASK_REPLY_EVENT_TYPE } from '../../src/main/agent/dispatch';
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
import { handleStreamChunk, __resetEventBufferForTest } from '../../src/main/agent/stream-relay';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';
import { getTask } from '../../src/main/storage/tasks/repo';
import {
  insertHumanRequest,
  getHumanRequest,
} from '../../src/main/storage/tasks/human-requests-repo';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { emitChildIpcMessage } from '../agent/child-ipc-sim';

const { runTaskChatLoop } = runtimeEntryMod;

// === 常量（与生产对齐；具名导入 C1 新导出会破坏基线运行，故常量化） ===

/** 周期用户注入合批窗口（router-service INJECT_DEBOUNCE_MS，spec §5.3 决议④） */
const INJECT_DEBOUNCE_MS = 8_000;

/**
 * completed 派发的工具结果文本：回执正文 + 设计 2026-11-24 §6.2 的系统附注。
 * 附注原文由 dispatch-result-shape.test.ts 锁定；这里只要求「正文逐字，其后恰为
 * 统一附注」——真实回执而非 injected / cycle_ended 标记的判别不受影响。
 * 附注内插真实链 ID——故须传入该链的 taskId。
 */
const completedToolResult = (taskId: string, body: string): string =>
  body + dispatchWaitMod.replyToToolResult({ taskId, status: 'completed', body: '', toolCallsUsed: 0 });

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

/** 会话内 body 以指定前缀直投落库的消息行（P1 Task 13 断言源；【待验收】/
 *  【需裁决】类系统行的判别口径 = isLaneMilestoneRow 的 body 前缀面——
 *  deliverAcceptanceToPm 通道退役后周期内应为零） */
function insertMessageRowsWithTaskPrefix(sessionId: string, prefix: string): MessageRow[] {
  return listMessagesBySession(sessionId).filter((m) => m.body.startsWith(prefix));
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

/** 装配 LLM mock：PM 按脚本逐轮；子 agent 按任务正文回执（可被闸门挂起/中止） */
function installLlm(pmRounds: StreamDelta[][]): void {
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
          const deltas = pmRounds[pmRound] ?? [
            { type: 'text', content: '（脚本耗尽兜底）' } as StreamDelta,
            { type: 'done', finishReason: 'stop' } as StreamDelta,
          ];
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
    dispatchWaitMod.__resetBgStateForTest();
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
    dispatchWaitMod.__resetBgStateForTest();
    dispatchWaitMod.__resetCycleStateForTest?.();
    // 销毁 stream-relay 落库链单例（含 flush 定时器）——防真实定时器在
    // closeDb 之后触发批量落库报错
    __resetEventBufferForTest();
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('① 周期同步：3 链并行单回合挂起 → 系统行只 anchor → 全 settle 一次聚合', async () => {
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
      [
        { type: 'text', content: '三链聚合完成：UI/FE/BE 全部交付' },
        { type: 'done', finishReason: 'stop' },
      ],
    ]);
    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '并行实现三个模块',
      streamSessionId: 'ss-pm-cyc1',
    });

    // 3 链派出 + 全部 settle + 队长聚合轮收尾（全链微任务随推进冲刷）
    await settleUntil(() => dispatchContents().length >= 3, '3 条 dispatch 事件发出');
    const chainIds = dispatchContents().map((c) => c.task_id as string);
    await settleUntil(
      () => chainIds.every((id) => dispatchRegistry.get(id)?.status === 'done'),
      '3 链全部 settle',
    );
    await settleUntil(() => pmChatCalls.length >= 2, '队长进入聚合轮');
    await settleUntil(
      () =>
        childUpstream.some(
          (c) => c.type === 'end' && c.streamSessionId === 'ss-pm-cyc1' && c.finishReason === 'stop',
        ),
      '队长回合 end(stop)',
    );

    // 周期内系统行 = 锚点 1 + 汇总卡 1（C2 Task 4 闭合即产卡——guard 变体；
    // 无待验收/回执刷屏行——§11 锁 1）
    const sys = systemRows();
    expect(sys).toHaveLength(2);
    expect(sys.filter((r) => r.eventType === 'cycle_anchor')).toHaveLength(1);
    const summaryRow = sys.find((r) => r.eventType === 'cycle_summary');
    expect(summaryRow).toBeDefined();
    expect(JSON.parse(summaryRow!.body)).toMatchObject({ cycleNo: 1, variant: 'guard' });
    expect(summaryRow!.taskId).toBeNull();
    // C2 Task 3 回合结束守卫：队长脚本未表态（终文循环）→ 3 次拦截 → 升级闭合
    //（未决链登记问题包 escalated + endCycle('guard')）——锚点 closed、任务行
    // 保持 submitted（升级登记在守卫问题包表面，汇总卡渲染归 Task 4）
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'closed' });
    expect([...(anchorPayload()!.taskIds ?? [])].sort()).toEqual([...chainIds].sort());
    const guardMod = await import('../../src/main/agent/cycle-guard');
    for (const id of chainIds) {
      expect(guardMod.isChainEscalated(id)).toBe(true);
    }

    // 队长零独立唤醒：PM 侧 task-config 恰 1 条（首回合）；三子各恰 1 条（链回合）
    const pmTaskConfigs = rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent));
    expect(pmTaskConfigs).toHaveLength(1);
    for (const rig of rigs.subRigs) {
      if (sentTaskConfigs(rig.sent).length > 0) expect(sentTaskConfigs(rig.sent)).toHaveLength(1);
    }

    // 聚合轮一次拿到 3 份回执（allSettled 按序回填——toolCallId 对应）
    const aggRound = pmChatCalls[1]!;
    const toolMsgs = aggRound.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(['c-ui', 'c-fe', 'c-be']);
    expect(toolMsgs.map((m) => m.content).sort()).toEqual(
      ['回执:实现UI模块', '回执:实现FE模块', '回执:实现BE模块']
        .map((body, i) => completedToolResult(chainIds[i]!, body))
        .sort(),
    );

    // 链账本：两段式第一段（submitted——验收归队长，C2 收尾层承接）
    for (const id of chainIds) expect(getTask(id)!.status).toBe('submitted');

    // P1 单回合响应三断言（Task 13，spec 2026-11-24 §12.1 锁 1 后半）：
    // ① 全程零 systemKickoff 唤醒——链事件到 routeUserChat 无路径（Task 5 通道
    //    退役；若复活，deliver* 会经 this.routeUserChat 被上方 spy 计入）
    expect(routeUserChatKickoffCount()).toBe(0);
    // ② 用户没有补充消息——队长恰一条顶层消息行（一个周期 = 队长一个回合 =
    //    一条顶层 agent 气泡行；唤醒复活的第二个回合会把计数翻成 2）
    expect(topLevelLeaderRows(sessId)).toHaveLength(1);
    // ③ 周期内不产生【待验收】行——deliverAcceptanceToPm 通道退役（Task 5），
    //    验收状态经任务行 / 泳道 waiting_leader 呈现
    expect(insertMessageRowsWithTaskPrefix(sessId, '【待验收】')).toHaveLength(0);

    // 守卫升级闭合后周期已终 → 队长按约销毁（§5.2 ② 语义——与 ③ endCycle
    // 后销毁同款；C1 时锚点 open 常驻的证据已随守卫主路径迁移）
    await settleUntil(() => killCalls(rigs.pmRigs[0]!.child) > 0, '升级闭合后队长销毁');
  });

  it('② 中途修正：挂起中注入 → injected 回填 → 决策轮重派 → 周期继续一次聚合', async () => {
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
      [
        {
          type: 'tool_use',
          toolCall: { id: 'c-d', name: 'dispatch:fe', arguments: { task: 'FE模块修正重派' } },
        },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: '修正已落实，最终聚合完成' },
        { type: 'done', finishReason: 'stop' },
      ],
    ]);
    // 慢链闸门：B 链（初版）挂起；重派链 D（修正版）立即完成
    let releaseGate!: () => void;
    gatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    gateMatch = (content) => content.includes('初版');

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
    // 快链 A settle；慢链 B 挂起（闸门）→ 队长保持挂起（未进下一轮）
    await settleUntil(() => dispatchRegistry.get(chainA)?.status === 'done', '快链 A settle');
    expect(dispatchRegistry.get(chainB)?.status).toBe('in_flight');
    expect(pmChatCalls).toHaveLength(1);

    // 挂起中用户方向性输入 → 8s 合批窗口内并入 → 单次注入
    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '方向修正：FE 改用方案B',
      streamSessionId: 'ss-user-inject',
    });
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS - 1);
    expect(pmChatCalls).toHaveLength(1); // 窗口内不打扰
    await vi.advanceTimersByTimeAsync(1);

    // 注入 → B 挂起等待批 injected 回填 → 队长决策轮（上下文含注入）
    await settleUntil(() => pmChatCalls.length >= 2, '队长进入决策轮');
    const decisionRound = pmChatCalls[1]!;
    expect(
      decisionRound.some(
        (m) => m.role === 'user' && m.content.includes('[用户中途补充]') && m.content.includes('方向修正'),
      ),
    ).toBe(true);
    const toolMsgs = decisionRound.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(['c-a', 'c-b']);
    expect(toolMsgs[0]!.content).toBe(completedToolResult(chainA, '回执:实现UI模块')); // 已 settle 链拿真实回执
    const injected = JSON.parse(toolMsgs[1]!.content) as {
      status: string;
      pendingChains: Array<{ taskId: string; status: string }>;
      note: string;
    };
    expect(injected.status).toBe('injected');
    expect(injected.pendingChains).toEqual([{ taskId: chainB, status: 'waiting' }]);
    expect(injected.note).toContain('用户输入已注入');

    // 决策轮重派修正链 → 锚点追加 → 周期继续 → D settle → 最终聚合
    await settleUntil(() => dispatchContents().length >= 3, '重派链 D 发出');
    const chainD = dispatchContents()[2]!.task_id as string;
    expect(anchorPayload()?.taskIds).toEqual([chainA, chainB, chainD]);
    await settleUntil(() => pmChatCalls.length >= 3, '队长进入最终聚合轮');
    await settleUntil(
      () =>
        childUpstream.some(
          (c) => c.type === 'end' && c.streamSessionId === 'ss-pm-cyc2' && c.finishReason === 'stop',
        ),
      '队长回合 end(stop)',
    );

    // 全程同一回合：PM 侧 task-config 仍恰 1 条；最终聚合末位 tool 结果 = D 回执
    //（messages 随轮累积——末位即本轮新回执）；注入行幂等在场（spec §5.3
    //「聚合轮同样读取全部用户输入，防注入轮遗漏」）
    const pmTaskConfigs = rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent));
    expect(pmTaskConfigs).toHaveLength(1);
    const finalRound = pmChatCalls[2]!;
    const finalTools = finalRound.filter((m) => m.role === 'tool');
    expect(finalTools.at(-1)!.content).toBe(completedToolResult(chainD, '回执:FE模块修正重派'));
    expect(
      finalRound.some((m) => m.role === 'user' && m.content.includes('[用户中途补充]')),
    ).toBe(true);

    // 慢链 B 放行后迟到回执：C2 Task 3 守卫升级闭合已把 B abort 收口
    //（endCycle('guard') 族三件套——cancelled 恒不投递，迟到回执幂等忽略）
    releaseGate();
    await settleUntil(
      () => dispatchRegistry.get(chainB)?.status === 'cancelled',
      'B 被升级闭合收口',
    );

    // 周期簿记 = 锚点 1 + 汇总卡 1（C2 Task 4——guard 变体升级闭合）；守卫升级闭合后锚点 closed
    expect(systemRows()).toHaveLength(2);
    expect(JSON.parse(systemRows().find((r) => r.eventType === 'cycle_summary')!.body)).toMatchObject({
      cycleNo: 1,
      variant: 'guard',
    });
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'closed' });
  });

  it('③ 停止（P2 语义改写）：endCycle(user) → 在途链收口 + 零 steer + interrupted 汇总卡 + 锚点 closed + 语境清', async () => {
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
      // 收尾轮（abort 级联回执驱动，非 steer）：拿到 cancelled 系统回执后如实收尾
      [
        { type: 'text', content: 'FE 链已被用户停止，按不重派指示收尾' },
        { type: 'done', finishReason: 'stop' },
      ],
    ]);
    let releaseSlow!: () => void;
    gatePromise = new Promise<void>((resolve) => {
      releaseSlow = releaseSlow ?? resolve;
    });
    gateMatch = (content) => content.includes('慢链');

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
    await settleUntil(() => dispatchRegistry.get(chainA)?.status === 'done', '快链 A settle');
    expect(dispatchRegistry.get(chainB)?.status).toBe('in_flight');

    // 用户停止周期（P2 §8）：族三件套收口在途链 + 零 steer（队长不进部分聚合轮）
    const out = svc!.endCycle(sessId, 'user');
    expect(out).toEqual({ status: 'closed', cycleNo: 1, abortedChains: [chainB] });
    expect(dispatchRegistry.get(chainB)?.status).toBe('cancelled');
    expect(getTask(chainB)!.status).toBe('cancelled');
    expect(getTask(chainA)!.status).toBe('submitted'); // 已完链不被误伤

    // P2 停止语义核心锁：零 steer——不向队长注入 cycle_ended 聚合标记（传输面
    // 断言：runner.steer 落 child.send type='steer'，rigs.sent 即观测面）。队长
    // 的挂起等待此后由链 abort 级联的回执机器收敛（不注入、不合成标记）
    expect(rigs.pmRigs.flatMap((r) => r.sent).some((m) => m?.type === 'steer')).toBe(false);

    // 队长收尾轮由 abort 级联回执驱动（非 steer）：慢链被 abort → 中断回执经
    // toPmReceipt 改写为 cancelled 系统回执（「已被用户停止，不要重新派发」）
    // → 队长等待批回填进收尾轮——上下文无周期结束注入行、工具结果非 cycle_ended
    await settleUntil(() => pmChatCalls.length >= 2, '队长收尾轮（abort 级联回执驱动）');
    const finalRound = pmChatCalls[1]!;
    expect(
      finalRound.some((m) => m.role === 'user' && m.content.includes('[用户中途补充]')),
    ).toBe(false);
    const toolMsgs = finalRound.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(['c-a', 'c-b']);
    // 快链照常拿真实回执；慢链拿改写后的 cancelled 系统回执（明确不重派指示，
    // 旧语义在此是 {status:'cycle_ended',reason:'user'} 聚合标记）
    expect(toolMsgs[0]!.content).toBe(completedToolResult(chainA, '回执:实现UI模块'));
    expect(toolMsgs[1]!.content).toContain('已被用户停止');
    expect(toolMsgs[1]!.content).toContain('不要重新派发');
    expect(toolMsgs[1]!.content).not.toContain('cycle_ended');

    // 汇总卡：user_ended 变体 + 未收口链（submitted 快链 / cancelled 慢链）一律
    // interrupted + conclusion「由用户停止」+ 零升级登记（问题包零新增——无
    // questionBundleRef）
    const summaryRow = systemRows().find((r) => r.eventType === 'cycle_summary');
    expect(summaryRow).toBeDefined();
    const summary = JSON.parse(summaryRow!.body) as {
      variant: string;
      verdicts: Array<{ taskId: string; outcome: string; note: string }>;
      conclusion: string;
      questionBundleRef?: number;
    };
    expect(summary.variant).toBe('user_ended');
    const byTask = new Map(summary.verdicts.map((v) => [v.taskId, v.outcome] as const));
    expect(byTask.get(chainA)).toBe('interrupted'); // submitted 未验收 = 未收口
    expect(byTask.get(chainB)).toBe('interrupted'); // abort 收口 cancelled = 未收口
    expect(summary.conclusion).toContain('由用户停止');
    expect(summary.conclusion).toContain('2 已中断');
    expect(summary.questionBundleRef).toBeUndefined();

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

    // 锚点 closed + 子进程周期语境清（下一次同会话 dispatch 恢复 stage 超时——T2 门禁）
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'closed' });
    if (typeof dispatchWaitMod.sessionCycleCtx === 'function') {
      expect(dispatchWaitMod.sessionCycleCtx(sessId)).toBeUndefined();
    }

    // 周期闭合后队长按约销毁（§5.2 ② 语义——与 ② guard 变体 :715 同款机器）：
    // 收尾轮 end chunk → ephemeral 收尾分支（agent-runner.ts:456-466——PM 回合是
    // taskId=null 的 ephemeral chat，end 即回收；task-end → finalizeActiveTask 是
    // 任务驱动流的收尾段，此处不经过）→ hasWaitingDispatchWork（无 waiting_human
    // 派发任务 + 锚点已 closed → false）→ warmPool.release → kill。
    // 评审 I-1 恢复：新测试既已锁「收尾轮会发生」，紧随其后的销毁同样是当前态
    // 行为，一删一留不自洽——user 停止分支的队长生命周期就此续锁
    await settleUntil(() => killCalls(rigs.pmRigs[0]!.child) > 0, '周期闭合后队长销毁');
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

  it('⑤ 停止全链（P2 §8.2）：stopAll 六步急停 → 队长流 aborted 无收尾轮 → 新消息开新周期', async () => {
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
      // 停止后新回合（新周期 #2）：派一条快链（不挂闸门，立即完成）
      [
        {
          type: 'tool_use',
          toolCall: { id: 'k-c', name: 'dispatch:be', arguments: { task: '停止后的新链' } },
        },
        { type: 'done', finishReason: 'tool_use' },
      ],
      // 新周期聚合终文（其后守卫拦截的续跑轮走「脚本耗尽兜底」——与 ① 同机器）
      [
        { type: 'text', content: '新周期聚合完成' },
        { type: 'done', finishReason: 'stop' },
      ],
    ]);
    // 双慢链闸门：两链都挂起 → 队长单回合挂起等待（周期 #1 open）。
    // gatePromise 恒不 resolve——子回合的唯一出口是 stopAll 的 abort 级联
    //（chatStream race 的 abort 腿），正是「挂起中被急停」的场景形态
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
    expect(anchorPayloadOf(1)).toMatchObject({ cycleNo: 1, status: 'open' });
    expect(anchorPayloadOf(1)!.taskIds).toEqual([chainA, chainB]);
    expect(pmChatCalls).toHaveLength(1); // 队长单回合挂起（未进第二回合）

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

    // ── 急停（六步真链路；返回形状 = 命中流 runner 数 / 取消链数）──
    const out = svc.stopAll(sessId);
    expect(out).toEqual({ stoppedStreams: 3, cancelledChains: 2 });

    // 队长流 aborted：恰一条顶层队长消息行（停止不新增队长行——与 ③ 裸 endCycle
    // 的关键区别：③ 由 abort 级联回执驱动收尾轮，⑤ 的 stopAll ③ 步直接 abort
    // 队长 ephemeral 流、无收尾轮）；PM 不进第二回合
    await settleUntil(
      () => topLevelLeaderRows(sessId).length === 1 && topLevelLeaderRows(sessId)[0]!.status === 'aborted',
      '队长流 aborted（恰一条顶层队长消息行）',
    );
    expect(pmChatCalls).toHaveLength(1);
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
    const summaryRow = systemRows().find((r) => r.eventType === 'cycle_summary');
    expect(summaryRow).toBeDefined();
    const summary = JSON.parse(summaryRow!.body) as {
      variant: string;
      verdicts: Array<{ taskId: string; outcome: string; note: string }>;
      conclusion: string;
      questionBundleRef?: number;
    };
    expect(summary.variant).toBe('user_ended');
    const byTask = new Map(summary.verdicts.map((v) => [v.taskId, v.outcome] as const));
    expect(byTask.get(chainA)).toBe('interrupted');
    expect(byTask.get(chainB)).toBe('interrupted');
    expect(summary.conclusion).toContain('由用户停止');
    expect(summary.conclusion).toContain('2 已中断');
    expect(summary.questionBundleRef).toBeUndefined();

    // ④ 人工请求全 cancelled（会话内）——会话外看板验收卡不在 scope（对照）
    expect(getHumanRequest(leaderQuestion.id)?.status).toBe('cancelled');
    expect(getHumanRequest(outOfScope.id)?.status).toBe('pending');

    // 零 systemKickoff 唤醒 + 零聚合 steer（含注入面——停止不注入任何标记；
    // spy 抛错防空洞绿：计数必须来自真实 routeUserChat 测量）
    expect(routeUserChatKickoffCount()).toBe(0);
    expect(
      [...rigs.pmRigs, ...rigs.subRigs].flatMap((r) => r.sent).some((m) => m?.type === 'steer'),
    ).toBe(false);

    // 无收尾轮 → 队长按约销毁（aborted ephemeral end → 直接回收；① ③ 的
    // 「闭合后销毁」同语义，此处不经收尾轮）
    await settleUntil(() => killCalls(rigs.pmRigs[0]!.child) > 0, '停止后队长销毁（无收尾轮直接回收）');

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
    // 队长开新回合：第二条顶层队长消息行（新流 id；守卫收口后终态 done——
    // 一个周期 = 一条顶层消息行，两条行 = 两个回合各一条）
    await settleUntil(
      () => topLevelLeaderRows(sessId).length === 2 && topLevelLeaderRows(sessId)[1]!.status === 'done',
      '新回合完整跑通（第二条顶层队长行 done）',
    );
    expect(topLevelLeaderRows(sessId).map((r) => r.streamSessionId)).toEqual(['ss-pm-stop1', 'ss-pm-stop2']);
    expect(anchorPayloadOf(2)?.status).toBe('closed'); // 新周期经守卫升级闭合（① 同机器）
    // 新回合来自用户消息——合法新周期非唤醒（全程零 systemKickoff 成立）
    expect(routeUserChatKickoffCount()).toBe(0);
  });
});
