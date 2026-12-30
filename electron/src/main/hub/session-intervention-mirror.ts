// electron/src/main/hub/session-intervention-mirror.ts
//
// 远端会话步 2：session.intervention 事件的主节点镜像消费（设计 §6.2，任务 B4）。
// 子节点（执行节点）在本机会话发出人工请求且任务键不可用时，经 session.intervene
// 把请求登记到 hub；hub 幂等落表后按组定向通知所有者节点（session.intervention
// 事件）。本模块把该事件镜像成本地 human_requests 行（面板照常渲染），代答经
// answerHumanRouted 的会话键分支转 session.answer 送回（见 task/human.ipc.handlers，
// 转发器装配在 ipc/index.ts）。
//
// 镜像行形状：delegation_id 恒 NULL（会话键无任务行）、origin_node_id = 绑定行的
// node_id、remote_id = 对端 interventionId、remote_session_ref = 对端会话 id——
// 幂等键 UNIQUE(origin_node_id, remote_id) 与任务键镜像共用（同一 id 既有任务键
// 镜像又有会话键镜像时以先落者为准）。超时沿用既有 sweeper 的五策略（deadline_at
// 来自请求载荷）。
//
// 叶子纪律：不 import electron；静态依赖只允许 logger / storage/* /
// task/lifecycle-runs（emitHumanChanged——既有镜像函数同款）。不 import ./protocol /
// ./session-wire（线上载荷走 unknown 面防御解析，无需协议类型）、不 import
// hub/index（会闭合大环，import-cycle-lock 基线）；装配点 hub/index.ts
// 的 onEvent 分支与 reconnect-reconcile.ts 的阶段四。
import { logger } from '../logger';
import {
  findRemoteMirrorRequest,
  insertHumanRequest,
  tryAnswer,
} from '../storage/tasks/human-requests-repo';
import { findRemoteBindingByRemoteSessionId } from '../storage/sessions/remote-bindings';
import { emitHumanChanged } from '../task/lifecycle-runs';

/** 会话键干预镜像的本地解析形态（InterventionRequest 消费子集——防御解析后收窄） */
interface MirrorIntervention {
  interventionId: string;
  kind: 'tool_gate' | 'question' | 'manual_action';
  title: string;
  prompt: string;
  payload?: Record<string, unknown>;
  options?: Array<{ id: string; label: string; description?: string }>;
  deadlineAt?: number;
}

/**
 * 线上载荷防御解析（异形整包丢弃——与 handleTaskInterventionMirror 的
 * parseMirrorIntervention 同口径）。只校验本模块消费的字段（runNo 不消费、
 * hub 侧协议保证在场，不在此拦）；合法 → MirrorIntervention，异形 → null。
 */
function parseInterventionForMirror(raw: unknown): MirrorIntervention | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const v = raw as {
    interventionId?: unknown;
    kind?: unknown;
    title?: unknown;
    prompt?: unknown;
    payload?: unknown;
    options?: unknown;
    deadlineAt?: unknown;
  };
  if (typeof v.interventionId !== 'string' || v.interventionId === '') return null;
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
    kind: v.kind,
    title: v.title,
    prompt: v.prompt,
    // 守卫已剥 null/数组，收窄到纯对象（TS 只给 object——cast 是收窄不是逃逸）
    ...(v.payload !== undefined ? { payload: v.payload as Record<string, unknown> } : {}),
    ...(v.options !== undefined
      ? { options: v.options as Array<{ id: string; label: string; description?: string }> }
      : {}),
    ...(v.deadlineAt !== undefined ? { deadlineAt: v.deadlineAt } : {}),
  };
}

/**
 * 镜像行 payload_json 单点（与任务键镜像同形）：
 *   - 剥执行方载荷自带的 remote 键——「不留执行方伪造面」：子节点模型若在 payload
 *     里塞 remote.workstation，主节点徽标会照显（任务键镜像的 withRemoteSegment
 *     同款语义，就地拷贝剥离；不 import 桥文件——它静态依赖 hub/* 重模块会成环）；
 *   - 缺省落 SQL null（JSON.stringify 不吃 undefined——`payload ?? null` 会得到
 *     字符串 'null' 假值，与任务键的 SQL NULL 不同形）。
 */
function buildMirrorPayloadJson(payload: Record<string, unknown> | undefined): string | null {
  if (payload === undefined) return null;
  const rest = { ...payload };
  delete rest.remote;
  return JSON.stringify(rest);
}

/**
 * session.intervention 事件消费（hub/index onEvent 装配；hub 定向→本机所有者）：
 * 按载荷 sessionId（对端会话 id）反查绑定行 → 本地会话 id → 落镜像人工请求行
 * （幂等键 UNIQUE(origin_node_id, remote_id)——行已存在即迟到重放，静默跳过）→
 * emitHumanChanged 推送面板。total 语义：内部异常吞掉只 warn（事件消费无错误
 * 回传通道；错过的事件由重连对账阶段四兜底）。
 */
export async function handleSessionInterventionMirror(payload: unknown): Promise<void> {
  try {
    if (typeof payload !== 'object' || payload === null) return;
    const p = payload as { sessionId?: unknown; intervention?: unknown };
    if (typeof p.sessionId !== 'string' || p.sessionId === '') return;
    const intervention = parseInterventionForMirror(p.intervention);
    if (intervention === null) return;
    const binding = findRemoteBindingByRemoteSessionId(p.sessionId);
    if (binding === null) {
      logger.debug('远端会话干预到达但无绑定行（幂等收敛，丢弃）', {
        remoteSessionId: p.sessionId,
        interventionId: intervention.interventionId,
      });
      return;
    }
    if (binding.nodeId === null) {
      // 绑定行的 node_id 尚未回填（步 1 回填路径的窗口）：镜像行的 origin_node_id
      // 不可空（双 NULL 不幂等——UNIQUE 失效会重复落行）、代答也需要 targetNodeId，
      // 缺失即跳过；nodeId 回填后由重连对账阶段四补镜像。
      logger.warn('远端会话干预镜像跳过：绑定行缺所有者节点（待重连对账补镜像）', {
        sessionId: binding.sessionId,
        remoteSessionId: p.sessionId,
        interventionId: intervention.interventionId,
      });
      return;
    }
    if (findRemoteMirrorRequest(binding.nodeId, intervention.interventionId) !== null) {
      logger.info('远端会话干预镜像行已存在（UNIQUE 幂等，跳过）', {
        sessionId: binding.sessionId,
        interventionId: intervention.interventionId,
      });
      return;
    }
    const row = insertHumanRequest({
      sessionId: binding.sessionId,
      taskId: null,
      runId: null,
      kind: intervention.kind,
      title: intervention.title,
      prompt: intervention.prompt,
      payloadJson: buildMirrorPayloadJson(intervention.payload),
      optionsJson:
        intervention.options === undefined ? null : JSON.stringify(intervention.options),
      deadlineAt: intervention.deadlineAt ?? null,
      delegationId: null,
      originNodeId: binding.nodeId,
      remoteId: intervention.interventionId,
      remoteSessionRef: binding.remoteSessionId,
    });
    emitHumanChanged({ sessionId: binding.sessionId, requestId: row.id, kind: 'inserted' });
    logger.info('远端会话干预镜像已落库（会话键）', {
      sessionId: binding.sessionId,
      remoteSessionId: p.sessionId,
      originNodeId: binding.nodeId,
      interventionId: intervention.interventionId,
      kind: intervention.kind,
    });
  } catch (err) {
    logger.warn('远端会话干预镜像消费内部异常（事件丢弃，重连对账兜底）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * session.interventionAnswered 事件的主节点防御性收敛（设计 §6.2「今天不会发生」）：
 * hub 把代答事件定向给执行节点；主节点的答复走 answerHumanRouted 本地收口、不经
 * 此事件。分支只在异常路径可达——载荷带 sessionId 时按绑定行反查本地镜像行，仍
 * pending 则 tryAnswer 收敛（不注入不唤醒，与重连对账的 convergeMirrorAnswered
 * 同口径）。total 语义同上。
 */
export function handleSessionInterventionAnsweredMirror(payload: unknown): void {
  try {
    if (typeof payload !== 'object' || payload === null) return;
    const p = payload as {
      sessionId?: unknown;
      interventionId?: unknown;
      answer?: unknown;
      answeredBy?: unknown;
    };
    if (typeof p.interventionId !== 'string' || p.interventionId === '') return;
    if (typeof p.sessionId !== 'string' || p.sessionId === '') return;
    const binding = findRemoteBindingByRemoteSessionId(p.sessionId);
    if (binding === null || binding.nodeId === null) return;
    const mirror = findRemoteMirrorRequest(binding.nodeId, p.interventionId);
    if (mirror === null || mirror.status !== 'pending') return;
    const answer =
      typeof p.answer === 'object' && p.answer !== null && !Array.isArray(p.answer)
        ? p.answer
        : {};
    const answeredBy =
      typeof p.answeredBy === 'string' && p.answeredBy !== '' ? p.answeredBy : 'hub';
    const res = tryAnswer(mirror.id, JSON.stringify(answer), `remote:${answeredBy}`);
    if (res.ok) {
      emitHumanChanged({ sessionId: mirror.sessionId, requestId: mirror.id, kind: 'answered' });
      logger.info('远端会话干预 Answered 防御收敛：本地镜像行已随远端答复落 answered', {
        interventionId: p.interventionId,
        requestId: mirror.id,
        sessionId: mirror.sessionId,
      });
    }
  } catch (err) {
    logger.warn('远端会话干预 Answered 消费内部异常（事件丢弃）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
