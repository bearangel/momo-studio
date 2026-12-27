// electron/src/main/agent/tools/shell-tools.ts
// Bash 执行工具：workspace 内自由 shell + 黑名单 + 环境变量白名单 + 截断 + 超时。
//
// 设计要点：
//   - v2.4：OS 沙箱接入（spec §5.2）——spawn 参数经 resolveShellSpawn 三态决策：
//     wrapped（bwrap/sandbox-exec 包裹）/ plain（permissive 降级直跑，结果带
//     unsandboxed 标记）/ blocked（strict 且不可用，spawn 前抛错含安装指引）。
//   - 初始 cwd 固定为 ctx.workspaceDir：spawn 直接传 cwd，LLM 传的相对路径默认
//     落在 workspace 内；但 cwd 只锁**起点**、不锁可达范围——win32 无 OS 沙箱时
//     命令内 `cd C:\` 会成功，posix 沙箱也只拦敏感读与 workspace 外写。不要把它
//     当成「cd 越不了界」的防线。每条命令独立 shell（`bash -c '<cmd>'`），cd 不持久。
//   - 命令黑名单在 spawn 前拦截：rm -rf 根/家目录、mkfs、dd 写设备、fork bomb、
//     改写 /etc/passwd|shadow|sudoers、chmod -R /、关机重启。命中即抛错，由
//     调用方转成 tool result。git 命令全量放行（2026-11-20 拍板：git 工具域
//     下线，reset/revert/push 等全量操作经 bash 执行，命令级审计兜底）。
//   - 环境变量白名单（两套清单在 shell-background.ts 的 POSIX_ALLOWED_ENV / WIN32_ALLOWED_ENV）：
//     posix 只传 PATH/HOME/USER/TERM 等基础变量（大小写敏感）；win32 只传
//     Path/PATHEXT/SystemRoot/TEMP/USERPROFILE 等（**没有 HOME**，大小写不敏感）。
//     API key/token 一律不传入子进程；额外注入 WORKSPACE_DIR / MOMO_STUDIO_AGENT。
//   - 输出截断：stdout/stderr 各 10KB（OUTPUT_LIMITS），超长追加截断标记。
//   - 超时：默认 30s，最大 120s，到点不杀进程——登记一条后台命令、把编号和
//     目前的输出交回模型（bgId 读取后续输出与状态；显式后台与读取见
//     shell-background.ts）；退出码非 0 不抛错，让 LLM 看到 stderr 自我纠正。

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import type { LLMToolDef } from '../llm-provider';
import type { ToolContext, ToolModule } from './types';
import { buildCatalog, type ToolCatalogEntry, type ToolMeta } from './catalog-entry';
import { OUTPUT_LIMITS } from './shared/output-truncate';
import { createUtf8Collector } from './shared/stream-decode';
import { parseStringArg } from './shared/arg-parse';
import { getSandboxState } from '../../sandbox';
import { HARD_GENERIC_HINT } from './sandbox-write-hint';
import { openHintFor } from './sandbox-open-hint';
import { formatWriteDeniedResult, formatWriteTimeoutResult } from './write-grant-wait';
import { requestPermission } from './permission-bridge';
import type { PermissionDecision } from '../../sandbox/permissions/protocol';
import type { PermissionPathAllow } from '../../sandbox/permissions/types';
import { createMemoryTail } from './background-output';
import { registerBgCommand, BG_READ_WAIT_MAX_MS, BG_DETECT_WINDOW_CHARS, type BgCommand } from './background-tasks';
import { reportProcGroupRegister, reportProcGroupExit } from './proc-group-report';
import {
  prepareShellSpawn,
  killProcessGroup,
  spawnExplicitBackground,
  readBackground,
  classifyBashDenial,
  type BgReadGateOutcome,
  type BashRunResult,
} from './shell-background';

// spawn 预备（沙箱决策 + 环境变量白名单）与 effective 桥替身随 prepareShellSpawn
// 搬进了 shell-background.ts——只被那段消费。这两个名字的既有 import 路径用
// re-export 保持（sandbox-env.test.ts / shell-tools.test.ts 不动），也避免
// shell-background 反向 import 本模块形成双向依赖。
export { buildSandboxEnv, __setNetQueryForTest, __setPermissionRequesterForTest, __resetPermissionBridgeForTest } from './shell-background';

/**
 * 命令黑名单。每条 = 危险模式 + 命中后给 LLM 的理由。
 * 模式按「具体路径 / 设备 / 系统文件」精确匹配，避免误伤 workspace 内的
 * 同名相对路径操作（如 rm -rf ./dist 不应被拦截）。
 */
const BLACKLIST_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  // rm -rf / 根目录（裸 / 后必须接空白或行尾，避免误伤 /home 等子路径写法已被其他规则覆盖）
  { pattern: /\brm\s+-[rf]+\s+\/\s*($|\s)/, reason: '禁止 rm -rf / 根目录' },
  // rm -rf /* 通配根下所有
  { pattern: /\brm\s+-[rf]+\s+\/\*/, reason: '禁止 rm -rf /*' },
  // rm -rf ~ / ~/... 家目录
  { pattern: /\brm\s+-[rf]+\s+~/, reason: '禁止 rm -rf 家目录' },
  // mkfs 任意文件系统格式化
  { pattern: /\bmkfs\b/, reason: '禁止 mkfs 格式化' },
  // dd 写块设备（if=... 任意，of=/dev/... 才拦截——读设备不危险）
  { pattern: /\bdd\s+if=.*of=\/dev\//, reason: '禁止 dd 写设备' },
  // fork bomb 经典模式 :(){ :|:& };:
  { pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&/, reason: '禁止 fork bomb' },
  // 改写系统账号 / 鉴权文件（> /etc/passwd|shadow|sudoers）
  { pattern: />\s*\/etc\/(passwd|shadow|sudoers)/, reason: '禁止改写系统账号文件' },
  // chmod -R 递归改根权限
  { pattern: /\bchmod\s+-R\s+[0-7]+\s+\/$/, reason: '禁止递归改根权限' },
  // 关机 / 重启
  { pattern: /\b(shutdown|reboot|halt|poweroff)\b/, reason: '禁止关机重启' },
  // ── Windows 危险命令（v2.4，spec §5.5；regex 大小写不敏感场景用 i flag）──
  { pattern: /\bformat(\.com)?\s+[a-z]:/i, reason: '禁止格式化磁盘卷' },
  // 双向语序：flag 在路径前（-Recurse C:\）或路径后（-Path C:\ -Recurse）均拦截；
  // [^|;&]* 限定单条命令内匹配，避免跨命令拼接误伤
  { pattern: /\b(remove-item|rm)\s+(?:[^|;&]*-recurse[^|;&]*[a-z]:\\|[^|;&]*[a-z]:\\[^|;&]*-recurse)/i, reason: '禁止递归删除盘根' },
  { pattern: /\bbcdedit\b/i, reason: '禁止修改启动配置' },
  { pattern: /\bvssadmin\s+delete\s+shadows/i, reason: '禁止删除卷影副本' },
  { pattern: /\breg\s+add\b.*\\run\b/i, reason: '禁止写自启动注册表项' },
];

/**
 * 检查命令是否被黑名单拦截。命中即抛错（错误信息含理由 + 命令前 200 字符预览）。
 * 命令在 spawn 前过此函数，避免危险命令真的进入子进程。
 */
export function assertCommandAllowed(command: string): void {
  for (const { pattern, reason } of BLACKLIST_PATTERNS) {
    if (pattern.test(command)) {
      throw new Error(`命令被黑名单拦截: ${reason}（命令前 200 字符: ${command.slice(0, 200)}）`);
    }
  }
}

/** 把 v 钳制到 [min, max] 区间。timeoutMs 越界时归一化到合法范围。 */
function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * ShellTools —— bash 工具模块。v1.5 Task 8 引入。
 *
 * 工具名：bash。参数五个：command（执行形态必填）、timeoutMs（前台等待上限，默认
 * 30000，最大 120000——到点未结束转入后台，不杀进程）、run_in_background（显式后台，
 * 立即返回编号）、bgId + waitMs（读取后台命令的后续输出与状态）。返回格式：前台
 * 结算以 `exit_code: <code>` 开头；转后台结算以 `exit_code: null` 开头并附编号与
 * 读取指引；后接 stdout / stderr / 截断标记。
 */
// 类外常量（Tier 划分见 spec §3）：
/** 等待轮次上限（防病态多目录逐个拦导致 N×120s 拉长；正常两轮内收敛） */
const WRITE_WAIT_MAX_ROUNDS = 3;

const SHELL_CATALOG_META: Record<string, ToolMeta> = {
  bash: { displayName: '终端命令', category: 'Shell', categoryEmoji: '💻', defaultOn: false, riskNote: '任意代码执行' },
};

/**
 * 描述首句（平台无关）：命令在哪个工作目录执行。沙箱姿态由各平台分支紧跟其后
 * 追加（posix 用 bwrap/seatbelt 事实，win32 用「无 OS 沙箱」事实）。
 */
const SHELL_DESC_BASE_COMMON_INTRO = '在 workspace 根目录执行 shell 命令';

/**
 * 描述公共段（平台无关）：前台等待与到点转后台 / 显式后台指引 / 截断 / 退出码 /
 * 每条命令独立 shell。这类说明三平台一致，也是 brief 要求逐字保留的部分。
 */
const SHELL_DESC_BASE_COMMON =
  '默认在前台等待 30s（timeoutMs 可调，最长 120s）；到点还没结束不会杀进程，而是转入后台并返回编号——之后用 bgId 读取它的后续输出与退出状态。不会自行结束的命令（服务、dev server、watch）和已知很耗时的命令，直接传 run_in_background: true。stdout+stderr 每次各截断 10KB。退出码非 0 不抛错。每条命令独立 shell，cd 不持久。';

/**
 * POSIX 专属：沙箱姿态（bwrap/seatbelt 语义）——读面、写域两态、网络双态。
 * 写域同时陈述两种设置、不跟着设置变：工具描述在 runtime 子进程启动时定稿一次，
 * 子进程读不到设置，写域只在每次 bash 调用时经授权桥到达（spec 2026-12-19 附录 A
 * 的 R1）——所以文案指向命令结果里 `sandbox:` 一行的 `/fdw` 标记（sandbox/index.ts
 * 的 full-disk 写域 tag）。
 * win32 无 OS 沙箱（resolveShellSpawn 走 kind:'plain'）——这段挂到 win32 描述上
 * 就是给模型错误事实。
 */
const SHELL_DESC_BASE_POSIX_SANDBOX =
  '（受 OS 沙箱约束：读全盘但凭据目录不可读；能写哪里取决于设置里的「文件写入范围」——「仅工作空间」时只能写 workspace 与临时目录，「整台电脑」时可写绝大多数位置、系统目录与凭据目录除外，命令结果里 sandbox 一行带 /fdw 即为「整台电脑」；网络出站按沙箱设置双态——永久允许（默认）/拒绝）。需要打开网页时用 browser_navigate 等浏览器工具。';

/**
 * POSIX 专属：进程组存活语义（含 & 启动的后台进程与转入后台的命令）。win32 无进程组
 * 语义（超时杀树走 taskkill），`&` 是调用运算符而非后台化——同样不得出现在 win32
 * 描述里。ps 与发信号的事实按平台不同，不写在这里：linux 上两者都可用、无需说明；
 * macOS 的事实见 SHELL_DESC_DARWIN_FACTS。
 */
const SHELL_DESC_BASE_POSIX_PROCESS =
  'bash 启动的所有进程（含 & 启动的后台进程与转入后台的命令）都在本回合内有效，回合结束时由平台统一回收；要留到后续回合的服务用 process_keep 保留——不要依赖未经保留的后台服务（下回合需重启）。';

/**
 * darwin 专属：只在 macOS 沙箱内成立的事实（沙箱「默认放行、只拒核心」设计
 * spec 2026-12-19 §8.1）。linux 上 ps 与 kill 都可用、没有 LaunchAgents 与
 * osascript——这一段不得出现在 linux 描述里（有逐字锁）。四项事实各对应设计 §8.1：
 * ① ps / sudo / top 等 setuid 程序与 launchctl 不可用——§8.1 第 3 条（seatbelt 自身
 *    解不了的限制，§5.5：即使 `(allow default)` 仍不可用）；
 * ② 可以给自己启动的子进程发信号、给沙箱外的进程发信号会被拒——§8.1 第 3 条
 *    （信号只放行 self / children / same-sandbox，§5.4）；
 * ③ 自启动位置（LaunchAgents 与 shell 启动文件）不可写、改动交给用户——§8.1 第 4 条
 *    （两种写域下都拒、没有授权卡出口，§5.3）；
 * ④ 不能用 osascript 让其它应用替自己干活——§8.1 第 5 条（Apple Events 被拒，§5.6）。
 */
const SHELL_DESC_DARWIN_FACTS =
  'macOS 沙箱内 ps、sudo、top 等 setuid 程序与 launchctl 不可用：查自己启动的进程用 process_list，也可以用 pgrep 或 lsof。可以给自己启动的子进程发信号（如 kill $!）；给沙箱外的进程发信号会被拒。自启动位置（LaunchAgents 与 shell 启动文件）不可写，需要改动请交给用户。不能用 osascript 让其它应用替你干活。让系统打开应用、文件或网页（open、code 等）需要用户同意：先用 request_open_external 申请；命令结果 sandbox 一行带 /open 即为已同意；未同意时 open 会失败，code 等命令行可能没有任何报错。';

/** posix 白名单提示：posix 清单含 PATH/HOME/USER/TERM…（大小写敏感，见 shell-background.ts 的 POSIX_ALLOWED_ENV） */
const SHELL_DESC_ENV_HINT_POSIX =
  '环境变量是受限白名单：只传 PATH/HOME 等基础变量，不要依赖 PATH 以外的自定义变量（自设的 API key 等取不到，需要时走专用工具）。';

/**
 * win32 白名单提示：清单是 Path / PATHEXT / SystemRoot / TEMP / USERPROFILE… 且
 * **没有 HOME**（见 shell-background.ts 的 WIN32_ALLOWED_ENV，环境变量名大小写不敏感）。
 */
const SHELL_DESC_ENV_HINT_WIN32 =
  '环境变量是受限白名单：只传 Path / PATHEXT / SystemRoot / TEMP / USERPROFILE 等基础变量（没有 HOME），不要依赖白名单以外的自定义变量（自设的 API key 等取不到，需要时走专用工具）。';

/**
 * win32 沙箱姿态：无 OS 沙箱，命令以当前用户权限直跑（spec §5.5 甲方案——
 * 只把事实告诉模型）。三种 shell 形态共用。
 */
const WIN32_DESC_SANDBOX =
  '（Windows 无 OS 沙箱：命令以当前用户权限直接执行，可读全盘、写入受系统文件权限约束，网络出站不做拦截；初始工作目录是 workspace 根，命令内仍可 cd 到其他目录；需要网页内容时用 browser_navigate 等浏览器工具——启系统浏览器拿不到结果）。';

/** win32 写文件标准写法（spec §5.2c 只教不改）——三种 shell 形态共用 */
const WIN32_DESC_WRITE_FILE_HINT =
  '写文本文件（HTML/JSON/CSV/脚本）用无 BOM 的 UTF-8：[System.IO.File]::WriteAllText($path, $content, [System.Text.UTF8Encoding]::new($false))；不要用 > / Out-File 写文件——不同 PowerShell 版本默认编码不同（PS 5.1 会写成带 BOM 的 UTF-8 或 UTF-16LE），下游工具可能读不了。';

/**
 * win32 的 shell 事实段：按实测 shell 分支，避免对 pwsh 7 硬写「不支持 &&」
 *（sandbox/windows.ts 的 detectWindowsShell 优先 pwsh.exe，pwsh 7 支持 &&）。
 * 探测态为 null（子进程尚未探测）或未知值时：说明实际回退到 powershell.exe 并按
 * 5.1 语法给默认建议，同时保留 $PSVersionTable 自检作为兜底。
 */
function win32ShellSection(detectedShell: string | null): string {
  if (detectedShell === 'pwsh.exe') {
    return '运行环境是 PowerShell 7（pwsh.exe），不是 bash：支持 && 串联；路径分隔符是 \\，反引号是转义符；输出已按 UTF-8 解码；node / python / npm / git 可直接调用。';
  }
  if (detectedShell === 'powershell.exe') {
    return '运行环境是 Windows PowerShell 5.1（不是 bash、不是 pwsh）：串联用 ;，不支持 &&；路径分隔符是 \\，反引号是转义符；输出已按 UTF-8 解码；node / python / npm / git 可直接调用。';
  }
  // 未探测（或未知值）：sandbox/index.ts 的 win32 分支此时实际回退到 powershell.exe，
  // 所以按 5.1 语法给默认建议；版本自检保留为兜底（确认是 7+ 就可用 &&）。
  return '运行环境是 Windows PowerShell（不是 bash）：探测完成前实际回退到系统自带的 powershell.exe（5.1），因此默认按 5.1 语法写命令——串联用 ;，不支持 &&；可先跑 $PSVersionTable.PSVersion 确认版本，主版本 ≥ 7 则支持 && 串联。路径分隔符是 \\，反引号是转义符；输出已按 UTF-8 解码；node / python / npm / git 可直接调用。';
}

/**
 * 按平台 + 实测 shell 生成 bash 工具描述（spec 2026-11-02 §5.5）。
 * 纯函数（平台经参数进入，不读 process.platform）——单测直接锁各分支文案。
 *
 * 平台无关段（首句 + 公共段）与平台专属段（沙箱 / 进程语义 / shell 事实）分开拼：
 * posix 陈述 bwrap/seatbelt 事实并按平台分开——linux 与 darwin 只在 macOS 事实段
 * （SHELL_DESC_DARWIN_FACTS，darwin 独有）上不同；win32 只说 Windows 上成立的事实。
 *
 * @param platform 目标平台
 * @param detectedShell 探测到的 win32 shell（'pwsh.exe' / 'powershell.exe' / null=未探测）
 */
export function shellToolDescription(
  platform: NodeJS.Platform,
  detectedShell: string | null,
): string {
  if (platform !== 'win32') {
    // posix 拼接顺序（沙箱段在首句后、公共段在其后）；macOS 事实段紧跟进程生命周期段，
    // 只在 darwin 出现——linux 与 darwin 的描述只差这一段
    const darwinFacts = platform === 'darwin' ? SHELL_DESC_DARWIN_FACTS : '';
    return `${SHELL_DESC_BASE_COMMON_INTRO}${SHELL_DESC_BASE_POSIX_SANDBOX}${SHELL_DESC_BASE_COMMON}${SHELL_DESC_BASE_POSIX_PROCESS}${darwinFacts}支持 && 串联；外部程序从 PATH 解析——PATH 已并入用户登录 shell 的工具链目录（如 sdkman、homebrew），出现 command not found 通常确属未安装而非工具链不可见。${SHELL_DESC_ENV_HINT_POSIX}`;
  }
  return `${SHELL_DESC_BASE_COMMON_INTRO}${WIN32_DESC_SANDBOX}${SHELL_DESC_BASE_COMMON}${win32ShellSection(detectedShell)}${WIN32_DESC_WRITE_FILE_HINT}${SHELL_DESC_ENV_HINT_WIN32}`;
}

export class ShellTools implements ToolModule {
  getDefs(): LLMToolDef[] {
    return [{
      name: 'bash',
      description: shellToolDescription(process.platform, getSandboxState()?.windowsShell ?? null),
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '完整 shell 命令' },
          timeoutMs: { type: 'number', description: '前台等待上限毫秒，默认 30000，最大 120000；到点未结束转入后台，不杀进程' },
          run_in_background: { type: 'boolean', description: 'true 时不等前台窗口，立即转入后台并返回编号（服务 / dev server / watch / 已知很耗时的命令）' },
          bgId: { type: 'string', description: '读取后台命令：传入 bash 返回的后台命令编号（如 "bg-3f9a2c"），与 command 二选一；返回尚未读过的输出与状态' },
          waitMs: { type: 'number', description: '配合 bgId：最多等待新输出或结束的毫秒数，默认 0，最大 120000；等待一条还在运行的命令时建议带上，不必反复空轮询' },
        },
        // 不标 required：执行形态必填 command、读取形态（bgId）不能带 command——
        // 两种调用形态没有无条件必填的参数，校验由 execute 自己做（缺 command
        // 的人话报错有既有用例锁住）。
      },
    }];
  }

  getCatalog(): ToolCatalogEntry[] {
    return buildCatalog(this.getDefs(), SHELL_CATALOG_META);
  }

  handles(name: string): boolean {
    return name === 'bash';
  }

  async execute(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    if (name !== 'bash') throw new Error(`未知 shell 工具: ${name}`);

    // 读取分支（先于 command 解析：读后台命令时 command 必须缺席，二选一）。
    if (args.bgId !== undefined) {
      if (typeof args.bgId !== 'string') throw new Error('参数 "bgId" 必须是字符串（bash 返回的后台命令编号，如 "bg-3f9a2c"）');
      if (args.command !== undefined) throw new Error('command 与 bgId 只能传一个：要读后台命令就只传 bgId');
      if (args.run_in_background !== undefined || args.timeoutMs !== undefined) {
        throw new Error('读取后台命令（bgId）时不要传 run_in_background / timeoutMs；等待用 waitMs');
      }
      const waitMs = clamp(typeof args.waitMs === 'number' ? args.waitMs : 0, 0, BG_READ_WAIT_MAX_MS);
      return readBackground(args.bgId, waitMs, ctx, (cmd) => this.gateEndedCommand(cmd, ctx));
    }

    const command = parseStringArg(args.command, 'command');
    // run_in_background 非布尔值（模型传 "true" 字符串等）报人话错——静默忽略会让
    // 想进后台的命令走前台路径
    if (args.run_in_background !== undefined && typeof args.run_in_background !== 'boolean') {
      throw new Error('参数 "run_in_background" 必须是布尔值');
    }
    // timeoutMs：未传或非 number 走默认 30s；越界时 clamp 到 [1s, 120s]。
    const timeoutMs = clamp(typeof args.timeoutMs === 'number' ? args.timeoutMs : 30000, 1000, 120000);

    // 黑名单拦截先于 spawn，命中即抛错（调用方转成 tool result 反馈给 LLM）。
    assertCommandAllowed(command);

    // 显式后台（run_in_background: true）：不走前台等待，spawn 后经握手窗口结算
    // （timeoutMs 在这条路径下不起作用——忽略）。结果同样交给下面的写拦截等待
    // 循环：握手窗口内启动就退出且命中签名时 blocked: true，授权后的重执行
    // 也仍是显式后台。
    const runOnce = (allows: PermissionPathAllow[] = []): Promise<BashRunResult> =>
      args.run_in_background === true
        ? spawnExplicitBackground(command, ctx, undefined, allows)
        : this.bashOnce(command, timeoutMs, ctx, undefined, allows);

    // 写门控：首轮被拦（approvable）→ 经子进程权限桥请求审批 → allow 带 allows 重跑 /
    // deny / timeout / readonly 返回文案 / abort 抛 AbortError（最多 WRITE_WAIT_MAX_ROUNDS 轮）。
    return this.runWriteGate(command, await runOnce(), ctx, runOnce);
  }

  /**
   * 写门控循环（设计 2026-12-26 §8.4）：approvable 时调权限桥 requestPermission；
   * allow → 以 decision.allows 按 restart 重执行（最多 WRITE_WAIT_MAX_ROUNDS 轮）；
   * deny 按既有文案；hard 用硬边界固定提示；其余（readonly / no-window / 无效）用
   * decision.message。三条路径共用：前台结束、显式后台握手形态 A、后台已结束读取。
   */
  private async runWriteGate(
    command: string,
    first: BashRunResult,
    ctx: ToolContext,
    restart: (allows: PermissionPathAllow[]) => Promise<BashRunResult>,
  ): Promise<string> {
    let last = first;
    for (let round = 0; last.denial === 'approvable' && round < WRITE_WAIT_MAX_ROUNDS; round += 1) {
      let decision: PermissionDecision;
      try {
        decision = await requestPermission({
          streamSessionId: ctx.streamSessionId,
          workspaceId: ctx.workspaceId,
          toolName: 'bash',
          command,
          resource: { kind: 'file_write', targets: last.targets, command },
        }, ctx.abortSignal);
      } catch (err) {
        if (ctx.abortSignal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          const e = new Error('bash 被中断');
          e.name = 'AbortError';
          throw e;
        }
        // 桥不可达（非 fork 直跑等）：按拒绝收敛（与旧非 fork 短路一致）
        return formatWriteDeniedResult(last.dirs);
      }
      if (ctx.abortSignal?.aborted) {
        const e = new Error('bash 被中断');
        e.name = 'AbortError';
        throw e;
      }
      if (decision.kind === 'deny') {
        if (decision.reason === 'denied') return formatWriteDeniedResult(last.dirs);
        if (decision.reason === 'timeout') return formatWriteTimeoutResult(last.dirs);
        if (decision.reason === 'hard') return HARD_GENERIC_HINT;
        return decision.message;
      }
      last = await restart(decision.allows);
    }
    return last.text;
  }

  /**
   * 读取时的结束门控（设计 §6.5 的第 3 处检测时机）：后台命令已结束的读取命中
   * 写拦截签名时，把这次读取转入与前台相同的硬门控循环——上报与等待同一套，
   * 放行按启动它的形态重启（到点转后台的 → 重新按前台调用启动，到点再转后台；
   * 显式后台的 → 显式后台），新命令另拿新编号；旧进程已经结束，不需要杀。
   * dirs 与前台同一套提取与归一，检测窗口取两条流的最近 64KB（累计输出）。
   * 产物两种（BgReadGateOutcome，整分支评审 M1）：自启动位置 → append（形态 D 文本末尾
   * 追加固定提示——设计 §5.3「结果末尾附一句固定提示」，被拦的那几行输出与状态行照常交付）；
   * 其余写拦截 → replace（门控循环的结果作为这次读取的结果，与改前一致）。
   */
  private async gateEndedCommand(cmd: BgCommand, ctx: ToolContext): Promise<BgReadGateOutcome | null> {
    const errWindow = cmd.err.detectWindow(BG_DETECT_WINDOW_CHARS);
    const outWindow = cmd.out.detectWindow(BG_DETECT_WINDOW_CHARS);
    const writeScope = /\/fdw(?:\/|$)/.test(cmd.sandboxTag) ? 'full-disk' as const : 'confined' as const;
    // 与前台收尾同一个分类器：approvable 走权限桥门控按启动形态重启；hard / 写拒绝无目标
    // 只在结果末尾追加固定提示（append，保留已交付输出）；not-write / 无签名不追加（null）。
    const { denial, targets, hint } = classifyBashDenial(
      cmd.sandboxTag, writeScope, cmd.command, errWindow, outWindow, ctx,
    );
    if (hint !== null && denial !== 'approvable') return { kind: 'append', text: hint };
    if (denial !== 'approvable') return null;
    const blocked: BashRunResult = {
      text: '',
      blocked: true,
      dirs: targets.map((target) => target.canonical),
      denial: 'approvable',
      targets,
    };
    const text = await this.runWriteGate(cmd.command, blocked, ctx, (allows) =>
      cmd.mode === 'explicit'
        ? spawnExplicitBackground(cmd.command, ctx, cmd.bgId, allows)
        : this.bashOnce(cmd.command, cmd.timeoutMs, ctx, cmd.bgId, allows),
    );
    return { kind: 'replace', text };
  }

  /** 单次执行（spec §12 提取）：查询授权态 → spawn → 收集 → 拼装文本。
   * blocked 时 dirs 为归一授权候选（供上报与覆盖判定）。abort 抛 AbortError 穿透。
   * 到点未结束转后台：登记后台命令、以形态 B 结算，进程组继续跑（见 toBackground）。
   * restartOf：写拦截放行后的重执行传入原命令编号——形态 B 的括号一段以
   * 「已获得授权并重新启动（原编号 …）。」开头（重执行的新命令另拿新编号）。 */
  private async bashOnce(
    command: string,
    timeoutMs: number,
    ctx: ToolContext,
    restartOf?: string,
    onceAllows?: PermissionPathAllow[],
  ): Promise<BashRunResult> {
    // 查有效网络态 → resolveShellSpawn → 环境变量 → PATH 合并：抽到
    // shell-background.ts 的 prepareShellSpawn（前台与显式后台共用一段），
    // blocked 在 spawn 之前抛错的语义不变
    const { plan, env, writeScope } = await prepareShellSpawn(command, ctx, onceAllows);
    const isWin = process.platform === 'win32';

    return await new Promise<BashRunResult>((resolve, reject) => {
      const spawnCalledAt = Date.now();
      const child = spawn(plan.shell, plan.args, {
        cwd: ctx.workspaceDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX：detached 使 bash 成为进程组长，kill(-pid) 杀全组（v1.5.6 语义保留）。
        // win32 无进程组语义：detached=false + 杀树走 taskkill /T /F（spec §5.5）。
        detached: !isWin,
        windowsHide: true,
      });
      // 进程组登记（2026-09-25 生命周期立项；2026-12-11 附带调用与返回时刻）：
      // pgid 经 child IPC 上报主进程——回合收尾（finalizeActiveTask）由主进程统一收割。
      // 本工具运行在 runtime 子进程内，主进程登记是唯一真相源；非 fork 环境（单测/直跑）
      // 上报静默 no-op。POSIX 下 detached spawn 的 child.pid 即 pgid。
      if (child.pid !== undefined) {
        reportProcGroupRegister(ctx.streamSessionId, child.pid, spawnCalledAt);
      }

      // 流式 UTF-8 收集器（shared/stream-decode）：多字节字符可被 pipe 边界切开，
      // 逐 chunk toString 会解出 U+FFFD（中文乱码）。按字符累计到上限即截断。
      const outCol = createUtf8Collector(OUTPUT_LIMITS.bash_stdout);
      const errCol = createUtf8Collector(OUTPUT_LIMITS.bash_stderr);
      // 转后台登记的命令对象：null = 还在前台。定时器到点赋值，此后新输出改写进
      // 它的尾缓冲、事件只更新它的状态（调用已结算，不再 resolve/reject）。
      // 尾缓冲另记闭包变量保住 createMemoryTail 的具体类型（push / end 不在
      // BgCommand 的 BgStream 字段类型上）；两条与 bgCmd 同刻同步赋值，判定等价。
      let bgCmd: BgCommand | null = null;
      let bgTailOut: ReturnType<typeof createMemoryTail> | null = null;
      let bgTailErr: ReturnType<typeof createMemoryTail> | null = null;
      // v1.5.6: 防重复 resolve/reject——close 事件 + 兜底 timer 可能竞争
      let settled = false;
      const guard = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        fn();
      };

      // 到点转后台：登记后台命令（尾缓冲从这一刻起收新输出——此前已随前台结果
      // 交付过的输出不再重复交付），以形态 B 结算调用。不摘 abort 监听：用户
      // 停止仍要杀这条进程组（见 onAbort）。
      const toBackground = (): void => {
        bgTailOut = createMemoryTail(256 * 1024);
        bgTailErr = createMemoryTail(256 * 1024);
        // 形态 B 已交付过的前一段补进检测窗口（设计 §6.4「累计输出」与前台同一口径）：
        // 尾缓冲从转后台之后才开始收，seedWindow 只进窗口、不产生未读输出（不会重复交付）
        bgTailOut.seedWindow(outCol.text);
        bgTailErr.seedWindow(errCol.text);
        bgCmd = registerBgCommand({
          streamSessionId: ctx.streamSessionId,
          command,
          mode: 'auto',
          timeoutMs,
          pgid: child.pid ?? null,
          sandboxTag: plan.tag,
          out: bgTailOut,
          err: bgTailErr,
        });
        // 形态 B：前两行照旧，括号一段给编号与读取指引（写拦截放行后的重执行以
        // 「已获得授权并重新启动」开头）；stdout / stderr 取当时收集器的文本与
        // 截断标记（格式与前台一致）。
        const restartedPrefix = restartOf === undefined ? '' : `已获得授权并重新启动（原编号 ${restartOf}）。`;
        const stdout = outCol.text;
        const stderr = errCol.text;
        const truncated = outCol.truncated || errCol.truncated;
        const parts = [
          'exit_code: null',
          `sandbox: ${plan.tag}`,
          `(${restartedPrefix}前台等待超过 ${timeoutMs}ms，命令仍在运行，已转入后台；编号 ${bgCmd.bgId}。它只在本回合内有效，回合结束时回收。用 bash 传 bgId:"${bgCmd.bgId}" 读取后续输出与退出状态。要留到后续回合的服务，请改用 run_in_background: true 启动并 process_keep 保留)`,
        ];
        if (stdout) parts.push(`stdout:\n${stdout}${truncated ? '\n…(stdout 已截断)' : ''}`);
        if (stderr) parts.push(`stderr:\n${stderr}${truncated ? '\n…(stderr 已截断)' : ''}`);
        resolve({ text: parts.join('\n\n'), blocked: false, dirs: [], denial: 'none', targets: [] });
      };

      // 输出路由：转后台后新数据写进后台命令的尾缓冲（读取契约见 background-output），
      // 否则照旧写前台收集器。
      child.stdout.on('data', (chunk: Buffer) => {
        if (bgTailOut) bgTailOut.push(chunk);
        else outCol.write(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (bgTailErr) bgTailErr.push(chunk);
        else errCol.write(chunk);
      });

      // 进程退出上报与转后台状态同步：
      // 退出上报必须在 `if (!bgCmd) return;` 之前，确保前台正常结束的命令也能上报
      // proc-group:exit（Windows 归属引擎据此封顶 O3 窗口）；转后台后只更新后台命令的
      // 退出码与状态，不结算调用（bash 先退、进程组里还有子进程占着管道时，close 未到，
      // 状态停在 shell-exited）。
      child.on('exit', (code) => {
        if (child.pid !== undefined) reportProcGroupExit(ctx.streamSessionId, child.pid);
        if (!bgCmd) return;
        bgCmd.exitCode = code;
        if (bgCmd.status === 'running') bgCmd.status = 'shell-exited';
      });

      // v1.5.6: 兜底 resolve——abort 杀掉进程组后 close 事件可能仍不触发
      //（极端 hang / 子进程脱离了进程组 / stdio 未关）。
      // 超时路径已改为转后台（不杀进程），此兜底只留给 abort。
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
      const armFallback = (reason: string): void => {
        if (fallbackTimer) return; // 已在倒计时
        fallbackTimer = setTimeout(() => {
          guard(() => {
            // 兜底路径（进程被强杀、close 未触发）：不冲尾字节——半个汉字
            // 冲出来只会是 U+FFFD 噪声，直接取已解码部分。
            const stdout = outCol.text;
            const stderr = errCol.text;
            const truncated = outCol.truncated || errCol.truncated;
            const parts = [`exit_code: null`, `(${reason}，进程组已杀 + 2s 兜底结束)`];
            if (stdout) parts.push(`stdout:\n${stdout}${truncated ? '\n…(已截断)' : ''}`);
            if (stderr) parts.push(`stderr:\n${stderr}${truncated ? '\n…(已截断)' : ''}`);
            resolve({ text: parts.join('\n\n'), blocked: false, dirs: [], denial: 'none', targets: [] });
          });
        }, 2000);
      };

      // v1.5.1：外部 abort 标记（先于定时器声明——定时器回调要读它避开竞态）。
      let aborted = false;

      // 超时定时器：到点转后台（登记后台命令 + 形态 B 结算），不再杀进程组。
      // 用户停止先到（aborted 已置位、进程组正在被杀）时不再登记转后台——
      // 结算交给 close 或兜底（R11：停止语义不变，被停的调用不落形态 B）。
      const timer = setTimeout(() => {
        if (aborted) return;
        guard(() => toBackground());
      }, timeoutMs);

      // v1.5.1：监听外部 abortSignal（chat loop 中断）。被 abort 时立即 SIGKILL + 兜底。
      const onAbort = (): void => {
        if (aborted || (!bgCmd && settled)) return;
        aborted = true;
        // 转后台后的 abort：调用已结算，这里只把状态落成 ended（进程组随下面的
        // SIGKILL 收割；随后的 close 只更新后台命令状态，不结算调用）。
        if (bgCmd) {
          bgCmd.status = 'ended';
          bgCmd.endedAt = Date.now();
        }
        killProcessGroup(child);
        // v1.5.6: abort 也要启动兜底 timer——跟原来 timeout 路径一样，
        // 进程组 SIGKILL 后 close 可能不触发（子进程持有 stdio），不兜底会卡住。
        // 转后台后的调用里它 no-op（guard 拦住），只对前台 abort 生效。
        armFallback('用户中断');
      };
      if (ctx.abortSignal) {
        if (ctx.abortSignal.aborted) onAbort();
        else ctx.abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      child.on('close', (code) => {
        // wrapped 模式清理临时 profile 文件（darwin seatbelt .sb 等）——best-effort。
        // 放最上面：转后台的命令在下面的 bgCmd 分支提前 return（走不到守卫体），
        // abort 的 reject 也发生在守卫体内——三条结算路径都必须清掉这份文件。
        for (const f of plan.kind === 'wrapped' ? plan.cleanupFiles : []) {
          try { fs.unlinkSync(f); } catch { /* best-effort */ }
        }
        // 转后台后的收尾：调用已结算（形态 B 已交回模型），这里只更新后台命令——
        // 冲尾、退出码、状态落成 ended（转后台的同一刻进程就结束的竞态也在此
        // 收口）。不进 guard：状态更新不因「调用已结算」被跳过。
        if (bgCmd) {
          bgTailOut?.end();
          bgTailErr?.end();
          bgCmd.exitCode = code ?? bgCmd.exitCode;
          bgCmd.status = 'ended';
          bgCmd.endedAt = Date.now();
          if (ctx.abortSignal) ctx.abortSignal.removeEventListener('abort', onAbort);
          return;
        }
        guard(() => {
          clearTimeout(timer);
          if (fallbackTimer) clearTimeout(fallbackTimer);
          if (ctx.abortSignal) ctx.abortSignal.removeEventListener('abort', onAbort);
          // v1.5.2: 外部中断时抛 AbortError，chat loop 据此跳出整个循环（不推 tool_result 给 LLM）。
          // 不抛的话 LLM 看到 "(用户中断)" 结果仍会重试，形成死循环。
          if (aborted) {
            const e = new Error('bash 被中断');
            e.name = 'AbortError';
            reject(e);
            return;
          }
          // 先 end() 冲出不完整尾字节，再取文本（多字节安全的完整输出）。
          outCol.end();
          errCol.end();
          const stdout = outCol.text;
          const stderr = errCol.text;
          const truncated = outCol.truncated || errCol.truncated;
          // v2.4：sandbox 行紧跟 exit_code 行——LLM 与调用方据此感知本次执行
          // 是否落在 OS 沙箱内（unsandboxed:* = permissive 降级直跑）。
          const parts: string[] = [`exit_code: ${code ?? 'null'}`, `sandbox: ${plan.tag}`];
          if (stdout) parts.push(`stdout:\n${stdout}${truncated ? '\n…(stdout 已截断)' : ''}`);
          if (stderr) parts.push(`stderr:\n${stderr}${truncated ? '\n…(stderr 已截断)' : ''}`);
          if (!stdout && !stderr && code === 0) parts.push('(无输出)');
          // 沙箱拒绝分类（单一分类器）：approvable → 等待审批提示 + execute 外层权限桥门控；
          // hard → 硬边界固定提示不弹卡；写拒绝无目标 → 固定说明；D1 非写拒绝 → 原样输出。
          const { denial, targets, hint: denialHint } = classifyBashDenial(
            plan.tag, writeScope, command, stderr, stdout, ctx,
          );
          if (denialHint !== null) parts.push(denialHint);
          // 打开外部应用未获同意的固定提示（2026-12-24 设计 §5.7）：未允许 + 命中系统拒绝签名
          // 时追加在结果末尾；判定单点见 sandbox-open-hint 的 openHintFor
          const openHint = openHintFor(plan.tag, stderr, stdout, 'bash');
          if (openHint !== null) parts.push(openHint);
          const text = parts.join('\n\n');
          // 永远 resolve——退出码非 0 不抛错，让 LLM 看到 stderr 自我纠正。
          resolve({
            text,
            blocked: denial === 'approvable',
            dirs: targets.map((target) => target.canonical),
            denial,
            targets,
          });
        });
      });

      // spawn 本身失败（如 shell 不存在）：转成文本结果而非抛错。
      child.on('error', (err) => {
        guard(() => {
          clearTimeout(timer);
          if (fallbackTimer) clearTimeout(fallbackTimer);
          if (ctx.abortSignal) ctx.abortSignal.removeEventListener('abort', onAbort);
          resolve({ text: `shell 启动失败: ${err.message}`, blocked: false, dirs: [], denial: 'none', targets: [] });
        });
      });
    });
  }
}
