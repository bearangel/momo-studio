// electron/src/main/storage/migrations/089_dispatch_chain_settle_submitted.ts
//
// v89：存量派发链收口——把仍停在 'submitted'（待验收）的 dispatch 子任务一次性
// 收口为终态（任务行 → completed，其 submitted 的 run → accepted 并补 ended_at）。
// 前序任务（2026-11-29 计划「派发链摘出任务看板 P1」Task 1-5）已让新派出的链
// 「交回即完成」；用户真实库里遗留的存量行由本迁移收口（设计稿 §6）。
//
// 【写路径红线的例外】任务 / run 的状态平时只经 lifecycle-runs.ts 写入；这是唯一
// 的例外——一次性数据迁移（先例：082 的回填），合并后由 App 首次启动时执行。
//
// 幂等：两段 UPDATE 的 WHERE 都钉住 'submitted'，重放时命中集合为空，天然 no-op；
// ended_at / completed_at / accepted_at 用 COALESCE 保住既有值不被覆盖。
// 顺序不能换：先改 task_runs（其子查询依赖任务行仍是 'submitted'），再改 tasks。
import type { Migration } from '.';

export const migration089: Migration = {
  version: 89,
  sql: `
UPDATE task_runs
   SET status = 'accepted',
       ended_at = COALESCE(ended_at, CAST(strftime('%s','now') AS INTEGER) * 1000)
 WHERE status = 'submitted'
   AND task_id IN (SELECT id FROM tasks WHERE origin = 'dispatch' AND status = 'submitted');
UPDATE tasks
   SET status = 'completed',
       completed_at = COALESCE(completed_at, COALESCE(submitted_at, CAST(strftime('%s','now') AS INTEGER) * 1000)),
       accepted_at = COALESCE(accepted_at, COALESCE(submitted_at, CAST(strftime('%s','now') AS INTEGER) * 1000)),
       updated_at = CAST(strftime('%s','now') AS INTEGER) * 1000
 WHERE origin = 'dispatch' AND status = 'submitted';
`,
};
