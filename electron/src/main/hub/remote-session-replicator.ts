// electron/src/main/hub/remote-session-replicator.ts
//
// 远端事件复制器（远端会话 · 步 1，设计 2026-12-25 附录 B3）——纯逻辑、端口注入：
// 一页 session.events 应答（消息头 + 原始事件）→ 本地 messages / message_events 行。
// 不 import electron / storage / agent / im 的运行期模块；所有读写经 ReplicatorPorts。
// 不推进 last_remote_seq、不做任何推送、不包整页事务（引擎靠幂等重投兜底）。
import type { insertMessage, MessageRow } from '../storage/messages/repo';
import type { MessageEventRow } from '../storage/messages/events-repo';
import type { RemoteBindingRow } from '../storage/sessions/remote-bindings';
import type { SessionEventsRes, SessionMessageHead } from './session-wire';

export interface ReplicatorPorts {
  getMessage(id: string): MessageRow | null;
  insertMessage(input: Parameters<typeof insertMessage>[0]): MessageRow;
  updateMessageStatus(id: string, status: MessageRow['status'], body?: string): void;
  appendEvent(evt: {
    messageId: string;
    eventType: MessageEventRow['eventType'];
    payload: Record<string, unknown>;
  }): void;
  lastRemoteSeqOf(messageId: string): number | null;
  maxMessageCreatedAt(sessionId: string): number | null;
  /** 会话内镜像行（source='hub'）的最大 created_at——带 peerOffsetMs 时的单调钳制游标（只看镜像行） */
  maxReplicatedCreatedAt(sessionId: string): number | null;
  hasSystemRowEndingWith(sessionId: string, suffix: string): boolean;
  workspaceIdOfSession(sessionId: string): string | null;
}

/**
 * 本轮是否「首次同步」（绑定行 history_exhausted 为假）。
 * peerOffsetMs = 对端时钟偏移（对端快为正，对端慢为负）：带时每个头的落库时间换算到
 * 本机时间帧（对端时刻 − 偏移），且单调钳制游标只看镜像行；不带时逐字维持旧规则。
 * 契约：有限整数毫秒。唯一的生产者是引擎（按 peerNow − round((t0 + t1) / 2) 算出）；
 * 非有限 / 非整数的值由上游丢弃，不在这里守卫。
 */
export interface ReplicateOptions {
  firstSync: boolean;
  peerOffsetMs?: number;
}

export interface ReplicateResult {
  maxSeq: number;
  touchedMessageIds: string[];
}

/** 镜像行的流会话 id 前缀（`s-remote-<对端消息 id>`，不沿用嵌套行） */
export const REMOTE_STREAM_PREFIX = 's-remote-';
/** 主节点发补充指令时落在系统行正文前的前缀（首次同步旧指令去重比对用） */
export const REMOTE_LEADER_HINT_PREFIX = '【发起方指令】';

const MIRROR_MESSAGE_EVENT_TYPE = 'm.room.message';

function isTerminalStatus(status: MessageRow['status']): boolean {
  return status === 'done' || status === 'failed' || status === 'aborted';
}

/**
 * 对端消息头 → 本地 sender（设计附录 B3 发送者映射表）：
 *   - system → system
 *   - owner + source:'hub'（经 session.send 发来，含主节点自己发的）→ owner
 *   - owner + 其它来源（含 source 缺键 / 不在并集里）→ remote-operator:<节点 id>
 *   - 其余（agent）→ remote-agent:<senderSlug ?? senderName ?? unknown>
 */
export function remoteSenderOf(head: SessionMessageHead, nodeId: string | null): string {
  if (head.sender === 'system') return 'system';
  if (head.sender === 'owner') {
    if (head.source === 'hub') return 'owner';
    return `remote-operator:${nodeId ?? 'unknown'}`;
  }
  const label =
    head.senderSlug !== undefined && head.senderSlug !== ''
      ? head.senderSlug
      : head.senderName !== undefined && head.senderName !== ''
        ? head.senderName
        : 'unknown';
  return `remote-agent:${label}`;
}

/**
 * 复制一页原始事件到本地行。
 *
 * 顺序：先按头建 / 更新 messages 行（按 createdAt 升序），再按 seq 升序逐事件落
 * message_events。幂等：同一页重投无副作用（行已在不动、remoteSeq 不大于水位不落）。
 * 对端的嵌套子 agent 行平铺复制（parentStreamSessionId 恒空）。
 */
export function replicateEvents(
  binding: RemoteBindingRow,
  page: SessionEventsRes,
  opts: ReplicateOptions,
  ports: ReplicatorPorts,
): ReplicateResult {
  // maxSeq 取页内全部事件的最大 seq（含 direct_body 与因去重跳过的）——引擎的推进锚点
  let maxSeq = 0;
  for (const evt of page.events) {
    if (evt.seq > maxSeq) maxSeq = evt.seq;
  }

  const touched: string[] = [];
  const touchedSet = new Set<string>();
  const markTouched = (id: string): void => {
    if (touchedSet.has(id)) return;
    touchedSet.add(id);
    touched.push(id);
  };

  // 时间钳制的游标每次调用重算一次；firstSync 时不用它（换算后的对端时间直接落库）。
  // 带 peerOffsetMs（时钟偏移校正，设计附录 C）时只看镜像行（source='hub'）——本机行的
  // created_at 与换算后的对端时间不同帧，混进游标会把换算后的行全部钳到本机行之后；
  // 不带时维持旧规则（全会话最大值）。选型看值是不是 undefined（键恒在，引擎恒传这个键、
  // 旧对端的值是 undefined），不看数值真值（peerOffsetMs: 0 也算带）。
  const hasPeerOffset = opts.peerOffsetMs !== undefined;
  let cursor = opts.firstSync
    ? 0
    : hasPeerOffset
      ? (ports.maxReplicatedCreatedAt(binding.sessionId) ?? 0)
      : (ports.maxMessageCreatedAt(binding.sessionId) ?? 0);
  // 首次同步旧指令去重跳过的消息 id：该消息的事件也不落
  const skippedForDedup = new Set<string>();

  // 1. 先按头建 / 更新行（按 createdAt 升序）
  const heads = [...page.messages].sort((a, b) => a.createdAt - b.createdAt);
  for (const head of heads) {
    const existing = ports.getMessage(head.id);
    if (existing !== null) {
      // 主节点自己写的 owner 行（正文与时间都是本机的）：头不改写它
      if (head.sender === 'owner' && head.source === 'hub' && existing.sender === 'owner') {
        continue;
      }
      // 其余已有行：status 只朝终态走，到终态时写上正文；本地已终态则不动
      if (!isTerminalStatus(existing.status) && isTerminalStatus(head.status)) {
        ports.updateMessageStatus(head.id, head.status, head.body);
        markTouched(head.id);
      }
      continue;
    }
    if (
      opts.firstSync &&
      head.sender === 'owner' &&
      head.source === 'hub' &&
      ports.hasSystemRowEndingWith(binding.sessionId, REMOTE_LEADER_HINT_PREFIX + head.body)
    ) {
      skippedForDedup.add(head.id);
      continue;
    }
    const terminal = isTerminalStatus(head.status);
    // 对端时间 → 本机时间帧：本机时刻 = 对端时刻 − 对端偏移（对端快为正）。
    // 不带偏移时 peerLocal === head.createdAt，逐字等于旧规则。
    const peerLocal = head.createdAt - (opts.peerOffsetMs ?? 0);
    const createdAt = opts.firstSync ? peerLocal : peerLocal > cursor ? peerLocal : cursor + 1;
    if (!opts.firstSync) cursor = createdAt;
    ports.insertMessage({
      id: head.id,
      sessionId: binding.sessionId,
      sender: remoteSenderOf(head, binding.nodeId),
      eventType: MIRROR_MESSAGE_EVENT_TYPE,
      body: terminal ? head.body : '',
      streamSessionId: `${REMOTE_STREAM_PREFIX}${head.id}`,
      parentStreamSessionId: null,
      workspaceId: ports.workspaceIdOfSession(binding.sessionId),
      source: 'hub',
      status: head.status,
      createdAt,
    });
    markTouched(head.id);
  }

  // 2. 再按 seq 升序逐事件落
  const events = [...page.events].sort((a, b) => a.seq - b.seq);
  const lastSeqCache = new Map<string, number>();
  const localRowCache = new Map<string, boolean>();
  for (const evt of events) {
    // 直落行由消息头建行，事件本身不落
    if (evt.eventType === 'direct_body') continue;
    if (skippedForDedup.has(evt.messageId)) continue;
    let localExists = localRowCache.get(evt.messageId);
    if (localExists === undefined) {
      localExists = ports.getMessage(evt.messageId) !== null;
      localRowCache.set(evt.messageId, localExists);
    }
    if (!localExists) continue;
    let last = lastSeqCache.get(evt.messageId);
    if (last === undefined) {
      last = ports.lastRemoteSeqOf(evt.messageId) ?? 0;
      lastSeqCache.set(evt.messageId, last);
    }
    if (evt.seq <= last) continue;
    ports.appendEvent({
      messageId: evt.messageId,
      eventType: evt.eventType as MessageEventRow['eventType'],
      payload: { ...evt.payload, mirror: true, remoteSeq: evt.seq },
    });
    lastSeqCache.set(evt.messageId, evt.seq);
    markTouched(evt.messageId);
  }

  return { maxSeq, touchedMessageIds: touched };
}
