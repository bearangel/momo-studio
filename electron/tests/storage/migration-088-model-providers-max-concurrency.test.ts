// electron/tests/storage/migration-088-model-providers-max-concurrency.test.ts
//
// 迁移 088 专项（供应商并发上限，spec docs/specs/2026-11-28-dispatch-provider-concurrency-design.md）：
// model_providers + max_concurrency 列（nullable INTEGER）。
// 锁什么：
//   - 088 已注册进 MIGRATIONS：version=88（末位哨兵已随 089 移交）、链升序完整
//   - 087 终态库上的存量 provider 行升级后 max_concurrency NULL（旧行零回填兼容）
//   - 新列 SQL 面为 ALTER ... INTEGER NULL；可写可读（含边界 0 / 64）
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

function migration88Sql(): string {
  const mig = loadMigrations().find((x) => x.version === 88);
  if (!mig) throw new Error('migration 088 未注册进 MIGRATIONS 数组');
  return mig.sql;
}

/** 087 终态夹具：一行 provider（只填当时的必填列，无并发上限语义） */
function seed087Provider(db: DB): void {
  db.prepare(
    'INSERT INTO model_providers (id, name, base_url, api_key_ref) VALUES (?, ?, ?, ?)',
  ).run('p-087', '存量供应商', 'https://legacy.example.com/v1', 'ref-087');
}

function openTempDb(): { db: DB; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-mig088-'));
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

describe('migration 088 —— 注册与升级兼容', () => {
  it('088：model_providers 加 nullable 列 max_concurrency，存量行为 NULL', () => {
    const { db, cleanup } = openTempDb();
    try {
      applyUpTo(db, 87);
      seed087Provider(db);
      db.exec(migration88Sql()); // 088 up
      expect(columnsOf(db, 'model_providers')).toContain('max_concurrency');
      const rowBefore088 = db
        .prepare('SELECT max_concurrency FROM model_providers WHERE id = ?')
        .get('p-087') as { max_concurrency: number | null };
      expect(rowBefore088.max_concurrency).toBeNull();
      const versions = loadMigrations().map((m) => m.version);
      expect(versions.at(-1)).toBe(96); // 末位哨兵随迁移 096（model_providers.stream_idle_timeout_sec）落地移交
      expect(versions).toEqual([...versions].sort((a, b) => a - b));
    } finally {
      cleanup();
    }
  });

  it('SQL 面：ALTER TABLE model_providers ADD COLUMN max_concurrency INTEGER NULL', () => {
    expect(migration88Sql()).toContain('ALTER TABLE model_providers');
    expect(migration88Sql()).toContain('max_concurrency INTEGER NULL');
  });

  it('新列可写可读：0 / 5 / 64 边界值往返一致', () => {
    const { db, cleanup } = openTempDb();
    try {
      applyUpTo(db, 87);
      seed087Provider(db);
      db.exec(migration88Sql());
      const set = db.prepare('UPDATE model_providers SET max_concurrency = ? WHERE id = ?');
      const read = (): number | null =>
        (
          db.prepare('SELECT max_concurrency FROM model_providers WHERE id = ?').get('p-087') as {
            max_concurrency: number | null;
          }
        ).max_concurrency;
      for (const v of [0, 5, 64]) {
        set.run(v, 'p-087');
        expect(read()).toBe(v);
      }
    } finally {
      cleanup();
    }
  });
});
