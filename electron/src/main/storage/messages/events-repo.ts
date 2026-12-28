// electron/src/main/storage/messages/events-repo.ts
//
// message_events 表 CRUD（事件溯源表）。
// 关键：payload 在 SQLite 是 TEXT（JSON 字符串），代码层是 Record<string, unknown>。
// insertEventBatch 用单事务批量插入（性能优化——比逐条快 ~50 倍）。
import { randomUUID } from 'node:crypto';
import { getDb } from '../db';
import { stripHiddenContext } from './text-hygiene';

export interface MessageEventRow {
  id: string;
  messageId: string;
  seq: number;
  eventType:
    | 'thinking_delta'
    // 步 1 线协议携带的 legacy 思考事件（子节点出口清洗对 thinking 与 thinking_delta
    // 走同一分支、整体替换成 { mirror: true }——hub/session-server.ts 的
    // sanitizeEventForWire）：镜像复制可带来旧 schema 的 event_type='thinking' 行。
    // 与渲染层 types.d.ts 的并集对齐（同步锁 tests/storage/messages/event-type-sync.test.ts）
    | 'thinking'
    | 'text_delta'
    | 'tool_call_start'
    | 'tool_call_result'
    | 'todo_update'
    | 'dispatch_start'
    | 'dispatch_result'
    | 'segment_boundary'
    | 'status_change'
    | 'final'
    // v2.6.0 断点续跑：runtime-entry 在 steer drain 时发 steer chunk，
    // stream-relay 落 event_type='steer' / payload={body, context?, receipt?, respond?} 事件，
    // 只有带 respond / receipt 的 drain 项落库。
    // turn-reconstructor 据此重建 [用户中途补充] user 消息或入 steers[]。
    | 'steer'
    // wire-only 合成事件（不落库）：thinking wire 截断的 marker——历史加载路径
    // truncateThinkingForWire 追加，renderer 聚合出 thinkingTruncated 标志
    | 'thinking_truncated'
    // 直落行事件化：登记会话的 owner / system 行落库后追加（载荷 { body }）
    | 'direct_body';
  payload: Record<string, unknown>;
  createdAt: number;
}

type SqlRow = {
  id: string;
  message_id: string;
  seq: number;
  event_type: string;
  payload_json: string;
  created_at: number;
};

function rowToCamel(r: SqlRow): MessageEventRow {
  return {
    id: r.id,
    messageId: r.message_id,
    seq: r.seq,
    eventType: r.event_type as MessageEventRow['eventType'],
    payload: JSON.parse(r.payload_json) as Record<string, unknown>,
    createdAt: r.created_at,
  };
}

export function insertEvent(
  input: Omit<MessageEventRow, 'id' | 'createdAt'> & Partial<Pick<MessageEventRow, 'id'>>,
): MessageEventRow {
  const db = getDb();
  const id = input.id ?? randomUUID();
  const createdAt = Date.now();
  db.prepare(
    `INSERT INTO message_events (id, message_id, seq, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, input.messageId, input.seq, input.eventType, JSON.stringify(input.payload), createdAt);
  return {
    id,
    messageId: input.messageId,
    seq: input.seq,
    eventType: input.eventType,
    payload: input.payload,
    createdAt,
  };
}

export function insertEventBatch(
  rows: Array<Omit<MessageEventRow, 'id' | 'createdAt'> & Partial<Pick<MessageEventRow, 'id'>>>,
): MessageEventRow[] {
  if (rows.length === 0) return [];
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO message_events (id, message_id, seq, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const inserted: MessageEventRow[] = [];
  const insertMany = db.transaction((rs: typeof rows) => {
    const now = Date.now();
    for (const r of rs) {
      const id = r.id ?? randomUUID();
      stmt.run(id, r.messageId, r.seq, r.eventType, JSON.stringify(r.payload), now);
      inserted.push({
        id,
        messageId: r.messageId,
        seq: r.seq,
        eventType: r.eventType,
        payload: r.payload,
        createdAt: now,
      });
    }
  });
  insertMany(rows);
  return inserted;
}

export function listEventsByMessage(messageId: string): MessageEventRow[] {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM message_events WHERE message_id = ? ORDER BY seq ASC').all(messageId) as SqlRow[];
  return rows.map(rowToCamel);
}

/** IN 查询分块上限（SQLite 变量数安全边界，远低于 32766 上限） */
const IN_CHUNK = 500;

/** 生成 `?,?,?` 占位符串（better-sqlite3 不自动展开数组到 IN——须显式占位） */
function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(',');
}

/** 按消息批量分组（SQL ORDER BY message_id, seq 已保证组内 seq 升序） */
function groupByMessage(rows: SqlRow[]): Map<string, MessageEventRow[]> {
  const out = new Map<string, MessageEventRow[]>();
  for (const r of rows) {
    const list = out.get(r.message_id);
    if (list) list.push(rowToCamel(r));
    else out.set(r.message_id, [rowToCamel(r)]);
  }
  return out;
}

function chunkIds(ids: string[]): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) chunks.push(ids.slice(i, i + IN_CHUNK));
  return chunks;
}

/**
 * 批量拉多条消息的全量事件（message_events.message_id IN (...)）。
 * 消费方：getMessages 事件裁剪（events-pruning.ts）——替代逐消息
 * listEventsByMessage 的 N+1 往返。组内按 seq 升序（同 listEventsByMessage）。
 */
export function listEventsForMessages(messageIds: string[]): Map<string, MessageEventRow[]> {
  if (messageIds.length === 0) return new Map();
  const db = getDb();
  const out = new Map<string, MessageEventRow[]>();
  for (const chunk of chunkIds(messageIds)) {
    const stmt = db.prepare(
      `SELECT id, message_id, seq, event_type, payload_json, created_at FROM message_events WHERE message_id IN (${placeholders(chunk.length)}) ORDER BY message_id, seq ASC`,
    );
    for (const [id, list] of groupByMessage(stmt.all(...chunk) as SqlRow[])) {
      const existing = out.get(id);
      if (existing) existing.push(...list);
      else out.set(id, list);
    }
  }
  return out;
}

/**
 * 批量取各消息事件的最大序号（message_events MAX(seq) 分组查询，只扫索引）。
 * 消费方：buildWireEventsAndSnapshots 的 coveredThroughSeq——取压缩前的原始
 * 最大真实 seq（压缩游程锚点会丢掉末尾 delta 的真实 seq）；普通消息需要回退时
 * 调用方自己再对 wire 事件求最大真实 seq。组内缺行不填（零事件消息不在 Map 中）。
 */
export function maxEventSeqByMessage(messageIds: string[]): Map<string, number> {
  if (messageIds.length === 0) return new Map();
  const db = getDb();
  const out = new Map<string, number>();
  for (const chunk of chunkIds(messageIds)) {
    const stmt = db.prepare(
      `SELECT message_id, MAX(seq) AS m FROM message_events WHERE message_id IN (${placeholders(chunk.length)}) GROUP BY message_id`,
    );
    for (const row of stmt.all(...chunk) as Array<{ message_id: string; m: number }>) {
      out.set(row.message_id, row.m);
    }
  }
  return out;
}

/**
 * 批量统计各消息事件总数（只扫索引，不取 payload 行体）。
 * 消费方：事件裁剪的巨型消息判定（单消息事件数 > cap 则降级压缩快照）。
 */
export function countEventsByMessage(messageIds: string[]): Map<string, number> {
  if (messageIds.length === 0) return new Map();
  const db = getDb();
  const out = new Map<string, number>();
  for (const chunk of chunkIds(messageIds)) {
    const stmt = db.prepare(
      `SELECT message_id, COUNT(*) AS c FROM message_events WHERE message_id IN (${placeholders(chunk.length)}) GROUP BY message_id`,
    );
    for (const row of stmt.all(...chunk) as Array<{ message_id: string; c: number }>) {
      out.set(row.message_id, row.c);
    }
  }
  return out;
}

export function nextSeqForMessage(messageId: string): number {
  const db = getDb();
  const row = db.prepare('SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM message_events WHERE message_id = ?').get(messageId) as { next: number } | undefined;
  return row?.next ?? 0;
}

/**
 * 某条消息已落库镜像事件的最大对端序号（payload.remoteSeq）——远端事件复制器
 * 判「同一条消息只落 remoteSeq 更大事件」的只读水位；没有带 remoteSeq 的事件 → null。
 * remoteSeq 在对端事件载荷的 JSON 里，用 json_extract 取（不加索引，单消息行数有限）。
 */
export function lastRemoteSeqOf(messageId: string): number | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT MAX(json_extract(payload_json, '$.remoteSeq')) AS max_seq
         FROM message_events
        WHERE message_id = ?
          AND json_extract(payload_json, '$.remoteSeq') IS NOT NULL`,
    )
    .get(messageId) as { max_seq: unknown } | undefined;
  return typeof row?.max_seq === 'number' ? row.max_seq : null;
}

/**
 * 聚合指定消息的全部 text_delta 为最终正文（按 seq 顺序拼接）。
 *
 * 用途（2026-09-06 复制/导出契约修复）：stream-relay 在流终态（end / 崩溃收尾）
 * 调用本函数把正文回写 messages.body——messages.body 从此是 agent 回复正文的
 * 单一真相源，复制按钮与会话导出不再各自踩空。thinking 等其他事件类型不参与。
 *
 * payload 损坏防御：payload_json 由本模块 JSON.stringify 写入，正常恒合法；
 * 极端损坏行按空增量跳过（不中断整条消息的回填）。
 */
export function aggregateTextDeltas(messageId: string): string {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT payload_json FROM message_events
       WHERE message_id = ? AND event_type = 'text_delta'
       ORDER BY seq ASC`,
    )
    .all(messageId) as Array<{ payload_json: string }>;
  let out = '';
  for (const r of rows) {
    try {
      const payload = JSON.parse(r.payload_json) as { delta?: unknown };
      if (typeof payload.delta === 'string') out += payload.delta;
    } catch {
      // 损坏行跳过：见函数头注释
    }
  }
  // F3：messages.body 是用户可见正文的单一真相源（复制/导出消费）——
  // 剥离 <secrecy> 隐藏上下文块；事件库原文不动（保真优先）
  return stripHiddenContext(out);
}