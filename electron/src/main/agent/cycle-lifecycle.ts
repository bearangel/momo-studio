// electron/src/main/agent/cycle-lifecycle.ts
//
// 对话周期模型 C1 Task 5：周期中止与硬超时（spec §5.4）。
//
// 职责三件：
//   1. endCycle(sessionId, reason)——周期闭合的唯一执行体（闭合路径〔用户停止 /
//      硬超时 / Task 7 起的空闲边沿 natural〕都经此）：
//      a. 幂等门（hasOpenCycle）——closed 后二次调用 no-op
//      b0. 未决链收口登记（仅 timeout——P2 停止切片改写：user = 停止不登记，
//          未收口链 verdict 一律 interrupted；natural 由空闲边沿闭合前置判定）
//      b. abort 周期内在途链（复用 routeAbortDispatch 族三件套：registry
//         cancel + 账本投影 + 按 subStreamSessionId 广播 abortStream）——
//         user（急停）与 timeout（到点）中止全部在途链；natural（空闲边沿
//         闭合）放过本周期已有队长待答复问题的链（AL-R35，设计 §6.6）
//      c. 队长 steer 注入 cycle_ended 标记（仅 timeout——P2 起停止不注入聚合
//         标记，T3 注入通道真实形状：injectKind='user_note' + 第 5 载荷字段
//         cycleEnded）——子进程挂起批 race resolve 为
//         {"status":"cycle_ended","reason"}，回合进入聚合（部分结果语境）
//      d. cycle-closed 通知广播——子进程 applyCycleClosed 清 cycleSessions，
//         下一次同会话 dispatch 恢复 stage 超时语境（T2 评审 Important 门禁项）
//      e. updateCycleAnchorStatus closed + 取消该周期硬超时定时器
//   2. 硬超时看门狗——锚点落库时 arm（settings cycle_hard_timeout_min，默认 60，
//      0=关），到点 endCycle('timeout')；timer unref；endCycle 与超时共用取消逻辑
//   3. boot 孤儿锚点收口——周期开启后崩溃且永无后续的 open 锚点会让 hasOpenCycle
//      永真（用户消息永远走注入回落，退化）——RouterService.start() 扫描「无在途
//      链且超时已过」的孤儿直接 closed + warn（Review Focus ③ 最后一层）
//
// 协议选择（报告备查）：子进程周期语境闭合走独立 IPC 消息 type='cycle-closed'
//（{sessionId, cycleNo}——与 cycle-context 对称的形状校验），不复用 cycle-context
// 加状态字段——两通道语义正交（开启 / 闭合），互不挤占载荷形状。
import { getDb } from '../storage/db';
import { getGlobalSettings, DEFAULT_CYCLE_HARD_TIMEOUT_MIN } from '../settings/crud';
import { insertMessage } from '../storage/messages/repo';
import { logger } from '../logger';
import type { AgentRunner } from './agent-runner';
import type { CycleReplayReceipt, CycleTurnContext } from './dispatch';
import { hasOpenCycle, cycleTaskIds, updateCycleAnchorStatus, pushCycleRow } from './cycle-state';
import { dispatchRegistry } from './dispatch-registry';
import { ledgerCancelDispatch } from './dispatch-task-ledger';
import { getLaneOf } from './session-lane';
import { listUndecidedCycleChains, registerCycleEscalations, registerCycleEscalation, listCycleEscalations, hasOpenLeaderQuestion } from './cycle-guard';
import { insertCycleSummary, buildCycleVerdicts, type CycleSummaryVariant } from './cycle-summary';

/** endCycle 依赖注入：runner 面 + lane-status 推送钩子（RouterService 装配） */
export interface CycleLifecycleDeps {
  runners: Map<string, AgentRunner>;
  /**
   * lane-status 推送钩子（RouterService.maybePushLaneStatus 注入）——fire-safe
   * 增强，缺省跳过（结构子集 mock runner 的测试构造不注入）
   */
  pushLaneStatus?: (taskId: string) => void;
  /**
   * 该会话队长的 assignmentId（AL-R23/I-2，修复环 1）：timeout 聚合指令的
   * 注入目标按 **队长自己的在跑流**（getLaneOf(sessionId, leaderAssignmentId)
   * ——AL-R9 表）解析，不再用单条目 getLane（被成员回合覆盖时指令会注进
   * 成员的流）。仅 timeout 注入消费；缺席时注入退化为 no-op 并如实上报
   * aggregateInjected=false，调用方走超时叫起兜底。
   */
  leaderAssignmentId?: string;
  /**
   * runner 单点解析器（评审 I-1，设计 §7.1 单一解析器）：按（会话, 实例 id）
   * 解析作用域后取 runner。缺省回退 deps.runners 裸键查找——裸键在挂团会话下
   * 永远取不到团队作用域的 runner（键是 `inst@teamId`），硬超时的回合内聚合
   * 注入会静默失效，所以 RouterService 装配时必须注入本钩子。
   */
  runnerFor?: (sessionId: string, instanceId: string) => AgentRunner | undefined;
}

/** endCycle 返回：closed=本次执行闭合；no_open_cycle=幂等 no-op（无未闭合周期） */
export interface CycleEndOutcome {
  status: 'closed' | 'no_open_cycle';
  cycleNo?: number;
  /** 被中止的周期内链清单（registry in_flight ∩ 锚点 taskIds；natural 闭合
   *  放过本周期已代问的链——AL-R35，不在本清单内） */
  abortedChains: string[];
  /**
   * 聚合指令是否确实注进了**队长自己的**流（仅 timeout 闭合携带——I-2）：
   * false / 缺席 = 队长没有经注入收到超时指令，调用方必须走叫起收尾兜底
   * （不可按「车道在场」推断已注入——车道条目可能指向已死的流）。
   */
  aggregateInjected?: boolean;
}

/**
 * 解析周期硬超时设置（分钟）。非法值（非有限数 / 负数）回退默认——负数不是
 * 「关」语义（关只有显式 0）；DB 故障同样回退默认（宁可有看门狗）。
 */
export function resolveCycleHardTimeoutMin(): number {
  try {
    const v = getGlobalSettings().cycleHardTimeoutMin;
    if (v === undefined) return DEFAULT_CYCLE_HARD_TIMEOUT_MIN;
    if (!Number.isFinite(v) || v < 0) return DEFAULT_CYCLE_HARD_TIMEOUT_MIN;
    return Math.floor(v);
  } catch {
    return DEFAULT_CYCLE_HARD_TIMEOUT_MIN;
  }
}

// === 硬超时看门狗（模块级状态——与 session-lane / dispatchRegistry 同法） ===

/** sessionId → 武装的看门狗（一会话至多一个：endCycle 取消、新周期重挂替换） */
const cycleHardTimers = new Map<string, { timer: NodeJS.Timeout; cycleNo: number }>();

/**
 * 武装周期硬超时定时器（routeDispatch 落锚点后调用）。settings 0=关 → 不武装。
 * 到点经 hasOpenCycle 复核（已闭合 / 已翻新周期 → 丢弃——防迟到定时器误伤
 * 新周期）后走 fire（RouterService.endCycle('timeout') 闭包）。
 */
export function armCycleHardTimeout(sessionId: string, cycleNo: number, fire: () => void): void {
  disarmCycleHardTimeout(sessionId);
  const min = resolveCycleHardTimeoutMin();
  if (min === 0) return;
  const timer = setTimeout(() => {
    cycleHardTimers.delete(sessionId);
    const probe = hasOpenCycle(sessionId);
    if (!probe.open || probe.cycleNo !== cycleNo) {
      logger.info('周期硬超时触发时周期已闭合或翻新，丢弃', { sessionId, cycleNo });
      return;
    }
    // 顺延判定（spec 2026-12-13-cycle-hard-timeout-defer §核心规则）：到点时
    // endCycle(timeout) 本会中止的链集合（listInFlight ∩ 周期链集，与 endCycle
    // b 步同口径——含排队 / 等裁决链）非空 → 不闭合，重挂一个完整窗口（活着
    // 不砍）。判死权在 sweepDead（在途即活着），零新信号。重挂现读设置：窗口
    // 内调大 / 调小则新窗口生效，改为 0 则不再武装（「关」意图贯穿顺延路径）。
    // fail-soft（终审 Minor 1）：判定读库失败 → 保守按顺延处理——活性探测失败
    // 不应变成砍链（「活着不砍」的保守方向），与回调内其余步骤的兜底纪律一致。
    try {
      const cycleTasks = new Set(cycleTaskIds(sessionId, cycleNo));
      const inFlightCount = dispatchRegistry
        .listInFlight(sessionId)
        .filter((chain) => cycleTasks.has(chain.taskId))
        .length;
      if (inFlightCount > 0) {
        // 可见性行（spec 附录 B 第 5 项）：cycle_deferred system 行 + 实时推送
        // ——SystemEventCard 既有通道零 renderer 改动；fail-soft 不中断顺延
        insertCycleDeferRow(sessionId, cycleNo, inFlightCount);
        logger.info('周期硬超时顺延（周期内仍有在途链，活着不砍）', {
          sessionId,
          cycleNo,
          inFlightCount,
          expiredTimeoutMin: min, // 刚到期的旧窗口值（重挂现读设置，新窗口可能已变）
        });
        armCycleHardTimeout(sessionId, cycleNo, fire); // 回调入口已自删表项，重挂即净新增
        return;
      }
    } catch (err) {
      logger.warn('周期硬超时顺延判定读库失败，按顺延处理（保守不闭合）', {
        sessionId,
        cycleNo,
        error: err instanceof Error ? err.message : String(err),
      });
      armCycleHardTimeout(sessionId, cycleNo, fire);
      return;
    }
    logger.warn('周期硬超时触发，执行 endCycle(timeout)', { sessionId, cycleNo, timeoutMin: min });
    try {
      fire();
    } catch (err) {
      // fire 内部已自兜底（endCycle 各步 fail-soft）——此处只防极端抛穿定时器
      logger.error('周期硬超时 endCycle 执行异常', {
        sessionId,
        cycleNo,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, min * 60_000);
  timer.unref?.();
  cycleHardTimers.set(sessionId, { timer, cycleNo });
}

/**
 * 顺延提示行落库 + 推送（spec 2026-12-13-cycle-hard-timeout-defer 附录 B 第 5 项）：
 * cycle_deferred system 行——renderer 走 SystemEventCard 既有通道（居中窄卡，
 * 零 renderer 改动），不 steer 队长、不叫起、不询问（纯可见性记录，每次 defer
 * 一行）。落库 / 推送 fail-soft：可见性附属物不得中断顺延主链路（pushCycleRow
 * 自身 fire-safe，此处 catch 兜落库失败）。
 */
function insertCycleDeferRow(sessionId: string, cycleNo: number, inFlightCount: number): void {
  try {
    const row = insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'cycle_deferred',
      body: `【周期顺延】周期 #${cycleNo} 到点时仍有 ${inFlightCount} 条链在途，已顺延重挂看门狗——链完工后自然闭合`,
    });
    pushCycleRow(row);
  } catch (err) {
    logger.warn('周期顺延提示行落库失败（不影响顺延主链路）', {
      sessionId,
      cycleNo,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 取消周期硬超时定时器。cycleNo 在场时只取消属于该周期的定时器（新周期的
 * 看门狗不受旧周期闭合影响）。周期闭合（endCycle）与超时触发共用本取消逻辑。
 */
export function disarmCycleHardTimeout(sessionId: string, cycleNo?: number): void {
  const t = cycleHardTimers.get(sessionId);
  if (!t) return;
  if (cycleNo !== undefined && t.cycleNo !== cycleNo) return;
  clearTimeout(t.timer);
  cycleHardTimers.delete(sessionId);
}

/** 全量取消（RouterService.stop / 测试拆卸——幂等） */
export function disarmAllCycleHardTimers(): void {
  for (const { timer } of cycleHardTimers.values()) clearTimeout(timer);
  cycleHardTimers.clear();
}

/** 测试用：读当前武装面（快照副本——不经内部对象引用） */
export function __cycleHardTimersForTest(): Array<{ sessionId: string; cycleNo: number }> {
  return [...cycleHardTimers.entries()].map(([sessionId, { cycleNo }]) => ({
    sessionId,
    cycleNo,
  }));
}

/** 测试用：清空看门狗表（用例隔离——与 __resetCycleStateForTest 同批调用） */
export function __resetCycleTimersForTest(): void {
  disarmAllCycleHardTimers();
}

// === 周期中止标记文案（steer body——子进程 pendingSteers drain 后进入聚合轮上下文） ===

/**
 * 硬超时闭合的 steer 注入文案（P2 停止切片起仅 timeout 注入——user = 停止
 * 不注入聚合标记，常量的 user 键随之退役收敛为 timeout-only）
 */
const CYCLE_END_NOTE: Record<'timeout', string> = {
  timeout: '【周期结束】本对话周期已达硬超时上限，已自动结束。',
};

/**
 * 硬超时未决链收口登记文案（P2 起仅 timeout 登记——user = 停止不登记，未收口
 * 链由 verdict interrupted 呈现；见 endCycle b0 步注释）
 */
const CLOSE_ESCALATION_NOTE: Record<'timeout', string> = {
  timeout: '周期硬超时未表态，升级人工',
};

/** 闭合 reason → 汇总卡变体（natural 无未决；guard 变体已随守卫退役——读侧
 * 对历史 guard 卡的解析保留在 cycle-summary / renderer） */
const SUMMARY_VARIANT_BY_REASON: Record<CycleEndReason, CycleSummaryVariant> = {
  natural: 'normal',
  user: 'user_ended',
  timeout: 'timeout',
};

/**
 * 周期闭合 reason（C2 Task 3 曾为四值；Task 7 守卫退役收敛为三值）：
 *   - user：**停止**（P2 §8，2026-11-25）：不注入聚合 steer（c 步跳过）、不登记
 *     问题包（b0 跳过）、未收口链 verdict 一律 interrupted（e 步传 userStop）。
 *     停止是急停不是收尾——不要求队长以部分结果聚合，在途流由 stopAll 的
 *     abort 层直接中断（Task 3 接线；本 reason 的生产入口收敛为 stopAll 步骤 ⑤）
 *   - timeout：C1 既有中止路径（steer 注入 cycle_ended 部分结果语境聚合 +
 *     未决链升级人工兜底——硬超时无人在场，b0 登记是唯一兜底）
 *   - natural：主 agent 正常收尾的空闲边沿闭合（全部链已表态）——设计
 *     2026-11-26 §6.6 主路径。原 guard（守卫升级闭合）已随回合结束守卫退役。
 */
export type CycleEndReason = 'user' | 'timeout' | 'natural';

/**
 * 周期闭合执行体。执行序：
 *   幂等门 → 看门狗取消 → 未决链收口登记（b0——仅 timeout：硬超时无人在场，
 *   未决链升级人工是唯一兜底；user = 停止不登记〔P2〕，natural〔空闲边沿闭合
 *   前置判定无未决〕无需复扫）→ 在途链收口（族三件套；natural 放过本周期
 *   已有队长待答复问题的链——AL-R35，user/timeout 仍全部中止）→
 *   队长 steer 注入（仅 timeout——user 停止不注入 / natural 无未决无需聚合）→
 *   cycle-closed 广播 → 汇总卡（闭合即产卡，锚点 closed 前；user 停止时
 *   verdicts 走 userStop 判定序——未收口链一律 interrupted）→ 锚点 closed
 *
 * 各步 fail-soft（族语义）：链收口逐链隔离（单链 cancel / 账本 / abort 广播
 * 抛错 warn 后继续其余链——C22：本 docstring 所述「链收口失败只 warn」自此
 * 与实现一致）；注入 / 通知 / 产卡抛错仍会中断闭合，由调用方兜底（stopAll /
 * 硬超时回调 / 空闲边沿闭合各自包护）——锚点闭合是周期终态的权威信号，
 * 闭合后残留的在途等待由既有兜底机器收敛（心跳死亡清扫 / 迟到回执丢弃 /
 * 子进程 stage 超时）。
 */
export function endCycle(
  sessionId: string,
  reason: CycleEndReason,
  deps: CycleLifecycleDeps,
): CycleEndOutcome {
  const probe = hasOpenCycle(sessionId);
  if (!probe.open || probe.cycleNo === undefined) {
    // 幂等：closed / 无锚点 → no-op（迟到二次调用、用户与超时竞态的后到者）
    return { status: 'no_open_cycle', abortedChains: [] };
  }
  const cycleNo = probe.cycleNo;
  disarmCycleHardTimeout(sessionId, cycleNo);

  // b0. 未决链收口登记：仅 timeout。硬超时无人在场（看门狗直火 endCycle），
  //     未决链升级人工是唯一兜底（登记即周期视角合法终态，汇总卡 verdicts
  //     据此渲染 escalated）。user = 停止：不登记——停止不升级，未收口链由
  //     e 步 userStop 判定序落 interrupted（P2-R2）；natural（空闲边沿闭合
  //     前置判定无未决）无需复扫。timeout 路径必须在下方 abort
  //     循环**之前**：listUndecidedCycleChains 以 registry in_flight 判未决，
  //     abort 翻 cancelled 后在途链会漏判。
  if (reason === 'timeout') {
    const undecidedAtClose = listUndecidedCycleChains(sessionId, cycleNo);
    if (undecidedAtClose.length > 0) {
      registerCycleEscalations(
        sessionId,
        cycleNo,
        undecidedAtClose.map((c) => c.taskId),
        CLOSE_ESCALATION_NOTE.timeout,
        'close',
      );
    }
  }

  // b. abort 周期内的在途链——registry in_flight 链按锚点 taskIds 过滤为周期
  //    链集合（followup 重派沿用原链 taskId，天然在集合内）。AL-R35（设计 §6.6
  //    「已代问的链不随周期闭合中止」）：reason='natural' 时放过本周期已有队长
  //    待答复问题（hasOpenLeaderQuestion）的链——未决判定（cycle-guard 规则
  //    1.5）早已把代问判为已表态放行闭合，中止步骤与它同口径：链继续等用户
  //    答复（registry 在途 + needs_input、任务行 waiting_human、问题卡保持
  //    pending），答复经既有注入分流回到主 agent、由它 dispatch_followup 下达
  //    （跨周期追问由 maintainCycleAnchor 开新周期或追加）。user（急停）与
  //    timeout（到点）不受影响——仍中止全部在途链。
  const cycleTasks = new Set(cycleTaskIds(sessionId, cycleNo));
  const abortedChains: string[] = [];
  for (const chain of dispatchRegistry.listInFlight(sessionId)) {
    if (!cycleTasks.has(chain.taskId)) continue;
    if (
      reason === 'natural' &&
      hasOpenLeaderQuestion(chain.taskId, cycleNo)
    ) {
      logger.info('已代问的链不随周期闭合中止（AL-R35）', {
        sessionId,
        cycleNo,
        taskId: chain.taskId,
      });
      continue;
    }
    try {
      dispatchRegistry.cancel(chain.taskId);
      ledgerCancelDispatch(chain.taskId);
      deps.pushLaneStatus?.(chain.taskId);
      if (chain.subStreamSessionId !== undefined) {
        // broadcastAbortDispatch 同构：对全部 runner 广播 abortStream，各 runner
        // 活跃表自然过滤（typeof guard：结构子集 mock runner 无此方法）
        for (const runner of deps.runners.values()) {
          if (typeof runner.abortStream === 'function') {
            runner.abortStream(chain.subStreamSessionId);
          }
        }
      }
      abortedChains.push(chain.taskId);
    } catch (err) {
      // B4：逐链隔离——单链 cancel / 账本投影 / abort 广播抛错只 warn 带上下文，
      // 循环继续。中止是闭合的收口步骤：一条链炸掉会让其余在途链不收口、
      // 后续步骤（注解 / 汇总卡 / 锚点 closed）全部不执行；warn 不静默吞。
      // 收口未完成的链如实不进 abortedChains（cancel 已做的部分不回滚——
      // registry 终态是幂等的，迟到回执按已闭合周期丢弃）
      logger.warn('周期链收口失败（继续处理其余在途链）', {
        sessionId,
        cycleNo,
        taskId: chain.taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // c. 注入 cycle_ended 标记——仅 timeout（P2 停止切片：user = 停止不注入——
  //    停止是急停不是收尾，不要求队长聚合部分结果；停止时在途流由 stopAll
  //    的 abort 层直接中断，见 CycleEndReason 注释；natural 空闲边沿闭合时
  //    队长回合已结束，无可注入目标）。T3 注入通道真实形状
  //    （injectKind='user_note' + 第 5 载荷字段 cycleEnded）：子进程挂起批
  //    race resolve 为 {"status":"cycle_ended","reason"}，回合进入聚合（部分
  //    结果语境）。注入目标 = 队长自己的在跑流（I-2 / AL-R9 表——单条目车道
  //    被其他成员的回合覆盖后队长的在跑回合仍可寻址；deps.leaderAssignmentId
  //    缺席 = 无队长身份可查，跳过注入）。队长流不可注入（无车道 / 流已关 /
  //    runner 不活跃）时 aggregateInjected 如实记 false——调用方（超时收尾）
  //    据此走叫起兜底，不再按车道在场推断「已注入」。
  let aggregateInjected = false;
  if (reason === 'timeout') {
    const note = CYCLE_END_NOTE.timeout;
    // runner 解析单点（评审 I-1）：注入了 runnerFor 就按（会话, 实例 id）解析
    // 作用域取 runner；未注入保留旧裸键查找（既有测试构造 deps 的形态不破）
    const resolveLaneRunner = (assignmentId: string): AgentRunner | undefined =>
      deps.runnerFor ? deps.runnerFor(sessionId, assignmentId) : deps.runners.get(assignmentId);
    const lane = deps.leaderAssignmentId !== undefined
      ? getLaneOf(sessionId, deps.leaderAssignmentId)
      : null;
    const laneRunner = lane && deps.leaderAssignmentId !== undefined
      ? resolveLaneRunner(deps.leaderAssignmentId)
      : undefined;
    if (lane && laneRunner && typeof laneRunner.steer === 'function') {
      aggregateInjected = laneRunner.steer(
        lane.streamSessionId,
        `${note}被中止链的等待已以 cycle_ended 标记回填——请基于当前已收回的结果聚合收尾，输出阶段性总结。`,
        undefined,
        'user_note',
        reason,
      );
    }
    if (!aggregateInjected) {
      logger.info('周期结束时队长流不可注入（无车道/流已关），超时收尾转叫起兜底', {
        sessionId,
        cycleNo,
        reason,
      });
    }
  }

  // d. 清子进程周期语境（C1 门禁项）：cycle-closed 通知广播——子进程
  //    applyCycleClosed 清 cycleSessions，下一次同会话 dispatch 恢复 stage 超时
  for (const runner of deps.runners.values()) {
    if (typeof runner.notifyCycleClosed === 'function') {
      runner.notifyCycleClosed(sessionId, cycleNo);
    }
  }

  // e. 闭合即产卡（汇总卡是闭合的组成部——必须在锚点 closed 前产出；幂等：
  //    同周期已有 summary 行 no-op）+ 锚点闭合（周期终态权威信号；
  //    updateCycleAnchorStatus 幂等）。user 停止时 verdicts 走 userStop 判定序
  //    （P2-R2：未收口链一律 interrupted——停止不升级）；其余 reason 默认判定序
  const verdicts = buildCycleVerdicts(sessionId, cycleNo, { userStop: reason === 'user' });
  // 兜底桶同步登记（终审 I-2，§6.4 绑定分叉）：verdicts 落 escalated 兜底桶
  // （过渡态残链——如重启对账后无 registry 条目的 in_progress 链：闭合判定
  // 按已表态放行、b0 也不判未决）而未入 escalationRegistry 的链，产卡前补登
  // source='close'——否则汇总卡有 escalated verdict 却无 questionBundleRef/
  // 问题卡对账键（登记面与裁决面单点对齐）
  const registeredEscalations = new Set(
    listCycleEscalations(sessionId, cycleNo).map((e) => e.taskId),
  );
  for (const v of verdicts) {
    if (v.outcome === 'escalated' && !registeredEscalations.has(v.taskId)) {
      registerCycleEscalation(v.taskId, { sessionId, cycleNo, source: 'close', note: v.note });
    }
  }
  insertCycleSummary(sessionId, cycleNo, verdicts, SUMMARY_VARIANT_BY_REASON[reason]);
  updateCycleAnchorStatus(sessionId, cycleNo, 'closed');
  logger.info('周期已闭合', { sessionId, cycleNo, reason, abortedChains: abortedChains.length });
  return {
    status: 'closed',
    cycleNo,
    abortedChains,
    // I-2：仅 timeout 携带（其余 reason 不注入，字段缺席）
    ...(reason === 'timeout' ? { aggregateInjected } : {}),
  };
}

// === P1 Task 8（设计 2026-11-24 §6.7）：新回合周期语境构造 ===

/**
 * 锚点链集 ∩ registry 在册链（R17/R18 统一口径，P1 Task 9 提为共享函数）：
 * 在册 = dispatchRegistry.get 有记录（任何状态——in_flight / done /
 * cancelled / needs_input）。丢失链（CHAIN_SETTLED_CAP 驱逐 / 主进程崩溃
 * 重启后内存态清零）不进集。消费方两处必须同口径（共享本函数，单一实现）：
 *   - buildCycleTurnContext（task-config.cycleCtx.taskIds——R17）
 *   - routeDispatch 的 notifyCycleContext 快照（R18——锚点全量会让丢失链经
 *     该通道重新进集，R17 堵住的 wait_chains 挂起复发）
 */
export function registeredCycleChainIds(sessionId: string, cycleNo: number): string[] {
  return cycleTaskIds(sessionId, cycleNo).filter(
    (taskId) => dispatchRegistry.get(taskId) !== undefined,
  );
}

/**
 * 周期内**在途**链清单（设计 2026-11-26 §6.5 口径）：registeredCycleChainIds
 * 中 `status === 'in_flight'` 且 `outcome !== 'needs_input'` 的链。等待裁决的
 * 链不算在途——它等的是主 agent（例外叫起的触发面，不算攒齐障碍）。
 * 消费方：投递队列的攒齐判定（countInFlightCycleChains）与叫起正文的
 * 「仍在执行」清单（RouterService.wake）。
 */
export function inFlightCycleChainIds(sessionId: string): string[] {
  const probe = hasOpenCycle(sessionId);
  if (!probe.open || probe.cycleNo === undefined) return [];
  return registeredCycleChainIds(sessionId, probe.cycleNo).filter((taskId) => {
    const chain = dispatchRegistry.get(taskId);
    return chain !== undefined && chain.status === 'in_flight' && chain.outcome !== 'needs_input';
  });
}

/** 周期内仍在执行的链数（投递队列攒齐判定的在途计数——§6.4 出队第 4 步） */
export function countInFlightCycleChains(sessionId: string): number {
  return inFlightCycleChainIds(sessionId).length;
}

/**
 * 构造新回合的周期语境（§6.7 周期同步下发）：会话无未闭合周期 → undefined
 * （TaskConfig 不带 cycleCtx，旧形态零变化）。有未闭合周期 →
 * { cycleNo, taskIds, receipts }：
 *   - taskIds：**锚点链集 ∩ registry 在册链**（R17 评审修复 2026-11-24；
 *     R18 起与 routeDispatch 的 notifyCycleContext 快照共享
 *     registeredCycleChainIds 单一实现）。丢失链（CHAIN_SETTLED_CAP 驱逐 /
 *     主进程崩溃重启——后者正是「上一回合异常结束」家族）不进集：锚点全量
 *     进集会让 wait_chains 把丢失链当集内链注册等待，而 cycleCtx 在场不武装
 *     stage 超时、回执生产者已不存在——等待无解除路径（评审 Important-1）。
 *     收敛后 wait_chains 对丢失链走集外分支立即 note 拒绝，非阻塞语义
 *     恢复。
 *     闭合判定同样以锚点为权威（listUndecidedCycleChains 读锚点 + 任务行），
 *     锚点链集仍有在册链时丢失链被引导 accept / reject 路径（任务工具可
 *     独立操作，无需回执）；但全丢失边界（锚点链集非空而 registry 全无记录）
 *     下该链对闭合判定不可见——链的收口退化为兜底机器（硬超时看门狗 /
 *     sweeper / 下次派发对账），这是 R17 取舍的已知代价，注册在此。
 *   - receipts：非在途链的回执快照，**不论是否已消费都重放**（§6.7——新队长
 *     子进程的缓存是空的，已消费的链在旧进程死亡时缓存随之丢失）。逐链查
 *     dispatchRegistry：纯 in_flight（无 outcome）跳过——等待本回合自然
 *     settle，不伪造回执；其余生成回执（status：链 cancelled 或用户止损
 *     〔done + failed + userStopped〕取 'cancelled'，needs_input 链
 *     〔in_flight + outcome='needs_input'，子 agent standby 挂起中〕与其余
 *     done 链一律取 chain.outcome ?? 'completed'——outcome 缺席的 done 链按
 *     completed 兜底）。
 * 消费方：RouterService.dispatchChatTask 构造 TaskConfig 时填充。
 */
export function buildCycleTurnContext(sessionId: string): CycleTurnContext | undefined {
  const probe = hasOpenCycle(sessionId);
  if (!probe.open || probe.cycleNo === undefined) return undefined;
  const cycleNo = probe.cycleNo;
  const taskIds: string[] = [];
  const receipts: CycleReplayReceipt[] = [];
  for (const taskId of registeredCycleChainIds(sessionId, cycleNo)) {
    // 类型收窄（registeredCycleChainIds 已保证在册——undefined 分支不可达，
    // 仅满足 TS strict 的非空收窄；防御性 continue 不伪造数据）
    const chain = dispatchRegistry.get(taskId);
    if (!chain) continue;
    taskIds.push(taskId);
    // 纯在途（无 outcome）——进集（有生产者，等待合法）但不生成回执
    if (chain.status === 'in_flight' && chain.outcome !== 'needs_input') continue;
    receipts.push({
      taskId,
      // 用户止损的链（done + failed + userStopped，Task 6 的三种止损入口）
      // 回放为 cancelled——只看链 status 会把它报成 failed，主 agent 据此向
      // 用户报「失败」而非「已被用户停止」（Task 6 评审延后项 / C 段第 8 条）
      status:
        chain.status === 'cancelled' || chain.userStopped === true
          ? 'cancelled'
          : (chain.outcome ?? 'completed'),
      body: chain.body ?? '',
      toolCallsUsed: chain.toolCallsUsed ?? 0,
    });
  }
  return { cycleNo, taskIds, receipts };
}

// === boot 孤儿锚点收口（崩溃防线——RouterService.start() 调用） ===

/**
 * 扫描 open 孤儿锚点：周期开启后 app 崩溃且永无后续 → open 锚点永挂 →
 * hasOpenCycle 永真 → 用户消息永远走注入回落（退化）。收口条件（brief §4）：
 * 会话无在途链（registry——boot 时空表，函数保持可重入语义）且硬超时已过
 * （锚点行 created_at + cycle_hard_timeout_min < now）。0=关 → 看门狗整体
 * 停用，孤儿不自动闭合（用户可经输入框停止按钮手动闭合——P2 停止切片后
 * 唯一用户侧闭合入口，走 stopAll 急停的 endCycle('user')；原 cycle:end
 * 通道已退役）。
 *
 * @returns 本次闭合的孤儿数
 */
export function sweepOrphanCycleAnchors(): number {
  const min = resolveCycleHardTimeoutMin();
  if (min === 0) return 0;
  let closed = 0;
  try {
    const rows = getDb()
      .prepare(
        `SELECT session_id, body, created_at FROM messages
         WHERE sender = 'system' AND event_type = 'cycle_anchor'
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as Array<{ session_id: string; body: string; created_at: number }>;
    // 每会话最新锚点（升序遍历覆盖写）——闭合判定只看最新行
    const latest = new Map<string, { body: string; created_at: number }>();
    for (const r of rows) latest.set(r.session_id, { body: r.body, created_at: r.created_at });
    const deadline = Date.now() - min * 60_000;
    for (const [sessionId, anchor] of latest) {
      let cycleNo: number;
      try {
        const parsed = JSON.parse(anchor.body) as { cycleNo?: unknown; status?: unknown };
        if (parsed.status !== 'open' || typeof parsed.cycleNo !== 'number') continue;
        cycleNo = parsed.cycleNo;
      } catch {
        continue; // 载荷损坏——hasOpenCycle 读侧同样按无周期处理，不闭合
      }
      if (anchor.created_at > deadline) continue; // 超时未过：周期可被恢复语义唤醒
      if (dispatchRegistry.listInFlight(sessionId).length > 0) continue; // 链仍活不误闭
      updateCycleAnchorStatus(sessionId, cycleNo, 'closed');
      closed++;
      logger.warn('boot 孤儿周期锚点已闭合（崩溃遗留，超时已过）', { sessionId, cycleNo });
    }
  } catch (err) {
    logger.warn('孤儿周期锚点扫描失败（不影响启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return closed;
}
