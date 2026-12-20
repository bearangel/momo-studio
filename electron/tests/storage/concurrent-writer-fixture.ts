// electron/tests/storage/concurrent-writer-fixture.ts
//
// 「另一个进程在慢操作期间提交了一笔写入」的夹具——定点回归验收 D1（2026-12-20）的回归锁共用
// （记忆仓库的删除 / 更新、拆除工作空间、解散会话）。
//
// 真实缺陷（设计附录 C10 的 D1 补记）：这些写事务此前是 deferred——事务里第一条语句是读（索引条目核对、
// 读记忆行、读会话 id），SQLite 由此定下读快照；读与第一条写语句之间夹着逐行 jieba 分词（新孵的 runtime
// 子进程里是词典冷加载，约 70ms）；其间主进程按 50ms 节奏批落盘本回合的流式事件、提交了 → 这边想升级成
// 写事务时读快照已过期，SQLite 立刻拒绝（SQLITE_BUSY_SNAPSHOT，报 database is locked，忙等处理器不介入）。
// 修复：写事务一开始就拿写锁（BEGIN IMMEDIATE）。
//
// 保真度（momo-test-rules）：第二个连接是同一库文件上的另一个**真实** better-sqlite3 连接——扮演主进程或
// 别的 runtime 子进程，不是 mock；只把 tokenizeForIndex 换成「先让第二个连接提交一笔无关写入、再调原实现」，
// 把真实缺陷里「慢操作期间别的进程提交」这件事确定性地放进读与写之间的窗口。无关写入落在 kv_store 的一把
// 探针键上（与记忆、会话、工作空间的任何表都无关，不影响各处按归属键做的残留扫描）。
import Database from 'better-sqlite3';
import { vi } from 'vitest';
import { getDb } from '../../src/main/storage/db';
import * as tokenizeModule from '../../src/main/storage/memories/tokenize';

/** 探针键：第二个连接在慢操作期间写的就是这一行 */
export const CONCURRENT_WRITER_PROBE_KEY = 'concurrent-writer-fixture-probe';

/** 第二个连接的单次写入结果：committed = 提交成功（说明本事务此刻没拿着写锁）；blocked = 被写锁挡住 */
export type ConcurrentWriteOutcome = 'committed' | 'blocked';

export interface ConcurrentWriter {
  /** 慢操作期间第二个连接每次尝试写入的结果，按时间顺序；空数组 = 分词器一次都没被调到（用例空转） */
  readonly outcomes: ConcurrentWriteOutcome[];
  /** 事务之后把被写锁挡住的那笔写入重试一遍（已经提交过则是同值覆盖，空操作） */
  retry(): void;
  /** 探针行的条数——「那笔写入没有被吞」= 1 */
  probeCount(): number;
  /** 关掉第二个连接 */
  close(): void;
}

/**
 * 装上夹具：开第二个连接（忙等只给 40ms——被写锁挡住时很快报 SQLITE_BUSY，不让用例卡 5 秒），
 * 把 tokenizeForIndex 换成「先经第二个连接写探针、再调原实现」。夹具（记忆等）要在装夹具**之前**写入——
 * 替身装上后每一次分词都会触发一次探针写入。调用方在用例里 close()；分词器替身由各测试文件既有的
 * afterEach（vi.restoreAllMocks）还原。
 */
export function installConcurrentWriter(): ConcurrentWriter {
  const other = new Database(getDb().name, { timeout: 40 });
  other.prepare('DELETE FROM kv_store WHERE key = ?').run(CONCURRENT_WRITER_PROBE_KEY);
  const insertProbe = other.prepare(
    `INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, 'written-during-slow-op', datetime('now'))`,
  );
  const original = tokenizeModule.tokenizeForIndex;
  const outcomes: ConcurrentWriteOutcome[] = [];
  const write = (): ConcurrentWriteOutcome => {
    try {
      insertProbe.run(CONCURRENT_WRITER_PROBE_KEY);
      return 'committed';
    } catch (err) {
      // SQLITE_BUSY：被另一个连接（本用例里就是被测事务）持有的写锁挡住，忙等超时
      if ((err as { code?: string }).code !== 'SQLITE_BUSY') throw err;
      return 'blocked';
    }
  };
  vi.spyOn(tokenizeModule, 'tokenizeForIndex').mockImplementation((text: string) => {
    outcomes.push(write());
    return original(text);
  });
  return {
    outcomes,
    retry: () => {
      write();
    },
    probeCount: () =>
      (other.prepare('SELECT COUNT(*) AS n FROM kv_store WHERE key = ?').get(CONCURRENT_WRITER_PROBE_KEY) as { n: number }).n,
    close: () => {
      other.close();
    },
  };
}
