// renderer/src/components/settings/DefaultModelSettings.test.tsx
//
// 默认模型面板行为测试（P2 Task 7 建立，T8 按用途过滤重写）：
// - 四张卡（会话模型 / 多模态模型 / 向量模型 / 重排模型）
// - 按用途过滤候选：会话 = chat；多模态 = chat ∧ effectiveVision；向量 = embedding；
//   重排 = rerank（kind 能力位 spec §7.1）
// - 下拉下方「已按用途隐藏 N 个不适用模型」辅助行（N>0 才显示，N 按供应商 enabled 口径计）
// - 未配置字段跨供应商按 kind 派生默认（全部供应商范围找首个启用候选）；无候选留空
// - 已保存值不满足过滤：不得作为 option 出现、下拉显示为空 + 11px 警示行、保存禁用；
//   用户改选后警示消失（global_settings 原值保留，不静默删除）
// - 删除「2.1 知识库启用」徽标；向量 / 重排卡补用途说明
// - 空态：无 provider 时整面板提示；有 provider 但该用途无候选时下拉为空 + 用途空态文案
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { DefaultModelSettings } from './DefaultModelSettings';
import { useProviderStore } from '../../stores/provider.store';
import type { GlobalSettings, ModelKind, ModelProvider, ProviderModel } from '../../ipc/types';

const P1: ModelProvider = {
  id: 'p1', name: '智谱 AI', baseUrl: 'https://a.example.com/v1',
  defaultModel: null, isDefault: true, createdAt: '', platform: 'openai', presetKey: null,
  maxConcurrency: null,
};
const P2: ModelProvider = {
  id: 'p2', name: 'DeepSeek', baseUrl: 'https://b.example.com',
  defaultModel: null, isDefault: false, createdAt: '', platform: 'openai', presetKey: null,
  maxConcurrency: null,
};

/** ProviderModel 夹具（T7 起 kind / kindOverride / effectiveVision 为必填字段） */
function pm(
  providerId: string,
  modelId: string,
  opts: { enabled?: boolean; kind?: ModelKind; vision?: boolean } = {},
): ProviderModel {
  const kind = opts.kind ?? 'chat';
  const vision = kind === 'chat' ? (opts.vision ?? false) : false;
  return {
    providerId,
    modelId,
    enabled: opts.enabled ?? true,
    addedAt: 1,
    contextWindow: null,
    thinkingJson: null,
    reasoning: { kind: 'none' },
    effectiveWindow: null,
    vision,
    kind,
    kindOverride: null,
    effectiveVision: vision,
  };
}

const P1_MODELS: ProviderModel[] = [
  pm('p1', 'glm-4.7', { vision: true }),
  pm('p1', 'glm-4.7-flash'),
  pm('p1', 'glm-4.5'),
  pm('p1', 'embedding-3', { kind: 'embedding' }),
  pm('p1', 'gte-rerank-v2', { kind: 'rerank' }),
  pm('p1', 'glm-4.7-disabled', { enabled: false }),
];
const P2_MODELS: ProviderModel[] = [
  pm('p2', 'deepseek-chat'),
  pm('p2', 'deepseek-embed', { kind: 'embedding' }),
];

const listMock = vi.fn();
const listModelsMock = vi.fn();
const getGlobalMock = vi.fn();
const updateGlobalMock = vi.fn();

const baseGlobal: GlobalSettings = {
  maxToolCalls: 10,
  auditQuotaMb: 100,
};

const modelSelects = (): HTMLSelectElement[] => screen.getAllByLabelText('模型') as HTMLSelectElement[];
const providerSelects = (): HTMLSelectElement[] => screen.getAllByLabelText('供应商') as HTMLSelectElement[];
const optionValues = (sel: HTMLSelectElement): string[] => Array.from(sel.options).map((o) => o.value);
/** 第 i 张卡的模型下拉（卡序：会话 / 多模态 / 向量 / 重排） */
const modelAt = (i: number): HTMLSelectElement => screen.getAllByLabelText('模型')[i] as HTMLSelectElement;
/** 第 i 张卡的供应商下拉 */
const providerAt = (i: number): HTMLSelectElement => screen.getAllByLabelText('供应商')[i] as HTMLSelectElement;

/** 等 init 完成（会话卡已按默认填充落值） */
async function waitInit(expectedChatModel = 'glm-4.7'): Promise<void> {
  await waitFor(() => expect(modelSelects()[0]?.value).toBe(expectedChatModel));
}

describe('DefaultModelSettings', () => {
  beforeEach(() => {
    // 每次测试前重置 mockApi——避免同 context 下其他测试文件（如 ProviderSettings.test.tsx
    // 模块加载时设置的不含 settings 命名空间的 mockApi）覆盖本测试的 settings IPC 桩。
    (globalThis as unknown as { window: { api: unknown } }).window.api = {
      provider: { list: listMock, listModels: listModelsMock },
      settings: { getGlobal: getGlobalMock, updateGlobal: updateGlobalMock },
    };
    listMock.mockReset().mockResolvedValue([P1, P2]);
    listModelsMock.mockReset().mockImplementation(async (id: string) =>
      id === 'p1' ? P1_MODELS : id === 'p2' ? P2_MODELS : [],
    );
    getGlobalMock.mockReset().mockResolvedValue({ ...baseGlobal });
    updateGlobalMock.mockReset().mockImplementation(async (patch: Partial<GlobalSettings>) => ({
      ...baseGlobal,
      ...patch,
    }));
    useProviderStore.setState({
      providers: [], loading: false,
      loadProviders: useProviderStore.getState().loadProviders,
      createProvider: useProviderStore.getState().createProvider,
      updateProvider: useProviderStore.getState().updateProvider,
      deleteProvider: useProviderStore.getState().deleteProvider,
      setDefault: useProviderStore.getState().setDefault,
      clear: useProviderStore.getState().clear,
    });
  });

  it('渲染四张卡：会话模型 / 多模态模型 / 向量模型 / 重排模型', async () => {
    render(<DefaultModelSettings />);
    await waitFor(() => expect(screen.getByText('会话模型')).toBeInTheDocument());
    expect(screen.getByText('多模态模型')).toBeInTheDocument();
    expect(screen.getByText('向量模型')).toBeInTheDocument();
    expect(screen.getByText('重排模型')).toBeInTheDocument();
  });

  it('删除「2.1 知识库启用」徽标，向量 / 重排卡补用途说明', async () => {
    render(<DefaultModelSettings />);
    await waitInit();
    expect(screen.queryAllByText('2.1 知识库启用')).toHaveLength(0);
    expect(screen.getByText('知识库文档向量化用；当前版本暂无功能消费，配置先行')).toBeInTheDocument();
    expect(screen.getByText('知识库检索结果重排用；当前版本暂无功能消费，配置先行')).toBeInTheDocument();
  });

  it('无 provider 时整面板提示「先在模型服务添加供应商」且四卡下拉禁用', async () => {
    listMock.mockResolvedValue([]);
    render(<DefaultModelSettings />);
    expect(await screen.findByText(/先在模型服务添加供应商/)).toBeInTheDocument();
    const models = modelSelects();
    expect(models).toHaveLength(4);
    for (const sel of models) {
      expect(sel.disabled).toBe(true);
      expect(optionValues(sel)).toEqual(['']);
      expect(sel.options[0]?.textContent).toBe('先选择供应商');
    }
    for (const sel of providerSelects()) expect(sel.disabled).toBe(true);
  });

  it('provider 无该用途候选 → 模型下拉禁用 + 按用途的空态文案', async () => {
    listMock.mockResolvedValue([P1]);
    listModelsMock.mockReset().mockResolvedValue([pm('p1', 'm1-disabled', { enabled: false })]);
    render(<DefaultModelSettings />);
    // init 完成的正信号：模型下拉落到按用途空态（未初始化时首项是「先选择供应商」，恒真门禁）
    await waitFor(() => expect(modelAt(0).options[0]?.textContent).toBe('暂无可用会话模型'));
    const models = modelSelects();
    for (const sel of models) {
      expect(sel.disabled).toBe(true);
      expect(sel.value).toBe('');
    }
    expect(modelAt(0).options[0]?.textContent).toBe('暂无可用会话模型');
    expect(modelAt(1).options[0]?.textContent).toBe('暂无可用多模态模型');
    expect(modelAt(2).options[0]?.textContent).toBe('暂无可用向量模型');
    expect(modelAt(3).options[0]?.textContent).toBe('暂无可用重排模型');
    expect(
      screen.getByText('暂无可用向量模型——去模型服务添加（如 embedding-3），或切换有向量模型的供应商'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('暂无可用重排模型——去模型服务添加（如 gte-rerank-v2），或切换有重排模型的供应商'),
    ).toBeInTheDocument();
  });

  it('四卡各自过滤：会话只列 chat、多模态只列 chat∧视觉、向量只列 embedding、重排只列 rerank', async () => {
    render(<DefaultModelSettings />);
    await waitInit();
    expect(optionValues(modelAt(0))).toEqual(['glm-4.7', 'glm-4.7-flash', 'glm-4.5']);
    expect(optionValues(modelAt(1))).toEqual(['glm-4.7']);
    expect(optionValues(modelAt(2))).toEqual(['embedding-3']);
    expect(optionValues(modelAt(3))).toEqual(['gte-rerank-v2']);
  });

  it('下拉下方按用途隐藏计数：N>0 时显示', async () => {
    render(<DefaultModelSettings />);
    await waitInit();
    // p1 已启用 5 个（3 chat + 1 embedding + 1 rerank）：会话卡隐藏 2、其余三卡各隐藏 4
    const chatCard = screen.getByTestId('dm-card-defaultChatModel');
    expect(within(chatCard).getByText('已按用途隐藏 2 个不适用模型')).toBeInTheDocument();
    expect(screen.getAllByText('已按用途隐藏 4 个不适用模型')).toHaveLength(3);
  });

  it('候选全命中时隐藏计数辅助行不显示', async () => {
    listModelsMock.mockReset().mockResolvedValue([pm('p1', 'only-chat', { vision: true })]);
    render(<DefaultModelSettings />);
    await waitInit('only-chat');
    const chatCard = screen.getByTestId('dm-card-defaultChatModel');
    expect(within(chatCard).queryByText(/已按用途隐藏/)).not.toBeInTheDocument();
  });

  it('跨供应商默认填充：供应商 A 无 embedding、B 有 → 向量卡落 B 首个 embedding', async () => {
    // P1 只有 chat（无向量）；P2 有向量模型
    listModelsMock.mockReset().mockImplementation(async (id: string) =>
      id === 'p1' ? [pm('p1', 'glm-4.7', { vision: true })] : id === 'p2' ? P2_MODELS : [],
    );
    render(<DefaultModelSettings />);
    await waitInit();
    expect(providerAt(2).value).toBe('p2');
    expect(modelSelects()[2]?.value).toBe('deepseek-embed');
  });

  it('全库无该用途模型 → 向量卡留空（不再回落到首个 chat 模型）', async () => {
    listModelsMock.mockReset().mockResolvedValue([pm('p1', 'glm-4.7', { vision: true })]);
    render(<DefaultModelSettings />);
    await waitInit();
    const embeddingSel = modelAt(2);
    expect(embeddingSel.value).toBe('');
    expect(optionValues(embeddingSel)).not.toContain('glm-4.7');
    // 供应商仍落到首个供应商，只是模型留空
    expect(providerAt(2).value).toBe('p1');
    expect(
      screen.getByText('暂无可用向量模型——去模型服务添加（如 embedding-3），或切换有向量模型的供应商'),
    ).toBeInTheDocument();
  });

  it('已保存值不满足过滤 → 不出现在选项、下拉为空、警示行 + 保存禁用；改选后警示消失', async () => {
    // 存量：多模态卡保存的是非视觉 chat 模型 glm-4.5
    getGlobalMock.mockResolvedValue({
      ...baseGlobal,
      defaultMultimodalModel: { providerId: 'p1', modelId: 'glm-4.5' },
    });
    render(<DefaultModelSettings />);
    await waitInit();
    const multimodal = modelAt(1);
    expect(multimodal.disabled).toBe(false);
    expect(multimodal.value).toBe('');
    expect(optionValues(multimodal)).not.toContain('glm-4.5');
    expect(optionValues(multimodal)).toContain('glm-4.7');
    expect(multimodal.options[0]?.textContent).toBe('请重新选择模型');
    expect(
      screen.getByText('已保存的模型 glm-4.5 不适用于此用途，请重新选择'),
    ).toBeInTheDocument();
    const saveButtons = screen.getAllByRole('button', { name: '保存' });
    expect((saveButtons[1] as HTMLButtonElement).disabled).toBe(true);

    // 用户改选有效模型 → 警示消失、保存恢复可用，保存走既有 handleSave
    fireEvent.change(multimodal, { target: { value: 'glm-4.7' } });
    await waitFor(() => expect(modelSelects()[1]?.value).toBe('glm-4.7'));
    expect(screen.queryByText(/不适用于此用途/)).not.toBeInTheDocument();
    expect((saveButtons[1] as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(saveButtons[1] as HTMLElement);
    await waitFor(() =>
      expect(updateGlobalMock).toHaveBeenCalledWith(
        expect.objectContaining({ defaultMultimodalModel: { providerId: 'p1', modelId: 'glm-4.7' } }),
      ),
    );
  });

  it('已保存的模型被停用 → 警示文案指向「停用」而非「不适用」（终审 Minor #2）', async () => {
    getGlobalMock.mockResolvedValue({
      ...baseGlobal,
      defaultChatModel: { providerId: 'p1', modelId: 'glm-4.7-disabled' },
    });
    render(<DefaultModelSettings />);
    expect(
      await screen.findByText('已保存的模型 glm-4.7-disabled 已停用，请到模型服务启用或重新选择'),
    ).toBeInTheDocument();
    // 用途过滤口径下的旧文案不得出现（停用是另一种原因，不能混报）
    expect(screen.queryByText(/不适用于此用途/)).not.toBeInTheDocument();
    expect(modelAt(0).value).toBe('');
  });

  it('已保存的模型行已不存在 → 同样落警示态', async () => {
    getGlobalMock.mockResolvedValue({
      ...baseGlobal,
      defaultRerankModel: { providerId: 'p1', modelId: 'ghost-rerank' },
    });
    render(<DefaultModelSettings />);
    await waitInit();
    const rerank = modelAt(3);
    expect(optionValues(rerank)).toEqual(['', 'gte-rerank-v2']);
    expect(rerank.value).toBe('');
    expect(
      screen.getByText('已保存的模型 ghost-rerank 不适用于此用途，请重新选择'),
    ).toBeInTheDocument();
  });

  it('已保存值不满足且该用途无候选 → 警示态优先于空态文案', async () => {
    listModelsMock.mockReset().mockResolvedValue([pm('p1', 'embedding-3', { kind: 'embedding' })]);
    getGlobalMock.mockResolvedValue({
      ...baseGlobal,
      defaultMultimodalModel: { providerId: 'p1', modelId: 'glm-4.5' },
    });
    render(<DefaultModelSettings />);
    await waitFor(() => expect(modelSelects()[2]?.value).toBe('embedding-3'));
    expect(
      screen.getByText('已保存的模型 glm-4.5 不适用于此用途，请重新选择'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/暂无可用多模态模型/)).not.toBeInTheDocument();
    expect(modelAt(1).disabled).toBe(true);
  });

  it('切换 provider → 模型下拉按用途过滤并回填首个候选', async () => {
    render(<DefaultModelSettings />);
    await waitInit();
    expect(providerAt(0).value).toBe('p1');
    expect(providerAt(2).value).toBe('p1');
    expect(modelSelects()[2]?.value).toBe('embedding-3');

    fireEvent.change(providerAt(0), { target: { value: 'p2' } });
    await waitFor(() => expect(listModelsMock).toHaveBeenCalledWith('p2'));
    expect(modelSelects()[0]?.value).toBe('deepseek-chat');
    expect(optionValues(modelSelects()[0] as HTMLSelectElement)).toEqual(['deepseek-chat']);

    // 向量卡切到 p2（p2 有 deepseek-embed）→ 按 kind 回填
    fireEvent.change(providerAt(2), { target: { value: 'p2' } });
    await waitFor(() => expect(modelSelects()[2]?.value).toBe('deepseek-embed'));
  });

  it('model 下拉只列 enabled 模型，disabled 模型不出现在选项', async () => {
    render(<DefaultModelSettings />);
    await waitInit();
    const options = optionValues(modelSelects()[0] as HTMLSelectElement);
    expect(options).toContain('glm-4.7');
    expect(options).toContain('glm-4.7-flash');
    expect(options).not.toContain('glm-4.7-disabled');
  });

  it('加载完成后回显已保存的 defaultChatModel / defaultMultimodalModel', async () => {
    getGlobalMock.mockResolvedValue({
      ...baseGlobal,
      defaultChatModel: { providerId: 'p2', modelId: 'deepseek-chat' },
      defaultMultimodalModel: { providerId: 'p1', modelId: 'glm-4.7' },
    });
    render(<DefaultModelSettings />);
    // 等到回显完成（chat provider=p2, model=deepseek-chat）
    await waitFor(() => expect(providerAt(0).value).toBe('p2'));
    expect(modelSelects()[0]?.value).toBe('deepseek-chat');
    expect(providerAt(1).value).toBe('p1');
    expect(modelSelects()[1]?.value).toBe('glm-4.7');
  });

  it('点击「保存」调用 updateGlobal 携带所选 { providerId, modelId }', async () => {
    render(<DefaultModelSettings />);
    await waitInit();
    fireEvent.change(providerAt(0), { target: { value: 'p2' } });
    await waitFor(() => expect(modelSelects()[0]?.value).toBe('deepseek-chat'));
    fireEvent.click(screen.getAllByRole('button', { name: '保存' })[0] as HTMLElement);
    await waitFor(() => expect(updateGlobalMock).toHaveBeenCalled());
    expect(updateGlobalMock).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultChatModel: { providerId: 'p2', modelId: 'deepseek-chat' },
      }),
    );
  });

  it('点击「清除」调用 updateGlobal 把对应字段设为 undefined', async () => {
    getGlobalMock.mockResolvedValue({
      ...baseGlobal,
      defaultChatModel: { providerId: 'p1', modelId: 'glm-4.7' },
    });
    render(<DefaultModelSettings />);
    await waitInit();
    fireEvent.click(screen.getAllByRole('button', { name: '清除' })[0] as HTMLElement);
    await waitFor(() => expect(updateGlobalMock).toHaveBeenCalled());
    // 锁「键存在且值为 undefined」——区分「真实清除」（键存在 + undefined → JSON 序列化丢弃该键）
    // 与「键缺失 no-op」（`objectContaining` 也会匹配键缺失场景）。
    const arg = updateGlobalMock.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(arg).toBeDefined();
    expect('defaultChatModel' in (arg as Record<string, unknown>)).toBe(true);
    expect((arg as Record<string, unknown>).defaultChatModel).toBeUndefined();
  });
});
