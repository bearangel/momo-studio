// 打开外部应用的有效态统一经过权限规则求值。
import os from 'node:os';
import { evaluatePermission } from './permissions/rules';
import { getPermissionMode, listSessionGrants, listWorkspaceGrants, readUserRulesDoc } from './permissions/store';

export function evaluateOpenExternal(sessionId: string | null, workspaceId: string | null = null) {
  try {
    return evaluatePermission({ resource: { kind: 'open_external' }, preset: getPermissionMode(), home: os.homedir(), sessionGrants: sessionId ? listSessionGrants(sessionId) : [], workspaceGrants: workspaceId ? listWorkspaceGrants(workspaceId) : [], userRules: readUserRulesDoc() });
  } catch {
    return { effect: 'deny' as const, reason: 'deny' as const };
  }
}
export function isOpenExternalAllowed(sessionId: string | null, workspaceId: string | null = null): boolean {
  return evaluateOpenExternal(sessionId, workspaceId).effect === 'allow';
}
