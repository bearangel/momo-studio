// electron/src/main/storage/migrations/086_task_runs_outcome.ts
// 迁移 086（spec 2026-11-22-dispatch-scheduling §8）：task_runs 增 outcome 结局列。
// 分层语义：agent 声明类（agent_submitted/agent_reported_failure）与系统判定类
// （infra_* / budget_exhausted / interrupted）——徽标与泳道消费 outcome 而非
// errorMessage 字符串匹配。存量行 NULL（展示层按 legacy 兼容）。
export const version = 86;
export const up = `
ALTER TABLE task_runs ADD COLUMN outcome TEXT NULL;
`;
