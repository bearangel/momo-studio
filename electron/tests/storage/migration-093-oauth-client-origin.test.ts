// electron/tests/storage/migration-093-oauth-client-origin.test.ts
//
// 迁移 093 专项（oauth_connections + client_origin，清空 Client ID 后不再复用预注册
// 客户端）：锁什么：
//   - 093 已注册进 MIGRATIONS：version=93（末位哨兵已随 096 移交）、链升序完整
//   - 092 终态库上的存量行升级后 client_origin 为 NULL（旧行零回填——升级前的连接
//     都来自动态注册，NULL 即「自动获得」；store 的插入缺省路径测不出这一点，
//     必须在迁移层裸 SQL 造存量行验证）
//   - oauth_connections 有新列
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import type { Database as DB } from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMigrations } from '../../src/main/storage/migrations';

function applyUpTo(db: DB, version: number): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  const mark = db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)');
  for (const mig of loadMigrations()) {
    if (mig.version > version) break;
    db.exec(mig.sql);
    mark.run(mig.version);
  }
}

function migration93Sql(): string {
  const mig = loadMigrations().find((x) => x.version === 93);
  if (!mig) throw new Error('migration 093 未注册进 MIGRATIONS 数组');
  return mig.sql;
}

/** 092 终态夹具：oauth_connections 一行存量行（只填 079 建表语句的 NOT NULL 无缺省列，其余走缺省） */
function seed092Row(db: DB): void {
  // oauth_connections 必填：079 建表的 id / provider_key / display_name /
  // authorization_endpoint / token_endpoint / client_id + 无缺省的 created_at / updated_at
  db.prepare(
    'INSERT INTO oauth_connections (id, provider_key, display_name, authorization_endpoint, token_endpoint, client_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'conn-092',
    'pk-092',
    '存量连接',
    'https://as.example.com/authorize',
    'https://as.example.com/token',
    'cid-092',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z',
  );
}

function openTempDb(): { db: DB; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-mig093-'));
  const db = new Database(path.join(dir, 't.db'));
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function columnsOf(db: DB, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

describe('migration 093 —— 注册与升级兼容', () => {
  it('093：oauth_connections 加 nullable 列 client_origin，存量行升级后为 NULL（链升序哨兵断言，末位已随 096 移交）', () => {
    const { db, cleanup } = openTempDb();
    try {
      applyUpTo(db, 92);
      seed092Row(db);
      db.exec(migration93Sql()); // 093 up
      expect(columnsOf(db, 'oauth_connections')).toContain('client_origin');
      const conn = db
        .prepare('SELECT client_origin FROM oauth_connections WHERE id = ?')
        .get('conn-092') as { client_origin: string | null };
      expect(conn.client_origin).toBeNull();
      const versions = loadMigrations().map((m) => m.version);
      expect(versions.at(-1)).toBe(96); // 末位哨兵随迁移 096（model_providers.stream_idle_timeout_sec）落地移交
      expect(versions).toEqual([...versions].sort((a, b) => a - b));
    } finally {
      cleanup();
    }
  });
});
