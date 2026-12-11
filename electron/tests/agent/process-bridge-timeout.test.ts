// electron/tests/agent/process-bridge-timeout.test.ts
//
// process-bridge 超时与 Windows 主进程快照/击杀预算的关系锁（设计附录 A R-P1）。

import { describe, it, expect } from 'vitest';
import { BRIDGE_TIMEOUT_MS } from '../../src/main/agent/tools/process-bridge';
import { WIN_SNAPSHOT_TIMEOUT_MS } from '../../src/main/sandbox/win-process-view';
import { KILL_SCRIPT_TIMEOUT_MS, EXIT_WAIT_MS } from '../../src/main/sandbox/win-taskkill';

describe('process-bridge 超时（关系锁，附录 A R-P1）', () => {
  it('子进程侧等待 ≥ 主进程侧快照 + 击杀 + 等退出之和', () => {
    expect(BRIDGE_TIMEOUT_MS).toBeGreaterThanOrEqual(WIN_SNAPSHOT_TIMEOUT_MS + KILL_SCRIPT_TIMEOUT_MS + EXIT_WAIT_MS);
  });
});
