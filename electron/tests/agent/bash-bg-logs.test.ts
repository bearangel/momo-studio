// electron/tests/agent/bash-bg-logs.test.ts
//
// bash 后台命令日志（设计 2026-12-07 R8/R9）：
// 日志根目录解析（paths.resolveBashBgDir）、启动清扫（clearBashBgDirAtBoot）、
// 滚动清零（sweepBashBgLogs）与定时器（startBashBgLogSweeper）的行为锁 +
// index.ts 启动接线的源码锁（读源方式沿用 runner-lookup-lock.test.ts）。
//
// 目录隔离：一律经 paths.ts 解析（setup/user-data-isolation.ts 已把
// AP_USER_DATA_DIR 重定向到本文件级 temp），不拼真实 ~/.momo-studio。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { resolveTmpDir, resolveBashBgDir } from '../../src/main/paths';
import {
  BG_LOG_CAP_BYTES,
  BG_LOG_SWEEP_INTERVAL_MS,
  clearBashBgDirAtBoot,
  sweepBashBgLogs,
  startBashBgLogSweeper,
} from '../../src/main/agent/bash-bg-logs';

const bgRoot = () => path.join(resolveTmpDir(), 'bash-bg');

/** 造一条后台命令的日志目录：<root>/<id>/out.log（可再补 err.log） */
function makeBgLog(id: string, outSize: number, errBody?: string): { dir: string; out: string } {
  const dir = path.join(bgRoot(), id);
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, 'out.log');
  fs.writeFileSync(out, Buffer.alloc(outSize));
  if (errBody !== undefined) fs.writeFileSync(path.join(dir, 'err.log'), errBody);
  return { dir, out };
}

beforeEach(() => {
  fs.rmSync(bgRoot(), { recursive: true, force: true });
});

describe('bash 后台命令日志（根目录解析 / 启动清扫 / 滚动清零）', () => {
  it('resolveBashBgDir：落在 <userData>/tmp/bash-bg，目录存在，重复调用同一路径', () => {
    expect(resolveBashBgDir()).toBe(bgRoot());
    expect(fs.existsSync(resolveBashBgDir())).toBe(true);
  });

  it('clearBashBgDirAtBoot：删掉整个日志根目录；目录不存在时不抛', () => {
    makeBgLog('bg-aaaaaa', 3, 'x');
    clearBashBgDirAtBoot();
    expect(fs.existsSync(bgRoot())).toBe(false);
    expect(() => clearBashBgDirAtBoot()).not.toThrow(); // 再跑一次目录仍不存在
  });

  it('sweepBashBgLogs：超过 1 MiB 的日志清零、未超的不动；返回清零的文件数', () => {
    const a = makeBgLog('bg-aaaaaa', BG_LOG_CAP_BYTES + 1, 'abc');
    const b = makeBgLog('bg-bbbbbb', BG_LOG_CAP_BYTES + 1, '');
    expect(sweepBashBgLogs()).toBe(2); // 两个 out.log 清零；err.log 未超不动
    expect(fs.statSync(a.out).size).toBe(0);
    expect(fs.readFileSync(path.join(a.dir, 'err.log'), 'utf8')).toBe('abc');
    expect(fs.statSync(b.out).size).toBe(0);
  });

  it('sweepBashBgLogs：日志根目录不存在 → 返回 0 且不创建目录', () => {
    expect(sweepBashBgLogs()).toBe(0);
    expect(fs.existsSync(bgRoot())).toBe(false);
  });

  it('startBashBgLogSweeper：每 1 秒清一轮；停止函数调用后不再清', () => {
    vi.useFakeTimers();
    try {
      const { out } = makeBgLog('bg-cccccc', BG_LOG_CAP_BYTES + 1, '');
      const stop = startBashBgLogSweeper();
      vi.advanceTimersByTime(BG_LOG_SWEEP_INTERVAL_MS + 10);
      expect(fs.statSync(out).size).toBe(0);

      stop();
      fs.writeFileSync(out, Buffer.alloc(BG_LOG_CAP_BYTES + 1));
      vi.advanceTimersByTime(BG_LOG_SWEEP_INTERVAL_MS * 3);
      expect(fs.statSync(out).size).toBe(BG_LOG_CAP_BYTES + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('启动接线（源码锁）：index.ts 在 sweepTaggedOrphans 之后调用 clearBashBgDirAtBoot 与 startBashBgLogSweeper', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../src/main/index.ts'), 'utf8');
    const boot = src.indexOf('sweepTaggedOrphans(listWorkspaces()');
    expect(src.indexOf('clearBashBgDirAtBoot()')).toBeGreaterThan(boot);
    expect(src.indexOf('startBashBgLogSweeper()')).toBeGreaterThan(boot);
  });
});
