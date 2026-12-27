// electron/src/main/im/session-ops.ts
//
// 会话生命周期操作层（2.0.0 P1 会话内核）。
// 取代原 room-ops 的创建/重命名/解散语义，纯 SQLite——无 Matrix。
//
// 设计要点：
//   - 创建路径统一走 insertSessionWithMembers 事务核心：sessions 行与全部
//     session_members 行（含 is_leader 快照）同事务提交，任一失败整笔回滚。
//   - 双流程（spec §4.4）：createQuickSession 默认 agent 直达；
//     createCollabSession 按 target（单 agent / 团队快照展开 / 临时组队）写成员，
//     leader 成员 is_leader=1。
//   - title 语义（spec D4）：占位标题（'新会话'）配 title_auto=1（命名服务
//     可接管）；用户实名配 title_auto=0（永不自动改名）。
//   - getSessionMembersInfo 三表 JOIN（session_members/workspace_agent_members +
//     agent_definitions）；isLeader 读 session_members.is_leader 建会快照（spec §3.3）；
//     模型字段与 vision 走解析链 agent/member-model（按本会话实际使用的模型算）。
//   - 插件总闸（spec 2026-12-05-plugin-master-switch-agents §3.3）：所属插件在本工作空间已停用的
//     插件智能体进不了快速 / 协作会话（入口拒绝、零建会副作用）；判定只有一个入口
//     （agent/definition-availability——这里要么直接调它，要么读它附在成员行上的
//     unavailableReason，不另写一份）。
//
// 解散会话：deleteSessionOp 只做数据收尾（挂起清理 → 墓碑 → 排空 → 单事务真删，设计 2026-12-19
// §5.4）。此前「workspaces.team_session_id 的团队会话保护」已随 v25 退役——团队只是会话上的成员快照，
// 没有单独的删除保护；现行守卫是任务仓库的 assertSessionDeletable（活动任务关联的会话不许解散），
// 与停流（RouterService.stopAll）一起都在 `session:delete` 处理器里、调用本函数之前。
// 消息写入（messages.session_id 落库）与 @ 解析在 session-service.ts；Runtime 链接不在本层。

import { getDb } from '../storage/db';
import {
  insertSession,
  getSession,
  renameSession as repoRenameSession,
  deleteSession,
  addSessionMember,
  replaceSessionMembersAndMeta,
  listAllSessions,
  listSessionsWithGroup,
  type SessionRow,
  type SessionWithGroupRow,
} from '../storage/sessions/repo';
import { getWorkspace } from '../workspace/crud';
import { listTeams } from '../agent/team';
// listMembers 取自只读叶子模块 agent-queries（断环先例见该文件头注：
// 叶子不反向依赖 crud，故此处引入不构成 im → agent → im 环）
import { listMembers, getMemberByInstanceId } from '../agent/agent-queries';
import {
  AgentUnavailableError,
  agentUnavailableReason,
  memberUnavailableReason,
  type AgentUnavailableReason,
} from '../agent/definition-availability';
import { resolveVisionCapability } from '../agent/spawn-helpers';
// 模型解析链（spec 2026-12-15-member-session-model-override §5）：会话成员的模型字段与 vision
// 按本会话实际使用的模型算。member-model 是叶子，传递依赖不含 im（不反向依赖本模块），
// 此处引入不构成环。
import { resolveMemberModel, resolveTurnModel } from '../agent/member-model';
// 会话临时模型设置时校验供应商存在（与 agent:setMemberModel 同一口径）
import { getProvider } from '../agent/provider-crud';
// 会话模型提示行（spec 2026-12-15 §9.7）：文案纯函数 + 落库 / 推送两步。其依赖 stream-relay
// 的传递依赖不含本模块，此处引入不构成环
import {
  formatModelRestoreNotice,
  formatModelSwitchNotice,
  insertModelNotice,
  pushModelNotice,
} from './session-model-notice';
import type { MessageRow } from '../storage/messages/repo';
// 周期注入合批清理钩子 + 人工答复排队清理钩子（agent/router-service 模块级
// 状态——无实例依赖；其传递依赖不含 im/session-ops，不构成环）
import { clearPendingCycleInject, clearPendingHumanAnswers } from '../agent/router-service';
import { logger } from '../logger';
// 解散会话真删数据（设计 2026-12-19-workspace-delete-teardown §5.4）：流中继的会话墓碑与两个整理
// 入口、成批删行的唯一写者。这两个模块都不反向 import im/，此处引入不构成环
import {
  dropPendingEventsForMessages,
  flushEventBuffer,
  markSessionsDeleted,
} from '../agent/stream-relay';
import { listSessionMessageIds, purgeSessionRows } from '../storage/workspace-teardown';
// 远端会话 · 步 1：绑定表判定 + 会话摘要的 remote 投影（叶子模块，无回边）
import { isRemoteBoundSession, listRemoteBindings } from '../storage/sessions/remote-bindings';
import { remoteInfoFromBinding, type SessionRemoteInfo } from './remote-session-summary';
// 占位标题抽到叶子模块（远端会话引擎端口可静态引用而不入导入环）
import { PLACEHOLDER_TITLE } from './session-title';

/** 协作会话目标（spec §4.4 + 2026-10-22 §5.1）：
 *  单 agent / 团队快照展开 / 建会临时组队（members 多选 + 主 agent） */
export type CollabTarget =
  | { type: 'agent'; instanceId: string }
  | { type: 'team'; teamId: string }
  | { type: 'members'; instanceIds: string[]; leaderInstanceId: string };

export { PLACEHOLDER_TITLE } from './session-title';

/**
 * workspace 未设置默认会话 agent（spec §4.4）。
 * message 以 'NO_DEFAULT_AGENT' 开头：Electron IPC 序列化只保留 message，
 * renderer 靠 message 子串识别后弹一次性选择/引导（types.d.ts 契约）。
 */
export class NoDefaultAgentError extends Error {
  readonly code = 'NO_DEFAULT_AGENT' as const;

  constructor(workspaceId: string) {
    super(`NO_DEFAULT_AGENT: workspace ${workspaceId} 未设置默认会话 agent`);
    this.name = 'NoDefaultAgentError';
  }
}

export interface SessionMemberInfo {
  instanceId: string;
  agentName: string;
  iconEmoji: string;
  lastRunning: boolean;
  /** 会话创建时的 leader 快照（session_members.is_leader；接待判定依据，spec §3.3） */
  isLeader: boolean;
  /**
   * 视觉输入能力（spec 2026-09-26-image-input-multimodal §8）：与 spawn 同源
   * resolveVisionCapability 解析（provider_models.vision → 预设表 → false），
   * 算的是**本会话实际使用的模型**（spec 2026-12-15-member-session-model-override §5.3 #9：
   * 会话临时 ?? 成员配置 ?? 定义，经 resolveTurnModel）。
   * 仅 UX 提示用；运行时以 AGENT_CONFIG.vision 快照为准（防换模型竞态）。
   * 成员没有可用模型（三层都没有）时恒 false。
   */
  vision: boolean;
  /**
   * 不可用原因（spec 2026-12-05-plugin-master-switch-agents §3.2）：成员的定义是插件自带的
   * 智能体、且该插件在本成员所在工作空间停用 → 'plugin_disabled'；否则 null（含非插件定义）。
   * 每次读会话成员时现算，不落库。可选只为兼容旧载荷与存量夹具——缺省 = 可用。
   */
  unavailableReason?: AgentUnavailableReason | null;
  /**
   * 本会话给这个成员设的临时模型（spec 2026-12-15-member-session-model-override §8）；null = 没有。
   * 随会话存盘，只对「会话」生效。
   * 下面两个字段可选只为兼容旧载荷与存量夹具：主进程读会话成员时恒带键，缺键时界面按
   * 「跟随配置、模型名未知」处理（spec §8）。
   */
  sessionModel?: { providerId: string; modelName: string } | null;
  /** 成员配置模型（成员配置 ?? 定义）；null = 未配置 */
  configuredModel?: { providerId: string; modelName: string } | null;
}

export interface SessionSummary {
  id: string;
  workspaceId: string;
  title: string;
  /** 1=自动命名（可被 LLM 替换）；0=用户命名/已手动改名（spec D4） */
  titleAuto: boolean;
  kind: SessionRow['kind'];
  lastMessageAt: number | null;
  /** 置顶时间戳（spec 2026-10-22 §4.1）；null=未置顶 */
  pinnedAt: number | null;
  /** 所属分组 id（spec 2026-10-22 §4）；null=未分组 */
  groupId: string | null;
  /** 分组名（LEFT JOIN session_groups 带出）；null=未分组 */
  groupName: string | null;
  /** 会话类型（spec 2026-10-22 §3.1）；null=泛化创建路径 */
  sessionType: 'quick' | 'collab' | null;
  /**
   * 生命周期 v2 三字段（spec 2026-11-13-task-human-loop-lifecycle §5.4）：
   * 会话关联的最新非终态任务（tasks.execution_session_id 反查）的委派方向
   * （'in'=外派执行 / 'out'=委派跟踪）；null=无活跃任务关联。
   */
  delegationRole: 'in' | 'out' | null;
  /**
   * 只读态（P1 唯一只读源）：= delegationRole === 'out' 且不是远端绑定会话——
   * 未绑定的委派跟踪会话输入框禁用；已绑定的远端会话由对端承载对话（远端会话 ·
   * 步 1 §7.3 翻转）。
   */
  readOnly: boolean;
  /**
   * 会话关联的最新非终态任务 id（T-xxx）；null=无活跃任务关联。
   * 同会话多任务时取 created_at 最大的非终态行（renderer 任务详情跳转消费）。
   */
  taskId: string | null;
  /**
   * 团队归属（2026-12-01 团队作用域设计 §6.2）：null=基础作用域；
   * 团队解散 FK SET NULL 后与 teamName 一同回落 null。
   */
  teamId: string | null;
  /** 所属团队名（2026-12-01 团队作用域设计 §8——会话头部徽标）；团队不存在 → null */
  teamName: string | null;
  /**
   * 远端会话投影（远端会话 · 步 1，spec 2026-12-25-remote-session-parity §7.3）：
   * 主节点上绑定到子节点会话的本地会话带一份；本地会话为 null。
   * 可选只为兼容旧载荷与存量夹具（缺省 = 非远端）。
   */
  remote?: SessionRemoteInfo | null;
  members: SessionMemberInfo[];
}

/** 事务核心的成员写入项：instance_id + is_leader 快照位 */
interface MemberWrite {
  instanceId: string;
  isLeader: boolean;
}

/**
 * 事务核心：insertSession + 按 members 写 session_members（含 is_leader）。
 * 原子性：任一成员写入抛错（典型：FK 命中不存在的 instance_id），整笔回滚，
 * 不留 orphan 空会话。
 */
function insertSessionWithMembers(args: {
  workspaceId: string;
  title: string;
  titleAuto: boolean;
  kind: SessionRow['kind'];
  members: MemberWrite[];
  /** 会话类型定型（spec 2026-10-22 §3.1）；缺省 → NULL（泛化创建路径） */
  sessionType?: 'quick' | 'collab';
  /** 团队归属（2026-12-01 团队作用域设计 §6.2）：缺省 NULL = 基础作用域 */
  teamId?: string | null;
}): SessionRow {
  const db = getDb();
  const tx = db.transaction((a: {
    workspaceId: string;
    title: string;
    titleAuto: boolean;
    kind: SessionRow['kind'];
    members: MemberWrite[];
    sessionType?: 'quick' | 'collab';
    teamId?: string | null;
  }): SessionRow => {
    const row = insertSession({
      workspaceId: a.workspaceId,
      title: a.title,
      kind: a.kind,
      titleAuto: a.titleAuto,
      sessionType: a.sessionType,
      teamId: a.teamId,
    });
    for (const m of a.members) {
      addSessionMember(row.id, m.instanceId, m.isLeader);
    }
    return row;
  });
  return tx(args);
}

/**
 * 泛化创建：memberInstanceIds 全部以非 leader 入会（title_auto=0）。
 * 双流程（createQuick/createCollab）之外的通用入口——测试夹具与
 * task_execution 等系统命名路径使用。
 */
export function createSession(input: {
  workspaceId: string;
  title: string;
  /** 成员 instance_id 列表；缺省/空数组 → 创建后无成员 */
  memberInstanceIds?: string[];
  kind?: SessionRow['kind'];
}): SessionRow {
  return insertSessionWithMembers({
    workspaceId: input.workspaceId,
    title: input.title,
    titleAuto: false,
    kind: input.kind ?? 'chat',
    members: (input.memberInstanceIds ?? []).map((iid) => ({ instanceId: iid, isLeader: false })),
  });
}

/**
 * 快速会话（spec §4.4）：workspace 默认 agent 单成员直达。
 * - 无默认 agent → NoDefaultAgentError（renderer 弹一次性选择/引导）
 * - 默认 agent 不可用（所属插件在本工作空间已停用，spec 2026-12-05-plugin-master-switch-agents
 *   §3.3）→ 同一个 NoDefaultAgentError：与「未设置」同一出口，走现有的选择 / 引导，零建会副作用
 * - title='新会话' + title_auto=1；唯一成员 is_leader=1（接待判定）
 */
export function createQuickSession(workspaceId: string): SessionRow {
  const ws = getWorkspace(workspaceId);
  if (!ws) throw new Error(`未找到 workspace: ${workspaceId}`);
  if (!ws.defaultAgentInstanceId) throw new NoDefaultAgentError(workspaceId);
  if (memberUnavailableReason(ws.defaultAgentInstanceId) !== null) {
    throw new NoDefaultAgentError(workspaceId);
  }

  return insertSessionWithMembers({
    workspaceId,
    title: PLACEHOLDER_TITLE,
    titleAuto: true,
    kind: 'chat',
    members: [{ instanceId: ws.defaultAgentInstanceId, isLeader: true }],
    sessionType: 'quick',
  });
}

/** 协作会话拒绝文案（文案表「协作会话」，spec 2026-12-05-plugin-master-switch-agents）；name = 成员显示名 */
function unavailableCollabMemberMessage(name: string): string {
  return `「${name}」所属插件在本工作空间已停用，不能作为会话成员`;
}

/**
 * 解析并校验会话目标成员、团队归属与会话类型（createCollabSession 与 updateEmptySessionTarget 单源复用，
 * 避免两处校验与插件总闸逻辑漂移；spec 2026-12-14 §4.1/§4.2）：
 * - target.type === 'team' 或去重后 members.length > 1 → sessionType = 'collab'
 * - 否则（单 agent 或去重后 1 人的 members）→ sessionType = 'quick'
 */
function resolveTargetMembers(
  workspaceId: string,
  target: CollabTarget,
): { members: MemberWrite[]; teamId: string | null; sessionType: 'quick' | 'collab' } {
  let members: MemberWrite[];
  // 团队归属（2026-12-01 团队作用域设计）：只有从团队建/切的会话挂团队，其余为 NULL。
  let teamId: string | null = null;
  if (target.type === 'agent') {
    // 按实例查成员：这条分支既有的存在性由外键兜底（不校验所属工作空间），成员行不在
    // （查不到）就不判，照旧走到外键报错
    const targetMember = getMemberByInstanceId(target.instanceId);
    if (targetMember?.unavailableReason != null) {
      throw new AgentUnavailableError(unavailableCollabMemberMessage(targetMember.agentName));
    }
    members = [{ instanceId: target.instanceId, isLeader: true }];
  } else if (target.type === 'members') {
    // 校验顺序（spec 2026-10-22 §5.2）：先去重 → 空列表 → leader 越集 → 成员存在性
    const ids = [...new Set(target.instanceIds)];
    if (ids.length === 0) throw new Error('会话目标不能为空：请至少选择一个 agent');
    if (!ids.includes(target.leaderInstanceId)) throw new Error('主 agent 必须是所选成员之一');
    const wsMembers = listMembers(workspaceId);
    const validIds = new Set(wsMembers.map((m) => m.instanceId));
    const invalid = ids.find((id) => !validIds.has(id));
    if (invalid !== undefined) {
      throw new Error(`成员不存在或不属于当前工作空间：${invalid}`);
    }
    // 整笔拒绝；文案里的名字取所选次序里第一个不可用的成员
    const memberById = new Map(wsMembers.map((m) => [m.instanceId, m]));
    for (const id of ids) {
      const m = memberById.get(id);
      if (m?.unavailableReason != null) {
        throw new AgentUnavailableError(unavailableCollabMemberMessage(m.agentName));
      }
    }
    // leader 唯一（ids 已去重 → 恰一条 isLeader=true），其余成员 is_leader=0
    members = ids.map((id) => ({ instanceId: id, isLeader: id === target.leaderInstanceId }));
  } else {
    const team = listTeams(workspaceId).find((t) => t.id === target.teamId);
    if (!team) throw new Error(`团队不存在: ${target.teamId}`);
    if (team.members.length === 0) {
      throw new Error(`团队 ${team.name} 无成员，无法创建会话`);
    }
    // 队长不可用 → 拒绝（队长恒在成员集内，剔除后至少还剩队长）
    const leader = team.members.find((m) => m.instanceId === team.leaderInstanceId);
    if (leader?.unavailableReason != null) {
      throw new AgentUnavailableError(`团队「${team.name}」的队长所属插件在本工作空间已停用，无法创建会话`);
    }
    members = team.members
      .filter((m) => m.instanceId === team.leaderInstanceId || m.unavailableReason == null)
      .map((m) => ({ instanceId: m.instanceId, isLeader: m.instanceId === team.leaderInstanceId }));
    teamId = team.id;
  }

  const sessionType: 'quick' | 'collab' =
    target.type === 'team' || members.length > 1 ? 'collab' : 'quick';
  return { members, teamId, sessionType };
}

/**
 * 协作会话（spec §4.4；2026-12-14 §4.1 收口单成员类型为 'quick'）：
 * - target 单 agent → 单成员 is_leader=1，落 session_type='quick'
 * - target 团队 → listTeams 取当前成员快照展开写入；leader 成员 is_leader=1，落 'collab'
 *   （建会后团队变更不影响本会话，spec §7「团队编辑」行）
 * - target members → 建会临时组队（spec 2026-10-22 §5.1）：多选 + 主 agent，
 *   去重后校验成员集合法性并按 is_leader 快照写入（1 人落 'quick'，≥2 人落 'collab'）
 * - title 留空（null/空白）→ 占位标题 + title_auto=1；用户命名 → title_auto=0
 * - opts.kind：会话 kind 覆写（缺省 'chat'）——M5.3 外派团队执行会话用
 *   'task_execution'（与本地任务执行会话同 kind 口径）
 * - 插件总闸（spec 2026-12-05-plugin-master-switch-agents §3.3，R11）：所属插件在本工作空间已
 *   停用的插件智能体不能成为会话成员——agent 目标不可用 → 拒绝；members 目标里有不可用成员
 *   （不论是否主 agent）→ 整笔拒绝（不悄悄剔除：用户明确选了这几个）；team 目标队长不可用 →
 *   拒绝，非队长成员不可用 → 剔除后再建（团队的成员关系跨启停长期存在，不剔除就没法给
 *   「含一个停用插件智能体的团队」建会话）。拒绝都发生在 insertSessionWithMembers 之前
 */
export function createCollabSession(
  workspaceId: string,
  title: string | null,
  target: CollabTarget,
  opts?: { kind?: SessionRow['kind'] },
): SessionRow {
  const ws = getWorkspace(workspaceId);
  if (!ws) throw new Error(`未找到 workspace: ${workspaceId}`);

  // 留空语义（null/undefined/空串/全空白）统一归一为 null → 占位标题 + title_auto=1
  const userTitle = title?.trim() || null;
  const { members, teamId, sessionType } = resolveTargetMembers(workspaceId, target);

  return insertSessionWithMembers({
    workspaceId,
    title: userTitle ?? PLACEHOLDER_TITLE,
    titleAuto: userTitle === null,
    kind: opts?.kind ?? 'chat',
    members,
    sessionType,
    teamId,
  });
}

/**
 * 空会话原地更换目标（spec 2026-12-14 §4.2）：
 * 全部五道前置守卫与替换写操作在单一 SQLite 事务内原子执行，防止与并发发送消息产生竞态：
 *   1. 会话存在
 *   2. kind === 'chat'（拒绝 task_execution）
 *   3. messages 表中该会话无任何消息
 *   4. tasks 表中无 execution_session_id 指向该会话的任务
 *   5. resolveTargetMembers 全部合法性与插件总闸校验通过
 * 替换成员时一并清掉被换出成员的会话临时模型（spec 2026-12-15 §7.2，同一事务）。
 */
export function updateEmptySessionTarget(sessionId: string, target: CollabTarget): SessionRow {
  const db = getDb();
  const tx = db.transaction((): SessionRow => {
    const session = getSession(sessionId);
    if (!session) throw new Error(`会话不存在: ${sessionId}`);
    if (session.kind !== 'chat') {
      throw new Error('任务执行会话不支持更换成员');
    }
    if (sessionHasMessages(sessionId)) {
      throw new Error('已有消息的会话不支持更换成员，请使用「用相同成员新开会话」');
    }
    const hasTask = db
      .prepare('SELECT 1 FROM tasks WHERE execution_session_id = ? LIMIT 1')
      .get(sessionId);
    if (hasTask) {
      throw new Error('已关联任务的会话不支持更换成员');
    }
    const { members, teamId, sessionType } = resolveTargetMembers(session.workspaceId, target);
    // 被换出成员的会话临时模型一并清掉（spec 2026-12-15-member-session-model-override §7.2）——
    // 与成员替换同一事务
    clearSwappedOutSessionModels(sessionId, members.map((m) => m.instanceId));
    return replaceSessionMembersAndMeta(sessionId, { members, sessionType, teamId });
  });
  return tx();
}

/**
 * 空会话换对象时清掉被换出成员的会话临时模型（spec 2026-12-15-member-session-model-override
 * §7.2）：临时模型跟着「这个会话里的这个成员」走，成员不在会话里了那一行就没有意义；
 * 新旧名单里都有的成员保留自己的。只动本会话的行——同一个成员在别的会话的临时模型不受影响。
 * 调用方须在替换会话成员的同一事务内调用（先读旧名单、再由调用方替换）。
 */
function clearSwappedOutSessionModels(sessionId: string, nextInstanceIds: readonly string[]): void {
  const db = getDb();
  const before = db
    .prepare('SELECT instance_id FROM session_members WHERE session_id = ?')
    .all(sessionId) as Array<{ instance_id: string }>;
  const staying = new Set(nextInstanceIds);
  const swappedOut = before.map((r) => r.instance_id).filter((id) => !staying.has(id));
  if (swappedOut.length === 0) return;
  db.prepare(
    `DELETE FROM session_model_overrides
      WHERE session_id = ? AND instance_id IN (${swappedOut.map(() => '?').join(',')})`,
  ).run(sessionId, ...swappedOut);
}

/**
 * 重命名会话。空串或仅空白不在此层校验——由调用方按业务规则决定。
 */
export function renameSession(id: string, title: string): void {
  repoRenameSession(id, title);
}

/**
 * 解散会话里失败只留痕的整理步骤（设计 2026-12-19-workspace-delete-teardown §5.8 / 附录 C8 ③，
 * 与删除工作空间同款）：排空缓冲、丢弃残留都不是正确性前提——迟到的流事件另有流中继的
 * 会话墓碑与缓冲区自愈两层防护兜住。
 */
function tidyStep(sessionId: string, what: string, step: () => void): void {
  try {
    step();
  } catch (err) {
    logger.warn(`解散会话：${what}失败（不阻塞删除）`, {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 解散会话——真正删掉它的数据（设计 docs/specs/2026-12-19-workspace-delete-teardown-design.md §5.4）。
 *
 * 此前只删会话行：`messages.session_id` 没有外键，消息与事件谁都不删（孤儿数据的主要来源）。
 * 现在的顺序：
 *   1. 两个挂起清理——周期注入合批窗口（C1 Task 3，防到期向死会话注入 / 派发）与人工答复排队
 *      （2026-12-10 Task 4，防空闲边沿向已解散会话叫起 / 派发）
 *   2. 打墓碑——此后该会话的流 chunk（迟到的 text / end、新开的 start）在流中继入口被丢弃
 *   3. 排空缓冲区——让已停的流的事件随消息一起被删，少走一遍缓冲区自愈
 *   4. 一个事务：会话族（会话级记忆索引 → 记忆主表 → 压缩事件 → 消息 → 文件读记录，**必须先于
 *      删会话行**——级联先带走记忆主表行，索引里的词就删不掉）+ 删会话行（`session_members`
 *      随外键级联；会话授权与 `sessionEnded` 事件在 `deleteSession` 里，随之进事务）。
 *      任一步失败整体回滚、错误原样抛出，此时不丢弃缓冲事件
 *   5. 提交之后丢弃缓冲区里这些消息的残留事件（兜住打墓碑之前已在 pending 里的）
 *
 * 停该会话的活跃流与在途链（`RouterService.stopAll`）不在这里——`im/` 不依赖
 * `agent/router-bootstrap`，由 `session:delete` 处理器经装配注入的回调在调用本函数之前完成。
 */
export function deleteSessionOp(id: string): void {
  clearPendingCycleInject(id);
  clearPendingHumanAnswers(id);
  markSessionsDeleted([id]);
  let flushed = true;
  tidyStep(id, '事件缓冲区排空', () => {
    flushed = flushEventBuffer();
  });
  if (!flushed) {
    logger.warn('解散会话：事件缓冲区排空未完成（保留的待重试项由删除后的丢弃与缓冲自愈兜底）', {
      sessionId: id,
    });
  }
  // 删行之前读出该会话的消息 id——删完就查不到了
  const messageIds = listSessionMessageIds([id]);
  // 写锁在事务一开始就拿（BEGIN IMMEDIATE；定点回归验收 D1 的同类窗口，2026-12-20）：purgeSessionRows 的第一条
  // 语句是读（读会话级记忆行），随后逐行分词，第一条写语句才发出——deferred 事务的读快照若在分词期间被
  // 别的进程的提交弄过期，升级写锁会被 SQLite 立刻拒绝（SQLITE_BUSY_SNAPSHOT，报 database is locked，
  // 忙等处理器不介入）。一开始就拿写锁：「等别的写者」变成事务开头的普通锁等待。
  getDb()
    .transaction(() => {
      purgeSessionRows([id]);
      deleteSession(id);
    })
    .immediate();
  tidyStep(id, '丢弃缓冲区里已删消息的残留事件', () => {
    dropPendingEventsForMessages(messageIds);
  });
}

/**
 * 团队名点查：单个 teamId 查 teams.name；团队不存在（解散后等）→ null。
 * T5 起会话列表（getSessionsForWorkspace）改走 listSessionsWithGroup 的
 * LEFT JOIN teams 一次带出，本函数保留给单会话摘要
 * （session.ipc.handlers.ts 的 toSummary——建会时刻从裸 SessionRow 点查名）。
 */
export function lookupTeamName(teamId: string | null): string | null {
  if (!teamId) return null;
  const row = getDb()
    .prepare('SELECT name FROM teams WHERE id = ?')
    .get(teamId) as { name: string } | undefined;
  return row?.name ?? null;
}

/**
 * 分组名点查：单个 groupId 查 session_groups.name；未分组或分组不存在 → null。
 * 供 session:updateTarget 的 toSummary 保留既有分组的 groupName（避免空会话已归组并置顶时
 * 换目标把 groupName 刷成 null）。
 */
export function lookupGroupName(groupId: string | null): string | null {
  if (!groupId) return null;
  const row = getDb()
    .prepare('SELECT name FROM session_groups WHERE id = ?')
    .get(groupId) as { name: string } | undefined;
  return row?.name ?? null;
}

/**
 * 列出某 workspace 下的全部会话（含成员信息 + 生命周期三字段）。
 * workspaceId 缺省 → 返回全部 workspace 的会话（仅迁移/调试用，
 * IM 入口应总是带 workspaceId 过滤）。
 *
 * 数据源走 listSessionsWithGroup（spec 2026-10-22 §4.1 排序契约单源），
 * 顺带把 pinned/group/sessionType 带进 summary；团队名由同一查询的
 * LEFT JOIN teams 带出（T5 / M-11：不再逐会话点查 teams）。listAllSessions
 * 路径不 JOIN 分组与团队名，归一为 null 以免消费方（Task 4 IPC / Task 5、7
 * 渲染层）区分两条数据源。
 *
 * 生命周期三字段（spec 2026-11-13-task-human-loop-lifecycle §5.4）批量派生：
 * 会话全集建好后一次反查 tasks（execution_session_id IN (...) AND 非终态），
 * 同会话多任务取 created_at 最大行——避免逐会话点查 N+1。
 */
export function getSessionsForWorkspace(workspaceId?: string): SessionSummary[] {
  const sessions: SessionWithGroupRow[] = workspaceId
    ? listSessionsWithGroup(workspaceId)
    : listAllSessions().map((s) => ({ ...s, groupName: null, teamName: null }));

  // 最新非终态任务反查（spec §5.4）：created_at ASC 遍历后写覆盖 → 桶内最后写即最新；
  // 终态集合与状态机三终态对齐（completed/failed/cancelled，state-machine.ts）
  const latestTask = new Map<string, { id: string; delegationRole: 'in' | 'out' | null }>();
  if (sessions.length > 0) {
    const placeholders = sessions.map(() => '?').join(',');
    const rows = getDb()
      .prepare(
        `SELECT id, execution_session_id, delegation_role FROM tasks
         WHERE execution_session_id IN (${placeholders})
           AND status NOT IN ('completed', 'failed', 'cancelled')
         ORDER BY created_at ASC`,
      )
      .all(...sessions.map((s) => s.id)) as Array<{
      id: string;
      execution_session_id: string;
      delegation_role: string | null;
    }>;
    for (const r of rows) {
      latestTask.set(r.execution_session_id, {
        id: r.id,
        delegationRole: r.delegation_role === 'in' || r.delegation_role === 'out' ? r.delegation_role : null,
      });
    }
  }

  // 远端投影批量取：一次读全量绑定行建 Map，避免逐会话 N+1（几千条会话是常态）
  const bindingsBySession = new Map(
    listRemoteBindings().map((row) => [row.sessionId, row] as const),
  );

  return sessions.map((s) => {
    const task = latestTask.get(s.id);
    const binding = bindingsBySession.get(s.id);
    const remote = binding === undefined ? null : remoteInfoFromBinding(binding);
    return {
      id: s.id,
      workspaceId: s.workspaceId,
      title: s.title,
      titleAuto: s.titleAuto,
      kind: s.kind,
      lastMessageAt: s.lastMessageAt,
      pinnedAt: s.pinnedAt,
      groupId: s.groupId,
      groupName: s.groupName ?? null,
      sessionType: s.sessionType,
      delegationRole: task?.delegationRole ?? null,
      // 远端会话没有本地成员，但对话由对端承载——只读语义翻转（远端会话 · 步 1 §7.3）
      readOnly: task?.delegationRole === 'out' && remote === null,
      taskId: task?.id ?? null,
      teamId: s.teamId,
      teamName: s.teamName,
      remote,
      members: getSessionMembersInfo(s.id),
    };
  });
}

/**
 * 读会话成员信息：JOIN session_members → workspace_agent_members → agent_definitions；
 * isLeader 读 session_members.is_leader 快照列（建会时写入，spec §3.3）；
 * 模型字段与 vision 走解析链（spec 2026-12-15-member-session-model-override §5.3 #9）：
 *   - vision 按**本会话实际使用的模型**算——resolveTurnModel(会话, 成员)：
 *     会话临时 ?? 成员配置 ?? 定义（此前按成员 def 的模型算，成员配置 / 会话临时换了模型就算错）
 *   - sessionModel = 会话临时模型（没有 = null）；configuredModel = 成员配置模型（成员配置 ?? 定义）
 * unavailableReason 按成员 def 的 id 与所在工作空间现算（spec 2026-12-05 §3.2——
 * 判定的唯一入口在 agent/definition-availability）。
 *
 * 空成员返回 []（不抛错）。
 */
export function getSessionMembersInfo(sessionId: string): SessionMemberInfo[] {
  const db = getDb();

  const rows = db
    .prepare(
      `SELECT m.instance_id, m.is_leader, a.last_running, d.name, d.icon_emoji,
              a.workspace_id, d.id AS agent_definition_id
       FROM session_members m
       JOIN workspace_agent_members a ON m.instance_id = a.instance_id
       JOIN agent_definitions d ON a.agent_definition_id = d.id
       WHERE m.session_id = ?
       ORDER BY m.added_at ASC`,
    )
    .all(sessionId) as Array<{
    instance_id: string;
    is_leader: number;
    last_running: number;
    name: string;
    icon_emoji: string;
    workspace_id: string;
    agent_definition_id: string;
  }>;

  return rows.map((r) => {
    const turnModel = resolveTurnModel(sessionId, r.instance_id);
    // 本会话实际模型不是会话临时时，它本身就是成员配置模型，不必再查一次
    const configured =
      turnModel?.source === 'session' ? resolveMemberModel(r.instance_id) : turnModel;
    return {
      instanceId: r.instance_id,
      agentName: r.name,
      iconEmoji: r.icon_emoji,
      lastRunning: r.last_running === 1,
      isLeader: r.is_leader === 1,
      vision: turnModel
        ? resolveVisionCapability(turnModel.providerId, turnModel.modelName)
        : false,
      unavailableReason: agentUnavailableReason(r.agent_definition_id, r.workspace_id),
      sessionModel: turnModel?.source === 'session' ? modelRefOf(turnModel) : null,
      configuredModel: modelRefOf(configured),
    };
  });
}

/** 解析链结果 → 载荷带的两项（source / thinkingJson 不下发：界面只认供应商与模型名） */
function modelRefOf(model: { providerId: string; modelName: string } | null): {
  providerId: string;
  modelName: string;
} | null {
  return model ? { providerId: model.providerId, modelName: model.modelName } : null;
}

/** 会话临时模型的选择（供应商 + 模型名；思维配置跟随模型级）——IPC session:setModelOverride 第三参 */
export interface SessionModelRef {
  providerId: string;
  modelName: string;
}

/** setSessionModelOverride 的入参（IPC session:setModelOverride 的三个位置参数） */
export interface SetSessionModelOverrideInput {
  sessionId: string;
  /** 要设置的会话成员；一次调用覆盖单个成员切换、「同步到全部」、恢复默认三种操作 */
  instanceIds: string[];
  /** null = 清除这些成员的临时模型（恢复默认） */
  model: SessionModelRef | null;
}

/**
 * 委派跟踪会话（只读）：与 getSessionsForWorkspace 派生 readOnly 同口径——该会话最新的
 * 非终态任务的 delegation_role === 'out'（且不是远端绑定会话；远端绑定会话由
 * setSessionModelOverride 前的 isRemoteBoundSession 先拦，见远端会话 · 步 1 §7.3）。
 * 这里是单会话的点查（列表是批量 IN 查询），两处口径由
 * tests/im/set-model-override.test.ts 的契约用例绑在一起。
 */
function isDelegationTrackingSession(sessionId: string): boolean {
  const row = getDb()
    .prepare(
      `SELECT delegation_role FROM tasks
        WHERE execution_session_id = ?
          AND status NOT IN ('completed', 'failed', 'cancelled')
        ORDER BY created_at DESC
        LIMIT 1`,
    )
    .get(sessionId) as { delegation_role: string | null } | undefined;
  return row?.delegation_role === 'out';
}

/**
 * 会话在 messages 表里有没有任何一行——「空会话」的判据。换对象守卫与模型提示行共用（删供应商
 * 清会话临时模型时落不落提示行也看它）：提示行自己也是 messages 里的一行，空会话上落了它就
 * 不再是空会话（见 setSessionModelOverride）。
 */
export function sessionHasMessages(sessionId: string): boolean {
  return getDb().prepare('SELECT 1 FROM messages WHERE session_id = ? LIMIT 1').get(sessionId) !== undefined;
}

/**
 * session:setModelOverride 入参的形状先验（IPC 载荷不可信，与 agent:setMemberModel 同款）：
 * 非法即抛人话错误、零写入——不给调用方裸 TypeError 或「会话不存在: undefined」。
 * 只判形状；会话 / 成员 / 供应商是否存在由 setSessionModelOverride 判。
 */
function assertSessionModelOverrideInput(input: SetSessionModelOverrideInput): void {
  const bad = (why: string): string => `入参格式不正确（应为 { sessionId, instanceIds, model }）：${why}`;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error(bad('不是对象'));
  }
  if (typeof input.sessionId !== 'string' || !input.sessionId) {
    throw new Error(bad('sessionId 须为非空字符串'));
  }
  if (!Array.isArray(input.instanceIds)) {
    throw new Error(bad('instanceIds 须为成员 id 数组'));
  }
  if (!input.instanceIds.every((id) => typeof id === 'string' && id)) {
    throw new Error(bad('instanceIds 须为成员 id 数组（非空字符串）'));
  }
  const model = input.model;
  if (model === null) return;
  if (model === undefined) throw new Error(bad('缺 model（null = 恢复默认）'));
  if (typeof model !== 'object' || Array.isArray(model)) {
    throw new Error('model 须为 { providerId, modelName } 对象或 null（null = 恢复默认）');
  }
  if (typeof model.providerId !== 'string' || !model.providerId) {
    throw new Error(bad('model.providerId 须为非空字符串'));
  }
  if (typeof model.modelName !== 'string' || !model.modelName) {
    throw new Error(bad('model.modelName 须为非空字符串'));
  }
}

/**
 * 设置 / 清除会话临时模型（spec 2026-12-15-member-session-model-override §7.2）。单事务：
 * 校验、写临时行、落提示行同成同败；提交后才推送提示行。
 *
 * 校验（全部通过才写）：载荷形状（sessionId 非空字符串、instanceIds 成员 id 数组、model 为
 * null 或 { providerId, modelName }——IPC 载荷不可信，人话报错而不是裸 TypeError）、会话存在、
 * 不是远端绑定会话（模型由对端配置决定）、不是只读（委派跟踪）会话、instanceIds 非空且都是
 * 该会话成员；设置时供应商
 * 须存在（清除时只要求会话与成员匹配——供应商已被删的残留临时行也要清得掉）。
 * 会话 kind 不限（2026-12-24 负责人反馈起本地任务执行会话也可切会话临时模型，原先的
 * kind === 'chat' 校验已去掉；委派跟踪的只读会话由 isDelegationTrackingSession 拒）。
 *
 * 每个被选中的成员按下面判定（不产生变更的成员跳过）：
 *   - 清除：有临时行 → 删，计入「已恢复默认」
 *   - 设置：选的是该成员的配置模型 → **清掉临时行**（等同恢复默认——不留一行与配置相同的
 *            临时模型），计入「已恢复默认」；本来就没有临时行则不变
 *            选的就是当前的临时模型 → 不变
 *            其它 → 写 / 覆盖临时行，计入「切换」（来源 = 本会话此前的实际模型，没有则 null）
 * 有变更才落系统行（文案见 session-model-notice，spec §9.7）：有切换落一条切换行、有恢复落一条
 * 恢复行。**会话还没有任何消息时不落**：提示行本身是一条消息，空会话落了它就不再是空会话，
 * 「空会话换对象」会被已有消息守卫拒掉；时间线里也还没有可标注的对话（表头的模型芯片照常显示）。
 *
 * 不触发任何重配置：会话临时模型按轮下发（spec §6），下一轮自然生效。
 * 返回更新后的会话成员清单（会话成员顺序）。
 */
export function setSessionModelOverride(input: SetSessionModelOverrideInput): SessionMemberInfo[] {
  assertSessionModelOverrideInput(input);
  const sessionId = input.sessionId;
  const requested: string[] = input.instanceIds;
  const model = input.model;
  const notices: MessageRow[] = [];
  const tx = getDb().transaction((): SessionMemberInfo[] => {
    const session = getSession(sessionId);
    if (!session) throw new Error(`会话不存在: ${sessionId}`);
    // 远端会话 · 步 1 §7.3：闸的判据是「远端绑定会话（任意状态）」——模型由对端配置决定
    if (isRemoteBoundSession(sessionId)) throw new Error('远端会话的模型由对端配置决定，不能切换');
    // 2026-12-24 负责人反馈：任务执行会话也可切会话临时模型（只读委派跟踪会话仍拒，下一行）
    if (isDelegationTrackingSession(sessionId)) throw new Error('只读会话（委派跟踪）不支持切换模型');
    if (requested.length === 0) throw new Error('请至少选择一个成员');
    const members = getSessionMembersInfo(sessionId);
    const memberById = new Map(members.map((m) => [m.instanceId, m]));
    for (const id of requested) {
      if (typeof id !== 'string' || !memberById.has(id)) {
        throw new Error(`成员不在本会话中: ${String(id)}`);
      }
    }
    if (model !== null && !getProvider(model.providerId)) {
      throw new Error(`供应商不存在: ${model.providerId}`);
    }
    // 在写之前判（提示行自己算消息）
    const hasMessages = sessionHasMessages(sessionId);
    const targets = new Set(requested);

    // 按会话成员顺序处理（提示行里的成员名也按这个顺序，不按入参顺序）
    const switches: Array<{ name: string; from: string | null; to: string }> = [];
    const restored: string[] = [];
    for (const member of members) {
      if (!targets.has(member.instanceId)) continue;
      const before = resolveTurnModel(sessionId, member.instanceId);
      if (model === null) {
        if (before?.source !== 'session') continue;
        getDb()
          .prepare('DELETE FROM session_model_overrides WHERE session_id = ? AND instance_id = ?')
          .run(sessionId, member.instanceId);
        restored.push(member.agentName);
        continue;
      }
      // 与配置相同：不留临时行（成员配置后来改成与临时行一样时，这一行也成了多余的）；
      // 本来就没有临时行则无事可做
      const configured = resolveMemberModel(member.instanceId);
      if (configured?.providerId === model.providerId && configured.modelName === model.modelName) {
        if (before?.source === 'session') {
          getDb()
            .prepare('DELETE FROM session_model_overrides WHERE session_id = ? AND instance_id = ?')
            .run(sessionId, member.instanceId);
          restored.push(member.agentName);
        }
        continue;
      }
      if (
        before?.source === 'session' &&
        before.providerId === model.providerId &&
        before.modelName === model.modelName
      ) {
        continue; // 选的就是当前的临时模型
      }
      getDb()
        .prepare(
          `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name, thinking_json)
           VALUES (?, ?, ?, ?, NULL)
           ON CONFLICT(session_id, instance_id) DO UPDATE SET
             model_provider_id = excluded.model_provider_id,
             model_name = excluded.model_name,
             thinking_json = NULL,
             updated_at = datetime('now')`,
        )
        .run(sessionId, member.instanceId, model.providerId, model.modelName);
      switches.push({ name: member.agentName, from: before?.modelName ?? null, to: model.modelName });
    }
    if (hasMessages) {
      for (const body of [formatModelSwitchNotice(switches), formatModelRestoreNotice(restored)]) {
        if (body) notices.push(insertModelNotice(sessionId, body));
      }
    }
    return getSessionMembersInfo(sessionId);
  });
  const result = tx();
  // 推送只对已提交的行做（推送不能回滚，所以不放进事务）
  for (const row of notices) pushModelNotice(row);
  return result;
}

/**
 * 会话成员是否全部不可用（spec 2026-12-05-plugin-master-switch-agents §3.3(d)，R10）：
 * 没有成员（既有的「成员全部失效」）或每个成员都不可用 → true。
 * 只读判定的单点：sendUserMessage 的返回值用它；渲染层有同名判定，契约测试读本函数源码比对——
 * 改这里的表达式要同步那边。
 */
export function sessionMembersReadOnly(members: readonly SessionMemberInfo[]): boolean {
  return members.length === 0 || members.every((m) => m.unavailableReason != null);
}
