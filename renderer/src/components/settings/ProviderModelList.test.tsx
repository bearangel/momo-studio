// renderer/src/components/settings/ProviderModelList.test.tsx
//
// ProviderModelList 行为测试（P2 Task 6）：
// - 挂载时 ipc.provider.listModels 拉取并渲染模型行（model_id + 启用开关 + 删除）
// - toggle → setModelEnabled；删除行 → removeModel
// - 「↻ 获取模型列表」→ fetchModels → 逐个 addModel → 刷新列表 + onChanged 回调
// - fetchModels 失败 → 内联错误展示，不触发 addModel
// - 「＋ 手动添加」→ 内联输入提交 addModel
// - providerId 切换时重新加载
// - 用途徽标（kind 能力位 spec §5.5）：会话/向量/重排恒显，视觉徽标仅会话且 effectiveVision 为真
// - 用途下拉三态覆盖：初值 kindOverride、提交 kind / null、乐观更新与失败回滚
// - 非会话模型视觉开关禁用（视觉只属于会话模型）
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { ProviderModelList } from './ProviderModelList';
import type { ProviderModel } from '../../ipc/types';

const listModels = vi.fn();
const fetchModels = vi.fn();
const addModel = vi.fn();
const setModelEnabled = vi.fn();
const removeModel = vi.fn();
const setModelWindow = vi.fn();
const setModelVision = vi.fn();
const setModelKind = vi.fn();

const mockApi = {
  provider: {
    listModels, fetchModels, addModel, setModelEnabled, removeModel,
    setModelWindow, setModelVision, setModelKind,
  },
};
(globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

// 夹具显式类型化为 ProviderModel：T7 契约（kind / kindOverride / effectiveVision 必填）漂移会在此报错
const MODELS: ProviderModel[] = [
  // thinking 三字段为 v31 数据形状升级（Task 9）；vision 为多模态 Task 2 新列；断言语义不变
  {
    providerId: 'p1', modelId: 'glm-5.3', enabled: true, addedAt: 1, contextWindow: 131072,
    reasoning: { kind: 'none' }, thinkingJson: null, effectiveWindow: null, vision: true,
    kind: 'chat', kindOverride: null, effectiveVision: true,
  },
  {
    providerId: 'p1', modelId: 'glm-5.2', enabled: false, addedAt: 2, contextWindow: null,
    reasoning: { kind: 'none' }, thinkingJson: null, effectiveWindow: null, vision: false,
    kind: 'chat', kindOverride: null, effectiveVision: false,
  },
];

/**
 * 用途徽标 / 三态覆盖的夹具：覆盖四种关键组合。
 * - chat-vision：会话 + vision 真（应显「会话」+「视觉」徽标）
 * - chat-plain：会话 + vision 假（只显「会话」，无视觉徽标）
 * - chat-preset-vision：会话 + 用户覆盖列为空、预设层有视觉（effectiveVision 真）——
 *   徽标按能力真相（effectiveVision）显示「视觉」，开关仍按用户覆盖列显示未开
 * - embed-auto：生效向量、覆盖为空（下拉显示「自动」，徽标仍显向量）；数据 vision 为真也不显视觉徽标
 * - rerank-explicit：显式覆盖重排（下拉显示「重排」）
 */
const KIND_MODELS: ProviderModel[] = [
  {
    providerId: 'p1', modelId: 'chat-vision', enabled: true, addedAt: 1, contextWindow: null,
    reasoning: { kind: 'none' }, thinkingJson: null, effectiveWindow: null, vision: true,
    kind: 'chat', kindOverride: null, effectiveVision: true,
  },
  {
    providerId: 'p1', modelId: 'chat-plain', enabled: true, addedAt: 2, contextWindow: null,
    reasoning: { kind: 'none' }, thinkingJson: null, effectiveWindow: null, vision: false,
    kind: 'chat', kindOverride: null, effectiveVision: false,
  },
  {
    providerId: 'p1', modelId: 'chat-preset-vision', enabled: true, addedAt: 3, contextWindow: null,
    reasoning: { kind: 'none' }, thinkingJson: null, effectiveWindow: null, vision: false,
    kind: 'chat', kindOverride: null, effectiveVision: true,
  },
  {
    providerId: 'p1', modelId: 'embed-auto', enabled: true, addedAt: 4, contextWindow: null,
    reasoning: { kind: 'none' }, thinkingJson: null, effectiveWindow: null, vision: true,
    kind: 'embedding', kindOverride: null, effectiveVision: true,
  },
  {
    providerId: 'p1', modelId: 'rerank-explicit', enabled: true, addedAt: 5, contextWindow: null,
    reasoning: { kind: 'none' }, thinkingJson: null, effectiveWindow: null, vision: false,
    kind: 'rerank', kindOverride: 'rerank', effectiveVision: false,
  },
];

describe('ProviderModelList', () => {
  beforeEach(() => {
    listModels.mockReset().mockResolvedValue(MODELS);
    fetchModels.mockReset();
    addModel.mockReset().mockResolvedValue(undefined);
    setModelEnabled.mockReset().mockResolvedValue(undefined);
    removeModel.mockReset().mockResolvedValue(undefined);
    setModelWindow.mockReset().mockResolvedValue(undefined);
    setModelVision.mockReset().mockResolvedValue(undefined);
    setModelKind.mockReset().mockResolvedValue(undefined);
  });

  it('挂载时渲染模型行（model_id + 启用状态）', async () => {
    render(<ProviderModelList providerId="p1" />);
    expect(await screen.findByText('glm-5.3')).toBeInTheDocument();
    expect(screen.getByText('glm-5.2')).toBeInTheDocument();
    expect(listModels).toHaveBeenCalledWith('p1');
  });

  it('空列表显示引导文案', async () => {
    listModels.mockResolvedValue([]);
    render(<ProviderModelList providerId="p1" />);
    await waitFor(() => expect(screen.getByText(/暂无模型/)).toBeInTheDocument());
  });

  it('点击启用开关 → setModelEnabled(providerId, modelId, 取反值)', async () => {
    render(<ProviderModelList providerId="p1" />);
    await screen.findByText('glm-5.3');
    fireEvent.click(screen.getByRole('checkbox', { name: '启用 glm-5.3' }));
    await waitFor(() => expect(setModelEnabled).toHaveBeenCalledWith('p1', 'glm-5.3', false));
  });

  it('点击视觉输入开关 → setModelVision(providerId, modelId, 取反值)', async () => {
    render(<ProviderModelList providerId="p1" />);
    await screen.findByText('glm-5.3');
    fireEvent.click(screen.getByRole('checkbox', { name: '视觉输入 glm-5.3' }));
    await waitFor(() => expect(setModelVision).toHaveBeenCalledWith('p1', 'glm-5.3', false));
  });

  it('点击行删除 → removeModel(providerId, modelId) + onChanged', async () => {
    const onChanged = vi.fn();
    render(<ProviderModelList providerId="p1" onChanged={onChanged} />);
    await screen.findByText('glm-5.3');
    fireEvent.click(screen.getByRole('button', { name: '删除 glm-5.3' }));
    await waitFor(() => expect(removeModel).toHaveBeenCalledWith('p1', 'glm-5.3'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('「↻ 获取模型列表」→ fetchModels 后逐个 addModel 并刷新', async () => {
    const onChanged = vi.fn();
    fetchModels.mockResolvedValue([
      { id: 'new-a', kind: 'chat', vision: false },
      { id: 'new-b', kind: 'embedding', vision: null },
    ]);
    render(<ProviderModelList providerId="p1" onChanged={onChanged} />);
    await screen.findByText('glm-5.3');

    fireEvent.click(screen.getByRole('button', { name: /获取模型列表/ }));
    await waitFor(() => {
      expect(fetchModels).toHaveBeenCalledWith('p1');
      // hint 必须随 addModel 透传（远端能力标注落库的通道）
      expect(addModel).toHaveBeenCalledWith('p1', 'new-a', { id: 'new-a', kind: 'chat', vision: false });
      expect(addModel).toHaveBeenCalledWith('p1', 'new-b', { id: 'new-b', kind: 'embedding', vision: null });
    });
    // addModel 后重新拉取列表 + 通知父组件刷新计数
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(listModels.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('fetchModels 失败 → 显示错误信息且不触发 addModel', async () => {
    fetchModels.mockRejectedValue(new Error('HTTP 401'));
    render(<ProviderModelList providerId="p1" />);
    await screen.findByText('glm-5.3');

    fireEvent.click(screen.getByRole('button', { name: /获取模型列表/ }));
    expect(await screen.findByText(/HTTP 401/)).toBeInTheDocument();
    expect(addModel).not.toHaveBeenCalled();
  });

  it('「＋ 手动添加」→ 内联输入提交 addModel 并收起输入框', async () => {
    render(<ProviderModelList providerId="p1" />);
    await screen.findByText('glm-5.3');

    fireEvent.click(screen.getByRole('button', { name: /手动添加/ }));
    const input = screen.getByPlaceholderText('模型 ID，如 glm-5.3');
    fireEvent.change(input, { target: { value: 'glm-5.4' } });
    fireEvent.click(screen.getByRole('button', { name: '添加' }));

    await waitFor(() => expect(addModel).toHaveBeenCalledWith('p1', 'glm-5.4'));
    await waitFor(() => expect(screen.queryByPlaceholderText('模型 ID，如 glm-5.3')).not.toBeInTheDocument());
  });

  it('providerId 切换时重新加载', async () => {
    const { rerender } = render(<ProviderModelList providerId="p1" />);
    await screen.findByText('glm-5.3');
    rerender(<ProviderModelList providerId="p2" />);
    await waitFor(() => expect(listModels).toHaveBeenCalledWith('p2'));
  });

  it('行内窗口编辑：输入正整数并失焦 → setModelWindow(providerId, modelId, 数值)', async () => {
    render(<ProviderModelList providerId="p1" />);
    const input = await screen.findByLabelText('上下文窗口 glm-5.3');
    expect(input).toHaveValue('131072');

    fireEvent.change(input, { target: { value: '200000' } });
    fireEvent.blur(input);

    await waitFor(() => expect(setModelWindow).toHaveBeenCalledWith('p1', 'glm-5.3', 200000));
  });

  it('清空窗口输入并失焦 → setModelWindow(providerId, modelId, null)（回退目录）', async () => {
    render(<ProviderModelList providerId="p1" />);
    const input = await screen.findByLabelText('上下文窗口 glm-5.3');

    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);

    await waitFor(() => expect(setModelWindow).toHaveBeenCalledWith('p1', 'glm-5.3', null));
  });

  it('非法输入（非正整数）失焦不调 IPC，回退显示原值', async () => {
    render(<ProviderModelList providerId="p1" />);
    const input = await screen.findByLabelText('上下文窗口 glm-5.3');

    fireEvent.change(input, { target: { value: '-5' } });
    fireEvent.blur(input);
    expect(setModelWindow).not.toHaveBeenCalled();
    expect(input).toHaveValue('131072');

    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.blur(input);
    expect(setModelWindow).not.toHaveBeenCalled();
  });

  it('窗口写入失败 → 内联错误展示', async () => {
    setModelWindow.mockRejectedValueOnce(new Error('DB locked'));
    render(<ProviderModelList providerId="p1" />);
    const input = await screen.findByLabelText('上下文窗口 glm-5.3');

    fireEvent.change(input, { target: { value: '999999' } });
    fireEvent.blur(input);

    expect(await screen.findByText(/DB locked/)).toBeInTheDocument();
  });

  // ─── 用途徽标与三态覆盖控件（T10） ───

  it('用途徽标：会话/向量/重排恒显；视觉徽标仅会话且 effectiveVision 为真', async () => {
    listModels.mockResolvedValue(KIND_MODELS);
    render(<ProviderModelList providerId="p1" />);
    await screen.findByText('chat-vision');

    const badgesOf = (modelId: string): HTMLElement =>
      screen.getByTestId(`model-badges-${modelId}`);

    // 会话行：会话徽标 + （vision 真）视觉徽标
    expect(within(badgesOf('chat-vision')).getByText('会话')).toBeInTheDocument();
    expect(within(badgesOf('chat-vision')).getByText('视觉')).toBeInTheDocument();
    // 会话行 vision 假：只有会话徽标
    expect(within(badgesOf('chat-plain')).getByText('会话')).toBeInTheDocument();
    expect(within(badgesOf('chat-plain')).queryByText('视觉')).not.toBeInTheDocument();
    // 向量行：向量徽标；非会话行即使数据 vision 为真也不显视觉徽标
    expect(within(badgesOf('embed-auto')).getByText('向量')).toBeInTheDocument();
    expect(within(badgesOf('embed-auto')).queryByText('视觉')).not.toBeInTheDocument();
    // 重排行：重排徽标
    expect(within(badgesOf('rerank-explicit')).getByText('重排')).toBeInTheDocument();
    expect(within(badgesOf('rerank-explicit')).queryByText('会话')).not.toBeInTheDocument();
  });

  it('视觉徽标按能力真相（effectiveVision）：用户覆盖列空、预设层有视觉时仍显示', async () => {
    listModels.mockResolvedValue(KIND_MODELS);
    render(<ProviderModelList providerId="p1" />);
    await screen.findByText('chat-preset-vision');

    // 种子行形态：vision（用户覆盖列）= false，effectiveVision（resolve 生效值）= true
    expect(within(screen.getByTestId('model-badges-chat-preset-vision')).getByText('视觉')).toBeInTheDocument();
    // 生效值也为假 → 不显示
    expect(within(screen.getByTestId('model-badges-chat-plain')).queryByText('视觉')).not.toBeInTheDocument();
  });

  it('用途下拉初值取 kindOverride（null → 自动），徽标仍显示生效 kind', async () => {
    listModels.mockResolvedValue(KIND_MODELS);
    render(<ProviderModelList providerId="p1" />);
    await screen.findByText('embed-auto');

    // null 覆盖 = 「自动」；生效值（徽标）仍是向量——两者互不影响
    expect(screen.getByLabelText('用途 embed-auto')).toHaveValue('auto');
    expect(within(screen.getByTestId('model-badges-embed-auto')).getByText('向量')).toBeInTheDocument();
    // 显式覆盖值直接成为初值
    expect(screen.getByLabelText('用途 rerank-explicit')).toHaveValue('rerank');
    expect(screen.getByLabelText('用途 chat-vision')).toHaveValue('auto');
  });

  it('用途下拉选择「向量」→ setModelKind(providerId, modelId, "embedding")', async () => {
    listModels.mockResolvedValue(KIND_MODELS);
    render(<ProviderModelList providerId="p1" />);
    const select = await screen.findByLabelText('用途 chat-vision');

    fireEvent.change(select, { target: { value: 'embedding' } });

    await waitFor(() => expect(setModelKind).toHaveBeenCalledWith('p1', 'chat-vision', 'embedding'));
  });

  it('用途下拉选择「自动」→ setModelKind(providerId, modelId, null)（清除覆盖回 resolve）', async () => {
    listModels.mockResolvedValue(KIND_MODELS);
    render(<ProviderModelList providerId="p1" />);
    const select = await screen.findByLabelText('用途 rerank-explicit');

    fireEvent.change(select, { target: { value: 'auto' } });

    await waitFor(() => expect(setModelKind).toHaveBeenCalledWith('p1', 'rerank-explicit', null));
  });

  it('用途下拉提交即乐观切换（IPC 未返回前显示新值）', async () => {
    listModels.mockResolvedValue(KIND_MODELS);
    setModelKind.mockReturnValue(new Promise<void>(() => {}));
    render(<ProviderModelList providerId="p1" />);
    const select = await screen.findByLabelText('用途 chat-vision');

    fireEvent.change(select, { target: { value: 'rerank' } });

    expect(select).toHaveValue('rerank');
  });

  it('用途提交失败 → 回滚到服务端值 + 内联错误展示', async () => {
    listModels.mockResolvedValue(KIND_MODELS);
    setModelKind.mockRejectedValueOnce(new Error('DB locked'));
    render(<ProviderModelList providerId="p1" />);
    const select = await screen.findByLabelText('用途 chat-vision');

    fireEvent.change(select, { target: { value: 'embedding' } });

    expect(await screen.findByText(/DB locked/)).toBeInTheDocument();
    expect(select).toHaveValue('auto');
  });

  it('非会话模型视觉开关禁用并提示，会话模型可用', async () => {
    listModels.mockResolvedValue(KIND_MODELS);
    render(<ProviderModelList providerId="p1" />);
    await screen.findByText('embed-auto');

    // 非会话行：禁用；视觉覆盖列为真时说明「设置不生效」（终审 Minor #12）
    const embedSwitch = screen.getByRole('checkbox', { name: '视觉输入 embed-auto' });
    expect(embedSwitch).toBeDisabled();
    expect(embedSwitch.closest('[title]')).toHaveAttribute('title', '该模型为向量，视觉设置不生效');

    // 视觉覆盖列为假 → 保持通用说明
    const rerankSwitch = screen.getByRole('checkbox', { name: '视觉输入 rerank-explicit' });
    expect(rerankSwitch).toBeDisabled();
    expect(rerankSwitch.closest('[title]')).toHaveAttribute('title', '仅会话模型支持视觉');

    const chatSwitch = screen.getByRole('checkbox', { name: '视觉输入 chat-vision' });
    expect(chatSwitch).not.toBeDisabled();
    expect(chatSwitch.closest('[title]')).not.toHaveAttribute('title', '仅会话模型支持视觉');
  });

  it('长模型名截断：flex-none 之外须带 max-w 才让 truncate 生效（终审 Minor #3）', async () => {
    const longName = 'vendor/a-very-long-model-name-that-would-overflow-the-row-layout';
    listModels.mockResolvedValue([{ ...MODELS[0]!, modelId: longName }]);
    render(<ProviderModelList providerId="p1" />);
    const code = await screen.findByText(longName);
    expect(code.className).toContain('truncate');
    expect(code.className).toContain('max-w-[42%]');
  });

  it('用途提交成功但刷新失败 → 内联错误（徽标不会静默停在旧值，终审 Minor #4）', async () => {
    listModels
      .mockResolvedValueOnce(KIND_MODELS) // 挂载
      .mockRejectedValueOnce(new Error('刷新失败')); // onCommitted 重拉
    render(<ProviderModelList providerId="p1" />);
    const select = await screen.findByLabelText('用途 chat-vision');

    fireEvent.change(select, { target: { value: 'embedding' } });

    await waitFor(() => expect(setModelKind).toHaveBeenCalledWith('p1', 'chat-vision', 'embedding'));
    expect(await screen.findByText(/刷新失败/)).toBeInTheDocument();
  });
});
