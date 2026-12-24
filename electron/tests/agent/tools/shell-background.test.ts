// electron/tests/agent/tools/shell-background.test.ts
//
// bash 显式后台（run_in_background: true）单测（Task 6）：文件描述符当 stdio、
// 启动握手窗口的三条分支（形态 A / 形态 C 带那句 / 窗口到点形态 C）、进程组
// 上报、abort、写拦截接入（denied 即时收敛）、seatbelt 临时 profile 清理。
// 夹具同 shell-tools.test.ts（permissive 沙箱状态 / path-resolve 替身 / 最小
// ToolContext），另加 node:child_process 包装间谍（记录 spawn 选项再透传）。
// 显式后台没有管道：「已结束」在读取时判——会留下进程的用例末尾用带 waitMs
// 的读取等它结束，不留活进程进 afterEach。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { WorkspaceFS } from '../../../src/main/files/workspace-fs';
import type { ToolContext } from '../../../src/main/agent/tools/types';
import { ShellTools, __setBashWriteWaitForTest, __setNetQueryForTest } from '../../../src/main/agent/tools/shell-tools';
import { WRITE_BLOCKED_HINT, PROTECTED_WRITE_HINT } from '../../../src/main/agent/tools/sandbox-write-hint';
import { OPEN_EXTERNAL_HINT } from '../../../src/main/agent/tools/sandbox-open-hint';
import { __setSandboxStateForTest } from '../../../src/main/sandbox/probe';
import { __setSandboxSettingsForTest } from '../../../src/main/sandbox/settings';
import {
  bgLogDir,
  findBgCommand,
  groupAlive,
  listBgCommands,
  takeBgCommands,
} from '../../../src/main/agent/tools/background-tasks';
import { resolveBashBgDir } from '../../../src/main/paths';

// spawn 包装间谍：记录每次 spawn 的选项再透传（stdio 形态断言用）；两个开关
// 仿真错误路径（进程边界替身，momo-test-rules）：throwSpawn 让 spawn 同步抛错、
// failSpawnError 返回一个只会发出 error 事件的假子进程
const { spawnOpts, spawnControl } = vi.hoisted(() => ({
  spawnOpts: [] as SpawnOptions[],
  spawnControl: { throwSpawn: null as string | null, failSpawnError: null as string | null },
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      spawnOpts.push((args[2] ?? {}) as SpawnOptions);
      if (spawnControl.throwSpawn !== null) {
        const message = spawnControl.throwSpawn;
        spawnControl.throwSpawn = null;
        throw new Error(message);
      }
      if (spawnControl.failSpawnError !== null) {
        const message = spawnControl.failSpawnError;
        spawnControl.failSpawnError = null;
        const fake = new EventEmitter() as unknown as ChildProcess;
        // 微任务里才发 error：spawn 返回后调用方同步挂上 error 监听，不会无人接
        queueMicrotask(() => fake.emit('error', new Error(message)));
        return fake;
      }
      return actual.spawn(...args);
    }) as typeof actual.spawn,
  };
});

// node:crypto 随机字节替身（进程边界）：scriptedRandomHexes 里排队的十六进制串
// 依次顶替 randomBytes 的返回（EEXIST 换号用例用它把第一个编号钉住），空了就走
// 真实随机——其余用例零影响
const { scriptedRandomHexes } = vi.hoisted(() => ({ scriptedRandomHexes: [] as string[] }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    randomBytes: ((size: number) => {
      const next = scriptedRandomHexes.shift();
      if (next !== undefined) return Buffer.from(next, 'hex');
      return actual.randomBytes(size);
    }) as typeof actual.randomBytes,
  };
});

// 登录 shell PATH 探测替身（进程边界 mock，momo-test-rules）：探测结果钉为
// 确定目录；mergePathEntries 保留真实实现——同 shell-tools.test.ts。
vi.mock('../../../src/main/sandbox/path-resolve', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/sandbox/path-resolve')>();
  return { ...actual, resolveLoginShellPath: vi.fn(async () => '/opt/momo-login-test/bin') };
});

/** 测试用 settings 构造器：2026-11-05 起 SandboxSettings 含 mode/networkPolicy/writePolicy（默认 confined） */
function settings(mode: 'strict' | 'permissive', networkPolicy: 'deny' | 'allow') {
  return { mode, networkPolicy, writePolicy: 'confined' as const };
}

let tmpRoot: string;
let tmpDir: string;
let wsFs: WorkspaceFS;
let ctx: ToolContext;
let abortCtl: AbortController;

beforeEach(() => {
  // 每用例唯一 tmpDir，避免模块级缓存串数据（同 shell-tools.test.ts）。
  tmpRoot = path.join(os.tmpdir(), `ap-shell-bg-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  tmpDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(tmpDir, { recursive: true });
  wsFs = new WorkspaceFS(tmpDir);
  // v2.4：bash 走 resolveShellSpawn（默认 strict + 未探测 → blocked 抛错）。
  // 注入 permissive + linux 沙箱不可用状态 → plain 直跑 + unsandboxed 标记。
  __setSandboxSettingsForTest(settings('permissive', 'deny'));
  __setSandboxStateForTest({
    platform: 'linux', sandboxTool: null, toolVersion: null,
    available: false, unavailableReason: 'bwrap 未安装', windowsShell: null,
    executionPolicy: null, probedAt: 0,
  });
  abortCtl = new AbortController();
  ctx = {
    wsFs,
    workspaceId: 'test-ws',
    workspaceDir: tmpDir,
    skillRegistry: {} as ToolContext['skillRegistry'],
    streamSessionId: 'test-stream',
    roomId: 'test-room',
    sendStreamChunk: () => {},
    permissionConfig: { allowedTools: ['bash'], deniedTools: [] },
    creatorUserId: '',
    abortSignal: abortCtl.signal,
  };
  spawnOpts.length = 0;
});

afterEach(() => {
  // 沙箱钩子复位（模块级单例，防泄漏到其他测试文件外的用例）
  __setSandboxSettingsForTest(null);
  __setSandboxStateForTest(null);
  // 后台命令表清表：显式后台用例会往本流的表里登记，防串用例
  takeBgCommands(ctx.streamSessionId);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** 从形态 C 文本里提取后台命令编号（形如 bg-3f9a2c） */
function bgIdOf(result: string): string {
  const m = /编号 (bg-[0-9a-f]{6})/.exec(result);
  if (!m) throw new Error(`结果里没有后台命令编号：${result.slice(0, 200)}`);
  return m[1] ?? '';
}

/** 从「已获得授权并重新启动」的形态 B / C 文本里取新编号：括号一段以「原编号 bg-X」
 * 开头，普通 bgIdOf 会先取到它——这里取最后一次「编号 bg-」匹配（重启文本里新编号
 * 的括号提及在原编号之后，bgId:"…" 与日志路径前面都没有「编号」二字） */
function restartedBgIdOf(result: string): string {
  const all = [...result.matchAll(/编号 (bg-[0-9a-f]{6})/g)];
  const last = all.at(-1);
  if (!last) throw new Error(`结果里没有重启出的新编号：${result.slice(0, 200)}`);
  return last[1] ?? '';
}

// seatbelt 真跑仅 darwin（linux 容器无 bwrap 时 wrapped 分支不可达）——
// itDarwin 门控同 shell-tools.test.ts。
const itDarwin = process.platform === 'darwin' ? it : it.skip;
// chmod 语义（win32 无完整权限位、root 越权）不可造的用例用 itEacc 跳过——汇总行
// 如实显示 skipped，而不是在体内早退成「pass」（2026-12-08 整分支复审改准）
const itEacc =
  process.platform !== 'win32' && !(typeof process.getuid === 'function' && process.getuid() === 0)
    ? it
    : it.skip;
/** POSIX 权限位断言只在有完整权限位的平台上成立（Windows 的 stat.mode 恒按 0666 / 0444 报） */
const itPosix = process.platform === 'win32' ? it.skip : it;
/** 与真实 rustup 失败同形的 stderr 签名（同 shell-tools.test.ts 的值） */
const WRITE_BLOCKED_CMD = "echo 'error: could not write to ~/.rustup: Operation not permitted' >&2; exit 1";

/** Task 7 用：带写拦截签名的 auto 命令（先睡过转后台那一刻再输出——签名落进尾缓冲，读取时的结束检测才看得到；sleep 3 对 timeoutMs 1000 有 2 秒余量，定时器晚触发也不会走成前台路径） */
const SIGNED_AUTO_CMD = "sleep 3; echo 'x: Operation not permitted'; exit 1";
/** Task 7 用：同上，显式后台形态（签名写 stderr，落进日志文件） */
const SIGNED_EXPLICIT_CMD = "sleep 3; echo 'x: Operation not permitted' >&2; exit 1";

/** 2026-12-19 设计 §5.3：自启动位置的同形错误（正负控制共用）——只回显一行与真实被拦
 * 同形的错误，不写任何真文件（/bin/bash 是错误行自带的系统根噪声，归一后落在系统根拒绝
 * 清单里） */
const PROTECTED_ONLY_AUTOSTART =
  `echo '/bin/bash: ${path.join(os.homedir(), '.zshrc')}: Operation not permitted' >&2; exit 1`;
/** 同上的 auto 形态：先睡过转后台那一刻再输出（理由同 SIGNED_AUTO_CMD） */
const PROTECTED_ONLY_AUTO_CMD = `sleep 3; ${PROTECTED_ONLY_AUTOSTART}`;

/** 把 process.send 换成收集器并返回数组；遇到 net-trust-op 抛错让桥快速 reject
 * （真实子进程有主进程应答；测试环境无桥——吞掉请求会让桥等到 60 秒超时，
 * 同 shell-tools.test.ts「进程组上报」那条），其余消息收集。restoreSend() 复原。
 * 替身校验 this 绑定（momo-test-rules）：真实 Node 内部读 this.connected，
 * 裸调用即崩——替身必须以 process 为 this 被调。 */
let restoreSend: (() => void) | null = null;
function captureSend(): unknown[] {
  const sent: unknown[] = [];
  const origSend = process.send;
  (process as { send?: (msg: unknown) => boolean }).send = function (this: unknown, msg: unknown): boolean {
    if (this !== process) throw new Error('process.send 替身被裸调用（this 不是 process）');
    if ((msg as { type?: string }).type === 'net-trust-op') {
      throw new Error('测试环境无 net-trust 桥');
    }
    sent.push(msg);
    return true;
  };
  restoreSend = (): void => {
    (process as { send?: (msg: unknown) => boolean }).send = origSend;
    restoreSend = null;
  };
  return sent;
}

describe('bash 显式后台（run_in_background: true）', () => {
  /** 简写：execute('bash', args) */
  function exec(args: Record<string, unknown>): Promise<string> {
    return new ShellTools().execute('bash', args, ctx);
  }
  /** 简写：读一条后台命令的形态 D 文本 */
  function read(bgId: string, waitMs?: number): Promise<string> {
    return new ShellTools().execute('bash', waitMs === undefined ? { bgId } : { bgId, waitMs }, ctx);
  }

  it('已结束的运行时长取结束时刻（读取时的结束探测落定）：再过 10 分钟读取仍是结束时的秒数', async () => {
    // 启动脚本立即退出、留一个 2 秒的子进程 → shell-exited；2 秒后组死，读取时
    // settleExplicitEnded 落 ended 并记 endedAt。之后把时钟推到 +600s 再读——
    // 状态行的秒数必须仍是结束时的（用 now - startedAt 会给出 600s）
    const r = await exec({ command: 'sleep 2 &', run_in_background: true });
    const bgId = bgIdOf(r);
    const cmd = findBgCommand(bgId, ctx.streamSessionId)!;
    await vi.waitFor(() => expect(cmd.status).toBe('shell-exited'), { timeout: 8000 });
    const ended = await read(bgId, 10000);
    expect(ended).toContain('已结束（exit_code: 0');
    const secs = /运行 (\d+)s/.exec(ended)?.[1];
    expect(secs).toBeDefined();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(cmd.startedAt + 600_000);
    try {
      const later = await read(bgId);
      expect(later).toContain(`运行 ${secs}s`);
      expect(later).not.toContain('运行 600s');
    } finally {
      spy.mockRestore();
    }
  }, 20_000);

  it('显式后台：约 1 秒内返回编号与日志路径，日志文件已创建', async () => {
    const startedAt = Date.now();
    const r = await exec({ command: 'echo x; sleep 3', run_in_background: true });
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(2000);
    expect(r).toContain('已在后台启动');
    expect(r).toContain('exit_code: null');
    // 窗口内已交付的输出在形态 C 的 stdout 段
    expect(r).toContain('stdout:\nx');
    const bgId = bgIdOf(r);
    const outPath = path.join(bgLogDir(bgId), 'out.log');
    const errPath = path.join(bgLogDir(bgId), 'err.log');
    expect(r).toContain(outPath);
    expect(r).toContain(errPath);
    expect(fs.readFileSync(outPath, 'utf8')).toContain('x');
    const done = await read(bgId, 6000); // 等它结束，不留活进程
    expect(done).not.toContain('stdout:\nx'); // 游标已推进：窗口内交付过的 x 不再重复交付
  }, 15_000);

  it('显式后台的 spawn 不建管道：stdio 是文件描述符', async () => {
    const r = await exec({ command: 'sleep 2', run_in_background: true });
    const opts = spawnOpts.at(-1);
    expect(opts).toBeDefined();
    expect(opts!.stdio?.[0]).toBe('ignore');
    expect(typeof opts!.stdio?.[1]).toBe('number');
    expect(typeof opts!.stdio?.[2]).toBe('number');
    await read(bgIdOf(r), 6000); // 等它结束，不留活进程
  }, 10_000);

  itPosix('日志目录是 0700、out.log / err.log 是 0600（同组与其他用户不可读）', async () => {
    // umask 很严时旧代码也会碰巧满足——固定成 022 才能分辨有没有传 mode
    const prevUmask = process.umask(0o022);
    try {
      const r = await exec({ command: 'sleep 2', run_in_background: true });
      const dir = bgLogDir(bgIdOf(r));
      expect(fs.statSync(dir).mode & 0o077).toBe(0);
      expect(fs.statSync(path.join(dir, 'out.log')).mode & 0o077).toBe(0);
      expect(fs.statSync(path.join(dir, 'err.log')).mode & 0o077).toBe(0);
      await read(bgIdOf(r), 6000); // 等它结束，不留活进程
    } finally {
      process.umask(prevUmask);
    }
  }, 15_000);

  it('握手窗口内启动进程退出且进程组为空 → 形态 A（带 stdout / stderr），不登记后台命令', async () => {
    const dirsBefore = fs.readdirSync(resolveBashBgDir()).length;
    const r = await exec({ command: 'echo out-3; echo err-3 >&2; exit 3', run_in_background: true });
    expect(r).toContain('exit_code: 3');
    expect(r).toContain('sandbox: unsandboxed:');
    // 形态 A 读日志头部交付输出
    expect(r).toContain('stdout:\nout-3');
    expect(r).toContain('stderr:\nerr-3');
    expect(r).not.toContain('已在后台启动');
    expect(listBgCommands(ctx.streamSessionId)).toEqual([]);
    // 启动就退出不落后台日志：目录建了又删（条数回到原样——区分显式后台路径与前台路径）
    expect(fs.readdirSync(resolveBashBgDir()).length).toBe(dirsBefore);
  });

  it('形态 A：无输出且退出码 0 → （无输出），日志目录已删', async () => {
    const dirsBefore = fs.readdirSync(resolveBashBgDir()).length;
    const r = await exec({ command: 'exit 0', run_in_background: true });
    expect(r).toContain('exit_code: 0');
    expect(r).toContain('(无输出)');
    expect(listBgCommands(ctx.streamSessionId)).toEqual([]);
    expect(fs.readdirSync(resolveBashBgDir()).length).toBe(dirsBefore);
  });

  it('握手窗口内启动进程退出、进程组里还有成员 → 形态 C 并带那一句', async () => {
    const r = await exec({ command: 'sleep 3 & echo started', run_in_background: true });
    expect(r).toContain('已在后台启动');
    // 窗口内已交付的输出在形态 C 的 stdout 段
    expect(r).toContain('started');
    // 形态 C 括号里那句（设计稿 §6.1 行 158）：无「它的」
    expect(r).toContain('启动命令已退出（exit_code: 0），其子进程仍在运行');
    // 读取的状态行（形态 D，设计稿 §6.1 行 164）：「启动它的命令已退出…」——
    // 与括号里那句是两句不同的话；窗口内已交付的 started 不再重复交付
    const first = await read(bgIdOf(r));
    expect(first).toContain('启动它的命令已退出（exit_code: 0），其子进程仍在运行');
    expect(first).not.toContain('started');
    // 命令在第 3 秒结束：带等待的读取要即刻认出结束，不能等满 waitMs
    const doneStartedAt = Date.now();
    const done = await read(bgIdOf(r), 6000);
    expect(Date.now() - doneStartedAt).toBeLessThan(4500);
    expect(done).toContain('已结束（exit_code: 0');
    expect(done).not.toContain('started');
  }, 15_000);

  it('窗口到点启动进程还在 → 形态 C；之后结束读到退出码', async () => {
    const r = await exec({ command: 'echo out-x; echo err-y >&2; sleep 1.6; exit 7', run_in_background: true });
    expect(r).toContain('已在后台启动');
    // 窗口内已交付的输出：stdout 与 stderr 都有
    expect(r).toContain('stdout:\nout-x');
    expect(r).toContain('stderr:\nerr-y');
    const first = await read(bgIdOf(r));
    expect(first).toContain('运行中（');
    expect(first).not.toContain('out-x'); // 游标已推进，不重复交付
    // 命令在第 1.6 秒结束：带等待的读取要即刻认出结束，不能等满 waitMs
    const doneStartedAt = Date.now();
    const done = await read(bgIdOf(r), 6000);
    expect(Date.now() - doneStartedAt).toBeLessThan(3000);
    expect(done).toContain('已结束（exit_code: 7');
    expect(done).not.toContain('err-y');
  }, 15_000);

  itEacc('日志文件读不到（EACCES）→ 带等待的读取立即返回说明文本，不等满 waitMs', async () => {
    const r = await exec({ command: 'sleep 30', run_in_background: true });
    const bgId = bgIdOf(r);
    const cmd = findBgCommand(bgId, ctx.streamSessionId)!;
    // 两个日志文件 chmod 000：读取不再把 fs 错误当「没有新输出」等满 waitMs
    const outPath = path.join(bgLogDir(bgId), 'out.log');
    const errPath = path.join(bgLogDir(bgId), 'err.log');
    fs.chmodSync(outPath, 0o000);
    fs.chmodSync(errPath, 0o000);
    try {
      const startedAt = Date.now();
      const text = await read(bgId, 5000);
      expect(Date.now() - startedAt).toBeLessThan(3000); // 不等满 5s（一个轮询间隔内就认出错）
      expect(text).toContain('（日志文件读取失败：EACCES，这条命令的后续输出读不到了）');
    } finally {
      fs.chmodSync(outPath, 0o644);
      fs.chmodSync(errPath, 0o644);
      // 收尾进程组：本用例不等它自然结束（sleep 30），用户停止杀整组
      abortCtl.abort();
      await vi.waitFor(() => expect(groupAlive(cmd.pgid!)).toBe(false), { timeout: 3000 });
    }
  }, 15_000);

  it('显式后台同样上报进程组', async () => {
    const sent: unknown[] = [];
    const origSend = process.send;
    (process as { send?: (msg: unknown) => boolean }).send = function (this: unknown, msg: unknown): boolean {
      // net-trust 桥请求抛错让桥快速 reject（真实子进程有主进程应答；测试环境
      // 无桥——吞掉请求会让桥等到超时，见 net-trust-bridge.ts sendNetTrustOp）。
      // this 校验：替身必须以 process 为 this 被调（momo-test-rules）
      if (this !== process) throw new Error('process.send 替身被裸调用（this 不是 process）');
      if ((msg as { type?: string }).type === 'net-trust-op') {
        throw new Error('测试环境无 net-trust 桥');
      }
      sent.push(msg);
      return true;
    };
    try {
      const r = await exec({ command: 'sleep 2', run_in_background: true });
      expect(sent.some((m) => (m as { type?: string }).type === 'proc-group:register')).toBe(true);
      await read(bgIdOf(r), 6000); // 等它结束，不留活进程
    } finally {
      (process as { send?: (msg: unknown) => boolean }).send = origSend;
    }
  }, 10_000);

  it('等待中的读取在用户停止时抛 AbortError，进程组被杀', async () => {
    const r = await exec({ command: 'sleep 30', run_in_background: true });
    const bgId = bgIdOf(r);
    const reading = read(bgId, 10000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    abortCtl.abort();
    // 聊天循环据 err.name === 'AbortError' 跳出——name 与 message 一起断言
    const abortErr = await reading.then(() => null).catch((e: Error) => e);
    expect(abortErr).toBeInstanceOf(Error);
    expect(abortErr?.name).toBe('AbortError');
    expect(abortErr?.message).toMatch(/被中断/);
    // SIGKILL 送达后进程组还要几十毫秒才消失
    await vi.waitFor(() => expect(groupAlive(findBgCommand(bgId, ctx.streamSessionId)!.pgid!)).toBe(false), { timeout: 3000 });
  }, 10_000);

  it('启动脚本拉起服务后自己返回，之后点停止 → 进程组被杀', async () => {
    // R14 场景（design §6.3 / §9）：stdio 是文件描述符，启动 shell 退出的同一刻
    // close 就到——此时进程组里还有成员（sleep 30）时摘掉 abort 监听，用户停止
    // 就没人立即杀整组了
    const r = await exec({ command: 'sleep 30 & echo started', run_in_background: true });
    const cmd = findBgCommand(bgIdOf(r), ctx.streamSessionId)!;
    const pgid = cmd.pgid!;
    expect(cmd.status).toBe('shell-exited'); // 启动命令已退出、服务还在跑
    abortCtl.abort();
    await vi.waitFor(() => expect(groupAlive(pgid)).toBe(false), { timeout: 3000 });
  }, 10_000);

  it('握手窗口内点停止 → 抛 AbortError，进程组被杀、日志目录被删、不登记', async () => {
    // pgid 从 proc-group:register 上报拿（此路径不登记后台命令，表里查不到）
    const sent: unknown[] = [];
    const origSend = process.send;
    (process as { send?: (msg: unknown) => boolean }).send = function (this: unknown, msg: unknown): boolean {
      // this 校验：替身必须以 process 为 this 被调（momo-test-rules）
      if (this !== process) throw new Error('process.send 替身被裸调用（this 不是 process）');
      if ((msg as { type?: string }).type === 'net-trust-op') {
        throw new Error('测试环境无 net-trust 桥');
      }
      sent.push(msg);
      return true;
    };
    const dirsBefore = fs.readdirSync(resolveBashBgDir()).length;
    const pending = exec({ command: 'sleep 30', run_in_background: true });
    try {
      await new Promise((resolve) => setTimeout(resolve, 200)); // 停在握手窗口内
      abortCtl.abort();
      const err = await pending.then(() => null).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      const abortErr = err as Error;
      expect(abortErr.name).toBe('AbortError');
      expect(abortErr.message).toMatch(/被中断/);
      // 进程组被杀
      const reg = sent.find((m) => (m as { type?: string }).type === 'proc-group:register') as
        { pgid?: number } | undefined;
      expect(reg?.pgid).toBeDefined();
      await vi.waitFor(() => expect(groupAlive(reg!.pgid!)).toBe(false), { timeout: 3000 });
      // 不登记、日志目录删掉
      expect(listBgCommands(ctx.streamSessionId)).toEqual([]);
      expect(fs.readdirSync(resolveBashBgDir()).length).toBe(dirsBefore);
    } finally {
      (process as { send?: (msg: unknown) => boolean }).send = origSend;
    }
  }, 10_000);
  it('spawn 失败（error 事件）→ shell 启动失败 文本、不登记、日志目录已删', async () => {
    const dirsBefore = fs.readdirSync(resolveBashBgDir()).length;
    spawnControl.failSpawnError = '仿真 spawn 失败';
    try {
      const r = await exec({ command: 'echo boom', run_in_background: true });
      expect(r.startsWith('shell 启动失败')).toBe(true);
      expect(r).toContain('仿真 spawn 失败');
      expect(listBgCommands(ctx.streamSessionId)).toEqual([]);
      expect(fs.readdirSync(resolveBashBgDir()).length).toBe(dirsBefore);
    } finally {
      spawnControl.failSpawnError = null;
    }
  });

  it('spawn 同步抛错 → 原样上抛、不登记、日志目录已删', async () => {
    const dirsBefore = fs.readdirSync(resolveBashBgDir()).length;
    spawnControl.throwSpawn = '仿真 spawn 抛错';
    try {
      await expect(exec({ command: 'echo boom', run_in_background: true })).rejects.toThrow('仿真 spawn 抛错');
      expect(listBgCommands(ctx.streamSessionId)).toEqual([]);
      expect(fs.readdirSync(resolveBashBgDir()).length).toBe(dirsBefore);
    } finally {
      spawnControl.throwSpawn = null;
    }
  });

  it('第二个日志文件 openSync 抛错 → 已开的第一个 fd 关掉、空目录删掉（照抛错路径走）', async () => {
    // 包装 fs.openSync：第一次（out.log）真开，第二次（err.log）抛 EACCES——
    // 运行时子进程常驻，第一个 fd 与空目录留下会累积泄漏
    let calls = 0;
    const realOpenSync = fs.openSync.bind(fs);
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(((pathArg: fs.PathLike, flags: string) => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error('仿真 open 失败'), { code: 'EACCES' });
      return realOpenSync(pathArg, flags);
    }) as typeof fs.openSync);
    try {
      const dirsBefore = fs.readdirSync(resolveBashBgDir()).length;
      await expect(exec({ command: 'echo x', run_in_background: true })).rejects.toThrow('仿真 open 失败');
      // 空目录已删（条数回到原样）；fd 已关（无法直接观察，靠产品代码关掉——泄漏不抛错）
      expect(fs.readdirSync(resolveBashBgDir()).length).toBe(dirsBefore);
    } finally {
      openSpy.mockRestore();
    }
  });

  itDarwin('spawn 同步抛错时也清理 seatbelt 临时 profile（close 事件不会到）', async () => {
    // strict + seatbelt 可用 → wrapped plan 在 spawn 前写出 momo-sb-*.sb；spawn 同步
    // 抛错的结算路径没有 close 事件，清理要就地做
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync');
    spawnControl.throwSpawn = '仿真 spawn 抛错';
    try {
      await expect(exec({ command: 'echo boom', run_in_background: true })).rejects.toThrow('仿真 spawn 抛错');
      const sbCall = unlinkSpy.mock.calls.find((args) => /momo-sb-.*\.sb$/.test(String(args[0])));
      expect(sbCall, 'spawn 同步抛错路径也应清理 seatbelt 临时 profile（momo-sb-*.sb）').toBeDefined();
    } finally {
      spawnControl.throwSpawn = null;
      unlinkSpy.mockRestore();
    }
  }, 10_000);

  itEacc('日志目录删不掉（EPERM）→ warn 一行、AbortError 照常交付、目录留下', async () => {
    // 窗口内点停止的 removeLogDir 路径：目录在 spawn 之前创建（此时尚未登记），
    // 从目录差集观察它建好，chmod 成 0o500 让删除必失败
    const dirsBefore = new Set(fs.readdirSync(resolveBashBgDir()));
    const pending = exec({ command: 'sleep 30', run_in_background: true });
    await vi.waitFor(() => {
      const newDirs = fs.readdirSync(resolveBashBgDir()).filter((d) => !dirsBefore.has(d));
      expect(newDirs).toHaveLength(1); // 日志目录已建（编号目录在 spawn 前独占创建）
    }, { timeout: 3000 });
    const newDirName = fs.readdirSync(resolveBashBgDir()).find((d) => !dirsBefore.has(d))!;
    const newDir = path.join(resolveBashBgDir(), newDirName);
    fs.chmodSync(newDir, 0o500);
    const errWrites: string[] = [];
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      errWrites.push(String(chunk));
      return true;
    });
    try {
      abortCtl.abort();
      const err = await pending.then(() => null).catch((e: Error) => e);
      expect(err?.name).toBe('AbortError'); // 删除失败不吞中断——AbortError 照常交付
      expect(errWrites.join('')).toContain('清理日志目录失败');
      expect(errWrites.join('')).toContain(newDir);
      expect(fs.existsSync(newDir)).toBe(true); // 目录留下（下一轮启动清扫兜底）
    } finally {
      stderrWrite.mockRestore();
      fs.chmodSync(newDir, 0o755); // 权限改回去，清理才能删掉
      fs.rmSync(newDir, { recursive: true, force: true });
    }
  }, 10_000);

  it('日志目录撞上已存在的同名旧目录 → 换号重来，旧目录不动', async () => {
    // 把头两个编号钉成 bg-aaaaaa / bg-bbbbbb（node:crypto 随机字节替身，进程边界）：
    // 第一个撞上预置旧目录、EEXIST 换号取第二个——断言拿到 bg-bbbbbb（换号分支非空转的护栏）
    scriptedRandomHexes.push('aaaaaa');
    scriptedRandomHexes.push('bbbbbb');
    const legacyDir = bgLogDir('bg-aaaaaa');
    fs.mkdirSync(legacyDir, { recursive: true });
    try {
      const r = await exec({ command: 'sleep 3', run_in_background: true });
      const bgId = bgIdOf(r);
      expect(bgId).toBe('bg-bbbbbb'); // 真的走了换号分支（第二个编号被用上）
      expect(r).not.toContain('bg-aaaaaa'); // 交付的是换号后的目录
      expect(fs.existsSync(legacyDir)).toBe(true); // 旧目录没被动过
      expect(fs.existsSync(bgLogDir(bgId))).toBe(true); // 新目录为本次命令所建
      await read(bgId, 6000); // 等它结束，不留活进程
    } finally {
      scriptedRandomHexes.length = 0;
      // 预置旧目录与新目录都自己收尾（单测没有回合收尾，表清掉不删目录）
      fs.rmSync(legacyDir, { recursive: true, force: true });
      fs.rmSync(bgLogDir('bg-bbbbbb'), { recursive: true, force: true });
    }
  }, 15_000);

  itDarwin('握手窗口内启动就退出且命中写拦截签名 → 走拦截流程', async () => {
    // strict + seatbelt 可用（同 shell-tools.test.ts 的 darwin 夹具）→ wrapped
    // seatbelt plan；命令在窗口内就退出且 stderr 命中写拦截签名 → 形态 A 携带
    // blocked，交给 execute 的写拦截等待循环 → 注入 denied 替身即时收敛。
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    __setBashWriteWaitForTest({ wait: async () => ({ kind: 'denied' as const }) });
    try {
      const dirsBefore = fs.readdirSync(resolveBashBgDir()).length;
      const r = await exec({ command: WRITE_BLOCKED_CMD, run_in_background: true });
      expect(r).toContain('用户已拒绝授权');
      // 走的是显式后台路径：stdio 是文件描述符；形态 A 判定组空 → 不落后台日志
      expect(typeof spawnOpts.at(-1)!.stdio?.[1]).toBe('number');
      expect(fs.readdirSync(resolveBashBgDir()).length).toBe(dirsBefore);
    } finally {
      __setBashWriteWaitForTest(null);
    }
  }, 10_000);

  // 控制者补充的回归锁：显式后台的进程多半在调用返回之后才结束，seatbelt 临时
  // profile（momo-sb-*.sb）的清理挂在它自己的 close 监听里——登记为后台命令、
  // 之后才结束的也要清理。照 shell-tools.test.ts「转后台的命令结束时删除它那份
  // momo-sb-*.sb」的写法，命令改成显式后台。
  itDarwin('显式后台的命令结束时删除它那份 momo-sb-*.sb（call-through 间谍锁定 unlinkSync 入参）', async () => {
    // strict + seatbelt 可用 → wrapped seatbelt plan，spawn 前写出 momo-sb-*.sb
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync');
    try {
      const r = await exec({ command: 'sleep 1.5; echo x', run_in_background: true });
      // 显式后台的「已结束」在读取时判：带等待的读取让它跑完。这次读取可能落在
      // close 之前返回（等待循环在「有新输出」上就退，输出与 close 只差约 1ms）
      await read(bgIdOf(r), 6000);
      // 清理挂在 close 里：钉到「间谍收到过 momo-sb 路径」再断言——不等读取返回的时机
      await vi.waitFor(() => {
        const sbCall = unlinkSpy.mock.calls.find((args) => /momo-sb-.*\.sb$/.test(String(args[0])));
        expect(sbCall, 'close 时应清理 seatbelt 临时 profile（momo-sb-*.sb）').toBeDefined();
      }, { timeout: 8000 });
    } finally {
      unlinkSpy.mockRestore();
    }
  }, 15_000);
});

// ═══ 后台命令的写拦截（设计 R6：只在结束时检测）═══
// 三处检测时机的前两处（前台结束、显式后台握手形态 A）已由上面的用例与
// shell-tools.test.ts 锁住；这里锁第三处——后台命令已结束后的第一次读取命中
// 签名 → 上报 → 等待 → 放行按启动形态重启（拒绝 / 超时不重启），以及运行中
// 读取的只提示路径（不置检查标记、不上报、不杀进程）。整组 itDarwin：检测只认
// seatbelt/ / bwrap/ 开头的沙箱标记，需要 strict + seatbelt 的真沙箱夹具。
describe('后台命令的写拦截（设计 R6：只在结束时检测）', () => {
  /** 简写：execute('bash', args) */
  function exec(args: Record<string, unknown>): Promise<string> {
    return new ShellTools().execute('bash', args, ctx);
  }
  /** 简写：读一条后台命令的形态 D 文本 */
  function read(bgId: string, waitMs?: number): Promise<string> {
    return new ShellTools().execute('bash', waitMs === undefined ? { bgId } : { bgId, waitMs }, ctx);
  }

  let sent: unknown[] = [];
  let waits: Array<{ dirs: string[] }> = [];

  beforeEach(() => {
    // strict + seatbelt 可用（夹具同既有 itDarwin 用例）→ wrapped seatbelt plan：
    // permissive 降级的 unsandboxed tag 不参与检测，负断言必须踩在真沙箱 tag 上
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    // 上报哨兵：写拦截循环只在 MOMO_RUNTIME_CHILD=1 时经 process.send 上报——
    // 断言「上报 / 没上报」的用例都要置位，否则负断言是空转
    process.env.MOMO_RUNTIME_CHILD = '1';
    sent = captureSend();
    waits = [];
  });

  afterEach(() => {
    restoreSend?.();
    delete process.env.MOMO_RUNTIME_CHILD;
    __setBashWriteWaitForTest(null);
  });

  /** sent 里 write-blocked-report 的条数 */
  function reportCount(): number {
    return sent.filter((m) => (m as { type?: string }).type === 'write-blocked-report').length;
  }

  itDarwin('运行中读到签名 → 只追加提示、不上报；命令结束后才门控', async () => {
    // 等待替身用例开头就装上（第二段门控的 denied 收敛）；形态 B 路径 blocked=false
    // 碰不到它，finally 复位（MOMO_RUNTIME_CHILD 由整组 beforeEach/afterEach 置删）
    __setBashWriteWaitForTest({ wait: async () => ({ kind: 'denied' as const }) });
    try {
      const first = await exec({ command: "echo 'Permission denied'; sleep 2", timeoutMs: 1000 });
      expect(first).toContain('Permission denied'); // 签名在形态 B 里已经交付过
      const bgId = bgIdOf(first);
      // 第一段（运行中）：只追加提示、不上报——转后台之前的输出经 seedWindow 进检测窗口
      const r = await read(bgId);
      expect(r).toContain('输出里有写拒绝的字样');
      expect(r).not.toContain(WRITE_BLOCKED_HINT);
      expect(sent.some((m) => (m as { type?: string }).type === 'write-blocked-report')).toBe(false);
      // 第二段（结束后）：签名在累计输出里 → 门控 → denied，不重启；进程自然跑到结束没被杀
      expect(await read(bgId, 6000)).toContain('用户已拒绝授权');
      const reports = sent.filter((m) => (m as { type?: string }).type === 'write-blocked-report') as
        Array<{ dirs?: string[] }>;
      expect(reports).toHaveLength(1);
      // 这条命令的签名是裸的「Permission denied」，错误行里没有路径可提取
      //（UTILITY_ERROR_PATH 认 `<路径>: <errno>`、PATH_TOKEN 认绝对路径，命令兜底
      // 里同样两者皆无）——dirs 如实为空数组（授权卡走「未能定位」的既有行为）。
      // 控制者裁定稿里「dirs 非空」对本命令不可能成立，已按实际行为锁定（更正报告有记）。
      expect(reports[0]?.dirs).toEqual([]);
      const cmd = findBgCommand(bgId, ctx.streamSessionId)!;
      expect(cmd.status).toBe('ended');
      expect(cmd.exitCode).toBe(0);
    } finally {
      __setBashWriteWaitForTest(null);
    }
  }, 15_000);

  itDarwin('auto：已结束后的第一次读取命中 → 上报 → 放行 → 按前台调用重启', async () => {
    // wait 替身记录入参、返回 covered
    __setBashWriteWaitForTest({
      wait: async (o) => {
        waits.push(o);
        return { kind: 'covered' as const };
      },
    });
    const first = await exec({ command: SIGNED_AUTO_CMD, timeoutMs: 1000 });
    const bgId = bgIdOf(first);
    // 等命令自然结束再读：读取的等待循环会在「有新输出」与「已结束」之间竞速，
    // 输出与 close 事件只差几毫秒——钉住 ended 消除这层抖动（结束检测在读取侧做）
    await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
    const r = await read(bgId, 6000);
    expect(r).toContain(`已获得授权并重新启动（原编号 ${bgId}）`);
    expect(r).toContain('已转入后台');
    expect(waits).toHaveLength(1);
    const report = sent.find((m) => (m as { type?: string }).type === 'write-blocked-report') as
      { dirs?: string[] } | undefined;
    expect(report?.dirs?.length).toBeGreaterThan(0); // report = sent 里第一条 write-blocked-report
    expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended');
    // 重启出的命令：新编号、command / mode 按启动它的那次调用原样（auto）。经表观察
    // 它跑到结束——不用带等待的读取去等：它输出里同样有签名，读取会再触发一轮门控
    const newId = restartedBgIdOf(r);
    expect(newId).not.toBe(bgId);
    const restarted = findBgCommand(newId, ctx.streamSessionId)!;
    expect(restarted.command).toBe(SIGNED_AUTO_CMD);
    expect(restarted.mode).toBe('auto');
    expect(restarted.timeoutMs).toBe(1000); // 按启动它的那次调用原样（前台等待上限原样带上）
    await vi.waitFor(() => expect(findBgCommand(newId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
    expect(findBgCommand(newId, ctx.streamSessionId)!.exitCode).toBe(1);
  }, 20_000);

  itDarwin('explicit：已结束后的第一次读取命中 → 放行 → 显式后台重启', async () => {
    // 放行 = covered：与 auto 那条同一个等待替身（不注入的话真等待循环会等用户处置）
    __setBashWriteWaitForTest({ wait: async () => ({ kind: 'covered' as const }) });
    const first = await exec({ command: SIGNED_EXPLICIT_CMD, run_in_background: true });
    const bgId = bgIdOf(first);
    // 显式后台没有把「已结束」推进到 ended 的事件——等退出事件落成 shell-exited，
    // 读取入口的结束探测会就地探进程组落成 ended（同上：消除输出与退出的竞速抖动）
    await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('shell-exited'), { timeout: 8000 });
    const r = await read(bgId, 6000);
    expect(r).toContain(`已获得授权并重新启动（原编号 ${bgId}）`);
    expect(r).toContain('已在后台启动');
    // 重启出的命令：新编号、command / mode 按启动它的那次调用原样（explicit）。经表
    // 观察它跑到结束——不带等待的读取等不得它：它的输出里同样有签名，读取（哪怕
    // 不带等待）会在「已结束」的检测点上再触发一轮门控。显式后台的 ended 只能由
    // 读取入口的「探进程组」推进，这里用同一个判定谓词（组空）观察结束
    const newId = restartedBgIdOf(r);
    expect(newId).not.toBe(bgId);
    const restarted = findBgCommand(newId, ctx.streamSessionId)!;
    expect(restarted.command).toBe(SIGNED_EXPLICIT_CMD);
    expect(restarted.mode).toBe('explicit');
    // 显式后台登记时 timeoutMs 固定为 30000：与表里原命令的一致即重启没有改动它
    expect(restarted.timeoutMs).toBe(findBgCommand(bgId, ctx.streamSessionId)!.timeoutMs);
    await vi.waitFor(() => expect(restarted.status).toBe('shell-exited'), { timeout: 8000 });
    expect(restarted.exitCode).toBe(1);
    await vi.waitFor(() => expect(groupAlive(restarted.pgid!)).toBe(false), { timeout: 3000 });
  }, 20_000);

  itDarwin('拒绝 / 超时：返回现有文案，不重启（表里命令数不变）、各上报一次', async () => {
    const commandsBefore = listBgCommands(ctx.streamSessionId).length;
    for (const [kind, expected] of [
      ['denied', '用户已拒绝授权'],
      ['timeout', '授权等待超时'],
    ] as const) {
      __setBashWriteWaitForTest({ wait: async () => ({ kind }) });
      const first = await exec({ command: SIGNED_AUTO_CMD, timeoutMs: 1000 });
      const bgId = bgIdOf(first);
      await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
      const r = await read(bgId, 6000);
      expect(r).toContain(expected);
      expect(r).not.toContain(PROTECTED_WRITE_HINT); // 负控制：普通写拦截走门控文案，不附自启动提示
    }
    // 不重启：拒绝 / 超时后没有按启动形态重启——表里没有多出重启出的命令
    expect(listBgCommands(ctx.streamSessionId).length).toBe(commandsBefore + 2);
    // 每条命中各上报一次（两条命令 → 恰好 2 条 write-blocked-report）
    expect(reportCount()).toBe(2);
  }, 20_000);

  itDarwin('没有签名的命令结束 → 不上报；检查过一次的不再检查', async () => {
    // wait 替身每次调用 push 一个计数、返回 denied
    __setBashWriteWaitForTest({
      wait: async (o) => {
        waits.push(o);
        return { kind: 'denied' as const };
      },
    });
    // 带签名的命令：第一次读取命中 → 门控（上报 + wait 各一次）；检查过一次的不再检查
    const first = await exec({ command: SIGNED_AUTO_CMD, timeoutMs: 1000 });
    const bgId = bgIdOf(first);
    await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
    await read(bgId, 6000);
    await read(bgId); // 第二次 waitMs 缺省
    expect(waits).toHaveLength(1);
    const reportsAfterSigned = reportCount();
    // 不带签名的命令：结束时窗口里认不出签名 → 不上报
    const second = await exec({ command: 'sleep 1.2; echo ok', timeoutMs: 1000 });
    const bgId2 = bgIdOf(second);
    await vi.waitFor(() => expect(findBgCommand(bgId2, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
    await read(bgId2, 6000);
    expect(reportCount()).toBe(reportsAfterSigned);
  }, 20_000);

  itDarwin('命令文本含签名、输出不含 → 不提示、不门控（裁定一：检测只看输出）', async () => {
    // `#` 起注释：命令文本里有「Permission denied」，实际输出只有「ok」——
    // 检测若把命令文本算进去（第一个提交那版），凭空弹授权卡
    const first = await exec({ command: 'sleep 1.5; echo ok # Permission denied', timeoutMs: 1000 });
    const bgId = bgIdOf(first);
    // 运行中的读取（echo 还没跑，窗口为空）：不含提示
    const running = await read(bgId);
    expect(running).not.toContain('输出里有写拒绝的字样');
    // 结束后的读取：窗口里只有「ok」→ 不门控、不上报，照常返回形态 D。
    // 输出与 close 只差约 1ms——先钉住 ended 再读（同组同一写法），否则读取会
    // 带着状态行「运行中」提前返回，这条裁定一的回归锁就会抖红
    await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
    const done = await read(bgId, 6000);
    expect(done).toContain('已结束（exit_code: 0');
    expect(reportCount()).toBe(0);
    // 负控制：没有命中自启动位置的结束读取，结果里没有固定提示
    expect(done).not.toContain(PROTECTED_WRITE_HINT);
  }, 15_000);

  // 2026-12-19 设计 §5.3：自启动位置没有授权出口——只含它的写失败不弹授权卡。判定纯
  // 函数见 sandbox-write-hint.test.ts、前台收尾的接线见 shell-tools.test.ts；这里锁另外
  // 两处：显式后台握手的形态 A 收尾、后台命令已结束后的第一次读取（gateEndedCommand）。
  // 命令见文件头的 PROTECTED_ONLY_AUTOSTART / PROTECTED_ONLY_AUTO_CMD。

  itDarwin('自启动位置：显式后台握手形态 A 命中 → 不上报、不进等待循环，结果尾部逐字附 PROTECTED_WRITE_HINT', async () => {
    __setBashWriteWaitForTest({
      wait: async (o) => {
        waits.push(o);
        return { kind: 'denied' as const };
      },
    });
    const r = await exec({ command: PROTECTED_ONLY_AUTOSTART, run_in_background: true });
    expect(r).toContain('sandbox: seatbelt/net-on');
    // 固定提示逐字追加在结果尾部；写拦截提示不出现
    expect(r.endsWith(PROTECTED_WRITE_HINT)).toBe(true);
    expect(r).not.toContain(WRITE_BLOCKED_HINT);
    // 不上报（不弹卡）、不进等待循环；形态 A 不登记后台命令
    expect(waits).toHaveLength(0);
    expect(reportCount()).toBe(0);
    expect(listBgCommands(ctx.streamSessionId)).toHaveLength(0);
  });

  // 整分支评审 M1（2026-12-22）：提示是**追加**在形态 D 文本末尾，不是整次替换——设计 §5.3 的行为要求是
  // 「结果末尾附一句固定提示」，替换会把这次读取已消费的输出段（到点转后台的内存尾缓冲没有落盘日志、
  // 对模型只此一次可见）吞掉，最典型的触发场景正是「安装脚本跑到最后往 rc 文件追加」这种长命令。
  const PROTECTED_ONLY_LINE = `/bin/bash: ${path.join(os.homedir(), '.zshrc')}: Operation not permitted`;

  itDarwin('自启动位置：已结束后的第一次读取命中 → 不上报、不进等待循环，原输出照常交付、固定提示追加在末尾（auto）', async () => {
    __setBashWriteWaitForTest({
      wait: async (o) => {
        waits.push(o);
        return { kind: 'denied' as const };
      },
    });
    const first = await exec({ command: PROTECTED_ONLY_AUTO_CMD, timeoutMs: 1000 });
    const bgId = bgIdOf(first);
    // 同组同一写法：先钉住 ended 再读，消除输出与退出的竞速抖动
    await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
    const r = await read(bgId, 6000);
    // 形态 D 文本照常：状态行（带退出码）、被拦的那一行 stderr 都在
    expect(r).toContain(`后台命令 ${bgId}：已结束（exit_code: 1`);
    expect(r).toContain(PROTECTED_ONLY_LINE);
    expect(r.indexOf(PROTECTED_ONLY_LINE)).toBeGreaterThan(r.indexOf('已结束（exit_code: 1'));
    // 固定提示在末尾（原输出在前）；写拦截提示不出现
    expect(r.endsWith(PROTECTED_WRITE_HINT)).toBe(true);
    expect(r.indexOf(PROTECTED_ONLY_LINE)).toBeLessThan(r.indexOf(PROTECTED_WRITE_HINT));
    expect(r).not.toContain(WRITE_BLOCKED_HINT);
    // 不上报（不弹卡）、不进等待循环、不重启（表里只有原来那一条）
    expect(waits).toHaveLength(0);
    expect(reportCount()).toBe(0);
    expect(listBgCommands(ctx.streamSessionId)).toHaveLength(1);
  }, 20_000);

  itDarwin('自启动位置：显式后台命令结束后的读取命中 → 同样是原输出在前、固定提示在尾（explicit，日志文件尾）', async () => {
    __setBashWriteWaitForTest({ wait: async () => ({ kind: 'denied' as const }) });
    // 同 SIGNED_EXPLICIT_CMD 的写法：先睡过握手窗口，签名落进日志文件
    const first = await exec({ command: `sleep 3; ${PROTECTED_ONLY_AUTOSTART}`, run_in_background: true });
    const bgId = bgIdOf(first);
    await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('shell-exited'), { timeout: 8000 });
    const r = await read(bgId, 6000);
    expect(r).toContain(`后台命令 ${bgId}：已结束（exit_code: 1`);
    expect(r).toContain(PROTECTED_ONLY_LINE);
    expect(r.endsWith(PROTECTED_WRITE_HINT)).toBe(true);
    expect(r).not.toContain(WRITE_BLOCKED_HINT);
    expect(reportCount()).toBe(0);
  }, 20_000);
});

// ═══ 打开外部应用未获同意的提示（2026-12-24 设计 §5.7）═══
// 两处追加点：显式后台握手形态 A 收尾、后台命令结束后的读取（同一条命令只附一次）。
// 命中判定与文案逐字锁见 sandbox-open-hint.test.ts；前台接线见 shell-tools.test.ts。
describe('后台 bash 打开外部应用提示（2026-12-24 设计 §5.7）', () => {
  function exec(args: Record<string, unknown>): Promise<string> {
    return new ShellTools().execute('bash', args, ctx);
  }
  function read(bgId: string, waitMs?: number): Promise<string> {
    return new ShellTools().execute('bash', waitMs === undefined ? { bgId } : { bgId, waitMs }, ctx);
  }

  const OPEN_DENIED_ERR =
    'echo \'The application Foo.app cannot be opened for an unexpected reason, error=Error Domain=NSOSStatusErrorDomain Code=-10827 "kLSNoExecutableErr: The executable is missing"\' >&2; exit 1';

  beforeEach(() => {
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
  });

  afterEach(() => {
    __setNetQueryForTest(null);
  });

  itDarwin('显式后台握手形态 A：未允许且命中 → 结果末尾逐字追加 OPEN_EXTERNAL_HINT', async () => {
    const r = await exec({ command: OPEN_DENIED_ERR, run_in_background: true });
    expect(r).toContain('sandbox: seatbelt/net-on');
    expect(r).toContain('kLSNoExecutableErr');
    expect(r.endsWith(OPEN_EXTERNAL_HINT)).toBe(true);
    expect(listBgCommands(ctx.streamSessionId)).toHaveLength(0); // 形态 A 不登记后台命令
  });

  itDarwin('显式后台握手形态 A：已允许（tag 带 /open）且命中 → 不追加', async () => {
    __setNetQueryForTest(async () => ({ netOn: true, extraDirs: [], writePolicy: 'confined', openExternal: true }));
    const r = await exec({ command: OPEN_DENIED_ERR, run_in_background: true });
    expect(r).toContain('sandbox: seatbelt/net-on/open');
    expect(r).toContain('kLSNoExecutableErr');
    expect(r).not.toContain(OPEN_EXTERNAL_HINT);
  });

  itDarwin('显式后台握手形态 A：未允许且不命中 → 不追加（负控制）', async () => {
    const r = await exec({ command: 'echo ok; exit 0', run_in_background: true });
    expect(r).toContain('sandbox: seatbelt/net-on');
    expect(r).not.toContain(OPEN_EXTERNAL_HINT);
  });

  itDarwin('后台命令结束后的读取：未允许且命中 → 原输出照常、末尾追加 OPEN_EXTERNAL_HINT，同一条命令只附一次', async () => {
    const first = await exec({ command: `sleep 1.5; ${OPEN_DENIED_ERR}`, timeoutMs: 1000 });
    const bgId = bgIdOf(first);
    await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
    const r = await read(bgId, 6000);
    expect(r).toContain(`后台命令 ${bgId}：已结束（exit_code: 1`);
    expect(r).toContain('kLSNoExecutableErr');
    expect(r.endsWith(OPEN_EXTERNAL_HINT)).toBe(true);
    expect(r.indexOf('kLSNoExecutableErr')).toBeLessThan(r.indexOf(OPEN_EXTERNAL_HINT));
    // 同一条命令的后续读取不再附（累计输出窗口里签名还在，靠标记只附一次）
    const second = await read(bgId);
    expect(second).toContain('已结束');
    expect(second).not.toContain(OPEN_EXTERNAL_HINT);
  }, 20_000);

  itDarwin('后台命令结束后的读取：已允许（tag 带 /open）且命中 → 不追加', async () => {
    __setNetQueryForTest(async () => ({ netOn: true, extraDirs: [], writePolicy: 'confined', openExternal: true }));
    const first = await exec({ command: `sleep 1.5; ${OPEN_DENIED_ERR}`, timeoutMs: 1000 });
    const bgId = bgIdOf(first);
    expect(first).toContain('sandbox: seatbelt/net-on/open');
    await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
    const r = await read(bgId, 6000);
    expect(r).toContain('kLSNoExecutableErr');
    expect(r).not.toContain(OPEN_EXTERNAL_HINT);
  }, 20_000);

  itDarwin('后台命令结束后的读取：未允许且不命中 → 不追加（负控制）', async () => {
    const first = await exec({ command: 'sleep 1.5; echo ok', timeoutMs: 1000 });
    const bgId = bgIdOf(first);
    await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
    const r = await read(bgId, 6000);
    expect(r).toContain('已结束');
    expect(r).not.toContain(OPEN_EXTERNAL_HINT);
  }, 20_000);
});

// 非 seatbelt tag 恒不追加（文件级 beforeEach 的 permissive + 不可用夹具 → plain 直跑 unsandboxed）
itPosix('非沙箱 tag：打开外部应用签名不追加 OPEN_EXTERNAL_HINT（负控制）', async () => {
  const r = await new ShellTools().execute(
    'bash',
    { command: "echo 'kLSNoExecutableErr: The executable is missing' >&2; exit 1" },
    ctx,
  );
  expect(r).toContain('sandbox: unsandboxed');
  expect(r).toContain('kLSNoExecutableErr');
  expect(r).not.toContain(OPEN_EXTERNAL_HINT);
});

// ═══ 读取门控的入口条件（2026-12-21 控制者裁定配套的负控制）═══
// gateEndedCommand 自身不看 tag：它只在 readBackground 的结束检测
// detectWriteBlocked(cmd.sandboxTag, …) 命中时才被调——非沙箱 tag 进不了门。自启动
// 位置的提示只针对沙箱拒绝（宽松模式下同样的 EPERM 是真实的文件系统权限），所以这道
// 门必须一直在：这里用文件级 beforeEach 的 permissive + 不可用夹具（plain 直跑、
// unsandboxed tag）锁住「非沙箱 tag 的后台命令结束后读取照常返回形态 D、不换提示、不上报」。
describe('后台命令读取门控的入口条件（非沙箱 tag 不进门）', () => {
  /** 简写：execute('bash', args) */
  function exec(args: Record<string, unknown>): Promise<string> {
    return new ShellTools().execute('bash', args, ctx);
  }
  /** 简写：读一条后台命令的形态 D 文本 */
  function read(bgId: string, waitMs?: number): Promise<string> {
    return new ShellTools().execute('bash', waitMs === undefined ? { bgId } : { bgId, waitMs }, ctx);
  }

  itPosix('非沙箱 tag：已结束后的读取不换 PROTECTED_WRITE_HINT、不上报，照常返回形态 D', async () => {
    const sent = captureSend();
    try {
      const first = await exec({ command: PROTECTED_ONLY_AUTO_CMD, timeoutMs: 1000 });
      expect(first).toContain('sandbox: unsandboxed:bwrap 未安装'); // plain 直跑
      const bgId = bgIdOf(first);
      // 同组同一写法：先钉住 ended 再读，消除输出与退出的竞速抖动
      await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
      const r = await read(bgId, 6000);
      expect(r).toContain('已结束');
      expect(r).toContain('Operation not permitted'); // 回显的那一行原样交付
      expect(r).not.toContain(PROTECTED_WRITE_HINT);
      expect(r).not.toContain(WRITE_BLOCKED_HINT);
      expect(sent.filter((m) => (m as { type?: string }).type === 'write-blocked-report')).toHaveLength(0);
    } finally {
      restoreSend?.();
    }
  }, 20_000);
});
