// renderer/src/lib/tool-companions.ts
//
// 工具伴随关系（零依赖叶子模块）。两个消费方共用这一份事实，不要各写一份：
//   - components/agent/capability-panel-model.ts（勾选列表的「合并行」：行 / 计数 / 搜索按一行算）
//   - lib/capability-helpers.ts 的 deriveOverrideMarkers（例外标记按宿主名算）
//
// 为什么是 lib 下的零依赖叶子：capability-helpers.ts 被 electron 测试跨 workspace 导入
// （electron/tests/agent/resource-ops-delta-parity.test.ts——纯 TS、无 DOM 的编译程序），
// 它的 import 图必须停在叶子上；若反过来从这里依赖 components/agent/capability-panel-model，
// 会经类型 import 牵进 useToolCatalog（hook 模块）→ ipc/client（用到 DOM 的 window），
// electron 的 typecheck（tsc -p tsconfig.test.json）当场报 TS2352（2026-12-03 Task 6 实录）。

/**
 * 勾选列表的「合并行」：键工具在列表里代表自己 + 伴随工具，伴随工具不单列一行
 * （派发链摘出任务看板 P2）：「在看板上建任务」必带「可派发成员」——建任务时要能列出
 * 可指派的对象，两者在用户眼里是一件事。组内计数按可见行数计。
 */
export const ROW_COMPANIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ['create_task', ['list_delegation_targets']],
]);
/** 只作伴随、不单列一行的工具 */
const COMPANION_ONLY: ReadonlySet<string> = new Set([...ROW_COMPANIONS.values()].flat());

/** 一行代表的全部工具名（键工具 + 伴随工具） */
export function rowToolNames(tool: string): string[] {
  return [tool, ...(ROW_COMPANIONS.get(tool) ?? [])];
}

/** 该工具是否只作伴随（不单列一行，随宿主行勾 / 取消 / 计数） */
export function isCompanionOnly(tool: string): boolean {
  return COMPANION_ONLY.has(tool);
}
