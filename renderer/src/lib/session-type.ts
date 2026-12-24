// renderer/src/lib/session-type.ts
//
// 会话类型判定（spec 2026-10-22 §3.1）：kind 优先 → sessionType → 成员数兜底（旧库防御）。
// RoomList 用它选行内类型图标（Zap/Users/ListTodo）。
import type { SessionSummary } from '../ipc/types';

export type SessionType = 'quick' | 'collab' | 'task_execution';

export function deriveSessionType(
  s: Pick<SessionSummary, 'kind' | 'sessionType' | 'members'>,
): SessionType {
  if (s.kind === 'task_execution') return 'task_execution';
  if (s.sessionType) return s.sessionType;
  return s.members.length > 1 ? 'collab' : 'quick';
}

/**
 * 运行面板（周期分组 / 派发链卡）可得性（RightDock 运行 tab 与 RunPanel 挂载门控单源）。
 * 除协作会话（deriveSessionType === 'collab'）外，协作型的任务执行会话也可得——
 * 团队任务执行会话（成员 = 团队快照、多成员）与团队外派进站会话（sessionType === 'collab'）；
 * 单智能体任务执行会话没有派发与周期，不提供运行 tab。
 * （2026-12-24 负责人反馈：任务委派生成的团队执行会话看不到运行面板。）
 */
export function isRunPanelAvailable(
  s: Pick<SessionSummary, 'kind' | 'sessionType' | 'members'>,
): boolean {
  if (deriveSessionType(s) === 'collab') return true;
  return s.kind === 'task_execution' && (s.sessionType === 'collab' || (s.members?.length ?? 0) > 1);
}
