// renderer/src/components/im/SessionTargetCapsule.test.tsx
//
// 空会话顶栏对象胶囊快切测试（spec 2026-12-14 §3.3，Task 6，覆盖 W4 #8 存量 + builtin 锚点）：
//   1. builtin 空会话可切：展示 ChevronDown，点开 SessionLauncher(mode="switch")，当前项带对勾，
//      选另一个可用智能体或团队调 updateSessionTarget 并关闭浮层；停用插件智能体不出现
//   2. 消息拉取中（loadedMessageCount === undefined）不闪切态
//   3. 存量有消息会话（loadedMessageCount > 0 / lastMessageAt !== null）及 readOnly 会话只读，
//      无 ChevronDown，点击调 onOpenMembers 而不弹快切浮层
//   4. 任务执行会话（kind === 'task_execution'）也渲染只读胶囊（不可切换，点击调 onOpenMembers；
//      无成员无团队的委派跟踪会话仍返回 null）——2026-12-24 负责人反馈
//   5. 挂团 / 单成员 / 无团多人展示形态、currentTargetKey 推导、状态变化自动收起、失败不关
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import type {
  AgentDefinition,
  SessionMemberInfo,
  SessionSummary,
  Team,
  Workspace,
  WorkspaceAgentMember,
} from '../../ipc/types';
import { recordRecentPreset } from '../../lib/session-launcher-prefs';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useAgentStore } from '../../stores/agent.store';
import { useSessionStore } from '../../stores/session.store';
import { useUiStore } from '../../stores/ui.store';
import { SessionTargetCapsule } from './SessionTargetCapsule';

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

function makeDef(
  id: string,
  name: string,
  extra: Partial<AgentDefinition> = {},
): AgentDefinition {
  return {
    id,
    name,
    slug: id,
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: '',
    defaultTools: [],
    source: 'custom',
    description: `${name}说明`,
    iconEmoji: '🤖',
    defaultMcps: [],
    defaultSkills: [],
    workspaceId: null,
    modelProviderId: 'p1',
    modelName: 'gpt-4o',
    ...extra,
  };
}

function makeWsMember(
  instanceId: string,
  defId: string,
  agentName: string,
  extra: Partial<WorkspaceAgentMember> = {},
): WorkspaceAgentMember {
  return {
    instanceId,
    workspaceId: 'ws-1',
    agentDefinitionId: defId,
    agentUserId: `@${instanceId}:local`,
    agentName,
    iconEmoji: '🤖',
    hasApiKeyOverride: false,
    lastRunning: true,
    createdAt: '',
    ...extra,
  };
}

function makeSessionMember(
  instanceId: string,
  agentName: string,
  extra: Partial<SessionMemberInfo> = {},
): SessionMemberInfo {
  return {
    instanceId,
    agentName,
    iconEmoji: '🤖',
    lastRunning: true,
    isLeader: true,
    ...extra,
  };
}

function makeSession(extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    workspaceId: 'ws-1',
    title: '新会话',
    titleAuto: true,
    kind: 'chat',
    lastMessageAt: null,
    pinnedAt: null,
    groupId: null,
    groupName: null,
    sessionType: 'quick',
    teamId: null,
    teamName: null,
    delegationRole: null,
    readOnly: false,
    taskId: null,
    members: [makeSessionMember('inst-1', '通用助手', { iconEmoji: '🤖', isLeader: true })],
    ...extra,
  };
}

const DEF_BUILTIN = makeDef('general-assistant', '通用助手', {
  source: 'builtin',
  iconEmoji: '🤖',
});
const DEF_ARCH = makeDef('def-2', '架构师', { iconEmoji: '🏛️' });
const DEF_FE = makeDef('def-3', '前端工程师', { iconEmoji: '🎨' });
const DEF_PLUGIN_OFF = makeDef('def-off', '导航员', {
  source: 'plugin',
  unavailableReason: 'plugin_disabled',
  iconEmoji: '🧭',
});

const WS_MEMBER_1 = makeWsMember('inst-1', 'general-assistant', '通用助手', { iconEmoji: '🤖' });
const WS_MEMBER_2 = makeWsMember('inst-2', 'def-2', '架构师', { iconEmoji: '🏛️' });
const WS_MEMBER_3 = makeWsMember('inst-3', 'def-3', '前端工程师', { iconEmoji: '🎨' });
const WS_MEMBER_OFF = makeWsMember('inst-off', 'def-off', '导航员', {
  iconEmoji: '🧭',
  unavailableReason: 'plugin_disabled',
});

const TEAM_1: Team = {
  id: 'team-1',
  workspaceId: 'ws-1',
  name: '研发攻坚队',
  iconEmoji: '🚀',
  leaderInstanceId: 'inst-2',
  members: [WS_MEMBER_2, WS_MEMBER_3],
  createdAt: '',
};

const updateSessionTarget = vi.fn();
const loadMembers = vi.fn().mockResolvedValue(undefined);
const loadTeams = vi.fn().mockResolvedValue(undefined);
const loadDefinitions = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  localStorage.clear();
  updateSessionTarget.mockReset().mockResolvedValue(true);
  loadMembers.mockClear();
  loadTeams.mockClear();
  loadDefinitions.mockClear();

  useWorkspaceStore.setState({
    workspaces: [WS],
    activeWorkspaceId: WS.id,
    closedIds: [],
  });

  useAgentStore.setState({
    members: [WS_MEMBER_1, WS_MEMBER_2, WS_MEMBER_3, WS_MEMBER_OFF],
    teams: [TEAM_1],
    definitions: [DEF_BUILTIN, DEF_ARCH, DEF_FE, DEF_PLUGIN_OFF],
    loadMembers,
    loadTeams,
    loadDefinitions,
  });

  useSessionStore.setState({
    sessions: [],
    activeSessionId: 'sess-1',
    messagesBySession: new Map(),
    error: null,
    inputFocusTick: 0,
    updateSessionTarget,
  });

  useUiStore.getState().closeSessionLauncher();
});

describe('SessionTargetCapsule（spec 2026-12-14 §3.3）', () => {
  it('builtin 空会话可切：带下拉箭头、点开 switch 发起器并勾选当前项、切换智能体后关闭浮层', async () => {
    const onOpenMembers = vi.fn();
    const session = makeSession();
    render(
      <SessionTargetCapsule
        session={session}
        loadedMessageCount={0}
        onOpenMembers={onOpenMembers}
      />,
    );

    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveTextContent('🤖');
    expect(capsule).toHaveTextContent('通用助手');
    expect(capsule).toHaveAttribute('data-switchable', 'true');
    expect(capsule).toHaveAttribute('aria-expanded', 'false');
    expect(within(capsule).getByTestId('capsule-chevron')).toBeInTheDocument();

    // 点击展开单选快切发起器
    fireEvent.click(capsule);
    expect(onOpenMembers).not.toHaveBeenCalled();
    expect(capsule).toHaveAttribute('aria-expanded', 'true');

    const dialog = screen.getByRole('dialog', { name: '切换会话对象' });
    expect(dialog).toBeInTheDocument();
    // 插件总闸：已停用插件的智能体不出现
    expect(screen.queryByTestId('launcher-row-agent:inst-off')).not.toBeInTheDocument();
    // switch 模式无多选框
    expect(within(dialog).queryAllByRole('checkbox')).toHaveLength(0);

    // 当前命中的 builtin 通用助手带对勾标记
    const currentRow = screen.getByTestId('launcher-row-agent:inst-1');
    expect(within(currentRow).getByTestId('switch-current-check')).toBeInTheDocument();

    // 点击另一个可用智能体「架构师」→ 调 updateSessionTarget 并关闭浮层
    fireEvent.click(screen.getByTestId('launcher-row-agent:inst-2'));

    await waitFor(() => {
      expect(updateSessionTarget).toHaveBeenCalledWith('sess-1', {
        type: 'agent',
        instanceId: 'inst-2',
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
    });
  });

  it('空会话可从单智能体切换为团队并关闭浮层', async () => {
    const session = makeSession();
    render(
      <SessionTargetCapsule
        session={session}
        loadedMessageCount={0}
        onOpenMembers={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('session-target-capsule'));
    fireEvent.click(screen.getByTestId('launcher-row-team:team-1'));

    await waitFor(() => {
      expect(updateSessionTarget).toHaveBeenCalledWith('sess-1', {
        type: 'team',
        teamId: 'team-1',
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
    });
  });

  it('消息拉取中（loadedMessageCount === undefined）不闪切态，点击打开成员浮层', () => {
    const onOpenMembers = vi.fn();
    render(
      <SessionTargetCapsule
        session={makeSession({ lastMessageAt: null })}
        loadedMessageCount={undefined}
        onOpenMembers={onOpenMembers}
      />,
    );

    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    expect(within(capsule).queryByTestId('capsule-chevron')).not.toBeInTheDocument();

    fireEvent.click(capsule);
    expect(onOpenMembers).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
  });

  it('存量有消息会话只读（loadedMessageCount > 0）：无下拉箭头，点击调 onOpenMembers', () => {
    const onOpenMembers = vi.fn();
    render(
      <SessionTargetCapsule
        session={makeSession({ lastMessageAt: null })}
        loadedMessageCount={3}
        onOpenMembers={onOpenMembers}
      />,
    );

    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    expect(within(capsule).queryByTestId('capsule-chevron')).not.toBeInTheDocument();

    fireEvent.click(capsule);
    expect(onOpenMembers).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
  });

  it('存量有消息会话只读（lastMessageAt 非空）：即使 loadedMessageCount=0 也不可切', () => {
    const onOpenMembers = vi.fn();
    render(
      <SessionTargetCapsule
        session={makeSession({ lastMessageAt: 1700000000000 })}
        loadedMessageCount={0}
        onOpenMembers={onOpenMembers}
      />,
    );

    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    expect(within(capsule).queryByTestId('capsule-chevron')).not.toBeInTheDocument();

    fireEvent.click(capsule);
    expect(onOpenMembers).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
  });

  it('委派只读会话（readOnly=true）即使 0 消息也不可切，点击调 onOpenMembers', () => {
    const onOpenMembers = vi.fn();
    render(
      <SessionTargetCapsule
        session={makeSession({ readOnly: true, lastMessageAt: null })}
        loadedMessageCount={0}
        onOpenMembers={onOpenMembers}
      />,
    );

    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    expect(within(capsule).queryByTestId('capsule-chevron')).not.toBeInTheDocument();

    fireEvent.click(capsule);
    expect(onOpenMembers).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
  });

  it('团队任务执行会话（kind=task_execution、挂团）→ 渲染不可切换的团队胶囊，点击调 onOpenMembers、不弹快切浮层', () => {
    const onOpenMembers = vi.fn();
    render(
      <SessionTargetCapsule
        session={makeSession({
          kind: 'task_execution',
          sessionType: null,
          teamId: 'team-1',
          teamName: '研发攻坚队',
        })}
        loadedMessageCount={0}
        onOpenMembers={onOpenMembers}
      />,
    );
    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    expect(capsule).toHaveTextContent('研发攻坚队');
    expect(screen.queryByTestId('capsule-chevron')).not.toBeInTheDocument();
    fireEvent.click(capsule);
    expect(onOpenMembers).toHaveBeenCalledTimes(1);
    // 不弹快切浮层（不可切换态没有该浮层）
    expect(screen.queryByTestId('session-launcher')).not.toBeInTheDocument();
  });

  it('单智能体任务执行会话（kind=task_execution、无团）→ 显示主智能体名，点击调 onOpenMembers', () => {
    const onOpenMembers = vi.fn();
    render(
      <SessionTargetCapsule
        session={makeSession({ kind: 'task_execution', sessionType: null })}
        loadedMessageCount={0}
        onOpenMembers={onOpenMembers}
      />,
    );
    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    expect(capsule).toHaveTextContent('通用助手');
    fireEvent.click(capsule);
    expect(onOpenMembers).toHaveBeenCalledTimes(1);
  });

  it('无成员无团队的委派跟踪任务执行会话（kind=task_execution）仍返回 null', () => {
    const { container } = render(
      <SessionTargetCapsule
        session={makeSession({
          kind: 'task_execution',
          sessionType: null,
          members: [],
          readOnly: true,
          delegationRole: 'out',
        })}
        loadedMessageCount={0}
        onOpenMembers={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('挂团空会话展示团队图标 + 团队名、保留所属团队 title 并在快切列表勾选当前团队', () => {
    const session = makeSession({
      sessionType: 'collab',
      teamId: 'team-1',
      teamName: '研发攻坚队',
      members: [
        makeSessionMember('inst-2', '架构师', { iconEmoji: '🏛️', isLeader: true }),
        makeSessionMember('inst-3', '前端工程师', { iconEmoji: '🎨', isLeader: false }),
      ],
    });
    render(
      <SessionTargetCapsule
        session={session}
        loadedMessageCount={0}
        onOpenMembers={vi.fn()}
      />,
    );

    const capsule = screen.getByTitle('所属团队：研发攻坚队（本会话内的 agent 可使用团队附加能力）');
    expect(capsule).toHaveTextContent('研发攻坚队');
    expect(capsule.querySelector('svg')).toBeInTheDocument();
    expect(within(capsule).getByTestId('capsule-chevron')).toBeInTheDocument();

    fireEvent.click(capsule);
    const currentTeamRow = screen.getByTestId('launcher-row-team:team-1');
    expect(within(currentTeamRow).getByTestId('switch-current-check')).toBeInTheDocument();
  });

  it('无团多人会话展示叠放头像 + leaderName 等 N 人，并按规范化 members 键匹配当前项', () => {
    // 把该临时组合写入最近使用，验证 currentTargetKey 精准命中
    recordRecentPreset(WS.id, {
      kind: 'members',
      instanceIds: ['inst-3', 'inst-2'],
      leaderInstanceId: 'inst-2',
    });

    const session = makeSession({
      sessionType: 'collab',
      teamId: null,
      teamName: null,
      members: [
        makeSessionMember('inst-3', '前端工程师', { iconEmoji: '🎨', isLeader: false }),
        makeSessionMember('inst-2', '架构师', { iconEmoji: '🏛️', isLeader: true }),
      ],
    });
    render(
      <SessionTargetCapsule
        session={session}
        loadedMessageCount={0}
        onOpenMembers={vi.fn()}
      />,
    );

    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveTextContent('架构师 等 2 人');
    expect(capsule).toHaveTextContent('🏛️');
    expect(capsule).toHaveTextContent('🎨');

    fireEvent.click(capsule);
    const comboRow = screen.getByTestId('launcher-row-members:inst-2:inst-3');
    expect(within(comboRow).getByTestId('switch-current-check')).toBeInTheDocument();
  });

  it('快切浮层打开期间收到消息（loadedMessageCount 变 > 0）→ 自动关闭浮层', () => {
    const session = makeSession();
    const { rerender } = render(
      <SessionTargetCapsule
        session={session}
        loadedMessageCount={0}
        onOpenMembers={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('session-target-capsule'));
    expect(screen.getByRole('dialog', { name: '切换会话对象' })).toBeInTheDocument();

    rerender(
      <SessionTargetCapsule
        session={session}
        loadedMessageCount={1}
        onOpenMembers={vi.fn()}
      />,
    );
    expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
    expect(screen.getByTestId('session-target-capsule')).toHaveAttribute('data-switchable', 'false');
  });

  it('updateSessionTarget 失败时浮层保持打开并呈现错误提示', async () => {
    updateSessionTarget.mockImplementationOnce(async () => {
      useSessionStore.setState({ error: '已有消息的会话不支持更换成员' });
      return false;
    });

    render(
      <SessionTargetCapsule
        session={makeSession()}
        loadedMessageCount={0}
        onOpenMembers={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('session-target-capsule'));
    fireEvent.click(screen.getByTestId('launcher-row-agent:inst-2'));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('已有消息的会话不支持更换成员');
    });
    expect(screen.getByRole('dialog', { name: '切换会话对象' })).toBeInTheDocument();
  });

  it('全局新建会话发起器打开时自动收起局部快切浮层，避免双浮层叠放冲突（I-2）', async () => {
    render(
      <SessionTargetCapsule
        session={makeSession()}
        loadedMessageCount={0}
        onOpenMembers={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('session-target-capsule'));
    expect(screen.getByRole('dialog', { name: '切换会话对象' })).toBeInTheDocument();

    // 全局 SessionLauncher 打开
    act(() => {
      useUiStore.getState().openSessionLauncher({ anchorRect: null });
    });

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
    });
  });

  it('已关联任务（hasLinkedTask=true）的空会话不可切换对象，点击改为打开成员浮层（Minor #1）', () => {
    const onOpenMembers = vi.fn();
    render(
      <SessionTargetCapsule
        session={makeSession()}
        loadedMessageCount={0}
        hasLinkedTask
        onOpenMembers={onOpenMembers}
      />,
    );

    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    expect(within(capsule).queryByTestId('capsule-chevron')).not.toBeInTheDocument();

    fireEvent.click(capsule);
    expect(onOpenMembers).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
  });

  it('切目标回包时若已切换到其他激活会话，不误增 inputFocusTick（Minor #4）', async () => {
    let resolveTarget!: (ok: boolean) => void;
    updateSessionTarget.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveTarget = resolve;
        }),
    );

    render(
      <SessionTargetCapsule
        session={makeSession({ id: 'sess-1' })}
        loadedMessageCount={0}
        onOpenMembers={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('session-target-capsule'));
    fireEvent.click(screen.getByTestId('launcher-row-agent:inst-2'));

    // 在途期间切换到另一个会话
    act(() => {
      useSessionStore.setState({ activeSessionId: 'sess-other' });
    });
    await act(async () => {
      resolveTarget(true);
    });

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
    });
    expect(useSessionStore.getState().inputFocusTick).toBe(0);
  });
});

// ── 远端绑定会话的只读胶囊（远端会话 · 步 1 任务 11，设计 §9 第 1 项）──────────
// 「{节点名} · {工作空间名}」+ Monitor 12；无下拉箭头；点击打开成员浮层。
// 必须渲染在「无团队且无成员」的早退之前——远端会话正是这个形态（members 为空）。
describe('SessionTargetCapsule · 远端绑定会话的只读胶囊（任务 11，设计 §9 第 1 项）', () => {
  function makeRemoteSession(extra: Partial<SessionSummary> = {}): SessionSummary {
    return {
      id: 'sess-remote',
      workspaceId: 'ws-1',
      title: '#T-009 · → 办公机',
      titleAuto: false,
      kind: 'task_execution',
      lastMessageAt: 1700000000000,
      pinnedAt: null,
      groupId: null,
      groupName: null,
      sessionType: null,
      teamId: null,
      teamName: null,
      delegationRole: 'out',
      readOnly: false,
      taskId: 'T-9',
      members: [],
      remote: {
        origin: 'delegation',
        groupId: 'g-1',
        nodeId: 'node-abcd1234',
        nodeName: '办公机',
        workspaceName: '投标项目部',
        state: 'live',
        agents: [],
      },
      ...extra,
    };
  }

  it('远端会话渲染只读胶囊「办公机 · 投标项目部」，无下拉箭头，点击调 onOpenMembers、不调 updateSessionTarget', () => {
    const onOpenMembers = vi.fn();
    render(
      <SessionTargetCapsule
        session={makeRemoteSession()}
        loadedMessageCount={2}
        onOpenMembers={onOpenMembers}
      />,
    );

    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveTextContent('办公机 · 投标项目部');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    // 定值（§9 第 1 项）：Monitor 12 图标在场、无下拉箭头、高 24 / 圆角 6 / px 8
    expect(within(capsule).queryByTestId('capsule-chevron')).not.toBeInTheDocument();
    const icon = capsule.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon).toHaveAttribute('width', '12');
    expect(capsule.className).toContain('h-6');
    expect(capsule.className).toContain('rounded-md');
    expect(capsule.className).toContain('border-subtle');
    expect(capsule.className).toContain('bg-surface-2');
    expect(capsule.className).toContain('text-secondary');

    fireEvent.click(capsule);
    expect(onOpenMembers).toHaveBeenCalledTimes(1);
    expect(updateSessionTarget).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
  });

  it('nodeName 缺省 → 回落节点短 id（shortNodeId 掐头去尾）', () => {
    render(
      <SessionTargetCapsule
        session={makeRemoteSession({
          remote: {
            origin: 'delegation',
            groupId: 'g-1',
            nodeId: 'node-abcd1234wxyz',
            nodeName: null,
            workspaceName: '投标项目部',
            state: 'live',
            agents: [],
          },
        })}
        loadedMessageCount={2}
        onOpenMembers={vi.fn()}
      />,
    );
    // shortNodeId('node-abcd1234wxyz') = 前 4 位 + … + 后 4 位
    expect(screen.getByTestId('session-target-capsule')).toHaveTextContent('node…wxyz · 投标项目部');
  });

  it('kind=chat 的空远端会话（直接新建）同样只读：不可切换、无下拉箭头', () => {
    render(
      <SessionTargetCapsule
        session={makeRemoteSession({ kind: 'chat', lastMessageAt: null })}
        loadedMessageCount={0}
        onOpenMembers={vi.fn()}
      />,
    );
    const capsule = screen.getByTestId('session-target-capsule');
    expect(capsule).toHaveAttribute('data-switchable', 'false');
    expect(within(capsule).queryByTestId('capsule-chevron')).not.toBeInTheDocument();
    // 点击打开成员浮层（不弹快切菜单）
    fireEvent.click(capsule);
    expect(screen.queryByRole('dialog', { name: '切换会话对象' })).not.toBeInTheDocument();
  });
});
