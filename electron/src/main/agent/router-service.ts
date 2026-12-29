// electron/src/main/agent/router-service.ts
//
// 主进程消息路由中心——task-driven 架构的核心。所有输入源统一经此分流：
//   - im/session-service（用户会话消息）→ routeUserChat
//   - internal-event-bridge（子进程 dispatch / task_reply / abort_dispatch 内部事件）
//     → routeDispatch / routeTaskReply / routeAbortDispatch
//   - m.room.message 类型保留给旧 event shape 适配（shape → plain 转换后委托 routeUserChat）
//
// 第 4 个参数 directTargetAssignmentId 是已解析好的目标 runner key，
// RouterService 自身不做目标判定，只负责按 event 类型构造 task 并派发。
//
// T4 解耦：routeUserChat 是 public plain 参数入口——其他输入源
// （session-ops、IPC handler、CLI）不经过 event shape 也可直接派发 chat task。

import { randomUUID } from 'node:crypto';
import { logger } from '../logger';
import {
  DISPATCH_EVENT_TYPE,
  TASK_REPLY_EVENT_TYPE,
  ABORT_DISPATCH_EVENT_TYPE,
  TASK_REPLY_ACK_EVENT_TYPE,
  RECEIPT_READ_EVENT_TYPE,
  parseAdjudicationBody,
  parseHistoryPrefix,
  parseUsageTotal,
} from './dispatch';
import {
  dispatchRegistry,
  HEARTBEAT_INTERVAL_MS,
  type DispatchChainHandle,
} from './dispatch-registry';
// 供应商并发闸门（派发按供应商并发上限 spec 2026-11-28 §5.4）：准入 / 排队 / 补位 / 名额归还
import { dispatchGate } from './dispatch-concurrency-gate';
import {
  ledgerInsertDispatch,
  ledgerEnqueueDispatch,
  ledgerStartDispatch,
  ledgerSettleDispatch,
  ledgerCancelDispatch,
  ledgerFailDispatch,
  countJournalChangesForTask,
  type DispatchLedgerInput,
} from './dispatch-task-ledger';
import { countToolCallsForTask } from '../audit/query';
import { insertMessage, hasReceiptRow } from '../storage/messages/repo';
import { buildReceiptMeta, buildHandoffMeta, receiptKey, type ReceiptStatus } from './receipt-meta';
import { getTask } from '../storage/tasks/repo';
import { getDb } from '../storage/db';
// 运行时作用域（2026-12-01 团队作用域设计 §4.2）：runner 查找一律先按会话解析作用域；
// teamIdForSession 供链止损按「链 → 会话 → team_id」过滤（§4.5 / D9）
import { runtimeKey, scopeForSession, teamIdForSession, type RuntimeScope } from './runtime-scope';
// spawn 失败气泡按错误类型换标题（2026-12-05 插件总闸覆盖插件智能体）
import { AgentUnavailableError } from './definition-availability';
import { writeStreamStartFailure, pushSessionMessage, pushLaneStatus } from './stream-relay';
import type { AdjudicationSignalPayload } from './tools/types';
import type { AgentStopTrigger } from './runtime-registry';
// closeSessionHumanRequests 值导入（stopAll 步骤④）——人工请求写入必须经
// lifecycle-runs 单点出口（唯一写者纪律），RouterService 不直写 repo
import { closeSessionHumanRequests } from '../task/lifecycle-runs';
// 会话临时模型不可用的类型化错误（routeUserChat 收口的 instanceof 判定）取自零依赖叶子——
// 不从 agent-runner 取值：agent-runner 依赖本模块（memory/extraction → crud →
// runtime-registry → 本模块），反向值引用即成环；下一条对 agent-runner 只取类型
import { TurnModelUnavailableError } from './turn-model-unavailable-error';
import { ModelNotConfiguredError } from './model-not-configured-error';
import type { MemberRuntimeOptsContext } from './member-runtime-opts';
import type { AgentRunner, TaskConfig, FinishReason } from './agent-runner';
import type { TaskDispatcher } from '../task/dispatcher';
import {
  registerLane,
  getLaneOf,
  clearLaneIfMatch,
  tryClaimLane,
  hasLaneClaim,
  whenLaneRegistered,
  onLaneRegistered,
  LaneBusyError,
} from './session-lane';
import { hasOpenCycle, insertCycleAnchor, appendCycleTask } from './cycle-state';
import {
  endCycle as runEndCycle,
  armCycleHardTimeout,
  disarmAllCycleHardTimers,
  sweepOrphanCycleAnchors,
  buildCycleTurnContext,
  registeredCycleChainIds,
  countInFlightCycleChains,
  inFlightCycleChainIds,
  type CycleEndOutcome,
  type CycleEndReason,
} from './cycle-lifecycle';
import {
  listUndecidedCycleChains,
  awaitingLeaderChains,
  type UndecidedChain,
} from './cycle-guard';
import {
  ReceiptDelivery,
  classifyReceipt,
  buildBatchWakeBody,
  buildExceptionWakeBody,
  buildReminderBody,
  buildCycleTimeoutBody,
  receiptIdentity,
  firstNonEmptyLine,
  type ReceiptItem,
  type AwaitingItem,
} from './receipt-delivery';
import { getSession } from '../storage/sessions/repo';
import { expandMessageContext } from '../im/context-expander';
// 托盘监听口（spec 2026-12-29-system-tray §5.2.3）：监听器集的共享小助手（叶子）
import { createListenerSet } from '../util/listener-set';
import { getProvider } from './provider-crud';
import { resolveVisionCapability } from './spawn-helpers';
// 会话临时模型解析链（spec 2026-12-15-member-session-model-override §5.3 #7 / #8、§6.4）：
// 派发闸门的供应商与两处视觉能力都按「该会话里这个成员本轮实际使用的模型」算
import { resolveTurnModel } from './member-model';
import { collectRecentSessionImages } from './turn-reconstructor';
import type { ExpandedContext } from './runtime-config';
import type { MessageContext, LanePhase } from '../../../../renderer/src/ipc/types';

// === v2.9 事件驱动 dispatch：runner 空闲通知通道（依赖注入，与 setBridgeRouter 同法） ===
// runtime-registry 构造 AgentRunner 时注入 onIdle = notifyRunnerIdle；router-bootstrap
// 启动时经 setRunnerIdleHandler 绑定到当前 RouterService 实例。模块级间接避免
// runtime-registry → RouterService 的构造期循环依赖。

/** 模块级空闲处理器（ensureRouterService 注入 / destroyRouterService 置空） */
let runnerIdleHandler:
  | ((
      assignmentId: string,
      forcedExit: boolean,
      roundStartedAt: number,
      executionSessionId: string,
      finishReason?: FinishReason,
    ) => void)
  | null = null;

export function setRunnerIdleHandler(
  handler:
    | ((
        assignmentId: string,
        forcedExit: boolean,
        roundStartedAt: number,
        executionSessionId: string,
        finishReason?: FinishReason,
      ) => void)
    | null,
): void {
  runnerIdleHandler = handler;
}

/** AgentRunner onIdle 回调的注入目标（回调抛错只记日志——不拖垮收尾链路） */
export function notifyRunnerIdle(
  assignmentId: string,
  forcedExit = false,
  roundStartedAt = 0,
  executionSessionId = '',
  finishReason?: FinishReason,
): void {
  try {
    runnerIdleHandler?.(assignmentId, forcedExit, roundStartedAt, executionSessionId, finishReason);
  } catch (err) {
    logger.warn('runner 空闲通知处理失败', { assignmentId, error: String(err) });
  }
}

// === 停止 agent runtime → dispatch 链止损回执（2026-11-04 事故 A 面）===
// 模块级间接（与 runnerIdleHandler 同法）：runtime-registry 的 stopAgentRuntime →
// notifyAgentStopped → bootstrap 绑定的 settleChainsOnAgentStop。经模块函数而非
// 直连 router-bootstrap 实例，避免 runtime-registry → router-bootstrap 构造期环。

/** 模块级停止处理器（ensureRouterService 注入 / destroyRouterService 置空）。
 *  第三参 teamFilter（2026-12-01 团队作用域设计 §4.5）：undefined = 全部链（成员级
 *  停止）；null = 基础作用域会话的链；'t1' = 该团队会话的链（作用域级停止） */
let agentStopHandler:
  | ((instanceId: string, trigger: AgentStopTrigger, teamFilter?: string | null) => void)
  | null = null;

export function setAgentStopHandler(
  handler: ((instanceId: string, trigger: AgentStopTrigger, teamFilter?: string | null) => void) | null,
): void {
  agentStopHandler = handler;
}

/** stopAgentRuntime 联动入口（handler 未绑定 / 抛错都只记日志——停止主链路不受影响）；
 *  触发源沿线透传（AL-R21），作用域过滤参数随停止目标透传（D9）。teamFilter 为
 *  undefined（成员级停止）时不传第三参——成员级调用形状与改动前逐字节一致 */
export function notifyAgentStopped(
  instanceId: string,
  trigger: AgentStopTrigger,
  teamFilter?: string | null,
): void {
  try {
    if (teamFilter === undefined) {
      agentStopHandler?.(instanceId, trigger);
    } else {
      agentStopHandler?.(instanceId, trigger, teamFilter);
    }
  } catch (err) {
    logger.warn('agent 停止通知处理失败', { instanceId, error: String(err) });
  }
}

/** 任务级用户动作（取消/暂停）——settleChainForTaskUserAction 的入参语义 */
export type TaskUserAction = 'cancelled' | 'paused';

/**
 * 启动那一刻的链身份（整分支评审修复波的补充修复）——补位启动的第二次复核与启动失败
 * 收口据此识别「这条链已不是当初要启动的那一轮」。轮次与句柄对象两个条件互补，缺一
 * 都有洞：
 *   - 原地复用（followup 复用链）：同一个对象，轮次 +1——只比对象拦不住；
 *   - 句柄被注册表的已落定容量上限（CHAIN_SETTLED_CAP）驱逐后同一 taskId 再注册：
 *     新建对象，轮次从 1 重新起算、可能与当初相等——只比轮次拦不住。
 * 原地复用 = 同对象、轮次变；驱逐重建 = 异对象、轮次可能相同。
 */
interface DispatchRoundIdentity {
  /** 启动那一刻句柄上的轮次（句柄不在册时为 undefined） */
  round: number | undefined;
  /** 启动那一刻的句柄对象本身（不在册时为 undefined） */
  handle: DispatchChainHandle | undefined;
}

/**
 * 此刻的链身份。调用点都紧跟在「链在途」的复核之后、与 await 之间没有让出点，句柄必然
 * 在册；万一不在（防御），取到的身份与任何在册句柄都不相等——比对一律判「已换轮」，
 * 是保守方向（旧续体放弃、不碰此刻占着这个 taskId 的那一轮）。
 */
function dispatchRoundIdentityOf(taskId: string): DispatchRoundIdentity {
  const handle = dispatchRegistry.get(taskId);
  return { round: handle?.round, handle };
}

/** 链此刻是否仍是启动时记下的那一轮：同一个句柄对象，且轮次相等（见 DispatchRoundIdentity） */
function isSameDispatchRound(taskId: string, launch: DispatchRoundIdentity): boolean {
  const chain = dispatchRegistry.get(taskId);
  return chain !== undefined && chain === launch.handle && chain.round === launch.round;
}

/**
 * cancelChain 注入链句柄的回执正文（逐字常量）：派发路由窗口内的账本补投影靠它把
 * cancelChain（→ 行 cancelled）与 settleChainsOnAgentStop 的用户停止（同为
 * userStopKind='runtime-stopped'，→ 行 failed）区分开——两者只能靠正文分辨。
 */
const CHAIN_USER_STOP_RECEIPT_BODY = '【系统回执】该子 agent 已被用户停止。';

/**
 * 从未开始执行的链因子 agent 运行时停止 / 重启而落定时，账本行的失败原因（可续派）。
 * settleChainsOnAgentStop（排队链的正常路径）与派发路由窗口内的账本补投影共用——两处
 * 必须同文案，单点定义。
 */
const AGENT_RUNTIME_STOPPED_FAILURE_REASON = {
  system: '子 agent 运行时已被系统重启，任务未开始执行（可续派）',
  user: '子 agent 运行时已停止，任务未开始执行（可续派）',
} as const;

/** 模块级任务级用户动作处理器（ensureRouterService 注入 / destroyRouterService 置空） */
let taskUserActionHandler: ((taskId: string, action: TaskUserAction) => void) | null = null;

export function setTaskUserActionHandler(
  handler: ((taskId: string, action: TaskUserAction) => void) | null,
): void {
  taskUserActionHandler = handler;
}

/** abortTaskExecution 联动入口（handler 未绑定 / 抛错都只记日志——任务生命周期主链路不受影响） */
export function notifyTaskUserAction(taskId: string, action: TaskUserAction): void {
  try {
    taskUserActionHandler?.(taskId, action);
  } catch (err) {
    logger.warn('任务级用户动作通知处理失败', { taskId, action, error: String(err) });
  }
}

// === B2/B3（安全 review 2026-09-24）：内部事件身份与 taskId 加固 ===

/** B3：taskId 进入注册表 / 文件名 / 提示文本前的合法形状（拒绝路径穿越与控制字符） */
const SAFE_TASK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** lane-status 同链推送最小间隔（P3 spec §6.3；phase 翻转不受此窗约束） */
export const LANE_STATUS_MIN_INTERVAL_MS = 5_000;

/** B3：taskId 进入提示文本前的净化——剥离控制字符（防伪造消息结构注入 PM 上下文） */
function safeTaskIdText(taskId: string): string {
  return taskId.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 64);
}

/**
 * 回执计数读真（2026-11-04 P0）：心跳判死 / 崩溃路径的子进程永不发
 * task_reply.tool_calls_used，旧实现直打印 `?? 0`——生产事故：49 处文件
 * 变更的链被回执报成「工具调用 0 次」误导编排。分级取数：
 *   1. 子进程上报 > 0 → 沿用（本回合精确值，回执语义「第 N 轮」）
 *   2. 审计管道按链 id 计数 > 0 → 审计实数（task_id 接线后的新链）
 *   3. 账本（journal_entries）按链 id 计数 > 0 → 降级「文件变更 N 处」
 *      （接线前的存量链 / 纯文件变更任务——如实标注计量口径）
 *   4. 全空 → 维持「工具调用 0 次」（真没干的诚实零）
 * 两个计数助手均永不抛错（DB 故障降级 0）——投递链韧性优先。
 */
function honestReceiptCount(taskId: string, reported: number | undefined): string {
  if (reported !== undefined && reported > 0) return `（工具调用 ${reported} 次）`;
  const audited = countToolCallsForTask(taskId);
  if (audited > 0) return `（工具调用 ${audited} 次）`;
  const changes = countJournalChangesForTask(taskId);
  if (changes > 0) return `（工具调用 0 次，文件变更 ${changes} 处）`;
  return `（工具调用 0 次）`;
}

/**
 * 裁决通知正文模板（标题、问题、候选方案、下达方式的既有拼接，原样保留）。
 * 单一来源：persistChainReceipt 的 needs_input 回执正文（统一回执）使用——
 * 旧 deliverAdjudicationToPm 直投通道已随投递队列退役（AL-R15）。
 */
function buildAdjudicationNoticeBody(
  chainIdText: string,
  round: number,
  adjudication: AdjudicationSignalPayload,
): string {
  const optionsText = (adjudication.options ?? [])
    .map((o) => `- ${o.id}：${o.label}${o.description ? `——${o.description}` : ''}`)
    .join('\n');
  return (
    `【需裁决】任务链 ${chainIdText}（第 ${round} 轮）：${adjudication.title}\n` +
    `--- 裁决问题 ---\n${adjudication.prompt}\n` +
    (optionsText.length > 0 ? `--- 候选方案 ---\n${optionsText}\n` : '') +
    '--- 结束 ---\n' +
    `子 agent 已挂起等待裁决。请队长拍板（可直接选定候选方案或另行决定），并以 dispatch_followup(${chainIdText}) 下达决定续作。`
  );
}

/**
 * B2（安全复审 R2 修正）：sender（agentUserId）→ assignmentId 反查结果。
 *
 * 三态而非二值：降级与拒绝必须区分——
 * - ok：解析成功（assignment 可与 dispatch_from / subAssignmentId 比对）
 * - degrade：环境性失败（DB 不可用）——降级放行 + 日志（桥层身份绑定仍是
 *   主防线：sender 无法跨身份伪造，环境失败不等于攻击）
 * - reject：会话不存在 / 发送者非该会话 workspace 成员 / 非法身份（owner/system/空）。
 *   这些状态可被攻击者经 envelope sessionId **主动安排**（跨 workspace 会话 /
 *   不存在的会话 → 反查必然落空），必须 fail-closed——否则 round-1 HIGH-A
 *   （持久化 owner 行注入 + 任意 PM 唤醒 + 第三方链 settle 劫持）经此复活。
 */
type SenderLookup =
  | { outcome: 'ok'; assignment: string }
  | { outcome: 'degrade' }
  | { outcome: 'reject' };

function resolveSender(sender: string | undefined, sessionId: string): SenderLookup {
  if (typeof sender !== 'string' || sender.length === 0 || sender === 'owner' || sender === 'system') {
    return { outcome: 'reject' };
  }
  let ws: string | null;
  try {
    ws = getSession(sessionId)?.workspaceId ?? null;
  } catch {
    return { outcome: 'degrade' };
  }
  // 合法子进程的内部事件必引用真实会话——不存在的会话是攻击面（伪造 sessionId）
  if (!ws) return { outcome: 'reject' };
  try {
    const row = getDb()
      .prepare(
        'SELECT instance_id FROM workspace_agent_members WHERE agent_user_id = ? AND workspace_id = ?',
      )
      .get(sender, ws) as { instance_id: string } | undefined;
    return row ? { outcome: 'ok', assignment: row.instance_id } : { outcome: 'reject' };
  } catch {
    return { outcome: 'degrade' };
  }
}

/**
 * 派发者是否为该会话的主 agent（leader）——C1 Task 2 周期锚点插入/追加的门
 * （spec §4 周期由会话主 agent 开启）。DB 失败 / 非成员 / 非 leader → false
 * （保守不落锚点——等待保持既有超时语义，宁少周期不可断会话）。
 */
function isSessionLeader(sessionId: string, assignmentId: string): boolean {
  try {
    const row = getDb()
      .prepare('SELECT is_leader FROM session_members WHERE session_id = ? AND instance_id = ?')
      .get(sessionId, assignmentId) as { is_leader: number } | undefined;
    return row?.is_leader === 1;
  } catch {
    return false;
  }
}

// === C1 Task 3：周期中用户输入注入——8s 合批窗口（spec §5.3 决议④修正版） ===
// 模块级状态（与 session-lane / dispatchRegistry 同法）：routeUserChat 入队、
// 定时器到期由持锁实例 fireCycleUserInject 合并单发；会话删除（deleteSessionOp）
// 与实例停机（stop）经清理钩子回收，防定时器泄漏与向死会话派发。

/** 同会话待注入合并窗口（Interfaces 契约：5-10s 窗口取 8000ms） */
export const INJECT_DEBOUNCE_MS = 8000;

/** 合批窗口内的一条待注入用户消息（原始入参 + 主进程展开后上下文） */
interface PendingCycleInject {
  input: RouteUserChatInput;
  expanded: ExpandedContext | undefined;
}

/** sessionId → 窗口内待注入条目（首条占窗，窗口到期合并单发） */
const pendingCycleInjects = new Map<string, PendingCycleInject[]>();
/** sessionId → 合批定时器（unref 不阻塞退出；会话删除/实例停机回收） */
const cycleInjectTimers = new Map<string, NodeJS.Timeout>();

// === 人工答复忙时排队（fix/agent-wake-reliability Task 3）===
// 用户答复 question / tool_gate 时队长的回合还在收尾——直接 routeUserChat 会把
// 答复 steer 进一个即将结束的回合，答复丢失。这里做模块级排队（与
// pendingCycleInjects 同法）：routeHumanAnswer 忙时入队；空闲边沿（onPmIdle →
// flushPendingHumanAnswers）按 assignmentId 遍历**所有**有排队项的会话叫起
// （R-P6：AgentRunner.maybeFireIdle 只在整 runner 空闲时触发、且只带最后结束
// 会话的 id，只 flush 该会话会让同 agent 其它会话的排队答复搁浅）；新回合开启
// （dispatchChatTask）清除更早的排队项——并发回合的历史已含答复行（任务 4 的
// deliverHumanAnswer 先落库再路由）。「task-config 已下发但子进程尚未读历史」
// 的窄窗口可能重复叫起一次——按 at-least-once 接受（设计 §9.6），不加子进程
// 侧 ack。清理点：stopAll（会话急停）/ stop（服务级停机）/ 会话解散
// （clearPendingHumanAnswers，任务 4 接线）。

export interface RouteHumanAnswerInput {
  /** 目标会话 id */
  sessionId: string;
  /** 目标队长实例 id */
  assignmentId: string;
  /** 答复正文（deliverHumanAnswer 已落库的系统行正文） */
  body: string;
  /** 可选：外部已生成的流 id（缺省 routeUserChat 自动 randomUUID） */
  streamSessionId?: string;
}

/** 一条排队中的人工答复 */
interface PendingHumanAnswer {
  body: string;
  streamSessionId?: string;
  /** 入队时刻（dispatchChatTask 开新回合时据此清除更早的项） */
  queuedAt: number;
  /** 目标队长实例 id：空闲边沿按它挑出本 leader 名下所有有排队项的会话 */
  assignmentId: string;
}

/** sessionId → 排队中的人工答复（模块级——进程内存态，stop 归零） */
const pendingHumanAnswers = new Map<string, PendingHumanAnswer[]>();

/** 会话解散时清（与 clearPendingCycleInject 同位置；导出给 im/session-ops，任务 4 接线） */
export function clearPendingHumanAnswers(sessionId: string): void {
  pendingHumanAnswers.delete(sessionId);
}

/** 测试钩子：浅拷贝快照（不暴露 live Map——测试不得改写队列本体） */
export function __pendingHumanAnswersForTest(): ReadonlyMap<string, readonly PendingHumanAnswer[]> {
  return new Map([...pendingHumanAnswers].map(([k, v]) => [k, [...v] as const]));
}

/** 测试钩子：清空全部排队项（用例隔离） */
export function __resetPendingHumanAnswersForTest(): void {
  pendingHumanAnswers.clear();
}

// === 会话停止标记（Task 7 必带项 3，INV-9）===
// stopAll 给会话打标记；叫起派发的异步链（await ensureRunner）恢复后据此复核，
// 「await 期间会话被停止」→ 放弃叫起。判「是否被停止」而非「投递状态在不在」：
// 硬超时收尾先 clear 投递队列再叫起，按状态存在性判会把超时收尾吞掉。
// 清除时机：新周期开启（maintainCycleAnchor 落新锚点）或用户下次发消息
// （routeUserChat 主路径派发）——两者都是用户明确让该会话继续工作的信号。

/** 已停止会话的标记集（进程内存态；stopAll 打标，新周期 / 用户发消息清除） */
const stoppedSessions = new Set<string>();

// === 收尾提醒标记（D22，与已退役守卫的拦截计数同一做法——进程内存态）===
// 键 `${sessionId}#${cycleNo}`：本周期已提醒过一次。周期闭合时清除（应用重启
// 后会多提醒一次，可接受——设计 §6.6）。

/** 已提醒标记：`sessionId#cycleNo` → true */
const cycleReminderMarks = new Set<string>();

// === 会话安静边沿（spec 2026-12-29-system-tray §5.2.2 / §5.2.3）===
// 该会话 leader 的回合收尾后没有新回合被叫起、没有周期开着、没有在途链——
// 托盘「一轮做完了」的一路信号。发射点全部在 onPmIdle（按 §5.2.2 的表逐行）；
// 用户自己按的停止（stoppedSessions，stopAll 打标）不通知。

/** 会话安静的类别（spec §5.2.2）：done=正常收尾后安静；budget_exhausted=预算
 *  耗尽挂起；forced=其它强制收尾（出错 / 被中断 / 循环检测终止 / 崩溃） */
export type SessionQuietKind = 'done' | 'budget_exhausted' | 'forced';

/** 会话安静事件（addSessionQuietListener 的载荷形状） */
export interface SessionQuietEvent {
  sessionId: string;
  kind: SessionQuietKind;
}

// 托盘监听器集（R-1 裁定：集合逻辑收进 util/listener-set 共享助手）
const sessionQuietListeners = createListenerSet<SessionQuietEvent>();

/** 会话安静监听口（托盘订阅；onPmIdle 各边沿的发射面） */
export function addSessionQuietListener(fn: (e: SessionQuietEvent) => void): () => void {
  return sessionQuietListeners.add(fn);
}

/**
 * 会话安静通知（onPmIdle 各边沿调用；也可被测试直调）。emit 逐监听器隔离、
 * 绝不向外抛——空闲边沿是收尾路径，订阅方异常不得打断它。
 */
export function notifySessionQuiet(sessionId: string, kind: SessionQuietKind): void {
  sessionQuietListeners.emit({ sessionId, kind }, (err) =>
    logger.warn('session-quiet 监听器抛错（已隔离）', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
}

/** 测试用：清空停止标记与提醒标记（用例隔离）；一并清空会话安静监听器集
 *  （spec §5.2.2「测试清扫：__resetIdleEdgeStateForTest 一并置空」） */
export function __resetIdleEdgeStateForTest(): void {
  stoppedSessions.clear();
  cycleReminderMarks.clear();
  sessionQuietListeners.clear();
}

/** 测试用：读取停止标记与提醒标记的快照（只读——B5 / L16 的生命周期断言面） */
export function __idleEdgeStateForTest(): { stopped: string[]; reminders: string[] } {
  return { stopped: [...stoppedSessions], reminders: [...cycleReminderMarks] };
}

/** 原子取走该会话的全部待注入条目（清队列 + 清定时器并返回条目） */
function takePendingCycleInjects(sessionId: string): PendingCycleInject[] {
  const entries = pendingCycleInjects.get(sessionId) ?? [];
  pendingCycleInjects.delete(sessionId);
  const timer = cycleInjectTimers.get(sessionId);
  if (timer) {
    clearTimeout(timer);
    cycleInjectTimers.delete(sessionId);
  }
  return entries;
}

/**
 * 会话清理钩子（deleteSessionOp / RouterService.stop / 测试拆卸调用）：清该
 * 会话的注入缓冲与定时器（Review Focus ④）。幂等；不存在的会话 no-op。
 * 丢弃语义——周期闭合路径的消息回流见 RouterService.endCycle（终审 I-1）。
 */
export function clearPendingCycleInject(sessionId: string): void {
  takePendingCycleInjects(sessionId);
}

/** 测试用：清空全部周期注入合批状态（用例隔离） */
export function __resetCycleInjectForTest(): void {
  for (const timer of cycleInjectTimers.values()) clearTimeout(timer);
  cycleInjectTimers.clear();
  pendingCycleInjects.clear();
}

/** 合批上下文合并：全部上下文数组按窗口内顺序拼接（多消息的 skill/文件/文件夹/图/会话引用全保留） */
function mergeExpandedContexts(items: ExpandedContext[]): ExpandedContext | undefined {
  if (items.length === 0) return undefined;
  if (items.length === 1) return items[0];
  const folders = items.flatMap((c) => c.folders ?? []);
  const sessions = items.flatMap((c) => c.sessions ?? []);
  return {
    skills: items.flatMap((c) => c.skills),
    files: items.flatMap((c) => c.files),
    ...(folders.length > 0 ? { folders } : {}),
    images: items.flatMap((c) => c.images),
    droppedImages: items.flatMap((c) => c.droppedImages),
    ...(sessions.length > 0 ? { sessions } : {}),
  };
}

/** 合批条目 → 注入正文（单条原文；多条按窗口内顺序合成带序号） */
function mergedInjectBody(entries: PendingCycleInject[]): string {
  return entries.length === 1
    ? entries[0]!.input.body
    : entries.map((e, i) => `[用户补充 ${i + 1}/${entries.length}] ${e.input.body}`).join('\n\n');
}

/** RouterService 构造选项 */
export interface RouterServiceOpts {
  /** 运行键（runtimeKey(scope)）→ runner：基础作用域键 = instanceId，团队作用域键 = instanceId@teamId */
  runners: Map<string, AgentRunner>;
  /**
   * 任务调度器——v2.0.1（spec §9）pickup 链路砍除后不再接线，字段仅作
   * 2.1 预留（可选）；RouterService 现役三条路由均不经过 dispatcher。
   * routeUserChat 是即时响应，不走 assigned 任务队列。
   */
  dispatcher?: TaskDispatcher;
  /**
   * 自动拉起（v25 Task 9，spec §4.6「目标成员离线时自动拉起」）：runner 缺失时
   * 先经此回调走 agent start 链（构建 spawn opts + 注册 runner），完成后再派发。
   * 未注入（测试/旧构造）时保持旧语义：runner 缺失 → warn 跳过。
   * scope 由 RouterService 按会话解析后传入（团队会话拉起团队作用域，2026-12-01
   * 团队作用域设计 §4.2）；生产接线 router-bootstrap → start-chain 的
   * ensureMemberRuntime(instanceId, scope, opts)。RouterService 两种作用域都显式传 scope；
   * 第三参是这次拉起所在的会话（验收缺陷修复波，2026-12-18）：未配置模型的成员据此按该会话
   * 的临时模型拉起（spec 2026-12-15 附录 C R-P14）。
   */
  ensureRunner?: (
    assignmentId: string,
    scope?: RuntimeScope,
    opts?: MemberRuntimeOptsContext,
  ) => Promise<void>;
}

/** routeUserChat 的 plain 入参——任意输入源（event shape 适配、IPC、CLI）共用 */
export interface RouteUserChatInput {
  /** 目标会话 id（session_id 或未来的 CLI session id） */
  sessionId: string;
  /**
   * 目标成员的实例 id（instanceId）。**不是** runners Map 的键——挂团会话下键是
   * `runtimeKey({ instanceId, teamId })`，取 runner 一律经 `runnerFor(sessionId, assignmentId)`
   */
  assignmentId: string;
  /** 用户输入正文 */
  body: string;
  /** 可选：外部已生成的流 id；缺省自动 randomUUID() */
  streamSessionId?: string;
  /** v2.3：系统 kickoff 消息（车道无条件派发；steer 分流跳过） */
  systemKickoff?: boolean;
  /** v2.3：kickoff 来源任务 id（车道注册；手输为 null） */
  sourceTaskId?: string | null;
  /** v2.11：输入框上下文（metadata 级；展开为 ExpandedContext 后随 task-config / steer 下发） */
  context?: MessageContext;
  /** 叫起回合标记（设计 §6.7）：'wake' = 回执投递叫起的回合（TaskConfig 透传） */
  turnKind?: 'wake';
}

/**
 * RouterService 内部消费的 event 形状（历史沿用 Matrix event 的方法式接口）。
 * 桥接层（internal-event-bridge）从子进程 IPC 消息按此 shape 构造。
 */
export interface InternalEvent {
  getType(): string;
  getContent(): Record<string, unknown>;
  getSender(): string | undefined;
  getRoomId(): string | undefined;
}

export class RouterService {
  /** v2.9：心跳死亡清扫计时器（start() 武装 / stop() 清除；unref 不阻塞退出） */
  private sweepTimer?: NodeJS.Timeout;

  /**
   * 每会话回执投递队列（设计 §6.4）：端口在本类方法上装配——isCycleOpen /
   * inFlightCount / isLeaderBusy / inject / wake。字段初始化序：箭头函数只捕获
   * this，调用时才解引用其余实例成员，无初始化顺序问题。
   */
  private readonly receiptDelivery = new ReceiptDelivery({
    isCycleOpen: (sessionId) => hasOpenCycle(sessionId).open,
    inFlightCount: (sessionId) => countInFlightCycleChains(sessionId),
    isLeaderBusy: (sessionId, pmAssignmentId) => {
      // runner.hasActiveForSession（既有公开只读面）——typeof guard：测试的
      // 结构子集 mock 无此方法时保守视为不忙（走叫起路径）
      const runner = this.runnerFor(sessionId, pmAssignmentId);
      if (!runner || typeof runner.hasActiveForSession !== 'function') return false;
      return runner.hasActiveForSession(sessionId);
    },
    inject: (item) => this.injectReceipt(item),
    wake: (items, variant) => {
      // AL-R17：叫起失败不向调用方抛错（回执行已落库，落定路径不能被投递失败
      // 炸掉）、error 留痕（含会话与任务号）、不自动重试（运行时拉不起来时重试
      // 只会循环；用户下次发消息时回合从历史读到回执行）
      void this.wakeForReceipts(items, variant).catch((err: unknown) =>
        logger.error('回执叫起派发失败（回执行已落库，不重试）', {
          sessionId: items[0]?.sessionId,
          taskIds: items.map((i) => i.taskId),
          variant,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    },
  });

  /**
   * 车道登记监听（D20 / §6.4 待发集合清理）：主 agent 因任何原因开启新回合
   * （用户消息 / 人工答复 / 叫起 / kickoff）→ 待发回执已在其历史里（行已落库 +
   * cycleCtx.receipts 原子重放），清空待发集合并解除挂起。退订句柄在 stop() 回收。
   */
  private readonly unsubLaneRegistered = onLaneRegistered((sessionId, entry) => {
    if (isSessionLeader(sessionId, entry.assignmentId)) {
      this.receiptDelivery.onLeaderTurnStarted(sessionId);
    }
  });

  constructor(private readonly opts: RouterServiceOpts) {}

  /** 流程测试读取队列状态（仓库 __xxxForTest 惯例） */
  __receiptDeliveryForTest(): ReceiptDelivery {
    return this.receiptDelivery;
  }

  /**
   * 按会话解析作用域后取 runner（2026-12-01 团队作用域设计 §4.2 / §7.1）。
   * 会话挂团 → 团队作用域键；否则 → 基础作用域键（= instanceId）。
   * 会话不存在（或读库故障）→ undefined + warn：不静默回落基础作用域。
   */
  private runnerFor(sessionId: string, instanceId: string): AgentRunner | undefined {
    const scope = scopeForSession(sessionId, instanceId);
    if (!scope) {
      logger.warn('会话作用域解析失败，放弃取 runner', { sessionId, assignmentId: instanceId });
      return undefined;
    }
    const { runners } = this.opts;
    return runners.get(runtimeKey(scope));
  }

  /**
   * runner 缺失时的自动拉起（同 runnerFor 的作用域解析）。作用域解析不出 → 不拉起、返回 false；
   * ensureRunner 未注入 → false；拉起抛错 → 原样上抛给调用方（调用方已有各自的 warn / 回执路径）。
   * 返回 true 仅表示 ensureRunner 已调用。
   *
   * 两种作用域都显式带上 scope 与 `{ sessionId }`（验收缺陷修复波，2026-12-18）：会话 id 是
   * 未配置成员的冷启动出路的查找键（重算链按它查本会话对该成员的临时模型，spec 2026-12-15
   * 附录 C R-P14）——四个自动拉起点（routeUserChat / 叫起 / routeDispatch / 补位启动）
   * 都经这里，会话 id 在调用栈上现成带着。
   */
  private async pullUpRunner(sessionId: string, instanceId: string): Promise<boolean> {
    const scope = scopeForSession(sessionId, instanceId);
    if (!scope) {
      logger.warn('会话作用域解析失败，放弃自动拉起', { sessionId, assignmentId: instanceId });
      return false;
    }
    const { ensureRunner } = this.opts;
    if (!ensureRunner) return false;
    await ensureRunner(instanceId, scope, { sessionId });
    return true;
  }

  /**
   * Plain 参数入口——不依赖 event shape。
   * 把 plain 入参构造为 ephemeral chat TaskConfig 派发给目标 runner。
   *
   * 不经过 TaskDispatcher——ephemeral chat 是即时响应，不走 assigned 任务队列。
   *
   * @returns 派发完成（runner.executeTask 自身 resolve 后本方法 resolve）；
   *          runner 不存在时静默跳过并 warn 日志，不抛错；本回合的模型不可用时
   *          （会话临时模型不可用，或成员三层都没有模型）同样不抛错（失败气泡已写入会话，
   *          见方法尾部的收口；kickoff 轮除外——照旧上抛）。
   */
  async routeUserChat(input: RouteUserChatInput): Promise<void> {
    let runner = this.runnerFor(input.sessionId, input.assignmentId);
    if (!runner) {
      // Task 9 自动拉起：接待者 lastRunning=false（无 runner）→ start 后派发。
      // 拉起失败不向调用方抛错——消息已落库，发送链路不因 agent 启动失败而失败。
      try {
        await this.pullUpRunner(input.sessionId, input.assignmentId);
      } catch (err) {
        logger.warn('routeUserChat 自动拉起失败，放弃派发', {
          assignmentId: input.assignmentId,
          error: err instanceof Error ? err.message : String(err),
        });
        this.writeSpawnFailureBubble(input, err);
        return;
      }
      runner = this.runnerFor(input.sessionId, input.assignmentId);
    }
    if (!runner) {
      logger.warn('routeUserChat 未找到 runner', { assignmentId: input.assignmentId });
      this.writeSpawnFailureBubble(input, `runner 未找到（assignmentId=${input.assignmentId}）`);
      return;
    }

    // v2.11：上下文在 steer 分支前展开一次，executeTask 与 steer 两分支共用
    //（expander 永不抛错，无需 try/catch；workspaceId 解析失败降级 null →
    //  文件引用全降级，消息派发不受影响）
    const expandedContext = input.context
      ? await expandMessageContext(this.resolveWorkspaceId(input.sessionId), input.context)
      : undefined;

    // 周期中用户输入注入（C1 Task 3，spec §5.3 决议④修正版 / Task 1 判定接线）：
    // 用户手输消息（非 kickoff、非任务宿主通知）在有未闭合周期锚点时改走注入
    // 路径——8s 合批窗口内同会话合并单发（queueCycleUserInject），窗口内不派发
    // 新回合（周期结构不打断）。hasOpenCycle 查询失败自兜底 {open:false}
    // （宁可少周期不可断会话），此处不因此抛错。
    if (!input.systemKickoff && input.sourceTaskId == null) {
      const cycle = hasOpenCycle(input.sessionId);
      if (cycle.open) {
        // C1-I2 死流探活：注入目标 = 该输入目标 agent 自己的在跑流（AL-R9 表，
        // I-5——单条目被其他成员覆盖后队长回合仍可寻址）。车道缺失 / runner 不在位 /
        // 目标 agent 无活跃回合（终文已出而锚点未闭合 / 回合已结束）时，防抖到期
        // 的 steer 必然失败回落派发——入队前先探活，死流跳过 8s 防抖直接落穿
        // 到下方正常派发路径（steer 分流对死流天然 no-op false），缓解「每条
        // 消息白等 8s」；流活 → 照旧入队防抖注入（合批语义不变）。
        if (!this.cycleInjectLaneAlive(input.sessionId, input.assignmentId)) {
          logger.info('周期锚点 open 但队长流探活失败——跳过注入防抖立即派发', {
            sessionId: input.sessionId,
            cycleNo: cycle.cycleNo,
          });
        } else {
          logger.info('周期进行中收到用户消息——进入注入合批窗口', {
            sessionId: input.sessionId,
            cycleNo: cycle.cycleNo,
          });
          this.queueCycleUserInject(input, expandedContext);
          return;
        }
      }
    }

    // 同步占道（autonomous-leader D20 / INV-2）：kickoff 既有覆盖语义不变——
    // 不占道、不 steer，无条件派发；其余输入走共享占道循环（派发前先占道，
    // 车道被本 agent 占用时优先注入当前回合，堵住两个入口前后脚各开一个回合
    // 的窗口——原 v2.3 steer 分流分支已并入循环的 a/b 两步）
    if (input.systemKickoff === true) {
      await this.dispatchChatTask(runner, input, expandedContext);
      return;
    }
    // 用户发消息（主路径派发）：该会话的停止标记清除（用户明确让会话继续——
    // 停止标记复核据此恢复放行；kickoff 分支不清——kickoff 是任务宿主回合，
    // 不是用户对会话的恢复操作）
    stoppedSessions.delete(input.sessionId);
    try {
      await this.dispatchClaimingLane(runner, input, expandedContext);
    } catch (err) {
      // 本回合的模型不可用（spec 2026-12-15 §6.5 与附录 C R-P14）：会话临时模型组不出载荷，或
      // 成员三层都没有模型——用户手输消息的回合没有启动，AgentRunner 已把失败气泡写进会话。
      // 这里收口、不上抛，与拉起失败同口径（writeSpawnFailureBubble 只写气泡、不向调用方抛）。
      // 上抛的话 session:send 拒绝，renderer 会把已经落库的用户消息恢复进输入框：时间线里有
      // 正文和气泡、输入框里又出现同一段正文，修好模型后一回车就重发一遍。只认这一个错误类：
      // 其余失败语义不变。kickoff 轮走上面的分支不经此处，照旧上抛（executor 据此把任务转
      // failed）；回执叫起 / 周期注入回落 / 人工答复叫起各有 catch，只留气泡。车道无需收拾：
      // 登记只在派发成功之后，占道由 dispatchChatTask 的 catch 释放。
      if (err instanceof TurnModelUnavailableError) {
        logger.info('本回合的模型不可用（会话临时模型不可用，或成员没有配置模型）：用户消息的回合未启动，失败提示已写入会话（不向发送方上抛）', {
          sessionId: input.sessionId,
          assignmentId: input.assignmentId,
          error: err.message,
        });
        return;
      }
      throw err;
    }
  }

  /**
   * 人工答复路由（fix/agent-wake-reliability Task 3；任务 4 的
   * deliverHumanAnswer 改走这里，取代忙时 steer）。分流：
   *   - 未闭合周期 → 走既有 routeUserChat 注入合批路径（周期结构不打断，
   *     8s 窗口合并单发——不排队，B6）
   *   - 队长闲（无车道条目且无占道标记）→ 直接 routeUserChat 派发（既有语义，
   *     B5）
   *   - 队长忙（回合在跑或占道在途）→ 排队，不再 steer——旧路径会把答复注进
   *     一个即将结束的回合，答复丢失；空闲边沿（onPmIdle →
   *     flushPendingHumanAnswers）叫起新回合消费（B1 / B2）。答复正文行由
   *     调用方（deliverHumanAnswer）先行落库，排队期间新开的回合从历史读到，
   *     不会因此丢答复
   */
  async routeHumanAnswer(input: RouteHumanAnswerInput): Promise<void> {
    if (hasOpenCycle(input.sessionId).open) {
      await this.routeUserChat(input);
      return;
    }
    const busy =
      getLaneOf(input.sessionId, input.assignmentId) !== null ||
      hasLaneClaim(input.sessionId, input.assignmentId);
    if (!busy) {
      await this.routeUserChat(input);
      return;
    }
    const item: PendingHumanAnswer = {
      body: input.body,
      ...(input.streamSessionId !== undefined ? { streamSessionId: input.streamSessionId } : {}),
      queuedAt: Date.now(),
      assignmentId: input.assignmentId,
    };
    const cur = pendingHumanAnswers.get(input.sessionId);
    if (cur) cur.push(item);
    else pendingHumanAnswers.set(input.sessionId, [item]);
    logger.info('人工答复已排队（目标回合在跑）', {
      sessionId: input.sessionId,
      assignmentId: input.assignmentId,
      count: pendingHumanAnswers.get(input.sessionId)!.length,
    });
  }

  /**
   * 空闲边沿的人工答复叫起（onPmIdle 第 2.5 步，R-P6 / R-P9 / R-P11）：按
   * assignmentId 遍历**所有**有排队项的会话逐会话复核并叫起——同一 agent 可能
   * 在多个会话各有回合，空闲边沿只带最后结束会话的 id，只 flush 该会话会让同
   * agent 其它会话的排队答复搁浅。**返回值只看结束会话本身是否被叫起**
   * （R-P9）：兄弟会话的叫起不跳过结束会话的闭合 / 收尾提醒 / 交接行——否则
   * 结束会话唯一的空闲边沿被吞，自然闭合（§6.6）、一次性提醒（D22）与交接行
   * （§7.5）都不再有机会发生。flush 时某会话有本 agent 的在途派发（占道标记
   * 在场，R-P11）→ 该会话整份让位删除：并发回合的历史已含答复行（行已落库），
   * 它自己的清除块随后收尾；只有车道条目在场（另一作用域的在跑回合 / 陈旧
   * 条目）→ **保留队列跳过**——那个回合开始于答复入队之前，历史不含答复行，
   * 删了就是丢；它自己回合结束的边沿会再来 flush。叫起经 routeUserChat
   * fire-and-forget（失败只留痕——答复行已落库，用户下次发消息时回合从历史
   * 读到；不自动重试，同 wakeLeader 的 AL-R17 口径）。
   * @returns **结束会话**是否被叫起（真则 onPmIdle 到此为止，闭合判定留给
   *          叫起回合自己的空闲边沿；只叫起了兄弟会话 → 继续走闭合判定）
   */
  private flushPendingHumanAnswers(endingSessionId: string, assignmentId: string): boolean {
    // 逐会话复核（B5）：空闲边沿时该 agent 的全部回合已归零，但排队项可能
    // 散在同 agent 名下的多个会话——不能只处理最后结束的那个会话
    let wokeEnding = false;
    for (const [sessionId, items] of [...pendingHumanAnswers]) {
      if (!items.some((i) => i.assignmentId === assignmentId)) continue;
      // R-P11：本会话该 agent 的在途派发（占道标记在场）→ 让位删除，它的清除
      // 块会收尾；只有车道条目在场（另一作用域的在跑回合 / 陈旧条目）→ 保留
      // 队列跳过——派发与车道条目的关键差别：在途派发的回合历史必含答复行
      //（答复先落库后路由），另一作用域的在跑回合未必
      if (hasLaneClaim(sessionId, assignmentId)) {
        pendingHumanAnswers.delete(sessionId);
        logger.info('人工答复排队项让位给并发新回合', { sessionId, assignmentId, count: items.length });
        continue;
      }
      if (getLaneOf(sessionId, assignmentId)) continue;
      pendingHumanAnswers.delete(sessionId);
      const body = items.map((i) => i.body).join('\n\n');
      const streamSessionId = [...items].reverse().find((i) => i.streamSessionId)?.streamSessionId;
      logger.info('人工答复排队项叫起新回合', { sessionId, assignmentId, count: items.length });
      if (sessionId === endingSessionId) wokeEnding = true;
      void this.routeUserChat({
        sessionId,
        assignmentId,
        body,
        ...(streamSessionId !== undefined ? { streamSessionId } : {}),
      }).catch((err: unknown) => {
        logger.warn('人工答复叫起失败（答复行已落库）', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
    return wokeEnding;
  }

  /**
   * 共享占道循环（autonomous-leader D20 / INV-2 §6「同步占道」）：routeUserChat
   * 主路径 / 周期注入回落共用。每「趟」判定序（命中即执行，至多 3 趟）：
   *   a. 车道条目属于本 agent 且 steer 可用 → 注入当前回合（skipSteer 只跳过
   *      第一趟的这次调用，之后置为假——第二趟起条目若仍在场仍可注入）；
   *   b. 条目属于本 agent 却没注入成功（死通道：那条流已经不在场，或调用方
   *      明令不得注入）→ 收掉条目——必须在 c/d 之前做，否则带死条目时先后
   *      到达的两条输入都会「直接派发」各开一个回合，正是本机制要堵的洞；
   *   c. 本 agent 有在途派发（占道标记在场，车道尚未登记）→ 等登记（等待方
   *      只被本 agent 的登记或占道释放唤醒，无关事件不烧重试预算）；
   *   d. 占道派发；读状态与占道之间被抢先（LaneBusyError）→ 等登记重试。
   * 第 3 趟仍占不到道回落直接派发（skipLaneClaim，消息不丢）——等待总有生产者：
   * 占道持有方就是 dispatchChatTask 的 try/catch，executeTask 必然落定（运行时
   * 启动有 30 秒就绪超时），无需超时兜底。
   */
  private async dispatchClaimingLane(
    runner: AgentRunner,
    input: RouteUserChatInput,
    expandedContext: ExpandedContext | undefined,
    opts?: { skipSteer?: boolean; receipts?: ReceiptItem[] },
  ): Promise<void> {
    // typeof guard（原 steer 分流同款）：真实 AgentRunner 必有 steer；测试中
    // mock 是结构子集（仅 executeTask/notifyTaskReply）时视为不可注入
    let skipSteer = opts?.skipSteer === true;
    for (let trip = 1; trip <= 3; trip++) {
      // a 步注入目标按 (会话, agent) 在跑表取本 agent 自己的回合（AL-R9）——
      // 单条目车道被其他成员的回合覆盖后，队长的在跑回合仍可寻址可注入
      const mineEntry = getLaneOf(input.sessionId, input.assignmentId);
      // a. 注入当前回合
      if (mineEntry && typeof runner.steer === 'function' && !skipSteer) {
        // B1：receipts 在场（回执叫起撞车）→ 逐条走 §6.8 忙时注入通道
        //（injectKind='receipt' + receipt 载荷 + forceRoll + 回执全文自包含，
        // 按 receipt 状态贴标签、不落成用户行）。length 门（[].every 恒真——
        // 上游 wakeForReceipts 有空批门，此处再守一道）。B13 同款：注入抛错
        // 按「未注入」处理（warn 留痕、继续批次判定）——不包护会冒到
        // wakeLeader 的 catch 把整批叫起变成 error 留痕。全部成功才视为已
        // 注入并登记待确认（D19：注入不登记 = 丢已读确认与空闲重投）；任一
        // 失败落回 b/c/d（死通道收条目 / 占道派发——失败条目由新回合从历史
        // 读到；极端时序下已成功条目会与清单行并存，可接受——同一流同一时刻
        // 的 steer 成败一致，常态是全部成功或全部失败）。
        // 回应义务（设计 2026-12-16-user-interjection-response R1，调用点矩阵第 2
        // 行）：不带 receipts 的输入里，经 routeUserChat 到达的都是人的指令或
        // 答复 → steer 显式带 respond，子进程读到后下一轮不带工具、先回应再继续
        // 干活；叫起回合（turnKind='wake'——收尾提醒 / 超时收尾撞上在跑回合）不是
        // 用户插话，维持三参、不带（上面的回执通道同样不带）
        if (opts?.receipts && opts.receipts.length > 0) {
          const items = opts.receipts;
          let allInjected = true;
          for (const item of items) {
            let ok = false;
            try {
              ok = this.injectReceipt(item);
            } catch (err) {
              logger.warn('撞车注入端口抛错，按未注入处理（批次将落回叫起判定）', {
                sessionId: input.sessionId,
                taskId: item.taskId,
                round: item.round,
                status: item.status,
                error: err instanceof Error ? err.message : String(err),
              });
            }
            if (!ok) {
              allInjected = false;
              break;
            }
          }
          if (allInjected) {
            // D19（Important 1）：与队列 inject 分支成功后的登记同一写法——
            // 未回已读的条目在空闲边沿照常重投
            this.receiptDelivery.markInjected(items);
            return;
          }
        } else if (input.turnKind === 'wake') {
          if (runner.steer(mineEntry.streamSessionId, input.body, expandedContext)) return;
        } else if (
          runner.steer(mineEntry.streamSessionId, input.body, expandedContext, undefined, undefined, {
            respond: true,
          })
        ) {
          // R6 可观测性：普通插话注入成功留痕（此前这条路径零日志，排查只能靠
          // 读思考内容）；叫起回合撞车不记——文案说的是用户消息
          logger.info('用户消息已注入当前回合', {
            sessionId: input.sessionId,
            streamSessionId: mineEntry.streamSessionId,
          });
          return;
        }
      }
      skipSteer = false;
      // b. 死通道：本 agent 的条目在场却没注入成功 → 收掉死条目再走派发
      if (mineEntry) {
        logger.info('steer 通道已关，回退正常派发', {
          sessionId: input.sessionId,
          streamSessionId: mineEntry.streamSessionId,
        });
        clearLaneIfMatch(input.sessionId, mineEntry.streamSessionId);
      }
      // c. 本 agent 在途派发未登记 → 等登记（或占道释放）后重判
      if (hasLaneClaim(input.sessionId, input.assignmentId)) {
        if (await this.waitLaneRegisteredOrDispatchDirect(trip, runner, input, expandedContext)) return;
        continue;
      }
      // d. 占道派发
      try {
        await this.dispatchChatTask(runner, input, expandedContext);
        return;
      } catch (err) {
        if (err instanceof LaneBusyError) {
          // 读状态与占道之间被本 agent 的另一条输入抢先 → 等登记重试；
          // 其它错误原样抛出（等登记 / 第 3 趟回落与 c 步共用同一写法——D9）
          if (await this.waitLaneRegisteredOrDispatchDirect(trip, runner, input, expandedContext)) return;
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * 占道循环的「等登记或第 3 趟回落」（D9 收敛——c 步与 d 步 LaneBusyError
   * 分支曾各持一份逐字相同的五语句块）：第 3 趟仍占不到道 → 回落直接派发
   * （skipLaneClaim，消息不丢）并返回 true（调用方随即 return）；否则等登记
   * 唤醒返回 false（调用方 continue 进下一趟）。无需超时兜底——等待总有
   * 生产者（占道循环 docstring 同口径）。
   */
  private async waitLaneRegisteredOrDispatchDirect(
    trip: number,
    runner: AgentRunner,
    input: RouteUserChatInput,
    expandedContext: ExpandedContext | undefined,
  ): Promise<boolean> {
    if (trip === 3) {
      await this.dispatchChatTask(runner, input, expandedContext, { skipLaneClaim: true });
      return true;
    }
    await whenLaneRegistered(input.sessionId, input.assignmentId);
    return false;
  }

  /**
   * 正常派发尾巴（routeUserChat 主路径 / 周期注入回落 / 回执叫起共用）：同步占道 →
   * vision 双解析 → 构造 ephemeral TaskConfig → executeTask → 会话车道注册。
   *
   * 同步占道（autonomous-leader D20 / INV-2）：函数体第一件事是占道——
   * kickoff（input.systemKickoff，既有覆盖语义不变）与占道循环第 3 趟回落
   * （opts.skipLaneClaim）不占道；否则 tryClaimLane 失败即抛 LaneBusyError，
   * 此刻任何其它工作（vision 解析 / 周期语境 / TaskConfig 构造）都还没做。
   * 占道成功后派发失败先释放占道再原样抛出；成功路径由 registerLane 清标记。
   */
  private async dispatchChatTask(
    runner: AgentRunner,
    input: RouteUserChatInput,
    expandedContext: ExpandedContext | undefined,
    opts?: { skipLaneClaim?: boolean },
  ): Promise<void> {
    let releaseClaim: (() => void) | null = null;
    if (input.systemKickoff !== true && opts?.skipLaneClaim !== true) {
      releaseClaim = tryClaimLane(input.sessionId, input.assignmentId);
      if (!releaseClaim) throw new LaneBusyError(input.sessionId, input.assignmentId);
    }
    try {
      // 多模态（spec 2026-09-26-image-input-multimodal §8 场景 2）：消息带图才解析
      // 团队路由提示（DB 查询门控在 images 非空上——无图消息零额外开销）；快速/
      // 单 agent 会话、接待者可视觉、无 vision 成员 → undefined（不附字段）
      const visionHint =
        input.context?.images && input.context.images.length > 0
          ? this.buildVisionHint(input.sessionId, input.assignmentId)
          : undefined;

      // 多模态能力每消息现解析（2026-09-26 P0）：带图消息附 vision——用户改开关
      // 后下一条消息即生效，不受 warm runtime AGENT_CONFIG 定型影响（v2.2 教义）；
      // 门控在输入意图（pre-expand，与 visionHint 同门）——展开即便丢弃图片，
      // runtime 降级/占位行仍需正确 vision；无图消息零查询开销不附
      const visionNow =
        (input.context?.images?.length ?? 0) > 0
          ? this.resolveTargetVision(input.sessionId, input.assignmentId)
          : undefined;

      // P1 Task 8（设计 2026-11-24 §6.7）：周期未闭合时新回合携带周期语境与
      // 已有回执（典型：上一回合异常结束、周期未闭合的续作场景——回执重放随
      // task-config 原子下发，补齐新子进程空缓存）。无周期 → 字段缺席（旧形态
      // 零变化）。buildCycleTurnContext 内 hasOpenCycle 查询失败自兜底 undefined
      // （宁少周期不可断会话），不阻断派发。
      const cycleCtx = buildCycleTurnContext(input.sessionId);

      const task: TaskConfig = {
        taskId: null,
        // 任务宿主回合标记（turn reconciliation spec §6）：kickoff 来源任务 ID
        // 沿既有 sourceTaskId 透传链织入（executor sendKickoff → sendUserMessage →
        // 此处）。不走 taskId 通道——taskId 非空会触发 agent-runner 的 task-driven
        // 生命周期语义（task-end 终态自动转换），kickoff 流必须保持 ephemeral。
        ...(input.sourceTaskId ? { hostTaskId: input.sourceTaskId } : {}),
        executionSessionId: input.sessionId,
        body: input.body,
        streamSessionId: input.streamSessionId ?? randomUUID(),
        ...(expandedContext ? { context: expandedContext } : {}),
        ...(visionHint ? { visionHint } : {}),
        ...(visionNow !== undefined ? { vision: visionNow } : {}),
        ...(cycleCtx ? { cycleCtx } : {}),
        // 叫起回合标记（设计 §6.7）：随 task-config 下发（缺省不带——wire 零变化）
        ...(input.turnKind ? { turnKind: input.turnKind } : {}),
      };
      await runner.executeTask(task);
      // 新回合开启：清除更早的人工答复排队项（fix/agent-wake-reliability
      // Task 3）——本回合的 task-config 已下发，历史已含此前落库的答复行；
      // 排队项再叫起就是重复回合。「task-config 已发、子进程尚未读历史」的
      // 窄窗口可能漏清一次 → 重复叫起一次，按 at-least-once 接受（设计 §9.6，
      // 不加子进程侧 ack）。queuedAt <= dispatchedAt 判「更早」：本块与
      // executeTask 之间无让出点，此刻新入队的项不可能早于该时刻。
      // assignmentId 过滤（R-P10）：本块也处理同会话其他成员的回合（kickoff /
      // 成员派发）——成员的回合不是排队项的收件人，其历史也不含队长的答复行，
      // 清了队长的项就丢（队长的下一个边沿 flush 到空队列 → 无叫起）
      const dispatchedAt = Date.now();
      const queued = pendingHumanAnswers.get(input.sessionId);
      if (queued) {
        const keep = queued.filter(
          (i) => i.queuedAt > dispatchedAt || i.assignmentId !== input.assignmentId,
        );
        const removed = queued.length - keep.length;
        if (keep.length === 0) pendingHumanAnswers.delete(input.sessionId);
        else pendingHumanAnswers.set(input.sessionId, keep);
        if (removed > 0) {
          logger.info('新回合已开启，清除更早的人工答复排队项', {
            sessionId: input.sessionId,
            removed,
          });
        }
      }
      // v2.3 会话车道注册（spec §4.1）：顶层流派发即占道；dispatch 子流走
      // routeDispatch 不经此路径，天然不注册（并行委派能力保留）。
      // 同步占道下 registerLane 同时是在途占道标记的收口（session-lane 内清标记
      // 并唤醒等待方）
      registerLane(
        input.sessionId,
        {
          taskId: input.sourceTaskId ?? null,
          streamSessionId: task.streamSessionId,
          assignmentId: input.assignmentId,
        },
        { kickoff: input.systemKickoff === true },
      );
    } catch (err) {
      // 派发失败释放占道（令牌比对，登记后迟到释放是 no-op），原样抛出
      releaseClaim?.();
      throw err;
    }
  }

  /**
   * 回执忙时注入（ReceiptDelivery 的 inject 端口，设计 §6.8）：目标流取
   * (会话, agent) 在跑表里主 agent **自己**的在跑回合（AL-R9——单条目车道
   * 被其他成员覆盖后仍能找到队长回合）；载荷恒带 receipt 标记（含数值
   * toolCallsUsed——子进程形状校验拒绝缺失/非法值，缺了整条回执被拒并重投）
   * 与 forceRoll（D12：回执行落在两行之间，INV-6）。
   * steer 发出即 true；**送达以 onReceiptRead 的已读确认为准**（D19）。
   */
  private injectReceipt(item: ReceiptItem): boolean {
    const mine = getLaneOf(item.sessionId, item.pmAssignmentId);
    const runner = this.runnerFor(item.sessionId, item.pmAssignmentId);
    if (!mine || !runner || typeof runner.steer !== 'function') return false;
    const ok = runner.steer(
      mine.streamSessionId,
      item.fullBody ?? item.body,
      undefined,
      'receipt',
      undefined,
      {
      receipt: {
        taskId: item.taskId,
        round: item.round,
        status: item.status,
        toolCallsUsed: item.toolCallsUsed,
      },
      forceRoll: true,
    });
    // B8：注入动作的 info 单一来源在 ReceiptDelivery（「回执已注入主 agent
    // 当前回合」）——此前的「回执注入已发出」与之重复，每个投递动作只留一条
    return ok;
  }

  /**
   * 回执叫起（ReceiptDelivery 的 wake 端口，设计 §6.7）：取该批链的主 agent
   * （pmAssignmentId——dispatch_from 即队长，链注册时已定型），构造叫起正文后
   * 经共用叫起入口 wakeLeader 派发（turnKind='wake'）。
   * 正文：batch → buildBatchWakeBody；exception → buildExceptionWakeBody
   * （items 的最后一条为触发例外，其余为暂存条目——与 decideDelivery 的序一致）。
   */
  private async wakeForReceipts(
    items: ReceiptItem[],
    variant: 'batch' | 'exception',
  ): Promise<void> {
    const first = items[0];
    if (!first) return;
    const sessionId = first.sessionId;
    const assignmentId = first.pmAssignmentId;
    // 叫起正文的清单面：仍在执行的链 + 等它处理的链（§6.7）。等它处理的清单
    // **排除本批**——本批链 settle 后已交回完成（终态、不在未决清单），排除是
    // 对判定时序的防御（清单行每条只出现一次，I-6）
    const probe = hasOpenCycle(sessionId);
    const batchTaskIds = new Set(items.map((i) => i.taskId));
    const awaiting =
      probe.open && probe.cycleNo !== undefined
        ? awaitingLeaderChains(sessionId, probe.cycleNo).filter(
            (a) => !batchTaskIds.has(a.taskId),
          )
        : [];
    const inFlightTaskIds = inFlightCycleChainIds(sessionId);
    const body =
      variant === 'batch'
        ? buildBatchWakeBody(items, awaiting, inFlightTaskIds)
        : buildExceptionWakeBody(
            items[items.length - 1]!,
            items.slice(0, -1),
            awaiting,
            inFlightTaskIds,
          );
    await this.wakeLeader(
      sessionId,
      assignmentId,
      body,
      {
        taskIds: items.map((i) => i.taskId),
      },
      items,
    );
  }

  /**
   * 按正文叫起队长的共用入口（Task 7 必带项 2）：回执叫起、收尾提醒（D22）、
   * 硬超时收尾（D17）三处共用。经共享占道循环派发叫起回合（turnKind='wake'）、
   * 运行时不在位先 ensureRunner 自动拉起，并沿用 Task 5 的三条裁定（AL-R17）：
   * 不向调用方抛错、error 留痕（含会话与任务号或原因）、不自动重试（运行时
   * 拉不起来时重试只会循环；用户下次发消息时回合从历史读到落库行）。
   *
   * 停止标记复核（必带项 3，INV-9）：await ensureRunner 挂起期间会话可能已被
   * stopAll 停止——恢复后复核**停止标记**（而非投递状态存在性：硬超时收尾
   * 先 clear 投递队列再叫起，按状态存在性判会把超时收尾的叫起吞掉）。
   *
   * B1：receipts 在场（仅回执叫起）时，占道循环 a 步的撞车注入走 §6.8 忙时
   * 注入通道（injectKind='receipt' + receipt 载荷 + forceRoll + 回执全文），
   * 不再把叫起正文当普通 steer 注入（子进程会把不带种类的 steer 标成
   * 「[用户中途补充]」并落成用户行——§6.9 只有用户插话才叫用户中途补充）。
   * 收尾提醒 / 硬超时收尾不传本参——撞车时维持既有普通 steer 注入行为不变。
   */
  private async wakeLeader(
    sessionId: string,
    assignmentId: string,
    body: string,
    trace: { taskIds?: string[]; reason?: string },
    receipts?: ReceiptItem[],
  ): Promise<void> {
    let runner = this.runnerFor(sessionId, assignmentId);
    if (!runner) {
      try {
        await this.pullUpRunner(sessionId, assignmentId);
        runner = this.runnerFor(sessionId, assignmentId);
      } catch (err) {
        // AL-R17：error 留痕（拉不起来 = 暂时无法送达；不自动重试，用户
        // 下次发消息时回合从历史读到落库行）
        logger.error('叫起自动拉起失败（不重试）', {
          sessionId,
          assignmentId,
          taskIds: trace.taskIds,
          reason: trace.reason,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }
    if (!runner) {
      // AL-R17（第三分支：ensureRunner 成功返回但 runner 仍未注册）：error 留痕
      // 含会话与任务号或原因、不自动重试——与前两个失败分支同口径
      logger.error('叫起未找到 runner（不重试）', {
        sessionId,
        assignmentId,
        taskIds: trace.taskIds,
        reason: trace.reason,
      });
      return;
    }
    if (stoppedSessions.has(sessionId)) {
      // await ensureRunner 挂起期间会话已被 stopAll（INV-9 停止之后不投递）
      logger.info('叫起恢复后发现会话已被停止，放弃叫起', {
        sessionId,
        assignmentId,
        taskIds: trace.taskIds,
        reason: trace.reason,
      });
      return;
    }
    try {
      await this.dispatchClaimingLane(
        runner,
        { sessionId, assignmentId, body, turnKind: 'wake' },
        undefined,
        receipts ? { receipts } : undefined,
      );
    } catch (err) {
      // AL-R17：派发失败不抛（占道循环内部已含 LaneBusyError 的重试与回落，
      // 此处兜其余异常——落库行已在，消息不丢）、留痕、不自动重试
      logger.error('叫起派发失败（不重试）', {
        sessionId,
        assignmentId,
        taskIds: trace.taskIds,
        reason: trace.reason,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 周期注入目标探活（C1-I2）：该 agent 自己的在跑流（AL-R9 表）是否可注入。
   * 与 fireCycleUserInject
   * 的 steer 成功前置同构——车道命中 + runner 在位 + steer 可用 + 该会话在
   * runner 上有活跃回合（AgentRunner.hasActiveForSession 既有公开只读面，
   * 零新增导出）。探活方法不可用（结构 mock / 旧构造）→ 保守视为活，照旧
   * 走防抖注入（回落兜底仍在 fireCycleUserInject——宁多等 8s 不可误杀活流）。
   */
  private cycleInjectLaneAlive(sessionId: string, assignmentId: string): boolean {
    // 探活目标 = 该 agent 自己的在跑流（AL-R9 表——单条目被其他成员覆盖后
    // 队长回合仍可寻址；I-5 与 dispatchClaimingLane a 步同口径）
    const lane = getLaneOf(sessionId, assignmentId);
    if (!lane) return false;
    const laneRunner = this.runnerFor(sessionId, lane.assignmentId);
    if (!laneRunner || typeof laneRunner.steer !== 'function') return false;
    if (typeof laneRunner.hasActiveForSession !== 'function') return true;
    return laneRunner.hasActiveForSession(sessionId);
  }

  /**
   * 入队周期用户注入并武装合批定时器（首条占窗——窗口内后续条目只入队不重置
   * 窗口，8s 内到达的全部合并为一次注入）。
   */
  private queueCycleUserInject(
    input: RouteUserChatInput,
    expanded: ExpandedContext | undefined,
  ): void {
    const q = pendingCycleInjects.get(input.sessionId);
    if (q) q.push({ input, expanded });
    else pendingCycleInjects.set(input.sessionId, [{ input, expanded }]);
    if (!cycleInjectTimers.has(input.sessionId)) {
      const timer = setTimeout(() => this.fireCycleUserInject(input.sessionId), INJECT_DEBOUNCE_MS);
      timer.unref?.();
      cycleInjectTimers.set(input.sessionId, timer);
    }
  }

  /**
   * 注入回落尾巴（fireCycleUserInject steer 失败 / 周期闭合回流共用，终审 I-1）：
   * 待注入条目合成派发新回合——单条保持原入参全保真（含 context 元数据与
   * vision 门控字段）；多条合成 body + 合并展开上下文（raw context 无法逐条
   * 合并，vision 双解析门控在合成输入上自然降级——记录在案的有意取舍）。
   * runner 缺失写 spawn 失败气泡（行为锁⑤——消息不丢）。
   * 派发经共享占道循环（D20）——直接 dispatchChatTask 的话占道失败（LaneBusyError）
   * 会落进 .catch，待注入的消息就丢了。skipSteer 透传，两个调用方理由不同：
   * fireCycleUserInject（true）——上方刚对同一车道流注入失败，不重复试同一
   * 死通道；endCycle 闭合回流（true，AL-R8）——绝不注入，见 endCycle docstring。
   */
  private dispatchCycleInjectFallback(
    sessionId: string,
    entries: PendingCycleInject[],
    opts?: { skipSteer?: boolean },
  ): void {
    const mergedContext = mergeExpandedContexts(
      entries.map((e) => e.expanded).filter((c): c is ExpandedContext => c !== undefined),
    );
    const fallbackInput: RouteUserChatInput =
      entries.length === 1
        ? entries[0]!.input
        : {
            sessionId,
            assignmentId: entries[entries.length - 1]!.input.assignmentId,
            body: mergedInjectBody(entries),
            sourceTaskId: null,
          };
    const runner = this.runnerFor(sessionId, fallbackInput.assignmentId);
    if (!runner) {
      logger.warn('周期注入回落派发未找到 runner', {
        sessionId,
        assignmentId: fallbackInput.assignmentId,
      });
      this.writeSpawnFailureBubble(
        fallbackInput,
        `runner 未找到（assignmentId=${fallbackInput.assignmentId}）`,
      );
      return;
    }
    void this.dispatchClaimingLane(runner, fallbackInput, mergedContext, {
      skipSteer: opts?.skipSteer === true,
    }).catch((err: unknown) =>
      logger.error('周期注入回落派发失败', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  /**
   * 合批窗口到期：合并单发注入。目标 = 该批输入目标 agent 自己的在跑流
   * （AL-R9 表；周期中即挂起中的队长
   * 回合——子进程侧等待批被 race resolve 为 injected，队长下一轮 drain 后自然
   * 决策）。steer 失败 / 车道缺失 / runner 不活跃（周期孤儿锚点，Review Focus
   * ③）→ 回落正常派发新回合（行为锁 ⑤——消息不丢）。
   */
  private fireCycleUserInject(sessionId: string): void {
    cycleInjectTimers.delete(sessionId);
    const entries = pendingCycleInjects.get(sessionId);
    pendingCycleInjects.delete(sessionId);
    if (!entries || entries.length === 0) return;
    // 会话已删除兜底（清理钩子漏挂时不在死会话上注入/派发）
    try {
      if (!getSession(sessionId)) {
        logger.info('周期注入窗口到期时会话已删除，丢弃', { sessionId });
        return;
      }
    } catch {
      // DB 异常——会话存亡不可判，保守继续（注入目标由车道决定）
    }
    const mergedContext = mergeExpandedContexts(
      entries.map((e) => e.expanded).filter((c): c is ExpandedContext => c !== undefined),
    );
    // 注入目标 = 该批输入的目标 agent 自己的在跑流（AL-R9 表，I-5——单条目
    // 被其他成员覆盖后队长回合仍可寻址）；合批条目的目标取最后一条（与回落
    // 派发 fallbackInput 的目标选择同口径）
    const targetAssignmentId = entries[entries.length - 1]!.input.assignmentId;
    const lane = getLaneOf(sessionId, targetAssignmentId);
    const laneRunner = lane ? this.runnerFor(sessionId, lane.assignmentId) : undefined;
    // 回应义务（设计 2026-12-16-user-interjection-response R1，调用点矩阵第 4 行）：
    // 周期进行中的用户输入（含人工答复）带 respond——子进程读到后先回应、再用
    // 工具处理；不带 cycleEnded（那是周期超时聚合注入，在 cycle-lifecycle）
    if (
      lane &&
      laneRunner &&
      typeof laneRunner.steer === 'function' &&
      laneRunner.steer(lane.streamSessionId, mergedInjectBody(entries), mergedContext, 'user_note', undefined, {
        respond: true,
      })
    ) {
      logger.info('周期用户输入已注入挂起回合', {
        sessionId,
        assignmentId: targetAssignmentId,
        streamSessionId: lane.streamSessionId,
        merged: entries.length,
      });
      return;
    }
    logger.info('周期用户输入注入通道不可用，回落正常派发', {
      sessionId,
      merged: entries.length,
    });
    // skipSteer=true：上方刚对同一车道流注入失败（死通道 / 不活跃），占道循环
    // 第一趟不重复 steer
    this.dispatchCycleInjectFallback(sessionId, entries, { skipSteer: true });
  }

  /**
   * spawn 失败的用户可见错误气泡（D2 走查 2026-10-12）：用户消息已落库但 agent
   * 无法启动——写 failed 消息行 + final 事件（形状与运行时 LLM 失败一致，renderer
   * 经 StreamErrorBox 渲染）。成员身份反查落空（instance 已删 / DB 异常）时无
   * sender 可用，保持原 warn-only 行为。streamSessionId 一律新生成——不复用
   * 调用方入参 id，防重试同 id 与错误行碰撞。
   *
   * 标题按错误类型（2026-12-05 插件总闸覆盖插件智能体）：拉起被总闸拒绝
   * （AgentUnavailableError——所属插件在本工作空间已停用）换成对应的标题，不再一律
   * 说「模型服务不可用」；其余错误（含「runner 未找到」的说明文字）标题与正文逐字
   * 不变。正文形状恒为 `${标题}\n||details||\n${detail}`。
   * 第二个类型分支（真机验收 D2 的修复，2026-12-18）：成员配置与定义都没有模型
   * （ModelNotConfiguredError——重算链 / buildSpawnOpts 抛出的类型化错误）单独一个标题——
   * 真实原因是「未配置」，供应商没被删、密钥也没丢，把用户引向 设置 → 模型服务 查不出问题。
   *
   * @param err 拉起失败的原因：Error 取 message、其它值取 String()，落 details 段
   */
  private writeSpawnFailureBubble(input: RouteUserChatInput, err: unknown): void {
    const detailText = err instanceof Error ? err.message : String(err);
    let title = '智能体未能启动：模型服务不可用（供应商已删除或密钥丢失）。请到 设置 → 模型服务 检查配置后重发';
    if (err instanceof AgentUnavailableError) {
      title = '智能体未能启动：所属插件在本工作空间已停用';
    } else if (err instanceof ModelNotConfiguredError) {
      title =
        '智能体未能启动：该智能体没有配置模型。请点会话头部的模型芯片为本次会话选择模型，或到智能体页编辑成员设置模型后重发';
    }
    let agentUserId: string | undefined;
    try {
      agentUserId = (
        getDb()
          .prepare('SELECT agent_user_id FROM workspace_agent_members WHERE instance_id = ?')
          .get(input.assignmentId) as { agent_user_id: string } | undefined
      )?.agent_user_id;
    } catch {
      // DB 不可用——降级为 warn-only
    }
    if (!agentUserId) return;
    writeStreamStartFailure({
      sessionId: input.sessionId,
      senderAgentUserId: agentUserId,
      workspaceId: this.resolveWorkspaceId(input.sessionId),
      streamSessionId: randomUUID(),
      errorText: `${title}\n||details||\n${detailText}`,
    });
  }

  /**
   * 路由单个内部 event。按 event 类型分流，找不到匹配类型时静默忽略。
   * 任一路由分支抛错都被 catch 记录，不阻塞调用方的后续 event 处理。
   *
   * @param event 内部 event（getType/getContent/getSender/getRoomId）
   * @param _ownerUserId workspace owner 的 userId（保留给 abort/权限判定）
   * @param _targetAssignmentId 房间级目标 assignment（群组默认接待 agent）；当前 3 条路由
   *   都用 directTargetAssignmentId 精确派发，此参数预留给群组广播场景
   * @param directTargetAssignmentId 单聊/已解析的直接目标 runner key。
   *   m.room.message 未传时不派发；dispatch 未传时 routeDispatch 内部从 dispatch_to 反查。
   */
  async routeEvent(
    event: InternalEvent,
    _ownerUserId: string,
    _targetAssignmentId: string | null,
    directTargetAssignmentId?: string,
  ): Promise<void> {
    const type = event.getType();
    try {
      switch (type) {
        case 'm.room.message':
          if (directTargetAssignmentId) {
            await this.routeUserChat({
              sessionId: event.getRoomId() ?? '',
              assignmentId: directTargetAssignmentId,
              body: this.extractBody(event.getContent()),
            });
          }
          break;
        case DISPATCH_EVENT_TYPE:
          // dispatch 目标由 content.dispatch_to 决定——即使 directTargetAssignmentId
          // 未传时 routeDispatch 内部会从 dispatch_to 反查。
          await this.routeDispatch(event, directTargetAssignmentId);
          break;
        case TASK_REPLY_EVENT_TYPE:
          await this.routeTaskReply(event, directTargetAssignmentId);
          break;
        case ABORT_DISPATCH_EVENT_TYPE:
          await this.routeAbortDispatch(event);
          break;
        case TASK_REPLY_ACK_EVENT_TYPE:
          this.applyRegistryAck(event.getContent());
          break;
        case RECEIPT_READ_EVENT_TYPE:
          this.routeReceiptRead(event);
          break;
      }
    } catch (err) {
      logger.error('RouterService 路由失败', { type, error: String(err) });
    }
  }

  /** 从 event content 提取 body 文本；非 string 时降级为空串。 */
  private extractBody(content: Record<string, unknown>): string {
    const body = content.body;
    return typeof body === 'string' ? body : '';
  }

  /**
   * sessionId → workspaceId（v2.11：文件上下文展开需要 workspace 根目录）。
   * DB 异常（未初始化/表缺失）降级 null——上下文是增强不是前提，
   * 与 expander「永不抛错」契约对齐，绝不阻塞消息派发。
   */
  private resolveWorkspaceId(sessionId: string): string | null {
    try {
      return getSession(sessionId)?.workspaceId ?? null;
    } catch {
      return null;
    }
  }

  /**
   * 多模态团队路由提示（spec 2026-09-26-image-input-multimodal §8 场景 2）：
   * 团队协作会话（有效成员 > 1）+ 接待者模型非 vision + 存在其它 vision 成员
   * → 返回可视觉成员清单（name = agent_definitions.name、model = 该会话里该成员
   * 本轮实际使用的模型名），runtime 据此向 leader 注入一次性系统提示（不落库）。
   *
   * 成员模型一律经解析链 resolveTurnModel(sessionId, instanceId)（会话临时 ?? 成员配置
   * ?? 定义，spec 2026-12-15 §5.3 #8——按定义的模型算会与会话临时模型那一轮的实际能力
   * 脱节），视觉能力复用 resolveVisionCapability 三级解析（provider_models.vision → 预设表
   * → false，不在此处重复）；额外取 name 是 SessionMemberInfo 之外的 hint 专属字段，故
   * 独立 JOIN（只取名字）。查询失败降级 undefined（hint 是增强不是前提，与
   * resolveWorkspaceId 同纪律）；快速/单 agent 协作会话（成员 ≤ 1）天然不附。
   */
  private buildVisionHint(
    sessionId: string,
    receiverAssignmentId: string,
  ): TaskConfig['visionHint'] | undefined {
    try {
      const rows = getDb()
        .prepare(
          `SELECT m.instance_id, d.name
           FROM session_members m
           JOIN workspace_agent_members a ON m.instance_id = a.instance_id
           JOIN agent_definitions d ON a.agent_definition_id = d.id
           WHERE m.session_id = ?
           ORDER BY m.added_at ASC`,
        )
        .all(sessionId) as Array<{ instance_id: string; name: string }>;
      // 团队会话 ⇔ 有效成员 > 1（快速会话/单 agent 协作会话唯一成员 → 不附）
      if (rows.length <= 1) return undefined;
      const receiver = rows.find((r) => r.instance_id === receiverAssignmentId);
      if (!receiver) return undefined;
      /** 该成员在本会话本轮的模型与视觉能力；模型解析不出（成员 / 定义都没有）时按非视觉 */
      const visionOf = (instanceId: string): { capable: boolean; model: string } => {
        const model = resolveTurnModel(sessionId, instanceId);
        if (!model) return { capable: false, model: '' };
        return {
          capable: resolveVisionCapability(model.providerId, model.modelName),
          model: model.modelName,
        };
      };
      // 接待者可视觉 → 无需路由提示
      if (visionOf(receiver.instance_id).capable) {
        return undefined;
      }
      const members = rows
        .filter((r) => r.instance_id !== receiverAssignmentId)
        .map((r) => ({ name: r.name, ...visionOf(r.instance_id) }))
        .filter((r) => r.capable)
        .map((r) => ({ name: r.name, model: r.model }));
      return members.length > 0 ? { members } : undefined;
    } catch (err) {
      logger.warn('visionHint 成员解析失败（降级不附）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * 目标 agent 的 vision 能力解析（Task 9 D3，spec §8 dispatch 附图过滤）。
   * 模型经解析链 resolveTurnModel(sessionId, targetAssignmentId)——该会话里这个成员
   * 本轮实际使用的模型（会话临时 ?? 成员配置 ?? 定义，spec 2026-12-15 §5.3 #8），再经
   * resolveVisionCapability（provider_models 覆盖 → preset，DB 失败降级 preset-only）。
   * 查询失败 / 目标不在 workspace / 模型解析不出 → false（fail-safe 剥图——宁可不传图
   * 也不给非视觉模型塞 base64）。
   */
  private resolveTargetVision(sessionId: string, targetAssignmentId: string): boolean {
    try {
      const model = resolveTurnModel(sessionId, targetAssignmentId);
      if (!model) return false;
      return resolveVisionCapability(model.providerId, model.modelName);
    } catch (err) {
      logger.warn('dispatch 附图：目标 vision 解析失败，fail-safe 按非视觉剥图', {
        sessionId,
        targetAssignmentId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /**
   * PM dispatch event → sub-agent 的 dispatch ephemeral task。
   * 把 dispatch content 的 dispatch_from / task_id / tool_stream_session_id
   * 组装成 dispatchContext 注入 executeTask，子进程 runtime-entry 据此跑 handleDispatch 流程。
   * （tool_budget 不再透传——2026-11-22 起子任务预算跟随用户预设，历史残值无效。）
   *
   * 目标 assignment 解析优先级（v2 Task 10：dispatch_to 值即 assignmentId，无需反查）：
   *   1. directAssignmentId（调用方已解析的直接目标）
   *   2. content.dispatch_to → 直接作 runners key
   */
  private async routeDispatch(event: InternalEvent, directAssignmentId?: string): Promise<void> {
    const content = event.getContent();
    const dispatchFrom = content.dispatch_from;
    const taskId = content.task_id;
    // 关键字段缺失 → 无法关联 task_reply，直接丢弃
    if (typeof dispatchFrom !== 'string' || typeof taskId !== 'string') {
      logger.warn('routeDispatch content 缺关键字段', { content });
      return;
    }

    const assignmentId =
      directAssignmentId ?? (typeof content.dispatch_to === 'string' ? content.dispatch_to : undefined);
    if (!assignmentId) {
      logger.warn('routeDispatch 无法解析目标 assignment', {
        dispatchTo: content.dispatch_to, taskId,
      });
      return;
    }

    // roomId 上移到首次查找之前（2026-12-01 团队作用域设计 §4.2）：派发目标、
    // PM steer 与周期语境的 runner 查找都按会话（事件 room id）解析作用域
    const roomId = event.getRoomId() ?? '';

    // D1 修复（2026-10-15 验收 P0）：有效成员无 runner 时经 ensureRunner 自动拉起
    // （同 routeUserChat 语义，spec v25 §4.6）；失败回执延后到 B2 校验之后统一
    // 上报（未校验事件不得触发 PM 通知）；ensureRunner 未注入保持旧 warn 语义。
    let runner = this.runnerFor(roomId, assignmentId);
    let pullUpError: string | undefined;
    let pullAttempted = false;
    if (!runner) {
      try {
        pullAttempted = await this.pullUpRunner(roomId, assignmentId);
        if (pullAttempted) runner = this.runnerFor(roomId, assignmentId);
      } catch (err) {
        pullAttempted = true;
        pullUpError = err instanceof Error ? err.message : String(err);
        logger.warn('routeDispatch 自动拉起失败', { assignmentId, taskId, error: pullUpError });
      }
    }
    if (!runner && !pullAttempted) {
      logger.warn('routeDispatch 未找到 runner', { assignmentId, dispatchTo: content.dispatch_to });
      return;
    }

    // v2.9 事件驱动 dispatch：链注册进主进程 DispatchRegistry（跨轮真相源——
    // PM 子进程状态随回合消亡，主进程链态承担迟到回执投递与死亡检测）。
    // B2（安全 review）：dispatch_from 必须与事件真实 sender 反查一致——
    // 子进程不得冒充其它 agent 派发（会话成员身份经 workspace 反查）。
    // B3：taskId 形状门（拒绝路径穿越字符/超长——注册表键与落盘文件名的上游）。
    // 同链在途重复轮（并行批次重复 followup 的竞态兜底）→ 拒绝且绝不静默：
    // PM 回合内经 steer 注入拒绝提示；流已关则仅记日志（下一轮追问由链态兜底拒绝）。
    if (!SAFE_TASK_ID_RE.test(taskId)) {
      logger.warn('routeDispatch taskId 形状非法，丢弃', { taskId });
      return;
    }
    // B2（R2 fail-closed）：dispatch_from 必须与事件真实 sender 反查一致。
    // reject（会话不存在/非成员/非法身份——攻击者可经 sessionId 安排）与
    // 不匹配一律丢弃；仅环境性 DB 失败降级放行（记日志）
    const senderLookup = resolveSender(event.getSender(), roomId);
    if (senderLookup.outcome === 'degrade') {
      logger.warn('routeDispatch sender 反查环境性失败，降级放行', { taskId });
    } else if (senderLookup.outcome !== 'ok' || senderLookup.assignment !== dispatchFrom) {
      logger.warn('routeDispatch sender 身份校验失败，丢弃', {
        taskId,
        dispatchFrom,
        outcome: senderLookup.outcome,
      });
      return;
    }
    // D1 失败回执（autonomous-leader Step 5 / AL-R15 后半）：拉起失败 / 拉起后
    // 仍未注册 → 注册链并以 failed 落定 → 经统一投递（落回执行 + 例外立即叫起）。
    // 派发不再等待后旧 notifyTaskReply 通道没有等待者接它——队长永远看不到这个
    // 失败；走投递队列后队长在忙被注入、空闲被叫起，失败不再静默。链已注册即
    // 返回，DispatchRegistry 不泄漏在途条目。
    if (!runner) {
      const reason = pullUpError ?? `runner 未找到（assignmentId=${assignmentId}）`;
      logger.error('routeDispatch 目标 runner 不可用，链以 failed 落定并经统一投递', {
        assignmentId,
        taskId,
        reason,
      });
      const failBody = `【系统回执】子 agent 未能启动，任务未执行。原因：${reason}`;
      // I-7：register 可能因「同链在途重复轮」被拒——此时按既有重复轮拒绝处理
      //（绝不静默：steer 提示 PM），不把在途链强制落 failed（绕过下方正常路径
      // 的重复轮拒绝门）
      const registered = dispatchRegistry.register({
        taskId,
        pmAssignmentId: dispatchFrom,
        subAssignmentId: assignmentId,
        sessionId: roomId,
        isFollowupRound: content.followup_round === true,
      });
      if (!registered) {
        logger.warn('routeDispatch 同链在途轮次（目标 runner 缺失），按重复轮拒绝处理', {
          taskId,
          assignmentId,
        });
        const pmRunner = this.runnerFor(roomId, dispatchFrom);
        const pmStream = typeof content.tool_stream_session_id === 'string' ? content.tool_stream_session_id : undefined;
        if (pmStream && pmRunner && typeof pmRunner.steer === 'function') {
          pmRunner.steer(
            pmStream,
            `【系统提示】任务链 ${safeTaskIdText(taskId)} 已有在途轮次，本次重复派发被拒绝——该链仍在执行，结果到了系统会自动通知你，无需重发。`,
          );
        }
        return;
      }
      // 失败链同样入周期语境（锚点维护在正常路径注册后执行——同序，否则
      // cycleOpen=false 会把这条例外回执当迟到丢弃）
      this.maintainCycleAnchor(roomId, taskId, dispatchFrom);
      const handle = dispatchRegistry.settle(taskId, 'failed', failBody, 0);
      // 账本投影补齐（同正常路径：insert → settle——失败链的 tasks 行走 failRun）
      ledgerInsertDispatch({
        taskId,
        body: this.extractBody(content),
        pmAssignmentId: dispatchFrom,
        subAssignmentId: assignmentId,
        sessionId: roomId,
      });
      if (handle) {
        ledgerSettleDispatch(taskId, 'failed', failBody, undefined);
        this.maybePushLaneStatus(taskId);
        this.deliverReceipt(handle);
      }
      return;
    }
    const chainStreamId =
      typeof content.sub_stream_session_id === 'string' ? content.sub_stream_session_id : undefined;
    const pmStreamSessionId =
      typeof content.tool_stream_session_id === 'string' ? content.tool_stream_session_id : undefined;
    // B4(ii)「链复用前补落上一轮未落行回执」分支已退役（spec 2026-11-26 §6.3
    // D11）：回执在链落定时即时落行（applyRegistryReply → persistChainReceipt），
    // 不再存在「done 链从未落行」的迟到形态——复用前的补落队列（pendingDeliveries
    // / requeueUndelivered 本体）留给投递队列任务统一改造。
    const registered = dispatchRegistry.register({
      taskId,
      pmAssignmentId: dispatchFrom,
      subAssignmentId: assignmentId,
      sessionId: roomId,
      ...(chainStreamId !== undefined ? { subStreamSessionId: chainStreamId } : {}),
      ...(pmStreamSessionId !== undefined ? { pmStreamSessionId } : {}),
      isFollowupRound: content.followup_round === true,
    });
    if (!registered) {
      logger.warn('routeDispatch 同链在途轮次，拒绝重复派发', { taskId, assignmentId });
      // 拒绝必须让 PM 感知（绝不静默丢）：PM 回合内 → steer 注入提示到 PM 的
      // 当前流（注意目标是 PM 的 runner，不是本 dispatch 的目标子 agent）；
      // PM 空闲/流已关 → 仅记日志（下一轮追问由主进程链态兜底拒绝）
      const pmRunner = this.runnerFor(roomId, dispatchFrom);
      if (pmStreamSessionId && pmRunner && typeof pmRunner.steer === 'function') {
        pmRunner.steer(
          pmStreamSessionId,
          `【系统提示】任务链 ${safeTaskIdText(taskId)} 已有在途轮次，本次重复派发被拒绝——该链仍在执行，结果到了系统会自动通知你，无需重发。`,
        );
      }
      return;
    }

    // C1 Task 2（spec §4/§5.1）：派发时周期锚点——会话无 open 锚点且派发者为
    // 该会话主 agent（leader）→ 落新锚点行；同周期追加链 → taskIds 追加。
    // 设计 2026-11-24 §6.3：撤销两处豁免——bg（后台派发已退役，DispatchContent
    // 的 bg 字段整体删除）与 followup_round（原假设「追问沿用原链 taskId，已在
    // 锚点集合」只对同周期追问成立）。追问轮照过锚点门：同周期追问沿用原链
    // taskId，appendCycleTask 幂等不重复追加；跨周期追问旧链则把该链追加进
    // 当前周期——否则其等待退回渐进超时，且回执在周期外唤醒队长。
    // 锚点建立/追加后通知 PM 子进程周期语境（其同步 dispatch 等待据此去 stage
    // 超时）。维护失败只 warn——派发链路不受影响（宁少周期不可断会话）。
    // C1 Task 5（spec §5.4）：新锚点落库时武装周期硬超时看门狗（settings
    // cycle_hard_timeout_min，默认 60，0=关），到点 endCycle('timeout')。
    // C2 Task 3：通知携带链集快照（taskIds）——wait_chains 准入判定的链集
    // 口径（回合结束守卫已退役，快照不再服务守卫门控与查询载荷；锚点为权威，
    // 快照 = 锚点链集 ∩ registry 在册链）。
    // 裁定 R18（2026-11-24）：快照收敛为「锚点链集 ∩ registry 在册链」——与
    // buildCycleTurnContext（task-config 的 cycleCtx.taskIds，R17）共享
    // registeredCycleChainIds 同一口径。锚点全量会让丢失链（驱逐 / 崩溃重启
    // 后 registry 无记录）经本通道重新进集：子进程 wait_chains 对其注册等待
    // 而回执生产者已不存在——R17 堵住的挂起复发。新锚点分支的首链刚
    // register 必在册，快照与 open 分支共用同一交集聚合函数（见下方分支内）。
    this.maintainCycleAnchor(roomId, taskId, dispatchFrom);

    // 供应商并发闸门（派发按供应商并发上限 spec 2026-11-28 §5.4）：解析目标
    // agent 的供应商 → 组装 TaskConfig（代码不变，只是挪到闸门判定之前——这一步
    // 只读；排队的那一轮用的必须是派发那一刻组装好的这一份，图片窗口 / 历史前缀
    // 都不重算，控制方裁定）→ admitOrEnqueue 分流。
    let providerId: string | null;
    try {
      // 闸门认实际供应商（spec 2026-12-15-member-session-model-override §6.4）：会话临时 ??
      // 成员配置 ?? 定义——闸门模块在解析链的 import 闭包里、import 不到解析链，会话感知的
      // 解析放在这里，解析出的供应商作为参数交给闸门（闸门把它记进该链的在跑登记）
      providerId = resolveTurnModel(roomId, assignmentId)?.providerId ?? null;
    } catch (err) {
      // fail-safe 与闸门 capFor 同向（spec §5.3：解析不了 → 不限、不计数）：
      // 此时链已 register、锚点已维护，解析抛错炸掉派发的话链永远等不到
      // executeTask，只能等三分钟心跳判死——warn 留痕后按「无法解析」放行
      logger.warn('dispatch 供应商解析失败，按「无法解析」放行（不限、不计数）', {
        taskId,
        assignmentId,
        error: err instanceof Error ? err.message : String(err),
      });
      providerId = null;
    }

    const body = this.extractBody(content);
    // P0-7：优先用 PM 预生成的 sub_stream_session_id（与 renderer chip 的查找键
    // 一致）；旧消息无此字段时回退 randomUUID（嵌套展示缺查找键，仅顶层可见）
    const streamSessionId =
      typeof content.sub_stream_session_id === 'string' ? content.sub_stream_session_id : randomUUID();
    // v2.8.0 Orchestration（Task 6）：followup 续聊前缀——dispatch_followup 派发的
    // content.history_prefix（rebuildSubConversation 重建的子会话历史）映射为
    // TaskConfig.historyPrefix，子 agent runChatLoop 拼接在 system 之后。非法载荷
    // 整字段丢弃（降级方向安全——子 agent 按全新任务处理），不拒整条 dispatch。
    const historyPrefix = parseHistoryPrefix(content.history_prefix);
    // 多模态（Task 9 D3，spec §8「dispatch 自动附图」）：会话近 2 轮 images 合入
    // 子 task-config.context，按目标 agent vision 过滤——vision 目标附 base64
    //（≤6 张，窗口内 newest-first 分配），非 vision 目标 images: []（不传 base64，
    // droppedImages 不伪造；子进程 T8 降级自然渲染为无图）。窗口无图 → 不附
    // context（dispatch wire 零变化）；窗口读取任何失败 → warn 后照常派发。
    let imageContext: ExpandedContext | undefined;
    let windowImages: Awaited<ReturnType<typeof collectRecentSessionImages>> = [];
    try {
      windowImages = await collectRecentSessionImages(roomId);
      if (windowImages.length > 0) {
        imageContext = {
          skills: [],
          files: [],
          images: this.resolveTargetVision(roomId, assignmentId) ? windowImages : [],
          droppedImages: [],
        };
      }
    } catch (err) {
      logger.warn('dispatch 附图：近 2 轮窗口读取失败，跳过附图（不阻塞派发）', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // 复核（整分支评审 Important 1，DPC-R16）：上面 collectRecentSessionImages 的 await 窗口内，
    // 链可能已被 stopAll / endCycle / cancelChain / 判死落定。不复核则：已取消的链被准入
    //（排队形态留下 assigned + dispatchQueue 标记的僵尸行、队长被告知「已排队」；直启
    // 形态给已取消的行建 run 并启动——会话已被用户停掉，子任务却跑起来）。不成立直接
    // 返回：不准入、不提示队长；这里不调 dispatchGate.release（什么都还没进闸门）、不再
    // 推 lane-status（取消路径已推过终态）。账本行按链的终态补投影（补充修复，见
    // projectChainSettledDuringRoute）——窗口内出口自己的投影跑在行还不存在的时候。
    const enqueueInput: DispatchLedgerInput & { queueProviderId: string | null } = {
      taskId,
      body: typeof content.body === 'string' ? content.body : '',
      ...(typeof content.title === 'string' ? { title: content.title } : {}),
      pmAssignmentId: dispatchFrom,
      subAssignmentId: assignmentId,
      sessionId: roomId,
      queueProviderId: providerId,
    };
    const chainAfterWindow = dispatchRegistry.get(taskId);
    if (chainAfterWindow?.status !== 'in_flight') {
      this.projectChainSettledDuringRoute(taskId, chainAfterWindow, enqueueInput);
      logger.info('派发路由期间链已落定，放弃（不准入、不提示队长）', {
        taskId,
        chainStatus: chainAfterWindow?.status ?? null,
      });
      return;
    }
    const task: TaskConfig = {
      taskId,
      executionSessionId: event.getRoomId() ?? '',
      body,
      streamSessionId,
      // 子代理多模态能力同样每派发现解析（热 runtime 快照可能过期）
      ...(windowImages.length > 0 ? { vision: this.resolveTargetVision(roomId, assignmentId) } : {}),
      dispatchContext: {
        fromAssignmentId: dispatchFrom,
        task_id: taskId,
        ...(typeof content.tool_stream_session_id === 'string'
          ? { tool_stream_session_id: content.tool_stream_session_id }
          : {}),
      },
      ...(historyPrefix !== undefined ? { historyPrefix } : {}),
      ...(imageContext !== undefined ? { context: imageContext } : {}),
    };
    // 闸门准入（spec §5.3/§5.4）：未排队时闸门不调 start、由本方法继续现有启动
    // 流程；排队时条目已进该供应商队列，补位由闸门经 startDispatchRound 启动。
    const decision = dispatchGate.admitOrEnqueue({
      taskId,
      providerId,
      start: () => this.startDispatchRound({ taskId, assignmentId, task, sessionId: roomId }),
    });
    if (decision.queued) {
      // 排队分支（spec §5.4）：账本行以 assigned 落库（带 dispatchQueue 标记、
      // 不建 run）→ 链句柄置 queued → lane-status（assigned → 相位 queued）→
      // 告知队长 → 不调 executeTask，启动交给补位。
      ledgerEnqueueDispatch(enqueueInput);
      dispatchRegistry.markQueued(taskId);
      this.maybePushLaneStatus(taskId);
      this.notifyPmQueued(content, roomId, taskId, dispatchFrom, providerId, decision);
      return;
    }
    // 未排队分支：三步相对顺序与现状一致（D4 账本投影 → lane-status → 派发）。
    // D4 账本投影（spec 2026-10-31-ledger-storage-package §3.2）：registry → tasks
    // 单向簿记（followup 复用 = updateTask 权威复位；失败只 warn 不断链）；
    // title = dispatch 短标题（P3 §6.2，缺省账本层截断 body）
    ledgerInsertDispatch({
      taskId,
      body: typeof content.body === 'string' ? content.body : '',
      ...(typeof content.title === 'string' ? { title: content.title } : {}),
      pmAssignmentId: dispatchFrom,
      subAssignmentId: assignmentId,
      sessionId: roomId,
    });
    // lane-status：链诞生首轮推送（active + 计数起点）——泳道随首条链消息就位
    this.maybePushLaneStatus(taskId);
    // executeTask 抛错 = 运行时没收到任务（抛错主站点在 warmPool.acquire，早于 child.send）
    // ——整分支评审 Important 3（DPC-R15，对既有失败语义的有意变更）：照「runner 不可用」
    // 路径立即以 failed 落定链、投影账本、投递回执，再原样上抛（routeEvent 的边界照旧记
    // 「RouterService 路由失败」，留痕不变）。落定触发的出口监听归还名额——acquired 为
    // false 时链不在闸门在跑集合里（无供应商 / 不限），或正是该还的（已在跑的 followup
    // 续轮）；不手写 dispatchGate.release（落定是唯一归还点）。此前链留在 in_flight、账本行
    //（in_progress + running run）仍被数进在跑数，容量要等三分钟心跳判死才腾出来。
    // 启动那一刻的链身份在 await 之前记下（修复波的补充修复，DPC-R15 的补充）：executeTask 可能挂住
    // 整个队长回合（冷启动慢或挂住），期间「取消 → followup 同一 taskId」之后迟到的
    // reject 属于旧轮次——不得落定此刻占着 taskId 的新一轮，也不上抛（上抛会被
    // routeEvent 的边界记成对新一轮的「路由失败」误报）
    const launch = dispatchRoundIdentityOf(taskId);
    try {
      await runner.executeTask(task);
    } catch (err) {
      if (!this.failDispatchRoundOnStartError(taskId, err instanceof Error ? err.message : String(err), launch)) {
        return; // 迟到的旧轮次失败：已忽略（info 留痕）
      }
      throw err;
    }
  }

  /**
   * 派发路由窗口内落定的链——账本行按链的终态补投影（整分支评审 Important 1 的补充
   * 修复，DPC-R16 修订）。窗口 = register 之后到准入判定之前，唯一的让出点是
   * collectRecentSessionImages 的 await；窗口内能把这条链落定的出口有（已逐一读码）：
   *   - cancelChain：done + userStopped + userStopKind='runtime-stopped' + 正文是
   *     CHAIN_USER_STOP_RECEIPT_BODY → 行 cancelled
   *   - stopAll（cancelBySession）/ endCycle（周期硬超时）/ abort_dispatch：
   *     status='cancelled' → 行 cancelled
   *   - settleChainsOnAgentStop（子 agent 运行时被停止 / 重启）：done + userStopped +
   *     userStopKind='runtime-stopped'（用户）或 'runtime-restarted'（系统）→ 行 failed
   *     （可续派原因；与正常路径下排队链被停止的结局同形）。窗口内它把这条链当
   *     「在跑链」处理（queued 标记还没打），不投影账本——回执正文也是在跑变体
   *   其余出口到不了这条窗口（判死：刚注册、心跳是新的；任务级取消 / 暂停：调用方
   * cancelTask 对不存在的行先抛）；settle 出口（上一轮迟到的 task_reply）与「句柄
   * 落定即被容量驱逐」读不出该落哪种终态——不投影、记 warn，不猜。
   *
   * 投影顺序与原语（不能换）：先 ledgerEnqueueDispatch 建出「从未执行」的行（assigned +
   * 标记、不建 run、不设 startedAt；followup 复用链走它的复位分支），再调出口投影
   *（ledgerCancelDispatch / ledgerFailDispatch，两者都顺带清掉标记）。不能用
   * ledgerInsertDispatch——它会给一条从未执行的链建 run #1、写 startedAt、发 run 生命
   * 周期事件、占一次 max_runs 预算，与正常路径下被取消 / 判失败的排队链形状对不上；
   * 反过来先调出口投影则行还不存在，仍是「账本投影缺口」。
   *
   * 这里只补账本：回执由出口在窗口内投过（cancelChain / 子 agent 停止两处投递，其余
   * 出口本来不投），lane-status 出口已推过终态，闸门里从来没有这条链。
   */
  private projectChainSettledDuringRoute(
    taskId: string,
    chain: DispatchChainHandle | undefined,
    enqueueInput: DispatchLedgerInput & { queueProviderId: string | null },
  ): void {
    const warnUnexpected = (): void => {
      logger.warn('派发路由期间链已落定，但遇到未预期的终态（不在已知的窗口内出口里，账本不投影）', {
        taskId,
        chainStatus: chain?.status ?? null,
        outcome: chain?.outcome ?? null,
        userStopKind: chain?.userStopKind ?? null,
      });
    };
    if (chain === undefined) {
      warnUnexpected(); // 句柄落定即被容量驱逐：读不到终态
      return;
    }
    const stoppedByAgentRuntime =
      chain.userStopped === true &&
      (chain.userStopKind === 'runtime-stopped' || chain.userStopKind === 'runtime-restarted');
    // cancelChain 与 settleChainsOnAgentStop 的用户停止同为 runtime-stopped，靠正文分辨
    const cancelled =
      chain.status === 'cancelled' ||
      (stoppedByAgentRuntime &&
        chain.userStopKind === 'runtime-stopped' &&
        chain.body === CHAIN_USER_STOP_RECEIPT_BODY);
    if (!cancelled && !stoppedByAgentRuntime) {
      warnUnexpected(); // settle 出口（上一轮迟到的回执）/ 任务级取消暂停：不猜
      return;
    }
    ledgerEnqueueDispatch(enqueueInput);
    if (cancelled) {
      ledgerCancelDispatch(taskId);
      return;
    }
    ledgerFailDispatch(
      taskId,
      AGENT_RUNTIME_STOPPED_FAILURE_REASON[chain.userStopKind === 'runtime-restarted' ? 'system' : 'user'],
    );
  }

  /**
   * 补位启动复核（并发上限 spec §5.4 第 0 步）。三种不成立各有各的处置：
   *   ① 链已不在途（停止 / 取消 / 判死已把链落定）——旧名额确实该还：release 幂等
   *     （出口监听可能已还过）
   *   ② 同一 taskId 已不是启动时记下的那一轮（ABA，整分支评审 Important 2 / DPC-R17；
   *     句柄身份比较见 DPC-R17 的补充）——await ensureRunner 期间链被取消、队长 followup 复用了
   *     同一 taskId（原地复用：同对象、轮次 +1；或句柄被容量驱逐后重建：异对象、轮次从
   *     1 重新起算；两种都可能已重新占住名额或在队列里）：旧续体只返回、**绝不
   *     release**，那个名额 / 队列位属于新一轮；也不得 throw（会落进闸门 launchQueued
   *     的 .catch，按 taskId release，同样放掉新轮的名额）
   *   ③ 链仍是那一轮，但名额已不在（reconcile / 出口监听归还过）——放弃本轮启动
   * 调用点两处：(a) 补位微任务开跑时——补位走微任务，而停止会话（stopAll 第②步的
   * cancelBySession）与周期结束（endCycle）是同步循环，归还名额触发的补位可能在同一个
   * 调用栈里排到一条即将被取消的链；(b) ensureRunner 返回之后——自动拉起是真实的进程
   * 拉起（await 等待，可能数秒），等待期间链可能被落定，续体不再复核就会启动出没人管
   * 的回合，还会经 startRunFromQueue 给已取消的行建 run、清 errorMessage、落 startedAt
   *（把账本行改坏）；等待期间同一 taskId 被 followup 复用时，旧续体会用第一轮的
   * TaskConfig 把第二轮再跑一遍。
   *
   * @param launch 调用方在 await 之前记下的链身份（dispatchRoundIdentityOf）；调用点 (a)
   *   （前方无 await）不传——不比对身份
   */
  private recheckDispatchRound(taskId: string, launch?: DispatchRoundIdentity): boolean {
    const chain = dispatchRegistry.get(taskId);
    if (chain?.status !== 'in_flight') {
      // 预期路径（带排队链的 stopAll / endCycle 每次都会走到）——info 级即可
      logger.info('补位启动复核失败：链已不在途，放弃本轮启动', {
        taskId,
        chainStatus: chain?.status ?? null,
      });
      dispatchGate.release(taskId); // 幂等——两个调用点可能各归还一次
      return false;
    }
    if (launch !== undefined && !isSameDispatchRound(taskId, launch)) {
      logger.info('补位启动复核失败：同一 taskId 已进入新轮次或句柄已换，旧续体放弃（名额归新轮，不归还）', {
        taskId,
        roundAtLaunch: launch.round ?? null,
        roundNow: chain.round,
        handleReplaced: chain !== launch.handle,
      });
      return false;
    }
    if (!dispatchGate.isRunning(taskId)) {
      logger.info('补位启动复核失败：名额已被归还，放弃本轮启动', { taskId });
      dispatchGate.release(taskId); // 幂等补一次，无妨
      return false;
    }
    return true;
  }

  /**
   * 补位启动（供应商并发闸门 spec 2026-11-28 §5.4）：只服务「排队后被闸门补位」
   * 的启动——立即启动不由本方法承担（routeDispatch 未排队分支沿用现有代码）。
   * 调用方是闸门 launchQueued 的 Promise.resolve().then(start)——本方法向上抛
   * 的错误由闸门的 .catch 记 error 日志并归还名额；启动失败（runner 不可用 /
   * 第 5 步 executeTask 抛错）在方法内就地收口：链以 failed 落定（名额经落定触发的
   * 出口监听归还）、账本 failed、回执投递，不上抛（DPC-R15）。
   */
  private async startDispatchRound(input: {
    taskId: string;
    assignmentId: string;
    task: TaskConfig;
    sessionId: string;
  }): Promise<void> {
    const { taskId } = input;
    // 第 0 步复核（spec §5.4，详见 recheckDispatchRound）——任一不成立即放弃
    if (!this.recheckDispatchRound(taskId)) return;
    // 记下此刻的链身份（整分支评审 Important 2 / DPC-R17；句柄身份比较是其补充修订）。
    // await ensureRunner 期间同一 taskId 可能被 dispatch_followup 复用——第二次复核据此
    // 识别「已不是当初那一轮」：只认 taskId 的话复核会在新一轮的名额上通过，旧续体用
    // 第一轮的 TaskConfig 把第二轮再跑一遍。轮次与句柄对象都要比：句柄被注册表的已落定
    // 容量上限驱逐后同一 taskId 再注册的是新句柄、轮次从 1 重新起算，可能与此刻相等
    const launch = dispatchRoundIdentityOf(taskId);
    // 第 1 步取 runner（D1 同款：缺失经 ensureRunner 自动拉起——同 routeUserChat
    // 语义，spec v25 §4.6）。取不到 → 走「子 agent 未能启动」失败回执路径：链以
    // failed 落定（settle 触发出口监听归还名额，不在此手动 release）→
    // ledgerFailDispatch（排队行带 dispatchQueue 标记，顺带清掉；不用
    // markTaskFailed 直写）→ lane-status → 统一投递。
    let runner = this.runnerFor(input.sessionId, input.assignmentId);
    let pullUpError: string | undefined;
    if (!runner) {
      try {
        await this.pullUpRunner(input.sessionId, input.assignmentId);
        runner = this.runnerFor(input.sessionId, input.assignmentId);
      } catch (err) {
        pullUpError = err instanceof Error ? err.message : String(err);
        logger.warn('补位启动自动拉起失败', {
          assignmentId: input.assignmentId,
          taskId,
          error: pullUpError,
        });
      }
    }
    // 自动拉起是真实的进程拉起（await 等待）：等待期间链可能被停止 / 取消 /
    // 判死落定，或被 followup 复用成新一轮——续体必须再次复核（合并评审
    // Important 1：第 0 步只守住了微任务窗口，守不住这个等待）。链已落定 → 名额
    // 已由那次落定触发的出口监听归还，复核内的 release 是幂等补一次；已换轮
    // → 只返回，名额归新轮
    if (!this.recheckDispatchRound(taskId, launch)) return;
    if (!runner) {
      const reason = pullUpError ?? `runner 未找到（assignmentId=${input.assignmentId}）`;
      logger.error('补位启动目标 runner 不可用，链以 failed 落定并经统一投递', {
        assignmentId: input.assignmentId,
        taskId,
        reason,
      });
      this.failDispatchRoundOnStartError(taskId, reason, launch); // 紧跟复核、无 await：必是本轮
      return;
    }
    // 第 2 步账本启动投影（行 assigned → in_progress、建 run、去 dispatchQueue
    // 标记）。投影失败只 warn 不阻塞启动——与现有纪律一致。
    ledgerStartDispatch(taskId, input.sessionId);
    // 第 3 步出队复位：queued 复位 + 计时基准刷回出队时刻（心跳判死豁免随之解除，
    // 排队期不累积静默时长）
    dispatchRegistry.clearQueued(taskId);
    // 第 4 步 lane-status（行已 in_progress → 相位 active）
    this.maybePushLaneStatus(taskId);
    // 第 5 步执行。抛错 = 运行时没收到任务——照「runner 不可用」同款立即落定
    //（整分支评审 Important 3 / DPC-R15），不上抛（调用方是闸门里的 .catch，抛出会被
    // 记成语义不符的「闸门补位启动失败」）；名额由落定触发的出口监听归还，不手写
    // release。正常结束的名额归还同样由链落定（task_reply settle）触发的出口监听完成。
    // executeTask 可能挂住整个队长回合，期间「取消 → followup 同一 taskId」之后迟到的
    // reject 属于旧轮次（DPC-R15 的补充）：不落定、不归还，error 留痕也只在轮次相符时才记
    try {
      await runner.executeTask(input.task);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!this.failDispatchRoundOnStartError(taskId, reason, launch)) return; // 迟到的旧轮次失败：已忽略
      logger.error('补位启动的 executeTask 抛错，链以 failed 落定（名额经出口监听归还）', {
        taskId,
        error: reason,
      });
    }
  }

  /**
   * 启动失败收口（整分支评审 Important 3，DPC-R15）：运行时根本没收到任务（runner
   * 不可用；或 executeTask 抛错——抛错主站点在 warmPool.acquire，早于 child.send），
   * 链没有理由留在途等三分钟心跳判死——立即以 failed 落定并投递。三个调用点共用：
   * 补位启动的「runner 不可用」与第 5 步 executeTask 抛错、routeDispatch 未排队分支的
   * executeTask 抛错（后者落定后仍原样上抛，由 routeEvent 的边界留痕）。四步：
   *   1. settle(failed)——触发出口监听归还名额（落定是唯一归还点，不手写 release）
   *   2. ledgerFailDispatch——账本行有活动 run（直启 / 补位启动两种形态都是
   *      in_progress + run）→ failRun；排队标记若还在顺带清掉。失败原因 = reason
   *   3. lane-status 终态
   *   4. 统一投递（回执正文与「runner 不可用」路径同一模板）
   * 链已被并发落定（等待期间用户停了）→ settle 返回 undefined：账本与投递跳过，
   * 不重复投递。
   *
   * 轮次 / 句柄守卫（修复波复审残留①，DPC-R15 的补充修订）：launch 是调用方在 await executeTask
   * 之前记下的链身份。链已是别的一轮（原地复用：轮次变；驱逐重建：句柄换）时
   * **不落定、不归还、不投影、不投递**，只记一条 info 并返回 false——否则「第一轮
   * 拉起挂住 → 取消 → followup → 第二轮启动成功 → 第一轮才 reject」时，迟到的 reject
   * 落定的是此刻占着这个 taskId 的第二轮（链 failed、名额放掉、队长收到「第 2 轮已
   * 失败」，第二轮之后的回执全被幂等门忽略）。返回 false 时调用方不得上抛、不得记
   * error——那是新一轮的误报。
   *
   * @returns false = 迟到的旧轮次失败，已忽略；true = 已按本轮的失败收口
   */
  private failDispatchRoundOnStartError(taskId: string, reason: string, launch: DispatchRoundIdentity): boolean {
    if (!isSameDispatchRound(taskId, launch)) {
      logger.info('启动失败收口：启动失败的回执属于旧轮次，新一轮已在途，忽略（不落定、不归还名额）', {
        taskId,
        failedRound: launch.round ?? null,
        roundNow: dispatchRegistry.get(taskId)?.round ?? null,
      });
      return false;
    }
    const failBody = `【系统回执】子 agent 未能启动，任务未执行。原因：${reason}`;
    const handle = dispatchRegistry.settle(taskId, 'failed', failBody, 0);
    ledgerFailDispatch(taskId, reason);
    this.maybePushLaneStatus(taskId);
    if (!handle) return true;
    try {
      this.deliverReceipt(handle);
    } catch (err) {
      // 投递收口抛出会落进闸门 launchQueued 的 .catch（补位路径）或 routeEvent 的边界
      //（直启路径），被记成语义不符的日志——就地 warn（逐链隔离同 sweepOnce B12）：
      // 链已 failed 落定、回执行已落库，丢的只是即时投递（叫起兜底 / 下回合历史重放仍在）
      logger.warn('启动失败链的回执投递抛错（不影响落定）', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  /**
   * 排队时告知队长（供应商并发上限 spec 2026-11-28 §5.8）：与「重复派发被拒」
   * 提示同款——队长 runner 的 steer 注入其当前流；流已关（steer 返回 false，
   * 队长回合已结束）只记日志不另起回合——队长稍后仍会从回执得知结果，任务卡上
   * 也看得到「排队」。一个派发一条提示；整体 try/catch 只 warn（通知不值得炸
   * 排队路径）。
   */
  private notifyPmQueued(
    content: Record<string, unknown>,
    // 会话 id（2026-12-01 团队作用域设计 §7.1）：PM runner 按会话解析作用域后取
    sessionId: string,
    taskId: string,
    dispatchFrom: string,
    providerId: string | null,
    decision: { position?: number; running?: number; cap?: number },
  ): void {
    const pmStream = typeof content.tool_stream_session_id === 'string' ? content.tool_stream_session_id : undefined;
    const pmRunner = this.runnerFor(sessionId, dispatchFrom);
    if (!pmStream || !pmRunner || typeof pmRunner.steer !== 'function') return;
    const title = typeof content.title === 'string' ? content.title.trim() : '';
    const label =
      title.length > 0 ? `${safeTaskIdText(taskId)}（${title}）` : safeTaskIdText(taskId);
    const position = decision.position ?? 0;
    const positionText = position === 0 ? '下一个开始' : `前面还有 ${position} 个`;
    try {
      // 供应商名解析挪进 try（Task 6 修复轮）：getProvider 查库，异常不值得
      // 炸排队提示（与整体 try/catch 同语义）
      const providerName =
        providerId !== null ? (getProvider(providerId)?.name ?? providerId) : String(providerId);
      const text =
        `【系统提示】任务链 ${label} 已排队：${providerName} 的派发并发已满（${decision.running}/${decision.cap}），` +
        `${positionText}。有空位会自动开始，无需重发；结果到了系统会自动通知你。`;
      const accepted = pmRunner.steer(pmStream, text);
      if (accepted === false) {
        logger.info('排队提示未送达（队长回合已结束）——结果回执稍后仍会自动通知', { taskId });
      }
    } catch (err) {
      logger.warn('排队提示 steer 失败（不影响排队）', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * task_reply event → 链落定（applyRegistryReply）→ 统一回执投递。
   *
   * 旧「向主 agent runner 转发 task-reply（notifyTaskReply）」的两处通道已退役
   * （AL-R15 后半，控制方裁定）：子进程靠回执注入解除 wait_chains 在册等待
   * （Task 4），若主进程又转发 task-reply 又注入，同一条回执会「工具结果 +
   * 注入」双份呈现。现在回执只经 deliverReceipt 投递——忙则注入、闲则攒齐
   * 再叫，每条回执恰一次进主 agent 上下文（INV-1 / INV-6）。
   *
   * @param assignmentId 已知的 PM runner key（签名兼容保留——转发通道退役后无消费点）
   */
  private async routeTaskReply(event: InternalEvent, assignmentId?: string): Promise<void> {
    const content = event.getContent();
    const taskId = content.task_id;
    if (typeof taskId !== 'string') return;

    // 主进程链注册表更新（心跳 / 终态翻转 + 落行 + 投递队列）。
    // B2（R2 fail-closed）：settle/心跳只接受链的目标子 agent 本人回执——
    // reject（会话不存在/非成员——攻击者可经 envelope sessionId 安排）或
    // 反查不一致一律忽略；仅环境性 DB 失败降级放行。第三方子进程经此路径
    // 既不能翻转他人链终态，也不能用伪造心跳为死亡链续命
    this.applyRegistryReply(
      content,
      resolveSender(event.getSender(), event.getRoomId() ?? ''),
    );
    void assignmentId;
  }

  /**
   * receipt_read event（D19 已读确认，Task 4 线协议 content = { task_id, round }）
   * → 投递队列标记送达。B2 fail-closed：发送者经 resolveSender 反查后必须等于
   * 该链的 pmAssignmentId（队长本人）——链不在册（容量驱逐 / 伪造 taskId）时
   * 无身份可比对，一律丢弃（宁多一次重投不可伪造确认）。
   */
  private routeReceiptRead(event: InternalEvent): void {
    const content = event.getContent();
    const taskId = content.task_id;
    const round = content.round;
    if (
      typeof taskId !== 'string' ||
      typeof round !== 'number' ||
      !Number.isInteger(round) ||
      round < 1
    ) {
      logger.warn('receipt_read 载荷形状非法，丢弃', { taskId, round });
      return;
    }
    const chain = dispatchRegistry.get(taskId);
    if (!chain) {
      logger.warn('receipt_read 链不在册（无法验证身份），丢弃', { taskId, round });
      return;
    }
    const senderLookup = resolveSender(event.getSender(), chain.sessionId);
    if (senderLookup.outcome !== 'ok' || senderLookup.assignment !== chain.pmAssignmentId) {
      logger.warn('receipt_read 发送者非该链主 agent，丢弃', {
        taskId,
        round,
        outcome: senderLookup.outcome,
      });
      return;
    }
    this.receiptDelivery.onReceiptRead(receiptKey(taskId, round));
  }

  /**
   * 派发时周期锚点维护（C1 Task 2 / C1 Task 5 / C2 Task 3，自 routeDispatch 抽出
   * ——「子 agent 未能启动」的失败回执分支同样需要周期语境：失败链也入周期
   * 链集，其例外回执才能被投递队列判为「周期 open」而立即叫起，否则
   * decideDelivery 按迟到回执丢弃，队长永远看不到失败）。
   * 会话无 open 锚点且派发者为主 agent（leader）→ 落新锚点行；同周期追加链
   * → taskIds 追加（追问轮照过锚点门——跨周期追问旧链追加进当前周期）。
   * 锚点建立/追加后通知 PM 子进程周期语境；新锚点武装硬超时看门狗。
   * 维护失败只 warn——派发链路不受影响（宁少周期不可断会话）。
   * 快照口径（R18）：锚点链集 ∩ registry 在册链——与 buildCycleTurnContext
   * 共享 registeredCycleChainIds（新锚点分支的首链刚 register 必在册）。
   */
  private maintainCycleAnchor(roomId: string, taskId: string, dispatchFrom: string): void {
    if (roomId === '' || !isSessionLeader(roomId, dispatchFrom)) return;
    try {
      const probe = hasOpenCycle(roomId);
      let cycleNo: number;
      let cycleTaskSnapshot: string[];
      if (probe.open && probe.cycleNo !== undefined) {
        appendCycleTask(roomId, probe.cycleNo, taskId);
        cycleNo = probe.cycleNo;
        cycleTaskSnapshot = registeredCycleChainIds(roomId, cycleNo);
      } else {
        cycleNo = insertCycleAnchor(roomId, [taskId]);
        cycleTaskSnapshot = registeredCycleChainIds(roomId, cycleNo);
        // 新周期开启：该会话的停止标记清除（用户让这条会话继续工作——
        // 停止标记复核据此恢复放行，见 wakeLeader）
        stoppedSessions.delete(roomId);
        armCycleHardTimeout(roomId, cycleNo, () =>
          this.onCycleHardTimeout(roomId, cycleNo, dispatchFrom),
        );
      }
      const pmRunner = this.runnerFor(roomId, dispatchFrom);
      // typeof guard：测试/旧构造的结构子集 runner 无此方法（steer 同法）
      if (pmRunner && typeof pmRunner.notifyCycleContext === 'function') {
        pmRunner.notifyCycleContext(roomId, cycleNo, cycleTaskSnapshot);
      }
    } catch (err) {
      logger.warn('周期锚点维护失败（派发链路不受影响）', {
        sessionId: roomId,
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * abort_dispatch event → 级联中断子 agent 的 dispatch task。
   *
   * PM 子进程的 dispatch-wait onAbort 发出此 event（content 携带
   * sub_stream_session_id = 子 agent 流 session id，见 dispatch.ts
   * buildAbortDispatchMessage）。此处对全部 runner 广播
   * runner.abortStream(subStreamSessionId)——与 notifyTaskReply 广播语义一致，
   * 各 runner 的 activeTasks 活跃表自然过滤，只有持有该子流的 runner
   * 真正向子进程下发 abort IPC；找不到目标（流已结束/子 agent 未启动）时
   * 各 runner 均为 no-op，仅记 warn，不抛错。
   *
   * 注意：PM 自身 stream 的中止走 abortStreamBySessionId 内部直达路径
   * （session-lane 精确中止 → runtime-registry 广播），不经本路由。
   */
  private async routeAbortDispatch(event: InternalEvent): Promise<void> {
    const content = event.getContent();
    const taskId = content.task_id;
    const subStreamSessionId = content.sub_stream_session_id;
    // 关键字段缺失 → 无法定位子 agent 流，丢弃（warn 不抛错，避免阻塞桥的后续 event）
    if (typeof taskId !== 'string' || typeof subStreamSessionId !== 'string') {
      logger.warn('routeAbortDispatch content 缺关键字段（task_id / sub_stream_session_id）', { content });
      return;
    }
    // v2.9：链注册表取消——cancelled 恒不投递（abort 止损后的迟到回执不唤醒 PM）
    dispatchRegistry.cancel(taskId);
    ledgerCancelDispatch(taskId); // D4：账本投影
    this.maybePushLaneStatus(taskId); // lane-status：取消终态即时推送
    if (this.opts.runners.size === 0) {
      // 无 runner 可广播——子 agent 未启动 / 已停止 / 进程重启中。abort 信号丢失，
      // 兜底交给 PM 侧 abort 后 reject（dispatch-wait onAbort）+ 子 agent 自身的
      // 渐进式超时——上游不需要「已广播」信息（实际并未广播）。
      logger.warn('routeAbortDispatch 无 runner 可广播（子 agent 未启动或已停止）', {
        taskId,
        subStreamSessionId,
      });
      return;
    }
    this.broadcastAbortDispatch(taskId, subStreamSessionId);
  }

  // === 三级中断级联（spec 2026-10-13-dispatch-receipt §7.3 / §7.5 / §7.6）===

  /**
   * abort_dispatch 广播内核——事件路由（routeAbortDispatch）与中断级联
   * （stopAll / cancelChain）的事件无关共用段：对全部 runner 广播
   * runner.abortStream(subStreamSessionId)，各 runner 的 activeTasks 活跃表
   * 自然过滤，只有持有该子流的 runner 真正下发 abort IPC。
   */
  private broadcastAbortDispatch(taskId: string, subStreamSessionId: string): void {
    for (const [assignmentId, runner] of this.opts.runners.entries()) {
      // typeof guard（endCycle b 步同法）：结构子集 runner / 损坏 runner 无此
      // 方法——跳过而非抛穿（abort 广播是 fire-and-forget 增强，单 runner
      // 缺席不阻断停止链路）；跳过记 debug 痕迹（P2 停止切片：静默跳过无日志
      // 排障盲区，Task 3 minor 递延项）
      if (typeof runner.abortStream === 'function') {
        runner.abortStream(subStreamSessionId);
      } else {
        logger.debug('runner 缺 abortStream，跳过广播', {
          taskId,
          subStreamSessionId,
          assignmentId,
        });
      }
    }
    logger.info('abort_dispatch 已广播', {
      taskId,
      subStreamSessionId,
      runnerCount: this.opts.runners.size,
    });
  }

  /**
   * 周期中止/闭合（C1 Task 5；P2 停止切片起调用方为 stopAll 步骤⑤ /
   * 硬超时看门狗 / 【Task 7 起】空闲边沿闭合判定——IPC cycle:end 通道已退役）：
   * 结束会话当前未闭合周期——abort 周期内在途链（routeAbortDispatch 族三件套；
   * natural 闭合放过本周期已有队长待答复问题的链——AL-R35 设计 §6.6，user 急停
   * 与 timeout 到点仍中止全部在途链）+
   * 队长 steer 注入 cycle_ended 标记（仅 timeout——P2 起 user = 停止不注入，挂起等待部分结果语境聚合）+
   * 子进程周期语境清广播 + 锚点 closed + 硬超时定时器取消。
   * 幂等（无未闭合周期 no-op）。
   *
   * 终审 I-1：闭合时注入合批窗口内的待注入用户消息**回流**而非丢弃——队长
   * 终文/闭合恰是用户追问高发时刻，入队后 ≤8s 内周期闭合会让消息永不被
   * 处理。回流经共享占道循环派发（2026-11-26 D20），但**绝不注入**（AL-R8，
   * 各种闭合一致）：闭合恰逢队长回合收尾（旧守卫查询期间 / 新模型超时注入
   * 期间的竞态窗口）时，车道条目在场、IPC 层 steer 会成功，但注入的内容落进
   * 一个马上结束的回合等于丢消息。skipSteer 让循环
   * 跳过注入、按死通道收掉条目（该流马上结束，它自己的 clearLaneIfMatch 之后
   * 成为空操作）、占道派发新回合，车道随即指向新流。
   * P2 停止切片注记：reason='user' 只经 stopAll 到达（步骤①已预清注入队列，
   * 此处回流恒拿空集——原 cycle:end 直达路径已退役）。
   */
  endCycle(sessionId: string, reason: CycleEndReason, leaderAssignmentId?: string): CycleEndOutcome {
    const out = runEndCycle(sessionId, reason, {
      runners: this.opts.runners,
      pushLaneStatus: (taskId) => this.maybePushLaneStatus(taskId),
      // I-2：timeout 聚合指令的注入目标 = 队长自己的在跑流（仅 timeout 消费）
      leaderAssignmentId,
      // I-1（单一解析器）：runner 按会话解析作用域后取——挂团会话队长的 runner
      // 挂在 inst@teamId 键上，裸键查找永远落空，聚合注入会静默失效
      runnerFor: (s, i) => this.runnerFor(s, i),
    });
    if (out.status === 'closed') {
      // 闭合之后的清理（Task 7 必带项 5）：投递队列整份清除（未确认的注入
      // 随之消失——闭合后零叫起，迟到回执只落行）、本周期提醒标记清除
      //（新周期重新提醒）。processedKeys 等会话状态随 states.delete 一并释放。
      this.receiptDelivery.clear(sessionId);
      if (out.cycleNo !== undefined) {
        cycleReminderMarks.delete(`${sessionId}#${out.cycleNo}`);
      }
      const entries = takePendingCycleInjects(sessionId);
      if (entries.length > 0) {
        logger.info('周期闭合时仍有待注入用户消息，回落派发新回合', {
          sessionId,
          reason,
          merged: entries.length,
        });
        // AL-R8：闭合回流绝不注入（闭合时队长回合仍在收尾，注入落进即将结束
        // 的回合等于丢消息）——skipSteer 让循环收掉条目、占道派发新回合
        this.dispatchCycleInjectFallback(sessionId, entries, { skipSteer: true });
      }
    }
    return out;
  }

  /**
   * 周期硬超时回调（D17 / Task 7 必带项 4，看门狗直火）：到点后周期照旧立即
   * 闭合——先清投递队列（闭合后不再有回执投递；唯一例外是本方法的超时收尾
   * 指令，它在闭合之后投递、不进回执队列）→ endCycle('timeout')（既有步骤
   * 不变：中止在途链、在忙时注入聚合指令、产 timeout 卡）→ 车道上没有主
   * agent 自己的活跃流时叫起收尾一次（判忙按队长在跑表——getLaneOf + 
   * hasActiveForSession，不用单条目 getLane：别的成员的回合会覆盖它）。
   * 在忙时不另起回合（聚合指令注入已在 endCycle 内完成）；各步 fail-soft。
   */
  private onCycleHardTimeout(sessionId: string, cycleNo: number, assignmentId: string): void {
    try {
      this.receiptDelivery.clear(sessionId);
    } catch (err) {
      logger.warn('周期硬超时清投递队列失败（继续闭合）', {
        sessionId,
        cycleNo,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    let out: CycleEndOutcome | null = null;
    try {
      out = this.endCycle(sessionId, 'timeout', assignmentId);
    } catch (err) {
      // B4：闭合调用整体包护（修复环 Minor 3 改准）：本方法是定时器回调，
      // 但异常并不直接逃到进程——看门狗 fire 早有兜底（armCycleHardTimeout
      // 的 try/catch，吞掉异常并记 error），**原缺陷是闭合抛错时收尾叫起
      // 随之丢失**：异常在本方法内未包、直接冒到 fire 的兜底被吞，主 agent
      // 与用户都不知道周期到了时限。闭合失败之后仍然执行收尾叫起——与
      // docstring「各步 fail-soft」一致
      logger.warn('周期硬超时闭合失败（仍执行收尾叫起）', {
        sessionId,
        cycleNo,
        assignmentId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (out && out.status !== 'closed') return; // 竞态兜底：周期已被先行闭合 → 无收尾投递
    // I-2：跳过叫起的唯一条件 = 聚合指令确实注进了队长自己的流
    //（aggregateInjected 出参——不再按「车道在场 / hasActiveForSession」推断：
    // 车道条目可能指向已死的流，推断注入成功会让队长整轮收不到任何超时指令）。
    // 注入失败（无车道 / 流已关）→ 照常叫起收尾，正文自包含超时语境。
    if (out && out.aggregateInjected === true) {
      logger.info('周期硬超时收尾：聚合指令已注入队长当前回合（不另起回合）', {
        sessionId,
        cycleNo,
        assignmentId,
      });
      return;
    }
    logger.info('周期硬超时收尾：叫起主 agent', { sessionId, cycleNo, assignmentId });
    void this.wakeLeader(sessionId, assignmentId, buildCycleTimeoutBody(cycleNo), {
      reason: `周期硬超时收尾（周期 #${cycleNo}）`,
    });
  }

  /**
   * 会话级急停（spec §8.2，IPC session:stopAll / hub delegation stopSession 共用）。
   * P2 停止切片起扩展为完整急停（Task 7 再加投递队列清空与停止标记——执行序
   * 固定；各步 fail-soft 同族——单步失败只 warn，不阻断后续步骤）：
   *   ⓪ receiptDelivery.clear()——投递队列整份清除（Task 7 必带项 5，替代原
   *      ⑥ pendingDeliveries.clear 并前移到最前）：排队回执不再于下一 idle 边沿
   *      投递——用户停止之后产生的回执只落行不再投递（设计 §6.5 / D14「不投递」）
   *   ⓪b stoppedSessions 停止标记（Task 7 必带项 3）：叫起派发的异步链恢复后
   *      据此复核放弃（INV-9 停止之后不投递）
   *   ① clearPendingCycleInject——注入合批队列作废（先清，⑤ endCycle 回流拿
   *      空集；停止竞态窗口内新到的消息走 fireCycleUserInject 的既有回落=新
   *      回合，语义正确「停止后的下一句话开新周期」，§8.1.7）
   *   ② dispatchRegistry.cancelBySession 循环（broadcastAbortDispatch + 账本
   *      投影 + lane-status 推送）——既有
   *   ③ runner.abortTasksBySession（executionSessionId 命中的全部活跃流，含
   *      队长 ephemeral 流本身——与裸 endCycle 的区别：回合直接中断、无收尾
   *      轮）；现在每条被中止流武装 5s 强杀兜底（agent-runner armForceKill，
   *      与 abortStream 同款——race 快速路径失效时给出确定性终局）
   *   ④ closeSessionHumanRequests——本会话全部 pending 人工请求置 cancelled
   *      （链绑的验收/提问/授权 + taskId=null 的队长提问；与本次会话无关的
   *      看板验收卡不在此 scope）
   *   ⑤ endCycle(sessionId, 'user')——周期立即闭合出汇总卡（Task 2 语义：
   *      不聚合、不登记、未收口链 verdict interrupted；无未闭合周期幂等 no-op）
   *
   * 任务行不显式取消（设计 §8.2 新增清单无此项）：链收口走 ② 的 registry
   * cancel + 既有 settleChainsOnAgentStop（bootstrap 停止回调），任务行保持
   * 未收口态由 verdict 兜住（cancelled / paused → interrupted）。
   * 返回形状不变：{ stoppedStreams, cancelledChains }。
   */
  stopAll(sessionId: string): { stoppedStreams: number; cancelledChains: number } {
    // ⓪ 投递队列清空（Step 5，替代原 ⑥ pendingDeliveries.clear——用户停止
    //    之后产生的回执只落行不再投递，设计 §6.5 / D14「不投递」口径）
    this.receiptDelivery.clear(sessionId);
    // ⓪ 人工答复排队项一并作废（fix/agent-wake-reliability Task 3）：用户
    //    急停之后不再为排队答复叫起新回合（排队项与投递队列同位置清除）
    clearPendingHumanAnswers(sessionId);
    // ⓪b 停止标记（Task 7 必带项 3）：叫起派发的异步链（await ensureRunner）
    //    恢复后据此复核放弃（判「是否被停止」而非「投递状态在不在」——硬超时
    //    收尾先 clear 再叫起，按状态存在性判会把超时收尾吞掉）。新周期开启或
    //    用户下次发消息时清除
    stoppedSessions.add(sessionId);
    // ① 注入合批队列作废（先清——⑤ 的 endCycle 回流拿空集，停止中入队的
    //    补充消息作废而非回流派发）
    try {
      clearPendingCycleInject(sessionId);
    } catch (err) {
      logger.warn('stopAll 清注入队列失败（继续后续步骤）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // ② 链取消：registry cancel + abort 广播 + 账本投影 + lane-status 推送
    //    （子操作各自内置 fail-soft：safeSend / ledgerCancelDispatch /
    //    maybePushLaneStatus 均有捕获；本层再兜整步）
    let cancelled: string[] = [];
    try {
      cancelled = dispatchRegistry.cancelBySession(sessionId);
      for (const taskId of cancelled) {
        const h = dispatchRegistry.get(taskId);
        if (h?.subStreamSessionId) this.broadcastAbortDispatch(taskId, h.subStreamSessionId);
        ledgerCancelDispatch(taskId); // D4：账本投影
        this.maybePushLaneStatus(taskId); // lane-status：取消终态即时推送
      }
    } catch (err) {
      logger.warn('stopAll 链取消失败（继续后续步骤）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // ③ 中止流：全部 runner 按 executionSessionId 命中（含队长 ephemeral 流）；
    //    单个 runner 异常只 warn——不阻断其余 runner 与后续步骤
    let stoppedStreams = 0;
    for (const runner of this.opts.runners.values()) {
      try {
        if (runner.abortTasksBySession(sessionId)) stoppedStreams += 1;
      } catch (err) {
        logger.warn('stopAll 中止 runner 流失败（继续其余 runner）', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // ④ 本会话全部 pending 人工请求关闭（链绑 acceptance / taskId=null 队长提问）
    let closedRequests = 0;
    try {
      closedRequests = closeSessionHumanRequests(sessionId);
    } catch (err) {
      logger.warn('stopAll 关闭人工请求失败（继续后续步骤）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // ⑤ 周期立即闭合（Task 2 语义：user = 停止——不聚合、不登记、interrupted；
    //    无未闭合周期幂等 no-op）
    try {
      const out = this.endCycle(sessionId, 'user');
      logger.info('stopAll 周期闭合', {
        sessionId,
        outcome: out.status,
        cycleNo: out.cycleNo,
      });
    } catch (err) {
      logger.warn('stopAll 周期闭合失败（继续后续步骤）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    logger.info('stopAll 完成', {
      sessionId,
      stoppedStreams,
      cancelledChains: cancelled.length,
      closedRequests,
    });
    return { stoppedStreams, cancelledChains: cancelled.length };
  }

  /**
   * 链级取消（spec §7.6，IPC dispatch:cancelChain）——renderer 只持
   * subStreamSessionId（chip 查找键），taskId 入口留给主进程内部调用。
   * 查无 / 已终态 → not_found（幂等：取消一条非在途链没有可观察效果）。
   *
   * Task 6（设计 §6.5 / D14）：单链止损是投递例外——旧「registry.cancel 置
   * cancelled 恒不投递」让主 agent 永远不知道这条链被停了。现改为
   * settleUserStop 落回执行（done + userStopped）+ deliverReceipt 例外立即
   * 投递（忙则注入、闲则叫起）。settleUserStop 相比旧 cancel 只差 status 值
   * （cancelled → done+failed+userStopped）：completedAt 与 settled 容量驱逐
   * 两者都有，迟到回执幂等门（非 in_flight → undefined）等效；
   * ledgerCancelDispatch / lane-status / abort 广播三步原样保留。
   */
  cancelChain(arg: { taskId?: string; subStreamSessionId?: string }): { status: 'cancelled' | 'not_found' } {
    const chain =
      arg.taskId !== undefined
        ? dispatchRegistry.get(arg.taskId)
        : arg.subStreamSessionId !== undefined
          ? dispatchRegistry.findBySubStream(arg.subStreamSessionId)
          : undefined;

    if (!chain || chain.status !== 'in_flight') return { status: 'not_found' };
    // 正文只留第一句（AL-R19 第 2 条）：「不要重新派发」由落库尾注统一承载
    //（buildChainReceiptBody 的 userStopped 分支），不在此重复
    const handle = dispatchRegistry.settleUserStop(
      chain.taskId,
      CHAIN_USER_STOP_RECEIPT_BODY,
      'runtime-stopped',
    );
    ledgerCancelDispatch(chain.taskId); // D4：账本投影
    this.maybePushLaneStatus(chain.taskId); // lane-status：取消终态即时推送
    if (chain.subStreamSessionId) this.broadcastAbortDispatch(chain.taskId, chain.subStreamSessionId);
    if (handle) this.deliverReceipt(handle); // 落回执行 + 例外立即投递
    return { status: 'cancelled' };
  }

  // === v2.9 事件驱动 dispatch：链注册表联动 + 未消费回执落行 ===

  /**
   * task_reply content → DispatchRegistry 更新 + 投递判定（routeTaskReply 消费）。
   * in_progress → 心跳续命；终态 → 统一走 deliverReceipt（落回执行 + 投递队列）。
   * 未注册链（历史遗留 / 伪造 task_id）→ no-op，不影响既有路径。
   * B2（R2 fail-closed）：链存在时，reject 或反查 ≠ subAssignmentId 一律忽略；
   * degrade（环境性 DB 失败）降级放行（桥层绑定已保证 sender 不可伪造）。
   */
  private applyRegistryReply(
    content: Record<string, unknown>,
    senderLookup: SenderLookup,
  ): void {
    const taskId = content.task_id;
    if (typeof taskId !== 'string') return;
    const status = content.status;
    if (typeof status !== 'string') return;
    const chain = dispatchRegistry.get(taskId);
    if (chain) {
      if (senderLookup.outcome === 'reject') {
        logger.warn('task_reply sender 身份校验失败，忽略', { taskId });
        return;
      }
      if (
        senderLookup.outcome === 'ok' &&
        senderLookup.assignment !== chain.subAssignmentId
      ) {
        logger.warn('task_reply sender 与链的目标子 agent 不符，忽略', {
          taskId,
          senderAssignment: senderLookup.assignment,
          subAssignmentId: chain.subAssignmentId,
        });
        return;
      }
    }
    if (status === 'in_progress') {
      // 心跳续命 + lane-status piggyback（原【进度分段】挂点，P3 §6.3 改道实时
      // 通道）：maybePush 内无 notify / 投递路径——纯泳道可见性，不改变
      // 「心跳不唤醒 PM」的既有语义
      if (dispatchRegistry.heartbeat(taskId)) {
        this.maybePushLaneStatus(taskId);
      }
      return;
    }
    if (status !== 'completed' && status !== 'failed' && status !== 'needs_input') return;
    const body = typeof content.body === 'string' ? content.body : '';
    const toolCallsUsed =
      typeof content.tool_calls_used === 'number' ? content.tool_calls_used : undefined;
    // R3 真实 token 遥测：task_reply 携带 usage_total（snake_case 线协议）时
    // 随 settle 透传账本层累积写 actual_tokens（parseUsageTotal 宽进——坏字段
    // 按缺席，不阻塞 settle）
    const usage = parseUsageTotal(content.usage_total);
    const handle = dispatchRegistry.settle(taskId, status, body, toolCallsUsed);
    // D4：settle → tasks（completed→completeDispatchChain 交回即完成 / failed→
    // failRun / needs_input→裁决分流：adjudication 载荷 → enterWaitingHuman，否则
    // requestHuman 用户卡）
    ledgerSettleDispatch(taskId, status, body, usage);
    // lane-status：settle 翻转即时推送（phase 翻转不受节流窗约束）——投影已
    // 同步落定（completeDispatchChain 同步写 completed），此处读到的是权威任务态
    this.maybePushLaneStatus(taskId);
    // Step 5（spec §6.3/§6.4）：三种落定状态（completed / failed / needs_input）
    // 统一走 deliverReceipt——落回执行 → classifyReceipt → 投递队列（忙则注入、
    // 闲则攒齐再叫、例外立即）。needs_input 不再分叉 adjudication 直投
    // （deliverAdjudicationToPm 退役）；无 adjudication 结构的旧格式同样落
    // 统一回执行（正文内层退化为原 body）并按例外投递。重复落定（registry
    // 幂等返回 undefined）不再进队列——去重由本处的 handle 判定与队列键共同承担
    if (handle) {
      this.deliverReceipt(handle);
    }
  }

  /**
   * task_reply_ack 消费（spec 2026-10-13 §6.1）：PM 已内联消费 → 等同已投递，幂等。
   * 非法载荷（task_id 缺失 / 非字符串）no-op 不抛错——ack 是优化路径而非关键路径。
   */
  applyRegistryAck(content: Record<string, unknown>): void {
    const taskId = content.task_id;
    if (typeof taskId !== 'string') return;
    dispatchRegistry.markConsumed(taskId);
  }

  /**
   * lane-status 推送节流间隔（P3 spec §6.3）：同链两条推送的最小时间距离。
   * 事件时判定（心跳 piggyback / settle / cancel 翻转点的时间检查），无定时器；
   * phase 翻转、排队位次变化即时放行（罕见事件，泳道头部状态必须及时——仍受值去重保护）。
   */
  private readonly laneStatusLast = new Map<
    string,
    {
      toolCalls: number;
      fileChanges: number;
      phase: LanePhase;
      /** 排队位次（排队中的链才有；不在排队 = undefined——位次变化即时放行的比较基准） */
      queuePosition?: number;
      sentAt: number;
    }
  >();

  /**
   * 泳道 phase 推导（P3 spec §6.3）：registry 链态 + tasks 行双源。
   *   1. needs_input 是特殊在途态（链不进 done）——裁决载荷可解析 = 等队长
   *      拍板（waiting_leader），否则 requestHuman 用户卡语义（waiting_human）；
   *      tasks 行两类都落 waiting_human，区分度只在链 body 的载荷
   *   2. 其余按 tasks 行映射：in_progress→active / waiting_human→waiting_human /
   *      submitted→waiting_leader（待验收，验收权归队长）/ paused→standby /
   *      pending·assigned·session_queued→queued（配额/车道排队）/ 终态→terminal
   *   3. 无任务行（账本投影失败 / DB 异常）：按链态兜底 in_flight→active、
   *      settled→terminal
   * 调用方（maybePushLaneStatus）整体 try/catch——本方法读 DB 可抛。
   */
  private deriveLanePhase(taskId: string, chain: DispatchChainHandle | undefined): LanePhase {
    if (chain && chain.status === 'in_flight' && chain.outcome === 'needs_input') {
      return parseAdjudicationBody(chain.body) ? 'waiting_leader' : 'waiting_human';
    }
    const task = getTask(taskId);
    if (task) {
      switch (task.status) {
        case 'in_progress':
          return 'active';
        case 'waiting_human':
          return 'waiting_human';
        case 'submitted':
          return 'waiting_leader';
        case 'paused':
          return 'standby';
        case 'pending':
        case 'assigned':
        case 'session_queued':
        case 'draft':
          return 'queued';
        case 'completed':
        case 'failed':
        case 'cancelled':
          return 'terminal';
      }
    }
    if (!chain) return 'terminal';
    return chain.status === 'in_flight' ? 'active' : 'terminal';
  }

  /**
   * 泳道状态推送（P3 spec §6.3，取代 2026-11-04 的【进度分段】会话行——
   * 2min 刷屏消息退役，链进度改走不落库的实时通道）：
   *   - 数据源：countToolCallsForTask / countJournalChangesForTask（W2 助手，
   *     故障降级 0）+ deriveLanePhase
   *   - 节流：每链 ≥5s 且值（计数或 phase）变化才发；phase 翻转、排队位次变化
   *     即时发（排队中的链没有心跳，位次走节流窗会长期陈旧）；终态推送后清
   *     节流位（防 Map 无界增长；followup 复用链重新起算，晚到的重复终态推送
   *     对 renderer 是同值幂等覆盖）
   *   - fire-safe：compute/push 任一步失败只 warn——可见性是增强不是前提
   *     （与回执行降级纪律一致）
   * 挂点：心跳 piggyback（applyRegistryReply）、settle、register、cancel 族、
   * sweepDead——即链生命周期全部状态翻转处。
   */
  private maybePushLaneStatus(taskId: string): void {
    try {
      const chain = dispatchRegistry.get(taskId);
      if (!chain) return; // 未注册链（历史遗留 / 伪造 task_id）零推送
      const phase = this.deriveLanePhase(taskId, chain);
      // 排队位次（spec §5.9）：只在链处于供应商并发闸门的排队中时取——不在
      // 排队中的链载荷里没有 queuePosition 这个键（不是带 undefined）
      const queuePosition = chain.queued === true ? dispatchGate.queuePositionOf(taskId) : undefined;
      const toolCalls = countToolCallsForTask(taskId);
      const fileChanges = countJournalChangesForTask(taskId);
      const now = Date.now();
      const last = this.laneStatusLast.get(taskId);
      if (last !== undefined) {
        if (last.phase === phase) {
          // 排队位次变化 → 即时放行（与相位翻转同等对待——排队中的链没有
          // 心跳，若受节流窗约束位次会长期陈旧）
          if (last.queuePosition === queuePosition) {
            // 值未变，或纯计数变化未过节流窗口 → 抑制
            if (last.toolCalls === toolCalls && last.fileChanges === fileChanges) return;
            if (now - last.sentAt < LANE_STATUS_MIN_INTERVAL_MS) return;
          }
        }
        // phase 翻转 → 即时放行（下方落位新节流状态，同值重复翻转发不出）
      }
      if (phase === 'terminal') {
        this.laneStatusLast.delete(taskId);
      } else {
        this.laneStatusLast.set(taskId, { toolCalls, fileChanges, phase, queuePosition, sentAt: now });
      }
      pushLaneStatus(
        chain.sessionId,
        taskId,
        { toolCalls, fileChanges, phase, updatedAt: now, ...(queuePosition !== undefined ? { queuePosition } : {}) },
      );
    } catch (err) {
      logger.warn('lane-status 推送失败（不影响主链路）', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 裁决载荷的宽进字段提取（B19 N7 / B21）：body 是 JSON 且带
   * adjudication[field] 字符串时返回它——parseAdjudicationBody 整体拒绝的
   * 形状（如空 title / options 非法）下，清单句仍有可用的字段可取，不回落
   * 成原始 JSON 文本。title 只认**修剪后非空**的串（「title 非空时优先取
   * title」；空白 title 与空串同样没有清单句价值——B21 补：纯空白此前被
   * length 判据放过，清单句跌回内层模板首行）；prompt 沿用 B19 语义（任意
   * 字符串，含空串——空串时清单句交由 itemLine 的既有回落，清单句取材面
   * 与 B19 之前不同：B19 起多一层「载荷 prompt 字段」可取）。非 JSON /
   * 无该字段 / 类型不符返回 undefined。只服务清单句取材，不做整体校验。
   */
  private adjudicationFieldOf(body: string | undefined, field: 'title' | 'prompt'): string | undefined {
    if (typeof body !== 'string' || body.length === 0) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      return undefined;
    }
    if (typeof raw !== 'object' || raw === null) return undefined;
    const adj = (raw as { adjudication?: unknown }).adjudication;
    if (typeof adj !== 'object' || adj === null) return undefined;
    const value = (adj as Record<string, unknown>)[field];
    if (typeof value !== 'string') return undefined;
    if (field === 'title' && value.trim().length === 0) return undefined;
    return value;
  }

  /**
   * 组装一条链回执的落库正文（persistChainReceipt 与 deliverReceipt 共用单一
   * 来源——忙时注入需要自包含全文，正文分裂两处必漂移）。
   */
  private buildChainReceiptBody(h: DispatchChainHandle): {
    status: ReceiptStatus;
    body: string;
    inner: string;
    /** B6：叫起清单行的正文段该用的那一句（裁决标题 / 第一个非空行） */
    listLine: string;
  } {
    // 状态取法（§8 枚举）：止损判停（用户停止 / 任务取消暂停 / 系统重启）/ 链取消 → cancelled，否则随链 outcome
    const status: ReceiptStatus =
      h.userStopped === true || h.status === 'cancelled'
        ? 'cancelled'
        : h.outcome === 'needs_input'
          ? 'needs_input'
          : h.outcome === 'failed'
            ? 'failed'
            : 'completed';
    // 标题行（2026-11-04 事故 A 面）沿用：用户停止是独立事实——不显示「失败」，
    // 更不携带心跳超时语义（超时文案只可能来自 sweepDead 注入的 body）。
    // kind 细分：runtime 停止「被用户停止」/ 任务级取消/暂停「被用户取消/
    // 被用户暂停」/ 系统重启「被系统中止」（AL-R21；插件停用导致的挂起同属此类，
    // R16——类别不新增）——状态词不接「已」字，
    // 标题拼装处统一加（曾产生「已已」叠字，2026-11-27 修正）；需裁决
    //「待你裁决」（同不接「已」字）
    const stopText =
      h.userStopKind === 'task-cancelled'
        ? '被用户取消'
        : h.userStopKind === 'task-paused'
          ? '被用户暂停'
          : h.userStopKind === 'runtime-restarted'
            ? '被系统中止'
            : '被用户停止';
    const statusText =
      status === 'cancelled'
        ? stopText
        : status === 'failed'
          ? '失败'
          : status === 'needs_input'
            ? '待你裁决'
            : '完成';
    // B3：taskId 经净化插值（防伪造消息结构注入 PM 上下文）
    const chainIdText = safeTaskIdText(h.taskId);
    const countText = honestReceiptCount(h.taskId, h.toolCallsUsed);
    const title =
      `【dispatch 回执自动送达】任务链 ${chainIdText}（第 ${h.round} 轮）` +
      (status === 'needs_input' ? `待你裁决${countText}。\n` : `已${statusText}${countText}。\n`);
    // 正文内层：需裁决沿用裁决通知模板（标题/问题/候选方案/下达方式）；其余
    // 沿用链回执原文（无 adjudication 结构的旧格式退化为原 body）。B6：清单行
    // 的「正文首行」段（listLine）在此一并给出——needs_input 直接用裁决标题
    //（内层首行是「【需裁决】任务链…」标题，再取它会把任务号与「裁决」各写
    // 两遍）；其余取内层第一个非空行并修剪
    let inner: string;
    let listLine: string;
    if (status === 'needs_input') {
      const parsed = parseAdjudicationBody(h.body);
      if (parsed !== undefined) {
        inner = buildAdjudicationNoticeBody(chainIdText, h.round, parsed);
        // B22：parseAdjudicationBody 的 title 门只查 length===0——纯空白 title
        // 配合法 options 时 parse 放行，title.trim() 后为空。空白 title 与空
        // title 同样没有清单句价值（B21 裁定）：回落 prompt 的第一个非空行，
        // 不让 itemLine 兜底回落成回执正文首个非空行（内层通知标题「【需裁决】
        // 任务链 …」——清单句里任务号与「裁决」各写两遍，AL-R37 要消除的形态）。
        // prompt 同为空白时回落仍空，交 itemLine 既有兜底（EMPTY_LIST_BODY_
        // PLACEHOLDER 前的正文首行——与空 title 既有行为对齐）
        listLine = parsed.title.trim().length > 0
          ? parsed.title
          : firstNonEmptyLine(parsed.prompt);
      } else {
        // 旧格式（无 adjudication 结构的纯文本）：fallback 标题「需裁决」与
        // 状态词「待你裁决」重复且无信息（修复环 1 Minor）——清单句取正文
        // 第一个非空行（prompt 本身）；inner 仍走同一模板（绿灯逐字不变）。
        // B19 N7：形状不合法但确为裁决 JSON（如空 title——parse 整体拒绝）
        // 时清单句取载荷里的 prompt 字段，不把原始 JSON 文本当正文。
        // B21：title 合法（parse 因 options 等其余字段整体拒绝）时清单句
        // 优先取 title——prompt 是裁决问题全文，标题才是清单句该有的一句话
        const fallbackPrompt = this.adjudicationFieldOf(h.body, 'prompt');
        const fallbackTitle = this.adjudicationFieldOf(h.body, 'title');
        inner = buildAdjudicationNoticeBody(chainIdText, h.round, { title: '需裁决', prompt: h.body ?? '' });
        listLine = firstNonEmptyLine(fallbackTitle ?? fallbackPrompt ?? h.body ?? '');
      }
    } else {
      inner = h.body ?? '';
      listLine = firstNonEmptyLine(inner);
    }
    // 尾部指引按状态细分（§6.3 / AL-R19）：完成 = 交回即结束——附
    // dispatch_followup 追问/返工入口（不再教验收，派发链摘出任务看板 P1
    // Task 4）；需裁决的模板自含下达方式；止损判停
    //（userStopped——AL-R21 起含系统触发的重启）= 固定「不得重派」尾注——
    // 这是该指示唯一落库载体（自退役的 toPmReceipt 转发通道迁入，2026-11-27
    // AL-R19，各止损入口都带上）；其余失败沿用既有文案
    const tail =
      status === 'completed'
        ? `该子 agent 已交回结果。如需追问或返工，使用 dispatch_followup(${chainIdText})；本通知已持久化到会话历史。`
        : status === 'needs_input'
          ? ''
          : h.userStopped === true
            ? '不要重新派发这条链，等用户指示后再处理。'
            : `如需就该结果继续追问，使用 dispatch_followup(${chainIdText})；本通知已持久化到会话历史。`;
    return {
      status,
      body: `${title}--- 回执正文 ---\n${inner}\n--- 回执结束 ---\n${tail}`,
      inner,
      listLine,
    };
  }

  /**
   * 落行一条链回执（D11/D13/D18 统一落库，spec 2026-11-26 §6.3）：任何落定形态
   * 都可调用——链落定即落行，不等主 agent 空闲。行形状与去重口径见
   * buildChainReceiptBody 与 hasReceiptRow；落库失败只 warn 不抛（行缺由日志
   * 留痕，同键回执的投递不受影响——投递的去重在 ReceiptDelivery 按
   * (taskId, round, status) 三元组，AL-R16）。B8：正文由调用方（deliverReceipt）
   * 预计算传入——每条回执只计算一次，落库行与投递项同源不变。
   * B2：返回「行是否真的落了库」——查重命中（行已进历史）与落行成功为 true、
   * 落库异常为 false；调用方据此给投递项打 rowPersisted 标记（未落行的条目在
   * 叫起触发语里自包含，§6.7「正文已由回执行进入历史」的前提只在落库成功时成立）。
   */
  private persistChainReceipt(
    h: DispatchChainHandle,
    receipt: { status: ReceiptStatus; body: string },
  ): boolean {
    const { status, body } = receipt;
    try {
      // 查重：去重键是 (taskId, round, status) 三元组（AL-R16 落库侧）——同链
      // 同轮状态各异各落一行、同键同状态重复落定命中幂等出口。坏 JSON 的
      // context_json 由 repo 侧 json_valid 守卫（坏行不参与匹配、查询不抛，
      // B7 更正 2026-11-28）——此处直接调用无须包护
      if (hasReceiptRow(h.sessionId, h.taskId, h.round, status)) {
        // 同链同轮同状态已有回执行（重复触发的幂等出口）。注意：命中**只跳过
        // 落行**，不代表该回执已投递——投递去重在队列侧按同键三元组承担
        logger.info('dispatch 回执查重命中（同链同轮同状态已落行）——跳过落行', {
          taskId: h.taskId,
          round: h.round,
          status,
        });
        return true; // 行已在历史里——触发语可照常指回
      }
      const row = insertMessage({
        sessionId: h.sessionId,
        sender: 'system', // spec §5.2：系统生成行——PM 重建时经 sender-role 映射仍为 user 轮
        eventType: 'm.room.message',
        body,
        taskId: h.taskId,
        // D18：不带 streamSessionId（带流 id 会被历史重建整族丢弃）；
        // §8：context_json 结构化标记
        contextJson: buildReceiptMeta({
          kind: 'receipt',
          taskId: h.taskId,
          round: h.round,
          status,
        }),
      });
      pushSessionMessage(row); // spec §6.4：实时可见——回执行随落库推送 renderer
      return true;
    } catch (err) {
      // 落库失败只 warn 不抛：行缺由日志留痕（错误路径专项用例锁定）；
      // B2：返回 false——调用方给投递项打「未落行」标记，叫起触发语自包含。
      // 修复环 1 Minor：failed 态尾注「本通知已持久化到会话历史」在这条路上
      // 不属实——改准（receipt 在 settle 消费之前，改的是构造产物本身）
      logger.warn('dispatch 回执行落库失败（行缺由日志留痕）', {
        taskId: h.taskId,
        error: err instanceof Error ? err.message : String(err),
      });
      // B19 N6：整句子串 replace 从头找首个命中——子 agent 正文引用了同一句
      // 时改的是内层正文、模板尾注漏改。尾注恒是构造产物最后一段，按「后缀
      // 原样裁掉再接新句」只替换模板尾部那一处（句不在尾部时本写法是空操作
      // ——旧整句 replace 在「正文含该句而尾注不含」时会误改正文，正是它被
      // 换掉的原因）
      const staleTail = '本通知已持久化到会话历史。';
      if (receipt.body.endsWith(staleTail)) {
        receipt.body =
          receipt.body.slice(0, receipt.body.length - staleTail.length) +
          '本通知未能持久化到会话历史（落库失败），完整正文随本条触发语送达。';
      }
      return false;
    }
  }

  /**
   * 回执统一投递（Step 5 四类落定点的收口，spec §6.3/§6.4）：落回执行 →
   * classifyReceipt → 投递队列（忙则注入 / 闲则攒齐再叫 / 例外立即叫起）。
   * 调用点：applyRegistryReply 三种落定状态、sweepOnce 心跳判死、routeDispatch
   * 「子 agent 未能启动」失败回执、cancelChain / settleChainsOnAgentStop /
   * settleChainForTaskUserAction 三条用户止损路径（Task 6 已接线）、启动失败收口
   * failDispatchRoundOnStartError（补位 runner 不可用 / 两条启动路径的 executeTask
   * 抛错，DPC-R15）。
   * ReceiptItem 的正文与落库行同源（buildChainReceiptBody 单一来源）；
   * kind 分类按回执状态与追问轮判定（D10：追问轮恒例外）。
   */
  private deliverReceipt(h: DispatchChainHandle): void {
    // B8：每条回执只计算一次——落库与投递共用本次结果（正文同源：落库行与
    // ReceiptItem 的 full/body 都出自同一份输出）。B2：落库结果随条目下发
    //（未落行的条目在叫起触发语里自包含——§6.7 的「正文已由回执行进入历史」
    // 只在行真的落下时成立）
    const receipt = this.buildChainReceiptBody(h);
    const rowPersisted = this.persistChainReceipt(h, receipt);
    const kind = classifyReceipt(receipt.status, { isFollowupRound: h.isFollowupRound });
    this.receiptDelivery.settle({
      key: receiptIdentity(h.taskId, h.round, receipt.status),
      sessionId: h.sessionId,
      pmAssignmentId: h.pmAssignmentId,
      taskId: h.taskId,
      round: h.round,
      status: receipt.status,
      // I-6：队列条目带**内层正文**（结果本身，needs_input 即裁决模板）——
      // 叫起清单行的「正文首行」是结果首行（§6.7 不重复落库包装标题）；
      // fullBody 带落库行全文——忙时注入用它（§6.8 自包含：busy 场景模型读
      // 不到回执行，注入行缺 taskId 与追问/返工入口即无法继续）
      body: receipt.inner,
      fullBody: receipt.body,
      // B6：清单行的正文段由生成侧给定（裁决标题 / 第一个非空行）——投递
      // 队列不再自行取首行
      listLine: receipt.listLine,
      // B2：行未落库的条目在叫起触发语里自包含（忙时注入恒带全文，不受影响）
      rowPersisted,
      kind,
      toolCallsUsed: h.toolCallsUsed ?? 0,
    });
  }
  /**
   * PM 空闲入口（AgentRunner onIdle → notifyRunnerIdle → 本方法，设计 §6.4 D19
   * / §6.6 闭合 / D16 / D22）。**按会话生效**（AL-R22，修复环 1）：sessionId =
   * 结束回合的 executionSessionId（必填）——forcedExit / finishReason 来自刚
   * 结束的那个回合，只对该会话有意义，不波及主 agent 名下其它会话（否则会话
   * A 预算耗尽会把 B 的队列一并挂起、B 的正常收尾又会对挂起中的 A 误闭合）。
   *
   * 序列（AL-R22 修订序）：
   *   0. leader 门（N-1，修复环 2）：结束回合的 agent 必须是该会话的 leader
   *      （session_members.is_leader）——非 leader 的空闲边沿（如子 agent 流收尾
   *      以「队长会话, 子 agent id」到达的边沿）直接忽略，不进入后续步骤
   *      （否则队长的挂起 / 重投 / 提醒 / 闭合会被成员边沿驱动）
   *   1. `forcedExit && finishReason === 'budget_exhausted'` → `suspend(sessionId)`
   *      并直接返回（D16 挂起优先——不重投、不闭合、不提醒；挂起期间暂停投递，
   *      待发回执保留，续期回合从历史读到。Minor-10：重投排在预算判定之后，
   *      预算耗尽的边沿不再为未确认注入先叫起一个绕过续期卡的回合）
   *   2. `receiptDelivery.onLeaderIdle(sessionId)`——仍有未确认注入的回执按
   *      「未投递」回到空闲路径重投（一次叫起全部）；若因此叫起了回合，返回
   *   2.5 人工答复排队项叫起（fix/agent-wake-reliability Task 3，R-P6 / R-P9）：
   *      按 assignmentId 遍历本 leader 名下全部有排队项的会话逐会话叫起；返回值
   *      只看结束会话是否被叫起——只叫起了兄弟会话时继续走闭合判定（结束会话
   *      的周期闭合 / 收尾提醒不能被吞）；结束会话被叫起 → 返回
   *   3. 只要 `forcedExit` 为真 → 返回（出错 / 被中断：不闭合，投护照常——
   *      空闲叫起会继续把主 agent 叫起来）
   *   4. 正常收尾才走闭合判定 `closeOrRemindOnIdle(sessionId)`：
   *      a. 在途 > 0 → 返回
   *      b. 无未决链 → `endCycle('natural')`
   *      c. 未提醒过 → 记标记（键 `会话#周期号`，闭合时清除）+ 叫起提醒（D22）
   *      d. 已提醒过 → 落交接行（§7.5）再 `endCycle('natural')`
    * 托盘发射点（spec 2026-12-29-system-tray §5.2.2 的表，逐行）：步骤 1 →
    * `budget_exhausted`；步骤 2 / 2.5 叫起了回合 → 不发；步骤 3 → `forced`；
    * 步骤 4 按 closeOrRemindOnIdle 返回值——`no-cycle` / `closed` 发 `done`，
    * `waiting` / `reminded` 不发。用户自己按的停止（stoppedSessions）步骤 1 / 3
    * 都不通知。
   * forcedExit / finishReason 自此承载闭合判定；补投机器（markPmIdle /
   * persistUndeliveredReceipts）已随投递队列退役。roundStartedAt 形参保留
   * 签名形状（5 参调用方兼容）、已无消费方（B8：重投日志收敛到
   * ReceiptDelivery 单一来源后，此处的重复日志删除）——`_` 前缀即此意。
   */
  onPmIdle(
    sessionId: string,
    assignmentId: string,
    forcedExit = false,
    _roundStartedAt = 0,
    finishReason?: FinishReason,
  ): void {
    // 0. leader 门（N-1，修复环 2）：结束回合的 agent 必须是该会话的 leader。
    //    dispatch 流在子 agent 的 runner 上执行、executionSessionId 是队长的
    //    会话——子 agent 流收尾的边沿以 (队长会话, 子 agent id) 到达；无门时
    //    队长的挂起 / 重投 / 收尾提醒 / 闭合会被成员边沿驱动（提醒派给成员、
    //    成员预算耗尽挂起队长的队列）。与 maintainCycleAnchor 的锚点门、以及
    //    被删的 listOpenCycleSessionsForLeader 同口径（session_members.is_leader）。
    if (!isSessionLeader(sessionId, assignmentId)) {
      logger.debug('非 leader 的空闲边沿，忽略（空闲边沿按会话 leader 生效）', {
        sessionId,
        assignmentId,
        forcedExit,
        finishReason: finishReason ?? 'stop',
      });
      return;
    }
    // 1. 预算耗尽优先挂起（AL-R22 修订序 / D16）：挂起中 onLeaderIdle 恒
    //    false——先把挂起落位再谈投递，预算耗尽的边沿零投递动作
    if (forcedExit && finishReason === 'budget_exhausted') {
      this.receiptDelivery.suspend(sessionId);
      logger.info('预算耗尽挂起：该会话不重投、不闭合、不提醒（D16）', {
        sessionId,
        assignmentId,
      });
      // 托盘：预算耗尽挂起（spec §5.2.2 步骤 1）——agent 停下了要人看；
      // 用户自己按的停止（stoppedSessions，stopAll 打标）不通知
      if (!stoppedSessions.has(sessionId)) notifySessionQuiet(sessionId, 'budget_exhausted');
      return;
    }
    // 2. 空闲边沿重投未确认回执（D19）；叫起了回合 → 到此为止
    //（B8：重投动作的 info 单一来源在 ReceiptDelivery「空闲边沿重投未确认
    // 回执」——此前的「…（叫起新回合）」与之重复，每个投递动作只留一条）
    if (this.receiptDelivery.onLeaderIdle(sessionId)) return;
    // 2.5 人工答复排队项叫起（fix/agent-wake-reliability Task 3，R-P6/R-P9）：
    //     按 assignmentId 遍历本 leader 名下全部有排队项的会话；返回值只看
    //     **结束会话**是否被叫起——只叫起了兄弟会话时继续走闭合判定（结束
    //     会话的周期闭合 / 收尾提醒不能被吞）；结束会话被叫起 → 到此为止
    if (this.flushPendingHumanAnswers(sessionId, assignmentId)) return;
    // 3. 强制收尾（非预算）：一律不做闭合判定（D16——闭合判定只在正常收尾做；
    //    出错 / 被中断不闭合、投护照常）。托盘：其它强制收尾（spec §5.2.2 步骤 3）
    //    要人看；用户自己按的停止不通知
    if (forcedExit) {
      if (!stoppedSessions.has(sessionId)) notifySessionQuiet(sessionId, 'forced');
      return;
    }
    // 4. 正常收尾的闭合判定（§6.6）；托盘按结果发射（spec §5.2.2 步骤 4）——
    //    no-cycle（单 agent 会话 / 不派发的回合 / 已被硬超时闭合）与 closed
    //    （本次 natural 闭合）都是「一轮做完、安静下来」；waiting / reminded
    //    还有后续（链落定 / 提醒回合的边沿再判），不发
    const closeOutcome = this.closeOrRemindOnIdle(sessionId, assignmentId);
    if (closeOutcome === 'no-cycle' || closeOutcome === 'closed') {
      notifySessionQuiet(sessionId, 'done');
    }
  }

  /**
   * 正常收尾的闭合判定（设计 §6.6 / D22，onPmIdle 第 3 步展开）。失败只
   * warn 不抛——空闲边沿是收尾增强，判定异常不得拖垮收尾链路。
   * 返回结果字符串（spec §5.2.2 的表，托盘发射点据此分流）：
   *   - 'no-cycle'：没有开放周期（单 agent 会话 / 不派发的回合 / 已被硬超时闭合）
   *   - 'waiting'：仍有在途链；或判定整体抛错（同表「等链落定后的那次边沿」口径
   *     ——异常时按保守不发处理，既有 warn 日志保留）
   *   - 'closed'：本次 natural 闭合（含落交接行后的闭合）
   *   - 'reminded'：首次收尾提醒（叫起了回合，那一回合的边沿再判）
   */
  private closeOrRemindOnIdle(sessionId: string, assignmentId: string): 'no-cycle' | 'waiting' | 'closed' | 'reminded' {
    try {
      const probe = hasOpenCycle(sessionId);
      if (!probe.open || probe.cycleNo === undefined) return 'no-cycle';
      const cycleNo = probe.cycleNo;
      // a. 仍有在途链 → 等 in-flight 归零的那次叫起（§6.6：不提醒）
      if (countInFlightCycleChains(sessionId) > 0) return 'waiting';
      // b. 无未决链 → 自然闭合
      const undecided = listUndecidedCycleChains(sessionId, cycleNo);
      if (undecided.length === 0) {
        this.endCycle(sessionId, 'natural');
        return 'closed';
      }
      const reminderKey = `${sessionId}#${cycleNo}`;
      if (!cycleReminderMarks.has(reminderKey)) {
        // c. 提醒一次（D22）——清单含 waiting_leader / waiting_user 两类
        //    （in_flight 态已被 a 步挡住，此处 flatMap 仅满足类型收窄的
        //    防御性表达）
        cycleReminderMarks.add(reminderKey);
        const pending: AwaitingItem[] = undecided.flatMap((c) =>
          c.state === 'in_flight' ? [] : [{ taskId: c.taskId, state: c.state }],
        );
        logger.info('空闲边沿收尾提醒（本周期首次）', {
          sessionId,
          cycleNo,
          assignmentId,
          pending: pending.length,
        });
        void this.wakeLeader(sessionId, assignmentId, buildReminderBody(pending), {
          reason: `收尾提醒（周期 #${cycleNo}）`,
        });
        return 'reminded';
      }
      // d. 已提醒过 → 落交接行（§7.5）再闭合（等裁决 / 等用户答复的链随闭合
      //    被中止——endCycle 既有收口）
      this.writeHandoffRows(sessionId, cycleNo, undecided);
      this.endCycle(sessionId, 'natural');
      return 'closed';
    } catch (err) {
      logger.warn('空闲边沿闭合判定失败（不阻断收尾链路）', {
        sessionId,
        assignmentId,
        error: err instanceof Error ? err.message : String(err),
      });
      // 判定抛错按「没判出来」处理：不通知（托盘等下一次真实边沿）
      return 'waiting';
    }
  }

  /**
   * 收尾交接行（设计 §7.5 逐字文案）：每条仍等主 agent 处理的链在对话流里
   * 落一行系统行，把这些事项交到用户面前。行形状 = 里程碑系统行（sender=
   * 'system'、带 taskId、不带流 id 与回执标记——它们不是回执行；历史重建
   * 把不带流 id 的系统行映射为用户轮，与回执行/人工答复行同形态进入主 agent
   * 后续回合上下文，恰好呈现一次）。落库失败只 warn 不抛（fail-soft，与
   * 回执行降级纪律一致）。
   * AL-R23（修复环 1）：context_json 携带 `{"kind":"handoff","taskId","state"}`
   * 结构化标记（buildHandoffMeta 键序固定）——交接行在收尾调用链里同步落库，
   * 常与前一流族末事件同一毫秒，读侧窗内 steer 行去重按此标记豁免（否则同毫
   * 边界下交接行会被误当 steer 行跳过，从主 agent 后续上下文消失）。
   */
  private writeHandoffRows(
    sessionId: string,
    cycleNo: number,
    undecided: UndecidedChain[],
  ): void {
    for (const c of undecided) {
      // in_flight 态不可达兜底（D4 统一）：a 步已挡住（count 在途 = 0 才到
      // 这里——在途计数排除 needs_input，故 needs_input 链以 waiting_leader
      // 到场），handoffState 的映射只满足类型完备。文案与结构化标记统一按
      // handoffState 取材：in_flight 真到达时兜底映射为 waiting_leader——行文
      //（等一个裁决）与标记同源；若行文改判 c.state，就会同标记 waiting_leader
      // 分叉、落「等用户答复」行——统一后两者不会分叉。
      // 「【待验收】」行已随交回即完成退役（2026-11-29 设计 §5.2）——未决判定
      // 收窄后 c.state 只有 waiting_leader / waiting_user 两种到场形态
      const handoffState: 'waiting_leader' | 'waiting_user' =
        c.state === 'in_flight' ? 'waiting_leader' : c.state;
      const line =
        handoffState === 'waiting_leader'
          ? '【需裁决】子 agent 在等一个裁决，主 agent 结束时未处理，该链已随周期结束中止。你可以告诉主 agent 如何决定，或重新派发。'
          : '【需裁决】子 agent 在等用户答复，主 agent 结束时没有登记问题包，该链已随周期结束中止。你可以告诉主 agent 如何处理，或重新派发。';
      try {
        const row = insertMessage({
          sessionId,
          sender: 'system',
          eventType: 'm.room.message',
          body: line,
          taskId: c.taskId,
          // AL-R23：结构化标记（读侧窗内去重豁免的依据；无标记的旧交接行按
          // 既有口径处理，本标记只对今后的行生效）
          contextJson: buildHandoffMeta({ kind: 'handoff', taskId: c.taskId, state: handoffState }),
        });
        pushSessionMessage(row); // 实时可见（回执行落库同款推送契约）
      } catch (err) {
        logger.warn('收尾交接行落库失败（行缺由日志留痕）', {
          sessionId,
          cycleNo,
          taskId: c.taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * 停止 agent runtime 联动（2026-11-04 事故 A 面，notifyAgentStopped 消费）：
   * 该子 agent 名下全部在途链立即以真实原因落终态——不再留给
   * sweepDead 在 233 秒后把停止误判成心跳超时死亡（事故中 PM 据假回执
   * 得出「基础设施问题」结论，而子 agent 实际已产出 30+ 文件）。
   * AL-R21（2026-11-27）：触发源透传——用户动作沿用 W4 正文一字不改（既有
   * 逐字断言保持绿）；系统触发的重启（插件重载 / 配置变更 / 换芯等）如实写
   * 「已被系统重启（原因）」，不再错误归因为「用户已主动停止」。
   * R16（2026-12-05 插件总闸设计 §3.3(f)）：挂起（系统触发 + trigger.suspended——所属
   * 插件停用）的正文换挂起变体「已被系统停止（所属插件已停用）」（续作等插件启用后）；
   * 停止类别仍是 runtime-restarted（界面标题「被系统中止」对挂起同样成立，不新增类别），
   * 排队行的账本失败原因不变；既有分支逐字不变。
   * 作用域过滤（2026-12-01 团队作用域设计 §4.5 / D9）：teamFilter 三态——
   * undefined = 不过滤（成员级停止，全部在途链落定）；null = 只落定链所在会话
   * team_id IS NULL（基础作用域）的链；'t1' = 只落定该团队会话的链。链 → 会话 →
   * sessions.team_id 经链句柄 sessionId 解析（dispatch-registry 保持零 DB 依赖，
   * 解析在本层做）。解散 / 换芯一支队伍不得波及基础作用域与其他队伍在途的链。
   * - 回执计数读真：审计 tool_calls + 账本 journal_entries（W2 助手，故障降级 0）
   * - 账本投影不重复落：stopAgentRuntime 的 pauseRunningTasksForAgent 已把任务行
   *   转 paused（K7-1 保留恢复价值），此处不覆盖
   * - 例外（并发上限 spec 2026-11-28 §5.7 收口表）：排队中的链（queued 标记在）
   *   的账本行是 assigned、不建 run，pauseRunningTasksForAgent 不管——本方法对其
   *   补 ledgerFailDispatch（failed + 可续派原因，顺带清 dispatchQueue 标记），
   *   回执正文写「尚未开始执行」（不带「已产出文件变更 N 处」——从未执行过）
   * - 后半段与 sweepOnce 同构：落回执行 + 经投递队列例外立即投递（Task 6；
   *   旧 notifyTaskReply 直推退役——又转发又注入会让同一条回执双份呈现，
   *   在册 wait_chains 等待由回执注入解除，Task 4）
   */
  settleChainsOnAgentStop(instanceId: string, trigger: AgentStopTrigger, teamFilter?: string | null): void {
    for (const taskId of dispatchRegistry.inFlightTaskIdsBySubAgent(instanceId)) {
      // 每链单次 get（T6）：作用域过滤与 wasQueued 判定共用同一次查册——此前
      // 过滤分支与排队判定各 get 一次，同链两次。
      const chainHandle = dispatchRegistry.get(taskId);
      // D9 作用域过滤：链所在会话的团队归属与 teamFilter 比对（undefined = 不过滤）。
      // 链句柄不在册（防御，理论上 inFlight 清单与 get 同源）→ 按「不过滤」之外的最紧
      // 口径处理：视作基础作用域链（teamId null）参与比对，避免误落定别队链
      if (teamFilter !== undefined) {
        const chainTeamId = chainHandle ? teamIdForSession(chainHandle.sessionId) : null;
        if (chainTeamId !== teamFilter) continue;
      }
      try {
        // 排队中的链（并发上限 spec §5.7 收口表）：尚在闸门队列里、从未开始执行
        // ——正文不带「已产出文件变更 N 处」（从未执行过），改写为「尚未开始执行」
        const wasQueued = chainHandle?.queued === true;
        // W2 回执计数读真——两条审计聚合查询只在跑的链才消费（排队链从未执行，
        // 正文不带产出统计；此前先查后丢是白打的两次聚合查询——Task 6 修复轮）
        const toolCalls = wasQueued ? 0 : countToolCallsForTask(taskId);
        const changes = wasQueued ? 0 : countJournalChangesForTask(taskId);
        // B3：taskId 经净化插值（防伪造消息结构注入 PM 上下文）
        const idText = safeTaskIdText(taskId);
        // AL-R21：触发源区分正文——user 沿用 W4 原文（一字不改）；system 写明重启原因；
        // R16（2026-12-05 插件总闸设计 §3.3(f)）挂起变体（系统触发 + suspended）：运行时
        // 是被停掉而不是重启——写「已被系统停止（所属插件已停用）」，续作入口等插件启用后。
        // 计数与任务 id 的插值位置同既有模板
        const suspended = trigger.by === 'system' && trigger.suspended === true;
        const body = suspended
          ? wasQueued
            ? `子 agent 运行时已被系统停止（所属插件已停用），任务尚未开始执行。插件启用后可用 dispatch_followup(${idText}) 续作。`
            : `子 agent 运行时已被系统停止（所属插件已停用）· 已产出文件变更 ${changes} 处 · ` +
              `工具调用 ${toolCalls} 次（截至停止）。产出已落盘，插件启用后可用 dispatch_followup(${idText}) 续作。`
          : wasQueued
            ? trigger.by === 'system'
              ? `子 agent 运行时已被系统重启（${trigger.cause}），任务尚未开始执行。可用 dispatch_followup(${idText}) 续作。`
              : `用户已主动停止子 agent 运行，任务尚未开始执行。可用 dispatch_followup(${idText}) 续作。`
            : trigger.by === 'system'
              ? `子 agent 运行时已被系统重启（${trigger.cause}）· 已产出文件变更 ${changes} 处 · ` +
                `工具调用 ${toolCalls} 次（截至重启）。产出已落盘，可用 dispatch_followup(${idText}) 续作。`
              : `用户已主动停止子 agent 运行 · 已产出文件变更 ${changes} 处 · ` +
                `工具调用 ${toolCalls} 次（截至停止）。产出已落盘，可用 dispatch_followup(${idText}) 续作。`;
        const handle = dispatchRegistry.settleUserStop(
          taskId,
          body,
          trigger.by === 'system' ? 'runtime-restarted' : 'runtime-stopped',
        );
        if (!handle) continue; // 并发已终态（幂等忽略）
        // 排队行的账本终态（spec §5.7 收口表「规则」）：settleUserStop 只翻链，账本行
        // 还停在 assigned——排队行不建 run，pauseRunningTasksForAgent 只暂停 in_progress
        // 的行，没人管它，漏掉则行永远停在「排队中」。用 ledgerFailDispatch 而非直写
        // markTaskFailed：排队行带着 dispatchQueue 标记，前者顺带清掉（评审裁定 (a)）
        if (wasQueued) {
          ledgerFailDispatch(taskId, AGENT_RUNTIME_STOPPED_FAILURE_REASON[trigger.by]);
        }
        logger.info('dispatch 链因 agent runtime 停止落终态', {
          taskId,
          instanceId,
          by: trigger.by,
          cause: trigger.cause,
        });
        this.maybePushLaneStatus(taskId); // lane-status：终态即时推送
        // 终态统一后半段（Task 6 / §6.5 的投递化）：落回执行 + 经投递队列例外
        // 立即投递；「不要重新派发」由落库尾注统一承载（AL-R19）。W4 正文
        //（真实产出统计）一字不改（AL-R19 第 3 条）
        this.deliverReceipt(handle);
      } catch (err) {
        // B3：逐链隔离——单链落定/投递抛错（如投递端口异常）只 warn 带上下文，
        // 循环继续。用户点「停止」是批量收口：一条链炸掉会让其余链留在在途，
        // 之后被 sweepDead 判死误报超时（与 W4 停止误判同族）；warn 不静默吞
        logger.warn('止损落定逐链处理失败（继续处理其余在途链）', {
          taskId,
          instanceId,
          trigger: trigger.by,
          cause: trigger.cause, // 修复环 Minor 6：与成功日志（:2439 一带）同带 cause
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * 任务级用户取消/暂停联动（W4 残留缺口，notifyTaskUserAction 消费）：
   * 用户从任务 UI 单独取消/暂停任务（不停止 agent runtime）时，流被
   * abortTaskExecution 中断而链曾保持 in_flight——233 秒后被 sweepDead 误判成
   * 「子 agent 心跳超时」（与 W4 停止误判同构）。此处让该任务名下在途链立即以
   * 真实原因落终态：
   * - 回执计数读真：审计 tool_calls + 账本 journal_entries（W2 助手，故障降级 0）
   * - 任务行投影不重复落：调用方（cancelTask / task:transition paused 分支）的
   *   transition 已把行转 cancelled/paused（权威），此处不覆盖
   * - 后半段与 settleChainsOnAgentStop 同构：落回执行 + 经投递队列例外立即
   *   投递（Task 6；旧 notifyTaskReply 直推退役，理由同上）；幂等：非在途
   *   （已由 agent 停止/清扫落终态）→ no-op 不双落
   */
  settleChainForTaskUserAction(taskId: string, action: TaskUserAction): void {
    const chain = dispatchRegistry.get(taskId);
    if (!chain || chain.status !== 'in_flight') return;
    const toolCalls = countToolCallsForTask(taskId);
    const changes = countJournalChangesForTask(taskId);
    // B3：taskId 经净化插值（防伪造消息结构注入 PM 上下文）
    const idText = safeTaskIdText(taskId);
    const body =
      action === 'cancelled'
        ? `任务已被用户取消 · 截至取消已产出文件变更 ${changes} 处 · ` +
          `工具调用 ${toolCalls} 次。产出已落盘，可用 dispatch_followup(${idText}) 续作。`
        : `任务已被用户暂停 · 截至暂停已产出文件变更 ${changes} 处 · ` +
          `工具调用 ${toolCalls} 次。产出已落盘，可在恢复任务后用 dispatch_followup(${idText}) 续作。`;
    const handle = dispatchRegistry.settleUserStop(
      taskId,
      body,
      action === 'cancelled' ? 'task-cancelled' : 'task-paused',
    );
    if (!handle) return; // 并发已终态（幂等忽略）
    logger.info('dispatch 链因任务级用户动作落终态', { taskId, action });
    this.maybePushLaneStatus(taskId); // lane-status：终态即时推送
    // 终态统一后半段（Task 6）：落回执行 + 经投递队列例外立即投递；「不要
    // 重新派发」由落库尾注统一承载（AL-R19）。W4 正文一字不改（AL-R19 第 3 条）
    this.deliverReceipt(handle);
  }

  /**
   * 心跳死亡清扫（周期 = HEARTBEAT_INTERVAL_MS）：判死链已由 sweepDead 在
   * 注册表内 settle failed，此处走终态统一后半段——落回执行 + 经投递队列
   * 例外立即投递（Step 5；设计 §6.5「失败（含心跳超时判死）」属例外）。
   * B12（13-D1b）：循环体逐链隔离——一条判死链的收口抛错（如投递队列端口
   * 的环境性失败）只 warn 带上下文并继续下一条；否则其余判死链全部没有账本
   * 投影、回执行与投递（主 agent 永远不知道它们死了——sweepDead 在循环前
   * 已把它们置终态，没有第二次机会）。
   */
  private sweepOnce(): void {
    // 名额自愈 + 排队标记反向核对（spec §5.3 / §5.7）。整段 fail-soft：
    // 清扫是周期性收口，自愈抛错不能拖垮后面的心跳判死。
    try {
      // ① 闸门里「在跑 / 排队」的条目，链已不在途 → 归还 / 丢弃（漏归还的最长存活 60 秒）
      dispatchGate.reconcile(dispatchRegistry);
      // ② 反向：链带排队标记、却既不在任何供应商的队列里也不在闸门的在跑集合里
      //    → 清掉排队标记。否则 sweepDead 对它无条件豁免，这条链永远不会被判死，
      //    周期也因此永不闭合。清掉之后，正常的心跳判死在 3 分钟后接管。
      for (const chain of dispatchRegistry.listInFlight()) {
        if (chain.queued !== true) continue;
        if (dispatchGate.isQueued(chain.taskId) || dispatchGate.isRunning(chain.taskId)) continue;
        dispatchRegistry.clearQueued(chain.taskId);
        logger.warn('排队中的链不在任何供应商队列里，已清除排队标记（心跳判死恢复）', {
          taskId: chain.taskId,
          sessionId: chain.sessionId,
        });
      }
    } catch (err) {
      logger.warn('名额自愈 / 排队标记反向核对失败（不影响心跳判死）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    for (const d of dispatchRegistry.sweepDead()) {
      try {
        logger.warn('dispatch 链心跳超时判死', { taskId: d.taskId, reason: d.reason });
        ledgerFailDispatch(d.taskId, d.reason); // D4：账本投影（failed+原因）
        this.maybePushLaneStatus(d.taskId); // lane-status：终态即时推送
        const handle = dispatchRegistry.get(d.taskId);
        if (!handle) continue;
        // 终态统一后半段（Step 5）：落回执行 + 经投递队列例外立即投递（失败 =
        // exception——队长在忙被注入、空闲被叫起，替代旧 notifyTaskReply 直推）
        this.deliverReceipt(handle);
      } catch (err) {
        // B12：逐链隔离——单链收口抛错只 warn 带上下文（触发原因 = 判死理由），
        // 循环继续；不静默吞（心跳判死是批量收口，一条炸掉不能拖住其余链）
        logger.warn('心跳判死链收口逐链处理失败（继续处理其余判死链）', {
          taskId: d.taskId,
          pmAssignmentId: d.pmAssignmentId,
          reason: d.reason,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** 启动钩子：日志 + v2.9 心跳死亡清扫计时器（unref——不阻塞进程退出）。
   * C1 Task 5：boot 孤儿周期锚点收口（崩溃遗留 open 锚点且硬超时已过 → closed，
   * 防 hasOpenCycle 永真退化——Review Focus ③ 最后一层） */
  start(): void {
    logger.info('RouterService 已启动');
    sweepOrphanCycleAnchors();
    // 名额归还（并发上限 spec 2026-11-28 §5.5）：链离开 in_flight 的 5 个出口
    // （settle / settleUserStop / cancel / cancelBySession / sweepDead）逐链回调
    // 出口监听——闸门据此归还名额并补位。在出口监听统一归还而不是在每个调用点
    // 手工 release——调用点 9 处以上，漏一处就是 A4。
    dispatchRegistry.setExitListener((taskId) => dispatchGate.release(taskId));
    // 队列位次变化推送（spec §5.4 第 4 步扩展）：取消排队链、别的链补位都会让
    // 位次变化——统一从队列变化监听推（闸门在入队 / 出队 / 移除后回调）。
    // Task 6 修复轮（控制方裁定）：只推已打 queued 标记的链——闸门入队后同步
    // 回调本监听，此刻账本行还没落、queued 还没打，无守卫的推送会让
    // deriveLanePhase 兜底闪一帧 active、下一拍才是 queued。
    dispatchGate.setQueueChangedListener((providerId) => {
      for (const id of dispatchGate.queuedTaskIds(providerId)) {
        if (dispatchRegistry.get(id)?.queued === true) this.maybePushLaneStatus(id);
      }
    });
    this.sweepTimer = setInterval(() => this.sweepOnce(), HEARTBEAT_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  /** 停止清扫计时器（destroyRouterService / 测试清理调用；幂等）。
   * C1 Task 3：一并回收全部周期注入合批窗口（模块级定时器——Review Focus ④）。
   * C1 Task 5：一并回收全部周期硬超时看门狗（模块级定时器，同批防泄漏） */
  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    // 并发闸门两个监听注销（spec §5.5——与出口监听/队列监听的注册成对，
    // 实例销毁防泄漏、防旧实例闭包被 settle 路径误触）
    dispatchRegistry.setExitListener(null);
    dispatchGate.setQueueChangedListener(null);
    this.unsubLaneRegistered(); // 车道登记监听退订（实例销毁防泄漏）
    for (const sessionId of [...cycleInjectTimers.keys()]) {
      clearPendingCycleInject(sessionId);
    }
    disarmAllCycleHardTimers();
    // B5（修复环 Minor 8 改准）：服务级停止在生产里的触发点只有 before-quit
    // （app 退出）——这里做的是**退出时归零模块态**（停止标记 / 提醒标记都是
    // 进程内存态，随退出一起消失；不归零则同进程内重建 RouterService 的场景
    // 会继承旧态）。注意与 stopAll（会话急停）的区分：stopAll 对
    // stoppedSessions 的动作是**打标**（INV-9：叫起恢复后复核放弃），运行期
    // 清除点是用户发消息 / 新周期开启；在 stopAll 里 clear 是行为回归，不做
    stoppedSessions.clear();
    cycleReminderMarks.clear();
    // 人工答复排队项同为进程内存态（fix/agent-wake-reliability Task 3）：
    // 退出归零——同进程内重建 RouterService 的场景不继承旧队列
    pendingHumanAnswers.clear();
  }
}
