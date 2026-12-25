// electron/src/main/agent/tools/agent-task-edit.ts
//
// agent 修改看板任务的主进程入口（设计 docs/specs/2026-12-24-agent-task-update-cancel-design.md
// §5.1 / §6）。Task 3 落守卫、白名单、分档闸与六个基础字段
// （title / description / priority / deadlineAt / scheduledAt / recurrenceRule）；
// Task 4 落三个指派键（替换语义、D6 清空拒绝、D11 存在与归属 + 候选清单）；
// Task 5 落分组（groupId，先三重纯读校验）与父子 / 依赖（parentTaskId / dependsOn，
// 经 setTaskRelations）——字段 + 分组 + 关系在同一个数据库事务里写，任一失败整笔回滚；
// Task 6 接入队（设计 §6 第 7 步：草稿 + 指派键 / queue: true 经 executeMove 入队，
// 依赖未完成留草稿并带 note）与返回体（schedule 回显）；
// Task 7 落取消入口 agentCancelTask（存在 / 工作空间 / 行类守卫 / 分档 → 取消单点
// cancelTask，不直写 status；不另加归档闸，与界面 task:cancel 一致）。
//
// 叶子纪律：不直接 import electron（直接依赖 storage 与任务域模块；候选清单与
// scheduleEcho 复用 ./task-tools，task-tools 不反向依赖本模块、无环）。
import { getDb } from '../../storage/db';
import { getTask, updateTask, type TaskRow } from '../../storage/tasks/repo';
import { isTerminal, type TaskStatus } from '../../storage/tasks/state-machine';
import { notifyExecutor } from '../../task/executor';
import { cancelTask } from '../../task/lifecycle';
import { executeMove } from '../../task/move';
import { setTaskRelations } from '../../task/relations';
import { taskTargetError } from '../../task/targets';
import {
  applyTaskUpdate,
  assertBoardGroupValid,
  assertNotDispatchRow,
} from '../../task/update-service';
import {
  listDelegationTargets,
  scheduleEcho,
  type DelegationTargetList,
} from './task-tools';

/** agent 修改任务的入参（patch 为 LLM 原始补丁，不含 taskId / queue） */
export interface AgentUpdateTaskInput {
  taskId: string;
  workspaceId: string;
  /** 调用方所在会话（Task 4 的指派对象候选清单用） */
  roomId?: string;
  /** undefined = 未传；true / false = 显式（入队语义见设计 §6 第 7 步） */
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

/** 三个指派键（替换语义：任一出现即整组以本次传入为准） */
const ASSIGN_KEYS = ['assigneeAgentId', 'targetTeamId', 'targetSessionId'] as const;

/** 键是否出现在补丁里（按「键在不在」判，不看值——分档闸与白名单均按此口径） */
function hasKey(patch: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(patch, key);
}

/** deadlineAt / scheduledAt 的取值域：null 或有限数字 */
function isFiniteNumberOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

/** 字符串数组判定（dependsOn 取值域） */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}

/**
 * 指派对象列的归一（替换语义，设计 §5.1）：缺省 / null / 空串 → null；
 * 非空字符串原样；其它类型拒「指派对象必须是字符串或 null」。
 */
function normalizeAssignTarget(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new Error('指派对象必须是字符串或 null');
  }
  return value === '' ? null : value;
}

/**
 * 可指派对象的人话清单（D11 报错用）：agents 写 `名称（instanceId）`、
 * teams 写 `名称（teamId）`、sessions 写 `title（id）`，各条 `；` 连接；
 * 列表为空写「（无）」。
 */
function formatAssignTargets(targets: DelegationTargetList): string {
  const items = [
    ...targets.agents.map((a) => `${a.name}（${a.instanceId}）`),
    ...targets.teams.map((t) => `${t.name}（${t.id}）`),
    ...targets.sessions.map((s) => `${s.title}（${s.id}）`),
  ];
  return items.length === 0 ? '（无）' : items.join('；');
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
  // 三个指派键（替换语义，设计 §5.1 / D6 / D11）：任一出现 → 三列以本次传入为准，
  // 没传的另两个清空；三者都没传 → 不动指派列
  const hasAssignKey = ASSIGN_KEYS.some((k) => hasKey(patch, k));
  // 补丁后的指派三列（没带指派键时即任务行现值）——入队触发条件的 hasTarget 用它判
  let nextAssign = {
    assigneeAgentId: task.assigneeAgentId,
    targetTeamId: task.targetTeamId,
    targetSessionId: task.targetSessionId,
  };
  if (hasAssignKey) {
    const next = {
      assigneeAgentId: normalizeAssignTarget(patch['assigneeAgentId']),
      targetTeamId: normalizeAssignTarget(patch['targetTeamId']),
      targetSessionId: normalizeAssignTarget(patch['targetSessionId']),
    };
    // 三选一互斥：三个指派键同时给出多个非空值 → 人话拒绝、零写入
    // （不让 SQLite 触发器的「任务委派目标三列（agent/team/session）最多一个非空」冒到用户面前）
    const nonNullTargetCount = ASSIGN_KEYS.filter((k) => next[k] !== null).length;
    if (nonNullTargetCount > 1) {
      throw new Error(
        '指派对象只能指定一个：assigneeAgentId / targetTeamId / targetSessionId 三选一',
      );
    }
    // 清空拒绝（D6）：排队中及之后的任务不能取消指派——撤回请取消任务
    if (
      task.status !== 'draft' &&
      next.assigneeAgentId === null &&
      next.targetTeamId === null &&
      next.targetSessionId === null
    ) {
      throw new Error('排队的任务不能取消指派；要撤回请取消任务');
    }
    // 存在与归属（D11）：判据与 executor 共用 taskTargetError；拒绝时列出当前可指派对象
    if (
      next.assigneeAgentId !== null ||
      next.targetTeamId !== null ||
      next.targetSessionId !== null
    ) {
      const err = taskTargetError({ ...next, workspaceId: task.workspaceId });
      if (err !== null) {
        const candidates = formatAssignTargets(
          listDelegationTargets(task.workspaceId, input.roomId ?? ''),
        );
        throw new Error(`${err}\n可指派的对象（agent / 团队 / 会话）：${candidates}`);
      }
    }
    // 可用性（插件总闸）交给 applyTaskUpdate 的 assertUpdatedAssignTargetsAvailable——
    // 三列原样进补丁，它只校验与任务行现值不同的列（原样回传不触发）
    fieldPatch.assigneeAgentId = next.assigneeAgentId;
    fieldPatch.targetTeamId = next.targetTeamId;
    fieldPatch.targetSessionId = next.targetSessionId;
    nextAssign = next;
  }
  // 分组（设计 §5.1 / §6 第 5 步）：null 或非空字符串；非 null 先做三重纯读校验
  // （存在 / 同工作空间 / 未归档）——校验先于任何写。写入不放进 applyTaskUpdate
  // 的补丁（它会把 groupId 当受保护字段剥离），在下方事务内直接 updateTask。
  let groupIdTouched = false;
  let nextGroupId: string | null = null;
  if (hasKey(patch, 'groupId')) {
    const v = patch['groupId'];
    if (v !== null) {
      if (typeof v !== 'string' || v.trim().length === 0) {
        throw new Error('groupId 必须是 null 或非空字符串');
      }
      assertBoardGroupValid(task.workspaceId, v);
      nextGroupId = v;
    }
    groupIdTouched = true;
  }
  // 父子与依赖（设计 §5.1 / §7）：只做类型校验；存在性、自身与环检测由
  // setTaskRelations 单点做（事务内调用，抛错原样上抛 → 事务回滚）
  let dependsOnTouched = false;
  let nextDependsOn: string[] = [];
  if (hasKey(patch, 'dependsOn')) {
    const v = patch['dependsOn'];
    if (!isStringArray(v)) {
      throw new Error('dependsOn 必须是字符串数组');
    }
    dependsOnTouched = true;
    nextDependsOn = v;
  }
  let parentTouched = false;
  let nextParentTaskId: string | null = null;
  if (hasKey(patch, 'parentTaskId')) {
    const v = patch['parentTaskId'];
    if (v !== null) {
      if (typeof v !== 'string' || v.trim().length === 0) {
        throw new Error('parentTaskId 必须是 null 或非空字符串');
      }
      nextParentTaskId = v;
    }
    parentTouched = true;
  }

  // 落库：字段 + 分组 + 父子与依赖在同一个事务里（设计 §6 第 6 步）——任一失败
  // 整体回滚（含已写的字段 / 分组 / 关系），整笔零写入。
  // 事务内次序：setTaskRelations（自带嵌套事务，降级为 SAVEPOINT）→ 直接 updateTask
  // 写 groupId → applyTaskUpdate（循环规则校验 / 可用性 / 字段写入，内含 notifyExecutor）。
  // 关系写排在 applyTaskUpdate 之前：它的存在性 / 自身 / 环检测会抛错，排在前面就能保证
  // 回滚路径走不到 applyTaskUpdate 末尾的 notifyExecutor——整笔失败不通知调度器。
  const relationsTouched = dependsOnTouched || parentTouched;
  const db = getDb();
  const run = db.transaction(() => {
    if (relationsTouched) {
      setTaskRelations({
        taskId: input.taskId,
        ...(dependsOnTouched ? { dependsOn: nextDependsOn } : {}),
        ...(parentTouched ? { parentTaskId: nextParentTaskId } : {}),
      });
    }
    if (groupIdTouched) {
      updateTask(input.taskId, { groupId: nextGroupId });
    }
    if (Object.keys(fieldPatch).length > 0) {
      applyTaskUpdate(input.taskId, fieldPatch);
    }
  });
  // 写事务先读后写（setTaskRelations 读依赖图 / 环检测）——按 AGENTS.md 口径用
  // BEGIN IMMEDIATE 在事务开头拿写锁，避免读快照被别的进程的提交弄过期
  // （SQLITE_BUSY_SNAPSHOT）；嵌套的 setTaskRelations 事务由 better-sqlite3 降级为 SAVEPOINT。
  run.immediate();
  // 事务已提交：关系变化可能解锁排队中的 assigned 任务 → 通知调度器重评估
  // （与界面 task:setRelations 同款；只在提交之后调，回滚不通知）
  if (relationsTouched) {
    notifyExecutor();
  }

  // 7. 入队（设计 §6 第 7 步，D1）：任务当前是草稿、补丁后有指派对象、且本次调用
  // 传入了任一指派键或显式 queue: true，且不是 queue: false —— 全部成立才入队。
  // 只改标题 / 描述等其它字段、不带 queue 的调用不会把已有指派的草稿顺手放出去。
  // 入队走看板「拖进排队中」的单点 executeMove（自带首跑对齐与 enqueueTask），
  // 不在这里直写 status；对非草稿任务 queue 无意义（忽略）。
  const hasTarget =
    nextAssign.assigneeAgentId !== null ||
    nextAssign.targetTeamId !== null ||
    nextAssign.targetSessionId !== null;
  const shouldEnqueue =
    task.status === 'draft' &&
    hasTarget &&
    input.queue !== false &&
    (hasAssignKey || input.queue === true);
  let queued = false;
  let note: string | undefined;
  if (shouldEnqueue) {
    // 事务提交后读回最新行（同笔补丁里新加的依赖也在内）——依赖未完成则不入队、
    // 留在草稿，note 说明原因与出路（再次调用或到看板入队）；否则交 executeMove 入队
    const after = getTask(input.taskId)!;
    if (after.blocked) {
      note = `依赖未完成（${after.blockedBy?.join('、') ?? ''}），任务仍在草稿；依赖完成后需再次调用或到看板入队`;
    } else {
      await executeMove(input.taskId, { column: 'assigned', groupId: after.groupId });
      queued = true;
    }
  } else if (task.status === 'draft' && !hasTarget && input.queue === true) {
    // 显式 queue: true 但没有任何指派对象：不入队，note 说明缺什么（queued 保持 false）
    note =
      '任务未设置指派对象，无法入队；请同时指定 assigneeAgentId / targetTeamId / targetSessionId';
  }

  // 8. 读回并组装返回体：十一个字段取 final；规则非空时带 schedule 回显
  // （与 create_task 同形：人话摘要 + cron 族接下来 3 次运行时间，间隔族空数组）
  const final = getTask(input.taskId)!;
  const schedule = final.recurrenceRule
    ? scheduleEcho(final.recurrenceRule, final.scheduledAt)
    : undefined;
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
    queued,
    ...(note !== undefined ? { note } : {}),
    ...(schedule !== undefined ? { schedule } : {}),
  };
}

/** agent 取消任务的入参 */
export interface AgentCancelTaskInput {
  taskId: string;
  workspaceId: string;
  /** 调用方所在会话（与 update_task 入参同形；取消本身不消费） */
  roomId?: string;
}

/**
 * agent 取消看板任务（设计 §6「取消」主流程、§5.2 分档表）。
 * 校验次序（全部纯读、先于任何写）：存在 → 工作空间归属 → 派发链簿记行 →
 * 跨节点 / 待派发（D7）→ 待验收 → 终态 → 取消单点 cancelTask。
 * 状态写入只经 cancelTask → markTaskCancelled（不直写 TaskRow.status）；
 * 不另加归档闸（与界面 task:cancel 一致）。
 */
export async function agentCancelTask(
  input: AgentCancelTaskInput,
): Promise<{ id: string; status: 'cancelled' }> {
  // 1. 存在性（文案同 update_task）
  const task = getTask(input.taskId);
  if (!task) {
    throw new Error(`任务 ${input.taskId} 不存在——先用 list_tasks 查真实 ID`);
  }
  // 2. 工作空间归属（取消路径文案用「不能取消」，与 update_task 的「不能修改」区分）
  if (task.workspaceId !== input.workspaceId) {
    throw new Error('该任务不属于当前工作空间，不能取消');
  }
  // 3. 行类守卫：派发链簿记行（origin=dispatch）→ 跨节点 / 待派发（D7）
  assertNotDispatchRow(input.taskId);
  if (
    task.routing.mode !== 'local' ||
    task.delegationId !== null ||
    task.delegationRole !== null ||
    task.status === 'pending'
  ) {
    throw new Error('跨节点任务不支持取消，请到看板处理');
  }
  // 4. 分档：待验收锁住（球在用户手里）→ 终态不可取消
  if (task.status === 'submitted') {
    throw new Error('任务待验收，不能由 agent 取消——请用户在看板通过或打回');
  }
  if (isTerminal(task.status)) {
    throw new Error(`任务已结束（${task.status}），不能取消`);
  }
  // 5. 取消单点：markTaskCancelled → 中止执行 → 落定在途派发链 → notifyExecutor
  await cancelTask(input.taskId);
  return { id: input.taskId, status: 'cancelled' };
}
