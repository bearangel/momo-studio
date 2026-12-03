// renderer/src/components/agent/AgentConfigDialog.test.tsx
//
// 统一弹窗 AgentConfigDialog 的 edit / configure 两模式行为（agent 配置界面统一
// 规格 §3.4）。行为锁自 DefinitionEditor.test.tsx（edit 模式 3 条、空工具集守卫 1 条、
// thinkingJson 存活锁 1 条、插件门控 3 条）与 EnablePresetDialog.test.tsx（编辑模式 1 条）
// 迁入，只换查询方式（老 ToolPickerPanel 的「分组」按钮 → CapabilityPanel 的目录页签）。
//
// Mock 策略沿用 DefinitionEditor.test.tsx：经 window.api 注入桩（ipc client 是读
// window.api 的 Proxy，等价于 mock 模块边界）；provider / workspace / agent store
// 按邻近模式 setState 注入。目录另有一条「加载失败仍可保存原值」用例，需要全新
// useToolCatalog 模块实例（模块级 cache=null）——沿用 AgentCreateWizard.test.tsx
// 的 vi.resetModules + 动态 import 手法。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { AgentConfigDialog } from './AgentConfigDialog';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useProviderStore } from '../../stores/provider.store';
import { useAgentStore } from '../../stores/agent.store';
import type {
  AgentDefinition,
  BuiltinPresetPreview,
  ProviderModel,
  ResourceItem,
  ToolCatalogEntry,
  Workspace,
  WorkspaceAgentMember,
} from '../../ipc/types';

const createCustom = vi.fn();
const updateDefinition = vi.fn();
const resourceList = vi.fn();
const providerList = vi.fn();
const listModels = vi.fn();
const getCatalog = vi.fn();
const listAssembledTools = vi.fn();
const agentList = vi.fn();

/** mock 工具目录：2 个 defaultOn + 1 个 defaultOn=false（与 CapabilityPanel / 旧编辑器测试同规格） */
const MOCK_CATALOG: ToolCatalogEntry[] = [
  { name: 'read_file', displayName: '读取文件', description: '读文件', category: '文件', categoryEmoji: '📁', defaultOn: true },
  { name: 'write_file', displayName: '写入文件', description: '写文件', category: '文件', categoryEmoji: '📁', defaultOn: true },
  { name: 'bash', displayName: '终端命令', description: '执行命令', category: 'Shell', categoryEmoji: '💻', defaultOn: false },
];
/** 协作机制工具名单（tools:getCatalog 的只读字段；不在 MOCK_CATALOG 里） */
const MECHANISM_TOOLS = ['submit_task', 'fail_task', 'request_human', 'complete_task', 'request_adjudication'];

const PROVIDERS = [
  {
    id: 'prov-1', name: 'P1', baseUrl: 'https://a', defaultModel: 'gpt-4o', isDefault: true,
    createdAt: '', platform: 'openai' as const, presetKey: null, maxConcurrency: null,
  },
];

const mockApi = {
  agent: { createCustom, updateDefinition, list: agentList },
  resource: { list: resourceList },
  provider: { list: providerList, listModels },
  tools: { getCatalog },
  plugin: { listAssembledTools },
};

beforeEach(() => {
  vi.clearAllMocks();
  createCustom.mockReset().mockResolvedValue({ id: 'u1', name: '审查员', slug: 'reviewer' });
  updateDefinition.mockResolvedValue({ definition: {}, stoppedInstanceIds: [] });
  resourceList.mockReset().mockResolvedValue([]);
  listAssembledTools.mockReset().mockResolvedValue([]);
  agentList.mockResolvedValue([]);
  providerList.mockResolvedValue(PROVIDERS);
  getCatalog.mockReset().mockResolvedValue({ tools: MOCK_CATALOG, mechanismTools: MECHANISM_TOOLS });
  // 夹具显式类型化为 ProviderModel[]：kind / kindOverride / effectiveVision 契约漂移即报错
  const providerModels: ProviderModel[] = [
    {
      providerId: 'prov-1', modelId: 'gpt-4o', enabled: true, addedAt: 0,
      contextWindow: null, thinkingJson: null, reasoning: { kind: 'none' }, effectiveWindow: null,
      vision: false, kind: 'chat', kindOverride: null, effectiveVision: false,
    },
  ];
  listModels.mockReset().mockResolvedValue(providerModels);
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

  useWorkspaceStore.setState({
    workspaces: [],
    activeWorkspaceId: 'ws-active',
    loading: false,
    error: null,
    load: vi.fn(),
    create: vi.fn(),
    select: vi.fn(),
    getActive: () => null,
    // 用例里会往 store 塞 setDefaultAgent 桩（提交链顺序那条）；不复位会漏给后面的用例
    setDefaultAgent: vi.fn().mockResolvedValue(undefined),
  });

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
    loadDefinitions: vi.fn().mockResolvedValue(undefined),
    loadMembers: vi.fn(),
    loadBuiltinSuggestions: vi.fn(),
    addMember: vi.fn(),
    deleteDefinition: vi.fn(),
    updateMemberApiKey: vi.fn(),
    getMemberDeltas: vi.fn(),
    setMemberDeltas: vi.fn(),
    stopMember: vi.fn(),
    startMember: vi.fn(),
    reset: vi.fn(),
  });
});

/** 构造一个完整 AgentDefinition fixture（edit / configure 两模式共用） */
function buildDef(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: 'def-1',
    name: '原 agent',
    slug: 'orig',
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: '原 prompt',
    defaultTools: [{ kind: 'builtin', ref: 'read_file' }],
    source: 'custom',
    description: 'd',
    iconEmoji: '🤖',
    defaultMcps: [],
    defaultSkills: [],
    workspaceId: null,
    modelProviderId: 'prov-1',
    modelName: 'gpt-4o',
    ...overrides,
  };
}

const tab = (name: string | RegExp): HTMLElement => screen.getByRole('tab', { name });
const chip = (name: string): HTMLElement => screen.getByRole('checkbox', { name });

/** 等工具目录就绪（目录组出现即已加载；Shell 组恒 1 行，只认组名前缀） */
async function awaitCatalog(): Promise<void> {
  await screen.findByRole('tab', { name: /^Shell \d+\/1$/ });
}

/** 等目录就绪并选中指定分组（CapabilityPanel 目录 = role=tab） */
async function openGroup(name: RegExp): Promise<void> {
  await awaitCatalog();
  fireEvent.click(tab(name));
}

/** 目录未就绪用例专用：vi.resetModules 后动态 import，拿全新 useToolCatalog（模块级 cache=null） */
async function importFreshDialog(): Promise<typeof AgentConfigDialog> {
  vi.resetModules();
  const mod = await import('./AgentConfigDialog');
  return mod.AgentConfigDialog;
}

describe('AgentConfigDialog — edit 模式', () => {
  it('标题「编辑智能体定义」；名牌勾选 = def.defaultTools（read_file 已选、bash 未选）；提交载荷含全部编辑字段', async () => {
    const def = buildDef({ defaultTools: [{ kind: 'builtin', ref: 'read_file' }] });
    const onClose = vi.fn();
    render(<AgentConfigDialog mode="edit" def={def} onClose={onClose} />);

    expect(screen.getByRole('dialog', { name: '编辑智能体定义' })).toBeInTheDocument();
    // 图标 = 40px 方钮（规格 §3.4.1 / 裁定 R-P26）：无可见「图标」标签、可访问名仍在
    expect(screen.getByRole('button', { name: '图标' })).toHaveClass('h-10', 'w-10', 'flex-col');
    expect(screen.queryByText('图标')).toBeNull();
    await openGroup(/^文件 /);
    expect(chip('读取文件（read_file）')).toBeChecked();
    await openGroup(/^Shell /);
    expect(chip('终端命令（bash）')).not.toBeChecked();
    // 可交互（非只读）：追加 bash
    expect(chip('终端命令（bash）')).not.toBeDisabled();
    fireEvent.click(chip('终端命令（bash）'));

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(updateDefinition).toHaveBeenCalledTimes(1));
    const arg = updateDefinition.mock.calls[0]![0];
    expect(arg.id).toBe('def-1');
    expect(arg.name).toBe('原 agent');
    expect(arg.description).toBe('d');
    expect(arg.systemPrompt).toBe('原 prompt');
    expect(arg.iconEmoji).toBe('🤖');
    expect(arg.modelProviderId).toBe('prov-1');
    expect(arg.modelName).toBe('gpt-4o');
    expect(arg.thinkingJson).toBeNull();
    expect(arg.deniedTools).toEqual([]);
    expect(arg.defaultTools).toEqual([
      { kind: 'builtin', ref: 'read_file' },
      { kind: 'builtin', ref: 'bash' },
    ]);
    expect(arg.defaultMcps).toEqual([]);
    expect(arg.defaultSkills).toEqual([]);
    expect(onClose).toHaveBeenCalled();
  });

  it('描述字段可改并提交', async () => {
    const def = buildDef();
    render(<AgentConfigDialog mode="edit" def={def} onClose={() => {}} />);
    await awaitCatalog();
    fireEvent.change(screen.getByLabelText('描述'), { target: { value: '新的描述' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(updateDefinition).toHaveBeenCalledTimes(1));
    expect(updateDefinition.mock.calls[0]![0].description).toBe('新的描述');
  });

  it('标识符只读（不可改）', async () => {
    render(<AgentConfigDialog mode="edit" def={buildDef()} onClose={() => {}} />);
    expect(screen.getByLabelText('标识符 (slug)')).toHaveAttribute('readonly');
  });

  it('空工具集保存 → 拦截「至少勾选一个工具，或点「标准」快速填充」，不调 updateDefinition', async () => {
    const def = buildDef({ defaultTools: [{ kind: 'builtin', ref: 'read_file' }] });
    render(<AgentConfigDialog mode="edit" def={def} onClose={() => {}} />);
    await openGroup(/^文件 /);
    fireEvent.click(screen.getByText('清空'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('至少勾选一个工具，或点「标准」快速填充')).toBeInTheDocument();
    expect(updateDefinition).not.toHaveBeenCalled();
  });

  it('名称 / 提示词为空 →「名称和系统提示词不能为空」；模型未选 →「模型供应商和模型名不能为空」', async () => {
    render(<AgentConfigDialog mode="edit" def={buildDef()} onClose={() => {}} />);
    await awaitCatalog();
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('名称和系统提示词不能为空')).toBeInTheDocument();
    expect(updateDefinition).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '原 agent' } });
    fireEvent.change(screen.getByLabelText('模型供应商*'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('模型供应商和模型名不能为空')).toBeInTheDocument();
    expect(updateDefinition).not.toHaveBeenCalled();
  });

  it('def.thinkingJson 非空 → 控件值与提交对象原样存活（数据丢失回归锁）', async () => {
    const persistedThinking = { mode: 'on' as const, effort: 'high' as const };
    const thinkingModels: ProviderModel[] = [
      {
        providerId: 'prov-1',
        modelId: 'glm-5.3',
        enabled: true,
        addedAt: 1,
        contextWindow: 1000000,
        thinkingJson: null,
        reasoning: { kind: 'effort', values: ['low', 'high', 'max'], default: 'max' },
        effectiveWindow: 1000000,
        vision: false,
        kind: 'chat',
        kindOverride: null,
        effectiveVision: false,
      },
    ];
    listModels.mockReset().mockResolvedValue(thinkingModels);
    const def = buildDef({
      modelProviderId: 'prov-1',
      modelName: 'glm-5.3',
      thinkingJson: persistedThinking,
    });
    render(<AgentConfigDialog mode="edit" def={def} onClose={() => {}} />);
    await screen.findByRole('option', { name: 'glm-5.3' });

    // 选项出现 ≠ 能力态已落定：onModelInfo → setModelCapability 需再一轮渲染，find 等待控件挂出
    const modeSelect = (await screen.findByLabelText('思维模式')) as HTMLSelectElement;
    expect(modeSelect.value).toBe('on');
    expect(((await screen.findByLabelText('思维档位')) as HTMLSelectElement).value).toBe('high');

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(updateDefinition).toHaveBeenCalledTimes(1));
    expect(updateDefinition.mock.calls[0]![0].thinkingJson).toEqual(persistedThinking);
  });

  it('目录加载失败 → 保存仍可提交，载荷 defaultTools 与打开时一致', async () => {
    getCatalog.mockReturnValue(new Promise(() => {})); // 永不 resolve——目录停在加载态
    const Fresh = await importFreshDialog();
    const def = buildDef({ defaultTools: [{ kind: 'builtin', ref: 'bash' }] });
    render(<Fresh mode="edit" def={def} onClose={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(updateDefinition).toHaveBeenCalledTimes(1));
    expect(updateDefinition.mock.calls[0]![0].defaultTools).toEqual([{ kind: 'builtin', ref: 'bash' }]);
  });

  it('保存 rejection 是非 Error（字符串）→ 错误行照常显示该字符串（修复波 M1）', async () => {
    updateDefinition.mockRejectedValue('后端拒绝了这次保存');
    const def = buildDef();
    render(<AgentConfigDialog mode="edit" def={def} onClose={() => {}} />);
    await awaitCatalog();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    // 用 (err as Error).message 时这里是 undefined，错误行整块消失
    expect(await screen.findByText('后端拒绝了这次保存')).toBeInTheDocument();
  });
});

// ── 插件工具门控（工作空间维度 v1.1；2026-11-04 起插件分组并入工具页签）──
describe('AgentConfigDialog — 插件工具门控（edit）', () => {
  beforeEach(() => {
    listAssembledTools.mockReset().mockResolvedValue([
      { pluginId: 'cg', pluginName: 'Codegraph', toolName: 'explore', fullName: 'plugin:cg/explore', description: '查询图谱' },
      { pluginId: 'cg', pluginName: 'Codegraph', toolName: 'status', fullName: 'plugin:cg/status', description: '索引状态' },
    ]);
  });

  it('渲染插件分组条目与「插件」徽标；denied 为空 → 插件名牌全部勾选；提交 deniedTools 为空', async () => {
    render(<AgentConfigDialog mode="edit" def={buildDef()} onClose={() => {}} />);
    const pluginTab = await screen.findByRole('tab', { name: 'Codegraph 2/2' });
    expect(within(pluginTab).getByText('插件')).toHaveAttribute('aria-hidden', 'true');
    fireEvent.click(pluginTab);
    expect(chip('启用 plugin:cg/explore')).toBeChecked();
    expect(chip('启用 plugin:cg/status')).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(updateDefinition).toHaveBeenCalledTimes(1));
    expect(updateDefinition.mock.calls[0]![0].deniedTools).toEqual([]);
  });

  it('取消勾选组头（禁用整组）→ 提交携带 plugin:cg/*', async () => {
    render(<AgentConfigDialog mode="edit" def={buildDef()} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Codegraph 2/2' }));
    fireEvent.click(screen.getByLabelText('启用插件 Codegraph 全部工具'));
    expect(chip('启用 plugin:cg/explore')).not.toBeChecked();
    expect(chip('启用 plugin:cg/status')).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(updateDefinition).toHaveBeenCalledTimes(1));
    expect(updateDefinition.mock.calls[0]![0].deniedTools).toEqual(['plugin:cg/*']);
  });

  it('取消勾选单工具（禁用）→ 提交携带精确名', async () => {
    render(<AgentConfigDialog mode="edit" def={buildDef()} onClose={() => {}} />);
    const pluginTab = await screen.findByRole('tab', { name: 'Codegraph 2/2' });
    fireEvent.click(pluginTab);
    fireEvent.click(chip('启用 plugin:cg/explore'));

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(updateDefinition).toHaveBeenCalledTimes(1));
    expect(updateDefinition.mock.calls[0]![0].deniedTools).toEqual(['plugin:cg/explore']);
  });
});

describe('AgentConfigDialog — configure 模式', () => {
  it('标题「配置智能体：🤖 原 agent」；名称 / 标识符 / 描述 / 提示词只读；右栏只读（无 checkbox）', async () => {
    render(<AgentConfigDialog mode="configure" def={buildDef()} onClose={() => {}} />);

    expect(screen.getByRole('dialog', { name: '配置智能体：🤖 原 agent' })).toBeInTheDocument();
    // 只读文本行（ReadOnlyField 合同）
    expect(screen.getByTestId('ro-name')).toHaveTextContent('原 agent');
    expect(screen.getByTestId('ro-slug')).toHaveTextContent('orig');
    expect(screen.getByTestId('ro-desc')).toHaveTextContent('d');
    // 没有对应输入框（名称 / 标识符 / 描述）
    expect(screen.queryByLabelText('名称')).toBeNull();
    expect(screen.queryByLabelText('标识符 (slug)')).toBeNull();
    expect(screen.queryByLabelText('描述')).toBeNull();
    // 提示词只读
    expect(screen.getByLabelText('系统提示词')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('系统提示词')).toHaveValue('原 prompt');
    // 模型与思维模式仍可编辑
    expect(screen.getByLabelText('模型供应商*')).toBeInTheDocument();

    // 右栏只读：只有名牌，没有勾选框
    await awaitCatalog();
    const right = screen.getByTestId('agent-form-right');
    expect(within(right).queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('预填 def 模型；保存 → updateDefinition 只含模型三字段；成功后 onClose，不出现「需重启」', async () => {
    const onClose = vi.fn();
    render(<AgentConfigDialog mode="configure" def={buildDef()} onClose={onClose} />);

    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).toHaveValue('prov-1'));
    await waitFor(() => expect(screen.getAllByRole('combobox')[1]).toHaveValue('gpt-4o'));

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(updateDefinition).toHaveBeenCalledTimes(1));
    expect(updateDefinition).toHaveBeenCalledWith({
      id: 'def-1',
      modelProviderId: 'prov-1',
      modelName: 'gpt-4o',
      thinkingJson: null,
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(screen.queryByText(/需重启/)).toBeNull();
  });

  it('模型未选 → 拦截，不调 updateDefinition', async () => {
    render(
      <AgentConfigDialog
        mode="configure"
        def={buildDef({ modelProviderId: null, modelName: '' })}
        onClose={() => {}}
      />,
    );
    await awaitCatalog();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('模型供应商和模型名不能为空')).toBeInTheDocument();
    expect(updateDefinition).not.toHaveBeenCalled();
  });

  it('iconEmoji 为空 → 配置标题不留双空格（修复波 M6）', () => {
    render(<AgentConfigDialog mode="configure" def={buildDef({ iconEmoji: '' })} onClose={() => {}} />);
    expect(screen.getByRole('dialog', { name: '配置智能体：原 agent' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '配置智能体： 原 agent' })).toBeNull();
  });
});

// ── create 模式（统一新建 / 复制为自定义）──
// 行为锁迁自 AgentCreateWizard.test.tsx（四步流转 / 上一步回退两条随表单删除，不迁）：
// 默认工具 = 目录 safeMinimum、提交载荷、slug / description 生成、插件 deniedTools、
// 空工具守卫、目录未就绪守卫、library / agentView 两种来源的成功链与页脚、fork 全量预填。

const CREATE_WS: Workspace = {
  id: 'ws-1',
  name: '测试空间',
  description: '',
  directoryPath: '/tmp/ws',
  gitInitialized: true,
  createdAt: '',
  ownerId: 'u',
  iconEmoji: '📁',
  defaultAgentInstanceId: null,
};

function resourceItem(type: 'mcp' | 'skill', slug: string, name: string, installed = true): ResourceItem {
  return {
    id: `${type === 'mcp' ? 'custom-mcp' : 'custom-skill'}-${slug}`,
    type,
    source: 'custom',
    slug,
    name,
    description: '',
    installed,
    installable: !installed,
    removable: installed,
  };
}

/** agentView 入口的激活工作空间（覆盖 store 的 getActive 动作，与向导测试同口径） */
function setAgentViewWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  const ws = { ...CREATE_WS, ...overrides };
  useWorkspaceStore.setState({ workspaces: [ws], activeWorkspaceId: ws.id, getActive: () => ws });
  return ws;
}

function fillCreateFields(name = '审查员', prompt = '你是审查员'): void {
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: name } });
  fireEvent.change(screen.getByLabelText('系统提示词'), { target: { value: prompt } });
}

/** 真实 ProviderModelPicker：选供应商等模型候选出现再选模型（不 mock 生产组件） */
async function pickModel(): Promise<void> {
  // 全新模块（vi.resetModules 用例）的 provider store 从空态起步，provider 选项异步到达
  await screen.findByRole('option', { name: /P1/ });
  fireEvent.change(screen.getByLabelText('模型供应商*'), { target: { value: 'prov-1' } });
  await screen.findByRole('option', { name: 'gpt-4o' });
  fireEvent.change(screen.getByLabelText('模型名'), { target: { value: 'gpt-4o' } });
}

describe('AgentConfigDialog — create 模式（新建 / fork）', () => {
  it('create：标题「新建智能体」；无「标识符」字段；有「描述」字段；提交按钮「创建」', () => {
    render(<AgentConfigDialog mode="create" source="library" onClose={vi.fn()} />);

    expect(screen.getByRole('dialog', { name: '新建智能体' })).toBeInTheDocument();
    // 标识符不显示（提交时由名称生成）
    expect(screen.queryByText('标识符')).toBeNull();
    expect(screen.queryByLabelText(/标识符/)).toBeNull();
    expect(screen.getByLabelText('描述')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '创建' })).toBeInTheDocument();
    // 图标 = 40px 方钮（R-P26），与名称同一行
    expect(screen.getByRole('button', { name: '图标' })).toHaveClass('h-10', 'w-10', 'flex-col');
  });

  it('create：目录就绪后工具默认勾选 defaultOn 集（read_file 已勾，bash 未勾）', async () => {
    render(<AgentConfigDialog mode="create" source="library" onClose={vi.fn()} />);

    await openGroup(/^文件 /);
    expect(chip('读取文件（read_file）')).toBeChecked();
    expect(chip('写入文件（write_file）')).toBeChecked();
    await openGroup(/^Shell /);
    expect(chip('终端命令（bash）')).not.toBeChecked();
  });

  it('create：勾选 MCP / 技能后 createCustom 携带 defaultMcps / defaultSkills；工具载荷 = 目录 defaultOn 集', async () => {
    resourceList.mockImplementation(async (filter?: { type?: string }) =>
      filter?.type === 'mcp'
        ? [resourceItem('mcp', 'github', 'github'), resourceItem('mcp', 'ghost', 'ghost', false)]
        : [resourceItem('skill', 'pdf', 'pdf'), resourceItem('skill', 'stale', 'stale', false)],
    );
    const onClose = vi.fn();
    render(<AgentConfigDialog mode="create" source="library" onClose={onClose} />);
    await awaitCatalog();

    fireEvent.click(screen.getByRole('radio', { name: /MCP/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /github/ }));
    // library-store-split 回归锁：候选仅已装——未装行不入能力多选
    expect(screen.queryByText('ghost')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /技能/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /pdf/ }));
    expect(screen.queryByText('stale')).toBeNull();

    fillCreateFields();
    await pickModel();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(createCustom).toHaveBeenCalledTimes(1));

    const arg = createCustom.mock.calls[0]![0];
    // 工具载荷来自目录 safeMinimum（defaultOn 集），不是渲染层镜像常量
    expect(arg.defaultTools).toEqual([
      { kind: 'builtin', ref: 'read_file' },
      { kind: 'builtin', ref: 'write_file' },
    ]);
    expect(arg.defaultMcps).toEqual([{ kind: 'mcp', ref: 'github' }]);
    expect(arg.defaultSkills).toEqual([{ kind: 'skill', ref: 'pdf' }]);
    expect(arg.scope).toBe('global');
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('create：slug 由名称生成（「代码 审查员」→「代码-审查员」）；description 空时回落「自定义智能体: ${name}」', async () => {
    render(<AgentConfigDialog mode="create" source="library" onClose={vi.fn()} />);
    await awaitCatalog();

    fillCreateFields('代码 审查员', '你是代码审查员');
    await pickModel();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(createCustom).toHaveBeenCalledTimes(1));

    const arg = createCustom.mock.calls[0]![0];
    expect(arg.name).toBe('代码 审查员');
    expect(arg.slug).toBe('代码-审查员');
    expect(arg.description).toBe('自定义智能体: 代码 审查员');
  });

  it('create：插件分组初始全部勾选（deniedTools 为空）；取消一个 → createCustom.deniedTools 含精确名', async () => {
    listAssembledTools.mockResolvedValue([
      { pluginId: 'cg', pluginName: 'Codegraph', toolName: 'explore', fullName: 'plugin:cg/explore', description: '查询图谱' },
      { pluginId: 'cg', pluginName: 'Codegraph', toolName: 'status', fullName: 'plugin:cg/status', description: '索引状态' },
    ]);
    render(<AgentConfigDialog mode="create" source="library" onClose={vi.fn()} />);
    await awaitCatalog();

    fireEvent.click(screen.getByRole('tab', { name: 'Codegraph 2/2' }));
    expect(chip('启用 plugin:cg/explore')).toBeChecked();
    expect(chip('启用 plugin:cg/status')).toBeChecked();

    fillCreateFields();
    await pickModel();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(createCustom).toHaveBeenCalledTimes(1));
    expect(createCustom.mock.calls[0]![0].deniedTools).toEqual([]);
    await waitFor(() => expect(screen.getByRole('button', { name: '创建' })).not.toBeDisabled());

    // 取消一个插件工具 → 定义级 deniedTools 写精确名
    fireEvent.click(chip('启用 plugin:cg/explore'));
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(createCustom).toHaveBeenCalledTimes(2));
    expect(createCustom.mock.calls[1]![0].deniedTools).toEqual(['plugin:cg/explore']);
  });

  it('create：空工具守卫文案与 edit 统一（R-P4）；必填校验——名称 / 提示词空 →「名称和系统提示词不能为空」；模型未选 →「请选择模型供应商与模型」；页面无步进条', async () => {
    render(<AgentConfigDialog mode="create" source="library" onClose={vi.fn()} />);
    await awaitCatalog();

    // 无步进条（4 步向导已删）
    expect(screen.queryByText('基础信息')).toBeNull();
    expect(screen.queryByRole('button', { name: '下一步' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    expect(await screen.findByText('名称和系统提示词不能为空')).toBeInTheDocument();
    expect(createCustom).not.toHaveBeenCalled();

    fillCreateFields();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    expect(await screen.findByText('请选择模型供应商与模型')).toBeInTheDocument();
    expect(createCustom).not.toHaveBeenCalled();

    // 空工具集守卫（与 edit 同一文案）
    await pickModel();
    fireEvent.click(screen.getByText('清空'));
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    expect(await screen.findByText('至少勾选一个工具，或点「标准」快速填充')).toBeInTheDocument();
    expect(createCustom).not.toHaveBeenCalled();
  });

  it('create：清空工具 → 拦截「至少勾选一个工具，或点「标准」快速填充」；只勾插件工具同样拦截', async () => {
    listAssembledTools.mockResolvedValue([
      { pluginId: 'cg', pluginName: 'Codegraph', toolName: 'explore', fullName: 'plugin:cg/explore', description: '查询图谱' },
    ]);
    render(<AgentConfigDialog mode="create" source="library" onClose={vi.fn()} />);
    await awaitCatalog();

    // 插件分组默认勾选（只勾插件 ≠ 有内置工具）
    fireEvent.click(screen.getByRole('tab', { name: 'Codegraph 1/1' }));
    expect(chip('启用 plugin:cg/explore')).toBeChecked();

    fireEvent.click(screen.getByText('清空'));
    fillCreateFields();
    await pickModel();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    expect(await screen.findByText('至少勾选一个工具，或点「标准」快速填充')).toBeInTheDocument();
    expect(createCustom).not.toHaveBeenCalled();
  });

  it('create：目录未就绪提交 →「工具目录加载中，请稍候再提交」且不调 createCustom', async () => {
    getCatalog.mockReturnValue(new Promise(() => {})); // 永不 resolve
    const Fresh = await importFreshDialog();
    render(<Fresh mode="create" source="library" onClose={vi.fn()} />);

    fillCreateFields();
    await pickModel();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    expect(await screen.findByText('工具目录加载中，请稍候再提交')).toBeInTheDocument();
    expect(createCustom).not.toHaveBeenCalled();
  });

  it('create：目录加载失败 →「工具目录加载失败：…，请关闭后重试」且不调 createCustom（修复波 M2）', async () => {
    getCatalog.mockRejectedValue(new Error('目录挂了'));
    const Fresh = await importFreshDialog();
    render(<Fresh mode="create" source="library" onClose={vi.fn()} />);

    fillCreateFields();
    await pickModel();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    expect(
      await screen.findByText('工具目录加载失败：目录挂了，请关闭后重试'),
    ).toBeInTheDocument();
    expect(createCustom).not.toHaveBeenCalled();
  });

  it('create（library）：页脚提示「仅创建全局定义；加入具体工作空间请在「智能体成员」面板点「+ 添加智能体」」；无「设为默认」复选框；成功后 onSuccess + onClose', async () => {
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    render(
      <AgentConfigDialog mode="create" source="library" onClose={onClose} onSuccess={onSuccess} />,
    );

    expect(
      screen.getByText(
        '仅创建全局定义；加入具体工作空间请在「智能体成员」面板点「+ 添加智能体」',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('设为默认会话智能体')).toBeNull();

    await awaitCatalog();
    fillCreateFields();
    await pickModel();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(createCustom).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    expect(onClose).toHaveBeenCalled();
  });

  it('create（agentView）：页脚提示「创建后自动加入「${workspace.name}」」+「设为默认会话智能体」复选框（缺省不勾）；已有默认时显示「将替换现有默认」', () => {
    setAgentViewWorkspace({ defaultAgentInstanceId: 'inst-old' });
    render(<AgentConfigDialog mode="create" source="agentView" onClose={vi.fn()} />);

    expect(screen.getByText('创建后自动加入「测试空间」')).toBeInTheDocument();
    const setAsDefault = screen.getByLabelText('设为默认会话智能体') as HTMLInputElement;
    expect(setAsDefault.checked).toBe(false);
    expect(screen.getByText('将替换现有默认')).toBeInTheDocument();
  });

  it('create（agentView）：提交链 createCustom → addMember(ws.id, def.id) → 勾选时 setDefaultAgent(ws.id, member.instanceId) → loadDefinitions(ws.id)；成功后 onClose', async () => {
    setAgentViewWorkspace();
    const newMember: WorkspaceAgentMember = {
      instanceId: 'inst-new',
      workspaceId: 'ws-1',
      agentDefinitionId: 'u1',
      agentUserId: '@reviewer:local',
      agentName: '审查员',
      iconEmoji: '🤖',
      hasApiKeyOverride: false,
      lastRunning: false,
      createdAt: '',
    };
    const addMemberMock = vi.fn().mockResolvedValue(newMember);
    const setDefaultAgentMock = vi.fn().mockResolvedValue(undefined);
    const loadDefinitionsMock = vi.fn().mockResolvedValue(undefined);
    useAgentStore.setState({ addMember: addMemberMock, loadDefinitions: loadDefinitionsMock });
    useWorkspaceStore.setState({ setDefaultAgent: setDefaultAgentMock });
    const onClose = vi.fn();
    render(<AgentConfigDialog mode="create" source="agentView" onClose={onClose} />);
    await awaitCatalog();

    fillCreateFields();
    await pickModel();
    fireEvent.click(screen.getByLabelText('设为默认会话智能体'));
    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => expect(addMemberMock).toHaveBeenCalledWith('ws-1', 'u1'));
    expect(setDefaultAgentMock).toHaveBeenCalledWith('ws-1', 'inst-new');
    expect(loadDefinitionsMock).toHaveBeenCalledWith('ws-1');
    expect(onClose).toHaveBeenCalled();
    // 链路顺序：createCustom → addMember → setDefaultAgent → loadDefinitions
    expect(createCustom.mock.invocationCallOrder[0]!).toBeLessThan(
      addMemberMock.mock.invocationCallOrder[0]!,
    );
    expect(addMemberMock.mock.invocationCallOrder[0]!).toBeLessThan(
      setDefaultAgentMock.mock.invocationCallOrder[0]!,
    );
    expect(setDefaultAgentMock.mock.invocationCallOrder[0]!).toBeLessThan(
      loadDefinitionsMock.mock.invocationCallOrder[0]!,
    );
  });

  it('create（agentView）：无激活工作空间 → 拦截「无激活工作空间，无法加入成员」，不调 createCustom', async () => {
    useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null, getActive: () => null });
    const addMemberMock = vi.fn();
    useAgentStore.setState({ addMember: addMemberMock });
    render(<AgentConfigDialog mode="create" source="agentView" onClose={vi.fn()} />);

    fillCreateFields();
    await pickModel();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    expect(await screen.findByText('无激活工作空间，无法加入成员')).toBeInTheDocument();
    expect(createCustom).not.toHaveBeenCalled();
    expect(addMemberMock).not.toHaveBeenCalled();
  });

  it('fork：标题「复制为自定义智能体」；名称 = seed.name + \' 副本\'；描述 / 图标 / 提示词 / 工具 / MCP / 技能全量预填；快速填充三档都不高亮；提交载荷 = 预填集', async () => {
    const seed: BuiltinPresetPreview = {
      slug: 'ui-designer',
      name: 'UI 设计师',
      iconEmoji: '🎨',
      description: '产出设计契约并走查界面',
      systemPrompt: '你是设计规范守护者——审查界面但不直接写产品代码。',
      tools: ['read_file'],
      mcps: ['github'],
      skills: ['pdf'],
    };
    resourceList.mockImplementation(async (filter?: { type?: string }) =>
      filter?.type === 'mcp'
        ? [resourceItem('mcp', 'github', 'github')]
        : [resourceItem('skill', 'pdf', 'pdf')],
    );
    render(<AgentConfigDialog mode="create" source="library" seed={seed} onClose={vi.fn()} />);

    expect(screen.getByRole('dialog', { name: '复制为自定义智能体' })).toBeInTheDocument();
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('UI 设计师 副本');
    expect((screen.getByLabelText('描述') as HTMLInputElement).value).toBe(seed.description);
    expect(screen.getByLabelText('图标').textContent).toContain(seed.iconEmoji);
    expect((screen.getByLabelText('系统提示词') as HTMLTextAreaElement).value).toBe(
      seed.systemPrompt,
    );

    // 快速填充三档都不高亮（预填集不等于 safeMinimum / allTools / 空集）。
    // 必须等目录就绪后再断言：catalog === null 时 matchesPreset 恒 false，提前断言会空转。
    await awaitCatalog();
    expect(screen.getByRole('button', { name: /^标准/ })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: /^全部/ })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: '清空' })).toHaveAttribute('aria-pressed', 'false');

    await openGroup(/^文件 /);
    expect(chip('读取文件（read_file）')).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /MCP/ }));
    expect(await screen.findByRole('checkbox', { name: /github/ })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /技能/ }));
    expect(await screen.findByRole('checkbox', { name: /pdf/ })).toBeChecked();

    await pickModel();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(createCustom).toHaveBeenCalledTimes(1));
    const arg = createCustom.mock.calls[0]![0];
    expect(arg.name).toBe('UI 设计师 副本');
    expect(arg.description).toBe(seed.description);
    expect(arg.systemPrompt).toBe(seed.systemPrompt);
    expect(arg.iconEmoji).toBe(seed.iconEmoji);
    expect(arg.defaultTools).toEqual([{ kind: 'builtin', ref: 'read_file' }]);
    expect(arg.defaultMcps).toEqual([{ kind: 'mcp', ref: 'github' }]);
    expect(arg.defaultSkills).toEqual([{ kind: 'skill', ref: 'pdf' }]);
    expect(arg.deniedTools).toEqual([]);
  });

  it('fork：seed 里残留的机制工具不算能力项——不出现未识别提示、不写进 defaultTools（R-P33）', async () => {
    const seed: BuiltinPresetPreview = {
      slug: 'general-assistant',
      name: 'Momo',
      iconEmoji: '🐾',
      description: '',
      systemPrompt: '你是 Momo。',
      tools: ['read_file', 'submit_task', 'request_human'],
      mcps: [],
      skills: [],
    };
    render(<AgentConfigDialog mode="create" source="library" seed={seed} onClose={vi.fn()} />);

    await awaitCatalog();
    // 机制工具不在目录里、也不算未识别（名单来自 tools:getCatalog 的 mechanismTools）
    expect(screen.queryByTestId('unrecognized-tools')).toBeNull();

    await pickModel();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(createCustom).toHaveBeenCalledTimes(1));
    expect(createCustom.mock.calls[0]![0].defaultTools).toEqual([
      { kind: 'builtin', ref: 'read_file' },
    ]);
  });
});
