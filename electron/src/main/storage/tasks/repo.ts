// electron/src/main/storage/tasks/repo.ts
//
// tasks 表 CRUD + 状态机集成。
// 设计要点：
//   - 字段名 camelCase（SQLite 是 snake_case），rowToCamel 做映射
//   - id 默认 `T-<seq>`（短序号）—— 与 #T mention 语法族对齐：
//     唯一权威正则见 conflict-detector.ts 的 `TASK_MENTION_REGEX`，不要在本文件再复刻。
//     若调用方显式传入 id（A7 多段消息需要可预测 id，C 阶段做幂等去重）则透传。
//     旧 randomUUID 时代（pre-P3）的 legacy 行保留原 UUID——unparsed by #T 提及正则但
//     仍可被 getTask 查到，迁移期兼容。
//   - status 默认 'draft'；toolCallsUsed 默认 0
//   - transitionTaskStatus 走 state-machine 校验，非法转换抛错；
//     调度器 / agent runtime 调此方法时可在 extraPatch 里带 startedAt / completedAt /
//     executionSessionId / assigneeAgentId 等副作用字段（updateTask 自动 merge + bump updated_at）
//   - updateTask 实现为「读全行 → 合并 patch → 全字段 UPDATE」——任务字段数适中（30 个），
//     全字段写一次 SQL 比动态拼 SET 子句可读性更高、也无 SQL 注入面。
import { getDb } from '../db';
import { emitPluginEvent } from '../../plugin/event-sources';
import {
  assertTransition,
  type TaskStatus,
} from './state-machine';
// TaskRouting 语义单点在 hub 域（plan 契约区）；task-routing 是零依赖叶子模块，无环
import { parseTaskRouting, serializeTaskRouting, type TaskRouting } from '../../hub/task-routing';
// M3.3 blocked 派生聚合（依赖边 JOIN，纯 SQL 层无环——dependencies-repo 只依赖纯模块）
import { deriveBlockedBy } from './dependencies-repo';
// 任务直查库的打分引擎（统一搜索 spec 2026-12-13 §4.1）：零依赖叶子模块，无环
import { fuzzyFilterRecords, type SearchField } from '../../search/fuzzy-match';

export type { TaskStatus } from './state-machine';

/** 任务来源（D4 账本包，迁移 071）——见 TaskRow.origin 注释。
 *  1.10.0 增 'peer_draft'（平行模式，spec 2026-11-05 §4.2）：平行组草稿委派行——
 *  发送方外派行与接收方承接行共用（方向由 routing.targetNodeId 是否本机判别）；
 *  接收方行带「来自 X」徽标 + 拒收/安排操作，boot 对账与编排簿记语义互斥。 */
export type TaskOrigin = 'user' | 'dispatch' | 'peer_draft';

export interface TaskRow {
  id: string;
  workspaceId: string;
  title: string;
  description: string;
  status: TaskStatus;
  sourceSessionId: string | null;
  sourceMessageId: string | null;
  creatorUserId: string;
  executionSessionId: string | null;
  assigneeAgentId: string | null;
  /** 委派目标三列（v29，互斥：最多一个非空；trigger 强制） */
  targetTeamId: string | null;
  targetSessionId: string | null;
  /** 循环实例链：本行由哪次运行完成后续期生成（自复制实例模型，spec §7） */
  recurrenceParentId: string | null;
  /**
   * 循环链根（2026-11-19 归档聚合）：spawn 时继承（前任 root ?? 前任 id），
   * 恒等于链上第一个实例的 id；NULL = 非循环或链头（链头按 id 自身参与聚合）。
   */
  recurrenceChainRoot: string | null;
  priority: number;
  scheduledAt: number | null;
  recurrenceRule: string | null;
  deadlineAt: number | null;
  // D 阶段占位字段（D 子系统填值）
  queuePosition: number | null;
  runtimeInstanceId: string | null;
  estimatedTokens: number | null;
  actualTokens: number | null;
  toolCallsUsed: number;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  completedAt: number | null;
  /** 生命周期 v2 五列（迁移 081，spec §5.1）：当前执行尝试指针（task_runs.id），NULL=无 run */
  currentRunId: string | null;
  /** 生命周期 v2 五列（迁移 081，spec §5.1）：提交验收时间戳（ms），NULL=未提交 */
  submittedAt: number | null;
  /** 生命周期 v2 五列（迁移 081，spec §5.1）：验收完成时间戳（ms），NULL=未验收 */
  acceptedAt: number | null;
  /** 生命周期 v2 五列（迁移 081，spec §5.1）：委派方向（'in'=承接外派 / 'out'=外派他人），NULL=非委派行 */
  delegationRole: 'in' | 'out' | null;
  /** 生命周期 v2 五列（迁移 081，spec §5.1）：验收免人工自动通过（dispatch 簿记行回填为 true） */
  autoAccept: boolean;
  /** 看板分组（task_groups.id，G-<seq>），NULL=未分组（看板重构 spec §2，迁移 047） */
  groupId: string | null;
  /** 顶置时间戳（ms），NULL=未顶置；看板列内排序键（迁移 050，boardPosition 退役） */
  pinnedAt: number | null;
  /** 归档时间戳（ms），NULL=活跃；listTasks 默认排除归档行 */
  archivedAt: number | null;
  /**
   * 执行路由三选（M2.1 迁移 069，RM-M21-2）：routing_json 列解析形态；
   * NULL（旧行/未指定创建）读侧兜底 {mode:'local'}——语义单点在 hub/task-routing.ts。
   */
  routing: TaskRouting;
  /**
   * routing_json 列原始值（2026-11-04 配额续跑计数等非 hub 附加键的载体）。
   * routing（解析形态）只承载 hub 路由语义；本字段保留列原文供附加键读写——
   * rowToCamel 恒填充；手写 TaskRow 字面量可省略（可选，同 blocked? 先例）。
   * updateTask 未显式写 routing/routingJson 时原样保留列值（见其注释）。
   */
  routingJson?: string | null;
  /** hub 委派 id 关联（M2.1 迁移 069；T8 提交链回写 / T9 delegation-sync 消费，本列只落不派生） */
  delegationId: string | null;
  /**
   * 任务来源（D4 账本包，迁移 071）：'user'=用户/系统创建；'dispatch'=编排子任务
   * 簿记行（dispatchRegistry 单向投影——executor 并发槽排除、只读守卫、启动对账消费；
   * 看板侧自派发链摘出任务看板 P3 起按来源过滤，不再渲染派发链）。
   */
  origin: TaskOrigin;
  /**
   * 父任务 id（M3.3 迁移 070，任务层级链——区别于循环实例链 recurrenceParentId）。
   * 写路径校验存在 + 链无环（task/dependency-graph.ts 合并图环检测）。
   */
  parentTaskId: string | null;
  /**
   * M3.3 blocked 派生态（非第 10 状态）：存在未完成直接依赖时 true。
   * 读路径派生填充（getTask / listTasks 聚合，不落列）；未填充时 undefined，
   * 消费方按 falsy 处理等同未阻塞。
   */
  blocked?: boolean;
  /** M3.3：未完成直接依赖的 id 列表（blocked=true 时非空）；与 blocked 同源派生，只读 */
  blockedBy?: string[];
}

// better-sqlite3 返回行是 snake_case 列名直出。
type SqlRow = {
  origin: string;
  id: string;
  workspace_id: string;
  title: string;
  description: string;
  status: string;
  source_session_id: string | null;
  source_message_id: string | null;
  creator_user_id: string;
  execution_session_id: string | null;
  assignee_agent_id: string | null;
  target_team_id: string | null;
  target_session_id: string | null;
  recurrence_parent_id: string | null;
  priority: number;
  scheduled_at: number | null;
  recurrence_rule: string | null;
  deadline_at: number | null;
  queue_position: number | null;
  runtime_instance_id: string | null;
  estimated_tokens: number | null;
  actual_tokens: number | null;
  tool_calls_used: number;
  error_message: string | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  completed_at: number | null;
  current_run_id: string | null;
  submitted_at: number | null;
  accepted_at: number | null;
  delegation_role: string | null;
  auto_accept: number;
  group_id: string | null;
  pinned_at: number | null;
  archived_at: number | null;
  routing_json: string | null;
  delegation_id: string | null;
  parent_task_id: string | null;
  recurrence_chain_root: string | null;
};

function rowToCamel(r: SqlRow): TaskRow {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    title: r.title,
    description: r.description,
    status: r.status as TaskStatus,
    sourceSessionId: r.source_session_id,
    sourceMessageId: r.source_message_id,
    creatorUserId: r.creator_user_id,
    executionSessionId: r.execution_session_id,
    assigneeAgentId: r.assignee_agent_id,
    targetTeamId: r.target_team_id,
    targetSessionId: r.target_session_id,
    recurrenceParentId: r.recurrence_parent_id,
    priority: r.priority,
    scheduledAt: r.scheduled_at,
    recurrenceRule: r.recurrence_rule,
    deadlineAt: r.deadline_at,
    queuePosition: r.queue_position,
    runtimeInstanceId: r.runtime_instance_id,
    estimatedTokens: r.estimated_tokens,
    actualTokens: r.actual_tokens,
    toolCallsUsed: r.tool_calls_used,
    errorMessage: r.error_message,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    startedAt: r.started_at,
    completedAt: r.completed_at,
    currentRunId: r.current_run_id,
    submittedAt: r.submitted_at,
    acceptedAt: r.accepted_at,
    delegationRole: r.delegation_role === 'in' || r.delegation_role === 'out' ? r.delegation_role : null,
    autoAccept: r.auto_accept === 1,
    groupId: r.group_id,
    pinnedAt: r.pinned_at,
    archivedAt: r.archived_at,
    origin: r.origin === 'dispatch' ? 'dispatch' : r.origin === 'peer_draft' ? 'peer_draft' : 'user',
    routing: parseTaskRouting(r.routing_json),
    routingJson: r.routing_json,
    delegationId: r.delegation_id,
    parentTaskId: r.parent_task_id,
    recurrenceChainRoot: r.recurrence_chain_root,
  };
}

/**
 * 生成下一个 `T-<seq>` 任务 id。
 *
 * seq = max(已有 T-<n> 的 n) + 1，零填充到 ≥3 位（T-001 … T-999，T-1000+ 自然增长）。
 * 跳过非 `T-` 前缀的行（legacy UUID 等）——通过 `^T-(\d+)$` 严格匹配。
 * 显式传入 id 时不走本函数（insertTask 短路）。
 *
 * M3.3 导出：relations 写路径在事务内先定 id（环检测图需要节点名），
 * 再带显式 id 走 insertTask——同连接事务内无 TOCTOU。
 */
export function nextTaskId(db: ReturnType<typeof getDb>): string {
  const rows = db
    .prepare("SELECT id FROM tasks WHERE id LIKE 'T-%'")
    .all() as Array<{ id: string }>;
  let max = 0;
  for (const r of rows) {
    const m = /^T-(\d+)$/.exec(r.id);
    if (m && m[1]) {
      const n = parseInt(m[1], 10);
      if (n > max) max = n;
    }
  }
  const next = max + 1;
  // 至少 3 位零填充；超过 999 后自然增长（不再前导 0）
  const padded = next < 1000 ? String(next).padStart(3, '0') : String(next);
  return `T-${padded}`;
}

/**
 * 插入一条 task 行。
 *
 * 必填：workspaceId / title / creatorUserId。
 * 可选：description（默认 ''）、除 id（默认 `T-<seq>`）/ status（默认 'draft'）外的所有字段。
 * toolCallsUsed 默认 0；其他可空字段默认 null。
 *
 * 注意：brief 给的签名 `Omit<TaskRow, 'id'|'createdAt'|'updatedAt'|'status'|'toolCallsUsed'>`
 * 要求 description 必填，但 v19 schema 是 `description TEXT NOT NULL DEFAULT ''`，
 * 实际调用方（包括本 task 的测试和未来 B/C 阶段调度器）通常只传标题不写描述。
 * 这里放宽 description 为可选，函数体用 `?? ''` 兜底，对齐 messages repo 模式。
 *
 * id 自动编号（默认路径）：
 *   - 扫描已有 T-<seq> 行，取最大序号 +1
 *   - 至少 3 位零填充（T-001 … T-999），超出后自然增长为 T-1000、T-1001…
 *   - 跳过非 T- 前缀的 legacy 行（如老库的 randomUUID）——seq 计算只看 /^T-\d+$/
 *   - better-sqlite3 同步单连接，无并发场景下不会 TOCTOU；如未来需高并发，
 *     改用独立的 seq 表 + INSERT 触发器分配（届时再迁移）
 */
export function insertTask(
  input: Pick<TaskRow, 'workspaceId' | 'title' | 'creatorUserId'> &
    Partial<Omit<TaskRow, 'workspaceId' | 'title' | 'creatorUserId' | 'toolCallsUsed'>>,
): TaskRow {
  const db = getDb();
  const id = input.id ?? nextTaskId(db);
  const now = Date.now();
  const status = input.status ?? 'draft';
  const description = input.description ?? '';
  const priority = input.priority ?? 0;
  db.prepare(
    `INSERT INTO tasks (
      id, workspace_id, title, description, status,
      source_session_id, source_message_id, creator_user_id,
      execution_session_id, assignee_agent_id,
      target_team_id, target_session_id, recurrence_parent_id,
      priority, scheduled_at, recurrence_rule, deadline_at,
      queue_position, runtime_instance_id, estimated_tokens, actual_tokens, tool_calls_used, error_message,
      created_at, updated_at, started_at, completed_at,
      group_id, pinned_at, archived_at, routing_json, delegation_id, parent_task_id, origin,
      auto_accept, recurrence_chain_root
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.workspaceId,
    input.title,
    description,
    status,
    input.sourceSessionId,
    input.sourceMessageId,
    input.creatorUserId,
    input.executionSessionId,
    input.assigneeAgentId,
    input.targetTeamId,
    input.targetSessionId,
    input.recurrenceParentId,
    priority,
    input.scheduledAt,
    input.recurrenceRule,
    input.deadlineAt,
    input.queuePosition,
    input.runtimeInstanceId,
    input.estimatedTokens,
    input.actualTokens,
    0,
    input.errorMessage,
    now,
    now,
    input.startedAt,
    input.completedAt,
    input.groupId ?? null,
    input.pinnedAt ?? null,
    input.archivedAt ?? null,
    input.routing !== undefined ? serializeTaskRouting(input.routing) : null,
    input.delegationId ?? null,
    input.parentTaskId ?? null,
    input.origin ?? 'user',
    input.autoAccept === true ? 1 : 0,
    input.recurrenceChainRoot ?? null,
  );
  emitPluginEvent('taskCreated', { id, workspaceId: input.workspaceId, title: input.title, status });
  return getTask(id)!;
}

/**
 * 部分更新 task 字段。
 *
 * 不允许改 id / createdAt；其他字段（status / 时间戳 / assignee 等）都可 patch。
 * status 字段独立校验：直接 patch 'status' 可绕过状态机——调用方需明确自己在做什么
 * （如调度器把 pending → assigned 是合法但跨多个 patch）。正常路径请用 transitionTaskStatus。
 *
 * 实现为读全行 → 合并 patch → 全字段 UPDATE：任务 30 列全字段写一次 SQL，可读性高于
 * 动态拼 SET 子句。updatedAt 自动 bump 到 now()。
 */
export function updateTask(id: string, patch: Partial<Omit<TaskRow, 'id' | 'createdAt'>>): void {
  const db = getDb();
  const current = getTask(id);
  if (!current) throw new Error(`task ${id} 不存在`);
  const next: TaskRow = { ...current, ...patch, updatedAt: Date.now() };
  // routing_json 写值三分支：显式 patch.routing（canonical 序列化——hub 契约写侧，
  // 未知键剥除）> 显式 patch.routingJson（原样透传——配额续跑计数等附加键信封的
  // 写侧）> 都未触碰（保留列原值——原实现无条件 canonical 重序列化，会把
  // routing_json 上的非 hub 附加键静默剥除，破坏 quotaRetryCount 等嵌套状态）
  const routingJsonWrite =
    patch.routing !== undefined ? serializeTaskRouting(next.routing) : (next.routingJson ?? null);
  db.prepare(
    `UPDATE tasks SET
      workspace_id=?, title=?, description=?, status=?,
      source_session_id=?, source_message_id=?, creator_user_id=?,
      execution_session_id=?, assignee_agent_id=?,
      target_team_id=?, target_session_id=?, recurrence_parent_id=?,
      priority=?, scheduled_at=?, recurrence_rule=?, deadline_at=?,
      queue_position=?, runtime_instance_id=?, estimated_tokens=?, actual_tokens=?, tool_calls_used=?, error_message=?,
      group_id=?, pinned_at=?, archived_at=?,
      updated_at=?, started_at=?, completed_at=?,
      current_run_id=?, submitted_at=?, accepted_at=?, delegation_role=?, auto_accept=?,
      routing_json=?, delegation_id=?, parent_task_id=?, origin=?
    WHERE id=?`,
  ).run(
    next.workspaceId,
    next.title,
    next.description,
    next.status,
    next.sourceSessionId,
    next.sourceMessageId,
    next.creatorUserId,
    next.executionSessionId,
    next.assigneeAgentId,
    next.targetTeamId,
    next.targetSessionId,
    next.recurrenceParentId,
    next.priority,
    next.scheduledAt,
    next.recurrenceRule,
    next.deadlineAt,
    next.queuePosition,
    next.runtimeInstanceId,
    next.estimatedTokens,
    next.actualTokens,
    next.toolCallsUsed,
    next.errorMessage,
    next.groupId,
    next.pinnedAt,
    next.archivedAt,
    next.updatedAt,
    next.startedAt,
    next.completedAt,
    next.currentRunId,
    next.submittedAt,
    next.acceptedAt,
    next.delegationRole,
    next.autoAccept ? 1 : 0,
    routingJsonWrite,
    next.delegationId,
    next.parentTaskId,
    next.origin,
    id,
  );
}

/**
 * 看板顶置开关（迁移 050）：pin 写当前时间（排序键 = pin 时间倒序，最近
 * pin 的最顶）；unpin 写 NULL。幂等——重复 pin 刷新时间戳（语义：重新顶置
 * 压顶），重复 unpin 无害。
 */
export function setTaskPinned(id: string, pinned: boolean): TaskRow {
  updateTask(id, { pinnedAt: pinned ? Date.now() : null });
  return getTask(id)!;
}

/**
 * 状态机驱动的状态转换。
 *
 * 读当前行 → 状态机断言合法 → updateTask 合并 extraPatch + 新 status。
 * extraPatch 用于传递副作用字段：
 *   - in_progress：executionSessionId / startedAt / assigneeAgentId
 *   - completed / failed：completedAt / errorMessage
 *   - paused：errorMessage（可选，记录 preempt 原因）
 *
 * 非法转换抛 Error（含 from/to 信息）。返回更新后的 TaskRow。
 */

/** 终态映射（completed/failed/cancelled → taskCompleted，其余不重复发） */
function taskCompletedStatus(to: string): PluginHookEventLite {
  return to === 'completed' || to === 'failed' || to === 'cancelled'
    ? 'taskCompleted'
    : 'taskStatusChanged';
}
type PluginHookEventLite = 'taskCompleted' | 'taskStatusChanged';

/** transitionTaskStatus 可选项（第四参；缺省零变化——现有调用点无需改动） */
export interface TransitionTaskStatusOpts {
  /**
   * 是否发插件事件（缺省 true）。false 仅供派发链落定的中间步（任务行 →
   * submitted）：设计稿 2026-11-29-dispatch-chain-off-task-board §3 反目标
   * 「任何观察者（事件流、行快照、界面）看得到派发链处于 submitted」——
   * 提交即验收在同一事务内走完，submitted 只存在于事务内部，事件流不得
   * 广播这个随事务提交即消失的中间态（最终步 → completed 照常发）。
   */
  emitPluginEvents?: boolean;
}

export function transitionTaskStatus(
  id: string,
  to: TaskStatus,
  extraPatch?: Partial<TaskRow>,
  opts?: TransitionTaskStatusOpts,
): TaskRow {
  const current = getTask(id);
  if (!current) throw new Error(`task ${id} 不存在`);
  assertTransition(current.status, to);
  updateTask(id, { ...extraPatch, status: to });
  if (opts?.emitPluginEvents !== false) {
    emitPluginEvent('taskStatusChanged', { id, status: to });
    emitPluginEvent(taskCompletedStatus(to), { id, status: to });
  }
  return getTask(id)!;
}

export function getTask(id: string): TaskRow | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as SqlRow | undefined;
  if (!row) return null;
  // M3.3：blocked/blockedBy 派生态读路径单点（不落列）——四派发闸 / renderer 角标同源
  const blockedBy = deriveBlockedBy([id]).get(id) ?? [];
  return { ...rowToCamel(row), blocked: blockedBy.length > 0, blockedBy };
}

/**
 * 按执行会话反查最近一条外派任务（delegation_role='out'）的 delegationId / 标题——
 * 远端会话定位（对端 view.sessions 补查时按 delegationId 精确匹配、标题兜底）。
 * 没有命中的外派任务 → null。
 */
export function taskOfSession(
  sessionId: string,
): { delegationId: string | null; title: string } | null {
  const row = getDb()
    .prepare(
      `SELECT delegation_id, title FROM tasks
        WHERE execution_session_id = ? AND delegation_role = 'out'
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1`,
    )
    .get(sessionId) as { delegation_id: string | null; title: string } | undefined;
  if (!row) return null;
  return { delegationId: row.delegation_id, title: row.title };
}

/**
 * 按 hub 委派 id 反查外派任务（delegation_role='out'）的执行会话 id——远端会话的进度拍
 * 定位用：hub 的 `task.progress` 事件里 taskId 是**委派 id**，不是本地任务 id（T-xxx）；
 * 此前只按本地任务 id 查，恒 null（验收缺陷 D1，2026-12-27）。只认已建跟踪会话的行
 * （execution_session_id 非空），多条取最近一条；没有 → null。
 *
 * 判向口径与 taskOfSession / backfillRemoteBindings 一致（delegation_role='out'）：绑定行
 * 只给外派任务的跟踪会话建，承接行（'in'）与平行草稿接收行同委派 id 也不算。
 */
export function executionSessionOfDelegation(delegationId: string): string | null {
  const row = getDb()
    .prepare(
      `SELECT execution_session_id FROM tasks
         WHERE delegation_id = ? AND delegation_role = 'out'
           AND execution_session_id IS NOT NULL AND execution_session_id <> ''
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
    )
    .get(delegationId) as { execution_session_id: string } | undefined;
  return row?.execution_session_id ?? null;
}

/**
 * 多维过滤 + 排序的任务列表。
 *
 * 过滤：workspaceId / status（单个或数组）/ assigneeAgentId / executionSessionId / sourceSessionId /
 *       sourceMessageIds（集合，空数组跳过）/
 *       archived（三态，默认 'exclude' 排除归档行）/ groupId（组过滤，null=只查未分组）。
 * 排序：priority（高优先 + created_at 升序兜底）/ scheduled_at（升序，NULLS LAST + created_at 兜底）/
 *       created_at（默认升序）/ created_at_desc（降序，配合 limit 截断保留最新 N 条——任务看板
 *       「终态历史靠 limit 500 截断」语义要求最新优先，spec §8.1）。
 * limit：限制返回行数（无 LIMIT 时全返回）。
 */
export function listTasks(opts: {
  workspaceId?: string;
  status?: TaskStatus | TaskStatus[];
  assigneeAgentId?: string;
  executionSessionId?: string;
  sourceSessionId?: string;
  /** 按 source_message_id 集合过滤（会话任务联动 G3：撤回时命中受影响任务）；空数组跳过条件 */
  sourceMessageIds?: string[];
  /** 归档三态：'exclude'（默认）只回活跃行；'only' 只回归档行；'all' 全回 */
  archived?: 'exclude' | 'only' | 'all';
  /** 看板分组过滤；null = 只查未分组（group_id IS NULL） */
  groupId?: string | null;
  /** D4（Oracle MUST FIX 1）：排除指定来源行——dispatch 簿记行不是「会话在途任务」/ 恢复候选 */
  excludeOrigin?: string;
  /** 按来源集合过滤（2026-11-12 看板治理：来源多选下拉）；空数组/缺省=不过滤 */
  origin?: TaskOrigin[];
  orderBy?: 'priority' | 'scheduled_at' | 'created_at' | 'created_at_desc';
  limit?: number;
}): TaskRow[] {
  const db = getDb();
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.workspaceId) {
    where.push('workspace_id = ?');
    params.push(opts.workspaceId);
  }
  if (opts.status) {
    if (Array.isArray(opts.status)) {
      const placeholders = opts.status.map(() => '?').join(',');
      where.push(`status IN (${placeholders})`);
      params.push(...opts.status);
    } else {
      where.push('status = ?');
      params.push(opts.status);
    }
  }
  if (opts.assigneeAgentId) {
    where.push('assignee_agent_id = ?');
    params.push(opts.assigneeAgentId);
  }
  if (opts.executionSessionId) {
    where.push('execution_session_id = ?');
    params.push(opts.executionSessionId);
  }
  if (opts.sourceSessionId) {
    where.push('source_session_id = ?');
    params.push(opts.sourceSessionId);
  }
  if (opts.sourceMessageIds !== undefined && opts.sourceMessageIds.length > 0) {
    const placeholders = opts.sourceMessageIds.map(() => '?').join(',');
    where.push(`source_message_id IN (${placeholders})`);
    params.push(...opts.sourceMessageIds);
  }
  if (opts.excludeOrigin !== undefined) {
    where.push('origin <> ?');
    params.push(opts.excludeOrigin);
  }
  if (opts.origin !== undefined && opts.origin.length > 0) {
    const originPlaceholders = opts.origin.map(() => '?').join(',');
    where.push(`origin IN (${originPlaceholders})`);
    params.push(...opts.origin);
  }
  const archivedMode = opts.archived ?? 'exclude';
  if (archivedMode === 'exclude') where.push('archived_at IS NULL');
  else if (archivedMode === 'only') where.push('archived_at IS NOT NULL');
  if (opts.groupId !== undefined) {
    if (opts.groupId === null) where.push('group_id IS NULL');
    else {
      where.push('group_id = ?');
      params.push(opts.groupId);
    }
  }
  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const orderClause =
    opts.orderBy === 'priority'
      ? 'ORDER BY priority DESC, created_at ASC'
      : opts.orderBy === 'scheduled_at'
        ? 'ORDER BY scheduled_at ASC, created_at ASC'
        : opts.orderBy === 'created_at_desc'
          ? 'ORDER BY created_at DESC'
          : 'ORDER BY created_at ASC';
  // LIMIT 走占位符参数（opts.limit 来自 IPC 边界，不做字符串拼接防注入）
  let limitClause = '';
  if (typeof opts.limit === 'number' && opts.limit > 0) {
    limitClause = 'LIMIT ?';
    params.push(Math.floor(opts.limit));
  }
  const rows = db
    .prepare(`SELECT * FROM tasks ${whereClause} ${orderClause} ${limitClause}`)
    .all(...params) as SqlRow[];
  // M3.3：blocked/blockedBy 批量派生（一次 JOIN 覆盖整页，避免逐行点查）；
  // 语义与 getTask 单点派生同源（dependencies-repo.deriveBlockedBy）
  const camelRows = rows.map(rowToCamel);
  if (camelRows.length === 0) return camelRows;
  const blockedMap = deriveBlockedBy(camelRows.map((r) => r.id));
  return camelRows.map((r) => {
    const blockedBy = blockedMap.get(r.id) ?? [];
    return { ...r, blocked: blockedBy.length > 0, blockedBy };
  });
}

// ── 任务直查库（统一搜索 spec 2026-12-13 §4.3）─────────────────────────────────
//
// `#` 引用菜单与输入框上方「任务」按钮的检索数据源（IPC：task:search）。与 listTasks
// 的三点区别：
//   1. 只查轻量列（不 SELECT * 带出 routing_json 等大列），不派生 blocked / blockedBy
//      （无依赖表 JOIN）——菜单每敲一字查一次，读与回传都只带菜单用得到的字段；
//   2. 不受「最新 500 条」窗口限制——关键词在工作空间全部任务上打分，老任务搜得到
//      （反目标：全量打分完成前不按遍历序 / 创建时间早停截断）；
//   3. totalMatched 恒为过滤后的真实命中总数，items 是排序后的前 limit 条。

/** 任务检索入参（与 renderer/src/ipc/types.d.ts 的 TaskSearchOpts 镜像对齐，由 task-search 测试编译期锁死） */
export interface TaskSearchOpts {
  /** 工作空间 id（必填：非空字符串） */
  workspaceId: string;
  /** 检索词：按空白切词、词间无序 AND；空 / 纯空白 = 不按关键词过滤 */
  query: string;
  /** 状态集合过滤；缺省 / 空数组 = 不过滤 */
  statuses?: TaskStatus[];
  /**
   * 来源集合过滤；缺省 / 空数组 = 不过滤（**会带出 dispatch 派发链**——
   * `#` 引用菜单必须显式传 ['user', 'peer_draft']，见设计 §1.3 非目标）
   */
  origins?: TaskOrigin[];
  /** 归档三态：'exclude'（默认）只回活跃行；'only' 只回归档行；'all' 全回 */
  archived?: 'exclude' | 'only' | 'all';
  /** 返回条数上限：缺省 50，钳制 [1, 200]（非数字 / 非有限数按缺省） */
  limit?: number;
}

/** 任务检索命中项（轻量：description 只参与打分，不回传） */
export interface TaskSearchHit {
  id: string;
  title: string;
  status: TaskStatus;
  createdAt: number;
  groupId: string | null;
}

/** 任务检索返回：items 为排序后的前 limit 条，totalMatched 为过滤后的真实命中总数 */
export interface TaskSearchResponse {
  items: TaskSearchHit[];
  totalMatched: number;
}

/** searchTasks 缺省返回条数 */
export const TASK_SEARCH_DEFAULT_LIMIT = 50;
/** searchTasks 单次返回条数上限 */
export const TASK_SEARCH_MAX_LIMIT = 200;

const TASK_SEARCH_ARCHIVED_DEFAULT = 'exclude';

/** 任务状态全集——`Record<TaskStatus, true>`：联合新增成员而漏改此处时编译期报错（防两处漂移） */
const TASK_SEARCH_ALL_STATUSES: Record<TaskStatus, true> = {
  draft: true,
  pending: true,
  assigned: true,
  session_queued: true,
  in_progress: true,
  waiting_human: true,
  submitted: true,
  paused: true,
  completed: true,
  failed: true,
  cancelled: true,
};

/** 任务来源全集（同上：`Record<TaskOrigin, true>`，联合新增成员漏改即编译期报错） */
const TASK_SEARCH_ALL_ORIGINS: Record<TaskOrigin, true> = {
  user: true,
  dispatch: true,
  peer_draft: true,
};

const TASK_SEARCH_STATUS_SET: ReadonlySet<string> = new Set(Object.keys(TASK_SEARCH_ALL_STATUSES));
const TASK_SEARCH_ORIGIN_SET: ReadonlySet<string> = new Set(Object.keys(TASK_SEARCH_ALL_ORIGINS));

/**
 * 规整 limit：有限数字取 floor 后钳制 [1, 200]；缺省 / 非数字 / NaN / Infinity
 * 一律回落缺省 50（与 session-tools 的 list 上限同口径——非法输入不当「不截断」）
 */
function normalizeTaskSearchLimit(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return TASK_SEARCH_DEFAULT_LIMIT;
  return Math.min(TASK_SEARCH_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

function isTaskSearchArchived(value: unknown): value is 'exclude' | 'only' | 'all' {
  return value === 'exclude' || value === 'only' || value === 'all';
}

/** 枚举数组字段验证：缺省 / null = 不过滤（undefined）；非数组或含非法值 → 人话拒绝（不静默放宽过滤） */
function validateEnumArray<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
  field: string,
  label: string,
): T[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`搜索任务的 ${field} 必须是${label}数组`);
  }
  for (const item of value) {
    if (typeof item !== 'string' || !allowed.has(item)) {
      throw new Error(`搜索任务的 ${field} 含非法${label}`);
    }
  }
  return value as T[];
}

/**
 * 任务检索入参整体验证（IPC 边界与 searchTasks 共用的单点）：返回规范形态，异形人话抛错。
 *   - workspaceId：非空字符串（纯空白视为缺失）；
 *   - query：字符串；缺省 / null 视为空查询（等价 ''），其余非字符串拒绝；
 *   - statuses / origins：合法枚举数组（空数组 = 不过滤）；archived：三态之一；
 *   - limit：见 normalizeTaskSearchLimit。
 * 过滤字段宁可拒绝也不静默放宽——「非法值当作不过滤」会把调用方本想滤掉的行放出来。
 */
export function validateTaskSearchOpts(input: unknown): TaskSearchOpts {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('搜索任务需要入参对象（{ workspaceId, query, ... }）');
  }
  const rec = input as Record<string, unknown>;
  const workspaceId = rec.workspaceId;
  if (typeof workspaceId !== 'string' || workspaceId.trim() === '') {
    throw new Error('搜索任务需要 workspaceId（非空字符串）');
  }
  const rawQuery = rec.query;
  if (rawQuery !== undefined && rawQuery !== null && typeof rawQuery !== 'string') {
    throw new Error('搜索任务的 query 必须是字符串');
  }
  const archived = rec.archived ?? TASK_SEARCH_ARCHIVED_DEFAULT;
  if (!isTaskSearchArchived(archived)) {
    throw new Error("搜索任务的 archived 只能是 'exclude' / 'only' / 'all'");
  }
  return {
    workspaceId,
    query: typeof rawQuery === 'string' ? rawQuery : '',
    statuses: validateEnumArray(rec.statuses, TASK_SEARCH_STATUS_SET, 'statuses', '任务状态'),
    origins: validateEnumArray(rec.origins, TASK_SEARCH_ORIGIN_SET, 'origins', '任务来源'),
    archived,
    limit: normalizeTaskSearchLimit(rec.limit),
  };
}

/** searchTasks 的 SQL 行：只取打分与返回所需的 6 个轻量列（description 只参与打分，不回传） */
interface TaskSearchSqlRow {
  id: string;
  title: string;
  description: string;
  status: string;
  created_at: number;
  group_id: string | null;
}

/** 打分字段：id 3.0 / 标题 2.0 走跳字模糊；描述 1.0 只认连续子串（防长描述跳字噪音误报） */
function taskSearchFields(row: TaskSearchSqlRow): SearchField[] {
  return [
    { text: row.id, weight: 3, mode: 'fuzzy' },
    { text: row.title, weight: 2, mode: 'fuzzy' },
    { text: row.description, weight: 1, mode: 'substring' },
  ];
}

function toTaskSearchHit(row: TaskSearchSqlRow): TaskSearchHit {
  return {
    id: row.id,
    title: row.title,
    status: row.status as TaskStatus,
    createdAt: row.created_at,
    groupId: row.group_id,
  };
}

/**
 * 任务直查库：按 id / 标题（跳字模糊）与描述（连续子串）检索，全量打分后取前 limit 条。
 *
 * 过滤：workspaceId（必填）/ statuses / origins（集合，空数组跳过条件）/
 *       archived（三态，默认 'exclude' 排除归档行）——先过滤后打分，totalMatched 是过滤后的真实命中数。
 * 排序：得分 DESC → createdAt DESC（再平手按入库先后倒序）。平手次序只由 SQL 的
 *       ORDER BY 建立一处——打分引擎在得分相同时保留输入序，不需要再传 tieBreak。
 * 空 / 纯空白查询：全部命中，等价「按 createdAt DESC 取前 limit 条」。
 * SQL 只取 6 个轻量列且不设 LIMIT——全量打分与 totalMatched 都要看到过滤后的全部行。
 */
export function searchTasks(opts: TaskSearchOpts): TaskSearchResponse {
  const norm = validateTaskSearchOpts(opts);
  const db = getDb();
  const where: string[] = ['workspace_id = ?'];
  const params: unknown[] = [norm.workspaceId];
  if (norm.statuses !== undefined && norm.statuses.length > 0) {
    where.push(`status IN (${norm.statuses.map(() => '?').join(',')})`);
    params.push(...norm.statuses);
  }
  if (norm.origins !== undefined && norm.origins.length > 0) {
    where.push(`origin IN (${norm.origins.map(() => '?').join(',')})`);
    params.push(...norm.origins);
  }
  if (norm.archived === 'exclude') where.push('archived_at IS NULL');
  else if (norm.archived === 'only') where.push('archived_at IS NOT NULL');

  const rows = db
    .prepare(
      `SELECT id, title, description, status, created_at, group_id
       FROM tasks WHERE ${where.join(' AND ')}
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(...params) as TaskSearchSqlRow[];

  const { items, totalMatched } = fuzzyFilterRecords(rows, norm.query, taskSearchFields, {
    limit: norm.limit,
  });
  return { items: items.map(toTaskSearchHit), totalMatched };
}

/**
 * 归档区循环链聚合（2026-11-19 归档聚合 spec）：按链根 GROUP BY 已归档的
 * 循环实例——根行（recurrence_chain_root NULL）按自身 id 归组；只返回
 * 真实存在链的组（至少一行带链根），孤立归档任务（手动归档的一次性任务）
 * 不进聚合、走归档面板平铺行。次数/最近完成 SQL 直出（不受平铺 list 的
 * limit 截断影响）；标题取组内最新实例（循环中途改名以最新为准）。
 */
export interface RecurrenceArchiveGroup {
  chainRoot: string;
  title: string;
  instanceCount: number;
  latestCompletedAt: number | null;
}

export function listRecurrenceArchiveGroups(workspaceId: string): RecurrenceArchiveGroup[] {
  const rows = getDb()
    .prepare(
      `SELECT COALESCE(t.recurrence_chain_root, t.id) AS chain_root,
              (SELECT t2.title FROM tasks t2
                WHERE COALESCE(t2.recurrence_chain_root, t2.id) = COALESCE(t.recurrence_chain_root, t.id)
                  AND t2.archived_at IS NOT NULL
                ORDER BY t2.created_at DESC, t2.rowid DESC LIMIT 1) AS title,
              COUNT(*) AS instance_count,
              MAX(t.completed_at) AS latest_completed_at
       FROM tasks t
       WHERE t.workspace_id = ? AND t.archived_at IS NOT NULL
         AND COALESCE(t.recurrence_chain_root, t.id) IN (
           SELECT recurrence_chain_root FROM tasks
           WHERE workspace_id = ? AND recurrence_chain_root IS NOT NULL AND archived_at IS NOT NULL
         )
       GROUP BY chain_root
       ORDER BY latest_completed_at DESC`,
    )
    .all(workspaceId, workspaceId) as Array<{
      chain_root: string;
      title: string;
      instance_count: number;
      latest_completed_at: number | null;
    }>;
  return rows.map((r) => ({
    chainRoot: r.chain_root,
    title: r.title,
    instanceCount: r.instance_count,
    latestCompletedAt: r.latest_completed_at,
  }));
}

/**
 * 只读跟踪会话判定（P2 S6 服务端闸，spec 2026-11-13 §8.5）：会话是某
 * delegation_role='out' 且非终态任务的 execution_session_id → true。
 * 终态集合与 session-ops getSessionsForWorkspace 的 SessionSummary 派生同源
 * （completed/failed/cancelled）——任务完结后跟踪会话随 renderer readOnly
 * 一并解锁，服务端闸不得比 UI 更严。
 */
export function hasActiveOutboundTask(sessionId: string): boolean {
  const row = getDb()
    .prepare(
      `SELECT 1 FROM tasks
       WHERE execution_session_id = ? AND delegation_role = 'out'
         AND status NOT IN ('completed', 'failed', 'cancelled')
       LIMIT 1`,
    )
    .get(sessionId);
  return row !== undefined;
}

/**
 * 跟踪会话回填候选（P2 S6 装配对账，spec 2026-11-13 §8.5）：已派发
 * （delegation_id 非空）、delegation_role='out'、非终态、尚无执行会话的行
 * ——S6 之前的外派行与「派发成功但回填失败」的行经 boot/hub init 对账补建
 * 跟踪会话（P1 矩阵遗留项）。
 */
export function findActiveOutboundWithoutSession(): TaskRow[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM tasks
       WHERE delegation_id IS NOT NULL AND delegation_role = 'out'
         AND execution_session_id IS NULL
         AND status NOT IN ('completed', 'failed', 'cancelled')
       ORDER BY created_at ASC`,
    )
    .all() as SqlRow[];
  return rows.map(rowToCamel);
}

/**
 * 会话删除守卫（生命周期 v2，spec 2026-11-13-task-human-loop-lifecycle §5.4
 * 「活动任务关联会话禁止删除」）：会话被任务以 execution_session_id 关联且任务
 * 处于活跃态（in_progress / waiting_human / submitted）时抛人话错误；
 * 终态任务（completed/failed/cancelled）或无任务关联放行。
 * session:delete IPC handler 在删除前调用——不改变 deleteSession 本身的级联语义
 * （spec §5.4：任务保留，execution_session_id 悬空由生命周期服务兜底）。
 */
export function assertSessionDeletable(sessionId: string): void {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT id FROM tasks
       WHERE execution_session_id = ?
         AND status IN ('in_progress', 'waiting_human', 'submitted')
       LIMIT 1`,
    )
    .get(sessionId) as { id: string } | undefined;
  if (row) {
    throw new Error('任务进行中，请先取消或完结');
  }
}

/**
 * 取出 agent 的下一个待执行任务。
 *
 * 条件：assigneeAgentId 匹配 + status='assigned' + scheduled_at 已到（或未设）。
 * 排序：priority DESC（高优先优先）→ scheduled_at ASC NULLS LAST（已排队的优先）→
 *       created_at ASC（先到先得兜底）。
 * 返回一条（limit 1）。无候选返回 null。
 *
 */
export function findNextAssignedTask(assigneeAgentId: string, now: number): TaskRow | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT * FROM tasks
       WHERE assignee_agent_id = ? AND status = 'assigned'
         AND (scheduled_at IS NULL OR scheduled_at <= ?)
       ORDER BY priority DESC, scheduled_at ASC, created_at ASC
       LIMIT 1`,
    )
    .get(assigneeAgentId, now) as SqlRow | undefined;
  return row ? rowToCamel(row) : null;
}