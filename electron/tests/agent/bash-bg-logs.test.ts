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
import { logger } from '../../src/main/logger';
import {
  BG_LOG_CAP_BYTES,
  BG_LOG_SWEEP_INTERVAL_MS,
  __resetSweepWarnOnceForTest,
  clearBashBgDirAtBoot,
  sweepBashBgLogs,
  startBashBgLogSweeper,
} from '../../src/main/agent/bash-bg-logs';

const bgRoot = () => path.join(resolveTmpDir(), 'bash-bg');

/** EACCES 语义在本环境不可造（Windows 无完整 POSIX 权限位、root 越权写）——相应夹具/用例跳过 */
const eaccUnproducible =
  process.platform === 'win32' ||
  (typeof process.getuid === 'function' && process.getuid() === 0);

/** POSIX 权限位断言只在有完整权限位的平台上成立（Windows 的 stat.mode 恒按 0666 / 0444 报） */
const itPosix = process.platform === 'win32' ? it.skip : it;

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
  __resetSweepWarnOnceForTest(); // 「同一错误只告警一次」的集合是模块级状态，跨用例隔离
});

describe('bash 后台命令日志（根目录解析 / 启动清扫 / 滚动清零）', () => {
  it('resolveBashBgDir：落在 <userData>/tmp/bash-bg，目录存在，重复调用同一路径', () => {
    expect(resolveBashBgDir()).toBe(bgRoot());
    expect(fs.existsSync(resolveBashBgDir())).toBe(true);
  });

  itPosix('resolveBashBgDir：新建的日志根目录是 0700（同组与其他用户不可进）', () => {
    const prevUmask = process.umask(0o022); // 同上：固定 umask，断言才有牙
    try {
      expect(fs.statSync(resolveBashBgDir()).mode & 0o077).toBe(0);
    } finally {
      process.umask(prevUmask);
    }
  });

  it('clearBashBgDirAtBoot：删掉整个日志根目录；目录不存在时不抛', () => {
    makeBgLog('bg-aaaaaa', 3, 'x');
    // 兄弟哨兵：日志根目录之外（<userData>/tmp 下）的东西不误删
    const sentinel = path.join(resolveTmpDir(), 'not-bash-bg.txt');
    fs.writeFileSync(sentinel, 'keep me');
    try {
      clearBashBgDirAtBoot();
      expect(fs.existsSync(bgRoot())).toBe(false);
      expect(fs.existsSync(sentinel)).toBe(true); // 只删日志根目录，兄弟不误删
      expect(() => clearBashBgDirAtBoot()).not.toThrow(); // 再跑一次目录仍不存在
    } finally {
      fs.rmSync(sentinel, { force: true });
    }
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

  it('startBashBgLogSweeper：日志根目录是普通文件时（ENOTDIR）本轮只 warn、不向外抛', () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      fs.writeFileSync(bgRoot(), '占用 bash-bg 路径的普通文件');
      const stop = startBashBgLogSweeper();
      expect(() => vi.advanceTimersByTime(BG_LOG_SWEEP_INTERVAL_MS)).not.toThrow();
      expect(warnSpy).toHaveBeenCalledTimes(1); // 每轮恰好一条「本轮放弃」告警，定时器不中断
      stop();
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('startBashBgLogSweeper：同一个错误只告警一次（根目录每秒坏下去也不刷屏）', () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      fs.writeFileSync(bgRoot(), '占用 bash-bg 路径的普通文件');
      const stop = startBashBgLogSweeper();
      vi.advanceTimersByTime(BG_LOG_SWEEP_INTERVAL_MS * 5);
      expect(warnSpy).toHaveBeenCalledTimes(1); // 同一个错误只告警一次，不再每秒一条
      stop();
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('sweepBashBgLogs：坏文件只 warn 跳过、不抛（同一错误只告警一次）；文件不在（ENOENT）静默跳过；同轮正常超限文件仍被清零、返回数不含失败的', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    let readonlyOut: string | null = null;
    try {
      // 悬空符号链接——statSync 跟随链接 → ENOENT：文件不在是常态（命令刚登记 /
      // 目录被并发清走），静默跳过、不打 warn
      const sDir = path.join(bgRoot(), 'bg-symlink');
      fs.mkdirSync(sDir, { recursive: true });
      fs.symlinkSync('missing-target', path.join(sDir, 'out.log'));
      fs.writeFileSync(path.join(sDir, 'err.log'), '');
      // 坏文件：只读的超限文件——truncateSync → EACCES（win32 / root 下无此语义，跳过该夹具）；
      // 同组再放一个超限的 err.log——坏文件不挡同组内其它文件被清零
      if (!eaccUnproducible) {
        const r = makeBgLog('bg-readonly', BG_LOG_CAP_BYTES + 1, 'x'.repeat(BG_LOG_CAP_BYTES + 1));
        readonlyOut = path.join(r.dir, 'out.log');
        fs.chmodSync(readonlyOut, 0o444);
      }
      // 同轮的正常超限文件：仍应被清零
      const good = makeBgLog('bg-good', BG_LOG_CAP_BYTES + 1, '');

      let first = -1;
      let second = -1;
      expect(() => {
        first = sweepBashBgLogs();
        second = sweepBashBgLogs(); // 第二轮：good 已清零、坏文件不再刷 warn
      }).not.toThrow();
      expect(first).toBe(readonlyOut ? 2 : 1); // good.out +（非 root 时）坏文件组的超限 err.log
      expect(second).toBe(0); // 第二轮已无事可做
      expect(fs.statSync(good.out).size).toBe(0);
      // 坏文件所在组的超限 err.log 照常被清零（同组失败不挡其它文件）
      if (readonlyOut) {
        expect(fs.statSync(path.join(bgRoot(), 'bg-readonly', 'err.log')).size).toBe(0);
        expect(fs.statSync(readonlyOut).size).toBe(BG_LOG_CAP_BYTES + 1); // 坏文件本体不动
      }
      expect(warnSpy).toHaveBeenCalledTimes(readonlyOut ? 1 : 0); // 只读坏文件恰好一条 warn、且不逐轮重复
    } finally {
      warnSpy.mockRestore();
      // 权限改回去，beforeEach 才能删掉目录（断言失败中断时同样要保清理可行）
      if (readonlyOut) fs.chmodSync(readonlyOut, 0o644);
    }
  });

  it.skipIf(eaccUnproducible)(
    'clearBashBgDirAtBoot：删不掉的内含文件子目录（rmSync 浮出 ENOTEMPTY——EPERM 被 recursive 删除收进目录非空）只 warn、不抛',
    () => {
      // macOS 实测浮出 ENOTEMPTY 而非 EACCES：0o555 目录里删内部文件被拒（EPERM），
      // rmSync 的 recursive 删除把它收成「目录非空」一条报上来
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const stuck = path.join(bgRoot(), 'bg-stuck');
      fs.mkdirSync(stuck, { recursive: true });
      fs.writeFileSync(path.join(stuck, 'out.log'), 'x');
      fs.chmodSync(stuck, 0o555);
      try {
        expect(() => clearBashBgDirAtBoot()).not.toThrow();
        expect(warnSpy).toHaveBeenCalledTimes(1); // 失败只 warn
      } finally {
        warnSpy.mockRestore();
        fs.chmodSync(stuck, 0o755); // 权限改回去，清理才能删掉目录
      }
    },
  );

  it('启动接线（源码锁）：index.ts 在 sweepTaggedOrphans 之后调用 clearBashBgDirAtBoot 与 startBashBgLogSweeper', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../src/main/index.ts'), 'utf8');
    const boot = src.indexOf('sweepTaggedOrphans(listWorkspaces()');
    // boot 为 -1 时（锚点文本变了）后面两个 indexOf 仍会大于 -1——锁退化成「存在即可」，
    // 这里先把锚点本身锁住
    expect(boot).toBeGreaterThan(-1);
    expect(src.indexOf('clearBashBgDirAtBoot()')).toBeGreaterThan(boot);
    expect(src.indexOf('startBashBgLogSweeper()')).toBeGreaterThan(boot);
  });
});
