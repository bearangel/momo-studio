// electron/tests/integration/cycle-closing-roundtrip.test.ts
//
// 周期收尾端到端回归锁（2026-11-26 自主主 agent 改写：回合结束守卫退役——
// 闭合改挂主 agent 空闲边沿，spec 2026-11-26 §6.6；断言换载到投递队列模型）。
// 四场景在真实全链（RouterService + internal-event-bridge + AgentRunner/WarmPool +
// runTaskChatLoop + dispatchRegistry + 回执投递队列 + lifecycle 两段式验收 + 真实
// SQLite）上走完「闭合」：
//
//   ① 主链自然闭合（§6.6 b 步）——3 链派出 → 队长收工（不被拦截）→ 攒齐叫起 →
//      wake 回合 accept_task ×3 → 终文 → 空闲边沿 natural 闭合 → normal 汇总卡
//      （verdicts 三 accepted）+ 锚点 closed + 子进程周期语境清 + 零独立唤醒
//      （叫起恰一次）+ 回执行即时落行（D11）；守卫退役锁：全程零 cycle-guard
//      线协议消息、零【回合结束守卫】注入轮
//   ② wait_chains 组合（D7 + AL-R15 注入解除等待）——wait_chains 挂住回合等
//      两链 → A 回执注入解除本流全部在册等待（injected）→ 决策轮恢复等待：
//      已出结果的链（缓存）立即返回、在途链重新注册 → B 回执注入解除 →
//      accept×2 → natural 闭合——全程同一回合
//   ④ 恢复聚合闭合（§5.2）——挂起期 kill 队长 → 重启对账（P1 机器收口在途链）
//      → 用户消息唤醒回落派发 → 队长重派新链（锚点追加 + 周期语境经
//      cycle-context 重建）→ 回执攒齐叫起 → wake 回合 accept（跨重启已完链 +
//      新链）→ natural 闭合 + 汇总卡（中断链如实标 escalated）
//   ⑤ 队长代问全链（P1 Task 9 保留面 + AL-R34/AL-R35）——链呈报裁决
//      （needs_input 例外叫起）→ wake 回合 request_human(relatedTaskId) 绑链
//      代问用户（周期 open → 卡带 cycleRef 锚点引用；任务行 waiting_human）→
//      收工 → 空闲边沿：该链已表态（登记 source='leader'）→ natural 闭合
//      **不中止代问链**（AL-R35：链继续等用户，卡保持 pending）→ 用户答复
//      （disposition=answered）→ 答复注入开新回合 → dispatch_followup 下达
//      （新锚点 #2）→ 子 agent 交付 → 回执叫起 → 验收 → 周期 #2 闭合
//      （verdict accepted）
//
// 原 ③「升级闭合：3 次拦截 → guard 变体卡」随回合结束守卫整体退役（设计 §6.6：
// 守卫查询路由、拦截计数、升级闭合随之退役）；其仍有效的碎片——问题包 cycleRef
// 登记面由 ⑤ 锁定、escalated verdict 渲染由 ①（D15 兜底）/ ④（close 兜底）锁定、
// 硬超时收口登记由单测 cycle-idle-edge「硬超时收尾」组锁定。
//
// 夹具保真度（momo-test-rules）：与 cycle-sync-roundtrip.test.ts 同款——真实
// RouterService / 桥 / runner / runTaskChatLoop 全链，「子进程」是收 task-config
// 即在本进程跑真实回合的壳；mock 只落在 LLM provider（脚本轮 + 函数轮——叫起
// 触发语/派发确认解析出的真实 taskId 驱动 accept_task / wait_chains，跨模块 ID
// 契约与生产队长同源）、子进程壳与 process.send 桩。周期簿记断言直查 messages 表。
// 空闲边沿按生产接线（onIdle = notifyRunnerIdle + setRunnerIdleHandler）。
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

// mock electron：lane-status / stream-relay 的 BrowserWindow 推送在测试环境
// 静默降级（cycle-sync-roundtrip 同款）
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

// router-bootstrap 单例打桩：生产 deliverHumanAnswer 的投递落点是
// getRouterService()（router-bootstrap 模块单例）——测试没有走 bootstrap 装配，
// 用 vi.hoisted 容器把单例指到测试组装的 RouterService（⑤ 答复续作依赖它）。
// importOriginal 展开真实模块、只覆盖 getRouterService 一项——整模块替换会把
// ensureRouterService / destroyRouterService 等其余导出一起打掉，用例面与
// 生产模块形状脱钩
const routerHolder = vi.hoisted(() => ({ svc: null as null | { routeUserChat: (input: unknown) => Promise<void> } }));
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/router-bootstrap')>();
  return { ...actual, getRouterService: () => routerHolder.svc };
});

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { createLLMProvider } from '../../src/main/agent/llm-provider';
import type { StreamDelta, LLMToolCall } from '../../src/main/agent/llm-provider';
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
  __resetCycleInjectForTest,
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
import { __clearLaneForTest, getLaneOf } from '../../src/main/agent/session-lane';
import {
  listCycleEscalations,
  __resetCycleGuardForTest,
} from '../../src/main/agent/cycle-guard';
import { __resetCycleTimersForTest } from '../../src/main/agent/cycle-lifecycle';
import { handleStreamChunk, __resetEventBufferForTest } from '../../src/main/agent/stream-relay';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';
import { reconcileDispatchTasksAtBoot } from '../../src/main/agent/dispatch-task-ledger';
import { requestHumanFromAgent } from '../../src/main/agent/tools/task-tools';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import { parseReceiptMeta } from '../../src/main/agent/receipt-meta';
import { getTask } from '../../src/main/storage/tasks/repo';
import { getHumanRequest, type HumanRequestRow } from '../../src/main/storage/tasks/human-requests-repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { emitChildIpcMessage } from '../agent/child-ipc-sim';

const { runTaskChatLoop } = runtimeEntryMod;
import { answerHuman, setHumanAnswerDelivery } from '../../src/main/task/lifecycle-runs';
import { deliverHumanAnswer } from '../../src/main/task/human-answer-inject';

// === 常量（与生产对齐） ===

/** 周期用户注入合批窗口（router-service INJECT_DEBOUNCE_MS，spec §5.3 决议④） */
const INJECT_DEBOUNCE_MS = 8_000;

// === 夹具（cycle-sync-roundtrip.test.ts 同款骨架） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-closing-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessId = '';

/** process.send 捕获的内部事件信封（生产信封原样） */
const internalEvents: InternalEventMsg[] = [];

/** 子 runtime 的非内部上行（chunk / task-end——广播给全部 runner 侧 handler） */
const childUpstream: Array<Record<string, unknown>> = [];

/** 各「子进程」壳注册的 runner 侧 message handler（上行广播目标——各自按流过滤） */
const childMessageHandlers = new Set<(msg: unknown) => void>();

// ── 在途回合收干登记（2026-11-27 事故整改 A5）──
// 目标：一条用例中途失败时不留异步到下一条——夹具数据不得经 getDb() 缓存
// 连接或残留续体跨用例污染（事故：⑤ 中途死后残留续体在 afterEach 删 env 的
// 窗口里重新 getDb()，落到回落目录并被下一条用例复用）。
/** 壳侧启动过的回合流 id（mkRoundChild 收 task-config 时登记）——afterEach
 *  广播 abort 的目标集；runChatLoop 的 abortListener 按 streamSessionId 自过滤，
 *  已收尾流广播空转，Set 语义自动去重 */
const activeLoopSsis = new Set<string>();
/** 本文件创建的全部 AgentRunner / WarmPool——afterEach 统一 destroy /
 *  destroyAll（runner.destroy 清活跃表与 safetyTimer；pool.destroyAll 回收壳
 *  child——含 ④ 的崩溃段宿主） */
const liveRunners: AgentRunner[] = [];
const livePools: WarmPool[] = [];

/** 生产 taskMessageListener（监听器工厂产出） */
let prodListener: ((msg: unknown) => Promise<void>) | null = null;

/** PM provider 的 chatStream 各轮调用（messages 断言源） */
const pmChatCalls: Array<Array<{ role: string; toolCallId?: string; content: string }>> = [];

/** 挂起闸门：命中的子回合停在 gate 上（场景②的慢链），测试显式放行 */
let gateMatch: ((firstUserContent: string) => boolean) | null = null;
let gatePromise: Promise<void> = Promise.resolve();

const stubMemoryProvider: MemoryProvider = {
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
  const sess = insertSession({ workspaceId: 'ws', title: '周期收尾全链', kind: 'chat' });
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
 *  其余下行（task-reply / cycle-context / cycle-closed / cycle-guard-response /
 *  steer / abort）经 emitChildIpcMessage 直投 process 'message' 监听者
 * （生产子进程同款到达面）。 */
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

/** 纯记录壳（不跑回合——场景④的崩溃前宿主） */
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

/** 回执行行（context_json 带 receipt 结构化标记的 system 行——D11 断言源；
 *  保留 contextJson 原文供 round/status 解析） */
function receiptRows(): Array<{ taskId: string; body: string; contextJson: string | null }> {
  return listMessagesBySession(sessId)
    .filter((m) => m.sender === 'system' && parseReceiptMeta(m.contextJson) !== null)
    .map((m) => ({ taskId: m.taskId ?? '', body: m.body, contextJson: m.contextJson }));
}

/** 周期锚点行 body 载荷（无锚点 → null） */
function anchorPayload(): { cycleNo: number; taskIds: string[]; status: string } | null {
  const row = systemRows().find((r) => r.eventType === 'cycle_anchor');
  return row ? JSON.parse(row.body) : null;
}

/** 按周期号取锚点行 body 载荷（无该周期 → null）——⑤ 第 4 组的周期 #2 断言源 */
function anchorPayloadOf(sessionId: string, cycleNo: number): {
  cycleNo: number;
  taskIds: string[];
  status: string;
} | null {
  const row = listMessagesBySession(sessionId)
    .filter((m) => m.sender === 'system' && m.eventType === 'cycle_anchor')
    .find((m) => {
      try {
        return (JSON.parse(m.body) as { cycleNo?: number }).cycleNo === cycleNo;
      } catch {
        return false;
      }
    });
  if (!row) return null;
  try {
    return JSON.parse(row.body) as { cycleNo: number; taskIds: string[]; status: string };
  } catch {
    return null;
  }
}

/** 锚点行 rowid（问题包 cycleRef / 汇总卡 questionBundleRef 的对账键） */
function anchorRowId(): number {
  const row = getDb()
    .prepare(
      `SELECT rowid AS rid FROM messages
       WHERE session_id = ? AND sender = 'system' AND event_type = 'cycle_anchor' LIMIT 1`,
    )
    .get(sessId) as { rid: number } | undefined;
  if (!row) throw new Error('锚点行不存在');
  return row.rid;
}

function sentTaskConfigs(sent: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return sent.filter((m) => m?.type === 'task-config');
}

/** 链 id → 子 agent assignment（dispatch 顺序 0→inst-sub1 / 1→inst-sub2 / 2→inst-sub3
 *  ——task_reply 的 B2 身份校验按「sender 反查 = 链目标」放行） */
function subInstOf(taskId: string, chainIds: string[]): string {
  const idx = chainIds.indexOf(taskId);
  return `inst-sub${idx + 1}`;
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

type ChatMsg = {
  role: string;
  toolCallId?: string;
  content: string;
  /** role='assistant' 时的工具调用列表（LLMToolCall 原样——链 id 从
   *  request_human 调用参数回取的消费面） */
  toolCalls?: LLMToolCall[];
};

/** 单轮脚本：静态 delta 序列，或按本轮 messages 动态产出（真实 taskId 驱动） */
type RoundScript = StreamDelta[] | ((msgs: ChatMsg[]) => StreamDelta[]);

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

/** 从叫起触发语解析「等它处理的链」taskId（§6.7 清单行 `- <taskId>：待验收/待你裁决`） */
function wakeAwaitingIds(msgs: ChatMsg[]): string[] {
  const wakeMsg = [...msgs]
    .reverse()
    .find((m) => m.role === 'user' && m.content.includes('【子 agent 结果已返回】'));
  if (!wakeMsg) return [];
  return [
    ...wakeMsg.content.matchAll(/^- (\S+)：(?:待验收|待你裁决)$/gm),
  ].map((m) => m[1]!);
}

/** 从叫起触发语解析需裁决链 taskId（§6.7 清单行 `- <taskId>（待你裁决）：<首行>`——
 *  needs_input 回执的清单行，与「等它处理的链」的冒号格式不同） */
function wakeAdjudicationIds(msgs: ChatMsg[]): string[] {
  const wakeMsg = [...msgs]
    .reverse()
    .find((m) => m.role === 'user' && m.content.includes('【子 agent 结果已返回】'));
  if (!wakeMsg) return [];
  return [...wakeMsg.content.matchAll(/^- (\S+)（待你裁决）：/gm)].map((m) => m[1]!);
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

/** 函数轮：按叫起触发语逐链 accept_task（已完成 + 待验收两类都验收——两段式
 *  第二段，验收归队长） */
function acceptFromWakeRound(): RoundScript {
  return (msgs) => {
    const ids = [...new Set([...wakeCompletedIds(msgs), ...wakeAwaitingIds(msgs)])];
    if (ids.length === 0) {
      return [
        { type: 'text', content: '（叫起触发语未见可验收链——兜底终文）' } as StreamDelta,
        { type: 'done', finishReason: 'stop' } as StreamDelta,
      ];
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

/** 函数轮：对回执注入解除的链 wait_chains 恢复等待（T1 原语——不重派） */
function waitChainsRound(): RoundScript {
  return (msgs) => {
    const ids = dispatchedAckIds(msgs);
    if (ids.length === 0) {
      return [
        { type: 'text', content: '（未见派发确认——兜底终文）' } as StreamDelta,
        { type: 'done', finishReason: 'stop' } as StreamDelta,
      ];
    }
    return [
      {
        type: 'tool_use',
        toolCall: { id: 'c-wait', name: 'wait_chains', arguments: { taskIds: ids } },
      } as StreamDelta,
      { type: 'done', finishReason: 'tool_use' } as StreamDelta,
    ];
  };
}

/** 静态终文轮（恒为数组形态——脚本耗尽兜底与 ternary 收窄的类型基线） */
function textRound(text: string): StreamDelta[] {
  return [
    { type: 'text', content: text } as StreamDelta,
    { type: 'done', finishReason: 'stop' } as StreamDelta,
  ];
}

/** 装配 LLM mock：PM 按脚本逐轮（脚本耗尽 → 终文兜底）；子 agent 按任务正文
 *  回执（可被闸门挂起/中止），或按 subRounds 剧本逐轮（真实工具调用路径——
 *  如 request_adjudication 呈报裁决） */
function installLlm(pmRounds: RoundScript[], opts?: { subRounds?: RoundScript[] }): void {
  vi.mocked(createLLMProvider).mockReset();
  pmChatCalls.length = 0;
  let pmRound = 0;
  let subRound = 0;
  vi.mocked(createLLMProvider).mockImplementation(((model: { model?: string }) => {
    const isPm = model?.model === 'pm-model';
    if (isPm) {
      return {
        chat: vi.fn(),
        chatStream: vi.fn(async function* (msgs: unknown): AsyncGenerator<StreamDelta> {
          // 快照：runChatLoop 跨轮复用并增长同一 messages 数组——按引用存会看到
          // 后续轮追加的 tool 行，断言口径失真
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
        // 子剧本模式（可选）：按脚本逐轮产出（真实工具调用路径——如
        // request_adjudication 呈报裁决）；未配置时走「回执:<正文>」单轮兜底
        if (opts?.subRounds) {
          const subEntry = opts.subRounds[subRound];
          const subDeltas =
            subEntry === undefined
              ? textRound('（子剧本耗尽兜底）')
              : typeof subEntry === 'function'
                ? subEntry((msgs as ChatMsg[]).map((m) => ({ ...m })))
                : subEntry;
          subRound += 1;
          for (const d of subDeltas) yield d;
          return;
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
  const mkRunner = (assignmentId: string, spawn: () => Promise<ChildProcess>): AgentRunner => {
    const pool = new WarmPool({ spawn });
    livePools.push(pool);
    const runner = new AgentRunner({
      agentAssignmentId: assignmentId,
      agentUserId: `agent-${assignmentId}`,
      workspaceId: 'ws',
      warmPool: pool,
      taskEndGraceMs: 60_000,
      // 空闲边沿按生产接线（runtime-registry 同款）——§6.6 闭合 / D22 提醒 /
      // D19 重投都挂在 notifyRunnerIdle → setRunnerIdleHandler 这条线上
      onIdle: notifyRunnerIdle,
    });
    liveRunners.push(runner);
    return runner;
  };
  const svc = new RouterService({
    runners: new Map<string, AgentRunner>([
      ['inst-pm', mkRunner('inst-pm', spawnPm)],
      ['inst-sub1', mkRunner('inst-sub1', mkSpawnSub('inst-sub1'))],
      ['inst-sub2', mkRunner('inst-sub2', mkSpawnSub('inst-sub2'))],
      ['inst-sub3', mkRunner('inst-sub3', mkSpawnSub('inst-sub3'))],
    ]),
  });
  // 空闲边沿接线（router-bootstrap 同款）：runner 归零边沿 → onPmIdle 按会话生效
  setRunnerIdleHandler((assignmentId, forcedExit, roundStartedAt, sessionId, finishReason) => {
    svc.onPmIdle(sessionId, assignmentId, forcedExit, roundStartedAt, finishReason);
  });
  return { svc, pmRigs, subRigs };
}

// === 全局 beforeEach / afterEach ===

describe('周期收尾端到端回归锁（周期模型 C2，spec §6/§7）', () => {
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
    dispatchWaitMod.__resetCycleStateForTest();
    __resetCycleGuardForTest();
    __resetCycleInjectForTest();
    __resetCycleTimersForTest();
    __resetEventBufferForTest();
    __setMemoryProviderForTest(stubMemoryProvider);
    vi.useFakeTimers();

    // process.send 桩：内部事件信封进真实桥（信封 sender 即生产 spawner 闭包
    // 身份的等价物——adjudication-roundtrip 同款）；其余上行广播给 runner 侧 handler
    process.env.MOMO_RUNTIME_CHILD = '1';
    process.send = ((msg: unknown, callback?: (err: Error | null) => void): boolean => {
      const m = msg as { type?: string };
      if (m?.type === INTERNAL_EVENT_MSG) {
        const env = msg as InternalEventMsg;
        internalEvents.push(env);
        handleChildMessage(msg, env.sender);
      } else {
        childUpstream.push(msg as Record<string, unknown>);
        // 提高保真度（生产同款接线）：子 agent / 队长流式 chunk 经 stream-relay
        // 落库（子 agent 流行、回执链行语义的「链首子行」都在这里产生）——
        // dispatch_followup 校验 c 与链历史重建依赖这些行真实在库
        handleStreamChunk(msg as StreamChunk);
        for (const h of [...childMessageHandlers]) h(msg);
      }
      if (callback) callback(null);
      return true;
    }) as NonNullable<typeof process.send>;

    // 生产子进程下行 IPC 消费面（runtime-entry main() 同款监听器）：
    // task-reply / cycle-context / cycle-closed / cycle-guard-response
    const factory = runtimeEntryMod.createTaskMessageListener;
    if (typeof factory !== 'function') {
      throw new Error('createTaskMessageListener 缺失——基线语义回退不适用于 C2 收尾锁');
    }
    prodListener = factory(makeConfig(), makeCtx());
    process.on('message', prodListener);

    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(async () => {
    if (prodListener) {
      process.off('message', prodListener);
      prodListener = null;
    }
    // ── 在途回合收干（整改 A5，先于一切 env / 临时目录拆除）──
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
    // ⑤ 的进程级模块态复位（setHumanAnswerDelivery / routerHolder.svc 是模块
    // 单例——生产由 destroyRouterService 同款注销写法归 null；不清会残留到
    // 同文件后续用例的投递面）
    setHumanAnswerDelivery(null);
    routerHolder.svc = null;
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
    dispatchWaitMod.__resetCycleStateForTest();
    __resetCycleGuardForTest();
    __resetCycleInjectForTest();
    __resetCycleTimersForTest();
    __resetEventBufferForTest();
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('① 主链：3 链 settle → 攒齐叫起 → wake 回合 accept×3 → natural 闭合 → normal 汇总卡；守卫退役锁', async () => {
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
      // 收工（INV-5：主 agent 想收工不被拦截——守卫退役后收工即收工）
      textRound('三链已派出，我先收工，结果回来统一验收'),
      // 叫起回合：按触发语逐链 accept_task（两段式第二段——验收归队长）
      acceptFromWakeRound(),
      // 终文 → 空闲边沿 natural 闭合
      textRound('全部验收完成，周期收尾'),
    ]);
    // 三链全挂闸门（恒不放行）——回执由测试经 task_reply 手工驱动（收工在前、
    // 回执在后的确定性时序；子回合永不自行完成，无悬挂副作用）
    gatePromise = new Promise<void>(() => {});
    gateMatch = () => true;

    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '并行实现三个模块并验收',
      streamSessionId: 'ss-pm-close1',
    });

    // 3 链派出（立即返回）+ 队长收工（end(stop)——零拦截）
    await settleUntil(() => dispatchContents().length >= 3, '3 条 dispatch 事件发出');
    const chainIds = dispatchContents().map((c) => c.task_id as string);
    await settleUntil(
      () =>
        childUpstream.some(
          (c) => c.type === 'end' && c.streamSessionId === 'ss-pm-close1' && c.finishReason === 'stop',
        ),
      '队长收工（回合 end(stop)）',
    );
    expect(pmChatCalls).toHaveLength(2);

    // 回执：A/B 暂存（在途 > 0——INV-3），C 归零一次叫起
    for (const id of chainIds.slice(0, 2)) {
      sendTaskReplyEvent(sessId, `agent-${subInstOf(id, chainIds)}`, {
        task_id: id,
        status: 'completed',
        body: `回执:${id}`,
        tool_calls_used: 1,
        reply_to: 'inst-pm',
      });
    }
    await settleUntil(() => receiptRows().length >= 2, '前两条回执行落库');
    sendTaskReplyEvent(sessId, `agent-${subInstOf(chainIds[2]!, chainIds)}`, {
      task_id: chainIds[2]!,
      status: 'completed',
      body: `回执:${chainIds[2]!}`,
      tool_calls_used: 1,
      reply_to: 'inst-pm',
    });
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

    // wake 回合执行 accept_task → 终文 → 空闲边沿：无在途无未决 → natural 闭合
    await settleUntil(() => anchorPayload()?.status === 'closed', 'natural 闭合');
    await settleUntil(() => pmChatCalls.length >= 4, 'wake 回合完整跑完（验收轮 + 终文轮）');

    // 守卫退役锁（§6.6 / §8）：全程零守卫线协议消息、零【回合结束守卫】注入轮——
    // 队长收工与验收全靠叫起回合，不存在任何拦截/放行往返
    expect(
      rigs.pmRigs.flatMap((r) => r.sent).filter((m) => String(m?.type ?? '').startsWith('cycle-guard')),
    ).toHaveLength(0);
    expect(
      pmChatCalls.some((round) => round.some((m) => m.role === 'user' && m.content.includes('【回合结束守卫】'))),
    ).toBe(false);

    // 【T4 增量】normal 汇总卡落库：verdicts 三 accepted（与 lifecycle accept
    // 记录逐链一致——两处真相源对账）+ 总结论 + 无问题包引用（全 accepted）
    const sys = systemRows();
    const summaryRow = sys.find((r) => r.eventType === 'cycle_summary');
    expect(summaryRow).toBeDefined();
    expect(summaryRow!.taskId).toBeNull();
    const summary = JSON.parse(summaryRow!.body) as {
      cycleNo: number;
      variant: string;
      verdicts: Array<{ taskId: string; outcome: string; note: string }>;
      conclusion: string;
      questionBundleRef?: number;
    };
    expect(summary.cycleNo).toBe(1);
    expect(summary.variant).toBe('normal');
    expect(summary.verdicts.map((v) => v.taskId).sort()).toEqual([...chainIds].sort());
    expect(summary.verdicts.every((v) => v.outcome === 'accepted')).toBe(true);
    expect(summary.conclusion).toContain('正常收尾');
    expect(summary.questionBundleRef).toBeUndefined();

    // 锚点 closed + 链集完整；任务行两段式第二段完成（completed）
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'closed' });
    expect([...(anchorPayload()!.taskIds ?? [])].sort()).toEqual([...chainIds].sort());
    for (const id of chainIds) expect(getTask(id)!.status).toBe('completed');

    // 子进程周期语境清（natural 闭合同样广播 cycle-closed——下一次 dispatch
    // 恢复 stage 超时语境）
    expect(dispatchWaitMod.sessionCycleCtx(sessId)).toBeUndefined();

    // 零独立唤醒：PM 侧 task-config 恰 2 条（首回合 + 唯一一次叫起）；三子各恰 1 条
    const pmTaskConfigs = rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent));
    expect(pmTaskConfigs).toHaveLength(2);
    for (const rig of rigs.subRigs) {
      if (sentTaskConfigs(rig.sent).length > 0) expect(sentTaskConfigs(rig.sent)).toHaveLength(1);
    }
    // 回执行恰 3 条（每链一条——D11 即时落库）
    expect(receiptRows().map((r) => r.taskId).sort()).toEqual([...chainIds].sort());
  });

  it('② wait_chains 组合：回执注入解除全部在册等待 → 恢复等待（缓存链立即返回）→ accept×2 → natural 闭合（全程同一回合）', async () => {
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
      // 队长想在本回复里等到结果再继续（D7）：挂住回合等两链
      waitChainsRound(),
      // 决策轮：等待被注入解除（injected）→ 恢复等待（不重派——T1 原语）
      waitChainsRound(),
      // 恢复等待的回注收割完成 → 按注入回执逐链验收
      (msgs) => {
        const ids = [...new Set(injectedReceiptIds(msgs))];
        if (ids.length === 0) return textRound('（未见注入回执——兜底终文）');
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
      },
      textRound('两链验收完成，周期收尾'),
    ]);
    // 双链同批闸门：放行后两回执先后落定（均在队长回合内）——回执注入先解除
    // 本流全部在册等待再入队（AL-R15）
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
      body: '并行两个模块，在本回复里等结果',
      streamSessionId: 'ss-pm-close2',
    });
    await settleUntil(() => dispatchContents().length >= 2, '2 条 dispatch 事件发出');
    const chainA = dispatchContents()[0]!.task_id as string;
    const chainB = dispatchContents()[1]!.task_id as string;
    // wait_chains 注册两链等待（回合保持在忙）
    await settleUntil(() => dispatchWaitMod.__pendingWaitCountForTest() >= 2, 'wait_chains 注册两链等待');

    // 放行两链 → 回执落定（回执行即时落库，D11）→ 主 agent 在忙 → 注入当前回合，
    // 注入先解除本流全部在册等待（AL-R15）：首个 wait_chains 工具结果里两链
    // 都以 injected 解除
    releaseGate();
    await settleUntil(() => dispatchWaitMod.__pendingWaitCountForTest() === 0, '全部等待被注入解除');
    await settleUntil(() => receiptRows().length >= 2, '两链回执行落库');
    await settleUntil(() => pmChatCalls.length >= 3, '队长进入恢复等待轮');
    const firstWaitTool = pmChatCalls[2]!.filter((m) => m.role === 'tool').at(-1)!;
    const firstWait = JSON.parse(firstWaitTool.content) as {
      done: Array<{ taskId: string; status: string; body?: string }>;
      notes: string[];
    };
    expect(firstWait.done.map((d) => d.taskId).sort()).toEqual([chainA, chainB].sort());
    expect(firstWait.done.every((d) => d.status === 'injected')).toBe(true);

    // 验收轮（第 4 轮）的上下文里有恢复等待轮（第 3 轮）的工具结果：已出结果的
    // 链走子进程缓存立即返回（drain 时 cacheReadReceipt 已写缓存——不空等、不重派）
    await settleUntil(() => pmChatCalls.length >= 4, '队长进入验收轮');
    const rewaitTool = pmChatCalls[3]!.filter((m) => m.role === 'tool').at(-1)!;
    const rewait = JSON.parse(rewaitTool.content) as {
      done: Array<{ taskId: string; status: string; body?: string }>;
      notes: string[];
    };
    expect(rewait.done.map((d) => d.taskId).sort()).toEqual([chainA, chainB].sort());
    expect(rewait.done.every((d) => d.status === 'completed')).toBe(true);
    const cachedA = rewait.done.find((d) => d.taskId === chainA);
    expect(String(cachedA?.body)).toContain('回执:实现UI模块');

    // 空闲边沿 natural 闭合（验收后无在途无未决）
    await settleUntil(() => anchorPayload()?.status === 'closed', 'natural 闭合');

    // 汇总卡：normal 变体 + 两链 accepted
    const sys = systemRows();
    const summaryRow = sys.find((r) => r.eventType === 'cycle_summary');
    expect(summaryRow).toBeDefined();
    const summary = JSON.parse(summaryRow!.body) as {
      variant: string;
      verdicts: Array<{ taskId: string; outcome: string }>;
    };
    expect(summary.variant).toBe('normal');
    expect(summary.verdicts.every((v) => v.outcome === 'accepted')).toBe(true);
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'closed' });
    expect(getTask(chainA)!.status).toBe('completed');
    expect(getTask(chainB)!.status).toBe('completed');

    // 全程同一回合（零独立唤醒）：PM 侧 task-config 仍恰 1 条
    const pmTaskConfigs = rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent));
    expect(pmTaskConfigs).toHaveLength(1);
  });

  // ③（升级闭合：3 次拦截 → guard 变体卡）已随回合结束守卫整体退役（设计 §6.6：
  // 守卫查询路由、拦截计数、升级闭合随之退役）。其仍有效碎片的现役载体：
  //   - 问题包 cycleRef 登记面 → ⑤（request_human 绑链代问）
  //   - escalated verdict 渲染 → ①（D15 未获验收结论升级人工）/ ④（close 兜底）
  //   - 硬超时收口登记 → 单测 cycle-idle-edge「硬超时收尾（设计 D17）」组


  it('⑤ 队长代问全链（AL-R34 前提 + AL-R35 放行）：needs_input 例外叫起 → wake 回合代问（任务行 waiting_human）→ natural 闭合不中止代问链（卡保持 pending）→ 用户答复 answered → 答复回合 dispatch_followup（新锚点 #2）→ 交付回执叫起 → 验收 → 周期 #2 闭合', async () => {
    // W1：答复回合 dispatch_followup 的工具结果原文（工具结果轮脚本记录进此处，
    // 用例体断言确认文案——mock 内的 expect 会被回合错误处理吞掉）
    let followupToolResult = '';
    // W2：收工轮 LLM 入口取样的真中间态快照（「代问成功、尚未收工」只存在于
    // 此刻；用例体在流程结束后逐项断言，不在 mock 里写 expect）
    let midSnapshot: {
      visited: boolean;
      chainId: string;
      anchorStatus: string | undefined;
      laneBusy: boolean;
      taskStatus: string | undefined;
      runs: Array<{ status: string }>;
      questionCards: Array<{ id: string; status: string; task_id: string | null; payload_json: string | null }>;
      registry: { status: string | undefined; outcome: string | undefined } | null;
      escalationCount: number;
      summaryCount: number;
    } | null = null;
    // AL-R34（设计 §6.10 修订注）：代问只对「请求裁决」的链成立——已提交待验收
    // 的链不走代问（验收权在主 agent）。AL-R35（设计 §6.6）：已代问的链不随
    // 周期闭合中止——链继续等用户、问题包保持 pending；用户答复经注入分流回到
    // 主 agent、由它 dispatch_followup 下达（跨周期追问开新周期或追加）。
    installLlm(
      [
        [
          {
            type: 'tool_use',
            toolCall: { id: 'c-ui', name: 'dispatch:ui', arguments: { task: '实现UI模块' } },
          },
          { type: 'done', finishReason: 'tool_use' },
        ],
        // 首回合收工（链此时仍在途/呈报中——派发不等待，收工不被拦截）
        textRound('已派出，先做自己的部分'),
        // 叫起回合（needs_input 例外——INV-4）：对呈报裁决的链代问用户（P2 §5.3
        // + P1 Task 9 能力保留，AL-R24/AL-R34）。链 id 从触发语的「待你裁决」
        // 清单行解析（§6.7 清单行格式——生产队长的信息源，跨模块 ID 契约）
        (msgs) => {
          const ids = wakeAdjudicationIds(msgs);
          if (ids.length === 0) {
            return textRound('（叫起触发语未见需裁决链——兜底终文）');
          }
          return [
            {
              type: 'tool_use',
              toolCall: {
                id: 'c-rh',
                name: 'request_human',
                arguments: {
                  kind: 'question',
                  title: '验收口径需拍板',
                  prompt: '按原口径验收吗？',
                  relatedTaskId: ids[0],
                  contextNote: '交付口径存疑',
                },
              },
            } as StreamDelta,
            { type: 'done', finishReason: 'tool_use' } as StreamDelta,
          ];
        },
        // 代问完成 → 收工。收工文本按 request_human 的工具结果分流：成功
        // （{"status":"waiting"}——enterWaitingHuman 未抛，AL-R34 合法前提的
        // 直接证据）产出区分标记文案；失败产出失败标记（测试据此断言工具成功）。
        // 本函数是收工轮的 LLM 入口——「代问成功、尚未收工」的真中间态只存在
        // 于此刻（request_human 已落卡、空闲边沿尚未判定、周期未闭合）：在此
        // 取快照（各项值深拷贝进用例作用域），用例体在流程结束后逐项断言
        // （不在 mock 里写 expect——mock 内抛错会被回合错误处理吞掉，变异时不红）
        (msgs) => {
          const ok = msgs.some(
            (m) => m.role === 'tool' && m.content.includes('"status":"waiting"'),
          );
          // 链 id 同样从上下文取：本回合 msgs 里就有本轮 request_human 调用
          // 的 assistant 记录（toolCalls[].arguments.relatedTaskId）
          const ctxChainId = String(
            msgs
              .flatMap((m) => (m.role === 'assistant' ? m.toolCalls ?? [] : []))
              .find((tc) => tc.name === 'request_human')?.arguments['relatedTaskId'] ?? '',
          );
          const reg = ctxChainId ? dispatchRegistry.get(ctxChainId) : undefined;
          midSnapshot = {
            visited: true,
            chainId: ctxChainId,
            anchorStatus: anchorPayload()?.status,
            laneBusy: getLaneOf(sessId, 'inst-pm') !== null,
            taskStatus: ctxChainId ? getTask(ctxChainId)?.status : undefined,
            runs: ctxChainId
              ? (
                  getDb()
                    .prepare('SELECT status FROM task_runs WHERE task_id = ?')
                    .all(ctxChainId) as Array<{ status: string }>
                ).map((r) => ({ ...r }))
              : [],
            questionCards: (
              getDb()
                .prepare(
                  `SELECT id, status, task_id, payload_json FROM human_requests
                   WHERE session_id = ? AND kind = 'question'`,
                )
                .all(sessId) as Array<{
                id: string;
                status: string;
                task_id: string | null;
                payload_json: string | null;
              }>
            ).map((r) => ({ ...r })),
            registry: reg ? { status: reg.status, outcome: reg.outcome } : null,
            escalationCount: listCycleEscalations(sessId, 1).length,
            summaryCount: systemRows().filter((r) => r.eventType === 'cycle_summary').length,
          };
          return ok
            ? textRound('已代问用户（代问工具成功），等答复期间先收工')
            : textRound('（代问工具失败——异常路径兜底终文）');
        },
        // 答复回合（第 4 组）：答复经 deliverHumanAnswer 注入分流开新回合，
        // 上下文末条 user 即【人工答复】行。本轮经 runChatLoop 的工具循环真实
        // 发出 dispatch_followup（§6.10 代问教学；校验/追问行落库/派发全真实
        // ——此前直调 executeFollowup 不经过工具循环，确认与失败文案都被空
        // 回调丢弃）。链 id 从上下文取：队长此前的 request_human 调用参数里
        // 就有 relatedTaskId（§6.7 清单行解析的产物，跨模块 ID 契约），不借
        // 测试闭包变量
        (msgs) => {
          const ctxChainId = String(
            msgs
              .flatMap((m) => (m.role === 'assistant' ? m.toolCalls ?? [] : []))
              .find((tc) => tc.name === 'request_human')?.arguments['relatedTaskId'] ?? '',
          );
          if (!ctxChainId) return textRound('（上下文未见 request_human 调用——兜底终文）');
          return [
            {
              type: 'tool_use',
              toolCall: {
                id: 'c-fu',
                name: 'dispatch_followup',
                arguments: { taskId: ctxChainId, question: '用户已答复：选方案B' },
              },
            } as StreamDelta,
            { type: 'done', finishReason: 'tool_use' } as StreamDelta,
          ];
        },
        // 工具结果回合：dispatch_followup 的工具结果原文记录进用例作用域
        // （成功 = followupAckText 确认文案；失败 = 「工具执行失败: …」带真因
        // ——用例体据此断言），随后终文收工
        (msgs) => {
          followupToolResult =
            msgs.find((m) => m.role === 'tool' && m.toolCallId === 'c-fu')?.content ?? '';
          return textRound('已把用户的决定下达给子 agent，等它返回');
        },
        // 验收回合（交付回执的攒齐叫起 / 收尾提醒变体）：从触发语解析可验收链
        // （第 2 轮 completed——两段式第二段，验收归队长）
        (msgs) => {
          const last = [...msgs].reverse().find((m) => m.role === 'user')?.content ?? '';
          const ids = [
            ...new Set([
              ...[...last.matchAll(/^- (\S+)（已完成）：/gm)].map((x) => x[1]!),
              ...[...last.matchAll(/^- (\S+)：待验收$/gm)].map((x) => x[1]!),
            ]),
          ];
          if (ids.length === 0) return textRound('（无可验收链——兜底终文）');
          return [
            ...ids.map(
              (taskId, i) =>
                ({
                  type: 'tool_use',
                  toolCall: { id: `c-acc-g4-${i}`, name: 'accept_task', arguments: { taskId } },
                }) as StreamDelta,
            ),
            { type: 'done', finishReason: 'tool_use' } as StreamDelta,
          ];
        },
        textRound('续作已验收，周期收尾'),
      ],
      {
        // 子 agent 剧本（按剧本下标顺序消费）：下标 0 的回合内真实执行
        // request_adjudication（signalAdjudication 由 runTaskChatLoop 按
        // dispatchContext 注入）；下标 1 是该首回合的工具结果轮——终文收尾
        // （needs_input 载荷已随回合落定）；下标 2 才是 followup 追问轮，
        // 一次调用直接交付（第 2 轮 completed）
        subRounds: [
          [
            {
              type: 'tool_use',
              toolCall: {
                id: 'call-sub-adj',
                name: 'request_adjudication',
                arguments: {
                  title: '登录方案二选一',
                  prompt: 'JWT 与 session 两套登录方案冲突，请拍板择一推进',
                  options: [
                    { id: 'opt-a', label: '方案A JWT', description: '无状态，扩缩容友好' },
                    { id: 'opt-b', label: '方案B Session' },
                  ],
                },
              },
            } as StreamDelta,
            { type: 'done', finishReason: 'tool_use' } as StreamDelta,
          ],
          textRound('已呈报队长，等待裁决'),
          textRound('已按方案B 落地：登录模块完成'),
        ],
      },
    );
    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);
    // 生产 deliverHumanAnswer 的投递落点 = router-bootstrap 单例——指向测试 svc
    // （答复经 getRouterService().routeUserChat 注入分流回到队长）
    routerHolder.svc = svc as unknown as { routeUserChat: (input: unknown) => Promise<void> };
    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '实现并汇报',
      streamSessionId: 'ss-pm-close5',
    });

    await settleUntil(() => dispatchContents().length >= 1, 'dispatch 事件发出');
    const chainId = dispatchContents()[0]!.task_id as string;
    await settleUntil(
      () => dispatchRegistry.get(chainId)?.outcome === 'needs_input',
      '链 needs_input 落定',
    );
    await settleUntil(() => receiptRows().some((r) => r.taskId === chainId), '回执行落库');
    // 例外回执立即叫起（INV-4）：PM 恰 2 条 task-config（首回合 + wake 回合）
    await settleUntil(
      () =>
        rigs.pmRigs
          .flatMap((r) => sentTaskConfigs(r.sent))
          .some((m) => String((m as { body?: string }).body ?? '').startsWith('【子 agent 结果已返回】')),
      'needs_input 例外叫起 wake 回合',
    );
    const wakeCfg = rigs.pmRigs
      .flatMap((r) => sentTaskConfigs(r.sent))
      .find((m) => String((m as { body?: string }).body ?? '').startsWith('【子 agent 结果已返回】')) as {
      body?: string;
    };
    expect(String(wakeCfg?.body)).toContain(`- ${chainId}（待你裁决）：`);
    expect(rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent))).toHaveLength(2);
    // 代问成功（enterWaitingHuman 未抛——AL-R34 合法前提的直接证据）
    expect(
      childUpstream.some(
        (c) =>
          c.type === 'text' &&
          String((c as { delta?: string }).delta ?? '').includes('已代问用户（代问工具成功）'),
      ),
    ).toBe(true);

    // ── 闭合后（AL-R35 放行；原「第 1 组」断言实测在闭合后才求值——撤掉放行
    //    判据时首红就在卡状态断言上、与第 2 组字段逐项相同，已并入本组）——
    //    锚点 closed；卡恰一张、pending、绑该链、cycleRef 指锚点（M9 孤儿卡
    //    回归锁）；任务行仍 waiting_human；registry 仍 in_flight+needs_input；
    //    汇总卡 escalated（note=代问原文）+ questionBundleRef ──
    await settleUntil(() => anchorPayload()?.status === 'closed', 'natural 闭合（代问链已表态）');
    const questionRows = getDb()
      .prepare(
        `SELECT id, status, task_id, payload_json FROM human_requests
         WHERE session_id = ? AND kind = 'question'`,
      )
      .all(sessId) as Array<{ id: string; status: string; task_id: string | null; payload_json: string | null }>;
    // 会话级恰一张 question 卡、pending、绑该链（M9 孤儿卡变异的回归锁）
    expect(questionRows).toHaveLength(1);
    expect(questionRows[0]!.status).toBe('pending');
    expect(questionRows[0]!.task_id).toBe(chainId);
    expect(JSON.parse(questionRows[0]!.payload_json ?? '{}')).toMatchObject({
      cycleRef: { cycleNo: 1, anchorRowId: anchorRowId() },
    });
    expect(getTask(chainId)!.status).toBe('waiting_human');
    expect(dispatchRegistry.get(chainId)).toMatchObject({ status: 'in_flight', outcome: 'needs_input' });
    const summary = JSON.parse(systemRows().find((r) => r.eventType === 'cycle_summary')!.body) as {
      variant: string;
      verdicts: Array<{ taskId: string; outcome: string; note: string }>;
      questionBundleRef?: number;
    };
    expect(summary.variant).toBe('normal');
    expect(summary.verdicts).toEqual([
      { taskId: chainId, outcome: 'escalated', note: '队长已代问用户，等待答复' },
    ]);
    expect(summary.questionBundleRef).toBe(anchorRowId());
    // 守卫退役锁：零守卫线协议消息
    expect(
      rigs.pmRigs.flatMap((r) => r.sent).filter((m) => String(m?.type ?? '').startsWith('cycle-guard')),
    ).toHaveLength(0);

    // ── 接回三把断言（闭合之后、用户答复之前的时点）──
    const escalated = listCycleEscalations(sessId, 1).find((e) => e.taskId === chainId);
    expect(escalated).toBeDefined();
    expect(escalated).toMatchObject({ source: 'leader', cycleNo: 1 });
    expect(receiptRows().filter((r) => r.taskId === chainId)).toHaveLength(1);
    expect(systemRows().filter((r) => r.eventType === 'cycle_anchor')).toHaveLength(1);

    // ── 真中间态快照复盘（取样点 = 收工轮 LLM 入口：代问已落卡、尚未收工、
    //    周期未闭合——原「第 1 组」断言挪入此快照后不再有「闭合后才求值」的
    //    时序失真）──
    expect(midSnapshot).not.toBeNull();
    expect(midSnapshot!.visited).toBe(true);
    expect(midSnapshot!.chainId).toBe(chainId);
    expect(midSnapshot!.anchorStatus).toBe('open');
    expect(midSnapshot!.laneBusy).toBe(true);
    expect(midSnapshot!.taskStatus).toBe('waiting_human');
    expect(midSnapshot!.runs).toEqual([{ status: 'waiting_human' }]);
    expect(midSnapshot!.questionCards).toHaveLength(1);
    expect(midSnapshot!.questionCards[0]).toMatchObject({ status: 'pending', task_id: chainId });
    expect(JSON.parse(midSnapshot!.questionCards[0]!.payload_json ?? '{}')).toMatchObject({
      cycleRef: { cycleNo: 1, anchorRowId: anchorRowId() },
    });
    expect(midSnapshot!.registry).toMatchObject({ status: 'in_flight', outcome: 'needs_input' });
    expect(midSnapshot!.escalationCount).toBe(0);
    expect(midSnapshot!.summaryCount).toBe(0);

    // ── 用户答复（AL-R35 修复前 disposition 是 stale——问题卡已被顶替的病理
    //    面）；卡变 answered；任务行按 resumeFromWaiting 恢复 in_progress ──
    setHumanAnswerDelivery(deliverHumanAnswer);
    // 等 wake 回合收尾清车道（getLaneOf 清空 = 流已收尾）——车道在册时
    // routeUserChat 走 steer 注入既有回合，清空后才回落开新回合
    await settleUntil(() => getLaneOf(sessId, 'inst-pm') === null, 'wake 回合收尾清车道');
    const answer = await answerHuman(questionRows[0]!.id, { decision: 'approve', text: '选方案B' }, '@o');
    expect(answer).toEqual({ disposition: 'answered' });
    // 答复足迹（同步落库）：deliverHumanAnswer 落的 human_answer 系统行恰 1 条
    // ——实测三种失败只有「投递没落行」在这条上分开红；「没开新回合」红在
    // 下方「答复注入开新回合」的收敛超时，而「正文缺标记」红在更下方 cfg3
    // 正文断言、【人工答复】缺失处（两者都在本足迹断言之下）
    expect(
      listMessagesBySession(sessId).filter((m) => m.eventType === 'human_answer'),
    ).toHaveLength(1);
    const cardAnswered = getDb()
      .prepare('SELECT status FROM human_requests WHERE id = ?')
      .get(questionRows[0]!.id) as { status: string };
    expect(cardAnswered.status).toBe('answered');
    await settleUntil(() => getTask(chainId)!.status === 'in_progress', '任务行恢复执行');
    // 答复回合开启（第 3 条 task-config，正文 = 注入触发语）
    await settleUntil(
      () => rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent)).length >= 3,
      '答复注入开新回合',
    );
    // 答复作为一轮 user 输入到达主 agent：第 3 条 task-config 正文即注入触发语
    // 【人工答复】行（含答复决定原文）
    const cfg3 = rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent))[2] as { body?: string };
    expect(String(cfg3?.body)).toContain('【人工答复】');
    expect(String(cfg3?.body)).toContain('选方案B');
    // 工具循环真实执行 dispatch_followup：等脚本工具结果轮记录下原文
    await settleUntil(() => followupToolResult !== '', '答复回合进入工具结果轮');
    // 工具结果原文 = 确认文案（followupAckText——校验 a/b/c 全过的直接证据），
    // 非失败原因（目标解析失败的变异在这里红，失败文案整体可见，不是一句
    // settle 超时）
    expect(followupToolResult).toBe(`已发出追问：${chainId}。回复到达后系统会自动通知你。`);
    expect(followupToolResult).not.toContain('工具执行失败');
    // followup 派出（第 2 条 dispatch，followup_round 标记）
    await settleUntil(() => dispatchContents().length >= 2, 'followup 派出');
    const followupEvt = dispatchContents()[1]!;
    expect(followupEvt.task_id).toBe(chainId);
    expect(followupEvt.followup_round).toBe(true);
    // 新锚点 #2 含该链；周期 #1 与 #2 均 closed（cycle 1 闭合不中止代问链的续作语境）
    await settleUntil(() => anchorPayloadOf(sessId, 2) !== null, '新锚点 #2 落库');
    expect(anchorPayloadOf(sessId, 2)).toMatchObject({ cycleNo: 2, taskIds: [chainId] });
    expect(anchorPayloadOf(sessId, 1)?.status).toBe('closed');
    // 子 agent 交付 → 第 2 轮 completed 回执行落行（round 1 needs_input + round 2 completed）
    await settleUntil(
      () => receiptRows().filter((r) => r.taskId === chainId).length >= 2,
      '第 2 轮交付回执落行',
    );
    const metas = receiptRows()
      .filter((r) => r.taskId === chainId)
      .map((r) => parseReceiptMeta(r.contextJson));
    expect(metas.map((m) => `${m!.round}:${m!.status}`)).toEqual(['1:needs_input', '2:completed']);
    // 第 2 轮完成 → 攒齐归零叫起一次：第 4 条 task-config 正文以【子 agent 结果已返回】开头
    await settleUntil(
      () => rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent)).length >= 4,
      '交付回执叫起第 4 回合',
    );
    const cfg4 = rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent))[3] as { body?: string };
    expect(String(cfg4?.body).startsWith('【子 agent 结果已返回】')).toBe(true);
    // 验收回合 accept → 周期 #2 natural 闭合 → 汇总卡 #2 verdict accepted
    await settleUntil(() => anchorPayloadOf(sessId, 2)?.status === 'closed', '周期 #2 natural 闭合');
    expect(getTask(chainId)!.status).toBe('completed');
    const summary2 = JSON.parse(
      systemRows().filter((r) => r.eventType === 'cycle_summary').at(-1)!.body,
    ) as { cycleNo: number; verdicts: Array<{ taskId: string; outcome: string }> };
    expect(summary2.cycleNo).toBe(2);
    expect(summary2.verdicts).toEqual([expect.objectContaining({ taskId: chainId, outcome: 'accepted' })]);
  });

  it('④ 恢复：挂起期 kill 队长 → 重启对账 → 唤醒重派 → 攒齐叫起列出跨重启已完链 → accept 聚合 → natural 闭合', async () => {
    installLlm([
      [
        {
          type: 'tool_use',
          toolCall: { id: 'c-redo', name: 'dispatch:ui', arguments: { task: '重做中断链B' } },
        },
        { type: 'done', finishReason: 'tool_use' },
      ],
      textRound('重做链已派出，我先收工'),
      // 攒齐叫起回合：按触发语逐链验收（已完成的新链 + 待验收的跨重启已完链）
      acceptFromWakeRound(),
      textRound('跨重启链已验收，周期收尾'),
    ]);

    // 崩溃段宿主 = 纯记录壳（真实 runner + mock child——C1 ④ 范式）
    const crashPm = mkPlainChild();
    const crashSub = mkPlainChild();
    const mkPlainRunner = (assignmentId: string, child: ChildProcess): AgentRunner => {
      const pool = new WarmPool({ spawn: vi.fn(async () => child) });
      livePools.push(pool);
      const runner = new AgentRunner({
        agentAssignmentId: assignmentId,
        agentUserId: `agent-${assignmentId}`,
        workspaceId: 'ws',
        warmPool: pool,
        taskEndGraceMs: 60_000,
      });
      liveRunners.push(runner);
      return runner;
    };
    svc = new RouterService({
      runners: new Map<string, AgentRunner>([
        ['inst-pm', mkPlainRunner('inst-pm', crashPm.child)],
        ['inst-sub1', mkPlainRunner('inst-sub1', crashSub.child)],
      ]),
    });
    setBridgeRouter(svc);

    // 队长回合经真实 routeUserChat 占车道；链 A/B 经真实桥 routeDispatch
    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '周期回合',
      streamSessionId: 'ss-crash2',
    });
    const seed = (taskId: string, to: string): void => {
      sendDispatchEvent(sessId, 'agent-inst-pm', {
        body: `任务${taskId}`,
        task_id: taskId,
        dispatch_from: 'inst-pm',
        dispatch_to: to,
        sub_stream_session_id: `ss-${taskId}`,
        tool_stream_session_id: 'ss-crash2',
      });
    };
    seed('T-rec-a', 'inst-sub1');
    await settleUntil(() => dispatchRegistry.get('T-rec-a')?.status === 'in_flight', '链 A 注册');
    seed('T-rec-b', 'inst-sub1');
    await settleUntil(() => dispatchRegistry.get('T-rec-b')?.status === 'in_flight', '链 B 注册');
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'open' });

    // 链 A 完成（真实 task_reply → settle + 两段式 submitted）；B 在途
    sendTaskReplyEvent(sessId, 'agent-inst-sub1', {
      task_id: 'T-rec-a',
      status: 'completed',
      body: '链A结果',
      tool_calls_used: 1,
      reply_to: 'inst-pm',
    });
    await settleUntil(() => getTask('T-rec-a')?.status === 'submitted', '链 A submitted');

    // 挂起期崩溃：SIGKILL 语义（无 end/task-end、无收尾）→ 关库
    crashPm.child.kill!();
    closeDb();
    svc.stop();
    svc = null;
    setBridgeRouter(null);

    // 重启：重开库 + 全部进程级内存态清零（registry/车道/周期语境/守卫/看门狗；
    // 事件捕获面同步清零——生产新进程的 process.send 流从零开始）
    runMigrations();
    internalEvents.length = 0;
    childUpstream.length = 0;
    __resetDispatchRegistryForTest();
    __clearLaneForTest();
    dispatchWaitMod.__resetCycleStateForTest();
    __resetCycleGuardForTest();
    __resetCycleInjectForTest();
    __resetCycleTimersForTest();
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'open' }); // 周期不丢
    expect(anchorPayload()!.taskIds).toEqual(['T-rec-a', 'T-rec-b']);
    expect(getTask('T-rec-a')!.status).toBe('submitted');

    // 启动对账（P1 机器）：在途链 B 收口 interrupted + 可续派
    reconcileDispatchTasksAtBoot();
    const runB = getDb()
      .prepare('SELECT status, outcome FROM task_runs WHERE task_id = ?')
      .get('T-rec-b') as { status: string; outcome: string | null };
    expect(runB).toEqual({ status: 'failed', outcome: 'interrupted' });
    expect(getTask('T-rec-b')!.status).toBe('in_progress');

    // 唤醒：重启后用户消息 → 周期 open 注入合批 → 车道已随进程消亡 → 回落派发
    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);
    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '继续：重做中断链并汇总',
      streamSessionId: 'ss-wake2',
    });
    // 回落派发即时完成（周期 open 但车道已随进程消亡——探活失败跳过合批防抖，
    // 消息不丢）：此刻恰 1 条 task-config，回合仍在跑
    expect(rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);

    // 唤醒回合：重派新链 → 锚点追加 + 周期语境经 cycle-context 重建（全量快照）
    await settleUntil(() => dispatchContents().length >= 1, '重派链发出');
    const chainC = dispatchContents()[0]!.task_id as string;
    expect(anchorPayload()!.taskIds).toEqual(['T-rec-a', 'T-rec-b', chainC]);
    // 队长收工（重派后不等待——INV-5 不被拦截）→ C 回执行即时落库（D11）
    await settleUntil(
      () =>
        childUpstream.some(
          (c) => c.type === 'end' && c.streamSessionId === 'ss-wake2' && c.finishReason === 'stop',
        ),
      '唤醒回合收工',
    );
    await settleUntil(() => receiptRows().some((r) => r.taskId === chainC), 'C 回执行落库');

    // 空闲边沿前的叫起：C 回执到达时队长已收工且在途归零 → 攒齐一次叫起（§6.7）。
    // 触发语除列 C（已完成）外，同时列出「等它处理的链」——跨重启的已完链
    // T-rec-a（submitted 待验收）各列一行，队长在叫起回合内一并验收
    await settleUntil(
      () =>
        rigs.pmRigs
          .flatMap((r) => sentTaskConfigs(r.sent))
          .some((m) => String((m as { body?: string }).body ?? '').startsWith('【子 agent 结果已返回】')),
      '攒齐叫起 wake 回合（触发语列新链与跨重启已完链）',
    );
    const wakeCfg = rigs.pmRigs
      .flatMap((r) => sentTaskConfigs(r.sent))
      .find((m) => String((m as { body?: string }).body ?? '').startsWith('【子 agent 结果已返回】')) as {
      body?: string;
    };
    expect(String(wakeCfg?.body)).toContain(`- ${chainC}（已完成）：`);
    expect(String(wakeCfg?.body)).toContain('- T-rec-a：待验收');

    // 叫起回合验收（A + C）→ 终文 → 空闲边沿：无未决 → natural 闭合
    await settleUntil(() => anchorPayload()?.status === 'closed', 'natural 闭合');
    await settleUntil(() => pmChatCalls.length >= 4, '叫起回合验收完成（验收轮 + 终文轮）');

    // 已完链聚合闭合：锚点 closed + A/C completed（B 保持可续派 in_progress）
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'closed' });
    expect(getTask('T-rec-a')!.status).toBe('completed');
    expect(getTask(chainC)!.status).toBe('completed');
    expect(getTask('T-rec-b')!.status).toBe('in_progress');

    //【T4 增量 + 终审 I-2】natural 卡：A/C accepted；中断链 B 未获验收结论 →
    // escalated 兜底如实标注，且兜底桶已同步登记 escalationRegistry（source=
    // 'close'）→ questionBundleRef 指锚点（verdicts 与登记面单点对齐）。系统行 =
    // 锚点 1 + 对账里程碑 1（【任务链中断】——重启对账的合法簿记，C1 ④ 已锁）
    // + 回执行 2（A 崩溃前落库、重启后仍在历史；C 收工后落库——D11 持久性）
    // + 汇总卡 1
    const sys = systemRows();
    expect(sys.filter((r) => r.eventType === 'cycle_anchor')).toHaveLength(1);
    expect(
      sys.some((r) => r.taskId === 'T-rec-b' && r.body.includes('【任务链中断】')),
    ).toBe(true);
    // 回执行恰两条链各一行、不多不少（精确相等锁「重复落行」）。
    // F34 注：行序随运行翻转（SELECT 无 ORDER BY），期望值与实际值同源——
    // 两边各自排序后逐位比较，判定与顺序无关
    const receiptTaskIds = receiptRows().map((r) => r.taskId);
    expect(receiptTaskIds.slice().sort()).toEqual(['T-rec-a', chainC].sort());
    const summaryRow = sys.find((r) => r.eventType === 'cycle_summary');
    expect(summaryRow).toBeDefined();
    const summary = JSON.parse(summaryRow!.body) as {
      variant: string;
      verdicts: Array<{ taskId: string; outcome: string; note: string }>;
      questionBundleRef?: number;
    };
    expect(summary.variant).toBe('normal');
    const byTask = new Map(summary.verdicts.map((v) => [v.taskId, v.outcome]));
    expect(byTask.get('T-rec-a')).toBe('accepted');
    expect(byTask.get(chainC)).toBe('accepted');
    expect(byTask.get('T-rec-b')).toBe('escalated');
    expect(summary.questionBundleRef).toBe(anchorRowId());
    // 兜底桶同步登记：B 在 escalationRegistry 且周期号匹配（无 registry 条目的
    // in_progress 残链不再是「有 escalated verdict 却无问题卡」的绑定分叉）
    const escalatedB = listCycleEscalations(sessId, 1).find((e) => e.taskId === 'T-rec-b');
    expect(escalatedB).toBeDefined();
    expect(escalatedB!.cycleNo).toBe(1);
    // 守卫退役锁：重启后的聚合也走「攒齐叫起 → 验收 → 空闲边沿闭合」，零守卫往返
    expect(
      rigs.pmRigs.flatMap((r) => r.sent).filter((m) => String(m?.type ?? '').startsWith('cycle-guard')),
    ).toHaveLength(0);
  });

  it('③ 退役碎片的集成补锁（L23）：会话级 request_human 自动绑定链 → 判已表态（cycle-guard 判定序 1.5）', async () => {
    // 原 ③（升级闭合）退役时，「requestHumanFromAgent 不带 relatedTaskId 时
    // 自动绑定该会话最新活动任务 + 周期 open 自动带 cycleRef → 闭合判定判已
    // 表态」这条路径的集成锁随之消失——单测 cycle-closing-guard 用
    // seedLeaderQuestion 手工种卡，未覆盖 task-tools 的自动绑定与 cycleRef
    // 写入这半边。本条走真实装配：真实 routeDispatch 落锚点（真实 runner +
    // 壳侧子回合）→ 真实 requestHumanFromAgent（自动绑定 + cycleRef）→
    // 行为面断言：判定 1.5 让该链判已表态 → 空闲边沿闭合直接放行——全程
    // 恰一次攒齐叫起（无收尾提醒叫起）、零交接行、汇总卡 verdicts 带队长
    // 代问 note。
    // 修复环 1（13-C3a）：卡取证一律读库——insertHumanRequest 返回的是创建
    // 时内存快照（status 写死 'pending'），对库内后续变化失明；判定面
    // toEqual([]) 也不判别（断言时周期已闭合、登记面有条目，第 1 步短路）。
    installLlm([]); // 无脚本——队长/子回合走耗尽兜底（子回合「回执:<正文>」单轮即收）
    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);
    // 直投 dispatch 事件（真实 routeDispatch：B2 身份校验 + 注册链 + 真实锚点
    // ——cycle-closing-guard 的 seedChain 同款入口；真实子壳跑兜底回合收尾，
    // task_reply 真实回传 settle）
    handleChildMessage({
      type: INTERNAL_EVENT_MSG,
      eventType: 'io.momo-studio.dispatch',
      sessionId: sessId,
      sender: 'agent-inst-pm',
      content: {
        body: '实现模块',
        task_id: 'T-l23',
        dispatch_from: 'inst-pm',
        dispatch_to: 'inst-sub1',
        sub_stream_session_id: 'ss-l23-sub',
      },
    });
    await settleUntil(() => getActiveRun('T-l23') !== undefined, '链派发（活动 run 已记账）');
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'open', taskIds: ['T-l23'] });
    // 会话级 request_human（不带 relatedTaskId）：自动绑定 = 该会话最新活动
    // 任务（execution_session_id = 队长会话的链任务）；周期 open → 卡自动带
    // cycleRef（C2 Task 4 的自动注入面）。同步落卡——必须抢在链 settle 与
    // 攒齐叫起的空闲边沿之前（兜底子回合与 PM 兜底回合都会立即收工，卡晚落
    // 则周期先被闭合、任务被中止，自动绑定的前提随之消失——这正是生产代问
    // 语境「周期收尾时队长还在场」的时序前提）
    const card = requestHumanFromAgent({
      sessionId: sessId,
      kind: 'question',
      title: '验收口径',
      prompt: '按原口径验收吗？',
    });
    // 卡身份三键读库（修复环 1）：创建时快照不做数——库里的行才是权威。
    // F51（Task 13）：改走 repo 单点 getHumanRequest（camelCase 行），先断言
    // 行在位——行缺失时以断言失败呈现，而非裸 .get() 强转后的 TypeError
    const cardInDb = (): HumanRequestRow => {
      const row = getHumanRequest(card.id);
      expect(row).not.toBeNull();
      return row!;
    };
    expect(cardInDb().taskId).toBe('T-l23');
    expect(JSON.parse(cardInDb().payloadJson ?? '{}')).toMatchObject({
      cycleRef: { cycleNo: 1, anchorRowId: anchorRowId() },
    });
    // 有活动 run → requestHuman 内部 enterWaitingHuman（任务行等人）；子回合
    // 随后的兜底收尾回执经 settle 前置闸（run 等待中 + 未决卡在先）保持等人
    await settleUntil(
      () => getTask('T-l23')?.status === 'waiting_human',
      '任务行 waiting_human（requestHuman 挂等人体）',
    );
    await settleUntil(() => receiptRows().some((r) => r.taskId === 'T-l23'), '回执行落库（链真实 settle）');
    // 行为面（修复环 1）：判定 1.5 的直接后果——空闲边沿闭合判定看到「绑链
    // 待答复 question + 周期号一致」就地登记并判已表态 → b 步（无未决）
    // natural 闭合放行，不走 c/d 步（提醒叫起 / 交接行）。变异（判定 1.5
    // 删除）下链 waiting_human 未登记问题包 → 未决非空 → 提醒叫起（第 2 条
    // task-config）→ 落交接行 → 汇总卡 note 变兜底文案——三条断言全红。
    await settleUntil(() => anchorPayload()?.status === 'closed', 'natural 闭合（代问链已表态）');
    const pmTaskConfigs = rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent));
    expect(pmTaskConfigs).toHaveLength(1);
    expect(String((pmTaskConfigs[0] as { body?: string }).body ?? '')).toMatch(
      /^【子 agent 结果已返回】/,
    );
    expect(
      systemRows().filter((r) => r.taskId === 'T-l23' && r.body.includes('【需裁决】')),
    ).toHaveLength(0);
    // F51（Task 13）：汇总行先断言在位——行缺失时以断言失败呈现，而非
    // .find(…)!.body 的 TypeError
    const summaryRow = systemRows().find((r) => r.eventType === 'cycle_summary');
    expect(summaryRow).toBeDefined();
    const summaryL23 = JSON.parse(summaryRow!.body) as {
      verdicts: Array<{ taskId: string; outcome: string; note: string }>;
    };
    expect(summaryL23.verdicts).toEqual([
      { taskId: 'T-l23', outcome: 'escalated', note: '队长已代问用户，等待答复' },
    ]);
    // 卡保持 pending（读库——AL-R35：已代问的链不随闭合中止；变异「闭合时
    // 取消周期内任务的未决卡」下库内变 cancelled，此断言红）
    expect(cardInDb().status).toBe('pending');
  });
});
