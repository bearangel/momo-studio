import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeDb, getDb, runMigrations } from '../../../src/main/storage/db';
import { ensureLegacyPermissionMigration, getPermissionMode, listSessionGrants, listWorkspaceGrants, listAllPermissionGrants, readUserRulesDoc, revokePermissionGrant, KV_LEGACY_MIGRATED } from '../../../src/main/sandbox/permissions/store';
import { getGrantedDirs } from '../../../src/main/sandbox/write-grant';

let dir: string;
let previousHome: string | undefined;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-store-')); previousHome = process.env.HOME; process.env.HOME = dir; process.env.AP_USER_DATA_DIR = dir; runMigrations(); });
afterEach(() => { closeDb(); if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; delete process.env.AP_USER_DATA_DIR; fs.rmSync(dir, { recursive: true, force: true }); });
it('迁移后撤销不再从旧键复活', () => {
  const db = getDb();
  db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run('sandbox_write_grant_session_s', JSON.stringify(['/tmp/legacy']));
  db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run('global_settings', JSON.stringify({ sandboxWritePolicy: 'full-disk' }));
  ensureLegacyPermissionMigration();
  expect(getPermissionMode()).toBe('broad');
  expect(db.prepare('SELECT value FROM kv_store WHERE key = ?').get(KV_LEGACY_MIGRATED)).toEqual({ value: '1' });
  const grants = listSessionGrants('s');
  expect(grants).toHaveLength(1);
  const first = grants[0];
  if (!first) throw new Error('迁移授权缺失');
  revokePermissionGrant('session', 's', first.id);
  expect(getGrantedDirs('s', null)).toEqual([]);
  expect(db.prepare('SELECT value FROM kv_store WHERE key = ?').get('sandbox_write_grant_session_s')).toBeDefined();
});
it('迁移失败时不置标记，旧授权仍可列出，恢复后重试', () => {
  const db = getDb();
  db.prepare('INSERT INTO kv_store (key,value) VALUES (?,?)').run('sandbox_write_grant_ws_w', JSON.stringify(['/tmp/old']));
  db.exec("CREATE TRIGGER fail_permission_migration BEFORE INSERT ON kv_store WHEN NEW.key = 'permission_legacy_migrated_v1' BEGIN SELECT RAISE(ABORT, 'failed'); END");
  expect(() => ensureLegacyPermissionMigration()).not.toThrow();
  expect(db.prepare('SELECT value FROM kv_store WHERE key=?').get(KV_LEGACY_MIGRATED)).toBeUndefined();
  expect(listWorkspaceGrants('w')).toHaveLength(1);
  expect(listAllPermissionGrants().workspaces.map((x) => x.workspaceId)).toContain('w');
  db.exec('DROP TRIGGER fail_permission_migration');
  ensureLegacyPermissionMigration();
  expect(listWorkspaceGrants('w')).toHaveLength(1);
  expect(db.prepare('SELECT value FROM kv_store WHERE key=?').get(KV_LEGACY_MIGRATED)).toEqual({ value: '1' });
});
it('迁移失败时撤销不报告成功，恢复后可撤销且不会复活', () => {
  const db = getDb();
  db.prepare('INSERT INTO kv_store (key,value) VALUES (?,?)').run('sandbox_write_grant_ws_w', JSON.stringify(['/tmp/old']));
  db.exec("CREATE TRIGGER fail_permission_migration BEFORE INSERT ON kv_store WHEN NEW.key = 'permission_legacy_migrated_v1' BEGIN SELECT RAISE(ABORT, 'failed'); END");
  const old = listWorkspaceGrants('w')[0];
  if (!old) throw new Error('旧授权缺失');
  expect(() => revokePermissionGrant('workspace', 'w', old.id)).toThrow();
  db.exec('DROP TRIGGER fail_permission_migration');
  const migrated = listWorkspaceGrants('w')[0];
  if (!migrated) throw new Error('迁移授权缺失');
  expect(revokePermissionGrant('workspace', 'w', migrated.id)).toBe(true);
  expect(listWorkspaceGrants('w')).toEqual([]);
});
it('损坏的授权条目不被视为有效授权', () => {
  ensureLegacyPermissionMigration();
  const items = [
    { id: '1', effect: 'allow', resource: { kind: 'open_external' } },
    { id: '2', createdAt: '2026-01-01', effect: 'allow', resource: { kind: 'file_write' } },
    { id: '3', createdAt: '2026-01-01', effect: 'allow', resource: { kind: 'unknown' } },
  ];
  getDb().prepare('INSERT INTO kv_store (key,value) VALUES (?,?)').run('permission_grant_session_bad', JSON.stringify(items));
  expect(listSessionGrants('bad')).toEqual([]);
});
it('坏文档内非法规则与默认值不参与求值', () => {
  const db = getDb();
  db.prepare('INSERT INTO kv_store (key,value) VALUES (?,?)').run('permission_rules_user_v1', JSON.stringify({ version: 1, rules: [null, { type: 'command', prefix: '', effect: 'allow' }, { type: 'open_external', effect: 'allow' }, { type: 'x', effect: 'deny' }], defaults: { command: 'bad', network: 'deny', bogus: 'allow' } }));
  expect(readUserRulesDoc()).toMatchObject({ version: 1, rules: [{ type: 'open_external', effect: 'allow' }], defaults: { network: 'deny' } });
});
it('迁移旧会话、工作空间与打开应用，标记后忽略新旧数据变动', () => {
  const db = getDb();
  const put = db.prepare('INSERT INTO kv_store (key,value) VALUES (?,?)');
  put.run('sandbox_write_grant_session_s', JSON.stringify(['/tmp/s']));
  put.run('sandbox_write_grant_ws_w', JSON.stringify(['/tmp/w']));
  put.run('sandbox_open_grant_session_s', '1');
  put.run('global_settings', JSON.stringify({ sandboxOpenExternalPolicy: 'always' }));
  ensureLegacyPermissionMigration();
  expect(listSessionGrants('s').map((g) => g.resource.kind).sort()).toEqual(['file_write', 'open_external']);
  expect(listWorkspaceGrants('w')).toHaveLength(1);
  expect(readUserRulesDoc().rules).toContainEqual(expect.objectContaining({ type: 'open_external', effect: 'allow' }));
  put.run('sandbox_write_grant_session_later', JSON.stringify(['/tmp/later']));
  ensureLegacyPermissionMigration();
  expect(listSessionGrants('later')).toEqual([]);
});
it('模式优先级：新值优先，非法新值回落 workspace', () => {
  const db = getDb();
  const put = db.prepare("INSERT OR REPLACE INTO kv_store (key,value) VALUES ('global_settings',?)");
  for (const [value, expected] of [[{}, 'workspace'], [{ sandboxWritePolicy: 'confined' }, 'workspace'], [{ sandboxWritePolicy: 'full-disk' }, 'broad'], [{ sandboxWritePolicy: 'full-disk', permissionMode: 'read-only' }, 'read-only'], [{ sandboxWritePolicy: 'full-disk', permissionMode: 'bad' }, 'workspace']] as const) {
    put.run(JSON.stringify(value)); expect(getPermissionMode()).toBe(expected);
  }
});
