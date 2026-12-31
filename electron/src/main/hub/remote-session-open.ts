// electron/src/main/hub/remote-session-open.ts
//
// 远端会话步 3「直接新建」的主进程纯逻辑（设计 docs/specs/2026-12-30-remote-session-step2-step3
// §5.2）：发起器「运行在」某个子节点后，主进程入口 session:createRemote 的实现——
//   复核（工作空间 / hub 在线 / 双端协议版本 / 组长与组模式 / 目标节点在线·版本·查看开关 /
//   镜像登记）→ 目标翻译（本地 CollabTarget → 协议 SessionOpenTarget）→
//   hubRequest(SESSION_RPC.open, …, 转发超时 + 传输余量) → 本地建 chat 会话 + direct 绑定行
//   → 成员快照 → touch → 广播。
//
// 纪律：
//   - 纯逻辑、端口注入：不 import hub/index、不 import electron；所有 IO 走 CreateRemoteOpenPorts
//     （生产实现见 remote-session-open-ports.ts，装配在 ipc/index.ts）。
//   - 渲染层传来的 nodeId / groupId 不信任，一律经 checkRemoteOpenPreconditions 复核。
//   - hub 调用成功之前零本地写入（§5.2 第 5 条：失败抛错给渲染层，零落库）；本地落库失败
//     错误原样上抛，不做补偿性的 session.stop（§2：session.open 不做幂等、不删对端会话）。
//   - 顺序就是 复核 → 翻译 → hubRequest → 落库，四段各自失败原样抛人话。
import { protocolSupports, type GroupListRes } from './protocol';
import {
  SESSION_OPEN_MEMBER_NAME_MAX,
  SESSION_OPEN_TITLE_MAX,
  SESSION_OPEN_WORKSPACE_MAX,
  SESSION_RPC,
  type SessionOpenReq,
  type SessionOpenTarget,
  type SessionRemoteAgent,
} from './session-wire';
import { SESSION_CONTROL_RPC_TIMEOUT_MS } from './remote-session-engine';
import { expandMembersPayload, expandTeamPayload } from './dispatch-submit';
import { PLACEHOLDER_TITLE } from '../im/session-title';
import type { CollabTarget } from '../im/session-ops';
import type { SessionRow } from '../storage/sessions/repo';
import type { RemoteBindingPatch, RemoteBindingRow } from '../storage/sessions/remote-bindings';
import type { MirrorRegistryRow } from './mirror-registry';

/**
 * session.open 的协议门槛 minor（设计 §3：四个 1.16 新方法各登记 minor 16；步 1 三方法
 * 仍是 SESSION_RPC_REQUIRED_MINOR = 15）。pin 未升的窗口里自身协议包是 1.15.0——
 * protocolSupports 判 false，远端新建挡在复核第三条（渲染层候选取则由步 3 的界面任务
 * 按 `clientProtoVer` / `hubProtoVer` 同款判定隐藏入口）。
 */
export const SESSION_OPEN_REQUIRED_MINOR = 16;

/** 复核九条的固定人话（顺序即判定顺序——返回第一条不满足的） */
const PRECHECK_ERROR_TEXT = {
  noWorkspace: '工作空间不存在',
  hubOffline: 'hub 未连接',
  ownTooOld: '当前版本不支持在远端节点上新建会话，请升级',
  hubTooOld: 'hub 版本过低',
  selfNode: '所选节点不能是本机',
  notLeader: '所选工作组不存在或你不是组长',
  nodeOffline: '所选节点不在线',
  nodeTooOld: '所选节点版本过低，请升级',
  viewClosed: '所选节点已关闭本组查看',
  // 复审后小项 ⑤：上限数字插值协议常量 SESSION_OPEN_TITLE_MAX（与 memberNameTooLong
  // 同形）——hub 侧抬上限时文案跟着变，不再两处手写同值
  titleTooLong: (): string => `标题过长（最多 ${SESSION_OPEN_TITLE_MAX} 字符）`,
  workspaceNameTooLong: '工作空间名称过长，无法在远端节点上新建会话',
  memberNameTooLong: (name: string): string => `成员名过长：${name}`,
} as const;

/** session.open 应答不成形的固定人话（与引擎 session.stop 应答校验同风格，不透原文） */
const OPEN_RES_MALFORMED_TEXT = 'session.open 应答不成形';

/** hub 状态的复核视图（生产 = hubGetStatus()；多出的字段如 configured 对本模块不可见） */
export interface RemoteOpenStatus {
  state: string;
  hubProtoVer: string | null;
  clientProtoVer?: string;
  nodeId: string | null;
}

/** 组清单成员的复核视图（协议 GroupMember 的窄投影 + 1.16 面的 allowsView） */
export interface RemoteOpenGroupMember {
  nodeId: string;
  online: boolean;
  protoVer?: string;
  /**
   * 「允许本组查看」开关（协议 1.16，hub 按 view.consent 内存态投影）。pin 未升前旧 hub
   * 不回键 → 判定恒通过；显式 false 才拒（与 hub 的 `viewConsentOf(target) === false`
   * 同口径，双端各挡一次）。
   */
  allowsView?: boolean;
}

/** 组清单单组的复核视图（协议 GroupInfo 的窄投影；多余字段如 groupName 对本模块不可见） */
export interface RemoteOpenGroupView {
  groupId: string;
  /** 1.10.0 组模式：'peer' = 平行组，远端新建只限组长组（leader-follower）。 */
  mode?: string;
  leaderNodeId: string;
  members: RemoteOpenGroupMember[];
}

/** 工作空间的复核视图（Workspace 的窄投影） */
export interface RemoteOpenWorkspace {
  id: string;
  name: string;
}

/** session:createRemote 的入参（渲染层「运行在」提交；nodeId / groupId 不信任） */
export interface CreateRemoteSessionInput {
  workspaceId: string;
  title?: string | undefined;
  target: CollabTarget;
  nodeId: string;
  groupId: string;
}

/**
 * 入参形状先验（终审修复 B9，`setSessionModelOverride` 的 assert 先例——IPC 载荷不可信，
 * 人话报错而不是裸 TypeError）：workspaceId / nodeId / groupId 非空字符串、title 须为
 * 字符串或省略（复审后小项 ⑥——null / 非字符串会在归一处静默丢标题或抛裸错）、target
 * 是对象；members 目标须带 instanceIds 数组（否则 translateTarget 的 instanceIds.length
 * 会抛裸 TypeError）。业务校验（存在性 / 复核九条 / 成员归属）照旧走各自入口。
 */
function assertCreateRemoteSessionInput(input: CreateRemoteSessionInput): void {
  const bad = (why: string): string => `入参格式不正确（应为 { workspaceId, title?, target, nodeId, groupId }）：${why}`;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error(bad('不是对象'));
  }
  if (typeof input.workspaceId !== 'string' || input.workspaceId === '') {
    throw new Error(bad('workspaceId 须为非空字符串'));
  }
  if (typeof input.nodeId !== 'string' || input.nodeId === '') {
    throw new Error(bad('nodeId 须为非空字符串'));
  }
  if (typeof input.groupId !== 'string' || input.groupId === '') {
    throw new Error(bad('groupId 须为非空字符串'));
  }
  // 复审后小项 ⑥：title 类型先验——协议只收 string | undefined；null / 数字等形态
  // 此前会经归一处（title?.trim() || null）静默丢成占位标题，人话拒绝
  if (input.title !== undefined && typeof input.title !== 'string') {
    throw new Error(bad('title 须为字符串或省略'));
  }
  const target: unknown = input.target;
  if (typeof target !== 'object' || target === null || Array.isArray(target)) {
    throw new Error(bad('target 须为协作目标对象（{ type: "agent" | "team" | "members", … }）'));
  }
  if ((target as { type?: unknown }).type === 'members' && !Array.isArray((target as { instanceIds?: unknown }).instanceIds)) {
    throw new Error(bad('members 目标须带 instanceIds 数组'));
  }
}

/**
 * createRemoteSession 的注入端口。生产实现 = remote-session-open-ports.ts（装配在
 * ipc/index.ts）；测试用内存替身。落库面只收窄到本流程用到的两行写与会话 touch——
 * 不给仓库层开门（写路径红线：会话行走仓库 insert、绑定行走 insertRemoteBinding，
 * 不写任务 / run / 人工请求）。
 */
export interface CreateRemoteOpenPorts {
  status(): RemoteOpenStatus;
  listGroups(): Promise<GroupListRes>;
  mirrorRegistry(workspaceName?: string): MirrorRegistryRow[];
  workspaceById(workspaceId: string): RemoteOpenWorkspace | null;
  identityOfInstance(instanceId: string): { slug: string; name: string } | null;
  getMemberByInstanceId(instanceId: string): { agentName: string } | null;
  /** 本工作空间的成员清单（终审修复 B10：expandMembersPayload 的归属校验——
   *  生产 = agent-queries 的 listMembers；渲染层传来的 instanceIds 不信任） */
  listMembers(workspaceId: string): ReadonlyArray<{ instanceId: string }>;
  getTeamSnapshot(
    workspaceId: string,
    teamId: string,
  ): { name: string; members: Array<{ agentName: string; isLeader: boolean }> } | null;
  hubRequest<T>(method: string, payload: unknown, timeoutMs?: number): Promise<T>;
  /**
   * 单事务执行（生产 = `db.transaction`，先例 im/session-ops.ts 的
   * updateEmptySessionTarget / deleteSessionOp）：hub 成功后的四步本地写入（会话行 /
   * 绑定行 / 成员快照 / touch）同成同败——任一步失败整体回滚，不留半写的会话行
   * （设计 §5.2 第 5 条：失败零落库）。fn 抛错原样上抛。
   */
  transaction<T>(fn: () => T): T;
  insertSession(input: { workspaceId: string; title: string; kind: 'chat'; titleAuto: boolean }): SessionRow;
  insertRemoteBinding(input: {
    sessionId: string;
    origin: 'direct';
    nodeId: string;
    groupId: string;
    workspaceName: string;
    remoteSessionId: string;
  }): RemoteBindingRow;
  updateRemoteBinding(sessionId: string, patch: RemoteBindingPatch): void;
  touchSessionLastMessage(sessionId: string): void;
  broadcastSessionListChanged(): void;
  protocolVersion(): string;
}

/** 复核入参（status 携带本机 nodeId = 「自己」；nodeId = 所选目标节点） */
export interface RemoteOpenPrecheckArgs {
  workspace: RemoteOpenWorkspace | null;
  status: RemoteOpenStatus;
  protocolVersion: string;
  group: RemoteOpenGroupView | undefined;
  nodeId: string;
  mirroredNodeIds: string[];
}

/**
 * 本机定论（前四条——工作空间 / hub 在线 / 自身版本 / hub 版本，全部不需要 hub 往返）。
 * checkRemoteOpenPreconditions 的前四条与 createRemoteSession 的 listGroups 前置闸共用：
 * 离线 / 版本过旧在组清单往返之前就以九句里的固定人话拒绝（引擎 precheckSync 同款
 * 次序——hub 客户端未连接时的原话「hub 未连接，请稍后重试」不给用户看）。
 */
function localOpenVerdict(args: {
  workspace: RemoteOpenWorkspace | null;
  status: RemoteOpenStatus;
  protocolVersion: string;
}): string | null {
  if (args.workspace === null) return PRECHECK_ERROR_TEXT.noWorkspace;
  if (args.status.state !== 'online') return PRECHECK_ERROR_TEXT.hubOffline;
  if (!protocolSupports(args.protocolVersion, SESSION_OPEN_REQUIRED_MINOR)) {
    return PRECHECK_ERROR_TEXT.ownTooOld;
  }
  if (args.status.hubProtoVer === null || !protocolSupports(args.status.hubProtoVer, SESSION_OPEN_REQUIRED_MINOR)) {
    return PRECHECK_ERROR_TEXT.hubTooOld;
  }
  return null;
}

/**
 * 复核九条，返回第一条不满足的固定人话；全满足 null。顺序即判定顺序
 * （设计 §5.2 第 1 条）：工作空间 → hub 在线 → 自身版本 → hub 版本 → 组长与组模式 →
 * 节点在组且在线 → 节点版本 → 节点查看开关 → 镜像登记。前四条委托 localOpenVerdict。
 */
export function checkRemoteOpenPreconditions(args: RemoteOpenPrecheckArgs): string | null {
  const localFail = localOpenVerdict(args);
  if (localFail !== null) return localFail;
  // 本机定论第一条已挡 null——此处收窄仅供 TS（不可达分支，同文案）
  if (args.workspace === null) return PRECHECK_ERROR_TEXT.noWorkspace;
  if (args.nodeId === args.status.nodeId) return PRECHECK_ERROR_TEXT.selfNode;
  if (args.group === undefined || args.group.leaderNodeId !== args.status.nodeId || args.group.mode !== 'leader-follower') {
    return PRECHECK_ERROR_TEXT.notLeader;
  }
  const member = args.group.members.find((m) => m.nodeId === args.nodeId);
  if (member === undefined || member.online !== true) return PRECHECK_ERROR_TEXT.nodeOffline;
  if (member.protoVer === undefined || !protocolSupports(member.protoVer, SESSION_OPEN_REQUIRED_MINOR)) {
    return PRECHECK_ERROR_TEXT.nodeTooOld;
  }
  if (member.allowsView === false) return PRECHECK_ERROR_TEXT.viewClosed;
  if (!args.mirroredNodeIds.includes(args.nodeId)) {
    return `所选节点尚未镜像工作空间「${args.workspace.name}」`;
  }
  return null;
}

/** 目标翻译所需的端口子集 */
type TargetPorts = Pick<CreateRemoteOpenPorts, 'identityOfInstance' | 'getMemberByInstanceId' | 'getTeamSnapshot' | 'listMembers'>;

/**
 * 目标翻译（设计 §5.2 第 2 条）：本地 CollabTarget → 协议 SessionOpenTarget。
 * 单 agent → 成员定义的 slug（identityOfInstance 先例）；团队 / 多选 → 成员名单
 * （expandTeamPayload / expandMembersPayload 单源展开，同形 `{ team: { members } }`，
 * 提交时早失败——解析不到 / 形态不满足人话 throw，零发请求）。
 */
function translateTarget(
  target: CollabTarget,
  workspaceId: string,
  workspaceName: string,
  ports: TargetPorts,
): SessionOpenTarget {
  if (target.type === 'agent') {
    const identity = ports.identityOfInstance(target.instanceId);
    if (identity === null) {
      throw new Error(`所选智能体不存在或不可用: ${target.instanceId}`);
    }
    return { agentSlug: identity.slug };
  }
  if (target.type === 'team') {
    return {
      team: expandTeamPayload(
        { workspaceId, workspaceName, teamId: target.teamId },
        { getTeamSnapshot: ports.getTeamSnapshot },
      ),
    };
  }
  // IPC 面的 target 形状不可信（renderer 类型只是编译期约定）——未知 type 若落到
  // members 分支会对 instanceIds.length 抛 TypeError，先用人话拒绝（含未知类型名）
  if (target.type !== 'members') {
    throw new Error(`不支持的协作目标类型: ${String((target as { type?: unknown }).type)}`);
  }
  return {
    team: expandMembersPayload(workspaceId, target.instanceIds, target.leaderInstanceId, {
      getMemberByInstanceId: ports.getMemberByInstanceId,
      listMembers: ports.listMembers,
    }),
  };
}

/**
 * session.open 应答的最小形状校验（hub 原样透传子节点载荷；应答不成形按失败抛固定
 * 人话——与引擎 stopResponseAccepted 同风格）。成员快照只校验到数组层：元素形状是
 * 子节点应答器的契约（session.events 同一个 sessionAgents 端口产出），本流程只把它
 * 原样 JSON 进绑定行 agentsJson。
 */
function parseSessionOpenPayload(raw: unknown): { sessionId: string; title: string; agents: SessionRemoteAgent[] } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(OPEN_RES_MALFORMED_TEXT);
  }
  const session = (raw as { session?: unknown }).session;
  if (typeof session !== 'object' || session === null || Array.isArray(session)) {
    throw new Error(OPEN_RES_MALFORMED_TEXT);
  }
  const s = session as { sessionId?: unknown; title?: unknown; agents?: unknown };
  if (typeof s.sessionId !== 'string' || s.sessionId === '') {
    throw new Error(OPEN_RES_MALFORMED_TEXT);
  }
  if (typeof s.title !== 'string') throw new Error(OPEN_RES_MALFORMED_TEXT);
  if (!Array.isArray(s.agents)) throw new Error(OPEN_RES_MALFORMED_TEXT);
  return { sessionId: s.sessionId, title: s.title, agents: s.agents as SessionRemoteAgent[] };
}

/**
 * 远端新建主链（设计 §5.2）：复核 → 目标翻译 → session.open（经 hub）→ 本地落库。
 * 返回本地会话行（kind='chat'、无成员、session_type NULL——列表按快速会话归类；
 * 绑定行一开始就带 remoteSessionId，引擎 isLocated 为真，查看照常轮询、发言走 session.send）。
 */
export async function createRemoteSession(
  input: CreateRemoteSessionInput,
  ports: CreateRemoteOpenPorts,
): Promise<SessionRow> {
  // 入参形状先验（终审修复 B9）：人话拒绝，不抛裸 TypeError
  assertCreateRemoteSessionInput(input);
  // ── 复核（渲染层传来的 nodeId / groupId 不信任）──
  // 本机定论排最前（评审 Minor ④）：离线 / 未连接 / 自身或 hub 版本过旧不需要任何
  // hub 往返——在 listGroups 之前定论，离线时给用户的是九句里的「hub 未连接」而不是
  // hub 客户端的「hub 未连接，请稍后重试」原话（引擎预检同款次序）
  const workspace = ports.workspaceById(input.workspaceId);
  const status = ports.status();
  const protocolVersion = ports.protocolVersion();
  const localFail = localOpenVerdict({ workspace, status, protocolVersion });
  if (localFail !== null) throw new Error(localFail);
  // 本机定论第一条已挡 null——此处收窄仅供 TS（不可达分支，同文案）
  if (workspace === null) throw new Error(PRECHECK_ERROR_TEXT.noWorkspace);
  const workspaceName = workspace.name;
  const group = (await ports.listGroups()).groups.find((g) => g.groupId === input.groupId);
  const mirroredNodeIds = ports.mirrorRegistry(workspace.name).map((r) => r.targetNodeId);
  const precheckFail = checkRemoteOpenPreconditions({
    workspace,
    status,
    protocolVersion,
    group,
    nodeId: input.nodeId,
    mirroredNodeIds,
  });
  if (precheckFail !== null) throw new Error(precheckFail);

  // ── 目标翻译（解析不到 / 形态不满足 → 人话 throw，零发请求）──
  const target = translateTarget(input.target, input.workspaceId, workspaceName, ports);

  // 临时组队成员名的码元上限（终审修复 B5——hub 按 boundedStr(64) 校验，超限在转发前
  // 以人话拒绝；单 agent 的 slug 不在此列——它来自定义自己的 slug 校验，B5 范围外）
  if ('team' in target && target.team !== undefined) {
    for (const member of target.team.members) {
      if (member.name.length > SESSION_OPEN_MEMBER_NAME_MAX) {
        throw new Error(PRECHECK_ERROR_TEXT.memberNameTooLong(member.name));
      }
    }
  }

  // ── session.open（经 hub；超时 = SESSION_CONTROL_RPC_TIMEOUT_MS——协议转发超时 +
  //    传输余量的单源推导（终审修复 B6：此前经 controlForwardTimeoutMs 端口在此第二份
  //    推导，常量升版时要跟两处；现直接 import 引擎的同名常量）；无标题时不带 title 键，
  //    缺省由子节点按 null 建会——占位标题 + title_auto=1，session-wire SessionOpenReq
  //    的 title 契约）──
  // 标题归一与 createCollabSession 同款（session-ops.ts：null/undefined/空串/全空白 → 无标题）
  const userTitle = input.title?.trim() || null;
  // ── hub 三条上限的人话预检（终审修复 B5）：hub 对 title / workspaceName / 成员名
  //    各有码元上限（SESSION_OPEN_TITLE_MAX 200 / SESSION_OPEN_WORKSPACE_MAX 255 /
  //    SESSION_OPEN_MEMBER_NAME_MAX 64——session-wire 镜像常量），超限整请求被拒且回
  //    hub 的「非法」原话。复核通过后在转发前以人话拒绝（零发请求）。
  if (userTitle !== null && userTitle.length > SESSION_OPEN_TITLE_MAX) {
    throw new Error(PRECHECK_ERROR_TEXT.titleTooLong());
  }
  if (workspaceName.length > SESSION_OPEN_WORKSPACE_MAX) {
    throw new Error(PRECHECK_ERROR_TEXT.workspaceNameTooLong);
  }
  const payload: SessionOpenReq = {
    groupId: input.groupId,
    targetNodeId: input.nodeId,
    workspaceName,
    target,
    ...(userTitle !== null ? { title: userTitle } : {}),
  };
  const raw = await ports.hubRequest<unknown>(SESSION_RPC.open, payload, SESSION_CONTROL_RPC_TIMEOUT_MS);
  const res = parseSessionOpenPayload(raw);

  // ── 本地落库（hub 成功之后；四步包进单事务同成同败——中途失败整体回滚、不留半写的
  //    会话行（设计 §5.2 第 5 条：失败零落库）；失败错误原样上抛、不做补偿性的
  //    session.stop；sessionStarted 插件事件在事务内发出，与 createCollabSession 先例
  //    同时序（已接受））──
  const row = ports.transaction(() => {
    const inserted = ports.insertSession({
      workspaceId: input.workspaceId,
      title: userTitle ?? PLACEHOLDER_TITLE,
      kind: 'chat',
      titleAuto: userTitle === null,
    });
    ports.insertRemoteBinding({
      sessionId: inserted.id,
      origin: 'direct',
      nodeId: input.nodeId,
      groupId: input.groupId,
      workspaceName,
      remoteSessionId: res.sessionId,
    });
    ports.updateRemoteBinding(inserted.id, { agentsJson: JSON.stringify(res.agents) });
    ports.touchSessionLastMessage(inserted.id);
    return inserted;
  });
  // 广播在事务提交之后（事务里的行已可见；事务内抛错时不会广播）
  ports.broadcastSessionListChanged();
  return row;
}
