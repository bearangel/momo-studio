// electron/tests/agent/disconnect-exit.test.ts
//
// 验证 runtime 子进程在 IPC disconnect 时收尾退出的纯逻辑与配套导出（设计 D11）：
//   - createDisconnectHandler：先杀全部后台命令（跳过 null / 非正整数 / 重复 pgid），
//     单条抛错与 listAll 抛错均不挡 exit(0)，受总预算 DISCONNECT_CLEANUP_BUDGET_MS 限制，
//     防重入且延迟取时钟
//   - listAllBgCommands：跨全部流拍平返回新数组，不改动后台命令表
//   - killProcessGroupSync：非正整数直接返回；POSIX 上同步杀真实 detached 进程组

import { spawn, type spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDisconnectHandler,
  DISCONNECT_CLEANUP_BUDGET_MS,
  filterLiveBgForDisconnect,
} from '../../src/main/agent/tools/disconnect-exit';
import {
  findBgCommand,
  groupAlive,
  listAllBgCommands,
  registerBgCommand,
  takeBgCommands,
} from '../../src/main/agent/tools/background-tasks';
import { createMemoryTail } from '../../src/main/agent/tools/background-output';
import { killProcessGroupSync } from '../../src/main/agent/tools/shell-background';

describe('createDisconnectHandler（主进程没了）', () => {
  it('先杀掉自己登记的全部后台命令（跳过没有 pid 的），再退出；杀的过程抛错也不挡退出', () => {
    const killByPid = vi.fn((pid: number) => { if (pid === 7) throw new Error('已退出'); });
    const exit = vi.fn();
    createDisconnectHandler({ listAll: () => [{ pgid: 5 }, { pgid: null }, { pgid: 7 }], killByPid, exit })();
    expect(killByPid.mock.calls.map((c) => c[0])).toEqual([5, 7]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('没有后台命令时直接退出', () => {
    const killByPid = vi.fn();
    const exit = vi.fn();
    createDisconnectHandler({ listAll: () => [], killByPid, exit })();
    expect(killByPid).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('总预算用完后不再杀，直接退出', () => {
    let t = 0;
    const killByPid = vi.fn<(pid: number) => void>(() => { t += DISCONNECT_CLEANUP_BUDGET_MS; });
    const exit = vi.fn();
    createDisconnectHandler({ listAll: () => [{ pgid: 1 }, { pgid: 2 }, { pgid: 3 }], killByPid, exit, now: () => t })();
    expect(killByPid.mock.calls.map((c) => c[0])).toEqual([1]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('防重入：重复触发处理器只执行一次清理与退出', () => {
    const listAll = vi.fn(() => [{ pgid: 11 }]);
    const killByPid = vi.fn();
    const exit = vi.fn();
    const handle = createDisconnectHandler({ listAll, killByPid, exit });
    handle();
    handle();
    expect(listAll).toHaveBeenCalledTimes(1);
    expect(killByPid).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('对重复 pgid 去重，并跳过 0、负数、小数、NaN、Infinity 等非正整数', () => {
    const killByPid = vi.fn();
    const exit = vi.fn();
    createDisconnectHandler({
      listAll: () => [
        { pgid: 10 },
        { pgid: 10 },
        { pgid: 0 },
        { pgid: -5 },
        { pgid: 3.14 },
        { pgid: Number.NaN },
        { pgid: Number.POSITIVE_INFINITY },
        { pgid: null },
        { pgid: 20 },
        { pgid: 20 },
      ],
      killByPid,
      exit,
    })();
    expect(killByPid.mock.calls.map((c) => c[0])).toEqual([10, 20]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('listAll 抛错时仍须在 finally 里以 0 退出（不挂死、不外抛）', () => {
    const killByPid = vi.fn();
    const exit = vi.fn();
    expect(() => {
      createDisconnectHandler({
        listAll: () => {
          throw new Error('表读取失败');
        },
        killByPid,
        exit,
      })();
    }).not.toThrow();
    expect(killByPid).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('剩余预算随已耗时递减并在精确边界停止（耗时 BUDGET-1 仍杀，耗时 BUDGET 停止），且逐次透传剩余预算给 killByPid（I6）', () => {
    let t = 1000;
    const costs = new Map<number, number>([
      [1, 1500],
      [2, DISCONNECT_CLEANUP_BUDGET_MS - 1500 - 1],
      [3, 1],
      [4, 100],
    ]);
    const killByPid = vi.fn((pid: number, _remainingMs?: number) => {
      t += costs.get(pid) ?? 0;
    });
    const exit = vi.fn();
    createDisconnectHandler({
      listAll: () => [{ pgid: 1 }, { pgid: 2 }, { pgid: 3 }, { pgid: 4 }],
      killByPid,
      exit,
      now: () => t,
    })();
    // 第 3 条开始前耗时为 BUDGET - 1（剩余 1ms）应放行；第 4 条开始前耗时恰好等于 BUDGET 应停止
    expect(killByPid.mock.calls).toEqual([
      [1, DISCONNECT_CLEANUP_BUDGET_MS],
      [2, DISCONNECT_CLEANUP_BUDGET_MS - 1500],
      [3, 1],
    ]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('延迟取时钟：构造处理器时不消耗时间，仅在触发时记录起点', () => {
    let t = 0;
    const now = vi.fn(() => t);
    const killByPid = vi.fn();
    const exit = vi.fn();
    const handle = createDisconnectHandler({
      listAll: () => [{ pgid: 42 }],
      killByPid,
      exit,
      now,
    });
    expect(now).not.toHaveBeenCalled();
    // 构造之后经过远超预算的时间，再触发 disconnect 仍应拥有完整预算
    t = DISCONNECT_CLEANUP_BUDGET_MS * 10;
    handle();
    expect(killByPid.mock.calls.map((c) => c[0])).toEqual([42]);
    expect(exit).toHaveBeenCalledWith(0);
  });
});

describe('filterLiveBgForDisconnect（I6：防止 disconnect 盲杀已退出 PID）', () => {
  const sample = [
    { pgid: 101, status: 'running' as const },
    { pgid: 102, status: 'shell-exited' as const },
    { pgid: 103, status: 'ended' as const },
    { pgid: null, status: 'running' as const },
  ];

  it('Windows 上同时排除 ended 与 shell-exited（shell 退出后无进程组，避免 PID 复用误杀）', () => {
    expect(filterLiveBgForDisconnect(sample, 'win32').map((c) => c.pgid)).toEqual([101, null]);
  });

  it('POSIX（darwin / linux）仅排除 ended，保留 shell-exited（进程组内后代仍可安全收尾）', () => {
    expect(filterLiveBgForDisconnect(sample, 'darwin').map((c) => c.pgid)).toEqual([101, 102, null]);
    expect(filterLiveBgForDisconnect(sample, 'linux').map((c) => c.pgid)).toEqual([101, 102, null]);
  });

  it('runtime-entry.ts 接线锁：disconnect 经 filterLiveBgForDisconnect 过滤并透传 remainingMs', () => {
    const code = fs
      .readFileSync(path.resolve(__dirname, '../../src/main/agent/runtime-entry.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    expect(code).toContain('filterLiveBgForDisconnect(listAllBgCommands())');
    expect(code).toContain('killProcessGroupSync(pid, remainingMs ?? DISCONNECT_CLEANUP_BUDGET_MS)');
  });
});

describe('listAllBgCommands（跨全部流拍平且不改动表）', () => {
  afterEach(() => {
    takeBgCommands('s-disc-1');
    takeBgCommands('s-disc-2');
  });

  it('汇总多个流里的全部命令且不改动原表；修改返回数组不影响表', () => {
    const a = registerBgCommand({
      streamSessionId: 's-disc-1',
      command: 'echo a',
      mode: 'auto',
      timeoutMs: 30000,
      pgid: 101,
      sandboxTag: 'unsandboxed:test',
      out: createMemoryTail(128),
      err: createMemoryTail(128),
    });
    const b = registerBgCommand({
      streamSessionId: 's-disc-2',
      command: 'echo b',
      mode: 'explicit',
      timeoutMs: 30000,
      pgid: 202,
      sandboxTag: 'unsandboxed:test',
      out: createMemoryTail(128),
      err: createMemoryTail(128),
    });

    const snapshot = listAllBgCommands();
    expect(snapshot.map((c) => c.bgId)).toEqual(expect.arrayContaining([a.bgId, b.bgId]));
    expect(snapshot.filter((c) => c.bgId === a.bgId || c.bgId === b.bgId)).toHaveLength(2);

    // 改返回数组不影响底层表，原条目仍在各自流中
    snapshot.length = 0;
    expect(findBgCommand(a.bgId, 's-disc-1')).toBe(a);
    expect(findBgCommand(b.bgId, 's-disc-2')).toBe(b);
  });
});

describe('killProcessGroupSync', () => {
  it('非正整数 pid 直接返回，不调用 process.kill', () => {
    const killSpy = vi.spyOn(process, 'kill');
    try {
      for (const bad of [0, -1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        killProcessGroupSync(bad, DISCONNECT_CLEANUP_BUDGET_MS);
      }
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  const itPosix = process.platform === 'win32' ? it.skip : it;
  itPosix('POSIX 上同步杀掉真实 detached 进程组', { timeout: 10_000 }, async () => {
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    const pgid = child.pid!;
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', (err) => reject(err));
    });
    try {
      expect(groupAlive(pgid)).toBe(true);
      killProcessGroupSync(pgid, DISCONNECT_CLEANUP_BUDGET_MS);
      await new Promise<void>((resolve) => child.once('close', () => resolve()));
      expect(groupAlive(pgid)).toBe(false);
    } finally {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {
        // 组已不存在
      }
    }
  });

  itPosix('POSIX 进程组杀失败时降级杀单进程（非 detached 子进程）', { timeout: 10_000 }, async () => {
    const child = spawn('sleep', ['30'], { detached: false, stdio: 'ignore' });
    const pid = child.pid!;
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', (err) => reject(err));
    });
    try {
      // 非 detached 子进程的 pid 不是进程组领头：kill(-pid) 必抛 ESRCH，验证降级 kill(pid) 生效
      killProcessGroupSync(pid, DISCONNECT_CLEANUP_BUDGET_MS);
      await new Promise<void>((resolve) => child.once('close', () => resolve()));
      expect(child.signalCode).toBe('SIGKILL');
    } finally {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 已退出
      }
    }
  });

  it('POSIX 组杀与单进程杀均抛错时静默不外抛', () => {
    const killFn = vi.fn(() => {
      throw new Error('ESRCH');
    }) as unknown as typeof process.kill;
    expect(() => {
      killProcessGroupSync(999999, DISCONNECT_CLEANUP_BUDGET_MS, {
        platform: 'linux',
        killFn,
      });
    }).not.toThrow();
    expect(killFn).toHaveBeenNthCalledWith(1, -999999, 'SIGKILL');
    expect(killFn).toHaveBeenNthCalledWith(2, 999999, 'SIGKILL');
  });

  it('Windows 分支同步调用 taskkill /PID /T /F（隐藏窗口、钳制 timeout ≥ 1、抛错静默）', () => {
    const calls: Array<[string, readonly string[] | undefined, unknown]> = [];
    const spawnSyncFn = vi.fn((cmd: string, args?: readonly string[], opts?: unknown) => {
      calls.push([cmd, args, opts]);
      return { status: 0 } as ReturnType<typeof spawnSync>;
    }) as unknown as typeof spawnSync;

    killProcessGroupSync(4321, DISCONNECT_CLEANUP_BUDGET_MS, {
      platform: 'win32',
      spawnSyncFn,
    });
    killProcessGroupSync(4322, 0, {
      platform: 'win32',
      spawnSyncFn,
    });
    killProcessGroupSync(4324, Number.NaN, {
      platform: 'win32',
      spawnSyncFn,
    });
    killProcessGroupSync(4325, Number.POSITIVE_INFINITY, {
      platform: 'win32',
      spawnSyncFn,
    });

    expect(calls).toEqual([
      ['taskkill', ['/PID', '4321', '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 3000 }],
      ['taskkill', ['/PID', '4322', '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 1 }],
      ['taskkill', ['/PID', '4324', '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 1 }],
      ['taskkill', ['/PID', '4325', '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 1 }],
    ]);

    const throwingSpawn = vi.fn(() => {
      throw new Error('ENOENT');
    }) as unknown as typeof spawnSync;
    expect(() => {
      killProcessGroupSync(4323, 3000, {
        platform: 'win32',
        spawnSyncFn: throwingSpawn,
      });
    }).not.toThrow();
  });
});
