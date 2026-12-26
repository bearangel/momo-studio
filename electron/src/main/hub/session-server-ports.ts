// electron/src/main/hub/session-server-ports.ts
//
// 子节点远端会话应答器生产端口装配（hub/session-server.ts 的 ports 实现）：
//   - 设置读取：acceptTasks / allowGroupView（与委派、view.* 同一份 kv 存储）
//   - 登记 / 发言 / 停止 / 事件读取（readEvents 直接读 message_events JOIN messages）
//   - 发言者标签与成员快照（模型名只经 member-model 解析链，不直读定义的模型列）
//   - 直落行事件化挂钩与启动回填
//
// 纪律：本模块不 import hub/index（避免成环）；hub 层能力一律由 hub/index 在调用点用。
import { getDb } from '../storage/db';
import { logger } from '../logger';
import {
  isRemoteOwnedSession,
  upsertRemoteOwner,
} from '../storage/sessions/remote-owners';
import { listSessionMembers } from '../storage/sessions/repo';
import { setInsertMessageSink } from '../storage/messages/repo';
import { insertEvent, nextSeqForMessage } from '../storage/messages/events-repo';
import { getEventBuffer } from '../agent/stream-relay';
import { isLaneOccupied } from '../agent/session-lane';
import { resolveMemberModel } from '../agent/member-model';
import { getRouterService } from '../agent/router-bootstrap';
import { sendUserMessage } from '../im/session-service';
import { createHubDelegationSettingsStore } from './delegation-settings';
import { createHubViewSettingsStore } from './view-settings';
import { createHubDelegationStore } from './delegation-store';
import {
  backfillRemoteOwnersFromDelegations,
  createDirectRowSink,
  type SessionRawEvent,
  type SessionRawMessage,
  type SessionServerPorts,
} from './session-server';
import { SESSION_EVENTS_PAGE_BYTES_MAX, type SessionRemoteAgent } from './session-wire';

interface EventSqlRow {
  seq: number;
  message_id: string;
  event_type: string;
  payload_json: string;
  created_at: number;
}

interface MessageSqlRow {
  id: string;
  sender: string;
  source: string | null;
  status: string;
  body: string;
  created_at: number;
}

interface IdentityRow {
  slug: string;
  name: string;
}

/** 成员实例 → 成员的 slug / name（定义上的展示身份；成员行或定义行不存在 → null） */
function identityOfInstance(instanceId: string): IdentityRow | null {
  const row = getDb()
    .prepare(
      `SELECT d.slug AS slug, d.name AS name
         FROM workspace_agent_members m
         JOIN agent_definitions d ON d.id = m.agent_definition_id
        WHERE m.instance_id = ?`,
    )
    .get(instanceId) as IdentityRow | undefined;
  return row ?? null;
}

/** 消息发送者（agent_user_id）→ 成员的 slug / name（解析不出 → null） */
function agentLabelOfSender(sender: string): { slug?: string; name?: string } | null {
  try {
    const row = getDb()
      .prepare(
        `SELECT d.slug AS slug, d.name AS name
           FROM workspace_agent_members m
           JOIN agent_definitions d ON d.id = m.agent_definition_id
          WHERE m.agent_user_id = ?
          LIMIT 1`,
      )
      .get(sender) as IdentityRow | undefined;
    if (!row) return null;
    const label: { slug?: string; name?: string } = {};
    if (typeof row.slug === 'string') label.slug = row.slug;
    if (typeof row.name === 'string') label.name = row.name;
    return label;
  } catch (err) {
    logger.warn('远端会话发言者标签解析失败（按无标签处理）', {
      sender,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** 会话成员快照（队长 + 成员；解析不出的成员跳过；模型名只经 resolveMemberModel） */
function sessionAgentsOf(sessionId: string): SessionRemoteAgent[] {
  const out: SessionRemoteAgent[] = [];
  for (const member of listSessionMembers(sessionId)) {
    let identity: IdentityRow | null;
    try {
      identity = identityOfInstance(member.instanceId);
    } catch (err) {
      logger.warn('远端会话成员身份解析失败（跳过该成员）', {
        sessionId,
        instanceId: member.instanceId,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!identity) continue;
    let modelName: string | null = null;
    try {
      modelName = resolveMemberModel(member.instanceId)?.modelName ?? null;
    } catch (err) {
      logger.warn('远端会话成员模型解析失败（modelName 置空）', {
        sessionId,
        instanceId: member.instanceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    out.push({
      slug: identity.slug,
      name: identity.name,
      isLeader: member.isLeader,
      modelName,
    });
  }
  return out;
}

/**
 * 事件读取（清洗前）：
 *   - 会话不在 sessions 表 → null
 *   - 事件按 message_events 的事件全序键（rowid 投影为 seq——message_events.seq
 *     是单条消息内的序号、不是跨消息全序，不能当分页游标）向前读 limit + 1 行判 hasMore
 *   - 字节上限按 payload_json.length 累计；加当前这条将超过上限时在当前这条之前截断
 *     （当前这条留到下一页，hasMore 为真）；页内一条都没有时不截断（每次至少前进一条）
 *   - messages = 返回事件所属消息的全部行（按 created_at 升序）
 */
function readEventsFromDb(input: {
  sessionId: string;
  afterSeq: number;
  limit: number;
}): { events: SessionRawEvent[]; messages: SessionRawMessage[]; hasMore: boolean } | null {
  const db = getDb();
  const sessionRow = db
    .prepare('SELECT id FROM sessions WHERE id = ?')
    .get(input.sessionId) as { id: string } | undefined;
  if (!sessionRow) return null;

  const rows = db
    .prepare(
      `SELECT e.rowid AS seq, e.message_id AS message_id, e.event_type AS event_type,
              e.payload_json AS payload_json, e.created_at AS created_at
         FROM message_events e JOIN messages m ON m.id = e.message_id
        WHERE m.session_id = ? AND e.rowid > ?
        ORDER BY e.rowid ASC LIMIT ?`,
    )
    .all(input.sessionId, input.afterSeq, input.limit + 1) as EventSqlRow[];

  let hasMore = rows.length > input.limit;
  const considered = rows.slice(0, input.limit);
  const page: EventSqlRow[] = [];
  let bytes = 0;
  for (const row of considered) {
    const rowBytes = row.payload_json.length;
    if (page.length > 0 && bytes + rowBytes > SESSION_EVENTS_PAGE_BYTES_MAX) {
      hasMore = true;
      break;
    }
    page.push(row);
    bytes += rowBytes;
  }

  const events: SessionRawEvent[] = page.map((row) => {
    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.payload_json);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      // 脏载荷按空对象回落（故障数据不炸分页），留 warn 痕
      logger.warn('远端会话事件载荷解析失败（按空对象回落）', {
        messageId: row.message_id,
        seq: row.seq,
      });
    }
    return {
      seq: row.seq,
      messageId: row.message_id,
      eventType: row.event_type,
      payload,
      createdAt: row.created_at,
    };
  });

  const messageIds = [...new Set(page.map((row) => row.message_id))];
  let messages: SessionRawMessage[] = [];
  if (messageIds.length > 0) {
    const placeholders = messageIds.map(() => '?').join(',');
    const msgRows = db
      .prepare(
        `SELECT id, sender, source, status, body, created_at
           FROM messages WHERE id IN (${placeholders})
          ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...messageIds) as MessageSqlRow[];
    messages = msgRows.map((r) => ({
      id: r.id,
      sender: r.sender,
      source: r.source ?? 'local',
      status: r.status as SessionRawMessage['status'],
      body: r.body,
      createdAt: r.created_at,
    }));
  }

  return { events, messages, hasMore };
}

/** 生产端口装配（每次取用现读设置——开关即时生效） */
export function sessionServerPorts(): SessionServerPorts {
  return {
    acceptTasks: () => createHubDelegationSettingsStore(getDb()).read().acceptTasks,
    allowGroupView: () => createHubViewSettingsStore(getDb()).read().allowGroupView,
    isRemoteOwnedSession,
    isTurnInFlight: isLaneOccupied,
    agentLabel: agentLabelOfSender,
    sessionAgents: sessionAgentsOf,
    sendRemoteMessage: async ({ sessionId, body, messageId }) => {
      await sendUserMessage({ sessionId, body, messageId, remoteOrigin: true });
    },
    stopSession: (sessionId) => {
      getRouterService()?.stopAll(sessionId);
    },
    readEvents: readEventsFromDb,
  };
}

/**
 * 装直落行挂钩（登记会话的 owner / system 行落库后追加 direct_body 事件，
 * 经全局事件缓冲落盘）。返回拆卸函数（测试用；生产随进程生命周期）。
 */
export function wireDirectRowSink(): () => void {
  const sink = createDirectRowSink({
    isRemoteOwnedSession,
    appendEvent: (evt) => {
      getEventBuffer().append(evt);
    },
  });
  setInsertMessageSink(sink);
  return () => setInsertMessageSink(null);
}

/**
 * 启动回填：既有委派记录里 sessionId 非空的登记为远端归属会话
 * （ownerNodeId = byNode，groupId = 记录上的组归属 ?? null）。返回写入条数。
 *
 * 只补缺不覆盖、逐条容错：已登记的跳过（不覆写 live 路径写对的 group_id）；
 * 会话已删的记录跳过（否则外键失败会打断启动）；单条失败 warn 后继续。
 */
export function backfillRemoteOwners(): number {
  const db = getDb();
  const records = createHubDelegationStore(db).list();
  const sessionExists = db.prepare('SELECT 1 AS hit FROM sessions WHERE id = ?');
  const liveRecords = records.filter((record) => {
    if (!record.sessionId) return true;
    if (isRemoteOwnedSession(record.sessionId)) return true; // 纯函数按已登记跳过
    if (sessionExists.get(record.sessionId) !== undefined) return true;
    logger.warn('远端归属回填跳过已删会话', {
      taskId: record.taskId,
      sessionId: record.sessionId,
    });
    return false;
  });
  let written = 0;
  backfillRemoteOwnersFromDelegations(
    liveRecords,
    (input) => {
      try {
        upsertRemoteOwner(input);
        written += 1;
      } catch (err) {
        logger.warn('远端归属回填失败（跳过该条继续）', {
          sessionId: input.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    isRemoteOwnedSession,
  );
  return written;
}

/**
 * 存量直落行补事件：已登记会话里没有任何事件的 owner / system 行各补一条
 * direct_body（payload.body = 行正文，seq 按该消息算 = 0）。幂等：只处理零事件的行。
 */
export function backfillDirectBodyEvents(): number {
  const rows = getDb()
    .prepare(
      `SELECT m.id AS id, m.body AS body
         FROM messages m
         JOIN session_remote_owners o ON o.session_id = m.session_id
        WHERE m.sender IN ('owner', 'system')
          AND NOT EXISTS (SELECT 1 FROM message_events e WHERE e.message_id = m.id)
        ORDER BY m.rowid ASC`,
    )
    .all() as Array<{ id: string; body: string }>;
  let inserted = 0;
  for (const row of rows) {
    try {
      insertEvent({
        messageId: row.id,
        seq: nextSeqForMessage(row.id),
        eventType: 'direct_body',
        payload: { body: row.body },
      });
      inserted += 1;
    } catch (err) {
      logger.warn('存量直落行补 direct_body 失败（跳过该行继续）', {
        messageId: row.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return inserted;
}

/**
 * 启动子节点远端会话侧（initHub 调用的单点）：装直落行挂钩 → 登记回填 →
 * 存量直落行补 direct_body。各自 try/catch + warn，任何失败都不挡 hub 连接启动。
 */
export function bootRemoteSessionChildSide(): void {
  try {
    wireDirectRowSink();
  } catch (err) {
    logger.warn('远端会话直落行挂钩安装失败（不阻塞启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    backfillRemoteOwners();
  } catch (err) {
    logger.warn('远端归属回填失败（不阻塞启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    backfillDirectBodyEvents();
  } catch (err) {
    logger.warn('存量直落行补 direct_body 失败（不阻塞启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
