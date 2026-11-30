// electron/src/main/agent/cycle-guard.ts
//
// 周期未决判定与问题包登记面（原 C2 Task 3「回合结束守卫」的保留半边）。
//
// 历史注记（Task 7 守卫退役，设计 2026-11-26-autonomous-leader-continuous-reply
// §6.6）：回合结束守卫（拦截计数 / GUARD_INTERCEPT_LIMIT / buildGuardInstruction /
// 子进程守卫查询与 cycle-guard-response 线协议）已随非阻塞模型整体退役——周期
// 闭合改挂主 agent 空闲边沿（RouterService.onPmIdle）。本模块保留的是闭合判定
// 与硬超时收口仍消费的两件：
//   1. 未决判定 listUndecidedCycleChains：按锚点链集逐链裁决周期视角三态——
//      已登记问题包（escalated）= 合法终态；队长已就该链向用户提问（P1
//      Task 9 接通，hasOpenLeaderQuestion）= 已表态并就地登记问题包；registry
//      in_flight（含 needs_input 裁决等待）= 未决；waiting_human 未登记
//      问题包 = 未决（等用户答复）；accepted / rejected / cancelled / failed =
//      已表态。链 settle 而任务行停在 submitted 是不变量违例（交回即完成后
//      生产不再产生——2026-11-29 设计 §5.2），warn 后按已表态处理
//   2. 问题包登记表（内存态，keyed by taskId）：队长主动升级（5.3 决议 A：
//      值得问用户的攒到周期末）与硬超时收口登记共用——登记即「周期视角合法
//      终态」（waiting_user）
//
// 消费方：cycle-lifecycle.endCycle（timeout 收口登记 / verdicts 兜底桶对账）、
// cycle-summary.buildCycleVerdicts（escalated 判定）、RouterService 空闲边沿
// 闭合判定与 awaitingLeaderChains 清单。
import { getTask } from '../storage/tasks/repo';
import { listByTask } from '../storage/tasks/human-requests-repo';
import { logger } from '../logger';
import { dispatchRegistry } from './dispatch-registry';
import { cycleTaskIds } from './cycle-state';
import type { AwaitingItem } from './receipt-delivery';

/** 未决链的周期视角状态（「在途 / 等队长裁决 / 等用户答复」三态——任务行
 *  submitted 不再是未决载体：交回即完成后生产不产生，历史残留按不变量违例
 *  warn 后按已表态处理，见 listUndecidedCycleChains） */
export type UndecidedChainState = 'in_flight' | 'waiting_leader' | 'waiting_user';

/** 未决链条目（闭合判定与硬超时收口消费——拦截指令已随回合结束守卫退役） */
export interface UndecidedChain {
  taskId: string;
  state: UndecidedChainState;
}

/**
 * 队长是否已就该链向用户发起**本周期内**待答复的提问（P1 Task 9 接进未决判定
 * 「队长主动升级」）。命中条件（listByTask 全部满足）：
 *   - kind = 'question'（request_human 队长代问的形态；tool_gate /
 *     manual_action / acceptance 不算——代问语义只归 question）
 *   - status = 'pending'（与 listPendingBySession 同一待答复口径——已答 /
 *     过期 / 顶替的行不再代表「等待中」）
 *   - payloadJson.cycleRef.cycleNo 与本周期一致（request_human 绑
 *     relatedTaskId 且会话周期 open 时写入，见 task-tools.ts
 *     requestHumanFromAgent；别的周期的旧提问不算）
 * payloadJson 缺席 / 损坏 / 无 cycleRef → 不算（错误路径不抛，按无命中处理）。
 */
export function hasOpenLeaderQuestion(taskId: string, cycleNo: number): boolean {
  for (const row of listByTask(taskId)) {
    if (row.kind !== 'question' || row.status !== 'pending') continue;
    if (row.payloadJson === null) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(row.payloadJson);
    } catch {
      continue; // 载荷损坏——按无周期引用处理，不抛
    }
    if (typeof payload !== 'object' || payload === null) continue;
    const cycleRef = (payload as Record<string, unknown>).cycleRef;
    if (typeof cycleRef !== 'object' || cycleRef === null) continue;
    if ((cycleRef as Record<string, unknown>).cycleNo === cycleNo) return true;
  }
  return false;
}

/**
 * 队长代问链的「判定即登记」收口（P4 测试补强⑩收口）：未决判定看到绑链待答复
 * question（周期号一致）就地登记问题包（source='leader'——与 5.3 决议 A 的
 * 周期内主动升级复用同一登记面）并报告已表态。判定与登记必须同点发生：
 * 拆开后「判为已表态不登记」会让汇总卡 verdicts / questionBundleRef 失去
 * escalated 渲染依据；幂等由登记面承接（重复判定保留首条登记，与第 1 步
 * 登记面同纪律）。
 * 注意：登记表残留该链**旧周期**条目时（登记按 taskId 全局去重），本函数的
 * registerCycleEscalation 为 no-op 但仍返回 true——「判为已表态」只保证该链
 * 有 leader 代问，不保证本周期有本路径的登记条目（既有行为，仅注释说明）。
 * @returns true = 该链已表态（队长已代问），调用方跳过未决收集
 */
function settleLeaderQuestionChain(taskId: string, sessionId: string, cycleNo: number): boolean {
  if (!hasOpenLeaderQuestion(taskId, cycleNo)) return false;
  registerCycleEscalation(taskId, {
    sessionId,
    cycleNo,
    source: 'leader',
    note: '队长已代问用户，等待答复',
  });
  return true;
}

/**
 * 逐链裁决周期链群的未决面（spec §6.1/§6.4）。判定序（先命中先判）：
 *   1. 问题包登记表命中且**周期号一致** → 已表态（escalated = 周期视角合法
 *      终态）——T3 minor 修正：登记按 taskId 全局去重，跨周期残留（链在旧
 *      周期升级、followup 重派进新周期）不算本周期已表态，否则新周期的
 *      未决链被旧登记误放行
 *   1.5 队长已就该链向用户提问（request_human 绑链、周期号一致的待答复
 *      question，P1 Task 9）→ 判为已表态并**就地登记**问题包（source='leader'
 *      ——收口函数 settleLeaderQuestionChain，判定与登记同点发生）
 *   2. registry in_flight → 未决（needs_input outcome = 等待队长裁决；
 *      其余 = 执行中未终局）
 *   3. registry done/cancelled → 看任务行：waiting_human = 未决（等待人工
 *      但未登记问题包——含 5.3 的 waiting_leader 语义）；submitted = 不变量
 *      违例（交回即完成后生产不产生），warn 后按已表态跳过；其余
 *      （completed=accepted / assigned=rejected 返工 / failed / cancelled）=
 *      已表态
 *   4. 链行缺失（账本投影缺口）→ 已表态 + warn（簿记缺口不楔死周期，
 *      兜底 sweeper 仍在）——与 hasOpenCycle「宁少周期不可断会话」同纪律
 */
export function listUndecidedCycleChains(sessionId: string, cycleNo: number): UndecidedChain[] {
  const undecided: UndecidedChain[] = [];
  for (const taskId of cycleTaskIds(sessionId, cycleNo)) {
    const escalated = escalationRegistry.get(taskId);
    if (escalated !== undefined && escalated.cycleNo === cycleNo) continue;
    // 队长主动升级（P1 Task 9）：队长已代问用户 → 判为已表态并登记问题包
    if (settleLeaderQuestionChain(taskId, sessionId, cycleNo)) continue;
    const chain = dispatchRegistry.get(taskId);
    if (chain && chain.status === 'in_flight') {
      undecided.push({
        taskId,
        state: chain.outcome === 'needs_input' ? 'waiting_leader' : 'in_flight',
      });
      continue;
    }
    const task = getTask(taskId);
    if (!task) {
      logger.warn('未决判定：链任务行缺失，按已表态处理（账本投影缺口）', {
        sessionId,
        cycleNo,
        taskId,
      });
      continue;
    }
    if (task.status === 'submitted') {
      // 交回即完成后链 settle 时任务行直达 completed——任务行停在 submitted
      // 只剩不变量违例（历史残留 / 写路径缺陷）。不进未决（按已表态处理），
      // warn 留痕不楔死周期；deriveLanePhase 的 submitted 相位仍保留（P3 清理）
      logger.warn('未决判定：派发链处于 submitted（不变量违例），按已表态处理', {
        sessionId,
        cycleNo,
        taskId,
      });
      continue;
    } else if (task.status === 'waiting_human') {
      // 未登记问题包的等待人工——spec §6.2 的 waiting_leader / waiting_user
      // 未登记两类共用此任务态，对闭合判定同为未决（登记面在第 1 步已分流）
      undecided.push({ taskId, state: 'waiting_user' });
    }
  }
  return undecided;
}

// === 投递队列的「等它处理的链」清单（设计 2026-11-26 §6.7） ===

/**
 * 周期内等待主 agent 处理（非在途）的链——listUndecidedCycleChains 中
 * `state = waiting_leader` 一类（in_flight 由 countInFlightCycleChains 单独
 * 计；waiting_user 等的是**用户**答复，不是「等它处理的链」——§6.7 清单只有
 * `待你裁决` 一种，不列，I-6）。
 * 消费方：叫起正文的清单行（ReceiptDelivery → buildBatchWakeBody /
 * buildExceptionWakeBody）。
 */
export function awaitingLeaderChains(sessionId: string, cycleNo: number): AwaitingItem[] {
  return listUndecidedCycleChains(sessionId, cycleNo)
    .filter((c): c is UndecidedChain & { state: 'waiting_leader' } => c.state === 'waiting_leader')
    .map((c) => ({ taskId: c.taskId, state: c.state }));
}

// === 拦截计数已退役（Task 7）：周期闭合改挂主 agent 空闲边沿，不再有
// 「连续拦截 → 升级闭合」路径；周期闭合的提醒标记由 RouterService 内存承载

// === 问题包登记表（内存态 keyed by taskId——判定面；卡片聚合归 C3 渲染层） ===

/**
 * 登记条目来源：close（endCycle timeout 未决链收口登记 + verdicts 兜底桶补登——
 * user 停止不登记，P2-R2）/ leader（队长周期内主动升级或代问判定就地登记）/
 * guard（升级闭合强制登记——守卫已退役，无生产写入者，历史数据兼容保留）
 */
export interface CycleEscalationEntry {
  sessionId: string;
  cycleNo: number;
  source: 'guard' | 'leader' | 'close';
  note: string;
  at: number;
}

const escalationRegistry = new Map<string, CycleEscalationEntry>();

/**
 * 登记问题包（幂等——重复登记保留首条）。登记即「周期视角合法终态」
 * （spec §6.4：escalated 链的 waiting_user 合法）。
 */
export function registerCycleEscalation(taskId: string, entry: Omit<CycleEscalationEntry, 'at'>): void {
  if (escalationRegistry.has(taskId)) return;
  escalationRegistry.set(taskId, { ...entry, at: Date.now() });
}

/**
 * 批量登记（endCycle timeout 未决链收口——升级闭合路径已随守卫退役）——返回
 * 本次新登记的 taskId 清单。source 形参默认值 'guard' 为退役来源的兼容保留：
 * 生产唯一调用点（cycle-lifecycle.endCycle b0 步）恒显式传 'close'，默认值
 * 不可达，仅为满足既有签名的测试/历史调用形态。
 */
export function registerCycleEscalations(
  sessionId: string,
  cycleNo: number,
  taskIds: string[],
  note: string,
  source: 'guard' | 'close' = 'guard',
): string[] {
  const registered: string[] = [];
  for (const taskId of taskIds) {
    if (escalationRegistry.has(taskId)) continue;
    registerCycleEscalation(taskId, { sessionId, cycleNo, source, note });
    registered.push(taskId);
  }
  return registered;
}

/** 链是否已登记问题包（跨周期口径——仅测试可观测面；未决判定见 listUndecidedCycleChains 第 1 步的周期号匹配） */
export function isChainEscalated(taskId: string): boolean {
  return escalationRegistry.has(taskId);
}

/** 会话（可限周期）维度的登记清单（测试与 Task 4 汇总卡消费） */
export function listCycleEscalations(
  sessionId: string,
  cycleNo?: number,
): Array<{ taskId: string } & CycleEscalationEntry> {
  const out: Array<{ taskId: string } & CycleEscalationEntry> = [];
  for (const [taskId, e] of escalationRegistry) {
    if (e.sessionId !== sessionId) continue;
    if (cycleNo !== undefined && e.cycleNo !== cycleNo) continue;
    out.push({ taskId, ...e });
  }
  return out;
}

/** 测试隔离：清空登记表（与 __resetCycleStateForTest 同批调用） */
export function __resetCycleGuardForTest(): void {
  escalationRegistry.clear();
}
