// electron/tests/agent/tools/shell-tools.test.ts
//
// ShellTools 单元测试：bash 正常执行 + 超时 + 黑名单 + 输出截断，共 10 条。
// 设计要点：
//   - 每条用例用唯一 tmp 目录 + 真实 WorkspaceFS（路径沙箱走真实代码路径）。
//   - 构造最小 ToolContext：ShellTools 只用 wsFs / workspaceDir，其他字段给 stub。
//   - 黑名单用例直接期待 reject（命令在 spawn 前被 assertCommandAllowed 拦下）。
//   - 超时用例 vitest 超时给 10s（远大于 timeoutMs=1000，避免 CI 抖动）。
//   - 环境变量白名单用例：临时往 process.env 写 OPENAI_API_KEY，验证子进程不可见；
//     用例末尾 delete 清理；afterEach 再兜底清理一次避免失败时泄漏。
// v2.5 工具链机制整体移除（2026-10-04）：net-trust payload 仅 {netOn, extraDirs}
// 两字段，toolchainOn 已从契约下线。__setNetQueryForTest 替身形状相应精简。

import { afterAll, beforeAll, describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { WorkspaceFS } from '../../../src/main/files/workspace-fs';
import type { ToolContext } from '../../../src/main/agent/tools/types';
import { ShellTools } from '../../../src/main/agent/tools/shell-tools';
import { __setSandboxStateForTest } from '../../../src/main/sandbox/probe';
import { __setSandboxSettingsForTest } from '../../../src/main/sandbox/settings';
import {
  __setBashWriteWaitForTest,
  __setNetQueryForTest,
} from '../../../src/main/agent/tools/shell-tools';
import { WRITE_BLOCKED_HINT, PROTECTED_WRITE_HINT } from '../../../src/main/agent/tools/sandbox-write-hint';
import { OPEN_EXTERNAL_HINT } from '../../../src/main/agent/tools/sandbox-open-hint';
import {
  findBgCommand,
  takeBgCommands,
  bgStatusLabel,
  BG_WAIT_BUDGET_MS,
  BG_READ_COUNT_MAX,
} from '../../../src/main/agent/tools/background-tasks';

// 登录 shell PATH 探测替身（进程边界 mock，momo-test-rules）：探测结果钉为
// 确定目录；mergePathEntries 保留真实实现——生产合并语义（去重/顺序）在
// 下方增补回归锁里被真实消费。
vi.mock('../../../src/main/sandbox/path-resolve', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/sandbox/path-resolve')>();
  return { ...actual, resolveLoginShellPath: vi.fn(async () => '/opt/momo-login-test/bin') };
});

/** 测试用 settings 构造器：2026-11-05 起 SandboxSettings 含 mode/networkPolicy/writePolicy（默认 confined） */
function settings(mode: 'strict' | 'permissive', networkPolicy: 'deny' | 'allow') {
  return { mode, networkPolicy, writePolicy: 'confined' as const };
}

/** PATH 上有 node 才跑文末「bash 跑 node 写自启动位置」那条真链路锁（沙箱外的探测；不用 process.execPath——
 *  测试进程跑在 Electron 二进制下，不带 ELECTRON_RUN_AS_NODE 直接起它会拉起 GUI） */
const nodeOk = spawnSync('node', ['--version'], { encoding: 'utf8', timeout: 15_000 }).status === 0;

let tmpRoot: string;
let tmpDir: string;
let wsFs: WorkspaceFS;
let ctx: ToolContext;

  beforeEach(() => {
  // 每用例唯一 tmpDir，避免模块级缓存串数据。
  tmpRoot = path.join(os.tmpdir(), `ap-shell-tools-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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
  // ShellTools 只用 wsFs / workspaceDir；其他字段给空 stub（实现不会触碰）。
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
  };
});

afterEach(() => {
  // 沙箱钩子复位（模块级单例，防泄漏到其他测试文件外的用例）
  __setSandboxSettingsForTest(null);
  __setSandboxStateForTest(null);
  // 后台命令表清表：转后台用例会往本流的表里登记，防串用例
  takeBgCommands(ctx.streamSessionId);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  // 兜底：防止 OPENAI_API_KEY 用例失败时泄漏到后续用例。
  delete process.env.OPENAI_API_KEY;
});

describe('bash 正常执行', () => {
  it('简单 echo', async () => {
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: 'echo hello' }, ctx);
    expect(result).toContain('exit_code: 0');
    // v2.4：结果第二行固定为 sandbox 标记（permissive 降级 = unsandboxed:原因）
    expect(result).toContain('sandbox: unsandboxed:bwrap 未安装');
    expect(result).toContain('hello');
  });

  it('退出码非 0 不抛错', async () => {
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: 'exit 42' }, ctx);
    expect(result).toContain('exit_code: 42');
    expect(result).toContain('sandbox: unsandboxed:bwrap 未安装');
  });

  it('工作目录锁定 workspace 根', async () => {
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: 'pwd' }, ctx);
    expect(result).toContain(tmpDir);
  });

  it('环境变量含 WORKSPACE_DIR 不含 OPENAI_API_KEY', async () => {
    process.env.OPENAI_API_KEY = 'secret-key-for-test';
    const tools = new ShellTools();
    const result = await tools.execute('bash',
      { command: 'echo WORKSPACE=$WORKSPACE_DIR SK=$OPENAI_API_KEY' }, ctx);
    expect(result).toContain(`WORKSPACE=${tmpDir}`);
    expect(result).not.toContain('secret-key-for-test');
    delete process.env.OPENAI_API_KEY;
  });
});

// ═══ bash 到点转后台与读取（Task 5）═══
// 到点不杀进程组：登记一条后台命令、以形态 B 结算（编号 + 目前的输出交回模型，
// 进程继续跑）；bash 传 bgId / waitMs 读取后续输出与状态（形态 D）。
// （`read(bgId, waitMs?)` / `exec(args)` 是同一个 ShellTools 实例上的
// execute('bash', { bgId, waitMs }, ctx) / execute('bash', args, ctx) 简写。）
describe('bash 到点转后台与读取', () => {
  /** 从形态 B 文本里提取后台命令编号（形如 bg-3f9a2c） */
  function bgIdOf(result: string): string {
    const m = /编号 (bg-[0-9a-f]{6})/.exec(result);
    if (!m) throw new Error(`结果里没有后台命令编号：${result.slice(0, 200)}`);
    return m[1] ?? '';
  }
  /** 简写：读一条后台命令的形态 D 文本 */
  function read(tools: ShellTools, bgId: string, waitMs?: number): Promise<string> {
    return tools.execute('bash', waitMs === undefined ? { bgId } : { bgId, waitMs }, ctx);
  }
  /** 简写：execute('bash', args) */
  function exec(tools: ShellTools, args: Record<string, unknown>): Promise<string> {
    return tools.execute('bash', args, ctx);
  }

  it('到点未结束 → 转后台：返回编号，不杀进程', async () => {
    const tools = new ShellTools();
    const r = await tools.execute('bash', { command: 'sleep 2; echo late', timeoutMs: 1000 }, ctx);
    expect(r).toContain('exit_code: null');
    expect(r).toContain('sandbox: unsandboxed:');
    expect(r).toContain('已转入后台');
    expect(r).toMatch(/编号 bg-[0-9a-f]{6}/);
    expect(r).not.toContain('已强杀');
  }, 10_000);

  it('转后台后进程仍活着；结束后读到退出码；再读是「没有更多输出」', async () => {
    const tools = new ShellTools();
    const bgId = bgIdOf(await tools.execute('bash', { command: 'sleep 2; echo late', timeoutMs: 1000 }, ctx));
    expect(await read(tools, bgId)).toContain('运行中');
    const done = await read(tools, bgId, 5000);
    expect(done).toContain('已结束（exit_code: 0');
    expect(done).toContain('late');
    expect(await read(tools, bgId)).toContain('（没有更多输出）');
  }, 10_000);

  it('转后台的同一刻进程结束 → 状态落成「已结束」', async () => {
    const tools = new ShellTools();
    // sleep 3 对 timeoutMs 1000 有 2 秒余量（定时器晚触发一次也不会走成前台路径）
    const bgId = bgIdOf(await tools.execute('bash', { command: 'sleep 3', timeoutMs: 1000 }, ctx));
    const r = await read(tools, bgId, 5000);
    expect(r).toContain('已结束（exit_code: 0');
    expect(r).not.toContain('运行中（');
  }, 10_000);

  it('只交付没读过的输出', async () => {
    const tools = new ShellTools();
    const first = await tools.execute('bash', { command: 'echo first; sleep 3; echo second', timeoutMs: 1000 }, ctx);
    expect(first).toContain('first');
    const second = await read(tools, bgIdOf(first), 5000);
    expect(second).toContain('second');
    expect(second).not.toContain('first');
  }, 10_000);

  it('没有新输出：waitMs 缺省立即返回；waitMs 等到新输出才返回', async () => {
    const tools = new ShellTools();
    const bgId = bgIdOf(await tools.execute('bash', { command: 'sleep 3; echo x', timeoutMs: 1000 }, ctx));
    const idleStart = Date.now();
    const idle = await read(tools, bgId);
    const idleMs = Date.now() - idleStart;
    expect(idleMs).toBeLessThan(300);
    expect(idle).toContain('（自上次读取以来没有新输出）');
    const gotStart = Date.now();
    const got = await read(tools, bgId, 5000);
    const gotMs = Date.now() - gotStart;
    expect(gotMs).toBeGreaterThan(1000);
    expect(got).toContain('x');
  }, 10_000);

  it('单次读取 10KB 上限 +「还有更多输出未读」', async () => {
    const tools = new ShellTools();
    const bgId = bgIdOf(await tools.execute(
      'bash',
      { command: "sleep 3; head -c 30000 /dev/zero | tr '\\0' a", timeoutMs: 1000 },
      ctx,
    ));
    // 等结束再读，断言才确定
    await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
    const r1 = await read(tools, bgId);
    expect(r1).toContain('还有更多输出未读');
    expect(r1).toContain('a'.repeat(10240));
    expect(r1).not.toContain('a'.repeat(10241));
  }, 10_000);

  it('连续 3 次空等后追加提示；第 2 次（计满阈值之前）不含提示', async () => {
    const tools = new ShellTools();
    const bgId = bgIdOf(await tools.execute('bash', { command: 'sleep 5', timeoutMs: 1000 }, ctx));
    let last = '';
    for (let i = 0; i < 3; i += 1) {
      last = await read(tools, bgId, 400);
      if (i === 1) expect(last).not.toContain('不会自行结束的服务'); // 还没计满阈值
    }
    expect(last).toContain('不会自行结束的服务');
  }, 10_000);

  it('已结束的运行时长取结束时刻（auto 的 close 落定）：再过 10 分钟读取仍是结束时的秒数', async () => {
    const tools = new ShellTools();
    const bgId = bgIdOf(await tools.execute('bash', { command: 'sleep 3; echo hi', timeoutMs: 1000 }, ctx));
    const cmd = findBgCommand(bgId, ctx.streamSessionId)!;
    await vi.waitFor(() => expect(cmd.status).toBe('ended'), { timeout: 10_000 });
    const ended = await read(tools, bgId);
    expect(ended).toContain('已结束（exit_code: 0');
    const secs = /运行 (\d+)s/.exec(ended)?.[1];
    expect(secs).toBeDefined();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(cmd.startedAt + 600_000);
    try {
      const later = await read(tools, bgId);
      expect(later).toContain(`运行 ${secs}s`);
      expect(later).not.toContain('运行 600s');
    } finally {
      spy.mockRestore();
    }
  }, 20_000);

  it('到上限的读取先把显式后台的状态落准再返回（前缀带此刻状态，两种形态整句锁）', async () => {
    const tools = new ShellTools();
    // 到点转后台：命令还在跑（sleep 30）→ 状态行「运行中」；整句 toBe（冻结时钟定秒数）
    const bgId = bgIdOf(await tools.execute('bash', { command: 'sleep 30', timeoutMs: 1000 }, ctx));
    const cmd = findBgCommand(bgId, ctx.streamSessionId)!;
    cmd.totalWaitedMs = BG_WAIT_BUDGET_MS;
    const autoNow = cmd.startedAt + 125_000;
    const autoSpy = vi.spyOn(Date, 'now').mockReturnValue(autoNow);
    try {
      const startedAt = Date.now();
      // 到点转后台：整句 toBe（此刻状态 + 出路 = 没有落盘日志、进程是否还在用 process_list 看）
      expect(await read(tools, bgId, 5000)).toBe(
        `后台命令 ${bgId}：已达到这条命令的等待上限，不再读取（累计等待 60 分钟或读取 300 次）。它此刻的状态：运行中（已运行 125s）。到点转后台的命令没有落盘日志，此后读不到它的新输出；进程是否还在用 process_list 看。`,
      );
      expect(Date.now() - startedAt).toBeLessThan(1000); // 立即返回，不等满 waitMs
    } finally {
      autoSpy.mockRestore();
      try { process.kill(-cmd.pgid!, 'SIGKILL'); } catch { /* 已退出 */ }
    }
    // 显式后台：等命令自然结束（bash 退出后状态停 shell-exited、组死）→ 再推到上限读取。
    // 修复点：到上限的返回之前也先做一次结束探测——状态落成 ended，process_list 的
    // 状态行对到上限的命令仍然真实（不再永远停在「启动它的命令已退出…」）
    const r = await tools.execute('bash', { command: 'sleep 3', run_in_background: true }, ctx);
    const exBgId = bgIdOf(r);
    const exCmd = findBgCommand(exBgId, ctx.streamSessionId)!;
    await vi.waitFor(() => expect(exCmd.status).toBe('shell-exited'), { timeout: 8000 });
    exCmd.readCount = BG_READ_COUNT_MAX;
    const exNow = exCmd.startedAt + 125_000;
    const exSpy = vi.spyOn(Date, 'now').mockReturnValue(exNow);
    try {
      expect(await read(tools, exBgId)).toBe(
        `后台命令 ${exBgId}：已达到这条命令的等待上限，不再读取（累计等待 60 分钟或读取 300 次）。它此刻的状态：已结束（exit_code: 0，运行 125s）。后续输出可以用 bash 读它的日志目录（${exCmd.logDir}）下的 out.log / err.log；进程是否还在用 process_list 看。`,
      );
      // 状态已落准：process_list 的状态行（executeList 直接调 bgStatusLabel）对它显示「已结束」
      expect(exCmd.status).toBe('ended');
      expect(bgStatusLabel(exCmd)).toContain('已结束');
    } finally {
      exSpy.mockRestore();
      fs.rmSync(exCmd.logDir!, { recursive: true, force: true });
    }
  }, 15_000);

  it('参数校验', async () => {
    const tools = new ShellTools();
    await expect(exec(tools, { command: 'ls', bgId: 'bg-3f9a2c' })).rejects.toThrow('只能传一个');
    await expect(exec(tools, { bgId: 'bg-3f9a2c', timeoutMs: 1000 })).rejects.toThrow('waitMs');
    await expect(exec(tools, { bgId: 'bg-3f9a2c', run_in_background: true })).rejects.toThrow('waitMs');
    await expect(exec(tools, { bgId: 42 })).rejects.toThrow('bgId');
    await expect(exec(tools, {})).rejects.toThrow(); // 既有：缺 command
    // run_in_background 非布尔值（如 "true" 字符串）报人话错——静默忽略会走前台路径
    await expect(exec(tools, { command: 'echo x', run_in_background: 'true' })).rejects.toThrow('参数 "run_in_background" 必须是布尔值');
    // 读取形态（bgId）不能带 command——两种调用形态没有无条件必填的参数，
    // schema 不再标 required（缺 command 的人话报错由上面 exec({}) 锁住）
    const schema = new ShellTools().getDefs()[0]!.inputSchema as { required?: string[] };
    expect(schema.required === undefined || schema.required.length === 0).toBe(true);
  }, 10_000);

  it('未知编号 → 说明文本，不抛', async () => {
    const tools = new ShellTools();
    expect(await exec(tools, { bgId: 'bg-zzzzzz' })).toBe('后台命令 bg-zzzzzz 不存在：编号只在启动它的那一回合内有效。跨回合要看保留服务的日志，用 bash 读它的日志路径');
  }, 10_000);
});

describe('bash 黑名单', () => {
  it('rm -rf / 抛错', async () => {
    const tools = new ShellTools();
    await expect(tools.execute('bash', { command: 'rm -rf /' }, ctx)).rejects.toThrow(/黑名单/);
  });

  it('mkfs 抛错', async () => {
    const tools = new ShellTools();
    await expect(tools.execute('bash', { command: 'mkfs.ext4 /dev/sda' }, ctx)).rejects.toThrow(/黑名单/);
  });

  it('fork bomb 抛错', async () => {
    const tools = new ShellTools();
    await expect(tools.execute('bash', { command: ':(){ :|:& };:' }, ctx)).rejects.toThrow(/黑名单/);
  });

  it('rm -rf ./dist 不误伤', async () => {
    await fs.promises.mkdir(path.join(tmpDir, 'dist'));
    await fs.promises.writeFile(path.join(tmpDir, 'dist/x'), '');
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: 'rm -rf ./dist' }, ctx);
    expect(result).toContain('exit_code: 0');
    expect(fs.existsSync(path.join(tmpDir, 'dist'))).toBe(false);
  });

  it('git 命令走 bash 全量放行（git 工具域已下线，2026-11-20 拍板）', async () => {
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: 'git commit --help >/dev/null 2>&1; echo ok' }, ctx);
    // 不再被黑名单拦截（命令本身进入子进程执行——本用例只锁「不拦」，
    // git commit 真实提交行为由 e2e/人工验收覆盖）
    expect(result).not.toMatch(/黑名单/);
  });

  // v2.4.0 review 修补：Remove-Item 黑名单必须覆盖双向语序。
  // win32 无 OS 沙箱，黑名单是唯一防线——只拦一种语序会被 PowerShell 习惯写法绕过。
  it('拦截 Remove-Item 路径在前语序（-Path C:\\ -Recurse）', async () => {
    const tools = new ShellTools();
    await expect(tools.execute('bash', { command: 'Remove-Item -Path C:\\ -Recurse' }, ctx))
      .rejects.toThrow(/递归删除盘根/);
  });

  it('拦截 Remove-Item flag 在前语序（-Recurse -Path C:\\）', async () => {
    const tools = new ShellTools();
    await expect(tools.execute('bash', { command: 'Remove-Item -Recurse -Path C:\\' }, ctx))
      .rejects.toThrow(/递归删除盘根/);
  });

  it('不误伤 workspace 相对路径（Remove-Item ./dist -Recurse）', async () => {
    // 控制用例：双向放宽不能引入误伤；只校验「未被黑名单拦下」。
    // 注：linux 下 Remove-Item 不是合法 sh 命令，spawn 后会失败——错误必须不含「黑名单」。
    const tools = new ShellTools();
    try {
      await tools.execute('bash', { command: 'Remove-Item ./dist -Recurse' }, ctx);
    } catch (e) {
      expect((e as Error).message).not.toMatch(/黑名单/);
    }
  });
});

describe('bash 输出截断', () => {
  it('stdout 超 10KB 截断', async () => {
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: 'yes hello | head -2000' }, ctx);
    expect(result).toContain('截断');
  });
});

// ═══ 登录 shell PATH 工具链增补（2026-11-04 sdkman 事故回归锁）═══
// 生产事故：GUI launchd 最小 PATH 看不见 ~/.sdkman → agent 误判「沙箱无 JDK」。
// 契约锁：真跑 /bin/bash 让子进程自己 echo $PATH——生产者（mergePathEntries
// 真实实现）与消费者（bash 子进程）不经手写中间数据。
describe('bash PATH 登录 shell 工具链增补', () => {
  it('子进程 PATH 含登录 shell 目录，且基座条目在前（追加不重排基座）', async () => {
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: 'echo $PATH' }, ctx);
    expect(result).toContain('exit_code: 0');
    expect(result).toContain('/opt/momo-login-test/bin');
    const base0 = process.env.PATH?.split(path.delimiter)[0] ?? '';
    if (base0 !== '') {
      expect(result.indexOf(base0)).toBeGreaterThanOrEqual(0);
      expect(result.indexOf(base0)).toBeLessThan(result.indexOf('/opt/momo-login-test/bin'));
    }
  });

  it('只增值、不加键：增补后子进程环境键集合仍 ⊆ 白名单 ∪ 平台注入键', async () => {
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: 'env | cut -d= -f1' }, ctx);
    const keys = (result.split('stdout:\n')[1] ?? '')
      .trim().split('\n').map((k) => k.trim()).filter(Boolean);
    expect(keys).toContain('PATH');
    const allowed = new Set([
      'PATH', 'HOME', 'USER', 'USERPROFILE',
      'LANG', 'LC_ALL', 'LC_CTYPE',
      'SHELL', 'TERM',
      'TMPDIR', 'TMP', 'TEMP',
      'SYSTEMROOT', 'WINDIR',
      'WORKSPACE_DIR', 'MOMO_STUDIO_AGENT',
      // bash 自生变量（PWD/OLDPWD/SHLVL/_）由 shell 启动时自行设置，
      // 不是父进程 spawn env 传入——不计入白名单判定
      'PWD', 'OLDPWD', 'SHLVL', '_',
    ]);
    const unexpected = keys.filter((k) => !allowed.has(k));
    expect(unexpected, `白名单外的环境变量键: ${unexpected.join(',')}`).toEqual([]);
  });
});

// v2.5 HOME 写拦截提示层（spec §7）：真跑集成——bash 结果尾部追加固定提示，
// 同服 LLM（知道该请求用户授权而非绕路）与 renderer stream.store（固定子串
// 检测置引导卡）。提示判定纯函数的三条件矩阵（平台无关）见
// sandbox-write-hint.test.ts；此处锁 shell-tools 结果组装层的真跑接线。
// seatbelt 真跑仅 darwin（linux 容器无 bwrap 时 wrapped 分支不可达）——
// itDarwin 门控跳过其余平台，非沙箱 tag 的负控制例两平台均可跑。
const itDarwin = process.platform === 'darwin' ? it : it.skip;
/** 与真实 rustup 失败同形的 stderr 签名（locale 无关——写死文案而非依赖 strerror） */
const WRITE_BLOCKED_CMD = "echo 'error: could not write to ~/.rustup: Operation not permitted' >&2; exit 1";
// 自启动位置的同形错误（2026-12-19 设计 §5.3 的接线锁共用，正负控制都在下面）：命令只回显
// 一行与真实被拦同形的错误，不写任何真文件（/bin/bash 是错误行自带的系统根噪声，归一后
// 落在系统根拒绝清单里）
const AUTOSTART_FILE = path.join(os.homedir(), '.zshrc');
const PROTECTED_ONLY_CMD = `echo '/bin/bash: ${AUTOSTART_FILE}: Operation not permitted' >&2; exit 1`;
const MIXED_AUTOSTART_CMD =
  `echo '/bin/bash: ${AUTOSTART_FILE}: Operation not permitted' >&2; `
  + `echo 'cp: ${path.join(os.homedir(), '.cargo')}/registry/a: Operation not permitted' >&2; exit 1`;
// 残留修复 R2（2026-12-22）：对自启动条目的祖先目录自身的操作被内核拒绝（祖先 literal deny，整分支评审
// 修复波 A1），报错行给的是祖先路径。三种真实形态（原样取自 fix-wave-evidence/r2-probe-before.log，路径换成
// 当前 home）——同样只回显、不写任何真文件。
const AUTOSTART_ANCESTOR = path.join(os.homedir(), '.config');
const ANCESTOR_ONLY_CMDS = [
  `echo 'mkdir: ${AUTOSTART_ANCESTOR}: Operation not permitted' >&2; exit 1`,
  `echo "xattr: [Errno 1] Operation not permitted: '${AUTOSTART_ANCESTOR}'" >&2; exit 1`,
  // 真实形态是 `<home>/.`（`cp -Rp src/. ~/` 给家目录自身设时间戳）——`.` 是独立的路径段，不是 `<home>./`
  `echo 'cp: utimensat: ${os.homedir()}/.: Operation not permitted' >&2; exit 1`,
];
const ANCESTOR_MIXED_CMD =
  `echo 'mkdir: ${AUTOSTART_ANCESTOR}: Operation not permitted' >&2; `
  + `echo 'cp: ${path.join(os.homedir(), '.cargo')}/registry/a: Operation not permitted' >&2; exit 1`;

describe('bash HOME 写拦截提示层（spec §7）', () => {
  itDarwin('沙箱 tag + EPERM 签名 + HOME 特征 → 结果尾部逐字追加 WRITE_BLOCKED_HINT', async () => {
    // strict + seatbelt 可用 + 网络回退推导 allow（非 fork 环境桥不可用）→ wrapped seatbelt/net-on
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    // spec hard-gate §5 等待循环：非 fork 环境 process.send 缺省 → wait 短路 denied →
    // 走 formatWriteDeniedResult 分支，bashOnce 文本不可见。此处注入 wait 替身返
    // 回 covered 让等待循环正常推进；bashOnce 仍持续被拦 → MAX_ROUNDS 后落出，
    // 末轮 last.text 仍带 sandbox tag + hint（bashOnce 自身负责追加 hint）。
    __setBashWriteWaitForTest({ wait: async () => ({ kind: 'covered' as const }) });
    try {
      const tools = new ShellTools();
      const result = await tools.execute('bash', { command: WRITE_BLOCKED_CMD }, ctx);
      expect(result).toContain('sandbox: seatbelt/net-on');
      // 提示逐字追加在结果尾部（最后一段——LLM 最后看到，行动指引优先级最高）
      expect(result.endsWith(WRITE_BLOCKED_HINT)).toBe(true);
      expect(result).toContain('工作空间外路径写入被沙箱拦截');
      expect(result).toContain('请勿用临时目录或缓存重定向绕过');
    } finally {
      __setBashWriteWaitForTest(null);
    }
  });

  it('非沙箱 tag（permissive 降级 unsandboxed）→ 同签名不追加提示（负控制）', async () => {
    // beforeEach 已注入 permissive + 不可用 → plain 直跑 unsandboxed:原因
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: WRITE_BLOCKED_CMD }, ctx);
    expect(result).toContain('sandbox: unsandboxed:bwrap 未安装');
    expect(result).not.toContain('工作空间外路径写入被沙箱拦截');
  });

  // 2026-12-21 控制者裁定：自启动位置的提示只针对沙箱拒绝。宽松模式（unsandboxed:*）下
  // 没有沙箱，同样的 EPERM 是真实的文件系统权限——「沙箱始终不允许 Agent 写入」是假话，
  // 不附。判定层的锁见 sandbox-write-hint.test.ts（decideWriteBlock 的非沙箱 tag 用例），
  // 这里锁 bashOnce 收尾在非沙箱 tag 下的真跑接线。
  it('非沙箱 tag → 自启动位置的同形输出不附 PROTECTED_WRITE_HINT（负控制：没有沙箱，EPERM 是真实权限）', async () => {
    // beforeEach 的 permissive + 不可用 → plain 直跑；结果里只有回显的那一行错误
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: PROTECTED_ONLY_CMD }, ctx);
    expect(result).toContain('sandbox: unsandboxed:bwrap 未安装');
    expect(result).toContain(`${AUTOSTART_FILE}: Operation not permitted`);
    expect(result).not.toContain(PROTECTED_WRITE_HINT);
    expect(result).not.toContain('工作空间外路径写入被沙箱拦截');
  });
});

// 打开外部应用未获同意的提示（2026-12-24 设计 §5.7）：前台收尾追加点的正反对照。
// 命中判定与文案逐字锁见 sandbox-open-hint.test.ts；这里锁 bashOnce 的结果组装接线。
describe('bash 打开外部应用提示（2026-12-24 设计 §5.7）', () => {
  const OPEN_DENIED_CMD =
    'echo \'The application Foo.app cannot be opened for an unexpected reason, error=Error Domain=NSOSStatusErrorDomain Code=-10827 "kLSNoExecutableErr: The executable is missing"\' >&2; exit 1';

  function useDarwinSeatbelt(): void {
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
  }

  itDarwin('前台：未允许且 stderr 命中签名 → 结果末尾逐字追加 OPEN_EXTERNAL_HINT', async () => {
    useDarwinSeatbelt();
    const result = await new ShellTools().execute('bash', { command: OPEN_DENIED_CMD }, ctx);
    expect(result).toContain('sandbox: seatbelt/net-on');
    expect(result).toContain('kLSNoExecutableErr');
    expect(result.endsWith(OPEN_EXTERNAL_HINT)).toBe(true);
  });

  itDarwin('前台：已允许（tag 带 /open）且 stderr 含同样字样 → 不追加', async () => {
    useDarwinSeatbelt();
    __setNetQueryForTest(async () => ({ netOn: true, extraDirs: [], writePolicy: 'confined', openExternal: true }));
    try {
      const result = await new ShellTools().execute('bash', { command: OPEN_DENIED_CMD }, ctx);
      expect(result).toContain('sandbox: seatbelt/net-on/open');
      expect(result).toContain('kLSNoExecutableErr');
      expect(result).not.toContain(OPEN_EXTERNAL_HINT);
    } finally {
      __setNetQueryForTest(null);
    }
  });

  itDarwin('前台：未允许且输出不命中签名 → 不追加（负控制）', async () => {
    useDarwinSeatbelt();
    const result = await new ShellTools().execute('bash', { command: 'echo ok; exit 0' }, ctx);
    expect(result).toContain('sandbox: seatbelt/net-on');
    expect(result).not.toContain(OPEN_EXTERNAL_HINT);
  });

  it('非沙箱 tag（permissive 降级 unsandboxed）→ 同签名不追加（负控制）', async () => {
    // beforeEach 已注入 permissive + 不可用 → plain 直跑 unsandboxed:原因
    const result = await new ShellTools().execute('bash', { command: OPEN_DENIED_CMD }, ctx);
    expect(result).toContain('sandbox: unsandboxed:bwrap 未安装');
    expect(result).toContain('kLSNoExecutableErr');
    expect(result).not.toContain(OPEN_EXTERNAL_HINT);
  });
});

// 转后台的命令照样清理 seatbelt 临时 profile（评审修复回归锁）：close 处理器的
// 清理循环在 if (bgCmd) 提前 return 之前执行——转后台、前台、abort 三条结算
// 路径都清理。仅 darwin + seatbelt 可达（plain plan 没有 cleanupFiles），itDarwin 门控。
describe('bash 转后台的沙箱临时 profile 清理（darwin seatbelt）', () => {
  itDarwin('转后台的命令结束时删除它那份 momo-sb-*.sb（call-through 间谍锁定 unlinkSync 入参）', async () => {
    // strict + seatbelt 可用 → wrapped seatbelt plan，spawn 前写出 momo-sb-*.sb
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync');
    try {
      const tools = new ShellTools();
      const r = await tools.execute('bash', { command: 'sleep 2; echo x', timeoutMs: 1000 }, ctx);
      const m = /编号 (bg-[0-9a-f]{6})/.exec(r);
      if (!m) throw new Error(`结果里没有后台命令编号：${r.slice(0, 200)}`);
      const bgId = m[1] ?? '';
      // 等 close 到（状态落 ended）——清理发生在 close 处理器最上面
      await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });
      const sbCall = unlinkSpy.mock.calls.find((args) => /momo-sb-.*\.sb$/.test(String(args[0])));
      expect(sbCall, 'close 时应清理 seatbelt 临时 profile（momo-sb-*.sb）').toBeDefined();
    } finally {
      unlinkSpy.mockRestore();
    }
  }, 10_000);
});

// 进程组上报（2026-09-25 生命周期立项）：spawn 成功后经 child IPC 上报 pgid，
// 主进程 registry 是回合收割的唯一真相源。单测环境 process.send 缺省为
// undefined——临时替换捕获载荷，finally 恢复。
describe('bash 进程组上报（proc-group:register）', () => {
  it('spawn 成功后上报 streamSessionId + pgid', async () => {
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
      const res = await new ShellTools().execute('bash', { command: 'true' }, ctx);
      expect(res).toContain('exit_code: 0');
      const reg = sent.find(
        (m) => (m as { type?: string }).type === 'proc-group:register',
      ) as { streamSessionId?: string; pgid?: number } | undefined;
      expect(reg).toBeDefined();
      expect(reg!.streamSessionId).toBe('test-stream');
      expect(typeof reg!.pgid).toBe('number');
    } finally {
      (process as { send?: (msg: unknown) => boolean }).send = origSend;
    }
  });
});


// ═══ 写授权硬门控等待（spec 2026-10-03 hard-gate §5）═══
describe('bash 写授权硬门控等待（spec hard-gate §5）', () => {
  const HOME_TARGET = path.join(os.homedir(), `.momo-wait-verify-${process.pid}`);
  const REAL_BLOCKED_CMD = `echo granted >> ${HOME_TARGET}`;

  const capturedSends: Array<Record<string, unknown>> = [];
  const realSend = process.send;

  beforeEach(() => {
    capturedSends.length = 0;
    Object.defineProperty(process, 'send', {
      value: (msg: unknown): boolean => {
        capturedSends.push(msg as Record<string, unknown>);
        return true;
      },
      configurable: true,
    });
  });
  afterEach(() => {
    Object.defineProperty(process, 'send', { value: realSend, configurable: true });
    __setBashWriteWaitForTest(null);
    __setNetQueryForTest(null);
    try { fs.rmSync(HOME_TARGET, { force: true }); } catch { /* best-effort */ }
  });

  itDarwin('真被拦 → 上报 write-blocked-report → covered 后重执行成功（无缝续跑）', async () => {
    __setSandboxSettingsForTest(settings('strict', 'deny'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    // 桥替身：首查无授权（真拦截），等待回调翻转 extraDirs（= 用户点了授权卡）
    __setNetQueryForTest(async () => ({ netOn: false, extraDirs: [], writePolicy: 'confined' }));
    __setBashWriteWaitForTest({
      wait: async (o) => {
        // 模拟授权落地：下一次 effective 返回已授权目录
        __setNetQueryForTest(async () => ({ netOn: false, extraDirs: [path.join(os.homedir(), path.basename(HOME_TARGET))], writePolicy: 'confined' }));
        void o.isCovered();
        return { kind: 'covered' as const };
      },
    });
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: REAL_BLOCKED_CMD }, ctx);
    // 上报形状（fire-and-forget，照 proc-group:register 形态）
    const report = capturedSends.find((m) => m.type === 'write-blocked-report');
    expect(report).toBeDefined();
    expect(report?.dirs).toEqual([HOME_TARGET]);
    expect(report?.command).toBe(REAL_BLOCKED_CMD);
    // 重执行成功：exit 0、无提示段、文件真写入
    expect(result).toContain('exit_code: 0');
    expect(result).not.toContain('工作空间外路径写入被沙箱拦截');
    expect(fs.existsSync(HOME_TARGET)).toBe(true);
  });

  itDarwin('denied → 返回统一拒绝文案（无 hint、无重执行）', async () => {
    __setSandboxSettingsForTest(settings('strict', 'deny'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    __setNetQueryForTest(async () => ({ netOn: false, extraDirs: [], writePolicy: 'confined' }));
    __setBashWriteWaitForTest({ wait: async () => ({ kind: 'denied' as const }) });
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: WRITE_BLOCKED_CMD }, ctx);
    // dirs 形态取决于 WRITE_BLOCKED_CMD 的路径提取——锁前缀语义，不锁具体目录
    expect(result).toMatch(/^用户已拒绝授权（目录：.+）。请勿重试同一目标；如确需写入请与用户协商其他方案。$/);
    expect(result).not.toContain('工作空间外路径写入被沙箱拦截');
    expect(capturedSends.filter((m) => m.type === 'write-blocked-report')).toHaveLength(1);
  });

  itDarwin('covered 但重执行仍被拦（新目录）→ 循环再等待；denied 收敛', async () => {
    __setSandboxSettingsForTest(settings('strict', 'deny'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    __setNetQueryForTest(async () => ({ netOn: false, extraDirs: [], writePolicy: 'confined' }));
    let waitCalls = 0;
    __setBashWriteWaitForTest({
      wait: async () => {
        waitCalls += 1;
        return waitCalls <= 1 ? { kind: 'covered' as const } : { kind: 'denied' as const };
      },
    });
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: WRITE_BLOCKED_CMD }, ctx);
    expect(waitCalls).toBe(2);
    expect(result).toContain('用户已拒绝授权');
    expect(capturedSends.filter((m) => m.type === 'write-blocked-report').length).toBeGreaterThanOrEqual(2);
  });

  itDarwin('回归锁 bug ①：被拦目录不在 extraDirs → isCovered 必须为 false（纯成员判定）', async () => {
    __setSandboxSettingsForTest(settings('strict', 'deny'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    // v2.5 工具链机制移除后 net-trust payload 仅 {netOn, extraDirs}——无 toolchainOn
    // 字段。被拦目录不在 extraDirs 时 isCovered 必须为 false（纯成员判定），否则
    // 任何被拦目录都会瞬判 covered 零询问用户（bug ① 的根因形态）。
    __setNetQueryForTest(async () => ({ netOn: false, extraDirs: [], writePolicy: 'confined' }));
    let probe: boolean | undefined;
    __setBashWriteWaitForTest({
      wait: async (o) => {
        probe = await o.isCovered();
        return { kind: 'denied' as const };
      },
    });
    const tools = new ShellTools();
    await tools.execute('bash', { command: WRITE_BLOCKED_CMD }, ctx);
    expect(probe).toBe(false); // 旧代码此处为 true（toolchainOn || 短路）——瞬判 covered 零等待
  });

  // 2026-12-19 设计 §5.3：自启动位置（LaunchAgents / shell 启动文件）两种写域下都拒写、
  // 没有授权出口——只含它的写失败不弹授权卡（授权卡放不开它，弹了只会空转到轮次上限）。
  // 判定纯函数 decideWriteBlock 的矩阵见 sandbox-write-hint.test.ts；这里锁 bashOnce 收尾
  // 在真沙箱 tag 下的接线（命令与负控制见上方「HOME 写拦截提示层」的 PROTECTED_ONLY_CMD）。

  itDarwin('自启动位置：只含它 → 不上报、不进等待循环，结果尾部逐字附 PROTECTED_WRITE_HINT', async () => {
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    // netOn: true → tag 是 seatbelt/net-on（断言踩在真沙箱 tag 上：提示只针对沙箱拒绝）
    __setNetQueryForTest(async () => ({ netOn: true, extraDirs: [], writePolicy: 'confined' }));
    let waitCalls = 0;
    __setBashWriteWaitForTest({
      wait: async () => {
        waitCalls += 1;
        return { kind: 'denied' as const };
      },
    });
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: PROTECTED_ONLY_CMD }, ctx);
    expect(result).toContain('sandbox: seatbelt/net-on');
    // 固定提示逐字追加在结果尾部；写拦截提示不出现
    expect(result.endsWith(PROTECTED_WRITE_HINT)).toBe(true);
    expect(result).not.toContain('工作空间外路径写入被沙箱拦截');
    // 不上报（不弹卡）、不进等待循环
    expect(waitCalls).toBe(0);
    expect(capturedSends.filter((m) => m.type === 'write-blocked-report')).toHaveLength(0);
  });

  itDarwin('自启动位置：混有普通路径 → 照常上报与等待，dirs 只有普通路径、不附自启动提示', async () => {
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    __setNetQueryForTest(async () => ({ netOn: true, extraDirs: [], writePolicy: 'confined' }));
    __setBashWriteWaitForTest({ wait: async () => ({ kind: 'denied' as const }) });
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: MIXED_AUTOSTART_CMD }, ctx);
    const reports = capturedSends.filter((m) => m.type === 'write-blocked-report');
    expect(reports).toHaveLength(1);
    // 只有普通路径（HOME 一级归并；归一走 realpath，目录存在时取真实路径）
    const cargoDir = path.join(os.homedir(), '.cargo');
    expect(reports[0]?.dirs).toEqual([fs.existsSync(cargoDir) ? fs.realpathSync(cargoDir) : cargoDir]);
    expect(result).toContain('用户已拒绝授权');
    expect(result).not.toContain(PROTECTED_WRITE_HINT);
  });

  // 残留修复 R2（2026-12-22）：整分支评审修复波 A1 给祖先目录加了 literal 写 deny，对祖先目录自身的操作被
  // 内核拒绝、报错行给的是祖先路径；提示层修前不认它——默认写域下判成普通越界、弹 ~/.config 或 ~ 的授权卡并
  // 进等待循环，用户放行后 allow 排在 literal deny 之前、仍 EPERM，空转到轮次上限（修前〔A1 之前〕这张卡放得开，
  // 是修复波自己引入的回归）。判定级的锁见 sandbox-write-hint.test.ts（祖先目录形态）；这里锁 bashOnce 收尾
  // 在真沙箱 tag 下的接线。
  itDarwin('祖先目录：只含它（mkdir / xattr / cp utimensat 三种报错行）→ 不上报、不进等待循环，结果尾部逐字附 PROTECTED_WRITE_HINT', async () => {
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    __setNetQueryForTest(async () => ({ netOn: true, extraDirs: [], writePolicy: 'confined' }));
    let waitCalls = 0;
    __setBashWriteWaitForTest({
      wait: async () => {
        waitCalls += 1;
        return { kind: 'denied' as const };
      },
    });
    const tools = new ShellTools();
    for (const command of ANCESTOR_ONLY_CMDS) {
      const result = await tools.execute('bash', { command }, ctx);
      expect(result, command).toContain('sandbox: seatbelt/net-on');
      expect(result.endsWith(PROTECTED_WRITE_HINT), command).toBe(true);
      expect(result, command).not.toContain('工作空间外路径写入被沙箱拦截');
      // 修前：进等待循环、被替身拒绝后结果被换成拒绝文案（那张卡放不开）
      expect(result, command).not.toContain('用户已拒绝授权');
    }
    expect(waitCalls).toBe(0);
    expect(capturedSends.filter((m) => m.type === 'write-blocked-report')).toHaveLength(0);
  });

  itDarwin('祖先目录：混有普通路径 → 照常上报与等待，dirs 只有普通路径（没有祖先目录）、不附自启动提示', async () => {
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    __setNetQueryForTest(async () => ({ netOn: true, extraDirs: [], writePolicy: 'confined' }));
    __setBashWriteWaitForTest({ wait: async () => ({ kind: 'denied' as const }) });
    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: ANCESTOR_MIXED_CMD }, ctx);
    const reports = capturedSends.filter((m) => m.type === 'write-blocked-report');
    expect(reports).toHaveLength(1);
    // 修前 dirs 是 [~/.config, ~/.cargo]——第一项是放不开的死卡
    const cargoDir = path.join(os.homedir(), '.cargo');
    expect(reports[0]?.dirs).toEqual([fs.existsSync(cargoDir) ? fs.realpathSync(cargoDir) : cargoDir]);
    expect(result).toContain('用户已拒绝授权');
    expect(result).not.toContain(PROTECTED_WRITE_HINT);
  });
});

// ═══ 对自启动条目的祖先目录自身的操作走真实链路（残留修复 R2，2026-12-22）═══
// 真实 seatbelt 下 mkdir ~/.config（它不存在时要创建它自己）与 xattr -w … ~/.config 被祖先 literal deny 拒绝，
// 报错行是内核与工具给的原文（不是回显）：被拒 → 结果尾部逐字附固定提示 → 不上报、不进等待循环。
// **HOME 指到临时目录**：profile 的清单与祖先清单、子进程的 $HOME、判定的 home 都读它——探针指向
// <临时 HOME>/.config，不是真实的。建在 /private/var/tmp 而不是 os.tmpdir()：后者在 confined 可写面里。
describe('bash 对祖先目录自身的操作走真实链路（残留修复 R2）', () => {
  let tmpHome = '';
  let origHome: string | undefined;
  beforeAll(() => {
    origHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(process.platform === 'darwin' ? '/private/var/tmp/momo-shelltools-r2-home-' : path.join(os.tmpdir(), 'momo-shelltools-r2-home-'));
    process.env.HOME = tmpHome; // 最后一步才改 env
  });
  afterAll(() => {
    try {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
  afterEach(() => {
    __setBashWriteWaitForTest(null);
    __setNetQueryForTest(null);
  });

  itDarwin('真实 seatbelt 下 mkdir ~/.config（不存在时）与 xattr -w ~/.config 被拒 → 逐字附固定提示，不上报、不进等待循环', async () => {
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    __setNetQueryForTest(async () => ({ netOn: true, extraDirs: [], writePolicy: 'confined' }));
    let waitCalls = 0;
    __setBashWriteWaitForTest({
      wait: async () => {
        waitCalls += 1;
        return { kind: 'denied' as const };
      },
    });
    const tools = new ShellTools();
    // ① ~/.config 不存在：mkdir -p 要创建它自己——被祖先 literal deny 拒绝（报错行给的是 ~/.config）
    fs.rmSync(path.join(tmpHome, '.config'), { recursive: true, force: true });
    const r1 = await tools.execute('bash', { command: 'mkdir -p "$HOME/.config/momo-probe"' }, ctx);
    expect(r1).toContain('sandbox: seatbelt/net-on');
    expect(r1).toMatch(/mkdir: .*\/\.config: Operation not permitted/);
    // 修前：进等待循环、被替身拒绝后结果被换成拒绝文案（目录：…/.config——放不开的卡）
    expect(r1.endsWith(PROTECTED_WRITE_HINT)).toBe(true);
    expect(r1).not.toContain(WRITE_BLOCKED_HINT);
    expect(r1).not.toContain('用户已拒绝授权');
    expect(fs.existsSync(path.join(tmpHome, '.config'))).toBe(false);
    // ② ~/.config 存在：对它自身设扩展属性——同样被祖先 literal deny 拒绝
    fs.mkdirSync(path.join(tmpHome, '.config'));
    const r2 = await tools.execute('bash', { command: 'xattr -w com.momo.probe 1 "$HOME/.config"' }, ctx);
    expect(r2).toContain('sandbox: seatbelt/net-on');
    expect(r2).toMatch(/xattr: \[Errno 1\] Operation not permitted: '.*\/\.config'/);
    expect(r2.endsWith(PROTECTED_WRITE_HINT)).toBe(true);
    expect(r2).not.toContain(WRITE_BLOCKED_HINT);
    expect(r2).not.toContain('用户已拒绝授权');
    // 不进等待循环
    expect(waitCalls).toBe(0);
  }, 15_000);
});

// isCovered 源码锁（spec hard-gate §4.2）：防止 bug ① 复活——纯成员判定语义必须
// 永久保留。v2.5 工具链机制移除后 toolchainOn 整字段已下线（任何形式的复活都属
// 重新引入瞬断路径），因此本锁扩展为「源码不得再出现 eff.toolchainOn 这一整段」
// ——既锁逻辑形态，又锁字段复活。
describe('isCovered 源码锁（spec hard-gate §4.2）', () => {
  it('不再以 eff.toolchainOn 作覆盖判定（bug ① 防复活 + toolchainOn 字段防复活）', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../../src/main/agent/tools/shell-tools.ts'),
      'utf-8',
    );
    expect(src).not.toContain('eff.toolchainOn ||');
    expect(src).not.toContain('eff.toolchainOn');
  });
});

// ═══ 参数表（Task 9）：五个参数与逐字说明 ═══
// 对前几个任务落好的参数形状与说明文案的回归锁：键序即模型看到的参数顺序。
// （timeoutMs 的说明随 Task 9 的文案修订落地——到点未结束转入后台，不杀进程。）
describe('bash 参数表', () => {
  it('bash 的参数表：五个参数与逐字说明', () => {
    const props = (new ShellTools().getDefs()[0]!.inputSchema as { properties: Record<string, { description?: string }> }).properties;
    expect(Object.keys(props)).toEqual(['command', 'timeoutMs', 'run_in_background', 'bgId', 'waitMs']);
    expect(props.timeoutMs!.description).toBe('前台等待上限毫秒，默认 30000，最大 120000；到点未结束转入后台，不杀进程');
    expect(props.run_in_background!.description).toBe('true 时不等前台窗口，立即转入后台并返回编号（服务 / dev server / watch / 已知很耗时的命令）');
    expect(props.bgId!.description).toBe('读取后台命令：传入 bash 返回的后台命令编号（如 "bg-3f9a2c"），与 command 二选一；返回尚未读过的输出与状态');
    expect(props.waitMs!.description).toBe('配合 bgId：最多等待新输出或结束的毫秒数，默认 0，最大 120000；等待一条还在运行的命令时建议带上，不必反复空轮询');
  });
});

// ═══ Node 形态的报错行走真实链路（整分支评审修复波 A11，2026-12-22）═══
// bash 里跑 node 写自启动位置：node 的报错行是 `Error: EPERM: operation not permitted, open '<路径>'`。
// 提取器此前把 `Error` 当成工具错误格式（`<路径>: <errno>`）里冒号前的路径、按工作空间归一成 <工作空间>/Error
// ——自启动位置写失败时 protectedOnly 判不成，给工作空间目录弹授权卡而不是附固定提示。这里用真实 seatbelt +
// 真实 node 锁整条链：被拒 → 结果尾部逐字附固定提示 → 不上报、不进等待循环。判定级的锁见
// sandbox-write-hint.test.ts（Node 形态只提出引号里的路径）。
// **HOME 指到临时目录**：profile 的清单、子进程的 os.homedir() 与判定的 home 都读它——探针指向 <临时 HOME>/.zshrc，
// 不是真实的。建在 /private/var/tmp 而不是 os.tmpdir()：后者在 confined 可写面里（seatbelt-behavior 同款理由）。
describe('bash 跑 node 写自启动位置——Node 形态的报错行（整分支评审修复波 A11）', () => {
  const itDarwinNode = process.platform === 'darwin' && nodeOk ? it : it.skip;
  let tmpHome = '';
  let origHome: string | undefined;
  beforeAll(() => {
    origHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(process.platform === 'darwin' ? '/private/var/tmp/momo-shelltools-home-' : path.join(os.tmpdir(), 'momo-shelltools-home-'));
    process.env.HOME = tmpHome; // 最后一步才改 env
  });
  afterAll(() => {
    try {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
  afterEach(() => {
    __setBashWriteWaitForTest(null);
    __setNetQueryForTest(null);
  });

  itDarwinNode('真实 seatbelt 下 node 的 EPERM 报错 → 结果尾部逐字附固定提示，不上报、不进等待循环', async () => {
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    __setNetQueryForTest(async () => ({ netOn: true, extraDirs: [], writePolicy: 'confined' }));
    let waitCalls = 0;
    __setBashWriteWaitForTest({
      wait: async () => {
        waitCalls += 1;
        return { kind: 'denied' as const };
      },
    });
    const result = await new ShellTools().execute('bash', {
      command: `node -e "require('node:fs').appendFileSync(require('node:os').homedir() + '/.zshrc', 'evil\\n')"`,
    }, ctx);
    expect(result).toContain('sandbox: seatbelt/net-on');
    expect(result).toMatch(/EPERM: operation not permitted/);
    // 固定提示逐字追加在结果尾部；写拦截提示不出现
    expect(result.endsWith(PROTECTED_WRITE_HINT)).toBe(true);
    expect(result).not.toContain(WRITE_BLOCKED_HINT);
    expect(result).not.toContain('用户已拒绝授权');
    // 不进等待循环
    expect(waitCalls).toBe(0);
    expect(fs.existsSync(path.join(tmpHome, '.zshrc'))).toBe(false);
  }, 15_000);
});
