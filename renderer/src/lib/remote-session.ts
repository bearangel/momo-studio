// renderer/src/lib/remote-session.ts
//
// 远端会话判定单源（远端会话 · 步 1 任务 10，spec 2026-12-25-remote-session-parity §7.3 / §7.7）：
// 哪些会话是远端绑定会话、对端在不在线、能不能直发、对端协议版本——渲染层消费方
// （session.store / 头部 / 输入框）一律经本模块判定，不各写一份。
//
// 版本门槛：直发（session.* 远端分支）要求自身、hub 与对端 ≥ 1.15（自身 = hub 状态载荷的
// clientProtoVer，复验残留 D6；未知不拦）；降级通道（task.steer 补充指令，协议 1.12 起）
// 只要求 hub ≥ 1.12，自身过旧时照旧开放（设计 A25，整分支终审修复波 S1：自身 < 1.15 与
// 「hub 过旧」走同一条降级路——直发与轮询照旧不发，外派未结束任务的补充指令仍送得到）。
// 版本比较用 lib/hub-capability 的 hubSupportsMinor（协议包 protocolSupports 的 renderer
// 镜像，有契约测试），不手写解析。
import type { SessionSummary } from '../ipc/types';
import { hubSupportsMinor } from './hub-capability';

/** 直发（session.send 等远端分支）要求的最低协议 minor */
export const REMOTE_SESSION_REQUIRED_MINOR = 15;
/** 降级通道（task.steer 补充指令）要求的 hub 最低 minor */
export const REMOTE_STEER_REQUIRED_MINOR = 12;

/** 直发能力不足且无降级通道时的用户文案（MentionInput 失败原话显示在输入框上方） */
export const REMOTE_SESSION_TOO_OLD_ERROR = '对方节点或 hub 版本过旧，升级后可对话';

/**
 * 本机协议过旧、且 steer 降级通道也走不通时的用户文案（复验残留 D6，hub 1.15 Task 13）：
 * 与主进程远端会话引擎的 remoteOwnVersionTooOldText 同文（源码读取型契约锁在
 * remote-session.test.ts）——渲染层的输入框禁用占位 / 发送失败与引擎预检说同一句。
 * 自身 < 1.15 时 session.* 一个都发不出去；关联外派未结束任务且 hub ≥ 1.12 时仍可经
 * task.steer 发补充指令（设计 A25），那种情形不报这句、输入框换 steer 提示。
 */
export const REMOTE_SESSION_OWN_TOO_OLD_ERROR = '当前 Momo Studio 版本过旧，暂不支持远端会话，请升级应用';

/**
 * 本机协议过旧、但仍可经 steer 降级通道发补充指令时的输入框占位（设计 A25）：如实说明
 * 「直接对话暂不可用、补充指令照常」，不劝人去升一个还不存在的版本。
 */
export const REMOTE_SESSION_OWN_TOO_OLD_STEER_HINT =
  '当前 Momo Studio 版本过旧，暂不支持直接对话；可继续给任务发送补充指令，升级应用后可对话';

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
 * 本机协议是否过旧（远端会话直发要求 ≥ 1.15）。版本数据源 = hub 状态载荷的 clientProtoVer
 *（主进程的协议包 PROTOCOL_VERSION）；未知（null / undefined——旧主进程的载荷缺字段）
 * 不算过旧、不拦，交给 hub / 对端版本与 RPC 拒绝。
 */
export function remoteOwnTooOld(clientProtoVer: string | null | undefined): boolean {
  if (clientProtoVer == null) return false;
  return !hubSupportsMinor(clientProtoVer, REMOTE_SESSION_REQUIRED_MINOR);
}

/**
 * 能否经 session.* 直发对端：自身、hub 都 ≥ 1.15，且对端版本不是「已知且 < 1.15」——
 * 对端版本未知（null / undefined）不拦，交给 RPC（hub 拒绝时主进程原话显示在输入框上方）；
 * 自身版本未知（旧主进程载荷缺 clientProtoVer 字段）同样不拦。
 * 自身过旧排在最前（复验残留 D6）：此前只看 hub 与对端，本机协议过旧时说成「对方节点或
 * hub 版本过旧」——原因归错了边。
 */
export function remoteSendCapable(
  hubProtoVer: string | null,
  peerProtoVer: string | null | undefined,
  clientProtoVer?: string | null,
): boolean {
  if (remoteOwnTooOld(clientProtoVer)) return false;
  if (!hubSupportsMinor(hubProtoVer, REMOTE_SESSION_REQUIRED_MINOR)) return false;
  if (peerProtoVer == null) return true;
  return hubSupportsMinor(peerProtoVer, REMOTE_SESSION_REQUIRED_MINOR);
}

/** 未结束的外派任务在摘要上的形态（steer 降级通道的发送面只要 taskId） */
export type OutTaskBound = Pick<SessionSummary, 'delegationRole' | 'taskId'> & { taskId: string };

/**
 * 会话是否关联着未结束的外派任务（steer 降级通道的本地前提）：delegationRole === 'out' 且
 * taskId 非空——taskId 只对非终态任务回填。只看摘要上的本地字段，不需要 hub 快照。
 * 类型守卫：成立时 taskId 收窄为 string（发送面直接取）。
 */
export function boundToOutTask(
  s: Pick<SessionSummary, 'delegationRole' | 'taskId'> | null | undefined,
): s is OutTaskBound {
  return s != null && s.delegationRole === 'out' && s.taskId !== null;
}

/**
 * steer 降级通道可达：关联未结束的外派任务且 hub ≥ 1.12（task.steer 自协议 1.12 起）。
 * session.store 的远端分支与 MentionInput 的远端模式共用这一个判定（不各写一份）。
 * 不看自身协议版本（设计 A25）、不看对端在不在线——对端在线由调用方另判（store 发送前读
 * 一次节点表；输入框用 hub 快照的 online）。类型守卫同 boundToOutTask。
 */
export function remoteSteerCapable(
  s: Pick<SessionSummary, 'delegationRole' | 'taskId'> | null | undefined,
  hubProtoVer: string | null | undefined,
): s is OutTaskBound {
  return boundToOutTask(s) && hubSupportsMinor(hubProtoVer, REMOTE_STEER_REQUIRED_MINOR);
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
