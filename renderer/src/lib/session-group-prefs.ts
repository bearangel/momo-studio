// renderer/src/lib/session-group-prefs.ts
//
// 会话分组折叠态的本地持久化键（spec 2026-10-22-session-ux-enhancements-design §4.4）：
// 按工作空间隔离的 localStorage 键 `momo.sessionGroups.collapsed.<workspaceId>`，值 =
// 折叠中的组 id 集（JSON 数组）；「待处理」分区复用同一把键，哨兵 id 住在 RoomList。
//
// 键的唯一真相源：RoomList 的读写都经 sessionGroupsCollapsedKey——键名一个字节都不能动，
// 存量用户已落盘的折叠态靠它认出来（RoomList.test.tsx 用字面键名锁着读写两侧）。
// 删除工作空间成功后由 `workspace.store.remove` 调 clearSessionGroupCollapsedPrefs 清掉
// （设计 docs/specs/2026-12-19-workspace-delete-teardown-design.md §5.7 / 附录 C9）。
// 零依赖叶子模块：只被 RoomList 与 workspace.store 引入。

/** 折叠态持久化键：按工作空间隔离（值 = 折叠中的组 id 集，JSON 数组） */
export function sessionGroupsCollapsedKey(workspaceId: string): string {
  return `momo.sessionGroups.collapsed.${workspaceId}`;
}

/**
 * 清掉指定工作空间的折叠态键（工作空间删除成功后由 `workspace.store.remove` 调用）。
 * 尽力而为：键不存在时本就是 no-op；localStorage 不可用时只留痕、不向上抛——偏好清理
 * 发生在删除已经成功之后，不能把它报成一次失败的删除（与另两把键的清理函数同款）。
 */
export function clearSessionGroupCollapsedPrefs(workspaceId: string): void {
  const key = sessionGroupsCollapsedKey(workspaceId);
  try {
    localStorage.removeItem(key);
  } catch (error) {
    // localStorage 不可用（隐私模式 / 安全上下文拒绝）：孤儿偏好键无害，留痕、不向上抛
    console.warn('清理工作空间本地偏好失败', { workspaceId, key, error });
  }
}
