// electron/src/main/sandbox/win-process-view.ts
//
// Windows 进程快照（设计 docs/specs/2026-12-11-windows-process-ownership-design.md §5.2 / §5.9）。
//
// 取舍一句话：「一次 PowerShell 调用拍全进程快照——失败抛错，不返回空」。
//
// 一次调用取三样东西，后续的归属判定与引擎都在这份快照上做：
//   - 进程表：Get-CimInstance Win32_Process——父 pid 链，以及 process_list 给模型看的命令行
//   - 启动时刻：Get-Process 的 StartTime 换算成 epoch 毫秒（身份核对用）；读不到时为 null，
//     该进程不参与判定。不用 CIM 的 CreationDate——Windows PowerShell 5.1 与 PowerShell 7
//     对它 Kind 的处理不一致，换算会差一个时区（设计 D3）
//   - 监听端口：Get-NetTCPConnection -State Listen；整体取不到时为 null——「端口信息不可用」
//     与「没有监听」是两回事，调用方必须分得清
//
// 三条硬约定：
//   - 失败抛 WinSnapshotError（timeout / exit / parse），绝不把失败包成一份空快照——
//     「失败当空」正是 Windows 上进程管理失灵的成因（设计 R1 / R3 / D7）
//   - 同一时刻的并发请求共用一次拍摄（单飞）；成败都不缓存，每次调用都是新的一拍
//   - 报错文案与日志里不出现进程的命令行（可能带凭据，设计 D15）：parse 失败不回显原始输出
//     ——V8 的 JSON.parse 报错自带输入片段，它的 message 同样不能带出去
//
// 平台分叉：本模块不读 process.platform。用哪个 PowerShell 由调用方经 shell 注入
// （沿用 getSandboxState().windowsShell：pwsh 优先、回退 powershell.exe）；主进程专属：
// 零 electron 依赖、零顶层副作用，不被 agent/tools/ 子进程工具模块直接导入。
import { execFile } from 'node:child_process';
import { logger } from '../logger';
import { buildWindowsCommandLine } from './windows';

/** 快照里的一行进程：进程表来自 Win32_Process，启动时刻来自 Get-Process */
export interface WinProcessRow {
  pid: number;
  ppid: number;
  /** 启动时刻（epoch 毫秒）；取不到时为 null——该进程不参与归属判定 */
  startMs: number | null;
  /** 镜像名（如 java.exe） */
  name: string;
  /** 命令行；读不到时为空串 */
  command: string;
}

export interface WinSnapshot {
  /** 开拍时刻（epoch 毫秒）——快照被当作「此刻见到」参与归属的时间上界 */
  takenAt: number;
  /** pid → 进程行 */
  rows: Map<number, WinProcessRow>;
  /** 监听端口 → 监听进程的 pid（去重，保持出现顺序）；端口信息整体取不到时为 null */
  listeners: Map<number, number[]> | null;
}

/**
 * 跑一次 PowerShell 的执行器（可注入——引擎工厂与测试换实现）。
 * 约定：不 reject，失败也 resolve——code 为 null（超时被杀、根本没起来）或非零（异常退出），
 * 原因写进 stderr。
 */
export type SnapshotRunner = (
  shell: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

type SnapshotWarn = (message: string, meta: Record<string, unknown>) => void;

interface WinProcessViewOptions {
  run: SnapshotRunner;
  /** 现读而不是构造时定死：沙箱探测是 boot 时异步完成的，可能晚于本视图的构造 */
  shell: () => string;
  timeoutMs?: number;
  /** 快照失败的告警出口；缺省接 logger.warn */
  warn?: SnapshotWarn;
}

/** 快照超时预算（毫秒）：PowerShell 冷启动在负责人机器上实测 5 秒多，12 秒留出余量 */
export const WIN_SNAPSHOT_TIMEOUT_MS = 12000;

/** 快照失败时抛出；调用方按 message 给出「无法获取进程信息（原因）」，按 code 分流 */
export class WinSnapshotError extends Error {
  readonly code: 'timeout' | 'exit' | 'parse';

  constructor(code: 'timeout' | 'exit' | 'parse', message: string) {
    super(message);
    this.name = 'WinSnapshotError';
    this.code = code;
  }
}

type FailureCode = WinSnapshotError['code'];

/**
 * 拍快照的 PowerShell 脚本——一次调用取齐进程表、启动时刻、监听端口，输出一个压缩 JSON：
 *
 *   { "processes": [ { "pid": 1, "ppid": 1, "name": "a.exe", "cmd": "...", "start": 1700000000000 } ],
 *     "listeners": [ { "port": 8080, "pid": 1 } ] }
 *
 * start 取不到为 null；监听信息整体取不到时 listeners 为 null（区别于空数组「没有监听」）。
 *
 * 写法上迁就 Windows PowerShell 5.1（pwsh 探测失败时回退到它），两版都成立的写法才用：
 *   - 不用 -AsArray、三目、??、?.（都是 7 才有）。ConvertTo-Json 只有一个元素时会把数组折叠成
 *     单个对象——解析器两种形状都认，脚本不为此多绕
 *   - -Depth 4 显式给：5.1 的默认深度是 2，输出结构是「对象 → 数组 → 行对象 → 标量」
 *   - 哈希表键两侧都转成 [long]：两侧原本是不同的 .NET 类型（Win32_Process 的 ProcessId 是
 *     uint32、Get-Process 的 Id 是 int），哈希表按键判等，类型不统一不保证能查到
 *   - ([DateTimeOffset]$p.StartTime)：先转再调方法——StartTime 的 Kind 恒为本地时间，转成
 *     DateTimeOffset 再 ToUnixTimeMilliseconds 得到正确的 epoch 毫秒
 *
 * 失败语义：进程表取不到（Get-CimInstance 报错）→ $ErrorActionPreference = 'Stop' 让整个脚本
 * 以非零退出，不会产出一份「空进程表」。两处容错是有意收窄的：
 *   - Get-Process 带 -ErrorAction SilentlyContinue：个别进程读不全的非终止错误不该让整次快照
 *     失败（读不到的进程 start 为 null）；但它一个进程都没返回时抛错
 *   - Get-NetTCPConnection 包在 try/catch 里：受限语言模式下可能不可用，此时 listeners = null
 *
 * 脚本正文不写注释：说明都在这里，命令行里也少传几百字节。
 */
export function buildSnapshotScript(): string {
  return `$ErrorActionPreference = 'Stop'
$startMs = @{}
$gp = @(Get-Process -ErrorAction SilentlyContinue)
if ($gp.Count -eq 0) { throw 'Get-Process 没有返回任何进程' }
foreach ($p in $gp) {
  try { $st = $p.StartTime; if ($null -ne $st) { $startMs[([long]$p.Id)] = ([DateTimeOffset]$st).ToUnixTimeMilliseconds() } } catch { }
}
$processes = @(foreach ($c in Get-CimInstance Win32_Process) {
  [ordered]@{ pid = [long]$c.ProcessId; ppid = [long]$c.ParentProcessId; name = [string]$c.Name; cmd = [string]$c.CommandLine; start = $startMs[([long]$c.ProcessId)] }
})
$listeners = $null
try {
  $listeners = @(foreach ($l in Get-NetTCPConnection -State Listen) {
    [ordered]@{ port = [int]$l.LocalPort; pid = [long]$l.OwningProcess }
  })
} catch { $listeners = $null }
[ordered]@{ processes = $processes; listeners = $listeners } | ConvertTo-Json -Compress -Depth 4
exit 0
`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 非负安全整数（pid、端口号、非负毫秒时间戳）；别的类型、非整数、负数、超出安全整数都返回 null */
function asNonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** ConvertTo-Json 只有一个元素时把数组折叠成单个对象——两种形状都当列表；别的形状返回 null */
function asList(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  return isRecord(value) ? [value] : null;
}

function parseError(reason: string): WinSnapshotError {
  return new WinSnapshotError('parse', `Windows 进程快照解析失败：${reason}`);
}

/** 一行进程；任一字段类型不对返回 null（整行跳过）。start 缺省或为 null 表示取不到，其余须为非负安全整数 */
function parseRow(item: unknown): WinProcessRow | null {
  if (!isRecord(item)) return null;
  const pid = asNonNegInt(item.pid);
  const ppid = asNonNegInt(item.ppid);
  if (pid === null || ppid === null) return null;
  if (typeof item.name !== 'string' || typeof item.cmd !== 'string') return null;
  const start = item.start;
  let startMs: number | null;
  if (start === null || start === undefined) {
    startMs = null;
  } else {
    startMs = asNonNegInt(start);
    if (startMs === null) return null;
  }
  return { pid, ppid, startMs, name: item.name, command: item.cmd };
}

/**
 * 监听表：端口 → 监听进程的 pid。
 * null / 缺省 / 类型不对 / 有数据却一条都不合法 → null（端口信息不可用）；空数组 → 空表（没有监听）。
 * 同一端口同一 pid 的多行去重：双栈服务在 0.0.0.0 与 [::] 上各占一行，属同一个进程。
 */
function parseListeners(raw: unknown): Map<number, number[]> | null {
  const list = asList(raw);
  if (list === null) return null;
  const out = new Map<number, number[]>();
  for (const item of list) {
    if (!isRecord(item)) continue;
    const port = asNonNegInt(item.port);
    const pid = asNonNegInt(item.pid);
    if (port === null || pid === null) continue;
    const pids = out.get(port);
    if (pids === undefined) out.set(port, [pid]);
    else if (!pids.includes(pid)) pids.push(pid);
  }
  return out.size === 0 && list.length > 0 ? null : out;
}

/**
 * 把脚本输出的 JSON 解析成快照。去 BOM 后解析，逐条容错。
 * 抛 WinSnapshotError('parse')：输出不是合法 JSON、顶层不是对象、没有进程表、进程表为空
 * （有输出却一条都解析不出来也算）——空表在真机上不可能，当作没拿到。
 * 报错不带原始输出与 JSON.parse 的 message：两者都可能带着进程命令行里的凭据。
 */
export function parseWinSnapshot(json: string, takenAt: number): WinSnapshot {
  let root: unknown;
  try {
    // JSON.parse 自己容忍首尾的空白，但 BOM（U+FEFF）不在其列——必须先去掉
    root = JSON.parse(json.replace(/^\uFEFF+/, ''));
  } catch {
    throw parseError('输出不是合法 JSON');
  }
  if (!isRecord(root)) throw parseError('输出不是 JSON 对象');
  const rawRows = asList(root.processes);
  if (rawRows === null) throw parseError('输出里没有进程表');
  const rows = new Map<number, WinProcessRow>();
  for (const item of rawRows) {
    const row = parseRow(item);
    if (row !== null) rows.set(row.pid, row);
  }
  if (rows.size === 0) throw parseError('进程表为空');
  return { takenAt, rows, listeners: parseListeners(root.listeners) };
}

/** stderr 摘要上限（字符）：够看清一句报错，不至于把日志和给模型的文案刷满 */
const STDERR_SUMMARY_MAX_CHARS = 200;

/**
 * stderr 摘要：去掉 Windows PowerShell 5.1 在 stderr 被重定向时包的 CLIXML
 * （#< CLIXML 标记、XML 标签、_x000D_ 一类转义），空白压成一个空格，截到上限。
 * 纯文本的 stderr（pwsh 7、node）不含这些记号，原样保留。
 */
function summarizeStderr(text: string): string {
  return text
    .replace(/#<\s*CLIXML/g, ' ')
    .replace(/_x000[9AD]_/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, STDERR_SUMMARY_MAX_CHARS);
}

function detailSuffix(detail: string): string {
  return detail === '' ? '' : `：${detail}`;
}

const SNAPSHOT_FAILURE_MESSAGE = 'Windows 进程快照失败（连续失败只记录首次）';

const defaultWarn: SnapshotWarn = (message, meta) => {
  logger.warn(message, meta);
};

/**
 * 进程快照的拍摄入口。
 * snapshot() 默认单飞：同一时刻的并发请求共用一次 PowerShell 调用，拿到同一份快照；拍摄结束后
 * 在途标记清掉——成败都不缓存。传 `{ fresh: true }` 时绕过单飞直接另起一张，既不复用也不覆盖
 * 正在进行中的在途快照（供进程工具与 sweep 二次复拍使用）。失败 reject WinSnapshotError，
 * 并经 warn 告警；连续失败只告警第一次，成功后复位（设计 §5.9）。
 */
export class WinProcessView {
  private readonly run: SnapshotRunner;
  private readonly shell: () => string;
  private readonly timeoutMs: number;
  private readonly warn: SnapshotWarn;
  private inFlight: Promise<WinSnapshot> | null = null;
  /** 当前这段连续失败已经告警过 */
  private failureReported = false;

  constructor(opts: WinProcessViewOptions) {
    this.run = opts.run;
    this.shell = opts.shell;
    this.timeoutMs = opts.timeoutMs ?? WIN_SNAPSHOT_TIMEOUT_MS;
    this.warn = opts.warn ?? defaultWarn;
  }

  snapshot(opts?: { fresh?: boolean }): Promise<WinSnapshot> {
    if (opts?.fresh === true) return this.take();
    if (this.inFlight === null) {
      // 存下的、返回的都是 finally 派生出来的那一个：拒绝由调用方处理，不另挂分支（那会变成未处理拒绝）
      this.inFlight = this.take().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  /** 真正拍一次：跑 PowerShell → 按退出码分类失败 → 解析 */
  private async take(): Promise<WinSnapshot> {
    const timeoutMs = this.timeoutMs;
    // 命令行：-Command 后面是 UTF-8 序言 + 脚本（序言把输出编码钉成 UTF-8）
    const args = ['-NoProfile', '-NonInteractive', '-Command', buildWindowsCommandLine(buildSnapshotScript())];
    // takenAt 取开拍时刻而不是拍完的时刻：它当「此刻见到」参与归属的时间上界，宁早勿晚
    const takenAt = Date.now();
    const r = await this.run(this.shell(), args, timeoutMs);
    const detail = summarizeStderr(r.stderr);
    if (r.code === null) {
      throw this.fail(
        'timeout',
        `Windows 进程快照超时：PowerShell 在 ${timeoutMs} 毫秒内没有返回${detailSuffix(detail)}`,
        detail,
      );
    }
    if (r.code !== 0) {
      throw this.fail('exit', `Windows 进程快照失败：PowerShell 退出码 ${r.code}${detailSuffix(detail)}`, detail);
    }
    try {
      const snap = parseWinSnapshot(r.stdout, takenAt);
      this.failureReported = false;
      return snap;
    } catch (err) {
      if (err instanceof WinSnapshotError) throw this.fail(err.code, err.message, detail);
      throw err;
    }
  }

  /** 失败收尾：生成要抛的错，并按「连续失败只告警第一次」告警 */
  private fail(code: FailureCode, message: string, stderr: string): WinSnapshotError {
    if (!this.failureReported) {
      this.failureReported = true;
      this.warn(SNAPSHOT_FAILURE_MESSAGE, { code, stderr });
    }
    return new WinSnapshotError(code, message);
  }
}

/**
 * 默认执行器：execFile 包 Promise，异步、带超时，不弹控制台窗口。
 * 返回值的 code：0 正常退出；非零退出码原样带回；null = 没有退出码——超时被杀，或根本没起来
 * （此时把 Node 的启动错误带进 stderr，例如 spawn powershell.exe ENOENT）。
 */
export const defaultSnapshotRunner: SnapshotRunner = (shell, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      shell,
      args,
      // 输出上限 32 MiB：execFile 默认 1 MiB，进程多、命令行长的机器上全进程表装不下
      { windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        if (typeof err.code === 'number') {
          resolve({ code: err.code, stdout, stderr });
          return;
        }
        // 超时被杀时 err.code 为 null、stderr 原样带回；没起来 / 输出超限时 err.code 是字符串错误码，
        // 原始 message 就是原因
        const cause = typeof err.code === 'string' ? err.message : '';
        resolve({ code: null, stdout, stderr: [stderr.trim(), cause].filter(Boolean).join('\n') });
      },
    );
  });
