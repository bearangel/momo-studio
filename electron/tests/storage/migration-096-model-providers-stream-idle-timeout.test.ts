// electron/tests/storage/migration-096-model-providers-stream-idle-timeout.test.ts
//
// 迁移 096 专项（模型供应商流空闲超时可配置，spec docs/specs/2026-12-14-provider-stream-idle-timeout-design.md）：
// model_providers + stream_idle_timeout_sec 列（nullable INTEGER）。
// 锁什么：
//   - 096 已注册进 MIGRATIONS：version=96、链升序且无重复（末位哨兵已随 099 移交）
//   - 095 终态库上的存量 provider 行（p-095）升级到 096 后：model_providers 含 stream_idle_timeout_sec 列，存量行读出 NULL
//   - SQL 面包含 ALTER TABLE model_providers 与 stream_idle_timeout_sec INTEGER NULL；可正常写入/读回 null / 0 / 30 / 3600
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

function migration96Sql(): string {
  const mig = loadMigrations().find((x) => x.version === 96);
  if (!mig) throw new Error('migration 096 未注册进 MIGRATIONS 数组');
  return mig.sql;
}

/** 095 终态夹具：一行存量 provider（仅填当时的必填列，无流空闲超时配置） */
function seed095Provider(db: DB): void {
  db.prepare(
    'INSERT INTO model_providers (id, name, base_url, api_key_ref) VALUES (?, ?, ?, ?)',
  ).run('p-095', '存量供应商', 'https://legacy.example.com/v1', 'ref-095');
}

function openTempDb(): { db: DB; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-mig096-'));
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

describe('migration 096 —— 注册与升级兼容', () => {
  it('096：已注册进 MIGRATIONS，链升序且无重复（末位哨兵已随 099 移交）；095 存量行升级后 stream_idle_timeout_sec 为 NULL', () => {
    const { db, cleanup } = openTempDb();
    try {
      applyUpTo(db, 95);
      seed095Provider(db);
      db.exec(migration96Sql()); // 096 up
      expect(columnsOf(db, 'model_providers')).toContain('stream_idle_timeout_sec');
      const rowBefore096 = db
        .prepare('SELECT stream_idle_timeout_sec FROM model_providers WHERE id = ?')
        .get('p-095') as { stream_idle_timeout_sec: number | null };
      expect(rowBefore096.stream_idle_timeout_sec).toBeNull();
      const versions = loadMigrations().map((m) => m.version);
      expect(versions.at(-1)).toBe(99); // 末位哨兵随迁移 099（Momo 看板任务修改 / 取消工具回填）落地移交
      expect(new Set(versions).size).toBe(versions.length);
      expect(versions).toEqual([...versions].sort((a, b) => a - b));
    } finally {
      cleanup();
    }
  });

  it('SQL 面：ALTER TABLE model_providers ADD COLUMN stream_idle_timeout_sec INTEGER NULL', () => {
    expect(migration96Sql()).toContain('ALTER TABLE model_providers');
    expect(migration96Sql()).toContain('stream_idle_timeout_sec INTEGER NULL');
  });

  it('新列可写可读：null / 0 / 30 / 3600 边界值往返一致', () => {
    const { db, cleanup } = openTempDb();
    try {
      applyUpTo(db, 95);
      seed095Provider(db);
      db.exec(migration96Sql());
      const set = db.prepare('UPDATE model_providers SET stream_idle_timeout_sec = ? WHERE id = ?');
      const read = (): number | null =>
        (
          db
            .prepare('SELECT stream_idle_timeout_sec FROM model_providers WHERE id = ?')
            .get('p-095') as { stream_idle_timeout_sec: number | null }
        ).stream_idle_timeout_sec;
      for (const v of [0, 30, 3600, null]) {
        set.run(v, 'p-095');
        expect(read()).toBe(v);
      }
    } finally {
      cleanup();
    }
  });
});
