// electron/src/main/agent/bash-bg-logs.ts
//
// bash 后台命令日志的落盘治理（设计 2026-12-07 R8/R9）：
// 启动清扫（清空日志根目录）+ 滚动清零（每秒把超过 1 MiB 的日志清零）+
// 滚动定时器。日志目录本身由 paths.resolveBashBgDir() 解析（Task 5 / 6 写日志
// 时经它取）；本模块的两处清扫按需现算路径——不能走 resolveBashBgDir()，
// 它会顺手把目录建出来，而「目录不存在 → 返回 0 且不创建 / 不先创建它」
// 是这里的行为契约。
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../logger';
import { resolveTmpDir } from '../paths';

/** 单个日志文件的容量上限（1 MiB）：超过即整文件清零（后台日志只为排查，不必保全量） */
export const BG_LOG_CAP_BYTES = 1024 * 1024;
/** 滚动清零的巡检间隔 */
export const BG_LOG_SWEEP_INTERVAL_MS = 1_000;

/** 每条后台命令目录下的日志文件名（Task 5 / 6 的写入口与此对齐） */
const BG_LOG_FILE_NAMES = ['out.log', 'err.log'] as const;

// 同一个错误只告警一次（键 = 文件 / 路径 + 错误码）：滚动定时器每秒扫一轮，同一个
// 坏文件 / 同一个占用路径会反复出现，每秒一条 warn 是噪声。集合只增，量级是出现过的
// 不同坏点数，可忽略。
const warnedOnce = new Set<string>();
function warnSweepOnce(key: string, msg: string, meta: Record<string, unknown>): void {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  logger.warn(msg, meta);
}

/** 日志根目录路径（现算，不创建——与 resolveBashBgDir 的差别就在这一步） */
function bashBgRootPath(): string {
  return path.join(resolveTmpDir(), 'bash-bg');
}

/** 启动清扫：递归删除 <userData>/tmp/bash-bg（不先创建它）；失败只 warn */
export function clearBashBgDirAtBoot(): void {
  try {
    fs.rmSync(bashBgRootPath(), { recursive: true, force: true });
  } catch (err) {
    logger.warn('bash 后台日志启动清扫失败（不阻塞启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 滚动清零一轮：根目录下每个 *.log 超过 BG_LOG_CAP_BYTES 即清零；返回清零的文件数。目录不存在返回 0 且不创建 */
export function sweepBashBgLogs(): number {
  const root = bashBgRootPath();
  if (!fs.existsSync(root)) return 0;
  let cleared = 0;
  // 根目录下每个子目录是一条后台命令的日志组；只看组内的 out.log / err.log
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const name of BG_LOG_FILE_NAMES) {
      const file = path.join(root, entry.name, name);
      try {
        // 先 lstat（不跟随符号链接）：日志位被换成符号链接（悬空或指向别处）
        // 不是我们写的日志文件，跳过不清零也不告警
        if (!fs.lstatSync(file).isFile()) continue;
        if (fs.statSync(file).size > BG_LOG_CAP_BYTES) {
          fs.truncateSync(file, 0);
          cleared += 1;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // 文件不在（命令刚登记 / 组被并发清走）是常态：静默跳过，不打 warn
        if (code === 'ENOENT') continue;
        warnSweepOnce(`${file}:${code ?? 'unknown'}`, 'bash 后台日志滚动清零失败（跳过该文件）', {
          file,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return cleared;
}

/** 测试钩子：清空「同一错误只告警一次」的集合（模块级状态，跨用例隔离用） */
export function __resetSweepWarnOnceForTest(): void {
  warnedOnce.clear();
}

/** 启动滚动定时器（unref）；返回停止函数 */
export function startBashBgLogSweeper(): () => void {
  const timer = setInterval(() => {
    // 回调整体兜底（评审修复 2026-12-07）：sweepBashBgLogs 的根目录解析与列目录
    // 不在其内部 try 保护内，bash-bg 处是普通文件（ENOTDIR）、目录在 exists 与
    // 列目录之间被外部删掉（ENOENT）、权限变化（EACCES）都会向外抛——本仓没有
    // uncaughtException 处理器，抛出去就是主进程每秒一次未捕获异常直到重启
    //（event-buffer 2026-12-01 同类事故）。失败只 warn，定时器继续；同一个错误
    // 只告警一次（根目录每秒坏下去也不刷屏）。
    try {
      sweepBashBgLogs();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      warnSweepOnce(`root:${code ?? 'unknown'}`, 'bash 后台日志滚动清零失败（本轮放弃，不中断定时器）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, BG_LOG_SWEEP_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
