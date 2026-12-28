// electron/src/main/agent/tools/task-tools.ts
//
// 任务工具（v2 B10 + 任务生命周期 v2 Task 14）——暴露给 agent 用，让 agent 能读
// 任务上下文、创建任务、发起人工请求、提交验收、标记失败。
//
// 15 个工具定义的语义（complete_task 是 submit_task 的废弃别名）：
//   - read_task(taskId)             → TaskContext 摘要（go through MemoryProvider）
//   - read_task_history(taskId)     → execution_room 内的 messages
//   - read_task_progress(taskId)    → task 关联的所有 message_events
//   - list_delegation_targets()     → 三类委派目标清单（agent 成员 / 团队 / 会话）
//   - create_task(input)            → 新建任务（K1 落态：有目标 assigned、否则 draft——pending 已随迁移 051 退役）
//   - update_task(taskId, …)        → 修改已有看板任务（分档 + 指派对象替换 + 入队；能力工具）
//   - cancel_task(taskId)           → 取消已有看板任务（走 cancelTask 取消单点；能力工具）
//   - request_human(kind,title,...) → 发起人工请求（question/manual_action），任务挂等人体
//   - request_adjudication(title,prompt) → dispatch 子任务中把问题呈报队长裁决（机制工具）
//   - submit_task(taskId,summary)   → 提交验收（两段式第一段：任务 submitted，验收权在发起方）
//   - complete_task(taskId,…)       → 已废弃别名 = submit_task（完成必经验收，spec §6.5）
//   - fail_task(taskId, reason)     → run + 任务 failed + errorMessage
//   - list_tasks(filter?)           → 多维过滤列表（结果附 groupName）
//   - list_task_groups()            → 看板分组清单（活跃组，create_task groupId 的发现入口，Task 8）
//   - list_workgroups()             → hub 工作组清单（跨节点协作域发现入口，与看板分组不同域）
//
// 全部是 SQLite 薄包装，所有数据库读写都走已有的 tasks repo / runs repo /
//   lifecycle-runs 服务 / messages repo / events repo / agent crud / team /
//   sessions repo / SQLiteMemoryProvider；本文件不含 SQL。
//
// 设计要点：
//   - read 路径走 MemoryProvider.getTaskContext（统一 agent 上下文入口，未来切到
//     FullMemoryProvider 时本模块无感升级）。
//   - write 路径走 tasks repo + lifecycle-runs（任务态投影单点）——submit/fail
//     不再直接 transitionTaskStatus（in_progress → completed 边已随 v2 删除，
//     完成必经验收）；状态机校验由 repo / 服务内部保证。
//   - read_task_progress 不走 MemoryProvider 因为它要求全部事件（含 thinking_delta /
//     text_delta 流式增量），而 getTaskContext 过滤掉了 noise 事件。
//   - 顶层导出独立函数（便于测试 / 复用），同时导出 TaskTools 类
//     实现 ToolModule 接口（注册到 tools/index.ts）。
//   - 插件总闸（2026-12-05 插件总闸覆盖插件智能体，设计 §3.3 生效层）：所属插件在本工作空间
//     已停用的智能体不进「可指派」名单（list_delegation_targets 的 agents / teams），create_task
//     本机指派它时在写库之前拒绝——两处都只读可用性（task/reception 的断言、成员行上的
//     unavailableReason），不另写一份判定。
import { parseAcceptancePolicy } from '../../task/acceptance-policy';
// 循环规则写入口校验与归一（cron 化设计 R1/R6）：零依赖叶子，三个写入口共用；
// R11 的回显（人话摘要 / 接下来几次）与首次对齐（firstRunAt）同源这两处
import {
  describeRecurrence,
  nextRecurrenceRuns,
  parseRecurrenceRule,
  validateRecurrenceRule,
} from '../../task/recurrence-rule';
import { firstRunAt } from '../../task/recurrence';
import { getMemoryProvider } from '../../memory';
import {
  getTask,
  listTasks as listTasksRepo,
  type TaskRow,
} from '../../storage/tasks/repo';
import { isTerminal } from '../../storage/tasks/state-machine';
import { getActiveRun, listRuns } from '../../storage/tasks/runs-repo';
import type { HumanRequestRow } from '../../storage/tasks/human-requests-repo';
import { hasOpenCycle } from '../cycle-state';
import {
  failRun,
  requestHuman,
  submitRun,
} from '../../task/lifecycle-runs';
import { insertTaskWithRelations } from '../../task/relations';
import { listMessagesBySession, type MessageRow } from '../../storage/messages/repo';
import {
  listEventsByMessage,
  type MessageEventRow,
} from '../../storage/messages/events-repo';
import { getGroup, listGroups } from '../../storage/task-groups/repo';
import { getWorkspace } from '../../workspace/crud';
import { submitRoutedTask, type DispatchSubmitPorts } from '../../hub/dispatch-submit';
import { createHubConfigStore } from '../../hub/config-store';
import { getDb } from '../../storage/db';
import { notifyExecutor } from '../../task/executor';
import { hasDelegationTarget } from '../../task/starter';
import { resolveCreateStatus } from '../../task/create-status';
// 插件总闸在任务这一侧的断言（叶子模块 task/reception，只读）
import { assertAssignTargetsAvailable } from '../../task/reception';
// agent 域只读查询走 agent-queries 叶子而非 crud——避免 crud → tools/catalog →
// tools/index → 本模块 → crud 的循环依赖（Task 3 目录派生改造断环）
import { listMembers, listAvailableMembers, listAgentDefinitions } from '../agent-queries';
import { listTeams } from '../team';
import { listSessionsByWorkspace, listSessionMembers, getSession } from '../../storage/sessions/repo';
import { findOwnBoardTask, isMechanismToolCallable } from '../runtime-roles';
import type { LLMToolDef } from '../llm-provider';
import type { RuntimeRole, RuntimeRoles } from '../runtime-roles';
import type { HumanOptionItem, ToolContext, ToolModule } from './types';
import { buildCatalog, type MechanismToolName, type ToolCatalogEntry, type ToolMeta } from './catalog-entry';
import { parseStringArg } from './shared/arg-parse';
import { hasPendingUserTodos } from './todo-tools';
import { SIDEEFFECT_UNLINKED_WARNING } from './shared/mandate-warning';
import {
  requestCancelTask,
  requestCreateRouted,
  requestListWorkgroups,
  requestUpdateTask,
} from './task-ipc-bridge';

/**
 * read_task 的返回结构（task 上下文摘要）。
 *
 * 字段顺序严格匹配 brief；是 MemoryProvider.TaskContext 的扁平化版本——
 * 把 `task: TaskRow` 展开到顶层，便于 LLM 直接解析。
 */
export interface ReadTaskResult {
  id: string;
  title: string;
  description: string;
  status: string;
  assigneeAgentId: string | null;
  priority: number;
  deadlineAt: number | null;
  errorMessage: string | null;
  completedAt: number | null;
  /** 看板分组 ID（G-<seq>），NULL=未分组（看板重构 Task 8） */
  groupId: string | null;
  /** 分组名（组被删/查不到时为 null，兜底防断档） */
  groupName: string | null;
  events: Array<{ seq: number; eventType: string; summary: string }>;
  artifacts: Array<{ toolName: string; path: string; action: 'read' | 'write' | 'edit' }>;
}

/**
 * read_task：取 task 上下文摘要。
 *
 * 任务不存在返回 null。存在的 task 走 SQLiteMemoryProvider.getTaskContext 拿
 * 关键事件 + 文件改动；如果 task 还没有任何 events（新建的 draft 任务），
 * events/artifacts 是空数组。
 */
export async function readTask(taskId: string): Promise<ReadTaskResult | null> {
  const memory = getMemoryProvider();
  const ctx = await memory.getTaskContext(taskId);
  if (!ctx) return null;
  return {
    id: ctx.task.id,
    title: ctx.task.title,
    description: ctx.task.description,
    status: ctx.task.status,
    assigneeAgentId: ctx.task.assigneeAgentId,
    priority: ctx.task.priority,
    deadlineAt: ctx.task.deadlineAt,
    errorMessage: ctx.task.errorMessage,
    completedAt: ctx.task.completedAt,
    groupId: ctx.task.groupId,
    groupName: ctx.task.groupId ? (getGroup(ctx.task.groupId)?.name ?? null) : null,
    events: ctx.events,
    artifacts: ctx.artifacts,
  };
}

/**
 * read_task_history：取 task 执行房间内的 messages。
 *
 * task 还没进入 in_progress 状态（没有 execution_session_id）时返回空数组。
 * 这里不过滤 task_id——execution_room 是任务专属房间，room_id 唯一对应
 *   task，但保险起见调用方应在 messages 表查 task_id 也带上（本工具按
 *     brief 语义只按 room 拉）。
 */
export async function readTaskHistory(taskId: string): Promise<MessageRow[]> {
  const task = getTask(taskId);
  if (!task?.executionSessionId) return [];
  return listMessagesBySession(task.executionSessionId);
}

/**
 * read_task_progress：取 task 关联的所有 message_events。
 *
 * 与 getTaskContext 不同：本工具返回全量事件（含 thinking_delta / text_delta），
 * 因为 progress 流需要重建给用户看，noise 事件不能丢。
 *
 * 排序：按 createdAt 升序；同一 message 内 events 自身已按 seq 升序，
 *   跨 message 时按 createdAt 拼接即可。
 *
 * direct_body 不在其中（Task 11b 评审 F6）：它是步 1 给登记会话的 owner / system 直落行
 * 追加的那一条事件（只为远端通道服务，载荷就是行正文）——倒进工具结果是重复正文的噪音。
 * 本函数的生产消费者只有 read_task_progress 工具一处（无续跑 / 回放依赖），所以在函数里滤。
 */
export async function readTaskProgress(taskId: string): Promise<MessageEventRow[]> {
  const task = getTask(taskId);
  if (!task) return [];
  const db = getDb();
  const msgIds = db
    .prepare('SELECT id FROM messages WHERE task_id = ? ORDER BY created_at ASC')
    .all(taskId) as Array<{ id: string }>;
  const allEvents: MessageEventRow[] = [];
  for (const m of msgIds) {
    for (const ev of listEventsByMessage(m.id)) {
      if (ev.eventType === 'direct_body') continue;
      allEvents.push(ev);
    }
  }
  return allEvents.sort((a, b) => a.createdAt - b.createdAt);
}

/** create_task：列出仓库的入参（明示 description / priority / assignee 默认值）。 */
export interface CreateTaskInput {
  workspaceId: string;
  title: string;
  creatorUserId: string;
  description?: string;
  priority?: number;
  assigneeAgentId?: string;
  /** v29：委派目标三列（互斥） */
  targetTeamId?: string | null;
  /** v29：委派目标三列（互斥） */
  targetSessionId?: string | null;
  /** v29：循环规则 */
  recurrenceRule?: string | null;
  /**
   * 创建时所在会话（2026-12-01 团队作用域设计 D11）。由工具层从 `ctx.roomId` 注入，
   * 不接受 LLM 传值；只有该会话挂了团队时才落到任务行（继承团队作用域）。
   */
  sourceSessionId?: string | null;
  /**
   * 验收策略（2026-11-19 D8）：'auto' = 自动验收（完成即结束，巡检/循环适用，
   * 失败才提醒）；'manual' = 人工验收（两段式）。缺省按推断单源：带循环规则 →
   * auto，否则 manual（与 UI 表单同一推断——acceptance-policy.ts）
   */
  acceptancePolicy?: 'auto' | 'manual';
  /**
   * 计划开始时间（ms epoch）；不改落态（有无委派目标决定 assigned / draft）——
   * 未来时间由 executor 闸门等到点，到点前任务不执行
   */
  scheduledAt?: number | null;
  /** 看板分组 ID（task_groups.id，G-<seq>）；设置时校验组存在 / 同 ws / 未归档（Task 8） */
  groupId?: string;
  /** M3.3：直接依赖任务 id 列表；逐个校验存在 + 环检测后同事务插边（与表单路径同源校验） */
  dependsOn?: string[];
  /**
   * 1.10.1：hub 工作组路由（UI CreateTaskDialog「执行位置」同词汇——2026-11-08
   * agent 路由面补齐）。缺省 = 本机（既有路径零变化）。mode='group' 组内调度
   * （主从）；'node' 指定节点（平行组唯一合法形态——提交侧自动转草稿白名单）。
   */
  routing?: { mode: 'group'; groupId: string } | { mode: 'node'; groupId: string; targetNodeId: string };
}

/** create_task 注入缝（测试收窄：只换端口装配——hub 边界替身，业务逻辑全真） */
export interface CreateTaskDeps {
  ports?: DispatchSubmitPorts;
}

/** 默认端口装配经动态 import 解析——hub/dispatch-ports 静态链经 task/
 *  ipc.handlers → memory → spawn-helpers → agent/tools 回指本模块（构造期
 *  TaskTools undefined 的模块环）；运行期解析时全模块已就绪，环即断 */
/** runtime 子进程判定：fork IPC 在场且非 vitest worker（forks 池 worker 也有
 *  process.send——VITEST 环境变量甄别，单测直调仍走本进程路径） */
function inRuntimeChild(): boolean {
  return typeof process.send === 'function' && process.env.VITEST === undefined;
}

async function defaultPorts(): Promise<DispatchSubmitPorts> {
  const { buildDispatchSubmitPorts } = await import('../../hub/dispatch-ports');
  return buildDispatchSubmitPorts();
}

/**
 * create_task：新建任务。
 *
 * 落态决策（create-status.ts 单源，'agent' 路径；pending 已随迁移 051 退役、
 * 不再产出）：有委派目标（assigneeAgentId / targetTeamId / targetSessionId 任一
 * 非空）→ assigned 建即入队——scheduledAt 为未来时间时由 executor 闸门等到点
 * （spec §3.2）；无目标 → draft（repo 默认值；草稿暂存不会被调度，execute()
 * 返回 warning）。
 *
 * 循环规则写入即校验（cron 化设计 R6）：落库前归一，非法规则人话拒绝、不建任务；
 * cron 族且未显式填计划开始、建即入队时首次运行对齐到规则的下一个时间点
 * （设计 R11）。与 routing 互斥——路由分支在本函数开头提前 return，不带循环规则。
 *
 * description / priority 缺省取 '' / 0；返回插入后的 TaskRow（含自动生成的 id）。
 */
export async function createTask(
  input: CreateTaskInput,
  deps: CreateTaskDeps = {},
): Promise<TaskRow & { dispatched?: boolean; nodeId?: string | null }> {
  // 1.10.1 跨节点路由分支：submitRoutedTask 单源管线（与 CreateTaskDialog /
  // EditTaskDialog 同一条链——peer 草稿白名单、lf 编排、派发闸、RM-M21-5 兜底全复用）。
  // hub 连接只活在主进程——runtime 子进程内经 task-op IPC 桥代理主进程侧执行
  if (input.routing !== undefined) {
    if (inRuntimeChild()) {
      return requestCreateRouted(input);
    }
    return createTaskRouted(input, deps.ports ?? (await defaultPorts()));
  }
  // 循环规则写入即校验（cron 化设计 R1/R6）：只管本机落库路径——外派路由在上方
  // 提前 return 的分支里，不带循环规则。落库前归一：非法规则人话拒绝（工具报错、
  // 不建任务，落在任何写库之前）；合法规则以归一形态入库（裸表达式补 cron: 前缀、
  // 旧编码 daily@/weekly@ 换算、空白 → null），验收策略推断同源用归一值
  const v = validateRecurrenceRule(input.recurrenceRule);
  if (!v.ok) throw new Error(`循环规则无效：${v.error}`);
  // 分组校验（看板重构 Task 8）：组存在 + 同 ws + 未归档，任一不满足即拒绝落库
  // ——防 LLM 幻觉 ID 产出孤儿分组引用 / 跨 ws 落组 / 落进已归档组复活语义
  if (input.groupId != null) {
    const group = getGroup(input.groupId);
    if (!group) {
      throw new Error(`任务分组 ${input.groupId} 不存在，请先调用 list_task_groups 获取真实分组 ID`);
    }
    if (group.workspaceId !== input.workspaceId) {
      throw new Error(`任务分组 ${input.groupId} 不属于当前工作空间，拒绝跨工作空间落组`);
    }
    if (group.archivedAt != null) {
      throw new Error(`任务分组 ${input.groupId} 已归档，不可作为 create_task 目标`);
    }
  }
  // 委派信息闭环 ④→2026-09-30 泳道语义重构（spec §4.1）：agent 建的带目标
  // 任务「建即入队」assigned（用户在会话中已授权）；scheduledAt 为未来时间时
  // 由 executor 闸门等到点，pending 不再产出（迁移 051 退役）。决策单源
  // create-status.ts（表单路径=一律 draft，见 task/ipc.handlers.ts）。
  // 谓词统一走 starter.hasDelegationTarget——四处同义判定收敛单点（终审 N1/M6）
  const hasTarget = hasDelegationTarget(input);
  // 团队会话里建的看板任务继承团队（2026-12-01 团队作用域设计 D11）：落 source_session_id，
  // startTask 走「复用来源会话」分支时自然沿用会话的 team_id。只对挂团会话生效——
  // 普通会话保持既有「新建执行会话」行为（不因本设计改动任务执行会话的选择）。
  const sourceSession = input.sourceSessionId ? getSession(input.sourceSessionId) : null;
  const inheritedSourceSessionId = sourceSession?.teamId ? input.sourceSessionId ?? null : null;
  // 落态决策提成常量：首次对齐（下方）与落库两处共用同一次判定
  const status = resolveCreateStatus(
    { hasDelegationTarget: hasTarget, scheduledAt: input.scheduledAt ?? null },
    'agent',
  );
  // 首次运行对齐（设计 R11）：带时间点规则、未填计划开始且将直接入队（assigned）
  // → 第一次运行排在规则的下一个时间点。判定用 Task 6 校验后的归一值（cron 族恒带
  // cron: 前缀，间隔族与 null 不命中 firstRunAt）——落 draft 的任务不对齐
  const scheduledAt =
    input.scheduledAt ?? (status === 'assigned' ? (firstRunAt(v.rule, null) ?? undefined) : undefined);
  // M3.3：dependsOn 走 relations 写路径单点（存在性 + 环检测 + 插行插边同事务，
  // 与表单 createTaskFromForm 同源校验）；无依赖时等价原 insertTask
  const row = insertTaskWithRelations(
    {
      workspaceId: input.workspaceId,
      title: input.title,
      status,
      description: input.description ?? '',
      creatorUserId: input.creatorUserId,
      priority: input.priority ?? 0,
      assigneeAgentId: input.assigneeAgentId,
      targetTeamId: input.targetTeamId,
      targetSessionId: input.targetSessionId,
      sourceSessionId: inheritedSourceSessionId,
      recurrenceRule: v.rule,
      // D8：工具面验收策略（字符串枚举对 LLM 友好）→ auto_accept 布尔
      autoAccept: parseAcceptancePolicy(input.acceptancePolicy, v.rule),
      scheduledAt,
      groupId: input.groupId,
    },
    { dependsOn: input.dependsOn },
  );
  // assigned 落态即时触发放行评估（100ms 去抖合并；丢了有 30s 兜底扫描自愈）
  if (row.status === 'assigned') notifyExecutor();
  return row;
}

/**
 * create_task 路由分支（1.10.1）：查组定形态（peer→draft / lf→编排）后走
 * submitRoutedTask。人话早期拒绝（组不存在/hub 离线/互斥键）都在查组后立即抛
 * ——不给 LLM 留「落了行却派不出去」的半态。返回 TaskRow + dispatched/nodeId
 * （agent 可如实汇报派发去向）。
 */
async function createTaskRouted(
  input: CreateTaskInput,
  ports: DispatchSubmitPorts,
): Promise<TaskRow & { dispatched?: boolean; nodeId?: string | null }> {
  const routing = input.routing!;
  if (input.assigneeAgentId != null || input.targetSessionId != null) {
    throw new Error('跨节点路由与本机指派互斥——routing 存在时不可携带 assigneeAgentId / targetSessionId');
  }
  const ws = getWorkspace(input.workspaceId);
  if (!ws) throw new Error(`工作空间 ${input.workspaceId} 不存在`);
  const groups = await ports.listGroups().catch(() => {
    throw new Error('hub 未连接——无法提交跨节点任务。可稍后重试，或省略 routing 改为本机执行');
  });
  const group = groups.find((g) => g.groupId === routing.groupId);
  if (!group) {
    throw new Error(`工作组 ${routing.groupId} 不存在——先调用 list_workgroups 获取真实组 ID`);
  }
  // delegate 通道 leader-only——不早拒会落 dispatched=false 黑洞（行 pending 无去向）
  const selfId = selfNodeIdOrNull();
  if (group.leaderNodeId !== undefined && selfId !== null && group.leaderNodeId !== selfId) {
    throw new Error('跨节点任务须由组长节点发起——本机是该组普通成员，无法派发到组内节点');
  }
  const peer = group.mode === 'peer';
  if (peer && routing.mode !== 'node') {
    throw new Error('平行组仅支持指定节点（点对点草稿交接），不支持组内调度——routing.mode 用 node');
  }
  if (peer && input.targetTeamId != null) {
    throw new Error('平行组草稿不能携带团队执行编排（接收方自行安排）——去掉 targetTeamId');
  }
  if (peer && input.dependsOn !== undefined && input.dependsOn.length > 0) {
    throw new Error('平行组草稿不支持跨节点依赖（dependsOn）——去掉后重试');
  }
  const result = await submitRoutedTask(
    {
      workspaceId: input.workspaceId,
      workspaceName: ws.name,
      title: input.title,
      description: input.description,
      ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
      routing,
      ...(input.targetTeamId != null ? { teamId: input.targetTeamId } : {}),
      ...(input.dependsOn !== undefined && input.dependsOn.length > 0 ? { dependsOn: input.dependsOn } : {}),
      ...(peer ? { draft: true, ...(input.priority !== undefined ? { priority: input.priority } : {}) } : {}),
    },
    ports,
  );
  return { ...result.task, dispatched: result.dispatched, nodeId: result.nodeId };
}

/**
 * list_workgroups（1.10.1）：hub 工作组发现入口——模式（主从/平行）、本机是否
 * 组长、成员在线/绑定态。与 list_task_groups（看板任务列）是不同域；create_task
 * 路由入参（groupId/targetNodeId）的真实值从这里查。
 */
export async function listWorkgroups(
  deps: CreateTaskDeps = {},
): Promise<
  Array<{
    groupId: string;
    groupName: string;
    mode: 'leader-follower' | 'peer';
    modeLabel: string;
    isLeader: boolean;
    members: Array<{
      nodeId: string;
      name: string;
      online: boolean;
      bound: boolean;
      boundWorkspaceName?: string;
    }>;
  }>
> {
  if (inRuntimeChild()) return requestListWorkgroups();
  const ports = deps.ports ?? (await defaultPorts());
  const groups = await ports.listGroups().catch(() => {
    throw new Error('hub 未连接——无法获取工作组清单。连接恢复后重试');
  });
  const selfNodeId = selfNodeIdOrNull();
  return groups.map((g) => ({
    groupId: g.groupId,
    groupName: g.groupName,
    mode: g.mode ?? 'leader-follower',
    modeLabel: g.mode === 'peer' ? '平行模式' : '主从模式',
    isLeader: g.leaderNodeId !== undefined && selfNodeId !== null && g.leaderNodeId === selfNodeId,
    members: g.members.map((m) => ({
      nodeId: m.nodeId,
      name: m.name,
      online: m.online,
      bound: m.bound === true,
      ...(m.boundWorkspaceName !== undefined ? { boundWorkspaceName: m.boundWorkspaceName } : {}),
    })),
  }));
}

/** 本机 nodeId（hub 配置单源——hub/index 桶文件会拉入 BrowserManager 环，
 *  此处走叶子 config-store 直读；未配置为 null） */
function selfNodeIdOrNull(): string | null {
  try {
    return createHubConfigStore(getDb()).read()?.nodeId ?? null;
  } catch {
    return null;
  }
}

/**
 * requestHumanFromAgent：发起人工请求（spec §6 HITL，question / manual_action）。
 *
 * 任务绑定：显式 relatedTaskId 优先于自动解析——缺省按会话解析活动任务
 * （execution_session_id = sessionId 且非终态，取最新一条）；会话无活动任务
 * 且未显式绑链时落会话级请求（task_id NULL，仅会话徽标，T11 语义）。
 * runId 绑定策略（T11 review carry）：仅当活动任务的活动 run 属于本会话
 * （run.execution_session_id === sessionId）时绑定——绑了 run 的请求在 run 收尾
 * （fail/cancel）时被顶替，任务语义干净；run 不属本会话（旧链路未回填）时
 * 显式 null = 不绑 run，终态窗口判定见 answerHuman。
 * options（question）序列化 optionsJson；steps（manual_action）序列化
 * payloadJson={manualAction:{steps}}；落请求后有活动 run 即挂等人体（任务
 * waiting_human 投影由 lifecycle-runs 落定）。不结束回合——回合收尾由 chat loop
 * 自然收尾（turn 纪律由 turn-reconcile 催促）。
 *
 * P2 队长代问（spec 2026-11-22-dispatch-scheduling §5.3）：relatedTaskId 显式
 * 绑链优先于会话活动任务自动绑定（链任务的 execution_session_id 就是队长
 * 会话——被问链正是该会话的活动任务，自动解析与本参数通常命中同一条）；
 * contextNote 队长加注并入 payloadJson（与 manualAction
 * steps 键并列）。runId 绑定按 AL-R36（设计 §6.10 修订注）口径：被问的链恰是
 * 该会话最新活动任务时，绑该链的活动运行（仍要求该 run 属本会话——链的运行
 * 收尾时问题卡一并了结，不留「为已停的链做决定」的悬空卡）；被问的链不是
 * 该会话最新活动任务时不绑 run（显式 null），终态窗口判定见 answerHuman。
 * （旧注释「绑了显式 relatedTaskId 时 runId 恒不绑」与实现相反，已按
 * AL-R36 改正——行为不动，只改注释。）
 *
 * C2 Task 4 周期语境（spec §6 问题包）：会话存在未闭合周期时，问题卡自动
 * 带 payloadJson.cycleRef={cycleNo, anchorRowId}（锚点行 rowid——多问聚合
 * 的关联键）+ contextNote 加「周期 #N 收尾」前缀；非周期会话零变化。
 *
 * 终态链不绑卡（整分支评审 F-R1）：显式 relatedTaskId 指向**已终态**的任务
 * （任何来源）时不绑卡——落会话级（taskId / runId 均 null），cycleRef /
 * contextNote 照旧。理由：派发链交回即完成（2026-11-29 设计 §5.2），链交回后
 * 队长仍可能对它代问；终态任务不再持有问题卡——绑上去的话 answerHuman 的
 * 上下文存活性判定为假（任务终态且无活动 run），用户的答复只落「已答复」、
 * 不注入不投递，队长永远收不到。会话级卡的答复恒 live，照常送达主 agent。
 * 被问链非终态时绑定行为不变；answerHuman 的 live 判定不动（它锁着「终态
 * 任务的迟到答复不惊动会话」）。
 *
 * 主 agent 代问的绑卡规则（派发链摘出任务看板 P2 Task 6；取代上一段「被问链非终态时
 * 绑定行为不变」）：主 agent（队长 / 普通聊天，callerIsExecutor=false）只有被问的链
 * **已停下等决定**（waiting_human / paused，见 STOPPED_FOR_DECISION）时才绑卡。绑在跑
 * 的链会把它「假装挂起」——requestHuman 对带 taskId 的请求调 enterWaitingHuman，行转
 * waiting_human 而子 agent 并没停；其后的完成回执被「run 正在等待人工答复」闸吞掉，
 * 用户答复后 run 翻回 running 却没有子 agent 在跑（僵尸链）。在跑或已终态 → 落会话级
 * （答复恒 live，照常送达主 agent）。显式 relatedTaskId 与自动绑定（会话最新活动任务）
 * 走同一条规则。执行者提问（callerIsExecutor=true）绑自己的任务并使之转等待——不变。
 */
const STOPPED_FOR_DECISION: ReadonlySet<TaskRow['status']> = new Set(['waiting_human', 'paused']);

export function requestHumanFromAgent(input: {
  sessionId: string;
  kind: 'question' | 'manual_action';
  title: string;
  prompt: string;
  // 候选方案项形状单源 HumanOptionItem（D9 收敛——与 request_adjudication 载荷同形）
  options?: HumanOptionItem[];
  steps?: Array<{ id: string; label: string }>;
  /** 多选（仅 question + options）：落 payloadJson.question.multiSelect，缺省单选 */
  multiSelect?: boolean;
  deadlineMinutes?: number;
  relatedTaskId?: string;
  contextNote?: string;
  /**
   * 调用者的 agent 实例 id（`ctx.agentInstanceId`）。用来算「调用者自己的看板任务」（执行者判据
   * 与可见面同源：`findOwnBoardTask`）——绑卡按**被问的任务**判，不按调用者带什么角色判：
   * 只有被问的是自己的看板任务、或已停下等决定的任务，才绑卡（见函数头注释）。
   */
  callerInstanceId?: string;
}): HumanRequestRow {
  const activeTask = listTasksRepo({ executionSessionId: input.sessionId })
    .filter((t) => !isTerminal(t.status))
    .reduce<TaskRow | null>(
      (latest, t) => (latest === null || t.createdAt > latest.createdAt ? t : latest),
      null,
    );
  // 显式 relatedTaskId 优先；幻觉 ID 防御——任务不存在即人话拒绝（否则 FK 违约
  // 或孤儿引用，用户卡片 chip 无从渲染）
  const related = input.relatedTaskId !== undefined ? getTask(input.relatedTaskId) : null;
  if (input.relatedTaskId !== undefined && related === null) {
    throw new Error(`参数 "relatedTaskId" 指向的任务 ${input.relatedTaskId} 不存在`);
  }
  // 调用者自己的看板任务（执行者判据与可见面同源）。整分支评审 I-1：旧版按「调用者带执行者
  // 角色」判绑卡——而团队目标看板任务里的队长必然同时是执行者（未指派 + 队长接待），规则在
  // 这种设计内形态下失效；执行者的自动绑定还会落到会话里更新的在跑链上。
  const ownBoardTask = findOwnBoardTask(input.sessionId, input.callerInstanceId);
  // 被问的任务：显式 relatedTaskId 优先；否则调用者自己的看板任务；否则会话最新活动任务
  const askedTask = related ?? ownBoardTask ?? activeTask;
  // 绑卡规则（见函数头注释）：被问的任务非终态，且是「自己的看板任务」或「已停下等决定的
  // 任务」才绑；终态（F-R1）、别人的在跑任务、在跑的派发链一律落会话级——不绑任务、不绑 run，
  // 也不回落到别的任务的自动绑定（被问的不是它）
  const relatedTerminal = related !== null && isTerminal(related.status);
  const bindable =
    askedTask !== null &&
    !relatedTerminal &&
    !isTerminal(askedTask.status) &&
    (askedTask.id === ownBoardTask?.id || STOPPED_FOR_DECISION.has(askedTask.status));
  const boundTaskId = bindable ? askedTask.id : null;
  // runId 绑定按 AL-R36 口径（见函数头注释）：被问任务的活动运行属本会话时绑它
  // （链的运行收尾时问题卡一并了结）；不属本会话（如别的执行会话里的链）不绑
  const activeRun = boundTaskId !== null ? getActiveRun(boundTaskId) : null;
  const boundRunId = activeRun?.executionSessionId === input.sessionId ? activeRun.id : null;
  // contextNote 与 manualAction.steps 并列并入 payloadJson（renderer 各自按键解析）
  const payload: Record<string, unknown> = {};
  if (input.steps) payload['manualAction'] = { steps: input.steps };
  // 多选标记（2026-11-30）：与 2026-11-13 设计 §5.3.1 的 HumanPayload.question 同形；
  // 存量卡无此键 = 单选。hub 侧 payload 为自由形状，远端镜像卡自然读到同一键
  if (input.multiSelect === true) payload['question'] = { multiSelect: true };
  // 周期语境（C2 Task 4 问题包锚点引用）：会话存在未闭合周期时，问题卡自动
  // 带周期引用——多问聚合语义由「同锚点引用的多张卡」承载（卡片聚合渲染归
  // C3）。锚点引用落 payloadJson.cycleRef 而非 task_id：human_requests.task_id
  // 有 tasks(id) 外键（ON DELETE CASCADE，FK 恒开），锚点行是 messages 行非
  // 任务行，task_id 放锚点 id 必然违约；contextNote 同步加「周期 #N 收尾」
  // 前缀（周期闭合语境标注——spec §6 问题包）。
  const cycleProbe = hasOpenCycle(input.sessionId);
  const cycleRef =
    cycleProbe.open && cycleProbe.cycleNo !== undefined && cycleProbe.anchorRowId !== undefined
      ? { cycleNo: cycleProbe.cycleNo, anchorRowId: cycleProbe.anchorRowId }
      : undefined;
  if (cycleRef) payload['cycleRef'] = cycleRef;
  if (input.contextNote || cycleRef) {
    payload['contextNote'] = cycleRef
      ? `周期 #${cycleRef.cycleNo} 收尾${input.contextNote ? `：${input.contextNote}` : ''}`
      : input.contextNote;
  }
  return requestHuman({
    sessionId: input.sessionId,
    kind: input.kind,
    title: input.title,
    prompt: input.prompt,
    taskId: boundTaskId,
    runId: boundRunId,
    optionsJson: input.options ? JSON.stringify(input.options) : null,
    payloadJson: Object.keys(payload).length > 0 ? JSON.stringify(payload) : null,
    deadlineMinutes: input.deadlineMinutes,
  });
}

/** submit_task 的交付载荷（spec §5.2 deliverable_json 同构） */
export interface SubmitTaskInput {
  summary: string;
  files?: string[];
  artifacts?: Array<{ label: string; value: string }>;
}

/**
 * submit_task：提交验收（两段式第一段，spec §6.5）——活动 run → submitted
 * （deliverable 落库）+ 任务 → submitted + 生成 acceptance 请求。
 * 完成权限不在 agent：验收/打回由发起方（acceptTask / rejectTask / auto_accept）
 * 裁决；有未决人工请求（tool_gate 等）时人话拒绝（提交闸，lifecycle-runs 内控）。
 */
export async function submitTask(
  taskId: string,
  opts: SubmitTaskInput,
): Promise<{ status: 'submitted'; runNo: number }> {
  await submitRun(taskId, opts);
  // runNo 取最新 run 行——auto_accept「提交即验收」路径 run 已转终态，
  // getActiveRun 会落空，listRuns 按序取末位才能两种路径同形返回
  const runs = listRuns(taskId);
  const last = runs[runs.length - 1];
  if (!last) throw new Error(`任务 ${taskId} 提交后未找到 run 记录`);
  return { status: 'submitted', runNo: last.runNo };
}

/**
 * complete_task（v2 起为废弃别名）：等价 submit_task，summary 缺省 ''。
 * in_progress → completed 直达边已随任务生命周期 v2 删除——完成必经验收，
 * 旧「标记完成」语义由发起方验收（acceptTask）承接。
 */
export async function completeTask(
  taskId: string,
  opts?: SubmitTaskInput,
): Promise<{ status: 'submitted'; runNo: number }> {
  return submitTask(taskId, opts ?? { summary: '' });
}

/**
 * fail_task：标记任务失败 + 写入错误原因（run 与任务一并落 failed）。
 * 走 lifecycle-runs.failRun——活动 run failed(endedAt) + 未决非验收请求 superseded +
 * 任务 failed（errorMessage=reason）；失败释放执行槽位，立即触发放行评估。
 */
export async function failTask(taskId: string, reason: string): Promise<void> {
  // agent 声明类失败结局（spec 2026-11-22-dispatch-scheduling §8）
  failRun(taskId, reason, 'agent_reported_failure');
  notifyExecutor();
}

/** list_tasks：透传 tasks repo.listTasks 参数（多维过滤 + 排序 + limit）。 */
export type ListTasksOptions = Parameters<typeof listTasksRepo>[0];

/**
 * list_tasks：按过滤条件列出任务。
 *
 * 纯透传 listTasksRepo——workspaceId / status / assigneeAgentId / executionSessionId /
 *   sourceSessionId / orderBy / limit。返回 TaskRow 数组。
 */
export async function listTasks(opts: ListTasksOptions): Promise<TaskRow[]> {
  return listTasksRepo(opts);
}

/** list_delegation_targets 的 agents 条目 */
export interface DelegationTargetAgent {
  instanceId: string;
  name: string;
  description: string;
  /** 当前会话（ctx.roomId 的 session_members）内的成员 = agent 视角的「自己」 */
  isSelf: boolean;
}

/** list_delegation_targets 的 teams 条目 */
export interface DelegationTargetTeam {
  id: string;
  name: string;
  memberCount: number;
  leaderName: string;
}

/** list_delegation_targets 的 sessions 条目 */
export interface DelegationTargetSession {
  id: string;
  title: string;
  kind: 'chat' | 'task_execution';
  isCurrent: boolean;
}

/** list_delegation_targets 返回结构（紧凑，直接 JSON.stringify 给 LLM） */
export interface DelegationTargetList {
  agents: DelegationTargetAgent[];
  teams: DelegationTargetTeam[];
  sessions: DelegationTargetSession[];
  /** 空类目提示（agent 区分「没有」与「查询失败」）；全非空为空数组 */
  notes: string[];
}

/**
 * list_delegation_targets：一次返回三类可指派委派目标（agent 成员 / 团队 / 会话）。
 *
 * 委派信息闭环（spec 2026-09-08）：agent 此前无工具发现指派目标 ID，
 * create_task 留空指派 → draft 死局。查询全部走 repo 函数（本文件不含 SQL）。
 * sessions 按 COALESCE(last_message_at, created_at) DESC 取最近 20 条。
 * members 按 createdAt ASC 排（listMembers 走 idx_wam_unique 可能按 agent_definition_id 序回，
 * 显式排序保证 LLM 看到的清单稳定、按加入先后）。
 *
 * 插件总闸的名单排除（2026-12-05 插件总闸覆盖插件智能体，设计 §3.3(c)）：所属插件在本工作空间
 * 已停用的成员不列；队长不可用的团队不列（队长查不到的团队照旧列——查不到不等于不可用）。
 */
export function listDelegationTargets(workspaceId: string, roomId: string): DelegationTargetList {
  // 可指派的成员名单取 listAvailableMembers（agent-queries；可用性过滤表达式只此一份——成员行上
  // 现算的 unavailableReason 非 null 的不列）。它只回本工作空间的成员，成员所在的工作空间就是
  // 这里的工作空间
  const members = listAvailableMembers(workspaceId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const descByDefId = new Map(listAgentDefinitions().map((d) => [d.id, d.description]));
  const selfIds = new Set(roomId ? listSessionMembers(roomId).map((m) => m.instanceId) : []);
  const agents: DelegationTargetAgent[] = members.map((m) => ({
    instanceId: m.instanceId,
    name: m.agentName,
    description: descByDefId.get(m.agentDefinitionId) ?? '',
    isSelf: selfIds.has(m.instanceId),
  }));

  // 队长不可用的团队不列；队长查不到（成员行不在）的团队照旧列——查不到不等于不可用
  const allTeams = listTeams(workspaceId);
  const teams: DelegationTargetTeam[] = [];
  for (const t of allTeams) {
    const leader = t.members.find((m) => m.instanceId === t.leaderInstanceId);
    if (leader !== undefined && (leader.unavailableReason ?? null) !== null) continue;
    teams.push({
      id: t.id,
      name: t.name,
      memberCount: t.members.length,
      leaderName: leader?.agentName ?? '（无 leader）',
    });
  }

  const sessions: DelegationTargetSession[] = listSessionsByWorkspace(workspaceId)
    .map((s) => ({ row: s, sortKey: s.lastMessageAt ?? s.createdAt }))
    .sort((a, b) => b.sortKey - a.sortKey)
    .slice(0, 20)
    .map(({ row }) => ({ id: row.id, title: row.title, kind: row.kind, isCurrent: row.id === roomId }));

  const notes: string[] = [];
  if (agents.length === 0) {
    // 原本有成员、过滤后才空：说清是「都不可用」而不是「没有」（agent 要分得开这两种空）——
    // 全量成员清单只在这时读一次（可指派名单非空时用不到它）
    notes.push(
      listMembers(workspaceId).length > 0
        ? '本工作空间的 agent 成员都不可用（所属插件已停用），无法本机指派 assigneeAgentId'
        : '本工作空间暂无 agent 成员，无法指派 assigneeAgentId',
    );
  }
  if (teams.length === 0) {
    // 团队同理（与成员那句同构）：原本有团队、因队长都不可用才被滤空 → 说清原因
    notes.push(
      allTeams.length > 0
        ? '本工作空间的团队队长都不可用（所属插件已停用），无法本机指派 targetTeamId'
        : '本工作空间暂无团队',
    );
  }
  return { agents, teams, sessions, notes };
}

function parseStringArgOptional(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`参数 "${name}" 不是字符串`);
  }
  return value;
}

/** 可选布尔参数（request_human 的 multiSelect）：非布尔人话抛错 */
function parseBooleanArgOptional(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new Error(`参数 "${name}" 不是布尔值`);
  }
  return value;
}


/**
 * 协作机制工具的服务端角色闸（设计 2026-11-29 派发链摘出任务看板 §5.3）。
 * 机制工具恒进启动白名单（注入即授权），可见面由 runtime 逐轮按角色决定（模型看不到
 * 不等于调不到——幻觉调用仍会到达这里）；本闸是第二层：执行体按 ToolContext.mechanismRoles
 * 校验调用者当时的角色，越权一律抛人话、零副作用。必须排在各分支首行——任何读库 /
 * 落账之前。
 *
 * 放行判定不在这里手写角色表——与可见面同源：runtime-roles 的 isMechanismToolCallable
 * （由 MECHANISM_TOOLS_BY_ROLE 反转得出，外加「request_human 对子 agent 一律不放行」）。
 * 可见即可调、不可见即拒；本函数只负责每种工具的拒绝文案。
 */
function assertMechanismToolAllowed(ctx: ToolContext, name: MechanismToolName): void {
  const roles: RuntimeRoles = ctx.mechanismRoles ?? new Set<RuntimeRole>();
  if (isMechanismToolCallable(name, roles)) return;
  switch (name) {
    case 'submit_task':
    case 'complete_task':
      throw new Error(
        'submit_task 仅在执行看板任务时可用——当前回合不需要提交：做完即结束回合，你的最后一条回复就是交回的结果',
      );
    case 'request_adjudication':
      if (roles.has('sub_agent')) {
        // 子 agent 回合却没有回调 = 裁决通道已关闭（配额续跑轮，resumeTask 带 adjudicationClosed）。
        // 工具此时不可见，这里是幻觉调用的兜底说明
        throw new Error(
          '裁决通道已关闭：本链已向队长回报过失败（配额续跑轮不受理裁决）——请直接完成任务，或用 fail_task 说明无法完成的原因',
        );
      }
      throw new Error(
        'request_adjudication 仅在 dispatch 子任务中可用（当前无队长裁决通道）。需要直接询问用户请改用 request_human',
      );
    case 'request_human':
      if (roles.has('sub_agent')) {
        // 子 agent 不直连用户（P2-R12）——即便同时带执行者角色
        throw new Error(
          'dispatch 子任务不可直连用户提问——请改用 request_adjudication 把问题呈报队长裁决',
        );
      }
      // 普通对话：两个工具都不存在，指引直接在回复里问（评审 Minor M-1——此前沿用子 agent 那句会误导）
      throw new Error('request_human 仅在执行看板任务、或作为队长代问时可用——当前是普通对话，请直接在回复里向用户提问');
    case 'fail_task':
      throw new Error('fail_task 仅在执行任务时可用（看板任务或被派发的子任务）');
  }
}

/** M3.3：把 unknown 归一化为字符串数组；缺失返回 undefined，存在但非字符串数组抛错 */
/** routing 入参解析：缺省/null → undefined（本机）；异形人话抛错；
 *  mode='local' 拒绝并引导省略（本机=缺省语义，防 LLM 冗余键漂移） */
function parseRoutingArg(
  value: unknown,
): { mode: 'group'; groupId: string } | { mode: 'node'; groupId: string; targetNodeId: string } | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('routing 形状非法：须为 {mode:"group"|"node", groupId, targetNodeId?} 对象');
  }
  const rec = value as Record<string, unknown>;
  const mode = rec['mode'];
  if (mode === 'local') {
    throw new Error('routing.mode="local" 冗余——本机执行请直接省略 routing');
  }
  if (mode !== 'group' && mode !== 'node') {
    throw new Error('routing.mode 非法：须为 "group"（组内调度）或 "node"（指定节点）');
  }
  const groupId = rec['groupId'];
  if (typeof groupId !== 'string' || groupId.length === 0) {
    throw new Error('routing.groupId 缺失——先调用 list_workgroups 获取真实组 ID');
  }
  const targetNodeId = rec['targetNodeId'];
  if (targetNodeId !== undefined && typeof targetNodeId !== 'string') {
    throw new Error('routing.targetNodeId 非法：须为节点 ID 字符串（list_workgroups 查询）');
  }
  if (mode === 'node' && (typeof targetNodeId !== 'string' || targetNodeId.length === 0)) {
    throw new Error('routing.mode="node" 必须携带 targetNodeId（从 list_workgroups 查询）');
  }
  return mode === 'node'
    ? { mode, groupId, targetNodeId: targetNodeId as string }
    : { mode, groupId };
}

function parseStringArrayArgOptional(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`参数 "${name}" 不是字符串数组`);
  }
  return value as string[];
}

/** request_human 的 options（仅 question）：HumanOptionItem[]，异形人话抛错 */
function parseOptionItemsArg(value: unknown): HumanOptionItem[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('参数 "options" 不是数组');
  return value.map((item, i) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`options[${i}] 形状非法：须为 {id,label,description?} 对象`);
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec['id'] !== 'string' || typeof rec['label'] !== 'string') {
      throw new Error(`options[${i}] 缺少 id / label 字符串字段`);
    }
    const description = rec['description'];
    if (description !== undefined && typeof description !== 'string') {
      throw new Error(`options[${i}].description 不是字符串`);
    }
    return description !== undefined
      ? { id: rec['id'], label: rec['label'], description }
      : { id: rec['id'], label: rec['label'] };
  });
}

/** request_human 的 steps（仅 manual_action）：Array<{id,label}>，异形人话抛错 */
function parseStepItemsArg(value: unknown): Array<{ id: string; label: string }> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('参数 "steps" 不是数组');
  return value.map((item, i) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`steps[${i}] 形状非法：须为 {id,label} 对象`);
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec['id'] !== 'string' || typeof rec['label'] !== 'string') {
      throw new Error(`steps[${i}] 缺少 id / label 字符串字段`);
    }
    return { id: rec['id'], label: rec['label'] };
  });
}

/** submit_task / complete_task 的 artifacts：Array<{label,value}>，异形人话抛错 */
function parseArtifactItemsArg(
  value: unknown,
): Array<{ label: string; value: string }> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('参数 "artifacts" 不是数组');
  return value.map((item, i) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`artifacts[${i}] 形状非法：须为 {label,value} 对象`);
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec['label'] !== 'string' || typeof rec['value'] !== 'string') {
      throw new Error(`artifacts[${i}] 缺少 label / value 字符串字段`);
    }
    return { label: rec['label'], value: rec['value'] };
  });
}

/** 无指派创建的 warning 文案（委派信息闭环 ③：让 agent 立即知道死局与出路） */
const NO_ASSIGNMENT_WARNING =
  '任务未指派委派目标（assigneeAgentId / targetTeamId / targetSessionId 均为空）。' +
  '系统没有自动指派机制——此任务将停留在 draft，永远不会被调度执行。' +
  'draft 任务无法用工具取消（状态机不允许），请：' +
  '1) 调用 list_delegation_targets 查看可指派目标，重新创建携带指派的新任务；' +
  '2) 告知用户在看板手动处理本条死任务（取消或编辑指派）。';

/** 本地时间「YYYY-MM-DD HH:mm」（月、日、时、分补零）——schedule.nextRuns 的展示格式 */
function formatLocalRunTime(ts: number): string {
  const at = new Date(ts);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/**
 * create_task 返回的 schedule 字段（设计 R11）：规则非空才带（`!rule` 返回
 * undefined，JSON.stringify 自动省略该键）。summary 取 describeRecurrence 的人话
 * 摘要；nextRuns 对 cron 族取接下来 3 次的本地时间——起点取「现在」与「行上的
 * scheduledAt」的较晚者：任务要到计划开始之后才会跑，起点之前的时刻不会发生；
 * from 取 scheduledAt − 1（推算函数取「严格晚于 from」的时刻、规则时间点都是
 * 整分钟），恰在规则时间点上的计划开始时间本身就是列出的第一次（首次对齐过的
 * 任务不漏真正的第一次）。间隔族（从上一轮完成后起算，创建时无法预排）为空
 * 数组。全程不抛错——规则坏了 summary 回落原文、nextRuns 为空，不挡建任务。
 * 导出供单测直调（`undefined` 起算点的分支经 create_task 不可达：repo 把 NULL
 * 映射成 null）。
 */
export function scheduleEcho(
  rule: string | null,
  scheduledAt: number | null | undefined,
): { summary: string; nextRuns: string[] } | undefined {
  if (!rule) return undefined;
  // != null 同时挡 undefined：`!== null` 时 undefined 会算出 Math.max(now, NaN) = NaN，
  // nextRecurrenceRuns 对非有限起算点静默返回空表（规则没坏、时刻表却空）
  const from = scheduledAt != null ? Math.max(Date.now(), scheduledAt - 1) : Date.now();
  const nextRuns =
    parseRecurrenceRule(rule)?.family === 'cron'
      ? nextRecurrenceRuns(rule, from, 3).map(formatLocalRunTime)
      : [];
  return { summary: describeRecurrence(rule), nextRuns };
}

/**
 * 任务工具模块（v2 B10 + 任务生命周期 v2 Task 14 + P2 裁决协议 Task 1/4）：注册
 * 15 个工具定义 read_task / read_task_history / read_task_progress /
 *   list_delegation_targets / create_task / update_task / cancel_task /
 *   request_human / request_adjudication /
 *   submit_task / complete_task（submit 的废弃别名）/ fail_task / list_tasks /
 *   list_task_groups / list_workgroups。accept_task / reject_task 已随派发链摘出
 *   任务看板 P2 删除（验收只属于用户任务，由验收卡与 hub task.accept / reject 承接）。
 *   update_task / cancel_task 是能力工具（非协作机制工具、defaultOn=false；设计
 *   2026-12-24 agent 修改与取消看板任务 §5）。
 *
 * 结果通过 JSON.stringify 回给 LLM（message 数据天然是结构化的，JSON 表达最清晰）。
 */
// 类外常量（Tier 划分见 spec §3）：
const TASK_CATALOG_META: Record<string, ToolMeta> = {
  // brief/spec Tier 表未及的既有工具（getDefs 一一对应契约强制补齐；只读、不入 Tier 1）：
  list_delegation_targets: { displayName: '可派发成员', category: '任务', categoryEmoji: '🗃️', defaultOn: false },
  read_task: { displayName: '读取任务', category: '任务', categoryEmoji: '🗃️', defaultOn: true },
  read_task_history: { displayName: '任务历史', category: '任务', categoryEmoji: '🗃️', defaultOn: true },
  read_task_progress: { displayName: '任务进度', category: '任务', categoryEmoji: '🗃️', defaultOn: true },
  list_tasks: { displayName: '任务列表', category: '任务', categoryEmoji: '🗃️', defaultOn: true },
  // brief/spec Tier 表未及的既有工具（getDefs 一一对应契约强制补齐；只读、不入 Tier 1）：
  list_task_groups: { displayName: '任务分组', category: '任务', categoryEmoji: '🗃️', defaultOn: false },
  list_workgroups: { displayName: '工作组清单', category: '任务', categoryEmoji: '🗃️', defaultOn: true },
  create_task: { displayName: '在看板上建任务', category: '任务', categoryEmoji: '🗃️', defaultOn: false, riskNote: '任务板状态变更' },
  update_task: { displayName: '修改任务', category: '任务', categoryEmoji: '🗃️', defaultOn: false, riskNote: '任务板状态变更' },
  cancel_task: { displayName: '取消任务', category: '任务', categoryEmoji: '🗃️', defaultOn: false, riskNote: '任务板状态变更' },
  request_human: { displayName: '人工请求', category: '任务', categoryEmoji: '🗃️', defaultOn: false, riskNote: '任务板状态变更', tier: 'mechanism' },
  request_adjudication: { displayName: '裁决请求', category: '任务', categoryEmoji: '🗃️', defaultOn: false, tier: 'mechanism' },
  submit_task: { displayName: '提交验收', category: '任务', categoryEmoji: '🗃️', defaultOn: false, riskNote: '任务板状态变更', tier: 'mechanism' },
  complete_task: { displayName: '完成任务', category: '任务', categoryEmoji: '🗃️', defaultOn: false, riskNote: '任务板状态变更', tier: 'mechanism' },
  fail_task: { displayName: '标记失败', category: '任务', categoryEmoji: '🗃️', defaultOn: false, riskNote: '任务板状态变更', tier: 'mechanism' },
};

export class TaskTools implements ToolModule {
  getDefs(): LLMToolDef[] {
    return [
      {
        name: 'list_delegation_targets',
        description:
          '列出当前工作空间全部可指派的委派目标（agent 成员 / 团队 / 会话，含各自 ID 与名称）。create_task 前先调用本工具获取真实 ID——系统没有自动指派机制，无指派目标任务不会被调度执行。',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'read_task',
        description:
          '读取任务详情 + 执行历史摘要（关键事件 + 文件改动）。任务执行前调一次了解上下文。taskId 不存在返回 null。',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: {
              type: 'string',
              description: '任务 ID（如 T-001）',
            },
          },
          required: ['taskId'],
        },
      },
      {
        name: 'read_task_history',
        description:
          '读取任务的 execution_room 内的 IM 消息历史（按 createdAt 升序）。任务未进入 in_progress 状态时返回空数组。',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: '任务 ID' },
          },
          required: ['taskId'],
        },
      },
      {
        name: 'read_task_progress',
        description:
          '读取任务的执行进度流（全量 message_events，含 thinking_delta / text_delta / tool_call_*）。用于重建执行过程。',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: '任务 ID' },
          },
          required: ['taskId'],
        },
      },
      {
        name: 'create_task',
        description:
          '创建新任务（本机指派或跨节点路由二选一）。返回刚创建的 TaskRow（含 id；有委派目标时 status=assigned 建即入队，未指派时 status=draft 且返回对象额外含 warning 字段——任务不会被调度执行）。workspaceId 与 creatorUserId 由工具上下文自动注入（LLM 无需填、也不应填——args 中的同名键会被忽略以防 FK 违约与跨用户冒名）。本机指派：assigneeAgentId / targetTeamId / targetSessionId 三者提供其一（先 list_delegation_targets 查真实 ID）。跨节点执行（用户要求派给某工作组/某节点时）：传 routing（先 list_workgroups 查组与节点），返回含 dispatched / nodeId 派发去向。已有任务要改指派对象或内容（或要取消）用 update_task / cancel_task，不要用 create_task 重复创建。',
        inputSchema: {
          type: 'object',
          properties: {
            workspaceId: {
              type: 'string',
              description: '所属 workspace ID（自动从上下文注入；勿手动填）',
            },
            title: { type: 'string', description: '任务标题' },
            creatorUserId: {
              type: 'string',
              description: '创建者 user ID（自动从上下文注入；勿手动填）',
            },
            description: { type: 'string', description: '任务描述（可选）' },
            priority: {
              type: 'number',
              description: '优先级 0-9（越大越优先，默认 0）',
            },
            assigneeAgentId: {
              type: 'string',
              description: '指派目标 agent 的 instance ID（从 list_delegation_targets 查询）。三者必须提供其一——系统没有自动指派机制，无指派任务将永远停留在 draft 不会被调度执行。与 routing 互斥',
            },
            routing: {
              type: 'object',
              description:
                '跨节点执行位置（缺省=本机执行）。先调用 list_workgroups 查真实 groupId/nodeId。mode="group"=组内调度（主从组）；mode="node"=指定节点（平行组唯一合法形态，系统自动转草稿交接）。routing 存在时不可携带 assigneeAgentId / targetSessionId；平行组另不可携带 targetTeamId / dependsOn。仅组长节点可跨节点派发',
              properties: {
                mode: { type: 'string', enum: ['group', 'node'], description: '"group"=组内调度（主从）；"node"=指定节点' },
                groupId: { type: 'string', description: '工作组 ID（从 list_workgroups 查询）' },
                targetNodeId: { type: 'string', description: '目标节点 ID（mode="node" 时必填，从 list_workgroups 查询）' },
              },
              required: ['mode', 'groupId'],
            },
            targetTeamId: {
              type: 'string',
              description: '委派目标 team ID（v29：与 assigneeAgentId/targetSessionId 互斥）（从 list_delegation_targets 查询）',
            },
            targetSessionId: {
              type: 'string',
              description: '委派目标 session ID（v29：与 assigneeAgentId/targetTeamId 互斥）（从 list_delegation_targets 查询）',
            },
            recurrenceRule: {
              type: 'string',
              description:
                '循环规则。不填 = 不重复。按时间点重复：直接写 5 段 cron 表达式（分 时 日 月 周，本机时区，星期 0=周日），如 "0 8-18/2 * * 1-5" 表示周一到周五 8 点到 18 点每 2 小时、"0 9 * * *" 表示每天 09:00。按间隔重复：写 "every:30m" / "every:2h" / "every:1d"（从上一轮完成后起算）。规则无效会拒绝创建。按时间点重复且未填 scheduledAt 时，第一次运行排在规则的下一个时间点。与 routing 互斥（跨节点任务不支持循环规则）',
            },
            acceptancePolicy: {
              type: 'string',
              enum: ['auto', 'manual'],
              description:
                '验收方式（2026-11-19）：auto = 自动验收（完成即结束、失败才提醒——巡检/循环任务用，如「每小时检查邮件」）；manual = 人工验收（提交后等用户裁决——交付型任务用）。缺省：带 recurrenceRule → auto，否则 manual',
            },
            scheduledAt: {
              type: 'number',
              description: '计划开始时间（毫秒 epoch）；到点前任务不会被执行（调度闸门管），落态由是否指派委派目标决定',
            },
            groupId: {
              type: 'string',
              description:
                '任务分组 ID（看板泳道）。传前先调用 list_task_groups 获取真实 ID；组不存在/跨工作空间/已归档会被拒绝',
            },
            dependsOn: {
              type: 'array',
              items: { type: 'string' },
              description:
                '依赖任务 ID 列表（本任务在这些任务 completed 前保持 blocked，不会被调度执行）；逐个校验存在性，成环提交会被拒绝',
            },
          },
          required: ['title'],
        },
      },
      {
        name: 'update_task',
        description:
          '修改已有看板任务：用户让你把已有任务指派给某个执行对象（agent / 团队 / 会话）、或修改任务内容时使用。已有任务要改指派对象或内容不要用 create_task 重复创建——用本工具改原任务（取消已有任务用 cancel_task）。只传要改的字段，没传的不动。指派对象（assigneeAgentId / targetTeamId / targetSessionId）是替换语义：三者任一被传入时，指派对象就以本次传入为准（没传的另两个清空）；传 null 表示清空该列；三者都没传则不动。queue（入队）：缺省——本次带了任一指派键才会把草稿任务入队；true——显式要求入队；false——留在草稿不入队。分档：未开工（draft / assigned）可改全部字段；已开工（session_queued / in_progress / waiting_human / paused）只能改 title、priority、deadlineAt；待验收（submitted）与已结束（completed / failed / cancelled）不能改；跨节点与待派发任务（pending 等）不支持。验收方式（acceptancePolicy / autoAccept）与执行位置（routing）建后改不了。换人（更换执行对象）请先 cancel_task 取消原任务再新建并指派。',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: '任务 ID（精确匹配；先 list_tasks 查真实 ID）' },
            title: { type: 'string', description: '新标题（不能为空或空白）' },
            description: { type: 'string', description: '新描述（传 "" 清空）' },
            priority: { type: 'number', description: '新优先级（整数）' },
            deadlineAt: { type: 'number', description: '新截止时间（毫秒时间戳；传 null 清空）' },
            scheduledAt: { type: 'number', description: '新计划开始时间（毫秒时间戳；传 null 清空）' },
            recurrenceRule: {
              type: 'string',
              description: '新循环规则（与 create_task 同一套规则；传 null 清空；值变化才校验）',
            },
            groupId: { type: 'string', description: '看板分组 ID（传 null 清空；先 list_task_groups 查真实 ID）' },
            dependsOn: {
              type: 'array',
              items: { type: 'string' },
              description: '依赖任务 ID 列表（全量替换；传 [] 清空）',
            },
            parentTaskId: { type: 'string', description: '父任务 ID（传 null 清空）' },
            assigneeAgentId: {
              type: 'string',
              description: '指派目标 agent 的 instance ID（替换语义：传 null 清空；先 list_delegation_targets 查真实 ID）',
            },
            targetTeamId: {
              type: 'string',
              description: '指派目标 team ID（替换语义：传 null 清空；先 list_delegation_targets 查真实 ID）',
            },
            targetSessionId: {
              type: 'string',
              description: '指派目标 session ID（替换语义：传 null 清空；先 list_delegation_targets 查真实 ID）',
            },
            queue: {
              type: 'boolean',
              description:
                '草稿任务是否入队：缺省 = 仅本次带了指派键才入队；true = 显式要求入队；false = 留在草稿不入队。对非草稿任务无意义',
            },
          },
          required: ['taskId'],
        },
      },
      {
        name: 'cancel_task',
        description:
          '取消已有看板任务：用户让你取消某条任务时使用。在跑的任务会中断执行（中止当前执行流、落定在途派发链），当前这一轮也可能一起被中止。待验收（submitted）的任务不能由 agent 取消——请用户在看板通过或打回；已结束（completed / failed / cancelled）的任务不能取消；跨节点与待派发任务不支持。换人（更换执行对象）请先取消原任务再新建并指派。',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: '任务 ID（先 list_tasks 查真实 ID）' },
          },
          required: ['taskId'],
        },
      },
      {
        name: 'request_human',
        description:
          '当你无法继续、需要人提供信息/决策/系统外操作时调用。调用后立即结束本回合，不要继续等待或轮询；人答复后你会收到【人工答复】消息并继续。kind: question=提问(可带选项)，manual_action=请人做系统外的事(steps)。无需传任务 ID——执行看板任务时请求绑定到自己正在执行的任务；队长代问时只有被问的链已停下等决定才绑到它上面，否则落会话级（仅该会话显示徽标）。dispatch 子任务（由队长派发）中不可用——请改用 request_adjudication 把问题呈报队长裁决。人可能一个候选项都不选、直接给出自己的答复——此时答复正文是「回答：…（未采用候选项）」，请按人的说法执行，不要套用候选项。',
        inputSchema: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['question', 'manual_action'],
              description: 'question=提问(可带选项)；manual_action=请人做系统外的事(steps)',
            },
            title: { type: 'string', description: '请求标题（徽标 / 答复面板主文案）' },
            prompt: {
              type: 'string',
              description: '给人看的具体问题或操作说明（答复面板正文）',
            },
            options: {
              type: 'array',
              description:
                '（仅 kind=question）候选项；人点选后你会收到【人工答复】携带已选项 id（多选时顿号连接）。人可能一个都不选，此时只有「回答」——按人的说法执行',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: '选项标识（答复回传）' },
                  label: { type: 'string', description: '选项展示文案' },
                  description: { type: 'string', description: '选项补充说明（可选）' },
                },
                required: ['id', 'label'],
              },
            },
            multiSelect: {
              type: 'boolean',
              description:
                '（仅 kind=question 且带 options）true = 允许人选多项；缺省单选。人也可以一个都不选、直接写答复',
            },
            steps: {
              type: 'array',
              description: '（仅 kind=manual_action）请人执行的系统外操作步骤清单',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: '步骤标识' },
                  label: { type: 'string', description: '步骤展示文案' },
                },
                required: ['id', 'label'],
              },
            },
            deadlineMinutes: {
              type: 'number',
              description: '期望答复时限（分钟；超时按策略提醒，不自动作废）',
            },
            relatedTaskId: {
              type: 'string',
              description:
                '（队长代问时携带）关联的 dispatch 链任务 ID——仅当该链已停下等决定（等裁决 / 已暂停）时卡片才挂到它上面；链还在跑或已交回则落会话级。普通提问勿传（执行者提问自动绑定自己正在执行的任务）',
            },
            contextNote: {
              type: 'string',
              description:
                '（队长代问时携带）队长加注——呈报给用户的补充说明 / 背景信息，与子 agent 的原始问题一并展示',
            },
          },
          required: ['kind', 'title', 'prompt'],
        },
      },
      {
        name: 'request_adjudication',
        description:
          'dispatch 子任务执行中对上级（队长）的裁决请求：任务遇到需要决策或补充信息才能继续时调用，问题将呈报队长裁决（队长直接拍板续跑，或代问用户）。dispatch 子任务中替代 request_human——后者对 dispatch 子任务不可用。调用后本回合立即结束，不要继续等待或轮询；队长裁决后续跑指令会作为新消息送达。',
        inputSchema: {
          type: 'object',
          properties: {
            title: {
              type: 'string',
              description: '裁决标题（最多 40 字——用作【需裁决】行标题与泳道里程碑呈现；裁决经注入送达队长，不产生唤醒消息）',
            },
            prompt: {
              type: 'string',
              description: '问题全文 + 证据摘要（队长据此拍板或转述给用户）',
            },
            options: {
              type: 'array',
              description: '候选方案（可选，同 request_human 的 options 形状）',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: '选项标识' },
                  label: { type: 'string', description: '选项展示文案' },
                  description: { type: 'string', description: '选项补充说明（可选）' },
                },
                required: ['id', 'label'],
              },
            },
          },
          required: ['title', 'prompt'],
        },
      },
      {
        name: 'submit_task',
        description:
          '当前任务的实现已完成时调用，提交交付说明(summary/files/artifacts)。提交后任务进入待验收状态，由发起方验收；不要宣告『任务已完成』——你没有完成权限，只有提交权限。有未决人工请求（如写授权）时会被拒绝，先处理未决请求。',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: '任务 ID' },
            summary: {
              type: 'string',
              description: '交付说明：做了什么、怎么验证（验收面板主文案）',
            },
            files: {
              type: 'array',
              items: { type: 'string' },
              description: '交付文件路径清单（相对工作空间）',
            },
            artifacts: {
              type: 'array',
              description: '结构化交付物（测试报告 / 关键结论等）',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string', description: '交付物名称' },
                  value: { type: 'string', description: '交付物内容' },
                },
                required: ['label', 'value'],
              },
            },
          },
          required: ['taskId', 'summary'],
        },
      },
      {
        name: 'complete_task',
        description:
          '已废弃别名——等价 submit_task，请改用 submit_task。提交后任务进入待验收状态，由发起方验收；你没有完成权限，只有提交权限。',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: '任务 ID' },
            summary: {
              type: 'string',
              description: '（可选，缺省空）交付说明——请改用 submit_task 携带完整交付',
            },
            files: {
              type: 'array',
              items: { type: 'string' },
              description: '（可选）交付文件路径清单',
            },
            artifacts: {
              type: 'array',
              description: '（可选）结构化交付物',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string', description: '交付物名称' },
                  value: { type: 'string', description: '交付物内容' },
                },
                required: ['label', 'value'],
              },
            },
          },
          required: ['taskId'],
        },
      },
      {
        name: 'fail_task',
        description:
          '把任务标记为失败并写入错误原因（当前 run 一并落 failed）。仅用于技术性失败。执行看板任务时需要人帮助改用 request_human；作为子 agent 拿不定主意用 request_adjudication 呈报主 agent。',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: '任务 ID' },
            reason: { type: 'string', description: '失败原因（中英文皆可）' },
          },
          required: ['taskId', 'reason'],
        },
      },
      {
        name: 'list_tasks',
        description:
          '按过滤条件列任务（默认收窄到当前工作空间——workspaceId 由上下文自动注入；args 中的 workspaceId 会被忽略以防跨 ws 信息泄漏）。可选过滤：status / assigneeAgentId / orderBy / limit。',
        inputSchema: {
          type: 'object',
          properties: {
            workspaceId: {
              type: 'string',
              description: 'workspace ID（自动从上下文注入；勿手动填）',
            },
            status: {
              type: 'string',
              enum: [
                'draft',
                'pending',
                'assigned',
                'in_progress',
                'paused',
                'pending_review',
                'completed',
                'failed',
              ],
              description: '按状态过滤（单值；多值请用 list_tasks 多次调用）',
            },
            assigneeAgentId: { type: 'string', description: '指派 agent ID' },
            groupId: {
              type: 'string',
              description: '按任务分组 ID 过滤（从 list_task_groups 查询真实 ID）',
            },
            orderBy: {
              type: 'string',
              enum: ['priority', 'scheduled_at', 'created_at'],
              description: '排序方式（默认 created_at）',
            },
            limit: { type: 'number', description: '最多返回条数' },
          },
        },
      },
      {
        name: 'list_task_groups',
        description:
          '列出当前工作空间的任务分组（看板泳道列，含 ID / 名称 / 颜色）——注意这是看板分组，不是 hub 工作组（跨节点协作域用 list_workgroups）。create_task 传 groupId 落组前先调用本工具获取真实 ID——组不存在或已归档会被拒绝；仅返回活跃组。',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'list_workgroups',
        description:
          '列出本机加入的 hub 工作组（跨节点协作域：含模式 主从/平行、本机是否组长、各成员节点在线与空间绑定态）。用户要求把任务「派到某工作组/某节点」时：先调用本工具查真实 groupId / nodeId，再 create_task 传 routing。注意与 list_task_groups（看板任务列）是不同域。',
        inputSchema: { type: 'object', properties: {} },
      },
    ];
  }

  getCatalog(): ToolCatalogEntry[] {
    return buildCatalog(this.getDefs(), TASK_CATALOG_META);
  }

  handles(name: string): boolean {
    return (
      name === 'read_task' ||
      name === 'read_task_history' ||
      name === 'read_task_progress' ||
      name === 'list_delegation_targets' ||
      name === 'create_task' ||
      name === 'update_task' ||
      name === 'cancel_task' ||
      name === 'request_human' ||
      name === 'request_adjudication' ||
      name === 'submit_task' ||
      name === 'complete_task' ||
      name === 'fail_task' ||
      name === 'list_tasks' ||
      name === 'list_task_groups' ||
      name === 'list_workgroups'
    );
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    // 任务工具的 workspaceId / creatorUserId 来自 ToolContext；args 同名键一律忽略
    // ——LLM 不可自由填，否则会 FK 违约或跨用户冒名（Bug 1 修复）。
    ctx: ToolContext,
  ): Promise<string> {
    switch (name) {
      case 'list_delegation_targets': {
        return JSON.stringify(listDelegationTargets(ctx.workspaceId, ctx.roomId));
      }
      case 'list_workgroups': {
        return JSON.stringify(await listWorkgroups());
      }
      case 'read_task': {
        const taskId = parseStringArg(args.taskId, 'taskId');
        const result = await readTask(taskId);
        return JSON.stringify(result);
      }
      case 'read_task_history': {
        const taskId = parseStringArg(args.taskId, 'taskId');
        const result = await readTaskHistory(taskId);
        return JSON.stringify(result);
      }
      case 'read_task_progress': {
        const taskId = parseStringArg(args.taskId, 'taskId');
        const result = await readTaskProgress(taskId);
        return JSON.stringify(result);
      }
      case 'create_task': {
        // 入参边界空串归一：LLM 偶发传 assigneeAgentId=''（应为「无目标」）；
        // 若不归一，hasDelegationTarget 旧实现（!= null）会判有目标 → 落 assigned
        // 即时评估放行 → executor validateTarget 校验空 assignee → 转 failed，
        // 而 execute() 返回体仍带 warning 谎称「停留 draft」——双重新话。
        // '' → undefined 后两侧谓词天然一致。
        const input: CreateTaskInput = {
          // 上下文字段强制走 ctx——忽略 args 同名键，拒 LLM 幻觉填值
          workspaceId: ctx.workspaceId,
          // 所在会话（团队会话建的看板任务据此继承团队作用域，2026-12-01 设计 D11）
          sourceSessionId: ctx.roomId || null,
          title: parseStringArg(args.title, 'title'),
          creatorUserId: ctx.creatorUserId,
          description: parseStringArgOptional(args.description, 'description'),
          priority:
            typeof args.priority === 'number' ? args.priority : undefined,
          assigneeAgentId:
            parseStringArgOptional(args.assigneeAgentId, 'assigneeAgentId') || undefined,
          targetTeamId:
            parseStringArgOptional(args.targetTeamId, 'targetTeamId') || undefined,
          targetSessionId:
            parseStringArgOptional(args.targetSessionId, 'targetSessionId') || undefined,
          recurrenceRule: parseStringArgOptional(
            args.recurrenceRule,
            'recurrenceRule',
          ),
          // D8 验收策略：仅收两枚举值，其余视为未传（走推断缺省）
          acceptancePolicy:
            args.acceptancePolicy === 'auto' || args.acceptancePolicy === 'manual'
              ? args.acceptancePolicy
              : undefined,
          scheduledAt: typeof args.scheduledAt === 'number' ? args.scheduledAt : undefined,
          // 分组入参照 assigneeAgentId 的 '' → undefined 归一先例（防空串误判有组）
          groupId: parseStringArgOptional(args.groupId, 'groupId') || undefined,
          // M3.3 依赖列表：字符串数组；异形人话抛错（与 parseStringArg 同反馈风格）
          dependsOn: parseStringArrayArgOptional(args.dependsOn, 'dependsOn'),
          // 1.10.1 跨节点路由：异形人话抛错；mode='local' 引导省略（本机=缺省）
          routing: parseRoutingArg(args.routing),
        };
        // 跨节点互斥（设计 R11）：外派链路不转发循环规则——静默丢弃会让 agent 以为
        // 建成了循环任务。显式拒绝、不建任务（纯读校验先行，排在插件总闸与任何写之前）
        if (input.routing !== undefined && (input.recurrenceRule ?? '').trim().length > 0) {
          throw new Error('跨节点任务不支持循环规则：请去掉 recurrenceRule 或 routing');
        }
        // 插件总闸的入口拒绝（设计 §3.3「任务指派」）：本机指派的目标不可用 → 拒绝、不建任务。
        // 排在入参归一与「跨节点互斥」拒绝（上方：routing 与非空循环规则不能同带）之后、
        // 写库之前——前两步都是纯读校验，零副作用。routing 在场（跨节点执行）时跳过
        // ——任务不在本机执行，本地目标的可用性与它无关；既有的「路由与本机指派互斥」报错
        // （createTaskRouted 首行）因此保持在前、优先（控制器裁定）
        if (input.routing === undefined) {
          assertAssignTargetsAvailable(input.workspaceId, input);
        }
        const result = await createTask(input);
        // 路由分支自带派发去向（dispatched/nodeId）——本机两条 warning 不适用，
        // 也不并入规则回显（跨节点任务不带循环规则，见上方的互斥拒绝）；提前
        // return 在回显求值之前，路由分支的返回里没有 schedule 键
        if (input.routing !== undefined) {
          return JSON.stringify(result);
        }
        // 规则回显（设计 R11）：规则非空才带 schedule——人话摘要 + cron 族接下来 3 次
        // 运行时间（起点 = max(现在, 行上 scheduledAt − 1ms)，见 scheduleEcho；间隔族
        // 从上一轮完成后起算、无法预排，nextRuns 为空数组；无规则时 schedule 为
        // undefined，JSON.stringify 省略该键）
        const schedule = scheduleEcho(result.recurrenceRule, result.scheduledAt);
        // 委派信息闭环 ③：无指派 → TaskRow 顶层附加 warning（形状向后兼容，
        // 有指派时返回纯 TaskRow——现有消费方直接 parse 顶层字段不破坏）。
        // 谓词统一走 starter.hasDelegationTarget——与 createTask 内部落态决策
        // 同义（终审 N1/M6：谓词分叉导致双重新话回归锁）
        if (!hasDelegationTarget(input)) {
          return JSON.stringify({ ...result, schedule, warning: NO_ASSIGNMENT_WARNING });
        }
        // 持久副作用软门禁（spec §5.3）：有指派但本轮无 user 挂靠 → 附 warning，
        // 不阻断（TaskRow 仍顶层返回）。两条 warning 互斥——无指派走上一分支
        // 已带 NO_ASSIGNMENT_WARNING，此处只覆盖「有指派但失挂靠」一种情况。
        if (!hasPendingUserTodos(ctx.streamSessionId)) {
          return JSON.stringify({ ...result, schedule, warning: SIDEEFFECT_UNLINKED_WARNING });
        }
        return JSON.stringify({ ...result, schedule });
      }
      case 'update_task': {
        // 修改已有看板任务（设计 2026-12-24 agent 修改与取消看板任务 §5.1）：
        // 工具层只做入参归一，校验 / 分档 / 落库 / 入队都在主进程入口 agentUpdateTask
        // （runtime 子进程内经 task-op 桥代理主进程；非 fork 环境动态 import 本地入口
        // ——不静态 import 防模块环，同 defaultPorts 先例）
        const taskId = parseStringArg(args.taskId, 'taskId');
        if (args.queue !== undefined && typeof args.queue !== 'boolean') {
          throw new Error('queue 必须是布尔值');
        }
        // taskId / queue 之外的键整包作为 patch 交给主进程入口做白名单与分档
        const { taskId: _t, queue: _q, ...patch } = args;
        const input = {
          taskId,
          workspaceId: ctx.workspaceId,
          roomId: ctx.roomId,
          ...(typeof args.queue === 'boolean' ? { queue: args.queue } : {}),
          patch,
        };
        const result = inRuntimeChild()
          ? await requestUpdateTask(input)
          : await (await import('./agent-task-edit')).agentUpdateTask(input);
        // 未挂靠警示（与 create_task 同款，设计 §5.1）：本轮没有 source=user 待办挂靠时附 warning
        return JSON.stringify(
          !hasPendingUserTodos(ctx.streamSessionId)
            ? { ...result, warning: SIDEEFFECT_UNLINKED_WARNING }
            : result,
        );
      }
      case 'cancel_task': {
        // 取消已有看板任务（设计 2026-12-24 §6「取消」）：取消单点只有在主进程做得到
        // （中止执行流 / 落定在途派发链），runtime 子进程内经桥代理；
        // 非 fork 环境动态 import 本地入口（同 update_task）
        const taskId = parseStringArg(args.taskId, 'taskId');
        const input = { taskId, workspaceId: ctx.workspaceId, roomId: ctx.roomId };
        const result = inRuntimeChild()
          ? await requestCancelTask(input)
          : await (await import('./agent-task-edit')).agentCancelTask(input);
        // 未挂靠警示（与 create_task 同款）：本轮没有 source=user 待办挂靠时附 warning
        return JSON.stringify(
          !hasPendingUserTodos(ctx.streamSessionId)
            ? { ...result, warning: SIDEEFFECT_UNLINKED_WARNING }
            : result,
        );
      }
      case 'request_human': {
        // 服务端角色闸（队长或执行者可调；子 agent 一律拒绝——问题须呈报队长裁决）
        assertMechanismToolAllowed(ctx, 'request_human');
        const kind = args.kind;
        if (kind !== 'question' && kind !== 'manual_action') {
          throw new Error('参数 "kind" 须为 "question"（提问）或 "manual_action"（请人操作系统外的事）');
        }
        const options = parseOptionItemsArg(args.options);
        const steps = parseStepItemsArg(args.steps);
        // 多选标记（2026-11-30 问题卡自由作答）：三处交叉校验保证畸形调用零副作用
        const multiSelect = parseBooleanArgOptional(args.multiSelect, 'multiSelect');
        // 字段与 kind 交叉校验：防 LLM 混用（提问带 steps / 手工操作带选项）落出畸形容
        if (kind === 'question' && steps !== undefined) {
          throw new Error('steps 仅 kind=manual_action 可用——提问候选项请用 options');
        }
        if (kind === 'manual_action' && options !== undefined) {
          throw new Error('options 仅 kind=question 可用——请人执行的步骤请用 steps');
        }
        if (multiSelect !== undefined && kind !== 'question') {
          throw new Error('multiSelect 仅 kind=question 可用——请人执行的步骤请用 steps');
        }
        if (multiSelect === true && options === undefined) {
          throw new Error(
            'multiSelect 需要同时提供 options——没有候选项时人直接写答复，不需要多选标记',
          );
        }
        const deadlineMinutes =
          typeof args.deadlineMinutes === 'number' ? args.deadlineMinutes : undefined;
        // P2 队长代问（spec §5.3）：relatedTaskId 绑链 + contextNote 队长加注——
        // 均为可选透传字段（普通提问缺席，走会话活动任务自动绑定）。
        // 绑卡按被问的任务判：自己的看板任务 / 已停下等决定的任务才绑（子 agent 角色到不了
        // 这里——服务端角色闸已拒绝）
        const relatedTaskId = parseStringArgOptional(args.relatedTaskId, 'relatedTaskId');
        const contextNote = parseStringArgOptional(args.contextNote, 'contextNote');
        const row = requestHumanFromAgent({
          sessionId: ctx.roomId,
          kind,
          title: parseStringArg(args.title, 'title'),
          prompt: parseStringArg(args.prompt, 'prompt'),
          ...(options !== undefined ? { options } : {}),
          ...(steps !== undefined ? { steps } : {}),
          ...(multiSelect !== undefined ? { multiSelect } : {}),
          ...(deadlineMinutes !== undefined ? { deadlineMinutes } : {}),
          ...(relatedTaskId !== undefined ? { relatedTaskId } : {}),
          ...(contextNote !== undefined ? { contextNote } : {}),
          callerInstanceId: ctx.agentInstanceId,
        });
        // {requestId, status:'waiting'} 即可——回合自然收尾，人答复后经
        // 【人工答复】系统消息唤醒继续（工具描述已向 LLM 声明该纪律）
        return JSON.stringify({ requestId: row.id, status: 'waiting' });
      }
      case 'request_adjudication': {
        assertMechanismToolAllowed(ctx, 'request_adjudication');
        const title = parseStringArg(args.title, 'title');
        // ≤40 字约束（spec §5.2）：title 用作【需裁决】行/泳道里程碑标题
        //（裁决经注入送达队长，不产生唤醒消息），超长拒绝
        if (title.length > 40) {
          throw new Error('参数 "title" 超长：裁决标题最多 40 字（用作【需裁决】行标题）');
        }
        const prompt = parseStringArg(args.prompt, 'prompt');
        const options = parseOptionItemsArg(args.options);
        // 非 dispatch 场景误用（runTaskChatLoop 未注入回调——origin=user 任务 /
        // 快速会话 / @ 直答）：人话报错引导 request_human
        if (!ctx.signalAdjudication) {
          if (ctx.mechanismRoles?.has('sub_agent') === true) {
            // 子 agent 回合却没有回调 = 裁决通道已关闭（配额续跑轮，resumeTask 带
            // adjudicationClosed）。工具此时不可见，这里是幻觉调用的兜底说明
            throw new Error(
              '裁决通道已关闭：本链已向队长回报过失败（配额续跑轮不受理裁决）——请直接完成任务，或用 fail_task 说明无法完成的原因',
            );
          }
          throw new Error(
            'request_adjudication 仅在 dispatch 子任务中可用（当前无队长裁决通道）。需要直接询问用户请改用 request_human',
          );
        }
        ctx.signalAdjudication({ title, prompt, ...(options !== undefined ? { options } : {}) });
        return JSON.stringify({
          status: 'round_end_adjudication',
          note: '回合将结束，裁决请求已呈报队长',
        });
      }
      case 'submit_task': {
        assertMechanismToolAllowed(ctx, 'submit_task');
        const taskId = parseStringArg(args.taskId, 'taskId');
        const result = await submitTask(taskId, {
          summary: parseStringArg(args.summary, 'summary'),
          files: parseStringArrayArgOptional(args.files, 'files'),
          artifacts: parseArtifactItemsArg(args.artifacts),
        });
        return JSON.stringify(result);
      }
      case 'complete_task': {
        assertMechanismToolAllowed(ctx, 'complete_task');
        // v2 别名：等价 submit_task（summary 缺省 ''）；schema 保留旧形状兼容存量提示词
        const taskId = parseStringArg(args.taskId, 'taskId');
        const summary = parseStringArgOptional(args.summary, 'summary');
        const result = await completeTask(taskId, {
          ...(summary !== undefined ? { summary } : { summary: '' }),
          files: parseStringArrayArgOptional(args.files, 'files'),
          artifacts: parseArtifactItemsArg(args.artifacts),
        });
        return JSON.stringify(result);
      }
      case 'fail_task': {
        assertMechanismToolAllowed(ctx, 'fail_task');
        const taskId = parseStringArg(args.taskId, 'taskId');
        const reason = parseStringArg(args.reason, 'reason');
        await failTask(taskId, reason);
        // 失败回执信号（设计稿 D12）：仅 dispatch 回合由 runTaskChatLoop 注入——
        // 置位后回合收尾把 task_reply 判为 failed（此前该路径错报 completed）。
        // 只在「被 fail 的任务就是本回合的任务」时置位（设计附录 D 的 T3-R2）：
        // taskId 是模型给的实参，子 agent 对另一条活动任务调 fail_task 时，本链的
        // 回执不得被误报为失败。派发回合的 ctx.taskId 恒为本链任务 id（routeDispatch
        // 构造 TaskConfig 时 taskId 与 dispatchContext.task_id 是同一变量）。
        // 缺省（非 dispatch 场景 / ctx 未带 taskId / 测试直调）不置位，不影响上方落账
        if (taskId === ctx.taskId) ctx.signalTaskFailure?.();
        return JSON.stringify({
          ok: true,
          taskId,
          status: 'failed',
          errorMessage: reason,
        });
      }
      case 'list_tasks': {
        const opts: ListTasksOptions = {
          // 默认收窄到当前工作空间（防 LLM 漏填/跨 ws 信息泄漏）
          workspaceId: ctx.workspaceId,
        };
        if (typeof args.status === 'string') {
          opts.status = args.status as TaskRow['status'];
        }
        if (typeof args.assigneeAgentId === 'string' && args.assigneeAgentId) {
          opts.assigneeAgentId = args.assigneeAgentId;
        }
        if (typeof args.groupId === 'string' && args.groupId) {
          opts.groupId = args.groupId;
        }
        if (
          args.orderBy === 'priority' ||
          args.orderBy === 'scheduled_at' ||
          args.orderBy === 'created_at'
        ) {
          opts.orderBy = args.orderBy;
        }
        if (typeof args.limit === 'number') {
          opts.limit = args.limit;
        }
        const result = await listTasks(opts);
        // 组名 map 预构建（archived:'all' 覆盖归档组引用，防 groupName 断档），
        // 结果逐行附 groupName——LLM 看名字不看裸 ID（spec §8 补信息不给能力）
        const groupNameById = new Map(
          listGroups(ctx.workspaceId, { archived: 'all' }).map((g) => [g.id, g.name]),
        );
        return JSON.stringify(
          result.map((r) => ({
            ...r,
            groupName: r.groupId ? (groupNameById.get(r.groupId) ?? null) : null,
          })),
        );
      }
      case 'list_task_groups': {
        return JSON.stringify(
          listGroups(ctx.workspaceId).map((g) => ({
            id: g.id,
            name: g.name,
            color: g.color,
          })),
        );
      }
      default:
        throw new Error(`未知任务工具: ${name}`);
    }
  }
}
