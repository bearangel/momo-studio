// electron/src/main/agent/receipt-meta.ts
//
// 回执行的结构化标记（spec 2026-11-26-autonomous-leader-continuous-reply §8）。
// 落库进 messages.context_json，形状固定：
//   { "kind": "receipt", "taskId": "<string>", "round": <number>,
//     "status": "completed" | "failed" | "needs_input" | "cancelled" }
// 先例：人工答复的系统行已经用这一列携带结构化元信息。读侧解析须做形状校验，
// 形状不合按无标记处理（不进对话流）。正文前缀不变（D13）。

/** 回执行状态枚举（§8：完成 / 失败 / 需裁决 / 已被停止——用户停止/取消/暂停或系统重启，AL-R21/25） */
export type ReceiptStatus = 'completed' | 'failed' | 'needs_input' | 'cancelled';

/** 回执行 context_json 的结构化标记形状 */
export interface ReceiptMeta {
  kind: 'receipt';
  taskId: string;
  round: number;
  status: ReceiptStatus;
}

/**
 * 构造回执行的 context_json（§8）。键序固定为 kind, taskId, round, status——
 * 显式逐键拼装，不依赖对象字面量的书写序约定。
 */
export function buildReceiptMeta(meta: ReceiptMeta): string {
  return JSON.stringify({
    kind: meta.kind,
    taskId: meta.taskId,
    round: meta.round,
    status: meta.status,
  });
}

/**
 * 回执行状态枚举守卫（解析 / 校验单点——读侧不得自抄枚举，写侧加枚举值时
 * 此处是唯一跟进点；漏跟进会在解析出口显式拒绝而非静默判假）。
 */
export function isReceiptStatus(value: unknown): value is ReceiptStatus {
  return (
    value === 'completed' ||
    value === 'failed' ||
    value === 'needs_input' ||
    value === 'cancelled'
  );
}

/**
 * 解析 messages.context_json 的回执结构化标记（§8）。逐字段形状校验：
 * kind='receipt'、taskId 非空字符串、round 正整数、status 四枚举之一——
 * 形状不合（坏 JSON / 非对象 / 缺键 / 非法枚举）返回 null，按无标记处理。
 * 读侧消费点：turn-reconstructor 的回执行同键去重与图片重发窗口跳过
 * （单一来源——写侧加枚举值不会让读侧静默判假，AL 补充 7）。
 */
export function parseReceiptMeta(contextJson: string | null): ReceiptMeta | null {
  if (contextJson === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(contextJson);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const v = parsed as { kind?: unknown; taskId?: unknown; round?: unknown; status?: unknown };
  if (v.kind !== 'receipt') return null;
  if (typeof v.taskId !== 'string' || v.taskId.length === 0) return null;
  if (typeof v.round !== 'number' || !Number.isInteger(v.round) || v.round < 1) return null;
  if (!isReceiptStatus(v.status)) return null;
  return { kind: 'receipt', taskId: v.taskId, round: v.round, status: v.status };
}

/**
 * 解析 steer 事件载荷里内嵌的回执标记（设计 §6.8 落库形状
 * {taskId, round, status}——无 kind 键，与 context_json 标记形状不同源）。
 * 形状校验规则与 parseReceiptMeta 一致（taskId 非空串 / round 正整数 /
 * status 走同一枚举守卫）；形状不合返回 null（按普通用户补充处理，老载荷
 * 无 receipt 字段恒走此分支，历史零行为变化）。
 */
export function parseSteerReceiptMeta(value: unknown): ReceiptMeta | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as { taskId?: unknown; round?: unknown; status?: unknown };
  if (typeof v.taskId !== 'string' || v.taskId.length === 0) return null;
  if (typeof v.round !== 'number' || !Number.isInteger(v.round) || v.round < 1) return null;
  if (!isReceiptStatus(v.status)) return null;
  return { kind: 'receipt', taskId: v.taskId, round: v.round, status: v.status };
}

/**
 * 回执行去重键的任务侧部分：`${taskId}#${round}`（spec §6.3 按「会话 + taskId +
 * 轮次」去重；投递队列等后续消费方以此为链回执的身份键）。
 */
export function receiptKey(taskId: string, round: number): string {
  return `${taskId}#${round}`;
}

// === 收尾交接行的结构化标记（AL-R23，修复环 1） ===

/** 交接行的链状态（§7.5 三行：待验收 / 等裁决 / 等用户答复未登记问题包） */
export type HandoffState = 'submitted' | 'waiting_leader' | 'waiting_user';

/** 交接行 context_json 的结构化标记形状（AL-R23） */
export interface HandoffMeta {
  kind: 'handoff';
  taskId: string;
  state: HandoffState;
}

/**
 * 构造交接行的 context_json（AL-R23）。键序固定为 kind, taskId, state——
 * 显式逐键拼装，与 buildReceiptMeta 同纪律。
 */
export function buildHandoffMeta(meta: HandoffMeta): string {
  return JSON.stringify({
    kind: meta.kind,
    taskId: meta.taskId,
    state: meta.state,
  });
}

/**
 * 解析 messages.context_json 的交接行结构化标记（AL-R23）。逐字段形状校验：
 * kind='handoff'、taskId 非空字符串、state 三枚举之一——形状不合（坏 JSON /
 * 非对象 / 缺键 / 非法枚举）返回 null，按无标记处理。读侧消费点：
 * turn-reconstructor 步骤② 的窗内 steer 行去重豁免（交接行常与前一流族末
 * 事件同一毫秒落库——无豁免会被误当 steer 行跳过，从主 agent 后续上下文消失）。
 */
export function parseHandoffMeta(contextJson: string | null): HandoffMeta | null {
  if (contextJson === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(contextJson);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const v = parsed as { kind?: unknown; taskId?: unknown; state?: unknown };
  if (v.kind !== 'handoff') return null;
  if (typeof v.taskId !== 'string' || v.taskId.length === 0) return null;
  if (v.state !== 'submitted' && v.state !== 'waiting_leader' && v.state !== 'waiting_user') {
    return null;
  }
  return { kind: 'handoff', taskId: v.taskId, state: v.state };
}
