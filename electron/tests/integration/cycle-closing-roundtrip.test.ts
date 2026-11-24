// electron/tests/integration/cycle-closing-roundtrip.test.ts
//
// 对话周期模型 C2 Task 5：周期收尾端到端回归锁（spec 2026-11-22 §6 周期收尾
// 规则 + §7 守卫 3 次拦截行 + C1 两 Important 承接验收）。四场景在真实全链
//（RouterService + internal-event-bridge + AgentRunner/WarmPool + runTaskChatLoop +
// 回合结束守卫协议往返 + lifecycle 两段式验收 + 真实 SQLite）上走完「闭合」：
//
//   ① 主链自然闭合（§6 守卫主路径 + §11 锁 2 前半）——3 链挂起 → 全 settle
//      （submitted）→ 队长终文被守卫拦截 → 续跑指令立即注入（不走 8s 防抖，
//      Review Focus ⑤）→ 队长 accept_task ×3 → 守卫复审通过 → natural 闭合 →
//      normal 汇总卡落库（verdicts 三 accepted）+ 锚点 closed + 子进程周期语境
//      清 + 零独立唤醒（全程 system 行 = 锚点 1 + 汇总卡 1，PM task-config 恰 1）
//   ② 中断 + wait_chains 恢复组合（T1 × T3，C1-I1 承接）——挂起中用户方向修正
//      注入 → 慢链等待被 race resolve 为 injected → 队长决策轮对被中断链
//      wait_chains 恢复等待（不重派）→ settle 回注 → 守卫拦截 → accept ×2 →
//      natural 闭合（全程同一回合）
//   ③ 升级闭合（§6.3 三次拦截上限 + 问题包）——队长 4 次试图收尾：3 次拦截
//      期间队长 request_human 登记问题包（周期 open → 卡带 cycleRef 锚点引用；
//      会话级请求按会话活动任务自动绑定链——P1 Task 9 守卫接通后该链经
//      复审登记 source='leader'，其余无问题包链走 guard 兜底登记）→ 第 4 次
//      守卫放行为升级闭合 → guard 变体汇总卡 + 全链 escalated 登记 +
//      问题包引用（questionBundleRef = 锚点 rowid）；任务行保持 submitted
//   ⑤ 队长代问放行（P1 Task 9 守卫接通「队长主动升级」）——队长
//      request_human(relatedTaskId) 绑链代问用户 → 守卫复审承认该问题包
//      （判为已表态，登记 source='leader'）→ allow 自然闭合 → normal 汇总卡
//      上该链 verdict 如实标 escalated + questionBundleRef；任务行保持 submitted
//   ④ 恢复聚合闭合（§5.2 / C1 ④ 的 C2 收口）——挂起期 kill 队长 → 重启对账
//      （P1 机器收口在途链）→ 用户消息唤醒回落派发 → 队长重派新链（锚点追加 +
//      周期语境经 cycle-context 重建）→ 守卫拦截列出跨重启的已完链 → 队长
//      accept（已完链 + 新链）→ natural 闭合 + 汇总卡（中断链如实标 escalated）
//
// 夹具保真度（momo-test-rules）：与 cycle-sync-roundtrip.test.ts（C1）同款——
// 真实 RouterService / 桥 / runner / runTaskChatLoop 全链，「子进程」是收
// task-config 即在本进程跑真实回合的壳；mock 只落在 LLM provider（脚本轮 +
// 函数轮——守卫指令/注入标记解析出的真实 taskId 驱动 accept_task /
// wait_chains，跨模块 ID 契约与生产队长同源）、子进程壳与 process.send 桩。
// 周期簿记断言直查 messages 表（锚点 / 汇总卡），不经读侧转发。
//
// 红绿对照协议（Task 5 交付 ②）：本文件在 C2-T4 前基线（e5399a32——守卫已有、
// 汇总卡/问题包引用未落）上运行时，守卫 / wait_chains / 恢复机器照常走完，
// **汇总卡与问题包引用断言为断言级红**（cycle_summary 行不存在 / payload 无
// cycleRef）——T4 增量断言清单见各场景「T4 增量」注释。为此本文件不静态导入
// cycle-summary 模块（基线上不存在，静态导入会让整文件加载失败而非断言红）。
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
import { RouterService, __resetCycleInjectForTest } from '../../src/main/agent/router-service';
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
import {
  isChainEscalated,
  listCycleEscalations,
  guardInterceptCount,
  __resetCycleGuardForTest,
} from '../../src/main/agent/cycle-guard';
import { __resetCycleTimersForTest } from '../../src/main/agent/cycle-lifecycle';
import { reconcileDispatchTasksAtBoot } from '../../src/main/agent/dispatch-task-ledger';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { emitChildIpcMessage } from '../agent/child-ipc-sim';

const { runTaskChatLoop } = runtimeEntryMod;

// === 常量（与生产对齐） ===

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

/** 周期锚点行 body 载荷（无锚点 → null） */
function anchorPayload(): { cycleNo: number; taskIds: string[]; status: string } | null {
  const row = systemRows().find((r) => r.eventType === 'cycle_anchor');
  return row ? JSON.parse(row.body) : null;
}

/** 汇总卡行 body 载荷（无卡 → null——T4 增量断言的读面直查 messages） */
function summaryPayload(): {
  cycleNo: number;
  variant: string;
  verdicts: Array<{ taskId: string; outcome: string; note: string }>;
  conclusion: string;
  questionBundleRef?: number;
} | null {
  const row = systemRows().find((r) => r.eventType === 'cycle_summary');
  return row ? JSON.parse(row.body) : null;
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

/** 壳 child 的 kill 调用计数（壳内 kill 是 vi.fn——常驻/销毁断言源） */
function killCalls(child: ChildProcess): number {
  return (child.kill as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
}

/** PM 侧收到的守卫响应序列（decision 断言源——立即注入/拦截/放行的时间线） */
function guardDecisions(rigs: Array<{ sent: Array<Record<string, unknown>> }>): string[] {
  return rigs
    .flatMap((r) => r.sent.filter((m) => m?.type === 'cycle-guard-response'))
    .map((m) => String(m.decision));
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

/** 从守卫续跑指令解析「已提交待验收」链 taskId（生产队长的信息来源——
 *  指令由 buildGuardInstruction 逐链列出，跨模块 ID 契约） */
function guardSubmittedIds(msgs: ChatMsg[]): string[] {
  const guardMsg = [...msgs]
    .reverse()
    .find((m) => m.role === 'user' && m.content.includes('【回合结束守卫】'));
  if (!guardMsg) return [];
  return [...guardMsg.content.matchAll(/^- (\S+)（已提交待验收）/gm)].map((m) => m[1]!);
}

/** 从工具结果解析 injected 标记的被中断链 taskId（wait-chains 同款解析） */
function injectedChainIds(msgs: ChatMsg[]): string[] {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role !== 'tool') continue;
    try {
      const parsed = JSON.parse(m.content) as {
        status?: string;
        pendingChains?: Array<{ taskId: string }>;
      };
      if (parsed.status === 'injected' && parsed.pendingChains && parsed.pendingChains.length > 0) {
        return parsed.pendingChains.map((p) => p.taskId);
      }
    } catch {
      // 非 JSON 工具结果（真实回执等）——继续找 injected 标记
    }
  }
  return [];
}

/** 函数轮：按守卫指令逐链 accept_task（submitted → completed 两段式第二段） */
function acceptFromGuardRound(): RoundScript {
  return (msgs) => {
    const ids = guardSubmittedIds(msgs);
    if (ids.length === 0) {
      return [
        { type: 'text', content: '（守卫指令未见待验收链——兜底终文）' } as StreamDelta,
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

/** 函数轮：对 injected 标记的被中断链 wait_chains 恢复等待（T1 原语） */
function waitChainsRound(): RoundScript {
  return (msgs) => {
    const ids = injectedChainIds(msgs);
    if (ids.length === 0) {
      return [
        { type: 'text', content: '（未见 injected 标记——兜底终文）' } as StreamDelta,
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

/** 装配 LLM mock：PM 按脚本逐轮（脚本耗尽 → 终文兜底）；子 agent 按任务
 *  正文回执（可被闸门挂起/中止） */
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
  return { svc, pmRigs, subRigs };
}

// === 全局 beforeEach / afterEach ===

describe('周期收尾端到端回归锁（周期模型 C2，spec §6/§7）', () => {
  let exitSpy: MockInstance<typeof process.exit>;
  const originalSend = process.send;
  let svc: RouterService | null = null;

  beforeEach(() => {
    internalEvents.length = 0;
    childUpstream.length = 0;
    childMessageHandlers.clear();
    gateMatch = null;
    gatePromise = Promise.resolve();
    setupDb();
    __resetDispatchRegistryForTest();
    __clearLaneForTest();
    dispatchWaitMod.__resetBgStateForTest();
    dispatchWaitMod.__resetCycleStateForTest();
    __resetCycleGuardForTest();
    __resetCycleInjectForTest();
    __resetCycleTimersForTest();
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
    dispatchWaitMod.__resetCycleStateForTest();
    __resetCycleGuardForTest();
    __resetCycleInjectForTest();
    __resetCycleTimersForTest();
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('① 主链：3 链 settle → 守卫拦截 → 队长 accept×3 → natural 闭合 → normal 汇总卡 + 零独立唤醒', async () => {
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
      // 聚合轮终文（未表态）→ 守卫第 1 次拦截
      textRound('三链已交付，本回合收尾'),
      // 函数轮：按守卫指令逐链 accept_task（两段式第二段——验收归队长）
      acceptFromGuardRound(),
      // 终文 → 守卫复审通过 → natural 闭合 → allow
      textRound('全部验收完成，周期收尾'),
    ]);
    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '并行实现三个模块并验收',
      streamSessionId: 'ss-pm-close1',
    });

    // 3 链派出 + 全 settle + 队长聚合轮 + 拦截续跑 + 验收轮 + 终文放行
    await settleUntil(() => dispatchContents().length >= 3, '3 条 dispatch 事件发出');
    const chainIds = dispatchContents().map((c) => c.task_id as string);
    await settleUntil(
      () => chainIds.every((id) => dispatchRegistry.get(id)?.status === 'done'),
      '3 链全部 settle',
    );
    await settleUntil(() => pmChatCalls.length >= 2, '队长进入聚合轮');
    // 守卫拦截 → 指令立即注入（不走 8s 防抖——settleUntil 步进 20ms 内到达即证）
    await settleUntil(
      () =>
        pmChatCalls.length >= 3 &&
        pmChatCalls[2]!.some((m) => m.role === 'user' && m.content.includes('【回合结束守卫】')),
      '守卫拦截指令注入队长回合',
    );
    const interceptRound = pmChatCalls[2]!;
    // 指令逐链列出全部待验收链（submitted 三态之外的未决面）
    expect([...interceptRound.at(-1)!.content.matchAll(/^- (\S+)（已提交待验收）/gm)].map((m) => m[1]).sort()).toEqual(
      [...chainIds].sort(),
    );
    // 验收轮执行 accept_task → 终文 → 守卫复审 natural 闭合放行 → 回合 end(stop)
    await settleUntil(() => pmChatCalls.length >= 4, '队长进入验收后终文轮');
    await settleUntil(
      () =>
        childUpstream.some(
          (c) => c.type === 'end' && c.streamSessionId === 'ss-pm-close1' && c.finishReason === 'stop',
        ),
      '队长回合 end(stop)',
    );

    // 守卫响应时间线：intercept → allow（natural 闭合；无 escalated）
    expect(guardDecisions(rigs.pmRigs)).toEqual(['intercept', 'allow']);

    // 【T4 增量】normal 汇总卡落库：verdicts 三 accepted（与 lifecycle accept
    // 记录逐链一致——两处真相源对账）+ 总结论 + 无问题包引用（全 accepted）
    const sys = systemRows();
    expect(sys).toHaveLength(2); // 锚点 1 + 汇总卡 1（零系统刷屏行）
    expect(sys.filter((r) => r.eventType === 'cycle_anchor')).toHaveLength(1);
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
    // 守卫计数随闭合重置（spec §6.3 计数器口径）
    expect(guardInterceptCount(sessId, 1)).toBe(0);

    // 零独立唤醒：PM 侧 task-config 恰 1 条（首回合）；三子各恰 1 条（链回合）
    const pmTaskConfigs = rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent));
    expect(pmTaskConfigs).toHaveLength(1);
    for (const rig of rigs.subRigs) {
      if (sentTaskConfigs(rig.sent).length > 0) expect(sentTaskConfigs(rig.sent)).toHaveLength(1);
    }

    // 周期已闭合且无等待工作 → 队长按约销毁（非常驻）
    await settleUntil(() => killCalls(rigs.pmRigs[0]!.child) > 0, 'natural 闭合后队长销毁');
  });

  it('② 中断 + wait_chains 组合：注入方向修正 → 决策轮恢复等待 → settle 回注 → accept×2 → natural 闭合', async () => {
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
      // 决策轮（函数轮）：方向修正无需改链 → 对被中断的慢链 wait_chains 恢复等待
      waitChainsRound(),
      textRound('修正已知悉，链无需改动，结果已收齐'),
      acceptFromGuardRound(),
      textRound('两链验收完成，周期收尾'),
    ]);
    // 慢链闸门：B 链挂起，决策轮 wait_chains 注册等待后放行
    let releaseGate!: () => void;
    gatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    gateMatch = (content) => content.includes('慢链');

    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '并行两个模块',
      streamSessionId: 'ss-pm-close2',
    });
    await settleUntil(() => dispatchContents().length >= 2, '2 条 dispatch 事件发出');
    const chainA = dispatchContents()[0]!.task_id as string;
    const chainB = dispatchContents()[1]!.task_id as string;
    await settleUntil(() => dispatchRegistry.get(chainA)?.status === 'done', '快链 A settle');
    expect(dispatchRegistry.get(chainB)?.status).toBe('in_flight');
    expect(pmChatCalls).toHaveLength(1);

    // 挂起中用户方向性输入 → 8s 合批 → 注入中断 B 的等待批
    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '方向修正：FE 保持原方案即可',
      streamSessionId: 'ss-user-inject2',
    });
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);

    // 决策轮：A 真实回执 + B injected 标记 + 注入行在场 → wait_chains(B) 注册等待
    await settleUntil(() => pmChatCalls.length >= 2, '队长进入决策轮');
    const decisionRound = pmChatCalls[1]!;
    expect(
      decisionRound.some(
        (m) => m.role === 'user' && m.content.includes('[用户中途补充]') && m.content.includes('方向修正'),
      ),
    ).toBe(true);
    const decisionTools = decisionRound.filter((m) => m.role === 'tool');
    expect(decisionTools[0]!.content).toBe(completedToolResult(chainA, '回执:实现UI模块')); // 已 settle 链拿真实回执
    const injected = JSON.parse(decisionTools[1]!.content) as { status: string; pendingChains: Array<{ taskId: string }> };
    expect(injected.status).toBe('injected');
    expect(injected.pendingChains).toEqual([{ taskId: chainB, status: 'waiting' }]);

    // 放行慢链 → wait_chains 收割回执（恢复等待不重派——T1 原语）
    releaseGate();
    await settleUntil(() => dispatchRegistry.get(chainB)?.status === 'done', '慢链 B settle');
    await settleUntil(() => pmChatCalls.length >= 3, 'wait_chains 回注后进入终文轮');
    const waitTool = pmChatCalls[2]!.filter((m) => m.role === 'tool').at(-1)!;
    const waitResult = JSON.parse(waitTool.content) as {
      done: Array<{ taskId: string; status: string; body?: string }>;
    };
    expect(waitResult.done).toEqual([
      { taskId: chainB, status: 'completed', body: '回执:实现FE模块（慢链）', toolCallsUsed: expect.any(Number) },
    ]);

    // 守卫拦截 → 队长 accept×2 → natural 闭合
    await settleUntil(() => pmChatCalls.length >= 4, '守卫拦截后进入验收轮');
    await settleUntil(
      () =>
        childUpstream.some(
          (c) => c.type === 'end' && c.streamSessionId === 'ss-pm-close2' && c.finishReason === 'stop',
        ),
      '队长回合 end(stop)',
    );
    expect(guardDecisions(rigs.pmRigs)).toEqual(['intercept', 'allow']);

    // 【T4 增量】natural 闭合产 normal 卡：两链 accepted
    const sys = systemRows();
    expect(sys).toHaveLength(2);
    const summary = JSON.parse(sys.find((r) => r.eventType === 'cycle_summary')!.body) as {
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

  it('③ 升级闭合：3 次拦截 → 队长登记问题包（带 cycleRef）→ 第 4 次 escalated → guard 变体卡 + 全链 escalated', async () => {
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
      textRound('三链已交付，收尾'), // 守卫第 1 次拦截
      textRound('仍需用户确认验收口径，再收尾'), // 守卫第 2 次拦截
      // 登记问题包（周期 open → 卡带锚点引用）后再次试图收尾
      [
        {
          type: 'tool_use',
          toolCall: {
            id: 'c-rh',
            name: 'request_human',
            arguments: { kind: 'question', title: '三链验收口径需拍板', prompt: '按宽松口径验收还是严格口径返工？' },
          },
        } as StreamDelta,
        { type: 'done', finishReason: 'tool_use' } as StreamDelta,
      ],
      textRound('已登记问题包，等待用户答复'), // 守卫第 3 次拦截（计数满 3）
      textRound('再次收尾'), // 第 4 次查询 → 升级闭合（escalated 放行）
    ]);
    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '并行实现三个模块',
      streamSessionId: 'ss-pm-close3',
    });

    await settleUntil(() => dispatchContents().length >= 3, '3 条 dispatch 事件发出');
    const chainIds = dispatchContents().map((c) => c.task_id as string);
    await settleUntil(
      () => chainIds.every((id) => dispatchRegistry.get(id)?.status === 'done'),
      '3 链全部 settle',
    );
    await settleUntil(
      () =>
        childUpstream.some(
          (c) => c.type === 'end' && c.streamSessionId === 'ss-pm-close3' && c.finishReason === 'stop',
        ),
      '队长回合 end(stop)（升级闭合放行）',
    );

    // 守卫响应时间线：3 次拦截 + escalated（第 4 次查询计数已满）
    expect(guardDecisions(rigs.pmRigs)).toEqual(['intercept', 'intercept', 'intercept', 'escalated']);
    expect(pmChatCalls.length).toBe(6); // 派发轮 + 终文×2 + 问题包轮 + 终文×2

    // 【T4 增量】问题包卡带锚点引用（周期内 request_human → payload.cycleRef
    // + contextNote 前缀）——多问聚合的对账键与汇总卡 questionBundleRef 同源
    const questionRows = getDb()
      .prepare(`SELECT payload_json FROM human_requests WHERE session_id = ? AND kind = 'question'`)
      .all(sessId) as Array<{ payload_json: string | null }>;
    expect(questionRows).toHaveLength(1);
    const qPayload = JSON.parse(questionRows[0]!.payload_json ?? '{}') as {
      cycleRef?: { cycleNo: number; anchorRowId: number };
      contextNote?: string;
    };
    expect(qPayload.cycleRef).toEqual({ cycleNo: 1, anchorRowId: anchorRowId() });
    expect(qPayload.contextNote).toContain('周期 #1 收尾');

    // 全链 escalated 登记（升级闭合强制登记——周期视角合法终态）+ 任务行保持 submitted。
    // P1 Task 9 守卫接通后的登记面分两族：会话级 request_human 按会话活动任务
    // 自动绑定链（requestHumanFromAgent 既有语义——同毫秒派发时 reduce 取
    // 首条，绑定链以 human_requests.task_id 真实落行为准，不猜排序）——守卫
    // 复审承认并登记 source='leader'；其余无队长问题包的链走升级闭合的
    // source='guard' 登记路径（守卫拦截计数满的前置登记）
    const questionRow = getDb()
      .prepare(`SELECT task_id FROM human_requests WHERE session_id = ? AND kind = 'question'`)
      .get(sessId) as { task_id: string | null };
    expect(questionRow?.task_id).toBeTruthy();
    const leaderChain = questionRow.task_id!;
    expect(chainIds).toContain(leaderChain);
    for (const id of chainIds) {
      expect(isChainEscalated(id)).toBe(true);
      expect(getTask(id)!.status).toBe('submitted');
    }
    expect(listCycleEscalations(sessId, 1)).toHaveLength(3);

    // 【T4 增量】guard 变体汇总卡：verdicts 三 escalated + questionBundleRef 指锚点
    const sys = systemRows();
    expect(sys).toHaveLength(2);
    const summaryRow = sys.find((r) => r.eventType === 'cycle_summary');
    expect(summaryRow).toBeDefined();
    const summary = JSON.parse(summaryRow!.body) as {
      cycleNo: number;
      variant: string;
      verdicts: Array<{ taskId: string; outcome: string; note: string }>;
      conclusion: string;
      questionBundleRef?: number;
    };
    expect(summary.cycleNo).toBe(1);
    expect(summary.variant).toBe('guard');
    expect(summary.verdicts.map((v) => v.taskId).sort()).toEqual([...chainIds].sort());
    expect(summary.verdicts.every((v) => v.outcome === 'escalated')).toBe(true);
    const noteByTask = new Map(summary.verdicts.map((v) => [v.taskId, v.note] as const));
    expect(noteByTask.get(leaderChain)).toContain('队长已代问用户');
    for (const id of chainIds.filter((id) => id !== leaderChain)) {
      expect(noteByTask.get(id)).toContain('升级人工');
    }
    expect(summary.conclusion).toContain('升级闭合');
    expect(summary.questionBundleRef).toBe(anchorRowId());

    // 锚点 closed + 守卫计数重置
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'closed' });
    expect(guardInterceptCount(sessId, 1)).toBe(0);
  });

  it('⑤ 队长代问：request_human(relatedTaskId) 后守卫放行 → natural 闭合 → 该链 verdict escalated + questionBundleRef', async () => {
    installLlm([
      [
        {
          type: 'tool_use',
          toolCall: { id: 'c-ui', name: 'dispatch:ui', arguments: { task: '实现UI模块' } },
        },
        { type: 'done', finishReason: 'tool_use' },
      ],
      textRound('已交付，收尾'), // 守卫第 1 次拦截（submitted 未决）
      // 队长代问（P2 §5.3 + P1 Task 9）：request_human 绑 relatedTaskId（周期
      // open → 卡带 cycleRef 锚点引用；绑链 runId 恒不绑）。链 id 从守卫指令
      // 解析（acceptFromGuardRound 同款——生产队长的信息源是拦截指令逐链
      // 列出的真实 taskId，跨模块 ID 契约；不依赖测试闭包时序）
      (msgs) => {
        const ids = guardSubmittedIds(msgs);
        if (ids.length === 0) {
          return textRound('（守卫指令未见待验收链——兜底终文）');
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
      // 守卫复审：队长问题包在案（hasOpenLeaderQuestion 周期号一致 + 待答复）
      // → 判为已表态并登记 source='leader' → allow → natural 闭合
      textRound('已代问用户，等待答复后收尾'),
    ]);
    const rigs = mkCycleRigs();
    svc = rigs.svc;
    setBridgeRouter(svc);

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'inst-pm',
      body: '实现并汇报',
      streamSessionId: 'ss-pm-close5',
    });

    await settleUntil(() => dispatchContents().length >= 1, 'dispatch 事件发出');
    const chainId = dispatchContents()[0]!.task_id as string;
    await settleUntil(() => dispatchRegistry.get(chainId)?.status === 'done', '链 settle');
    await settleUntil(
      () =>
        childUpstream.some(
          (c) => c.type === 'end' && c.streamSessionId === 'ss-pm-close5' && c.finishReason === 'stop',
        ),
      '队长回合 end(stop)（守卫放行）',
    );

    // 守卫时间线：intercept → allow（代问登记 leader 问题包——非升级闭合路径）
    expect(guardDecisions(rigs.pmRigs)).toEqual(['intercept', 'allow']);

    // 问题包卡：绑链 task_id + payload.cycleRef 锚点引用（队长代问经真实
    // request_human 工具落 human_requests）
    const questionRows = getDb()
      .prepare(`SELECT task_id, payload_json FROM human_requests WHERE session_id = ? AND kind = 'question'`)
      .all(sessId) as Array<{ task_id: string | null; payload_json: string | null }>;
    expect(questionRows).toHaveLength(1);
    expect(questionRows[0]!.task_id).toBe(chainId);
    const qPayload = JSON.parse(questionRows[0]!.payload_json ?? '{}') as {
      cycleRef?: { cycleNo: number; anchorRowId: number };
    };
    expect(qPayload.cycleRef).toEqual({ cycleNo: 1, anchorRowId: anchorRowId() });

    // 守卫登记面：source='leader'、周期号一致（周期视角合法终态 waiting_user）
    const escalation = listCycleEscalations(sessId, 1).find((e) => e.taskId === chainId);
    expect(escalation).toMatchObject({ source: 'leader', cycleNo: 1 });

    // 周期自然闭合（natural——守卫通过而非升级闭合）：锚点 closed + 计数重置
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'closed' });
    expect(guardInterceptCount(sessId, 1)).toBe(0);

    // 汇总卡：normal 变体 + 该链 verdict escalated（队长登记的问题包）+
    // questionBundleRef 指锚点（问题卡对账键）
    const sys = systemRows();
    expect(sys).toHaveLength(2); // 锚点 1 + 汇总卡 1
    const summary = JSON.parse(sys.find((r) => r.eventType === 'cycle_summary')!.body) as {
      variant: string;
      verdicts: Array<{ taskId: string; outcome: string; note: string }>;
      questionBundleRef?: number;
    };
    expect(summary.variant).toBe('normal');
    expect(summary.verdicts).toEqual([
      expect.objectContaining({ taskId: chainId, outcome: 'escalated' }),
    ]);
    expect(summary.questionBundleRef).toBe(anchorRowId());

    // 任务行保持 submitted（验收结论归用户答复后处理——守卫只认问题包登记）
    expect(getTask(chainId)!.status).toBe('submitted');
  });

  it('④ 恢复：挂起期 kill 队长 → 重启对账 → 唤醒重派 → 守卫列出跨重启已完链 → accept 聚合 → natural 闭合', async () => {
    installLlm([
      [
        {
          type: 'tool_use',
          toolCall: { id: 'c-redo', name: 'dispatch:ui', arguments: { task: '重做中断链B' } },
        },
        { type: 'done', finishReason: 'tool_use' },
      ],
      textRound('重做链已交付，收尾'),
      acceptFromGuardRound(),
      textRound('跨重启链已验收，周期收尾'),
    ]);

    // 崩溃段宿主 = 纯记录壳（真实 runner + mock child——C1 ④ 范式）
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
    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);
    const pmTaskConfigs = rigs.pmRigs.flatMap((r) => sentTaskConfigs(r.sent));
    expect(pmTaskConfigs).toHaveLength(1); // 回落派发——消息不丢

    // 唤醒回合：重派新链 → 锚点追加 + 周期语境经 cycle-context 重建（全量快照）
    await settleUntil(() => dispatchContents().length >= 1, '重派链发出');
    const chainC = dispatchContents()[0]!.task_id as string;
    expect(anchorPayload()!.taskIds).toEqual(['T-rec-a', 'T-rec-b', chainC]);
    await settleUntil(() => dispatchRegistry.get(chainC)?.status === 'done', '重派链 settle');
    // 守卫拦截：跨重启的已完链 A（submitted）+ 新链 C 在指令中列出（B 已被对账
    // 收口为 in_progress——无 registry 条目，守卫按已表态处理）。指令注入
    // 唤醒回合的第 3 轮（轮 1 派发 / 轮 2 终文触发查询 / 轮 3 拦截续跑）
    await settleUntil(
      () =>
        pmChatCalls.length >= 3 &&
        pmChatCalls[2]!.some((m) => m.role === 'user' && m.content.includes('【回合结束守卫】')),
      '守卫拦截指令注入唤醒回合',
    );
    const guardIds = guardSubmittedIds(pmChatCalls[2]!).sort();
    expect(guardIds).toEqual(['T-rec-a', chainC].sort());
    // 队长 accept（A + C）→ natural 闭合
    await settleUntil(
      () =>
        childUpstream.some(
          (c) => c.type === 'end' && c.streamSessionId === 'ss-wake2' && c.finishReason === 'stop',
        ),
      '唤醒回合 end(stop)',
    );
    expect(guardDecisions(rigs.pmRigs)).toEqual(['intercept', 'allow']);

    // 已完链聚合闭合：锚点 closed + A/C completed（B 保持可续派 in_progress）
    expect(anchorPayload()).toMatchObject({ cycleNo: 1, status: 'closed' });
    expect(getTask('T-rec-a')!.status).toBe('completed');
    expect(getTask(chainC)!.status).toBe('completed');
    expect(getTask('T-rec-b')!.status).toBe('in_progress');

    //【T4 增量 + 终审 I-2】natural 卡：A/C accepted；中断链 B 未获验收结论 →
    // escalated 兜底如实标注，且兜底桶已同步登记 escalationRegistry（source=
    // 'close'）→ questionBundleRef 指锚点（verdicts 与登记面单点对齐）。系统行 =
    // 锚点 1 + 对账里程碑 1（【任务链中断】——重启对账的合法簿记，C1 ④ 已锁）
    // + 汇总卡 1
    const sys = systemRows();
    expect(sys).toHaveLength(3);
    expect(
      sys.some((r) => r.taskId === 'T-rec-b' && r.body.includes('【任务链中断】')),
    ).toBe(true);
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
  });
});
