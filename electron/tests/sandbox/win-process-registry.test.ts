// electron/tests/sandbox/win-process-registry.test.ts
//
// Windows 进程归属引擎接入 process-registry 的契约与行为测试（任务 4 起，任务 5–7 往同文件追加）。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../../src/main/logger';
import type { WinProcessRow, WinSnapshot } from '../../src/main/sandbox/win-process-view';
import {
  OwnershipEngine,
  attribute,
  rootKeyOf,
  WinProcessToolError,
} from '../../src/main/sandbox/win-process-ownership';
import {
  registerFromChildMsg,
  reapProcessGroups,
  sweepTaggedOrphans,
  winEngine,
  listRoundProcessesWin,
  keepRoundProcessWin,
  killRoundProcessWin,
  killKeptProcessesForWorkspace,
  KEEP_LIMIT_PER_WORKSPACE,
  __registeredForTest,
  __keptForTest,
  __winKeptForTest,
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
  keyOfPid: vi.fn((pid: number): string | null => `${pid}:1000`), rootsOfStream: vi.fn(() => []), hasRoots: vi.fn(() => false),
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
    for (const bad of [NaN, Infinity, -Infinity, 0, -5, 1.5, Number.MAX_SAFE_INTEGER + 1, '42']) {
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
    for (const bad of [NaN, Infinity, 0, -1, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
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

/** 工具夹具：登记一个根 42（启动于 1000、退出于 1500），引擎的 refresh 返回对给定快照的归属结果 */
function toolEngine(snapshot: WinSnapshot | Error) {
  const eng = fakeEngine();
  const rootRec = { pid: 42, spawnCalledAt: 1000, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 's1', kept: false };
  const attribution = snapshot instanceof Error ? null : attribute(snapshot, [rootRec], []);
  eng.refresh.mockImplementation(async () => {
    if (snapshot instanceof Error || attribution === null) throw snapshot;
    return { snapshot, attribution };
  });
  eng.keyOfPid.mockImplementation((pid: number) => (pid === 42 ? rootKeyOf(42, 1000) : null));
  __setWinEngineForTest(eng as unknown as OwnershipEngine);
  registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnedAt: 1000 });
  return eng;
}
const NO_DESCENDANTS = snap(9000, []);

describe('三个进程工具（Windows 引擎在场）', () => {
  it('list：快照失败时不清登记表，抛「无法获取进程信息」而不是「不属于本回合」（回归锁 R3）', async () => {
    toolEngine(new Error('超时'));
    await expect(listRoundProcessesWin('s1', 'ws')).rejects.toThrow(/无法获取进程信息.*超时/);
    expect(__registeredForTest().get('s1')?.has(42)).toBe(true);
  });

  it('list：列出存活成员（实录形态）；成员齐全的组不出清', async () => {
    const eng = toolEngine(snap(9000, [row(500, 42, 1200), row(600, 500, 1300)]));
    expect(await listRoundProcessesWin('s1', 'ws')).toEqual([
      { pgid: 42, members: [{ pid: 500, command: 'cmd-500' }, { pid: 600, command: 'cmd-600' }] },
    ]);
    expect(eng.forgetRoot).not.toHaveBeenCalled();
  });

  it('list：零成员的组出清登记并忘根（快照成功才算「全灭」）', async () => {
    const eng = toolEngine(NO_DESCENDANTS);
    expect(await listRoundProcessesWin('s1', 'ws')).toEqual([]);
    expect(__registeredForTest().has('s1')).toBe(false);
    expect(eng.forgetRoot).toHaveBeenCalledWith(42);
  });

  it('kill by port：按端口找到根，击杀闭包顶端；killedGroups 按实际击杀计', async () => {
    const eng = toolEngine(snap(9000, [row(500, 42, 1200), row(600, 500, 1300)], new Map([[8080, [600]]])));
    eng.killRoots.mockResolvedValue({ targets: [{ pid: 500, startMs: 1200 }], outcomes: [{ pid: 500, ok: true }] });
    expect(await killRoundProcessWin('s1', { port: 8080 })).toEqual({ killedGroups: 1, refused: [] });
    expect(eng.killRoots).toHaveBeenCalledWith([rootKeyOf(42, 1000)]);
    expect(eng.forgetRoot).toHaveBeenCalledWith(42);
  });

  it('kill：快照拿不到时不击杀、不回报击杀（回归锁 R3）', async () => {
    const eng = toolEngine(new Error('超时'));
    expect(await killRoundProcessWin('s1', { pid: 500 })).toEqual({ killedGroups: 0, refused: [], error: '无法获取进程信息（超时）' });
    expect(eng.killRoots).not.toHaveBeenCalled();
  });

  it('kill：目标已经不在了——零击杀、出清登记，不谎报', async () => {
    const eng = toolEngine(NO_DESCENDANTS);
    expect(await killRoundProcessWin('s1', { pgid: 42 })).toEqual({ killedGroups: 0, refused: [] });
    expect(eng.killRoots).not.toHaveBeenCalled();
    expect(__registeredForTest().has('s1')).toBe(false);
  });

  it('kill：监听端口属于不可归属的进程（如 System，pid 4）时明确拒绝，不崩溃（Review Focus 3）', async () => {
    toolEngine(snap(9000, [row(4, 4, 1)], new Map([[8080, [4]]])));
    const r = await killRoundProcessWin('s1', { port: 8080 });
    expect(r.killedGroups).toBe(0);
    expect(r.refused).toEqual(['端口 8080 的监听进程不属于本回合进程或本工作空间保留服务']);
  });

  it('keep by port：监听进程属于本回合的根 → 成功并标 kept；keep by pgid 免快照', async () => {
    const byPort = toolEngine(snap(9000, [row(600, 42, 1300)], new Map([[8080, [600]]])));
    expect(await keepRoundProcessWin('s1', 'ws', { port: 8080 })).toEqual({ ok: true, pgid: 42, port: 8080 });
    expect(byPort.setKept).toHaveBeenCalledWith(42, true);

    __clearRegistryForTest();
    const byPgid = toolEngine(NO_DESCENDANTS);
    expect(await keepRoundProcessWin('s1', 'ws', { pgid: 42 })).toEqual({ ok: true, pgid: 42 });
    expect(byPgid.refresh).not.toHaveBeenCalled();
  });

  it('keep by port：同一根已被保留时，按同组另一个端口再 keep 幂等成功并更新端口（回归锁 D1）', async () => {
    toolEngine(snap(9000, [row(600, 42, 1300), row(700, 42, 1400)], new Map([[8080, [600]], [8081, [700]]])));
    expect(await keepRoundProcessWin('s1', 'ws', { port: 8080 })).toEqual({ ok: true, pgid: 42, port: 8080 });
    expect(await keepRoundProcessWin('s1', 'ws', { port: 8081 })).toEqual({ ok: true, pgid: 42, port: 8081 });
    expect(__winKeptForTest().get(rootKeyOf(42, 1000))?.port).toBe(8081);
    expect(__registeredForTest().has('s1')).toBe(false);
  });

  it('keep：已保留的根可在后续回合 / 其它流按 pgid 幂等保留；别的 workspace 仍拒绝', async () => {
    toolEngine(snap(9000, [row(600, 42, 1300)], new Map([[8080, [600]]])));
    expect(await keepRoundProcessWin('s1', 'ws', { port: 8080 })).toEqual({ ok: true, pgid: 42, port: 8080 });
    expect(await keepRoundProcessWin('s2', 'ws', { pgid: 42 })).toEqual({ ok: true, pgid: 42, port: 8080 });
    expect(await keepRoundProcessWin('s2', 'ws2', { pgid: 42 })).toEqual({
      ok: false,
      error: '本回合无可保留的后台进程（先用 bash 后台启动服务）',
    });
  });

  it('越权：别的 workspace 的保留组杀不了', async () => {
    toolEngine(NO_DESCENDANTS);
    await keepRoundProcessWin('s1', 'ws', { pgid: 42 });
    const r = await killRoundProcessWin('s1', { pgid: 42 }, 'ws2');
    expect(r.killedGroups).toBe(0);
    expect(r.refused).toHaveLength(1);
  });
});

describe('三个进程工具补充边界与 R-P11 结算（Windows 引擎在场）', () => {
  it('list：空登记且无本 workspace 保留组时免拍快照直接返回 []；工具快照一律带 { fresh: true }', async () => {
    const eng = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    expect(await listRoundProcessesWin('s-empty', 'ws')).toEqual([]);
    expect(eng.refresh).not.toHaveBeenCalled();

    const eng2 = toolEngine(snap(9000, [row(500, 42, 1200)]));
    await listRoundProcessesWin('s1', 'ws');
    expect(eng2.refresh).toHaveBeenCalledWith({ fresh: true });
  });

  it('list：快照失败抛 WinProcessToolError 且不清保留组；保留组存活列出 kept 与 port，全灭则出清并忘根', async () => {
    const engLive = toolEngine(snap(9000, [row(600, 42, 1300)], new Map([[8080, [600]]])));
    expect(await keepRoundProcessWin('s1', 'ws', { port: 8080 })).toEqual({ ok: true, pgid: 42, port: 8080 });
    expect(engLive.refresh).toHaveBeenCalledWith({ fresh: true });
    expect(await listRoundProcessesWin('s-other', 'ws')).toEqual([
      { pgid: 42, members: [{ pid: 600, command: 'cmd-600' }], kept: true, port: 8080 },
    ]);

    // 快照失败：抛 WinProcessToolError，保留表不清空
    engLive.refresh.mockRejectedValueOnce(new Error('管道超时'));
    await expect(listRoundProcessesWin('s-other', 'ws')).rejects.toBeInstanceOf(WinProcessToolError);
    expect(__winKeptForTest().has(rootKeyOf(42, 1000))).toBe(true);
    expect(__keptForTest().size).toBe(0);
    expect(engLive.forgetRoot).not.toHaveBeenCalled();

    // 快照成功且零成员：保留表出清并 forgetRoot
    engLive.refresh.mockResolvedValueOnce({ snapshot: NO_DESCENDANTS, attribution: attribute(NO_DESCENDANTS, [], []) });
    expect(await listRoundProcessesWin('s-other', 'ws')).toEqual([]);
    expect(__winKeptForTest().has(rootKeyOf(42, 1000))).toBe(false);
    expect(engLive.forgetRoot).toHaveBeenCalledWith(42);
  });

  it('keep：区分「无法获取进程信息」（listeners=null / startMs=null / 监听 pid 不在进程表）与「不属于本回合」', async () => {
    // 1. listeners === null
    toolEngine(snap(9000, [row(600, 42, 1300)]));
    expect(await keepRoundProcessWin('s1', 'ws', { port: 8080 })).toEqual({
      ok: false,
      error: '无法获取进程信息（端口监听信息不可用）',
    });

    // 2. pid 行的 startMs === null
    __clearRegistryForTest();
    toolEngine(snap(9000, [row(600, 42, null)]));
    expect(await keepRoundProcessWin('s1', 'ws', { pid: 600 })).toEqual({
      ok: false,
      error: '无法获取进程信息（进程启动时刻读不到）',
    });

    // 3. 监听 pid 不在进程表（监听表晚于进程表）
    __clearRegistryForTest();
    toolEngine(snap(9000, [], new Map([[8080, [999]]])));
    const rMissingRow = await keepRoundProcessWin('s1', 'ws', { port: 8080 });
    expect(rMissingRow.ok).toBe(false);
    if (!rMissingRow.ok) expect(rMissingRow.error).toMatch(/^无法获取进程信息（/);

    // 4. 监听 pid 的 startMs === null
    __clearRegistryForTest();
    toolEngine(snap(9000, [row(999, 1, null)], new Map([[8080, [999]]])));
    const rNullStart = await keepRoundProcessWin('s1', 'ws', { port: 8080 });
    expect(rNullStart.ok).toBe(false);
    if (!rNullStart.ok) expect(rNullStart.error).toMatch(/^无法获取进程信息（/);

    // 5. 监听 pid 信息齐全但不属于本回合 → 明确返回 POSIX 同款越权文案
    __clearRegistryForTest();
    toolEngine(snap(9000, [row(4, 4, 1)], new Map([[8080, [4]]])));
    expect(await keepRoundProcessWin('s1', 'ws', { port: 8080 })).toEqual({
      ok: false,
      error: '目标进程不属于本回合启动的进程（keep 仅限自己启动的服务）',
    });

    // 6. keep by pid 正常命中
    __clearRegistryForTest();
    const engPid = toolEngine(snap(9000, [row(600, 42, 1300)]));
    expect(await keepRoundProcessWin('s1', 'ws', { pid: 600 })).toEqual({ ok: true, pgid: 42 });
    expect(engPid.setKept).toHaveBeenCalledWith(42, true);
  });

  it('keep：超过每 workspace 保留上限时拒绝', async () => {
    const eng = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    for (let i = 1; i <= KEEP_LIMIT_PER_WORKSPACE + 1; i += 1) {
      registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 100 + i, spawnedAt: 1000 });
    }
    for (let i = 1; i <= KEEP_LIMIT_PER_WORKSPACE; i += 1) {
      expect(await keepRoundProcessWin('s1', 'ws', { pgid: 100 + i })).toEqual({ ok: true, pgid: 100 + i });
    }
    const over = await keepRoundProcessWin('s1', 'ws', { pgid: 100 + KEEP_LIMIT_PER_WORKSPACE + 1 });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error).toContain(`上限 ${KEEP_LIMIT_PER_WORKSPACE}`);
  });

  it('kill：区分「无法获取进程信息」（listeners=null / startMs=null / 监听 pid 不在进程表）、空监听与不存在 pid', async () => {
    // 1. listeners === null
    const eng1 = toolEngine(snap(9000, [row(500, 42, 1200)]));
    expect(await killRoundProcessWin('s1', { port: 8080 })).toEqual({
      killedGroups: 0,
      refused: [],
      error: '无法获取进程信息（端口监听信息不可用）',
    });
    expect(eng1.killRoots).not.toHaveBeenCalled();

    // 2. target.pid 的 startMs === null
    __clearRegistryForTest();
    toolEngine(snap(9000, [row(500, 42, null)]));
    expect(await killRoundProcessWin('s1', { pid: 500 })).toEqual({
      killedGroups: 0,
      refused: [],
      error: '无法获取进程信息（进程启动时刻读不到）',
    });

    // 3. target.pid 不存在 → refused
    __clearRegistryForTest();
    toolEngine(snap(9000, []));
    expect(await killRoundProcessWin('s1', { pid: 999 })).toEqual({
      killedGroups: 0,
      refused: ['pid 999 不存在'],
    });

    // 4. target.port 监听 pid 不在 rows → 无法获取进程信息
    __clearRegistryForTest();
    toolEngine(snap(9000, [], new Map([[8080, [999]]])));
    const rMissing = await killRoundProcessWin('s1', { port: 8080 });
    expect(rMissing.killedGroups).toBe(0);
    expect(rMissing.refused).toEqual([]);
    expect(rMissing.error).toMatch(/^无法获取进程信息（/);

    // 5. target.port 监听 pid 的 startMs === null → 无法获取进程信息
    __clearRegistryForTest();
    toolEngine(snap(9000, [row(999, 1, null)], new Map([[8080, [999]]])));
    const rNullStart = await killRoundProcessWin('s1', { port: 8080 });
    expect(rNullStart.killedGroups).toBe(0);
    expect(rNullStart.refused).toEqual([]);
    expect(rNullStart.error).toMatch(/^无法获取进程信息（/);

    // 6. target.port 无监听（空监听表）→ 零击杀、无拒绝、无报错
    __clearRegistryForTest();
    const engEmpty = toolEngine(snap(9000, [row(500, 42, 1200)], new Map()));
    expect(await killRoundProcessWin('s1', { port: 8080 })).toEqual({ killedGroups: 0, refused: [] });
    expect(engEmpty.killRoots).not.toHaveBeenCalled();
  });

  it('kill R-P11：顶端回报 gone / reused 且覆盖活后代时，不 forgetRoot、不清登记表并报错', async () => {
    for (const status of ['gone', 'reused'] as const) {
      __clearRegistryForTest();
      const eng = toolEngine(snap(9000, [row(500, 42, 1200), row(600, 500, 1300)], new Map([[8080, [600]]])));
      eng.killRoots.mockResolvedValue({
        targets: [{ pid: 500, startMs: 1200 }],
        outcomes: [{ pid: 500, ok: true, status }],
      });
      const r = await killRoundProcessWin('s1', { port: 8080 });
      expect(r.killedGroups).toBe(0);
      expect(r.refused).toEqual([]);
      expect(r.error).toBeTruthy();
      expect(eng.forgetRoot).not.toHaveBeenCalled();
      expect(__registeredForTest().get('s1')?.has(42)).toBe(true);
    }
  });

  it('kill：击杀目标 ok=false 或 killRoots 抛异常时不 forgetRoot、不清表并透出 error', async () => {
    const engFail = toolEngine(snap(9000, [row(500, 42, 1200)], new Map([[8080, [500]]])));
    engFail.killRoots.mockResolvedValue({
      targets: [{ pid: 500, startMs: 1200 }],
      outcomes: [{ pid: 500, ok: false, status: 'kill', error: '拒绝访问' }],
    });
    const rFail = await killRoundProcessWin('s1', { port: 8080 });
    expect(rFail).toEqual({ killedGroups: 0, refused: [], error: '拒绝访问' });
    expect(engFail.forgetRoot).not.toHaveBeenCalled();
    expect(__registeredForTest().get('s1')?.has(42)).toBe(true);

    __clearRegistryForTest();
    const engThrow = toolEngine(snap(9000, [row(500, 42, 1200)], new Map([[8080, [500]]])));
    engThrow.killRoots.mockRejectedValue(new Error('脚本异常'));
    const rThrow = await killRoundProcessWin('s1', { port: 8080 });
    expect(rThrow).toEqual({ killedGroups: 0, refused: [], error: '无法获取进程信息（脚本异常）' });
    expect(engThrow.forgetRoot).not.toHaveBeenCalled();
    expect(__registeredForTest().get('s1')?.has(42)).toBe(true);
  });

  it('kill：两根同时按端口命中，一根成功一根失败 → 仅成功根出清并 forgetRoot，killedGroups=1 且带 error', async () => {
    const eng = fakeEngine();
    const rootA = { pid: 42, spawnCalledAt: 1000, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 's1', kept: false };
    const rootB = { pid: 43, spawnCalledAt: 1000, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 's1', kept: false };
    const snapshot = snap(9000, [row(500, 42, 1200), row(700, 43, 1200)], new Map([[8080, [500, 700]]]));
    const attribution = attribute(snapshot, [rootA, rootB], []);
    eng.refresh.mockResolvedValue({ snapshot, attribution });
    eng.keyOfPid.mockImplementation((pid: number) => (pid === 42 || pid === 43 ? rootKeyOf(pid, 1000) : null));
    eng.killRoots.mockResolvedValue({
      targets: [{ pid: 500, startMs: 1200 }, { pid: 700, startMs: 1200 }],
      outcomes: [
        { pid: 500, ok: true, status: 'kill', killed: 1 },
        { pid: 700, ok: false, status: 'kill', error: '拒绝访问' },
      ],
    });
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnedAt: 1000 });
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 43, spawnedAt: 1000 });

    const r = await killRoundProcessWin('s1', { port: 8080 });
    expect(r).toEqual({ killedGroups: 1, refused: [], error: '拒绝访问' });
    expect(eng.forgetRoot).toHaveBeenCalledTimes(1);
    expect(eng.forgetRoot).toHaveBeenCalledWith(42);
    expect(__registeredForTest().get('s1')?.has(42)).toBe(false);
    expect(__registeredForTest().get('s1')?.has(43)).toBe(true);
  });

  it('联调真实 OwnershipEngine：register + exit → list → keep(port) → 后续回合 kill(port) 核对身份并忘根', async () => {
    const killedTargets: Array<{ pid: number; startMs: number }> = [];
    const realEng = new OwnershipEngine({
      view: {
        snapshot: async () => snap(9000, [row(500, 42, 1200), row(600, 500, 1300)], new Map([[8080, [600]]])),
      },
      ledger: { load: () => ({ version: 1, roots: [], observed: [] }), save: () => {} },
      kill: async (targets) => {
        killedTargets.push(...targets);
        return targets.map((t) => ({ pid: t.pid, ok: true, status: 'kill' as const, killed: 2 }));
      },
      log: () => {},
    });
    __setWinEngineForTest(realEng);
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnCalledAt: 990, spawnedAt: 1000 });
    registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 42, exitedAt: 1500 });

    expect(await listRoundProcessesWin('s1', 'ws')).toEqual([
      { pgid: 42, members: [{ pid: 500, command: 'cmd-500' }, { pid: 600, command: 'cmd-600' }] },
    ]);
    expect(await keepRoundProcessWin('s1', 'ws', { port: 8080 })).toEqual({ ok: true, pgid: 42, port: 8080 });
    expect(__registeredForTest().has('s1')).toBe(false);
    expect(__winKeptForTest().get(rootKeyOf(42, 1000))?.workspaceId).toBe('ws');

    // 后续回合 s2 同 workspace 按端口关闭保留服务
    expect(await killRoundProcessWin('s2', { port: 8080 }, 'ws')).toEqual({ killedGroups: 1, refused: [] });
    expect(killedTargets).toEqual([{ pid: 500, startMs: 1200 }]);
    expect(__winKeptForTest().has(rootKeyOf(42, 1000))).toBe(false);
    expect(realEng.hasRoots()).toBe(false);
  });

  it('R-P7 保护：spawnedAt > snapshot.takenAt 的新根在 list（登记组与保留组）和 kill 的 0 成员路径均不出清、不 forgetRoot', async () => {
    // 1. list 回合登记组：快照开拍于 5000，根登记于 6000（未参与本拍）
    const engList = fakeEngine();
    const snap5000 = snap(5000, []);
    engList.refresh.mockResolvedValue({ snapshot: snap5000, attribution: attribute(snap5000, [], []) });
    engList.keyOfPid.mockImplementation((pid: number) => (pid === 42 ? rootKeyOf(42, 6000) : null));
    __setWinEngineForTest(engList as unknown as OwnershipEngine);
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnedAt: 6000 });

    expect(await listRoundProcessesWin('s1', 'ws')).toEqual([]);
    expect(__registeredForTest().get('s1')?.has(42)).toBe(true);
    expect(engList.forgetRoot).not.toHaveBeenCalled();

    // 2. kill 0 成员路径：未参与本拍的新根不出清、不 forgetRoot
    expect(await killRoundProcessWin('s1', { pgid: 42 }, 'ws')).toEqual({ killedGroups: 0, refused: [] });
    expect(engList.killRoots).not.toHaveBeenCalled();
    expect(__registeredForTest().get('s1')?.has(42)).toBe(true);
    expect(engList.forgetRoot).not.toHaveBeenCalled();

    // 3. list 保留组：未参与本拍的保留根同样不出清、不 forgetRoot
    expect(await keepRoundProcessWin('s1', 'ws', { pgid: 42 })).toEqual({ ok: true, pgid: 42 });
    expect(await listRoundProcessesWin('s-other', 'ws')).toEqual([]);
    expect(__winKeptForTest().has(rootKeyOf(42, 6000))).toBe(true);
    expect(engList.forgetRoot).not.toHaveBeenCalled();
  });

  it('PID 复用保护：await killRoots 期间同 PID 被新根接管（keyOfPid 变化）时不误清登记表、不 forgetRoot', async () => {
    let currentKey = rootKeyOf(42, 1000);
    const eng = fakeEngine();
    const rootOld = { pid: 42, spawnCalledAt: 1000, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 's1', kept: false };
    const snapshot = snap(9000, [row(500, 42, 1200)]);
    const attribution = attribute(snapshot, [rootOld], []);
    eng.refresh.mockResolvedValue({ snapshot, attribution });
    eng.keyOfPid.mockImplementation((pid: number) => (pid === 42 ? currentKey : null));
    eng.killRoots.mockImplementation(async () => {
      // 模拟击杀等待期间旧根退出且 Windows 将 PID 42 复用于新根
      currentKey = rootKeyOf(42, 9500);
      return {
        targets: [{ pid: 500, startMs: 1200 }],
        outcomes: [{ pid: 500, ok: true, status: 'kill', killed: 1 }],
      };
    });
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnedAt: 1000 });

    expect(await killRoundProcessWin('s1', { pgid: 42 }, 'ws')).toEqual({ killedGroups: 1, refused: [] });
    expect(eng.forgetRoot).not.toHaveBeenCalled();
    expect(__registeredForTest().get('s1')?.has(42)).toBe(true);
  });

  it('跨工作空间隔离：ws2 或未传 workspaceId 的回合出清复用同 PID 42 时，ws1 的保留条目完好保留', async () => {
    // 场景 A：ws2 经 0 成员路径出清
    const engA = toolEngine(NO_DESCENDANTS);
    expect(await keepRoundProcessWin('s1', 'ws1', { pgid: 42 })).toEqual({ ok: true, pgid: 42 });
    expect(__winKeptForTest().get(rootKeyOf(42, 1000))?.workspaceId).toBe('ws1');

    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's2', pgid: 42, spawnedAt: 1000 });
    expect(await killRoundProcessWin('s2', { pgid: 42 }, 'ws2')).toEqual({ killedGroups: 0, refused: [] });
    expect(__registeredForTest().has('s2')).toBe(false);
    expect(__winKeptForTest().get(rootKeyOf(42, 1000))?.workspaceId).toBe('ws1');
    expect(engA.killRoots).not.toHaveBeenCalled();

    // 场景 B：未传 workspaceId 的回合经击杀成功路径出清
    __clearRegistryForTest();
    const engB = toolEngine(snap(9000, [row(500, 42, 1200)]));
    expect(await keepRoundProcessWin('s1', 'ws1', { pgid: 42 })).toEqual({ ok: true, pgid: 42 });
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's3', pgid: 42, spawnedAt: 1000 });
    engB.killRoots.mockResolvedValue({
      targets: [{ pid: 500, startMs: 1200 }],
      outcomes: [{ pid: 500, ok: true, status: 'kill', killed: 1 }],
    });
    expect(await killRoundProcessWin('s3', { pgid: 42 })).toEqual({ killedGroups: 1, refused: [] });
    expect(__registeredForTest().has('s3')).toBe(false);
    expect(__winKeptForTest().get(rootKeyOf(42, 1000))?.workspaceId).toBe('ws1');
  });

  it('I1 真实 OwnershipEngine 跨工作空间 PID 复用联调：按 RootKey 隔离保留/列举/击杀与迟到退出', async () => {
    const killedTargets: Array<{ pid: number; startMs: number }> = [];
    const sharedSnap = () =>
      snap(
        9000,
        [
          row(600, 42, 1200), // ws1/s1 42:1000 的服务（监听 8080）
          row(42, 1, 5000), // ws2/s2 复用 pid=42 的新 shell
          row(900, 42, 5200), // ws2/s2 的子进程
        ],
        new Map([[8080, [600]]]),
      );

    const makeScenario = () => {
      killedTargets.length = 0;
      const realEng = new OwnershipEngine({
        view: { snapshot: async () => sharedSnap() },
        ledger: { load: () => ({ version: 1, roots: [], observed: [] }), save: () => {} },
        kill: async (targets) => {
          killedTargets.push(...targets);
          return targets.map((t) => ({ pid: t.pid, ok: true, status: 'kill' as const, killed: 1 }));
        },
        log: () => {},
      });
      __setWinEngineForTest(realEng);
      // ws1/s1 起 shell 42:1000 → 服务 600 监听 8080 → shell 退出
      registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnCalledAt: 990, spawnedAt: 1000 });
      registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 42, exitedAt: 1500 });
      return realEng;
    };

    // 场景 1：ws1 keep → ws2 复用 pid=42 并也 keep → 校验 list、双保留互不覆盖、s1 迟到 exit 不串流、ws1 kill(pgid) 不伤 ws2
    const eng1 = makeScenario();
    expect(await keepRoundProcessWin('s1', 'ws1', { port: 8080 })).toEqual({ ok: true, pgid: 42, port: 8080 });

    // ws2/s2 启动新 shell 复用 pid=42（42:5000）
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's2', pgid: 42, spawnCalledAt: 4990, spawnedAt: 5000 });

    // ③ ws1 list 只列 600，绝不把 ws2 的 42 / 900 错列进来
    expect(await listRoundProcessesWin('s1b', 'ws1')).toEqual([
      { pgid: 42, members: [{ pid: 600, command: 'cmd-600' }], kept: true, port: 8080 },
    ]);

    // ④ ws2 也保留 42:5000，不得覆盖 ws1 的保留项
    expect(await keepRoundProcessWin('s2', 'ws2', { pgid: 42 })).toEqual({ ok: true, pgid: 42 });
    expect(__winKeptForTest().get(rootKeyOf(42, 1000))?.workspaceId).toBe('ws1');
    expect(__winKeptForTest().get(rootKeyOf(42, 5000))?.workspaceId).toBe('ws2');
    expect(await listRoundProcessesWin('s1b', 'ws1')).toEqual([
      { pgid: 42, members: [{ pid: 600, command: 'cmd-600' }], kept: true, port: 8080 },
    ]);
    expect(await listRoundProcessesWin('s2b', 'ws2')).toEqual([
      { pgid: 42, members: [{ pid: 42, command: 'cmd-42' }, { pid: 900, command: 'cmd-900' }], kept: true },
    ]);

    // ⑤ s1 迟到的 proc-group:exit 不把 exitedAt 错写到 s2 的 42:5000 上
    expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 42, exitedAt: 1600 })).toBe(true);
    expect(eng1.rootsOfStream('s1')[0]?.exitedAt).toBe(1600);
    expect(eng1.rootsOfStream('s2')[0]?.exitedAt).toBeNull();

    // ① ws1 按 pgid: 42 击杀：只杀 42:1000 的 600，绝不杀 ws2 的 42:5000 / 900
    expect(await killRoundProcessWin('s1b', { pgid: 42 }, 'ws1')).toEqual({ killedGroups: 1, refused: [] });
    expect(killedTargets).toEqual([{ pid: 600, startMs: 1200 }]);
    expect(eng1.rootsOfStream('s1')).toEqual([]);
    expect(eng1.rootsOfStream('s2').map((r) => rootKeyOf(r.pid, r.spawnedAt))).toEqual([rootKeyOf(42, 5000)]);

    // 场景 2：② ws1 按 port: 8080 击杀：即使 ws2 已复用 pid=42，仍能正常找到并杀掉 600 且不伤 ws2
    __clearRegistryForTest();
    const eng2 = makeScenario();
    expect(await keepRoundProcessWin('s1', 'ws1', { port: 8080 })).toEqual({ ok: true, pgid: 42, port: 8080 });
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's2', pgid: 42, spawnCalledAt: 4990, spawnedAt: 5000 });

    expect(await killRoundProcessWin('s1b', { port: 8080 }, 'ws1')).toEqual({ killedGroups: 1, refused: [] });
    expect(killedTargets).toEqual([{ pid: 600, startMs: 1200 }]);
    expect(eng2.rootsOfStream('s1')).toEqual([]);
    expect(eng2.rootsOfStream('s2').map((r) => rootKeyOf(r.pid, r.spawnedAt))).toEqual([rootKeyOf(42, 5000)]);
  });

  it('I4 并发刷新快照错位锁：killRoundProcessWin 拿到快照后即使并发刷新改写引擎 this.last，仍严格按原快照击杀', async () => {
    const killedTargets: Array<{ pid: number; startMs: number }> = [];
    const snap1 = snap(9000, [row(500, 42, 1200)], new Map([[8080, [500]]]));
    const snap2 = snap(10000, []); // 并发到来的另一张快照，覆盖了引擎 this.last
    let call = 0;
    const realEng = new OwnershipEngine({
      view: {
        snapshot: async () => {
          call += 1;
          return call === 1 ? snap1 : snap2;
        },
      },
      ledger: { load: () => ({ version: 1, roots: [], observed: [] }), save: () => {} },
      kill: async (targets) => {
        killedTargets.push(...targets);
        return targets.map((t) => ({ pid: t.pid, ok: true, status: 'kill' as const, killed: 1 }));
      },
      log: () => {},
    });
    const origRefresh = realEng.refresh.bind(realEng);
    vi.spyOn(realEng, 'refresh').mockImplementationOnce(async (opts) => {
      const first = await origRefresh(opts);
      // 模拟在 killRoundProcessWin 收到 first 之后、调用 kill 之前，并发刷新把 this.last 改成了 snap2
      await origRefresh({ fresh: true });
      return first;
    });
    __setWinEngineForTest(realEng);
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnCalledAt: 990, spawnedAt: 1000 });
    registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 42, exitedAt: 1500 });

    const r = await killRoundProcessWin('s1', { port: 8080 }, 'ws1');
    expect(r).toEqual({ killedGroups: 1, refused: [] });
    expect(killedTargets).toEqual([{ pid: 500, startMs: 1200 }]);
  });
});

describe('sweepTaggedOrphans（Windows 引擎在场）', () => {
  it('引擎在场：异步发起 boot 清扫并返回零计数，不抛', async () => {
    const eng = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    expect(sweepTaggedOrphans(['/tmp/ws'])).toEqual({ scanned: 0, killed: 0 });
    await vi.waitFor(() => expect(eng.sweep).toHaveBeenCalledWith('boot'));
  });

  it('引擎在场且 sweep(boot) 异步 reject：同步仍返回零计数、记录告警且不触发 unhandledRejection', async () => {
    const eng = fakeEngine();
    eng.sweep.mockRejectedValueOnce(new Error('台账读取异常'));
    eng.sweep.mockRejectedValueOnce('通道中断');
    __setWinEngineForTest(eng as unknown as OwnershipEngine);

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      expect(sweepTaggedOrphans(['/tmp/ws'])).toEqual({ scanned: 0, killed: 0 });
      await vi.waitFor(() => {
        expect(eng.sweep).toHaveBeenCalledWith('boot');
        expect(warnSpy).toHaveBeenCalledWith('Windows 启动清扫异常', { error: '台账读取异常' });
      });

      expect(sweepTaggedOrphans()).toEqual({ scanned: 0, killed: 0 });
      await vi.waitFor(() => {
        expect(eng.sweep).toHaveBeenCalledTimes(2);
        expect(warnSpy).toHaveBeenCalledWith('Windows 启动清扫异常', { error: '通道中断' });
      });

      // 等待一轮宏任务，确保事件循环完成 unhandledRejection 检查
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      warnSpy.mockRestore();
    }
  });

  it('联调真实 OwnershipEngine：加载上一轮台账后异步按 boot 清扫回收残留进程并清空台账', async () => {
    const killedTargets: Array<{ pid: number; startMs: number }> = [];
    let savedRoots = 1;
    const realEng = new OwnershipEngine({
      view: {
        snapshot: async () => snap(5000, [row(501, 42, 1200)]),
      },
      ledger: {
        load: () => ({
          version: 1,
          roots: [{
            pid: 42,
            spawnCalledAt: 990,
            spawnedAt: 1000,
            exitedAt: 1500,
            lastSeenAt: null,
            streamSessionId: 'prev-session',
            kept: true,
          }],
          observed: [],
        }),
        save: (ledger) => {
          savedRoots = ledger.roots.length;
        },
      },
      kill: async (targets) => {
        killedTargets.push(...targets);
        return targets.map((t) => ({ pid: t.pid, ok: true, status: 'kill' as const, killed: 1 }));
      },
      log: () => {},
    });
    __setWinEngineForTest(realEng);

    expect(sweepTaggedOrphans()).toEqual({ scanned: 0, killed: 0 });
    await vi.waitFor(() => {
      expect(killedTargets).toEqual([{ pid: 501, startMs: 1200 }]);
      expect(savedRoots).toBe(0);
      expect(realEng.hasRoots()).toBe(false);
    });
  });
});

// 工作空间删除的后收尾（设计 2026-12-19 U5）：被删空间保留的服务一并结束。
// Windows 路径交归属引擎按精确 RootKey 击杀——与 process_kill 关闭保留组共用同一段后半程
// （拍快照 → killRootsWithSnapshot → R-P11 结算 → 出清保留表 + 忘根）。
// macOS 上只能用假引擎 / 真实 OwnershipEngine 换假视图覆盖，Windows 真机待负责人复验。
describe('killKeptProcessesForWorkspace（工作空间删除后收尾，Windows 引擎在场）', () => {
  const DEL_KEY = rootKeyOf(42, 1000);
  const STAY_KEY = rootKeyOf(43, 1000);

  /**
   * 两个工作空间各保留一个根的夹具：ws-del 的 42:1000（服务进程，默认 500，可带后代）、
   * ws-stay 的 43:1000（服务进程 700）；两个 shell 都已退出（exitedAt=1500）——
   * 与 toolEngine 同一形态（实录：shell 退出、服务孤儿化）。
   */
  function twoWorkspaces(eng: FakeEngine, delRows: WinProcessRow[] = [row(500, 42, 1200)]): void {
    const rootA = { pid: 42, spawnCalledAt: 1000, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 's1', kept: false };
    const rootB = { pid: 43, spawnCalledAt: 1000, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 's2', kept: false };
    const snapshot = snap(9000, [...delRows, row(700, 43, 1200)]);
    eng.refresh.mockResolvedValue({ snapshot, attribution: attribute(snapshot, [rootA, rootB], []) });
    eng.keyOfPid.mockImplementation((pid: number) => (pid === 42 || pid === 43 ? rootKeyOf(pid, 1000) : null));
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnedAt: 1000 });
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's2', pgid: 43, spawnedAt: 1000 });
  }

  async function keepBoth(): Promise<void> {
    expect(await keepRoundProcessWin('s1', 'ws-del', { pgid: 42 })).toEqual({ ok: true, pgid: 42 });
    expect(await keepRoundProcessWin('s2', 'ws-stay', { pgid: 43 })).toEqual({ ok: true, pgid: 43 });
    expect(__winKeptForTest().size).toBe(2);
  }

  it('只把该工作空间的保留根交给引擎击杀；别的空间的保留根与引擎根都不动', async () => {
    vi.mocked(spawn).mockClear();
    const eng = fakeEngine();
    twoWorkspaces(eng);
    await keepBoth();
    eng.killRoots.mockResolvedValue({
      targets: [{ pid: 500, startMs: 1200 }],
      outcomes: [{ pid: 500, ok: true, status: 'kill', killed: 1 }],
    });

    expect(await killKeptProcessesForWorkspace('ws-del')).toEqual({ killed: 1, errors: [] });

    // 快照一律带 { fresh: true }；交给引擎的只有被删空间的那一个精确根
    expect(eng.refresh).toHaveBeenCalledWith({ fresh: true });
    expect(eng.killRoots).toHaveBeenCalledTimes(1);
    expect(eng.killRoots).toHaveBeenCalledWith([DEL_KEY]);
    expect(eng.forgetRoot).toHaveBeenCalledTimes(1);
    expect(eng.forgetRoot).toHaveBeenCalledWith(42);
    expect(__winKeptForTest().has(DEL_KEY)).toBe(false);
    expect(__winKeptForTest().get(STAY_KEY)?.workspaceId).toBe('ws-stay');
    // 不无快照地 spawn taskkill（回归锁 R3 同款）
    expect(spawn).not.toHaveBeenCalled();
  });

  it('联调真实 OwnershipEngine：按精确 RootKey 击杀并忘根；另一空间的保留根仍在册', async () => {
    const killedTargets: Array<{ pid: number; startMs: number }> = [];
    const realEng = new OwnershipEngine({
      view: { snapshot: async () => snap(9000, [row(500, 42, 1200), row(700, 43, 1200)]) },
      ledger: { load: () => ({ version: 1, roots: [], observed: [] }), save: () => {} },
      kill: async (targets) => {
        killedTargets.push(...targets);
        return targets.map((t) => ({ pid: t.pid, ok: true, status: 'kill' as const, killed: 1 }));
      },
      log: () => {},
    });
    __setWinEngineForTest(realEng);
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnCalledAt: 990, spawnedAt: 1000 });
    registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 42, exitedAt: 1500 });
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's2', pgid: 43, spawnCalledAt: 990, spawnedAt: 1000 });
    registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's2', pgid: 43, exitedAt: 1500 });
    expect(await keepRoundProcessWin('s1', 'ws-del', { pgid: 42 })).toEqual({ ok: true, pgid: 42 });
    expect(await keepRoundProcessWin('s2', 'ws-stay', { pgid: 43 })).toEqual({ ok: true, pgid: 43 });

    expect(await killKeptProcessesForWorkspace('ws-del')).toEqual({ killed: 1, errors: [] });

    // 只杀了 42:1000 的服务 500；43:1000 的 700 与 shell 43 都没碰
    expect(killedTargets).toEqual([{ pid: 500, startMs: 1200 }]);
    expect(__winKeptForTest().has(DEL_KEY)).toBe(false);
    expect(realEng.hasRootKey(DEL_KEY)).toBe(false);
    expect(realEng.rootsOfStream('s2').map((r) => rootKeyOf(r.pid, r.spawnedAt))).toEqual([STAY_KEY]);
    expect(__winKeptForTest().get(STAY_KEY)?.workspaceId).toBe('ws-stay');
  });

  it('该空间没有保留根 → 免拍快照 { killed: 0, errors: [] }，别的空间的保留表原样', async () => {
    const eng = fakeEngine();
    twoWorkspaces(eng);
    await keepBoth();
    const before = __winKeptForTest();

    expect(await killKeptProcessesForWorkspace('ws-none')).toEqual({ killed: 0, errors: [] });

    // 没有保留服务时不拍快照（删除工作空间不该白跑一次 PowerShell）、不碰引擎
    expect(eng.refresh).not.toHaveBeenCalled();
    expect(eng.killRoots).not.toHaveBeenCalled();
    expect(eng.forgetRoot).not.toHaveBeenCalled();
    expect(__winKeptForTest()).toEqual(before);
  });

  it('结束不掉的两种形态——快照失败 / 顶端已退出（R-P11）：零击杀、保留表不清、errors 说明原因', async () => {
    // 1. 快照失败：不击杀、不清保留表
    const engFail = fakeEngine();
    twoWorkspaces(engFail);
    await keepBoth();
    engFail.refresh.mockRejectedValue(new Error('超时'));
    expect(await killKeptProcessesForWorkspace('ws-del')).toEqual({
      killed: 0,
      errors: ['无法获取进程信息（超时）'],
    });
    expect(engFail.killRoots).not.toHaveBeenCalled();
    expect(engFail.forgetRoot).not.toHaveBeenCalled();
    expect(__winKeptForTest().get(DEL_KEY)?.workspaceId).toBe('ws-del');

    // 2. 顶端在快照到击杀之间自行退出（gone）：活后代 600 未能确认终止——
    //    保留条目与引擎根都留着（R-P11），errors 交调用方 warn 留痕
    __clearRegistryForTest();
    const engGone = fakeEngine();
    twoWorkspaces(engGone, [row(500, 42, 1200), row(600, 500, 1300)]);
    await keepBoth();
    engGone.killRoots.mockResolvedValue({
      targets: [{ pid: 500, startMs: 1200 }],
      outcomes: [{ pid: 500, ok: true, status: 'gone' }],
    });
    const rGone = await killKeptProcessesForWorkspace('ws-del');
    expect(rGone.killed).toBe(0);
    expect(rGone.errors).toHaveLength(1);
    expect(rGone.errors[0]).toContain('未能确认终止');
    expect(engGone.forgetRoot).not.toHaveBeenCalled();
    expect(__winKeptForTest().get(DEL_KEY)?.workspaceId).toBe('ws-del');
  });
});
