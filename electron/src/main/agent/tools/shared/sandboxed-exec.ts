// electron/src/main/agent/tools/shared/sandboxed-exec.ts
//
// 受管沙箱执行器（spec 2026-11-03 §5.2）：resolveSandboxedSpawn 决策 + spawn
// 收集 + 超时/中止进程组强杀 + 输出截断。office-pro 插件 run_js 的唯一执行
// 通道；env 白名单基座之外的环境变量一律不传入子进程（对齐 shell-tools 纪律）。
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { resolveSandboxedSpawn } from '../../../sandbox';
import { mergePathEntries, resolveLoginShellPath } from '../../../sandbox/path-resolve';
import { decideWriteBlock, PROTECTED_WRITE_HINT } from '../sandbox-write-hint';
import { openHintFor } from '../sandbox-open-hint';

export interface SandboxedExecRequest {
  /** 完整 argv（argv[0]=可执行文件绝对路径） */
  argv: string[];
  /** 工作目录（须为 workspace 目录——沙箱 policy 的写授权基准） */
  cwd: string;
  /** 追加 env（如 ELECTRON_RUN_AS_NODE）；白名单基座之上合并 */
  env?: Record<string, string>;
  /** 毫秒；到点杀进程组并标记 timedOut */
  timeoutMs: number;
  /** stdout / stderr 各自的字节上限；超出丢弃后续并标注 truncated */
  maxOutputBytes: number;
  abortSignal?: AbortSignal;
}

export interface SandboxedExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  /** 沙箱形态 tag（seatbelt/net-off 等），调用方透传给 LLM 自诊 */
  spawnTag: string;
}

/** env 白名单基座：子进程仅可见这些继承变量 + 请求方显式追加项 */
const ENV_ALLOWLIST = [
  'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'USERPROFILE', 'APPDATA', 'TEMP',
  // ELECTRON_RUN_AS_NODE（2026-11-13 ABI 统一）：测试进程跑在 Electron 二进制下，
  // 子进程 spawn execPath（Electron）时须透传本变量保持 node 模式，否则启 GUI 挂起
  'ELECTRON_RUN_AS_NODE',
] as const;

function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    const v = process.env[key];
    if (typeof v === 'string' && v.length > 0) env[key] = v;
  }
  return env;
}

/** 杀进程组：POSIX kill(-pgid)（detached spawn 使 pid 即 pgid）；win 走 taskkill /T /F 杀树 */
function killTree(child: ChildProcess, isWin: boolean): void {
  if (typeof child.pid !== 'number') return;
  if (isWin) {
    void spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 进程已退出：no-op */ }
  }
}

export async function execSandboxed(req: SandboxedExecRequest): Promise<SandboxedExecResult> {
  const plan = resolveSandboxedSpawn(req.cwd, req.argv);
  if (plan.kind === 'blocked') throw new Error(plan.reason);
  const env: Record<string, string> = {
    ...baseEnv(),
    ...(plan.kind === 'wrapped' ? plan.envAdditions : {}),
    ...(req.env ?? {}),
  };
  // 工具链可见性（2026-11-04）：与 bash 通道（shell-tools.ts）同源——登录
  // shell PATH 并入白名单 PATH 的值（只增值、不加键），插件 run_js 子进程同样
  // 能看到 sdkman/homebrew 等工具链目录。解析每进程缓存一次（path-resolve）。
  if (env.PATH !== undefined) {
    env.PATH = mergePathEntries(env.PATH, await resolveLoginShellPath());
  }
  const isWin = process.platform === 'win32';
  const child = spawn(plan.shell, plan.args, {
    cwd: req.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !isWin, // POSIX 进程组长语义：kill(-pid) 杀全组
    windowsHide: true,
  });
  let stdout = Buffer.alloc(0);
  let stderr = Buffer.alloc(0);
  let truncated = false;
  let timedOut = false;
  let aborted = false;
  let settled = false;

  const cap = (chunk: Buffer, sink: 'out' | 'err'): void => {
    const cur = sink === 'out' ? stdout : stderr;
    if (cur.length >= req.maxOutputBytes) { truncated = true; return; }
    const room = req.maxOutputBytes - cur.length;
    const taken = chunk.length <= room ? chunk : chunk.subarray(0, room);
    if (taken.length < chunk.length) truncated = true;
    const next = Buffer.concat([cur, taken]);
    if (sink === 'out') stdout = next; else stderr = next;
  };
  child.stdout?.on('data', (c: Buffer) => cap(c, 'out'));
  child.stderr?.on('data', (c: Buffer) => cap(c, 'err'));

  return await new Promise<SandboxedExecResult>((resolve) => {
    const timer = setTimeout(() => { timedOut = true; killTree(child, isWin); }, req.timeoutMs);
    const onAbort = (): void => { aborted = true; killTree(child, isWin); };
    req.abortSignal?.addEventListener('abort', onAbort, { once: true });
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.abortSignal?.removeEventListener('abort', onAbort);
      for (const f of plan.kind === 'wrapped' ? plan.cleanupFiles : []) {
        try { fs.unlinkSync(f); } catch { /* 清理失败无碍 */ }
      }
      const stdoutText = stdout.toString('utf-8');
      const stderrText = stderr.toString('utf-8');
      // 自启动位置（2026-12-19 设计 §5.3 的行为要求覆盖本通道；2026-12-22 整分支评审 M8）：被拦路径
      // 只含自启动位置时不弹卡（本通道没有授权卡），在结果尾部附固定提示。判定与 bash 通道同一个
      // decideWriteBlock（不新增第二份）——非沙箱 tag 下不成立（EPERM 是真实权限）。提示落在 stderr
      // 字段尾部：结果形状不变，插件把它打印在「--- stderr ---」段里。
      // cwd 不传：本通道的 argv 不是 shell 命令，错误文本里的相对 token 没有「按工作空间归一」的语境——
      // 按既有规则跳过、只留绝对路径。（首次落地时还有第二个理由：Node 的报错行 `Error: EPERM: …` 会被
      // 提取器把 `Error` 当成相对路径、传 cwd 就多提一个 <cwd>/Error。整分支评审修复波 A11 起提取器不再
      // 这么认，那个理由已不成立；不传 cwd 的做法不变。）
      // 命令文本传空串（残留修复 R1，2026-12-22）：此前传 `argv.join(' ')`，而提取器有一道「命令参数兜底」
      // 会扫命令文本里的绝对路径 token——argv[0] 恒为可执行文件的绝对路径、脚本文本里还有 `'/.zshrc'`
      // 这类片段；脚本里只要出现 error / failed / cannot 这类词（console.error 是最常见的写法），整行被
      // 当成错误行，这些片段被当成「其余路径」，dirs 非空、protectedOnly 判不成——提示就被吃掉、只剩裸
      // EPERM（seatbelt 仍拦得住）。Node 的报错行自带引号里的绝对路径，命令文本兜底在这里只帮倒忙。
      const decision = decideWriteBlock(plan.tag, '', stderrText, stdoutText, undefined, os.homedir());
      const hintTail = decision.protectedOnly
        ? `${stderrText.length > 0 && !stderrText.endsWith('\n') ? '\n' : ''}${PROTECTED_WRITE_HINT}`
        : '';
      // 打开外部应用未获同意的固定提示（2026-12-24 设计 §5.7）：本通道没有申请入口，附只指向
      // 设置的变体（openHintFor 的 run_js）；与自启动位置提示同款落在 stderr 尾部，结果形状不变
      const openHint = openHintFor(plan.tag, stderrText, stdoutText, 'run_js');
      let stderrOut = `${stderrText}${hintTail}`;
      if (openHint !== null) {
        stderrOut = `${stderrOut}${stderrOut.length > 0 && !stderrOut.endsWith('\n') ? '\n' : ''}${openHint}`;
      }
      resolve({
        exitCode: code,
        stdout: stdoutText,
        stderr: stderrOut,
        timedOut, aborted, truncated,
        spawnTag: plan.tag,
      });
    };
    child.on('close', (code) => finish(code));
    child.on('error', () => finish(null));
  });
}
