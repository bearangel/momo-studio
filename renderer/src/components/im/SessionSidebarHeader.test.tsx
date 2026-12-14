// renderer/src/components/im/SessionSidebarHeader.test.tsx
//
// 侧边栏顶栏入口测试（spec 2026-12-14 §3.1，Task 5）：
//   + 新建会话（带 ⌘N / Ctrl+N 平台键帽）→ 量取按钮锚点矩形调 openSessionLauncher；
//   ⚡ 紧凑快捷按钮（动态 title 显示当前可用默认智能体名）：
//     - 已设且可用 → title 含智能体名、免弹窗直达 createQuickSession（IPC 收到 createQuick）；
//     - 未设或默认所属插件停用 → title 走兜底文案、弹 DefaultAgentPickerDialog；
//     - ws 无成员 → Picker 呈引导文案（去 Agent 管理添加）；
//     - store needsDefaultAgent（NO_DEFAULT_AGENT 错误态）→ 自动弹 Picker；
//       取消后重进会话视图（组件重挂）不再重弹、再次触发仍然会弹（2026-12-06 D1）。
//
// Mock 策略（momo-test-rules 契约测试）：session/workspace/agent/ui store 均为真实
// zustand 实例，弹窗组件为真实实现——只在 window.api（IPC 进程边界）mock，
// 断言生产者真实产出被消费者原样消费（ws id / instanceId / anchorRect 透传）。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type {
  AgentDefinition,
  SessionMemberInfo,
  SessionSummary,
  Workspace,
  WorkspaceAgentMember,
} from '../../ipc/types';

const { SessionSidebarHeader } = await import('./SessionSidebarHeader');
const { useSessionStore } = await import('../../stores/session.store');
const { useWorkspaceStore } = await import('../../stores/workspace.store');
const { useAgentStore } = await import('../../stores/agent.store');
const { useUiStore } = await import('../../stores/ui.store');

const WS_NO_DEFAULT: Workspace = {
  id: 'ws-1',
  name: '测试空间',
  description: '',
  directoryPath: '/tmp/ws',
  gitInitialized: true,
  createdAt: '',
  ownerId: 'owner',
  iconEmoji: '🗂',
  defaultAgentInstanceId: null,
};

const WS_WITH_DEFAULT: Workspace = { ...WS_NO_DEFAULT, defaultAgentInstanceId: 'inst-1' };

const DEF_1: AgentDefinition = {
  id: 'def-1',
  name: '编码助手',
  slug: 'coder',
  version: '1.0.0',
  runtime: 'declarative',
  systemPrompt: '',
  defaultTools: [],
  source: 'custom',
  description: '',
  iconEmoji: '🤖',
  defaultMcps: [],
  defaultSkills: [],
  workspaceId: null,
  modelProviderId: 'p1',
  modelName: 'gpt-4o',
};

const MEMBER_1: WorkspaceAgentMember = {
  instanceId: 'inst-1',
  workspaceId: 'ws-1',
  agentDefinitionId: 'def-1',
  agentUserId: '@coder:local',
  agentName: '编码助手',
  iconEmoji: '🤖',
  hasApiKeyOverride: false,
  lastRunning: true,
  createdAt: '',
};

/**
 * 主进程对「工作空间设了默认智能体，但它不可用（所属插件在本工作空间停用）」抛
 * NoDefaultAgentError（im/session-ops.ts createQuickSession，与「未设置」同一出口）；
 * 这里是它经 Electron invoke 包装后到达 renderer 的原始形状——ipc/client.ts 的
 * normalizeIpcError 剥前缀、store 以 message 子串识别 NO_DEFAULT_AGENT，mock 不打折
 */
const NO_DEFAULT_AGENT_VIA_IPC =
  "Error invoking remote method 'session:createQuick': NoDefaultAgentError: NO_DEFAULT_AGENT: workspace ws-1 未设置默认会话 agent";

const DEF_2: AgentDefinition = { ...DEF_1, id: 'def-2', name: '评审员', slug: 'reviewer' };

const MEMBER_2: WorkspaceAgentMember = {
  ...MEMBER_1,
  instanceId: 'inst-2',
  agentDefinitionId: 'def-2',
  agentUserId: '@reviewer:local',
  agentName: '评审员',
  lastRunning: false,
};

const QUICK_SESSION_MEMBER: SessionMemberInfo = {
  instanceId: 'inst-1',
  agentName: '编码助手',
  iconEmoji: '🤖',
  lastRunning: true,
  isLeader: true,
};

const MOCK_QUICK_SESSION: SessionSummary = {
  id: 'sess-quick',
  workspaceId: 'ws-1',
  title: '新会话',
  titleAuto: true,
  kind: 'chat',
  lastMessageAt: null,
  pinnedAt: null,
  groupId: null,
  groupName: null,
  sessionType: 'quick',
  delegationRole: null,
  readOnly: false,
  taskId: null,
  teamId: null,
  teamName: null,
  members: [QUICK_SESSION_MEMBER],
};

const mockApi = {
  system: {
    getPlatform: vi.fn(),
  },
  session: {
    list: vi.fn(),
    get: vi.fn(),
    createQuick: vi.fn(),
    createCollab: vi.fn(),
    getMessages: vi.fn(),
    send: vi.fn(),
  },
  workspace: {
    setDefaultAgent: vi.fn(),
    list: vi.fn(),
  },
  agent: {
    listMembers: vi.fn(),
  },
  team: {
    list: vi.fn(),
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  // 合并进 jsdom 现有 window（整体替换会丢 document 导致 react-dom 崩溃）
  Object.assign(window, { api: mockApi });

  mockApi.system.getPlatform.mockReturnValue('darwin');
  mockApi.session.list.mockResolvedValue([]);
  mockApi.session.get.mockResolvedValue({ session: {}, members: [QUICK_SESSION_MEMBER] });
  mockApi.session.getMessages.mockResolvedValue({ messages: [], eventsByMessage: {} });
  mockApi.session.createQuick.mockResolvedValue(MOCK_QUICK_SESSION);
  mockApi.session.createCollab.mockResolvedValue(MOCK_QUICK_SESSION);
  mockApi.workspace.setDefaultAgent.mockResolvedValue(undefined);
  mockApi.workspace.list.mockResolvedValue([WS_WITH_DEFAULT]);
  mockApi.agent.listMembers.mockResolvedValue([MEMBER_1, MEMBER_2]);
  mockApi.team.list.mockResolvedValue([]);

  useSessionStore.getState().reset();
  useAgentStore.getState().reset();
  useUiStore.getState().closeSessionLauncher();
  // Picker 标签解析走 definitions 映射（生产中由 Agent 管理加载）——注入后
  // memberLabel 才能显示 agent 名称而非回退 agentUserId
  useAgentStore.setState({ definitions: [DEF_1, DEF_2] });
  useWorkspaceStore.setState({
    workspaces: [],
    activeWorkspaceId: null,
    loading: false,
    error: null,
  });
});

function activateWorkspace(ws: Workspace): void {
  useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id });
}

describe('SessionSidebarHeader — ⚡ 快速会话入口', () => {
  it('ws 已设默认 agent：免弹窗直达 createQuickSession，不渲染 Picker，聚焦信号 +1', async () => {
    activateWorkspace(WS_WITH_DEFAULT);
    render(<SessionSidebarHeader />);

    fireEvent.click(screen.getByLabelText('快速会话'));

    await waitFor(() => expect(mockApi.session.createQuick).toHaveBeenCalledWith('ws-1'));
    // 免弹窗：一次性选择弹窗不出现
    expect(screen.queryByText('选择默认会话智能体')).not.toBeInTheDocument();
    // 建会成功 → 输入框聚焦请求信号递增（MentionInput 订阅）
    await waitFor(() => expect(useSessionStore.getState().inputFocusTick).toBe(1));
  });

  it('ws 未设默认 agent：弹一次性选择弹窗，不直接建会', async () => {
    activateWorkspace(WS_NO_DEFAULT);
    render(<SessionSidebarHeader />);

    fireEvent.click(screen.getByLabelText('快速会话'));

    // 真实 DefaultAgentPickerDialog 渲染 + 拉取成员
    await waitFor(() => expect(screen.getByText('选择默认会话智能体')).toBeInTheDocument());
    expect(mockApi.session.createQuick).not.toHaveBeenCalled();
  });

  it('无默认 → Picker 选成员提交：setDefaultAgent + createQuick 契约链闭合，弹窗关闭', async () => {
    activateWorkspace(WS_NO_DEFAULT);
    render(<SessionSidebarHeader />);

    fireEvent.click(screen.getByLabelText('快速会话'));
    await waitFor(() => expect(screen.getByText('选择默认会话智能体')).toBeInTheDocument());

    // 单选成员并提交（真实 Picker 交互）
    fireEvent.click(screen.getByLabelText('编码助手'));
    fireEvent.click(screen.getByText('设为默认并继续'));

    // 契约链：Picker setDefaultAgent(wsId, instanceId) → onContinue → 消费方 createQuickSession(wsId)
    await waitFor(() =>
      expect(mockApi.workspace.setDefaultAgent).toHaveBeenCalledWith('ws-1', 'inst-1'),
    );
    await waitFor(() => expect(mockApi.session.createQuick).toHaveBeenCalledWith('ws-1'));
    await waitFor(() =>
      expect(screen.queryByText('选择默认会话智能体')).not.toBeInTheDocument(),
    );
  });

  it('ws 无任何成员：Picker 呈引导文案（去 Agent 管理添加），无选择列表', async () => {
    activateWorkspace(WS_NO_DEFAULT);
    mockApi.agent.listMembers.mockResolvedValue([]);
    render(<SessionSidebarHeader />);

    fireEvent.click(screen.getByLabelText('快速会话'));

    await waitFor(() =>
      expect(screen.getByText(/请先到「智能体」页添加智能体成员/)).toBeInTheDocument(),
    );
    // 无成员不渲染选择列表与提交按钮
    expect(screen.queryByText('设为默认并继续')).not.toBeInTheDocument();
    expect(mockApi.session.createQuick).not.toHaveBeenCalled();
  });

  it('store needsDefaultAgent（NO_DEFAULT_AGENT 错误态）自动触发 Picker', async () => {
    activateWorkspace(WS_WITH_DEFAULT);
    useSessionStore.setState({ needsDefaultAgent: true });
    render(<SessionSidebarHeader />);

    await waitFor(() => expect(screen.getByText('选择默认会话智能体')).toBeInTheDocument());
  });

  it('store needsDefaultAgent 触发 Picker → 取消 → 卸载后重新挂载：不再弹出 Picker（D1）', async () => {
    // 默认智能体所属插件被停用：工作空间设了默认，但主进程建会时抛 NO_DEFAULT_AGENT
    activateWorkspace(WS_WITH_DEFAULT);
    mockApi.session.createQuick.mockRejectedValue(new Error(NO_DEFAULT_AGENT_VIA_IPC));
    const { unmount } = render(<SessionSidebarHeader />);

    // 触发走真实链路：快速会话 → createQuickSession → NO_DEFAULT_AGENT → store 标志置真 → Picker
    fireEvent.click(screen.getByLabelText('快速会话'));
    await waitFor(() => expect(screen.getByText('选择默认会话智能体')).toBeInTheDocument());
    expect(useSessionStore.getState().needsDefaultAgent).toBe(true);
    // 成员到了弹窗才从空态换成列表 + 取消钮
    await waitFor(() => expect(screen.getByLabelText('编码助手')).toBeInTheDocument());

    // 取消：只关弹窗、不建会
    fireEvent.click(screen.getByText('取消'));
    await waitFor(() =>
      expect(screen.queryByText('选择默认会话智能体')).not.toBeInTheDocument(),
    );

    // 切走再切回会话视图 = 头部组件卸载后重新挂载（ViewSidebar 按视图条件渲染）
    unmount();
    render(<SessionSidebarHeader />);
    expect(screen.getByLabelText('快速会话')).toBeInTheDocument();
    // 给挂载后的 effect 与它触发的重渲染留出落定窗口，再断言「没有自己弹出」
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByText('选择默认会话智能体')).not.toBeInTheDocument();
  });

  it('取消后再次触发（store 先复位、再置真）仍然会弹——取消不是把弹窗永久压掉', async () => {
    activateWorkspace(WS_WITH_DEFAULT);
    mockApi.session.createQuick.mockRejectedValue(new Error(NO_DEFAULT_AGENT_VIA_IPC));
    render(<SessionSidebarHeader />);

    // 第一次触发 → Picker
    fireEvent.click(screen.getByLabelText('快速会话'));
    await waitFor(() => expect(screen.getByText('选择默认会话智能体')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByLabelText('编码助手')).toBeInTheDocument());

    // 取消 → 弹窗关闭（此时 store 标志为 false：弹窗不得滞留，也不得被重新打开）
    fireEvent.click(screen.getByText('取消'));
    await waitFor(() =>
      expect(screen.queryByText('选择默认会话智能体')).not.toBeInTheDocument(),
    );

    // 组件没有重挂，再点一次快速会话：createQuickSession 开头把标志复位、收到
    // NO_DEFAULT_AGENT 再置真——effect 按这次翻转重新打开 Picker
    fireEvent.click(screen.getByLabelText('快速会话'));
    await waitFor(() => expect(screen.getByText('选择默认会话智能体')).toBeInTheDocument());
    expect(mockApi.session.createQuick).toHaveBeenCalledTimes(2);
    expect(mockApi.workspace.setDefaultAgent).not.toHaveBeenCalled();
  });

  it('onContinue 消费方自 catch：createQuickSession 抛错不产生未处理 rejection，弹窗已关闭', async () => {
    // T13 移交约定：Picker 不 await onContinue——消费方必须自行兜底自己的错误
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const origCreateQuick = useSessionStore.getState().createQuickSession;
    const rejectingCreateQuick = vi.fn().mockRejectedValue(new Error('boom'));
    useSessionStore.setState({ createQuickSession: rejectingCreateQuick });
    try {
      activateWorkspace(WS_NO_DEFAULT);
      render(<SessionSidebarHeader />);

      fireEvent.click(screen.getByLabelText('快速会话'));
      await waitFor(() => expect(screen.getByText('选择默认会话智能体')).toBeInTheDocument());
      fireEvent.click(screen.getByLabelText('编码助手'));
      fireEvent.click(screen.getByText('设为默认并继续'));

      await waitFor(() => expect(rejectingCreateQuick).toHaveBeenCalledWith('ws-1'));
      // 消费方先关弹窗再建会：Picker 不因消费方错误滞留/误显
      await waitFor(() =>
        expect(screen.queryByText('选择默认会话智能体')).not.toBeInTheDocument(),
      );
    } finally {
      useSessionStore.setState({ createQuickSession: origCreateQuick });
      consoleSpy.mockRestore();
    }
  });
});

describe('SessionSidebarHeader — 顶栏布局、动态 title 与统一发起器入口（Task 5）', () => {
  it('macOS 渲染「新建会话」主按钮（含 ⌘N 提示）与右侧紧凑「快速会话」图标按钮', () => {
    mockApi.system.getPlatform.mockReturnValue('darwin');
    activateWorkspace(WS_WITH_DEFAULT);
    useAgentStore.setState({ members: [MEMBER_1, MEMBER_2] });
    render(<SessionSidebarHeader />);

    const newBtn = screen.getByRole('button', { name: '新建会话' });
    expect(newBtn).toBeInTheDocument();
    expect(screen.getByText('新建会话')).toBeInTheDocument();
    expect(screen.getByText('⌘N')).toBeInTheDocument();
    expect(screen.queryByText('Ctrl+N')).not.toBeInTheDocument();

    const quickBtn = screen.getByRole('button', { name: '快速会话' });
    expect(quickBtn).toBeInTheDocument();
    // 紧凑图标按钮不含文字标签，且不再渲染旧「协作会话」按钮
    expect(quickBtn.textContent?.trim()).toBe('');
    expect(screen.queryByRole('button', { name: '协作会话' })).not.toBeInTheDocument();
  });

  it('Windows / Linux 平台键帽显示 Ctrl+N 而非 ⌘N', () => {
    mockApi.system.getPlatform.mockReturnValue('win32');
    activateWorkspace(WS_WITH_DEFAULT);
    render(<SessionSidebarHeader />);

    expect(screen.getByText('Ctrl+N')).toBeInTheDocument();
    expect(screen.queryByText('⌘N')).not.toBeInTheDocument();
  });

  it('默认智能体已设且可用时，⚡ 的 title 包含其名称并直达 createQuickSession', async () => {
    activateWorkspace(WS_WITH_DEFAULT);
    useAgentStore.setState({ members: [MEMBER_1, MEMBER_2] });
    render(<SessionSidebarHeader />);

    const quickBtn = screen.getByRole('button', { name: '快速会话' });
    expect(quickBtn).toHaveAttribute('title', '快速会话：直达「编码助手」');

    fireEvent.click(quickBtn);
    await waitFor(() => expect(mockApi.session.createQuick).toHaveBeenCalledWith('ws-1'));
    expect(screen.queryByText('选择默认会话智能体')).not.toBeInTheDocument();
  });

  it('默认智能体所属插件已停用时，⚡ 的 title 不含停用智能体名且点击直接弹 Picker', async () => {
    activateWorkspace(WS_WITH_DEFAULT);
    useAgentStore.setState({
      members: [{ ...MEMBER_1, unavailableReason: 'plugin_disabled' }, MEMBER_2],
    });
    render(<SessionSidebarHeader />);

    const quickBtn = screen.getByRole('button', { name: '快速会话' });
    expect(quickBtn).toHaveAttribute(
      'title',
      '快速会话：直达默认智能体（未设置时先选择）',
    );

    fireEvent.click(quickBtn);
    await waitFor(() => expect(screen.getByText('选择默认会话智能体')).toBeInTheDocument());
    expect(mockApi.session.createQuick).not.toHaveBeenCalled();
  });

  it('点击「新建会话」调 openSessionLauncher 并透传按钮锚点矩形', () => {
    activateWorkspace(WS_WITH_DEFAULT);
    render(<SessionSidebarHeader />);

    const newBtn = screen.getByRole('button', { name: '新建会话' });
    vi.spyOn(newBtn, 'getBoundingClientRect').mockReturnValue({
      left: 16,
      top: 48,
      bottom: 78,
      right: 204,
      width: 188,
      height: 30,
      x: 16,
      y: 48,
      toJSON: () => ({}),
    });

    fireEvent.click(newBtn);

    expect(useUiStore.getState().sessionLauncher).toEqual({
      open: true,
      targetGroupId: null,
      targetGroupName: null,
      anchorRect: { left: 16, top: 48, bottom: 78, right: 204 },
    });
  });
});
