// electron/src/main/agent/dispatch-reply-status.ts
//
// 派发回执状态判定——单点纯函数（设计稿 D12：
// docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md）。本期顺带修
// 「子 agent 调 fail_task 后回执仍是 completed」的既有缺陷：fail_task 是子
// agent 的失败通道，任务行与 run 已落 failed，回执却因终文非空按 completed
// 投递，主 agent 会收到「已完成」。判定从 runtime-entry 收尾处抽到这里，
// 便于判定表整体单测锁定（tests/agent/dispatch-reply-status.test.ts）。

/** dispatch 回执终态（task_reply.status 的运行时子集；cancelled 不由本判定产生） */
export type DispatchReplyStatus = 'completed' | 'failed' | 'needs_input';

/**
 * 按回合内信号判定回执状态。判定序（优先级从高到低）：
 *   1. adjudication（回合内调过 request_adjudication）→ needs_input
 *   2. failed || aborted（回合内调过 fail_task / abort 提前返回）→ failed
 *   3. hasFinalText（终文非空）→ completed
 *   4. 兜底 → failed（无终文即无可交付内容，维持既有 minor-6 语义）
 */
export function resolveDispatchReplyStatus(input: {
  adjudication: boolean; // 回合内调过 request_adjudication
  failed: boolean; // 回合内调过 fail_task
  aborted: boolean; // stats.aborted
  hasFinalText: boolean;
}): DispatchReplyStatus {
  if (input.adjudication) return 'needs_input';
  if (input.failed || input.aborted) return 'failed';
  if (input.hasFinalText) return 'completed';
  return 'failed';
}
