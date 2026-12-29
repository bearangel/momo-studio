// electron/src/main/hub/remote-session-engine-ports.ts
//
// 远端会话引擎的生产端口（远端会话 · 步 1 任务 8b，设计 2026-12-25 附录 B3）：
// 把引擎的注入端口接到真库仓库函数、镜像专用的事件缓冲与镜像推送。
//
// 边界纪律：
//   - 不 import hub/index（hub 层能力由 hub/index.ts 在装配点传入，避免静态导入环）
//   - 不 import electron（主进程专属 API 经 electron-access 惰性取用并处理不可用降级）
//   - 镜像事件只走本模块的镜像专用缓冲，不用生产 getEventBuffer()——生产缓冲的
//     onFlush 会跑写拦截检测（inspectEventBatch），镜像来的工具结果会在主节点误弹授权卡；
//     镜像缓冲的 onFlush 只把已落盘的事件行推给 renderer。
import { loadElectronApis } from '../electron-access';
import { logger } from '../logger';
import { MessageEventBuffer } from '../storage/messages/event-buffer';
import { projectEventsForWire } from '../storage/messages/event-projection';
import { lastRemoteSeqOf } from '../storage/messages/events-repo';
import {
  getMessage,
  hasStreamingRows,
  hasSystemRowEndingWith,
  insertMessage,
  maxMessageCreatedAt,
  maxReplicatedMessageCreatedAt,
  updateMessageStatus,
  type MessageRow,
} from '../storage/messages/repo';
import {
  getRemoteBinding,
  listRemoteBindings,
  updateRemoteBinding,
} from '../storage/sessions/remote-bindings';
import { getSession, touchSessionLastMessage } from '../storage/sessions/repo';
import {
  executionSessionOfDelegation,
  getTask,
  taskOfSession,
} from '../storage/tasks/repo';
import { applyFirstMessageTitle } from '../im/session-title';
import { memberProtoVerOf } from './dispatch-submit';
import { createGroupClient } from './groups';
import { PROTOCOL_VERSION, VIEW_RPC } from './protocol';
import { replicateEvents } from './remote-session-replicator';
import type { PeerSessionRow, RemoteSessionEnginePorts } from './remote-session-engine';

/**
 * 对端会话清单（view.sessions）的页大小：与 renderer 的 VIEW_PAGE_SIZE 同值
 * （view-server 的 sessions 默认页大小也是 50，上限 100）。
 */
export const PEER_SESSIONS_LIMIT = 50;

/** 镜像事件缓冲落盘失败（flush 返回 false）时的抛错文案（引擎按复制失败处理、游标不推进） */
export const MIRROR_FLUSH_ERROR = '镜像事件缓冲落盘失败，本轮不推进';

/** 推送一条落库读回的消息行（afterRound 与 insertOwnMessage 的发送收尾共用） */
function pushMessageRow(msg: MessageRow): void {
  broadcast('session:message', msg);
}

/** 逐窗口推送（坏窗口只警告、不阻塞其它窗口，也不让推送方抛出） */
function broadcast(channel: string, payload: unknown): void {
  const { BrowserWindow } = loadElectronApis();
  if (!BrowserWindow) return;
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed()) continue;
    try {
      w.webContents.send(channel, payload);
    } catch (err) {
      logger.warn('远端会话推送失败（忽略该窗口）', {
        channel,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

// 镜像专用事件缓冲（模块级单例）：缓冲自己落盘，flush 时把落盘的事件行推给
// renderer（不跑写拦截检测）。取不到 BrowserWindow（测试 / headless）静默跳过。
let mirrorBuffer: MessageEventBuffer | null = null;

function getMirrorBuffer(): MessageEventBuffer {
  if (mirrorBuffer === null) {
    mirrorBuffer = new MessageEventBuffer({
      onFlush: (events) => {
        broadcast('session:message_event_batch', projectEventsForWire(events));
      },
    });
  }
  return mirrorBuffer;
}

/** 测试用：销毁并重置镜像缓冲单例（清 pending 与计时器） */
export function __resetMirrorBufferForTest(): void {
  mirrorBuffer?.destroy();
  mirrorBuffer = null;
}

/** view.sessions 应答 → PeerSessionRow[]（形状不成形抛错，由引擎捕获记日志） */
function mapPeerSessions(raw: unknown): PeerSessionRow[] {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('view.sessions 应答不是对象');
  }
  const list = (raw as { sessions?: unknown }).sessions;
  if (!Array.isArray(list)) {
    throw new Error('view.sessions 应答的 sessions 不是数组');
  }
  const out: PeerSessionRow[] = [];
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const row = item as {
      sessionId?: unknown;
      delegationId?: unknown;
      title?: unknown;
      lastSeq?: unknown;
    };
    if (typeof row.sessionId !== 'string' || row.sessionId === '') continue;
    if (typeof row.title !== 'string') continue;
    if (typeof row.lastSeq !== 'number' || !Number.isFinite(row.lastSeq)) continue;
    out.push({
      sessionId: row.sessionId,
      delegationId: typeof row.delegationId === 'string' ? row.delegationId : null,
      title: row.title,
      lastSeq: row.lastSeq,
    });
  }
  return out;
}

/** hub 层的能力由 hub/index.ts 在装配点传入（本模块不 import hub/index，避免环） */
export function createRemoteSessionEnginePorts(hub: {
  clientState(): string;
  hubRequest(method: string, payload: unknown, timeoutMs?: number): Promise<unknown>;
  nodeOnline(nodeId: string): boolean;
  hubProtoVer(): string | null;
}): RemoteSessionEnginePorts {
  // 组清单客户端（与 hub/dispatch-ports.ts 同形：绑定 hubRequest；不 import hub/index）
  const groupClient = createGroupClient(
    <T>(method: string, payload: unknown): Promise<T> =>
      hub.hubRequest(method, payload) as Promise<T>,
  );
  const listGroups = async () => (await groupClient.list()).groups;
  return {
    clientState: () => hub.clientState(),
    // 第三参（引擎按方法给的请求超时）原样透传；不带时是 undefined，client 用缺省超时
    hubRequest: (method, payload, timeoutMs) => hub.hubRequest(method, payload, timeoutMs),
    getBinding: (sessionId) => getRemoteBinding(sessionId),
    listBindings: () => listRemoteBindings(),
    updateBinding: (sessionId, patch) => updateRemoteBinding(sessionId, patch),
    // 两种 id 口径都认（验收缺陷 D1）：进度拍的 taskId 在 hub 事件里是委派 id（UUID），
    // 不是本地任务 id（T-xxx）——先按本地任务 id 查，查不到再按 tasks.delegation_id 反查
    getTaskSession: (taskId) => {
      const byTaskId = getTask(taskId)?.executionSessionId ?? null;
      if (byTaskId !== null && byTaskId !== '') return byTaskId;
      return executionSessionOfDelegation(taskId);
    },
    taskOfSession: (sessionId) => taskOfSession(sessionId),
    listPeerSessions: async (input) => {
      const payload: Record<string, unknown> = {
        targetNodeId: input.nodeId,
        workspaceName: input.workspaceName,
        limit: PEER_SESSIONS_LIMIT,
      };
      if (input.groupId !== null) payload.groupId = input.groupId;
      const raw = await hub.hubRequest(VIEW_RPC.sessions, payload);
      return mapPeerSessions(raw);
    },
    replicate: (binding, page, opts) => {
      const buffer = getMirrorBuffer();
      // 先冲掉可能的积压（上一批落盘失败的残留）：库里要已反映之前落过的事件，
      // 否则这一页重拉会重复落；冲不掉就不能继续复制（抛错让游标不推进）。
      if (!buffer.flush()) throw new Error(MIRROR_FLUSH_ERROR);
      const result = replicateEvents(binding, page, opts, {
        getMessage,
        insertMessage,
        updateMessageStatus,
        appendEvent: (evt) => buffer.append(evt),
        lastRemoteSeqOf,
        maxMessageCreatedAt,
        maxReplicatedCreatedAt: maxReplicatedMessageCreatedAt,
        hasSystemRowEndingWith,
        workspaceIdOfSession: (sessionId) => getSession(sessionId)?.workspaceId ?? null,
      });
      // 每页落完刷一次：已落盘的事件行即时推给 renderer；落盘失败（false = pending
      // 留在缓冲等重试）必须抛错——引擎按「复制一页失败」处理、last_remote_seq 不推进，
      // 这批事件不会被跳过（重拉同一页幂等重放）。
      if (!buffer.flush()) throw new Error(MIRROR_FLUSH_ERROR);
      return result;
    },
    afterRound: (sessionId, touchedMessageIds) => {
      const seen = new Set<string>();
      for (const id of touchedMessageIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const msg = getMessage(id);
        if (msg !== null) pushMessageRow(msg);
      }
      if (seen.size > 0) touchSessionLastMessage(sessionId);
    },
    hasStreamingRows: (sessionId) => hasStreamingRows(sessionId),
    nodeOnline: (nodeId) => hub.nodeOnline(nodeId),
    now: () => Date.now(),
    setTimer: (fn, ms) => {
      const timer = setInterval(fn, ms);
      timer.unref();
      return () => clearInterval(timer);
    },
    hubProtoVer: () => hub.hubProtoVer(),
    // 自身协议版本预检（验收缺陷 D6）读的就是协议包的 PROTOCOL_VERSION——pin 未升到 1.15 时
    // session.* 一个都不发（发出去必被 hub 拒）；不写死数字，pin 一升预检自动放行
    ownProtoVer: () => PROTOCOL_VERSION,
    peerProtoVer: async (nodeId) => {
      let groups: Awaited<ReturnType<typeof listGroups>>;
      try {
        groups = await listGroups();
      } catch {
        return null;
      }
      // 每次只问一次组清单；同节点跨多组时取第一个有上报版本的组
      for (const group of groups) {
        if (!group.members.some((m) => m.nodeId === nodeId)) continue;
        try {
          const ver = await memberProtoVerOf(group.groupId, nodeId, {
            listGroups: async () => groups,
          });
          if (ver !== undefined) return ver;
        } catch {
          // 组清单已拿到，单组解析失败不挡其它组
        }
      }
      return null;
    },
    getMessage: (id) => getMessage(id),
    insertOwnMessage: (input) => {
      const session = getSession(input.sessionId);
      if (session === null) throw new Error(`会话不存在: ${input.sessionId}`);
      return insertMessage({
        id: input.id,
        sessionId: input.sessionId,
        sender: 'owner',
        eventType: 'm.room.message',
        body: input.body,
        status: 'done',
        source: 'local',
        workspaceId: session.workspaceId,
      });
    },
    pushMessageRow: (msg) => pushMessageRow(msg),
    touchSession: (sessionId) => touchSessionLastMessage(sessionId),
    applyTitle: (sessionId, body) => applyFirstMessageTitle(sessionId, body),
  };
}
