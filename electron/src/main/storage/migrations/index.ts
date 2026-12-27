// electron/src/main/storage/migrations/index.ts
//
// Migrations are defined inline as TS string constants rather than shipped as
// `.sql` files. This is deliberate: `tsc` emits only `.js`, so loose `.sql`
// assets would never reach `dist/`, and a `__dirname`/`readdirSync` lookup would
// silently return `[]` in the packaged app, leaving the DB with no tables. By
// keeping the SQL in-source, the compiled module is fully-contained.

import { migration032 } from './032_v2.3_builtin_apply_patch';
import { migration033 } from './033_v2_5_change_journal';
import { migration034 } from './034_v2_7_browser_settings';
import { migration035 } from './035_v2_7_browser_takeover_wait';
import { migration036 } from './036_v2_11_message_context';
import { migration037 } from './037_v2_1_office_tools_builtin';
import { migration038 } from './038_p2_mcp_remote_transport';
import { migration039 } from './039_p21_mcp_bundle_cwd';
import { migration040 } from './040_p22_mcp_config_schema';
import { migration041 } from './041_events_structural_partial_index';
import { migration042 } from './042_events_thinking_partial_index';
import { migration043 } from './043_message_compact_events';
import { migration044 } from './044_session_file_reads';
import { migration045 } from './045_provider_models_vision';
import { migration046 } from './046_provider_models_vision_tri_state';
import { migration047 } from './047_kanban_groups_archive';
import { migration048 } from './048_journal_session_index';
import { migration049 } from './049_task_scan_baseline';
import { migration050 } from './050_task_pin_drop_board_position';
import { migration051 } from './051_lane_semantics_pending_to_draft';
import { migration052 } from './052_agent_tools_tier1_backfill';
import { migration053 } from './053_mcp_enabled';
import { migration054 } from './054_global_tool_budget_default_50';
import { migration055 } from './055_provider_last_verified_at';
import { migration056 } from './056_system_sender_flip';
import { migration057 } from './057_plugin_registry';
import { migration058 } from './058_tool_call_source';
import { migration059 } from './059_mcp_plugin_id';
import { migration060 } from './060_plugin_hooks_audit';
import { migration061 } from './061_agent_denied_tools';
import { migration062 } from './062_assignment_plugin_tool_delta';
import { migration063 } from './063_remove_p2p_lsp_residue';
import { migration064 } from './064_codegraph_plugin_tool_to_mcp';
import { migration065 } from './065_plugin_mcp_backfill_allocations';
import { migration066 } from './066_plugin_scoped_activation';
import * as migration067 from './067_session_groups_pin_type';
import * as migration068 from './068_session_group_color';
import * as migration069 from './069_m21_task_routing_mirror_registry';
import * as migration070 from './070_m33_task_dependencies';
import * as migration071 from './071_task_origin_column';
import * as migration072 from './072_hub_group_bindings';
import { migration073 } from './073_list_workgroups_backfill';
import { migration074 } from './074_momo_all_builtin_tools';
import { migration075 } from './075_global_tool_budget_default_unlimited';
import { migration076 } from './076_browser_evaluate_default_on';
import { migration077 } from './077_momo_resource_creation_tools';
import { migration078 } from './078_momo_list_models_tool';
import { migration079 } from './079_oauth_module';
import { migration080 } from './080_momo_capability_management_tools';
import * as migration081 from './081_task_lifecycle_v2';
import * as migration084 from './084_recurrence_chain_root';
import { migration085 } from './085_momo_git_tools_removal';
import * as migration086 from './086_task_runs_outcome';
import { migration087 } from './087_momo_acceptance_tools';
import { migration088 } from './088_model_providers_max_concurrency';
import { migration089 } from './089_dispatch_chain_settle_submitted';
import { migration090 } from './090_momo_remove_acceptance_tools';
import { migration091 } from './091_mcp_oauth_client_config';
import { migration092 } from './092_provider_models_kind';
import { migration093 } from './093_oauth_client_origin';
import { migration094 } from './094_team_capabilities';
import { migration095 } from './095_skill_categories';
import { migration096 } from './096_model_providers_stream_idle_timeout';
import { migration097 } from './097_member_session_model_override';
import { migration098 } from './098_momo_install_skill_tool';
import { migration099 } from './099_momo_task_edit_tools';
import { migration100 } from './100_session_remote_parity';
import * as migration082 from './082_task_lifecycle_backfill';
import { migration083 } from './083_momo_lifecycle_v2_tools';

export interface Migration {
  version: number;
  sql: string;
}

/**
 * v1.6 builtin agent 的 24 工具全集，序列化为 agent_definitions.default_tools 列的 JSON 格式。
 *
 * 这个常量在模块加载时通过 JSON.stringify 预计算，v16 migration 用模板字符串插值
 * 嵌入 UPDATE 语句（SQL 单引号字面量内可安全包含 JSON 的双引号，无需转义）。
 *
 * 工具列表与 agent/tools/catalog.ts 的 ALL_BUILTIN_TOOLS 必须保持一致——
 * 这里刻意不 import catalog，因为 migration SQL 必须是自包含的纯字符串
 * （打包后 catalog 路径可能变化，但已应用的 migration SQL 写入 schema_migrations
 * 后不可变）。两者的一致性由 tools-catalog.test.ts + 本文件测试共同守护。
 *
 * 导出供 016-assignment-capabilities.test.ts 验证 builtin 修复 UPDATE 的正确性。
 */
const BUILTIN_TOOL_REFS = [
  // 文件（8）
  'read_file', 'write_file', 'list_files', 'edit_file',
  'mkdir', 'rm', 'mv', 'exists',
  // 搜索（2）
  'grep', 'glob',
  // Shell（1）
  'bash',
  // Git（9）
  'git_status', 'git_diff', 'git_log', 'git_show',
  'git_add', 'git_commit', 'git_branch', 'git_checkout', 'git_stash',
  // Web（1）
  'webfetch',
  // Todo（1）
  'todowrite',
  // LSP（2）
  'lsp_diagnostics', 'lsp_find_references',
] as const;

export const BUILTIN_DEFAULT_TOOLS_JSON = JSON.stringify(
  BUILTIN_TOOL_REFS.map((ref) => ({ kind: 'builtin', ref })),
);

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE IF NOT EXISTS kv_store (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`.trim(),
  },
  {
    version: 2,
    sql: `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  directory_path TEXT NOT NULL,
  matrix_space_id TEXT NOT NULL,
  git_initialized INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  owner_id TEXT NOT NULL,
  icon_emoji TEXT NOT NULL DEFAULT '📁'
);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL,
  matrix_user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner',
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (workspace_id, matrix_user_id),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);
`.trim(),
  },
  {
    version: 3,
    sql: `
CREATE TABLE IF NOT EXISTS agent_definitions (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  version TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'standalone',
  runtime TEXT NOT NULL DEFAULT 'declarative',
  system_prompt TEXT NOT NULL,
  model_provider TEXT NOT NULL,
  model_name TEXT NOT NULL,
  default_tools TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'custom',
  description TEXT NOT NULL DEFAULT '',
  icon_emoji TEXT NOT NULL DEFAULT '🤖',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agent_assignments (
  instance_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_definition_id TEXT NOT NULL,
  bot_matrix_user_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (agent_definition_id) REFERENCES agent_definitions(id) ON DELETE CASCADE
);
`.trim(),
  },
  {
    version: 4,
    sql: `
-- team_room_id：workspace 内的"团队群" room ID。workspace 创建时同时创建一个
-- team room（用户 + 所有 agent bot 都在此 room 内交流），存到这里供后续
-- agent 启动 / 邀请 bot 使用。migration 由 schema_migrations 保证只执行一次，
-- 故直接用 ALTER TABLE ADD COLUMN（无需 IF NOT EXISTS 守卫）。
ALTER TABLE workspaces ADD COLUMN team_room_id TEXT NOT NULL DEFAULT '';
`.trim(),
  },
  {
    version: 5,
    sql: `
-- M2 扩展：agent_definitions 加上 parent_agent_id（主子关联）+ default_mcps +
-- default_skills（运行时能力引用）。原 v4 已被 team_room_id 占用，故本迁移用
-- v5 避免 conflict。schema_migrations 表保证每条 migration 只执行一次。

ALTER TABLE agent_definitions ADD COLUMN parent_agent_id TEXT;
ALTER TABLE agent_definitions ADD COLUMN default_mcps TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agent_definitions ADD COLUMN default_skills TEXT NOT NULL DEFAULT '[]';

-- workspace 级能力分配（MCP / Skill），主键三列组合保证同一能力不会被重复加
-- 入同一 workspace。
CREATE TABLE IF NOT EXISTS workspace_allocations (
  workspace_id TEXT NOT NULL,
  capability_type TEXT NOT NULL,
  capability_ref TEXT NOT NULL,
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (workspace_id, capability_type, capability_ref),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

-- MCP server 定义：注册到平台后可被 agent 通过 McpRef 引用。name 唯一。
CREATE TABLE IF NOT EXISTS mcp_definitions (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE,
  version TEXT NOT NULL,
  transport TEXT NOT NULL DEFAULT 'stdio',
  command TEXT NOT NULL,
  args TEXT NOT NULL DEFAULT '[]',
  env TEXT NOT NULL DEFAULT '{}',
  capabilities TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Skill 定义：注册到平台后可被 agent 通过 SkillRef 引用。slug 唯一。
CREATE TABLE IF NOT EXISTS skill_definitions (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  version TEXT NOT NULL,
  description TEXT NOT NULL,
  allowed_tools TEXT NOT NULL DEFAULT '[]',
  cache_path TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`.trim(),
  },
  {
    version: 6,
    sql: `
CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_bot_user_id TEXT NOT NULL,
  task_id TEXT,
  tool_name TEXT NOT NULL,
  input_summary TEXT NOT NULL DEFAULT '',
  output_summary TEXT NOT NULL DEFAULT '',
  success INTEGER NOT NULL DEFAULT 1,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  timestamp TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_workspace_ts ON tool_calls(workspace_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_tool_calls_agent ON tool_calls(agent_bot_user_id);
`.trim(),
  },
  {
    version: 7,
    sql: `
-- M3：Git Policy —— 每个 workspace 一条 commit 规则配置（JSON blob）。
-- 主键 workspace_id 直接对应 workspaces(id)，但不加外键约束：删除 workspace 时
-- 这里残留配置无害（查询按 workspace_id 精确命中），且避免迁移期的级联复杂度。
CREATE TABLE IF NOT EXISTS git_policies (
  workspace_id TEXT PRIMARY KEY NOT NULL,
  config_json TEXT NOT NULL
);
`.trim(),
  },
  {
    version: 8,
    sql: `
-- M4：Marketplace 已安装包登记表。item_id 对应 catalog 内 MarketplaceItem.id
-- （INSERT OR REPLACE 做幂等覆盖），cache_path 指向解压后的本地缓存目录。
-- 不加外键：catalog item 不在 DB 内，是外部数据源。
CREATE TABLE IF NOT EXISTS installed_packages (
  id TEXT PRIMARY KEY NOT NULL,
  item_id TEXT NOT NULL,
  item_type TEXT NOT NULL,
  slug TEXT NOT NULL,
  version TEXT NOT NULL,
  cache_path TEXT NOT NULL,
  installed_at TEXT NOT NULL DEFAULT (datetime('now')),
  checksum TEXT NOT NULL
);
`.trim(),
  },
  {
    version: 9,
    sql: `
-- 补齐 agent_definitions.model_base_url 列。M1 漏建此列，导致自定义 agent 配置的
-- baseUrl 被静默丢弃，运行时全部 fallback 到 OpenAI 默认 endpoint（GLM/DeepSeek
-- 等自定义 baseUrl 永远不生效）。
ALTER TABLE agent_definitions ADD COLUMN model_base_url TEXT;
`.trim(),
  },
  {
    version: 10,
    sql: `
CREATE TABLE IF NOT EXISTS model_providers (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE,
  base_url TEXT NOT NULL,
  api_key_ref TEXT NOT NULL,
  default_model TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`.trim(),
  },
  {
    version: 11,
    sql: `
-- coordinator_instance_id：workspace 的"协调 agent"实例 ID。
-- NULL = 未指定（保持 v1.0 行为：团队群消息必须 @）；非空 = 该 assignment 的 instanceId，
-- 团队群里没有 @ 的消息由该实例自动接待（详见 v1.1 设计 3.4）。nullable，无 DEFAULT。
ALTER TABLE workspaces ADD COLUMN coordinator_instance_id TEXT;
`.trim(),
  },
  {
    version: 12,
    sql: `
-- agent 定义/分配解耦：把角色和父子关系从 definition 剥离到 assignment，
-- definition 改为 workspace-scoped（workspace_id 可空），模型配置改为引用 model_providers 表。
-- 现有 assignment 强制重配 provider（model_provider_id 留 NULL）。

-- 1. agent_definitions 新增列（model_name 已存在，无需重复加）
ALTER TABLE agent_definitions ADD COLUMN workspace_id TEXT;
ALTER TABLE agent_definitions ADD COLUMN model_provider_id TEXT;

-- 2. agent_assignments 新增列
ALTER TABLE agent_assignments ADD COLUMN role TEXT NOT NULL DEFAULT 'standalone';
ALTER TABLE agent_assignments ADD COLUMN parent_instance_id TEXT;
ALTER TABLE agent_assignments ADD COLUMN has_api_key_override INTEGER NOT NULL DEFAULT 0;

-- 3. 索引：按 workspace 过滤定义 / 按 parent 查 subs
CREATE INDEX IF NOT EXISTS idx_agent_definitions_workspace ON agent_definitions(workspace_id);
CREATE INDEX IF NOT EXISTS idx_agent_assignments_parent ON agent_assignments(workspace_id, parent_instance_id);

-- 4. 数据回填：assignment.role 从老 def.type 推导
UPDATE agent_assignments
SET role = (
  SELECT CASE d.type
    WHEN 'main' THEN 'main'
    WHEN 'sub' THEN 'sub'
    ELSE 'standalone'
  END
  FROM agent_definitions d
  WHERE d.id = agent_assignments.agent_definition_id
);

-- 5. 数据回填：assignment.parent_instance_id 从老 def.parent_agent_id + 同 ws 父 assignment 推导
-- SQLite UPDATE 不支持表别名，直接用 outer 表名引用列
UPDATE agent_assignments
SET parent_instance_id = (
  SELECT pa.instance_id
  FROM agent_definitions d
  JOIN agent_assignments pa
    ON pa.agent_definition_id = d.parent_agent_id
    AND pa.workspace_id = agent_assignments.workspace_id
  WHERE d.id = agent_assignments.agent_definition_id
    AND d.parent_agent_id IS NOT NULL
)
WHERE EXISTS (
  SELECT 1 FROM agent_definitions d
  WHERE d.id = agent_assignments.agent_definition_id AND d.parent_agent_id IS NOT NULL
);

-- 6. 删除旧列（SQLite 3.35+ 支持 DROP COLUMN）
ALTER TABLE agent_definitions DROP COLUMN type;
ALTER TABLE agent_definitions DROP COLUMN parent_agent_id;
ALTER TABLE agent_definitions DROP COLUMN model_provider;
ALTER TABLE agent_definitions DROP COLUMN model_base_url;
`.trim(),
  },
  {
    version: 13,
    sql: `
-- v1.4：房间级配置（工具调用上限等）。max_tool_calls 语义：
--   NULL  = 继承全局默认（global_settings.maxToolCalls）
--   0     = 禁用工具调用（纯对话模式）
--   -1    = 无限制
--   N > 0 = 最多 N 次工具调用
CREATE TABLE IF NOT EXISTS room_settings (
  room_id TEXT PRIMARY KEY NOT NULL,
  max_tool_calls INTEGER
);
`.trim(),
  },
  {
    version: 14,
    sql: `
-- v1.5.6：持久化分层——大 thinking/tool_calls/todos 存 SQLite，Matrix event 只存 body + agent_meta_id
-- 解决 PDU 64KB 限制导致的 4-5 级截断丢元数据问题
-- sendFinalMessage 在内容超 ~5KB 时写入此表，Matrix event 引用 meta_id
-- renderer 读消息时如发现 io.momo-studio.agent_meta_id 字段，调 IPC 拉完整元数据
CREATE TABLE IF NOT EXISTS agent_meta (
  meta_id TEXT PRIMARY KEY NOT NULL,
  thinking TEXT,
  tool_calls TEXT,
  todos TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_meta_created ON agent_meta(created_at);
`.trim(),
  },
  {
    version: 15,
    sql: `
-- v1.5.8：记录用户对每个 agent 的「最近运行意图」
--   1 = 用户希望运行（手动上线 / 新分配后默认）
--   0 = 用户主动下线
-- spawnAgent 写 1；stopAgent（手动）写 0；崩溃/退出不改
-- autoStartAgents 查询条件：enabled=1 AND last_running=1
-- 存量数据默认 1（老用户升级后全部自动恢复，与历史期望一致）
ALTER TABLE agent_assignments ADD COLUMN last_running INTEGER NOT NULL DEFAULT 1;
`.trim(),
  },
  {
    version: 16,
    sql: `
-- v1.6 能力配置：per-assignment 能力 delta + mcp_definitions 来源追踪 + builtin 默认工具修复
--
-- 1. agent_assignment_capabilities：Layer 3 能力 delta 表。
--    每个 assignment 可在此基础上 add/remove 具体的 tool/mcp/skill，
--    运行时与 agent_definitions.default_tools 合并生成最终能力集。
--    ON DELETE CASCADE：assignment 删除时 delta 自动清理，无需应用层手动清。
--    依赖 PRAGMA foreign_keys = ON（getDb() 已启用）。
CREATE TABLE IF NOT EXISTS agent_assignment_capabilities (
  assignment_id   TEXT NOT NULL REFERENCES agent_assignments(instance_id) ON DELETE CASCADE,
  capability_type TEXT NOT NULL CHECK (capability_type IN ('tool','mcp','skill')),
  mode            TEXT NOT NULL CHECK (mode IN ('add','remove')),
  ref             TEXT NOT NULL,
  PRIMARY KEY (assignment_id, capability_type, mode, ref)
);

-- 2. mcp_definitions 加 source 列：区分市场安装（'marketplace'）vs 用户自定义（'custom'）。
--    v1.6 marketplace 支持上传自定义 MCP 包，UI 需据此区分展示与卸载逻辑。
ALTER TABLE mcp_definitions ADD COLUMN source TEXT NOT NULL DEFAULT 'marketplace';

-- 3. mcp_definitions 加 installed_at 列：记录实际安装时间（区别于 created_at 的注册时间）。
ALTER TABLE mcp_definitions ADD COLUMN installed_at TEXT NOT NULL DEFAULT (datetime('now'));

-- 4. builtin default_tools 修复：v1.5 builtin YAML 只写了 3 工具到 DB，v1.6 扩展为 24 工具。
--    schema_migrations 保证此 UPDATE 只执行一次；BUILTIN_DEFAULT_TOOLS_JSON 在模块顶部
--    预计算，JSON 双引号在 SQL 单引号字面量内是合法字符，无需转义。
UPDATE agent_definitions
SET default_tools = '${BUILTIN_DEFAULT_TOOLS_JSON}'
WHERE source = 'builtin';
`.trim(),
  },
  {
    version: 17,
    sql: `
-- A 子系统：消息源统一——SQLite 升为唯一真相源
-- 1. messages：所有 IM 消息统一表（user / agent / dispatch / task_reply）
-- 2. message_events：事件溯源表（所有 stream chunk 落一行）
-- 详见 docs/specs/2026-08-13-platform-redesign-overview.md

CREATE TABLE IF NOT EXISTS messages (
  id                       TEXT PRIMARY KEY NOT NULL,
  room_id                  TEXT NOT NULL,
  sender                   TEXT NOT NULL,
  event_type               TEXT NOT NULL,
  body                     TEXT NOT NULL DEFAULT '',
  stream_session_id        TEXT,
  parent_stream_session_id TEXT,
  segment_of               TEXT,
  segment_index            INTEGER,
  status                   TEXT NOT NULL DEFAULT 'done',
  source                   TEXT NOT NULL DEFAULT 'local',
  matrix_event_id          TEXT,
  workspace_id             TEXT,
  task_id                  TEXT,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_room_created ON messages(room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_stream       ON messages(stream_session_id);
CREATE INDEX IF NOT EXISTS idx_messages_parent       ON messages(parent_stream_session_id);
CREATE INDEX IF NOT EXISTS idx_messages_task         ON messages(task_id);

CREATE TABLE IF NOT EXISTS message_events (
  id           TEXT PRIMARY KEY NOT NULL,
  message_id   TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  event_type   TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
  UNIQUE(message_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_events_msg_seq ON message_events(message_id, seq);
`.trim(),
  },
  {
    version: 18,
    sql: `
-- A 子系统：删除 agent_meta 表（已废弃，富元数据统一在 message_events）
DROP TABLE IF EXISTS agent_meta;
`.trim(),
  },
  {
    version: 19,
    sql: `
-- B 子系统：任务模型——tasks 表 + conflict_strategy + agent_definitions 扩展
-- 详见 docs/specs/2026-08-13-platform-redesign-overview.md
--
-- tasks 表是"双模型"的 Task 侧真相源：
--   - 用户在 IM 房间内 @ 一个 agent 时，IM dispatch 协议层把意图升级为 Task
--   - 调度器按 priority / scheduled_at 把 task 派发到执行 room
--   - agent 完成 task 后回写 status + actual_tokens + completed_at
--   - 25 字段覆盖：身份 / 来源（哪个房间哪条消息触发）/ 执行（哪个 agent 在哪个 room）/
--     调度（priority / 定时 / 重复 / 截止）/ D 子系统扩展（D 任务看板用）/
--     C 子系统扩展（C P2P 路由用 source_node_id）/ 时间戳

CREATE TABLE IF NOT EXISTS tasks (
  id                    TEXT PRIMARY KEY NOT NULL,
  workspace_id          TEXT NOT NULL,
  title                 TEXT NOT NULL,
  description           TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'draft',

  source_room_id        TEXT,
  source_message_id     TEXT,
  creator_user_id       TEXT NOT NULL,

  execution_room_id     TEXT,
  assignee_agent_id     TEXT,

  priority              INTEGER NOT NULL DEFAULT 0,
  scheduled_at          INTEGER,
  recurrence_rule       TEXT,
  deadline_at           INTEGER,

  queue_position        INTEGER,
  runtime_instance_id   TEXT,
  estimated_tokens      INTEGER,
  actual_tokens         INTEGER,
  tool_calls_used       INTEGER DEFAULT 0,
  error_message         TEXT,
  source_node_id        TEXT,

  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  started_at            INTEGER,
  completed_at          INTEGER,

  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

-- 索引：四类热查询路径
--   - workspace 列表 + 按 status 过滤（任务看板主视图）
--   - 按执行 room 找任务（dispatch 完成后查询子任务结果）
--   - 按 agent 查当前活跃任务（concurrency 控制 max_concurrent_tasks）
--   - 按 scheduled_at 找待调度任务（调度器轮询）
CREATE INDEX IF NOT EXISTS idx_tasks_ws_status ON tasks(workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_exec_room ON tasks(execution_room_id);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee  ON tasks(assignee_agent_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_scheduled ON tasks(scheduled_at) WHERE scheduled_at IS NOT NULL;

-- messages.task_id 已在 v17 加为普通列；SQLite 不支持 ALTER TABLE ADD CONSTRAINT，
-- 故此处用 trigger 模拟 ON DELETE SET NULL：删除 task 时把 messages.task_id 自动置 NULL，
-- 比 drop + recreate messages 表轻量得多（messages 是 A 子系统的核心表，重建风险大）。
CREATE TRIGGER IF NOT EXISTS messages_task_id_null_on_delete
  AFTER DELETE ON tasks
  FOR EACH ROW
  BEGIN
    UPDATE messages SET task_id = NULL WHERE task_id = OLD.id;
  END;

-- room_settings.conflict_strategy：当 agent 在已运行任务的房间里被 @ 时如何处理。
--   ask（默认）= 询问用户要不要中断旧任务；
--   queue      = 排队等旧任务完成；
--   preempt    = 直接中断旧任务接新任务；
--   reject     = 拒绝新任务。
ALTER TABLE room_settings ADD COLUMN conflict_strategy TEXT NOT NULL DEFAULT 'ask';

-- agent_definitions.max_concurrent_tasks：单个 agent 实例最多同时运行的任务数。
--   默认 1（v1.x 行为：每个 agent 同时只跑一个任务）；
--   C 子系统会让某些 agent 设更高值（如 dispatch router）。
ALTER TABLE agent_definitions ADD COLUMN max_concurrent_tasks INTEGER NOT NULL DEFAULT 1;

-- agent_definitions.default_conflict_strategy：与 room_settings.conflict_strategy 同语义，
-- 房间级未配置时继承 agent 定义。
ALTER TABLE agent_definitions ADD COLUMN default_conflict_strategy TEXT NOT NULL DEFAULT 'ask';
`.trim(),
  },
  {
    version: 21,
    sql: `
-- D 子系统：并发控制字段
-- 详见 docs/plans/2026-08-13-platform-redesign-d-task-board-concurrency.md Task D1
--
-- 1. global_settings 从 kv_store JSON 升为独立单行配置表
--    v1.4 当时只用 JSON blob 存唯一字段 maxToolCalls（key='global_settings' in kv_store）；
--    v2.0 D 子系统需要 SQL 级默认值 + 按字段查询/索引（并发控制器
--    SELECT max_concurrent_tasks FROM global_settings WHERE id=1）。
--    单行配置表：id 固定 1（CHECK 约束保证），新增列都是 NOT NULL DEFAULT，避免
--    并发控制器热路径做 NULL 判断。新代码从此表读，老代码（settings/crud.ts）继续
--    读 kv_store 不冲突——v21 暂不迁移老数据，预留 v2.x 把 maxToolCalls 也迁入。
-- 2. model_providers 加 max_rpm / max_tpm（限流字段）
--    v2 D 子系统由 ProviderTokenBucket（Task D2）按 provider 限流，limit 字段持久化到
--    model_providers 行（用户按 provider 一次性配置）。nullable = 未配置 = 不限流，
--    兼容 v1.x 的"无限制"默认行为。

CREATE TABLE IF NOT EXISTS global_settings (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  max_concurrent_tasks INTEGER NOT NULL DEFAULT 3,
  warm_pool_size       INTEGER NOT NULL DEFAULT 2,
  updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 插入默认行（id=1）。schema_migrations 保证 v21 只跑一次；防御编程，
-- INSERT OR IGNORE 让重复跑（理论上不会发生）不会因 PK 冲突炸掉。
INSERT OR IGNORE INTO global_settings (id, max_concurrent_tasks, warm_pool_size) VALUES (1, 3, 2);

ALTER TABLE model_providers ADD COLUMN max_rpm INTEGER;
ALTER TABLE model_providers ADD COLUMN max_tpm INTEGER;
`.trim(),
  },
  {
    version: 22,
    sql: `
-- task-driven runtime 切换：agent_definitions 加 task_driven 字段
-- 1 = task-driven（v2 默认，runtime 自动用 task-based loop）
-- 0 = v1 runtime-manager（fallback，留 v1 版本兼容老 agent）
-- 存量数据（老 builtin / 自定义 agent）默认 1：新建 agent 一律走 task-driven，
-- 老 agent 不主动改这个字段的行为，下一次手动启用 / 启动时由代码读该字段。
-- P1 起恒 1，列保留为历史兼容，v25+ schema 清理时可移除。
ALTER TABLE agent_definitions ADD COLUMN task_driven INTEGER NOT NULL DEFAULT 1;
`.trim(),
  },
  {
    version: 23,
    sql: `
-- ─── v23：2.0.0 P1 会话内核——sessions 取代 Matrix room ────────────────────
-- 设计依据 docs/specs/2026-08-23-v2.0.0-platform-refactor-design.md §5。
-- 全新开始（D5）：不做数据回填，仅 schema 变形。
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'task_execution')),
  settings_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_message_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id, last_message_at DESC);

CREATE TABLE IF NOT EXISTS session_members (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  assignment_id TEXT NOT NULL REFERENCES agent_assignments(instance_id) ON DELETE CASCADE,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, assignment_id)
);

ALTER TABLE messages RENAME COLUMN room_id TO session_id;
ALTER TABLE messages DROP COLUMN matrix_event_id;

ALTER TABLE tasks RENAME COLUMN execution_room_id TO execution_session_id;
ALTER TABLE tasks RENAME COLUMN source_room_id TO source_session_id;

ALTER TABLE agent_assignments RENAME COLUMN bot_matrix_user_id TO agent_user_id;

ALTER TABLE workspaces RENAME COLUMN team_room_id TO team_session_id;
ALTER TABLE workspaces DROP COLUMN matrix_space_id;

DROP TABLE IF EXISTS room_settings;
`.trim(),
  },
  {
    version: 24,
    sql: `
-- ─── v24：2.0.0 P2 供应商平台/模型列表 + 审计配额 + 默认模型 schema ──────────
-- 1. model_providers.platform：显式指定 LLM 协议平台（取代 baseUrl 启发式检测，
--    解决非标准域名的 Anthropic 兼容供应商误判问题）。
--    SQLite ALTER ADD COLUMN 支持 CHECK 约束；DEFAULT 'openai' 使既有行自动回填。
-- 2. provider_models：供应商的模型列表（用户手动维护 + 后续拉取 API 填充）。
--    双主键 (provider_id, model_id) 保证幂等；ON DELETE CASCADE 删供应商时级联清理。
-- 3. workspaces.audit_quota_mb：workspace 级审计日志容量上限（MB）。
--    NULL = 未配置，继承全局 GlobalSettings.auditQuotaMb（默认 100）。
ALTER TABLE model_providers ADD COLUMN platform TEXT NOT NULL DEFAULT 'openai'
  CHECK (platform IN ('openai', 'anthropic'));
CREATE TABLE IF NOT EXISTS provider_models (
  provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (provider_id, model_id)
);
ALTER TABLE workspaces ADD COLUMN audit_quota_mb INTEGER;
`.trim(),
  },
  {
    version: 25,
    sql: `
-- ─── v25：agent 概念模型更换（spec 2026-08-31 §3）─────────────────────────
-- 去编排：agent_assignments → workspace_agent_members（无 role/parent）
CREATE TABLE workspace_agent_members (
  instance_id         TEXT PRIMARY KEY NOT NULL,
  workspace_id        TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_definition_id TEXT NOT NULL REFERENCES agent_definitions(id) ON DELETE CASCADE,
  agent_user_id       TEXT NOT NULL,
  api_key_override    INTEGER NOT NULL DEFAULT 0,
  last_running        INTEGER NOT NULL DEFAULT 1,
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
-- 去重：同 ws 同 def 保留 created_at 最早一条（被删行的 session_members 级联清理）
DELETE FROM agent_assignments WHERE rowid NOT IN (
  SELECT MIN(rowid) FROM agent_assignments GROUP BY workspace_id, agent_definition_id
);
-- 防护：coordinator 指向被去重掉的行时先置 NULL（否则下方直拷 UPDATE 触发 FK 中止，
-- 且迁移 runner 逐句自动提交会让库停在半迁移态无法自愈重试）
UPDATE workspaces SET coordinator_instance_id = NULL
WHERE coordinator_instance_id IS NOT NULL
  AND coordinator_instance_id NOT IN (SELECT instance_id FROM agent_assignments);
INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id, api_key_override, last_running, created_at)
SELECT instance_id, workspace_id, agent_definition_id, agent_user_id, has_api_key_override, last_running, created_at
FROM agent_assignments;
CREATE UNIQUE INDEX idx_wam_unique ON workspace_agent_members(workspace_id, agent_definition_id);
CREATE INDEX idx_wam_agent ON workspace_agent_members(agent_definition_id);

-- 团队（§3.2）
CREATE TABLE teams (
  id                 TEXT PRIMARY KEY NOT NULL,
  workspace_id       TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name               TEXT NOT NULL,
  icon_emoji         TEXT NOT NULL DEFAULT '👥',
  leader_instance_id TEXT NOT NULL REFERENCES workspace_agent_members(instance_id) ON DELETE CASCADE,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE team_members (
  team_id     TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL REFERENCES workspace_agent_members(instance_id) ON DELETE CASCADE,
  added_at    INTEGER NOT NULL,
  PRIMARY KEY (team_id, instance_id)
);

-- sessions / session_members（§3.3；FK 改指需重建表）
ALTER TABLE sessions ADD COLUMN title_auto INTEGER NOT NULL DEFAULT 0;
CREATE TABLE session_members_v25 (
  session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  instance_id    TEXT NOT NULL REFERENCES workspace_agent_members(instance_id) ON DELETE CASCADE,
  is_leader      INTEGER NOT NULL DEFAULT 0,
  added_at       INTEGER NOT NULL,
  PRIMARY KEY (session_id, instance_id)
);
INSERT INTO session_members_v25 (session_id, instance_id, is_leader, added_at)
SELECT session_id, assignment_id, 0, added_at FROM session_members;
DROP TABLE session_members;
ALTER TABLE session_members_v25 RENAME TO session_members;

-- workspaces：默认会话 agent（coordinator 语义就近迁移）；协调/团队会话列退役。
-- 注意：coordinator_instance_id 与 workspaces 同表，不能写成 UPDATE ... SELECT 自表
-- 子查询（SQLite 不支持），同表列直拷用 SET 新列 = 旧列 形式。
ALTER TABLE workspaces ADD COLUMN default_agent_instance_id TEXT REFERENCES workspace_agent_members(instance_id);
UPDATE workspaces SET default_agent_instance_id = coordinator_instance_id;
ALTER TABLE workspaces DROP COLUMN coordinator_instance_id;
ALTER TABLE workspaces DROP COLUMN team_session_id;

-- agent_definitions 全局化（§3.4）。
-- SQLite DROP COLUMN 拒绝删除带索引的列，v12 建的 idx_agent_definitions_workspace
-- 必须先删（实验验证：不删则报 "error in index ... no such column"）。
DROP INDEX IF EXISTS idx_agent_definitions_workspace;
ALTER TABLE agent_definitions DROP COLUMN workspace_id;

DROP TABLE agent_assignments;
`.trim(),
  },
  {
    version: 26,
    sql: `
-- ─── v26：修复 v25 遗留债务——重建 agent_assignment_capabilities FK ──────────
-- v25 DROP agent_assignments 时未重建本表外键，assignment_id 悬挂引用已删表：
-- foreign_keys=ON 下任何 INSERT 即报 no such table: agent_assignments，
-- 生产写路径 agent:setMemberDeltas 必炸（T10 审查移交债务①）。
-- 修法与 v25 session_members 同款：新建表（FK 改指 workspace_agent_members）
-- + 搬运 + 换名。列清单/PK 与 v16 完全一致，生产读写代码零改动；
-- JOIN 搬运 = instance_id 引用失效的行按级联语义清理（不搬运）。
CREATE TABLE agent_assignment_capabilities_v26 (
  assignment_id   TEXT NOT NULL REFERENCES workspace_agent_members(instance_id) ON DELETE CASCADE,
  capability_type TEXT NOT NULL CHECK (capability_type IN ('tool','mcp','skill')),
  mode            TEXT NOT NULL CHECK (mode IN ('add','remove')),
  ref             TEXT NOT NULL,
  PRIMARY KEY (assignment_id, capability_type, mode, ref)
);
INSERT INTO agent_assignment_capabilities_v26 (assignment_id, capability_type, mode, ref)
SELECT c.assignment_id, c.capability_type, c.mode, c.ref
FROM agent_assignment_capabilities c
JOIN workspace_agent_members m ON m.instance_id = c.assignment_id;
DROP TABLE agent_assignment_capabilities;
ALTER TABLE agent_assignment_capabilities_v26 RENAME TO agent_assignment_capabilities;
`.trim(),
  },
  {
    version: 27,
    sql: `
      -- v2.2 三层记忆（spec 2026-09-03-v2.2-agent-memory-design §5）：
      -- scope 列分层（global/workspace/session）；session 级联删除；
      -- pinned=常驻注入；source 决定主权（user 条目 agent 工具只读）。
      CREATE TABLE memories (
        id            TEXT PRIMARY KEY,
        scope         TEXT NOT NULL,
        workspace_id  TEXT,
        session_id    TEXT,
        kind          TEXT NOT NULL,
        pinned        INTEGER NOT NULL DEFAULT 0,
        content       TEXT NOT NULL,
        tags          TEXT NOT NULL DEFAULT '[]',
        source        TEXT NOT NULL,
        source_detail TEXT,
        confidence    REAL NOT NULL DEFAULT 1.0,
        use_count     INTEGER NOT NULL DEFAULT 0,
        last_used_at  INTEGER,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL,
        CHECK (scope IN ('global','workspace','session')),
        CHECK (kind IN ('rule','preference','knowledge','summary')),
        CHECK (source IN ('user','agent','auto')),
        CHECK ((scope='global'     AND workspace_id IS NULL     AND session_id IS NULL)
            OR (scope='workspace'  AND workspace_id IS NOT NULL AND session_id IS NULL)
            OR (scope='session'    AND workspace_id IS NOT NULL AND session_id IS NOT NULL)),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_memories_ws      ON memories(workspace_id) WHERE scope IN ('workspace','session');
      CREATE INDEX idx_memories_session ON memories(session_id)   WHERE scope='session';
      CREATE INDEX idx_memories_pinned  ON memories(scope, workspace_id) WHERE pinned=1;

      -- 长会话压缩滚动摘要（覆盖式更新，covered_until 为增量压缩游标）
      CREATE TABLE session_summaries (
        session_id    TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        summary       TEXT NOT NULL,
        covered_until INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );

      -- FTS5 派生索引（external content 表；应用层双写，见 storage/memories/repo.ts）
      CREATE VIRTUAL TABLE memories_fts USING fts5(
        content, tags,
        content='memories', content_rowid='rowid',
        tokenize='unicode61'
      );
    `.trim(),
  },
  {
    version: 28,
    sql: `
-- ─── v28：回填 agent 消息最终正文（复制/导出契约修复） ──────────────────────
-- 根因：stream-relay 生命周期里 agent 消息 body 恒 ''（start 插空、text 只进
-- message_events、end 不回写）。显示侧靠 events 聚合正常，复制按钮与会话导出
-- 读 messages.body 双双踩空（粘贴空串 / 导出正文为空）。本迁移把历史空 body 行
-- 的最终正文从 text_delta 序列聚合回填；此后新流由 stream-relay 终态直接回写。
-- 仅覆盖 body='' 的行（幂等：修复后的新数据 body 非空，不受影响）。
-- 子查询 LIMIT -1 OFFSET 0 阻止 SQLite 查询扁平化，保证 group_concat 按 seq
-- 顺序拼接；json_valid 防御损坏行（按空增量跳过，不让迁移炸库）。
UPDATE messages SET body = COALESCE((
  SELECT group_concat(
    CASE WHEN json_valid(e.payload_json)
         THEN COALESCE(json_extract(e.payload_json, '$.delta'), '')
         ELSE '' END,
    '')
  FROM (SELECT payload_json FROM message_events
        WHERE message_id = messages.id AND event_type = 'text_delta'
        ORDER BY seq ASC LIMIT -1 OFFSET 0) e
), body)
WHERE body = '';
    `.trim(),
  },
  {
    version: 29,
    sql: `
-- ─── v29：任务执行运行时（委派目标三列 + 循环实例链）─────────────────────────
-- spec: docs/specs/2026-09-07-task-execution-runtime-design.md §4.1
-- 三目标互斥用 trigger 模拟 CHECK（SQLite 不支持 ALTER ADD CONSTRAINT，
-- 与 v17 messages.task_id trigger 先例同法）。
ALTER TABLE tasks ADD COLUMN target_team_id      TEXT;
ALTER TABLE tasks ADD COLUMN target_session_id   TEXT;
ALTER TABLE tasks ADD COLUMN recurrence_parent_id TEXT;

-- executor 放行查询：status + 优先级 + 计划时间（spec §5.1）
CREATE INDEX IF NOT EXISTS idx_tasks_admission ON tasks(status, priority DESC, scheduled_at);

CREATE TRIGGER trg_tasks_target_exclusive_insert
BEFORE INSERT ON tasks
BEGIN
  SELECT CASE WHEN
    ((NEW.assignee_agent_id IS NOT NULL) + (NEW.target_team_id IS NOT NULL)
     + (NEW.target_session_id IS NOT NULL)) > 1
  THEN RAISE(ABORT, '任务委派目标三列（agent/team/session）最多一个非空') END;
END;

CREATE TRIGGER trg_tasks_target_exclusive_update
BEFORE UPDATE ON tasks
BEGIN
  SELECT CASE WHEN
    ((NEW.assignee_agent_id IS NOT NULL) + (NEW.target_team_id IS NOT NULL)
     + (NEW.target_session_id IS NOT NULL)) > 1
  THEN RAISE(ABORT, '任务委派目标三列（agent/team/session）最多一个非空') END;
END;
    `.trim(),
  },
  {
    version: 30,
    sql: `
-- ─── v30：压缩改造（spec 2026-09-09）──────────────────────────────────────
-- 1. provider_models.context_window：用户手动覆盖的上下文窗口（token；NULL=未知，走内置目录）。
ALTER TABLE provider_models ADD COLUMN context_window INTEGER;
-- 2. session_compactions：会话压缩摘要（每会话单行 upsert；与 session_summaries 的
--    背景摘要语义分离——本表 covered_until 驱动历史收缩，extraction 语义不动）。
CREATE TABLE IF NOT EXISTS session_compactions (
  session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  covered_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
    `.trim(),
  },
  {
    version: 31,
    sql: `
-- ─── v31：供应商预设与思维模式（spec 2026-09-09-provider-presets）─────────────
-- 1. model_providers.preset_key：来源预设标识（选择器「已添加」徽标）；NULL=自定义
ALTER TABLE model_providers ADD COLUMN preset_key TEXT;
-- 2. provider_models.thinking_json：模型级思维配置默认；NULL=auto（不发参数）
ALTER TABLE provider_models ADD COLUMN thinking_json TEXT;
-- 3. agent_definitions.thinking_json：agent 级覆盖；NULL=继承模型级
ALTER TABLE agent_definitions ADD COLUMN thinking_json TEXT;
    `.trim(),
  },
  {
    // v2.3：builtin agent defaultTools 追加 apply_patch。SQL 住在独立模块
    // 032_v2.3_builtin_apply_patch.ts（仍是 TS 内联字符串常量，与本文件头部
    // 约定一致——不用 .sql 文件的原因见顶注），此处仅做 {version, sql} 注册。
    version: migration032.version,
    sql: migration032.up,
  },
  {
    // v2.5：变更账本 journal_entries 表。SQL 同样住在独立模块
    // 033_v2_5_change_journal.ts（TS 内联字符串常量，约定同上）。
    version: migration033.version,
    sql: migration033.up,
  },
  {
    // v2.7：McpBrowser workspace_settings 六列（spec 2026-09-11 §9）。SQL 住在
    // 独立模块 034_v2_7_browser_settings.ts（约定同上）。spec 写 v32，但 032/033
    // 已被 v2.3/v2.5 占用，实际版本 034（详见该模块头注）。
    version: migration034.version,
    sql: migration034.up,
  },
  {
    // v2.7：接管驻留等待与空闲自愈时长（spec 2026-09-14 §4.4）。SQL 住在独立模块
    // 035_v2_7_browser_takeover_wait.ts（约定同上）——ALTER TABLE ADD COLUMN 两列。
    version: migration035.version,
    sql: migration035.up,
  },
  {
    // v2.11：输入框上下文系统（spec 2026-09-16）——messages 加 context_json 列，
    // 存 MessageContext 序列化（metadata 级：skill slug / 文件路径）。SQL 住在独立模块
    // 036_v2_11_message_context.ts（约定同上）——ALTER TABLE ADD COLUMN 单 nullable 列，
    // 旧消息行自然兼容（NULL = 无上下文）。
    version: migration036.version,
    sql: migration036.sql,
  },
  {
    // v2.1：builtin agent defaultTools 追加 office 八工具（spec 2026-09-18 §8-3，
    // 沿用 v32 同步策略：json_insert '$[#]' 末尾追加 + NOT EXISTS 幂等守卫）。
    // SQL 住在独立模块 037_v2_1_office_tools_builtin.ts（约定同上）。
    version: migration037.version,
    sql: migration037.up,
  },
  {
    // P2：mcp_definitions 加 url/headers_json（远程 MCP，spec 2026-09-22 §4.2）。
    // SQL 住在独立模块 038_p2_mcp_remote_transport.ts（约定同 032-037）。
    version: migration038.version,
    sql: migration038.up,
  },
  {
    // P2.1：mcp_definitions 加 cwd（DXT/MCPB bundle 导入前置——stdio spawn 工作目录）。
    // SQL 住在独立模块 039_p21_mcp_bundle_cwd.ts（约定同 032-038）。
    version: migration039.version,
    sql: migration039.up,
  },
  {
    // P2.2：mcp_definitions 加 config_schema（Smithery 安装时表单元数据落库，
    // 供远程 MCP 配置编辑回填，Task 4）。SQL 住在独立模块 040_p22_mcp_config_schema.ts
    //（约定同 032-039）；down 是真 DROP COLUMN（模块内供测试直调，数组只接 .up）。
    version: migration040.version,
    sql: migration040.up,
  },
  {
    // message_events 结构事件部分索引（getMessages 事件裁剪查询支撑，
    // 2026-09-25 工作空间切换卡顿修复）。SQL 住在独立模块
    // 041_events_structural_partial_index.ts（约定同 032-040）。
    version: migration041.version,
    sql: migration041.up,
  },
  {
    // message_events thinking 增量部分索引（历史消息 thinking 异步补全：
    // thinkingPendingIds 判定 + fetchMessageEvents 补拉查询支撑，
    // 2026-09-25）。SQL 住在独立模块 042_events_thinking_partial_index.ts
    //（约定同 032-041）。
    version: migration042.version,
    sql: migration042.up,
  },
  {
    // message_compact_events 表（历史消息显示一致性 C 方案：终态写时压缩
    // 快照——连续 delta 游程合并、结构事件保留，交错顺序保真，2026-09-25）。
    // SQL 住在独立模块 043_message_compact_events.ts（约定同 032-042）。
    version: migration043.version,
    sql: migration043.up,
  },
  {
    // session_file_reads 表（Read-before-Edit 会话级持久化 + 内容指纹守门，
    // 2026-09-26）。SQL 住在独立模块 044_session_file_reads.ts（约定同 032-043）。
    version: migration044.version,
    sql: migration044.up,
  },
  {
    // provider_models 加 vision 列 + 旧库预设行回填（图片输入多模态
    // spec §3.3，2026-09-26）。SQL 住在独立模块 045_provider_models_vision.ts
    //（约定同 032-044）；内嵌预设对与 provider-presets 的一致性由
    // spawn-helpers-vision.test.ts 守卫。
    version: migration045.version,
    sql: migration045.up,
  },
  {
    // provider_models.vision 三态化（2026-09-26 图片识别 P0 修复）：列改
    // nullable、旧 0（列默认值≠用户意愿）归 NULL，能力解析回退预设表——
    // 修聚合商标题行误判「显式关」+ 预设翻转传导。SQL 住 046 模块（约定同上）。
    version: migration046.version,
    sql: migration046.up,
  },
  {
    // task_groups 表 + tasks 三新列（group_id / board_position / archived_at，
    // 任务看板重构 spec 2026-09-27 §2）。全部可空/带默认，老数据零处理。
    // SQL 住在独立模块 047_kanban_groups_archive.ts（约定同 032-046）。
    version: migration047.version,
    sql: migration047.sql,
  },
  {
    // journal_entries 会话级索引（变更回滚重构 spec 2026-09-28 §5.2——
    // journal:list scope sessionId 查询支撑）。SQL 住在独立模块
    // 048_journal_session_index.ts（约定同 032-047）。
    version: migration048.version,
    sql: migration048.up,
  },
  {
    // 任务起点扫描基线两表（未入账变更误归因根治，2026-09-29）：meta 行
    // （task_scan_baseline）+ 脏路径行（task_scan_baseline_path）。SQL 住
    // 在独立模块 049_task_scan_baseline.ts（约定同 032-048）。
    version: migration049.version,
    sql: migration049.up,
  },
  {
    // 看板顶置字段 + 手动排序退役（2026-09-30）：pinned_at 增列 +
    // board_position 删列（排序模型收敛为顶置组/创建时间倒序，详见
    // 050_task_pin_drop_board_position.ts 头注释）。
    version: migration050.version,
    sql: migration050.up,
  },
  {
    // 泳道语义重构（2026-09-30）：pending 退役转 draft + 补删 board_position
    // （050 上线事故：其 up 中 DROP 语句丢失且已按 ADD-only 应用，DROP 收敛
    // 到本迁移统一愈合。详见 051_lane_semantics_pending_to_draft.ts 头注释）。
    version: migration051.version,
    sql: migration051.up,
  },
  {
    // Tier 1 公共默认集加法回填（2026-09-30 工具分级 spec §4.5）：白名单
    // 强执行后存量 def 的 default_tools 并入 Tier 1（只加不减、幂等）。
    // SQL 住在独立模块 052_agent_tools_tier1_backfill.ts（约定同 032-051）。
    version: migration052.version,
    sql: migration052.sql,
  },
  {
    // 组⑤（走查 D13）：MCP 启停——enabled 列（禁用=定义保留、运行时切断）。
    // SQL 住在独立模块 053_mcp_enabled.ts（约定同 032-052）。
    version: migration053.version,
    sql: migration053.up,
  },
  {
    // 全局工具预算默认 10 → 50（软续期配套）：kv_store 里旧默认痕迹 10 升 50，
    // 显式自定义值不动。详见 054_global_tool_budget_default_50.ts 头注释。
    version: migration054.version,
    sql: migration054.up,
  },
  {
    // 供应商最近验证时刻（走查 D7）：NULL = 从未验证，UI「未验证」徽标依据。
    version: migration055.version,
    sql: migration055.up,
  },
  {
    // 存量 dispatch 回执行 / followup 追问行 sender='owner' → 'system'
    // （spec 2026-10-13 §5.7，双特征防误伤：task_id + 回执前缀 / parent_stream_session_id）。
    // SQL 住在独立模块 056_system_sender_flip.ts（约定同 032-055）。
    version: migration056.version,
    sql: migration056.up,
  },
  {
    // 插件系统 P1（spec 2026-10-15 §7.1）：plugins + plugin_enablements 两表
    // （机器级注册 + workspace 级启停，行缺失 = 启用）。SQL 住在独立模块
    // 057_plugin_registry.ts（约定同 032-056）。
    version: migration057.version,
    sql: migration057.up,
  },
  {
    // 插件系统 P2（spec 2026-10-15 §4.3）：tool_calls 审计溯源列（builtin/plugin）。
    version: migration058.version,
    sql: migration058.up,
  },
  {
    // 插件系统 P2（spec §10）：mcp_definitions 归属列（source='plugin' 行的卸载级联）
    version: migration059.version,
    sql: migration059.up,
  },
  {
    // 插件系统 P3（spec §5.4）：hook_calls 审计表 + tool_calls.pre_tool_use 决策列
    version: migration060.version,
    sql: migration060.up,
  },
  {
    // 工作空间维度 v1.1（spec §7.1）：agent 级工具门控（plugin:<id>/* 前缀 + 精确名模式串）
    version: migration061.version,
    sql: migration061.up,
  },
  {
    // 功能全面性规则（2026-10-17）：deltas 行模型扩 plugin_tool（成员级插件工具覆盖，
    // builtin 只读对象的管理通道）——CHECK 约束放宽需表重建，数据零丢失
    version: migration062.version,
    sql: migration062.up,
  },
  {
    // P2P/LSP 子系统移除（2026-10-20）：tasks.source_node_id DROP + messages 镜像行
    // 清理 + agent_definitions.default_tools lsp 休眠引用清理（spec remove-p2p-lsp）
    version: migration063.version,
    sql: migration063.up,
  },
  {
    // codegraph 引擎整合（2026-10-20 spec §5.2）：plugin_tool plugin:codegraph/* 门控
    // 行（整组+单工具）保守升级为 mcp server 级禁用（INSERT OR IGNORE 防主键冲突）
    version: migration064.version,
    sql: migration064.up,
  },
  {
    // D2 裁定存量回填：既有 plugin MCP × 既有工作空间 allocation 对齐（幂等）
    version: migration065.version,
    sql: migration065.up,
  },
  {
    // 插件作用域激活存量回填（spec 2026-10-21 §4）：全部 ws × plugin = enabled=1
    version: migration066.version,
    sql: migration066.up,
  },
  {
    // 会话体验优化（spec 2026-10-22 §3）：session_groups 表 + sessions
    // pinned_at/group_id/session_type 三列 + 存量 chat 行按成员数回填类型。
    version: migration067.version,
    sql: migration067.up,
  },
  {
    // 组色系统（预览 A rev2，spec 2026-10-22 §4.4）：session_groups 加 color 列，
    // 存量组按 (position, created_at, id) 序 6 色轮转回填。
    version: migration068.version,
    sql: migration068.up,
  },
  {
    // M2.1 Task 6（RM-M21-2/7）：tasks + routing_json/delegation_id 两列
    // （任务路由三选 + 委派 id 关联）+ workspace_mirror_registry 镜像登记表
    // （workspace.mirrored 广播累积，UNIQUE 三键覆盖 snapshot_id）。
    version: migration069.version,
    sql: migration069.up,
  },
  {
    // M3.3 任务编排与依赖（spec 2026-10-29 §2.1）：tasks + parent_task_id 列
    // （任务层级链）+ task_dependencies 依赖边表（复合主键 + 自环 CHECK + 双索引；
    // blocked 派生态不落列不加状态，读侧聚合派生）。
    version: migration070.version,
    sql: migration070.up,
  },
  {
    version: migration071.version,
    sql: migration071.up,
  },
  {
    // 平行模式（spec 2026-11-05 §4.2）：peer 组承接空间绑定本地权威表
    // （group_id → workspace_id——草稿落点/镜像 applyTo:'binding' 解析键）。
    version: migration072.version,
    sql: migration072.up,
  },
  {
    version: migration073.version,
    sql: migration073.sql,
  },
  {
    // Momo 默认持有全部内置工具（58 项）：存量 builtin + general-assistant 行
    // 的 default_tools 整列替换（052/073 只加不减的反例——Momo 以 catalog
    // 全集为准，旧引用一并清理）。SQL 住在独立模块 074_momo_all_builtin_tools.ts。
    version: migration074.version,
    sql: migration074.sql,
  },
  {
    // 设置优化（2026-11-09）：全局工具预算默认 50 → -1 无限——仅升旧默认
    // 痕迹（=50），显式自定义值不动（054 同款先例）。
    version: migration075.version,
    sql: migration075.up,
  },
  {
    // 设置优化（2026-11-09）：浏览器页面脚本执行默认开启——存量行 0 全翻 1
    // （0 大概率为旧默认烤入而非主动关闭，主动关闭者重关一次即可）。
    version: migration076.version,
    sql: migration076.up,
  },
  {
    // Momo 默认工具全集 58 → 64（spec 2026-11-09 资源创建）：资源创建六工具
    // 整列替换进存量 Momo 行（074 同式替换语义；新装库 no-op——迁移先于
    // 内置定义落库执行）。SQL 住在独立模块 077_momo_resource_creation_tools.ts。
    version: migration077.version,
    sql: migration077.sql,
  },
  {
    // Momo 默认工具全集 64 → 65（2026-11-10 验收迭代）：+list_models 模型清单
    // 查询（077 同式替换语义；新装库 no-op）。SQL 住在独立模块 078_momo_list_models_tool.ts。
    version: migration078.version,
    sql: migration078.sql,
  },
  {
    // 公共 OAuth 模块（spec 2026-11-10）：oauth_connections 元数据表 +
    // mcp_definitions 绑定两列（oauth_connection_id / oauth_env_var）。
    // 密文不落库表（access/refresh/client_secret 走 keychain 门面）。
    version: migration079.version,
    sql: migration079.sql,
  },
  {
    // Momo 默认工具全集 65 → 70（spec 2026-11-12 能力管理）：资源管理五工具
    // 整列替换进存量 Momo 行（074/077/078 同式替换语义；新装库 no-op——
    // 迁移先于内置定义落库执行）。SQL 住在独立模块 080_momo_capability_management_tools.ts。
    version: migration080.version,
    sql: migration080.sql,
  },
  {
    // 任务生命周期 v2（spec 2026-11-13 §5.5）：tasks 五列 / messages.meta_json /
    // task_runs / human_requests。SQL 住在独立模块 081_task_lifecycle_v2.ts。
    version: migration081.version,
    sql: migration081.up,
  },
  {
    // 任务生命周期 v2 回填（spec 2026-11-13 §5.5）：存量 in_progress/paused
    // 补 run #1 + current_run_id；origin='dispatch' 行 auto_accept=1。
    // SQL 住在独立模块 082_task_lifecycle_backfill.ts。
    version: migration082.version,
    sql: migration082.up,
  },
  {
    // Momo 默认工具全集 70 → 72（任务生命周期 v2 Task 14）：+request_human /
    // submit_task 整列替换进存量 Momo 行（074/077/078/080 同式替换语义；
    // 新装库 no-op——迁移先于内置定义落库执行）。SQL 住在独立模块
    // 083_momo_lifecycle_v2_tools.ts。
    version: migration083.version,
    sql: migration083.sql,
  },
  {
    // 循环任务链根（2026-11-19 归档聚合）：tasks.recurrence_chain_root +
    // 存量链 WITH RECURSIVE 回填。SQL 住在独立模块 084_recurrence_chain_root.ts。
    version: migration084.version,
    sql: migration084.up,
  },
  {
    // Momo 默认工具全集 72 → 62（git 工具域下线，2026-11-20 拍板）：−= git
    // 域 10 工具整列替换（git 全量操作改经 bash）；用户自建行残留 git_* ref
    // 由 capability-merger 静默丢弃，无需清洗。SQL 住在独立模块
    // 085_momo_git_tools_removal.ts。
    version: migration085.version,
    sql: migration085.sql,
  },
  {
    // task_runs 增 outcome 结局列（spec 2026-11-22-dispatch-scheduling §8，
    // 调度线性化 P1）：八值枚举（agent 声明类 + 系统判定类），徽标与泳道
    // 消费该列而非 errorMessage 字符串匹配；存量行 NULL。SQL 住在独立模块
    // 086_task_runs_outcome.ts。
    version: migration086.version,
    sql: migration086.up,
  },
  {
    // Momo 默认工具全集 62 → 65（P2 调度线性化，spec
    // 2026-11-22-dispatch-scheduling §5.2/§5.4）：+= request_adjudication
    // （Task 1 漏配迁移一并补齐）/ accept_task / reject_task 三工具整列替换。
    // SQL 住在独立模块 087_momo_acceptance_tools.ts。
    version: migration087.version,
    sql: migration087.sql,
  },
  {
    // 供应商派发并发上限（spec 2026-11-28-dispatch-provider-concurrency）：
    // model_providers + max_concurrency 列（NULL=未设置按默认 3，0=不限制）。
    // SQL 住在独立模块 088_model_providers_max_concurrency.ts（约定同 032-087）。
    version: migration088.version,
    sql: migration088.sql,
  },
  {
    // 存量派发链收口（派发链摘出任务看板 P1 设计稿 §6）：origin='dispatch' 且
    // status='submitted' 的遗留任务行一次性收口为 completed，其 run → accepted。
    // 写路径红线的唯一例外（一次性数据迁移，先例 082）。SQL 住在独立模块
    // 089_dispatch_chain_settle_submitted.ts（约定同 032-088）。
    version: migration089.version,
    sql: migration089.sql,
  },
  {
    // Momo 验收工具删除回填（派发链摘出任务看板 P2 设计稿 §5.3 / §6）：accept_task /
    // reject_task 从注册中心整体删除，内置 Momo 的 default_tools 整列替换为 63 项
    // 全集（087 的 65 项 − 两工具）。先例 074-087。SQL 住在独立模块
    // 090_momo_remove_acceptance_tools.ts（约定同 032-089）。
    version: migration090.version,
    sql: migration090.sql,
  },
  {
    // MCP OAuth 预注册客户端（spec 2026-11-30）两表各加一列：mcp_definitions.oauth_client_json
    // （设置块 JSON）+ oauth_connections.registered_redirect_uri（服务端登记的回调地址）。
    // SQL 住在独立模块 091_mcp_oauth_client_config.ts（约定同 032-090）。
    version: migration091.version,
    sql: migration091.sql,
  },
  {
    // provider_models 加 kind 列（模型用途类别 kind 能力位，2026-12-01）：
    // NULL=未决定走 resolve 链，值域 chat/embedding/rerank 由触发器闸门守
    // （SQLite ALTER 不能带 CHECK，先例 v29）。SQL 住在独立模块
    // 092_provider_models_kind.ts（约定同 032-091，up/down 可逆、数组只接 .up）。
    version: migration092.version,
    sql: migration092.up,
  },
  {
    // oauth_connections 加 client_origin 列（清空 Client ID 后不再复用预注册客户端，
    // 2026-12-01）：连接行记录客户端来源（'preregistered' / 'dynamic'），NULL =
    // 非 mcp 来源或升级前存量行（存量连接都来自动态注册，视为自动获得，不回填）。
    // SQL 住在独立模块 093_oauth_client_origin.ts（约定同 032-092）。
    version: migration093.version,
    sql: migration093.sql,
  },
  {
    // 团队附加能力（2026-12-01 团队作用域设计 §6）：team_capabilities 新表
    // （团队挂的技能 / MCP）+ sessions.team_id（会话团队归属，NULL = 基础作用域）。
    // SQL 住在独立模块 094_team_capabilities.ts（约定同 032-093）。
    version: migration094.version,
    sql: migration094.sql,
  },
  {
    // 技能分类（2026-12-04 技能库界面优化设计 §6.1）：skill_categories 新表
    // （用户显式设置的技能分类，键 = 来源 + slug；没设置过的技能不落行、读时派生）。
    // SQL 住在独立模块 095_skill_categories.ts（约定同 032-094）。
    version: migration095.version,
    sql: migration095.sql,
  },
  {
    // 模型供应商流空闲超时可配置（spec 2026-12-14-provider-stream-idle-timeout）：
    // model_providers + stream_idle_timeout_sec 列（NULL=未设置按默认 600 秒，
    // 0=不限制，30–3600=自定义秒数）。SQL 住在独立模块
    // 096_model_providers_stream_idle_timeout.ts（约定同 032-095）。
    version: migration096.version,
    sql: migration096.sql,
  },
  {
    // 成员级模型配置与会话临时模型（spec 2026-12-15-member-session-model-override §4）：
    // workspace_agent_members + model_provider_id / model_name / thinking_json 三列
    // （NULL=跟随定义）+ api_key_override_provider_id（覆盖密钥所属供应商；存量有覆盖
    // 密钥的成员回填到定义当前的供应商）；session_model_overrides 新表（会话临时模型，
    // 主键 session_id + instance_id，两个外键级联清理）。SQL 住在独立模块
    // 097_member_session_model_override.ts（约定同 032-096）。
    version: migration097.version,
    sql: migration097.sql,
  },
  {
    // Momo 技能包安装工具回填（技能包安装通道设计稿 §6.4，spec
    // 2026-12-22-skill-external-install-and-bundled-files）：agent 侧新增 install_skill，
    // 内置 Momo 的 default_tools 整列替换为 64 项全集（090 的 63 项 + install_skill，
    // 「资源创建」7 → 8）。先例 074-090。SQL 住在独立模块
    // 098_momo_install_skill_tool.ts（约定同 032-097）。
    version: migration098.version,
    sql: migration098.sql,
  },
  {
    // Momo 看板任务修改 / 取消工具回填（agent 修改与取消看板任务设计 §6，spec
    // 2026-12-24-agent-task-update-cancel-design）：agent 侧新增 update_task / cancel_task，
    // 内置 Momo 的 default_tools 整列替换为 66 项全集（098 的 64 项 + 两工具，
    // 插在 create_task 之后）。先例 074-098。SQL 住在独立模块
    // 099_momo_task_edit_tools.ts（约定同 032-098）。
    version: migration099.version,
    sql: migration099.sql,
  },
  {
    // 远端会话绑定表 / 归属登记表与 human_requests.remote_session_ref（远端会话 · 步 1）。
    // SQL 住在独立模块 100_session_remote_parity.ts（约定同 032-099）。
    version: migration100.version,
    sql: migration100.sql,
  },
];

export function loadMigrations(): Migration[] {
  return [...MIGRATIONS].sort((a, b) => a.version - b.version);
}

export function readMigrationSql(migration: Migration): string {
  return migration.sql;
}
