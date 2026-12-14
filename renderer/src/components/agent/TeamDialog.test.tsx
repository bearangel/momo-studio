// renderer/src/components/agent/TeamDialog.test.tsx
//
// v25 Task 13：创建/编辑团队弹窗测试（spec §6.4）。
// 图标+名称*；成员多选（当前 ws members checkbox，≥2 校验）；
// leader 从已勾选中单选（未勾选时禁用）；编辑模式同表单回填。
//
// Mock 策略（momo-test-rules）：
//   - store 为真实 zustand 实例，setState 注入状态与 action 桩；
//   - 断言生产消费的字段（memberInstanceIds / leaderInstanceId / 调用顺序）。
// v2.1 P3 语义锁：emoji 退役后视觉要素改语义查询——Avatar bot 兜底（title=成员名）。
//
// 验收补修（2026-11-02，用户实测）语义更新：成员/leader 双列表合一（皇冠 radio 行内）；
// 首个勾选自动成为队长；取消勾选现任队长 → 皇冠落到剩余已选首位（报错态消灭）；
// 简介次行按 definitions 映射（空简介不渲染）。队长视觉 = 「队长/现任队长」徽标。
//
// 插件总闸 Task 13（2026-12-05 设计 R6）：候选行只列可用成员（选择类界面）——编辑时已经在
// 团队里的不可用成员也不出现；过滤只做在渲染层：selected / leaderId 初值仍取自 editing 的
// 全部成员，被隐藏的既有成员留在 selected 里（保存不会把它移出、也不会悄悄换队长）；取消
// 勾选现任队长时皇冠的自动回落跳过不可用成员。夹具里不可用的成员**同时** lastRunning: true
// （被挂起但保留在线意图——这样才能杀死「仍按 lastRunning 判」的变异）。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentDefinition, Team, Workspace, WorkspaceAgentMember } from '../../ipc/types';

const { TeamDialog } = await import('./TeamDialog');
const { useAgentStore } = await import('../../stores/agent.store');
const { useWorkspaceStore } = await import('../../stores/workspace.store');

// vi.hoisted + vi.mock：TeamCapabilityPicker（编辑模式内嵌）拉候选走 ipc.resource.list，
// 在 ipc client 层替身（CapabilityPanel.test.tsx 先例）；store 动作仍走 setState 注入桩。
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
  defaultTools: [],
  source: 'custom',
  description: '编写与重构代码，把设计落成可运行实现',
  iconEmoji: '🤖',
  defaultMcps: [],
  defaultSkills: [],
  workspaceId: null,
  modelProviderId: 'p1',
  modelName: 'gpt-4o',
};

const DEF_2: AgentDefinition = { ...DEF_1, id: 'def-2', name: '评审员', slug: 'reviewer', description: '评审代码与方案，把关质量风险' };
const DEF_3: AgentDefinition = { ...DEF_1, id: 'def-3', name: '测试员', slug: 'tester', description: '' };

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

const MEMBER_2: WorkspaceAgentMember = {
  ...MEMBER_1,
  instanceId: 'inst-2',
  agentDefinitionId: 'def-2',
  agentUserId: '@reviewer:local',
  agentName: '评审员',
  lastRunning: false,
};

const MEMBER_3: WorkspaceAgentMember = {
  ...MEMBER_1,
  instanceId: 'inst-3',
  agentDefinitionId: 'def-3',
  agentUserId: '@tester:local',
  agentName: '测试员',
};

/** iconEmoji 为空串（def 未配 emoji）→ 成员行走 Avatar bot 兜底 */
const MEMBER_4: WorkspaceAgentMember = {
  ...MEMBER_1,
  instanceId: 'inst-4',
  agentDefinitionId: 'def-404',
  agentUserId: '@ghost:local',
  agentName: '幽灵成员',
  iconEmoji: '',
};

/** 所属插件在本工作空间停用的成员（插件总闸 Task 13）：被挂起，但 lastRunning 仍是 true */
const MEMBER_OFF_1: WorkspaceAgentMember = {
  ...MEMBER_1,
  instanceId: 'inst-5',
  agentDefinitionId: 'def-5',
  agentUserId: '@navigator:local',
  agentName: '导航员',
  lastRunning: true,
  unavailableReason: 'plugin_disabled',
};

/** 第二个不可用成员（邮件助手）——「剩余已选里没有可用成员」的场景需要两名 */
const MEMBER_OFF_2: WorkspaceAgentMember = {
  ...MEMBER_OFF_1,
  instanceId: 'inst-6',
  agentDefinitionId: 'def-6',
  agentUserId: '@mailer:local',
  agentName: '邮件助手',
};

const DEF_OFF_1: AgentDefinition = { ...DEF_3, id: 'def-5', name: '导航员', slug: 'navigator', description: '熟悉代码图谱的导航员' };
const DEF_OFF_2: AgentDefinition = { ...DEF_3, id: 'def-6', name: '邮件助手', slug: 'mailer', description: '' };

const EXISTING_TEAM: Team = {
  id: 'team-1',
  workspaceId: 'ws-1',
  name: '攻坚组',
  iconEmoji: '🛠️',
  leaderInstanceId: 'inst-1',
  members: [MEMBER_1, MEMBER_2],
  createdAt: '',
};

const loadMembers = vi.fn();
const createTeam = vi.fn();
const renameTeam = vi.fn();
const setLeader = vi.fn();
const addTeamMember = vi.fn();
const removeTeamMember = vi.fn();
const listTeamCapabilities = vi.fn();

beforeEach(() => {
  loadMembers.mockReset().mockResolvedValue(undefined);
  createTeam.mockReset().mockResolvedValue(EXISTING_TEAM);
  renameTeam.mockReset().mockResolvedValue(undefined);
  setLeader.mockReset().mockResolvedValue(undefined);
  addTeamMember.mockReset().mockResolvedValue(undefined);
  removeTeamMember.mockReset().mockResolvedValue(undefined);
  listTeamCapabilities.mockReset().mockResolvedValue({ skills: [], mcps: [] });
  mockResourceList.mockReset().mockResolvedValue([]);

  useWorkspaceStore.setState({
    workspaces: [WS],
    activeWorkspaceId: 'ws-1',
    loading: false,
    error: null,
  });

  useAgentStore.setState({
    definitions: [DEF_1, DEF_2, DEF_3],
    members: [MEMBER_1, MEMBER_2, MEMBER_3],
    teams: [EXISTING_TEAM],
    builtinSuggestions: {},
    loading: false,
    error: null,
    loadDefinitions: vi.fn(),
    loadMembers,
    loadBuiltinSuggestions: vi.fn(),
    addMember: vi.fn(),
    removeMember: vi.fn(),
    deleteDefinition: vi.fn(),
    updateMemberApiKey: vi.fn(),
    getMemberDeltas: vi.fn(),
    setMemberDeltas: vi.fn(),
    stopMember: vi.fn(),
    startMember: vi.fn(),
    loadTeams: vi.fn(),
    createTeam,
    renameTeam,
    deleteTeam: vi.fn(),
    setLeader,
    addTeamMember,
    removeTeamMember,
    listTeamCapabilities,
    reset: vi.fn(),
  });
});

// 验收补修后单列表：checkbox 按成员名查询（列表内唯一）；皇冠 radio aria-label=「设为队长：名」
const memberGroup = (): HTMLElement =>
  screen.getByRole('group', { name: '成员（当前工作空间，至少 2 名）' });

function clickMember(name: string): void {
  fireEvent.click(within(memberGroup()).getByLabelText(name));
}

function leaderRadio(name: string): HTMLInputElement {
  return within(memberGroup()).getByLabelText(`设为队长：${name}`) as HTMLInputElement;
}

/** 勾选两个成员（首个勾选自动成为队长；需要不同队长再点皇冠） */
function selectTwoMembers(leaderLabel: string): void {
  clickMember('编码助手');
  clickMember('评审员');
  if (leaderLabel !== '编码助手') fireEvent.click(leaderRadio(leaderLabel));
}

describe('TeamDialog — D9 onCreated 回调', () => {
  it('创建成功 → onCreated(团队 id)；编辑路径无此语义', async () => {
    createTeam.mockResolvedValue({ ...EXISTING_TEAM, id: 'team-new' });
    const onCreated = vi.fn();
    render(<TeamDialog onCreated={onCreated} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '新团队' } });
    selectTwoMembers('编码助手');
    fireEvent.click(screen.getByRole('button', { name: /创建|保存/ }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('team-new'));
  });
});

describe('TeamDialog — 创建模式校验', () => {
  it('挂载时加载当前 ws 成员列表', async () => {
    render(<TeamDialog onClose={() => {}} />);
    await waitFor(() => expect(loadMembers).toHaveBeenCalledWith('ws-1'));
  });

  it('名称为空提交 → 显示错误不调 createTeam', async () => {
    render(<TeamDialog onClose={() => {}} />);
    selectTwoMembers('编码助手');
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    expect(await screen.findByText('团队名称不能为空')).toBeInTheDocument();
    expect(createTeam).not.toHaveBeenCalled();
  });

  it('成员勾选不足 2 人 → 提示至少 2 名成员', async () => {
    render(<TeamDialog onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '攻坚组' } });
    clickMember('编码助手');
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    expect(await screen.findByText('至少选择 2 名团队成员')).toBeInTheDocument();
    expect(createTeam).not.toHaveBeenCalled();
  });

  it('验收补修：勾选即自动产生队长——「请选择 leader」报错态消灭', async () => {
    render(<TeamDialog onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '攻坚组' } });
    clickMember('编码助手');
    clickMember('评审员');
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(createTeam).toHaveBeenCalled());
    // 首个勾选（编码助手）自动成为队长——无需手动指定即可合法提交
    expect(createTeam).toHaveBeenCalledWith('ws-1', expect.objectContaining({ leaderInstanceId: 'inst-1' }));
  });
});

describe('TeamDialog — leader 联动（验收补修：列表合一）', () => {
  it('未勾选的成员其皇冠 radio 禁用；勾选后启用', async () => {
    render(<TeamDialog onClose={() => {}} />);
    expect(leaderRadio('编码助手')).toBeDisabled();
    clickMember('编码助手');
    expect(leaderRadio('编码助手')).toBeEnabled();
  });

  it('首个勾选成员自动成为队长', async () => {
    render(<TeamDialog onClose={() => {}} />);
    expect(screen.queryByText('队长')).not.toBeInTheDocument();
    clickMember('评审员');
    expect(leaderRadio('评审员').checked).toBe(true);
    expect(screen.getByText('队长')).toBeInTheDocument();
  });

  it('取消勾选现任队长 → 皇冠自动落到剩余已选首位（不再清空报错）', async () => {
    render(<TeamDialog onClose={() => {}} />);
    clickMember('编码助手'); // 自动队长
    clickMember('评审员');
    clickMember('编码助手'); // 取消现任队长
    expect(leaderRadio('编码助手').checked).toBe(false);
    expect(leaderRadio('编码助手')).toBeDisabled();
    expect(leaderRadio('评审员').checked).toBe(true);
  });
});

describe('TeamDialog — agent 简介行（验收补修）', () => {
  it('每行名称下渲染 def description；空简介/无 def 不渲染次行', () => {
    render(<TeamDialog onClose={() => {}} />);
    expect(screen.getByText('编写与重构代码，把设计落成可运行实现')).toBeInTheDocument();
    expect(screen.getByText('评审代码与方案，把关质量风险')).toBeInTheDocument();
    // 测试员 def description 为空 → 无简介节点；幽灵成员 def 不存在 → 同理
    const testerRow = screen.getByText('测试员').closest('label')!;
    expect(within(testerRow).queryByText(/./, { selector: 'span.block' })).not.toBeInTheDocument();
  });
});

describe('TeamDialog — 创建提交', () => {
  it('合法表单 → createTeam 携带生产消费字段 + onClose', async () => {
    const onClose = vi.fn();
    render(<TeamDialog onClose={onClose} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '攻坚组' } });
    selectTwoMembers('评审员');
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(createTeam).toHaveBeenCalledWith('ws-1', {
      name: '攻坚组',
      iconEmoji: '👥',
      memberInstanceIds: ['inst-1', 'inst-2'],
      leaderInstanceId: 'inst-2',
    });
  });

  it('createTeam 失败 → 显示错误不 onClose', async () => {
    createTeam.mockRejectedValue(new Error('团队成员数至少 2'));
    const onClose = vi.fn();
    render(<TeamDialog onClose={onClose} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '攻坚组' } });
    selectTwoMembers('编码助手');
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    expect(await screen.findByText('团队成员数至少 2')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('TeamDialog — 编辑模式', () => {
  it('回填现有团队：名称/图标/成员勾选/leader 单选', () => {
    render(<TeamDialog editing={EXISTING_TEAM} onClose={() => {}} />);
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('攻坚组');
    // v2.x 图标 Input → EmojiPicker：受控值显示在触发器按钮上（aria-label 同名平移）
    expect(screen.getByLabelText('图标').textContent).toContain('🛠️');
    expect((within(memberGroup()).getByLabelText('编码助手') as HTMLInputElement).checked).toBe(true);
    expect((within(memberGroup()).getByLabelText('评审员') as HTMLInputElement).checked).toBe(true);
    expect((within(memberGroup()).getByLabelText('测试员') as HTMLInputElement).checked).toBe(false);
    expect((leaderRadio('编码助手') as HTMLInputElement).checked).toBe(true);
  });

  it('变更提交：改名 → 加成员 → 换 leader → 移除旧 leader，顺序保证约束', async () => {
    const onClose = vi.fn();
    render(<TeamDialog editing={EXISTING_TEAM} onClose={onClose} />);
    // 改名
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '铁三角' } });
    // 加成员 inst-3，移除 inst-1（原 leader），leader 换成 inst-2
    clickMember('测试员');
    clickMember('编码助手');
    fireEvent.click(leaderRadio('评审员'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    expect(renameTeam).toHaveBeenCalledWith('team-1', '铁三角', '🛠️');
    expect(addTeamMember).toHaveBeenCalledWith('team-1', 'inst-3');
    expect(setLeader).toHaveBeenCalledWith('team-1', 'inst-2');
    expect(removeTeamMember).toHaveBeenCalledWith('team-1', 'inst-1');
    // 顺序：加成员 → 换 leader → 移除成员（先转移 leader 才能移除原 leader）
    const addCall = addTeamMember.mock.invocationCallOrder[0]!;
    const leaderCall = setLeader.mock.invocationCallOrder[0]!;
    const removeCall = removeTeamMember.mock.invocationCallOrder[0]!;
    expect(addCall).toBeLessThan(leaderCall);
    expect(leaderCall).toBeLessThan(removeCall);
  });

  it('无变更提交 → 不触发任何写操作，直接 onClose', async () => {
    const onClose = vi.fn();
    render(<TeamDialog editing={EXISTING_TEAM} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(renameTeam).not.toHaveBeenCalled();
    expect(addTeamMember).not.toHaveBeenCalled();
    expect(setLeader).not.toHaveBeenCalled();
    expect(removeTeamMember).not.toHaveBeenCalled();
  });
});

describe('TeamDialog — 编辑 diff 基准 = 提交时 store 现状（部分失败重试）', () => {
  it('首次 setLeader 失败 → store 已含新增成员 → 重试不重复 add，增量正确', async () => {
    setLeader.mockRejectedValueOnce(new Error('换 leader 失败'));
    const onClose = vi.fn();
    render(<TeamDialog editing={EXISTING_TEAM} onClose={onClose} />);
    // 加成员 inst-3 + leader 换成 inst-2
    clickMember('测试员');
    fireEvent.click(leaderRadio('评审员'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    // 首次：addTeamMember 成功、setLeader 失败 → 错误展示、弹窗不关
    expect(await screen.findByText('换 leader 失败')).toBeInTheDocument();
    expect(addTeamMember).toHaveBeenCalledTimes(1);
    expect(addTeamMember).toHaveBeenCalledWith('team-1', 'inst-3');
    expect(onClose).not.toHaveBeenCalled();

    // 模拟 store 刷新：teams 已含 inst-3（leader 仍 inst-1，setLeader 未成功）
    useAgentStore.setState({
      teams: [{ ...EXISTING_TEAM, members: [MEMBER_1, MEMBER_2, MEMBER_3] }],
    });

    // 重试：基准已是现状 → 不再 addTeamMember（否则命中后端 dup throw 死循环），仅补 setLeader
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(addTeamMember).toHaveBeenCalledTimes(1);
    expect(setLeader).toHaveBeenCalledTimes(2);
    expect(setLeader).toHaveBeenLastCalledWith('team-1', 'inst-2');
    expect(removeTeamMember).not.toHaveBeenCalled();
  });

  it('store 中找不到该团队 → 降级 editing 快照为基准并提示刷新', async () => {
    useAgentStore.setState({ teams: [] });
    const onClose = vi.fn();
    render(<TeamDialog editing={EXISTING_TEAM} onClose={onClose} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '铁三角' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    // 提示在提交过程中即显示（成功后弹窗关闭卸载，晚查会落空）
    expect(await screen.findByText(/团队状态已过期/)).toBeInTheDocument();
    // 降级路径仍按 editing 基准提交（后端守卫团队不存在时抛错兜底）
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(renameTeam).toHaveBeenCalledWith('team-1', '铁三角', '🛠️');
  });
});

describe('TeamDialog — v2.1 视觉收敛语义锁', () => {
  it('成员 iconEmoji 为空串 → 成员行渲染 Avatar bot 兜底（title=成员名）', async () => {
    useAgentStore.setState({ members: [MEMBER_1, MEMBER_2, MEMBER_3, MEMBER_4] });
    render(<TeamDialog onClose={() => {}} />);
    await waitFor(() => expect(loadMembers).toHaveBeenCalledWith('ws-1'));
    // iconEmoji 空串（v2.2 后端 JOIN 产出的 def emoji 缺失）→ Avatar bot
    expect(screen.getByTitle('幽灵成员')).toBeInTheDocument();
  });

  it('编辑回填：现任队长行「现任队长」徽标；取消其勾选 → 皇冠转移徽标跟随', async () => {
    render(<TeamDialog editing={EXISTING_TEAM} onClose={() => {}} />);
    expect(screen.getByText('现任队长')).toBeInTheDocument();
    // 取消勾选编码助手（现任队长）→ 皇冠落到评审员 → 徽标变为「队长」
    clickMember('编码助手');
    expect(screen.queryByText('现任队长')).not.toBeInTheDocument();
    expect(screen.getByText('队长')).toBeInTheDocument();
    expect(leaderRadio('评审员').checked).toBe(true);
  });

  it('创建模式首勾即出「队长」徽标；切皇冠后徽标跟随移动', async () => {
    render(<TeamDialog onClose={() => {}} />);
    clickMember('编码助手');
    expect(screen.getByText('队长')).toBeInTheDocument();
    clickMember('评审员');
    fireEvent.click(leaderRadio('评审员'));
    expect(screen.getAllByText('队长')).toHaveLength(1);
    expect(leaderRadio('评审员').checked).toBe(true);
  });
});

describe('TeamDialog — 团队附加能力（2026-12-01 团队作用域设计 §8）', () => {
  it('编辑模式渲染「附加能力」fieldset 并内嵌 picker（按 editing.id 读回清单）', async () => {
    listTeamCapabilities.mockResolvedValue({ skills: ['skill-one'], mcps: ['mcp-alpha'] });
    // 候选池仅 1 个 MCP（读回值 1 已选 → MCP 页签计数 1/1）
    mockResourceList.mockImplementation(async (filter?: { type?: string }) =>
      filter?.type === 'mcp'
        ? [{ id: 'custom-mcp-alpha', type: 'mcp', source: 'custom', slug: 'mcp-alpha', name: 'MCP 甲', description: '', installed: true, installable: false, removable: true }]
        : [],
    );
    render(<TeamDialog editing={EXISTING_TEAM} onClose={() => {}} />);
    const capGroup = await screen.findByRole('group', { name: '附加能力（仅本团队的会话生效）' });
    // 清单按 editing.id 读回（打开弹窗时）
    await waitFor(() => expect(listTeamCapabilities).toHaveBeenCalledWith('team-1'));
    // picker 在场：顶部说明文案 + 页签（MCP 默认激活，计数读回值 1/1）
    expect(
      within(capGroup).getByText('团队附加能力只在从本团队发起的会话里生效；成员自身的配置不变。改动在该团队的空闲回合后生效。'),
    ).toBeInTheDocument();
    expect(within(capGroup).getByRole('button', { name: /^MCP/ })).toBeInTheDocument();
    expect(await within(capGroup).findByText('1/1')).toBeInTheDocument();
  });

  it('创建模式显示「创建后配置」提示，不渲染 picker 也不读清单（团队还没有 id）', () => {
    render(<TeamDialog onClose={() => {}} />);
    expect(screen.getByText('附加能力（技能 / MCP）在团队创建后编辑时配置。')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '附加能力（仅本团队的会话生效）' })).not.toBeInTheDocument();
    expect(listTeamCapabilities).not.toHaveBeenCalled();
  });

  it('读清单失败按空清单处理，不阻塞编辑表单', async () => {
    listTeamCapabilities.mockRejectedValue(new Error('IPC 失败'));
    render(<TeamDialog editing={EXISTING_TEAM} onClose={() => {}} />);
    // fieldset 照常渲染（读失败不吞表单）；空清单 → MCP 页签显示空态
    const capGroup = await screen.findByRole('group', { name: '附加能力（仅本团队的会话生效）' });
    expect(await within(capGroup).findByText('尚未注册任何 MCP')).toBeInTheDocument();
    // 名称回填等编辑表单行为不受影响
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('攻坚组');
  });
});

// ── 插件总闸 Task 13（2026-12-05 设计 R6）：候选行不列不可用成员 ──
describe('TeamDialog — 插件总闸：候选行不列不可用成员（Task 13，R6；选择类界面）', () => {
  const EMPTY_TEXT = '当前工作空间暂无智能体成员，请先在「智能体成员」Tab 添加';

  beforeEach(() => {
    // 工作空间成员：三名可用 + 两名不可用（导航员 / 邮件助手，所属插件在本工作空间停用）
    useAgentStore.setState({
      definitions: [DEF_1, DEF_2, DEF_3, DEF_OFF_1, DEF_OFF_2],
      members: [MEMBER_1, MEMBER_2, MEMBER_3, MEMBER_OFF_1, MEMBER_OFF_2],
    });
  });

  /** 编辑一个团队：store 的 teams 与 editing 是同一个对象（提交基准 = store 现状） */
  function seedTeam(team: Team): Team {
    useAgentStore.setState({ teams: [team] });
    return team;
  }

  it('挂载时 loadDefinitions 带当前工作空间 id', () => {
    render(<TeamDialog onClose={() => {}} />);
    expect(useAgentStore.getState().loadDefinitions).toHaveBeenCalledWith('ws-1');
  });

  it('新建：候选行里没有不可用成员——成员勾选、皇冠 radio、简介次行都不出现；可用成员照列', () => {
    render(<TeamDialog onClose={() => {}} />);
    const group = memberGroup();
    expect(within(group).queryByLabelText('导航员')).not.toBeInTheDocument();
    expect(within(group).queryByLabelText('设为队长：导航员')).not.toBeInTheDocument();
    expect(screen.queryByText('导航员')).not.toBeInTheDocument();
    expect(screen.queryByText('熟悉代码图谱的导航员')).not.toBeInTheDocument();
    expect(screen.queryByText('邮件助手')).not.toBeInTheDocument();
    // 可用成员三行照列；有空态文案就不对（可用成员非空）
    expect(within(group).getAllByRole('checkbox')).toHaveLength(3);
    expect(screen.getByText('编码助手')).toBeInTheDocument();
    expect(screen.getByText('评审员')).toBeInTheDocument();
    expect(screen.getByText('测试员')).toBeInTheDocument();
    expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument();
  });

  const NO_AVAILABLE_TEXT = '当前工作空间无可用智能体，请先在「智能体成员」Tab 添加';

  it('有成员但全部不可用 → 空态说「当前工作空间无可用智能体」（不解释原因），不出现「暂无智能体成员」', () => {
    useAgentStore.setState({ members: [MEMBER_OFF_1] });
    render(<TeamDialog onClose={() => {}} />);
    expect(screen.getByText(NO_AVAILABLE_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(/暂无智能体成员/)).not.toBeInTheDocument();
    expect(screen.queryByText(/所属插件/)).not.toBeInTheDocument();
    expect(screen.queryByText('导航员')).not.toBeInTheDocument();
  });

  it('一个成员都没有 → 仍是原来那句', () => {
    useAgentStore.setState({ members: [] });
    render(<TeamDialog onClose={() => {}} />);
    expect(screen.getByText(EMPTY_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(/无可用智能体/)).not.toBeInTheDocument();
  });

  it('成员清单晚到：先按空清单显示原句，清单到达且全部不可用后换成新句', () => {
    useAgentStore.setState({ members: [] });
    render(<TeamDialog onClose={() => {}} />);
    expect(screen.getByText(EMPTY_TEXT)).toBeInTheDocument();
    act(() => useAgentStore.setState({ members: [MEMBER_OFF_1] }));
    expect(screen.getByText(NO_AVAILABLE_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument();
  });

  it('首句取自 NO_AVAILABLE_MEMBERS_LEAD：弹窗源码里不写这句字面量', () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'TeamDialog.tsx'), 'utf-8');
    expect(src).toContain('NO_AVAILABLE_MEMBERS_LEAD');
    expect(src).not.toContain('当前工作空间无可用智能体');
  });

  it('编辑：已在团队里的不可用成员不在候选行里；保存（顺带加一名可用成员）后它仍在团队里——未调用移除、未换队长', async () => {
    const team = seedTeam({ ...EXISTING_TEAM, members: [MEMBER_1, MEMBER_2, MEMBER_OFF_1] });
    const onClose = vi.fn();
    render(<TeamDialog editing={team} onClose={onClose} />);
    expect(screen.queryByText('导航员')).not.toBeInTheDocument();
    expect(within(memberGroup()).queryByLabelText('导航员')).not.toBeInTheDocument();
    // 可用的既有成员回填如常
    expect((within(memberGroup()).getByLabelText('评审员') as HTMLInputElement).checked).toBe(true);

    // 保存确实动了别的东西：加一名可用成员（测试员）
    clickMember('测试员');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    // 加的是测试员——被隐藏的导航员既不算「新成员」…
    expect(addTeamMember).toHaveBeenCalledTimes(1);
    expect(addTeamMember).toHaveBeenCalledWith('team-1', 'inst-3');
    // …也不算「被取消勾选的成员」：没有任何移除
    expect(removeTeamMember).not.toHaveBeenCalled();
    expect(setLeader).not.toHaveBeenCalled();
  });

  it('编辑：现任 leader 不可用时保存后不换 leader——未调用换队长，校验照常通过', async () => {
    const team = seedTeam({
      ...EXISTING_TEAM,
      leaderInstanceId: 'inst-5',
      members: [MEMBER_OFF_1, MEMBER_2],
    });
    useAgentStore.setState({ members: [MEMBER_OFF_1, MEMBER_2] });
    const onClose = vi.fn();
    render(<TeamDialog editing={team} onClose={onClose} />);
    // 现任队长那一行不出现：看不到名字、皇冠、「现任队长」徽标
    expect(screen.queryByText('导航员')).not.toBeInTheDocument();
    expect(screen.queryByText('现任队长')).not.toBeInTheDocument();
    expect(within(memberGroup()).getAllByLabelText(/^设为队长：/)).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(setLeader).not.toHaveBeenCalled();
    expect(removeTeamMember).not.toHaveBeenCalled();
    expect(addTeamMember).not.toHaveBeenCalled();
    // leaderId 初值仍是现任队长：不会被「请选择团队 leader」拦下
    expect(screen.queryByText('请选择团队 leader')).not.toBeInTheDocument();
  });

  it('取消勾选现任 leader、剩余已选的首位是不可用成员 → leader 回落到可用的那位（不是看不见的那位）', async () => {
    // 成员顺序：编码助手（现任队长，可用）→ 导航员（不可用）→ 评审员（可用）
    const team = seedTeam({ ...EXISTING_TEAM, members: [MEMBER_1, MEMBER_OFF_1, MEMBER_2] });
    useAgentStore.setState({ members: [MEMBER_1, MEMBER_OFF_1, MEMBER_2] });
    const onClose = vi.fn();
    render(<TeamDialog editing={team} onClose={onClose} />);
    expect((leaderRadio('编码助手') as HTMLInputElement).checked).toBe(true);

    clickMember('编码助手'); // 取消勾选现任队长
    // 皇冠落到评审员（剩余已选里第一个**可用**的），徽标从「现任队长」变成「队长」
    expect((leaderRadio('评审员') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText('队长')).toBeInTheDocument();
    expect(screen.queryByText('现任队长')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(setLeader).toHaveBeenCalledTimes(1);
    expect(setLeader).toHaveBeenCalledWith('team-1', 'inst-2');
    // 取消勾选的编码助手被移出；被隐藏的导航员留在团队里
    expect(removeTeamMember).toHaveBeenCalledTimes(1);
    expect(removeTeamMember).toHaveBeenCalledWith('team-1', 'inst-1');
  });

  it('取消勾选现任 leader、剩余已选里没有可用成员 → leader 置空，提交被既有校验「请选择团队 leader」拦下', async () => {
    const team = seedTeam({ ...EXISTING_TEAM, members: [MEMBER_1, MEMBER_OFF_1, MEMBER_OFF_2] });
    useAgentStore.setState({ members: [MEMBER_1, MEMBER_OFF_1, MEMBER_OFF_2] });
    const onClose = vi.fn();
    render(<TeamDialog editing={team} onClose={onClose} />);

    clickMember('编码助手'); // 剩下的已选只有两名不可用成员（selected.size 仍是 2）
    expect(screen.queryByText('请选择团队 leader')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('请选择团队 leader')).toBeInTheDocument();
    // 不会把皇冠悄悄塞给不可用成员去提交
    expect(setLeader).not.toHaveBeenCalled();
    expect(removeTeamMember).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('「至少选择 2 名团队成员」数的仍是 selected（含被隐藏的成员）：两名成员里一名不可用，不改直接保存可通过', async () => {
    const team = seedTeam({ ...EXISTING_TEAM, members: [MEMBER_1, MEMBER_OFF_1] });
    useAgentStore.setState({ members: [MEMBER_1, MEMBER_OFF_1] });
    const onClose = vi.fn();
    render(<TeamDialog editing={team} onClose={onClose} />);
    // 候选行里只有一名可用成员，但团队确实有两名成员
    expect(within(memberGroup()).getAllByRole('checkbox')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('至少选择 2 名团队成员')).not.toBeInTheDocument();
    expect(removeTeamMember).not.toHaveBeenCalled();
  });
});

describe('TeamDialog — 预填初始成员与主 Agent（创建模式）', () => {
  it('传入 initialMemberIds 与 initialLeaderId 时，打开即勾选对应成员并标为队长，填名称可直接提交', async () => {
    const onClose = vi.fn();
    render(
      <TeamDialog
        initialMemberIds={['inst-1', 'inst-2']}
        initialLeaderId="inst-2"
        onClose={onClose}
      />,
    );

    const group = memberGroup();
    expect((within(group).getByLabelText('编码助手') as HTMLInputElement).checked).toBe(true);
    expect((within(group).getByLabelText('评审员') as HTMLInputElement).checked).toBe(true);
    expect((within(group).getByLabelText('测试员') as HTMLInputElement).checked).toBe(false);
    expect(leaderRadio('评审员').checked).toBe(true);
    expect(leaderRadio('编码助手').checked).toBe(false);
    expect(screen.getByText('队长')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '预填攻坚组' } });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(createTeam).toHaveBeenCalledWith('ws-1', {
      name: '预填攻坚组',
      iconEmoji: '👥',
      memberInstanceIds: ['inst-1', 'inst-2'],
      leaderInstanceId: 'inst-2',
    });
  });

  it('initialLeaderId 不在 initialMemberIds 内时自动回落首个有效成员，且过滤空串', async () => {
    const onClose = vi.fn();
    render(
      <TeamDialog
        initialMemberIds={['', '  ', 'inst-2', 'inst-3']}
        initialLeaderId="inst-1"
        onClose={onClose}
      />,
    );

    const group = memberGroup();
    expect((within(group).getByLabelText('编码助手') as HTMLInputElement).checked).toBe(false);
    expect((within(group).getByLabelText('评审员') as HTMLInputElement).checked).toBe(true);
    expect((within(group).getByLabelText('测试员') as HTMLInputElement).checked).toBe(true);
    expect(leaderRadio('评审员').checked).toBe(true);

    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '回落队长组' } });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(createTeam).toHaveBeenCalledWith('ws-1', {
      name: '回落队长组',
      iconEmoji: '👥',
      memberInstanceIds: ['inst-2', 'inst-3'],
      leaderInstanceId: 'inst-2',
    });
  });

  it('initialMemberIds 为空或全为空串时，忽略 initialLeaderId 且不选中任何成员', () => {
    render(
      <TeamDialog
        initialMemberIds={['', '  ']}
        initialLeaderId="inst-1"
        onClose={() => {}}
      />,
    );

    const group = memberGroup();
    expect((within(group).getByLabelText('编码助手') as HTMLInputElement).checked).toBe(false);
    expect((within(group).getByLabelText('评审员') as HTMLInputElement).checked).toBe(false);
    expect((within(group).getByLabelText('测试员') as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByText('队长')).not.toBeInTheDocument();
  });

  it('编辑态传入 editing 时忽略 initialMemberIds 与 initialLeaderId', () => {
    render(
      <TeamDialog
        editing={EXISTING_TEAM}
        initialMemberIds={['inst-2', 'inst-3']}
        initialLeaderId="inst-3"
        onClose={() => {}}
      />,
    );

    const group = memberGroup();
    expect((within(group).getByLabelText('编码助手') as HTMLInputElement).checked).toBe(true);
    expect((within(group).getByLabelText('评审员') as HTMLInputElement).checked).toBe(true);
    expect((within(group).getByLabelText('测试员') as HTMLInputElement).checked).toBe(false);
    expect(leaderRadio('编码助手').checked).toBe(true);
    expect(leaderRadio('测试员').checked).toBe(false);
  });
});
