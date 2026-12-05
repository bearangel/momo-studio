// electron/src/main/storage/db.ts
import Database from 'better-sqlite3';
import type { Database as DBType } from 'better-sqlite3';
import { resolveDbPath } from '../paths';
import { logger } from '../logger';
import { loadMigrations, readMigrationSql } from './migrations';

let dbInstance: DBType | null = null;

export function getDb(): DBType {
  if (!dbInstance) {
    const dbPath = resolveDbPath();
    dbInstance = new Database(dbPath);
    dbInstance.pragma('journal_mode = WAL');
    dbInstance.pragma('foreign_keys = ON');
    logger.info('SQLite opened', { path: dbPath });
  }
  return dbInstance;
}

export function runMigrations(): void {
  const db = getDb();
  // schema_migrations may not exist yet on a fresh DB; treat as empty.
  const existing = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
    .get() as { name: string } | undefined;
  const applied = new Set<number>(
    existing
      ? (db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[]).map(
          (r) => r.version
        )
      : []
  );

  const migrations = loadMigrations();
  for (const m of migrations) {
    if (applied.has(m.version)) continue;
    logger.info('Applying migration', { version: m.version });
    const sql = readMigrationSql(m);
    db.exec(sql);
    db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(m.version);
  }
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

/**
 * 表是否存在（查 sqlite_master 元数据）。**只有 sqlite_master 明确说没有这张表才返回 false；
 * 其余任何错误（库打不开、schema 损坏……）一律返回 true。**
 *
 * 为什么出错时返回 true：调用方拿它区分两种读库失败——「库未初始化（没跑迁移的测试库）→
 * 静默降级」与「真实读库故障 → 留痕 / 抛出」。「表不存在」的静默只认 sqlite_master 的明确回答；
 * 库本身打不开（getDb 抛错，如 SQLITE_CANTOPEN）时无从判断表在不在，而生产里迁移先于一切
 * 读库、库打不开只会是真实故障，必须让调用方按故障处理，不得并入静默。
 *
 * 判定口径只此一份：agent 域的三处调用（runtime-roles / runtime-scope /
 * definition-availability）都从这里取，不各自抄写。
 */
export function tableExists(name: string): boolean {
  try {
    return (
      getDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
      undefined
    );
  } catch {
    return true;
  }
}