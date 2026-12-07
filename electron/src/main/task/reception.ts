// electron/src/main/task/reception.ts
//
// 任务接待者判定（计划 2026-12-05-plugin-master-switch-agents Task 6；设计
// docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3.3 生效层，R17 / R20 / U5）。
//
// 取舍一句话：「任务的接待者所属插件在本工作空间已停用时——执行器原地等待，手动启动 / 恢复先拒绝」。
//
// 接待者三选一（设计 §3.3 生效层 (e) 的定义；按次序取第一个解析得出来的）：
//   1. 指派成员（tasks.assignee_agent_id）——kickoff @ 的对象，新建执行会话时标 is_leader
//      （starter.createNewTaskRoom）。指派了但成员行不在 → null：不落到团队 / 会话，交给既有的
//      「指派 agent 已不在工作空间」
//   2. 目标团队的队长（teams.leader_instance_id）——团队执行会话的 is_leader 标记来源
//      （starter.createTeamTaskRoom）。团队的非队长成员不算接待者
//   3. 目标会话的队长（session_members.is_leader=1 里 added_at 最早的那个）——与
//      human-answer-inject 的投递目标同一取法（getSessionMembersInfo(...).find(isLeader)）
// 都没有 → null：没有接待者可判，后面既有的目标校验（「任务无委派目标」「目标团队已解散」
// 「目标会话不存在」）照旧处理。只带来源会话（source_session_id）、没有委派目标的任务同样
// 返回 null——来源会话的队长不在三选一之内。
//
// 设计要点：
//   - 可用性判定不在这里另写一份：只读 definition-availability 附在成员行上的 unavailableReason
//     （agent-queries 的 rowToMember 现算），每次读库现算、不缓存
//   - 叶子模块：只依赖 storage/db 与 agent 域的只读叶子（agent-queries / definition-availability）。
//     lifecycle-runs.ts 经 starter 进 tools 链的模块环（见其文件头），不得经本模块拖进重运行时
//     依赖——im/session-ops（→ agent/router-service、spawn-helpers）不引：会话队长在这里是一条
//     session_members 点查，取法与 getSessionMembersInfo(...).find(isLeader) 一致；团队队长同理
//     直接点查 teams.leader_instance_id（不引 agent/team，本模块的依赖面保持最小）
//   - 本模块只读：不写任务 / run / 人工请求的任何状态（写路径红线——状态只经 lifecycle-runs）
//
// 任务写入口的指派目标断言（同计划 Task 7；设计 §3.3 生效层·入口「任务指派」）：task:create /
// task:update 与 agent 工具 create_task 在写之前调 assertAssignTargetsAvailable——指派成员、目标
// 团队的现任队长不可用即抛，文案逐字。与 R20 同口径：「停用期间不能指派新任务」。判定入口同样是
// definition-availability，本模块不另写一份；已经指派的存量任务不归它管（执行器原地等待，见上）。
import { getDb } from '../storage/db';
import type { TaskRow } from '../storage/tasks/repo';
import { getMemberByInstanceId } from '../agent/agent-queries';
import {
  AgentUnavailableError,
  agentUnavailableReason,
  type AgentUnavailableReason,
} from '../agent/definition-availability';

/** 接待者：成员实例 + 给用户看的名字（agent 定义的名字） */
export interface TaskReception {
  instanceId: string;
  displayName: string;
}

/** 接待者 + 现算的可用性（模块内部用；对外只暴露 TaskReception） */
interface ResolvedReception extends TaskReception {
  unavailableReason: AgentUnavailableReason | null;
}

/** 成员实例 → 接待者（带现算的可用性）；成员行不存在 → null */
function memberReception(instanceId: string | null): ResolvedReception | null {
  if (instanceId === null) return null;
  const member = getMemberByInstanceId(instanceId);
  if (member === null) return null;
  return {
    instanceId: member.instanceId,
    displayName: member.agentName,
    unavailableReason: member.unavailableReason ?? null,
  };
}

/** 目标团队的名字与现任队长（teams.leader_instance_id）；团队不存在（已解散）→ null */
interface TeamBrief {
  name: string;
  leaderInstanceId: string;
}

function teamBrief(teamId: string): TeamBrief | null {
  const row = getDb()
    .prepare('SELECT name, leader_instance_id FROM teams WHERE id = ?')
    .get(teamId) as { name: string; leader_instance_id: string } | undefined;
  return row === undefined ? null : { name: row.name, leaderInstanceId: row.leader_instance_id };
}

/** 目标团队的队长 instanceId（teams.leader_instance_id）；团队不存在（已解散）→ null */
function teamLeaderInstanceId(teamId: string): string | null {
  return teamBrief(teamId)?.leaderInstanceId ?? null;
}

/** 目标会话的队长 → 接待者；会话不存在 / 没有队长 / 队长的成员行不在 → null */
function sessionLeaderReception(sessionId: string): ResolvedReception | null {
  const row = getDb()
    .prepare(
      `SELECT instance_id FROM session_members
        WHERE session_id = ? AND is_leader = 1
        ORDER BY added_at ASC LIMIT 1`,
    )
    .get(sessionId) as { instance_id: string } | undefined;
  return row === undefined ? null : memberReception(row.instance_id);
}

/** 按三选一解析任务的接待者；都没有 → null */
function resolveReception(task: TaskRow): ResolvedReception | null {
  if (task.assigneeAgentId) return memberReception(task.assigneeAgentId);
  if (task.targetTeamId) {
    const leader = memberReception(teamLeaderInstanceId(task.targetTeamId));
    if (leader) return leader;
  }
  if (task.targetSessionId) return sessionLeaderReception(task.targetSessionId);
  return null;
}

/** 不可用才留下接待者本身（可用 / 不存在 → null） */
function unavailableOf(reception: ResolvedReception | null): TaskReception | null {
  if (reception === null || reception.unavailableReason === null) return null;
  return { instanceId: reception.instanceId, displayName: reception.displayName };
}

/** 接待者三选一：指派成员；无指派时目标团队的队长；两者皆无时目标会话的队长。都没有 → null */
export function taskReception(task: TaskRow): TaskReception | null {
  const reception = resolveReception(task);
  if (reception === null) return null;
  return { instanceId: reception.instanceId, displayName: reception.displayName };
}

/** 接待者存在且不可用 → 返回它；否则 null */
export function taskReceptionUnavailable(task: TaskRow): TaskReception | null {
  return unavailableOf(resolveReception(task));
}

/**
 * 不可用即抛 `任务「${task.title}」的执行智能体「${name}」所属插件在本工作空间已停用，启用插件后再${verb}`。
 * 任务行不存在时不抛——交给调用方既有的「任务不存在」报错路径。
 */
export function assertTaskReceptionAvailable(task: TaskRow | null, verb: '启动' | '恢复'): void {
  if (task === null) return;
  const blocked = taskReceptionUnavailable(task);
  if (blocked === null) return;
  throw new AgentUnavailableError(
    `任务「${task.title}」的执行智能体「${blocked.displayName}」所属插件在本工作空间已停用，启用插件后再${verb}`,
  );
}

/**
 * 会话队长不可用 → 返回它；队长可用 / 会话没有队长 → null。
 * answerHuman 的投递目标就是会话队长（human-answer-inject 的 resolveDeliveryTarget），
 * 答复落账之前用它判。
 */
export function sessionLeaderUnavailable(sessionId: string): TaskReception | null {
  return unavailableOf(sessionLeaderReception(sessionId));
}

/** 成员在给定工作空间不可用 → 返回它（名字取定义名）；成员行不在 / 可用 → null */
function memberUnavailableIn(instanceId: string, workspaceId: string): TaskReception | null {
  const member = getMemberByInstanceId(instanceId);
  if (member === null || agentUnavailableReason(member.agentDefinitionId, workspaceId) === null) {
    return null;
  }
  return { instanceId: member.instanceId, displayName: member.agentName };
}

/**
 * 任务写入口的指派目标断言（设计 §3.3 生效层·入口「任务指派」；task:create / task:update 与
 * agent 工具 create_task 在写库之前调）——「停用期间不能指派新任务」：
 *   - assigneeAgentId 非 null，且它所属插件在 workspaceId 已停用 → 抛
 *     `指派的智能体「X」所属插件在本工作空间已停用`
 *   - targetTeamId 非 null，且团队现任队长所属插件在 workspaceId 已停用 → 抛
 *     `团队「T」的队长所属插件在本工作空间已停用`
 *   - 都可用 → 什么都不做（本模块只读）
 *
 * 判定按**入参的** workspaceId 现算：成员属于这个工作空间时，与按成员自己所在的工作空间判等价；
 * 只有跨工作空间的 id 才有差别（那种指派随后被执行器的 validateTarget 拦下）——文案里的
 * 「本工作空间」因此恒指调用方传进来的这个。
 *
 * 成员行不在 / 团队不存在 / 队长的成员行不在 → 不抛：那不是「不可用」，交给调用方既有的报错路径。
 */
export function assertAssignTargetsAvailable(
  workspaceId: string,
  targets: { assigneeAgentId?: string | null; targetTeamId?: string | null },
): void {
  if (targets.assigneeAgentId != null) {
    const blocked = memberUnavailableIn(targets.assigneeAgentId, workspaceId);
    if (blocked !== null) {
      throw new AgentUnavailableError(`指派的智能体「${blocked.displayName}」所属插件在本工作空间已停用`);
    }
  }
  const team = targets.targetTeamId != null ? teamBrief(targets.targetTeamId) : null;
  if (team !== null) {
    const blocked = memberUnavailableIn(team.leaderInstanceId, workspaceId);
    if (blocked !== null) {
      throw new AgentUnavailableError(`团队「${team.name}」的队长所属插件在本工作空间已停用`);
    }
  }
}
