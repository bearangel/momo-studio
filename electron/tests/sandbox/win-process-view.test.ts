// electron/tests/sandbox/win-process-view.test.ts
//
// Windows 进程快照模块（sandbox/win-process-view.ts）行为锁——设计
// docs/specs/2026-12-11-windows-process-ownership-design.md §5.2 / §5.9，计划任务 1。
//
// 覆盖面：
//   - 解析：正常 JSON、BOM、单元素数组被折叠成对象、listeners 为 null / 空表、垃圾输出与空进程表抛 parse
//   - 脚本：启动时刻取 Get-Process 的 StartTime（D3）、监听表取不到时整体为 null、输出压缩 JSON
//   - 视图：单飞、失败不缓存、超时 / 非零退出分类、连续失败只告警一次且成功后复位
//   - 真实子进程：defaultSnapshotRunner 的正常退出 / 非零退出 / 超时 / 大输出
//
// 位置约定：前三个 describe 是任务书原文（逐字）；其后标「补充」的是任务书之外加的
// 错误路径 / 边界 / 真实子进程用例（研发红线：错误路径与空输入必须有专项用例）。
//
// Mock 纪律（momo-test-rules）：只打桩进程边界（SnapshotRunner）与日志出口（../logger）；
// 解析、单飞、告警节流、子进程执行全部走真实实现。平台行为不经 process.platform 进入——
// 本模块不读它，Windows 分支靠注入的假 runner 覆盖；真 PowerShell 只在 Windows 集成测试里跑。
import { describe, it, expect, vi } from 'vitest';
import {
  buildSnapshotScript, parseWinSnapshot, WinProcessView, WinSnapshotError,
  defaultSnapshotRunner, WIN_SNAPSHOT_TIMEOUT_MS, type SnapshotRunner,
} from '../../src/main/sandbox/win-process-view';

// 日志出口打桩（只换 ../logger）：视图不传 warn 时接到 logger.warn，不打桩的话任务书里
// 没注入 warn 的两个失败用例会把 electron-log 的 warn 行打进测试输出。vi.mock / vi.hoisted
// 会被 vitest 提升到所有 import 之前，写在这里不影响打桩时机。
const { loggerWarn } = vi.hoisted(() => ({ loggerWarn: vi.fn() }));
vi.mock('../../src/main/logger', () => ({ logger: { warn: loggerWarn } }));

const twoProcs = JSON.stringify({
  processes: [
    { pid: 10, ppid: 1, name: 'cmd.exe', cmd: 'cmd /c x', start: 1000 },
    { pid: 20, ppid: 10, name: 'java.exe', cmd: 'java -jar a.jar', start: null },
  ],
  listeners: [{ port: 8080, pid: 20 }, { port: 8080, pid: 21 }],
});

describe('parseWinSnapshot', () => {
  it('正常形状：进程表与监听表都解析出来，start 为 null 保持 null', () => {
    const s = parseWinSnapshot(twoProcs, 5000);
    expect(s.takenAt).toBe(5000);
    expect(s.rows.size).toBe(2);
    expect(s.rows.get(10)).toEqual({ pid: 10, ppid: 1, startMs: 1000, name: 'cmd.exe', command: 'cmd /c x' });
    expect(s.rows.get(20)?.startMs).toBeNull();
    expect(s.listeners?.get(8080)).toEqual([20, 21]);
  });
  it('带 BOM 的输出照常解析（Review Focus 1）', () => {
    expect(parseWinSnapshot('\ufeff' + twoProcs, 0).rows.size).toBe(2);
  });
  it('只有一个进程时数组被折叠成对象，也认（Review Focus 1）', () => {
    const one = JSON.stringify({ processes: { pid: 10, ppid: 1, name: 'a.exe', cmd: '', start: 1 }, listeners: null });
    expect(parseWinSnapshot(one, 0).rows.size).toBe(1);
  });
  it('listeners 为 null 保持 null——端口信息不可用与「没有监听」是两回事', () => {
    expect(parseWinSnapshot(twoProcs, 0).listeners?.size).toBe(1);
    const none = parseWinSnapshot(JSON.stringify({ processes: [{ pid: 1, ppid: 0, name: 'a', cmd: '', start: 1 }], listeners: [] }), 0);
    expect(none.listeners).not.toBeNull();
    expect(none.listeners?.size).toBe(0);
    expect(parseWinSnapshot(JSON.stringify({ processes: [{ pid: 1, ppid: 0, name: 'a', cmd: '', start: 1 }], listeners: null }), 0).listeners).toBeNull();
  });
  it('垃圾输出、缺进程表、进程表为空都抛 parse（空表在真机上不可能，当作没拿到）', () => {
    for (const bad of ['not json', '{}', JSON.stringify({ processes: [], listeners: [] })]) {
      expect(() => parseWinSnapshot(bad, 0)).toThrow(WinSnapshotError);
      expect(() => parseWinSnapshot(bad, 0)).toThrow(/快照/);
    }
  });
});

describe('buildSnapshotScript', () => {
  it('启动时刻取 Get-Process 的 StartTime 并换算成 epoch 毫秒，不用 CIM 的 CreationDate（D3）', () => {
    const s = buildSnapshotScript();
    expect(s).toContain('Get-CimInstance Win32_Process');
    expect(s).toContain('Get-Process');
    expect(s).toContain('StartTime');
    expect(s).toContain('ToUnixTimeMilliseconds');
    expect(s).not.toContain('CreationDate');
  });
  it('监听端口取不到时整体为 null；输出压缩 JSON', () => {
    const s = buildSnapshotScript();
    expect(s).toContain('Get-NetTCPConnection -State Listen');
    expect(s).toContain('ConvertTo-Json -Compress');
  });
});

describe('WinProcessView', () => {
  const mkView = (run: SnapshotRunner, timeoutMs = 1000) => new WinProcessView({ run, shell: () => 'powershell.exe', timeoutMs });

  it('单飞：并发两次只跑一次 PowerShell，拿到同一份快照', async () => {
    let calls = 0;
    const run: SnapshotRunner = async () => { calls += 1; await new Promise((r) => setTimeout(r, 20)); return { code: 0, stdout: twoProcs, stderr: '' }; };
    const view = mkView(run);
    const [a, b] = await Promise.all([view.snapshot(), view.snapshot()]);
    expect(calls).toBe(1);
    expect(a).toBe(b);
    expect(a.rows.size).toBe(2);
  });
  it('失败抛对应 code，且不缓存：下一次重拍能成功', async () => {
    const run = vi.fn<SnapshotRunner>()
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'boom' })
      .mockResolvedValueOnce({ code: 0, stdout: twoProcs, stderr: '' });
    const view = mkView(run);
    await expect(view.snapshot()).rejects.toMatchObject({ code: 'exit' });
    expect((await view.snapshot()).rows.size).toBe(2);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('超时（code 为 null）抛 timeout', async () => {
    const view = mkView(async () => ({ code: null, stdout: '', stderr: '' }));
    await expect(view.snapshot()).rejects.toMatchObject({ code: 'timeout' });
  });
  it('连续失败只告警一次，成功后复位（设计 §5.9）', async () => {
    const warn = vi.fn();
    const fail = { code: 1, stdout: '', stderr: 'x' };
    const run = vi.fn<SnapshotRunner>()
      .mockResolvedValueOnce(fail).mockResolvedValueOnce(fail)
      .mockResolvedValueOnce({ code: 0, stdout: twoProcs, stderr: '' })
      .mockResolvedValueOnce(fail);
    const view = new WinProcessView({ run, shell: () => 'powershell.exe', timeoutMs: 1000, warn });
    await expect(view.snapshot()).rejects.toMatchObject({ code: 'exit' });
    await expect(view.snapshot()).rejects.toMatchObject({ code: 'exit' });
    expect(warn).toHaveBeenCalledTimes(1);
    await view.snapshot();
    await expect(view.snapshot()).rejects.toMatchObject({ code: 'exit' });
    expect(warn).toHaveBeenCalledTimes(2);
  });
  it('把超时预算原样传给 runner；命令行是 -NoProfile -NonInteractive -Command <UTF-8 序言 + 脚本>', async () => {
    const run = vi.fn<SnapshotRunner>().mockResolvedValue({ code: 0, stdout: twoProcs, stderr: '' });
    await new WinProcessView({ run, shell: () => 'pwsh.exe', timeoutMs: WIN_SNAPSHOT_TIMEOUT_MS }).snapshot();
    const [shell, args, timeoutMs] = run.mock.calls[0]!;
    expect(shell).toBe('pwsh.exe');
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(args[3]).toContain('[Console]::OutputEncoding');
    expect(args[3]).toContain(buildSnapshotScript());
    expect(timeoutMs).toBe(WIN_SNAPSHOT_TIMEOUT_MS);
  });
  it('defaultSnapshotRunner：真实子进程的正常退出与非零退出', async () => {
    expect(await defaultSnapshotRunner(process.execPath, ['-e', "process.stdout.write('hi\\n')"], 10_000)).toMatchObject({ code: 0, stdout: 'hi\n' });
    expect(await defaultSnapshotRunner(process.execPath, ['-e', 'process.exit(3)'], 10_000)).toMatchObject({ code: 3 });
  });
});

// ───────────────────────── 以下为任务书之外的补充用例 ─────────────────────────

/** 取出被 reject 的错误（断言要落在 err 上）；不是 WinSnapshotError 直接判失败 */
async function rejectionOf(p: Promise<unknown>): Promise<WinSnapshotError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof WinSnapshotError) return err;
    throw new Error(`期望 WinSnapshotError，实际 reject 的是：${String(err)}`);
  }
  throw new Error('期望被 reject，实际 resolve 了');
}

/** 同步版：取抛出错误的 message */
function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('期望抛错，实际没有抛');
}

describe('parseWinSnapshot（补充：逐条容错与错误路径）', () => {
  const oneProc = { pid: 1, ppid: 0, name: 'a.exe', cmd: '', start: 1 };
  const snapWith = (processes: unknown, listeners: unknown = null): ReturnType<typeof parseWinSnapshot> =>
    parseWinSnapshot(JSON.stringify({ processes, listeners }), 0);

  it('逐条容错：字段类型不对的进程行跳过，其余照常进表（pid 0 的 System Idle Process 也保留）', () => {
    const s = snapWith([
      { pid: 10, ppid: 1, name: 'ok.exe', cmd: 'a', start: 1000 },
      { pid: '11', ppid: 1, name: 'x.exe', cmd: '', start: 1 },   // pid 不是数字
      { pid: 12, name: 'x.exe', cmd: '', start: 1 },               // 缺 ppid
      { pid: 13, ppid: 1.5, name: 'x.exe', cmd: '', start: 1 },    // ppid 不是整数
      { pid: 14, ppid: -1, name: 'x.exe', cmd: '', start: 1 },     // ppid 为负
      { pid: 15, ppid: 1, name: 7, cmd: '', start: 1 },            // name 不是字符串
      { pid: 16, ppid: 1, name: 'x.exe', cmd: null, start: 1 },    // cmd 不是字符串
      { pid: 17, ppid: 1, name: 'x.exe', cmd: '', start: 'z' },    // start 既不是数字也不是 null
      'garbage',                                                    // 不是对象
      null,
      { pid: 0, ppid: 0, name: 'idle', cmd: '', start: 0 },
    ]);
    expect([...s.rows.keys()]).toEqual([10, 0]);
    expect(s.rows.get(10)).toEqual({ pid: 10, ppid: 1, startMs: 1000, name: 'ok.exe', command: 'a' });
  });

  it('缺 start 字段 = 取不到，startMs 为 null', () => {
    const s = snapWith([{ pid: 10, ppid: 1, name: 'a.exe', cmd: '' }]);
    expect(s.rows.get(10)?.startMs).toBeNull();
  });

  it('start 为负数（如 [DateTimeOffset]$null 的 -62135596800000）、小数或非安全整数时跳过该行（I3）', () => {
    const s = snapWith([
      { pid: 10, ppid: 1, name: 'ok.exe', cmd: '', start: 1000 },
      { pid: 11, ppid: 1, name: 'zero.exe', cmd: '', start: 0 },
      { pid: 12, ppid: 1, name: 'null-date.exe', cmd: '', start: -62135596800000 },
      { pid: 13, ppid: 1, name: 'neg.exe', cmd: '', start: -1 },
      { pid: 14, ppid: 1, name: 'float.exe', cmd: '', start: 12.5 },
      { pid: 15, ppid: 1, name: 'unsafe.exe', cmd: '', start: Number.MAX_SAFE_INTEGER + 1 },
    ]);
    expect([...s.rows.keys()]).toEqual([10, 11]);
    expect(s.rows.get(11)?.startMs).toBe(0);
  });

  it('进程行全都不合法 → 抛 parse（有输出却一条都解析不出来 = 没拿到）', () => {
    for (const bad of [[{ pid: 'a', ppid: 1 }], ['junk'], [null], [[]]]) {
      expect(() => snapWith(bad)).toThrow(WinSnapshotError);
    }
  });

  it('空输出、顶层不是对象、进程表不是数组也不是对象 → 抛 parse', () => {
    for (const bad of ['', '   \n', 'null', '[]', '"x"', '123', JSON.stringify({ processes: 'x' }), JSON.stringify({ processes: null })]) {
      expect(() => parseWinSnapshot(bad, 0)).toThrow(WinSnapshotError);
    }
    expect(messageOf(() => parseWinSnapshot('null', 0))).toMatch(/快照/);
  });

  it('parse 报错不回显原始输出——命令行可能带凭据（设计 D15）', () => {
    // 输入片段放在开头：V8 的 SyntaxError.message 自带输入的前十来个字符，原样带出去就泄露
    const secret = 'nacos-password-S3cret';
    expect(messageOf(() => parseWinSnapshot(`${secret} is not json`, 0))).not.toContain('nacos');
    // 行全被跳过而抛错时同理
    expect(messageOf(() => snapWith([{ pid: 'x', cmd: secret }]))).not.toContain('nacos');
  });

  it('BOM 与首尾空白一起出现也照常解析', () => {
    expect(parseWinSnapshot(`\ufeff  ${twoProcs}\r\n`, 0).rows.size).toBe(2);
  });

  it('listeners：同一端口同一 pid 的多行（双栈各占一行）去重，非法行跳过，不同 pid 保持出现顺序', () => {
    const s = snapWith([oneProc], [
      { port: 8080, pid: 20 }, { port: 8080, pid: 20 }, { port: 8080, pid: 21 },  // 0.0.0.0:8080 与 [::]:8080 同属一个进程
      { port: 'x', pid: 22 }, { port: 9090 }, { port: 7000, pid: -1 }, 'junk', null,
      { port: 3000, pid: 21 },
    ]);
    expect([...(s.listeners ?? [])]).toEqual([[8080, [20, 21]], [3000, [21]]]);
  });

  it('listeners 也只有一行时被折叠成单个对象，同样认', () => {
    expect(snapWith([oneProc], { port: 8080, pid: 20 }).listeners?.get(8080)).toEqual([20]);
  });

  it('listeners 类型不对、键缺失、或有数据却一条都不合法 → null（端口信息不可用，不是「没有监听」）', () => {
    expect(snapWith([oneProc], 'x').listeners).toBeNull();
    expect(snapWith([oneProc], 42).listeners).toBeNull();
    // 键缺失（不经过 snapWith 的默认参数——传 undefined 会回落成 null，测不到缺键）
    expect(parseWinSnapshot(JSON.stringify({ processes: [oneProc] }), 0).listeners).toBeNull();
    expect(snapWith([oneProc], [{ port: 'x', pid: 1 }]).listeners).toBeNull();
    expect(snapWith([oneProc], [{ port: 1, pid: 1 }]).listeners?.size).toBe(1);
  });
});

describe('buildSnapshotScript（补充：静态契约锁）', () => {
  it('取数的属性名与输出的键名同解析器约定逐个对上（真 PowerShell 的契约由 Windows 集成测试覆盖）', () => {
    const s = buildSnapshotScript();
    for (const token of ['ProcessId', 'ParentProcessId', 'CommandLine', 'pid = ', 'ppid = ', 'name = ', 'cmd = ', 'start = ']) {
      expect(s).toContain(token);
    }
    for (const token of ['LocalPort', 'OwningProcess', 'port = ', 'processes = ', 'listeners = ']) {
      expect(s).toContain(token);
    }
  });

  it('只用 Windows PowerShell 5.1 也有的参数与语法（pwsh 探测失败时回退到 5.1）', () => {
    const s = buildSnapshotScript();
    expect(s).not.toContain('-AsArray');
    expect(s).not.toMatch(/\?\?|\?\./);
  });

  it('StartTime 不可读返回 $null 时显式守卫（$null -ne $st），防止 [DateTimeOffset]$null 变成负时间戳（I3）', () => {
    const s = buildSnapshotScript();
    expect(s).toContain('$st = $p.StartTime');
    expect(s).toContain('$null -ne $st');
    expect(s).not.toContain('[DateTimeOffset]$p.StartTime');
  });
});

describe('WinProcessView（补充：单飞的失败面、不缓存、告警节流、默认接线）', () => {
  const ok = { code: 0, stdout: twoProcs, stderr: '' };
  const exitFail = { code: 1, stdout: '', stderr: 'boom' };
  const timeoutFail = { code: null, stdout: '', stderr: '' };
  const mk = (run: SnapshotRunner, warn = vi.fn()) => new WinProcessView({ run, shell: () => 'powershell.exe', timeoutMs: 1000, warn });

  it('在途的失败同样被共用：三个并发调用拿到同一个错误，runner 只跑一次', async () => {
    const run = vi.fn<SnapshotRunner>().mockResolvedValue(exitFail);
    const view = mk(run);
    const [a, b, c] = await Promise.all([rejectionOf(view.snapshot()), rejectionOf(view.snapshot()), rejectionOf(view.snapshot())]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(a).toBeInstanceOf(Error);
    expect(a.name).toBe('WinSnapshotError');
    expect(a).toMatchObject({ code: 'exit' });
  });

  it('成功也不缓存：上一次结束后再调会重新拍，takenAt 每次拍摄现取（快照会过期）', async () => {
    const run = vi.fn<SnapshotRunner>()
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce({ code: 0, stdout: twoProcs.replace('"pid":10', '"pid":30'), stderr: '' });
    const view = mk(run);
    const before = Date.now();
    const a = await view.snapshot();
    const b = await view.snapshot();
    const after = Date.now();
    expect(run).toHaveBeenCalledTimes(2);
    expect([...a.rows.keys()]).toEqual([10, 20]);
    expect([...b.rows.keys()]).toEqual([30, 20]);
    // takenAt 是开拍那一刻的时钟，不是构造时或模块加载时定下的
    expect(a.takenAt).toBeGreaterThanOrEqual(before);
    expect(b.takenAt).toBeGreaterThanOrEqual(a.takenAt);
    expect(b.takenAt).toBeLessThanOrEqual(after);
  });

  it('预算透传：调用方给的 timeoutMs 原样传给 runner，不传时用 WIN_SNAPSHOT_TIMEOUT_MS', async () => {
    const run = vi.fn<SnapshotRunner>().mockResolvedValue(ok);
    await new WinProcessView({ run, shell: () => 'powershell.exe', timeoutMs: 1000 }).snapshot();
    await new WinProcessView({ run, shell: () => 'powershell.exe' }).snapshot();
    expect(run.mock.calls.map((c) => c[2])).toEqual([1000, WIN_SNAPSHOT_TIMEOUT_MS]);
    expect(WIN_SNAPSHOT_TIMEOUT_MS).toBe(12000);
  });

  it('shell 在每次拍摄时现读（探测结果可能晚于构造）', async () => {
    let shell = 'powershell.exe';
    const run = vi.fn<SnapshotRunner>().mockResolvedValue(ok);
    const view = new WinProcessView({ run, shell: () => shell, timeoutMs: 1000 });
    await view.snapshot();
    shell = 'pwsh.exe';
    await view.snapshot();
    expect(run.mock.calls.map((c) => c[0])).toEqual(['powershell.exe', 'pwsh.exe']);
  });

  it('连续失败的告警不分错误类型；meta 只有 code 与 stderr 摘要', async () => {
    const warn = vi.fn();
    const run = vi.fn<SnapshotRunner>()
      .mockResolvedValueOnce(exitFail)
      .mockResolvedValueOnce(timeoutFail)
      .mockResolvedValueOnce({ code: 0, stdout: 'garbage', stderr: '' })
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce({ code: 0, stdout: '{}', stderr: '' });
    const view = mk(run, warn);
    expect(await rejectionOf(view.snapshot())).toMatchObject({ code: 'exit' });
    expect(await rejectionOf(view.snapshot())).toMatchObject({ code: 'timeout' });
    expect(await rejectionOf(view.snapshot())).toMatchObject({ code: 'parse' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toEqual(['Windows 进程快照失败（连续失败只记录首次）', { code: 'exit', stderr: 'boom' }]);
    expect(Object.keys(warn.mock.calls[0]?.[1] ?? {}).sort()).toEqual(['code', 'stderr']);
    await view.snapshot();
    expect(await rejectionOf(view.snapshot())).toMatchObject({ code: 'parse' });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]?.[1]).toEqual({ code: 'parse', stderr: '' });
  });

  it('不传 warn 时接到 logger.warn（生产接线）', async () => {
    loggerWarn.mockClear();
    await rejectionOf(new WinProcessView({ run: async () => exitFail, shell: () => 'powershell.exe' }).snapshot());
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn.mock.calls[0]).toEqual(['Windows 进程快照失败（连续失败只记录首次）', { code: 'exit', stderr: 'boom' }]);
  });

  it('报错文案：exit 带退出码与 stderr 摘要，timeout 带预算，parse 不回显输出', async () => {
    const viewOf = (r: Awaited<ReturnType<SnapshotRunner>>) => mk(async () => r);
    const exitErr = await rejectionOf(viewOf({ code: 1, stdout: '', stderr: 'boom' }).snapshot());
    expect(exitErr.message).toContain('退出码 1');
    expect(exitErr.message).toContain('boom');
    expect((await rejectionOf(viewOf({ code: 1, stdout: '', stderr: '' }).snapshot())).message).toBe('Windows 进程快照失败：PowerShell 退出码 1');
    const timeoutErr = await rejectionOf(viewOf(timeoutFail).snapshot());
    expect(timeoutErr.message).toBe('Windows 进程快照超时：PowerShell 在 1000 毫秒内没有返回');
    const secret = 'nacos-password-S3cret';
    const parseErr = await rejectionOf(viewOf({ code: 0, stdout: `${secret} is not json`, stderr: '' }).snapshot());
    expect(parseErr).toMatchObject({ code: 'parse' });
    expect(parseErr.message).not.toContain('nacos');
    expect(parseErr.message).toContain('快照');
  });

  it('stderr 摘要：Windows PowerShell 5.1 重定向时的 CLIXML 错误记录只留文字，最长 200 字符', async () => {
    const clixml = '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Error">Get-CimInstance : 拒绝访问_x000D__x000A_    + CategoryInfo          : NotSpecified: (:) [Get-CimInstance], CimException_x000D__x000A_    + FullyQualifiedErrorId : HRESULT 0x80070005,Microsoft.Management.Infrastructure.CimCmdlets.GetCimInstanceCommand</S></Objs>';
    const warn = vi.fn();
    const err = await rejectionOf(mk(async () => ({ code: 1, stdout: '', stderr: clixml }), warn).snapshot());
    expect(err.message).toContain('Get-CimInstance : 拒绝访问 + CategoryInfo');
    expect(err.message).not.toContain('<');
    expect(warn.mock.calls[0]?.[1]).toEqual({ code: 'exit', stderr: expect.stringContaining('FullyQualifiedErrorId : HRESULT 0x80070005') });
    const long = await rejectionOf(mk(async () => ({ code: 1, stdout: '', stderr: 'x'.repeat(500) }), warn).snapshot());
    expect(warn.mock.calls[1]?.[1]).toEqual({ code: 'exit', stderr: 'x'.repeat(200) });
    expect(long.message).toBe(`Windows 进程快照失败：PowerShell 退出码 1：${'x'.repeat(200)}`);
  });

  it('stderr 摘要：多行压成一行（日志与给模型的文案都是单行）', async () => {
    const warn = vi.fn();
    const err = await rejectionOf(mk(async () => ({ code: 1, stdout: '', stderr: '第一行\n第二行\r\n   第三行  ' }), warn).snapshot());
    expect(err.message).toBe('Windows 进程快照失败：PowerShell 退出码 1：第一行 第二行 第三行');
    expect(warn.mock.calls[0]?.[1]).toEqual({ code: 'exit', stderr: '第一行 第二行 第三行' });
  });

  it('snapshot({ fresh: true })：绕过单飞另起一张，既不复用也不覆盖正在进行中的在途快照', async () => {
    const secondProcs = twoProcs.replace('"pid":10', '"pid":30');
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    let call = 0;
    const run = vi.fn<SnapshotRunner>(async () => {
      call += 1;
      if (call === 1) {
        await firstGate;
        return ok;
      }
      return { code: 0, stdout: secondProcs, stderr: '' };
    });
    const view = mk(run);
    const p1 = view.snapshot();
    const pFresh = view.snapshot({ fresh: true });
    const p3 = view.snapshot({ fresh: false });
    // 不卡死：若没绕过单飞，50ms 后主动放行并立刻由断言判红，而非空等 15s 测试超时
    const freshSnap = await Promise.race([
      pFresh,
      new Promise<null>((r) => setTimeout(() => r(null), 50)),
    ]);
    releaseFirst();
    const [s1, s3] = await Promise.all([p1, p3]);
    expect(freshSnap).not.toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
    expect(s1).toBe(s3);
    expect(freshSnap).not.toBe(s1);
    expect([...s1.rows.keys()]).toEqual([10, 20]);
    expect([...(freshSnap?.rows.keys() ?? [])]).toEqual([30, 20]);
  });

  it('snapshot({ fresh: true }) 与普通在途快照成败互不影响', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    let call = 0;
    const run = vi.fn<SnapshotRunner>(async () => {
      call += 1;
      if (call === 1) {
        await firstGate;
        return exitFail;
      }
      return ok;
    });
    const view = mk(run);
    const p1 = view.snapshot();
    const pFresh = view.snapshot({ fresh: true });
    const freshSnap = await Promise.race([
      pFresh,
      new Promise<null>((r) => setTimeout(() => r(null), 50)),
    ]);
    releaseFirst();
    await expect(p1).rejects.toMatchObject({ code: 'exit' });
    expect(freshSnap).not.toBeNull();
    expect(freshSnap?.rows.size).toBe(2);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('defaultSnapshotRunner（补充：真实子进程的超时、启动失败与大输出）', () => {
  it('超时：到点被杀，code 为 null（视图据此判 timeout）', async () => {
    const startedAt = Date.now();
    const r = await defaultSnapshotRunner(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], 300);
    expect(r.code).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(8000);
  });

  it('可执行文件不存在：code 为 null，原因进 stderr', async () => {
    const r = await defaultSnapshotRunner('/nonexistent/dir/no-such-shell.exe', ['-NoProfile'], 10_000);
    expect(r.code).toBeNull();
    expect(r.stderr).toContain('ENOENT');
  });

  it('stderr 原样返回；输出按 UTF-8 解码；超过默认 1 MiB 的输出不被 maxBuffer 截断', async () => {
    expect(await defaultSnapshotRunner(process.execPath, ['-e', "process.stderr.write('err-out'); process.exit(2)"], 10_000)).toEqual({ code: 2, stdout: '', stderr: 'err-out' });
    expect(await defaultSnapshotRunner(process.execPath, ['-e', "process.stdout.write('中文')"], 10_000)).toEqual({ code: 0, stdout: '中文', stderr: '' });
    const big = await defaultSnapshotRunner(process.execPath, ['-e', "process.stdout.write('x'.repeat(3 * 1024 * 1024))"], 10_000);
    expect(big.code).toBe(0);
    expect(big.stdout.length).toBe(3 * 1024 * 1024);
    expect(big.stderr).toBe('');
  });

  it('真实链路：拿 node 顶替 shell 时参数不被接受 → 视图抛 exit，message 带子进程的 stderr 摘要', async () => {
    const view = new WinProcessView({ run: defaultSnapshotRunner, shell: () => process.execPath, timeoutMs: 10_000, warn: vi.fn() });
    const err = await rejectionOf(view.snapshot());
    expect(err.code).toBe('exit');
    // stderr 以可执行文件的长路径开头，摘要按 200 字符截断——只断言截断点之前一定在的部分
    expect(err.message).toContain('退出码 9');
    expect(err.message).toMatch(/bad option/);
  });
});
