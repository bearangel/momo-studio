// renderer/src/components/agent/MemberEditDialog.test.tsx
//
// 成员统一编辑弹窗测试（移植原能力覆盖弹窗的加载/added/removed/保存全量/
// 重启提示覆盖 + 模型区新语义）。三态 checkbox 语义（保存时计算 deltas）：
//   - 工具 T 在 default 中：value 含 T = 无 delta；value 不含 T = removed delta
//   - 工具 T 不在 default 中：value 不含 T = 无 delta；value 含 T = added delta
//
// default = def.defaultTools/Mcps/Skills ∪ workspace allocation（Layer 2 分配）。
// value = (default + deltas.addedX) - deltas.removedX（从已存 deltas 反推）。
// 保存：addedX = value - default；removedX = default - value（真实 capability-helpers）。
//
// 模型区（v2.2 P4 fix）：key 区已移除；模型为全局定义属性（写入 agent_definitions），
// ProviderModelPicker 受控 + 数据自理，保存链 updateDefinition 先于 setMemberDeltas。
// pendingRestart 条件 = (modelChanged || deltasChanged) && isMemberOnline(member)。
// 插件总闸 Task 13：「在线」经 lib/member-status 判——所属插件停用而被挂起的成员即使
// lastRunning 仍是 true，保存后也不提示重启、不启停。
//
// Mock 策略（momo-test-rules）：mock 收窄到 IPC 边界（window.api 桩）+
// store.setState 注入 mock action；deltas 计算/比较走真实 capability-helpers。
//
// agent 配置界面统一（spec 2026-12-03 §3.5）：弹窗换 AgentFormDialog 双栏壳 + CapabilityPanel
// （override 模式 + 例外标记）。行为锁全部保留，只换取元素的查询——分组不再是可展开的按钮，
// 而是面板目录里的 role=tab 条目，名牌只在该组选中时渲染（见 openGroup）。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemberEditDialog } from './MemberEditDialog';
import { useAgentStore } from '../../stores/agent.store';
import { useProviderStore } from '../../stores/provider.store';
import type { WorkspaceAgentMember, AgentDefinition, AssignmentDeltas, WorkspaceAllocation, Workspace, ToolCatalogEntry } from '../../ipc/types';

// ---- mock IPC 桩（capability tabs / allocation / workspace.get / provider / agent 直接走 ipc） ----
const allocationGet = vi.fn();
const workspaceGet = vi.fn();
const resourceList = vi.fn();
const providerListModels = vi.fn();
const updateDefinition = vi.fn();
const getCatalog = vi.fn();

/** mock 工具目录（v2.x 切源：CapabilityPanel 的工具页签经 useToolCatalog 拉 IPC，缺通道会让 effect 同步抛错炸渲染树） */
const MOCK_CATALOG: ToolCatalogEntry[] = [
  { name: 'read_file', displayName: '读取文件', description: '读文件', category: '文件', categoryEmoji: '📁', defaultOn: true },
  { name: 'grep', displayName: '内容搜索', description: '搜索', category: '搜索', categoryEmoji: '🔍', defaultOn: true },
  { name: 'bash', displayName: '终端命令', description: '执行命令', category: 'Shell', categoryEmoji: '💻', defaultOn: false },
];

// store action 桩（组件经 useAgentStore / useProviderStore 调用）
const getMemberDeltasMock = vi.fn();
const setMemberDeltasMock = vi.fn();
const stopMemberMock = vi.fn();
const startMemberMock = vi.fn();
const loadDefinitionsMock = vi.fn();
const listAssembledTools = vi.fn();

const mockApi = {
  allocation: { get: allocationGet },
  workspace: { get: workspaceGet },
  resource: { list: resourceList },
  provider: { listModels: providerListModels },
  agent: { updateDefinition },
  tools: { getCatalog },
  plugin: { listAssembledTools },
};

const EMPTY_DELTAS: AssignmentDeltas = {
  addedTools: [],
  removedTools: [],
  addedMcps: [],
  removedMcps: [],
  addedSkills: [],
  removedSkills: [],
    addedPluginTools: [],
    removedPluginTools: [],
};

beforeEach(() => {
  allocationGet.mockReset();
  workspaceGet.mockReset();
  resourceList.mockReset();
  providerListModels.mockReset();
  updateDefinition.mockReset();
  getCatalog.mockReset();
  getMemberDeltasMock.mockReset();
  listAssembledTools.mockReset().mockResolvedValue([]);
  setMemberDeltasMock.mockReset();
  stopMemberMock.mockReset();
  startMemberMock.mockReset();
  loadDefinitionsMock.mockReset();

  allocationGet.mockResolvedValue({ workspaceId: 'ws-1', tools: [], mcps: [], skills: [] } satisfies WorkspaceAllocation);
  workspaceGet.mockResolvedValue(null);
  resourceList.mockResolvedValue([]);
  getCatalog.mockResolvedValue({ tools: MOCK_CATALOG, mechanismTools: [] });
  // 默认返回 p1 的两个已启用模型（与 buildDef.modelProviderId='p1' / modelName='m' 对齐）
  providerListModels.mockResolvedValue([
    { providerId: 'p1', modelId: 'm', enabled: true, addedAt: 0 },
    { providerId: 'p1', modelId: 'm2', enabled: true, addedAt: 1 },
  ]);
  updateDefinition.mockResolvedValue(undefined);
  getMemberDeltasMock.mockResolvedValue({ ...EMPTY_DELTAS });
  setMemberDeltasMock.mockResolvedValue(undefined);
  stopMemberMock.mockResolvedValue(undefined);
  startMemberMock.mockResolvedValue(undefined);
  loadDefinitionsMock.mockResolvedValue(undefined);

  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

  useProviderStore.setState({
    providers: [
      { id: 'p1', name: 'P1', baseUrl: 'https://a', defaultModel: null, isDefault: true, createdAt: '', platform: 'openai' as const, presetKey: null, maxConcurrency: null },
      { id: 'p2', name: 'P2', baseUrl: 'https://b', defaultModel: null, isDefault: false, createdAt: '', platform: 'openai' as const, presetKey: null, maxConcurrency: null },
    ],
    loading: false,
    loadProviders: vi.fn().mockResolvedValue(undefined),
    createProvider: vi.fn(),
    updateProvider: vi.fn(),
    deleteProvider: vi.fn(),
    setDefault: vi.fn(),
    clear: vi.fn(),
  });

  useAgentStore.setState({
    definitions: [],
    members: [],
    builtinSuggestions: {},
    loading: false,
    error: null,
    loadDefinitions: loadDefinitionsMock,
    loadMembers: vi.fn(),
    loadBuiltinSuggestions: vi.fn(),
    addMember: vi.fn(),
    deleteDefinition: vi.fn(),
    getMemberDeltas: getMemberDeltasMock,
    setMemberDeltas: setMemberDeltasMock,
    stopMember: stopMemberMock,
    startMember: startMemberMock,
    reset: vi.fn(),
  });
});

function buildMember(overrides: Partial<WorkspaceAgentMember> = {}): WorkspaceAgentMember {
  return {
    instanceId: 'inst-1',
    workspaceId: 'ws-1',
    agentDefinitionId: 'def-1',
    agentUserId: '@bot:server',
    agentName: '测试 agent',
    iconEmoji: '',
    createdAt: '',
    hasApiKeyOverride: false,
    lastRunning: true,
    ...overrides,
  };
}

function buildDef(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: 'def-1',
    name: '测试 agent',
    slug: 'test',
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
    modelName: 'm',
    ...overrides,
  };
}

/** 等工具目录就绪并切到指定分组：能力面板的目录条目是 role=tab，可访问名「组名 已启用/总数」；
 *  名牌只在该组选中时渲染（分组目录 + 名牌，只显示当前组），断言要紧跟在切组之后 */
async function openGroup(label: string): Promise<void> {
  const name = new RegExp(`^${label} \\d+/\\d+$`);
  await screen.findByRole('tab', { name });
  fireEvent.click(screen.getByRole('tab', { name }));
}

describe('MemberEditDialog — 加载', () => {
  it('无 deltas 时 value = default（def + ws allocation 合集）', async () => {
    // def.defaultTools=[read_file], allocation.tools=[grep] → default=[read_file, grep]
    allocationGet.mockResolvedValueOnce({
      workspaceId: 'ws-1',
      tools: ['grep'],
      mcps: [],
      skills: [],
    } satisfies WorkspaceAllocation);
    getMemberDeltasMock.mockResolvedValueOnce({ ...EMPTY_DELTAS });
    render(
      <MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />,
    );
    // 逐组查看（面板只显示当前组的名牌）
    await openGroup('文件');
    expect((screen.getByLabelText('读取文件（read_file）') as HTMLInputElement).checked).toBe(true);
    await openGroup('搜索');
    expect((screen.getByLabelText('内容搜索（grep）') as HTMLInputElement).checked).toBe(true);
    // bash 既不在 def 也不在 allocation → 未勾
    await openGroup('Shell');
    expect((screen.getByLabelText('终端命令（bash）') as HTMLInputElement).checked).toBe(false);
  });

  it('应用已存 deltas 反推 value（addedTools + removedTools）', async () => {
    // default=[read_file], deltas: added=[bash], removed=[read_file] → value=[bash]
    getMemberDeltasMock.mockResolvedValueOnce({
      ...EMPTY_DELTAS,
      addedTools: ['bash'],
      removedTools: ['read_file'],
    });
    render(
      <MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />,
    );
    await openGroup('Shell');
    expect((screen.getByLabelText('终端命令（bash）') as HTMLInputElement).checked).toBe(true);
    await openGroup('文件');
    expect((screen.getByLabelText('读取文件（read_file）') as HTMLInputElement).checked).toBe(false);
  });

  it('override 模式显示图例行（逐字）且不再出现默认值文案', async () => {
    allocationGet.mockResolvedValueOnce({
      workspaceId: 'ws-1',
      tools: ['grep'],
      mcps: [],
      skills: [],
    } satisfies WorkspaceAllocation);
    render(
      <MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />,
    );
    await waitFor(() => {
      expect(
        screen.getByText('无标记 = 跟随默认（定义 + 工作空间）；虚线 = 默认启用但已在此移除；右上 + = 本成员追加'),
      ).toBeInTheDocument();
    });
    // 原「默认（def + workspace）：… 勾选 = 保留/添加；取消 = 移除」三段提示随 CapabilityTabs 退场，
    // 由面板的图例行取代（规格 §3.5）
    expect(screen.queryByText(/默认（def \+ workspace）/)).not.toBeInTheDocument();
    expect(screen.queryByText(/勾选 = 保留\/添加/)).not.toBeInTheDocument();
    expect(screen.queryByText(/取消 = 移除/)).not.toBeInTheDocument();
  });
});

describe('MemberEditDialog — 改 added', () => {
  it('勾选非默认工具 → 保存 → setMemberDeltas 收到 addedTools 含该工具', async () => {
    // default=[read_file], 勾 bash → value=[read_file, bash]
    // addedTools=[bash], removedTools=[]
    render(
      <MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />,
    );
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(setMemberDeltasMock).toHaveBeenCalledTimes(1);
    });
    const [instanceId, deltas] = setMemberDeltasMock.mock.calls[0]!;
    expect(instanceId).toBe('inst-1');
    expect(deltas.addedTools).toEqual(['bash']);
    expect(deltas.removedTools).toEqual([]);
  });
});

describe('MemberEditDialog — 改 removed', () => {
  it('取消默认工具 → 保存 → setMemberDeltas 收到 removedTools 含该工具', async () => {
    // default=[read_file], 取消 read_file → value=[]
    // addedTools=[], removedTools=[read_file]
    render(
      <MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />,
    );
    await openGroup('文件');
    fireEvent.click(screen.getByLabelText('读取文件（read_file）'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(setMemberDeltasMock).toHaveBeenCalledTimes(1);
    });
    const [, deltas] = setMemberDeltasMock.mock.calls[0]!;
    expect(deltas.addedTools).toEqual([]);
    expect(deltas.removedTools).toEqual(['read_file']);
  });
});

describe('MemberEditDialog — 保存全量', () => {
  it('同时 added + removed → deltas 同时含 addedTools 和 removedTools', async () => {
    // default=[read_file], 勾 bash + 取消 read_file → value=[bash]
    render(
      <MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />,
    );
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）'));
    await openGroup('文件');
    fireEvent.click(screen.getByLabelText('读取文件（read_file）'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(setMemberDeltasMock).toHaveBeenCalledTimes(1);
    });
    const [, deltas] = setMemberDeltasMock.mock.calls[0]!;
    expect(deltas.addedTools).toEqual(['bash']);
    expect(deltas.removedTools).toEqual(['read_file']);
  });

  it('取消按钮不触发 updateDefinition / setMemberDeltas，调用 onClose', async () => {
    const onClose = vi.fn();
    render(
      <MemberEditDialog member={buildMember()} def={buildDef()} onClose={onClose} />,
    );
    await openGroup('Shell');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(setMemberDeltasMock).not.toHaveBeenCalled();
    expect(updateDefinition).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('MemberEditDialog — 重启提示', () => {
  it('agent 运行中 + delta 变化 → 保存后显示重启提示', async () => {
    render(
      <MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />,
    );
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(setMemberDeltasMock).toHaveBeenCalledTimes(1);
    });
    // 弹出重启提示
    expect(screen.getByText(/需重启/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '立即重启' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '稍后' })).toBeInTheDocument();
    // D16：「稍后」生效语义人话（模型/能力 spawn 定型——无下次派发自动拾取链路）
    expect(screen.getByText(/下次启动时生效/)).toBeInTheDocument();
  });

  it('agent 运行中 + 仅模型变化（deltas 无变化）→ 同样显示重启提示', async () => {
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    // 等模型下拉加载完成
    await screen.findByRole('option', { name: 'm2' });
    fireEvent.change(screen.getByLabelText('模型名'), { target: { value: 'm2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(updateDefinition).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText(/需重启/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '立即重启' })).toBeInTheDocument();
  });

  it('点击 [立即重启] → stopMember + startMember + onClose', async () => {
    workspaceGet.mockResolvedValueOnce({
      id: 'ws-1',
      name: 'WS',
      description: '',
      directoryPath: '/tmp',
      gitInitialized: true,
      createdAt: '',
      ownerId: 'u',
      iconEmoji: '📁',
      defaultAgentInstanceId: null,
    } satisfies Workspace);
    const onClose = vi.fn();
    render(
      <MemberEditDialog member={buildMember()} def={buildDef()} onClose={onClose} />,
    );
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '立即重启' })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '立即重启' }));

    await waitFor(() => {
      expect(stopMemberMock).toHaveBeenCalledWith('inst-1');
    });
    await waitFor(() => {
      expect(startMemberMock).toHaveBeenCalledTimes(1);
    });
    // startMember 收到 member + wsId
    const startArgs = startMemberMock.mock.calls[0]!;
    expect(startArgs[0]?.instanceId).toBe('inst-1');
    expect(startArgs[1]).toBe('ws-1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('agent 未运行 → 保存后直接关闭（不弹重启提示）', async () => {
    const onClose = vi.fn();
    render(
      <MemberEditDialog member={buildMember({ lastRunning: false })} def={buildDef()} onClose={onClose} />,
    );
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    // 无重启提示
    expect(screen.queryByText(/需重启/)).not.toBeInTheDocument();
    expect(stopMemberMock).not.toHaveBeenCalled();
  });

  it('点击 [稍后] → 关闭弹窗（不重启）', async () => {
    const onClose = vi.fn();
    render(
      <MemberEditDialog member={buildMember()} def={buildDef()} onClose={onClose} />,
    );
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '稍后' })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '稍后' }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(stopMemberMock).not.toHaveBeenCalled();
  });
});

// ── 插件总闸 Task 13（2026-12-05 设计 R6）：成员不可用时「在线」判定经 lib/member-status ──
describe('MemberEditDialog — 成员不可用（插件总闸 Task 13）', () => {
  it('成员不可用（lastRunning 仍为 true）+ delta 变化 → 保存后直接关闭：不提示重启、不启停', async () => {
    const onClose = vi.fn();
    render(
      <MemberEditDialog
        // 被挂起的成员保留 lastRunning = true（在线意图）；不可用只看 unavailableReason
        member={buildMember({ lastRunning: true, unavailableReason: 'plugin_disabled' })}
        def={buildDef()}
        onClose={onClose}
      />,
    );
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(setMemberDeltasMock).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    // 改动照常落库（保存本身不受影响）
    expect(setMemberDeltasMock.mock.calls[0]![1]).toMatchObject({ addedTools: ['bash'] });
    // 没有「需重启」提示态（那会替换整个弹窗、并吞掉关闭）
    expect(screen.queryByText(/需重启/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '立即重启' })).not.toBeInTheDocument();
    expect(stopMemberMock).not.toHaveBeenCalled();
    expect(startMemberMock).not.toHaveBeenCalled();
  });

  it('边界：unavailableReason 为 null 的在线成员照旧提示重启（既有行为不变）', async () => {
    render(
      <MemberEditDialog
        member={buildMember({ lastRunning: true, unavailableReason: null })}
        def={buildDef()}
        onClose={() => {}}
      />,
    );
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(setMemberDeltasMock).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText(/需重启/)).toBeInTheDocument();
  });
});

describe('MemberEditDialog — 模型区（全局定义）', () => {
  it('显示全局影响提示文案与初始模型（def 的 provider/model）', async () => {
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    // 左栏提示文案逐字（规格 §3.5 / 预览 rev2 成员编辑帧）
    expect(screen.getByText('模型为全局定义属性，修改对所有工作空间的同名智能体生效。')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByLabelText('模型名')).toHaveValue('m');
    });
  });

  it('模型未变化保存 → updateDefinition 不被调用', async () => {
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）')); // 只改能力
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(setMemberDeltasMock).toHaveBeenCalledTimes(1);
    });
    expect(updateDefinition).not.toHaveBeenCalled();
  });

  it('换模型保存成功 → 刷新共享 definitions store（成员行/重开弹窗可见新模型）', async () => {
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    await screen.findByRole('option', { name: 'm2' });
    fireEvent.change(screen.getByLabelText('模型名'), { target: { value: 'm2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(updateDefinition).toHaveBeenCalledTimes(1);
    });
    expect(loadDefinitionsMock).toHaveBeenCalledWith('ws-1');
  });

  it('模型未变保存 → 不刷新 definitions（避免无谓 IPC）', async () => {
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(setMemberDeltasMock).toHaveBeenCalledTimes(1);
    });
    expect(loadDefinitionsMock).not.toHaveBeenCalled();
  });

  it('换模型保存 → updateDefinition(def.id, 新 provider/model) 先于 setMemberDeltas', async () => {
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    await screen.findByRole('option', { name: 'm2' });
    fireEvent.change(screen.getByLabelText('模型供应商*'), { target: { value: 'p2' } });
    // 切 p2 触发 picker 联动重置（模型清空）；再切回 p1 走缓存路径，覆盖重置→重选链
    fireEvent.change(screen.getByLabelText('模型供应商*'), { target: { value: 'p1' } });
    await screen.findByRole('option', { name: 'm2' });
    fireEvent.change(screen.getByLabelText('模型名'), { target: { value: 'm2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(updateDefinition).toHaveBeenCalledWith({
        id: 'def-1',
        modelProviderId: 'p1',
        modelName: 'm2',
        // 换模型触发覆盖重置（v31：提交对象含 thinkingJson；null=回退模型级）
        thinkingJson: null,
      });
    });
    // 保存链同时落能力 deltas（顺序保证由实现中 await updateDefinition 先于
    // setMemberDeltasAction 承担——momo-test-rules：断言调用与字段，不做时序细节断言）
    expect(setMemberDeltasMock).toHaveBeenCalled();
  });

  it('API Key 区已移除（无 key 输入框）', async () => {
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    await openGroup('Shell');
    expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument();
    expect(screen.queryByText(/当前使用独立 API key override/)).not.toBeInTheDocument();
  });

  it('updateDefinition 失败 → error 展示且弹窗不关闭', async () => {
    updateDefinition.mockRejectedValue(new Error('Agent 定义不存在: def-1'));
    const onClose = vi.fn();
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={onClose} />);
    await screen.findByRole('option', { name: 'm2' });
    fireEvent.change(screen.getByLabelText('模型名'), { target: { value: 'm2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('Agent 定义不存在: def-1')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('换供应商后模型被清空即保存 → 拦截报错且不调 updateDefinition / 不关窗', async () => {
    const onClose = vi.fn();
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={onClose} />);
    // 等初始模型加载完成
    await waitFor(() => {
      expect(screen.getByLabelText('模型名')).toHaveValue('m');
    });
    // 切供应商 → picker 联动清空模型（onModelChange('')）
    fireEvent.change(screen.getByLabelText('模型供应商*'), { target: { value: 'p2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('请选择模型供应商与模型')).toBeInTheDocument();
    expect(updateDefinition).not.toHaveBeenCalled();
    expect(setMemberDeltasMock).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});


// ── 功能全面性规则案例：插件工具成员级覆盖（builtin 只读对象的管理通道）──
// 2026-11-04：插件分组并入工具 tab；换 CapabilityPanel 后（2026-12-03）插件分组是目录里的一条
// （带「插件」徽标）——组头与名牌只在该组选中时渲染，断言前先点目录条目切过去
describe('MemberEditDialog — 插件工具覆盖（铁律 4/5：builtin 存量场景）', () => {
  const TOOLS = [
    { pluginId: 'cg', pluginName: 'Codegraph 代码图谱', toolName: 'explore', fullName: 'plugin:cg/explore', description: '查图谱' },
    { pluginId: 'cg', pluginName: 'Codegraph 代码图谱', toolName: 'status', fullName: 'plugin:cg/status', description: '索引状态' },
  ];

  /** 等插件分组进目录（目录 IPC + 装配面 IPC 均异步）并切过去 */
  async function openPluginGroup(): Promise<void> {
    const name = /^Codegraph 代码图谱 \d+\/2$/;
    await screen.findByRole('tab', { name });
    fireEvent.click(screen.getByRole('tab', { name }));
  }

  it('builtin agent（只读定义）渲染插件分组；新语义默认全不勾，组头勾选 → addedPluginTools 授权行', async () => {
    listAssembledTools.mockResolvedValue(TOOLS);
    const def = buildDef({ id: 'builtin-coder', name: 'Smith', source: 'builtin' as AgentDefinition['source'] });
    render(<MemberEditDialog member={buildMember()} def={def} onClose={() => {}} />);
    await openPluginGroup();
    // 默认关（spec 2026-10-21 §6：插件工具默认不给任何 agent；def 无声明）
    expect(screen.getByLabelText('启用插件 Codegraph 代码图谱 全部工具')).not.toBeChecked();
    expect(screen.getByText('0/2')).toBeInTheDocument();
    expect(screen.getByLabelText('启用 plugin:cg/explore')).not.toBeChecked();
    fireEvent.click(screen.getByLabelText('启用插件 Codegraph 代码图谱 全部工具'));
    fireEvent.click(screen.getByText('保存'));
    await waitFor(() => expect(setMemberDeltasMock).toHaveBeenCalled());
    const arg = setMemberDeltasMock.mock.calls[0]![1] as AssignmentDeltas;
    expect(arg.addedPluginTools).toEqual(['plugin:cg/*']);
    expect(arg.removedPluginTools).toEqual([]);
  });

  it('定义级禁用（黑名单最高优先）：勾选写 added 行但生效被 def 禁压制（checked 回弹）', async () => {
    listAssembledTools.mockResolvedValue(TOOLS);
    getMemberDeltasMock.mockResolvedValue({ ...EMPTY_DELTAS });
    const def = buildDef({ deniedTools: ['plugin:cg/*'] });
    render(<MemberEditDialog member={buildMember()} def={def} onClose={() => {}} />);
    await openPluginGroup();
    expect(screen.getByLabelText('启用插件 Codegraph 代码图谱 全部工具')).not.toBeChecked();
    fireEvent.click(screen.getByLabelText('启用插件 Codegraph 代码图谱 全部工具'));
    fireEvent.click(screen.getByText('保存'));
    await waitFor(() => expect(setMemberDeltasMock).toHaveBeenCalled());
    const arg = setMemberDeltasMock.mock.calls[0]![1] as AssignmentDeltas;
    // 行照写（引擎侧公式 deny 优先压制——勾选意图留档）
    expect(arg.addedPluginTools).toEqual(['plugin:cg/*']);
  });

  it('ws 级授权（allocation.tools 含 plugin: 模式）作为勾选基线点亮（终审 I-1 修复锁）', async () => {
    listAssembledTools.mockResolvedValue(TOOLS);
    getMemberDeltasMock.mockResolvedValue({ ...EMPTY_DELTAS });
    allocationGet.mockResolvedValue({
      workspaceId: buildMember().workspaceId, tools: ['plugin:cg/*'], mcps: [], skills: [],
    } satisfies WorkspaceAllocation);
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    await openPluginGroup();
    expect(screen.getByLabelText('启用 plugin:cg/explore')).toBeChecked();
    expect(screen.getByLabelText('启用 plugin:cg/status')).toBeChecked();
  });

  it('插件预置 agent（def.defaultTools 声明 plugin: ref）→ 声明即授权默认勾选（2026-11-04 与 MCP/Skill 对齐）；取消写 removed 行', async () => {
    listAssembledTools.mockResolvedValue(TOOLS);
    getMemberDeltasMock.mockResolvedValue({ ...EMPTY_DELTAS });
    allocationGet.mockResolvedValue({
      workspaceId: buildMember().workspaceId, tools: [], mcps: [], skills: [],
    } satisfies WorkspaceAllocation);
    const def = buildDef({
      defaultTools: [
        { kind: 'builtin', ref: 'read_file' },
        { kind: 'builtin', ref: 'plugin:cg/explore' },
      ],
    });
    render(<MemberEditDialog member={buildMember()} def={def} onClose={() => {}} />);
    await openPluginGroup();
    // def 声明 → 默认勾选（electron spawn 侧授权集同步纳入 def 声明）
    expect(screen.getByLabelText('启用 plugin:cg/explore')).toBeChecked();
    expect(screen.getByLabelText('启用 plugin:cg/status')).not.toBeChecked();
    expect(screen.getByText('1/2')).toBeInTheDocument();
    // 旧语义的「声明未授权」警告补丁随修复撤除
    expect(screen.queryByText(/声明了.*插件工具但当前未授权/)).not.toBeInTheDocument();
    // 取消 def 声明的工具 → 写 removedPluginTools 行（成员级反向取消，deny 优先）
    fireEvent.click(screen.getByLabelText('启用 plugin:cg/explore'));
    fireEvent.click(screen.getByText('保存'));
    await waitFor(() => expect(setMemberDeltasMock).toHaveBeenCalled());
    const arg = setMemberDeltasMock.mock.calls[0]![1] as AssignmentDeltas;
    expect(arg.addedPluginTools).toEqual([]);
    expect(arg.removedPluginTools).toEqual(['plugin:cg/explore']);
  });

  it('打开时回放成员级授权初值（added 行点亮对应工具；未授权不亮）', async () => {
    listAssembledTools.mockResolvedValue(TOOLS);
    getMemberDeltasMock.mockResolvedValue({
      ...EMPTY_DELTAS,
      addedPluginTools: ['plugin:cg/status'],
    });
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    await openPluginGroup();
    expect(screen.getByLabelText('启用 plugin:cg/status')).toBeChecked();
    expect(screen.getByLabelText('启用 plugin:cg/explore')).not.toBeChecked();
  });

  // ── 例外标记（spec 2026-12-03 §3.5）：插件一侧按「无成员覆盖时的授权集」反推 ──
  // 名牌根节点（label）的 data-marker 是面板的锚点（CapabilityPanel.test 同款）：added / removed

  it('例外标记按授权基线反推：成员取消的默认授权带「已移除」、成员追加的带「追加」', async () => {
    listAssembledTools.mockResolvedValue(TOOLS);
    // def 声明 explore（进基线）；成员追加 status、取消 explore
    getMemberDeltasMock.mockResolvedValue({
      ...EMPTY_DELTAS,
      addedPluginTools: ['plugin:cg/status'],
      removedPluginTools: ['plugin:cg/explore'],
    });
    const def = buildDef({
      defaultTools: [
        { kind: 'builtin', ref: 'read_file' },
        { kind: 'builtin', ref: 'plugin:cg/explore' },
      ],
    });
    render(<MemberEditDialog member={buildMember()} def={def} onClose={() => {}} />);
    await openPluginGroup();
    const explore = screen.getByLabelText('启用 plugin:cg/explore');
    expect(explore).not.toBeChecked();
    expect(explore.closest('label')).toHaveAttribute('data-marker', 'removed');
    const status = screen.getByLabelText('启用 plugin:cg/status');
    expect(status).toBeChecked();
    expect(status.closest('label')).toHaveAttribute('data-marker', 'added');
  });

  it('定义级禁掉的插件工具不算「已在此移除」（插件基线已扣除 def 禁）；ws 授权内的一律无标记', async () => {
    listAssembledTools.mockResolvedValue(TOOLS);
    allocationGet.mockResolvedValue({
      workspaceId: buildMember().workspaceId, tools: ['plugin:cg/*'], mcps: [], skills: [],
    } satisfies WorkspaceAllocation);
    getMemberDeltasMock.mockResolvedValue({ ...EMPTY_DELTAS });
    const def = buildDef({ deniedTools: ['plugin:cg/status'] });
    render(<MemberEditDialog member={buildMember()} def={def} onClose={() => {}} />);
    await openPluginGroup();
    // status：ws 授权整组、但被定义级禁掉 → 未勾且无标记（不是本成员移除的）
    const status = screen.getByLabelText('启用 plugin:cg/status');
    expect(status).not.toBeChecked();
    expect(status.closest('label')).not.toHaveAttribute('data-marker');
    // explore：ws 授权、未禁 → 已勾、无标记
    const explore = screen.getByLabelText('启用 plugin:cg/explore');
    expect(explore).toBeChecked();
    expect(explore.closest('label')).not.toHaveAttribute('data-marker');
  });
});

// ── agent 配置界面统一（spec 2026-12-03 §3.5）：双栏壳 + 例外标记 ──
// 标记由弹窗经 deriveOverrideMarkers 按「default（def + ws allocation）」反推、经 markers 传给面板；
// 面板只负责画。左栏的只读文本行用 data-testid（ro-name / ro-slug）取。
describe('MemberEditDialog — 双栏壳与例外标记（spec 2026-12-03 §3.5）', () => {
  it('左栏：图标静态（非按钮）、名称 / 标识符只读文本行、全局影响提示、提示词只读；右栏 override 面板无快速填充', async () => {
    render(
      <MemberEditDialog member={buildMember()} def={buildDef({ systemPrompt: '你是测试 agent' })} onClose={() => {}} />,
    );
    const left = within(screen.getByTestId('agent-form-left'));
    expect(screen.getByTestId('ro-name')).toHaveTextContent('测试 agent');
    expect(screen.getByTestId('ro-slug')).toHaveTextContent('test');
    expect(left.getByText('模型为全局定义属性，修改对所有工作空间的同名智能体生效。')).toBeInTheDocument();
    // 图标是用户数据（iconEmoji）的静态展示：左栏没有可点的图标按钮
    expect(left.getByText('🤖')).toBeInTheDocument();
    expect(left.queryByRole('button', { name: '图标' })).toBeNull();
    // 名称 / 标识符 / 提示词不可编辑：没有对应输入框；提示词是只读 textarea
    expect(left.queryByRole('textbox', { name: '名称' })).toBeNull();
    expect(left.queryByRole('textbox', { name: '标识符' })).toBeNull();
    const prompt = left.getByLabelText('系统提示词');
    expect(prompt.tagName).toBe('TEXTAREA');
    expect(prompt).toHaveValue('你是测试 agent');
    expect(prompt).toHaveAttribute('readonly');
    // 左栏不列描述字段（规格 §3.5）
    expect(left.queryByText('描述')).toBeNull();
    // 右栏是能力面板（allocation / deltas 加载完成后才挂载）；成员编辑是相对默认的覆盖，
    // 没有快速填充（规格 §3.2.5）
    const panel = await screen.findByTestId('capability-panel');
    expect(within(screen.getByTestId('agent-form-right')).getByTestId('capability-panel')).toBe(panel);
    expect(screen.getByText('无标记 = 跟随默认（定义 + 工作空间）；虚线 = 默认启用但已在此移除；右上 + = 本成员追加')).toBeInTheDocument();
    await openGroup('Shell');
    expect(screen.queryByRole('button', { name: /^(标准|全部) · \d+ 个$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: '清空' })).toBeNull();
  });

  it('例外标记按 default 反推：成员追加的工具带「追加」、移除的默认工具带「已移除」、跟随默认的无标记', async () => {
    // default=[read_file], deltas: added=[bash], removed=[read_file] → value=[bash]
    getMemberDeltasMock.mockResolvedValueOnce({
      ...EMPTY_DELTAS,
      addedTools: ['bash'],
      removedTools: ['read_file'],
    });
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    // 初始选中第一个有已启用工具的分组 = Shell（bash 已勾、是本成员追加的）
    const bash = await screen.findByRole('checkbox', { name: '终端命令（bash）' });
    expect(bash).toBeChecked();
    expect(bash.closest('label')).toHaveAttribute('data-marker', 'added');
    await openGroup('文件');
    const readFile = screen.getByRole('checkbox', { name: '读取文件（read_file）' });
    expect(readFile).not.toBeChecked();
    expect(readFile.closest('label')).toHaveAttribute('data-marker', 'removed');
    // 既不在 default 也不在 value 的行：无标记
    await openGroup('搜索');
    const grep = screen.getByRole('checkbox', { name: '内容搜索（grep）' });
    expect(grep.closest('label')).not.toHaveAttribute('data-marker');
    // 标记随勾选实时重算：勾上 grep（不在 default）→ 变成「追加」
    fireEvent.click(grep);
    expect(grep).toBeChecked();
    expect(grep.closest('label')).toHaveAttribute('data-marker', 'added');
  });

  it('例外标记的「默认」= 定义 + 工作空间：ws 分配的工具已勾选且无标记（不是本成员追加）', async () => {
    // def.defaultTools=[read_file], allocation.tools=[grep] → default=[read_file, grep]，无 deltas
    allocationGet.mockResolvedValue({
      workspaceId: 'ws-1',
      tools: ['grep'],
      mcps: [],
      skills: [],
    } satisfies WorkspaceAllocation);
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    await openGroup('搜索');
    const grep = screen.getByRole('checkbox', { name: '内容搜索（grep）' });
    expect(grep).toBeChecked();
    expect(grep.closest('label')).not.toHaveAttribute('data-marker');
  });
});
