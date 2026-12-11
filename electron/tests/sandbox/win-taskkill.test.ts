// electron/tests/sandbox/win-taskkill.test.ts
//
// Windows 核对身份的击杀器（sandbox/win-taskkill.ts）行为锁——设计
// docs/specs/2026-12-11-windows-process-ownership-design.md §5.6 / D18 / 附录 A R-P8，计划任务 3。
//
// 覆盖面：
//   - buildKillScript：嵌入目标、核对启动时刻、逐跳因果树杀、禁 taskkill /T、空目标返回空串
//   - parseKillResult：gone / reused / kill 三态、单元素对象折叠、skipped 不计入 killed、垃圾输出抛错
//   - createTaskKillKiller：一次 PowerShell 调用、空目标跳过、失败全目标记错、EXIT_WAIT_MS 轮询仍存活
//   - 补充：参数防注入校验、不回显原始 stdout、多 kill 目标按 root 归账、reused / gone 不轮询 isAlive、
//     延迟退出提前返回、多目标混合、自定义超时与现读 shell、runner 异常兜底
//
// 位置约定：前三个 describe 是任务书原文（逐字）；其后标「补充」的是任务书之外加的边界与错误路径用例。
//
// Mock 纪律（momo-test-rules）：只注入进程边界（SnapshotRunner / isAlive / shell）；脚本构造、结果解析、
// 轮询状态机全部走真实实现。
import { describe, it, expect, vi } from 'vitest';
import {
  buildKillScript, parseKillResult, createTaskKillKiller,
  KILL_SCRIPT_TIMEOUT_MS, EXIT_WAIT_MS,
  type KillTargetStatus,
} from '../../src/main/sandbox/win-taskkill';
import type { SnapshotRunner } from '../../src/main/sandbox/win-process-view';

const T = [{ pid: 11, startMs: 1000 }, { pid: 22, startMs: 2000 }];

describe('buildKillScript', () => {
  it('把目标（pid + 启动时刻）嵌进脚本；核对启动时刻之后才动手；树杀逐跳看父子因果，不用 taskkill /T 的盲走（D18）', () => {
    const s = buildKillScript(T);
    expect(s).toContain('[{"pid":11,"startMs":1000},{"pid":22,"startMs":2000}]');
    expect(s).toContain('Get-Process');
    expect(s).toContain('StartTime');
    expect(s).toContain('Win32_Process');
    expect(s).toContain('taskkill.exe /PID');
    expect(s).not.toMatch(/taskkill\.exe[^\n]*\/T/);
  });
  it('空目标返回空串——调用方据此不发 PowerShell', () => {
    expect(buildKillScript([])).toBe('');
  });
});

describe('parseKillResult', () => {
  it('gone / reused 都算成功（目标已不在，或 pid 现在是别的进程——不动它）；kill 看 kills 里的结果，跳过的后代未动手不计入 killed', () => {
    const json = JSON.stringify({
      states: [{ pid: 11, status: 'reused' }, { pid: 22, status: 'kill' }],
      kills: [{ pid: 22, ok: true }, { pid: 33, ok: true }, { pid: 44, ok: false, error: 'exit 128' }],
      skipped: [55],
    });
    expect(parseKillResult(json, T)).toEqual([
      { pid: 11, ok: true, status: 'reused' },
      { pid: 22, ok: false, status: 'kill', error: 'exit 128', killed: 2 },
    ]);
  });
  it('三个键只有一个元素、被折叠成对象时也认；垃圾输出抛错', () => {
    const one = JSON.stringify({ states: { pid: 11, status: 'gone' }, kills: [], skipped: [] });
    expect(parseKillResult(one, [{ pid: 11, startMs: 1 }])).toEqual([{ pid: 11, ok: true, status: 'gone' }]);
    expect(() => parseKillResult('nope', T)).toThrow();
  });
});

describe('createTaskKillKiller', () => {
  const okJson = JSON.stringify({ states: [{ pid: 11, status: 'kill' }], kills: [{ pid: 11, ok: true }], skipped: [] });

  it('一次 PowerShell 调用处理全部目标：-NoProfile -NonInteractive -Command <序言 + 脚本>，带超时', async () => {
    const run = vi.fn<SnapshotRunner>().mockResolvedValue({ code: 0, stdout: okJson, stderr: '' });
    const k = createTaskKillKiller({ run, shell: () => 'powershell.exe', isAlive: () => false });
    expect(await k([{ pid: 11, startMs: 1000 }])).toEqual([{ pid: 11, ok: true, status: 'kill', killed: 1 }]);
    expect(run).toHaveBeenCalledTimes(1);
    const [shell, args, timeoutMs] = run.mock.calls[0]!;
    expect(shell).toBe('powershell.exe');
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(args[3]).toContain('[{"pid":11,"startMs":1000}]');
    expect(args[3]).toContain('[Console]::OutputEncoding');
    expect(timeoutMs).toBe(KILL_SCRIPT_TIMEOUT_MS);
  });
  it('空目标不发 PowerShell', async () => {
    const run = vi.fn<SnapshotRunner>();
    expect(await createTaskKillKiller({ run, shell: () => 'powershell.exe', isAlive: () => false })([])).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
  it('PowerShell 失败（非零退出 / 超时 / 输出解析不了）→ 全部目标记失败并带原因，不算已回收（Review Focus 4）', async () => {
    const failures = [
      { code: 128, stdout: '', stderr: '拒绝访问' },
      { code: null, stdout: '', stderr: '' },
      { code: 0, stdout: 'garbage', stderr: '' },
    ];
    for (const ret of failures) {
      const k = createTaskKillKiller({ run: async () => ret, shell: () => 'powershell.exe', isAlive: () => true });
      const [r] = await k([{ pid: 11, startMs: 1000 }]);
      expect(r?.ok).toBe(false);
      expect(r?.error).toBeTruthy();
    }
  });
  it('脚本说杀了、对方却还活着：等到 EXIT_WAIT_MS 仍活则记失败', async () => {
    vi.useFakeTimers();
    try {
      const run: SnapshotRunner = async () => ({ code: 0, stdout: okJson, stderr: '' });
      const k = createTaskKillKiller({ run, shell: () => 'powershell.exe', isAlive: () => true, exitWaitMs: EXIT_WAIT_MS });
      const p = k([{ pid: 11, startMs: 1000 }]);
      await vi.advanceTimersByTimeAsync(EXIT_WAIT_MS + 200);
      const [r] = await p;
      expect(r?.ok).toBe(false);
      expect(r?.error).toMatch(/仍存活/);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ───────────────────────── 以下为任务书之外的补充用例 ─────────────────────────

/** 同步调用取错误 message；没抛直接判失败 */
function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('期望抛错，实际没有抛');
}

describe('buildKillScript（补充：参数校验与静态契约）', () => {
  it('常量值符合全局约束：KILL_SCRIPT_TIMEOUT_MS = 15000、EXIT_WAIT_MS = 3000', () => {
    expect(KILL_SCRIPT_TIMEOUT_MS).toBe(15000);
    expect(EXIT_WAIT_MS).toBe(3000);
  });

  it('pid / startMs 不是有限安全整数（或 pid 为负）时抛错，防脚本注入', () => {
    const badTargets = [
      [{ pid: -1, startMs: 1000 }],
      [{ pid: 1.5, startMs: 1000 }],
      [{ pid: Number.NaN, startMs: 1000 }],
      [{ pid: Number.POSITIVE_INFINITY, startMs: 1000 }],
      [{ pid: Number.MAX_SAFE_INTEGER + 1, startMs: 1000 }],
      [{ pid: 11, startMs: 1000.2 }],
      [{ pid: 11, startMs: Number.NaN }],
      [{ pid: 11, startMs: Number.POSITIVE_INFINITY }],
      [{ pid: 11, startMs: Number.MAX_SAFE_INTEGER + 1 }],
    ];
    for (const targets of badTargets) {
      expect(() => buildKillScript(targets)).toThrow();
    }
  });

  it('只序列化 pid 与 startMs 两个字段，目标对象的额外属性不进入脚本', () => {
    const extra = [{ pid: 11, startMs: 1000, injected: "'; rm -rf / #" }] as unknown as typeof T;
    const s = buildKillScript(extra);
    expect(s).toContain('\'[{"pid":11,"startMs":1000}]\'');
    expect(s).not.toContain('injected');
    expect(s).not.toContain('rm -rf');
  });

  it('脚本包 UTF-8 序言、只用 PowerShell 5.1 语法、队列带 root、不用只读自动变量 $pid、PS 5.1 多目标用 @((...)) 展开', () => {
    const s = buildKillScript(T);
    expect(s).toContain('$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8;');
    expect(s).toContain("$ErrorActionPreference = 'Stop'");
    // Critical #1 锁：PS 5.1 下 ConvertFrom-Json 返回包裹的 Object[]，必须用 @((...)) 展开，禁止裸 @('...' | ConvertFrom-Json)
    expect(s).toContain("$targets = @(('[{\"pid\":11,\"startMs\":1000},{\"pid\":22,\"startMs\":2000}]' | ConvertFrom-Json))");
    expect(s).not.toMatch(/\$targets\s*=\s*@\(\s*'[^']*'\s*\|\s*ConvertFrom-Json\s*\)/);
    expect(s).toContain('$t.startMs');
    expect(s).toContain('ToUnixTimeMilliseconds');
    expect(s).toContain('root = $n.root');
    expect(s).toContain('ConvertTo-Json -Compress -Depth 4');
    // PowerShell 5.1 禁用的运算符 / 参数
    expect(s).not.toContain('-AsArray');
    expect(s).not.toMatch(/\?\?|\?\./);
    // $pid 是只读自动变量，不能作为赋值的左值
    expect(s).not.toMatch(/\$pid\s*=/i);
    // 类型导出契约锁
    const statuses: KillTargetStatus[] = ['gone', 'reused', 'kill'];
    expect(statuses).toHaveLength(3);
  });

  it('StartTime 不可读返回 $null 时显式守卫（$null -ne $st），防止 [DateTimeOffset]$null 变成负时间戳（I3）', () => {
    const s = buildKillScript(T);
    expect(s).toContain('$st = $p.StartTime');
    expect(s).toContain('$null -ne $st');
    expect(s).not.toContain('[DateTimeOffset]$p.StartTime');
  });

  it('taskkill 非零退出后复查目标是否已退出或已换身份，已死/已复用视同成功且绝不用 /T（I2）', () => {
    const s = buildKillScript(T);
    const killCallIdx = s.indexOf('& taskkill.exe /PID $n.pid /F');
    const recheckIdx = s.indexOf('$alive = Get-Process -Id $n.pid -ErrorAction SilentlyContinue');
    const recordIdx = s.indexOf('[void]$kills.Add(');
    expect(killCallIdx).toBeGreaterThan(-1);
    expect(recheckIdx).toBeGreaterThan(killCallIdx);
    expect(recordIdx).toBeGreaterThan(recheckIdx);
    expect(s).toContain('if ($null -eq $alive) { $err = $null }');
    expect(s).toContain('if ($null -ne $aliveStart -and [long]$aliveStart -ne [long]$n.start) { $err = $null }');
    expect(s).not.toMatch(/taskkill\.exe[^\n]*\/T/);
  });
});

describe('parseKillResult（补充：多目标归账、边界与错误不回显）', () => {
  it('空目标返回空数组（不要求解析 json）', () => {
    expect(parseKillResult('', [])).toEqual([]);
  });

  it('带 BOM 与首尾空白、且三个键分别折叠成单个对象/数字时都正确解析', () => {
    const folded = '\ufeff  ' + JSON.stringify({
      states: { pid: 11, status: 'kill' },
      kills: { root: 11, pid: 11, ok: true, error: null },
      skipped: 99,
    }) + '\r\n';
    expect(parseKillResult(folded, [{ pid: 11, startMs: 1000 }])).toEqual([
      { pid: 11, ok: true, status: 'kill', killed: 1 },
    ]);
  });

  it('多 kill 目标按 root 字段各自归账：一个成功一个部分失败，各自的 killed 与 error 互不串', () => {
    const json = JSON.stringify({
      states: [
        { pid: 11, status: 'kill' },
        { pid: 22, status: 'kill' },
      ],
      kills: [
        { root: 11, pid: 11, ok: true, error: null },
        { root: 11, pid: 101, ok: true, error: null },
        { root: 22, pid: 22, ok: true, error: null },
        { root: 22, pid: 201, ok: false, error: 'exit 1' },
        { root: 22, pid: 202, ok: false, error: 'exit 128' },
      ],
      skipped: [301],
    });
    expect(parseKillResult(json, T)).toEqual([
      { pid: 11, ok: true, status: 'kill', killed: 2 },
      { pid: 22, ok: false, status: 'kill', error: 'exit 1', killed: 1 },
    ]);
  });

  it('多 kill 目标、kills 只含目标自身且无 root 字段时按 pid 各自归属；出现无 root 的后代则抛错', () => {
    const selfOnly = JSON.stringify({
      states: [{ pid: 11, status: 'kill' }, { pid: 22, status: 'kill' }],
      kills: [{ pid: 11, ok: true }, { pid: 22, ok: false, error: '拒绝访问' }],
      skipped: [],
    });
    expect(parseKillResult(selfOnly, T)).toEqual([
      { pid: 11, ok: true, status: 'kill', killed: 1 },
      { pid: 22, ok: false, status: 'kill', error: '拒绝访问', killed: 0 },
    ]);

    const ambiguousChild = JSON.stringify({
      states: [{ pid: 11, status: 'kill' }, { pid: 22, status: 'kill' }],
      kills: [{ pid: 11, ok: true }, { pid: 22, ok: true }, { pid: 99, ok: false, error: 'exit 1' }],
      skipped: [],
    });
    expect(() => parseKillResult(ambiguousChild, T)).toThrow();
  });

  it('解析报错不回显原始 stdout（防泄露凭据，设计 D15）', () => {
    const secret = 'TOP-SECRET-PASSWORD-999';
    expect(messageOf(() => parseKillResult(`${secret} not json`, T))).not.toContain('TOP-SECRET');
    expect(messageOf(() => parseKillResult(JSON.stringify({ states: secret }), T))).not.toContain('TOP-SECRET');
  });

  it('非法顶层、缺目标状态、未知状态、kill 目标无任何击杀记录均抛错', () => {
    const badCases = [
      '',
      'null',
      '[]',
      '{}',
      // 缺少目标 22 的 state
      JSON.stringify({ states: [{ pid: 11, status: 'gone' }], kills: [], skipped: [] }),
      // 未知状态
      JSON.stringify({ states: [{ pid: 11, status: 'unknown' }, { pid: 22, status: 'gone' }], kills: [], skipped: [] }),
      // status=kill 但在 kills 里没有任何归属它的记录
      JSON.stringify({ states: [{ pid: 11, status: 'kill' }, { pid: 22, status: 'gone' }], kills: [], skipped: [] }),
      // kills 里有非法元素（ok 不是布尔值）
      JSON.stringify({ states: [{ pid: 11, status: 'kill' }, { pid: 22, status: 'gone' }], kills: [{ root: 11, pid: 11, ok: 'yes' }], skipped: [] }),
    ];
    for (const raw of badCases) {
      expect(() => parseKillResult(raw, T)).toThrow();
    }
  });

  it('kills 失败项缺少 error 字符串时仍返回兜底错误描述', () => {
    const json = JSON.stringify({
      states: [{ pid: 11, status: 'kill' }],
      kills: [{ root: 11, pid: 11, ok: false }],
      skipped: [],
    });
    const [r] = parseKillResult(json, [{ pid: 11, startMs: 1000 }]);
    expect(r?.ok).toBe(false);
    expect(r?.error).toBeTruthy();
    expect(r?.killed).toBe(0);
  });
});

describe('createTaskKillKiller（补充：reused/gone 不轮询、延迟退出、混合目标与异常）', () => {
  it('reused 与 gone 不轮询 isAlive——reused 时该 pid 正归别的进程活着，必须直接返回 ok: true', async () => {
    const isAlive = vi.fn(() => true);
    const json = JSON.stringify({
      states: [{ pid: 11, status: 'reused' }, { pid: 22, status: 'gone' }],
      kills: [],
      skipped: [],
    });
    const k = createTaskKillKiller({
      run: async () => ({ code: 0, stdout: json, stderr: '' }),
      shell: () => 'powershell.exe',
      isAlive,
    });
    expect(await k(T)).toEqual([
      { pid: 11, ok: true, status: 'reused' },
      { pid: 22, ok: true, status: 'gone' },
    ]);
    expect(isAlive).not.toHaveBeenCalled();
  });

  it('kill 且已失败的目标不轮询 isAlive；kill 且 ok 的目标几百毫秒后退出则提前返回 ok: true', async () => {
    vi.useFakeTimers();
    try {
      const json = JSON.stringify({
        states: [{ pid: 11, status: 'kill' }, { pid: 22, status: 'kill' }],
        kills: [
          { root: 11, pid: 11, ok: false, error: '拒绝访问' },
          { root: 22, pid: 22, ok: true },
        ],
        skipped: [],
      });
      let checks22 = 0;
      const isAlive = vi.fn((pid: number) => {
        if (pid === 22) {
          checks22 += 1;
          return checks22 < 3; // 第 1、2 次存活，第 3 次（200ms）已退出
        }
        return true;
      });
      const k = createTaskKillKiller({
        run: async () => ({ code: 0, stdout: json, stderr: '' }),
        shell: () => 'powershell.exe',
        isAlive,
        exitWaitMs: 3000,
      });
      const p = k(T);
      await vi.advanceTimersByTimeAsync(250);
      expect(await p).toEqual([
        { pid: 11, ok: false, status: 'kill', error: '拒绝访问', killed: 0 },
        { pid: 22, ok: true, status: 'kill', killed: 1 },
      ]);
      // 11 已失败，从未被轮询
      expect(isAlive.mock.calls.every(([pid]) => pid === 22)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('混合目标：reused 不等、kill1 退出、kill2 仍存活超时', async () => {
    vi.useFakeTimers();
    try {
      const targets = [
        { pid: 11, startMs: 1000 },
        { pid: 22, startMs: 2000 },
        { pid: 33, startMs: 3000 },
      ];
      const json = JSON.stringify({
        states: [
          { pid: 11, status: 'reused' },
          { pid: 22, status: 'kill' },
          { pid: 33, status: 'kill' },
        ],
        kills: [
          { root: 22, pid: 22, ok: true },
          { root: 33, pid: 33, ok: true },
        ],
        skipped: [],
      });
      const isAlive = vi.fn((pid: number) => pid !== 22); // 11 和 33 都活，但 11 是 reused 不该查
      const k = createTaskKillKiller({
        run: async () => ({ code: 0, stdout: json, stderr: '' }),
        shell: () => 'powershell.exe',
        isAlive,
        exitWaitMs: 300,
      });
      const p = k(targets);
      await vi.advanceTimersByTimeAsync(400);
      const res = await p;
      expect(res).toEqual([
        { pid: 11, ok: true, status: 'reused' },
        { pid: 22, ok: true, status: 'kill', killed: 1 },
        { pid: 33, ok: false, status: 'kill', error: '仍存活', killed: 0 },
      ]);
      expect(isAlive.mock.calls.some(([pid]) => pid === 11)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('仍存活超时从 killed 中扣减目标自身：单目标归 0、树杀已杀子进程但根仍存活时减 1（Triage #5）', async () => {
    vi.useFakeTimers();
    try {
      const json = JSON.stringify({
        states: [
          { pid: 11, status: 'kill' },
          { pid: 22, status: 'kill' },
        ],
        kills: [
          { root: 11, pid: 11, ok: true },
          { root: 22, pid: 22, ok: true },
          { root: 22, pid: 201, ok: true },
        ],
        skipped: [],
      });
      const k = createTaskKillKiller({
        run: async () => ({ code: 0, stdout: json, stderr: '' }),
        shell: () => 'powershell.exe',
        isAlive: () => true,
        exitWaitMs: 200,
      });
      const p = k(T);
      await vi.advanceTimersByTimeAsync(300);
      expect(await p).toEqual([
        { pid: 11, ok: false, status: 'kill', error: '仍存活', killed: 0 },
        { pid: 22, ok: false, status: 'kill', error: '仍存活', killed: 1 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('命令行不带 -ExecutionPolicy Bypass；shell 每次现读；自定义 timeoutMs 透传', async () => {
    let sh = 'powershell.exe';
    const run = vi.fn<SnapshotRunner>().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ states: [{ pid: 11, status: 'gone' }], kills: [], skipped: [] }),
      stderr: '',
    });
    const k = createTaskKillKiller({ run, shell: () => sh, isAlive: () => false, timeoutMs: 4500 });
    await k([{ pid: 11, startMs: 1000 }]);
    sh = 'pwsh.exe';
    await k([{ pid: 11, startMs: 1000 }]);
    expect(run.mock.calls.map((c) => [c[0], c[2]])).toEqual([
      ['powershell.exe', 4500],
      ['pwsh.exe', 4500],
    ]);
    expect(run.mock.calls[0]?.[1]).not.toContain('-ExecutionPolicy');
    expect(run.mock.calls[0]?.[1]).not.toContain('Bypass');
  });

  it('runner 意外 reject（违约）也收口为全部目标失败，不向外抛未捕获异常', async () => {
    const k = createTaskKillKiller({
      run: async () => { throw new Error('spawn ENOENT'); },
      shell: () => 'powershell.exe',
      isAlive: () => true,
    });
    const res = await k(T);
    expect(res).toEqual([
      { pid: 11, ok: false, error: expect.stringContaining('spawn ENOENT') },
      { pid: 22, ok: false, error: expect.stringContaining('spawn ENOENT') },
    ]);
  });
});
