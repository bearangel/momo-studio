// electron/src/main/agent/dispatch-registry.ts
//
// v2.9 事件驱动 dispatch（spec 2026-09-24）：主进程跨轮 dispatch 链真相源。
//
// 背景：runtime 子进程每轮 task-end 即退出——PM 子进程内的 pendingReplies /
// bgHandles 状态不跨轮存活。PM 回合结束后子 agent 的迟到回执在
// RouterService.notifyTaskReply 侧因无活跃子进程被静默丢弃；PM 对子 agent
// 是否仍在运行零感知（followup 盲等 9 分钟的根因）。
//
// 本注册表把链状态上移主进程，补齐事件驱动模型的三块基石：
//   1. routeDispatch 注册（同步 dispatch / dispatch_bg / followup 统一入表），
//      routeTaskReply 心跳（in_progress）与终态翻转——链真相跨 PM 轮次存活
//   2. PM 空闲快照（markPmIdle）：在途链置 awaitWake——翻转后自动注入唤醒
//      （dispatch-result 消息行 + routeUserChat 新回合，RouterService 驱动）
//   3. 心跳死亡检测：子 agent 每 HEARTBEAT_INTERVAL_MS 上报 in_progress，
//      超过 HEARTBEAT_DEAD_THRESHOLD_MS 无心跳判无响应——RouterService 清扫
//      后经统一 task_reply 路径回 failed（同步等待立即 reject，不再死等 9 分钟）
//
// 纯逻辑模块：无计时器、无 IPC、无 DB——清扫节奏与投递动作由 RouterService
// 驱动；时钟可注入（单测 fake clock，momo-test-rules 保真度纪律）。

/** 链状态：in_flight 在途 / done 已收终态回执 / cancelled 已取消（abort 止损） */
export type ChainStatus = 'in_flight' | 'done' | 'cancelled';

/**
 * 子任务结局：completed 成功；failed 失败；needs_input 等待裁决（P2 裁决协议
 * spec 2026-11-22-dispatch-scheduling-p2 §5.3——链不进 done，保持 in_flight +
 * outcome='needs_input'，等待队长拍板 followup 复位）
 */
export type ChainOutcome = 'completed' | 'failed' | 'needs_input';

/**
 * 用户停止链的细分（deliverChainResult 标题分支依据）：
 * - runtime-stopped：用户停止 agent runtime（W4，2026-11-04 事故 A 面）
 * - task-cancelled / task-paused：用户任务级取消/暂停（W4 残留缺口——链被单独
 *   中断流但不清链，曾 233 秒后被 sweepDead 误判成心跳超时）
 */
export type UserStopKind = 'runtime-stopped' | 'task-cancelled' | 'task-paused';

/** 单条 dispatch 链的主进程侧句柄 */
export interface DispatchChainHandle {
  /** 链 ID（dispatch 事件的 task_id，单点生成沿线透传） */
  taskId: string;
  /** PM assignmentId（dispatch_from）——投递唤醒的目标 runner key */
  pmAssignmentId: string;
  /** 子 agent assignmentId（dispatch_to） */
  subAssignmentId: string;
  /** 链所在会话（dispatch 事件 roomId）——投递 routeUserChat 的目标会话 */
  sessionId: string;
  /** 子 agent 流 id（sub_stream_session_id） */
  subStreamSessionId?: string;
  /** PM 当前流 id（tool_stream_session_id）——在途轮被拒时 steer 定位键 */
  pmStreamSessionId?: string;
  /** 本轮是否 followup 追问轮——恒投递（PM 显式在等答案） */
  isFollowupRound: boolean;
  status: ChainStatus;
  outcome?: ChainOutcome;
  body?: string;
  toolCallsUsed?: number;
  /** 用户停止 agent runtime 判停（settleUserStop 置位）——回执标题行据此显示「被用户停止」而非「失败」（2026-11-04 事故 A 面） */
  userStopped?: boolean;
  /** 用户停止细分（settleUserStop 置位）——标题行据此区分「被用户停止/已被用户取消/已被用户暂停」 */
  userStopKind?: UserStopKind;
  startedAt: number;
  /** 最近一次心跳（或注册）时刻——死亡检测基准 */
  lastHeartbeatAt: number;
  completedAt?: number;
  /** PM 空闲快照置位：在途链翻转后自动投递（cancelled 恒不投递） */
  awaitWake: boolean;
  /** 已投递标记——防同一终态重复唤醒 PM */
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
 * 与 dispatch-wait BG_SETTLED_CAP 同语义（跨轮侧容量更大：链含注入语义）。
 */
export const CHAIN_SETTLED_CAP = 64;

/**
 * 进度分段最小间隔（2026-11-04 事故 B 面）：同链两条【进度分段】会话行的
 * 最小时间距离。事件时判定（routeTaskReply 心跳 piggyback 的时间检查），
 * 非定时器——且自上次发射后无新工具活动时永不发射。
 */
export const PROGRESS_SEGMENT_INTERVAL_MS = 2 * 60_000;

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
  startedAt: number;
}

/**
 * 主进程 dispatch 链注册表。moduleId 级单例 dispatchRegistry 供生产使用；
 * 测试可 new DispatchRegistry({ now }) 注入 fake clock。
 */
export class DispatchRegistry {
  private readonly chains = new Map<string, DispatchChainHandle>();
  private readonly nowFn: () => number;
  /** 进度分段节流状态（taskId → 上次发射时刻 + 发射时的工具调用计数）——链单例内存态，重启丢失可接受 */
  private readonly progressThrottle = new Map<string, { lastEmitAt: number; lastToolCount: number }>();

  constructor(opts?: { now?: () => number }) {
    this.nowFn = opts?.now ?? ((): number => Date.now());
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
      existing.awaitWake = false;
      existing.startedAt = this.nowFn();
      existing.lastHeartbeatAt = existing.startedAt;
      existing.subStreamSessionId = input.subStreamSessionId;
      existing.pmStreamSessionId = input.pmStreamSessionId;
      existing.round += 1;
      this.progressThrottle.delete(input.taskId); // 新一轮进度从零起算（首条 ≥1 活动即发）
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
      awaitWake: false,
      delivered: false,
      round: 1,
    });
    return true;
  }

  /** 查询单链（dispatch_status 类消费 / 测试断言）；不存在返回 undefined */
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
   * 进度分段闸门（2026-11-04 事故 B 面，routeTaskReply 心跳 piggyback 消费）：
   *  - 首条：≥1 工具活动立即放行（用户尽快看到「动起来了」），零活动不放行
   *  - 后续：距上次发射 ≥ PROGRESS_SEGMENT_INTERVAL_MS 且工具计数较上次发射
   *    有增长才放行（双闸——静默链永不刷屏，83 分钟零信号的事故面不复发）
   * 放行即落位新节流状态（调用方免二次记账）。纯内存时间检查，无定时器。
   */
  progressGate(taskId: string, toolCalls: number): boolean {
    const h = this.chains.get(taskId);
    if (!h || h.status !== 'in_flight') return false;
    const now = this.nowFn();
    const st = this.progressThrottle.get(taskId);
    if (st === undefined) {
      if (toolCalls < 1) return false;
    } else {
      if (toolCalls <= st.lastToolCount) return false;
      if (now - st.lastEmitAt < PROGRESS_SEGMENT_INTERVAL_MS) return false;
    }
    this.progressThrottle.set(taskId, { lastEmitAt: now, lastToolCount: toolCalls });
    return true;
  }

  /** 链终态 / 取消时清理进度分段节流状态（防 Map 无界增长；settle/cancel/sweep 共用） */
  private clearProgressState(taskId: string): void {
    this.progressThrottle.delete(taskId);
  }

  /** 测试用：清空全部链（生产禁用——经模块级 __resetDispatchRegistryForTest） */
  clear(): void {
    this.chains.clear();
    this.progressThrottle.clear();
  }

  /**
   * 终态翻转（completed / failed / needs_input 统一入口）。
   * - completed / failed：链 → done + outcome 落定（幂等：非在途 → undefined，
   *   迟到回执不覆盖终态）
   * - needs_input（P2 裁决协议）：链**不进 done**——status 保持 in_flight +
   *   outcome='needs_input' + awaitWake=true + body 存裁决载荷原文；等待队长
   *   拍板 followup register 接管复位。等待期间幂等：重复 needs_input →
   *   undefined（防重复触发 PM 裁决投递）；迟到终态回执 → undefined（等待态
   *   不被覆盖——子 agent standby 后不应再有产出，出路由 followup register /
   *   cancel / settleUserStop 承担）
   *
   * @returns 翻转后的句柄快照（调用方据 isFollowupRound / awaitWake 决定投递；
   *          needs_input 快照由 router-service 走裁决直投，不经 takeDeliverable）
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
      h.awaitWake = true;
      return { ...h };
    }
    h.status = 'done';
    h.outcome = status === 'completed' ? 'completed' : 'failed';
    h.body = body;
    h.toolCallsUsed = toolCallsUsed ?? 0;
    h.completedAt = this.nowFn();
    this.clearProgressState(taskId);
    this.enforceSettledCap();
    return { ...h };
  }

  /**
   * 用户停止链判停统一入口（stopAgentRuntime / 任务级取消/暂停联动）：
   * in_flight → done failed + userStopped 置位（kind 细分标题行——W4「被用户
   * 停止」/ 任务级「已被用户取消/已被用户暂停」）——区别于 sweepDead 的心跳
   * 超时误判（用户动作 233 秒后曾被报成「判定无响应」，PM 据假回执误判基础
   * 设施故障）。回执正文由调用方注入（含审计/账本实数）。幂等：非在途 → undefined。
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
    this.clearProgressState(taskId);
    this.enforceSettledCap();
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
   * （waitForTaskReply resolve / gather 收割）——等同已投递，永不自动送达。
   * 幂等；句柄不存在（被容量驱逐 / 迟到）no-op。
   * 顺序保证：settle 先于子进程转发（routeTaskReply 内 applyRegistryReply 先于
   * notifyTaskReply），ack 必然到达于 settle 之后，无需预缓存分支。
   */
  markConsumed(taskId: string): void {
    const h = this.chains.get(taskId);
    if (h) h.delivered = true;
  }

  /**
   * 取消在途链（abort_dispatch / dispatch_cancel 消费）：cancelled 恒不投递、
   * 迟到回执经 settle 幂等忽略。非在途 → undefined（幂等取消）。
   */
  cancel(taskId: string): DispatchChainHandle | undefined {
    const h = this.chains.get(taskId);
    if (!h || h.status !== 'in_flight') return undefined;
    h.status = 'cancelled';
    h.completedAt = this.nowFn();
    this.clearProgressState(taskId);
    this.enforceSettledCap();
    return { ...h };
  }

  /** 回合级级联（spec §7.3）：取消某 PM 流派生的全部在途链，返回 taskId 清单（幂等：终态/跨流不动） */
  cancelByPmStream(pmStreamSessionId: string): string[] {
    const out: string[] = [];
    for (const h of this.chains.values()) {
      if (h.pmStreamSessionId !== pmStreamSessionId || h.status !== 'in_flight') continue;
      h.status = 'cancelled';
      h.completedAt = this.nowFn();
      this.clearProgressState(h.taskId);
      out.push(h.taskId);
    }
    if (out.length > 0) this.enforceSettledCap();
    return out;
  }

  /** 会话级级联（spec §7.5）：取消该会话全部在途链，返回 taskId 清单（与 cancelByPmStream 同构） */
  cancelBySession(sessionId: string): string[] {
    const out: string[] = [];
    for (const h of this.chains.values()) {
      if (h.sessionId !== sessionId || h.status !== 'in_flight') continue;
      h.status = 'cancelled';
      h.completedAt = this.nowFn();
      this.clearProgressState(h.taskId);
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
        startedAt: h.startedAt,
      });
    }
    return out;
  }

  /**
   * PM 空闲快照（AgentRunner 活跃归零回调消费）：该 PM 全部在途链置 awaitWake——
   * 此后翻转的终态需要自动投递（PM 已结束回合，子进程侧状态随之消失）。
   * PM 仍在回合内翻转的链不经此路径（子进程 bgHandles 已收割，正常流）。
   *
   * B4(i)（质量 review 2026-09-24）：deliverSettledUndelivered = 回合被强制截断
   * （预算耗尽/中断/错误/崩溃）——PM 没有公平机会 gather，已翻转未投递的链
   * 一并置 awaitWake 补投；正常收尾不补投（gather 契约）。
   * A8（spec §6.2）：roundStartedAt 窗口收紧补投面——只补「本回合窗口内」
   * （completedAt >= roundStartedAt）settle 的链。老回合遗留的 settled 链即便
   * 未投递也不翻（子进程重启等场景状态已失，强行唤醒 = 重复轰炸 ack 丢失前
   * 已消费的结果）。缺省 0 = 全量补投（B4(i) 原语义，兼容无窗口的调用方）。
   */
  markPmIdle(
    pmAssignmentId: string,
    opts?: { deliverSettledUndelivered?: boolean; roundStartedAt?: number },
  ): void {
    for (const h of this.chains.values()) {
      if (h.pmAssignmentId !== pmAssignmentId) continue;
      if (h.status === 'in_flight') {
        h.awaitWake = true;
      } else if (
        opts?.deliverSettledUndelivered &&
        h.status === 'done' &&
        h.completedAt !== undefined &&
        !h.delivered &&
        !h.isFollowupRound &&
        h.completedAt >= (opts.roundStartedAt ?? 0) // spec §6.2：仅本回合窗口内翻转的链
      ) {
        h.awaitWake = true;
      }
    }
  }

  /**
   * 取走待投递终态链（RouterService 在 PM 空闲时机调用）：
   * (isFollowupRound || awaitWake) && done && 未投递 → 标记 delivered 并返回快照。
   * cancelled 恒不投递。take 语义（标记后不再返回）——投递失败由调用方记日志，
   * 不回滚标记（重试投递易造成重复唤醒，宁可一次丢失可查日志）。
   */
  takeDeliverable(pmAssignmentId: string): DispatchChainHandle[] {
    const out: DispatchChainHandle[] = [];
    for (const h of this.chains.values()) {
      if (
        h.pmAssignmentId === pmAssignmentId &&
        h.status === 'done' &&
        !h.delivered &&
        (h.isFollowupRound || h.awaitWake)
      ) {
        h.delivered = true;
        out.push({ ...h });
      }
    }
    return out;
  }

  /**
   * B6（质量 review 2026-09-24）：单条取走（条件同 takeDeliverable）——串行投递
   * 循环逐条消费：第一条投递后 PM 占线，余下链不预标 delivered，留给下一个
   * idle 边沿（一回合一条，消除并发唤醒）。无候选返回 undefined。
   */
  takeNextDeliverable(pmAssignmentId: string): DispatchChainHandle | undefined {
    for (const h of this.chains.values()) {
      if (
        h.pmAssignmentId === pmAssignmentId &&
        h.status === 'done' &&
        !h.delivered &&
        (h.isFollowupRound || h.awaitWake)
      ) {
        h.delivered = true;
        return { ...h };
      }
    }
    return undefined;
  }

  /**
   * B4(ii)（质量 review 2026-09-24）：取走 done-未投递链并标记 delivered。
   * routeDispatch 在链复用（register 会重置回执字段）前调用——上一轮终态
   * 从未投递时立即发射投递（注册在同链上进行，不能靠 awaitWake 旗标——
   * 会被复用重置抹掉）。非该状态 → undefined（no-op）。
   */
  requeueUndelivered(taskId: string): DispatchChainHandle | undefined {
    const h = this.chains.get(taskId);
    if (!h || h.status !== 'done' || h.delivered) return undefined;
    h.delivered = true;
    return { ...h };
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
      const silentMs = now - h.lastHeartbeatAt;
      if (silentMs <= HEARTBEAT_DEAD_THRESHOLD_MS) continue;
      h.status = 'done';
      h.outcome = 'failed';
      h.body = `子 agent 心跳超时（${Math.round(silentMs / 1000)} 秒无进度信号），判定无响应`;
      h.toolCallsUsed = h.toolCallsUsed ?? 0;
      h.completedAt = now;
      this.clearProgressState(h.taskId);
      this.enforceSettledCap();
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
