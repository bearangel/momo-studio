// renderer/src/components/layout/MainLayout.test.tsx
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MainLayout } from './MainLayout';
import { useUiStore } from '../../stores/ui.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useSessionStore } from '../../stores/session.store';
import { useTaskStore } from '../../stores/task.store';
import { useAgentStore } from '../../stores/agent.store';
import type { Workspace } from '../../ipc/types';

// 测试用 workspace 桩数据
const STUB_WORKSPACE: Workspace = {
  id: 'ws-test',
  name: 'Test',
  description: '',
  directoryPath: '/tmp/test',
  gitInitialized: false,
  createdAt: '2026-01-01T00:00:00Z',
  ownerId: 'owner',
  iconEmoji: '📁',
  defaultAgentInstanceId: null,
};

const STUB_WORKSPACE_2: Workspace = {
  ...STUB_WORKSPACE,
  id: 'ws-test-2',
  name: 'Test 2',
};

// MainLayout 的 useEffect 会调用 session.list（首屏拉取）+ agent.onRuntimeChanged，
// 必须提供桩 window.api，否则渲染时抛错。
// v2.0 P1 Task 9：无 im.startSync 步骤（会话内核纯 SQLite）。
// v2.0 P2 Task 3：LeftRail → ActivityBar + ViewSidebar；task.list 供看板轮询。
const mockApi = {
  system: {
    getPlatform: vi.fn().mockReturnValue('linux'),
  },
  session: {
    list: vi.fn().mockResolvedValue([]),
    // v2.11 Task 9：IM 输入框（MentionInput）挂载拉取 / 菜单命令组——缺桩会
    // commit 期抛错（ipc Proxy 直读 window.api）
    listCommands: vi.fn().mockResolvedValue([]),
  },
  resource: {
    // v2.11 Task 9：同上——/ 菜单技能组挂载拉取（resource:list filter 形态）
    list: vi.fn().mockResolvedValue([]),
    // 资源创建六工具 Task 8：agent.store initResourceChanged 挂载订阅
    onResourceChanged: vi.fn().mockReturnValue(() => {}),
  },
  agent: {
    onRuntimeChanged: vi.fn().mockReturnValue(() => {}),
    isRunning: vi.fn().mockResolvedValue(false),
    listMembers: vi.fn().mockResolvedValue([]),
    list: vi.fn().mockResolvedValue([]),
  },
  team: {
    list: vi.fn().mockResolvedValue([]),
  },
  task: {
    list: vi.fn().mockResolvedValue([]),
    // T23：RoomList 挂载 human.store.initSubscriptions → onTaskRunChanged 订阅
    //（缺桩 commit 期抛错；no-op 不扰动既有断言）
    onTaskRunChanged: vi.fn().mockReturnValue(() => {}),
  },
  // T23：RoomList 挂载 refreshAttention（徽标数据源）+ human.onChanged 订阅——
  // 经真实 ipc Proxy 直读 window.api，缺桩 commit 期抛错
  human: {
    attention: vi.fn().mockResolvedValue({}),
    onChanged: vi.fn().mockReturnValue(() => {}),
  },
  // P4：ActivityBar 扩展区——面板清单拉取 + panelsChanged 订阅（no-op 桩不扰动既有断言）
  plugin: {
    listPanels: vi.fn().mockResolvedValue([]),
    onPanelsChanged: vi.fn().mockReturnValue(() => {}),
    onPanelEvent: vi.fn().mockReturnValue(() => {}),
    callService: vi.fn().mockResolvedValue(null),
  },
  // M2.1 T2：workgroups 视图挂载 WorkgroupView → useHubStore.init() 拉快照 + 订阅
  // 两推送——缺桩会在守卫顺序回归锁用例里以 unhandled rejection 污染测试运行
  hub: {
    getStatus: vi.fn().mockResolvedValue({
      configured: false,
      state: 'disconnected',
      hubUrl: null,
      nodeName: null,
      nodeId: null,
      lastError: null,
    }),
    enroll: vi.fn().mockResolvedValue(undefined),
    configure: vi.fn().mockResolvedValue(undefined),
    forget: vi.fn().mockResolvedValue(undefined),
    // 任务 12：列表层 useHubPresence（RoomList 经 MiddlePanel 挂载）现取快照需要
    // getNodes——本文件的夹具全部是本机会话，快照缺省离线不影响判定面
    getNodes: vi.fn().mockResolvedValue([]),
    onStateChanged: vi.fn().mockReturnValue(() => {}),
    onNodePresence: vi.fn().mockReturnValue(() => {}),
    onTaskProgress: vi.fn().mockReturnValue(() => {}),
    onTaskCompleted: vi.fn().mockReturnValue(() => {}),
    onTaskFailed: vi.fn().mockReturnValue(() => {}),
    onTaskInterrupted: vi.fn().mockReturnValue(() => {}),
    onTaskAnswered: vi.fn().mockReturnValue(() => {}),
    delegationBoard: vi.fn().mockResolvedValue({ incoming: [], outgoing: [] }),
    taskList: vi.fn().mockResolvedValue({ tasks: [] }),
    groupList: vi.fn().mockResolvedValue({ groups: [] }),
    // 2026-10-27：CreateWorkspaceDialog 挂载拉工作目录视图（预填源）
    getWorkspaceDirSettings: vi.fn().mockResolvedValue({
      rootDir: null, defaultRootDir: '/data/workspaces', effectiveRootDir: '/data/workspaces',
    }),
  },
  sandbox: {
    onWriteBlocked: vi.fn().mockReturnValue(() => {}),
    listWaiting: vi.fn().mockResolvedValue([]),
  },
  settings: {
    getGlobal: vi.fn().mockResolvedValue({}),
  },
  // 设置视图默认挂 ProviderSettings（mount 即调 provider.list）——
  // 缺桩会以 unhandled rejection 污染测试运行（vitest 判 exit 1）
  provider: {
    list: vi.fn().mockResolvedValue([]),
  },
  // v2.7 Task 8：MiddlePanel im 分支挂 BrowserSidebar——传递渲染需要 browser 面
  //（getState 空态 + 订阅 no-op + 挂载即调的占位区上报，保持既有断言不受扰；
  // 挂载还读 getSettings 宽度初始态 + 归属制可见性上报——默认 no-op 不扰动布局断言）
  browser: {
    getState: vi.fn().mockResolvedValue({
      workspaceId: 'ws-test',
      tabs: [],
      current: 0,
      url: '',
      title: '',
      takeover: 'agent' as const,
      trusted: false,
      expandHint: false,
    }),
    getSettings: vi.fn().mockResolvedValue({
      trust: 'ask' as const,
      evaluateEnabled: false,
      blacklist: [],
      whitelist: [],
      sidebarCollapsed: false,
      sidebarWidth: 380,
    }),
    setSidebarBounds: vi.fn().mockResolvedValue(undefined),
    // 归属制（Task 5）：BrowserSidebar 挂载 / visible 变化重报可见性（M-1）
    setSidebarVisible: vi.fn().mockResolvedValue(undefined),
    onBrowserState: vi.fn().mockReturnValue(() => {}),
    onBrowserNotice: vi.fn().mockReturnValue(() => {}),
  },
};

describe('MainLayout', () => {
  beforeEach(() => {
    // 只设置 api，不替换整个 window（保留 jsdom Window 的其它属性与方法）
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    // 重置 store，保证测试间状态确定
    useUiStore.setState({
      activeView: 'im',
      sidebarCollapsed: { im: false, files: false, tasks: false, workgroups: false },
    });
    useUiStore.getState().closeSessionLauncher();
    useWorkspaceStore.setState({
      workspaces: [],
      activeWorkspaceId: null,
      loading: false,
      error: null,
    });
    useSessionStore.getState().reset();
    useTaskStore.getState().reset();
    useAgentStore.getState().reset();
    mockApi.system.getPlatform.mockReset();
    mockApi.system.getPlatform.mockReturnValue('linux');
    mockApi.session.list.mockReset();
    mockApi.session.list.mockResolvedValue([]);
    mockApi.agent.listMembers.mockReset();
    mockApi.agent.listMembers.mockResolvedValue([]);
    mockApi.team.list.mockReset();
    mockApi.team.list.mockResolvedValue([]);
    mockApi.agent.onRuntimeChanged.mockReset();
    mockApi.agent.onRuntimeChanged.mockReturnValue(() => {});
  });

  it('渲染活动栏 5 主项 + 底部设置项', () => {
    render(<MainLayout />);
    expect(screen.getByLabelText('会话')).toBeInTheDocument();
    expect(screen.getByLabelText('文件')).toBeInTheDocument();
    expect(screen.getByLabelText('看板')).toBeInTheDocument();
    expect(screen.getByLabelText('智能体')).toBeInTheDocument();
    expect(screen.getByLabelText('资源库')).toBeInTheDocument();
    expect(screen.getByLabelText('设置')).toBeInTheDocument();
  });

  it('点击活动项切换 activeView', () => {
    render(<MainLayout />);
    fireEvent.click(screen.getByLabelText('设置'));
    expect(useUiStore.getState().activeView).toBe('settings');
  });

  it('Ctrl/Cmd+B 全局快捷键切换当前视图侧边栏收起', () => {
    render(<MainLayout />);
    // Ctrl+B（linux/win）——当前视图 im 翻转，其余视图不受影响
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(useUiStore.getState().sidebarCollapsed).toEqual({
      im: true,
      files: false,
      tasks: false,
      workgroups: false,
    });
    // Cmd+B（mac）——切回
    fireEvent.keyDown(window, { key: 'b', metaKey: true });
    expect(useUiStore.getState().sidebarCollapsed.im).toBe(false);
  });

  it('Ctrl+B 在无侧边栏视图（设置）no-op，不触碰任何视图收起状态', () => {
    useUiStore.setState({ activeView: 'settings' });
    render(<MainLayout />);
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(useUiStore.getState().sidebarCollapsed).toEqual({
      im: false,
      files: false,
      tasks: false,
      workgroups: false,
    });
  });

  it('Ctrl+B 事件被 preventDefault（不触发浏览器默认行为）', () => {
    render(<MainLayout />);
    // fireEvent 在 defaultPrevented 时返回 false
    const evt = fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(evt).toBe(false);
  });

  it('无修饰键的 b 键不切换侧边栏', () => {
    render(<MainLayout />);
    fireEvent.keyDown(window, { key: 'b' });
    expect(useUiStore.getState().sidebarCollapsed.im).toBe(false);
  });

  it('shows workspace prompt when no workspace is active', () => {
    render(<MainLayout />);
    expect(
      screen.getByText(/创建或选择一个工作空间开始/i),
    ).toBeInTheDocument();
  });

  // M2.1 T2 守卫顺序回归锁（D2 治愈）：工作组是节点级能力，MiddlePanel 的
  // workgroups 分发必须在 workspace 守卫之前——若守卫顺序回归（workgroups
  // 落到 EmptyState 拦截），本用例红：新设备未建工作空间也能接入 hub。
  it('无 workspace + activeView=workgroups：渲染工作组空态而非工作空间引导', async () => {
    useUiStore.setState({ activeView: 'workgroups' });
    render(<MainLayout />);
    expect(await screen.findByText('尚未接入工作组网络')).toBeInTheDocument();
    expect(
      screen.queryByText(/创建或选择一个工作空间开始/i),
    ).not.toBeInTheDocument();
  });

  it('shows IM room list when IM view is active with a workspace', () => {
    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE],
      activeWorkspaceId: STUB_WORKSPACE.id,
    });
    render(<MainLayout />);
    expect(screen.getByText(/暂无房间|加载中/i)).toBeInTheDocument();
  });

  it('挂载时带 activeWorkspaceId 触发 session.list 首屏拉取（不跨仓）', async () => {
    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE],
      activeWorkspaceId: STUB_WORKSPACE.id,
    });
    render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.session.list).toHaveBeenCalledWith(STUB_WORKSPACE.id);
  });

  // 缺陷2回归锁（重启激活分歧）：冷启动无 activeWorkspaceId 时绝不无参拉会话——
  // 无参会走主进程 listAllSessions()（全部 workspace），最近活跃会话置顶并覆盖
  // RoomList 的正确范围化加载（React 子 effect 先于父执行，父的后落调用会赢）。
  it('冷启动无 activeWorkspaceId 时不拉会话列表（跨仓泄漏封堵）', async () => {
    render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.session.list).not.toHaveBeenCalled();
  });

  it('activeWorkspaceId 切换时带新 id 重新拉取会话列表', async () => {
    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE, STUB_WORKSPACE_2],
      activeWorkspaceId: STUB_WORKSPACE.id,
    });
    const { rerender } = render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.session.list).toHaveBeenCalledWith(STUB_WORKSPACE.id);

    useWorkspaceStore.setState({ activeWorkspaceId: STUB_WORKSPACE_2.id });
    rerender(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.session.list).toHaveBeenLastCalledWith(STUB_WORKSPACE_2.id);
  });

  // MainLayout 自身的预载契约（锁定设计）：RoomList 未挂载（非 im 视图）时，
  // MainLayout 必须独立完成范围化首屏拉取——无参调用被 store 守卫封死后，
  // 不改造本组件的话非 im 视图冷启动将完全没有会话预载。
  it('非 im 视图下挂载仍带 activeWorkspaceId 预载会话（RoomList 未挂载兜底）', async () => {
    useUiStore.setState({ activeView: 'settings' });
    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE],
      activeWorkspaceId: STUB_WORKSPACE.id,
    });
    render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.session.list).toHaveBeenCalledWith(STUB_WORKSPACE.id);
  });

  // 邀请列表冷启动回归锁（fix #4，commit 3545e97）
  it('挂载时主动 loadMembers(activeWorkspaceId)（邀请列表冷启动）', async () => {
    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE],
      activeWorkspaceId: STUB_WORKSPACE.id,
    });
    render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.listMembers).toHaveBeenCalledWith(STUB_WORKSPACE.id);
  });

  it('activeWorkspaceId 为 null 时不触发 loadMembers（IPC 保持未调）', async () => {
    render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.listMembers).not.toHaveBeenCalled();
  });

  it('activeWorkspaceId 从 null 切到 ws 时触发 loadMembers（邀请列表补齐）', async () => {
    const { rerender } = render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.listMembers).not.toHaveBeenCalled();

    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE],
      activeWorkspaceId: STUB_WORKSPACE.id,
    });
    rerender(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.listMembers).toHaveBeenCalledWith(STUB_WORKSPACE.id);
  });

  it('activeWorkspaceId 从 ws-a 切到 ws-b 时重新 loadMembers（保证新 ws 邀请列表正确）', async () => {
    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE, STUB_WORKSPACE_2],
      activeWorkspaceId: STUB_WORKSPACE.id,
    });
    const { rerender } = render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.listMembers).toHaveBeenCalledTimes(1);
    expect(mockApi.agent.listMembers).toHaveBeenLastCalledWith(STUB_WORKSPACE.id);

    useWorkspaceStore.setState({ activeWorkspaceId: STUB_WORKSPACE_2.id });
    rerender(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.listMembers).toHaveBeenCalledTimes(2);
    expect(mockApi.agent.listMembers).toHaveBeenLastCalledWith(STUB_WORKSPACE_2.id);
  });
});

describe('MainLayout — loadMembers 冷启动（邀请列表回归锁）', () => {
  beforeEach(() => {
    // 显式清零：避免前序测试残留的 listMembers 调用记录污染断言
    mockApi.agent.listMembers.mockClear();
  });

  it('挂载时若 activeWorkspaceId 存在则调用 listMembers(activeWorkspaceId)（邀请列表冷启动）', async () => {
    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE],
      activeWorkspaceId: STUB_WORKSPACE.id,
    });
    render(<MainLayout />);
    // useEffect 在 render 后异步触发，flush 微任务等待 ipc 调用落定
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.listMembers).toHaveBeenCalledWith(STUB_WORKSPACE.id);
  });

  it('activeWorkspaceId 从无到有时补调一次 listMembers（切到第一个 workspace）', async () => {
    useWorkspaceStore.setState({ activeWorkspaceId: null });
    render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    // 没 workspace 时 effect 体里 `if (activeWorkspaceId)` 短路，不发 IPC
    expect(mockApi.agent.listMembers).not.toHaveBeenCalled();

    // 切到工作空间：zustand 订阅触发 re-render，useEffect 重新评估并调用 IPC
    useWorkspaceStore.setState({ activeWorkspaceId: STUB_WORKSPACE.id });
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.listMembers).toHaveBeenCalledWith(STUB_WORKSPACE.id);
  });

  it('activeWorkspaceId 变化时重新调用 listMembers（切工作空间刷新邀请列表）', async () => {
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-a' });
    render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.listMembers).toHaveBeenCalledTimes(1);
    expect(mockApi.agent.listMembers).toHaveBeenCalledWith('ws-a');

    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-b' });
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.listMembers).toHaveBeenCalledTimes(2);
    expect(mockApi.agent.listMembers).toHaveBeenLastCalledWith('ws-b');
  });

  it('activeWorkspaceId 为 null 时不调用 listMembers（无工作空间不触发）', async () => {
    useWorkspaceStore.setState({ activeWorkspaceId: null });
    render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.listMembers).not.toHaveBeenCalled();
  });

  // CFO 走查 D3 回归锁：useBotNameMap 需 definitions 才能把 agentUserId 映射为
  // 配置名；definitions 不随 members 冷启动加载时，消息作者位退化为内部实例 ID。
  // 插件总闸 Task 13：loadDefinitions 改带 activeWorkspaceId——定义清单仍是全量，工作空间
  // 只决定每条定义的 unavailableReason 标注（agent.list 不带工作空间时不附这个键）。
  it('挂载加载 members 的同 effect 也加载 definitions（作者位配置名双源），且带 activeWorkspaceId', async () => {
    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE],
      activeWorkspaceId: STUB_WORKSPACE.id,
    });
    render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.list).toHaveBeenCalledWith(STUB_WORKSPACE.id);
    expect(mockApi.agent.listMembers).toHaveBeenCalledWith(STUB_WORKSPACE.id);
  });

  it('loadDefinitions 带活动工作空间：切换工作空间后按新 id 重拉；无活动工作空间时不拉', async () => {
    mockApi.agent.list.mockClear();
    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE, STUB_WORKSPACE_2],
      activeWorkspaceId: STUB_WORKSPACE.id,
    });
    const { unmount } = render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.list).toHaveBeenCalledTimes(1);
    expect(mockApi.agent.list).toHaveBeenCalledWith(STUB_WORKSPACE.id);

    // 切到第二个工作空间：同一个 effect 重跑，definitions 按新工作空间重判可用性
    useWorkspaceStore.setState({ activeWorkspaceId: STUB_WORKSPACE_2.id });
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.list).toHaveBeenCalledTimes(2);
    expect(mockApi.agent.list).toHaveBeenLastCalledWith(STUB_WORKSPACE_2.id);
    unmount();

    // 没有活动工作空间：不拉（可用的插件智能体要按工作空间判，没有工作空间就没有口径）
    mockApi.agent.list.mockClear();
    useWorkspaceStore.setState({ activeWorkspaceId: null });
    render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.agent.list).not.toHaveBeenCalled();
  });

  it('冷启动同步 loadTeams(activeWorkspaceId)，切工作空间重拉、无工作空间不拉（保障冷启动右键克隆团队会话）', async () => {
    mockApi.team.list.mockClear();
    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE, STUB_WORKSPACE_2],
      activeWorkspaceId: STUB_WORKSPACE.id,
    });
    const { unmount } = render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.team.list).toHaveBeenCalledWith(STUB_WORKSPACE.id);

    useWorkspaceStore.setState({ activeWorkspaceId: STUB_WORKSPACE_2.id });
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.team.list).toHaveBeenLastCalledWith(STUB_WORKSPACE_2.id);
    unmount();

    mockApi.team.list.mockClear();
    useWorkspaceStore.setState({ activeWorkspaceId: null });
    render(<MainLayout />);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockApi.team.list).not.toHaveBeenCalled();
  });
});

describe('MainLayout — 全局快捷键 ⌘/Ctrl+N 与统一发起器挂载（Task 5）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    useUiStore.setState({
      activeView: 'im',
      sidebarCollapsed: { im: false, files: false, tasks: false, workgroups: false },
    });
    useUiStore.getState().closeSessionLauncher();
    useWorkspaceStore.setState({
      workspaces: [STUB_WORKSPACE],
      activeWorkspaceId: STUB_WORKSPACE.id,
      loading: false,
      error: null,
    });
    useSessionStore.getState().reset();
    useTaskStore.getState().reset();
    useAgentStore.getState().reset();
    mockApi.system.getPlatform.mockReset();
    mockApi.system.getPlatform.mockReturnValue('linux');
    mockApi.team.list.mockReset();
    mockApi.team.list.mockResolvedValue([]);
  });

  it('在非 im 视图（tasks）按 Ctrl+N：切回 im 视图并打开统一发起器', () => {
    useUiStore.setState({ activeView: 'tasks' });
    render(<MainLayout />);

    expect(screen.queryByTestId('session-launcher')).not.toBeInTheDocument();

    const notPrevented = fireEvent.keyDown(window, { key: 'n', ctrlKey: true });
    expect(notPrevented).toBe(false);
    expect(useUiStore.getState().activeView).toBe('im');
    expect(useUiStore.getState().sessionLauncher).toEqual({
      open: true,
      targetGroupId: null,
      targetGroupName: null,
      anchorRect: null,
    });
    expect(screen.getByTestId('session-launcher')).toBeInTheDocument();
  });

  it('im 侧边栏处于收起态（sidebarCollapsed.im === true）时按 Cmd+N：SessionLauncher 依然挂载并居中打开', () => {
    useUiStore.setState({
      activeView: 'im',
      sidebarCollapsed: { im: true, files: false, tasks: false, workgroups: false },
    });
    render(<MainLayout />);

    // ViewSidebar 返回 null → 侧边栏按钮未挂载
    expect(screen.queryByRole('button', { name: '新建会话' })).not.toBeInTheDocument();

    const notPrevented = fireEvent.keyDown(window, { key: 'N', metaKey: true });
    expect(notPrevented).toBe(false);
    expect(useUiStore.getState().sessionLauncher.open).toBe(true);
    expect(useUiStore.getState().sessionLauncher.anchorRect).toBeNull();

    const launcher = screen.getByTestId('session-launcher');
    expect(launcher).toBeInTheDocument();
    // anchorRect 为 null → 居中偏上定位（top: 88px）
    expect(launcher).toHaveStyle({ top: '88px' });
  });

  it('焦点在普通输入框或页面任意处按 Ctrl/Cmd+N 均 preventDefault 并打开统一发起器；带 Shift/Alt 或无修饰键不触发', () => {
    const { container } = render(
      <>
        <input data-testid="plain-input" type="text" />
        <MainLayout />
      </>,
    );
    const input = container.querySelector('[data-testid="plain-input"]') as HTMLInputElement;
    input.focus();

    // 带 Shift / Alt / 无修饰键均不触发
    expect(fireEvent.keyDown(input, { key: 'n', ctrlKey: true, shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'n', metaKey: true, altKey: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'n' })).toBe(true);
    expect(useUiStore.getState().sessionLauncher.open).toBe(false);

    // 焦点在输入框内按 Ctrl+N：正确 preventDefault 并打开发起器
    const notPreventedInInput = fireEvent.keyDown(input, { key: 'n', ctrlKey: true });
    expect(notPreventedInInput).toBe(false);
    expect(useUiStore.getState().sessionLauncher.open).toBe(true);
    expect(screen.getByTestId('session-launcher')).toBeInTheDocument();

    // 关闭后再在页面任意处按 Cmd+N
    fireEvent.click(screen.getByTestId('session-launcher-backdrop'));
    expect(screen.queryByTestId('session-launcher')).not.toBeInTheDocument();

    const notPreventedOnPage = fireEvent.keyDown(document.body, { key: 'n', metaKey: true });
    expect(notPreventedOnPage).toBe(false);
    expect(useUiStore.getState().sessionLauncher.open).toBe(true);
    expect(screen.getByTestId('session-launcher')).toBeInTheDocument();
  });

  it('模态弹窗打开期间按 Ctrl/Cmd+N 不切视图也不抢占快捷键（I-2）', () => {
    useUiStore.setState({ activeView: 'tasks' });
    render(
      <>
        <MainLayout />
        <div role="dialog" aria-modal="true" aria-label="测试模态框">
          模态内容
        </div>
      </>,
    );

    const notPrevented = fireEvent.keyDown(window, { key: 'n', ctrlKey: true });
    expect(notPrevented).toBe(true);
    expect(useUiStore.getState().activeView).toBe('tasks');
    expect(useUiStore.getState().sessionLauncher.open).toBe(false);
  });

  it('输入法组字期间（isComposing）按 Ctrl/Cmd+N 不触发（I-2）', () => {
    useUiStore.setState({ activeView: 'tasks' });
    render(<MainLayout />);

    const notPrevented = fireEvent.keyDown(window, { key: 'n', ctrlKey: true, isComposing: true });
    expect(notPrevented).toBe(true);
    expect(useUiStore.getState().activeView).toBe('tasks');
    expect(useUiStore.getState().sessionLauncher.open).toBe(false);
  });

  it('发起器已打开时再按 Ctrl/Cmd+N 阻止默认行为并保留既有锚点与分组上下文（I-2）', () => {
    render(<MainLayout />);
    const anchorRect = { left: 20, top: 40, bottom: 70, right: 200 };
    act(() => {
      useUiStore.getState().openSessionLauncher({
        anchorRect,
        targetGroupId: 'grp-1',
        targetGroupName: '项目组',
      });
    });

    // 先把焦点移到发起器外部元素，确认再次按快捷键可交回搜索框焦点
    const viewBtn = screen.getByLabelText('设置');
    viewBtn.focus();
    expect(viewBtn).toHaveFocus();

    const notPrevented = fireEvent.keyDown(window, { key: 'n', ctrlKey: true });
    expect(notPrevented).toBe(false);
    expect(useUiStore.getState().sessionLauncher).toEqual({
      open: true,
      anchorRect,
      targetGroupId: 'grp-1',
      targetGroupName: '项目组',
    });
    expect(screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…')).toHaveFocus();
  });
});
