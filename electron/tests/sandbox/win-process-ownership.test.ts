// electron/tests/sandbox/win-process-ownership.test.ts
//
// Windows 进程归属判定（sandbox/win-process-ownership.ts 的四个纯函数）行为锁——设计
// docs/specs/2026-12-11-windows-process-ownership-design.md §5.4 / §5.5，计划任务 2。
//
// 覆盖面：
//   - attribute：O1–O6 六条规则、两个余量与「下侧」的端点、归属前提（根只参与开拍不早于登记的
//     快照，R-P7）、下侧改用调用 spawn 之前的时刻（R-P9）、死根窗口的持有者闸（R-P10）、O4 与 O1 胜出者
//     不可被覆盖、有争议就不认并沿活链向下传（R-P6）、实录形态（死根 → cmd → java → java）、两个根的闭包不串
//   - pickKillTargets：只选父进程不在闭包里的进程
//   - refresh：根与观测项的 lastSeenAt 刷新（只有赢下归属判定的根才刷）、不在快照里的观测项清掉、
//     新认出的进程进观测表
//
// 位置约定：前三个 describe 是任务书原文（逐字）；其后标「补充」的是任务书之外加的端点 / 空输入 /
// 规则之间次序 / 各次修订与两次评审修复的回归用例（研发红线：错误路径与空输入必须有专项用例）。
//
// 本文件没有 mock：三个函数都是纯函数，入参是手搭的快照、根登记项与观测项。

import { describe, it, expect } from 'vitest';
import type { WinProcessRow, WinSnapshot } from '../../src/main/sandbox/win-process-view';
import { attribute, pickKillTargets, refresh, rootKeyOf, IDENTITY_TOLERANCE_MS, CLOCK_SLACK_MS, type RootRecord, type ObservedRecord } from '../../src/main/sandbox/win-process-ownership';

const row = (pid: number, ppid: number, startMs: number | null): WinProcessRow => ({ pid, ppid, startMs, name: `p${pid}.exe`, command: `cmd-${pid}` });
const snap = (takenAt: number, rows: WinProcessRow[]): WinSnapshot => ({ takenAt, rows: new Map(rows.map((r) => [r.pid, r])), listeners: null });
const root = (pid: number, spawnedAt: number, over: Partial<RootRecord> = {}): RootRecord => ({ pid, spawnCalledAt: spawnedAt, spawnedAt, exitedAt: null, lastSeenAt: null, streamSessionId: 's1', kept: false, ...over });   // 缺省当作 spawn 立刻返回
const K = (pid: number, spawnedAt: number) => rootKeyOf(pid, spawnedAt);
/** 实录形态：shell 100 已退出并上报，留下 cmd 500 → Maven 的 java 600 → 网关的 java 700 */
const liveCase = () => ({
  root: root(100, 1000, { exitedAt: 1500 }),
  snap: snap(9000, [row(500, 100, 1200), row(600, 500, 1300), row(700, 600, 2000)]),
});

describe('attribute（O1–O6）', () => {
  it('O1 活根：进程创建落在「调用 spawn 之后、spawn 返回之后一会儿」属于；早于调用 spawn（上一位持有者的后代）或晚于返回超过时钟余量（pid 已被别的进程占用）不属于', () => {
    const key = K(100, 1000);
    const r = root(100, 1000, { spawnCalledAt: 700 });   // 这次 spawn 300ms 才返回
    expect(attribute(snap(5000, [row(100, 1, 700)]), [r], []).members.get(key)).toEqual([100]);
    expect(attribute(snap(5000, [row(100, 1, 1000 + CLOCK_SLACK_MS)]), [r], []).members.get(key)).toEqual([100]);
    expect(attribute(snap(5000, [row(100, 1, 1000 + CLOCK_SLACK_MS + 1)]), [r], []).rootOf.size).toBe(0);
    expect(attribute(snap(5000, [row(100, 1, 700 - CLOCK_SLACK_MS - 1)]), [r], []).rootOf.size).toBe(0);
  });
  it('O1 没报 spawnCalledAt（旧子进程）时下侧退回 spawnedAt − T', () => {
    const r = root(100, 1000, { spawnCalledAt: null });
    expect(attribute(snap(5000, [row(100, 1, 1000 - IDENTITY_TOLERANCE_MS)]), [r], []).rootOf.get(100)).toBeDefined();
    expect(attribute(snap(5000, [row(100, 1, 1000 - IDENTITY_TOLERANCE_MS - 1)]), [r], []).rootOf.size).toBe(0);
  });
  it('O1 快照开拍早于根的登记时，同 pid 的那一行不属于它——可能是上一位持有者（设计 §5.4 前提）', () => {
    // 快照 900 开拍，根 1000 才登记：那一行的启动时刻 800 落在窗口里也不认；换一张开拍不早于登记的快照就认
    expect(attribute(snap(900, [row(100, 1, 800)]), [root(100, 1000, { spawnCalledAt: 700 })], []).rootOf.size).toBe(0);
    expect(attribute(snap(1000, [row(100, 1, 800)]), [root(100, 1000, { spawnCalledAt: 700 })], []).rootOf.get(100)).toBeDefined();
    expect(attribute(snap(900, [row(500, 100, 800)]), [root(100, 1000, { spawnCalledAt: 700, exitedAt: 1500 })], []).rootOf.size).toBe(0);
  });
  it('O2 活父链：子进程创建早于父进程超过时钟余量不属于（这个 pid 曾被别人占着）', () => {
    expect(attribute(snap(5000, [row(100, 1, 1000), row(500, 100, 1000 - CLOCK_SLACK_MS - 1)]), [root(100, 1000)], []).rootOf.has(500)).toBe(false);
  });
  it('O2 + O3 实录形态：死根的直接子进程与它的整条活链都属于同一个根', () => {
    const { root: r, snap: s } = liveCase();
    const a = attribute(s, [r], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([500, 600, 700]);
    expect(a.rootOf.get(700)).toBe(K(100, 1000));
  });
  it('O3 退出已上报的根：子进程创建晚于 exitedAt + 时钟余量不属于（pid 复用）；余量之内属于', () => {
    const { root: r } = liveCase();
    expect(attribute(snap(5000, [row(500, 100, r.exitedAt! + CLOCK_SLACK_MS)]), [r], []).rootOf.get(500)).toBeDefined();
    expect(attribute(snap(5000, [row(500, 100, r.exitedAt! + CLOCK_SLACK_MS + 1)]), [r], []).rootOf.size).toBe(0);
  });
  it('O3 死根的直接子进程早于「调用 spawn」不属于——那是上一位 pid 持有者留下的孤儿（设计 R-P9）', () => {
    const r = root(100, 1000, { spawnCalledAt: 990, exitedAt: 1500 });
    expect(attribute(snap(5000, [row(500, 100, 990 - CLOCK_SLACK_MS - 1)]), [r], []).rootOf.size).toBe(0);
    expect(attribute(snap(5000, [row(500, 100, 990 - CLOCK_SLACK_MS)]), [r], []).rootOf.get(500)).toBeDefined();
  });
  it('死根窗口的持有者闸（设计 R-P10）：子进程出生比现持有者早得多照旧按窗口认；分不清是现持有者的还是上一位的就谁也不认；晚于现持有者的不是这个根的', () => {
    const jia = root(100, 1000, { lastSeenAt: 2400 });   // 最后一次见到是 2400，之后 pid 100 被无关进程复用
    const at = (start: number) => attribute(snap(9000, [row(100, 1, 2500), row(500, 100, start)]), [jia], []).rootOf.get(500);
    expect(at(2500 - CLOCK_SLACK_MS - 1)).toBeDefined();   // 落在 O5 窗口 [950, 4400] 里，又是现持有者启动之前出生的
    expect(at(2500 - CLOCK_SLACK_MS)).toBeUndefined();
    expect(at(2500 + CLOCK_SLACK_MS)).toBeUndefined();
    expect(at(2500 + CLOCK_SLACK_MS + 1)).toBeUndefined();
  });
  it('持有者闸不截断活根的子树（设计 R-P10）：现持有者是活根的进程时它的子进程归活根，只有分不清的那一段谁也不认', () => {
    const jia = root(100, 1000, { lastSeenAt: 2400 });
    const yi = root(200, 500, { streamSessionId: 's2' });
    const at = (start: number) => attribute(snap(9000, [row(200, 1, 500), row(100, 200, 2500), row(500, 100, start)]), [jia, yi], []).rootOf.get(500);
    expect(at(2500 + CLOCK_SLACK_MS)).toBeUndefined();
    expect(at(2500 + CLOCK_SLACK_MS + 1)).toBe(K(200, 500));
  });
  it('自己那一行有争议的根，这一拍不取死根窗口（设计 R-P10）：带退出上报的一方不得单方面认走另一方的子进程', () => {
    // 100 那一行甲、乙的 O1 都成立。500 是甲（已保留）在 920 生下的服务，乙的 O3 窗口 [830, 1100] 罩得住它——不认
    const jia = root(100, 940, { spawnCalledAt: 880, kept: true });
    const yi = root(100, 1000, { spawnCalledAt: 880, exitedAt: 1050, streamSessionId: 's2' });
    const s = snap(1020, [row(100, 1, 980), row(500, 100, 920)]);
    expect(attribute(s, [jia, yi], []).rootOf.size).toBe(0);
    // 只登记乙时也只认得出 100 那一行：500 出生得比它早，不在它的活链上
    expect(attribute(s, [yi], []).members.get(K(100, 1000))?.sort()).toEqual([100]);
  });
  it('同上：上一位持有者（用户进程）留下的孤儿同样不被争议的一方认走', () => {
    const jia = root(100, 1000, { spawnCalledAt: 700, exitedAt: 1500 });
    const yi = root(100, 1040, { spawnCalledAt: 980, streamSessionId: 's2' });
    expect(attribute(snap(9000, [row(100, 1, 1000), row(500, 100, 800)]), [jia, yi], []).rootOf.size).toBe(0);
  });
  it('这个 pid 现在的持有者是根自己的后代（凭身份记录认回）时死根窗口照常：早于它出生的直接子进程不漏认（设计 R-P10）', () => {
    // 根 100 → cmd 500；根退出后 pid 100 被根的孙进程复用（2000 启动），上一拍已凭身份记录认下
    const { root: r } = liveCase();
    const seen: ObservedRecord[] = [{ pid: 100, ppid: 500, startMs: 2000, name: 'cmd.exe', rootPid: 100, rootSpawnedAt: 1000, lastSeenAt: 5000 }];
    const a = attribute(snap(9000, [row(100, 500, 2000), row(500, 100, 1200)]), [r], seen);
    expect(a.rootOf.get(500)).toBe(K(100, 1000));
    expect(a.rootOf.get(100)).toBe(K(100, 1000));
  });
  it('O5 退出未上报、但根曾被快照见到：以 lastSeenAt 为上界', () => {
    const r = root(100, 1000, { lastSeenAt: 4000 });
    expect(attribute(snap(5000, [row(500, 100, 3900)]), [r], []).rootOf.get(500)).toBeDefined();
    expect(attribute(snap(5000, [row(500, 100, 4000 + IDENTITY_TOLERANCE_MS + 1)]), [r], []).rootOf.size).toBe(0);
  });
  it('O6 退出未上报又从没被见到的根：不认任何子进程', () => {
    expect(attribute(snap(5000, [row(500, 100, 1200)]), [root(100, 1000)], []).rootOf.size).toBe(0);
  });
  it('O4 精确身份：父进程已退出、链已断，凭身份记录仍属于原根；同 pid 不同启动时刻不属于', () => {
    const { root: r } = liveCase();
    const seen: ObservedRecord[] = [{ pid: 700, ppid: 600, startMs: 2000, name: 'java.exe', rootPid: 100, rootSpawnedAt: 1000, lastSeenAt: 5000 }];
    expect(attribute(snap(9000, [row(700, 600, 2000)]), [r], seen).rootOf.get(700)).toBe(K(100, 1000));
    expect(attribute(snap(9000, [row(700, 600, 8000)]), [r], seen).rootOf.size).toBe(0);
  });
  it('O6 已退出的中间进程：链下进程没有身份记录就不认（L3）', () => {
    // 根 100 → cmd 500（已退出）→ java 600；600 的父进程不在快照里，也没有身份记录
    expect(attribute(snap(5000, [row(600, 500, 1300)]), [root(100, 1000, { exitedAt: 1500 })], []).rootOf.size).toBe(0);
  });
  it('startMs 缺失的进程不参与判定', () => {
    expect(attribute(snap(5000, [row(100, 1, 1000), row(500, 100, null)]), [root(100, 1000)], []).rootOf.has(500)).toBe(false);
  });
  it('两个根的闭包不串', () => {
    const a = attribute(snap(5000, [row(100, 1, 1000), row(500, 100, 1100), row(200, 1, 1000), row(800, 200, 1100)]), [root(100, 1000), root(200, 1000, { streamSessionId: 's2' })], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([100, 500]);
    expect(a.members.get(K(200, 1000))?.sort()).toEqual([200, 800]);
  });
});

describe('pickKillTargets', () => {
  it('只选父进程不在闭包里的进程：活链取顶端，断链的孤儿各自入选', () => {
    const { root: r } = liveCase();
    const extra: ObservedRecord[] = [{ pid: 800, ppid: 999, startMs: 2100, name: 'java.exe', rootPid: 100, rootSpawnedAt: 1000, lastSeenAt: 5000 }];
    const s = snap(9000, [row(500, 100, 1200), row(600, 500, 1300), row(700, 600, 2000), row(800, 999, 2100)]);
    expect(pickKillTargets(attribute(s, [r], extra), s, [K(100, 1000)]).sort()).toEqual([500, 800]);
  });
});

describe('refresh（设计 §5.5）', () => {
  it('根与观测项的 lastSeenAt 刷新；不在快照里的观测项被清掉、根保留', () => {
    const { snap: s } = liveCase();
    const first = refresh(s, [root(100, 1000, { exitedAt: 1500 })], []);
    const stale: ObservedRecord = { pid: 999, ppid: 100, startMs: 1, name: 'x', rootPid: 100, rootSpawnedAt: 1000, lastSeenAt: 1 };
    const second = refresh(snap(9500, [...s.rows.values()]), [root(100, 1000)], [...first.observed, stale]);
    expect(second.observed.map((o) => o.pid).sort()).toEqual([500, 600, 700]);
    expect(second.observed.every((o) => o.lastSeenAt === 9500)).toBe(true);
    expect(second.roots.map((x) => x.pid)).toEqual([100]);
  });
  it('活根的 lastSeenAt 记为快照时刻', () => {
    const out = refresh(snap(7000, [row(100, 1, 1000)]), [root(100, 1000)], []);
    expect(out.roots[0]?.lastSeenAt).toBe(7000);
    expect(out.attribution.rootOf.get(100)).toBe(K(100, 1000));
  });
  it('新认出的进程写入观测表；之后链断了，凭身份记录仍能找回', () => {
    const intact = snap(9000, [row(500, 100, 1200), row(600, 500, 1300), row(700, 600, 2000)]);
    const first = refresh(intact, [root(100, 1000, { exitedAt: 1500 })], []);
    expect(first.observed.map((o) => o.pid).sort()).toEqual([500, 600, 700]);
    const second = refresh(snap(20000, [row(700, 600, 2000)]), first.roots, first.observed);
    expect(second.attribution.rootOf.get(700)).toBe(K(100, 1000));
    expect(second.observed.map((o) => o.pid)).toEqual([700]);
  });
});

// ───────────────────────── 以下为任务书之外的补充用例 ─────────────────────────
//
// 任务书的 22 个用例锁的是六条规则的主干、两个余量与「下侧」的端点、归属前提（R-P7）、下侧改用调用时刻
// （R-P9）与死根窗口的持有者闸（R-P10）；下面补的是空输入、规则之间的次序、余量改单向（R-P5）、归属前提
// （R-P7）与两次评审修复的回归，以及几处任务书没写、由实现定下的语义——每条用例名写明锁的是哪一处。

/** 容差 T 与时钟余量 C——与设计 §5.4 的记号一致：T 只用在「计量时刻晚于真实时刻」的一侧，C 只用在因果方向上 */
const T = IDENTITY_TOLERANCE_MS;
const C = CLOCK_SLACK_MS;

/** 手搭一条观测项：缺省属于根 100:1000 */
const obs = (pid: number, ppid: number, startMs: number, rootPid = 100, rootSpawnedAt = 1000): ObservedRecord =>
  ({ pid, ppid, startMs, name: `p${pid}.exe`, rootPid, rootSpawnedAt, lastSeenAt: 1 });

describe('rootKeyOf 与两个余量', () => {
  it('根键是「pid:spawnedAt」——同一 pid 的两次登记是两个根；容差 2000 毫秒、时钟余量 50 毫秒', () => {
    expect(rootKeyOf(100, 1000)).toBe('100:1000');
    expect(K(100, 1000)).not.toBe(K(100, 1001));
    expect(K(100, 1000)).not.toBe(K(101, 1000));
    expect(IDENTITY_TOLERANCE_MS).toBe(2000);
    expect(CLOCK_SLACK_MS).toBe(50);
  });
});

describe('attribute（补充：空输入、每条规则的边界、余量改单向与归属前提的回归）', () => {
  it('空输入：没有根也没有身份记录时什么都不认，members 不留空条目', () => {
    const a = attribute(snap(5000, [row(100, 1, 1000), row(500, 100, 1100)]), [], []);
    expect(a.rootOf.size).toBe(0);
    expect(a.members.size).toBe(0);
  });

  it('快照里没有进程：根与身份记录都认不出任何东西', () => {
    const a = attribute(snap(5000, []), [root(100, 1000, { exitedAt: 1500, lastSeenAt: 4000 })], [obs(500, 100, 1100)]);
    expect(a.rootOf.size).toBe(0);
    expect(a.members.size).toBe(0);
  });

  it('R-P5 回归：根的 pid 在它启动后 2 秒内被别的进程复用——那个进程不再被当成根，它和它的子进程都不属于这个根', () => {
    // 双边容差时 |2900 − 1000| ≤ T，O1 通过：无关进程和它的后代会被判给根、在收割里被杀（设计附录 A R-P5 的起因）
    const r = root(100, 1000, { exitedAt: 1050 });
    const a = attribute(snap(6000, [row(100, 1, 2900), row(500, 100, 3000)]), [r], []);
    expect(a.rootOf.size).toBe(0);
    expect(a.members.size).toBe(0);
  });

  it('R-P5 回归：复用同一 pid 的活根，不再把早于它启动的旧进程当成自己的子进程', () => {
    // 3200 ≥ 5005 − T 在双边容差下成立——这个 pid 的上一位持有者留下的子进程会被判给新根
    const a = attribute(snap(6000, [row(100, 1, 5005), row(500, 100, 3200)]), [root(100, 5000)], []);
    expect(a.rootOf.get(100)).toBe(K(100, 5000));
    expect(a.rootOf.has(500)).toBe(false);
  });

  it('R-P7 回归：快照开拍早于根的登记时，这个根的 O1 与 O2 链都不认——在途快照里同 pid 的那一行可能是上一位持有者', () => {
    // 900 开拍的快照（PowerShell 冷启动要几秒）在根 1000 登记之后才回来：那一行 900 落在 O1 的窗口
    // [830, 1050] 里（这次调用 spawn 用了 120ms），不设前提时它和它的子进程、孙进程都会被判给这个根
    const r = root(100, 1000, { spawnCalledAt: 880 });
    const stale = attribute(snap(900, [row(100, 1, 900), row(500, 100, 950), row(600, 500, 990)]), [r], []);
    expect(stale.rootOf.size).toBe(0);
    expect(stale.members.size).toBe(0);
    // 换一张开拍不早于登记的快照，同一棵树就认
    const fresh = attribute(snap(5000, [row(100, 1, 1000), row(500, 100, 1100), row(600, 500, 1200)]), [r], []);
    expect(fresh.members.get(K(100, 1000))?.sort()).toEqual([100, 500, 600]);
  });

  it('R-P7 回归：前提对每个根单独判——开拍早于登记的那个根不认，同一张快照里登记更早的根照常认', () => {
    // pid 200 的上一位持有者（3000 启动）还在快照里；根乙 2950 就调用了 spawn、5000 才登记——那一行落在乙的
    // O1 窗口 [2900, 5050] 里，可这张快照开拍（3000）早于乙的登记（5000）
    const s = snap(3000, [row(100, 1, 1000), row(500, 100, 1100), row(200, 1, 3000), row(800, 200, 3050)]);
    const a = attribute(s, [root(100, 1000), root(200, 5000, { spawnCalledAt: 2950, streamSessionId: 's2' })], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([100, 500]);
    expect(a.members.has(K(200, 5000))).toBe(false);
    expect(a.rootOf.has(200)).toBe(false);
    expect(a.rootOf.has(800)).toBe(false);
  });

  it('R-P7：前提含端点——开拍比登记早 1 毫秒也不参与，恰好等于登记时刻就参与', () => {
    expect(attribute(snap(999, [row(100, 1, 990)]), [root(100, 1000)], []).rootOf.size).toBe(0);
    expect(attribute(snap(1000, [row(100, 1, 990)]), [root(100, 1000)], []).rootOf.get(100)).toBe(K(100, 1000));
  });

  it('R-P7：O4 不受前提约束——身份记录是精确身份，与快照开拍时刻无关；从它出发的 O2 扩张照常', () => {
    // 实现定下的语义（裁定的列举里没有 O4）：身份记录凭 pid 加启动时刻认进程，不靠位置，不存在「上一位持有者」的问题
    const seen = [obs(700, 600, 2000, 100, 5000)];
    const a = attribute(snap(3000, [row(700, 600, 2000), row(900, 700, 2500)]), [root(100, 5000)], seen);
    expect(a.rootOf.get(700)).toBe(K(100, 5000));
    expect(a.rootOf.get(900)).toBe(K(100, 5000));
  });

  it('R-P7：门槛只看登记时刻，不看退出上报——开拍晚于登记、早于退出上报的快照照常参与', () => {
    // 在途快照开拍之后根才退出并上报：这张快照里根早已登记，它的 O3 窗口照常生效
    expect(attribute(snap(1200, [row(500, 100, 1100)]), [root(100, 1000, { exitedAt: 1500 })], []).rootOf.get(500)).toBe(K(100, 1000));
  });

  it('O2 的下界含端点：子进程早于父进程恰好一个时钟余量仍算它的子进程，多 1 毫秒就不算', () => {
    const s = snap(5000, [row(100, 1, 1000), row(500, 100, 1000 - C), row(600, 100, 1000 - C - 1)]);
    const a = attribute(s, [root(100, 1000)], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([100, 500]);
    expect(a.rootOf.has(600)).toBe(false);
  });

  it('O2 在链的每一级都核下界：孙进程早于父进程超过时钟余量就断在这里，更下面的也不认', () => {
    const s = snap(5000, [
      row(100, 1, 1000), row(500, 100, 1100),
      row(700, 500, 1100 - C),           // 恰好落在下界上
      row(800, 500, 1100 - C - 1),       // 早于父进程超过时钟余量：不是它的子进程
      row(900, 800, 3000),               // 挂在断掉的那一支下面
    ]);
    const a = attribute(s, [root(100, 1000)], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([100, 500, 700]);
    expect(a.rootOf.has(800)).toBe(false);
    expect(a.rootOf.has(900)).toBe(false);
  });

  it('活链没有上界：根的子进程、孙进程在根启动很久之后才创建，照样属于', () => {
    // 父进程就在快照里、活着，pid 不会被别人占用——不需要拿时间封顶（退出的根才需要）
    const s = snap(1000 + 30 * T, [row(100, 1, 1000), row(500, 100, 1000 + 10 * T), row(600, 500, 1000 + 20 * T)]);
    const a = attribute(s, [root(100, 1000)], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([100, 500, 600]);
  });

  it('R-P9 回归：上一位 pid 持有者留下的孤儿（出生在调用 spawn 之前）不被认成根的直接子进程', () => {
    // 无关进程 X 占着 pid 100、930 生出孤儿 500、970 退出；根 990 才调用 spawn、复用 pid 100、1500 退出并上报。
    // 下侧还是 spawnedAt − T（−1000）时孤儿落在 O3 窗口里，会被判给根、在收割里被杀
    const r = root(100, 1000, { spawnCalledAt: 990, exitedAt: 1500 });
    expect(attribute(snap(5000, [row(500, 100, 930)]), [r], []).rootOf.size).toBe(0);
  });

  it('R-P9：O5 的下侧同样是 spawnCalledAt − C（含端点）；O5 的上界含端点（lastSeenAt + T）', () => {
    const childCount = (startMs: number, r: RootRecord) => attribute(snap(10000, [row(500, 100, startMs)]), [r], []).rootOf.size;
    const o5 = root(100, 1000, { spawnCalledAt: 990, lastSeenAt: 4000 });
    expect(childCount(990 - C, o5)).toBe(1);
    expect(childCount(990 - C - 1, o5)).toBe(0);
    expect(childCount(4000 + T, o5)).toBe(1);
  });

  it('R-P9：O1 的下侧含端点——恰好在 spawnCalledAt − C 启动的那一行也是根的', () => {
    const r = root(100, 1000, { spawnCalledAt: 700 });
    expect(attribute(snap(5000, [row(100, 1, 700 - C)]), [r], []).rootOf.get(100)).toBe(K(100, 1000));
  });

  it('R-P9：没报 spawnCalledAt（旧子进程）时 O3 / O5 的下侧也退回 spawnedAt − T', () => {
    const childCount = (startMs: number, r: RootRecord) => attribute(snap(10000, [row(500, 100, startMs)]), [r], []).rootOf.size;
    const o3 = root(100, 1000, { spawnCalledAt: null, exitedAt: 1500 });
    expect(childCount(1000 - T, o3)).toBe(1);
    expect(childCount(1000 - T - 1, o3)).toBe(0);
    const o5 = root(100, 1000, { spawnCalledAt: null, lastSeenAt: 4000 });
    expect(childCount(1000 - T, o5)).toBe(1);
    expect(childCount(1000 - T - 1, o5)).toBe(0);
  });

  it('O3 优先于 O5：退出已上报就只拿 exitedAt 当上界（上侧只有时钟余量），lastSeenAt 不放宽也不收窄', () => {
    const childCount = (startMs: number, r: RootRecord) => attribute(snap(5000, [row(500, 100, startMs)]), [r], []).rootOf.size;
    // 最后一次见到比退出时刻晚得多：不放宽
    expect(childCount(1500 + C + 1, root(100, 1000, { exitedAt: 1500, lastSeenAt: 9000 }))).toBe(0);
    // 最后一次见到比退出时刻早：不收窄
    expect(childCount(1500 + C, root(100, 1000, { exitedAt: 1500, lastSeenAt: 1100 }))).toBe(1);
  });

  it('根的 pid 被别的进程复用：那一行不是根，它的子进程也落在窗口之外', () => {
    // 600 也是 pid 100 的子进程，只是出生在根的退出上报之后（1600 > 1550）——没有 pid 100 的持有者替它挡
    const r = root(100, 1000, { exitedAt: 1500 });
    const a = attribute(snap(20000, [row(100, 1, 9000), row(500, 100, 1200), row(600, 100, 1600)]), [r], []);
    expect(a.rootOf.has(100)).toBe(false);
    expect(a.rootOf.get(500)).toBe(K(100, 1000));
    expect(a.rootOf.has(600)).toBe(false);
  });

  it('O4 是精确身份：pid 相同而启动时刻只差 1 毫秒，也不是同一个进程', () => {
    const r = root(100, 1000, { exitedAt: 1500 });
    const seen = [obs(700, 600, 2000)];
    expect(attribute(snap(9000, [row(700, 600, 2001)]), [r], seen).rootOf.size).toBe(0);
  });

  it('有身份记录的进程是 O2 的起点：它的子进程跟着归同一个根，同样核下界', () => {
    const r = root(100, 1000, { exitedAt: 1500 });
    const seen = [obs(700, 600, 2000)];
    const s = snap(9000, [row(700, 600, 2000), row(900, 700, 2500), row(902, 700, 2000 - C), row(901, 700, 2000 - C - 1)]);
    const a = attribute(s, [r], seen);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([700, 900, 902]);
    expect(a.rootOf.has(901)).toBe(false);
  });

  it('O4 先于父 pid 链：身份记录说属于哪个根就归哪个根，别的根的链不再认领它', () => {
    const seen = [obs(500, 100, 1200, 999, 1)];
    const a = attribute(snap(5000, [row(100, 1, 1000), row(500, 100, 1200)]), [root(999, 1), root(100, 1000)], seen);
    expect(a.rootOf.get(500)).toBe(K(999, 1));
    expect(a.members.get(K(100, 1000))).toEqual([100]);
  });

  it('身份记录指向的根不在根列表里：仍按记录认——身份记录是凭身份找回进程的依据', () => {
    const seen = [obs(500, 100, 1200, 999, 1)];
    const a = attribute(snap(5000, [row(500, 100, 1200)]), [root(100, 1000)], seen);
    expect(a.rootOf.get(500)).toBe(K(999, 1));
    expect(a.members.get(K(999, 1))).toEqual([500]);
  });

  it('链中间的进程启动时刻缺失：链在这里断掉，它下面的进程没有身份记录就不认', () => {
    // 时刻取在 0 附近——缺失的 startMs 若混进时间比较（null 被当成 0），这一行会落在任何下界之上
    const a = attribute(snap(100, [row(100, 1, 10), row(500, 100, null), row(600, 500, 20)]), [root(100, 10)], []);
    expect(a.rootOf.get(100)).toBe(K(100, 10));
    expect(a.rootOf.has(500)).toBe(false);
    expect(a.rootOf.has(600)).toBe(false);
  });

  it('读不到启动时刻的行不参与判定：退出的根的直接子进程窗口里也不认', () => {
    const a = attribute(snap(100, [row(500, 100, null), row(600, 100, 20)]), [root(100, 10, { exitedAt: 30 })], []);
    expect(a.members.get(K(100, 10))).toEqual([600]);
  });

  it('两个根的 O1 同时命中同一行：分不出是哪个根的 shell 就都不认，与根的排列次序无关', () => {
    // 同一个 pid 的两个根，调用 spawn 的时刻挨得很近（都在 980）：那一行 1030 落在两条 O1 窗口 [930, 1050] 与 [930, 1090] 里
    const jia = root(100, 1000, { spawnCalledAt: 980, exitedAt: 1050, streamSessionId: 's1' });
    const yi = root(100, 1040, { spawnCalledAt: 980, streamSessionId: 's2' });
    const s = snap(6000, [row(100, 1, 1030), row(500, 100, 1100)]);
    for (const roots of [[jia, yi], [yi, jia]]) {
      const a = attribute(s, roots, []);
      expect(a.rootOf.size).toBe(0);
      expect(a.members.size).toBe(0);
    }
    // 只登记了其中一个时没有争议，整棵树都归它——上面不认是因为有争议，不是这棵树本身认不出
    expect(attribute(s, [jia], []).members.get(K(100, 1000))?.sort()).toEqual([100, 500]);
    expect(attribute(s, [yi], []).members.get(K(100, 1040))?.sort()).toEqual([100, 500]);
  });

  it('已退出的根的直接子进程窗口，撞上复用同一 pid 的活根的下界：落在重叠段的那一行不认，重叠段之外各归各的', () => {
    // 乙的 shell 在甲的退出上报后 50 毫秒内就占用了同一个 pid。余量是单向的，重叠段只剩 [乙启动 − 时钟余量, 甲退出 + 时钟余量]
    const jia = root(100, 1000, { exitedAt: 1500, streamSessionId: 's1' });
    const yi = root(100, 1550, { streamSessionId: 's2' });
    const s = snap(6000, [row(100, 1, 1550), row(500, 100, 1520), row(600, 100, 1600), row(700, 100, 1400)]);
    const a = attribute(s, [jia, yi], []);
    expect(a.rootOf.get(100)).toBe(K(100, 1550));
    expect(a.rootOf.has(500)).toBe(false);
    expect(a.rootOf.get(600)).toBe(K(100, 1550));
    expect(a.rootOf.get(700)).toBe(K(100, 1000));
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([700]);
    expect(a.members.get(K(100, 1550))?.sort()).toEqual([100, 600]);
  });

  it('评审 Important 2（O4 劫持）：别的根凭身份记录占着这个 pid 的活进程，死根不得把它的子进程当成自己的直接子进程', () => {
    // pid 100 现在是根乙（已保留）的活进程，凭身份记录归 200:500；死根甲还在册。甲的 O1 窗口 [970, 1070]
    // 罩着这一行，但那一行不是甲赢下的——甲的直接子进程只能按 O3 窗口 [970, 1080] 认，2000 启动的 300 不在其中
    const rootB = root(200, 500, { kept: true });
    const jia = root(100, 1020, { exitedAt: 1030, streamSessionId: 's2' });
    const seen = [obs(100, 200, 1040, 200, 500)];
    const a = attribute(snap(9000, [row(200, 1, 500), row(100, 200, 1040), row(300, 100, 2000)]), [rootB, jia], seen);
    expect(a.members.get(K(200, 500))?.sort()).toEqual([100, 200, 300]);
    expect(a.members.get(K(100, 1020))).toBeUndefined();
  });

  it('评审 Important 2（O5 截断）：另一根的活后代复用了死根的 pid，它的子进程归活链那一头，不被死根的 O5 窗口截走', () => {
    // 100 是根乙的活后代（2500 启动、复用了 pid 100）；300 是它的子进程。死根甲最后一次见到是 1500，
    // O5 窗口 [950, 3500] 罩得住 300——但 300 出生时 pid 100 已经归 100 那个进程了，它的父进程不可能是甲
    const rootB = root(200, 500, { kept: true });
    const jia = root(100, 1000, { lastSeenAt: 1500, streamSessionId: 's2' });
    const a = attribute(snap(9000, [row(200, 1, 500), row(100, 200, 2500), row(300, 100, 3000)]), [rootB, jia], []);
    expect(a.members.get(K(200, 500))?.sort()).toEqual([100, 200, 300]);
    expect(a.members.get(K(100, 1000))).toBeUndefined();
  });

  it('同一缺陷的另一半：现在占着这个 pid 的进程不属于任何根，它的子进程同样不被死根的窗口认走', () => {
    // 没有别的根来争，只有死根甲的 O5 窗口罩着 300——它其实是无关进程 100 的子进程
    const jia = root(100, 1000, { lastSeenAt: 1500 });
    const a = attribute(snap(9000, [row(100, 1, 2500), row(300, 100, 3000)]), [jia], []);
    expect(a.rootOf.size).toBe(0);
  });

  it('复审误杀路径 A：无主的持有者（用户进程）的子进程落在它启动的时钟余量之内，不被死根单方面认走', () => {
    // 用户进程 100 复用了 pid 100；死根甲最后一次见到是 1500，O5 窗口 [950, 3500] 罩得住它的子进程
    const jia = root(100, 1000, { lastSeenAt: 1500 });
    const at = (start: number) => attribute(snap(9000, [row(100, 1, 2500), row(300, 100, start)]), [jia], []).rootOf.get(300);
    expect(at(2500 - CLOCK_SLACK_MS - 1)).toBe(K(100, 1000));   // 比持有者早得多：照窗口认，是甲的
    expect(at(2500 - CLOCK_SLACK_MS)).toBeUndefined();          // 分不清是甲的还是用户进程的：谁也不认
    expect(at(2490)).toBeUndefined();                           // 复审的最小输入（计量误差 10ms）
  });

  it('复审误杀路径 B（同一毫秒）：已保留死根的子进程与新活根的 shell 同一毫秒出生，谁也不认——新根不得单方面抢走', () => {
    const jia = root(100, 1000, { exitedAt: 1500, kept: true, streamSessionId: 's1' });
    const yi = root(100, 1505, { spawnCalledAt: 1500, kept: false, streamSessionId: 's2' });
    const a = attribute(snap(5000, [row(100, 1, 1500), row(500, 100, 1500)]), [jia, yi], []);
    expect(a.rootOf.get(100)).toBe(K(100, 1505));     // 那一行是乙的 shell（只有乙的 O1 对得上）
    expect(a.rootOf.has(500)).toBe(false);
  });

  it('复审误杀路径 B（误差带内）：已保留死根的子进程出生在新活根 shell 启动的时钟余量之内，同样谁也不认', () => {
    const jia = root(100, 1000, { exitedAt: 1500, kept: true, streamSessionId: 's1' });
    const yi = root(100, 1520, { spawnCalledAt: 1510, kept: false, streamSessionId: 's2' });
    const a = attribute(snap(5000, [row(100, 1, 1515), row(500, 100, 1525)]), [jia, yi], []);
    expect(a.rootOf.get(100)).toBe(K(100, 1520));
    expect(a.rootOf.has(500)).toBe(false);
  });

  it('复审最小输入 A：只登记一个根时都安全；双 O1 争议之后，带退出上报的一方也不得单方面认走已保留一方的服务（与排列次序无关）', () => {
    // 880 并发调用 spawn → 900 甲启动拿到 pid 100 → 920 甲生下已保留的服务 500 → 940 甲的 spawn 返回、随后退出（上报丢失）
    // → 980 乙创建、复用 pid 100 → 1000 乙的 spawn 返回 → 1020 快照开拍 → 1050 乙上报退出
    const jia = root(100, 940, { spawnCalledAt: 880, exitedAt: null, lastSeenAt: null, kept: true, streamSessionId: 's1' });
    const yi = root(100, 1000, { spawnCalledAt: 880, exitedAt: 1050, kept: false, streamSessionId: 's2' });
    const s = snap(1020, [row(100, 1, 980), row(500, 100, 920)]);
    expect(attribute(s, [jia], []).rootOf.has(500)).toBe(false);
    expect(attribute(s, [yi], []).rootOf.has(500)).toBe(false);
    for (const roots of [[jia, yi], [yi, jia]]) {
      const a = attribute(s, roots, []);
      expect(a.rootOf.has(500)).toBe(false);
      expect(a.rootOf.has(100)).toBe(false);     // 100 那一行有争议
    }
  });

  it('复审最小输入 B：只登记甲时它本来就不认用户留下的孤儿；加了争议根之后也不得反过来认走', () => {
    const jia = root(100, 1000, { spawnCalledAt: 700, exitedAt: 1500, streamSessionId: 's1' });
    const yi = root(100, 1040, { spawnCalledAt: 980, streamSessionId: 's2' });
    const s = snap(9000, [row(100, 1, 1000), row(500, 100, 800)]);
    expect(attribute(s, [jia], []).rootOf.has(500)).toBe(false);
    expect(attribute(s, [yi], []).rootOf.has(500)).toBe(false);
    for (const roots of [[jia, yi], [yi, jia]]) {
      const a = attribute(s, roots, []);
      expect(a.rootOf.has(500)).toBe(false);
      expect(a.rootOf.has(100)).toBe(false);
    }
  });

  it('自己那一行被别的根凭身份记录占着时，死根照常取窗口（受三段约束）', () => {
    // 甲的 O1 [950, 1050] 对得上持有者那一行（1040 启动），但那一行被 O4 认给了乙——甲没赢下它，照常取窗口
    const jia = root(100, 1000, { exitedAt: 1500, streamSessionId: 's1' });
    const yi = root(200, 500, { kept: true, streamSessionId: 's2' });
    const seen = [obs(100, 200, 1040, 200, 500)];
    const s = snap(9000, [row(200, 1, 500), row(100, 200, 1040), row(500, 100, 980), row(600, 100, 1000), row(700, 100, 1091)]);
    const a = attribute(s, [jia, yi], seen);
    expect(a.rootOf.get(100)).toBe(K(200, 500));
    expect(a.rootOf.get(500)).toBe(K(100, 1000));     // 比持有者早得多，落在甲的 O3 窗口 [950, 1550] 里
    expect(a.rootOf.has(600)).toBe(false);             // 分不清是甲的还是乙的
    expect(a.rootOf.get(700)).toBe(K(200, 500));      // 比持有者晚得多：乙的
  });

  it('闸的三段（补充）：比现持有者早得多的照窗口认、归死根；分不清的那一段谁也不认；晚得多的跟随持有者、归活根', () => {
    const jia = root(100, 1000, { lastSeenAt: 5000, streamSessionId: 's1' });   // O5 窗口 [950, 7000]
    const yi = root(100, 3000, { streamSessionId: 's2' });                     // 复用 pid 100 的活根
    const s = snap(9000, [row(100, 1, 3000), row(500, 100, 2500), row(600, 100, 3000), row(700, 100, 3100)]);
    const a = attribute(s, [jia, yi], []);
    // 500 比持有者（3000 启动）早得多：现在的持有者不可能是它的父进程——照甲的窗口认
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([500]);
    // 600 与持有者同一毫秒出生：分不清是甲的还是乙的——谁也不认
    expect(a.rootOf.has(600)).toBe(false);
    // 700 比持有者晚得多：出生时 pid 已经归乙的 shell——不是甲的，归乙
    expect(a.members.get(K(100, 3000))?.sort()).toEqual([100, 700]);
  });

  it('持有者读不到启动时刻时没有闸：死根照窗口认直接子进程（设计 §5.4）', () => {
    const jia = root(100, 1000, { exitedAt: 1500 });
    const a = attribute(snap(5000, [row(100, 1, null), row(500, 100, 1200)]), [jia], []);
    expect(a.rootOf.has(100)).toBe(false);
    expect(a.rootOf.get(500)).toBe(K(100, 1000));
  });

  it('持有者闸的争议段只在死根窗口之内生效：死根窗口结束后别的活根复用同一 pid，它刚启动就生下的子进程照常归活根', () => {
    // 死根甲的 O3 窗口 [950, 1550] 早已结束；很久之后活根乙复用 pid 100 并在同一毫秒生下 500
    const jia = root(100, 1000, { exitedAt: 1500, streamSessionId: 's1' });
    const yi = root(100, 10000, { streamSessionId: 's2' });
    const a = attribute(snap(12000, [row(100, 1, 10000), row(500, 100, 10000), row(600, 100, 10020)]), [jia, yi], []);
    expect(a.members.get(K(100, 10000))?.sort()).toEqual([100, 500, 600]);
    expect(a.members.has(K(100, 1000))).toBe(false);
  });

  it('持有者闸的争议段不覆盖 O4 与 O1 胜出者：落进现持有者余量之内的行已有硬归属时保持原归属', () => {
    const jia = root(100, 1000, { lastSeenAt: 2400, streamSessionId: 's1' });
    const yi = root(600, 2510, { streamSessionId: 's2' });
    const seen = [obs(500, 100, 2500, 999, 1)];
    const a = attribute(snap(9000, [row(100, 1, 2500), row(500, 100, 2500), row(600, 100, 2510)]), [jia, yi], seen);
    expect(a.rootOf.get(500)).toBe(K(999, 1));
    expect(a.rootOf.get(600)).toBe(K(600, 2510));
  });


  it('双 O1 争议的 shell：它和它的子进程、孙进程不属于任何一个根', () => {
    const jia = root(100, 1000, { spawnCalledAt: 980, exitedAt: 1050, streamSessionId: 's1' });
    const yi = root(100, 1040, { spawnCalledAt: 980, streamSessionId: 's2' });
    const s = snap(6000, [row(100, 1, 1030), row(500, 100, 1100), row(600, 500, 1200)]);
    expect(attribute(s, [jia, yi], []).rootOf.size).toBe(0);
    // 只登记甲时整棵树归甲：不认是因为有争议，不是这棵树本身认不出
    expect(attribute(s, [jia], []).members.get(K(100, 1000))?.sort()).toEqual([100, 500, 600]);
  });

  it('O1 胜出者的归属不可被覆盖：死根的窗口罩得住它那一行也不算', () => {
    // 根乙的 shell（pid 500）的父 pid 是 100——死根甲的 O3 窗口 [950, 1550] 罩得住它，但登记说了它是乙的
    const jia = root(100, 1000, { exitedAt: 1500, streamSessionId: 's1' });
    const yi = root(500, 1200, { streamSessionId: 's2' });
    const a = attribute(snap(9000, [row(500, 100, 1200), row(800, 500, 1300)]), [jia, yi], []);
    expect(a.members.get(K(500, 1200))?.sort()).toEqual([500, 800]);
    expect(a.members.get(K(100, 1000))).toBeUndefined();
  });

  it('争议往下传，但传不到凭身份记录认下的行：O4 认下的行不可被覆盖', () => {
    const jia = root(100, 1000, { spawnCalledAt: 980, exitedAt: 1050, streamSessionId: 's1' });
    const yi = root(100, 1040, { spawnCalledAt: 980, streamSessionId: 's2' });
    const seen = [obs(500, 100, 1100, 999, 1)];
    const a = attribute(snap(6000, [row(100, 1, 1030), row(500, 100, 1100), row(600, 500, 1200)]), [jia, yi], seen);
    expect(a.rootOf.has(100)).toBe(false);
    expect(a.rootOf.get(500)).toBe(K(999, 1));
    expect(a.rootOf.get(600)).toBe(K(999, 1));
  });

  it('双 O1 争议下，带 O3 的旧根不得单方面认走争议 shell 之前或时钟余量之内出生的子进程及其后代', () => {
    // 1030 那一行两个根的 O1 都成立；500 出生在它启动的时钟余量之内，501 出生得比它早得多且落在甲的 O3 窗口 [930, 1550] 里——
    // 甲自己那一行有争议、不取窗口，500、501 和各自的孙进程都不归甲
    const jia = root(100, 1000, { spawnCalledAt: 980, exitedAt: 1500, streamSessionId: 's1' });
    const yi = root(100, 1040, { spawnCalledAt: 980, streamSessionId: 's2' });
    const a = attribute(snap(6000, [
      row(100, 1, 1030),
      row(500, 100, 1010), row(600, 500, 1100),
      row(501, 100, 960), row(601, 501, 1100),
    ]), [jia, yi], []);
    expect(a.rootOf.size).toBe(0);
  });

  it('两个死根的时间窗口同时罩住一行：可能属于两个根就不属于任何一个', () => {
    const jia = root(100, 1000, { exitedAt: 1500, streamSessionId: 's1' });
    const yi = root(100, 1200, { exitedAt: 1600, streamSessionId: 's2' });
    const a = attribute(snap(9000, [row(500, 100, 1300), row(600, 100, 1560)]), [jia, yi], []);
    expect(a.rootOf.has(500)).toBe(false);
    expect(a.rootOf.get(600)).toBe(K(100, 1200));   // 只落在乙的 O3 窗口 [1150, 1650] 里
  });

  it('赢下自己那一行的根不再走 O3 / O5 窗口：窗口够得着的更早进程不因它而被认', () => {
    // 根甲的 shell 1000 才启动（调用 spawn 用了 300ms）；上一位 pid 持有者的子进程 800 就出生了，不是甲的后代。
    // 甲这一行赢下了 O1，它又带着一条退出上报——O3 窗口 [650, 1550] 够得着 800，但赢下自己那一行的根只走 O2
    const jia = root(100, 1000, { spawnCalledAt: 700, exitedAt: 1500 });
    const a = attribute(snap(9000, [row(100, 1, 1000), row(500, 100, 800)]), [jia], []);
    expect(a.members.get(K(100, 1000))).toEqual([100]);
  });

  it('根自己的那一行先于「它是别人的子进程」：嵌套的根各归各的，闭包不串', () => {
    // 根乙（pid 500）的父进程是根甲。生产里 shell 都由 runtime 子进程直接拉起、不会真的嵌套；
    // 但旧根的 pid 被复用成 runtime 子进程的 pid 时就是这副形状——这里锁的是认领的次序
    const s = snap(5000, [row(100, 1, 1000), row(500, 100, 1100), row(600, 500, 1200)]);
    const a = attribute(s, [root(100, 1000), root(500, 1100, { streamSessionId: 's2' })], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([100]);
    expect(a.members.get(K(500, 1100))?.sort()).toEqual([500, 600]);
  });

  it('members 按 pid 升序，与快照的行序、根的排列无关；没认出成员的根不留条目', () => {
    const rows = [row(900, 100, 1300), row(500, 100, 1100), row(100, 1, 1000), row(200, 1, 1000), row(800, 200, 1100)];
    const a = attribute(snap(5000, rows), [root(200, 1000), root(100, 1000), root(700, 1000, { exitedAt: 1500 })], []);
    expect(a.members.get(K(100, 1000))).toEqual([100, 500, 900]);
    expect(a.members.get(K(200, 1000))).toEqual([200, 800]);
    expect(a.members.has(K(700, 1000))).toBe(false);
    expect([...a.rootOf.keys()].sort((x, y) => x - y)).toEqual([100, 200, 500, 800, 900]);
  });
});

describe('pickKillTargets（补充：并集、边界与升序）', () => {
  /** 只带成员表的归属结果——pickKillTargets 只读 members */
  const given = (members: Record<string, number[]>) => ({ rootOf: new Map<number, string>(), members: new Map(Object.entries(members)) });

  it('多个键取并集：各根的顶端都入选；不在所给键里的根的成员不选；没有键就什么都不选', () => {
    const s = snap(5000, [row(500, 100, 1100), row(600, 500, 1200), row(800, 200, 1100), row(900, 800, 1200), row(950, 1, 1300)]);
    const a = given({ [K(100, 1000)]: [500, 600], [K(200, 1000)]: [800, 900], [K(300, 1000)]: [950] });
    expect(pickKillTargets(a, s, [K(100, 1000), K(200, 1000)])).toEqual([500, 800]);
    expect(pickKillTargets(a, s, [])).toEqual([]);
    expect(pickKillTargets(a, s, [K(999, 1)])).toEqual([]);
  });

  it('并集跨键算：父进程在另一个键的闭包里，子进程也不单独选', () => {
    const s = snap(5000, [row(500, 100, 1100), row(600, 500, 1200)]);
    const a = given({ [K(100, 1000)]: [500], [K(200, 1000)]: [600] });
    expect(pickKillTargets(a, s, [K(100, 1000)])).toEqual([500]);
    expect(pickKillTargets(a, s, [K(200, 1000)])).toEqual([600]);
    expect(pickKillTargets(a, s, [K(100, 1000), K(200, 1000)])).toEqual([500]);
  });

  it('自己的 ppid 指向自己的那一行不算「父进程在闭包里」', () => {
    expect(pickKillTargets(given({ [K(100, 1000)]: [500] }), snap(5000, [row(500, 500, 1100)]), [K(100, 1000)])).toEqual([500]);
  });

  it('成员不在快照里就核不了父进程：不选（判不出就不杀）', () => {
    expect(pickKillTargets(given({ [K(100, 1000)]: [500, 600] }), snap(5000, [row(600, 1, 1200)]), [K(100, 1000)])).toEqual([600]);
  });

  it('键重复时不重复选；结果按 pid 升序', () => {
    const s = snap(5000, [row(900, 1, 1300), row(500, 1, 1100), row(700, 1, 1200)]);
    const a = given({ [K(100, 1000)]: [900, 500, 700] });
    expect(pickKillTargets(a, s, [K(100, 1000), K(100, 1000)])).toEqual([500, 700, 900]);
  });
});

describe('refresh（补充：存活核对、观测表的增删与字段）', () => {
  it('根活着才刷 lastSeenAt：已退出的根保持原值，从没被见到的根保持 null', () => {
    const out = refresh(snap(9000, [row(500, 100, 1200)]), [
      root(100, 1000, { exitedAt: 1500, lastSeenAt: 4000 }),
      root(200, 1000, { exitedAt: 1500 }),
    ], []);
    expect(out.roots.map((x) => x.lastSeenAt)).toEqual([4000, null]);
  });

  it('根活着的核对与 O1 同一条：只比 spawn 返回晚一个时钟余量之内才算，多 1 毫秒就是别的进程占着这个 pid', () => {
    const r = root(100, 1000, { exitedAt: 1500, lastSeenAt: 4000 });
    expect(refresh(snap(9000, [row(100, 1, 1000 + C)]), [r], []).roots[0]?.lastSeenAt).toBe(9000);
    // 双边容差下 |1051 − 1000| ≤ T 会被当成根（设计附录 A R-P5）
    expect(refresh(snap(9000, [row(100, 1, 1000 + C + 1)]), [r], []).roots[0]?.lastSeenAt).toBe(4000);
  });

  it('R-P7：refresh 的根存活核对同一条前提——开拍早于登记的快照不把它当成活着，也不刷 lastSeenAt', () => {
    // 这一行有这个根自己的身份记录：O4 不受前提约束，它在归属判定里照样判给这个根——
    // 所以「不刷 lastSeenAt」在这里只能靠前提自己
    const r = root(100, 1000, { spawnCalledAt: 880, lastSeenAt: 4000 });
    const seen = [obs(100, 1, 900, 100, 1000)];
    const out = refresh(snap(900, [row(100, 1, 900)]), [r], seen);
    expect(out.attribution.rootOf.get(100)).toBe(K(100, 1000));
    expect(out.roots[0]?.lastSeenAt).toBe(4000);
    expect(out.observed.map((o) => o.pid)).toEqual([100]);
  });

  it('根的 pid 被自己的后代复用：那一行判给了它，但不是它的 shell——不刷 lastSeenAt', () => {
    // 甲的 shell 100 已退出并上报，子进程 500 还活着，500 的子进程 100 复用了 pid 100（2000 才启动）
    const jia = root(100, 1000, { exitedAt: 1500, lastSeenAt: null });
    const out = refresh(snap(9000, [row(500, 100, 1200), row(100, 500, 2000)]), [jia], []);
    expect(out.attribution.rootOf.get(100)).toBe(K(100, 1000));
    expect(out.roots[0]?.lastSeenAt).toBeNull();
  });

  it('根的 pid 被别的进程占着不算活着：启动时刻对不上、或这一拍读不到启动时刻，都不刷 lastSeenAt', () => {
    const out = refresh(snap(9000, [row(100, 1, 9000)]), [root(100, 1000, { exitedAt: 1500, lastSeenAt: 4000 })], []);
    expect(out.roots[0]?.lastSeenAt).toBe(4000);
    const unreadable = refresh(snap(9000, [row(100, 1, null)]), [root(100, 1000, { lastSeenAt: 4000 })], []);
    expect(unreadable.roots[0]?.lastSeenAt).toBe(4000);
  });

  it('根的其它字段原样带回；根还在快照里就刷 lastSeenAt，哪怕退出已上报', () => {
    const r = root(100, 1000, { exitedAt: 1500, lastSeenAt: 4000, streamSessionId: 's7', kept: true });
    expect(refresh(snap(5000, []), [r], []).roots).toEqual([r]);
    expect(refresh(snap(7000, [row(100, 1, 1000)]), [r], []).roots).toEqual([{ ...r, lastSeenAt: 7000 }]);
  });

  it('观测项的存活按 pid 加启动时刻核对：pid 还在但启动时刻变了（pid 被复用）、或这一拍读不到启动时刻，都删掉', () => {
    const kept = obs(700, 100, 1400);
    const out = refresh(snap(9000, [row(500, 100, 9999), row(600, 100, null), row(700, 100, 1400)]), [root(100, 1000, { exitedAt: 1500 })], [obs(500, 100, 1200), obs(600, 100, 1300), kept]);
    expect(out.observed).toEqual([{ ...kept, lastSeenAt: 9000 }]);
  });

  it('新认出的进程写进观测表：字段取自快照行与它所属的根，lastSeenAt 是快照时刻，按 pid 升序追加', () => {
    const out = refresh(snap(9000, [row(800, 200, 1100), row(500, 100, 1200)]), [root(200, 1000, { exitedAt: 1500, streamSessionId: 's2' }), root(100, 1000, { exitedAt: 1500 })], []);
    expect(out.observed).toEqual([
      { pid: 500, ppid: 100, startMs: 1200, name: 'p500.exe', rootPid: 100, rootSpawnedAt: 1000, lastSeenAt: 9000 },
      { pid: 800, ppid: 200, startMs: 1100, name: 'p800.exe', rootPid: 200, rootSpawnedAt: 1000, lastSeenAt: 9000 },
    ]);
  });

  it('活根自己的那一行也是认出来的活进程：同样进观测表', () => {
    const out = refresh(snap(7000, [row(100, 1, 1000)]), [root(100, 1000)], []);
    expect(out.observed).toEqual([{ pid: 100, ppid: 1, startMs: 1000, name: 'p100.exe', rootPid: 100, rootSpawnedAt: 1000, lastSeenAt: 7000 }]);
  });

  it('已经在观测表里的进程不重复写：按 pid 加启动时刻判已有', () => {
    const s = snap(9000, [row(500, 100, 1200), row(600, 500, 1300)]);
    const first = refresh(s, [root(100, 1000, { exitedAt: 1500 })], []);
    const second = refresh(snap(9500, [...s.rows.values()]), [root(100, 1000, { exitedAt: 1500 })], first.observed);
    expect(second.observed.map((o) => o.pid).sort()).toEqual([500, 600]);
    expect(second.observed.every((o) => o.lastSeenAt === 9500)).toBe(true);
  });

  it('有争议、没认出来的进程不进观测表', () => {
    const out = refresh(snap(6000, [row(100, 1, 1030), row(500, 100, 1100)]), [root(100, 1000, { spawnCalledAt: 980, exitedAt: 1050 }), root(100, 1040, { spawnCalledAt: 980, streamSessionId: 's2' })], []);
    expect(out.observed).toEqual([]);
    expect(out.roots.map((x) => x.lastSeenAt)).toEqual([null, null]);
  });

  it('评审 Important 1：双 O1 争议行不刷新任何一方的 lastSeenAt；同一张快照里赢下自己那一行的根照常刷', () => {
    // 根甲实际 1030 退出、退出上报丢了（按 O6 永不认领子进程）；根乙 1040 启动、复用 pid 100、长期运行。
    // 两边的 O1 窗口 [970, 1070] 与 [1010, 1110] 都罩着 1040 那一行：有争议，谁也没赢下
    const jia = root(100, 1020, { exitedAt: null, lastSeenAt: null });
    const yi = root(100, 1060);
    const other = root(300, 1000, { streamSessionId: 's3' });
    const first = refresh(snap(5000, [row(100, 1, 1040), row(300, 1, 1000)]), [jia, yi, other], []);
    expect(first.attribution.rootOf.get(300)).toBe(K(300, 1000));
    expect(first.roots.map((x) => x.lastSeenAt)).toEqual([null, null, 5000]);
  });

  it('评审 Important 1：那一行已被别的根凭身份记录占着，这个根不刷新 lastSeenAt', () => {
    const r = root(100, 1000, { exitedAt: null, lastSeenAt: null });
    const seen = [obs(100, 1, 1000, 200, 500)];
    const out = refresh(snap(9000, [row(100, 1, 1000)]), [r], seen);
    expect(out.attribution.rootOf.get(100)).toBe(K(200, 500));
    expect(out.roots[0]?.lastSeenAt).toBeNull();
  });

  it('评审 Important 1 的误杀路径：没被见过的根被刷出 lastSeenAt 之后，下一拍会经 O5 认领无关进程的子进程', () => {
    const jia = root(100, 1020, { exitedAt: null, lastSeenAt: null });
    const yi = root(100, 1060);
    const first = refresh(snap(5000, [row(100, 1, 1040)]), [jia, yi], []);
    // 乙退出并清算、移出 roots；之后无关进程复用 pid 100 并生出子进程——评审复现的形态（那个进程还在快照里）
    const [staleJia] = first.roots;
    const second = refresh(snap(10000, [row(100, 1, 6500), row(9999, 100, 6600)]), [staleJia ?? jia], []);
    expect(second.attribution.rootOf.has(9999)).toBe(false);
    // 那个无关进程也已经退出、只剩孤儿：这一拍没有别的防线，全靠甲的 lastSeenAt 没被刷过
    const third = refresh(snap(10000, [row(9999, 100, 6600)]), [staleJia ?? jia], []);
    expect(third.attribution.members.size).toBe(0);
  });

  it('空输入：根与观测表都为空时返回空的归属结果', () => {
    const out = refresh(snap(0, []), [], []);
    expect(out.roots).toEqual([]);
    expect(out.observed).toEqual([]);
    expect(out.attribution.rootOf.size).toBe(0);
    expect(out.attribution.members.size).toBe(0);
  });
});

describe('纯函数：不改入参', () => {
  /** 深冻结：入参若被改写，严格模式下直接抛 TypeError */
  const deepFreeze = <V>(value: V): V => {
    if (typeof value === 'object' && value !== null) {
      for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
      Object.freeze(value);
    }
    return value;
  };

  /** 把快照的进程行也冻住，并留一份深拷贝——Map 本身冻不住（set / delete 不受 Object.freeze 约束），靠比对发现增删 */
  const frozenSnapshot = (s: WinSnapshot) => {
    for (const r of s.rows.values()) deepFreeze(r);
    return { s, before: structuredClone([...s.rows]) };
  };

  it('attribute / pickKillTargets 不改快照、根与观测表；改返回值也不影响入参', () => {
    const { s, before } = frozenSnapshot(snap(9000, [row(100, 1, 1000), row(500, 100, 1100), row(600, 500, null)]));
    const roots = deepFreeze([root(100, 1000), root(200, 1000)]);
    const observed = deepFreeze([obs(700, 100, 1200)]);
    const a = attribute(s, roots, observed);
    a.members.get(K(100, 1000))?.reverse();
    expect(pickKillTargets(a, s, [K(100, 1000)])).toEqual([100]);
    expect([...s.rows]).toEqual(before);
    expect(roots).toEqual([root(100, 1000), root(200, 1000)]);
    expect(observed).toEqual([obs(700, 100, 1200)]);
  });

  it('refresh 返回新数组，入参的快照、根与观测表原样不动', () => {
    const { s, before } = frozenSnapshot(snap(7000, [row(100, 1, 1000), row(500, 100, 1100), row(700, 600, 1200)]));
    const roots = deepFreeze([root(100, 1000), root(200, 1000, { lastSeenAt: 1 })]);
    const observed = deepFreeze([obs(500, 100, 1100), obs(700, 600, 1200)]);
    const out = refresh(s, roots, observed);
    expect(out.roots).toEqual([{ ...root(100, 1000), lastSeenAt: 7000 }, root(200, 1000, { lastSeenAt: 1 })]);
    expect(out.observed.map((o) => o.pid)).toEqual([500, 700, 100]);
    expect([...s.rows]).toEqual(before);
    expect(roots).toEqual([root(100, 1000), root(200, 1000, { lastSeenAt: 1 })]);
    expect(observed).toEqual([obs(500, 100, 1100), obs(700, 600, 1200)]);
    expect(out.roots[0]).not.toBe(roots[0]);
    expect(out.observed[0]).not.toBe(observed[0]);
  });
});
