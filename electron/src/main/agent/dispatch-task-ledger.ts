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
  startRunFromQueue,
  completeDispatchChain,
  interruptRunForRestart,
} from '../task/lifecycle-runs';
import {
  handleQuotaFailureSettle,
  isQuotaLimitError,
  resetQuotaRetryCount,
} from '../task/quota-resume';
import { hasDispatchQueueMarker, withDispatchQueueMarker, withoutDispatchQueueMarker } from '../task/dispatch-queue-marker';
import { getActiveRun, updateRun } from '../storage/tasks/runs-repo';
import { countPendingNonAcceptanceByTask } from '../storage/tasks/human-requests-repo';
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

/** 成员行反查 workspace；解析失败记 warn 返回 null（调用方跳过投影）——两投影入口共用 */
function resolveWorkspaceOrWarn(taskId: string, subAssignmentId: string): string | null {
  const workspaceId = resolveWorkspaceId(subAssignmentId);
  if (!workspaceId) {
    logger.warn('dispatch 账本投影跳过：成员行缺失无法解析 workspace', {
      taskId,
      subAssignmentId,
    });
  }
  return workspaceId;
}

/** P3 §6.2 短标题（两投影入口共用）：title? 非空即用（slice(0,20) 硬截——泳道/
 *  看板 UI 展示上限）；缺省/空白回退截断简报（简报全文仍在 body，不塞标题） */
function deriveDispatchTitle(body: string, title?: string): string {
  return title !== undefined && title.trim().length > 0 ? title.slice(0, 20) : body.slice(0, 80);
}

/** id 与非 dispatch 任务行冲突的 warn（调用方跳过投影，防覆写用户任务行）——两投影入口共用 */
function warnNonDispatchConflict(taskId: string): void {
  logger.warn('dispatch 账本投影跳过：id 与非 dispatch 任务行冲突', { taskId });
}

/**
 * 终结上轮滞留的活动 run（needs_input 等人后重派形态）——cancelled + endedAt。
 * 两投影入口（insert 直启 / enqueue 排队）共用；updateRun 直写不归位
 * cancelActiveRun（T15 复核裁定 Task 18 B2）：cancelActiveRun 会连带投影任务
 * cancelled（发 taskStatusChanged/Completed 插件事件）再被权威复位覆写，产生
 * 「先取消再复活」的假事件序列；且顺序敏感：run 终结必须先于后续权威复位 /
 * startRun（单活动 run 唯一索引）——两处调用点都在同一段同步代码里紧邻其后，
 * 顺序保证不因抽取改变（P2 随 §14 收口重审）。
 */
function cancelLingeringRun(taskId: string, rejectReason: string): void {
  const lingering = getActiveRun(taskId);
  if (lingering) {
    updateRun(lingering.id, { status: 'cancelled', endedAt: Date.now(), rejectReason });
  }
}

/**
 * followup 权威复位的公共字段集合（两投影入口共用）：title 更新 + 清上轮终态
 * 残值（errorMessage/completedAt/submittedAt/acceptedAt）+ archivedAt: null
 * （2026-11-12 看板治理：终态簿记行可能已被手动归档——followup 复活运行链必须
 * 连带解除归档，否则复位后的行被归档隐藏、看板不可见）+ assignee 同步复位为本轮
 * 派发对象（Task 6 Step 0：AgentRunner hasWaitingDispatchWork 按 assignee_agent_id
 * 查询常驻判定——followup 复用链若改派他人，残留旧值会令常驻判定命中错误 agent）。
 */
function followupResetBasePatch(title: string, assigneeAgentId: string): Partial<TaskRow> {
  return {
    title,
    errorMessage: null,
    completedAt: null,
    submittedAt: null,
    acceptedAt: null,
    archivedAt: null,
    assigneeAgentId,
  };
}

/**
 * 显式清除排队标记（2026-11-29 评审裁定双保险之 (a)——标记只有入口没有出口的
 * 出口补全）：行存在、origin='dispatch' 且 routing_json 带 dispatchQueue 键时经
 * updateTask 原样透传去标记（不带 status 的既有写路，与 quota-resume
 * .resetQuotaRetryCount 同一条，不触碰写路径回归锁）。
 * 消费方=排队行离队的三个非启动出口（启动出口由 startRunFromQueue 自清）：
 *   - 启动对账排队段（重启时仍在排队 → failed，标记不清会在后续复活链残留）
 *   - ledgerFailDispatch / ledgerCancelDispatch（判死 / 取消落终态）
 * 幂等 no-op：无标记行（含全部存量行）零写入；try/catch 只 warn——兜底清理
 * 不得影响调用方的主投影（模块韧性纪律）。
 */
function stripDispatchQueueMarker(taskId: string): void {
  try {
    const row = getTask(taskId);
    if (!row || row.origin !== 'dispatch') return;
    if (!hasDispatchQueueMarker(row.routingJson)) return;
    updateTask(taskId, { routingJson: withoutDispatchQueueMarker(row.routingJson) });
  } catch (err) {
    logger.warn('dispatch 账本排队标记清除失败（不影响主投影）', {
      taskId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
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
    const workspaceId = resolveWorkspaceOrWarn(input.taskId, input.subAssignmentId);
    if (!workspaceId) return;
    const title = deriveDispatchTitle(input.body, input.title);
    const existing = getTask(input.taskId);
    if (existing) {
      if (existing.origin !== 'dispatch') {
        warnNonDispatchConflict(input.taskId);
        return;
      }
      // followup 链复用：权威复位（终态不可逆转换——registry 复用是权威重置
      // 而非生命周期转换，经 lifecycle-runs.authoritativeReset 服务单点）。
      // **禁 DELETE+reinsert**：迁移 555 行的触发器会在 tasks 行删除时把挂链
      // messages.task_id 置 NULL——followup 断链（首轮历史从重建器消失，
      // orchestration-e2e 实证）。
      // 滞留 run 终结与终态残值清理的裁定见 cancelLingeringRun /
      // followupResetBasePatch（与 ledgerEnqueueDispatch 共用）。
      // 权威来源：注册表链复用（authoritativeReset 服务单点要求调用点注明）。
      cancelLingeringRun(input.taskId, 'followup 重派复位');
      authoritativeReset(input.taskId, {
        status: 'in_progress',
        startedAt: Date.now(),
        // followup 复活兜底（2026-11-29 评审裁定双保险之 (b)）：行若带着排队标记到达
        // followup，**当且仅当**带标记时在复位补丁里一并去掉——不带标记时不加这个键，
        // 存量行的 routing_json 逐字不变（零行为变化锁 dispatch-task-ledger.test.ts）。
        // 这是 (a)（取消 / 判死 / 启动对账三处显式清标记，见 stripDispatchQueueMarker）
        // 的兜底：经账本出口离队的排队行——闸门排队后被 cancelChain / stopAll /
        // abort 取消再 followup、判死、重启对账——到这里之前标记已被 (a) 清掉，走的是
        // 下面的假分支；真分支只被「不经账本出口的离队」走到，例如任务级取消 / 暂停
        //（cancelTask 直接调 markTaskCancelled、settleChainForTaskUserAction 不投影
        // 排队行）、分组归档级联这类直接写行的路径留下的带标记行，或 (a) 将来新增出口
        // 时的漏网（回归锁：dispatch-task-ledger.test.ts「followup 复位去标记（(b) 的
        // 真分支）」）。残留标记会把复活后的 in_progress 行污染成「排队行」：再撞配额时
        // executor 谓词排除续跑行（后果 A），被打回时启动对账误标 failed（后果 B）。
        ...(hasDispatchQueueMarker(existing.routingJson)
          ? { routingJson: withoutDispatchQueueMarker(existing.routingJson) }
          : {}),
        ...followupResetBasePatch(title, input.subAssignmentId),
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
    // run #1 记账（§9.3 行1 前置：settle completed → completeDispatchChain
    // 需要活动 run）
    startRun(input.taskId, { trigger: 'initial', executionSessionId: input.sessionId });
  } catch (err) {
    logger.warn('dispatch 账本投影失败（不影响运行链）', {
      taskId: input.taskId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * enqueue 投影（供应商并发闸门，spec 2026-11-28-dispatch-provider-concurrency
 * §5.6）：派发被闸门排队时的账本行形态——**不建 run、不设 startedAt**，行以
 * assigned 停在放行面（泳道相位 queued 的数据源），routing_json 带 dispatchQueue
 * 标记（executor 由该标记排除拾起——I5；启动对账按它识别重启时仍在排队的行）。
 * 启动投影见 ledgerStartDispatch。
 * followup 复用链：先按 insert 同款终结滞留活动 run（reason 注明排队），再权威
 * 复位 assigned（不建 run）——routingJson 合并写入标记并删掉 quotaRetryCount
 * （withDispatchQueueMarker 内处理，A2：残留会让 executor 把行当配额续跑拾起）。
 */
export function ledgerEnqueueDispatch(
  input: DispatchLedgerInput & { queueProviderId: string | null },
): void {
  try {
    const workspaceId = resolveWorkspaceOrWarn(input.taskId, input.subAssignmentId);
    if (!workspaceId) return;
    const title = deriveDispatchTitle(input.body, input.title);
    const existing = getTask(input.taskId);
    if (existing) {
      if (existing.origin !== 'dispatch') {
        warnNonDispatchConflict(input.taskId);
        return;
      }
      // followup 复用：滞留 run 终结与残值清理同 insert 的裁定（共用助手）；
      // **禁 DELETE+reinsert** 同 insert（迁移 555 触发器断链）。
      cancelLingeringRun(input.taskId, 'followup 重派复位（排队）');
      // 权威来源：注册表链复用（dispatchRegistry 复用链的权威重置，与
      // ledgerInsertDispatch 的 followup 复位同源；authoritativeReset 服务单点
      // 要求调用点注明）。
      authoritativeReset(input.taskId, {
        status: 'assigned',
        startedAt: null,
        scheduledAt: null,
        routingJson: withDispatchQueueMarker(existing.routingJson, input.queueProviderId, Date.now()),
        ...followupResetBasePatch(title, input.subAssignmentId),
      });
      return;
    }
    insertTask({
      id: input.taskId,
      origin: 'dispatch',
      workspaceId,
      title,
      status: 'assigned',
      // creatorUserId NOT NULL——语义=派发者（PM agent），合成稳定标识即可
      creatorUserId: `agent:${input.pmAssignmentId}`,
      assigneeAgentId: input.subAssignmentId,
      executionSessionId: input.sessionId,
      sourceSessionId: input.sessionId,
      autoAccept: true,
    });
    // 排队标记落列：insertTask 写侧只认 routing canonical（routingJson 入参不落
    // 列——repo 契约，executor.test.ts 夹具注释同款裁定），经 updateTask 原样
    // 透传（配额续跑计数同一条写路）。insertTask→updateTask 同步连续无 await，
    // 与 startRunFromQueue 的顺序同理：不存在「assigned 且无标记」的拾取窗口。
    updateTask(input.taskId, {
      routingJson: withDispatchQueueMarker(null, input.queueProviderId, Date.now()),
    });
  } catch (err) {
    logger.warn('dispatch 账本排队投影失败（不影响运行链）', {
      taskId: input.taskId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 启动投影（供应商并发闸门补位，spec §5.6）：排队行真正启动时经
 * lifecycle-runs.startRunFromQueue 落定——行转 in_progress、建 run、去标记。
 * 账本投影失败只 warn 不阻塞启动（与模块韧性纪律一致——闸门的补位启动照跑，
 * 簿记断不得断运行链）。
 */
export function ledgerStartDispatch(taskId: string, sessionId: string): void {
  try {
    startRunFromQueue(taskId, { executionSessionId: sessionId });
  } catch (err) {
    logger.warn('dispatch 账本启动投影失败（不影响启动）', {
      taskId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * settle 投影（v2 写路径收敛，§9.3 行3 + 消费面 ①-5）：
 *   - completed → completeDispatchChain（「交回即完成」——提交与自动验收同事务
 *     落定、只发最终事件，不停 submitted；设计 2026-11-29-dispatch-chain-off-
 *     task-board §5.2/D1。行若已处 submitted 属不变量违例，warn 跳过零写入。
 *     任务上有未决的非验收请求时在同一事务里改绑会话级后照常落定，不转等待
 *     ——附录 D F-R2）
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
      // 另一 settle 入口（task-end）已排配额自动续跑，或行是供应商并发闸门的
      // 排队行——迟到失败钩子不覆盖排队行
      logger.info('dispatch 账本 settle：行在排队中（配额续跑或供应商并发队列），忽略失败投影', {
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
    // 「待验收」不可见（设计 2026-11-29-dispatch-chain-off-task-board §5.2）：
    // 行处于 submitted 即不变量违例——P1 起任何路径都不会让派发链停在 submitted
    // （交回即完成 + 迁移 089 清存量），同 run 的重复钩子也不该再见到它。对
    // 任何 outcome 一律 warn 跳过、零写入（闸在 usage 写之前，与旧幂等闸同位）
    if (row.status === 'submitted') {
      logger.warn('dispatch 账本 settle：派发链处于 submitted（不变量违例，设计 2026-11-29 §5.2），跳过', {
        taskId,
        outcome,
      });
      return;
    }
    // 终审 M-1：等待态幂等闸前置到 usage 写之前——run 已 waiting_human（裁决
    // 等待 / 提问等待）= 同 run 的重复回执，提前返回不再累积 usage（旧序先写
    // usage 再判等待，重复回执双计；模块头「已等人 → 不写」契约的原位落实。
    // 首次把 run 转入等待的是 needs_input 回执——此时 run 尚非等待态，照常写
    // usage 后由下方分支转等待；completed 分支自 F-R2 起不再转等待）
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
      // 交回即完成（2026-11-29 设计 §5.2/D1）：同步落定（提交与自动验收同事务，
      // 只发最终事件）；投影失败由外层既有 catch 记 warn——簿记断不断运行链。
      // 未决人工请求在先（整分支评审 F-R2，取代 T2-R3 的「转等待」）：不再转
      // 等待——落定的同一事务里把这些请求改绑为会话级（task_id / run_id 置空、
      // 仍 pending），链照常完成；答复因 task_id 为空而恒 live，照常送达主
      // agent，由主 agent 决定是否 followup。按任务计数判定，覆盖只绑 task 不
      // 绑 run 的落行形态（插件 humanGate 的 tool_gate 行）与绑在旧 run 上的
      // 问题卡。run 已在等待的形态到不了这里——上方「run 已等待中」幂等闸先返回
      completeDispatchChain(taskId, {
        summary: body?.slice(0, 200) ?? '编排链完成交付',
        rebindPendingRequests: countPendingNonAcceptanceByTask(taskId) > 0,
      });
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
    // 出口清除（评审裁定 (a)）：取消是排队行的常规离队出口，标记一并清掉
    //（无标记行幂等 no-op）
    stripDispatchQueueMarker(taskId);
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
    // 出口清除（评审裁定 (a)）：判死是排队行的离队出口之一，标记一并清掉
    //（无标记行幂等 no-op）
    stripDispatchQueueMarker(taskId);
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
 * 「从检查点恢复，而非重启」的业界共识。另加一类（并发闸门 spec 2026-11-28
 * §5.6）：带 dispatchQueue 标记的排队行 → failed + 里程碑（重启时仍在排队、
 * 未执行过）。幂等：无目标行时安静返回。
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
        insertBootInterruptMilestone(
          t,
          `【任务链中断】应用重启中断（可续派，taskId=${t.id}）——请队长 followup 续派`,
        );
      } catch (err) {
        logger.warn('启动对账单行失败（继续其余行）', {
          taskId: r.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // 供应商并发闸门排队行（spec 2026-11-28-dispatch-provider-concurrency §5.6）：
    // 仍带 dispatchQueue 标记的 assigned/session_queued 行说明重启时它还在排队、
    // 从未执行过——闸门队列（纯内存）与链表都已丢，标 failed + 里程碑提示队长
    // followup 续派（控制方裁定：不自动续排，与「重启中断可续派」同口径，不在
    // 用户没预期时自己跑起来）。识别按标记而非「assigned 且无 quotaRetryCount」
    // 的形态——rejectTask 打回后的派发行也是该形态，不能波及。
    const queuedRows = getDb()
      .prepare(
        `SELECT id FROM tasks WHERE origin = 'dispatch'
         AND routing_json LIKE '%"dispatchQueue"%'
         AND status IN ('assigned', 'session_queued')`,
      )
      .all() as Array<{ id: string }>;
    for (const r of queuedRows) {
      try {
        const t = getTask(r.id);
        if (!t || t.origin !== 'dispatch') continue;
        markTaskFailed(r.id, '应用重启时任务仍在供应商并发队列中，未开始执行（可续派）');
        // 出口清除（评审裁定 (a)）：排队行落终态时显式去标记——不清则标记残留，
        // 队长 followup 复活后污染复活链（后果 A/B，见 stripDispatchQueueMarker 注）
        stripDispatchQueueMarker(r.id);
        insertBootInterruptMilestone(
          t,
          `【任务链中断】应用重启时任务仍在排队，未执行（可续派，taskId=${t.id}）——请队长 followup 续派`,
        );
      } catch (err) {
        logger.warn('启动对账排队行单行失败（继续其余行）', {
          taskId: r.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    logger.info('dispatch 账本启动对账完成（中断可续派口径）', {
      interrupted: rows.length,
      queuedFailed: queuedRows.length,
    });
  } catch (err) {
    logger.warn('dispatch 账本启动对账失败（不阻塞启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 重启中断里程碑（spec §4.4 同款语义，范式照抄 agent-runner insertInterruptMilestone /
 * router-service persistChainReceipt 系统行）：向队长会话落一条 system 消息，提示
 * followup 续派。正文由调用方给定（重启中断 / 闸门排队中断两种口径共用本函数）。
 * 落库字段：sender='system' + insertMessage/pushSessionMessage 同路落库推送，
 * 携带 taskId（task_id 列 + 正文内嵌，泳道归属依赖）。
 * sessionId 两空则 warn 跳过；失败只 warn 不影响启动对账。
 */
function insertBootInterruptMilestone(t: TaskRow, body: string): void {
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
      body,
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
