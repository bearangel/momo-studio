// electron/src/main/hub/session-wire.ts
//
// 远端会话私有 wire 契约（协议 1.15 的 studio 侧本地镜像）——纯常量与类型，
// 不 import 任何带副作用的东西。
//
// 单源指针：momo-hub 协议 1.15 的 session.* 通道与 remoteView 扩展帧；类型经
// ./protocol 取（本仓纪律：协议引用一律经 hub/protocol.ts，不直接写
// 'momo-hub-protocol' 字面量）。pin 后续升级时按本指针核对 hub 侧值漂移。
import type { ViewFrame } from './protocol';

/** session.* 通道所需最低协议 minor（握手版本门四象限判定用）。 */
export const SESSION_RPC_REQUIRED_MINOR = 15;
/** 扩展 view 帧（message / thinking / system 等）所需最低协议 minor。 */
export const VIEW_FRAME_EXT_REQUIRED_MINOR = 15;
/** 会话发言正文字节上限（32 KiB）；超出由发送侧拒绝。 */
export const SESSION_SEND_BODY_MAX = 32 * 1024;
/** session.events 单页事件条数上界（limit 钳制上限）。 */
export const SESSION_EVENTS_PAGE_MAX = 500;
/** session.events 单页事件载荷累计上界（按 payload_json 字符串长度累计，2 MiB）。 */
export const SESSION_EVENTS_PAGE_BYTES_MAX = 2 * 1024 * 1024;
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

/** session.send 请求载荷。 */
export interface SessionSendReq {
  groupId: string;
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

/** session.stop 请求载荷。 */
export interface SessionStopReq {
  groupId: string;
  targetNodeId: string;
  sessionId: string;
}

/** session.stop 应答载荷。 */
export interface SessionStopRes {
  ok: true;
}

/** session.events 请求载荷（afterSeq 缺省 0，limit 钳到 [1, 500]）。 */
export interface SessionEventsReq {
  groupId: string;
  targetNodeId: string;
  sessionId: string;
  afterSeq?: number;
  limit: number;
}

/** session.events 单条原始事件（seq = 子节点 message_events 事件全序键）。 */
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
}

/** session.events 应答载荷。 */
export interface SessionEventsRes {
  events: SessionEventWire[];
  messages: SessionMessageHead[];
  agents: SessionRemoteAgent[];
  hasMore: boolean;
}

/** 远端扩展 view 帧的 kind 集合（协议 1.15 在 ViewFrame 基础之上扩展）。 */
export type RemoteViewFrameKind = 'text' | 'tool' | 'user' | 'steer' | 'message' | 'thinking';

/**
 * 远端扩展 view 帧（协议 1.15）：在 ViewFrame 之上加消息归属与终态字段，
 * 供主节点镜像投影器还原本地消息行与事件。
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
