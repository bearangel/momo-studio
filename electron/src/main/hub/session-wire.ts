// electron/src/main/hub/session-wire.ts
//
// 远端会话私有 wire 契约（协议 1.15 面与 1.16 面的 studio 侧本地镜像）——叶子模块：
// 常量、类型、两个应答解析函数（parseSessionEventsResponse / parseSessionSendResponse）
// 与发言正文校验函数（validateSessionSendBody），不 import 任何带副作用的东西。
//
// 单源指针：momo-hub 协议 1.15 / 1.16 的 session.* 通道与 remoteView 扩展帧；类型经
// ./protocol 取（本仓纪律：协议引用一律经 hub/protocol.ts，不直接写
// 'momo-hub-protocol' 字面量）。pin 后续升级时按本指针核对 hub 侧值漂移——常量漂移由
// 同步锁机械把关：tests/hub/session-wire-sync.test.ts（按协议 minor 拆面：1.15 面
// pin ≥ 1.15 即生效，1.16 面按 protocolSupports(自报版本, 16) 在 pin 升级后自动生效）。
// pin 未升前 1.16 面的事件名协议包 EVT 里还没有，先落本地镜像 SESSION_EVENT_NAMES
// （delegation-wire.ts 的 EVT_CONTINUED 同款理由），升级后与协议包 EVT 逐值对齐。
import type { InterventionAnswer, InterventionRecord, InterventionRequest, ViewFrame } from './protocol';

/** session.* 通道所需最低协议 minor（握手版本门四象限判定用）。 */
export const SESSION_RPC_REQUIRED_MINOR = 15;
/**
 * session.interventions 所需最低协议 minor（重连对账阶段四的自身版本预检——自身
 * 不支持时整个阶段四跳过，恢复「自身协议过旧时 session.* 一个都不发」的不变量，
 * 验收缺陷 D6 同款口径）。hub METHOD_REQUIRED_MINOR 的四个 1.16 新方法
 * （session.open / intervene / interventions / answer）都是 16。
 */
export const SESSION_INTERVENTIONS_REQUIRED_MINOR = 16;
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
  /** 组长 → hub → 组员（协议 1.16，门槛 minor 16）：在目标节点上新建远端会话（步 3「直接新建」）。 */
  open: 'session.open',
  /** 组员 → hub（协议 1.16，门槛 minor 16）：远端会话干预请求登记与定向通知——hub 本地处理、不转发。 */
  intervene: 'session.intervene',
  /** 组长 → hub（协议 1.16，门槛 minor 16）：拉取某远端会话仍 pending 的干预请求（重连对账）。 */
  interventions: 'session.interventions',
  /** 组长 → hub（协议 1.16，门槛 minor 16）：所有者代答远端会话的干预请求（first-wins 落账后事件给执行节点）。 */
  answer: 'session.answer',
} as const;

/**
 * 会话链路私有事件名（协议 1.16 的 studio 侧本地镜像）——pin 未升前协议包 EVT 没有
 * 这两个键，先落本地镜像（delegation-wire.ts 的 EVT_CONTINUED 同款理由：升级前不依赖
 * 协议包 EVT）；pin 升到提供 1.16 面的协议版本后与协议包 EVT 逐值对齐
 * （同步锁 1.16 面机械把关，键名照 hub 侧 EVT：sessionIntervention / sessionInterventionAnswered）。
 */
export const SESSION_EVENT_NAMES = {
  /** hub → 所有者：远端会话有新的待答干预请求（session.intervene 幂等落行后定向通知）。 */
  intervention: 'session.intervention',
  /** hub → 执行节点：所有者已代答（session.answer first-wins 落账后定向事件）。 */
  interventionAnswered: 'session.interventionAnswered',
} as const;

/** session.open 请求的会话标题上限（协议 1.16；超出由发送侧拒绝）。 */
export const SESSION_OPEN_TITLE_MAX = 200;
/** session.open 请求的工作空间名上限（协议 1.16）。 */
export const SESSION_OPEN_WORKSPACE_MAX = 255;
/** session.open 临时组队的成员人数上限（协议 1.16；1..8 人、恰一个队长——hub 校验）。 */
export const SESSION_OPEN_MEMBERS_MAX = 8;
/**
 * session.open 单 agent slug / 临时组队成员名的字符上限（终审修复 B5 的镜像常量）。
 * hub packages/hub 的 open 授权与转发按 boundedStr(64) 校验（协议包 version.js 注释
 * 「每项 {name: 1..64, isLeader}」同口径）——协议包未导出，此值是 studio 侧镜像；
 * 主节点在转发前以人话预检（成员名超限 → 「成员名过长：X」），不再把 hub 的
 * 「非法」原文包进错误。子节点形状校验有意不查这条（session-server.ts 的
 * 「第三处有意更宽」注释）——hub 已挡，双查无益。
 */
export const SESSION_OPEN_MEMBER_NAME_MAX = 64;
/**
 * 干预答复正文的字符上限（终审修复 A4 的镜像常量）。协议包未导出（hub 仓
 * packages/hub/src/delegations.ts 的实现私有常量 ANSWER_MESSAGE_MAX = 512，
 * answer.text 经 optBoundedStr 按码元校验）——此值是它的 studio 侧镜像，hub 升版
 * 改值时这里要跟着对齐（人话预检用；主节点代答正文超限时在转发前拒绝，不再把
 * hub 的「answer 非法」原文抛给用户）。
 */
export const SESSION_ANSWER_TEXT_MAX = 512;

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
    if (messages.every((head) => head.createdAt <= rawPeerNow)) {
      page.peerNow = rawPeerNow;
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

// ── 协议 1.16 面：session.open / intervene / interventions / answer（远端会话步 2 + 步 3）──
//
// 请求 / 应答镜像与 hub 侧 src/session.ts 逐字对齐（`SESSION_RPC_REQUIRED_MINOR` 仍为
// 15——那是步 1 三方法的门槛；四个新方法各有 minor 16 的门槛）。pin 未升前协议包的
// InterventionAnswer 还没有 scope 字段，带答复字段的镜像一律用 InterventionAnswerWire
// （新代码读 / 写 answer.scope 才可类型化）；pin 升到 1.16 后它与协议包
// InterventionAnswer 同形。
// 转发面：只有 session.open 经 hub 转发（转发超时沿用 SESSION_CONTROL_FORWARD_TIMEOUT_MS）；
// intervene / interventions / answer 在 hub 本地处理、不转发，走客户端缺省请求超时。

/** 代答粒度（协议 1.16 的 InterventionAnswer.scope）：四粒度，与本地审批层的四粒度同款。 */
export type InterventionAnswerScope = 'once' | 'session' | 'workspace' | 'forever';

/**
 * 带「代答粒度」的干预答复线上形态（协议 1.16 在协议包 InterventionAnswer 之上加可选
 * scope）。pin 未升前协议包 InterventionAnswer 没有 scope——新代码（任务键与会话键的
 * 转发映射、session.answer 请求构造）一律用本类型；hub / 子节点两道解析白名单只认
 * 四个字面量、其余丢弃不报错。
 */
export type InterventionAnswerWire = InterventionAnswer & { scope?: InterventionAnswerScope };

/** session.open 的 target：单智能体，或临时组队（成员 1..SESSION_OPEN_MEMBERS_MAX、恰一个队长——hub 校验）。 */
export type SessionOpenTarget =
  | { agentSlug: string }
  | { team: { members: Array<{ name: string; isLeader: boolean }> } };

/** session.open 请求载荷（组长 → hub → 组员；title 可选——缺省由子节点按 null 建会，占位标题 + title_auto=1）。 */
export interface SessionOpenReq {
  /**
   * hub 权威置位：发起该请求的节点 id（hub 转发时写入并覆盖客户端携带值，§4.3）——
   * 子节点据它登记会话所有者（session_remote_owners），缺失或非法按 bad_request 拒（fail-closed：
   * 拿不到发起方就不能登记所有者，session.send 的授权与步 2 的会话键转发都靠这张表）。
   */
  fromNodeId?: string;
  groupId: string;
  targetNodeId: string;
  workspaceName: string;
  target: SessionOpenTarget;
  title?: string;
}

/** session.open 应答载荷（子节点建会成功后回；hub 先写会话归属行再结算挂起项，保证随后的 session.send 已能过授权）。 */
export interface SessionOpenRes {
  session: {
    sessionId: string;
    title: string;
    agents: SessionRemoteAgent[];
  };
}

/** session.intervene 请求载荷（组员 → hub，不挂起；intervention 为本机 human_requests 行镜像——会话键的 runNo 恒填 1）。 */
export interface SessionInterveneReq {
  groupId: string;
  ownerNodeId: string;
  sessionId: string;
  intervention: InterventionRequest;
}

/**
 * session.intervene 应答载荷。accepted=false 且 disposition='answered' 时 answer 为 hub
 * 已落库的答案（同 id 幂等重投时让子节点把答案补上，不走错误码）；delivered=false =
 * 所有者离线，行留在 hub 表里等所有者重连对账。
 * answeredBy（终审修复 A8，hub 1.16 配套）：补答应答里的代答来源节点 id（hub 审计面
 * 回带）——子节点补答路径用它留痕（answeredByNodeId 记 remote:<节点id>）；旧 hub
 * 不带键 → 子节点回落 'hub'（与既有 'remote:hub' 留痕同口径）。
 */
export interface SessionInterveneRes {
  accepted: boolean;
  delivered: boolean;
  disposition?: 'answered';
  answer?: InterventionAnswerWire;
  answeredBy?: string;
}

/** session.interventions 请求载荷（组长 → hub，不转发；重连对账用）。 */
export interface SessionInterventionsReq {
  groupId: string;
  sessionId: string;
}

/** session.interventions 应答载荷——该会话仍 pending 的请求（按 created_at 升序；InterventionRecord 直接用协议包类型）。 */
export interface SessionInterventionsRes {
  interventions: InterventionRecord[];
}

/** session.answer 请求载荷（所有者 → hub，不挂起；hub first-wins 落账后给执行节点发 SESSION_EVENT_NAMES.interventionAnswered）。 */
export interface SessionAnswerReq {
  groupId: string;
  targetNodeId: string;
  sessionId: string;
  interventionId: string;
  answer: InterventionAnswerWire;
}

/** session.answer 应答载荷（stale = 该请求已不是 pending；node_offline 不作为错误——delivered:false，行仍落 answered）。 */
export interface SessionAnswerRes {
  disposition: 'answered' | 'stale';
  delivered: boolean;
}
