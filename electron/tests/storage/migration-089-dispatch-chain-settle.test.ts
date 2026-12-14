// electron/tests/storage/migration-089-dispatch-chain-settle.test.ts
//
// 迁移 089 专项（存量派发链收口，spec 派发链摘出任务看板 P1 设计稿 §6）。锁什么：
//   - 089 在册且链升序无重复（末位哨兵已随后续迁移移交）
//   - 存量 origin='dispatch' 且 status='submitted' 的任务行 → completed
//     （completed_at/accepted_at 回填 submitted_at），其 submitted 的 run →
//     accepted 并补 ended_at；用户任务（origin='user'）一行不动
//   - 幂等：重复执行不变（WHERE 钉住 submitted，重放集合为空）；run 侧 WHERE 只钉
//     submitted——已 accepted 但缺 ended_at 的 run 不被补写（鉴别力锁）
//   - 空输入：库里没有停在待验收的派发行时是无害 no-op（无关行 updated_at 不变）
//   - 真实数据形态（整分支评审 F-R6，锁 COALESCE 的回落分支）：run 缺失的任务行
//     照常收口；submitted_at 为空时时间戳回落到执行时刻；已归档行收口后
//     archived_at 不变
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
  it('089 注册为顺延迁移，链升序且无重复（末位哨兵随 096 落地移交）', () => {
    const versions = loadMigrations().map((m) => m.version);
    expect(versions.at(-1)).toBe(96); // 末位哨兵随迁移 096（model_providers.stream_idle_timeout_sec）落地移交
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
    // 无关行 updated_at 不变：tasks 的 UPDATE 只刷命中行（T-x 已完成、T-u2 是
    // 用户任务，种子里的 100 原样保留；run 侧同理）
    expect(db.prepare(`SELECT id, updated_at FROM tasks ORDER BY id`).all()).toEqual([
      { id: 'T-u2', updated_at: 100 },
      { id: 'T-x', updated_at: 100 },
    ]);
    expect(db.prepare(`SELECT id, updated_at FROM task_runs`).all()).toEqual([
      { id: 'R-u2', updated_at: 100 },
    ]);
  });

  // ── 真实数据形态（整分支评审 F-R6）：锁 COALESCE 的回落分支与「run 缺失」路径 ──

  it('run 缺失：submitted 派发行没有 run → 任务行照常收口（时间戳取 submitted_at），不抛错', () => {
    const db = setupTestDbRaw();
    db.prepare(
      `INSERT INTO tasks (id, workspace_id, title, status, creator_user_id, created_at, updated_at, origin, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('T-norun', 'ws', 'n', 'submitted', 'agent:x', 100, 100, 'dispatch', 500);
    expect(() => db.exec(migration089.sql)).not.toThrow();
    // 两段 UPDATE 互不依赖：run 侧子查询空集、任务行照常收口
    expect(db.prepare(`SELECT status, completed_at, accepted_at FROM tasks WHERE id='T-norun'`).get())
      .toEqual({ status: 'completed', completed_at: 500, accepted_at: 500 });
    expect(db.prepare(`SELECT COUNT(*) c FROM task_runs WHERE task_id='T-norun'`).get())
      .toMatchObject({ c: 0 });
  });

  it('submitted_at 为空：completed_at / accepted_at 回落到执行时刻', () => {
    const db = setupTestDbRaw();
    db.prepare(
      `INSERT INTO tasks (id, workspace_id, title, status, creator_user_id, created_at, updated_at, origin, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('T-nosub', 'ws', 's', 'submitted', 'agent:x', 100, 100, 'dispatch', null);
    // 执行时刻的下界（迁移用 strftime('%s','now') 秒级取整——不早于执行前的整秒）
    const execFloor = Math.floor(Date.now() / 1000) * 1000;
    db.exec(migration089.sql);
    const row = db.prepare(`SELECT status, completed_at, accepted_at FROM tasks WHERE id='T-nosub'`).get() as {
      status: string;
      completed_at: number | null;
      accepted_at: number | null;
    };
    expect(row.status).toBe('completed');
    for (const v of [row.completed_at, row.accepted_at]) {
      expect(v).toBeGreaterThan(0);
      expect(v).toBeGreaterThanOrEqual(100); // 种子里早于执行的时间戳
      expect(v).toBeGreaterThanOrEqual(execFloor); // 确是执行时刻，不是更早的某个值
    }
    expect(row.completed_at).toBe(row.accepted_at);
  });

  it('已归档：archived_at 非空的 submitted 派发行 → 收口 completed 且 archived_at 不变', () => {
    const db = setupTestDbRaw();
    db.prepare(
      `INSERT INTO tasks (id, workspace_id, title, status, creator_user_id, created_at, updated_at, origin, submitted_at, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('T-arch', 'ws', 'a', 'submitted', 'agent:x', 100, 100, 'dispatch', 500, 777);
    db.exec(migration089.sql);
    expect(db.prepare(`SELECT status, archived_at, completed_at, accepted_at FROM tasks WHERE id='T-arch'`).get())
      .toEqual({ status: 'completed', archived_at: 777, completed_at: 500, accepted_at: 500 });
  });

  it('幂等鉴别力（run 侧 WHERE 只钉 submitted）：已 accepted 但 ended_at 为 NULL 的 run 不被补写', () => {
    const db = setupTestDbRaw();
    // 任务行仍 submitted（run 侧子查询命中它），其 run 已 accepted、缺 ended_at
    db.prepare(
      `INSERT INTO tasks (id, workspace_id, title, status, creator_user_id, created_at, updated_at, origin, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('T-acc', 'ws', 'c', 'submitted', 'agent:x', 100, 100, 'dispatch', 500);
    db.prepare(
      `INSERT INTO task_runs (id, task_id, run_no, status, trigger, started_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('R-acc', 'T-acc', 1, 'accepted', 'initial', 100, 100, 100);
    db.exec(migration089.sql);
    // 任务行照常收口；run 侧不动——WHERE 若放宽成「该任务下的 run」就会被补上 ended_at
    expect(db.prepare(`SELECT status, completed_at, accepted_at FROM tasks WHERE id='T-acc'`).get())
      .toEqual({ status: 'completed', completed_at: 500, accepted_at: 500 });
    expect(db.prepare(`SELECT status, ended_at FROM task_runs WHERE task_id='T-acc'`).get())
      .toEqual({ status: 'accepted', ended_at: null });
  });
});
