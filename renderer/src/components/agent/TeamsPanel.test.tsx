// renderer/src/components/agent/TeamsPanel.test.tsx
//
// v25 Task 12：AgentsView Tab 2「团队」面板测试（spec §6.1）。
// 团队卡片 = icon + 名称 + 👑leader 标记 + 成员 chips + 编辑/删除；
// 「+ 新建团队」入口占位（创建/编辑弹窗 TeamDialog 归 Task 13）。
//
// Mock 策略（momo-test-rules）：
//   - store 为真实 zustand 实例，setState 注入状态与 action 桩；
//   - 断言生产消费的字段（teamId / leaderInstanceId 对应关系）。
//
// 插件总闸 Task 13（2026-12-05 设计 R6；预览定值 §6a）：团队面板是管理面——所属插件在当前
// 工作空间停用的成员与队长保留，chip 外侧右边带「插件已停用」行内标记（UnavailableMemberTag，
// 形状 C）；队长 chip 的 accent 描边 + 皇冠不变。Team.members 来自主进程 rowToMember，
// 带 unavailableReason；夹具里不可用的成员同时 lastRunning: true。
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { AgentDefinition, Team, Workspace, WorkspaceAgentMember } from '../../ipc/types';

const { TeamsPanel } = await import('./TeamsPanel');
const { useAgentStore } = await import('../../stores/agent.store');
const { useWorkspaceStore } = await import('../../stores/workspace.store');

// vi.hoisted + vi.mock：团队卡「编辑」会打开 TeamDialog（编辑模式内嵌
// TeamCapabilityPicker，其候选拉取走 ipc.resource.list）——在 ipc client 层替身，
// 防止打穿到未初始化的 window.api；store 动作仍走 setState 注入桩。
const { mockResourceList } = vi.hoisted(() => ({ mockResourceList: vi.fn() }));

vi.mock('../../ipc/client', () => ({
  ipc: { resource: { list: mockResourceList } },
}));

const WS: Workspace = {
  id: 'ws-1',
  name: '测试工作空间',
  description: '',
  directoryPath: '/tmp/ws',
  gitInitialized: true,
  createdAt: '',
  ownerId: 'u',
  iconEmoji: '📁',
  defaultAgentInstanceId: null,
};

const DEF_1: AgentDefinition = {
  id: 'def-1',
  name: '编码助手',
  slug: 'coder',
  version: '1.0.0',
  runtime: 'declarative',
  systemPrompt: '',
  defaultTools: [{ kind: 'builtin', ref: 'read_file' }],
  source: 'custom',
  description: '',
  iconEmoji: '🤖',
  defaultMcps: [],
  defaultSkills: [],
  workspaceId: null,
  modelProviderId: 'p1',
  modelName: 'gpt-4o',
};

const DEF_2: AgentDefinition = {
  ...DEF_1,
  id: 'def-2',
  name: '评审员',
  slug: 'reviewer',
  iconEmoji: '🔍',
};

const MEMBER_LEADER: WorkspaceAgentMember = {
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

const MEMBER_MEMBER: WorkspaceAgentMember = {
  ...MEMBER_LEADER,
  instanceId: 'inst-2',
  agentDefinitionId: 'def-2',
  agentUserId: '@reviewer:local',
  agentName: '评审员',
  lastRunning: false,
};

const TEAM: Team = {
  id: 'team-1',
  workspaceId: 'ws-1',
  name: '攻坚组',
  iconEmoji: '🛠️',
  leaderInstanceId: 'inst-1',
  members: [MEMBER_LEADER, MEMBER_MEMBER],
  createdAt: '',
};

/** 所属插件在本工作空间停用的成员「导航员」（插件总闸 Task 13）：被挂起，但 lastRunning 仍是 true */
const MEMBER_OFF: WorkspaceAgentMember = {
  ...MEMBER_LEADER,
  instanceId: 'inst-5',
  agentDefinitionId: 'def-5',
  agentUserId: '@navigator:local',
  agentName: '导航员',
  lastRunning: true,
  unavailableReason: 'plugin_disabled',
};

/** 同样不可用的队长「领航员」 */
const MEMBER_OFF_LEADER: WorkspaceAgentMember = {
  ...MEMBER_OFF,
  instanceId: 'inst-6',
  agentDefinitionId: 'def-6',
  agentUserId: '@pilot:local',
  agentName: '领航员',
};

const loadTeamsMock = vi.fn();
const deleteTeamMock = vi.fn();
const listTeamCapabilitiesMock = vi.fn();

let confirmSpy: MockInstance<typeof window.confirm>;

beforeEach(() => {
  loadTeamsMock.mockReset().mockResolvedValue(undefined);
  deleteTeamMock.mockReset().mockResolvedValue(undefined);
  // 团队附加能力徽标（2026-12-01 团队作用域设计 §8）：默认空清单，各用例覆盖
  listTeamCapabilitiesMock.mockReset().mockResolvedValue({ skills: [], mcps: [] });
  mockResourceList.mockReset().mockResolvedValue([]);

  useWorkspaceStore.setState({
    workspaces: [WS],
    activeWorkspaceId: 'ws-1',
    loading: false,
    error: null,
  });

  useAgentStore.setState({
    definitions: [DEF_1, DEF_2],
    members: [MEMBER_LEADER, MEMBER_MEMBER],
    teams: [TEAM],
    builtinSuggestions: {},
    loading: false,
    error: null,
    loadDefinitions: vi.fn(),
    loadMembers: vi.fn(),
    loadBuiltinSuggestions: vi.fn(),
    addMember: vi.fn(),
    removeMember: vi.fn(),
    deleteDefinition: vi.fn(),
    updateMemberApiKey: vi.fn(),
    getMemberDeltas: vi.fn(),
    setMemberDeltas: vi.fn(),
    stopMember: vi.fn(),
    startMember: vi.fn(),
    loadTeams: loadTeamsMock,
    createTeam: vi.fn(),
    renameTeam: vi.fn(),
    deleteTeam: deleteTeamMock,
    setLeader: vi.fn(),
    addTeamMember: vi.fn(),
    removeTeamMember: vi.fn(),
    listTeamCapabilities: listTeamCapabilitiesMock,
    reset: vi.fn(),
  });

  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  confirmSpy.mockRestore();
});

describe('TeamsPanel — 团队卡片渲染', () => {
  it('挂载时按当前 workspace 加载团队列表', async () => {
    render(<TeamsPanel />);
    await waitFor(() => {
      expect(loadTeamsMock).toHaveBeenCalledWith('ws-1');
    });
  });

  it('团队卡片渲染 icon、名称、Crown leader 标记与成员 chips', async () => {
    render(<TeamsPanel />);
    await waitFor(() => {
      expect(loadTeamsMock).toHaveBeenCalledWith('ws-1');
    });
    expect(screen.getByText('攻坚组')).toBeInTheDocument();
    // team.iconEmoji 是用户数据（DB 存储），照常渲染
    expect(screen.getByText('🛠️')).toBeInTheDocument();
    // leader chip（inst-1=编码助手）：title + Crown svg + 成员名（v2.1 P3 👑 → Crown）
    const leaderChip = screen.getByTitle('团队 leader');
    expect(leaderChip).toHaveTextContent('编码助手');
    expect(leaderChip.querySelector('svg')).toBeInTheDocument();
    // 普通成员 chip 无 Crown svg
    const normalChip = screen.getByText('评审员');
    expect(normalChip.querySelector('svg')).not.toBeInTheDocument();
  });

  it('头部提供「+ 新建团队」入口，点击打开 TeamDialog（创建模式）', async () => {
    render(<TeamsPanel />);
    await waitFor(() => {
      expect(loadTeamsMock).toHaveBeenCalledWith('ws-1');
    });
    const btn = screen.getByRole('button', { name: '+ 新建团队' });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    expect(await screen.findByText('新建团队')).toBeInTheDocument();
  });

  it('团队卡「编辑」点击打开 TeamDialog（编辑模式，回填团队名）', async () => {
    render(<TeamsPanel />);
    await waitFor(() => {
      expect(loadTeamsMock).toHaveBeenCalledWith('ws-1');
    });
    fireEvent.click(screen.getByText('编辑'));
    expect(await screen.findByText('编辑团队')).toBeInTheDocument();
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('攻坚组');
  });

  it('空态：无团队时显示空态提示', async () => {
    useAgentStore.setState({ teams: [] });
    render(<TeamsPanel />);
    await waitFor(() => {
      expect(loadTeamsMock).toHaveBeenCalledWith('ws-1');
    });
    expect(screen.getByText('暂无团队')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ 新建团队' })).toBeInTheDocument();
  });
});

describe('TeamsPanel — 团队删除', () => {
  it('确认后调用 deleteTeam(teamId)；确认文案如实呈现解散后果（评审 I-4）', async () => {
    render(<TeamsPanel />);
    await waitFor(() => {
      expect(loadTeamsMock).toHaveBeenCalledWith('ws-1');
    });
    fireEvent.click(screen.getByText('删除'));
    await waitFor(() => {
      expect(deleteTeamMock).toHaveBeenCalledWith('team-1');
    });
    expect(confirmSpy).toHaveBeenCalledWith(
      '确定删除团队「攻坚组」？从该团队建立的会话将失去团队附加能力，进行中的回合会被中止（任务转为暂停，可恢复）。',
    );
  });

  it('confirm 取消 → 不调用 deleteTeam', async () => {
    confirmSpy.mockReturnValue(false);
    render(<TeamsPanel />);
    await waitFor(() => {
      expect(loadTeamsMock).toHaveBeenCalledWith('ws-1');
    });
    fireEvent.click(screen.getByText('删除'));
    expect(deleteTeamMock).not.toHaveBeenCalled();
  });
});

describe('TeamsPanel — 团队附加能力徽标（2026-12-01 团队作用域设计 §8）', () => {
  it('有附加能力的团队显示「+1 技能 · +2 MCP」', async () => {
    listTeamCapabilitiesMock.mockResolvedValue({ skills: ['skill-one'], mcps: ['mcp-a', 'mcp-b'] });
    render(<TeamsPanel />);
    await waitFor(() => expect(listTeamCapabilitiesMock).toHaveBeenCalledWith('team-1'));
    expect(await screen.findByText('+1 技能 · +2 MCP')).toBeInTheDocument();
  });

  it('只有一类能力时省略为零的那段（仅 MCP → 只显示 +2 MCP）', async () => {
    listTeamCapabilitiesMock.mockResolvedValue({ skills: [], mcps: ['mcp-a', 'mcp-b'] });
    render(<TeamsPanel />);
    expect(await screen.findByText('+2 MCP')).toBeInTheDocument();
    expect(screen.queryByText(/技能/)).not.toBeInTheDocument();
  });

  it('无附加能力的团队不渲染该行', async () => {
    render(<TeamsPanel />);
    await waitFor(() => expect(listTeamCapabilitiesMock).toHaveBeenCalledWith('team-1'));
    // 空清单读回后仍无徽标行
    await waitFor(() => {
      expect(screen.queryByText(/\+\d+ 技能/)).not.toBeInTheDocument();
    });
    expect(screen.queryByText(/\+\d+ MCP/)).not.toBeInTheDocument();
  });

  it('listTeamCapabilities reject → 按无能力处理（不渲染行、不弹错）', async () => {
    listTeamCapabilitiesMock.mockRejectedValue(new Error('IPC 失败'));
    render(<TeamsPanel />);
    await waitFor(() => expect(listTeamCapabilitiesMock).toHaveBeenCalledWith('team-1'));
    // 卡片照常渲染，无徽标行
    expect(screen.getByText('攻坚组')).toBeInTheDocument();
    expect(screen.queryByText(/\+\d+ 技能/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\+\d+ MCP/)).not.toBeInTheDocument();
  });

  it('徽标计数排除未解析引用（T5）：2 技能里 1 个已失效 → +1 技能 · +1 MCP', async () => {
    listTeamCapabilitiesMock.mockResolvedValue({
      skills: ['skill-one', 'dead-skill'],
      mcps: ['mcp-a'],
      unresolvedSkills: ['dead-skill'],
      unresolvedMcps: [],
    });
    render(<TeamsPanel />);
    expect(await screen.findByText('+1 技能 · +1 MCP')).toBeInTheDocument();
    // 已失效引用不能混进计数（否则「已选 2」里有一条根本不生效）
    expect(screen.queryByText('+2 技能')).not.toBeInTheDocument();
  });

  it('全部引用已失效 → 不渲染徽标行（T5）', async () => {
    listTeamCapabilitiesMock.mockResolvedValue({
      skills: ['dead-skill'],
      mcps: ['dead-mcp'],
      unresolvedSkills: ['dead-skill'],
      unresolvedMcps: ['dead-mcp'],
    });
    render(<TeamsPanel />);
    await waitFor(() => expect(listTeamCapabilitiesMock).toHaveBeenCalledWith('team-1'));
    await waitFor(() => {
      expect(screen.queryByText(/\+\d+ 技能/)).not.toBeInTheDocument();
    });
    expect(screen.queryByText(/\+\d+ MCP/)).not.toBeInTheDocument();
  });
});

describe('TeamsPanel — 插件总闸：不可用的成员与队长带「插件已停用」标记（Task 13，R6；管理面：保留并标）', () => {
  /** 形状 C 行内标记的类名（定值清单 §6a「样式：形状 C（同看板卡片）」，逐字） */
  const SHAPE_C_CLASS =
    'inline-flex items-center whitespace-nowrap shrink-0 rounded px-1 py-[3px] text-[11px] leading-none text-status-warning bg-status-warning-tint';
  const LEADER_CHIP_CLASS =
    'inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded border border-accent-500/40 bg-surface-active text-accent-600 dark:text-accent-300';
  const MEMBER_CHIP_CLASS =
    'inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded border border-subtle bg-surface-2 text-secondary';

  beforeEach(() => {
    // 一个团队：队长「领航员」不可用；成员「编码助手」可用、「导航员」不可用
    useAgentStore.setState({
      teams: [
        { ...TEAM, leaderInstanceId: 'inst-6', members: [MEMBER_OFF_LEADER, MEMBER_LEADER, MEMBER_OFF] },
      ],
    });
  });

  async function renderLoaded(): Promise<void> {
    render(<TeamsPanel />);
    await waitFor(() => expect(loadTeamsMock).toHaveBeenCalledWith('ws-1'));
  }

  /** 某成员的 chip 与它外面那层（chip 与标记一起包在不换行的一层里） */
  function chipOf(name: string): { chip: HTMLElement; wrapper: HTMLElement; tag: HTMLElement | null } {
    const chip = screen.getByText(name);
    if (!chip.parentElement) throw new Error(`chip「${name}」外面没有包裹层`);
    const wrapper = chip.parentElement;
    return { chip, wrapper, tag: within(wrapper).queryByText('插件已停用') };
  }

  it('不可用的成员与队长 chip 右侧都带标记；可用成员不带', async () => {
    await renderLoaded();
    // 管理面保留：三名成员的 chip 都在，标记恰好两个
    expect(screen.getByText('编码助手')).toBeInTheDocument();
    expect(screen.getByText('导航员')).toBeInTheDocument();
    expect(screen.getByText('领航员')).toBeInTheDocument();
    expect(screen.getAllByText('插件已停用')).toHaveLength(2);

    for (const name of ['导航员', '领航员']) {
      const { tag } = chipOf(name);
      expect(tag).not.toBeNull();
      expect(tag).toHaveTextContent(/^插件已停用$/);
      expect(tag!.getAttribute('class')).toBe(SHAPE_C_CLASS);
    }
    // 可用成员：那一层里只有 chip 自己
    const ok = chipOf('编码助手');
    expect(ok.tag).toBeNull();
    expect(ok.wrapper.children).toHaveLength(1);
    expect(ok.wrapper.firstElementChild).toBe(ok.chip);
  });

  it('标记在 chip 外侧右边：两者同在不换行的一层里（间距 gap-1），chip 自身不带标记、不变色', async () => {
    await renderLoaded();
    for (const name of ['导航员', '领航员']) {
      const { chip, wrapper, tag } = chipOf(name);
      expect(wrapper.tagName).toBe('SPAN');
      expect(wrapper.getAttribute('class')).toBe('inline-flex items-center gap-1');
      // 层里只有 chip 与标记两个元素：chip 在前，标记紧随其后
      expect(wrapper.children).toHaveLength(2);
      expect(wrapper.firstElementChild).toBe(chip);
      expect(wrapper.lastElementChild).toBe(tag);
      expect(chip).not.toContainElement(tag);
      expect(
        chip.compareDocumentPosition(tag!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      // 标记自己不折行（不会折到下一行跟错人）
      expect(tag).toHaveClass('whitespace-nowrap');
      // 标记不是 chip 的一部分：chip 里没有这句、也没有 warning 底色
      expect(within(chip).queryByText('插件已停用')).toBeNull();
      expect(chip).not.toHaveClass('bg-status-warning-tint');
    }
  });

  it('不可用的队长 chip 仍是 accent 描边 + 皇冠（title 不变）；不可用的普通成员 chip 样式不变', async () => {
    await renderLoaded();
    const leaderChip = screen.getByTitle('团队 leader');
    expect(leaderChip).toHaveTextContent('领航员');
    expect(leaderChip.getAttribute('class')).toBe(LEADER_CHIP_CLASS);
    expect(leaderChip.querySelector('svg.lucide-crown')).toBeInTheDocument();

    const memberChip = screen.getByText('导航员');
    expect(memberChip.getAttribute('class')).toBe(MEMBER_CHIP_CLASS);
    expect(memberChip.querySelector('svg')).not.toBeInTheDocument();
    expect(memberChip).not.toHaveAttribute('title');
  });

  it('成员都可用的团队不带任何标记（R6 只动不可用成员）', async () => {
    useAgentStore.setState({ teams: [TEAM] });
    await renderLoaded();
    expect(screen.getByText('攻坚组')).toBeInTheDocument();
    expect(screen.getByText('编码助手')).toBeInTheDocument();
    expect(screen.queryByText('插件已停用')).not.toBeInTheDocument();
  });
});
