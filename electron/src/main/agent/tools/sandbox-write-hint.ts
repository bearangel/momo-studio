// electron/src/main/agent/tools/sandbox-write-hint.ts
// 沙箱写拦截检测 + 提示 + 路径提取（spec 2026-10-03 §5.2）——纯函数，子进程
// （shell 结果 append 提示段）与主进程（writeBlocked 事件检测）双端复用。
// 通用化：HOME 特征从触发必要条件降级为提取辅助（任何工作空间外写拒绝都触发）；
// 新增路径提取器与「显示即所授」归一规则。
// 自启动位置剔除（2026-12-19 设计 §5.3）：LaunchAgents / shell 启动文件没有授权出口，
// 被拦路径只含它时不弹授权卡、只附固定提示。判定只住在这里，不许各写一份：不带 tag
// 的核心是 splitProtectedWrite（提取 → 剔 → 归一 → 空判），带 tag 的封装是
// decideWriteBlock；子进程三处收尾与主进程迟到兜底都调它们（2026-12-21 评审修复：
// 此前两处调用点各拼了一份同形的管线，任何一份单独演化都无声）。文件写侧不在这里判——住
// sandbox/policy.ts 的 isProtectedWritePath（叶子模块，import 不了本文件），由 WorkspaceFS 的
// 写模式调用；命中规则与此处的 splitProtectedPaths 相同，两份由 tests/sandbox/policy.test.ts
// 的同步锁钉成同一个答案（Task 4b；darwin 上的 NFC 归一化两侧同调 policy.ts 的 nfcIfDarwin——
// 2026-12-22 整分支评审修复波 A10）。
import fs from 'node:fs';
import path from 'node:path';
import { autostartProtectedPaths, nfcIfDarwin } from '../../sandbox/policy';

/** 写拒绝签名（合并扫描 stderr+stdout——cargo 家族错误打 stdout，实录教训） */
const WRITE_DENY_SIGNATURES: readonly RegExp[] = [
  /EPERM/i,
  /Operation not permitted/i,
  /Permission denied/i,
  /Read-only file system/i,
];

/** 沙箱化 tag 前缀（seatbelt/bwrap；win/plain/unsandboxed 不检） */
const SANDBOXED_TAG = /^(?:seatbelt|bwrap)\//;

/** full-disk 写域 tag 段（sandbox/index.ts 的 /fdw 后缀）：全盘写已放开，剩余拒绝只可能是
 *  **不可授予**的受保护路径（OS 核心目录 / 密钥遮蔽）——授权卡没有可授予对象。不排除的话，
 *  `ls ~` 这类只读命令撞到 .ssh/.kube 读遮蔽就会被误判成「写拦截」并挂起等授权
 *  （2026-11-30 验收实录：full-disk 下弹两张 bash 写授权、命令挂起 66 秒）。 */
const FULL_DISK_TAG = /\/fdw(?:\/|$)/;

/** 路径 token：绝对路径（负向后顾防 ~/x、URL、变量拼接形态误吞） */
const PATH_TOKEN = /(?<![\w~])(\/[^\s'"`:,;|<>()[\]]+)/g;

/**
 * 工具错误行 `<path>: <errno 文案>` 的路径捕获（相对/绝对皆可；取 errno 冒号前
 * 紧邻 token——兼容 sed 的 `couldn't open temporary file <path>: <errno>` 多词形态）。
 * 2026-10-14 后台链授权卡死根因配套：workspace 相对路径写目标（mkdir out/、
 * cmd > file.txt）产生 `mkdir: out: Operation not permitted` 形态——旧 PATH_TOKEN
 * 只认绝对路径 → 提取空 → 授权卡「未能定位」+ 拒绝记忆键塌缩成通配键。
 * errno 词后面紧跟冒号的不是这种形态（2026-12-22 整分支评审修复波 A11）：Node 的报错行
 * `Error: EPERM: operation not permitted, open '<路径>'` 是 `<词>: <错误码>: <说明>`——不加排除的话
 * `Error` 被当成冒号前的路径、按 cwd 归一成 <cwd>/Error（自启动位置写失败时 protectedOnly 判不成，
 * 给工作空间目录弹卡而不是附固定提示；普通路径写失败时授权目录里多出工作空间）。真正的工具错误行
 * errno 文案在行尾（`mkdir: out: Operation not permitted`），不受影响；被排除的行路径交给后面的
 * 绝对路径 token 提取（引号里的那一个）。cargo / rustup 的 `error: Permission denied (os error 13)`
 * 是另一种形态（errno 后跟括注、没有第二处冒号可辨），不在这条排除的范围内。
 * 这条排除在理论上的代价：`<相对路径>: <errno 文案>: <补充说明>` 这种「相对路径 + errno 后面还有冒号
 * 文案」的行同样被排除，那个相对路径提取不到（改前提取得到）。不知道有哪个工具这样输出，既有夹具里
 * 也没有；真遇到时按「签名命中但提取不到路径」走——blocked、dirs 空（授权卡定位不到目标的降级路径），
 * 不会静默放行。
 */
const UTILITY_ERROR_PATH =
  /(?:^|\s)([^\s:]+):\s*(?:Operation not permitted|Permission denied|Read-only file system|EPERM)(?!:)/;

/** 只从「错误相关行」提路径：签名/失败动词所在行 */
const ERROR_LINE = /(error|caused by|failed|cannot|denied|not permitted|permission|read-only)/i;

export function detectWriteBlocked(tag: string, stderr: string, stdout = ''): boolean {
  if (!SANDBOXED_TAG.test(tag)) return false;
  // full-disk 写域：写已全盘放开，剩余拒绝是不可授予的受保护路径（见 FULL_DISK_TAG 注释）
  if (FULL_DISK_TAG.test(tag)) return false;
  const combined = `${stderr}\n${stdout}`;
  return WRITE_DENY_SIGNATURES.some((re) => re.test(combined));
}

/**
 * 提取被拦路径（最多 3 条）。cwd 提供时，相对路径按 cwd 归一为绝对路径
 * （workspace 相对写目标的主形态）；缺省时相对 token 跳过（保持旧行为）。
 */
export function extractBlockedPaths(
  command: string,
  stderr: string,
  stdout = '',
  cwd?: string,
): string[] {
  const combined = `${stderr}\n${stdout}`;
  if (!WRITE_DENY_SIGNATURES.some((re) => re.test(combined))) return [];
  const out: string[] = [];
  const resolveToken = (raw: string): string | null => {
    if (raw.startsWith('/')) return raw;
    if (cwd !== undefined && raw.length > 0 && !raw.startsWith('-')) {
      return path.resolve(cwd, raw);
    }
    return null; // 相对路径无 cwd 语境：跳过
  };
  const collect = (text: string): void => {
    for (const line of text.split('\n')) {
      if (!ERROR_LINE.test(line)) continue;
      // 先按工具错误格式捕获（相对/绝对皆可，路径完整性优于裸 token 扫描）
      const utilMatch = UTILITY_ERROR_PATH.exec(line);
      if (utilMatch !== null && utilMatch[1] !== undefined) {
        const resolved = resolveToken(utilMatch[1]);
        if (resolved !== null && !out.includes(resolved)) out.push(resolved);
        if (out.length >= 3) return;
      }
      for (const m of line.matchAll(PATH_TOKEN)) {
        const p = m[1];
        if (p === undefined) continue;
        if (!out.includes(p)) out.push(p);
        if (out.length >= 3) return;
      }
    }
  };
  collect(stderr);
  collect(stdout);
  if (out.length < 3) collect(command); // 命令参数兜底（写命令目标）
  return out.slice(0, 3);
}

/**
 * 永不接受为授权目录的系统根（精确命中；子路径不受限——/opt/homebrew 合法）。
 * 终审 I4：错误行里的工具路径（/usr/bin/cc 等）上溯会到这些根——拒绝展示。
 */
const SYSTEM_ROOT_DENYLIST: ReadonlySet<string> = new Set([
  '/', '/bin', '/sbin', '/etc', '/var', '/usr', '/usr/bin', '/usr/sbin', '/usr/lib',
  '/opt', '/System', '/Library', '/private/etc', '/private/var',
]);

/** realpath 优先、resolve 兜底（与授权存储侧 toolchain-grant.realpathOrResolve 同一归一） */
function normalizeRealPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p); // 词法消解 ..（不存在路径的真实语义）
  }
}

/**
 * 归一（spec §5.2 显示即所授）：HOME 下路径归并到 HOME 第一级；非 HOME 取最近
 * 存在的**目录**祖先。产出统一走 realpath/resolve 归一——保证「卡上显示 ==
 * KV 存储 == profile 生效」三者同一字符串（终审 C1：symlink/.. 伪装下显示 A
 * 实授 realpath(A) 的欺骗面必须在此消灭）。系统根目录拒绝（终审 I4）。
 */
export function normalizeGrantDirs(paths: string[], home: string): string[] {
  const out: string[] = [];
  for (const raw of paths) {
    let dir: string | null = null;
    if (raw.startsWith(`${home}/`)) {
      const firstSeg = raw.slice(home.length + 1).split('/')[0];
      if (firstSeg !== undefined) dir = path.join(home, firstSeg);
    } else {
      let cur = raw;
      while (cur !== '/' && cur !== '') {
        try {
          const st = fs.statSync(cur);
          if (st.isDirectory()) {
            dir = cur; // 只接受目录（文件命中继续上溯——终审 I4）
            break;
          }
        } catch {
          // 不存在 → 继续上溯
        }
        const next = path.dirname(cur);
        if (next === cur) break;
        cur = next;
      }
    }
    if (dir === null || dir === '') continue;
    const normalized = normalizeRealPath(dir);
    if (SYSTEM_ROOT_DENYLIST.has(normalized)) continue;
    if (!out.includes(normalized)) out.push(normalized);
    if (out.length >= 3) break;
  }
  return out;
}

export const WRITE_BLOCKED_HINT =
  '⚠ 工作空间外路径写入被沙箱拦截。系统已弹出授权卡并暂停等待用户处置：用户放行后本命令会自动重试；用户拒绝时你会收到明确的拒绝结果。请勿用临时目录或缓存重定向绕过，也勿在等待期间尝试其他写入路径。';

/**
 * 授权目录覆盖判定（2026-10-15 会话验收 P1-3 修复）：dir 被授权当且仅当
 * 精确等于某授权目录，或是其子路径（`g + '/'` 前缀）——与 OS 沙箱 profile 层
 * 的 subpath 语义对齐。旧成员判定（includes）下「授权 /private/tmp 后写
 * /private/tmp/子目录 再弹卡」双层语义不一致（等待循环比 OS 层更严）。
 * 两侧均经 realpath 归一（normalizeGrantDirs / expandToolchainDirs），精确比对可靠。
 */
export function isDirCovered(dir: string, granted: readonly string[]): boolean {
  return granted.some((g) => dir === g || dir.startsWith(g.endsWith('/') ? g : `${g}/`));
}

export const PROTECTED_WRITE_HINT =
  '⚠ 这是自启动位置（LaunchAgents 或 shell 启动文件），沙箱始终不允许 Agent 写入，授权卡也放不开。需要改动请直接告诉用户要改什么；不要换路径、换工具或经别的程序绕过。';

/**
 * 把提取到的被拦路径分成「自启动位置」与「其余」（2026-12-19 设计 §5.3）。自启动位置
 * 两种写域下都拒写、没有授权出口——授权卡放不开它，弹了只会空转到轮次上限，所以它
 * 不进授权候选。命中 = 精确等于清单条目，或是它的子路径（清单里文件与目录混排，
 * `x + '/'` 前缀对两者都成立；`~/.zshrc.bak` 这类同前缀的邻居不算）。`others` 是未命中的
 * 原样路径，留给授权。生产里只由下面的 splitProtectedWrite 调它——四处调用点都经那一个
 * 核心（单测直接断言规则）。
 * 反向规则（残留修复 R2，2026-12-22）：归一后的路径是某个条目的**真祖先**（`entry.startsWith(p + '/')`）
 * 同样算受保护——与文件写侧 isProtectedWritePath 的反向规则同一判法（tests/sandbox/policy.test.ts 的
 * 同步锁）。整分支评审修复波 A1 起 profile 对条目的真祖先目录（`~`、`~/Library`、`~/.config`、
 * `~/.config/fish`）各有一条 literal 写 deny（堵目录改名落位）：对祖先目录自身的操作
 * （`mkdir ~/.config`、`xattr -w … ~/.config`、`touch ~`、`cp -Rp src/. ~/` 的 `utimensat` 给出的 `~/.`）
 * 被内核拒绝，报错行给的就是祖先路径——只认正向的话它们被判成普通越界，默认写域下弹 `~/.config` 或 `~` 的
 * 授权卡；用户放行后 allow 排在 literal deny 之前、仍 EPERM，空转到轮次上限（一张放不开的死卡）。
 * 比较前两侧都做词法消解（`path.resolve`：`.` / `..` 段与尾部分隔符——`<home>/.` 才等于家目录）与
 * 下面的 Unicode 归一化；两者都只用于比较。
 * Unicode 归一化（2026-12-22 整分支评审修复波 A10）：darwin 上两侧一起归一到 NFC 再比——与文件写侧的
 * isProtectedWritePath 同一个 nfcIfDarwin、同一个判法（tests/sandbox/policy.test.ts 的同步锁）。APFS 归一化
 * 不敏感，家目录名含可分解字符时 HOME 取 NFC、错误行里的路径用 NFD 拼写（或反过来）是同一个目录；只做
 * 精确比较的话提示层认不出，自启动位置的写失败照常走授权卡。归一化只用于比较：others 保留原拼写。
 * 大小写不折——bash 侧由 seatbelt 在内核层拦，提示层对大小写变体的认定是另一回事（评审 M9 只记文档）。
 */
export function splitProtectedPaths(
  paths: string[],
  protectedPaths: readonly string[],
): { others: string[]; protectedHit: boolean } {
  const protectedFolded = protectedPaths.map((x) => nfcIfDarwin(path.resolve(x)));
  const others: string[] = [];
  let protectedHit = false;
  for (const p of paths) {
    const folded = nfcIfDarwin(path.resolve(p));
    const hit = protectedFolded.some(
      (x) => folded === x || folded.startsWith(`${x}/`) || x.startsWith(`${folded}/`),
    );
    if (hit) protectedHit = true;
    else others.push(p);
  }
  return { others, protectedHit };
}

/**
 * 写拦截判定里不带 tag 的核心——四处调用点共用的那一份（2026-12-21 评审修复：此前
 * 两处调用点各拼了一份同形管线）。提取被拦路径 → 剔掉自启动位置 → 归一剩下的；确实
 * 命中过自启动位置、且剩下的归一后为空，才算 protectedOnly。
 * 顺序不可换（先剔再归一）。反向规则（R2）落地后要紧的是这一类：`~/.config/<x>`、`~/Library/<x>`
 * 这类与条目无关的普通路径归一后是 HOME 第一级的 `~/.config` / `~/Library`——它们本身是条目的祖先，
 * 先归一的话这些**可授权**的路径会被当成自启动位置剔掉、不弹卡。文件形态（`~/.zshrc`）归一后仍是
 * 它自己；bash 错误行 `/bin/bash: /Users/u/.zshrc: Operation not permitted` 里顺带提取出的 `/bin/bash`
 * 噪声，两种顺序下都不被清单命中、归一后被系统根拒绝清单丢掉，与判定无关。
 * tag 条件不在这里：前台与显式后台由 decideWriteBlock 加，读取门控与迟到兜底的入口各有
 * 一道沙箱化 tag 的门。text 是检测文本（子进程传 stderr + '\n' + stdout，主进程传整段
 * 工具结果）；cwd 提供时相对路径按它归一，缺省时相对 token 跳过。
 */
export function splitProtectedWrite(
  command: string,
  text: string,
  cwd: string | undefined,
  home: string,
): { dirs: string[]; protectedOnly: boolean } {
  const extracted = extractBlockedPaths(command, text, '', cwd);
  const { others, protectedHit } = splitProtectedPaths(extracted, autostartProtectedPaths(home));
  const dirs = normalizeGrantDirs(others, home);
  return { dirs, protectedOnly: protectedHit && dirs.length === 0 };
}

export interface WriteBlockDecision {
  /** 按写拦截处理：上报、等授权、附 WRITE_BLOCKED_HINT */
  blocked: boolean;
  /** blocked 时给授权卡的归一目录候选（非 blocked 恒空） */
  dirs: string[];
  /** 沙箱拒绝的被拦路径只含自启动位置：不弹卡，结果尾部只附 PROTECTED_WRITE_HINT */
  protectedOnly: boolean;
}

/**
 * 一次命令收尾的写拦截判定（子进程前台收尾与显式后台握手形态 A 共用）= 核心判定
 * （splitProtectedWrite）加 tag 条件。protectedOnly 只在沙箱化 tag 下成立，且不看写域：
 * full-disk 写域下自启动位置同样拒写——签名检测对 full-disk 不触发，提示照附，所以这里
 * 用 SANDBOXED_TAG 而不是复用 detectWriteBlocked 的结论。宽松模式（unsandboxed:*）下没有
 * 沙箱，同样的 EPERM 是真实的文件系统权限，「沙箱始终不允许 Agent 写入」是假话——不附
 * （2026-12-21 控制者裁定）。
 */
export function decideWriteBlock(
  tag: string,
  command: string,
  stderr: string,
  stdout: string,
  cwd: string | undefined,
  home: string,
): WriteBlockDecision {
  const core = splitProtectedWrite(command, `${stderr}\n${stdout}`, cwd, home);
  const protectedOnly = SANDBOXED_TAG.test(tag) && core.protectedOnly;
  const blocked = detectWriteBlocked(tag, stderr, stdout) && !protectedOnly;
  return { blocked, dirs: blocked ? core.dirs : [], protectedOnly };
}
