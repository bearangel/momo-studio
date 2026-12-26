// electron/src/main/hub/remote-session-engine.ts
//
// 远端会话引擎（远端会话 · 步 1，设计 2026-12-25 附录 B3）——纯逻辑、端口注入：
// 定位（进度拍 / 对端会话清单补查）、一轮向前同步（循环拉 session.events 页直到
// hasMore:false）、热时的轮询计时器与首屏 prepare。
// 不 import electron / storage / agent / im / hub/index 的运行期模块（类型可用 import type）；
// 所有读写经 RemoteSessionEnginePorts。日志只记会话 id、节点 id、序号与错误摘要，不记正文。
import type {
  RemoteBindingPatch,
  RemoteBindingRow,
} from '../storage/sessions/remote-bindings';
import { RpcRemoteError } from './client';
import {
  SESSION_EVENTS_PAGE_MAX,
  SESSION_RPC,
  parseSessionEventsResponse,
  type SessionEventsReq,
  type SessionEventsRes,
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
  hubRequest(method: string, payload: unknown): Promise<unknown>; // 生产 = hub/index.ts 的 hubRequest
  getBinding(sessionId: string): RemoteBindingRow | null;
  listBindings(): RemoteBindingRow[];
  updateBinding(sessionId: string, patch: RemoteBindingPatch): void;
  getTaskSession(taskId: string): string | null; // 任务的 execution_session_id（无 → null）
  taskOfSession(sessionId: string): { delegationId: string | null; title: string } | null;
  listPeerSessions(input: {
    nodeId: string;
    workspaceName: string;
    groupId: string | null;
  }): Promise<PeerSessionRow[]>;
  replicate(
    binding: RemoteBindingRow,
    page: SessionEventsRes,
    opts: { firstSync: boolean },
  ): { maxSeq: number; touchedMessageIds: string[] };
  afterRound(sessionId: string, touchedMessageIds: readonly string[]): void;
  hasStreamingRows(sessionId: string): boolean;
  nodeOnline(nodeId: string): boolean;
  now(): number;
  setTimer(fn: () => void, ms: number): () => void; // 测试注入；生产 = setInterval(...).unref() 的清理函数
}

export interface RemoteSessionEngine {
  onViewed(sessionId: string, viewed: boolean): void;
  onHubOnline(): void;
  onNodeOnline(nodeId: string): void;
  /** 进度拍带来的对端会话 id：绑到任务的执行会话上（换了对端会话则从头同步） */
  onProgress(taskId: string, remoteSessionId: string): Promise<void>;
  /** 未定位的绑定行：到对端的会话清单里按 delegationId / 标题找；返回是否绑上 */
  locate(sessionId: string): Promise<boolean>;
  /** 一轮向前同步（从 last_remote_seq 拉到 hasMore:false）；返回本轮落库的最大 seq。离线 / 未定位 / gone / 失败 → 0 */
  syncForward(sessionId: string): Promise<number>;
  /** 首页 / 首同步：定位 + 必要时同步一轮；上限 3 秒返回 */
  prepare(sessionId: string): Promise<void>;
  markSent(sessionId: string): void; // 发送成功后调用：保持轮询
  destroy(): void;
}

export const REMOTE_EVENTS_LIMIT = SESSION_EVENTS_PAGE_MAX;
export const REMOTE_POLL_MS = 500;
export const REMOTE_PREPARE_TIMEOUT_MS = 3000;
export const REMOTE_SENT_HOT_MS = 120_000;

function errorSummary(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function warnLog(message: string, meta: Record<string, unknown>): void {
  // 纯逻辑层不引 logger（其依赖 electron-log / paths）；用 console.warn 记结构化元信息。
  console.warn(`[remote-session-engine] ${message}`, meta);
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
  let destroyed = false;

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

  function stopPolling(sessionId: string): void {
    const cleanup = timers.get(sessionId);
    if (cleanup !== undefined) {
      timers.delete(sessionId);
      cleanup();
    }
    sentAt.delete(sessionId);
    lastActivity.delete(sessionId);
    lastRoundSeq.delete(sessionId);
  }

  function armPollingIfHot(sessionId: string): void {
    if (destroyed || timers.has(sessionId)) return;
    if (!isHot(sessionId)) return;
    const binding = ports.getBinding(sessionId);
    if (binding === null || binding.gone || !isLocated(binding)) return;
    const cleanup = ports.setTimer(() => {
      tick(sessionId);
    }, REMOTE_POLL_MS);
    timers.set(sessionId, cleanup);
  }

  function fireSync(sessionId: string): void {
    void syncForward(sessionId).then(
      () => {
        if (destroyed) return;
        if (!isHot(sessionId)) stopPolling(sessionId);
      },
      (err: unknown) => {
        if (!destroyed) {
          warnLog('同步轮异常', { sessionId, error: errorSummary(err) });
        }
      },
    );
  }

  function tick(sessionId: string): void {
    if (destroyed) return;
    if (!isHot(sessionId)) {
      stopPolling(sessionId);
      return;
    }
    // 上一轮未完成 → 跳过这一次
    if (syncing.has(sessionId)) return;
    fireSync(sessionId);
  }

  function onViewed(sessionId: string, viewedFlag: boolean): void {
    if (destroyed) return;
    if (viewedFlag) {
      const binding = ports.getBinding(sessionId);
      if (binding === null) return;
      viewed.add(sessionId);
      if (!binding.gone && isLocated(binding)) {
        fireSync(sessionId);
        armPollingIfHot(sessionId);
      }
      return;
    }
    viewed.delete(sessionId);
    if (!isHot(sessionId)) stopPolling(sessionId);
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
    if (binding.remoteSessionId === remoteSessionId) return;
    if (!isLocated(binding)) {
      ports.updateBinding(sessionId, { remoteSessionId });
    } else {
      // 换了对端会话（打回后的新一轮执行）：从头同步、清掉旧的 gone / 追平标记
      ports.updateBinding(sessionId, {
        remoteSessionId,
        lastRemoteSeq: 0,
        gone: false,
        historyExhausted: false,
      });
      lastRoundSeq.delete(sessionId);
    }
    armPollingIfHot(sessionId);
  }

  async function locate(sessionId: string): Promise<boolean> {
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
      warnLog('拉取对端会话清单失败', {
        sessionId,
        nodeId,
        error: errorSummary(err),
      });
      return false;
    }
    if (destroyed) return false;

    // 期间已被进度拍等途径定位 → 直接用
    const current = ports.getBinding(sessionId);
    if (current !== null && isLocated(current)) return true;

    let candidates =
      task.delegationId !== null
        ? rows.filter((row) => row.delegationId === task.delegationId)
        : [];
    if (candidates.length === 0) {
      candidates = rows.filter((row) => row.title === task.title);
    }
    if (candidates.length === 0) return false;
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
    const initial = ports.getBinding(sessionId);
    if (initial === null || initial.gone) return 0;
    if (!isLocated(initial)) return 0;
    const nodeId = onlineNodeId(initial);
    if (nodeId === null) return 0;
    if (syncing.has(sessionId)) return 0;

    syncing.add(sessionId);
    const remoteSessionId = initial.remoteSessionId;
    // firstSync 是整轮属性：按本轮开始时的 historyExhausted 定下，所有页共用
    const firstSync = !initial.historyExhausted;
    let binding: RemoteBindingRow = initial;
    let afterSeq = initial.lastRemoteSeq;
    let roundMax = 0;
    let aborted = false;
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

        let raw: unknown;
        try {
          raw = await ports.hubRequest(SESSION_RPC.events, request);
        } catch (err) {
          if (err instanceof RpcRemoteError && err.code === 'not_found') {
            if (!destroyed) ports.updateBinding(sessionId, { gone: true });
            warnLog('对端会话不存在（not_found），标记 gone', {
              sessionId,
              nodeId,
              remoteSessionId,
            });
          } else {
            warnLog('拉取事件失败', {
              sessionId,
              nodeId,
              remoteSessionId,
              afterSeq,
              code: err instanceof RpcRemoteError ? err.code : 'error',
              error: errorSummary(err),
            });
          }
          break;
        }
        if (destroyed) {
          aborted = true;
          break;
        }

        const parsed = parseSessionEventsResponse(raw);
        if (!parsed.ok) {
          warnLog('session.events 应答不成形（序号不推进）', {
            sessionId,
            nodeId,
            remoteSessionId,
            afterSeq,
            code: parsed.code,
            error: parsed.message,
          });
          break;
        }
        const page = parsed.page;

        let replicated: { maxSeq: number; touchedMessageIds: string[] };
        try {
          replicated = ports.replicate(binding, page, { firstSync });
        } catch (err) {
          warnLog('复制一页失败（序号不推进）', {
            sessionId,
            nodeId,
            remoteSessionId,
            afterSeq,
            error: errorSummary(err),
          });
          break;
        }

        const pageSeq = replicated.maxSeq > 0 ? replicated.maxSeq : afterSeq;
        for (const id of replicated.touchedMessageIds) {
          if (!touchedSeen.has(id)) {
            touchedSeen.add(id);
            touched.push(id);
          }
        }
        if (replicated.maxSeq > roundMax) roundMax = replicated.maxSeq;

        const agentsJson = JSON.stringify(page.agents);
        const patch: RemoteBindingPatch = { lastRemoteSeq: pageSeq };
        if (agentsJson !== binding.agentsJson) patch.agentsJson = agentsJson;
        if (!page.hasMore && firstSync) patch.historyExhausted = true;
        ports.updateBinding(sessionId, patch);

        binding = {
          ...binding,
          lastRemoteSeq: pageSeq,
          ...(patch.agentsJson !== undefined ? { agentsJson: patch.agentsJson } : {}),
          ...(patch.historyExhausted !== undefined
            ? { historyExhausted: patch.historyExhausted }
            : {}),
        };
        afterSeq = pageSeq;

        // hasMore:true 但空页 → 本轮到此为止（防死循环）；hasMore:false → 追平
        if (!page.hasMore || page.events.length === 0) break;
      }
    } finally {
      syncing.delete(sessionId);
      if (!destroyed && !aborted) {
        try {
          ports.afterRound(sessionId, touched);
        } catch (err) {
          warnLog('afterRound 抛错（忽略）', {
            sessionId,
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
    return new Promise<T | undefined>((resolve) => {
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
      prepareWaiters.add(onDestroy);
      const timerCleanup = ports.setTimer(() => finish(undefined), REMOTE_PREPARE_TIMEOUT_MS);
      cleanup = timerCleanup;
      if (settled) timerCleanup();
      promise.then(
        (value) => finish(value),
        () => finish(undefined),
      );
    });
  }

  async function prepare(sessionId: string): Promise<void> {
    if (destroyed) return;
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
    // 首轮未追平：等本轮收尾，最多 3 秒；超时返回但不中止底层那一轮
    await waitWithTimeout(syncForward(sessionId));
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
      () => {},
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
  }

  return {
    onViewed,
    onHubOnline,
    onNodeOnline,
    onProgress,
    locate,
    syncForward,
    prepare,
    markSent,
    destroy,
  };
}
