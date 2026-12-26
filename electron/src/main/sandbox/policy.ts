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
 * 2026-12-26 扩充 fish functions / completions 与 ~/.curlrc、~/.inputrc（22 条）；
 * ~/.gitconfig、~/.docker/config.json、PATH 目录与 .git/hooks 有意不在清单里
 * （见 docs/specs/2026-12-26-sandbox-autostart-list-expand-design.md）。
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
    path.join(home, '.config', 'fish', 'functions'),
    path.join(home, '.config', 'fish', 'completions'),
    path.join(home, '.curlrc'),
    path.join(home, '.inputrc'),
    path.join(home, '.xonshrc'),
    path.join(home, '.config', 'nushell'),
  ];
}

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
export function autostartProtectedAncestorDirs(home: string): string[] {
  const base = path.resolve(home);
  const basePrefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  const seen = new Set<string>();
  /** 深度 → 该深度上首次出现的祖先（保持首次出现的次序） */
  const byDepth = new Map<number, string[]>();
  for (const entry of autostartProtectedPaths(home)) {
    // 不在 home 之下的条目（当前清单没有）：它的祖先不属于这份清单
    if (!entry.startsWith(basePrefix)) continue;
    let cur = path.dirname(entry);
    for (;;) {
      if (!seen.has(cur)) {
        seen.add(cur);
        const depth = cur.split(path.sep).filter((seg) => seg.length > 0).length;
        const bucket = byDepth.get(depth);
        if (bucket !== undefined) bucket.push(cur);
        else byDepth.set(depth, [cur]);
      }
      if (cur === base) break;
      const parent = path.dirname(cur);
      if (parent === cur) break; // 到根仍没遇到 home（拼写异常）——不让循环悬空
      cur = parent;
    }
  }
  return [...byDepth.entries()].sort(([a], [b]) => a - b).flatMap(([, dirs]) => dirs);
}

/**
 * 文件写侧的自启动位置判定（2026-12-19 设计 §5.3；Task 4b 裁定）：一条路径是不是自启动
 * 位置。文件写工具不套 OS 沙箱——自启动位置同样没有授权出口。唯一的调用点是
 * `files/workspace-fs.ts` 写模式的 assertInWorkspace：传 canonical（逐段解析符号链接的规范形态，
 * 悬空链接也解析到落点），排在逐根判定之前——工具的写意图预检与写方法本身都从这里过，已被授权的
 * extra 根、相对路径、rename 的目标端、删除与建目录都不例外。
 * 两条规则（修复环第 1 轮，发现 1）：
 *   - 正向：等于清单条目，或在条目之下（文件与目录混排，`x + '/'` 前缀对两者都成立；
 *     `~/.zshrc.bak` 这类同前缀的邻居不算）——与 bash 侧的 splitProtectedPaths 相同；
 *   - 反向：是清单条目的真祖先——rm / mv 一个「包含条目」的父目录（`~/.config/fish`、`~/.config`、
 *     `~/Library`、`~`）同样改动自启动状态。只判正向的话 deletePath(~/.config/fish)、
 *     rename(~/.config/fish, …) 把条目连同父目录一起端走，一条检查都碰不到。
 *     bash 侧的提示判定（splitProtectedPaths）自残留修复 R2（2026-12-22）起同跟——此前写它「不跟」的
 *     理由是「它是错误文本解析，错误行给的就是条目之下的具体路径」，对祖先路径不成立：内核端的强制同形
 *     （macos.ts 对这些祖先目录各渲染一条 literal 写 deny，整分支评审 I1 之前只有逐条目的 subpath deny，
 *     「把备好的目录改名到父 / 祖先目录上」落得了位），落地之后 `mkdir ~/.config`、`xattr -w … ~/.config`、
 *     `touch ~` 被内核拒绝、报错行给的就是祖先路径——提示层不认它就弹一张放不开的授权卡（用户放行后
 *     allow 排在 literal deny 之前、仍 EPERM）。副作用可接受：
 *     `write_file <已存在的这类目录>` 由 EISDIR 变成固定提示；`mkdir ~/.config` 被拒——目录已存在时
 *     由空操作变成拒绝，不存在时同样被拒（它不存在也要挡住「创建它」这个动作）；bash 侧在祖先
 *     literal deny 落地后同形（`~/.config` 不存在的机器上 `mkdir ~/.config` / `mkdir -p ~/.config/<x>`
 *     都被拒）。与条目无关的路径（`~/.config/<别的 app>`）不受影响。
 * 大小写折叠（修复环第 1 轮，发现 2）：macOS 默认 APFS 与 Windows 的卷大小写不敏感，而归一用的
 *   fs.realpathSync（JS 实现）在大小写不敏感卷上保留输入拼写（`.zshrc` 存在时
 *   realpathSync(~/.ZSHRC) 返回 …/.ZSHRC），对不存在的目标更拿不到盘上拼写——不折叠的话
 *   `~/.config/Fish/conf.d/x` 对不上清单里的 `fish/conf.d`。所以 darwin / win32 上两侧都按小写
 *   折叠后再比（清单条目里 Library / LaunchAgents 有大写，不能只折一侧）；linux 精确比较。
 * 归一 realpath 优先、resolve 兜底（与授权存储侧 toolchain-grant.realpathOrResolve、
 * sandbox-write-hint 的 normalizeGrantDirs 同一归一）。home 取两种拼写：调用方传进来的
 * canonical 是 realpath 形态（$HOME 可以是符号链接形态——macOS 的 /var → /private/var、
 * Linux 的 /home → /data/home），清单按 realpath(home) 建才对得上；os.homedir() 的原样拼写
 * 也一并列入，直接传 $HOME 前缀路径的调用方（现在没有）同样判得成。
 * 正向与反向两条规则在 agent/tools/sandbox-write-hint.ts 的 splitProtectedPaths 里各有一份——本模块
 * 是叶子，import 不了它（会成环）；两份由 tests/sandbox/policy.test.ts 的同步锁钉成同一个答案
 * （含祖先形态的输入；大小写折叠仍是文件写侧独有，不在同步锁的表里；Unicode 归一化两侧同做——都调
 * nfcIfDarwin，在表里；bash 侧比较前另做词法消解，本函数经 realpath / resolve 已经做过）。
 */
/**
 * 路径比较前的 Unicode 归一化（整分支评审 M2，2026-12-22；修复波 A10 起两侧共用）：APFS 归一化不敏感，
 * 家目录名含可分解字符时 HOME 取 NFC、路径用 NFD 拼写（或反过来）是同一个目录——darwin 上两侧一起归一到
 * NFC 再比；linux 精确比较、win32 不动（NTFS 对归一化敏感）。两个消费点：文件写侧的 isProtectedWritePath
 *（与大小写折叠叠在一起）与 bash 侧的提示判定（agent/tools/sandbox-write-hint.ts 的 splitProtectedPaths）
 * ——同一个判法，由 tests/sandbox/policy.test.ts 的同步锁钉成同一个答案。
 */
export function nfcIfDarwin(s: string): string {
  return process.platform === 'darwin' ? s.normalize('NFC') : s;
}

export function isProtectedWritePath(rawPath: string, home: string): boolean {
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
  // Unicode 归一化见 nfcIfDarwin（bash 侧的 splitProtectedPaths 同做）；这里再叠上大小写折叠
  const fold = (s: string): string => nfcIfDarwin(caseInsensitive ? s.toLowerCase() : s);
  const p = fold(realpath(rawPath));
  const realHome = realpath(home);
  const homes = realHome === home ? [home] : [home, realHome];
  const pPrefix = p.endsWith('/') ? p : `${p}/`;
  return homes.some((h) =>
    autostartProtectedPaths(h).some((entry) => {
      const x = fold(entry);
      return p === x || p.startsWith(`${x}/`) || x.startsWith(pPrefix);
    }),
  );
}

export function buildPolicy(
  workspaceDir: string,
  networkEnabled: boolean,
  extraWriteDirs: string[] = [],
  writeScope: SandboxWritePolicy = 'confined',
  allowOpenExternal: boolean = false,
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
    // 打开外部应用开关（2026-12-24 设计 §5.2）：缺省 false（默认拒，安全方向）
    allowOpenExternal,
    // 自启动位置：与上面 sensitiveDirs 相反，刻意不做磁盘存在性过滤——目录
    // 不存在时也要挡住「创建它」这个动作（2026-12-19 设计 §5.3）
    protectedWritePaths: autostartProtectedPaths(home),
    // 自启动条目的真祖先目录：由上面那份清单派生（整分支评审 I1，堵目录改名落位）
    protectedWriteAncestorDirs: autostartProtectedAncestorDirs(home),
  };
}
