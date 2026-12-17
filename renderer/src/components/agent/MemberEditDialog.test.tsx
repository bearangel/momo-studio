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
// 模型区（2026-12-15 成员级模型配置，spec §9.1）：模型是成员配置，不再写 agent_definitions。
//   - 跟随定义（无覆盖）：置灰显示定义的模型 +「跟随定义」+「单独设置」
//   - 已单独设置：ProviderModelPicker + ThinkingOverrideControl（编辑成员覆盖的 thinkingJson）
//     +「恢复跟随定义」
//   - 保存：模型有变 → store.setMemberModel（null = 恢复跟随定义），先于 setMemberDeltas；
//     不调 updateDefinition（留作哨兵——保存链不得再写定义）；能力 deltas 的保存链不变
//   - pendingRestart 条件 = deltasChanged && isMemberOnline(member)：只改模型不进（模型走池内
//     重配置、下一轮生效），能力随 spawn 定型才需要重启
//   - 密钥覆盖归属提示（spec §5.4）：apiKeyOverrideProviderId 与当前生效模型的供应商比对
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
import type { WorkspaceAgentMember, AgentDefinition, AssignmentDeltas, WorkspaceAllocation, Workspace, ToolCatalogEntry, ModelProvider, ProviderModel } from '../../ipc/types';

// ---- mock IPC 桩（capability tabs / allocation / workspace.get / provider / agent 直接走 ipc） ----
const allocationGet = vi.fn();
const workspaceGet = vi.fn();
const resourceList = vi.fn();
const providerListModels = vi.fn();
const providerList = vi.fn();
/** 哨兵：成员编辑的保存链不得再写定义（spec 2026-12-15 §9.1）——调用一次即锁红 */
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
const setMemberModelMock = vi.fn();
const listAssembledTools = vi.fn();

const mockApi = {
  allocation: { get: allocationGet },
  workspace: { get: workspaceGet },
  resource: { list: resourceList },
  provider: { listModels: providerListModels, list: providerList },
  agent: { updateDefinition },
  tools: { getCatalog },
  plugin: { listAssembledTools },
};

/**
 * provider.store 的真实 loadProviders（模块加载时、被 beforeEach 的桩替换之前取）——
 * 「跟随态下弹窗自己拉供应商列表」那条用例要走真实现 + IPC 边界桩（mock 收窄）。
 */
const realLoadProviders = useProviderStore.getState().loadProviders;

const PROVIDERS: ModelProvider[] = [
  { id: 'p1', name: 'P1', baseUrl: 'https://a', defaultModel: null, isDefault: true, createdAt: '', platform: 'openai', presetKey: null, maxConcurrency: null },
  { id: 'p2', name: 'P2', baseUrl: 'https://b', defaultModel: null, isDefault: false, createdAt: '', platform: 'openai', presetKey: null, maxConcurrency: null },
];

/** p1 的两个已启用模型（与 buildDef 的 p1 / m 对齐；第二个是换模型用的目标） */
const P1_MODELS: ProviderModel[] = [
  { providerId: 'p1', modelId: 'm', enabled: true, addedAt: 0, contextWindow: null, thinkingJson: null, reasoning: { kind: 'none' }, effectiveWindow: null, vision: false, kind: 'chat', kindOverride: null, effectiveVision: false },
  { providerId: 'p1', modelId: 'm2', enabled: true, addedAt: 1, contextWindow: null, thinkingJson: null, reasoning: { kind: 'none' }, effectiveWindow: null, vision: false, kind: 'chat', kindOverride: null, effectiveVision: false },
];

/** 带思维档位的 m（reasoning 非 none 时 ThinkingOverrideControl 才渲染） */
const EFFORT_M: ProviderModel = { ...P1_MODELS[0]!, reasoning: { kind: 'effort', values: ['low', 'high'], default: 'low' } };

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
  providerList.mockReset();
  updateDefinition.mockReset();
  getCatalog.mockReset();
  getMemberDeltasMock.mockReset();
  listAssembledTools.mockReset().mockResolvedValue([]);
  setMemberDeltasMock.mockReset();
  stopMemberMock.mockReset();
  startMemberMock.mockReset();
  setMemberModelMock.mockReset();

  allocationGet.mockResolvedValue({ workspaceId: 'ws-1', tools: [], mcps: [], skills: [] } satisfies WorkspaceAllocation);
  workspaceGet.mockResolvedValue(null);
  resourceList.mockResolvedValue([]);
  getCatalog.mockResolvedValue({ tools: MOCK_CATALOG, mechanismTools: [] });
  // 默认返回 p1 的两个已启用模型（与 buildDef.modelProviderId='p1' / modelName='m' 对齐）
  providerListModels.mockResolvedValue(P1_MODELS);
  providerList.mockResolvedValue(PROVIDERS);
  updateDefinition.mockResolvedValue(undefined);
  getMemberDeltasMock.mockResolvedValue({ ...EMPTY_DELTAS });
  setMemberDeltasMock.mockResolvedValue(undefined);
  stopMemberMock.mockResolvedValue(undefined);
  startMemberMock.mockResolvedValue(undefined);
  setMemberModelMock.mockResolvedValue(undefined);

  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

  useProviderStore.setState({
    providers: PROVIDERS,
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
    loadDefinitions: vi.fn(),
    loadMembers: vi.fn(),
    loadBuiltinSuggestions: vi.fn(),
    addMember: vi.fn(),
    deleteDefinition: vi.fn(),
    getMemberDeltas: getMemberDeltasMock,
    setMemberDeltas: setMemberDeltasMock,
    setMemberModel: setMemberModelMock,
    stopMember: stopMemberMock,
    startMember: startMemberMock,
    reset: vi.fn(),
  });
});

/** 成员清单载荷的模型三字段（electron rowToMember 恒带键）：跟随定义、无覆盖密钥 */
const MEMBER_FOLLOWING = {
  modelOverride: null,
  effectiveModel: { providerId: 'p1', modelName: 'm', thinkingJson: null },
  apiKeyOverrideProviderId: null,
} satisfies Partial<WorkspaceAgentMember>;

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
    ...MEMBER_FOLLOWING,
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

/** 右栏加载中不出页脚按钮——等「保存」出现再点（模型区用例不改能力、不经 openGroup） */
async function saveButton(): Promise<HTMLButtonElement> {
  return screen.findByRole('button', { name: '保存' });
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

  it('取消按钮不触发 setMemberModel / updateDefinition / setMemberDeltas，调用 onClose', async () => {
    const onClose = vi.fn();
    render(
      <MemberEditDialog member={buildMember()} def={buildDef()} onClose={onClose} />,
    );
    await openGroup('Shell');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(setMemberDeltasMock).not.toHaveBeenCalled();
    expect(updateDefinition).not.toHaveBeenCalled();
    expect(setMemberModelMock).not.toHaveBeenCalled();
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

  // 「只改模型不进待重启提示态」的锁在下方「待重启提示只在能力变更时出现」一组（spec 2026-12-15 §9.1：
  // 模型走池内重配置、下一轮生效，不需要重启——旧的「仅模型变化 → 同样显示重启提示」随模型改为成员配置而作废）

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

// ── 模型区 = 成员配置（2026-12-15 成员级模型配置，spec §9.1）：取代旧的「全局定义属性」一组锁 ──
// 三态：跟随定义（无覆盖）/ 已单独设置（成员覆盖）/ 恢复跟随定义（草稿，保存才落库）。
// 写入只经 store.setMemberModel（instanceId, MemberModelRef | null）；updateDefinition 留作哨兵。
describe('MemberEditDialog — 模型区（成员配置，spec 2026-12-15 §9.1）', () => {
  it('旧「模型为全局定义属性…」提示不再出现', async () => {
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    expect(
      screen.queryByText('模型为全局定义属性，修改对所有工作空间的同名智能体生效。'),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/全局定义属性/)).not.toBeInTheDocument();
    expect(screen.queryByText(/同名智能体生效/)).not.toBeInTheDocument();
  });

  it('跟随定义态（无覆盖）：置灰显示定义的模型 +「跟随定义」+「单独设置」；不出供应商 / 模型下拉与思维模式控件', async () => {
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    const following = screen.getByTestId('member-model-following');
    // 生效模型（= 定义的模型）+「跟随定义」字样
    expect(following.textContent).toBe('m跟随定义');
    expect(within(following).getByText('跟随定义')).toBeInTheDocument();
    // 置灰：三级文字（与成员卡片上的模型名同档），不是主文字色
    expect(following).toHaveClass('text-tertiary');
    expect(following).not.toHaveClass('text-primary');
    expect(screen.getByRole('button', { name: '单独设置' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '恢复跟随定义' })).not.toBeInTheDocument();
    // 跟随态模型不可改：不渲染选择器
    expect(screen.queryByLabelText('模型供应商*')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('模型名')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('思维模式')).not.toBeInTheDocument();
  });

  it('跟随定义态 + 定义没有模型（生效模型为空）→ 显示「未配置」', async () => {
    render(
      <MemberEditDialog
        member={buildMember({ effectiveModel: null })}
        def={buildDef({ modelProviderId: null, modelName: '' })}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId('member-model-following').textContent).toBe('未配置跟随定义');
  });

  it('跟随定义态 + 生效模型的模型名是空串 → 同样显示「未配置」（空串 / null 一个口径，不留空白）', async () => {
    render(
      <MemberEditDialog
        member={buildMember({
          modelOverride: null,
          effectiveModel: { providerId: 'p2', modelName: '', thinkingJson: null },
        })}
        def={buildDef({ modelProviderId: 'p2', modelName: '' })}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId('member-model-following').textContent).toBe('未配置跟随定义');
  });

  it('跟随定义态只改能力保存 → 不调 setMemberModel / updateDefinition（Review Focus 4），能力照常落库', async () => {
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）'));
    fireEvent.click(await saveButton());
    await waitFor(() => {
      expect(setMemberDeltasMock).toHaveBeenCalledTimes(1);
    });
    expect(setMemberDeltasMock.mock.calls[0]![1]).toMatchObject({ addedTools: ['bash'] });
    expect(setMemberModelMock).not.toHaveBeenCalled();
    expect(updateDefinition).not.toHaveBeenCalled();
  });

  it('跟随定义态什么都没改就保存 → 不调 setMemberModel，直接关闭（能力 deltas 仍是全量替换，既有行为）', async () => {
    const onClose = vi.fn();
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={onClose} />);
    fireEvent.click(await saveButton());
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(setMemberModelMock).not.toHaveBeenCalled();
    expect(updateDefinition).not.toHaveBeenCalled();
    expect(setMemberDeltasMock).toHaveBeenCalledTimes(1);
  });

  it('单独设置：点「单独设置」→ 出现供应商 / 模型下拉与「恢复跟随定义」，跟随态的置灰行消失', async () => {
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
    expect(screen.queryByTestId('member-model-following')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '单独设置' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '恢复跟随定义' })).toBeInTheDocument();
    expect(screen.getByText('已单独设置')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByLabelText('模型供应商*')).toHaveValue('p1');
    });
    await screen.findByRole('option', { name: 'm2' });
    expect(screen.getByLabelText('模型名')).toHaveValue('m');
  });

  it('单独设置：选供应商与模型保存 → setMemberModel(inst-1, { providerId, modelName, thinkingJson })，不调 updateDefinition', async () => {
    const onClose = vi.fn();
    render(
      <MemberEditDialog member={buildMember({ lastRunning: false })} def={buildDef()} onClose={onClose} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
    await screen.findByRole('option', { name: 'm2' });
    fireEvent.change(screen.getByLabelText('模型名'), { target: { value: 'm2' } });
    fireEvent.click(await saveButton());
    await waitFor(() => {
      expect(setMemberModelMock).toHaveBeenCalledTimes(1);
    });
    expect(setMemberModelMock).toHaveBeenCalledWith('inst-1', {
      providerId: 'p1',
      modelName: 'm2',
      // 换模型触发思维配置重置（跟随模型级，不继承定义的——spec §5.2）
      thinkingJson: null,
    });
    expect(updateDefinition).not.toHaveBeenCalled();
    // 能力 deltas 的保存链不变（全量替换；本例无变化）
    expect(setMemberDeltasMock).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('单独设置的初值 = 当前生效模型（含思维配置）：不改直接保存 = 写入与生效等值的成员配置', async () => {
    // 定义给 m 配了「开启 / high」；成员单独设置后一个值都不改 → 覆盖原样带走这份思维配置
    //（保存不改 = 行为不变；真要换模型，上面的「换模型即重置」会把档位清掉）
    const thinking = { mode: 'on' as const, effort: 'high' };
    const member = buildMember({ effectiveModel: { providerId: 'p1', modelName: 'm', thinkingJson: thinking } });
    render(<MemberEditDialog member={member} def={buildDef({ thinkingJson: thinking })} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
    await screen.findByRole('option', { name: 'm2' });
    fireEvent.click(await saveButton());
    await waitFor(() => {
      expect(setMemberModelMock).toHaveBeenCalledWith('inst-1', {
        providerId: 'p1',
        modelName: 'm',
        thinkingJson: thinking,
      });
    });
    expect(updateDefinition).not.toHaveBeenCalled();
  });

  it('单独设置态改思维模式 → setMemberModel 收到成员覆盖的 thinkingJson（不写定义）', async () => {
    providerListModels.mockResolvedValue([EFFORT_M, P1_MODELS[1]!]);
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
    // 模型行就绪后思维模式控件才渲染（能力来自 ProviderModelPicker 的 onModelInfo）
    const thinking = await screen.findByLabelText('思维模式');
    expect(thinking).toHaveValue('inherit');
    fireEvent.change(thinking, { target: { value: 'on' } });
    fireEvent.change(screen.getByLabelText('思维档位'), { target: { value: 'high' } });
    fireEvent.click(await saveButton());
    await waitFor(() => {
      expect(setMemberModelMock).toHaveBeenCalledWith('inst-1', {
        providerId: 'p1',
        modelName: 'm',
        thinkingJson: { mode: 'on', effort: 'high' },
      });
    });
    expect(updateDefinition).not.toHaveBeenCalled();
  });

  it('单独设置态换模型 → 思维配置重置为 null（旧模型的档位不带到新模型上）', async () => {
    providerListModels.mockResolvedValue([EFFORT_M, P1_MODELS[1]!]);
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
    const thinking = await screen.findByLabelText('思维模式');
    fireEvent.change(thinking, { target: { value: 'on' } });
    fireEvent.change(screen.getByLabelText('思维档位'), { target: { value: 'high' } });
    fireEvent.change(screen.getByLabelText('模型名'), { target: { value: 'm2' } });
    // m2 不支持思维模式 → 控件整体隐藏（ThinkingOverrideControl 既有行为）
    await waitFor(() => {
      expect(screen.queryByLabelText('思维模式')).not.toBeInTheDocument();
    });
    fireEvent.click(await saveButton());
    await waitFor(() => {
      expect(setMemberModelMock).toHaveBeenCalledWith('inst-1', {
        providerId: 'p1',
        modelName: 'm2',
        thinkingJson: null,
      });
    });
  });

  describe('已有覆盖（已单独设置）', () => {
    const OVERRIDE = { providerId: 'p2', modelName: 'm-b', thinkingJson: null };
    const memberWithOverride = (overrides: Partial<WorkspaceAgentMember> = {}): WorkspaceAgentMember =>
      buildMember({ modelOverride: OVERRIDE, effectiveModel: OVERRIDE, ...overrides });

    beforeEach(() => {
      providerListModels.mockImplementation(async (providerId: string) =>
        providerId === 'p2' ? [{ ...P1_MODELS[0]!, providerId: 'p2', modelId: 'm-b' }] : P1_MODELS,
      );
    });

    it('打开即「已单独设置」态：下拉初值 = 成员覆盖的供应商 / 模型（不是定义的）', async () => {
      render(<MemberEditDialog member={memberWithOverride()} def={buildDef()} onClose={() => {}} />);
      expect(screen.queryByTestId('member-model-following')).not.toBeInTheDocument();
      expect(screen.getByText('已单独设置')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '恢复跟随定义' })).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByLabelText('模型供应商*')).toHaveValue('p2');
      });
      await screen.findByRole('option', { name: 'm-b' });
      // 定义是 p1 / m——成员覆盖优先
      expect(screen.getByLabelText('模型名')).toHaveValue('m-b');
      expect(screen.getByLabelText('模型名')).not.toHaveValue('m');
    });

    it('未改动保存 → 不调 setMemberModel（草稿与覆盖逐值相等即无变化——含思维配置，对象引用不同不算变）', async () => {
      providerListModels.mockResolvedValue([{ ...EFFORT_M, providerId: 'p2', modelId: 'm-b' }]);
      const override = { providerId: 'p2', modelName: 'm-b', thinkingJson: { mode: 'on' as const, effort: 'low' } };
      render(
        <MemberEditDialog
          member={memberWithOverride({ modelOverride: override, effectiveModel: override })}
          def={buildDef()}
          onClose={() => {}}
        />,
      );
      // 等思维档位控件回放覆盖里的 low（模型行已就绪）再保存
      expect(await screen.findByLabelText('思维档位')).toHaveValue('low');
      fireEvent.click(await saveButton());
      await waitFor(() => expect(setMemberDeltasMock).toHaveBeenCalledTimes(1));
      expect(setMemberModelMock).not.toHaveBeenCalled();
      expect(updateDefinition).not.toHaveBeenCalled();
    });

    it('已有覆盖只改思维档位（模型不变）→ 照样算有变：setMemberModel 收到新的 thinkingJson', async () => {
      providerListModels.mockResolvedValue([{ ...EFFORT_M, providerId: 'p2', modelId: 'm-b' }]);
      const override = { providerId: 'p2', modelName: 'm-b', thinkingJson: { mode: 'on' as const, effort: 'low' } };
      render(
        <MemberEditDialog
          member={memberWithOverride({ modelOverride: override, effectiveModel: override })}
          def={buildDef()}
          onClose={() => {}}
        />,
      );
      fireEvent.change(await screen.findByLabelText('思维档位'), { target: { value: 'high' } });
      fireEvent.click(await saveButton());
      await waitFor(() => {
        expect(setMemberModelMock).toHaveBeenCalledTimes(1);
      });
      expect(setMemberModelMock).toHaveBeenCalledWith('inst-1', {
        providerId: 'p2',
        modelName: 'm-b',
        thinkingJson: { mode: 'on', effort: 'high' },
      });
    });

    it('恢复跟随：点「恢复跟随定义」→ 回到跟随态、显示的是定义的模型（不是正在被移除的覆盖）→ 保存 → setMemberModel(inst-1, null)', async () => {
      const onClose = vi.fn();
      render(<MemberEditDialog member={memberWithOverride()} def={buildDef()} onClose={onClose} />);
      await screen.findByRole('option', { name: 'm-b' });
      fireEvent.click(screen.getByRole('button', { name: '恢复跟随定义' }));
      // 跟随态显示定义的模型 m——成员此刻的生效模型还是覆盖 p2 / m-b，不能照搬
      expect(screen.getByTestId('member-model-following').textContent).toBe('m跟随定义');
      expect(screen.queryByLabelText('模型供应商*')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '单独设置' })).toBeInTheDocument();
      fireEvent.click(await saveButton());
      await waitFor(() => {
        expect(setMemberModelMock).toHaveBeenCalledTimes(1);
      });
      expect(setMemberModelMock).toHaveBeenCalledWith('inst-1', null);
      expect(updateDefinition).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(onClose).toHaveBeenCalledTimes(1);
      });
    });

    it('思维档位改了又改回原值 = 无变化（逐值比较，不是引用比较）→ 不调 setMemberModel', async () => {
      providerListModels.mockResolvedValue([{ ...EFFORT_M, providerId: 'p2', modelId: 'm-b' }]);
      const override = { providerId: 'p2', modelName: 'm-b', thinkingJson: { mode: 'on' as const, effort: 'low' } };
      render(
        <MemberEditDialog
          member={memberWithOverride({ modelOverride: override, effectiveModel: override })}
          def={buildDef()}
          onClose={() => {}}
        />,
      );
      // 控件每次 onChange 都给新对象：low → high → low 之后与覆盖逐值相等
      const effort = await screen.findByLabelText('思维档位');
      fireEvent.change(effort, { target: { value: 'high' } });
      fireEvent.change(screen.getByLabelText('思维档位'), { target: { value: 'low' } });
      fireEvent.click(await saveButton());
      await waitFor(() => expect(setMemberDeltasMock).toHaveBeenCalledTimes(1));
      expect(setMemberModelMock).not.toHaveBeenCalled();
    });

    it('单独设置里改了模型又恢复跟随，再点「单独设置」→ 回到成员此刻的生效模型（不是改到一半的值）', async () => {
      render(<MemberEditDialog member={memberWithOverride()} def={buildDef()} onClose={() => {}} />);
      await screen.findByRole('option', { name: 'm-b' });
      // 改到一半：供应商换成 P1（picker 联动清空模型）
      fireEvent.change(screen.getByLabelText('模型供应商*'), { target: { value: 'p1' } });
      fireEvent.click(screen.getByRole('button', { name: '恢复跟随定义' }));
      fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
      await screen.findByRole('option', { name: 'm-b' });
      expect(screen.getByLabelText('模型供应商*')).toHaveValue('p2');
      expect(screen.getByLabelText('模型名')).toHaveValue('m-b');
    });

    it('恢复跟随后不保存直接取消 → 不调 setMemberModel', async () => {
      const onClose = vi.fn();
      render(<MemberEditDialog member={memberWithOverride()} def={buildDef()} onClose={onClose} />);
      await screen.findByRole('option', { name: 'm-b' });
      fireEvent.click(screen.getByRole('button', { name: '恢复跟随定义' }));
      fireEvent.click(screen.getByRole('button', { name: '取消' }));
      expect(setMemberModelMock).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('恢复跟随后再点「单独设置」→ 从成员此刻的生效模型重新起步（p2 / m-b），不留上一次的草稿', async () => {
      render(<MemberEditDialog member={memberWithOverride()} def={buildDef()} onClose={() => {}} />);
      await screen.findByRole('option', { name: 'm-b' });
      fireEvent.click(screen.getByRole('button', { name: '恢复跟随定义' }));
      fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
      await screen.findByRole('option', { name: 'm-b' });
      expect(screen.getByLabelText('模型供应商*')).toHaveValue('p2');
      expect(screen.getByLabelText('模型名')).toHaveValue('m-b');
    });
  });

  it('单独设置态换供应商后模型被清空即保存 → 拦截报错，不调 setMemberModel / setMemberDeltas、不关窗', async () => {
    const onClose = vi.fn();
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
    await screen.findByRole('option', { name: 'm2' });
    // 切供应商 → picker 联动清空模型（onModelChange('')）
    fireEvent.change(screen.getByLabelText('模型供应商*'), { target: { value: 'p2' } });
    expect(screen.getByLabelText('模型名')).toHaveValue('');
    fireEvent.click(await saveButton());
    expect(await screen.findByText('请选择模型供应商与模型')).toBeInTheDocument();
    expect(setMemberModelMock).not.toHaveBeenCalled();
    expect(setMemberDeltasMock).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('边界：定义没有模型时「单独设置」从空值起步，不选就保存 → 拦截报错、零写入', async () => {
    const onClose = vi.fn();
    render(
      <MemberEditDialog
        member={buildMember({ effectiveModel: null })}
        def={buildDef({ modelProviderId: null, modelName: '' })}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
    await waitFor(() => {
      expect(screen.getByLabelText('模型供应商*')).toHaveValue('');
    });
    // 未选供应商时模型下拉禁用（picker 既有行为）
    expect(screen.getByLabelText('模型名')).toBeDisabled();
    fireEvent.click(await saveButton());
    expect(await screen.findByText('请选择模型供应商与模型')).toBeInTheDocument();
    expect(setMemberModelMock).not.toHaveBeenCalled();
    expect(setMemberDeltasMock).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('setMemberModel 失败 → 错误原话展示、弹窗不关闭、能力 deltas 不落（模型先于 deltas）、不进待重启提示态', async () => {
    setMemberModelMock.mockRejectedValueOnce(new Error('供应商不存在: p1'));
    const onClose = vi.fn();
    render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={onClose} />);
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）'));
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
    await screen.findByRole('option', { name: 'm2' });
    fireEvent.change(screen.getByLabelText('模型名'), { target: { value: 'm2' } });
    fireEvent.click(await saveButton());
    expect(await screen.findByText('供应商不存在: p1')).toBeInTheDocument();
    expect(setMemberModelMock).toHaveBeenCalledTimes(1);
    expect(setMemberDeltasMock).not.toHaveBeenCalled();
    expect(updateDefinition).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByText(/需重启/)).not.toBeInTheDocument();
  });

  it('API Key 区仍已移除（无 key 输入框）——本次只加归属提示，不恢复密钥输入', async () => {
    render(
      <MemberEditDialog
        member={buildMember({ apiKeyOverrideProviderId: 'p1', hasApiKeyOverride: true })}
        def={buildDef()}
        onClose={() => {}}
      />,
    );
    await openGroup('Shell');
    expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument();
    expect(screen.queryByText(/当前使用独立 API key override/)).not.toBeInTheDocument();
  });
});

// ── 待重启提示只在能力变更时出现（spec 2026-12-15 §9.1：模型走池内重配置、下一轮生效，不需要重启）──
describe('MemberEditDialog — 待重启提示只在能力变更时出现', () => {
  it('只改模型 + 成员在线 → 保存后直接关闭：不进待重启提示态、不启停', async () => {
    const onClose = vi.fn();
    render(<MemberEditDialog member={buildMember({ lastRunning: true })} def={buildDef()} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
    await screen.findByRole('option', { name: 'm2' });
    fireEvent.change(screen.getByLabelText('模型名'), { target: { value: 'm2' } });
    fireEvent.click(await saveButton());
    await waitFor(() => {
      expect(setMemberModelMock).toHaveBeenCalledWith('inst-1', {
        providerId: 'p1',
        modelName: 'm2',
        thinkingJson: null,
      });
    });
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText(/需重启/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '立即重启' })).not.toBeInTheDocument();
    expect(stopMemberMock).not.toHaveBeenCalled();
    expect(startMemberMock).not.toHaveBeenCalled();
  });

  it('只改模型（恢复跟随定义）+ 成员在线 → 同样不进待重启提示态', async () => {
    const OVERRIDE = { providerId: 'p2', modelName: 'm-b', thinkingJson: null };
    providerListModels.mockImplementation(async (providerId: string) =>
      providerId === 'p2' ? [{ ...P1_MODELS[0]!, providerId: 'p2', modelId: 'm-b' }] : P1_MODELS,
    );
    const onClose = vi.fn();
    render(
      <MemberEditDialog
        member={buildMember({ modelOverride: OVERRIDE, effectiveModel: OVERRIDE })}
        def={buildDef()}
        onClose={onClose}
      />,
    );
    await screen.findByRole('option', { name: 'm-b' });
    fireEvent.click(screen.getByRole('button', { name: '恢复跟随定义' }));
    fireEvent.click(await saveButton());
    await waitFor(() => {
      expect(setMemberModelMock).toHaveBeenCalledWith('inst-1', null);
    });
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText(/需重启/)).not.toBeInTheDocument();
    expect(stopMemberMock).not.toHaveBeenCalled();
  });

  it('模型 + 能力同时改 + 成员在线 → 进待重启提示态（能力随 spawn 定型，仍需重启；模型照常先落）', async () => {
    render(<MemberEditDialog member={buildMember({ lastRunning: true })} def={buildDef()} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
    await screen.findByRole('option', { name: 'm2' });
    fireEvent.change(screen.getByLabelText('模型名'), { target: { value: 'm2' } });
    await openGroup('Shell');
    fireEvent.click(screen.getByLabelText('终端命令（bash）'));
    fireEvent.click(await saveButton());
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '立即重启' })).toBeInTheDocument();
    });
    expect(setMemberModelMock).toHaveBeenCalledWith('inst-1', {
      providerId: 'p1',
      modelName: 'm2',
      thinkingJson: null,
    });
    expect(setMemberDeltasMock.mock.calls[0]![1]).toMatchObject({ addedTools: ['bash'] });
    expect(screen.getByText(/下次启动时生效/)).toBeInTheDocument();
  });
});

// ── 密钥覆盖归属提示（spec 2026-12-15 §5.4 / §9.1）：归属看 apiKeyOverrideProviderId，与当前生效模型的供应商比对 ──
// 注：成员编辑弹窗的密钥输入区已于 2026-09-06（557175b7）移除——这里只锁提示文案，不含「为 {B} 重设」入口。
describe('MemberEditDialog — 密钥覆盖归属提示（spec 2026-12-15 §5.4）', () => {
  it('覆盖密钥归属 = 当前生效模型的供应商 →「为 {供应商名} 单独设置」', async () => {
    render(
      <MemberEditDialog
        member={buildMember({ apiKeyOverrideProviderId: 'p1', hasApiKeyOverride: true })}
        def={buildDef()}
        onClose={() => {}}
      />,
    );
    const hint = screen.getByTestId('member-api-key-hint');
    expect(hint.textContent).toBe('为 P1 单独设置');
    // 生效中的密钥是说明，不是警示
    expect(hint).not.toHaveClass('text-status-warning');
  });

  it('归属 ≠ 当前生效模型的供应商 →「已为 {A} 单独设置密钥；当前模型使用 {B}，该密钥不生效」（警示色）', async () => {
    // 密钥是为 P2 录的；成员单独设置成了 P1 的模型 → 该密钥不生效（hasApiKeyOverride 随之为 false）
    const model = { providerId: 'p1', modelName: 'm2', thinkingJson: null };
    render(
      <MemberEditDialog
        member={buildMember({
          modelOverride: model,
          effectiveModel: model,
          apiKeyOverrideProviderId: 'p2',
          hasApiKeyOverride: false,
        })}
        def={buildDef()}
        onClose={() => {}}
      />,
    );
    const hint = screen.getByTestId('member-api-key-hint');
    expect(hint.textContent).toBe('已为 P2 单独设置密钥；当前模型使用 P1，该密钥不生效');
    expect(hint).toHaveClass('text-status-warning');
  });

  it('没有覆盖密钥（apiKeyOverrideProviderId 为 null / 旧载荷缺键）→ 不出任何密钥相关文案（控制者裁定：常态下界面不提密钥）', async () => {
    /** 全文扫描：弹窗里任何地方都不出现「密钥 / API key」字样——不只盯提示的 testid */
    const expectNoKeyCopy = (): void => {
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).queryByText(/密钥|API ?key/i)).not.toBeInTheDocument();
      expect(within(dialog).queryByTestId('member-api-key-hint')).not.toBeInTheDocument();
    };

    // ① 跟随定义态
    const first = render(<MemberEditDialog member={buildMember()} def={buildDef()} onClose={() => {}} />);
    expectNoKeyCopy();
    // ② 单独设置态（模型可改，也不出）
    fireEvent.click(screen.getByRole('button', { name: '单独设置' }));
    await screen.findByRole('option', { name: 'm2' });
    expectNoKeyCopy();
    first.unmount();

    // ③ 旧载荷缺键
    const legacy = buildMember();
    delete legacy.apiKeyOverrideProviderId;
    const second = render(<MemberEditDialog member={legacy} def={buildDef()} onClose={() => {}} />);
    expectNoKeyCopy();
    second.unmount();

    // ④ 成员单独设置了模型（换了供应商）但从未录过覆盖密钥——归属提示只认覆盖密钥，不认「换过供应商」
    const override = { providerId: 'p2', modelName: 'm-b', thinkingJson: null };
    render(<MemberEditDialog member={buildMember({ modelOverride: override, effectiveModel: override })} def={buildDef()} onClose={() => {}} />);
    expectNoKeyCopy();
  });

  it('提示只在 apiKeyOverrideProviderId 非空时出现：空串也按没有处理', async () => {
    render(
      <MemberEditDialog member={buildMember({ apiKeyOverrideProviderId: '' })} def={buildDef()} onClose={() => {}} />,
    );
    expect(screen.queryByTestId('member-api-key-hint')).not.toBeInTheDocument();
    expect(screen.queryByText(/密钥|API ?key/i)).not.toBeInTheDocument();
  });

  it('供应商不在列表里（已删除的供应商）→ 回落显示 id', async () => {
    render(
      <MemberEditDialog
        member={buildMember({ apiKeyOverrideProviderId: 'p-gone', hasApiKeyOverride: false })}
        def={buildDef()}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId('member-api-key-hint').textContent).toBe(
      '已为 p-gone 单独设置密钥；当前模型使用 P1，该密钥不生效',
    );
  });

  it('边界：有覆盖密钥但没有生效模型（定义与成员都没有模型）→「已为 {A} 单独设置密钥；当前未配置模型，该密钥不生效」', async () => {
    render(
      <MemberEditDialog
        member={buildMember({ effectiveModel: null, apiKeyOverrideProviderId: 'p1', hasApiKeyOverride: false })}
        def={buildDef({ modelProviderId: null, modelName: '' })}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId('member-api-key-hint').textContent).toBe(
      '已为 P1 单独设置密钥；当前未配置模型，该密钥不生效',
    );
  });

  it('跟随态下弹窗自己拉供应商列表（不依赖选择器挂载）：提示里是供应商名而不是 id', async () => {
    // 真 loadProviders + IPC 边界桩：供应商列表起初为空（应用里可能还没加载过），跟随态不挂 picker
    useProviderStore.setState({ providers: [], loading: false, loadProviders: realLoadProviders });
    render(
      <MemberEditDialog
        member={buildMember({ apiKeyOverrideProviderId: 'p1', hasApiKeyOverride: true })}
        def={buildDef()}
        onClose={() => {}}
      />,
    );
    expect(screen.queryByLabelText('模型供应商*')).not.toBeInTheDocument();
    const hint = await screen.findByTestId('member-api-key-hint');
    await waitFor(() => {
      expect(hint.textContent).toBe('为 P1 单独设置');
    });
    expect(providerList).toHaveBeenCalledTimes(1);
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
  it('左栏：图标静态（非按钮）、名称 / 标识符只读文本行、模型区（跟随定义态）、提示词只读；右栏 override 面板无快速填充', async () => {
    render(
      <MemberEditDialog member={buildMember()} def={buildDef({ systemPrompt: '你是测试 agent' })} onClose={() => {}} />,
    );
    const left = within(screen.getByTestId('agent-form-left'));
    expect(screen.getByTestId('ro-name')).toHaveTextContent('测试 agent');
    expect(screen.getByTestId('ro-slug')).toHaveTextContent('test');
    // 模型区是成员配置（spec 2026-12-15 §9.1）：跟随态的置灰行在左栏，旧的全局影响提示已删
    expect(left.getByTestId('member-model-following')).toBeInTheDocument();
    expect(left.queryByText(/全局定义属性/)).not.toBeInTheDocument();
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
