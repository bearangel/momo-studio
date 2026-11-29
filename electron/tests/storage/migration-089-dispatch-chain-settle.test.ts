// electron/tests/storage/migration-089-dispatch-chain-settle.test.ts
//
// 迁移 089 专项（存量派发链收口，spec 派发链摘出任务看板 P1 设计稿 §6）。锁什么：
//   - 089 注册为末位迁移、链升序且无重复
//   - 存量 origin='dispatch' 且 status='submitted' 的任务行 → completed
//     （completed_at/accepted_at 回填 submitted_at），其 submitted 的 run →
//     accepted 并补 ended_at；用户任务（origin='user'）一行不动
//   - 幂等：重复执行不变（WHERE 钉住 submitted，重放集合为空）
//   - 空输入：库里没有停在待验收的派发行时是无害 no-op
// 种子方式沿用同目录既有 migration 测试模式（082 先例）：内存库 applyUpTo 88
// （088 终态结构）直接 INSERT 存量形态行，再手动 db.exec(migration089.sql) 断言收口结果。
// foreign_keys=ON —— 先插 workspaces 父行。
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import type { Database as DB } from 'better-sqlite3';
import { loadMigrations } from '../../src/main/storage/migrations';
import { migration089 } from '../../src/main/storage/migrations/089_dispatch_chain_settle_submitted';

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

/** 088 终态库（未跑 089）：内存库 + FK 父行种子（workspaces 'ws'），返回原始句柄供手动 exec。 */
function setupTestDbRaw(): DB {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyUpTo(db, 88);
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run('ws', 'ws', '', '/tmp/ws', 0, 'u1', '📁');
  return db;
}

/** 种子一对存量形态行：T-d（dispatch，submitted，submitted_at=500）+ 其 run（submitted，ended_at NULL）；T-u（user，submitted）+ 其 run。 */
function seedSubmittedPair(db: DB): void {
  db.prepare(
    `INSERT INTO tasks (id, workspace_id, title, status, creator_user_id, created_at, updated_at, origin, submitted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('T-d', 'ws', 'd', 'submitted', 'agent:x', 100, 100, 'dispatch', 500);
  db.prepare(
    `INSERT INTO tasks (id, workspace_id, title, status, creator_user_id, created_at, updated_at, origin, submitted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('T-u', 'ws', 'u', 'submitted', 'u', 100, 100, 'user', 500);
  db.prepare(
    `INSERT INTO task_runs (id, task_id, run_no, status, trigger, started_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('R-d', 'T-d', 1, 'submitted', 'initial', 100, 100, 100);
  db.prepare(
    `INSERT INTO task_runs (id, task_id, run_no, status, trigger, started_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('R-u', 'T-u', 1, 'submitted', 'initial', 100, 100, 100);
}

/** 用例 2 的断言集合（用例 3「断言同上」复用）。 */
function expectSettled(db: DB): void {
  expect(db.prepare(`SELECT status, completed_at, accepted_at FROM tasks WHERE id='T-d'`).get())
    .toEqual({ status: 'completed', completed_at: 500, accepted_at: 500 });
  const run = db.prepare(`SELECT status, ended_at FROM task_runs WHERE task_id='T-d'`).get() as {
    status: string;
    ended_at: number | null;
  };
  expect(run.status).toBe('accepted');
  expect(run.ended_at).toBeGreaterThan(0);
  expect(db.prepare(`SELECT status FROM tasks WHERE id='T-u'`).get()).toEqual({ status: 'submitted' });
  expect(db.prepare(`SELECT status FROM task_runs WHERE task_id='T-u'`).get()).toEqual({ status: 'submitted' });
}

describe('migration 089 —— 存量派发链收口', () => {
  it('089 注册为末位迁移，链升序且无重复', () => {
    const versions = loadMigrations().map((m) => m.version);
    expect(versions.at(-1)).toBe(89);
    expect(versions).toContain(88);
    // 版本唯一性（重复注册会让 runner 静默跳过第二条，属契约破坏）
    expect(new Set(versions).size).toBe(versions.length);
    // 版本有序（runner 依赖升序执行）
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
  });

  it('存量派发链：任务行 → completed、run → accepted 且补 ended_at；用户任务一行不动', () => {
    const db = setupTestDbRaw();
    seedSubmittedPair(db);
    db.exec(migration089.sql);
    expectSettled(db);
  });

  it('幂等：重复执行不变', () => {
    const db = setupTestDbRaw();
    seedSubmittedPair(db);
    db.exec(migration089.sql);
    const first = db.prepare(`SELECT status, ended_at FROM task_runs WHERE task_id='T-d'`).get() as {
      status: string;
      ended_at: number | null;
    };
    db.exec(migration089.sql);
    const second = db.prepare(`SELECT status, ended_at FROM task_runs WHERE task_id='T-d'`).get() as {
      status: string;
      ended_at: number | null;
    };
    // 第二次执行集合已空：ended_at 保持第一次写入的值，不被 now 覆盖
    expect(second.ended_at).toBe(first.ended_at);
    expect(second.status).toBe('accepted');
    expectSettled(db);
  });

  it('空输入：库里没有停在待验收的派发行时迁移是无害 no-op', () => {
    const db = setupTestDbRaw();
    // 已完成的 dispatch 链（不该重开）+ 用户 submitted 任务（不该收口）
    db.prepare(
      `INSERT INTO tasks (id, workspace_id, title, status, creator_user_id, created_at, updated_at, origin)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('T-x', 'ws', 'x', 'completed', 'agent:x', 100, 100, 'dispatch');
    db.prepare(
      `INSERT INTO tasks (id, workspace_id, title, status, creator_user_id, created_at, updated_at, origin, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('T-u2', 'ws', 'u2', 'submitted', 'u', 100, 100, 'user', 500);
    db.prepare(
      `INSERT INTO task_runs (id, task_id, run_no, status, trigger, started_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('R-u2', 'T-u2', 1, 'submitted', 'initial', 100, 100, 100);
    db.exec(migration089.sql);
    expect(db.prepare(`SELECT status, completed_at, accepted_at FROM tasks WHERE id='T-x'`).get())
      .toEqual({ status: 'completed', completed_at: null, accepted_at: null });
    expect(db.prepare(`SELECT status FROM tasks WHERE id='T-u2'`).get()).toEqual({ status: 'submitted' });
    expect(db.prepare(`SELECT status FROM task_runs WHERE task_id='T-u2'`).get()).toEqual({ status: 'submitted' });
    expect(db.prepare(`SELECT COUNT(*) c FROM task_runs WHERE status='accepted'`).get()).toMatchObject({ c: 0 });
  });
});
