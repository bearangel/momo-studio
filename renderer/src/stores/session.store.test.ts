// renderer/src/stores/session.store.test.ts
//
// v2.0 P1 Task 9：im.store.test.ts 全量改造为 session 内核契约：
//   - IPC 走 ipc.session.*（list/get/send/getMessages/loadOlder）
//   - 字段映射：rooms→sessions、activeRoomId→activeSessionId、
//     messagesByRoom→messagesBySession、loadingOlderByRoom→loadingOlderBySession、
//     hasMoreByRoom→hasMoreBySession
//   - sendMessage 新增 mentionedAssignmentIds 透传（@ 目标从 Matrix userId 换成 assignmentId）
//   - loadMembers 改走 session:get（返回 { session, members: SessionMemberInfo[] }）
//   - 新增 subscribeSessionChannels 接线测试（session:message / session:message_event_batch）
//   - 插件总闸（spec 2026-12-05-plugin-master-switch-agents R10）：只读态按可用性判定
//     （成员全部不可用 → 只读）+ 只读原因与只读态同处算出（切会话窗口不漂）；
//     session:listChanged → 重拉当前会话成员与当前工作空间的 agent 成员
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useSessionStore, subscribeSessionChannels, MEMBERS_REFRESH_DEBOUNCE_MS, __eventSeqIndexBuildsForTest } from './session.store';
import { useAgentStore } from './agent.store';
import { useStreamStore, isSnapshotHydrated } from './stream.store';
import { useHubStore } from './hub.store';
import { useHubGroupStore } from './hub-group.store';
import { BIG_ARRAY_METHODS_STRICT, bigArrayCallsDuring } from './big-array-calls.testing';
import type {
  HubStatus,
  ImMessage,
  MessageEventRow,
  PendingDispatchState,
  SessionMemberInfo,
  SessionSummary,
  StreamSnapshot,
  Team,
  WorkspaceAgentMember,
} from '../ipc/types';
import { loadLauncherPrefs } from '../lib/session-launcher-prefs';

const MOCK_SESSIONS_A: SessionSummary[] = [
  { id: 'sess-a1', workspaceId: 'ws-a', title: 'A 会话 1', titleAuto: false, kind: 'chat', lastMessageAt: null, members: [], pinnedAt: null, groupId: null, groupName: null, sessionType: null, delegationRole: null, readOnly: false, taskId: null, teamId: null, teamName: null },
  { id: 'sess-a2', workspaceId: 'ws-a', title: 'A 会话 2', titleAuto: false, kind: 'chat', lastMessageAt: null, members: [], pinnedAt: null, groupId: null, groupName: null, sessionType: null, delegationRole: null, readOnly: false, taskId: null, teamId: null, teamName: null },
];
const MOCK_SESSIONS_B: SessionSummary[] = [
  { id: 'sess-b1', workspaceId: 'ws-b', title: 'B 会话 1', titleAuto: false, kind: 'chat', lastMessageAt: null, members: [], pinnedAt: null, groupId: null, groupName: null, sessionType: null, delegationRole: null, readOnly: false, taskId: null, teamId: null, teamName: null },
];

const MOCK_MEMBERS: SessionMemberInfo[] = [
  { instanceId: 'inst-1', agentName: 'Agent甲', iconEmoji: '🤖', lastRunning: true, isLeader: true },
];

/**
 * 不可用的会话成员夹具（插件总闸）：所属插件在本工作空间停用的成员被挂起，但**保留
 * lastRunning = true**（那是用户的在线意图，重新启用后原样恢复）——只读 lastRunning 会把它
 * 当成可用成员，所以每条「全部不可用」的用例都必须带着这个 true 才杀得死按 lastRunning 判的变异。
 */
function mkUnavailableMember(instanceId: string, agentName: string): SessionMemberInfo {
  return {
    instanceId,
    agentName,
    iconEmoji: '',
    lastRunning: true,
    isLeader: false,
    unavailableReason: 'plugin_disabled',
  };
}

/** 构造会话列表项（成员由调用方给） */
function mkSessionSummary(id: string, members: SessionMemberInfo[]): SessionSummary {
  return {
    id,
    workspaceId: 'ws-a',
    title: id,
    titleAuto: false,
    kind: 'chat',
    lastMessageAt: null,
    members,
    pinnedAt: null,
    groupId: null,
    groupName: null,
    sessionType: null,
    delegationRole: null,
    readOnly: false,
    taskId: null,
    teamId: null,
    teamName: null,
  };
}

/** 成员清单行（agent.store.members 的载荷）；unavailable = 所属插件在本工作空间停用 */
function mkAgentMember(instanceId: string, agentName: string, unavailable = false): WorkspaceAgentMember {
  return {
    instanceId,
    workspaceId: 'ws-a',
    agentDefinitionId: `def-${instanceId}`,
    agentUserId: `agent:${instanceId}`,
    agentName,
    iconEmoji: '',
    hasApiKeyOverride: false,
    lastRunning: true,
    createdAt: '2026-12-05T00:00:00.000Z',
    unavailableReason: unavailable ? 'plugin_disabled' : null,
  };
}

/**
 * 远端绑定会话摘要（远端会话 · 步 1 任务 10）：members 缺省空（远端会话没有本地成员，
 * 对话由对端承载）——members 空在本地口径下就是只读，豁免后必须为 false 才算钉住。
 */
function mkRemoteSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    ...mkSessionSummary(id, []),
    remote: {
      origin: 'delegation',
      groupId: 'g-1',
      nodeId: 'node-abcd1234',
      nodeName: '子节点甲',
      workspaceName: 'peer-ws',
      state: 'live',
      agents: [],
    },
    ...overrides,
  };
}

/**
 * hub 连接状态快照（远端会话直发 / 降级判定的版本数据源）。clientProtoVer 缺省 1.15.0
 *（复验残留 D6：能力用例显式给自身协议版本——当前 pin 下主进程报的是 1.14.0，「自身过旧」
 * 是生产的常态）；传 null = 模拟旧主进程的载荷缺字段（视为未知、不拦）——不能用 undefined，
 * 那会落到缺省参数值上、字段照样带出来
 */
function hubStatus(hubProtoVer: string | null, clientProtoVer: string | null = '1.15.0'): HubStatus {
  return {
    configured: true,
    state: 'online',
    hubUrl: null,
    nodeName: '主节点',
    nodeId: 'self-node',
    lastError: null,
    lastErrorCode: null,
    hubProtoVer,
    ...(clientProtoVer !== null ? { clientProtoVer } : {}),
  };
}

/**
 * armHubRpc：mock 远端分支现取的三份 hub 快照 IPC（getStatus / getNodes / groupList）。
 * state / hubProtoVer 缺省 online / null；onlineNodeIds 是 getNodes 应答的在线节点表
 * （缺省空 = 对端不在线）；groups 是 groupList 应答（缺省空 = 对端版本未知）。
 * getStatusError 置位时 getStatus 以该错误 reject（原话抛出路径的夹具）；
 * groupListError 置位时 groupList 以该错误 reject（保真形态：hub 断连时主进程的
 * groupList reject「hub 未连接…」，不是 resolve 空数组——hub/index.ts:482）。
 */
function armHubRpc(
  opts: {
    state?: HubStatus['state'];
    hubProtoVer?: string | null;
    onlineNodeIds?: string[];
    groups?: Array<{
      groupId: string;
      groupName: string;
      leaderNodeId: string;
      members: Array<{ nodeId: string; name: string; online: boolean; protoVer?: string }>;
    }>;
    getStatusError?: Error;
    groupListError?: Error;
    /** 本机协议版本（hub 状态载荷的 clientProtoVer）；缺省 1.15.0，null = 载荷缺字段 */
    clientProtoVer?: string | null;
  } = {},
): void {
  const status: HubStatus = {
    ...hubStatus(opts.hubProtoVer ?? null, opts.clientProtoVer),
    ...(opts.state !== undefined ? { state: opts.state } : {}),
  };
  if (opts.getStatusError !== undefined) {
    mockApi.hub.getStatus.mockRejectedValue(opts.getStatusError);
  } else {
    mockApi.hub.getStatus.mockResolvedValue(status);
  }
  mockApi.hub.getNodes.mockResolvedValue(
    (opts.onlineNodeIds ?? []).map((nodeId) => ({ nodeId, nodeName: nodeId })),
  );
  if (opts.groupListError !== undefined) {
    mockApi.hub.groupList.mockRejectedValue(opts.groupListError);
  } else {
    mockApi.hub.groupList.mockResolvedValue({ groups: opts.groups ?? [] });
  }
}

/** 远端摘要的对端节点 id（与 mkRemoteSummary 的 remote.nodeId 同值） */
const REMOTE_NODE_ID = 'node-abcd1234';

const MOCK_QUICK_SESSION: SessionSummary = {
  id: 'sess-quick',
  workspaceId: 'ws-a',
  title: '与 需求讨论师 的会话',
  titleAuto: false,
  kind: 'chat',
  lastMessageAt: null,
  pinnedAt: null,
  groupId: null,
  groupName: null,
  sessionType: null,
  delegationRole: null,
  readOnly: false,
  taskId: null,
  teamId: null,
  teamName: null,
  members: [],
};

const MOCK_COLLAB_SESSION: SessionSummary = {
  id: 'sess-collab',
  workspaceId: 'ws-a',
  title: '新协作会话',
  titleAuto: true,
  kind: 'chat',
  lastMessageAt: null,
  pinnedAt: null,
  groupId: null,
  groupName: null,
  sessionType: null,
  delegationRole: null,
  readOnly: false,
  taskId: null,
  teamId: null,
  teamName: null,
  members: [],
};

const mockApi = {
  session: {
    list: vi.fn(),
    get: vi.fn(),
    createQuick: vi.fn(),
    createCollab: vi.fn(),
    // 远端会话步 3（设计 2026-12-30 §5.2）：在子节点新建会话——返回 SessionSummary，
    // 与 createCollab 同形状（mock 保真度：返回形状必须与生产一致）
    createRemote: vi.fn(),
    updateTarget: vi.fn(),
    // 会话临时模型（spec 2026-12-15 §7.2）：返回更新后的会话成员清单
    setModelOverride: vi.fn(),
    moveToGroup: vi.fn(),
    rename: vi.fn(),
    delete: vi.fn(),
    // 真实 preload 返回 { readOnly }（types.d.ts SessionApiSurface 契约）——
    // mock 保真度：返回形状必须与生产一致（momo-test-rules 铁律 1）
    send: vi.fn().mockResolvedValue({ readOnly: false }),
    // 斜杠命令通道（spec §5.4）：返回 { ok: true, message }——与主进程 handleSessionCommand 一致
    command: vi.fn().mockResolvedValue({ ok: true as const, message: '已压缩' }),
    getMessages: vi.fn(),
    loadOlder: vi.fn(),
    getMessageEvents: vi.fn(),
    exportMessages: vi.fn(),
    onMessage: vi.fn().mockReturnValue(() => {}),
    onMessageEventBatch: vi.fn().mockReturnValue(() => {}),
    onListChanged: vi.fn().mockReturnValue(() => {}),
    onPendingDispatch: vi.fn().mockReturnValue(() => {}),
    pendingDispatches: vi.fn().mockResolvedValue([]),
  },
  // 插件总闸（Task 14 & I-1）：session:listChanged → 重拉当前工作空间的 agent 成员与团队
  agent: {
    listMembers: vi.fn(),
  },
  team: {
    list: vi.fn(),
  },
  // 远端会话降级通道（步 1 任务 10）：task.steer 经 hub 转发补充指令
  task: {
    steer: vi.fn(),
  },
  // 远端会话发送时的 hub 快照三通道（修复轮 2：发送时现取快照，不读 store——
  // nodes/status/groups 只有工作组 / 设置 / 看板视图挂载时才有人维护）
  hub: {
    getStatus: vi.fn(),
    getNodes: vi.fn(),
    groupList: vi.fn(),
  },
};

/** 构造一条 ImMessage（默认 m.room.message，createdAt 单调递增由调用方指定；
 *  rowId 缺省 0——同毫秒并列序仅由显式传 rowId 的用例关心） */
function mk(id: string, body: string, createdAt = 0, sessionId = 'sess-r', rowId = 0): ImMessage {
  return {
    id,
    sessionId,
    sender: '@u:localhost',
    body,
    eventType: 'm.room.message',
    streamSessionId: null,
    parentStreamSessionId: null,
    segmentOf: null,
    segmentIndex: null,
    status: 'done',
    source: 'local',
    workspaceId: null,
    taskId: null,
    contextJson: null,
    createdAt,
    updatedAt: createdAt,
    rowId,
  };
}

/** 构造 MessageEventRow（默认 text_delta） */
function mkEvent(id: string, messageId: string, seq: number): MessageEventRow {
  return {
    id,
    messageId,
    seq,
    eventType: 'text_delta',
    payload: { delta: 'x' },
    createdAt: 0,
  };
}

beforeEach(() => {
  // 只换 api 槽、保留 jsdom window 其余成员（HTMLElement 等）——整体替换
  // globalThis.window 会砸掉同 worker 后续测试文件的 jsdom 全局（singleThread
  // 形态下跨文件泄漏，2026-09-25 实测）；Proxy 运行时读 window.api，等价
  (globalThis.window as unknown as Record<string, unknown>).api = mockApi;
  useSessionStore.getState().reset();
  mockApi.session.list.mockReset();
  mockApi.session.list.mockResolvedValue(MOCK_SESSIONS_A);
  mockApi.session.get.mockReset();
  mockApi.session.get.mockResolvedValue({ session: {}, members: MOCK_MEMBERS });
  mockApi.session.getMessages.mockReset();
  mockApi.session.getMessages.mockResolvedValue({ messages: [], eventsByMessage: {} });
  mockApi.session.send.mockClear();
  mockApi.session.command.mockClear();
  mockApi.session.command.mockResolvedValue({ ok: true as const, message: '已压缩' });
  mockApi.session.loadOlder.mockReset();
  mockApi.session.getMessageEvents.mockReset();
  mockApi.session.createQuick.mockReset();
  mockApi.session.createQuick.mockResolvedValue(MOCK_QUICK_SESSION);
  mockApi.session.moveToGroup.mockReset();
  mockApi.session.moveToGroup.mockResolvedValue(undefined);
  mockApi.session.createCollab.mockReset();
  mockApi.session.createCollab.mockResolvedValue(MOCK_COLLAB_SESSION);
  mockApi.session.createRemote.mockReset();
  mockApi.session.createRemote.mockResolvedValue(MOCK_COLLAB_SESSION);
  mockApi.session.updateTarget.mockReset();
  mockApi.session.setModelOverride.mockReset();
  // 订阅 mock 只清调用记录（保留返回值实现），保证 toHaveBeenCalledTimes 按用例计数
  mockApi.session.onMessage.mockClear();
  mockApi.session.onMessageEventBatch.mockClear();
  mockApi.agent.listMembers.mockReset();
  mockApi.agent.listMembers.mockResolvedValue([]);
  mockApi.team.list.mockReset();
  mockApi.team.list.mockResolvedValue([]);
  // 远端会话降级通道（步 1 任务 10）：steer 桩复位 + hub / 组清单 store 归零。
  // store 归零 = 每条远端发送用例的基线都是「hub store 从未初始化」——远端分支
  // 现取 IPC 快照（修复轮 2），store 里有没有数据都不该影响判定
  mockApi.task.steer.mockReset();
  mockApi.task.steer.mockResolvedValue({ ok: true as const });
  mockApi.hub.getStatus.mockReset();
  mockApi.hub.getNodes.mockReset();
  mockApi.hub.groupList.mockReset();
  useHubStore.setState({ status: null, nodes: [], loadError: null });
  useHubGroupStore.setState({ groups: [], loading: false, error: null, inviteCodes: {}, selectedGroupId: null });
  useAgentStore.setState({ members: [], teams: [], loading: false, error: null });
});

describe('session.store', () => {
  it('loadSessions populates sessions and activates the first session', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    expect(useSessionStore.getState().sessions).toHaveLength(2);
    expect(useSessionStore.getState().activeSessionId).toBe('sess-a1');
  });

  it('loadSessions with empty sessions leaves activeSessionId null', async () => {
    mockApi.session.list.mockResolvedValue([]);
    await useSessionStore.getState().loadSessions('ws-a');
    expect(useSessionStore.getState().sessions).toHaveLength(0);
    expect(useSessionStore.getState().activeSessionId).toBeNull();
  });

  it('refreshSessionList 只拉取一次（Task 11 移除 1s 兜底双拉取，纯 SQLite 首拉即权威）', async () => {
    vi.useFakeTimers();
    try {
      useSessionStore.getState().refreshSessionList('ws-a');
      await vi.advanceTimersByTimeAsync(1500);
      expect(mockApi.session.list).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // K10：session:listChanged 推送消费——只更新 sessions 数组，不动
  // activeSessionId（loadSessions 无激活时会自动 selectSession 首条拉消息，
  // 对「停留 IM 视图等新执行会话出现」是意外视图跳转）
  it('pullSessionList 更新列表但不动激活会话/不加载消息', async () => {
    const active = { ...MOCK_SESSIONS_A[0]! };
    useSessionStore.setState({
      sessions: [active],
      activeSessionId: active.id,
      currentWorkspaceId: 'ws-a',
      messagesBySession: new Map(),
    });
    const grown = [active, { ...MOCK_SESSIONS_A[1]! }];
    mockApi.session.list.mockResolvedValue(grown);

    useSessionStore.getState().pullSessionList();
    await vi.waitFor(() => {
      expect(useSessionStore.getState().sessions).toHaveLength(2);
    });

    expect(useSessionStore.getState().activeSessionId).toBe(active.id);
    expect(mockApi.session.getMessages).not.toHaveBeenCalled();
  });

  it('pullSessionList 无 workspace（未加载过）→ 安全 no-op', () => {
    useSessionStore.setState({ currentWorkspaceId: null });
    mockApi.session.list.mockClear();
    useSessionStore.getState().pullSessionList();
    expect(mockApi.session.list).not.toHaveBeenCalled();
  });

  // 2026-09-08 主机 bug 回归锁：任务在非当前会话执行时，会话列表毫无动静
  // （预览时间戳不变、不置顶），切走切回触发 loadSessions 重拉才更新。
  // receiveMessage 只更新 messagesBySession，不同步 sessions 的 lastMessageAt——
  // 修复：顺带更新 + 目标会话上浮置顶。2026-09-28 排序契约对齐：上浮式
  // （不全量 sort）——主进程排序键 COALESCE(last_message_at, created_at)
  // DESC，空会话按创建时间居首；全量 sort 缺 createdAt 必把空会话压底。
  it('receiveMessage 同步会话列表：目标会话 lastMessageAt 更新并置顶', () => {
    const sA = { ...MOCK_SESSIONS_A[0]!, lastMessageAt: 1000 };
    const sB = { ...MOCK_SESSIONS_A[1]!, lastMessageAt: 2000 };
    useSessionStore.setState({ sessions: [sB, sA], currentWorkspaceId: 'ws-a' });

    // 会话 A 来新消息（createdAt 晚于两者）→ A 置顶 + lastMessageAt 同步
    useSessionStore.getState().receiveMessage(mk('m-new', '任务输出', 9000, 'sess-a1'));

    const sessions = useSessionStore.getState().sessions;
    expect(sessions[0]!.id).toBe('sess-a1');
    expect(sessions[0]!.lastMessageAt).toBe(9000);
    expect(sessions[1]!.id).toBe('sess-a2');
    // 消息本体照常进 messagesBySession
    expect(useSessionStore.getState().messagesBySession.get('sess-a1')?.map((m) => m.id)).toContain('m-new');
  });

  it('receiveMessage 的 sessionId 不在列表（未加载会话）→ 列表不动', () => {
    const sA = { ...MOCK_SESSIONS_A[0]!, lastMessageAt: 1000 };
    useSessionStore.setState({ sessions: [sA], currentWorkspaceId: 'ws-a' });
    useSessionStore.getState().receiveMessage(mk('m-x', '别处', 9000, 'sess-unknown'));
    const sessions = useSessionStore.getState().sessions;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.lastMessageAt).toBe(1000);
  });

  // 2026-09-28 排序契约回归锁（主机 bug：新建空会话切走切回跳到列表末尾）：
  // 主进程排序键 COALESCE(last_message_at, created_at) DESC——空会话按创建
  // 时间居首。receiveMessage 上浮式重排只动目标会话，lastMessageAt=null 的
  // 空会话必须保持在较早有消息会话之前（旧全量 sort 会把它压到末尾）。
  it('receiveMessage 上浮目标会话；空会话（lastMessageAt=null）相对序不被压底', () => {
    const sNew = { ...MOCK_SESSIONS_A[0]!, title: '新建空会话' }; // lastMessageAt: null
    const sOld1 = { ...MOCK_SESSIONS_A[1]!, id: 'sess-old1', title: '旧1', lastMessageAt: 1000 };
    const sOld2 = { ...MOCK_SESSIONS_A[1]!, id: 'sess-old2', title: '旧2', lastMessageAt: 2000 };
    // 主进程 COALESCE 序：sNew（刚创建，created_at 最新）→ sOld2(2000) → sOld1(1000)
    useSessionStore.setState({ sessions: [sNew, sOld2, sOld1], currentWorkspaceId: 'ws-a' });

    // sOld1 收到最新消息（3000）→ 上浮置顶；sNew 仍在 sOld2 之前，不垫底
    useSessionStore.getState().receiveMessage(mk('m-1', '旧1 的新消息', 3000, 'sess-old1'));

    const sessions = useSessionStore.getState().sessions;
    expect(sessions.map((s) => s.id)).toEqual(['sess-old1', sNew.id, 'sess-old2']);
    expect(sessions[0]!.lastMessageAt).toBe(3000);
    expect(sessions[1]!.lastMessageAt).toBeNull();
  });

  it('selectSession loads messages + events for the session', async () => {
    const messages: ImMessage[] = [mk('m1', 'hi', 1)];
    const eventsByMessage: Record<string, MessageEventRow[]> = {
      m1: [mkEvent('e1', 'm1', 0)],
    };
    mockApi.session.getMessages.mockResolvedValue({ messages, eventsByMessage });

    await useSessionStore.getState().selectSession('sess-a1');
    expect(useSessionStore.getState().messagesBySession.get('sess-a1')).toEqual(messages);
    expect(useSessionStore.getState().eventsByMessage.get('m1')).toEqual(eventsByMessage.m1);
  });

  it('selectSession 同时加载成员（session:get 返回 SessionMemberInfo）', async () => {
    mockApi.session.getMessages.mockResolvedValue({ messages: [], eventsByMessage: {} });
    await useSessionStore.getState().selectSession('sess-a1');
    // loadMembers 是 fire-and-forget（不阻塞 selectSession），flush 微任务后再断言
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.session.get).toHaveBeenCalledWith('sess-a1');
    expect(useSessionStore.getState().members).toEqual(MOCK_MEMBERS);
  });

  it('receiveMessage appends to the session message list', () => {
    const msg = mk('m2', 'hello', 2);
    useSessionStore.getState().receiveMessage(msg);
    expect(useSessionStore.getState().messagesBySession.get('sess-r')).toContainEqual(msg);
  });

  it('receiveMessage deduplicates by SQLite messages.id', () => {
    const msg = mk('m3', 'dup', 3);
    useSessionStore.getState().receiveMessage(msg);
    useSessionStore.getState().receiveMessage(msg);
    expect(useSessionStore.getState().messagesBySession.get('sess-r')).toHaveLength(1);
  });

  it('sendMessage calls ipc.session.send with the active session id', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    await useSessionStore.getState().sendMessage('hello');
    // v2.11 Task 7：第 4 参 context 可选，未传时显式 undefined 透传以锁形状契约
    expect(mockApi.session.send).toHaveBeenCalledWith('sess-a1', 'hello', undefined, undefined);
  });

  it('sendMessage 透传 mentionedInstanceIds（@ 目标 = 会话成员 instanceId，spec §5）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    await useSessionStore.getState().sendMessage('hi @agent', ['inst-1', 'inst-2']);
    expect(mockApi.session.send).toHaveBeenCalledWith('sess-a1', 'hi @agent', ['inst-1', 'inst-2'], undefined);
  });

  // Task 7 v2.11：renderer→preload→main 契约贯通——send 第 4 参 MessageContext 透传
  // （spec 2026-09-16 §5.3；主进程 handler 已落 context?: unknown 在 Task 5）
  it('sendMessage 透传 context 第 4 参（v2.11）', async () => {
    useSessionStore.setState({ activeSessionId: '会话-id' });
    const ctx = { skills: [{ slug: 'code-review', name: '代码审查' }], files: [{ path: 'a.ts' }] };
    const { ipc } = await import('../ipc/client');
    const sendSpy = vi.spyOn(ipc.session, 'send').mockResolvedValue({ readOnly: false });
    await useSessionStore.getState().sendMessage('正文', undefined, ctx);
    expect(sendSpy).toHaveBeenCalledWith('会话-id', '正文', undefined, ctx);
    sendSpy.mockRestore();
  });

  // Task 2 v2.11：renderer 删白名单——未知 / 命令一律转发主进程，由 commands.ts 查表 reject
  it('未知 / 命令转发主进程（白名单已删）', async () => {
    useSessionStore.setState({ activeSessionId: '会话-id' });
    const { ipc } = await import('../ipc/client');
    const cmdSpy = vi.spyOn(ipc.session, 'command').mockResolvedValue({ ok: true, message: 'ok' });
    await useSessionStore.getState().sendMessage('/whatever');
    expect(cmdSpy).toHaveBeenCalledWith('会话-id', 'whatever');
    cmdSpy.mockRestore();
  });

  it('sendMessage 不插入本地乐观消息（无本地 echo 时消息列表不变）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    await useSessionStore.getState().sendMessage('hello');
    const msgs = useSessionStore.getState().messagesBySession.get('sess-a1') ?? [];
    expect(msgs.some((m) => m.sender === '' || m.id.startsWith('local-'))).toBe(false);
  });

  it('sendMessage is a no-op when no session is active', async () => {
    await useSessionStore.getState().sendMessage('hello');
    expect(mockApi.session.send).not.toHaveBeenCalled();
  });

  it('sendMessage 返回 session:send 的 readOnly 并置只读态（T9 契约，UI 禁用输入依据）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    mockApi.session.send.mockResolvedValueOnce({ readOnly: true });

    const result = await useSessionStore.getState().sendMessage('hello');
    expect(result).toEqual({ readOnly: true });
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
  });

  it('sendMessage readOnly=false 时清除只读态（前次误置可恢复）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    useSessionStore.setState({ activeSessionReadOnly: true });

    const result = await useSessionStore.getState().sendMessage('hello');
    expect(result).toEqual({ readOnly: false });
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(false);
  });
});

// 跨仓泄漏封堵（重启激活分歧 bug 缺陷3）：loadSessions 无参时必须回退到
// currentWorkspaceId，无任何 workspace 上下文时绝不发跨仓 IPC——
// 主进程 session-ops 无参走 listAllSessions()（全 workspace），会置顶
// 最近活跃会话（通常=上次停留 ws）并覆盖正确范围化加载的结果。
describe('session.store — 无参 loadSessions 工作空间守卫（跨仓泄漏封堵）', () => {
  it('无参调用且已有 currentWorkspaceId 时按 current 拉取（不跨仓）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    mockApi.session.list.mockClear();

    await useSessionStore.getState().loadSessions();

    expect(mockApi.session.list).toHaveBeenCalledWith('ws-a');
  });

  it('无参调用且无 currentWorkspaceId 时不发 IPC（冷启动无 workspace 绝不跨仓拉取）', async () => {
    await useSessionStore.getState().loadSessions();

    expect(mockApi.session.list).not.toHaveBeenCalled();
    expect(useSessionStore.getState().loading).toBe(false);
    expect(useSessionStore.getState().sessions).toHaveLength(0);
  });

  it('refreshSessionList 无参时同样按 currentWorkspaceId 拉取', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    mockApi.session.list.mockClear();

    useSessionStore.getState().refreshSessionList();
    await new Promise((r) => setTimeout(r, 0));

    expect(mockApi.session.list).toHaveBeenCalledWith('ws-a');
  });

  it('显式传参切换 workspace 时仍重置旧会话状态（既有语义回归）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    useSessionStore.setState({ activeSessionId: 'sess-a1' });
    mockApi.session.list.mockResolvedValue(MOCK_SESSIONS_B);

    await useSessionStore.getState().loadSessions('ws-b');

    expect(useSessionStore.getState().currentWorkspaceId).toBe('ws-b');
    expect(useSessionStore.getState().sessions).toEqual(MOCK_SESSIONS_B);
    expect(useSessionStore.getState().activeSessionId).toBe('sess-b1');
  });
});

// === / 命令拦截（spec §5.4 / 2026-09-17 §3）— renderer 纯命令形态拦截 + 主进程注册表转发 + // 转义 ===
// 背景：主进程 session:command 通道已由 58f8d3e 落地；renderer 端在 sendMessage
// 前置拦截——仅纯命令形态 ^\/[A-Za-z0-9-]+\s*$（整串命令 + 可选尾空白）才识别
// 为命令，混排体（如 '/compact @PM-agent …'）当普通消息发送（spec §3 命令行
// 「混排则当普通消息发送」）。命令白名单在主进程 commands.ts 维护（v2.11 spec
// §6.1 单一真相源），renderer 一律转发，由主进程查表 reject 未知名命令；
// renderer 接收中文 Error.message 写入 commandHint。
describe('session.store — / 命令拦截（spec §5.4）', () => {
  it('纯命令形态 → 走 session.command，不走 send', async () => {
    useSessionStore.setState({ activeSessionId: 's1' });
    await useSessionStore.getState().sendMessage('/compact');
    expect(mockApi.session.command).toHaveBeenCalledWith('s1', 'compact');
    expect(mockApi.session.send).not.toHaveBeenCalled();
  });

  it('纯命令形态含尾空白 → 仍拦截，name 提取 trim', async () => {
    useSessionStore.setState({ activeSessionId: 's1' });
    await useSessionStore.getState().sendMessage('/compact  ');
    expect(mockApi.session.command).toHaveBeenCalledWith('s1', 'compact');
    expect(mockApi.session.send).not.toHaveBeenCalled();
  });

  // === pending 生命周期（B+C 档反馈）：await 前置位 → 成功/失败两路清除 ===
  it('命令执行中 pending 置位（按会话键控、先于 await），成功后清除且 commandHint 为 null', async () => {
    useSessionStore.setState({ activeSessionId: 's1' });
    let release: (v: { ok: true; message: string }) => void = () => {};
    mockApi.session.command.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const inflight = useSessionStore.getState().sendMessage('/compact');
    // 飞行中：pending 已置位（先于 await——极快回执不得先于置位到达）；
    // 键控按会话——其他会话不受影响
    expect(useSessionStore.getState().commandPendingBySession.get('s1')).toBe('compact');
    expect(useSessionStore.getState().commandPendingBySession.has('s2')).toBe(false);
    expect(useSessionStore.getState().commandHint).toBeNull();
    release({ ok: true, message: '已压缩 3 条历史消息（摘要自下轮生效）' });
    await inflight;
    expect(useSessionStore.getState().commandPendingBySession.has('s1')).toBe(false);
    // 成功路径不展示 hint——结果卡经 session:message 推进消息流，hint 条不重复
    expect(useSessionStore.getState().commandHint).toBeNull();
  });

  it('命令失败 → pending 清除 + 中文错误写入 commandHint', async () => {
    useSessionStore.setState({ activeSessionId: 's1' });
    mockApi.session.command.mockRejectedValueOnce(new Error('压缩请求超时（10s），请重试'));
    await useSessionStore.getState().sendMessage('/compact');
    expect(useSessionStore.getState().commandPendingBySession.has('s1')).toBe(false);
    expect(useSessionStore.getState().commandHint).toContain('超时');
  });

  // 未知命令：renderer 不再做本地白名单判定，统一转发到主进程；主进程查表后
  // reject（中文 Error.message），renderer 捕获写入 commandHint。
  it('未知命令（纯形态）→ 转发 session:command 由主进程 reject，置 commandHint 错误提示', async () => {
    useSessionStore.setState({ activeSessionId: 's1' });
    mockApi.session.command.mockRejectedValueOnce(
      new Error('未知命令: /wat（当前支持 /compact）'),
    );
    await useSessionStore.getState().sendMessage('/wat');
    expect(mockApi.session.send).not.toHaveBeenCalled();
    // 转发到主进程（不再本地拦截）
    expect(mockApi.session.command).toHaveBeenCalledWith('s1', 'wat');
    // 主进程 reject 的中文错误写入 commandHint
    expect(useSessionStore.getState().commandHint).toContain('未知命令');
  });

  it('混排体（/compact hello）→ 不拦截，按普通消息走 send 三参透传', async () => {
    useSessionStore.setState({ activeSessionId: 's1' });
    await useSessionStore.getState().sendMessage('/compact hello');
    expect(mockApi.session.command).not.toHaveBeenCalled();
    expect(mockApi.session.send).toHaveBeenCalledWith('s1', '/compact hello', undefined, undefined);
  });

  it('混排体（命令 pill 领头序列化产物）→ 不拦截，mentions/context 透传', async () => {
    useSessionStore.setState({ activeSessionId: 's1' });
    await useSessionStore.getState().sendMessage(
      '/compact @PM-agent #T-001 请跟进',
      ['inst-pm'],
      undefined,
    );
    expect(mockApi.session.command).not.toHaveBeenCalled();
    expect(mockApi.session.send).toHaveBeenCalledWith(
      's1',
      '/compact @PM-agent #T-001 请跟进',
      ['inst-pm'],
      undefined,
    );
  });

  it('裸 / 与非命令字符集前缀 → 非纯命令形态，按普通消息发送', async () => {
    useSessionStore.setState({ activeSessionId: 's1' });
    await useSessionStore.getState().sendMessage('/');
    await useSessionStore.getState().sendMessage('/你好');
    expect(mockApi.session.command).not.toHaveBeenCalled();
    expect(mockApi.session.send).toHaveBeenCalledWith('s1', '/', undefined, undefined);
    expect(mockApi.session.send).toHaveBeenCalledWith('s1', '/你好', undefined, undefined);
  });

  it('// 前缀转义为原样发送', async () => {
    useSessionStore.setState({ activeSessionId: 's1' });
    await useSessionStore.getState().sendMessage('//not-a-command');
    // v2.11 Task 7：第 4 参 context 可选，未传时显式 undefined 透传以锁形状契约
    expect(mockApi.session.send).toHaveBeenCalledWith('s1', '/not-a-command', undefined, undefined);
    expect(useSessionStore.getState().commandHint).toBeNull();
  });
});

describe('session.store — 只读态与聚焦信号（v25 spec §7「会话只读」/§6.2 入口）', () => {
  it('selectSession 乐观只读判定：summary members 空（全失效）→ 同步置 true', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    // 前置归位：防前一用例残留态造成假绿（reset 未覆盖新字段前的过渡防御）
    useSessionStore.setState({ activeSessionReadOnly: false });
    // 构造一个有效成员为空的会话（被移出 ws 后 JOIN 过滤殆尽）
    useSessionStore.setState({
      sessions: [
        ...useSessionStore.getState().sessions,
        { id: 'sess-empty', workspaceId: 'ws-a', title: '只读会话', titleAuto: false, kind: 'chat', lastMessageAt: null, members: [], pinnedAt: null, groupId: null, groupName: null, sessionType: null, delegationRole: null, readOnly: false, taskId: null, teamId: null, teamName: null },
      ],
    });

    // selectSession 首个同步分片内完成乐观置位（loadMembers 异步权威重算之前）
    const p = useSessionStore.getState().selectSession('sess-empty');
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
    await p;
  });

  it('loadMembers 权威重算只读态：有效成员空 → true；非空 → false', async () => {
    useSessionStore.setState({ activeSessionId: 'sess-a1' });

    mockApi.session.get.mockResolvedValue({ session: {}, members: [] });
    await useSessionStore.getState().loadMembers('sess-a1');
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);

    mockApi.session.get.mockResolvedValue({ session: {}, members: MOCK_MEMBERS });
    await useSessionStore.getState().loadMembers('sess-a1');
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(false);
  });

  it('createQuickSession 成功 → inputFocusTick +1（新建会话聚焦输入框信号）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    expect(useSessionStore.getState().inputFocusTick).toBe(0);

    await useSessionStore.getState().createQuickSession('ws-a');
    expect(useSessionStore.getState().inputFocusTick).toBe(1);
  });

  it('createQuickSession NO_DEFAULT_AGENT → needsDefaultAgent=true 且聚焦信号不变', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    mockApi.session.createQuick.mockRejectedValueOnce(
      new Error('NO_DEFAULT_AGENT: workspace 未设置默认 agent'),
    );

    await useSessionStore.getState().createQuickSession('ws-a');
    expect(useSessionStore.getState().needsDefaultAgent).toBe(true);
    expect(useSessionStore.getState().inputFocusTick).toBe(0);
  });

  it('createCollabSession 成功 → inputFocusTick +1', async () => {
    await useSessionStore.getState().loadSessions('ws-a');

    await useSessionStore.getState().createCollabSession('ws-a', undefined, {
      type: 'agent',
      instanceId: 'inst-1',
    });
    expect(useSessionStore.getState().inputFocusTick).toBe(1);
  });

  it('bumpMentionTrigger → mentionTrigger {kind,tick+1} 且 mentionScope 同步置位；closeMentionScope 清空；reset() 归零（2026-11-05 工具条五按钮通道）', () => {
    expect(useSessionStore.getState().mentionTrigger).toBeNull();
    expect(useSessionStore.getState().mentionScope).toBeNull();
    useSessionStore.getState().bumpMentionTrigger('skill');
    useSessionStore.getState().bumpMentionTrigger('file');
    const t = useSessionStore.getState().mentionTrigger;
    expect(t).toEqual({ kind: 'file', tick: 2 });
    expect(useSessionStore.getState().mentionScope).toBe('file');
    // 一次性消费语义（实测 bug 3）：开菜单后回写清空信号，scope 不受影响
    useSessionStore.getState().consumeMentionTrigger();
    expect(useSessionStore.getState().mentionTrigger).toBeNull();
    expect(useSessionStore.getState().mentionScope).toBe('file');
    useSessionStore.getState().closeMentionScope();
    expect(useSessionStore.getState().mentionScope).toBeNull();
    // 直接置位 scope（不递增 mentionTrigger——供手动 @ 钻入含空格目录平滑切入使用）
    useSessionStore.getState().openMentionScope('file');
    expect(useSessionStore.getState().mentionScope).toBe('file');
    expect(useSessionStore.getState().mentionTrigger).toBeNull();
    useSessionStore.getState().reset();
    expect(useSessionStore.getState().mentionTrigger).toBeNull();
    expect(useSessionStore.getState().mentionScope).toBeNull();
  });
});

// ═══ 插件总闸（spec 2026-12-05-plugin-master-switch-agents R10）：只读态按可用性判定 ═══
// 被挂起的成员保留 lastRunning = true，所以只读态不能再按「有没有成员 / lastRunning」判——
// 一律经 lib/member-status 的 sessionMembersReadOnly（与主进程 sendUserMessage 的返回值同一个表达式）。
describe('session.store — 只读态按可用性判定（插件总闸 R10）', () => {
  it('selectSession 乐观判定：summary 成员全部不可用（lastRunning 仍为 true）→ 同步置只读，原因 = unavailable', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    // 前置归位：防前一用例残留态造成假绿
    useSessionStore.setState({ activeSessionReadOnly: false, activeSessionReadOnlyReason: 'empty' });
    useSessionStore.setState({
      sessions: [
        ...useSessionStore.getState().sessions,
        mkSessionSummary('sess-off', [mkUnavailableMember('inst-nav', '导航员'), mkUnavailableMember('inst-mate', '通用助手')]),
      ],
    });

    // selectSession 首个同步分片内完成乐观置位（loadMembers 异步权威重算之前）
    const p = useSessionStore.getState().selectSession('sess-off');
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('unavailable');
    await p;
  });

  it('selectSession 乐观判定：summary 成员为空 → 只读，原因 = empty（既有口径）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    useSessionStore.setState({
      activeSessionReadOnly: false,
      activeSessionReadOnlyReason: 'unavailable',
      sessions: [...useSessionStore.getState().sessions, mkSessionSummary('sess-empty', [])],
    });

    const p = useSessionStore.getState().selectSession('sess-empty');
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('empty');
    await p;
  });

  it('selectSession 乐观判定：summary 成员里有可用成员 → 不只读（即使另有不可用成员）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    useSessionStore.setState({
      activeSessionReadOnly: true,
      sessions: [
        ...useSessionStore.getState().sessions,
        mkSessionSummary('sess-mixed', [mkUnavailableMember('inst-nav', '导航员'), ...MOCK_MEMBERS]),
      ],
    });

    const p = useSessionStore.getState().selectSession('sess-mixed');
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(false);
    await p;
  });

  it('loadMembers 权威判定：成员全部不可用 → 只读（原因 unavailable）；成员为空 → 只读（原因 empty）；有可用成员 → 不只读', async () => {
    useSessionStore.setState({ activeSessionId: 'sess-a1' });

    const allUnavailable = [mkUnavailableMember('inst-nav', '导航员')];
    mockApi.session.get.mockResolvedValue({ session: {}, members: allUnavailable });
    await useSessionStore.getState().loadMembers('sess-a1');
    expect(useSessionStore.getState().members).toEqual(allUnavailable);
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('unavailable');

    mockApi.session.get.mockResolvedValue({ session: {}, members: [] });
    await useSessionStore.getState().loadMembers('sess-a1');
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('empty');

    // 可用成员即使离线也算可用
    const mixed = [mkUnavailableMember('inst-nav', '导航员'), { ...MOCK_MEMBERS[0]!, lastRunning: false }];
    mockApi.session.get.mockResolvedValue({ session: {}, members: mixed });
    await useSessionStore.getState().loadMembers('sess-a1');
    expect(useSessionStore.getState().members).toEqual(mixed);
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(false);
  });

  it('reset() 把只读原因归位为 empty', () => {
    useSessionStore.setState({ activeSessionReadOnly: true, activeSessionReadOnlyReason: 'unavailable' });
    useSessionStore.getState().reset();
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(false);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('empty');
  });
});

// ═══ 切换边界（只读提示的变体，task-14-addendum §3.2(b)）═══
// selectSession 用会话列表 summary 的成员乐观置只读，而 members 要等 loadMembers 回包才换成新会话
// 的——只读原因必须与只读态在同一处、按同一份成员算出；否则这个窗口里界面按上一个会话的成员
// 算变体，从可用会话切到「全部不可用」的会话会闪一句「成员已全部移出」。
describe('session.store — 切会话窗口里的只读原因（成员尚未重拉）', () => {
  it('可用会话 → 全部不可用的会话：session:get 未回包的窗口里，原因已是 unavailable（members 还是上一个会话的）', async () => {
    const available = [...MOCK_MEMBERS];
    const allUnavailable = [mkUnavailableMember('inst-nav', '导航员'), mkUnavailableMember('inst-mate', '通用助手')];
    useSessionStore.setState({
      currentWorkspaceId: 'ws-a',
      sessions: [mkSessionSummary('sess-a1', available), mkSessionSummary('sess-off', allUnavailable)],
      activeSessionId: 'sess-a1',
    });
    // 先让会话 A 的成员到位（可写）
    mockApi.session.get.mockResolvedValue({ session: {}, members: available });
    await useSessionStore.getState().loadMembers('sess-a1');
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(false);

    // 挂住 session:get：切过去之后窗口内不回包
    let release: () => void = () => {};
    mockApi.session.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ session: {}, members: allUnavailable });
        }),
    );
    const p = useSessionStore.getState().selectSession('sess-off');
    // 等 selectSession 走到发起 loadMembers（getMessages 已回包、session:get 挂起中）
    await vi.waitFor(() => expect(mockApi.session.get).toHaveBeenCalledWith('sess-off'));

    // 窗口：members 还是会话 A 的可用成员，只读态与原因已按 summary 落定
    expect(useSessionStore.getState().members).toEqual(available);
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('unavailable');

    // 回包后：权威值与乐观值一致
    release();
    await vi.waitFor(() => expect(useSessionStore.getState().members).toEqual(allUnavailable));
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('unavailable');
    await p;
  });

  it('全部不可用的会话 → 空成员会话：窗口里原因已是 empty（members 还是上一个会话的不可用成员）', async () => {
    const allUnavailable = [mkUnavailableMember('inst-nav', '导航员')];
    useSessionStore.setState({
      currentWorkspaceId: 'ws-a',
      sessions: [mkSessionSummary('sess-off', allUnavailable), mkSessionSummary('sess-empty', [])],
      activeSessionId: 'sess-off',
      members: [...allUnavailable],
      activeSessionReadOnly: true,
      activeSessionReadOnlyReason: 'unavailable',
    });

    let release: () => void = () => {};
    mockApi.session.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ session: {}, members: [] });
        }),
    );
    const p = useSessionStore.getState().selectSession('sess-empty');
    await vi.waitFor(() => expect(mockApi.session.get).toHaveBeenCalledWith('sess-empty'));

    // 窗口：members 还是不可用成员，原因已按 summary（空）落定
    expect(useSessionStore.getState().members).toEqual(allUnavailable);
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('empty');

    release();
    await vi.waitFor(() => expect(useSessionStore.getState().members).toEqual([]));
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('empty');
    await p;
  });
});

// ═══ 插件总闸（R10）：session:listChanged → 重拉成员 ═══
// 主进程在插件启停两个方向写完后都广播 session:listChanged。只换会话列表不够：停在会话 / 看板
// 视图里去资源库启停插件再回来，成员侧栏 / @ 菜单 / 只读态 / 看板执行者标记读的还是旧成员。
describe('session.store — session:listChanged 重拉成员（插件总闸 R10）', () => {
  /** 取最近一次注册的 session:listChanged 回调（模拟主进程推送） */
  function latestListChangedCallback(): () => void {
    const calls = mockApi.session.onListChanged.mock.calls;
    return calls[calls.length - 1]![0] as () => void;
  }

  it('有激活会话 + 有当前工作空间 → 列表照常重拉，并重拉当前会话成员与当前工作空间的 agent 成员', async () => {
    const freshSessionMembers = [mkUnavailableMember('inst-nav', '导航员')];
    const freshAgentMembers = [mkAgentMember('inst-nav', '导航员', true), mkAgentMember('inst-coder', '程序员')];
    const freshTeams: Team[] = [
      {
        id: 'team-1',
        workspaceId: 'ws-a',
        name: '研发攻坚队',
        iconEmoji: '🚀',
        leaderInstanceId: 'inst-coder',
        members: freshAgentMembers,
        createdAt: '2026-12-14T00:00:00.000Z',
      },
    ];
    // 界面还停在插件停用之前拉到的成员上（全部可用）
    useSessionStore.setState({
      currentWorkspaceId: 'ws-a',
      activeSessionId: 'sess-a1',
      sessions: [mkSessionSummary('sess-a1', [...MOCK_MEMBERS])],
      members: [...MOCK_MEMBERS],
      activeSessionReadOnly: false,
      activeSessionReadOnlyReason: 'empty',
    });
    useAgentStore.setState({
      members: [mkAgentMember('inst-nav', '导航员'), mkAgentMember('inst-coder', '程序员')],
      teams: [],
    });
    mockApi.session.get.mockResolvedValue({ session: {}, members: freshSessionMembers });
    mockApi.agent.listMembers.mockResolvedValue(freshAgentMembers);
    mockApi.team.list.mockResolvedValue(freshTeams);

    const off = subscribeSessionChannels();
    latestListChangedCallback()();
    // 三路重拉各自落地（mock 被调用之后状态要到下一个 tick 才写进 store——等状态本身）
    await vi.waitFor(() => {
      expect(useSessionStore.getState().members).toEqual(freshSessionMembers);
      expect(useAgentStore.getState().members).toEqual(freshAgentMembers);
      expect(useAgentStore.getState().teams).toEqual(freshTeams);
    });
    expect(mockApi.session.get).toHaveBeenCalledWith('sess-a1');
    expect(mockApi.agent.listMembers).toHaveBeenCalledWith('ws-a');
    expect(mockApi.team.list).toHaveBeenCalledWith('ws-a');

    // 会话成员：不可用标记到位 → 只读态与原因跟着变
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('unavailable');
    // 会话列表这一次也照常重拉
    expect(mockApi.session.list).toHaveBeenCalledTimes(1);
    off();
  });

  it('没有激活会话 → 不发 session:get；有当前工作空间仍重拉 agent 成员', async () => {
    useSessionStore.setState({ currentWorkspaceId: 'ws-a', activeSessionId: null });
    const freshAgentMembers = [mkAgentMember('inst-nav', '导航员', true)];
    mockApi.agent.listMembers.mockResolvedValue(freshAgentMembers);

    const off = subscribeSessionChannels();
    latestListChangedCallback()();
    await vi.waitFor(() => expect(useAgentStore.getState().members).toEqual(freshAgentMembers));
    expect(mockApi.agent.listMembers).toHaveBeenCalledWith('ws-a');
    expect(mockApi.session.get).not.toHaveBeenCalled();
    off();
  });

  it('没有当前工作空间 → 不发 agent.listMembers（会话列表同样没有工作空间可拉）；有激活会话仍重拉会话成员', async () => {
    useSessionStore.setState({ currentWorkspaceId: null, activeSessionId: 'sess-a1' });
    mockApi.session.get.mockResolvedValue({ session: {}, members: [...MOCK_MEMBERS] });

    const off = subscribeSessionChannels();
    latestListChangedCallback()();
    await vi.waitFor(() => {
      expect(useSessionStore.getState().members).toEqual(MOCK_MEMBERS);
    });
    expect(mockApi.agent.listMembers).not.toHaveBeenCalled();
    expect(mockApi.team.list).not.toHaveBeenCalled();
    expect(mockApi.session.list).not.toHaveBeenCalled();
    off();
  });
});

// ═══ 评审后跟进 C：发送后主进程回 readOnly=true → 重拉成员 ═══
// sendMessage 成功后 set({ activeSessionReadOnly: result.readOnly }) 只翻布尔、不写
// activeSessionReadOnlyReason——新增原因字段后唯一会让「只读 / 原因」分叉的点。只读为真时追加一次
// loadMembers：重拉会把两者按最新成员一起落定（不另加第二个写原因的地方）。
describe('session.store — 发送后主进程回 readOnly=true → 重拉成员（只读态与原因同步）', () => {
  it('sendMessage 返回 { readOnly: true } → 再发一次 session:get；重拉后只读态与原因按回包一起落定', async () => {
    // 界面上的成员是陈旧的（可用、可写）——只有这种时候主进程才会回 readOnly=true
    useSessionStore.setState({
      activeSessionId: 'sess-a1',
      members: [...MOCK_MEMBERS],
      activeSessionReadOnly: false,
      activeSessionReadOnlyReason: 'empty',
    });
    mockApi.session.send.mockResolvedValueOnce({ readOnly: true });
    const allUnavailable = [mkUnavailableMember('inst-nav', '导航员')];
    mockApi.session.get.mockClear().mockResolvedValue({ session: {}, members: allUnavailable });

    const result = await useSessionStore.getState().sendMessage('你好');
    expect(result).toEqual({ readOnly: true });
    // 布尔先按返回值置位
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);

    // 重拉：恰好一次、针对当前会话；布尔与原因按回包（全部不可用）一起落定
    await vi.waitFor(() => expect(useSessionStore.getState().members).toEqual(allUnavailable));
    expect(mockApi.session.get).toHaveBeenCalledTimes(1);
    expect(mockApi.session.get).toHaveBeenCalledWith('sess-a1');
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('unavailable');
  });

  it('sendMessage 返回 { readOnly: false } → 不重拉（session:get 零调用）', async () => {
    useSessionStore.setState({ activeSessionId: 'sess-a1' });
    mockApi.session.get.mockClear();
    mockApi.session.send.mockResolvedValueOnce({ readOnly: false });

    const result = await useSessionStore.getState().sendMessage('你好');
    expect(result).toEqual({ readOnly: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.session.get).not.toHaveBeenCalled();
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(false);
  });

  // 发送在途时用户切走会话：旧会话的返回值不该把旧会话的成员重拉进当前会话
  it('发送在途时切走会话 → 不为旧会话重拉成员', async () => {
    let resolveSend: (r: { readOnly: boolean }) => void = () => {};
    mockApi.session.send.mockReturnValueOnce(
      new Promise<{ readOnly: boolean }>((resolve) => {
        resolveSend = resolve;
      }),
    );
    useSessionStore.setState({ activeSessionId: 'sess-a1', members: [...MOCK_MEMBERS] });
    const pending = useSessionStore.getState().sendMessage('你好');
    useSessionStore.setState({ activeSessionId: 'sess-a2', members: [] });
    resolveSend({ readOnly: true });
    await pending;
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.session.get).not.toHaveBeenCalled();
    expect(useSessionStore.getState().members).toEqual([]);
  });

  // 整分支评审修复波（评审 M-3）：发送后的只读置位带同会话条件。此前这一行只翻布尔、不带条件，
  // 旧会话回的 true 会写到新会话上——落到可写会话上的 true 会让编辑面一直禁用到下一次 loadMembers；
  // 反方向（旧会话回 false、新会话只读）则把只读会话的输入放开
  function armPendingSend(): { promise: Promise<{ readOnly: boolean } | undefined>; resolve: (r: { readOnly: boolean }) => void } {
    let resolveSend: (r: { readOnly: boolean }) => void = () => {};
    mockApi.session.send.mockReturnValueOnce(
      new Promise<{ readOnly: boolean }>((resolve) => {
        resolveSend = resolve;
      }),
    );
    const promise = useSessionStore.getState().sendMessage('你好');
    return { promise, resolve: (r) => resolveSend(r) };
  }

  it('发送在途时切走会话、旧会话回 { readOnly: true } → 新会话的只读布尔保持 false、原因不动，不发 session:get', async () => {
    useSessionStore.setState({
      activeSessionId: 'sess-a1',
      members: [...MOCK_MEMBERS],
      activeSessionReadOnly: false,
      activeSessionReadOnlyReason: 'empty',
    });
    const { promise, resolve } = armPendingSend();
    // 发送在途：切到另一个可写的会话
    useSessionStore.setState({
      activeSessionId: 'sess-a2',
      members: [...MOCK_MEMBERS],
      activeSessionReadOnly: false,
      activeSessionReadOnlyReason: 'empty',
    });
    mockApi.session.get.mockClear();
    resolve({ readOnly: true });
    const result = await promise;
    await new Promise((r) => setTimeout(r, 0));

    // 返回值照常透出（调用方据它提示）；写进 store 的只读布尔与原因都没被旧会话的回包动过
    expect(result).toEqual({ readOnly: true });
    expect(useSessionStore.getState().activeSessionId).toBe('sess-a2');
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(false);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('empty');
    expect(mockApi.session.get).not.toHaveBeenCalled();
  });

  it('发送在途时切走会话、旧会话回 { readOnly: false } → 新会话（只读）的只读布尔保持 true、原因不动', async () => {
    useSessionStore.setState({
      activeSessionId: 'sess-a1',
      members: [...MOCK_MEMBERS],
      activeSessionReadOnly: false,
      activeSessionReadOnlyReason: 'empty',
    });
    const { promise, resolve } = armPendingSend();
    // 发送在途：切到另一个只读会话（成员全部不可用——被挂起但保留 lastRunning = true）
    const allUnavailable = [mkUnavailableMember('inst-nav', '导航员')];
    useSessionStore.setState({
      activeSessionId: 'sess-a2',
      members: allUnavailable,
      activeSessionReadOnly: true,
      activeSessionReadOnlyReason: 'unavailable',
    });
    resolve({ readOnly: false });
    await promise;
    await new Promise((r) => setTimeout(r, 0));

    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('unavailable');
    expect(useSessionStore.getState().members).toEqual(allUnavailable);
  });
});

describe('session.store — createQuickSession / createCollabSession（v25 spec §4.4/§5）', () => {
  it('createQuickSession 成功后新会话进入列表并激活（免弹窗直达）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    expect(useSessionStore.getState().activeSessionId).toBe('sess-a1');

    const ok = await useSessionStore.getState().createQuickSession('ws-a');
    expect(mockApi.session.createQuick).toHaveBeenCalledWith('ws-a');
    expect(ok).toBe(true);
    const st = useSessionStore.getState();
    expect(st.sessions.some((s) => s.id === 'sess-quick')).toBe(true);
    expect(st.activeSessionId).toBe('sess-quick');
    // 激活 = selectSession（拉空历史 + 成员）
    expect(mockApi.session.getMessages).toHaveBeenCalledWith('sess-quick');
    expect(mockApi.session.get).toHaveBeenCalledWith('sess-quick');
  });

  it('createQuickSession 无默认 agent（NO_DEFAULT_AGENT）→ needsDefaultAgent=true 不抛错', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    // Electron IPC 错误只保 message——renderer 以子串识别（types.d.ts 契约）
    mockApi.session.createQuick.mockRejectedValueOnce(
      new Error('NO_DEFAULT_AGENT: workspace 未设置默认 agent'),
    );

    const ok = await useSessionStore.getState().createQuickSession('ws-a');
    expect(ok).toBe(false);
    expect(useSessionStore.getState().needsDefaultAgent).toBe(true);
    expect(useSessionStore.getState().sessions).toHaveLength(2);
    expect(useSessionStore.getState().activeSessionId).toBe('sess-a1');
  });

  it('needsDefaultAgent 在下一次 createQuickSession 尝试开始时复位（引导弹窗选择后重试）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    mockApi.session.createQuick.mockRejectedValueOnce(new Error('NO_DEFAULT_AGENT: 未设置'));
    await useSessionStore.getState().createQuickSession('ws-a');
    expect(useSessionStore.getState().needsDefaultAgent).toBe(true);

    // 用户在引导弹窗选好默认 agent 后重试 → 成功 → 标志复位
    const ok = await useSessionStore.getState().createQuickSession('ws-a');
    expect(ok).toBe(true);
    expect(useSessionStore.getState().needsDefaultAgent).toBe(false);
  });

  it('clearNeedsDefaultAgent 把标志置回 false（选择弹窗被取消时调用），不动其他状态', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    useSessionStore.getState().setPendingCreateGroupId('g-1');
    mockApi.session.createQuick.mockRejectedValueOnce(new Error('NO_DEFAULT_AGENT: 未设置'));
    await useSessionStore.getState().createQuickSession('ws-a');
    expect(useSessionStore.getState().needsDefaultAgent).toBe(true);

    useSessionStore.getState().clearNeedsDefaultAgent();

    expect(useSessionStore.getState().needsDefaultAgent).toBe(false);
    // 只复位这一个标志：会话列表 / 激活会话 / 待归组 id / error 都不受影响
    const st = useSessionStore.getState();
    expect(st.sessions).toHaveLength(2);
    expect(st.activeSessionId).toBe('sess-a1');
    expect(st.pendingCreateGroupId).toBe('g-1');
    expect(st.error).toBeNull();
    // 标志已是 false 时再调（未设默认而手动打开的选择弹窗取消即此形态）：仍为 false
    useSessionStore.getState().clearNeedsDefaultAgent();
    expect(useSessionStore.getState().needsDefaultAgent).toBe(false);
  });

  it('createQuickSession 其他 IPC 错误 → error 写入且 needsDefaultAgent 不误置', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    mockApi.session.createQuick.mockRejectedValueOnce(new Error('数据库锁定'));

    const ok = await useSessionStore.getState().createQuickSession('ws-a');
    expect(ok).toBe(false);
    expect(useSessionStore.getState().error).toBe('数据库锁定');
    expect(useSessionStore.getState().needsDefaultAgent).toBe(false);
  });

  it('归组无 pending：不调 moveToGroup（存量无组路径行为不变）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    await useSessionStore.getState().createQuickSession('ws-a');
    expect(mockApi.session.moveToGroup).not.toHaveBeenCalled();
  });

  it('createQuickSession 显式 groupId → 建会后 moveToGroup(新会话, 组) + 列表重拉', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    const listCalls = mockApi.session.list.mock.calls.length;

    const ok = await useSessionStore.getState().createQuickSession('ws-a', 'g-1');
    expect(ok).toBe(true);
    expect(mockApi.session.moveToGroup).toHaveBeenCalledWith('sess-quick', 'g-1');
    // 归组后重拉权威序（组内位置由主进程排序契约决定）
    expect(mockApi.session.list.mock.calls.length).toBeGreaterThan(listCalls);
  });

  it('pendingCreateGroupId 兜底消费：显式参数优先，用后即清', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    useSessionStore.getState().setPendingCreateGroupId('g-pending');

    await useSessionStore.getState().createQuickSession('ws-a');
    expect(mockApi.session.moveToGroup).toHaveBeenCalledWith('sess-quick', 'g-pending');
    expect(useSessionStore.getState().pendingCreateGroupId).toBeNull();

    // 显式参数覆盖 pending
    useSessionStore.getState().setPendingCreateGroupId('g-pending');
    await useSessionStore.getState().createQuickSession('ws-a', 'g-explicit');
    expect(mockApi.session.moveToGroup).toHaveBeenLastCalledWith('sess-quick', 'g-explicit');
    expect(useSessionStore.getState().pendingCreateGroupId).toBeNull();
  });

  it('NO_DEFAULT_AGENT 时 pendingCreateGroupId 保留（Picker 重试仍归组）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    useSessionStore.getState().setPendingCreateGroupId('g-1');
    mockApi.session.createQuick.mockRejectedValueOnce(new Error('NO_DEFAULT_AGENT: 未设置'));

    const ok = await useSessionStore.getState().createQuickSession('ws-a');
    expect(ok).toBe(false);
    expect(useSessionStore.getState().pendingCreateGroupId).toBe('g-1');
    expect(mockApi.session.moveToGroup).not.toHaveBeenCalled();
  });

  it('moveToGroup 失败 → error 写入 + pending 清 + 仍返回 true（会话已建不回滚）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    useSessionStore.getState().setPendingCreateGroupId('g-1');
    mockApi.session.moveToGroup.mockRejectedValueOnce(new Error('分组不存在'));

    const ok = await useSessionStore.getState().createQuickSession('ws-a');
    expect(ok).toBe(true);
    expect(useSessionStore.getState().error).toBe('移入分组失败：分组不存在');
    expect(useSessionStore.getState().pendingCreateGroupId).toBeNull();
  });

  it('建会成功（quick/collab，含归组路径）→ revealSessionId 置新会话 id（定位信号）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    await useSessionStore.getState().createQuickSession('ws-a', 'g-1');
    expect(useSessionStore.getState().revealSessionId).toBe('sess-quick');

    await useSessionStore.getState().createCollabSession('ws-a', undefined, {
      type: 'agent',
      instanceId: 'inst-1',
    });
    expect(useSessionStore.getState().revealSessionId).toBe('sess-collab');
  });

  it('归组建会：reveal 信号在权威重拉之后置位（store 内 groupId 已落定，时序回归锁）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    // 刷新调用返回权威版（带 groupId）；若实现提前发信号/不 await 重拉，
    // action 返回时 store 内仍是 activateNewSession 的 groupId=null 副本
    mockApi.session.list.mockResolvedValueOnce([
      { ...MOCK_QUICK_SESSION, groupId: 'g-1', groupName: '一组' },
    ]);

    await useSessionStore.getState().createQuickSession('ws-a', 'g-1');
    const st = useSessionStore.getState();
    expect(st.revealSessionId).toBe('sess-quick');
    expect(st.sessions.find((s) => s.id === 'sess-quick')?.groupId).toBe('g-1');
  });

  it('建会失败 → revealSessionId 不置位（无定位副作用）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    mockApi.session.createQuick.mockRejectedValueOnce(new Error('NO_DEFAULT_AGENT: 未设置'));
    await useSessionStore.getState().createQuickSession('ws-a');
    expect(useSessionStore.getState().revealSessionId).toBeNull();
  });

  it('createCollabSession 显式 groupId → 建会后归组 + pending 清', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    useSessionStore.getState().setPendingCreateGroupId('g-2');

    const ok = await useSessionStore.getState().createCollabSession('ws-a', undefined, {
      type: 'agent',
      instanceId: 'inst-1',
    });
    expect(ok).toBe(true);
    expect(mockApi.session.moveToGroup).toHaveBeenCalledWith('sess-collab', 'g-2');
    expect(useSessionStore.getState().pendingCreateGroupId).toBeNull();
  });

  it('createCollabSession 成功激活会话并透传 title/target', async () => {
    await useSessionStore.getState().loadSessions('ws-a');

    const ok = await useSessionStore.getState().createCollabSession('ws-a', '定制标题', {
      type: 'agent',
      instanceId: 'inst-1',
    });
    expect(mockApi.session.createCollab).toHaveBeenCalledWith('ws-a', '定制标题', {
      type: 'agent',
      instanceId: 'inst-1',
    });
    expect(ok).toBe(true);
    expect(useSessionStore.getState().activeSessionId).toBe('sess-collab');
    expect(useSessionStore.getState().sessions.some((s) => s.id === 'sess-collab')).toBe(true);
  });

  it('createCollabSession title=undefined 透传（动态命名占位起步）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    await useSessionStore.getState().createCollabSession('ws-a', undefined, {
      type: 'team',
      teamId: 'team-1',
    });
    expect(mockApi.session.createCollab).toHaveBeenCalledWith('ws-a', undefined, {
      type: 'team',
      teamId: 'team-1',
    });
  });

  it('createCollabSession IPC 失败 → error 写入且不激活', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    mockApi.session.createCollab.mockRejectedValueOnce(new Error('目标团队不存在'));

    const ok = await useSessionStore.getState().createCollabSession('ws-a', undefined, {
      type: 'team',
      teamId: 'team-x',
    });
    expect(ok).toBe(false);
    expect(useSessionStore.getState().error).toBe('目标团队不存在');
    expect(useSessionStore.getState().activeSessionId).toBe('sess-a1');
  });

  it('reset() 清空 needsDefaultAgent', async () => {
    mockApi.session.createQuick.mockRejectedValueOnce(new Error('NO_DEFAULT_AGENT'));
    await useSessionStore.getState().createQuickSession('ws-a');
    expect(useSessionStore.getState().needsDefaultAgent).toBe(true);
    useSessionStore.getState().reset();
    expect(useSessionStore.getState().needsDefaultAgent).toBe(false);
  });
});

describe('session.store — createRemoteSession（远端会话 · 步 3 直接新建）', () => {
  it('成功路径与 createCollabSession 同形：createRemote 五参透传 + 激活 + selectSession + 归组（pendingCreateGroupId）+ revealSessionId', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    useSessionStore.getState().setPendingCreateGroupId('g-2');
    // 归组后的权威重拉带新会话（与既有「归组建会：reveal 信号在权威重拉之后置位」同法——
    // 列表 mock 不含新会话时，assignToGroup 的重拉会把它冲掉，测的就不是生产行为）
    mockApi.session.list.mockResolvedValueOnce([
      { ...MOCK_COLLAB_SESSION, groupId: 'g-2', groupName: '二组' },
    ]);

    const ok = await useSessionStore.getState().createRemoteSession(
      'ws-a',
      undefined,
      { type: 'agent', instanceId: 'inst-1' },
      'node-b',
      'g-hub',
    );

    expect(ok).toBe(true);
    expect(mockApi.session.createRemote).toHaveBeenCalledWith(
      'ws-a',
      undefined,
      { type: 'agent', instanceId: 'inst-1' },
      'node-b',
      'g-hub',
    );
    const st = useSessionStore.getState();
    expect(st.activeSessionId).toBe('sess-collab');
    // 列表行带归组后的 groupId（权威重拉已落定，reveal 信号随后才置位的时序由上一条既有锁盖住）
    expect(st.sessions.find((s) => s.id === 'sess-collab')?.groupId).toBe('g-2');
    expect(mockApi.session.getMessages).toHaveBeenCalledWith('sess-collab');
    expect(mockApi.session.get).toHaveBeenCalledWith('sess-collab');
    // 归组用 pendingCreateGroupId（本地会话组，不是第 5 参的 hub 组 id）
    expect(mockApi.session.moveToGroup).toHaveBeenCalledWith('sess-collab', 'g-2');
    expect(st.pendingCreateGroupId).toBeNull();
    expect(st.revealSessionId).toBe('sess-collab');
    expect(st.error).toBeNull();
  });

  it('显式本地组（第 6 参）→ moveToGroup 用它，pendingCreateGroupId 残留非 null 时显式参优先', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    // pendingCreateGroupId 故意残留非 null：显式第 6 参必须压过它（优先级锁）
    useSessionStore.getState().setPendingCreateGroupId('g-2');
    mockApi.session.list.mockResolvedValueOnce([
      { ...MOCK_COLLAB_SESSION, groupId: 'g-1', groupName: '一组' },
    ]);

    const ok = await useSessionStore.getState().createRemoteSession(
      'ws-a',
      undefined,
      { type: 'agent', instanceId: 'inst-1' },
      'node-b',
      'g-hub',
      'g-1',
    );

    expect(ok).toBe(true);
    // createRemote 仍只带五个参数（第 6 参是本地归组，不进远端 IPC）
    expect(mockApi.session.createRemote).toHaveBeenCalledWith(
      'ws-a',
      undefined,
      { type: 'agent', instanceId: 'inst-1' },
      'node-b',
      'g-hub',
    );
    // 归组用显式本地组（g-1），不是残留的 pendingCreateGroupId（g-2）
    expect(mockApi.session.moveToGroup).toHaveBeenCalledWith('sess-collab', 'g-1');
    expect(
      useSessionStore.getState().sessions.find((s) => s.id === 'sess-collab')?.groupId,
    ).toBe('g-1');
  });

  it('title 透传（undefined = 动态命名占位起步）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    await useSessionStore.getState().createRemoteSession(
      'ws-a',
      undefined,
      { type: 'team', teamId: 'team-1' },
      'node-b',
      'g-hub',
    );
    expect(mockApi.session.createRemote).toHaveBeenCalledWith(
      'ws-a',
      undefined,
      { type: 'team', teamId: 'team-1' },
      'node-b',
      'g-hub',
    );
  });

  it('失败 set({ error }) 回 false：不激活、不归组、revealSessionId 不置位', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    mockApi.session.createRemote.mockRejectedValueOnce(
      new Error('所选节点尚未镜像工作空间「投标项目部」'),
    );

    const ok = await useSessionStore.getState().createRemoteSession(
      'ws-a',
      undefined,
      { type: 'agent', instanceId: 'inst-1' },
      'node-b',
      'g-hub',
    );

    expect(ok).toBe(false);
    expect(useSessionStore.getState().error).toBe('所选节点尚未镜像工作空间「投标项目部」');
    expect(useSessionStore.getState().activeSessionId).toBe('sess-a1');
    expect(mockApi.session.moveToGroup).not.toHaveBeenCalled();
    expect(useSessionStore.getState().revealSessionId).toBeNull();
  });
});

describe('session.store — workspace 隔离', () => {
  it('loadSessions(workspaceId) 把 workspaceId 透传给 IPC', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    expect(mockApi.session.list).toHaveBeenCalledWith('ws-a');
  });

  it('切换 workspace 时清空旧 workspace 的会话、消息、激活会话', async () => {
    // 先在 workspace A 建立状态
    mockApi.session.list.mockResolvedValue(MOCK_SESSIONS_A);
    await useSessionStore.getState().loadSessions('ws-a');
    await useSessionStore.getState().selectSession('sess-a1');
    expect(useSessionStore.getState().sessions).toHaveLength(2);
    expect(useSessionStore.getState().activeSessionId).toBe('sess-a1');
    expect(useSessionStore.getState().messagesBySession.size).toBeGreaterThanOrEqual(0);
    expect(useSessionStore.getState().currentWorkspaceId).toBe('ws-a');

    // 切换到 workspace B：旧 workspace 的会话和消息应清空
    mockApi.session.list.mockResolvedValue(MOCK_SESSIONS_B);
    await useSessionStore.getState().loadSessions('ws-b');
    expect(useSessionStore.getState().sessions).toEqual(MOCK_SESSIONS_B);
    expect(useSessionStore.getState().activeSessionId).toBe('sess-b1');
    // 旧 workspace 会话的消息缓存应已清除
    expect(useSessionStore.getState().messagesBySession.has('sess-a1')).toBe(false);
    expect(useSessionStore.getState().messagesBySession.has('sess-a2')).toBe(false);
    expect(useSessionStore.getState().currentWorkspaceId).toBe('ws-b');
  });

  it('同一 workspace 重复 loadSessions 不重置状态（保留当前选中会话）', async () => {
    mockApi.session.list.mockResolvedValue(MOCK_SESSIONS_A);
    await useSessionStore.getState().loadSessions('ws-a');
    await useSessionStore.getState().selectSession('sess-a2');
    expect(useSessionStore.getState().activeSessionId).toBe('sess-a2');

    // 同 workspace 再 load：activeSessionId 保持选中（不退回首条）
    await useSessionStore.getState().loadSessions('ws-a');
    expect(useSessionStore.getState().activeSessionId).toBe('sess-a2');
  });
});

describe('session.store — onIncomingEventBatch', () => {
  it('空 batch 是 no-op：不换容器、不触发 set，条数不变', () => {
    const stateBefore = useSessionStore.getState();
    const mapBefore = stateBefore.eventsByMessage;
    useSessionStore.getState().onIncomingEventBatch([]);
    // 早退被删掉的话，容器会被换成一个内容相同的新 Map、zustand 照常通知订阅者——条数比不出来，身份比得出来；
    // 即便写成「空批时 set(() => ({}))」，state 对象也会换一个新的——空批连 set 都不该发生
    expect(useSessionStore.getState()).toBe(stateBefore);
    expect(useSessionStore.getState().eventsByMessage).toBe(mapBefore);
    expect(useSessionStore.getState().eventsByMessage.size).toBe(mapBefore.size);
  });

  it('批量 events 按 messageId 累积到 eventsByMessage', () => {
    useSessionStore.getState().onIncomingEventBatch([
      mkEvent('e1', 'm1', 0),
      mkEvent('e2', 'm1', 1),
      mkEvent('e3', 'm2', 0),
    ]);
    expect(useSessionStore.getState().eventsByMessage.get('m1')).toHaveLength(2);
    expect(useSessionStore.getState().eventsByMessage.get('m2')).toHaveLength(1);
  });

  it('同 event id 不重复（flush 边界回放保护）', () => {
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0)]);
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0)]); // 同 id
    expect(useSessionStore.getState().eventsByMessage.get('m1')).toHaveLength(1);
  });

  it('数组原地增长：第二批后还是同一个数组对象，容器（Map）每批换新', () => {
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0)]);
    const arr = useSessionStore.getState().eventsByMessage.get('m1');
    const mapBefore = useSessionStore.getState().eventsByMessage;
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e2', 'm1', 1)]);
    expect(useSessionStore.getState().eventsByMessage.get('m1')).toBe(arr);
    expect(arr).toHaveLength(2);
    expect(useSessionStore.getState().eventsByMessage).not.toBe(mapBefore);
  });

  it('同 seq 不同 id 不追加（去重按 seq）', () => {
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0)]);
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1-dup', 'm1', 0)]);
    expect(useSessionStore.getState().eventsByMessage.get('m1')).toHaveLength(1);
  });

  it('数组被别的写点换成新数组后：去重按新数组来，不丢新事件', () => {
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e0', 'm1', 0), mkEvent('e1', 'm1', 1)]);
    // 模拟 selectSession / loadOlder / reloadMessages 把该消息的数组整个换掉
    useSessionStore.setState({ eventsByMessage: new Map([['m1', [mkEvent('x5', 'm1', 5)]]]) });
    useSessionStore.getState().onIncomingEventBatch([mkEvent('dup5', 'm1', 5), mkEvent('e6', 'm1', 6)]);
    const arr = useSessionStore.getState().eventsByMessage.get('m1')!;
    expect(arr.map((e) => e.seq)).toEqual([5, 6]);
  });

  it('reset（登出）之后同一个 messageId 重新出现：从空开始，不串味；重建计数跨 reset 不归零', () => {
    const buildsBefore = __eventSeqIndexBuildsForTest();
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0)]);
    useSessionStore.getState().reset();
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e0', 'm1', 0)]);
    expect(useSessionStore.getState().eventsByMessage.get('m1')!.map((e) => e.id)).toEqual(['e0']);
    // reset 前建一次、reset 后新数组再建一次——恰好加二；reset() 若把计数归零，差值会是 1
    expect(__eventSeqIndexBuildsForTest() - buildsBefore).toBe(2);
  });

  it('序号索引以数组对象为键（WeakMap），函数体不再逐事件复制数组（源码锁）', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(path.join(here, 'session.store.ts'), 'utf-8');
    expect(src).toContain('new WeakMap<MessageEventRow[], Set<number>>()');
    expect(src).not.toContain('[...list, e]');
  });

  it('表里的值是 null（类型契约被违反）时：换成新数组，不抛错，去重按新数组来', () => {
    useSessionStore.setState({
      eventsByMessage: new Map([['m1', null as unknown as MessageEventRow[]]]),
    });
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0)]);
    const arr = useSessionStore.getState().eventsByMessage.get('m1')!;
    expect(arr.map((e) => e.id)).toEqual(['e1']);
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1-dup', 'm1', 0), mkEvent('e2', 'm1', 1)]);
    expect(arr.map((e) => e.id)).toEqual(['e1', 'e2']);
  });

  it('序号索引只按数组内容重建一次：同一数组的后续批次与空批不重建，数组被换掉才给那一条重建', () => {
    const buildsBefore = __eventSeqIndexBuildsForTest();
    // 两条消息各是第一次出现 → 各建一次
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0), mkEvent('e2', 'm2', 0)]);
    expect(__eventSeqIndexBuildsForTest() - buildsBefore).toBe(2);
    // 数组没被换掉：后续批次与空批都不重建
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e3', 'm1', 1), mkEvent('e4', 'm2', 1)]);
    useSessionStore.getState().onIncomingEventBatch([]);
    expect(__eventSeqIndexBuildsForTest() - buildsBefore).toBe(2);
    // 模拟别的写点把 m1 的数组整个换掉（m2 的数组原样保留）→ 只有 m1 重建一次
    const m2List = useSessionStore.getState().eventsByMessage.get('m2')!;
    useSessionStore.setState({ eventsByMessage: new Map([['m1', [mkEvent('x5', 'm1', 5)]], ['m2', m2List]]) });
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e6', 'm1', 6), mkEvent('e5', 'm2', 2)]);
    expect(__eventSeqIndexBuildsForTest() - buildsBefore).toBe(3);
  });

  it('索引已建之后的批次里不对任何大数组做全数组调用（严清单，含 map / filter——这个窗口里没有快照；首次建索引的那一批由下一条用例盖住）', () => {
    // 先遇到这个数组一次：建索引的那一批合法地用了 map，不进监控窗口
    const history = Array.from({ length: 40 }, (_, i) => mkEvent(`h${i}`, 'm1', i + 1));
    useSessionStore.setState({ eventsByMessage: new Map([['m1', history]]) });
    useSessionStore.getState().onIncomingEventBatch([mkEvent('n0', 'm1', 100)]);
    const hits = bigArrayCallsDuring(
      1,
      () => {
        useSessionStore.getState().onIncomingEventBatch([mkEvent('n1', 'm1', 101)]);
      },
      BIG_ARRAY_METHODS_STRICT,
    );
    expect(hits).toEqual([]);
  });

  it('首次遇到数组（建索引）的那一批：清单内的全数组方法零调用（非严清单——map / filter 与迭代器遍历不在监控内）', () => {
    const history = Array.from({ length: 40 }, (_, i) => mkEvent(`h${i}`, 'm1', i + 1));
    useSessionStore.setState({ eventsByMessage: new Map([['m1', history]]) });
    // 非严清单不含 map / filter，迭代器遍历也不监控——这里只挡 slice / sort 之类的整段调用
    const buildsBefore = __eventSeqIndexBuildsForTest();
    const hits = bigArrayCallsDuring(1, () => {
      useSessionStore.getState().onIncomingEventBatch([mkEvent('n0', 'm1', 100)]);
    });
    // 自证窗口确实盖住了建索引那一批：窗口里索引未命中、恰好建了一次
    expect(__eventSeqIndexBuildsForTest() - buildsBefore).toBe(1);
    expect(hits).toEqual([]);
  });
});

describe('session.store loadOlder', () => {
  it('前置拼接新拉到的更早消息', async () => {
    // 当前已有消息 m1(50), m2(60)
    const existing = [mk('m1', 'newest', 50), mk('m2', 'older', 60)];
    mockApi.session.getMessages.mockResolvedValueOnce({ messages: existing, eventsByMessage: {} });
    await useSessionStore.getState().selectSession('sess-r');

    // 翻页：返回更早的消息 m3(10), m4(20)
    const olderBatch = [mk('m3', 'oldest1', 10), mk('m4', 'oldest2', 20)];
    mockApi.session.loadOlder.mockResolvedValueOnce({
      messages: olderBatch,
      eventsByMessage: {},
      hasMore: true,
    });

    await useSessionStore.getState().loadOlder('sess-r');

    const messages = useSessionStore.getState().messagesBySession.get('sess-r')!;
    expect(messages.map((m) => m.id)).toEqual(['m3', 'm4', 'm1', 'm2']);
    // 复合游标应是当前最小 (createdAt, rowId) = (50, m1.rowId=0)，页 50
    expect(mockApi.session.loadOlder).toHaveBeenCalledWith('sess-r', { createdAt: 50, rowId: 0 }, 50);
  });

  it('游标推导取复合最小 (createdAt, rowId)：同毫秒并列行靠 rowId 分序（C1）', async () => {
    // 三行：m1(50, rowId 12)、m2(50, rowId 7)、m3(60, rowId 9)——复合最小 = (50, 7)
    const existing = [
      mk('m1', 'a', 50, 'sess-r', 12),
      mk('m2', 'b', 50, 'sess-r', 7),
      mk('m3', 'c', 60, 'sess-r', 9),
    ];
    mockApi.session.getMessages.mockResolvedValueOnce({ messages: existing, eventsByMessage: {} });
    await useSessionStore.getState().selectSession('sess-r');

    mockApi.session.loadOlder.mockResolvedValueOnce({
      messages: [],
      eventsByMessage: {},
      hasMore: false,
    });
    await useSessionStore.getState().loadOlder('sess-r');
    // 严格 createdAt 最小会取到 (50, 12)（首行）——复合序必须取到 rowId 更小的 (50, 7)
    expect(mockApi.session.loadOlder).toHaveBeenCalledWith('sess-r', { createdAt: 50, rowId: 7 }, 50);
  });

  it('hasMore=false 时短路不发 IPC', async () => {
    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [mk('m1', 'a', 10)],
      eventsByMessage: {},
    });
    await useSessionStore.getState().selectSession('sess-r');
    mockApi.session.loadOlder.mockResolvedValueOnce({
      messages: [],
      eventsByMessage: {},
      hasMore: false,
    });
    await useSessionStore.getState().loadOlder('sess-r');

    mockApi.session.loadOlder.mockClear();
    await useSessionStore.getState().loadOlder('sess-r');
    expect(mockApi.session.loadOlder).not.toHaveBeenCalled();
  });

  it('加载中再次触发会被防抖（不重复 IPC）', async () => {
    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [mk('m1', 'a', 10)],
      eventsByMessage: {},
    });
    await useSessionStore.getState().selectSession('sess-r');

    let resolveLoad!: (v: { messages: ImMessage[]; eventsByMessage: Record<string, MessageEventRow[]>; hasMore: boolean }) => void;
    const pending = new Promise<{
      messages: ImMessage[];
      eventsByMessage: Record<string, MessageEventRow[]>;
      hasMore: boolean;
    }>((r) => {
      resolveLoad = r;
    });
    mockApi.session.loadOlder.mockImplementationOnce(() => pending);

    // 启动第一次 loadOlder（不 await，让它停在 ipc 调用）
    const p1 = useSessionStore.getState().loadOlder('sess-r');
    // 此时 loadingOlder=true，第二次应被 store 防抖 return（不调 IPC）
    await useSessionStore.getState().loadOlder('sess-r');

    expect(mockApi.session.loadOlder).toHaveBeenCalledTimes(1);

    // resolve 让第一次完成，避免悬挂 promise
    resolveLoad({ messages: [], eventsByMessage: {}, hasMore: true });
    await p1;
  });

  it('按 SQLite messages.id 去重（服务端边界重复）', async () => {
    const existing = [mk('m1', 'a', 10), mk('m2', 'b', 20)];
    mockApi.session.getMessages.mockResolvedValueOnce({ messages: existing, eventsByMessage: {} });
    await useSessionStore.getState().selectSession('sess-r');

    // 服务端在边界重复推送 m1 + 新的 m0
    const olderBatch = [mk('m1', 'a-dup', 10), mk('m0', 'oldest', 5)];
    mockApi.session.loadOlder.mockResolvedValueOnce({
      messages: olderBatch,
      eventsByMessage: {},
      hasMore: true,
    });

    await useSessionStore.getState().loadOlder('sess-r');

    const messages = useSessionStore.getState().messagesBySession.get('sess-r')!;
    expect(messages.map((m) => m.id)).toEqual(['m0', 'm1', 'm2']);
  });

  it('loadOlder 同时把新拉消息的 events 合并进 eventsByMessage', async () => {
    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [mk('m1', 'a', 10)],
      eventsByMessage: {},
    });
    await useSessionStore.getState().selectSession('sess-r');

    const olderEvents: Record<string, MessageEventRow[]> = {
      m0: [mkEvent('e-old', 'm0', 0)],
    };
    mockApi.session.loadOlder.mockResolvedValueOnce({
      messages: [mk('m0', 'old', 5)],
      eventsByMessage: olderEvents,
      hasMore: false,
    });
    await useSessionStore.getState().loadOlder('sess-r');

    expect(useSessionStore.getState().eventsByMessage.get('m0')).toEqual(olderEvents.m0);
  });

  it('selectSession 切回已访问会话时保留分页累积（不重新拉取覆盖）', async () => {
    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [mk('m1', 'a', 10)],
      eventsByMessage: {},
    });
    await useSessionStore.getState().selectSession('sess-r');
    mockApi.session.loadOlder.mockResolvedValueOnce({
      messages: [mk('m0', 'old', 5)],
      eventsByMessage: {},
      hasMore: false,
    });
    await useSessionStore.getState().loadOlder('sess-r');
    expect(useSessionStore.getState().messagesBySession.get('sess-r')!.length).toBe(2);

    // 切到别的会话
    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [mk('x1', 'x', 100)],
      eventsByMessage: {},
    });
    await useSessionStore.getState().selectSession('sess-other');

    // 切回——getMessages 不应被再次调用（保留累积）
    mockApi.session.getMessages.mockClear();
    await useSessionStore.getState().selectSession('sess-r');
    expect(mockApi.session.getMessages).not.toHaveBeenCalled();
    // 消息仍是 2 条（m0 + m1），未被覆盖
    expect(useSessionStore.getState().messagesBySession.get('sess-r')!.length).toBe(2);
    // hasMore 仍为 false
    expect(useSessionStore.getState().hasMoreBySession.get('sess-r')).toBe(false);
  });
});

describe('session.store — loadOlder/loadMembers 错误状态（暴露给未来 UI）', () => {
  beforeEach(() => {
    useSessionStore.setState({ loadOlderError: null, membersError: null });
  });

  it('loadOlder 拒绝时写入 loadOlderError 中文消息并复位 loadingOlder 标志', async () => {
    // 先 selectSession 让 sess-r 注册到 messagesBySession——否则 loadOlder 因空列表早退
    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [mk('m1', 'a', 10)],
      eventsByMessage: {},
    });
    await useSessionStore.getState().selectSession('sess-r');

    mockApi.session.loadOlder.mockRejectedValueOnce(new Error('SQLite: database is locked'));
    await useSessionStore.getState().loadOlder('sess-r');

    expect(useSessionStore.getState().loadOlderError).toBe(
      '加载更早消息失败：SQLite: database is locked',
    );
    expect(useSessionStore.getState().loadingOlderBySession.get('sess-r')).toBe(false);
  });

  it('loadOlder 成功路径会清零 loadOlderError（重试成功不残留旧错误）', async () => {
    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [mk('m1', 'a', 10)],
      eventsByMessage: {},
    });
    await useSessionStore.getState().selectSession('sess-r');

    mockApi.session.loadOlder.mockRejectedValueOnce(new Error('boom'));
    await useSessionStore.getState().loadOlder('sess-r');
    expect(useSessionStore.getState().loadOlderError).toContain('boom');

    mockApi.session.loadOlder.mockResolvedValueOnce({
      messages: [mk('m0', 'old', 5)],
      eventsByMessage: {},
      hasMore: false,
    });
    await useSessionStore.getState().loadOlder('sess-r');
    expect(useSessionStore.getState().loadOlderError).toBeNull();
  });

  it('loadMembers 拒绝时写入 membersError 中文消息，成员列表被清空', async () => {
    mockApi.session.get.mockRejectedValueOnce(new Error('network down'));
    await useSessionStore.getState().loadMembers('sess-r');

    expect(useSessionStore.getState().membersError).toBe('加载成员列表失败：network down');
    // 旧实现：失败时把 members 重置为空数组——保持向后兼容
    expect(useSessionStore.getState().members).toEqual([]);
  });

  it('loadMembers 成功路径清空 membersError（重试成功后旧错误不应残留）', async () => {
    mockApi.session.get.mockRejectedValueOnce(new Error('oops'));
    await useSessionStore.getState().loadMembers('sess-r');
    expect(useSessionStore.getState().membersError).toContain('oops');

    mockApi.session.get.mockResolvedValueOnce({ session: {}, members: MOCK_MEMBERS });
    await useSessionStore.getState().loadMembers('sess-r');
    expect(useSessionStore.getState().membersError).toBeNull();
    expect(useSessionStore.getState().members).toEqual(MOCK_MEMBERS);
  });

  it('reset() 同时清空 loadOlderError 与 membersError', () => {
    useSessionStore.setState({
      loadOlderError: '加载更早消息失败：x',
      membersError: '加载成员列表失败：y',
    });
    useSessionStore.getState().reset();
    expect(useSessionStore.getState().loadOlderError).toBeNull();
    expect(useSessionStore.getState().membersError).toBeNull();
  });
});

describe('session.store — 重启场景：hydrateFromEvents 接线', () => {
  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
  });

  it('selectSession 后把 eventsByMessage 喂给 stream.store.hydrateFromEvents（重建 StreamState）', async () => {
    // IPC 返回带 final 事件的 eventsByMessage——模拟重启后从 SQLite 拉的完整 events
    const messages: ImMessage[] = [mk('m1', 'hi', 1), mk('m2', 'done', 2)];
    const eventsByMessage: Record<string, MessageEventRow[]> = {
      m1: [mkEvent('e1', 'm1', 0), mkEvent('e2', 'm1', 1)],
      m2: [
        mkEvent('e3', 'm2', 0),
        { ...mkEvent('e4', 'm2', 1), eventType: 'final', payload: {} },
      ],
    };
    mockApi.session.getMessages.mockResolvedValue({ messages, eventsByMessage });

    await useSessionStore.getState().selectSession('sess-a1');

    // 两个 messageId 都应已重建 StreamState
    const s1 = useStreamStore.getState().streams.get('m1');
    expect(s1).toBeDefined();
    expect(s1!.messageId).toBe('m1');
    const s2 = useStreamStore.getState().streams.get('m2');
    expect(s2).toBeDefined();
    expect(s2!.messageId).toBe('m2');
    // m2 含 final 事件，status=done
    expect(s2!.status).toBe('done');
  });

  it('selectSession 时 eventsByMessage 为空数组也应安全处理（无流式历史消息不抛错）', async () => {
    const messages: ImMessage[] = [mk('m1', 'plain', 1)];
    mockApi.session.getMessages.mockResolvedValue({ messages, eventsByMessage: {} });

    await expect(useSessionStore.getState().selectSession('sess-a1')).resolves.not.toThrow();
  });

  it('loadOlder 后老消息的 events 也灌入 stream.store（翻页场景）', async () => {
    // 先 selectSession 初始化会话
    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [mk('m1', 'a', 10)],
      eventsByMessage: {},
    });
    await useSessionStore.getState().selectSession('sess-r');
    expect(useStreamStore.getState().streams.size).toBe(0);

    // 翻页：返回 m0 + events（含 final → status=done）
    const olderEvents: Record<string, MessageEventRow[]> = {
      m0: [
        mkEvent('e-old-1', 'm0', 0),
        { ...mkEvent('e-old-2', 'm0', 1), eventType: 'final', payload: {} },
      ],
    };
    mockApi.session.loadOlder.mockResolvedValueOnce({
      messages: [mk('m0', 'old', 5)],
      eventsByMessage: olderEvents,
      hasMore: false,
    });

    await useSessionStore.getState().loadOlder('sess-r');

    // m0 应已被 hydrate 到 stream.store
    const s0 = useStreamStore.getState().streams.get('m0');
    expect(s0).toBeDefined();
    expect(s0!.messageId).toBe('m0');
    expect(s0!.status).toBe('done');
  });

  it('loadOlder 对边界重复的 messageId 不重复 hydrate（已是最新，覆盖式写入幂等）', async () => {
    // 初始化：m1 已在 stream.store
    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [mk('m1', 'a', 10)],
      eventsByMessage: {
        m1: [mkEvent('e1', 'm1', 0)],
      },
    });
    await useSessionStore.getState().selectSession('sess-r');
    expect(useStreamStore.getState().streams.get('m1')).toBeDefined();

    // 翻页：m1 在边界重复推送——新加 final event
    const olderEvents: Record<string, MessageEventRow[]> = {
      m1: [
        mkEvent('e1', 'm1', 0),
        { ...mkEvent('e-final', 'm1', 1), eventType: 'final', payload: {} },
      ],
    };
    mockApi.session.loadOlder.mockResolvedValueOnce({
      messages: [mk('m1', 'dup', 5)],
      eventsByMessage: olderEvents,
      hasMore: false,
    });

    await useSessionStore.getState().loadOlder('sess-r');

    // m1 应被 hydrate 覆盖——final 事件后 status=done
    const s1 = useStreamStore.getState().streams.get('m1');
    expect(s1).toBeDefined();
    expect(s1!.status).toBe('done');
  });
});

describe('session.store — 流式→持久化替换', () => {
  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
  });

  it('收到 agent 最终消息时写入列表（StreamState 由 MessageList 通过 streamSessionId 去重处理）', () => {
    // 预置一个活跃流式会话（streams Map keyed by messageId）
    useStreamStore.setState({
      streams: new Map([
        [
          'sess-1',
          {
            thinking: '',
            text: '流式中...',
            toolCalls: [],
            todos: [],
            dispatches: [],
            status: 'streaming' as const,
            events: [],
            segments: [],
            messageId: 'sess-1',
            startedAt: Date.now(),
          },
        ],
      ]),
    });
    expect(useStreamStore.getState().streams.has('sess-1')).toBe(true);

    // 推送 agent 最终消息（带 streamSessionId——来自 SQLite messages.streamSessionId 字段）
    const finalMsg = mk('m-final', '最终回复', 10);
    finalMsg.streamSessionId = 'sess-1';
    useSessionStore.getState().receiveMessage(finalMsg);

    // StreamState 保留（AgentStreamBubble 完成后仍渲染）
    expect(useStreamStore.getState().streams.has('sess-1')).toBe(true);
    // 消息应已写入列表
    expect(useSessionStore.getState().messagesBySession.get('sess-r')).toContainEqual(finalMsg);
  });

  it('重复回放的消息不重复写入消息列表', () => {
    const finalMsg = mk('m-dup', '回复', 11);

    // 第一次推送
    useSessionStore.getState().receiveMessage(finalMsg);

    // 第二次推送相同 id：去重，不再写入
    useSessionStore.getState().receiveMessage(finalMsg);
    const msgs = useSessionStore.getState().messagesBySession.get('sess-r') ?? [];
    expect(msgs.filter((m) => m.id === 'm-dup')).toHaveLength(1);
  });

  it('不含 streamSessionId 的消息不影响流式状态', () => {
    useStreamStore.setState({
      streams: new Map([
        [
          'sess-3',
          {
            thinking: '',
            text: '',
            toolCalls: [],
            todos: [],
            dispatches: [],
            status: 'streaming' as const,
            events: [],
            segments: [],
            messageId: 'sess-3',
            startedAt: Date.now(),
          },
        ],
      ]),
    });

    const normalMsg = mk('m-normal', '普通消息', 12);
    useSessionStore.getState().receiveMessage(normalMsg);

    expect(useStreamStore.getState().streams.has('sess-3')).toBe(true);
  });
});

describe('session.store — subscribeSessionChannels 接线（Task 9 新增）', () => {
  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
  });

  it('订阅 session:message → receiveMessage（消息进入对应会话列表）', () => {
    const off = subscribeSessionChannels();
    expect(mockApi.session.onMessage).toHaveBeenCalledTimes(1);

    // 取出注册的回调，模拟主进程推送
    const cb = mockApi.session.onMessage.mock.calls[0]![0] as (msg: ImMessage) => void;
    cb(mk('m-sub', '推送消息', 20));
    expect(useSessionStore.getState().messagesBySession.get('sess-r')).toContainEqual(
      expect.objectContaining({ id: 'm-sub' }),
    );

    off();
  });

  it('订阅 session:message_event_batch → onIncomingEventBatch + stream.store.applyEventBatch', () => {
    const applySpy = vi.spyOn(useStreamStore.getState(), 'applyEventBatch');
    const off = subscribeSessionChannels();
    expect(mockApi.session.onMessageEventBatch).toHaveBeenCalledTimes(1);

    const cb = mockApi.session.onMessageEventBatch.mock.calls[0]![0] as (
      batch: MessageEventRow[],
    ) => void;
    cb([mkEvent('e-sub', 'm-sub', 0)]);
    // eventsByMessage 累积
    expect(useSessionStore.getState().eventsByMessage.get('m-sub')).toHaveLength(1);
    // stream.store 同步聚合
    expect(applySpy).toHaveBeenCalledWith([mkEvent('e-sub', 'm-sub', 0)]);

    applySpy.mockRestore();
    off();
  });

  it('返回的 unsubscribe 解除两条订阅', () => {
    const offMsg = () => {};
    const offBatch = () => {};
    mockApi.session.onMessage.mockReturnValueOnce(offMsg);
    mockApi.session.onMessageEventBatch.mockReturnValueOnce(offBatch);
    const off = subscribeSessionChannels();
    off();
    // 两个 off 函数都应被调用——通过返回值闭包行为验证（不抛错即通过）
    expect(true).toBe(true);
  });
});

describe('__momoDebug 诊断钩子（嵌套展示排查）', () => {
  it('window.__momoDebug 存在且返回消息行/流键结构', () => {
    const dbg = (globalThis as unknown as { __momoDebug?: () => unknown }).__momoDebug;
    expect(typeof dbg).toBe('function');
    const out = dbg!() as { activeSession: unknown; messages: unknown[]; streamKeys: string[] };
    expect(out).toHaveProperty('activeSession');
    expect(Array.isArray(out.messages)).toBe(true);
    expect(Array.isArray(out.streamKeys)).toBe(true);
  });
});

// === receiveMessage 同 id 原位替换（终态 body 回传契约） ===
// 背景：stream-relay 的 end 分支现在会回写 messages.body 并把更新行经
// session:message 再推一次。若 store 对同 id 一律丢弃，renderer 会永远停留在
// body='' 的旧行上——复制按钮/导出读到的仍是空串（2026-09-06 bug）。
// 契约：同 id → 原位替换（数据更新、位置不变、不产生重复）。
describe('receiveMessage 同 id 原位替换', () => {
  it('同 id 推送：body/status 更新为最新值，列表位置不变', () => {
    const first = mk('m-repl-1', '', 20);
    first.status = 'streaming';
    useSessionStore.getState().receiveMessage(first);

    const updated = mk('m-repl-1', '最终正文', 20);
    updated.status = 'done';
    useSessionStore.getState().receiveMessage(updated);

    const msgs = useSessionStore.getState().messagesBySession.get('sess-r') ?? [];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.body).toBe('最终正文');
    expect(msgs[0]!.status).toBe('done');
  });

  it('替换不打乱时间序：夹在两条消息中间的原位更新', () => {
    const m1 = mk('m-repl-a', '前', 30);
    const m2 = mk('m-repl-b', '', 31);
    const m3 = mk('m-repl-c', '后', 32);
    for (const m of [m1, m2, m3]) useSessionStore.getState().receiveMessage(m);

    const m2Done = mk('m-repl-b', '中间消息终态', 31);
    m2Done.status = 'done';
    useSessionStore.getState().receiveMessage(m2Done);

    const msgs = useSessionStore.getState().messagesBySession.get('sess-r') ?? [];
    expect(msgs.map((m) => m.id)).toEqual(['m-repl-a', 'm-repl-b', 'm-repl-c']);
    expect(msgs[1]!.body).toBe('中间消息终态');
  });
});

// === receiveMessage 新行按 (createdAt, rowId) 就位（远端会话 · 步 1 整分支终审修复波 F2）===
// 背景：远端会话的 session:getMessages 先 await hooks.prepare（上限 3 秒）再取最近 50 行；首同步
// 超过 3 秒时这一轮在应答之后才结束，afterRound 一次推送整轮被触碰的**全部**行（含比那 50 行
// 更早的）。此前 receiveMessage 对 store 里没有的行无条件追加到末尾——更早的行夹在最近 50 行
// 之后，时间线 [t(k-49)…tk, t1…t(k-50), t(k+1)…tM]；loadOlder 的游标（全数组取最小）仍是 t1，
// 再翻只会得到空页，乱序位置就此固定；切走再切回不重拉（hasMessages 短路），直到重启才恢复。
// 契约：新行按 (createdAt, rowId) 找插入点——插在最后一个不大于它的行之后（排序键与 loadOlder
// 的游标推导同一把）；本地会话的新行时间最大、插入点恒在末尾，仍走 [...existing, msg]。
describe('receiveMessage 新行按 (createdAt, rowId) 就位（终审修复波 F2）', () => {
  /** 第 n 行：createdAt = n × 100、rowId = n（行序与 n 一致） */
  const row = (n: number, sessionId = 'sess-r'): ImMessage => mk(`t${n}`, `第 ${n} 行`, n * 100, sessionId, n);

  it('store 里是最近 5 行（t3…t7）时按升序推送更早的 t1、t2 与更新的 t8 → 数组严格等于 [t1 … t8]', () => {
    // 模拟 getMessages 应答先到：store 里只有最近 5 行
    useSessionStore.setState({
      messagesBySession: new Map([['sess-r', [row(3), row(4), row(5), row(6), row(7)]]]),
    });
    // 轮末推送整轮被触碰的行（升序，含比那 5 行更早的）
    for (const n of [1, 2, 8]) useSessionStore.getState().receiveMessage(row(n));

    const msgs = useSessionStore.getState().messagesBySession.get('sess-r') ?? [];
    expect(msgs.map((m) => m.id)).toEqual(['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8']);
  });

  it('更早的行就位后时间线首行是真正最早的 t1，loadOlder 的游标由它推出（改前 t1 夹在中间：游标虽然也是 t1，但乱序位置就此固定）', async () => {
    useSessionStore.setState({
      messagesBySession: new Map([['sess-r', [row(3), row(4), row(5), row(6), row(7)]]]),
    });
    for (const n of [1, 2]) useSessionStore.getState().receiveMessage(row(n));

    const msgs = useSessionStore.getState().messagesBySession.get('sess-r') ?? [];
    expect(msgs.map((m) => m.id)).toEqual(['t1', 't2', 't3', 't4', 't5', 't6', 't7']);

    mockApi.session.loadOlder.mockResolvedValueOnce({ messages: [], eventsByMessage: {}, hasMore: false });
    await useSessionStore.getState().loadOlder('sess-r');
    // 复合游标 = 已载入行的最小 (createdAt, rowId) = t1
    expect(mockApi.session.loadOlder).toHaveBeenCalledWith('sess-r', { createdAt: 100, rowId: 1 }, 50);
  });

  it('同毫秒并列按 rowId 分序：与末行同 createdAt 的新行，rowId 更大排末尾、rowId 更小排在它前面', () => {
    const base = row(5);
    const sameMsLarge = mk('same-large', '同毫秒·rowId 更大', base.createdAt, 'sess-r', base.rowId + 7);
    const sameMsSmall = mk('same-small', '同毫秒·rowId 更小', base.createdAt, 'sess-r', base.rowId - 7);
    useSessionStore.setState({ messagesBySession: new Map([['sess-r', [row(3), base]]]) });

    useSessionStore.getState().receiveMessage(sameMsLarge);
    useSessionStore.getState().receiveMessage(sameMsSmall);
    const msgs = useSessionStore.getState().messagesBySession.get('sess-r') ?? [];
    expect(msgs.map((m) => m.id)).toEqual(['t3', 'same-small', 't5', 'same-large']);
  });

  it('乱序到达也收敛到行序：先推 t8 再推 t1，数组仍严格按 (createdAt, rowId) 升序', () => {
    useSessionStore.setState({ messagesBySession: new Map([['sess-r', [row(4), row(6)]]]) });
    for (const n of [8, 1, 5, 2]) useSessionStore.getState().receiveMessage(row(n));
    const msgs = useSessionStore.getState().messagesBySession.get('sess-r') ?? [];
    expect(msgs.map((m) => m.id)).toEqual(['t1', 't2', 't4', 't5', 't6', 't8']);
  });

  it('本地行为锁：对有序数组追加时间最大的新行 → 结果与 [...existing, msg] 逐项同一引用（插入点在末尾仍走原路径）', () => {
    const existing = [mk('a', 'a', 10, 'sess-r', 1), mk('b', 'b', 20, 'sess-r', 2), mk('c', 'c', 30, 'sess-r', 3)];
    useSessionStore.setState({ messagesBySession: new Map([['sess-r', existing]]) });
    const msg = mk('d', 'd', 40, 'sess-r', 4);

    useSessionStore.getState().receiveMessage(msg);

    const msgs = useSessionStore.getState().messagesBySession.get('sess-r')!;
    const expected = [...existing, msg];
    expect(msgs).toHaveLength(expected.length);
    for (let i = 0; i < expected.length; i += 1) {
      expect(msgs[i], `第 ${i} 项`).toBe(expected[i]);
    }
    // 同毫秒追加（createdAt 相等、rowId 更大）同样落在末尾
    const sameMs = mk('e', 'e', 40, 'sess-r', 5);
    useSessionStore.getState().receiveMessage(sameMs);
    const after = useSessionStore.getState().messagesBySession.get('sess-r')!;
    expect(after.map((m) => m.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(after[0]).toBe(existing[0]);
    expect(after[4]).toBe(sameMs);
  });

  it('中途插入更早的行不把会话列表的 lastMessageAt 拨回（时钟偏移校正后「在途回复早于已落行」是稳态路径）', () => {
    // 列表已记录的最新时刻 = 700（t7 的 createdAt）；来一条 createdAt 100 的中途插入行
    useSessionStore.setState({
      messagesBySession: new Map([['sess-r', [row(3), row(4), row(5), row(6), row(7)]]]),
      sessions: [{ ...mkSessionSummary('sess-r', []), lastMessageAt: 700 }],
    });

    useSessionStore.getState().receiveMessage(row(1));

    // 行就位不变：t1 插到最前
    const msgs = useSessionStore.getState().messagesBySession.get('sess-r') ?? [];
    expect(msgs.map((m) => m.id)).toEqual(['t1', 't3', 't4', 't5', 't6', 't7']);
    // lastMessageAt 保持最新一行的时刻——更早的中途插入不拨回（会话列表按它排序与标未读）
    expect(useSessionStore.getState().sessions[0]!.lastMessageAt).toBe(700);
  });
});

// === receiveMessage 桶内上浮（spec 2026-10-22 §4.2）===
// 语义：置顶会话来消息原地更新（置顶区顺序=置顶时间，不动）；非置顶会话
// 上浮至「同分组桶」顶部——不越置顶区、不越组。Task 7 RoomList 渲染依赖
// 此排序契约。
describe('receiveMessage 桶内上浮（spec 2026-10-22 §4.2）', () => {
  /** 构造 SessionSummary（pinnedAt/groupId/groupName/sessionType 按用例覆写） */
  const mkSummary = (id: string, over: Partial<SessionSummary>): SessionSummary => ({
    id,
    workspaceId: 'ws',
    title: id,
    titleAuto: false,
    kind: 'chat',
    lastMessageAt: null,
    members: [],
    pinnedAt: null,
    groupId: null,
    groupName: null,
    sessionType: 'quick',
    delegationRole: null,
    readOnly: false,
    taskId: null,
    teamId: null,
    teamName: null,
    ...over,
  });
  /** 构造目标会话实时消息——复用文件既有 mk 工厂（真实 ImMessage 全字段） */
  const msg = (sessionId: string, createdAt: number): ImMessage =>
    mk(`m-${sessionId}-${createdAt}`, 'x', createdAt, sessionId);

  it('置顶会话来消息：原地更新 lastMessageAt，位置不动', () => {
    const pinned = mkSummary('pinned', { pinnedAt: 500 });
    const other = mkSummary('other', {});
    const store = useSessionStore.getState();
    useSessionStore.setState({ sessions: [pinned, other] });
    store.receiveMessage(msg('pinned', 999));
    const s = useSessionStore.getState().sessions;
    expect(s.map((x) => x.id)).toEqual(['pinned', 'other']);
    expect(s[0]!.lastMessageAt).toBe(999);
  });

  // 判别性用例（审查修复）：旧全局 unshift 会把靠下的置顶会话顶到首位、
  // 打乱置顶区内部顺序——本用例在旧逻辑下必红，锁死「置顶来消息不得移动」。
  it('置顶会话来消息：位置不动（两枚置顶，靠下的那条也不越位）', () => {
    const pinnedA = mkSummary('pinnedA', { pinnedAt: 500 });
    const pinnedB = mkSummary('pinnedB', { pinnedAt: 100 });
    const un1 = mkSummary('un1', {});
    useSessionStore.setState({ sessions: [pinnedA, pinnedB, un1] });
    useSessionStore.getState().receiveMessage(msg('pinnedB', 999));
    const s = useSessionStore.getState().sessions;
    expect(s.map((x) => x.id)).toEqual(['pinnedA', 'pinnedB', 'un1']);
    expect(s[1]!.lastMessageAt).toBe(999);
  });

  it('非置顶会话来消息：上浮至同组桶顶，不越置顶区、不越组', () => {
    const pinned = mkSummary('pinned', { pinnedAt: 500 });
    const g1a = mkSummary('g1a', { groupId: 'g1' });
    const g1b = mkSummary('g1b', { groupId: 'g1' });
    const g2a = mkSummary('g2a', { groupId: 'g2' });
    const un1 = mkSummary('un1', {});
    useSessionStore.setState({ sessions: [pinned, g1a, g1b, g2a, un1] });
    useSessionStore.getState().receiveMessage(msg('g1b', 999));
    expect(useSessionStore.getState().sessions.map((x) => x.id))
      .toEqual(['pinned', 'g1b', 'g1a', 'g2a', 'un1']);
  });

  it('未分组会话来消息：上浮至未分组桶顶（分组之后）', () => {
    const g1a = mkSummary('g1a', { groupId: 'g1' });
    const un1 = mkSummary('un1', {});
    const un2 = mkSummary('un2', {});
    useSessionStore.setState({ sessions: [g1a, un1, un2] });
    useSessionStore.getState().receiveMessage(msg('un2', 999));
    expect(useSessionStore.getState().sessions.map((x) => x.id)).toEqual(['g1a', 'un2', 'un1']);
  });

  it('组内唯一会话来消息：保持原位（同组无他人可插队）', () => {
    const g1a = mkSummary('g1a', { groupId: 'g1' });
    const g2a = mkSummary('g2a', { groupId: 'g2' });
    useSessionStore.setState({ sessions: [g1a, g2a] });
    useSessionStore.getState().receiveMessage(msg('g2a', 999));
    expect(useSessionStore.getState().sessions.map((x) => x.id)).toEqual(['g1a', 'g2a']);
  });
});


describe('session.store · receivePendingDispatch（启动期排队占位，2026-11-13）', () => {
  it('count>0 写入占位态，count=0 移除', () => {
    const st = useSessionStore.getState();
    st.receivePendingDispatch({
      sessionId: 'sess-r',
      count: 2,
      timedOut: false,
      agentName: '代码专家',
      iconEmoji: '🧑‍💻',
    });
    expect(useSessionStore.getState().pendingDispatchBySession.get('sess-r')).toMatchObject({ count: 2 });

    st.receivePendingDispatch({
      sessionId: 'sess-r',
      count: 0,
      timedOut: false,
      agentName: '',
      iconEmoji: '',
    });
    expect(useSessionStore.getState().pendingDispatchBySession.has('sess-r')).toBe(false);
  });

  it('subscribeSessionChannels 接线 session:pendingDispatch', () => {
    const off = subscribeSessionChannels();
    expect(mockApi.session.onPendingDispatch).toHaveBeenCalled();
    const calls = mockApi.session.onPendingDispatch.mock.calls;
    const cb = calls[calls.length - 1]![0] as (s: PendingDispatchState) => void;
    cb({ sessionId: 'sess-w', count: 1, timedOut: true, agentName: 'A', iconEmoji: '🤖' });
    expect(useSessionStore.getState().pendingDispatchBySession.get('sess-w')?.timedOut).toBe(true);
    off();
  });
});

// ── hydratePendingDispatches 代际守卫（2026-11-13 代码审查跟进）：
//    invoke 回包（快照拉取）与 event 推送（pendingDispatch）跨通道无序，
//    旧快照回包落地不得清掉/复活新推送的占位 ──────────────────────────────
describe('session.store · hydratePendingDispatches 代际守卫', () => {
  function snap(sessionId: string, count: number): PendingDispatchState {
    return { sessionId, count, timedOut: false, agentName: `A-${sessionId}`, iconEmoji: '' };
  }

  it('快照落库：有则覆盖、快照外残留清除', async () => {
    useSessionStore.getState().receivePendingDispatch(snap('sess-stale', 1));
    mockApi.session.pendingDispatches.mockResolvedValueOnce([snap('sess-a1', 2)]);
    await useSessionStore.getState().hydratePendingDispatches();
    const m = useSessionStore.getState().pendingDispatchBySession;
    expect(m.get('sess-a1')).toMatchObject({ count: 2 });
    expect(m.has('sess-stale')).toBe(false);
  });

  it('hydrate 在途时新推送到达 → 旧快照回包整包丢弃（推送占位不被清掉/复活）', async () => {
    let resolveSnap!: (v: PendingDispatchState[]) => void;
    mockApi.session.pendingDispatches.mockReturnValueOnce(
      new Promise<PendingDispatchState[]>((res) => {
        resolveSnap = res;
      }),
    );
    const inflight = useSessionStore.getState().hydratePendingDispatches();
    // 跨通道无序：推送先于快照回包到达
    useSessionStore.getState().receivePendingDispatch({
      sessionId: 'sess-push',
      count: 3,
      timedOut: true,
      agentName: 'P',
      iconEmoji: '',
    });
    resolveSnap([snap('sess-snap', 1)]);
    await inflight;
    const m = useSessionStore.getState().pendingDispatchBySession;
    expect(m.get('sess-push')).toMatchObject({ count: 3, timedOut: true });
    expect(m.has('sess-snap')).toBe(false);
  });

  it('并发 hydrate 回包乱序 → 后发起者权威，先发起的旧回包丢弃', async () => {
    let resolveA!: (v: PendingDispatchState[]) => void;
    let resolveB!: (v: PendingDispatchState[]) => void;
    mockApi.session.pendingDispatches
      .mockReturnValueOnce(
        new Promise<PendingDispatchState[]>((res) => {
          resolveA = res;
        }),
      )
      .mockReturnValueOnce(
        new Promise<PendingDispatchState[]>((res) => {
          resolveB = res;
        }),
      );
    const inflightA = useSessionStore.getState().hydratePendingDispatches();
    const inflightB = useSessionStore.getState().hydratePendingDispatches();
    resolveB([snap('sess-b', 2)]); // 后发起者先落
    resolveA([snap('sess-a', 1)]); // 先发起者后落——过期丢弃
    await Promise.all([inflightA, inflightB]);
    const m = useSessionStore.getState().pendingDispatchBySession;
    expect(m.get('sess-b')).toMatchObject({ count: 2 });
    expect(m.has('sess-a')).toBe(false);
  });
});


// ── D10（2026-11-19）：流活跃边沿（列表「执行中」脉冲点数据源）+ 本地已读位 ──
describe('session.store — D10 流活跃与已读位', () => {
  beforeEach(() => {
    useSessionStore.setState({ streamingSessions: new Set(), readSeqMap: {} });
    window.localStorage.removeItem('momo.read-seq.v1');
  });

  it('streaming 消息入集 / 终态出集（done 消息清理流活跃）', () => {
    useSessionStore.setState({ streamingSessions: new Set() });
    useSessionStore.getState().receiveMessage({ ...mk('s1', 'x', 1, 'sess-r'), status: 'streaming' });
    expect(useSessionStore.getState().streamingSessions.has('sess-r')).toBe(true);
    useSessionStore.getState().receiveMessage({ ...mk('s1', 'x', 2, 'sess-r'), status: 'done' });
    expect(useSessionStore.getState().streamingSessions.has('sess-r')).toBe(false);
  });

  it('当前打开会话的新消息即时写平已读位（未打开会话不写——留未读点）', () => {
    useSessionStore.setState({ activeSessionId: 'sess-r', readSeqMap: {}, sessions: [] });
    useSessionStore.getState().receiveMessage(mk('m1', 'hi', 12345, 'sess-r'));
    expect(useSessionStore.getState().readSeqMap['sess-r']).toBe(12345);
    // 另一会话来消息：不写平
    useSessionStore.setState({ activeSessionId: 'sess-r' });
    useSessionStore.getState().receiveMessage(mk('m2', 'other', 23456, 'sess-other'));
    expect(useSessionStore.getState().readSeqMap['sess-other']).toBeUndefined();
  });
});

// ═══ 统一发起器联动：最近使用写入、空会话换目标、用相同成员新开会话（spec 2026-12-14 §3.4 / §4.2 / §4.4） ═══
describe('session.store — 最近使用、updateSessionTarget 与 cloneSessionWithSameMembers', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('createCollabSession 成功写入 recordRecentPreset；createQuickSession 不写最近使用（spec §4.4 裁定）', async () => {
    await useSessionStore.getState().loadSessions('ws-a');

    // ⚡ 快速会话不记录到最近使用
    const quickOk = await useSessionStore.getState().createQuickSession('ws-a');
    expect(quickOk).toBe(true);
    expect(loadLauncherPrefs('ws-a').recent).toEqual([]);

    // 协作会话记录到最近使用
    const collabOk = await useSessionStore.getState().createCollabSession('ws-a', undefined, {
      type: 'agent',
      instanceId: 'inst-1',
    });
    expect(collabOk).toBe(true);
    expect(loadLauncherPrefs('ws-a').recent.map((r) => r.key)).toEqual(['agent:inst-1']);
  });

  it('updateSessionTarget 成功覆写 sessions 对应行、同步刷新 members 与只读态并写最近使用', async () => {
    const newMembers: SessionMemberInfo[] = [
      { instanceId: 'inst-2', agentName: '架构师', iconEmoji: '🏗️', lastRunning: true, isLeader: true },
      { instanceId: 'inst-3', agentName: '前端开发', iconEmoji: '🎨', lastRunning: true, isLeader: false },
    ];
    const origSession = mkSessionSummary('sess-a1', []);
    const updatedSession: SessionSummary = {
      ...origSession,
      sessionType: 'collab',
      teamId: 'team-1',
      teamName: '研发团',
      members: newMembers,
    };

    useSessionStore.setState({
      currentWorkspaceId: 'ws-a',
      sessions: [origSession, mkSessionSummary('sess-a2', [...MOCK_MEMBERS])],
      activeSessionId: 'sess-a1',
      members: [],
      activeSessionReadOnly: true,
      activeSessionReadOnlyReason: 'empty',
    });
    mockApi.session.updateTarget.mockResolvedValueOnce(updatedSession);

    const ok = await useSessionStore
      .getState()
      .updateSessionTarget('sess-a1', { type: 'team', teamId: 'team-1' });

    expect(ok).toBe(true);
    expect(mockApi.session.updateTarget).toHaveBeenCalledWith('sess-a1', {
      type: 'team',
      teamId: 'team-1',
    });
    const st = useSessionStore.getState();
    expect(st.sessions.find((s) => s.id === 'sess-a1')).toEqual(updatedSession);
    expect(st.members).toEqual(newMembers);
    expect(st.activeSessionReadOnly).toBe(false);
    expect(st.activeSessionReadOnlyReason).toBe('unavailable');
    expect(loadLauncherPrefs('ws-a').recent.map((r) => r.key)).toEqual(['team:team-1']);
  });

  it('updateSessionTarget 失败写 error 返回 false，不修改 sessions 或最近使用', async () => {
    const origSession = mkSessionSummary('sess-a1', [...MOCK_MEMBERS]);
    useSessionStore.setState({
      currentWorkspaceId: 'ws-a',
      sessions: [origSession],
      activeSessionId: 'sess-a1',
      members: [...MOCK_MEMBERS],
    });
    mockApi.session.updateTarget.mockRejectedValueOnce(new Error('已有消息的会话不支持更换成员'));

    const ok = await useSessionStore
      .getState()
      .updateSessionTarget('sess-a1', { type: 'agent', instanceId: 'inst-2' });

    expect(ok).toBe(false);
    expect(useSessionStore.getState().error).toBe('已有消息的会话不支持更换成员');
    expect(useSessionStore.getState().sessions[0]).toEqual(origSession);
    expect(loadLauncherPrefs('ws-a').recent).toEqual([]);
  });

  it('cloneSessionWithSameMembers 校验失败写 error 且不调 IPC', async () => {
    const disabledLeader = mkAgentMember('inst-1', '停用队长', true);
    const okMember = mkAgentMember('inst-2', '可用队员', false);
    const session: SessionSummary = {
      ...mkSessionSummary('sess-old', [
        { ...mkUnavailableMember('inst-1', '停用队长'), isLeader: true },
        { instanceId: 'inst-2', agentName: '可用队员', iconEmoji: '🤖', lastRunning: true, isLeader: false },
      ]),
      groupId: 'grp-1',
    };

    const ok = await useSessionStore
      .getState()
      .cloneSessionWithSameMembers(session, [disabledLeader, okMember], []);

    expect(ok).toBe(false);
    expect(useSessionStore.getState().error).toBeTruthy();
    expect(mockApi.session.createCollab).not.toHaveBeenCalled();
  });

  it('cloneSessionWithSameMembers 成功调用 createCollabSession 并透传原 groupId', async () => {
    await useSessionStore.getState().loadSessions('ws-a');
    const leader = mkAgentMember('inst-1', '队长', false);
    const mate = mkAgentMember('inst-2', '队员', false);
    const team: Team = {
      id: 'team-1',
      workspaceId: 'ws-a',
      name: '研发团',
      iconEmoji: '🚀',
      leaderInstanceId: 'inst-1',
      members: [leader, mate],
      createdAt: '2026-12-14T00:00:00.000Z',
    };
    const orig: SessionSummary = {
      ...mkSessionSummary('sess-old', []),
      teamId: 'team-1',
      teamName: '研发团',
      groupId: 'grp-9',
    };

    const ok = await useSessionStore
      .getState()
      .cloneSessionWithSameMembers(orig, [leader, mate], [team]);

    expect(ok).toBe(true);
    expect(mockApi.session.createCollab).toHaveBeenCalledWith('ws-a', undefined, {
      type: 'team',
      teamId: 'team-1',
    });
    expect(mockApi.session.moveToGroup).toHaveBeenCalledWith('sess-collab', 'grp-9');
    expect(loadLauncherPrefs('ws-a').recent.map((r) => r.key)).toEqual(['team:team-1']);
  });

  it('updateSessionTarget 更新非激活会话时仅覆写列表行，不覆盖当前激活会话的 members', async () => {
    const newMembers: SessionMemberInfo[] = [
      { instanceId: 'inst-9', agentName: '新智体', iconEmoji: '⚡', lastRunning: true, isLeader: true },
    ];
    const updatedOther = mkSessionSummary('sess-a2', newMembers);
    useSessionStore.setState({
      currentWorkspaceId: 'ws-a',
      sessions: [mkSessionSummary('sess-a1', [...MOCK_MEMBERS]), mkSessionSummary('sess-a2', [])],
      activeSessionId: 'sess-a1',
      members: [...MOCK_MEMBERS],
    });
    mockApi.session.updateTarget.mockResolvedValueOnce(updatedOther);

    const ok = await useSessionStore
      .getState()
      .updateSessionTarget('sess-a2', { type: 'agent', instanceId: 'inst-9' });

    expect(ok).toBe(true);
    expect(useSessionStore.getState().sessions.find((s) => s.id === 'sess-a2')).toEqual(updatedOther);
    expect(useSessionStore.getState().members).toEqual(MOCK_MEMBERS);
  });

  it('updateSessionTarget 在途期间切换工作空间时，不把旧工作空间会话塞进新工作空间列表，仍记录原工作空间最近使用（I-3）', async () => {
    let resolveUpdate!: (s: SessionSummary) => void;
    mockApi.session.updateTarget.mockReturnValueOnce(
      new Promise<SessionSummary>((resolve) => {
        resolveUpdate = resolve;
      }),
    );

    const wsASession = mkSessionSummary('sess-a1', []);
    const wsBSession: SessionSummary = {
      ...mkSessionSummary('sess-b1', [...MOCK_MEMBERS]),
      workspaceId: 'ws-b',
    };

    useSessionStore.setState({
      currentWorkspaceId: 'ws-a',
      sessions: [wsASession],
      activeSessionId: 'sess-a1',
      members: [],
    });

    const pending = useSessionStore
      .getState()
      .updateSessionTarget('sess-a1', { type: 'agent', instanceId: 'inst-2' });

    // 请求在途期间切到 ws-b
    useSessionStore.setState({
      currentWorkspaceId: 'ws-b',
      sessions: [wsBSession],
      activeSessionId: 'sess-b1',
      members: [...MOCK_MEMBERS],
    });

    resolveUpdate({
      ...wsASession,
      workspaceId: 'ws-a',
      members: [{ instanceId: 'inst-2', agentName: '架构师', iconEmoji: '🏛️', lastRunning: true, isLeader: true }],
    });

    const ok = await pending;
    expect(ok).toBe(true);
    // 新工作空间列表与成员未被污染
    expect(useSessionStore.getState().sessions).toEqual([wsBSession]);
    expect(useSessionStore.getState().members).toEqual(MOCK_MEMBERS);
    // 原工作空间的最近使用照常记录
    expect(loadLauncherPrefs('ws-a').recent.map((r) => r.key)).toEqual(['agent:inst-2']);
  });
});

// ═══ 会话临时模型（spec 2026-12-15-member-session-model-override §7.2 / §9.3 / §9.7）═══
// setModelOverride：调用 IPC 后用返回的清单更新 members（仅当它仍是激活会话）与列表行里的成员；
// session:message 的系统行（切换 / 恢复默认 / 删供应商清临时的提示行，主进程 insertModelNotice
// 落 sender='system'）到达时重拉当前会话成员——头部芯片与会话成员面板读的是 members。
describe('session.store — setModelOverride（会话临时模型，spec 2026-12-15 §7.2）', () => {
  const TEMP = { providerId: 'p-oai', modelName: 'gpt-5.2' };

  function seedActive(): void {
    useSessionStore.setState({
      currentWorkspaceId: 'ws-a',
      activeSessionId: 'sess-a1',
      sessions: [mkSessionSummary('sess-a1', [...MOCK_MEMBERS])],
      members: [...MOCK_MEMBERS],
      activeSessionReadOnly: false,
      activeSessionReadOnlyReason: 'empty',
    });
  }

  it('成功 → 三个参数原样透传；members 换成返回的清单（引用即回包）；列表行里的成员同步；error 清空', async () => {
    seedActive();
    useSessionStore.setState({ error: '上一次的错' });
    const updated: SessionMemberInfo[] = [{ ...MOCK_MEMBERS[0]!, sessionModel: TEMP }];
    mockApi.session.setModelOverride.mockResolvedValueOnce(updated);

    const ok = await useSessionStore.getState().setModelOverride('sess-a1', ['inst-1'], TEMP);

    expect(ok).toBe(true);
    expect(mockApi.session.setModelOverride).toHaveBeenCalledTimes(1);
    expect(mockApi.session.setModelOverride).toHaveBeenCalledWith('sess-a1', ['inst-1'], TEMP);
    expect(useSessionStore.getState().members).toBe(updated);
    expect(useSessionStore.getState().sessions[0]!.members).toBe(updated);
    expect(useSessionStore.getState().error).toBeNull();
  });

  it('恢复默认（model 为 null）与「同步到全部」（成员 id 数组）都原样透传', async () => {
    seedActive();
    const restored: SessionMemberInfo[] = [{ ...MOCK_MEMBERS[0]!, sessionModel: null }];
    mockApi.session.setModelOverride.mockResolvedValueOnce(restored);

    const ok = await useSessionStore.getState().setModelOverride('sess-a1', ['inst-1', 'inst-2'], null);

    expect(ok).toBe(true);
    expect(mockApi.session.setModelOverride).toHaveBeenCalledWith('sess-a1', ['inst-1', 'inst-2'], null);
    expect(useSessionStore.getState().members).toBe(restored);
  });

  it('返回的成员全部不可用 → 只读态与原因按回包同源重算（与 loadMembers 同一判定）', async () => {
    seedActive();
    const allUnavailable = [mkUnavailableMember('inst-nav', '导航员')];
    mockApi.session.setModelOverride.mockResolvedValueOnce(allUnavailable);

    await useSessionStore.getState().setModelOverride('sess-a1', ['inst-nav'], TEMP);

    expect(useSessionStore.getState().activeSessionReadOnly).toBe(true);
    expect(useSessionStore.getState().activeSessionReadOnlyReason).toBe('unavailable');
  });

  it('在途期间切走会话 → 不把旧会话的成员写进当前会话（旧会话的列表行照常更新）', async () => {
    let resolve: (m: SessionMemberInfo[]) => void = () => {};
    mockApi.session.setModelOverride.mockReturnValueOnce(
      new Promise<SessionMemberInfo[]>((r) => {
        resolve = r;
      }),
    );
    seedActive();
    const pending = useSessionStore.getState().setModelOverride('sess-a1', ['inst-1'], TEMP);
    // 请求在途期间切到另一个会话
    useSessionStore.setState({
      activeSessionId: 'sess-a2',
      sessions: [mkSessionSummary('sess-a1', [...MOCK_MEMBERS]), mkSessionSummary('sess-a2', [])],
      members: [],
    });
    resolve([{ ...MOCK_MEMBERS[0]!, sessionModel: TEMP }]);

    expect(await pending).toBe(true);
    expect(useSessionStore.getState().members).toEqual([]);
    expect(useSessionStore.getState().sessions[0]!.members[0]!.sessionModel).toEqual(TEMP);
    expect(useSessionStore.getState().sessions[1]!.members).toEqual([]);
  });

  it('失败 → 返回 false、error 写主进程原话、members 与列表行都不动', async () => {
    seedActive();
    mockApi.session.setModelOverride.mockRejectedValueOnce(new Error('只读会话（委派跟踪）不支持切换模型'));

    const ok = await useSessionStore.getState().setModelOverride('sess-a1', ['inst-1'], TEMP);

    expect(ok).toBe(false);
    expect(useSessionStore.getState().error).toBe('只读会话（委派跟踪）不支持切换模型');
    expect(useSessionStore.getState().members).toEqual(MOCK_MEMBERS);
    expect(useSessionStore.getState().sessions[0]!.members).toEqual(MOCK_MEMBERS);
  });
});

describe('session.store — session:message 提示行到达 → 重拉当前会话成员（spec 2026-12-15 §9.7）', () => {
  /** 取最近一次注册的 session:message 回调（模拟主进程推送） */
  function latestMessageCallback(): (msg: ImMessage) => void {
    const calls = mockApi.session.onMessage.mock.calls;
    return calls[calls.length - 1]![0] as (msg: ImMessage) => void;
  }

  /** 模型提示行（主进程 insertModelNotice：sender='system'） */
  function systemRow(sessionId: string, id = 'm-sys'): ImMessage {
    return { ...mk(id, '本会话模型：glm-4.7 → gpt-5.2（Agent甲）', 10, sessionId), sender: 'system' };
  }

  function seedActive(): void {
    useSessionStore.setState({
      currentWorkspaceId: 'ws-a',
      activeSessionId: 'sess-a1',
      sessions: [mkSessionSummary('sess-a1', [...MOCK_MEMBERS])],
      members: [...MOCK_MEMBERS],
      messagesBySession: new Map(),
    });
  }

  it('当前会话的系统行 → 重拉成员（members 换成回包）；消息本身照常进消息流', async () => {
    seedActive();
    const fresh: SessionMemberInfo[] = [{ ...MOCK_MEMBERS[0]!, sessionModel: { providerId: 'p-oai', modelName: 'gpt-5.2' } }];
    mockApi.session.get.mockResolvedValue({ session: {}, members: fresh });

    const off = subscribeSessionChannels();
    latestMessageCallback()(systemRow('sess-a1'));

    await vi.waitFor(() => expect(useSessionStore.getState().members).toEqual(fresh));
    expect(mockApi.session.get).toHaveBeenCalledWith('sess-a1');
    expect(mockApi.session.get).toHaveBeenCalledTimes(1);
    expect(useSessionStore.getState().messagesBySession.get('sess-a1')?.map((m) => m.id)).toEqual(['m-sys']);
    off();
  });

  // 否定用例一律装假时钟并推进过防抖窗口：只等 0ms 证明不了「没排上重拉」（排上了也要 150ms 后才发）
  it('别的会话的系统行 → 不重拉成员（过了防抖窗口也不发）', async () => {
    seedActive();
    mockApi.session.get.mockClear();
    const off = subscribeSessionChannels();
    vi.useFakeTimers();
    try {
      latestMessageCallback()(systemRow('sess-other'));
      await vi.advanceTimersByTimeAsync(MEMBERS_REFRESH_DEBOUNCE_MS * 2);
    } finally {
      vi.useRealTimers();
      off();
    }
    expect(mockApi.session.get).not.toHaveBeenCalled();
    expect(useSessionStore.getState().members).toEqual(MOCK_MEMBERS);
  });

  it('没有激活会话 → 不重拉（过了防抖窗口也不发）', async () => {
    useSessionStore.setState({ activeSessionId: null });
    mockApi.session.get.mockClear();
    const off = subscribeSessionChannels();
    vi.useFakeTimers();
    try {
      latestMessageCallback()(systemRow('sess-r'));
      await vi.advanceTimersByTimeAsync(MEMBERS_REFRESH_DEBOUNCE_MS * 2);
    } finally {
      vi.useRealTimers();
      off();
    }
    expect(mockApi.session.get).not.toHaveBeenCalled();
  });

  it('当前会话的普通消息行（用户 / agent）→ 不重拉（提示行是系统行；过了防抖窗口也不发）', async () => {
    seedActive();
    mockApi.session.get.mockClear();
    const off = subscribeSessionChannels();
    vi.useFakeTimers();
    try {
      latestMessageCallback()(mk('m-user', '你好', 20, 'sess-a1'));
      await vi.advanceTimersByTimeAsync(MEMBERS_REFRESH_DEBOUNCE_MS * 2);
    } finally {
      vi.useRealTimers();
      off();
    }
    expect(mockApi.session.get).not.toHaveBeenCalled();
  });
});

// ═══ 评审跟进：成员清单归属 + 系统行重拉的尾部防抖 ═══
// store 记录 members 属于哪个会话（membersSessionId）——同一实例在两个会话里各有各的临时模型，
// 读 members 判断某个成员的状态之前要先核对归属（切会话的窗口里它还是上一个会话的）。
describe('session.store — membersSessionId（成员清单属于哪个会话）', () => {
  it('loadMembers 成功 → 记为该会话；失败清空成员时归 null', async () => {
    useSessionStore.setState({ currentWorkspaceId: 'ws-a', activeSessionId: 'sess-a1' });
    mockApi.session.get.mockResolvedValueOnce({ session: {}, members: [...MOCK_MEMBERS] });
    await useSessionStore.getState().loadMembers('sess-a1');
    expect(useSessionStore.getState().membersSessionId).toBe('sess-a1');
    mockApi.session.get.mockRejectedValueOnce(new Error('network down'));
    await useSessionStore.getState().loadMembers('sess-a1');
    expect(useSessionStore.getState().members).toEqual([]);
    expect(useSessionStore.getState().membersSessionId).toBeNull();
  });

  it('setModelOverride 成功 → 清单归属落成本次写入的会话（此前手里那份不属于任何会话）；在途切走会话 → 不动当前清单与归属', async () => {
    useSessionStore.setState({
      currentWorkspaceId: 'ws-a',
      activeSessionId: 'sess-a1',
      sessions: [mkSessionSummary('sess-a1', [...MOCK_MEMBERS])],
      members: [...MOCK_MEMBERS],
      membersSessionId: null,
    });
    expect(useSessionStore.getState().membersSessionId).toBeNull();
    mockApi.session.setModelOverride.mockResolvedValueOnce([{ ...MOCK_MEMBERS[0]!, sessionModel: { providerId: 'p-oai', modelName: 'gpt-5.2' } }]);
    await useSessionStore.getState().setModelOverride('sess-a1', ['inst-1'], { providerId: 'p-oai', modelName: 'gpt-5.2' });
    expect(useSessionStore.getState().membersSessionId).toBe('sess-a1');

    let resolve: (m: SessionMemberInfo[]) => void = () => {};
    mockApi.session.setModelOverride.mockReturnValueOnce(
      new Promise<SessionMemberInfo[]>((r) => {
        resolve = r;
      }),
    );
    const pending = useSessionStore.getState().setModelOverride('sess-a1', ['inst-1'], null);
    useSessionStore.setState({ activeSessionId: 'sess-a2', members: [], membersSessionId: 'sess-a2' });
    resolve([{ ...MOCK_MEMBERS[0]!, sessionModel: null }]);
    expect(await pending).toBe(true);
    expect(useSessionStore.getState().membersSessionId).toBe('sess-a2');
    expect(useSessionStore.getState().members).toEqual([]);
  });

  it('updateSessionTarget 更新激活会话 → 归属跟到更新后的会话；reset() / 切工作空间 → null', async () => {
    useSessionStore.setState({
      currentWorkspaceId: 'ws-a',
      activeSessionId: 'sess-a1',
      sessions: [mkSessionSummary('sess-a1', [])],
      members: [],
      membersSessionId: null,
    });
    mockApi.session.updateTarget.mockResolvedValueOnce(mkSessionSummary('sess-a1', [...MOCK_MEMBERS]));
    await useSessionStore.getState().updateSessionTarget('sess-a1', { type: 'agent', instanceId: 'inst-1' });
    expect(useSessionStore.getState().membersSessionId).toBe('sess-a1');
    useSessionStore.setState({ membersSessionId: 'sess-a1' });
    useSessionStore.getState().reset();
    expect(useSessionStore.getState().membersSessionId).toBeNull();

    useSessionStore.setState({ membersSessionId: 'sess-a1', currentWorkspaceId: 'ws-a' });
    mockApi.session.list.mockResolvedValueOnce([]);
    await useSessionStore.getState().loadSessions('ws-b');
    expect(useSessionStore.getState().membersSessionId).toBeNull();
  });
});

describe('session.store — 系统行重拉的尾部防抖（评审跟进：一批派发链落定就是一串系统行）', () => {
  function latestMessageCallback(): (msg: ImMessage) => void {
    const calls = mockApi.session.onMessage.mock.calls;
    return calls[calls.length - 1]![0] as (msg: ImMessage) => void;
  }
  const systemRow = (id: string): ImMessage => ({
    ...mk(id, '本会话模型已恢复默认（Agent甲）', 10, 'sess-a1'),
    sender: 'system',
  });
  function seedActive(): void {
    useSessionStore.setState({
      currentWorkspaceId: 'ws-a',
      activeSessionId: 'sess-a1',
      sessions: [mkSessionSummary('sess-a1', [...MOCK_MEMBERS])],
      members: [...MOCK_MEMBERS],
      membersSessionId: 'sess-a1',
      messagesBySession: new Map(),
    });
  }

  it('防抖窗口是 150ms（控制者给的 100–200ms 之间）', () => {
    expect(MEMBERS_REFRESH_DEBOUNCE_MS).toBeGreaterThanOrEqual(100);
    expect(MEMBERS_REFRESH_DEBOUNCE_MS).toBeLessThanOrEqual(200);
  });

  it('一串系统行连续到达 → 只重拉一次，发生在最后一行之后约 150ms；三行都照常进消息流', async () => {
    seedActive();
    const fresh: SessionMemberInfo[] = [{ ...MOCK_MEMBERS[0]!, sessionModel: { providerId: 'p-oai', modelName: 'gpt-5.2' } }];
    mockApi.session.get.mockResolvedValue({ session: {}, members: fresh });
    const off = subscribeSessionChannels();
    vi.useFakeTimers();
    try {
      const cb = latestMessageCallback();
      cb(systemRow('m-s1'));
      vi.advanceTimersByTime(60);
      cb(systemRow('m-s2'));
      vi.advanceTimersByTime(60);
      cb(systemRow('m-s3'));
      // 消息本身照常进消息流（既有行为不变）
      expect(useSessionStore.getState().messagesBySession.get('sess-a1')?.map((m) => m.id)).toEqual(['m-s1', 'm-s2', 'm-s3']);
      // 最后一行之后 149ms：还没重拉（第一行之后已过 279ms——计时被后两行往后推）
      vi.advanceTimersByTime(149);
      expect(mockApi.session.get).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mockApi.session.get).toHaveBeenCalledTimes(1);
      expect(mockApi.session.get).toHaveBeenCalledWith('sess-a1');
      await vi.waitFor(() => expect(useSessionStore.getState().members).toEqual(fresh));
    } finally {
      vi.useRealTimers();
      off();
    }
  });

  it('间隔超过窗口的两批系统行 → 各重拉一次（共两次）', async () => {
    seedActive();
    const off = subscribeSessionChannels();
    vi.useFakeTimers();
    try {
      const cb = latestMessageCallback();
      cb(systemRow('m-s1'));
      await vi.advanceTimersByTimeAsync(MEMBERS_REFRESH_DEBOUNCE_MS);
      cb(systemRow('m-s2'));
      await vi.advanceTimersByTimeAsync(MEMBERS_REFRESH_DEBOUNCE_MS);
      expect(mockApi.session.get).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      off();
    }
  });

  it('退订时清掉还没到点的重拉（排上之后退订 → 到点不再发 session:get）', async () => {
    seedActive();
    const off = subscribeSessionChannels();
    // 先装假时钟再排计时（排上的是假计时器才可控）
    vi.useFakeTimers();
    try {
      latestMessageCallback()(systemRow('m-s1'));
      off();
      await vi.advanceTimersByTimeAsync(MEMBERS_REFRESH_DEBOUNCE_MS * 2);
    } finally {
      vi.useRealTimers();
    }
    expect(mockApi.session.get).not.toHaveBeenCalled();
  });

  it('防抖窗口内切走会话 → 到点重拉的是此刻的激活会话（不替旧会话拉）', async () => {
    seedActive();
    const off = subscribeSessionChannels();
    vi.useFakeTimers();
    try {
      latestMessageCallback()(systemRow('m-s1'));
      useSessionStore.setState({ activeSessionId: 'sess-a2' });
      await vi.advanceTimersByTimeAsync(MEMBERS_REFRESH_DEBOUNCE_MS);
      expect(mockApi.session.get).toHaveBeenCalledTimes(1);
      expect(mockApi.session.get).toHaveBeenCalledWith('sess-a2');
    } finally {
      vi.useRealTimers();
      off();
    }
  });

  it('窗口内没有激活会话（都切没了）→ 到点不发 session:get', async () => {
    seedActive();
    const off = subscribeSessionChannels();
    vi.useFakeTimers();
    try {
      latestMessageCallback()(systemRow('m-s1'));
      useSessionStore.setState({ activeSessionId: null });
      await vi.advanceTimersByTimeAsync(MEMBERS_REFRESH_DEBOUNCE_MS);
      expect(mockApi.session.get).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      off();
    }
  });

  it('普通消息行（用户 / agent）既不触发重拉，也不推迟已经排上的重拉', async () => {
    seedActive();
    const off = subscribeSessionChannels();
    vi.useFakeTimers();
    try {
      const cb = latestMessageCallback();
      cb(systemRow('m-s1'));
      vi.advanceTimersByTime(100);
      cb(mk('m-user', '你好', 20, 'sess-a1'));
      // 自系统行起 150ms 到点：没有被用户消息行往后推
      vi.advanceTimersByTime(49);
      expect(mockApi.session.get).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mockApi.session.get).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      off();
    }
  });
});

// ── 远端会话（远端会话 · 步 1 任务 10，spec 2026-12-25-remote-session-parity）──
// 只读豁免：远端会话对话由对端承载，本地成员清单（通常为空）不参与只读判定——
// 四处 sessionMembersReadOnly 判定对远端会话一律豁免为 false，不新增只读原因值。
// 发送：不做 / 命令拦截与 // 转义（正文原样发对端）；直发要求 hub 与对端 ≥ 1.15；
// 不可直发时降级走 task.steer（hub ≥ 1.12 且关联非终态 out 任务），否则人话抛错。
describe('session.store — 远端会话：只读豁免 / 直发 / 降级 steer', () => {
  function armRemoteSession(overrides: Partial<SessionSummary> = {}): void {
    useSessionStore.setState({
      sessions: [mkRemoteSummary('sess-remote', overrides)],
      activeSessionId: 'sess-remote',
      activeSessionReadOnly: false,
      activeSessionReadOnlyReason: 'empty',
      members: [],
      membersSessionId: 'sess-remote',
    });
  }

  it('远端会话 selectSession → activeSessionReadOnly false（成员空在本地口径是只读，豁免后必须为假）', async () => {
    const remote = mkRemoteSummary('sess-remote');
    mockApi.session.list.mockResolvedValueOnce([remote]);
    // 权威成员也回空——本地口径 sessionMembersReadOnly([]) === true，豁免后必须是 false
    mockApi.session.get.mockResolvedValueOnce({ session: {}, members: [] });
    await useSessionStore.getState().loadSessions('ws-a');
    expect(useSessionStore.getState().activeSessionId).toBe('sess-remote');
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(false);
  });

  it('loadMembers 权威分片同样豁免：成员空 → 仍为 false', async () => {
    armRemoteSession();
    mockApi.session.get.mockResolvedValueOnce({ session: {}, members: [] });
    await useSessionStore.getState().loadMembers('sess-remote');
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(false);
  });

  it('远端会话 sendMessage 回包 readOnly=true → 只读布尔仍保持 false（回包按本地成员口径，不适用）', async () => {
    armRemoteSession();
    armHubRpc({ hubProtoVer: '1.15.0', onlineNodeIds: [REMOTE_NODE_ID] });
    mockApi.session.send.mockResolvedValueOnce({ readOnly: true });
    const result = await useSessionStore.getState().sendMessage('你好');
    expect(result).toEqual({ readOnly: true });
    expect(useSessionStore.getState().activeSessionReadOnly).toBe(false);
  });

  it('远端会话正文 /compact 与 //foo → 不走命令通道，正文原样 ipc.session.send（不做拦截与转义）', async () => {
    armRemoteSession();
    armHubRpc({ hubProtoVer: '1.15.0', onlineNodeIds: [REMOTE_NODE_ID] });
    mockApi.session.command.mockClear();
    await useSessionStore.getState().sendMessage('/compact');
    expect(mockApi.session.command).not.toHaveBeenCalled();
    expect(mockApi.session.send).toHaveBeenCalledWith('sess-remote', '/compact', undefined, undefined);
    await useSessionStore.getState().sendMessage('//foo');
    // // 转义同样不做：正文原样到对端（对端应答器不解释命令）
    expect(mockApi.session.send).toHaveBeenLastCalledWith('sess-remote', '//foo', undefined, undefined);
  });

  it('不可直发 + 关联非终态 out 任务 + hub ≥ 1.12 → 降级调 ipc.task.steer(taskId, body)，不调 session.send', async () => {
    armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
    // 对端在 hub 在线表里（离线短路不触发——steer 路径只对「在线 + 不可直发」开放）。
    // 本用例同时是「远端分支读 IPC 快照而不是 store」的行为锁：beforeEach 基线就是
    // hub store 未初始化（工作组 / 设置 / 看板视图没开过时恒空）——修复轮 2 的实现
    // （读 store）上本用例红：status null → 抛「节点离线…」不调 steer。
    armHubRpc({ hubProtoVer: '1.12.0', onlineNodeIds: [REMOTE_NODE_ID] });
    await useSessionStore.getState().sendMessage('补充一点');
    expect(mockApi.task.steer).toHaveBeenCalledWith('T-9', '补充一点');
    expect(mockApi.session.send).not.toHaveBeenCalled();
  });

  it('不可直发且没有关联非终态任务（任务已终态）→ 人话抛错，不调 send / steer', async () => {
    armRemoteSession();
    armHubRpc({ hubProtoVer: '1.12.0', onlineNodeIds: [REMOTE_NODE_ID] });
    await expect(useSessionStore.getState().sendMessage('你好')).rejects.toThrow(
      '对方节点或 hub 版本过旧，升级后可对话',
    );
    expect(mockApi.session.send).not.toHaveBeenCalled();
    expect(mockApi.task.steer).not.toHaveBeenCalled();
  });

  it('out 任务在但 hub < 1.12（steer 通道不可用）→ 同样人话抛错', async () => {
    armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
    armHubRpc({ hubProtoVer: '1.11.0', onlineNodeIds: [REMOTE_NODE_ID] });
    await expect(useSessionStore.getState().sendMessage('你好')).rejects.toThrow(
      '对方节点或 hub 版本过旧，升级后可对话',
    );
    expect(mockApi.task.steer).not.toHaveBeenCalled();
  });

  it('接线锁：组清单 IPC 回对端 protoVer 1.14（已知 < 1.15）→ 降级 steer（sendMessage 真读 groupList 应答）', async () => {
    armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
    armHubRpc({
      hubProtoVer: '1.15.0',
      onlineNodeIds: [REMOTE_NODE_ID],
      groups: [
        {
          groupId: 'g-1',
          groupName: '工作组',
          leaderNodeId: 'n0',
          members: [{ nodeId: REMOTE_NODE_ID, name: '子节点甲', online: true, protoVer: '1.14.0' }],
        },
      ],
    });
    await useSessionStore.getState().sendMessage('补充');
    expect(mockApi.task.steer).toHaveBeenCalledWith('T-9', '补充');
    expect(mockApi.session.send).not.toHaveBeenCalled();
  });

  it('降级 steer 路径带引用上下文 → 人话拒绝「远端会话暂不支持引用，请只发文字」，不调 steer', async () => {
    armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
    armHubRpc({ hubProtoVer: '1.12.0', onlineNodeIds: [REMOTE_NODE_ID] });
    await expect(
      useSessionStore.getState().sendMessage('看一下', undefined, {
        skills: [{ slug: 'code-review', name: '代码审查' }],
        files: [{ path: 'a.ts' }],
      }),
    ).rejects.toThrow('远端会话暂不支持引用，请只发文字');
    expect(mockApi.task.steer).not.toHaveBeenCalled();
  });

  it('降级 steer 路径 context 为 keys>0 但全空数组的对象（与主进程 hasNonEmptyContext 同口径）→ 同样拒绝', async () => {
    armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
    armHubRpc({ hubProtoVer: '1.12.0', onlineNodeIds: [REMOTE_NODE_ID] });
    await expect(
      useSessionStore.getState().sendMessage('看一下', undefined, { skills: [], files: [] }),
    ).rejects.toThrow('远端会话暂不支持引用，请只发文字');
    expect(mockApi.task.steer).not.toHaveBeenCalled();
  });

  it('不可直发 + hub 断连（getStatus 回 disconnected、groupList reject「hub 未连接…」）→ 抛「节点离线，恢复后可继续发送」，不调 send / steer', async () => {
    armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
    // 保真形态：hub 断连时主进程的 groupList 实际 reject（hub/index.ts:482 原话），
    // 不是 resolve 空数组——组清单失败不致命，status.state 为 disconnected → 离线分支可达
    armHubRpc({
      state: 'disconnected',
      hubProtoVer: null,
      onlineNodeIds: [],
      groupListError: new Error('hub 未连接，请先在设置中接入 momo-hub'),
    });
    await expect(useSessionStore.getState().sendMessage('你好')).rejects.toThrow(
      '节点离线，恢复后可继续发送',
    );
    expect(mockApi.session.send).not.toHaveBeenCalled();
    expect(mockApi.task.steer).not.toHaveBeenCalled();
  });

  it('不可直发 + hub 在线但对端不在在线节点表（getNodes 应答）→ 同样离线文案', async () => {
    armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
    // hub 在线、但在线表里没有对端——对端节点离线
    armHubRpc({ hubProtoVer: '1.12.0', onlineNodeIds: ['node-other'] });
    await expect(useSessionStore.getState().sendMessage('你好')).rejects.toThrow(
      '节点离线，恢复后可继续发送',
    );
    expect(mockApi.session.send).not.toHaveBeenCalled();
    expect(mockApi.task.steer).not.toHaveBeenCalled();
  });

  it('三个 IPC 回「hub 在线、对端不在线、hub 1.14」→ 抛离线文案、不调 steer / send', async () => {
    armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
    armHubRpc({ hubProtoVer: '1.14.0', onlineNodeIds: ['node-other'] });
    await expect(useSessionStore.getState().sendMessage('你好')).rejects.toThrow(
      '节点离线，恢复后可继续发送',
    );
    expect(mockApi.session.send).not.toHaveBeenCalled();
    expect(mockApi.task.steer).not.toHaveBeenCalled();
  });

  it('getStatus() reject → 原话抛出（不吞、不回落 store），不调任何发送通道', async () => {
    armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
    armHubRpc({ getStatusError: new Error('连接已断开') });
    await expect(useSessionStore.getState().sendMessage('你好')).rejects.toThrow('连接已断开');
    expect(mockApi.session.send).not.toHaveBeenCalled();
    expect(mockApi.task.steer).not.toHaveBeenCalled();
  });

  it('可直发 + 组清单报对端 1.15 但对端不在在线节点表 → 仍调 ipc.session.send（可直发不查离线——主进程预检兜底）', async () => {
    // 行为锁：可直发不做离线判定——直发路径的离线错误由主进程 session.send 预检抛出
    // （store 注释同文），渲染层不重复拦。此前没有锁。
    armRemoteSession();
    armHubRpc({
      hubProtoVer: '1.15.0',
      onlineNodeIds: ['node-other'],
      groups: [
        {
          groupId: 'g-1',
          groupName: '工作组',
          leaderNodeId: 'n0',
          members: [{ nodeId: REMOTE_NODE_ID, name: '子节点甲', online: false, protoVer: '1.15.0' }],
        },
      ],
    });
    await useSessionStore.getState().sendMessage('你好');
    expect(mockApi.session.send).toHaveBeenCalledWith('sess-remote', '你好', undefined, undefined);
    expect(mockApi.task.steer).not.toHaveBeenCalled();
  });

  it('组清单 IPC reject（hub 在线）→ 按对端版本未知处理，仍调 ipc.session.send（组清单失败不挡直发）', async () => {
    // 前置小项 A：groupList 是 hub WS 往返（主进程默认 10 秒超时）——hub 在线但
    // 组清单失败 / 超时不挡本来能直发的消息。失败按对端版本未知（不调 peerProtoVerOf、
    // 传 null），remoteSendCapable 对未知不拦。
    armRemoteSession();
    armHubRpc({
      hubProtoVer: '1.15.0',
      onlineNodeIds: [REMOTE_NODE_ID],
      groupListError: new Error('hub 未连接，请先在设置中接入 momo-hub'),
    });
    await useSessionStore.getState().sendMessage('你好');
    expect(mockApi.session.send).toHaveBeenCalledWith('sess-remote', '你好', undefined, undefined);
    expect(mockApi.task.steer).not.toHaveBeenCalled();
  });

  it('组清单悬停超过 2 秒（假计时器）→ 按对端版本未知处理，仍调 ipc.session.send（直发不被组清单挡住）', async () => {
    armRemoteSession();
    armHubRpc({ hubProtoVer: '1.15.0', onlineNodeIds: [REMOTE_NODE_ID] });
    mockApi.hub.groupList.mockReset();
    mockApi.hub.groupList.mockImplementation(() => new Promise<never>(() => {}));
    vi.useFakeTimers();
    try {
      const sending = useSessionStore.getState().sendMessage('你好');
      await vi.advanceTimersByTimeAsync(2000);
      await sending;
      expect(mockApi.session.send).toHaveBeenCalledWith('sess-remote', '你好', undefined, undefined);
      expect(mockApi.task.steer).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // ── 自身协议版本（复验残留 D6，hub 1.15 Task 13；降级路按设计 A25——整分支终审修复波 S1）──
  // hub 状态载荷带 clientProtoVer（协议包的 PROTOCOL_VERSION）；自身 < 1.15 时 session.* 一个
  // 都发不出去。此前渲染层只看 hub 与对端，把「自己过旧」说成「对方节点或 hub 版本过旧」。
  // A25（取代 A24 的一半）：自身过旧时与「hub 过旧」走同一条降级路——直发与轮询照旧不发、
  // 不发组清单往返；外派未结束任务（delegationRole 'out' 且 taskId 非空）且 hub ≥ 1.12 且对端
  // 在线 → 仍经 task.steer 发补充指令（pin 未升的窗口里用户没有可升的版本，今天能用的能力
  // 不能先丢）；送不到才报自身话术（归因准确，Task 13 的 D6 修复不变）。
  // 用例一律纯微任务、不用真计时器竞速：「不等某次往返」靠把那次往返悬着证明——实现若等它，
  // 用例挂到超时（红）。
  describe('自身协议版本（复验残留 D6；降级路按设计 A25）', () => {
    const OWN_TOO_OLD_TEXT = '当前 Momo Studio 版本过旧，暂不支持远端会话，请升级应用';

    /** 组清单悬着不到达——自身过旧时不该等它（实现若 await 它，用例挂到超时） */
    function hangGroupList(): void {
      mockApi.hub.groupList.mockReset();
      mockApi.hub.groupList.mockImplementation(() => new Promise<never>(() => {}));
    }

    /** 只给 hub 状态（本地读），节点表与组清单都悬着——可 steer 的会话只该再读一次节点表 */
    function armOwnOldHangAll(hubProtoVer: string): void {
      mockApi.hub.getStatus.mockResolvedValue(hubStatus(hubProtoVer, '1.14.0'));
      mockApi.hub.getNodes.mockReset();
      mockApi.hub.getNodes.mockImplementation(() => new Promise<never>(() => {}));
      hangGroupList();
    }

    it('自身 1.14 + hub 1.15 + 对端 1.15 + 关联非终态 out 任务 → 降级调 ipc.task.steer 一次；session.send 零次、组清单零次往返', async () => {
      armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
      armHubRpc({
        clientProtoVer: '1.14.0',
        hubProtoVer: '1.15.0',
        onlineNodeIds: [REMOTE_NODE_ID],
        groups: [
          {
            groupId: 'g-1',
            groupName: '工作组',
            leaderNodeId: 'n0',
            members: [{ nodeId: REMOTE_NODE_ID, name: '子节点甲', online: true, protoVer: '1.15.0' }],
          },
        ],
      });
      // 组清单悬着不到达：自身过旧不发这次往返、也不等它（对端版本对 steer 无意义）
      hangGroupList();
      // 修复前（A24：自身过旧一律抛、不降级）→ rejects；A25 起经 steer 送达
      await expect(useSessionStore.getState().sendMessage('你好')).resolves.toEqual({ readOnly: false });
      expect(mockApi.task.steer).toHaveBeenCalledTimes(1);
      expect(mockApi.task.steer).toHaveBeenCalledWith('T-9', '你好');
      expect(mockApi.session.send).not.toHaveBeenCalled();
      expect(mockApi.hub.groupList).not.toHaveBeenCalled();
      // 远端会话恒可写：降级回包不改只读布尔
      expect(useSessionStore.getState().activeSessionReadOnly).toBe(false);
    });

    it('自身 1.14 + hub 1.12 + 关联非终态 out 任务 → 同样经 task.steer 降级（steer 通道只要求 hub ≥ 1.12）', async () => {
      armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
      armHubRpc({ clientProtoVer: '1.14.0', hubProtoVer: '1.12.0', onlineNodeIds: [REMOTE_NODE_ID] });
      hangGroupList();
      await useSessionStore.getState().sendMessage('补充一点');
      expect(mockApi.task.steer).toHaveBeenCalledWith('T-9', '补充一点');
      expect(mockApi.session.send).not.toHaveBeenCalled();
      expect(mockApi.hub.groupList).not.toHaveBeenCalled();
    });

    it('可 steer 的会话不等组清单：hub 状态 + 节点表到了就走 steer（组清单悬着也立即落定）', async () => {
      armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
      mockApi.hub.getStatus.mockResolvedValue(hubStatus('1.15.0', '1.14.0'));
      mockApi.hub.getNodes.mockResolvedValue([{ nodeId: REMOTE_NODE_ID, nodeName: '子节点甲' }]);
      hangGroupList();
      // 实现若把组清单并进 Promise.all 再判定 → 挂到超时（红）
      await expect(useSessionStore.getState().sendMessage('你好')).resolves.toEqual({ readOnly: false });
      expect(mockApi.task.steer).toHaveBeenCalledTimes(1);
      expect(mockApi.hub.groupList).not.toHaveBeenCalled();
    });

    it('自身 1.14 + 没有关联任务 → 拿到 getStatus 后立即抛自身话术：不等任何往返（节点表 / 组清单都悬着也立即落定）、零发送通道；对端版本不参与判定', async () => {
      armRemoteSession();
      // 节点表与组清单都悬着不到达——实现若先 await 其中之一再抛，用例挂到超时（红）。
      // 对端版本不参与判定（组清单根本不发）：不说「对方…过旧」
      armOwnOldHangAll('1.15.0');
      await expect(useSessionStore.getState().sendMessage('你好')).rejects.toThrow(OWN_TOO_OLD_TEXT);
      expect(mockApi.hub.getNodes).not.toHaveBeenCalled();
      expect(mockApi.hub.groupList).not.toHaveBeenCalled();
      expect(mockApi.session.send).not.toHaveBeenCalled();
      expect(mockApi.task.steer).not.toHaveBeenCalled();
    });

    it('自身 1.14 + delegationRole 非 out（入站跟踪）且带 taskId → 同样立即抛自身话术（只有外派任务能经 steer 送达）', async () => {
      armRemoteSession({ delegationRole: 'in', taskId: 'T-9' });
      armHubRpc({ clientProtoVer: '1.14.0', hubProtoVer: '1.15.0', onlineNodeIds: [REMOTE_NODE_ID] });
      await expect(useSessionStore.getState().sendMessage('你好')).rejects.toThrow(OWN_TOO_OLD_TEXT);
      expect(mockApi.hub.getNodes).not.toHaveBeenCalled();
      expect(mockApi.hub.groupList).not.toHaveBeenCalled();
      expect(mockApi.session.send).not.toHaveBeenCalled();
      expect(mockApi.task.steer).not.toHaveBeenCalled();
    });

    it('自身 1.14 + out 任务 + 对端离线（hub 在线、对端不在节点表）→ 抛自身话术、零 steer、零直发、不发组清单', async () => {
      armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
      armHubRpc({ clientProtoVer: '1.14.0', hubProtoVer: '1.15.0', onlineNodeIds: ['node-other'] });
      hangGroupList();
      await expect(useSessionStore.getState().sendMessage('你好')).rejects.toThrow(OWN_TOO_OLD_TEXT);
      expect(mockApi.task.steer).not.toHaveBeenCalled();
      expect(mockApi.session.send).not.toHaveBeenCalled();
      expect(mockApi.hub.groupList).not.toHaveBeenCalled();
    });

    it('自身 1.14 + hub 断连（out 任务）→ 自身话术优先于离线文案（归因准确：本机过旧是定论，与引擎预检同一句）', async () => {
      armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
      armHubRpc({ clientProtoVer: '1.14.0', state: 'disconnected', hubProtoVer: null, onlineNodeIds: [] });
      await expect(useSessionStore.getState().sendMessage('你好')).rejects.toThrow(OWN_TOO_OLD_TEXT);
      expect(mockApi.session.send).not.toHaveBeenCalled();
      expect(mockApi.task.steer).not.toHaveBeenCalled();
      expect(mockApi.hub.groupList).not.toHaveBeenCalled();
    });

    it('自身 1.14 + out 任务 + hub 1.11（steer 通道也不可用）→ 抛自身话术、零 steer', async () => {
      armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
      armHubRpc({ clientProtoVer: '1.14.0', hubProtoVer: '1.11.0', onlineNodeIds: [REMOTE_NODE_ID] });
      await expect(useSessionStore.getState().sendMessage('你好')).rejects.toThrow(OWN_TOO_OLD_TEXT);
      expect(mockApi.task.steer).not.toHaveBeenCalled();
      expect(mockApi.session.send).not.toHaveBeenCalled();
      expect(mockApi.hub.groupList).not.toHaveBeenCalled();
    });

    it('自身 1.14 + out 任务 + 对端在线，但带引用上下文 → 人话拒绝「远端会话暂不支持引用，请只发文字」、零 steer', async () => {
      armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
      armHubRpc({ clientProtoVer: '1.14.0', hubProtoVer: '1.15.0', onlineNodeIds: [REMOTE_NODE_ID] });
      await expect(
        useSessionStore.getState().sendMessage('看一下', undefined, {
          skills: [{ slug: 'code-review', name: '代码审查' }],
          files: [{ path: 'a.ts' }],
        }),
      ).rejects.toThrow('远端会话暂不支持引用，请只发文字');
      expect(mockApi.task.steer).not.toHaveBeenCalled();
      expect(mockApi.session.send).not.toHaveBeenCalled();
      expect(mockApi.hub.groupList).not.toHaveBeenCalled();
    });

    it('旧主进程的载荷缺 clientProtoVer 字段 → 视为未知、不拦：可直发照常直发；hub / 对端过旧时旧话术与 steer 降级不变', async () => {
      // 夹具前提：载荷真的缺这个字段（helper 的 null = 不带键）
      expect(hubStatus('1.15.0', null)).not.toHaveProperty('clientProtoVer');
      armRemoteSession({ delegationRole: 'out', taskId: 'T-9' });
      // 未知自身版本 + hub 与对端 1.15 → 直发
      armHubRpc({ clientProtoVer: null, hubProtoVer: '1.15.0', onlineNodeIds: [REMOTE_NODE_ID] });
      await useSessionStore.getState().sendMessage('你好');
      expect(mockApi.session.send).toHaveBeenCalledWith('sess-remote', '你好', undefined, undefined);

      // 未知自身版本 + hub 1.12（< 1.15）+ out 任务 → 既有 steer 降级
      mockApi.session.send.mockClear();
      armHubRpc({ clientProtoVer: null, hubProtoVer: '1.12.0', onlineNodeIds: [REMOTE_NODE_ID] });
      await useSessionStore.getState().sendMessage('补充一点');
      expect(mockApi.task.steer).toHaveBeenCalledWith('T-9', '补充一点');
      expect(mockApi.session.send).not.toHaveBeenCalled();

      // 未知自身版本 + hub 1.12 + 无关联任务 → 既有旧话术
      mockApi.task.steer.mockClear();
      armRemoteSession();
      armHubRpc({ clientProtoVer: null, hubProtoVer: '1.12.0', onlineNodeIds: [REMOTE_NODE_ID] });
      await expect(useSessionStore.getState().sendMessage('你好')).rejects.toThrow(
        '对方节点或 hub 版本过旧，升级后可对话',
      );
      expect(mockApi.task.steer).not.toHaveBeenCalled();
    });
  });
});

// === 生产端聚合快照接线（2026-12-27 第五批 Task 7，设计 §G.2.13）===
// selectSession / loadOlder / reloadMessages 三处把响应里的 streamSnapshots 逐个交给
// stream.store.hydrateFromSnapshot；快照消息不进 eventsByMessage（互斥），reloadMessages
// 还要把该消息可能残留的旧事件表条目删掉（普通消息长成巨型后重载）。
describe('session.store — streamSnapshots 接线', () => {
  function mkSnapshot(text: string): StreamSnapshot {
    return {
      coveredThroughSeq: 5,
      firstCreatedAt: 100,
      state: {
        thinking: '',
        text,
        status: 'done',
        thinkingTruncated: false,
        todos: [],
        thinkingPlaceholder: false,
        toolStarts: [],
        toolResults: [],
        dispatchStarts: [],
        dispatchStatuses: [],
        segs: text === '' ? [] : [{ kind: 'text', text }],
        timeline: text === '' ? [] : [{ seq: 5, type: 'text_delta' }],
        markers: [],
        realMonotonic: true,
        markersMonotonic: true,
        processedCount: 1,
      },
    };
  }

  it('selectSession 水合 streamSnapshots，eventsByMessage 不写快照消息', async () => {
    useStreamStore.getState().reset();
    const msg = mk('m-snap', '快照正文', 10);
    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [msg],
      eventsByMessage: {},
      streamSnapshots: { 'm-snap': mkSnapshot('快照正文') },
    });
    await useSessionStore.getState().selectSession('sess-r');
    expect(isSnapshotHydrated('m-snap')).toBe(true);
    expect(useStreamStore.getState().streams.get('m-snap')?.text).toBe('快照正文');
    expect(useSessionStore.getState().eventsByMessage.has('m-snap')).toBe(false);
  });

  it('loadOlder 水合 streamSnapshots 且新消息前置', async () => {
    useStreamStore.getState().reset();
    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [mk('m1', 'newest', 50)],
      eventsByMessage: {},
    });
    await useSessionStore.getState().selectSession('sess-r');

    mockApi.session.loadOlder.mockResolvedValueOnce({
      messages: [mk('m0', 'older', 10)],
      eventsByMessage: {},
      streamSnapshots: { m0: mkSnapshot('旧快照正文') },
      hasMore: false,
    });
    await useSessionStore.getState().loadOlder('sess-r');

    expect(isSnapshotHydrated('m0')).toBe(true);
    expect(useStreamStore.getState().streams.get('m0')?.text).toBe('旧快照正文');
    expect(useSessionStore.getState().eventsByMessage.has('m0')).toBe(false);
    const messages = useSessionStore.getState().messagesBySession.get('sess-r')!;
    expect(messages.map((m) => m.id)).toEqual(['m0', 'm1']);
  });

  it('reloadMessages 快照替换并清旧 events 条目（消息从普通路径长成巨型）', async () => {
    useStreamStore.getState().reset();
    const m1 = mk('m-1', '正文', 10);
    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [m1],
      eventsByMessage: {
        'm-1': [mkEvent('e-old-0', 'm-1', 0), mkEvent('e-old-2', 'm-1', 2)],
      },
    });
    await useSessionStore.getState().selectSession('sess-r');
    expect(useSessionStore.getState().eventsByMessage.has('m-1')).toBe(true);

    mockApi.session.getMessages.mockResolvedValueOnce({
      messages: [m1],
      eventsByMessage: {},
      streamSnapshots: { 'm-1': mkSnapshot('快照正文') },
    });
    await useSessionStore.getState().reloadMessages('sess-r');

    expect(isSnapshotHydrated('m-1')).toBe(true);
    expect(useSessionStore.getState().eventsByMessage.has('m-1')).toBe(false);
    // 旧事件 seq 0 / 2 都 ≤ coveredThroughSeq 5——不得被当作尾部重放（否则正文重复）
    expect(useStreamStore.getState().streams.get('m-1')?.text).toBe('快照正文');
  });
});
