// renderer/src/components/agent/MembersPanel.test.tsx
//
// v25 Task 12：AgentsView Tab 1「智能体成员」面板测试（spec §6.1）。
// 2026-10-22 卡片化流式布局：成员卡片 = icon emoji + 名称 + 模型 + ⭐默认会话标记
// + 状态徽标 + 说明（def.description 直出，空 →「暂无说明」占位）
// + 卡内 hover 操作（启动/停止、设为默认会话、编辑、移出工作空间）。
// 移出被 leader 守卫拦截时 alert blockedTeams 团队名（spec §7）。
//
// Mock 策略（momo-test-rules）：
//   - 子弹窗（MemberEditDialog）桩化，隔离 panel ↔ dialog 耦合，
//     聚焦按钮渲染与回调传递；
//   - store 为真实 zustand 实例，setState 注入状态与 action 桩（不 mock store 模块）；
//   - 成员操作全部走 store action（startMember/stopMember/removeMember/setDefaultAgent），
//     断言生产消费的字段（instanceId / workspaceId）。
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { AgentDefinition, Team, Workspace, WorkspaceAgentMember } from '../../ipc/types';

// ---- 子弹窗桩：占位渲染 + 暴露 onClose 触发点 ----
const editDialogMock = vi.fn();
vi.mock('./MemberEditDialog', () => ({
  MemberEditDialog: (props: {
    member: WorkspaceAgentMember;
    def: AgentDefinition;
    onClose: () => void;
  }) => {
    editDialogMock(props);
    return (
      <div data-testid="member-edit-dialog">
        <span>编辑成员：{props.def.name}</span>
        <button type="button" onClick={props.onClose}>close-edit-dialog</button>
      </div>
    );
  },
}));

// 统一配置弹窗桩：记录 mode / source，避免在面板测试里拉起整张表单
const configDialogMock = vi.fn();
vi.mock('./AgentConfigDialog', () => ({
  AgentConfigDialog: (props: { mode: string; source: string; onClose: () => void }) => {
    configDialogMock(props);
    return <div data-testid="agent-config-dialog">{`${props.mode}:${props.source}`}</div>;
  },
}));

// 延迟导入，确保 mock 已注册
const { MembersPanel } = await import('./MembersPanel');
const { useAgentStore } = await import('../../stores/agent.store');
const { useWorkspaceStore } = await import('../../stores/workspace.store');

const WS: Workspace = {
  id: 'ws-1',
  name: '测试工作空间',
  description: '',
  directoryPath: '/tmp/ws',
  gitInitialized: true,
  createdAt: '',
  ownerId: 'u',
  iconEmoji: '📁',
  defaultAgentInstanceId: 'inst-1',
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
  description: '根据需求实现代码并遵循项目规范',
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
  description: '',
  modelProviderId: 'p2',
  modelName: 'claude-sonnet',
};

/** 默认会话智能体（inst-1，运行中） */
const MEMBER_DEFAULT: WorkspaceAgentMember = {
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

/** 普通成员（inst-2，已停止） */
const MEMBER_NORMAL: WorkspaceAgentMember = {
  ...MEMBER_DEFAULT,
  instanceId: 'inst-2',
  agentDefinitionId: 'def-2',
  agentUserId: '@reviewer:local',
  agentName: '评审员',
  lastRunning: false,
};

// store action 桩
const loadMembersMock = vi.fn();
const startMemberMock = vi.fn();
const stopMemberMock = vi.fn();
const removeMemberMock = vi.fn();
const setDefaultAgentMock = vi.fn();

let confirmSpy: MockInstance<typeof window.confirm>;
let alertSpy: MockInstance<typeof window.alert>;

beforeEach(() => {
  editDialogMock.mockReset();
  configDialogMock.mockReset();
  loadMembersMock.mockReset().mockResolvedValue(undefined);
  startMemberMock.mockReset().mockResolvedValue(undefined);
  stopMemberMock.mockReset().mockResolvedValue(undefined);
  removeMemberMock.mockReset().mockResolvedValue({ ok: true });
  setDefaultAgentMock.mockReset().mockResolvedValue(undefined);

  useWorkspaceStore.setState({
    workspaces: [WS],
    activeWorkspaceId: 'ws-1',
    loading: false,
    error: null,
    setDefaultAgent: setDefaultAgentMock,
  });

  useAgentStore.setState({
    definitions: [DEF_1, DEF_2],
    members: [MEMBER_DEFAULT, MEMBER_NORMAL],
    teams: [] as Team[],
    builtinSuggestions: {},
    loading: false,
    error: null,
    loadDefinitions: vi.fn(),
    loadMembers: loadMembersMock,
    loadBuiltinSuggestions: vi.fn(),
    addMember: vi.fn(),
    removeMember: removeMemberMock,
    deleteDefinition: vi.fn(),
    updateMemberApiKey: vi.fn(),
    getMemberDeltas: vi.fn(),
    setMemberDeltas: vi.fn(),
    stopMember: stopMemberMock,
    startMember: startMemberMock,
    reset: vi.fn(),
  });

  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
  alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
});

afterEach(() => {
  confirmSpy.mockRestore();
  alertSpy.mockRestore();
});

async function renderLoaded(): Promise<void> {
  render(<MembersPanel />);
  await waitFor(() => {
    expect(loadMembersMock).toHaveBeenCalledWith('ws-1');
  });
}

/** 定位某成员所在的卡片容器（data-member-card），用于卡内按钮作用域查询 */
function cardOf(name: string): HTMLElement {
  const card = screen.getByText(name).closest<HTMLElement>('[data-member-card]');
  if (!card) throw new Error(`未找到成员卡片：${name}`);
  return card;
}

describe('MembersPanel — 成员卡片渲染', () => {
  it('挂载时按当前 workspace 加载成员列表', async () => {
    await renderLoaded();
    expect(loadMembersMock).toHaveBeenCalledWith('ws-1');
  });

  it('成员卡片渲染 icon emoji、名称、模型与状态徽标', async () => {
    await renderLoaded();
    // icon emoji + 名称
    expect(screen.getByText('编码助手')).toBeInTheDocument();
    expect(screen.getByText('评审员')).toBeInTheDocument();
    // 模型（次级文本）
    expect(screen.getByText('gpt-4o')).toBeInTheDocument();
    expect(screen.getByText('claude-sonnet')).toBeInTheDocument();
    // 状态：inst-1 运行中（Play）/ inst-2 已停止（Pause）——v2.1 P3 图标 lucide 化
    expect(screen.getByText('运行中')).toBeInTheDocument();
    expect(screen.getByText('已停止')).toBeInTheDocument();
  });

  it('卡片直出智能体说明（def.description），无需切资源库查看', async () => {
    await renderLoaded();
    // DEF_1 有说明 → 卡片正文直出
    expect(screen.getByText('根据需求实现代码并遵循项目规范')).toBeInTheDocument();
    // 整卡 title 悬停可见全文（截断不丢信息）
    expect(cardOf('编码助手')).toHaveAttribute('title', '根据需求实现代码并遵循项目规范');
  });

  it('空说明显示「暂无说明」占位且不带 title', async () => {
    await renderLoaded();
    // 仅 DEF_2（description 为空串）一张卡片出现占位
    expect(screen.getAllByText('暂无说明')).toHaveLength(1);
    expect(cardOf('评审员')).not.toHaveAttribute('title');
  });

  it('定义缺失的成员卡片显示「未知」与「暂无说明」，不崩', async () => {
    useAgentStore.setState({
      members: [
        { ...MEMBER_NORMAL, instanceId: 'inst-3', agentDefinitionId: 'def-missing' },
      ],
    });
    render(<MembersPanel />);
    await waitFor(() => {
      expect(loadMembersMock).toHaveBeenCalledWith('ws-1');
    });
    expect(screen.getByText('未知')).toBeInTheDocument();
    expect(screen.getByText('暂无说明')).toBeInTheDocument();
  });

  it('仅默认会话智能体显示 Star 标记；非默认成员提供「设为默认」按钮', async () => {
    await renderLoaded();
    // Star 标记唯一（inst-1 是 defaultAgentInstanceId，title 语义不变）
    expect(screen.getAllByTitle('默认会话智能体')).toHaveLength(1);
    // 非默认成员才有「设为默认」
    expect(screen.getByText('设为默认')).toBeInTheDocument();
  });

  it('空态：无成员时显示空态提示与「+ 新建智能体」入口', async () => {
    useAgentStore.setState({ members: [] });
    render(<MembersPanel />);
    await waitFor(() => {
      expect(loadMembersMock).toHaveBeenCalledWith('ws-1');
    });
    expect(screen.getByText('本工作空间暂无智能体成员')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ 新建智能体' })).toBeInTheDocument();
  });
});

describe('MembersPanel — 新建智能体入口接线（2026-12-03 统一弹窗）', () => {
  it('点「+ 新建智能体」→ 渲染 AgentConfigDialog（mode=create / source=agentView）', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: '+ 新建智能体' }));

    await waitFor(() => expect(configDialogMock).toHaveBeenCalledTimes(1));
    expect(configDialogMock.mock.calls[0]![0]).toMatchObject({
      mode: 'create',
      source: 'agentView',
    });
    expect(await screen.findByTestId('agent-config-dialog')).toHaveTextContent('create:agentView');
  });
});

describe('MembersPanel — 行内操作触发 store action', () => {
  it('运行中成员点「停止」→ stopMember(instanceId)', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByText('停止'));
    expect(stopMemberMock).toHaveBeenCalledWith('inst-1');
  });

  it('已停止成员点「启动」→ startMember(member, workspaceId)', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByText('启动'));
    expect(startMemberMock).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 'inst-2' }),
      'ws-1',
    );
  });

  it('非默认成员点「设为默认」→ workspace.store.setDefaultAgent(wsId, instanceId)', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByText('设为默认'));
    expect(setDefaultAgentMock).toHaveBeenCalledWith('ws-1', 'inst-2');
  });

  it('点「编辑」→ 渲染 MemberEditDialog（member + def 数据源为该行成员）', async () => {
    await renderLoaded();
    fireEvent.click(within(cardOf('编码助手')).getByText('编辑'));
    await waitFor(() => {
      expect(screen.getByTestId('member-edit-dialog')).toBeInTheDocument();
    });
    const props = editDialogMock.mock.calls[0]![0];
    expect(props.member.instanceId).toBe('inst-1');
    expect(props.member.agentDefinitionId).toBe('def-1');
    expect(props.def.id).toBe('def-1');
  });

  it('旧「更新密钥」「⚙ 调整能力」按钮已随弹窗合并移除', async () => {
    await renderLoaded();
    expect(screen.queryByText('更新密钥')).not.toBeInTheDocument();
    expect(screen.queryByText('⚙ 调整能力')).not.toBeInTheDocument();
  });

  it('关闭编辑弹窗 → loadMembers 刷新（setMemberDeltas 不内部刷新）', async () => {
    await renderLoaded();
    fireEvent.click(within(cardOf('编码助手')).getByText('编辑'));
    await waitFor(() => {
      expect(screen.getByTestId('member-edit-dialog')).toBeInTheDocument();
    });
    loadMembersMock.mockClear();
    fireEvent.click(screen.getByText('close-edit-dialog'));
    await waitFor(() => {
      expect(loadMembersMock).toHaveBeenCalledWith('ws-1');
    });
    expect(screen.queryByTestId('member-edit-dialog')).not.toBeInTheDocument();
  });
});

describe('MembersPanel — 移出工作空间（leader 守卫路径）', () => {
  it('确认后调用 removeMember(instanceId)', async () => {
    await renderLoaded();
    fireEvent.click(within(cardOf('评审员')).getByText('移出'));
    await waitFor(() => {
      expect(removeMemberMock).toHaveBeenCalledWith('inst-2');
    });
    expect(confirmSpy).toHaveBeenCalled();
  });

  it('confirm 取消 → 不调用 removeMember', async () => {
    confirmSpy.mockReturnValue(false);
    await renderLoaded();
    fireEvent.click(within(cardOf('评审员')).getByText('移出'));
    expect(removeMemberMock).not.toHaveBeenCalled();
  });

  it('被 leader 守卫拦截（ok:false）→ alert blockedTeams 团队名', async () => {
    removeMemberMock.mockResolvedValue({ ok: false, blockedTeams: ['攻坚组', '值班组'] });
    await renderLoaded();
    fireEvent.click(within(cardOf('评审员')).getByText('移出'));
    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalled();
    });
    const message = alertSpy.mock.calls[0]![0] as string;
    expect(message).toContain('攻坚组');
    expect(message).toContain('值班组');
    expect(message).toContain('评审员');
  });
});
