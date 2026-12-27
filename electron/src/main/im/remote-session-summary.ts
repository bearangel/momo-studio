// electron/src/main/im/remote-session-summary.ts
//
// 远端会话 · 步 1 任务 6：主节点会话摘要的 remote 投影（spec 2026-12-25-remote-session-parity §7.3）。
// 会话摘要在主节点上带一份远端投影（节点 / 组 / 工作空间 / 状态 / 成员快照），
// 供后续的同步引擎、会话 IPC 远端分支与渲染层消费。
//
// 纪律：im/ 下的叶子——只读绑定仓库，节点名只经注入的 provider（生产装配在
// ipc/index.ts，数据源是 hub/index.ts 的 hubGetPresenceNodes），不 import hub/index。
import { getRemoteBinding, type RemoteBindingRow } from '../storage/sessions/remote-bindings';
import type { SessionRemoteAgent } from '../hub/session-wire';

/** 主节点会话摘要上的远端投影（与 renderer/src/ipc/types.d.ts 的 SessionRemoteInfo 对齐） */
export interface SessionRemoteInfo {
  origin: 'delegation' | 'direct';
  /** 对端组 id（节点直连路由为空串） */
  groupId: string;
  nodeId: string | null;
  nodeName: string | null;
  workspaceName: string;
  /** pending = 还没定位到对端会话；live = 已定位；gone = 对端会话已不存在 */
  state: 'pending' | 'live' | 'gone';
  agents: SessionRemoteAgent[];
}

/** 节点 id → 节点名（找不到 → null）；生产由 ipc/index.ts 注入 */
export type RemoteNodeNameProvider = (nodeId: string) => string | null;

let nodeNameProvider: RemoteNodeNameProvider | null = null;

/** 装配 / 拆卸（测试拆卸传 null）节点名 provider */
export function setRemoteNodeNameProvider(fn: RemoteNodeNameProvider | null): void {
  nodeNameProvider = fn;
}

/**
 * agents_json 解析：空 / 损坏 JSON / 非数组 → []；合法项逐字段还原
 * （session-wire 的 SessionRemoteAgent 四键）。畸形项静默跳过，不影响同数组内的合法项。
 */
function parseAgents(raw: string | null): SessionRemoteAgent[] {
  if (raw === null || raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const agents: SessionRemoteAgent[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue;
    const a = item as Record<string, unknown>;
    if (typeof a.slug !== 'string' || typeof a.name !== 'string' || typeof a.isLeader !== 'boolean') {
      continue;
    }
    agents.push({
      slug: a.slug,
      name: a.name,
      isLeader: a.isLeader,
      modelName: typeof a.modelName === 'string' ? a.modelName : null,
    });
  }
  return agents;
}

/**
 * 绑定行 → 远端投影（纯投影，不做查询）。会话列表批量路径一次取全量绑定行后
 * 逐会话调本函数；单会话路径（remoteInfoOf）也复用它。
 * state 优先级：gone > 有 remoteSessionId（live）> pending（还没定位到对端会话）。
 */
export function remoteInfoFromBinding(row: RemoteBindingRow): SessionRemoteInfo {
  const state: SessionRemoteInfo['state'] = row.gone
    ? 'gone'
    : row.remoteSessionId !== null && row.remoteSessionId !== ''
      ? 'live'
      : 'pending';
  const nodeName =
    row.nodeId !== null && row.nodeId !== '' && nodeNameProvider !== null
      ? (nodeNameProvider(row.nodeId) ?? null)
      : null;
  return {
    origin: row.origin,
    groupId: row.groupId,
    nodeId: row.nodeId,
    nodeName,
    workspaceName: row.workspaceName,
    state,
    agents: parseAgents(row.agentsJson),
  };
}

/**
 * 会话 id → 远端投影；不是远端绑定会话 → null（单会话调用方：toSummary 等）。
 */
export function remoteInfoOf(sessionId: string): SessionRemoteInfo | null {
  const row = getRemoteBinding(sessionId);
  return row === null ? null : remoteInfoFromBinding(row);
}
