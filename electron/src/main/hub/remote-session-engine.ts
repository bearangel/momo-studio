// electron/src/main/hub/remote-session-engine.ts
//
// 远端会话引擎（远端会话 · 步 1，设计 2026-12-25 附录 B3）——纯逻辑、端口注入：
// 定位（进度拍 / 对端会话清单补查）、一轮向前同步（循环拉 session.events 页直到
// hasMore:false 或无进展）、热时的轮询计时器、首屏 prepare、发送（session.send + 本地落 owner 行）
// 与停止（session.stop）。
// 除经 logger 引到 electron-log / paths 外，不 import electron / storage / agent / im /
// hub/index 的运行期模块（类型可用 import type）；所有读写经 RemoteSessionEnginePorts。
// 日志只记会话 id、节点 id、序号与错误摘要，不记正文。
// session.* 的请求超时按方法抬高到恒高于 hub 的转发超时（设计 2026-12-27 §6.6，见
// SESSION_EVENTS_RPC_TIMEOUT_MS / SESSION_CONTROL_RPC_TIMEOUT_MS）。
// 验收缺陷修复（2026-12-27 Task 11a）：打开即定位与控制前定位（D2，每会话单飞）、标题兜底
// 只在没有委派 id 时成立（D4）、拉事件被拒即停轮询（D5）、session.* 按自身协议版本预检（D6）。
// Task 11b（2026-12-28，Task 11a 评审的六条小项）：控制前定位的 rejection 不外溢、同会话 id 的
// 进度拍也重挂轮询、进度拍触发的重挂有 REMOTE_REJECT_REARM_MIN_GAP_MS（10 秒）最小间隔（用户
// 动作与上线 / 组变更事件不受限）、被拒即停多认版本门的三个码、定位无候选留痕（整分支终审
// 修复波 S2 起是按会话去重的 info——debug 在生产日志里落不进 main.log）、失败日志的桶分开
//（自动补查与控制前补查各一桶）、自身版本过旧的人话面向用户。
// 复验残留 D5（hub 1.15 Task 13，2026-12-28）：hub 的 group.changed 接到引擎（onGroupChanged）
// ——对端退组期间任务跑完、之后才重新入组时没有进度拍，被拒即停的轮询靠它恢复；事件带
// groupId 时只处理该组的绑定（整分支终审修复波 S5）。
import { randomUUID } from 'node:crypto';
import type {
  RemoteBindingPatch,
  RemoteBindingRow,
} from '../storage/sessions/remote-bindings';
import type { MessageRow } from '../storage/messages/repo';
import { logger } from '../logger';
import { RpcRemoteError } from './client';
import { protocolSupports } from './protocol';
import {
  SESSION_CONTROL_FORWARD_TIMEOUT_MS,
  SESSION_EVENTS_FORWARD_TIMEOUT_MS,
  SESSION_EVENTS_PAGE_MAX,
  SESSION_RPC,
  SESSION_RPC_REQUIRED_MINOR,
  parseSessionEventsResponse,
  parseSessionSendResponse,
  type SessionEventsReq,
  type SessionEventsRes,
  type SessionSendReq,
  type SessionStopReq,
} from './session-wire';

/** 对端会话清单里的一行（view.sessions 应答行映射后） */
export interface PeerSessionRow {
  sessionId: string;
  delegationId: string | null;
  title: string;
  lastSeq: number;
}

export interface RemoteSessionEnginePorts {
  clientState(): string; // 生产 = hubGetStatus().state；只有 'online' 才工作
  /**
   * 生产 = hub/index.ts 的 hubRequest；timeoutMs = 本次请求的超时（缺省 = client 的 10 秒）。
   * session.* 按方法带上 SESSION_EVENTS_RPC_TIMEOUT_MS / SESSION_CONTROL_RPC_TIMEOUT_MS。
   */
  hubRequest(method: string, payload: unknown, timeoutMs?: number): Promise<unknown>;
  getBinding(sessionId: string): RemoteBindingRow | null;
  listBindings(): RemoteBindingRow[];
  updateBinding(sessionId: string, patch: RemoteBindingPatch): void;
  /**
   * 任务的执行会话 id（无 → null）。两种 id 口径都认（验收缺陷 D1）：进度拍的 taskId 在
   * hub 事件里是委派 id，不是本地任务 id。
   */
  getTaskSession(taskId: string): string | null;
  taskOfSession(sessionId: string): { delegationId: string | null; title: string } | null;
  listPeerSessions(input: {
    nodeId: string;
    workspaceName: string;
    groupId: string | null;
  }): Promise<PeerSessionRow[]>;
  /**
   * 复制一页到本地行。opts.peerOffsetMs = 对端时钟偏移（毫秒，对端快为正）：引擎按
   * page.peerNow − 本机往返中点估出（见 runSyncRound）；应答不带 peerNow（旧子节点）
   * 时为 undefined，复制器按无偏移的旧规则走。
   */
  replicate(
    binding: RemoteBindingRow,
    page: SessionEventsRes,
    opts: { firstSync: boolean; peerOffsetMs?: number },
  ): { maxSeq: number; touchedMessageIds: string[] };
  afterRound(sessionId: string, touchedMessageIds: readonly string[]): void;
  hasStreamingRows(sessionId: string): boolean;
  nodeOnline(nodeId: string): boolean;
  now(): number;
  setTimer(fn: () => void, ms: number): () => void; // 测试注入；生产 = setInterval(...).unref() 的清理函数
  hubProtoVer(): string | null; // 生产 = hubGetStatus().hubProtoVer
  ownProtoVer(): string; // 生产 = 协议包的 PROTOCOL_VERSION——session.* 的自身版本预检（验收缺陷 D6）
  peerProtoVer(nodeId: string): Promise<string | null>; // 对端 hello 上报的协议版本；未知 → null
  getMessage(id: string): MessageRow | null;
  insertOwnMessage(input: { sessionId: string; id: string; body: string }): MessageRow;
  pushMessageRow(msg: MessageRow): void;
  touchSession(sessionId: string): void;
  applyTitle(sessionId: string, body: string): void;
}

export interface RemoteSessionEngine {
  /**
   * 会话被看 / 不再被看。绑定行不存在时不记 viewed——绑定行稍后才建出来的会话不会自动变热，
   * 接线方需要在绑定出现后再调一次。绑定行 gone 时记 viewed，但不同步、不挂计时器；
   * gone 被清掉后（onProgress 换对端会话）由 onProgress 补挂。
   * 未定位的绑定：打开即定位（验收缺陷 D2）——定位成功后被看着的同步一轮、挂计时器。
   */
  onViewed(sessionId: string, viewed: boolean): void;
  onHubOnline(): void;
  onNodeOnline(nodeId: string): void;
  /**
   * hub 的 group.changed（复验残留 D5）：组变更（对端重新入组 / 退组 / 组解散 / 绑定变化）
   * 是「被拒即停」之后不靠进度拍的恢复信号——对端退组期间任务跑完、之后才重新入组时
   * 没有进度拍，轮询此前不自动恢复（界面停在过时的「执行中」，直到用户切走再切回）。
   *   - 已定位且处于被拒退避的绑定：清掉被拒时刻、立即重挂轮询（不带最小间隔——与
   *     hub / 节点上线事件同口径：访问关系刚变，不等）；到点仍被拒就再摘、刷新被拒时刻
   *   - 未定位且未 gone 的绑定：补查一次对端清单（handleUnlocated）
   *   - 其余（没被拒 / 计时器在挂 / gone）不动
   * 按组过滤（整分支终审修复波 S5）：`groupId` 是事件所属的组——带了就只处理绑定行 groupId
   * 与它相同的绑定（别的组的成员变动与这个绑定无关，此前对全部未定位绑定各发一次
   * view.sessions、被拒的绑定来一次组变更就重挂一次）；不带（接线方遇到异形载荷）维持
   * 处理全部。
   * 同步钩子（与 onHubOnline / onNodeOnline 同形）：端口异常由接线方的守卫兜住。
   */
  onGroupChanged(groupId?: string): void;
  /**
   * 进度拍带来的对端会话 id：绑到任务的执行会话上（换了对端会话则从头同步）。
   * taskId 是 hub 事件口径的委派 id（端口两种 id 都认——验收缺陷 D1）。
   * 对端会话没换的进度拍也不空手：重挂一次轮询计时器（幂等）——被拒即停之后的恢复入口之一；
   * 非用户动作，距上次被拒不足 REMOTE_REJECT_REARM_MIN_GAP_MS 时不重挂。
   */
  onProgress(taskId: string, remoteSessionId: string): Promise<void>;
  /**
   * 未定位的绑定行：到对端的会话清单里按 delegationId / 标题找；返回是否绑上。
   * 每会话单飞——同时到来的多次定位共用一次清单往返。
   */
  locate(sessionId: string): Promise<boolean>;
  /** 一轮向前同步（从 last_remote_seq 拉到 hasMore:false 或无进展）；返回本轮游标推进到的序号。离线 / 未定位 / gone → 0；中途失败返回此前已推进到的序号（未推进为 0） */
  syncForward(sessionId: string): Promise<number>;
  /** 首页 / 首同步：定位 + 必要时同步一轮；上限 3 秒返回。永不拒绝：内部失败只记日志 */
  prepare(sessionId: string): Promise<void>;
  /** 向远端会话发言（session.send）：预检 → RPC → 落本地 owner 行；返回对端模式 */
  send(sessionId: string, body: string): Promise<{ mode?: 'turn' | 'steer' }>;
  /** 停止远端会话当前回合（session.stop） */
  stop(sessionId: string): Promise<void>;
  markSent(sessionId: string): void; // 发送成功后调用：保持轮询
  destroy(): void;
}

export const REMOTE_EVENTS_LIMIT = SESSION_EVENTS_PAGE_MAX;
export const REMOTE_POLL_MS = 500;
export const REMOTE_PREPARE_TIMEOUT_MS = 3000;
export const REMOTE_SENT_HOT_MS = 120_000;
/**
 * 被拒即停之后、非用户动作的重挂（进度拍）要等的最小间隔（Task 11b 评审 F1）。D5 的典型场景是
 * 对端退组但任务还在产出：进度拍按目标侧 500ms 合并，「重挂 → 500ms 后发 → 被拒 → 摘 → 下一拍
 * 再重挂」就是约每秒 1–2 次被拒请求、hub 每次记一条 warn。用户动作（查看切换 / 发言 / 首屏）
 * 与 hub / 节点上线事件不受它限制。
 */
export const REMOTE_REJECT_REARM_MIN_GAP_MS = 10_000;

/**
 * studio 侧请求超时在 hub 转发超时之上留的余量（设计层裁定 60 秒）：盖的是应答回传的时间——慢链路
 * 上一页最多 2.5 MiB（SESSION_EVENTS_PAGE_ENVELOPE_MAX），hub 的转发超时计到目标应答到达 hub 为止，
 * 管不到应答回传到 studio 的这一段。hub 的转发超时仍是不应答时的实际上限，所以 studio 侧更长的
 * 超时只影响「hub 自己不回话」的情形（hub 挂住 / 连接半开——此时只卡那一个会话：每会话至多一轮在途）。
 */
export const SESSION_RPC_TRANSMIT_MARGIN_MS = 60_000;

/**
 * session.events 的请求超时（设计 2026-12-27 §6.6）：恒高于 hub 转发 session.events 的缺省
 * 超时（session-wire 镜像里的协议常量 SESSION_EVENTS_FORWARD_TIMEOUT_MS，30 秒）——hub 的
 * 明确错误先到。此前用 hubRequest 的缺省 10 秒：慢链路上一页最多 2.5 MiB 的 session.events
 * 每次都在 studio 侧先超时，同一页反复重试、永远追不平。按协议常量 + 传输余量推导、不写死数字：
 * hub 的转发超时一变，这里跟着变，「studio 恒高于 hub」是机械关系。
 */
export const SESSION_EVENTS_RPC_TIMEOUT_MS = SESSION_EVENTS_FORWARD_TIMEOUT_MS + SESSION_RPC_TRANSMIT_MARGIN_MS;
/**
 * session.send / session.stop 的请求超时（同上）：恒高于 hub 转发它们的缺省超时
 * （SESSION_CONTROL_FORWARD_TIMEOUT_MS，15 秒）。
 */
export const SESSION_CONTROL_RPC_TIMEOUT_MS = SESSION_CONTROL_FORWARD_TIMEOUT_MS + SESSION_RPC_TRANSMIT_MARGIN_MS;

export const REMOTE_SESSION_ERROR_TEXT = {
  notReady: '远端会话还没定位到对端会话，请稍后再试',
  offline: '节点离线，恢复后可继续发送',
  oldVersion: '对方节点或 hub 版本过旧，升级后可对话',
  gone: '对端会话已不存在',
} as const;

/**
 * 拉事件被拒即停的错误码（验收缺陷 D5；Task 11a 评审 E3 扩到版本门）。重发只会让 hub
 * 每次记一条 warn，直到升级 / 重新入组之前没有一次会成功：
 * - forbidden：hub 的授权锚不再放行（对端 / 本机退组、组解散）；
 * - node_unsupported：hub 的目标版本门——对端协议 < 1.15，不转发；
 * - unknown_method：hub 不认识 session.*——hub 自身 < 1.15（分发层对未注册方法的默认回应）；
 * - unsupported_method：hub 判调用方协议过旧（自身 1.15 时到不了，一并认下）。
 * 只摘计时器、不动热状态与绑定：恢复靠下一次 onViewed(true) / hub 重连 / 节点上线 / 组变更
 * （onGroupChanged，复验残留 D5）/ 发言成功 / 进度拍（onProgress 重挂——非用户动作，距上次
 * 被拒不足 REMOTE_REJECT_REARM_MIN_GAP_MS 时不重挂）。
 */
const EVENTS_REJECTED_STOP_CODES: ReadonlySet<string> = new Set([
  'forbidden',
  'node_unsupported',
  'unknown_method',
  'unsupported_method',
]);

/**
 * 自身协议版本过旧的人话（验收缺陷 D6）：本机协议包 < 1.15 时 session.* 一律不发——
 * pin 未升的那段窗口里（旧 studio 接新 hub）发出去的每个请求都会被拒，此前提示说的是
 * 「对方节点或 hub 版本过旧」，把原因归错了边。
 * 文案面向最终用户（Task 11a 评审 E6）：对用户来说「协议包版本」等价于「应用版本」——
 * 只说升级应用，不带版本号与技术字样（具体版本在关于页与日志里查）。
 */
export function remoteOwnVersionTooOldText(): string {
  return '当前 Momo Studio 版本过旧，暂不支持远端会话，请升级应用';
}

function errorSummary(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function warnLog(message: string, meta: Record<string, unknown>): void {
  logger.warn(message, meta);
}

interface ControlTarget {
  binding: RemoteBindingRow;
  nodeId: string;
  remoteSessionId: string;
}

/** session.stop 应答校验：直接 payload `{ ok:true }` 或 `{ ok:true, payload:{ ok:true } }` */
function stopResponseAccepted(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (obj.ok !== true) return false;
  if (Object.prototype.hasOwnProperty.call(obj, 'payload')) {
    const inner = obj.payload;
    return (
      typeof inner === 'object' &&
      inner !== null &&
      !Array.isArray(inner) &&
      (inner as Record<string, unknown>).ok === true
    );
  }
  return true;
}

export function createRemoteSessionEngine(
  ports: RemoteSessionEnginePorts,
): RemoteSessionEngine {
  // 运行态
  const viewed = new Set<string>();
  const syncing = new Set<string>();
  const sentAt = new Map<string, number>();
  const lastActivity = new Map<string, number>();
  // 每会话上一轮返回值（判断「各轮返回值是否增大」——静态夹具下 binding 不变也成立）
  const lastRoundSeq = new Map<string, number>();
  const timers = new Map<string, () => void>();
  const prepareWaiters = new Set<() => void>();
  const inflight = new Map<string, Promise<number>>();
  // 在途的定位（每会话单飞，验收缺陷 D2）：打开 / 首屏 / 控制前预检 / hub 与节点上线事件
  // 可能同时要定位同一个会话——共用一次 view.sessions 往返
  const locating = new Map<string, Promise<boolean>>();
  // 失败日志去重：按桶去重（RPC 按 code、非 RPC 按错误摘要、after_round 等阶段各一桶；
  // 定位无候选的 info 留痕也是一桶——locate_no_match），同一会话同一桶只记一次直到桶变了；
  // 成功落库一页且 afterRound 没抛之后清桶，换对端会话（onProgress）时也清
  const lastFailureCode = new Map<string, string>();
  // 拉事件被拒即停（EVENTS_REJECTED_STOP_CODES）的时刻（Task 11b 评审 F1）：非用户动作的重挂
  //（进度拍）距它不足 REMOTE_REJECT_REARM_MIN_GAP_MS 时不重挂；成功同步一轮后清掉，
  // onGroupChanged 与换对端会话（onProgress 的换会话分支）也清
  const rejectedAt = new Map<string, number>();
  let destroyed = false;

  /** 按会话 + 桶去重的日志：同一会话同一桶只记一次直到桶变了（见 lastFailureCode） */
  function logOnce(
    sessionId: string,
    bucketKey: string,
    log: (message: string, meta: Record<string, unknown>) => void,
    code: string,
    message: string,
    meta: Record<string, unknown>,
  ): void {
    if (lastFailureCode.get(sessionId) === bucketKey) return;
    lastFailureCode.set(sessionId, bucketKey);
    log(message, { sessionId, code, ...meta });
  }

  function logFailureOnce(
    sessionId: string,
    code: string,
    message: string,
    meta: Record<string, unknown>,
    bucketKey: string = code,
  ): void {
    logOnce(sessionId, bucketKey, warnLog, code, message, meta);
  }

  /** 自身协议版本支持 session.* 吗（验收缺陷 D6）：不支持时同步轮跳过、不挂计时器、控制类操作回人话 */
  function ownSupportsSessionRpc(): boolean {
    return protocolSupports(ports.ownProtoVer(), SESSION_RPC_REQUIRED_MINOR);
  }

  function isLocated(
    binding: RemoteBindingRow,
  ): binding is RemoteBindingRow & { remoteSessionId: string } {
    return binding.remoteSessionId !== null && binding.remoteSessionId !== '';
  }

  function onlineNodeId(binding: RemoteBindingRow): string | null {
    const nodeId = binding.nodeId;
    if (nodeId === null || nodeId === '') return null;
    return ports.nodeOnline(nodeId) ? nodeId : null;
  }

  function isHot(sessionId: string): boolean {
    if (viewed.has(sessionId)) return true;
    if (!sentAt.has(sessionId)) return false;
    if (ports.hasStreamingRows(sessionId)) return true;
    const last = lastActivity.get(sessionId) ?? sentAt.get(sessionId) ?? 0;
    return ports.now() - last < REMOTE_SENT_HOT_MS;
  }

  /** 只摘计时器、不动热状态（gone 时用：换会话后「发过消息」的热状态要能重挂） */
  function detachTimer(sessionId: string): void {
    const cleanup = timers.get(sessionId);
    if (cleanup !== undefined) {
      timers.delete(sessionId);
      cleanup();
    }
  }

  function stopPolling(sessionId: string): void {
    detachTimer(sessionId);
    sentAt.delete(sessionId);
    lastActivity.delete(sessionId);
    lastRoundSeq.delete(sessionId);
  }

  /**
   * 挂轮询计时器（幂等）。`afterRejection` 给非用户动作的重挂（进度拍）用：距上次被拒即停
   * 不足 REMOTE_REJECT_REARM_MIN_GAP_MS 时不重挂（Task 11b 评审 F1）。用户动作（onViewed 切换 /
   * 发言 / 首屏）与 hub / 节点上线事件、组变更事件（onGroupChanged）不传——它们是用户明确要看 /
   * 要说，或连接 / 访问关系刚变，立即重挂。
   */
  function armPollingIfHot(sessionId: string, opts: { afterRejection?: boolean } = {}): void {
    if (destroyed || timers.has(sessionId)) return;
    try {
      // 自身协议版本过旧（验收缺陷 D6）：轮询发出去的每个 session.events 都会被拒——不挂
      if (!ownSupportsSessionRpc()) return;
      if (!isHot(sessionId)) return;
      if (opts.afterRejection === true) {
        const last = rejectedAt.get(sessionId);
        if (last !== undefined && ports.now() - last < REMOTE_REJECT_REARM_MIN_GAP_MS) return;
      }
      const binding = ports.getBinding(sessionId);
      if (binding === null || binding.gone || !isLocated(binding)) return;
      const cleanup = ports.setTimer(() => {
        tick(sessionId);
      }, REMOTE_POLL_MS);
      timers.set(sessionId, cleanup);
    } catch (err) {
      warnLog('挂轮询失败（忽略）', { sessionId, error: errorSummary(err) });
    }
  }

  function fireSync(sessionId: string): void {
    void syncForward(sessionId).then(
      () => {
        if (destroyed) return;
        try {
          if (!isHot(sessionId)) stopPolling(sessionId);
        } catch (err) {
          warnLog('热状态判断失败（忽略）', {
            sessionId,
            error: errorSummary(err),
          });
        }
      },
      (err: unknown) => {
        if (!destroyed) {
          logFailureOnce(sessionId, 'sync_rejected', '同步轮异常', {
            error: errorSummary(err),
          });
        }
      },
    );
  }

  function tick(sessionId: string): void {
    if (destroyed) return;
    try {
      if (!isHot(sessionId)) {
        stopPolling(sessionId);
        return;
      }
      // 上一轮未完成 → 跳过这一次
      if (syncing.has(sessionId)) return;
      fireSync(sessionId);
    } catch (err) {
      // 计时器回调 / 同步入口不得把端口异常抛到事件循环（本仓没有 uncaughtException 处理器）；
      // 持续抛错按桶去重，不每 500ms 刷一条 warn
      logFailureOnce(sessionId, 'tick_error', '轮询回调异常（忽略）', {
        error: errorSummary(err),
      });
    }
  }

  function onViewed(sessionId: string, viewedFlag: boolean): void {
    if (destroyed) return;
    try {
      if (viewedFlag) {
        const binding = ports.getBinding(sessionId);
        // 绑定行不存在时不记 viewed：绑定稍后才建出来的会话不会自动变热
        if (binding === null) return;
        viewed.add(sessionId);
        if (binding.gone) return;
        if (isLocated(binding)) {
          fireSync(sessionId);
          armPollingIfHot(sessionId);
          return;
        }
        // 未定位 → 打开即定位（验收缺陷 D2）：任务先跑完再打开时里程碑行已在界面 store 里、
        // 不会再拉历史（prepare 的唯一入口），此前这里什么都不做，绑定行永远定位不了。
        // hub / 对端此刻离线则不拉清单——上线事件到达时再补查（onHubOnline / onNodeOnline）
        handleUnlocated(binding);
        return;
      }
      viewed.delete(sessionId);
      if (!isHot(sessionId)) stopPolling(sessionId);
    } catch (err) {
      warnLog('查看状态处理失败（忽略）', {
        sessionId,
        error: errorSummary(err),
      });
    }
  }

  function markSent(sessionId: string): void {
    if (destroyed) return;
    const now = ports.now();
    sentAt.set(sessionId, now);
    lastActivity.set(sessionId, now);
    armPollingIfHot(sessionId);
  }

  async function onProgress(taskId: string, remoteSessionId: string): Promise<void> {
    if (destroyed) return;
    if (remoteSessionId === '') return;
    const sessionId = ports.getTaskSession(taskId);
    if (sessionId === null) return;
    const binding = ports.getBinding(sessionId);
    if (binding === null) return;
    if (binding.remoteSessionId === remoteSessionId) {
      // 对端会话没换。Task 11a 评审 E2（D5 的恢复触发缺口）：被拒即停之后计时器已摘、热状态
      // 还在。hub 的 group.changed 此前只桥给 renderer——对端退组后再入组、用户一直看着时
      // 不触发 onViewed / hub 重连 / 节点上线；步 1 收尾时只有进度拍能把它叫醒，复验残留 D5
      // 起 group.changed 也接到引擎（onGroupChanged）。重挂一次（幂等：计时器还在挂、会话已
      // 不热、绑定 gone 时都是 no-op）；非用户动作，距上次被拒不足最小间隔时不重挂（Task
      // 11b 评审 F1）。对端会话换了的那一拍（下面）是换目标后的首挂，不受间隔限制
      armPollingIfHot(sessionId, { afterRejection: true });
      return;
    }
    if (!isLocated(binding)) {
      ports.updateBinding(sessionId, { remoteSessionId });
    } else {
      // 换了对端会话（打回后的新一轮执行）：从头同步、清掉旧的 gone / 追平标记与上一轮的
      // 去重桶 / 被拒时刻——新对端会话从零同步，旧会话的被拒退避没有理由带过去
      //（整分支终审修复波 S4：此前漏清被拒时刻，换会话后 10 秒内的进度拍被最小间隔挡住）
      ports.updateBinding(sessionId, {
        remoteSessionId,
        lastRemoteSeq: 0,
        gone: false,
        historyExhausted: false,
      });
      lastRoundSeq.delete(sessionId);
      lastFailureCode.delete(sessionId);
      rejectedAt.delete(sessionId);
    }
    armPollingIfHot(sessionId);
  }

  async function locate(sessionId: string): Promise<boolean> {
    if (destroyed) return false;
    // 每会话单飞（验收缺陷 D2）：在途的那次定位被后来者共用——清单只拉一次，成功后的
    // 补挂计时器与同步也只由各自入口按需发起（挂计时器幂等、同步轮不叠加）
    const inFlight = locating.get(sessionId);
    if (inFlight !== undefined) return inFlight;
    const attempt = locateInner(sessionId).finally(() => {
      locating.delete(sessionId);
    });
    locating.set(sessionId, attempt);
    return attempt;
  }

  async function locateInner(sessionId: string): Promise<boolean> {
    if (destroyed) return false;
    const binding = ports.getBinding(sessionId);
    if (binding === null) return false;
    if (isLocated(binding)) return true;
    if (ports.clientState() !== 'online') return false;
    const nodeId = onlineNodeId(binding);
    if (nodeId === null) return false;
    const task = ports.taskOfSession(sessionId);
    if (task === null) return false;

    let rows: PeerSessionRow[];
    try {
      rows = await ports.listPeerSessions({
        nodeId,
        workspaceName: binding.workspaceName,
        groupId: binding.groupId === '' ? null : binding.groupId,
      });
    } catch (err) {
      logFailureOnce(sessionId, 'list_peer_sessions', '拉取对端会话清单失败', {
        nodeId,
        error: errorSummary(err),
      });
      return false;
    }
    if (destroyed) return false;

    // 期间已被进度拍等途径定位 → 直接用
    const current = ports.getBinding(sessionId);
    if (current !== null && isLocated(current)) return true;

    let candidates: PeerSessionRow[];
    if (task.delegationId !== null) {
      // 已知委派 id：只认精确匹配。对端清单里没有就是没有（被婉拒的委派在 B 上没有会话）——
      // 不按标题兜底：同名任务会跨任务错绑到别的委派的会话上（验收缺陷 D4）
      candidates = rows.filter((row) => row.delegationId === task.delegationId);
    } else {
      // 没有委派 id（手工委派）才按标题兜底，且恰好一个候选才成立——同名的有多条分不出是哪条
      const byTitle = task.title !== '' ? rows.filter((row) => row.title === task.title) : [];
      candidates = byTitle.length === 1 ? byTitle : [];
    }
    if (candidates.length === 0) {
      // 无候选：记一条 info（清单行数、是否已知委派 id、对端节点 id）——未定位绑定是 D1 / D2 /
      // 平行草稿那类问题唯一的现场；debug 在生产日志里落不进 main.log（logger 的 file transport
      // 与 production console 恒 info）。按会话去重（桶 locate_no_match，与 logFailureOnce 同一套
      // 机制）：hub 上线 / 节点上线 / 组变更反复触发的补查只记一条，成功同步一轮或换对端会话
      // 之后能再记。不带标题与正文。
      logOnce(
        sessionId,
        'locate_no_match',
        (message, meta) => logger.info(message, meta),
        'locate_no_match',
        '远端会话定位：对端会话清单里没有匹配的会话',
        { nodeId, rows: rows.length, hasDelegationId: task.delegationId !== null },
      );
      return false;
    }
    let best = candidates[0];
    if (best === undefined) return false;
    for (const row of candidates) {
      if (row.lastSeq > best.lastSeq) best = row;
    }
    ports.updateBinding(sessionId, { remoteSessionId: best.sessionId });
    lastRoundSeq.delete(sessionId);
    armPollingIfHot(sessionId);
    return true;
  }

  async function syncForward(sessionId: string): Promise<number> {
    if (destroyed) return 0;
    if (ports.clientState() !== 'online') return 0;
    // 自身协议版本过旧（验收缺陷 D6）：同步轮直接跳过——发出去的 session.events 必被拒
    if (!ownSupportsSessionRpc()) return 0;
    const initial = ports.getBinding(sessionId);
    if (initial === null || initial.gone) return 0;
    if (!isLocated(initial)) return 0;
    const nodeId = onlineNodeId(initial);
    if (nodeId === null) return 0;
    if (syncing.has(sessionId)) return 0;

    syncing.add(sessionId);
    let roundRef: Promise<number> | null = null;
    const round = runSyncRound(sessionId, initial, nodeId).finally(() => {
      if (roundRef !== null && inflight.get(sessionId) === roundRef) {
        inflight.delete(sessionId);
      }
    });
    roundRef = round;
    inflight.set(sessionId, round);
    return round;
  }

  async function runSyncRound(
    sessionId: string,
    initial: RemoteBindingRow & { remoteSessionId: string },
    nodeId: string,
  ): Promise<number> {
    const remoteSessionId = initial.remoteSessionId;
    // firstSync 是整轮属性：按本轮开始时的 historyExhausted 定下，所有页共用
    const firstSync = !initial.historyExhausted;
    let binding: RemoteBindingRow = initial;
    let afterSeq = initial.lastRemoteSeq;
    let roundMax = 0;
    let aborted = false;
    let pageSucceeded = false;
    let roundFailed = false;
    const touched: string[] = [];
    const touchedSeen = new Set<string>();

    try {
      while (true) {
        if (destroyed) {
          aborted = true;
          break;
        }
        const request: SessionEventsReq = {
          targetNodeId: nodeId,
          sessionId: remoteSessionId,
          afterSeq,
          limit: REMOTE_EVENTS_LIMIT,
        };
        if (binding.groupId !== '') request.groupId = binding.groupId;

        // 往返中点测对端时钟偏移（时钟偏移校正）：t0 在请求前、t1 在应答成功且绑定核对
        // 通过后——只包住 hubRequest 这一次调用，不含解析与复制的时间
        const t0 = ports.now();
        let raw: unknown;
        try {
          raw = await ports.hubRequest(SESSION_RPC.events, request, SESSION_EVENTS_RPC_TIMEOUT_MS);
        } catch (err) {
          if (destroyed) {
            aborted = true;
            break;
          }
          roundFailed = true;
          // 在途轮次核对绑定身份：对端会话换了 / 绑定行没了 → 中止本轮，不写当前绑定
          const current = ports.getBinding(sessionId);
          if (current === null || current.remoteSessionId !== remoteSessionId) {
            break;
          }
          if (err instanceof RpcRemoteError && err.code === 'not_found') {
            ports.updateBinding(sessionId, { gone: true });
            // 只摘计时器、不动热状态：打回后换会话时「发过消息」的热会话要能重挂
            detachTimer(sessionId);
            logFailureOnce(sessionId, 'not_found', '对端会话不存在（not_found），标记 gone', {
              nodeId,
              remoteSessionId,
            });
          } else if (err instanceof RpcRemoteError && EVENTS_REJECTED_STOP_CODES.has(err.code)) {
            // 被拒即停（验收缺陷 D5；Task 11a 评审 E3 扩到版本门的三个码）：hub 的授权锚不再
            // 放行，或 hub / 对端协议过旧、这次请求在升级之前必被拒——每 500ms 重发只会让 hub
            // 每次记一条 warn。只摘计时器、不动热状态与绑定：直到下一次 onViewed(true) /
            // hub 重连 / 节点上线 / 组变更（onGroupChanged）/ 发言成功 / 进度拍才恢复
            detachTimer(sessionId);
            rejectedAt.set(sessionId, ports.now());
            logFailureOnce(
              sessionId,
              err.code,
              err.code === 'forbidden'
                ? '拉取事件被拒（forbidden），已暂停轮询直到再次查看 / 重连 / 节点上线 / 组变更 / 满 10 秒的进度拍'
                : `拉取事件被拒（${err.code}：hub 或对端协议过旧），已暂停轮询直到再次查看 / 重连 / 节点上线 / 组变更 / 满 10 秒的进度拍`,
              { nodeId, remoteSessionId },
            );
          } else {
            const summary = errorSummary(err);
            const isRpc = err instanceof RpcRemoteError;
            const code = isRpc ? err.code : 'error';
            logFailureOnce(
              sessionId,
              code,
              '拉取事件失败',
              { nodeId, remoteSessionId, afterSeq, error: summary },
              isRpc ? code : `error:${summary}`,
            );
          }
          break;
        }
        if (destroyed) {
          aborted = true;
          break;
        }
        const currentAfterAck = ports.getBinding(sessionId);
        if (currentAfterAck === null || currentAfterAck.remoteSessionId !== remoteSessionId) {
          roundFailed = true;
          break;
        }
        const t1 = ports.now();

        const parsed = parseSessionEventsResponse(raw);
        if (!parsed.ok) {
          roundFailed = true;
          logFailureOnce(sessionId, parsed.code, 'session.events 应答不成形（序号不推进）', {
            nodeId,
            remoteSessionId,
            afterSeq,
            error: parsed.message,
          });
          break;
        }
        const page = parsed.page;
        // 对端时钟偏移（毫秒，对端快为正）：对端装配完这一页的时钟与本机往返中点之差；
        // 旧子节点不带 peerNow → undefined，复制器按无偏移的旧规则走
        const peerOffsetMs =
          page.peerNow === undefined ? undefined : page.peerNow - Math.round((t0 + t1) / 2);

        let replicated: { maxSeq: number; touchedMessageIds: string[] };
        try {
          replicated = ports.replicate(binding, page, { firstSync, peerOffsetMs });
        } catch (err) {
          roundFailed = true;
          logFailureOnce(sessionId, 'replicate_failed', '复制一页失败（序号不推进）', {
            nodeId,
            remoteSessionId,
            afterSeq,
            error: errorSummary(err),
          });
          break;
        }

        // 不信任过小的 pageMaxSeq：游标取报告值与复制器口径（页内全部事件的最大 seq）的较大者
        const pageMaxSeq = Math.max(page.pageMaxSeq, replicated.maxSeq);
        const progressed = pageMaxSeq > afterSeq;
        for (const id of replicated.touchedMessageIds) {
          if (!touchedSeen.has(id)) {
            touchedSeen.add(id);
            touched.push(id);
          }
        }
        if (progressed && pageMaxSeq > roundMax) roundMax = pageMaxSeq;

        const agentsJson = JSON.stringify(page.agents);
        const patch: RemoteBindingPatch = {};
        if (progressed) patch.lastRemoteSeq = pageMaxSeq;
        if (agentsJson !== binding.agentsJson) patch.agentsJson = agentsJson;
        if (!page.hasMore && firstSync && !binding.historyExhausted) {
          patch.historyExhausted = true;
        }
        if (Object.keys(patch).length > 0) {
          ports.updateBinding(sessionId, patch);
          binding = {
            ...binding,
            ...(patch.lastRemoteSeq !== undefined
              ? { lastRemoteSeq: patch.lastRemoteSeq }
              : {}),
            ...(patch.agentsJson !== undefined ? { agentsJson: patch.agentsJson } : {}),
            ...(patch.historyExhausted !== undefined
              ? { historyExhausted: patch.historyExhausted }
              : {}),
          };
        }
        // 成功落库一页：记下来，整轮 afterRound 也没抛之后才清失败去重桶
        //（afterRound 抛错时不能提前清，否则每轮都会重记同一条 after_round）
        pageSucceeded = true;
        if (progressed) afterSeq = pageMaxSeq;

        // hasMore:false → 追平；pageMaxSeq 不推进（含线上页为空）→ 无进展保护，停
        if (!page.hasMore || !progressed) break;
      }
    } finally {
      syncing.delete(sessionId);
      if (!destroyed && !aborted) {
        try {
          ports.afterRound(sessionId, touched);
          // 整轮全部成功（落过一页、本轮没有过失败、afterRound 也没抛）才清失败去重桶：
          // 失败 → 恢复 → 同类失败仍会再记；同轮「页 1 成功、页 2 失败」不提前清。
          // 被拒时刻一并清掉（Task 11b 评审 F1）：之后的进度拍照常重挂，不必再等最小间隔
          if (pageSucceeded && !roundFailed) {
            lastFailureCode.delete(sessionId);
            rejectedAt.delete(sessionId);
          }
        } catch (err) {
          logFailureOnce(sessionId, 'after_round', 'afterRound 抛错（忽略）', {
            nodeId,
            error: errorSummary(err),
          });
        }
      }
    }

    if (destroyed || aborted) return 0;
    if (roundMax > 0) {
      const previousRoundMax = lastRoundSeq.get(sessionId) ?? 0;
      if (roundMax > previousRoundMax) lastActivity.set(sessionId, ports.now());
      if (roundMax > previousRoundMax) lastRoundSeq.set(sessionId, roundMax);
    }
    return roundMax;
  }

  function waitWithTimeout<T>(promise: Promise<T>): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve, reject) => {
      let settled = false;
      let cleanup: (() => void) | null = null;
      const onDestroy = (): void => finish(undefined);
      const finish = (value: T | undefined): void => {
        if (settled) return;
        settled = true;
        prepareWaiters.delete(onDestroy);
        if (cleanup !== null) cleanup();
        resolve(value);
      };
      const fail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        prepareWaiters.delete(onDestroy);
        if (cleanup !== null) cleanup();
        reject(err);
      };
      prepareWaiters.add(onDestroy);
      const timerCleanup = ports.setTimer(() => finish(undefined), REMOTE_PREPARE_TIMEOUT_MS);
      cleanup = timerCleanup;
      if (settled) timerCleanup();
      promise.then(
        (value) => finish(value),
        (err: unknown) => fail(err),
      );
    });
  }

  async function prepareInner(sessionId: string): Promise<void> {
    let binding = ports.getBinding(sessionId);
    if (binding === null || binding.gone) return;
    if (ports.clientState() !== 'online') return;
    if (onlineNodeId(binding) === null) return;

    if (!isLocated(binding)) {
      const ok = await locate(sessionId);
      if (!ok || destroyed) return;
      binding = ports.getBinding(sessionId);
      if (binding === null || binding.gone) return;
      if (ports.clientState() !== 'online') return;
      if (onlineNodeId(binding) === null) return;
      if (!isLocated(binding)) return;
    }

    if (binding.historyExhausted) {
      // 已追平过：发起一次同步不等待
      fireSync(sessionId);
      return;
    }
    // 首轮未追平：等已在途的那一轮（或发起一轮），超时返回但不中止底层那一轮
    const existing = inflight.get(sessionId);
    if (existing !== undefined) {
      await existing;
      if (destroyed) return;
      const afterWait = ports.getBinding(sessionId);
      if (afterWait === null || afterWait.gone) return;
      if (ports.clientState() !== 'online') return;
      if (onlineNodeId(afterWait) === null) return;
      if (!isLocated(afterWait)) return;
      if (!afterWait.historyExhausted && !inflight.has(sessionId)) {
        await syncForward(sessionId);
      }
      return;
    }
    await syncForward(sessionId);
  }

  async function prepare(sessionId: string): Promise<void> {
    if (destroyed) return;
    try {
      // 3 秒上限盖住整个首屏准备（含 locate）
      await waitWithTimeout(prepareInner(sessionId));
    } catch (err) {
      logFailureOnce(sessionId, 'prepare_rejected', '首屏准备失败（忽略）', {
        error: errorSummary(err),
      });
    }
  }

  async function precheckControl(sessionId: string): Promise<ControlTarget> {
    // 自身协议版本预检（验收缺陷 D6）排最前：本机可知的定论、不花往返——版本过旧时
    // session.* 发出去必被拒，不必先白跑一次定位
    if (!ownSupportsSessionRpc()) {
      throw new Error(remoteOwnVersionTooOldText());
    }
    let binding = ports.getBinding(sessionId);
    if (binding === null) {
      throw new Error(REMOTE_SESSION_ERROR_TEXT.notReady);
    }
    if (!isLocated(binding)) {
      // 未定位 → 先定位一次（验收缺陷 D2；受 prepare 同款 3 秒上限）。离线时定位必然失败，
      // 先给离线文案（比「还没定位」更说明问题），也不白挂一次 3 秒上限
      if (ports.clientState() !== 'online' || onlineNodeId(binding) === null) {
        throw new Error(REMOTE_SESSION_ERROR_TEXT.offline);
      }
      try {
        await waitWithTimeout(locate(sessionId));
      } catch (err) {
        // 定位的 rejection 不外溢（Task 11a 评审 E1）：locateInner 写绑定的 updateBinding 在
        // 它自己的 try 之外——对端会话 id 撞 UNIQUE（session_remote_bindings.remote_session_id）
        // 时，原始报错此前原样穿到 send / stop、落在输入框上方。人话回 notReady，原始报错
        // 只进日志；3 秒上限计时器由 waitWithTimeout 的失败出口摘掉。
        // 桶与自动补查分开（Task 11b 评审 F3）：未定位的绑定跑不成完整同步轮、桶不会被清，
        // 共用的话自动补查失败过一次之后、这里的失败就不留日志
        logFailureOnce(
          sessionId,
          'locate_failed',
          '远端会话定位失败（发言 / 停止前的补查）',
          {
            nodeId: binding.nodeId,
            error: errorSummary(err),
          },
          'locate_failed:precheck',
        );
        throw new Error(REMOTE_SESSION_ERROR_TEXT.notReady);
      }
      if (destroyed) {
        throw new Error(REMOTE_SESSION_ERROR_TEXT.notReady);
      }
      binding = ports.getBinding(sessionId);
      if (binding === null || !isLocated(binding)) {
        throw new Error(REMOTE_SESSION_ERROR_TEXT.notReady);
      }
    }
    if (ports.clientState() !== 'online') {
      throw new Error(REMOTE_SESSION_ERROR_TEXT.offline);
    }
    const nodeId = onlineNodeId(binding);
    if (nodeId === null) {
      throw new Error(REMOTE_SESSION_ERROR_TEXT.offline);
    }
    if (binding.gone) {
      throw new Error(REMOTE_SESSION_ERROR_TEXT.gone);
    }
    if (!protocolSupports(ports.hubProtoVer() ?? '', SESSION_RPC_REQUIRED_MINOR)) {
      throw new Error(REMOTE_SESSION_ERROR_TEXT.oldVersion);
    }
    if (binding.groupId !== '') {
      const peerVer = await ports.peerProtoVer(nodeId);
      if (peerVer !== null && !protocolSupports(peerVer, SESSION_RPC_REQUIRED_MINOR)) {
        throw new Error(REMOTE_SESSION_ERROR_TEXT.oldVersion);
      }
    }
    // await peerProtoVer 是一次组清单往返：期间打回换会话 / 换节点恰好落进来时，
    // 不能把消息发到旧对端——重读绑定行，对不上就按未就绪拒掉
    const current = ports.getBinding(sessionId);
    if (
      current === null ||
      !isLocated(current) ||
      current.remoteSessionId !== binding.remoteSessionId ||
      current.nodeId !== nodeId
    ) {
      throw new Error(REMOTE_SESSION_ERROR_TEXT.notReady);
    }
    return { binding, nodeId, remoteSessionId: binding.remoteSessionId };
  }

  async function send(
    sessionId: string,
    body: string,
  ): Promise<{ mode?: 'turn' | 'steer' }> {
    const target = await precheckControl(sessionId);
    const clientMessageId = randomUUID();
    const request: SessionSendReq = {
      targetNodeId: target.nodeId,
      sessionId: target.remoteSessionId,
      body,
      clientMessageId,
    };
    if (target.binding.groupId !== '') request.groupId = target.binding.groupId;
    const raw = await ports.hubRequest(SESSION_RPC.send, request, SESSION_CONTROL_RPC_TIMEOUT_MS);
    const parsed = parseSessionSendResponse(raw);
    if (!parsed.ok) throw new Error(parsed.message);
    // 先 RPC 后落本地行；并发的同步可能已把这条消息的头复制过来（id = clientMessageId）——
    // 已存在就不再插入、不重复推送
    if (ports.getMessage(clientMessageId) === null) {
      const row = ports.insertOwnMessage({
        sessionId,
        id: clientMessageId,
        body,
      });
      ports.pushMessageRow(row);
      ports.touchSession(sessionId);
      ports.applyTitle(sessionId, body);
    }
    markSent(sessionId);
    return parsed.mode !== undefined ? { mode: parsed.mode } : {};
  }

  async function stop(sessionId: string): Promise<void> {
    const target = await precheckControl(sessionId);
    const request: SessionStopReq = {
      targetNodeId: target.nodeId,
      sessionId: target.remoteSessionId,
    };
    if (target.binding.groupId !== '') request.groupId = target.binding.groupId;
    const raw = await ports.hubRequest(SESSION_RPC.stop, request, SESSION_CONTROL_RPC_TIMEOUT_MS);
    if (!stopResponseAccepted(raw)) throw new Error('session.stop 应答不成形');
  }

  function handleUnlocated(binding: RemoteBindingRow): void {
    const sessionId = binding.sessionId;
    if (onlineNodeId(binding) === null) return;
    void locate(sessionId).then(
      (ok) => {
        if (destroyed || !ok) return;
        armPollingIfHot(sessionId);
        if (viewed.has(sessionId)) fireSync(sessionId);
      },
      (err: unknown) => {
        if (destroyed) return;
        logFailureOnce(sessionId, 'locate_failed', '远端会话定位失败（自动补查）', {
          nodeId: binding.nodeId,
          error: errorSummary(err),
        });
      },
    );
  }

  function onHubOnline(): void {
    if (destroyed) return;
    for (const binding of ports.listBindings()) {
      if (!isLocated(binding)) {
        handleUnlocated(binding);
        continue;
      }
      if (viewed.has(binding.sessionId)) {
        armPollingIfHot(binding.sessionId);
        fireSync(binding.sessionId);
      }
    }
  }

  function onNodeOnline(nodeId: string): void {
    if (destroyed) return;
    for (const binding of ports.listBindings()) {
      if (binding.nodeId !== nodeId) continue;
      if (!isLocated(binding)) {
        handleUnlocated(binding);
        continue;
      }
      if (viewed.has(binding.sessionId)) {
        armPollingIfHot(binding.sessionId);
        fireSync(binding.sessionId);
      }
    }
  }

  function onGroupChanged(groupId?: string): void {
    if (destroyed) return;
    for (const binding of ports.listBindings()) {
      // 按组过滤（整分支终审修复波 S5）：事件带组 id 时只处理该组的绑定
      if (groupId !== undefined && binding.groupId !== groupId) continue;
      if (binding.gone) continue;
      if (!isLocated(binding)) {
        // 对端清单里可能已经有会话了（组变更前的执行会话）：补查一次，绑上后按热状态同步
        handleUnlocated(binding);
        continue;
      }
      if (rejectedAt.has(binding.sessionId)) {
        // 被拒退避中：清掉被拒时刻（其后 10 秒内的进度拍照常重挂）并立即重挂——不传
        // afterRejection（那是给非用户动作的进度拍的间隔，组变更与 hub / 节点上线同口径）。
        // 被拒时刻要到一轮同步全部成功才清（本入口也清）：再次查看 / 上线事件已经重挂、同步
        // 还没成功的那段时间里它还在——这种绑定也会走到这里，重挂由 armPollingIfHot 按
        // 「计时器在挂」幂等掉（不重复挂）；不热的绑定它自己也判掉
        rejectedAt.delete(binding.sessionId);
        armPollingIfHot(binding.sessionId);
      }
    }
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    for (const cleanup of timers.values()) cleanup();
    timers.clear();
    for (const stop of [...prepareWaiters]) stop();
    prepareWaiters.clear();
    viewed.clear();
    syncing.clear();
    sentAt.clear();
    lastActivity.clear();
    lastRoundSeq.clear();
    inflight.clear();
    locating.clear();
    lastFailureCode.clear();
    rejectedAt.clear();
  }

  return {
    onViewed,
    onHubOnline,
    onNodeOnline,
    onGroupChanged,
    onProgress,
    locate,
    syncForward,
    prepare,
    send,
    stop,
    markSent,
    destroy,
  };
}
