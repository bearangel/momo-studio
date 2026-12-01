// renderer/src/components/agent/EnablePresetDialog.test.tsx
//
// 启用/配置弹窗行为（spec 2026-09-22 §4）：
//   - 启用模式：必填拦截；保存调用 enablePreset（含 joinWorkspaceId/setAsDefault 联动）
//   - 编辑模式：预填 def 模型；保存调用 updateDefinition（仅模型字段）
//   - 默认模型预填（defaultChatModel）
//   - D4：enable 成功后重载 workspace store（真实 load → ipc.workspace.list）
//   - D13：enable 成功写 installNotice（对象形态带「去会话」CTA）
//
// Mock 策略（momo-test-rules，对齐邻近 ProviderModelPicker/DefinitionEditor 测试）：
// mock 收窄到 window.api 进程边界（ipc client 是运行时读 window.api 的 Proxy，
// 不做模块级 vi.mock）；provider store 按邻近模式 setState 注入 + loadProviders
// 桩（供应商选项同步就绪），agent store 走真实实现（members/builtinSuggestions
// 均为初始空态，不经 IPC 改写）。断言引用本地桩（等价于 brief 的
// vi.mocked(ipc.x)，语义不变）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { EnablePresetDialog } from './EnablePresetDialog';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useProviderStore } from '../../stores/provider.store';
import { useAgentStore } from '../../stores/agent.store';
import { useResourceStore } from '../../stores/resource.store';
import type { AgentDefinition, ProviderModel } from '../../ipc/types';

const getGlobal = vi.fn();
const providerList = vi.fn();
const listModels = vi.fn();
const enablePreset = vi.fn();
const updateDefinition = vi.fn();
const agentList = vi.fn();
const listMembers = vi.fn();
const getBuiltinSuggestions = vi.fn();
// D4：真实 workspace.load() 重载链的 IPC 桩
const workspaceList = vi.fn();
const workspaceSwitch = vi.fn();

const DEF: AgentDefinition = {
  id: 'builtin-coder', name: '程序员', slug: 'coder', version: '1.0.0',
  runtime: 'declarative', systemPrompt: 'p', defaultTools: [], source: 'builtin',
  description: '', iconEmoji: '💻', workspaceId: null,
  modelProviderId: 'p1', modelName: 'm-old', thinkingJson: null,
};

/** 选供应商与模型（picker 两个 Select：第 1 个=供应商，第 2 个=模型）。
 *  模型选项经 listModels 异步到达——先等 option 出现再 change（DefinitionEditor.test 同模式）。 */
async function pickModel(providerId: string, modelId: string): Promise<void> {
  const combos = screen.getAllByRole('combobox');
  fireEvent.change(combos[0]!, { target: { value: providerId } });
  await screen.findByRole('option', { name: modelId });
  fireEvent.change(combos[1]!, { target: { value: modelId } });
}

beforeEach(() => {
  vi.clearAllMocks();
  getGlobal.mockResolvedValue({});
  providerList.mockResolvedValue([
    { id: 'p1', name: '供应商1', baseUrl: 'https://a', defaultModel: null, isDefault: false, createdAt: '', platform: 'openai', presetKey: null, maxConcurrency: null },
    { id: 'p2', name: '供应商2', baseUrl: 'https://b', defaultModel: null, isDefault: false, createdAt: '', platform: 'anthropic', presetKey: null, maxConcurrency: null },
  ]);
  // 夹具显式类型化为 ProviderModel[]：kind / kindOverride / effectiveVision 契约漂移即报错
  const models: ProviderModel[] = [
    {
      providerId: 'p1', modelId: 'm-1', enabled: true, addedAt: 1, contextWindow: null,
      thinkingJson: null, reasoning: { kind: 'none' }, effectiveWindow: null,
      vision: false, kind: 'chat', kindOverride: null, effectiveVision: false,
    },
  ];
  listModels.mockResolvedValue(models);
  agentList.mockResolvedValue([]);
  listMembers.mockResolvedValue([]);
  getBuiltinSuggestions.mockResolvedValue({});
  workspaceList.mockResolvedValue([]);
  workspaceSwitch.mockResolvedValue(undefined);
  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    settings: { getGlobal },
    provider: { list: providerList, listModels },
    agent: { enablePreset, updateDefinition, list: agentList, listMembers, getBuiltinSuggestions },
    workspace: { list: workspaceList, switch: workspaceSwitch },
  };
  useProviderStore.setState({
    providers: [
      { id: 'p1', name: '供应商1', baseUrl: 'https://a', defaultModel: null, isDefault: false, createdAt: '', platform: 'openai' as const, presetKey: null, maxConcurrency: null },
      { id: 'p2', name: '供应商2', baseUrl: 'https://b', defaultModel: null, isDefault: false, createdAt: '', platform: 'anthropic' as const, presetKey: null, maxConcurrency: null },
    ],
    loading: false,
    loadProviders: vi.fn().mockResolvedValue(undefined),
    createProvider: vi.fn(),
    updateProvider: vi.fn(),
    deleteProvider: vi.fn(),
    setDefault: vi.fn(),
    clear: vi.fn(),
  });
  useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null });
  useAgentStore.setState({ builtinSuggestions: {} });
  useResourceStore.setState({ installNotice: null });
});

describe('EnablePresetDialog — 启用模式', () => {
  it('模型未选：提交显示错误，不调 enablePreset', async () => {
    render(<EnablePresetDialog slug="coder" name="程序员" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /启用$/ }));
    expect(await screen.findByText(/请选择模型供应商与模型/)).toBeInTheDocument();
    expect(enablePreset).not.toHaveBeenCalled();
  });

  it('保存：调用 enablePreset，无 workspace 时不带 join 字段', async () => {
    render(<EnablePresetDialog slug="coder" name="程序员" onClose={() => {}} />);
    await pickModel('p1', 'm-1');
    fireEvent.click(await screen.findByRole('button', { name: /启用$/ }));
    await waitFor(() => expect(enablePreset).toHaveBeenCalledTimes(1));
    expect(enablePreset).toHaveBeenCalledWith({
      slug: 'coder', modelProviderId: 'p1', modelName: 'm-1', thinkingJson: null,
    });
  });

  it('有激活 workspace 且勾选加入：带 joinWorkspaceId', async () => {
    useWorkspaceStore.setState({
      workspaces: [{ id: 'ws-1', name: 'w', description: '', directoryPath: '/tmp/w', gitInitialized: false, createdAt: '', ownerId: 'u', iconEmoji: '📁', defaultAgentInstanceId: null }],
      activeWorkspaceId: 'ws-1',
    });
    render(<EnablePresetDialog slug="coder" name="程序员" onClose={() => {}} />);
    await pickModel('p1', 'm-1');
    // 「加入当前工作空间」默认勾选
    fireEvent.click(await screen.findByRole('button', { name: /启用$/ }));
    await waitFor(() => expect(enablePreset).toHaveBeenCalledTimes(1));
    expect(enablePreset).toHaveBeenCalledWith({
      slug: 'coder', modelProviderId: 'p1', modelName: 'm-1', thinkingJson: null,
      joinWorkspaceId: 'ws-1', setAsDefault: false,
    });
  });

  it('取消勾选加入：不带 join 字段且无「设为默认」checkbox', async () => {
    useWorkspaceStore.setState({
      workspaces: [{ id: 'ws-1', name: 'w', description: '', directoryPath: '/tmp/w', gitInitialized: false, createdAt: '', ownerId: 'u', iconEmoji: '📁', defaultAgentInstanceId: null }],
      activeWorkspaceId: 'ws-1',
    });
    render(<EnablePresetDialog slug="coder" name="程序员" onClose={() => {}} />);
    const joinBox = await screen.findByRole('checkbox', { name: /加入当前工作空间/ });
    fireEvent.click(joinBox); // 取消勾选
    expect(screen.queryByRole('checkbox', { name: /设为默认会话智能体/ })).not.toBeInTheDocument();
    await pickModel('p1', 'm-1');
    fireEvent.click(screen.getByRole('button', { name: /启用$/ }));
    await waitFor(() => expect(enablePreset).toHaveBeenCalledTimes(1));
    expect(enablePreset).toHaveBeenCalledWith({
      slug: 'coder', modelProviderId: 'p1', modelName: 'm-1', thinkingJson: null,
    });
  });
});

describe('EnablePresetDialog — D4/D13 启用成功链', () => {
  it('D4：enable 成功 → 重载 workspace store（真实 load → ipc.workspace.list）→ onClose', async () => {
    const onClose = vi.fn();
    render(<EnablePresetDialog slug="coder" name="程序员" onClose={onClose} />);
    await pickModel('p1', 'm-1');
    fireEvent.click(await screen.findByRole('button', { name: /启用$/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(enablePreset).toHaveBeenCalledTimes(1);
    // 真实 workspace.load() 已跑（IPC 边界桩收到调用）——「设为默认」写入的
    // default_agent_instance_id 经此对 store 可见
    expect(workspaceList).toHaveBeenCalled();
  });

  it('D4 回归：enable 失败 → 不重载 workspace、不 onClose、错误行内可见', async () => {
    const onClose = vi.fn();
    // Once 形态：clearAllMocks 不清实现，持久 rejection 会泄漏到后续用例
    enablePreset.mockRejectedValueOnce(new Error('写入失败'));
    render(<EnablePresetDialog slug="coder" name="程序员" onClose={onClose} />);
    await pickModel('p1', 'm-1');
    fireEvent.click(await screen.findByRole('button', { name: /启用$/ }));
    expect(await screen.findByText('写入失败')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(workspaceList).not.toHaveBeenCalled();
  });

  it('D13：enable 成功 → installNotice 对象形态（文案含名称 + actionView=im）', async () => {
    render(<EnablePresetDialog slug="coder" name="Momo" onClose={() => {}} />);
    await pickModel('p1', 'm-1');
    fireEvent.click(await screen.findByRole('button', { name: /启用$/ }));
    await waitFor(() =>
      expect(useResourceStore.getState().installNotice).toEqual({
        text: '🐾 Momo 已启用并加入当前工作空间，可开始快速会话。',
        actionView: 'im',
      }),
    );
  });
});

describe('EnablePresetDialog — 编辑模式（配置）', () => {
  it('预填 def 模型；保存调用 updateDefinition（仅模型字段）', async () => {
    render(<EnablePresetDialog slug="coder" name="程序员" def={DEF} onClose={() => {}} />);
    // 编辑模式无加入 checkbox
    expect(screen.queryByRole('checkbox', { name: /加入当前工作空间/ })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).toHaveValue('p1'));
    await pickModel('p1', 'm-1');
    fireEvent.click(screen.getByRole('button', { name: /保存$/ }));
    await waitFor(() => expect(updateDefinition).toHaveBeenCalledTimes(1));
    expect(updateDefinition).toHaveBeenCalledWith({
      id: 'builtin-coder', modelProviderId: 'p1', modelName: 'm-1', thinkingJson: null,
    });
    expect(enablePreset).not.toHaveBeenCalled();
  });
});

describe('EnablePresetDialog — 默认模型预填', () => {
  it('settings.defaultChatModel 存在 → 预填 provider+model', async () => {
    getGlobal.mockResolvedValue({
      defaultChatModel: { providerId: 'p1', modelId: 'm-1' },
    });
    render(<EnablePresetDialog slug="coder" name="程序员" onClose={() => {}} />);
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).toHaveValue('p1'));
    await waitFor(() => expect(screen.getAllByRole('combobox')[1]).toHaveValue('m-1'));
  });
});

describe('EnablePresetDialog — suggestedPlatform 预选', () => {
  // N1 终审修复回归锁：loadBuiltinSuggestions 必须挂载即调，否则 builtinSuggestions 恒为 {}
  // → suggestedPlatform 平台预选永不命中。这是死链接线，唯一证据是组件主动调用。
  it('builtinSuggestions 含 suggestedPlatform + 无 defaultChatModel → 供应商预选 p2（anthropic 匹配）', async () => {
    // 组件挂载后 loadBuiltinSuggestions 会主动拉一次，覆盖 setState 注入
    getBuiltinSuggestions.mockResolvedValue({
      'builtin-coder': { suggestedPlatform: 'anthropic' },
    });
    render(<EnablePresetDialog slug="coder" name="程序员" onClose={() => {}} />);
    // 等待 IPC 完成（effect → loadBuiltinSuggestions → setState → 预填② effect）
    await waitFor(() => expect(getBuiltinSuggestions).toHaveBeenCalled());
    await waitFor(() => expect(screen.getAllByRole('combobox')[0]).toHaveValue('p2'));
  });
});
