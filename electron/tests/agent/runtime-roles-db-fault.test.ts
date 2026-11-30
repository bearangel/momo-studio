// electron/tests/agent/runtime-roles-db-fault.test.ts
//
// 执行者探针 hasActiveBoardTask 的 DB 边界契约（P2 Task 2 修复轮，评审 Important 1 /
// 裁定 P2-R9 留痕 + P2-R6 守卫不读库）：
//   1) listTasks 在 DB 边界抛错 → 探针保守 false，且 process.stderr.write 留痕——
//      写入文本含 sessionId / agentInstanceId / 错误消息（不再是静默吞错）
//   2) 守卫短路不产生任何读库：agentInstanceId 缺省（undefined）/ 空串 →
//      false 且 listTasks 桩零调用（守卫先于任何读库返回）
//   3) 库未初始化（没跑迁移、tasks 表不存在——只可能是测试环境）→ 静默 false，
//      不刷 stderr；生产里迁移先于任何 agent 回合执行，读库失败一律留痕（用例 1）
// 打桩位置 = DB 边界（storage/tasks/repo.listTasks），不依赖生产代码的容错
// catch 来兜「测试无库」——容错语义与测试隔离各归各位（momo-test-rules）。
// 用例 1 建真库（跑迁移）后让 listTasks 在 DB 边界抛错；用例 3 不建库。
// AP_USER_DATA_DIR 仅作为「绝不落向用户真实库」的保险设到临时目录。
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('../../src/main/storage/tasks/repo', () => ({
  listTasks: vi.fn(() => {
    throw new Error('读库炸了（DB 边界打桩）');
  }),
}));

import { runMigrations, closeDb } from '../../src/main/storage/db';
import { hasActiveBoardTask } from '../../src/main/agent/runtime-roles';
import { listTasks } from '../../src/main/storage/tasks/repo';

const tmpRoot = path.join(os.tmpdir(), `ap-roles-db-fault-${Date.now()}-${process.pid}`);

describe('hasActiveBoardTask 的 DB 边界（P2-R9 留痕 / P2-R6 守卫）', () => {
  let stderrSpy: MockInstance<typeof process.stderr.write>;

  beforeEach(() => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    process.env.AP_USER_DATA_DIR = tmpRoot;
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.mocked(listTasks).mockClear();
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    closeDb();
    delete process.env.AP_USER_DATA_DIR;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('库已初始化时 listTasks 抛错 → false，且 stderr 留痕含 sessionId / agentInstanceId / 错误消息', () => {
    runMigrations(); // 表在：这是「真实读库错误」的形态
    const ok = hasActiveBoardTask({ sessionId: 'ses-fault', agentInstanceId: 'inst-1' });

    expect(ok).toBe(false);
    // 打桩确已生效（错误确实发生在 DB 边界，不是被守卫短路）
    expect(listTasks).toHaveBeenCalledTimes(1);
    expect(stderrSpy).toHaveBeenCalledTimes(1);
    const line = String(stderrSpy.mock.calls[0]![0]);
    expect(line).toContain('ses-fault');
    expect(line).toContain('inst-1');
    expect(line).toContain('读库炸了（DB 边界打桩）');
  });

  it('库未初始化（没跑迁移、tasks 表不存在）→ 静默 false，不留痕', () => {
    // 不跑迁移：getDb 打开的是空库，sqlite_master 里没有 tasks 表
    const ok = hasActiveBoardTask({ sessionId: 'ses-noschema', agentInstanceId: 'inst-1' });
    expect(ok).toBe(false);
    expect(listTasks).toHaveBeenCalledTimes(1); // 确实走到了 DB 边界（不是被守卫短路）
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('agentInstanceId 缺省（undefined）→ false 且不读库（listTasks 桩零调用）', () => {
    const ok = hasActiveBoardTask({ sessionId: 'ses-guard', agentInstanceId: undefined });

    expect(ok).toBe(false);
    expect(listTasks).not.toHaveBeenCalled();
    expect(stderrSpy).not.toHaveBeenCalled(); // 守卫短路不是错误路径，不留痕
  });

  it('agentInstanceId 空串 → false 且不读库（空身份等同缺省）', () => {
    const ok = hasActiveBoardTask({ sessionId: 'ses-guard', agentInstanceId: '' });

    expect(ok).toBe(false);
    expect(listTasks).not.toHaveBeenCalled();
  });
});
