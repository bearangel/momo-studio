// renderer/src/lib/use-remote-session-hub.ts
//
// 远端会话的 hub 实时快照（远端会话 · 步 1 任务 11，spec 2026-12-25-remote-session-parity
// §7.6 / §9 第 2 项）：输入框远端模式与头部状态胶囊共用的单一数据源。
//
// 为什么不读 useHubStore / hub-group.store：它们只由工作组 / 设置 / 看板视图挂载时
// 初始化（useHubStore.init() 的调用方），会话视图不碰——没开过那些页的运行里
// store 恒空，会把在线对端误判离线（Task 10 评审查出的「生效性 ≠ 可见性」，
// 先例：DelegatedTaskCard 的「不 init 则 hubProtoVer 恒 null」）。本模块挂载时
// 现取快照、自己订阅 hub:stateChanged 与节点上下线推送、窗口聚焦时刷新
// （先例：已下线的旧 store remote-session.view.ts 就是这么拿在线状态的）。
//
// groupList 是 hub WS 往返（主进程默认 10 秒超时）：带 2 秒短超时与失败兜底——
// 失败 / 超时按对端版本未知处理（remoteSendCapable 对未知不拦，交给 RPC 拒绝时
// 主进程原话显示在输入框上方），不挡直发。session.store 的远端发送分支共用
// groupListWithTimeout（同一份短超时语义，不各写一份）。
import { useEffect, useState } from 'react';
import { ipc } from '../ipc/client';
import { peerProtoVerOf, remoteSendCapable } from './remote-session';
import type { HubGroupListResult, SessionRemoteInfo } from '../ipc/types';

/** groupList 快照的短超时（毫秒）：hub WS 往返默认 10 秒，输入框 / 发送不被它挡住 */
export const HUB_GROUP_LIST_TIMEOUT_MS = 2000;

/**
 * groupList 的短超时快照：失败 / 超时 resolve null（= 对端版本未知），不 reject。
 * 与 session.store 的远端发送分支共用（任务 11 前置小项 A）。
 */
export function groupListWithTimeout(): Promise<HubGroupListResult | null> {
  return Promise.race([
    ipc.hub.groupList(),
    new Promise<null>((resolve) => {
      window.setTimeout(() => resolve(null), HUB_GROUP_LIST_TIMEOUT_MS);
    }),
  ]).catch(() => null);
}

/** hook 内部的快照状态 */
interface HubSnapshot {
  /** hub 连接在线（state === 'online'） */
  hubOnline: boolean;
  /** 当前连接协商到的 hub 协议版本；未连接为 null */
  hubProtoVer: string | null;
  /** 主进程权威在线节点集合（getNodes 应答 + 节点上下线推送维护） */
  nodeIds: ReadonlySet<string>;
  /** groupList 快照；null = 失败 / 超时 / 未到达（对端版本未知） */
  groups: HubGroupListResult | null;
}

const IDLE_SNAPSHOT: HubSnapshot = {
  hubOnline: false,
  hubProtoVer: null,
  nodeIds: new Set<string>(),
  groups: null,
};

export interface RemoteSessionHubState {
  /** 对端节点此刻是否在线（hub 连接在线 且 对端在主进程权威在线集合里） */
  online: boolean;
  /** hub 协议版本（steer 降级通道的版本门数据源） */
  hubProtoVer: string | null;
  /** 对端协议版本（组清单里对端成员的 protoVer；未知为 null） */
  peerProtoVer: string | null;
  /** 能否直发（hub 与对端 ≥ 1.15；对端版本未知不拦） */
  sendCapable: boolean;
}

/**
 * 远端会话的 hub 实时快照（任务 11 前置小项 ②）：挂载时现取三份快照
 * （getStatus / getNodes / groupList〔短超时〕），订阅 hub:stateChanged（重连即
 * 重取——presence 事件可能漏）与 hub:nodePresence（节点上下线就地增删在线集合），
 * 窗口聚焦时刷新。`remote` 为 null（本地会话）时不取数、不订阅，恒返回离线 /
 * 不可直发——消费方只应在远端会话上消费返回值。
 */
export function useRemoteSessionHub(remote: SessionRemoteInfo | null | undefined): RemoteSessionHubState {
  const [snapshot, setSnapshot] = useState<HubSnapshot>(IDLE_SNAPSHOT);
  // 订阅重建键：对端节点变化（切换会话 / 绑定补齐）才重建——组 id 变化不影响
  // 订阅面（节点在线集合与连接状态与组无关），不进 deps
  const nodeKey = remote?.nodeId ?? null;

  useEffect(() => {
    if (nodeKey === null) return undefined;
    let cancelled = false;
    const refresh = (): void => {
      void Promise.all([ipc.hub.getStatus(), ipc.hub.getNodes(), groupListWithTimeout()])
        .then(([status, nodes, groups]) => {
          if (cancelled) return;
          setSnapshot({
            hubOnline: status.state === 'online',
            hubProtoVer: status.hubProtoVer,
            nodeIds: new Set(nodes.map((n) => n.nodeId)),
            groups,
          });
        })
        .catch(() => {
          // 快照取数失败（getStatus / getNodes 是本地读，失败即状态不可知）：
          // 按全部离线收敛——输入框出离线占位、状态胶囊「已断开」，不猜在线
          if (cancelled) return;
          setSnapshot((prev) => ({
            ...prev,
            hubOnline: false,
            hubProtoVer: null,
            nodeIds: new Set<string>(),
          }));
        });
    };
    refresh();
    const offState = ipc.hub.onStateChanged((evt) => {
      if (cancelled) return;
      setSnapshot((prev) => ({
        ...prev,
        hubOnline: evt.state === 'online',
        hubProtoVer: evt.hubProtoVer,
      }));
      // 断线重连后节点在线集合可能整批变化——重连即重取快照
      if (evt.state === 'online') refresh();
    });
    const offPresence = ipc.hub.onNodePresence((evt) => {
      if (cancelled) return;
      setSnapshot((prev) => {
        const nodeIds = new Set(prev.nodeIds);
        if (evt.kind === 'online') nodeIds.add(evt.nodeId);
        else nodeIds.delete(evt.nodeId);
        return { ...prev, nodeIds };
      });
    });
    const onFocus = (): void => refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      offState();
      offPresence();
      window.removeEventListener('focus', onFocus);
    };
  }, [nodeKey]);

  // 派生判定（与 session.store 远端分支同一套单源函数，不各写一份）：
  const remoteNodeId = remote?.nodeId ?? null;
  const online = snapshot.hubOnline && remoteNodeId !== null && snapshot.nodeIds.has(remoteNodeId);
  const peerProtoVer = peerProtoVerOf(remote, snapshot.groups?.groups ?? []);
  const sendCapable = remoteSendCapable(snapshot.hubProtoVer, peerProtoVer);
  return { online, hubProtoVer: snapshot.hubProtoVer, peerProtoVer, sendCapable };
}
