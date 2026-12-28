// electron/src/main/im/events-pruning.ts
//
// session:getMessages / session:loadOlder 的事件裁剪（2026-09-25 工作空间切换
// 卡顿修复——真机剖析定位：全量 eventsByMessage 的 N+1 查询 + 逐行 JSON.parse +
// 全量 IPC clone 令主进程事件循环阻塞 1-3s，所有 IPC 停摆）。
//
// 裁剪规则（契约两端同改，回归锁 tests/im/events-pruning.test.ts）：
//   1. 最近 fullRecentCount（缺省 30）条消息 → 全量事件（流式候选 + 即时上下文）
//   2. 最近窗口内单消息事件数 > perMessageCap（缺省 2000）→ 降级压缩快照
//      （防病理巨型消息：实测重会话单条 1.5 万事件，K 窗口按条数圈不住事件量）
//   3. 其余消息 → 压缩快照（C 方案，2026-09-25 显示一致性根治）：终态写时把
//      事件流压缩（连续 thinking/text delta 游程合并、结构事件保留，交错顺序
//      保真）落 message_compact_events——thinking/正文/工具卡全量在场，正文
//      无需 body 回退、thinking 无需异步补拉；缺失快照就地回填（分片让出
//      事件循环，首访一次付出永久受益；boot 另有后台全量回填）
//   4. 终态消息 thinking / tool_call_result wire 截断（2026-10-14 第二刀：
//      thinking 预算 2000 字符 + marker；tool 结果每条 800 字符 + payload 内嵌
//      truncated 标志——展开均走按需拉取，见 event-projection.ts 契约注释）
//   5. 零事件消息省略 key（renderer 静态气泡渲染 body）
//   6. 投影后为空的消息同样省略 key（2026-12-27 验收缺陷 D3）：登记会话的 owner / system
//      直落行只有一条 direct_body——它只服务于远端通道，出口投影会剔除（带着它回去，
//      renderer 会给这些行建流、渲染成空气泡 +「处理中」）；剔除后为空就按「零事件消息」
//      的同一出口省略 key，契约只留一条
//
// 压缩事件直接喂 renderer 既有 aggregateEvents——聚合等价性由
// tests/storage/event-compaction.test.ts 契约锁（全量 ≡ 压缩 逐字段相等）。
//
// 依赖 041 部分索引 idx_events_structural（结构事件查询不触碰增量行）。

import type { MessageRow } from '../storage/messages/repo';
import type { MessageEventRow } from '../storage/messages/events-repo';
import {
  listEventsForMessages,
  countEventsByMessage,
  maxEventSeqByMessage,
} from '../storage/messages/events-repo';
import {
  backfillCompactSnapshots,
  compactEventDeltas,
} from '../storage/messages/event-compaction';
import {
  projectEventsForWire,
  truncateThinkingForWire,
  truncateToolResultsForWire,
  THINKING_TRUNCATED_SEQ,
} from '../storage/messages/event-projection';
import {
  buildStreamSnapshotState,
  type StreamSnapshot,
} from './stream-snapshot';

/**
 * 初始加载窗口（2026-10-14 会话切换延迟修复 P0-1）：session:getMessages 首拉
 * 只取最近 N 条——翻页走既有 loadOlder（压缩快照）。此前 ASC+LIMIT 1000 全量
 * 拉取是大会话切换延迟主因之一，且 >1000 条会话实际取到的是「最早 1000 条」
 * （永远看不到最新消息的潜伏 bug），本常量一并修复。
 */
export const INITIAL_MESSAGES_RECENT = 50;

/** 最近窗口：最近 N 条消息携带全量事件（覆盖视口 + 流式候选） */
export const FULL_EVENTS_RECENT_MESSAGES = 30;

/** 单消息全量事件上限。超过则该消息走压缩快照路径。 */
export const FULL_EVENTS_PER_MESSAGE_CAP = 2000;

/** buildEventsByMessage 可选项（测试注入小值圈定分支；生产用缺省） */
export interface PruningOpts {
  /** 最近 N 条消息拿全量事件；0 = 全部走压缩快照（loadOlder 翻页语义） */
  fullRecentCount?: number;
  /** 单消息全量事件上限（事件数 > cap 走压缩快照） */
  perMessageCap?: number;
}

/** 回填分片大小：每片之间 setImmediate 让出主进程事件循环（首访不冻结） */
const BACKFILL_CHUNK = 50;

const yieldToEventLoop = (): Promise<void> => new Promise((r) => setImmediate(r));

/**
 * 事件行 egress 统一投影：先剔除只服务于远端通道的 direct_body、剥 steer context，
 * 再做 thinking / tool 结果 wire 截断（顺序不可换）
 */
function wireEventsOf(events: MessageEventRow[]): MessageEventRow[] {
  return truncateToolResultsForWire(truncateThinkingForWire(projectEventsForWire(events)));
}

/**
 * 把一条消息的线上事件写进 eventsByMessage：零事件消息、以及投影后为空的消息
 * （只剩 direct_body 这类只服务于远端通道的事件）都省略 key——renderer 对缺失 key
 * 走静态 body 气泡。历史的每一条出口（全量窗口 / 压缩快照 / 生产端聚合快照线协议的
 * 两个写入点）都经这里，契约只留一条（2026-12-27 验收缺陷 D3）。
 */
function putWireEvents(
  table: Record<string, MessageEventRow[]>,
  messageId: string,
  events: MessageEventRow[],
): void {
  const wire = wireEventsOf(events);
  if (wire.length === 0) return;
  table[messageId] = wire;
}

/** wire 事件的原始最大真实 seq（跳过合成标记 seq ≥ THINKING_TRUNCATED_SEQ）；无真实事件 -1 */
function maxRealSeq(events: MessageEventRow[]): number {
  let max = -1;
  for (const ev of events) {
    if (ev.seq >= THINKING_TRUNCATED_SEQ) continue;
    if (ev.seq > max) max = ev.seq;
  }
  return max;
}

/** buildWireEventsAndSnapshots 的返回载荷（line protocol 2026-12-27 设计附录 G.2.13） */
export interface WireEventsPayload {
  /** 非巨型消息的 wire 事件（不含快照消息 key；零事件消息照旧省略） */
  eventsByMessage: Record<string, MessageEventRow[]>;
  /** 巨型消息的生产端聚合快照（只含快照消息；空时由调用方省略该 key） */
  streamSnapshots: Record<string, StreamSnapshot>;
}

/**
 * messages（须按时间升序，listMessagesBySession / listOlderMessages 已保证）
 * → 裁剪后的 eventsByMessage。查询批量 IN（count / 全量 / 快照），消除逐消息
 * N+1；全量路径走索引（idx_events_msg_seq），快照路径走主键。
 * async：降级集合的快照回填按片让出事件循环。
 *
 * 旧事件路径（强制 eventsByMessage；巨型与非巨型都返回 wire 事件，行为零改动）。
 */
export async function buildEventsByMessage(
  messages: MessageRow[],
  opts: PruningOpts = {},
): Promise<Record<string, MessageEventRow[]>> {
  if (messages.length === 0) return {};
  const fullRecentCount = opts.fullRecentCount ?? FULL_EVENTS_RECENT_MESSAGES;
  const perMessageCap = opts.perMessageCap ?? FULL_EVENTS_PER_MESSAGE_CAP;

  // 最近窗口（数组末尾 N 条）；0 表示无全量窗口（loadOlder 翻页）
  const recentStart = fullRecentCount <= 0 ? messages.length : Math.max(0, messages.length - fullRecentCount);
  const recentIds = messages.slice(recentStart).map((m) => m.id);
  const olderIds = messages.slice(0, recentStart).map((m) => m.id);

  // 流式消息一律全量（2026-09-26 任务框丢失 P0）：压缩快照只对终态消息成立——
  // 流中回填会把视图截断在写入时刻（工具卡在后段，全部丢失），且实时推送本来
  // 就把这些事件逐条送过 IPC，全量直供不增加数量级成本。终态化由 finalize
  // 钩子补写完整快照（writeCompactSnapshot upsert 覆盖）。
  const streamingIds = new Set(messages.filter((m) => m.status === 'streaming').map((m) => m.id));

  // 巨型消息判定（只扫索引计数；流式除外）；超限者并入压缩快照集合
  const counts = countEventsByMessage(recentIds);
  const giantIds = new Set(
    recentIds.filter((id) => !streamingIds.has(id) && (counts.get(id) ?? 0) > perMessageCap),
  );
  const fullIds = [
    ...recentIds.filter((id) => !giantIds.has(id)),
    ...olderIds.filter((id) => streamingIds.has(id)),
  ];
  const degradedIds = [
    ...olderIds.filter((id) => !streamingIds.has(id)),
    ...recentIds.filter((id) => giantIds.has(id)),
  ];

  const fullEvents = listEventsForMessages(fullIds);

  const eventsByMessage: Record<string, MessageEventRow[]> = {};
  for (const [messageId, events] of fullEvents) {
    putWireEvents(eventsByMessage, messageId, events);
  }

  // 降级集合分片回填压缩快照（缺失才读事件落库；已有走主键直读）
  for (let i = 0; i < degradedIds.length; i += BACKFILL_CHUNK) {
    const chunk = degradedIds.slice(i, i + BACKFILL_CHUNK);
    const compacted = backfillCompactSnapshots(chunk);
    for (const [messageId, events] of compacted) {
      putWireEvents(eventsByMessage, messageId, events);
    }
    // 首访重会话（千级降级消息 × 全量事件回填）时按片让出——主进程不冻结
    if (i + BACKFILL_CHUNK < degradedIds.length) await yieldToEventLoop();
  }
  return eventsByMessage;
}

/**
 * 生产端聚合快照线协议（2026-12-27 第五批 Task 6，设计附录 G.2.13）：
 * 巨型消息（原始事件数 > perMessageCap，流式与终态一视同仁）走 streamSnapshots
 * ——主进程按渲染层折叠语义折出原始状态（已压缩 + 截断），渲染层导入后续推；
 * 非巨型消息照旧走 eventsByMessage（最近窗口全量 / 更早终态压缩快照 / 流式全量）。
 * 两张表按 messageId 互斥。
 *
 * coveredThroughSeq 必须 ≥ state 实际折叠覆盖的所有真实 seq（语义是压缩前原始
 * 最大真实 seq；压缩游程锚点不是覆盖边界，末尾 delta 游程的锚点 seq 小于原始最大
 * seq，取锚点会让已被快照覆盖的事件被渲染层误当尾部重放、正文 / thinking 重复）。
 * 读序纪律：巨型消息事件率高，降级 / 终态分片回填的 yield 期间事件缓冲的 flush 会
 * 继续落库；早读的 MAX(seq) 可能小于之后读到的快照事件。因此流式快照直接取原始
 * 事件读取（同一同步段）的最大真实 seq；终态快照在分片同步段内紧贴回填取
 * MAX(seq)，再与 wire 最大真实 seq 取 max。
 */
export async function buildWireEventsAndSnapshots(
  messages: MessageRow[],
  opts: PruningOpts = {},
): Promise<WireEventsPayload> {
  if (messages.length === 0) return { eventsByMessage: {}, streamSnapshots: {} };
  const fullRecentCount = opts.fullRecentCount ?? FULL_EVENTS_RECENT_MESSAGES;
  const perMessageCap = opts.perMessageCap ?? FULL_EVENTS_PER_MESSAGE_CAP;
  const ids = messages.map((m) => m.id);

  // 事件总数覆盖全部消息（不只最近窗口）：巨型判定与窗口位置无关
  const counts = countEventsByMessage(ids);
  const snapshotIds = new Set(ids.filter((id) => (counts.get(id) ?? 0) > perMessageCap));

  // 其余消息按原窗口位置分类（快照消息从切片里滤掉，避免挪动窗口占位）
  const recentStart = fullRecentCount <= 0 ? messages.length : Math.max(0, messages.length - fullRecentCount);
  const recentIds = messages
    .slice(recentStart)
    .map((m) => m.id)
    .filter((id) => !snapshotIds.has(id));
  const olderIds = messages
    .slice(0, recentStart)
    .map((m) => m.id)
    .filter((id) => !snapshotIds.has(id));

  // 流式消息一律全量（仅限非快照消息；超过 cap 的流式消息也进快照，状态可续推）
  const streamingIds = new Set(
    messages
      .filter((m) => m.status === 'streaming' && !snapshotIds.has(m.id))
      .map((m) => m.id),
  );
  const fullIds = [...recentIds, ...olderIds.filter((id) => streamingIds.has(id))];
  const degradedIds = olderIds.filter((id) => !streamingIds.has(id));

  const eventsByMessage: Record<string, MessageEventRow[]> = {};
  const fullEvents = listEventsForMessages(fullIds);
  for (const [messageId, events] of fullEvents) {
    putWireEvents(eventsByMessage, messageId, events);
  }

  // 降级集合分片回填压缩快照（缺失才读事件落库；已有走主键直读）
  for (let i = 0; i < degradedIds.length; i += BACKFILL_CHUNK) {
    const chunk = degradedIds.slice(i, i + BACKFILL_CHUNK);
    const compacted = backfillCompactSnapshots(chunk);
    for (const [messageId, events] of compacted) {
      putWireEvents(eventsByMessage, messageId, events);
    }
    if (i + BACKFILL_CHUNK < degradedIds.length) await yieldToEventLoop();
  }

  // 终态快照：压缩快照回填（分片让出）→ wire 投影 / 截断 → 压缩（幂等）→ 原始状态
  const streamSnapshots: Record<string, StreamSnapshot> = {};
  const terminalSnapshotIds = messages
    .filter((m) => snapshotIds.has(m.id) && m.status !== 'streaming')
    .map((m) => m.id);
  for (let i = 0; i < terminalSnapshotIds.length; i += BACKFILL_CHUNK) {
    const chunk = terminalSnapshotIds.slice(i, i + BACKFILL_CHUNK);
    // MAX(seq) 与压缩快照同一同步段读取（yield 之后；两者间无 await，期间无事件落库），
    // 再与 wire 的最大真实 seq 取 max——快照实际覆盖到的事件不会被陈旧 MAX 压低
    const chunkMax = maxEventSeqByMessage(chunk);
    const compactedSnapshots = backfillCompactSnapshots(chunk);
    for (const messageId of chunk) {
      const events = compactedSnapshots.get(messageId) ?? [];
      const wire = wireEventsOf(events);
      const compacted = compactEventDeltas(wire);
      streamSnapshots[messageId] = {
        coveredThroughSeq: Math.max(chunkMax.get(messageId) ?? -1, maxRealSeq(wire)),
        firstCreatedAt: events[0]?.createdAt ?? null,
        state: buildStreamSnapshotState(compacted),
      };
    }
    if (i + BACKFILL_CHUNK < terminalSnapshotIds.length) await yieldToEventLoop();
  }

  // 流式快照：原始事件直读 → 同一投影 / 截断管线 → 压缩 → 原始状态
  const streamingSnapshotIds = messages
    .filter((m) => snapshotIds.has(m.id) && m.status === 'streaming')
    .map((m) => m.id);
  if (streamingSnapshotIds.length > 0) {
    const rawEventsMap = listEventsForMessages(streamingSnapshotIds);
    for (const messageId of streamingSnapshotIds) {
      const rawEvents = rawEventsMap.get(messageId);
      if (!rawEvents) continue;
      const wire = wireEventsOf(rawEvents);
      const compacted = compactEventDeltas(wire);
      streamSnapshots[messageId] = {
        // 后读原始事件的最大真实 seq（与折叠同一同步段）——早读 MAX(seq) 可能陈旧，
        // 不能压低快照实际已折叠的覆盖水位
        coveredThroughSeq: maxRealSeq(rawEvents),
        firstCreatedAt: rawEvents[0]?.createdAt ?? wire[0]?.createdAt ?? null,
        state: buildStreamSnapshotState(compacted),
      };
    }
  }

  return { eventsByMessage, streamSnapshots };
}
