// electron/src/main/task/targets.ts
//
// 任务指派目标校验（executor 放行前与 agent 修改/创建任务入口共用；
// 2026-12-24 agent 修改与取消看板任务 Task 2 从 task/executor.ts 抽出）。
// 叶子纪律：不 import electron（只依赖 storage / 团队与会话仓库）。
import { getDb } from '../storage/db';
import { getTeamWorkspaceId } from '../agent/team';
import { getSession } from '../storage/sessions/repo';
import type { TaskRow } from '../storage/tasks/repo';

export type TaskTargetColumns = Pick<
  TaskRow,
  'assigneeAgentId' | 'targetTeamId' | 'targetSessionId' | 'workspaceId'
>;

/**
 * 指派目标校验：返回错误文案（null = 通过）。spec §9 边界表。
 * 判据按序：assignee 须是本工作空间成员 → 目标团队存在且属于本工作空间 →
 * 目标会话存在且属于本工作空间 → 三目标列全空。文案与原 executor.validateTarget
 * 逐字相同，仅新增归属判据（`目标团队不属于本工作空间` / `目标会话不属于本工作空间`，
 * 设计 D11）。assignee 通过后不提前返回——其余目标列仍逐列校验（DB 触发器保证合法行
 * 三列至多一个非空，这里只防不可能行）。
 */
export function taskTargetError(task: TaskTargetColumns): string | null {
  if (task.assigneeAgentId) {
    const member = getDb()
      .prepare(
        `SELECT 1 FROM workspace_agent_members WHERE instance_id = ? AND workspace_id = ?`,
      )
      .get(task.assigneeAgentId, task.workspaceId);
    if (!member) return `指派 agent 已不在工作空间: ${task.assigneeAgentId.slice(0, 12)}`;
  }
  if (task.targetTeamId) {
    const teamWorkspaceId = getTeamWorkspaceId(task.targetTeamId);
    if (teamWorkspaceId === null) {
      return `目标团队已解散: ${task.targetTeamId.slice(0, 12)}`;
    }
    if (teamWorkspaceId !== task.workspaceId) {
      return `目标团队不属于本工作空间: ${task.targetTeamId.slice(0, 12)}`;
    }
  }
  if (task.targetSessionId) {
    const session = getSession(task.targetSessionId);
    if (!session) {
      return `目标会话不存在: ${task.targetSessionId.slice(0, 12)}`;
    }
    if (session.workspaceId !== task.workspaceId) {
      return `目标会话不属于本工作空间: ${task.targetSessionId.slice(0, 12)}`;
    }
  }
  // 三目标列全空（手动 transition 产出的无目标 assigned 边角）：自动放行只会
  // 静默新建会话无人接待——明示失败，用户可在 UI 看到原因
  if (!task.assigneeAgentId && !task.targetTeamId && !task.targetSessionId) {
    return '任务无委派目标，无法自动执行';
  }
  return null;
}
