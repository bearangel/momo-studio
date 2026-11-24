// electron/src/main/agent/dispatch-wait.ts
//
// PM 侧 dispatch 等待机器（Task 13 自 runtime-entry.ts 迁出）。
//
// executeDispatch：构建 dispatch 消息经内部事件桥发出（child IPC → 主进程
// RouterService.routeDispatch → sub-agent executeTask），并注册 pendingReplies
// 等待对应 task_id 的 task_reply；回执经反向链路回来——
//   sub runTaskChatLoop → sendTaskReplyEvent → RouterService.routeTaskReply
//   → AgentRunner.notifyTaskReply → child.send({type:'task-reply'})
//   → runtime-entry taskMessageListener → handleTaskReplyIpc → handleTaskReply
//   → resolve/reject pending promise。
//
// 渐进式超时：3 分钟 → 6 分钟两阶段；收到 in_progress 回执重置当前阶段。
// 周期语境（C1 Task 2，spec §5.1）：会话经主进程 cycle-context 通知入周期后，
// 同步 dispatch 等待不武装 stage 超时（持续到 settle / 周期事件）；非周期
// 语境（无锚点 / dispatch_bg）渐进超时原样。
// 挂起可中断（C1 Task 3，spec §5.3）：注入型 steer（injectKind 在场）经
// resolveCycleInject 把该流等待批 race resolve 为 injected 标记——等待被
// 中断、agent 循环下一轮 drain 注入内容后由队长自然决策。
//
// v2.8.0 Orchestration：新增 bg 句柄表（dispatch_bg 派发 / dispatch_gather 收割
// 的内存态，spec 2026-09-12 orchestration-primitives §4）——handleTaskReply
// 单点收口扩展：pendingReplies miss 后查 bgHandles 翻转句柄并唤醒 gather waiter。
//
// C2 Task 1（C1 终审 Important-1）：新增 wait_chains 恢复等待原语——注入中断
// 后对**既有链**按 taskId 恢复等待（复用 pendingReplies 注册表语义，settle 事件
// 本就 resolve 它）；决策轮期间已 settle 的链走子进程侧回执缓存立即返回
// （bgHandles 语义参照——迟到收割/B4(ii) 主进程补投的回合内替代路径，
// 零独立唤醒消息）。
//
// P1 Task 7（设计 2026-11-24 §6.5）：wait_chains 准入从「本流被中断的链」
// 扩为「本会话当前周期的链集」（cycleGuardScope 快照）——集外 / 已返回过 /
// 裁决等待中的链一律立即返回，绝不注册等待（挂住的等待只能靠硬超时解）；
// bgHandles 分支与 waitEntryFromBg 随 dispatch_bg 语义退出本执行体；
// completed 条目在返回值 notes 追加一行验收指引。
//
// P1 runtime（2026-11-24 单回合响应 §6.6）：executeFollowup 阻塞化——追问
// 先注册 waitForTaskReply 等待、后发送派发事件（与 executeDispatch 相同的
// 防竞态纪律），挂起到回复返回；回复经 replyToToolResult 作为工具结果回到
// 同一回合。v2.9 的 inFlightFollowups 独立在途集退役——在途判定改由
// pendingReplies 的存在性承载。

import {
  buildDispatchMessage,
  buildAbortDispatchMessage,
  parseTaskReply,
  type CycleGuardResponseDecision,
} from './dispatch';
import type { CycleReplayReceipt } from './dispatch';
import type { DispatchContent } from './dispatch';
import {
  sendDispatchEvent,
  sendAbortDispatchEvent,
  sendTaskReplyAckEvent,
  sendCycleGuardQueryEvent,
  hasChildIpcChannel,
} from './internal-event';
import type { RuntimeConfig } from './runtime-config';
import type { SubAgentRef } from './builtin-tools';
import { getDb } from '../storage/db';
import { randomUUID } from 'node:crypto';
import { rebuildSubConversation } from './sub-history-reconstructor';
import { appendFollowupQuestionRow } from './chain-writer';

/** 渐进式 dispatch 回复超时：第一阶段 3 分钟，第二阶段 6 分钟，合计 9 分钟 */
const DISPATCH_STAGE_TIMEOUTS_MS = [180_000, 360_000];
/** dispatch 总最大等待时间（所有阶段之和） */
const DISPATCH_TOTAL_TIMEOUT_MS = DISPATCH_STAGE_TIMEOUTS_MS.reduce((a, b) => a + b, 0);

// dev 行为日志开关（runtime-entry main() 按 devMode 同步开启）
let traceEnabled = false;

export function setDispatchTraceEnabled(enabled: boolean): void {
  traceEnabled = enabled;
}

function trace(event: string, fields?: Record<string, unknown>): void {
  if (!traceEnabled) return;
  const parts = fields
    ? ' ' + Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ')
    : '';
  process.stdout.write(`${event}${parts}\n`);
}

// === Dispatch：主 agent 等待子 agent 回执 ===

interface PendingReply {
  /**
   * 等待的返回值（DispatchReply，设计 2026-11-24 §6.2）：终态回执带真实状态，
   * 控制标记（injected / cycle_ended）也经它返回。只有超时与 abort 走 reject。
   */
  resolve: (value: DispatchReply) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  stage: number;
  subSlug: string;
  /**
   * 周期语境（C1 Task 2，spec §5.1）：携带本字段的等待不武装渐进式 stage
   * 超时——等待持续到 settle / 周期事件（cycle-inject / abort，Task 3/5 交付）。
   * 非周期语境（dispatch_bg、无锚点会话）保持 3/6min 渐进超时零变化。
   */
  cycleCtx?: { cycleNo: number };
  /**
   * 等待所属的 PM 流 id（C1 Task 3，spec §5.3）：executeDispatch 注册时的
   * pmStreamSessionId——cycle-inject 到达时按它定位「该流上的等待批」做
   * race resolve（只中断本流，他流等待不受扰）。缺省（旧调用形态）不可注入。
   */
  pmStream?: string;
  /**
   * minor-10：移除 abort 监听器的清理函数（保存在 entry 上便于 settle
   * 路径调用）——reply 到达 / 超时 reject / 自身 onAbort 时应移除
   * 外部 abortSignal 的 listener，防止信号到来时调用已经 settle 的
   * pending.onAbort 重复发 abort_dispatch 事件
   */
  abortCleanup?: () => void;
  /**
   * task_reply_ack 回执身份（spec 2026-10-13 §6.1）：该链 dispatch / abort_dispatch
   * 事件发出的会话与发送者快照（waitForTaskReply 注册时定格）——消费回执与
   * 派发事件同源，B2 桥身份绑定据此放行。
   */
  ackSessionId: string;
  ackAgentUserId: string;
}

/** pending dispatch 回执：task_id → 等待中的 Promise（主 agent 发出 dispatch 后注册） */
const pendingReplies = new Map<string, PendingReply>();

/**
 * 测试用：读取当前在册等待数（P1 Task 7 wait_chains 准入回归锁——「集外 /
 * 已返回过 / 裁决等待中的链一律立即返回、绝不注册等待」的不挂起断言）。
 */
export function __pendingWaitCountForTest(): number {
  return pendingReplies.size;
}

// === C2 Task 1：wait_chains 恢复等待的支持状态（C1 终审 Important-1） ===

/** 注入中断链在册记录（resolveCycleInject 写入）：taskId → 回执消费身份快照 */
interface InterruptedChainRecord {
  ackSessionId: string;
  ackAgentUserId: string;
}

/**
 * 被注入中断的链册（本 PM 流派发、等待曾被 resolveCycleInject 打断）：
 * **只保留作迟到终态回执入缓存的身份来源**（handleTaskReply 无等待者路径
 * 据此取与原 dispatch 注册同源的 ack 身份）。P1 Task 7（设计 §6.5）起不再
 * 是 wait_chains 的准入条件——准入改按周期链集判定，本册链与否与能否等待
 * 无关。生命周期与 pendingReplies 一致（runtime 子进程退出即失效；跨轮在途
 * 由主进程 DispatchRegistry 兜底）。
 */
const interruptedChains = new Map<string, InterruptedChainRecord>();

/**
 * 等待结果的状态空间：四个回执终态 + 两个控制标记（injected = 等待被注入打断，
 * cycle_ended = 周期被结束；它们不是回执，只出现在等待的返回值里）。
 * 与 dispatch.ts 的回执状态枚举同步：解析器若新增终态而这里没跟进，handleTaskReply
 * 构造 DispatchReply 处会编译失败——不会悄悄落进「未知状态」把等待挂到超时。
 */
export type ReplyStatus =
  'completed' | 'failed' | 'needs_input' | 'cancelled' | 'injected' | 'cycle_ended';

/**
 * 派发等待的返回值（设计 2026-11-24 §6.2）：终态回执与控制标记一律 resolve，
 * 成功 / 失败的映射由 replyToToolResult 在工具层完成。taskId 恒为 pendingReplies
 * 的键（handleTaskReply 取 reply.task_id；resolveCycleInject / resolveCycleEnded
 * 逐链取各自的键）——replyToToolResult 据此把验收附注内插成真实链 ID，否则队长
 * 拿到的是无法执行的 accept_task(taskId)。
 */
export interface DispatchReply {
  taskId: string;
  status: ReplyStatus;
  body: string;
  toolCallsUsed: number;
}

/**
 * 缓存回执（子进程侧，taskId 即表的键）：等待返回时写入，或无等待者匹配但属于
 * 本会话周期链集的终态回执写入；wait_chains 即时读取。实际只会存四个回执终态
 * （控制标记不进缓存，否则 wait_chains 会把标记当回执立即返回）；status 沿用
 * ReplyStatus 是为了不另起一套状态空间。
 */
export interface ChainReceipt {
  status: ReplyStatus;
  body: string;
  toolCallsUsed: number;
  /**
   * 消费确认身份：等待返回的回执取注册时的 entry（与派发事件同源）；无等待者
   * 匹配的周期链集回执留空串——那一刻没有可证明的身份来源。
   */
  ackSessionId: string;
  ackAgentUserId: string;
}

/** 缓存回执表：taskId → 终态回执（幂等可重复收割——与 bgHandles settled 语义同型） */
const chainReceipts = new Map<string, ChainReceipt>();

/** 读取缓存回执（wait_chains 准入与后续任务的周期同步消费）；无缓存返回 undefined */
export function getCachedReceipt(taskId: string): ChainReceipt | undefined {
  return chainReceipts.get(taskId);
}

/** 清除某链的缓存回执（重派同一链之前调用——避免新等待被旧回执短路） */
export function clearCachedReceipt(taskId: string): void {
  chainReceipts.delete(taskId);
}

/**
 * P1 Task 8（设计 2026-11-24 §6.7）：回合启动回执重放——把主进程
 * buildCycleTurnContext 构造的已有链回执灌入缓存（新队长回合的
 * wait_chains 命中即返，已出结果的链绝不空等）。生产调用链：
 * applyCycleCtxFromTaskConfig（runTaskChatLoop 首次 LLM 请求前）。
 * ack 身份留空串（重放时刻没有可证明的消费身份来源——与周期链集迟到回执
 * 入缓存同款语义）；**不发 ack**——队长尚未消费，发了会被主进程误标
 * delivered、结果反而丢失；真实消费发生在 wait_chains 收割缓存回执时，
 * 由该处按入缓存身份发（空串身份沿既有周期链集回执的消费确认语义）。
 * 逐条写入走 enforceWaitReceiptsCap（与 cacheChainReceipt 同一不变量）；
 * 同 taskId 重写即覆盖（以最新回执为准）。
 */
export function cacheReplayReceipts(receipts: CycleReplayReceipt[]): void {
  for (const r of receipts) {
    chainReceipts.set(r.taskId, {
      status: r.status,
      body: r.body,
      toolCallsUsed: r.toolCallsUsed,
      ackSessionId: '',
      ackAgentUserId: '',
    });
    enforceWaitReceiptsCap();
  }
}

/** wait_chains 单次入参链数上限（防滥用——与 BG_HANDLE_LIMIT 对齐） */
export const WAIT_CHAINS_LIMIT = 8;
/** 缓存回执保留上限（防长周期链回执无界累积——与 BG_SETTLED_CAP 同语义） */
export const WAIT_RECEIPTS_CAP = 32;

/** 缓存回执超限驱逐：按 Map 插入序删最旧（与 enforceSettledCap 同不变量维护方式） */
function enforceWaitReceiptsCap(): void {
  if (chainReceipts.size <= WAIT_RECEIPTS_CAP) return;
  const oldest = chainReceipts.keys().next();
  if (!oldest.done) chainReceipts.delete(oldest.value);
}

/**
 * 回执入缓存的唯一写入口（等待返回 / 迟到的中断链回执 / 周期链集回执三处共用）：
 * 每次写入后维持容量上限；同 taskId 重写即覆盖（以最新回执为准）。
 */
function cacheChainReceipt(
  taskId: string,
  reply: DispatchReply,
  ackSessionId: string,
  ackAgentUserId: string,
): void {
  chainReceipts.set(taskId, {
    status: reply.status,
    body: reply.body,
    toolCallsUsed: reply.toolCallsUsed,
    ackSessionId,
    ackAgentUserId,
  });
  enforceWaitReceiptsCap();
}

// === 周期语境（C1 Task 2，spec §5.1）：会话 → 周期子进程内存表 ===

/** 周期语境条目：cycleNo + 链集快照（C2 Task 3——cycle-context 通知携带） */
interface CycleSessionEntry {
  cycleNo: number;
  taskIds: string[];
}

/**
 * 周期语境会话表：主进程锚点通知（routeDispatch 落锚点后经 cycle-context IPC
 * 下发）维护。后续该会话的 executeDispatch 注册即携带 cycleCtx（stage 超时
 * 不武装）；C2 Task 3 起链集快照随通知携带（锚点建立=[新链] / 追加=全量
 * 快照幂等替换），回合结束守卫的本地门控与查询载荷据此（主进程以锚点为
 * 权威，快照用于双源对账）。进程级生命周期与 pendingReplies 一致（runtime
 * 子进程退出即失效，周期闭合清理由 endCycle 交付）。
 */
const cycleSessions = new Map<string, CycleSessionEntry>();

/**
 * 应用周期语境（cycle-context IPC 消费）：
 *  1) 记录会话 → {cycleNo, taskIds}（幂等——重复通知同值 no-op；taskIds
 *     缺席时保留既有快照，兼容 C1 两参通知形态）
 *  2) 该会话已注册且尚未携带 cycleCtx 的 pending 立即 disarm——首批判的注册
 *     先于主进程锚点落库（注册→发送→routeDispatch 落锚点→通知回程的时序），
 *     通知到达时扫描补挂，覆盖同批并行成员
 */
export function applyCycleContext(sessionId: string, cycleNo: number, taskIds?: string[]): void {
  const prev = cycleSessions.get(sessionId);
  cycleSessions.set(sessionId, {
    cycleNo,
    taskIds: taskIds ?? prev?.taskIds ?? [],
  });
  for (const pending of pendingReplies.values()) {
    if (pending.ackSessionId === sessionId && pending.cycleCtx === undefined) {
      pending.cycleCtx = { cycleNo };
      clearTimeout(pending.timer);
    }
  }
}

/** 查询会话当前周期语境（doExecuteTool 派发分支消费——无周期返回 undefined） */
export function sessionCycleCtx(sessionId: string | undefined): { cycleNo: number } | undefined {
  if (!sessionId) return undefined;
  const entry = cycleSessions.get(sessionId);
  return entry === undefined ? undefined : { cycleNo: entry.cycleNo };
}

/**
 * 守卫门控面（C2 Task 3）：会话周期语境 + 链集快照。runChatLoop 回合末守卫
 * 的本地门控（链集非空才查询——空集 = 通知丢失的降级态，守卫 fail-open
 * 不触发）与查询载荷（task_ids 字段）。
 */
export function cycleGuardScope(sessionId: string): { cycleNo: number; taskIds: string[] } | undefined {
  const entry = cycleSessions.get(sessionId);
  return entry === undefined ? undefined : { cycleNo: entry.cycleNo, taskIds: [...entry.taskIds] };
}

/**
 * taskId 是否属于任一会话的当前周期链集（无等待者匹配的终态回执进缓存的准入判定
 * ——设计 §6.5 / §6.7）。只认仍在周期语境表里的会话：周期闭合即不再准入。
 */
function inCycleTaskIds(taskId: string): boolean {
  for (const entry of cycleSessions.values()) {
    if (entry.taskIds.includes(taskId)) return true;
  }
  return false;
}

/**
 * 消费主进程下发的 cycle-context IPC 消息（AgentRunner.notifyCycleContext →
 * child.send）：形状校验后转 applyCycleContext；非法载荷静默忽略不抛
 * （宁少周期不可断会话——等待退回既有超时语义，绝不崩 runtime）。
 * cycleNo 收紧 Number.isFinite——NaN/Infinity 是 number 但不是合法周期号
 * （T2 评审 minor：防畸形载荷把 NaN 灌进 cycleSessions 污染后续匹配）。
 * C2 Task 3：可选 task_ids（链集快照）——非数组成员静默剔除，整体非数组
 * 按缺席处理（保留旧快照）。
 */
export function handleCycleContextIpc(msg: unknown): void {
  if (typeof msg !== 'object' || msg === null) return;
  const m = msg as { type?: string; sessionId?: unknown; cycleNo?: unknown; taskIds?: unknown };
  if (m.type !== 'cycle-context') return;
  if (
    typeof m.sessionId !== 'string' ||
    typeof m.cycleNo !== 'number' ||
    !Number.isFinite(m.cycleNo)
  ) {
    return;
  }
  const taskIds = Array.isArray(m.taskIds)
    ? m.taskIds.filter((t): t is string => typeof t === 'string')
    : undefined;
  applyCycleContext(m.sessionId, m.cycleNo, taskIds);
}

/** 测试用：清空周期语境会话表（用例隔离——与 __resetBgStateForTest 同批次调用）。
 * C1 Task 3 起一并清空 pendingReplies（注入解析的等待账本——残留跨用例会污染
 * 后续注入快照；清前逐条 clearTimeout，防 fake/real 切换后孤儿计时器触发 reject）。
 * C2 Task 1 起一并清空 wait_chains 支持状态（中断链册 + 缓存回执表）；
 * C2 Task 3 起一并清空守卫等待者（同批 clearTimeout） */
export function __resetCycleStateForTest(): void {
  cycleSessions.clear();
  for (const pending of pendingReplies.values()) {
    clearTimeout(pending.timer);
    pending.abortCleanup?.();
  }
  pendingReplies.clear();
  interruptedChains.clear();
  chainReceipts.clear();
  for (const waiter of guardWaiters.values()) clearTimeout(waiter.timer);
  guardWaiters.clear();
}

// === C1 Task 3：cycle-inject 注入解析（spec §5.3，裁定 1「注入=可中断等待」） ===

/** injected result 的被中断链快照（Interfaces 契约：{taskId, status}） */
export interface InjectedChainSnapshot {
  taskId: string;
  status: string;
}

/**
 * 注入解析：把指定 PM 流上挂起中的全部 pending dispatch 等待 race resolve 为
 * injected 标记（非 reject——工具正常回填，allSettled 并行段不进中断分支），
 * agent 循环下一轮 drain pendingSteers 后由队长自然决策（可再派发继续等待）。
 * 不造「挂起体内嵌 LLM 调用」的特殊机器——复用自然循环。
 *
 * 匹配键 = PendingReply.pmStream（executeDispatch 注册时的 PM 当前流 id）：
 * 只中断本流的等待批，他流 / 无主等待不受扰；已 settle 的链天然不在
 * pendingReplies——pendingChains 只含被中断的等待中链。
 *
 * 注入不消费回执、不发 ack——主进程链态（registry / 账本）不受影响；settle
 * 后到的回执走 handleTaskReply 迟到 warn 路径，由主进程注册表兜底收割
 * （B4(ii) 链复用补投 + PM idle 自动送达，既有机器）。
 *
 * @param note 注入摘要（runtime-entry 按 injectKind + steer 内容构造）
 * @returns 被中断的链快照（空数组 = 本流无挂起等待——退化为纯 pendingSteers 排队）
 */
export function resolveCycleInject(
  streamSessionId: string,
  note: string,
): InjectedChainSnapshot[] {
  const hit: Array<{ taskId: string; pending: PendingReply }> = [];
  for (const [taskId, pending] of pendingReplies) {
    if (pending.pmStream === streamSessionId) hit.push({ taskId, pending });
  }
  if (hit.length === 0) return [];
  const pendingChains: InjectedChainSnapshot[] = hit.map(({ taskId }) => ({
    taskId,
    status: 'waiting',
  }));
  const body = JSON.stringify({ status: 'injected', pendingChains, note });
  for (const { taskId, pending } of hit) {
    // C2 Task 1：被中断链入册（ack 身份快照取自原注册 entry）——决策轮期间
    // settle 的迟到终态回执据此进 chainReceipts 缓存（handleTaskReply 迟到
    // 路径），wait_chains 恢复等待时立即返回；同一链再次被中断则重写同键。
    interruptedChains.set(taskId, {
      ackSessionId: pending.ackSessionId,
      ackAgentUserId: pending.ackAgentUserId,
    });
    pending.abortCleanup?.();
    clearTimeout(pending.timer);
    pendingReplies.delete(taskId);
    // 控制标记不是回执：不进回执缓存、不发 ack（ack 由终态回执到达时的 handleTaskReply 发）
    pending.resolve({ taskId, status: 'injected', body, toolCallsUsed: 0 });
  }
  return pendingChains;
}

// === C1 Task 5：周期中止解析 + 周期语境闭合（spec §5.4） ===

/**
 * 周期中止解析（endCycle 的子进程半边）：把指定 PM 流上挂起中的全部 pending
 * dispatch 等待 race resolve 为 cycle_ended 标记（与 resolveCycleInject 同构——
 * 非 reject，工具正常回填，allSettled 并行段不进中断分支）。队长回合因此从
 * 挂起进入聚合（部分结果语境）；周期结束说明经 pendingSteers drain 进入下一轮
 * 上下文（steer 载荷与解析同批到达）。
 *
 * 匹配键 = PendingReply.pmStream（只中断本流等待批）。不消费回执、不发 ack——
 * 主进程链态（registry / 账本）由 endCycle 主进程半边（族三件套）收口。
 *
 * @returns 被回填的链 taskId 清单（空数组 = 本流无挂起等待）
 */
export function resolveCycleEnded(streamSessionId: string, reason: 'user' | 'timeout'): string[] {
  const hit: Array<{ taskId: string; pending: PendingReply }> = [];
  for (const [taskId, pending] of pendingReplies) {
    if (pending.pmStream === streamSessionId) hit.push({ taskId, pending });
  }
  if (hit.length === 0) return [];
  const body = JSON.stringify({ status: 'cycle_ended', reason });
  const interrupted: string[] = [];
  for (const { taskId, pending } of hit) {
    pending.abortCleanup?.();
    clearTimeout(pending.timer);
    pendingReplies.delete(taskId);
    // 与 resolveCycleInject 同纪律：控制标记不进回执缓存、不发 ack
    pending.resolve({ taskId, status: 'cycle_ended', body, toolCallsUsed: 0 });
    interrupted.push(taskId);
  }
  return interrupted;
}

/**
 * 周期语境闭合（cycle-closed IPC 消费）：从周期会话表移除该会话——后续
 * executeDispatch 解析 sessionCycleCtx 为 undefined，恢复既有渐进式 stage
 * 超时语义（T2 评审 Important 门禁项：endCycle 必须清子进程 cycleSessions）。
 * 仅当记录的 cycleNo 一致时清除——迟到的旧周期闭合不清掉新周期语境。
 */
export function applyCycleClosed(sessionId: string, cycleNo: number): void {
  const entry = cycleSessions.get(sessionId);
  if (entry !== undefined && entry.cycleNo === cycleNo) cycleSessions.delete(sessionId);
}

/**
 * 消费主进程下发的 cycle-closed IPC 消息（AgentRunner.notifyCycleClosed →
 * child.send）：形状校验后转 applyCycleClosed；非法载荷静默忽略不抛
 * （与 handleCycleContextIpc 同纪律——宁少周期不可断会话）。
 */
export function handleCycleClosedIpc(msg: unknown): void {
  if (typeof msg !== 'object' || msg === null) return;
  const m = msg as { type?: string; sessionId?: unknown; cycleNo?: unknown };
  if (m.type !== 'cycle-closed') return;
  // cycleNo 收紧 Number.isFinite（与 handleCycleContextIpc 同纪律——NaN 非合法周期号）
  if (
    typeof m.sessionId !== 'string' ||
    typeof m.cycleNo !== 'number' ||
    !Number.isFinite(m.cycleNo)
  ) {
    return;
  }
  applyCycleClosed(m.sessionId, m.cycleNo);
}

// === C2 Task 3：回合结束守卫——子进程同步等待面（waitForTaskReply 同款范式） ===

/** 守卫裁决结果：decision 三值 + intercept 附续跑指令（立即进回合上下文，不排队） */
export interface CycleGuardDecision {
  decision: CycleGuardResponseDecision;
  instruction?: string;
  /** 非 query 通道得出的放行（发送通道缺失 / 响应超时 / 陈旧周期响应）——日志可辨 */
  degraded?: boolean;
}

/** 守卫响应超时（主进程不可达 / 判定故障）：fail-open 放行——守卫是收尾增强，不楔死回合 */
export const GUARD_QUERY_TIMEOUT_MS = 5_000;

interface GuardWaiter {
  cycleNo: number;
  resolve: (decision: CycleGuardDecision) => void;
  timer: NodeJS.Timeout;
}

/** 守卫等待者：sessionId 单飞（一会话至多一个进行中回合终局查询） */
const guardWaiters = new Map<string, GuardWaiter>();

/**
 * 发送守卫查询并同步等待裁决（runChatLoop 回合末 / runTaskChatLoop 错误路径
 * 消费）。协议：cycle-guard-query 内部事件（载荷 = 周期语境快照）→ 主进程
 * routeCycleGuardQuery 判定 → AgentRunner.notifyCycleGuardResponse → 本模块
 * handleCycleGuardResponseIpc resolve。等待纪律：
 *   - 通道缺失（宿主进程非 runtime 子进程）→ 立即 allow 降级（零行为变化）
 *   - 5s 超时 → allow 降级（主进程故障不楔死回合——fail-open）
 *   - 响应 cycleNo 与查询错位（周期已翻新的迟到响应）→ 丢弃不消费，等待者
 *     继续等本周期响应（handleCycleGuardResponseIpc 加固②）
 */
export function waitForCycleGuardDecision(
  sessionId: string,
  scope: { cycleNo: number; taskIds: string[] },
  config: RuntimeConfig,
): Promise<CycleGuardDecision> {
  if (!hasChildIpcChannel()) {
    return Promise.resolve({ decision: 'allow', degraded: true });
  }
  const prev = guardWaiters.get(sessionId);
  if (prev) {
    // 上一查询未收口（理论竞态）：清掉旧等待按 allow 降级，本查询接管
    clearTimeout(prev.timer);
    guardWaiters.delete(sessionId);
    prev.resolve({ decision: 'allow', degraded: true });
  }
  return new Promise<CycleGuardDecision>((resolve) => {
    const timer = setTimeout(() => {
      const w = guardWaiters.get(sessionId);
      if (w) guardWaiters.delete(sessionId);
      resolve({ decision: 'allow', degraded: true });
    }, GUARD_QUERY_TIMEOUT_MS);
    timer.unref?.();
    guardWaiters.set(sessionId, { cycleNo: scope.cycleNo, resolve, timer });
    sendCycleGuardQueryEvent(sessionId, config.agentUserId, {
      session_id: sessionId,
      cycle_no: scope.cycleNo,
      task_ids: scope.taskIds,
    });
  });
}

/**
 * 消费主进程下发的 cycle-guard-response IPC 消息（AgentRunner.
 * notifyCycleGuardResponse → child.send）：形状校验后 resolve 匹配的守卫
 * 等待者（sessionId 命中 + cycleNo 一致）。非法载荷静默忽略（等待者由超时
 * 兜底）。周期号错位（周期翻新后的迟到响应）→ **丢弃且不 resolve 当前
 * 等待者**（T3 评审加固②）：当前等待者仍在等自己周期的裁决，误 resolve
 * 会让新周期的守卫被旧响应短路——丢弃后由本周期响应或 5s 超时收口。
 */
export function handleCycleGuardResponseIpc(msg: unknown): void {
  if (typeof msg !== 'object' || msg === null) return;
  const m = msg as {
    type?: string;
    sessionId?: unknown;
    cycleNo?: unknown;
    decision?: unknown;
    instruction?: unknown;
  };
  if (m.type !== 'cycle-guard-response') return;
  if (
    typeof m.sessionId !== 'string' ||
    typeof m.cycleNo !== 'number' ||
    !Number.isFinite(m.cycleNo) ||
    (m.decision !== 'allow' && m.decision !== 'intercept' && m.decision !== 'escalated')
  ) {
    return;
  }
  const waiter = guardWaiters.get(m.sessionId);
  if (!waiter) return;
  if (waiter.cycleNo !== m.cycleNo) {
    trace('守卫响应周期号错位，丢弃迟到响应（不 resolve 当前等待者）', {
      sessionId: m.sessionId,
      waiterCycleNo: waiter.cycleNo,
      responseCycleNo: m.cycleNo,
    });
    return;
  }
  guardWaiters.delete(m.sessionId);
  clearTimeout(waiter.timer);
  waiter.resolve({
    decision: m.decision,
    ...(typeof m.instruction === 'string' ? { instruction: m.instruction } : {}),
  });
}

// === v2.8.0 Orchestration：bg 句柄表（异步 dispatch 族，spec §4.1） ===

/** 后台 dispatch 句柄：dispatch_bg 派发后立即返回，句柄留在本表；handleTaskReply 单点翻转 done，dispatch_gather 幂等读取（T4 落地执行体） */
export interface BgHandle {
  slug: string;
  status: 'in_flight' | 'done' | 'cancelled';
  startedAt: number;
  /**
   * 子 agent 流 id（dispatch_bg 派发时存入）。dispatch_cancel 发 abort_dispatch
   * 的定位键——routeAbortDispatch 以它匹配 runner 活跃流，缺字段即整包丢弃。
   */
  subStreamSessionId?: string;
  /** settle 后填充（翻转 done 时写入；cancelled 态保持 undefined——迟到 body 被忽略） */
  body?: string;
  toolCallsUsed?: number;
  completedAt?: number;
  /**
   * 子任务结局（F2 状态回链）：翻转 done 时按 reply.status 记录——completed /
   * failed（needs_input 归 failed，与同步 pending 路径 reject 语义一致）。
   * cancelled 态不设。BgHandle 无 failed 态（spec §4.1 三值枚举），失败事实靠本字段
   * 传递——gather 回链 dispatch chip 终态时据此区分 ✅/❌，避免失败子任务被显示为完成。
   */
  outcome?: 'completed' | 'failed';
  /**
   * task_reply_ack 回执身份（spec 2026-10-13 §6.1）：dispatch_bg 派发时快照——
   * 翻转 done 即回执主进程置 delivered。可选：仅测试种子 / 旧句柄缺省（缺省不发 ack）。
   */
  ackSessionId?: string;
  ackAgentUserId?: string;
}

/** 同 PM 在途 bg 句柄上限（spec §4.2：在途数 ≥ 8 → 工具报错含清单；T4 executeDispatchBg 强制） */
export const BG_HANDLE_LIMIT = 8;

/**
 * settled（done/cancelled）句柄保留上限（审查 C2）。设计意图上句柄 settle 后
 * 保留在表内「可再 gather」（幂等收割）；但长会话反复 dispatch_bg 会让 settled
 * 句柄（含 body）无界累积、内存单调涨——超限时按 Map 插入序驱逐最旧 settled，
 * in-flight 永不驱逐（在途上限 BG_HANDLE_LIMIT=8 语义不变）。被驱逐的旧句柄
 * 再 gather / status → not_found（与 runtime 重启后句柄不跨重启的既有语义一致）。
 */
export const BG_SETTLED_CAP = 32;

/** bg 句柄表：taskId → 句柄。生产写入口是 T4 executeDispatchBg（注册 in_flight）与 dispatch_cancel（标 cancelled） */
const bgHandles = new Map<string, BgHandle>();

/** gather 等待者：taskId → 等待翻转的回调集合（spec §4.2 实现裁定——独立于 pendingReplies 键空间，taskId 语义已被 bgHandles 占有） */
const gatherWaiters = new Map<string, Set<(h: BgHandle) => void>>();

/** 查询某后台任务的句柄（dispatch_status / dispatch_gather / UI 消费；幂等读不删句柄——settled 超过 BG_SETTLED_CAP 被驱逐后返回 undefined） */
export function getBgHandle(taskId: string): BgHandle | undefined {
  return bgHandles.get(taskId);
}

/**
 * settled 句柄驱逐（审查 C2）：settled 数超 BG_SETTLED_CAP 时按 Map 插入序删
 * 最旧 settled。每次 settle 至多让超限 +1，故每次只删一个即可维持不变量；
 * in_flight 条目跳过（在途语义不受影响）。全部 settle 写入口（handleTaskReply
 * 翻 done / executeCancel 标 cancelled / 测试种子注入）统一调用。
 */
function enforceSettledCap(): void {
  let settledCount = 0;
  for (const h of bgHandles.values()) {
    if (h.status !== 'in_flight') settledCount++;
  }
  if (settledCount <= BG_SETTLED_CAP) return;
  for (const [taskId, h] of bgHandles) {
    if (h.status !== 'in_flight') {
      bgHandles.delete(taskId);
      return;
    }
  }
}

/** 列出全部 in_flight 后台句柄（T4 上限报错清单 + UI 消费） */
export function listInFlightBg(): Array<{ taskId: string; slug: string; startedAt: number }> {
  const out: Array<{ taskId: string; slug: string; startedAt: number }> = [];
  for (const [taskId, h] of bgHandles) {
    if (h.status === 'in_flight') out.push({ taskId, slug: h.slug, startedAt: h.startedAt });
  }
  return out;
}

/**
 * 注册 gather 等待者：句柄翻转 done 时被唤醒（收到更新后的句柄）。
 * 返回清理函数——gather 超时路径调用以移除 waiter（spec 状态表：句柄保留、waiter 清理）。
 * T4 dispatch_gather 消费；本模块内仅 handleTaskReply bg 分支唤醒。
 */
export function addGatherWaiter(taskId: string, waiter: (h: BgHandle) => void): () => void {
  let set = gatherWaiters.get(taskId);
  if (!set) {
    set = new Set();
    gatherWaiters.set(taskId, set);
  }
  set.add(waiter);
  return () => {
    const s = gatherWaiters.get(taskId);
    if (!s) return;
    s.delete(waiter);
    if (s.size === 0) gatherWaiters.delete(taskId);
  };
}

/** 翻转后唤醒该 taskId 的全部 gather waiter（一次性排空——waiter 是 resolve 回调，唤醒即消费，重复 reply 不重复唤醒） */
function wakeGatherWaiters(taskId: string, handle: BgHandle): void {
  const waiters = gatherWaiters.get(taskId);
  if (!waiters) return;
  gatherWaiters.delete(taskId);
  for (const w of waiters) w(handle);
}

// 测试缝（照 memory/index.ts __setMemoryProviderForTest 先例）：T4 executeDispatchBg
// 落地前，测试经 seed 直接注入句柄驱动 handleTaskReply 的 bg 分支；生产代码不经此
// 路径写表（正式写入口是 executeDispatchBg / dispatch_cancel）。

/** 测试用：注入一个 bg 句柄（形态由调用方完全控制） */
export function __seedBgHandleForTest(taskId: string, handle: BgHandle): void {
  bgHandles.set(taskId, handle);
  // 种子直接注入 settled 态也要维持上限不变量（与生产 settle 路径同一约束）
  enforceSettledCap();
}

/** 测试用：清空句柄表 + waiter 表（用例隔离） */
export function __resetBgStateForTest(): void {
  bgHandles.clear();
  gatherWaiters.clear();
}

/**
 * 会话边界判定（spec §4.7 会话语义的执行时修正，2026-09-07 主机报告）：
 * dispatch 快照是实例级（跨该实例所有 leader 会话的并集，spawn 时定型），
 * 但 dispatch 只在「当前会话」内合法——单成员快速会话中即使带着工具也不得委派。
 *
 * 返回「当前会话成员 ∩ config.subAgents」；任一条件不满足（会话不存在 /
 * 有效成员 ≤ 1 / 自己非成员或非 leader）返回 null。
 * 消费方：executeDispatch 执行校验（assertSessionDispatchAllowed）+
 * runChatLoop 工具暴露面过滤（二段修复：不满足时工具与教学 prompt 根本不注入）。
 */
export function getSessionDispatchScope(
  executionSessionId: string | undefined,
  config: RuntimeConfig,
): SubAgentRef[] | null {
  if (!executionSessionId) return null;
  let rows: Array<{ instance_id: string; is_leader: number }>;
  try {
    rows = getDb()
      .prepare('SELECT instance_id, is_leader FROM session_members WHERE session_id = ?')
      .all(executionSessionId) as Array<{ instance_id: string; is_leader: number }>;
  } catch {
    // DB 不可用 / 表缺失（如测试空库）——保守视为无委派能力，不阻塞 chat loop
    return null;
  }
  if (rows.length <= 1) return null;
  const me = rows.find((r) => r.instance_id === config.agentAssignmentId);
  if (!me || me.is_leader !== 1) return null;
  const memberIds = new Set(rows.map((r) => r.instance_id));
  return config.subAgents.filter((s) => memberIds.has(s.assignmentId));
}

/**
 * executeDispatch 入口的会话边界校验（深度防御——暴露面过滤之外的最终防线）。
 */
function assertSessionDispatchAllowed(
  executionSessionId: string | undefined,
  config: RuntimeConfig,
  targetAssignmentId: string,
): void {
  const scoped = getSessionDispatchScope(executionSessionId, config);
  if (!scoped) {
    throw new Error('当前会话不支持委派（单成员会话或你不是该会话 leader）——请直接自行完成任务');
  }
  if (!scoped.some((s) => s.assignmentId === targetAssignmentId)) {
    throw new Error('目标 agent 不是当前会话成员，不能跨会话委派');
  }
}

/** dispatchOnce 选项：同步 executeDispatch / 异步 executeDispatchBg（T4）共用的派发参数 */
interface DispatchOnceOpts {
  /** 子 agent 自身流 id（写入 dispatch 消息 sub_stream_session_id，P0-7） */
  subStreamSessionId?: string;
  /** PM 自身流 id（写入 tool_stream_session_id，子行 parentStreamSessionId 来源） */
  pmStreamSessionId?: string;
  /** PM 当前执行的会话——dispatch/abort 内部事件发往它（P0-8） */
  executionSessionId?: string;
  /** dev 行为日志标签（同步路径沿用 '→ dispatch' 零变化；bg 路径 '→ dispatch_bg'） */
  traceLabel?: string;
  /** 泳道/看板短标题（P3 §6.2）——dispatch 工具 title? 实参，随 content 透传 */
  title?: string;
  /**
   * 消息构建后、发送前的同步回调：注册各自等待态（同步注册 pendingReplies /
   * bg 注册 bgHandles）——维持「先注册后发送」防竞态纪律，子 agent 极快回执
   * 时 reply 不因注册迟到而丢失。
   */
  onBuilt?: (taskId: string, sub: SubAgentRef) => void;
}

/**
 * 派发内部共用（T4 抽出）：定位子 agent → 会话边界校验 → 构建 dispatch 消息 →
 * （onBuilt 注册等待态）→ 经内部事件桥发出。同步 executeDispatch 与异步
 * executeDispatchBg 共用；返回 taskId（buildDispatchMessage 单点生成的链 ID）。
 */
function dispatchOnce(
  subSlug: string,
  task: string,
  config: RuntimeConfig,
  opts: DispatchOnceOpts,
): { taskId: string; sub: SubAgentRef } {
  const sub = config.subAgents.find((s) => s.slug === subSlug);
  if (!sub) throw new Error(`未知子 agent: ${subSlug}`);

  // 会话边界（拒绝时 throw → 工具错误返回 LLM，不发事件不注册等待态）
  assertSessionDispatchAllowed(opts.executionSessionId, config, sub.assignmentId);

  if (opts.traceLabel !== undefined) {
    trace(opts.traceLabel, { target: subSlug, task: `${task.length}字` });
  }

  // v2（Task 10）：from/to 均为 assignmentId——RouterService 直接以此定位 runner。
  // 子任务预算不在此写入（2026-11-22 起一律跟随用户预设，见 buildDispatchMessage）。
  const dispatch = buildDispatchMessage({
    body: task,
    fromAssignmentId: config.agentAssignmentId,
    toAssignmentId: sub.assignmentId,
    deadlineMs: DISPATCH_TOTAL_TIMEOUT_MS,
    toolStreamSessionId: opts.pmStreamSessionId,
    subStreamSessionId: opts.subStreamSessionId,
    ...(opts.title !== undefined ? { title: opts.title } : {}),
  });

  opts.onBuilt?.(dispatch.content.task_id, sub);

  // sender 携带 agent 本地身份 agentUserId（Task 10）。展开 DispatchContent 为
  // 匿名对象类型以满足内部事件协议的 Record<string, unknown> 索引签名。
  sendDispatchEvent(opts.executionSessionId ?? '', config.agentUserId, { ...dispatch.content });
  return { taskId: dispatch.content.task_id, sub };
}

/**
 * 注册 pendingReplies 等待 task_reply（executeDispatch / executeFollowup 共用
 * 等待封装，v2.8.0 T6 抽出——两执行体的渐进式超时与 abort 清理语义完全一致）。
 *
 * 防竞态纪律：本函数必须同步调用于 dispatch 事件发送**之前**（Promise executor
 * 同步执行，pendingReplies.set 先于 sendDispatchEvent 返回）——子 agent 极快
 * 回执时 reply 不因注册迟到而丢失。
 *
 * abort 语义（v1.5.1 起）：signal 触发即清理 entry + reject(AbortError)，不等
 * 渐进式超时；settle 路径（reply 到达 / 超时）经 abortCleanup 移除监听器，
 * 防 reply 后再 abort 重复发 abort_dispatch（minor-10）。
 *
 * 返回值与 reject 面（设计 2026-11-24 §6.2）：终态回执与控制标记一律 resolve 为
 * DispatchReply（带真实状态）；reject 只剩超时与 abort 两种——它们都不是回执。
 * 导出：测试需以指定 taskId 注册等待（executeDispatch 的 taskId 由
 * buildDispatchMessage 单点生成，调用方指定不了）。
 */
export function waitForTaskReply(
  taskId: string,
  subSlug: string,
  config: RuntimeConfig,
  executionSessionId: string | undefined,
  subStreamSessionId: string | undefined,
  signal?: AbortSignal,
  cycleCtx?: { cycleNo: number },
  pmStreamSessionId?: string,
): Promise<DispatchReply> {
  return new Promise<DispatchReply>((resolve, reject) => {
    pendingReplies.set(taskId, {
      resolve,
      reject,
      timer: setTimeout(() => {}, 0), // 占位，armDispatchTimer 会替换
      stage: 0,
      subSlug,
      ...(cycleCtx !== undefined ? { cycleCtx } : {}),
      ...(pmStreamSessionId !== undefined ? { pmStream: pmStreamSessionId } : {}),
      ackSessionId: executionSessionId ?? '',
      ackAgentUserId: config.agentUserId,
    });
    armDispatchTimer(taskId);

    // v1.5.1：监听 abortSignal，被中断时立即清理 + reject（不等渐进式超时）
    if (signal) {
      const onAbort = (): void => {
        const entry = pendingReplies.get(taskId);
        if (entry) {
          clearTimeout(entry.timer);
          pendingReplies.delete(taskId);
        }
        // 发 abort_dispatch 内部事件兜底通知子 agent——子 agent 此刻可能尚未启动，
        // 主进程 abortStream 找不到它。事件桥是 transient 进程内桥（路由表在
        // RouterService.runners Map），未启动的子 agent 收不到此事件；兜底是
        // PM 侧 onAbort 立即 reject + 子 agent 自身渐进式超时（3+6=9 分钟）
        // 自然收敛——而非依赖事件桥把 abort 投递到后续启动的子 agent。
        const abortEvt = buildAbortDispatchMessage({
          taskId,
          subStreamSessionId,
        });
        sendAbortDispatchEvent(executionSessionId ?? '', config.agentUserId, abortEvt.content);
        const err = new Error('dispatch 被中断');
        err.name = 'AbortError';
        reject(err);
      };
      const cleanup = (): void => signal.removeEventListener('abort', onAbort);
      // settle 路径（reply 到达 / 超时 reject）需调 cleanup 移除监听器——否则
      // 后续 abort 会再次触发 onAbort（即便 entry 已删，仍会发 abort_dispatch
      // 给本不存在的子 agent / 污染 send 计数）
      const entry = pendingReplies.get(taskId);
      if (entry) entry.abortCleanup = cleanup;
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * 主 agent 执行 dispatch：<slug> 工具——经内部事件桥发送 dispatch 消息
 * （child IPC → internal-event-bridge → RouterService.routeDispatch），
 * 然后等待对应 task_id 的 task_reply（渐进式超时）。
 *
 * 防竞态：必须先注册 pending 再发送消息。若先发送后注册，子 agent 极快回执时
 * task_reply 会在 pending.set 之前到达，handleTaskReply 找不到 pending 导致回执丢失。
 */
export async function executeDispatch(
  subSlug: string,
  task: string,
  config: RuntimeConfig,
  /**
   * 子 agent 自身流 id（PM 在 dispatch tool_call chunk 预生成的 subStreamSessionId）。
   * 写入 dispatch 消息 sub_stream_session_id——routeDispatch 用它作子 task 的
   * streamSessionId，保证子消息行与 renderer chip 的查找键一致（P0-7）。
   */
  subStreamSessionId?: string,
  /** PM 自身流 id——子 agent 消息行 parentStreamSessionId 的来源 */
  pmStreamSessionId?: string,
  /**
   * PM 当前执行的会话（用户发消息的会话）。dispatch/abort 内部事件发往它——
   * 子 agent 的消息行因此落在用户所在会话，dispatch chip 才能反查到子流
   * （P0-8：此前发 workspace 级团队会话 id，普通会话中派发时子行落团队会话，
   * 嵌套展开永远为空。v25 Task 15：团队会话字段删除，本参数成为唯一目标）。
   */
  executionSessionId?: string,
  /**
   * v1.5.1：PM chat loop 的 abortSignal。被 abort 时立即 reject（清理 pendingReplies），
   * 否则 PM 会阻塞到渐进式超时（3+6=9 分钟）才退出，期间停止按钮无效。
   */
  signal?: AbortSignal,
  /** 泳道/看板短标题（P3 §6.2）——dispatch 工具 title? 实参透传 */
  title?: string,
  /**
   * 周期语境（C1 Task 2，spec §5.1）：携带时等待不武装渐进式 stage 超时——
   * 由 doExecuteTool 按 sessionCycleCtx(executionSessionId) 解析透传
   * （cycleNo 经主进程 cycle-context IPC 通知入子进程会话表）。
   */
  cycleCtx?: { cycleNo: number },
): Promise<DispatchReply> {
  // dispatchOnce 恒调 onBuilt（本调用必给）——onBuilt 同步执行于发送前，
  // resultPromise 在 return 前必已赋值
  let resultPromise!: Promise<DispatchReply>;
  dispatchOnce(subSlug, task, config, {
    subStreamSessionId,
    pmStreamSessionId,
    executionSessionId,
    traceLabel: '→ dispatch',
    ...(title !== undefined ? { title } : {}),
    onBuilt: (taskId) => {
      resultPromise = waitForTaskReply(
        taskId,
        subSlug,
        config,
        executionSessionId,
        subStreamSessionId,
        signal,
        cycleCtx,
        pmStreamSessionId,
      );
    },
  });

  return resultPromise;
}

// === v2.8.0 T6：followup 执行体（dispatch_followup，spec §3） ===

/**
 * 链不存在 / 会话不匹配的统一文案（spec §13 错误表）。不区分「不存在」与
 * 「非自己派出」以省探测——所有权已由双重保证：(task_id, session_id) 双键
 * 过滤（他链会话的伪造行不命中）+ 会话边界校验（本会话成员 ∩ subAgents）。
 */
function chainNotFoundMsg(taskId: string): string {
  return `任务链 ${taskId} 不存在——仅可追问自己此前 dispatch 的任务`;
}

/**
 * followup 追问目标不可达的统一文案（链行存在但无法定位子 agent——
 * 链内无子 agent 消息行，或 sender 反查不到在册 assignment）。
 */
function targetUnresolvableMsg(taskId: string): string {
  return `任务链 ${taskId} 无法定位目标 agent，不能追问`;
}

/**
 * 主 agent 执行 dispatch_followup——对已 dispatch 的链追问（replay 续接）。
 *
 * P1 runtime（2026-11-24 单回合响应 §6.6）：**阻塞化**——校验通过后先注册
 * waitForTaskReply 等待、再发送派发事件（与 executeDispatch 相同的防竞态
 * 纪律），然后挂起到回复返回；回复经 replyToToolResult 映射为工具结果回到
 * 同一回合（completed → 正文 + 验收附注；failed / needs_input / cancelled →
 * 抛错）。周期语境随会话表解析（周期内等待不武装渐进式 stage 超时）；abort
 * 级联 signal（被中断时立即 reject，不等超时）。
 *
 * 流程：校验三连 → rebuildSubConversation 重建链历史 → 追问 user 行落库 →
 * 重派前清旧缓存回执 → 沿用原链 taskId 派发（body=question +
 * history_prefix=重建前缀 + followup_round=true + 新 subStreamSessionId）
 * → 注册等待 → 发送 → await 回复。
 *
 * 校验三连（顺序即依赖序）：
 *   a. 链存在——messages 表 (task_id, session_id) 双键有行。executionSessionId
 *      缺失时无法安全定位链（所有权=会话边界），按链不存在处理。
 *   b. 同链无在途——pendingReplies / bgHandles(in_flight) 任一命中该 taskId
 *      即拒绝（spec §2.2 不变量 1：上轮 settle 后才可再 followup）。P1
 *      runtime 起追问自身注册 pendingReplies——在途判定由其存在性承载
 *      （v2.9 的 inFlightFollowups 独立在途集随之退役）。终态（done /
 *      cancelled）不阻塞。
 *   c. 会话边界——链首子消息 sender（子 agent 的 agentUserId）经
 *      workspace_agent_members 反查 assignment，在 config.subAgents 中匹配后
 *      走 assertSessionDispatchAllowed（既有单成员 / 跨会话 / 非 leader 拒绝）。
 *      为何 sender 反查而非直接取 dispatch_to：dispatch 内部事件是 transient
 *      进程内桥不落库，链首子消息无法直接携带目标——sender 是链行上唯一
 *      可证的目标痕迹（该轮执行者即子 agent 本身）。
 *
 * 降级（spec §3.1）：rebuildSubConversation degraded → history_prefix 缺席 +
 * body 前缀追加「（此前对话历史不可用）」提示（不阻断——子 agent 按带提示的
 * 全新任务处理）。落库的追问行保持用户原文（提示只注入派发 body，不污染链
 * 历史——后续轮次重建不受影响）。
 *
 * 重派清缓存（设计 §6.6）：追问轮派发前 clearCachedReceipt——否则队长追问后
 * 对同链 wait_chains 会立即拿到旧 needs_input 回执并误发 ack。
 *
 * 打标闭环（T5）：派发 content.task_id = 原链 ID → routeDispatch 同值双设
 * TaskConfig.taskId = dispatchContext.task_id → start chunk 携带 → 新一轮子
 * 流行落库即带链标——链历史天然聚合。链 ID 无 tasks 表行，getTaskContext
 * 恒 null，无双重注入风险（T5 review 核实，无需防御）。
 */
export async function executeFollowup(
  taskId: string,
  question: string,
  config: RuntimeConfig,
  executionSessionId?: string,
  /**
   * PM 自身流 id——追问行 parent_stream_session_id 的来源（与 executeDispatch
   * 的 pmStreamSessionId 参数同源：工具调用上下文传入，renderer 据此把追问行
   * 定位到 PM 当前流的本轮工具调用区）。缺省空串（行仍带双键打标，重建不受影响）。
   * 同时是等待的 pmStream 匹配键（cycle-inject / endCycle 据它中断本流等待批）。
   */
  pmStreamSessionId?: string,
  /**
   * 本轮新子流 id——缺省自生成 randomUUID（spec §2.2 不变量 3：每轮新
   * subStreamSessionId，renderer DispatchChip 按它渲染新 chip）。工具层接线
   * 预生成时可透传（与 dispatch 工具的 chip 查找键机制对齐）。
   */
  subStreamSessionId?: string,
  /**
   * PM chat loop 的 abortSignal（与 executeDispatch 同语义）：被中断时等待
   * 立即 reject（AbortError）并清理注册，不等渐进式超时——停止按钮级联。
   */
  signal?: AbortSignal,
): Promise<string> {
  // --- 校验 a：链存在（(task_id, session_id) 双键） ---
  if (!executionSessionId) throw new Error(chainNotFoundMsg(taskId));
  const db = getDb();
  const chainExists = db
    .prepare('SELECT 1 AS ok FROM messages WHERE task_id = ? AND session_id = ? LIMIT 1')
    .get(taskId, executionSessionId);
  if (!chainExists) throw new Error(chainNotFoundMsg(taskId));

  // --- 校验 b：同链无在途轮次（追问自身注册 pendingReplies——存在性即在途） ---
  if (
    pendingReplies.has(taskId) ||
    bgHandles.get(taskId)?.status === 'in_flight'
  ) {
    throw new Error(`任务链 ${taskId} 上一轮仍在进行中——等待它返回后再追问`);
  }

  // --- 校验 c：定位目标 agent + 会话边界 ---
  // 链首子消息 sender（子 agent 的 agentUserId，created_at 升序最早行）。
  // 不过滤 segment_of / roll 行——它们与流行同 sender，任取首行即可定位目标。
  const firstSubRow = db
    .prepare(
      `SELECT sender FROM messages
       WHERE task_id = ? AND session_id = ? AND sender != 'owner'
       ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    )
    .get(taskId, executionSessionId) as { sender: string } | undefined;
  if (!firstSubRow) throw new Error(targetUnresolvableMsg(taskId));
  const targetAssignment = db
    .prepare(
      'SELECT instance_id FROM workspace_agent_members WHERE agent_user_id = ? AND workspace_id = ?',
    )
    .get(firstSubRow.sender, config.workspaceId) as { instance_id: string } | undefined;
  const sub = config.subAgents.find((s) => s.assignmentId === targetAssignment?.instance_id);
  if (!sub) throw new Error(targetUnresolvableMsg(taskId));
  assertSessionDispatchAllowed(executionSessionId, config, sub.assignmentId);

  // --- 重建链历史（先于追问行落库——本轮 question 不进前缀，由 body 承载） ---
  const rebuilt = rebuildSubConversation(taskId, executionSessionId);
  let dispatchBody = question;
  if (rebuilt.degraded) {
    dispatchBody = `（此前对话历史不可用）\n${question}`;
  }

  // --- 追问 user 行落库（原文；双键打标供后续轮次重建聚合） ---
  appendFollowupQuestionRow(taskId, executionSessionId, pmStreamSessionId ?? '', question);

  // --- 派发：直接构造 content（不用 buildDispatchMessage——其 task_id 单点
  // randomUUID 生成，followup 必须沿用原链 ID；其余字段形态与之一致） ---
  const resolvedSubStream = subStreamSessionId ?? randomUUID();
  const content: DispatchContent = {
    body: dispatchBody,
    task_id: taskId,
    dispatch_from: config.agentAssignmentId,
    dispatch_to: sub.assignmentId,
    deadline_ms: DISPATCH_TOTAL_TIMEOUT_MS,
    ...(pmStreamSessionId ? { tool_stream_session_id: pmStreamSessionId } : {}),
    sub_stream_session_id: resolvedSubStream,
    // 空前缀（degraded / 链行无可聚合事件）不携带字段——T2 语义空数组等价无前缀
    ...(rebuilt.messages.length > 0 ? { history_prefix: rebuilt.messages } : {}),
    // v2.9：追问轮标记——主进程 DispatchRegistry 据此走「恒投递」（P1 runtime：
    // settle 即落行入链历史、零唤醒——阻塞等待的结果在工具结果内回传）
    followup_round: true,
  };

  trace('→ dispatch_followup', {
    target: sub.slug,
    chain: taskId,
    question: `${question.length}字`,
    rounds: rebuilt.rounds,
    degraded: rebuilt.degraded,
  });

  // 重派同链前清旧缓存回执（设计 §6.6）——否则后续 wait_chains 命中旧
  // needs_input 回执短路返回 + 误发 ack
  clearCachedReceipt(taskId);

  // 防竞态纪律（与 executeDispatch 相同）：先注册等待、后发送派发事件——
  // 子 agent 极快回执时 reply 不因注册迟到而丢失。注册同步完成于本函数
  // 同步段（async 函数首个 await 之前），调用方拿到 Promise 时注册与派发
  // 均已就绪；同批并行的第二次追问在本轮返回前即被校验 b 拒绝
  const replyPromise = waitForTaskReply(
    taskId,
    sub.slug,
    config,
    executionSessionId,
    resolvedSubStream,
    signal,
    sessionCycleCtx(executionSessionId),
    pmStreamSessionId,
  );
  sendDispatchEvent(executionSessionId, config.agentUserId, { ...content });

  // 阻塞到回复返回（§6.6）：回复作为工具结果回到同一回合（completed →
  // 正文 + 验收附注；失败态抛错；injected / cycle_ended 控制标记原样返回）
  const reply = await replyPromise;
  return replyToToolResult(reply);
}

/**
 * 渐进式超时计时器管理：
 * stage 0 → 等待 3 分钟 → 超时则进入 stage 1
 * stage 1 → 等待 6 分钟 → 超时则最终判失败
 * 收到 in_progress 时调用此函数重置当前阶段计时器。
 *
 * 周期语境（C1 Task 2，spec §5.1）：携带 cycleCtx 的等待不武装 stage 超时
 * （等待持续到 settle / 周期事件）——in_progress 重挂路径同样短路。
 */
function armDispatchTimer(taskId: string): void {
  const pending = pendingReplies.get(taskId);
  if (!pending) return;
  clearTimeout(pending.timer);
  if (pending.cycleCtx !== undefined) return;
  const timeoutMs = DISPATCH_STAGE_TIMEOUTS_MS[pending.stage];
  if (timeoutMs === undefined) return;
    pending.timer = setTimeout(() => {
      if (pending.stage < DISPATCH_STAGE_TIMEOUTS_MS.length - 1) {
        pending.stage++;
        console.log(`[dispatch] 等待 ${pending.subSlug} 超时，进入第 ${pending.stage + 1} 阶段`, { taskId });
        armDispatchTimer(taskId);
      } else {
        pending.abortCleanup?.();
        pendingReplies.delete(taskId);
        const totalMin = Math.round(DISPATCH_TOTAL_TIMEOUT_MS / 60000);
        // v2.9：超时文案面向 agent 可操作（旧版「请直接查看该 agent 的回复」
        // 是写给人类的——PM 没有任何查看子 agent 消息流的工具，死循环）
        pending.reject(new Error(
          `等待子 agent ${pending.subSlug} 回执超时（已等待 ${totalMin} 分钟，期间无有效进度信号）。` +
          '该任务可能仍在运行或已无响应。可用 wait_chains 继续等待；如确认无响应可重新派发。'
        ));
      }
    }, timeoutMs);
  }

/**
 * task_reply_ack 消费回执（spec 2026-10-13 §6.1）：PM 内联消费（waitForTaskReply
 * resolve/reject 于回执到达 / gather waiter 被 wakeGatherWaiters 唤醒收割）后发往
 * 主进程，registry 据此置 delivered——杜绝 forcedExit 补投把已消费结果重投 PM。
 * 身份取该链注册时快照（与 dispatch / abort_dispatch 事件同源）；身份缺失
 * （测试种子 / 非派发来源句柄）不发——宁可漏 ack 回退既有补投语义，不伪造身份。
 */
function sendTaskReplyAckForEntry(
  taskId: string,
  sessionId: string | undefined,
  agentUserId: string | undefined,
): void {
  if (agentUserId === undefined) return;
  sendTaskReplyAckEvent(sessionId ?? '', agentUserId, { task_id: taskId });
}

/**
 * 处理收到的 task_reply：若匹配某个 pending dispatch 则 resolve 其 Promise。
 * in_progress → 进度通知，保持 pending（子 agent 处理中途合法地先发此状态）；
 * 终态（completed / failed / needs_input / cancelled）→ 一律 resolve 为带状态的
 * DispatchReply（设计 2026-11-24 §6.2），等待返回即入回执缓存并发消费确认——
 * 成功 / 失败的区分后移到 replyToToolResult。
 *
 * 状态值不在合法枚举内的回执在解析入口即被拒绝（parseTaskReply 返回 null）：
 * 记 warn 后丢弃，不 resolve、不缓存。必须留痕——这类回执对应的等待会一直挂到
 * 超时，静默丢弃时无从排查。
 */
export function handleTaskReply(content: Record<string, unknown>): void {
  const reply = parseTaskReply(content);
  if (!reply) {
    // 只对「能定位到链、只是状态值不认识」的回执留痕：task_id / body / status 三者
    // 皆为字符串时解析失败只可能是 status 不在合法枚举内。其余畸形载荷（缺
    // task_id、body 类型错等）保持既有的静默忽略，不扩大日志面。
    if (
      typeof content.task_id === 'string' &&
      typeof content.body === 'string' &&
      typeof content.status === 'string'
    ) {
      console.warn(
        `[dispatch] 收到状态值未知的 task_reply（taskId=${content.task_id}, status=${content.status}）— 已忽略：不 resolve、不缓存`,
      );
    }
    return;
  }
  const pending = pendingReplies.get(reply.task_id);
  if (!pending) {
    // v2.8.0 bg 分支（spec §4.2 单点收口）：pendingReplies miss → 查 bgHandles；
    // 既有同步 dispatch 在上方命中分支原样返回，零改动
    const bg = bgHandles.get(reply.task_id);
    if (bg) {
      if (bg.status === 'in_flight') {
        if (reply.status === 'in_progress') {
          // 进度通知：不 settle——与 pendingReplies 的 in_progress 语义一致（保持等待，gather waiter 不唤醒）
          return;
        }
        // 终态 reply（completed / failed / needs_input）→ 翻转 done + 结果缓存。
        // BgHandle 无 failed 态（spec §4.1 枚举三值）：失败 body 原样保留，gather 收割后由 LLM 自行判读；
        // 结局记入 outcome（F2 状态回链——gather 据此回链 chip 终态 completed/failed）
        bg.status = 'done';
        bg.body = reply.body;
        bg.toolCallsUsed = reply.tool_calls_used ?? 0;
        bg.completedAt = Date.now();
        bg.outcome = reply.status === 'completed' ? 'completed' : 'failed';
        wakeGatherWaiters(reply.task_id, bg);
        // settled 超限驱逐（审查 C2）——唤醒后再驱逐：waiter 已拿到句柄快照/引用
        enforceSettledCap();
        // spec §6.1：gather 收割消费确认——waiter 唤醒即 PM 可收割，等同已投递
        sendTaskReplyAckForEntry(reply.task_id, bg.ackSessionId, bg.ackAgentUserId);
      }
      // 非 in_flight（cancelled / done）→ cancel 后或已收割后的迟到 reply：保留既有终态、忽略 body（幂等）
      return;
    }
    if (reply.status !== 'in_progress') {
      // C2 Task 1：注入中断链的迟到终态回执 → 子进程侧缓存（bgHandles 语义
      // 参照）——决策轮期间链已 settle 但无等待者在册（注入消费掉了注册），
      // 回执不丢弃：wait_chains 恢复等待时立即返回。缓存不主动 ack——若队长
      // 始终未恢复等待，主进程空闲补投（B4(ii)）兜底送达，结果不丢。
      const interrupted = interruptedChains.get(reply.task_id);
      if (interrupted) {
        interruptedChains.delete(reply.task_id);
        cacheChainReceipt(
          reply.task_id,
          {
            taskId: reply.task_id,
            status: reply.status,
            body: reply.body,
            toolCallsUsed: reply.tool_calls_used ?? 0,
          },
          interrupted.ackSessionId,
          interrupted.ackAgentUserId,
        );
        return;
      }
      // P1 Task 2（设计 §6.5 / §6.7）：无等待者匹配、但属于任一会话当前周期链集的
      // 终态回执同样入缓存——周期内 settle 而此刻无人等待的链，回执不能丢：
      // wait_chains 命中缓存立即返回，不对已出结果的链空等。没有注册 entry 可取，
      // ack 身份留空串。缓存同样不主动 ack——队长尚未消费，发了会被主进程误标
      // delivered，结果反而丢失。
      if (inCycleTaskIds(reply.task_id)) {
        cacheChainReceipt(
          reply.task_id,
          {
            taskId: reply.task_id,
            status: reply.status,
            body: reply.body,
            toolCallsUsed: reply.tool_calls_used ?? 0,
          },
          '',
          '',
        );
        return;
      }
      // 迟到终态（已超时或已处理，且不属于任何周期链集）
      console.warn(`[dispatch] 收到迟到的 task_reply（taskId=${reply.task_id}, status=${reply.status}）— 已超时或已处理`);
    }
    return;
  }
  if (reply.status === 'in_progress') {
    trace('← reply: in_progress');
    armDispatchTimer(reply.task_id);
    return;
  }
  trace('← reply', { status: reply.status, body: `${reply.body.length}字` });
  // minor-10：settle 路径统一调 abortCleanup 移除 abortSignal 监听器——
  // 否则 reply 到达后若用户再触发 abort，onAbort 会再次执行（entry 已删，
  // 仍会误发 abort_dispatch 给不存在的子 agent）
  pending.abortCleanup?.();
  clearTimeout(pending.timer);
  pendingReplies.delete(reply.task_id);
  // 终态回执一律 resolve 并带真实状态（成功 / 失败的区分在 replyToToolResult）；
  // 等待返回即入回执缓存——ack 身份取注册时的 entry（与派发事件同源）
  const resolved: DispatchReply = {
    taskId: reply.task_id,
    status: reply.status,
    body: reply.body,
    toolCallsUsed: reply.tool_calls_used ?? 0,
  };
  cacheChainReceipt(reply.task_id, resolved, pending.ackSessionId, pending.ackAgentUserId);
  pending.resolve(resolved);
  // spec §6.1：内联消费确认——终态回执 resolve 即队长已收到结果的真实消费，四个
  // 终态一律发（区别于超时 reject / abort reject——那些队长未收到 body，不回执，
  // 保留补投语义）
  sendTaskReplyAckForEntry(reply.task_id, pending.ackSessionId, pending.ackAgentUserId);
}

/**
 * completed 结果末尾追加的系统附注（设计 2026-11-24 §6.2 原文）。dispatch 链的回执
 * 一律把任务落到 submitted（两段式验收），附注把验收指引放进工具结果——队长通常
 * 会在写终文之前完成 accept_task / reject_task，而不是等回合末守卫来拦。
 *
 * 四个 taskId 位置全部内插真实链 ID（reply.taskId）：accept_task / reject_task /
 * dispatch_followup 的可执行参数 + 附注头部的 taskId= 说明。若不内插，队长看到的
 * 是字面 `accept_task(taskId)`，无法执行。
 */
function completedSystemNote(taskId: string): string {
  return (
    `---【系统附注】taskId=${taskId}。该子 agent 已提交交付，等待你验收：` +
    `通过用 accept_task(${taskId})；打回用 reject_task(${taskId}, reason)，` +
    `打回后用 dispatch_followup(${taskId}, …) 下达返工要求并等待结果。`
  );
}

/**
 * 等待返回值 → 队长可见的工具结果（设计 2026-11-24 §6.2）。成功 / 失败映射与
 * resolve 化之前一致，只是从等待层后移到工具层：
 *   - completed：正文 + 末尾的系统附注（成功结果，附注内插真实链 ID）；
 *   - injected / cycle_ended：控制标记正文原样返回（成功结果）；
 *   - failed / needs_input / cancelled：抛错，文案沿用
 *     `子 agent 回复状态 "<status>": <body>`——工具层据此回失败结果。
 */
export function replyToToolResult(reply: DispatchReply): string {
  if (reply.status === 'completed') return `${reply.body}\n\n${completedSystemNote(reply.taskId)}`;
  if (reply.status === 'injected' || reply.status === 'cycle_ended') return reply.body;
  throw new Error(`子 agent 回复状态 "${reply.status}": ${reply.body}`);
}

/**
 * 消费主进程下发的 task-reply IPC 消息（AgentRunner.notifyTaskReply → child.send）。
 *
 * 消息体是 camelCase 的 TaskReplyNotification（RouterService 从 snake_case event
 * content 转换而来）；本函数转回 snake_case content 交给 handleTaskReply，
 * 由 pendingReplies 按 task_id 精确匹配并 resolve/reject 对应 dispatch promise。
 */
export function handleTaskReplyIpc(msg: unknown): void {
  if (typeof msg !== 'object' || msg === null) return;
  const m = msg as {
    type?: string;
    reply?: {
      taskId?: string;
      status?: string;
      body?: string;
      progressPct?: number;
      toolCallsUsed?: number;
    };
  };
  if (m.type !== 'task-reply' || typeof m.reply?.taskId !== 'string') return;
  handleTaskReply({
    task_id: m.reply.taskId,
    status: m.reply.status ?? 'completed',
    body: m.reply.body ?? '',
    ...(m.reply.progressPct !== undefined ? { progress_pct: m.reply.progressPct } : {}),
    ...(m.reply.toolCallsUsed !== undefined ? { tool_calls_used: m.reply.toolCallsUsed } : {}),
  });
}

// === v2.8.0 T4：异步族执行体（dispatch_bg / gather / status / cancel，spec §4.2） ===

/**
 * 异步后台派发（dispatch_bg:<slug>）：与 executeDispatch 共用 dispatchOnce 派发链路
 * （会话边界门 + buildDispatchMessage + sendDispatchEvent），差异仅在等待态——
 * 不注册 pendingReplies，改注册 bgHandles（in_flight），立即返回 { taskId }。
 * taskId 即句柄（不另造 ID 空间）；reply 经 handleTaskReply 单点收口的 bg 分支翻转。
 */
export async function executeDispatchBg(
  subSlug: string,
  task: string,
  config: RuntimeConfig,
  subStreamSessionId?: string,
  pmStreamSessionId?: string,
  executionSessionId?: string,
  /** 泳道/看板短标题（P3 §6.2）——dispatch_bg 工具 title? 实参透传 */
  title?: string,
): Promise<{ taskId: string }> {
  // 在途上限（spec §4.2）：≥ BG_HANDLE_LIMIT → 报错含在途清单，教 LLM 先 gather/cancel
  const inFlight = listInFlightBg();
  if (inFlight.length >= BG_HANDLE_LIMIT) {
    const listing = inFlight.map((x) => `${x.taskId}(${x.slug})`).join('、');
    throw new Error(`在途后台任务已达上限（${BG_HANDLE_LIMIT}）：${listing}——请先 gather 或 cancel`);
  }
  const { taskId } = dispatchOnce(subSlug, task, config, {
    subStreamSessionId,
    pmStreamSessionId,
    executionSessionId,
    traceLabel: '→ dispatch_bg',
    ...(title !== undefined ? { title } : {}),
    onBuilt: (tid) => {
      // 先注册句柄，再发送——与同步路径 pendingReplies 同防竞态纪律
      bgHandles.set(tid, {
        slug: subSlug,
        status: 'in_flight',
        startedAt: Date.now(),
        subStreamSessionId,
        ackSessionId: executionSessionId ?? '',
        ackAgentUserId: config.agentUserId,
      });
    },
  });
  return { taskId };
}

/** gather 单条收割结果（快照副本——不持句柄引用，T3 review Minor 纪律） */
export interface GatherDoneEntry {
  taskId: string;
  status: string;
  /** 子任务结局（F2 回链）：done 句柄才有；cancelled 缺省——回链方据此映射 chip 终态 */
  outcome?: 'completed' | 'failed';
  body?: string;
  toolCallsUsed?: number;
}

/** executeGather 返回形状：done 已收割 / pending 仍在途 / notes 不存在句柄说明 */
export interface GatherResult {
  done: GatherDoneEntry[];
  pending: string[];
  notes: string[];
}

/** gather 超时钳制边界（spec §5）：下限 1s / 上限 10min */
const GATHER_TIMEOUT_MIN_MS = 1_000;
const GATHER_TIMEOUT_MAX_MS = 600_000;
/** gather 超时缺省 2min */
const GATHER_TIMEOUT_DEFAULT_MS = 120_000;

function clampGatherTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return GATHER_TIMEOUT_DEFAULT_MS;
  return Math.min(GATHER_TIMEOUT_MAX_MS, Math.max(GATHER_TIMEOUT_MIN_MS, Math.round(timeoutMs)));
}

/** 从句柄复制快照构造 done 条目（cancelled 恒无 body——spec §4.2） */
function snapshotDoneEntry(taskId: string, h: BgHandle): GatherDoneEntry {
  if (h.status === 'cancelled') return { taskId, status: 'cancelled' };
  return {
    taskId,
    status: h.status,
    ...(h.outcome !== undefined ? { outcome: h.outcome } : {}),
    ...(h.body !== undefined ? { body: h.body } : {}),
    ...(h.toolCallsUsed !== undefined ? { toolCallsUsed: h.toolCallsUsed } : {}),
  };
}

/**
 * 收割后台句柄（dispatch_gather）：
 * - 终态句柄（done / cancelled）立即收集；not_found 句柄进 notes 不整体失败
 * - in_flight 句柄注册 gatherWaiter，翻转（reply / cancel）即唤醒
 * - mode='all' 全部 settle 或超时；mode='any' 首个 settle 即返回
 * - 超时是正常返回（done + pending），句柄保留可再 gather——不删句柄（幂等）
 * - signal 被 abort 时立即以 AbortError reject（中断是错误不是收割结果，
 *   不返回 done/pending），waiter / timer 同步清理——与 v1.5.1 dispatch 的
 *   waitForTaskReply signal 语义对齐（终审 I1）
 */
export async function executeGather(
  handles: string[],
  mode: 'all' | 'any',
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<GatherResult> {
  const clampedMs = clampGatherTimeoutMs(timeoutMs);
  const done: GatherDoneEntry[] = [];
  const notes: string[] = [];

  // 同步首扫（与下方 waiter 注册同批同步执行——无窗口让 reply 插队）：
  // 输入去重保序；终态立即收（快照复制）；not_found 进 notes
  // C4：读路径统一经 getBgHandle——与导出注释言实相符
  const seen = new Set<string>();
  const inFlightIds: string[] = [];
  for (const id of handles) {
    if (seen.has(id)) continue;
    seen.add(id);
    const h = getBgHandle(id);
    if (!h) {
      notes.push(`句柄 ${id} 不存在（未派发或 runtime 已重启）`);
      continue;
    }
    if (h.status === 'in_flight') {
      inFlightIds.push(id);
      continue;
    }
    done.push(snapshotDoneEntry(id, h));
  }

  // 无需等待：all=已全部收割；any=已有 settle（或无在途）——立即返回不挂计时器
  if (inFlightIds.length === 0 || (mode === 'any' && done.length > 0)) {
    return { done, pending: mode === 'any' && done.length > 0 ? [...inFlightIds] : [], notes };
  }

  return await new Promise<GatherResult>((resolve, reject) => {
    let finished = false;
    let settledCount = 0;
    const cleanups: Array<() => void> = [];
    // 计时器先于 teardown 声明（teardown 需引用它清理）；回调闭包内才解引用
    // finish——计时器最早 1s 后触发，届时 finish 必已初始化（waiter 注册同步完成）
    const timer = setTimeout((): void => finish(), clampedMs);
    const teardown = (): void => {
      clearTimeout(timer);
      for (const c of cleanups) c();
    };
    // 中断立即 reject（err.name = 'AbortError'——照 executeDispatch 的 onAbort
    // reject 形态，waitForTaskReply / executeFollowup 同款）；不返回 done/pending——收割结果无意义
    const onAbort = (): void => {
      if (finished) return;
      finished = true;
      teardown();
      const err = new Error('dispatch_gather 被中断');
      err.name = 'AbortError';
      reject(err);
    };
    const finish = (): void => {
      if (finished) return;
      finished = true;
      teardown();
      // settle 路径移除 abort 监听（signal 存活整个回合，避免泄漏闭包引用）
      signal?.removeEventListener('abort', onAbort);
      // 仍在途的句柄进 pending（超时非错误——句柄保留可再 gather）
      const pending: string[] = [];
      for (const id of inFlightIds) {
        const h = getBgHandle(id);
        if (h && h.status === 'in_flight') pending.push(id);
      }
      resolve({ done, pending, notes });
    };
    for (const id of inFlightIds) {
      cleanups.push(
        addGatherWaiter(id, (h) => {
          if (finished) return;
          done.push(snapshotDoneEntry(id, h));
          settledCount++;
          if (mode === 'any' || settledCount >= inFlightIds.length) finish();
        }),
      );
    }
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** executeStatus 返回形状 */
export interface BgStatusResult {
  status: string;
  body?: string;
  toolCallsUsed?: number;
  elapsedMs?: number;
}

/** 查询单个后台句柄状态（dispatch_status）：not_found → 恰好 { status: 'not_found' } */
export function executeStatus(handle: string): BgStatusResult {
  // C4：读路径统一经 getBgHandle（幂等读不删句柄）——与导出注释言实相符
  const h = getBgHandle(handle);
  if (!h) return { status: 'not_found' };
  if (h.status === 'in_flight') {
    return { status: 'in_flight', elapsedMs: Date.now() - h.startedAt };
  }
  return {
    status: h.status,
    elapsedMs: (h.completedAt ?? h.startedAt) - h.startedAt,
    ...(h.body !== undefined ? { body: h.body } : {}),
    ...(h.toolCallsUsed !== undefined ? { toolCallsUsed: h.toolCallsUsed } : {}),
  };
}

/**
 * 取消在途后台句柄（dispatch_cancel，幂等）：
 * - in_flight → 发 abort_dispatch（既有 routeAbortDispatch 链路，发送形态参照
 *   executeDispatch onAbort——subStreamSessionId 创建句柄时已存）+ 标 cancelled
 *   + 唤醒该句柄的 gather waiter（cancel 即 settle，all 模式不拖到超时）
 * - 已终态（done / cancelled）→ 幂等返回当前状态，不发事件
 * - not_found → { status: 'not_found' }（同 status 语义）
 */
export function executeCancel(
  handle: string,
  config: RuntimeConfig,
  executionSessionId?: string,
): { status: string } {
  const h = bgHandles.get(handle);
  if (!h) return { status: 'not_found' };
  if (h.status !== 'in_flight') return { status: h.status };
  const abortEvt = buildAbortDispatchMessage({ taskId: handle, subStreamSessionId: h.subStreamSessionId });
  sendAbortDispatchEvent(executionSessionId ?? '', config.agentUserId, abortEvt.content);
  h.status = 'cancelled';
  h.completedAt = Date.now();
  wakeGatherWaiters(handle, h);
  // settled 超限驱逐（审查 C2）——cancel 即 settle，与 handleTaskReply 翻 done 同一不变量
  enforceSettledCap();
  return { status: 'cancelled' };
}

// === C2 Task 1：wait_chains 恢复等待执行体（C1 终审 Important-1，spec §5.3） ===

/**
 * wait_chains 单链收割条目（快照副本——不持缓存引用）。status 收紧为
 * ReplyStatus（P1 Task 7）：缓存回执与注册等待的返回值都在该状态空间内，
 * 收窄后任何漂移出枚举的赋值直接编译失败——不会悄悄落进「未知状态」。
 */
export interface WaitChainEntry {
  taskId: string;
  status: ReplyStatus;
  body?: string;
  toolCallsUsed?: number;
}

/** executeWaitChains 返回形状：done 已收割回执 / notes 不可等待链说明 + completed 验收指引行 */
export interface WaitChainsResult {
  done: WaitChainEntry[];
  notes: string[];
}

/**
 * 恢复等待（wait_chains 工具执行体，设计 2026-11-24 §6.5）：对**本会话当前
 * 周期链集内的在途链**按 taskId 注册等待——被用户补充 / 裁决打断后恢复等待，
 * 或续作回合里接上上一回合留下的在途链，settle 回执回注为本工具结果（不产生
 * 独立唤醒消息）。分派判定序（每 taskId；**不该等的一律立即返回、绝不注册
 * 等待**——挂住的等待只能靠硬超时解）：
 *   1. chainReceipts 缓存命中 → 立即产出条目 + 消费 ack（防主进程空闲补投
 *      唤醒——B4(ii) 回合内替代）。已出结果的链（含裁决等待中的链——以
 *      needs_input 回执缓存在册）在这里立即返回，队长不空等。
 *   2. 不在本会话当前周期链集（cycleGuardScope 快照；含无周期语境的空集）
 *      → note 拒绝不整体失败（gather not_found 先例）。interruptedChains 册
 *      不再是准入条件（只保留作迟到回执入缓存的身份来源）；bgHandles 分支
 *      已随 dispatch_bg 语义退出本执行体。
 *   3. pendingReplies 已持有（同轮并行 dispatch 在等）→ 不重复注册，note 说明
 *   4. 其余（集内在途链）→ 复用 waitForTaskReply 注册等待。集内即周期语境
 *      在场——等待不武装 stage 超时；pmStream 在册，后续注入 / 周期中止
 *      仍可再次中断本等待
 *
 * 全部 settle 后一并返回（隐式 all 语义——恢复等待即等齐再决策）。等待返回的
 * 条目带真实状态（终态回执一律 resolve——设计 §6.2）：failed / needs_input /
 * cancelled 不再被记成 completed，正文为回执原文；等待再次被注入打断 / 周期
 * 结束时同样如实带出 injected / cycle_ended。completed 条目在 notes 追加一行
 * 验收指引（§6.5——与 §6.2 系统附注同文：队长通常在写终文前完成验收，而非
 * 等回合末守卫拦截）。超时的 reject 转为 done 条目（status=failed，正文为
 * 超时文案）——并行段 allSettled 兼容，失败可见不被吞；PM abort 原样 reject
 * （回合中断不是收割结果——与 executeGather 的 abort 纪律一致）。
 */
export async function executeWaitChains(
  taskIds: string[],
  config: RuntimeConfig,
  executionSessionId: string | undefined,
  pmStreamSessionId: string | undefined,
  signal?: AbortSignal,
): Promise<WaitChainsResult> {
  if (taskIds.length === 0) return { done: [], notes: [] };
  if (taskIds.length > WAIT_CHAINS_LIMIT) {
    throw new Error(`等待链数已达上限（${WAIT_CHAINS_LIMIT}）——请分批恢复等待`);
  }
  // 入参去重保序（同 executeGather 首扫纪律）；收割条目按 taskId 归集、输出按
  // 入参顺序回放（即时缓存与注册等待完成时序不同步——顺序对队长可预期）
  const uniqueIds = taskIds.filter((id, i) => taskIds.indexOf(id) === i);
  const entryById = new Map<string, WaitChainEntry>();
  const notes: string[] = [];
  const waits: Promise<void>[] = [];
  const cycleCtx = sessionCycleCtx(executionSessionId);
  // 准入门 ② 的链集快照（单次取副本，判定序内不再重复读表）：会话不在周期表
  // （无周期语境）时为 undefined——一切链都按集外拒绝（等待退给主进程补投 /
  // 队长重派决策，不在本执行体空挂）。executionSessionId 缺失同判（无会话
  // 上下文即无周期链集可言）。
  const scopeTaskIds =
    executionSessionId !== undefined ? cycleGuardScope(executionSessionId)?.taskIds : undefined;
  for (const taskId of uniqueIds) {
    // ① 缓存命中 → 立即产出条目（已返回过 / 裁决等待中的链——不挂起）
    const cached = chainReceipts.get(taskId);
    if (cached) {
      entryById.set(taskId, {
        taskId,
        status: cached.status,
        body: cached.body,
        toolCallsUsed: cached.toolCallsUsed,
      });
      // 消费确认（spec §6.1）：缓存回执被 wait_chains 收割 = PM 已收到结果，
      // ack 身份用入缓存时的快照（等待返回取注册 entry / 中断链取中断前
      // 注册 entry，均与原派发事件同源）
      sendTaskReplyAckForEntry(taskId, cached.ackSessionId, cached.ackAgentUserId);
      continue;
    }

    // ② 不在本会话当前周期链集 → note 拒绝（不注册等待）
    if (scopeTaskIds === undefined || !scopeTaskIds.includes(taskId)) {
      notes.push(`任务链 ${taskId} 不存在（不在本周期链集内）`);
      continue;
    }

    // ③ 已在等待中（同轮并行 dispatch）→ 不重复注册，note 说明
    if (pendingReplies.has(taskId)) {
      notes.push(`任务链 ${taskId} 已在本轮 dispatch 等待中——回执将由该等待送达，无需重复等待`);
      continue;
    }

    // ④ 集内在途链（含上一回合留下的——本进程无等待记录，唯一准入依据是
    // 链集快照）→ 复用 waitForTaskReply 注册等待
    waits.push(
      waitForTaskReply(
        taskId,
        taskId,
        config,
        executionSessionId,
        undefined,
        signal,
        cycleCtx,
        pmStreamSessionId,
      ).then(
        (r) => {
          // 真实状态照搬（P1 Task 2 resolve 化）：failed / needs_input / cancelled
          // 的回执也走这里，记成 completed 会把失败的链报成完成
          entryById.set(taskId, {
            taskId,
            status: r.status,
            body: r.body,
            toolCallsUsed: r.toolCallsUsed,
          });
        },
        (err: unknown) => {
          // PM abort 原样上抛（回合中断）；超时转收割条目（正文保留可见）
          if (err instanceof Error && err.name === 'AbortError') throw err;
          entryById.set(taskId, {
            taskId,
            status: 'failed',
            body: err instanceof Error ? err.message : String(err),
          });
        },
      ),
    );
  }
  if (waits.length > 0) await Promise.all(waits);
  // completed 条目追加验收指引（§6.5）：一行/链、按入参顺序，与 §6.2 系统附注
  // 同文（含 accept_task / reject_task / dispatch_followup 的可执行参数）。失败
  // 态与控制标记不附——无验收动作可指引
  for (const id of uniqueIds) {
    if (entryById.get(id)?.status === 'completed') notes.push(completedSystemNote(id));
  }
  return { done: uniqueIds.filter((id) => entryById.has(id)).map((id) => entryById.get(id)!), notes };
}
