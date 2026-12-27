// electron/src/main/sandbox/index.ts
// 命令包裹决策（spec §5.2）——shell-tools.ts 的唯一接入点。
// 同步：状态读单例、设置读 kv（sqlite 同步 API）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSandboxState } from './probe';
import { getSandboxSettings } from './settings';
import { isOpenExternalAllowed } from './open-state';
import { buildPolicy } from './policy';
import { buildBwrapArgs } from './linux';
import { renderSeatbeltProfile } from './macos';
import { buildWindowsCommandLine } from './windows';
import type { PolicyProtectionOptions, SandboxWritePolicy, SpawnPlan } from './types';
import { resolveWorkspaceGitProtectedPaths } from './permissions/protected-configs';

/** wrapped 模式缓存 env：npm / pip / clang / Swift 模块缓存重定向到 tmp（写剖面自洽，spec §5.7；
 *  Swift 编译器默认把 clang ModuleCache 写到用户缓存目录 /var/folders/…/C/clang/ModuleCache，落在仅工作空间沙箱外，
 *  会把 workspace 内的一次 Swift 编译误变成「请求写入系统缓存目录」的授权卡） */
function cacheEnvAdditions(tmpDir: string): Record<string, string> {
  return {
    npm_config_cache: path.join(tmpDir, 'npm-cache'),
    PIP_CACHE_DIR: path.join(tmpDir, 'pip-cache'),
    CLANG_MODULE_CACHE_PATH: path.join(tmpDir, 'clang-module-cache'),
  };
}

/**
 * blocked 文案的平台安装指引（darwin 为系统内置 Seatbelt，指引是排查方向而非
 * 安装命令——主机验收修复：macOS 曾被展示 apt/bubblewrap 指引）。纯函数供单测锁分支。
 */
export function sandboxInstallHint(platform: NodeJS.Platform): string {
  if (platform === 'darwin') {
    return 'macOS 沙箱（Seatbelt/sandbox-exec）为系统内置，无需安装；若探测失败请检查系统完整性保护（SIP）与 sandbox-exec 可用性；也可在 设置→安全沙箱 切换 permissive 模式（无 OS 隔离，不推荐）';
  }
  return 'Linux 安装：sudo apt install bubblewrap（或对应发行版包管理器）；也可在 设置→安全沙箱 切换 permissive 模式（无 OS 隔离，不推荐）';
}

export function resolveShellSpawn(
  workspaceDir: string,
  command: string,
  opts?: {
    networkEnabled?: boolean;
    extraDirs?: string[];
    writeScope?: SandboxWritePolicy;
    openExternal?: boolean;
  } & PolicyProtectionOptions,
): SpawnPlan {
  const settings = getSandboxSettings();
  // v2.4.x 网络态（2026-09-13 修订 B 双态化）：有效网络态 netOn =
  // (networkPolicy === 'allow')，由 shell-tools 经主进程策略查询解析后以
  // opts.networkEnabled 显式传入（设置读取在主进程，子进程不可见）；未传时
  //（既有调用方/单测）按设置双态推导：allow → 开，deny → 关。各平台 profile
  // builder 继续收布尔值（spec §7 平台矩阵）。
  const networkEnabled = opts?.networkEnabled ?? (settings.networkPolicy === 'allow');
  // 写域（spec 2026-11-05 §5.5）：子进程调用方（shell-tools）经 net-trust 桥以
  // opts.writeScope 显式传入（与 networkEnabled 同构）；未传（既有调用方/单测）
  // 按 settings 双态推导回退
  const writeScope = opts?.writeScope ?? settings.writePolicy;
  // 打开外部应用（2026-12-24 设计 §5.3）：子进程调用方（shell-background）经
  // net-trust 桥拿到有效态（全局 always ∪ 会话授权）后以 opts.openExternal 显式传入；
  // 未传（既有调用方/单测）按全局设置推导（只认 always；会话授权无上下文、不在本模块）。
  const allowOpenExternal = opts?.openExternal ?? (settings.openExternalPolicy === 'always');
  // 写授权目录（2026-10-04 修订：v2.5 预置清单随工具链机制移除，仅剩动态
  // 授权层 extraDirs——主进程两层合成回传，卡授权后下一次 spawn 立即生效）。
  const extraWriteDirs = opts?.extraDirs ?? [];
  const policy = buildPolicy(workspaceDir, networkEnabled, extraWriteDirs, writeScope, allowOpenExternal, opts);

  if (process.platform === 'win32') {
    const shell = getSandboxState()?.windowsShell ?? 'powershell.exe';
    // 刻意不带 -ExecutionPolicy Bypass：保留用户手动授权闸门（spec D5）。
    // 命令前加 UTF-8 输出序言（PS 5.1 默认 GBK，spec §5.2a）。
    // Windows 无 OS 沙箱：本分支不消费网络态（无 net-off tag → 信任门永不触发）
    return {
      kind: 'plain', shell,
      args: ['-NoProfile', '-NonInteractive', '-Command', buildWindowsCommandLine(command)],
      tag: 'win-powershell',
    };
  }

  const state = getSandboxState();
  // wrapped tag 携带网络态（net-off/net-on）：网络关时监听/出网在沙箱内必败，
  // 让 LLM 从结果行一步自诊（「开 设置→安全沙箱→网络」）而非多轮 bind/curl 试探
  const netTag = networkEnabled ? 'net-on' : 'net-off';
  // full-disk 写域 tag 段（spec §5.5）：confined 不追加（既有 tag 断言零改动），
  // LLM 从结果行一步自诊写域
  const fdwTag = writeScope === 'full-disk' ? '/fdw' : '';
  if (process.platform === 'linux' && state?.sandboxTool === 'bwrap') {
    return {
      kind: 'wrapped', shell: 'bwrap',
      args: [...buildBwrapArgs(policy), '/bin/bash', '-c', command],
      // Linux 不消费打开外部应用（与 macOS 不对齐，设计 §5.2/§5.9）：tag 不追加 /open
      tag: `bwrap/${netTag}${fdwTag}`, envAdditions: cacheEnvAdditions(policy.tmpDir), cleanupFiles: [],
    };
  }
  if (process.platform === 'darwin' && state?.sandboxTool === 'seatbelt') {
    const profilePath = path.join(os.tmpdir(), `momo-sb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sb`);
    fs.writeFileSync(profilePath, renderSeatbeltProfile(policy), 'utf-8');
    // 允许时 tag 末尾追加 /open（2026-12-24 设计 §5.7）：Task 5 按后缀判是否已同意
    const openTag = allowOpenExternal ? '/open' : '';
    return {
      kind: 'wrapped', shell: 'sandbox-exec',
      // -f 从文件读 profile（-p 会把参数整串当 SBPL 源码解析——传路径即
      // 「unbound variable」exit 65，macOS 主机实测；probe 冒烟的 -p 是内联字符串，语义不同）
      args: ['-f', profilePath, '/bin/bash', '-c', command],
      tag: `seatbelt/${netTag}${fdwTag}${openTag}`, envAdditions: cacheEnvAdditions(policy.tmpDir), cleanupFiles: [profilePath],
    };
  }

  const reason = state?.unavailableReason ?? '沙箱未探测';
  if (settings.mode === 'strict') {
    return {
      kind: 'blocked',
      reason: `OS 沙箱不可用（${reason}）。${sandboxInstallHint(process.platform)}`,
    };
  }
  return { kind: 'plain', shell: '/bin/bash', args: ['-c', command], tag: `unsandboxed:${reason}` };
}

/**
 * 受管任意 argv 沙箱包裹（office-pro 插件 run_js 消费，spec 2026-11-03 §5.2）。
 * 与 resolveShellSpawn 同源 policy 基建，差异两点：
 *  1) 包裹对象是任意 argv（argv[0]=可执行文件）而非 bash -c 命令串；
 *  2) 网络恒关——office 生成零联网诉求，不消费 bash 的动态网络授权
 *     （内网安全默认；net-off tag 透传给 LLM 自诊）。
 * 三态语义与 resolveShellSpawn 一致：wrapped / plain / blocked。
 */
export function resolveSandboxedSpawn(workspaceDir: string, argv: string[]): SpawnPlan {
  if (argv.length === 0) throw new Error('resolveSandboxedSpawn: argv 不能为空');
  const settings = getSandboxSettings();
  // run_js 没有会话或工作空间上下文，只按全局权限规则决定。
  const allowOpenExternal = isOpenExternalAllowed(null, null);
  const policy = buildPolicy(workspaceDir, false, [], settings.writePolicy, allowOpenExternal, { workspaceProtectedPaths: resolveWorkspaceGitProtectedPaths(workspaceDir) });
  if (process.platform === 'win32') {
    // Windows 无 OS 沙箱（与 resolveShellSpawn win32 分支同基线）：直跑 + tag 标注
    return { kind: 'plain', shell: argv[0]!, args: argv.slice(1), tag: 'win-plain/net-off' };
  }
  const state = getSandboxState();
  // full-disk 写域 tag 段（spec §5.5）：主进程侧直读 settings；confined 不追加
  const fdwTag = settings.writePolicy === 'full-disk' ? '/fdw' : '';
  if (process.platform === 'linux' && state?.sandboxTool === 'bwrap') {
    return {
      kind: 'wrapped', shell: 'bwrap',
      args: [...buildBwrapArgs(policy), ...argv],
      // Linux 不消费打开外部应用：tag 不追加 /open
      tag: `bwrap/net-off${fdwTag}`, envAdditions: cacheEnvAdditions(policy.tmpDir), cleanupFiles: [],
    };
  }
  if (process.platform === 'darwin' && state?.sandboxTool === 'seatbelt') {
    const profilePath = path.join(os.tmpdir(), `momo-sbx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sb`);
    fs.writeFileSync(profilePath, renderSeatbeltProfile(policy), 'utf-8');
    const openTag = allowOpenExternal ? '/open' : '';
    return {
      kind: 'wrapped', shell: 'sandbox-exec',
      args: ['-f', profilePath, ...argv],
      tag: `seatbelt/net-off${fdwTag}${openTag}`, envAdditions: cacheEnvAdditions(policy.tmpDir), cleanupFiles: [profilePath],
    };
  }
  const reason = state?.unavailableReason ?? '沙箱未探测';
  if (settings.mode === 'strict') {
    return { kind: 'blocked', reason: `OS 沙箱不可用（${reason}）。${sandboxInstallHint(process.platform)}` };
  }
  return { kind: 'plain', shell: argv[0]!, args: argv.slice(1), tag: `unsandboxed/net-off:${reason}` };
}

export { __setSandboxStateForTest, getSandboxState, reprobeSandbox } from './probe';
export type { SandboxProbeState, CmdRunner } from './probe';
export { __setSandboxSettingsForTest, getSandboxSettings } from './settings';
export type { SpawnPlan, ShellSandboxPolicy, SandboxMode, SandboxOpenExternalPolicy } from './types';
