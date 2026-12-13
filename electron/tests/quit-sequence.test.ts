// electron/tests/quit-sequence.test.ts
//
// 退出序列编排单元测试（设计 docs/specs/2026-12-11-windows-process-ownership-design.md §5.6 / §5.7）。
// 覆盖：
//   - runQuitSequence：顺序完成、单步超时、总预算耗尽跳过后续、异步/同步抛错不中断、超时后迟到 reject 零未处理拒绝、计时器清理
//   - createQuitHandler：idle / running / done 三态幂等、超预算回退 exitNow、run 异常兜底 quit、先切 done 再 quit
//   - winSweepTwice：剩余 ≥ 6000ms 复核第二次并返回第二次报告、剩余 < 6000ms 只扫一次（含 6000 / 5999 边界）
//   - closeFileIoForQuit：幂等关闭文件 IO 单例

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const loggerMock = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

// 静音日志输出，避免超时/抛错用例刷屏，同时允许断言 warn 被记录
vi.mock('../src/main/logger', () => ({
  logger: loggerMock,
  default: loggerMock,
}));

import {
  runQuitSequence,
  createQuitHandler,
  winSweepTwice,
  fileIndexStopStep,
  runExitNowCleanup,
  QUIT_BUDGET_MS,
  PLUGIN_STOP_TIMEOUT_MS,
  FILE_INDEX_STOP_TIMEOUT_MS,
  FILE_INDEX_STOP_STEP_NAME,
  WIN_SWEEP_VERIFY_MIN_REMAIN_MS,
  type QuitStep,
  type QuitSequenceReport,
} from '../src/main/quit-sequence';
import { closeFileIoForQuit, getFileIoService } from '../src/main/files/file-io';
import type { OwnershipEngine, SweepReport } from '../src/main/sandbox/win-process-ownership';

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  closeFileIoForQuit();
});

/** 造一个耗时 ms 的步骤（计时器走假计时器） */
const slow = (name: string, ms: number, timeoutMs?: number): QuitStep => ({
  name,
  timeoutMs,
  run: () => new Promise<void>((r) => setTimeout(r, ms)),
});

/** 推进假计时器后取报告——runQuitSequence 的每一步都要靠它走完 */
async function run(
  steps: QuitStep[],
  budgetMs: number,
  advanceMs = 10_000,
): Promise<QuitSequenceReport> {
  vi.useFakeTimers();
  const p = runQuitSequence(steps, { budgetMs });
  await vi.advanceTimersByTimeAsync(advanceMs);
  return p;
}

describe('退出序列常量', () => {
  it('默认预算常量与设计一致', () => {
    expect(QUIT_BUDGET_MS).toBe(15000);
    expect(PLUGIN_STOP_TIMEOUT_MS).toBe(3000);
    expect(FILE_INDEX_STOP_TIMEOUT_MS).toBe(1000);
    expect(WIN_SWEEP_VERIFY_MIN_REMAIN_MS).toBe(6000);
  });
});

describe('runQuitSequence', () => {
  it('全部完成：completed 依序三步，不超预算', async () => {
    const r = await run([slow('a', 10), slow('b', 10), slow('c', 10)], 1000);
    expect(r.completed).toEqual(['a', 'b', 'c']);
    expect(r.exceededBudget).toBe(false);
  });

  it('某步超时：记入 timedOut，后续步照常执行，超预算', async () => {
    const r = await run([slow('a', 10), slow('b', 500, 50), slow('c', 10)], 1000);
    expect(r).toMatchObject({ completed: ['a', 'c'], timedOut: ['b'], skipped: [], exceededBudget: true });
    expect(loggerMock.warn).toHaveBeenCalledTimes(1);
  });

  it('预算耗尽：正在跑的步超时、剩下的步不启动进 skipped', async () => {
    // a 用 400；b 没有自己的上限 → 只受剩余预算（600）约束；预算到点时 b 没跑完，c 不启动
    const r = await run([slow('a', 400), slow('b', 700), slow('c', 10)], 1000);
    expect(r).toMatchObject({ completed: ['a'], timedOut: ['b'], skipped: ['c'], exceededBudget: true });
  });

  it('步骤抛错视同超时：记录后继续，序列不中断', async () => {
    const boom: QuitStep = { name: 'boom', run: () => Promise.reject(new Error('x')) };
    const r = await run([boom, slow('c', 10)], 1000);
    expect(r).toMatchObject({ completed: ['c'], timedOut: ['boom'], exceededBudget: true });
    expect(loggerMock.warn).toHaveBeenCalledTimes(1);
  });

  it('空步骤表：立即完成', async () => {
    const r = await run([], 1000);
    expect(r).toMatchObject({ completed: [], exceededBudget: false });
  });

  it('步骤同步 throw 视同超时：记录后继续，序列不中断', async () => {
    const syncBoom: QuitStep = {
      name: 'sync-boom',
      run: () => {
        throw new Error('sync fail');
      },
    };
    const r = await run([syncBoom, slow('after', 10)], 1000);
    expect(r).toMatchObject({
      completed: ['after'],
      timedOut: ['sync-boom'],
      skipped: [],
      exceededBudget: true,
    });
    expect(loggerMock.warn).toHaveBeenCalledTimes(1);
  });

  it('超时步骤后续迟到 reject 不引发 unhandledRejection', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectLate!: (err: Error) => void;
      const lateRejectStep: QuitStep = {
        name: 'late-reject',
        timeoutMs: 50,
        run: () =>
          new Promise<void>((_resolve, reject) => {
            rejectLate = reject;
          }),
      };

      const p = runQuitSequence([lateRejectStep, slow('next', 10)], { budgetMs: 1000 });
      await vi.advanceTimersByTimeAsync(100);
      const r = await p;
      expect(r).toMatchObject({
        completed: ['next'],
        timedOut: ['late-reject'],
        skipped: [],
        exceededBudget: true,
      });

      // 被超时抛弃的慢步骤稍后才 reject，绝不能冒泡成未处理拒绝
      rejectLate(new Error('late failure'));
      await vi.advanceTimersByTimeAsync(50);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('预算耗尽被 skipped 的步骤绝不启动，且正常完成后无残留计时器', async () => {
    vi.useFakeTimers();
    const skippedRun = vi.fn(async () => undefined);
    const p = runQuitSequence(
      [slow('a', 500), slow('b', 800), { name: 'c', run: skippedRun }],
      { budgetMs: 1000 },
    );
    await vi.advanceTimersByTimeAsync(1000);
    const r = await p;
    expect(r).toMatchObject({ completed: ['a'], timedOut: ['b'], skipped: ['c'], exceededBudget: true });
    expect(skippedRun).not.toHaveBeenCalled();

    // 再测正常完成链路：所有超时计时器都被 clearTimeout 清理干净
    const p2 = runQuitSequence([slow('fast', 10, 5000)], { budgetMs: 10_000 });
    await vi.advanceTimersByTimeAsync(10);
    await p2;
    // 推进到 b 自己那条测试用 timer 到期（1300ms）后，整个假计时器队列应清零
    await vi.advanceTimersByTimeAsync(500);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('createQuitHandler（before-quit 的三态：idle / running / done）', () => {
  function mk(report: Partial<QuitSequenceReport> = {}) {
    const deps = {
      run: vi.fn(async (): Promise<QuitSequenceReport> => ({
        completed: [],
        timedOut: [],
        skipped: [],
        exceededBudget: false,
        totalMs: 0,
        ...report,
      })),
      quit: vi.fn(),
      exitNow: vi.fn(),
    };
    return { deps, handler: createQuitHandler(deps) };
  }
  const ev = () => ({ preventDefault: vi.fn() });

  it('首次触发：preventDefault 并启动序列；完成后 quit，exitNow 不调', async () => {
    const { deps, handler } = mk();
    const e = ev();
    handler(e);
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(deps.quit).toHaveBeenCalledTimes(1));
    expect(deps.exitNow).not.toHaveBeenCalled();
  });

  it('序列进行中再次触发：吞掉——也 preventDefault，但不重复启动', async () => {
    const { deps, handler } = mk();
    handler(ev());
    const second = ev();
    handler(second);
    await vi.waitFor(() => expect(deps.quit).toHaveBeenCalledTimes(1));
    expect(second.preventDefault).toHaveBeenCalledTimes(1);
    expect(deps.run).toHaveBeenCalledTimes(1);
  });

  it('序列完成后再次触发：不 preventDefault（放行，走完整退出流程）', async () => {
    const { deps, handler } = mk();
    handler(ev());
    await vi.waitFor(() => expect(deps.quit).toHaveBeenCalledTimes(1));
    const again = ev();
    handler(again);
    expect(again.preventDefault).not.toHaveBeenCalled();
  });

  it('超预算：exitNow 被调一次，quit 不调', async () => {
    const { deps, handler } = mk({ exceededBudget: true });
    handler(ev());
    await vi.waitFor(() => expect(deps.exitNow).toHaveBeenCalledTimes(1));
    expect(deps.quit).not.toHaveBeenCalled();
  });

  it('run 抛错（防御）：仍然 quit，不许卡死不退出', async () => {
    const deps = {
      run: vi.fn(async () => {
        throw new Error('x');
      }),
      quit: vi.fn(),
      exitNow: vi.fn(),
    };
    createQuitHandler(deps)(ev());
    await vi.waitFor(() => expect(deps.quit).toHaveBeenCalledTimes(1));
  });

  it('quit() 同步重入 before-quit 时已处于 done 态（先切 done 再调 quit，不死循环）', async () => {
    const reentrantEvent = ev();
    const holder: { handler?: (event: { preventDefault(): void }) => void } = {};
    const deps = {
      run: vi.fn(async (): Promise<QuitSequenceReport> => ({
        completed: ['a'],
        timedOut: [],
        skipped: [],
        exceededBudget: false,
        totalMs: 1,
      })),
      quit: vi.fn(() => {
        // 模拟真实 Electron 在 app.quit() 内同步派发第二次 before-quit
        holder.handler?.(reentrantEvent);
      }),
      exitNow: vi.fn(),
    };
    holder.handler = createQuitHandler(deps);
    holder.handler(ev());
    await vi.waitFor(() => expect(deps.quit).toHaveBeenCalledTimes(1));
    expect(reentrantEvent.preventDefault).not.toHaveBeenCalled();
    expect(deps.run).toHaveBeenCalledTimes(1);
  });

  it('run 同步抛错（防御）：切 done 后仍然 quit，后续重入放行', () => {
    const deps = {
      run: vi.fn(() => {
        throw new Error('sync crash');
      }),
      quit: vi.fn(),
      exitNow: vi.fn(),
    };
    const handler = createQuitHandler(deps);
    const first = ev();
    handler(first);
    expect(first.preventDefault).toHaveBeenCalledTimes(1);
    expect(deps.quit).toHaveBeenCalledTimes(1);
    expect(deps.exitNow).not.toHaveBeenCalled();

    const again = ev();
    handler(again);
    expect(again.preventDefault).not.toHaveBeenCalled();
  });
});

describe('winSweepTwice（退出的第 3 步）', () => {
  const report: SweepReport = { reason: 'quit', roots: 0, attributed: 0, killed: 0, failed: 0, ms: 0 };
  function mkEngine() {
    return { sweep: vi.fn(async () => report) } as unknown as OwnershipEngine;
  }

  it('第一次之后剩余仍 ≥ 6000ms → 再复核一次，返回第二次的报告', async () => {
    const eng = mkEngine();
    await winSweepTwice(eng, { budgetMs: 15000, now: vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1000) });
    expect(eng.sweep).toHaveBeenCalledTimes(2);
  });

  it('剩余不足 6000ms → 只扫一次', async () => {
    const eng = mkEngine();
    await winSweepTwice(eng, { budgetMs: 15000, now: vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(10000) });
    expect(eng.sweep).toHaveBeenCalledTimes(1);
  });

  it('边界：剩余恰好 6000ms 跑第二次并返回第二次报告', async () => {
    const r1: SweepReport = { reason: 'quit', roots: 2, attributed: 3, killed: 2, failed: 0, ms: 9000 };
    const r2: SweepReport = { reason: 'quit', roots: 1, attributed: 1, killed: 1, failed: 0, ms: 500 };
    const sweep = vi.fn().mockResolvedValueOnce(r1).mockResolvedValueOnce(r2);
    const eng = { sweep } as unknown as OwnershipEngine;

    const res = await winSweepTwice(eng, {
      budgetMs: 15000,
      now: vi.fn().mockReturnValueOnce(1000).mockReturnValueOnce(10000), // 剩余 15000 - 9000 = 6000
    });

    expect(sweep).toHaveBeenCalledTimes(2);
    expect(sweep).toHaveBeenNthCalledWith(1, 'quit');
    expect(sweep).toHaveBeenNthCalledWith(2, 'quit');
    expect(res).toBe(r2);
  });

  it('边界：剩余 5999ms 只跑一次并返回第一次报告', async () => {
    const r1: SweepReport = { reason: 'quit', roots: 2, attributed: 3, killed: 2, failed: 0, ms: 9001 };
    const sweep = vi.fn().mockResolvedValueOnce(r1);
    const eng = { sweep } as unknown as OwnershipEngine;

    const res = await winSweepTwice(eng, {
      budgetMs: 15000,
      now: vi.fn().mockReturnValueOnce(1000).mockReturnValueOnce(10001), // 剩余 15000 - 9001 = 5999
    });

    expect(sweep).toHaveBeenCalledTimes(1);
    expect(sweep).toHaveBeenCalledWith('quit');
    expect(res).toBe(r1);
  });
});

describe('closeFileIoForQuit', () => {
  it('幂等可重复调用：清空单例且二次调用不抛错', () => {
    const first = getFileIoService();
    expect(() => closeFileIoForQuit()).not.toThrow();
    expect(() => closeFileIoForQuit()).not.toThrow();
    const second = getFileIoService();
    expect(second).not.toBe(first);
  });
});

describe('文件索引子进程退出顺序锁（Review Focus #5 / 评审裁定 R3）', () => {
  /** 造一个把发生顺序记进 order 的即时步骤 */
  const mark = (name: string, order: string[]): QuitStep => ({
    name,
    run: async () => {
      order.push(name);
    },
  });

  it('fileIndexStopStep：步骤名 / 单步上限 1000ms / 以同一上限调用 shutdown', async () => {
    const shutdown = vi.fn(async (_timeoutMs: number): Promise<void> => undefined);
    const step = fileIndexStopStep(shutdown);

    expect(step.name).toBe('stop-file-index-worker');
    expect(step.name).toBe(FILE_INDEX_STOP_STEP_NAME);
    expect(step.timeoutMs).toBe(1000);
    expect(step.timeoutMs).toBe(FILE_INDEX_STOP_TIMEOUT_MS);

    const r = await run([step], QUIT_BUDGET_MS);
    expect(r).toMatchObject({ completed: ['stop-file-index-worker'], timedOut: [], skipped: [] });
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(shutdown).toHaveBeenCalledWith(1000);
  });

  it('正常退出：stop-file-index-worker 完成后才轮到 will-quit 的 closeFileIoForQuit，不走 forceKill', async () => {
    vi.useFakeTimers();
    const order: string[] = [];

    const handler = createQuitHandler({
      run: () =>
        runQuitSequence(
          [
            mark('stop-runtimes', order),
            mark('plugin-services', order),
            fileIndexStopStep(async () => {
              order.push('file-index:shutdown');
            }),
          ],
          { budgetMs: QUIT_BUDGET_MS },
        ),
      // 真实 Electron：序列完成后第二次 app.quit() 派发 will-quit → closeFileIoForQuit()
      quit: () => {
        order.push('closeFileIoForQuit');
        closeFileIoForQuit();
      },
      exitNow: () => {
        order.push('unexpected-exitNow');
      },
    });

    handler({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(100);

    expect(order).toEqual(['stop-runtimes', 'plugin-services', 'file-index:shutdown', 'closeFileIoForQuit']);
    // 文件索引子进程在 FileIoService 关闭之前已经停掉（评审裁定 R3：worker 在途代理读不得撞上已关闭的 FileIoService）
    expect(order.indexOf('file-index:shutdown')).toBeLessThan(order.indexOf('closeFileIoForQuit'));
  });

  it('子进程卡死：单步 1000ms 到点即放弃、不阻塞后续步骤；超预算走 exitNow 时 forceKill 先于 closeFileIoForQuit', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let report: QuitSequenceReport | null = null;

    const handler = createQuitHandler({
      run: async () => {
        report = await runQuitSequence(
          [
            fileIndexStopStep(() => new Promise<void>(() => {})), // 模拟子进程卡死不回 exit
            mark('win-sweep', order),
          ],
          { budgetMs: QUIT_BUDGET_MS },
        );
        return report;
      },
      quit: () => {
        order.push('unexpected-quit');
      },
      exitNow: () =>
        runExitNowCleanup({
          forceKillFileIndex: () => {
            order.push('file-index:forceKill');
          },
          closeFileIo: () => {
            order.push('closeFileIoForQuit');
            closeFileIoForQuit();
          },
          exit: () => {
            order.push('app.exit(0)');
          },
        }),
    });

    handler({ preventDefault: vi.fn() });
    // 推进 999ms：步骤仍在等，后续步骤尚未开始（证明上限确是 1000ms 而不是更早放弃）
    await vi.advanceTimersByTimeAsync(FILE_INDEX_STOP_TIMEOUT_MS - 1);
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(report).not.toBeNull();
    expect(report).toMatchObject({
      completed: ['win-sweep'],
      timedOut: ['stop-file-index-worker'],
      skipped: [],
      exceededBudget: true,
    });
    expect(order).toEqual(['win-sweep', 'file-index:forceKill', 'closeFileIoForQuit', 'app.exit(0)']);
    expect(order.indexOf('file-index:forceKill')).toBeLessThan(order.indexOf('closeFileIoForQuit'));
  });

  it('runExitNowCleanup：任一收尾步骤抛错都不阻断后续收尾与 exit（exit 恒被调一次）', () => {
    const exit = vi.fn();
    runExitNowCleanup({
      forceKillFileIndex: () => {
        throw new Error('kill failed');
      },
      closeFileIo: () => {
        throw new Error('close failed');
      },
      exit,
    });

    expect(exit).toHaveBeenCalledTimes(1);
    // 两个步骤的失败各留一条 warn（不吞状态：step 名进日志）
    expect(loggerMock.warn).toHaveBeenCalledTimes(2);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining('继续强退'),
      expect.objectContaining({ step: 'forceKillFileIndex', error: 'kill failed' }),
    );
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining('继续强退'),
      expect.objectContaining({ step: 'closeFileIo', error: 'close failed' }),
    );
  });

  it('runExitNowCleanup：forceKill 抛错时 closeFileIo 照常执行', () => {
    const order: string[] = [];
    runExitNowCleanup({
      forceKillFileIndex: () => {
        order.push('forceKill-throws');
        throw new Error('kill failed');
      },
      closeFileIo: () => {
        order.push('closeFileIo');
      },
      exit: () => {
        order.push('exit');
      },
    });
    expect(order).toEqual(['forceKill-throws', 'closeFileIo', 'exit']);
  });

  it('主进程入口接线锁：main/index.ts 接线预热、切换、fileIndexStopStep 与 runExitNowCleanup', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../src/main/index.ts'), 'utf8');
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !/^\s*\/\//.test(line))
      .join('\n');

    expect(code).toContain('fileIndexStopStep(');
    expect(code).toContain('getFileIndexManager().shutdown(');
    expect(code).toContain('runExitNowCleanup(');
    expect(code).toContain('getFileIndexManager().forceKill()');
    expect(code).toContain('getFileIndexManager().activateWorkspace(');

    // onWorkspaceSwitched 与 firstWorkspace 两处均须触发 activateWorkspace
    const activateMatches = code.match(/getFileIndexManager\(\)\.activateWorkspace\(/g) ?? [];
    expect(activateMatches.length).toBeGreaterThanOrEqual(2);

    // boot 预热须在 registerIpcHandlers 之后（确保 onIndexReady 与 initFileIo 已就绪）
    const ipcIdx = code.indexOf('registerIpcHandlers({');
    const firstWsActivateIdx = code.indexOf(
      'getFileIndexManager().activateWorkspace(firstWorkspace.id',
    );
    expect(ipcIdx).toBeGreaterThan(-1);
    expect(firstWsActivateIdx).toBeGreaterThan(ipcIdx);
  });
});
