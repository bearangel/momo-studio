// electron/src/main/agent/receipt-meta.ts
//
// 回执行的结构化标记（spec 2026-11-26-autonomous-leader-continuous-reply §8）。
// 落库进 messages.context_json，形状固定：
//   { "kind": "receipt", "taskId": "<string>", "round": <number>,
//     "status": "completed" | "failed" | "needs_input" | "cancelled" }
// 先例：人工答复的系统行已经用这一列携带结构化元信息。读侧解析须做形状校验，
// 形状不合按无标记处理（不进对话流）。正文前缀不变（D13）。

/** 回执行状态枚举（§8：完成 / 失败 / 需裁决 / 取消或被用户停止） */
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
 * 回执行去重键的任务侧部分：`${taskId}#${round}`（spec §6.3 按「会话 + taskId +
 * 轮次」去重；投递队列等后续消费方以此为链回执的身份键）。
 */
export function receiptKey(taskId: string, round: number): string {
  return `${taskId}#${round}`;
}
