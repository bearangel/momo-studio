// 旧写授权 API 适配统一权限存储；清理入口仍由会话与工作空间生命周期调用。
import os from 'node:os';
import { getDb } from '../storage/db';
import { expandToolchainDirs } from './toolchain-grant';
import { addPermissionGrant, clearPermissionSessionData, clearPermissionWorkspaceData, listAllPermissionGrants, listSessionGrants, listWorkspaceGrants as listWorkspacePermissionGrants, revokePermissionGrant } from './permissions/store';
import type { PermissionGrant } from './permissions/types';

type Scope = 'session' | 'workspace';
const grants = (scope: Scope, id: string): PermissionGrant[] => scope === 'session' ? listSessionGrants(id) : listWorkspacePermissionGrants(id);
function dirs(items: PermissionGrant[]): string[] { return items.flatMap((g) => g.resource.kind === 'file_write' && g.match !== 'exact' ? [g.resource.path] : []); }
export function grantWriteDirs(scope: Scope, key: string, paths: string[]): void {
  for (const dir of expandToolchainDirs(paths, os.homedir())) addPermissionGrant(scope, key, { effect: 'allow', resource: { kind: 'file_write', path: dir }, match: 'subtree', display: dir });
}
export function revokeWriteDir(scope: Scope, key: string, dir: string): void {
  for (const grant of grants(scope, key)) if (grant.resource.kind === 'file_write' && grant.resource.path === dir) revokePermissionGrant(scope, key, grant.id);
}
export function getGrantedDirs(sessionId: string | null, workspaceId: string | null): string[] {
  return [...new Set([...(sessionId === null ? [] : dirs(listSessionGrants(sessionId))), ...(workspaceId === null ? [] : dirs(listWorkspacePermissionGrants(workspaceId)))])];
}
export function listWorkspaceGrants(): Array<{ workspaceId: string; dirs: string[] }> {
  return listAllPermissionGrants().workspaces.map(({ workspaceId, grants }) => ({ workspaceId, dirs: dirs(grants) })).filter((item) => item.dirs.length > 0);
}
export function clearSessionGrants(sessionId: string): void {
  const db = getDb();
  db.prepare('DELETE FROM kv_store WHERE key IN (?, ?)').run(`sandbox_write_grant_session_${sessionId}`, `sandbox_open_grant_session_${sessionId}`);
  clearPermissionSessionData(sessionId);
}
export function clearWorkspaceGrants(workspaceId: string): void {
  getDb().prepare('DELETE FROM kv_store WHERE key = ?').run(`sandbox_write_grant_ws_${workspaceId}`);
  clearPermissionWorkspaceData(workspaceId);
}
export function __clearWriteGrantsForTest(): void {
  getDb().prepare("DELETE FROM kv_store WHERE key LIKE 'sandbox_write_grant_%' OR key LIKE 'permission_grant_%' OR key = 'permission_legacy_migrated_v1'").run();
}
