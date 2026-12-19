// electron/src/main/storage/migrations/097_member_session_model_override.ts
//
// v97：成员级模型配置与会话临时模型（spec docs/specs/2026-12-15-member-session-model-override-design.md §4）。
//
// 三件事：
//   1. 成员级配置——workspace_agent_members 加 model_provider_id / model_name / thinking_json
//      三列，全可空；NULL = 跟随定义。思维配置的语义两层不同（spec §5.2）：成员这层留空
//      表示跟随模型级，不继承定义的 thinking_json。
//   2. 成员密钥覆盖绑定供应商（spec §5.4）——加 api_key_override_provider_id 列，记录覆盖密钥
//      属于哪个供应商。存量有覆盖密钥（api_key_override = 1）的成员一次性回填到它定义当前的
//      供应商（子查询按表限定取列，评审 Minor #3）；定义本身没有模型、回填不到的保持 NULL
//      （读侧按「不生效」处理）。
//   3. 会话临时模型——session_model_overrides 新表：一行 = 「这个会话里，这个成员用这个模型」，
//      主键 (session_id, instance_id)，两个外键 ON DELETE CASCADE（成员被移出工作空间、
//      会话被删除时由外键级联清理）。
//
// 除密钥覆盖的供应商回填外不做数据迁移：新列全 NULL、新表为空，升级后行为不变。
// 列上不加外键：引用完整性由「删除供应商」的阻断查询保证（spec §12）。
import type { Migration } from './index';

export const migration097: Migration = {
  version: 97,
  sql: `
-- 成员级配置：NULL = 跟随定义
ALTER TABLE workspace_agent_members ADD COLUMN model_provider_id TEXT;
ALTER TABLE workspace_agent_members ADD COLUMN model_name       TEXT;
ALTER TABLE workspace_agent_members ADD COLUMN thinking_json    TEXT;

-- 成员密钥覆盖绑定供应商（§5.4）：存量有覆盖密钥的成员，绑定到它定义当前的供应商。
-- 子查询的列名一律带表限定：不带的话 agent_definition_id 靠「agent_definitions 没有同名列」
-- 才解析到外层成员表，那张表日后多出同名列会静默改义（评审 Minor #3，裁定 R-P2：设计 §4 原文
-- 同步修订为限定写法）
ALTER TABLE workspace_agent_members ADD COLUMN api_key_override_provider_id TEXT;
UPDATE workspace_agent_members AS m
   SET api_key_override_provider_id = (SELECT d.model_provider_id
                                         FROM agent_definitions d
                                        WHERE d.id = m.agent_definition_id)
 WHERE m.api_key_override = 1;

-- 会话临时模型：一行 = 「这个会话里，这个成员用这个模型」
CREATE TABLE session_model_overrides (
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  instance_id       TEXT NOT NULL REFERENCES workspace_agent_members(instance_id) ON DELETE CASCADE,
  model_provider_id TEXT NOT NULL,
  model_name        TEXT NOT NULL,
  thinking_json     TEXT,
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (session_id, instance_id)
);
`,
};
