// 旧打开应用授权 API 适配统一权限存储。
import { getDb } from '../storage/db';
import { addPermissionGrant, listAllPermissionGrants, listSessionGrants, revokePermissionGrant } from './permissions/store';
import { clearOnceOpenExternal } from './permissions/service';

export function isSessionOpenGranted(sessionId: string | null): boolean {
  return !!sessionId && listSessionGrants(sessionId).some((grant) => grant.resource.kind === 'open_external');
}
export function grantSessionOpen(sessionId: string): void {
  addPermissionGrant('session', sessionId, { effect: 'allow', resource: { kind: 'open_external' } });
}
export function clearSessionOpenGrant(sessionId: string): void {
  for (const grant of listSessionGrants(sessionId)) if (grant.resource.kind === 'open_external') revokePermissionGrant('session', sessionId, grant.id);
  clearOnceOpenExternal(sessionId);
  getDb().prepare('DELETE FROM kv_store WHERE key = ?').run(`sandbox_open_grant_session_${sessionId}`);
}
export function listSessionOpenGrants(): Array<{ sessionId: string; grantedAt: string | null }> {
  return listAllPermissionGrants().sessions.flatMap(({ sessionId, grants }) => {
    const dates = grants.filter((g) => g.resource.kind === 'open_external').map((g) => g.createdAt).sort();
    return dates.length ? [{ sessionId, grantedAt: dates[0] || null }] : [];
  });
}
