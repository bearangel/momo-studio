// electron/tests/sandbox/win-process-ownership.test.ts
//
// Windows 进程归属判定（sandbox/win-process-ownership.ts 的四个纯函数）行为锁——设计
// docs/specs/2026-12-11-windows-process-ownership-design.md §5.4 / §5.5，计划任务 2。
//
// 覆盖面：
//   - attribute：O1–O6 六条规则、实录形态（死根 → cmd → java → java）、两个根的闭包不串
//   - pickKillTargets：只选父进程不在闭包里的进程
//   - refresh：根与观测项的 lastSeenAt 刷新、不在快照里的观测项清掉、新认出的进程进观测表
//
// 位置约定：前三个 describe 是任务书原文（逐字）；其后标「补充」的是任务书之外加的
// 端点 / 空输入 / 规则之间次序的用例（研发红线：错误路径与空输入必须有专项用例）。
//
// 本文件没有 mock：三个函数都是纯函数，入参是手搭的快照、根登记项与观测项。

import { describe, it, expect } from 'vitest';
import type { WinProcessRow, WinSnapshot } from '../../src/main/sandbox/win-process-view';
import { attribute, pickKillTargets, refresh, rootKeyOf, IDENTITY_TOLERANCE_MS, type RootRecord, type ObservedRecord } from '../../src/main/sandbox/win-process-ownership';

const row = (pid: number, ppid: number, startMs: number | null): WinProcessRow => ({ pid, ppid, startMs, name: `p${pid}.exe`, command: `cmd-${pid}` });
const snap = (takenAt: number, rows: WinProcessRow[]): WinSnapshot => ({ takenAt, rows: new Map(rows.map((r) => [r.pid, r])), listeners: null });
const root = (pid: number, spawnedAt: number, over: Partial<RootRecord> = {}): RootRecord => ({ pid, spawnedAt, exitedAt: null, lastSeenAt: null, streamSessionId: 's1', kept: false, ...over });
const K = (pid: number, spawnedAt: number) => rootKeyOf(pid, spawnedAt);
/** 实录形态：shell 100 已退出并上报，留下 cmd 500 → Maven 的 java 600 → 网关的 java 700 */
const liveCase = () => ({
  root: root(100, 1000, { exitedAt: 1500 }),
  snap: snap(9000, [row(500, 100, 1200), row(600, 500, 1300), row(700, 600, 2000)]),
});

describe('attribute（O1–O6）', () => {
  it('O1 活根：启动时刻在容差内属于；超出容差（pid 已被别的进程占用）不属于', () => {
    expect(attribute(snap(0, [row(100, 1, 1000 + IDENTITY_TOLERANCE_MS)]), [root(100, 1000)], []).members.get(K(100, 1000))).toEqual([100]);
    expect(attribute(snap(0, [row(100, 1, 1000 + IDENTITY_TOLERANCE_MS + 1)]), [root(100, 1000)], []).rootOf.size).toBe(0);
  });
  it('O2 + O3 实录形态：死根的直接子进程与它的整条活链都属于同一个根', () => {
    const { root: r, snap: s } = liveCase();
    const a = attribute(s, [r], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([500, 600, 700]);
    expect(a.rootOf.get(700)).toBe(K(100, 1000));
  });
  it('O3 退出已上报的根：子进程创建晚于 exitedAt + T 不属于（pid 复用）', () => {
    const { root: r } = liveCase();
    expect(attribute(snap(0, [row(500, 100, r.exitedAt! + IDENTITY_TOLERANCE_MS + 1)]), [r], []).rootOf.size).toBe(0);
  });
  it('O5 退出未上报、但根曾被快照见到：以 lastSeenAt 为上界', () => {
    const r = root(100, 1000, { lastSeenAt: 4000 });
    expect(attribute(snap(0, [row(500, 100, 3900)]), [r], []).rootOf.get(500)).toBeDefined();
    expect(attribute(snap(0, [row(500, 100, 4000 + IDENTITY_TOLERANCE_MS + 1)]), [r], []).rootOf.size).toBe(0);
  });
  it('O6 退出未上报又从没被见到的根：不认任何子进程', () => {
    expect(attribute(snap(0, [row(500, 100, 1200)]), [root(100, 1000)], []).rootOf.size).toBe(0);
  });
  it('O4 精确身份：父进程已退出、链已断，凭身份记录仍属于原根；同 pid 不同启动时刻不属于', () => {
    const { root: r } = liveCase();
    const seen: ObservedRecord[] = [{ pid: 700, ppid: 600, startMs: 2000, name: 'java.exe', rootPid: 100, rootSpawnedAt: 1000, lastSeenAt: 5000 }];
    expect(attribute(snap(9000, [row(700, 600, 2000)]), [r], seen).rootOf.get(700)).toBe(K(100, 1000));
    expect(attribute(snap(9000, [row(700, 600, 8000)]), [r], seen).rootOf.size).toBe(0);
  });
  it('O6 已退出的中间进程：链下进程没有身份记录就不认（L3）', () => {
    // 根 100 → cmd 500（已退出）→ java 600；600 的父进程不在快照里，也没有身份记录
    expect(attribute(snap(0, [row(600, 500, 1300)]), [root(100, 1000, { exitedAt: 1500 })], []).rootOf.size).toBe(0);
  });
  it('startMs 缺失的进程不参与判定', () => {
    expect(attribute(snap(0, [row(100, 1, 1000), row(500, 100, null)]), [root(100, 1000)], []).rootOf.has(500)).toBe(false);
  });
  it('两个根的闭包不串', () => {
    const a = attribute(snap(0, [row(100, 1, 1000), row(500, 100, 1100), row(200, 1, 1000), row(800, 200, 1100)]), [root(100, 1000), root(200, 1000, { streamSessionId: 's2' })], []);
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
// 任务书的 13 个用例锁的是六条规则的主干；下面补的是窗口端点、空输入、规则之间的次序，
// 以及几处任务书没写、由实现定下的语义——每条用例名写明锁的是哪一处。

/** 容差 T——与设计 §5.4 的记号一致 */
const T = IDENTITY_TOLERANCE_MS;

/** 手搭一条观测项：缺省属于根 100:1000 */
const obs = (pid: number, ppid: number, startMs: number, rootPid = 100, rootSpawnedAt = 1000): ObservedRecord =>
  ({ pid, ppid, startMs, name: `p${pid}.exe`, rootPid, rootSpawnedAt, lastSeenAt: 1 });

describe('rootKeyOf 与容差', () => {
  it('根键是「pid:spawnedAt」——同一 pid 的两次登记是两个根；容差是 2000 毫秒', () => {
    expect(rootKeyOf(100, 1000)).toBe('100:1000');
    expect(K(100, 1000)).not.toBe(K(100, 1001));
    expect(K(100, 1000)).not.toBe(K(101, 1000));
    expect(IDENTITY_TOLERANCE_MS).toBe(2000);
  });
});

describe('attribute（补充：空输入与每条规则的边界）', () => {
  it('空输入：没有根也没有身份记录时什么都不认，members 不留空条目', () => {
    const a = attribute(snap(0, [row(100, 1, 1000), row(500, 100, 1100)]), [], []);
    expect(a.rootOf.size).toBe(0);
    expect(a.members.size).toBe(0);
  });

  it('快照里没有进程：根与身份记录都认不出任何东西', () => {
    const a = attribute(snap(0, []), [root(100, 1000, { exitedAt: 1500, lastSeenAt: 4000 })], [obs(500, 100, 1100)]);
    expect(a.rootOf.size).toBe(0);
    expect(a.members.size).toBe(0);
  });

  it('O1 是双边窗口：那一行的启动时刻早于 spawnedAt − T 的不是根', () => {
    expect(attribute(snap(0, [row(100, 1, 1000 - T)]), [root(100, 1000)], []).rootOf.get(100)).toBe(K(100, 1000));
    expect(attribute(snap(0, [row(100, 1, 1000 - T - 1)]), [root(100, 1000)], []).rootOf.size).toBe(0);
  });

  it('活根的直接子进程同样核下界（O2）：早于根那一行的启动时刻超过 T 的，不是它的子进程', () => {
    const s = snap(0, [row(100, 1, 1000), row(500, 100, 1000 - T), row(600, 100, 1000 - T - 1)]);
    const a = attribute(s, [root(100, 1000)], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([100, 500]);
    expect(a.rootOf.has(600)).toBe(false);
  });

  it('O2 在链的每一级都核下界：孙进程早于父进程超过 T 就断在这里，更下面的也不认', () => {
    const s = snap(0, [
      row(100, 1, 1000), row(500, 100, 1100),
      row(700, 500, 1100 - T),           // 恰好落在下界上
      row(800, 500, 1100 - T - 1),       // 早于父进程超过 T：不是它的子进程
      row(900, 800, 3000),               // 挂在断掉的那一支下面
    ]);
    const a = attribute(s, [root(100, 1000)], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([100, 500, 700]);
    expect(a.rootOf.has(800)).toBe(false);
    expect(a.rootOf.has(900)).toBe(false);
  });

  it('活链没有上界：根的子进程、孙进程在根启动很久之后才创建，照样属于', () => {
    // 父进程就在快照里、活着，pid 不会被别人占用——不需要拿时间封顶（退出的根才需要）
    const s = snap(0, [row(100, 1, 1000), row(500, 100, 1000 + 10 * T), row(600, 500, 1000 + 20 * T)]);
    const a = attribute(s, [root(100, 1000)], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([100, 500, 600]);
  });

  it('O3 / O5 的窗口两端都含端点', () => {
    const o3 = root(100, 1000, { exitedAt: 1500 });
    expect(attribute(snap(0, [row(500, 100, 1000 - T)]), [o3], []).rootOf.get(500)).toBe(K(100, 1000));
    expect(attribute(snap(0, [row(500, 100, 1000 - T - 1)]), [o3], []).rootOf.size).toBe(0);
    expect(attribute(snap(0, [row(500, 100, 1500 + T)]), [o3], []).rootOf.get(500)).toBe(K(100, 1000));
    const o5 = root(100, 1000, { lastSeenAt: 4000 });
    expect(attribute(snap(0, [row(500, 100, 4000 + T)]), [o5], []).rootOf.get(500)).toBe(K(100, 1000));
  });

  it('O3 优先于 O5：退出已上报就只拿 exitedAt 当上界，lastSeenAt 不放宽也不收窄', () => {
    const childCount = (startMs: number, r: RootRecord) => attribute(snap(0, [row(500, 100, startMs)]), [r], []).rootOf.size;
    // 最后一次见到比退出时刻晚得多：不放宽
    expect(childCount(1500 + T + 1, root(100, 1000, { exitedAt: 1500, lastSeenAt: 9000 }))).toBe(0);
    // 最后一次见到比退出时刻早：不收窄
    expect(childCount(1500 + T, root(100, 1000, { exitedAt: 1500, lastSeenAt: 1100 }))).toBe(1);
  });

  it('根的 pid 被别的进程复用：那一行不是根，它的子进程也落在窗口之外', () => {
    const r = root(100, 1000, { exitedAt: 1500 });
    const a = attribute(snap(0, [row(100, 1, 9000), row(500, 100, 1200), row(600, 100, 9500)]), [r], []);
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
    const a = attribute(snap(9000, [row(700, 600, 2000), row(900, 700, 2500), row(901, 700, 2000 - T - 1)]), [r], seen);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([700, 900]);
    expect(a.rootOf.has(901)).toBe(false);
  });

  it('O4 先于父 pid 链：身份记录说属于哪个根就归哪个根，别的根的链不再认领它', () => {
    const seen = [obs(500, 100, 1200, 999, 1)];
    const a = attribute(snap(0, [row(100, 1, 1000), row(500, 100, 1200)]), [root(999, 1), root(100, 1000)], seen);
    expect(a.rootOf.get(500)).toBe(K(999, 1));
    expect(a.members.get(K(100, 1000))).toEqual([100]);
  });

  it('身份记录指向的根不在根列表里：仍按记录认——身份记录是凭身份找回进程的依据', () => {
    const seen = [obs(500, 100, 1200, 999, 1)];
    const a = attribute(snap(0, [row(500, 100, 1200)]), [root(100, 1000)], seen);
    expect(a.rootOf.get(500)).toBe(K(999, 1));
    expect(a.members.get(K(999, 1))).toEqual([500]);
  });

  it('链中间的进程启动时刻缺失：链在这里断掉，它下面的进程没有身份记录就不认', () => {
    const a = attribute(snap(0, [row(100, 1, 1000), row(500, 100, null), row(600, 500, 1300)]), [root(100, 1000)], []);
    expect(a.rootOf.get(100)).toBe(K(100, 1000));
    expect(a.rootOf.has(500)).toBe(false);
    expect(a.rootOf.has(600)).toBe(false);
  });

  it('两个根的规则同时命中同一行（pid 被复用、窗口重叠）：分不出归属就都不认，与根的排列次序无关', () => {
    // 根甲 pid 100 已退出并上报；pid 100 很快被根乙的 shell 占用——它的启动时刻还落在甲的 O1 容差里
    const jia = root(100, 1000, { exitedAt: 1050, streamSessionId: 's1' });
    const yi = root(100, 3000, { streamSessionId: 's2' });
    const s = snap(4000, [row(100, 1, 2999), row(500, 100, 3100), row(600, 500, 3200)]);
    for (const roots of [[jia, yi], [yi, jia]]) {
      const a = attribute(s, roots, []);
      expect(a.rootOf.size).toBe(0);
      expect(a.members.size).toBe(0);
    }
    // 只登记了乙时没有争议，整棵树都归乙——上面不认是因为有争议，不是这棵树本身认不出
    expect(attribute(s, [yi], []).members.get(K(100, 3000))?.sort()).toEqual([100, 500, 600]);
  });

  it('已退出的根的直接子进程窗口，撞上复用同一 pid 的活根的下界：落在重叠段的那一行不认，其余照常', () => {
    const jia = root(100, 1000, { exitedAt: 1500, streamSessionId: 's1' });
    const yi = root(100, 5000, { streamSessionId: 's2' });
    const s = snap(6000, [row(100, 1, 5005), row(500, 100, 3200), row(600, 100, 3600)]);
    const a = attribute(s, [jia, yi], []);
    expect(a.rootOf.get(100)).toBe(K(100, 5000));
    expect(a.rootOf.has(500)).toBe(false);
    expect(a.rootOf.get(600)).toBe(K(100, 5000));
    expect(a.members.has(K(100, 1000))).toBe(false);
  });

  it('根自己的那一行先于「它是别人的子进程」：嵌套的根各归各的，闭包不串', () => {
    // 根乙（pid 500）的父进程是根甲。生产里 shell 都由 runtime 子进程直接拉起、不会真的嵌套；
    // 但旧根的 pid 被复用成 runtime 子进程的 pid 时就是这副形状——这里锁的是认领的次序
    const s = snap(0, [row(100, 1, 1000), row(500, 100, 1100), row(600, 500, 1200)]);
    const a = attribute(s, [root(100, 1000), root(500, 1100, { streamSessionId: 's2' })], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([100]);
    expect(a.members.get(K(500, 1100))?.sort()).toEqual([500, 600]);
  });

  it('members 按 pid 升序，与快照的行序、根的排列无关；没认出成员的根不留条目', () => {
    const rows = [row(900, 100, 1300), row(500, 100, 1100), row(100, 1, 1000), row(200, 1, 1000), row(800, 200, 1100)];
    const a = attribute(snap(0, rows), [root(200, 1000), root(100, 1000), root(700, 1000, { exitedAt: 1500 })], []);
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
    const s = snap(0, [row(500, 100, 1100), row(600, 500, 1200), row(800, 200, 1100), row(900, 800, 1200), row(950, 1, 1300)]);
    const a = given({ [K(100, 1000)]: [500, 600], [K(200, 1000)]: [800, 900], [K(300, 1000)]: [950] });
    expect(pickKillTargets(a, s, [K(100, 1000), K(200, 1000)])).toEqual([500, 800]);
    expect(pickKillTargets(a, s, [])).toEqual([]);
    expect(pickKillTargets(a, s, [K(999, 1)])).toEqual([]);
  });

  it('并集跨键算：父进程在另一个键的闭包里，子进程也不单独选', () => {
    const s = snap(0, [row(500, 100, 1100), row(600, 500, 1200)]);
    const a = given({ [K(100, 1000)]: [500], [K(200, 1000)]: [600] });
    expect(pickKillTargets(a, s, [K(100, 1000)])).toEqual([500]);
    expect(pickKillTargets(a, s, [K(200, 1000)])).toEqual([600]);
    expect(pickKillTargets(a, s, [K(100, 1000), K(200, 1000)])).toEqual([500]);
  });

  it('自己的 ppid 指向自己的那一行不算「父进程在闭包里」', () => {
    expect(pickKillTargets(given({ [K(100, 1000)]: [500] }), snap(0, [row(500, 500, 1100)]), [K(100, 1000)])).toEqual([500]);
  });

  it('成员不在快照里就核不了父进程：不选（判不出就不杀）', () => {
    expect(pickKillTargets(given({ [K(100, 1000)]: [500, 600] }), snap(0, [row(600, 1, 1200)]), [K(100, 1000)])).toEqual([600]);
  });

  it('键重复时不重复选；结果按 pid 升序', () => {
    const s = snap(0, [row(900, 1, 1300), row(500, 1, 1100), row(700, 1, 1200)]);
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

  it('根的 pid 被别的进程占着不算活着：启动时刻对不上、或这一拍读不到启动时刻，都不刷 lastSeenAt', () => {
    const out = refresh(snap(9000, [row(100, 1, 9000)]), [root(100, 1000, { exitedAt: 1500, lastSeenAt: 4000 })], []);
    expect(out.roots[0]?.lastSeenAt).toBe(4000);
    const unreadable = refresh(snap(9000, [row(100, 1, null)]), [root(100, 1000, { lastSeenAt: 4000 })], []);
    expect(unreadable.roots[0]?.lastSeenAt).toBe(4000);
  });

  it('根的其它字段原样带回；根还在快照里就刷 lastSeenAt，哪怕退出已上报', () => {
    const r = root(100, 1000, { exitedAt: 1500, lastSeenAt: 4000, streamSessionId: 's7', kept: true });
    expect(refresh(snap(0, []), [r], []).roots).toEqual([r]);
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
    const out = refresh(snap(4000, [row(100, 1, 2999), row(500, 100, 3100)]), [root(100, 1000, { exitedAt: 1050 }), root(100, 3000, { streamSessionId: 's2' })], []);
    expect(out.observed).toEqual([]);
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
