// renderer/src/lib/remote-session.ts
//
// 远端会话判定单源（远端会话 · 步 1 任务 10，spec 2026-12-25-remote-session-parity §7.3 / §7.7）：
// 哪些会话是远端绑定会话、对端在不在线、能不能直发、对端协议版本——渲染层消费方
// （session.store / 头部 / 输入框）一律经本模块判定，不各写一份。
//
// 版本门槛：直发（session.* 远端分支）要求 hub 与对端 ≥ 1.15；降级通道（task.steer
// 补充指令，协议 1.12 起）只要求 hub ≥ 1.12。版本比较用 lib/hub-capability 的
// hubSupportsMinor（协议包 protocolSupports 的 renderer 镜像，有契约测试），不手写解析。
import type { SessionSummary } from '../ipc/types';
import { hubSupportsMinor } from './hub-capability';

/** 直发（session.send 等远端分支）要求的最低协议 minor */
export const REMOTE_SESSION_REQUIRED_MINOR = 15;
/** 降级通道（task.steer 补充指令）要求的 hub 最低 minor */
export const REMOTE_STEER_REQUIRED_MINOR = 12;

/** 直发能力不足且无降级通道时的用户文案（MentionInput 失败原话显示在输入框上方） */
export const REMOTE_SESSION_TOO_OLD_ERROR = '对方节点或 hub 版本过旧，升级后可对话';

/** hub 或对端节点不在线（不可直发）时的用户文案（spec §11 定值表第 7 行同文） */
export const REMOTE_SESSION_OFFLINE_ERROR = '节点离线，恢复后可继续发送';

/** 对端会话已不存在（remote.state === 'gone'）时的占位文案（主进程 remote-session-engine 同文） */
export const REMOTE_SESSION_GONE_ERROR = '对端会话已不存在';

/** 降级 steer 通道带引用上下文时的用户文案（与主进程 session:send 远端分支同文） */
export const REMOTE_SESSION_CONTEXT_UNSUPPORTED_ERROR = '远端会话暂不支持引用，请只发文字';

/**
 * 节点短 id（>8 位掐头去尾）。自旧远端视图 store 原样迁入——本模块为
 * 单源，旧 store re-export 兼容既有调用（该 store 由后续任务退役）。
 */
export function shortNodeId(nodeId: string): string {
  return nodeId.length > 8 ? `${nodeId.slice(0, 4)}…${nodeId.slice(-4)}` : nodeId;
}

/** 是否远端绑定会话：摘要带 remote 投影即算（null / undefined / 缺键都是本地会话） */
export function isRemoteSession(s: Pick<SessionSummary, 'remote'> | null | undefined): boolean {
  return s?.remote != null;
}

/**
 * 对端节点在线判定（nodeId 维度，`remoteOnline` 的底层）：hub 在线且该节点在主进程
 * 权威在线集合里；nodeId 为 null（绑定行还没有对端节点）恒不在线。
 * lib/use-remote-session-hub 的实时快照只有 nodeId（没有整份 SessionSummary），走这一层。
 */
export function remoteNodeOnline(
  nodeId: string | null,
  hub: { online: boolean; nodeIds: ReadonlySet<string> },
): boolean {
  if (nodeId === null) return false;
  if (!hub.online) return false;
  return hub.nodeIds.has(nodeId);
}

/**
 * 对端节点此刻是否在线：会话是远端会话、hub 在线、且对端 nodeId 在 hub 在线集合里。
 * nodeId 为 null（绑定行还没有对端节点）恒不在线。
 */
export function remoteOnline(
  s: SessionSummary | null | undefined,
  hub: { online: boolean; nodeIds: ReadonlySet<string> },
): boolean {
  const remote = s === null || s === undefined ? null : s.remote;
  if (remote == null) return false;
  return remoteNodeOnline(remote.nodeId, hub);
}

/**
 * 能否经 session.* 直发对端：hub ≥ 1.15，且对端版本不是「已知且 < 1.15」——对端版本
 * 未知（null / undefined）不拦，交给 RPC（hub 拒绝时主进程原话显示在输入框上方）。
 */
export function remoteSendCapable(
  hubProtoVer: string | null,
  peerProtoVer: string | null | undefined,
): boolean {
  if (!hubSupportsMinor(hubProtoVer, REMOTE_SESSION_REQUIRED_MINOR)) return false;
  if (peerProtoVer == null) return true;
  return hubSupportsMinor(peerProtoVer, REMOTE_SESSION_REQUIRED_MINOR);
}

/**
 * 对端协议版本：remote.groupId 对应的组里 remote.nodeId 那位成员的 protoVer。
 * remote 为空 / groupId 为空串（节点直连路由，无组）/ 组不存在 / 成员不在组里 /
 * 成员没有 protoVer → null（未知）。
 */
export function peerProtoVerOf(
  remote: SessionSummary['remote'] | null | undefined,
  groups: ReadonlyArray<{
    groupId: string;
    members: ReadonlyArray<{ nodeId: string; protoVer?: string }>;
  }>,
): string | null {
  if (remote == null) return null;
  if (remote.groupId === '') return null;
  if (remote.nodeId === null) return null;
  const group = groups.find((g) => g.groupId === remote.groupId);
  if (group === undefined) return null;
  const member = group.members.find((m) => m.nodeId === remote.nodeId);
  if (member === undefined) return null;
  return member.protoVer ?? null;
}
