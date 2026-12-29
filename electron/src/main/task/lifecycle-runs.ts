// electron/src/main/task/lifecycle-runs.ts
//
// 任务生命周期 v2 服务核心（spec 2026-11-13-task-lifecycle-v2 §5.1/§5.2/§6.6）。
//
// 职责：run 生命周期管理（startRun / 等待投影 / failRun / cancel / pause / resume）
// + 任务状态投影单点（不变量 §5.1-6：task.status 只经本服务调 transitionTaskStatus
// 写入，绝不 updateTask({status})；同态与非法边一律跳过不抛）。
//
// 设计要点：
//   - startRun 是 ensure 语义（Review Focus #3）：已有活动 run 直接返回（幂等）；
//     idx_task_runs_active 唯一索引竞态兜底——insertRun 抛 SQLITE_CONSTRAINT 时
//     重新 getActiveRun 返回既有行（双触发 / boot 重扫安全）
//   - 状态写入一律走 transitionTaskStatus（合法边），投影前先判
//     canTransition && current !== target（transitionTaskStatus 对同态会抛）
//   - paused 是用户权威态（spec §6.6）：pauseForTask 只改任务态不动 run；
//     投影（refreshTaskProjection / startRun 的 in_progress 推进）不覆盖 paused
//   - 三步写（插 run + currentRunId 回写 + 任务态转换）包同一事务；
//     被 starter.ts 事务嵌套调用时 better-sqlite3 自动降级为 SAVEPOINT
//   - submitRun / acceptTask / rejectTask 两段式完成语义（Task 10，spec §6.5）：
//     提交生成 acceptance 请求（keep_waiting + 24h 提醒），验收/打回 tryAnswer
//     原子答复；打回不建新 run——任务回 assigned，下次放行 startRun(trigger='rework')
import { getDb } from '../storage/db';
import { logger } from '../logger';
// 环检查断言（T15 复核 B3，Task 18）：storage/task-groups/repo.ts（分组归档级联
// 取消）已依赖本模块 markTaskCancelled——本模块及其传递依赖（recurrence 等）
// 不得反向 import storage/task-groups/*，否则成环。新增 import 前先核此约束。
import { getTask, transitionTaskStatus, updateTask, type TaskRow } from '../storage/tasks/repo';
import { canTransition, isTerminal, type TaskStatus } from '../storage/tasks/state-machine';
import {
  insertRun,
  getActiveRun,
  updateRun,
  countRuns,
  type TaskRunRow,
  type TaskRunStatus,
  type TaskRunTrigger,
  type RunOutcome,
} from '../storage/tasks/runs-repo';
import {
  supersedePendingByRun,
  countPendingNonAcceptance,
  countPendingNonAcceptanceByTask,
  detachPendingNonAcceptanceByTask,
  cancelPendingByTask,
  cancelPendingBySession,
  insertHumanRequest,
  getHumanRequest,
  listByTask,
  tryAnswer,
  type HumanRequestRow,
  type HumanTimeoutPolicy,
} from '../storage/tasks/human-requests-repo';
import {
  humanAnswerBody,
  hasQuestionOptions,
  type HumanAnswerInput,
} from './human-answer-shared';
import { withoutDispatchQueueMarker } from './dispatch-queue-marker';
import { spawnNextInstanceIfRecurring } from './recurrence';
// 插件总闸（spec 2026-12-05-plugin-master-switch-agents §3.3 生效层）：answerHuman 落账之前判投递目标
// （会话队长）的可用性。判定与取队长都在叶子模块 task/reception——im/session-ops 会拖进
// agent/router-service 等重运行时依赖，不得经本模块进入 starter→tools 链的模块环
import { AgentUnavailableError } from '../agent/definition-availability';
import { sessionLeaderUnavailable } from './reception';
// 托盘监听口（spec 2026-12-29-system-tray §5.2.3）：监听器集的共享小助手（叶子，
// 只 import logger——不得把它弄进本模块所在的导入环）
import { createListenerSet } from '../util/listener-set';

/**
 * 人工答复注入回调（Task 14 循环依赖修复）：answerHuman 落【人工答复】系统消息
 * + 投递会话的动作。默认未注册（本模块经 starter/executor 被 tools 链静态引用，
 * 不得顶层依赖 human-answer-inject 的重运行时网——router-bootstrap→…→tools/catalog
 * 顶层求值回指 task-tools 模块环，tests/agent/tools 全目录加载即炸）。
 * 主进程装配点（sandbox/ipc.handlers registerSandboxIpc）注册
 * deliverHumanAnswer（setToolGateHandler 同款注入器先例）；未注册时答复
 * 照落库，注入跳过并 warn（与 tool_gate 无回调分支同纪律）。
 */
export type HumanAnswerDelivery = (sessionId: string, body: string) => void;

/** 人工答复注入回调容器（装配时注册；null 注销） */
let humanAnswerDelivery: HumanAnswerDelivery | null = null;

export function setHumanAnswerDelivery(fn: HumanAnswerDelivery | null): void {
  humanAnswerDelivery = fn;
}

// ── renderer 推送 sink（Task 16，spec §6 IPC 面）──
//
// 服务层（本模块 / sweeper）不得依赖 electron（本模块经 task-tools 等被
// runtime 子进程静态可达——隔离锁）；human:changed / task:runChanged 推送
// 经 setter 注入（setToolGateHandler / setHumanAnswerDelivery 同款先例），
// 装配点在 human.ipc.handlers registerHumanIpc。未注册时 no-op（测试 /
// 子进程侧调用零负担）。

/** human:changed 推送事件：kind 为变化类型（inserted / answered / expired） */
export interface HumanChangedEvent {
  sessionId: string;
  requestId?: string;
  kind: 'inserted' | 'answered' | 'expired';
}

/** human:changed 推送 sink 容器（装配时注册；null 注销） */
let humanChangedSink: ((e: HumanChangedEvent) => void) | null = null;

export function setHumanChangedSink(fn: ((e: HumanChangedEvent) => void) | null): void {
  humanChangedSink = fn;
}

/** 服务侧发射端（sweeper 等 import 本函数发射；sink 未装配 no-op） */
export function emitHumanChanged(e: HumanChangedEvent): void {
  humanChangedSink?.(e);
  // 托盘监听口（spec §5.2.1 #1 / §5.2.3）：既有 sink 之后逐个通知；监听器异常
  // 单独隔离——renderer 推送与生命周期主路径不受托盘订阅方影响
  humanChangedListeners.emit(e, (err) =>
    logger.warn('human:changed 监听器抛错（已隔离）', {
      error: err instanceof Error ? err.message : String(err),
    }),
  );
}

// 托盘监听器集（R-1 裁定：五处同形的集合逻辑收进 util/listener-set；本模块只
// 持有集合并按各自命名导出 add / clear——集合是模块级状态，子进程侧恒空、零负担）
const humanChangedListeners = createListenerSet<HumanChangedEvent>();

/** human:changed 监听口（托盘订阅；sink 之后的第二发射面） */
export function addHumanChangedListener(fn: (e: HumanChangedEvent) => void): () => void {
  return humanChangedListeners.add(fn);
}

/** task:runChanged 推送事件：run 状态变化点（新建 / 每次状态转移后） */
export interface TaskRunChangedEvent {
  taskId: string;
  runId: string;
  status: TaskRunStatus;
}

/** task:runChanged 推送 sink 容器（装配时注册；null 注销） */
let taskRunChangedSink: ((e: TaskRunChangedEvent) => void) | null = null;

export function setTaskRunChangedSink(fn: ((e: TaskRunChangedEvent) => void) | null): void {
  taskRunChangedSink = fn;
}

/** run 状态变化推送单点（本模块内各转移点调用；事务提交后发射，sink 未装配 no-op）。
 *  导出供主进程 agent-runner 回放子进程转发的 lifecycle-event（2026-11-14 P1）。 */
export function emitRunChanged(taskId: string, runId: string, status: TaskRunStatus): void {
  taskRunChangedSink?.({ taskId, runId, status });
  // 托盘监听口（spec §5.2.1 #2 / §5.2.3）：既有 sink 之后逐个通知，异常单独隔离
  taskRunChangedListeners.emit({ taskId, runId, status }, (err) =>
    logger.warn('task:runChanged 监听器抛错（已隔离）', {
      error: err instanceof Error ? err.message : String(err),
    }),
  );
}

// 托盘监听器集（同 humanChangedListeners——R-1 共享助手）
const taskRunChangedListeners = createListenerSet<TaskRunChangedEvent>();

/** task:runChanged 监听口（托盘订阅；sink 之后的第二发射面） */
export function addTaskRunChangedListener(fn: (e: TaskRunChangedEvent) => void): () => void {
  return taskRunChangedListeners.add(fn);
}

/** 测试清扫：清空两路托盘监听器集（用例隔离） */
export function __clearLifecycleListenersForTest(): void {
  humanChangedListeners.clear();
  taskRunChangedListeners.clear();
}

// ── 远程干预桥 sink（P2 S2，spec 2026-11-13 §8.6 worker 侧）──
//
// worker 节点上 delegation-bound 任务的 HITL/提交事件外发面：requestHuman /
// submitRun 落行成功后发射，主进程桥（hub/remote-intervene-bridge 经
// setRemoteInterveneSink 装配）判定 delegation 归属后调 hub task.intervene /
// task.report submitted。注入器纪律同 setToolGateHandler（本模块为 runtime
// 子进程可达——不得反向依赖 hub 域；子进程内未装配时 no-op，事件经
// forwardLifecycleEvents 第三通道 process.send 转发主进程）。

/** 远程干预桥事件：request_created=人工请求落行（question/manual_action/tool_gate）
 *  ；run_submitted=run 提交验收（runNo + 交付载荷，reason 序列化在桥侧） */
export type RemoteInterveneEvent =
  | { kind: 'request_created'; request: HumanRequestRow }
  | { kind: 'run_submitted'; taskId: string; runNo: number; deliverable: DeliverableInput };

/** 远程干预桥 sink 容器（主进程装配时注册；null 注销） */
let remoteInterveneSink: ((e: RemoteInterveneEvent) => void) | null = null;

export function setRemoteInterveneSink(fn: ((e: RemoteInterveneEvent) => void) | null): void {
  remoteInterveneSink = fn;
}

/** 服务侧发射端（requestHuman / submitRun / write-blocked-emit 桥装配消费；
 *  导出供主进程 agent-runner 回放子进程转发；sink 未装配 no-op） */
export function emitRemoteIntervene(e: RemoteInterveneEvent): void {
  remoteInterveneSink?.(e);
}

// ── 子进程侧生命周期事件转发（2026-11-14 P1 修复）──
//
// agent 工具（request_human / submit_task / fail_task）在 runtime 子进程执行，
// 本模块随 task-tools 静态进入子进程图——而 sink 只在主进程 registerHumanIpc
// 装配，子进程内上述 emit 恒 no-op（E2E 实证：agent 侧发起的 run/human 推送
// 主进程与 renderer 永远收不到，仅面板重挂载/轮询才更新）。
// 修复：runtime-entry boot 时调 forwardLifecycleEvents 把三 sink 接到
// process.send；主进程 agent-runner 消息泵按 LifecycleEventMessage 形状
// 回放进主进程自己的 sink。两端共用本处的线协议类型（一义一名）。

/** lifecycle-event 转发通道（与 renderer 推送通道名有意同形；remote-intervene
 *  为 S2 第三通道——worker 干预/提交桥专用，无 renderer 直消费面） */
export type LifecycleEventChannel =
  | 'task:runChanged'
  | 'human:changed'
  | 'remote-intervene';

/** child → main 生命周期事件转发消息（子进程发送 / agent-runner 消费） */
export interface LifecycleEventMessage {
  type: 'lifecycle-event';
  channel: LifecycleEventChannel;
  payload: TaskRunChangedEvent | HumanChangedEvent | RemoteInterveneEvent;
}

/**
 * 子进程侧转发装配：三 sink 注册成「经 send 回调外发」（runtime-entry 以
 * process.send 接线，真实 send 回调 = 生产子进程）。沿用既有 sink 容器
 * （setter 注入），主进程装配点不受影响——两侧是不同进程的模块实例。
 */
export function forwardLifecycleEvents(
  send: (
    channel: LifecycleEventChannel,
    payload: TaskRunChangedEvent | HumanChangedEvent | RemoteInterveneEvent,
  ) => void,
): void {
  setTaskRunChangedSink((e) => send('task:runChanged', e));
  setHumanChangedSink((e) => send('human:changed', e));
  setRemoteInterveneSink((e) => send('remote-intervene', e));
}

// ── 返工上限可配（P3 E1，spec §14）──
//
// 单任务执行尝试上限：缺省 DEFAULT_MAX_RUNS_PER_TASK，生效值读 kv_store
// 'task_max_runs'（整数 1..50）。kv 读写沿 hub/delegation-settings.ts 同款
// 纪律（脏 JSON 容错回缺省；写侧夹取合法域）；但本模块在 runtime 子进程
// 可达图内（隔离锁，见上文 sink 纪律）——不得 import hub 域或 electron，
// 故 kv 读写经 storage 层 getDb() 就地实现（与 delegation-store 同一 DB 路径）。

/** 单任务执行尝试上限缺省（spec §5.2：防打回-重跑死循环） */
export const DEFAULT_MAX_RUNS_PER_TASK = 10;

/** 返工上限 kv 键 + 合法域（1..50 整数） */
const TASK_MAX_RUNS_KEY = 'task_max_runs';
const TASK_MAX_RUNS_MIN = 1;
const TASK_MAX_RUNS_MAX = 50;

/** 非法/越界读值回落缺省的一次性 warn 闸（startRun 高频路径防刷屏，每进程一次） */
let warnedInvalidMaxRuns = false;

/** 写侧归一化（delegation-settings clampConcurrent 同款）：round + 夹取 [1,50]；
 *  非有限数回落缺省（合法域内的用户意图贴近边界，越界夹到边界而非缺省） */
function clampTaskMaxRuns(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_MAX_RUNS_PER_TASK;
  return Math.min(TASK_MAX_RUNS_MAX, Math.max(TASK_MAX_RUNS_MIN, Math.round(n)));
}

/**
 * 生效返工上限：kv 行缺失 → 缺省（静默）；行在场但非法（非数字 / 脏 JSON）
 * 或越界（0 / 99 等）→ 回落缺省并 warn 一次。写侧 setTaskMaxRuns 保证合法域，
 * 本兜底面向手工改库等脏数据（config-store 同款读侧纪律——脏值不猜意图）。
 */
export function effectiveMaxRuns(): number {
  const row = getDb()
    .prepare('SELECT value FROM kv_store WHERE key = ?')
    .get(TASK_MAX_RUNS_KEY) as { value: string } | undefined;
  if (!row) return DEFAULT_MAX_RUNS_PER_TASK;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    parsed = undefined;
  }
  const n =
    typeof parsed === 'number' && Number.isFinite(parsed) ? Math.round(parsed) : NaN;
  if (n >= TASK_MAX_RUNS_MIN && n <= TASK_MAX_RUNS_MAX) return n;
  if (!warnedInvalidMaxRuns) {
    warnedInvalidMaxRuns = true;
    logger.warn(
      `task_max_runs 配置非法（${row.value}）——合法域 ${TASK_MAX_RUNS_MIN}..${TASK_MAX_RUNS_MAX}` +
        ` 整数，回落缺省 ${DEFAULT_MAX_RUNS_PER_TASK}`,
    );
  }
  return DEFAULT_MAX_RUNS_PER_TASK;
}

/** 返工上限读面（task:getMaxRuns IPC 消费——展示的是生效值，脏数据回落缺省） */
export function getTaskMaxRuns(): number {
  return effectiveMaxRuns();
}

/** 返工上限写面（task:setMaxRuns IPC 消费）：归一化落 kv 并返回生效值 */
export function setTaskMaxRuns(n: number): number {
  const normalized = clampTaskMaxRuns(n);
  getDb()
    .prepare(
      `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(TASK_MAX_RUNS_KEY, JSON.stringify(normalized));
  return normalized;
}

/** 判定 better-sqlite3 唯一索引冲突（idx_task_runs_active 单活动 run 竞态信号） */
function isUniqueConstraintError(err: unknown): boolean {
  return (
    err instanceof Error &&
    'code' in err &&
    String((err as { code?: unknown }).code).startsWith('SQLITE_CONSTRAINT')
  );
}

/**
 * 投影单点守卫：目标态可达才走 transitionTaskStatus（同态 / 非法边跳过）。
 * 只服务本模块内的任务态写入——所有路径都不得绕过此处直写 status。
 * extraPatch 透传副作用字段（submittedAt / acceptedAt 等时间戳，repo 自动合并）。
 */
function projectTaskStatus(taskId: string, target: TaskStatus, extraPatch?: Partial<TaskRow>): void {
  const task = getTask(taskId);
  if (!task) throw new Error(`task ${taskId} 不存在`);
  if (task.status === target) return; // 同态 no-op（transitionTaskStatus 对同态会抛）
  if (!canTransition(task.status, target)) return; // 非法边不抛——投影是纠偏不是断言
  transitionTaskStatus(taskId, target, extraPatch);
}

/**
 * run 记账单点：currentRunId 指向活动 run + 任务态投影 in_progress。
 * 漂移才写（幂等调用零多余 UPDATE）；终态不动（迟到结算）；
 * paused 不覆盖（§6.6 用户权威态）。
 * 只有 running run 才推进 in_progress——waiting_human/submitted 的任务投影由
 * HITL 链 / submitRun 各自落定，startRun 补记账不得越权回推（Task 9 review 修订）。
 */
function ensureRunBookkeeping(taskId: string, runId: string, runStatus: TaskRunStatus): void {
  const task = getTask(taskId)!;
  if (task.currentRunId !== runId) {
    updateTask(taskId, { currentRunId: runId });
  }
  if (runStatus === 'running' && !isTerminal(task.status) && task.status !== 'paused') {
    projectTaskStatus(taskId, 'in_progress');
  }
}

/**
 * 启动（或幂等复用）任务的当前 run——ensure 语义（Review Focus #3）。
 *
 * 流程：已有活动 run → 补记账后返回既有行；countRuns 达生效上限
 * （effectiveMaxRuns）→ 人话抛错；否则事务内三步写：insertRun(running) +
 * updateTask({currentRunId}) + 任务态投影 in_progress（非终态且合法时；
 * starter 先 transition 的时序下同态跳过）。
 *
 * paused 恢复不走 startRun（resumePaused 保留 paused → in_progress 边）；
 * 终态任务不转 in_progress，但 run 记账照常（迟到结算场景）。
 */
export function startRun(
  taskId: string,
  opts?: { trigger?: TaskRunTrigger; executionSessionId?: string | null },
): TaskRunRow {
  // 幂等快路径：已有活动 run（running/waiting_human/submitted）——补记账防漂移
  // （currentRunId 未回写 / 任务态滞留），不重插不抛；等人体/待验收态不被回推
  const existing = getActiveRun(taskId);
  if (existing) {
    ensureRunBookkeeping(taskId, existing.id, existing.status);
    return existing;
  }

  const maxRuns = effectiveMaxRuns();
  if (countRuns(taskId) >= maxRuns) {
    throw new Error(
      `任务 ${taskId} 执行尝试已达上限（${maxRuns} 次），不能再次启动；` +
        `如需继续请新建任务或清理历史 run`,
    );
  }

  const run = getDb().transaction((): TaskRunRow => {
    let run: TaskRunRow;
    try {
      run = insertRun({
        taskId,
        status: 'running',
        trigger: opts?.trigger ?? 'manual',
        executionSessionId: opts?.executionSessionId ?? null,
      });
    } catch (err) {
      // 单活动 run 唯一索引竞态兜底：并发双触发时后到者读到既有行返回
      if (isUniqueConstraintError(err)) {
        const raced = getActiveRun(taskId);
        if (raced) {
          ensureRunBookkeeping(taskId, raced.id, raced.status);
          return raced;
        }
      }
      throw err;
    }
    ensureRunBookkeeping(taskId, run.id, run.status);
    return run;
  })();
  // 竞态兜底路径 run 可能非 running（waiting_human/submitted）——按实际态推送
  emitRunChanged(taskId, run.id, run.status);
  return run;
}

/**
 * 排队行启动（供应商并发闸门补位专用，spec 2026-11-28-dispatch-provider-concurrency
 * §5.6）：闸门排队的派发行（assigned / session_queued + routing_json 带
 * dispatchQueue 标记、无 run）真正启动时的投影单点——
 *   1. startRun（trigger='initial'）：建 run + 任务 → in_progress 投影（行先
 *      离开 assigned/session_queued 放行面）
 *   2. updateTask：startedAt 落值 / scheduledAt·errorMessage 清零 / routing_json
 *      去掉排队标记（标记随启动失效——行已不再是排队行）
 * **顺序不能反**：先让行离开 assigned 再去标记。反过来会出现「assigned 且无
 * 标记」的窗口——executor 的扫描可能在该窗口把它当普通派发行拾起。两步都是
 * 同步写、中间无 await（事件循环原子性），不存在插入窗口。
 */
export function startRunFromQueue(
  taskId: string,
  opts: { executionSessionId: string | null },
): TaskRunRow {
  const run = startRun(taskId, { trigger: 'initial', executionSessionId: opts.executionSessionId });
  updateTask(taskId, {
    startedAt: Date.now(),
    scheduledAt: null,
    errorMessage: null,
    routingJson: withoutDispatchQueueMarker(getTask(taskId)?.routingJson),
  });
  return run;
}

/** 取活动 run；无则人话抛错（服务入口的前置契约，调用方无需自行判空） */
function requireActiveRun(taskId: string): TaskRunRow {
  const active = getActiveRun(taskId);
  if (!active) {
    throw new Error(`任务 ${taskId} 无活动 run，不能执行该操作`);
  }
  return active;
}

/**
 * 进入等待人工（HITL 挂起）：活动 run → waiting_human + 任务 → waiting_human。
 * 任务 paused 时只改 run（paused 是用户权威态，不被等人语义覆盖）。
 */
export function enterWaitingHuman(taskId: string): void {
  const active = requireActiveRun(taskId);
  updateRun(active.id, { status: 'waiting_human' });
  emitRunChanged(taskId, active.id, 'waiting_human');

  const task = getTask(taskId)!;
  if (task.status !== 'paused') {
    projectTaskStatus(taskId, 'waiting_human');
  }
}

/**
 * 人工答复后恢复执行：活动 run → running + 任务 waiting_human → in_progress。
 * paused 不动（恢复走 resumePaused）。
 */
export function resumeFromWaiting(taskId: string): void {
  const active = requireActiveRun(taskId);
  // 多未决请求（一回合双问）：仍有未决非验收请求时保持等人体（不变量 §5.1-3，
  // 与 resumePaused 的 count 守卫对齐）；该答复仍经 kickoff 注入——下一答复清零
  // 未决数后由此恢复
  if (countPendingNonAcceptance(active.id) > 0) return;
  updateRun(active.id, { status: 'running' });
  emitRunChanged(taskId, active.id, 'running');

  const task = getTask(taskId)!;
  if (task.status !== 'paused') {
    projectTaskStatus(taskId, 'in_progress');
  }
}

/**
 * run 失败收尾：活动 run → failed(endedAt) + 未决非验收请求 superseded +
 * 任务 → failed（errorMessage=reason）。
 * outcome（可选，spec 2026-11-22-dispatch-scheduling §8）：失败结局分类
 * （infra_crash / infra_heartbeat / budget_exhausted 等）落 run 行；缺省不写
 * ——行为与现状完全一致，存量调用点零改动兼容。
 */
export function failRun(taskId: string, reason: string, outcome?: RunOutcome): void {
  const active = requireActiveRun(taskId);
  updateRun(active.id, {
    status: 'failed',
    endedAt: Date.now(),
    ...(outcome !== undefined ? { outcome } : {}),
  });
  supersedePendingByRun(active.id);

  const task = getTask(taskId)!;
  // 失败原因无条件落账（run 终结证据）；paused 下任务态 paused → failed 非法边
  // 由投影守卫跳过（用户恢复时由 resumePaused 重新归位）。
  // completedAt：终态时间戳（D4 口径——详情面板/统计消费；与旧 runner/ledger
  // 失败路径的 extraPatch 行为对齐）
  updateTask(taskId, { errorMessage: reason, completedAt: Date.now() });
  if (task.status !== 'paused') {
    projectTaskStatus(taskId, 'failed');
  }
  emitRunChanged(taskId, active.id, 'failed');
}

/**
 * 取消活动 run：活动 run → cancelled(endedAt) + 未决非验收请求 superseded +
 * 任务 → cancelled。reason 记入 run 的 reject_reason（取消原因审计）。
 */
export function cancelActiveRun(taskId: string, reason?: string): void {
  const active = requireActiveRun(taskId);
  updateRun(active.id, {
    status: 'cancelled',
    endedAt: Date.now(),
    ...(reason !== undefined ? { rejectReason: reason } : {}),
  });
  supersedePendingByRun(active.id);

  const task = getTask(taskId)!;
  // paused 下不投影 cancelled（与 failRun 同语义：取消证据已落 run 终态，
  // 任务态让位于用户权威态，由用户恢复 / 显式取消动作另行裁决）
  if (task.status !== 'paused') {
    projectTaskStatus(taskId, 'cancelled');
  }
  emitRunChanged(taskId, active.id, 'cancelled');
}

/**
 * 用户暂停/抢占（非等人，spec §6.6）：任务 → paused（in_progress / waiting_human
 * 边合法），run 状态不动——执行中断由调用方联动（lifecycle 中止链），此处只落任务态。
 */
export function pauseForTask(taskId: string, errorMessage?: string): void {
  const task = getTask(taskId);
  if (!task) throw new Error(`task ${taskId} 不存在`);
  if (task.status === 'paused') return; // 同态幂等
  if (!canTransition(task.status, 'paused')) {
    throw new Error(`任务 ${taskId} status=${task.status}，不能暂停（必须为 in_progress / waiting_human）`);
  }
  transitionTaskStatus(taskId, 'paused', errorMessage !== undefined ? { errorMessage } : {});
}

/**
 * 恢复暂停任务：paused →（活动 run 有未决非验收请求 ? waiting_human : in_progress）。
 * 有人还等着 → 恢复到等人态而不是直接开跑（答复优先，防答案丢失后盲跑）。
 */
export function resumePaused(taskId: string): void {
  const task = getTask(taskId);
  if (!task) throw new Error(`task ${taskId} 不存在`);
  if (task.status !== 'paused') return; // 非暂停态幂等 no-op

  const active = getActiveRun(taskId);
  const pending = active ? countPendingNonAcceptance(active.id) : 0;
  projectTaskStatus(taskId, pending > 0 ? 'waiting_human' : 'in_progress');
}

/**
 * 投影重算（不变量 §5.1-6 单点）：按活动 run 状态 + paused + 未决请求重算任务态。
 * 已在目标态 no-op；paused / 终态不覆盖（用户权威态优先）。
 */
export function refreshTaskProjection(taskId: string): void {
  const task = getTask(taskId)!;
  // paused（用户权威）与终态（不可转出）都不参与投影重算
  if (task.status === 'paused' || isTerminal(task.status)) return;

  const active = getActiveRun(taskId);
  if (!active) return; // 无 run 无从投影（assigned/pending 等待态保持）

  switch (active.status) {
    case 'running':
      projectTaskStatus(taskId, 'in_progress');
      break;
    case 'waiting_human':
      projectTaskStatus(taskId, 'waiting_human');
      break;
    case 'submitted':
      projectTaskStatus(taskId, 'submitted');
      break;
  }
}

// ── 两段式完成语义：提交验收 / 验收通过 / 打回（Task 10，spec §6.5）──

/** 提交载荷（spec §5.2 deliverable_json 与 §5.3.1 acceptance 载荷同构） */
export interface DeliverableInput {
  summary: string;
  files?: string[];
  artifacts?: Array<{ label: string; value: string }>;
}

/** 验收请求提醒期限（§6.7：acceptance 默认 keep_waiting，24h 提醒）——发起方
 *  镜像 acceptance 行同刻度复用（remote-intervene-bridge S5） */
export const ACCEPTANCE_DEADLINE_MS = 24 * 3600_000;

/** 本地人工验收的答复节点（Task 16 IPC 接用户身份时替换为真实 node id） */
const LOCAL_ACCEPT_BY = 'user:local';

/**
 * 提交验收（两段式第一段，spec §6.5）：活动 run → submitted（deliverable_json
 * 落库）+ 任务 → submitted（submitted_at）+ 生成 acceptance 请求。
 * 提交闸（不变量 §5.1-2）：countPendingNonAcceptance(run) 必须为 0；
 * 验收请求 sessionId 挂任务 execution_session_id（无则 source_session_id，
 * 皆无人话拒——请求必须有可操作会话）。
 * auto_accept=1 → 提交即验收，system:auto 答复。
 *
 * 派发链入口直转（2026-11-29 设计 D13）：origin='dispatch' → 在入口直接调
 * completeDispatchChain 落定，「交回即完成」（提交与自动验收同事务走完，不再
 * 停在 submitted 等队长验收）。P1 期间子 agent 仍看得到 submit_task /
 * complete_task（工具隐藏归 P2），只改账本投影的话子 agent 一调提交链又会停
 * 在待验收——故在入口分流，前置校验与事件语义全部由落定函数承载（任一不满足
 * 人话抛错、零写入）。origin=user / peer_draft 路径零变化（含 auto_accept
 * 自动验收）。
 */
export async function submitRun(id: string, opts: DeliverableInput): Promise<void> {
  const task = getTask(id);
  if (!task) throw new Error(`任务 ${id} 不存在`);
  // 派发链入口直转（D13）：交回即完成——同步落定，不走下方两段式（见头注释）
  if (task.origin === 'dispatch') {
    completeDispatchChain(id, opts);
    return;
  }
  if (task.status === 'paused') {
    // paused 是用户权威态（§6.6）——暂停中的任务不接受提交，先恢复或取消
    throw new Error(`任务 ${id} 已暂停，先恢复或取消`);
  }
  const active = requireActiveRun(id);
  if (active.status === 'submitted') {
    throw new Error(`任务 ${id} 已提交待验收（run #${active.runNo}），请等待验收或打回`);
  }
  const pending = countPendingNonAcceptance(active.id);
  if (pending > 0) {
    throw new Error(`任务 ${id} 有 ${pending} 条未决人工请求，请先处理未决请求后再提交验收`);
  }
  const sessionId = task.executionSessionId ?? task.sourceSessionId;
  if (!sessionId) {
    throw new Error(`任务 ${id} 无关联会话（执行/来源会话均缺失），无法生成验收请求`);
  }

  const files = opts.files ?? [];
  const artifacts = opts.artifacts ?? [];
  const now = Date.now();
  const acceptance = getDb().transaction((): HumanRequestRow => {
    updateRun(active.id, {
      status: 'submitted',
      deliverableJson: JSON.stringify({ summary: opts.summary, files, artifacts }),
      outcome: 'agent_submitted',
    });
    projectTaskStatus(id, 'submitted', { submittedAt: now });
    return insertHumanRequest({
      sessionId,
      taskId: id,
      runId: active.id,
      kind: 'acceptance',
      // 首轮不带轮次前缀（2026-11-19 用户反馈：单轮任务出现「第 1 轮交付」
      // 措辞困惑——轮次语义只在「继续」续作多轮后才有意义）
      title: active.runNo > 1 ? `第 ${active.runNo} 轮交付` : '交付验收',
      prompt: task.title,
      payloadJson: JSON.stringify({
        acceptance: { runNo: active.runNo, summary: opts.summary, files, artifacts },
      }),
      deadlineAt: now + ACCEPTANCE_DEADLINE_MS,
      timeoutPolicy: 'keep_waiting',
    });
  })();
  emitRunChanged(id, active.id, 'submitted');
  emitHumanChanged({ sessionId, requestId: acceptance.id, kind: 'inserted' });
  // S2：delegation-bound 任务时主进程桥据此外发 task.report submitted（先于
  // auto_accept 收口——子进程异步转发下桥侧读到的是终态，判定见桥内幂等守卫）
  emitRemoteIntervene({
    kind: 'run_submitted',
    taskId: id,
    runNo: active.runNo,
    deliverable: { summary: opts.summary, files, artifacts },
  });

  if (task.autoAccept) {
    completeAcceptance(id, 'system:auto');
  }
}

// ── 派发链落定（spec 2026-11-29-dispatch-chain-off-task-board §5.2、D1）──

/**
 * 派发链落定（「交回即完成」）：子 agent 交回结果后，这条链不再停在待验收等
 * 队长验收——提交与自动验收两步在**同一个事务**内走完（即 11-13 spec §6.9 的
 * 「提交即验收通过」，2026-11-29 设计稿 §5.2 改动点表第一行、D1）：
 *   run `running → submitted（deliverable_json / outcome=agent_submitted）→
 *   accepted（ended_at）`；任务行 `in_progress → submitted（submitted_at）→
 *   completed（accepted_at + completed_at）`——全部是状态机既有合法边，
 *   不新增状态、不新增边（两步 run 更新都经 updateRun 的 canTransitionRun
 *   校验：updateRun 每次从库内读当前态，同事务内第二步读到第一步写入的
 *   submitted，submitted→accepted 合法边照走）。
 *
 * 「待验收」对任何观察者不可见（设计稿 §3 反目标：事件流、行快照、界面都
 * 看不到派发链处于 submitted）——两条事件通道分别处理：
 *   - task:runChanged 推送通道：四步写入同事务、提交前对外不可见，事务提交
 *     后只发 accepted 一个事件——若补发 submitted，消费方会对一个已消失的
 *     中间态做无效刷新；
 *   - 插件事件总线：中间步（任务行 → submitted）经 transitionTaskStatus 的
 *     emitPluginEvents:false 静默（提交即验收的瞬间行已是 completed，
 *     taskStatusChanged{submitted} 只会误导订阅方）；最终步（→ completed）
 *     照常发 taskStatusChanged / taskCompleted。
 * 同样不建 `human_requests` 行（队长不是 human，验收归属 §5.4 既有裁定）、
 * 不调 `emitRemoteIntervene`（无跨节点提交上报面）、不调
 * `spawnNextInstanceIfRecurring`（循环续期是用户任务 completed 钩子，派发
 * 链不越权触发）。
 *
 * 严格契约：任务行两步直走 transitionTaskStatus（非法边抛错回滚整个事务，
 * 不用 projectTaskStatus 投影守卫的静默跳过）。前置校验顺序（故意先 run 后
 * 任务行）：origin → paused → 活动存在且 running（waiting_human 是正常等人
 * 态、答复后回 running，人话区别于违例；submitted 等其余非 running 态按
 * 不变量违例文案）→ 任务行 in_progress → 无未决非验收请求（按任务计数——
 * 覆盖只绑 task 不绑 run 的落行形态，如插件 humanGate 的 tool_gate 行）。
 * 同步函数；交付摘要截断（回执正文前 200 字）归调用方处理。
 * 调用方：账本投影 ledgerSettleDispatch / submitRun 的 dispatch 入口分支。
 *
 * 可选项 rebindPendingRequests（整分支评审 F-R2，取代 T2-R3 的「转等待」；
 * 缺省 false，行为不变）：完成回执到达时任务上仍有未决的提问 / 授权卡，不再
 * 把链转去等人——那样队长收到的是「已完成」回执、链卡却停在等待，用户答复后
 * resumeFromWaiting 把 run 翻回 running 而没有子 agent 在跑（僵尸在跑：被并发
 * 闸门的库口径数成在跑、约 15 分钟后被孤儿扫描标成 interrupted 并落「可续派」
 * 里程碑；一直不答复则永久等待、子 agent runtime 常驻、会话不可删除）。为 true
 * 时跳过「无未决非验收请求」这条前置校验，并在事务内、四步之前把这些请求改绑
 * 为会话级（repo 的 detachPendingNonAcceptanceByTask：task_id / run_id 置空、
 * 仍 pending）——与落定同一事务，链照常完成。答复因 task_id 为空而恒 live
 * （answerHuman 的 live 判定不动），照常送达主 agent，由主 agent 决定是否
 * followup；只绑 run 的 tool_gate（db-pro 两段式）同样适用——派发链的执行会话
 * 就是主 agent 的会话。已知瑕疵：卡片上的链 chip 会 stale 到面板下次刷新
 * （不新增 human:changed 事件种类——那是 IPC 契约；请求仍在同一会话、仍
 * pending）。run 处于 waiting_human 时本函数照旧拒绝落定（正常等人态由
 * 账本层的「run 已等待中」幂等闸先一步承接，到不了这里）。
 */
export function completeDispatchChain(
  taskId: string,
  opts: DeliverableInput & { rebindPendingRequests?: boolean },
): void {
  const task = getTask(taskId);
  if (!task) throw new Error(`任务 ${taskId} 不存在`);
  if (task.origin !== 'dispatch') {
    throw new Error(`任务 ${taskId} 不是派发链（origin=${task.origin}），不能走派发链落定`);
  }
  if (task.status === 'paused') {
    // paused 是用户权威态（§6.6）——暂停中的链不接受落定，先恢复或取消
    throw new Error(`任务 ${taskId} 已暂停，先恢复或取消`);
  }
  const active = requireActiveRun(taskId);
  if (active.status === 'waiting_human') {
    // 正常等人态（HITL 挂起）：不是违例，答复后会回 running——人话区别于下面的不变量文案
    throw new Error(`任务 ${taskId} 的 run 正在等待人工答复，不能落定`);
  }
  if (active.status !== 'running') {
    throw new Error(`任务 ${taskId} 的 run 已处于 ${active.status}——派发链不应停在待验收（不变量违例）`);
  }
  if (task.status !== 'in_progress') {
    throw new Error(`任务 ${taskId} 状态为 ${task.status}，派发链只能从执行中落定`);
  }
  const rebindPending = opts.rebindPendingRequests === true;
  if (!rebindPending) {
    // 未决请求按任务计数：只绑 task 不绑 run 的落行形态（插件 humanGate.create——
    // tool_gate 带 taskId、无 runId、不 enterWaitingHuman，run 照常 running）
    // 在 run 口径计数下恒为 0，会把带未决请求的链误落定成完成
    const pending = countPendingNonAcceptanceByTask(taskId);
    if (pending > 0) {
      throw new Error(`任务 ${taskId} 有 ${pending} 条未决人工请求，请先处理未决请求后再落定`);
    }
  }

  const files = opts.files ?? [];
  const artifacts = opts.artifacts ?? [];
  const now = Date.now();
  getDb().transaction(() => {
    if (rebindPending) {
      // 与落定同一事务、先于四步：终态任务不再持有问题卡 / 授权卡（见头注释）。
      // 中途失败一并回滚——不会留下「请求已改绑而链未落定」的半截
      detachPendingNonAcceptanceByTask(taskId);
    }
    updateRun(active.id, {
      status: 'submitted',
      deliverableJson: JSON.stringify({ summary: opts.summary, files, artifacts }),
      outcome: 'agent_submitted',
    });
    // 中间步：不发插件事件（见头注释「待验收不可见」）；直走 transitionTaskStatus，
    // 非法边抛错回滚整个事务（严格契约，不用投影守卫的静默跳过）
    transitionTaskStatus(taskId, 'submitted', { submittedAt: now }, { emitPluginEvents: false });
    updateRun(active.id, { status: 'accepted', endedAt: now });
    // 最终步：→ completed 照常发插件事件（taskStatusChanged / taskCompleted）
    transitionTaskStatus(taskId, 'completed', { acceptedAt: now, completedAt: now });
  })();
  // runChanged 推送通道「待验收」不可见（§5.2）：事务提交后只发最终事件，不发 submitted
  emitRunChanged(taskId, active.id, 'accepted');
}

/** 找 run 下未决验收请求（submitRun 生成的 acceptance 单；无则 null） */
function findPendingAcceptance(taskId: string, runId: string): HumanRequestRow | null {
  return (
    listByTask(taskId).find(
      (r) => r.runId === runId && r.kind === 'acceptance' && r.status === 'pending',
    ) ?? null
  );
}

/**
 * 验收请求答复单点：pending 单 tryAnswer；请求已被取消/顶替（如任务同时被取消）
 * 时不强行答——任务态转移随后照走，任务若已终态由状态机抛人话边界（Task 10 裁定）。
 */
function answerAcceptance(
  taskId: string,
  runId: string,
  answer: { decision: 'accept'; requirement?: string } | { decision: 'reject'; reason: string },
  byNodeId: string,
): void {
  const req = findPendingAcceptance(taskId, runId);
  if (!req) return;
  const res = tryAnswer(req.id, JSON.stringify(answer), byNodeId);
  if (!res.ok) {
    throw new Error(`验收请求已被关闭（${res.reason}），请刷新任务状态后重试`);
  }
  emitHumanChanged({ sessionId: req.sessionId, requestId: req.id, kind: 'answered' });
}

/**
 * 验收通过主体（acceptTask 与 auto_accept「提交即验收」共用）：
 * run → accepted(endedAt) + acceptance answered + 任务 → completed
 * （accepted_at + completed_at 同刻落账）。run 非 submitted 人话拒（Review Focus #4）。
 * 导出供 worker 远端验收消费（P2 S4——remote-intervene-bridge 以 remote 答复方
 * 调用；写路径收敛红线：跨节点消费不另立第三套终态写入）。
 */
export function completeAcceptance(taskId: string, byNodeId: string): void {
  const active = requireActiveRun(taskId);
  if (active.status !== 'submitted') {
    throw new Error(
      `任务 ${taskId} 当前 run（run #${active.runNo}）状态为 ${active.status}，` +
        `只有已提交待验收（submitted）的 run 可执行验收操作`,
    );
  }
  const now = Date.now();
  getDb().transaction(() => {
    updateRun(active.id, { status: 'accepted', endedAt: now });
    answerAcceptance(taskId, active.id, { decision: 'accept' }, byNodeId);
    projectTaskStatus(taskId, 'completed', { acceptedAt: now, completedAt: now });
  })();
  emitRunChanged(taskId, active.id, 'accepted');
  // 循环续期单点（spec §7.2：completed 钩子）——人工验收与 auto_accept
  // 「提交即验收」同点位触发，替代旧 agent-runner / move.ts 各自的调用
  spawnNextInstanceIfRecurring(taskId);
}

/** 验收通过（两段式第二段）：completeAcceptance 的对外入口（人工验收） */
export async function acceptTask(id: string): Promise<void> {
  if (!getTask(id)) throw new Error(`任务 ${id} 不存在`);
  completeAcceptance(id, LOCAL_ACCEPT_BY);
}

/**
 * 打回（spec §6.5）：reason 空白人话拒（与 move 校验双保险）；run → rejected
 * （reject_reason 落库）+ acceptance 答复 reject(reason)；任务 → assigned。
 * 打回不建新 run——回 assigned 排队，下次放行 startRun(trigger='rework')；
 * 返工上限（§5.2）：下一 run 序号将超生效上限（effectiveMaxRuns）时任务转
 * failed（errorMessage=返工次数超限，failRun 同链）——拒绝无限返工循环。
 * byNodeId 缺省本地验收方；worker 远端打回消费（P2 S4）传 remote 答复方。
 */
export async function rejectTask(id: string, reason: string, byNodeId: string = LOCAL_ACCEPT_BY): Promise<void> {
  const trimmed = reason.trim();
  if (!trimmed) throw new Error('打回必须填写理由');
  if (!getTask(id)) throw new Error(`任务 ${id} 不存在`);
  const active = requireActiveRun(id);
  if (active.status !== 'submitted') {
    throw new Error(
      `任务 ${id} 当前 run（run #${active.runNo}）状态为 ${active.status}，` +
        `只有已提交待验收（submitted）的 run 可执行验收操作`,
    );
  }
  if (countRuns(id) + 1 > effectiveMaxRuns()) {
    // 返工上限（spec §5.2 原文）：run 数达上限后拒绝再次打回——任务转
    // failed（errorMessage=返工次数超限）走 failRun（§6.5 技术性失败表），
    // 防止无限返工循环；未决验收单随任务终态失效（不再被答复）
    failRun(id, '返工次数超限');
    return;
  }
  const now = Date.now();
  getDb().transaction(() => {
    updateRun(active.id, { status: 'rejected', endedAt: now, rejectReason: trimmed });
    answerAcceptance(id, active.id, { decision: 'reject', reason: trimmed }, byNodeId);
    projectTaskStatus(id, 'assigned');
  })();
  emitRunChanged(id, active.id, 'rejected');
}

/** 继续要求长度上限（协议 TaskContinueReq 1..4000 同界，spec 2026-11-18 DEC-14） */
const CONTINUE_REQUIREMENT_MAX = 4000;

/**
 * 验收「继续」（spec 2026-11-18 DEC-14）：run#N → accepted + 验收单答复
 * accept(requirement) + 任务回 in_progress + 新 run#N+1（trigger='continue'）。
 * 单活动 run 不变量由部分唯一索引兜底；本函数是 `submitted → in_progress`
 * 边的唯一使用者（状态机注释同源）。本地任务与 worker 远端消费共用。
 */
export function acceptAndContinue(
  taskId: string,
  requirement: string,
  byNodeId: string = LOCAL_ACCEPT_BY,
): void {
  const text = requirement.trim();
  const codepoints = Array.from(text).length;
  if (codepoints < 1 || codepoints > CONTINUE_REQUIREMENT_MAX) {
    throw new Error(`继续要求需 1-${CONTINUE_REQUIREMENT_MAX} 字`);
  }
  const task = getTask(taskId);
  if (!task) throw new Error(`任务 ${taskId} 不存在`);
  if (task.status === 'paused') throw new Error(`任务 ${taskId} 已暂停，先恢复或取消`);
  const active = requireActiveRun(taskId);
  if (active.status !== 'submitted') {
    throw new Error(
      `任务 ${taskId} 当前 run（run #${active.runNo}）状态为 ${active.status}，` +
        `只有已提交待验收（submitted）的 run 可执行继续操作`,
    );
  }
  const now = Date.now();
  const nextRunId = getDb().transaction((): string => {
    updateRun(active.id, { status: 'accepted', endedAt: now });
    answerAcceptance(taskId, active.id, { decision: 'accept', requirement: text }, byNodeId);
    projectTaskStatus(taskId, 'in_progress');
    const next = insertRun({
      taskId,
      runNo: active.runNo + 1,
      status: 'running',
      trigger: 'continue',
      executionSessionId: task.executionSessionId,
    });
    ensureRunBookkeeping(taskId, next.id, 'running');
    return next.id;
  })();
  emitRunChanged(taskId, active.id, 'accepted');
  emitRunChanged(taskId, nextRunId, 'running');
}

// ── HITL 请求 / 答复链（Task 11，spec §6）──

/** 人工答复载荷（Task 13 tool_gate / Task 14 request_human / Task 16 IPC 消费） */
export type { HumanAnswerInput } from './human-answer-shared';

/**
 * tool_gate 答复回调（Task 13 注册：approve → grantWriteDirs / deny → broadcastWriteGrantDenied）。
 * 返回值 = 消费语义（2026-11-20 批准后续跑链）：true = 回合内等待方已接
 * （沙箱在途形态，answerHuman 不得再投递——防双驱动）；false = 未消费
 * （db-pro 两段式等回合外形态，answerHuman 兜底注入【人工答复】并投递会话）。
 */
export type ToolGateAnswerHandler = (requestId: string, answer: HumanAnswerInput) => boolean;

/** tool_gate 答复回调容器（Task 13 装配时注册；null 注销） */
let toolGateHandler: ToolGateAnswerHandler | null = null;

export function setToolGateHandler(fn: ToolGateAnswerHandler | null): void {
  toolGateHandler = fn;
}

/**
 * 发起人工请求（spec §6 HITL）：插 human_requests 行 + 有任务且有活动 run 时
 * enterWaitingHuman（run 层 + 任务 waiting_human 投影由其落定）。
 * 不结束回合——回合收尾由调用方 runtime 决定。
 * timeoutPolicy 缺省按 kind：question → keep_waiting；manual_action → escalate
 * （P1 的 escalate 无跨节点动作，与 keep_waiting 同行为，P2 接通知升级链）。
 * runId 透传不代填——显式 null 表示请求不绑 run（不参与 run 收尾顶替，终态窗口
 * 判定见 answerHuman）。
 */
export function requestHuman(input: {
  sessionId: string;
  kind: 'question' | 'manual_action';
  title: string;
  prompt: string;
  taskId?: string | null;
  runId?: string | null;
  optionsJson?: string | null;
  payloadJson?: string | null;
  deadlineMinutes?: number;
  timeoutPolicy?: HumanTimeoutPolicy;
}): HumanRequestRow {
  const active = input.taskId ? getActiveRun(input.taskId) : null;
  const row = insertHumanRequest({
    sessionId: input.sessionId,
    kind: input.kind,
    title: input.title,
    prompt: input.prompt,
    taskId: input.taskId ?? null,
    runId: input.runId ?? null,
    optionsJson: input.optionsJson ?? null,
    payloadJson: input.payloadJson ?? null,
    deadlineAt:
      input.deadlineMinutes !== undefined ? Date.now() + input.deadlineMinutes * 60_000 : null,
    timeoutPolicy:
      input.timeoutPolicy ?? (input.kind === 'manual_action' ? 'escalate' : 'keep_waiting'),
  });
  if (active) enterWaitingHuman(input.taskId!);
  emitHumanChanged({ sessionId: input.sessionId, requestId: row.id, kind: 'inserted' });
  // S2：delegation-bound 任务时主进程桥据此外发 task.intervene（子进程 emit 经
  // forwardLifecycleEvents 第三通道转发；本地任务/未装配 no-op 零负担）
  emitRemoteIntervene({ kind: 'request_created', request: row });
  return row;
}

/**
 * 答复人工请求（tryAnswer 原子防双答，spec §6）：
 *   - 请求不存在 → 人话抛错；已答 / 已被顶替（cancelActiveRun / failRun superseded）
 *     → {disposition:'stale'}，零注入零投递（Review Focus #1：终态任务的迟到答复
 *     不惊动会话）
 *   - acceptance kind → 契约错（验收走 acceptTask / rejectTask 通道）
 *   - 投递目标（会话队长）所属插件在本工作空间已停用 → tryAnswer 之前抛 AgentUnavailableError
 *     （插件总闸 spec 2026-12-05-plugin-master-switch-agents §3.3 生效层，R17）：答复不落账——请求保持
 *     pending，任务 / run 不恢复，零注入零投递，tool_gate 的消费回调也不触发；三类请求一律生效，
 *     启用插件后再答复。会话没有队长时不拦（既有的「只落库 + 投递跳过」行为不变）
 *   - 请求仍 pending 但任务已终态的窗口（run 已终结、请求未绑 run 未被顶替）：
 *     答复照落 answered，但注入 / 投递 / 恢复全部跳过（disposition:'answered'——
 *     落账诚实，动作克制，Review Focus #1 后半）
 *   - kind 分派：tool_gate → 注册回调（无注册只记日志，答复仍落库）；
 *     question | manual_action → resumeFromWaiting + 【人工答复】系统消息注入投递
 */
export function answerHuman(
  requestId: string,
  answer: HumanAnswerInput,
  byNodeId: string,
): { disposition: 'answered' | 'stale' } {
  const req = getHumanRequest(requestId);
  if (!req) throw new Error(`人工请求 ${requestId} 不存在`);
  if (req.kind === 'acceptance') {
    throw new Error('acceptance 请求不走 answerHuman 通道——验收请走 acceptTask / rejectTask');
  }
  // 插件总闸：答复的投递目标是会话队长（human-answer-inject 的 resolveDeliveryTarget）——
  // 它所属插件在本工作空间已停用时，答复落账之前拒绝（tryAnswer 之后请求就是 answered 了）
  const blocked = sessionLeaderUnavailable(req.sessionId);
  if (blocked !== null) {
    throw new AgentUnavailableError(
      `该请求的接待智能体「${blocked.displayName}」所属插件在本工作空间已停用——启用插件后再答复`,
    );
  }

  const res = tryAnswer(requestId, JSON.stringify(answer), byNodeId);
  if (!res.ok) return { disposition: 'stale' };
  emitHumanChanged({ sessionId: req.sessionId, requestId, kind: 'answered' });

  // 上下文存活性（Review Focus #1）：无任务会话级请求恒活；有任务时须任务非终态
  // 且仍有活动 run，否则只落 answered 不注入 / 不投递 / 不回调
  const task = req.taskId ? getTask(req.taskId) : null;
  const active = req.taskId ? getActiveRun(req.taskId) : null;
  const live = !req.taskId || (task !== null && !isTerminal(task.status) && active !== null);

  if (req.kind === 'tool_gate') {
    if (!live) {
      logger.warn('tool_gate 答复到达时任务已终态——回调跳过', { requestId, taskId: req.taskId });
      return { disposition: 'answered' };
    }
    // 消费语义（2026-11-20 批准后续跑链）：回调返回 true = 沙箱在途等待方已接
    // （covered 轮询原地重执行，防双驱动不再投递）；false / 无注册回调 = 无人接
    // （db-pro 两段式——agent 回合已结束、答复躺在库里无人问）→ 与 question /
    // manual_action 同款【人工答复】注入 + 会话投递（无在途回合时开新回合），
    // agent 新回合轮询 status 续作
    const consumed = toolGateHandler ? toolGateHandler(req.id, answer) === true : false;
    if (!consumed) {
      if (humanAnswerDelivery) {
        humanAnswerDelivery(
          req.sessionId,
          humanAnswerBody(req.title, answer, { hasOptions: hasQuestionOptions(req.optionsJson) }),
        );
      } else {
        logger.warn('tool_gate 答复未消费且投递未装配（setHumanAnswerDelivery 未注册）——答复已落库', { requestId });
      }
    }
    return { disposition: 'answered' };
  }

  // question | manual_action
  if (!live) {
    logger.warn('人工答复到达时任务/run 已终态——注入与投递跳过', {
      requestId,
      taskId: req.taskId,
    });
    return { disposition: 'answered' };
  }
  // 只从等人体恢复（run 非 waiting_human 的窗口态不动 run——如已 submitted）
  if (req.taskId && active?.status === 'waiting_human') {
    resumeFromWaiting(req.taskId);
  }
  if (humanAnswerDelivery) {
    humanAnswerDelivery(
      req.sessionId,
      humanAnswerBody(req.title, answer, { hasOptions: hasQuestionOptions(req.optionsJson) }),
    );
  } else {
    logger.warn('【人工答复】注入未装配（setHumanAnswerDelivery 未注册）——答复已落库', {
      requestId,
    });
  }
  return { disposition: 'answered' };
}

// ── 写路径收敛服务面（Task 15，spec §9.3 十处逃生门收口）──
//
// 下列原语供原直调 transitionTaskStatus / updateTask({status}) 的调用方收敛：
// 状态写入全部经本模块（projectTaskStatus / transitionTaskStatus 单点），
// 调用方不得再触碰任务 status 字段。

/**
 * 任务取消的状态面单点（§9.3 行10，lifecycle.cancelTask / 归档级联消费）：
 * 有活动 run → cancelActiveRun（run cancelled + 未决非验收请求 superseded）；
 * 无 run（draft/pending/assigned 等未启动行）→ 投影 cancelled；
 * paused 行显式取消是用户动作——覆盖用户权威态（与 failRun 的静默跳过不同）。
 * 挂起人工请求联动 cancelled（cancelPendingByTask：任务取消即全部请求失效，
 * 含 acceptance——repo 现有 API 语义，不另造 superseded 通路）。
 * 进程级中止（abortTaskExecution）不在此——由 lifecycle.cancelTask 联动。
 */
export function markTaskCancelled(taskId: string, reason?: string): void {
  const task = getTask(taskId);
  if (!task) throw new Error(`task ${taskId} 不存在`);
  if (getActiveRun(taskId)) {
    cancelActiveRun(taskId, reason);
  }
  const after = getTask(taskId)!;
  if (after.status !== 'cancelled') {
    if (!canTransition(after.status, 'cancelled')) {
      throw new Error(`任务 ${taskId} status=${after.status}，不能取消`);
    }
    transitionTaskStatus(taskId, 'cancelled');
  }
  cancelPendingByTask(taskId);
}

/**
 * 会话级人工请求关闭单点（P2 停止切片 stopAll 步骤④，spec §8.2）：本会话全部
 * pending 人工请求置 cancelled——链绑的验收/提问/授权与 taskId=null 的队长
 * 提问两形态都按 session_id 命中；与本次会话无关的看板验收卡不在 scope。
 * 经 repo 的 cancelPendingBySession 落账（唯一写者纪律的单点出口——
 * RouterService 不直写 repo）。返回关闭条数（幂等：无 pending → 0）。
 */
export function closeSessionHumanRequests(sessionId: string): number {
  return cancelPendingBySession(sessionId);
}

/**
 * 任务失败的状态面单点（§9.3 行5，executor failQuietly / lifecycle kickoff
 * 失败 / dispatch 判死消费）：有活动 run → failRun；无 run 的排队行
 * （assigned/session_queued 目标失效等）→ errorMessage + 投影 failed
 * （终态行幂等 no-op，不抛——迟到失败不覆盖先落权威终态）。
 */
export function markTaskFailed(taskId: string, reason: string): void {
  const task = getTask(taskId);
  if (!task) throw new Error(`task ${taskId} 不存在`);
  if (getActiveRun(taskId)) {
    failRun(taskId, reason);
    return;
  }
  if (isTerminal(task.status)) return;
  updateTask(taskId, { errorMessage: reason, completedAt: Date.now() });
  projectTaskStatus(taskId, 'failed');
}

/**
 * 车道排队投影（消费面 ①-12/R6，executor 放行流程专用）：目标会话车道被占时
 * assigned → session_queued（放行边界内的服务单点写，不另立入口）。
 * 非法边静默跳过（投影守卫）——并发改态由兜底扫描重评估。
 */
export function markSessionQueued(taskId: string): void {
  projectTaskStatus(taskId, 'session_queued');
}

/**
 * 入队投影（消费面 ①-16/①-22，move 拖拽排队列 / activation #T 激活消费）：
 * draft/pending → assigned（放行面入口，executor 只认 assigned/session_queued）。
 */
export function enqueueTask(taskId: string): void {
  projectTaskStatus(taskId, 'assigned');
}

/**
 * 外派路由提级（消费面 ①-23，task:update 的 routing 改道消费）：draft → pending
 * （切非 local 路由时服务端派生提级）；非法边（非 draft）静默跳过。
 */
export function promoteDraftToPending(taskId: string): void {
  projectTaskStatus(taskId, 'pending');
}

/**
 * 中断续派（spec 2026-11-22 §4.4/§8——run/task 状态解耦的唯一定义特例）：
 * run 落 failed + outcome='interrupted' + endedAt；任务保持 in_progress 等
 * 队长 followup（ledgerInsertDispatch 的 followup 权威复位链路承接）。
 * 与 failRun 的区别：不投影任务终态、不 supersede 未决请求、不写 errorMessage。
 * 使用方：AgentRunner 判死收敛（exit(0) 回合边界）、boot 对账（重启中断）。
 */
export function interruptRunForRestart(taskId: string, reason: string): void {
  const active = getActiveRun(taskId);
  if (!active) return;
  updateRun(active.id, {
    status: 'failed',
    outcome: 'interrupted',
    endedAt: Date.now(),
    // reason 落 run 行留痕（cancelActiveRun 同款 rejectReason——Task 8 承接延后 minor）
    rejectReason: reason,
  });
  // 事件载荷（TaskRunChangedEvent）无 reason 字段——场景区分文本（§4.3 回合
  // 边界 / §4.4 重启对账）经结构化日志留痕
  logger.info('run 中断续派（interrupted）', { taskId, runId: active.id, reason });
  emitRunChanged(taskId, active.id, 'failed');
}

/**
 * 权威复位原语（§9.3 逃生门收敛后的服务内复位通道）：绕过状态机断言直写
 * 任务行——语义是「注册表 / 调度 / hub 权威镜像的权威决策覆写」而非生命周期
 * 转换（spec §3.4 修正案，旧直写路径的语义在服务内保留）。只供既有权威路径
 * 消费（调用点注释须注明权威来源）：
 *   - dispatch 账本 followup 复位（registry 复用链 id → in_progress + 新 run）
 *   - dispatch 账本入队复位（供应商并发闸门排队投影 → assigned、不建 run）
 *   - hub 远端介入桥的账本权威覆写（remote-intervene-bridge，T15 白名单豁免）
 *   - 其余生命周期转换一律走具名服务函数，不得借用本原语
 * （dispatch 启动对账曾是消费方——2026-11-22 调度线性化 §4.4 改中断续派后移除）
 */
export function authoritativeReset(taskId: string, patch: Partial<TaskRow> & { status: TaskStatus }): void {
  const task = getTask(taskId);
  if (!task) throw new Error(`task ${taskId} 不存在`);
  updateTask(taskId, patch);
}
