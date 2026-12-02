// electron/src/main/storage/messages/event-buffer.ts
//
// 主进程 stream chunk 批量缓冲。runtime 子进程通过 IPC 把每个 chunk 推给主进程，
// 主进程聚批后单事务落盘 + 一次性推送给 renderer。
//
// 性能保障（实测）：
//   - better-sqlite3 + WAL，单事务批量 INSERT：~1μs/条
//   - 50ms 窗口 / 30 条阈值 → 用户感受延迟 < 50ms（人类感知下限）
//   - IPC 推送批量（session:message_event_batch）减少内核切换开销
//
// 单例由 A8 在 im:message_event 通道注册时创建；stream-relay 消费。
import type { MessageEventRow } from './events-repo';
import { insertEventBatch, nextSeqForMessage } from './events-repo';
import { logger } from '../../logger';

export interface BufferedEvent {
  messageId: string;
  seq: number;
  eventType: MessageEventRow['eventType'];
  payload: Record<string, unknown>;
}

export interface MessageEventBufferOpts {
  flushMs?: number;
  flushBatch?: number;
  /** flush 完成后回调（用于把 batch 推给 renderer） */
  onFlush?: (events: MessageEventRow[]) => void;
}

interface PendingItem {
  messageId: string;
  eventType: MessageEventRow['eventType'];
  payload: Record<string, unknown>;
}

const DEFAULT_FLUSH_MS = 50;
const DEFAULT_FLUSH_BATCH = 30;

export class MessageEventBuffer {
  private pending: PendingItem[] = [];
  private timer: NodeJS.Timeout | null = null;
  private readonly flushMs: number;
  private readonly flushBatch: number;
  private readonly onFlush?: (events: MessageEventRow[]) => void;
  private destroyed = false;

  constructor(opts: MessageEventBufferOpts = {}) {
    this.flushMs = opts.flushMs ?? DEFAULT_FLUSH_MS;
    this.flushBatch = opts.flushBatch ?? DEFAULT_FLUSH_BATCH;
    this.onFlush = opts.onFlush;
  }

  append(input: Omit<BufferedEvent, 'seq'> & Partial<Pick<BufferedEvent, 'seq'>>): void {
    if (this.destroyed) return;
    this.pending.push({ messageId: input.messageId, eventType: input.eventType, payload: input.payload });
    if (this.pending.length >= this.flushBatch) {
      this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.flushMs);
    }
  }

  // flush() 可能跑在 setTimeout 回调（append 起的 50ms 刷盘计时器）里——计时器
  // 路径上任何向外抛都是主进程未捕获异常（本仓无 uncaughtException 处理器），
  // 故下方两处外部边界（算 seq 的 DB 读取、落盘后的 onFlush 回调）各自兜底并留痕。
  //
  // 返回值（终审 I-1）：true = 本批已落盘（或本来就没有 pending，含已 destroy()
  // 的缓冲区——destroy() 已清空 pending）；false = 有 pending 保留待重试（算 seq
  // 失败与 insert 失败两个分支都返回 false）。仍然不向外抛。计时器路径（append
  // 的批量阈值 / 50ms 到点）忽略返回值——无人可消费它，失败已记 error、pending
  // 自会随下个窗口重试；同步路径上「先刷盘再读库 / 标终态」的调用方（stream-relay
  // 的 end / message_roll / segment_boundary）必须按返回值判定，否则会在缺了
  // pending 增量的事件表上聚合出截断正文。
  flush(): boolean {
    if (this.destroyed) return true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pending.length === 0) return true;

    // D5（spec 2026-10-31-ledger-storage-package §4.1）：同 message 连续
    // thinking_delta pending 游程合并为单行（delta 拼接全文）——逐 token 落行
    // 曾占 message_events 97.8%（4.3h 会话 186MB）。结构事件断游程、跨 message
    // 不合并、text_delta 不参与（已有 body 终态聚合先例，scope 仅 thinking）。
    // 读路径全部 seq-append 语义（三态等价契约锁，见 event-compaction.test.ts）。
    const coalesced: PendingItem[] = [];
    for (const item of this.pending) {
      const prev = coalesced[coalesced.length - 1];
      if (
        item.eventType === 'thinking_delta' &&
        prev?.messageId === item.messageId &&
        prev?.eventType === 'thinking_delta' &&
        typeof prev.payload.delta === 'string' &&
        typeof item.payload.delta === 'string'
      ) {
        prev.payload = { delta: prev.payload.delta + item.payload.delta };
        continue;
      }
      coalesced.push({ messageId: item.messageId, eventType: item.eventType, payload: item.payload });
    }

    // 为每条 pending 算 seq（按 message 维度）
    let rows: Array<Omit<MessageEventRow, 'id' | 'createdAt'>>;
    try {
      const seqCache = new Map<string, number>();
      rows = coalesced.map((item) => {
        const seq = seqCache.get(item.messageId) ?? nextSeqForMessage(item.messageId);
        seqCache.set(item.messageId, seq + 1);
        return { messageId: item.messageId, seq, eventType: item.eventType, payload: item.payload };
      });
    } catch (err) {
      // 算 seq 失败（DB 关闭 / 表缺失 / 锁定）不向外抛——pending 保留待下个
      // 窗口 / 下次 append 重试（与下方 insert 失败分支同语义），不重设计时器。
      // 返回 false：「有 pending 保留」的信号，供同步调用方判定。
      logger.error('MessageEventBuffer 计算 seq 失败（pending 保留待重试）', {
        batchSize: coalesced.length,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    // onFlush 必须收到带真实唯一 id 的行（与 DB 落盘行同源）——此前传 id:'buffered'
    // 占位符，renderer 按 id 去重会把第一批之后的全部实时事件误杀（P0-5：
    // 实时只剩"流式中"状态条，内容全部丢失，重启拉 DB 才完整）。
    let inserted: MessageEventRow[];
    try {
      inserted = insertEventBatch(rows);
    } catch (err) {
      // minor-2：落库失败保留 pending（下个窗口 / 下次 append 触发重试）——
      // 旧实现先清空再 insert，DB 锁定 / 磁盘满时整批事件直接丢失。
      // seq 已按 nextSeqForMessage 预分配，重试时会按当时的表内最大 seq
      // 重新计算（失败的 insert 未持久化，不会产生 seq 冲突）。
      // 返回 false：「有 pending 保留」的信号，供同步调用方判定。
      logger.error('MessageEventBuffer 批量落库失败（pending 保留待重试）', {
        batchSize: rows.length,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    this.pending = [];
    if (this.onFlush) {
      try {
        this.onFlush(inserted);
      } catch (err) {
        // 事件已落盘（pending 已清），通知失败只留痕不回滚、不向外抛。
        logger.error('MessageEventBuffer 刷盘后通知失败（事件已落盘）', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return true;
  }

  pendingCount(): number {
    return this.pending.length;
  }

  destroy(): void {
    this.destroyed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = [];
  }
}