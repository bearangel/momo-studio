// electron/src/main/sandbox/macos.ts
// Seatbelt 后匹配优先：默认 → 写域基线及普通写放行 → 系统目录拒绝 → /usr/local 例外及批准 →
// 受保护配置拒绝 → 受保护配置批准 → 用户显式写拒绝 → 凭据读写拒绝 →
// 项目规则目录拒绝 → 祖先 literal 拒绝 → 可选硬操作拒绝 → 信号与 Apple Events →
// 外部应用服务 → 网络。用户通配规则不编译进此 profile，仅由工具层求值。
// 祖先 literal 拒绝保留元数据操作误伤；系统服务和 Docker 不属于完整隔离保证。
import { FULL_DISK_WRITE_DENY_DARWIN, FULL_DISK_WRITE_REALLOW, OPEN_EXTERNAL_DENY_SERVICES } from './policy';
import { canonicalPath } from './permissions/canonical-path';
import { foldForCompare } from './permissions/hard-boundaries';
import type { ShellSandboxPolicy } from './types';

/** Seatbelt 字符串字面量转义（反斜杠 + 双引号） */
export function escapeSeatbeltString(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** `(subpath "<路径>")` 过滤器——路径一律经 escapeSeatbeltString，根目录 "/" 也不例外 */
const subpath = (p: string): string => `(subpath ${escapeSeatbeltString(p)})`;
/** `(literal "<路径>")` 过滤器——只匹配这一个路径；设备节点用它（形态照 2026-12-19 设计 §5.2），自启动条目的祖先目录也用它（见下） */
const literal = (p: string): string => `(literal ${escapeSeatbeltString(p)})`;

export function renderSeatbeltProfile(policy: ShellSandboxPolicy): string {
  const localRoot = foldForCompare(canonicalPath(FULL_DISK_WRITE_REALLOW));
  const isLocal = (p: string): boolean => {
    const target = foldForCompare(canonicalPath(p));
    return target === localRoot || target.startsWith(`${localRoot}/`);
  };
  const rules: string[] = [
    '(version 1)',
    '(allow default)',
    // 写域两态基线。
    ...(policy.writeScope === 'full-disk'
      ? []
      : [
          // 先拒全盘写，再逐项放行可写面：workspace / 系统临时目录 / /private/tmp，
          // /dev/null（shell 重定向惯用法 2>/dev/null）与伪终端节点 /dev/ptmx、/dev/ttys*，
          // 动态授权目录逐条（刻意不做磁盘存在性过滤——授权即生效，spec §9）
          `(deny file-write* ${subpath('/')})`,
          `(allow file-write* ${subpath(policy.workspaceDir)} ${subpath(policy.tmpDir)} ${subpath('/private/tmp')})`,
          `(allow file-write* ${literal('/dev/null')} ${literal('/dev/ptmx')})`,
          '(allow file-write* (regex #"^/dev/ttys[0-9]+"))',
          ...policy.extraWriteDirs.filter((d) => !isLocal(d)).map((d) => `(allow file-write* ${subpath(d)})`),
        ]),
    ...policy.ruleWriteAllowPaths.filter((a) => !isLocal(a.path)).map((a) => `(allow file-write* ${a.match === 'exact' ? literal(a.path) : subpath(a.path)})`),
    ...policy.grantWriteAllowPaths.filter((a) => !isLocal(a.path)).map((a) => `(allow file-write* ${a.match === 'exact' ? literal(a.path) : subpath(a.path)})`),
    ...FULL_DISK_WRITE_DENY_DARWIN.map((d) => `(deny file-write* ${subpath(d)})`),
    ...(policy.writeScope === 'full-disk' ? [`(allow file-write* ${subpath(FULL_DISK_WRITE_REALLOW)})`] : []),
    ...policy.extraWriteDirs.filter(isLocal).map((d) => `(allow file-write* ${subpath(d)})`),
    ...policy.ruleWriteAllowPaths.filter((a) => isLocal(a.path)).map((a) => `(allow file-write* ${a.match === 'exact' ? literal(a.path) : subpath(a.path)})`),
    ...policy.grantWriteAllowPaths.filter((a) => isLocal(a.path)).map((a) => `(allow file-write* ${a.match === 'exact' ? literal(a.path) : subpath(a.path)})`),
    ...policy.protectedConfigPaths.map((d) => `(deny file-write* ${subpath(d)})`),
    ...policy.protectedConfigAllowPaths.map((a) => `(allow file-write* ${a.match === 'exact' ? literal(a.path) : subpath(a.path)})`),
    ...policy.ruleWriteDenyPaths.map((a) => `(deny file-write* ${a.match === 'exact' ? literal(a.path) : subpath(a.path)})`),
    ...policy.sensitiveDirs.flatMap((d) => [`(deny file-read* ${subpath(d)})`, `(deny file-write* ${subpath(d)})`]),
    ...[...new Set([policy.projectRulesDir, policy.projectRulesTargetDir])].flatMap((dir) => [`(deny file-write* ${subpath(dir)})`, `(deny file-write* ${literal(dir)})`]),
    ...policy.protectedConfigParentPaths.flatMap((dir) => [`(deny file-write-create ${literal(dir)})`, `(deny file-write-unlink ${literal(dir)})`]),
    // 核心 3 续：条目的真祖先目录各一条 literal deny（2026-12-22 整分支评审 I1）。rename(2)
    // 只在源路径与目标路径两个路径上授权——把备好的目录整体改名到条目的父 / 祖先目录上，
    // 授权落在祖先路径上、不碰任何条目路径，上面的逐条目 deny 盖不住、全程没有 EPERM。
    // 用 literal 不用 subpath：只命中这一个路径，建子项（touch ~/newfile、mkdir
    // ~/.config/newdir）的授权落在子路径上、照常。清单由 policy.ts 从条目清单派生。
    ...policy.protectedWriteAncestorDirs.map((d) => `(deny file-write* ${literal(d)})`),
    ...(policy.hardOperationDenies.sysctlWrite ? ['(deny sysctl-write)'] : []),
    ...(policy.hardOperationDenies.machPrivTaskPort ? ['(deny mach-priv-task-port)'] : []),
    // 核心 4：不给沙箱外进程发信号——先全拒，再放行自己、自己起的子进程与同一沙箱内的进程
    '(deny signal)',
    '(allow signal (target self) (target children) (target same-sandbox))',
    // 不向沙箱外的应用发 Apple Events（收事件的应用在沙箱外，四条核心会被绕过）
    '(deny appleevent-send)',
    // 核心 5：别替沙箱外出面启动——未允许时拒掉应用启动相关的系统服务（2026-12-24 设计 §5.2，
    // 清单见 policy.ts 的 OPEN_EXTERNAL_DENY_SERVICES）。用户同意（设置开关或申请卡）后不渲染。
    // 位置固定在 Apple Events 拒绝之后、network 规则之前。
    ...(policy.allowOpenExternal ? [] : OPEN_EXTERNAL_DENY_SERVICES.map((s) => `(deny mach-lookup (global-name ${escapeSeatbeltString(s)}))`)),
  ];
  // 网络开关语义 = 全网络（bind / inbound / outbound 一致）——拆开来只管 outbound 时
  // agent 起不了 dev server（listen EPERM，macOS 主机实测）。网络开时不写规则，靠
  // (allow default)；网络关 = 一条 (deny network*) 全拒，且必须是最后一条
  if (!policy.networkEnabled) rules.push('(deny network*)');
  // 逐行 join、末尾一个换行——extraWriteDirs 为空时不留空行，快照逐字节锁
  return `${rules.join('\n')}\n`;
}
