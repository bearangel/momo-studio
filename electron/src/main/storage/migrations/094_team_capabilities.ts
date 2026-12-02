// electron/src/main/storage/migrations/094_team_capabilities.ts
//
// v94：团队附加能力（2026-12-01 团队作用域设计）
//
// 两件事：
//   1. team_capabilities —— 团队挂的技能 / MCP 清单（与 workspace_allocations 同构：
//      PK 三列保证同一能力不重复）。能力只在「从该团队建立的会话」里生效，
//      生效路径与运行时作用域见设计 §5/§6。
//   2. sessions.team_id —— 会话的团队归属。NULL = 基础作用域（快速会话、临时组队、
//      其他任务会话）。ON DELETE SET NULL：团队解散后会话保留、回落基础作用域。
//
// 存量兼容：team_capabilities 空表 + sessions.team_id 全 NULL → 行为与迁移前逐字节一致。
// forward-only：只加表 / 加 nullable 列，无数据迁移。
import type { Migration } from './index';

export const migration094: Migration = {
  version: 94,
  sql: `
-- 团队附加能力清单（capability_type 本期只有 'skill' / 'mcp'；CHECK 由建表固化，
-- 未来扩类型需新迁移重建表——与 workspace_allocations 宽松列风格的差异是刻意的：
-- 这一列会被装配层按类型分桶消费，坏值应挡在写入面）
CREATE TABLE team_capabilities (
  team_id         TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  capability_type TEXT NOT NULL CHECK (capability_type IN ('skill', 'mcp')),
  capability_ref  TEXT NOT NULL,
  added_at        INTEGER NOT NULL,
  PRIMARY KEY (team_id, capability_type, capability_ref)
);
CREATE INDEX idx_team_capabilities_team ON team_capabilities(team_id);

-- 会话的团队归属（NULL = 基础作用域）。团队解散 → SET NULL → 会话回落基础作用域。
ALTER TABLE sessions ADD COLUMN team_id TEXT REFERENCES teams(id) ON DELETE SET NULL;
CREATE INDEX idx_sessions_team ON sessions(team_id);
`,
};
