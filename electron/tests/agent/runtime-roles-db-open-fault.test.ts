// electron/tests/agent/runtime-roles-db-open-fault.test.ts
//
// 执行者探针的容错边界（P2 整分支评审 Minor M-4）：「库未初始化 → 静默」（P2-R21）只认
// sqlite_master 明确说没有 tasks 表——库本身打不开（getDb 抛错，如 SQLITE_CANTOPEN）时
// 无从判断，生产里这只会是真实故障，必须留痕，不得并入静默。
// 打桩位置 = DB 边界（storage/db 的 getDb + tableExists、storage/tasks/repo 的 listTasks）。
// tableExists 的桩给 true——与真实实现在「库打不开」时的返回值同形（storage/db.ts）：真实的
// tableExists 在模块内部调自己的 getDb，不走这里的导出桩，所以必须一并打桩；它自身的口径由
// definition-availability.test.ts「库本身打不开 → 照常抛」用真实打不开的库锁住。
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

vi.mock('../../src/main/storage/db', () => ({
  getDb: (): never => {
    throw new Error('SQLITE_CANTOPEN: unable to open database file');
  },
  tableExists: (): boolean => true,
}));
vi.mock('../../src/main/storage/tasks/repo', () => ({
  listTasks: (): never => {
    throw new Error('SQLITE_CANTOPEN: unable to open database file');
  },
}));

import { hasActiveBoardTask } from '../../src/main/agent/runtime-roles';

describe('hasActiveBoardTask：库打不开（getDb 抛错）', () => {
  let stderrSpy: MockInstance<typeof process.stderr.write>;
  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    stderrSpy.mockRestore();
  });

  it('保守 false，但留痕——「库未初始化的静默」不覆盖库打不开', () => {
    const ok = hasActiveBoardTask({ sessionId: 'ses-cantopen', agentInstanceId: 'inst-1' });
    expect(ok).toBe(false);
    expect(stderrSpy).toHaveBeenCalledTimes(1);
    const line = String(stderrSpy.mock.calls[0]![0]);
    expect(line).toContain('执行者探针读库失败');
    expect(line).toContain('SQLITE_CANTOPEN');
  });
});
