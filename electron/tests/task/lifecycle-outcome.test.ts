// electron/tests/task/lifecycle-outcome.test.ts
//
// spec 2026-11-22-dispatch-scheduling §8：failRun 显式 outcome 落列；
// interruptRunForRestart 解耦特例（run failed+interrupted / task 保持 in_progress）。
// failRun 缺省 outcome 行为与现状一致（存量调用点零改动兼容锁）。
// DB 初始化 + 任务/run 构造样板照抄 lifecycle-runs-core.test.ts
// （AP_USER_DATA_DIR 指向临时目录；任务走 insertTask + startRun 服务函数）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, getTask } from '../../src/main/storage/tasks/repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import { failRun, interruptRunForRestart, startRun } from '../../src/main/task/lifecycle-runs';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-lifecycle-outcome-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', 'Test', '/tmp', '@owner:home');
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 种一个已启动任务（assigned → startRun 投影 in_progress + 活动 run），返回任务 id */
function seedRunningTask(origin?: 'dispatch' | 'user'): string {
  const t = insertTask({
    workspaceId: 'ws1',
    title: 'T',
    creatorUserId: '@owner:home',
    assigneeAgentId: 'inst-1',
    status: 'assigned',
    ...(origin ? { origin } : {}),
  });
  startRun(t.id, { trigger: 'initial' });
  return t.id;
}

describe('lifecycle outcome 贯通（spec §8）', () => {
  it('failRun 显式 outcome 落到 run 行', () => {
    const taskId = seedRunningTask('dispatch');
    failRun(taskId, 'agent 运行时异常退出（exit code=1）', 'infra_crash');
    const db = getDb();
    const run = db
      .prepare('SELECT outcome FROM task_runs WHERE task_id=? ORDER BY run_no DESC LIMIT 1')
      .get(taskId) as { outcome: string | null };
    expect(run.outcome).toBe('infra_crash');
  });

  it('interruptRunForRestart：run 落 failed+interrupted，task 保持 in_progress', () => {
    const taskId = seedRunningTask('dispatch');
    interruptRunForRestart(taskId, '应用重启，编排链中断（可续派）');
    expect(getActiveRun(taskId)).toBeNull(); // 活动 run 已终结
    const row = getDb()
      .prepare('SELECT status, outcome, reject_reason FROM task_runs WHERE task_id=? ORDER BY run_no DESC LIMIT 1')
      .get(taskId) as { status: string; outcome: string | null; reject_reason: string | null };
    expect(row.status).toBe('failed');
    expect(row.outcome).toBe('interrupted');
    // reason 落 run 行（Task 8 承接延后 minor：cancelActiveRun 同款 rejectReason 留痕）
    expect(row.reject_reason).toBe('应用重启，编排链中断（可续派）');
    const t = getDb()
      .prepare('SELECT status FROM tasks WHERE id=?')
      .get(taskId) as { status: string };
    expect(t.status).toBe('in_progress'); // 解耦特例：任务不落终态
  });

  it('interruptRunForRestart 无活动 run：幂等不抛（run 表无新行、任务状态不变）', () => {
    // Task 8 承接延后 minor：排队/未放行任务（无 run）重启中断为 no-op
    const t = insertTask({
      workspaceId: 'ws1',
      title: '无 run 任务',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-1',
      status: 'assigned',
      origin: 'dispatch',
    });
    const runsBefore = getDb()
      .prepare('SELECT COUNT(*) AS n FROM task_runs WHERE task_id=?')
      .get(t.id) as { n: number };
    expect(runsBefore.n).toBe(0);

    expect(() => interruptRunForRestart(t.id, '应用重启，编排链中断（可续派）')).not.toThrow();

    const runsAfter = getDb()
      .prepare('SELECT COUNT(*) AS n FROM task_runs WHERE task_id=?')
      .get(t.id) as { n: number };
    expect(runsAfter.n, '不得新建 run 行').toBe(0);
    expect(getTask(t.id)!.status, '任务状态不变').toBe('assigned');
  });

  it('failRun 缺省 outcome：行为与现状一致（outcome 为 NULL）', () => {
    const taskId = seedRunningTask();
    failRun(taskId, '任意原因');
    const row = getDb()
      .prepare('SELECT outcome FROM task_runs WHERE task_id=? ORDER BY run_no DESC LIMIT 1')
      .get(taskId) as { outcome: string | null };
    expect(row.outcome).toBeNull();
  });
});
