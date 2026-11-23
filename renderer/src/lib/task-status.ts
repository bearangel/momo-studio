// renderer/src/lib/task-status.ts
// 任务状态统一映射（v2.1 设计系统）：终结 TaskChip/TaskCard/DispatchChip/ToolCallChip
// 四份重复调色板。样式类与 Badge tone 完全同源，禁止在此文件外另造状态色。
import { BADGE_TONE_CLASSES, type BadgeTone } from '../components/ui/Badge';
import type { LanePhase, TaskRow, TaskStatus } from '../ipc/types';

// 派生自 ipc TaskStatus（types.d.ts），消除双声明漂移——禁止改回本地字面量联合
export type TaskStatusKey = TaskStatus;

const STATUS_LABEL: Record<TaskStatusKey, string> = {
  draft: '草稿',
  pending: '待分配',
  assigned: '排队中',
  session_queued: '排队中',
  in_progress: '进行中',
  // v2 生命周期二态（spec §5.1，迁移 081；预览包 2/2 定值清单 #6 终值）
  waiting_human: '等待中',
  submitted: '待验收',
  paused: '已暂停',
  completed: '已完成',
  cancelled: '已取消',
  failed: '失败',
};

/**
 * 任务状态语义映射（UX 波 2 重映射：用户反馈 4 个灰无区分，目标列内零同色冲突）：
 * 灰只留 draft/cancelled；等待系（pending/session_queued）统一琥珀；
 * 活跃管线系（assigned/in_progress）统一蓝；completed 升绿、failed 保持红。
 */
const STATUS_TONE: Record<TaskStatusKey, BadgeTone> = {
  draft: 'neutral',
  pending: 'warning',
  assigned: 'accent',
  session_queued: 'warning',
  in_progress: 'accent',
  // v2 生命周期二态终值（预览 2026-11-13-task-lifecycle-board.html 定值清单 #6）：
  // 等待中=warning（等人工系琥珀）、待验收=accent（验收动作系蓝紫）
  waiting_human: 'warning',
  submitted: 'accent',
  paused: 'violet',
  completed: 'success',
  cancelled: 'neutral',
  failed: 'error',
};

export interface TaskStatusStyle {
  label: string;
  tone: BadgeTone;
  className: string;
}

/** 已知任务状态全集（十一态——STATUS_LABEL 键集快照）。展示侧白名单判定单源：
 *  值域与 TaskStatus 同源派生，新增状态只改上表，消费方（RemoteViewPane 徽标
 *  兜底等）零漂移。 */
export const TASK_STATUS_KEYS: ReadonlySet<string> = new Set(Object.keys(STATUS_LABEL));

export function taskStatusStyle(status: TaskStatusKey): TaskStatusStyle {
  const tone = STATUS_TONE[status];
  return {
    label: STATUS_LABEL[status],
    tone,
    className: `inline-flex h-5 items-center rounded px-2 text-xs font-medium ${BADGE_TONE_CLASSES[tone]}`,
  };
}

export type DispatchStatus = 'queued' | 'executing' | 'completed' | 'failed' | 'aborted' | 'delegated';

const DISPATCH_LABEL: Record<DispatchStatus, string> = {
  queued: '排队',
  executing: '执行中',
  completed: '完成',
  failed: '失败',
  aborted: '已中断',
  delegated: '已派出',
};

/** dispatch 委派状态 tone（旧 DispatchChip STATUS_CONFIG 的 hex 收敛） */
const DISPATCH_TONE: Record<DispatchStatus, BadgeTone> = {
  queued: 'neutral',
  executing: 'warning',
  completed: 'success',
  failed: 'error',
  aborted: 'warning',
  delegated: 'neutral',
};

export function dispatchStatusStyle(status: DispatchStatus): TaskStatusStyle {
  const tone = DISPATCH_TONE[status];
  return {
    label: DISPATCH_LABEL[status],
    tone,
    className: `inline-flex h-5 items-center gap-1 rounded px-2 text-xs font-medium ${BADGE_TONE_CLASSES[tone]}`,
  };
}

/**
 * 派生徽标「待收尾」（turn reconciliation spec §3.5）：任务 in_progress 且宿主会话
 * 无运行回合时的纯状态推导提示——不是状态机成员，仅与状态徽标并列展示
 * （状态仍是 in_progress 真相）。色值复用 warning tone（等待系语义），禁新造色。
 */
export const PENDING_WRAP_UP_STYLE: TaskStatusStyle = {
  label: '待收尾',
  tone: 'warning',
  className: `inline-flex h-5 items-center rounded px-2 text-xs font-medium ${BADGE_TONE_CLASSES.warning}`,
};

/**
 * M3.3 派生徽标「阻塞」（spec §2.2，样式沿 M3.1 等待角标模式）：blocked 是
 * 派生态非第 10 状态——与状态徽标并列展示，不替换底层状态真相。色值复用
 * warning tone（等待系语义），禁新造色；Lock 图标由消费方内嵌。
 */
export const BLOCKED_STYLE: TaskStatusStyle = {
  label: '阻塞',
  tone: 'warning',
  className: `inline-flex h-5 items-center gap-1 rounded px-2 text-xs font-medium ${BADGE_TONE_CLASSES.warning}`,
};

// ────────────────────────────────────────────────────────────────────────────
// P3 任务泳道 phase（spec 2026-11-22-dispatch-scheduling-linearization §6.3）：
// LanePhase → 徽标文案/tone。消费方：LaneBlock 头部状态行。

const LANE_PHASE_LABEL: Record<LanePhase, string> = {
  active: '执行中',
  standby: '暂停',
  waiting_leader: '等待裁决',
  waiting_human: '等待答复',
  queued: '排队',
  terminal: '终态',
};

// 等待系（waiting_*）统一琥珀、活跃 accent、暂停 violet（与 STATUS_TONE 的
// UX 波 2 重映射同语义）；queued 取 neutral（对齐 dispatchStatusStyle 排队）
const LANE_PHASE_TONE: Record<LanePhase, BadgeTone> = {
  active: 'accent',
  standby: 'violet',
  waiting_leader: 'warning',
  waiting_human: 'warning',
  queued: 'neutral',
  terminal: 'neutral',
};

export function lanePhaseStyle(phase: LanePhase): TaskStatusStyle {
  const tone = LANE_PHASE_TONE[phase];
  return {
    label: LANE_PHASE_LABEL[phase],
    tone,
    className: `inline-flex h-5 items-center rounded px-2 text-xs font-medium ${BADGE_TONE_CLASSES[tone]}`,
  };
}

/**
 * 泳道 phase 迷你点色（C3 锚点行链群点用）：与 LANE_PHASE_TONE 同语义映射的
 * 实心点色。queued/terminal 用 text-tertiary 变量作灰点（语义 token——中性态
 * 无专属 surface 点色，复用三级文本色作最弱可见点）。状态色单源纪律：锚点
 * 迷你点禁止绕开本表取色。
 */
const LANE_PHASE_DOT_CLASS: Record<LanePhase, string> = {
  active: 'bg-accent-500',
  standby: 'bg-status-violet',
  waiting_leader: 'bg-status-warning',
  waiting_human: 'bg-status-warning',
  queued: 'bg-tertiary',
  terminal: 'bg-tertiary',
};

export function lanePhaseDotClass(phase: LanePhase): string {
  return LANE_PHASE_DOT_CLASS[phase];
}

/** tasks 行状态 → 泳道 phase（无 live 推送时的历史态推导单源） */
const STATUS_TO_LANE_PHASE: Record<TaskStatus, LanePhase> = {
  draft: 'queued',
  pending: 'queued',
  assigned: 'queued',
  session_queued: 'queued',
  in_progress: 'active',
  waiting_human: 'waiting_human',
  // 两段式验收：submitted 的验收权归队长（live 推送同口径映射 waiting_leader）
  submitted: 'waiting_leader',
  paused: 'standby',
  completed: 'terminal',
  cancelled: 'terminal',
  failed: 'terminal',
};

const TERMINAL_LANE_PHASES: ReadonlySet<LanePhase> = new Set(['terminal']);

/**
 * 泳道 phase 三源合成（权威度从高到低；task 只读 status——结构最小面）：
 *   1. task store 现值为终态 → terminal——accepted/rejected 终局翻转不经
 *      lane-status 推送（无生产挂点），live 值可能停在 waiting_leader 陈旧态
 *   2. live 推送（onLaneStatus，不落库只覆盖在途链）
 *   3. task 行状态推导（切会话/重启后的历史态）
 * task 与 live 双缺（链簿记行被归档 + 无推送）→ queued 兜底显示。
 */
export function deriveLanePhase(
  task: Pick<TaskRow, 'status'> | undefined,
  live: LaneStatusLike | undefined,
): LanePhase {
  const fromStatus = task !== undefined ? STATUS_TO_LANE_PHASE[task.status] : undefined;
  if (fromStatus !== undefined && TERMINAL_LANE_PHASES.has(fromStatus)) return fromStatus;
  if (live !== undefined) return live.phase;
  return fromStatus ?? 'queued';
}

/** deriveLanePhase 的 live 载荷最小面（LaneStatus 子集，便于测试与复用） */
export interface LaneStatusLike {
  phase: LanePhase;
}
