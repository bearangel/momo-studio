// electron/tests/sandbox/win-process-view.win32.test.ts
//
// Windows 真 PowerShell 的进程快照、归属判定与核对身份击杀平台集成测试
// （设计 docs/specs/2026-12-11-windows-process-ownership-design.md §5.2–§5.6，计划任务 10）。
//
// 整组挂在 describe.skipIf(process.platform !== 'win32') 下：macOS / Linux 上全组跳过，
// 在 Windows（本地或 CI）上真刀真枪覆盖：
//   - 前 5 条（任务书原文逐字保留）：当前进程快照、TCP 监听表、shell 退出后孤儿识别与击杀、
//     启动时刻不匹配防误杀（reused）、L3 中间启动器甩出进程不认领
//   - 后 4 组（任务 1 / 任务 3 评审指针的 Windows 真机未验证点）：
//     1) PS 5.1 与可用的 PS 7 原始 JSON 形状、输出体积、System（pid 4）startMs 与 3 次计时（含冷启动）
//     2) 新起子进程的 startMs 与本机时钟对齐（非 UTC 时区换算核验）
//     3) 真实非零退出 stderr 经 WinProcessView 抛 WinSnapshotError('exit') 且清理 CLIXML 保留原因
//     4) 多目标混合击杀（PS 5.1 @((...)) 实测：2 个真实 ping + 1 个冒充 pid 一次调用精准分流）
import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'node:http';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  WinProcessView,
  WinSnapshotError,
  WIN_SNAPSHOT_TIMEOUT_MS,
  buildSnapshotScript,
  defaultSnapshotRunner,
  parseWinSnapshot,
  type SnapshotRunner,
} from '../../src/main/sandbox/win-process-view';
import { attribute, IDENTITY_TOLERANCE_MS, type RootRecord } from '../../src/main/sandbox/win-process-ownership';
import { createTaskKillKiller } from '../../src/main/sandbox/win-taskkill';
import { buildWindowsCommandLine, detectWindowsShell } from '../../src/main/sandbox/windows';
import type { CmdRunner } from '../../src/main/sandbox/probe';

const runner: CmdRunner = (cmd, args) => defaultSnapshotRunner(cmd, args, 10_000);
const shellOf = (): Promise<string> => detectWindowsShell(runner);
/** 起一个 PowerShell 跑完给定命令就退出——PowerShell 启动要几百毫秒到几秒，不能用 spawnSync */
const spawnBridge = (shell: string, command: string): ChildProcess =>
  spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', command], { stdio: 'ignore', windowsHide: true });
const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const leftover: number[] = [];

/** 探测本机可用的 PowerShell：必测 Windows PowerShell 5.1，若 pwsh.exe 可用则一并测 PS 7 */
async function availableShells(): Promise<string[]> {
  const detected = await shellOf();
  return detected === 'pwsh.exe' ? ['powershell.exe', 'pwsh.exe'] : ['powershell.exe'];
}

/** 已确认退出的子进程移出兜底清理清单，避免后续 pid 复用时 afterEach 误触 */
function removeFromLeftover(pid: number): void {
  const idx = leftover.indexOf(pid);
  if (idx >= 0) leftover.splice(idx, 1);
}

afterEach(() => {
  if (process.platform === 'win32') {
    for (const pid of leftover) {
      // 已退出的 pid 不再盲杀，且不用 /T（测试里只兜底单个 ping 进程，缩小并发套件下 pid 复用误杀面）
      if (!isAlive(pid)) continue;
      spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true });
    }
  }
  leftover.length = 0;
});

describe.skipIf(process.platform !== 'win32')('真 PowerShell（Windows CI 上才跑）', () => {
  it('快照里有当前进程，启动时刻合理、命令行非空', async () => {
    const shell = await shellOf();
    const view = new WinProcessView({ run: defaultSnapshotRunner, shell: () => shell });
    const me = (await view.snapshot()).rows.get(process.pid);
    expect(me).toBeDefined();
    expect(me?.startMs).not.toBeNull();
    expect(me!.startMs!).toBeLessThanOrEqual(Date.now());
    expect(me!.startMs!).toBeGreaterThan(Date.now() - 3_600_000);
    expect(me?.name?.toLowerCase()).toMatch(/^(electron|node|momo).*\.exe$/);
  }, 60_000);
  it('监听端口表能查到本测试起的 TCP 监听', async () => {
    const srv = http.createServer();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const port = (srv.address() as { port: number }).port;
      const shell = await shellOf();
      const s = await new WinProcessView({ run: defaultSnapshotRunner, shell: () => shell }).snapshot();
      expect(s.listeners).not.toBeNull();
      expect(s.listeners!.get(port)).toContain(process.pid);
    } finally { await new Promise<void>((r) => srv.close(() => r())); }
  }, 60_000);
  it('实录形态：shell 退出后留下的后代能被认出并杀掉', async () => {
    const shell = await shellOf();
    const startedAt = Date.now();
    // 让 PowerShell 起一个会活一分钟的 ping 再自己退出——ping 的父进程就是这个 PowerShell
    const child = spawnBridge(shell, "Start-Process ping -ArgumentList '-n 60 127.0.0.1' -WindowStyle Hidden");
    await new Promise((r) => child.once('exit', r));
    const exitedAt = Date.now();
    const view = new WinProcessView({ run: defaultSnapshotRunner, shell: () => shell });
    const s = await view.snapshot();
    const ping = [...s.rows.values()].find((p) => p.ppid === child.pid);
    expect(ping).toBeDefined();
    leftover.push(ping!.pid);
    // 调用与返回都夹在 startedAt 与 exitedAt 之间：spawnCalledAt 取前者，spawnedAt 取后者（根已退出，只走 O3）
    const rootRec: RootRecord = { pid: child.pid!, spawnCalledAt: startedAt, spawnedAt: exitedAt, exitedAt, lastSeenAt: null, streamSessionId: 's', kept: false };
    const a = attribute(s, [rootRec], []);
    expect(a.rootOf.get(ping!.pid)).toBeDefined();
    const [out] = await createTaskKillKiller({ run: defaultSnapshotRunner, shell: () => shell, isAlive })([{ pid: ping!.pid, startMs: ping!.startMs! }]);
    expect(out).toMatchObject({ pid: ping!.pid, ok: true, status: 'kill' });
    expect(isAlive(ping!.pid)).toBe(false);
    removeFromLeftover(ping!.pid);
  }, 60_000);

  it('击杀前核对身份：启动时刻对不上的目标不动（拿本测试进程自己的 pid 冒充目标）', async () => {
    const shell = await shellOf();
    const [out] = await createTaskKillKiller({ run: defaultSnapshotRunner, shell: () => shell, isAlive })([{ pid: process.pid, startMs: 1 }]);
    expect(out).toMatchObject({ pid: process.pid, ok: true, status: 'reused' });   // 目标已不在或 pid 已被别的进程占用：没有东西可杀，也不去杀
    expect(isAlive(process.pid)).toBe(true);
  }, 60_000);

  it('L3 形态：中间启动器一闪而过，它拉起的进程不被认领（回归锁）', async () => {
    const shell = await shellOf();
    const startedAt = Date.now();
    const child = spawnBridge(shell, 'cmd /c start /b ping -n 60 127.0.0.1');
    await new Promise((r) => child.once('exit', r));
    const s = await new WinProcessView({ run: defaultSnapshotRunner, shell: () => shell }).snapshot();
    const ping = [...s.rows.values()].find((p) => p.name.toLowerCase() === 'ping.exe' && (p.startMs ?? 0) >= startedAt - IDENTITY_TOLERANCE_MS);
    expect(ping).toBeDefined();                 // 服务确实被甩出去了
    leftover.push(ping!.pid);
    expect(ping?.ppid).not.toBe(child.pid);     // 父进程是那个一闪而过的 cmd，不是登记的 shell
    const rootRec: RootRecord = { pid: child.pid!, spawnCalledAt: startedAt, spawnedAt: startedAt, exitedAt: Date.now(), lastSeenAt: null, streamSessionId: 's', kept: false };
    expect(attribute(s, [rootRec], []).rootOf.has(ping!.pid)).toBe(false);
  }, 60_000);

  // ───────────────────────── Windows 真机未验证点补充断言（任务 1 / 任务 3 评审指针） ─────────────────────────

  it('PS 5.1 / 可用的 PS 7：原始 JSON 形状、输出体积、System（pid 4）与 3 次计时（含冷启动）', async () => {
    const shells = await availableShells();
    const args = ['-NoProfile', '-NonInteractive', '-Command', buildWindowsCommandLine(buildSnapshotScript())];
    const maxBytes = 10 * 1024 * 1024;

    for (const shell of shells) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const startedAt = performance.now();
        const res = await defaultSnapshotRunner(shell, args, WIN_SNAPSHOT_TIMEOUT_MS);
        const elapsedMs = performance.now() - startedAt;

        expect(res.code).toBe(0);
        expect(elapsedMs).toBeLessThan(WIN_SNAPSHOT_TIMEOUT_MS);
        expect(Buffer.byteLength(res.stdout, 'utf8')).toBeLessThan(maxBytes);

        // 剥掉 PS 5.1 可能输出的 UTF-8 BOM 后，原始输出须为单个合法 JSON 对象且 processes 为数组
        const raw: unknown = JSON.parse(res.stdout.replace(/^\uFEFF+/, ''));
        expect(typeof raw === 'object' && raw !== null && !Array.isArray(raw)).toBe(true);
        const record = raw as Record<string, unknown>;
        expect(Array.isArray(record.processes)).toBe(true);

        const snap = parseWinSnapshot(res.stdout, Date.now());
        // System（pid 4）在 Windows 上恒存在，缺失视为快照异常；其 startMs 读不到为 null（非提权常见）
        // 或读得到为合法历史时间戳（提权令牌下可能放行查询），两种结果在产品侧均合法
        const systemRow = snap.rows.get(4);
        expect(systemRow).toBeDefined();
        if (systemRow!.startMs !== null) {
          expect(systemRow!.startMs).toBeGreaterThan(0);
          expect(systemRow!.startMs).toBeLessThanOrEqual(snap.takenAt);
        }
      }
    }
  }, 120_000);

  // 注意：本用例仅在 Windows 系统时区为非 UTC（如东八区）时才具备时区换算错位的鉴别力；
  // PowerShell 只认 Windows 系统时区（忽略 TZ），而 Node 的 getTimezoneOffset() 受 TZ 影响，
  // 因此即使 CI 设了 TZ=Asia/Shanghai，在 UTC 托管 runner 上仍只验基线对齐，时区换算需在非 UTC 本机实跑确认
  it('新起子进程的启动时刻与本机时钟对齐（非 UTC 时区 DateTimeOffset 换算核验）', async () => {
    const tzOffsetMin = new Date().getTimezoneOffset();
    const tzHint = `nodeTzOffsetMin=${tzOffsetMin}, envTZ=${process.env.TZ ?? 'unset'}（PowerShell 只认 Windows 系统时区，忽略 TZ；UTC 托管 runner 仅验基线）`;
    const shells = await availableShells();
    const beforeSpawn = Date.now();
    const child = spawn('ping.exe', ['-n', '120', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
    const afterSpawn = Date.now();
    if (child.pid !== undefined) leftover.push(child.pid);
    expect(child.pid).toBeDefined();
    const pid = child.pid!;

    for (const shell of shells) {
      const view = new WinProcessView({ run: defaultSnapshotRunner, shell: () => shell });
      const snap = await view.snapshot();
      const row = snap.rows.get(pid);
      expect(row, `${shell} 快照缺少刚启动的子进程 pid=${pid}（${tzHint}）`).toBeDefined();
      expect(row?.startMs, `${shell} 子进程 startMs 不可为 null（${tzHint}）`).not.toBeNull();
      const startMs = row!.startMs!;
      // 若 StartTime / DateTimeOffset 时区换算错位会偏离数小时，直接越界失败
      expect(startMs, `${shell} startMs 早于下界（${tzHint}）`).toBeGreaterThanOrEqual(
        beforeSpawn - IDENTITY_TOLERANCE_MS,
      );
      expect(startMs, `${shell} startMs 晚于上界（${tzHint}）`).toBeLessThanOrEqual(
        afterSpawn + IDENTITY_TOLERANCE_MS,
      );
    }
  }, 60_000);

  it('真实失败 stderr：非零退出经 WinProcessView 抛 WinSnapshotError("exit") 且不含 CLIXML 残片', async () => {
    const shells = await availableShells();

    for (const shell of shells) {
      const warn = vi.fn();
      const failingRun: SnapshotRunner = (targetShell, args, timeoutMs) => {
        // 复用 WinProcessView 组装的真实参数骨架，仅把 -Command 脚本替换为确定抛错的脚本
        expect(args[args.length - 2]).toBe('-Command');
        const nextArgs = [...args.slice(0, -1), buildWindowsCommandLine("throw 'boom'")];
        return defaultSnapshotRunner(targetShell, nextArgs, timeoutMs);
      };
      const view = new WinProcessView({ run: failingRun, shell: () => shell, warn });

      let caught: unknown;
      try {
        await view.snapshot();
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(WinSnapshotError);
      const snapshotErr = caught as WinSnapshotError;
      expect(snapshotErr.code).toBe('exit');
      expect(snapshotErr.message).not.toMatch(/#<\s*CLIXML/i);
      expect(snapshotErr.message).toContain('boom');
      expect(warn).toHaveBeenCalledTimes(1);
    }
  }, 60_000);

  it('多目标混合击杀（PS 5.1 @((...)) 实测）：单次调用杀 2 个 ping 且不动冒充的当前进程', async () => {
    const shells = await availableShells();

    for (const shell of shells) {
      const ping1 = spawn('ping.exe', ['-n', '120', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
      if (ping1.pid !== undefined) leftover.push(ping1.pid);
      const ping2 = spawn('ping.exe', ['-n', '120', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
      if (ping2.pid !== undefined) leftover.push(ping2.pid);
      expect(ping1.pid).toBeDefined();
      expect(ping2.pid).toBeDefined();
      const pid1 = ping1.pid!;
      const pid2 = ping2.pid!;

      const view = new WinProcessView({ run: defaultSnapshotRunner, shell: () => shell });
      const snap = await view.snapshot();
      const row1 = snap.rows.get(pid1);
      const row2 = snap.rows.get(pid2);
      expect(row1).toBeDefined();
      expect(row2).toBeDefined();
      expect(row1?.startMs).not.toBeNull();
      expect(row2?.startMs).not.toBeNull();

      let calls = 0;
      const countedRun: SnapshotRunner = (targetShell, args, timeoutMs) => {
        calls += 1;
        return defaultSnapshotRunner(targetShell, args, timeoutMs);
      };
      const killer = createTaskKillKiller({ run: countedRun, shell: () => shell, isAlive });
      const outcomes = await killer([
        { pid: pid1, startMs: row1!.startMs! },
        { pid: process.pid, startMs: 1 },
        { pid: pid2, startMs: row2!.startMs! },
      ]);

      expect(calls).toBe(1);
      expect(outcomes).toHaveLength(3);
      expect(outcomes[0]).toMatchObject({ pid: pid1, ok: true, status: 'kill' });
      expect(outcomes[1]).toMatchObject({ pid: process.pid, ok: true, status: 'reused' });
      expect(outcomes[2]).toMatchObject({ pid: pid2, ok: true, status: 'kill' });
      expect(isAlive(pid1)).toBe(false);
      expect(isAlive(pid2)).toBe(false);
      expect(isAlive(process.pid)).toBe(true);
      removeFromLeftover(pid1);
      removeFromLeftover(pid2);
    }
  }, 120_000);
});
