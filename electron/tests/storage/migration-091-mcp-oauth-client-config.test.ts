// electron/tests/storage/migration-091-mcp-oauth-client-config.test.ts
//
// 迁移 091 专项（MCP OAuth 预注册客户端，spec docs/specs/2026-11-30-mcp-oauth-static-client-discovery-design.md）：
// mcp_definitions + oauth_client_json、oauth_connections + registered_redirect_uri（均 nullable TEXT）。
// 锁什么：
//   - 091 已注册进 MIGRATIONS：version=91 在册、链升序完整（末位哨兵已随后续迁移移交）
//   - 090 终态库上的存量行升级后两列均 NULL（旧行零回填兼容——store 的插入缺省
//     路径测不出这一点，必须在迁移层裸 SQL 造存量行验证）
//   - 两张表都有新列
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

function migration91Sql(): string {
  const mig = loadMigrations().find((x) => x.version === 91);
  if (!mig) throw new Error('migration 091 未注册进 MIGRATIONS 数组');
  return mig.sql;
}

/** 090 终态夹具：两表各一行存量行（只填各建表语句的 NOT NULL 无缺省列，其余走缺省） */
function seed090Rows(db: DB): void {
  // oauth_connections 必填：079 建表的 id / provider_key / display_name /
  // authorization_endpoint / token_endpoint / client_id + 无缺省的 created_at / updated_at
  db.prepare(
    'INSERT INTO oauth_connections (id, provider_key, display_name, authorization_endpoint, token_endpoint, client_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'conn-090',
    'pk-090',
    '存量连接',
    'https://as.example.com/authorize',
    'https://as.example.com/token',
    'cid-090',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z',
  );
  // mcp_definitions 必填：v5 建表的 id / name / version / command
  db.prepare(
    'INSERT INTO mcp_definitions (id, name, version, command) VALUES (?, ?, ?, ?)',
  ).run('mcp-090', 'legacy-mcp', '1.0.0', 'npx some-legacy-mcp');
}

function openTempDb(): { db: DB; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-mig091-'));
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

describe('migration 091 —— 注册与升级兼容', () => {
  it('091：两表各加 nullable 列，存量行升级后新列均 NULL', () => {
    const { db, cleanup } = openTempDb();
    try {
      applyUpTo(db, 90);
      seed090Rows(db);
      db.exec(migration91Sql()); // 091 up
      expect(columnsOf(db, 'oauth_connections')).toContain('registered_redirect_uri');
      expect(columnsOf(db, 'mcp_definitions')).toContain('oauth_client_json');
      const conn = db
        .prepare('SELECT registered_redirect_uri FROM oauth_connections WHERE id = ?')
        .get('conn-090') as { registered_redirect_uri: string | null };
      expect(conn.registered_redirect_uri).toBeNull();
      const mcp = db
        .prepare('SELECT oauth_client_json FROM mcp_definitions WHERE id = ?')
        .get('mcp-090') as { oauth_client_json: string | null };
      expect(mcp.oauth_client_json).toBeNull();
      const versions = loadMigrations().map((m) => m.version);
      expect(versions.at(-1)).toBe(96); // 末位哨兵随迁移 096（model_providers.stream_idle_timeout_sec）落地移交
      expect(versions).toEqual([...versions].sort((a, b) => a - b));
    } finally {
      cleanup();
    }
  });
});
