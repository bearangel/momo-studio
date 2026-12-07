// renderer/src/lib/member-status.ts
//
// 成员在线态判定的唯一入口（spec 2026-12-05-plugin-master-switch-agents §3.4 可见层 / R2；计划 Task 10）。
//
// 取舍一句话：「不可用优先于在线意图」。
//
// 背景：插件在工作空间里停用后，它自带的智能体成员被挂起，但成员行**保留** lastRunning = true——
// 那是用户的在线意图，插件重新启用后原样恢复。所以 lastRunning 不再等于「在线」：带
// unavailableReason 的成员一律不可用，无论 lastRunning。列表载荷（成员清单 / 会话成员 / 定义）的
// 这个字段由主进程每次现算；缺键（旧载荷）与 null 同义 = 可用。
//
// 渲染层判「在线 / 不可用」一律经本模块，生产代码不得裸读 `.lastRunning`。源码锁在
// member-status-lock.test.ts，允许清单已清空：新增读取点一律经本模块的 helper，不进清单。
import type { AgentUnavailableReason } from '../ipc/types';

/** 成员状态三态：不可用（所属插件在本工作空间停用）/ 在线 / 离线 */
export type MemberStatus = 'unavailable' | 'online' | 'offline';

/** helper 接受的最小成员形状：WorkspaceAgentMember 与 SessionMemberInfo 都满足 */
export interface MemberLike {
  lastRunning: boolean;
  unavailableReason?: AgentUnavailableReason | null;
}

/** 不可用成员的界面标记文案（与资源库「插件已停用」徽标同文） */
export const UNAVAILABLE_LABEL = '插件已停用';

/** 三态判定：unavailableReason 非空 → 'unavailable'；否则按 lastRunning（在线意图）。 */
export function memberStatus(m: MemberLike): MemberStatus {
  // != null：undefined（旧载荷缺键）与 null 同义 = 可用
  if (m.unavailableReason != null) return 'unavailable';
  return m.lastRunning ? 'online' : 'offline';
}

/** 是否在线：memberStatus(m) === 'online'。挂起但保留在线意图的成员不算在线。 */
export function isMemberOnline(m: MemberLike): boolean {
  return memberStatus(m) === 'online';
}

/** 只留可用的成员（返回新数组；元素是原引用、顺序不变）。 */
export function availableMembers<T extends { unavailableReason?: AgentUnavailableReason | null }>(
  list: readonly T[],
): T[] {
  return list.filter((m) => m.unavailableReason == null);
}

/**
 * 会话成员是否全部不可用 → 会话只读：没有成员（既有的「成员全部失效」口径），或每个成员都不可用。
 *
 * 与主进程 im/session-ops.ts 的同名函数是**同一个表达式**（主进程 sendUserMessage 的返回值用它；
 * member-status.test.ts 读两边的源码比对）——改这里要同步那边，反之亦然。
 */
export function sessionMembersReadOnly(members: readonly MemberLike[]): boolean {
  return members.length === 0 || members.every((m) => m.unavailableReason != null);
}

/**
 * 选择类界面的空态首句：工作空间有成员、但没有可用的（负责人 2026-12-07 定——只说这一句，不解释原因）。
 * 建团队 / 创建协作会话 / 选择默认会话智能体三个弹窗各自把它与自己原有的「去哪儿添加」指引拼成整句；
 * 一个成员都没有时不用它——那时「暂无智能体成员」字面成立。
 */
export const NO_AVAILABLE_MEMBERS_LEAD = '当前工作空间无可用智能体';

/**
 * 有成员、但每个成员都不可用。空清单 → false（选择类界面据此决定空态显示哪一句）。
 */
export function allMembersUnavailable(members: readonly MemberLike[]): boolean {
  return members.length > 0 && members.every((m) => m.unavailableReason != null);
}
