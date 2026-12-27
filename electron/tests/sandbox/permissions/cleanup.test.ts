import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeDb, getDb, runMigrations } from '../../../src/main/storage/db';
import { addPermissionGrant, listSessionGrants, listWorkspaceGrants, projectTrustKey, setPermissionSessionCleanupHook, setPermissionWorkspaceCleanupHook } from '../../../src/main/sandbox/permissions/store';
import { clearSessionGrants, clearWorkspaceGrants } from '../../../src/main/sandbox/write-grant';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-cleanup-')); process.env.AP_USER_DATA_DIR = dir; runMigrations(); });
afterEach(() => { setPermissionSessionCleanupHook(null); setPermissionWorkspaceCleanupHook(null); closeDb(); delete process.env.AP_USER_DATA_DIR; fs.rmSync(dir, { recursive: true, force: true }); });
it('清理会话授权并通知挂钩，不影响其他会话', () => {
  const hook = vi.fn(); setPermissionSessionCleanupHook(hook);
  addPermissionGrant('session', 'a', { effect: 'allow', resource: { kind: 'open_external' } });
  addPermissionGrant('session', 'b', { effect: 'allow', resource: { kind: 'open_external' } });
  getDb().prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run('sandbox_open_grant_session_a', '1');
  clearSessionGrants('a');
  expect(listSessionGrants('a')).toEqual([]);
  expect(listSessionGrants('b')).toHaveLength(1);
  expect(hook).toHaveBeenCalledWith('a');
});
it('工作空间清理新旧授权与 v1 信任键，不影响其他空间', () => {
  expect(projectTrustKey('w')).toBe('permission_project_trust_v1_w');
  addPermissionGrant('workspace', 'w', { effect: 'allow', resource: { kind: 'open_external' } });
  addPermissionGrant('workspace', 'other', { effect: 'allow', resource: { kind: 'open_external' } });
  const db = getDb();
  for (const key of [projectTrustKey('w'), 'sandbox_write_grant_ws_w']) db.prepare('INSERT INTO kv_store (key,value) VALUES (?,?)').run(key, '[]');
  const hook = vi.fn();
  setPermissionWorkspaceCleanupHook(hook);
  clearWorkspaceGrants('w');
  expect(listWorkspaceGrants('w')).toEqual([]);
  expect(listWorkspaceGrants('other')).toHaveLength(1);
  expect(hook).toHaveBeenCalledWith('w');
  expect(db.prepare('SELECT key FROM kv_store WHERE key = ?').get(projectTrustKey('w'))).toBeUndefined();
});
