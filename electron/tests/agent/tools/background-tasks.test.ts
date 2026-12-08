// electron/tests/agent/tools/background-tasks.test.ts
//
// 验证 bash 后台命令表（按流归属）与循环检测的豁免谓词：
//   - newBgId / register / find / take / markBgKeptByPgid：表的基本读写
//   - bgReadLimitReached / isExemptBgReadCall：读取上限与「真在等」豁免（设计 R13）
//   - groupAlive：进程组存活探测（POSIX kill 0；win32 恒 false，用例跳过）
//   - bgStatusLabel / disposeBgCommands：状态短语与流收尾清理
//
// 保真度要点（momo-test-rules）：
//   - 编号由被测模块用 node:crypto 随机生成，测试不 mock、不占位——「1000 次无重复」
//     锁的是真实唯一性
//   - groupAlive 用真实 detached 子进程探真实进程组；先等 'spawn' 事件再断言 true
//     （fork 与子进程内 setsid 之间有微小窗口，等 exec 完成才能保证组已建立），
//     杀组后等 'close'（子进程没被 reap 前仍是组员）才断言 false；win32 无进程组
//     语义，用例跳过
//   - 日志目录走 paths.ts 解析（测试环境由 tests/setup/user-data-isolation.ts
//     重定向 AP_USER_DATA_DIR），不写真实用户目录；每个用例结束把根目录整个清掉
//   - dispose 删失败的分支用「带 NUL 字节的目录名」注入（Node 对含 NUL 的路径
//     直接同步抛错），断言不抛、stderr 有一行中文 warn、条数照常返回

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BG_ID_RE,
  BG_PROGRESS_MIN_WAITED_MS,
  BG_READ_COUNT_MAX,
  BG_WAIT_BUDGET_MS,
  bgLogDir,
  bgReadLimitReached,
  bgStatusLabel,
  disposeBgCommands,
  findBgCommand,
  groupAlive,
  isExemptBgReadCall,
  listBgCommands,
  markBgKeptByPgid,
  newBgId,
  registerBgCommand,
  takeBgCommands,
} from '../../../src/main/agent/tools/background-tasks';
import { createMemoryTail } from '../../../src/main/agent/tools/background-output';
import { resolveBashBgDir } from '../../../src/main/paths';

/** 登记一条后台命令的夹具：默认 s1 / auto / pgid null，over 覆盖登记入参 */
type RegisterInput = Parameters<typeof registerBgCommand>[0];
function mkCmd(over: Partial<RegisterInput> = {}) {
  return registerBgCommand({
    streamSessionId: 's1',
    command: 'echo x',
    mode: 'auto',
    timeoutMs: 30000,
    pgid: null,
    sandboxTag: 'unsandboxed:test',
    out: createMemoryTail(1024),
    err: createMemoryTail(1024),
    ...over,
  });
}

beforeEach(() => {
  rmSync(resolveBashBgDir(), { recursive: true, force: true });
});

afterEach(() => {
  takeBgCommands('s1');
  takeBgCommands('s2');
  rmSync(resolveBashBgDir(), { recursive: true, force: true });
});

describe('后台命令表', () => {
  it('newBgId：形如 bg-xxxxxx，连续 1000 次无重复', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 1000; i += 1) {
      const id = newBgId();
      expect(id).toMatch(BG_ID_RE);
      ids.add(id);
    }
    expect(ids.size).toBe(1000);
  });

  it('register / find：按编号 + 流查得到；别的流查不到', () => {
    const c = mkCmd();
    expect(findBgCommand(c.bgId, 's1')).toBe(c);
    expect(findBgCommand(c.bgId, 's2')).toBeUndefined();
    expect(findBgCommand('bg-zzzzzz', 's1')).toBeUndefined();
    // 登记时的缺省运行态字段：running / exitCode null / 计数与进度清零 / logDir null
    expect(c.status).toBe('running');
    expect(c.exitCode).toBeNull();
    expect(c.kept).toBe(false);
    expect(c.totalWaitedMs).toBe(0);
    expect(c.readCount).toBe(0);
    expect(c.emptyWaitStreak).toBe(0);
    expect(c.lastRead).toBeNull();
    expect(c.endedChecked).toBe(false);
    expect(c.logDir).toBeNull();
    expect(c.startedAt).toBeLessThanOrEqual(Date.now());
  });

  it('register 带 bgId：用给定的编号，newBgId() 不再发出它；格式不合格抛错且不入表', () => {
    // 显式后台的日志目录在登记前按编号独占创建——编号由调用方带来（设计 §6.1
    // 「编号单点生成、沿线透传」）：给定时登记用它，并保证 newBgId() 不再发出它。
    // 编号手写（合法格式即可）——若用 newBgId() 取，given 本身已在已发集合里，
    // 「不再发出」的断言会空转
    const given = 'bg-123456';
    const c = mkCmd({ bgId: given });
    expect(c.bgId).toBe(given);
    expect(findBgCommand(given, 's1')).toBe(c);
    for (let i = 0; i < 200; i += 1) {
      expect(newBgId()).not.toBe(given);
    }
    // 格式不合格（它会成为目录名，不能放任意字符串进来）抛中文错误，表里不多出条目
    const before = listBgCommands('s1').length;
    expect(() => mkCmd({ bgId: '../x' })).toThrow('后台命令编号不合法');
    expect(() => mkCmd({ bgId: 'bg-ZZZZZZ' })).toThrow('后台命令编号不合法');
    expect(listBgCommands('s1')).toHaveLength(before);
  });

  it('takeBgCommands：取出并清空；再取为空；别的流不受影响', () => {
    const a = mkCmd();
    const b = mkCmd({ streamSessionId: 's2' });
    expect(takeBgCommands('s1').map((cmd) => cmd.bgId)).toEqual([a.bgId]);
    expect(takeBgCommands('s1')).toEqual([]);
    expect(findBgCommand(b.bgId, 's2')).toBe(b);
  });

  it('markBgKeptByPgid：命中标 kept 并返回；未命中返回 undefined', () => {
    const c = mkCmd({ pgid: 4242 });
    expect(markBgKeptByPgid(4242)).toBe(c);
    expect(c.kept).toBe(true);
    expect(markBgKeptByPgid(1)).toBeUndefined();
  });

  it('markBgKeptByPgid：已结束的命令不标（pgid 复用时保留不落错对象）、遍历全部命中并返回第一个未结束的', () => {
    // 同一 pgid 在本回合内被新命令复用（旧命令已结束）：标成保留的必须是新命令——
    // 标错对象会让新命令的日志目录在回合结束时被误删
    const old = mkCmd({ pgid: 4242 });
    old.status = 'ended';
    const fresh = mkCmd({ pgid: 4242, streamSessionId: 's2' });
    expect(markBgKeptByPgid(4242)).toBe(fresh); // 返回第一个未结束的命中
    expect(fresh.kept).toBe(true);
    expect(old.kept).toBe(false);
  });

  it('bgReadLimitReached：未到 → null；累计等待到上限 → wait-budget；读取次数到上限 → read-count', () => {
    const c = mkCmd();
    expect(bgReadLimitReached(c)).toBeNull();
    // 上限减一仍放行（恰好到上限才拦——两道上限各验一次边界）
    c.totalWaitedMs = BG_WAIT_BUDGET_MS - 1;
    expect(bgReadLimitReached(c)).toBeNull();
    c.totalWaitedMs = BG_WAIT_BUDGET_MS;
    expect(bgReadLimitReached(c)).toBe('wait-budget');
    c.totalWaitedMs = 0;
    c.readCount = BG_READ_COUNT_MAX - 1;
    expect(bgReadLimitReached(c)).toBeNull();
    c.readCount = BG_READ_COUNT_MAX;
    expect(bgReadLimitReached(c)).toBe('read-count');
  });

  it('bgStatusLabel：exitCode 为 null 的渲染（退出码未知，如 abort 杀掉的命令）', () => {
    const c = mkCmd();
    c.status = 'ended';
    c.exitCode = null;
    expect(bgStatusLabel(c)).toBe('已结束（exit_code: null，运行 0s）');
    c.exitCode = 0;
    c.status = 'shell-exited';
    expect(bgStatusLabel(c)).toBe('启动它的命令已退出（exit_code: 0），其子进程仍在运行');
  });

  it('isExemptBgReadCall：真值表', () => {
    const c = mkCmd();
    const call = (args: Record<string, unknown>) => isExemptBgReadCall('bash', args, 's1');
    expect(isExemptBgReadCall('read_file', { bgId: c.bgId, waitMs: 1000 }, 's1')).toBe(false);
    expect(call({ command: 'ls' })).toBe(false); // 没有 bgId
    expect(call({ bgId: c.bgId })).toBe(false); // 没有 waitMs
    expect(call({ bgId: c.bgId, waitMs: 0 })).toBe(false);
    expect(call({ bgId: 'bg-zzzzzz', waitMs: 1000 })).toBe(false); // 编号不存在
    expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(false); // 首次读取（lastRead 为 null）
    c.lastRead = { progressed: false, waitedMs: BG_PROGRESS_MIN_WAITED_MS - 1 };
    expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(false);
    c.lastRead = { progressed: false, waitedMs: BG_PROGRESS_MIN_WAITED_MS };
    expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(true);
    c.lastRead = { progressed: true, waitedMs: 0 };
    expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(true);
    // 豁免成立的形态下补边界：多余参数的读取形态 execute 必拒绝（command /
    // run_in_background / timeoutMs 与 bgId 不同传）——失败读取不更新 lastRead，
    // 豁免若放行它们，这里陈旧的 progressed 会一直掩护畸形读取、绕过循环检测
    expect(call({ bgId: c.bgId, waitMs: 1000, command: 'ls' })).toBe(false);
    expect(call({ bgId: c.bgId, waitMs: 1000, run_in_background: true })).toBe(false);
    expect(call({ bgId: c.bgId, waitMs: 1000, timeoutMs: 1000 })).toBe(false);
    // 非有限 waitMs 不豁免（NaN / Infinity 过掉 waitMs <= 0 的检查）
    expect(call({ bgId: c.bgId, waitMs: Number.NaN })).toBe(false);
    expect(call({ bgId: c.bgId, waitMs: Number.POSITIVE_INFINITY })).toBe(false);
    // 非字符串 bgId / 非数字 waitMs：类型不对直接不豁免
    expect(isExemptBgReadCall('bash', { bgId: 42, waitMs: 1000 }, 's1')).toBe(false);
    expect(call({ bgId: c.bgId, waitMs: '1000' as unknown as number })).toBe(false);
    // 别的流里的同编号：后台命令表按流归属，别的流查不到
    expect(isExemptBgReadCall('bash', { bgId: c.bgId, waitMs: 1000 }, 's2')).toBe(false);
    c.status = 'ended';
    expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(false);
    c.status = 'running';
    c.readCount = BG_READ_COUNT_MAX;
    expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(false);
    c.readCount = 0;
    c.totalWaitedMs = BG_WAIT_BUDGET_MS;
    expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(false);
  });

  // win32 没有进程组语义（groupAlive 恒 false），本用例跳过
  const itPosix = process.platform === 'win32' ? it.skip : it;
  itPosix(
    'groupAlive：自己的进程组活着 → true；退出后 → false；不存在的进程组 → false',
    { timeout: 10_000 },
    async () => {
      const child = spawn('sleep', ['2'], { detached: true, stdio: 'ignore' });
      const pgid = child.pid!;
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => resolve());
        child.once('error', (err) => reject(err));
      });
      try {
        expect(groupAlive(pgid)).toBe(true);
        process.kill(-pgid, 'SIGKILL');
        await new Promise<void>((resolve) => child.once('close', () => resolve()));
        expect(groupAlive(pgid)).toBe(false);
      } finally {
        // 兜底防泄漏：前面断言失败时把进程组清掉（已死则忽略）
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          // 组已不存在
        }
      }
      expect(groupAlive(99999999)).toBe(false);
    },
  );

  it('bgStatusLabel：三种状态逐字', () => {
    const c = mkCmd();
    expect(bgStatusLabel(c, c.startedAt + 95_000)).toBe('运行中（已运行 95s）');
    c.status = 'shell-exited';
    c.exitCode = 0;
    expect(bgStatusLabel(c)).toBe('启动它的命令已退出（exit_code: 0），其子进程仍在运行');
    c.status = 'ended';
    expect(bgStatusLabel(c, c.startedAt + 143_000)).toBe('已结束（exit_code: 0，运行 143s）');
  });

  it('bgStatusLabel：已结束命令的运行时长取结束时刻（endedAt），不随读取时刻增长', () => {
    // 命令在 +5s 结束：+600s 读取到的状态行仍是「运行 5s」（设计 §6.1 的秒数指运行时长）
    const c = mkCmd();
    c.status = 'ended';
    c.exitCode = 0;
    c.endedAt = c.startedAt + 5_000;
    expect(bgStatusLabel(c, c.startedAt + 600_000)).toBe('已结束（exit_code: 0，运行 5s）');
  });

  it('disposeBgCommands：清表、删未保留的日志目录、保留已保留的', () => {
    expect(bgLogDir('bg-abc123')).toBe(join(resolveBashBgDir(), 'bg-abc123'));
    const keptDir = join(resolveBashBgDir(), 'bg-keeeee');
    const kept = mkCmd({ mode: 'explicit', logDir: keptDir });
    mkdirSync(keptDir, { recursive: true });
    kept.kept = true;
    const unkeptDir = join(resolveBashBgDir(), 'bg-unkeee');
    mkCmd({ mode: 'explicit', logDir: unkeptDir });
    mkdirSync(unkeptDir, { recursive: true });
    const other = mkCmd({ streamSessionId: 's2' });

    expect(disposeBgCommands('s1')).toBe(2);
    expect(listBgCommands('s1')).toEqual([]);
    expect(existsSync(keptDir)).toBe(true);
    expect(existsSync(unkeptDir)).toBe(false);
    expect(findBgCommand(other.bgId, 's2')).toBe(other);

    // 空输入：没有命令的流返回 0
    expect(disposeBgCommands('s-empty')).toBe(0);

    // 错误路径：删除失败不抛，往 stderr 写一行中文 warn（带目录），条数照常返回
    const bad = mkCmd({ mode: 'explicit', logDir: join(resolveBashBgDir(), 'bg-ba\0d') });
    const errWrites: string[] = [];
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      errWrites.push(String(chunk));
      return true;
    });
    try {
      expect(disposeBgCommands('s1')).toBe(1);
    } finally {
      stderrWrite.mockRestore();
    }
    expect(errWrites.join('')).toContain(bad.logDir!);
    expect(listBgCommands('s1')).toEqual([]);
  });
});
