// electron/src/main/hub/remote-intervene-bridge.ts
//
// 任务生命周期 v2 P2 S2：worker 干预/提交桥（spec 2026-11-13 §8.6）。
// lifecycle-runs 的 RemoteInterveneEvent（request_human / tool_gate 落行 /
// submitRun 提交）在主进程此桥判定 delegation 归属后外发 hub：
//   - request_created → task.intervene（RPC 有应答；失败降级本地等待——请求行
//     保留 pending，节点所有者自答，P1 行为；不重试，幂等重发由重连对账 S7 负责）
//   - run_submitted → task.report {status:'submitted', runNo, reason=deliverable
//     JSON}（res 信封单向无错误回传——版本门 minor≥11 预检 + sendRes false 均走
//     降级：本地验收兜底（acceptTask）收口 completed，P1「单方完成」旧行为；
//     done 终态上报由既有 delegation-runner 监督器/重连对账链承载，此处不双发）
//
// P2 S3（本文件下半部）：worker 消费远端代答——hub 定向 task.interventionAnswered
// 事件 → 本地 answerHuman 统一路由（详见 handleInterventionAnswered 头注释）。
//
// 远端会话步 2（2026-12-30，设计 §6.1）：sendIntervene 增会话键分流——任务键不可用
// （submitted 待验收 / 终态 / 无任务，intervention-key.ts 的判据）但会话在
// session_remote_owners 登记了所有者 → session.intervene 转发给所有者；hub 幂等重投
// 的已答形态立即补答（handleInterventionAnswered 同路消费）；hub 转 online 后对
// 会话键 pending 重发（resendPendingSessionIntervenes，delegation-runner 的
// handleOnline 端口触发）；代答解析 parseInterventionAnswer 放行 scope 粒度
// （四字面量，answerHuman → tool_gate 消费链落对应粒度的本地授权）。
//
// 桥判定（worker 视角单源，与 delegation-sync/delegation-ports 同口径）：
// tasks.delegation_id 非空 且（delegation_role='in' 或 routing node 变体
// targetNodeId=本机——peer-draft 承接行无 delegation_role，按路由判向）。
//
// 纯端口注入（momo-test-rules #5，delegation-answer.ts 同款）：DB 面生产直连
// 真实库，装配在 hub/index ensureRemoteInterveneBridge（仅主进程执行——hub/index
// 模块体虽为 runtime 子进程静态可达，装配调用点 initHub 只在主进程跑）。
import { createHash, randomUUID } from 'node:crypto';
import { logger } from '../logger';
import { getRouterService } from '../agent/router-bootstrap';
import { getSessionMembersInfo } from '../im/session-ops';
import type { HubClient } from './client';
import { TASK_RPC, TASK_HITL_REQUIRED_MINOR, PROTOCOL_VERSION, protocolSupports, type InterventionKind, type InterventionRequest } from './protocol';
import { TASK_WIRE } from './delegation-wire';
import { SESSION_INTERVENTIONS_REQUIRED_MINOR, SESSION_RPC, type SessionInterveneRes } from './session-wire';
import { hasUsableTaskKey } from './intervention-key';
import { getDb } from '../storage/db';
import {
  getHumanRequest,
  insertHumanRequest,
  findRemoteMirrorRequest,
  listRequests,
  type HumanRequestRow,
} from '../storage/tasks/human-requests-repo';
import { getTask, type TaskRow } from '../storage/tasks/repo';
import { getActiveRun, insertRun, updateRun, type TaskRunRow } from '../storage/tasks/runs-repo';
import { isTerminal } from '../storage/tasks/state-machine';
import {
  ACCEPTANCE_DEADLINE_MS,
  acceptAndContinue,
  answerHuman,
  authoritativeReset,
  completeAcceptance,
  emitHumanChanged,
  emitRunChanged,
  rejectTask,
  startRun,
  type RemoteInterveneEvent,
} from '../task/lifecycle-runs';
import type { HumanAnswerInput } from '../task/human-answer-shared';
import { truncateCodePoints } from '../util/redact';
import { insertMessage } from '../storage/messages/repo';
import { pushSessionMessage } from '../agent/stream-relay';

/** hub delegations.ts REASON_MAX 镜像（旧 hub 的 reason 通道上限） */
const REASON_MAX = 512;

/**
 * 里程碑落执行会话公用底座（S2 降级 / S4 验收消费同 event_type）：messages 行
 * sender='system'、event_type='delegation_milestone'、结构化 meta 落
 * context_json（repo 的 meta 载体列，human-answer-inject metaJson 同位），
 * 与 S5 发起方侧跟踪会话里程碑同 event_type（双端一致，spec §7.3 契约同型）。
 * 写后 pushSessionMessage 实时推 renderer；**不唤醒 agent**（无 systemKickoff
 * ——里程碑是旁路事件，不消费回合；rejected 的 reason 经会话历史进入返工
 * 上下文，协议「打回理由进 agent 上下文」由此承载）。execution_session_id 空
 * （无会话可写，如 source-only 任务）跳过，logger 兜底（与 dispatch 口径一致）。
 */
function writeSessionMilestone(task: TaskRow, body: string, meta: Record<string, unknown>): void {
  const sessionId = task.executionSessionId;
  if (sessionId === null || sessionId === '') {
    logger.warn('delegation 里程碑未写入（任务无关联执行会话，logger 兜底）', {
      taskId: task.id,
      meta,
    });
    return;
  }
  const row = insertMessage({
    sessionId,
    sender: 'system',
    eventType: 'delegation_milestone',
    body,
    taskId: task.id,
    contextJson: JSON.stringify(meta),
  });
  pushSessionMessage(row);
}

/**
 * 降级里程碑落执行会话（评审轮 1，Review Focus #1——brief「里程碑记录降级原因」）：
 * writeSessionMilestone 的 S2 降级包装（kind/reason/code 结构化 + 人话 body）。
 */
function writeDegradedMilestone(input: {
  task: TaskRow;
  kind: 'intervene_degraded' | 'submit_degraded';
  reason: string;
  code?: string;
  suffix: string;
}): void {
  writeSessionMilestone(
    input.task,
    `${input.kind === 'intervene_degraded' ? '干预上报降级' : '提交上报降级'}（${input.reason}）：${input.suffix}`,
    {
      kind: input.kind,
      reason: input.reason,
      ...(input.code !== undefined ? { code: input.code } : {}),
    },
  );
}

/**
 * 会话键降级里程碑（远端会话步 2）：writeDegradedMilestone 要 TaskRow（写进任务的
 * executionSessionId）——会话键没有任务行，另写按会话 id 落系统行的变体；正文与
 * 任务键降级同句（「已转本地等待，节点所有者可在请求面板处理」），meta 同形
 * （kind='intervene_degraded' + reason + code?）。写后 pushSessionMessage 实时推
 * renderer（writeSessionMilestone 同款，不唤醒 agent）。
 */
function writeSessionDegradedMilestone(sessionId: string, reason: string, code?: string): void {
  const row = insertMessage({
    sessionId,
    sender: 'system',
    eventType: 'delegation_milestone',
    body: `干预上报降级（${reason}）：已转本地等待，节点所有者可在请求面板处理`,
    contextJson: JSON.stringify({
      kind: 'intervene_degraded',
      reason,
      ...(code !== undefined ? { code } : {}),
    }),
  });
  pushSessionMessage(row);
}

/** 进程/DB 边界端口（唯一 mock 面；生产接线 hub/index.ts） */
export interface RemoteInterveneBridgePorts {
  /** 当前 hub 连接惰性取用（连接随 hubConfigure/Forget 重建——不持有过期引用） */
  clientGetter(): HubClient | null;
  /** 本机 nodeId（peer-draft 承接行 routing.targetNodeId 判向） */
  selfNodeId(): string | null;
  getTask(taskId: string): TaskRow | null;
  getActiveRun(taskId: string): TaskRunRow | null;
  /** 会话 → 最新非终态任务（tool_gate 行无 task_id，按执行会话定位——
   *  requestHumanFromAgent 的 activeTask 解析同口径） */
  findActiveTaskByExecutionSession(sessionId: string): TaskRow | null;
  /** 降级兜底：本地验收（P1「单方完成」语义；lifecycle-runs acceptTask） */
  acceptTask(taskId: string): Promise<void>;
  /**
   * 会话归属查询（远端会话步 2，设计 §6.1）：会话在 session_remote_owners 的登记行
   * （ownerNodeId / groupId）；未登记 → null。可选端口——生产装配点 hub/index.ts 的
   * ensureRemoteInterveneBridge（产品实现 delegation-ports.wireSessionKeyBridgePorts，
   * 接线随步 2 的 B4 落地）；未装配时按「未登记」处理（会话键路径静默返回）。
   */
  remoteOwnerOf?(sessionId: string): { ownerNodeId: string; groupId: string | null } | null;
  /**
   * lf 组解析（远端会话步 2）：登记行 group_id 为空（步 1 回填路径）时回落——
   * 「本机是成员 ∧ leaderNodeId === ownerNodeId ∧ mode !== 'peer'」的组 id；
   * 找不到 → null。异步端口（组清单唯一来源是 hub RPC group.list——网络边界，
   * 离线 / 失败一律 null 降级不抛）。可选端口（装配面同 remoteOwnerOf）。
   */
  lfGroupOfOwner?(ownerNodeId: string): Promise<string | null>;
}

/** 桥输入（= lifecycle-runs RemoteInterveneEvent；别名仅为其独立命名面） */
export type RemoteInterveneEventInput = RemoteInterveneEvent;

/** worker 执行方判定：delegation_id 非空 且（delegation_role='in' 或 peer-draft
 *  承接行 routing node 变体指向本机）。外派镜像行（'out'/路由指向远端）不桥——
 *  其执行在远端，本地 lifecycle 事件不外发。 */
function isWorkerExecution(task: TaskRow, selfNodeId: string | null): boolean {
  if (task.delegationRole === 'in') return true;
  if (task.delegationRole === 'out') return false;
  return task.routing.mode === 'node' && selfNodeId !== null && task.routing.targetNodeId === selfNodeId;
}

/** hub 协议版本串（'1.11.0' 形）→ minor；异形/null → null */
function hubMinorOf(ver: string | null): number | null {
  if (ver === null) return null;
  const m = /^(\d+)\.(\d+)(?:\.|$)/.exec(ver);
  return m ? Number(m[2]) : null;
}

/**
 * 自身协议版本预检（小修 A——D6 不变量「自身协议过旧时 session.* 一个都不发」的桥侧版）：
 * session.intervene / session.interventions 都是协议 1.16 的方法，自身（协议包
 * PROTOCOL_VERSION，与引擎 ownProtoVer 的生产值同源——重连对账阶段四同判据）不支持
 * minor 16 时一个都不发。读模块常量而非端口：桥没有 ownProtoVer 端口，协议包的
 * PROTOCOL_VERSION 就是本进程自报版本的唯一来源。
 */
function ownSupportsSessionIntervene(): boolean {
  return protocolSupports(PROTOCOL_VERSION, SESSION_INTERVENTIONS_REQUIRED_MINOR);
}

/** payload_json → InterventionRequest.payload（畸形/非对象 → undefined 不带键） */
function parsePayloadObject(row: HumanRequestRow): Record<string, unknown> | undefined {
  if (row.payloadJson === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(row.payloadJson);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 畸形载荷不外发（hub 侧会整包拒，降级为不带 payload 键的干净载荷）
  }
  return undefined;
}

/** options_json → InterventionRequest.options（逐项形状校验，任一畸形整段不带键） */
function parseInterventionOptions(
  row: HumanRequestRow,
): Array<{ id: string; label: string; description?: string }> | undefined {
  if (row.optionsJson === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(row.optionsJson);
    if (!Array.isArray(parsed)) return undefined;
    const out: Array<{ id: string; label: string; description?: string }> = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) return undefined;
      const o = item as { id?: unknown; label?: unknown; description?: unknown };
      if (typeof o.id !== 'string' || typeof o.label !== 'string') return undefined;
      out.push({
        id: o.id,
        label: o.label,
        ...(typeof o.description === 'string' ? { description: o.description } : {}),
      });
    }
    return out;
  } catch {
    return undefined;
  }
}

/**
 * InterventionRequest 载荷构造单源（任务键 / 会话键共用；远端会话步 2 抽取——两路径
 * 的载荷形状一致，只有 runNo 来源不同：任务键 = 活动 run 的 runNo 兜底 1，会话键恒 1）。
 * interventionId = 本机 human_requests.id（hub 侧幂等键与代答回投的锚定键）。
 */
function buildInterventionRequest(
  request: HumanRequestRow,
  runNo: number,
  kind: InterventionKind,
): InterventionRequest {
  const payload = parsePayloadObject(request);
  const options = parseInterventionOptions(request);
  return {
    interventionId: request.id,
    runNo,
    kind,
    title: request.title,
    prompt: request.prompt,
    ...(payload !== undefined ? { payload } : {}),
    ...(options !== undefined ? { options } : {}),
    ...(request.deadlineAt !== null ? { deadlineAt: request.deadlineAt } : {}),
  };
}

const FILES_MAX = 20;
const ARTIFACTS_MAX = 10;

/**
 * deliverable → report.reason（旧 hub <1.14 降级通道，spec 2026-11-18 §7.3）：
 * 1.14 hub 优先消费 deliverable 字段，本函数只服务旧 hub——因此必须在 512
 * 字符内尽量保住结构化信息：先保 files/artifacts（各截条数），再用剩余预算截
 * summary；实在放不下才退化为 summary-only。
 */
export function buildDeliverableReason(deliverable: {
  summary: string;
  files?: string[];
  artifacts?: Array<{ label: string; value: string }>;
}): string {
  const files = (deliverable.files ?? []).slice(0, FILES_MAX);
  const artifacts = (deliverable.artifacts ?? []).slice(0, ARTIFACTS_MAX).map((a) => ({
    label: truncateCodePoints(a.label, 40),
    value: truncateCodePoints(a.value, 80),
  }));
  const full = JSON.stringify({ summary: deliverable.summary, files, artifacts });
  if (full.length <= REASON_MAX) return full;
  let take = 160;
  while (take > 0) {
    const candidate = JSON.stringify({ summary: truncateCodePoints(deliverable.summary, take), files, artifacts });
    if (candidate.length <= REASON_MAX) return candidate;
    take = Math.floor(take / 2);
  }
  return JSON.stringify({ summary: truncateCodePoints(deliverable.summary, 80) });
}

/**
 * 桥 handler 工厂。total 语义：任何内部异常吞掉只 warn（sink 在
 * requestHuman/submitRun 的落库成功路径上同步调用，桥故障不得打断本地生命周期）。
 * 幂等账：closure 内 Set<`${taskId}#${runNo}`> 记已外发的 submitted report——
 * 同形重放（消息重投递/S7 对账重扫）零重复上报；跨重启重放由 hub 侧
 * 「重复 submitted 幂等忽略」兜底（H7 行为锁）。stale 守卫：任务已离开
 * submitted/completed（打回 assigned / 取消 / 失败）或活动 run 已换号 → 事件过期跳过。
 */

/** 会话键重发闭包的装配槽（createRemoteInterveneHandler 装配即登记——导出的
 *  resendPendingSessionIntervenes 按最近装配的端口工作；生产装配单例（hub/index
 *  initHub 的幂等 flag 只建一次），测试里每次建桥覆盖） */
let armedResend: (() => Promise<void>) | null = null;

/** 测试用：清空会话键重发装配槽（进程内单例跨用例残留会互串——afterEach 复位，
 *  防用例用到上一个用例的桥端口） */
export function __resetSessionInterveneResenderForTest(): void {
  armedResend = null;
}

/**
 * 重连重发（远端会话步 2，设计 §6.1）：对本机仍 pending 的干预请求（question /
 * manual_action / tool_gate），会话已登记所有者且无可用任务键的各经
 * session.intervene 重发一次（幂等键 interventionId——hub 按 id 三态收敛：不存在
 * → 落行 pending；pending 且同会话 → 幂等重投；已 answered 且同会话 → 应答带
 * disposition:'answered' 让本端补答；跨会话才 conflict）。有可用任务键的请求
 * 不重发（事件驱动与 S7 对账归口任务键路径）。调用点：delegation-runner
 * .handleOnline（hub 转 online 后），经 DelegationRunPorts 的可选重发端口
 * （生产接线 delegation-ports）。
 * total 语义：任何失败只 warn（不得打断 handleOnline 的委派对账链）。
 */
export function resendPendingSessionIntervenes(): Promise<void> {
  const resend = armedResend;
  if (resend === null) return Promise.resolve();
  return resend();
}

export function createRemoteInterveneHandler(
  ports: RemoteInterveneBridgePorts,
): (e: RemoteInterveneEventInput) => void {
  const reportedSubmitted = new Set<string>();

  /**
   * 任务解析 + 任务键可用性判据的单源（远端会话步 2 小修抽取——sendIntervene 分流
   * 与 resendPending 过滤原先各写一份四子句）。usable 四子句：任务行存在 ∧
   * delegationId 非空 ∧ 在途五态（hasUsableTaskKey，intervention-key.ts）∧ 本机
   * 执行方（isWorkerExecution）。task 单独返回供调用方做非 worker 显式早退。
   */
  const resolveTaskKey = (
    request: HumanRequestRow,
  ): { task: TaskRow | null; usable: boolean } => {
    const task =
      request.taskId !== null
        ? ports.getTask(request.taskId)
        : ports.findActiveTaskByExecutionSession(request.sessionId);
    return {
      task,
      usable:
        task !== null &&
        task.delegationId !== null &&
        hasUsableTaskKey(task) &&
        isWorkerExecution(task, ports.selfNodeId()),
    };
  };

  const sendIntervene = (request: HumanRequestRow, kind: InterventionKind): void => {
    const { task, usable: taskKeyUsable } = resolveTaskKey(request);
    // 非 worker 执行显式早退（isWorkerExecution 头注释「外派镜像行不桥」的前提）：
    // 外派镜像行（'out' / 路由指向远端）的执行在远端，本地 lifecycle 事件不外发——
    // 不走任务键、也不落会话键、不落里程碑。此前靠「发起方跟踪会话无
    // session_remote_owners 登记行」这个不可达性撑着，此处把前提显式化。
    if (task !== null && !isWorkerExecution(task, ports.selfNodeId())) return;
    // 会话键分流（远端会话步 2，设计 §6.1）：有可用任务键（delegationId 非空 ∧ 在途
    // 五态 ∧ 本机执行方——上方早退已保证）→ 既有 task.intervene 路径逐字不变；否则
    // 会话在 session_remote_owners 登记了所有者 → session.intervene 转发给所有者
    // （submitted 待验收与终态都归会话键——hub task.intervene 对两者回 conflict）；
    // 都不成立 → 静默返回（既有 delegationId null 行为）。
    if (!taskKeyUsable) {
      const owner = ports.remoteOwnerOf?.(request.sessionId) ?? null;
      if (owner === null) return;
      void sendSessionIntervene(request, kind, owner);
      return;
    }
    // ── 既有任务键路径（taskKeyUsable + 上方早退已保证 task / delegationId 非空且
    //    本机执行方——守卫保留为类型收窄，行为逐字不变）──
    if (!task || task.delegationId === null) return;
    const client = ports.clientGetter();
    // S2 评审顺手项：非 online 连接同 client === null 一并降级（对称 submitToHub——
    // 半开连接上发 RPC 只会挂到超时，降级本地等待是更快收敛路径）
    if (client === null || client.state() !== 'online') {
      logger.warn('干预桥降级：hub 未连接，请求转本地等待（节点所有者自答）', {
        requestId: request.id,
        taskId: task.id,
      });
      writeDegradedMilestone({
        task,
        kind: 'intervene_degraded',
        reason: 'hub 离线',
        suffix: '已转本地等待，节点所有者可在请求面板处理',
      });
      return;
    }
    const activeRun = ports.getActiveRun(task.id);
    if (activeRun === null) {
      // S2 评审顺手项：?? 1 兜底命中即锚定弱化（hub/对端按 runNo 对不上旧请求）——
      // warn 留痕供排障（多为终态窗口迟到的落行事件）
      logger.warn('干预上报时无活动 run——runNo 兜底 1（锚定弱化）', {
        requestId: request.id,
        taskId: task.id,
        kind: request.kind,
      });
    }
    const intervention = buildInterventionRequest(request, activeRun?.runNo ?? 1, kind);
    // 不重试（S2 单发语义）：失败即降级本地，幂等重发由 S7 重连对账负责
    void client
      .request(TASK_RPC.intervene, { taskId: task.delegationId, intervention })
      .then(() => {
        logger.info('干预请求已上报 hub', {
          requestId: request.id,
          taskId: task.delegationId,
          kind: request.kind,
          runNo: intervention.runNo,
        });
      })
      .catch((err: unknown) => {
        const code = err instanceof Error && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
        logger.warn('干预桥降级：task.intervene 失败，请求转本地等待（节点所有者自答）', {
          requestId: request.id,
          taskId: task.delegationId,
          code,
          error: err instanceof Error ? err.message : String(err),
        });
        writeDegradedMilestone({
          task,
          kind: 'intervene_degraded',
          reason: `task.intervene 失败：${err instanceof Error ? err.message : String(err)}`,
          ...(code !== undefined ? { code } : {}),
          suffix: '已转本地等待，节点所有者可在请求面板处理',
        });
      });
  };

  /**
   * 会话键转发（远端会话步 2）：把本机 human_requests 行按会话归属经
   * session.intervene 转给所有者（hub 本地落表后定向通知所有者；所有者代答 →
   * session.interventionAnswered 事件回本机）。groupId 取登记行，为空回落
   * lfGroupOfOwner；runNo 恒 1（会话键无任务行，hub 只按 interventionId 幂等）。
   * 降级三出口（hub 离线 / 组解析不到 / 请求失败）→ writeSessionDegradedMilestone
   * （按会话 id 落系统行，正文与任务键降级同句）；不重试——幂等重发由重连 resend 兜。
   * 降级里程碑只落首发（终审修复 A3）：opts.degradedMilestone = false 的重发路径
   * 失败只 warn 不再写——首发失败已落过一条，此后每次 handleOnline 都再写一条会把
   * 同一次故障在会话里刷成多条系统行。total 语义：内部异常吞掉只 warn
   * （分流点在 requestHuman 落行路径上）。
   */
  const sendSessionIntervene = async (
    request: HumanRequestRow,
    kind: InterventionKind,
    owner: { ownerNodeId: string; groupId: string | null },
    opts?: { degradedMilestone?: boolean },
  ): Promise<void> => {
    // 终审修复 A3：降级里程碑只落首发（缺省 true）；重发路径传 false——失败出口
    // 只走 logger.warn，请求行保留本地 pending 照旧
    const degradedMilestone = opts?.degradedMilestone ?? true;
    const sessionId = request.sessionId;
    const degrade = (reason: string, code?: string): void => {
      if (!degradedMilestone) return;
      writeSessionDegradedMilestone(sessionId, reason, code);
    };
    try {
      // 自身版本预检（小修 A，首发）：session.intervene 是协议 1.16 的方法——自身不支持
      // 时直接走既有降级出口（与「hub 拒绝」同一形态：会话级降级里程碑 + 请求保留本地
      // pending），零网络请求；重发侧同判据静默跳过（resendPending）。
      if (!ownSupportsSessionIntervene()) {
        logger.warn('干预桥降级：自身协议版本不支持 session.intervene，请求转本地等待（会话所有者自答）', {
          requestId: request.id,
          sessionId,
          ownProtoVer: PROTOCOL_VERSION,
          requiredMinor: SESSION_INTERVENTIONS_REQUIRED_MINOR,
        });
        degrade(
          // 终审修复 A5：门槛 minor 插值——常量升版时文案自动跟上，不再写死「1.16+」
          `自身协议版本不支持（${PROTOCOL_VERSION}，session.intervene 需 1.${SESSION_INTERVENTIONS_REQUIRED_MINOR}+）`,
        );
        return;
      }
      const client = ports.clientGetter();
      // 非 online 同任务键路径一并降级（半开连接上发 RPC 只会挂到超时）
      if (client === null || client.state() !== 'online') {
        logger.warn('干预桥降级：hub 未连接，请求转本地等待（会话所有者自答）', {
          requestId: request.id,
          sessionId,
          ownerNodeId: owner.ownerNodeId,
        });
        degrade('hub 离线');
        return;
      }
      // groupId：登记行优先（步 3 open 路径非空）；步 1 回填路径的 NULL 回落 lf 组
      const groupId = owner.groupId ?? (await ports.lfGroupOfOwner?.(owner.ownerNodeId)) ?? null;
      if (groupId === null) {
        logger.warn('干预桥降级：会话所有者的组无法解析，请求转本地等待（会话所有者自答）', {
          requestId: request.id,
          sessionId,
          ownerNodeId: owner.ownerNodeId,
        });
        degrade('会话所有者的组无法解析');
        return;
      }
      const intervention = buildInterventionRequest(request, 1, kind);
      void client
        .request<SessionInterveneRes>(SESSION_RPC.intervene, {
          groupId,
          ownerNodeId: owner.ownerNodeId,
          sessionId,
          intervention,
        })
        .then((res) => {
          // hub 幂等重投形态：同 id 已被代答 → 立即按事件同路补答（子节点重连后的
          // 补答路径）。终审修复 A8：hub 应答带 answeredBy（代答来源节点 id）时用它
          // 留痕（区别本地 'local'/超时 'system:timeout'）；旧 hub 不带键 → 回落 'hub'
          //（来源只有 hub 一个，留痕 'remote:hub' 与既有口径一致）。
          if (res.accepted === false && res.disposition === 'answered' && res.answer !== undefined) {
            handleInterventionAnswered({
              sessionId,
              interventionId: request.id,
              answer: res.answer,
              answeredBy: res.answeredBy ?? 'hub',
            });
            return;
          }
          // accepted:false 且非补答形态（conflict / forbidden 等不应出现的应答态）
          // → 按失败处理：降级本地等待，不当成功记日志
          if (res.accepted === false) {
            const reason = `session.intervene 失败：hub 拒绝（disposition=${res.disposition ?? '无'}）`;
            logger.warn('干预桥降级：hub 拒绝，请求转本地等待（会话所有者自答）', {
              requestId: request.id,
              sessionId,
              disposition: res.disposition,
            });
            degrade(reason);
            return;
          }
          logger.info('干预请求已上报 hub（会话键 session.intervene）', {
            requestId: request.id,
            sessionId,
            ownerNodeId: owner.ownerNodeId,
            kind: request.kind,
            delivered: res.delivered,
          });
        })
        .catch((err: unknown) => {
          const code = err instanceof Error && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
          logger.warn('干预桥降级：session.intervene 失败，请求转本地等待（会话所有者自答）', {
            requestId: request.id,
            sessionId,
            code,
            error: err instanceof Error ? err.message : String(err),
          });
          degrade(`session.intervene 失败：${err instanceof Error ? err.message : String(err)}`, code);
        });
    } catch (err) {
      // total 语义：分流点在 requestHuman 落行路径上，桥故障不得打断本地生命周期；
      // 与「任何失败都降级」同口径——内部异常也落降级里程碑（请求保留本地等待）
      const message = err instanceof Error ? err.message : String(err);
      logger.warn('会话键干预转发内部异常（请求转本地等待）', {
        requestId: request.id,
        sessionId: request.sessionId,
        error: message,
      });
      degrade(`会话键转发内部异常：${message}`);
    }
  };

  /**
   * 会话键重发闭包（装配即登记进 armedResend——导出 resendPendingSessionIntervenes
   * 按它访问本桥端口；见该导出的头注释）。逐请求的发送同 sendSessionIntervene
   * 一条路（幂等补答语义一致）；降级里程碑不随重发落（终审修复 A3——首发失败已
   * 落过，degradedMilestone: false 时失败只 warn）。
   */
  const resendPending = async (): Promise<void> => {
    try {
      // 自身版本预检（小修 A，重发）：session.intervene 是协议 1.16 的方法——自身不支持
      // 时整个重发静默跳过（零请求、不落里程碑，请求保留本地 pending；pin 升级后下次
      // 重连自动补发）。留 info 痕（生产日志级别——窗口期重发静默无痕难排障，与重连
      // 对账阶段四的跳过留痕同口径）。
      if (!ownSupportsSessionIntervene()) {
        logger.info('会话键干预重发跳过：自身协议版本不支持 session.intervene', {
          ownProtoVer: PROTOCOL_VERSION,
          requiredMinor: SESSION_INTERVENTIONS_REQUIRED_MINOR,
        });
        return;
      }
      const client = ports.clientGetter();
      // 非 online 静默（handleOnline 触发时刚转 online；窗口期掉线等下次重连再补）
      if (client === null || client.state() !== 'online') return;
      const pending = listRequests({ status: 'pending' });
      for (const request of pending) {
        const kind = request.kind;
        // 只重发三种干预 kind（acceptance 走验收通道，不进会话键）
        if (kind !== 'question' && kind !== 'manual_action' && kind !== 'tool_gate') continue;
        const owner = ports.remoteOwnerOf?.(request.sessionId) ?? null;
        if (owner === null) continue;
        // 有可用任务键的不重发（判据单源 resolveTaskKey——与 sendIntervene 分流同源）
        const { task, usable } = resolveTaskKey(request);
        if (usable) continue;
        // 非 worker 执行的行同款早退（小修 B——与 sendIntervene 的显式早退同口径）：
        // 外派镜像行（'out' / 路由指向远端）的执行在远端，本地 lifecycle 事件不外发，
        // 重发也不得落会话键；此前这类行按 usable=false 落会话键，所有者已登记时会被
        // 错误转发给对端。
        if (task !== null && !isWorkerExecution(task, ports.selfNodeId())) continue;
        // 终审修复 A3：重发路径降级里程碑不再落（首发失败已落过一条；opts 缺省 true
        // 只归首发路径）——失败只 warn，请求行保留本地 pending 照旧
        void sendSessionIntervene(request, kind, owner, { degradedMilestone: false });
      }
    } catch (err) {
      logger.warn('会话键干预重发内部异常（忽略，下次重连再补）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  armedResend = resendPending;

  const degradeSubmit = (taskId: string, delegationId: string, cause: string): void => {
    logger.warn('提交桥降级：report submitted 未送达，回落 P1 单方完成', {
      taskId,
      delegationId,
      cause,
    });
    // P1 旧行为收口：本地验收兜底（auto_accept 已完成的行跳过；done 终态上报由
    // delegation-runner 监督器/重连对账链承载，桥不双发）
    const fresh = ports.getTask(taskId);
    if (fresh) {
      writeDegradedMilestone({
        task: fresh,
        kind: 'submit_degraded',
        reason: cause,
        suffix: '任务按旧语义完成',
      });
    }
    if (fresh && fresh.status === 'submitted') {
      void ports
        .acceptTask(taskId)
        .catch((err: unknown) => {
          logger.warn('提交桥降级验收兜底失败（终态上报交由既有链）', {
            taskId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  };

  const submitToHub = (e: RemoteInterveneEventInput & { kind: 'run_submitted' }): void => {
    const task = ports.getTask(e.taskId);
    if (!task || task.delegationId === null) return;
    if (!isWorkerExecution(task, ports.selfNodeId())) return;
    const key = `${e.taskId}#${e.runNo}`;
    if (reportedSubmitted.has(key)) return; // 同形重放：零重复 report
    if (task.status !== 'submitted' && task.status !== 'completed') return; // 事件过期（打回/取消/失败后迟到）
    const active = ports.getActiveRun(e.taskId);
    if (active !== null && active.runNo !== e.runNo) return; // 事件属旧 run（打回换号后重放）

    const client = ports.clientGetter();
    if (client === null || client.state() !== 'online') {
      degradeSubmit(e.taskId, task.delegationId, 'hub 未连接');
      return;
    }
    // res 信封单向上报无错误回传通道——旧 hub（<1.11）白名单拒 submitted 只能
    // 静默丢弃，版本门预检是不发半套语义的唯一信号（S8 将重写为四象限门）
    const minor = hubMinorOf(client.hubProtoVer());
    if (minor === null || minor < TASK_HITL_REQUIRED_MINOR) {
      degradeSubmit(e.taskId, task.delegationId, `hub 协议 ${client.hubProtoVer()} < 1.${TASK_HITL_REQUIRED_MINOR}`);
      return;
    }
    const sent = client.sendRes(task.delegationId, TASK_WIRE.report, {
      status: 'submitted',
      runNo: e.runNo,
      reason: buildDeliverableReason(e.deliverable),
      // 1.14 hub 优先消费；旧 hub 剥除未知字段（零破坏）
      deliverable: {
        summary: e.deliverable.summary,
        files: e.deliverable.files ?? [],
        artifacts: e.deliverable.artifacts ?? [],
      },
    });
    if (!sent) {
      degradeSubmit(e.taskId, task.delegationId, 'sendRes 失败（连接半关）');
      return;
    }
    reportedSubmitted.add(key);
    logger.info('run 提交已上报 hub（submitted）', {
      taskId: e.taskId,
      delegationId: task.delegationId,
      runNo: e.runNo,
    });
  };

  return (e: RemoteInterveneEventInput): void => {
    try {
      if (e.kind === 'request_created') {
        if (
          e.request.kind === 'question' ||
          e.request.kind === 'manual_action' ||
          e.request.kind === 'tool_gate'
        ) {
          sendIntervene(e.request, e.request.kind);
        }
        return;
      }
      submitToHub(e);
    } catch (err) {
      // total 语义：桥故障绝不打断本地生命周期（事件已落库，本地行为完整）
      logger.warn('远程干预桥内部异常（事件丢弃，本地行为不受影响）', {
        kind: e.kind,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

// ── worker 消费远端代答（P2 S3，spec 2026-11-13 §8.6）─────────────────────────

/**
 * 协议 InterventionAnswer → 本地 HumanAnswerInput：字段同名直传
 *  （decision/text/selected/completed），任一字段异形整包丢弃不消费（协议宽容
 *  「hub 不校验组合」——形状守卫是本端唯一防线）。
 *  scope（远端会话步 2，协议 1.16）：四个字面量才透传，其余（异形 / 非法值）丢键
 *  不报错——与 hub 侧 parseInterventionAnswer 同口径；透传后经 answerHuman 落
 *  answer_json 并由 tool_gate 消费链（resolvePermissionToolGate → approve(entry,
 *  scope)）落对应粒度的本地授权。 */
function parseInterventionAnswer(raw: unknown): HumanAnswerInput | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const a = raw as {
    decision?: unknown;
    text?: unknown;
    selected?: unknown;
    completed?: unknown;
    scope?: unknown;
  };
  if (a.decision !== undefined && a.decision !== 'approve' && a.decision !== 'deny') return null;
  if (a.text !== undefined && typeof a.text !== 'string') return null;
  if (
    a.selected !== undefined &&
    (!Array.isArray(a.selected) || !a.selected.every((s) => typeof s === 'string'))
  ) {
    return null;
  }
  if (a.completed !== undefined && typeof a.completed !== 'boolean') return null;
  // scope：字面量判等收窄到 PermissionScope（不用 ReadonlySet.has——集合谓词只给 string）
  const scope = a.scope;
  const scopeLiteral =
    scope === 'once' || scope === 'session' || scope === 'workspace' || scope === 'forever'
      ? scope
      : undefined;
  return {
    ...(a.decision !== undefined ? { decision: a.decision } : {}),
    ...(a.text !== undefined ? { text: a.text } : {}),
    ...(a.selected !== undefined ? { selected: a.selected } : {}),
    ...(a.completed !== undefined ? { completed: a.completed } : {}),
    ...(scopeLiteral !== undefined ? { scope: scopeLiteral } : {}),
  };
}

/**
 * task.interventionAnswered / session.interventionAnswered 事件消费（hub/index
 * onEvent 装配；hub 定向→本机 worker）：interventionId = 本地 human_requests.id
 * （S2 桥单点生成约定，taskId 是 hub 账本 id 非本地 tasks.id——仅日志用）。
 * 载荷两种形态（远端会话步 2）：任务键 `{ taskId, interventionId, answer, answeredBy }`
 * 与会话键 `{ sessionId, interventionId, answer, answeredBy }`——落答案一律按
 * interventionId（= 本机 human_requests.id），sessionId 仅日志留痕。会话键事件由
 * 步 2 的 onEvent 分支（B4）装配；sendSessionIntervene 收到 hub 幂等重投的已答形态
 * 也经本函数补答（answeredBy='hub'）。统一走 answerHuman 一条路覆盖三 kind
 * （question/manual_action 注入唤醒链、tool_gate 授权回调钩——P1 kind 分派单源，
 * 零特判）；answeredBy 记 `remote:<答方节点id>`（区分本地 'local'/超时
 * 'system:timeout'）——**必填**（hub 事件恒带；sendSessionIntervene 的补答路径
 * 用 hub 幂等重投应答的 answeredBy（终审修复 A8），旧 hub 不带键回落 'hub'），
 * 缺失/异形整包丢弃不消费（与 decision 等字段的形状守卫同口径，
 * 既有任务键事件路径的行为）。
 * 幂等收敛：行不存在 / 已非 pending → 静默丢弃 logger.info（hub 侧 first_wins 已
 * 收敛，迟到重放无消费面）；total 语义——事件处理绝不向上抛（onEvent 无错误回传通道）。
 */
export function handleInterventionAnswered(payload: unknown): void {
  try {
    if (typeof payload !== 'object' || payload === null) return;
    const p = payload as {
      taskId?: unknown;
      sessionId?: unknown;
      interventionId?: unknown;
      answer?: unknown;
      answeredBy?: unknown;
    };
    if (typeof p.interventionId !== 'string' || p.interventionId === '') return;
    if (typeof p.answeredBy !== 'string' || p.answeredBy === '') return;
    const answer = parseInterventionAnswer(p.answer);
    if (answer === null) return;
    const taskIdForLog = typeof p.taskId === 'string' ? p.taskId : undefined;
    const sessionIdForLog = typeof p.sessionId === 'string' ? p.sessionId : undefined;

    const req = getHumanRequest(p.interventionId);
    if (req === null) {
      logger.info('远端代答到达但本地无此人工请求（幂等收敛，丢弃）', {
        interventionId: p.interventionId,
        taskId: taskIdForLog,
        sessionId: sessionIdForLog,
      });
      return;
    }
    if (req.status !== 'pending') {
      logger.info('远端代答到达但请求已非 pending（幂等收敛，丢弃）', {
        interventionId: p.interventionId,
        status: req.status,
        kind: req.kind,
      });
      return;
    }
    const disp = answerHuman(req.id, answer, `remote:${p.answeredBy}`);
    logger.info('远端代答已消费（answerHuman 统一路由）', {
      interventionId: req.id,
      taskId: taskIdForLog,
      sessionId: sessionIdForLog,
      kind: req.kind,
      disposition: disp.disposition,
      answeredBy: p.answeredBy,
    });
  } catch (err) {
    logger.warn('远端代答消费内部异常（事件丢弃，本地行为不受影响）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ── worker 消费远端验收/打回（P2 S4，spec 2026-11-13 §8.2/§8.6）─────────────────

/** S4 消费端口（hub/index onEvent 装配；事件入口直调 + DB 真实——S3 同款纪律） */
export interface WorkerTerminalConsumePorts {
  /** 本机 nodeId（外派镜像行不消费——isWorkerExecution 判向） */
  selfNodeId(): string | null;
  /** 验收消费后的停靠出清（delegation-runner settleAcceptance；未装配/无停靠项幂等） */
  settleDocked(taskId: string, outcome: 'accepted' | 'rejected' | 'continued'): void;
}

/**
 * 远端验收/打回的答复方标记：协议 1.11 的 TaskAcceptedEvent / TaskRejectedEvent
 * 不携带验收者身份（hub 账本单源定向）——以发起方统称落账，区别本地
 * 'user:local'（LOCAL_ACCEPT_BY）与自动 'system:auto'。
 */
const REMOTE_ORIGIN_BY = 'remote:origin';

/**
 * hub 委派 id → 本地承接行（delegation_id 反查，delegation-sync
 * findTaskByDelegation 同键；classic 'in' 行与 peer-draft 承接行同覆盖）。
 * S4 review Minor#1 裁定（S7 落地）：同节点自委派时 'out' 镜像行与 worker
 * 承接行共享 delegation_id——反查必须限定 delegation_role 消除任意取行：
 * expect='worker' 取 'in'（classic 承接）优先、次选 role NULL（peer-draft
 * 承接行无戳）；expect='origin' 取 'out'（发起方镜像）。无匹配角色行 → null。
 * P2 worker-runner 接线（delegation-ports 产品）复用 'worker' 变体——
 * 一义一名，反查语义单源。
 */
export function findTaskByDelegationId(delegationId: string, expect: 'worker' | 'origin'): TaskRow | null {
  const rows = getDb()
    .prepare('SELECT id, delegation_role FROM tasks WHERE delegation_id = ?')
    .all(delegationId) as Array<{ id: string; delegation_role: string | null }>;
  const wanted =
    expect === 'origin'
      ? rows.find((r) => r.delegation_role === 'out')
      : rows.find((r) => r.delegation_role === 'in') ?? rows.find((r) => r.delegation_role === null);
  if (wanted === undefined) return null;
  return getTask(wanted.id);
}

/** S4 消费公共前置：载荷 taskId（hub 委派 id）→ 本机执行方的本地承接行；
 *  任务不存在 / 非 delegation-bound / 外派镜像行（'out'/路由指向远端）→ null
 *  （静默幂等——镜像行共享 delegation_id，leader 侧状态由 S5 RPC 回执驱动）。
 *  返回 delegationId 已收窄非空（settleDocked 锚定键）。 */
function resolveWorkerTask(
  payloadTaskId: unknown,
  selfNodeId: string | null,
): { task: TaskRow; delegationId: string } | null {
  if (typeof payloadTaskId !== 'string' || payloadTaskId === '') return null;
  const task = findTaskByDelegationId(payloadTaskId, 'worker');
  if (task === null) return null;
  const delegationId = task.delegationId;
  if (delegationId === null) return null;
  if (!isWorkerExecution(task, selfNodeId)) return null;
  return { task, delegationId };
}

/** 载荷 runNo 容错拾取（协议必带；异形剥除——里程碑 meta 对账展示用，不参与判定） */
function payloadRunNo(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/**
 * task.accepted 事件消费（hub/index onEvent 装配；hub 定向→本机 worker）：
 * 发起方验收通过 → 复用 completeAcceptance 写路径（run accepted + acceptance
 * 请求行 tryAnswer 答复 + 任务 completed/accepted_at 同刻落账——§5.1 不变量 6
 * 写路径收敛，不另立终态写入）+ 里程碑 kind='accepted'（meta 记 runNo 对账）+
 * 停靠出清（settleRun docked 项）。
 * 幂等：任务已终态（P1 auto_accept 降级先行收口 / 重放）→ 静默；非 submitted
 * → 静默（迟到或乱序，S7 对账兜底）。total 语义——事件处理绝不向上抛
 * （onEvent 无错误回传通道）。
 */
export async function handleTaskAccepted(
  payload: unknown,
  ports: WorkerTerminalConsumePorts,
): Promise<void> {
  try {
    if (typeof payload !== 'object' || payload === null) return;
    const p = payload as { taskId?: unknown; runNo?: unknown };
    const resolved = resolveWorkerTask(p.taskId, ports.selfNodeId());
    if (resolved === null) {
      logger.info('远端验收通过到达但无本机承接行（幂等收敛，丢弃）', {
        taskId: typeof p.taskId === 'string' ? p.taskId : undefined,
      });
      return;
    }
    const { task, delegationId } = resolved;
    if (isTerminal(task.status)) {
      logger.info('远端验收通过到达但任务已终态（幂等收敛，丢弃）', {
        taskId: task.id,
        status: task.status,
      });
      return;
    }
    if (task.status !== 'submitted') {
      logger.info('远端验收通过到达但任务非 submitted（乱序/迟到，丢弃）', {
        taskId: task.id,
        status: task.status,
      });
      return;
    }
    completeAcceptance(task.id, REMOTE_ORIGIN_BY);
    const runNo = payloadRunNo(p.runNo);
    writeSessionMilestone(task, '验收通过（发起方已确认交付，任务完成）', {
      kind: 'accepted',
      ...(runNo !== undefined ? { runNo } : {}),
    });
    ports.settleDocked(delegationId, 'accepted');
    logger.info('远端验收通过已消费（completeAcceptance 复用路径）', {
      taskId: task.id,
      delegationId,
      status: 'completed',
    });
  } catch (err) {
    logger.warn('远端验收通过消费内部异常（事件丢弃，S7 对账兜底）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * task.rejected 事件消费（hub/index onEvent 装配；hub 定向→本机 worker）：
 * 发起方打回 → 复用 rejectTask 写路径（run rejected + reject_reason 落库 +
 * acceptance 答复 reject(reason) + 任务回 assigned；返工上限超限走其内建
 * failRun 分支）+ 里程碑 kind='rejected'（body/meta 含 reason，meta 记 runNo）+
 * 停靠出清 + **worker 域重驱闭环**（P3 S6 E2E 实测缺口，spec §6.5「跨节点时
 * 由发起方经 hub 下发，worker 生成新 run」）：委派承接行无 assignee/team/
 * session 三目标列，executor 永不放行（peekNextAssigned delegation_id 过滤，
 * §5.1 不变量 7 的 'in' 镜像）——本消费单点建 rework run（run_no+1，幂等：已有
 * 活动 run 则 startRun 补记账返回）+ 经 S1 steer 同款管线注入打回理由唤醒
 * agent 返工（里程碑 kind='rework_injected'；会话空则 warn 跳过注入，run 照建
 * ——agent 经其它路径续跑）。spec §5.1：startRun 投影 assigned→in_progress 合法边。
 * 幂等与 total 语义同 handleTaskAccepted（重复事件由非 submitted 守卫收敛）。
 */
export async function handleTaskRejected(
  payload: unknown,
  ports: WorkerTerminalConsumePorts,
): Promise<void> {
  try {
    if (typeof payload !== 'object' || payload === null) return;
    const p = payload as { taskId?: unknown; runNo?: unknown; reason?: unknown };
    if (typeof p.reason !== 'string' || p.reason.trim() === '') return; // 打回必带理由（协议契约）
    const resolved = resolveWorkerTask(p.taskId, ports.selfNodeId());
    if (resolved === null) {
      logger.info('远端打回到达但无本机承接行（幂等收敛，丢弃）', {
        taskId: typeof p.taskId === 'string' ? p.taskId : undefined,
      });
      return;
    }
    const { task, delegationId } = resolved;
    if (isTerminal(task.status)) {
      logger.info('远端打回到达但任务已终态（幂等收敛，丢弃）', {
        taskId: task.id,
        status: task.status,
      });
      return;
    }
    if (task.status !== 'submitted') {
      logger.info('远端打回到达但任务非 submitted（乱序/迟到，丢弃）', {
        taskId: task.id,
        status: task.status,
      });
      return;
    }
    const reason = p.reason.trim();
    await rejectTask(task.id, reason, REMOTE_ORIGIN_BY);
    const runNo = payloadRunNo(p.runNo);
    writeSessionMilestone(task, `任务被打回（需返工）：${reason}`, {
      kind: 'rejected',
      reason,
      ...(runNo !== undefined ? { runNo } : {}),
    });
    ports.settleDocked(delegationId, 'rejected');
    // 返工上限分支：rejectTask 内部已把任务 failRun 终结（「返工次数超限」）——
    // 无 rework 余量，直接收口（不起 run 不注入，防 startRun 抛错误标「事件丢弃」）
    const afterReject = getTask(task.id);
    if (afterReject?.status === 'failed') {
      logger.info('远端打回已消费（返工次数超限——任务转 failed，无 rework run）', {
        taskId: task.id,
        delegationId,
        reason,
      });
      return;
    }
    // worker 域重驱：rework run#N+1（rejectTask 的返工上限守卫已确保余量）+
    // 理由注入（injectReworkIntoExecutionSession 头注释）。执行会话取承接行
    // execution_session_id——建会回填（delegation-runner linkExecutionSession）。
    startRun(task.id, { trigger: 'rework', executionSessionId: task.executionSessionId });
    if (task.executionSessionId === null || task.executionSessionId === '') {
      logger.warn('打回理由未注入（任务无关联执行会话——run 已建，agent 经其它路径续跑）', {
        taskId: task.id,
        delegationId,
      });
    } else {
      injectReworkIntoExecutionSession(task, reason);
    }
    logger.info('远端打回已消费（rejectTask + rework run 自动重驱 + 理由注入）', {
      taskId: task.id,
      delegationId,
      reason,
    });
  } catch (err) {
    logger.warn('远端打回消费内部异常（事件丢弃，S7 对账兜底）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ── worker 消费远端指令（P3 S1，spec 2026-11-13 §8.2 steer 槽位 / §8.6）─────────

/** S1 消费端口（hub/index onEvent 装配）：S4 WorkerTerminalConsumePorts 的
 *  selfNodeId 结构子集——直接复用 terminalConsumePorts() 装配产物（同源防漂移） */
export interface TaskSteeredConsumePorts {
  /** 本机 nodeId（外派镜像行不消费——isWorkerExecution 判向） */
  selfNodeId(): string | null;
}

/** steer 去重窗口（ms）：同 delegation 同文指令的静默窗口 */
const STEER_DEDUPE_WINDOW_MS = 10_000;

/** 去重账：key = `${delegationId}#${sha256(message) 前 16 hex}` → 首见时刻 */
const steerDedupeSeen = new Map<string, number>();

/** 测试用：清空去重账（进程内单例跨用例残留会互串） */
export function __resetSteerDedupeForTest(): void {
  steerDedupeSeen.clear();
}

/**
 * 消息级去重：hub 的 task.steer 无幂等键（幂等语义测试明示「同 message 重发
 * 每次都发事件——消费侧自行去重」），本端以 delegation_id + message hash +
 * 10s 时间窗兜应用层重放。取舍：
 * - 内存 Map 进程内不持久——hub 事件是定向 sendTo 非队列 at-least-once 重投，
 *   重启清零不存在投递来源，可接受；
 * - 窗口内同文重复指令无信息增量（发起方真意重复会在窗口外重发），静默合理；
 * - 顺手清扫过期键（每次消费 O(n)，n=窗口内条目数，量级极小）。
 */
function isDuplicateSteer(delegationId: string, message: string): boolean {
  const key = `${delegationId}#${createHash('sha256').update(message).digest('hex').slice(0, 16)}`;
  const now = Date.now();
  for (const [k, seenAt] of steerDedupeSeen) {
    if (now - seenAt > STEER_DEDUPE_WINDOW_MS) steerDedupeSeen.delete(k);
  }
  if (steerDedupeSeen.has(key)) return true;
  steerDedupeSeen.set(key, now);
  return false;
}

/**
 * 执行会话系统通知注入公用管线（S1 steer / S6 打回重驱同构）：
 *   1) 里程碑系统消息——writeSessionMilestone 同款（sender='system'、
 *      event_type='delegation_milestone'、meta kind 由调用方定），streamSessionId
 *      与消息行共享（human-answer-inject 同构；回落新回合时即回合标识，
 *      注入路径以车道流 id 定位、本 id 不参与定位）；
 *      行落库后经会话历史进入 agent 上下文（sender-role 映射入 user 轮——
 *      在途流结束后的下一回合/返工回合可见）
 *   2) pushSessionMessage 实时推 renderer
 *   3) routeUserChat **不带 systemKickoff**（= delegation-ports injectSteer 的
 *      路由语义，HITL 超时注入同款）：
 *      - 有在途顶层流（车道命中同一接待目标）→ steer 分流即时注入当前流——
 *        子进程 pendingSteers 在 chat loop 下一次构建 LLM 请求前消费，不打断
 *        在途 LLM 调用、不 abort、不开并行回合（Review Focus #1 不撕裂在途流）
 *      - 无在途回合/死通道 → 正常派发开新回合（injectSteer 的回退语义，
 *        即「无在途回合则直接开新回合」）
 *      ※ 经核验 RouterService 并无 kickoff 排队：routeUserChat(systemKickoff)
 *        在回合进行中会立即 executeTask 开并行 ephemeral 回合（session-lane
 *        registerLane 的 kickoff 分支仅 warn 退化为并行）；任务行级排队只在
 *        TaskExecutor（session_queued，任务行专用）。故不走无条件 systemKickoff
 *        唤醒，统一骑 steer 分流——在途/空闲两态由既有路由分支天然覆盖。
 *   投递目标：会话 leader 接待（human-answer-inject resolveDeliveryTarget 同源，
 *   执行会话 assignee 建会时已标 is_leader）；RouterService 未启动/无 leader →
 *   里程碑已落库推送，投递跳过 warn 不抛。
 *   调用方契约：task.executionSessionId 非空（空会话由调用方前置判空）。
 */
function injectExecutionSessionNotice(
  task: TaskRow,
  notice: {
    /** 消息正文（进 agent 回合的完整文本——注入即派发体） */
    body: string;
    /** context_json 里程碑 kind（steered / rework_injected） */
    kind: string;
    /** kind 以外的结构化 meta（摘要截断由调用方负责） */
    meta: Record<string, unknown>;
    /** warn 日志前缀（既有 steer 文案保持不变） */
    logLabel: string;
  },
): void {
  const sessionId = task.executionSessionId!;
  const streamSessionId = randomUUID();
  const row = insertMessage({
    sessionId,
    sender: 'system',
    eventType: 'delegation_milestone',
    body: notice.body,
    taskId: task.id,
    streamSessionId,
    contextJson: JSON.stringify({ kind: notice.kind, ...notice.meta }),
  });
  pushSessionMessage(row);

  const router = getRouterService();
  const target = getSessionMembersInfo(sessionId).find((m) => m.isLeader)?.instanceId ?? null;
  if (!router || !target) {
    logger.warn(`${notice.logLabel}投递跳过（RouterService 未启动或会话无接待目标）`, {
      sessionId,
      taskId: task.id,
    });
    return;
  }
  void router
    .routeUserChat({
      sessionId,
      assignmentId: target,
      body: notice.body,
      streamSessionId,
      // 回合宿主标记：注入回合归该 delegation 任务语境（车道注册同步记 taskId，
      // abort-by-lane 可锚定）；taskId 通道保持 null——ephemeral 语义不触发
      // task-driven 终态自动转换（routeUserChat 的 TaskConfig 注释同源）
      sourceTaskId: task.id,
    })
    .catch((err: unknown) => {
      logger.warn(`${notice.logLabel}注入派发失败`, {
        sessionId,
        taskId: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
}

/**
 * steer 指令注入（S1）：【发起方指令】前缀 + kind='steered'（meta 含 message
 * 摘要 ≤80 字——truncateCodePoints 会追加省略号，预算取 79 使含 '…' 总长不超限）。
 */
function injectSteerIntoExecutionSession(task: TaskRow, message: string): void {
  injectExecutionSessionNotice(task, {
    body: `【发起方指令】${message}`,
    kind: 'steered',
    meta: { message: truncateCodePoints(message, 79) },
    logLabel: '【发起方指令】',
  });
}

/**
 * 打回理由注入（S6 打回重驱）：复用 S1 steer 注入管线（同款里程碑 + 分流路由
 * 语义——在途流注入当前流不撕裂、无在途回合开新返工回合）。body 尾行明示
 * submit_task 复提契约（返工回合的行动指令）；meta reason 摘要预算 79 同 S1。
 */
function injectReworkIntoExecutionSession(task: TaskRow, reason: string): void {
  injectExecutionSessionNotice(task, {
    body: `【发起方打回】${reason}\n请按理由修订后再次调用 submit_task 提交。`,
    kind: 'rework_injected',
    meta: { reason: truncateCodePoints(reason, 79) },
    logLabel: '【发起方打回】',
  });
}

/** 继续要求注入（spec 2026-11-18 DEC-15）：复用 steer 注入管线，尾行明示复提契约 */
function injectContinuedIntoExecutionSession(task: TaskRow, requirement: string): void {
  injectExecutionSessionNotice(task, {
    body: `【发起方要求继续】${requirement}\n完成后请再次调用 submit_task 提交。`,
    kind: 'continued',
    meta: { requirement: truncateCodePoints(requirement, 79) },
    logLabel: '【发起方要求继续】',
  });
}

/**
 * task.continued 事件消费（hub/index onEvent 装配；spec 2026-11-18 §7.2）：
 * run#(runNo-1) 已验收通过 → acceptAndContinue（run accepted + 新 run + 答复）
 * + 里程碑 kind='continued' + 注入要求 + 停靠出清（continued 变体）。
 * 幂等：无承接行 / 终态 / 非 submitted → 静默；total 语义不向上抛。
 */
export function handleTaskContinued(payload: unknown, ports: WorkerTerminalConsumePorts): void {
  try {
    if (typeof payload !== 'object' || payload === null) return;
    const p = payload as { taskId?: unknown; runNo?: unknown; requirement?: unknown };
    if (typeof p.requirement !== 'string' || p.requirement.trim() === '') return;
    const resolved = resolveWorkerTask(p.taskId, ports.selfNodeId());
    if (resolved === null) {
      logger.info('继续指令到达但无本机承接行（幂等收敛，丢弃）', {
        taskId: typeof p.taskId === 'string' ? p.taskId : undefined,
      });
      return;
    }
    const { task, delegationId } = resolved;
    if (task.status !== 'submitted') {
      logger.info('继续指令到达但任务非 submitted（乱序/迟到，丢弃）', {
        taskId: task.id,
        status: task.status,
      });
      return;
    }
    const requirement = p.requirement.trim();
    acceptAndContinue(task.id, requirement, REMOTE_ORIGIN_BY);
    const runNo = payloadRunNo(p.runNo);
    writeSessionMilestone(
      task,
      `已要求继续（第 ${runNo !== undefined ? runNo - 1 : '?'} 轮通过）：${truncateCodePoints(requirement, 60)}`,
      { kind: 'continued', ...(runNo !== undefined ? { runNo } : {}) },
    );
    injectContinuedIntoExecutionSession(getTask(task.id) ?? task, requirement);
    ports.settleDocked(delegationId, 'continued');
    logger.info('远端继续已消费（acceptAndContinue + 注入）', { taskId: task.id, delegationId });
  } catch (err) {
    logger.warn('远端继续消费内部异常（事件丢弃，S7 对账兜底）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * task.steered 事件消费（hub/index onEvent 装配；hub 定向→本机 worker）：
 * 发起方补充指令到达 → 里程碑 kind='steered' 落执行会话 + steer 分流注入/唤醒
 * （injectSteerIntoExecutionSession 头注释——RF#1 不撕裂在途流）。
 * 幂等：无本机承接行 / 任务已终态 → 静默 logger.info；同文重发 → 10s 窗口
 * 去重（hub steer 无幂等键）。execution_session_id 空 → warn 跳过（无会话可
 * 注入）。total 语义——事件处理绝不向上抛（onEvent 无错误回传通道）。
 */
export function handleTaskSteered(payload: unknown, ports: TaskSteeredConsumePorts): void {
  try {
    if (typeof payload !== 'object' || payload === null) return;
    const p = payload as { taskId?: unknown; message?: unknown };
    if (typeof p.taskId !== 'string' || p.taskId === '') return;
    if (typeof p.message !== 'string' || p.message.trim() === '') return; // hub 侧已校验 1-4000，防御性挑字段
    const resolved = resolveWorkerTask(p.taskId, ports.selfNodeId());
    if (resolved === null) {
      logger.info('远端指令到达但无本机承接行（幂等收敛，丢弃）', { taskId: p.taskId });
      return;
    }
    const { task, delegationId } = resolved;
    if (isTerminal(task.status)) {
      logger.info('远端指令到达但任务已终态（幂等收敛，丢弃）', {
        taskId: task.id,
        status: task.status,
      });
      return;
    }
    if (task.executionSessionId === null || task.executionSessionId === '') {
      logger.warn('远端指令未注入（任务无关联执行会话）', { taskId: task.id, delegationId });
      return;
    }
    const message = p.message.trim();
    if (isDuplicateSteer(delegationId, message)) {
      logger.info('远端指令窗口内重复（去重丢弃）', { taskId: task.id, delegationId });
      return;
    }
    injectSteerIntoExecutionSession(task, message);
    logger.info('远端指令已消费（里程碑 + steer 分流注入）', { taskId: task.id, delegationId });
  } catch (err) {
    logger.warn('远端指令消费内部异常（事件丢弃，本地行为不受影响）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ── 发起方 steer 里程碑（P3 S3，spec 2026-11-13 §8.2 steer 槽位）───────────────

/**
 * 发起方侧 steer 里程碑去重账（独立于 worker 侧 steerDedupeSeen——两端语义
 * 同构但进程角色不同，测试同进程共跑不互串）：key 形状与 S1 相同
 * （`${delegationId}#${sha256(message) 前 16 hex}`），10s 窗口。
 */
const originSteerDedupeSeen = new Map<string, number>();

/** 测试用：清空发起方去重账（进程内单例跨用例残留会互串） */
export function __resetOriginSteerDedupeForTest(): void {
  originSteerDedupeSeen.clear();
}

/** S3 与 S1 同窗口（10s）——两端对称：窗口内同文重复指令无信息增量 */
const ORIGIN_STEER_DEDUPE_WINDOW_MS = STEER_DEDUPE_WINDOW_MS;

function isDuplicateOriginSteer(delegationId: string, message: string): boolean {
  const key = `${delegationId}#${createHash('sha256').update(message).digest('hex').slice(0, 16)}`;
  const now = Date.now();
  for (const [k, seenAt] of originSteerDedupeSeen) {
    if (now - seenAt > ORIGIN_STEER_DEDUPE_WINDOW_MS) originSteerDedupeSeen.delete(k);
  }
  if (originSteerDedupeSeen.has(key)) return true;
  originSteerDedupeSeen.set(key, now);
  return false;
}

/**
 * 发起方补充指令里程碑（task:steer 成功路径本地写，task/ipc.handlers 消费）：
 * 跟踪会话 = 外派行 execution_session_id（S6 建会话回填）；hub 对 steer 无回执
 * 事件给发起方，即时反馈不等事件——发送成功即落 kind='steered' 行（沿
 * writeSessionMilestone 公用底座：sender='system' + event_type=
 * 'delegation_milestone' + pushSessionMessage 实时推 renderer 蓝调卡）。
 * meta.message ≤80 字摘要（与 S1 worker 侧同构，渲染面单源）；body 携全文
 * （跟踪会话只读无 agent 消费，审计可查）。
 * 防重：delegation_id + message hash + 10s 窗口（hub task.steer 每次调用都发
 * 事件——指令非状态；里程碑去重与 worker 侧消费去重两端对称，双击/重试窗口
 * 内跟踪会话只落一行）。execution_session_id 空（跟踪会话未接通）跳过 + warn，
 * 不影响 steer 本身成功返回。
 */
/**
 * Q4（2026-11-20 拍板）：发起方代答留痕里程碑——应答成功后写「已回答」留痕
 * （pending 期不再写里程碑：纯文字无按钮的请求文案与操作卡同屏，用户误在
 * 消息流找按钮——T-063/T-064 实测）。与 writeOriginSteerMilestone 同消费面
 * （human.ipc.handlers answerHumanRouted 远端镜像分支）。
 */
export function writeOriginAnsweredMilestone(
  task: TaskRow,
  kind: string,
  title: string,
  summary: string,
): void {
  writeSessionMilestone(task, `已回答 ${kind}「${title}」（${summary}）`, {
    kind: 'remote_intervention_answered',
    interventionKind: kind,
    title: truncateCodePoints(title, 79),
    summary: truncateCodePoints(summary, 199),
  });
}

export function writeOriginSteerMilestone(task: TaskRow, message: string): void {
  if (isDuplicateOriginSteer(task.delegationId ?? '', message)) {
    logger.info('发起方 steer 里程碑窗口内重复（去重跳过）', { taskId: task.id });
    return;
  }
  writeSessionMilestone(task, `已下发指令：${message}`, {
    kind: 'steered',
    message: truncateCodePoints(message, 79),
  });
}

// ── 发起方镜像消费（P2 S5，spec 2026-11-13 §8.3/§8.6）─────────────────────────

/**
 * S5 消费公共前置：载荷 taskId（hub 委派 id）→ 本机发起方的外派行。与 S4
 * resolveWorkerTask 镜像对称：期望 delegation_role='out'（dispatch-submit 委派
 * 成功即戳）；不存在 / 非 delegation-bound / 非 'out'（本机承接行 / 普通本地行）
 * → null（静默幂等——worker 侧事件不会路由到发起方，命中即异形或迟到）。
 */
function resolveOriginTask(
  payloadTaskId: unknown,
): { task: TaskRow; delegationId: string } | null {
  if (typeof payloadTaskId !== 'string' || payloadTaskId === '') return null;
  const task = findTaskByDelegationId(payloadTaskId, 'origin');
  if (task === null) return null;
  const delegationId = task.delegationId;
  if (delegationId === null) return null;
  if (task.delegationRole !== 'out') return null;
  return { task, delegationId };
}

/**
 * 外派行 → 执行节点 id（镜像行 origin_node_id 唯一来源）：dispatch-submit D5
 * 委派回执把已解析目标回写 routing（node 变体本就携带；group 变体补
 * targetNodeId）——「已派到谁」的持久单源。取不到（routing 损坏回退 local /
 * group 未回填）→ null，调用方降级跳过镜像（UNIQUE(origin_node_id, remote_id)
 * 对 NULL 不生效，双 NULL 行不幂等——宁可缺镜像不留不可判重的行）。
 * P2 S6 起导出：tracking-session 回填复用同口径（判组单源纪律）。
 */
export function outRowWorkerNodeId(task: TaskRow): string | null {
  const r = task.routing;
  if (r.mode === 'node') return r.targetNodeId;
  if (r.mode === 'group' && typeof r.targetNodeId === 'string' && r.targetNodeId !== '') {
    return r.targetNodeId;
  }
  return null;
}

/** task.intervention 载荷内层（协议 InterventionRequest 形状；逐字段形状守卫，
 *  任一必带字段异形整包丢弃不消费——presence 桥同款纪律） */
interface MirrorIntervention {
  interventionId: string;
  runNo: number;
  kind: 'tool_gate' | 'question' | 'manual_action';
  title: string;
  prompt: string;
  payload?: Record<string, unknown>;
  options?: Array<{ id: string; label: string; description?: string }>;
  deadlineAt?: number;
}

function parseMirrorIntervention(raw: unknown): MirrorIntervention | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const v = raw as {
    interventionId?: unknown;
    runNo?: unknown;
    kind?: unknown;
    title?: unknown;
    prompt?: unknown;
    payload?: unknown;
    options?: unknown;
    deadlineAt?: unknown;
  };
  if (typeof v.interventionId !== 'string' || v.interventionId === '') return null;
  if (typeof v.runNo !== 'number' || !Number.isFinite(v.runNo)) return null;
  if (v.kind !== 'tool_gate' && v.kind !== 'question' && v.kind !== 'manual_action') return null;
  if (typeof v.title !== 'string') return null;
  if (typeof v.prompt !== 'string') return null;
  if (
    v.payload !== undefined &&
    (typeof v.payload !== 'object' || v.payload === null || Array.isArray(v.payload))
  ) {
    return null;
  }
  if (v.options !== undefined) {
    if (!Array.isArray(v.options)) return null;
    for (const item of v.options) {
      if (typeof item !== 'object' || item === null) return null;
      const o = item as { id?: unknown; label?: unknown; description?: unknown };
      if (typeof o.id !== 'string' || typeof o.label !== 'string') return null;
      if (o.description !== undefined && typeof o.description !== 'string') return null;
    }
  }
  if (v.deadlineAt !== undefined && typeof v.deadlineAt !== 'number') return null;
  return {
    interventionId: v.interventionId,
    runNo: v.runNo,
    kind: v.kind,
    title: v.title,
    prompt: v.prompt,
    // 守卫已剥 null/数组，收窄到纯对象（TS 只给 object——cast 是收窄不是逃逸）
    ...(v.payload !== undefined ? { payload: v.payload as Record<string, unknown> } : {}),
    ...(v.options !== undefined
      ? {
          options: v.options as Array<{ id: string; label: string; description?: string }>,
        }
      : {}),
    ...(v.deadlineAt !== undefined ? { deadlineAt: v.deadlineAt } : {}),
  };
}

/**
 * task.submitted 载荷 deliverable（协议自由形状 Record）→ acceptance 镜像载荷：
 * summary/files/artifacts 逐字段形状校验，异形或缺席降级空值（summary='' /
 * files=[] / artifacts=[]）——不因载荷畸形拒绝状态收口（hub 账本才是权威）。
 */
function parseMirrorDeliverable(raw: unknown): {
  summary: string;
  files: string[];
  artifacts: Array<{ label: string; value: string }>;
} {
  const out = { summary: '', files: [] as string[], artifacts: [] as Array<{ label: string; value: string }> };
  if (typeof raw !== 'object' || raw === null) return out;
  const d = raw as { summary?: unknown; files?: unknown; artifacts?: unknown };
  if (typeof d.summary === 'string') out.summary = d.summary;
  if (Array.isArray(d.files) && d.files.every((f) => typeof f === 'string')) out.files = d.files;
  if (
    Array.isArray(d.artifacts) &&
    d.artifacts.every(
      (a) =>
        typeof a === 'object' && a !== null &&
        typeof (a as { label?: unknown }).label === 'string' &&
        typeof (a as { value?: unknown }).value === 'string',
    )
  ) {
    out.artifacts = d.artifacts as Array<{ label: string; value: string }>;
  }
  return out;
}

/**
 * S5 镜像消费端口（S6 Important-1 清偿，S9）：镜像行落库时经组清单解析执行节点
 * 绑定空间名 → payload_json `remote.workstation` 段（面板「来自 {节点} · {工作
 * 站}」徽标数据源）。组清单成员 boundWorkspaceName 仅 peer 组投影携带（lf 组
 * 缺席）→ 解析不到时降级 null（徽标仅节点名，既有行为）。A2（F4 lf 短路）：
 * 仅 origin='peer_draft' 行发起解析（lf 委派组清单恒无该键，免整轮 RPC 放大）。
 * 可选端口：缺席（旧接线/测试直调）→ 镜像行不带 remote 段，既有断言形状零变化。
 */
export interface OriginMirrorPorts {
  workstationOf?(targetNodeId: string, groupId?: string): Promise<string | null>;
}

/**
 * 镜像 payload 合成 remote 标记段：base 缺席且无工作站 → undefined（payloadJson
 * 保持 null 既有形状）；执行方 payload 自带 remote 键一律剥除（展示字段由发起方
 * 单点解析，不留执行方伪造面）。
 */
function withRemoteSegment(
  base: Record<string, unknown> | undefined,
  workstation: string | null,
  truncated: boolean,
): Record<string, unknown> | undefined {
  if (base === undefined && workstation === null && !truncated) return undefined;
  const rest = { ...(base ?? {}) };
  delete rest.remote;
  const remote: Record<string, unknown> = {};
  if (workstation !== null) remote.workstation = workstation;
  if (truncated) remote.truncated = true;
  return { ...rest, ...(Object.keys(remote).length > 0 ? { remote } : {}) };
}

/**
 * task.intervention 事件消费（hub/index onEvent 装配；hub 定向→本机发起方，
 * lf 组——peer 组不转发本事件）：worker 人工请求 → 本地镜像行
 * （UNIQUE(origin_node_id, remote_id) 幂等键——origin_node_id 取外派行
 * routing 回写的执行节点、remote_id=interventionId，两者取不到则降级跳过镜像
 * + logger.warn）。session_id 挂任务 execution_session_id（S6 跟踪会话接通前
 * 可能为空——同上跳过，S6 建会话后自然落点）。任务态不动（waiting_human 由
 * 镜像行 + 既有 kv waiting 徽标派生）。里程碑 kind='remote_intervention'，
 * 以镜像行存在性判重（行已存在则跳过——取舍：免 messages 表 meta 幂等键查重，
 * UNIQUE 行本身就是事件消费的唯一落点）。total 语义同 S3/S4。
 * S9（A4）：端口在场时先经组清单解析工作站（失败降级 null 不阻断镜像），落
 * payload remote 段；端口缺席 → 全程同步（旧测试直调形状零变化）。
 */
export async function handleTaskInterventionMirror(
  payload: unknown,
  ports?: OriginMirrorPorts,
): Promise<void> {
  try {
    if (typeof payload !== 'object' || payload === null) return;
    const p = payload as { taskId?: unknown; intervention?: unknown };
    const intervention = parseMirrorIntervention(p.intervention);
    if (intervention === null) return;
    const resolved = resolveOriginTask(p.taskId);
    if (resolved === null) {
      logger.info('远端干预到达但无本机外派行（幂等收敛，丢弃）', {
        taskId: typeof p.taskId === 'string' ? p.taskId : undefined,
        interventionId: intervention.interventionId,
      });
      return;
    }
    const { task, delegationId } = resolved;
    if (isTerminal(task.status)) {
      logger.info('远端干预到达但任务已终态（幂等收敛，丢弃）', {
        taskId: task.id,
        status: task.status,
      });
      return;
    }
    const workerNodeId = outRowWorkerNodeId(task);
    if (workerNodeId === null) {
      logger.warn('干预镜像跳过：外派行路由缺执行节点（origin_node_id 不可空——双 NULL 不幂等）', {
        taskId: task.id,
        delegationId,
      });
      return;
    }
    const sessionId = task.executionSessionId;
    if (sessionId === null || sessionId === '') {
      logger.warn('干预镜像跳过：任务无关联执行会话（S6 跟踪会话接通后自然落点）', {
        taskId: task.id,
        delegationId,
      });
      return;
    }
    if (findRemoteMirrorRequest(workerNodeId, intervention.interventionId) !== null) {
      logger.info('干预镜像行已存在（UNIQUE 幂等，跳过镜像与里程碑）', {
        taskId: task.id,
        interventionId: intervention.interventionId,
      });
      return;
    }
    // S9（A4）：工作站解析失败降级 null——不阻断镜像落库（remote 段缺席=面板降级）；
    // A2（F4 lf 短路）：boundWorkspaceName 仅 peer 组投影——非 peer_draft 行整轮
    // 组清单 RPC 恒空手而归，前置短路免 RPC 放大。A3-4：带 routing.groupId 按组
    // 精确解析（多组同名节点不盲选）
    const workstation =
      ports?.workstationOf !== undefined && task.origin === 'peer_draft'
        ? await ports
            .workstationOf(workerNodeId, task.routing.mode === 'local' ? undefined : task.routing.groupId)
            .catch(() => null)
        : null;
    const row = insertHumanRequest({
      sessionId,
      taskId: task.id,
      runId: null,
      kind: intervention.kind,
      title: intervention.title,
      prompt: intervention.prompt,
      payloadJson: (() => {
        const composed = withRemoteSegment(intervention.payload, workstation, false);
        return composed !== undefined ? JSON.stringify(composed) : null;
      })(),
      optionsJson:
        intervention.options !== undefined ? JSON.stringify(intervention.options) : null,
      deadlineAt: intervention.deadlineAt ?? null,
      delegationId,
      originNodeId: workerNodeId,
      remoteId: intervention.interventionId,
    });
    emitHumanChanged({ sessionId, requestId: row.id, kind: 'inserted' });
    // Q4（2026-11-20 拍板）：pending 期不写里程碑（操作面=卡+徽标；应答后经
    // writeOriginAnsweredMilestone 留痕）——消「消息流文字块看似卡片无按钮」
    logger.info('远端干预镜像已落库', {
      taskId: task.id,
      delegationId,
      interventionId: intervention.interventionId,
      kind: intervention.kind,
      runNo: intervention.runNo,
    });
  } catch (err) {
    logger.warn('远端干预镜像消费内部异常（事件丢弃，S7 对账兜底）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * task.submitted 事件消费（hub/index onEvent 装配；hub 定向→本机发起方）：
 * run 懒建（spec §8.4——首个到达的就是 submitted，不伪造 running；trigger
 * 'initial'）+ current_run_id 指针 + 任务态直写 submitted（§5.1 白名单
 * delegation-sync 豁免惯例：外派行状态权威是 hub 账本，发起方任务可能仍在
 * pending/assigned，不经本地状态机链）+ 镜像 acceptance 请求行
 * （remote_id=`${delegationId}#${runNo}` 合成幂等键——事件唯一标识即
 * (委派 id, runNo)）+ 里程碑 kind='remote_submitted'（以镜像行存在性判重）。
 * 任务已终态 → 静默幂等（双通道并存期：delegation-sync done 拍→completed
 * 直写可能先收口，S8 版本门内退役旧通道）。execution_session_id / 执行节点
 * 缺失 → 状态照收口，仅跳过镜像行与里程碑（warn 兜底）。S9（A4）：端口在场
 * 时 acceptance 镜像 payload 落 remote 工作站段（缺席降级，端口缺席同步形状）。
 */
export async function handleTaskSubmittedMirror(
  payload: unknown,
  ports?: OriginMirrorPorts,
): Promise<void> {
  try {
    if (typeof payload !== 'object' || payload === null) return;
    const p = payload as { taskId?: unknown; runNo?: unknown; deliverable?: unknown };
    if (typeof p.taskId !== 'string' || p.taskId === '') return;
    if (typeof p.runNo !== 'number' || !Number.isFinite(p.runNo)) return;
    const resolved = resolveOriginTask(p.taskId);
    if (resolved === null) {
      logger.info('远端提交到达但无本机外派行（幂等收敛，丢弃）', {
        taskId: p.taskId,
        runNo: p.runNo,
      });
      return;
    }
    const { task, delegationId } = resolved;
    if (isTerminal(task.status)) {
      logger.info('远端提交到达但任务已终态（双通道并存期幂等，丢弃）', {
        taskId: task.id,
        status: task.status,
      });
      return;
    }
    const runNo = p.runNo;
    const deliverable = parseMirrorDeliverable(p.deliverable);
    const workerNodeId = outRowWorkerNodeId(task);
    const mirrorRemoteId = `${delegationId}#${runNo}`;
    if (workerNodeId !== null && findRemoteMirrorRequest(workerNodeId, mirrorRemoteId) !== null) {
      logger.info('提交镜像行已存在（UNIQUE 幂等，跳过）', {
        taskId: task.id,
        delegationId,
        runNo,
      });
      return;
    }

    // run 懒建：无活动 run 才建（spec §8.4 首达即 submitted）。既有活动 run
    // runNo 与事件不符（返工重提的迟到锚定）时沿用活动行仅 warn——发起方 run
    // 账目的返工循环对账由 S6/S7 收口，本处不伪造 rejected 换号。
    const existing = getActiveRun(task.id);
    let runId: string;
    if (existing === null) {
      const run = insertRun({
        taskId: task.id,
        runNo,
        status: 'submitted',
        trigger: 'initial',
        executionSessionId: task.executionSessionId,
      });
      runId = run.id;
      emitRunChanged(task.id, run.id, 'submitted');
    } else {
      if (existing.runNo !== runNo) {
        logger.warn('提交镜像锚定弱化：活动 run 号与事件不符（沿用活动行，S7 对账兜底）', {
          taskId: task.id,
          activeRunNo: existing.runNo,
          eventRunNo: runNo,
        });
      } else if (existing.status === 'running') {
        // 验收继续（1.14.0）：发起方本地已建 run#N running，远端提交到达需把
        // 同一行收敛为 submitted——否则本地 run 账目悬在 running，accept/reject
        // 的「run 必须 submitted」前置会误拒
        updateRun(existing.id, {
          status: 'submitted',
          deliverableJson: JSON.stringify(deliverable),
        });
        emitRunChanged(task.id, existing.id, 'submitted');
      }
      runId = existing.id;
    }
    // hub 账本权威覆写（T15 白名单豁免）——经 authoritativeReset 原语单点承载
    authoritativeReset(task.id, { status: 'submitted', submittedAt: Date.now(), currentRunId: runId });

    if (workerNodeId === null) {
      logger.warn('提交镜像跳过：外派行路由缺执行节点（origin_node_id 不可空——双 NULL 不幂等；状态已收口）', {
        taskId: task.id,
        delegationId,
      });
      return;
    }
    const sessionId = task.executionSessionId;
    if (sessionId === null || sessionId === '') {
      logger.warn('提交镜像跳过：任务无关联执行会话（S6 跟踪会话接通后自然落点；状态已收口）', {
        taskId: task.id,
        delegationId,
      });
      return;
    }
    // S9（A4）：工作站解析失败降级 null——不阻断 acceptance 镜像落库；
    // A2（F4 lf 短路）同 intervention 消费点——非 peer_draft 行免整轮组清单 RPC；
    // A3-4：带 routing.groupId 按组精确解析
    const workstation =
      ports?.workstationOf !== undefined && task.origin === 'peer_draft'
        ? await ports
            .workstationOf(workerNodeId, task.routing.mode === 'local' ? undefined : task.routing.groupId)
            .catch(() => null)
        : null;
    const row = insertHumanRequest({
      sessionId,
      taskId: task.id,
      runId,
      kind: 'acceptance',
      // S9（A5 短 id 统一）：#{id} 引用形态（tasks.id 本身即短 T-<seq> 形，不再另拼 `#T-`）
      // 首轮不带轮次前缀（与 lifecycle-runs 本地链同款——轮次语义仅多轮成立）
      title: runNo > 1 ? `第 ${runNo} 轮交付` : '交付验收',
      prompt: task.title,
      payloadJson: JSON.stringify(
        withRemoteSegment(
          {
            acceptance: {
              runNo,
              summary: deliverable.summary,
              files: deliverable.files,
              artifacts: deliverable.artifacts,
            },
          },
          workstation,
          p.deliverable === undefined,
        ),
      ),
      deadlineAt: Date.now() + ACCEPTANCE_DEADLINE_MS,
      timeoutPolicy: 'keep_waiting',
      delegationId,
      originNodeId: workerNodeId,
      remoteId: mirrorRemoteId,
    });
    emitHumanChanged({ sessionId, requestId: row.id, kind: 'inserted' });
    writeSessionMilestone(task, `远端已提交验收（run #${runNo}）`, {
      kind: 'remote_submitted',
      runNo,
      delegationId,
    });
    logger.info('远端提交镜像已落库（run 懒建 + acceptance 行）', {
      taskId: task.id,
      delegationId,
      runNo,
    });
  } catch (err) {
    logger.warn('远端提交镜像消费内部异常（事件丢弃，S7 对账兜底）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
