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
 * 回执三字段的共用校验段（D2 收敛——parseReceiptMeta 与 parseSteerReceiptMeta
 * 曾各自复写同三行判定）：taskId 非空字符串 / round 正整数 / status 走枚举
 * 守卫。全过返回 true（并收窄字段类型）；解析入口的前置分支（context_json 的
 * JSON 解析 / kind 键）由各解析器自持，判定序不变（taskId → round → status，
 * 短路即原逐行 return null 的等价展开）。
 */
function hasValidReceiptFields(
  v: { taskId?: unknown; round?: unknown; status?: unknown },
): v is { taskId: string; round: number; status: ReceiptStatus } {
  return (
    typeof v.taskId === 'string' &&
    v.taskId.length > 0 &&
    typeof v.round === 'number' &&
    Number.isInteger(v.round) &&
    v.round >= 1 &&
    isReceiptStatus(v.status)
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
  if (!hasValidReceiptFields(v)) return null;
  return { kind: 'receipt', taskId: v.taskId, round: v.round, status: v.status };
}

/**
 * 解析 steer 事件载荷里内嵌的回执标记（设计 §6.8 落库形状
 * {taskId, round, status}——无 kind 键，与 context_json 标记形状不同源）。
 * 形状校验规则与 parseReceiptMeta 一致（taskId 非空串 / round 正整数 /
 * status 走同一枚举守卫，共用 hasValidReceiptFields）；形状不合返回 null
 * （按普通用户补充处理，老载荷无 receipt 字段恒走此分支，历史零行为变化）。
 */
export function parseSteerReceiptMeta(value: unknown): ReceiptMeta | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as { taskId?: unknown; round?: unknown; status?: unknown };
  if (!hasValidReceiptFields(v)) return null;
  return { kind: 'receipt', taskId: v.taskId, round: v.round, status: v.status };
}

/**
 * 已读确认的线协议匹配键：`${taskId}#${round}`（Task 4 线协议 content =
 * { task_id, round }，receipt-delivery.onReceiptRead 按 `taskId#round` 匹配，
 * RouterService 的 receipt_read 事件入口构造）。历史注记（C25 改准）：读侧
 * 对回执行的去重与投递队列的身份键已升级为 receiptIdentity（taskId#round#
 * status 三元组，AL-R16）——本函数不再承担去重，只剩线协议匹配一个用途。
 */
export function receiptKey(taskId: string, round: number): string {
  return `${taskId}#${round}`;
}

/**
 * 回执注入进上下文的标签（§6.8 单一来源——D1 收敛）：needs_input → 请求裁决；
 * 其余三态（completed / failed / cancelled 终态呈现）→ 已返回。runtime-entry
 * 的 drain 渲染与 turn-reconstructor 的 steer 行重放此前各持一份逐字相同的
 * 映射，收敛后共用本函数（标签措辞是主 agent 上下文的可见文本，两处漂移即
 * 「同一回执经两条路径呈现不同标签」）。
 */
export function receiptInjectLabel(status: ReceiptStatus): string {
  return status === 'needs_input' ? '[子 agent 请求裁决] ' : '[子 agent 已返回] ';
}

// === 收尾交接行的结构化标记（AL-R23，修复环 1） ===

/**
 * 交接行的链状态三值：写侧只产 waiting_leader / waiting_user（「【待验收】」
 * 行已随交回即完成退役——2026-11-29 设计 §5.2，派发链摘出任务看板 P1）；
 * submitted 仅为历史落库行的读侧兼容保留（旧会话的交接行还要能解析——
 * parseHandoffMeta 接受三值，历史数据只读不改）。
 */
export type HandoffState = 'submitted' | 'waiting_leader' | 'waiting_user';

/** 交接行 context_json 的结构化标记形状（AL-R23） */
export interface HandoffMeta {
  kind: 'handoff';
  taskId: string;
  state: HandoffState;
}

/**
 * 构造交接行的 context_json（AL-R23）。键序固定为 kind, taskId, state——
 * 显式逐键拼装，与 buildReceiptMeta 同纪律。入参 state 收窄为写侧两态
 * （waiting_leader / waiting_user）：读侧 HandoffState 的 submitted 值只服务
 * 历史行解析，写入侧不再产生。
 */
export function buildHandoffMeta(
  meta: Omit<HandoffMeta, 'state'> & { state: 'waiting_leader' | 'waiting_user' },
): string {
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
