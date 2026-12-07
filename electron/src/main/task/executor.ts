// electron/src/main/task/executor.ts
//
// TaskExecutor —— 队列放行 + kickoff 注入（spec §5，方案 B）。
//
// 职责：
//   - admitOnce：全局并发 gate（count(in_progress) < maxConcurrentTasks）
//     → 按优先级/计划时间/创建时间取队首 assigned → 校验目标 → startTask
//     → 向执行会话注入 kickoff 消息；配额续跑的派发行在启动前按供应商并发上限
//     让位（launch 返回 false、行保持 assigned，见 isBlockedForResume 的调用点）；
//     接待者所属插件在本工作空间已停用的行同样原地等待（launch 首条判定，不转 failed——
//     插件总闸 spec 2026-12-05-plugin-master-switch-agents §3.3 生效层，判定在 task/reception）；
//     循环末尾 dispatchGate.pumpAll() 让闸门队列里等待的派发补位
//     （续跑落定后数据库口径的在跑数下降，闸门收不到事件，并发上限 spec §5.12）
//   - notify：写触发入口（100ms 去抖合并）——task 域写通道成功后调用
//   - start/stop：30s 兜底扫描定时器（丢失通知自愈；origin='dispatch' 的
//     assigned 行让位不拾起——续派上下文归 PM followup，配额续跑标记行除外，
//     供应商并发闸门的排队行（dispatchQueue 标记）同样排除，见 peekNextAssigned）
//
// 设计要点：
//   - kickoff 的消息发送通过 deps.sendKickoff 注入（runtime-init 接
//     sendUserMessage）——避免 executor → im/session-service → activation →
//     executor 的 import 环
//   - admitOnce 串行互斥（admitting 标志）：并发放行不超限
//   - 每次成功放行后重查 in_progress 数（以 DB 为准，不信任内存计数）
//   - 全状态在 DB：通知只是加速器，丢了有兜底扫描（与 task-broadcast 同构）
//   - dispatcher.ts 是 2.1 未接线预留（per-agent 并发 + 直启子进程模型），
//     本模块是全新会话驱动路径，互不相干
import { getDb } from '../storage/db';
import { getTask, type TaskRow } from '../storage/tasks/repo';
import { markSessionQueued, markTaskFailed } from './lifecycle-runs';
import { startTask } from './starter';
import { teamExists } from '../agent/team';
import { getSession } from '../storage/sessions/repo';
import { getGlobalSettings } from '../settings/crud';
import { isLaneOccupied } from '../agent/session-lane';
import { dispatchGate } from '../agent/dispatch-concurrency-gate';
import { isQuotaResumePending } from './quota-resume';
import { taskReceptionUnavailable } from './reception';
import { logger } from '../logger';

/** kickoff 注入依赖（runtime-init 装配时注入 sendUserMessage 包装） */
export interface ExecutorDeps {
  sendKickoff(input: {
    sessionId: string;
    /** kickoff 来源任务 id——车道注册依据（v2.3 spec §4.4 透传链） */
    taskId: string;
    body: string;
    mentionedInstanceIds?: string[];
  }): Promise<void>;
  /** 测试注入全局并发上限；缺省读 global_settings */
  getGlobalMax?(): number;
  /** 兜底扫描间隔（毫秒），默认 30s */
  sweepIntervalMs?: number;
  /** K10：新建执行会话后通知 renderer 刷新会话列表（经注入避 executor →
   * session-service → activation → executor 的 import 环） */
  onSessionListChanged?(): void;
}

const DEFAULT_SWEEP_MS = 30_000;
const NOTIFY_DEBOUNCE_MS = 100;
const PRIORITY_LABEL: Record<number, string> = { 1: '低', 5: '中', 10: '高' };

export class TaskExecutor {
  private deps: ExecutorDeps | null = null;
  private timer: NodeJS.Timeout | null = null;
  private notifyTimer: NodeJS.Timeout | null = null;
  private admitting = false;

  init(deps: ExecutorDeps): void {
    this.deps = deps;
  }

  start(): void {
    if (this.timer || !this.deps) return;
    const interval = this.deps.sweepIntervalMs ?? DEFAULT_SWEEP_MS;
    this.timer = setInterval(() => this.safeAdmit(), interval);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
  }

  /** 写触发入口：100ms 去抖合并后立即评估放行 */
  notify(): void {
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      this.safeAdmit();
    }, NOTIFY_DEBOUNCE_MS);
    this.notifyTimer.unref?.();
  }

  private safeAdmit(): void {
    void this.admitOnce().catch((err: unknown) => {
      logger.warn('executor 放行轮异常', { error: err instanceof Error ? err.message : String(err) });
    });
  }

  /** 放行一轮：串行互斥（防并发改行超限） */
  async admitOnce(): Promise<void> {
    if (!this.deps || this.admitting) return;
    this.admitting = true;
    try {
      // 末位 ?? 3 与 settings/crud 读侧默认对齐（GlobalSettings 类型上该字段可选）
      const max = this.deps.getGlobalMax?.() ?? getGlobalSettings().maxConcurrentTasks ?? 3;
      let slots = max - countInProgress();
      // 本轮已处理且未放行成功的候选，必须显式排除，否则同一候选会在 while 内被反复
      // 选中（持久性 DB 故障时热循环）。launch 返回 false 的六种来源：
      //   - 接待者所属插件在本工作空间已停用 → 仍 assigned 原地等待，留给下一轮（插件总闸）
      //   - 目标无效 → 已转 failed（自然出队）
      //   - 配额续跑让位（供应商并发已满，并发上限 spec §5.12）→ 仍 assigned，留给下一轮
      //   - 目标会话车道被占 → 已转 session_queued，等车道让路
      //   - startTask 抛错 → 仍 assigned，留给兜底扫描重试
      //   - kickoff 注入失败 → 已转 failed
      const skipped = new Set<string>();
      while (slots > 0) {
        const candidate = peekNextAssigned(slots, skipped);
        if (!candidate) break;
        const launched = await this.launch(candidate);
        if (!launched) {
          skipped.add(candidate.id); // 本轮跳过，留给兜底扫描 / 容量释放后的下一轮评估重试
          continue; // 不占槽 → 继续看下一候选
        }
        slots = max - countInProgress(); // 以 DB 为准重查
      }
      // 续跑任务结束时数据库口径的在跑数下降，闸门收不到事件；循环末尾对每个
      // 有排队条目的供应商重新评估一次容量，排队中的派发才能随后补位（spec §5.12）。
      dispatchGate.pumpAll();
    } finally {
      this.admitting = false;
    }
  }

  /** 单候选放行：接待者可用性 → 目标校验 → 配额续跑让位 → 车道 gate → startTask → kickoff。返回是否占槽 */
  private async launch(task: TaskRow): Promise<boolean> {
    // 插件总闸（spec 2026-12-05-plugin-master-switch-agents §3.3 生效层，U5）：接待者（指派成员 / 目标团队
    // 队长 / 目标会话队长）所属插件在本工作空间已停用 → 本轮跳过、行保持 assigned **原地等待**——
    // 不转 failed、不建会话、不 kickoff、不占全局槽；插件启用后的下一轮评估（30 秒兜底扫描 /
    // 任务域写触发的 notify）自然放行。先于目标校验：接待者行还在、只是暂时不能用，不是目标失效
    if (taskReceptionUnavailable(task)) {
      logger.info('executor 跳过：接待者所属插件在本工作空间已停用', { taskId: task.id });
      return false;
    }
    const invalid = validateTarget(task);
    if (invalid) {
      failQuietly(task.id, invalid);
      return false;
    }
    // 存量配额续跑行让位（并发上限 spec §5.12；调度入口已退役，仅兼容升级前排下的标记行）：
    // 带配额标记的派发行到点放行前，先看目标 agent
    // 所在供应商的有效在跑数是否已满。满了就跳过这一轮——行保持 assigned，由下一轮评估
    // 重试（任务结束时的 notifyExecutor、闸门归还名额时的监听，或 30 秒兜底扫描）。
    // 只对带配额标记的派发行生效：看板行不受影响；闸门排队行（dispatchQueue 标记）在
    // peekNextAssigned 就已排除，到不了这里。
    if (
      task.assigneeAgentId != null &&
      task.origin === 'dispatch' &&
      isQuotaResumePending(task.id) &&
      dispatchGate.isBlockedForResume(task.assigneeAgentId)
    ) {
      logger.info('配额续跑让位：供应商并发已满', {
        taskId: task.id,
        assigneeAgentId: task.assigneeAgentId,
      });
      return false;
    }
    // v2.3 会话车道（spec §4.3）：目标会话已有顶层活跃流（内存 ∪ DB 兜底）→
    // 任务转 session_queued 排队，return false 不占全局槽。无目标会话的任务
    // startTask 新建会话，车道必空不检查
    if (task.targetSessionId && isLaneOccupied(task.targetSessionId)) {
      // v2 收敛（消费面 R6/①-12）：车道排队投影走服务单点（非法边静默跳过，
      // 并发改态留给兜底扫描重评估）
      markSessionQueued(task.id);
      return false;
    }
    let executionSessionId: string;
    try {
      // 会话选择（2026-11-19 D9）：用户显式指定的会话最优先；其次复用任务行已有
      // 执行会话（循环续期实例继承上一轮会话——同一循环一条时间线；返工/续传
      // 同理同会话）；两者皆空才新建（starter 内建）
      const reuseSessionId = task.targetSessionId ?? task.executionSessionId ?? null;
      const result = await startTask(
        task.id,
        reuseSessionId !== null ? { executionSessionId: reuseSessionId } : undefined,
      );
      executionSessionId = result.executionSessionId;
      // K10：新建执行会话 → 通知 renderer 刷新列表（复用会话路径无需通知）
      if (result.createdNewRoom) this.deps?.onSessionListChanged?.();
    } catch (err) {
      // startTask 抛错（状态竞态 / 锁定冲突等）：留给兜底扫描重试，本轮跳过
      logger.warn('executor startTask 失败（跳过该候选）', {
        taskId: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    try {
      await this.deps!.sendKickoff({
        sessionId: executionSessionId,
        taskId: task.id,
        body: buildKickoffBody(task),
        mentionedInstanceIds: task.assigneeAgentId ? [task.assigneeAgentId] : undefined,
      });
    } catch (err) {
      failQuietly(task.id, `kickoff 注入失败: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    logger.info('executor 已放行任务', { taskId: task.id, executionSessionId });
    return true;
  }
}

function countInProgress(): number {
  const row = getDb()
    .prepare(
      // D4：origin='dispatch' 簿记行不占任务板并发槽（spec §3.3）
      `SELECT COUNT(*) AS n FROM tasks WHERE status='in_progress' AND origin <> 'dispatch'`,
    )
    .get() as { n: number };
  return row.n;
}

/** 队首候选：assigned / session_queued 按放行序（v2.3 车道队列并入），排除本轮已处理过的失败候选。
 * scheduled_at 闸门（spec 2026-09-30 §3.2）：NULL 或已到点（<= now）才有放行资格——
 * 未来时间的任务停在排队中，由 executor 30s 兜底扫描 + scheduler due-wakeup 到点捞起。
 * blocked 闸门（M3.3 spec §2.1）：存在未完成依赖（NOT EXISTS 半连接依赖边 ×
 * 依赖行状态 <> completed）的任务不进入放行——依赖完成（completed）后自然放行，
 * 与 scheduled_at 闸门正交（逐行过滤，非整池熔断）。
 * 委派行闸门（spec §5.1 不变量 7 'out' + D5 'in' 真委派行 + D7 peer 承接豁免）：
 *   排除两类 delegation 域驱动的行——
 *   - 'out'（本机外派镜像行，spec 原文恒排除；含 role 已戳 delegation_id 未挂的降级形态）；
 *   - 'in' 且 delegation_id 非空（hub 委派执行行，delegation-runner 驱动，打回重驱由
 *     worker 域 handleTaskRejected rework run 单点闭环——D5 E2E 实测钉死）。
 *   保留两类本地放行资格——
 *   - role='in' 但 delegation_id 未挂（P1 降级守卫 4c 裁定：判向过滤 out 专属，
 *     该形态无 hub 账本对应，本地语义完整）；
 *   - peer-draft 承接行（role NULL + delegation_id 挂 + 已指派三目标之一，
 *     D7 修复 2026-11-16 E2E 实测钉死）：1.10.0 superviseDrafts 监督器依赖本
 *     executor 快路径「安排即启动」推进 in_progress 才能接管上报——D5 期的
 *     delegation_id IS NULL 闸门曾误杀承接行致 peer 全链死锁（其「承接行无
 *     三目标列」前提与承接必指派目标的现实矛盾）。
 * dispatch 让位（P2 Task 5⑤，T3/T4 自报竞态）：origin='dispatch' 的 assigned
 *   行零拾起——验收打回等排队形态的续派上下文（打回理由/轮次）归 PM
 *   followup（registry 复位链），通用会话 kickoff 只会给子 agent 一个无上下文
 *   的空任务头、还与链驱动竞速双跑。**唯一例外**：配额续跑标记行（routing_json
 *   带 quotaRetryCount——旧配额自动续跑机器（2026-11-30 退役，仅存量行），
 *   runtime-init kickoff 分流走 resumeTask task-driven 收尾，2026-11-04 事故
 *   路径，回归锁 runtime-init-quota.test.ts）照常放行。
 *   供应商并发排队（spec 2026-11-28-dispatch-provider-concurrency §5.6，I5）：
 *   带 dispatchQueue 标记的行是供应商并发闸门的排队行，由闸门补位启动
 *   （ledgerStartDispatch），executor 不拾起——豁免分支追加 NOT LIKE
 *   dispatchQueue：先配额排队、后闸门排队的链即使残留旧 quotaRetryCount
 *  （入队写入已删，脏残留兜底），排队权也归闸门。 */
function peekNextAssigned(slots: number, skip: ReadonlySet<string>): TaskRow | null {
  const skipIds = [...skip];
  // 排除子句只拼接占位符（skip 内容是内部生成的任务 id，仍走参数绑定）
  const excludeClause =
    skipIds.length > 0 ? `AND t.id NOT IN (${skipIds.map(() => '?').join(',')})` : '';
  const rows = getDb()
    .prepare(
      `SELECT t.id FROM tasks t
       WHERE t.status IN ('assigned', 'session_queued') ${excludeClause}
       AND (t.origin <> 'dispatch'
            OR (t.routing_json LIKE '%"quotaRetryCount"%'
                AND t.routing_json NOT LIKE '%"dispatchQueue"%'))
       AND (t.delegation_role IS NULL
            OR (t.delegation_role <> 'out'
                AND (t.delegation_role <> 'in' OR t.delegation_id IS NULL)))
       AND (t.scheduled_at IS NULL OR t.scheduled_at <= ?)
       AND NOT EXISTS (
         SELECT 1 FROM task_dependencies d
         JOIN tasks dep ON dep.id = d.depends_on_task_id
         WHERE d.task_id = t.id AND dep.status <> 'completed'
       )
       ORDER BY t.priority DESC, COALESCE(t.scheduled_at, t.created_at) ASC, t.created_at ASC
       LIMIT ?`,
    )
    .all(...skipIds, Date.now(), Math.max(slots, 1)) as Array<{ id: string }>;
  for (const r of rows) {
    const t = getTask(r.id);
    if (t && (t.status === 'assigned' || t.status === 'session_queued')) return t; // SELECT 与读取间竞态防御
  }
  return null;
}

/** 目标有效性校验：返回错误文案（null = 通过）。spec §9 边界表 */
function validateTarget(task: TaskRow): string | null {
  if (task.assigneeAgentId) {
    const member = getDb()
      .prepare(
        `SELECT 1 FROM workspace_agent_members WHERE instance_id = ? AND workspace_id = ?`,
      )
      .get(task.assigneeAgentId, task.workspaceId);
    if (!member) return `指派 agent 已不在工作空间: ${task.assigneeAgentId.slice(0, 12)}`;
    return null;
  }
  if (task.targetTeamId && !teamExists(task.targetTeamId)) {
    return `目标团队已解散: ${task.targetTeamId.slice(0, 12)}`;
  }
  if (task.targetSessionId && !getSession(task.targetSessionId)) {
    return `目标会话不存在: ${task.targetSessionId.slice(0, 12)}`;
  }
  // 三目标列全空（手动 transition 产出的无目标 assigned 边角）：自动放行只会
  // 静默新建会话无人接待——明示失败，用户可在 UI 看到原因
  if (!task.targetTeamId && !task.targetSessionId) {
    return '任务无委派目标，无法自动执行';
  }
  return null;
}

/** 转 failed：markTaskFailed 服务单点（§9.3 行5，Task 15——有活动 run →
 *  failRun；排队行投影 failed）。吞错（任务可能已被并发改态），只留日志 */
function failQuietly(taskId: string, reason: string): void {
  try {
    markTaskFailed(taskId, reason);
    logger.warn('executor 候选转 failed', { taskId, reason });
  } catch (err) {
    logger.warn('executor 候选转 failed 失败（并发改态）', {
      taskId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 入场闭合义务段（turn reconciliation spec 2026-09-28 §3.3）。
 * 导出供委派简报契约测试直接断言。预防优于出口补救——T-060 的
 * complete_task 0 次调用说明模型不知道闭合是义务。
 */
/** 闭合义务段——实体在 kickoff-text（委派侧 run-policy 共用同一文案，纯常量模块） */
export { KICKOFF_CLOSURE_MANDATE } from './kickoff-text';
import { KICKOFF_CLOSURE_MANDATE } from './kickoff-text';

/** kickoff 消息体（spec §5.4；闭合义务段见 spec 2026-09-28 §3.3） */
export function buildKickoffBody(task: TaskRow): string {
  const lines = [`【任务启动】#${task.id} · ${task.title}`];
  if (task.description) lines.push('', task.description);
  const meta: string[] = [];
  if (PRIORITY_LABEL[task.priority]) meta.push(`优先级:${PRIORITY_LABEL[task.priority]}`);
  if (task.deadlineAt) meta.push(`截止:${new Date(task.deadlineAt).toLocaleString('zh-CN')}`);
  if (meta.length > 0) lines.push('', meta.join('　'));
  lines.push('', KICKOFF_CLOSURE_MANDATE);
  return lines.join('\n');
}

/** 模块级单例 + 写触发入口（全线统一 import 这两个） */
export const taskExecutor = new TaskExecutor();
export function notifyExecutor(): void {
  taskExecutor.notify();
}
