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
// 插件总闸（2026-12-05 设计 R6；2026-12-07 跟进画法甲）：团队面板是管理面——所属插件在当前
// 工作空间停用的成员与队长保留。2026-12-07 起标记并进成员 chip：不可用成员的 chip 整块换成
// warning 档、名字后接「· 插件已停用」，不再渲染 UnavailableMemberTag；可用成员 / 队长的 chip
// 样式不变。Team.members 来自主进程 rowToMember，带 unavailableReason；夹具里不可用的成员同时
// lastRunning: true。
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentDefinition, Team, Workspace, WorkspaceAgentMember } from '../../ipc/types';

const { TeamsPanel } = await import('./TeamsPanel');
const { useAgentStore } = await import('../../stores/agent.store');
const { useWorkspaceStore } = await import('../../stores/workspace.store');
const { useSessionStore } = await import('../../stores/session.store');
const { useUiStore } = await import('../../stores/ui.store');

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
    // 普通成员 chip 无 Crown svg（名字那一格带 title 全名，chip 是它的父元素）
    const normalChip = screen.getByTitle('评审员').parentElement as HTMLElement;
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

describe('TeamsPanel — 插件总闸：不可用的成员与队长并入成员 chip（2026-12-07 画法甲；管理面：保留并标）', () => {
  /** chip 基类（2026-12-07 起多 min-w-0 max-w-full：长名字在 chip 里截断，不撑破成员行） */
  const CHIP_BASE = 'inline-flex min-w-0 max-w-full items-center gap-1 text-xs px-2 py-0.5 rounded border';
  const LEADER_CHIP_CLASS = `${CHIP_BASE} border-accent-500/40 bg-surface-active text-accent-600 dark:text-accent-300`;
  const MEMBER_CHIP_CLASS = `${CHIP_BASE} border-subtle bg-surface-2 text-secondary`;
  /** 画法甲：不可用成员（含队长）的 chip 整块 warning 档——底色与字色是形状 C 的那一对，描边取 30% */
  const UNAVAILABLE_CHIP_CLASS = `${CHIP_BASE} border-status-warning/30 bg-status-warning-tint text-status-warning`;
  const CHIPS_ROW_CLASS = 'flex flex-wrap gap-1.5 mt-2';

  beforeEach(() => {
    // 一个团队：队长「领航员」不可用；成员「编码助手」可用、「导航员」不可用
    useAgentStore.setState({
      teams: [
        { ...TEAM, leaderInstanceId: 'inst-6', members: [MEMBER_OFF_LEADER, MEMBER_LEADER, MEMBER_OFF] },
      ],
    });
  });

  async function renderLoaded(): Promise<HTMLElement> {
    const { container } = render(<TeamsPanel />);
    await waitFor(() => expect(loadTeamsMock).toHaveBeenCalledWith('ws-1'));
    return container;
  }

  /** 成员 chip：名字那一格带 title 全名，chip 是它的父元素 */
  function chipOf(name: string): HTMLElement {
    return screen.getByTitle(name).parentElement as HTMLElement;
  }

  it('不可用成员：一个成员只有一个 chip——整块 warning 档（类名逐字），名字单行截断 + title 全名，名字后接「· 插件已停用」；chip 直接落在 chips 行里', async () => {
    await renderLoaded();
    const chip = chipOf('导航员');
    expect(chip.getAttribute('class')).toBe(UNAVAILABLE_CHIP_CLASS);
    const name = within(chip).getByTitle('导航员');
    expect(name.className).toBe('truncate');
    expect(name.textContent).toBe('导航员');
    const tail = chip.lastElementChild as HTMLElement;
    expect(tail.getAttribute('class')).toBe('shrink-0 whitespace-nowrap');
    expect(tail.textContent).toBe('· 插件已停用');
    expect(chip.children).toHaveLength(2);
    // 行类名不变；不再有「chip + 标记」的包裹层
    expect(chip.parentElement?.getAttribute('class')).toBe(CHIPS_ROW_CLASS);
  });

  it('不可用的队长：同样整块 warning 档；皇冠保留、不收缩、不带强调色；title 仍是「团队 leader」', async () => {
    await renderLoaded();
    const leader = screen.getByTitle('团队 leader');
    expect(leader.getAttribute('class')).toBe(UNAVAILABLE_CHIP_CLASS);
    const crown = leader.querySelector('svg.lucide-crown');
    expect(crown).toHaveClass('shrink-0');
    expect(crown).not.toHaveClass('text-accent-500');
    expect(within(leader).getByTitle('领航员').className).toBe('truncate');
    expect(leader.lastElementChild).toHaveTextContent('· 插件已停用');
  });

  it('可用的队长与成员：chip 样式不变（只多 min-w-0 max-w-full），名字 truncate + title，没有标签', async () => {
    useAgentStore.setState({ teams: [TEAM] });
    await renderLoaded();
    const leader = screen.getByTitle('团队 leader');
    expect(leader.getAttribute('class')).toBe(LEADER_CHIP_CLASS);
    const crown = leader.querySelector('svg.lucide-crown');
    expect(crown).toHaveClass('shrink-0', 'text-accent-500');
    expect(within(leader).getByTitle('编码助手').className).toBe('truncate');
    expect(leader.children).toHaveLength(2);
    const member = chipOf('评审员');
    expect(member.getAttribute('class')).toBe(MEMBER_CHIP_CLASS);
    expect(within(member).getByTitle('评审员').className).toBe('truncate');
    expect(member.children).toHaveLength(1);
    expect(member.querySelector('svg')).toBeNull();
    expect(screen.queryByText(/插件已停用/)).not.toBeInTheDocument();
  });

  it('名字含空白 → 仍单行截断，title 给原样全名', async () => {
    const odd = '代码 图谱\n分析助手';
    useAgentStore.setState({
      teams: [
        { ...TEAM, leaderInstanceId: 'inst-9', members: [{ ...MEMBER_OFF, instanceId: 'inst-9', agentName: odd }] },
      ],
    });
    // 含换行的 title 用 getByTitle 查不到（testing-library 只规范化元素一侧的空白），直接读属性
    const container = await renderLoaded();
    const name = Array.from(container.querySelectorAll('span.truncate[title]')).find(
      (n) => n.getAttribute('title') === odd,
    ) as HTMLElement;
    expect(name.className).toBe('truncate');
    expect(name.textContent).toBe(odd);
  });

  it('成员都可用的团队没有任何 warning 档的 chip、没有「插件已停用」', async () => {
    useAgentStore.setState({ teams: [TEAM] });
    await renderLoaded();
    expect(screen.getByText('攻坚组')).toBeInTheDocument();
    expect(screen.queryByText(/插件已停用/)).not.toBeInTheDocument();
  });

  it('文案与颜色取同源常量：面板源码里不写「插件已停用」字面量（JSX 与模板串两种写法都查）、不写状态色字面量', () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'TeamsPanel.tsx'), 'utf-8');
    expect(src).toContain('UNAVAILABLE_LABEL');
    expect(src).not.toContain('>插件已停用<');
    expect(src).not.toContain('`· 插件已停用');
    expect(src).toContain('BADGE_TONE_CLASSES.warning');
    expect(src).not.toContain('bg-status-warning-tint');
    expect(src).not.toContain('text-status-warning');
  });
});

describe('TeamsPanel — 团队卡就近发起会话（spec 2026-12-14 §3.4）', () => {
  let createCollabMock: ReturnType<typeof vi.fn>;
  let alertSpy: MockInstance<typeof window.alert>;

  beforeEach(() => {
    createCollabMock = vi.fn().mockResolvedValue(true);
    useSessionStore.setState({ createCollabSession: createCollabMock, error: null });
    useUiStore.setState({ activeView: 'agents' });
    alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
  });

  afterEach(() => {
    alertSpy.mockRestore();
  });

  it('可用团队卡片头部「编辑 / 删除」左侧渲染「发起会话」，点击建会并在成功后切回 im 视图', async () => {
    render(<TeamsPanel />);
    await waitFor(() => expect(loadTeamsMock).toHaveBeenCalledWith('ws-1'));

    const card = document.querySelector('[data-team-id="team-1"]') as HTMLElement;
    const buttons = within(card).getAllByRole('button');
    expect(buttons[0]).toHaveTextContent('发起会话');
    expect(buttons[1]).toHaveTextContent('编辑');
    expect(buttons[2]).toHaveTextContent('删除');
    expect(buttons[0]).toBeEnabled();

    fireEvent.click(buttons[0]!);
    await waitFor(() =>
      expect(createCollabMock).toHaveBeenCalledWith('ws-1', undefined, {
        type: 'team',
        teamId: 'team-1',
      }),
    );
    await waitFor(() => expect(useUiStore.getState().activeView).toBe('im'));
  });

  it('建会失败时不切视图并提示错误', async () => {
    createCollabMock.mockImplementation(async () => {
      useSessionStore.setState({ error: '团队不存在' });
      return false;
    });
    render(<TeamsPanel />);
    await waitFor(() => expect(loadTeamsMock).toHaveBeenCalledWith('ws-1'));

    fireEvent.click(screen.getByRole('button', { name: '发起会话' }));
    await waitFor(() => expect(createCollabMock).toHaveBeenCalledTimes(1));
    expect(useUiStore.getState().activeView).toBe('agents');
    expect(alertSpy).toHaveBeenCalledWith('团队不存在');
  });

  it('队长所属插件停用的团队卡片上「发起会话」按钮 disabled 且 title 含停用说明', async () => {
    useAgentStore.setState({
      teams: [
        {
          ...TEAM,
          id: 'team-off',
          leaderInstanceId: 'inst-6',
          members: [MEMBER_OFF_LEADER, MEMBER_LEADER],
        },
      ],
    });
    render(<TeamsPanel />);
    await waitFor(() => expect(loadTeamsMock).toHaveBeenCalledWith('ws-1'));

    const btn = screen.getByRole('button', { name: '发起会话' });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('title', '团队队长所属插件在本工作空间已停用，无法发起会话');

    fireEvent.click(btn);
    expect(createCollabMock).not.toHaveBeenCalled();
    expect(useUiStore.getState().activeView).toBe('agents');
  });
});
