// electron/src/main/agent/dispatch-registry.ts
//
// v2.9 事件驱动 dispatch（spec 2026-09-24）：主进程跨轮 dispatch 链真相源。
//
// 背景：runtime 子进程每轮 task-end 即退出——PM 子进程内的 pendingReplies
// 状态不跨轮存活。PM 回合结束后子 agent 的迟到回执在
// RouterService.notifyTaskReply 侧因无活跃子进程被静默丢弃（该直推通道现已
// 整体退役——本注册表即其替代面）；PM 对子 agent
// 是否仍在运行零感知（followup 盲等 9 分钟的根因）。
//
// 本注册表把链状态上移主进程，补齐事件驱动模型的四块基石：
//   1. routeDispatch 注册（同步 dispatch / followup 统一入表），
//      routeTaskReply 心跳（in_progress）与终态翻转——链真相跨 PM 轮次存活
//   2. 回执投递（autonomous-leader 2026-11-26 §6.4）：链落定即落行 + 进每会话
//      投递队列（ReceiptDelivery——忙则注入、闲则攒齐再叫）；本模块只供真相，
//      不再承担空闲快照 / 补投机器（markPmIdle / takeNextDeliverable 已退役）
//   3. 心跳死亡检测：子 agent 每 HEARTBEAT_INTERVAL_MS 上报 in_progress，
//      超过 HEARTBEAT_DEAD_THRESHOLD_MS 无心跳判无响应——RouterService 清扫
//      后经统一回执投递路径回 failed（不再死等 9 分钟）
//   4. 出口监听 + 排队标记（派发按供应商并发上限 spec 2026-11-28 §5.5/§5.7）：
//      链离开 in_flight 的 5 个出口（settle / settleUserStop / cancel /
//      cancelBySession / sweepDead）在状态翻转后逐链回调出口监听器（并发闸门
//      据此归还名额）；queued 链无心跳属排队常态，sweepDead 豁免，出队
//      clearQueued 把计时基准（lastHeartbeatAt / startedAt）刷回出队时刻
//
// 纯逻辑模块：无计时器、无 IPC、无 DB——清扫节奏与投递动作由 RouterService
// 驱动；时钟可注入（单测 fake clock，momo-test-rules 保真度纪律）。logger
// 仅用于出口监听器的异常记痕（notifyExit 就地隔离，不改纯逻辑语义）。

import { logger } from '../logger';

/** 链状态：in_flight 在途 / done 已收终态回执 / cancelled 已取消（abort 止损） */
export type ChainStatus = 'in_flight' | 'done' | 'cancelled';

/**
 * 子任务结局：completed 成功；failed 失败；needs_input 等待裁决（P2 裁决协议
 * spec 2026-11-22-dispatch-scheduling-p2 §5.3——链不进 done，保持 in_flight +
 * outcome='needs_input'，等待队长拍板 followup 复位）
 */
export type ChainOutcome = 'completed' | 'failed' | 'needs_input';

/**
 * 链止损（userStopped）的细分（persistChainReceipt 标题分支依据）——AL-R21 起
 * 涵盖用户动作与系统触发的重启两类：
 * - runtime-stopped：用户停止 agent runtime（W4，2026-11-04 事故 A 面）
 * - task-cancelled / task-paused：用户任务级取消/暂停（W4 残留缺口——链被单独
 *   中断流但不清链，曾 233 秒后被 sweepDead 误判成心跳超时）
 * - runtime-restarted：系统重启 agent runtime（AL-R21——插件重载 / 定义删除 /
 *   团队解散等系统动作触发的 stopAgentRuntime，非用户动作，标题写「被系统中止」；
 *   配置类变更自 2026-12-02 池内换芯起走池内重配置、不再停止运行时）
 */
export type UserStopKind = 'runtime-stopped' | 'task-cancelled' | 'task-paused' | 'runtime-restarted';

/**
 * 链离开 in_flight 的出口类别（派发按供应商并发上限 spec 2026-11-28 §5.5）——
 * 名额归还钩子的触发依据，恰好对应把链翻出 in_flight 的全部 5 条路径：
 * - settle：settle(completed / failed) 终态翻转
 * - user_stop：settleUserStop 止损判停
 * - cancel：cancel 链级取消
 * - session_cancel：cancelBySession 会话级联取消（逐链回调）
 * - dead：sweepDead 心跳判死（逐链回调）
 * needs_input 不是出口——链保持 in_flight 等待裁决，名额继续占用（控制方裁定）。
 */
export type ChainExit = 'settle' | 'user_stop' | 'cancel' | 'session_cancel' | 'dead';

/** 出口监听器（setExitListener 注册；并发闸门据此归还名额，RouterService.start 装配） */
export type ChainExitListener = (taskId: string, exit: ChainExit) => void;

/** 单条 dispatch 链的主进程侧句柄 */
export interface DispatchChainHandle {
  /** 链 ID（dispatch 事件的 task_id，单点生成沿线透传） */
  taskId: string;
  /** PM assignmentId（dispatch_from）——回执通知与落行寻址的 runner key */
  pmAssignmentId: string;
  /** 子 agent assignmentId（dispatch_to） */
  subAssignmentId: string;
  /** 链所在会话（dispatch 事件 roomId）——回执落行的目标会话 */
  sessionId: string;
  /** 子 agent 流 id（sub_stream_session_id） */
  subStreamSessionId?: string;
  /** PM 当前流 id（tool_stream_session_id）——在途轮被拒时 steer 定位键 */
  pmStreamSessionId?: string;
  /** 本轮是否 followup 追问轮——恒投递（PM 显式在等答案） */
  isFollowupRound: boolean;
  /**
   * 排队标记（派发按供应商并发上限 spec 2026-11-28 §5.7）——并发闸门排队中
   * （无心跳属排队常态，sweepDead 豁免）；出队 clearQueued 复位并把计时基准
   * （lastHeartbeatAt / startedAt）刷回出队时刻。排队是链的单轮瞬态——
   * register 复用即复位，豁免不跨轮继承。
   */
  queued?: boolean;
  status: ChainStatus;
  outcome?: ChainOutcome;
  body?: string;
  toolCallsUsed?: number;
  /** 止损判停置位（settleUserStop 置位，AL-R21 起含系统触发）——回执标题行据此显示「被用户停止 / 被系统中止」而非「失败」（2026-11-04 事故 A 面） */
  userStopped?: boolean;
  /** 止损细分（settleUserStop 置位）——标题行据此区分「被用户停止/被用户取消/被用户暂停/被系统中止」 */
  userStopKind?: UserStopKind;
  startedAt: number;
  /** 最近一次心跳（或注册）时刻——死亡检测基准 */
  lastHeartbeatAt: number;
  completedAt?: number;
  /** 已投递标记——防同一终态重复落行（task_reply_ack 内联消费路径） */
  delivered: boolean;
  /** 累计轮次：首派 = 1，followup 复用链 ID 递增 */
  round: number;
}

/** 子 agent 心跳上报间隔（runtime-entry runTaskChatLoop 的 interval 周期，契约两侧同步） */
export const HEARTBEAT_INTERVAL_MS = 60_000;
/** 心跳死亡阈值：3 个周期无信号判无响应（覆盖单次长 LLM 生成期间的定时上报） */
export const HEARTBEAT_DEAD_THRESHOLD_MS = 3 * HEARTBEAT_INTERVAL_MS;
/**
 * settled（done/cancelled）链保留上限——防长会话链句柄（含 body）无界累积、
 * 内存单调涨。超限按 Map 插入序驱逐最旧 settled；in_flight 永不驱逐。
 * 子进程侧无对应表（P4 清场已删 bg 句柄表）；本表跨轮存活、链含注入语义，故取 64。
 */
export const CHAIN_SETTLED_CAP = 64;

/** register 入参（routeDispatch 从 dispatch 事件 content 提取） */
export interface RegisterChainInput {
  taskId: string;
  pmAssignmentId: string;
  subAssignmentId: string;
  sessionId: string;
  subStreamSessionId?: string;
  pmStreamSessionId?: string;
  isFollowupRound: boolean;
}

/** sweepDead 返回的死亡链描述（RouterService 据此构造 synthetic task_reply） */
export interface DeadChain {
  taskId: string;
  pmAssignmentId: string;
  /** 判死原因文案（渲染进 synthetic failed reply 的 body） */
  reason: string;
}

/** 在途链视图（在途面板 / 回合级联预检，spec §9）——DispatchChainHandle 的对外投影 */
export interface InFlightChain {
  taskId: string;
  round: number;
  sessionId: string;
  pmAssignmentId: string;
  subAssignmentId: string;
  subStreamSessionId?: string;
  pmStreamSessionId?: string;
  /** 排队标记——仅排队中（true）时携带（与 subStreamSessionId 同法） */
  queued?: boolean;
  startedAt: number;
}

/**
 * 主进程 dispatch 链注册表。moduleId 级单例 dispatchRegistry 供生产使用；
 * 测试可 new DispatchRegistry({ now }) 注入 fake clock。
 */
export class DispatchRegistry {
  private readonly chains = new Map<string, DispatchChainHandle>();
  private readonly nowFn: () => number;
  /** 出口监听器——链离开 in_flight 时逐链回调（闸门归还名额）；null = 未注册 */
  private exitListener: ChainExitListener | null = null;

  constructor(opts?: { now?: () => number }) {
    this.nowFn = opts?.now ?? ((): number => Date.now());
  }

  /**
   * 注册出口监听（派发按供应商并发上限 spec 2026-11-28 §5.5）：链离开
   * in_flight 的 5 个出口（settle / settleUserStop / cancel / cancelBySession /
   * sweepDead）在状态真正翻转之后逐链回调；needs_input 不是出口。传 null
   * 注销。单监听器槽位——闸门是唯一消费者（RouterService.start 装配），
   * 重复注册为替换不叠加。
   */
  setExitListener(fn: ChainExitListener | null): void {
    this.exitListener = fn;
  }

  /**
   * 出口回调（内部）：监听器异常必须就地隔离——各出口在状态已翻转之后调用
   * 本方法，监听器一抛，调用方（回执投递路径）就此断掉。记 error（带
   * taskId 与 exit）后吞掉，绝不向外抛。
   */
  private notifyExit(taskId: string, exit: ChainExit): void {
    const fn = this.exitListener;
    if (fn === null) return;
    try {
      fn(taskId, exit);
    } catch (err) {
      logger.error('链出口监听器抛错（已隔离，不影响链状态翻转）', {
        taskId,
        exit,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 注册一轮派发（routeDispatch 消费）。
   * 同链复用（followup / PM 空闲后再次引用）时 round+1 并重置在途态。
   *
   * @returns false = 该链已有在途轮次（重复派发拒绝——调用方负责把拒绝
   *          反馈给 PM，绝不静默丢弃）；true = 注册成功
   */
  register(input: RegisterChainInput): boolean {
    const existing = this.chains.get(input.taskId);
    if (existing) {
      // P2 裁决协议：needs_input 等待是特殊在途态——子 agent 已 standby 挂起，
      // 队长拍板 followup 按链复用接管（同 done 链复用路径：round+1 + 回执字段
      // 重置 + 进度节流清零）。普通在途轮仍拒绝（重复派发保护不变）。
      if (existing.status === 'in_flight' && existing.outcome !== 'needs_input') return false;
      // 链复用（典型：followup 下一轮）：重置为在途，保留链 ID 与轮次计数
      existing.status = 'in_flight';
      existing.isFollowupRound = input.isFollowupRound;
      existing.outcome = undefined;
      existing.body = undefined;
      existing.toolCallsUsed = undefined;
      existing.userStopped = undefined;
      existing.userStopKind = undefined;
      existing.completedAt = undefined;
      existing.delivered = false;
      // 排队豁免是新轮瞬态：闸门「未排队直启」路径不经过 clearQueued
      // （spec 2026-11-28 §5.4），必须在此复位——否则上一轮的排队标记会把
      // 判死豁免泄漏进新轮
      existing.queued = undefined;
      existing.startedAt = this.nowFn();
      existing.lastHeartbeatAt = existing.startedAt;
      existing.subStreamSessionId = input.subStreamSessionId;
      existing.pmStreamSessionId = input.pmStreamSessionId;
      existing.round += 1;
      return true;
    }
    const now = this.nowFn();
    this.chains.set(input.taskId, {
      taskId: input.taskId,
      pmAssignmentId: input.pmAssignmentId,
      subAssignmentId: input.subAssignmentId,
      sessionId: input.sessionId,
      ...(input.subStreamSessionId !== undefined ? { subStreamSessionId: input.subStreamSessionId } : {}),
      ...(input.pmStreamSessionId !== undefined ? { pmStreamSessionId: input.pmStreamSessionId } : {}),
      isFollowupRound: input.isFollowupRound,
      status: 'in_flight',
      startedAt: now,
      lastHeartbeatAt: now,
      delivered: false,
      round: 1,
    });
    return true;
  }

  /** 查询单链（路由 / 周期 / 守卫消费，测试断言）；不存在返回 undefined */
  get(taskId: string): DispatchChainHandle | undefined {
    return this.chains.get(taskId);
  }

  /** 心跳更新（in_progress task_reply）。链不存在或非在途 → false（迟到心跳幂等忽略） */
  heartbeat(taskId: string): boolean {
    const h = this.chains.get(taskId);
    if (!h || h.status !== 'in_flight') return false;
    h.lastHeartbeatAt = this.nowFn();
    return true;
  }

  /**
   * 标记排队（并发闸门 admitOrEnqueue 排队分支消费，spec 2026-11-28 §5.7）：
   * 仅 in_flight 链可标。链不存在 / 已落定 → false 且不改任何东西。
   */
  markQueued(taskId: string): boolean {
    const h = this.chains.get(taskId);
    if (!h || h.status !== 'in_flight') return false;
    h.queued = true;
    return true;
  }

  /**
   * 出队复位（补位启动 startDispatchRound 消费，spec 2026-11-28 §5.7）：
   * queued 复位 + 计时基准双刷为当前时刻（注入时钟）——
   * - lastHeartbeatAt：排队期无心跳属常态，不刷新则刚启动的链带着排队期
   *   累积静默，sweepDead 一扫即死；
   * - startedAt：排队轮的注册时刻是入队时刻，本轮真正执行从出队起算——
   *   在途视图 / 面板「已运行」不把排队时间算进执行时长。
   * 链不存在 → false。
   */
  clearQueued(taskId: string): boolean {
    const h = this.chains.get(taskId);
    if (!h) return false;
    const now = this.nowFn();
    h.queued = false;
    h.lastHeartbeatAt = now;
    h.startedAt = now;
    return true;
  }

  /** 测试用：清空全部链（生产禁用——经模块级 __resetDispatchRegistryForTest） */
  clear(): void {
    this.chains.clear();
  }

  /**
   * 终态翻转（completed / failed / needs_input 统一入口）。
   * - completed / failed：链 → done + outcome 落定（幂等：非在途 → undefined，
   *   迟到回执不覆盖终态）
   * - needs_input（P2 裁决协议）：链**不进 done**——status 保持 in_flight +
   *   outcome='needs_input' + body 存裁决载荷原文；等待队长
   *   拍板 followup register 接管复位。等待期间幂等：重复 needs_input →
   *   undefined（防重复触发 PM 裁决投递）；迟到终态回执 → undefined（等待态
   *   不被覆盖——子 agent standby 后不应再有产出，出路由 followup register /
   *   cancel / settleUserStop 承担）
   *
   * @returns 翻转后的句柄快照（调用方据 isFollowupRound 决定投递语义；
   *          needs_input 快照由 router-service 走统一回执投递）
   */
  settle(
    taskId: string,
    status: 'completed' | 'failed' | 'needs_input',
    body: string,
    toolCallsUsed?: number,
  ): DispatchChainHandle | undefined {
    const h = this.chains.get(taskId);
    if (!h || h.status !== 'in_flight') return undefined;
    if (h.outcome === 'needs_input') return undefined;
    if (status === 'needs_input') {
      h.outcome = 'needs_input';
      h.body = body;
      h.toolCallsUsed = toolCallsUsed ?? 0;
      return { ...h };
    }
    h.status = 'done';
    h.outcome = status === 'completed' ? 'completed' : 'failed';
    h.body = body;
    h.toolCallsUsed = toolCallsUsed ?? 0;
    h.completedAt = this.nowFn();
    this.enforceSettledCap();
    this.notifyExit(taskId, 'settle');
    return { ...h };
  }

  /**
   * 止损链判停统一入口（stopAgentRuntime / 任务级取消/暂停联动；AL-R21 起含
   * 系统触发的 runtime 重启）：in_flight → done failed + userStopped 置位
   * （kind 细分标题行——W4「被用户停止」/ 任务级「被用户取消/被用户暂停」/
   * 系统重启「被系统中止」）——区别于 sweepDead 的心跳超时误判（用户动作
   * 233 秒后曾被报成「判定无响应」，PM 据假回执误判基础设施故障）。回执正文
   * 由调用方注入（含审计/账本实数）。幂等：非在途 → undefined。
   */
  settleUserStop(taskId: string, body: string, kind: UserStopKind = 'runtime-stopped'): DispatchChainHandle | undefined {
    const h = this.chains.get(taskId);
    if (!h || h.status !== 'in_flight') return undefined;
    h.status = 'done';
    h.outcome = 'failed';
    h.userStopped = true;
    h.userStopKind = kind;
    h.body = body;
    h.toolCallsUsed = h.toolCallsUsed ?? 0;
    h.completedAt = this.nowFn();
    this.enforceSettledCap();
    this.notifyExit(taskId, 'user_stop');
    return { ...h };
  }

  /** 该子 agent（assignmentId）名下全部在途链 taskId 清单（settleChainsOnAgentStop 消费） */
  inFlightTaskIdsBySubAgent(subAssignmentId: string): string[] {
    const out: string[] = [];
    for (const h of this.chains.values()) {
      if (h.subAssignmentId === subAssignmentId && h.status === 'in_flight') out.push(h.taskId);
    }
    return out;
  }

  /**
   * 消费确认（task_reply_ack 消费，spec §6.1）：PM 子进程已内联消费该链结果
   * ——等同已投递，永不补落行。生产 ack 只剩 wait_chains 缓存收割一条触发
   * （旧「waitForTaskReply 回执到达 resolve」的触发已随直推通道退役）。幂等；
   * 句柄不存在（被容量驱逐 / 迟到）no-op。
   * 顺序保证：settle 先于 ack 到达——主进程 routeTaskReply 的 applyRegistryReply
   * （settle）先于投递（忙注入 / 闲叫起），PM 子进程收割回执后才回 ack（旧表述
   * 的 notifyTaskReply 直推转发已退役），故 ack 必然到达于 settle 之后，无需预
   * 缓存分支。
   */
  markConsumed(taskId: string): void {
    const h = this.chains.get(taskId);
    if (h) h.delivered = true;
  }

  /**
   * 取消在途链（abort_dispatch 事件级联 / endCycle 周期中止 / dispatch:cancelChain
   * 消费；stopAll 走 cancelBySession）：cancelled 恒不投递、
   * 迟到回执经 settle 幂等忽略。非在途 → undefined（幂等取消）。
   */
  cancel(taskId: string): DispatchChainHandle | undefined {
    const h = this.chains.get(taskId);
    if (!h || h.status !== 'in_flight') return undefined;
    h.status = 'cancelled';
    h.completedAt = this.nowFn();
    this.enforceSettledCap();
    this.notifyExit(taskId, 'cancel');
    return { ...h };
  }

  /** 会话级级联（spec §7.5）：取消该会话全部在途链，返回 taskId 清单（幂等：终态/跨会话不动） */
  cancelBySession(sessionId: string): string[] {
    const out: string[] = [];
    for (const h of this.chains.values()) {
      if (h.sessionId !== sessionId || h.status !== 'in_flight') continue;
      h.status = 'cancelled';
      h.completedAt = this.nowFn();
      this.notifyExit(h.taskId, 'session_cancel');
      out.push(h.taskId);
    }
    if (out.length > 0) this.enforceSettledCap();
    return out;
  }

  /** 按 subStreamSessionId 反查链（链级取消入口——renderer 只有该键，spec §7.6；不限状态，调用方判 status） */
  findBySubStream(subStreamSessionId: string): DispatchChainHandle | undefined {
    for (const h of this.chains.values()) {
      if (h.subStreamSessionId === subStreamSessionId) return h;
    }
    return undefined;
  }

  /** 在途链视图（在途面板 / 回合级联预检，spec §9）：只列 in_flight，可选按 session 过滤 */
  listInFlight(sessionId?: string): InFlightChain[] {
    const out: InFlightChain[] = [];
    for (const h of this.chains.values()) {
      if (h.status !== 'in_flight') continue;
      if (sessionId !== undefined && h.sessionId !== sessionId) continue;
      out.push({
        taskId: h.taskId,
        round: h.round,
        sessionId: h.sessionId,
        pmAssignmentId: h.pmAssignmentId,
        subAssignmentId: h.subAssignmentId,
        ...(h.subStreamSessionId !== undefined ? { subStreamSessionId: h.subStreamSessionId } : {}),
        ...(h.pmStreamSessionId !== undefined ? { pmStreamSessionId: h.pmStreamSessionId } : {}),
        ...(h.queued === true ? { queued: true } : {}),
        startedAt: h.startedAt,
      });
    }
    return out;
  }

  /**
   * 心跳死亡清扫（RouterService 定时驱动）：
   * 在途 && now - lastHeartbeatAt > HEARTBEAT_DEAD_THRESHOLD_MS → settle failed。
   * 子 agent 崩溃 / 事件循环冻结 / 进程被回收都表现为心跳静默——统一在此判死。
   *
   * @returns 死亡链清单（调用方逐条构造 synthetic task_reply failed 走统一回传路径）
   */
  sweepDead(): DeadChain[] {
    const now = this.nowFn();
    const dead: DeadChain[] = [];
    for (const h of this.chains.values()) {
      if (h.status !== 'in_flight') continue;
      // P2 裁决协议豁免：等待裁决期间子 agent runtime 在 standby，无心跳是
      // 正常的——outcome='needs_input' 的链不判死（终局由队长拍板 followup
      // 复位或链级取消收口）
      if (h.outcome === 'needs_input') continue;
      // 排队豁免（派发按供应商并发上限 spec 2026-11-28 §5.7）：排队中的链
      // 尚未开始执行，没有心跳是排队常态而非死亡信号——不判死（出队
      // clearQueued 会把计时基准刷回出队时刻；终局由取消路径或出队后重计收口）
      if (h.queued === true) continue;
      const silentMs = now - h.lastHeartbeatAt;
      if (silentMs <= HEARTBEAT_DEAD_THRESHOLD_MS) continue;
      h.status = 'done';
      h.outcome = 'failed';
      h.body = `子 agent 心跳超时（${Math.round(silentMs / 1000)} 秒无进度信号），判定无响应`;
      h.toolCallsUsed = h.toolCallsUsed ?? 0;
      h.completedAt = now;
      this.enforceSettledCap();
      this.notifyExit(h.taskId, 'dead');
      dead.push({ taskId: h.taskId, pmAssignmentId: h.pmAssignmentId, reason: h.body });
    }
    return dead;
  }

  /** settled 容量驱逐：超 CHAIN_SETTLED_CAP 时按插入序删最旧 settled（in_flight 不驱逐） */
  private enforceSettledCap(): void {
    let settledCount = 0;
    for (const h of this.chains.values()) {
      if (h.status !== 'in_flight') settledCount++;
    }
    if (settledCount <= CHAIN_SETTLED_CAP) return;
    for (const [taskId, h] of this.chains) {
      if (h.status !== 'in_flight') {
        this.chains.delete(taskId);
        return;
      }
    }
  }
}

/** 生产单例（RouterService / 测试种子共用同一实例——与 dispatch-wait 模块态同型） */
export const dispatchRegistry = new DispatchRegistry();

/** 测试用：清空生产单例链表（用例隔离——registry 生命周期 = 主进程生命周期） */
export function __resetDispatchRegistryForTest(): void {
  dispatchRegistry.clear();
}
