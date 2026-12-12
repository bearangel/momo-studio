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

import { describe, it, expect, vi } from 'vitest';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import type { WinProcessRow, WinSnapshot } from '../../src/main/sandbox/win-process-view';
import { loadProcLedger, type ProcLedger } from '../../src/main/sandbox/proc-ledger';
import type { KillOutcome, KillTarget } from '../../src/main/sandbox/win-taskkill';
import {
  attribute, pickKillTargets, refresh, rootKeyOf, IDENTITY_TOLERANCE_MS, CLOCK_SLACK_MS,
  OwnershipEngine, REAP_DEBOUNCE_MS, createDefaultOwnershipEngine,
  type RootRecord, type ObservedRecord, type EngineDeps,
} from '../../src/main/sandbox/win-process-ownership';

// 只打桩日志出口：避免 createDefaultOwnershipEngine 用例跑迁移把 95 行 SQLite info 打进测试输出，
// 顺便验证不传 deps.log 时的默认 logger 接线
const { loggerInfo, loggerWarn } = vi.hoisted(() => ({ loggerInfo: vi.fn(), loggerWarn: vi.fn() }));
vi.mock('../../src/main/logger', () => ({ logger: { info: loggerInfo, warn: loggerWarn } }));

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

  it('R-P6 / Triage #4：同一 (pid, startMs) 出现指向不同根的矛盾观测项时置为争议，不按后写覆盖且阻止其他根认领（与次序无关）', () => {
    // 500 的观测项同时指向根 100:1000 与 200:1000；即使 100 是活根且 500 挂在 100 下，也不得认给任何一方，且争议沿 500 -> 600 传播
    const s = snap(9000, [row(100, 1, 1000), row(500, 100, 1200), row(600, 500, 1300)]);
    const oA = obs(500, 100, 1200, 100, 1000);
    const oB = obs(500, 100, 1200, 200, 1000);
    for (const pair of [[oA, oB], [oB, oA]]) {
      const a = attribute(s, [root(100, 1000), root(200, 1000, { streamSessionId: 's2' })], pair);
      expect(a.rootOf.get(100)).toBe(K(100, 1000));
      expect(a.rootOf.has(500)).toBe(false);
      expect(a.rootOf.has(600)).toBe(false);
    }
    // 指向同一个根的重复观测项不是冲突，照常归该根
    const dup = attribute(s, [root(100, 1000)], [oA, { ...oA, lastSeenAt: 5000 }]);
    expect(dup.rootOf.get(500)).toBe(K(100, 1000));
    expect(dup.rootOf.get(600)).toBe(K(100, 1000));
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

  it('父子因果核对（任务 2 评审 Minor #3 / R-P8 对齐）：闭包内有复用父 pid 的新进程时，旧子进程不得被跳过', () => {
    // 600 是经 O4 找回的旧子进程（1200 启动，ppid = 500）；500 现在是复用同 pid 的新进程（5000 启动），同在闭包里。
    // R-P8 树杀逐跳核对因果，杀 500 时不会走到 600——pickKillTargets 必须把 600 也选出来
    const s = snap(9000, [row(500, 1, 5000), row(600, 500, 1200)]);
    const a = given({ [K(100, 1000)]: [500, 600] });
    expect(pickKillTargets(a, s, [K(100, 1000)])).toEqual([500, 600]);

    // 端点核对：子进程恰好早于父进程 CLOCK_SLACK_MS → 满足因果，由父进程覆盖而跳过；再早 1ms → 单独入选
    const sEdge = snap(9000, [
      row(500, 1, 5000),
      row(601, 500, 5000 - C),
      row(602, 500, 5000 - C - 1),
    ]);
    const aEdge = given({ [K(100, 1000)]: [500, 601, 602] });
    expect(pickKillTargets(aEdge, sEdge, [K(100, 1000)])).toEqual([500, 602]);

    // 父进程启动时刻缺失（startMs = null）时核不了因果，同样不跳过子进程
    const sNullParent = snap(9000, [row(500, 1, null), row(600, 500, 1200)]);
    const aNullParent = given({ [K(100, 1000)]: [500, 600] });
    expect(pickKillTargets(aNullParent, sNullParent, [K(100, 1000)])).toEqual([600]);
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

// ───────────────────────── 以下为任务 3：OwnershipEngine 行为锁 ─────────────────────────

/** 假引擎依赖：脚本化快照、记录击杀、内存台账 */
function mkDeps(first: WinSnapshot, opts: { killFails?: boolean } = {}) {
  const store: { ledger: ProcLedger } = { ledger: { version: 1, roots: [], observed: [] } };
  const kill = vi.fn(async (targets: readonly KillTarget[]) => targets.map((t) => ({ pid: t.pid, ok: !opts.killFails, ...(opts.killFails ? { error: '拒绝访问' } : {}) })));
  const logs: Array<{ level: string; message: string; meta: Record<string, unknown> }> = [];
  let next: Promise<WinSnapshot> = Promise.resolve(first);
  const deps: EngineDeps = {
    view: { snapshot: () => next },
    ledger: { load: () => structuredClone(store.ledger), save: (l) => { store.ledger = structuredClone(l); } },
    kill,
    reapDebounceMs: 10,
    log: (level, message, meta) => { logs.push({ level, message, meta }); },
  };
  return { deps, kill, logs, store, setNext: (s: WinSnapshot | Error) => { next = s instanceof Error ? Promise.reject(s) : Promise.resolve(s); } };
}
const deadRootCase = () => ({ root: root(100, 1000, { exitedAt: 1500 }), snap: snap(9000, [row(500, 100, 1200)]) });
const flush = (ms = 60) => new Promise((r) => setTimeout(r, ms));

describe('OwnershipEngine', () => {
  it('register 即落盘（崩溃后下次启动能凭台账回收，Review Focus 5）；markExited 更新退出时刻并落盘', () => {
    const { deps } = mkDeps(snap(9000, []));
    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    expect(deps.ledger.load().roots.map((r) => [r.pid, r.exitedAt])).toEqual([[100, null]]);
    e.markExited(100, 1500);
    expect(deps.ledger.load().roots[0]?.exitedAt).toBe(1500);
    expect(e.keyOfPid(100)).toBe(K(100, 1000));
  });

  it('refresh 单飞：并发两次只拍一次；失败后不缓存', async () => {
    const { deps, setNext } = mkDeps(snap(9000, [row(100, 1, 1000)]));
    const e = new OwnershipEngine(deps);
    const spy = vi.spyOn(deps.view, 'snapshot');
    await Promise.all([e.refresh(), e.refresh()]);
    expect(spy).toHaveBeenCalledTimes(1);
    setNext(new Error('PowerShell 不可用'));
    await expect(e.refresh()).rejects.toThrow('PowerShell 不可用');
    setNext(snap(9000, []));
    await expect(e.refresh()).resolves.toBeDefined();
  });

  it("refresh({ fresh: true }) 不复用在途快照——工具每次都看新拍的一张", async () => {
    const { deps } = mkDeps(snap(9000, []));
    const e = new OwnershipEngine(deps);
    const spy = vi.spyOn(deps.view, 'snapshot');
    await Promise.all([e.refresh(), e.refresh({ fresh: true })]);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("sweep：范围内有根登记晚于这张快照的开拍时刻 → 再拍一张，新根这一拍就能被认出并回收", async () => {
    // 第一张 9000 开拍，根 300 于 9500 才登记，里面没有它；第二张 9900 才看得到
    const first = snap(9000, [row(100, 1, 1000)]);
    const second = snap(9900, [row(100, 1, 1000), row(300, 1, 9500)]);
    const { deps, kill } = mkDeps(first);
    vi.spyOn(deps.view, 'snapshot').mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e.register({ pid: 300, spawnedAt: 9500, streamSessionId: 's1' });
    expect(await e.sweep('quit')).toMatchObject({ attributed: 2, killed: 2, failed: 0 });
    expect(kill).toHaveBeenCalledWith([{ pid: 100, startMs: 1000 }, { pid: 300, startMs: 9500 }]);
    expect(deps.ledger.load().roots).toEqual([]);
  });

  it('sweep：快照失败时不击杀，根与观测项留在台账，报告带 error', async () => {
    const { deps, kill, setNext } = mkDeps(snap(9000, []));
    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e.markExited(100, 1500);
    setNext(new Error('超时'));
    const r = await e.sweep('boot');
    expect(r).toMatchObject({ reason: 'boot', killed: 0, failed: 0 });
    expect(r.error).toContain('超时');
    expect(kill).not.toHaveBeenCalled();
    expect(deps.ledger.load().roots.map((x) => x.pid)).toEqual([100]);
  });

  it('sweep：击杀目标带着身份（pid + 启动时刻）；成功 → 根与观测项出清；失败 → 根留在台账，failed 计数', async () => {
    const ok = mkDeps(deadRootCase().snap);
    const e1 = new OwnershipEngine(ok.deps);
    e1.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e1.markExited(100, 1500);
    expect(await e1.sweep('quit')).toMatchObject({ roots: 1, attributed: 1, killed: 1, failed: 0 });
    expect(ok.kill).toHaveBeenCalledWith([{ pid: 500, startMs: 1200 }]);
    expect(ok.deps.ledger.load()).toEqual({ version: 1, roots: [], observed: [] });

    const bad = mkDeps(deadRootCase().snap, { killFails: true });
    const e2 = new OwnershipEngine(bad.deps);
    e2.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e2.markExited(100, 1500);
    expect(await e2.sweep('quit')).toMatchObject({ killed: 0, failed: 1 });
    expect(bad.deps.ledger.load().roots.map((x) => x.pid)).toEqual([100]);
    expect(bad.deps.ledger.load().observed.map((x) => x.pid)).toEqual([500]);
  });

  it('sweep 日志只含 pid、镜像名与计数，不含命令行（D15）', async () => {
    const base = deadRootCase().snap;
    const secret = { ...base, rows: new Map([[500, { ...row(500, 100, 1200), command: 'SECRET-PASSWORD-XYZ' }]]) };
    const { deps, logs } = mkDeps(secret);
    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e.markExited(100, 1500);
    await e.sweep('quit');
    const line = logs.find((l) => l.message === 'win-process-sweep');
    expect(line).toBeDefined();
    expect(JSON.stringify(line?.meta)).not.toContain('SECRET-PASSWORD-XYZ');
    expect(Object.keys(line?.meta ?? {}).sort()).toEqual(['attributed', 'error', 'failed', 'killed', 'ms', 'reason', 'roots']);
  });

  it('reapRound：本回合没有未保留的根时不拍快照；有则防抖后只清本回合的根，别的回合与保留的根不动', async () => {
    const { deps, kill } = mkDeps(snap(9000, [row(100, 1, 1000), row(200, 1, 1000), row(300, 1, 1000)]));
    const e = new OwnershipEngine(deps);
    const spy = vi.spyOn(deps.view, 'snapshot');
    e.reapRound('none');
    await flush();
    expect(spy).not.toHaveBeenCalled();

    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });   // 本回合、未保留
    e.register({ pid: 200, spawnedAt: 1000, streamSessionId: 's2' });   // 别的回合
    e.register({ pid: 300, spawnedAt: 1000, streamSessionId: 's1' });   // 本回合、保留
    e.setKept(300, true);
    e.reapRound('s1');
    await flush();
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill.mock.calls[0]?.[0]).toEqual([{ pid: 100, startMs: 1000 }]);
    expect(deps.ledger.load().roots.map((x) => x.pid).sort()).toEqual([200, 300]);
  });

  it('boot 清扫从台账恢复：上一轮登记的根与观测项能被认出并清除', async () => {
    const first = mkDeps(snap(9000, [row(500, 100, 1200), row(700, 500, 2000)]));
    const a = new OwnershipEngine(first.deps);
    a.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    a.markExited(100, 1500);
    await a.refresh();                         // 见过 500 与 700，写进台账
    const persisted = first.deps.ledger.load();
    expect(persisted.observed.map((o) => o.pid).sort()).toEqual([500, 700]);

    const second = mkDeps(snap(60000, [row(700, 500, 2000)]));   // 500 已退出，链断
    // 注：任务书原稿写 `second.deps.ledger.load = () => structuredClone(persisted)` 会令后续 save 后的
    // load() 永远返回旧常量 persisted；按 mkDeps 预留的 store 槽位写入，使 save→load 真实回环
    second.store.ledger = structuredClone(persisted);
    const b = new OwnershipEngine(second.deps);
    expect(await b.sweep('boot')).toMatchObject({ killed: 1 });
    expect(second.kill).toHaveBeenCalledWith([{ pid: 700, startMs: 2000 }]);
    expect(second.deps.ledger.load().roots).toEqual([]);
  });
});

// ───────────────────────── 以下为任务 3 补充：边界、并发时序与默认工厂 ─────────────────────────

describe('OwnershipEngine（补充：根操作、并发乱序快照、结算边界与默认工厂）', () => {
  it('常量与基本查询：REAP_DEBOUNCE_MS = 500；spawnCalledAt 缺省 null；未知 pid 操作返回 false 不落盘', () => {
    expect(REAP_DEBOUNCE_MS).toBe(500);
    const { deps } = mkDeps(snap(9000, []));
    const saveSpy = vi.spyOn(deps.ledger, 'save');
    const e = new OwnershipEngine(deps);

    expect(e.hasRoots()).toBe(false);
    expect(e.keyOfPid(100)).toBeNull();
    expect(e.rootsOfStream('s1')).toEqual([]);
    expect(e.markExited(100, 1500)).toBe(false);
    expect(e.setKept(100, true)).toBe(false);
    e.forgetRoot(100);
    expect(saveSpy).not.toHaveBeenCalled();

    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    expect(e.hasRoots()).toBe(true);
    expect(deps.ledger.load().roots[0]?.spawnCalledAt).toBeNull();

    // rootsOfStream 返回副本，修改不影响内部状态
    const listed = e.rootsOfStream('s1');
    expect(listed).toHaveLength(1);
    listed[0]!.kept = true;
    expect(e.rootsOfStream('s1')[0]?.kept).toBe(false);
  });

  it('同 pid 双根：keyOfPid / markExited / setKept / forgetRoot 都命中最新的根，不伤旧根与旧根观测项', async () => {
    const { deps, store } = mkDeps(snap(9000, []));
    store.ledger = {
      version: 1,
      roots: [
        root(100, 1000, { exitedAt: 1500, streamSessionId: 's1' }),
        root(100, 3000, { streamSessionId: 's2' }),
      ],
      observed: [
        obs(500, 100, 1200, 100, 1000),
        obs(600, 100, 3200, 100, 3000),
      ],
    };
    const e = new OwnershipEngine(deps);
    expect(e.keyOfPid(100)).toBe(K(100, 3000));
    expect(e.markExited(100, 3500)).toBe(true);
    expect(e.setKept(100, true)).toBe(true);
    const afterUpdate = deps.ledger.load().roots;
    expect(afterUpdate.find((r) => r.spawnedAt === 1000)).toMatchObject({ exitedAt: 1500, kept: false });
    expect(afterUpdate.find((r) => r.spawnedAt === 3000)).toMatchObject({ exitedAt: 3500, kept: true });

    // forgetRoot 只移出最新的根（100:3000）及其观测项（600）
    e.forgetRoot(100);
    expect(e.keyOfPid(100)).toBe(K(100, 1000));
    expect(deps.ledger.load().roots.map((r) => K(r.pid, r.spawnedAt))).toEqual([K(100, 1000)]);
    expect(deps.ledger.load().observed.map((o) => o.pid)).toEqual([500]);
  });

  it('refresh({ fresh: true }) 把 opts 透传给 deps.view.snapshot', async () => {
    const { deps } = mkDeps(snap(9000, []));
    const spy = vi.spyOn(deps.view, 'snapshot');
    const e = new OwnershipEngine(deps);
    await e.refresh({ fresh: true });
    expect(spy).toHaveBeenCalledWith({ fresh: true });
  });

  it('并发乱序快照：较晚开拍先返回、较早开拍后返回 → 较早快照不倒退状态与 lastSeenAt，只在当前状态上算归属返回', async () => {
    let releaseEarly!: (s: WinSnapshot) => void;
    let releaseLate!: (s: WinSnapshot) => void;
    const earlyPromise = new Promise<WinSnapshot>((r) => { releaseEarly = r; });
    const latePromise = new Promise<WinSnapshot>((r) => { releaseLate = r; });

    const { deps } = mkDeps(snap(0, []));
    vi.spyOn(deps.view, 'snapshot')
      .mockReturnValueOnce(earlyPromise)
      .mockReturnValueOnce(latePromise);

    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });

    const pEarly = e.refresh();
    const pLate = e.refresh({ fresh: true });

    // 较晚开拍（takenAt = 10000，含进程 100 与 500）先回来
    releaseLate(snap(10000, [row(100, 1, 1000), row(500, 100, 1200)]));
    const lateRes = await pLate;
    expect(lateRes.snapshot.takenAt).toBe(10000);
    expect(deps.ledger.load().roots[0]?.lastSeenAt).toBe(10000);
    expect(deps.ledger.load().observed.map((o) => o.pid).sort()).toEqual([100, 500]);

    // 较早开拍（takenAt = 8000，只含进程 100、不含 500）后回来 → 不得把 lastSeenAt 倒退成 8000 或删掉 500
    releaseEarly(snap(8000, [row(100, 1, 1000)]));
    const earlyRes = await pEarly;
    expect(earlyRes.snapshot.takenAt).toBe(8000);
    expect(earlyRes.attribution.rootOf.get(100)).toBe(K(100, 1000));
    expect(deps.ledger.load().roots[0]?.lastSeenAt).toBe(10000);
    expect(deps.ledger.load().observed.map((o) => o.pid).sort()).toEqual([100, 500]);
  });

  it('refresh await 期间新 register / markExited / setKept 的变更不被旧副本覆盖', async () => {
    let release!: (s: WinSnapshot) => void;
    const gate = new Promise<WinSnapshot>((r) => { release = r; });
    const { deps } = mkDeps(snap(0, []));
    vi.spyOn(deps.view, 'snapshot').mockReturnValueOnce(gate);

    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    const p = e.refresh();

    // 在途期间发生变更
    e.register({ pid: 200, spawnedAt: 2000, streamSessionId: 's2' });
    e.markExited(100, 1500);
    e.setKept(200, true);

    release(snap(9000, [row(100, 1, 1000), row(200, 1, 2000)]));
    await p;
    const saved = deps.ledger.load().roots;
    expect(saved).toHaveLength(2);
    expect(saved.find((r) => r.pid === 100)).toMatchObject({ exitedAt: 1500, lastSeenAt: 9000 });
    expect(saved.find((r) => r.pid === 200)).toMatchObject({ kept: true, lastSeenAt: 9000 });
  });

  it('sweep 结算按 RootKey：只清同 pid 的旧根时，绝不误删同 pid 的新根及其观测项', async () => {
    const s = snap(9000, [row(500, 100, 1200), row(100, 1, 3000), row(600, 100, 3200)]);
    const { deps, kill } = mkDeps(s);
    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e.markExited(100, 1500);
    e.register({ pid: 100, spawnedAt: 3000, streamSessionId: 's2' });

    const r = await e.sweep('kill', [K(100, 1000)]);
    expect(r).toMatchObject({ roots: 1, attributed: 1, killed: 1, failed: 0 });
    expect(kill).toHaveBeenCalledWith([{ pid: 500, startMs: 1200 }]);
    // 旧根 100:1000 与它的观测项 500 出清；新根 100:3000 与它的观测项 100 / 600 都在
    expect(deps.ledger.load().roots.map((x) => K(x.pid, x.spawnedAt))).toEqual([K(100, 3000)]);
    expect(deps.ledger.load().observed.map((o) => o.pid).sort()).toEqual([100, 600]);
  });

  it('sweep：两拍之后依然 spawnedAt > snapshot.takenAt 的新根未参与判定，留在台账不得误删', async () => {
    const first = snap(9000, [row(100, 1, 1000)]);
    const second = snap(9200, [row(100, 1, 1000)]);
    const { deps, kill } = mkDeps(first);
    const spy = vi.spyOn(deps.view, 'snapshot').mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e.register({ pid: 300, spawnedAt: 9500, streamSessionId: 's1' });   // 晚于第二次开拍（9200）

    const r = await e.sweep('quit');
    expect(spy).toHaveBeenCalledTimes(2);                              // 至多两拍
    expect(r).toMatchObject({ roots: 1, attributed: 1, killed: 1, failed: 0 });
    expect(kill).toHaveBeenCalledWith([{ pid: 100, startMs: 1000 }]);
    // 新根 300 未参与判定，必须留在台账
    expect(deps.ledger.load().roots.map((x) => K(x.pid, x.spawnedAt))).toEqual([K(300, 9500)]);
  });

  it('sweep：父子嵌套根都在本批范围内，父根目标击杀失败时，被其覆盖的子根同样保留在台账', async () => {
    // 根 A (pid 100) 成员 [100]；根 B (pid 500, ppid 100) 成员 [500, 600]
    // 一起清扫时 pickKillTargets 只选 [100] 覆盖两个根的全部成员
    const s = snap(9000, [row(100, 1, 1000), row(500, 100, 1100), row(600, 500, 1200)]);
    const bad = mkDeps(s, { killFails: true });
    const e1 = new OwnershipEngine(bad.deps);
    e1.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e1.register({ pid: 500, spawnedAt: 1100, streamSessionId: 's2' });

    const rFail = await e1.sweep('quit');
    expect(bad.kill).toHaveBeenCalledWith([{ pid: 100, startMs: 1000 }]);
    expect(rFail).toMatchObject({ roots: 2, attributed: 3, killed: 0, failed: 1 });
    expect(bad.deps.ledger.load().roots.map((x) => x.pid).sort()).toEqual([100, 500]);

    // 成功时两个根一并出清
    const ok = mkDeps(s);
    const e2 = new OwnershipEngine(ok.deps);
    e2.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e2.register({ pid: 500, spawnedAt: 1100, streamSessionId: 's2' });
    const rOk = await e2.sweep('quit');
    expect(rOk).toMatchObject({ roots: 2, attributed: 3, killed: 1, failed: 0 });
    expect(ok.deps.ledger.load()).toEqual({ version: 1, roots: [], observed: [] });
  });

  it('sweep：boot 清扫结束后若已无根，连同残留孤立观测项一并清成空台账', async () => {
    const { deps, store } = mkDeps(snap(9000, []));
    store.ledger = {
      version: 1,
      roots: [root(100, 1000, { exitedAt: 1500 })],
      observed: [obs(999, 1, 100, 888, 1)], // 指向不在 roots 里的旧观测项
    };
    const e = new OwnershipEngine(deps);
    await e.sweep('boot');
    expect(deps.ledger.load()).toEqual({ version: 1, roots: [], observed: [] });
  });

  it('reapRound：退出清扫（quit）期间取消既有防抖计时器，且新 reapRound 为 no-op；结束后恢复', async () => {
    vi.useFakeTimers();
    try {
      let releaseQuit!: (s: WinSnapshot) => void;
      const quitSnap = new Promise<WinSnapshot>((r) => { releaseQuit = r; });
      const finalSnap = snap(9000, [row(100, 1, 1000), row(200, 1, 1000), row(300, 1, 1000)]);
      const { deps, kill, logs } = mkDeps(finalSnap);
      vi.spyOn(deps.view, 'snapshot')
        .mockReturnValueOnce(quitSnap)
        .mockResolvedValue(finalSnap);

      const e = new OwnershipEngine({ ...deps, reapDebounceMs: 100 });
      e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
      // 先排一个回合收割防抖
      e.reapRound('s1');

      // 防抖还没到点就发起全局 quit 清扫 → 必须取消待跑防抖
      const pQuit = e.sweep('quit');
      // 全局清扫进行中再登记新根并调 reapRound → 应为 no-op
      e.register({ pid: 200, spawnedAt: 1000, streamSessionId: 's2' });
      e.reapRound('s2');

      // 推进时间远超防抖期：期间绝不触发 round-end
      await vi.advanceTimersByTimeAsync(500);
      expect(logs.some((l) => l.meta.reason === 'round-end')).toBe(false);

      releaseQuit(finalSnap);
      await pQuit;
      expect(logs.some((l) => l.meta.reason === 'round-end')).toBe(false);

      // 全局清扫结束后，新的 reapRound 恢复生效
      e.register({ pid: 300, spawnedAt: 1000, streamSessionId: 's3' });
      e.reapRound('s3');
      await vi.advanceTimersByTimeAsync(150);
      expect(logs.some((l) => l.meta.reason === 'round-end')).toBe(true);
      expect(kill.mock.calls.some(([ts]) => ts.some((t) => t.pid === 300))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reapRound：防抖期内多次调用合并成一次清扫', async () => {
    vi.useFakeTimers();
    try {
      const { deps, kill, logs } = mkDeps(snap(9000, [row(100, 1, 1000), row(200, 1, 1000)]));
      const e = new OwnershipEngine({ ...deps, reapDebounceMs: 100 });
      e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
      e.register({ pid: 200, spawnedAt: 1000, streamSessionId: 's2' });

      e.reapRound('s1');
      await vi.advanceTimersByTimeAsync(50);
      e.reapRound('s2');
      await vi.advanceTimersByTimeAsync(150);

      expect(kill).toHaveBeenCalledTimes(1);
      expect(kill).toHaveBeenCalledWith([
        { pid: 100, startMs: 1000 },
        { pid: 200, startMs: 1000 },
      ]);
      expect(logs.filter((l) => l.meta.reason === 'round-end')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('killRoots：已有最近一次 refresh 时直接复用不再拍快照；尚无快照时先自动 refresh', async () => {
    const s = snap(9000, [row(500, 100, 1200)]);
    const { deps, kill } = mkDeps(s);
    const spy = vi.spyOn(deps.view, 'snapshot');
    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e.markExited(100, 1500);

    // 尚无快照 → 自动 refresh 一次
    const r1 = await e.killRoots([K(100, 1000)]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(r1).toEqual({
      targets: [{ pid: 500, startMs: 1200 }],
      outcomes: [{ pid: 500, ok: true }],
    });

    // 已有最近一次 refresh → 直接复用，不再拍快照
    const r2 = await e.killRoots([K(100, 1000)]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(r2.targets).toEqual([{ pid: 500, startMs: 1200 }]);
    expect(kill).toHaveBeenCalledTimes(2);

    // 零成员不调 kill
    const rEmpty = await e.killRoots([K(999, 1)]);
    expect(rEmpty).toEqual({ targets: [], outcomes: [] });
    expect(kill).toHaveBeenCalledTimes(2);
  });

  it('I1 精确 RootKey 方法：setKeptByKey / forgetRootByKey / hasRootKey / markExitedInStream 在同 PID 双根下互不干扰', () => {
    const { deps, store } = mkDeps(snap(9000, []));
    store.ledger = {
      version: 1,
      roots: [
        root(100, 1000, { streamSessionId: 's1' }),
        root(100, 2000, { streamSessionId: 's1', exitedAt: 2200 }),
        root(100, 3000, { streamSessionId: 's2' }),
      ],
      observed: [
        obs(500, 100, 1200, 100, 1000),
        obs(600, 100, 3200, 100, 3000),
      ],
    };
    const e = new OwnershipEngine(deps);

    expect(e.hasRootKey(K(100, 1000))).toBe(true);
    expect(e.hasRootKey(K(100, 9999))).toBe(false);

    // setKeptByKey 精准命中旧根 100:1000，不碰新根 100:3000；未知键返回 false
    expect(e.setKeptByKey(K(100, 1000), true)).toBe(true);
    expect(e.setKeptByKey(K(100, 9999), true)).toBe(false);
    expect(e.rootsOfStream('s1').find((r) => r.spawnedAt === 1000)?.kept).toBe(true);
    expect(e.rootsOfStream('s2')[0]?.kept).toBe(false);

    // markExitedInStream：s1 优先匹配 exitedAt === null 的根（100:1000），不碰 s2 的 100:3000
    expect(e.markExitedInStream('s1', 100, 1500)).toBe(true);
    expect(e.rootsOfStream('s1').find((r) => r.spawnedAt === 1000)?.exitedAt).toBe(1500);
    expect(e.rootsOfStream('s1').find((r) => r.spawnedAt === 2000)?.exitedAt).toBe(2200);
    expect(e.rootsOfStream('s2')[0]?.exitedAt).toBeNull();

    // s1 所有同 PID 根都已退出后再收退出事件：回退匹配该流最新根（100:2000），仍不碰 s2
    expect(e.markExitedInStream('s1', 100, 2500)).toBe(true);
    expect(e.rootsOfStream('s1').find((r) => r.spawnedAt === 2000)?.exitedAt).toBe(2500);
    expect(e.rootsOfStream('s2')[0]?.exitedAt).toBeNull();
    expect(e.markExitedInStream('s-missing', 100, 9999)).toBe(false);

    // forgetRootByKey 只删旧根 100:1000 及其观测项 500，s2 的 100:3000 与观测项 600 完好
    e.forgetRootByKey(K(100, 1000));
    expect(e.hasRootKey(K(100, 1000))).toBe(false);
    expect(e.hasRootKey(K(100, 3000))).toBe(true);
    expect(deps.ledger.load().observed.map((o) => o.pid)).toEqual([600]);
  });

  it('I4 killRootsWithSnapshot：并发刷新改写 this.last 后，仍严格按调用方传入快照与归属击杀', async () => {
    const snap1 = snap(9000, [row(500, 100, 1200)]);
    const snap2 = snap(10000, [row(500, 100, 9999)]); // 同 PID 已换启动时刻
    const { deps, kill } = mkDeps(snap1);
    vi.spyOn(deps.view, 'snapshot')
      .mockResolvedValueOnce(snap1)
      .mockResolvedValueOnce(snap2);
    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e.markExited(100, 1500);

    const first = await e.refresh();
    // 并发刷新覆盖引擎 this.last 为 snap2
    await e.refresh({ fresh: true });

    const res = await e.killRootsWithSnapshot([K(100, 1000)], first.snapshot, first.attribution);
    expect(res.targets).toEqual([{ pid: 500, startMs: 1200 }]);
    expect(kill).toHaveBeenCalledWith([{ pid: 500, startMs: 1200 }]);
  });

  it('reapRound：防抖期内或快照在途期间某根被 setKept(true) 保留，均不误杀该根', async () => {
    vi.useFakeTimers();
    try {
      const { deps, kill } = mkDeps(snap(9000, [row(100, 1, 1000)]));
      const spy = vi.spyOn(deps.view, 'snapshot');
      const e = new OwnershipEngine({ ...deps, reapDebounceMs: 100 });
      e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
      e.reapRound('s1');
      // 场景 1：防抖到期前被 process_keep 保留
      e.setKept(100, true);
      await vi.advanceTimersByTimeAsync(150);
      expect(spy).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();
      expect(deps.ledger.load().roots.map((r) => [r.pid, r.kept])).toEqual([[100, true]]);

      // 场景 2：防抖已到期、快照在途期间被 process_keep 保留 → 快照回来后绝不击杀
      let releaseSnap!: (s: WinSnapshot) => void;
      const inFlightSnap = new Promise<WinSnapshot>((r) => { releaseSnap = r; });
      const d2 = mkDeps(snap(9000, []));
      vi.spyOn(d2.deps.view, 'snapshot').mockReturnValueOnce(inFlightSnap);
      const e2 = new OwnershipEngine({ ...d2.deps, reapDebounceMs: 100 });
      e2.register({ pid: 200, spawnedAt: 1000, streamSessionId: 's2' });
      e2.reapRound('s2');
      await vi.advanceTimersByTimeAsync(120);
      e2.setKept(200, true);
      releaseSnap(snap(9000, [row(200, 1, 1000)]));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10);
      expect(d2.kill).not.toHaveBeenCalled();
      expect(d2.deps.ledger.load().roots.map((r) => [r.pid, r.kept])).toEqual([[200, true]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sweep：空范围不拍快照；kill 抛异常时兜底返回失败报告且保留根', async () => {
    const { deps } = mkDeps(snap(9000, [row(100, 1, 1000)]));
    const snapSpy = vi.spyOn(deps.view, 'snapshot');
    const eEmpty = new OwnershipEngine(deps);
    expect(await eEmpty.sweep('boot')).toMatchObject({ reason: 'boot', roots: 0, attributed: 0, killed: 0, failed: 0 });
    expect(snapSpy).not.toHaveBeenCalled();

    const throwing = mkDeps(snap(9000, [row(100, 1, 1000)]));
    throwing.deps.kill = async () => { throw new Error('杀进程异常'); };
    const eThrow = new OwnershipEngine(throwing.deps);
    eThrow.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    const r = await eThrow.sweep('quit');
    expect(r).toMatchObject({ reason: 'quit', roots: 1, attributed: 1, killed: 0, failed: 1 });
    expect(r.error).toContain('杀进程异常');
    expect(throwing.deps.ledger.load().roots.map((x) => x.pid)).toEqual([100]);
  });

  it('不传 deps.log 时默认接到 logger.info / logger.warn（生产接线）', async () => {
    loggerInfo.mockClear();
    loggerWarn.mockClear();
    const { deps, setNext } = mkDeps(snap(9000, [row(100, 1, 1000)]));
    const noLogDeps: EngineDeps = { view: deps.view, ledger: deps.ledger, kill: deps.kill };
    const e = new OwnershipEngine(noLogDeps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    await e.sweep('quit');
    expect(loggerInfo).toHaveBeenCalledWith(
      'win-process-sweep',
      expect.objectContaining({ reason: 'quit', roots: 1, killed: 1, failed: 0, error: undefined }),
    );
    e.register({ pid: 200, spawnedAt: 2000, streamSessionId: 's2' });
    setNext(new Error('快照挂了'));
    await e.sweep('boot');
    expect(loggerWarn).toHaveBeenCalledWith(
      'win-process-sweep',
      expect.objectContaining({ reason: 'boot', roots: 1, killed: 0, failed: 0, error: '快照挂了' }),
    );
  });

  it('boot 清扫冻结初始根键集（评审 Important #1）：快照在途期间新 register 的活根不被杀、不触发第二拍快照、且保留在台账中', async () => {
    let releaseFirst!: (s: WinSnapshot) => void;
    const firstGate = new Promise<WinSnapshot>((r) => { releaseFirst = r; });
    const { deps, kill, store } = mkDeps(snap(9000, []));
    // 上一次崩溃留下的旧根 100（已退出）
    store.ledger = {
      version: 1,
      roots: [root(100, 1000, { exitedAt: 1500, streamSessionId: 's-old' })],
      observed: [],
    };
    const snapSpy = vi.spyOn(deps.view, 'snapshot')
      .mockReturnValueOnce(firstGate)
      .mockResolvedValue(snap(9900, [row(500, 100, 1200), row(200, 1, 9500), row(300, 1, 8500)]));

    const e = new OwnershipEngine(deps);
    const pBoot = e.sweep('boot');

    // boot 快照在途期间，应用已进入交互、用户发起两条新命令：
    // 200 的 spawnedAt 晚于第一拍开拍（不冻结会触发第二拍 fresh 并被击杀）；
    // 300 的 spawnedAt 早于第一拍开拍（不冻结会在第一拍直接被击杀）
    e.register({ pid: 200, spawnedAt: 9500, streamSessionId: 's-new-1' });
    e.register({ pid: 300, spawnedAt: 8500, streamSessionId: 's-new-2' });

    releaseFirst(snap(9000, [row(500, 100, 1200), row(300, 1, 8500)]));
    const r = await pBoot;

    // 只能拍一次快照（不得因新登记的 200 触发第二拍）
    expect(snapSpy).toHaveBeenCalledTimes(1);
    // 只杀旧台账的后代 500，不碰 200 / 300
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith([{ pid: 500, startMs: 1200 }]);
    expect(r).toMatchObject({ reason: 'boot', roots: 1, attributed: 1, killed: 1, failed: 0 });
    // 旧根 100 已出清，两条新根完整留在台账
    expect(deps.ledger.load().roots.map((x) => K(x.pid, x.spawnedAt)).sort()).toEqual([
      K(200, 9500),
      K(300, 8500),
    ]);
  });

  it('I5：boot 快照在途期间新回合触发的 reapRound 不被丢弃，防抖到点后正常回收新回合未保留根', async () => {
    vi.useFakeTimers();
    try {
      let releaseBootSnap!: (s: WinSnapshot) => void;
      const bootSnapGate = new Promise<WinSnapshot>((r) => { releaseBootSnap = r; });
      const { deps, kill, logs, store } = mkDeps(snap(9000, []));
      store.ledger = {
        version: 1,
        roots: [root(100, 1000, { exitedAt: 1500, streamSessionId: 's-old' })],
        observed: [],
      };
      vi.spyOn(deps.view, 'snapshot')
        .mockReturnValueOnce(bootSnapGate)
        .mockResolvedValue(snap(9900, [row(500, 100, 1200), row(200, 1, 9500)]));

      const e = new OwnershipEngine({ ...deps, reapDebounceMs: 100 });
      const pBoot = e.sweep('boot');

      // boot 在途期间新回合起进程并立刻结束，触发 reapRound
      e.register({ pid: 200, spawnedAt: 9500, streamSessionId: 's-new' });
      e.reapRound('s-new');

      // 防抖到期，reapRound 不应被 boot 丢弃——会复用/发起快照并回收 200
      await vi.advanceTimersByTimeAsync(150);

      releaseBootSnap(snap(9000, [row(500, 100, 1200)]));
      await pBoot;
      // 等 round-end 的二次 fresh 快照与击杀完成
      await vi.advanceTimersByTimeAsync(50);

      expect(logs.some((l) => l.meta.reason === 'boot')).toBe(true);
      expect(logs.some((l) => l.meta.reason === 'round-end')).toBe(true);
      const killedPids = kill.mock.calls.flatMap(([ts]) => ts.map((t) => t.pid)).sort((a, b) => a - b);
      expect(killedPids).toEqual([200, 500]);
      expect(deps.ledger.load().roots).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('R-P11 回归（两拍 quit 清扫）：第一拍顶端目标 gone 覆盖活后代 → killed: 0 且保留根与观测项；第二拍凭 O4 精准补杀后代 → 台账清空', async () => {
    const firstSnap = snap(9000, [row(100, 1, 1000), row(500, 100, 1200), row(600, 500, 1300)]);
    const secondSnap = snap(12000, [row(500, 100, 1200), row(600, 500, 1300)]);
    const { deps } = mkDeps(firstSnap);
    vi.spyOn(deps.view, 'snapshot')
      .mockResolvedValueOnce(firstSnap)
      .mockResolvedValueOnce(secondSnap);

    // 模拟真实击杀器：第一拍 100 在快照与击杀之间自行退出（gone），第二拍击杀 500 及其子进程 600（kill, killed: 2）
    const kill = vi.fn(async (targets: readonly KillTarget[]): Promise<KillOutcome[]> => {
      if (targets.length === 1 && targets[0]?.pid === 100) {
        return [{ pid: 100, ok: true, status: 'gone' }];
      }
      if (targets.length === 1 && targets[0]?.pid === 500) {
        return [{ pid: 500, ok: true, status: 'kill', killed: 2 }];
      }
      return targets.map((t) => ({ pid: t.pid, ok: false, error: 'unexpected target' }));
    });
    deps.kill = kill;

    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });

    // 第一拍：只向 kill 传顶端 100，脚本报 gone 未动子树 → killed: 0，根 100 与观测项 [500, 600] 留在台账
    const r1 = await e.sweep('quit');
    expect(kill).toHaveBeenNthCalledWith(1, [{ pid: 100, startMs: 1000 }]);
    expect(r1).toMatchObject({ reason: 'quit', roots: 1, attributed: 3, killed: 0, failed: 0 });
    const afterFirst = deps.ledger.load();
    expect(afterFirst.roots.map((x) => x.pid)).toEqual([100]);
    expect(afterFirst.observed.map((o) => o.pid).sort()).toEqual([100, 500, 600]);

    // 第二拍（如 winSweepTwice 复核）：100 已不在，凭 O4 认出 500 → 600，只杀 500 并清空台账
    const r2 = await e.sweep('quit');
    expect(kill).toHaveBeenNthCalledWith(2, [{ pid: 500, startMs: 1200 }]);
    expect(r2).toMatchObject({ reason: 'quit', roots: 1, attributed: 2, killed: 2, failed: 0 });
    expect(deps.ledger.load()).toEqual({ version: 1, roots: [], observed: [] });
  });

  it('R-P11：顶端目标 reused 覆盖活后代同样保留根与观测项、killed 计 0', async () => {
    const s = snap(9000, [row(100, 1, 1000), row(500, 100, 1200), row(600, 500, 1300)]);
    const { deps } = mkDeps(s);
    const kill = vi.fn(async (targets: readonly KillTarget[]): Promise<KillOutcome[]> =>
      targets.map((t) => ({ pid: t.pid, ok: true, status: 'reused' })),
    );
    deps.kill = kill;

    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });

    const r = await e.sweep('quit');
    expect(kill).toHaveBeenCalledWith([{ pid: 100, startMs: 1000 }]);
    expect(r).toMatchObject({ reason: 'quit', roots: 1, attributed: 3, killed: 0, failed: 0 });
    expect(deps.ledger.load().roots.map((x) => x.pid)).toEqual([100]);
    expect(deps.ledger.load().observed.map((o) => o.pid).sort()).toEqual([100, 500, 600]);
  });

  it('R-P11：单节点无活后代 gone / reused 正常出清台账且 killed 计 0', async () => {
    const s = snap(9000, [row(100, 1, 1000), row(200, 1, 2000)]);
    const { deps } = mkDeps(s);
    const kill = vi.fn(async (targets: readonly KillTarget[]): Promise<KillOutcome[]> =>
      targets.map((t) => ({ pid: t.pid, ok: true, status: t.pid === 100 ? 'gone' : 'reused' })),
    );
    deps.kill = kill;

    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e.register({ pid: 200, spawnedAt: 2000, streamSessionId: 's2' });

    const r = await e.sweep('quit');
    expect(kill).toHaveBeenCalledWith([{ pid: 100, startMs: 1000 }, { pid: 200, startMs: 2000 }]);
    expect(r).toMatchObject({ reason: 'quit', roots: 2, attributed: 2, killed: 0, failed: 0 });
    expect(deps.ledger.load()).toEqual({ version: 1, roots: [], observed: [] });
  });

  it('createDefaultOwnershipEngine 接线真实 kv 台账，构造与登记落盘正常', () => {
    runMigrations();
    try {
      const engine = createDefaultOwnershipEngine();
      expect(engine).toBeInstanceOf(OwnershipEngine);
      expect(engine.hasRoots()).toBe(false);
      engine.register({ pid: 4242, spawnedAt: 1000, spawnCalledAt: 990, streamSessionId: 's-default' });
      expect(loadProcLedger().roots).toEqual([
        { pid: 4242, spawnCalledAt: 990, spawnedAt: 1000, exitedAt: null, lastSeenAt: null, streamSessionId: 's-default', kept: false },
      ]);
    } finally {
      closeDb();
    }
  });
});
