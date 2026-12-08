// electron/tests/sandbox/inherited-fd-log.test.ts
//
// 前置冒烟（设计 docs/specs/2026-12-07-bash-background-tasks-design.md §8 的 S0 / S1）。
// bash 长命令转后台的显式后台输出通道把日志文件的描述符当 stdio 传给子进程，
// 依赖两个从未单独验证过的操作系统行为：
//   S1（追加 + 清零）：以追加模式继承的 fd，文件被清零后子进程的下一次写入
//       落在文件开头（文件不出现空洞）；
//   S0（沙箱不拦继承 fd）：seatbelt 包裹的命令经继承的描述符，写得到沙箱
//       可写面之外的路径（macOS 合入门槛）。
// 两条验证的都是操作系统行为、不是产品代码，所以落地即绿（没有先红后绿的阶段）。
// S0 的日志放 /private/var/tmp 而不是 os.tmpdir()：confined 写面是
// workspace / realpath(os.tmpdir()) / /private/tmp / 授权目录（写面语义在
// sandbox/policy.ts，allow 清单实际渲染在 sandbox/macos.ts），系统临时目录就
// 在可写面里，放那里验不出「写到可写面之外」这件事。
// Linux（bwrap）本机无环境不验（设计 §9 已知限制 2，不阻塞合入），win32
// 无 OS 沙箱同理跳过 S0。

import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setSandboxStateForTest } from '../../src/main/sandbox/probe';
import { __setSandboxSettingsForTest } from '../../src/main/sandbox/settings';
import { resolveShellSpawn } from '../../src/main/sandbox';

const itPosix = process.platform === 'win32' ? it.skip : it;
const itDarwin = process.platform === 'darwin' ? it : it.skip;

/** 毫秒级等待（S1 里给子进程时间写出第一行） */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 等到子进程的 close 事件，以退出码 resolve；spawn 失败（error 事件）时 reject */
function closeOf(child: ReturnType<typeof spawn>): Promise<number | null> {
  return new Promise((resolve, reject) => {
    child.on('close', (code) => resolve(code));
    child.on('error', reject);
  });
}

describe('前置冒烟：经继承的文件描述符写日志（设计 §8 S0/S1）', () => {
  itPosix('S1 追加模式 + 清零：子进程的下一次写入落在文件开头', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-bg-s1-'));
    const log = path.join(dir, 'out.log');
    // 追加模式打开，把 fd 当 stdio 传给子进程；父进程随即关闭自己的副本——
    // 子进程继承的是同一个打开文件描述（O_APPEND 标志随继承保留）
    const fd = fs.openSync(log, 'a');
    const child = spawn('/bin/sh', ['-c', 'echo a; sleep 1; echo b'], { stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    try {
      await sleep(400);
      expect(fs.readFileSync(log, 'utf8')).toBe('a\n');
      // 模拟主进程清零日志：追加模式下子进程的下一次写入落到文件开头，不出现空洞
      fs.truncateSync(log, 0);
      await closeOf(child);
      expect(fs.readFileSync(log)).toEqual(Buffer.from('b\n'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);

  itDarwin('S0 沙箱内经继承的描述符写日志：seatbelt 包裹的命令写得到可写面之外', async () => {
    // 夹具同 shell-tools.test.ts 的 darwin seatbelt 用例：strict + seatbelt 可用 → wrapped 计划
    __setSandboxSettingsForTest({ mode: 'strict', networkPolicy: 'deny', writePolicy: 'confined' });
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-bg-s0-ws-'));
    // /private/var/tmp 用户可写、但不在沙箱可写面里——日志才验得出「可写面之外的写入」
    const dir = fs.mkdtempSync('/private/var/tmp/momo-bg-s0-');
    const log = path.join(dir, 'out.log');
    let fd: number | null = null;
    let plan: ReturnType<typeof resolveShellSpawn> | null = null;
    const directPlans: Array<Extract<ReturnType<typeof resolveShellSpawn>, { kind: 'wrapped' }>> = [];
    try {
      plan = resolveShellSpawn(ws, 'echo from-sandbox', { networkEnabled: false, extraDirs: [], writeScope: 'confined' });
      expect(plan.kind).toBe('wrapped');
      if (plan.kind !== 'wrapped') throw new Error(`期望 wrapped 的 spawn 计划，实际 ${plan.kind}`);
      fd = fs.openSync(log, 'a');
      const child = spawn(plan.shell, plan.args, {
        cwd: ws,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        stdio: ['ignore', fd, fd],
        detached: true,
      });
      fs.closeSync(fd);
      fd = null;
      const code = await closeOf(child);
      expect(code).toBe(0);
      // 可写面不含日志路径——读得到说明沙箱不拦往继承 fd 的写入（S0 合入门槛）
      expect(fs.readFileSync(log, 'utf8')).toBe('from-sandbox\n');
      // 阴性对照：同一路径的直接写（重定向新文件）应被沙箱拒绝——退出码非 0、
      // 文件不存在。没有它，「日志读得到」也可能是沙箱根本没生效
      const directLog = path.join(dir, 'direct.log');
      const directPlan = resolveShellSpawn(ws, `echo direct > ${JSON.stringify(directLog)}`, { networkEnabled: false, extraDirs: [], writeScope: 'confined' });
      expect(directPlan.kind).toBe('wrapped');
      if (directPlan.kind !== 'wrapped') throw new Error(`期望 wrapped 的对照 spawn 计划，实际 ${directPlan.kind}`);
      const directChild = spawn(directPlan.shell, directPlan.args, {
        cwd: ws,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
      });
      const directCode = await closeOf(directChild);
      expect(directCode).not.toBe(0); // 沙箱拦下：sandbox-exec 非零退出
      expect(fs.existsSync(directLog)).toBe(false); // 文件没写成
      directPlans.push(directPlan);
    } finally {
      if (fd !== null) fs.closeSync(fd);
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
      if (plan?.kind === 'wrapped') {
        for (const file of plan.cleanupFiles) fs.rmSync(file, { force: true });
      }
      for (const p of directPlans) {
        for (const file of p.cleanupFiles) fs.rmSync(file, { force: true });
      }
      __setSandboxSettingsForTest(null);
      __setSandboxStateForTest(null);
    }
  }, 15_000);
});
