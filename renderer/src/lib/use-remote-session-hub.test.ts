// renderer/src/lib/use-remote-session-hub.test.ts
//
// 远端会话 hub 实时快照 hook 的直接测试（任务 11 评审修复，Important 1 + 小项 ①③）：
//   - 本地读（getStatus / getNodes，决定 online）先到先应用；groupList（hub WS 往返）
//     单独到达再合并——首帧不误显「离线」（loaded 三态：本地快照未到时状态未知）
//   - groupList 2 秒短超时：悬停不抛、对端版本保持未知
//   - 快照 reject → 收敛为离线，不抛未处理拒绝
//   - 节点上下线推送（onNodePresence）就地翻转 online
//   - 断线 → 重连（onStateChanged）→ 触发重取快照
//   - 世代号：事件更新之后丢弃更早发出、更晚返回的 refresh() 结果
//   - 对端切换（整分支终审修复波 F7）：nodeKey 变化时快照重置为未知态——不沿用旧对端的
//     loaded 与在线集合；旧对端的在途刷新不写进新对端；远端 → 本地同样回到未知态
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import type { HubStatus } from '../ipc/types';
import { useRemoteSessionHub, useHubPresence } from './use-remote-session-hub';

const PEER_NODE_ID = 'node-abcd1234';

const mockApi = {
  hub: {
    getStatus: vi.fn(),
    getNodes: vi.fn(),
    groupList: vi.fn(),
    onStateChanged: vi.fn().mockReturnValue(() => {}),
    onNodePresence: vi.fn().mockReturnValue(() => {}),
  },
};

const remoteInfo = {
  origin: 'delegation' as const,
  groupId: 'g-1',
  nodeId: PEER_NODE_ID,
  nodeName: '办公机',
  workspaceName: '投标项目部',
  state: 'live' as const,
  agents: [],
};

/** 在线快照。hubProtoVer / clientProtoVer 缺省都是 1.15.0（能力用例显式给自身版本——复验残留 D6：
 *  渲染层的能力判定自此认得自身协议版本）；clientProtoVer 传 null = 模拟旧主进程的载荷缺字段
 *  （不能用 undefined——那会落到缺省参数值上，字段照样带出来） */
function onlineStatus(hubProtoVer: string | null, clientProtoVer: string | null = '1.15.0'): HubStatus {
  return {
    configured: true,
    state: 'online',
    hubUrl: 'http://x',
    nodeName: '主节点',
    nodeId: 'node-self',
    lastError: null,
    lastErrorCode: null,
    hubProtoVer,
    ...(clientProtoVer !== null ? { clientProtoVer } : {}),
  };
}

function disconnectedStatus(): HubStatus {
  return { ...onlineStatus(null), state: 'disconnected', hubUrl: null };
}

function armLocalReads(opts: { state?: 'online' | 'disconnected'; onlineNodeIds?: string[] } = {}): void {
  const state = opts.state ?? 'online';
  mockApi.hub.getStatus.mockResolvedValue(state === 'online' ? onlineStatus('1.15.0') : disconnectedStatus());
  mockApi.hub.getNodes.mockResolvedValue(
    (opts.onlineNodeIds ?? [PEER_NODE_ID]).map((nodeId) => ({ nodeId, nodeName: nodeId })),
  );
}

beforeEach(() => {
  (globalThis.window as unknown as { api: unknown }).api = mockApi;
  mockApi.hub.getStatus.mockReset();
  mockApi.hub.getNodes.mockReset();
  mockApi.hub.groupList.mockReset();
  mockApi.hub.onStateChanged.mockClear();
  mockApi.hub.onStateChanged.mockReturnValue(() => {});
  mockApi.hub.onNodePresence.mockClear();
  mockApi.hub.onNodePresence.mockReturnValue(() => {});
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useRemoteSessionHub · 本地读先到先应用（Important 1）', () => {
  it('getStatus / getNodes 先到、groupList 悬着 → online 已为真、loaded 为真、peerProtoVer 为 null；组清单到达后更新', async () => {
    armLocalReads();
    let resolveGroups!: (v: { groups: unknown[] }) => void;
    mockApi.hub.groupList.mockImplementation(
      () => new Promise((resolve) => { resolveGroups = resolve; }),
    );

    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));

    // 首帧（本地快照未到）：状态未知——loaded false、online false
    expect(result.current.loaded).toBe(false);
    expect(result.current.online).toBe(false);

    // 本地读到达：online 翻真、loaded 翻真，groupList 还没到 → peerProtoVer 未知（null）
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.online).toBe(true);
    expect(result.current.hubProtoVer).toBe('1.15.0');
    expect(result.current.peerProtoVer).toBeNull();
    expect(result.current.sendCapable).toBe(true);

    // 组清单到达：对端版本已知 1.14（< 1.15）→ sendCapable 翻假，不重取本地读
    resolveGroups({
      groups: [
        {
          groupId: 'g-1',
          groupName: '工作组',
          leaderNodeId: 'n0',
          members: [{ nodeId: PEER_NODE_ID, name: '子节点甲', online: true, protoVer: '1.14.0' }],
        },
      ],
    });
    await waitFor(() => {
      expect(result.current.peerProtoVer).toBe('1.14.0');
    });
    expect(result.current.sendCapable).toBe(false);
    expect(result.current.online).toBe(true);
    expect(mockApi.hub.getNodes).toHaveBeenCalledTimes(1);
  });

  it('groupList 超过 2 秒超时（假计时器）→ peerProtoVer 保持 null；超时后迟到的清单不再生效（评审修复 N-6）', async () => {
    armLocalReads();
    // groupList 挂着——推进 2.1 秒触发超时；之后让它返回 1.14 清单，
    // 断言对端版本仍是未知（区分「超时收敛」与「还悬着」——悬停时同样是 null）
    let resolveGroups!: (v: { groups: unknown[] }) => void;
    mockApi.hub.groupList.mockImplementation(
      () => new Promise((resolve) => { resolveGroups = resolve; }),
    );

    vi.useFakeTimers();
    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(result.current.loaded).toBe(true);
    expect(result.current.online).toBe(true);
    expect(result.current.peerProtoVer).toBeNull();
    expect(result.current.sendCapable).toBe(true);

    // 超时收敛后迟到的组清单：groupListWithTimeout 的 promise 已以 null 落定，
    // 迟到值被吞——快照不再更新
    await act(async () => {
      resolveGroups({
        groups: [
          {
            groupId: 'g-1',
            groupName: '工作组',
            leaderNodeId: 'n0',
            members: [{ nodeId: PEER_NODE_ID, name: '子节点甲', online: true, protoVer: '1.14.0' }],
          },
        ],
      });
    });
    expect(result.current.peerProtoVer).toBeNull();
    expect(result.current.sendCapable).toBe(true);
  });

  it('groupList 立即返回 → 短超时定时器已被清掉（不推进计时器，getTimerCount 为 0；评审修复 N-6）', async () => {
    armLocalReads();
    mockApi.hub.groupList.mockResolvedValue({ groups: [] });

    vi.useFakeTimers();
    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));
    await act(async () => {});
    expect(result.current.loaded).toBe(true);
    expect(result.current.peerProtoVer).toBeNull();
    // 成功路径清掉 2 秒定时器——不留对已落定 promise 再 resolve 的悬挂计时器
    expect(vi.getTimerCount()).toBe(0);
  });

  it('首份本地读在途时收到断线事件 → loaded 立即为真（不卡在未知态；评审修复 N-3）', async () => {
    let stateCb: ((e: { state: string; hubProtoVer: string | null }) => void) | null = null;
    mockApi.hub.onStateChanged.mockImplementation((cb: typeof stateCb) => {
      stateCb = cb;
      return () => {};
    });
    // 首份本地读悬停（世代号会使它作废）；事件先到
    mockApi.hub.getStatus.mockImplementation(() => new Promise<never>(() => {}));
    mockApi.hub.getNodes.mockImplementation(() => new Promise<never>(() => {}));
    mockApi.hub.groupList.mockImplementation(() => new Promise<never>(() => {}));

    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));
    expect(result.current.loaded).toBe(false);

    await act(async () => {
      stateCb?.({ state: 'disconnected', hubProtoVer: null });
    });
    // 非 online 的状态事件本身就能定「离线」——loaded 必须翻真，不能一直未知
    expect(result.current.loaded).toBe(true);
    expect(result.current.online).toBe(false);
    expect(result.current.hubProtoVer).toBeNull();
  });

  it('首份本地读在途时收到 online 事件 → loaded 保持未知（在线节点集合还没重取，先渲染会闪「已断开」），重取的权威快照到达后一并翻真', async () => {
    let stateCb: ((e: { state: string; hubProtoVer: string | null }) => void) | null = null;
    mockApi.hub.onStateChanged.mockImplementation((cb: typeof stateCb) => {
      stateCb = cb;
      return () => {};
    });
    // 首份本地读悬停（online 事件会作废它并触发重取）；重取的读由测试手动放行——
    // act 会冲刷微任务，悬着的重取才能让「loaded 仍未知」的中间态可观测
    let resolveRefreshedStatus!: (v: HubStatus) => void;
    let resolveRefreshedNodes!: (v: Array<{ nodeId: string; nodeName: string }>) => void;
    mockApi.hub.getStatus.mockImplementationOnce(() => new Promise<never>(() => {}));
    mockApi.hub.getNodes.mockImplementationOnce(() => new Promise<never>(() => {}));
    mockApi.hub.getStatus.mockImplementation(
      () => new Promise<HubStatus>((resolve) => { resolveRefreshedStatus = resolve; }),
    );
    mockApi.hub.getNodes.mockImplementation(
      () => new Promise((resolve: (v: Array<{ nodeId: string; nodeName: string }>) => void) => {
        resolveRefreshedNodes = resolve;
      }),
    );
    mockApi.hub.groupList.mockImplementation(() => new Promise<never>(() => {}));

    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));
    expect(result.current.loaded).toBe(false);

    await act(async () => {
      stateCb?.({ state: 'online', hubProtoVer: '1.15.0' });
    });
    // online 事件不翻 loaded：此刻 hubOnline 已真、但在线节点集合是旧快照（空）——
    // 若此刻渲染状态胶囊会先显「已断开」再翻「实时」。保持未知态，等重取落地
    expect(result.current.loaded).toBe(false);

    // 重取的本地读到达：loaded 与 online 一同落地（不经过「已断开」中间态）
    await act(async () => {
      resolveRefreshedStatus(onlineStatus('1.15.0'));
      resolveRefreshedNodes([{ nodeId: PEER_NODE_ID, nodeName: PEER_NODE_ID }]);
    });
    expect(result.current.loaded).toBe(true);
    expect(result.current.online).toBe(true);
    expect(result.current.hubProtoVer).toBe('1.15.0');
  });

  it('getStatus reject → 收敛为离线（loaded 为真），不抛未处理拒绝', async () => {
    mockApi.hub.getStatus.mockRejectedValue(new Error('连接已断开'));
    mockApi.hub.getNodes.mockResolvedValue([{ nodeId: PEER_NODE_ID, nodeName: 'x' }]);
    mockApi.hub.groupList.mockRejectedValue(new Error('hub 未连接'));

    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.online).toBe(false);
    expect(result.current.hubProtoVer).toBeNull();
    expect(result.current.sendCapable).toBe(false);
  });
});

describe('useRemoteSessionHub · 推送与重取（小项 ①③）', () => {
  it('节点上下线推送就地翻转 online：onNodePresence online → 真；offline → 假', async () => {
    let presenceCb: ((e: { kind: 'online' | 'offline'; nodeId: string }) => void) | null = null;
    mockApi.hub.onNodePresence.mockImplementation((cb: typeof presenceCb) => {
      presenceCb = cb;
      return () => {};
    });
    // 初始：对端不在线
    armLocalReads({ onlineNodeIds: ['node-other'] });
    mockApi.hub.groupList.mockResolvedValue({ groups: [] });

    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.online).toBe(false);

    await act(async () => {
      presenceCb?.({ kind: 'online', nodeId: PEER_NODE_ID });
    });
    expect(result.current.online).toBe(true);

    await act(async () => {
      presenceCb?.({ kind: 'offline', nodeId: PEER_NODE_ID });
    });
    expect(result.current.online).toBe(false);
  });

  it('断线（onStateChanged disconnected）→ online 翻假；重连 → 触发重取快照（getNodes 再拉一次）', async () => {
    let stateCb: ((e: { state: string; hubProtoVer: string | null }) => void) | null = null;
    mockApi.hub.onStateChanged.mockImplementation((cb: typeof stateCb) => {
      stateCb = cb;
      return () => {};
    });
    armLocalReads();
    mockApi.hub.groupList.mockResolvedValue({ groups: [] });

    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(mockApi.hub.getNodes).toHaveBeenCalledTimes(1);

    await act(async () => {
      stateCb?.({ state: 'disconnected', hubProtoVer: null });
    });
    expect(result.current.online).toBe(false);
    expect(result.current.hubProtoVer).toBeNull();

    await act(async () => {
      stateCb?.({ state: 'online', hubProtoVer: '1.15.0' });
    });
    expect(result.current.hubProtoVer).toBe('1.15.0');
    // 重连即重取（presence 事件可能漏——断线期间的上下线靠权威快照追平）
    expect(mockApi.hub.getNodes).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(result.current.online).toBe(true);
    });
  });

  it('世代号：断线事件落在聚焦刷新的在途窗口里 → 更晚返回的旧刷新结果被丢弃，不把 hubOnline 写回真', async () => {
    let stateCb: ((e: { state: string; hubProtoVer: string | null }) => void) | null = null;
    mockApi.hub.onStateChanged.mockImplementation((cb: typeof stateCb) => {
      stateCb = cb;
      return () => {};
    });
    // 首次本地读立即返回（在线）；此后 getStatus 挂起（模拟聚焦刷新在途）
    mockApi.hub.getStatus.mockResolvedValueOnce(onlineStatus('1.15.0'));
    mockApi.hub.getNodes.mockResolvedValue([{ nodeId: PEER_NODE_ID, nodeName: 'x' }]);
    let resolveSlowStatus!: (v: HubStatus) => void;
    mockApi.hub.getStatus.mockImplementation(
      () => new Promise<HubStatus>((resolve) => { resolveSlowStatus = resolve; }),
    );
    mockApi.hub.groupList.mockResolvedValue({ groups: [] });

    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.online).toBe(true);

    // 窗口聚焦 → 触发一次刷新（getStatus 在途）；随后断线事件先到
    const focusEvent = new Event('focus');
    act(() => {
      window.dispatchEvent(focusEvent);
    });
    await act(async () => {
      stateCb?.({ state: 'disconnected', hubProtoVer: null });
    });
    expect(result.current.hubProtoVer).toBeNull();

    // 在途刷新返回「在线」的陈旧快照——世代号不匹配，不得覆写断线状态
    await act(async () => {
      resolveSlowStatus(onlineStatus('1.15.0'));
    });
    expect(result.current.hubProtoVer).toBeNull();
    expect(result.current.online).toBe(false);
  });
});

// ── 自身协议版本（复验残留 D6，hub 1.15 Task 13）──────────────────────────────
// 主进程 hub 状态载荷带 clientProtoVer（协议包的 PROTOCOL_VERSION）；快照把它透出并并入
// sendCapable。当前 pin 下主进程报的就是 1.14.0——「自身过旧」是生产的常态，能力用例显式给
// 1.15.0；旧主进程的载荷没有这个字段 → 视为未知、不拦。
describe('useRemoteSessionHub · 自身协议版本（复验残留 D6）', () => {
  it('自身 1.14 + hub 1.15 + 对端 1.15 → sendCapable 为假、clientProtoVer 透出；断线 / 重连之间保持（进程期常量，状态事件不带它）', async () => {
    let stateCb: ((e: { state: string; hubProtoVer: string | null }) => void) | null = null;
    mockApi.hub.onStateChanged.mockImplementation((cb: typeof stateCb) => {
      stateCb = cb;
      return () => {};
    });
    // 首份本地读就是 1.14 的自身版本；重连后的重取也是
    mockApi.hub.getStatus.mockResolvedValue(onlineStatus('1.15.0', '1.14.0'));
    mockApi.hub.getNodes.mockResolvedValue([{ nodeId: PEER_NODE_ID, nodeName: PEER_NODE_ID }]);
    mockApi.hub.groupList.mockResolvedValue({
      groups: [
        {
          groupId: 'g-1',
          groupName: '工作组',
          leaderNodeId: 'n0',
          members: [{ nodeId: PEER_NODE_ID, name: '子节点甲', online: true, protoVer: '1.15.0' }],
        },
      ],
    });

    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.online).toBe(true);
    expect(result.current.clientProtoVer).toBe('1.14.0');
    expect(result.current.peerProtoVer).toBe('1.15.0');
    // 修复前：判定只看 hub 与对端 → true → 红
    expect(result.current.sendCapable).toBe(false);

    await act(async () => {
      stateCb?.({ state: 'disconnected', hubProtoVer: null });
    });
    expect(result.current.clientProtoVer).toBe('1.14.0');
    expect(result.current.sendCapable).toBe(false);
  });

  it('自身 1.14：组清单拉不到（对端版本未知）同样不具备能力——自身版本不依赖 hub 往返', async () => {
    mockApi.hub.getStatus.mockResolvedValue(onlineStatus('1.15.0', '1.14.0'));
    mockApi.hub.getNodes.mockResolvedValue([{ nodeId: PEER_NODE_ID, nodeName: PEER_NODE_ID }]);
    mockApi.hub.groupList.mockRejectedValue(new Error('hub 未连接'));

    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.peerProtoVer).toBeNull();
    expect(result.current.sendCapable).toBe(false);
  });

  it('旧主进程的载荷缺 clientProtoVer 字段 → 视为未知、不拦：sendCapable 按 hub / 对端判（能力用例的既有口径）', async () => {
    armLocalReads();
    const legacyStatus = onlineStatus('1.15.0', null);
    expect(legacyStatus).not.toHaveProperty('clientProtoVer'); // 夹具前提：载荷真的缺这个字段
    mockApi.hub.getStatus.mockResolvedValue(legacyStatus);
    let resolveGroups!: (v: { groups: unknown[] }) => void;
    mockApi.hub.groupList.mockImplementation(
      () => new Promise((resolve) => { resolveGroups = resolve; }),
    );

    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.clientProtoVer).toBeNull();
    expect(result.current.sendCapable).toBe(true);

    resolveGroups({
      groups: [
        {
          groupId: 'g-1',
          groupName: '工作组',
          leaderNodeId: 'n0',
          members: [{ nodeId: PEER_NODE_ID, name: '子节点甲', online: true, protoVer: '1.14.0' }],
        },
      ],
    });
    await waitFor(() => {
      expect(result.current.peerProtoVer).toBe('1.14.0');
    });
    expect(result.current.sendCapable).toBe(false); // 对端过旧：既有判定不变
  });

  it('本地读失败（按离线收敛）不改写已知的自身版本（进程期常量）；首读就失败时仍是未知', async () => {
    // 首份快照成功（自身 1.14），之后的一次聚焦刷新失败
    mockApi.hub.getStatus.mockResolvedValueOnce(onlineStatus('1.15.0', '1.14.0'));
    mockApi.hub.getNodes.mockResolvedValue([{ nodeId: PEER_NODE_ID, nodeName: PEER_NODE_ID }]);
    mockApi.hub.groupList.mockResolvedValue({ groups: [] });
    const { result } = renderHook(() => useRemoteSessionHub(remoteInfo));
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.clientProtoVer).toBe('1.14.0');

    mockApi.hub.getStatus.mockRejectedValue(new Error('连接已断开'));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => {
      expect(result.current.hubProtoVer).toBeNull();
    });
    expect(result.current.online).toBe(false);
    expect(result.current.clientProtoVer).toBe('1.14.0');
    expect(result.current.sendCapable).toBe(false);

    // 首读就失败：状态不可知 → 自身版本也未知（不凭空捏造）
    mockApi.hub.getStatus.mockRejectedValue(new Error('连接已断开'));
    const fresh = renderHook(() => useRemoteSessionHub({ ...remoteInfo, nodeId: 'node-other' }));
    await waitFor(() => {
      expect(fresh.result.current.loaded).toBe(true);
    });
    expect(fresh.result.current.clientProtoVer).toBeNull();
  });
});

describe('useRemoteSessionHub · 本地会话（remote 为 null）', () => {
  it('不取数、不订阅，恒 loaded false / online false', () => {
    armLocalReads();
    const { result } = renderHook(() => useRemoteSessionHub(null));
    expect(result.current.loaded).toBe(false);
    expect(result.current.online).toBe(false);
    expect(result.current.sendCapable).toBe(false);
    expect(mockApi.hub.getStatus).not.toHaveBeenCalled();
    expect(mockApi.hub.onStateChanged).not.toHaveBeenCalled();
  });
});

// ── 对端切换（整分支终审修复波 F7）──────────────────────────────────────────────
// 从一个对端的远端会话切到另一个对端时 effect 随 nodeKey 重跑，但快照状态此前不重置：
// 切换的瞬间 loaded 仍是 true、在线集合还是上一个对端的——新对端不在其中，先显一帧
// 「节点离线 · 恢复后可继续发送」并禁用编辑面（与 Task 11 修的 Important 1 同类）。
describe('useRemoteSessionHub · 对端切换（终审修复波 F7）', () => {
  const PEER_B = 'node-ef012345';

  /** 挂起后续的本地读（由测试手动放行） */
  function hangLocalReads(): {
    resolveStatus: (v: HubStatus) => void;
    resolveNodes: (v: Array<{ nodeId: string; nodeName: string }>) => void;
  } {
    const handles = {
      resolveStatus: (_v: HubStatus) => {},
      resolveNodes: (_v: Array<{ nodeId: string; nodeName: string }>) => {},
    };
    mockApi.hub.getStatus.mockImplementation(
      () => new Promise<HubStatus>((resolve) => { handles.resolveStatus = resolve; }),
    );
    mockApi.hub.getNodes.mockImplementation(
      () => new Promise((resolve: (v: Array<{ nodeId: string; nodeName: string }>) => void) => { handles.resolveNodes = resolve; }),
    );
    return handles;
  }

  it('nodeKey 变化（对端 A → 对端 B）→ 快照重置为未知态：切换后第一帧 loaded 为假，不沿用 A 的 loaded 与在线集合；B 的本地读到达后才落地', async () => {
    // 对端 A 在线：首份快照 loaded / online 为真
    armLocalReads({ onlineNodeIds: [PEER_NODE_ID] });
    mockApi.hub.groupList.mockResolvedValue({ groups: [] });
    const { result, rerender } = renderHook(
      ({ remote }) => useRemoteSessionHub(remote),
      { initialProps: { remote: remoteInfo as typeof remoteInfo | null } },
    );
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.online).toBe(true);
    expect(result.current.hubProtoVer).toBe('1.15.0');

    // 切到对端 B：B 的本地读悬着
    const b = hangLocalReads();
    rerender({ remote: { ...remoteInfo, nodeId: PEER_B } });

    // 第一帧：状态未知——不是 A 的 loaded: true + A 的在线集合（B 不在其中 → 会误显「节点离线」）
    expect(result.current.loaded).toBe(false);
    expect(result.current.online).toBe(false);
    expect(result.current.hubProtoVer).toBeNull();
    expect(result.current.peerProtoVer).toBeNull();
    expect(mockApi.hub.getNodes).toHaveBeenCalledTimes(2);

    await act(async () => {
      b.resolveStatus(onlineStatus('1.15.0'));
      b.resolveNodes([{ nodeId: PEER_B, nodeName: PEER_B }]);
    });
    expect(result.current.loaded).toBe(true);
    expect(result.current.online).toBe(true);
    expect(result.current.hubProtoVer).toBe('1.15.0');
  });

  it('切换后旧对端的在途刷新不写进新对端的快照（旧 effect 的 cancelled 作废）', async () => {
    armLocalReads({ onlineNodeIds: [PEER_NODE_ID] });
    mockApi.hub.groupList.mockResolvedValue({ groups: [] });
    const { result, rerender } = renderHook(
      ({ remote }) => useRemoteSessionHub(remote),
      { initialProps: { remote: remoteInfo as typeof remoteInfo | null } },
    );
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });

    // A 的一次聚焦刷新在途（悬着）
    const aSlow = hangLocalReads();
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(mockApi.hub.getStatus).toHaveBeenCalledTimes(2);

    // 切到 B（B 的本地读也悬着）
    const b = hangLocalReads();
    rerender({ remote: { ...remoteInfo, nodeId: PEER_B } });
    expect(result.current.loaded).toBe(false);

    // A 的在途刷新此时才返回「在线」——不得落进 B 的快照
    await act(async () => {
      aSlow.resolveStatus(onlineStatus('1.15.0'));
      aSlow.resolveNodes([{ nodeId: PEER_NODE_ID, nodeName: PEER_NODE_ID }]);
    });
    expect(result.current.loaded).toBe(false);
    expect(result.current.online).toBe(false);

    // B 的本地读到达才落地
    await act(async () => {
      b.resolveStatus(onlineStatus('1.15.0'));
      b.resolveNodes([{ nodeId: PEER_B, nodeName: PEER_B }]);
    });
    expect(result.current.loaded).toBe(true);
    expect(result.current.online).toBe(true);
  });

  it('远端 → 本地（remote 变 null）→ 快照回到未知态，不残留旧对端的 loaded 与协议版本', async () => {
    armLocalReads({ onlineNodeIds: [PEER_NODE_ID] });
    mockApi.hub.groupList.mockResolvedValue({ groups: [] });
    const { result, rerender } = renderHook(
      ({ remote }) => useRemoteSessionHub(remote),
      { initialProps: { remote: remoteInfo as typeof remoteInfo | null } },
    );
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.hubProtoVer).toBe('1.15.0');

    rerender({ remote: null });
    expect(result.current.loaded).toBe(false);
    expect(result.current.online).toBe(false);
    expect(result.current.hubProtoVer).toBeNull();
  });
});

// ── useHubPresence（任务 12）：列表层（RoomList）无会话语境的 hub 侧快照 ──────
// 只取连接状态与在线节点集合（逐行 remoteOnline(row, { online, nodeIds }) 判定），
// 不拉 groupList（对端版本判定用的 WS 往返，列表不需要）。
describe('useHubPresence · 列表层的 hub 侧快照（任务 12）', () => {
  it('本地读到达 → hubOnline / nodeIds 落地；不拉 groupList；订阅推送就地生效', async () => {
    let presenceCb: ((e: { kind: 'online' | 'offline'; nodeId: string }) => void) | null = null;
    mockApi.hub.onNodePresence.mockImplementation((cb: typeof presenceCb) => {
      presenceCb = cb;
      return () => {};
    });
    armLocalReads({ onlineNodeIds: ['node-a'] });
    mockApi.hub.groupList.mockResolvedValue({ groups: [] });

    const { result } = renderHook(() => useHubPresence());
    expect(result.current.loaded).toBe(false);
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.hubOnline).toBe(true);
    expect(result.current.nodeIds.has('node-a')).toBe(true);
    // 列表层不碰 groupList（对端版本判定用不到）
    expect(mockApi.hub.groupList).not.toHaveBeenCalled();

    // 节点上下线推送就地增删集合（列表行逐行判定随它翻转）
    await act(async () => {
      presenceCb?.({ kind: 'online', nodeId: 'node-b' });
    });
    expect(result.current.nodeIds.has('node-b')).toBe(true);
    await act(async () => {
      presenceCb?.({ kind: 'offline', nodeId: 'node-a' });
    });
    expect(result.current.nodeIds.has('node-a')).toBe(false);
  });

  it('状态事件：断线 → hubOnline 翻假；重连（online 事件）保持已加载并重取快照', async () => {
    let stateCb: ((e: { state: string; hubProtoVer: string | null }) => void) | null = null;
    mockApi.hub.onStateChanged.mockImplementation((cb: typeof stateCb) => {
      stateCb = cb;
      return () => {};
    });
    armLocalReads({ onlineNodeIds: ['node-a'] });
    const { result } = renderHook(() => useHubPresence());
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(mockApi.hub.getNodes).toHaveBeenCalledTimes(1);

    await act(async () => {
      stateCb?.({ state: 'disconnected', hubProtoVer: null });
    });
    expect(result.current.hubOnline).toBe(false);

    await act(async () => {
      stateCb?.({ state: 'online', hubProtoVer: '1.15.0' });
    });
    expect(result.current.hubOnline).toBe(true);
    expect(mockApi.hub.getNodes).toHaveBeenCalledTimes(2);
  });
});
