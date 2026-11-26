// electron/src/main/agent/dispatch.ts
//
// Dispatch / Task Reply 消息类型 — 主子 agent 的任务调度指令与回执。
// v2（P1 Task 5）：经 child IPC 内部事件桥传输（事件类型名沿用 Matrix 命名）。
// v2（Task 10）：dispatch_from / dispatch_to / reply_to 的值从 Matrix userId 改为
// assignmentId——内容字段名保持不变（对路由层是透明字符串）。
// 纯函数模块，不持有任何外部副作用，便于单测。

import { randomUUID } from 'node:crypto';
import type { LLMMessage, LLMToolCall } from './llm-provider';
import type { AdjudicationSignalPayload } from './tools/types';

/** dispatch 消息内容（v2 Task 10 起经内部事件桥传输）。dispatch_from/dispatch_to 的值是 assignmentId */
export interface DispatchContent {
  body: string;
  task_id: string;
  dispatch_from: string;
  dispatch_to: string;
  deadline_ms?: number;
  /**
   * v1.4 遗留：子任务工具调用预算。**2026-11-22 起废弃**——子任务预算一律跟随
   * 用户预设（会话设置 → 全局设置解析链），队长不得自设；生产路径不再写入本字段，
   * 类型保留仅为序列化兼容 / 历史链数据可解析（parseDispatchEvent 仍接受残值）。
   */
  tool_budget?: number;
  /**
   * PM 自身流 id——子 agent 消息行 parent_stream_session_id 的来源
   * （renderer 据此把子 agent 消息过滤出顶层列表 + 表达嵌套归属）。
   */
  tool_stream_session_id?: string;
  /**
   * 子 agent 自身流 id——PM 在 dispatch tool_call chunk 预生成并携带
   * （isDispatch.subStreamSessionId）。routeDispatch 用它作 task.streamSessionId，
   * 保证子 agent 消息行的 stream_session_id 与 renderer chip 的查找键一致
   * （P0-7：此前 routeDispatch 自造新 UUID，嵌套展开区永远找不到子流）。
   */
  sub_stream_session_id?: string;
  /**
   * v2.8.0 Orchestration（Task 6）：followup 续聊前缀——executeFollowup 把
   * rebuildSubConversation 重建的子会话历史放此处随 dispatch 事件传输，
   * routeDispatch 映射为 TaskConfig.historyPrefix（子 agent runChatLoop 拼接在
   * system 之后、新 user 轮之前）。仅 followup 派发设置；普通 dispatch 缺席。
   */
  history_prefix?: LLMMessage[];
  /**
   * v2.9 事件驱动 dispatch（spec 2026-09-24）：本轮是否 followup 追问轮。
   * executeFollowup 置 true；routeDispatch 据此把主进程 DispatchRegistry 链
   * 标记为「恒投递」——终态回执经消息行注入自动唤醒 PM（followup 已异步化，
   * PM 不再同步等待）。普通 dispatch 缺省 false。
   */
  followup_round?: boolean;
  /**
   * 泳道/看板短标题（P3 spec §6.2，≤20 字）：PM dispatch 工具 title? 实参
   * 透传；routeDispatch → ledgerInsertDispatch 落 task.title（缺省账本层截断
   * body）。简报全文仍在 body——title 只是展示锚，不承载任务语义。
   */
  title?: string;
}

/** task_reply 携带的按任务累计 usage（R3 真实 token 遥测，snake_case 线协议形态） */
export interface TaskReplyUsage {
  prompt_tokens: number;
  completion_tokens: number;
}

/**
 * P1 Task 8（设计 2026-11-24 §6.7）：周期回放回执——新回合 task-config 携带的
 * 已有链回执快照（主进程 buildCycleTurnContext 构造，队长 runtime 启动时经
 * cacheReplayReceipts 灌入子进程缓存）。status 为四个回执终态（与
 * TaskReplyContent['status'] 的终态子集一致；控制标记 injected / cycle_ended
 * 不进重放——它们不是回执）。
 */
export interface CycleReplayReceipt {
  taskId: string;
  status: 'completed' | 'failed' | 'needs_input' | 'cancelled';
  body: string;
  toolCallsUsed: number;
}

/**
 * P1 Task 8（设计 §6.7）：新回合周期语境——随 task-config 下发的周期快照。
 * 生产者 RouterService.dispatchChatTask（会话有未闭合周期时构造 TaskConfig
 * 填充）；消费者 runtime-entry.applyCycleCtxFromTaskConfig（runTaskChatLoop
 * 首次 LLM 请求前应用：周期语境 + 链集入子进程会话表，非在途链回执灌缓存）。
 * 回执重放不走单独 IPC 跟随消息——时序窗口会丢，随 task-config 原子下发。
 * 类型落点说明：放本模块（主进程与子进程两侧 TaskConfig 共用的载荷定义处），
 * 仅依赖 crypto / llm-provider / tools/types，两侧 import 均无环。
 */
export interface CycleTurnContext {
  cycleNo: number;
  /** 锚点链集 ∩ registry 在册链（R17）——丢失链不进集，wait_chains 对其集外立即拒绝 */
  taskIds: string[];
  receipts: CycleReplayReceipt[];
}

/** task_reply 消息内容（Matrix event type: io.momo-studio.task_reply） */
export interface TaskReplyContent {
  body: string;
  task_id: string;
  /**
   * in_progress = 心跳；其余为终态。cancelled 不由子 agent 自己发出——链因用户
   * 动作落终态时由主进程合成（设计 2026-11-24 §6.2）。解析器必须放行它：
   * 否则队长侧 handleTaskReply 在解析入口就把它当畸形回执丢弃，等待一直挂到超时。
   */
  status: 'in_progress' | 'completed' | 'failed' | 'needs_input' | 'cancelled';
  progress_pct?: number;
  /** v1.4：子 agent 报告本任务使用的工具调用次数 */
  tool_calls_used?: number;
  /**
   * R3（2026-11-05）：子 agent 报告本轮运行累计的 provider 真实 token 用量。
   * provider 未报 usage 时缺席（不伪造 0）——主进程据此决定是否写
   * tasks.actual_tokens。终态回执携带（心跳不带）。
   */
  usage_total?: TaskReplyUsage;
  /** v2（I2 修复）：目标 PM 的 botUserId，用于 RouterService 精确路由（避免广播）。
   * 缺省时 RouterService 回退到广播所有 runner（向后兼容旧 task_reply event）。 */
  reply_to?: string;
}

export const DISPATCH_EVENT_TYPE = 'io.momo-studio.dispatch';
export const TASK_REPLY_EVENT_TYPE = 'io.momo-studio.task_reply';
/**
 * v1.5.3：PM 中断 dispatch 时发此 event 到 team room。
 * 子 agent 在 handleDispatch 期间监听此 event 匹配 task_id，触发本地 abortController。
 * 解决时序竞态：abortStream 走 IPC（同步），但子 agent 此时可能还没启动 + 注册到 activeStreams，
 * 主进程找不到它；Matrix event 持久化，子 agent 后续启动时也能收到。
 */
export const ABORT_DISPATCH_EVENT_TYPE = 'io.momo-studio.abort_dispatch';

/** v2.x 消费确认（spec 2026-10-13 §6.1）：PM 子进程内联消费 task_reply 后回执主进程 */
export const TASK_REPLY_ACK_EVENT_TYPE = 'io.momo-studio.task_reply_ack';

/**
 * 回执已读确认（设计 2026-11-26-autonomous-leader-continuous-reply D19）：
 * 队长子进程把注入的回执读进上下文后回执主进程（content = { task_id, round }），
 * 主进程据此标记该次注入已送达；回合结束时仍未确认的回执按「未投递」回到
 * 空闲路径重投。子进程发送方 = runtime-entry drain（internal-event.
 * sendReceiptReadEvent）；主进程消费方在 Task 5（投递队列）接线。
 */
export const RECEIPT_READ_EVENT_TYPE = 'io.momo-studio.receipt_read';

/**
 * C2 Task 3（spec §6 回合结束守卫）：队长回合终局前的守卫查询内部事件——
 * 子进程携带周期链集快照同步等待主进程裁决（allow / intercept+续跑指令 /
 * escalated 升级闭合）。响应经 child IPC cycle-guard-response 下发（AgentRunner.
 * notifyCycleGuardResponse），不经内部事件桥（child→main 单向）。
 */
export const CYCLE_GUARD_QUERY_EVENT_TYPE = 'io.momo-studio.cycle-guard-query';

/** 守卫裁决三值：放行 / 拦截（附续跑指令）/ 已升级闭合（回合照常收尾） */
export type CycleGuardResponseDecision = 'allow' | 'intercept' | 'escalated';

/** 构造一条 abort_dispatch 消息（PM 中断时通知子 agent 终止） */
export function buildAbortDispatchMessage(opts: {
  taskId: string;
  /** v1.4 嵌套：子 agent 流 session ID（便于子 agent 多任务场景下精确匹配） */
  subStreamSessionId?: string;
}): { eventType: typeof ABORT_DISPATCH_EVENT_TYPE; content: { task_id: string; sub_stream_session_id?: string } } {
  return {
    eventType: ABORT_DISPATCH_EVENT_TYPE,
    content: {
      task_id: opts.taskId,
      ...(opts.subStreamSessionId ? { sub_stream_session_id: opts.subStreamSessionId } : {}),
    },
  };
}

/** 构造一条 dispatch 消息：自动生成 task_id（UUID v4）。from/to 均传 assignmentId */
export function buildDispatchMessage(opts: {
  body: string;
  fromAssignmentId: string;
  toAssignmentId: string;
  deadlineMs?: number;
  /** PM 自身流 id（子消息 parentStreamSessionId 的来源） */
  toolStreamSessionId?: string;
  /** 子 agent 自身流 id（PM 在 dispatch tool_call chunk 预生成；routeDispatch 用作 task.streamSessionId） */
  subStreamSessionId?: string;
  /** 泳道/看板短标题（P3 §6.2，工具 title? 实参；缺省不携带字段） */
  title?: string;
}): { eventType: typeof DISPATCH_EVENT_TYPE; content: DispatchContent } {
  return {
    eventType: DISPATCH_EVENT_TYPE,
    content: {
      body: opts.body,
      task_id: randomUUID(),
      dispatch_from: opts.fromAssignmentId,
      dispatch_to: opts.toAssignmentId,
      deadline_ms: opts.deadlineMs,
      tool_stream_session_id: opts.toolStreamSessionId,
      sub_stream_session_id: opts.subStreamSessionId,
      ...(opts.title !== undefined ? { title: opts.title } : {}),
    },
  };
}

/** 构造一条 task_reply 消息：task_id 必须与对应 dispatch 一致 */
export function buildTaskReply(opts: {
  body: string;
  taskId: string;
  status: TaskReplyContent['status'];
  progressPct?: number;
  /** v1.4：子 agent 报告本任务使用的工具调用次数 */
  toolCallsUsed?: number;
  /** R3：本轮运行累计的 provider 真实 token 用量（camelCase 入参 → snake_case 线协议） */
  usageTotal?: { promptTokens: number; completionTokens: number };
  /** v2（I2 修复）：目标 PM 的 assignmentId，用于精确路由 */
  replyTo?: string;
}): { eventType: typeof TASK_REPLY_EVENT_TYPE; content: TaskReplyContent } {
  return {
    eventType: TASK_REPLY_EVENT_TYPE,
    content: {
      body: opts.body,
      task_id: opts.taskId,
      status: opts.status,
      progress_pct: opts.progressPct,
      tool_calls_used: opts.toolCallsUsed,
      ...(opts.usageTotal
        ? {
            usage_total: {
              prompt_tokens: opts.usageTotal.promptTokens,
              completion_tokens: opts.usageTotal.completionTokens,
            },
          }
        : {}),
      ...(opts.replyTo ? { reply_to: opts.replyTo } : {}),
    },
  };
}

/**
 * usage_total 载荷校验（R3）：合法（双字段均为有限非负整数）返回归一化 camelCase
 * 形状；任何类型不符（字符串/负数/NaN/缺字段）返回 undefined——与 parseTaskReply
 * 同款宽进纪律，坏字段整字段丢弃，绝不抛错。主进程 RouterService 消费侧共用。
 */
export function parseUsageTotal(raw: unknown): { promptTokens: number; completionTokens: number } | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const u = raw as { prompt_tokens?: unknown; completion_tokens?: unknown };
  if (!isNonNegInt(u.prompt_tokens) || !isNonNegInt(u.completion_tokens)) return undefined;
  return { promptTokens: u.prompt_tokens, completionTokens: u.completion_tokens };
}

/**
 * P2 裁决协议（spec 2026-11-22-dispatch-scheduling-p2 §5.2）：needs_input 回执
 * body 的裁决载荷解析。生产者 = runtime-entry（task_reply body 换装
 * JSON.stringify({adjudication: AdjudicationSignalPayload})）；消费方 =
 * 主进程 dispatch-task-ledger（裁决路由分流）+ router-service（PM 投递）。
 * 宽进纪律（与 parseUsageTotal 同款）：坏 JSON / 缺 adjudication 结构 /
 * title 非非空串 / prompt 非 string / options 非法 → undefined（调用方按
 * 旧格式 needs_input 走 requestHuman 用户卡——存量链防御）。
 * options 逐项校验：id/label 必为 string，description 可缺席；任一项非法
 * 丢弃整个 options 字段（不半保留——半截候选比没有候选更误导队长）。
 */
export function parseAdjudicationBody(body: string | undefined): AdjudicationSignalPayload | undefined {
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
  const a = adj as { title?: unknown; prompt?: unknown; options?: unknown };
  if (typeof a.title !== 'string' || a.title.length === 0) return undefined;
  if (typeof a.prompt !== 'string') return undefined;
  let options: AdjudicationSignalPayload['options'];
  if (Array.isArray(a.options)) {
    const items: NonNullable<AdjudicationSignalPayload['options']> = [];
    for (const o of a.options) {
      if (typeof o !== 'object' || o === null) return undefined;
      const item = o as { id?: unknown; label?: unknown; description?: unknown };
      if (typeof item.id !== 'string' || typeof item.label !== 'string') return undefined;
      items.push({
        id: item.id,
        label: item.label,
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
      });
    }
    options = items;
  }
  return {
    title: a.title,
    prompt: a.prompt,
    ...(options !== undefined ? { options } : {}),
  };
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/** 从 Matrix event content 解析 dispatch；缺关键字段或类型不符时返回 null。
 *
 * minor-9 修复：旧实现只校验 task_id / body 必填，其余字段直接 `as` 强转——
 * 缺 dispatch_from / dispatch_to 时下游 routeDispatch 把 undefined 当成
 * runners Map key 查找，错误路由静默丢弃。要求必填字段全部 typeof string；
 * 可选字段类型不符时按 undefined 丢弃（不连带整条拒绝，避免对端写脏字段把
 * 整条 dispatch 吞掉）。 */
export function parseDispatchEvent(content: Record<string, unknown>): DispatchContent | null {
  if (typeof content.task_id !== 'string') return null;
  if (typeof content.body !== 'string') return null;
  if (typeof content.dispatch_from !== 'string') return null;
  if (typeof content.dispatch_to !== 'string') return null;
  const historyPrefix = parseHistoryPrefix(content.history_prefix);
  return {
    body: content.body,
    task_id: content.task_id,
    dispatch_from: content.dispatch_from,
    dispatch_to: content.dispatch_to,
    ...(typeof content.deadline_ms === 'number'
      ? { deadline_ms: content.deadline_ms }
      : {}),
    ...(typeof content.tool_budget === 'number'
      ? { tool_budget: content.tool_budget }
      : {}),
    ...(typeof content.tool_stream_session_id === 'string'
      ? { tool_stream_session_id: content.tool_stream_session_id }
      : {}),
    ...(typeof content.sub_stream_session_id === 'string'
      ? { sub_stream_session_id: content.sub_stream_session_id }
      : {}),
    ...(historyPrefix !== undefined ? { history_prefix: historyPrefix } : {}),
    ...(content.followup_round === true ? { followup_round: true } : {}),
    ...(typeof content.title === 'string' ? { title: content.title } : {}),
  };
}

/** LLMMessage.role 合法枚举（与 llm-provider LLMMessage 同步） */
const VALID_PREFIX_ROLES: ReadonlySet<string> = new Set(['system', 'user', 'assistant', 'tool']);

/**
 * 校验 history_prefix 载荷（v2.8.0 Task 6）：数组且每条 {role 枚举内, content string}
 * 才返回；否则 undefined（整字段丢弃——半截历史比没有历史更危险，降级方向安全）。
 * 工具对字段（C1 修复）：assistant.toolCalls / tool.toolCallId 与 LLMMessage 对齐
 * 校验后 verbatim 保留——剥离会让 followup 后子 agent 首次 LLM 请求携带孤儿
 * tool result（无 tool_call_id），OpenAI/Anthropic 方言均硬拒（spec §3.3
 * 「完整工具对 verbatim 保留」）。toolCallId 非 string → 仅丢该字段；
 * toolCalls 任一项非法 → 整字段丢弃（不半保留——半对即孤儿）。
 * 生产者 executeFollowup / 消费者 routeDispatch（映射 TaskConfig.historyPrefix）共用。
 */
export function parseHistoryPrefix(raw: unknown): LLMMessage[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: LLMMessage[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return undefined;
    const r = item as { role?: unknown; content?: unknown; toolCallId?: unknown; toolCalls?: unknown };
    if (typeof r.role !== 'string' || !VALID_PREFIX_ROLES.has(r.role)) return undefined;
    if (typeof r.content !== 'string') return undefined;
    const toolCalls = parsePrefixToolCalls(r.toolCalls);
    out.push({
      role: r.role as LLMMessage['role'],
      content: r.content,
      ...(typeof r.toolCallId === 'string' ? { toolCallId: r.toolCallId } : {}),
      ...(toolCalls !== undefined ? { toolCalls } : {}),
    });
  }
  return out;
}

/**
 * 校验前缀里的 assistant.toolCalls：数组且每项 {id: string, name: string}
 * （arguments 保留原值不校验——生产者聚合器恒产 Record，对端脏值序列化无害）；
 * 任一项非法返回 undefined（整字段丢弃——保留半截列表等于制造孤儿 tool result）。
 */
function parsePrefixToolCalls(raw: unknown): LLMToolCall[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const calls: LLMToolCall[] = [];
  for (const tc of raw) {
    if (typeof tc !== 'object' || tc === null) return undefined;
    const t = tc as { id?: unknown; name?: unknown; arguments?: unknown };
    if (typeof t.id !== 'string' || typeof t.name !== 'string') return undefined;
    calls.push({ id: t.id, name: t.name, arguments: t.arguments as Record<string, unknown> });
  }
  return calls;
}

/** 合法 task_reply 状态枚举——与 TaskReplyContent['status'] 同步 */
const VALID_REPLY_STATUSES: ReadonlySet<TaskReplyContent['status']> = new Set([
  'in_progress',
  'completed',
  'failed',
  'needs_input',
  'cancelled',
]);

/** 从 Matrix event content 解析 task_reply；缺关键字段或类型不符时返回 null。
 *
 * minor-9：status 必须命中合法枚举——本函数是回执状态的唯一闸口，枚举外的值
 * （构造者误写 'success'/'done'/'finished' 等）在入口即被拒绝、不流入下游等待与
 * 缓存，畸形回执不会被当成合法结果消费。 */
export function parseTaskReply(content: Record<string, unknown>): TaskReplyContent | null {
  if (typeof content.task_id !== 'string') return null;
  if (typeof content.body !== 'string') return null;
  if (typeof content.status !== 'string') return null;
  if (!VALID_REPLY_STATUSES.has(content.status as TaskReplyContent['status'])) return null;
  const usageTotal = parseUsageTotal(content.usage_total);
  return {
    body: content.body,
    task_id: content.task_id,
    status: content.status as TaskReplyContent['status'],
    ...(typeof content.progress_pct === 'number'
      ? { progress_pct: content.progress_pct }
      : {}),
    ...(typeof content.tool_calls_used === 'number'
      ? { tool_calls_used: content.tool_calls_used }
      : {}),
    ...(usageTotal !== undefined ? { usage_total: { prompt_tokens: usageTotal.promptTokens, completion_tokens: usageTotal.completionTokens } } : {}),
    ...(typeof content.reply_to === 'string' ? { reply_to: content.reply_to } : {}),
  };
}