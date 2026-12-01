// electron/tests/storage/event-buffer-failure.test.ts
//
// minor-2 回归锁：insertEventBatch 失败时 pending 必须保留（待重试）+
// logger.error 记录，onFlush 不触发。旧实现先 this.pending = [] 再 insert，
// DB 锁定 / 磁盘满时整批事件静默丢失。
//
// mock 边界：只 mock events-repo（可控失败）与 logger；被测单元 MessageEventBuffer 真实运行。
import { describe, it, expect, beforeEach, vi } from 'vitest';

const bufState = vi.hoisted(() => ({ failInsert: false }));

vi.mock('../../src/main/storage/messages/events-repo', () => ({
  nextSeqForMessage: vi.fn(() => 0),
  insertEventBatch: vi.fn((rows: Array<Record<string, unknown>>) => {
    if (bufState.failInsert) throw new Error('database is locked');
    return rows.map((r, i) => ({ id: `e-${i}`, createdAt: 0, ...r }));
  }),
}));

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { MessageEventBuffer } from '../../src/main/storage/messages/event-buffer';
import { insertEventBatch, nextSeqForMessage } from '../../src/main/storage/messages/events-repo';
import { logger } from '../../src/main/logger';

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
