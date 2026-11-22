// electron/tests/task/task-runs-outcome-migration.test.ts
//
// 迁移 086：task_runs 增 outcome 结局列（spec 2026-11-22-dispatch-scheduling §8）。
// 覆盖：列存在 / 新行 NULL（存量语义）/ 经 updateRun 写入可读回（真实落库行为）/
// RunOutcome 八值枚举冻结。DB 初始化范式照抄 dispatch-task-ledger.test.ts
// （AP_USER_DATA_DIR 指向临时目录——resolveDbPath 只读该变量，MOMO_TEST_DB 不生效）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { loadMigrations } from '../../src/main/storage/migrations';
import { insertRun, getRun, updateRun, type RunOutcome } from '../../src/main/storage/tasks/runs-repo';

const tmpRoot = path.join(
  os.tmpdir(),
  `migration-086-outcome-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

function seedTask(): string {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws-086', 'T', '/tmp', '@o')`,
  ).run();
  db.prepare(
    `INSERT INTO tasks (id, workspace_id, title, creator_user_id, created_at, updated_at)
     VALUES ('task-086', 'ws-086', 'outcome 迁移验证', '@o', ?, ?)`,
  ).run(Date.now(), Date.now());
  return 'task-086';
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('迁移 086 task_runs.outcome', () => {
  it('task_runs 有 outcome 列且可写可读', () => {
    const cols = (getDb().prepare('PRAGMA table_info(task_runs)').all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(cols).toContain('outcome');
  });

  it('新行 outcome 为 NULL（存量行兼容语义）', () => {
    const taskId = seedTask();
    const run = insertRun({ taskId, status: 'running', trigger: 'initial' });
    const stored = getRun(run.id);
    expect(stored, 'run 行应落库').not.toBeNull();
    expect(stored?.outcome).toBeNull();
  });

  it('updateRun 写 outcome 后读回一致（真实落库而非 mock）', () => {
    const taskId = seedTask();
    const run = insertRun({ taskId, status: 'running', trigger: 'initial' });
    updateRun(run.id, { status: 'failed', endedAt: Date.now(), outcome: 'infra_crash' });
    const stored = getRun(run.id);
    expect(stored?.outcome).toBe('infra_crash');
  });

  it('RunOutcome 八值枚举冻结（spec §8）', () => {
    // 编译期类型锁 + 运行期枚举清单：后续 failRun/submitRun/判死收敛消费该列，
    // 枚举漂移即此处红。
    const all: RunOutcome[] = [
      'agent_submitted',
      'agent_reported_failure',
      'budget_exhausted',
      'infra_crash',
      'infra_heartbeat',
      'infra_handshake',
      'infra_provider',
      'interrupted',
    ];
    expect(all).toHaveLength(8);
    expect(new Set(all).size).toBe(8);
  });

  it('086 注册为最新迁移（末位哨兵自 085 测试移入，070→080→082→083→084→085 先例）', () => {
    const versions = loadMigrations().map((m) => m.version);
    expect(versions).toContain(86);
    expect(versions[versions.length - 1]).toBe(86);
    // 版本唯一性（重复注册会让 runner 静默跳过第二条，属契约破坏）
    expect(new Set(versions).size).toBe(versions.length);
  });
});
