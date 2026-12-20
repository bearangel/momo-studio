// electron/src/main/sandbox/process-registry.ts
//
// 沙箱进程组生命周期登记（2026-09-25 立项：任务终态收割 + 存量清扫）。
//
// 背景（主机验收实测）：bash 工具里 `(npm start &)` 的后台子进程在 bash -c
// 正常退出后孤儿化（reparent 到 launchd）——脱离沙箱生命周期，后续回合在
// 沙箱内 kill 被 seatbelt 拒（跨进程组），幽灵端口跨任务累积（实测同一台
// 机器上 3000/3100 分别被当天与 12 天前的泄漏进程占用）。
//
// 契约：任务（回合）拥有其进程组——
//   - 回合内跨工具调用可存活（dev server 起完下一条命令 curl 的既有合法模式）
//   - finalizeActiveTask / destroy 一到，全组 SIGKILL（主进程侧执行，
//     结构性免疫 seatbelt 拒杀）
//   - bash 工具 spawn 后经 child IPC 上报 pgid（runtime 子进程执行工具，
//     登记必须落主进程——回合收尾钩子在主进程）
//
// 存量清扫：boot 时（migrations 后、agent runtime 起）扫全系统孤儿进程——
//   - Linux：环境带 MOMO_STUDIO_AGENT=1（buildSandboxEnv 注入、后代继承；
//     /proc/<pid>/environ 精确可读）
//   - darwin：新版 macOS 对任意进程的环境枚举已被 SIP 封死（ps -E /
//     launchctl procinfo 均不可见，2026-09-25 实测）——改用「孤儿（ppid=1）
//     + cwd 落在 workspace 目录」（目录清单由调用方传入；bash 工具子进程
//     cwd 恒为 workspaceDir。用户活跃终端/编辑器进程 ppid≠1，天然豁免）
//   - win32：交由归属引擎按持久化台账异步清扫（winEngine().sweep('boot')，不阻塞启动）
// boot 时刻本 app 尚未跑任何 bash 工具，命中者必为历史泄漏。
//
// pgid 复用缓解：收割前先 kill(-pgid, 0) 探测组是否仍有成员——空组（ESRCH）
// 跳过，不做盲杀。

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { logger } from '../logger';
import {
  createDefaultOwnershipEngine,
  findCoveringTarget,
  parseRootKey,
  rootKeyOf,
  WinProcessToolError,
  type Attribution,
  type OwnershipEngine,
  type RootKey,
} from './win-process-ownership';
import type { WinSnapshot } from './win-process-view';
import type { KillOutcome, KillTarget } from './win-taskkill';

/** streamSessionId → 该回合登记的进程组/进程 id 集合 */
const groupsByStream = new Map<string, Set<number>>();

/**
 * 用户保留的进程组（process_keep，2026-09-26）：pgid → 归属信息。
 * 生命周期 = app 会话内（模块态，不持久化）——boot 清扫一律清（防跨重启累积）。
 * 授权口径：同 workspace 的后续回合可 process_kill 关闭。
 */
export interface KeptGroup {
  pgid: number;
  workspaceId: string;
  /** 保留时的端口备注（process_list 展示用；可选） */
  port?: number;
  /** 发起保留的回合（溯源） */
  streamSessionId: string;
  keptAt: number;
}
const keptGroups = new Map<number, KeptGroup>();

/** 每 workspace 保留上限（防泄漏堆积——超出拒绝，agent 收明确报错） */
export const KEEP_LIMIT_PER_WORKSPACE = 5;

/** 测试用：窥视保留表（只读快照） */
export function __keptForTest(): Map<number, KeptGroup> {
  return new Map(keptGroups);
}

/**
 * Windows 引擎下用户保留的精确根（按 RootKey 索引，跨工作空间同 PID 复用互不覆盖）。
 * 仅由 Windows 引擎路径读写；POSIX 路径继续使用上方 keptGroups（R-P2 零改动）。
 */
export interface WinKeptRoot {
  key: RootKey;
  pgid: number;
  workspaceId: string;
  port?: number;
  streamSessionId: string;
  keptAt: number;
}
/** Windows 引擎下：streamSessionId → 该回合登记的精确 RootKey 集合 */
const winRootsByStream = new Map<string, Set<RootKey>>();
/** Windows 引擎下：RootKey → 用户保留服务 */
const winKeptRoots = new Map<RootKey, WinKeptRoot>();

/** 测试用：窥视 Windows 按 RootKey 索引的保留表（只读快照） */
export function __winKeptForTest(): Map<RootKey, WinKeptRoot> {
  return new Map(winKeptRoots);
}

/** bash 工具 spawn 成功后登记（POSIX 下 pgid = detached spawn 的 child.pid） */
export function registerProcessGroup(streamSessionId: string, pidOrPgid: number): void {
  let set = groupsByStream.get(streamSessionId);
  if (!set) {
    set = new Set();
    groupsByStream.set(streamSessionId, set);
  }
  set.add(pidOrPgid);
}

/**
 * 收割某回合登记的全部进程组（Windows 交由归属引擎异步收割；POSIX 走进程组 SIGKILL best-effort）。
 * 幂等：收割后清条目；重复调用 no-op。kept 组不在此表（keep 时已移出）——
 * 天然豁免回合收割。
 */
export function reapProcessGroups(streamSessionId: string): void {
  const set = groupsByStream.get(streamSessionId);
  const hasWinRoots = winRootsByStream.has(streamSessionId);
  if (!set && !hasWinRoots) return;
  groupsByStream.delete(streamSessionId);
  winRootsByStream.delete(streamSessionId);
  const win = winEngine();
  if (win !== null) {
    // Windows 走归属引擎（经快照归属 + 防抖清扫，不再无快照地直接 taskkill）
    win.reapRound(streamSessionId);
    return;
  }
  if (!set) return;
  for (const id of set) {
    try {
      // 探测组是否仍有成员（pgid 复用窗口缓解——空组跳过不盲杀）
      process.kill(-id, 0);
    } catch {
      continue; // ESRCH：组已消亡
    }
    try {
      process.kill(-id, 'SIGKILL');
    } catch (err) {
      // EPERM 等残余失败：warn 后继续（不阻断其余组收割）
      logger.warn('进程组收割失败（继续其余组）', {
        pgid: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** 测试注入的 Windows 归属引擎（非 null 时优先于平台惰性单例） */
let winEngineOverride: OwnershipEngine | null = null;
/** Windows 平台默认归属引擎单例（仅在 process.platform === 'win32' 时惰性构造） */
let defaultWinEngine: OwnershipEngine | null = null;

/** 测试用：注入或清除 Windows 归属引擎替身（传 null 清除注入） */
export function __setWinEngineForTest(engine: OwnershipEngine | null): void {
  winEngineOverride = engine;
}

/**
 * 取得当前生效的 Windows 进程归属引擎：
 *   - 测试注入优先（macOS / Linux 单测靠注入覆盖 Windows 分支，不 mock process.platform）
 *   - 未注入时仅在 win32 上惰性构造默认引擎并缓存单例
 *   - 其余平台返回 null
 */
export function winEngine(): OwnershipEngine | null {
  if (winEngineOverride !== null) return winEngineOverride;
  if (process.platform !== 'win32') return null;
  if (defaultWinEngine === null) {
    defaultWinEngine = createDefaultOwnershipEngine();
  }
  return defaultWinEngine;
}

/** 校验 pgid / pid 为有限正安全整数（拦截 NaN / Infinity / 非正 / 小数 / 超出安全整数范围） */
function isValidPgid(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

/**
 * runtime 子进程上报消息的消费入口（runtime-spawner messageHandler 调用）。
 * 识别两类协议消息：
 *   - proc-group:register：写入进程组登记表；若 Windows 归属引擎在场，同步按精确 RootKey 记入
 *     winRootsByStream 并登记引擎根与时刻（旧子进程缺 spawnCalledAt / spawnedAt 时前者降级 null、后者补 Date.now()）
 *   - proc-group:exit：若 Windows 归属引擎在场，优先按流精准标记对应根已退出（不串流）；
 *     非 win32 无引擎时仍返回 true 消费，避免落回未知消息分支
 * 载荷形状不符时返回 false（消息原样落回其它分支）。
 */
export function registerFromChildMsg(msg: unknown): boolean {
  if (typeof msg !== 'object' || msg === null) return false;
  const m = msg as {
    type?: unknown;
    streamSessionId?: unknown;
    pgid?: unknown;
    spawnCalledAt?: unknown;
    spawnedAt?: unknown;
    exitedAt?: unknown;
  };
  if (m.type === 'proc-group:register') {
    if (typeof m.streamSessionId !== 'string' || !isValidPgid(m.pgid)) return false;
    const spawnCalledAt =
      typeof m.spawnCalledAt === 'number' && Number.isFinite(m.spawnCalledAt)
        ? m.spawnCalledAt
        : null;
    const spawnedAt =
      typeof m.spawnedAt === 'number' && Number.isFinite(m.spawnedAt)
        ? m.spawnedAt
        : Date.now();
    registerProcessGroup(m.streamSessionId, m.pgid);
    const win = winEngine();
    if (win !== null) {
      const key = rootKeyOf(m.pgid, spawnedAt);
      let winSet = winRootsByStream.get(m.streamSessionId);
      if (winSet === undefined) {
        winSet = new Set<RootKey>();
        winRootsByStream.set(m.streamSessionId, winSet);
      }
      winSet.add(key);
      win.register({
        pid: m.pgid,
        spawnedAt,
        spawnCalledAt,
        streamSessionId: m.streamSessionId,
      });
    }
    return true;
  }
  if (m.type === 'proc-group:exit') {
    if (
      typeof m.streamSessionId !== 'string'
      || !isValidPgid(m.pgid)
      || typeof m.exitedAt !== 'number'
      || !Number.isFinite(m.exitedAt)
    ) {
      return false;
    }
    const win = winEngine();
    if (win !== null) {
      if (typeof win.markExitedInStream === 'function') {
        win.markExitedInStream(m.streamSessionId, m.pgid, m.exitedAt);
      } else {
        win.markExited(m.pgid, m.exitedAt);
      }
    }
    return true;
  }
  return false;
}

/** 环境标记：buildSandboxEnv 注入、沙箱后代继承——Linux 存量泄漏的身份指纹 */
const TAG = 'MOMO_STUDIO_AGENT=1';

/** Linux：读候选进程环境指纹（/proc 精确可读）；darwin 环境被 SIP 封死不适用 */
function envHasTag(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, 'utf-8').includes(TAG);
  } catch {
    return false;
  }
}

/** darwin：分块批量读候选进程的 cwd（lsof 单次往返），返回 pid → cwd */
function readCwds(pids: number[]): Map<number, string> {
  const out = new Map<number, string>();
  // 分块：块内死 pid 走常态 exit-1、超时属偶发瞬时高压（实测单块 ≤100 pid
  // 常态 0.11–0.3s，数百 pid 单次约 0.1s——规模影响弱）——分块缩小单次失败面，每块独立容错
  const CHUNK = 100;
  // 阻塞预算（P4-R17）：本函数在主进程同步执行（boot 清扫 + 回合收尾），
  // 同步阻塞上界必须显式有界。数值依据：lsof 单块（≤100 pid）常态实测
  // 0.11–0.3s（Task 6a B4 报告 ~230ms、评审复测 0.11s），单次预算 3s
  // ≈ 10 倍常态余量，容忍并发瞬时高压；整批上界 10s——每次子调用前查
  // 剩余预算，且子调用 timeout 取 min(继承值, 剩余预算)，总同步阻塞
  // ≤ 10s + 收尸 ε（旧版 30s 预算只在调用前检查、末次调用还能再跑 10s，
  // 实际上界 ~40s，已收敛）。
  const PER_CALL_MS = 3_000;
  const TOTAL_BUDGET_MS = 10_000;
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  /**
   * lsof -Fn 输出解析：p 行为 pid，其后 n 行为该 pid 的 cwd 路径。
   * 只收完整行（超时半行加固）：lsof 输出中途被杀时管道缓冲边界可能落在
   * 行内，截断的半行 cwd 一旦入表，该 pid 即被排除不再重试（还可能以残缺
   * 路径误判 workspace 归属）——丢弃未以 \n 结尾的尾行，残缺记录按「读不到
   * cwd」处理，与清扫跳过语义一致。
   */
  const parseInto = (text: string): void => {
    const complete = text.endsWith('\n') ? text : text.slice(0, text.lastIndexOf('\n') + 1);
    let curPid: number | null = null;
    for (const line of complete.split('\n')) {
      if (line.startsWith('p')) curPid = Number(line.slice(1));
      else if (line.startsWith('n') && curPid !== null) {
        out.set(curPid, line.slice(1));
        curPid = null;
      }
    }
  };
  /** spawnSync 超时形态识别（code/signal/message 任一命中——只用于打日志，不影响语义） */
  const isTimeoutErr = (e: unknown): boolean => {
    if (typeof e !== 'object' || e === null) return false;
    const rec = e as { code?: unknown; signal?: unknown; message?: unknown };
    return (
      rec.code === 'ETIMEDOUT' ||
      rec.signal === 'SIGTERM' ||
      (typeof rec.message === 'string' && rec.message.includes('ETIMEDOUT'))
    );
  };
  // 预算耗尽仍缺候选的累计计数（A3 日志聚合）：deadline 之后不再每个顶层
  // 块 / 每个分半点各打一条——主循环结束后按累计仍缺 pid 数统一打一条，
  // 避免重复刷屏。仅计数归集，弃杀判定与重试逻辑零变化。
  let budgetAbandoned = 0;
  const runChunk = (chunk: number[], timeoutMs: number): void => {
    const remain = deadline - Date.now();
    if (remain <= 0) {
      // 预算耗尽（A3）：本函数不抛，外层 try/catch 看不到这类静默跳过，
      // 10s 上界无法在真机验证——累计仍缺 pid 数
      budgetAbandoned += chunk.length;
      return;
    }
    try {
      const text = execFileSync(
        'lsof',
        ['-a', '-p', chunk.join(','), '-d', 'cwd', '-Fn'],
        { encoding: 'utf-8', timeout: Math.min(timeoutMs, remain) },
      );
      parseInto(text);
    } catch (err) {
      // 部分失败（常态：块内任一 pid 已退出/不可读——实测验证 lsof 此时
      // exit=1，但 stdout 仍输出可读 pid 的 cwd）：execFileSync 因非零
      // 退出码抛错，先解析 err.stdout 收割已成功部分，仅对仍缺的 pid
      // 分半重试——块内缺失 ≤1 时零级联调用，k（≥2）个死 pid 时最坏
      // 2k−2 次级联、含首次调用共 2k−1（每层分半直至单 pid 落地）。超时（偶发瞬时高压）时
      // stdout 为空或不完整——完整行照常收割、截断半行丢弃，等价于对仍缺
      // pid 全缺 → 走分半重试。单 pid 仍缺 = 已退出/权限，lsof 侧无可再试
      // 空间，按原语义跳过（读不到 cwd 即不在返回表，清扫侧自然跳过）。
      if (isTimeoutErr(err)) {
        // 超时补日志（A3）：3s 单块上界同样无法经外层 try/catch 观测——
        // 日志含超时块的 pid 数与实际生效超时（受剩余预算钳制后的值）
        logger.warn('readCwds 单块 lsof 超时（分半重试兜底）', {
          chunkPids: chunk.length,
          timeoutMs: Math.min(timeoutMs, remain),
        });
      }
      let partialText = '';
      if (typeof err === 'object' && err !== null && 'stdout' in err) {
        const s: unknown = err.stdout;
        if (typeof s === 'string') partialText = s;
      }
      parseInto(partialText);
      const missing = chunk.filter((p) => !out.has(p));
      if (missing.length > 1) {
        if (deadline - Date.now() > 0) {
          const mid = Math.ceil(missing.length / 2);
          runChunk(missing.slice(0, mid), timeoutMs);
          runChunk(missing.slice(mid), timeoutMs);
        } else {
          budgetAbandoned += missing.length;
        }
      }
    }
  };
  for (let i = 0; i < pids.length; i += CHUNK) {
    runChunk(pids.slice(i, i + CHUNK), PER_CALL_MS);
  }
  if (budgetAbandoned > 0) {
    logger.warn('readCwds 整批预算耗尽，剩余候选放弃（读不到 cwd 即跳过）', {
      budgetMs: TOTAL_BUDGET_MS,
      missingPids: budgetAbandoned,
    });
  }
  return out;
}

/** 测试用：readCwds 直通（回归锁——活 pid 与已退出 pid 同块时活 pid 的
 *  cwd 必须解析出来，见 tests/sandbox/process-registry.test.ts） */
export function __readCwdsForTest(pids: number[]): Map<number, string> {
  return readCwds(pids);
}

function isInsideDir(cwd: string, roots: string[]): boolean {
  return roots.some((r) => cwd === r || cwd.startsWith(`${r}/`) || cwd.startsWith(`${r}\\`));
}

/** ps 快照：pid → ppid/pgid/uid/启动时刻（lstart 解析失败记 0——darwin 时间窗过滤会排除 0） */
function psSnapshot(): {
  ppidOf: Map<number, number>;
  pgidOf: Map<number, number>;
  uidOf: Map<number, number>;
  startAt: Map<number, number>;
} {
  const ppidOf = new Map<number, number>();
  const pgidOf = new Map<number, number>();
  const uidOf = new Map<number, number>();
  const startAt = new Map<number, number>();
  let output: string;
  try {
    output = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,uid=,lstart='], { encoding: 'utf-8', timeout: 5000 });
  } catch {
    return { ppidOf, pgidOf, uidOf, startAt };
  }
  for (const line of output.split('\n')) {
    // 形如 "  123     1   120   501 Fri Sep 25 22:47:39 2026"
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m || !m[1] || !m[2] || !m[3] || !m[4] || !m[5]) continue;
    const pid = Number(m[1]);
    ppidOf.set(pid, Number(m[2]));
    pgidOf.set(pid, Number(m[3]));
    uidOf.set(pid, Number(m[4]));
    const ts = Date.parse(m[5]);
    startAt.set(pid, Number.isNaN(ts) ? 0 : ts);
  }
  return { ppidOf, pgidOf, uidOf, startAt };
}

/** 保留组豁免判定：pid 属于任一 kept 组则清扫跳过（用户保留的服务不是逃逸者） */
function isKeptPid(pid: number, pgidOf: Map<number, number>): boolean {
  const pgid = pgidOf.get(pid);
  return pgid !== undefined && keptGroups.has(pgid);
}

/** 当前 app 进程树白名单（自 process.pid 沿 ppid 上溯的祖先链） */
function ownAncestry(ppidOf: Map<number, number>): Set<number> {
  const ownTree = new Set<number>();
  let cur: number | undefined = process.pid;
  while (cur !== undefined && !ownTree.has(cur)) {
    ownTree.add(cur);
    cur = ppidOf.get(cur);
  }
  return ownTree;
}

/**
 * 回合逃逸清扫（2026-09-25 缺口修复）：setsid / double-fork 守护化进程脱离
 * 注册进程组，kill(-pgid) 打不着——回合收尾在组杀后补一轮孤儿窗扫描，
 * 识别口径与 boot 清扫一致（Linux 环境标记；darwin ppid=1 + cwd ∈ workspace）
 * 并加时间窗收紧：只杀「本回合开始之后启动」的孤儿，不动历史孤儿（boot 的地盘）。
 */
export function sweepRoundEscapes(
  workspaceDirs: string[],
  startedAfterMs: number,
): { scanned: number; killed: number } {
  if (process.platform === 'win32') return { scanned: 0, killed: 0 };
  const { ppidOf, pgidOf, uidOf, startAt } = psSnapshot();
  const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const ownTree = ownAncestry(ppidOf);

  const darwinCandidates: number[] = [];
  let scanned = 0;
  let killed = 0;
  for (const pid of ppidOf.keys()) {
    if (ownTree.has(pid) || ppidOf.get(pid) !== 1 || uidOf.get(pid) !== myUid) continue;
    if (isKeptPid(pid, pgidOf)) continue; // 用户保留的服务不是逃逸者
    scanned += 1;
    if (process.platform === 'linux') {
      if (envHasTag(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
          killed += 1;
        } catch {
          // 已退出——跳过
        }
      }
      continue;
    }
    // darwin：时间窗 + cwd 双条件延迟到 lsof 批查后判定。lstart 仅秒级精度
    //（与毫秒锚点同秒启动的进程会被截断成「更早」）——窗底回退 1.5s 余量；
    // 语义无恶化：窗底附近的多杀目标（workspace 孤儿）本就是 boot 清扫的无窗口径
    const windowFloor = startedAfterMs - 1500;
    const started = startAt.get(pid) ?? 0;
    if (started >= windowFloor) darwinCandidates.push(pid);
  }

  if (process.platform === 'darwin' && darwinCandidates.length > 0) {
    const cwds = readCwds(darwinCandidates);
    const resolvedRoots = workspaceDirs.map((r) => {
      try {
        return fs.realpathSync(r);
      } catch {
        return r;
      }
    });
    for (const pid of darwinCandidates) {
      const cwd = cwds.get(pid);
      if (cwd === undefined || !isInsideDir(cwd, resolvedRoots)) continue;
      try {
        process.kill(pid, 'SIGKILL');
        killed += 1;
      } catch {
        // 已退出——跳过
      }
    }
  }
  return { scanned, killed };
}

/**
 * boot 清扫存量沙箱孤儿。
 * 识别口径：
 *   - Windows 引擎在场：异步交由归属引擎按台账清扫（结果由引擎记入 win-process-sweep 日志），同步返回零计数；
 *   - POSIX：ppid === 1（孤儿化）且不属于当前 app 进程树，再加平台指纹——
 *     Linux 查环境标记；darwin 查 cwd ∈ workspaceDirs。
 * 返回击杀数（boot 日志用）。
 */
export function sweepTaggedOrphans(workspaceDirs: string[] = []): { scanned: number; killed: number } {
  const win = winEngine();
  if (win !== null) {
    // Windows 走归属引擎按台账异步清扫，不阻塞启动（结果由引擎写入 win-process-sweep 日志）
    void win.sweep('boot').catch((err) => {
      logger.warn('Windows 启动清扫异常', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return { scanned: 0, killed: 0 };
  }
  if (process.platform === 'win32') return { scanned: 0, killed: 0 };
  const { ppidOf, pgidOf, uidOf } = psSnapshot();
  const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const ownTree = ownAncestry(ppidOf);

  const orphanCandidates: number[] = [];
  let scanned = 0;
  let killed = 0;
  for (const pid of ppidOf.keys()) {
    if (ownTree.has(pid) || ppidOf.get(pid) !== 1 || uidOf.get(pid) !== myUid) continue;
    if (isKeptPid(pid, pgidOf)) continue; // boot 时 kept 表恒空（模块态）；防御性豁免

    scanned += 1;
    if (process.platform === 'linux') {
      if (envHasTag(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
          killed += 1;
        } catch {
          // 已退出——跳过
        }
      }
      continue;
    }
    orphanCandidates.push(pid);
  }

  // darwin：cwd ∈ workspace 目录（/tmp 等软链场景——lsof 返回已解析路径，
  // 根目录须 realpath 归一后比对，否则 /tmp ≠ /private/tmp 恒失配）
  if (process.platform === 'darwin' && orphanCandidates.length > 0) {
    const cwds = readCwds(orphanCandidates);
    const resolvedRoots = workspaceDirs.map((r) => {
      try {
        return fs.realpathSync(r);
      } catch {
        return r;
      }
    });
    for (const pid of orphanCandidates) {
      const cwd = cwds.get(pid);
      if (cwd === undefined || !isInsideDir(cwd, resolvedRoots)) continue;
      try {
        process.kill(pid, 'SIGKILL');
        killed += 1;
      } catch {
        // 已退出——跳过
      }
    }
  }
  return { scanned, killed };
}

/** 测试用：窥视登记表（只读快照） */
export function __registeredForTest(): Map<string, Set<number>> {
  return new Map(Array.from(groupsByStream, ([k, v]) => [k, new Set(v)]));
}

/** 测试用：清空登记表与保留表 */
export function __clearRegistryForTest(): void {
  groupsByStream.clear();
  keptGroups.clear();
  winRootsByStream.clear();
  winKeptRoots.clear();
}

// ── 回合进程管理（process_kill / process_list 工具的主进程侧支撑）──
// 背景：seatbelt 的 signal 过滤器无法表达「自身进程组」（pgrp 变体语法实测
// 全非法，2026-09-25），沙箱内 agent 连自己启动的 dev server 都杀不掉。
// 方案：不放宽沙箱——工具经 IPC 请求主进程代杀，授权口径 = 该回合登记的
// 进程组（registerProcessGroup 表）。沙箱外执行 + 精确授权 + 跨平台。

/** 回合进程条目（process_list 返回形状） */
export interface RoundProcessInfo {
  pgid: number;
  /** 组内存活成员（pid + 命令行）——全灭时为空数组 */
  members: Array<{ pid: number; command: string }>;
  /** 用户保留标记（process_keep 产物——跨回合存活） */
  kept?: boolean;
  /** 保留时的端口备注（kept 组才有） */
  port?: number;
}

/** ps 快照：pid → pgid 与命令行（成员清点用；失败返回空表） */
function psMembers(): Map<number, { pgid: number; command: string }> {
  const out = new Map<number, { pgid: number; command: string }>();
  try {
    const text = execFileSync('ps', ['-axo', 'pid=,pgid=,command='], { encoding: 'utf-8', timeout: 5000 });
    for (const line of text.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
      if (m && m[1] && m[2] && m[3]) out.set(Number(m[1]), { pgid: Number(m[2]), command: m[3].trim() });
    }
  } catch {
    // ps 失败——返回已解析部分
  }
  return out;
}

/**
 * 列出某回合登记的进程组及存活成员（process_list 工具支撑）。
 * 顺带清掉全灭的登记条目（防表无限增长）。
 * 附带 workspaceId 时并列返回该 workspace 的用户保留组（标记 kept）。
 */
export function listRoundProcesses(
  streamSessionId: string,
  workspaceId?: string,
): RoundProcessInfo[] {
  const pgids = groupsByStream.get(streamSessionId);
  const out: RoundProcessInfo[] = [];
  if (pgids && pgids.size > 0) {
    const snapshot = psMembers();
    for (const pgid of [...pgids]) {
      const members = [...snapshot.entries()]
        .filter(([, v]) => v.pgid === pgid)
        .map(([pid, v]) => ({ pid, command: v.command }));
      if (members.length === 0) {
        pgids.delete(pgid); // 组已全灭——登记条目出清
        continue;
      }
      out.push({ pgid, members });
    }
    if (pgids.size === 0) groupsByStream.delete(streamSessionId);
  }
  if (workspaceId !== undefined) {
    const snapshot = out.length > 0 ? null : psMembers();
    for (const kept of keptGroups.values()) {
      if (kept.workspaceId !== workspaceId) continue;
      const snap = snapshot ?? psMembers();
      const members = [...snap.entries()]
        .filter(([, v]) => v.pgid === kept.pgid)
        .map(([pid, v]) => ({ pid, command: v.command }));
      if (members.length === 0) {
        keptGroups.delete(kept.pgid); // 服务已自行退出——保留条目出清
        continue;
      }
      out.push({ pgid: kept.pgid, members, kept: true, port: kept.port });
    }
  }
  return out;
}

/** killRoundProcess 结果 */
export interface KillRoundResult {
  /** 击杀的进程组数 */
  killedGroups: number;
  /** 命中但不在授权集内被拒绝的目标（pid 或端口描述） */
  refused: string[];
  error?: string;
}

/**
 * 保留本回合进程组（process_keep 支撑）：目标解析与 kill 同源（port/pid/pgid
 * 三选一，须属本回合登记组）；标记后移出回合表——豁免收割与逃逸补扫。
 * 上限：每 workspace ≤ KEEP_LIMIT_PER_WORKSPACE；生命周期 = app 会话内
 * （boot 清扫一律清，防跨重启累积）。
 */
export function keepRoundProcess(
  streamSessionId: string,
  workspaceId: string,
  target: { pgid?: number; pid?: number; port?: number },
): { ok: true; pgid: number; port?: number } | { ok: false; error: string } {
  const authorized = groupsByStream.get(streamSessionId);
  if (!authorized || authorized.size === 0) {
    return { ok: false, error: '本回合无可保留的后台进程（先用 bash 后台启动服务）' };
  }
  const snapshot = psMembers();
  const resolvePgid = (): number | null => {
    if (target.pgid !== undefined) return authorized.has(target.pgid) ? target.pgid : null;
    const pids: number[] = [];
    if (target.pid !== undefined) pids.push(target.pid);
    if (target.port !== undefined) {
      try {
        const text = execFileSync('lsof', ['-tiTCP:' + target.port, '-sTCP:LISTEN'], { encoding: 'utf-8', timeout: 5000 });
        for (const line of text.split('\n')) {
          const p = Number(line.trim());
          if (Number.isInteger(p) && p > 0) pids.push(p);
        }
      } catch {
        // 无监听
      }
    }
    for (const pid of pids) {
      const pgid = snapshot.get(pid)?.pgid ?? null;
      if (pgid !== null && authorized.has(pgid)) return pgid;
    }
    return null;
  };
  const pgid = resolvePgid();
  if (pgid === null) {
    return { ok: false, error: '目标进程不属于本回合启动的进程（keep 仅限自己启动的服务）' };
  }
  const keptCount = [...keptGroups.values()].filter((k) => k.workspaceId === workspaceId).length;
  if (keptCount >= KEEP_LIMIT_PER_WORKSPACE) {
    return { ok: false, error: `本工作空间保留服务已达上限 ${KEEP_LIMIT_PER_WORKSPACE}——先用 process_kill 关闭不再需要的` };
  }
  // 移出回合表（豁免收割/逃逸补扫）+ 记入保留表
  authorized.delete(pgid);
  if (authorized.size === 0) groupsByStream.delete(streamSessionId);
  keptGroups.set(pgid, { pgid, workspaceId, port: target.port, streamSessionId, keptAt: Date.now() });
  return { ok: true, pgid, ...(target.port !== undefined ? { port: target.port } : {}) };
}

/**
 * 授权击杀（process_kill 工具支撑）：允许杀「该回合登记的进程组」+
 * 「同 workspace 的用户保留组」。target 三选一：pgid 直杀整组 / pid 归组后
 * 杀组 / port 经 lsof 找监听 pid 归组杀（agent 最自然的按端口关服务）。
 */
export function killRoundProcess(
  streamSessionId: string,
  target: { pgid?: number; pid?: number; port?: number },
  workspaceId?: string,
): KillRoundResult {
  const authorized = groupsByStream.get(streamSessionId) ?? new Set<number>();
  const snapshot = psMembers();
  const pgidOfPid = (pid: number): number | null => snapshot.get(pid)?.pgid ?? null;
  /** 授权判定：本回合组 ∪ 同 workspace 保留组 */
  const isAuthorized = (pgid: number): boolean => {
    if (authorized.has(pgid)) return true;
    const kept = keptGroups.get(pgid);
    return kept !== undefined && workspaceId !== undefined && kept.workspaceId === workspaceId;
  };

  // 解析目标 → 待杀 pgid 集（保持授权校验统一在 pgid 层）
  const wanted = new Set<number>();
  const refused: string[] = [];
  if (target.pgid !== undefined) {
    if (isAuthorized(target.pgid)) wanted.add(target.pgid);
    else refused.push(`pgid ${target.pgid} 不属于本回合进程或本工作空间保留服务`);
  }
  const pidTargets: number[] = [];
  if (target.pid !== undefined) pidTargets.push(target.pid);
  if (target.port !== undefined) {
    // 端口 → 监听 pid（lsof；无监听 = 无事可做，不算错）
    try {
      const text = execFileSync('lsof', ['-tiTCP:' + target.port, '-sTCP:LISTEN'], { encoding: 'utf-8', timeout: 5000 });
      for (const line of text.split('\n')) {
        const p = Number(line.trim());
        if (Number.isInteger(p) && p > 0) pidTargets.push(p);
      }
    } catch {
      // lsof 失败（无监听进程时 exit 1）——无目标
    }
  }
  for (const pid of pidTargets) {
    const pgid = pgidOfPid(pid);
    if (pgid === null) {
      refused.push(`pid ${pid} 不存在`);
      continue;
    }
    if (isAuthorized(pgid)) wanted.add(pgid);
    else refused.push(`pid ${pid}（pgid ${pgid}）不属于本回合进程或本工作空间保留服务`);
  }

  let killedGroups = 0;
  for (const pgid of wanted) {
    try {
      if (process.platform === 'win32') {
        // win32 无进程组——组内成员逐个 taskkill /T
        for (const [pid, v] of snapshot) {
          if (v.pgid !== pgid) continue;
          spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
        }
      } else {
        process.kill(-pgid, 'SIGKILL');
      }
      killedGroups += 1;
      authorized.delete(pgid);
      keptGroups.delete(pgid); // 保留组被关闭——表同步出清
    } catch {
      // 组已退出——不算失败
    }
  }
  return { killedGroups, refused };
}

/** killKeptProcessesForWorkspace 结果 */
export interface KillKeptForWorkspaceResult {
  /**
   * 结束信号已发出、且没有报错的进程组数（Windows 按根计；已无存活成员 / 已退出的不计——零击杀不谎报）。
   * POSIX 上只确认 SIGKILL 已发出，不确认进程组真的退出了（SIGKILL 不可捕获，通常随即退出）
   */
  killed: number;
  /** 结束不掉的说明，逐条（空数组 = 全部结束，或本就没有保留服务）——交调用方 warn 留痕 */
  errors: string[];
}

/**
 * 结束某工作空间里 process_keep 保留的全部后台服务（工作空间删除链路专用——
 * 后收尾段、拆除事务提交之后才调；删除失败时不调，服务原样留着）。
 * 负责人口径（设计 2026-12-19 U5）：平台不再跟踪被删工作空间保留的服务，留着是
 * 没人管的孤儿进程。
 *   - POSIX：keptGroups 里该空间的进程组逐个 SIGKILL 整组（与 process_kill 关闭保留组
 *     同一动作）；抛错 = 组已退出（ESRCH），不算击杀，其余失败（EPERM 等）进 errors；
 *     无论成败都从保留表出清——被删空间不再有回合能按它授权
 *   - Windows 归属引擎在场：winKeptRoots 里该空间的根交给引擎按根击杀（与 process_kill
 *     关闭保留组共用同一段后半程，见 killKeptRootsForWorkspaceWin）
 *   - win32 且引擎未启用：零击杀，errors 说明
 * 不抛错：结束不掉的逐条放进 errors。
 */
export async function killKeptProcessesForWorkspace(
  workspaceId: string,
): Promise<KillKeptForWorkspaceResult> {
  const win = winEngine();
  if (win !== null) return killKeptRootsForWorkspaceWin(win, workspaceId);
  if (process.platform === 'win32') {
    return { killed: 0, errors: ['Windows 进程归属引擎未启用'] };
  }
  let killed = 0;
  const errors: string[] = [];
  for (const kept of [...keptGroups.values()]) {
    if (kept.workspaceId !== workspaceId) continue;
    try {
      process.kill(-kept.pgid, 'SIGKILL');
      killed += 1;
    } catch (err) {
      // ESRCH：组已退出——不算击杀；其余（EPERM 等）是真结束不掉，逐条报出
      const code = typeof err === 'object' && err !== null ? String((err as { code?: unknown }).code) : '';
      if (code !== 'ESRCH') {
        errors.push(`进程组 ${kept.pgid} 结束失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    keptGroups.delete(kept.pgid);
  }
  return { killed, errors };
}

// ── Windows 归属引擎路径（设计 §5.6 / 附录 A R-P2）──
// POSIX 版 listRoundProcesses / keepRoundProcess / killRoundProcess 一行不动；
// Windows 引擎在场时由 agent-runner.ts 的 routeProcessOpToChild 分派到下方三个异步函数。

/** 提取错误消息，供「无法获取进程信息（原因）」拼接 */
function formatWinToolErr(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 取归属结果里某根键名下的存活成员（pid + 命令行；命令为空时回落镜像名） */
function membersOfWinRootKey(
  key: RootKey,
  attribution: Attribution,
  snapshot: WinSnapshot,
): Array<{ pid: number; command: string }> {
  const pids = attribution.members.get(key) ?? [];
  const members: Array<{ pid: number; command: string }> = [];
  for (const pid of pids) {
    const row = snapshot.rows.get(pid);
    if (row === undefined) continue;
    members.push({ pid, command: row.command || row.name });
  }
  return members;
}

/**
 * R-P7 参与性判断：根键对应的根是否参与了开拍于 takenAt 的本拍快照。
 * 若 spawnedAt 为有限数字且 spawnedAt > takenAt，说明该根晚于本拍快照登记，
 * 按 R-P7 未参与归属判定，0 成员不代表全灭，不得据此出清登记表/保留表或 forgetRoot。
 */
function rootParticipatedInSnapshot(key: RootKey, takenAt: number): boolean {
  const { spawnedAt } = parseRootKey(key);
  return !(Number.isFinite(spawnedAt) && spawnedAt > takenAt);
}

/**
 * 收集某回合在 Windows 引擎下授权的精确 RootKey 集合：
 * 以 winRootsByStream 为准；若为兼容直接调 registerProcessGroup 的测试而 groupsByStream
 * 中存在尚未被 winRootsByStream 覆盖的 pgid，经 win.keyOfPid(pgid) 兜底补齐。
 */
function winRoundRootKeys(streamSessionId: string, win: OwnershipEngine): Set<RootKey> {
  const keys = new Set<RootKey>();
  const coveredPids = new Set<number>();
  const winSet = winRootsByStream.get(streamSessionId);
  if (winSet !== undefined) {
    for (const k of winSet) {
      keys.add(k);
      const { pid } = parseRootKey(k);
      if (Number.isFinite(pid)) coveredPids.add(pid);
    }
  }
  const pgidSet = groupsByStream.get(streamSessionId);
  if (pgidSet !== undefined) {
    for (const pgid of pgidSet) {
      if (coveredPids.has(pgid)) continue;
      const fallback = win.keyOfPid(pgid);
      if (fallback !== null) keys.add(fallback);
    }
  }
  return keys;
}

/**
 * 从回合 Windows 根表中移出指定精确 RootKey；仅当本回合内不再有同 pgid 的其他未保留根时，
 * 才同步从 groupsByStream 删除该 pgid（防止同回合内 PID 复用误删在跑根的登记）。
 */
function removeWinStreamRootKey(streamSessionId: string, key: RootKey): void {
  const { pid } = parseRootKey(key);
  const winSet = winRootsByStream.get(streamSessionId);
  if (winSet !== undefined) {
    winSet.delete(key);
    if (winSet.size === 0) winRootsByStream.delete(streamSessionId);
  }
  const stillHasSamePid =
    winSet !== undefined && [...winSet].some((k) => parseRootKey(k).pid === pid);
  if (!stillHasSamePid && Number.isFinite(pid)) {
    const pgidSet = groupsByStream.get(streamSessionId);
    if (pgidSet !== undefined) {
      pgidSet.delete(pid);
      if (pgidSet.size === 0) groupsByStream.delete(streamSessionId);
    }
  }
}

/** 向后兼容封装：真实引擎走精确 RootKey 接口，未实现新方法的 fakeEngine mock 平滑回退旧接口 */
function engineHasRootKey(win: OwnershipEngine, key: RootKey, pgid: number): boolean {
  return typeof win.hasRootKey === 'function' ? win.hasRootKey(key) : win.keyOfPid(pgid) !== null;
}

function engineSetKept(win: OwnershipEngine, key: RootKey, pgid: number, kept: boolean): void {
  if (typeof win.setKeptByKey === 'function') {
    win.setKeptByKey(key, kept);
  } else {
    win.setKept(pgid, kept);
  }
}

function engineForgetRoot(win: OwnershipEngine, key: RootKey, pgid: number): void {
  if (typeof win.forgetRootByKey === 'function') {
    win.forgetRootByKey(key);
  } else {
    win.forgetRoot(pgid);
  }
}

/** 在授权 RootKey 集合中找出匹配给定 pgid 的全部精确根键 */
function matchAuthorizedKeysByPgid(pgid: number, authorizedKeys: ReadonlySet<RootKey>): RootKey[] {
  const matched: RootKey[] = [];
  for (const key of authorizedKeys) {
    if (parseRootKey(key).pid === pgid) matched.push(key);
  }
  return matched;
}

/**
 * 列出某回合登记的进程组及同 workspace 保留组（Windows 引擎路径，按精确 RootKey 隔离）。
 *   - 登记表与保留表均为空时免拍快照，直接返回 []
 *   - 需要快照时一律传 { fresh: true }，避免复用早于刚起进程登记的在途快照
 *   - 快照失败：绝不清登记表 / 保留表、不忘根，抛 WinProcessToolError
 *   - 快照成功且零成员（且满足 R-P7）：仅出清该精确 RootKey 并忘根
 */
export async function listRoundProcessesWin(
  streamSessionId: string,
  workspaceId?: string,
): Promise<RoundProcessInfo[]> {
  const hasRoundEntries =
    (winRootsByStream.get(streamSessionId)?.size ?? 0) > 0
    || (groupsByStream.get(streamSessionId)?.size ?? 0) > 0;
  const keptCandidates = workspaceId !== undefined
    ? [...winKeptRoots.values()].filter((k) => k.workspaceId === workspaceId)
    : [];
  if (!hasRoundEntries && keptCandidates.length === 0) {
    return [];
  }

  const win = winEngine();
  if (win === null) {
    throw new WinProcessToolError('无法获取进程信息（Windows 进程归属引擎未启用）');
  }

  const roundCandidates = [...winRoundRootKeys(streamSessionId, win)];
  if (roundCandidates.length === 0 && keptCandidates.length === 0) {
    return [];
  }

  let snapshot: WinSnapshot;
  let attribution: Attribution;
  try {
    ({ snapshot, attribution } = await win.refresh({ fresh: true }));
  } catch (err) {
    throw new WinProcessToolError(`无法获取进程信息（${formatWinToolErr(err)}）`);
  }

  const out: RoundProcessInfo[] = [];
  const currentRoundKeys = winRoundRootKeys(streamSessionId, win);
  for (const key of roundCandidates) {
    // await 期间可能已被 process_keep 移出或被收割，不在当前表中则跳过
    if (!currentRoundKeys.has(key)) continue;
    const { pid: pgid } = parseRootKey(key);
    if (!engineHasRootKey(win, key, pgid)) {
      // 引擎中已无该精确根，仅出清本地登记表
      removeWinStreamRootKey(streamSessionId, key);
      continue;
    }
    const members = membersOfWinRootKey(key, attribution, snapshot);
    if (members.length === 0) {
      // R-P7：未参与本拍快照的新根（spawnedAt > takenAt）跳过出清与忘根
      if (!rootParticipatedInSnapshot(key, snapshot.takenAt)) continue;
      removeWinStreamRootKey(streamSessionId, key);
      engineForgetRoot(win, key, pgid);
      continue;
    }
    out.push({ pgid, members });
  }

  if (workspaceId !== undefined) {
    for (const candidate of keptCandidates) {
      const kept = winKeptRoots.get(candidate.key);
      if (kept === undefined || kept.workspaceId !== workspaceId) continue;
      if (!engineHasRootKey(win, kept.key, kept.pgid)) {
        // 引擎中已无该精确根，仅出清本地保留表
        winKeptRoots.delete(kept.key);
        continue;
      }
      const members = membersOfWinRootKey(kept.key, attribution, snapshot);
      if (members.length === 0) {
        // R-P7：未参与本拍快照的新根跳过出清与忘根
        if (!rootParticipatedInSnapshot(kept.key, snapshot.takenAt)) continue;
        winKeptRoots.delete(kept.key);
        engineForgetRoot(win, kept.key, kept.pgid);
        continue;
      }
      out.push({
        pgid: kept.pgid,
        members,
        kept: true,
        ...(kept.port !== undefined ? { port: kept.port } : {}),
      });
    }
  }

  return out;
}

/**
 * 保留本回合进程组（Windows 引擎路径，按精确 RootKey 索引）：
 *   - pgid 路径免拍快照直接判授权（与 POSIX 版一致）
 *   - pid / port 路径拍新鲜快照（{ fresh: true }）并严格区分「无法获取进程信息」与「不属于本回合」
 *   - 授权口径与 list / kill 一致：本回合登记的根 ∪ 本 workspace 的保留根（设计 §5.6）——
 *     已保留的根再次 keep（同组另一个端口 / 后续回合 / 同一 workspace 的其它流）幂等成功
 *   - 成功后从回合表移入 winKeptRoots（跨工作空间同 PID 复用互不覆盖）并调引擎 setKeptByKey
 */
export async function keepRoundProcessWin(
  streamSessionId: string,
  workspaceId: string,
  target: { pgid?: number; pid?: number; port?: number },
): Promise<{ ok: true; pgid: number; port?: number } | { ok: false; error: string }> {
  const hasRoundEntries =
    (winRootsByStream.get(streamSessionId)?.size ?? 0) > 0
    || (groupsByStream.get(streamSessionId)?.size ?? 0) > 0;
  const keptInWorkspace = [...winKeptRoots.values()].filter((k) => k.workspaceId === workspaceId);
  if (!hasRoundEntries && keptInWorkspace.length === 0) {
    return { ok: false, error: '本回合无可保留的后台进程（先用 bash 后台启动服务）' };
  }

  const win = winEngine();
  if (win === null) {
    return { ok: false, error: '无法获取进程信息（Windows 进程归属引擎未启用）' };
  }

  const initialKeys = new Set<RootKey>([
    ...winRoundRootKeys(streamSessionId, win),
    ...keptInWorkspace.map((k) => k.key),
  ]);
  if (initialKeys.size === 0) {
    return { ok: false, error: '本回合无可保留的后台进程（先用 bash 后台启动服务）' };
  }

  let resolvedKey: RootKey | null = null;
  if (target.pgid !== undefined) {
    // 仅在本回合授权根中匹配 pgid，若同回合复用同 pid 则取 spawnedAt 最新者
    let bestSpawnedAt = Number.NEGATIVE_INFINITY;
    for (const key of matchAuthorizedKeysByPgid(target.pgid, initialKeys)) {
      const { spawnedAt } = parseRootKey(key);
      if (spawnedAt >= bestSpawnedAt) {
        bestSpawnedAt = spawnedAt;
        resolvedKey = key;
      }
    }
  } else if (target.pid !== undefined || target.port !== undefined) {
    let snapshot: WinSnapshot;
    let attribution: Attribution;
    try {
      ({ snapshot, attribution } = await win.refresh({ fresh: true }));
    } catch (err) {
      return { ok: false, error: `无法获取进程信息（${formatWinToolErr(err)}）` };
    }

    const currentKeys = new Set<RootKey>([
      ...winRoundRootKeys(streamSessionId, win),
      ...[...winKeptRoots.values()].filter((k) => k.workspaceId === workspaceId).map((k) => k.key),
    ]);
    if (currentKeys.size === 0) {
      return { ok: false, error: '本回合无可保留的后台进程（先用 bash 后台启动服务）' };
    }

    let infoError: string | null = null;
    if (target.pid !== undefined) {
      const key = attribution.rootOf.get(target.pid);
      if (key !== undefined && currentKeys.has(key)) {
        resolvedKey = key;
      } else {
        const row = snapshot.rows.get(target.pid);
        if (row !== undefined && row.startMs === null) {
          infoError = '无法获取进程信息（进程启动时刻读不到）';
        }
      }
    }

    if (resolvedKey === null && target.port !== undefined) {
      if (snapshot.listeners === null) {
        return { ok: false, error: '无法获取进程信息（端口监听信息不可用）' };
      }
      const listenPids = snapshot.listeners.get(target.port) ?? [];
      let missingRow = false;
      let missingStartMs = false;
      for (const lp of listenPids) {
        const key = attribution.rootOf.get(lp);
        if (key !== undefined && currentKeys.has(key)) {
          resolvedKey = key;
          break;
        }
        const row = snapshot.rows.get(lp);
        if (row === undefined) missingRow = true;
        else if (row.startMs === null) missingStartMs = true;
      }
      if (resolvedKey === null) {
        if (missingStartMs) {
          infoError = '无法获取进程信息（端口监听进程的启动时刻读不到）';
        } else if (missingRow) {
          infoError = '无法获取进程信息（端口监听进程不在进程表中）';
        }
      }
    }

    if (resolvedKey === null && infoError !== null) {
      return { ok: false, error: infoError };
    }
  }

  const latestKeys = new Set<RootKey>([
    ...winRoundRootKeys(streamSessionId, win),
    ...[...winKeptRoots.values()].filter((k) => k.workspaceId === workspaceId).map((k) => k.key),
  ]);
  if (resolvedKey === null || !latestKeys.has(resolvedKey)) {
    return { ok: false, error: '目标进程不属于本回合启动的进程（keep 仅限自己启动的服务）' };
  }

  // 幂等保留：同一根已经保留过（同组另一个端口 / 后续回合 / 同 workspace 其它流）。
  // 端口按本次请求更新（tool 应答与 process_list 的「保留服务 :端口」标签保持一致）。
  const alreadyKept = winKeptRoots.get(resolvedKey);
  if (alreadyKept !== undefined) {
    const port = target.port ?? alreadyKept.port;
    if (port !== alreadyKept.port) {
      winKeptRoots.set(resolvedKey, { ...alreadyKept, port, keptAt: Date.now() });
    }
    return { ok: true, pgid: alreadyKept.pgid, ...(port !== undefined ? { port } : {}) };
  }

  const keptCount = [...winKeptRoots.values()].filter((k) => k.workspaceId === workspaceId).length;
  if (keptCount >= KEEP_LIMIT_PER_WORKSPACE) {
    return {
      ok: false,
      error: `本工作空间保留服务已达上限 ${KEEP_LIMIT_PER_WORKSPACE}——先用 process_kill 关闭不再需要的`,
    };
  }

  const resolvedPgid = parseRootKey(resolvedKey).pid;
  removeWinStreamRootKey(streamSessionId, resolvedKey);
  winKeptRoots.set(resolvedKey, {
    key: resolvedKey,
    pgid: resolvedPgid,
    workspaceId,
    port: target.port,
    streamSessionId,
    keptAt: Date.now(),
  });
  engineSetKept(win, resolvedKey, resolvedPgid, true);
  return { ok: true, pgid: resolvedPgid, ...(target.port !== undefined ? { port: target.port } : {}) };
}

/**
 * Windows 引擎在场的击杀后半程（process_kill 的 killRoundProcessWin 与工作空间删除的
 * killKeptRootsForWorkspaceWin 共用）。入参：待杀的精确 RootKey 集、本拍快照与归属结果、
 * 「出清登记」动作（两个调用方的登记表不同，由调用方给）、前置的 infoErrors。
 *   1. 逐根分类：引擎里已无该精确根的只出清登记（零击杀）；零成员的出清并忘根（零击杀，
 *      不谎报；R-P7：晚于本拍开拍登记的根未参与判定，跳过出清与忘根）；有存活成员的进入击杀
 *   2. 交引擎击杀——优先 killRootsWithSnapshot 传入本拍快照，避免并发刷新覆盖引擎 this.last
 *      导致快照错位；未实现该方法的引擎回退 killRoots
 *   3. 按 R-P11 与 OwnershipEngine.runSweep 同口径校验因果覆盖：只有每个成员都确认清除的根
 *      才出清登记并忘根；未清完的根保留登记并透出失败说明
 * 返回实际击杀的根数与失败说明（失败说明以入参 infoErrors 打头，逐条）。
 */
async function killWinRootKeysWithSnapshot(
  win: OwnershipEngine,
  wantedKeys: ReadonlySet<RootKey>,
  snapshot: WinSnapshot,
  attribution: Attribution,
  clearKeyRegistry: (key: RootKey) => void,
  infoErrors: readonly string[],
): Promise<{ killedGroups: number; errors: string[] }> {
  const liveEntries: Array<{ pgid: number; key: RootKey; members: number[] }> = [];
  for (const key of wantedKeys) {
    const { pid: pgid } = parseRootKey(key);
    if (!engineHasRootKey(win, key, pgid)) {
      // 引擎中已无该精确根，仅出清本地登记表/保留表（零击杀）
      clearKeyRegistry(key);
      continue;
    }
    const members = attribution.members.get(key) ?? [];
    if (members.length === 0) {
      // R-P7：晚于本拍快照开拍登记的根未参与归属判定，跳过出清与忘根
      if (!rootParticipatedInSnapshot(key, snapshot.takenAt)) continue;
      // 目标已无存活成员：不调击杀，直接出清登记表/保留表并忘根（零击杀，不谎报）
      clearKeyRegistry(key);
      engineForgetRoot(win, key, pgid);
      continue;
    }
    liveEntries.push({ pgid, key, members });
  }

  if (liveEntries.length === 0) {
    return { killedGroups: 0, errors: [...infoErrors] };
  }

  const keysToKill = liveEntries.map((e) => e.key);
  let targets: KillTarget[];
  let outcomes: KillOutcome[];
  try {
    ({ targets, outcomes } =
      typeof win.killRootsWithSnapshot === 'function'
        ? await win.killRootsWithSnapshot(keysToKill, snapshot, attribution)
        : await win.killRoots(keysToKill));
  } catch (err) {
    return { killedGroups: 0, errors: [...infoErrors, `无法获取进程信息（${formatWinToolErr(err)}）`] };
  }

  const closure = new Set<number>();
  for (const entry of liveEntries) {
    for (const pid of entry.members) closure.add(pid);
  }
  const targetPidSet = new Set(targets.map((t) => t.pid));
  const outcomeByPid = new Map<number, KillOutcome>();
  for (const o of outcomes) outcomeByPid.set(o.pid, o);

  let killedGroups = 0;
  const errors: string[] = [...infoErrors];

  for (const entry of liveEntries) {
    let allCleared = true;
    let hadEffectiveKill = false;
    let rootError: string | undefined;

    for (const m of entry.members) {
      const cover = findCoveringTarget(m, closure, targetPidSet, snapshot);
      if (cover === null) {
        allCleared = false;
        if (rootError === undefined) rootError = `进程 ${m} 未能确认击杀覆盖`;
        continue;
      }
      const outcome = outcomeByPid.get(cover);
      if (outcome === undefined || !outcome.ok) {
        allCleared = false;
        if (rootError === undefined) rootError = outcome?.error ?? `进程 ${cover} 击杀失败`;
        continue;
      }
      if (cover !== m && (outcome.status === 'gone' || outcome.status === 'reused')) {
        // R-P11：顶端在快照到击杀之间自行退出或被复用，脚本未动手杀子树——
        // 保留登记表 / 保留表与引擎根，避免漏杀活后代
        allCleared = false;
        if (rootError === undefined) {
          rootError = `进程组 ${entry.pgid} 的顶端进程 ${cover} 已退出或被复用，后代进程未能确认终止`;
        }
        continue;
      }
      if (outcome.status !== 'gone' && outcome.status !== 'reused') {
        hadEffectiveKill = true;
      }
    }

    if (allCleared) {
      if (typeof win.forgetRootByKey === 'function') {
        // 真实引擎按精确 RootKey 出清与忘根，天然不受同 PID 新根干扰
        clearKeyRegistry(entry.key);
        win.forgetRootByKey(entry.key);
      } else if (win.keyOfPid(entry.pgid) === entry.key) {
        // fakeEngine 回退分支：仅当同 PID 未被新根接管时才出清与忘根
        clearKeyRegistry(entry.key);
        win.forgetRoot(entry.pgid);
      }
      if (hadEffectiveKill) killedGroups += 1;
    } else if (rootError !== undefined) {
      errors.push(rootError);
    }
  }

  return { killedGroups, errors };
}

/**
 * 结束某工作空间保留的全部根（killKeptProcessesForWorkspace 的 Windows 分支）：
 *   - 该空间没有保留根时免拍快照直接返回（删除工作空间不该白跑一次 PowerShell）
 *   - 需要快照时一律 { fresh: true }；快照失败不击杀、不清保留表，errors 说明
 *   - await 之后按最新保留表复核目标（期间被 process_kill 关掉的不重复处理）
 * 击杀与结算同 process_kill 关闭保留组（killWinRootKeysWithSnapshot）。
 */
async function killKeptRootsForWorkspaceWin(
  win: OwnershipEngine,
  workspaceId: string,
): Promise<KillKeptForWorkspaceResult> {
  const keysOfWorkspace = (): RootKey[] =>
    [...winKeptRoots.values()].filter((k) => k.workspaceId === workspaceId).map((k) => k.key);
  if (keysOfWorkspace().length === 0) return { killed: 0, errors: [] };

  let snapshot: WinSnapshot;
  let attribution: Attribution;
  try {
    ({ snapshot, attribution } = await win.refresh({ fresh: true }));
  } catch (err) {
    return { killed: 0, errors: [`无法获取进程信息（${formatWinToolErr(err)}）`] };
  }

  const wantedKeys = new Set<RootKey>(keysOfWorkspace());
  if (wantedKeys.size === 0) return { killed: 0, errors: [] };

  const { killedGroups, errors } = await killWinRootKeysWithSnapshot(
    win,
    wantedKeys,
    snapshot,
    attribution,
    (key) => {
      // 只出清仍属于该空间的保留条目（与 killRoundProcessWin 的 clearKeyRegistry 同款复核）
      const kept = winKeptRoots.get(key);
      if (kept !== undefined && kept.workspaceId === workspaceId) winKeptRoots.delete(key);
    },
    [],
  );
  return { killed: killedGroups, errors };
}

/**
 * 授权击杀（Windows 引擎路径，按精确 RootKey 隔离并与本次快照绑定）：
 *   - 授权口径与 POSIX 一致：本回合登记 ∪ 同 workspace 保留组（按精确 RootKey 集合判定，绝不跨流/跨工作空间抓同 PID 新根）
 *   - 仅指定 pgid 且未授权时免拍快照直接拒绝；其余路径拍新鲜快照（{ fresh: true }）
 *   - 严格区分「无法获取进程信息」（快照失败 / listeners=null / startMs=null / 监听 pid 不在进程表）
 *     与「不属于本回合或本工作空间保留服务」
 *   - 目标根无存活成员时不调击杀，直接出清登记表/保留表并忘根（零击杀，不谎报）
 *   - 击杀优先走 killRootsWithSnapshot 传入本次快照与归属，避免并发刷新覆盖引擎 this.last 导致快照错位
 *   - 击杀结算按 R-P11 与 OwnershipEngine.runSweep 同口径校验因果覆盖：
 *     未清完的根保留登记表与引擎根并透出 error，仅全部成员确认清除的根出清并忘根
 */
export async function killRoundProcessWin(
  streamSessionId: string,
  target: { pgid?: number; pid?: number; port?: number },
  workspaceId?: string,
): Promise<KillRoundResult> {
  const win = winEngine();
  if (win === null) {
    return { killedGroups: 0, refused: [], error: '无法获取进程信息（Windows 进程归属引擎未启用）' };
  }

  const collectAuthorizedKeys = (): Set<RootKey> => {
    const keys = winRoundRootKeys(streamSessionId, win);
    if (workspaceId !== undefined) {
      for (const kept of winKeptRoots.values()) {
        if (kept.workspaceId === workspaceId) keys.add(kept.key);
      }
    }
    return keys;
  };

  if (target.pgid === undefined && target.pid === undefined && target.port === undefined) {
    return { killedGroups: 0, refused: [] };
  }

  // 仅按 pgid 杀且未授权：免拍快照直接拒绝（设计 §5.6）
  if (
    target.pgid !== undefined
    && target.pid === undefined
    && target.port === undefined
    && matchAuthorizedKeysByPgid(target.pgid, collectAuthorizedKeys()).length === 0
  ) {
    return {
      killedGroups: 0,
      refused: [`pgid ${target.pgid} 不属于本回合进程或本工作空间保留服务`],
    };
  }

  let snapshot: WinSnapshot;
  let attribution: Attribution;
  try {
    ({ snapshot, attribution } = await win.refresh({ fresh: true }));
  } catch (err) {
    return { killedGroups: 0, refused: [], error: `无法获取进程信息（${formatWinToolErr(err)}）` };
  }

  // await 后按最新登记表与保留表构建授权精确 RootKey 集合
  const authorizedKeys = collectAuthorizedKeys();

  const wantedKeys = new Set<RootKey>();
  const refused: string[] = [];
  const infoErrors: string[] = [];

  if (target.pgid !== undefined) {
    const matched = matchAuthorizedKeysByPgid(target.pgid, authorizedKeys);
    if (matched.length > 0) {
      for (const key of matched) wantedKeys.add(key);
    } else {
      refused.push(`pgid ${target.pgid} 不属于本回合进程或本工作空间保留服务`);
    }
  }

  if (target.pid !== undefined) {
    const key = attribution.rootOf.get(target.pid);
    if (key !== undefined && authorizedKeys.has(key)) {
      wantedKeys.add(key);
    } else {
      const row = snapshot.rows.get(target.pid);
      if (row === undefined) {
        refused.push(`pid ${target.pid} 不存在`);
      } else if (row.startMs === null) {
        infoErrors.push('无法获取进程信息（进程启动时刻读不到）');
      } else {
        refused.push(`pid ${target.pid} 不属于本回合进程或本工作空间保留服务`);
      }
    }
  }

  if (target.port !== undefined) {
    if (snapshot.listeners === null) {
      infoErrors.push('无法获取进程信息（端口监听信息不可用）');
    } else {
      const listenPids = snapshot.listeners.get(target.port) ?? [];
      if (listenPids.length > 0) {
        let matchedPort = false;
        let missingRow = false;
        let missingStartMs = false;
        for (const lp of listenPids) {
          const key = attribution.rootOf.get(lp);
          if (key !== undefined && authorizedKeys.has(key)) {
            wantedKeys.add(key);
            matchedPort = true;
          } else {
            const row = snapshot.rows.get(lp);
            if (row === undefined) missingRow = true;
            else if (row.startMs === null) missingStartMs = true;
          }
        }
        if (!matchedPort) {
          if (missingStartMs) {
            infoErrors.push('无法获取进程信息（端口监听进程的启动时刻读不到）');
          } else if (missingRow) {
            infoErrors.push('无法获取进程信息（端口监听进程不在进程表中）');
          } else {
            refused.push(`端口 ${target.port} 的监听进程不属于本回合进程或本工作空间保留服务`);
          }
        }
      }
    }
  }

  if (wantedKeys.size === 0) {
    return {
      killedGroups: 0,
      refused,
      ...(infoErrors.length > 0 ? { error: infoErrors.join('；') } : {}),
    };
  }

  const clearKeyRegistry = (key: RootKey): void => {
    removeWinStreamRootKey(streamSessionId, key);
    // 跨 workspace 隔离：仅清理属于当前 workspaceId 的保留条目
    const kept = winKeptRoots.get(key);
    if (kept !== undefined && workspaceId !== undefined && kept.workspaceId === workspaceId) {
      winKeptRoots.delete(key);
    }
  };

  // 击杀与 R-P11 结算在 killWinRootKeysWithSnapshot（与工作空间删除收尾共用）；
  // 失败说明合并成一个 error 字段（infoErrors 打头），零击杀且带 error 时上层按失败透传
  const { killedGroups, errors } = await killWinRootKeysWithSnapshot(
    win,
    wantedKeys,
    snapshot,
    attribution,
    clearKeyRegistry,
    infoErrors,
  );
  return {
    killedGroups,
    refused,
    ...(errors.length > 0 ? { error: errors.join('；') } : {}),
  };
}
