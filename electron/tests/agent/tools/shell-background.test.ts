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
import type { SpawnOptions } from 'node:child_process';
import { WorkspaceFS } from '../../../src/main/files/workspace-fs';
import type { ToolContext } from '../../../src/main/agent/tools/types';
import { ShellTools, __setBashWriteWaitForTest } from '../../../src/main/agent/tools/shell-tools';
import { __setSandboxStateForTest } from '../../../src/main/sandbox/probe';
import { __setSandboxSettingsForTest } from '../../../src/main/sandbox/settings';
import {
  bgLogDir,
  findBgCommand,
  groupAlive,
  listBgCommands,
  takeBgCommands,
} from '../../../src/main/agent/tools/background-tasks';

// spawn 包装间谍：记录每次 spawn 的选项再透传（stdio 形态断言用）
const { spawnOpts } = vi.hoisted(() => ({ spawnOpts: [] as SpawnOptions[] }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      spawnOpts.push((args[2] ?? {}) as SpawnOptions);
      return actual.spawn(...args);
    }) as typeof actual.spawn,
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

// seatbelt 真跑仅 darwin（linux 容器无 bwrap 时 wrapped 分支不可达）——
// itDarwin 门控同 shell-tools.test.ts。
const itDarwin = process.platform === 'darwin' ? it : it.skip;
/** 与真实 rustup 失败同形的 stderr 签名（同 shell-tools.test.ts 的值） */
const WRITE_BLOCKED_CMD = "echo 'error: could not write to ~/.rustup: Operation not permitted' >&2; exit 1";

describe('bash 显式后台（run_in_background: true）', () => {
  /** 简写：execute('bash', args) */
  function exec(args: Record<string, unknown>): Promise<string> {
    return new ShellTools().execute('bash', args, ctx);
  }
  /** 简写：读一条后台命令的形态 D 文本 */
  function read(bgId: string, waitMs?: number): Promise<string> {
    return new ShellTools().execute('bash', waitMs === undefined ? { bgId } : { bgId, waitMs }, ctx);
  }

  it('显式后台：约 1 秒内返回编号与日志路径，日志文件已创建', async () => {
    const startedAt = Date.now();
    const r = await exec({ command: 'echo x; sleep 3', run_in_background: true });
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(2000);
    expect(r).toContain('已在后台启动');
    expect(r).toContain('exit_code: null');
    const bgId = bgIdOf(r);
    const outPath = path.join(bgLogDir(bgId), 'out.log');
    const errPath = path.join(bgLogDir(bgId), 'err.log');
    expect(r).toContain(outPath);
    expect(r).toContain(errPath);
    expect(fs.readFileSync(outPath, 'utf8')).toContain('x');
    await read(bgId, 6000); // 等它结束，不留活进程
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

  it('握手窗口内启动进程退出且进程组为空 → 形态 A，不登记后台命令', async () => {
    const r = await exec({ command: 'exit 3', run_in_background: true });
    expect(r).toContain('exit_code: 3');
    expect(r).toContain('sandbox: unsandboxed:');
    expect(r).not.toContain('已在后台启动');
    expect(listBgCommands(ctx.streamSessionId)).toEqual([]);
  });

  it('握手窗口内启动进程退出、进程组里还有成员 → 形态 C 并带那一句', async () => {
    const r = await exec({ command: 'sleep 3 & echo started', run_in_background: true });
    expect(r).toContain('已在后台启动');
    // 形态 C 括号里那句（设计稿 §6.1 行 158）：无「它的」
    expect(r).toContain('启动命令已退出（exit_code: 0），其子进程仍在运行');
    // 读取的状态行（形态 D，设计稿 §6.1 行 164）：「启动它的命令已退出…」——
    // 与括号里那句是两句不同的话
    expect(await read(bgIdOf(r))).toContain('启动它的命令已退出（exit_code: 0），其子进程仍在运行');
    expect(await read(bgIdOf(r), 6000)).toContain('已结束（exit_code: 0');
  }, 15_000);

  it('窗口到点启动进程还在 → 形态 C；之后结束读到退出码', async () => {
    const r = await exec({ command: 'sleep 1.6; exit 7', run_in_background: true });
    expect(r).toContain('已在后台启动');
    expect(await read(bgIdOf(r))).toContain('运行中（');
    expect(await read(bgIdOf(r), 6000)).toContain('已结束（exit_code: 7');
  }, 15_000);

  it('显式后台同样上报进程组', async () => {
    const sent: unknown[] = [];
    const origSend = process.send;
    (process as { send?: (msg: unknown) => boolean }).send = (msg: unknown) => {
      // net-trust 桥请求抛错让桥快速 reject（真实子进程有主进程应答；测试环境
      // 无桥——吞掉请求会让桥等到超时，见 net-trust-bridge.ts sendNetTrustOp）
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
    await expect(reading).rejects.toThrow(/被中断/);
    // SIGKILL 送达后进程组还要几十毫秒才消失
    await vi.waitFor(() => expect(groupAlive(findBgCommand(bgId, ctx.streamSessionId)!.pgid!)).toBe(false), { timeout: 3000 });
  }, 10_000);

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
      expect(await exec({ command: WRITE_BLOCKED_CMD, run_in_background: true })).toContain('用户已拒绝授权');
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
      // 显式后台的「已结束」在读取时判：带等待的读取等它结束并探进程组
      await read(bgIdOf(r), 6000);
      const sbCall = unlinkSpy.mock.calls.find((args) => /momo-sb-.*\.sb$/.test(String(args[0])));
      expect(sbCall, 'close 时应清理 seatbelt 临时 profile（momo-sb-*.sb）').toBeDefined();
    } finally {
      unlinkSpy.mockRestore();
    }
  }, 15_000);
});
