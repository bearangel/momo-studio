// electron/tests/storage/event-buffer-failure.test.ts
//
// minor-2 回归锁：insertEventBatch 失败时 pending 必须保留（待重试）+
// logger.error 记录，onFlush 不触发。旧实现先 this.pending = [] 再 insert，
// DB 锁定 / 磁盘满时整批事件静默丢失。
//
// 外键自愈（设计 2026-12-19-workspace-delete-teardown 附录 B · R1）：落盘遇**外键**失败
// （整批事务因某条事件挂的消息行已被删而回滚）时，核对 pending 的消息行、剪掉已不在的、
// 重试一轮；其余失败维持「保留 pending 重试」。真实库上的自愈见
// tests/storage/event-buffer-fk-selfheal.test.ts，本文件只锁分支与边界。
//
// mock 边界：只 mock events-repo（可控失败）、messages/repo 的 listExistingMessageIds
// （自愈时核对消息行的那一次读）与 logger；被测单元 MessageEventBuffer 真实运行。
import { describe, it, expect, beforeEach, vi } from 'vitest';

const bufState = vi.hoisted(() => ({ failInsert: false }));

/**
 * 库里仍然存在的消息 id。listExistingMessageIds 的默认假件按它过滤入参（同真实语义：只回
 * 还在的）；个别用例用 mockImplementation 改写探测结果，beforeEach 经 defaultImpl 复位。
 * （不用排队式的 mockImplementationOnce 表达「不该发生的第二次调用」——没被消费的那一次
 * 会漏进下一条用例：vi.clearAllMocks 只清调用记录、不清 once 队列。）
 */
const probe = vi.hoisted(() => {
  const existing = new Set<string>();
  return {
    existing,
    defaultImpl: (ids: readonly string[]): Set<string> => new Set(ids.filter((id) => existing.has(id))),
  };
});

vi.mock('../../src/main/storage/messages/events-repo', () => ({
  nextSeqForMessage: vi.fn(() => 0),
  insertEventBatch: vi.fn((rows: Array<Record<string, unknown>>) => {
    if (bufState.failInsert) throw new Error('database is locked');
    return rows.map((r, i) => ({ id: `e-${i}`, createdAt: 0, ...r }));
  }),
}));

vi.mock('../../src/main/storage/messages/repo', () => ({
  listExistingMessageIds: vi.fn(probe.defaultImpl),
}));

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { MessageEventBuffer } from '../../src/main/storage/messages/event-buffer';
import { insertEventBatch, nextSeqForMessage } from '../../src/main/storage/messages/events-repo';
import { listExistingMessageIds } from '../../src/main/storage/messages/repo';
import { logger } from '../../src/main/logger';

/**
 * better-sqlite3 外键失败的错误形状（SqliteError：Error 实例 + `code` 属性）——
 * 形状由 tests/storage/event-buffer-fk-selfheal.test.ts 在真实库上钉住。
 */
function foreignKeyError(): Error & { code: string } {
  return Object.assign(new Error('FOREIGN KEY constraint failed'), {
    code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
  });
}

describe('MessageEventBuffer 落库失败保留 pending（minor-2）', () => {
  beforeEach(() => {
    bufState.failInsert = false;
    vi.clearAllMocks();
  });

  it('insertEventBatch 抛错 → pending 保留 + 返回 false + logger.error + onFlush 不触发', () => {
    bufState.failInsert = true;
    const onFlush = vi.fn();
    const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });

    buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'a' } });
    // 修复波复审：insert 失败分支的返回值也要锁（false = 有 pending 保留待重试）
    expect(buf.flush()).toBe(false);

    expect(buf.pendingCount()).toBe(1); // 关键断言：失败不清空
    expect(logger.error).toHaveBeenCalledWith(
      'MessageEventBuffer 批量落库失败（pending 保留待重试）',
      expect.objectContaining({ batchSize: 1, error: 'database is locked' }),
    );
    expect(onFlush).not.toHaveBeenCalled();
    buf.destroy();
  });

  it('失败后恢复 → 同一批事件重试成功落库（不丢失）', () => {
    const onFlush = vi.fn();
    const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });

    buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'a' } });
    bufState.failInsert = true;
    // 修复波复审：失败那次返回 false（insert 失败分支的返回值锁）
    expect(buf.flush()).toBe(false);
    expect(buf.pendingCount()).toBe(1);

    // 故障恢复后再次 flush——保留的 pending 应完整落库
    bufState.failInsert = false;
    buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'b' } });
    buf.flush();

    expect(buf.pendingCount()).toBe(0);
    expect(onFlush).toHaveBeenCalledOnce();
    const flushed = onFlush.mock.calls[0]![0] as Array<{ eventType: string }>;
    expect(flushed).toHaveLength(2); // 失败批次 + 新增的一条都在
    expect(insertEventBatch).toHaveBeenCalledTimes(2);
    buf.destroy();
  });

  it('nextSeqForMessage 抛错（同步 flush）→ 不向外抛、pending 保留、返回 false、logger.error、onFlush 不触发', () => {
    const onFlush = vi.fn();
    const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
    buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'a' } });
    vi.mocked(nextSeqForMessage).mockImplementationOnce(() => { throw new Error('no such table: message_events'); });
    let flushed: boolean | undefined;
    expect(() => { flushed = buf.flush(); }).not.toThrow();
    // 终审 I-1：false = 有 pending 保留待重试——「先刷盘再读库」的同步调用方按它判定
    expect(flushed).toBe(false);
    expect(buf.pendingCount()).toBe(1);
    expect(logger.error).toHaveBeenCalledWith('MessageEventBuffer 计算 seq 失败（pending 保留待重试）', expect.objectContaining({ batchSize: 1, error: 'no such table: message_events' }));
    expect(onFlush).not.toHaveBeenCalled();
    buf.destroy();
  });

  it('onFlush 抛错 → 不向外抛、返回 true（事件已落盘）、logger.error、pending 已清空', () => {
    const onFlush = vi.fn(() => { throw new Error('win destroyed'); });
    const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
    buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'a' } });
    let flushed: boolean | undefined;
    expect(() => { flushed = buf.flush(); }).not.toThrow();
    // 通知失败不回滚落盘事实：本批已落库 = true（同步调用方可安全读库 / 标终态）
    expect(flushed).toBe(true);
    expect(buf.pendingCount()).toBe(0);
    expect(logger.error).toHaveBeenCalledWith('MessageEventBuffer 刷盘后通知失败（事件已落盘）', expect.objectContaining({ error: 'win destroyed' }));
    buf.destroy();
  });

  it('计时器路径：append 后到点自动 flush，nextSeqForMessage 抛错 → 无未捕获异常、pending 保留', () => {
    vi.useFakeTimers();
    try {
      const onFlush = vi.fn();
      const buf = new MessageEventBuffer({ flushMs: 50, onFlush });
      buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'a' } });
      // 持续抛错（mockImplementationOnce 会被计时器那次 flush 消费掉，测不到后续）
      vi.mocked(nextSeqForMessage).mockImplementation(() => { throw new Error('no such table: message_events'); });
      expect(() => vi.advanceTimersByTime(60)).not.toThrow();
      expect(buf.pendingCount()).toBe(1);
      expect(onFlush).not.toHaveBeenCalled();
      // 计时器路径忽略 flush() 返回值（无人可消费）；手动补一次直接验证返回语义：
      // pending 仍在 → false（终审 I-1 的返回值契约在计时器失败后依然成立）
      expect(buf.flush()).toBe(false);
      buf.destroy();
    } finally {
      vi.useRealTimers();
      vi.mocked(nextSeqForMessage).mockReset();
    }
  });

  it('算 seq 失败后 pending 保留，恢复后同一批事件重试成功', () => {
    const onFlush = vi.fn();
    const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
    buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'a' } });
    vi.mocked(nextSeqForMessage).mockImplementationOnce(() => { throw new Error('db closed'); });
    expect(buf.flush()).toBe(false);
    expect(buf.pendingCount()).toBe(1);
    // 与 insert 失败重试用例同档：失败那次根本没走到落库
    expect(insertEventBatch).not.toHaveBeenCalled();
    vi.mocked(nextSeqForMessage).mockImplementation(() => 0); // 恢复
    buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'b' } });
    expect(buf.flush()).toBe(true);
    expect(buf.pendingCount()).toBe(0);
    expect(onFlush).toHaveBeenCalledTimes(1);
    // 重试那批内容正确：失败批与新批同保（messageId / eventType 逐条核对）
    const rows = vi.mocked(insertEventBatch).mock.calls[0]![0] as Array<{ messageId: string; eventType: string }>;
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.messageId === 'm1' && r.eventType === 'text_delta')).toBe(true);
    buf.destroy();
  });
});

// === 外键自愈（设计 2026-12-19-workspace-delete-teardown 附录 B · R1）===
//
// 一次落盘是整批一个事务：只要有一条事件挂的消息行已被删，外键就让整批回滚——不剪的话
// 每个窗口都同样失败，全应用的事件都落不了盘。自愈只在外键失败时触发、只重试一轮；
// 非外键失败（库锁定 / 磁盘满）与自愈不成时的语义同 minor-2：pending 保留待重试。

describe('MessageEventBuffer 外键自愈：落盘遇外键失败剪掉已删消息的事件', () => {
  beforeEach(() => {
    bufState.failInsert = false;
    probe.existing.clear();
    vi.clearAllMocks();
    vi.mocked(listExistingMessageIds).mockImplementation(probe.defaultImpl);
  });

  /** 追加 m1 / m2 各一条事件，并让第一次落盘抛 err（默认外键错误） */
  function seedWithForeignKeyFailure(buf: MessageEventBuffer, err: Error = foreignKeyError()): void {
    buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'a' } });
    buf.append({ messageId: 'm2', eventType: 'text_delta', payload: { delta: 'b' } });
    vi.mocked(insertEventBatch).mockImplementationOnce(() => {
      throw err;
    });
  }

  it('落盘遇外键失败 → 剪掉已不在消息的事件（info 留痕），其余重试落盘成功', () => {
    const onFlush = vi.fn<(events: Array<{ messageId: string }>) => void>();
    const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
    probe.existing.add('m2');
    seedWithForeignKeyFailure(buf);

    expect(buf.flush()).toBe(true);

    expect(buf.pendingCount()).toBe(0);
    // 核对的是 pending 里出现过的消息 id；info 留痕带条数
    expect(listExistingMessageIds).toHaveBeenCalledOnce();
    expect(listExistingMessageIds).toHaveBeenCalledWith(['m1', 'm2']);
    expect(logger.info).toHaveBeenCalledWith('MessageEventBuffer 丢弃已删消息的事件', { dropped: 1 });
    // 只重试一轮，重试那一轮只剩 m2 的事件；推送同样只收到 m2
    expect(insertEventBatch).toHaveBeenCalledTimes(2);
    const retried = vi.mocked(insertEventBatch).mock.calls[1]![0];
    expect(retried.map((r) => r.messageId)).toEqual(['m2']);
    expect(onFlush).toHaveBeenCalledOnce();
    expect(onFlush.mock.calls[0]![0].map((e) => e.messageId)).toEqual(['m2']);
    // 自愈成功不是失败：既有的 error 分支不走
    expect(logger.error).not.toHaveBeenCalled();
    buf.destroy();
  });

  it.each([
    ['带 code 的 SqliteError 形状', foreignKeyError()],
    ['只有报错文案、没有 code', new Error('FOREIGN KEY constraint failed')],
    ['带 code、文案不同', Object.assign(new Error('constraint failed'), { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })],
  ])('外键错误的识别形态「%s」触发自愈', (_label, err) => {
    const onFlush = vi.fn<(events: Array<{ messageId: string }>) => void>();
    const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
    probe.existing.add('m2');
    seedWithForeignKeyFailure(buf, err);

    expect(buf.flush()).toBe(true);
    expect(buf.pendingCount()).toBe(0);
    expect(onFlush.mock.calls[0]![0].map((e) => e.messageId)).toEqual(['m2']);
    buf.destroy();
  });

  it('非外键失败不触发自愈：不核对消息行、无 info 留痕，pending 保留重试（既有语义不变）', () => {
    const onFlush = vi.fn<(events: Array<{ messageId: string }>) => void>();
    const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
    // 即便 m1 在库里已不在，非外键失败也不去核对——库锁定 / 磁盘满时事件一条不丢
    probe.existing.add('m2');
    buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'a' } });
    bufState.failInsert = true;

    expect(buf.flush()).toBe(false);

    expect(buf.pendingCount()).toBe(1);
    expect(insertEventBatch).toHaveBeenCalledTimes(1);
    expect(listExistingMessageIds).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      'MessageEventBuffer 批量落库失败（pending 保留待重试）',
      expect.objectContaining({ batchSize: 1, error: 'database is locked' }),
    );
    expect(onFlush).not.toHaveBeenCalled();
    buf.destroy();
  });

  it('外键失败但 pending 的消息行都还在（剪无可剪）→ 不重试，按既有分支保留 pending', () => {
    const onFlush = vi.fn<(events: Array<{ messageId: string }>) => void>();
    const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
    for (const id of ['m1', 'm2']) probe.existing.add(id);
    seedWithForeignKeyFailure(buf);

    expect(buf.flush()).toBe(false);

    expect(buf.pendingCount()).toBe(2);
    expect(insertEventBatch).toHaveBeenCalledTimes(1);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      'MessageEventBuffer 批量落库失败（pending 保留待重试）',
      expect.objectContaining({ batchSize: 2, error: 'FOREIGN KEY constraint failed' }),
    );
    expect(onFlush).not.toHaveBeenCalled();
    buf.destroy();
  });

  it('自愈时核对消息行本身失败 → 不重试、pending 保留，错误留痕是原始的外键错误', () => {
    const onFlush = vi.fn<(events: Array<{ messageId: string }>) => void>();
    const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
    seedWithForeignKeyFailure(buf);
    vi.mocked(listExistingMessageIds).mockImplementationOnce(() => {
      throw new Error('database is locked');
    });

    expect(buf.flush()).toBe(false);

    expect(buf.pendingCount()).toBe(2);
    expect(insertEventBatch).toHaveBeenCalledTimes(1);
    expect(logger.info).not.toHaveBeenCalled();
    // 核对失败自己留一条 warn；既有的 error 分支记的是原始的外键错误
    expect(logger.warn).toHaveBeenCalledWith(
      'MessageEventBuffer 核对已删消息失败（pending 保留待重试）',
      expect.objectContaining({ error: 'database is locked' }),
    );
    expect(logger.error).toHaveBeenCalledWith(
      'MessageEventBuffer 批量落库失败（pending 保留待重试）',
      expect.objectContaining({ batchSize: 2, error: 'FOREIGN KEY constraint failed' }),
    );
    expect(onFlush).not.toHaveBeenCalled();
    buf.destroy();
  });

  it('只重试一次：重试那一轮再遇外键失败不再自愈，按保留 pending 收口（核对只做一次）', () => {
    const onFlush = vi.fn<(events: Array<{ messageId: string }>) => void>();
    const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
    seedWithForeignKeyFailure(buf);
    vi.mocked(insertEventBatch).mockImplementationOnce(() => {
      throw foreignKeyError();
    });
    // 探测按调用次数答：第一次 m1 已不在；第二次（不该发生）答 m2 也不在了——真发生了
    // 就会把 m2 也剪掉，下面的 pendingCount / 调用次数断言会红
    let probeCalls = 0;
    vi.mocked(listExistingMessageIds).mockImplementation(() => {
      probeCalls += 1;
      return probeCalls === 1 ? new Set(['m2']) : new Set();
    });

    expect(buf.flush()).toBe(false);

    expect(buf.pendingCount()).toBe(1);
    expect(insertEventBatch).toHaveBeenCalledTimes(2);
    expect(listExistingMessageIds).toHaveBeenCalledOnce();
    expect(logger.info).toHaveBeenCalledWith('MessageEventBuffer 丢弃已删消息的事件', { dropped: 1 });
    expect(logger.error).toHaveBeenCalledWith(
      'MessageEventBuffer 批量落库失败（pending 保留待重试）',
      expect.objectContaining({ batchSize: 1, error: 'FOREIGN KEY constraint failed' }),
    );
    expect(onFlush).not.toHaveBeenCalled();
    buf.destroy();
  });

  it('剪掉之后重试仍失败 → 回到保留 pending：只留重试那一轮的事件，故障恢复后落盘', () => {
    const onFlush = vi.fn<(events: Array<{ messageId: string }>) => void>();
    const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
    probe.existing.add('m2');
    seedWithForeignKeyFailure(buf);
    vi.mocked(insertEventBatch).mockImplementationOnce(() => {
      throw new Error('database is locked');
    });

    expect(buf.flush()).toBe(false);

    // m1 已剪掉，pending 里只剩 m2；自愈留痕已记，失败按重试那一轮的批量记 error
    expect(buf.pendingCount()).toBe(1);
    expect(insertEventBatch).toHaveBeenCalledTimes(2);
    expect(logger.info).toHaveBeenCalledWith('MessageEventBuffer 丢弃已删消息的事件', { dropped: 1 });
    expect(logger.error).toHaveBeenCalledWith(
      'MessageEventBuffer 批量落库失败（pending 保留待重试）',
      expect.objectContaining({ batchSize: 1, error: 'database is locked' }),
    );
    expect(onFlush).not.toHaveBeenCalled();

    buf.flush();
    expect(buf.pendingCount()).toBe(0);
    expect(onFlush.mock.calls[0]![0].map((e) => e.messageId)).toEqual(['m2']);
    buf.destroy();
  });
});
