// electron/src/main/storage/migrations/087_momo_acceptance_tools.ts
// Momo（builtin slug='general-assistant'）default_tools 全集回填升级：62 → 65。
//
// 背景（P2 调度线性化，spec 2026-11-22-dispatch-scheduling §5.2/§5.4）：
// agent 工具面新增 request_adjudication（裁决请求——子 agent 对队长）、
// accept_task / reject_task（验收通过/打回——队长侧验收裁决）。Task 1 落
// request_adjudication 时漏配迁移（074/083/085 冻结名单测试红），本迁移一并
// 补齐三工具。按 074/077/078/080/083/085 同式做「整列替换」（Momo 语义为
// 替换而非只加不减——以 catalog 全集为唯一真相源）。
//
// forward-only：085 的 SQL 与冻结名单（62 项）已不可变；本文件同样一次写定，
// 未来工具集再扩容时按先例追加新迁移 + 更新 074 系测试用例指向与冻结名单。
//
// 一致性：冻结名单与 catalog.ts 的 ALL_BUILTIN_TOOLS 由 074 系测试共同守护
// （排序后严格相等）；这里刻意不 import catalog——迁移 SQL 必须自包含纯字符串。
import type { Migration } from './index';

/** Momo 默认工具全集（65 个 = 085 的 62 个 + 裁决/验收三工具，顺序即落库顺序，供测试 import 断言）。 */
export const MOMO_P2_ALL_BUILTIN_TOOL_REFS = [
  // 文件（9）
  'read_file', 'write_file', 'list_files', 'edit_file', 'mkdir', 'rm', 'mv', 'exists', 'apply_patch',
  // 搜索（2）
  'grep', 'glob',
  // Shell / 进程（4）——git 操作经 bash（git 工具域 2026-11-20 下线）
  'bash', 'process_list', 'process_keep', 'process_kill',
  // Web / Todo / 委派（3）
  'webfetch', 'todowrite', 'list_delegation_targets',
  // 任务（14）
  'read_task', 'read_task_history', 'read_task_progress', 'create_task', 'request_human',
  'request_adjudication', 'submit_task', 'complete_task', 'fail_task', 'accept_task',
  'reject_task', 'list_tasks', 'list_task_groups', 'list_workgroups',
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
  // 资源创建（7）
  'resource_list', 'create_agent', 'add_agent_member', 'create_skill', 'create_mcp', 'create_team', 'list_models',
  // 资源管理（5）
  'describe_agent', 'update_agent_capabilities', 'update_agent_profile', 'update_skill', 'update_mcp',
] as const;

/** 预计算 JSON：SQL 单引号字面量内可安全包含 JSON 的双引号（工具名无单引号）。 */
const TOOLS_JSON = JSON.stringify([...MOMO_P2_ALL_BUILTIN_TOOL_REFS]);

export const migration087: Migration = {
  version: 87,
  sql: `
-- Momo 裁决/验收三工具整列替换回填（只命中 builtin + general-assistant）
-- 085 升级版：62 项 → 65 项（+= request_adjudication / accept_task / reject_task）。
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
