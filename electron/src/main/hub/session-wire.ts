// electron/src/main/hub/session-wire.ts
//
// 远端会话私有 wire 契约（协议 1.15 的 studio 侧本地镜像）——叶子模块：常量、类型、
// 两个应答解析函数（parseSessionEventsResponse / parseSessionSendResponse）与发言正文
// 校验函数（validateSessionSendBody），不 import 任何带副作用的东西。
//
// 单源指针：momo-hub 协议 1.15 的 session.* 通道与 remoteView 扩展帧；类型经
// ./protocol 取（本仓纪律：协议引用一律经 hub/protocol.ts，不直接写
// 'momo-hub-protocol' 字面量）。pin 后续升级时按本指针核对 hub 侧值漂移——
// 常量漂移由同步锁机械把关：tests/hub/session-wire-sync.test.ts（pin 升级后自动生效）。
import type { ViewFrame } from './protocol';

/** session.* 通道所需最低协议 minor（握手版本门四象限判定用）。 */
export const SESSION_RPC_REQUIRED_MINOR = 15;
/** 会话发言正文字节上限（32 KiB，按 UTF-8 字节计）；超出由发送侧拒绝。 */
export const SESSION_SEND_BODY_MAX = 32 * 1024;
/** 远端会话发言正文校验的人话错误——空白正文（子节点应答器 bad_request 与主节点本机拒绝同文）。 */
export const SESSION_SEND_BODY_INVALID_TEXT = '消息正文不能为空';
/** 远端会话发言正文校验的人话错误——超上限（同上）。 */
export const SESSION_SEND_BODY_TOO_LARGE_TEXT = '消息正文超过上限（32 KiB）';

/**
 * 远端会话发言正文合法吗——校验单点（终审修复波 F6）：子节点应答器（session.send 的
 * bad_request）与主节点 session:send 的远端分支（发 RPC 之前本机拒绝）都调它，不各写一份。
 * 口径：trim 后非空、UTF-8 字节数 ≤ SESSION_SEND_BODY_MAX。合法 → null；非法 → 人话错误。
 */
export function validateSessionSendBody(body: string): string | null {
  if (body.trim() === '') return SESSION_SEND_BODY_INVALID_TEXT;
  if (Buffer.byteLength(body, 'utf8') > SESSION_SEND_BODY_MAX) return SESSION_SEND_BODY_TOO_LARGE_TEXT;
  return null;
}
/** session.events 单页事件条数上界（limit 钳制上限）。 */
export const SESSION_EVENTS_PAGE_MAX = 500;
/**
 * session.events 单页事件载荷累计上界（2 MiB）。studio 侧有两处记账，各与本值成另一套口径
 * （不是本值「更严」的变体；设计 2026-12-27 §6.1）：
 *   - studio 的数据库层粗筛（session-server-ports.ts 的 readEventsFromDb）按 payload_json 的 UTF-8
 *     字节数累计——不含事件信封，且首条事件豁免（页内一条都没有时不截断，每次至少前进一条）；
 *   - studio 的线上口径落在 session-page-budget.ts：单条事件按序列化后的字节计（SESSION_EVENT_WIRE_MAX）、
 *     整页按应答载荷序列化后的字节计（SESSION_EVENTS_PAGE_ENVELOPE_MAX，2.5 MiB）——线上事件合计
 *     可到约 2.5 MiB，并不比本值严。
 * 协议包单源的定义是「每条事件序列化后的 UTF-8 字节数之和」。
 */
export const SESSION_EVENTS_PAGE_BYTES_MAX = 2 * 1024 * 1024;
/**
 * session.events 单页信封预算：整个应答载荷（{ events, messages, agents, hasMore, pageMaxSeq }）
 * 序列化后的 UTF-8 字节数 ≤ 此值（多事件页，§6.1）。
 */
export const SESSION_EVENTS_PAGE_ENVELOPE_MAX = 2_621_440; // 2.5 MiB
/** 单条消息头正文的线上上限（JSON.stringify(body) 的 UTF-8 字节数；超出截断并带 bodyTruncated）。 */
export const SESSION_HEAD_BODY_MAX = 512 * 1024;
/** 单条事件序列化后的线上上限（UTF-8 字节；超出以占位载荷替换，§6.1）。 */
export const SESSION_EVENT_WIRE_MAX = 2 * 1024 * 1024;
/** session.events 应答里成员清单的条数上限（超出截断）。 */
export const SESSION_AGENTS_MAX = 64;
/** 会话链路私有方法名（信封 method 字段值）——与 hub 对齐。 */
export const SESSION_RPC = {
  /** 主节点 → 目标节点：向远端会话发言（或插话）。 */
  send: 'session.send',
  /** 主节点 → 目标节点：停止远端会话当前回合。 */
  stop: 'session.stop',
  /** 主节点 → 目标节点：按 seq 拉取远端会话原始事件页（单一向前方向）。 */
  events: 'session.events',
} as const;

/** 远端会话成员信息（用于对端/主节点展示对象胶囊与模型名）。 */
export interface SessionRemoteAgent {
  slug: string;
  name: string;
  isLeader: boolean;
  modelName: string | null;
}

/** session.send 请求载荷（groupId 可选：节点直连路由的绑定行 group_id 为空串、不带该键）。 */
export interface SessionSendReq {
  /** hub 权威置位：发起该请求的节点 id（hub 转发时写入并覆盖客户端携带值；客户端不得依赖自己填的值）。 */
  fromNodeId?: string;
  groupId?: string;
  targetNodeId: string;
  sessionId: string;
  body: string;
  clientMessageId: string;
}

/** session.send 应答载荷。 */
export interface SessionSendRes {
  accepted: true;
  /** 'turn' = 新回合；'steer' = 当前回合内插话。 */
  mode?: 'turn' | 'steer';
  agents?: SessionRemoteAgent[];
}

/** session.stop 请求载荷（groupId 可选，同 session.send）。 */
export interface SessionStopReq {
  /** hub 权威置位：发起该请求的节点 id（hub 转发时写入并覆盖客户端携带值；客户端不得依赖自己填的值）。 */
  fromNodeId?: string;
  groupId?: string;
  targetNodeId: string;
  sessionId: string;
}

/** session.stop 应答载荷。 */
export interface SessionStopRes {
  ok: true;
}

/** session.events 请求载荷（afterSeq 缺省 0，limit 钳到 [1, 500]；groupId 可选，同 session.send）。 */
export interface SessionEventsReq {
  /** hub 权威置位：发起该请求的节点 id（hub 转发时写入并覆盖客户端携带值；客户端不得依赖自己填的值）。 */
  fromNodeId?: string;
  groupId?: string;
  targetNodeId: string;
  sessionId: string;
  afterSeq?: number;
  limit: number;
}

/**
 * session.events 单条原始事件。seq = 子节点 message_events 事件全序键（rowid）的投影——
 * 由 session-server-ports 的 readEvents 投影而来；表里的 seq 列是单条消息内的序号、
 * 不是跨消息全序，线协议里的 seq / afterSeq 指的都是 rowid。
 */
export interface SessionEventWire {
  seq: number;
  messageId: string;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

/** session.events 消息头（返回事件所属消息的一行）。 */
export interface SessionMessageHead {
  id: string;
  sender: string;
  senderSlug?: string;
  senderName?: string;
  source: 'local' | 'matrix' | 'hub';
  status: 'streaming' | 'done' | 'failed' | 'aborted';
  body: string;
  createdAt: number;
  /** 正文在线上被截断（超过 SESSION_HEAD_BODY_MAX）时为真——主节点副本是有损显示副本。 */
  bodyTruncated?: boolean;
}

/** session.events 应答载荷。 */
export interface SessionEventsRes {
  events: SessionEventWire[];
  messages: SessionMessageHead[];
  agents: SessionRemoteAgent[];
  hasMore: boolean;
  /** 本页推进游标的序号：没丢事件时为原始行（截断之后、清洗之前）的最大序号；丢了尾部事件时为最后一个返回事件对应的原始序号；空页为 0 */
  pageMaxSeq: number;
  /** 子节点装配完这一页后的时钟（毫秒整数）；旧子节点不带 */
  peerNow?: number;
}

/** session.events 应答解析结果：形状不成形 → code 恒为 'malformed'（RPC 失败不走这里）。 */
export type ParsedSessionEvents =
  | { ok: true; page: SessionEventsRes }
  | { ok: false; code: string; message: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function malformed(message: string): ParsedSessionEvents {
  return { ok: false, code: 'malformed', message };
}

const HEAD_STATUSES: ReadonlySet<string> = new Set(['streaming', 'done', 'failed', 'aborted']);
const HEAD_SOURCES: ReadonlySet<string> = new Set(['local', 'matrix', 'hub']);

/**
 * 解析 session.events 应答载荷（hubRequest 兑现出来的是应答器 payload——页对象本身；
 * 兼容 { ok:true, payload:<页> } 形态只为防御与测试）。RPC 失败不会走到这里——
 * hubRequest 以 RpcRemoteError 拒绝。
 *
 * 纪律：只有结构不成形才判 malformed；未知 eventType 原样通过（向前兼容）；
 * 消息头 source 缺键或不在并集里按非 hub 归一为 'local'。
 */
export function parseSessionEventsResponse(raw: unknown): ParsedSessionEvents {
  let candidate: unknown = raw;
  if (isPlainObject(raw) && Object.prototype.hasOwnProperty.call(raw, 'ok')) {
    if (raw.ok !== true) return malformed('session.events 应答不是成功结果');
    candidate = raw.payload;
  }
  if (!isPlainObject(candidate)) return malformed('session.events 应答不是对象');
  if (!Array.isArray(candidate.events)) return malformed('session.events 应答的 events 不是数组');
  if (!Array.isArray(candidate.messages)) return malformed('session.events 应答的 messages 不是数组');
  if (!Array.isArray(candidate.agents)) return malformed('session.events 应答的 agents 不是数组');
  if (typeof candidate.hasMore !== 'boolean') return malformed('session.events 应答的 hasMore 不是布尔值');

  let declaredPageMaxSeq: number | null = null;
  if (Object.prototype.hasOwnProperty.call(candidate, 'pageMaxSeq')) {
    const rawMax = candidate.pageMaxSeq;
    if (typeof rawMax !== 'number' || !Number.isSafeInteger(rawMax) || rawMax < 0) {
      return malformed('session.events 应答的 pageMaxSeq 不是非负的安全整数');
    }
    declaredPageMaxSeq = rawMax;
  }

  const events: SessionEventWire[] = [];
  let eventsMaxSeq = 0;
  for (const item of candidate.events) {
    if (!isPlainObject(item)) return malformed('session.events 事件不是对象');
    const { seq, messageId, eventType, payload, createdAt } = item;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) {
      return malformed('session.events 事件的 seq 不是正的安全整数');
    }
    if (seq > eventsMaxSeq) eventsMaxSeq = seq;
    if (typeof messageId !== 'string' || messageId === '') {
      return malformed('session.events 事件的 messageId 为空');
    }
    if (typeof eventType !== 'string' || eventType === '') {
      return malformed('session.events 事件的 eventType 为空');
    }
    if (!isPlainObject(payload)) return malformed('session.events 事件的 payload 不是普通对象');
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
      return malformed('session.events 事件的 createdAt 不是数字');
    }
    events.push({ seq, messageId, eventType, payload, createdAt });
  }

  const messages: SessionMessageHead[] = [];
  for (const item of candidate.messages) {
    if (!isPlainObject(item)) return malformed('session.events 消息头不是对象');
    const { id, sender, senderSlug, senderName, source, status, body, createdAt, bodyTruncated } = item;
    if (typeof id !== 'string' || id === '') return malformed('session.events 消息头 id 为空');
    if (typeof sender !== 'string') return malformed('session.events 消息头 sender 不是字符串');
    if (typeof status !== 'string' || !HEAD_STATUSES.has(status)) {
      return malformed('session.events 消息头 status 非法');
    }
    if (typeof body !== 'string') return malformed('session.events 消息头 body 不是字符串');
    if (bodyTruncated !== undefined && typeof bodyTruncated !== 'boolean') {
      return malformed('session.events 消息头 bodyTruncated 不是布尔值');
    }
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
      return malformed('session.events 消息头 createdAt 不是数字');
    }
    const head: SessionMessageHead = {
      id,
      sender,
      source:
        typeof source === 'string' && HEAD_SOURCES.has(source)
          ? (source as SessionMessageHead['source'])
          : 'local',
      status: status as SessionMessageHead['status'],
      body,
      createdAt,
    };
    if (typeof senderSlug === 'string') head.senderSlug = senderSlug;
    if (typeof senderName === 'string') head.senderName = senderName;
    if (typeof bodyTruncated === 'boolean') head.bodyTruncated = bodyTruncated;
    messages.push(head);
  }

  const agents: SessionRemoteAgent[] = [];
  for (const item of candidate.agents) {
    if (!isPlainObject(item)) return malformed('session.events 成员项不是对象');
    const { slug, name, isLeader, modelName } = item;
    if (typeof slug !== 'string' || slug === '') return malformed('session.events 成员 slug 为空');
    if (typeof name !== 'string') return malformed('session.events 成员 name 不是字符串');
    if (typeof isLeader !== 'boolean') return malformed('session.events 成员 isLeader 不是布尔值');
    if (modelName !== null && typeof modelName !== 'string') {
      return malformed('session.events 成员 modelName 非法');
    }
    agents.push({ slug, name, isLeader, modelName });
  }

  const page: SessionEventsRes = {
    events,
    messages,
    agents,
    hasMore: candidate.hasMore,
    pageMaxSeq: declaredPageMaxSeq ?? eventsMaxSeq,
  };
  // 可选字段 peerNow（时钟偏移校正）：既有形状校验全部通过之后才看它。非负安全整数才
  // 带出；其余（缺键 / 浮点 / 字符串 / 负数 / 超出安全整数）静默丢弃、页不判畸形——
  // 旧子节点不带这个字段，个别的坏值不值得让整页失败
  const rawPeerNow = candidate.peerNow;
  if (typeof rawPeerNow === 'number' && Number.isSafeInteger(rawPeerNow) && rawPeerNow >= 0) {
    // 一致性闸（设计附录 C.5）：诚实子节点装配应答时页内每个头的 createdAt ≤ 装配时刻
    //（peerNow 在装配结束时取）——任一头晚于它说明这个值不自洽（时钟回拨 / 伪造），
    // 按「无偏移」处理：静默丢弃该字段、页不判畸形。真实的大时差不受影响（头的时刻
    // 都在装配时刻之前）。
    const peerNow = rawPeerNow;
    if (messages.every((head) => head.createdAt <= peerNow)) {
      page.peerNow = peerNow;
    }
  }
  return { ok: true, page };
}

/** session.send 应答解析结果：形状不成形 → code 恒为 'malformed'（RPC 失败不走这里）。 */
export type ParsedSessionSend =
  | { ok: true; mode?: 'turn' | 'steer' }
  | { ok: false; code: 'malformed'; message: string };

function sendMalformed(message: string): ParsedSessionSend {
  return { ok: false, code: 'malformed', message };
}

/**
 * 解析 session.send 应答载荷（hubRequest 兑现出来的是应答器 payload——{ accepted:true, mode? }；
 * 兼容 { ok:true, payload:<应答> } 形态只为防御与测试）。RPC 失败不会走到这里——
 * hubRequest 以 RpcRemoteError 拒绝。
 */
export function parseSessionSendResponse(raw: unknown): ParsedSessionSend {
  let candidate: unknown = raw;
  if (isPlainObject(raw) && Object.prototype.hasOwnProperty.call(raw, 'ok')) {
    if (raw.ok !== true) return sendMalformed('session.send 应答不是成功结果');
    candidate = raw.payload;
  }
  if (!isPlainObject(candidate)) return sendMalformed('session.send 应答不是对象');
  if (candidate.accepted !== true) {
    return sendMalformed('session.send 应答的 accepted 不是 true');
  }
  if (Object.prototype.hasOwnProperty.call(candidate, 'mode') && candidate.mode !== undefined) {
    if (candidate.mode !== 'turn' && candidate.mode !== 'steer') {
      return sendMalformed('session.send 应答的 mode 非法');
    }
    return { ok: true, mode: candidate.mode };
  }
  return { ok: true };
}

/** 远端扩展 view 帧的 kind 集合（协议 1.15 在 ViewFrame 基础之上扩展）。 */
export type RemoteViewFrameKind = 'text' | 'tool' | 'user' | 'steer' | 'message' | 'thinking';

/**
 * 远端扩展 view 帧（协议 1.15 的 studio 侧类型镜像）：在 ViewFrame 之上加消息归属与
 * 终态字段。步 1 的数据通道不走帧——主节点按事件序号复制子节点的原始事件
 * （session.events，复制器 hub/remote-session-replicator.ts）。RemoteViewFrame 本身仍是子节点
 * view.* 应答器的在用帧类型（hub/view-server.ts、hub/view-frames.ts）；没有生产消费者的是
 * RemoteViewFrameKind 里 'message' / 'thinking' 两个扩展 kind 与 view-frames.ts 的 ext 分支
 * （默认关闭，去留随步 2 / 步 3 的设计定）。
 */
export interface RemoteViewFrame extends Omit<ViewFrame, 'kind'> {
  kind: RemoteViewFrameKind;
  messageId?: string;
  senderSlug?: string;
  senderName?: string;
  origin?: 'owner' | 'local';
  system?: boolean;
  status?: 'streaming' | 'done' | 'failed' | 'aborted';
  error?: string;
}

// ── 转发超时（设计稿 §5.4，非 §4.2 的线上契约——排在 §4.2 的常量与类型之后）──
/** hub 转发 session.events 的缺省超时（目标挂起不答的兜底结算；studio 引擎的请求超时按它推导）。 */
export const SESSION_EVENTS_FORWARD_TIMEOUT_MS = 30_000;
/** hub 转发 session.send / session.stop 的缺省超时（同上兜底结算）。 */
export const SESSION_CONTROL_FORWARD_TIMEOUT_MS = 15_000;
