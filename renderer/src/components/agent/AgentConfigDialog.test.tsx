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
import type { AgentDefinition, ProviderModel, ToolCatalogEntry } from '../../ipc/types';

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

const PROVIDERS = [
  {
    id: 'prov-1', name: 'P1', baseUrl: 'https://a', defaultModel: 'gpt-4o', isDefault: true,
    createdAt: '', platform: 'openai' as const, presetKey: null, maxConcurrency: null,
  },
];

const mockApi = {
  agent: { createCustom: vi.fn(), updateDefinition, list: agentList },
  resource: { list: resourceList },
  provider: { list: providerList, listModels },
  tools: { getCatalog },
  plugin: { listAssembledTools },
};

beforeEach(() => {
  vi.clearAllMocks();
  updateDefinition.mockResolvedValue({ definition: {}, stoppedInstanceIds: [] });
  resourceList.mockResolvedValue([]);
  listAssembledTools.mockResolvedValue([]);
  agentList.mockResolvedValue([]);
  providerList.mockResolvedValue(PROVIDERS);
  getCatalog.mockReset().mockResolvedValue(MOCK_CATALOG);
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
});
