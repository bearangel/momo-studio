import { randomUUID } from 'node:crypto';
import { getDb } from '../../storage/db';
import type { PermissionEffect, PermissionGrant, PermissionResourceKind, PermissionRule, PermissionRulesDoc } from './types';
import { normalizePermissionMode } from './presets';

export const KV_USER_RULES = 'permission_rules_user_v1';
export const KV_LEGACY_MIGRATED = 'permission_legacy_migrated_v1';
const MAX_RULES = 500;
export const grantSessionKey = (id: string): string => `permission_grant_session_${id}`;
export const grantWorkspaceKey = (id: string): string => `permission_grant_workspace_${id}`;
export const projectTrustKey = (id: string): string => `permission_project_trust_v1_${id}`;
type Scope = 'session' | 'workspace';
const keyOf = (scope: Scope, id: string): string => scope === 'session' ? grantSessionKey(id) : grantWorkspaceKey(id);
function read(key: string): string | undefined { return (getDb().prepare('SELECT value FROM kv_store WHERE key = ?').get(key) as { value: string } | undefined)?.value; }
function write(key: string, value: string): void { getDb().prepare("INSERT INTO kv_store (key,value,updated_at) VALUES (?,?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')").run(key, value); }
function parse<T>(raw: string | undefined, fallback: T): T {
  if (raw === undefined) return fallback;
  try { return JSON.parse(raw) as T; } catch { console.warn('权限数据格式损坏'); return fallback; }
}
function rawGrants(scope: Scope, id: string): PermissionGrant[] {
  const value: unknown = parse(read(keyOf(scope, id)), []);
  if (!Array.isArray(value)) { console.warn('权限授权数据无效'); return []; }
  const grants = value.filter(validGrant);
  if (grants.length !== value.length) console.warn('权限授权包含无效条目');
  return grants;
}
function isRecord(v: unknown): v is Record<string, unknown> { return typeof v === 'object' && v !== null && !Array.isArray(v); }
function isEffect(v: unknown): v is PermissionEffect { return v === 'allow' || v === 'ask' || v === 'deny'; }
function validPattern(v: unknown): v is string { return typeof v === 'string' && v.trim().length > 0 && [...v].length <= 512 && !v.includes('\0'); }
function validGrant(v: unknown): v is PermissionGrant {
  if (!isRecord(v) || !validPattern(v.id) || typeof v.createdAt !== 'string' || !v.createdAt || v.effect !== 'allow' || !isRecord(v.resource)) return false;
  if (v.match !== undefined && v.match !== 'exact' && v.match !== 'subtree') return false;
  if (v.display !== undefined && typeof v.display !== 'string') return false;
  if (v.requestId !== undefined && typeof v.requestId !== 'string') return false;
  const r = v.resource;
  if (r.kind === 'file_read' || r.kind === 'file_write') return validPattern(r.path);
  if (r.kind === 'external_directory') return validPattern(r.path) && (r.op === undefined || r.op === 'read' || r.op === 'write');
  if (r.kind === 'command') return validPattern(r.command);
  if (r.kind === 'network') return validPattern(r.host) && (r.port === undefined || (typeof r.port === 'number' && Number.isInteger(r.port) && r.port >= 1 && r.port <= 65535));
  return r.kind === 'open_external';
}
function validRule(v: unknown): v is PermissionRule {
  if (!isRecord(v) || !isEffect(v.effect) || (v.id !== undefined && typeof v.id !== 'string')) return false;
  if (v.type === 'file') return (v.op === 'read' || v.op === 'write') && validPattern(v.path) && (v.match === undefined || v.match === 'exact' || v.match === 'subtree');
  if (v.type === 'external_directory') return validPattern(v.path) && (v.op === undefined || v.op === 'read' || v.op === 'write');
  if (v.type === 'command') return validPattern(v.prefix);
  if (v.type === 'network') return validPattern(v.host) && (v.port === undefined || (typeof v.port === 'number' && Number.isInteger(v.port) && v.port >= 1 && v.port <= 65535));
  return v.type === 'open_external';
}
function rawRules(): PermissionRulesDoc {
  const value: unknown = parse(read(KV_USER_RULES), { version: 1, rules: [] });
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.rules) || value.rules.length > MAX_RULES) { console.warn('权限规则文档无效'); return { version: 1, rules: [] }; }
  const rules = value.rules.filter(validRule);
  if (rules.length !== value.rules.length) console.warn('权限规则包含无效条目');
  const kinds: PermissionResourceKind[] = ['file_read', 'file_write', 'external_directory', 'command', 'network', 'open_external'];
  const defaults: Partial<Record<PermissionResourceKind, PermissionEffect>> = {};
  if (value.defaults !== undefined) {
    if (!isRecord(value.defaults)) console.warn('权限规则默认值无效');
    else for (const [key, effect] of Object.entries(value.defaults)) {
      const kind = kinds.find((k) => k === key);
      if (kind && isEffect(effect)) defaults[kind] = effect; else console.warn('权限规则默认值无效');
    }
  }
  return { version: 1, rules, ...(value.defaults === undefined ? {} : { defaults }) };
}
function sameGrant(a: PermissionGrant, b: Omit<PermissionGrant, 'id' | 'createdAt'>): boolean { return JSON.stringify(a.resource) === JSON.stringify(b.resource) && a.match === b.match; }
function addRaw(scope: Scope, id: string, grant: Omit<PermissionGrant, 'id' | 'createdAt'>): PermissionGrant {
  const grants = rawGrants(scope, id); const existing = grants.find((g) => sameGrant(g, grant));
  if (existing) return existing;
  const next = { ...grant, id: randomUUID(), createdAt: new Date().toISOString() };
  write(keyOf(scope, id), JSON.stringify([...grants, next])); return next;
}
function legacyGrants(scope: Scope, id: string): PermissionGrant[] {
  const prefix = scope === 'session' ? 'sandbox_write_grant_session_' : 'sandbox_write_grant_ws_';
  const dirs: unknown = parse(read(prefix + id), []);
  const result: PermissionGrant[] = Array.isArray(dirs) ? dirs.filter((d): d is string => typeof d === 'string').map((d) => ({ id: `legacy:${d}`, createdAt: '', effect: 'allow', resource: { kind: 'file_write', path: d }, match: 'subtree', display: d })) : [];
  if (scope === 'session' && read(`sandbox_open_grant_session_${id}`) === '1') result.push({ id: 'legacy:open', createdAt: '', effect: 'allow', resource: { kind: 'open_external' } });
  return result;
}
export function ensureLegacyPermissionMigration(): void {
  try {
    if (read(KV_LEGACY_MIGRATED) === '1') return;
    const db = getDb();
    db.transaction(() => {
      const rows = db.prepare("SELECT key FROM kv_store WHERE key LIKE 'sandbox_write_grant_session_%' OR key LIKE 'sandbox_write_grant_ws_%' OR key LIKE 'sandbox_open_grant_session_%'").all() as Array<{ key: string }>;
      for (const row of rows) {
        const prefixes: Array<[string, Scope]> = [['sandbox_write_grant_session_', 'session'], ['sandbox_write_grant_ws_', 'workspace'], ['sandbox_open_grant_session_', 'session']];
        const entry = prefixes.find(([prefix]) => row.key.startsWith(prefix)); if (!entry) continue;
        const id = row.key.slice(entry[0].length);
        for (const { id: _id, createdAt: _at, ...grant } of legacyGrants(entry[1], id)) addRaw(entry[1], id, grant);
      }
      const settings = parse<Record<string, unknown>>(read('global_settings'), {});
      if (settings.permissionMode === undefined) {
        settings.permissionMode = settings.sandboxWritePolicy === 'full-disk' ? 'broad' : 'workspace';
        write('global_settings', JSON.stringify(settings));
      }
      if (settings.sandboxOpenExternalPolicy === 'always') {
        const doc = rawRules();
        if (!doc.rules.some((r) => r.type === 'open_external' && r.effect === 'allow')) {
          if (doc.rules.length >= MAX_RULES) throw new Error('权限规则数量超过上限');
          write(KV_USER_RULES, JSON.stringify({ ...doc, rules: [...doc.rules, { id: randomUUID(), type: 'open_external', effect: 'allow' }] }));
        }
      }
      write(KV_LEGACY_MIGRATED, '1');
    }).immediate();
  } catch (error) { console.warn('旧权限迁移失败，将在下次重试', error); }
}
export function getPermissionMode(): 'read-only' | 'workspace' | 'broad' {
  ensureLegacyPermissionMigration();
  const settings = parse<Record<string, unknown>>(read('global_settings'), {});
  if (settings.permissionMode !== undefined) return normalizePermissionMode(settings.permissionMode);
  if (read(KV_LEGACY_MIGRATED) === '1') return 'workspace';
  return settings.sandboxWritePolicy === 'full-disk' ? 'broad' : 'workspace';
}
export function readUserRulesDoc(): PermissionRulesDoc {
  ensureLegacyPermissionMigration(); const doc = rawRules();
  if (read(KV_LEGACY_MIGRATED) !== '1' && parse<Record<string, unknown>>(read('global_settings'), {}).sandboxOpenExternalPolicy === 'always' && !doc.rules.some((r) => r.type === 'open_external' && r.effect === 'allow')) return { ...doc, rules: [...doc.rules, { type: 'open_external', effect: 'allow' }] };
  return doc;
}
export function appendUserRule(rule: PermissionRule): void {
  ensureLegacyPermissionMigration();
  getDb().transaction(() => {
    const doc = rawRules();
    if (!validRule(rule)) throw new Error('权限规则无效');
    if (doc.rules.length >= MAX_RULES) throw new Error('权限规则数量超过上限');
    write(KV_USER_RULES, JSON.stringify({ ...doc, rules: [...doc.rules, { ...rule, id: rule.id ?? randomUUID() }] }));
  }).immediate();
}
export function removeUserRuleById(id: string): boolean { const doc = readUserRulesDoc(); const rules = doc.rules.filter((r) => r.id !== id); if (rules.length === doc.rules.length) return false; write(KV_USER_RULES, JSON.stringify({ ...doc, rules })); return true; }
function list(scope: Scope, id: string): PermissionGrant[] {
  ensureLegacyPermissionMigration(); const result = rawGrants(scope, id);
  if (read(KV_LEGACY_MIGRATED) !== '1') for (const grant of legacyGrants(scope, id)) if (!result.some((g) => sameGrant(g, grant))) result.push(grant);
  return result;
}
export function listSessionGrants(id: string): PermissionGrant[] { return list('session', id); }
export function listWorkspaceGrants(id: string): PermissionGrant[] { return list('workspace', id); }
export function addPermissionGrant(scope: Scope, key: string, grant: Omit<PermissionGrant, 'id' | 'createdAt'>): PermissionGrant { ensureLegacyPermissionMigration(); return addRaw(scope, key, grant); }
export function revokePermissionGrant(scope: Scope, key: string, id: string): boolean {
  ensureLegacyPermissionMigration();
  if (read(KV_LEGACY_MIGRATED) !== '1') throw new Error('旧权限迁移未完成，无法安全撤销授权');
  const grants = rawGrants(scope, key);
  const rest = grants.filter((g) => g.id !== id);
  if (rest.length === grants.length) return false;
  // 写回 '[]'（既有 ipc.handlers 测试锁定空行写回口径，且旧键保留供回滚安全）；
  // 列表读取侧在 listAllPermissionGrants 过滤空组（D3）——不删除新键行。
  write(keyOf(scope, key), JSON.stringify(rest)); return true;
}
export function listAllPermissionGrants(): { sessions: Array<{ sessionId: string; grants: PermissionGrant[] }>; workspaces: Array<{ workspaceId: string; grants: PermissionGrant[] }>; rules: PermissionRule[] } {
  ensureLegacyPermissionMigration();
  const migrationPending = read(KV_LEGACY_MIGRATED) !== '1';
  const rows = getDb().prepare("SELECT key FROM kv_store WHERE key LIKE 'permission_grant_session_%' OR key LIKE 'permission_grant_workspace_%' OR key LIKE 'sandbox_write_grant_session_%' OR key LIKE 'sandbox_write_grant_ws_%' OR key LIKE 'sandbox_open_grant_session_%' ORDER BY updated_at DESC, key ASC").all() as Array<{ key: string }>;
  const sessions: Array<{ sessionId: string; grants: PermissionGrant[] }> = []; const workspaces: Array<{ workspaceId: string; grants: PermissionGrant[] }> = [];
  const seen = new Set<string>();
  const prefixes: Array<[string, Scope, boolean]> = [['permission_grant_session_', 'session', false], ['permission_grant_workspace_', 'workspace', false], ['sandbox_write_grant_session_', 'session', true], ['sandbox_open_grant_session_', 'session', true], ['sandbox_write_grant_ws_', 'workspace', true]];
  for (const row of rows) {
    const entry = prefixes.find(([prefix, , legacy]) => row.key.startsWith(prefix) && (!legacy || migrationPending));
    if (!entry) continue;
    const id = row.key.slice(entry[0].length); const identity = `${entry[1]}:${id}`;
    if (seen.has(identity)) continue;
    // D3：撤销最后一条授权后 kv 行保留为 '[]'（历史遗留空行同此）——空数组不得生成
    // 会话 / 工作空间空组；未命中非空授权前不占 seen，避免挡住同身份仍含授权的行。
    const grants = entry[1] === 'session' ? listSessionGrants(id) : listWorkspaceGrants(id);
    if (grants.length === 0) continue;
    seen.add(identity);
    if (entry[1] === 'session') sessions.push({ sessionId: id, grants });
    else workspaces.push({ workspaceId: id, grants });
  }
  return { sessions, workspaces, rules: readUserRulesDoc().rules };
}
let cleanupHook: ((sessionId: string) => void) | null = null;
let workspaceCleanupHook: ((workspaceId: string) => void) | null = null;
export function setPermissionSessionCleanupHook(fn: ((sessionId: string) => void) | null): void { cleanupHook = fn; }
export function setPermissionWorkspaceCleanupHook(fn: ((workspaceId: string) => void) | null): void { workspaceCleanupHook = fn; }
export function clearPermissionSessionData(sessionId: string): void { getDb().prepare('DELETE FROM kv_store WHERE key = ?').run(grantSessionKey(sessionId)); cleanupHook?.(sessionId); }
export function clearPermissionWorkspaceData(workspaceId: string): void { getDb().prepare('DELETE FROM kv_store WHERE key IN (?, ?)').run(grantWorkspaceKey(workspaceId), projectTrustKey(workspaceId)); workspaceCleanupHook?.(workspaceId); }
