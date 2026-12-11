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
// 复用，那个进程（和它的子进程）的创建时刻落在上界之外。没有任何规则拿「现在谁占着这个 pid」
// 去放宽上界；机器重启之后所有上界都在过去，旧台账里的根自然什么都认不到。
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

/**
 * 根的直接子进程的时间条件（逐个根判，还没看别的根是不是也认）：
 * 根活着按 O2（父进程就在快照里，只核下界）；退出的根按 O3 / O5 的窗口；窗口都没有返回 null（O6）。
 * 与第 4 步的扩张用同一条 isLiveChild——种子与扩张对活链的判断不会各说各话。
 */
function directChildTest(rows: ReadonlyMap<number, DatedRow>, root: RootRecord): ((child: DatedRow) => boolean) | null {
  const rootRow = aliveRowOf(rows, root);
  if (rootRow !== null) return (child) => isLiveChild(child, rootRow);
  const window = deadChildWindow(root);
  return window === null ? null : (child) => inWindow(child.startMs, window);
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
 * 一个进程只归一个根，认领的次序固定：
 *   1. O4 身份记录——有记录的进程归记录里的根，并成为 O2 的起点（不受前提约束：身份记录不靠位置）
 *   2. O1 根自己的那一行
 *   3. 直接子进程——活根按下界，退出的根按窗口（O3 / O5）
 *   4. O2 沿活链扩张，直到认不出新进程
 * 第 2、3 步里同一行被两个以上的根同时命中时不认，之后也不能再经父 pid 链认领它（设计附录 A 的 R-P6）。
 */
export function attribute(
  snapshot: WinSnapshot,
  roots: readonly RootRecord[],
  observed: readonly ObservedRecord[],
): Attribution {
  return attributeIndexed(indexRows(snapshot), roots, observed);
}

function attributeIndexed(
  index: RowIndex,
  roots: readonly RootRecord[],
  observed: readonly ObservedRecord[],
): Attribution {
  const rootOf = new Map<number, RootKey>();
  const members = new Map<RootKey, number[]>();
  /** 有争议而不认的进程：之后谁也不能再经父 pid 链认领它 */
  const blocked = new Set<number>();
  /** 已认领、还没沿链扩张的进程 */
  const pending: Array<{ row: DatedRow; key: RootKey }> = [];

  /** 认领；已经被认领、或不认的进程返回 false */
  const claim = (row: DatedRow, key: RootKey): boolean => {
    if (rootOf.has(row.pid) || blocked.has(row.pid)) return false;
    rootOf.set(row.pid, key);
    const list = members.get(key);
    if (list === undefined) members.set(key, [row.pid]);
    else list.push(row.pid);
    return true;
  };

  /**
   * 规则直接判出来的行先提候选再落定：一行只被一个根提出才认领，被两个以上的根提出就不认
   * （值 null = 有争议）。先到先得会在 pid 复用时把一个根的进程树判给另一个根；都不认的代价
   * 只是那一拍上漏认（设计附录 A 的 R-P6）。
   */
  const proposals = new Map<DatedRow, RootKey | null>();
  const propose = (row: DatedRow, key: RootKey): void => {
    if (rootOf.has(row.pid) || blocked.has(row.pid)) return;
    const prior = proposals.get(row);
    if (prior === undefined) proposals.set(row, key);
    else if (prior !== key) proposals.set(row, null);
  };
  const settle = (): void => {
    for (const [row, key] of proposals) {
      if (key === null) blocked.add(row.pid);
      else if (claim(row, key)) pending.push({ row, key });
    }
    proposals.clear();
  };

  // 1. O4 精确身份
  for (const [pid, byStart] of identityIndexOf(observed)) {
    const row = index.rows.get(pid);
    if (row === undefined) continue;
    const key = byStart.get(row.startMs);
    if (key !== undefined && claim(row, key)) pending.push({ row, key });
  }

  // 前提（R-P7）：开拍早于登记的根不参与这一拍的判定——它的 O1、直接子进程窗口、活链扩张都不认
  const present = roots.filter((root) => participatesIn(index, root));

  // 2. O1 根自己的那一行
  for (const root of present) {
    const row = aliveRowOf(index.rows, root);
    if (row !== null) propose(row, rootKeyOf(root.pid, root.spawnedAt));
  }
  settle();

  // 3. 直接子进程：活根按 O2（父进程就在快照里，只核下界），退出的根按 O3 / O5 的窗口
  for (const root of present) {
    const hit = directChildTest(index.rows, root);
    if (hit === null) continue;
    const key = rootKeyOf(root.pid, root.spawnedAt);
    for (const child of index.children.get(root.pid) ?? []) {
      if (hit(child)) propose(child, key);
    }
  }
  settle();

  // 4. O2 沿活链扩张：已认领的进程的子进程归同一个根，每一步都核下界
  for (;;) {
    const next = pending.pop();
    if (next === undefined) break;
    for (const child of index.children.get(next.row.pid) ?? []) {
      if (isLiveChild(child, next.row) && claim(child, next.key)) pending.push({ row: child, key: next.key });
    }
  }

  for (const list of members.values()) list.sort((a, b) => a - b);
  return { rootOf, members };
}

/**
 * 击杀目标（设计 §5.6）：所给各根的存活闭包里，父进程不在闭包里的进程。
 * 活着的子树由父进程那一次 taskkill /T 覆盖（包括快照之后才出生的），所以只选顶端；
 * 断链的孤儿父进程不在闭包里，各自入选。返回 pid 升序。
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
