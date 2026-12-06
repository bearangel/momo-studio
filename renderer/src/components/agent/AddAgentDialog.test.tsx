// renderer/src/components/agent/AddAgentDialog.test.tsx
//
// 添加已有 Agent 弹窗（Bug 3）：全量定义列表（builtin + custom），
// 排除当前 workspace 已加入的 def；点「加入」走 agent.store.addMember。
//
// Mock 策略（momo-test-rules）：window.api 桩（agent 命名空间）；
// store setState 注入 action 桩——loadMembers 用 mockImplementation 回写 store，
// 仿真「加入成功后成员列表更新 → 行消失」的真实数据流。
// 2026-10-22 Task 13 扩展：def 行换 AgentPickerCard——def 级能力徽标（计数 =
// defaultTools 长度，title 含「默认能力」）+ 描述两行合同（空描述「暂无说明」占位）。
// def 行无 instanceId，能力恒为 def 级降级（不触 getEffectiveCapabilities IPC）。
//
// 插件总闸 Task 13（2026-12-05 设计 R6）：本弹窗是选择类界面——所属插件在当前工作空间
// 停用的智能体定义整行不列（既不是禁用行，也不带标记）；空态按**可用**定义判。定义上的
// unavailableReason 只有 agent.list(workspaceId) 带工作空间时才附，所以 loadDefinitions
// 必须带活动工作空间 id。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AddAgentDialog } from './AddAgentDialog';
import { useAgentStore } from '../../stores/agent.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import type { AgentDefinition, WorkspaceAgentMember } from '../../ipc/types';

const agentList = vi.fn();
const agentListMembers = vi.fn();
const agentAddMember = vi.fn();

beforeEach(() => {
  agentList.mockReset();
  agentListMembers.mockReset();
  agentAddMember.mockReset();

  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    agent: { list: agentList, listMembers: agentListMembers, addMember: agentAddMember },
  };

  useWorkspaceStore.setState({
    workspaces: [
      {
        id: 'ws-1',
        name: 'WS',
        description: '',
        directoryPath: '/tmp',
        gitInitialized: true,
        createdAt: '',
        ownerId: 'u',
        iconEmoji: '📁',
        defaultAgentInstanceId: null,
      },
    ],
    activeWorkspaceId: 'ws-1',
    loading: false,
    error: null,
    setDefaultAgent: vi.fn(),
  });
});

/** 全量字段 AgentDefinition fixture */
function def(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: 'def-x',
    name: 'X',
    slug: 'x',
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: '',
    defaultTools: [],
    source: 'custom',
    description: 'd',
    iconEmoji: '🤖',
    defaultMcps: [],
    defaultSkills: [],
    workspaceId: null,
    modelProviderId: 'p1',
    modelName: 'm',
    ...overrides,
  };
}

/** 全量字段成员 fixture */
function member(defId: string, name: string): WorkspaceAgentMember {
  return {
    instanceId: `inst-${defId}`,
    workspaceId: 'ws-1',
    agentDefinitionId: defId,
    agentUserId: `@${defId}:local`,
    agentName: name,
    iconEmoji: '',
    hasApiKeyOverride: false,
    lastRunning: false,
    createdAt: '',
  };
}

/** store 种子：definitions + members + action 桩 */
function seedStore(defs: AgentDefinition[], members: WorkspaceAgentMember[]): void {
  useAgentStore.setState({
    definitions: defs,
    members,
    teams: [],
    builtinSuggestions: {},
    loading: false,
    error: null,
    loadDefinitions: vi.fn().mockImplementation(async () => {
      useAgentStore.setState({ definitions: defs });
    }),
    loadMembers: vi.fn().mockImplementation(async () => {
      useAgentStore.setState({ members });
    }),
    loadBuiltinSuggestions: vi.fn(),
    addMember: agentAddMember,
    removeMember: vi.fn(),
    deleteDefinition: vi.fn(),
    updateMemberApiKey: vi.fn(),
    getMemberDeltas: vi.fn(),
    setMemberDeltas: vi.fn(),
    stopMember: vi.fn(),
    startMember: vi.fn(),
    loadTeams: vi.fn(),
    createTeam: vi.fn(),
    renameTeam: vi.fn(),
    deleteTeam: vi.fn(),
    setLeader: vi.fn(),
    addTeamMember: vi.fn(),
    removeTeamMember: vi.fn(),
    reset: vi.fn(),
  });
}

describe('AddAgentDialog — 列表与过滤', () => {
  it('全量列出 builtin + custom；已加入当前 ws 的 def 不显示', async () => {
    seedStore(
      [
        def({ id: 'def-b', name: '内置编码员', slug: 'coder', source: 'builtin' }),
        def({ id: 'def-c', name: '审查员', slug: 'reviewer', source: 'custom' }),
        def({ id: 'def-in', name: '已在工作空间的', slug: 'already-in', source: 'custom' }),
      ],
      [member('def-in', '已在工作空间的')],
    );

    render(<AddAgentDialog onClose={() => {}} />);
    expect(await screen.findByText('内置编码员')).toBeInTheDocument();
    expect(screen.getByText('审查员')).toBeInTheDocument();
    expect(screen.queryByText('已在工作空间的')).not.toBeInTheDocument();
  });

  it('source 徽标：builtin=系统预置，custom=自定义', async () => {
    seedStore(
      [
        def({ id: 'def-b', name: '内置编码员', slug: 'coder', source: 'builtin' }),
        def({ id: 'def-c', name: '审查员', slug: 'reviewer', source: 'custom' }),
      ],
      [],
    );
    render(<AddAgentDialog onClose={() => {}} />);
    await screen.findByText('内置编码员');
    expect(screen.getByText('系统预置')).toBeInTheDocument();
    expect(screen.getByText('自定义')).toBeInTheDocument();
  });
});

describe('AddAgentDialog — def 级能力徽标与描述合同（2026-10-22 Task 13）', () => {
  it('def 行渲染 def 级徽标：计数 = defaultTools/defaultMcps 长度，title 含「默认能力」', async () => {
    seedStore(
      [
        def({
          id: 'def-c',
          name: '审查员',
          slug: 'reviewer',
          description: '负责代码评审与重构建议',
          defaultTools: [
            { kind: 'builtin', ref: 'builtin:read_file' },
            { kind: 'plugin', ref: 'plugin:search/web' },
          ],
          defaultMcps: [{ kind: 'mcp', ref: 'mcp:github' }],
          defaultSkills: [],
        }),
      ],
      [],
    );
    render(<AddAgentDialog onClose={() => {}} />);
    expect(await screen.findByTitle('默认能力：内置工具')).toHaveTextContent(/^2$/);
    expect(screen.getByTitle('默认能力：MCP 服务器')).toHaveTextContent(/^1$/);
    // 0 计数分类不渲染
    expect(screen.queryByTitle('默认能力：技能')).not.toBeInTheDocument();
    // 描述直出（def.description）
    expect(screen.getByText('负责代码评审与重构建议')).toBeInTheDocument();
  });

  it('deniedTools 命中的 def 工具不计入徽标计数（plugin:<id>/* 组模式）', async () => {
    seedStore(
      [
        def({
          id: 'def-c',
          name: '审查员',
          slug: 'reviewer',
          defaultTools: [
            { kind: 'plugin', ref: 'plugin:search/web' },
            { kind: 'plugin', ref: 'plugin:search/fetch' },
            { kind: 'builtin', ref: 'builtin:read' },
          ],
          deniedTools: ['plugin:search/*'],
        }),
      ],
      [],
    );
    render(<AddAgentDialog onClose={() => {}} />);
    expect(await screen.findByTitle('默认能力：内置工具')).toHaveTextContent(/^1$/);
  });

  it('空描述 → 「暂无说明」占位（描述两行合同统一）', async () => {
    seedStore([def({ id: 'def-c', name: '审查员', slug: 'reviewer', description: '' })], []);
    render(<AddAgentDialog onClose={() => {}} />);
    expect(await screen.findByText('审查员')).toBeInTheDocument();
    expect(screen.getByText('暂无说明')).toBeInTheDocument();
  });
});

describe('AddAgentDialog — 加入动作', () => {
  it('点「加入」→ addMember(ws-1, def.id)；成功后该行从列表消失', async () => {
    const defs = [def({ id: 'def-c', name: '审查员', slug: 'reviewer' })];
    seedStore(defs, []);
    agentAddMember.mockImplementation(async (_ws: string, defId: string) => {
      // 仿真真实 store addMember 成功后的 members 追加（组件靠 members 响应式重算使行消失）
      useAgentStore.setState({ members: [member(defId, '审查员')] });
      return member(defId, '审查员');
    });

    render(<AddAgentDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '加入' }));

    await waitFor(() => {
      expect(agentAddMember).toHaveBeenCalledWith('ws-1', 'def-c');
    });
    await waitFor(() => {
      expect(screen.queryByText('审查员')).not.toBeInTheDocument();
    });
  });

  it('addMember 失败（UNIQUE 竞态）→ 行内 error 提示', async () => {
    seedStore([def({ id: 'def-c', name: '审查员', slug: 'reviewer' })], []);
    agentAddMember.mockRejectedValue(new Error('该 agent 定义已加入 workspace，不可重复添加'));

    render(<AddAgentDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '加入' }));

    expect(await screen.findByText(/不可重复添加/)).toBeInTheDocument();
    // 弹窗不关闭
    expect(screen.getByText('添加智能体到工作空间')).toBeInTheDocument();
  });
});

describe('AddAgentDialog — 空态与取消', () => {
  it('所有定义均已加入 → 显示空态文案', async () => {
    seedStore([def({ id: 'def-in', name: '已在工作空间的', slug: 'x' })], [
      member('def-in', '已在工作空间的'),
    ]);
    render(<AddAgentDialog onClose={() => {}} />);
    expect(
      await screen.findByText('所有智能体均已加入本工作空间'),
    ).toBeInTheDocument();
  });

  it('定义目录为空（全新 profile）→ 引导去资源库，不误报「均已加入」（D1 回归）', async () => {
    seedStore([], []);
    render(<AddAgentDialog onClose={() => {}} />);
    expect(await screen.findByText('暂无可用智能体定义')).toBeInTheDocument();
    expect(screen.getByText(/「资源库」启用系统预置/)).toBeInTheDocument();
    expect(screen.queryByText('所有智能体均已加入本工作空间')).not.toBeInTheDocument();
  });

  it('点「取消」→ onClose', async () => {
    seedStore([def({ id: 'def-in', name: '已在工作空间的', slug: 'x' })], [
      member('def-in', '已在工作空间的'),
    ]);
    const onClose = vi.fn();
    render(<AddAgentDialog onClose={onClose} />);
    await screen.findByText('所有智能体均已加入本工作空间');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('AddAgentDialog — 插件总闸：不可用的插件智能体不列（Task 13，R6；选择类界面）', () => {
  /** 所属插件在当前工作空间停用的插件智能体定义（载荷带 unavailableReason；清单仍是全量） */
  const disabledPluginDef = (overrides: Partial<AgentDefinition> = {}): AgentDefinition =>
    def({
      id: 'def-off',
      name: '导航员',
      slug: 'navigator',
      source: 'plugin',
      unavailableReason: 'plugin_disabled',
      ...overrides,
    });

  it('挂载时 loadDefinitions 带活动工作空间 id（unavailableReason 标注按工作空间判定）', async () => {
    seedStore([def({ id: 'def-c', name: '审查员', slug: 'reviewer' })], []);
    render(<AddAgentDialog onClose={() => {}} />);
    await screen.findByText('审查员');
    expect(useAgentStore.getState().loadDefinitions).toHaveBeenCalledWith('ws-1');
  });

  it('不可用的插件智能体不在可添加列表；可用定义照列（unavailableReason 为 null = 可用）', async () => {
    seedStore(
      [
        // 显式 null 与缺键同义 = 可用
        def({ id: 'def-c', name: '审查员', slug: 'reviewer', unavailableReason: null }),
        disabledPluginDef(),
      ],
      [],
    );
    render(<AddAgentDialog onClose={() => {}} />);
    expect(await screen.findByText('审查员')).toBeInTheDocument();
    // 整行不出现：没有名字、没有描述、也没有「加入」按钮
    expect(screen.queryByText('导航员')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '加入' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '加入' })).toHaveLength(1);
  });

  it('空态按可用定义判：仅有的定义属于已停用插件 → 「暂无可用智能体定义」，不是「均已加入」', async () => {
    seedStore([disabledPluginDef()], []);
    render(<AddAgentDialog onClose={() => {}} />);
    expect(await screen.findByText('暂无可用智能体定义')).toBeInTheDocument();
    expect(screen.queryByText('所有智能体均已加入本工作空间')).not.toBeInTheDocument();
    expect(screen.queryByText('导航员')).not.toBeInTheDocument();
  });

  it('空态按可用定义判：可用定义都已加入、没加入的只有不可用的 → 「所有智能体均已加入本工作空间」', async () => {
    seedStore(
      [def({ id: 'def-in', name: '已在工作空间的', slug: 'already-in' }), disabledPluginDef()],
      [member('def-in', '已在工作空间的')],
    );
    render(<AddAgentDialog onClose={() => {}} />);
    expect(await screen.findByText('所有智能体均已加入本工作空间')).toBeInTheDocument();
    expect(screen.queryByText('暂无可用智能体定义')).not.toBeInTheDocument();
    expect(screen.queryByText('导航员')).not.toBeInTheDocument();
  });
});
