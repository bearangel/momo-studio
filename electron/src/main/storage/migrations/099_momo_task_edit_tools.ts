// electron/src/main/storage/migrations/099_momo_task_edit_tools.ts
// Momo（builtin slug='general-assistant'）default_tools 全集回填升级：64 → 66。
//
// 背景（agent 修改与取消看板任务，spec
// docs/specs/2026-12-24-agent-task-update-cancel-design.md §6）：agent 侧新增
// update_task（修改已有看板任务：改派 / 改字段 / 入队）与 cancel_task（取消已有看板任务）。
// 内置 Momo 按 074/077/078/080/083/085/087/090/098 同式做「整列替换」（Momo 语义为
// 替换而非只加不减——以 catalog 全集为唯一真相源）。
//
// forward-only：098 的 SQL 与冻结名单（64 项）已不可变；本文件同样一次写定，
// 未来工具集再变时按先例追加新迁移 + 更新 074 系测试的末位哨兵指向。
//
// 一致性：冻结名单与 catalog.ts 的 ALL_BUILTIN_TOOLS 由 074 系测试共同守护
// （排序后严格相等 + 顺序一致）；这里刻意不 import catalog——迁移 SQL 必须自包含纯字符串。
import type { Migration } from './index';

/** Momo 默认工具全集（66 个 = 098 的 64 个 + update_task、cancel_task〔插在 create_task 之后〕，顺序即落库顺序，供测试 import 断言）。 */
export const MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS = [
  // 文件（9）
  'read_file', 'write_file', 'list_files', 'edit_file', 'mkdir', 'rm', 'mv', 'exists', 'apply_patch',
  // 搜索（2）
  'grep', 'glob',
  // Shell / 进程（4）——git 操作经 bash（git 工具域 2026-11-20 下线）
  'bash', 'process_list', 'process_keep', 'process_kill',
  // Web / Todo / 委派（3）
  'webfetch', 'todowrite', 'list_delegation_targets',
  // 任务（14）——update_task / cancel_task 改 / 取消已有看板任务（2026-12-24）；
  // accept_task / reject_task 删除（验收只属于用户任务，由验收卡承接）
  'read_task', 'read_task_history', 'read_task_progress', 'create_task',
  'update_task', 'cancel_task', 'request_human',
  'request_adjudication', 'submit_task', 'complete_task', 'fail_task',
  'list_tasks', 'list_task_groups', 'list_workgroups',
  // 记忆（4）
  'memory_save', 'memory_search', 'memory_get', 'memory_forget',
  // 浏览器（12）
  'browser_navigate', 'browser_snapshot', 'browser_screenshot', 'browser_click', 'browser_type',
  'browser_press_key', 'browser_hover', 'browser_scroll', 'browser_evaluate',
  'browser_console_messages', 'browser_tabs', 'browser_close',
  // Office（3）
  'office_read', 'office_read_cells', 'office_copy',
  // 会话（2）
  'list_sessions', 'read_session',
  // 资源创建（8）——install_skill 装现成的技能包，create_skill 起草新技能
  'resource_list', 'create_agent', 'add_agent_member', 'create_skill', 'install_skill', 'create_mcp', 'create_team', 'list_models',
  // 资源管理（5）
  'describe_agent', 'update_agent_capabilities', 'update_agent_profile', 'update_skill', 'update_mcp',
] as const;

/** 预计算 JSON：SQL 单引号字面量内可安全包含 JSON 的双引号（工具名无单引号）。 */
const TOOLS_JSON = JSON.stringify([...MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS]);

export const migration099: Migration = {
  version: 99,
  sql: `
-- Momo 看板任务修改 / 取消工具回填整列替换（只命中 builtin + general-assistant）
-- 098 升级版：64 项 → 66 项（+ update_task / cancel_task，看板任务修改与取消）。
-- 同替换语义——catalog 全集为唯一真相源，旧引用不保留。幂等：无条件重算同一
-- 数组，重复执行结果不变。新装库此迁移为无害 no-op（迁移先于内置定义落库执行，
-- 命中 0 行）。
UPDATE agent_definitions
SET default_tools = (
  SELECT json_group_array(json_object('kind', 'builtin', 'ref', value))
  FROM json_each('${TOOLS_JSON}')
)
WHERE source = 'builtin' AND slug = 'general-assistant'
`,
};
