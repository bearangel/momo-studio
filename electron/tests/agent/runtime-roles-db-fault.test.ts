// electron/tests/agent/runtime-roles-db-fault.test.ts
//
// 执行者探针 hasActiveBoardTask 的 DB 边界契约（P2 Task 2 修复轮，评审 Important 1 /
// 裁定 P2-R9 留痕 + P2-R6 守卫不读库）：
//   1) listTasks 在 DB 边界抛错 → 探针保守 false，且 process.stderr.write 留痕——
//      写入文本含 sessionId / agentInstanceId / 错误消息（不再是静默吞错）
//   2) 守卫短路不产生任何读库：agentInstanceId 缺省（undefined）/ 空串 →
//      false 且 listTasks 桩零调用（守卫先于任何读库返回）
// 打桩位置 = DB 边界（storage/tasks/repo.listTasks），不依赖生产代码的容错
// catch 来兜「测试无库」——容错语义与测试隔离各归各位（momo-test-rules）。
// 本文件不建库（listTasks 已打桩；runs-repo / state-machine 纯内存或惰性），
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
    delete process.env.AP_USER_DATA_DIR;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('listTasks 抛错 → false，且 stderr 留痕含 sessionId / agentInstanceId / 错误消息', () => {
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
