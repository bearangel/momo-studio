// electron/tests/sandbox/open-grant.test.ts
// 会话级「打开外部应用」授权存储（设计 2026-12-24 §5.1）：kv_store 键
// `sandbox_open_grant_session_<聊天会话 id>`，值 `'1'`，updated_at 记授权时间。
// 覆盖：空输入 / 未授权、授权与列表、重复授权幂等、清除、多会话降序与稳定次序、
//       重复授权刷新授权时间、脏值 fail-closed。
// （kv_store.updated_at 现行 schema 为 NOT NULL，无法正常造出 NULL 行；实现仍按
//   `updated_at ?? null` 防御性映射，签名保留 string | null。）
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearSessionOpenGrant, grantSessionOpen, isSessionOpenGranted, listSessionOpenGrants } from '../../src/main/sandbox/open-grant';
import { addPermissionGrant, listSessionGrants } from '../../src/main/sandbox/permissions/store';
import { consumeOnceOpenExternal, grantOnceOpenExternal, __resetPermissionServiceForTest } from '../../src/main/sandbox/permissions/service';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';

const tmpRoot = path.join(os.tmpdir(), `open-grant-test-${Date.now()}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});
afterEach(() => {
  __resetPermissionServiceForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('open-grant 会话级打开外部应用授权', () => {
  it('未授权：isSessionOpenGranted 为 false；null 也为 false（空输入专项）', () => {
    expect(isSessionOpenGranted('s-never')).toBe(false);
    expect(isSessionOpenGranted(null)).toBe(false);
    expect(isSessionOpenGranted('')).toBe(false);
    expect(listSessionOpenGrants()).toEqual([]);
  });

  it('授权后为 true；listSessionOpenGrants 返回该会话与授权时间；重复授权不产生第二条', () => {
    grantSessionOpen('s-1');
    expect(isSessionOpenGranted('s-1')).toBe(true);
    // null 不是通配符：即使库里有授权，null 仍为 false
    expect(isSessionOpenGranted(null)).toBe(false);

    const list = listSessionOpenGrants();
    expect(list).toHaveLength(1);
    expect(list[0]?.sessionId).toBe('s-1');
    expect(typeof list[0]?.grantedAt).toBe('string');

    // 授权时间记录在新授权条目中。
    const row = getDb()
      .prepare("SELECT value, updated_at FROM kv_store WHERE key = 'permission_grant_session_s-1'")
      .get() as { value: string; updated_at: string | null } | undefined;
    expect(JSON.parse(row?.value ?? '[]')).toMatchObject([{ effect: 'allow', resource: { kind: 'open_external' }, createdAt: list[0]?.grantedAt }]);

    // 重复授权：仍是一条（ON CONFLICT 更新，不是追加）
    grantSessionOpen('s-1');
    grantSessionOpen('s-1');
    const count = getDb()
      .prepare(
        "SELECT COUNT(*) AS c FROM kv_store WHERE key LIKE 'permission_grant_session_%'",
      )
      .get() as { c: number };
    expect(count.c).toBe(1);
    expect(listSessionOpenGrants()).toHaveLength(1);
    expect(isSessionOpenGranted('s-1')).toBe(true);
  });

  it('清除后为 false、列表为空；未授权会话清除不抛错', () => {
    grantSessionOpen('s-1');
    expect(isSessionOpenGranted('s-1')).toBe(true);

    clearSessionOpenGrant('s-1');
    expect(isSessionOpenGranted('s-1')).toBe(false);
    expect(listSessionOpenGrants()).toEqual([]);
    const count = getDb()
      .prepare("SELECT COUNT(*) AS c FROM kv_store WHERE key = 'sandbox_open_grant_session_s-1'")
      .get() as { c: number };
    expect(count.c).toBe(0);

    // 清除本来就不存在的授权：no-op 不抛错
    expect(() => clearSessionOpenGrant('s-never')).not.toThrow();
    expect(() => clearSessionOpenGrant('')).not.toThrow();
  });

  it('多个会话按授权时间降序（同一时刻按会话 id 升序，次序稳定）', () => {
    grantSessionOpen('s-old');
    grantSessionOpen('s-new');
    grantSessionOpen('s-mid');
    grantSessionOpen('s-tie-a');
    const db = getDb();
    const setTime = (sid: string, at: string) => {
      const key = `permission_grant_session_${sid}`;
      const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(key) as { value: string };
      const items = JSON.parse(row.value) as Array<{ createdAt: string }>;
      for (const item of items) item.createdAt = at;
      db.prepare('UPDATE kv_store SET value = ?, updated_at = ? WHERE key = ?').run(JSON.stringify(items), at, key);
    };
    setTime('s-old', '2026-12-24 10:00:00');
    setTime('s-new', '2026-12-24 12:00:00');
    setTime('s-mid', '2026-12-24 11:00:00');
    setTime('s-tie-a', '2026-12-24 12:00:00');

    expect(listSessionOpenGrants()).toEqual([
      { sessionId: 's-new', grantedAt: '2026-12-24 12:00:00' },
      { sessionId: 's-tie-a', grantedAt: '2026-12-24 12:00:00' },
      { sessionId: 's-mid', grantedAt: '2026-12-24 11:00:00' },
      { sessionId: 's-old', grantedAt: '2026-12-24 10:00:00' },
    ]);
  });

  it('重复授权保持首次授权时间与顺序', () => {
    grantSessionOpen('s-a');
    grantSessionOpen('s-b');
    grantSessionOpen('s-a');
    const db = getDb();
    db.prepare('UPDATE kv_store SET updated_at = ? WHERE key = ?').run(
      '2020-01-01 00:00:00',
      'permission_grant_session_s-a',
    );
    db.prepare('UPDATE kv_store SET updated_at = ? WHERE key = ?').run(
      '2021-01-01 00:00:00',
      'permission_grant_session_s-b',
    );
    // 刷新前：s-b 更新，排在前
    expect(listSessionOpenGrants().map((g) => g.sessionId)).toEqual(['s-b', 's-a']);

    const before = listSessionOpenGrants();
    grantSessionOpen('s-a');
    const list = listSessionOpenGrants();
    expect(list).toEqual(before);
  });

  it('脏值（非 \'1\'）按未授权处理、不进列表（fail-closed）', () => {
    getDb()
      .prepare("INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))")
      .run('sandbox_open_grant_session_s-bad', '0');
    expect(isSessionOpenGranted('s-bad')).toBe(false);
    expect(listSessionOpenGrants()).toEqual([]);
  });

  it('清除打开应用授权只移除 open_external，不误删同会话其他授权', () => {
    grantSessionOpen('s-mix');
    addPermissionGrant('session', 's-mix', {
      effect: 'allow',
      resource: { kind: 'file_write', path: '/tmp/x' },
      match: 'subtree',
    });
    expect(listSessionGrants('s-mix').map((g) => g.resource.kind).sort()).toEqual([
      'file_write',
      'open_external',
    ]);
    clearSessionOpenGrant('s-mix');
    expect(isSessionOpenGranted('s-mix')).toBe(false);
    const remaining = listSessionGrants('s-mix');
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.resource.kind).toBe('file_write');
  });

  it('清除会话打开应用授权同时作废 once 租约', () => {
    grantSessionOpen('s-lease');
    grantOnceOpenExternal('s-lease');
    clearSessionOpenGrant('s-lease');
    expect(consumeOnceOpenExternal('s-lease')).toBe(false);
    expect(isSessionOpenGranted('s-lease')).toBe(false);
  });
});
