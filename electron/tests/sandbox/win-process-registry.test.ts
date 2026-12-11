// electron/tests/sandbox/win-process-registry.test.ts
//
// Windows 进程归属引擎接入 process-registry 的契约与行为测试（任务 4 起，任务 5–7 往同文件追加）。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { WinProcessRow, WinSnapshot } from '../../src/main/sandbox/win-process-view';
import { OwnershipEngine } from '../../src/main/sandbox/win-process-ownership';
import {
  registerFromChildMsg,
  reapProcessGroups,
  winEngine,
  __registeredForTest,
  __clearRegistryForTest,
  __setWinEngineForTest,
} from '../../src/main/sandbox/process-registry';

/** 进程边界桩：reapProcessGroups 等处的 spawn 不许真起进程（任务 5 起断言它没被调用） */
vi.mock('node:child_process', async (orig) => ({ ...(await orig<typeof import('node:child_process')>()), spawn: vi.fn() }));

const row = (pid: number, ppid: number, startMs: number | null): WinProcessRow => ({ pid, ppid, startMs, name: `p${pid}.exe`, command: `cmd-${pid}` });
const snap = (takenAt: number, rows: WinProcessRow[], listeners?: Map<number, number[]>): WinSnapshot => ({ takenAt, rows: new Map(rows.map((r) => [r.pid, r])), listeners: listeners ?? null });

/** 假引擎：只记录调用；sweep 返回一份零计数报告 */
const fakeEngine = () => ({
  register: vi.fn(), markExited: vi.fn(() => true), setKept: vi.fn(() => true), forgetRoot: vi.fn(),
  keyOfPid: vi.fn((pid: number) => `${pid}:1000`), rootsOfStream: vi.fn(() => []), hasRoots: vi.fn(() => false),
  refresh: vi.fn(), killRoots: vi.fn(), reapRound: vi.fn(),
  sweep: vi.fn(async (reason: string) => ({ reason, roots: 0, attributed: 0, killed: 0, failed: 0, ms: 0 })),
});
type FakeEngine = ReturnType<typeof fakeEngine>;

beforeEach(() => { __clearRegistryForTest(); });
afterEach(() => { __setWinEngineForTest(null); });

describe('registerFromChildMsg（Windows 引擎在场）', () => {
  it('登记：登记表与引擎各记一份，spawnedAt 原样透传', () => {
    const eng: FakeEngine = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    expect(registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnCalledAt: 990, spawnedAt: 1000 })).toBe(true);
    expect(__registeredForTest().get('s1')?.has(42)).toBe(true);
    expect(eng.register).toHaveBeenCalledWith({ pid: 42, spawnedAt: 1000, spawnCalledAt: 990, streamSessionId: 's1' });
  });
  it('登记缺 spawnCalledAt / spawnedAt（旧子进程）时：前者按 null、后者按当前时刻补，不丢登记', () => {
    const eng: FakeEngine = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    const before = Date.now();
    expect(registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42 })).toBe(true);
    expect(eng.register).toHaveBeenCalledWith(expect.objectContaining({ pid: 42, streamSessionId: 's1', spawnCalledAt: null, spawnedAt: expect.any(Number) }));
    const at = (eng.register.mock.calls[0] as unknown as [{ spawnedAt: number }])[0].spawnedAt;
    expect(at).toBeGreaterThanOrEqual(before);
  });
  it('退出上报：转给引擎；非法形状返回 false 且不动引擎', () => {
    const eng: FakeEngine = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 42, exitedAt: 1500 })).toBe(true);
    expect(eng.markExited).toHaveBeenCalledWith(42, 1500);
    expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 'x', exitedAt: 1500 })).toBe(false);
    expect(eng.markExited).toHaveBeenCalledTimes(1);
  });

  it('winEngine() 注入优先，传 null 清除注入；非 win32 未注入时返回 null', () => {
    const eng: FakeEngine = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    expect(winEngine()).toBe(eng);
    __setWinEngineForTest(null);
    if (process.platform !== 'win32') {
      expect(winEngine()).toBeNull();
    }
  });

  it('proc-group:exit 在无引擎（非 win32 且未注入）时仍返回 true 消费，避免落回未知消息路径', () => {
    if (process.platform === 'win32') return;
    __setWinEngineForTest(null);
    expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 42, exitedAt: 1500 })).toBe(true);
  });

  it('边界校验：非有限/非正整数 pgid、缺或非法 exitedAt 返回 false 且不动表与引擎；非法时刻字段在 register 上安全降级', () => {
    const eng: FakeEngine = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);

    // register 的非法 pgid / streamSessionId
    for (const bad of [NaN, Infinity, -Infinity, 0, -5, 1.5, '42']) {
      expect(registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's-bad', pgid: bad })).toBe(false);
    }
    expect(registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 123, pgid: 42 })).toBe(false);
    expect(__registeredForTest().has('s-bad')).toBe(false);
    expect(eng.register).not.toHaveBeenCalled();

    // exit 的缺省 / 非法字段
    expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 42 })).toBe(false);
    expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 42, exitedAt: '1500' })).toBe(false);
    expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 42, exitedAt: NaN })).toBe(false);
    expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 42, exitedAt: Infinity })).toBe(false);
    expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 123, pgid: 42, exitedAt: 1500 })).toBe(false);
    for (const bad of [NaN, Infinity, 0, -1, 2.5]) {
      expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: bad, exitedAt: 1500 })).toBe(false);
    }
    expect(eng.markExited).not.toHaveBeenCalled();

    // register 的非法 spawnCalledAt / spawnedAt 安全降级，不丢登记
    const before = Date.now();
    expect(registerFromChildMsg({
      type: 'proc-group:register',
      streamSessionId: 's-fallback',
      pgid: 99,
      spawnCalledAt: NaN,
      spawnedAt: Infinity,
    })).toBe(true);
    expect(eng.register).toHaveBeenCalledWith(expect.objectContaining({
      pid: 99,
      streamSessionId: 's-fallback',
      spawnCalledAt: null,
      spawnedAt: expect.any(Number),
    }));
    const at = (eng.register.mock.calls[0] as unknown as [{ spawnedAt: number }])[0].spawnedAt;
    expect(at).toBeGreaterThanOrEqual(before);
  });

  it('联调真实 OwnershipEngine：register + exit 上报后刷新快照可凭 O3 窗口认出已退出 shell 的子进程', async () => {
    const realEng = new OwnershipEngine({
      view: {
        snapshot: async () => snap(2000, [
          // shell (pid=500) 已退出不在快照里；子进程 (pid=501, ppid=500) 出生在 [990-50, 1500+50] 内
          row(501, 500, 1200),
          // 无关子进程出生在 shell 退出之后很晚，不应归属
          row(502, 500, 1900),
        ]),
      },
      ledger: { load: () => ({ version: 1, roots: [], observed: [] }), save: () => {} },
      kill: async () => [],
      log: () => {},
    });
    __setWinEngineForTest(realEng);

    expect(registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's-e2e', pgid: 500, spawnCalledAt: 990, spawnedAt: 1000 })).toBe(true);
    expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's-e2e', pgid: 500, exitedAt: 1500 })).toBe(true);

    const { attribution } = await realEng.refresh();
    expect(attribution.rootOf.get(501)).toBe('500:1000');
    expect(attribution.rootOf.has(502)).toBe(false);
  });
});

describe('两端契约（源码读取型锁）', () => {
  const src = (p: string) => fs.readFileSync(path.resolve(__dirname, '../../src/main', p), 'utf8');
  it('两个 spawn 点都经同一个上报模块发登记与退出，不手写消息', () => {
    for (const f of ['agent/tools/shell-tools.ts', 'agent/tools/shell-background.ts']) {
      expect(src(f)).toContain('reportProcGroupRegister(');
      expect(src(f)).toContain('reportProcGroupExit(');
      expect(src(f)).not.toContain("type: 'proc-group:register'");
    }
    const report = src('agent/tools/proc-group-report.ts');
    expect(report).toContain("type: 'proc-group:register'");
    expect(report).toContain("type: 'proc-group:exit'");
  });

  it('shell-tools.ts 的 child.on(exit) 中 reportProcGroupExit 位于 if (!bgCmd) return 之前', () => {
    // 剥除注释后再定位，确保注释掉调用行也会触发失败
    const code = src('agent/tools/shell-tools.ts')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    const exitIdx = code.indexOf("child.on('exit'");
    expect(exitIdx).toBeGreaterThan(-1);
    const reportIdx = code.indexOf('reportProcGroupExit(', exitIdx);
    const guardIdx = code.indexOf('if (!bgCmd) return;', exitIdx);
    expect(reportIdx).toBeGreaterThan(exitIdx);
    expect(guardIdx).toBeGreaterThan(reportIdx);
  });

  it('proc-group-report.ts 零业务模块依赖（不 import sandbox / win-process-ownership）', () => {
    const report = src('agent/tools/proc-group-report.ts');
    expect(report).not.toMatch(/from\s+['"][^'"]*sandbox/);
    expect(report).not.toMatch(/from\s+['"][^'"]*win-process-ownership/);
    expect(report).not.toMatch(/from\s+['"]electron['"]/);
  });
});

describe('reapProcessGroups（Windows 引擎在场）', () => {
  it('登记表出清并交给引擎；不再无快照地 spawn taskkill（回归锁 R3）', () => {
    const eng = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnedAt: 1000 });
    vi.mocked(spawn).mockClear();
    reapProcessGroups('s1');
    expect(__registeredForTest().has('s1')).toBe(false);
    expect(eng.reapRound).toHaveBeenCalledWith('s1');
    expect(spawn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('引擎不在场时走原来的路径，登记表照样出清', () => {
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnedAt: 1000 });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    });
    try {
      reapProcessGroups('s1');
      expect(__registeredForTest().has('s1')).toBe(false);
      expect(killSpy).toHaveBeenCalledWith(-42, 0);
    } finally {
      killSpy.mockRestore();
    }
  });

  it('未登记回合调用时幂等不触发引擎，且不影响已登记的其它回合', () => {
    const eng = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's-other', pgid: 77, spawnedAt: 1000 });
    vi.mocked(spawn).mockClear();
    reapProcessGroups('s-missing');
    expect(eng.reapRound).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(__registeredForTest().get('s-other')?.has(77)).toBe(true);
  });

  it('重复调用同一回合不重复触发引擎；单回合多进程登记仅调用一次 reapRound 且不落入 POSIX kill', () => {
    const eng = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnedAt: 1000 });
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 43, spawnedAt: 1005 });
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's2', pgid: 88, spawnedAt: 1010 });
    vi.mocked(spawn).mockClear();
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      reapProcessGroups('s1');
      reapProcessGroups('s1');
      expect(__registeredForTest().has('s1')).toBe(false);
      expect(__registeredForTest().get('s2')?.has(88)).toBe(true);
      expect(eng.reapRound).toHaveBeenCalledTimes(1);
      expect(eng.reapRound).toHaveBeenCalledWith('s1');
      expect(spawn).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });
});
