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
//
// 外键自愈（设计 2026-12-19-workspace-delete-teardown 附录 B · R1）：一次落盘是整批一个
// 事务，只要有一条事件挂的消息行已被删（解散会话 / 删除工作空间），外键就让整批回滚——
// 不剪的话每个窗口都同样失败，此后全应用的事件都落不了盘。flush 遇外键失败时核对
// pending 的消息行、剪掉已不在的、重试一轮；其余失败维持「保留 pending 重试」。
import type { MessageEventRow } from './events-repo';
import { insertEventBatch, nextSeqForMessage } from './events-repo';
import { listExistingMessageIds } from './repo';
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

/**
 * 落盘失败是否为外键约束失败——事件挂的消息行已被删。better-sqlite3 的 SqliteError 带
 * `code`（'SQLITE_CONSTRAINT_FOREIGNKEY'）；另按报错文案识别（两个特征任一命中）。
 */
function isForeignKeyError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  return (
    code === 'SQLITE_CONSTRAINT_FOREIGNKEY' ||
    (typeof message === 'string' && message.includes('FOREIGN KEY constraint failed'))
  );
}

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
  //
  // 外键自愈（设计 2026-12-19-workspace-delete-teardown 附录 B · R1）：整批一个事务，
  // 只要有一条事件挂的消息行已被删，外键就让整批回滚——不剪的话每个窗口都同样失败，
  // 全应用的事件都落不了盘。第一轮落盘遇外键失败时核对 pending 的消息行、剪掉已不在
  // 的、再重试一轮；仍失败、剪无可剪或核对不成，回到「保留 pending 待重试」。
  flush(): boolean {
    if (this.destroyed) return true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const first = this.writePending(true);
    return first === 'retry' ? this.writePending(false) === 'flushed' : first === 'flushed';
  }

  /**
   * 把 pending 落盘一轮（flush 的本体，自愈后由 flush 再调一轮）。
   * `healForeignKey` 为真时，落盘遇外键失败先自愈——剪掉了事件返回 'retry'，那一轮
   * 重试不再自愈（只重试一次）。
   * 'flushed' = 本批已落盘（或本来就没有 pending）；'kept' = 有 pending 保留待重试。
   */
  private writePending(healForeignKey: boolean): 'flushed' | 'kept' | 'retry' {
    if (this.pending.length === 0) return 'flushed';

    // D5（spec 2026-10-31-ledger-storage-package §4.1）：同 message 连续
    // thinking_delta pending 游程合并为单行（delta 拼接全文）——逐 token 落行
    // 曾占 message_events 97.8%（4.3h 会话 186MB）。结构事件断游程、跨 message
    // 不合并、text_delta 不参与（已有 body 终态聚合先例，scope 仅 thinking）。
    // 远端镜像事件（payload.mirror === true）不参与合并：每条镜像事件都带对端
    // remoteSeq，合并会把两条对端事件压成一条、丢掉 mirror / remoteSeq。
    // 读路径全部 seq-append 语义（三态等价契约锁，见 event-compaction.test.ts）。
    const coalesced: PendingItem[] = [];
    for (const item of this.pending) {
      const prev = coalesced[coalesced.length - 1];
      if (
        item.eventType === 'thinking_delta' &&
        prev?.messageId === item.messageId &&
        prev?.eventType === 'thinking_delta' &&
        prev.payload.mirror !== true &&
        item.payload.mirror !== true &&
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
      // 返回 'kept'（flush 对外即 false）：「有 pending 保留」的信号，供同步调用方判定。
      logger.error('MessageEventBuffer 计算 seq 失败（pending 保留待重试）', {
        batchSize: coalesced.length,
        error: err instanceof Error ? err.message : String(err),
      });
      return 'kept';
    }
    // onFlush 必须收到带真实唯一 id 的行（与 DB 落盘行同源）——此前传 id:'buffered'
    // 占位符，renderer 按 id 去重会把第一批之后的全部实时事件误杀（P0-5：
    // 实时只剩"流式中"状态条，内容全部丢失，重启拉 DB 才完整）。
    let inserted: MessageEventRow[];
    try {
      inserted = insertEventBatch(rows);
    } catch (err) {
      // 外键自愈：只在第一轮、只认外键失败。剪掉了事件才重试——剪无可剪说明外键
      // 失败另有原因，重试只会同样失败；核对读库本身失败（库锁定 / 已关闭）也不重试。
      if (healForeignKey && isForeignKeyError(err)) {
        let dropped: number;
        try {
          dropped = this.dropEventsOfDeletedMessages();
        } catch (probeErr) {
          logger.warn('MessageEventBuffer 核对已删消息失败（pending 保留待重试）', {
            error: probeErr instanceof Error ? probeErr.message : String(probeErr),
          });
          dropped = 0;
        }
        if (dropped > 0) {
          logger.info('MessageEventBuffer 丢弃已删消息的事件', { dropped });
          return 'retry';
        }
      }
      // minor-2：落库失败保留 pending（下个窗口 / 下次 append 触发重试）——
      // 旧实现先清空再 insert，DB 锁定 / 磁盘满时整批事件直接丢失。
      // seq 已按 nextSeqForMessage 预分配，重试时会按当时的表内最大 seq
      // 重新计算（失败的 insert 未持久化，不会产生 seq 冲突）。
      // 返回 'kept'：「有 pending 保留」的信号，供同步调用方判定。
      logger.error('MessageEventBuffer 批量落库失败（pending 保留待重试）', {
        batchSize: rows.length,
        error: err instanceof Error ? err.message : String(err),
      });
      return 'kept';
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
    return 'flushed';
  }

  /**
   * 外键自愈的一步：核对 pending 里各消息行是否还在，丢弃已不在的消息的事件。
   * 返回丢弃条数（0 = 消息行都还在，外键失败另有原因，调用方不重试）。
   * 核对读库失败时向外抛，由调用方按「保留 pending」收口。
   */
  private dropEventsOfDeletedMessages(): number {
    const messageIds = new Set<string>();
    for (const item of this.pending) messageIds.add(item.messageId);
    const existing = listExistingMessageIds([...messageIds]);
    const deleted = new Set([...messageIds].filter((id) => !existing.has(id)));
    return this.dropPendingForMessages(deleted);
  }

  /**
   * 丢弃 pending 里属于给定消息的事件，返回丢弃条数。
   * 两个调用方：flush 的外键自愈（消息行已被删，见 flush）；中继的整理入口
   * （解散会话 / 删除工作空间在事务提交后调用——兜住打墓碑之前已在 pending 里的残留）。
   * 不动计时器：剩余 pending 到点 / 下次 append 照常冲刷。
   */
  dropPendingForMessages(messageIds: ReadonlySet<string>): number {
    if (messageIds.size === 0 || this.pending.length === 0) return 0;
    const before = this.pending.length;
    this.pending = this.pending.filter((item) => !messageIds.has(item.messageId));
    return before - this.pending.length;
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