// electron/src/main/task/starter.ts
//
// 任务执行启动 + execution_room 决策树（B 子系统 B8）。
//
// 5 种启动机制的统一入口，决策 execution_room 后把任务推进 in_progress。
//
// 决策优先级（按 brief 关键设计点）：
//   1. 调用方显式传 executionSessionId → 用预设
//   2. createNewRoom=true → 强制创建新任务会话
//   3. task.targetTeamId 存在 → 团队执行会话（spec §5.3：成员=团队快照 + leader 标记）
//   4. task.targetSessionId 存在 → 锁定委派会话
//   5. task.sourceSessionId 存在 → 锁定 source_session（任务诞生的会话）
//   6. 都没 → 创建新会话（命名：任务 #T-XXX: 标题前 20 字）
//
// 锁定规则：任务一旦进入 in_progress，execution_session_id 不可改。
// 重新启动已 in_progress 的任务时：
//   - 若调用方传的 executionSessionId 与已锁定的不同 → 抛"锁定"错
//   - 否则幂等返回（不重复 transition，因为状态机 in_progress→in_progress 非法）
//
// v2.0 P1 Task 11：新建 execution 会话改写本地 sessions 表（kind='task_execution'），
// assignee 直接入 session_members——不再经 Matrix 建房/邀请（getOwnerMatrixClient 已无登录态）。
//
// Task 12 原子化：新建会话路径的三步写包（insertSession + addSessionMember +
// transitionTaskStatus）包在同一 SQLite 事务——任一步失败（典型：assignee 的 FK
// 不合法）整笔回滚，不留 orphan session / 半启动任务。
import { getDb } from '../storage/db';
import { getTask, transitionTaskStatus, type TaskRow } from '../storage/tasks/repo';
import { insertSession, addSessionMember, getSession } from '../storage/sessions/repo';
import { teamIdForSession } from '../agent/runtime-scope';
import { teamExists, expandTeamMembers, getTeamLeaderInstanceId } from '../agent/team';
import { captureTaskScanBaseline } from '../journal/baseline';
import { startRun } from './lifecycle-runs';
import { countRuns } from '../storage/tasks/runs-repo';
import { isQuotaResumePending } from './quota-resume';
import { logger } from '../logger';

export interface StartTaskResult {
  task: TaskRow;
  executionSessionId: string;
  createdNewRoom: boolean;
}

export interface StartTaskOpts {
  /** 显式指定 execution_room，优先级最高 */
  executionSessionId?: string;
  /** 强制新建会话，覆盖 source_session 锁定 */
  createNewRoom?: boolean;
}

/**
 * 启动任务：决策 execution_room + 转 in_progress + 锁定 execution_session_id。
 *
 * @throws task 不存在 / status 非法 / 已 in_progress 且 executionSessionId 冲突 / Matrix 操作失败
 */
export async function startTask(
  taskId: string,
  opts?: StartTaskOpts,
): Promise<StartTaskResult> {
  const task = getTask(taskId);
  if (!task) throw new Error(`task ${taskId} 不存在`);

  // 重新启动已 in_progress 任务：execution_room 锁定语义。
  // （状态机 in_progress → in_progress 非法，故幂等返回而非再 transition）
  if (task.status === 'in_progress') {
    if (
      opts?.executionSessionId &&
      task.executionSessionId &&
      opts.executionSessionId !== task.executionSessionId
    ) {
      throw new Error(
        `task ${taskId} 已锁定 execution_room=${task.executionSessionId}，不能改为 ${opts.executionSessionId}`,
      );
    }
    return {
      task,
      executionSessionId: task.executionSessionId ?? '',
      createdNewRoom: false,
    };
  }

  // 新启动：允许 assigned / pending / session_queued；draft 仅在有委派目标时放行
  // （K2：有目标的 draft 走 draft→assigned→in_progress 快捷路径——UI 手动
  // 启动草稿任务的唯一通道；无目标 draft 拒绝：手动放行只会建出无 agent
  // 的空会话，kickoff 无人接待，与 executor validateTarget 同语义。
  // v2.3：session_queued 与 assigned/pending 同为可启动起点——车道放行时
  // 从排队态直接进 in_progress（spec §3.1））
  const draftEligible = task.status === 'draft' && hasDelegationTarget(task);
  if (
    task.status !== 'assigned' &&
    task.status !== 'pending' &&
    task.status !== 'session_queued' &&
    !draftEligible
  ) {
    throw new Error(
      task.status === 'draft'
        ? `task ${taskId} 未指派委派目标，不能启动（请先编辑指派 agent / 团队 / 会话）`
        : `task ${taskId} status=${task.status}，不能启动（必须为 assigned / pending / session_queued）`,
    );
  }

  // 决策 execution_room + 三步写入，包在同一事务（Task 12 原子化）：
  // 预设 → createNewRoom → targetTeamId → source_session → 新建会话
  const result = getDb().transaction((o: StartTaskOpts): StartTaskResult => {
    let executionSessionId: string;
    let createdNewRoom = false;
    if (o.executionSessionId) {
      // 显式复用会话（D9 循环续期继承 / #T 就地激活 / 用户指定）：原语义直用
      //（activation 等调用方的会话必在其上下文存在；曾试加 getSession 校验回退
      // 新建——会把无会话测试路径与「显式 opts 优先」打破，2026-11-19 实测回归）
      executionSessionId = o.executionSessionId;
    } else if (o.createNewRoom) {
      executionSessionId = createNewTaskRoom(task);
      createdNewRoom = true;
    } else if (task.targetTeamId) {
      // v29 团队分支（spec §5.3）：事务内建执行会话 + 团队快照成员 +
      // leader is_leader 标记（kickoff 无 mention → 接待路由给 leader）
      if (!teamExists(task.targetTeamId)) {
        throw new Error(`目标团队不存在: ${task.targetTeamId}`);
      }
      executionSessionId = createTeamTaskRoom(task);
      createdNewRoom = true;
    } else if (task.targetSessionId) {
      // v29 会话目标：锁定委派会话（与 executor 显式传参路径同结果；
      // 缺此分支时手动启动会错误地新建会话，kickoff 落不到委派会话）
      if (!getSession(task.targetSessionId)) {
        throw new Error(`目标会话不存在: ${task.targetSessionId}`);
      }
      executionSessionId = task.targetSessionId;
    } else if (task.sourceSessionId) {
      executionSessionId = task.sourceSessionId;
    } else {
      executionSessionId = createNewTaskRoom(task);
      createdNewRoom = true;
    }

    // assignee 补进执行会话成员表（新建与复用路径统一）：kickoff 的 mention
    // 路由 / 接待判定都依赖 session_members——复用会话（显式 executionSessionId /
    // sourceSessionId）漏补会让 assignee 在执行会话里永远不可达。
    // addSessionMember 是 INSERT OR IGNORE：已在新房路径插过 / 会话已有该成员时幂等
    if (task.assigneeAgentId) {
      addSessionMember(executionSessionId, task.assigneeAgentId);
    }

    // K2：draft 快捷路径——先提升 assigned（状态机合法）再统一走
    // in_progress 转换；两步同事务，中途失败不留半启动状态
    if (task.status === 'draft') {
      transitionTaskStatus(taskId, 'assigned');
    }

    // 状态机转换 + 锁定 execution_room（assigned/pending → in_progress）
    // scheduledAt 一并清零（D1，2026-12-07 真机验收）：计划时间在真正开始执行时
    // 已被消费——不清的话，任务被打回回 assigned 后 executor 按 scheduled_at 闸门
    // （NULL 或已到点才放行）拾起，残留的未来计划时间把返工卡到对齐时刻。与排队
    // 行启动 startRunFromQueue 的「scheduledAt·errorMessage 清零」同口径
    const updated = transitionTaskStatus(taskId, 'in_progress', {
      executionSessionId,
      startedAt: Date.now(),
      scheduledAt: null,
    });

    // Task 9：run 记账——全部 →in_progress 生产流量都经 startTask，单点补
    // task_runs 初始 run；ensure 幂等（boot 重扫 / 双触发不重复建 run），
    // 嵌套事务自动降级 SAVEPOINT，与启动三步写同笔原子。
    // Task 15（§9.3 行7）：配额续跑排队行（routing_json 带 quotaRetryCount 信封）
    // 到点放行时 trigger='quota_retry'——与首跑 initial 区分，run 时间线可审计。
    // F3（2026-12-09 修复，验收 D7）：任务已有 run 再启动 = 返工——打回（rejectTask）
    // 只回 assigned 不建 run，设计（生命周期 spec §6.5）要求下次放行记 'rework'
    // （主进程此前只有远端干预桥写 rework，本机执行器 / 手动启动一律被记成 initial）。
    // 判断顺序不可反：配额续跑待放行优先（存量排队行的语义不因本修复变化）。
    // startRun 的幂等分支（已有活动 run 时直接返回、不新建）不吃这个判断——
    // 双触发 / 开机重扫时第二个调用拿回的是同一个 run，trigger 参数不生效
    startRun(taskId, {
      trigger: isQuotaResumePending(taskId)
        ? 'quota_retry'
        : countRuns(taskId) > 0
          ? 'rework'
          : 'initial',
      executionSessionId,
    });

    return { task: updated, executionSessionId, createdNewRoom };
  })(opts ?? {});

  // 任务起点基线捕获（未入账误归因根治，2026-09-29）：事务提交后、返回前同步
  // await——所有新启动路径（executor.launch / startTaskAndKickoff /
  // conflict-executor）都经本函数，单点覆盖全部 →in_progress 生产流量。
  // 必须先于 kickoff 派发：调用方在 startTask 返回后才注入 kickoff，异步捕获
  // 会让 agent 自己的写入污染基线（归因假阴性）。刻意放在事务外：git spawn
  // 耗时不确定，进事务会拉长 SQLite 写锁。capture 内部 best-effort 全路径
  // warn 不抛——捕获失败绝不阻塞任务启动（回退：无 meta 行 → 扫描走累计
  // 差集 + baselineAvailable=false）。workspaceDir 由 capture 经 workspaces
  // 存储自查（startTask 入参没有）。
  await captureTaskScanBaseline(task.workspaceId, taskId);

  logger.info('Task 已启动', {
    taskId,
    executionSessionId: result.executionSessionId,
    createdNewRoom: result.createdNewRoom,
    assignee: task.assigneeAgentId,
  });

  return result;
}

/** 委派目标三列任一非空——K1 落态决策 / K2 draft 启动资格 / 委派信息闭环 warning 判定的统一谓词
 *  （四处同义判定收敛为单点，语义漂移即 bug——终审 N1/M6） */
export function hasDelegationTarget(target: {
  assigneeAgentId?: string | null;
  targetTeamId?: string | null;
  targetSessionId?: string | null;
}): boolean {
  return target.assigneeAgentId != null || target.targetTeamId != null || target.targetSessionId != null;
}

/** 创建任务专属 execution 会话（本地 sessions 表行）。命名约定：任务 #T-XXX: 标题前 20 字。
 *  会话挂团（M-6 / 评审）：来源会话挂团则复制其 team_id——createNewRoom 分支（冲突
 *  fork）不再丢团队作用域，fork 出的执行会话照常解析到团队作用域（能力面一致）。 */
function createNewTaskRoom(task: TaskRow): string {
  const titlePrefix = task.title.slice(0, 20);
  const roomName = `任务 #${task.id}: ${titlePrefix}`;
  const row = insertSession({
    workspaceId: task.workspaceId,
    title: roomName,
    kind: 'task_execution',
    teamId: teamIdForSession(task.sourceSessionId ?? ''),
  });
  // assignee 是新建执行会话的唯一成员 → 标 leader（接待路由目标）：非 @ 消息
  // 只由 is_leader 成员接待，漏标会让用户在执行会话发言无人回应（静默落库）。
  // 后置统一补成员是 INSERT OR IGNORE，不会覆盖此处的 leader 标记。
  if (task.assigneeAgentId) {
    addSessionMember(row.id, task.assigneeAgentId, true);
  }
  return row.id;
}

/** 建团队执行会话：成员=团队快照展开，leader 加 is_leader=1（接待路由依据）；
 *  会话挂团队（team_id）——执行期按团队作用域装配能力（2026-12-01 团队作用域设计 §6.2） */
function createTeamTaskRoom(task: TaskRow): string {
  const titlePrefix = task.title.slice(0, 20);
  const row = insertSession({
    workspaceId: task.workspaceId,
    title: `任务 #${task.id}: ${titlePrefix}`,
    kind: 'task_execution',
    teamId: task.targetTeamId,
  });
  const leaderId = getTeamLeaderInstanceId(task.targetTeamId!);
  for (const m of expandTeamMembers(task.targetTeamId!)) {
    addSessionMember(row.id, m.instanceId, m.instanceId === leaderId);
  }
  return row.id;
}
