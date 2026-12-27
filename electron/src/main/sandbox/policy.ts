// electron/src/main/sandbox/policy.ts
// platform 无关策略构造。所有路径 realpathSync 解析：符号链接归一后注入
// Seatbelt/bwrap 参数才不会被「路径别名」绕过（如 /var → /private/var）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PolicyProtectionOptions, SandboxWritePolicy, ShellSandboxPolicy } from './types';
import { hardCredentialPaths, isHardForbiddenPath } from './permissions/hard-boundaries';
import { autostartProtectedAncestorDirs, protectedConfigEntries } from './permissions/protected-configs';
import { canonicalPath } from './permissions/canonical-path';
export { nfcIfDarwin, HARD_SYSTEM_WRITE_DIRS_DARWIN as FULL_DISK_WRITE_DENY_DARWIN, HARD_SYSTEM_WRITE_DIRS_LINUX as FULL_DISK_WRITE_DENY_LINUX, HARD_SYSTEM_WRITE_REALLOW as FULL_DISK_WRITE_REALLOW } from './permissions/hard-boundaries';
export { autostartProtectedPaths, autostartProtectedAncestorDirs } from './permissions/protected-configs';
export const ANCESTOR_DENY_MODE = 'literal' as const;
export const HARD_OPERATION_DENIES = { sysctlWrite: false, machPrivTaskPort: false } as const;

/**
 * 全盘可写模式下仍禁写的 OS 核心目录（spec 2026-11-05 §5.3 定案，不得增删）：
 * /private/var 刻意不进（macOS TMPDIR /var/folders 在内，deny 会打断 tmp 语义）；
 * /opt/homebrew、~/.nvm、sdkman 等工具链位置刻意不在清单（开关核心价值）；
 * darwin 同时列 /etc 与 /private/etc（symlink 双形态双保险）。
 * 导出供单测直接断言清单形态（sensitiveCandidates 先例）。
 */

/**
 * 打开外部应用拒绝服务清单（2026-12-24 设计 §5.2，Task 1 探针定稿）：数组顺序即 macos.ts 的
 * 渲染顺序（单测逐条锁）。沙箱内的 `open` 只是请系统在沙箱外启动应用（LaunchServices 代办）——
 * `allowOpenExternal === false` 时 macos.ts 对每条各渲染一条 `(deny mach-lookup (global-name "…"))`，
 * 挡住 launchd 拉起沙箱外的应用；用户同意（设置开关或申请卡）后不渲染。探针实测最小充分集是
 * 前两条（quarantine-resolver + lsd.mapdb），第三条 lsd.modifydb 按「只增不减」保留、三条都渲染。
 * Linux 的 buildBwrapArgs 不消费该清单（与 macOS 不对齐，设计 §10 第 5 条）。
 */
export const OPEN_EXTERNAL_DENY_SERVICES: readonly string[] = [
  'com.apple.coreservices.quarantine-resolver',
  'com.apple.lsd.mapdb',
  'com.apple.lsd.modifydb',
];

function realpath(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/**
 * 敏感目录/文件清单（spec §5.3/§5.4）：读 deny（seatbelt）/ tmpfs 或
 * /dev/null 遮盖（bwrap，按条目磁盘类型分派——见 linux.ts）。
 * 审查 F4 扩充：kube（集群凭据）/ netrc（FTP 凭据，普通文件形态）与
 * ssh/gpg/aws/gcloud 同为高价值凭据面。
 * 不含 ~/.docker：Docker 默认可用，2026-12-19 设计 §6（整目录不再屏蔽）。
 * 导出供单测直接断言清单形态（DEFAULT_MAX_DEPTH 先例）。
 */
export function sensitiveCandidates(home: string): string[] {
  return hardCredentialPaths(home);
}

/**
 * 自启动位置清单：两种写域下默认拒写，可由明确授权放行。
 * 固定超集、不按 $SHELL 分支——PATH 探测在沙箱外执行 `$SHELL -l -c` 会加载
 * 启动文件，agent 能写它就等于能在沙箱外执行代码。顺序锁定，单测逐条断言。
 * 2026-12-26 扩充 fish functions / completions 与 ~/.curlrc、~/.inputrc（22 条）；
 * ~/.gitconfig 与工作空间 Git 配置另行加入受保护配置；Docker 配置不在此清单里。
 * 导出供单测直接断言清单形态（sensitiveCandidates 先例）。
 */

/**
 * 自启动条目的真祖先目录（2026-12-22 整分支评审 I1）：由上面的清单**派生**，不另写一份。
 * 为什么要它：rename(2) 只在「源路径」与「目标路径」两个路径上授权。把备好的目录整体改名到某个
 * 条目的父 / 祖先目录上（`rename(stage/fish → ~/.config/fish)`、`rename(~/.config → ~/.config.orig)`），
 * 授权落在祖先路径上、不碰任何条目路径——逐条目 subpath deny 盖不住，全程没有 EPERM，所以不弹卡、
 * 不附提示。macos.ts 的自启动 deny 段对每个祖先各渲染一条 `(deny file-write* (literal …))`：
 * literal 只命中这一个路径，建子项的授权落在子路径上，`touch ~/newfile`、`mkdir ~/.config/newdir`
 * 照常（tests/sandbox/seatbelt-behavior.darwin.test.ts 的零误伤对照）。
 * 次序：浅的在前，同一深度按清单里首次出现的次序——当前清单恰为 `~`、`~/Library`、`~/.config`、
 * `~/.config/fish` 四条（tests/sandbox/policy.test.ts 逐条锁）。只到 home 为止，home 之上的目录不进清单。
 * Linux 的 buildBwrapArgs 不消费本清单（设计 §7 的第三处不对齐，待 Linux 实机验证后才做）。
 * 导出供单测直接断言派生形态（autostartProtectedPaths 先例）。
 */

export function buildPolicy(
  workspaceDir: string,
  networkEnabled: boolean,
  extraWriteDirs: string[] = [],
  writeScope: SandboxWritePolicy = 'confined',
  allowOpenExternal: boolean = false,
  protection: PolicyProtectionOptions = {},
): ShellSandboxPolicy {
  const home = realpath(os.homedir());
  const permittedRulePaths = (items: NonNullable<PolicyProtectionOptions['ruleWriteAllowPaths']>) =>
    items.filter((item) => !isHardForbiddenPath(item.path, 'write', { home, workspaceDir }));
  const projectRulesDir = path.join(realpath(workspaceDir), '.momo');
  const configs = protectedConfigEntries(home, protection.workspaceProtectedPaths).map((entry) => entry.path);
  return {
    workspaceDir: realpath(workspaceDir),
    homeDir: home,
    tmpDir: realpath(os.tmpdir()),
    // 只保留磁盘上真实存在的条目（目录或文件）：bwrap 对不存在路径挂 tmpfs
    // 会直接报错；Windows 段（PowerShell 黑名单）不消费本清单，不受影响
    sensitiveDirs: sensitiveCandidates(home).filter((d) => fs.existsSync(d)),
    networkEnabled,
    // 工具链目录（v2.5 spec §9）：调用方（resolveShellSpawn）已在授权态完成
    // 展开；此处仅 Set 去重后原样透传——刻意不做磁盘存在性过滤（终审 F1）。
    // 过滤的理由（bwrap 对不存在路径 --bind 硬失败）是 Linux 特定顾虑，已下沉
    // 到 linux.ts 消费点；macOS Seatbelt 对不存在路径的 allow 规则无害且必须
    // 保留——pip:user（~/Library/Python 首装前不存在）等场景依赖「授权即生效」
    //（spec §9：安装动作会创建它），全局过滤会让 grant 后写入仍 EPERM
    extraWriteDirs: [...new Set(extraWriteDirs)],
    writeScope,
    // 打开外部应用开关（2026-12-24 设计 §5.2）：缺省 false（默认拒，安全方向）
    allowOpenExternal,
    // 自启动位置：与上面 sensitiveDirs 相反，刻意不做磁盘存在性过滤——目录
    // 不存在时也要挡住「创建它」这个动作（2026-12-19 设计 §5.3）
    protectedConfigPaths: [...new Set(configs.flatMap((entry) => [entry, canonicalPath(entry)]))],
    protectedConfigAllowPaths: permittedRulePaths(protection.protectedAllowPaths ?? []).map((item) => ({ ...item, path: canonicalPath(item.path) })),
    protectedConfigParentPaths: [...new Set((protection.workspaceProtectedPaths ?? []).map((entry) => canonicalPath(path.dirname(entry))))],
    grantWriteAllowPaths: permittedRulePaths(protection.grantWriteAllowPaths ?? []),
    ruleWriteAllowPaths: permittedRulePaths(protection.ruleWriteAllowPaths ?? []),
    ruleWriteDenyPaths: permittedRulePaths(protection.ruleWriteDenyPaths ?? []),
    projectRulesDir,
    projectRulesTargetDir: canonicalPath(projectRulesDir),
    ancestorMode: protection.ancestorMode ?? ANCESTOR_DENY_MODE,
    hardOperationDenies: protection.hardOperationDenies ?? { ...HARD_OPERATION_DENIES },
    // 自启动条目的真祖先目录：由上面那份清单派生（整分支评审 I1，堵目录改名落位）
    protectedWriteAncestorDirs: autostartProtectedAncestorDirs(home),
  };
}
