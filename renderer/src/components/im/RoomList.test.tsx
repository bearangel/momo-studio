// renderer/src/components/im/RoomList.test.tsx
//
// v2.2 bug 修复：会话列表项不再渲染成员身份图标（用户要求移除「各种图标」——
// 成员 emoji / Crown / Bot 兜底 / +N 溢出计数全部下线；成员身份信息在会话面板
// 成员区查看）。悬停操作按钮（重命名/解散）保留。
// 入口已迁 SessionSidebarHeader（双常驻按钮）：列表不再渲染「+ 新建会话」。
//
// 2026-10-22 Task 7（spec §4，预览 A 批准定值）：列表项重新引入「类型图标」
// （Zap/Users/ListTodo——语义与会话双类型绑定，非成员身份）；新增分桶渲染
// （置顶区 → 分组 → 未分组）、组头折叠、色板面板、置顶/移动工具条。既有
// 「无成员图标」断言语义不变——类型图标恰好每行一枚成为新的锁定面。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import type {
  SessionAttention,
  SessionGroupRow,
  SessionMemberInfo,
  SessionSummary,
  Team,
  WorkspaceAgentMember,
} from '../../ipc/types';

import { useUiStore } from '../../stores/ui.store';
import { useAgentStore } from '../../stores/agent.store';

// react-colorful 桩：取色器交互面收敛为一个可驱动按钮（onChange 注入预览色）
vi.mock('react-colorful', () => ({
  HexColorPicker: ({ onChange }: { onChange: (hex: string) => void }) => (
    <button type="button" data-testid="hex-color-picker" onClick={() => onChange('#abcdef')}>
      picker
    </button>
  ),
}));

// 建会弹窗轻桩（分组菜单建会入口测试）：只锁「打开/继续/关闭」编排，弹窗内部交互由各自测试文件覆盖
vi.mock('./DefaultAgentPickerDialog', () => ({
  DefaultAgentPickerDialog: ({ onContinue, onClose }: { onContinue: () => void; onClose: () => void }) => (
    <div role="dialog" aria-label="选择默认 agent">
      <button type="button" onClick={onContinue}>
        继续建会
      </button>
      <button type="button" onClick={onClose}>
        取消
      </button>
    </div>
  ),
}));

// vi.hoisted：mock store 状态在 vi.mock 工厂注册前完成初始化
const { sessionState, workspaceState, humanState, taskState } = vi.hoisted(() => ({
  sessionState: {
    sessions: [] as SessionSummary[],
    activeSessionId: null as string | null,
    selectSession: vi.fn(),
    loadSessions: vi.fn(),
    refreshSessionList: vi.fn(),
    loading: false,
    error: null as string | null,
    createQuickSession: vi.fn(),
    cloneSessionWithSameMembers: vi.fn(),
    setPendingCreateGroupId: vi.fn(),
    revealSessionId: null as string | null,
    setRevealSessionId: vi.fn(),
    // D10（2026-11-19）：执行中流集 + 本地已读位（列表脉冲点/未读点数据源）
    streamingSessions: new Set<string>() as ReadonlySet<string>,
    readSeqMap: {} as Record<string, number>,
  },
  taskState: {
    tasks: [] as Array<{ executionSessionId: string | null; status: string }>,
  },
  workspaceState: {
    activeWorkspaceId: 'ws-1',
    getActive: () => ({ id: 'ws-1', defaultAgentInstanceId: 'inst-default' }),
  },
  humanState: {
    attentionBySession: {} as Record<string, SessionAttention>,
    refreshAttention: vi.fn(),
    initSubscriptions: vi.fn(),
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
vi.mock('../../stores/workspace.store', () => ({
  useWorkspaceStore: (selector: (s: typeof workspaceState) => unknown) => selector(workspaceState),
}));
vi.mock('../../stores/human.store', () => ({
  useHumanStore: (selector: (s: typeof humanState) => unknown) => selector(humanState),
}));

import { RoomList } from './RoomList';

/** 构造会话成员（默认非 leader） */
function makeMember(overrides: Partial<SessionMemberInfo>): SessionMemberInfo {
  return {
    instanceId: 'inst-1',
    agentName: 'Agent',
    iconEmoji: '🤖',
    lastRunning: true,
    isLeader: false,
    ...overrides,
  };
}

/** 构造会话列表项 */
function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    workspaceId: 'ws-1',
    title: '会话',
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
    ...overrides,
  };
}

/** 构造分组行 */
function makeGroup(overrides: Partial<SessionGroupRow> & { id: string }): SessionGroupRow {
  return {
    workspaceId: 'ws-1',
    name: '分组',
    position: 1024,
    color: '#5E6AD2',
    createdAt: 0,
    ...overrides,
  };
}

/** 便捷读取当前 window.api 桩（ipc client 是 Proxy 直读 window.api） */
function apiSession(): {
  rename: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  setPinned: ReturnType<typeof vi.fn>;
  moveToGroup: ReturnType<typeof vi.fn>;
} {
  return (window as unknown as { api: { session: never } }).api.session;
}

function apiGroup(): {
  list: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  rename: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  setColor: ReturnType<typeof vi.fn>;
} {
  return (window as unknown as { api: { sessionGroup: never } }).api.sessionGroup;
}

function resetState(): void {
  sessionState.sessions = [];
  sessionState.activeSessionId = null;
  sessionState.selectSession = vi.fn().mockResolvedValue(undefined);
  sessionState.loadSessions = vi.fn().mockResolvedValue(undefined);
  sessionState.refreshSessionList = vi.fn();
  sessionState.loading = false;
  sessionState.error = null;
  sessionState.createQuickSession = vi.fn().mockResolvedValue(true);
  sessionState.cloneSessionWithSameMembers = vi.fn().mockResolvedValue(true);
  sessionState.setPendingCreateGroupId = vi.fn();
  sessionState.revealSessionId = null;
  sessionState.setRevealSessionId = vi.fn();
  // 「切换 workspace」用例会改写 activeWorkspaceId 且模块级状态跨用例存活——
  // 显式复位防泄漏到后续 describe（曾致折叠键/建组参数落到 ws-2）
  workspaceState.activeWorkspaceId = 'ws-1';
  workspaceState.getActive = () => ({ id: 'ws-1', defaultAgentInstanceId: 'inst-default' });
  humanState.attentionBySession = {};
  humanState.refreshAttention = vi.fn().mockResolvedValue(undefined);
  humanState.initSubscriptions = vi.fn();
}

beforeEach(() => {
  resetState();
  useUiStore.getState().closeSessionLauncher();
  // RoomList 的重命名/解散/置顶/归组/分组 CRUD 走 ipc（本文件既有用例不触发
  // sessionGroup 写面，防误炸兜底注入）。合并进 jsdom 现有 window（整体替换
  // 会丢 document 导致 react-dom 崩溃）。
  Object.assign(window, {
    api: {
      session: {
        rename: vi.fn(),
        delete: vi.fn(),
        setPinned: vi.fn().mockResolvedValue(undefined),
        moveToGroup: vi.fn().mockResolvedValue(undefined),
      },
      sessionGroup: {
        list: vi.fn().mockResolvedValue([]),
        create: vi.fn().mockResolvedValue(makeGroup({ id: 'g-new' })),
        rename: vi.fn().mockResolvedValue(undefined),
        delete: vi.fn().mockResolvedValue(undefined),
        setColor: vi.fn().mockResolvedValue(undefined),
      },
      // hub 快照桩（任务 12：列表层「执行中」脉冲对远端会话按对端在线判定）。
      // 缺省离线——远端行不显示脉冲，本机行不受影响（判定只对远端行生效）
      hub: {
        getStatus: vi.fn().mockResolvedValue({
          configured: true, state: 'disconnected', hubUrl: null, nodeName: '主节点',
          nodeId: 'n0', lastError: null, lastErrorCode: null, hubProtoVer: null,
        }),
        getNodes: vi.fn().mockResolvedValue([]),
        onStateChanged: vi.fn().mockReturnValue(() => {}),
        onNodePresence: vi.fn().mockReturnValue(() => {}),
      },
    },
  });
  // 折叠持久化键按 workspace 隔离——测试间互不串扰
  localStorage.removeItem('momo.sessionGroups.collapsed.ws-1');
  localStorage.removeItem('momo.sessionGroups.collapsed.ws-2');
});

describe('RoomList — 列表项不渲染图标（v2.2 移除）', () => {
  it('单成员会话不渲染成员 emoji', () => {
    sessionState.sessions = [
      makeSession({
        id: 's1',
        title: '快速会话',
        members: [makeMember({ instanceId: 'i1', iconEmoji: '🦊', isLeader: true })],
      }),
    ];
    render(<RoomList />);
    expect(screen.queryByText('🦊')).not.toBeInTheDocument();
    expect(screen.getByText('快速会话')).toBeInTheDocument();
  });

  it('多成员会话不渲染成员 icon 组（无 Crown svg / 无 +N 溢出计数 / 无 emoji；类型图标恰好一枚）', () => {
    sessionState.sessions = [
      makeSession({
        id: 's1',
        title: '协作会话',
        members: [
          makeMember({ instanceId: 'i1', agentName: '普通成员', iconEmoji: '🤖' }),
          makeMember({ instanceId: 'i2', agentName: '队长', iconEmoji: '🦊', isLeader: true }),
          makeMember({ instanceId: 'i3', agentName: '队员', iconEmoji: '🐳' }),
          makeMember({ instanceId: 'i4', agentName: '队员2', iconEmoji: '🐲' }),
        ],
      }),
    ];
    render(<RoomList />);
    const rowButton = screen.getByRole('button', { name: /协作会话/ });
    // Task 7：行内恰好一枚 svg = 类型图标（协作会话）；成员身份 icon 组（Crown/
    // Bot 兜底/+N 溢出）仍为零——「无成员图标」语义不变，锁定面收紧为计数断言
    expect(rowButton.querySelectorAll('svg')).toHaveLength(1);
    expect(screen.getByLabelText('协作会话')).toBeInTheDocument();
    expect(screen.queryByText('🦊')).not.toBeInTheDocument();
    expect(screen.queryByText('🤖')).not.toBeInTheDocument();
    expect(screen.queryByText('🐳')).not.toBeInTheDocument();
    expect(screen.queryByText('+1')).not.toBeInTheDocument();
    expect(screen.queryByTitle('队长（leader）')).not.toBeInTheDocument();
  });

  it('成员全失效（空数组）不渲染兜底会话图标', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '只读会话', members: [] })];
    render(<RoomList />);
    expect(screen.queryByLabelText('会话图标')).not.toBeInTheDocument();
    expect(screen.getByText('只读会话')).toBeInTheDocument();
  });

  it('右键菜单承载操作（原 hover 工具条已移除）', () => {
    sessionState.sessions = [
      makeSession({ id: 's1', title: '会话A', members: [makeMember({ instanceId: 'i1' })] }),
    ];
    render(<RoomList />);
    expect(screen.queryByLabelText('重命名')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('解散')).not.toBeInTheDocument();
    fireEvent.contextMenu(screen.getByRole('button', { name: /会话A/ }));
    expect(screen.getByText('置顶')).toBeInTheDocument();
    expect(screen.getByText('移入分组…')).toBeInTheDocument();
    expect(screen.getByText('重命名')).toBeInTheDocument();
    expect(screen.getByText('解散会话')).toBeInTheDocument();
  });

  it('点击列表项 → selectSession(会话 id)', () => {
    sessionState.sessions = [
      makeSession({
        id: 's1',
        title: '目标会话',
        members: [makeMember({ instanceId: 'i1', iconEmoji: '🦊' })],
      }),
    ];
    render(<RoomList />);
    fireEvent.click(screen.getByText('目标会话'));
    expect(sessionState.selectSession).toHaveBeenCalledWith('s1');
  });
});

describe('RoomList — 解散会话确认（D10：原生 confirm → ConfirmDialog）', () => {
  // 文案如实（设计 docs/specs/2026-12-19-workspace-delete-teardown-design.md §5.7）：解散
  // 会话会真正删除该会话的全部消息与事件——确认框必须把这一半说出来；旧文案「所有成员
  // 将被移除」只描述了删会话行，低估了破坏性，不许回来。批量解散的同款断言见
  // 「批量右键菜单与批量解散」的「批量解散 → ConfirmDialog」用例。
  it('点「解散」→ 弹「解散会话」ConfirmDialog（文案如实：全部消息将被删除、不可恢复），未确认不调 delete', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    render(<RoomList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /会话A/ }));
    fireEvent.click(screen.getByText('解散会话'));

    const dialog = screen.getByRole('dialog', { name: '解散会话' });
    const message = within(dialog).getByText(/确定解散会话「会话A」/);
    expect(message).toBeInTheDocument();
    expect(within(dialog).getByText(/全部消息将被删除/)).toBeInTheDocument();
    expect(within(dialog).getByText(/它的全部消息将被删除，不可恢复/)).toBeInTheDocument();
    // 逐字：两行文案（\n 由 ConfirmDialog 的 whitespace-pre-line 渲染成换行）
    expect(message).toHaveTextContent(
      /^确定解散会话「会话A」？\s*它的全部消息将被删除，不可恢复。$/,
    );
    expect(within(dialog).queryByText(/所有成员将被移除/)).not.toBeInTheDocument();
    expect((window as unknown as { api: { session: { delete: ReturnType<typeof vi.fn> } } }).api.session.delete).not.toHaveBeenCalled();
  });

  it('确认「解散」→ 调 ipc.session.delete + 刷新列表', async () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    const del = (window as unknown as { api: { session: { delete: ReturnType<typeof vi.fn> } } }).api.session.delete;
    del.mockResolvedValue(undefined);
    render(<RoomList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /会话A/ }));
    fireEvent.click(screen.getByText('解散会话'));

    fireEvent.click(within(screen.getByRole('dialog', { name: '解散会话' })).getByRole('button', { name: '解散' }));

    await waitFor(() => expect(del).toHaveBeenCalledWith('s1'));
    expect(sessionState.refreshSessionList).toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '解散会话' })).not.toBeInTheDocument(),
    );
  });

  it('点「取消」→ 不调 delete 且对话框关闭', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    const del = (window as unknown as { api: { session: { delete: ReturnType<typeof vi.fn> } } }).api.session.delete;
    render(<RoomList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /会话A/ }));
    fireEvent.click(screen.getByText('解散会话'));

    fireEvent.click(within(screen.getByRole('dialog', { name: '解散会话' })).getByRole('button', { name: '取消' }));

    expect(del).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '解散会话' })).not.toBeInTheDocument();
  });

  it('确认后 delete 失败 → alert 错误（错误路径回归锁）', async () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    const del = (window as unknown as { api: { session: { delete: ReturnType<typeof vi.fn> } } }).api.session.delete;
    del.mockRejectedValue(new Error('会话不存在'));
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    render(<RoomList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /会话A/ }));
    fireEvent.click(screen.getByText('解散会话'));

    fireEvent.click(within(screen.getByRole('dialog', { name: '解散会话' })).getByRole('button', { name: '解散' }));

    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('解散失败：会话不存在'));
    alertSpy.mockRestore();
  });
});

describe('RoomList — 入口迁移与空态', () => {
  it('不再渲染「+ 新建会话」入口（已迁 SessionSidebarHeader 双按钮）', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    render(<RoomList />);
    expect(screen.queryByText('+ 新建会话')).not.toBeInTheDocument();
  });

  it('空会话列表引导使用上方入口按钮', () => {
    render(<RoomList />);
    // 空态接 EmptyState 后用按钮名称（非 emoji）描述引导路径
    expect(screen.getByText(/暂无会话/)).toBeInTheDocument();
    expect(screen.getByText(/快速会话/)).toBeInTheDocument();
    expect(screen.getByText(/协作会话/)).toBeInTheDocument();
  });
});

describe('RoomList — 标题搜索过滤', () => {
  it('输入关键词 → 仅渲染标题命中的会话', () => {
    sessionState.sessions = [
      makeSession({ id: 's1', title: '需求分析' }),
      makeSession({ id: 's2', title: '日常闲聊' }),
    ];
    render(<RoomList />);
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: '需求' } });
    expect(screen.getByText('需求分析')).toBeInTheDocument();
    expect(screen.queryByText('日常闲聊')).not.toBeInTheDocument();
  });

  it('大小写不敏感', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: 'Release Notes' })];
    render(<RoomList />);
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: 'release' } });
    expect(screen.getByText('Release Notes')).toBeInTheDocument();
  });

  it('无命中 → 「无匹配会话」空态（区别于「暂无会话」）', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    render(<RoomList />);
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: 'zzz' } });
    expect(screen.getByText('无匹配会话')).toBeInTheDocument();
    expect(screen.queryByText('会话A')).not.toBeInTheDocument();
  });

  it('点击清除按钮 → 恢复全量列表', () => {
    sessionState.sessions = [
      makeSession({ id: 's1', title: '会话A' }),
      makeSession({ id: 's2', title: '会话B' }),
    ];
    render(<RoomList />);
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: 'A' } });
    expect(screen.queryByText('会话B')).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('清除搜索'));
    expect(screen.getByText('会话A')).toBeInTheDocument();
    expect(screen.getByText('会话B')).toBeInTheDocument();
  });

  it('过滤态下列表项点击 / 悬停操作不受影响', () => {
    sessionState.sessions = [
      makeSession({ id: 's1', title: '目标会话', members: [makeMember({ instanceId: 'i1' })] }),
    ];
    render(<RoomList />);
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: '目标' } });
    fireEvent.click(screen.getByText('目标会话'));
    expect(sessionState.selectSession).toHaveBeenCalledWith('s1');
    fireEvent.contextMenu(screen.getByRole('button', { name: /目标会话/ }));
    expect(screen.getByText('重命名')).toBeInTheDocument();
    expect(screen.getByText('解散会话')).toBeInTheDocument();
  });

  it('切换 workspace 时清空过滤（spec §6）', () => {
    sessionState.sessions = [
      makeSession({ id: 's1', title: '会话A' }),
      makeSession({ id: 's2', title: '会话B' }),
    ];
    const { rerender } = render(<RoomList />);
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: 'A' } });
    expect(screen.queryByText('会话B')).not.toBeInTheDocument();
    // 模拟切 workspace：mock store 状态变更 + rerender 触发 selector 重读
    workspaceState.activeWorkspaceId = 'ws-2';
    rerender(<RoomList />);
    expect(screen.getByText('会话A')).toBeInTheDocument();
    expect(screen.getByText('会话B')).toBeInTheDocument();
  });

  it('支持跳词（订单联调）与无序多词（联调 订单），非空按相关度排、空搜索维持原序', () => {
    sessionState.sessions = [
      makeSession({ id: 's1', title: '采购订单接口前后端联调排查' }),
      makeSession({ id: 's2', title: '日常闲聊' }),
      makeSession({ id: 's3', title: '订单联调' }),
    ];
    render(<RoomList />);
    const input = screen.getByLabelText('搜索会话');

    // 跳词：精准命中「订单联调」排在跳词命中「采购订单接口前后端联调排查」之前
    fireEvent.change(input, { target: { value: '订单联调' } });
    expect(screen.queryByText('日常闲聊')).not.toBeInTheDocument();
    const exactEl = screen.getByText('订单联调');
    const skipEl = screen.getByText('采购订单接口前后端联调排查');
    expect(exactEl.compareDocumentPosition(skipEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 无序多词：「联调 订单」两项均命中且更紧凑的「订单联调」仍居前
    fireEvent.change(input, { target: { value: '联调 订单' } });
    expect(screen.queryByText('日常闲聊')).not.toBeInTheDocument();
    expect(
      screen.getByText('订单联调').compareDocumentPosition(screen.getByText('采购订单接口前后端联调排查')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // 清空搜索 → 恢复 sessions 原序（s1 在 s3 前）
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByText('日常闲聊')).toBeInTheDocument();
    expect(
      screen.getByText('采购订单接口前后端联调排查').compareDocumentPosition(screen.getByText('订单联调')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe('RoomList — 分桶渲染与类型图标（spec 2026-10-22 §4，预览 A 定值）', () => {
  /** 分桶场景：置顶（属 g1）→ g1 两项 → 未分组一项 */
  function setupBuckets(): void {
    sessionState.sessions = [
      makeSession({ id: 'sp', title: '置顶会话', pinnedAt: 100, groupId: 'g1', groupName: '项目 A' }),
      makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' }),
      makeSession({ id: 'sb', title: '组内乙', groupId: 'g1', groupName: '项目 A' }),
      makeSession({ id: 'su', title: '未分组会话' }),
    ];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A' })]);
  }

  /** 文档序比较（组内行比组头多一层包裹 div，不能用兄弟下标） */
  function isBefore(a: Element, b: Element): boolean {
    return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  }

  function rowEl(title: string): Element {
    const btn = screen.getByRole('button', { name: new RegExp(title) });
    return btn.parentElement!;
  }

  it('分桶顺序：置顶区（无组头）→ 组头「项目 A (2)」→ 组内项 → 未分组项', async () => {
    setupBuckets();
    render(<RoomList />);
    const header = await screen.findByTestId('session-group-header');
    expect(within(header).getByText('项目 A')).toBeInTheDocument();
    expect(within(header).getByText('(2)')).toBeInTheDocument();

    expect(isBefore(rowEl('置顶会话'), header)).toBe(true);
    expect(isBefore(header, rowEl('组内甲'))).toBe(true);
    expect(isBefore(rowEl('组内甲'), rowEl('组内乙'))).toBe(true);
    expect(isBefore(rowEl('组内乙'), rowEl('未分组会话'))).toBe(true);
  });

  it('空分组也渲染组头（计数 0）', async () => {
    sessionState.sessions = [makeSession({ id: 'su', title: '未分组会话' })];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g0', name: '空组' })]);
    render(<RoomList />);
    const header = await screen.findByTestId('session-group-header');
    expect(within(header).getByText('空组')).toBeInTheDocument();
    expect(within(header).getByText('(0)')).toBeInTheDocument();
  });

  it('孤儿 groupId（组已删/不可见）回落未分组渲染（防御路径）', async () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '孤儿会话', groupId: 'gx', groupName: '幽灵组' })];
    apiGroup().list.mockResolvedValue([]);
    render(<RoomList />);
    await waitFor(() => expect(screen.getByText('孤儿会话')).toBeInTheDocument());
    expect(screen.queryByTestId('session-group-header')).not.toBeInTheDocument();
  });

  it('类型图标三态：quick→快速会话 / collab→协作会话 / task_execution→任务执行会话', () => {
    sessionState.sessions = [
      makeSession({ id: 's1', title: '甲', sessionType: 'quick' }),
      makeSession({ id: 's2', title: '乙', sessionType: 'collab' }),
      makeSession({ id: 's3', title: '丙', kind: 'task_execution' }),
    ];
    render(<RoomList />);
    expect(screen.getByLabelText('快速会话')).toBeInTheDocument();
    expect(screen.getByLabelText('协作会话')).toBeInTheDocument();
    expect(screen.getByLabelText('任务执行会话')).toBeInTheDocument();
  });

  it('sessionType NULL 兜底按成员数推断（多成员=协作，单成员=快速）', () => {
    sessionState.sessions = [
      makeSession({ id: 's1', title: '甲', members: [makeMember({ instanceId: 'i1' })] }),
      makeSession({
        id: 's2',
        title: '乙',
        members: [makeMember({ instanceId: 'i2' }), makeMember({ instanceId: 'i3' })],
      }),
    ];
    render(<RoomList />);
    expect(screen.getByLabelText('快速会话')).toBeInTheDocument();
    expect(screen.getByLabelText('协作会话')).toBeInTheDocument();
  });

  it('置顶行渲染 Pin 标记；有组时 title 注明所属组（组身份随行走）', () => {
    sessionState.sessions = [
      makeSession({ id: 'sp', title: '置顶会话', pinnedAt: 1, groupId: 'g1', groupName: '项目 A' }),
    ];
    render(<RoomList />);
    expect(screen.getByLabelText('已置顶')).toBeInTheDocument();
    expect(screen.getByTitle('已置顶（属于 项目 A）')).toBeInTheDocument();
  });

  it('置顶行渲染 6px 组色圆点 + 组名后缀（圆点色 = 组色 light 档）', async () => {
    sessionState.sessions = [
      makeSession({ id: 'sp', title: '置顶会话', pinnedAt: 1, groupId: 'g1', groupName: '项目 A' }),
    ];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A', color: '#5E6AD2' })]);
    render(<RoomList />);
    // 圆点依赖 groups 异步加载（组色查表）——等加载完成再断言
    const dot = await screen.findByTestId('group-dot');
    // jsdom 浅主题（theme.store resolved=light）：#5E6AD2 → rgb(94, 106, 210)
    expect(dot).toHaveStyle({ backgroundColor: 'rgb(94, 106, 210)' });
  });

  it('组头整行组色 tint 底色（rgba .13 浅主题）', async () => {
    setupBuckets();
    render(<RoomList />);
    const header = await screen.findByTestId('session-group-header');
    expect(header).toHaveStyle({ backgroundColor: 'rgba(94, 106, 210, 0.13)' });
  });
});

describe('RoomList — 组头折叠与持久化', () => {
  function setupBuckets(): void {
    sessionState.sessions = [
      makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' }),
      makeSession({ id: 'sb', title: '组内乙', groupId: 'g1', groupName: '项目 A' }),
    ];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A' })]);
  }

  it('点组头折叠：组内项消失、组头保留；折叠态写 localStorage', async () => {
    setupBuckets();
    render(<RoomList />);
    await screen.findByTestId('session-group-header');
    fireEvent.click(screen.getByTestId('session-group-header'));
    expect(screen.queryByText('组内甲')).not.toBeInTheDocument();
    expect(screen.queryByText('组内乙')).not.toBeInTheDocument();
    expect(screen.getByTestId('session-group-header')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('momo.sessionGroups.collapsed.ws-1')!)).toEqual(['g1']);
  });

  it('再点组头展开：组内项恢复', async () => {
    setupBuckets();
    render(<RoomList />);
    await screen.findByTestId('session-group-header');
    fireEvent.click(screen.getByTestId('session-group-header'));
    fireEvent.click(screen.getByTestId('session-group-header'));
    expect(screen.getByText('组内甲')).toBeInTheDocument();
    expect(screen.getByText('组内乙')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('momo.sessionGroups.collapsed.ws-1')!)).toEqual([]);
  });

  it('折叠态从 localStorage 恢复（挂载即折叠）', async () => {
    localStorage.setItem('momo.sessionGroups.collapsed.ws-1', JSON.stringify(['g1']));
    setupBuckets();
    render(<RoomList />);
    await screen.findByTestId('session-group-header');
    expect(screen.queryByText('组内甲')).not.toBeInTheDocument();
  });
});

describe('RoomList — 搜索拍平态（spec §4）', () => {
  it('非空搜索：无组头无置顶区结构，匹配行平铺；行保留类型图标 + 组色圆点 + 组名后缀', async () => {
    sessionState.sessions = [
      makeSession({ id: 'sp', title: '置顶会话', pinnedAt: 1, groupId: 'g1', groupName: '项目 A' }),
      makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' }),
      makeSession({ id: 'su', title: '未分组会话' }),
    ];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A' })]);
    render(<RoomList />);
    await screen.findByTestId('session-group-header');
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: '组内甲' } });

    expect(screen.queryByTestId('session-group-header')).not.toBeInTheDocument();
    expect(screen.getByText('组内甲')).toBeInTheDocument();
    expect(screen.queryByText('置顶会话')).not.toBeInTheDocument();
    // 拍平行保留组身份：圆点 + 组名后缀
    expect(screen.getByText('项目 A')).toBeInTheDocument();
    expect(document.querySelector('[data-testid="group-dot"]')).toBeInTheDocument();
  });

  it('搜索命中置顶行：保留 Pin 标记', () => {
    sessionState.sessions = [
      makeSession({ id: 'sp', title: '置顶会话', pinnedAt: 1 }),
    ];
    render(<RoomList />);
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: '置顶' } });
    expect(screen.getByText('置顶会话')).toBeInTheDocument();
    expect(screen.getByLabelText('已置顶')).toBeInTheDocument();
  });
});

describe('RoomList — 右键菜单操作（2026-10-22 改造）', () => {
  it('菜单「置顶」→ ipc.session.setPinned(id, true) + refreshSessionList', async () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    render(<RoomList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /会话A/ }));
    fireEvent.click(screen.getByText('置顶'));
    await waitFor(() => expect(apiSession().setPinned).toHaveBeenCalledWith('s1', true));
    expect(sessionState.refreshSessionList).toHaveBeenCalled();
  });

  it('已置顶会话菜单为「取消置顶」→ setPinned(id, false)', async () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A', pinnedAt: 5 })];
    render(<RoomList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /会话A/ }));
    fireEvent.click(screen.getByText('取消置顶'));
    await waitFor(() => expect(apiSession().setPinned).toHaveBeenCalledWith('s1', false));
  });

  it('菜单「移入分组…」→ 打开 MoveToGroupDialog', async () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    render(<RoomList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /会话A/ }));
    fireEvent.click(screen.getByText('移入分组…'));
    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: '移动「会话A」到分组' })).toBeInTheDocument(),
    );
  });

  it('菜单条目点击后菜单关闭（动作与关闭原子）', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    render(<RoomList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /会话A/ }));
    fireEvent.click(screen.getByText('重命名'));
    expect(screen.queryByText('解散会话')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: '重命名会话' })).toBeInTheDocument();
  });
});

describe('RoomList — 行卡片化与整体分组卡片（2026-10-22 改造定值）', () => {
  function setupBuckets(): void {
    sessionState.sessions = [
      makeSession({ id: 'sp', title: '置顶会话', pinnedAt: 100, groupId: 'g1', groupName: '项目 A' }),
      makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' }),
      makeSession({ id: 'su', title: '未分组会话' }),
    ];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A' })]);
  }

  it('会话行 36px 卡片：h-9 + rounded-md；无 hover 工具条', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    render(<RoomList />);
    const row = screen.getByRole('button', { name: /会话A/ });
    expect(row).toHaveClass('h-9', 'rounded-md');
  });

  it('展开分组：组头与组内行包在同一组色边框卡片（borderColor light α.45）', async () => {
    setupBuckets();
    render(<RoomList />);
    const card = await screen.findByTestId('session-group-card');
    expect(card).toHaveStyle({ borderColor: 'rgba(94, 106, 210, 0.45)' });
    expect(card).toContainElement(screen.getByTestId('session-group-header'));
    expect(card).toContainElement(screen.getByRole('button', { name: /组内甲/ }));
    // 置顶区/未分组行不在卡片内
    expect(card).not.toContainElement(screen.getByRole('button', { name: /置顶会话/ }));
    expect(card).not.toContainElement(screen.getByRole('button', { name: /未分组会话/ }));
  });

  it('折叠分组：无卡片边框（组头退化为独立 tint 条）', async () => {
    setupBuckets();
    render(<RoomList />);
    await screen.findByTestId('session-group-card');
    fireEvent.click(screen.getByTestId('session-group-header'));
    expect(screen.queryByTestId('session-group-card')).not.toBeInTheDocument();
    expect(screen.getByTestId('session-group-header')).toBeInTheDocument();
  });

  it('搜索拍平行同样支持右键菜单', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '目标会话' })];
    render(<RoomList />);
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: '目标' } });
    fireEvent.contextMenu(screen.getByRole('button', { name: /目标会话/ }));
    expect(screen.getByText('解散会话')).toBeInTheDocument();
  });
});

describe('RoomList — 分组 CRUD 与组色面板', () => {
  it('搜索框旁 FolderPlus → PromptDialog 新建分组 → sessionGroup.create + 组列表重拉渲染', async () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    apiGroup().list.mockResolvedValueOnce([]).mockResolvedValueOnce([makeGroup({ id: 'g1', name: '新组' })]);
    render(<RoomList />);
    fireEvent.click(screen.getByLabelText('新建分组'));
    const dialog = screen.getByRole('dialog', { name: '新建分组' });
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '新组' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确定' }));

    await waitFor(() => expect(apiGroup().create).toHaveBeenCalledWith('ws-1', '新组'));
    await waitFor(() => expect(screen.getByTestId('session-group-header')).toBeInTheDocument());
    expect(apiGroup().list).toHaveBeenCalledTimes(2);
  });

  it('新建分组失败 → alert 错误（错误路径）', async () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    apiGroup().create.mockRejectedValue(new Error('分组名不能为空'));
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    render(<RoomList />);
    fireEvent.click(screen.getByLabelText('新建分组'));
    const dialog = screen.getByRole('dialog', { name: '新建分组' });
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '新组' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确定' }));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('新建分组失败：分组名不能为空'));
    alertSpy.mockRestore();
  });

  it('组头「重命名分组」→ PromptDialog 预填旧名 → rename + 组与会话列表双刷新', async () => {
    sessionState.sessions = [makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' })];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A' })]);
    render(<RoomList />);
    await screen.findByTestId('session-group-header');
    fireEvent.contextMenu(screen.getByTestId('session-group-header'));
    fireEvent.click(screen.getByText('重命名分组'));
    const dialog = screen.getByRole('dialog', { name: '重命名分组' });
    expect((within(dialog).getByRole('textbox') as HTMLInputElement).value).toBe('项目 A');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '项目 B' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确定' }));

    await waitFor(() => expect(apiGroup().rename).toHaveBeenCalledWith('g1', '项目 B'));
    expect(sessionState.refreshSessionList).toHaveBeenCalled();
  });

  it('组头「删除分组」→ ConfirmDialog 文案明示会话回落 → delete + 双刷新', async () => {
    sessionState.sessions = [
      makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' }),
      makeSession({ id: 'sb', title: '组内乙', groupId: 'g1', groupName: '项目 A' }),
    ];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A' })]);
    render(<RoomList />);
    await screen.findByTestId('session-group-header');
    fireEvent.contextMenu(screen.getByTestId('session-group-header'));
    fireEvent.click(screen.getByText('删除分组'));
    const dialog = screen.getByRole('dialog', { name: '删除分组' });
    expect(within(dialog).getByText(/只删除分组，组内 2 个会话将回到未分组/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));

    await waitFor(() => expect(apiGroup().delete).toHaveBeenCalledWith('g1'));
    expect(sessionState.refreshSessionList).toHaveBeenCalled();
  });

  it('删除空分组文案 N=0', async () => {
    sessionState.sessions = [makeSession({ id: 'su', title: '未分组会话' })];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g0', name: '空组' })]);
    render(<RoomList />);
    await screen.findByTestId('session-group-header');
    fireEvent.contextMenu(screen.getByTestId('session-group-header'));
    fireEvent.click(screen.getByText('删除分组'));
    expect(screen.getByText(/只删除分组，组内 0 个会话将回到未分组/)).toBeInTheDocument();
  });

  it('设置组色 → 换色浮层（看板同款）：6 预设 swatch + 取色器 + 应用；当前色打勾', async () => {
    sessionState.sessions = [makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' })];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A', color: '#5E6AD2' })]);
    render(<RoomList />);
    await screen.findByTestId('session-group-header');
    fireEvent.contextMenu(screen.getByTestId('session-group-header'));
    fireEvent.click(screen.getByText('设置组色'));

    const popover = screen.getByTestId('session-color-popover');
    expect(within(popover).getAllByRole('button', { name: /设为#/ })).toHaveLength(6);
    expect(within(popover).getByTestId('hex-color-picker')).toBeInTheDocument();
    expect(within(popover).getByRole('button', { name: '应用' })).toBeInTheDocument();
    // 当前色 #5E6AD2 swatch 打勾
    expect(within(popover).getByRole('button', { name: '设为#5E6AD2' }).querySelector('svg')).toBeInTheDocument();
  });

  it('点预设 swatch → setColor + 浮层立即关闭（选色不消失回归锁）', async () => {
    sessionState.sessions = [makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' })];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A' })]);
    render(<RoomList />);
    await screen.findByTestId('session-group-header');
    fireEvent.contextMenu(screen.getByTestId('session-group-header'));
    fireEvent.click(screen.getByText('设置组色'));

    fireEvent.click(within(screen.getByTestId('session-color-popover')).getByRole('button', { name: '设为#23835C' }));
    await waitFor(() => expect(apiGroup().setColor).toHaveBeenCalledWith('g1', '#23835C'));
    expect(screen.queryByTestId('session-color-popover')).not.toBeInTheDocument();
  });

  it('自定义取色：取色器 onChange 只更预览（零 IPC）；「应用」才 setColor + 关闭', async () => {
    sessionState.sessions = [makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' })];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A', color: '#5E6AD2' })]);
    render(<RoomList />);
    await screen.findByTestId('session-group-header');
    fireEvent.contextMenu(screen.getByTestId('session-group-header'));
    fireEvent.click(screen.getByText('设置组色'));

    const popover = screen.getByTestId('session-color-popover');
    // 初始预览 = 当前组色
    expect(within(popover).getByText('#5e6ad2')).toBeInTheDocument();
    fireEvent.click(within(popover).getByTestId('hex-color-picker'));
    expect(apiGroup().setColor).not.toHaveBeenCalled();
    expect(within(popover).getByText('#abcdef')).toBeInTheDocument();

    fireEvent.click(within(popover).getByRole('button', { name: '应用' }));
    await waitFor(() => expect(apiGroup().setColor).toHaveBeenCalledWith('g1', '#abcdef'));
    expect(screen.queryByTestId('session-color-popover')).not.toBeInTheDocument();
  });

  it('浮层遮罩点击关闭（不落色）', async () => {
    sessionState.sessions = [makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' })];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A' })]);
    render(<RoomList />);
    await screen.findByTestId('session-group-header');
    fireEvent.contextMenu(screen.getByTestId('session-group-header'));
    fireEvent.click(screen.getByText('设置组色'));
    fireEvent.click(screen.getByTestId('color-popover-overlay'));
    expect(screen.queryByTestId('session-color-popover')).not.toBeInTheDocument();
    expect(apiGroup().setColor).not.toHaveBeenCalled();
  });

  it('sessionGroup.list 失败 → 降级为无分组平铺，列表照常渲染（错误路径）', async () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A', groupId: 'g1', groupName: '项目 A' })];
    apiGroup().list.mockRejectedValue(new Error('db locked'));
    render(<RoomList />);
    await waitFor(() => expect(screen.getByText('会话A')).toBeInTheDocument());
    expect(screen.queryByTestId('session-group-header')).not.toBeInTheDocument();
  });
});

describe('RoomList — 移动弹窗内联建组后组重拉（T7 审查修复）', () => {
  it('弹窗内联建组提交 → create + moveToGroup(新组 id) + 弹窗关闭后 sessionGroup.list 再次调用', async () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    apiGroup().create.mockResolvedValue(makeGroup({ id: 'g9', name: '新组' }));
    render(<RoomList />);
    await waitFor(() => expect(apiGroup().list).toHaveBeenCalledTimes(1)); // 挂载初拉

    fireEvent.contextMenu(screen.getByRole('button', { name: /会话A/ }));
    fireEvent.click(screen.getByText('移入分组…'));
    const dialog = await screen.findByRole('dialog', { name: '移动「会话A」到分组' });
    // 基线含弹窗自身挂载的 list（radio 数据源）；断言提交关闭后 RoomList 侧重拉
    // 发生（新组头否则不出现，会话落孤儿路径渲染进未分组）
    const baseline = apiGroup().list.mock.calls.length;

    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '新组' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '移动' }));

    expect(await waitFor(() => apiSession().moveToGroup)).toHaveBeenCalledWith('s1', 'g9');
    expect(apiGroup().create).toHaveBeenCalledWith('ws-1', '新组');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '移动「会话A」到分组' })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(apiGroup().list.mock.calls.length).toBeGreaterThan(baseline));
  });
});

// ═══ 多选 + 拖拽入组（2026-10-22 改造 · 预览批准：方案 A 选中态） ═══

/** dataTransfer 桩（jsdom 无原生 DataTransfer；RoomList 侧 try/catch 兜底） */
function makeDt(payload?: string): {
  setData: ReturnType<typeof vi.fn>;
  getData: ReturnType<typeof vi.fn>;
  setDragImage: ReturnType<typeof vi.fn>;
  effectAllowed: string;
} {
  return {
    setData: vi.fn(),
    getData: vi.fn(() => payload ?? ''),
    setDragImage: vi.fn(),
    effectAllowed: 'move',
  };
}

function rowOf(title: string): HTMLElement {
  return screen.getByRole('button', { name: new RegExp(title) });
}

describe('RoomList — Shift/Cmd 多选', () => {
  function setupRows(): void {
    sessionState.sessions = [
      makeSession({ id: 's1', title: '甲会话' }),
      makeSession({ id: 's2', title: '乙会话' }),
      makeSession({ id: 's3', title: '丙会话' }),
      makeSession({ id: 's4', title: '丁会话' }),
    ];
  }

  it('选中态视觉锁（方案 A）：data-selected + surface-active 底 + 左竖条 span', () => {
    setupRows();
    render(<RoomList />);
    fireEvent.click(rowOf('乙会话'), { metaKey: true });
    const row = rowOf('乙会话');
    expect(row).toHaveAttribute('data-selected', 'true');
    expect(row).toHaveClass('bg-surface-active');
    expect(row.querySelector('[data-testid="sel-bar"]')).toBeInTheDocument();
  });

  it('Cmd+点击追加且不激活；再点同行移除', () => {
    setupRows();
    render(<RoomList />);
    fireEvent.click(rowOf('甲会话'), { metaKey: true });
    fireEvent.click(rowOf('乙会话'), { metaKey: true });
    expect(rowOf('甲会话')).toHaveAttribute('data-selected', 'true');
    expect(rowOf('乙会话')).toHaveAttribute('data-selected', 'true');
    expect(sessionState.selectSession).not.toHaveBeenCalled();
    fireEvent.click(rowOf('甲会话'), { metaKey: true });
    expect(rowOf('甲会话')).not.toHaveAttribute('data-selected');
    expect(rowOf('乙会话')).toHaveAttribute('data-selected', 'true');
  });

  it('普通点击后 Shift+点击 = 锚点到当前的连续范围', () => {
    setupRows();
    render(<RoomList />);
    fireEvent.click(rowOf('甲会话'));
    fireEvent.click(rowOf('丙会话'), { shiftKey: true });
    for (const t of ['甲会话', '乙会话', '丙会话']) {
      expect(rowOf(t)).toHaveAttribute('data-selected', 'true');
    }
    expect(rowOf('丁会话')).not.toHaveAttribute('data-selected');
  });

  it('Shift 无锚点时选自身', () => {
    setupRows();
    render(<RoomList />);
    fireEvent.click(rowOf('乙会话'), { shiftKey: true });
    expect(rowOf('乙会话')).toHaveAttribute('data-selected', 'true');
    expect(rowOf('甲会话')).not.toHaveAttribute('data-selected');
  });

  it('普通点击 = 激活并清空选择', () => {
    setupRows();
    render(<RoomList />);
    fireEvent.click(rowOf('甲会话'), { metaKey: true });
    fireEvent.click(rowOf('乙会话'), { metaKey: true });
    fireEvent.click(rowOf('丙会话'));
    expect(sessionState.selectSession).toHaveBeenCalledWith('s3');
    expect(rowOf('甲会话')).not.toHaveAttribute('data-selected');
    expect(rowOf('乙会话')).not.toHaveAttribute('data-selected');
  });

  it('Escape 清空选择', () => {
    setupRows();
    render(<RoomList />);
    fireEvent.click(rowOf('甲会话'), { metaKey: true });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(rowOf('甲会话')).not.toHaveAttribute('data-selected');
  });

  it('搜索词变化清空选择', () => {
    setupRows();
    render(<RoomList />);
    fireEvent.click(rowOf('甲会话'), { metaKey: true });
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: '乙' } });
    expect(rowOf('乙会话')).not.toHaveAttribute('data-selected');
  });
});

describe('RoomList — 批量右键菜单与批量解散', () => {
  function setupSelected(): void {
    sessionState.sessions = [
      makeSession({ id: 's1', title: '甲会话' }),
      makeSession({ id: 's2', title: '乙会话' }),
      makeSession({ id: 's3', title: '丙会话' }),
    ];
    render(<RoomList />);
    fireEvent.click(rowOf('甲会话'), { metaKey: true });
    fireEvent.click(rowOf('乙会话'), { metaKey: true });
  }

  it('选中>1 右键选中行 → 批量菜单（无置顶/重命名）', () => {
    setupSelected();
    fireEvent.contextMenu(rowOf('乙会话'));
    expect(screen.getByText('移入分组… (2)')).toBeInTheDocument();
    expect(screen.getByText('解散会话 ×2')).toBeInTheDocument();
    expect(screen.queryByText('置顶')).not.toBeInTheDocument();
    expect(screen.queryByText('重命名')).not.toBeInTheDocument();
  });

  it('右键非选中行 → 清空选择 + 单行菜单', () => {
    setupSelected();
    fireEvent.contextMenu(rowOf('丙会话'));
    expect(screen.getByText('置顶')).toBeInTheDocument();
    expect(rowOf('甲会话')).not.toHaveAttribute('data-selected');
  });

  it('批量解散 → ConfirmDialog「2 个会话」→ 逐个 delete + refresh + 清选择', async () => {
    setupSelected();
    const del = (window as unknown as { api: { session: { delete: ReturnType<typeof vi.fn> } } }).api.session.delete;
    fireEvent.contextMenu(rowOf('乙会话'));
    fireEvent.click(screen.getByText('解散会话 ×2'));
    // 文案如实（设计 2026-12-19-workspace-delete-teardown §5.7）：批量解散同样说明
    // 消息将被删除——与单条解散的确认框同款，旧文案「所有成员将被移除」不许回来
    const dialog = screen.getByRole('dialog', { name: '解散会话' });
    const message = within(dialog).getByText(/确定解散 2 个会话/);
    expect(message).toBeInTheDocument();
    expect(within(dialog).getByText(/全部消息将被删除/)).toBeInTheDocument();
    expect(within(dialog).getByText(/它们的全部消息将被删除，不可恢复/)).toBeInTheDocument();
    expect(message).toHaveTextContent(/^确定解散 2 个会话？\s*它们的全部消息将被删除，不可恢复。$/);
    expect(within(dialog).queryByText(/所有成员将被移除/)).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '解散' }));
    await waitFor(() => expect(del).toHaveBeenCalledWith('s1'));
    await waitFor(() => expect(del).toHaveBeenCalledWith('s2'));
    expect(sessionState.refreshSessionList).toHaveBeenCalled();
  });

  it('批量菜单「移入分组…」→ 批量移动弹窗（移动 2 个会话到分组）', async () => {
    setupSelected();
    fireEvent.contextMenu(rowOf('甲会话'));
    fireEvent.click(screen.getByText('移入分组… (2)'));
    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: '移动 2 个会话到分组' })).toBeInTheDocument(),
    );
  });
});

describe('RoomList — 拖拽入组（HTML5 DnD）', () => {
  function setupDnd(): void {
    sessionState.sessions = [
      makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' }),
      makeSession({ id: 'su', title: '未分组会话' }),
    ];
    apiGroup().list.mockResolvedValue([
      makeGroup({ id: 'g1', name: '项目 A' }),
      makeGroup({ id: 'g2', name: '空组 B' }),
    ]);
  }

  it('dragStart 未选中行 → dataTransfer 单 id；drop 展开组卡 → moveToGroup(id, g)', async () => {
    setupDnd();
    render(<RoomList />);
    const cards = await screen.findAllByTestId('session-group-card');
    const dt = makeDt(JSON.stringify(['su']));
    fireEvent.dragStart(rowOf('未分组会话'), { dataTransfer: dt });
    expect(dt.setData).toHaveBeenCalledWith('text/plain', JSON.stringify(['su']));
    expect(dt.setDragImage).not.toHaveBeenCalled();

    fireEvent.drop(cards[0]!, { dataTransfer: makeDt(JSON.stringify(['su'])) });
    await waitFor(() => expect(apiSession().moveToGroup).toHaveBeenCalledWith('su', 'g1'));
    expect(sessionState.refreshSessionList).toHaveBeenCalled();
  });

  it('选中 2 行后拖拽 → dataTransfer 含整批；drop 折叠组条 → moveToGroup ×2', async () => {
    setupDnd();
    render(<RoomList />);
    await screen.findAllByTestId('session-group-card');
    fireEvent.click(rowOf('未分组会话'), { metaKey: true });
    // 折叠 g2（空组）：点其组头
    const headers = screen.getAllByTestId('session-group-header');
    fireEvent.click(headers[1]!);

    const dt = makeDt();
    fireEvent.dragStart(rowOf('未分组会话'), { dataTransfer: dt });
    // 组内甲 也选中（跨组选择）
    fireEvent.click(rowOf('组内甲'), { metaKey: true });
    fireEvent.dragStart(rowOf('组内甲'), { dataTransfer: dt });
    expect(dt.setData).toHaveBeenLastCalledWith('text/plain', JSON.stringify(['su', 'sa']));
    // 批量拖影 = 叠层克隆卡（setDragImage 收到节点）；单行拖动不设自定义影
    expect(dt.setDragImage).toHaveBeenCalledTimes(1);

    // 折叠后的 g2 组头（第二个）为放置目标
    const headersAfterCollapse = screen.getAllByTestId('session-group-header');
    fireEvent.drop(headersAfterCollapse[1]!, { dataTransfer: makeDt(JSON.stringify(['su', 'sa'])) });
    await waitFor(() => expect(apiSession().moveToGroup).toHaveBeenCalledWith('su', 'g2'));
    await waitFor(() => expect(apiSession().moveToGroup).toHaveBeenCalledWith('sa', 'g2'));
  });

  it('拖拽期间浮现移出条；drop → moveToGroup(id, null)', async () => {
    setupDnd();
    render(<RoomList />);
    await screen.findAllByTestId('session-group-card');
    expect(screen.queryByTestId('ungroup-drop-zone')).not.toBeInTheDocument();

    fireEvent.dragStart(rowOf('组内甲'), { dataTransfer: makeDt(JSON.stringify(['sa'])) });
    expect(screen.getByTestId('ungroup-drop-zone')).toBeInTheDocument();
    fireEvent.drop(screen.getByTestId('ungroup-drop-zone'), { dataTransfer: makeDt(JSON.stringify(['sa'])) });
    await waitFor(() => expect(apiSession().moveToGroup).toHaveBeenCalledWith('sa', null));
  });

  it('dragOver 组卡 → 高亮 outline；dragEnd 后清理拖拽态', async () => {
    setupDnd();
    render(<RoomList />);
    const cards = await screen.findAllByTestId('session-group-card');
    fireEvent.dragStart(rowOf('未分组会话'), { dataTransfer: makeDt(JSON.stringify(['su'])) });
    fireEvent.dragOver(cards[0]!, { dataTransfer: makeDt() });
    // 高亮色 = groupDotColor 浅档原值 #5E6AD2（预览定值：实色组色）
    const card = cards[0]!;
    expect(card).toHaveStyle({ outline: '2px solid #5E6AD2', outlineOffset: '-2px' });

    fireEvent.dragEnd(rowOf('未分组会话'));
    expect(screen.queryByTestId('ungroup-drop-zone')).not.toBeInTheDocument();
    expect(card).not.toHaveStyle({ outline: '2px solid #5E6AD2' });
  });
});

describe('RoomList — 分组菜单建会入口（建后归组）', () => {
  function setupGroup(): void {
    sessionState.sessions = [makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' })];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A' })]);
  }

  async function openGroupMenu(): Promise<void> {
    await screen.findByTestId('session-group-header');
    fireEvent.contextMenu(screen.getByTestId('session-group-header'));
  }

  it('组头菜单含「新建快速会话 / 新建会话…」两条目', async () => {
    setupGroup();
    render(<RoomList />);
    await openGroupMenu();
    expect(screen.getByText('新建快速会话')).toBeInTheDocument();
    expect(screen.getByText('新建会话…')).toBeInTheDocument();
    expect(screen.queryByText('新建协作会话')).not.toBeInTheDocument();
  });

  it('有默认 agent：点新建快速会话 → pending 归组 + createQuickSession（归组编排下沉 store）', async () => {
    setupGroup();
    render(<RoomList />);
    await openGroupMenu();
    fireEvent.click(screen.getByText('新建快速会话'));
    expect(sessionState.setPendingCreateGroupId).toHaveBeenCalledWith('g1');
    await waitFor(() => expect(sessionState.createQuickSession).toHaveBeenCalledWith('ws-1'));
  });

  it('无默认 agent：点新建快速会话 → 弹默认 agent 选择弹窗；取消则清 pending', async () => {
    setupGroup();
    workspaceState.getActive = () => ({ id: 'ws-1', defaultAgentInstanceId: '' });
    render(<RoomList />);
    await openGroupMenu();
    fireEvent.click(screen.getByText('新建快速会话'));
    expect(sessionState.createQuickSession).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog', { name: '选择默认 agent' });
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(sessionState.setPendingCreateGroupId).toHaveBeenCalledWith(null);
  });

  it('点「新建会话…」→ 经 ui.store 打开统一发起器并透传目标分组（不残留 pendingCreateGroupId）', async () => {
    setupGroup();
    render(<RoomList />);
    await openGroupMenu();
    fireEvent.click(screen.getByText('新建会话…'));
    expect(sessionState.setPendingCreateGroupId).not.toHaveBeenCalled();
    expect(useUiStore.getState().sessionLauncher).toEqual({
      open: true,
      targetGroupId: 'g1',
      targetGroupName: '项目 A',
      anchorRect: null,
    });
  });
});

describe('RoomList — 右键用相同成员新开会话（spec 2026-12-14 §3.4，Review Focus #5）', () => {
  const WS_MEMBER: WorkspaceAgentMember = {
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

  const WS_TEAM: Team = {
    id: 'team-1',
    workspaceId: 'ws-1',
    name: '攻坚组',
    iconEmoji: '🛠️',
    leaderInstanceId: 'inst-1',
    members: [WS_MEMBER],
    createdAt: '',
  };

  beforeEach(() => {
    useAgentStore.setState({
      members: [WS_MEMBER],
      teams: [WS_TEAM],
      teamsWorkspaceId: 'ws-1',
    });
  });

  it('普通 chat 会话右键点「用相同成员新开会话」→ 调 cloneSessionWithSameMembers(session, members, teams)', async () => {
    const chatSession = makeSession({
      id: 's-chat',
      title: '讨论会话',
      kind: 'chat',
      members: [makeMember({ instanceId: 'inst-1', isLeader: true })],
    });
    sessionState.sessions = [chatSession];
    render(<RoomList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /讨论会话/ }));
    fireEvent.click(screen.getByText('用相同成员新开会话'));

    await waitFor(() =>
      expect(sessionState.cloneSessionWithSameMembers).toHaveBeenCalledWith(
        chatSession,
        [WS_MEMBER],
        [WS_TEAM],
      ),
    );
  });

  it('冷启动 teams 未载入时克隆挂团会话 → 先按需 loadTeams 再调 cloneSessionWithSameMembers（不误报团队不存在）', async () => {
    const origLoadTeams = useAgentStore.getState().loadTeams;
    const loadTeamsMock = vi.fn().mockImplementation(async (wsId: string) => {
      useAgentStore.setState({ teams: [WS_TEAM], teamsWorkspaceId: wsId });
    });
    useAgentStore.setState({
      members: [WS_MEMBER],
      teams: [],
      teamsWorkspaceId: undefined,
      loadTeams: loadTeamsMock,
    });
    try {
      const teamSession = makeSession({
        id: 's-team',
        title: '团队讨论',
        kind: 'chat',
        teamId: 'team-1',
        teamName: '攻坚组',
        members: [makeMember({ instanceId: 'inst-1', isLeader: true })],
      });
      sessionState.sessions = [teamSession];
      render(<RoomList />);
      fireEvent.contextMenu(screen.getByRole('button', { name: /团队讨论/ }));
      fireEvent.click(screen.getByText('用相同成员新开会话'));

      await waitFor(() => expect(loadTeamsMock).toHaveBeenCalledWith('ws-1'));
      await waitFor(() =>
        expect(sessionState.cloneSessionWithSameMembers).toHaveBeenCalledWith(
          teamSession,
          [WS_MEMBER],
          [WS_TEAM],
        ),
      );
    } finally {
      useAgentStore.setState({ loadTeams: origLoadTeams });
    }
  });

  it('克隆校验失败（Review Focus #5）→ 保留并弹出错误提示，不静默吞错', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const chatSession = makeSession({
      id: 's-fail',
      title: '失效队长会话',
      kind: 'chat',
      members: [makeMember({ instanceId: 'inst-gone', isLeader: true })],
    });
    sessionState.sessions = [chatSession];
    sessionState.cloneSessionWithSameMembers = vi.fn().mockImplementation(async () => {
      sessionState.error = '原会话主智能体所属插件在本工作空间已停用，无法新开会话';
      return false;
    });

    render(<RoomList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /失效队长会话/ }));
    fireEvent.click(screen.getByText('用相同成员新开会话'));

    await waitFor(() =>
      expect(alertSpy).toHaveBeenCalledWith(
        '原会话主智能体所属插件在本工作空间已停用，无法新开会话',
      ),
    );
    alertSpy.mockRestore();
  });

  it('task_execution 会话右键不出现「用相同成员新开会话」', () => {
    sessionState.sessions = [
      makeSession({
        id: 's-task',
        title: '执行任务 #T-1',
        kind: 'task_execution',
        members: [makeMember({ instanceId: 'inst-1', isLeader: true })],
      }),
    ];
    render(<RoomList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /执行任务 #T-1/ }));
    expect(screen.getByText('置顶')).toBeInTheDocument();
    expect(screen.queryByText('用相同成员新开会话')).not.toBeInTheDocument();
  });
});

describe('RoomList — 定位会话（reveal 信号：展开折叠组 + 滚动居中）', () => {
  beforeEach(() => {
    // jsdom 无原生滚动实现：mock 成可断言 spy
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  it('reveal 目标行在 DOM → scrollIntoView(block center) + 消费清信号', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    sessionState.revealSessionId = 's1';
    render(<RoomList />);
    expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(sessionState.setRevealSessionId).toHaveBeenCalledWith(null);
  });

  it('reveal 目标在折叠组 → 自动展开（持久化）后滚动', async () => {
    localStorage.setItem('momo.sessionGroups.collapsed.ws-1', JSON.stringify(['g1']));
    sessionState.sessions = [makeSession({ id: 'sa', title: '组内甲', groupId: 'g1', groupName: '项目 A' })];
    apiGroup().list.mockResolvedValue([makeGroup({ id: 'g1', name: '项目 A' })]);
    sessionState.revealSessionId = 'sa';
    render(<RoomList />);
    // 挂载即折叠：reveal effect 展开 → 行出现 → 滚动（跨两轮 effect，waitFor 兜时序）
    await waitFor(() => expect(screen.getByRole('button', { name: /组内甲/ })).toBeInTheDocument());
    await waitFor(() => expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalled());
    expect(JSON.parse(localStorage.getItem('momo.sessionGroups.collapsed.ws-1')!)).toEqual([]);
  });

  it('reveal 目标不在列表 → 信号清理（防悬挂）', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    sessionState.revealSessionId = 's-gone';
    render(<RoomList />);
    expect(sessionState.setRevealSessionId).toHaveBeenCalledWith(null);
    expect(window.HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  it('定位按钮：点击 → setRevealSessionId(activeSessionId)', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    sessionState.activeSessionId = 's1';
    render(<RoomList />);
    fireEvent.click(screen.getByLabelText('定位当前会话'));
    expect(sessionState.setRevealSessionId).toHaveBeenCalledWith('s1');
  });

  it('无激活会话 → 定位按钮禁用', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '会话A' })];
    sessionState.activeSessionId = null;
    render(<RoomList />);
    expect(screen.getByLabelText('定位当前会话')).toBeDisabled();
  });
});

// ═══ 会话注意力徽标 + 「待处理」分区（T23，预览合同 2026-11-13 §2 定值 #11–#15）═══

/** 分区行与列表行同名（同一会话出现两处）——按是否在分区内区分定位 */
function listRowOf(title: string): HTMLElement {
  const rows = screen.getAllByRole('button', { name: new RegExp(title) });
  const row = rows.find((b) => b.closest('[data-testid="pending-section"]') == null);
  if (row == null) throw new Error(`未找到列表行: ${title}`);
  return row;
}

function pendingRowOf(title: string): HTMLElement {
  const section = screen.getByTestId('pending-section');
  return within(section).getByRole('button', { name: new RegExp(title) });
}

describe('RoomList — 行尾注意力徽标（T23 预览合同 #11/#12/#13）', () => {
  it('等待中 N 计数徽标（warning）：多信号同现仅显最高优先一枚', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '甲会话' })];
    humanState.attentionBySession = {
      s1: { waiting: 2, submitted: true, executorSubmitted: false, failed: true, cycleOpen: false },
    };
    render(<RoomList />);
    const row = listRowOf('甲会话');
    expect(within(row).getByText('等待中 2')).toBeInTheDocument();
    expect(within(row).queryByText('待验收')).not.toBeInTheDocument();
    expect(within(row).queryByText('已提交')).not.toBeInTheDocument();
    expect(within(row).queryByText('失败')).not.toBeInTheDocument();
  });

  it('三分支映射：待验收=accent / 已提交（executor 侧）=neutral / 失败=error', () => {
    sessionState.sessions = [
      makeSession({ id: 's1', title: '验收会话' }),
      makeSession({ id: 's2', title: '执行会话' }),
      makeSession({ id: 's3', title: '失败会话' }),
    ];
    humanState.attentionBySession = {
      s1: { waiting: 0, submitted: true, executorSubmitted: false, failed: false, cycleOpen: false },
      s2: { waiting: 0, submitted: false, executorSubmitted: true, failed: false, cycleOpen: false },
      s3: { waiting: 0, submitted: false, executorSubmitted: false, failed: true, cycleOpen: false },
    };
    render(<RoomList />);
    expect(within(listRowOf('验收会话')).getByText('待验收')).toHaveClass(
      'bg-surface-active',
      'text-accent-600',
    );
    expect(within(listRowOf('执行会话')).getByText('已提交')).toHaveClass(
      'bg-surface-3',
      'text-secondary',
    );
    expect(within(listRowOf('失败会话')).getByText('失败')).toHaveClass(
      'bg-status-error-tint',
      'text-status-error',
    );
  });

  it('徽标两态（回归锁）：运行中（open 周期）> 待验收（user submitted 不变）；「验收中」派发徽标已随交回即完成退役', () => {
    sessionState.sessions = [
      makeSession({ id: 's-run', title: '运行会话' }),
      makeSession({ id: 's-user', title: '用户验收会话' }),
    ];
    humanState.attentionBySession = {
      // open 周期 → 运行中优先（周期内态不占徽标）
      's-run': { waiting: 0, submitted: false, executorSubmitted: false, failed: false, cycleOpen: true },
      // origin=user submitted → accent「待验收」（P2 语义不变）
      's-user': { waiting: 0, submitted: true, executorSubmitted: false, failed: false, cycleOpen: false },
    };
    render(<RoomList />);
    expect(within(listRowOf('运行会话')).getByText('运行中')).toHaveClass(
      'bg-status-success-tint',
      'text-status-success',
    );
    expect(within(listRowOf('用户验收会话')).getByText('待验收')).toHaveClass(
      'bg-surface-active',
      'text-accent-600',
    );
    // 「验收中」中性徽标不再存在（dispatchSubmitted 字段已删）
    expect(within(listRowOf('运行会话')).queryByText('验收中')).not.toBeInTheDocument();
  });

  it('无 attention 信号 → 行尾无徽标', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '甲会话' })];
    render(<RoomList />);
    expect(within(listRowOf('甲会话')).queryByText(/等待中|待验收|已提交|失败/)).not.toBeInTheDocument();
  });

  it('挂载 → initSubscriptions + refreshAttention(当前 workspaceId)', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '甲会话' })];
    render(<RoomList />);
    expect(humanState.initSubscriptions).toHaveBeenCalled();
    expect(humanState.refreshAttention).toHaveBeenCalledWith('ws-1');
  });
});

describe('RoomList — 「待处理」折叠分区（T23 预览合同 #14/#15）', () => {
  function setupAttention(): void {
    sessionState.sessions = [
      makeSession({ id: 's1', title: '验收会话' }),
      makeSession({ id: 's2', title: '等待会话' }),
      makeSession({ id: 's3', title: '无信号会话' }),
    ];
    humanState.attentionBySession = {
      s1: { waiting: 0, submitted: true, executorSubmitted: false, failed: false, cycleOpen: false },
      s2: { waiting: 3, submitted: false, executorSubmitted: false, failed: false, cycleOpen: false },
    };
  }

  it('有徽标会话列入分区，按徽标优先级排序（等待中 > 待验收）；点击行 → selectSession', () => {
    setupAttention();
    render(<RoomList />);
    const section = screen.getByTestId('pending-section');
    // 计数 = 有信号会话数（无信号会话不进分区）
    expect(within(section).getByText('2')).toBeInTheDocument();
    // 等待中（rank 0）排在待验收（rank 1）前
    const waitingRow = pendingRowOf('等待会话');
    const acceptRow = pendingRowOf('验收会话');
    expect(
      (waitingRow.compareDocumentPosition(acceptRow) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    ).toBe(true);
    // 行 = 徽标 + 标题 + 类型图标（裁定：无等待时长字段）
    expect(within(waitingRow).getByText('等待中 3')).toBeInTheDocument();
    expect(waitingRow.querySelector('svg')).toBeInTheDocument();
    expect(within(waitingRow).queryByText(/分钟|小时/)).not.toBeInTheDocument();
    expect(within(section).queryByText('无信号会话')).not.toBeInTheDocument();

    fireEvent.click(pendingRowOf('验收会话'));
    expect(sessionState.selectSession).toHaveBeenCalledWith('s1');
  });

  it('无信号空态：分区不渲染', () => {
    sessionState.sessions = [makeSession({ id: 's1', title: '甲会话' })];
    render(<RoomList />);
    expect(screen.queryByTestId('pending-section')).not.toBeInTheDocument();
  });

  it('点分区头折叠：行隐藏 + 哨兵 id 写入分组折叠键；再点展开恢复', () => {
    setupAttention();
    render(<RoomList />);
    fireEvent.click(screen.getByTestId('pending-section-head'));
    expect(screen.getByTestId('pending-section')).toBeInTheDocument();
    expect(screen.queryByTestId('pending-section-row')).not.toBeInTheDocument();
    // 复用分组折叠存储键（collapsedIds 哨兵模式）
    expect(JSON.parse(localStorage.getItem('momo.sessionGroups.collapsed.ws-1')!)).toEqual([
      '__attention__',
    ]);

    fireEvent.click(screen.getByTestId('pending-section-head'));
    expect(screen.getAllByTestId('pending-section-row')).toHaveLength(2);
    expect(JSON.parse(localStorage.getItem('momo.sessionGroups.collapsed.ws-1')!)).toEqual([]);
  });

  it('挂载即折叠（localStorage 记忆恢复）', () => {
    localStorage.setItem('momo.sessionGroups.collapsed.ws-1', JSON.stringify(['__attention__']));
    setupAttention();
    render(<RoomList />);
    expect(screen.getByTestId('pending-section')).toBeInTheDocument();
    expect(screen.queryByTestId('pending-section-row')).not.toBeInTheDocument();
  });

  it('搜索过滤态不渲染分区（与置顶/分组结构同为非过滤态专属）', () => {
    setupAttention();
    render(<RoomList />);
    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: '会话' } });
    expect(screen.queryByTestId('pending-section')).not.toBeInTheDocument();
  });
});



// ── D10（2026-11-19）：执行中脉冲点 / 未读点 ──
describe('RoomList — D10 执行中 / 未读标识', () => {
  it('流活跃会话 → 绿色脉冲点（row-streaming-dot）；未读优先级低于执行中', () => {
    sessionState.sessions = [
      makeSession({ id: 's-run', title: '检查邮件', lastMessageAt: 100 }),
      makeSession({ id: 's-idle', title: '静默会话', lastMessageAt: 100 }),
    ];
    sessionState.streamingSessions = new Set(['s-run']);
    sessionState.readSeqMap = {}; // 两者都未读
    render(<RoomList />);
    const runRow = document.querySelector('[data-session-id="s-run"]')!;
    const idleRow = document.querySelector('[data-session-id="s-idle"]')!;
    expect(runRow.querySelector('[data-testid="row-streaming-dot"]')).not.toBeNull();
    expect(runRow.querySelector('[data-testid="row-unread-dot"]')).toBeNull(); // 执行中优先
    expect(idleRow.querySelector('[data-testid="row-unread-dot"]')).not.toBeNull();
    expect(idleRow.querySelector('[data-testid="row-streaming-dot"]')).toBeNull();
  });

  it('Q7：等待人琥珀点三态互斥——waiting > 执行中 > 未读（等待时脉冲让位）', () => {
    sessionState.sessions = [
      makeSession({ id: 's-wait', title: '等待会话', lastMessageAt: 100 }),
      makeSession({ id: 's-run', title: '执行会话', lastMessageAt: 100 }),
      makeSession({ id: 's-idle', title: '静默会话', lastMessageAt: 100 }),
    ];
    sessionState.streamingSessions = new Set(['s-run', 's-wait']); // 等待会话也挂着流
    sessionState.readSeqMap = {}; // 全部未读
    humanState.attentionBySession = {
      's-wait': { waiting: 1, submitted: false, executorSubmitted: false, failed: false, cycleOpen: false },
    };
    render(<RoomList />);
    const waitRow = document.querySelector('[data-session-id="s-wait"]')!;
    const runRow = document.querySelector('[data-session-id="s-run"]')!;
    const idleRow = document.querySelector('[data-session-id="s-idle"]')!;
    // 等待人：琥珀点独占（脉冲/未读让位）
    expect(waitRow.querySelector('[data-testid="row-waiting-dot"]')).not.toBeNull();
    expect(waitRow.querySelector('[data-testid="row-streaming-dot"]')).toBeNull();
    expect(waitRow.querySelector('[data-testid="row-unread-dot"]')).toBeNull();
    // 无等待：原两层互斥不变
    expect(runRow.querySelector('[data-testid="row-streaming-dot"]')).not.toBeNull();
    expect(idleRow.querySelector('[data-testid="row-unread-dot"]')).not.toBeNull();
  });

  it('关联任务 in_progress 的会话 → 执行中点（跨本机/远端统一）', () => {
    sessionState.sessions = [makeSession({ id: 's-task', title: '任务会话', lastMessageAt: 1 })];
    sessionState.streamingSessions = new Set();
    sessionState.readSeqMap = { 's-task': 999 };
    taskState.tasks = [{ executionSessionId: 's-task', status: 'in_progress' }];
    render(<RoomList />);
    expect(
      document.querySelector('[data-session-id="s-task"] [data-testid="row-streaming-dot"]'),
    ).not.toBeNull();
  });
});

// ── 远端会话的列表闸（任务 12，设计 §7.7）────────────────────────────────
// 「用相同成员新开会话」菜单项对远端会话不出现；「执行中」脉冲只在 hub 在线且
// 对端在线时显示（streaming 镜像行在对端离线时照旧存在，脉冲不闪谎报）。
describe('RoomList — 远端会话的列表闸（任务 12）', () => {
  function makeRemoteSession(id: string, title: string): SessionSummary {
    return makeSession({
      id,
      title,
      kind: 'chat',
      remote: {
        origin: 'delegation',
        groupId: 'g-1',
        nodeId: 'node-peer',
        nodeName: '办公机',
        workspaceName: '投标项目部',
        state: 'live',
        agents: [],
      },
    }) as SessionSummary;
  }

  /** 在线 hub 快照（对端 node-peer 在权威在线集合里） */
  function armHubOnline(): void {
    const hub = (window as unknown as { api: { hub: { getStatus: ReturnType<typeof vi.fn>; getNodes: ReturnType<typeof vi.fn>; onStateChanged: ReturnType<typeof vi.fn> } } }).api.hub;
    hub.getStatus.mockResolvedValue({
      configured: true, state: 'online', hubUrl: 'http://x', nodeName: '主节点',
      nodeId: 'n0', lastError: null, lastErrorCode: null, hubProtoVer: '1.15.0',
    });
    hub.getNodes.mockResolvedValue([{ nodeId: 'node-peer', nodeName: '办公机' }]);
  }

  it('远端绑定会话右键不出现「用相同成员新开会话」', () => {
    sessionState.sessions = [makeRemoteSession('s-remote', '远端会话')];
    render(<RoomList />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /远端会话/ }));
    expect(screen.getByText('置顶')).toBeInTheDocument();
    expect(screen.queryByText('用相同成员新开会话')).not.toBeInTheDocument();
  });

  it('远端会话执行中 + hub 在线且对端在线 → 绿色脉冲点；hub 断开推送后消失', async () => {
    sessionState.sessions = [makeRemoteSession('s-remote', '远端会话')];
    sessionState.streamingSessions = new Set(['s-remote']);
    armHubOnline();
    let stateCb: ((e: { state: string; hubProtoVer: string | null }) => void) | null = null;
    const hub = (window as unknown as { api: { hub: { onStateChanged: ReturnType<typeof vi.fn> } } }).api.hub;
    hub.onStateChanged.mockImplementation((cb: typeof stateCb) => {
      stateCb = cb;
      return () => {};
    });
    render(<RoomList />);
    // 首份快照到达后（loaded 未知窗口不显示）脉冲点亮
    await waitFor(() => {
      expect(document.querySelector('[data-session-id="s-remote"] [data-testid="row-streaming-dot"]')).not.toBeNull();
    });
    // hub 断线 → 脉冲消失（对端离线则不显示执行中）
    await act(async () => {
      stateCb?.({ state: 'disconnected', hubProtoVer: null });
    });
    expect(document.querySelector('[data-session-id="s-remote"] [data-testid="row-streaming-dot"]')).toBeNull();
  });

  it('本机行的执行中不受 hub 状态影响（对照：判定只对远端行生效）', () => {
    sessionState.sessions = [makeSession({ id: 's-local', title: '本机会话' })];
    sessionState.streamingSessions = new Set(['s-local']);
    render(<RoomList />);
    expect(document.querySelector('[data-session-id="s-local"] [data-testid="row-streaming-dot"]')).not.toBeNull();
  });

  it('远端会话执行中但对端不在线（hub 在线）→ 不显示脉冲点', async () => {
    sessionState.sessions = [makeRemoteSession('s-remote', '远端会话')];
    sessionState.streamingSessions = new Set(['s-remote']);
    const hub = (window as unknown as { api: { hub: { getStatus: ReturnType<typeof vi.fn>; getNodes: ReturnType<typeof vi.fn> } } }).api.hub;
    hub.getStatus.mockResolvedValue({
      configured: true, state: 'online', hubUrl: 'http://x', nodeName: '主节点',
      nodeId: 'n0', lastError: null, lastErrorCode: null, hubProtoVer: '1.15.0',
    });
    hub.getNodes.mockResolvedValue([{ nodeId: 'node-other', nodeName: '别人' }]);
    render(<RoomList />);
    // 等权威快照应用（getNodes 应答已取）再断言缺席
    await waitFor(() => expect(hub.getNodes).toHaveBeenCalled());
    await act(async () => {});
    expect(document.querySelector('[data-session-id="s-remote"] [data-testid="row-streaming-dot"]')).toBeNull();
  });
});
