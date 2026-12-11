// electron/src/main/sandbox/win-process-ownership.ts
//
// Windows 进程归属判定（设计 docs/specs/2026-12-11-windows-process-ownership-design.md §5.3 / §5.4 / §5.5）。
//
// 取舍一句话：「以登记的 shell 为根，按父 pid 链加创建时刻认后代——判不出就不认」。
//
// 这里是纯函数部分：类型、常量与四个函数，全部在一份快照上现算——不持有状态、不读时钟、
// 不改入参。平台无关：不读 process.platform，macOS 上的单测与 Windows 真机走同一段代码。
//
// 六条规则（记号：根 S、快照行 P；T = IDENTITY_TOLERANCE_MS，C = CLOCK_SLACK_MS；窗口两端都含端点）：
//   O1 活根       快照里有同一 pid 的行，且 P.startMs ∈ [下侧, S.spawnedAt + C] → 根自己的那一行属于根
//   O2 活父链     父进程在快照里且已判属于某根，P.startMs ≥ 父的 startMs − C → 属于同一个根
//   O3 退出的根   退出已上报：直接子进程的 P.startMs 落在 [下侧, S.exitedAt + C]
//   O4 精确身份   观测表里有 pid 与 startMs 都相同的记录 → 属于该记录的根
//   O5 退出的根   退出没上报、但根曾被快照见到：[下侧, S.lastSeenAt + T]
//   O6 其余       一律不属于——startMs 缺失、任一时间条件不满足、两个根的规则同时命中同一行
//
// 一个进程只归一个根。O4 认下的行与 O1 胜出的行不可被覆盖；其余候选（O3 / O5 的直接子进程窗口、
// O2 活链扩张）写进同一张三态归属表——未访问 / 单一根键 / 争议，只升不降：一行收到两个不同的根键
// 就升为争议并沿活链向下传，不属于任何一个根（设计附录 A 的 R-P6）。
//
// 死根窗口的持有者闸（设计 §5.4、附录 A 的 R-P10）：按 O3 / O5 认直接子进程之前，先看这个 pid 此刻
// 在快照里的持有者 H。子进程出生晚于 H.startMs + C 的不是这个根的（出生时 pid 已经归 H）；早于
// H.startMs − C 的照窗口认（H 不可能是它的父进程）；夹在中间的是分不清是谁的——争议。自己那一行
// （按 O1 对得上的那一行）有争议的根，这一拍不取窗口：谁是在世的那一位分不清。
//
// 「下侧」是这个根的直接子进程（含它自己那一行）最早可能的启动时刻（设计 §5.4、附录 A 的 R-P9）：
// S.spawnCalledAt − C，没报调用时刻（旧子进程）时退回 S.spawnedAt − T。pid 只会在上一位持有者退出
// 之后被复用，而那一定早于「调用 spawn()」——上一位 pid 持有者留下的孤儿一律出生在下侧之前。
//
// 前提（设计 §5.4、附录 A 的 R-P7）：一个根只参与「开拍不早于它登记」的快照的判定（takenAt ≥ S.spawnedAt）。
// 在途快照会被后来的触发点共用；开拍早于登记时，快照里的进程表可能拍在根进程存在之前，同 pid 的
// 那一行是上一位持有者——这时按位置认的规则（O1、O2 链、O3 / O5 的直接子进程窗口）一条都不认。
// O4 不在其中：身份记录凭 pid 加启动时刻认进程，不靠位置。
//
// 两个余量各管一个方向（设计 §5.4、附录 A 的 R-P5），没有宽限窗：
//   - 容差 T 只用在两处退路上——旧子进程没报调用时刻时「下侧」的退路；快照开拍早于真正查到进程
//     （O5 的上侧）
//   - 时钟余量 C 只用在因果方向上不该发生、只可能有计量误差的一侧——进程创建不会晚于 spawn()
//     返回；子进程不会早于父进程；子进程不会晚于父进程的退出上报；进程创建不会早于调用 spawn()。
//     这些方向上放 2 秒，会在 pid 被快速复用时罩住无关进程（Windows 挑最小的可用 pid）
//
// 安全性来自每一条上界（设计 §5.4）：进程活着时 pid 不会被别人占用，O1 / O2 只留因果方向上的
// 时钟余量；退出的根以上报的退出时刻、或最后一次见到的时刻封顶——根退出之后 pid 被无关进程
// 复用，那个进程（和它的子进程）的创建时刻落在上界之外。复用者还在快照里时再加一道持有者闸
// （R-P10）：它的子进程只要出生得比它晚得多就不是死根的，出生时刻夹在它启动前后的时钟余量里的
// 分不清是谁的。没有任何规则拿「现在谁占着这个 pid」去放宽上界；机器重启之后所有上界都在过去，
// 旧台账里的根自然什么都认不到。
//
// 时刻口径：snapshot.takenAt 是开拍时刻——既当作「最近一次见到」写进 lastSeenAt（它是 O5 的上界，
// 取早只会收紧上界），也是归属前提的门槛（上面的 R-P7）；没有「到期」类规则。
//
// 模块边界：主进程专属（与 win-process-view 同一条约束），不得进入 runtime 子进程的静态
// import 图；对 win-process-view 只有类型依赖。
import type { WinProcessRow, WinSnapshot } from './win-process-view';

/** 根登记项：agent 启动的每一条命令的 shell 进程（设计 §5.3） */
export interface RootRecord {
  /** shell 的 pid——即 proc-group:register 的 pgid（Windows 上就是 shell 的 pid） */
  pid: number;
  /** runtime 子进程调用 spawn() 之前记下的时刻（epoch 毫秒）；旧子进程没报时为 null（设计 R-P9） */
  spawnCalledAt: number | null;
  /** runtime 子进程 spawn 返回之后记下的 Date.now()（epoch 毫秒） */
  spawnedAt: number;
  /** shell 退出时上报的时刻；未来得及上报保持 null */
  exitedAt: number | null;
  /** 最近一次在快照里见到它的时刻；从没被拍到过保持 null */
  lastSeenAt: number | null;
  streamSessionId: string;
  /** process_keep 的产物 */
  kept: boolean;
}

/**
 * 观测项：某次快照里被判定属于某个根的活进程。作用是凭身份而不是凭位置找回进程——
 * 只要被快照见过一次，之后哪怕父进程退出、链断了，也能凭 pid 加 startMs 再认出它（O4）。
 */
export interface ObservedRecord {
  pid: number;
  ppid: number;
  /** 首次认出时快照给的启动时刻（epoch 毫秒）；O4 按它精确核对 */
  startMs: number;
  /** 镜像名（不记命令行——可能带凭据，设计 D15） */
  name: string;
  /** 属于哪个根 */
  rootPid: number;
  rootSpawnedAt: number;
  /** 最近一次在快照里见到它的时刻 */
  lastSeenAt: number;
}

/** 根键：`pid:spawnedAt`——同一 pid 的两次登记是两个根（pid 会被复用，登记号本身不是身份） */
export type RootKey = string;

export function rootKeyOf(pid: number, spawnedAt: number): RootKey {
  return `${pid}:${spawnedAt}`;
}

/**
 * 容差（毫秒）。只用在两处退路上：旧子进程没报调用 spawn 的时刻时「下侧」的退路（下侧见 lowerBoundOf）；
 * 快照开拍早于真正查到进程（O5 的上侧）。取值与「不设宽限窗」见设计 D14，方向见附录 A 的 R-P5。
 */
export const IDENTITY_TOLERANCE_MS = 2000;

/**
 * 因果方向的计量余量（毫秒）：进程创建不会晚于 spawn 返回、也不会早于调用 spawn；子进程不会早于父进程；
 * 子进程不会晚于父进程的退出上报——这些方向上不该发生，只可能有计量误差。放 2 秒会在 pid 被快速
 * 复用时罩住无关进程（设计附录 A 的 R-P5、R-P9）。
 */
export const CLOCK_SLACK_MS = 50;

/** 一次归属判定的结果：每个进程属于哪个根、每个根名下有哪些进程 */
export interface Attribution {
  /** pid → 根键；只含判出了归属的进程 */
  rootOf: Map<number, RootKey>;
  /** 根键 → 名下进程的 pid（升序）；没有成员的根没有条目 */
  members: Map<RootKey, number[]>;
}

// ───────────────────────── 内部：快照索引与单条规则 ─────────────────────────

/** 带启动时刻的进程行——只有这种行参与判定（O6：startMs 缺失不属于） */
type DatedRow = WinProcessRow & { startMs: number };

function hasStartTime(row: WinProcessRow): row is DatedRow {
  return row.startMs !== null;
}

/** 快照索引：开拍时刻、带启动时刻的行，以及按父 pid 归并的子进程 */
interface RowIndex {
  /** 开拍时刻——归属前提的门槛（见 participatesIn） */
  takenAt: number;
  rows: Map<number, DatedRow>;
  /** 父 pid → 子进程 */
  children: Map<number, DatedRow[]>;
}

function indexRows(snapshot: WinSnapshot): RowIndex {
  const rows = new Map<number, DatedRow>();
  const children = new Map<number, DatedRow[]>();
  for (const row of snapshot.rows.values()) {
    if (!hasStartTime(row)) continue;
    rows.set(row.pid, row);
    const siblings = children.get(row.ppid);
    if (siblings === undefined) children.set(row.ppid, [row]);
    else siblings.push(row);
  }
  return { takenAt: snapshot.takenAt, rows, children };
}

/**
 * 归属前提（设计 §5.4、附录 A 的 R-P7）：根只参与「开拍不早于它登记」的快照的判定。
 * 在途快照会被后来的触发点共用——开拍早于登记时，快照里的进程表可能拍在根进程存在之前，
 * 同 pid 的那一行是上一位持有者，按位置认的规则一条都不认。
 */
function participatesIn(index: RowIndex, root: RootRecord): boolean {
  return index.takenAt >= root.spawnedAt;
}

/** 时间窗口 [lower, upper]，两端都含端点 */
interface TimeWindow {
  lower: number;
  upper: number;
}

function inWindow(startMs: number, span: TimeWindow): boolean {
  return startMs >= span.lower && startMs <= span.upper;
}

/**
 * 「下侧」：这个根的直接子进程（含它自己那一行）最早可能的启动时刻（设计 §5.4、附录 A 的 R-P9）。
 * pid 只会在上一位持有者退出之后被复用，而那一定早于「调用 spawn()」——所以取调用时刻减时钟余量；
 * 没报调用时刻（旧子进程）时只能退回 spawnedAt − T。
 */
function lowerBoundOf(root: RootRecord): number {
  if (root.spawnCalledAt !== null) return root.spawnCalledAt - CLOCK_SLACK_MS;
  return root.spawnedAt - IDENTITY_TOLERANCE_MS;
}

/**
 * O1：根活着——快照里有同一 pid 的行，且它的启动时刻不早于「下侧」、不晚于 spawn 返回超过时钟余量
 * （进程创建不会早于调用 spawn()，也不会晚于 spawn() 返回多少）。不活着返回 null。
 */
function aliveRowOf(rows: ReadonlyMap<number, DatedRow>, root: RootRecord): DatedRow | null {
  const row = rows.get(root.pid);
  if (row === undefined) return null;
  return row.startMs >= lowerBoundOf(root) && row.startMs <= root.spawnedAt + CLOCK_SLACK_MS ? row : null;
}

/**
 * O2 的时间条件：子进程的启动时刻不早于父进程的启动时刻超过时钟余量（子进程不会早于父进程）。
 * 父进程就在快照里、活着，pid 不会被别人占用——所以没有上界，子进程创建得多晚都算。
 */
function isLiveChild(child: DatedRow, parent: DatedRow): boolean {
  return child.startMs >= parent.startMs - CLOCK_SLACK_MS;
}

/**
 * 退出的根的直接子进程窗口。下界都是「下侧」（见 lowerBoundOf）：
 *   - 退出已上报（O3）：上界 exitedAt + 时钟余量——上报只会晚于真实退出
 *   - 退出没上报、但曾被快照见到（O5）：上界 lastSeenAt + T——开拍早于真正查到进程
 *   - 都没有：null——不认任何子进程（O6）
 */
function deadChildWindow(root: RootRecord): TimeWindow | null {
  const lower = lowerBoundOf(root);
  if (root.exitedAt !== null) return { lower, upper: root.exitedAt + CLOCK_SLACK_MS };
  return root.lastSeenAt === null ? null : { lower, upper: root.lastSeenAt + IDENTITY_TOLERANCE_MS };
}

/** O4 的身份索引：pid → 启动时刻 → 根键。记录指向的根不在根列表里也照常入索引——身份记录说的是「这个进程是谁的」，与根此刻在不在册无关 */
function identityIndexOf(observed: readonly ObservedRecord[]): Map<number, Map<number, RootKey>> {
  const index = new Map<number, Map<number, RootKey>>();
  for (const o of observed) {
    let byStart = index.get(o.pid);
    if (byStart === undefined) {
      byStart = new Map<number, RootKey>();
      index.set(o.pid, byStart);
    }
    byStart.set(o.startMs, rootKeyOf(o.rootPid, o.rootSpawnedAt));
  }
  return index;
}

/** rootKeyOf 的逆运算：从根键取回根的 pid 与 spawn 时刻 */
function parseRootKey(key: RootKey): { pid: number; spawnedAt: number } {
  const sep = key.indexOf(':');
  return { pid: Number(key.slice(0, sep)), spawnedAt: Number(key.slice(sep + 1)) };
}

// ───────────────────────── 四个纯函数 ─────────────────────────

/**
 * 归属判定（设计 §5.4）：这份快照里的活进程分别属于哪个根。
 *
 * 前提（附录 A 的 R-P7）：开拍早于登记的根不参与这一拍的判定，它的 O1、直接子进程窗口、活链扩张都不认。
 * 一个进程只归一个根。归属是一张三态表——未访问 / 单一根键 / 争议——只升不降：
 *   1. O4 身份记录——有记录的行直接归记录里的根，不可被覆盖（不受前提约束：身份记录不靠位置）
 *   2. O1——根自己那一行，只有这一个根提出才算它赢下，赢下的行不可被覆盖；两个以上的根提出（R-P6）
 *      或已被 O4 认给别的根，它都不算赢
 *   3. 没赢下自己那一行的根，按 O3 / O5 的时间窗口给直接子进程提候选——先过「持有者闸」（附录 A 的 R-P10）：
 *      这个 pid 此刻在快照里的持有者 H，子进程出生比 H 早得多照窗口认，晚得多不是这个根的，
 *      夹在时钟余量里的分不清是谁的、记争议；自己那一行有争议的根这一拍不取窗口
 *   4. 活链扩张（O2）：每一行的归属沿 isLiveChild 向下传，根键往下传，争议也往下传
 * 第 3、4 步写进同一张表：一行收到两个不同的根键就升为争议，之后也不能再被认领（设计附录 A 的 R-P6）。
 */
export function attribute(
  snapshot: WinSnapshot,
  roots: readonly RootRecord[],
  observed: readonly ObservedRecord[],
): Attribution {
  return attributeIndexed(indexRows(snapshot), roots, observed);
}

/** 归属的三态之一：这一行可能属于两个以上的根——不属于任何一个（设计附录 A 的 R-P6） */
const BLOCKED: unique symbol = Symbol('blocked');

type Ownership = RootKey | typeof BLOCKED;

function attributeIndexed(
  index: RowIndex,
  roots: readonly RootRecord[],
  observed: readonly ObservedRecord[],
): Attribution {
  const rootOf = new Map<number, RootKey>();
  const members = new Map<RootKey, number[]>();
  /** 每一行的归属：没有条目 = 还没有归属；根键 = 只可能是这一个根的；BLOCKED = 有争议 */
  const owner = new Map<DatedRow, Ownership>();
  /** 归属不可被覆盖的行：O4 认下的、O1 胜出的 */
  const fixed = new Set<DatedRow>();
  /** 归属刚变过、还没向下扩张的行 */
  const pending: DatedRow[] = [];

  /**
   * 把一个候选归属并入某一行：与现有归属是同一个根不变；两个不同的根升为争议；
   * 已是争议或不可被覆盖的行不受影响。
   */
  const offer = (row: DatedRow, value: Ownership): void => {
    const current = owner.get(row);
    if (current === undefined) {
      owner.set(row, value);
    } else if (current === value || current === BLOCKED || fixed.has(row)) {
      return;
    } else {
      owner.set(row, BLOCKED);
    }
    pending.push(row);
  };

  // 1. O4 精确身份
  for (const [pid, byStart] of identityIndexOf(observed)) {
    const row = index.rows.get(pid);
    if (row === undefined) continue;
    const key = byStart.get(row.startMs);
    if (key === undefined) continue;
    owner.set(row, key);
    fixed.add(row);
    pending.push(row);
  }

  // 前提（R-P7）：开拍早于登记的根不参与这一拍的判定
  const present = roots.filter((root) => participatesIn(index, root));

  // 2. O1：根自己的那一行。先在各根之间裁——只有一个根提出才算它赢下
  const claimed = new Map<DatedRow, Ownership>();
  for (const root of present) {
    const row = aliveRowOf(index.rows, root);
    if (row === null) continue;
    const key = rootKeyOf(root.pid, root.spawnedAt);
    const prior = claimed.get(row);
    if (prior === undefined) claimed.set(row, key);
    else if (prior !== key) claimed.set(row, BLOCKED);
  }
  for (const [row, value] of claimed) {
    // 已被 O4 认走：身份记录更硬
    if (owner.has(row)) continue;
    owner.set(row, value);
    if (value !== BLOCKED) fixed.add(row);
    pending.push(row);
  }

  // 3. 没赢下自己那一行的根：直接子进程按 O3 / O5 的时间窗口提候选，先过「持有者闸」（R-P10）
  for (const root of present) {
    const key = rootKeyOf(root.pid, root.spawnedAt);
    // 「自己那一行」= 按 O1 对得上的那一行
    const ownRow = aliveRowOf(index.rows, root);
    // 它赢下了：直接子进程全由 O2 从那一行扩张（第 4 步），不取窗口。
    // 它有争议：谁是在世的那一位分不清，这一拍也不取窗口——带退出上报的一方照取窗口，
    // 会把另一方（可能是已保留的）或用户的子进程单方面认走
    if (ownRow !== null && (owner.get(ownRow) === key || owner.get(ownRow) === BLOCKED)) continue;
    const window = deadChildWindow(root);
    if (window === null) continue;
    // 这个 pid 此刻在快照里的持有者（读不到启动时刻的行不在索引里，等于没有——那就没有闸）
    const holder = index.rows.get(root.pid);
    for (const child of index.children.get(root.pid) ?? []) {
      if (!inWindow(child.startMs, window)) continue;
      if (holder === undefined || child.startMs < holder.startMs - CLOCK_SLACK_MS) {
        // 没有持有者，或子进程比持有者早得多（持有者不可能是它的父进程）：照窗口认
        offer(child, key);
      } else if (child.startMs <= holder.startMs + CLOCK_SLACK_MS) {
        // 持有者启动的时钟余量之内出生：分不清是现持有者的还是上一位持有者的——争议，谁也不认
        offer(child, BLOCKED);
      }
      // 比持有者晚得多：出生时 pid 已经归现持有者，不是这个根的
    }
  }

  // 4. 活链扩张（O2）。每一行的归属至多变两次（根键 → 争议），所以必然终止；
  //    offer 是可交换、可结合的并，结果与处理次序无关
  for (let i = 0; i < pending.length; i += 1) {
    const row = pending[i];
    if (row === undefined) continue;
    const value = owner.get(row);
    if (value === undefined) continue;
    for (const child of index.children.get(row.pid) ?? []) {
      if (isLiveChild(child, row)) offer(child, value);
    }
  }

  for (const [row, value] of owner) {
    if (value === BLOCKED) continue;
    rootOf.set(row.pid, value);
    const list = members.get(value);
    if (list === undefined) members.set(value, [row.pid]);
    else list.push(row.pid);
  }
  for (const list of members.values()) list.sort((a, b) => a - b);
  return { rootOf, members };
}

/**
 * 击杀目标（设计 §5.6）：所给各根的存活闭包里，父进程不在闭包里的进程。
 * 活着的子树由击杀脚本沿父子表逐跳核对因果后覆盖（包括快照之后才出生的，附录 A 的 R-P8），
 * 所以只选顶端；断链的孤儿父进程不在闭包里，各自入选。返回 pid 升序。
 */
export function pickKillTargets(attribution: Attribution, snapshot: WinSnapshot, keys: readonly RootKey[]): number[] {
  const closure = new Set<number>();
  for (const key of keys) {
    for (const pid of attribution.members.get(key) ?? []) closure.add(pid);
  }
  const targets: number[] = [];
  for (const pid of closure) {
    // 成员不在快照里就核不了父进程——不选（判不出就不杀）
    const row = snapshot.rows.get(pid);
    if (row === undefined) continue;
    if (row.ppid !== pid && closure.has(row.ppid)) continue;
    targets.push(pid);
  }
  return targets.sort((a, b) => a - b);
}

/**
 * 快照刷新（设计 §5.5）——任何触发点拿到快照后都走同一步骤：
 *   1. 刷新观测项的存活：还在快照里且启动时刻相同才留下并刷 lastSeenAt，不在的删掉
 *   2. 归属判定——拿还没刷新的根来判：赢下 O1 的活根走 O2，不读 lastSeenAt；没赢下的根不该拿本拍的
 *      takenAt 放宽自己的 O5 窗口
 *   3. 把新认出的活进程补进观测表——归属到哪个根就记哪个根，lastSeenAt 取快照时刻
 *   4. 根的 lastSeenAt（步骤 1 里根的那一半，要等归属判定的结果）：只有赢下归属判定的根才刷，不删
 * 返回新数组，不改入参。
 */
export function refresh(
  snapshot: WinSnapshot,
  roots: readonly RootRecord[],
  observed: readonly ObservedRecord[],
): { roots: RootRecord[]; observed: ObservedRecord[]; attribution: Attribution } {
  const index = indexRows(snapshot);
  const takenAt = snapshot.takenAt;

  // 步骤 1：刷新观测项的存活。核对口径与 O4 一致——pid 加启动时刻精确相同
  const observedOut: ObservedRecord[] = [];
  for (const o of observed) {
    if (index.rows.get(o.pid)?.startMs !== o.startMs) continue;
    observedOut.push({ ...o, lastSeenAt: takenAt });
  }

  // 步骤 2：归属判定
  const attribution = attributeIndexed(index, roots, observedOut);

  // 步骤 3：新认出的活进程补进观测表（已在表里的按 pid 加启动时刻判，不重复写）
  const known = identityIndexOf(observedOut);
  const added: ObservedRecord[] = [];
  for (const pid of [...attribution.rootOf.keys()].sort((a, b) => a - b)) {
    const row = index.rows.get(pid);
    const key = attribution.rootOf.get(pid);
    // 归属结果只含快照里带启动时刻的行，这两个查不到都不会发生；真发生了就不写
    if (row === undefined || key === undefined || known.get(pid)?.has(row.startMs)) continue;
    const owner = parseRootKey(key);
    added.push({
      pid,
      ppid: row.ppid,
      startMs: row.startMs,
      name: row.name,
      rootPid: owner.pid,
      rootSpawnedAt: owner.spawnedAt,
      lastSeenAt: takenAt,
    });
  }

  // 步骤 4：根的 lastSeenAt。见到的是「这个根自己那一行」才刷——那一行在归属判定里确实判给了它。
  // 双 O1 争议行、已被别的根凭身份记录占着的行都不算：否则没被见过的根（O6）会悄悄变成 O5 根，
  // 之后经 O5 窗口认领无关进程的子进程
  const rootsOut = roots.map((root): RootRecord =>
    ownsOwnRow(index, root, attribution) ? { ...root, lastSeenAt: takenAt } : { ...root },
  );
  return { roots: rootsOut, observed: [...observedOut, ...added], attribution };
}

/** 这一份快照里，根自己那一行（pid 相同、过 O1、过前提）确实判给了这个根 */
function ownsOwnRow(index: RowIndex, root: RootRecord, attribution: Attribution): boolean {
  if (!participatesIn(index, root) || aliveRowOf(index.rows, root) === null) return false;
  return attribution.rootOf.get(root.pid) === rootKeyOf(root.pid, root.spawnedAt);
}
