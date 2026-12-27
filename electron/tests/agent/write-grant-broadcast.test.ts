// electron/tests/agent/write-grant-broadcast.test.ts
// 旧写授权拒绝广播链（spec hard-gate §4.4）已随权限桥上线退役（Phase 1）：
// runtime-registry.broadcastWriteGrantDenied 保留导出供旧 IPC / hub 端口过渡，恒 no-op 返回 false；
// 不再向子进程发 write-grant-denied 消息（runtime-entry 亦不再路由）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  broadcastWriteGrantDenied,
  __clearRuntimeRegistryForTest,
  __pushRunnerForTest,
} from '../../src/main/agent/runtime-registry';
import type { AgentRunner } from '../../src/main/agent/agent-runner';

beforeEach(() => __clearRuntimeRegistryForTest());
afterEach(() => __clearRuntimeRegistryForTest());

function stubRunner(active: number, id = `stub-${Math.random().toString(36).slice(2, 10)}`): AgentRunner {
  return {
    assignmentId: id,
    activeTaskCount: () => active,
    notifyWriteGrantDenied: vi.fn(),
  } as unknown as AgentRunner;
}

describe('broadcastWriteGrantDenied（旧广播退役，兼容 no-op）', () => {
  it('有活跃 runner 也返回 false（不推送 write-grant-denied）', () => {
    const busy = stubRunner(1, 'busy');
    __pushRunnerForTest(busy);
    expect(broadcastWriteGrantDenied(['/d'])).toBe(false);
    expect(broadcastWriteGrantDenied([])).toBe(false);
    expect((busy as unknown as { notifyWriteGrantDenied: ReturnType<typeof vi.fn> }).notifyWriteGrantDenied).not.toHaveBeenCalled();
  });

  it('无 runner → false；不抛错', () => {
    expect(broadcastWriteGrantDenied(['/d'])).toBe(false);
  });

  it('runtime-entry 不再路由 write-grant-denied、agent-runner 不再持有旧广播方法（源码读取型锁）', () => {
    const root = path.resolve(__dirname, '../../src/main/agent');
    const entry = fs.readFileSync(path.join(root, 'runtime-entry.ts'), 'utf8');
    const runner = fs.readFileSync(path.join(root, 'agent-runner.ts'), 'utf8');
    expect(entry).not.toContain("m.type === 'write-grant-denied'");
    expect(entry).not.toContain('notifyWriteGrantDenied');
    expect(runner).not.toContain('notifyWriteGrantDenied');
    expect(runner).not.toContain("type: 'write-grant-denied'");
  });
});
