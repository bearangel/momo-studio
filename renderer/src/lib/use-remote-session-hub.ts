// renderer/src/lib/use-remote-session-hub.ts
//
// 远端会话的 hub 实时快照（远端会话 · 步 1 任务 11，spec 2026-12-25-remote-session-parity
// §7.6 / §9 第 2 项）：输入框远端模式与头部状态胶囊共用的单一数据源；
// 任务 12 起列表层（RoomList 的「执行中」脉冲判定）经 useHubPresence 复用同一套
// 抓取与订阅机制（无会话语境、不拉 groupList）。
//
// 为什么不读 useHubStore / hub-group.store：它们只由工作组 / 设置 / 看板视图挂载时
// 初始化（useHubStore.init() 的调用方），会话视图不碰——没开过那些页的运行里
// store 恒空，会把在线对端误判离线（Task 10 评审查出的「生效性 ≠ 可见性」，
// 先例：DelegatedTaskCard 的「不 init 则 hubProtoVer 恒 null」）。本模块挂载时
// 现取快照、自己订阅 hub:stateChanged 与节点上下线推送、窗口聚焦时刷新
// （先例：已下线的旧远端视图 store 就是这么拿在线状态的）。
//
// 到达次序（评审 Important 1）：getStatus / getNodes 是本地读、决定 online——
// 先到先应用；groupList 是 hub WS 往返（走 lib/hub-snapshot 的 2 秒短超时），
// 单独到达再合并（peerProtoVer / sendCapable 随之更新）。首份本地快照到达前
// 状态未知（loaded 为假）：状态胶囊不渲染、输入框不按离线禁用——不把「还不知道」
// 渲染成「已断开」。对端切换（nodeKey 变化）同理：快照先重置回未知态，不为新对端沿用
// 旧对端的 loaded 与在线集合（整分支终审修复波 F7）。
//
// 世代号（评审小项 ③）：状态事件（断线 / 重连）使在途 refresh 作废——事件更新
// 之后丢弃更早发出、更晚返回的快照结果（否则断线事件落在一次聚焦刷新的在途
// 窗口里，会把 hubOnline 写回真）。
import { useEffect, useRef, useState } from 'react';
import { ipc } from '../ipc/client';
import { peerProtoVerOf, remoteNodeOnline, remoteSendCapable } from './remote-session';
import { groupListWithTimeout } from './hub-snapshot';
import type { HubGroupListResult, SessionRemoteInfo } from '../ipc/types';

/** hook 内部的快照状态 */
interface HubSnapshot {
  /** 首份本地读快照（getStatus / getNodes）已到达——到达前状态未知 */
  loaded: boolean;
  /** hub 连接在线（state === 'online'） */
  hubOnline: boolean;
  /** 当前连接协商到的 hub 协议版本；未连接为 null */
  hubProtoVer: string | null;
  /** 本机协议版本（hub 状态载荷的 clientProtoVer，进程期常量）；载荷缺字段 / 首读失败 → null */
  clientProtoVer: string | null;
  /** 主进程权威在线节点集合（getNodes 应答 + 节点上下线推送维护） */
  nodeIds: ReadonlySet<string>;
  /** groupList 快照；null = 失败 / 超时 / 未到达（对端版本未知） */
  groups: HubGroupListResult | null;
}

const IDLE_SNAPSHOT: HubSnapshot = {
  loaded: false,
  hubOnline: false,
  hubProtoVer: null,
  clientProtoVer: null,
  nodeIds: new Set<string>(),
  groups: null,
};

/** useHubPresence 的快照键（无会话语境的常量——effect 只随挂载跑一次） */
const HUB_PRESENCE_KEY = '__hub_presence__';

export interface RemoteSessionHubState {
  /** 首份本地快照已到达——到达前状态未知，消费方不渲染离线文案 / 不按离线禁用 */
  loaded: boolean;
  /** 对端节点此刻是否在线（hub 连接在线 且 对端在主进程权威在线集合里） */
  online: boolean;
  /** hub 协议版本（steer 降级通道的版本门数据源） */
  hubProtoVer: string | null;
  /** 本机协议版本（hub 状态载荷的 clientProtoVer；旧主进程缺字段 / 首读失败 → null = 未知） */
  clientProtoVer: string | null;
  /** 对端协议版本（组清单里对端成员的 protoVer；未知为 null） */
  peerProtoVer: string | null;
  /** 能否直发（自身、hub 与对端 ≥ 1.15；自身 / 对端版本未知不拦） */
  sendCapable: boolean;
}

/**
 * hub 侧实时快照（内部共享体）：挂载时现取快照（getStatus / getNodes 先到先应用，
 * groupList 短超时单独合并），订阅 hub:stateChanged（重连即重取——presence 事件可能漏；
 * 断线使在途刷新作废）与 hub:nodePresence（节点上下线就地增删在线集合），窗口聚焦时刷新。
 * nodeKey 为 null 时不取数、不订阅（本地会话消费方的既有契约，useRemoteSessionHub 的
 * 本地会话用例锁住）——useHubPresence 传常量键走「无会话语境」的常驻快照。
 * nodeKey 变化时先把快照重置回 IDLE_SNAPSHOT（未知态），再为新对端现取——旧对端的
 * loaded / 在线集合不沿用到新对端（整分支终审修复波 F7）。
 */
function useHubLiveSnapshot(nodeKey: string | null, fetchGroups: boolean): HubSnapshot {
  const [snapshot, setSnapshot] = useState<HubSnapshot>(IDLE_SNAPSHOT);
  // 快照世代号：refresh() 每次发起自增并带走自己的世代；状态事件使在途刷新作废
  // （评审小项 ③——最后写入者不是最新信息时不得落库）
  const generationRef = useRef(0);

  useEffect(() => {
    // nodeKey 变化（从一个对端的远端会话切到另一个对端，或切回本地会话）时把快照重置回
    // 未知态（终审修复波 F7）：旧对端的 loaded 与在线集合不能沿用到新对端——否则新对端
    // 不在旧集合里，切换后先显一帧「节点离线」并禁用编辑面（与首帧不误显离线同类）。
    // 首挂载时状态本就是 IDLE_SNAPSHOT（Object.is 相等，不触发重渲染）；旧对端的订阅与
    // 在途刷新照旧由 cleanup 的 cancelled / 世代号作废。
    setSnapshot(IDLE_SNAPSHOT);
    if (nodeKey === null) return undefined;
    let cancelled = false;

    /**
     * 现取一份快照。本地读（getStatus / getNodes）与组清单各走各的续体：
     * 本地读先到先应用（loaded 翻真、online 判定可用），组清单晚到单独合并。
     * 世代号不匹配（期间发生过状态事件）的结果整体丢弃。
     */
    const refresh = (): void => {
      const gen = ++generationRef.current;
      void Promise.all([ipc.hub.getStatus(), ipc.hub.getNodes()])
        .then(([status, nodes]) => {
          if (cancelled || gen !== generationRef.current) return;
          setSnapshot((prev) => ({
            ...prev,
            loaded: true,
            hubOnline: status.state === 'online',
            hubProtoVer: status.hubProtoVer,
            // 本机协议版本是进程期常量（与连接状态无关）：读到就带上；旧主进程的载荷
            // 缺字段 → null（未知、不拦）
            clientProtoVer: status.clientProtoVer ?? null,
            nodeIds: new Set(nodes.map((n) => n.nodeId)),
          }));
        })
        .catch(() => {
          // 本地读失败（状态不可知）：按全部离线收敛——输入框出离线占位、
          // 状态胶囊「已断开」，不猜在线。已知的自身版本不改写（进程期常量，不是
          // 连接状态；...prev 带过去）；首读就失败时它仍是 IDLE 的 null
          if (cancelled || gen !== generationRef.current) return;
          setSnapshot((prev) => ({
            ...prev,
            loaded: true,
            hubOnline: false,
            hubProtoVer: null,
            nodeIds: new Set<string>(),
          }));
        });
      // 组清单是 hub WS 往返（对端版本判定用）：列表层（useHubPresence）不拉——
      // 它的 IPC 桩面不保证有 groupList，也不用对端版本
      if (fetchGroups) {
        void groupListWithTimeout().then((groups) => {
          if (cancelled || gen !== generationRef.current) return;
          // 组清单是 hub WS 往返：晚于本地读到达时单独合并，不阻塞 online 判定
          setSnapshot((prev) => ({ ...prev, groups }));
        });
      }
    };

    refresh();
    const offState = ipc.hub.onStateChanged((evt) => {
      if (cancelled) return;
      // 状态事件是最新信息：先作废在途刷新（评审小项 ③），再就地应用。
      // loaded 一并翻真（评审修复 N-3）：非 online 的事件本身就能定「离线」——
      // 若首份本地读还在途、被这里的世代号作废，不带 loaded 会一直卡在未知态
      generationRef.current += 1;
      setSnapshot((prev) => ({
        ...prev,
        // online 事件例外（任务 12 前置小项 B）：它落下时在线节点集合还没重取
        // （快照里是旧集合），此刻渲染状态胶囊会先显「已断开」再翻「实时」——
        // 保持未知态（prev.loaded），等重取的权威快照把 loaded 与节点集合一并落地
        loaded: evt.state === 'online' ? prev.loaded : true,
        hubOnline: evt.state === 'online',
        hubProtoVer: evt.hubProtoVer,
      }));
      // 断线重连后节点在线集合可能整批变化——重连即重取快照
      if (evt.state === 'online') refresh();
    });
    const offPresence = ipc.hub.onNodePresence((evt) => {
      if (cancelled) return;
      // presence 就地增删：之后到达的 refresh 结果是主进程权威快照，覆盖是预期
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
      generationRef.current += 1; // 卸载使在途刷新作废
      offState();
      offPresence();
      window.removeEventListener('focus', onFocus);
    };
    // fetchGroups 与 nodeKey 同步翻转（null ↔ 对端节点），随 nodeKey 进 deps 不引发额外重建
  }, [nodeKey, fetchGroups]);

  return snapshot;
}

/**
 * 远端会话的 hub 实时快照（任务 11；评审修复后本地读先到先应用、事件更新带世代号）：
 * 挂载时现取快照（getStatus / getNodes 先到先应用，groupList 短超时单独合并），
 * 订阅 hub:stateChanged（重连即重取——presence 事件可能漏；断线使在途刷新作废）
 * 与 hub:nodePresence（节点上下线就地增删在线集合），窗口聚焦时刷新。
 * `remote` 为 null（本地会话）时不取数、不订阅——消费方只应在远端会话上消费返回值。
 */
export function useRemoteSessionHub(remote: SessionRemoteInfo | null | undefined): RemoteSessionHubState {
  const nodeKey = remote?.nodeId ?? null;
  const snapshot = useHubLiveSnapshot(nodeKey, nodeKey !== null);

  // 派生判定走 lib/remote-session 单源（remoteNodeOnline——remoteOnline 的底层，
  // 评审小项 ②：不各写一份三条件公式）：
  const online = remoteNodeOnline(remote?.nodeId ?? null, {
    online: snapshot.hubOnline,
    nodeIds: snapshot.nodeIds,
  });
  const peerProtoVer = peerProtoVerOf(remote, snapshot.groups?.groups ?? []);
  // 自身协议版本并入判定（复验残留 D6）：自身过旧时 sendCapable 为假，消费方按
  // remoteOwnTooOld(clientProtoVer) 把「本机过旧」排在 hub / 对端版本之前
  const sendCapable = remoteSendCapable(snapshot.hubProtoVer, peerProtoVer, snapshot.clientProtoVer);
  return {
    loaded: snapshot.loaded,
    online,
    hubProtoVer: snapshot.hubProtoVer,
    clientProtoVer: snapshot.clientProtoVer,
    peerProtoVer,
    sendCapable,
  };
}

/**
 * 列表层的 hub 侧快照（任务 12，spec §7.7「执行中指示只在对端在线时生效」）：
 * 无会话语境的常驻快照——会话列表（RoomList）挂载一次，逐行经 remoteOnline(row,
 * { online: hubOnline, nodeIds }) 判定，不每行一个 hook。不消费 groupList 的结果
 * （对端版本判定是输入框 / 状态胶囊的事，列表用不到；快照字段闲置无害）。
 */
export interface HubPresenceState {
  /** 首份本地快照已到达——到达前不按离线渲染（未知态不闪脉冲） */
  loaded: boolean;
  /** hub 连接在线（state === 'online'） */
  hubOnline: boolean;
  /** 主进程权威在线节点集合 */
  nodeIds: ReadonlySet<string>;
}

export function useHubPresence(): HubPresenceState {
  const snapshot = useHubLiveSnapshot(HUB_PRESENCE_KEY, false);
  return { loaded: snapshot.loaded, hubOnline: snapshot.hubOnline, nodeIds: snapshot.nodeIds };
}
