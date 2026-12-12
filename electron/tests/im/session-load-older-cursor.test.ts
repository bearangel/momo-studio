// electron/tests/im/session-load-older-cursor.test.ts
//
// 翻页复合游标回归锁（时间线虚拟化 Task 3；spec 2026-12-13 §2.3 + 附录 A · C1/C3）。
//
// P1 挖出的数据侧缺陷（repo 层单点复现）：
//   - 旧形态 `WHERE created_at < ? ORDER BY created_at ASC LIMIT ?` 每批取
//     **全局最旧 N 条**——上滑翻页两批即断流（第一批 = 全局最旧，第二批更空）
//   - 严格 `created_at <` 会静默漏掉与边界行同毫秒、rowid 更小的行——生产
//     insertMessage 用 Date.now() 落盘，同毫秒成对行是常态；夹具逐行 +1ms
//     摊开时间戳恰好测不到这个洞，故本夹具**故意造同毫秒对**
//
// 锁的内容：
//   - 复合 WHERE (createdAt, rowId) 严格小于游标 + DESC 取窗口上沿再反转
//     （输出升序，与 listRecentMessagesBySession / 显示侧时序一致）
//   - 每批恰好是「窗口上方紧邻 N 条」（旧行为死亡锁：ASC+LIMIT 回归即红）
//   - 同毫秒边界行不断流不漏行（游标落在对内 rowid 较大者上，较小者必须到货）
//   - rowId 全链在场（SQLite 隐含列不在 SELECT * 里——repo 显式补列，
//     漏一处即 rowId undefined 静默漂移）
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertMessage, getMessage, listOlderMessages, type MessageRow } from '../../src/main/storage/messages/repo';

const tmpRoot = path.join(os.tmpdir(), `ap-load-older-cursor-${Date.now()}`);

const SESSION = 'ses-cursor';
const ROWS = 120;
const PAGE = 50;
const BASE_TS = 100000;
/** 同毫秒对行位（对内 createdAt 相同、rowid 不同——后者 = 对内第二行） */
const SAME_MS_PAIRS: Array<[number, number]> = [
  [60, 61],
  [100, 101],
];
/** 翻页循环防御上限（正常 3 批走完，实现回归时防死循环） */
const MAX_BATCHES = 5;

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/**
 * 行位 i 的 created_at：第 61 / 101 行位与前一行同毫秒（对内 rowid 更小者
 * 在前——按插入序种行即得，DESC 翻页先撞到 rowid 大者，旧严格 `created_at <`
 * 会静默漏掉同毫秒 rowid 更小的那行，正是附录 A · C1 裁定的洞）。
 */
const tsAt = (i: number): number => {
  if (i === 61 || i === 101) return BASE_TS + (i - 1) * 10;
  return BASE_TS + i * 10;
};

/** 种 120 行（display 0..119 按插入序）：created_at 单调不减 +10ms，两处同毫秒对 */
function seed(): MessageRow[] {
  const rows: MessageRow[] = [];
  for (let i = 0; i < ROWS; i++) {
    rows.push(
      insertMessage({
        id: `m-${i}`,
        sessionId: SESSION,
        sender: 'owner',
        eventType: 'm.room.message',
        body: `row-${i}`,
      }),
    );
  }
  // insertMessage 的 created_at 取 Date.now()——显式改写获得确定性时序
  const upd = getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?');
  for (let i = 0; i < ROWS; i++) upd.run(tsAt(i), `m-${i}`);
  // 改写后重读（返回行的 createdAt/rowId 与库内一致——用旧值组游标会偏航）
  return rows.map((r) => getMessage(r.id)!);
}

/** 顶层哨兵游标：复合序大于一切真实行（第一批 = 最新 N 条） */
const TOP_CURSOR = { createdAt: Number.MAX_SAFE_INTEGER, rowId: Number.MAX_SAFE_INTEGER };

/** renderer 游标推导同款（session.store.loadOlder 单源口径）：已载入行的复合最小 */
function cursorOf(rows: MessageRow[]): { createdAt: number; rowId: number } {
  return rows.reduce(
    (min, m) =>
      m.createdAt < min.createdAt || (m.createdAt === min.createdAt && m.rowId < min.rowId)
        ? m
        : min,
  );
}

/** 复合序比较：a < b → 负数（(createdAt, rowId) 字典序） */
function cmpComposite(
  a: { createdAt: number; rowId: number },
  b: { createdAt: number; rowId: number },
): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.rowId - b.rowId;
}

/** display [from, to]（含两端，from ≤ to）的 id 列表（升序） */
function rangeAsc(from: number, to: number): string[] {
  return Array.from({ length: to - from + 1 }, (_, k) => `m-${from + k}`);
}

/** 从顶层哨兵全量翻页（renderer 循环的 repo 层镜像），返回各批与累计行 */
function walkAll(): { batches: MessageRow[][]; loaded: MessageRow[] } {
  const loaded: MessageRow[] = [];
  const batches: MessageRow[][] = [];
  let cursor = TOP_CURSOR;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const batch = listOlderMessages(SESSION, cursor, PAGE);
    batches.push(batch);
    loaded.push(...batch);
    if (batch.length < PAGE) break; // 未满批 = 到底（hasMore=false 的 repo 口径）
    cursor = cursorOf(loaded);
  }
  return { batches, loaded };
}

describe('listOlderMessages 复合游标（P1 缺陷修复）', () => {
  it('旧行为死亡锁：顶层哨兵的第一批取「窗口上方紧邻 50 条」而非全局最旧 50 条', () => {
    seed();
    const batch = listOlderMessages(SESSION, TOP_CURSOR, PAGE);
    // 窗口上方紧邻 50 条 = display 70..119（升序输出；ASC+LIMIT 回归返回
    // m-0..m-49 → 断言即红）
    expect(batch.map((r) => r.id)).toEqual(rangeAsc(70, 119));
    // 死亡锁（brief ④）：第一批不含「全局最旧 30 条」的任何一行——120 行 / 页
    // 50 下第一批恒为最新 50 条，与最旧 30 条不相交（「除非它恰是窗口上沿」
    // 的例外只发生在末批，本断言只看第一批，无需豁免）
    const globalOldest30 = new Set(rangeAsc(0, 29));
    expect(batch.some((r) => globalOldest30.has(r.id))).toBe(false);
  });

  it('全量翻页：三批 50/50/20 恰好覆盖全部 120 行，批间复合序严格递减、批内升序、无重无漏', () => {
    seed();
    const { batches, loaded } = walkAll();
    expect(batches.map((b) => b.length)).toEqual([PAGE, PAGE, ROWS - 2 * PAGE]);
    // 每批恰好是「窗口上方紧邻 50 条」：批边界逐批核对（升序）
    expect(batches[0]!.map((r) => r.id)).toEqual(rangeAsc(70, 119));
    expect(batches[1]!.map((r) => r.id)).toEqual(rangeAsc(20, 69));
    expect(batches[2]!.map((r) => r.id)).toEqual(rangeAsc(0, 19));
    // 无重无漏：全部 120 行恰好各到一次
    expect(new Set(loaded.map((r) => r.id)).size).toBe(ROWS);
    expect(loaded.map((r) => r.id).sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)))).toEqual(
      rangeAsc(0, 119),
    );
    // 批内复合序升序
    for (const b of batches) {
      for (let k = 1; k < b.length; k++) {
        expect(cmpComposite(b[k - 1]!, b[k]!)).toBeLessThanOrEqual(0);
      }
    }
    // 批间复合序严格递减（上一批最小行 > 下一批最大行——断流 / 重叠都过不了）
    for (let i = 1; i < batches.length; i++) {
      const prevMin = batches[i - 1]![0]!;
      const curMax = batches[i]![batches[i]!.length - 1]!;
      expect(cmpComposite(prevMin, curMax)).toBeGreaterThan(0);
    }
  });

  it('同毫秒对两行同一批到达、不漏（对齐段：翻页全程不断流）', () => {
    seed();
    const { loaded } = walkAll();
    for (const [first, second] of SAME_MS_PAIRS) {
      const a = loaded.find((r) => r.id === `m-${first}`);
      const b = loaded.find((r) => r.id === `m-${second}`);
      expect(a).toBeDefined();
      expect(b).toBeDefined();
      // 对内同毫秒、rowid 不同（先插者更小）
      expect(a!.createdAt).toBe(b!.createdAt);
      expect(a!.rowId).toBeLessThan(b!.rowId);
      // 升序输出中相邻到达（同毫秒对是紧邻行，中间无其他行插队）
      const ia = loaded.findIndex((r) => r.id === a!.id);
      const ib = loaded.findIndex((r) => r.id === b!.id);
      expect(ib).toBe(ia + 1);
    }
  });

  it('C1 漏行锁：游标落在同毫秒对 rowid 较大者上，rowid 较小者必须出现在本批', () => {
    const rows = seed();
    for (const [first, second] of SAME_MS_PAIRS) {
      const later = rows.find((r) => r.id === `m-${second}`)!;
      // 旧严格 created_at < 在这里漏掉 m-first（同毫秒、rowid 更小）——永不达
      const batch = listOlderMessages(
        SESSION,
        { createdAt: later.createdAt, rowId: later.rowId },
        PAGE,
      );
      // 该行是游标正下方复合序紧邻的一行 → 落在升序批的末位
      const hit = batch.find((r) => r.id === `m-${first}`);
      expect(hit).toBeDefined();
      expect(batch[batch.length - 1]!.id).toBe(`m-${first}`);
      expect(hit!.createdAt).toBe(later.createdAt);
      expect(hit!.rowId).toBeLessThan(later.rowId);
    }
  });

  it('rowId 全链在场：每行 rowId 为正整数，且随插入序单调（rowToCamel 带 rowid 的锁）', () => {
    const rows = seed();
    for (const r of rows) {
      expect(Number.isInteger(r.rowId)).toBe(true);
      expect(r.rowId).toBeGreaterThan(0);
    }
    // 插入序 = rowid 递增（m-0 先插 → rowId 最小）
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i]!.rowId).toBeGreaterThan(rows[i - 1]!.rowId);
    }
    // 翻页返回行同样带 rowId
    const batch = listOlderMessages(SESSION, TOP_CURSOR, PAGE);
    for (const r of batch) expect(r.rowId).toBeGreaterThan(0);
  });

  it('会话隔离：他会话的行不进翻页窗口', () => {
    seed();
    insertMessage({
      id: 'm-other',
      sessionId: 'ses-other',
      sender: 'owner',
      eventType: 'm.room.message',
      body: 'other',
    });
    const batch = listOlderMessages(SESSION, TOP_CURSOR, PAGE);
    expect(batch.every((r) => r.sessionId === SESSION)).toBe(true);
    expect(batch.some((r) => r.id === 'm-other')).toBe(false);
  });
});
