// electron/src/main/quit-sequence.ts
//
// 应用退出编排（设计 docs/specs/2026-12-11-windows-process-ownership-design.md §5.6 / §5.7）。
//
// 职责：
//   - runQuitSequence：在总预算内按序执行异步退出步骤，单步超时或异常记录后继续，
//     总预算耗尽后跳过剩余步骤；永不 reject。
//   - createQuitHandler：管理 Electron before-quit 的 idle / running / done 三态——
//     首次拦截并启动序列，进行中吞掉重复退出请求，完成后先切 done 再放行第二次 app.quit()
//     （超预算时改走 exitNow() 强制退出）。
//   - winSweepTwice：Windows 退出清扫封装——首轮 sweep('quit') 后若剩余预算仍 ≥ 6 秒，
//     再复核补扫一次并返回第二次结果。
//
// 模块边界：主进程专属，不得静态 import 'electron'，也不得进入 runtime 子进程静态依赖图。

import { logger } from './logger';
import type { OwnershipEngine, SweepReport } from './sandbox/win-process-ownership';

/** 退出序列总预算（毫秒） */
export const QUIT_BUDGET_MS = 15000;
/** 等待插件服务停止的单步上限（毫秒） */
export const PLUGIN_STOP_TIMEOUT_MS = 3000;
/** 停止后台文件索引子进程的单步上限（毫秒，spec 2026-12-13 §4.2.4 & 附录 A R3） */
export const FILE_INDEX_STOP_TIMEOUT_MS = 1000;
/** 停止后台文件索引子进程的退出步骤名称（用于顺序锁与日志识别） */
export const FILE_INDEX_STOP_STEP_NAME = 'stop-file-index-worker';
/** Windows 退出清扫做第二次复核所需的最低剩余预算（毫秒） */
export const WIN_SWEEP_VERIFY_MIN_REMAIN_MS = 6000;

/** 退出序列中的单个步骤 */
export interface QuitStep {
  name: string;
  run: () => Promise<void>;
  /** 可选的单步超时上限（毫秒）；未指定时受总预算剩余时间约束 */
  timeoutMs?: number;
}

/** 退出序列执行报告 */
export interface QuitSequenceReport {
  completed: string[];
  timedOut: string[];
  skipped: string[];
  exceededBudget: boolean;
  totalMs: number;
}

/** before-quit 处理器依赖注入 */
export interface QuitHandlerDeps {
  run: () => Promise<QuitSequenceReport>;
  quit: () => void;
  exitNow: () => void;
}

type StepOutcome =
  | { status: 'completed' }
  | { status: 'timedOut'; reason: 'timeout' }
  | { status: 'timedOut'; reason: 'error'; error: unknown };

/**
 * 在给定总预算内按序执行退出步骤。
 *   - 任意步骤同步抛错、异步 reject 或超时：记一条 warn 日志、计入 timedOut 后继续执行后续步骤
 *   - 进入某步前剩余预算 <= 0：不调用 step.run()，直接计入 skipped
 *   - 被超时抛弃的慢步骤后续若 reject，其 rejection 已被内部回调吸收，不引发 unhandledRejection
 *   - 任何情况下均 resolve，永不 reject
 */
export async function runQuitSequence(
  steps: QuitStep[],
  opts: { budgetMs: number; now?: () => number },
): Promise<QuitSequenceReport> {
  // 缺省时间源写成箭头函数而非直接引用 Date.now，确保 vi.useFakeTimers() 可推进时钟
  const now = opts.now ?? (() => Date.now());
  const startedAt = now();
  const completed: string[] = [];
  const timedOut: string[] = [];
  const skipped: string[] = [];

  for (const step of steps) {
    const remaining = opts.budgetMs - (now() - startedAt);
    if (remaining <= 0) {
      skipped.push(step.name);
      continue;
    }

    const stepLimit =
      step.timeoutMs !== undefined ? Math.max(0, Math.min(step.timeoutMs, remaining)) : remaining;

    let stepPromise: Promise<void>;
    try {
      stepPromise = Promise.resolve(step.run());
    } catch (err) {
      logger.warn('退出步骤同步异常（视同超时继续）', {
        step: step.name,
        error: err instanceof Error ? err.message : String(err),
      });
      timedOut.push(step.name);
      continue;
    }

    // 挂载 onRejected 将失败转为值结果：既统一竞争形态，也吸收被超时抛弃后的迟到 reject
    const settledStep: Promise<StepOutcome> = stepPromise.then(
      (): StepOutcome => ({ status: 'completed' }),
      (err: unknown): StepOutcome => ({ status: 'timedOut', reason: 'error', error: err }),
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<StepOutcome>((resolve) => {
      timer = setTimeout(() => {
        resolve({ status: 'timedOut', reason: 'timeout' });
      }, stepLimit);
      timer.unref?.();
    });

    const outcome = await Promise.race([settledStep, timeoutPromise]);
    if (timer !== undefined) clearTimeout(timer);

    if (outcome.status === 'completed') {
      completed.push(step.name);
    } else {
      if (outcome.reason === 'timeout') {
        logger.warn('退出步骤超时（继续后续步骤）', {
          step: step.name,
          timeoutMs: stepLimit,
        });
      } else {
        logger.warn('退出步骤执行异常（视同超时继续）', {
          step: step.name,
          error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
        });
      }
      timedOut.push(step.name);
    }
  }

  return {
    completed,
    timedOut,
    skipped,
    exceededBudget: timedOut.length > 0 || skipped.length > 0,
    totalMs: Math.max(0, now() - startedAt),
  };
}

/**
 * 构造 Electron before-quit 事件处理器，管理 idle / running / done 三态：
 *   - idle：调用 event.preventDefault()，切 running 并启动异步退出序列
 *   - running：仅 event.preventDefault()，吞掉序列进行中的重复退出请求
 *   - done：不做任何处理，放行第二次 app.quit() 走完 will-quit 等收尾流程
 * 序列完成后先切 done 再调用 quit() / exitNow()，避免 quit() 同步重入 before-quit 造成死循环。
 */
export function createQuitHandler(
  deps: QuitHandlerDeps,
): (event: { preventDefault(): void }) => void {
  let state: 'idle' | 'running' | 'done' = 'idle';

  return (event) => {
    if (state === 'running') {
      event.preventDefault();
      return;
    }
    if (state === 'done') {
      return;
    }

    event.preventDefault();
    state = 'running';

    let runPromise: Promise<QuitSequenceReport>;
    try {
      runPromise = Promise.resolve(deps.run());
    } catch (err) {
      logger.warn('退出序列启动异常（回退到正常退出）', {
        error: err instanceof Error ? err.message : String(err),
      });
      state = 'done';
      deps.quit();
      return;
    }

    void runPromise.then(
      (report) => {
        state = 'done';
        if (report.exceededBudget) {
          deps.exitNow();
        } else {
          deps.quit();
        }
      },
      (err: unknown) => {
        logger.warn('退出序列执行异常（回退到正常退出）', {
          error: err instanceof Error ? err.message : String(err),
        });
        state = 'done';
        deps.quit();
      },
    );
  };
}

/**
 * Windows 退出清扫：先执行一轮 sweep('quit')，若结束后剩余预算仍 ≥ thresholdMs（默认 6000ms），
 * 再复核清扫一次并返回第二次报告；否则直接返回第一次报告。
 */
export async function winSweepTwice(
  engine: OwnershipEngine,
  opts: { budgetMs: number; thresholdMs?: number; now?: () => number },
): Promise<SweepReport> {
  // 缺省时间源写成箭头函数，兼容 vi.useFakeTimers()
  const now = opts.now ?? (() => Date.now());
  const thresholdMs = opts.thresholdMs ?? WIN_SWEEP_VERIFY_MIN_REMAIN_MS;
  const t0 = now();
  const first = await engine.sweep('quit');
  const remaining = opts.budgetMs - (now() - t0);
  if (remaining >= thresholdMs) {
    return engine.sweep('quit');
  }
  return first;
}

/**
 * 构造停止后台文件索引子进程的退出步骤（spec 2026-12-13 §4.2.4 & R3）：
 * 单步上限 `FILE_INDEX_STOP_TIMEOUT_MS`（1000ms），必须排在 `will-quit` / `exitNow` 的
 * `closeFileIoForQuit()` 之前，避免 worker 在途代理读 `.gitignore` 时撞上已关闭的 FileIoService。
 */
export function fileIndexStopStep(shutdown: (timeoutMs: number) => Promise<void>): QuitStep {
  return {
    name: FILE_INDEX_STOP_STEP_NAME,
    timeoutMs: FILE_INDEX_STOP_TIMEOUT_MS,
    run: () => shutdown(FILE_INDEX_STOP_TIMEOUT_MS),
  };
}

/**
 * 超预算强退兜底清理（评审裁定 R3）：严格按「同步强杀文件索引子进程 → 关闭 FileIo → 强制退出」
 * 顺序执行；前两步各自 try/catch 记 warn，互不阻断，且 `exit()` 在 `finally` 中必被调用。
 */
export function runExitNowCleanup(deps: {
  forceKillFileIndex: () => void;
  closeFileIo: () => void;
  exit: () => void;
}): void {
  try {
    deps.forceKillFileIndex();
  } catch (err) {
    logger.warn('超预算退出前强杀文件索引子进程失败（继续强退）', {
      step: 'forceKillFileIndex',
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    deps.closeFileIo();
  } catch (err) {
    logger.warn('超预算退出前关闭文件 IO 失败（继续强退）', {
      step: 'closeFileIo',
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    deps.exit();
  }
}
