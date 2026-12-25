// electron/src/main/agent/agent-runner.ts
//
// AgentRunner（task-driven runtime 架构核心）——每个 agent_assignment 一个。
//
// v1：单 task 串行（per-agent max=1）。task 到达 → acquire warm runtime →
//     通过 IPC 注入 task config → 子进程跑 chat loop → end chunk → release runtime。
// v2：多 task 并发（warm pool 多 acquire）。
//
// spawn 实现由 runtime-spawner 提供（fork runtime-entry）；配置类型 AgentRuntimeOpts
// 定义在 runtime-config.ts（Task 13 起 v1 runtime-manager 双轨已删除，本模块是
// 唯一的 runtime 执行入口）。
//
// 生命周期契约（C1/C3 修复后的完整链路）：
//   1. executeTask → acquire warm runtime → 注册 message handler → 注入 task-config
//   2. 子进程跑 chat loop，逐 chunk 上报（start/text/.../end）
//   3. 子进程在 end 之后还要发 task_reply（dispatch 场景）与 task-end，再 self-exit
//      ——因此 task-driven（taskId 非空）在收到 end 时【不 kill】，只记录 finish
//      状态并武装 15s 安全兜底计时器；收到 task-end 或 child exit 才收尾
//      （终态转换 → release）。旧实现收到 end 立即 SIGTERM，会掐断子进程
//      尚未 flush 的 task_reply / task-end，PM 侧 dispatch 挂满 9 分钟超时（C3）。
//   4. ephemeral chat（taskId=null）无后续 IPC 依赖，保持旧语义：end 即回收。
import type { ChildProcess } from 'node:child_process';
import type { WarmPool, WarmRuntime } from './warm-pool';
import {
  parseTurnModelOverride,
  type AgentRuntimeOpts,
  type ExpandedContext,
  type SteerReplayItem,
  type TurnModelOverride,
} from './runtime-config';
import type { CycleTurnContext } from './dispatch';
import { logger } from '../logger';
import { getDb } from '../storage/db';
import { getTask, updateTask, type TaskRow } from '../storage/tasks/repo';
import { isTerminal } from '../storage/tasks/state-machine';
import { submitRun, failRun, cancelActiveRun, interruptRunForRestart, emitRunChanged, emitHumanChanged, emitRemoteIntervene, type TaskRunChangedEvent, type HumanChangedEvent, type DeliverableInput, type LifecycleEventMessage } from '../task/lifecycle-runs';
import type { HumanRequestRow } from '../storage/tasks/human-requests-repo';
import { finalizeStreamOnCrash, pushSessionMessage, handleStreamChunk } from './stream-relay';
import { insertMessage } from '../storage/messages/repo';
import { scheduleExtraction } from '../memory/extraction';
import { resolveMaxToolCalls } from '../settings/crud';
import { notifyExecutor } from '../task/executor';
import {
  resetQuotaRetryCount,
} from '../task/quota-resume';
import { clearLaneIfMatch } from './session-lane';
import { chainFailureReason } from './chain-failure-text';
// 会话临时模型不可用的类型化错误住零依赖叶子（抛出方是本模块、辨认方是 router-service——
// 本模块本来就依赖它，类若住在这里两边就成环）
import { TurnModelUnavailableError } from './turn-model-unavailable-error';
// 会话临时模型解析链（spec 2026-12-15-member-session-model-override §5 / §6.3）：「某一轮
// 实际用哪个模型」只从这里取。member-model 的静态 import 闭包含 task/executor 与
// dispatch-concurrency-gate、不含本模块——本模块 import 它不成环（闭包外 → 闭包内）。
import { buildTurnModelOverride, hasMemberRow, resolveTurnModel, type ResolvedModel } from './member-model';

// browser 工具 IPC 桥（主机验收 P0 修复）：子进程 browser-op 请求在此路由到
// 主进程真实编排面（BrowserManager 只能活在主进程），见 browser/op-router.ts
import { routeBrowserOp } from '../browser/op-router';
// v2.4.x 网络信任门（spec 2026-09-13 §5）：子进程 net-trust-op 请求在此路由到
// 主进程信任门（grants/等待表/推卡都活在主进程）；任务终态同步清理会话级授权
import { handleNetTrustOp } from '../sandbox/network-trust';
import {
  reapProcessGroups,
  sweepRoundEscapes,
  listRoundProcesses,
  killRoundProcess,
  keepRoundProcess,
  listRoundProcessesWin,
  killRoundProcessWin,
  keepRoundProcessWin,
  winEngine,
} from '../sandbox/process-registry';

/**
 * 回合起点失败关闭的文案（成员三层都没有模型，spec 2026-12-15 附录 C R-P14）——message 即
 * 给用户看的那句。与拉起失败气泡的标题（router-service.writeSpawnFailureBubble 的
 * ModelNotConfiguredError 分支）说的是同一个出路，语境不同（一个是回合没有启动、一个是
 * 运行时没能拉起），不共用常量。
 */
const NO_MODEL_TURN_TEXT =
  '该智能体没有配置模型，本轮未启动。请点会话头部的模型芯片为本次会话选择模型，或到智能体页编辑成员设置模型后重发。';

/** task 配置——由上层（消息路由层）构造后传给 executeTask */
export interface TaskConfig {
  /** task 主键；null = ephemeral chat（非 task 调度的即时对话） */
  taskId: string | null;
  /**
   * 任务宿主回合标记（turn reconciliation spec 2026-09-28 §6）：kickoff 来源
   * 任务 ID。与 taskId 语义分立（boundary-rules 一义一名）——taskId 非空触发
   * task-driven 生命周期（end 不 kill / task-end 终态自动转换 / 崩溃转 failed），
   * kickoff 流刻意保持 ephemeral（见本文件「kickoff 驱动的执行流是 ephemeral」
   * 注释），hostTaskId 仅随 task-config 下发供 runtime 收尾对账门禁消费。
   */
  hostTaskId?: string;
  /** 执行房间 ID（agent 在此房间输出流式回复） */
  executionSessionId: string;
  /** 用户输入的正文 */
  body: string;
  /** 流式会话 ID（贯穿 start→end chunk 的唯一标识） */
  streamSessionId: string;
  /** 消息 metadata（mentions 等） */
  mentions?: string[];
  /**
   * dispatch 模式：父 agent（PM）派来的任务上下文。
   * 设置时本 task 是 sub-agent 收到 PM 的 dispatch（走 handleDispatch 流程）；
   * 未设置时是顶层用户消息触发的即时对话。
   * 形状与 runtime-entry 的 TaskConfigMsg.dispatchContext 保持一致。
   */
  dispatchContext?: {
    /** PM 的 assignmentId（dispatch event 的 dispatch_from） */
    fromAssignmentId: string;
    /** dispatch event 的 task_id（用于回 task_reply 关联） */
    task_id: string;
    /**
     * **2026-11-22 起废弃**：类型保留仅为线协议兼容，主进程不再写入（子任务
     * 预算跟随用户预设解析链），子进程 runtime 亦不再消费。
     */
    tool_budget?: number;
    /** PM 的 streamSessionId（renderer 据此把子 agent 流嵌套渲染到 PM 气泡内对应 chip） */
    tool_stream_session_id?: string;
    /**
     * 裁决通道已关闭（派发链配额续跑轮专用，resumeTask 写入；Ruling P2-R17）：配额失败
     * 当轮的 failed 回执已把链在队长侧（dispatch-registry）落定，续跑轮的裁决请求无人
     * 受理。runtime 据此不向模型展示 request_adjudication、不注入 signalAdjudication；
     * 幻觉调用得到「通道已关闭」的人话说明。缺省 = 通道开放（普通派发轮 / 追问轮）。
     * 与 runtime-config.ts 的 TaskConfig.dispatchContext 同型（契约对，两端同改）。
     */
    adjudicationClosed?: boolean;
  };
  /**
   * v2.6.0 断点续跑（spec §5.2）：断点回合重建段载荷。由 resumeTask 编排层
   * （electron/src/main/task/resume.ts）组装后随 TaskConfig 传入 executeTask，
   * 经 child.send({ type: 'task-config', resume, ... }) 透传到子进程。
   * 子进程 runTaskChatLoop 把它作为 runChatLoop 第 10 参 resumeTurn 续接。
   */
  resume?: {
    messages: import('./llm-provider').LLMMessage[];
    toolCallsUsed: number;
    /** 待重放 steer = 原文 + context 元数据（Task 6 审查修复：消费点渲染，非包装体） */
    steers: SteerReplayItem[];
    degenerate: boolean;
  };
  /**
   * v2.8.0 Orchestration（Task 6）：followup 续聊前缀——routeDispatch 从 dispatch
   * 事件 content.history_prefix 映射而来（executeFollowup 生产），经
   * child.send({ type: 'task-config' }) 透传到子进程 runChatLoop 拼接。
   * 未携带时载荷无该字段（既有 dispatch 零变化）。
   */
  historyPrefix?: import('./llm-provider').LLMMessage[];
  /**
   * v2.11 输入框上下文（spec 2026-09-16 §5.4）：RouterService 展开后的用户
   * 指定 skill 正文与文件内容，经 task-config / steer 线协议下发（不落库、
   * 不回 renderer）。与 runtime-config.ts TaskConfig.context 同型。
   */
  context?: ExpandedContext;
  /**
   * 多模态团队路由提示（spec 2026-09-26-image-input-multimodal §8 场景 2）：
   * routeUserChat 在「团队会话 + 接待者非 vision + 消息带图 + 存在 vision 成员」
   * 时构造，随 task-config 下发；runtime 据此向 leader 注入一次性系统提示
   * （不落库）。与 runtime-config.ts TaskConfig.visionHint 同型。
   */
  visionHint?: { members: Array<{ name: string; model: string }> };
  /** 多模态能力每消息现解析（2026-09-26 P0，同 runtime-config TaskConfig.vision） */
  vision?: boolean;
  /**
   * P1 Task 8（设计 2026-11-24 §6.7）：新回合周期语境与已有回执。RouterService
   * 构造 ephemeral TaskConfig 时填充（会话有未闭合周期——典型为上一回合异常
   * 结束、周期未闭合的续作回合）；子进程 runTaskChatLoop 在首次 LLM 请求前经
   * applyCycleCtxFromTaskConfig 消费（周期语境 + 链集入会话表、非在途链回执
   * 灌缓存）。缺省（旧 task-config / 子任务派发）不携带——既有行为零变化。
   * 与 runtime-config.ts 的 TaskConfig.cycleCtx 同型。
   */
  cycleCtx?: CycleTurnContext;
  /**
   * 叫起回合标记（设计 2026-11-26-autonomous-leader-continuous-reply §6.7）：
   * 'wake' = 回执投递叫起的回合（主进程投递队列填充）。executeTask 条件展开
   * 透传到子进程 task-config 载荷（设置时带、缺省不带——wire 零变化）；
   * 子进程侧消费语义见 runtime-config.ts 的 TaskConfig.turnKind 注释。
   * 接线锁：tests/agent/cycle-turn-start.test.ts「IPC 透传」turnKind 两用例
   * ——摘掉 executeTask 的条件展开该锁必红（字段静默丢失不报错）。
   * 与 runtime-config.ts 的 TaskConfig.turnKind 同型。
   */
  turnKind?: 'wake';
}

/** notifyTaskReply 的入参——camelCase（旧直推时代由 RouterService 从 task_reply
 *  event 转换而来；该转换与调用已随直推通道退役，接口仅为保留方法的形状存在） */
export interface TaskReplyNotification {
  taskId: string;
  status: string;
  body: string;
  progressPct?: number;
  toolCallsUsed?: number;
}

/** 回合收尾原因（onIdle 第四参——Task 7 据此区分正常收工与强制收尾） */
export type FinishReason = 'stop' | 'budget_exhausted' | 'interrupted' | 'error';

/**
 * steer 第 6 参选项（设计 2026-11-26-autonomous-leader-continuous-reply §6.8）：
 * 回执注入的载荷与强制滚动标记。receipt 形状与子进程侧
 * parseSteerReceiptPayload 的校验契约一致（缺字段整条回执会被拒收重投）。
 */
export interface SteerOptions {
  /** 回执标记（§6.8 落库形状 {taskId, round, status} + toolCallsUsed——子进程追扣预算用） */
  receipt?: {
    taskId: string;
    round: number;
    status: import('./receipt-meta').ReceiptStatus;
    toolCallsUsed: number;
  };
  /** 强制滚动（D12 / INV-6）：无新文本也先换行——回执行落在两行之间 */
  forceRoll?: true;
  /**
   * 回应义务标记（设计 2026-12-16-user-interjection-response R1）：这条 steer 是
   * 用户插话，子进程读到后必得回应。显式声明、不靠子进程推断（排队提示 / 重复
   * 派发拒绝提示都是裸 steer，周期超时聚合注入也带 'user_note'）。只在为 true
   * 时随 IPC 下发——不带时载荷零变化。
   */
  respond?: true;
}

/** AgentRunner 构造选项 */
export interface AgentRunnerOpts {
  /** agent_assignment 主键（instanceId） */
  agentAssignmentId: string;
  /** agent 本地身份（agent_user_id 列；展示名解析用，v2 Task 10 起非 Matrix userId） */
  agentUserId: string;
  /** 所属 workspace ID */
  workspaceId: string;
  /**
   * workspace 根目录（startAgentRuntime 的 AgentRuntimeOpts 同值透传）——
   * 回合收尾的逃逸清扫（sweepRoundEscapes）扫描根。缺省时逃逸补扫跳过
   * （组收割不受影响）。
   */
  workspaceDir?: string;
  /** runtime 配置（task-driven 模式下由 warmPool spawn 注入，runner 自身不直接使用） */
  config?: AgentRuntimeOpts;
  /**
   * 作用域团队归属（2026-12-01 团队作用域设计；T6 常驻判定作用域化）——
   * 常驻判定（hasWaitingDispatchWork）按它过滤等待工作：undefined = 旧构造 /
   * 测试缺省 → 不过滤（保持全量保守语义：宁可多常驻、不可断链）；null =
   * 基础作用域 → 只认执行会话无团队归属的等待工作；字符串 = 团队作用域 →
   * 只认挂该团队会话的等待工作。注册表构造时传 scope.teamId。
   */
  teamId?: string | null;
  /** 共享 warm pool（多个 AgentRunner 可共用同一 pool） */
  warmPool: WarmPool;
  /**
   * C3 安全兜底宽限期（毫秒）：end chunk 之后等待 task-end / child exit 的
   * 上限，超时强制收尾（kill 子进程 + 终态转换）。缺省 15s；测试可注入小值。
   */
  taskEndGraceMs?: number;
  /**
   * v2.9 事件驱动 dispatch（spec 2026-09-24）：活跃 task 归零回调——PM 一轮
   * 结束（ephemeral end / task-end 收尾 / 兜底计时器强制收尾 / 子进程退出
   * 均含）时触发。RouterService.onPmIdle 据此驱动空闲边沿（未确认注入重投 /
   * 周期闭合判定 / 收尾提醒——原「PM 空闲快照 + persistUndeliveredReceipts
   * 落行」机器已随统一回执投递队列退役）。fire-and-forget：回调抛错只记
   * 日志，绝不影响收尾链路。
   * B4(i)：forcedExit 标记回合是被强制截断（预算/中断/错误/崩溃）——Router
   * 据此对已翻转未投递的链补投。
   * A8（spec §6.2）：roundStartedAt = 本回合 executeTask 入口时刻——Router
   * 据此把 forcedExit 补投收紧到「本回合窗口内 settle 的链」（ack 丢失兜底
   * 不放大为陈年链重复轰炸）。
   * autonomous-leader（2026-11-26）：finishReason = 本回合收尾原因（见
   * FinishReason）——Task 7 周期闭合判定据此区分正常收工与强制收尾。
   */
  onIdle?: (
    assignmentId: string,
    forcedExit: boolean,
    roundStartedAt: number,
    /** 结束回合的 executionSessionId（AL-R22：空闲边沿按会话生效——必填，逼出全部触发点） */
    executionSessionId: string,
    finishReason?: FinishReason,
  ) => void;
}

/** 活跃 task 记录——keyed by streamSessionId */
/** abort 后等待子进程自终局的预算；超时主进程强杀（spec 2026-11-19 abort-tool-inflight §3.2） */
const ABORT_FORCE_KILL_MS = 5_000;

interface ActiveTask {
  streamSessionId: string;
  /** 执行会话 ID（任务完成触发记忆提取用；与 TaskConfig.executionSessionId 同源） */
  executionSessionId: string;
  runtime: WarmRuntime;
  taskId: string | null;
  /** 回合开始时刻（进程逃逸清扫的时间窗锚点） */
  startedAt: number;
  /** 注册到 child 的 message handler，destroy/end 时用于 off 反注册 */
  messageHandler: (msg: unknown) => void;
  /** 最近一次 end chunk 的完成状态（task-end 终态映射依据；未见 end 时 undefined） */
  lastFinish?: { finishReason: FinishReason; error?: string };
  /** C3 安全兜底计时器（end 之后武装，task-end / exit / destroy 时清除） */
  safetyTimer?: NodeJS.Timeout;
}

/** task-end 到达后仍未收尾的兜底宽限上限 */
const DEFAULT_TASK_END_GRACE_MS = 15_000;

/**
 * task-end IPC 的 usageTotal 载荷校验（R3，camelCase 形态——与 toolCallsUsed
 * 同一消息的命名约定）。宽进：字符串/负数/NaN/缺字段一律 undefined（旧子进程
 * 不携带该字段、坏字段按缺席），绝不抛错——遥测是旁路，不得影响收尾链路。
 */
function parseUsageTotalCamel(
  raw: unknown,
): { promptTokens: number; completionTokens: number } | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const u = raw as { promptTokens?: unknown; completionTokens?: unknown };
  const ok = (v: unknown): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0;
  if (!ok(u.promptTokens) || !ok(u.completionTokens)) return undefined;
  return { promptTokens: u.promptTokens, completionTokens: u.completionTokens };
}

/**
 * lifecycle-event 分发（P1 修复 2026-11-14）：子进程侧 agent 工具（submit_task
 * / request_human / fail_task）emit 的 run/human 事件经 child IPC 泵到主进程，
 * 在此回放进本进程 lifecycle-runs 自己的 sink（registerHumanIpc 装配 →
 * renderer 推送）。child 是自有子进程，信任级同 task-op——轻校验 + 防御性
 * 解构，畸形载荷丢弃不抛（消息事件回调里不得崩）。返回 true 表示消息已被
 * 本分支消费（未知通道/缺 channel 同样吞掉，防止漏进流过滤误伤）。
 */
function dispatchLifecycleEvent(msg: unknown): boolean {
  const m = msg as Partial<LifecycleEventMessage>;
  if (m.type !== 'lifecycle-event') return false;
  if (m.channel === 'remote-intervene') {
    // S2 第三通道（2026-11-14）：worker 干预/提交桥事件——回放进主进程 sink
    // （hub/index ensureRemoteInterveneBridge 装配的外发桥）。轻校验同两通道
    const e = m.payload as {
      kind?: unknown;
      request?: { id?: unknown; sessionId?: unknown; kind?: unknown };
      taskId?: unknown;
      runNo?: unknown;
      deliverable?: { summary?: unknown };
    } | null | undefined;
    if (typeof e !== 'object' || e === null) return true;
    if (e.kind === 'request_created') {
      const r = e.request;
      if (
        typeof r === 'object' && r !== null &&
        typeof r.id === 'string' && typeof r.sessionId === 'string' &&
        (r.kind === 'question' || r.kind === 'manual_action' || r.kind === 'tool_gate')
      ) {
        emitRemoteIntervene({ kind: 'request_created', request: r as HumanRequestRow });
      }
    } else if (e.kind === 'run_submitted') {
      if (
        typeof e.taskId === 'string' && typeof e.runNo === 'number' &&
        typeof e.deliverable === 'object' && e.deliverable !== null &&
        typeof e.deliverable.summary === 'string'
      ) {
        emitRemoteIntervene({ kind: 'run_submitted', taskId: e.taskId, runNo: e.runNo, deliverable: e.deliverable as DeliverableInput });
      }
    }
    return true;
  }
  if (m.channel !== 'task:runChanged' && m.channel !== 'human:changed') return true;
  const payload = m.payload;
  if (typeof payload !== 'object' || payload === null) return true;
  if (m.channel === 'task:runChanged') {
    const e = payload as TaskRunChangedEvent;
    if (typeof e.taskId === 'string' && typeof e.runId === 'string' && typeof e.status === 'string') {
      emitRunChanged(e.taskId, e.runId, e.status);
    }
  } else {
    const e = payload as HumanChangedEvent;
    if (
      typeof e.sessionId === 'string' &&
      (e.kind === 'inserted' || e.kind === 'answered' || e.kind === 'expired')
    ) {
      emitHumanChanged({
        sessionId: e.sessionId,
        ...(typeof e.requestId === 'string' ? { requestId: e.requestId } : {}),
        kind: e.kind,
      });
    }
  }
  return true;
}

// === v2.6.0 关机保态（计划补强裁定 1） ===
/**
 * 模块级关机标志——before-quit 链（runtime-registry.destroyAllTaskDrivenRuntimes）
 * 前置置位。true 时 handleChildExit 跳过 failTaskOnCrash（in_progress 任务保留
 * 待启动恢复 T5 检测/续跑），但保留 finalizeStreamOnCrash（消息行标 failed，
 * UI 诚实呈现中断；恢复时翻回 streaming）。正常崩溃路径（未置位）崩溃收尾
 * 语义逐字节保持——回归锁见 tests/agent/shutdown-preserve.test.ts。
 */
let shuttingDown = false;

/**
 * 标记应用正在退出——幂等（重复调用无副作用）。仅 destroyAllTaskDrivenRuntimes
 * 与测试构造调用。
 */
export function markShuttingDown(): void {
  shuttingDown = true;
}

/** 测试用：复位关机标志（防跨用例污染 C2 回归锁）。 */
export function __resetShuttingDownForTest(): void {
  shuttingDown = false;
}

export class AgentRunner {
  private readonly opts: AgentRunnerOpts;
  /** streamSessionId → 活跃 task */
  private readonly activeTasks = new Map<string, ActiveTask>();
  private readonly taskEndGraceMs: number;
  /**
   * A8（spec §6.2）：最近一次 executeTask 入口时刻——onIdle 第三参的数据源。
   * 每回合流派发入口刷新；空闲边沿读它做 forcedExit 补投的窗口起点。
   */
  private lastRoundStartedAt = 0;

  constructor(opts: AgentRunnerOpts) {
    this.opts = opts;
    this.taskEndGraceMs = opts.taskEndGraceMs ?? DEFAULT_TASK_END_GRACE_MS;
  }

  get assignmentId(): string { return this.opts.agentAssignmentId; }
  get agentUserId(): string { return this.opts.agentUserId; }
  get workspaceId(): string { return this.opts.workspaceId; }
  /** v2.9：是否有活跃 task（回合进行中）。原「RouterService 落行循环据此让路——
   * 落行推迟至 idle 边沿」的落行循环已随投递队列退役；主进程判忙走
   * hasActiveForSession（isLeaderBusy 端口） */
  get busy(): boolean { return this.activeTasks.size > 0; }

  /**
   * v2.9：活跃归零时触发 onIdle 回调（ephemeral end / task-end 收尾 / 子进程
   * 退出路径在删除活跃表项后调用）。电平触发：调用时刻 activeTasks 为空即触发
   * （R1 复审修正——实现并非边沿锁存，连续两次空调用会两次触发；各调用方
   * 的触发时机互斥于回合生命周期，消费端幂等）。
   * B4(i)：forcedExit = 本轮收尾非正常 stop（预算耗尽/中断/错误/崩溃/未见
   * end chunk 的兜底）——正常收尾 false。
   * autonomous-leader（2026-11-26）：finishReason 透传给 onIdle 第四参
   * （Task 7 周期闭合判定「正常收尾才闭合」的数据源）。
   * AL-R22（修复环 1）：executionSessionId 透传给 onIdle 第五参——空闲边沿
   * 按会话生效（forcedExit / finishReason 来自刚结束的回合，只对该回合的
   * 会话有意义，不再波及主 agent 名下其它会话）。
   */
  private maybeFireIdle(
    forcedExit: boolean,
    finishReason: FinishReason | undefined,
    executionSessionId: string,
  ): void {
    if (this.activeTasks.size > 0) return;
    if (!this.opts.onIdle) return;
    try {
      this.opts.onIdle(this.opts.agentAssignmentId, forcedExit, this.lastRoundStartedAt, executionSessionId, finishReason);
    } catch (err) {
      logger.warn('onIdle 回调抛错（不影响收尾链路）', {
        assignmentId: this.opts.agentAssignmentId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 启动一个 task（含 ephemeral chat）。
   *
   * 流程：acquire warm runtime → 注册 message handler（监听 end / task-end）→
   * 注入 task config 给子进程 → 返回 streamSessionId。
   *
   * 消息契约（child → main，本 handler 消费；对端生产者 runtime-entry.ts）：
   *   - StreamChunk（start/thinking/text/tool_call/tool_result/end 等）：仅消费
   *     'end'（记录 finish 状态；ephemeral 场景即时回收）
   *   - { type: 'task-end', streamSessionId, taskId, toolCallsUsed?, error? }：
   *     子进程 task 终结信号（end → task_reply → task-end → self-exit 链路的最后一环），
   *     触发任务行终态转换 + runtime 回收
   */
  async executeTask(task: TaskConfig): Promise<{ streamSessionId: string }> {
    // A8：回合起点记在流派发入口——本回合内所有 idle 边沿共用同一窗口锚点。
    // Ruling-8：窗口锚点取存活回合并集——并发回合下取最早起点，防后回合覆写
    // 使前回合窗口内 settle 的链逃出补投（搁浅方向）；串行场景（size===0）
    // 行为与单字段原设计完全一致。
    this.lastRoundStartedAt =
      this.activeTasks.size === 0 ? Date.now() : Math.min(this.lastRoundStartedAt, Date.now());

    // 会话临时模型按轮下发（spec 2026-12-15-member-session-model-override §6.3：解析点只有
    // 一个——task-config 只在本方法发送，五个调用方〔用户消息 / 人工答复 / 叫起 / 派发 /
    // 断点续跑〕——4 个已接线，task/dispatcher.ts 那一处所在的模块生产未接线（2.1 预留）——
    // 都经这里，在调用方各自解析必漏）。先于取运行时解析：本回合的模型不可用时（临时模型
    // 不可用，或成员三层都没有模型）这一轮不占热进程、不登记活跃回合（§6.5 / 附录 C R-P14）。
    const turnModel = await this.resolveTurnModelOverride(task);

    const runtime = await this.opts.warmPool.acquire(this.opts.agentAssignmentId);

    // 注册 message handler：过滤本 task 的 streamSessionId，按消息类型收尾
    const child = runtime.child;
      const messageHandler = (msg: unknown): void => {
      if (typeof msg !== 'object' || msg === null) return;
      const m = msg as {
        type?: string;
        requestId?: unknown;
        streamSessionId?: string;
        finishReason?: 'stop' | 'budget_exhausted' | 'interrupted' | 'error';
        error?: string;
        toolCallsUsed?: number;
        usageTotal?: unknown;
      };
      // browser-op（browser 工具 IPC 桥请求）：载荷以 requestId 关联而非
      // streamSessionId——必须在下方「只处理本 task 的 chunk」过滤之前分发，
      // 否则被拦截丢弃、子进程 60s 挂等超时
      if (m.type === 'browser-op') {
        void this.routeBrowserOpToChild(child, msg);
        return;
      }
      // net-trust-op（网络信任门 IPC 桥请求）：同 browser-op——requestId 关联，
      // 先于 streamSessionId 过滤分发（网络态查询按 op 自带路由，不经流过滤）
      if (m.type === 'net-trust-op') {
        void this.routeNetTrustOpToChild(child, msg);
        return;
      }
      // process-op（回合进程管理桥请求，2026-09-25 E-A）：同上——requestId
      // 关联先于流过滤；授权按消息自带 streamSessionId 在 registry 层校验
      if (m.type === 'process-op') {
        void this.routeProcessOpToChild(child, msg);
        return;
      }
      // task-op（任务工具 hub 侧桥请求，2026-11-09）：hub 连接只活在主进程——
      // create_task routing / list_workgroups 在此代执行
      if (m.type === 'task-op') {
        void this.routeTaskOpToChild(child, msg);
        return;
      }
      // lifecycle-event（生命周期推送转发，2026-11-14 P1）：子进程侧 agent
      // 工具 emit 的 run/human 事件回放进主进程自己的 sink——不带
      // streamSessionId，须先于流过滤分发
      if (m.type === 'lifecycle-event') {
        dispatchLifecycleEvent(msg);
        return;
      }
      // 只处理本 task 的 chunk（同一 runtime 未来可能复用跑多 task）
      if (m.streamSessionId !== task.streamSessionId) return;
      if (m.type === 'end') {
        const active = this.activeTasks.get(task.streamSessionId);
        if (active) {
          active.lastFinish = {
            finishReason: m.finishReason ?? 'stop',
            ...(m.error !== undefined ? { error: m.error } : {}),
          };
        }
        if (task.taskId === null) {
          // ephemeral chat：无后续 IPC 依赖——end 即回收；唯一例外是常驻判定
          // 命中（周期模型 §5.2：队长周期存续期常驻——队长回合的生产形态就是
          // ephemeral，谓词只在 task-driven 收尾消费则本扩展成死代码）。
          // 判定失败按不常驻处理（与 finalizeActiveTask 收尾语义对齐）
          child.off('message', messageHandler);
          if (this.hasWaitingDispatchWork()) {
            this.opts.warmPool.releaseResident(this.opts.agentAssignmentId, runtime);
          } else {
            this.opts.warmPool.release(runtime);
          }
          this.activeTasks.delete(task.streamSessionId);
          // 进程组收割 + 逃逸补扫（与 finalizeActiveTask 同语义——普通用户
          // 对话回合全走本路径，漏钩即全量泄漏）
          reapProcessGroups(task.streamSessionId);
          if (active) this.sweepEscapes(active);
          // v2.3 车道：顶层流收尾让道 + 触发排队放行
          clearLaneIfMatch(task.executionSessionId, task.streamSessionId);
          notifyExecutor();
          // v2.9 事件驱动 dispatch：PM 回合结束——空闲快照 + 未消费回执落行。
          // B4(i)：end chunk 的 finishReason 非 stop（预算/中断/错误）= 强制截断
          this.maybeFireIdle(
            active?.lastFinish ? active.lastFinish.finishReason !== 'stop' : true,
            active?.lastFinish?.finishReason,
            task.executionSessionId,
          );
        } else if (active) {
          // task-driven：不 kill（C3）——end 之后子进程还要发 task_reply / task-end；
          // 武装安全兜底，task-end / exit 迟迟不达时强制收尾
          this.armSafetyTimer(active);
        }
        return;
      }
      if (m.type === 'task-end') {
        // C1：task 终结信号——先转换任务行终态，再回收 runtime（顺序见
        // finalizeActiveTask；task_reply 在子进程侧先于 task-end 发送，此处
        // 收到时链路必然已完整）
        const usageTotal = parseUsageTotalCamel(m.usageTotal);
        this.finalizeActiveTask(task.streamSessionId, {
          ...(m.toolCallsUsed !== undefined ? { toolCallsUsed: m.toolCallsUsed } : {}),
          ...(m.error !== undefined ? { error: m.error } : {}),
          ...(usageTotal !== undefined ? { usageTotal } : {}),
        });
      }
    };
    child.on('message', messageHandler);

    const active: ActiveTask = {
      streamSessionId: task.streamSessionId,
      executionSessionId: task.executionSessionId,
      runtime,
      taskId: task.taskId,
      startedAt: Date.now(),
      messageHandler,
    };
    this.activeTasks.set(task.streamSessionId, active);

    // v2.2 修复（会话工具预算接线）：按 executionSessionId 现解析有效预算
    // （sessions.settings_json.maxToolCalls → global_settings.maxToolCalls），
    // 每条消息派发时随 task-config 下发——修改会话/全局设置后下一条消息即生效，
    // 不受 warm runtime AGENT_CONFIG 定型影响。解析失败（settings_json 损坏等）
    // 不阻塞消息派发：回退子进程 AGENT_CONFIG 默认。
    let resolvedMaxToolCalls: number | undefined;
    try {
      resolvedMaxToolCalls = resolveMaxToolCalls(task.executionSessionId);
    } catch (err) {
      logger.warn('工具预算解析失败，回退运行时默认', {
        executionSessionId: task.executionSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // 注入 task config 给子进程（子进程据此启动 chat loop）
    child.send({
      type: 'task-config',
      taskId: task.taskId,
      // 任务宿主回合标记（turn reconciliation spec §6）：kickoff 来源任务 ID
      // 同型条件透传（摘掉即断链——收尾对账门禁静默失效）
      ...(task.hostTaskId ? { hostTaskId: task.hostTaskId } : {}),
      executionSessionId: task.executionSessionId,
      body: task.body,
      streamSessionId: task.streamSessionId,
      mentions: task.mentions ?? [],
      ...(resolvedMaxToolCalls !== undefined ? { maxToolCalls: resolvedMaxToolCalls } : {}),
      ...(task.dispatchContext ? { dispatchContext: task.dispatchContext } : {}),
      // v2.6.0 断点续跑：透传 resume 载荷到子进程（spec §5.2 接线锁
      // resume.test.ts Part A 锁该透传；摘掉即红）。条件展开避免 undefined 字段
      // 污染 IPC payload（与 dispatchContext / maxToolCalls 同型）
      ...(task.resume ? { resume: task.resume } : {}),
      // v2.8.0 Orchestration（Task 6）：followup 续聊前缀同型透传
      //（dispatch-followup.test.ts 接线锁；摘掉即红）
      ...(task.historyPrefix ? { historyPrefix: task.historyPrefix } : {}),
      // v2.11 输入框上下文同型透传（router-context.test.ts 接线锁；摘掉即红）
      ...(task.context ? { context: task.context } : {}),
      // 多模态团队路由提示（spec 2026-09-26-image-input-multimodal §8 场景 2）
      // 同型条件透传——漏转发该字段则 leader 路由提示在生产静默失效
      //（agent-runner-budget.test.ts「C1 回归锁」；摘掉即红）
      ...(task.visionHint ? { visionHint: task.visionHint } : {}),
      ...(task.vision !== undefined ? { vision: task.vision } : {}),
      // 会话临时模型（spec 2026-12-15 §6.2）：同型条件展开——没有临时模型（含成员有配置
      // 覆盖的情况，那一层经拉起链进 AGENT_CONFIG）时载荷不带 model 键，旧形态零变化。
      // 接线锁：tests/agent/turn-model-override.test.ts「AgentRunner.executeTask 接线锁」。
      ...(turnModel ? { model: turnModel } : {}),
      // P1 Task 8（设计 §6.7）：周期语境随 task-config 原子下发（回执重放不走
      // 单独 IPC 跟随消息——时序窗口会丢）。条件展开与 dispatchContext / resume
      // 同型：旧 TaskConfig 无该字段 → 载荷不带（子进程消费侧 no-op）。接线锁：
      // tests/agent/cycle-turn-start.test.ts「IPC 透传」两用例——摘掉即红。
      ...(task.cycleCtx ? { cycleCtx: task.cycleCtx } : {}),
      // 叫起回合标记（设计 2026-11-26 §6.7）：同型条件展开——载荷逐字段展开的
      // 形态下不显式透传该字段永远到不了子进程（叫起回合会退化成普通回合）。
      // 接线锁：tests/agent/cycle-turn-start.test.ts「IPC 透传」turnKind 两用例。
      ...(task.turnKind ? { turnKind: task.turnKind } : {}),
    });

    return { streamSessionId: task.streamSessionId };
  }

  /**
   * 本回合的会话临时模型（spec 2026-12-15-member-session-model-override §6.2 / §6.3）。
   * 某一轮实际使用的模型 = 该会话对该成员的临时模型 ?? 成员配置 ?? 定义；只有**会话临时**
   * 这一层按轮下发（解析链给出 source === 'session' 时才组装载荷）——成员配置与定义两层
   * 已经在运行时的 AGENT_CONFIG 里（拉起链 / 池内重配置写入），这里不带键、旧形态零变化。
   * 每次调用现解析：正在跑的那一轮不变，下一轮起用新模型。
   *
   * 三类结果分开处理：
   *   - 解析链自身抛错（读库失败）：此刻「有没有模型」不可判——同上方工具预算解析的
   *     降级口径，warn 后不带 model 照常派发，不让一次读库故障卡住全部回合（R-P5）。
   *   - 成员在、三层都没有模型（附录 C R-P14）：这一轮以明确错误收尾。未配置成员可以
   *     靠会话临时模型被拉起来，运行时的底座就是那个临时模型——临时模型清掉之后若照旧
   *     「不带 model」派发，子进程会静默用底座上的旧模型。交 failTurnOnNoModel。
   *     解析链对「成员行不存在」同样回 null，但那不是「三层皆空」——成员行不在的 runner
   *     （被移出的成员留下的运行时、不经成员表构造的夹具）不在此列，维持既有行为。
   *   - 临时模型在场但组不出载荷（供应商已删 / 密钥缺失 / 模型解析失败，§6.5）：不静默
   *     回落到配置模型——交 failTurnOnUnavailableModel 以错误收尾。
   *   - 载荷过不了接收侧的形状守卫：同上按「不可用」收尾（见方法体内的自检）。
   */
  private async resolveTurnModelOverride(task: TaskConfig): Promise<TurnModelOverride | undefined> {
    let resolved: ResolvedModel | null;
    // 「成员在、三层都没有模型」——与「成员行不存在」分开：解析链对两者都回 null，只有前者失败关闭
    let memberWithoutModel = false;
    try {
      resolved = resolveTurnModel(task.executionSessionId, this.opts.agentAssignmentId);
      memberWithoutModel = resolved === null && hasMemberRow(this.opts.agentAssignmentId);
    } catch (err) {
      logger.warn('会话临时模型解析失败，本回合不带 model（回落运行时的配置模型）', {
        assignmentId: this.opts.agentAssignmentId,
        executionSessionId: task.executionSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
    if (memberWithoutModel) this.failTurnOnNoModel(task);
    if (resolved === null || resolved.source !== 'session') return undefined;
    try {
      const built = await buildTurnModelOverride(resolved, this.opts.agentAssignmentId);
      // 生产者侧的形状保证：发送前用接收侧同一个守卫（parseTurnModelOverride）自检这份
      // 载荷——子进程对不合规的块只会整块忽略并回落到配置模型，用户看不到原因；组包
      // 与守卫两头的字段清单一旦漂移（R-P1 就是这类漂移的先例），在这里按「不可用」
      // 收尾比静默回落诚实。返回守卫的产出：恰好十个字段。
      const checked = parseTurnModelOverride(built);
      if (checked === null) {
        throw new Error('模型载荷未通过接收侧形状守卫（十个字段须齐全且类型正确）');
      }
      return checked;
    } catch (err) {
      this.failTurnOnUnavailableModel(task, resolved, err);
    }
  }

  /**
   * 成员在、三层都没有模型（spec 2026-12-15 附录 C R-P14）：这一轮以明确错误收尾，不发送
   * task-config——未配置成员的运行时是靠会话临时模型拉起来的，底座就是当时的临时模型；
   * 临时模型清掉之后若不带 model 派发，子进程会静默用底座上的旧模型。文案逐字：
   * 「该智能体没有配置模型，本轮未启动。请点会话头部的模型芯片为本次会话选择模型，或到
   * 智能体页编辑成员设置模型后重发。」可见性复用 failTurnBeforeStart 的两路（与临时模型
   * 不可用同一条）：即时对话回合合成流、routeUserChat 收口不上抛；其余回合照旧上抛。
   */
  private failTurnOnNoModel(task: TaskConfig): never {
    logger.warn('成员没有配置模型，本回合未启动（task-config 未发）', {
      assignmentId: this.opts.agentAssignmentId,
      executionSessionId: task.executionSessionId,
      streamSessionId: task.streamSessionId,
      taskId: task.taskId,
    });
    this.failTurnBeforeStart(task, NO_MODEL_TURN_TEXT);
  }

  /**
   * 会话临时模型不可用（spec 2026-12-15 §6.5）：这一轮以错误收尾，不发送 task-config——
   * 不静默回落到配置模型（用户为这个会话挑的模型用不了，必须让他看见）。文案逐字：
   * 「本会话临时模型 X 不可用：<原因>。请点会话头部的 ✕ 恢复默认，或重新选择。」
   * 日志不带载荷内容（密钥在里面）。
   */
  private failTurnOnUnavailableModel(task: TaskConfig, resolved: ResolvedModel, err: unknown): never {
    const reason = err instanceof Error ? err.message : String(err);
    const text = `本会话临时模型 ${resolved.modelName} 不可用：${reason}。请点会话头部的 ✕ 恢复默认，或重新选择。`;
    logger.warn('会话临时模型不可用，本回合未启动（task-config 未发）', {
      assignmentId: this.opts.agentAssignmentId,
      executionSessionId: task.executionSessionId,
      streamSessionId: task.streamSessionId,
      taskId: task.taskId,
      error: reason,
    });
    this.failTurnBeforeStart(task, text);
  }

  /**
   * 回合起点的失败收尾——解析先于取运行时：此刻没有活跃回合、没有占着的热进程，无需收尾。
   * 可见性按回合形态分两路（与既有「executeTask 抛错 = 运行时没收到任务」的契约一致，
   * 调用方照旧收尾：派发轮经 failDispatchRoundOnStartError 落定链并投递回执、断点续跑轮
   * 经 rollbackMessageFromStreaming 回滚断点行）：
   *   - 即时对话回合（taskId 为空且非派发）没有别的上报通道，且子进程不会发 start——
   *     主进程自产终态：合成 start（建行）+ end(error)，走与运行时失败完全相同的落库
   *     路径（失败消息行 + final 事件，renderer 以既有错误框渲染）。用户手输消息的这一路
   *     由 RouterService.routeUserChat 收口不上抛（气泡已是完整反馈；上抛会让已落库的
   *     用户消息被发送方当成「没发出去」）；kickoff 轮仍上抛（executor 把任务转 failed）。
   *   - 其余回合不合成流——派发子流的失败由回执呈现（与「runner 不可用」同口径）。
   *
   * 抛出的是 TurnModelUnavailableError（调用方按它收口，不新增错误类），message 即上面的文案。
   */
  private failTurnBeforeStart(task: TaskConfig, text: string): never {
    if (task.taskId === null && !task.dispatchContext) {
      handleStreamChunk({
        type: 'start',
        streamSessionId: task.streamSessionId,
        sessionId: task.executionSessionId,
        senderAgentId: this.opts.agentUserId,
      });
      handleStreamChunk({
        type: 'end',
        streamSessionId: task.streamSessionId,
        finishReason: 'error',
        error: text,
      });
    }
    throw new TurnModelUnavailableError(text);
  }

  /**
   * net-trust-op 请求路由回程（routeBrowserOpToChild 同型）：主进程网络态查询 →
   * 应答补全线协议字段后回送子进程。handleNetTrustOp 永不抛异常（失败统一
   * {ok:false, error}）；child.send 失败（通道已关）只记日志——子进程桥自有超时兜底。
   * requestId 原样回带（单点生成、沿线透传，不重新生成）。
   */
  private async routeNetTrustOpToChild(child: ChildProcess, msg: unknown): Promise<void> {
    const requestId = (msg as { requestId?: unknown }).requestId;
    const outcome = await handleNetTrustOp(msg);
    const result =
      outcome.ok
        ? { type: 'net-trust-op:result', requestId: typeof requestId === 'string' ? requestId : '', ok: true, payload: outcome.payload }
        : { type: 'net-trust-op:result', requestId: typeof requestId === 'string' ? requestId : '', ok: false, error: outcome.error };
    try {
      child.send(result);
    } catch (err) {
      logger.warn('net-trust-op 应答回送失败（IPC 通道已关闭）', {
        requestId: typeof requestId === 'string' ? requestId : undefined,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * task-op 请求路由回程（routeProcessOpToChild 同型）：list_workgroups /
   * create_routed / update_task / cancel_task 在主进程侧执行（hub 连接 + 派发管线
   * 只活在主进程；agent 改任务 / 取消任务同样只在主进程）。
   * task-tools 与 agent-task-edit 经动态 import 解析——静态链会经 dispatch-ports →
   * task/ipc.handlers 回指 agent/tools 构成模块环（2026-11-09 实测），且
   * runtime 子进程静态图不得混入 agent-task-edit（含 task/lifecycle 宽闭包）。
   * 失败统一序列化 {ok:false, error}；child.send 失败只记日志（子进程侧 30s 超时兜底）。
   */
  private async routeTaskOpToChild(child: ChildProcess, msg: unknown): Promise<void> {
    const m = msg as { requestId?: unknown; op?: unknown; input?: unknown };
    const requestId = typeof m.requestId === 'string' ? m.requestId : '';
    let outcome: { ok: boolean; payload?: unknown; error?: string };
    try {
      const taskTools = await import('./tools/task-tools');
      if (m.op === 'list_workgroups') {
        outcome = { ok: true, payload: await taskTools.listWorkgroups() };
      } else if (m.op === 'create_routed') {
        outcome = { ok: true, payload: await taskTools.createTask(m.input as never) };
      } else if (m.op === 'update_task' || m.op === 'cancel_task') {
        const mod = await import('./tools/agent-task-edit');
        outcome =
          m.op === 'update_task'
            ? { ok: true, payload: await mod.agentUpdateTask(m.input as never) }
            : { ok: true, payload: await mod.agentCancelTask(m.input as never) };
      } else {
        outcome = { ok: false, error: `未知 task-op: ${String(m.op)}` };
      }
    } catch (err) {
      outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const result =
      outcome.ok
        ? { type: 'task-op:result', requestId, ok: true, payload: outcome.payload }
        : { type: 'task-op:result', requestId, ok: false, error: outcome.error };
    try {
      child.send(result);
    } catch (err) {
      logger.warn('task-op 应答回送失败（IPC 通道已关闭）', {
        requestId: requestId || undefined,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * process-op 请求路由回程（routeNetTrustOpToChild 同型）：process_list /
   * process_kill 主进程侧执行（授权 = 该回合 registry 登记的进程组）→
   * 应答补全线协议字段后回送子进程。失败统一 {ok:false, error}；
   * child.send 失败只记日志——子进程桥自有超时兜底。requestId 原样回带。
   */
  private async routeProcessOpToChild(child: ChildProcess, msg: unknown): Promise<void> {
    const m = msg as {
      requestId?: unknown;
      op?: unknown;
      streamSessionId?: unknown;
      workspaceId?: unknown;
      pgid?: unknown;
      pid?: unknown;
      port?: unknown;
    };
    const requestId = typeof m.requestId === 'string' ? m.requestId : '';
    const streamSessionId = typeof m.streamSessionId === 'string' ? m.streamSessionId : '';
    const workspaceId = typeof m.workspaceId === 'string' ? m.workspaceId : undefined;
    let outcome: { ok: boolean; payload?: unknown; error?: string };
    try {
      const useWin = winEngine() !== null;
      if (m.op === 'list') {
        const groups = useWin
          ? await listRoundProcessesWin(streamSessionId, workspaceId)
          : listRoundProcesses(streamSessionId, workspaceId);
        outcome = { ok: true, payload: { groups } };
      } else if (m.op === 'kill') {
        const target: { pgid?: number; pid?: number; port?: number } = {};
        if (typeof m.pgid === 'number') target.pgid = m.pgid;
        if (typeof m.pid === 'number') target.pid = m.pid;
        if (typeof m.port === 'number') target.port = m.port;
        if (Object.keys(target).length === 0) {
          outcome = { ok: false, error: 'process_kill 需要 pgid / pid / port 三选一' };
        } else {
          const res = useWin
            ? await killRoundProcessWin(streamSessionId, target, workspaceId)
            : killRoundProcess(streamSessionId, target, workspaceId);
          // 零击杀且带 error 时按失败透传给子进程，避免 process-tools 误报「已终止 0 个进程组」
          outcome = res.error && res.killedGroups === 0
            ? { ok: false, error: res.error }
            : { ok: true, payload: res };
        }
      } else if (m.op === 'keep') {
        if (workspaceId === undefined) {
          outcome = { ok: false, error: 'process_keep 需要 workspaceId' };
        } else {
          const target: { pgid?: number; pid?: number; port?: number } = {};
          if (typeof m.pgid === 'number') target.pgid = m.pgid;
          if (typeof m.pid === 'number') target.pid = m.pid;
          if (typeof m.port === 'number') target.port = m.port;
          const kept = useWin
            ? await keepRoundProcessWin(streamSessionId, workspaceId, target)
            : keepRoundProcess(streamSessionId, workspaceId, target);
          outcome = kept.ok ? { ok: true, payload: kept } : { ok: false, error: kept.error };
        }
      } else {
        outcome = { ok: false, error: `未知 process-op: ${String(m.op)}` };
      }
    } catch (err) {
      outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const result =
      outcome.ok
        ? { type: 'process-op:result', requestId, ok: true, payload: outcome.payload }
        : { type: 'process-op:result', requestId, ok: false, error: outcome.error };
    try {
      child.send(result);
    } catch (err) {
      logger.warn('process-op 应答回送失败（IPC 通道已关闭）', {
        requestId: requestId || undefined,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * browser-op 请求路由回程：主进程真实编排面执行 → 应答补全线协议字段
   * （type / requestId）后回送子进程。routeBrowserOp 永不抛异常（失败统一
   * 序列化 {ok:false, error}）；child.send 失败（通道已关）只记日志——子进程
   * 侧自有 60s 超时兜底。requestId 原样回带（单点生成、沿线透传，不重新生成）。
   */
  private async routeBrowserOpToChild(child: ChildProcess, msg: unknown): Promise<void> {
    const requestId = (msg as { requestId?: unknown }).requestId;
    const outcome = await routeBrowserOp(msg);
    const result =
      outcome.ok
        ? { type: 'browser-op:result', requestId: typeof requestId === 'string' ? requestId : '', ok: true, payload: outcome.payload }
        : { type: 'browser-op:result', requestId: typeof requestId === 'string' ? requestId : '', ok: false, error: outcome.error };
    try {
      child.send(result);
    } catch (err) {
      logger.warn('browser-op 应答回送失败（IPC 通道已关闭）', {
        requestId: typeof requestId === 'string' ? requestId : undefined,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 收尾一个活跃 task：反注册 handler → 清兜底计时器 → 任务行终态转换（C1）→
   * 回收 runtime。幂等：活跃表无记录时 no-op（exit 路径可能已清理）。
   *
   * @param taskEndInfo task-end 消息携带的附加信息（error / toolCallsUsed /
   *        usageTotal——R3 真实 token 用量，仅随本回合末次 task-end 到达）；
   *        兜底计时器 / exit 路径触发时为 undefined
   */
  private finalizeActiveTask(
    streamSessionId: string,
    taskEndInfo:
      | { toolCallsUsed?: number; error?: string; usageTotal?: { promptTokens: number; completionTokens: number } }
      | undefined,
  ): void {
    const active = this.activeTasks.get(streamSessionId);
    if (!active) return;
    active.runtime.child.off('message', active.messageHandler);
    if (active.safetyTimer) {
      clearTimeout(active.safetyTimer);
      active.safetyTimer = undefined;
    }
    this.activeTasks.delete(streamSessionId);
    // 顺序契约：先转换任务终态（DB 可见），再 kill 子进程——确保看板 /
    // 重启恢复读到的终态不依赖 runtime 存活
    if (active.taskId !== null) {
      this.transitionTaskTerminal(active, taskEndInfo);
    }
    // spec §4.1 任务期常驻：agent 名下仍有等待中的 dispatch 工作（waiting_human，
    // P2 起含 waiting_leader）→ 保留 runtime 转 standby；否则按现状销毁。
    // 判定在 transitionTaskTerminal 之后——刚收尾任务自身非终态（如
    // request_human 落 waiting_human）同样命中（updateTask 先行，此处读到新态）
    if (active.taskId !== null && this.hasWaitingDispatchWork()) {
      this.opts.warmPool.releaseResident(this.opts.agentAssignmentId, active.runtime);
    } else {
      this.opts.warmPool.release(active.runtime);
    }
    // 沙箱进程组收割（2026-09-25 生命周期立项）：任务（回合）拥有其进程组——
    // 后台 & 子进程（npm start 泄漏源）随回合收尾全组回收，主进程侧执行
    reapProcessGroups(active.streamSessionId);
    // 逃逸补扫（2026-09-25 缺口修复）：setsid / double-fork 守护化进程脱离
    // 进程组，组杀打不着——按「本回合时间窗 + cwd ∈ workspace」补杀刚逃逸的
    // 孤儿（识别口径与 boot 清扫一致，见 process-registry.sweepRoundEscapes）
    this.sweepEscapes(active);
    // v2.3 车道：流收尾让道（迟到收尾按 streamSessionId 匹配天然 no-op）
    clearLaneIfMatch(active.executionSessionId, active.streamSessionId);
    notifyExecutor();
    // v2.9 事件驱动 dispatch：task-driven 回合收尾——空闲快照 + 未消费回执落行。
    // B4(i)：未见 end chunk 的兜底收尾（safetyTimer/exit 路径）视为强制截断
    this.maybeFireIdle(
      active.lastFinish ? active.lastFinish.finishReason !== 'stop' : true,
      active.lastFinish?.finishReason,
      active.executionSessionId,
    );
    // v2.2 记忆 P2（spec §6.4 触发点）：任务正常收尾（非 error/abort/预算耗尽）→
    // fire-and-forget 触发记忆提取。gate 口径与 transitionTaskTerminal 的
    // failed/cancelled 判定对齐：task-end 携带 error、或前置 end chunk
    // finishReason 为 error/interrupted/budget_exhausted（§4.3 独立失败结局）
    // 时不触发；绝不 await（铁律：不阻塞收尾链路）。
    const finishReason = active.lastFinish?.finishReason;
    const completedNormally =
      taskEndInfo?.error === undefined &&
      finishReason !== 'error' &&
      finishReason !== 'interrupted' &&
      finishReason !== 'budget_exhausted';
    if (completedNormally) {
      scheduleExtraction(active.executionSessionId, { taskId: active.taskId });
    }
  }

  /**
   * C1：task-end 终态映射。
   *   - task-end 携带 error（子进程错误路径）→ failed
   *   - 前置 end chunk finishReason=error → failed（防御：error 未透传到 task-end）；
   *     循环检测终止（finishReason=error + `error` 说明）走同一分支，失败原因就是那句说明
   *   - 前置 end chunk finishReason=budget_exhausted → failed + outcome=budget_exhausted
   *     （spec 2026-11-22 §4.3：预算耗尽独立结局——不是成功也不是 infra 异常）
   *   - 前置 end chunk finishReason=interrupted（abortStream / abort_dispatch）→ cancelled
   *   - 其余（stop 正常返回）→ completed
   * 幂等与合法性：任务行已是终态（如用户提前 task:cancel）或转换不合法时
   * 记日志跳过，绝不抛错（本方法运行在 child message 事件回调里）。
   */
  private transitionTaskTerminal(
    active: ActiveTask,
    taskEndInfo:
      | { toolCallsUsed?: number; error?: string; usageTotal?: { promptTokens: number; completionTokens: number } }
      | undefined,
  ): void {
    const taskId = active.taskId;
    if (taskId === null) return;
    let row: TaskRow | null;
    try {
      row = getTask(taskId);
    } catch (err) {
      logger.warn('task-end 处理：读取任务行失败', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!row) {
      // dispatch 派生的 task_id（routeDispatch 注入）不对应 tasks 表行——跳过
      logger.info('task-end 对应任务行不存在（dispatch 派生 task_id），跳过终态转换', { taskId });
      return;
    }
    if (isTerminal(row.status)) {
      // dispatch 行已先行落终态（fail_task / 账本 failed 投影 / 用户取消等）——
      // 迟到的 task-end 只负责清配额续跑计数（成功/失败均为非配额结局，幂等
      // no-op），不做任何状态改写
      if (row.origin === 'dispatch') resetQuotaRetryCount(taskId);
      return;
    }
    // K7-2：用户已主动暂停（先转 paused 再 abort 流）——中断信号到达时
    // 不覆盖为 cancelled，paused 语义保留给「恢复」入口
    if (row.status === 'paused') return;
    const failed = taskEndInfo?.error !== undefined || active.lastFinish?.finishReason === 'error';
    // 2026-11-30 产品裁定（验收测试 1-6，范围 A）：派发链的 LLM 连接失败 / 配额上限
    // 一律「失败并停止」——不再排配额自动续跑（2026-11-04 事故的续跑机器退役）；
    // 失败原因经下方 failRun 落任务行，链终态后队长收到失败回执。主 agent 自己的
    // 回合不在本分支内（仍保留「继续」补救）。
    if (row.origin === 'dispatch') resetQuotaRetryCount(taskId);
    // v2 写路径收敛（§9.3 行1，Task 15）：in_progress → completed 直达边已删——
    //   - 正常收尾（stop）→ submitRun（两段式第一段：任务 submitted；dispatch
    //     链在 submitRun 入口直转落定函数，交回即完成直达 completed——
    //     2026-11-29 设计 D13；循环续期随 completeAcceptance 单点触发）
    //   - 失败（error）→ failRun；预算耗尽（budget_exhausted）→ failRun 独立结局
    //     （spec 2026-11-22 §4.3：不按成功掩盖，可 followup 减轻重派）；
    //     中断（interrupted）→ cancelActiveRun
    // usage 累积与 toolCallsUsed 是非状态副作用字段，先行独立落账
    //（服务函数不透传 extraPatch；updateTask 不触碰 status——收敛纪律）
    const usageDelta = taskEndInfo?.usageTotal;
    if (usageDelta !== undefined || taskEndInfo?.toolCallsUsed !== undefined) {
      updateTask(taskId, {
        ...(usageDelta !== undefined
          ? {
              actualTokens:
                (row.actualTokens ?? 0) + usageDelta.promptTokens + usageDelta.completionTokens,
            }
          : {}),
        ...(taskEndInfo?.toolCallsUsed !== undefined ? { toolCallsUsed: taskEndInfo.toolCallsUsed } : {}),
      });
    }
    try {
      if (failed) {
        const reason = taskEndInfo?.error ?? active.lastFinish?.error ?? 'agent 执行出错';
        failRun(taskId, row.origin === 'dispatch' ? chainFailureReason(reason) : reason);
      } else if (active.lastFinish?.finishReason === 'budget_exhausted') {
        // spec §4.3：预算耗尽独立结局——不是成功也不是 infra 异常；可 followup 减轻重派
        failRun(taskId, '工具预算耗尽（budget_exhausted）', 'budget_exhausted');
      } else if (active.lastFinish?.finishReason === 'interrupted') {
        cancelActiveRun(taskId, '用户中断');
      } else {
        // submitRun 是 async 契约（无 await 点，同步落库）；rejected promise
        // 承接人话边界（无活动 run / 任务已暂停 / 派发链 run 非 running、
        // 用户任务已提交待验收等迟到场景）
        void submitRun(taskId, {
          summary: `回合正常结束（finishReason=${active.lastFinish?.finishReason ?? 'stop'}）`,
        }).catch((err: unknown) => {
          logger.warn('task-end 自动提交验收失败（迟到/边界窗口，状态以先落者为准）', {
            taskId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      // 释放槽位立即评估放行
      notifyExecutor();
    } catch (err) {
      logger.warn('task-end 终态收尾失败', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 常驻判定（spec 2026-11-22-dispatch-scheduling §4.1 + 周期模型 spec §5.2）：
   * 两向任一命中即常驻——
   *   ① 本 agent 名下存在「等待人/等待裁决」的 dispatch 行（P1 既有判定，
   *      查询键 assignee_agent_id——ledger insert 投影保证写入，followup 复位
   *      同步刷新）
   *   ② 本 agent 是某未闭合周期会话的 leader（周期模型 C1 Task 4：周期存续期
   *      队长常驻——会话归属经 session_members is_leader 判定，锚点行 open 即
   *      周期未闭合。生产不变量「同会话至多一个 open 锚点」（routeDispatch 仅在
   *      无 open 锚点时 insert）下 EXISTS 任意 open 行与「最新锚点 open」等价；
   *      单条 SQL 一带出，session_id 过滤吃 idx_messages_room_created 既有索引）
   * 作用域过滤（T6，2026-12-01 团队作用域设计）：两向都 JOIN sessions 按本
   * runner 的 teamId 过滤——null = 基础作用域只认无团队会话的等待工作、字符串
   * = 团队作用域只认挂该团队会话的；undefined（旧构造 / 测试缺省）不拼团队
   * 条件（INNER JOIN 天然排除执行会话为空 / 已删的行——这些行不认领，方向是
   * 少常驻）——宁可多常驻、不可断链。
   * 查询失败不阻塞收尾——宁可少常驻（下回合冷启动）不可断链。
   */
  private hasWaitingDispatchWork(): boolean {
    // 团队过滤条件三选一：undefined 不拼团队条件（缺省构造的既有语义）；null /
    // 字符串按作用域过滤。注意 INNER JOIN 本身会排除执行会话为空 / 已删的行
    //——这类行不认领（方向是少常驻；dispatch 行的 execution_session_id 正常
    // 恒有值，见 ledgerInsertDispatch，此处是兜底排除）
    const teamId = this.opts.teamId;
    const scopeCondition =
      teamId === undefined ? '' : teamId === null ? ' AND s.team_id IS NULL' : ' AND s.team_id = ?';
    const scopeParams = teamId !== undefined && teamId !== null ? [teamId] : [];
    try {
      const row = getDb()
        .prepare(
          `SELECT 1 AS hit WHERE EXISTS (
             SELECT 1 FROM tasks t
              JOIN sessions s ON s.id = t.execution_session_id
              WHERE t.origin='dispatch' AND t.status='waiting_human'
                AND t.assignee_agent_id=?${scopeCondition}
           ) OR EXISTS (
             SELECT 1
               FROM session_members sm
               JOIN sessions s ON s.id = sm.session_id
              WHERE sm.instance_id=? AND sm.is_leader=1${scopeCondition}
                AND EXISTS (
                  SELECT 1 FROM messages m
                   WHERE m.session_id=sm.session_id
                     AND m.sender='system' AND m.event_type='cycle_anchor'
                     AND json_extract(m.body,'$.status')='open'
                 )
           )
           LIMIT 1`,
        )
        .get(
          this.opts.agentAssignmentId,
          ...scopeParams,
          this.opts.agentAssignmentId,
          ...scopeParams,
        );
      return row !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * C3 安全兜底：end 之后若 task-end / child exit 在宽限期内未到
   * （子进程 hang / IPC 丢失），强制收尾（含 kill）。
   */
  private armSafetyTimer(active: ActiveTask): void {
    if (active.safetyTimer) return;
    active.safetyTimer = setTimeout(() => {
      logger.warn('task-end/exit 未在宽限期内到达，强制回收 task-driven runtime', {
        streamSessionId: active.streamSessionId,
        taskId: active.taskId,
      });
      this.finalizeActiveTask(active.streamSessionId, undefined);
    }, this.taskEndGraceMs);
    active.safetyTimer.unref?.();
  }

  /**
   * 逃逸补扫统一入口（finalizeActiveTask / handleChildExit / destroy 共用）：
   * workspaceDir 未配置时跳过；失败只 warn 不影响收尾链路。
   */
  private sweepEscapes(active: ActiveTask): void {
    const dir = this.opts.workspaceDir;
    if (typeof dir !== 'string' || dir === '') return;
    try {
      sweepRoundEscapes([dir], active.startedAt);
    } catch (err) {
      logger.warn('回合逃逸清扫失败（不影响收尾链路）', {
        streamSessionId: active.streamSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * C2：child 'exit' 清理链的 runner 侧入口（由 runtime-registry 的 spawn
   * onExit 回调接线）。对该子进程上仍未收尾的活跃 task：
   *   - 反注册 message handler + 清兜底计时器 + 移出活跃表
   *   - 仍处 'streaming' 的消息行 → 'failed' + 中文错误 final 事件
   *     （finalizeStreamOnCrash，防止 renderer 永远显示"流式中"；exit(0) 且
   *     带在途任务时文案用「回合中断」——spec §4.3 判死收敛）
   *   - 仍处 in_progress 的任务行 → 判死收敛（spec §4.3）：exit(0) 中断续派
   *     （run interrupted + 里程碑提示队长 followup），exit≠0/null → infra_crash 判死
   * 幂等：正常 end/task-end 路径已清理的 task 不在活跃表中，天然跳过。
   */
  handleChildExit(child: ChildProcess, code: number | null): void {
    // R1（复审 2026-09-24）：cleanedAny 标记本次退出是否确实中止了活跃任务——
    // 仅此情形才在收尾后触发 forced 空闲边沿（崩溃/中断语义）。
    let cleanedAny = false;
    const exitedSessionIds = new Set<string>();
    for (const active of [...this.activeTasks.values()]) {
      if (active.runtime.child !== child) continue;
      cleanedAny = true;
      exitedSessionIds.add(active.executionSessionId);
      active.runtime.child.off('message', active.messageHandler);
      if (active.safetyTimer) {
        clearTimeout(active.safetyTimer);
        active.safetyTimer = undefined;
      }
      this.activeTasks.delete(active.streamSessionId);
      clearLaneIfMatch(active.executionSessionId, active.streamSessionId);
      // 崩溃/退出路径同款收割（与 finalizeActiveTask 同语义——组杀 + 逃逸补扫）
      reapProcessGroups(active.streamSessionId);
      this.sweepEscapes(active);
      finalizeStreamOnCrash(active.streamSessionId, code, {
        interrupted: code === 0 && active.taskId !== null,
      });
      if (active.taskId !== null) {
        if (shuttingDown) {
          // v2.6.0 关机保态（计划补强裁定 1）：正常退出的子进程 exit 不把
          // in_progress 任务误标 failed——保留 in_progress 供启动恢复（T5）检测/
          // 续跑；消息行仍由上方 finalizeStreamOnCrash 标 failed（UI 诚实呈现中断），
          // 恢复时翻回 streaming。
          logger.info('关机路径：跳过崩溃任务收尾，保留 in_progress 待启动恢复', {
            taskId: active.taskId,
          });
        } else {
          this.failTaskOnCrash(active.taskId, code);
        }
      }
    }
    // spec §4.3 判定表行 4：真崩溃码（exit≠0）但本轮无活跃回合——等待链不受影响，
    // 仅 warn 留痕；信号杀（code=null）是 release/池回收正常路径，不告警防刷屏。
    if (!cleanedAny && code !== null && code !== 0) {
      logger.warn('runtime 异常退出但无活跃回合（等待链不受影响）', {
        assignmentId: this.opts.agentAssignmentId,
        code,
      });
    }
    // v2.3 车道：流崩溃收尾后让道 + 触发排队放行（与 finalizeActiveTask 同语义）
    notifyExecutor();
    // v2.9 事件驱动 dispatch（R1 复审修正）：子进程退出路径的 forced 空闲边沿。
    // warmPool.release() 是 v1 销毁语义——每轮正常收尾都会 kill 子进程，exit
    // 事件在正常结束后必然到达；若无条件补发 forcedExit=true，每个正常回合都会
    // 把已被同步消费（executeDispatch 返回值内联）的 done-未投递链重复补投，
    // 违反「正常收尾不补投」契约（正常路径的空闲边沿已由 end-chunk / finalize
    // 路径按 lastFinish 语义触发）。因此仅当本次退出确实中止了活跃任务
    // （cleanedAny = 崩溃/中断）才触发；关机期（shuttingDown）不触发——
    // 避免应用退出时经补投拉起新 PM 回合。
    if (cleanedAny && !shuttingDown && this.activeTasks.size === 0) {
      // AL-R22：逐会话触发（崩溃可能同时中止多个会话的回合——每个会话各得
      // 一个带自己 executionSessionId 的强制收尾边沿）
      for (const sessionId of exitedSessionIds) {
        this.maybeFireIdle(true, undefined, sessionId);
      }
    }
  }

  /** C2 收敛（spec §4.3）：退出事件的结局判定——exit(0) 是正常自退，不判死任务。
   *  exit≠0/null 且任务在途 → infra_crash 判死（四类 infra 之一）。
   *  中断路径落里程碑提示队长 followup 续派（spec §4.4 同款语义）。 */
  private failTaskOnCrash(taskId: string, code: number | null): void {
    try {
      const row = getTask(taskId);
      if (!row || row.status !== 'in_progress') return;
      if (code === 0) {
        // 回合边界竞态（理论不应发生——常驻上线后的防守路径）：不判死，中断续派
        // spec §4.3 判定表行 2：warn 级留痕（interruptRunForRestart 内部是 info——
        // 与预期重启路径同级，异常不可辨，须在此显式告警）
        logger.warn('回合边界竞态：exit(0) 仍有活跃回合，已中断续派', { taskId });
        interruptRunForRestart(taskId, '运行时回合边界中断（可续派）');
        this.insertInterruptMilestone(taskId, '运行时回合边界中断，待队长 followup 续派');
        notifyExecutor();
        return;
      }
      const errorText = code === null ? 'agent 运行时异常退出' : `agent 运行时异常退出（exit code=${code}）`;
      // v2 收敛（§9.3 行1）：failRun——run failed(endedAt, outcome=infra_crash) +
      // 未决请求 superseded + 任务 failed（errorMessage）+ completedAt 终态时间戳
      failRun(taskId, errorText, 'infra_crash');
      // 崩溃收尾同样释放槽位——立即触发放行评估
      notifyExecutor();
    } catch (err) {
      logger.warn('退出结局判定失败', {
        taskId,
        code,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 中断续派里程碑（spec §4.3/§4.4 同款语义）：向任务会话落一条 system 消息，
   *  提示队长 followup 续派。落库字段范式同 router-service persistChainReceipt
   *  回执行（sender='system' + insertMessage/pushSessionMessage 同路落库推送）
   *  ——差异：本行携带 taskId（task_id 列 + 正文内嵌，泳道归属依赖）；旧
   *  【进度分段】范式（maybeEmitProgressSegment）已退役为 lane-status 实时
   *  通道（P3 spec §6.3）。sessionId 两空则
   *  warn 跳过；失败只 warn 不影响收尾链路（可见性是增强不是前提——notifyExecutor
   *  不因里程碑失败而跳过）。 */
  private insertInterruptMilestone(taskId: string, text: string): void {
    try {
      const row = getTask(taskId);
      const sessionId = row?.sourceSessionId ?? row?.executionSessionId ?? null;
      if (!sessionId) {
        logger.warn('中断里程碑跳过：任务无可用会话落点', { taskId });
        return;
      }
      const message = insertMessage({
        sessionId,
        sender: 'system',
        eventType: 'm.room.message',
        body: `【任务链中断】${text}（taskId=${taskId}）`,
        taskId,
      });
      pushSessionMessage(message); // 随落库实时推送 renderer（与回执行同契约）
    } catch (err) {
      logger.warn('中断里程碑落库失败（不影响收尾链路）', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 中断指定 task 的 stream。
   * 通过 IPC 发 abort 消息，子进程的 abortListener 据此触发 AbortController.abort()。
   * 找不到活跃 task 时 no-op（可能已结束或从未启动）。
   *
   * 2026-11-19 abort-tool-inflight §3.2：5s 保底强杀——race 快速路径失效
   * （子进程僵死 / 事件循环卡死 / 工具不可中断且 race 后续收尾受阻）时由
   * 主进程给出确定性终局：合成 end(interrupted) chunk 走完整落库路径
   * （messages → aborted 终态 + final 事件 + UI 推送），再 finalizeActiveTask
   * （kill 子进程 + 任务终态 + 进程组收割）。到期自查活跃表（幂等）——
   * 期间正常收尾则 no-op。P2 停止切片（2026-11-25）提取为 armForceKill 私有
   * 方法：abortStream 与 abortTasksBySession 共用同一兜底语义。
   */
  abortStream(streamSessionId: string): void {
    const active = this.activeTasks.get(streamSessionId);
    if (!active) return;
    this.safeSend(active.runtime.child, { type: 'abort', streamSessionId }, 'abort');
    this.armForceKill(streamSessionId);
  }

  /**
   * abort 后 5s 强杀兜底武装（abortStream / abortTasksBySession 共用——P2 停止
   * 切片 Task 3 提取自 abortStream 原内联块，语义逐字同款）：到期自查活跃表
   * （幂等——期间正常收尾则 no-op）；未终局则给出确定性终局：合成
   * end(interrupted) chunk 走完整落库路径（messages → aborted 终态 + final
   * 事件 + UI 推送），再 finalizeActiveTask（kill 子进程 + 任务终态 + 进程组
   * 收割）。
   */
  private armForceKill(streamSessionId: string): void {
    const killTimer = setTimeout(() => {
      if (!this.activeTasks.has(streamSessionId)) return;
      logger.warn('abort 5s 未终局，强制回收 runner', { streamSessionId });
      handleStreamChunk({ type: 'end', streamSessionId, finishReason: 'interrupted' });
      this.finalizeActiveTask(streamSessionId, { error: '用户停止（5s 未终局，强制回收 runner）' });
    }, ABORT_FORCE_KILL_MS);
    killTimer.unref?.();
  }

  /**
   * v2.3 steer（spec §5.2）：向活跃流的子进程注入用户中途补充。
   * 与 abort 同线协议模式——child.send({ type:'steer', streamSessionId, body })，
   * runtime-entry 的消息监听器 push 进 pendingSteers，chat loop 下一轮构建
   * LLM 请求前消费。不触发 AbortController（与停止按钮语义正交）。
   * v2.11：第 3 参 context 携带主进程展开后的输入框上下文（与 task-config
   * 线协议同型条件展开；无上下文时载荷零变化）。
   * C1 Task 3（spec §5.3）：第 4 参 injectKind 可选——'adjudication'（裁决
   * 注入）/ 'user_note'（周期中用户输入注入）在场时，子进程侧挂起中的 pending
   * dispatch 批会被 race resolve 为 injected 标记（挂起可中断）。缺省不携带
   * 字段——既有 steer 行为零变化。
   * C1 Task 5（spec §5.4）：第 5 参 cycleEnded 可选——周期中止标记（'user'
   * 手动 / 'timeout' 看门狗）。在场时子进程侧挂起批改 resolve 为
   * {"status":"cycle_ended","reason"}（部分结果语境聚合），优先于 injectKind
   * 的 injected 语义。缺省不携带字段——既有 steer 行为零变化。
   * 返回 false = 无活跃流或通道已关（调用方回退正常派发）。
    */
  steer(
    streamSessionId: string,
    body: string,
    context?: ExpandedContext,
    injectKind?: 'adjudication' | 'user_note' | 'receipt',
    cycleEnded?: 'user' | 'timeout',
    opts?: SteerOptions,
  ): boolean {
    const active = this.activeTasks.get(streamSessionId);
    if (!active) return false;
    try {
      active.runtime.child.send({
        type: 'steer',
        streamSessionId,
        body,
        ...(context ? { context } : {}),
        ...(injectKind ? { injectKind } : {}),
        ...(cycleEnded ? { cycleEnded } : {}),
        ...(opts?.receipt ? { receipt: opts.receipt } : {}),
        ...(opts?.forceRoll === true ? { forceRoll: true } : {}),
          ...(opts?.respond === true ? { respond: true } : {}),
      });
      return true;
    } catch {
      // 通道已关闭（流恰好结束）——回退由调用方处理
      return false;
    }
  }

  /**
   * K7-3：按执行会话中断本 runner 的活跃流（任务暂停/取消联动入口）。
   * 匹配键用 executionSessionId 而非 taskId——kickoff 驱动的执行流是
   * ephemeral（routeUserChat taskId=null），taskId 匹配不到；同一执行会话
   * 内的活跃流都属该任务的执行语境。不清理活跃表：abort 后由
   * end/task-end 正常收尾（与 abortStream 同语义）。返回是否命中。
   *
   * P2 停止切片（2026-11-25）：每条被中止流武装 5s 强杀兜底（armForceKill，
   * 与 abortStream 逐字同款）——race 快速路径失效（子进程僵死）时由主进程
   * 给出确定性终局。stopAll 急停经此入口命中队长 ephemeral 流本身。
   *
   * 旁系隔离（2026-11-05）：exemptStreamIds 为他链在途 dispatch 流 id集（由
   * abortTasksBySessionEverywhere 从链注册表算出）——命中的流跳过不发 abort；
   * 未提供（旧调用方 / stopAll 关停全杀）不过滤。
   */
  abortTasksBySession(executionSessionId: string, exemptStreamIds?: Set<string>): boolean {
    let hit = false;
    for (const active of this.activeTasks.values()) {
      if (active.executionSessionId !== executionSessionId) continue;
      if (exemptStreamIds?.has(active.streamSessionId)) {
        logger.info('fallback 会话广播豁免他链 dispatch 流', {
          streamSessionId: active.streamSessionId,
          executionSessionId,
        });
        continue;
      }
      this.safeSend(active.runtime.child, { type: 'abort', streamSessionId: active.streamSessionId }, 'abort-by-session');
      this.armForceKill(active.streamSessionId);
      hit = true;
    }
    return hit;
  }

  /** 该会话是否有进行中的活跃回合（/compact 运行中拒绝判定用，spec §5.4-0） */
  hasActiveForSession(sessionId: string): boolean {
    for (const active of this.activeTasks.values()) {
      if (active.executionSessionId === sessionId) return true;
    }
    return false;
  }

  /** 当前活跃 task 数（per-agent 并发检查用） */
  activeTaskCount(): number {
    return this.activeTasks.size;
  }

  /**
   * 【生产不可达——保留方法】通知正在执行任务的 runtime 收到了 task_reply（来自
   * 子 agent 的回执）：通过 IPC 推给本 runner 的全部活跃子进程，由 runtime-entry
   * 的 pendingReplies 等待逻辑按 task_id 精确匹配消费。旧直推通道已退役
   * （AL-R15）：生产回执由主进程投递队列统一送达（RouterService：忙注入 /
   * 闲叫起 + 回合启动重放），本方法生产零调用点，仅在 mock / 测试里作为形状保留。
   *
   * 不在 runner 侧按 reply.taskId 过滤：dispatch 的 task_id 由 PM 子进程内的
   * executeDispatch 生成（buildDispatchMessage randomUUID），runner 无法感知；
   * PM 的活跃 task 通常是 ephemeral chat（taskId=null），旧的按 taskId 匹配
   * 永不命中 → 回执静默丢弃。转发给全部活跃子进程是安全的——子进程
   * handleTaskReply 找不到匹配 pending 时仅记录日志。
   */
  async notifyTaskReply(reply: TaskReplyNotification): Promise<void> {
    for (const active of this.activeTasks.values()) {
      this.safeSend(active.runtime.child, { type: 'task-reply', reply }, 'task-reply');
    }
  }

  /**
   * 写授权拒绝广播（spec 2026-10-03 hard-gate §4.4）：向全部活跃流的子进程推送
   * write-grant-denied——等待中的 waitForWriteGrant 按 §4.4 匹配规则解除为
   * denied；无等待的子进程侧 no-op。照 notifyTaskReply 形态（5 行同构）。
   */
  notifyWriteGrantDenied(dirs: string[]): void {
    for (const active of this.activeTasks.values()) {
      this.safeSend(active.runtime.child, { type: 'write-grant-denied', dirs }, 'write-grant-denied');
    }
  }

  /**
   * 周期语境通知（C1 Task 2，spec §5.1）：主进程 routeDispatch 落周期锚点后
   * 下发 {type:'cycle-context', sessionId, cycleNo, taskIds?}——子进程
   * runtime-entry 消费入会话周期表并 disarm 该会话已注册 dispatch 等待的
   * stage 计时器（等待持续到 settle / 周期事件）。照 notifyTaskReply 形态：
   * 转发给全部活跃子进程，子进程按 sessionId 精确匹配，不命中仅忽略。
   * C2 Task 3：可选 taskIds（链集快照）——wait_chains 准入判定的链集口径
   * （回合结束守卫已退役，追加链时全量快照幂等替换）。
   */
  notifyCycleContext(sessionId: string, cycleNo: number, taskIds?: string[]): void {
    for (const active of this.activeTasks.values()) {
      this.safeSend(
        active.runtime.child,
        { type: 'cycle-context', sessionId, cycleNo, ...(taskIds !== undefined ? { taskIds } : {}) },
        'cycle-context',
      );
    }
  }

  /**
   * 周期语境闭合通知（C1 Task 5，spec §5.4）：endCycle 闭合周期后下发
   * {type:'cycle-closed', sessionId, cycleNo}——子进程 runtime-entry 消费
   * applyCycleClosed 清 cycleSessions（下一次同会话 dispatch 恢复 stage 超时
   * 语境——T2 评审 Important 门禁项）。照 notifyCycleContext 形态：转发给
   * 全部活跃子进程，子进程按 sessionId 精确匹配，不命中仅忽略。
   */
  notifyCycleClosed(sessionId: string, cycleNo: number): void {
    for (const active of this.activeTasks.values()) {
      this.safeSend(active.runtime.child, { type: 'cycle-closed', sessionId, cycleNo }, 'cycle-closed');
    }
  }

  /**
   * 父→子发信护栏（2026-10-14 EPIPE 主进程崩溃修复）：中断级联/自然退出杀死
   * 子进程后，在途 task_reply / 广播 / abort 仍会路由到该 runner——child.send
   * 对已关闭的 IPC 通道同步抛 EPIPE，抛穿 IPC message handler（internal-event-
   * bridge → ChildProcess emit）即 Uncaught Exception 弹窗。语义：目标已死 =
   * 消息合法不可达（进程内等待者已随进程消失），warn 记痕丢弃。
   */
  private safeSend(child: ChildProcess, msg: Record<string, unknown>, label: string): void {
    try {
      // 2026-11-11：EPIPE 异步路径补口——写失败可不同步抛而经 send callback
      // 异步投递（无 callback 时打 'error' 事件，由 spawn 站点的吞并网兜底）。
      // callback 承接异步失败进 warn；同步抛仍由下方 catch 兜。
      child.send(msg as never, (err) => {
        if (err === null) return;
        logger.warn('父→子发信失败（目标 runtime 已退出，消息丢弃）', {
          label,
          pid: child.pid,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } catch (err) {
      logger.warn('父→子发信失败（目标 runtime 已退出，消息丢弃）', {
        label,
        pid: child.pid,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 销毁 runner + 释放所有活跃 runtime。
   * 反注册所有 message handler + 清兜底计时器 + release 每个 runtime
   * （v1 = kill 子进程）+ 清空活跃表。
   * 不销毁 warmPool 本身（warmPool 生命周期由外层管理，可能被其他 runner 共享）。
   */
  destroy(): void {
    for (const active of this.activeTasks.values()) {
      active.runtime.child.off('message', active.messageHandler);
      if (active.safetyTimer) {
        clearTimeout(active.safetyTimer);
        active.safetyTimer = undefined;
      }
      this.opts.warmPool.release(active.runtime);
      // 进程组收割 + 逃逸补扫（destroy 是进程级清理路径——与 finalizeActiveTask 同语义）
      reapProcessGroups(active.streamSessionId);
      this.sweepEscapes(active);
      // v2.3 车道：流收尾让道（迟到收尾按 streamSessionId 匹配天然 no-op）
      clearLaneIfMatch(active.executionSessionId, active.streamSessionId);
      // 2026-11-03 成员停止卡流修复：destroy 同步清空活跃表，child exit 异步到达时
      // handleChildExit 已无活跃可收尾——终态事件生产者被短路，消息行滞留 streaming
      // （renderer 永显「处理中 + 停止钮」）。此处自产终态，与 handleChildExit 同款；
      // 幂等——后续 exit 回调的 finalizeStreamOnCrash 见非 streaming 状态自然 no-op。
      finalizeStreamOnCrash(active.streamSessionId, null);
    }
    this.activeTasks.clear();
  }
}
