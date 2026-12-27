// electron/src/main/agent/tools/shell-background.ts
//
// bash 工具的 spawn 预备与后台命令两端：
//   - prepareShellSpawn：bashOnce 开头那段（查有效网络态 → resolveShellSpawn →
//     构造环境变量 → 登录 shell PATH 合并），前台与显式后台共用；blocked 在
//     spawn 之前抛错（语义与抽出前逐字一致）。net 查询替身与本模块的环境变量
//     白名单随这段一并住在这里——它们只被这段消费；shell-tools.ts 以 re-export
//     保持既有 import 路径（避免 shell-tools ↔ shell-background 双向依赖）。
//   - spawnExplicitBackground：显式后台（run_in_background: true）——stdout /
//     stderr 直接写日志文件（文件描述符当 stdio，不经管道），spawn 后有
//     BG_HANDSHAKE_MS 的启动握手窗口：启动就退出且进程组为空按前台结果返回
//     （形态 A），否则登记后台命令、以形态 C 返回（设计 §6.3）。
//   - readBackground：后台命令的读取（形态 D）——「查表 → 上限 → 等待 → 记账 →
//     拼文本」。登记端在别处：到点转后台在 shell-tools.ts（超时路径），显式
//     后台在上面。显式后台没有管道，「已结束」只能在读取时判（探进程组）。
//
// 读取契约（background-output.ts）：「有没有新输出」一律问 BgStream.hasUnread()，
// 不拿「读出来是空串」当没有未读；readNew 的 maxChars 必须 ≥ 2（本模块用
// OUTPUT_LIMITS.bash_stdout / bash_stderr，均 10240）。等待期间的 abort 抛
// AbortError（与 bashOnce 现有 abort 路径同形），其余情况返回文本、不抛错。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import type { ToolContext } from './types';
import type { PermissionPathAllow, PermissionPathTarget } from '../../sandbox/permissions/types';
import {
  classifySandboxDenial,
  hasSandboxDenialOutput,
} from '../../sandbox/permissions/denial-classifier';
import type { SandboxDenial } from '../../sandbox/permissions/denial-classifier';
import type { BgReadChunk } from './background-output';
import { createFileTail, readFileHead } from './background-output';
import { OUTPUT_LIMITS } from './shared/output-truncate';
import { resolveShellSpawn, type SpawnPlan } from '../../sandbox';
import { mergePathEntries, resolveLoginShellPath } from '../../sandbox/path-resolve';
import { buildKillTreeArgs } from '../../sandbox/windows';
import {
  requestEffectiveNetwork,
  type EffectiveNetworkDecision,
} from './net-trust-bridge';
import { hintForDenial, hardHintFor } from './sandbox-write-hint';
export { __setPermissionRequesterForTest, __resetPermissionBridgeForTest } from './permission-bridge';
import { openHintFor } from './sandbox-open-hint';
import {
  bgReadLimitReached,
  bgStatusLabel,
  findBgCommand,
  newBgId,
  bgLogDir,
  groupAlive,
  registerBgCommand,
  BG_EMPTY_WAIT_HINT_AFTER,
  BG_DETECT_WINDOW_CHARS,
  BG_HANDSHAKE_MS,
  BG_READ_COUNT_MAX,
  BG_WAIT_BUDGET_MS,
  type BgCommand,
} from './background-tasks';
import { reportProcGroupRegister, reportProcGroupExit } from './proc-group-report';

// ---- effective 桥替身与沙箱环境变量（原 shell-tools.ts；prepareShellSpawn 的依赖）----

/** 测试钩子：effective 桥替身（非 fork 环境桥不可达——IPC 边界替身非实现替身） */
type NetQueryFn = typeof requestEffectiveNetwork;
let netQueryOverride: NetQueryFn | null = null;

/** 测试钩子：换 effective 桥替身（shell-tools.ts re-export 保持既有 import 路径） */
export function __setNetQueryForTest(fn: NetQueryFn | null): void {
  netQueryOverride = fn;
}

/** 现解析 effective 桥（替身优先）——每轮调用点现取，等待回调里可能翻转替身 */
export function netQuery(): NetQueryFn {
  return netQueryOverride ?? requestEffectiveNetwork;
}

/**
 * posix 白名单（v2.4 原清单，**大小写敏感**比对——语义不许变）。
 * 进程运行必需的 PATH/HOME/USER/... 与本地化相关变量。
 */
const POSIX_ALLOWED_ENV = new Set([
  'PATH', 'HOME', 'USER', 'USERPROFILE',
  'LANG', 'LC_ALL', 'LC_CTYPE',
  'SHELL', 'TERM',
  'TMPDIR', 'TMP', 'TEMP',
  'SYSTEMROOT', 'WINDIR',
]);

/**
 * win32 白名单（spec 2026-11-02 §5.1）。Windows 环境变量名大小写不敏感，
 * 实际环境里是 `Path` / `SystemRoot`——旧实现按大写比对等于把 PATH 整条丢掉，
 * 子进程解析不到 node / python / npm / git。`PATHEXT` 是 PowerShell 解析外部
 * 程序的必需项，旧清单同样缺失。
 */
const WIN32_ALLOWED_ENV: readonly string[] = [
  'Path', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'WINDIR', 'ComSpec', 'TEMP', 'TMP',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME',
  'PSModulePath', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles',
  'ProgramFiles(x86)', 'PUBLIC', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
];

/** win32 白名单的小写形态（比对用；复制时保留输入环境里的原始大小写） */
const WIN32_ALLOWED_ENV_LOWER = new Set(WIN32_ALLOWED_ENV.map((k) => k.toLowerCase()));

/**
 * win32 固定注入：控制台代码页无关的 UTF-8 输出（Python 默认按 locale 写 cp936
 * 字节 → 按 UTF-8 解码即乱码）。属工具行为设定，非用户可见配置。
 * Object.freeze：模块级常量被多个子进程 spawn 复用，冻结防误改（改一处即全平台污染）。
 */
const WIN32_FIXED_ENV: NodeJS.ProcessEnv = Object.freeze({
  PYTHONUTF8: '1',
  PYTHONIOENCODING: 'utf-8',
});

/**
 * 构造沙箱环境变量。白名单外的一律不传入子进程——这是
 * 「LLM 看不到主机 API key/token」的核心防线。
 *
 * posix 与 win32 用两份清单：posix 保持大小写敏感（逐字不变），win32 大小写
 * 不敏感且额外注入 UTF-8 变量。两分支末尾都注入 WORKSPACE_DIR（让脚本感知
 * 沙箱根）+ MOMO_STUDIO_AGENT（标记来源）。
 *
 * @param env 源环境，缺省 process.env（测试注入用）
 * @param platform 目标平台，缺省 process.platform（测试注入用）
 */
export function buildSandboxEnv(
  ctx: ToolContext,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  if (platform === 'win32') {
    for (const key of Object.keys(env)) {
      // 大小写不敏感命中；键名按输入的原始大小写复制（Path 仍是 Path）
      if (WIN32_ALLOWED_ENV_LOWER.has(key.toLowerCase())) out[key] = env[key];
    }
    Object.assign(out, WIN32_FIXED_ENV);
  } else {
    for (const key of Object.keys(env)) {
      if (POSIX_ALLOWED_ENV.has(key)) out[key] = env[key];
    }
  }
  out.WORKSPACE_DIR = ctx.workspaceDir;
  out.MOMO_STUDIO_AGENT = '1';
  return out;
}

// ---- spawn 预备与杀进程组（前台 bashOnce 与显式后台共用）----

/** prepareShellSpawn 的产物 plan：blocked 已在函数内抛错，返回的是可 spawn 的 wrapped / plain 两态 */
type SpawnablePlan = Exclude<SpawnPlan, { kind: 'blocked' }>;

/**
 * bashOnce 开头那段（原样搬自 shell-tools.ts）：查有效网络态 → resolveShellSpawn
 * → 构造环境变量 → 登录 shell PATH 合并。blocked 的抛错语义不变（错误信息含
 * 安装指引，由调用方转成 tool result 反馈给 LLM 自行处理）。
 */
export async function prepareShellSpawn(
  command: string,
  ctx: ToolContext,
  onceAllows?: PermissionPathAllow[],
): Promise<{ plan: SpawnablePlan; env: NodeJS.ProcessEnv; writeScope: 'confined' | 'full-disk' }> {
  const queryNet = netQuery();
  // v2.4.x 网络态查询（2026-09-13 修订 B 双态化）：spawn 前经 IPC 桥问主进程
  // 有效策略 netOn = (networkPolicy === 'allow')——设置读取在主进程 DB 单例，
  // 子进程不可见。桥不可用（非 fork 环境直跑单测 / 主进程超时）回退
  // resolveShellSpawn 的设置双态推导，bash 主路径绝不因查询故障挂死。
  let net: EffectiveNetworkDecision | null = null;
  try {
    // spawn 前这一次 effective 查询允许消耗「只这一次」打开外部应用租约
    net = await queryNet(ctx.streamSessionId, ctx.workspaceId, { consumeOpenOnce: true });
  } catch {
    net = null;
  }
  // 一次性 allow（权限桥 allow 返回的 allows）合并进 protectedAllowPaths：渲染在
  // 受保护配置 deny 之后、硬边界之前；与底层 effective 的列表去重合并，仅本次 spawn 生效。
  const mergedAllows: PermissionPathAllow[] = [];
  for (const item of [...(net?.protectedAllowPaths ?? []), ...(onceAllows ?? [])]) {
    if (!mergedAllows.some((old) => old.path === item.path && old.match === item.match)) mergedAllows.push(item);
  }
  const protectedAllowPaths = mergedAllows.length > 0 ? mergedAllows : undefined;
  // v2.4：OS 沙箱接入（spec §5.2）——三态决策替换平台硬编码。
  // blocked（strict 且沙箱不可用）必须在 spawn 之前抛错：
  // 错误信息含安装指引，由调用方转成 tool result 反馈给 LLM 自行处理。
  const plan = resolveShellSpawn(
    ctx.workspaceDir,
    command,
    net === null ? {
      // 桥故障（非 fork 环境 / 超时）：开放外部应用一律关（宁可打不开，不可默认放行，
      // 2026-12-24 设计 §5.3）——显式给 false 压过 settings 的 always 推导；网络与写域
      // 不传，照旧由 resolveShellSpawn 读设置推导。一次性 allow 仍透传（权限桥同进程可达）。
      openExternal: false,
      ...(protectedAllowPaths === undefined ? {} : { protectedAllowPaths }),
    } : {
      networkEnabled: net.netOn,
      // 动态授权目录（extraDirs，两层合成）——授权卡放行后下一次 spawn 立即生效
      extraDirs: net.extraDirs,
      // 写域过桥（spec 2026-11-05 §5.5）：与 networkEnabled 同构——子进程不可见
      // settings DB，有效写域经桥显式传入
      writeScope: net.writePolicy,
      // 打开外部应用过桥（2026-12-24 设计 §5.3）：主进程有效态单点判定后显式传入
      openExternal: net.openExternal === true,
      protectedAllowPaths,
      grantWriteAllowPaths: net.grantWriteAllowPaths,
      workspaceProtectedPaths: net.workspaceProtectedPaths,
      ruleWriteAllowPaths: net.ruleWriteAllowPaths,
      ruleWriteDenyPaths: net.ruleWriteDenyPaths,
    },
  );
  if (plan.kind === 'blocked') throw new Error(plan.reason);
  const writeScope: 'confined' | 'full-disk' = net?.writePolicy ?? (/\/fdw(?:\/|$)/.test(plan.tag) ? 'full-disk' : 'confined');
  // wrapped 模式叠加沙箱 env 增量（npm/pip 缓存重定向到 tmp，写剖面自洽）
  const env = { ...buildSandboxEnv(ctx), ...(plan.kind === 'wrapped' ? plan.envAdditions : {}) };
  // 工具链可见性（2026-11-04）：GUI 启动的最小 PATH 看不见 ~/.sdkman、
  // /opt/homebrew 等登录 shell 工具链目录——spawn 前把登录 shell PATH 合并进
  // 白名单 PATH 的值（只增值、不加键；win32 无登录 shell 语义，解析原样返回
  // 使合并为 no-op）。解析每进程缓存一次（path-resolve），首条 bash 命令至多
  // 多付一次探测延迟，后续调用零开销。
  if (env.PATH !== undefined) {
    env.PATH = mergePathEntries(env.PATH, await resolveLoginShellPath());
  }
  return { plan, env, writeScope };
}

/** 杀整个进程组（bash + 所有子进程）。SIGKILL 不可被捕获/忽略。（原 shell-tools.ts；bashOnce 与显式后台共用） */
export function killProcessGroup(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    // Windows：taskkill 树杀（process.kill(-pid) 在 win32 会抛 EINVAL）
    spawn('taskkill', buildKillTreeArgs(child.pid), { stdio: 'ignore' });
    return;
  }
  // detached 模式下 child.pid 就是 pgid；process.kill(-pid) 给全组发 SIGKILL。
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // 进程组杀失败（已退出/权限），降级杀 child 自身
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
  }
}

/** killProcessGroupSync 的可注入依赖（测试 Windows 分支与边界行为用；生产缺省走真实系统调用） */
export interface KillProcessGroupSyncDeps {
  platform?: NodeJS.Platform;
  spawnSyncFn?: typeof spawnSync;
  killFn?: typeof process.kill;
}

/**
 * 同步杀整个进程组（runtime 子进程 IPC disconnect 收尾用，设计 D11）：
 * 收尾路径紧接着调用 process.exit(0)，异步 spawn 无法保证在退出前完成。
 * - 非正整数 pid 直接返回；
 * - Windows：同步执行 taskkill /PID <pid> /T /F（隐藏窗口，带 timeoutMs 上限）；
 * - POSIX：优先 kill(-pid, 'SIGKILL') 杀整组，失败时降级杀单进程 pid。
 */
export function killProcessGroupSync(
  pid: number,
  timeoutMs: number,
  deps?: KillProcessGroupSyncDeps,
): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const platform = deps?.platform ?? process.platform;
  if (platform === 'win32') {
    const runSync = deps?.spawnSyncFn ?? spawnSync;
    try {
      runSync('taskkill', buildKillTreeArgs(pid), {
        stdio: 'ignore',
        windowsHide: true,
        timeout: Number.isFinite(timeoutMs) ? Math.max(1, timeoutMs) : 1,
      });
    } catch {
      // taskkill 失败或目标已退出，收尾路径静默忽略
    }
    return;
  }
  const kill = deps?.killFn ?? process.kill;
  try {
    kill(-pid, 'SIGKILL');
  } catch {
    try {
      kill(pid, 'SIGKILL');
    } catch {
      // 已退出
    }
  }
}

// ---- 显式后台与读取 ----

/** bash 一次执行（前台或形态 B 结算）的结果：text 给模型；blocked/dirs 为旧夹具兼容字段 */
export type BashDenialKind = 'none' | 'approvable' | 'hard' | 'not-write';
export interface BashRunResult {
  text: string;
  /** = denial === 'approvable'（兼容旧夹具） */
  blocked: boolean;
  /** = targets.map(t => t.canonical)（兼容旧夹具） */
  dirs: string[];
  denial: BashDenialKind;
  targets: PermissionPathTarget[];
}

/** SandboxDenial → BashRunResult 的 denial 判别值 */
function toBashDenialKind(denial: SandboxDenial): BashDenialKind {
  switch (denial.kind) {
    case 'approvable':
      return 'approvable';
    case 'hard-forbidden':
      return 'hard';
    case 'not-write':
      return 'not-write';
    case 'none':
      return 'none';
  }
}

/**
 * bash 收尾与读取门控共用的分类入口：把 plan.tag / 写域 / 命令 / 输出 / 上下文交给
 * 单一分类器 denial-classifier，产出兼容字段与固定提示（approvable 等待审批 / hard
 * 硬边界提示 / 写拒绝无目标固定说明 / not-write 无提示）。
 */
export function classifyBashDenial(
  tag: string,
  writeScope: 'confined' | 'full-disk' | 'read-only',
  command: string,
  stderr: string,
  stdout: string,
  ctx: ToolContext,
): { denial: BashDenialKind; targets: PermissionPathTarget[]; hint: string | null; classified: SandboxDenial } {
  const classified = classifySandboxDenial({
    tag,
    command,
    stderr,
    stdout,
    cwd: ctx.workspaceDir,
    home: os.homedir(),
    workspaceDir: ctx.workspaceDir,
    writeScope,
  });
  const signatureMatched = hasSandboxDenialOutput(tag, stderr, stdout);
  return {
    denial: toBashDenialKind(classified),
    targets: classified.kind === 'approvable' ? classified.targets : [],
    hint: hintForDenial(classified, signatureMatched),
    classified,
  };
}

/** 从 tag 推导写域（后台命令登记时只带 tag；/fdw 即 full-disk） */
function writeScopeFromTag(tag: string): 'confined' | 'full-disk' {
  return /\/fdw(?:\/|$)/.test(tag) ? 'full-disk' : 'confined';
}

/** 从 denied 结果拼 bash 语义（旧夹具兼容字段齐备） */
function denialResult(
  text: string,
  denial: BashDenialKind,
  targets: PermissionPathTarget[],
): BashRunResult {
  return {
    text,
    blocked: denial === 'approvable',
    dirs: targets.map((target) => target.canonical),
    denial,
    targets,
  };
}

/** 等待轮询间隔（毫秒）：新输出 / 结束 / abort 的探测节奏 */
const BG_READ_POLL_MS = 50;

/** 日志目录独占创建的换号重试上限：编号是随机 hex，撞上历史遗留同名旧目录
 *（概率极低）会把新命令的输出写进还在被写的旧目录——EEXIST 就换号重来 */
const BG_LOG_DIR_MKDIR_MAX_ATTEMPTS = 5;

/** 空等提示（emptyWaitStreak 计满阈值的那次读取追加在文本末尾） */
const EMPTY_WAIT_HINT =
  '它可能是不会自行结束的服务；如果你是在等它结束，请不要再等——继续后面的工作，回合结束时它会回收，要留到后续回合就 process_keep 保留。';

/** 运行中读到写拒绝签名的提示（设计 §6.4 逐字，追加在该次读取文本的末尾）：
 * R6 只在命令结束时做门控——运行中途命中就得杀掉正在跑的进程再重跑，而签名字符串
 * 匹配会误报，所以运行中的读取只提示、不置检查标记、不上报、不杀进程。 */
const BG_RUNNING_WRITE_HINT =
  '（输出里有写拒绝的字样。这条命令还在运行，没有自动发起授权；如果它确实因为写不进去而出错，请与用户协商授权目录）';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 显式后台（run_in_background: true）：日志落文件 + 握手窗口。
 * 启动就退出且进程组为空 → 形态 A（读日志头部、做写拦截检测、不登记后台命令、
 * 删日志目录）；否则登记后台命令、以形态 C 返回（窗口内就退出但进程组里还有
 * 成员时括号里多一句）。结果交给 execute 的写拦截等待循环（与前台同一条路）。
 * restartOf：写拦截放行后的重执行传入原命令编号——形态 C 的括号一段以
 * 「已获得授权并重新启动（原编号 …）。」开头（重执行另拿新编号、新日志目录）。
 */
export async function spawnExplicitBackground(command: string, ctx: ToolContext, restartOf?: string, onceAllows?: PermissionPathAllow[]): Promise<BashRunResult> {
  const { plan, env, writeScope } = await prepareShellSpawn(command, ctx, onceAllows);
  const isWin = process.platform === 'win32';

  // 日志目录独占创建：编号先于登记生成（newBgId 单点生成、随登记透传——设计
  // §6.1「编号单点生成、沿线透传」，目录名与编号是同一个）。mkdirSync 不带
  // recursive（根目录 resolveBashBgDir() 已保证存在），抛 EEXIST 就换一个编号
  // 重来。
  let dir = '';
  let bgId = '';
  for (let attempt = 0; attempt < BG_LOG_DIR_MKDIR_MAX_ATTEMPTS; attempt += 1) {
    bgId = newBgId();
    dir = bgLogDir(bgId);
    try {
      // 日志是 agent 启动的服务的完整输出，可能带连接串 / 令牌——目录只给本用户进出。
      // （Windows 忽略 mode：权限由 ACL 决定，这里不另行处理）
      fs.mkdirSync(dir, { mode: 0o700 });
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' || attempt === BG_LOG_DIR_MKDIR_MAX_ATTEMPTS - 1) throw err;
    }
  }
  // 日志目录删除兜底：脱离进程组的进程（脚本自己 setsid 守护化）或 Windows 上的
  // 子进程仍握着 out.log / err.log 时删除会失败（ENOTEMPTY / EBUSY）——写一行
  // warn 不抛，本次的文本结果 / AbortError 照常交付（disposeBgCommands 同款兜底）
  const removeLogDir = (): void => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[bash 后台] 清理日志目录失败：${dir}（${reason}）\n`);
    }
  };
  // seatbelt 临时 profile 只清理一次（close 与 error 都可能触发清理，double 调用无害
  // 但要明确）；定义在 spawn 之前——spawn 同步抛错的结算路径没有 close 事件，就地清
  let profileCleaned = false;
  const cleanProfileFiles = (): void => {
    if (profileCleaned) return;
    profileCleaned = true;
    // wrapped 模式清理临时 profile 文件（darwin seatbelt .sb 等）——best-effort。
    // 显式后台的进程多半在调用返回之后才结束：每条结算路径（形态 A / 登记后
    // 结束 / abort / spawn 失败）都要清掉这份文件。
    for (const f of plan.kind === 'wrapped' ? plan.cleanupFiles : []) {
      try { fs.unlinkSync(f); } catch { /* best-effort */ }
    }
  };
  const outPath = path.join(dir, 'out.log');
  const errPath = path.join(dir, 'err.log');
  // 两个日志文件以追加模式打开，把文件描述符当 stdio 传给子进程（设计 §6.3）：
  // 不建管道，child.stdout / child.stderr 是 null；spawn 之后父进程把自己的 fd 关掉。
  // 权限 0o600：日志可能带敏感输出，只给本用户读写（Windows 忽略 mode）。
  // 第二个 openSync 抛错时把已开的第一个 fd 关掉、空目录删掉——运行时子进程常驻，
  // fd 泄漏会累积。
  const outFd = fs.openSync(outPath, 'a', 0o600);
  let errFd: number;
  try {
    errFd = fs.openSync(errPath, 'a', 0o600);
  } catch (err) {
    try { fs.closeSync(outFd); } catch { /* 已关闭 */ }
    removeLogDir();
    // profile 在 resolveShellSpawn 里已经写出（此时已落盘）——errFd 失败没有 close
    // 事件，就地清掉，与 spawn 同步抛错路径同口径
    cleanProfileFiles();
    throw err;
  }
  const spawnCalledAt = Date.now();
  let child: ChildProcess;
  try {
    child = spawn(plan.shell, plan.args, {
      cwd: ctx.workspaceDir,
      env,
      stdio: ['ignore', outFd, errFd],
      // POSIX：detached 使 bash 成为进程组长，kill(-pid) 杀全组（与前台同一语义）。
      // win32 无进程组语义：detached=false + 杀树走 taskkill /T /F（spec §5.5）。
      detached: !isWin,
      windowsHide: true,
    });
  } catch (err) {
    // spawn 本身抛错（参数非法等）：关掉自己的 fd、删掉空目录、清掉已写出的
    // seatbelt 临时 profile（close 事件不会到），照前台抛错路径走
    try { fs.closeSync(outFd); fs.closeSync(errFd); } catch { /* 已关闭 */ }
    removeLogDir();
    cleanProfileFiles();
    throw err;
  }
  fs.closeSync(outFd);
  fs.closeSync(errFd);

  // 进程组登记（与前台 bashOnce 同形态；附带调用与返回时刻）：pgid 经 child IPC
  // 上报主进程——回合收尾（finalizeActiveTask）由主进程统一收割。非 fork 环境
  // 静默 no-op。POSIX 下 detached spawn 的 child.pid 即 pgid。
  if (child.pid !== undefined) {
    reportProcGroupRegister(ctx.streamSessionId, child.pid, spawnCalledAt);
  }

  // 运行态（登记前的观察窗口内用局部变量记账，登记后同步进命令对象）
  let exited = false;
  let exitCode: number | null = null;
  let spawnErrorMsg: string | null = null;
  let bgCmd: BgCommand | null = null;
  // 把退出事实同步进已登记的命令对象（登记后的 exit / 窗口到点与退出同刻的
  // 竞态都走这里收口；bash 先退、子进程还在时状态停 shell-exited）。
  // 只在真的退出过（exited）才动状态——窗口到点路径的命令还在跑
  const applyExit = (): void => {
    if (!bgCmd || !exited) return;
    bgCmd.exitCode = exitCode;
    if (bgCmd.status === 'running') bgCmd.status = 'shell-exited';
  };

  child.on('exit', (code) => {
    if (child.pid !== undefined) reportProcGroupExit(ctx.streamSessionId, child.pid);
    exited = true;
    exitCode = code;
    applyExit();
  });

  // 外部 abort：握手窗口内点停止也要杀得掉；已登记的命令状态落成 ended。
  // 在途读取抛 AbortError 由 readBackground 的等待循环负责（bashOnce 同形）。
  let aborted = false;
  const onAbort = (): void => {
    aborted = true;
    killProcessGroup(child);
    if (bgCmd) {
      bgCmd.status = 'ended';
      bgCmd.endedAt = Date.now();
    }
  };
  if (ctx.abortSignal) {
    if (ctx.abortSignal.aborted) onAbort();
    else ctx.abortSignal.addEventListener('abort', onAbort, { once: true });
  }

  // 启动进程一退出 close 就到（stdio 是文件描述符，不经过子进程的存活期）——
  // profile 清理挂在这里。abort 监听是否摘掉要看进程组：启动脚本拉起的服务
  // 还在跑（R14 场景）时保留监听（once: true，信号随回合失效），用户停止才能
  // 立即杀整组（R11）；组空或还没退出过才摘
  child.on('close', () => {
    cleanProfileFiles();
    if (!(exited && child.pid !== undefined && groupAlive(child.pid))) {
      if (ctx.abortSignal) ctx.abortSignal.removeEventListener('abort', onAbort);
    }
  });

  // spawn 失败（如 shell 不存在）：error 后 close 可能不来，就地清理 profile；
  // 已登记（罕见：error 晚到）只落状态，否则把错误文本交给握手窗口结算
  child.on('error', (err) => {
    cleanProfileFiles();
    if (ctx.abortSignal) ctx.abortSignal.removeEventListener('abort', onAbort);
    if (bgCmd) {
      bgCmd.status = 'ended';
      bgCmd.endedAt = Date.now();
      return;
    }
    spawnErrorMsg = err.message;
  });

  // 启动握手窗口：最多等 BG_HANDSHAKE_MS，期间启动进程退出就提前结束窗口
  const exitOrError = new Promise<'exit' | 'error'>((resolve) => {
    child.once('exit', () => resolve('exit'));
    child.once('error', () => resolve('error'));
  });
  const outcome = await Promise.race([
    exitOrError,
    sleep(BG_HANDSHAKE_MS).then(() => 'timeout' as const),
  ]);

  // 窗口内点停止（或点停止与窗口到点同刻）：进程组已杀、无编号可交付——
  // 与前台 abort 同形抛 AbortError（chat loop 据此跳出整个循环）
  if (aborted) {
    cleanProfileFiles();
    removeLogDir();
    const e = new Error('bash 被中断');
    e.name = 'AbortError';
    throw e;
  }

  if (outcome === 'error') {
    // spawn 失败：照 bashOnce 的 error 路径结算成说明文本，不登记后台命令，
    // 日志目录用不上——删掉
    removeLogDir();
    return denialResult(`shell 启动失败: ${spawnErrorMsg ?? '未知错误'}`, 'none', []);
  }

  // 窗口内启动进程退出：探进程组（win32 探不了进程组，groupAlive 恒 false →
  // 按组空处理——设计 §9：启动进程在窗口内退出就按形态 A 返回）
  const groupAliveAfterExit = child.pid !== undefined && groupAlive(child.pid);

  const outHead = readFileHead(outPath, OUTPUT_LIMITS.bash_stdout);
  const errHead = readFileHead(errPath, OUTPUT_LIMITS.bash_stderr);
  const truncated = outHead.truncated || errHead.truncated;

  if (exited && !groupAliveAfterExit) {
    // 形态 A：启动就失败 / 秒退——读日志头部、做写拦截检测、不登记后台命令、
    // 删掉日志目录（检测与拼装照 bashOnce 的 close 守卫体）
    const stdout = outHead.text;
    const stderr = errHead.text;
    const parts: string[] = [`exit_code: ${exitCode ?? 'null'}`, `sandbox: ${plan.tag}`];
    if (stdout) parts.push(`stdout:\n${stdout}${truncated ? '\n…(stdout 已截断)' : ''}`);
    if (stderr) parts.push(`stderr:\n${stderr}${truncated ? '\n…(stderr 已截断)' : ''}`);
    if (!stdout && !stderr && exitCode === 0) parts.push('(无输出)');
    // 沙箱拒绝分类（单一分类器）：approvable → 等待审批提示并由 execute 外层走权限桥；
    // hard → 硬边界固定提示不弹卡；写拒绝无目标 → 固定说明；D1 非写拒绝 → 原样输出。
    const { denial, targets, hint } = classifyBashDenial(plan.tag, writeScope, command, stderr, stdout, ctx);
    if (hint !== null) parts.push(hint);
    // 打开外部应用未获同意的固定提示（2026-12-24 设计 §5.7）：与 bashOnce 的 close 守卫体
    // 同一换法——未允许 + 命中系统拒绝签名时追加在结果末尾（判定单点见 sandbox-open-hint）
    const openHint = openHintFor(plan.tag, stderr, stdout, 'bash');
    if (openHint !== null) parts.push(openHint);
    removeLogDir();
    return denialResult(parts.join('\n\n'), denial, targets);
  }

  // 形态 C：登记后台命令并返回编号与日志路径。不做写拦截检测——命令还在跑
  //（窗口到点分支），或已在读取时判（启动命令已退出、子进程还在）。
  const cmd = registerBgCommand({
    streamSessionId: ctx.streamSessionId,
    command,
    mode: 'explicit',
    timeoutMs: 30000,
    pgid: child.pid ?? null,
    sandboxTag: plan.tag,
    out: createFileTail(outPath),
    err: createFileTail(errPath),
    logDir: dir,
    bgId, // 目录已按它独占创建（见上）；登记用它，编号沿线透传
  });
  bgCmd = cmd;
  // 窗口到点与退出事件同刻的竞态收口：登记前已退出就把状态落成 shell-exited
  applyExit();
  // 窗口内已交付的输出（形态 C 的 stdout / stderr 段）把 FileTail 的游标推过去，
  // 后续读取不再重复交付
  cmd.out.readNew(OUTPUT_LIMITS.bash_stdout);
  cmd.err.readNew(OUTPUT_LIMITS.bash_stderr);

  const exitSentence = exited
    ? `启动命令已退出（exit_code: ${exitCode ?? 'null'}），其子进程仍在运行。`
    : '';
  const restartedPrefix = restartOf === undefined ? '' : `已获得授权并重新启动（原编号 ${restartOf}）。`;
  const parts = [
    'exit_code: null',
    `sandbox: ${plan.tag}`,
    `(${restartedPrefix}已在后台启动；编号 ${cmd.bgId}；输出持续写入日志 ${outPath} 与 ${errPath}。${exitSentence}它只在本回合内有效，回合结束时回收——要留到后续回合的服务用 process_keep 保留。用 bash 传 bgId:"${cmd.bgId}" 读取输出与退出状态)`,
  ];
  if (outHead.text) parts.push(`stdout:\n${outHead.text}${truncated ? '\n…(stdout 已截断)' : ''}`);
  if (errHead.text) parts.push(`stderr:\n${errHead.text}${truncated ? '\n…(stderr 已截断)' : ''}`);
  return denialResult(parts.join('\n\n'), 'none', []);
}

/**
 * 读取门控的产物（2026-12-22 整分支评审 M1）：
 *   - replace：以 text 作为这次读取的结果——写授权循环的收敛文案（拒绝 / 超时）或放行后重启命令的结果；
 *   - append：形态 D 文本照常交付，只在末尾追加 text——自启动位置的固定提示。设计 §5.3 的行为要求是
 *     「结果末尾附一句固定提示」；整次替换会把这次读取已消费的输出段吞掉（到点转后台的内存尾缓冲
 *     没有落盘日志，对模型只此一次可见），最典型的触发场景正是「安装脚本跑到最后往 rc 文件追加」。
 */
export type BgReadGateOutcome = { kind: 'replace'; text: string } | { kind: 'append'; text: string };

/**
 * 读取一条后台命令：形态 D 的文本。
 * 编号不存在、到读取上限都是说明文本（不抛）；只有等待期间的 abort 抛 AbortError。
 * gate：命令已结束、且累计输出（最近 64KB）命中写拦截签名时调用（设计 §6.5 第 3 处
 * 检测时机）；返回 null = 这次读取照常；replace = 以它作为这次读取的结果（上报 → 等待 →
 * 放行按原形态重启，由 ShellTools 的硬门控循环负责）；append = 形态 D 文本末尾追加一段
 *（见 BgReadGateOutcome）。
 */
export async function readBackground(
  bgId: string,
  waitMs: number,
  ctx: ToolContext,
  gate: (cmd: BgCommand) => Promise<BgReadGateOutcome | null>,
): Promise<string> {
  const cmd = findBgCommand(bgId, ctx.streamSessionId);
  if (!cmd) {
    return `后台命令 ${bgId} 不存在：编号只在启动它的那一回合内有效。跨回合要看保留服务的日志，用 bash 读它的日志路径`;
  }
  // 显式后台没有管道：启动进程一退出 close 就到，进程组的死亡没有事件可等——
  // 「已结束」只能在读取时判（设计 §6.1）：shell-exited 状态下探进程组，
  // 组空（pgid 缺失视作不在）即落成 ended。定义与第一次调用放在读取上限判断
  // 之前（补充修复 2026-12-08）：到上限的读取也先把状态落准再返回——否则
  // process_list 的状态行对到上限的显式后台命令永远停在「启动它的命令已退出…」。
  // 进等待循环前探一次（已死的命令免等）、循环每轮探一次（等待期间死掉的即刻
  // 返回）、循环后再探一次兜底。
  const settleExplicitEnded = (): void => {
    if (cmd.mode !== 'explicit' || cmd.status !== 'shell-exited') return;
    if (cmd.pgid === null || !groupAlive(cmd.pgid)) {
      cmd.status = 'ended';
      cmd.endedAt = Date.now();
    }
  };
  settleExplicitEnded();

  const limit = bgReadLimitReached(cmd);
  if (limit !== null) {
    // 文案由常量拼（上限数字与 background-tasks.ts 一份真相源）；先给此刻的真实
    // 状态（bgStatusLabel——上一步刚把显式后台的状态落准），再按事实给出路：
    // 显式后台读它的日志目录、到点转后台的没有落盘日志；两种形态都不承诺
    // 「process_list 能看到退出状态」——状态已经直接写进前缀
    const tail = cmd.mode === 'explicit'
      ? `。后续输出可以用 bash 读它的日志目录（${cmd.logDir ?? bgLogDir(bgId)}）下的 out.log / err.log；进程是否还在用 process_list 看。`
      : '。到点转后台的命令没有落盘日志，此后读不到它的新输出；进程是否还在用 process_list 看。';
    return `后台命令 ${bgId}：已达到这条命令的等待上限，不再读取（累计等待 ${BG_WAIT_BUDGET_MS / 60_000} 分钟或读取 ${BG_READ_COUNT_MAX} 次）。它此刻的状态：${bgStatusLabel(cmd)}${tail}`;
  }

  // 等待：直到 waitMs 用尽 / 任一条流有未读输出 / 读日志出错 / 命令结束 / abort。
  // 读日志的 fs 错误（评审修复 2026-12-08）：EACCES / EIO 等不再被吞成「没有新
  // 输出」——错误由流的探测记下（ENOENT 视作文件未建、不算错误），循环每轮先看
  // 两条流的 error()，有错立即退出、文本里给出一句说明；错误消失（如权限恢复）
  // 后记录被成功探测清掉，下一次读取照常。abort 在循环外统一抛出——与 bashOnce
  // 的 abort 路径同形（chat loop 据此跳出整个循环）。
  const streamError = (): string | null => cmd.out.error() ?? cmd.err.error();
  const waitStart = Date.now();
  while (
    Date.now() - waitStart < waitMs
    && streamError() === null
    && !cmd.out.hasUnread()
    && !cmd.err.hasUnread()
    && cmd.status !== 'ended'
    && ctx.abortSignal?.aborted !== true
  ) {
    // 轮询间隔钳到剩余毫秒内——waitMs 不是间隔整数倍时最后一轮不等满一档
    await sleep(Math.min(BG_READ_POLL_MS, waitMs - (Date.now() - waitStart)));
    // 每轮做一次显式后台的结束探测：显式后台没有事件把 shell-exited 推进到
    // ended——命令在等待期间结束时靠这一步认出，读取即刻返回、不等满 waitMs
    //（design §6.4「一出现新输出或结束就返回」）。探测是 kill(-pgid, 0)，只在
    // shell-exited 期间发生
    settleExplicitEnded();
  }
  if (ctx.abortSignal?.aborted) {
    const e = new Error('bash 被中断');
    e.name = 'AbortError';
    throw e;
  }
  settleExplicitEnded();
  const waitedMs = Date.now() - waitStart;

  // 取新输出（readNew 消费未读区）→ 记账。progressed = 有新输出或命令已结束；
  // 空等计数只对未结束的命令累计（已结束的没有「等它出活」一说）。
  const outChunk = cmd.out.readNew(OUTPUT_LIMITS.bash_stdout);
  const errChunk = cmd.err.readNew(OUTPUT_LIMITS.bash_stderr);
  const hasNewOutput = outChunk.text.length > 0 || errChunk.text.length > 0;
  cmd.readCount += 1;
  cmd.totalWaitedMs += waitedMs;
  const progressed = hasNewOutput || cmd.status === 'ended';
  cmd.lastRead = { progressed, waitedMs };
  if (cmd.status !== 'ended') {
    cmd.emptyWaitStreak = progressed ? 0 : cmd.emptyWaitStreak + 1;
  }

  // 结束时的写拦截检测（设计 §6.4）：第一次读到「已结束」对累计输出（最近 64KB，
  // 与读进度无关的检测窗口）做一次检测，命中则这次读取转入与前台相同的硬门控循环。
  // endedChecked 让检测与门控对每条命令只发生一次——检查过就不再检查。
  // 门控的两种产物（BgReadGateOutcome）：replace 立即返回；append 留到形态 D 文本拼好之后
  // 追加在末尾——被拦的那几行输出与状态行照常交付。
  let gateOutcome: BgReadGateOutcome | null = null;
  if (cmd.status === 'ended' && !cmd.endedChecked) {
    cmd.endedChecked = true;
    if (hasSandboxDenialOutput(
      cmd.sandboxTag,
      cmd.err.detectWindow(BG_DETECT_WINDOW_CHARS),
      cmd.out.detectWindow(BG_DETECT_WINDOW_CHARS),
    )) {
      gateOutcome = await gate(cmd);
      if (gateOutcome !== null && gateOutcome.kind === 'replace') return gateOutcome.text;
    }
  }

  // 打开外部应用未获同意的固定提示（2026-12-24 设计 §5.7）：命令结束后的读取命中系统
  // 拒绝签名时追加在末尾（与自启动位置提示同一追加位置）。读取会反复看到同一段累计输出
  // 窗口，openHintDelivered 让同一条命令只附一次；未获允许 / 非 seatbelt tag 由 openHintFor 判。
  let openHint: string | null = null;
  if (cmd.status === 'ended' && !cmd.openHintDelivered) {
    openHint = openHintFor(
      cmd.sandboxTag,
      cmd.err.detectWindow(BG_DETECT_WINDOW_CHARS),
      cmd.out.detectWindow(BG_DETECT_WINDOW_CHARS),
      'bash',
    );
    if (openHint !== null) cmd.openHintDelivered = true;
  }

  let text = assembleBgReadText(bgId, cmd, hasNewOutput, outChunk, errChunk);
  // 读日志出错的说明（评审修复 2026-12-08）：错误码原样给模型——不再当作「没有
  // 新输出」无声空等（这条命令的后续输出读不到了，去查权限而不是接着轮询）
  const bgError = streamError();
  if (bgError !== null) {
    text = `${text}\n\n（日志文件读取失败：${bgError}，这条命令的后续输出读不到了）`;
  }
  // 运行中的读取（设计 §6.4）：命令未结束而输出里认得出签名时，段尾只追加一句
  // 提示——不置 endedChecked、不上报、不杀进程。检测对象与结束时同一口径：只看
  // 两条流的检测窗口（含 seedWindow 补进来的转后台之前那一段），不看命令文本。
  if (cmd.status !== 'ended') {
    const errWin = cmd.err.detectWindow(BG_DETECT_WINDOW_CHARS);
    const outWin = cmd.out.detectWindow(BG_DETECT_WINDOW_CHARS);
    if (hasSandboxDenialOutput(cmd.sandboxTag, errWin, outWin)) {
      const classified = classifySandboxDenial({
        tag: cmd.sandboxTag,
        command: cmd.command,
        stderr: errWin,
        stdout: outWin,
        cwd: ctx.workspaceDir,
        home: os.homedir(),
        workspaceDir: ctx.workspaceDir,
        writeScope: writeScopeFromTag(cmd.sandboxTag),
      });
      if (classified.kind === 'hard-forbidden') {
        text = `${text}\n\n${hardHintFor(classified.hard)}`;
      } else if (classified.kind === 'approvable' || classified.kind === 'none') {
        // 运行中只追加提示，不置 endedChecked、不调桥、不杀进程（D1 not-write 不附提示）
        text = `${text}\n\n${BG_RUNNING_WRITE_HINT}`;
      }
    }
  }
  // 自启动位置的固定提示恒在末尾（设计 §5.3「结果末尾附一句固定提示」；整分支评审 M1）
  if (gateOutcome !== null) text = `${text}\n\n${gateOutcome.text}`;
  if (openHint !== null) text = `${text}\n\n${openHint}`;
  return text;
}

/** 形态 D 的状态行：已结束且无新输出在行尾接「（没有更多输出）」；未结束且无新输出另起一行 */
function bgStatusLine(bgId: string, cmd: BgCommand, hasNewOutput: boolean): string {
  const label = bgStatusLabel(cmd);
  if (hasNewOutput) return `后台命令 ${bgId}：${label}`;
  if (cmd.status === 'ended') return `后台命令 ${bgId}：${label}（没有更多输出）`;
  return `后台命令 ${bgId}：${label}\n（自上次读取以来没有新输出）`;
}

/** 形态 D 的一段流输出：段首注明「还有更多输出未读」与丢弃说明（note 只随有内容的读取交付） */
function bgStreamSection(title: 'stdout' | 'stderr', chunk: BgReadChunk): string | null {
  if (chunk.text.length === 0) return null;
  const head = `${chunk.hasMore ? '（还有更多输出未读）' : ''}${chunk.note ?? ''}`;
  return `${title}:\n${head}${chunk.text}`;
}

/** 拼形态 D 文本：状态行 + stdout / stderr 段 +（计满阈值的）空等提示，段间空行 */
function assembleBgReadText(bgId: string, cmd: BgCommand, hasNewOutput: boolean, outChunk: BgReadChunk, errChunk: BgReadChunk): string {
  const parts: string[] = [bgStatusLine(bgId, cmd, hasNewOutput)];
  const outSection = bgStreamSection('stdout', outChunk);
  if (outSection) parts.push(outSection);
  const errSection = bgStreamSection('stderr', errChunk);
  if (errSection) parts.push(errSection);
  if (cmd.status !== 'ended' && cmd.emptyWaitStreak >= BG_EMPTY_WAIT_HINT_AFTER) {
    parts.push(EMPTY_WAIT_HINT);
  }
  return parts.join('\n\n');
}
