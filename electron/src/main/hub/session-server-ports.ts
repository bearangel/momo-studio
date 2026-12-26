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
      // 脏载荷按空对象（故障数据不炸分页）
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
 */
export function backfillRemoteOwners(): number {
  const records = createHubDelegationStore(getDb()).list();
  return backfillRemoteOwnersFromDelegations(records, upsertRemoteOwner);
}
