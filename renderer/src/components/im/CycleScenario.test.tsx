// renderer/src/components/im/CycleScenario.test.tsx
//
// C3-T4 全链场景锁（C4 Task 2 落地，spec §11 回归锁 7/8 串测版）：
// 同一份会话数据（锚点开 → 中途输入 → 锚点原行改写闭合 + 汇总行）驱动
// 四个呈现面组件级串测——MessageList（锚点行/送达标记/合并卡）、RunPanel
// （链卡实时/未分组兜底组/历史分组）、InputToolbar（结束周期按钮=输入锁）、
// RoomList（注意力徽标翻转）。组件级即可（不要求真 electron）：store mock
// 收窄到进程边界（IPC 衍生态 attention / 消息流 / lane 推送），联动桥
// run-panel.store 用真实实现；徽标数据（SessionAttention）为主进程聚合产物，
// 按各相位镜像真实值（open 周期 cycleOpen=true——主进程 hasOpenCycle 同源）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within, act, waitFor } from '@testing-library/react';
import { VirtuosoMockContext } from 'react-virtuoso';
import type {
  ImMessage,
  LaneStatus,
  SessionAttention,
  SessionSummary,
  TaskRow,
} from '../../ipc/types';

const { sessionState, taskState, laneState, humanState, workspaceState } = vi.hoisted(() => ({
  sessionState: {
    activeSessionId: 'ses-flow' as string | null,
    sessions: [] as SessionSummary[],
    messagesBySession: new Map<string, ImMessage[]>(),
    loading: false,
    loadingOlderBySession: new Map<string, boolean>(),
    hasMoreBySession: new Map<string, boolean>(),
    loadOlder: vi.fn(),
    pendingDispatchBySession: new Map<string, unknown>(),
    mentionScope: null as string | null,
    activeSessionReadOnly: false,
    selectSession: vi.fn(),
    loadSessions: vi.fn(),
    refreshSessionList: vi.fn(),
    createQuickSession: vi.fn(),
    setPendingCreateGroupId: vi.fn(),
    revealSessionId: null as string | null,
    setRevealSessionId: vi.fn(),
    streamingSessions: new Set<string>() as ReadonlySet<string>,
    readSeqMap: {} as Record<string, number>,
    bumpMentionTrigger: vi.fn(),
  },
  taskState: { tasks: [] as TaskRow[] },
  laneState: { laneStatusByTask: new Map<string, LaneStatus>() },
  humanState: {
    attentionBySession: {} as Record<string, SessionAttention>,
    refreshAttention: vi.fn(),
    initSubscriptions: vi.fn(),
  },
  workspaceState: {
    activeWorkspaceId: 'ws-1',
    getActive: () => ({ id: 'ws-1', defaultAgentInstanceId: null }),
  },
}));

vi.mock('../../stores/session.store', () => ({
  useSessionStore: Object.assign(
    (selector: (s: typeof sessionState) => unknown) => selector(sessionState),
    { getState: () => sessionState },
  ),
}));
vi.mock('../../stores/task.store', () => ({
  useTaskStore: (selector: (s: typeof taskState) => unknown) => selector(taskState),
}));
vi.mock('../../stores/lane.store', () => ({
  useLaneStore: (selector: (s: typeof laneState) => unknown) => selector(laneState),
}));
vi.mock('../../stores/human.store', () => ({
  useHumanStore: (selector: (s: typeof humanState) => unknown) => selector(humanState),
}));
vi.mock('../../stores/workspace.store', () => ({
  useWorkspaceStore: (selector: (s: typeof workspaceState) => unknown) => selector(workspaceState),
}));
vi.mock('../../stores/stream.store', () => ({
  // mock 形状对齐真实 zustand store 接口：selector + subscribe（流式贴底）+
  // getState（Task 11 组渲染的段反查表经 getState 非响应式读流表，缺方法会崩）
  useStreamStore: Object.assign(
    (selector: (s: { streams: Map<string, unknown> }) => unknown) =>
      selector({ streams: new Map() }),
    { subscribe: () => () => {}, getState: () => ({ streams: new Map() }) },
  ),
}));
vi.mock('../../lib/useBotNames', () => ({
  useBotNameMap: () => new Map(),
  useAgentNameByInstance: () => new Map(),
  // MessageFrame / AgentReplyRow 的镜像头像解析（真实渲染链才触达——桩恒 null 走哈希回落）
  useRemoteSenderAvatar: () => null,
}));

import { MessageList } from './MessageList';
import { RunPanel } from './RunPanel';
import { InputToolbar } from './InputToolbar';
import { RoomList } from './RoomList';
import { useRunPanelStore } from '../../stores/run-panel.store';

/** 四呈现面同屏（各包容器 testid——面板与对话流文案互斥断言的定界）。
 *  VirtuosoMockContext：MessageList 换 react-virtuoso 后行集断言的前置
 *  （Task 1 判定③：裸渲染 0 行；本场景行数 ≤ 6，视口 600px 全量挂载） */
function Scenario() {
  return (
    <div>
      <div data-testid="sc-room-list">
        <RoomList />
      </div>
      <div data-testid="sc-messages">
        <MessageList />
      </div>
      <div data-testid="sc-panel">
        <RunPanel />
      </div>
      <div data-testid="sc-input">
        <InputToolbar disabled={false} />
      </div>
    </div>
  );
}

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-flow',
    sender: 'owner',
    body: '',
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
    createdAt: 0,
    updatedAt: 0,
    rowId: 1,
    ...overrides,
  };
}

function makeTask(id: string, title: string, status: TaskRow['status']): TaskRow {
  return {
    id,
    workspaceId: 'ws-1',
    title,
    description: '',
    status,
    sourceSessionId: 'ses-flow',
    sourceMessageId: null,
    creatorUserId: 'agent:pm',
    executionSessionId: null,
    assigneeAgentId: null,
    targetTeamId: null,
    targetSessionId: null,
    recurrenceParentId: null,
    recurrenceChainRoot: null,
    priority: 0,
    scheduledAt: null,
    recurrenceRule: null,
    deadlineAt: null,
    queuePosition: null,
    runtimeInstanceId: null,
    estimatedTokens: null,
    actualTokens: null,
    toolCallsUsed: 0,
    errorMessage: null,
    sourceNodeId: null,
    createdAt: 0,
    updatedAt: 0,
    startedAt: null,
    completedAt: null,
    currentRunId: null,
    submittedAt: null,
    acceptedAt: null,
    delegationRole: null,
    autoAccept: false,
    groupId: null,
    pinnedAt: null,
    archivedAt: null,
    routing: { mode: 'local' },
    delegationId: null,
    origin: 'dispatch',
    parentTaskId: null,
  };
}

function anchorBody(cycleNo: number, taskIds: string[], status: 'open' | 'closed'): string {
  return JSON.stringify({ cycleNo, taskIds, status });
}

function attention(over: Partial<SessionAttention>): SessionAttention {
  return {
    waiting: 0,
    submitted: false,
    executorSubmitted: false,
    failed: false,
    cycleOpen: false,
    ...over,
  };
}

beforeEach(() => {
  window.HTMLElement.prototype.scrollTo = () => {};
  window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
  useRunPanelStore.setState({ focus: null });
  sessionState.activeSessionId = 'ses-flow';
  sessionState.sessions = [
    {
      id: 'ses-flow',
      workspaceId: 'ws-1',
      title: '周期协作会话',
      titleAuto: false,
      kind: 'chat',
      lastMessageAt: null,
      pinnedAt: null,
      groupId: null,
      groupName: null,
      sessionType: 'collab',
      delegationRole: null,
      readOnly: false,
      taskId: null,
      teamId: null,
      teamName: null,
      members: [],
    },
  ];
  sessionState.loading = false;
  sessionState.hasMoreBySession = new Map([['ses-flow', false]]);
  sessionState.pendingDispatchBySession = new Map();
  humanState.attentionBySession = {};
  taskState.tasks = [];
  laneState.laneStatusByTask = new Map();
});

/** 等 MessageList 虚拟列表落行（react-virtuoso 内部状态机异步——行进 DOM
 *  才能做对话流文案断言；waitFor 轮询由 RTL asyncWrapper 管，不裸嵌 act） */
async function settleTimeline(): Promise<void> {
  await waitFor(() => {
    expect(document.querySelectorAll('[data-ml-row]').length).toBeGreaterThan(0);
  });
}

/** ipc 代理层直读 window.api（Proxy 形态，先例 RoomList.test）：本场景只补
 *  RoomList 挂载拉组（P2 停止切片后 InputToolbar 不再消费 ipc——「结束周期」
 *  退役，闭合由数据相位模拟） */
const mockApi = {
  sessionGroup: { list: vi.fn().mockResolvedValue([]) },
  // hub 快照桩（任务 12：列表层 useHubPresence 挂载即取快照——本场景全部会话是
  // 本机会话，快照缺省离线不影响任何判定面，只是别让 IPC 桩面缺成员而抛错）
  hub: {
    getStatus: vi.fn().mockResolvedValue({
      configured: true, state: 'disconnected', hubUrl: null, nodeName: '主节点',
      nodeId: 'n0', lastError: null, lastErrorCode: null, hubProtoVer: null,
    }),
    getNodes: vi.fn().mockResolvedValue([]),
    onStateChanged: vi.fn().mockReturnValue(() => {}),
    onNodePresence: vi.fn().mockReturnValue(() => {}),
  },
  // UX rev2 ②：RunPanel 宽度域读取 browser settings（getSettings/updateSettings）
  browser: {
    getSettings: vi.fn().mockResolvedValue({ sidebarWidth: 350 }),
    updateSettings: vi.fn().mockResolvedValue(undefined),
  },
};
(globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

describe('周期全链场景锁（C3-T4：锚点 → 面板 → 送达 → 闭合 → 合并 → 解锁 → 徽标）', () => {
  it('一条数据流驱动四呈现面按相位翻转', async () => {
    // mock store 选择器透传引用——每个相位必须换新数组引用（组件 useMemo
    // 依赖比较才重算，等价生产环境消息推送的新载荷落库）
    const setMessages = (messages: ImMessage[]): void => {
      sessionState.messagesBySession = new Map([['ses-flow', messages]]);
    };
    const flow = () => within(screen.getByTestId('sc-messages'));
    const panel = () => within(screen.getByTestId('sc-panel'));

    // ── 相位一：队长派发落锚点（周期开）+ 双链（锚点链 + bg 链）──────────────
    setMessages([
      makeMsg({ id: 'u1', sender: 'owner', body: '帮我并行推进两件事' }),
      makeMsg({ id: 'an-1', sender: 'system', eventType: 'cycle_anchor', body: anchorBody(1, ['T-app'], 'open') }),
      makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-app', parentStreamSessionId: 's-pm', body: '正在写登录页' }),
      makeMsg({ id: 'bg-sub-1', sender: 'agent-sub', taskId: 'T-bg', parentStreamSessionId: 's-pm', body: '后台链产出' }),
    ]);
    taskState.tasks = [makeTask('T-app', '实现登录页', 'in_progress'), makeTask('T-bg', '后台数据清理', 'in_progress')];
    // lane-status live 推送（面板链卡实时数据源）+ 徽标聚合（主进程 open 周期 → cycleOpen）
    laneState.laneStatusByTask = new Map<string, LaneStatus>([
      ['T-app', { sessionId: 'ses-flow', taskId: 'T-app', toolCalls: 6, fileChanges: 2, phase: 'active', updatedAt: Date.now() - 30_000 }],
    ]);
    humanState.attentionBySession = { 'ses-flow': attention({ cycleOpen: true }) };

    const view = render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 30 }}>
        <Scenario />
      </VirtuosoMockContext.Provider>,
    );
    await settleTimeline();

    // 对话流：UX rev2 ①方案 B——零周期行（锚点行不渲染）；过程行不进对话流
    //（泳道降级——面板承载）
    expect(flow().queryByTestId('cycle-anchor-row')).not.toBeInTheDocument();
    expect(flow().queryByText(/周期 #1/)).not.toBeInTheDocument();
    expect(flow().queryByText('正在写登录页')).not.toBeInTheDocument();
    expect(flow().queryByText('后台数据清理')).not.toBeInTheDocument();

    // 面板：链卡实时（live phase 徽标 + 计数）+ bg 链落未分组兜底组（C4）
    const openGroup = panel().getByTestId('run-cycle-1');
    expect(within(openGroup).getByTestId('lane-phase').textContent).toBe('执行中');
    expect(within(openGroup).getByTestId('lane-counts').textContent).toContain('6');
    const ungrouped = panel().getByTestId('run-cycle-ungrouped');
    expect(within(ungrouped).getByText('后台数据清理')).toBeInTheDocument();

    // 徽标：open 周期 → 运行中（待处理分区 + 主列表行双宿主）；输入锁退役：
    // 周期进行中不再渲染「结束周期」（P2 停止切片——停止入口收敛输入框）
    expect(within(screen.getByTestId('sc-room-list')).getAllByText('运行中').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('end-cycle-button')).not.toBeInTheDocument();

    // ── 相位二：中途输入 →「已送达队长」标记 ────────────────────────────────
    setMessages([
      makeMsg({ id: 'u1', sender: 'owner', body: '帮我并行推进两件事' }),
      makeMsg({ id: 'an-1', sender: 'system', eventType: 'cycle_anchor', body: anchorBody(1, ['T-app'], 'open') }),
      makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-app', parentStreamSessionId: 's-pm', body: '正在写登录页' }),
      makeMsg({ id: 'bg-sub-1', sender: 'agent-sub', taskId: 'T-bg', parentStreamSessionId: 's-pm', body: '后台链产出' }),
      makeMsg({ id: 'u2', sender: 'owner', body: '补充：登录页用深色主题' }),
    ]);
    view.rerender(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 30 }}>
        <Scenario />
      </VirtuosoMockContext.Provider>,
    );
    await settleTimeline();
    expect(flow().getByText('补充：登录页用深色主题')).toBeInTheDocument();
    expect(flow().getByTestId('cycle-delivered-marker').textContent).toContain('已送达队长 · 周期进行中');

    // ── 相位三：闭合（锚点原行改写 + 汇总行落库）+ 徽标聚合翻转 ─────────────
    setMessages([
      makeMsg({ id: 'u1', sender: 'owner', body: '帮我并行推进两件事' }),
      // 锚点原行改写：同一 id，status open → closed（C1 闭合语义）
      makeMsg({ id: 'an-1', sender: 'system', eventType: 'cycle_anchor', body: anchorBody(1, ['T-app'], 'closed') }),
      makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-app', parentStreamSessionId: 's-pm', body: '正在写登录页' }),
      makeMsg({ id: 'bg-sub-1', sender: 'agent-sub', taskId: 'T-bg', parentStreamSessionId: 's-pm', body: '后台链产出' }),
      makeMsg({ id: 'u2', sender: 'owner', body: '补充：登录页用深色主题' }),
      makeMsg({
        id: 'sm-1',
        sender: 'system',
        eventType: 'cycle_summary',
        body: JSON.stringify({
          cycleNo: 1,
          variant: 'normal',
          verdicts: [{ taskId: 'T-app', outcome: 'accepted', note: '验收通过' }],
          conclusion: '周期 #1 正常收尾——1 条链全部验收。',
        }),
      }),
    ]);
    taskState.tasks = [makeTask('T-app', '实现登录页', 'completed'), makeTask('T-bg', '后台数据清理', 'in_progress')];
    humanState.attentionBySession = { 'ses-flow': attention({}) };
    view.rerender(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 30 }}>
        <Scenario />
      </VirtuosoMockContext.Provider>,
    );
    await settleTimeline();

    // 对话流：UX rev2 ①方案 B——锚点行与汇总卡均不渲染（信息全在面板）
    expect(flow().queryByTestId('cycle-anchor-row')).not.toBeInTheDocument();
    expect(flow().queryByTestId('cycle-summary-card')).not.toBeInTheDocument();
    expect(flow().queryByTestId('verdict-T-app')).not.toBeInTheDocument();
    expect(flow().queryByTestId('cycle-conclusion')).not.toBeInTheDocument();
    // 送达标记随锚点 status 翻转消失（历史消息不再声称周期进行中）
    expect(flow().queryByTestId('cycle-delivered-marker')).not.toBeInTheDocument();

    // 面板：周期 1 退历史分组（汇总变体富化标题）；bg 链仍在未分组兜底组
    const histGroup = panel().getByTestId('run-cycle-1');
    expect(histGroup.textContent).toContain('周期 #1');
    expect(histGroup.textContent).toContain('正常收尾');
    expect(within(histGroup).queryByText(/进行中/)).not.toBeInTheDocument();
    expect(within(panel().getByTestId('run-cycle-ungrouped')).getByText('后台数据清理')).toBeInTheDocument();

    // 输入解锁：结束周期按钮恒不在场（P2 停止切片退役——相位无关）
    expect(screen.queryByTestId('end-cycle-button')).not.toBeInTheDocument();
    // 徽标翻转：运行中退场（周期闭合，无待办信号 → 无徽标）
    expect(within(screen.getByTestId('sc-room-list')).queryByText('运行中')).not.toBeInTheDocument();

    // 卸载面干净（真实订阅 / 桥无悬挂请求）
    view.unmount();
    expect(useRunPanelStore.getState().focus).toBeNull();
    await act(async () => {});
  });
});
