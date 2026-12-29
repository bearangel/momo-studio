// electron/src/main/storage/messages/repo.ts
//
// messages 表 CRUD。所有 IM 消息（user / agent / dispatch / task_reply）统一进此表。
// v23 列语义迁移：room_id → session_id；matrix_event_id 列已删除（去 Matrix 化）。
// 设计要点：
//   - 字段名 camelCase（SQLite 是 snake_case），用 rowToCamel 做映射
//   - id 默认 randomUUID()；调用方可显式传入（A7 多段消息需要可预测 id）
//   - status 默认 'done'（user 消息、最终态消息）；agent 流式消息插入时显式传 'streaming'
//   - source 默认 'local'（'lan' P2P 镜像值已随子系统移除，2026-10-20；'hub' 自远端会话
//     镜像起重新启用——镜像行的写入与对齐见 hub 会话同步模块）
//   - rowid 是 SQLite 隐含列（不在 SELECT * 里）：凡经 rowToCamel 的行查询一律
//     `SELECT *, rowid` 显式补列，MessageRow.rowId 才不缺（2026-12-13 时间线
//     虚拟化 Task 3——翻页复合游标的次序分量）
import { randomUUID } from 'node:crypto';
import { getDb } from '../db';
import { logger } from '../../logger';

/** 消息来源：本地落盘 / Matrix 时代遗留 / hub 远端会话镜像（2026-12-25 远端会话步 1）。 */
export type MessageRowSource = 'local' | 'matrix' | 'hub';

/** insertMessage 插入后挂钩：拿到落库读回的那一行（供远端会话的直落行事件化旁路消费——hub/session-server-ports.ts 装的挂钩）。 */
export type InsertMessageSink = (msg: MessageRow) => void;

let insertMessageSink: InsertMessageSink | null = null;

/** 注册 / 清除 insertMessage 的插入后挂钩（传 null 清除）。 */
export function setInsertMessageSink(sink: InsertMessageSink | null): void {
  insertMessageSink = sink;
}

export interface MessageRow {
  id: string;
  sessionId: string;
  sender: string;
  eventType: string;
  body: string;
  streamSessionId: string | null;
  parentStreamSessionId: string | null;
  segmentOf: string | null;
  segmentIndex: number | null;
  status: 'streaming' | 'done' | 'failed' | 'aborted';
  source: MessageRowSource;
  workspaceId: string | null;
  taskId: string | null;
  /**
   * 输入框上下文序列化（v2.11 spec 2026-09-16 §5.3）：renderer ↔ main 契约载荷 +
   * messages.context_json 落库字段。wire 是 MessageRow 直通（camelCase），主进程不在
   * 推送侧解析（避免每个推送点遗漏）；renderer 消费时用 parseMessageContext 解析。
   * NULL = 旧消息 / 无上下文（v2.11 前所有消息均 NULL，旧行为自然兼容）。
   */
  contextJson: string | null;
  createdAt: number;
  updatedAt: number;
  /**
   * SQLite rowid（messages 表隐含整数主键）：同毫秒并列行的稳定序键（后插入者
   * 更大），listOlderMessages 复合游标的次序分量（时间线虚拟化 spec 2026-12-13
   * §2.3 + 附录 A · C1：严格 created_at < 会静默漏掉与边界行同毫秒、rowid 更小的
   * 行——生产 insertMessage 用 Date.now() 落盘，同毫秒成对行是常态）。rowid 是
   * 隐含列不在 SELECT * 里，本文件全部行查询须显式 `SELECT *, rowid` 补列。
   */
  rowId: number;
}

type SqlRow = {
  id: string;
  session_id: string;
  sender: string;
  event_type: string;
  body: string;
  stream_session_id: string | null;
  parent_stream_session_id: string | null;
  segment_of: string | null;
  segment_index: number | null;
  status: string;
  source: string;
  workspace_id: string | null;
  task_id: string | null;
  context_json: string | null;
  created_at: number;
  updated_at: number;
  /** SELECT *, rowid 的隐含列（调用 rowToCamel 的查询必须选出它） */
  rowid: number;
};

function rowToCamel(r: SqlRow): MessageRow {
  return {
    id: r.id,
    sessionId: r.session_id,
    sender: r.sender,
    eventType: r.event_type,
    body: r.body,
    streamSessionId: r.stream_session_id,
    parentStreamSessionId: r.parent_stream_session_id,
    segmentOf: r.segment_of,
    segmentIndex: r.segment_index,
    status: r.status as MessageRow['status'],
    source: r.source as MessageRowSource,
    workspaceId: r.workspace_id,
    taskId: r.task_id,
    contextJson: r.context_json,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    rowId: r.rowid,
  };
}

/**
 * 插入一条 message 行。
 *
 * 必填：sessionId / sender / eventType / body。其余字段（含可空的 streamSessionId 等）
 * 全部可选——实现层用 `?? null` 兜底。这样调用方只需传关心的字段（如 A7 的
 * routeChunkToBuffer 只传 sessionId/sender/eventType/body/streamSessionId/status）。
 */
export function insertMessage(
  input: Pick<MessageRow, 'sessionId' | 'sender' | 'eventType' | 'body'> &
    Partial<Omit<MessageRow, 'sessionId' | 'sender' | 'eventType' | 'body'>>,
): MessageRow {
  const db = getDb();
  const now = Date.now();
  // 显式 createdAt（远端镜像按对端时间落库）；不传时零变化，created_at 与 updated_at 同值
  const createdAt = input.createdAt ?? now;
  const id = input.id ?? randomUUID();
  const status = input.status ?? 'done';
  const source = input.source ?? 'local';
  db.prepare(
    `INSERT INTO messages (
      id, session_id, sender, event_type, body,
      stream_session_id, parent_stream_session_id, segment_of, segment_index,
      status, source, workspace_id, task_id,
      context_json,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.sessionId,
    input.sender,
    input.eventType,
    input.body,
    input.streamSessionId ?? null,
    input.parentStreamSessionId ?? null,
    input.segmentOf ?? null,
    input.segmentIndex ?? null,
    status,
    source,
    input.workspaceId ?? null,
    input.taskId ?? null,
    input.contextJson ?? null,
    createdAt,
    createdAt,
  );
  // 先取好返回行，再调挂钩——挂钩抛错绝不影响返回（只留 warn）
  const row = getMessage(id)!;
  if (insertMessageSink) {
    try {
      insertMessageSink(row);
    } catch (err) {
      logger.warn('insertMessage 插入后挂钩抛错（已忽略，不影响插入结果）', {
        messageId: row.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return row;
}

export function updateMessageStatus(id: string, status: MessageRow['status'], body?: string): void {
  const db = getDb();
  const now = Date.now();
  if (body !== undefined) {
    db.prepare('UPDATE messages SET status = ?, body = ?, updated_at = ? WHERE id = ?').run(status, body, now, id);
  } else {
    db.prepare('UPDATE messages SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
  }
}

/**
 * 逐层撤回（turn undo）：物理删除指定消息行。message_events 经 FK
 * ON DELETE CASCADE 随删；message_compact_events 无 FK 需显式清理。
 * 删除后重算受影响会话的 last_message_at（会话列表排序/预览依据）。
 * opts.sessionId 提供时按会话归属过滤（防跨会话误删）。
 * 返回实际删除的 id 与受影响会话——ids 中不存在的行静默跳过。
 */
export function deleteMessages(
  ids: string[],
  opts?: { sessionId?: string },
): { deletedIds: string[]; affectedSessions: string[] } {
  if (ids.length === 0) return { deletedIds: [], affectedSessions: [] };
  const db = getDb();
  const unique = [...new Set(ids)];
  const selectClause = opts?.sessionId !== undefined ? ` AND session_id = ?` : '';
  const rows = db
    .prepare(`SELECT id, session_id FROM messages WHERE id IN (${unique.map(() => '?').join(',')})${selectClause}`)
    .all(...unique, ...(opts?.sessionId !== undefined ? [opts.sessionId] : [])) as Array<
    { id: string; session_id: string }
  >;
  if (rows.length === 0) return { deletedIds: [], affectedSessions: [] };

  const rowIds = rows.map((r) => r.id);
  const inClause = rowIds.map(() => '?').join(',');
  db.prepare(`DELETE FROM message_compact_events WHERE message_id IN (${inClause})`).run(...rowIds);
  db.prepare(`DELETE FROM messages WHERE id IN (${inClause})`).run(...rowIds);

  const affected = [...new Set(rows.map((r) => r.session_id))];
  const recompute = db.prepare(
    `UPDATE sessions SET last_message_at = (SELECT MAX(created_at) FROM messages WHERE session_id = ?), updated_at = ? WHERE id = ?`,
  );
  const now = Date.now();
  for (const sessionId of affected) {
    recompute.run(sessionId, now, sessionId);
  }
  return { deletedIds: rowIds, affectedSessions: affected };
}

export function getMessage(id: string): MessageRow | null {
  const db = getDb();
  const row = db.prepare('SELECT *, rowid FROM messages WHERE id = ?').get(id) as SqlRow | undefined;
  return row ? rowToCamel(row) : null;
}

export function getMessageByStreamSessionId(streamSessionId: string): MessageRow | null {
  const db = getDb();
  const row = db
    .prepare('SELECT *, rowid FROM messages WHERE stream_session_id = ?')
    .get(streamSessionId) as SqlRow | undefined;
  return row ? rowToCamel(row) : null;
}

/**
 * 取流会话的「当前行」——base 精确命中或 `#roll{n}` 后缀命中中 created_at
 * 最新的一行（排除 `#seg` 分段快照行与 dispatch 子流行）。
 *
 * A4（spec §5.5/§5.6）加固：WHERE 显式限定 `AND sender LIKE 'agent-%'`——
 * dispatch 回执行（sender='system'）可能与 agent 流行同 ssi 共存，若仅靠
 * ORDER BY created_at DESC, rowid DESC，「当前行」会被更晚落库的回执行抢占。
 * 两分支（base 精确命中 / LIKE 前缀命中）同受该过滤约束，消除顺序依赖。
 *
 * v2.6.0 断点续跑三处共用「流族 = base + #roll，当前行 = 最新一行」语义，
 * 单点收口防契约漂移：
 *   - task/resume.ts flipMessageBackToStreaming——恢复时把当前行翻回 streaming
 *     （带 roll 的断点流真正中断的是 #roll{n} 行；已被 roll 正常终态化的
 *     base 行不翻回）
 *   - agent/stream-relay.ts start 幂等复用——resume 复用 streamSessionId 时
 *     子进程重发 start chunk 续流当前行，不再 INSERT 僵尸行
 *   - 与 turn-reconstructor 跨行聚合（listMessagesByStreamSessionId 全族
 *     ASC）同口径；ssi 由系统内部生成（无 LIKE 元字符），前缀匹配安全。
 */
export function getLatestMessageByStreamSessionId(streamSessionId: string): MessageRow | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT *, rowid FROM messages
       WHERE (stream_session_id = ? OR stream_session_id LIKE ? || '#%')
         AND sender LIKE 'agent-%'
         AND segment_of IS NULL
         AND parent_stream_session_id IS NULL
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(streamSessionId, streamSessionId) as SqlRow | undefined;
  return row ? rowToCamel(row) : null;
}

/**
 * 取指定流会话的全部消息行（含 `#seg`/`#roll` 后缀子行），按时间升序。
 * 用途：导出富信息 dispatch 段嵌套展开子 agent 回复（v2.3.2 spec §5）。
 * ssi 由系统内部生成（s- 前缀 + UUID/后缀），无 LIKE 元字符，前缀匹配安全。
 */
export function listMessagesByStreamSessionId(streamSessionId: string): MessageRow[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT *, rowid FROM messages
       WHERE stream_session_id = ? OR stream_session_id LIKE ? || '#%'
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(streamSessionId, streamSessionId) as SqlRow[];
  return rows.map(rowToCamel);
}

/**
 * 流归属解析（2026-10-15 会话验收 P1-1/P1-3 根因修复）：按流 id 解析
 * {sessionId, workspaceId, sender}——与 getLatestMessageByStreamSessionId 的
 * 差异是**不排除子链行**（parent_stream_session_id IS NULL 过滤在此移除）：
 * dispatch 子链消息行的 parent 恒非 NULL（P0-8 语义：子行落用户会话 +
 * parent 指向 PM 流），旧解析对子链流恒 null → 授权卡「会话允许」禁用、
 * covered 轮询查不到 session 层授权（network-trust 同源传染）。
 * roll 族语义保留（base + #roll{n} 取最新）；sender 仍限 agent-%（owner
 * 解析只关心 agent 流行；用户行不带 agent 流 id）。
 */
export interface StreamOwner {
  sessionId: string;
  workspaceId: string | null;
  sender: string;
}

export function resolveStreamOwner(streamSessionId: string): StreamOwner | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT session_id, workspace_id, sender FROM messages
       WHERE (stream_session_id = ? OR stream_session_id LIKE ? || '#%')
         AND sender LIKE 'agent-%'
         AND segment_of IS NULL
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(streamSessionId, streamSessionId) as
    | { session_id: string; workspace_id: string | null; sender: string }
    | undefined;
  if (!row) return null;
  return { sessionId: row.session_id, workspaceId: row.workspace_id, sender: row.sender };
}

/**
 * 是否已存在该链回执行（spec 2026-11-26 §6.3 / AL-R16 落库侧：按「会话 + taskId +
 * 轮次 + 状态」三元组去重）——system 行 + 同 taskId。
 * - 传 round：追加轮次条件（B7 守卫形态，见下）——追问轮每轮各一行，每轮
 *   回执都要进对话流与历史；旧回执行（2026-11-26 前，无 context_json 标记）
 *   json_extract 为 NULL，归一为第 1 轮参与去重。
 * - 传 status（Task 6 / AL-R16 落库侧）：追加状态条件——同链同轮先后落定
 *   两次（先 needs_input 后 cancelled）状态不同，各落一行；同键同状态重复
 *   落定才命中去重。已知边界（接受）：升级前落的旧回执行没有结构化标记，
 *   按状态查重时不命中——在途链跨升级再次落定可能多落一行（宁多落不吞行）。
 * - 不传 round：行为不变（任意轮次命中即真——查重兜底口径）。
 * - B7（2026-11-28 控制方裁定：守卫在查询层）：context_json 为**坏 JSON** 的
 *   行不参与查重且查询不抛——裸 json_extract 遇 malformed JSON 会在 SQLite
 *   层抛错，此前调用方兜底会吞行。守卫写法：CASE WHEN 按序惰性求值，
 *   json_extract 只在 json_valid=1 的行上执行——坏行（含空串）两个条件均
 *   得 NULL、不命中任何键；无标记行（context_json IS NULL）在 round 条件
 *   归一为第 1 轮（既有口径）、在 status 条件不命中（既有口径）；好行取值
 *   与旧写法逐字同义。
 * 回执行无 parent（persistChainReceipt 落库不带 parentStreamSessionId）；
 * followup 追问行（appendFollowupQuestionRow）同为 system + taskId 但
 * parent_stream_session_id 非空，且时序上恒先于 followup 补投落库——必须用
 * parent IS NULL 排除，否则追问行误命中查重，followup 补投整条被吞
 * （结果永不送达且零提示，终审 N-1）。
 */
export function hasReceiptRow(
  sessionId: string,
  taskId: string,
  round?: number,
  status?: string,
): boolean {
  const db = getDb();
  // 动态拼 WHERE：条件与参数同步追加（同 listMessagesBySession 的既有拼装纪律）
  const conds = [
    'session_id = ?',
    'task_id = ?',
    "sender = 'system'",
    'segment_of IS NULL',
    'parent_stream_session_id IS NULL',
  ];
  const params: Array<string | number> = [sessionId, taskId];
  if (round !== undefined) {
    conds.push(
      "CASE WHEN context_json IS NULL THEN 1 " +
        "WHEN json_valid(context_json) THEN COALESCE(json_extract(context_json, '$.round'), 1) END = ?",
    );
    params.push(round);
  }
  if (status !== undefined) {
    conds.push(
      "CASE WHEN json_valid(context_json) THEN json_extract(context_json, '$.status') END = ?",
    );
    params.push(status);
  }
  const row = db
    .prepare(`SELECT 1 FROM messages WHERE ${conds.join(' AND ')} LIMIT 1`)
    .get(...params);
  return row !== undefined;
}

/**
 * 按会话拉取消息（时间升序）。
 * opts.afterTs（压缩改造 Task 4，spec §5）：仅拉 created_at 严格大于该值的消息——
 * 历史收缩游标（covered_until 对应消息算已覆盖不重拉）。与 beforeTs 可组合（区间拉取）。
 */
export function listMessagesBySession(
  sessionId: string,
  opts?: { limit?: number; beforeTs?: number; afterTs?: number; eventTypes?: string[] },
): MessageRow[] {
  const db = getDb();
  const limit = opts?.limit ?? 1000;
  // 动态拼 WHERE：条件与参数同步追加，避免 afterTs × beforeTs 四分支 SQL 重复
  const conds = ['session_id = ?'];
  const params: Array<string | number> = [sessionId];
  if (opts?.afterTs !== undefined) {
    conds.push('created_at > ?');
    params.push(opts.afterTs);
  }
  if (opts?.beforeTs !== undefined) {
    conds.push('created_at < ?');
    params.push(opts.beforeTs);
  }
  // 事件类型过滤（getMessages 周期行窗口补齐用）：调用方须传有界类型集
  //（cycle_anchor / cycle_summary，每周期 2 行），不提供时行为零变化
  if (opts?.eventTypes !== undefined && opts.eventTypes.length > 0) {
    conds.push(`event_type IN (${opts.eventTypes.map(() => '?').join(',')})`);
    params.push(...opts.eventTypes);
  }
  const rows = db
    .prepare(
      `SELECT *, rowid FROM messages WHERE ${conds.join(' AND ')} ORDER BY created_at ASC LIMIT ?`,
    )
    .all(...params, limit) as SqlRow[];
  return rows.map(rowToCamel);
}

/**
 * 向前翻页：取「复合序 (created_at, rowid) 严格小于游标」的窗口上方紧邻 limit 条，
 * 输出按复合序升序（与显示侧时序一致）。
 *
 * 时间线虚拟化 Task 3（spec 2026-12-13 §2.3 + 附录 A · C1，P1 缺陷修复）：
 * 旧形态 `WHERE created_at < ? ORDER BY created_at ASC LIMIT ?` 每批取的是
 * **全局最旧 N 条**（上滑翻页两批即断流），且严格 `<` 会静默漏掉与边界行同毫秒、
 * rowid 更小的行（生产 insertMessage 用 Date.now() 落盘，同毫秒成对行是常态）。
 * 复合游标修法：`(created_at < ?) OR (created_at = ? AND rowid < ?)` + DESC 取
 * 窗口上沿再反转（与 listRecentMessagesBySession 同款 DESC+反转；rowid 作同毫秒
 * 并列行的稳定序，后插入者视为更新）。renderer 侧游标 = 已载入行的最小
 * (createdAt, rowId)。
 */
export function listOlderMessages(
  sessionId: string,
  before: { createdAt: number; rowId: number },
  limit: number,
): MessageRow[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT *, rowid FROM messages
       WHERE session_id = ?
         AND ((created_at < ?) OR (created_at = ? AND rowid < ?))
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(sessionId, before.createdAt, before.createdAt, before.rowId, limit) as SqlRow[];
  return rows.reverse().map(rowToCamel);
}

/**
 * 取会话「最近 limit 条」消息，输出仍按时间升序（与显示侧时序一致）。
 * 与 listMessagesBySession({ limit }) 的区别：后者是 ASC+LIMIT = 最早 N 条。
 *
 * A1（spec 2026-09-14 §3）：可选 afterTs / beforeTs 过滤，语义与
 * listMessagesBySession 一致（created_at 严格大于 / 小于）。DESC 取数后反转；
 * rowid 作同毫秒并列行的稳定序（后插入者视为更新）。
 */
export function listRecentMessagesBySession(
  sessionId: string,
  limit: number,
  opts?: { afterTs?: number; beforeTs?: number },
): MessageRow[] {
  const db = getDb();
  // 动态拼 WHERE：条件与参数同步追加（与 listMessagesBySession 同款，防分支 SQL 重复）
  const conds = ['session_id = ?'];
  const params: Array<string | number> = [sessionId];
  if (opts?.afterTs !== undefined) {
    conds.push('created_at > ?');
    params.push(opts.afterTs);
  }
  if (opts?.beforeTs !== undefined) {
    conds.push('created_at < ?');
    params.push(opts.beforeTs);
  }
  const rows = db
    .prepare(
      `SELECT *, rowid FROM messages WHERE ${conds.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...params, limit) as SqlRow[];
  return rows.reverse().map(rowToCamel);
}

/** 统计会话内用户（owner）消息数——v2.2 记忆提取轮次触发用（agent 回复不计轮次） */
export function countOwnerMessages(sessionId: string): number {
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND sender = 'owner'`)
    .get(sessionId) as { n: number };
  return row.n;
}

/** 会话消息总数（跨会话引用 list_sessions 消费；不含其它会话） */
export function countMessagesBySession(sessionId: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?')
    .get(sessionId) as { n: number };
  return row?.n ?? 0;
}

/** 会话首条用户（sender='owner'）消息；无用户消息 / 会话不存在 → null（list_sessions 预览消费） */
export function getFirstUserMessage(sessionId: string): MessageRow | null {
  const row = getDb()
    .prepare(
      `SELECT *, rowid FROM messages WHERE session_id = ? AND sender = 'owner'
       ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    )
    .get(sessionId) as SqlRow | undefined;
  return row ? rowToCamel(row) : null;
}

/**
 * 会话里是否还有流式行（status='streaming'）——远端会话引擎判「热」用
 * （本机刚发过消息、回合可能在途：有 streaming 行就在 2 分钟窗口内继续轮询）。
 * 按会话过滤：别的会话的 streaming 行不算。
 */
export function hasStreamingRows(sessionId: string): boolean {
  const row = getDb()
    .prepare(`SELECT 1 AS hit FROM messages WHERE session_id = ? AND status = 'streaming' LIMIT 1`)
    .get(sessionId) as { hit: number } | undefined;
  return row !== undefined;
}

/**
 * 会话内消息的最大 created_at（远端事件复制器的时间单调钳制游标）；
 * 会话没有任何消息 → null。
 */
export function maxMessageCreatedAt(sessionId: string): number | null {
  const row = getDb()
    .prepare('SELECT MAX(created_at) AS max_created FROM messages WHERE session_id = ?')
    .get(sessionId) as { max_created: unknown } | undefined;
  return typeof row?.max_created === 'number' ? row.max_created : null;
}

/**
 * 会话内镜像行（source='hub'）的最大 created_at（远端事件复制器带时钟偏移时的单调
 * 钳制游标）：本机行的 created_at 与换算后的对端时间是两个时间帧，混进游标会把
 * 换算后的行全部钳到本机行之后（镜像乱序），所以只看镜像行。会话没有镜像行 → null。
 */
export function maxReplicatedMessageCreatedAt(sessionId: string): number | null {
  const row = getDb()
    .prepare(
      "SELECT MAX(created_at) AS max_created FROM messages WHERE session_id = ? AND source = 'hub'",
    )
    .get(sessionId) as { max_created: unknown } | undefined;
  return typeof row?.max_created === 'number' ? row.max_created : null;
}

/**
 * 会话里是否存在一条 sender='system' 且正文以 suffix 结尾的消息行
 * （首次同步旧指令去重：本地「【发起方指令】…」系统行与对端回来的 owner 行同文）。
 * 用 substr 比较而非 LIKE——suffix 里的 % / _ 必须按字面比较。
 */
export function hasSystemRowEndingWith(sessionId: string, suffix: string): boolean {
  if (suffix === '') return false;
  const row = getDb()
    .prepare(
      `SELECT 1 AS hit FROM messages
        WHERE session_id = ? AND sender = 'system'
          AND length(body) >= length(?)
          AND substr(body, length(body) - length(?) + 1) = ?
        LIMIT 1`,
    )
    .get(sessionId, suffix, suffix, suffix) as { hit: number } | undefined;
  return row !== undefined;
}

/** IN 查询分块上限（同 `events-repo.ts` 的 `IN_CHUNK` 先例：SQLite 变量数安全边界，远低于 32766 上限） */
const IN_CHUNK = 500;

/**
 * 给定消息 id 里仍然存在的那些——「哪些消息行已被删」的唯一核对点。
 * 消费方：事件缓冲区的外键自愈（落盘遇外键失败后核对 pending 的消息行，见
 * `messages/event-buffer.ts`）。只按主键查 `messages.id`；空入参返回空集、不触库；
 * id 按 500 一批拼 `IN (?, …)`。
 */
export function listExistingMessageIds(ids: readonly string[]): Set<string> {
  const existing = new Set<string>();
  if (ids.length === 0) return existing;
  const db = getDb();
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const chunk = ids.slice(i, i + IN_CHUNK);
    const rows = db
      .prepare(`SELECT id FROM messages WHERE id IN (${chunk.map(() => '?').join(',')})`)
      .all(...chunk) as Array<{ id: string }>;
    for (const row of rows) existing.add(row.id);
  }
  return existing;
}
