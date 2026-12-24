// electron/src/main/sandbox/macos.ts
// Seatbelt profile 渲染（2026-12-19 设计 §5「默认放行、只拒核心」，取代 2026-09-10
// 设计 §5.3 的默认拒绝剖面）。profile 以 (allow default) 居首，后面只写拒绝与写域的
// 放行——没点名的操作按构造可用，不再有兼容性长尾。快照锁字符串
//（tests/sandbox/macos.test.ts），真实 sandbox-exec 的行为锁与主机验收负责真机迭代。
//
// 规则顺序固定。设计 §3 的四条核心加 2026-12-24 的核心 5（设计 §5.2），各对应一段：
//   1. 别毁数据——写域两态二选一。confined：先 (deny file-write* "/")，再放行
//      workspace / tmp / /private/tmp、/dev/null 与 /dev/ptmx、伪终端节点 /dev/ttys*、
//      动态授权目录逐条；full-disk：不写全盘行（(allow default) 已放开），只保留七个
//      系统目录 deny → 凭据目录写 deny → /usr/local re-allow。
//   2. 别泄密——凭据目录逐条 (deny file-read*)，紧跟 (allow default)。
//   3. 别越权、别留后门——自启动位置逐条 (deny file-write*)，两种写域都渲染、没有
//      授权出口；其后 (deny appleevent-send)，不向沙箱外的应用发 Apple Events。
//   4. 别伤沙箱外——(deny signal) 之后只放行 self / children / same-sandbox。
//   5. 别替沙箱外出面启动——系统的应用启动服务默认拒（allowOpenExternal === false 时
//      OPEN_EXTERNAL_DENY_SERVICES 逐条 (deny mach-lookup (global-name "…"))）；用户同意
//      （设置开关或申请卡）后放行。这是第一条可由用户同意放开的核心（2026-12-24 设计 §5.2）。
//
// 四条顺序约束（Seatbelt 后匹配优先——次序即正确性）：
//   1. (allow default) 恒居首，之后的规则才压得住它；
//   2. 信号先 (deny signal) 再放行三个目标——只写 (deny signal (target others)) 无效，
//      2026-12-18 实测仍能杀掉沙箱外进程；
//   3. 自启动 deny（含祖先目录的 literal deny）排在全部写 allow 之后，含动态授权与 /usr/local
//      re-allow——早于任何一条 allow 都会被后匹配的 allow 压掉；
//   4. 网络关时 (deny network*) 追加且恒为最后一条；网络开时不写任何 network 规则
//      （靠默认放行）。(deny appleevent-send) 固定在信号段之后、network 规则之前。
//      核心 5 的三条 mach-lookup deny 位置同样固定：在 (deny appleevent-send) 之后、
//      network 规则之前（mach-lookup 与文件、网络操作正交，次序不影响结果，固定为可读与快照稳定）。
//（以上四条与 AGENTS.md「架构关键点」② 的四条一一对应，改一处同步另一处。）
//
// 已知边界（设计 §12，本轮不收敛）：除核心 5 的三条外，其余 mach-lookup 服务仍全放行
//（设计 §10 第 10 条）——macOS 关键服务（securityd /
// keychaind 等）经 Mach 端口而非文件系统访问 Keychain，上面的 file-* 规则只管文件系统
// 路径、挡不住服务侧路径；收敛到服务白名单需逐服务真机验证 deny 影响面，另行立项。
import { FULL_DISK_WRITE_DENY_DARWIN, FULL_DISK_WRITE_REALLOW, OPEN_EXTERNAL_DENY_SERVICES } from './policy';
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
  const rules: string[] = [
    '(version 1)',
    '(allow default)',
    // 核心 2：凭据目录不可读，逐条（清单来自 policy.ts 的 sensitiveCandidates）
    ...policy.sensitiveDirs.map((d) => `(deny file-read* ${subpath(d)})`),
    // 核心 1：写域两态二选一
    ...(policy.writeScope === 'full-disk'
      ? [
          // 全盘写已由 (allow default) 放开，只收窄：系统目录（清单不得增删）→ 凭据目录
          //（主机实证 file-read* deny 不拦写——新建 / 覆写 / 整目录替换三向量穿透，
          // 终审 F1）→ /usr/local re-allow（Intel homebrew / 手装工具惯常位置）
          ...FULL_DISK_WRITE_DENY_DARWIN.map((d) => `(deny file-write* ${subpath(d)})`),
          ...policy.sensitiveDirs.map((d) => `(deny file-write* ${subpath(d)})`),
          `(allow file-write* ${subpath(FULL_DISK_WRITE_REALLOW)})`,
        ]
      : [
          // 先拒全盘写，再逐项放行可写面：workspace / 系统临时目录 / /private/tmp，
          // /dev/null（shell 重定向惯用法 2>/dev/null）与伪终端节点 /dev/ptmx、/dev/ttys*，
          // 动态授权目录逐条（刻意不做磁盘存在性过滤——授权即生效，spec §9）
          `(deny file-write* ${subpath('/')})`,
          `(allow file-write* ${subpath(policy.workspaceDir)} ${subpath(policy.tmpDir)} ${subpath('/private/tmp')})`,
          `(allow file-write* ${literal('/dev/null')} ${literal('/dev/ptmx')})`,
          '(allow file-write* (regex #"^/dev/ttys[0-9]+"))',
          ...policy.extraWriteDirs.map((d) => `(allow file-write* ${subpath(d)})`),
        ]),
    // 核心 3：自启动位置不可写——必须在全部写 allow 之后（含上方的动态授权与
    // re-allow）。全部用 subpath：文件路径上 subpath 只匹配它自己，目录则连内容一起；
    // 不做磁盘存在性过滤，目录不存在时也要挡住「创建它」（设计 §5.3）
    ...policy.protectedWritePaths.map((d) => `(deny file-write* ${subpath(d)})`),
    // 核心 3 续：条目的真祖先目录各一条 literal deny（2026-12-22 整分支评审 I1）。rename(2)
    // 只在源路径与目标路径两个路径上授权——把备好的目录整体改名到条目的父 / 祖先目录上，
    // 授权落在祖先路径上、不碰任何条目路径，上面的逐条目 deny 盖不住、全程没有 EPERM。
    // 用 literal 不用 subpath：只命中这一个路径，建子项（touch ~/newfile、mkdir
    // ~/.config/newdir）的授权落在子路径上、照常。清单由 policy.ts 从条目清单派生。
    ...policy.protectedWriteAncestorDirs.map((d) => `(deny file-write* ${literal(d)})`),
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
