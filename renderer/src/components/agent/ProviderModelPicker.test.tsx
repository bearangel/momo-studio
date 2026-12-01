// renderer/src/components/agent/ProviderModelPicker.test.tsx
//
// ProviderModelPicker 行为测试：受控组件 + 数据自理。
//   - 供应商列表来自 useProviderStore（setState 注入，loadProviders 桩）
//   - 模型列表 ipc.provider.listModels（window.api 桩），仅 enabled 可选
//   - 联动重置：换供应商补发 onModelChange('')
//   - 空态：内嵌「拉取模型列表」（fetchModels → addModel 逐个 → listModels 刷新）
//   - 错误路径：listModels / fetchModels 失败行内展示
//
// Mock 策略（momo-test-rules）：mock 收窄到 IPC 边界（window.api）；
// store setState 注入状态 + loadProviders 桩；ProviderModel 字段全量对齐真实契约。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { ProviderModelPicker } from './ProviderModelPicker';
import { useProviderStore } from '../../stores/provider.store';
import { useSettingsStore } from '../../stores/settings.store';
import { useUiStore } from '../../stores/ui.store';
import type { ModelKind, ProviderModel } from '../../ipc/types';

const listModels = vi.fn();
const fetchModels = vi.fn();
const addModel = vi.fn();

/** 构造全量字段 ProviderModel（契约对齐，不写占位符）；新字段取「未配置」真实值 */
function pm(
  providerId: string,
  modelId: string,
  enabled: boolean,
  kind: ModelKind = 'chat',
): ProviderModel {
  return {
    providerId, modelId, enabled, addedAt: 0, contextWindow: null,
    thinkingJson: null, reasoning: { kind: 'none' }, effectiveWindow: null, vision: false,
    kind, kindOverride: null, effectiveVision: false,
  };
}

beforeEach(() => {
  listModels.mockReset();
  fetchModels.mockReset();
  addModel.mockReset();

  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    provider: { listModels, fetchModels, addModel },
  };

  useProviderStore.setState({
    providers: [
      { id: 'p1', name: '供应商A', baseUrl: 'https://a', defaultModel: null, isDefault: true, createdAt: '', platform: 'openai' as const, presetKey: null, maxConcurrency: null },
      { id: 'p2', name: '供应商B', baseUrl: 'https://b', defaultModel: null, isDefault: false, createdAt: '', platform: 'anthropic' as const, presetKey: null, maxConcurrency: null },
    ],
    loading: false,
    loadProviders: vi.fn().mockResolvedValue(undefined),
    createProvider: vi.fn(),
    updateProvider: vi.fn(),
    deleteProvider: vi.fn(),
    setDefault: vi.fn(),
    clear: vi.fn(),
  });
});

/** 受控桩：回调直接透传 spies（无本地 state，方便断言联动补发） */
function renderPicker(props: Partial<Parameters<typeof ProviderModelPicker>[0]> = {}) {
  const onProviderChange = vi.fn();
  const onModelChange = vi.fn();
  render(
    <ProviderModelPicker
      providerId=""
      modelId=""
      onProviderChange={onProviderChange}
      onModelChange={onModelChange}
      {...props}
    />,
  );
  return { onProviderChange, onModelChange };
}

describe('ProviderModelPicker — 供应商下拉', () => {
  it('渲染供应商列表，默认供应商带「（默认）」标记', () => {
    renderPicker();
    const select = screen.getByLabelText('模型供应商*') as HTMLSelectElement;
    expect(select.options).toHaveLength(3); // 请选择... + p1 + p2
    expect(select.options[1]!.textContent).toBe('供应商A（默认）');
    expect(select.options[2]!.textContent).toBe('供应商B');
  });

  it('未选供应商时模型下拉禁用', () => {
    renderPicker();
    expect(screen.getByLabelText('模型名')).toBeDisabled();
  });
});

describe('ProviderModelPicker — 模型联动', () => {
  it('providerId 给定 → listModels 拉取 → 仅 enabled 模型出现在下拉', async () => {
    listModels.mockResolvedValue([pm('p1', 'm-on', true), pm('p1', 'm-off', false)]);
    renderPicker({ providerId: 'p1' });
    const select = (await screen.findByLabelText('模型名')) as HTMLSelectElement;
    await waitFor(() => {
      expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'm-on']);
    });
    expect(listModels).toHaveBeenCalledWith('p1');
  });

  it('换供应商 → onProviderChange(id) + 补发 onModelChange(\'\')（联动重置）', () => {
    const { onProviderChange, onModelChange } = renderPicker();
    fireEvent.change(screen.getByLabelText('模型供应商*'), { target: { value: 'p2' } });
    expect(onProviderChange).toHaveBeenCalledWith('p2');
    expect(onModelChange).toHaveBeenCalledWith('');
  });

  it('listModels 失败 → 行内 error 展示', async () => {
    listModels.mockRejectedValue(new Error('网络不可达'));
    renderPicker({ providerId: 'p1' });
    expect(await screen.findByText('网络不可达')).toBeInTheDocument();
  });

  it('切换到已缓存的供应商时清除上一个供应商的残留 error', async () => {
    // p1 先加载成功（进缓存），p2 加载失败 → 切回 p1 → p2 的 error 必须被清掉
    listModels.mockImplementation(async (id: string) =>
      id === 'p1' ? [pm('p1', 'm-on', true)] : Promise.reject(new Error('HTTP 401')),
    );
    const { rerender } = render(
      <ProviderModelPicker
        providerId="p1"
        modelId=""
        onProviderChange={() => {}}
        onModelChange={() => {}}
      />,
    );
    await screen.findByRole('option', { name: 'm-on' });
    rerender(
      <ProviderModelPicker
        providerId="p2"
        modelId=""
        onProviderChange={() => {}}
        onModelChange={() => {}}
      />,
    );
    expect(await screen.findByText('HTTP 401')).toBeInTheDocument();
    rerender(
      <ProviderModelPicker
        providerId="p1"
        modelId=""
        onProviderChange={() => {}}
        onModelChange={() => {}}
      />,
    );
    await waitFor(() => {
      expect(screen.queryByText('HTTP 401')).not.toBeInTheDocument();
    });
    expect(screen.getByRole('option', { name: 'm-on' })).toBeInTheDocument();
  });
});

describe('ProviderModelPicker — 空态拉取', () => {
  it('模型列表为空 → 显示「拉取模型列表」→ fetchModels + addModel 逐个 + 刷新', async () => {
    // 首次 listModels 空；fetch 返回两个 id；拉取后 listModels 返回入库结果
    let listCallCount = 0;
    listModels.mockImplementation(async () => {
      listCallCount += 1;
      return listCallCount <= 1 ? [] : [pm('p1', 'glm-5.3', true), pm('p1', 'glm-4.7', true)];
    });
    fetchModels.mockResolvedValue([
      { id: 'glm-5.3', kind: 'chat', vision: false },
      { id: 'glm-4.7', kind: 'chat', vision: false },
    ]);
    addModel.mockResolvedValue(undefined);

    renderPicker({ providerId: 'p1' });
    const btn = await screen.findByRole('button', { name: /拉取模型列表/ });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(fetchModels).toHaveBeenCalledWith('p1');
    });
    // hint 必须随 addModel 透传（远端能力标注落库的通道）
    expect(addModel).toHaveBeenCalledWith('p1', 'glm-5.3', { id: 'glm-5.3', kind: 'chat', vision: false });
    expect(addModel).toHaveBeenCalledWith('p1', 'glm-4.7', { id: 'glm-4.7', kind: 'chat', vision: false });
    const select = screen.getByLabelText('模型名') as HTMLSelectElement;
    await waitFor(() => {
      expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'glm-5.3', 'glm-4.7']);
    });
  });

  it('有已启用模型时不显示拉取按钮', async () => {
    listModels.mockResolvedValue([pm('p1', 'm-on', true)]);
    renderPicker({ providerId: 'p1' });
    await screen.findByRole('option', { name: 'm-on' });
    expect(screen.queryByRole('button', { name: /拉取模型列表/ })).not.toBeInTheDocument();
  });

  it('fetchModels 失败 → 行内 error（不关闭、不清空表单）', async () => {
    listModels.mockResolvedValue([]);
    fetchModels.mockRejectedValue(new Error('HTTP 401'));
    renderPicker({ providerId: 'p1' });
    fireEvent.click(await screen.findByRole('button', { name: /拉取模型列表/ }));
    expect(await screen.findByText('HTTP 401')).toBeInTheDocument();
    expect(addModel).not.toHaveBeenCalled();
  });

  it('拉取进行中切换供应商 → 过期结果不落到新供应商下拉', async () => {
    // p1 首次 listModels 空（出空态拉取按钮），拉取后返回新模型；p2 返回自己的模型
    let p1ListCalls = 0;
    let releaseFetch: () => void = () => {};
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    listModels.mockImplementation(async (id: string) => {
      if (id !== 'p1') return [pm('p2', 'p2m', true)];
      p1ListCalls += 1;
      return p1ListCalls === 1 ? [] : [pm('p1', 'p1-new', true)];
    });
    fetchModels.mockImplementation(async () => {
      await fetchGate;
      return [{ id: 'p1-new', kind: 'chat', vision: false }];
    });
    addModel.mockResolvedValue(undefined);

    function Harness() {
      const [providerId, setProviderId] = useState('p1');
      return (
        <ProviderModelPicker
          providerId={providerId}
          modelId=""
          onProviderChange={setProviderId}
          onModelChange={() => {}}
        />
      );
    }
    render(<Harness />);
    // p1 空态 → 点击拉取（fetch 挂起）
    fireEvent.click(await screen.findByRole('button', { name: /拉取模型列表/ }));
    // 切到 p2，其模型列表加载完成
    fireEvent.change(screen.getByLabelText('模型供应商*'), { target: { value: 'p2' } });
    await screen.findByRole('option', { name: 'p2m' });
    // 放行 p1 的 fetch：结果必须被丢弃——p1-new 不得出现在 p2 的下拉
    releaseFetch();
    await waitFor(() => {
      expect(addModel).toHaveBeenCalledWith('p1', 'p1-new', {
        id: 'p1-new',
        kind: 'chat',
        vision: false,
      });
    });
    expect(screen.queryByRole('option', { name: 'p1-new' })).not.toBeInTheDocument();
  });
});

describe('ProviderModelPicker — 缓存', () => {
  it('同 providerId 二次加载走缓存（listModels 只调一次）', async () => {
    listModels.mockResolvedValue([pm('p1', 'm-on', true)]);
    // 受控有状态 Harness：切换 p1 → p2 → p1
    function Harness() {
      const [providerId, setProviderId] = useState('p1');
      return (
        <ProviderModelPicker
          providerId={providerId}
          modelId=""
          onProviderChange={setProviderId}
          onModelChange={() => {}}
        />
      );
    }
    render(<Harness />);
    await screen.findByRole('option', { name: 'm-on' });
    fireEvent.change(screen.getByLabelText('模型供应商*'), { target: { value: 'p2' } });
    await waitFor(() => {
      expect(listModels).toHaveBeenCalledWith('p2');
    });
    fireEvent.change(screen.getByLabelText('模型供应商*'), { target: { value: 'p1' } });
    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'm-on' })).toBeInTheDocument();
    });
    // p1 只在首次挂载调过一次
    expect(listModels.mock.calls.filter((c) => c[0] === 'p1')).toHaveLength(1);
  });
});

describe('ProviderModelPicker — 空供应商指引（D5，预览 S3 after）', () => {
  it('providers 为空 → 双下拉禁用（供应商显示「暂无供应商」）+ warning 提示块 + 去设置链接', () => {
    useProviderStore.setState({ providers: [], loading: false });
    renderPicker();
    const providerSelect = screen.getByLabelText('模型供应商*') as HTMLSelectElement;
    const modelSelect = screen.getByLabelText('模型名') as HTMLSelectElement;
    expect(providerSelect).toBeDisabled();
    expect(modelSelect).toBeDisabled();
    expect(providerSelect.options[0]!.textContent).toBe('暂无供应商');
    expect(screen.getByTestId('provider-empty-guide')).toBeInTheDocument();
    expect(
      screen.getByText('暂无模型供应商。请先到 设置 → 模型服务 创建（如 GLM / DeepSeek / OpenAI）。'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '去设置创建供应商 →' })).toBeInTheDocument();
  });

  it('点击「去设置创建供应商」→ 先内联确认（D1：切视图会卸载宿主弹窗丢已填表单）；「仍要前往」才切设置视图', () => {
    useUiStore.setState({ activeView: 'agents' });
    useSettingsStore.setState({ activeCategory: 'memory' });
    useProviderStore.setState({ providers: [], loading: false });
    renderPicker();
    fireEvent.click(screen.getByRole('button', { name: '去设置创建供应商 →' }));
    expect(useUiStore.getState().activeView).toBe('agents');
    expect(screen.getByText(/已填内容不会保存/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '仍要前往' }));
    expect(useUiStore.getState().activeView).toBe('settings');
    expect(useSettingsStore.getState().activeCategory).toBe('model_provider');
  });

  it('确认条「取消」→ 不切视图且确认条收回，可重新发起（D1）', () => {
    useProviderStore.setState({ providers: [], loading: false });
    useUiStore.setState({ activeView: 'agents' });
    renderPicker();
    fireEvent.click(screen.getByRole('button', { name: '去设置创建供应商 →' }));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(useUiStore.getState().activeView).toBe('agents');
    expect(screen.queryByText(/已填内容不会保存/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '去设置创建供应商 →' }));
    expect(screen.getByText(/已填内容不会保存/)).toBeInTheDocument();
  });

  it('providers 非空 → 不渲染指引块（回归：正常路径不受影响）', () => {
    renderPicker();
    expect(screen.queryByTestId('provider-empty-guide')).not.toBeInTheDocument();
    expect(screen.getByLabelText('模型供应商*')).toBeEnabled();
  });
});

describe('ProviderModelPicker — onModelInfo（v31 契约：驱动 ThinkingOverrideControl）', () => {
  it('列表加载/选模型时回传选中模型行（含 reasoning）；未选回传 null', async () => {
    const onModelInfo = vi.fn();
    const effort = { kind: 'effort' as const, values: ['low', 'high'], default: 'high' };
    listModels.mockResolvedValue([{ ...pm('p1', 'm-on', true), reasoning: effort }]);
    function Harness() {
      const [modelId, setModelId] = useState('');
      return (
        <ProviderModelPicker
          providerId="p1"
          modelId={modelId}
          onProviderChange={() => {}}
          onModelChange={setModelId}
          onModelInfo={onModelInfo}
        />
      );
    }
    render(<Harness />);
    // 列表到达但未选模型 → null
    await screen.findByRole('option', { name: 'm-on' });
    expect(onModelInfo).toHaveBeenLastCalledWith(null);
    // 选中模型 → 回传完整模型行（含 reasoning 能力）
    fireEvent.change(screen.getByLabelText('模型名'), { target: { value: 'm-on' } });
    expect(onModelInfo).toHaveBeenLastCalledWith(
      expect.objectContaining({ modelId: 'm-on', enabled: true, reasoning: effort }),
    );
  });

  it('选中模型 disabled → 回传 null（enabled 才回传，非仅显示过滤）', async () => {
    const onModelInfo = vi.fn();
    listModels.mockResolvedValue([pm('p1', 'm-disabled', false)]);
    function Harness() {
      return (
        <ProviderModelPicker
          providerId="p1"
          modelId="m-disabled"
          onProviderChange={() => {}}
          onModelChange={() => {}}
          onModelInfo={onModelInfo}
        />
      );
    }
    render(<Harness />);
    await screen.findByText('该供应商暂无模型');
    expect(onModelInfo).toHaveBeenLastCalledWith(null);
  });
});

describe('ProviderModelPicker — 用途过滤（kind 能力位，spec 2026-12-01 §7.2）', () => {
  it('下拉只列 chat：embedding / rerank 不作为候选', async () => {
    listModels.mockResolvedValue([
      pm('p1', 'glm-5.3', true),
      pm('p1', 'embedding-3', true, 'embedding'),
      pm('p1', 'gte-rerank-v2', true, 'rerank'),
    ]);
    renderPicker({ providerId: 'p1' });
    const select = (await screen.findByLabelText('模型名')) as HTMLSelectElement;
    await waitFor(() => {
      expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'glm-5.3']);
    });
  });

  it('存量绑定非 chat（脏配置）→ 不作为 option、下拉显示空 + 警示；不代发清空', async () => {
    listModels.mockResolvedValue([
      pm('p1', 'embedding-3', true, 'embedding'),
      pm('p1', 'glm-5.3', true),
    ]);
    const { onModelChange } = renderPicker({ providerId: 'p1', modelId: 'embedding-3' });
    const select = (await screen.findByLabelText('模型名')) as HTMLSelectElement;
    await screen.findByRole('option', { name: 'glm-5.3' });
    // 选项纯净：脏配置值不作为 option 出现（防误选回脏值）
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'glm-5.3']);
    // 下拉显示为空（占位「请选择模型...」）
    expect(select.value).toBe('');
    expect(screen.getByText('当前绑定的模型不适用于对话，请重新选择')).toBeInTheDocument();
    // 不静默清空绑定值：父组件持有 modelId，选择器自身不得代发清空
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it('绑定的是 chat 模型 → 正常选中、无警示（回归）', async () => {
    listModels.mockResolvedValue([pm('p1', 'glm-5.3', true)]);
    renderPicker({ providerId: 'p1', modelId: 'glm-5.3' });
    const select = (await screen.findByLabelText('模型名')) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('glm-5.3'));
    expect(screen.queryByText('当前绑定的模型不适用于对话，请重新选择')).not.toBeInTheDocument();
  });

  it('供应商只有非 chat 模型 → 占位提示「暂无对话模型」，不误报脏配置警示', async () => {
    listModels.mockResolvedValue([pm('p1', 'embedding-3', true, 'embedding')]);
    renderPicker({ providerId: 'p1' });
    await waitFor(() => {
      expect(screen.getByText('该供应商暂无对话模型')).toBeInTheDocument();
    });
    expect(screen.queryByText('当前绑定的模型不适用于对话，请重新选择')).not.toBeInTheDocument();
    // 无对话模型仍给拉取出路（供应商可能只启用了 embedding / rerank）
    expect(screen.getByRole('button', { name: /拉取模型列表/ })).toBeInTheDocument();
  });
});
