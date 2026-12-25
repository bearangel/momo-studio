// electron/src/main/agent/tools/agent-task-edit.ts
//
// agent 修改看板任务的主进程入口（设计 docs/specs/2026-12-24-agent-task-update-cancel-design.md
// §5.1 / §6）。本模块是 Task 3 的落点：守卫、白名单、分档闸与六个基础字段
// （title / description / priority / deadlineAt / scheduledAt / recurrenceRule）。
// 白名单内其余键（groupId / 三个指派键 / dependsOn / parentTaskId）本任务占位抛
// 「该字段尚未接入」，由 Task 4 / Task 5 替换为正式实现；入队与 schedule 回显在 Task 6。
//
// 叶子纪律：不 import electron（只依赖 storage / 任务域纯逻辑叶子）。
import { getTask, type TaskRow } from '../../storage/tasks/repo';
import { isTerminal, type TaskStatus } from '../../storage/tasks/state-machine';
import { applyTaskUpdate, assertNotDispatchRow } from '../../task/update-service';

/** agent 修改任务的入参（patch 为 LLM 原始补丁，不含 taskId / queue） */
export interface AgentUpdateTaskInput {
  taskId: string;
  workspaceId: string;
  /** 调用方所在会话（Task 4 的指派对象候选清单用） */
  roomId?: string;
  /** undefined = 未传；true / false = 显式（入队语义在 Task 6 接入） */
  queue?: boolean;
  /** LLM 原始补丁（不含 taskId / queue），由本函数做白名单与类型归一 */
  patch: Record<string, unknown>;
}

/** agent 修改任务的返回体（读回任务行关键字段 + 入队结果） */
export interface AgentTaskUpdateResult {
  id: string;
  title: string;
  status: string;
  assigneeAgentId: string | null;
  targetTeamId: string | null;
  targetSessionId: string | null;
  priority: number;
  scheduledAt: number | null;
  deadlineAt: number | null;
  recurrenceRule: string | null;
  groupId: string | null;
  queued: boolean;
  note?: string;
  schedule?: unknown;
}

/** 可修改字段白名单（设计 §5.1）——白名单之外的一切键都拒绝、整笔不落 */
const EDITABLE_KEYS: ReadonlySet<string> = new Set([
  'title',
  'description',
  'priority',
  'deadlineAt',
  'scheduledAt',
  'recurrenceRule',
  'groupId',
  'dependsOn',
  'parentTaskId',
  'assigneeAgentId',
  'targetTeamId',
  'targetSessionId',
]);

/** 已开工档只许改的三个键（设计 §5.2；按任务当前状态按键判、不看值） */
const IN_PROGRESS_EDITABLE_KEYS: ReadonlySet<string> = new Set([
  'title',
  'priority',
  'deadlineAt',
]);

/** 已开工四态（session_queued 已过放行边界，归已开工档） */
const IN_PROGRESS_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'session_queued',
  'in_progress',
  'waiting_human',
  'paused',
]);

/** 本任务白名单内尚未接入正式实现的键——出现即占位抛错，Task 4 / Task 5 替换 */
const NOT_YET_WIRED_KEYS = [
  'groupId',
  'assigneeAgentId',
  'targetTeamId',
  'targetSessionId',
  'dependsOn',
  'parentTaskId',
] as const;

/** 键是否出现在补丁里（按「键在不在」判，不看值——分档闸与白名单均按此口径） */
function hasKey(patch: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(patch, key);
}

/** deadlineAt / scheduledAt 的取值域：null 或有限数字 */
function isFiniteNumberOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

/**
 * agent 修改看板任务（设计 §6「修改」主流程）。
 * 校验次序（全部纯读、先于任何写）：存在 → 工作空间归属 → 行类守卫 → 白名单 →
 * 分档闸 → 类型取值 → 落库（applyTaskUpdate）。任一失败整笔不落。
 */
export async function agentUpdateTask(
  input: AgentUpdateTaskInput,
): Promise<AgentTaskUpdateResult> {
  // 1. 存在性
  const task = getTask(input.taskId);
  if (!task) {
    throw new Error(`任务 ${input.taskId} 不存在——先用 list_tasks 查真实 ID`);
  }
  // 2. 工作空间归属
  if (task.workspaceId !== input.workspaceId) {
    throw new Error('该任务不属于当前工作空间，不能修改');
  }
  // 3. 行类守卫：派发链簿记行（origin=dispatch）→ 已归档 → 跨节点 / 待派发
  assertNotDispatchRow(input.taskId);
  if (task.archivedAt !== null) {
    throw new Error('任务已归档，请先在看板恢复');
  }
  if (
    task.routing.mode !== 'local' ||
    task.delegationId !== null ||
    task.delegationRole !== null ||
    task.status === 'pending'
  ) {
    throw new Error('跨节点任务不支持修改，请到看板处理');
  }
  // 4. 白名单：四个带原因的键先给准确说法，其余未列出的键一次列齐
  const patch = input.patch;
  const keys = Object.keys(patch);
  if (keys.includes('status')) {
    throw new Error('状态不能直接改：给草稿指派对象即入队，撤回请用 cancel_task');
  }
  if (keys.includes('acceptancePolicy') || keys.includes('autoAccept')) {
    throw new Error('验收方式创建后不可改');
  }
  if (keys.includes('routing')) {
    throw new Error('执行位置不可改');
  }
  const unknownKeys = keys.filter((k) => !EDITABLE_KEYS.has(k));
  if (unknownKeys.length > 0) {
    throw new Error(`不支持修改字段：${unknownKeys.join('、')}`);
  }
  // 5. 分档闸（按 task.status，按键判、不看值）
  if (isTerminal(task.status)) {
    throw new Error(`任务已结束（${task.status}），不能再修改`);
  }
  if (task.status === 'submitted') {
    throw new Error('任务待验收，修改由用户在看板上处理');
  }
  if (IN_PROGRESS_STATUSES.has(task.status)) {
    const blockedKeys = keys.filter((k) => !IN_PROGRESS_EDITABLE_KEYS.has(k));
    if (blockedKeys.length > 0) {
      throw new Error(
        `任务已开工（${task.status}），只能改标题、优先级、截止时间；${blockedKeys.join('、')} 改不了。` +
          '补充要求请在会话里直接说（插话）；要换人先取消再新建',
      );
    }
  }
  // draft / assigned：全键可改（Q-1 保持宽）

  // 6. 类型 / 取值校验 + 组装 fieldPatch（只带出现过的键；null 原样）
  const fieldPatch: Partial<Omit<TaskRow, 'id' | 'createdAt'>> = {};
  if (hasKey(patch, 'title')) {
    const v = patch['title'];
    if (typeof v !== 'string' || v.trim().length === 0) {
      throw new Error('标题不能为空');
    }
    fieldPatch.title = v;
  }
  if (hasKey(patch, 'description')) {
    const v = patch['description'];
    if (typeof v !== 'string') {
      throw new Error('description 必须是字符串');
    }
    fieldPatch.description = v;
  }
  if (hasKey(patch, 'priority')) {
    const v = patch['priority'];
    if (typeof v !== 'number' || !Number.isInteger(v)) {
      throw new Error('priority 必须是整数');
    }
    // 不设上下限（界面「高」是 10）
    fieldPatch.priority = v;
  }
  if (hasKey(patch, 'deadlineAt')) {
    const v = patch['deadlineAt'];
    if (!isFiniteNumberOrNull(v)) {
      throw new Error('deadlineAt 必须是 null 或有限数字');
    }
    fieldPatch.deadlineAt = v;
  }
  if (hasKey(patch, 'scheduledAt')) {
    const v = patch['scheduledAt'];
    if (!isFiniteNumberOrNull(v)) {
      throw new Error('scheduledAt 必须是 null 或有限数字');
    }
    fieldPatch.scheduledAt = v;
  }
  if (hasKey(patch, 'recurrenceRule')) {
    // 合法性与归一由 applyTaskUpdate 单点做（值变才校验）——运行时类型校验同样在那里
    fieldPatch.recurrenceRule = patch['recurrenceRule'] as string | null;
  }
  // 白名单内其余键本任务尚未接入：出现即占位抛错（Task 4 / Task 5 替换）
  if (NOT_YET_WIRED_KEYS.some((k) => hasKey(patch, k))) {
    throw new Error('该字段尚未接入');
  }
  // 落库：applyTaskUpdate 的循环规则校验排在 updateTask 之前（拒绝即整笔零写入）
  applyTaskUpdate(input.taskId, fieldPatch);

  // 7. 读回并组装返回体（queued 本任务恒 false；schedule 回显在 Task 6 接入）
  const final = getTask(input.taskId)!;
  return {
    id: final.id,
    title: final.title,
    status: final.status,
    assigneeAgentId: final.assigneeAgentId,
    targetTeamId: final.targetTeamId,
    targetSessionId: final.targetSessionId,
    priority: final.priority,
    scheduledAt: final.scheduledAt,
    deadlineAt: final.deadlineAt,
    recurrenceRule: final.recurrenceRule,
    groupId: final.groupId,
    queued: false,
  };
}
