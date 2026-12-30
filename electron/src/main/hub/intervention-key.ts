// electron/src/main/hub/intervention-key.ts
//
// 会话键分流的「可用任务键」判据（远端会话 · 步 2，设计 2026-12-30 §6.1）——零依赖叶子：
// 不 import 任何运行时模块（不进导入环，tests/scripts/import-cycle-lock.test.ts 把门）。
//
// 为什么不在状态机里判：本判据是「hub task.intervene 还受理得了吗」——hub 的受理集
// 只覆盖在途态（pending / running / waiting / interrupted），对 submitted（待验收）与
// 终态回 conflict。所以 submitted 与终态都归会话键：待验收期间同一会话的后续回合也要
// 能转发给所有者（今天这条路是 hub conflict 后降级本地等待）。在途集合单点住这里，
// 桥的发送分流与重连重发共用，不得各写一份。

/** hub task.intervene 受理得了的本地在途状态（十一态的子集；submitted 与终态不在内） */
const USABLE_TASK_KEY_STATUSES: ReadonlySet<string> = new Set([
  'assigned',
  'session_queued',
  'in_progress',
  'waiting_human',
  'paused',
]);

/**
 * 任务键可用吗——delegationId 非空且任务处于在途五态。task 为 null（会话无任务）
 * 或 delegationId 为 null（本地任务）一律不可用（归会话键 / 静默返回）。
 * 入参取结构子集（TaskRow 可直接传入），调用方无需先取整行。
 */
export function hasUsableTaskKey(
  task: { delegationId: string | null; status: string } | null,
): boolean {
  return task !== null && task.delegationId !== null && USABLE_TASK_KEY_STATUSES.has(task.status);
}
