// electron/src/main/agent/dispatch-task-ledger.ts
//
// D4 账本与存储包（spec 2026-10-31-ledger-storage-package §3）：dispatch 链的
// tasks 表单向持久化投影。dispatchRegistry 仍是运行时真相源；本模块只把链
// 生命周期事件落为 origin='dispatch' 簿记行——看板可见、agent 三工具
// （read_task/list_tasks/read_task_progress）自动同源、重启后对账有据。
//
// 纪律：
//   - **单向**：registry → DB，DB 行永不反向驱动链
//   - **韧性**：投影失败只 logger.warn 绝不抛错——簿记断不得断运行链
//   - **幂等**：迟到/重复钩子 no-op（行不存在/状态已终态时安静返回）
//   - **id 单点**：行 id = 链 taskId 原样沿用（禁造第二 id——boundary 规则 1）
import { getDb } from '../storage/db';
import { getTask, insertTask, updateTask, type TaskRow } from '../storage/tasks/repo';
import { isTerminal } from '../storage/tasks/state-machine';
import { insertMessage } from '../storage/messages/repo';
import { parseAdjudicationBody } from './dispatch';
import {
  enterWaitingHuman,
  failRun,
  markTaskCancelled,
  markTaskFailed,
  requestHuman,
  authoritativeReset,
  startRun,
  submitRun,
  interruptRunForRestart,
} from '../task/lifecycle-runs';
import {
  handleQuotaFailureSettle,
  isQuotaLimitError,
  resetQuotaRetryCount,
} from '../task/quota-resume';
import { getActiveRun, updateRun } from '../storage/tasks/runs-repo';
import { countPendingNonAcceptance } from '../storage/tasks/human-requests-repo';
import { pushSessionMessage } from './stream-relay';
import { logger } from '../logger';

/** register 投影入参（routeDispatch 调用点手边的全部事实） */
export interface DispatchLedgerInput {
  taskId: string;
  /** dispatch 消息 body——子任务简报全文（title 缺省时截断 80 作任务标题） */
  body: string;
  /**
   * 泳道/看板短标题（P3 spec §6.2，dispatch 工具 title? 透传）：非空时落
   * task.title；缺省回退截断 body。简报本身已在 body / description，不动。
   */
  title?: string;
  pmAssignmentId: string;
  subAssignmentId: string;
  sessionId: string;
}

/** 成员行反查 workspace（投影行 workspace_id 的唯一来源） */
function resolveWorkspaceId(subAssignmentId: string): string | null {
  const row = getDb()
    .prepare('SELECT workspace_id FROM workspace_agent_members WHERE instance_id = ?')
    .get(subAssignmentId) as { workspace_id?: string } | undefined;
  return typeof row?.workspace_id === 'string' ? row.workspace_id : null;
}

/**
 * register 投影：直插 in_progress + run #1 记账 + auto_accept=1（spec §6.9
 * dispatch 簿记行强制自动验收——082 迁移对存量行的口径，spawn 侧同语义）。
 * 绕开 draft→assigned 放行面（executor 只认 assigned/session_queued，天然隔离）。
 * followup 链复用（同 taskId 下一轮派发）时权威复位（completed 终态不可逆转换
 * ——registry 复用是权威重置，authoritativeReset 服务单点；禁 DELETE：迁移 555
 * 触发器会把挂链 messages.task_id 置 NULL 断链）+ 新 run 记账。
 */
export function ledgerInsertDispatch(input: DispatchLedgerInput): void {
  try {
    const workspaceId = resolveWorkspaceId(input.subAssignmentId);
    if (!workspaceId) {
      logger.warn('dispatch 账本投影跳过：成员行缺失无法解析 workspace', {
        taskId: input.taskId,
        subAssignmentId: input.subAssignmentId,
      });
      return;
    }
    // P3 §6.2 短标题：dispatch 工具 title? 非空即用（slice(0,20) 硬截——泳道/
    // 看板 UI 展示上限）；缺省/空白回退截断简报（既有逻辑零变化——简报全文
    // 仍在 body，不塞标题）
    const title =
      input.title !== undefined && input.title.trim().length > 0
        ? input.title.slice(0, 20)
        : input.body.slice(0, 80);
    const existing = getTask(input.taskId);
    if (existing) {
      if (existing.origin !== 'dispatch') {
        logger.warn('dispatch 账本投影跳过：id 与非 dispatch 任务行冲突', { taskId: input.taskId });
        return;
      }
      // followup 链复用：权威复位（终态不可逆转换——registry 复用是权威重置
      // 而非生命周期转换，经 lifecycle-runs.authoritativeReset 服务单点）。
      // **禁 DELETE+reinsert**：迁移 555 行的触发器会在 tasks 行删除时把挂链
      // messages.task_id 置 NULL——followup 断链（首轮历史从重建器消失，
      // orchestration-e2e 实证）。
      // archivedAt: null（2026-11-12 看板治理）：终态簿记行可能已被手动归档——
      // followup 复活运行链必须连带解除归档，否则复位后的 in_progress 行被归档
      // 隐藏、看板不可见。completedAt/submittedAt/acceptedAt 清上轮终态残值
      //（updateTask 全字段直写）；上轮滞留的活动 run（needs_input 等人后重派）
      // 一并 cancelled 终结——否则 startRun ensure 语义复用旧 run，settle 的
      // submitRun 会撞 run 状态机非法边（waiting_human → submitted 不通）。
      // T15 复核裁定（Task 18 B2）：此处 updateRun 直写不归位 cancelActiveRun——
      // cancelActiveRun 会连带投影任务 cancelled（发 taskStatusChanged/Completed
      // 插件事件）再被下方 authoritativeReset 覆写为 in_progress，产生「先取消
      // 再复活」的假事件序列；且顺序敏感：run 终结必须先于 startRun（单活动 run
      // 唯一索引），拆到服务函数即失去同段顺序保证。保留直写（P2 随 §14 收口重审）
      const lingering = getActiveRun(input.taskId);
      if (lingering) {
        updateRun(lingering.id, {
          status: 'cancelled',
          endedAt: Date.now(),
          rejectReason: 'followup 重派复位',
        });
      }
      authoritativeReset(input.taskId, {
        status: 'in_progress',
        title,
        errorMessage: null,
        startedAt: Date.now(),
        completedAt: null,
        submittedAt: null,
        acceptedAt: null,
        archivedAt: null,
        // assignee 同步复位为本轮派发对象（Task 6 Step 0：AgentRunner
        // hasWaitingDispatchWork 按 assignee_agent_id 查询常驻判定——followup
        // 复用链若改派他人，残留旧值会令常驻判定命中错误 agent）
        assigneeAgentId: input.subAssignmentId,
      });
      startRun(input.taskId, { trigger: 'initial', executionSessionId: input.sessionId });
      return;
    }
    insertTask({
      id: input.taskId,
      origin: 'dispatch',
      workspaceId,
      title,
      status: 'in_progress',
      // creatorUserId NOT NULL——语义=派发者（PM agent），合成稳定标识即可
      creatorUserId: `agent:${input.pmAssignmentId}`,
      assigneeAgentId: input.subAssignmentId,
      executionSessionId: input.sessionId,
      sourceSessionId: input.sessionId,
      startedAt: Date.now(),
      autoAccept: true,
    });
    // run #1 记账（§9.3 行1 前置：settle completed → submitRun 需要活动 run）
    startRun(input.taskId, { trigger: 'initial', executionSessionId: input.sessionId });
  } catch (err) {
    logger.warn('dispatch 账本投影失败（不影响运行链）', {
      taskId: input.taskId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * settle 投影（v2 写路径收敛，§9.3 行3 + 消费面 ①-5）：
 *   - completed → submitRun（P2 验收归属 spec §5.4：origin='dispatch' 提交后
 *     停在 submitted，验收权归队长——原投 PM【待验收】通道已随 P4 清场退役）
 *   - failed → failRun（errorMessage=body）
 *   - needs_input → 裁决分流（P2）：body 含 adjudication 载荷 → enterWaitingHuman
 *     （裁决路由，PM 投递在 router-service 侧）；否则 requestHuman（question
 *     用户卡，body 作 prompt；任务投影 waiting_human——等人语义归 HITL 链）
 * 配额受限失败（429 + 配额措辞，2026-11-04 事故）例外：不落终态 failed——
 * handleQuotaFailureSettle 排 assigned + scheduled_at 自动续跑（既有 executor
 * 放行链），连续 3 次预算耗尽后回落终态（人工介入）。
 *
 * R3 真实 token 遥测（2026-11-05）：usage（子 agent 本轮运行累计的 provider
 * 上报值）在两处读-改-写累积进 actual_tokens——服务调用前独立累积与配额排队
 * 分支（排队不落终态，但本轮消耗已发生，不写即随续跑轮丢失）；幂等跳过分支
 * （行已终态/已提交/已等人）不写——那是同一 run 的重复钩子，写入即双计。
 */
export function ledgerSettleDispatch(
  taskId: string,
  outcome: 'completed' | 'failed' | 'needs_input',
  body?: string,
  usage?: { promptTokens: number; completionTokens: number },
): void {
  try {
    const row = getTask(taskId);
    if (!row || row.origin !== 'dispatch') return;
    // paused 行：用户权威态（§6.6）——迟到 settle 不覆盖（含不动 run：
    // submitRun/requestHuman 会推进 run 状态，与旧「canTransition 预检跳过」同效）
    if (row.status === 'paused') {
      logger.info('dispatch 账本 settle：行已暂停（用户权威态），跳过', {
        taskId,
        outcome,
      });
      return;
    }
    if (outcome === 'failed' && (row.status === 'assigned' || row.status === 'session_queued')) {
      // 另一 settle 入口（task-end）已排配额自动续跑——迟到失败钩子不覆盖排队行
      logger.info('dispatch 账本 settle：行已排队配额自动续跑，忽略失败投影', {
        taskId,
        status: row.status,
      });
      return;
    }
    if (outcome === 'failed' && body !== undefined && isQuotaLimitError(body)) {
      const quotaOutcome = handleQuotaFailureSettle(taskId, row, body);
      if (quotaOutcome !== 'fallthrough') {
        // 配额排队（非终态）：本轮 usage 仍真实发生——独立 updateTask 累积
        // （只触碰 actualTokens，routing_json 原样保留，配额计数不受影响）
        if (usage) {
          updateTask(taskId, {
            actualTokens: (row.actualTokens ?? 0) + usage.promptTokens + usage.completionTokens,
          });
        }
        return; // scheduled / pending：不落终态
      }
    }
    // 非配额结局（成功 / needs_input / 非配额失败 / 配额预算耗尽）——连续计数清零
    resetQuotaRetryCount(taskId);
    if (isTerminal(row.status)) {
      // 幂等 + 迟到钩子不覆盖先落的权威终态（2026-11-11 会话停止竞速实录：
      // cancel 投影先行落 cancelled，子进程退出前的 failed settle 迟到）——
      // info 跳过；真正的投影异常仍走下方 catch 兜底
      logger.info('dispatch 账本 settle：行状态无法承接本钩子，跳过', {
        taskId,
        rowStatus: row.status,
        outcome,
      });
      return;
    }
    // P2 验收归属前置幂等闸（spec 2026-11-22-dispatch-scheduling §5.4）：行已
    // 提交待验收（submit_task 工具侧或上一条 task_reply 先行）——同 run 重复
    // 钩子到此为止，usage 不双计（模块头「已提交 → 不写」契约的原位落实；
    // 旧「提交即验收直达 completed」下该场景由上方终态分支吸收）
    if (outcome === 'completed' && row.status === 'submitted') return;
    // 终审 M-1：等待态幂等闸前置到 usage 写之前——run 已 waiting_human（闸拦转
    // 等待 / 裁决等待 / 提问等待）= 同 run 的重复回执，提前返回不再累积 usage
    //（旧序先写 usage 再判等待，重复回执双计；模块头「已等人 → 不写」契约的
    // 原位落实。首次转等待的回执不受影响——此时 run 尚非等待态，照常写 usage
    // 后由下方分支转等待）
    if (getActiveRun(taskId)?.status === 'waiting_human') {
      logger.info('dispatch 账本 settle：run 已等待中，重复回执幂等跳过（usage 不再累积）', {
        taskId,
        outcome,
      });
      return;
    }
    // usage 累积先行（服务函数不透传 extraPatch；非状态副作用字段独立落账——
    // 跳过分支已在上方返回，同一 run 的重复钩子不双计）
    if (usage) {
      updateTask(taskId, {
        actualTokens: (row.actualTokens ?? 0) + usage.promptTokens + usage.completionTokens,
      });
    }
    if (outcome === 'completed') {
      // P2 Task 5③ submitRun 闸拦修复（诊断实录 L555-563 的 warn-drop）：子 agent
      // 回合内尚有未决人工请求（manual_action/question 挂 run）时提交闸必拦——
      // 旧实现仅 warn 丢回执，run 悬在 running 无人驱动。改为转等待：run →
      // waiting_human（lifecycle-runs 单写者，任务投影由其落定）——答复后经既有
      // resume 链续跑，交付语义由下一轮 settle/submit 承接
      const active = getActiveRun(taskId);
      if (active && countPendingNonAcceptance(active.id) > 0) {
        // 上方前置闸已保证此处 run 非等待态——直达转等待
        enterWaitingHuman(taskId);
        logger.info('dispatch 账本 settle 回执转等待：未决请求在先', { taskId });
        return;
      }
      void submitRun(taskId, { summary: body?.slice(0, 200) ?? '编排链完成交付' }).catch(
        (err: unknown) => {
          logger.warn('dispatch 账本 settle 提交验收失败（不影响运行链）', {
            taskId,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      );
      return;
    }
    if (outcome === 'failed') {
      // 子 agent task_end 失败回执——agent 声明类结局（spec §8）
      failRun(taskId, body?.slice(0, 200) ?? '编排链失败', 'agent_reported_failure');
      return;
    }
    // needs_input 分流（P2 裁决路由，spec 2026-11-22-dispatch-scheduling-p2 §5.3；
    // 2026-11-26 投递队列接线后投递形态再更新）：body 可解析出 adjudication{title,prompt,options}
    // → 裁决路由：run → enterWaitingHuman（lifecycle-runs 单写者；任务 waiting_human
    // 投影由其落定）+ PM 投递由 router-service.deliverReceipt 统一承接
    //（落统一回执行 + 投递队列例外立即投递——旧 deliverAdjudicationToPm 专用
    // steer 直投已退役）。**不创建 human_requests 行**——队长不是
    // human，不占用户请求面
    //   - 无 adjudication 结构（存量链 / 异常防御）→ 旧行为：requestHuman
    //     question 用户卡；run waiting_human 由 requestHuman 内部 enterWaitingHuman
    //     落定。重复钩子幂等已由上方前置闸承接（run 等待中即返回，不再建卡）
    const adjudication = outcome === 'needs_input' ? parseAdjudicationBody(body) : undefined;
    const sessionId = row.executionSessionId ?? row.sourceSessionId;
    if (outcome === 'needs_input' && adjudication) {
      enterWaitingHuman(taskId);
      return;
    }
    if (!sessionId) {
      logger.warn('dispatch 账本 settle：needs_input 行无会话，无法生成人工请求', { taskId });
      return;
    }
    requestHuman({
      sessionId,
      kind: 'question',
      title: `#${taskId} 等待人工输入`,
      prompt: body ?? '子任务需要人工输入',
      taskId,
    });
  } catch (err) {
    logger.warn('dispatch 账本 settle 投影失败（不影响运行链）', {
      taskId,
      outcome,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** cancel 投影（routeAbortDispatch / stopAll / cancelChain 三入口共用）。
 * 取消是非配额结局——连续配额计数清零。 */
export function ledgerCancelDispatch(taskId: string): void {
  try {
    const row = getTask(taskId);
    if (!row || row.origin !== 'dispatch') return;
    if (row.status === 'cancelled') return;
    if (isTerminal(row.status) || row.status === 'paused') {
      // 同 settle 预检语义（2026-11-11）：迟到取消不覆盖先落的权威终态；
      // paused 是用户权威态（§6.6），取消动作留给用户显式裁决
      logger.info('dispatch 账本 cancel：行状态无法承接本钩子，跳过', {
        taskId,
        rowStatus: row.status,
      });
      return;
    }
    resetQuotaRetryCount(taskId);
    // v2 收敛（§9.3 行10）：markTaskCancelled——有活动 run → cancelActiveRun
    //（run cancelled + 未决请求 superseded），排队行（无 run）直接投影 cancelled
    markTaskCancelled(taskId, '编排链取消');
  } catch (err) {
    logger.warn('dispatch 账本 cancel 投影失败（不影响运行链）', {
      taskId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 按任务 ID 计数账本（journal_entries）行——dispatch 回执计数读真的降级数据源
 * （2026-11-04：审计 task_id 接线前的存量链 / 纯文件变更任务，回据账本实数报
 * 「文件变更 N 处」）。永不抛错：查询失败降级返回 0 并 warn（同 countToolCallsForTask 纪律）。
 */
export function countJournalChangesForTask(taskId: string): number {
  try {
    const row = getDb()
      .prepare('SELECT COUNT(*) AS n FROM journal_entries WHERE task_id = ?')
      .get(taskId) as { n: number } | undefined;
    return row?.n ?? 0;
  } catch (err) {
    logger.warn('journal_entries 任务维度计数失败（回执计数降级为 0）', {
      taskId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

/** sweepDead 判死投影 → failed + 判死原因（非配额结局——连续配额计数清零） */
export function ledgerFailDispatch(taskId: string, reason: string): void {
  try {
    const row = getTask(taskId);
    if (!row || row.origin !== 'dispatch') return;
    if (row.status === 'failed') return;
    if (isTerminal(row.status) || row.status === 'paused') {
      // 同 settle 预检语义（2026-11-11）：判死投影不覆盖先落的权威终态；
      // paused 是用户权威态（§6.6）
      logger.info('dispatch 账本判死：行状态无法承接本钩子，跳过', {
        taskId,
        rowStatus: row.status,
      });
      return;
    }
    resetQuotaRetryCount(taskId);
    // v2 收敛（§9.3 行5）：markTaskFailed——有活动 run → failRun，排队行投影 failed
    markTaskFailed(taskId, reason.slice(0, 200));
  } catch (err) {
    logger.warn('dispatch 账本判死投影失败（不影响运行链）', {
      taskId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 启动对账（调度线性化 spec §4.4）：registry 纯内存，重启必空——但**不再批量判死**。
 * 三分法：waiting_human / paused 用户权威态原样保留（答复/恢复照常走 followup，
 * 本函数对它们零触碰）；in_progress（active round 被重启打断）→ run 落
 * failed/outcome=interrupted（任务保持 in_progress）+ 队长会话落里程碑提示
 * followup 续派（ledgerInsertDispatch 的 followup 权威复位链路承接）——对齐
 * 「从检查点恢复，而非重启」的业界共识。幂等：无目标行时安静返回。
 */
export function reconcileDispatchTasksAtBoot(): void {
  try {
    const rows = getDb()
      .prepare(`SELECT id FROM tasks WHERE origin = 'dispatch' AND status = 'in_progress'`)
      .all() as Array<{ id: string }>;
    for (const r of rows) {
      try {
        const t = getTask(r.id);
        if (!t || t.origin !== 'dispatch' || t.status !== 'in_progress') continue;
        interruptRunForRestart(r.id, '应用重启，编排链中断（可续派）');
        insertBootInterruptMilestone(t);
      } catch (err) {
        logger.warn('启动对账单行失败（继续其余行）', {
          taskId: r.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    logger.info('dispatch 账本启动对账完成（中断可续派口径）', { interrupted: rows.length });
  } catch (err) {
    logger.warn('dispatch 账本启动对账失败（不阻塞启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 重启中断里程碑（spec §4.4 同款语义，范式照抄 agent-runner insertInterruptMilestone /
 * router-service persistChainReceipt 系统行）：向队长会话落一条 system 消息，提示
 * followup 续派。落库字段：sender='system' + insertMessage/pushSessionMessage
 * 同路落库推送，携带 taskId（task_id 列 + 正文内嵌，泳道归属依赖）。
 * sessionId 两空则 warn 跳过；失败只 warn 不影响启动对账。
 */
function insertBootInterruptMilestone(t: TaskRow): void {
  try {
    const sessionId = t.sourceSessionId ?? t.executionSessionId ?? null;
    if (!sessionId) {
      logger.warn('重启中断里程碑跳过：任务无可用会话落点', { taskId: t.id });
      return;
    }
    const message = insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: `【任务链中断】应用重启中断（可续派，taskId=${t.id}）——请队长 followup 续派`,
      taskId: t.id,
    });
    pushSessionMessage(message); // 随落库实时推送 renderer（与回执行同契约）
  } catch (err) {
    logger.warn('重启中断里程碑落库失败（不影响启动对账）', {
      taskId: t.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
