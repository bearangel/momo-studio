// renderer/src/components/task-board/TaskBoardView.test.tsx
//
// 看板主区测试（看板重构 Task 12 同步改造）：
//   - 未选中任务 → 标题栏 + BoardToolbar + 画板（七列 + 卡片）
//   - selectedTaskId → TaskDetailDrawer 右侧抽屉叠加（主区互斥渲染退役，
//     画板仍在）；泳道模式开关已接线（Task 12）+ localStorage 持久化 + 有组默认泳道
//   - 并发徽标（迁入 BoardToolbar，文案格式不变）：getGlobal 缺字段 fallback 3 /
//     返回 5 生效 / IPC 抛错兜底
// mock 边界：仅 mock IPC（window.api），store 用真实实现（momo-test-rules #5）。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { TaskBoardView } from './TaskBoardView';
import { useTaskStore } from '../../stores/task.store';
import { useGroupStore } from '../../stores/group.store';
import { useAgentStore } from '../../stores/agent.store';
import type { TaskRow, WorkspaceAgentMember } from '../../ipc/types';

const getGlobalMock = vi.fn();

const mockApi = {
  task: {
    list: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(null),
    // Task 24：详情抽屉内 TaskDetailPanel 挂载即拉 runs / 订阅 runChanged
    listRuns: vi.fn().mockResolvedValue([]),
    onTaskRunChanged: vi.fn().mockReturnValue(() => {}),
  },
  // Task 24：未决请求聚合 + human:changed 订阅（抽屉打开时消费）
  human: {
    list: vi.fn().mockResolvedValue([]),
    onChanged: vi.fn().mockReturnValue(() => {}),
  },
  settings: {
    getGlobal: getGlobalMock,
  },
  taskGroup: { list: vi.fn().mockResolvedValue([]) },
  // BoardCard→useTaskEntityNames 的兜底拉取：reject 走名称回退（不阻塞渲染）
  agent: { listMembers: vi.fn().mockRejectedValue(new Error('no ipc')) },
  team: { list: vi.fn().mockRejectedValue(new Error('no ipc')) },
  session: { list: vi.fn().mockRejectedValue(new Error('no ipc')) },
  journal: {
    list: vi.fn().mockResolvedValue([]),
    revert: vi.fn(),
    rollbackFileBefore: vi.fn(),
    preview: vi.fn(),
  },
  // M2.1 T9：TaskBoardView 挂 DelegationBoardProvider——hub 面降级桩
  // （空账本/空进度/未接入；订阅通道返回 noop 解订阅——外派卡退化为行状态反推）；
  // T12 localWaiting 拉取 + sandbox.onWriteBlocked 订阅同走降级桩；
  // M3.1：onTaskAnswered 订阅 + hub.store init 接线（onStateChanged/onNodePresence/
  // getNodes——provider 挂载即订阅，门控输入 hubProtoVer 随快照落地）
  hub: {
    delegationBoard: vi.fn().mockResolvedValue({ progress: {}, received: [] }),
    taskList: vi.fn().mockResolvedValue({ tasks: [] }),
    getStatus: vi.fn().mockResolvedValue({
      configured: false, state: 'disconnected', hubUrl: null, nodeName: null, nodeId: null, lastError: null,
      lastErrorCode: null, hubProtoVer: null,
    }),
    groupList: vi.fn().mockResolvedValue({ groups: [] }),
    localWaiting: vi.fn().mockResolvedValue([]),
    getNodes: vi.fn().mockResolvedValue([]),
    onStateChanged: vi.fn().mockReturnValue(() => {}),
    onNodePresence: vi.fn().mockReturnValue(() => {}),
    onTaskProgress: vi.fn().mockReturnValue(() => {}),
    onTaskCompleted: vi.fn().mockReturnValue(() => {}),
    onTaskFailed: vi.fn().mockReturnValue(() => {}),
    onTaskInterrupted: vi.fn().mockReturnValue(() => {}),
    onTaskAnswered: vi.fn().mockReturnValue(() => {}),
  },
  sandbox: {
    onWriteBlocked: vi.fn().mockReturnValue(() => {}),
  },
};

/** 两查分流（P3：task.store.load = 看板查询 + 派发链查询）：按传入来源过滤（服务端语义）——
 *  看板查询只回非派发行、派发链查询只回派发行，两查都从同一批夹具里取，store 合并后是全集。
 *  此前是「派发链查询恒回 []、看板查询回整批（含派发行）」：派发行实际经看板查询进 store，
 *  与生产路径不符（P3-M2）。 */
function listByOrigin(all: TaskRow[]) {
  return async (opts?: { origin?: string[] }): Promise<TaskRow[]> => {
    const want = opts?.origin;
    if (want === undefined) return all;
    return all.filter((t) => want.includes(t.origin));
  };
}
/** 只看「看板查询」的调用（滤掉派发链查询） */
function boardCalls(): Array<Record<string, unknown>> {
  return mockApi.task.list.mock.calls
    .map((c) => c[0] as Record<string, unknown>)
    .filter((o) => !((o.origin as string[] | undefined) ?? []).includes('dispatch'));
}

function mkTask(partial: Partial<TaskRow> & Pick<TaskRow, 'id' | 'title' | 'status' | 'priority'>): TaskRow {
  return {
    workspaceId: 'ws-1',
    description: '',
    sourceSessionId: null,
    sourceMessageId: null,
    creatorUserId: 'user-1',
    executionSessionId: null,
    assigneeAgentId: null,
    targetTeamId: null,
    targetSessionId: null,
    recurrenceParentId: null,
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
    createdAt: 1000,
    updatedAt: 1000,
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
    routing: { mode: 'local' }, delegationId: null, origin: 'user', parentTaskId: null,
    recurrenceChainRoot: null,
    ...partial,
  };
}

/**
 * 成员清单行（agent.store.members 的载荷）。unavailable = 所属插件在本工作空间停用——被挂起的
 * 成员**保留 lastRunning = true**，夹具照实带 true，才杀得死「仍按 lastRunning 判」的变异。
 */
function mkMember(
  instanceId: string,
  agentName: string,
  { unavailable = false, workspaceId = 'ws-1' }: { unavailable?: boolean; workspaceId?: string } = {},
): WorkspaceAgentMember {
  return {
    instanceId,
    workspaceId,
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

describe('TaskBoardView 主区（看板重构 Task 11）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    window.localStorage.clear();
    useTaskStore.setState({
      tasks: [],
      selectedTaskId: null,
      loading: false,
      error: null,
      // 预置当前 ws：防 load() 的 workspace 切换分支在首次 paint 前清空 fixture
      //（生产语义：切换 ws 才重置；同 ws 轮询刷新不吞本地态）
      currentWorkspaceId: 'ws-1',
    });
    // zustand 单例隔离：组/成员跨用例残留会污染画板 chip 与下拉选项
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: null,
      selectedGroupId: null,
      selectedArchivedGroupId: null,
    });
    useAgentStore.setState({ members: [], teams: [] });
    mockApi.task.list.mockClear().mockResolvedValue([]);
    mockApi.task.get.mockClear().mockResolvedValue(null);
    mockApi.taskGroup.list.mockClear().mockResolvedValue([]);
    // 默认 settings.getGlobal 模拟后端现状：缺 maxConcurrentTasks 字段（fallback 测试）
    getGlobalMock.mockReset().mockResolvedValue({ maxToolCalls: 10, auditQuotaMb: 100 });
  });

  it('未选中任务时渲染工具栏 + 七列画板，任务卡进对应列', () => {
    const fixture = [mkTask({ id: 't1', title: '任务1', status: 'pending', priority: 5 })];
    mockApi.task.list.mockImplementation(listByOrigin(fixture));
    useTaskStore.setState({ tasks: fixture });
    render(<TaskBoardView workspaceId="ws-1" />);
    expect(screen.getByText('任务看板')).toBeInTheDocument();
    // 工具栏：搜索 + 新建；泳道开关已接线（Task 12），归档入口已接线（Task 14）
    expect(screen.getByRole('textbox', { name: '搜索任务' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /新建任务/ })).toBeInTheDocument();
    // 泳道开关已改 pill toggle（UX 修复）：aria-pressed 语义查询
    const laneToggle = screen.getByRole('button', { name: /^分组$/ });
    expect(laneToggle).toBeEnabled();
    expect(laneToggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: /归档/ })).toBeEnabled();
    // 七列（BOARD_COLUMNS 契约；v2 生命周期新增 等待中/待验收）
    for (const label of ['待办', '排队中', '进行中', '等待中', '待验收', '已完成', '已关闭']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    // pending → 待办列
    expect(screen.getByText(/任务1/)).toBeInTheDocument();
  });

  it('文本过滤生效：不匹配的任务不出现在画板', () => {
    const fixture = [
      mkTask({ id: 't1', title: '_alpha 任务', status: 'pending', priority: 5 }),
      mkTask({ id: 't2', title: 'beta 任务', status: 'draft', priority: 5 }),
    ];
    mockApi.task.list.mockImplementation(listByOrigin(fixture));
    useTaskStore.setState({ tasks: fixture });
    render(<TaskBoardView workspaceId="ws-1" />);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索任务' }), {
      target: { value: 'beta' },
    });
    expect(screen.getByText(/beta 任务/)).toBeInTheDocument();
    expect(screen.queryByText(/_alpha 任务/)).not.toBeInTheDocument();
  });

  // 插件总闸（spec 2026-12-05 R6 选择类界面不列）：执行者筛选不列不可用的插件智能体
  it('指派选项不含不可用成员（lastRunning 仍为 true 也不列）；其它工作空间的成员照旧不列', () => {
    useAgentStore.setState({
      members: [
        mkMember('inst-ok', '通用助手'),
        mkMember('inst-nav', '导航员', { unavailable: true }),
        mkMember('inst-other-ws', '别的工作空间成员', { workspaceId: 'ws-2' }),
      ],
    });
    render(<TaskBoardView workspaceId="ws-1" />);
    const sel = screen.getByLabelText('按指派人筛选') as HTMLSelectElement;
    expect([...sel.options].map((o) => o.textContent)).toEqual(['全部 agent', '通用助手']);
    expect([...sel.options].map((o) => o.value)).toEqual(['all', 'inst-ok']);
  });

  // ── 评审后跟进 B：正在筛选的执行者变成不可用时筛选复位──
  // 选项只列可用成员：选中的成员变成不可用后选项消失，受控 select 收起态显示「全部 agent」，
  // 筛选却仍按那个 id 生效（成员清单会在看板挂载期间经 session:listChanged 刷新，进得来这个状态）。
  /** 「按指派人筛选」下拉的选项值清单（每一步用它证明成员刷新确实渲染出来了） */
  function optionValues(): string[] {
    return [...(screen.getByLabelText('按指派人筛选') as HTMLSelectElement).options].map((o) => o.value);
  }
  /** 「按指派人筛选」下拉当前选中的值 */
  function filterValue(): string {
    return (screen.getByLabelText('按指派人筛选') as HTMLSelectElement).value;
  }

  // 成员刷新要包在 act 里：zustand 触发的重渲染在微任务里才冲刷，不包的话紧跟着的同步断言
  // 看到的是上一帧的 DOM（空过）。每一步都用选项清单的变化证明「刷新确实生效了」。
  it('B① 选中的筛选成员变成不可用 → 筛选复位为「全部 agent」，列表不再按那个 id 过滤；成员恢复可用后筛选也不悄悄回来', async () => {
    const fixture = [
      mkTask({ id: 't-a', title: '甲的任务', status: 'pending', priority: 5, assigneeAgentId: 'inst-a' }),
      mkTask({ id: 't-b', title: '乙的任务', status: 'pending', priority: 5, assigneeAgentId: 'inst-b' }),
    ];
    mockApi.task.list.mockImplementation(listByOrigin(fixture));
    useTaskStore.setState({ tasks: fixture });
    useAgentStore.setState({ members: [mkMember('inst-a', '甲'), mkMember('inst-b', '乙')] });
    render(<TaskBoardView workspaceId="ws-1" />);
    const sel = screen.getByLabelText('按指派人筛选') as HTMLSelectElement;
    expect([...sel.options].map((o) => o.value)).toEqual(['all', 'inst-a', 'inst-b']);
    fireEvent.change(sel, { target: { value: 'inst-a' } });
    expect(sel.value).toBe('inst-a');
    expect(screen.getByText(/甲的任务/)).toBeInTheDocument();
    expect(screen.queryByText(/乙的任务/)).not.toBeInTheDocument();

    // 甲所属插件停用：成员清单刷新，选项里不再有甲
    await act(async () => {
      useAgentStore.setState({
        members: [mkMember('inst-a', '甲', { unavailable: true }), mkMember('inst-b', '乙')],
      });
    });
    // 复位：受控值回到「全部 agent」（不是「值不在选项里、只剩显示」），乙的任务重新出现
    expect(optionValues()).toEqual(['all', 'inst-b']);
    expect(optionValues()).not.toContain('inst-a');
    expect(filterValue()).toBe('all');
    expect(screen.getByText(/乙的任务/)).toBeInTheDocument();
    expect(screen.getByText(/甲的任务/)).toBeInTheDocument();

    // 受控值确实被复位：甲恢复可用后筛选不会悄悄回到「只看甲」
    await act(async () => {
      useAgentStore.setState({ members: [mkMember('inst-a', '甲'), mkMember('inst-b', '乙')] });
    });
    expect(optionValues()).toEqual(['all', 'inst-a', 'inst-b']);
    expect(filterValue()).toBe('all');
    expect(screen.getByText(/乙的任务/)).toBeInTheDocument();
  });

  it('B② 选中的筛选成员仍可用、成员清单刷新 → 筛选保持', async () => {
    const fixture = [
      mkTask({ id: 't-a', title: '甲的任务', status: 'pending', priority: 5, assigneeAgentId: 'inst-a' }),
      mkTask({ id: 't-b', title: '乙的任务', status: 'pending', priority: 5, assigneeAgentId: 'inst-b' }),
    ];
    mockApi.task.list.mockImplementation(listByOrigin(fixture));
    useTaskStore.setState({ tasks: fixture });
    useAgentStore.setState({ members: [mkMember('inst-a', '甲'), mkMember('inst-b', '乙')] });
    render(<TaskBoardView workspaceId="ws-1" />);
    fireEvent.change(screen.getByLabelText('按指派人筛选'), { target: { value: 'inst-a' } });
    expect(filterValue()).toBe('inst-a');

    // 成员清单刷新（新对象；甲仍可用，另多了一名成员）
    await act(async () => {
      useAgentStore.setState({
        members: [mkMember('inst-a', '甲'), mkMember('inst-b', '乙'), mkMember('inst-c', '丙')],
      });
    });
    expect(optionValues()).toEqual(['all', 'inst-a', 'inst-b', 'inst-c']);
    expect(filterValue()).toBe('inst-a');
    expect(screen.getByText(/甲的任务/)).toBeInTheDocument();
    expect(screen.queryByText(/乙的任务/)).not.toBeInTheDocument();
  });

  it('selectedTaskId 非空 → TaskDetailDrawer 抽屉叠加，画板仍在（互斥渲染退役）', async () => {
    const task = mkTask({ id: 't1', title: '任务1', status: 'pending', priority: 5 });
    mockApi.task.get.mockResolvedValue(task);
    useTaskStore.setState({ tasks: [task], selectedTaskId: 't1' });
    render(<TaskBoardView workspaceId="ws-1" />);
    // 抽屉内 TaskDetailPanel 异步拉取 task.get 后渲染标题行
    expect(await screen.findByText(`#${task.id.slice(0, 8)}`)).toBeInTheDocument();
    // 画板与工具栏不被替换
    expect(screen.getByRole('textbox', { name: '搜索任务' })).toBeInTheDocument();
    expect(screen.getByText('待办')).toBeInTheDocument();
  });

  it('有活跃组且无持久化偏好 → 默认泳道模式（组名 heading 出现）', async () => {
    mockApi.taskGroup.list.mockResolvedValue([
      { id: 'G-1', workspaceId: 'ws-1', name: '泳道组', color: null, position: 1024, archivedAt: null, createdAt: 1, updatedAt: 1 },
    ]);
    render(<TaskBoardView workspaceId="ws-1" />);
    expect(await screen.findByRole('heading', { name: /泳道组/ })).toBeInTheDocument();
  });

  // UX 修复回归锁：点侧边栏组行 → 看板只显示该组；selectedGroupId 悬空（组已
  // 不在活跃集合）时视为未选中，不死过滤
  it('selectedGroupId 置位 → 泳道只渲染被选组、他组任务不出现', async () => {
    const fixture = [
      mkTask({ id: 't1', title: '一组任务', status: 'pending', priority: 5, groupId: 'G-1' }),
      mkTask({ id: 't2', title: '二组任务', status: 'pending', priority: 5, groupId: 'G-2' }),
    ];
    const groupRows = [
      { id: 'G-1', workspaceId: 'ws-1', name: '泳道组一', color: null, position: 1024, archivedAt: null, createdAt: 1, updatedAt: 1 },
      { id: 'G-2', workspaceId: 'ws-1', name: '泳道组二', color: null, position: 2048, archivedAt: null, createdAt: 2, updatedAt: 2 },
    ];
    mockApi.taskGroup.list.mockResolvedValue(groupRows);
    mockApi.task.list.mockImplementation(listByOrigin(fixture));
    // 预置当前 ws：防 group.store load 的切换分支在首次 paint 前清空 fixture
    useTaskStore.setState({ tasks: fixture, currentWorkspaceId: 'ws-1' });
    useGroupStore.setState({ groups: groupRows, currentWorkspaceId: 'ws-1', selectedGroupId: 'G-1' });
    render(<TaskBoardView workspaceId="ws-1" />);

    // 只剩被选组的泳道 heading；他组泳道与其任务被过滤
    expect(await screen.findByRole('heading', { name: /泳道组一/ })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /泳道组二/ })).not.toBeInTheDocument();
    expect(screen.getByText(/一组任务/)).toBeInTheDocument();
    expect(screen.queryByText(/二组任务/)).not.toBeInTheDocument();
  });

  it('selectedGroupId 指向不存在的组 → 视为未选中（全部泳道照常渲染）', async () => {
    const fixture = [
      mkTask({ id: 't1', title: '一组任务', status: 'pending', priority: 5, groupId: 'G-1' }),
    ];
    const groupRows = [
      { id: 'G-1', workspaceId: 'ws-1', name: '泳道组一', color: null, position: 1024, archivedAt: null, createdAt: 1, updatedAt: 1 },
    ];
    mockApi.taskGroup.list.mockResolvedValue(groupRows);
    mockApi.task.list.mockImplementation(listByOrigin(fixture));
    useTaskStore.setState({ tasks: fixture, currentWorkspaceId: 'ws-1' });
    // G-gone 不在活跃组集合（如已被归档）：过滤悬空不吞任务
    useGroupStore.setState({ groups: groupRows, currentWorkspaceId: 'ws-1', selectedGroupId: 'G-gone' });
    render(<TaskBoardView workspaceId="ws-1" />);

    expect(await screen.findByRole('heading', { name: /泳道组一/ })).toBeInTheDocument();
    expect(screen.getByText(/一组任务/)).toBeInTheDocument();
  });

  it('切换分组开关 → 泳道/平铺切换 + localStorage 持久化 key kanban-lane-mode', async () => {
    const fixture = [
      mkTask({ id: 't1', title: '组内任务', status: 'pending', priority: 5, groupId: 'G-1' }),
    ];
    mockApi.taskGroup.list.mockResolvedValue([
      { id: 'G-1', workspaceId: 'ws-1', name: '泳道组', color: null, position: 1024, archivedAt: null, createdAt: 1, updatedAt: 1 },
    ]);
    // 5s 轮询/首载返回同一 fixture——防 load 用空列表覆盖本地态
    mockApi.task.list.mockImplementation(listByOrigin(fixture));
    useTaskStore.setState({ tasks: fixture });
    render(<TaskBoardView workspaceId="ws-1" />);
    // 有组默认 lanes
    expect(await screen.findByRole('heading', { name: /泳道组/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^分组$/ })).toHaveAttribute('aria-pressed', 'true');
    // 切回平铺：泳道 heading 消失（页面 h2 标题仍在）、卡片带组 chip
    fireEvent.click(screen.getByRole('button', { name: /^分组$/ }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: /泳道组/ })).not.toBeInTheDocument());
    expect(screen.getByText('泳道组')).toBeInTheDocument(); // chip 组名
    expect(window.localStorage.getItem('kanban-lane-mode')).toBe('flat');
    // 再切回泳道
    fireEvent.click(screen.getByRole('button', { name: /^分组$/ }));
    await waitFor(() => expect(screen.getByRole('heading', { name: /泳道组/ })).toBeInTheDocument());
    expect(window.localStorage.getItem('kanban-lane-mode')).toBe('lanes');
  });

  // ── M3.3 dag 模式（第三值）：入口/持久化/画板分发 ─────────────────────────
  it('点「依赖图」→ dag 画板出现（分层列）+ localStorage 持久化 dag；再点回平铺', async () => {
    const fixture = [
      mkTask({ id: 't1', title: '起点任务', status: 'pending', priority: 5 }),
      mkTask({ id: 't2', title: '后继任务', status: 'draft', priority: 5, blockedBy: ['t1'] }),
    ];
    mockApi.task.list.mockImplementation(listByOrigin(fixture));
    useTaskStore.setState({ tasks: fixture });
    render(<TaskBoardView workspaceId="ws-1" />);
    const dagToggle = screen.getByRole('button', { name: /^依赖图$/ });
    expect(dagToggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(dagToggle);
    // dag 画板出现：分层列在场，泳道列（待办/排队中等状态列头）退场
    expect(await screen.findByTestId('dag-board')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '依赖层 1' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '依赖层 2' })).toBeInTheDocument();
    expect(screen.queryByText('排队中')).not.toBeInTheDocument();
    expect(dagToggle).toHaveAttribute('aria-pressed', 'true');
    expect(window.localStorage.getItem('kanban-lane-mode')).toBe('dag');
    // 再点依赖图 → 回平铺（toggle off），持久化 flat
    fireEvent.click(dagToggle);
    await waitFor(() => expect(screen.queryByTestId('dag-board')).not.toBeInTheDocument());
    expect(screen.getByText('待办')).toBeInTheDocument();
    expect(window.localStorage.getItem('kanban-lane-mode')).toBe('flat');
  });

  it('dag 持久化偏好 → 重开即进 dag 视图（LANE_MODE_STORAGE_KEY 沿用）', async () => {
    window.localStorage.setItem('kanban-lane-mode', 'dag');
    const fixture = [mkTask({ id: 't1', title: '孤点任务', status: 'pending', priority: 5 })];
    mockApi.task.list.mockImplementation(listByOrigin(fixture));
    useTaskStore.setState({ tasks: fixture });
    render(<TaskBoardView workspaceId="ws-1" />);
    expect(await screen.findByTestId('dag-board')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^依赖图$/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('dag 视图中点「分组」→ 进泳道模式（不回退 dag）；localStorage 记 lanes', async () => {
    window.localStorage.setItem('kanban-lane-mode', 'dag');
    mockApi.taskGroup.list.mockResolvedValue([
      { id: 'G-1', workspaceId: 'ws-1', name: '泳道组', color: null, position: 1024, archivedAt: null, createdAt: 1, updatedAt: 1 },
    ]);
    const fixture = [mkTask({ id: 't1', title: '组内任务', status: 'pending', priority: 5, groupId: 'G-1' })];
    mockApi.task.list.mockImplementation(listByOrigin(fixture));
    useTaskStore.setState({ tasks: fixture, currentWorkspaceId: 'ws-1' });
    render(<TaskBoardView workspaceId="ws-1" />);
    expect(await screen.findByTestId('dag-board')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^分组$/ }));
    await waitFor(() => expect(screen.getByRole('heading', { name: /泳道组/ })).toBeInTheDocument());
    expect(screen.queryByTestId('dag-board')).not.toBeInTheDocument();
    expect(window.localStorage.getItem('kanban-lane-mode')).toBe('lanes');
  });

  it('settings.getGlobal 缺 maxConcurrentTasks 字段 → 状态栏显示 fallback 3', async () => {
    mockApi.task.list.mockImplementation(listByOrigin([
      mkTask({ id: 'i1', title: '执行中', status: 'in_progress', priority: 5 }),
      mkTask({ id: 'a1', title: '已分配', status: 'assigned', priority: 5 }),
    ]));
    render(<TaskBoardView workspaceId="ws-1" />);
    expect(await screen.findByText(/并发: 1\/3/)).toBeInTheDocument();
  });

  it('settings.getGlobal 返回 maxConcurrentTasks=5 → 状态栏显示 5（U2 接全局生效）', async () => {
    getGlobalMock.mockResolvedValue({ maxConcurrentTasks: 5, maxToolCalls: 10, auditQuotaMb: 100 });
    mockApi.task.list.mockImplementation(listByOrigin([
      mkTask({ id: 'i1', title: '执行中', status: 'in_progress', priority: 5 }),
      mkTask({ id: 'i2', title: '执行中', status: 'in_progress', priority: 5 }),
    ]));
    render(<TaskBoardView workspaceId="ws-1" />);
    expect(await screen.findByText(/并发: 2\/5/)).toBeInTheDocument();
  });

  it('settings.getGlobal 抛错 → 状态栏仍显示 fallback 3，UI 不崩溃', async () => {
    getGlobalMock.mockRejectedValue(new Error('IPC 异常'));
    mockApi.task.list.mockImplementation(listByOrigin([
      mkTask({ id: 'i1', title: '执行中', status: 'in_progress', priority: 5 }),
    ]));
    render(<TaskBoardView workspaceId="ws-1" />);
    expect(await screen.findByText(/并发: 1\/3/)).toBeInTheDocument();
  });

  // —— 以下两用例自 renderer/tests/components/task-board/TaskBoardView.test.tsx 迁入
  // （2026-08 目录规范统一），并按 momo-test-rules #5 从 vi.mock(store) 移植到真实 store：
  // mock 越薄测试离生产越近；关闭回调断言 store 真实状态而非 mock 调用记录。
  it('状态栏并发徽标含排队计数（store tasks 派生）', async () => {
    const fixture = [
      mkTask({ id: 'i1', title: '执行中任务', status: 'in_progress', priority: 5 }),
      mkTask({ id: 'a1', title: '排队任务', status: 'assigned', priority: 5 }),
    ];
    mockApi.task.list.mockImplementation(listByOrigin(fixture));
    useTaskStore.setState({ tasks: fixture });
    render(<TaskBoardView workspaceId="ws-1" />);
    expect(await screen.findByText(/并发.*1.*\/.*3.*排队.*1/)).toBeInTheDocument();
    expect(screen.getByText('任务看板')).toBeInTheDocument();
  });

  // 派发链摘出任务看板 P3：派发行仍在 store 里（会话界面要读），看板只读 selectBoardTasks
  it('store 里有派发行：不渲染为卡片，并发/排队计数只算用户行', async () => {
    const fixture = [
      mkTask({ id: 'i1', title: '用户执行中', status: 'in_progress', priority: 5 }),
      mkTask({ id: 'd1', title: '编排执行中', status: 'in_progress', priority: 5, origin: 'dispatch' }),
      mkTask({ id: 'a1', title: '用户排队', status: 'assigned', priority: 5 }),
      mkTask({ id: 'd2', title: '编排排队', status: 'assigned', priority: 5, origin: 'dispatch' }),
    ];
    mockApi.task.list.mockImplementation(listByOrigin(fixture));
    useTaskStore.setState({ tasks: fixture, currentWorkspaceId: 'ws-1' });
    render(<TaskBoardView workspaceId="ws-1" />);
    // active=1 / queued=1（只剩用户行——在跑与排队的派发行都不计）
    expect(await screen.findByText(/并发.*1.*\/.*3.*排队.*1/)).toBeInTheDocument();
    // 派发行仍在 store（两查合并的回归锁在 task.store.test.ts「合并后 tasks 仍含派发链」），
    // 但不上板、没有「编排」chip
    expect(useTaskStore.getState().tasks.map((t) => t.id)).toContain('d1');
    expect(useTaskStore.getState().tasks.map((t) => t.id)).toContain('d2');
    expect(screen.getByText(/用户执行中/)).toBeInTheDocument();
    expect(screen.queryByText(/编排执行中/)).toBeNull();
    expect(screen.queryByText(/编排排队/)).toBeNull();
    expect(screen.queryByText('编排', { exact: true })).toBeNull();
  });

  it('store 里只有派发行：看板渲染空列、不报错', async () => {
    mockApi.task.list.mockImplementation(
      listByOrigin([mkTask({ id: 'd1', title: '编排执行中', status: 'in_progress', priority: 5, origin: 'dispatch' })]),
    );
    render(<TaskBoardView workspaceId="ws-1" />);
    await waitFor(() => expect(useTaskStore.getState().tasks).toHaveLength(1));
    expect(screen.getByText('任务看板')).toBeInTheDocument();
    expect(screen.queryByText(/编排执行中/)).toBeNull();
    expect(screen.getByText(/并发.*0.*\/.*3/)).toBeInTheDocument();
  });

  it('关闭按钮关闭详情面板 → 真实 store 的 selectedTaskId 置空', async () => {
    const task = mkTask({ id: 't1', title: '可点击任务', status: 'pending', priority: 5 });
    mockApi.task.get.mockResolvedValue(task);
    mockApi.task.list.mockImplementation(listByOrigin([task]));
    useTaskStore.setState({ tasks: [task], selectedTaskId: 't1' });
    render(<TaskBoardView workspaceId="ws-1" />);
    expect(await screen.findByText('#t1')).toBeInTheDocument();
    // × 字形已 lucide 化（X + aria-label），语义查询按可访问名走
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(useTaskStore.getState().selectedTaskId).toBeNull();
  });

  // —— 归档视图分支（归档组点击 → 主区只读看板改造）——

  /** 归档视图 fixture：归档组 + 该组归档任务（taskGroup.list / task.list 两态 mock） */
  function setupArchivedView(): void {
    const archivedGroup = {
      id: 'g-z1',
      workspaceId: 'ws-1',
      name: '归档组一',
      color: null,
      position: 1024,
      archivedAt: 111,
      routing: { mode: 'local' }, delegationId: null, parentTaskId: null,
    recurrenceChainRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const archivedTasks = [
      mkTask({
        id: 'tz1',
        title: '归档任务甲',
        status: 'completed',
        priority: 5,
        groupId: 'g-z1',
        archivedAt: 999,
        routing: { mode: 'local' }, delegationId: null, parentTaskId: null,
    recurrenceChainRoot: null,
      }),
      mkTask({
        id: 'tz2',
        title: '归档任务乙',
        status: 'pending',
        priority: 5,
        groupId: 'g-z1',
        archivedAt: 888,
        routing: { mode: 'local' }, delegationId: null, parentTaskId: null,
    recurrenceChainRoot: null,
      }),
    ];
    const activeTask = mkTask({ id: 't9', title: '活跃任务九', status: 'pending', priority: 5 });
    mockApi.taskGroup.list.mockImplementation(
      async (_ws: string, opts?: { archived?: 'exclude' | 'only' | 'all' }) =>
        opts?.archived === 'only' ? [archivedGroup] : [],
    );
    // task.list 两态：archived:'only' → 归档任务；活跃拉取（5s 轮询/mount）→ 活跃任务
    mockApi.task.list.mockImplementation(
      async (opts?: { archived?: string; origin?: string[] }) =>
        opts?.origin?.includes('dispatch') ? [] : opts?.archived === 'only' ? archivedTasks : [activeTask],
    );
    useTaskStore.setState({ tasks: [activeTask], currentWorkspaceId: 'ws-1' });
    useGroupStore.setState({ currentWorkspaceId: 'ws-1', selectedArchivedGroupId: 'g-z1' });
  }

  it('选中归档组 → BoardCanvas 不渲染、ArchivedBoardSection 出现（精确参数双拉取）', async () => {
    setupArchivedView();
    render(<TaskBoardView workspaceId="ws-1" />);

    // 归档泳道出现：组名 heading + 「已归档 · 只读」标识
    expect(await screen.findByRole('heading', { name: /归档组一/ })).toBeInTheDocument();
    expect(screen.getByText('已归档 · 只读')).toBeInTheDocument();
    // 两个拉取按 ArchivePanel 同款精确参数发起（归档行带来源过滤——归档的派发链不进归档视图）
    expect(mockApi.task.list).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      archived: 'only',
      orderBy: 'created_at_desc',
      limit: 500,
      origin: ['user', 'peer_draft'],
    });
    expect(mockApi.taskGroup.list).toHaveBeenCalledWith('ws-1', { archived: 'only' });
    // BoardCanvas 不渲染：活跃任务（task.store.tasks）不出现在归档视图
    expect(screen.queryByText(/活跃任务九/)).not.toBeInTheDocument();
    // 归档任务按状态进对列
    expect(screen.getByText(/归档任务甲/)).toBeInTheDocument();
    expect(screen.getByText(/归档任务乙/)).toBeInTheDocument();
  });

  it('归档视图下搜索框输入过滤归档行（工具栏过滤对归档行同样生效）', async () => {
    setupArchivedView();
    render(<TaskBoardView workspaceId="ws-1" />);
    await screen.findByRole('heading', { name: /归档组一/ });

    fireEvent.change(screen.getByRole('textbox', { name: '搜索任务' }), {
      target: { value: '甲' },
    });
    expect(screen.getByText(/归档任务甲/)).toBeInTheDocument();
    expect(screen.queryByText(/归档任务乙/)).not.toBeInTheDocument();
  });

  it('进入归档视图 → selectedTaskId 清空（旧详情抽屉不叠加）；退出 → 恢复正常看板', async () => {
    setupArchivedView();
    useTaskStore.setState({ selectedTaskId: 't9' });
    render(<TaskBoardView workspaceId="ws-1" />);

    // 进入即清：可编辑抽屉不叠加在只读视图上
    await screen.findByRole('heading', { name: /归档组一/ });
    expect(useTaskStore.getState().selectedTaskId).toBeNull();
    expect(screen.queryByRole('button', { name: '关闭' })).not.toBeInTheDocument();

    // 退出（侧边栏 toggle 写 null）→ 活跃画板恢复（活跃任务可见、归档泳道消失）
    act(() => {
      useGroupStore.getState().setSelectedArchivedGroupId(null);
    });
    expect(await screen.findByText(/活跃任务九/)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /归档组一/ })).not.toBeInTheDocument();
    expect(screen.queryByText('已归档 · 只读')).not.toBeInTheDocument();
  });

  it('归档任务拉取失败 → 静默空态提示（不炸、不回退活跃画板）', async () => {
    setupArchivedView();
    mockApi.task.list.mockImplementation(async (opts?: { archived?: string; origin?: string[] }) => {
      if (opts?.archived === 'only') throw new Error('IPC 异常');
      return [];
    });
    render(<TaskBoardView workspaceId="ws-1" />);

    expect(await screen.findByText(/无法加载该归档分组/)).toBeInTheDocument();
    expect(useTaskStore.getState().selectedTaskId).toBeNull();
  });

  it('selectedArchivedGroupId 指向的组不在归档组列表 → 无效选中空态（不炸）', async () => {
    setupArchivedView();
    // 归档组列表返回空（组已被解档等）：选中悬空
    mockApi.taskGroup.list.mockImplementation(
      async (_ws: string, opts?: { archived?: 'exclude' | 'only' | 'all' }) =>
        opts?.archived === 'only' ? [] : [],
    );
    render(<TaskBoardView workspaceId="ws-1" />);

    expect(await screen.findByText(/无法加载该归档分组/)).toBeInTheDocument();
  });
});

// ── 来源多选过滤（2026-11-12 看板治理）：查询级透传 + localStorage 持久化 ──────
describe('TaskBoardView 来源多选过滤（查询级）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    window.localStorage.clear();
    useTaskStore.setState({
      tasks: [],
      selectedTaskId: null,
      loading: false,
      error: null,
      currentWorkspaceId: 'ws-1',
      pendingMoveCount: 0,
      dragging: false,
    });
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: null,
      selectedGroupId: null,
      selectedArchivedGroupId: null,
    });
    useAgentStore.setState({ members: [], teams: [] });
    mockApi.task.list.mockClear().mockResolvedValue([]);
    mockApi.taskGroup.list.mockClear().mockResolvedValue([]);
    getGlobalMock.mockReset().mockResolvedValue({ maxToolCalls: 10, auditQuotaMb: 100 });
  });

  it('默认全选 → 看板查询带非派发全集 origin、派发链查询单列（两查合并）', async () => {
    render(<TaskBoardView workspaceId="ws-1" />);
    await waitFor(() => {
      expect(mockApi.task.list).toHaveBeenCalledWith({
        workspaceId: 'ws-1',
        orderBy: 'created_at_desc',
        limit: 500,
        origin: ['user', 'peer_draft'],
      });
    });
    expect(mockApi.task.list).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      orderBy: 'created_at_desc',
      limit: 500,
      origin: ['dispatch'],
    });
    // 看板查询在任何时候都不带 dispatch（含 5s 轮询窗口内的多次）
    for (const call of boardCalls()) {
      expect(call.origin).toEqual(['user', 'peer_draft']);
    }
  });

  it('取消勾选「平行草稿」→ 重拉带 origin:[user] + localStorage 持久化', async () => {
    render(<TaskBoardView workspaceId="ws-1" />);
    await waitFor(() => expect(mockApi.task.list).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: /按任务来源筛选/ }));
    fireEvent.click(screen.getByRole('option', { name: /平行草稿/ }));
    await waitFor(() => {
      expect(boardCalls().at(-1)).toEqual({
        workspaceId: 'ws-1',
        orderBy: 'created_at_desc',
        limit: 500,
        origin: ['user'],
      });
    });
    expect(window.localStorage.getItem('kanban-origin-filter')).toBe(JSON.stringify(['user']));
  });

  it('持久化偏好恢复：localStorage 预置 ["user"] → 首拉即带 origin:["user"]', async () => {
    window.localStorage.setItem('kanban-origin-filter', JSON.stringify(['user']));
    render(<TaskBoardView workspaceId="ws-1" />);
    await waitFor(() => {
      expect(mockApi.task.list).toHaveBeenCalledWith({
        workspaceId: 'ws-1',
        orderBy: 'created_at_desc',
        limit: 500,
        origin: ['user'],
      });
    });
    // 摘要回显部分选择态
    expect(screen.getByRole('button', { name: /当前：用户任务/ })).toBeInTheDocument();
  });

  it.each(['{oops', '[]'])(
    '非法存储回退全选：%s → 看板查询带非派发全集（空看板永不因脏存储出现）',
    async (raw) => {
      const task = mkTask({ id: 't1', title: '回退后仍可见', status: 'pending', priority: 5 });
      mockApi.task.list.mockImplementation(listByOrigin([task]));
      window.localStorage.setItem('kanban-origin-filter', raw);
      render(<TaskBoardView workspaceId="ws-1" />);
      // 行为断言（P3-M3）：不是空看板、摘要回显「全部」（此前只断言了查询参数）
      expect(await screen.findByText(/回退后仍可见/)).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '按任务来源筛选（当前：全部）' }),
      ).toBeInTheDocument();
      expect(boardCalls()[0]).toMatchObject({ origin: ['user', 'peer_draft'] });
    },
  );

  // 旧偏好里可能存着已删除的「编排任务」选项（派发链摘出任务看板 P3）：读时剔除
  it('旧偏好 ["dispatch"] → 剔除后为空、回落全部：卡片照常渲染、摘要「全部」', async () => {
    const task = mkTask({ id: 't1', title: '回退后仍可见', status: 'pending', priority: 5 });
    mockApi.task.list.mockImplementation(listByOrigin([task]));
    window.localStorage.setItem('kanban-origin-filter', JSON.stringify(['dispatch']));
    render(<TaskBoardView workspaceId="ws-1" />);
    // 行为断言（P3-M3）：不是空看板、摘要不是空串
    expect(await screen.findByText(/回退后仍可见/)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: '按任务来源筛选（当前：全部）' }),
    ).toBeInTheDocument();
    expect(boardCalls()[0]).toMatchObject({ origin: ['user', 'peer_draft'] });
  });

  it('旧偏好 ["user","dispatch"] → 只剩 ["user"]：看板查询带 origin:["user"]', async () => {
    window.localStorage.setItem('kanban-origin-filter', JSON.stringify(['user', 'dispatch']));
    render(<TaskBoardView workspaceId="ws-1" />);
    await waitFor(() => expect(boardCalls().length).toBeGreaterThan(0));
    expect(boardCalls()[0]).toMatchObject({ origin: ['user'] });
  });

  // ── originFilter 防抖（2026-11-13 代码审查跟进）：连续勾选不打爆 IPC ──────────
  it('勾选变更 250ms 内不重拉；窗口过后带新 origin 重拉一次（localStorage 即时持久化）', async () => {
    render(<TaskBoardView workspaceId="ws-1" />);
    await waitFor(() => expect(mockApi.task.list).toHaveBeenCalled());
    const baseline = boardCalls().length;
    fireEvent.click(screen.getByRole('button', { name: /按任务来源筛选/ }));
    fireEvent.click(screen.getByRole('option', { name: /平行草稿/ }));
    // 勾选即时：偏好已持久化（不防抖），但防抖窗口内无新 IPC（计数只看看板查询——每次 load 两查）
    expect(boardCalls().length).toBe(baseline);
    expect(window.localStorage.getItem('kanban-origin-filter')).toBe(JSON.stringify(['user']));
    await waitFor(
      () =>
        expect(boardCalls().at(-1)).toEqual({
          workspaceId: 'ws-1',
          orderBy: 'created_at_desc',
          limit: 500,
          origin: ['user'],
        }),
      { timeout: 2000 },
    );
  });

  // 两选项下「连续两次勾选」= 取消再勾回（「至少保留一项」守卫下不能连续取消两次）
  it('250ms 内连续两次勾选 → 只重拉一次且带末态 origin（中间态不打 IPC）', async () => {
    render(<TaskBoardView workspaceId="ws-1" />);
    await waitFor(() => expect(mockApi.task.list).toHaveBeenCalled());
    const baseline = boardCalls().length;
    fireEvent.click(screen.getByRole('button', { name: /按任务来源筛选/ }));
    fireEvent.click(screen.getByRole('option', { name: /平行草稿/ })); // → [user]
    fireEvent.click(screen.getByRole('option', { name: /平行草稿/ })); // → [user, peer_draft]（全集）
    await waitFor(
      () => expect(boardCalls().length).toBe(baseline + 1),
      { timeout: 2000 },
    );
    expect(boardCalls().at(-1)).toEqual({
      workspaceId: 'ws-1',
      orderBy: 'created_at_desc',
      limit: 500,
      origin: ['user', 'peer_draft'],
    });
    // 中间态 ['user'] 从未发起过 IPC
    for (const call of boardCalls().slice(baseline)) {
      expect(call).not.toMatchObject({ origin: ['user'] });
    }
  });

  // ws×过滤竞态（2026-11-13 遗留收口）：防抖窗口内切工作区 → 主 effect 立即按
  // 新 ws + 最新过滤拉一次；在途防抖定时器（闭包携带旧 ws）被清，不再补拉
  it('过滤变更 250ms 内切 workspace → 仅一次按新 ws+新过滤的即时拉取（无双拉）', async () => {
    const view = render(<TaskBoardView workspaceId="ws-1" />);
    await waitFor(() => expect(mockApi.task.list).toHaveBeenCalled());
    const baseline = boardCalls().length;

    fireEvent.click(screen.getByRole('button', { name: /按任务来源筛选/ }));
    fireEvent.click(screen.getByRole('option', { name: /平行草稿/ })); // → [user]
    // 防抖在途时切 ws（rerender 换 prop）
    view.rerender(<TaskBoardView workspaceId="ws-2" />);

    await waitFor(
      () =>
        expect(boardCalls().at(-1)).toEqual({
          workspaceId: 'ws-2',
          orderBy: 'created_at_desc',
          limit: 500,
          origin: ['user'],
        }),
      { timeout: 2000 },
    );
    // 等 600ms（防抖窗口 250ms 的两倍以上）确认无第二次补拉
    await new Promise((r) => setTimeout(r, 600));
    expect(boardCalls().length).toBe(baseline + 1);
  });
});
