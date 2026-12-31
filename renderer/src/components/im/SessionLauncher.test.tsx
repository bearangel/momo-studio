// renderer/src/components/im/SessionLauncher.test.tsx
//
// 统一会话发起器核心组件测试（spec 2026-12-14 §3.2 & 附录 A 裁定 D1–D3，Task 4）：
//   1. 默认态与分段切换（聚焦、推荐补齐、Tab 循环、分组归组提示）
//   2. 单选直达（智能体 / 团队 / 临时组合、键盘 Enter、失败不关）
//   3. 跨类型模糊搜索（分段降淡、总数含有效临时组合、高亮、>10 截断提示）
//   4. 常用置顶（图钉阻止冒泡、满 6 条上限提示）
//   5. 多选协作、已选胶囊带、主 Agent 切换与顺延、自定义标题双路径（D2）与多选态点团队/组合直达（D3）
//   6. 多选「存为团队…」（D1）原地打开 TeamDialog、Esc 层级隔离、建团后切团队页签并高亮
//   7. 未加入定义折叠（迁移自 CollabSessionDialog.test.tsx）+ 插件总闸过滤 + NO_AVAILABLE_MEMBERS_LEAD
//   8. 底缘拖拽调高 + 双击重置 + 小视口钳制不覆写存储值（Review Focus #2）
//   9. mode="switch" 单选快切版（340px 宽、无多选/标题/拖拽、当前项对勾、onPickTarget）
//  10. Esc 两级退出与点击外部遮罩关闭
//  12. 「运行在」选择（远端会话 · 步 3）：create 模式渲染 / switch 不渲染、菜单候选、
//      提示行（定值 10）、关闭重开回「本机」、远端提交分支（createRemoteSession）与失败错误行
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentDefinition, Team, Workspace, WorkspaceAgentMember } from '../../ipc/types';
import {
  recordRecentPreset,
  togglePinnedPreset,
  loadLauncherPrefs,
} from '../../lib/session-launcher-prefs';
import { LAUNCHER_HEIGHT_DEFAULT, useUiStore } from '../../stores/ui.store';
import { useSessionStore } from '../../stores/session.store';
import { useAgentStore } from '../../stores/agent.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { SessionLauncher } from './SessionLauncher';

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
  description = '',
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
    description,
    iconEmoji: '🤖',
    defaultMcps: [],
    defaultSkills: [],
    workspaceId: null,
    modelProviderId: 'p1',
    modelName: 'gpt-4o',
    ...extra,
  };
}

function makeMember(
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

const DEF_1 = makeDef('def-1', '通用助手', '日常问答与脚本执行', { iconEmoji: '🤖' });
const DEF_2 = makeDef('def-2', '架构师', '系统拆分与技术评审', { iconEmoji: '🏛️' });
const DEF_3 = makeDef('def-3', '前端工程师', '界面与交互实现', { iconEmoji: '🎨' });
const DEF_4 = makeDef('def-4', '代码审查专家', '安全漏洞与并发审查', { iconEmoji: '🔍' });
const DEF_UNJOINED = makeDef('def-unjoined', '法务合规', '合同条款审查', { iconEmoji: '⚖️' });
const DEF_OFF = makeDef('def-off', '导航员', '代码图谱分析', {
  source: 'plugin',
  unavailableReason: 'plugin_disabled',
});

const MEMBER_1 = makeMember('inst-1', 'def-1', '通用助手', { iconEmoji: '🤖', lastRunning: true });
const MEMBER_2 = makeMember('inst-2', 'def-2', '架构师', { iconEmoji: '🏛️', lastRunning: true });
const MEMBER_3 = makeMember('inst-3', 'def-3', '前端工程师', { iconEmoji: '🎨', lastRunning: false });
const MEMBER_4 = makeMember('inst-4', 'def-4', '代码审查专家', { iconEmoji: '🔍', lastRunning: true });
const MEMBER_OFF = makeMember('inst-off', 'def-off', '导航员', {
  iconEmoji: '🧭',
  lastRunning: true,
  unavailableReason: 'plugin_disabled',
});

const TEAM_1: Team = {
  id: 'team-1',
  workspaceId: 'ws-1',
  name: '研发攻坚队',
  iconEmoji: '🚀',
  leaderInstanceId: 'inst-2',
  members: [MEMBER_2, MEMBER_3],
  createdAt: '',
};

const TEAM_2: Team = {
  id: 'team-2',
  workspaceId: 'ws-1',
  name: '标书审查组',
  iconEmoji: '📋',
  leaderInstanceId: 'inst-4',
  members: [MEMBER_4, MEMBER_1],
  createdAt: '',
};

const loadMembers = vi.fn();
const loadTeams = vi.fn();
const loadDefinitions = vi.fn();
const addMember = vi.fn();
const createTeam = vi.fn();
const createCollabSession = vi.fn();

const originalInnerHeight = window.innerHeight;
const originalInnerWidth = window.innerWidth;

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height });
}

/**
 * 给面板节点钉一个实测渲染高度，模拟真实浏览器里 getBoundingClientRect 的读数
 * （jsdom 不做布局，读数恒为 0——生产代码把 0 当「量不到」回落到视口钳制后的上限）。
 * 同一节点重复调用只更新读数（模拟拖拽后内容撑满新上限）。
 */
function mockPanelHeight(panel: HTMLElement, height: number): void {
  vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 88,
    width: 540,
    height,
    top: 88,
    right: 540,
    bottom: 88 + height,
    left: 0,
    toJSON: () => ({}),
  });
}

beforeEach(() => {
  localStorage.clear();
  setViewport(1280, 900);

  loadMembers.mockReset().mockResolvedValue(undefined);
  loadTeams.mockReset().mockResolvedValue(undefined);
  loadDefinitions.mockReset().mockResolvedValue(undefined);
  addMember.mockReset().mockResolvedValue(
    makeMember('inst-unjoined', 'def-unjoined', '法务合规', { iconEmoji: '⚖️' }),
  );
  createTeam.mockReset();
  createCollabSession.mockReset().mockResolvedValue(true);

  useWorkspaceStore.setState({
    workspaces: [WS],
    activeWorkspaceId: 'ws-1',
    loading: false,
    error: null,
  });

  useAgentStore.setState({
    definitions: [DEF_1, DEF_2, DEF_3, DEF_4],
    members: [MEMBER_1, MEMBER_2, MEMBER_3, MEMBER_4],
    teams: [TEAM_1, TEAM_2],
    builtinSuggestions: {},
    loading: false,
    error: null,
    loadDefinitions,
    loadMembers,
    loadBuiltinSuggestions: vi.fn(),
    addMember,
    removeMember: vi.fn(),
    deleteDefinition: vi.fn(),
    updateMemberApiKey: vi.fn(),
    getMemberDeltas: vi.fn(),
    setMemberDeltas: vi.fn(),
    stopMember: vi.fn(),
    startMember: vi.fn(),
    loadTeams,
    createTeam,
    renameTeam: vi.fn(),
    deleteTeam: vi.fn(),
    setLeader: vi.fn(),
    addTeamMember: vi.fn(),
    removeTeamMember: vi.fn(),
    listTeamCapabilities: vi.fn().mockResolvedValue({ skills: [], mcps: [] }),
    addTeamCapability: vi.fn(),
    removeTeamCapability: vi.fn(),
    reset: vi.fn(),
  });

  useSessionStore.setState({
    error: null,
    createCollabSession,
  });

  useUiStore.setState({
    launcherHeight: LAUNCHER_HEIGHT_DEFAULT,
  });
});

afterEach(() => {
  setViewport(originalInnerWidth, originalInnerHeight);
  vi.restoreAllMocks();
});

describe('SessionLauncher — 1. 默认态与分段切换', () => {
  it('open=false 时不渲染任何内容', () => {
    render(<SessionLauncher open={false} onClose={() => {}} />);
    expect(screen.queryByTestId('session-launcher')).not.toBeInTheDocument();
  });

  it('打开时自动聚焦搜索框，渲染 Segmented 三项「推荐 / 团队 N / 智能体 N」', () => {
    render(<SessionLauncher open onClose={() => {}} />);
    const input = screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…');
    expect(input).toHaveFocus();

    const radiogroup = screen.getByRole('radiogroup', { name: '发起器分类' });
    const radios = within(radiogroup).getAllByRole('radio');
    expect(radios).toHaveLength(3);
    expect(radios[0]).toHaveTextContent('推荐');
    expect(radios[0]).toHaveAttribute('aria-checked', 'true');
    expect(radios[1]).toHaveTextContent('团队 2');
    expect(radios[2]).toHaveTextContent('智能体 4');
  });

  it('打开时即使 members / teams / definitions 非空，也无条件后台静默刷新以同步最新插件可用性（I-1）', async () => {
    // store 已有非空缓存数据
    expect(useAgentStore.getState().members.length).toBeGreaterThan(0);
    expect(useAgentStore.getState().teams.length).toBeGreaterThan(0);
    expect(useAgentStore.getState().definitions.length).toBeGreaterThan(0);

    const { rerender } = render(<SessionLauncher open={false} onClose={() => {}} />);
    expect(loadMembers).not.toHaveBeenCalled();
    expect(loadTeams).not.toHaveBeenCalled();
    expect(loadDefinitions).not.toHaveBeenCalled();

    // open 从 false → true 时立即后台刷新三份数据
    rerender(<SessionLauncher open onClose={() => {}} />);
    await waitFor(() => {
      expect(loadMembers).toHaveBeenCalledWith('ws-1');
      expect(loadTeams).toHaveBeenCalledWith('ws-1');
      expect(loadDefinitions).toHaveBeenCalledWith('ws-1');
    });
  });

  it('打开时若 members / teams / definitions 为空，补调对应加载动作', async () => {
    useAgentStore.setState({ members: [], teams: [], definitions: [] });
    render(<SessionLauncher open onClose={() => {}} />);
    await waitFor(() => {
      expect(loadMembers).toHaveBeenCalledWith('ws-1');
      expect(loadTeams).toHaveBeenCalledWith('ws-1');
      expect(loadDefinitions).toHaveBeenCalledWith('ws-1');
    });
  });

  it('推荐页按「常用 → 最近使用 → 不足 7 行补齐」顺序渲染，且 definitions 为空时仍显示 agentName', () => {
    togglePinnedPreset('ws-1', { kind: 'agent', instanceId: 'inst-2' }, 100);
    recordRecentPreset('ws-1', { kind: 'team', teamId: 'team-1' }, 200);
    useAgentStore.setState({ definitions: [] });

    render(<SessionLauncher open onClose={() => {}} />);
    const list = screen.getByTestId('launcher-list');
    const text = list.textContent ?? '';

    expect(text.indexOf('常用')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('最近使用')).toBeGreaterThan(text.indexOf('常用'));
    expect(text.indexOf('架构师')).toBeLessThan(text.indexOf('研发攻坚队'));
    // 不足 7 条顺延补齐团队（team-2）与智能体（inst-1, inst-3, inst-4）
    expect(screen.getByText('标书审查组')).toBeInTheDocument();
    expect(screen.getByText('通用助手')).toBeInTheDocument();
    expect(screen.queryByText('@inst-2:local')).not.toBeInTheDocument();
  });

  it('空搜索态按 Tab 循环切换分段：推荐 → 团队 → 智能体 → 推荐', () => {
    render(<SessionLauncher open onClose={() => {}} />);
    const input = screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…');

    fireEvent.keyDown(input, { key: 'Tab' });
    expect(screen.getByRole('radio', { name: /团队/ })).toHaveAttribute('aria-checked', 'true');

    fireEvent.keyDown(input, { key: 'Tab' });
    expect(screen.getByRole('radio', { name: /智能体/ })).toHaveAttribute('aria-checked', 'true');

    fireEvent.keyDown(input, { key: 'Tab' });
    expect(screen.getByRole('radio', { name: '推荐' })).toHaveAttribute('aria-checked', 'true');
  });

  it('分组右键透传 targetGroupId / targetGroupName 时顶部显示归组提示并透传 groupId', async () => {
    const onClose = vi.fn();
    render(
      <SessionLauncher
        open
        targetGroupId="grp-1"
        targetGroupName="研发组"
        onClose={onClose}
      />,
    );
    expect(screen.getByText('将归入分组：研发组')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('launcher-row-agent:inst-1'));
    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith(
        'ws-1',
        undefined,
        { type: 'agent', instanceId: 'inst-1' },
        'grp-1',
      ),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('SessionLauncher — 2. 单选直达与失败路径', () => {
  it('点击独立智能体行直接调 createCollabSession(agent) 并关闭', async () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    fireEvent.click(screen.getByTestId('launcher-row-agent:inst-2'));

    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith('ws-1', undefined, {
        type: 'agent',
        instanceId: 'inst-2',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('键盘 ArrowDown + Enter 直接发起高亮目标并关闭', async () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    const input = screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…');

    // 推荐页无 pinned/recent 时，补齐顺序：team-1, team-2, inst-1, inst-2...
    // 默认高亮第 0 条（team-1），ArrowDown 后高亮第 1 条（team-2）
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith('ws-1', undefined, {
        type: 'team',
        teamId: 'team-2',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('点击团队行调 createCollabSession(team) 并关闭', async () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    fireEvent.click(screen.getByTestId('launcher-row-team:team-1'));

    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith('ws-1', undefined, {
        type: 'team',
        teamId: 'team-1',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('点击临时组合行调 createCollabSession(members) 并关闭', async () => {
    togglePinnedPreset(
      'ws-1',
      { kind: 'members', instanceIds: ['inst-2', 'inst-3'], leaderInstanceId: 'inst-2' },
      100,
    );
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);

    fireEvent.click(screen.getByTestId('launcher-row-members:inst-2:inst-3'));
    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith('ws-1', undefined, {
        type: 'members',
        instanceIds: ['inst-2', 'inst-3'],
        leaderInstanceId: 'inst-2',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('createCollabSession 返回 false 时显示 store 错误且不关闭', async () => {
    createCollabSession.mockImplementation(async () => {
      useSessionStore.setState({ error: '目标成员不可用' });
      return false;
    });
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    fireEvent.click(screen.getByTestId('launcher-row-agent:inst-1'));

    expect(await screen.findByText('目标成员不可用')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('SessionLauncher — 3. 跨类型模糊搜索（裁定 D3）', () => {
  it('输入关键词后分段降淡、总数含有效临时组合、跨类型匹配且高亮', () => {
    togglePinnedPreset(
      'ws-1',
      { kind: 'members', instanceIds: ['inst-2', 'inst-3'], leaderInstanceId: 'inst-2' },
      100,
    );
    render(<SessionLauncher open onClose={() => {}} />);

    const input = screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…');
    fireEvent.change(input, { target: { value: '审' } });

    // 分段控件降淡
    const seg = screen.getByRole('radiogroup', { name: '发起器分类' });
    expect(seg.className).toContain('opacity-45');
    // 总数 = 2 团队 + 4 智能体 + 1 有效临时组合 = 7
    expect(screen.getByText('在全部 7 项里搜')).toBeInTheDocument();

    // 跨类型命中：代码审查专家（agent）、标书审查组（team）、架构师（描述含"评审"）
    expect(screen.getByTestId('launcher-row-agent:inst-4')).toBeInTheDocument();
    expect(screen.getByTestId('launcher-row-team:team-2')).toBeInTheDocument();
    expect(screen.getByTestId('launcher-row-agent:inst-2')).toBeInTheDocument();

    // 命中字符高亮（<mark>）
    const marks = screen.getByTestId('launcher-list').querySelectorAll('mark');
    expect(marks.length).toBeGreaterThanOrEqual(3);
    expect(marks[0]).toHaveTextContent('审');
  });

  it('搜索命中有效临时组合行', () => {
    togglePinnedPreset(
      'ws-1',
      { kind: 'members', instanceIds: ['inst-2', 'inst-3'], leaderInstanceId: 'inst-2' },
      100,
    );
    render(<SessionLauncher open onClose={() => {}} />);
    const input = screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…');
    fireEvent.change(input, { target: { value: '架构师 前端' } });

    expect(screen.getByTestId('launcher-row-members:inst-2:inst-3')).toBeInTheDocument();
  });

  it('超过 10 条命中时显示前 10 条与截断提示', () => {
    const manyDefs = Array.from({ length: 12 }, (_, i) =>
      makeDef(`def-x-${i}`, `助手 ${i + 1}`, '通用协助'),
    );
    const manyMembers = manyDefs.map((d, i) => makeMember(`inst-x-${i}`, d.id, d.name));
    useAgentStore.setState({ definitions: manyDefs, members: manyMembers, teams: [] });

    render(<SessionLauncher open onClose={() => {}} />);
    const input = screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…');
    fireEvent.change(input, { target: { value: '助手' } });

    const rows = screen
      .getByTestId('launcher-list')
      .querySelectorAll('[data-testid^="launcher-row-"]');
    expect(rows).toHaveLength(10);
    expect(screen.getByText('显示前 10 条，继续输入以缩小范围')).toBeInTheDocument();
  });
});

describe('SessionLauncher — 4. 常用置顶', () => {
  it('点击行尾图钉切换置顶并阻止冒泡不建会', () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);

    const pinBtn = screen.getByRole('button', { name: '置顶 架构师' });
    fireEvent.click(pinBtn);

    expect(createCollabSession).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(loadLauncherPrefs('ws-1').pinned.map((p) => p.key)).toContain('agent:inst-2');
    expect(screen.getByRole('button', { name: '取消置顶 架构师' })).toBeInTheDocument();

    // 再次点击取消置顶
    fireEvent.click(screen.getByRole('button', { name: '取消置顶 架构师' }));
    expect(loadLauncherPrefs('ws-1').pinned).toHaveLength(0);
  });

  it('已满 6 条再置顶时提示上限且不挤掉已有项', () => {
    const defs = Array.from({ length: 7 }, (_, i) => makeDef(`d-${i}`, `成员 ${i + 1}`));
    const mems = defs.map((d, i) => makeMember(`m-${i}`, d.id, d.name));
    useAgentStore.setState({ definitions: defs, members: mems, teams: [] });
    for (let i = 0; i < 6; i++) {
      togglePinnedPreset('ws-1', { kind: 'agent', instanceId: `m-${i}` }, i + 1);
    }

    render(<SessionLauncher open onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '置顶 成员 7' }));

    expect(screen.getByText('常用最多置顶 6 项，请先取消一项')).toBeInTheDocument();
    expect(loadLauncherPrefs('ws-1').pinned).toHaveLength(6);
    expect(loadLauncherPrefs('ws-1').pinned.some((p) => p.key === 'agent:m-6')).toBe(false);
  });
});

describe('SessionLauncher — 5. 多选协作、已选胶囊带与自定义标题（D2 & D3）', () => {
  it('点勾选框进入多选态，支持胶囊切主 Agent 与移出顺延', async () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    fireEvent.click(screen.getByRole('radio', { name: /智能体/ }));

    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 通用助手' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 架构师' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 前端工程师' }));

    const band = screen.getByTestId('launcher-selected-band');
    expect(within(band).getByText('点胶囊设为主 Agent')).toBeInTheDocument();
    expect(screen.getByText('已选 3 人 · 主 Agent 通用助手')).toBeInTheDocument();

    // 点胶囊主体把主 Agent 切给架构师
    fireEvent.click(within(band).getByRole('button', { name: '设 架构师 为主 Agent' }));
    expect(screen.getByText('已选 3 人 · 主 Agent 架构师')).toBeInTheDocument();

    // 移出当前主 Agent（架构师）→ 自动顺延给剩余首位（通用助手）
    fireEvent.click(within(band).getByRole('button', { name: '移出 架构师' }));
    expect(screen.getByText('已选 2 人 · 主 Agent 通用助手')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /发起协作 \(2\)/ }));
    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith('ws-1', undefined, {
        type: 'members',
        instanceIds: ['inst-1', 'inst-3'],
        leaderInstanceId: 'inst-1',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('空搜索态按 Space 在智能体行进入多选态', () => {
    render(<SessionLauncher open onClose={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: /智能体/ }));
    const input = screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…');

    // 智能体页第 0 项为默认智能体「通用助手」
    fireEvent.keyDown(input, { key: ' ' });
    expect(screen.getByTestId('launcher-selected-band')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '勾选 通用助手' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByRole('button', { name: /发起会话 \(1\)/ })).toBeInTheDocument();
  });

  it('单选态先展开自定义标题并输入，再勾选成员进入多选态：标题保持展开并随多选提交', async () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: /自定义标题/ }));
    const titleInput = screen.getByLabelText('会话标题');
    fireEvent.change(titleInput, { target: { value: '接口重构专项' } });

    fireEvent.click(screen.getByRole('radio', { name: /智能体/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 架构师' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 前端工程师' }));

    expect(screen.getByLabelText('会话标题')).toHaveValue('接口重构专项');
    fireEvent.click(screen.getByRole('button', { name: /发起协作 \(2\)/ }));

    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith('ws-1', '接口重构专项', {
        type: 'members',
        instanceIds: ['inst-2', 'inst-3'],
        leaderInstanceId: 'inst-2',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('裁定 D2：直接在多选态下点击分段条右侧「自定义标题 ▸」展开并提交标题', async () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    fireEvent.click(screen.getByRole('radio', { name: /智能体/ }));

    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 架构师' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 代码审查专家' }));

    // 多选态下分段条右侧出现自定义标题开关
    const filterBar = screen.getByTestId('launcher-filter-bar');
    fireEvent.click(within(filterBar).getByRole('button', { name: /自定义标题/ }));

    const titleInput = screen.getByLabelText('会话标题');
    fireEvent.change(titleInput, { target: { value: '安全评审会' } });
    fireEvent.click(screen.getByRole('button', { name: /发起协作 \(2\)/ }));

    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith('ws-1', '安全评审会', {
        type: 'members',
        instanceIds: ['inst-2', 'inst-4'],
        leaderInstanceId: 'inst-2',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('裁定 D3：多选态下点击团队行或临时组合行直接以该现成班底发起并关闭', async () => {
    togglePinnedPreset(
      'ws-1',
      { kind: 'members', instanceIds: ['inst-1', 'inst-4'], leaderInstanceId: 'inst-1' },
      100,
    );
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);

    // 勾选架构师进入多选态
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 架构师' }));
    expect(screen.getByTestId('launcher-selected-band')).toBeInTheDocument();

    // 点击团队行直接以该团队发起
    fireEvent.click(screen.getByTestId('launcher-row-team:team-1'));
    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith('ws-1', undefined, {
        type: 'team',
        teamId: 'team-1',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);

    // 重新测试点击临时组合行
    createCollabSession.mockClear();
    onClose.mockClear();
    fireEvent.click(screen.getByTestId('launcher-row-members:inst-1:inst-4'));
    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith('ws-1', undefined, {
        type: 'members',
        instanceIds: ['inst-1', 'inst-4'],
        leaderInstanceId: 'inst-1',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('SessionLauncher — 6. 多选「存为团队…」（裁定 D1）与 Esc 层级', () => {
  it('勾 ≥2 人点「存为团队…」原地打开 TeamDialog 预填成员与主 Agent；建团成功清空多选、切团队页并高亮新团', async () => {
    const newTeam: Team = {
      id: 'team-new',
      workspaceId: 'ws-1',
      name: '前端联调组',
      iconEmoji: '👥',
      leaderInstanceId: 'inst-3',
      members: [MEMBER_2, MEMBER_3],
      createdAt: '',
    };
    createTeam.mockImplementation(async () => {
      useAgentStore.setState((s) => ({ teams: [...s.teams, newTeam] }));
      return newTeam;
    });

    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    fireEvent.click(screen.getByRole('radio', { name: /智能体/ }));

    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 架构师' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 前端工程师' }));
    // 主 Agent 设为前端工程师
    fireEvent.click(screen.getByRole('button', { name: '设 前端工程师 为主 Agent' }));

    fireEvent.click(screen.getByRole('button', { name: '存为团队…' }));

    const dialog = screen.getByRole('dialog', { name: '新建团队' });
    expect(dialog).toBeInTheDocument();
    // 预填校验：架构师 & 前端工程师已勾选，队长为前端工程师
    expect(within(dialog).getByRole('checkbox', { name: '架构师' })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: '前端工程师' })).toBeChecked();
    expect(within(dialog).getByRole('radio', { name: '设为队长：前端工程师' })).toBeChecked();

    // 填写名称提交建团
    fireEvent.change(within(dialog).getByLabelText('名称'), { target: { value: '前端联调组' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '创建' }));

    await waitFor(() => expect(createTeam).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '新建团队' })).not.toBeInTheDocument());

    // 清空多选、刷新团队、切到「团队」页签、高亮新团、发起器不关闭
    expect(onClose).not.toHaveBeenCalled();
    expect(loadTeams).toHaveBeenCalledWith('ws-1');
    expect(screen.queryByTestId('launcher-selected-band')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /团队/ })).toHaveAttribute('aria-checked', 'true');
    const newRow = screen.getByTestId('launcher-row-team:team-new');
    expect(newRow).toHaveAttribute('data-active', 'true');

    // 紧接着按 Enter 直接以新团队发起带 team_id 的会话并关闭
    fireEvent.keyDown(window, { key: 'Enter' });
    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith('ws-1', undefined, {
        type: 'team',
        teamId: 'team-new',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('团队页无可用团队时提供原地「新建团队」按钮并打开 TeamDialog', () => {
    useAgentStore.setState({ teams: [] });
    render(<SessionLauncher open onClose={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: /团队/ }));

    expect(screen.getByText('当前工作空间暂无可用团队')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '新建团队' }));
    expect(screen.getByRole('dialog', { name: '新建团队' })).toBeInTheDocument();
  });

  it('TeamDialog 打开时按 Esc 只关闭 TeamDialog，不关闭 SessionLauncher', () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    fireEvent.click(screen.getByRole('radio', { name: /智能体/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 架构师' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 前端工程师' }));
    fireEvent.click(screen.getByRole('button', { name: '存为团队…' }));

    expect(screen.getByRole('dialog', { name: '新建团队' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    expect(screen.queryByRole('dialog', { name: '新建团队' })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('session-launcher')).toBeInTheDocument();
  });
});

describe('SessionLauncher — 7. 未加入定义折叠与插件总闸（迁移自 CollabSessionDialog.test.tsx）', () => {
  it('智能体页底行折叠展示未加入定义，展开后可点「+ 加入」调 addMember；停用插件定义与成员均不出现', async () => {
    let resolveAdd: (m: WorkspaceAgentMember) => void = () => {};
    addMember.mockImplementation(
      () => new Promise<WorkspaceAgentMember>((r) => { resolveAdd = r; }),
    );

    useAgentStore.setState({
      definitions: [DEF_1, DEF_UNJOINED, DEF_OFF],
      members: [MEMBER_1, MEMBER_OFF],
      teams: [],
    });

    render(<SessionLauncher open onClose={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: /智能体/ }));

    // 不可用成员与定义不出现
    expect(screen.queryByText('导航员')).not.toBeInTheDocument();

    // 折叠行只计可用的未加入定义（N=1，不含 DEF_OFF）
    const toggleBtn = screen.getByRole('button', {
      name: /另有 1 个已启用、未加入本工作空间的智能体/,
    });
    expect(toggleBtn).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '加入 法务合规' })).not.toBeInTheDocument();

    fireEvent.click(toggleBtn);
    const joinBtn = screen.getByRole('button', { name: '加入 法务合规' });
    fireEvent.click(joinBtn);
    expect(addMember).toHaveBeenCalledWith('ws-1', 'def-unjoined');
    expect(await screen.findByText('加入中…')).toBeInTheDocument();
    expect(joinBtn).toBeDisabled();

    const joinedMember = makeMember('inst-unjoined', 'def-unjoined', '法务合规');
    resolveAdd(joinedMember);
    await waitFor(() => {
      useAgentStore.setState((s) => ({ members: [...s.members, joinedMember] }));
    });
    await waitFor(() =>
      expect(screen.getByTestId('launcher-row-agent:inst-unjoined')).toBeInTheDocument(),
    );
  });

  it('成员全部不可用且无可加入定义时使用 NO_AVAILABLE_MEMBERS_LEAD（源码不写硬编码字面量）', () => {
    useAgentStore.setState({
      definitions: [DEF_OFF],
      members: [MEMBER_OFF],
      teams: [],
    });
    render(<SessionLauncher open onClose={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: /智能体/ }));

    expect(
      screen.getByText('当前工作空间无可用智能体，请先到「智能体」页添加'),
    ).toBeInTheDocument();

    const src = fs.readFileSync(path.resolve(__dirname, 'SessionLauncher.tsx'), 'utf-8');
    expect(src).toContain('NO_AVAILABLE_MEMBERS_LEAD');
    expect(src).not.toContain('当前工作空间无可用智能体');
  });
});

describe('SessionLauncher — 8. 底缘拖拽调高 + 双击重置 + 小视口钳制（Review Focus #2）', () => {
  it('向下拖拽 120px 松手提交 setLauncherHeight(640)，双击重置为 520', () => {
    setViewport(1280, 900);
    render(<SessionLauncher open onClose={() => {}} />);
    const resizer = screen.getByTestId('launcher-height-resizer');

    fireEvent.pointerDown(resizer, { clientY: 500, pointerId: 1 });
    fireEvent.pointerMove(window, { clientY: 620, pointerId: 1 });
    // 拖拽期间本地预览，未提前写入 store
    expect(useUiStore.getState().launcherHeight).toBe(520);

    fireEvent.pointerUp(window, { clientY: 620, pointerId: 1 });
    expect(useUiStore.getState().launcherHeight).toBe(640);

    fireEvent.doubleClick(resizer);
    expect(useUiStore.getState().launcherHeight).toBe(520);
  });

  it('launcherHeight=760 且视口高度 620 时，面板实算高度钳制为 480px 且持久化值保持 760', () => {
    useUiStore.getState().setLauncherHeight(760);
    setViewport(1280, 620);

    render(<SessionLauncher open onClose={() => {}} />);
    const panel = screen.getByTestId('session-launcher');
    expect(panel.style.maxHeight).toBe('480px');
    expect(useUiStore.getState().launcherHeight).toBe(760);

    // 窗口拉高回 1000 后，响应式恢复 760px
    setViewport(1280, 1000);
    fireEvent(window, new Event('resize'));
    expect(panel.style.maxHeight).toBe('760px');
    expect(useUiStore.getState().launcherHeight).toBe(760);
  });
});

describe('SessionLauncher — 9. mode="switch" 单选快切', () => {
  it('宽 340px、无勾选框/自定义标题/拖拽手柄、当前项显示对勾、点击调 onPickTarget 并关闭', async () => {
    const onPickTarget = vi.fn().mockResolvedValue(true);
    const onClose = vi.fn();

    render(
      <SessionLauncher
        open
        mode="switch"
        currentTargetKey="agent:inst-1"
        onPickTarget={onPickTarget}
        onClose={onClose}
      />,
    );

    const panel = screen.getByTestId('session-launcher');
    expect(panel.style.width).toBe('340px');
    expect(panel.style.maxHeight).toBe('420px');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /自定义标题/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId('launcher-height-resizer')).not.toBeInTheDocument();

    const currentRow = screen.getByTestId('launcher-row-agent:inst-1');
    expect(within(currentRow).getByTestId('switch-current-check')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('launcher-row-team:team-1'));
    await waitFor(() =>
      expect(onPickTarget).toHaveBeenCalledWith({ type: 'team', teamId: 'team-1' }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(createCollabSession).not.toHaveBeenCalled();
  });
});

describe('SessionLauncher — 10. Esc 两级退出与点击外部遮罩关闭', () => {
  it('搜索框非空按 Esc 先清空搜索不关闭，搜索框为空按 Esc 关闭发起器', () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    const input = screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…');

    fireEvent.change(input, { target: { value: '架构' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('');
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('点击透明外部遮罩关闭发起器', () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    fireEvent.click(screen.getByTestId('session-launcher-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('SessionLauncher — 11. 独立审阅回归锁（焦点 / 轻点手柄 / 异步异常）', () => {
  it('回归 #1：点击分段页签后焦点交回搜索框，ArrowDown 不错切页签且 Enter 正常发起', async () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    const input = screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…');
    const teamRadio = screen.getByRole('radio', { name: /团队/ });

    // 仿真真实浏览器点击：mousedown/focus 落在分段按钮上，再触发 click
    teamRadio.focus();
    expect(teamRadio).toHaveFocus();
    fireEvent.click(teamRadio);

    // 焦点已归还搜索框，且当前页签为「团队」
    expect(input).toHaveFocus();
    expect(teamRadio).toHaveAttribute('aria-checked', 'true');

    // 在当前聚焦元素上按 ArrowDown：不切回「推荐」，列表高亮从 team-1 移到 team-2
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(teamRadio).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('launcher-row-team:team-2')).toHaveAttribute('data-active', 'true');

    // 按 Enter 正常发起 team-2 并关闭
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith('ws-1', undefined, {
        type: 'team',
        teamId: 'team-2',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('回归 #2：点击行尾勾选框/图钉不抢焦，聚焦勾选框时按 Enter 提交多选而非反选', async () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    const input = screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…');

    // 点击图钉按钮：mousedown 被 preventDefault 阻止抢焦
    const pinBtn = screen.getByRole('button', { name: '置顶 架构师' });
    const pinMouseDown = fireEvent.mouseDown(pinBtn);
    expect(pinMouseDown).toBe(false);

    fireEvent.click(screen.getByRole('radio', { name: /智能体/ }));
    const cb1 = screen.getByRole('checkbox', { name: '勾选 通用助手' });
    const cb2 = screen.getByRole('checkbox', { name: '勾选 架构师' });

    // 勾选框 mousedown 阻止抢焦
    expect(fireEvent.mouseDown(cb1)).toBe(false);
    fireEvent.click(cb1);
    expect(fireEvent.mouseDown(cb2)).toBe(false);
    fireEvent.click(cb2);
    expect(input).toHaveFocus();

    // 即使焦点显式落在 role="checkbox" 上，按 Enter 仍应 preventDefault 并提交多选而非反选
    cb2.focus();
    const enterNotPrevented = fireEvent.keyDown(cb2, { key: 'Enter' });
    expect(enterNotPrevented).toBe(false);

    await waitFor(() =>
      expect(createCollabSession).toHaveBeenCalledWith('ws-1', undefined, {
        type: 'members',
        instanceIds: ['inst-1', 'inst-2'],
        leaderInstanceId: 'inst-1',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('回归 #2b：焦点在动作按钮（存为团队…）时按 Space 不劫持为行勾选', () => {
    render(<SessionLauncher open onClose={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: /智能体/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 通用助手' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '勾选 架构师' }));

    const saveTeamBtn = screen.getByRole('button', { name: '存为团队…' });
    saveTeamBtn.focus();
    const spaceNotPrevented = fireEvent.keyDown(saveTeamBtn, { key: ' ' });
    expect(spaceNotPrevented).toBe(true);
    // 已选人数仍为 2，未被劫持反选
    expect(screen.getByText('已选 2 人 · 主 Agent 通用助手')).toBeInTheDocument();
  });

  it('回归 #3：小视口钳制态下轻点底缘手柄（未拖动松手）不覆写持久化高度', () => {
    useUiStore.getState().setLauncherHeight(760);
    setViewport(1280, 620);

    render(<SessionLauncher open onClose={() => {}} />);
    const panel = screen.getByTestId('session-launcher');
    const resizer = screen.getByTestId('launcher-height-resizer');
    expect(panel.style.maxHeight).toBe('480px');

    // 仅 pointerDown → pointerUp（未移动）
    fireEvent.pointerDown(resizer, { clientY: 500, pointerId: 1 });
    fireEvent.pointerUp(window, { clientY: 500, pointerId: 1 });
    expect(useUiStore.getState().launcherHeight).toBe(760);

    // pointerDown → 同坐标 pointerMove → pointerUp（位移为 0）
    fireEvent.pointerDown(resizer, { clientY: 500, pointerId: 2 });
    fireEvent.pointerMove(window, { clientY: 500, pointerId: 2 });
    fireEvent.pointerUp(window, { clientY: 500, pointerId: 2 });
    expect(useUiStore.getState().launcherHeight).toBe(760);
  });

  it('回归 #4：onPickTarget 发生 reject 时捕获异常并展示错误提示，不关闭面板', async () => {
    const onPickTarget = vi.fn().mockRejectedValue(new Error('网络通道已断开'));
    const onClose = vi.fn();

    render(
      <SessionLauncher
        open
        mode="switch"
        currentTargetKey="agent:inst-1"
        onPickTarget={onPickTarget}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByTestId('launcher-row-team:team-1'));
    expect(await screen.findByRole('alert')).toHaveTextContent('网络通道已断开');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('回归 #5（I-5）：拖拽中途 open 从 true 变为 false 时主动清理 window 监听，不再覆写高度', () => {
    setViewport(1280, 900);
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const { rerender } = render(<SessionLauncher open onClose={() => {}} />);
    const resizer = screen.getByTestId('launcher-height-resizer');

    fireEvent.pointerDown(resizer, { clientY: 500, pointerId: 1 });
    fireEvent.pointerMove(window, { clientY: 620, pointerId: 1 });
    expect(useUiStore.getState().launcherHeight).toBe(520);

    // 发起器常驻挂载但 open 切为 false（未卸载）
    rerender(<SessionLauncher open={false} onClose={() => {}} />);
    expect(removeSpy).toHaveBeenCalledWith('pointermove', expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith('pointerup', expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith('pointercancel', expect.any(Function));

    // 之后在 window 上继续移动或松手不会触发残留的 finish 覆写 launcherHeight
    fireEvent.pointerMove(window, { clientY: 700, pointerId: 1 });
    fireEvent.pointerUp(window, { clientY: 700, pointerId: 1 });
    expect(useUiStore.getState().launcherHeight).toBe(520);
  });

  it('回归 #6（I-6 / N-1）：短内容面板向下拖拽看不出变化——预览与持久化高度都保持不变，且不强设固定 height', () => {
    setViewport(1280, 900);
    render(<SessionLauncher open onClose={() => {}} />);
    const panel = screen.getByTestId('session-launcher');
    const resizer = screen.getByTestId('launcher-height-resizer');

    // 模拟短内容列表实测高度 280px（远小于持久化上限 520px）
    mockPanelHeight(panel, 280);
    expect(panel.style.maxHeight).toBe('520px');

    fireEvent.pointerDown(resizer, { clientY: 368, pointerId: 1 });
    fireEvent.pointerMove(window, { clientY: 468, pointerId: 1 });

    // 内容不够高时向下拖放大不了面板：预览上限维持起拖前的 520px（不是 280 + 100 = 380），
    // 也不强行写 height 撑出大块空白
    expect(panel.style.maxHeight).toBe('520px');
    expect(panel.style.height).toBe('');

    fireEvent.pointerUp(window, { clientY: 468, pointerId: 1 });
    expect(useUiStore.getState().launcherHeight).toBe(520);
    expect(panel.style.maxHeight).toBe('520px');
  });

  it('回归 #6a（N-1）：短内容面板轻移 1px 松手不落库（旧实现把持久化高度改写成下限 360）', () => {
    setViewport(1280, 900);
    render(<SessionLauncher open onClose={() => {}} />);
    const panel = screen.getByTestId('session-launcher');
    const resizer = screen.getByTestId('launcher-height-resizer');
    mockPanelHeight(panel, 280);

    fireEvent.pointerDown(resizer, { clientY: 368, pointerId: 1 });
    fireEvent.pointerMove(window, { clientY: 369, pointerId: 1 });
    expect(panel.style.maxHeight).toBe('520px');
    fireEvent.pointerUp(window, { clientY: 369, pointerId: 1 });
    expect(useUiStore.getState().launcherHeight).toBe(520);
  });

  it('回归 #6b（N-1）：短内容（实测 440 < 上限 520）向上拖 40px 看得见收窄，持久化 clampDrag(440 − 40) = 400 且松手不回弹', () => {
    setViewport(1280, 900);
    render(<SessionLauncher open onClose={() => {}} />);
    const panel = screen.getByTestId('session-launcher');
    const resizer = screen.getByTestId('launcher-height-resizer');
    mockPanelHeight(panel, 440);

    fireEvent.pointerDown(resizer, { clientY: 528, pointerId: 1 });
    fireEvent.pointerMove(window, { clientY: 488, pointerId: 1 });

    // 从实测高度起拖（不是从上限 520 起跳）：预览 = 440 − 40；拖拽期间不提前写 store
    expect(panel.style.maxHeight).toBe('400px');
    expect(useUiStore.getState().launcherHeight).toBe(520);

    fireEvent.pointerUp(window, { clientY: 488, pointerId: 1 });
    expect(useUiStore.getState().launcherHeight).toBe(400);
    // 松手后的渲染上限与松手前的预览一致，不回弹
    expect(panel.style.maxHeight).toBe('400px');
  });

  it('回归 #6c（N-1）：内容已撑满上限（实测 520）时上下拖都看得见——下拖 80px 持久化 600、上拖 80px 持久化 440', () => {
    setViewport(1280, 900);
    render(<SessionLauncher open onClose={() => {}} />);
    const panel = screen.getByTestId('session-launcher');
    const resizer = screen.getByTestId('launcher-height-resizer');
    mockPanelHeight(panel, 520);

    // 向下 80px：面板随上限放大，持久化 520 + 80
    fireEvent.pointerDown(resizer, { clientY: 608, pointerId: 1 });
    fireEvent.pointerMove(window, { clientY: 688, pointerId: 1 });
    expect(panel.style.maxHeight).toBe('600px');
    expect(useUiStore.getState().launcherHeight).toBe(520);
    fireEvent.pointerUp(window, { clientY: 688, pointerId: 1 });
    expect(useUiStore.getState().launcherHeight).toBe(600);

    // 内容足够多，撑满新上限 600；再向上 80px：持久化 600 − 80
    mockPanelHeight(panel, 600);
    fireEvent.pointerDown(resizer, { clientY: 688, pointerId: 2 });
    fireEvent.pointerMove(window, { clientY: 608, pointerId: 2 });
    expect(panel.style.maxHeight).toBe('520px');
    fireEvent.pointerUp(window, { clientY: 608, pointerId: 2 });
    expect(useUiStore.getState().launcherHeight).toBe(520);
  });

  it('回归 #6d（N-1）：实测高度比上限小不到 1px（缩放下按设备像素取整）仍按「撑满」处理，起拖基线取上限', () => {
    setViewport(1280, 900);
    render(<SessionLauncher open onClose={() => {}} />);
    const panel = screen.getByTestId('session-launcher');
    const resizer = screen.getByTestId('launcher-height-resizer');
    mockPanelHeight(panel, 519.4);

    // 向下 80px：持久化 520 + 80 = 600（不是 round(519.4 + 80) = 599）
    fireEvent.pointerDown(resizer, { clientY: 607, pointerId: 1 });
    fireEvent.pointerMove(window, { clientY: 687, pointerId: 1 });
    fireEvent.pointerUp(window, { clientY: 687, pointerId: 1 });
    expect(useUiStore.getState().launcherHeight).toBe(600);

    // 向上 80px：持久化 600 − 80 = 520
    mockPanelHeight(panel, 599.4);
    fireEvent.pointerDown(resizer, { clientY: 687, pointerId: 2 });
    fireEvent.pointerMove(window, { clientY: 607, pointerId: 2 });
    fireEvent.pointerUp(window, { clientY: 607, pointerId: 2 });
    expect(useUiStore.getState().launcherHeight).toBe(520);
  });

  it('回归 #6e（N-1 边界）：内容矮于最小高度（实测 300 < 360）时上下拖都看不出变化，不落库', () => {
    setViewport(1280, 900);
    render(<SessionLauncher open onClose={() => {}} />);
    const panel = screen.getByTestId('session-launcher');
    const resizer = screen.getByTestId('launcher-height-resizer');
    mockPanelHeight(panel, 300);

    // 向上 100px：clampDrag(300 − 100) 被抬到下限 360，仍不低于内容自然高度 300，面板不会变矮
    fireEvent.pointerDown(resizer, { clientY: 388, pointerId: 1 });
    fireEvent.pointerMove(window, { clientY: 288, pointerId: 1 });
    expect(panel.style.maxHeight).toBe('520px');
    fireEvent.pointerUp(window, { clientY: 288, pointerId: 1 });
    expect(useUiStore.getState().launcherHeight).toBe(520);

    // 向下 100px：同样放大不了
    fireEvent.pointerDown(resizer, { clientY: 388, pointerId: 2 });
    fireEvent.pointerMove(window, { clientY: 488, pointerId: 2 });
    expect(panel.style.maxHeight).toBe('520px');
    fireEvent.pointerUp(window, { clientY: 488, pointerId: 2 });
    expect(useUiStore.getState().launcherHeight).toBe(520);
  });

  it('回归 #6f（N-1）：量不到高度（jsdom）按「撑满上限」处理、基线取视口钳制后的上限；已顶到视口最大高度时继续向下拖不落库', () => {
    useUiStore.getState().setLauncherHeight(760);
    setViewport(1280, 620);

    render(<SessionLauncher open onClose={() => {}} />);
    const panel = screen.getByTestId('session-launcher');
    const resizer = screen.getByTestId('launcher-height-resizer');
    // 不钉实测高度：jsdom 读数恒为 0，走生产代码的「量不到」回落路径
    expect(panel.style.maxHeight).toBe('480px');

    // 向下 100px：上限已是视口允许的最大值（620 − 140 = 480），面板看不出变化，存储值 760 原样保留
    fireEvent.pointerDown(resizer, { clientY: 580, pointerId: 1 });
    fireEvent.pointerMove(window, { clientY: 680, pointerId: 1 });
    expect(panel.style.maxHeight).toBe('480px');
    fireEvent.pointerUp(window, { clientY: 680, pointerId: 1 });
    expect(useUiStore.getState().launcherHeight).toBe(760);

    // 向上 100px：看得见收窄，按基线 480 落库 480 − 100 = 380
    fireEvent.pointerDown(resizer, { clientY: 580, pointerId: 2 });
    fireEvent.pointerMove(window, { clientY: 480, pointerId: 2 });
    expect(panel.style.maxHeight).toBe('380px');
    fireEvent.pointerUp(window, { clientY: 480, pointerId: 2 });
    expect(useUiStore.getState().launcherHeight).toBe(380);
  });

  it('回归 #7（Minor #2）：搜索框仅含前导空格时 Space 照常勾选智能体且单次 Esc 直接关闭', () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);
    const input = screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…');

    // 切换到智能体页使首行为智能体
    fireEvent.click(screen.getByRole('radio', { name: /智能体/ }));
    fireEvent.change(input, { target: { value: '   ' } });

    // 仅含空白字符不视为非空搜索：按 Space 应勾选首行智能体
    fireEvent.keyDown(input, { key: ' ' });
    expect(screen.getByTestId('launcher-selected-band')).toBeInTheDocument();

    // 按 Esc 应直接关闭，无需按两次
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('回归 #8（I-7）：发起器内置顶传全量现存 id，自动清理已删对象孤立置顶并保留停用插件置顶', () => {
    useAgentStore.setState({
      members: [MEMBER_1, MEMBER_2, MEMBER_3, MEMBER_4, MEMBER_OFF],
    });
    // 写入 1 条停用插件成员置顶 + 5 条已删除的孤立置顶（共 6 条占满上限）
    togglePinnedPreset('ws-1', { kind: 'agent', instanceId: MEMBER_OFF.instanceId }, 5);
    for (let i = 1; i <= 5; i++) {
      togglePinnedPreset('ws-1', { kind: 'agent', instanceId: `deleted-${i}` }, i * 10);
    }
    expect(loadLauncherPrefs('ws-1').pinned).toHaveLength(6);

    render(<SessionLauncher open onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '置顶 架构师' }));

    // 5 条孤立置顶已被自动清理、新置顶成功，且停用插件成员置顶原样保留（重启用自动恢复）
    expect(screen.queryByText('常用最多置顶 6 项，请先取消一项')).not.toBeInTheDocument();
    expect(loadLauncherPrefs('ws-1').pinned.map((p) => p.key)).toEqual([
      `agent:${MEMBER_OFF.instanceId}`,
      'agent:inst-2',
    ]);
  });
});

// ═══════════ 12. 「运行在」选择（远端会话 · 步 3 直接新建） ═══════════
//
// hub 桩（window.api.hub）：候选世界 = 本机 node-self 组长 + 两个已镜像「测试工作空间」的
// 在线 1.16 成员（node-b 办公机 / node-c 家里台式机）；放在文件末尾的 describe，
// beforeEach 里安装的 window.api 不回卷——前置 describe 不经 ipc（store 动作全部 mock
// 在 store 层），泄漏无影响。「运行在」的提交走 store 的 createRemoteSession（mock 在
// store 层，与既有 createCollabSession mock 同法）。
const hubStub = {
  getStatus: vi.fn(),
  getNodes: vi.fn(),
  groupList: vi.fn(),
  mirrorRegistry: vi.fn(),
};

const createRemoteSession = vi.fn();

const RUN_ON_STATUS = {
  configured: true,
  state: 'online',
  hubUrl: 'http://hub',
  nodeName: '主节点',
  nodeId: 'node-self',
  lastError: null,
  lastErrorCode: null,
  hubProtoVer: '1.16.0',
  clientProtoVer: '1.16.0',
};

/** 组齐两个候选的组清单（组长是本机 node-self） */
function stubGroupsWithCandidates(): { groups: Array<Record<string, unknown>> } {
  return {
    groups: [
      {
        groupId: 'g-hub',
        groupName: '工作组',
        leaderNodeId: 'node-self',
        mode: 'leader-follower',
        members: [
          { nodeId: 'node-self', name: '主节点', online: true, protoVer: '1.16.0' },
          { nodeId: 'node-b', name: '办公机', online: true, protoVer: '1.16.0' },
          { nodeId: 'node-c', name: '家里台式机', online: true, protoVer: '1.16.0' },
        ],
      },
    ],
  };
}

// 终审修复 C1：hub:mirrorRegistry 的真实返回形状就是数组（主进程 handler 原样回
// MirrorRegistryRow[]；此前夹具按旧声明给 { mirrors } 包装——旧 hook 读 .mirrors
// 拿到它，改准后 hook 直读数组，夹具随之改形）
function stubMirrorsWithCandidates(): Array<Record<string, unknown>> {
  return [
    { id: 1, groupId: 'g-hub', targetNodeId: 'node-b', workspaceName: '测试工作空间', snapshotId: 'snap-1', mirroredAt: 1 },
    { id: 2, groupId: 'g-hub', targetNodeId: 'node-c', workspaceName: '测试工作空间', snapshotId: 'snap-2', mirroredAt: 2 },
  ];
}

/** 打开菜单并等到候选落地，点选一个候选（异步取数菜单：先等候选再断言） */
async function openMenuAndPick(nodeName: string): Promise<void> {
  fireEvent.click(screen.getByTestId('launcher-run-on'));
  const m = await waitFor(() => screen.getByTestId('launcher-run-on-menu'));
  fireEvent.click(within(m).getByRole('menuitemradio', { name: nodeName }));
}

describe('SessionLauncher — 12. 运行在（远端会话 · 步 3）', () => {
  beforeEach(() => {
    (globalThis.window as unknown as { api: unknown }).api = { hub: hubStub };
    hubStub.getStatus.mockReset().mockResolvedValue({ ...RUN_ON_STATUS });
    hubStub.groupList.mockReset().mockResolvedValue(stubGroupsWithCandidates());
    hubStub.mirrorRegistry.mockReset().mockResolvedValue(stubMirrorsWithCandidates());
    createRemoteSession.mockReset().mockResolvedValue(true);
    useSessionStore.setState({ error: null, createRemoteSession });
  });

  it('create 模式渲染「运行在」按钮，switch 模式不渲染（正向对照：同夹具 create 下在场）', () => {
    // switch 先行：按钮与提示行都不渲染（switch 只快切、不建会话）
    const sw = render(<SessionLauncher open mode="switch" onClose={() => {}} />);
    expect(screen.queryByTestId('launcher-run-on')).not.toBeInTheDocument();
    expect(screen.queryByTestId('launcher-run-on-hint')).not.toBeInTheDocument();
    sw.unmount();

    // 正向对照：同一夹具 create 模式下按钮在场
    render(<SessionLauncher open onClose={() => {}} />);
    expect(screen.getByTestId('launcher-run-on')).toBeInTheDocument();
  });

  it('默认「本机」；菜单展开列分组头与候选；选「办公机」→ 提示行出现（定值 10）', async () => {
    render(<SessionLauncher open onClose={() => {}} />);
    const btn = screen.getByTestId('launcher-run-on');
    expect(btn).toHaveTextContent('运行在：本机');

    fireEvent.click(btn);
    const m = await waitFor(() => screen.getByTestId('launcher-run-on-menu'));
    expect(within(m).getByRole('menuitemradio', { name: '本机' })).toHaveAttribute('aria-checked', 'true');
    expect(within(m).getByText('子节点 · 已镜像「测试工作空间」')).toBeInTheDocument();
    expect(within(m).getByRole('menuitemradio', { name: '办公机' })).toBeInTheDocument();
    expect(within(m).getByRole('menuitemradio', { name: '家里台式机' })).toBeInTheDocument();

    fireEvent.click(within(m).getByRole('menuitemradio', { name: '办公机' }));

    // 按钮进选中态文案 + 提示行（定值 10 文案逐字）
    await waitFor(() => {
      expect(screen.getByTestId('launcher-run-on')).toHaveTextContent('运行在：办公机');
    });
    expect(screen.getByTestId('launcher-run-on-hint')).toHaveTextContent(
      '将在 办公机 的「测试工作空间」上运行 · 使用该节点的模型与文件',
    );
    expect(screen.queryByTestId('launcher-run-on-menu')).not.toBeInTheDocument();

    // 再选「本机」→ 提示行消失、按钮回默认
    fireEvent.click(screen.getByTestId('launcher-run-on'));
    const m2 = screen.getByTestId('launcher-run-on-menu');
    fireEvent.click(within(m2).getByRole('menuitemradio', { name: '本机' }));
    expect(screen.queryByTestId('launcher-run-on-hint')).not.toBeInTheDocument();
    expect(screen.getByTestId('launcher-run-on')).toHaveTextContent('运行在：本机');
  });

  it('关闭后重开 → 回到「本机」（默认重置，不记住上次的选择）', async () => {
    const onClose = vi.fn();
    const { rerender } = render(<SessionLauncher open onClose={onClose} />);

    await openMenuAndPick('办公机');
    await waitFor(() => {
      expect(screen.getByTestId('launcher-run-on')).toHaveTextContent('运行在：办公机');
    });

    rerender(<SessionLauncher open={false} onClose={onClose} />);
    rerender(<SessionLauncher open onClose={onClose} />);
    expect(screen.getByTestId('launcher-run-on')).toHaveTextContent('运行在：本机');
    expect(screen.queryByTestId('launcher-run-on-hint')).not.toBeInTheDocument();
  });

  it('选了节点后提交 → createRemoteSession(workspaceId, title, target, nodeId, groupId) 被调、createCollabSession 零调用', async () => {
    const onClose = vi.fn();
    render(<SessionLauncher open onClose={onClose} />);

    await openMenuAndPick('办公机');
    await waitFor(() => {
      expect(screen.getByTestId('launcher-run-on')).toHaveTextContent('运行在：办公机');
    });
    fireEvent.click(screen.getByTestId('launcher-row-agent:inst-1'));

    await waitFor(() => {
      expect(createRemoteSession).toHaveBeenCalledWith(
        'ws-1',
        undefined,
        { type: 'agent', instanceId: 'inst-1' },
        'node-b',
        'g-hub',
        // 无分组右键入口：第 6 参（本地归组）为 undefined，store 回落 pendingCreateGroupId
        undefined,
      );
    });
    expect(createCollabSession).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('分组右键入口（targetGroupId）下选远端节点提交 → createRemoteSession 第 6 参带本地组 id（建成后归该组）', async () => {
    const onClose = vi.fn();
    render(<SessionLauncher open targetGroupId="grp-1" onClose={onClose} />);

    await openMenuAndPick('办公机');
    await waitFor(() => {
      expect(screen.getByTestId('launcher-run-on')).toHaveTextContent('运行在：办公机');
    });
    fireEvent.click(screen.getByTestId('launcher-row-agent:inst-1'));

    await waitFor(() => {
      expect(createRemoteSession).toHaveBeenCalledWith(
        'ws-1',
        undefined,
        { type: 'agent', instanceId: 'inst-1' },
        'node-b',
        'g-hub',
        // 第 6 参 = 本地会话分组的 id（与第 5 参的 hub 组 id g-hub 是两套）
        'grp-1',
      );
    });
  });

  it('远端发起失败 → 错误行显示 store 的 error、面板不关（可改选重试）', async () => {
    const onClose = vi.fn();
    createRemoteSession.mockImplementation(async () => {
      // 与真实 store action 同语义：失败把主进程原话写进 error 再回 false
      useSessionStore.setState({ error: '所选节点尚未镜像工作空间「测试工作空间」' });
      return false;
    });
    render(<SessionLauncher open onClose={onClose} />);

    await openMenuAndPick('办公机');
    await waitFor(() => {
      expect(screen.getByTestId('launcher-run-on')).toHaveTextContent('运行在：办公机');
    });
    fireEvent.click(screen.getByTestId('launcher-row-agent:inst-1'));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('所选节点尚未镜像工作空间「测试工作空间」');
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('session-launcher')).toBeInTheDocument();
  });

  /**
   * 等「运行在」hook 的三份取数落定（groupList 是 hook 里最后一份 await；先渲染空候选，
   * 落定后才进终态）——不等落定就断言「只有本机」会在「加载中」的空候选上空转（修复轮 1 ⑥）。
   * groups 应答经延迟 resolve 精确控制落定时机，render 在这里做。
   */
  async function renderAndSettleGroups(groups: { groups: Array<Record<string, unknown>> }): Promise<void> {
    let resolveGroups!: (v: { groups: Array<Record<string, unknown>> }) => void;
    hubStub.groupList.mockImplementation(
      () => new Promise<{ groups: Array<Record<string, unknown>> }>((res) => { resolveGroups = res; }),
    );
    render(<SessionLauncher open onClose={() => {}} />);
    await waitFor(() => expect(hubStub.groupList).toHaveBeenCalled());
    await act(async () => {
      resolveGroups(groups);
    });
  }

  it('候选为空（hub 无已镜像节点）→ 取数落定后菜单只有「本机」、无分组头', async () => {
    await renderAndSettleGroups({ groups: [] });

    fireEvent.click(screen.getByTestId('launcher-run-on'));
    const m = await waitFor(() => screen.getByTestId('launcher-run-on-menu'));
    expect(within(m).getByRole('menuitemradio', { name: '本机' })).toBeInTheDocument();
    expect(within(m).queryByText(/已镜像/)).not.toBeInTheDocument();
    expect(within(m).queryByText('办公机')).not.toBeInTheDocument();
    // 按 role 数：整个菜单只有「本机」一个 menuitemradio
    expect(within(m).queryAllByRole('menuitemradio')).toHaveLength(1);
  });

  it('版本门：clientProtoVer 1.15.0（自身 < 1.16）→ 候选为空、菜单只有「本机」（组与镜像齐全也不列）', async () => {
    hubStub.getStatus.mockResolvedValue({ ...RUN_ON_STATUS, clientProtoVer: '1.15.0' });
    // 镜像与组清单都是齐全候选——只有版本门能拦住它，区分于上一条的「hub 无候选」。
    // 终审修复 C10 后版本门不过即短路、groupList 不会发出——不走 renderAndSettleGroups
    //（它等 groupList 被调，短路边等不到），直接开菜单等 loaded 落定
    render(<SessionLauncher open onClose={() => {}} />);

    fireEvent.click(screen.getByTestId('launcher-run-on'));
    const m = await waitFor(() => screen.getByTestId('launcher-run-on-menu'));
    await waitFor(() => {
      expect(within(m).queryAllByRole('menuitemradio')).toHaveLength(1);
    });
    expect(within(m).getByRole('menuitemradio', { name: '本机' })).toBeInTheDocument();
    expect(within(m).queryByText(/已镜像/)).not.toBeInTheDocument();
    expect(within(m).queryByText('办公机')).not.toBeInTheDocument();
    expect(within(m).queryAllByRole('menuitemradio')).toHaveLength(1);
  });

  // 终审修复 C11：上一条只锁「不列」——没有正向对照的话，版本门用例可能因夹具
  // 数据本身缺候选而空转（红不了）。本条同一夹具在版本达标时列出候选，证明数据是
  // 真的、拦截真出自版本门。
  it('C11 正向对照：版本达标（clientProtoVer / hubProtoVer = 1.16）→ 同一夹具列出候选', async () => {
    await renderAndSettleGroups(stubGroupsWithCandidates());
    fireEvent.click(screen.getByTestId('launcher-run-on'));
    const m = await waitFor(() => screen.getByTestId('launcher-run-on-menu'));
    expect(within(m).getByText(/已镜像/)).toBeInTheDocument();
    expect(within(m).getByRole('menuitemradio', { name: '办公机' })).toBeInTheDocument();
    expect(within(m).getAllByRole('menuitemradio').length).toBeGreaterThanOrEqual(2);
  });

  it('「运行在」菜单开着时发起器的全局键盘让位——Tab 不切分段、↑↓ 移菜单焦点；收起后恢复', async () => {
    render(<SessionLauncher open onClose={() => {}} />);
    // 键从搜索框派发（键盘用户的真实路径：焦点在输入框上按键，事件冒泡到发起器挂
    // window 的全局处理器——直接在 window 上派发的合成事件 target 不是 Element，
    // 会撞上「targetEl === titleInputRef.current 两侧皆 null」的既有形态）
    const input = screen.getByPlaceholderText('搜索智能体、团队或最近使用的组合…');
    fireEvent.click(screen.getByTestId('launcher-run-on'));
    const m = await waitFor(() => {
      const el = screen.getByTestId('launcher-run-on-menu');
      // 先等候选落地（异步取数菜单）
      expect(within(el).getByRole('menuitemradio', { name: '办公机' })).toBeInTheDocument();
      return el;
    });

    // 菜单开着：Tab 不切分段（发起器 keydown 早退，默认分段「推荐」不动）
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(screen.getByRole('radio', { name: '推荐' })).toHaveAttribute('aria-checked', 'true');

    // ↑↓ 归菜单：移的是菜单项焦点（展开已聚焦「本机」，↓ 到「办公机」）
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(within(m).getByRole('menuitemradio', { name: '办公机' }));

    // 对照：收起菜单后 Tab 恢复切分段（推荐 → 团队）——让位只在菜单开着期间
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('launcher-run-on-menu')).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(screen.getByRole('radio', { name: /团队/ })).toHaveAttribute('aria-checked', 'true');
  });
});
