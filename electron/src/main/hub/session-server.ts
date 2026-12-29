// electron/src/main/hub/session-server.ts
//
// 子节点远端会话应答器（远端会话 · 步 1，设计 2026-12-25 附录 B2）——纯逻辑，
// 端口注入（不 import electron / agent / im / storage 的运行期模块；类型可用 import type）。
// 三个方法：session.send（发言 / 插话）、session.stop（停止当前回合）、
// session.events（按 seq 向前分页拉原始事件 + 消息头 + 成员快照）。
//
// 写侧校验顺序（send）：登记（session_remote_owners）→ acceptTasks → 正文（校验单点
// validateSessionSendBody 在 hub/session-wire——主节点 session:send 的远端分支发 RPC 之前调同一个函数）；
// 读侧顺序（events）：登记 → allowGroupView → 参数归一 → 读取 → 清洗 → 成头 → 成员快照 →
// 页信封预算（fitEventsPage，hub/session-page-budget——按序列化字节做单条事件 / 正文 / 整页 / 成员清单
// 四层上限并定游标，设计 2026-12-27 §6.1）。
import { randomUUID } from 'node:crypto';
import type { RequestEnvelope, RpcErrorPayload } from './protocol';
import type { HubResponderResult } from './client';
import type { MessageRow } from '../storage/messages/repo';
import { fitEventsPage } from './session-page-budget';
import {
  SESSION_EVENTS_PAGE_MAX,
  SESSION_RPC,
  SESSION_SEND_BODY_INVALID_TEXT,
  SESSION_SEND_BODY_TOO_LARGE_TEXT,
  validateSessionSendBody,
  type SessionEventWire,
  type SessionMessageHead,
  type SessionRemoteAgent,
} from './session-wire';

/** 事件读取的原始行（端口返回，未清洗） */
export interface SessionRawEvent {
  seq: number;
  messageId: string;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

/** 消息头读取的原始行（端口返回，未投影） */
export interface SessionRawMessage {
  id: string;
  sender: string;
  source: string;
  status: 'streaming' | 'done' | 'failed' | 'aborted';
  body: string;
  createdAt: number;
}

/** 应答器端口（生产实现在 session-server-ports.ts；测试注入 fake） */
export interface SessionServerPorts {
  acceptTasks(): boolean;
  allowGroupView(): boolean;
  isRemoteOwnedSession(sessionId: string): boolean;
  /**
   * 登记表里该会话的 owner 节点 id（生产 = getRemoteOwner(sessionId)?.ownerNodeId ?? null）——
   * 请求方核对（hub 1.15 任务 6，设计 2026-12-27 §6.2）用；未登记 → null。
   */
  remoteOwnerOf(sessionId: string): string | null;
  /** 生产 = isLaneOccupied（内存活跃流 ∪ DB in_progress 兜底） */
  isTurnInFlight(sessionId: string): boolean;
  agentLabel(sender: string): { slug?: string; name?: string } | null;
  /** 会话成员快照（队长 + 成员） */
  sessionAgents(sessionId: string): SessionRemoteAgent[];
  sendRemoteMessage(input: { sessionId: string; body: string; messageId: string }): Promise<void>;
  stopSession(sessionId: string): void;
  /** 清洗前的读取；会话不存在 → null */
  readEvents(input: { sessionId: string; afterSeq: number; limit: number }): {
    events: SessionRawEvent[];
    messages: SessionRawMessage[];
    hasMore: boolean;
  } | null;
  /**
   * 单条事件超过线上上限、载荷被占位替换时的留痕（设计 §6.1 第 1 条；生产 = logger.warn，
   * 只带标识与字节数、不带载荷内容）。可选端口：不注入时照常出页。
   */
  onEventCapped?(info: {
    sessionId: string;
    seq: number;
    messageId: string;
    eventType: string;
    originalBytes: number;
  }): void;
  /**
   * 请求方不匹配的留痕（设计 2026-12-27 §6.2 的配套；生产 = logger.warn，只带 method /
   * sessionId / fromNodeId、不带正文）：hub 置位的 fromNodeId 是字符串、却不等于登记表里
   * 该会话的 owner 时调用（owner 投影读不到的 fail-closed 分支同样算不匹配）。应答仍是
   * not_found（与「未登记」同码同文，不泄露会话存在性）——这里只留痕。可选端口：不注入时
   * 行为不变。
   */
  onRequesterMismatch?(input: { method: string; sessionId: string; fromNodeId: string }): void;
}

export const SESSION_ERROR_TEXT = {
  acceptOff: '本节点已关闭任务委派接受，不受理远端会话消息',
  notFound: '会话不存在或不受理远端会话消息',
  viewOff: '本节点已关闭「允许本组查看」，不提供远端会话内容',
  // 正文两条是校验单点（validateSessionSendBody）的返回值——主节点本机拒绝同文
  bodyInvalid: SESSION_SEND_BODY_INVALID_TEXT,
  bodyTooLarge: SESSION_SEND_BODY_TOO_LARGE_TEXT,
} as const;

const DEFAULT_EVENTS_LIMIT = 200;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 剥掉指定键后加 mirror: true（复制载荷） */
function copyPayloadWithout(
  payload: Record<string, unknown>,
  strip: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!strip.has(k)) out[k] = v;
  }
  out.mirror = true;
  return out;
}

const TOOL_CALL_START_STRIP: ReadonlySet<string> = new Set([
  'isDispatch',
  'subStreamSessionId',
  'subAgentName',
  'subAgentAvatar',
]);
const TOOL_CALL_RESULT_STRIP: ReadonlySet<string> = new Set(['subStatus']);
const STEER_KEEP_KEYS = ['body', 'respond', 'receipt'] as const;

/**
 * 出口清洗（设计附录 B2）：思考事件只留类型与镜像标记；thinking_truncated 整行不发；
 * steer 剥 context；工具事件剥派发嵌套标记；保留下来的事件载荷一律加 mirror: true。
 * 返回新对象，入参不被改动。
 *
 * seq 语义 = 子节点 message_events 的事件全序键（rowid，由 session-server-ports 的
 * readEvents 投影而来）。
 */
export function sanitizeEventForWire(evt: SessionRawEvent): SessionEventWire | null {
  if (evt.eventType === 'thinking_truncated') return null;
  const payload = (evt.payload ?? {}) as Record<string, unknown>;
  let nextPayload: Record<string, unknown>;
  if (evt.eventType === 'thinking_delta' || evt.eventType === 'thinking') {
    // 思考内容永远不出子节点：载荷整体替换，只留镜像标记
    nextPayload = { mirror: true };
  } else if (evt.eventType === 'steer') {
    nextPayload = {};
    for (const key of STEER_KEEP_KEYS) {
      if (Object.prototype.hasOwnProperty.call(payload, key)) nextPayload[key] = payload[key];
    }
    nextPayload.mirror = true;
  } else if (evt.eventType === 'tool_call_start') {
    nextPayload = copyPayloadWithout(payload, TOOL_CALL_START_STRIP);
  } else if (evt.eventType === 'tool_call_result') {
    nextPayload = copyPayloadWithout(payload, TOOL_CALL_RESULT_STRIP);
  } else {
    nextPayload = copyPayloadWithout(payload, new Set());
  }
  return {
    seq: evt.seq,
    messageId: evt.messageId,
    eventType: evt.eventType,
    payload: nextPayload,
    createdAt: evt.createdAt,
  };
}

/** 消息行 → 消息头：agent 发送者经 agentLabel 解析 slug / name（返回 null 则两键都不带） */
export function projectMessageHeads(
  messages: readonly SessionRawMessage[],
  agentLabel: (sender: string) => { slug?: string; name?: string } | null,
): SessionMessageHead[] {
  return messages.map((m) => {
    const source: SessionMessageHead['source'] =
      m.source === 'local' || m.source === 'matrix' || m.source === 'hub' ? m.source : 'local';
    const head: SessionMessageHead = {
      id: m.id,
      sender: m.sender,
      source,
      status: m.status,
      body: m.body,
      createdAt: m.createdAt,
    };
    if (m.sender !== 'owner' && m.sender !== 'system') {
      const label = agentLabel(m.sender);
      if (label !== null) {
        if (typeof label.slug === 'string') head.senderSlug = label.slug;
        if (typeof label.name === 'string') head.senderName = label.name;
      }
    }
    return head;
  });
}

function normalizeAfterSeq(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  const n = Math.floor(raw);
  return n > 0 ? n : 0;
}

function normalizeLimit(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return DEFAULT_EVENTS_LIMIT;
  return Math.min(raw, SESSION_EVENTS_PAGE_MAX);
}

function err(code: RpcErrorPayload['code'], message: string): HubResponderResult {
  return { ok: false, payload: { code, message } satisfies RpcErrorPayload };
}

/**
 * 请求方核对（hub 1.15 任务 6，设计 2026-12-27 §6.2）：hub 转发 session.* 时在载荷里
 * 权威置位 fromNodeId（覆盖客户端携带值，§4.3）——置的是请求方节点 id，而登记表里该
 * 会话的 owner_node_id 正是委派发起方，两者相等才算合法请求方。载荷不带 / 非字符串 →
 * 按「缺失」处理，维持只校验已登记（旧 hub 的转发不带该键）。owner 投影读不到而登记
 * 判据为真（两判据读同一行，生产只在登记行被删的竞态分叉）→ 核对不了请求方，fail-closed
 * 按不匹配处置。返回 false = 按 not_found 拒绝（与「未登记」同码同文，不泄露会话存在性）；
 * 判定不匹配时先经可选端口 onRequesterMismatch 留痕（判定单点：三个方法共用本函数）。
 */
function requesterMatchesOwner(
  payload: Record<string, unknown>,
  sessionId: string,
  ports: SessionServerPorts,
  method: string,
): boolean {
  const fromNodeId = typeof payload.fromNodeId === 'string' ? payload.fromNodeId : null;
  if (fromNodeId === null) return true;
  const owner = ports.remoteOwnerOf(sessionId);
  if (owner !== null && owner === fromNodeId) return true;
  ports.onRequesterMismatch?.({ method, sessionId, fromNodeId });
  return false;
}

export function createSessionServer(ports: SessionServerPorts): {
  handleSessionRequest(req: RequestEnvelope): Promise<HubResponderResult>;
} {
  /**
   * 请求方核对（hub 1.15 任务 6，设计 2026-12-27 §6.2）：hub 转发 session.* 时在载荷里
   * 权威置位 fromNodeId（覆盖客户端携带值，§4.3）；子节点读到字符串就核对它等于登记表里
   * 该会话的 owner_node_id，不等按「未登记」同码同文应答（not_found，不泄露会话存在性），
   * 并经可选端口 onRequesterMismatch 留痕（判定单点 requesterMatchesOwner）。
   * 载荷不带（旧 hub）时维持只校验会话已登记——RequestEnvelope 本身仍不带请求方节点 id，
   * 信封层的请求方身份与组长 → 组员权限信任 hub 的授权。
   */
  async function handleSessionRequest(req: RequestEnvelope): Promise<HubResponderResult> {
    const p = (req.payload ?? {}) as Record<string, unknown>;
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
    switch (req.method) {
      case SESSION_RPC.send: {
        if (!ports.isRemoteOwnedSession(sessionId)) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        // 请求方不是登记的 owner → not_found（与「未登记」同码，不泄露；设计 2026-12-27 §6.2）
        if (!requesterMatchesOwner(p, sessionId, ports, req.method)) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        if (!ports.acceptTasks()) {
          return err('forbidden', SESSION_ERROR_TEXT.acceptOff);
        }
        const body = typeof p.body === 'string' ? p.body : '';
        // 正文校验单点（主节点 session:send 的远端分支发 RPC 之前调同一个函数）
        const bodyError = validateSessionSendBody(body);
        if (bodyError !== null) {
          return err('bad_request', bodyError);
        }
        const rawClientId = typeof p.clientMessageId === 'string' ? p.clientMessageId : '';
        const messageId = UUID_PATTERN.test(rawClientId) ? rawClientId : randomUUID();
        // mode 在发送之前算：发送之后车道状态就变了
        const mode: 'turn' | 'steer' = ports.isTurnInFlight(sessionId) ? 'steer' : 'turn';
        try {
          await ports.sendRemoteMessage({ sessionId, body, messageId });
        } catch (e) {
          return err('internal', e instanceof Error ? e.message : String(e));
        }
        return { ok: true, payload: { accepted: true, mode } };
      }
      case SESSION_RPC.stop: {
        if (!ports.isRemoteOwnedSession(sessionId)) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        // 请求方不是登记的 owner → not_found（同上）
        if (!requesterMatchesOwner(p, sessionId, ports, req.method)) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        ports.stopSession(sessionId);
        return { ok: true, payload: { ok: true } };
      }
      case SESSION_RPC.events: {
        if (!ports.isRemoteOwnedSession(sessionId)) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        // 请求方不是登记的 owner → not_found（同上）
        if (!requesterMatchesOwner(p, sessionId, ports, req.method)) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        if (!ports.allowGroupView()) {
          return err('forbidden', SESSION_ERROR_TEXT.viewOff);
        }
        const afterSeq = normalizeAfterSeq(p.afterSeq);
        const limit = normalizeLimit(p.limit);
        const page = ports.readEvents({ sessionId, afterSeq, limit });
        if (page === null) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        // rawPageMaxSeq 记原始行的最大序号（清洗掉的行也算）：整页都被清洗掉时游标照常前进；
        // rawSeqs 与清洗后保留的 events 等长——页预算丢了尾部事件时，游标靠它落到最后返回事件上
        //（hub/session-page-budget.ts 的 fitEventsPage）。
        const events: SessionEventWire[] = [];
        const rawSeqs: number[] = [];
        let rawPageMaxSeq = 0;
        for (const raw of page.events) {
          if (raw.seq > rawPageMaxSeq) rawPageMaxSeq = raw.seq;
          const cleaned = sanitizeEventForWire(raw);
          if (cleaned !== null) {
            events.push(cleaned);
            rawSeqs.push(raw.seq);
          }
        }
        const messages = projectMessageHeads(page.messages, (sender) => ports.agentLabel(sender));
        const agents: SessionRemoteAgent[] = ports.sessionAgents(sessionId).map((a) => ({
          slug: a.slug,
          name: a.name,
          isLeader: a.isLeader,
          modelName: a.modelName,
        }));
        const fitted = fitEventsPage({
          events,
          rawSeqs,
          messages,
          agents,
          hasMore: page.hasMore,
          rawPageMaxSeq,
        });
        const onEventCapped = ports.onEventCapped;
        if (onEventCapped !== undefined) {
          // 按引用对账：capEventForWire 对超限事件返回新对象、未超限返回入参本身；丢掉的只在尾部，
          // 返回页的第 i 条对应清洗后 events 的第 i 条
          for (let i = 0; i < fitted.events.length; i++) {
            const fittedEvent = fitted.events[i]!;
            if (fittedEvent === events[i]) continue;
            const { originalBytes } = fittedEvent.payload;
            if (typeof originalBytes !== 'number') continue; // 占位载荷必带字节数（类型收窄）
            onEventCapped({
              sessionId,
              seq: fittedEvent.seq,
              messageId: fittedEvent.messageId,
              eventType: fittedEvent.eventType,
              originalBytes,
            });
          }
        }
        // 时钟偏移校正（计划 docs/plans/2026-12-29-remote-session-clock-skew.md）：成功应答带
        // 装配完这一页后的子节点时钟，发起方按往返中点估出两机偏移。扩对象不改变 fitted.events
        // 的数组引用，上面的按引用对账（fitted.events[i] === events[i]）不受影响；fitEventsPage
        // 本身不改（session-page-budget.test.ts 有元素同一性测试）。
        return { ok: true, payload: { ...fitted, peerNow: Date.now() } };
      }
      default:
        return err('unknown_method', `节点不支持的会话方法: ${req.method}`);
    }
  }
  return { handleSessionRequest };
}

/**
 * 直落行挂钩：登记会话的 owner / system 行落库后追加一条 direct_body 事件
 * （载荷 { body }）。消息行是正本，事件只给它 rowid 位置。
 */
export function createDirectRowSink(deps: {
  isRemoteOwnedSession(sessionId: string): boolean;
  appendEvent(evt: { messageId: string; eventType: 'direct_body'; payload: { body: string } }): void;
}): (msg: MessageRow) => void {
  return (msg: MessageRow) => {
    if (msg.sender !== 'owner' && msg.sender !== 'system') return;
    if (!deps.isRemoteOwnedSession(msg.sessionId)) return;
    deps.appendEvent({
      messageId: msg.id,
      eventType: 'direct_body',
      payload: { body: msg.body },
    });
  };
}

/**
 * 启动回填：把既有委派记录（sessionId 非空）登记为远端归属会话；返回写入条数。
 * 只补缺不覆盖：已登记的会话（isRegistered 为真）直接跳过、不计入返回值——
 * 否则无 groupId 的账本记录会把 live 路径写对的 group_id 覆写成 NULL。
 */
export function backfillRemoteOwnersFromDelegations(
  records: ReadonlyArray<{ sessionId: string; byNode: string; groupId?: string }>,
  upsert: (input: { sessionId: string; ownerNodeId: string; groupId: string | null }) => void,
  isRegistered?: (sessionId: string) => boolean,
): number {
  let count = 0;
  for (const record of records) {
    if (!record.sessionId) continue;
    if (isRegistered?.(record.sessionId)) continue;
    upsert({
      sessionId: record.sessionId,
      ownerNodeId: record.byNode,
      groupId: record.groupId ?? null,
    });
    count += 1;
  }
  return count;
}
