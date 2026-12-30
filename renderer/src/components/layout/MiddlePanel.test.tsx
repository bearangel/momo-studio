// renderer/src/components/layout/MiddlePanel.test.tsx
//
// M2.1 D1 回归锁：
//   1. 0-ws 主区引导——!workspace 分支渲染 EmptyState 引导 + 内嵌创建表单
//      （自 App.tsx 首启空态迁入；创建流程 store 断言 = 原 App 级回归锁平移）
//   2. workgroups 视图不依赖工作空间——workspace 守卫之前分发（UC8 新设备
//      0 空间可达工作组，D1 主壳化的前置契约）
// 重型视图组件打桩（本文件聚焦分支分发，子组件行为由各自测试覆盖）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import type { ReactElement } from 'react';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useUiStore } from '../../stores/ui.store';
import { useSessionStore } from '../../stores/session.store';
import { useHubStore } from '../../stores/hub.store';
import { useHumanStore } from '../../stores/human.store';
import { useTaskStore } from '../../stores/task.store';
import type { SessionSummary, TaskRow } from '../../ipc/types';
import type { Workspace } from '../../ipc/types';

vi.mock('../editor/CodeEditor', () => ({ CodeEditor: () => <div data-testid="code-editor-stub" /> }));
vi.mock('../im/MessageList', () => ({ MessageList: () => <div data-testid="message-list-stub" /> }));
vi.mock('../im/MentionInput', () => ({ MentionInput: () => <div data-testid="mention-input-stub" /> }));
vi.mock('../im/MembersPanel', () => ({ MembersPanel: () => <div /> }));
vi.mock('../im/RoomToolBudgetBadge', () => ({ RoomToolBudgetBadge: () => <div data-testid="budget-badge-stub" /> }));
vi.mock('../im/ExportChatButton', () => ({ ExportChatButton: () => <div data-testid="export-chat-stub" /> }));
vi.mock('../im/TaskProgressButton', () => ({ TaskProgressButton: () => <div /> }));
vi.mock('../im/InFlightPanel', () => ({ InFlightPanel: () => <div data-testid="in-flight-panel-stub" /> }));
vi.mock('../im/HumanRequestPanel', () => ({
  HumanRequestPanel: ({ excludeKinds }: { excludeKinds?: readonly string[] }) => (
    <div data-testid="human-request-stub" data-exclude={(excludeKinds ?? []).join(',')} />
  ),
}));
vi.mock('../agent/AgentsView', () => ({ AgentsView: () => <div data-testid="agents-stub" /> }));
vi.mock('../settings/SettingsView', () => ({
  SettingsView: () => <div data-testid="settings-view-stub" />,
}));
vi.mock('../resource-library/ResourceLibraryView', () => ({
  ResourceLibraryView: () => <div />,
}));
vi.mock('../task-board/TaskBoardView', () => ({ TaskBoardView: () => <div /> }));
vi.mock('../workgroup/WorkgroupView', () => ({
  WorkgroupView: () => <div data-testid="workgroup-view-stub" />,
}));
vi.mock('./RightDock', () => ({ RightDock: () => <div data-testid="right-dock-stub" /> }));
vi.mock('../plugins/PanelPageView', () => ({ PanelPageView: () => <div /> }));
// 远端连接状态胶囊（任务 11 新增）：头部位置断言用桩——组件本体由 RemoteSessionPill.test.tsx 覆盖
vi.mock('../im/RemoteSessionPill', () => ({
  RemoteSessionPill: ({ session }: { session: { id: string } }) => (
    <div data-testid="remote-session-pill-stub" data-session={session.id} />
  ),
}));

import { MiddlePanel } from './MiddlePanel';

function mkWs(id: string): Workspace {
  return {
    id,
    name: `ws-${id}`,
    description: '',
    directoryPath: '/tmp/ws',
    gitInitialized: true,
    createdAt: '2026-01-01',
    ownerId: 'owner',
    iconEmoji: '📁',
    defaultAgentInstanceId: null,
  };
}

const mockApi = {
  workspace: {
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    // D7 目录探测（Dialog 形态提交必经；exists=true 直创不打确认层）
    probePath: vi.fn().mockResolvedValue({ exists: true, resolvedPath: '/tmp/project', hasGit: false }),
  },
  dialog: {
    pickDirectory: vi.fn().mockResolvedValue('/tmp/picked'),
  },
  // CreateWorkspaceDialog 挂载拉工作目录视图（预填源——2026-10-27）
  hub: {
    getWorkspaceDirSettings: vi.fn().mockResolvedValue({
      rootDir: null, defaultRootDir: '/data/workspaces', effectiveRootDir: '/data/workspaces',
    }),
    getStatus: vi.fn().mockResolvedValue(null),
  },
  task: {
    steer: vi.fn().mockResolvedValue({ ok: true }),
    list: vi.fn().mockResolvedValue([]),
  },
};

beforeEach(() => {
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
  mockApi.workspace.list.mockReset().mockResolvedValue([]);
  mockApi.workspace.create.mockReset();
  // 关联任务反查的缺省桩：每个用例基线 = 已返回且无关联任务（各 describe 需要
  // 行 / 悬停时自行覆盖——防上一条用例的自定义桩泄漏进下一条）
  mockApi.task.list.mockReset().mockResolvedValue([]);
  useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null, closedIds: [] });
  useUiStore.setState({ activeView: 'im' });
});

function ui(): ReactElement {
  return <MiddlePanel />;
}

describe('MiddlePanel 0-ws 主区引导（T2 改造：嵌入表单退役为按钮 + Dialog，spec 2026-11-13 §4.3）', () => {
  it('无 workspace → 引导文案 +「新建工作空间」按钮，初始无表单（不嵌 Dialog）', () => {
    render(ui());
    expect(screen.getByText('创建或选择一个工作空间开始')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /新建工作空间/ })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '新建工作空间' })).not.toBeInTheDocument();
  });

  it('点按钮 → 打开 Dialog 形态（含取消——对话框有上级界面，取消语义成立）', () => {
    render(ui());
    fireEvent.click(screen.getByRole('button', { name: /新建工作空间/ }));
    expect(screen.getByRole('heading', { name: '新建工作空间' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument();
  });

  it('创建成功 → store.workspaces 更新（主壳分支翻转到工作空间态的数据前提）', async () => {
    mockApi.workspace.create.mockResolvedValue(mkWs('w-new'));
    render(ui());
    fireEvent.click(screen.getByRole('button', { name: /新建工作空间/ }));

    const inputs = document.querySelectorAll('input');
    fireEvent.change(inputs[0]!, { target: { value: '我的项目' } });
    fireEvent.change(inputs[1]!, { target: { value: '/tmp/project' } });
    fireEvent.click(screen.getByRole('button', { name: /^创建$/ }));

    await waitFor(() => {
      expect(mockApi.workspace.create).toHaveBeenCalledWith({
        name: '我的项目',
        directoryPath: '/tmp/project',
      });
    });
    await waitFor(() => {
      expect(useWorkspaceStore.getState().workspaces).toHaveLength(1);
      expect(useWorkspaceStore.getState().activeWorkspaceId).toBe('w-new');
    });
  });

  it('Dialog 表单提交缺项 → 创建按钮禁用不触发 create（空输入守卫）', () => {
    render(ui());
    fireEvent.click(screen.getByRole('button', { name: /新建工作空间/ }));
    const submit = screen.getByRole('button', { name: /^创建$/ });
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(mockApi.workspace.create).not.toHaveBeenCalled();
  });
});

// 隔离验收 D1 回归锁：files 视图包装层是 CodeEditor 滚动容器的 flex 祖先——缺 min-w-0 时
// 20+ 个 shrink-0 tab 的 min-content 宽（约 2501px）会沿祖先链上传，滚动容器被撑到同宽，
// scrollWidth === clientWidth → 永不判溢出、箭头不出现、整页被推出屏幕。
describe('MiddlePanel files 视图包装层宽度约束（验收 D1 回归锁）', () => {
  it('files 视图包装层带 min-w-0', () => {
    useWorkspaceStore.setState({ workspaces: [mkWs('w1')], activeWorkspaceId: 'w1' });
    useUiStore.setState({ activeView: 'files' });
    render(ui());
    const wrapper = screen.getByTestId('code-editor-stub').parentElement as HTMLElement;
    expect(wrapper).toHaveClass('flex-1', 'flex', 'min-w-0');
  });
});

describe('MiddlePanel workgroups 视图独立于工作空间（D1 前置契约，UC8）', () => {
  it('无 workspace + workgroups 视图 → WorkgroupView 渲染（不被创建引导拦截）', () => {
    useUiStore.setState({ activeView: 'workgroups' });
    render(ui());
    expect(screen.getByTestId('workgroup-view-stub')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '新建工作空间' })).not.toBeInTheDocument();
  });
});

// M2.2 P2-8 守卫顺序回归锁：设置页不依赖工作空间（全局分类可用）——settings
// 分发必须在 workspace 守卫之前；若守卫顺序回归（settings 落到 EmptyState 拦截），
// 0-ws 设备将无法进入设置（模型服务等全局配置不可达）。
describe('MiddlePanel settings 视图独立于工作空间（M2.2 P2-8）', () => {
  it('无 workspace + settings 视图 → SettingsView 渲染（不被创建引导拦截）', () => {
    useUiStore.setState({ activeView: 'settings' });
    render(ui());
    expect(screen.getByTestId('settings-view-stub')).toBeInTheDocument();
    expect(screen.queryByText(/创建或选择一个工作空间开始/i)).not.toBeInTheDocument();
  });

  it('无 workspace + 其余视图维持引导语义（files 仍落创建引导）', () => {
    useUiStore.setState({ activeView: 'files' });
    render(ui());
    expect(screen.getByText('创建或选择一个工作空间开始')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-view-stub')).not.toBeInTheDocument();
  });
});


// ── 远端会话与未绑定的委派跟踪会话（任务 11：旧远端面板下线）──────
// 远端绑定会话（remote 投影在场）与普通会话同构：MessageList + MentionInput + 验收卡
//（旧面板的「补充指令」框随面板下线）；未绑定的 out 会话（hub 离线补不了绑定等）
// 渲染居中过渡提示 + 只读输入框（MentionInput 的 trackingReadOnly 分支）。

function seedImWorkspace(): void {
  const ws = mkWs('w1');
  useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: 'w1' });
  useUiStore.setState({ activeView: 'im', remoteSessionView: undefined } as never);
}

/** 未绑定的委派跟踪会话（out、remote 投影缺——hub 离线补不了绑定 / backfill 之前建的） */
const trackSession = {
  id: 'sess-track', workspaceId: 'w1', title: '#T-009 · → node-b', kind: 'task_execution',
  createdAt: 0, updatedAt: 0, lastMessageAt: null, delegationRole: 'out', taskId: 'T-009',
} as never;

/** 远端绑定会话（remote 投影在场——委派链落定后主进程回填） */
const remoteSession = {
  id: 'sess-remote', workspaceId: 'w1', title: '#T-009 · → 办公机', kind: 'task_execution',
  createdAt: 0, updatedAt: 0, lastMessageAt: null, delegationRole: 'out', taskId: 'T-009',
  readOnly: false,
  remote: {
    origin: 'delegation', groupId: 'g-1', nodeId: 'node-abcd1234', nodeName: '办公机',
    workspaceName: '投标项目部', state: 'live', agents: [],
  },
} as unknown as SessionSummary;

const chatSession = {
  id: 'sess-chat', workspaceId: 'w1', title: '普通会话', kind: 'chat',
  createdAt: 0, updatedAt: 0, lastMessageAt: null, delegationRole: null, taskId: null,
  // RunPanel 挂载门控消费 deriveSessionType（members 兜底分支）——真实
  // SessionSummary 恒带 members，mock 形状对齐防 undefined 崩溃
  sessionType: 'quick', members: [],
} as never;

describe('MiddlePanel 远端会话与未绑定跟踪会话（任务 11：旧远端面板下线）', () => {
  it('普通会话：消息列表铺满主体，请求面板与输入框在底部悬浮层，主体带输入区高度变量', async () => {
    seedImWorkspace();
    useSessionStore.setState({
      sessions: [chatSession],
      activeSessionId: 'sess-chat',
      messagesBySession: new Map([['sess-chat', []]]),
    });
    render(ui());
    const body = screen.getByTestId('chat-body');
    expect(body).toHaveClass('relative', 'flex-1', 'min-h-0');
    expect(within(body).getByTestId('message-list-stub')).toBeInTheDocument();
    const overlay = screen.getByTestId('composer-overlay');
    expect(overlay).toHaveClass('pointer-events-none', 'absolute', 'inset-x-0', 'bottom-0');
    expect(within(overlay).getByTestId('human-request-stub')).toBeInTheDocument();
    expect(within(overlay).getByTestId('mention-input-stub')).toBeInTheDocument();
    // jsdom 无布局：测量回落 122px（渐变区上留白 16 + 卡片 90 + 下留白 16），CSS 变量驱动列表底部留白
    await waitFor(() => {
      expect(body.style.getPropertyValue('--composer-overlay-height')).toBe('122px');
    });
  });

  it('远端绑定会话 → MessageList + 输入框在场，旧面板不复存在（testid 与文案双断言）', () => {
    seedImWorkspace();
    useSessionStore.setState({ sessions: [remoteSession, chatSession], activeSessionId: 'sess-remote' });
    render(ui());
    expect(screen.getByTestId('message-list-stub')).toBeInTheDocument();
    expect(screen.getByTestId('mention-input-stub')).toBeInTheDocument();
    // 旧面板与其面板内 steer 输入框不复存在：testid 断言是有效检查（模块已删，
    // 若以任何形式回归渲染即可红——「补充指令」文案查询是同向的第二道）
    expect(screen.queryByTestId('remote-session-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('remote-mirror-row')).not.toBeInTheDocument();
    expect(screen.queryByText('补充指令')).not.toBeInTheDocument();
    // 未绑定过渡提示不在场
    expect(screen.queryByTestId('remote-session-unbound')).not.toBeInTheDocument();
  });

  it('远端绑定会话头部：不渲染预算徽标与在途面板（本机车道 / 预算数据），导出按钮照常（任务 12，设计 §7.7）', () => {
    seedImWorkspace();
    useSessionStore.setState({ sessions: [remoteSession, chatSession], activeSessionId: 'sess-remote' });
    render(ui());
    expect(screen.queryByTestId('budget-badge-stub')).not.toBeInTheDocument();
    expect(screen.queryByTestId('in-flight-panel-stub')).not.toBeInTheDocument();
    expect(screen.getByTestId('export-chat-stub')).toBeInTheDocument();
  });

  it('非远端会话头部：预算徽标与在途面板照常渲染（对照）', () => {
    seedImWorkspace();
    useSessionStore.setState({ sessions: [chatSession], activeSessionId: 'sess-chat' });
    render(ui());
    expect(screen.getByTestId('budget-badge-stub')).toBeInTheDocument();
    expect(screen.getByTestId('in-flight-panel-stub')).toBeInTheDocument();
    expect(screen.getByTestId('export-chat-stub')).toBeInTheDocument();
  });

  it('远端绑定会话 → 头部顺序 = 对象胶囊 → 状态胶囊 → 只读模型芯片（评审小项 ⑨）', () => {
    seedImWorkspace();
    useSessionStore.setState({
      sessions: [{
        ...remoteSession,
        remote: {
          origin: 'delegation', groupId: 'g-1', nodeId: 'node-abcd1234', nodeName: '办公机',
          workspaceName: '投标项目部', state: 'live',
          agents: [{ slug: 'lead', name: '主理人', isLeader: true, modelName: 'gpt-5.2' }],
        },
      } as unknown as SessionSummary],
      activeSessionId: 'sess-remote',
    });
    render(ui());
    const pill = screen.getByTestId('remote-session-pill-stub');
    expect(pill.dataset.session).toBe('sess-remote');
    // 头部顺序：对象胶囊 → 状态胶囊 → 模型芯片（远端只读芯片显示对端主智能体的模型）
    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveTextContent('办公机 · 投标项目部');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    const chip = screen.getByTestId('session-model-chip');
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('gpt-5.2');
    expect(capsule.compareDocumentPosition(pill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pill.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('未绑定的 out 会话（remote 为 null）→ 居中过渡提示 + 输入框（只读占位），无 MessageList', async () => {
    seedImWorkspace();
    useSessionStore.setState({ sessions: [trackSession, chatSession], activeSessionId: 'sess-track' });
    render(ui());
    // 关联反查落定（返回无关联任务）后才渲染过渡提示——反查窗口内 MessageList
    // 照常渲染、只压住提示（评审修复 N-5；中性占位形态已不存在）
    const hint = await screen.findByTestId('remote-session-unbound');
    expect(hint).toHaveTextContent('此委派会话尚未关联到执行节点，连接 momo-hub 后自动关联');
    expect(screen.queryByTestId('message-list-stub')).not.toBeInTheDocument();
    // 输入框照常挂载（trackingReadOnly 只读占位由 MentionInput 自身承担）
    expect(screen.getByTestId('mention-input-stub')).toBeInTheDocument();
    // 验收卡照常挂载且不排除（发起方裁决语义与旧面板 footerSlot 相同）
    expect(screen.getByTestId('human-request-stub').getAttribute('data-exclude')).toBe('');
  });

  it('两个本机任务会话互切 → MessageList 不卸载（同一 DOM 节点，评审修复 N-5）', async () => {
    // 回归面：反查窗口若渲染中性占位，任务会话之间互切会让 MessageList 卸载重挂
    //（Virtuoso 重挂、滚动位置丢失）——反查窗口照常渲染列表，只压住未绑定提示。
    mockApi.hub.getStatus.mockResolvedValue({ configured: true, state: 'online', hubUrl: 'http://x', nodeName: '本机', nodeId: 'node-self', lastError: null, lastErrorCode: null, hubProtoVer: '1.15.0' });
    useHubStore.setState({ status: null });
    const mkTaskSession = (id: string): SessionSummary =>
      ({
        id, workspaceId: 'w1', title: `任务 ${id}`, kind: 'task_execution',
        createdAt: 0, updatedAt: 0, lastMessageAt: null, delegationRole: null, taskId: null,
        sessionType: null, members: [],
      }) as unknown as SessionSummary;
    useWorkspaceStore.setState({ workspaces: [mkWs('w1')], activeWorkspaceId: 'w1', closedIds: [] });
    useSessionStore.setState({
      sessions: [mkTaskSession('sess-a'), mkTaskSession('sess-b')],
      activeSessionId: 'sess-a',
    });
    // 反查按查询的会话回本机任务行（两台都落 MessageList 分支）
    mockApi.task.list.mockReset().mockImplementation(async (opts?: { executionSessionId?: string }) => [
      { executionSessionId: opts?.executionSessionId ?? null, routing: { mode: 'local' } } as never,
    ]);
    render(ui());
    const first = await screen.findByTestId('message-list-stub');

    // 切到另一个本机任务会话：反查窗口内 MessageList 照常在，且仍是同一个 DOM 节点
    await act(async () => {
      useSessionStore.setState({ activeSessionId: 'sess-b' });
    });
    expect(screen.getByTestId('message-list-stub')).toBe(first);
    expect(screen.queryByTestId('remote-session-unbound')).not.toBeInTheDocument();
  });

  it('远端绑定会话的关联反查未返回 → 直接渲染 MessageList（远端判定不依赖反查）', () => {
    mockApi.task.list.mockReset().mockImplementation(() => new Promise<never>(() => {}));
    seedImWorkspace();
    useSessionStore.setState({ sessions: [remoteSession], activeSessionId: 'sess-remote' });
    render(ui());
    expect(screen.getByTestId('message-list-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('remote-session-unbound')).not.toBeInTheDocument();
  });

  it('普通会话 → MessageList + 输入框 + 验收卡照常（无过渡提示、无状态胶囊）', () => {
    seedImWorkspace();
    useSessionStore.setState({ sessions: [remoteSession, chatSession], activeSessionId: 'sess-chat' });
    render(ui());
    expect(screen.getByTestId('message-list-stub')).toBeInTheDocument();
    expect(screen.getByTestId('mention-input-stub')).toBeInTheDocument();
    expect(screen.getByTestId('human-request-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('remote-session-unbound')).not.toBeInTheDocument();
    expect(screen.queryByTestId('remote-session-pill-stub')).not.toBeInTheDocument();
  });

  it('StrictMode 双挂载：卸载重挂同会话 → 远端会话仍渲染 MessageList + 输入框', () => {
    seedImWorkspace();
    useSessionStore.setState({ sessions: [remoteSession], activeSessionId: 'sess-remote' });
    const { unmount } = render(ui());
    expect(screen.getByTestId('message-list-stub')).toBeInTheDocument();
    unmount();
    render(ui());
    expect(screen.getByTestId('message-list-stub')).toBeInTheDocument();
    expect(screen.getByTestId('mention-input-stub')).toBeInTheDocument();
  });
});


// ── 会话头团队徽标（2026-12-01 团队作用域设计 §8）────────────────────────────
// 协作会话头部显示所属团队胶囊；团队解散后 teamName 为 null 不渲染。

describe('MiddlePanel 会话头团队徽标（2026-12-01 团队作用域设计 §8）', () => {
  function seedTeamSession(teamId: string | null, teamName: string | null): void {
    seedImWorkspace();
    useSessionStore.setState({
      sessions: [{
        id: 'sess-team', workspaceId: 'w1', title: '项目A', kind: 'chat',
        createdAt: 0, updatedAt: 0, lastMessageAt: null, delegationRole: null, taskId: null,
        sessionType: 'collab', members: [], teamId, teamName,
      } as unknown as SessionSummary],
      activeSessionId: 'sess-team',
    });
  }

  it('teamName 非空 → 标题旁渲染团队胶囊（title 说明团队附加能力语义）', () => {
    seedTeamSession('team-1', '山海小队');
    render(ui());
    const badge = screen.getByTitle('所属团队：山海小队（本会话内的 agent 可使用团队附加能力）');
    expect(badge).toHaveTextContent('山海小队');
    // lucide Users 图标在场（svg），会话标题照常渲染
    expect(badge.querySelector('svg')).toBeInTheDocument();
    expect(screen.getByText('项目A')).toBeInTheDocument();
  });

  it('teamName 为 null → 不渲染徽标', () => {
    seedTeamSession(null, null);
    render(ui());
    expect(screen.queryByTitle(/所属团队/)).not.toBeInTheDocument();
    expect(screen.queryByText('山海小队')).not.toBeInTheDocument();
    expect(screen.getByText('项目A')).toBeInTheDocument();
  });
});

// ── 空会话顶栏对象胶囊快切 & 团队徽标去重（spec 2026-12-14 §3.3）─────────────
describe('MiddlePanel 空会话对象胶囊与团队徽标去重（spec 2026-12-14 §3.3）', () => {
  it('挂团空会话（kind=chat, 0 消息）仅渲染一枚带快切箭头的对象胶囊，不重复画第二枚团队徽标', () => {
    seedImWorkspace();
    useSessionStore.setState({
      sessions: [{
        id: 'sess-team-empty', workspaceId: 'w1', title: '空团队会话', kind: 'chat',
        titleAuto: true, lastMessageAt: null, pinnedAt: null, groupId: null, groupName: null,
        sessionType: 'collab', teamId: 'team-1', teamName: '山海小队',
        delegationRole: null, readOnly: false, taskId: null,
        members: [{ instanceId: 'inst-1', agentName: '架构师', iconEmoji: '🏛️', lastRunning: true, isLeader: true }],
      }],
      activeSessionId: 'sess-team-empty',
      messagesBySession: new Map([['sess-team-empty', []]]),
    });
    render(ui());

    // 仅出现一枚团队胶囊（无重复团队徽标）
    expect(screen.getAllByText('山海小队')).toHaveLength(1);
    expect(screen.getAllByTitle('所属团队：山海小队（本会话内的 agent 可使用团队附加能力）')).toHaveLength(1);
    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveAttribute('data-switchable', 'true');
    expect(within(capsule).getByTestId('capsule-chevron')).toBeInTheDocument();
  });

  it('有消息的普通会话渲染只读对象胶囊，点击打开右侧成员浮层（不弹快切菜单）', () => {
    seedImWorkspace();
    useSessionStore.setState({
      sessions: [{
        id: 'sess-used', workspaceId: 'w1', title: '已聊会话', kind: 'chat',
        titleAuto: false, lastMessageAt: 1700000000000, pinnedAt: null, groupId: null, groupName: null,
        sessionType: 'quick', teamId: null, teamName: null,
        delegationRole: null, readOnly: false, taskId: null,
        members: [{ instanceId: 'inst-1', agentName: '通用助手', iconEmoji: '🤖', lastRunning: true, isLeader: true }],
      }],
      activeSessionId: 'sess-used',
      messagesBySession: new Map([['sess-used', [{ id: 'm1' } as never]]]),
    });
    render(ui());

    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveTextContent('通用助手');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    expect(within(capsule).queryByTestId('capsule-chevron')).not.toBeInTheDocument();
    expect(screen.queryByTestId('members-backdrop')).not.toBeInTheDocument();

    fireEvent.click(capsule);
    expect(screen.getByTestId('members-backdrop')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
  });

  it('成员浮层可关闭：Escape 关闭（键盘路径）；遮罩点击关闭（鼠标路径）', () => {
    seedImWorkspace();
    useSessionStore.setState({
      sessions: [{
        id: 'sess-used', workspaceId: 'w1', title: '已聊会话', kind: 'chat',
        titleAuto: false, lastMessageAt: 1700000000000, pinnedAt: null, groupId: null, groupName: null,
        sessionType: 'quick', teamId: null, teamName: null,
        delegationRole: null, readOnly: false, taskId: null,
        members: [{ instanceId: 'inst-1', agentName: '通用助手', iconEmoji: '🤖', lastRunning: true, isLeader: true }],
      }],
      activeSessionId: 'sess-used',
      messagesBySession: new Map([['sess-used', [{ id: 'm1' } as never]]]),
    });
    render(ui());
    const capsule = screen.getByTestId('session-target-capsule');
    fireEvent.click(capsule);
    expect(screen.getByTestId('members-backdrop')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('members-backdrop')).not.toBeInTheDocument();
    // 鼠标路径：重新打开后点透明遮罩关闭
    fireEvent.click(capsule);
    expect(screen.getByTestId('members-backdrop')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('members-backdrop'));
    expect(screen.queryByTestId('members-backdrop')).not.toBeInTheDocument();
  });

  it('task_execution 挂团会话由不可切换的对象胶囊承载团队标签（点击开成员浮层），无重复团队徽标', () => {
    seedImWorkspace();
    useSessionStore.setState({
      sessions: [{
        id: 'sess-task-team', workspaceId: 'w1', title: '#T-010 执行中', kind: 'task_execution',
        titleAuto: false, lastMessageAt: null, pinnedAt: null, groupId: null, groupName: null,
        sessionType: null, teamId: 'team-1', teamName: '山海小队',
        delegationRole: 'out', readOnly: true, taskId: 'T-010',
        members: [],
      }],
      activeSessionId: 'sess-task-team',
      messagesBySession: new Map([['sess-task-team', []]]),
    });
    render(ui());

    // 2026-12-24 起：任务执行会话也走对象胶囊（任务执行会话恒只读态、不可切换）
    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    expect(capsule).toHaveTextContent('山海小队');
    // 仅出现一枚团队标签（原来的独立静态团队徽标已并入胶囊，不重复渲染）
    expect(screen.getAllByText('山海小队')).toHaveLength(1);
    expect(screen.getAllByTitle('所属团队：山海小队（本会话内的 agent 可使用团队附加能力）')).toHaveLength(1);
    fireEvent.click(capsule);
    expect(screen.getByTestId('members-backdrop')).toBeInTheDocument();
  });

  it('已关联任务（taskId 非空）的空 chat 会话渲染只读胶囊，禁止切目标（Minor #1）', () => {
    seedImWorkspace();
    useSessionStore.setState({
      sessions: [{
        id: 'sess-linked-task', workspaceId: 'w1', title: '指定会话执行', kind: 'chat',
        titleAuto: false, lastMessageAt: null, pinnedAt: null, groupId: null, groupName: null,
        sessionType: 'quick', teamId: null, teamName: null,
        delegationRole: null, readOnly: false, taskId: 'T-099',
        members: [{ instanceId: 'inst-1', agentName: '通用助手', iconEmoji: '🤖', lastRunning: true, isLeader: true }],
      }],
      activeSessionId: 'sess-linked-task',
      messagesBySession: new Map([['sess-linked-task', []]]),
    });
    render(ui());

    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    expect(within(capsule).queryByTestId('capsule-chevron')).not.toBeInTheDocument();
  });
});


// ── 任务会话形态分流（2026-11-19）：执行节点==本节点 → 本地形态 ──────────────
describe('MiddlePanel 任务会话形态分流（2026-11-19）', () => {
  function mkSession(id: string): SessionSummary {
    return {
      id, workspaceId: 'ws-1', title: `任务 ${id}`, kind: 'task_execution',
      createdAt: 1, updatedAt: 1, lastSeq: 0, pinnedAt: null, isLeaderView: false,
      sessionType: null, members: [],
    } as unknown as SessionSummary;
  }
  function mkExecTask(id: string, sessionId: string, routing: TaskRow['routing']): TaskRow {
    return {
      id, workspaceId: 'ws-1', title: `任务 ${id}`, description: '', status: 'in_progress',
      sourceSessionId: null, sourceMessageId: null, creatorUserId: 'u', executionSessionId: sessionId,
      assigneeAgentId: null, targetTeamId: null, targetSessionId: null, recurrenceParentId: null,
      recurrenceChainRoot: null, priority: 0, scheduledAt: null, recurrenceRule: null, deadlineAt: null,
      queuePosition: null, runtimeInstanceId: null, estimatedTokens: null, actualTokens: null,
      toolCallsUsed: 0, errorMessage: null, sourceNodeId: null, createdAt: 1, updatedAt: 1,
      startedAt: null, completedAt: null, currentRunId: null, submittedAt: null, acceptedAt: null,
      delegationRole: null, autoAccept: false, groupId: null, pinnedAt: null, archivedAt: null,
      routing, delegationId: null, origin: 'user', parentTaskId: null,
    };
  }

  function setupTaskSession(task: TaskRow): void {
    useWorkspaceStore.setState({ workspaces: [mkWs('ws-1')], activeWorkspaceId: 'ws-1', closedIds: [] });
    useSessionStore.setState({ sessions: [mkSession(task.executionSessionId!)], activeSessionId: task.executionSessionId! });
    // 分流数据源 2026-11-19 改为按 executionSessionId 精确直查（archived:'all'——
    // 循环实例验收即归档，看板 store 不含归档行，不能作依赖）
    mockApi.task.list.mockReset().mockResolvedValue([task]);
    useHubStore.setState({ status: null });
  }

  it('本机任务（routing local）→ 形态①原样：MessageList + 完整输入框（含悬浮卡片与工具），不走过渡分支', async () => {
    setupTaskSession(mkExecTask('T-901', 'sess-local-1', { mode: 'local' }));
    render(ui());
    // MessageList 从首帧就在：同步断言落在关联反查（task.list 在途）窗口内——
    // 反查未返回时列表照常渲染、只压住「未绑定」提示（评审修复 N-5）。
    // 排在 waitFor 之后断言时反查已落定，对 pending 窗口没有牙
    expect(screen.getByTestId('message-list-stub')).toBeInTheDocument();
    // 形态判定落地：MentionInput（完整输入框）在 = 与普通会话同构
    await waitFor(() => {
      expect(screen.getByTestId('mention-input-stub')).toBeInTheDocument();
    });
    // 本机执行不走「未绑定」过渡提示（判定键是 remote 投影，不是路由）
    expect(screen.queryByTestId('remote-session-unbound')).not.toBeInTheDocument();
    // 本机执行 → 验收卡排除（裁决归看板）
    expect(screen.getByTestId('human-request-stub').getAttribute('data-exclude')).toBe('acceptance');
    // 分流判定需要本节点 id → hub status 兜底拉取被触发；任务行按会话精确直查（含归档）
    expect(mockApi.hub.getStatus).toHaveBeenCalled();
    expect(mockApi.task.list).toHaveBeenCalledWith(
      expect.objectContaining({ executionSessionId: 'sess-local-1', archived: 'all', origin: ['user', 'peer_draft'] }),
    );
  });

  it('远端绑定会话（remote 投影在场）→ MessageList + 输入框；验收卡不排除（发起方在会话里裁决）', async () => {
    mockApi.hub.getStatus.mockResolvedValueOnce({ configured: true, state: 'online', hubUrl: 'http://x', nodeName: '本机', nodeId: 'node-self', lastError: null, lastErrorCode: null });
    const session = {
      ...mkSession('sess-remote-1'),
      delegationRole: 'out',
      taskId: 'T-902',
      readOnly: false,
      remote: {
        origin: 'delegation', groupId: 'g', nodeId: 'node-b', nodeName: '办公机',
        workspaceName: 'peer-ws', state: 'live', agents: [],
      },
    } as unknown as SessionSummary;
    useWorkspaceStore.setState({ workspaces: [mkWs('ws-1')], activeWorkspaceId: 'ws-1', closedIds: [] });
    useSessionStore.setState({ sessions: [session], activeSessionId: 'sess-remote-1' });
    mockApi.task.list.mockReset().mockResolvedValue(
      [mkExecTask('T-902', 'sess-remote-1', { mode: 'node', groupId: 'g', targetNodeId: 'node-b' })],
    );
    useHubStore.setState({ status: null });
    render(ui());
    await waitFor(() => {
      expect(screen.getByTestId('message-list-stub')).toBeInTheDocument();
    });
    // 远端会话与普通会话同构：完整输入框挂载；验收卡不排除
    expect(screen.getByTestId('mention-input-stub')).toBeInTheDocument();
    expect(screen.getByTestId('human-request-stub').getAttribute('data-exclude')).toBe('');
    // 未绑定过渡提示不在场
    expect(screen.queryByTestId('remote-session-unbound')).not.toBeInTheDocument();
  });

  it('远端路由但未绑定（remote 为 null）→ 居中过渡提示（绑定由 remote 投影决定，不再看路由）', async () => {
    mockApi.hub.getStatus.mockResolvedValueOnce({ configured: true, state: 'online', hubUrl: 'http://x', nodeName: '本机', nodeId: 'node-self', lastError: null, lastErrorCode: null });
    setupTaskSession(mkExecTask('T-902', 'sess-remote-1', { mode: 'node', groupId: 'g', targetNodeId: 'node-b' }));
    render(ui());
    await waitFor(() => {
      expect(screen.getByTestId('remote-session-unbound')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('message-list-stub')).not.toBeInTheDocument();
    // 输入框照常挂载（trackingReadOnly 只读占位）；验收卡不排除
    expect(screen.getByTestId('mention-input-stub')).toBeInTheDocument();
    expect(screen.getByTestId('human-request-stub').getAttribute('data-exclude')).toBe('');
  });

  it('指定会话模式（执行会话 kind=chat）+ 本机任务 → 验收卡仍排除（判定看任务不看会话 kind）', async () => {
    const task = mkExecTask('T-904', 'sess-chat-1', { mode: 'local' });
    useWorkspaceStore.setState({ workspaces: [mkWs('ws-1')], activeWorkspaceId: 'ws-1', closedIds: [] });
    useSessionStore.setState({
      sessions: [{ ...mkSession('sess-chat-1'), kind: 'chat' } as unknown as SessionSummary],
      activeSessionId: 'sess-chat-1',
    });
    mockApi.task.list.mockReset().mockResolvedValue([task]);
    useHubStore.setState({ status: null });
    render(ui());
    await waitFor(() => {
      expect(mockApi.task.list).toHaveBeenCalled();
    });
    // 本机执行的 acceptance 被排除（面板挂载但 excludeKinds 生效——判定看任务不看会话 kind）
    expect(screen.getByTestId('human-request-stub').getAttribute('data-exclude')).toBe('acceptance');
    // 输入面仍是完整输入框
    expect(screen.getByTestId('mention-input-stub')).toBeInTheDocument();
  });

  it('本机任务待验收 → 轻提示入口显示，点击直达看板选中任务（D1-C/D4-B）', async () => {
    const task = mkExecTask('T-905', 'sess-acc-1', { mode: 'local' });
    useWorkspaceStore.setState({ workspaces: [mkWs('ws-1')], activeWorkspaceId: 'ws-1', closedIds: [] });
    useSessionStore.setState({
      sessions: [{ ...mkSession('sess-acc-1') } as unknown as SessionSummary],
      activeSessionId: 'sess-acc-1',
    });
    mockApi.task.list.mockReset().mockResolvedValue([task]);
    useHubStore.setState({ status: null });
    useHumanStore.setState({
      pendingBySession: new Map([
        ['sess-acc-1', [{ id: 'r1', kind: 'acceptance', status: 'pending' } as never]],
      ]),
    });
    render(ui());
    const notice = await screen.findByTestId('local-acceptance-notice');
    fireEvent.click(within(notice).getByRole('button', { name: /前往看板裁决/ }));
    expect(useUiStore.getState().activeView).toBe('tasks');
    expect(useTaskStore.getState().selectedTaskId).toBe('T-905');
  });

  // 派发链摘出任务看板 P3（Ruling P3-R2）：关联任务查询按执行会话取最旧一行、不看来源——
  // 派发链的执行会话就是本会话，会把派发 id 送进详情抽屉（删只读分支的前提被证伪）
  it('指定会话里早于看板任务的派发链不会被当作关联任务', async () => {
    const task = mkExecTask('T-907', 'sess-acc-2', { mode: 'local' });
    const chain = {
      ...mkExecTask('T-900', 'sess-acc-2', { mode: 'local' }),
      origin: 'dispatch' as const,
      status: 'in_progress' as const,
    };
    useWorkspaceStore.setState({ workspaces: [mkWs('ws-1')], activeWorkspaceId: 'ws-1', closedIds: [] });
    useSessionStore.setState({
      sessions: [{ ...mkSession('sess-acc-2') } as unknown as SessionSummary],
      activeSessionId: 'sess-acc-2',
    });
    // 服务端语义仿真：带来源过滤只回非派发行；不带则最旧的一行（派发链）在前——区分得了过滤前 / 后
    mockApi.task.list.mockReset().mockImplementation(async (opts?: { origin?: string[] }) =>
      opts?.origin?.includes('user') ? [task] : [chain, task],
    );
    useHubStore.setState({ status: null });
    useHumanStore.setState({
      pendingBySession: new Map([
        ['sess-acc-2', [{ id: 'r2', kind: 'acceptance', status: 'pending' } as never]],
      ]),
    });
    render(ui());
    const notice = await screen.findByTestId('local-acceptance-notice');
    expect(mockApi.task.list).toHaveBeenCalledWith(
      expect.objectContaining({ executionSessionId: 'sess-acc-2', archived: 'all', origin: ['user', 'peer_draft'] }),
    );
    fireEvent.click(within(notice).getByRole('button', { name: /前往看板裁决/ }));
    expect(useTaskStore.getState().selectedTaskId).toBe('T-907');
  });

  it('调度落本机（group targetNodeId == 本节点）→ 形态①原样', async () => {
    mockApi.hub.getStatus.mockResolvedValueOnce({ configured: true, state: 'online', hubUrl: 'http://x', nodeName: '本机', nodeId: 'node-self', lastError: null, lastErrorCode: null });
    setupTaskSession(mkExecTask('T-903', 'sess-self-1', { mode: 'group', groupId: 'g', targetNodeId: 'node-self' }));
    render(ui());
    // MessageList 从首帧就在：同步断言落在关联反查窗口内（评审修复 N-5——
    // 排在 waitFor 之后对 pending 窗口没有牙）
    expect(screen.getByTestId('message-list-stub')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('mention-input-stub')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('remote-session-unbound')).not.toBeInTheDocument();
  });
});

// ── 会话头部模型芯片（spec 2026-12-15-member-session-model-override §9.3）─────────
// 只在 kind === 'chat' 且非只读的会话渲染；位置在对象胶囊右侧。芯片本体（三态、浮层、同步弹窗）
// 由 SessionModelChip.test.tsx 覆盖，这里锁「在哪儿渲染、什么情况下不渲染」。
describe('MiddlePanel 会话头部模型芯片（spec 2026-12-15 §9.3；2026-12-24 起本地任务执行会话同样渲染）', () => {
  function seedModelSession(extra: Partial<SessionSummary> = {}): void {
    seedImWorkspace();
    useSessionStore.setState({
      sessions: [
        {
          id: 'sess-model',
          workspaceId: 'w1',
          title: '会话',
          titleAuto: false,
          kind: 'chat',
          lastMessageAt: 1700000000000,
          pinnedAt: null,
          groupId: null,
          groupName: null,
          sessionType: 'quick',
          teamId: null,
          teamName: null,
          delegationRole: null,
          readOnly: false,
          taskId: null,
          members: [
            {
              instanceId: 'inst-1',
              agentName: '通用助手',
              iconEmoji: '🤖',
              lastRunning: true,
              isLeader: true,
              configuredModel: { providerId: 'p-glm', modelName: 'glm-4.7' },
              sessionModel: null,
            },
          ],
          ...extra,
        },
      ],
      activeSessionId: 'sess-model',
      members: [],
    });
  }

  it('普通会话（kind=chat、非只读）→ 对象胶囊右侧渲染模型芯片（显示主智能体的配置模型）', () => {
    seedModelSession();
    render(ui());
    const chip = screen.getByTestId('session-model-chip');
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('glm-4.7');
    const capsule = screen.getByTestId('session-target-capsule');
    // 芯片在对象胶囊之后（DOM 序 = 视觉上的左右）
    expect(capsule.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 在弹性空隙与右侧工具区之前
    expect(chip.compareDocumentPosition(screen.getByTestId('right-dock-stub')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('委派跟踪的只读任务执行会话（readOnly）→ 不渲染芯片；未绑定时渲染过渡提示', async () => {
    seedModelSession({ kind: 'task_execution', delegationRole: 'out', readOnly: true, taskId: 'T-1' });
    render(ui());
    expect(screen.queryByTestId('session-model-chip')).not.toBeInTheDocument();
    // 未绑定的 out 会话（remote 投影缺）走过渡分支——关联反查落定后渲染（评审小项 ⑦）
    expect(await screen.findByTestId('remote-session-unbound')).toBeInTheDocument();
  });

  it('远端绑定会话 → 状态胶囊与只读模型芯片渲染（readOnly 为假，芯片闸放行；芯片本体由组件测试覆盖）', () => {
    seedModelSession({
      kind: 'task_execution',
      delegationRole: 'out',
      readOnly: false,
      taskId: 'T-1',
      members: [],
      remote: {
        origin: 'delegation',
        groupId: 'g-1',
        nodeId: 'node-abcd1234',
        nodeName: '办公机',
        workspaceName: '投标项目部',
        state: 'live',
        agents: [{ slug: 'lead', name: '主理人', isLeader: true, modelName: 'gpt-5.2' }],
      },
    } as Partial<SessionSummary>);
    render(ui());
    expect(screen.getByTestId('remote-session-pill-stub')).toBeInTheDocument();
    // 对端只读芯片：文案 = remote.agents 里 isLeader 的 modelName
    expect(screen.getByTestId('session-model-chip')).toBeInTheDocument();
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('gpt-5.2');
    expect(screen.queryByTestId('session-model-chip-main')).not.toBeInTheDocument();
  });

  it('本地任务执行会话（挂团、非只读）→ 渲染芯片；标题旁团队标签由可点开的对象胶囊承载（点击开成员浮层）', () => {
    seedModelSession({
      kind: 'task_execution',
      sessionType: null,
      teamId: 'team-sea',
      teamName: '山海小队',
      taskId: 'T-077',
      delegationRole: null,
      readOnly: false,
    });
    render(ui());
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('glm-4.7');
    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveTextContent('山海小队');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    // 不再有独立的静态团队徽标重复渲染
    expect(screen.getAllByText('山海小队')).toHaveLength(1);
    // 点击胶囊 → 打开成员浮层
    fireEvent.click(capsule);
    expect(screen.getByTestId('members-backdrop')).toBeInTheDocument();
  });

  it('本地单智能体任务执行会话（无团、非只读）→ 渲染芯片与对象胶囊（主智能体名）', () => {
    seedModelSession({
      kind: 'task_execution',
      sessionType: null,
      taskId: 'T-078',
      delegationRole: null,
      readOnly: false,
    });
    render(ui());
    expect(screen.getByTestId('session-model-chip')).toBeInTheDocument();
    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveTextContent('通用助手');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
  });

  it('只读会话（委派跟踪，readOnly=true）→ 不渲染芯片', () => {
    seedModelSession({ delegationRole: 'out', readOnly: true, taskId: 'T-2' });
    render(ui());
    expect(screen.queryByTestId('session-model-chip')).not.toBeInTheDocument();
    expect(screen.getByText('会话')).toBeInTheDocument();
  });

  it('普通会话没有任何成员 → 不渲染芯片（没有可切换的对象）', () => {
    seedModelSession({ members: [] });
    render(ui());
    expect(screen.queryByTestId('session-model-chip')).not.toBeInTheDocument();
  });
});
