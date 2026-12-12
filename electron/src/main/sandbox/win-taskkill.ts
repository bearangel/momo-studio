// electron/src/main/sandbox/win-taskkill.ts
//
// Windows 核对身份的击杀器（设计 docs/specs/2026-12-11-windows-process-ownership-design.md §5.6 / D18 / 附录 A R-P8）。
//
// 取舍一句话：「一次 PowerShell 调用完成身份核对 + 逐跳因果树杀，绝不用 taskkill /T 盲走」。
//
// 为什么不用 taskkill /PID <pid> /T /F：
//   1) 快照到动手之间目标进程可能已退出、pid 已被无关进程复用——直接杀会误杀新占用者（G3）；
//   2) /T 按「此刻的父 pid」盲走，会走到上一位 pid 持有者留下的无关孤儿。
//
// 本模块在同一次 PowerShell 调用里取全系统的启动时刻（Get-Process.StartTime，与快照同源，D3）与
// 父子表（Win32_Process），核对每个目标的启动时刻一致后才 taskkill /PID <pid> /F，并沿父子表
// 逐跳要求子进程启动不早于父进程减 50ms 时钟余量。之后仅对确实动手（status === 'kill'）且脚本
// 报告成功的目标轮询 isAlive 确认退出；gone 与 reused（pid 正归别人活着）绝不轮询 isAlive。
//
// 模块边界：主进程专属：零 electron 依赖、零顶层副作用，不被 agent/tools/ 子进程工具模块直接导入。

import { buildWindowsCommandLine } from './windows';
import type { SnapshotRunner } from './win-process-view';

/** 脚本核对目标身份后的处置状态（设计附录 A R-P11） */
export type KillTargetStatus = 'gone' | 'reused' | 'kill';

/** 待击杀的目标：必须同时带 pid 与快照认下的启动时刻（epoch 毫秒） */
export interface KillTarget {
  pid: number;
  startMs: number;
}

/** 单个目标的击杀结果；status = 脚本核对结果（R-P11）；killed = 该目标连同其后代一共实际杀掉了几个进程 */
export interface KillOutcome {
  pid: number;
  ok: boolean;
  status?: KillTargetStatus;
  error?: string;
  killed?: number;
}

/** 击杀脚本总超时（毫秒） */
export const KILL_SCRIPT_TIMEOUT_MS = 15000;
/** 脚本返回成功后轮询确认进程退出的等待上限（毫秒） */
export const EXIT_WAIT_MS = 3000;

/** 轮询 isAlive 的间隔（毫秒） */
const EXIT_POLL_INTERVAL_MS = 100;
/** stderr 摘要最大字符数 */
const STDERR_SUMMARY_MAX_CHARS = 200;
/** 逐跳因果树杀的时钟余量（毫秒），与 win-process-ownership.ts 的 CLOCK_SLACK_MS 及设计附录 A R-P8 对齐 */
const KILL_TREE_CLOCK_SLACK_MS = 50;

interface ParsedKillEntry {
  root: number | null;
  pid: number;
  ok: boolean;
  error: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** ConvertTo-Json 单元素数组会被折叠成对象；两种形状都认，其余返回 null */
function asObjectList(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  return isRecord(value) ? [value] : null;
}

/** 清理 PowerShell 5.1 CLIXML 标签并压成单行摘要 */
function summarizeStderr(text: string): string {
  return text
    .replace(/#<\s*CLIXML/g, ' ')
    .replace(/_x000[9AD]_/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, STDERR_SUMMARY_MAX_CHARS);
}

/**
 * 构造核对身份 + 逐跳因果树杀的 PowerShell 脚本（含 UTF-8 输出序言）。
 * 空目标返回空串——调用方据此跳过 PowerShell 调用。
 * 先校验每个目标的 pid 与 startMs 为有限安全整数，再仅序列化这两个字段，防脚本注入。
 */
export function buildKillScript(targets: readonly KillTarget[]): string {
  if (targets.length === 0) return '';

  const clean: Array<{ pid: number; startMs: number }> = [];
  for (const t of targets) {
    if (!isNonNegSafeInt(t.pid)) {
      throw new Error('Windows 进程击杀目标 pid 非法：必须为非负安全整数');
    }
    if (typeof t.startMs !== 'number' || !Number.isSafeInteger(t.startMs)) {
      throw new Error('Windows 进程击杀目标 startMs 非法：必须为有限安全整数');
    }
    clean.push({ pid: t.pid, startMs: t.startMs });
  }

  // 只含数字、逗号、括号与固定键名，单引号内安全无转义风险
  const payload = JSON.stringify(clean);

  // 迁就 Windows PowerShell 5.1：不用 -AsArray、??、?.；哈希表键两侧统一 [long]；
  // 避开只读自动变量 $PID；taskkill 只用 /PID /F，绝不用 /T；
  // PS 5.1 下 ConvertFrom-Json 把 JSON 数组作为单个包裹数组发进管道，必须用 @((...)) 内层括号展开，
  // 否则外层 @(...) 会构成长度恒为 1 的嵌套数组、2 个及以上目标必崩
  const body = `$ErrorActionPreference = 'Stop'
$targets = @(('${payload}' | ConvertFrom-Json))
$start = @{}
$gp = @(Get-Process -ErrorAction SilentlyContinue)
if ($gp.Count -eq 0) { throw 'Get-Process 没有返回任何进程' }
foreach ($p in $gp) {
  try { $st = $p.StartTime; if ($null -ne $st) { $start[([long]$p.Id)] = ([DateTimeOffset]$st).ToUnixTimeMilliseconds() } } catch {}
}
$children = @{}
foreach ($c in Get-CimInstance Win32_Process) {
  $k = [long]$c.ParentProcessId
  if (-not $children.ContainsKey($k)) { $children[$k] = New-Object System.Collections.ArrayList }
  [void]$children[$k].Add([long]$c.ProcessId)
}
$states = New-Object System.Collections.ArrayList
$kills = New-Object System.Collections.ArrayList
$skipped = New-Object System.Collections.ArrayList
$queue = New-Object System.Collections.Queue
$seen = @{}
foreach ($t in $targets) {
  $targetPid = [long]$t.pid
  $targetStart = [long]$t.startMs
  $s = $start[$targetPid]
  if ($null -eq $s) { [void]$states.Add([ordered]@{ pid = $targetPid; status = 'gone' }); continue }
  if ([long]$s -ne $targetStart) { [void]$states.Add([ordered]@{ pid = $targetPid; status = 'reused' }); continue }
  [void]$states.Add([ordered]@{ pid = $targetPid; status = 'kill' })
  $queue.Enqueue(@{ root = $targetPid; pid = $targetPid; start = $targetStart })
}
while ($queue.Count -gt 0) {
  $n = $queue.Dequeue()
  if ($seen.ContainsKey($n.pid)) { continue }
  $seen[$n.pid] = $true
  $err = $null
  try {
    & taskkill.exe /PID $n.pid /F 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { $err = "exit $LASTEXITCODE" }
  } catch { $err = $_.Exception.Message }
  if ($null -ne $err) {
    $alive = Get-Process -Id $n.pid -ErrorAction SilentlyContinue
    if ($null -eq $alive) { $err = $null }
    else {
      $aliveStart = $null
      try { $st = $alive.StartTime; if ($null -ne $st) { $aliveStart = ([DateTimeOffset]$st).ToUnixTimeMilliseconds() } } catch {}
      if ($null -ne $aliveStart -and [long]$aliveStart -ne [long]$n.start) { $err = $null }
    }
  }
  [void]$kills.Add([ordered]@{ root = $n.root; pid = $n.pid; ok = ($null -eq $err); error = $err })
  $kids = $children[$n.pid]
  if ($null -ne $kids) {
    foreach ($c in $kids) {
      if ($seen.ContainsKey($c)) { continue }
      $cs = $start[$c]
      if ($null -eq $cs) { [void]$skipped.Add($c); continue }
      if ([long]$cs -ge ([long]$n.start - ${KILL_TREE_CLOCK_SLACK_MS})) { $queue.Enqueue(@{ root = $n.root; pid = $c; start = [long]$cs }) }
    }
  }
}
[ordered]@{ states = @($states); kills = @($kills); skipped = @($skipped) } | ConvertTo-Json -Compress -Depth 4
exit 0
`;
  return buildWindowsCommandLine(body);
}

function parseError(reason: string): Error {
  return new Error(`Windows 进程击杀结果解析失败：${reason}`);
}

/** 解析单条 state 记录 */
function parseStateEntry(item: unknown): { pid: number; status: KillTargetStatus } {
  if (!isRecord(item)) throw parseError('states 条目不是对象');
  if (!isNonNegSafeInt(item.pid)) throw parseError('states 条目缺少合法 pid');
  if (item.status !== 'gone' && item.status !== 'reused' && item.status !== 'kill') {
    throw parseError('states 条目状态值非法');
  }
  return { pid: item.pid, status: item.status };
}

/** 解析单条 kill 记录 */
function parseKillEntry(item: unknown): ParsedKillEntry {
  if (!isRecord(item)) throw parseError('kills 条目不是对象');
  if (!isNonNegSafeInt(item.pid)) throw parseError('kills 条目缺少合法 pid');
  if (typeof item.ok !== 'boolean') throw parseError('kills 条目缺少合法 ok 标志');
  let root: number | null = null;
  if (item.root !== undefined && item.root !== null) {
    if (!isNonNegSafeInt(item.root)) throw parseError('kills 条目 root 非法');
    root = item.root;
  }
  let error: string | null = null;
  if (item.error !== undefined && item.error !== null) {
    if (typeof item.error !== 'string') throw parseError('kills 条目 error 非法');
    error = item.error;
  }
  return { root, pid: item.pid, ok: item.ok, error };
}

/** 校验 skipped 形状（数组、折叠的单个非负整数，或 null / undefined） */
function validateSkipped(raw: unknown): void {
  if (raw === undefined || raw === null) return;
  if (isNonNegSafeInt(raw)) return;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isNonNegSafeInt(item)) throw parseError('skipped 条目不是合法 pid');
    }
    return;
  }
  throw parseError('skipped 字段形状非法');
}

/** 解析击杀脚本输出的 JSON；非法或缺失目标时抛错（不回显原始 stdout） */
export function parseKillResult(json: string, targets: readonly KillTarget[]): KillOutcome[] {
  if (targets.length === 0) return [];

  let root: unknown;
  try {
    // 去掉 UTF-8 BOM 后解析；catch 内绝不回显原始输出或 JSON.parse 报错细节（防泄露敏感输出，D15）
    root = JSON.parse(json.replace(/^\uFEFF+/, ''));
  } catch {
    throw parseError('输出不是合法 JSON');
  }
  if (!isRecord(root)) throw parseError('输出顶层不是 JSON 对象');

  const rawStates = asObjectList(root.states);
  if (rawStates === null) throw parseError('输出缺少 states 字段');
  const stateByPid = new Map<number, KillTargetStatus>();
  for (const item of rawStates) {
    const entry = parseStateEntry(item);
    stateByPid.set(entry.pid, entry.status);
  }

  let rawKills: unknown[];
  if (root.kills === undefined || root.kills === null) {
    rawKills = [];
  } else {
    const list = asObjectList(root.kills);
    if (list === null) throw parseError('kills 字段形状非法');
    rawKills = list;
  }
  const parsedKills = rawKills.map(parseKillEntry);

  // skipped 为读不到启动时刻而未动手的后代，只校验形状、不计入 killed
  validateSkipped(root.skipped);

  // 核对每个目标都有 state，并收集确实动手杀（status === 'kill'）的目标集合
  const killTargetPids = new Set<number>();
  for (const t of targets) {
    const st = stateByPid.get(t.pid);
    if (st === undefined) throw parseError('states 缺少目标进程记录');
    if (st === 'kill') killTargetPids.add(t.pid);
  }

  // 把 kills 记录归属到对应的 kill 目标
  const killsByTarget = new Map<number, ParsedKillEntry[]>();
  const singleKillTarget = killTargetPids.size === 1 ? [...killTargetPids][0] : undefined;
  for (const entry of parsedKills) {
    let ownerPid: number;
    if (entry.root !== null) {
      if (!killTargetPids.has(entry.root)) {
        throw parseError('kills 条目的 root 不属于本次 kill 目标');
      }
      ownerPid = entry.root;
    } else if (killTargetPids.has(entry.pid)) {
      ownerPid = entry.pid;
    } else if (singleKillTarget !== undefined) {
      ownerPid = singleKillTarget;
    } else {
      throw parseError('多个 kill 目标下存在缺少 root 归属的后代击杀记录');
    }
    const bucket = killsByTarget.get(ownerPid);
    if (bucket === undefined) killsByTarget.set(ownerPid, [entry]);
    else bucket.push(entry);
  }

  const out: KillOutcome[] = [];
  for (const t of targets) {
    const status = stateByPid.get(t.pid);
    if (status === undefined) throw parseError('states 缺少目标进程记录');
    if (status === 'gone' || status === 'reused') {
      out.push({ pid: t.pid, ok: true, status });
      continue;
    }
    const entries = killsByTarget.get(t.pid);
    if (entries === undefined || entries.length === 0) {
      throw parseError('status 为 kill 的目标缺少击杀执行记录');
    }
    let killedCount = 0;
    let firstError: string | undefined;
    for (const e of entries) {
      if (e.ok) {
        killedCount += 1;
      } else if (firstError === undefined) {
        firstError = e.error && e.error.length > 0 ? e.error : 'taskkill 执行失败';
      }
    }
    if (firstError === undefined) {
      out.push({ pid: t.pid, ok: true, status: 'kill', killed: killedCount });
    } else {
      out.push({ pid: t.pid, ok: false, status: 'kill', error: firstError, killed: killedCount });
    }
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * 构造核对身份的击杀执行器：一次 PowerShell 调用处理全部目标，再只对确实动手（status === 'kill'）
 * 且脚本报成功的目标轮询 isAlive 确认已退出；gone / reused 不轮询。
 */
export function createTaskKillKiller(deps: {
  run: SnapshotRunner;
  shell: () => string;
  isAlive: (pid: number) => boolean;
  timeoutMs?: number;
  exitWaitMs?: number;
}): (targets: readonly KillTarget[]) => Promise<KillOutcome[]> {
  const timeoutMs = deps.timeoutMs ?? KILL_SCRIPT_TIMEOUT_MS;
  const exitWaitMs = deps.exitWaitMs ?? EXIT_WAIT_MS;

  return async (targets: readonly KillTarget[]): Promise<KillOutcome[]> => {
    if (targets.length === 0) return [];

    const failAll = (error: string): KillOutcome[] =>
      targets.map((t) => ({ pid: t.pid, ok: false, error }));

    let script: string;
    try {
      script = buildKillScript(targets);
    } catch (err) {
      return failAll(err instanceof Error ? err.message : '击杀目标参数非法');
    }

    let res: { code: number | null; stdout: string; stderr: string };
    try {
      // 刻意不带 -ExecutionPolicy Bypass（与 sandbox/index.ts 及任务 1 裁定一致）
      res = await deps.run(deps.shell(), ['-NoProfile', '-NonInteractive', '-Command', script], timeoutMs);
    } catch (err) {
      return failAll(`击杀脚本启动失败：${err instanceof Error ? err.message : String(err)}`);
    }

    const detail = summarizeStderr(res.stderr);
    const suffix = detail === '' ? '' : `：${detail}`;
    if (res.code === null) {
      return failAll(`击杀脚本超时（${timeoutMs} 毫秒）${suffix}`);
    }
    if (res.code !== 0) {
      return failAll(`击杀脚本退出码 ${res.code}${suffix}`);
    }

    let outcomes: KillOutcome[];
    try {
      outcomes = parseKillResult(res.stdout, targets);
    } catch (err) {
      return failAll(err instanceof Error ? err.message : '击杀结果解析失败');
    }

    // 只对确实动手（status === 'kill'）且脚本报成功的目标轮询 isAlive 确认退出；
    // gone（已不存在）与 reused（pid 正归无关进程活着）绝不轮询
    const waiting = new Set<number>();
    for (let i = 0; i < outcomes.length; i += 1) {
      const outcome = outcomes[i];
      if (outcome !== undefined && outcome.status === 'kill' && outcome.ok) {
        if (deps.isAlive(outcome.pid)) {
          waiting.add(i);
        }
      }
    }

    if (waiting.size > 0 && exitWaitMs > 0) {
      const deadline = Date.now() + exitWaitMs;
      while (waiting.size > 0) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(EXIT_POLL_INTERVAL_MS, remaining));
        for (const idx of [...waiting]) {
          const outcome = outcomes[idx];
          if (outcome === undefined || !deps.isAlive(outcome.pid)) {
            waiting.delete(idx);
          }
        }
      }
    }

    // 超过等待上限仍存活的目标改记失败（不算已回收），并从 killed 中扣减未退出的该目标自身
    for (const idx of waiting) {
      const outcome = outcomes[idx];
      if (outcome !== undefined) {
        outcomes[idx] = {
          ...outcome,
          ok: false,
          error: '仍存活',
          killed: Math.max(0, (outcome.killed ?? 1) - 1),
        };
      }
    }

    return outcomes;
  };
}
