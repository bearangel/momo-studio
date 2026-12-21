// electron/src/main/sandbox/policy.ts
// platform 无关策略构造。所有路径 realpathSync 解析：符号链接归一后注入
// Seatbelt/bwrap 参数才不会被「路径别名」绕过（如 /var → /private/var）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SandboxWritePolicy, ShellSandboxPolicy } from './types';

/**
 * 全盘可写模式下仍禁写的 OS 核心目录（spec 2026-11-05 §5.3 定案，不得增删）：
 * /private/var 刻意不进（macOS TMPDIR /var/folders 在内，deny 会打断 tmp 语义）；
 * /opt/homebrew、~/.nvm、sdkman 等工具链位置刻意不在清单（开关核心价值）；
 * darwin 同时列 /etc 与 /private/etc（symlink 双形态双保险）。
 * 导出供单测直接断言清单形态（sensitiveCandidates 先例）。
 */
export const FULL_DISK_WRITE_DENY_DARWIN = [
  '/System', '/bin', '/sbin', '/usr', '/etc', '/private/etc', '/Library',
] as const;
export const FULL_DISK_WRITE_DENY_LINUX = [
  '/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', '/boot',
] as const;
/** 核心目录中的用户工具链例外（Intel homebrew / 手装工具惯常位置）——平台渲染层后置 re-allow */
export const FULL_DISK_WRITE_REALLOW = '/usr/local';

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
  const base = [
    path.join(home, '.ssh'),
    path.join(home, '.gnupg'),
    path.join(home, '.aws'),
    path.join(home, '.config', 'gcloud'),
    path.join(home, '.kube'),
    path.join(home, '.netrc'),
  ];
  if (process.platform === 'darwin') base.push(path.join(home, 'Library', 'Keychains'));
  return base;
}

/**
 * 自启动位置清单（2026-12-19 设计 §5.3）：两种写域下都拒写、没有授权出口。
 * 固定超集、不按 $SHELL 分支——PATH 探测在沙箱外执行 `$SHELL -l -c` 会加载
 * 启动文件，agent 能写它就等于能在沙箱外执行代码。顺序锁定，单测逐条断言。
 * 导出供单测直接断言清单形态（sensitiveCandidates 先例）。
 */
export function autostartProtectedPaths(home: string): string[] {
  return [
    path.join(home, 'Library', 'LaunchAgents'),
    path.join(home, '.zshenv'),
    path.join(home, '.zprofile'),
    path.join(home, '.zshrc'),
    path.join(home, '.zlogin'),
    path.join(home, '.zlogout'),
    path.join(home, '.bashrc'),
    path.join(home, '.bash_profile'),
    path.join(home, '.bash_login'),
    path.join(home, '.profile'),
    path.join(home, '.kshrc'),
    path.join(home, '.tcshrc'),
    path.join(home, '.cshrc'),
    path.join(home, '.login'),
    path.join(home, '.config', 'fish', 'config.fish'),
    path.join(home, '.config', 'fish', 'conf.d'),
    path.join(home, '.xonshrc'),
    path.join(home, '.config', 'nushell'),
  ];
}

/**
 * 文件写侧的自启动位置判定（2026-12-19 设计 §5.3；Task 4b 裁定）：一条路径是不是自启动
 * 位置。文件写工具不套 OS 沙箱——自启动位置同样没有授权出口，两个调用点据此拒写：
 *   - `files/workspace-fs.ts` 写模式的 assertInWorkspace：传 canonical（最近存在祖先的
 *     realpath 上溯），排在逐根判定之前——已被授权的 extra 根、相对路径、rename 的目标端、
 *     删除与建目录都从这里过；
 *   - `agent/tools/write-grant-tool.ts` 的越界分支：文件工具在调写方法之前先有一道读模式的
 *     assertInWorkspace（取 readTracker / 账本的键），未被 extra 根覆盖的自启动位置在那里抛
 *     普通越界、到不了写模式的检查，所以越界路径按工作空间根解析后再问一次。
 * 归一 realpath 优先、resolve 兜底（与授权存储侧 toolchain-grant.realpathOrResolve、
 * sandbox-write-hint 的 normalizeGrantDirs 同一归一）。home 取两种拼写：os.homedir() 的原样
 * （$HOME 可以是符号链接形态——macOS 的 /var → /private/var、Linux 的 /home → /data/home）
 * 与它的 realpath（WorkspaceFS 传进来的 canonical 是 realpath 形态）。只按一种建清单的话，
 * 另一种拼写的目标会漏网。命中 = 精确等于清单条目，或是它的子路径（文件与目录混排，
 * `x + '/'` 前缀对两者都成立；`~/.zshrc.bak` 这类同前缀的邻居不算）。
 * 命中规则在 agent/tools/sandbox-write-hint.ts 的 splitProtectedPaths 里还有一份——本模块
 * 是叶子，import 不了它（会成环）；两份由 tests/sandbox/policy.test.ts 的同步锁钉成同一个答案。
 */
export function isProtectedWritePath(rawPath: string, home: string): boolean {
  const p = realpath(rawPath);
  const realHome = realpath(home);
  const homes = realHome === home ? [home] : [home, realHome];
  return homes.some((h) =>
    autostartProtectedPaths(h).some((x) => p === x || p.startsWith(`${x}/`)),
  );
}

export function buildPolicy(
  workspaceDir: string,
  networkEnabled: boolean,
  extraWriteDirs: string[] = [],
  writeScope: SandboxWritePolicy = 'confined',
): ShellSandboxPolicy {
  const home = realpath(os.homedir());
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
    // 自启动位置：与上面 sensitiveDirs 相反，刻意不做磁盘存在性过滤——目录
    // 不存在时也要挡住「创建它」这个动作（2026-12-19 设计 §5.3）
    protectedWritePaths: autostartProtectedPaths(home),
  };
}
