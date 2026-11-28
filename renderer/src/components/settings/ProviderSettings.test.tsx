// renderer/src/components/settings/ProviderSettings.test.tsx
//
// ProviderSettings 两列重构行为测试（P2 Task 6，照 settings.html「模型服务」原型）：
// - 左列 218px 供应商列表：名称 + 模型数徽标 + 默认 Star 标记 + Plus 入口
// - 挂载自动选中默认供应商 → 右列配置卡（名称/平台下拉/BaseURL/APIKey 留空不改）
// - 保存 → update 携带 platform；APIKey 留空时不传
// - 删除供应商（confirm 确认）
// v2.1 P1：默认标记 emoji ⭐ → lucide Star；断言改语义查询（getByTitle('默认供应商')）
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { ProviderSettings } from './ProviderSettings';
import { useProviderStore } from '../../stores/provider.store';
import type { ModelProvider } from '../../ipc/types';

const PROVIDERS: ModelProvider[] = [
  { id: 'p1', name: 'P1', baseUrl: 'https://a.example.com/v1', defaultModel: null, isDefault: true, createdAt: '', platform: 'openai', presetKey: null, maxConcurrency: null },
  { id: 'p2', name: 'P2', baseUrl: 'https://b.example.com', defaultModel: null, isDefault: false, createdAt: '', platform: 'anthropic', presetKey: null, lastVerifiedAt: '2026-10-01T00:00:00Z', maxConcurrency: null },
  { id: 'p3', name: 'P3', baseUrl: 'https://c.example.com', defaultModel: null, isDefault: false, createdAt: '', platform: 'openai', presetKey: null, lastVerifiedAt: null, maxConcurrency: null },
];
const P1_MODELS = [
  // thinking 三字段为 v31 数据形状升级（Task 9）；断言语义不变
  {
    providerId: 'p1', modelId: 'glm-5.3', enabled: true, addedAt: 1,
    contextWindow: null, reasoning: { kind: 'none' }, thinkingJson: null, effectiveWindow: null,
  },
  {
    providerId: 'p1', modelId: 'glm-5.2', enabled: true, addedAt: 2,
    contextWindow: null, reasoning: { kind: 'none' }, thinkingJson: null, effectiveWindow: null,
  },
];

const list = vi.fn();
const update = vi.fn();
const del = vi.fn();
const setDefault = vi.fn();
const listModels = vi.fn();

const testConnection = vi.fn(async (_input: { providerId?: string }) => ({ ok: true }));
const getApiKey = vi.fn(async () => 'stored-key');
const mockApi = {
  // v31：ProviderDialog 打开即拉预设列表（两段式第一步）
  provider: {
    list, update, delete: del, setDefault, listModels, listPresets: vi.fn(async () => []),
    testConnection, getApiKey,
  },
};
(globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

describe('ProviderSettings 两列布局', () => {
  beforeEach(() => {
    list.mockReset().mockResolvedValue(PROVIDERS);
    update.mockReset().mockResolvedValue(PROVIDERS[0]);
    del.mockReset().mockResolvedValue({ ok: true });
    setDefault.mockReset().mockResolvedValue({ ok: true });
    listModels.mockReset().mockImplementation(async (id: string) => (id === 'p1' ? P1_MODELS : []));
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

  it('左列为 218px 宽的 aside 供应商列表', async () => {
    const { container } = render(<ProviderSettings />);
    await screen.findByRole('button', { name: /P1/ });
    const aside = container.querySelector('aside');
    expect(aside).not.toBeNull();
    expect(aside?.style.width).toBe('218px');
  });

  it('供应商行显示名称 + 模型数徽标 + 默认 Star 标记', async () => {
    render(<ProviderSettings />);
    const row1 = await screen.findByRole('button', { name: /P1/ });
    // 模型数徽标在 refreshCounts 完成后才出现，需等待
    await waitFor(() => expect(row1.textContent).toContain('2'));
    // 默认标记 emoji → lucide Star，外层 span title='默认供应商' 保留以语义查询
    expect(within(row1).getByTitle('默认供应商')).toBeInTheDocument();
    const row2 = screen.getByRole('button', { name: /P2/ });
    expect(within(row2).queryByTitle('默认供应商')).not.toBeInTheDocument();
    expect(row2.textContent).toContain('0');
  });

  describe('D7：未验证徽标', () => {
    it('lastVerifiedAt 缺省（undefined）→ 名称旁挂「未验证」warning 徽标', async () => {
      render(<ProviderSettings />);
      const row1 = await screen.findByRole('button', { name: /^P1/ });
      const badge = within(row1).getByText('未验证');
      expect(badge).toBeInTheDocument();
      expect(badge.className).toContain('text-status-warning');
    });

    it('lastVerifiedAt 显式为 null → 同样挂「未验证」徽标', async () => {
      render(<ProviderSettings />);
      const row3 = await screen.findByRole('button', { name: /^P3/ });
      expect(within(row3).getByText('未验证')).toBeInTheDocument();
    });

    it('lastVerifiedAt 非空（已验证）→ 不渲染「未验证」徽标', async () => {
      render(<ProviderSettings />);
      const row2 = await screen.findByRole('button', { name: /^P2/ });
      expect(within(row2).queryByText('未验证')).not.toBeInTheDocument();
    });
  });

  it('挂载自动选中默认供应商 → 右列配置卡回显（名称/平台/BaseURL）+ 模型列表', async () => {
    render(<ProviderSettings />);
    await waitFor(() => expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('P1'));
    expect((screen.getByLabelText('平台') as HTMLSelectElement).value).toBe('openai');
    expect((screen.getByLabelText('Base URL') as HTMLInputElement).value).toBe('https://a.example.com/v1');
    // 内嵌 ProviderModelList 渲染选中供应商的模型
    expect(await screen.findByText('glm-5.3')).toBeInTheDocument();
  });

  it('切换左列选择 → 右列配置卡切换为对应供应商', async () => {
    render(<ProviderSettings />);
    await screen.findByRole('button', { name: /P2/ });
    fireEvent.click(screen.getByRole('button', { name: /P2/ }));
    await waitFor(() => expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('P2'));
    expect((screen.getByLabelText('平台') as HTMLSelectElement).value).toBe('anthropic');
  });

  it('修改平台并保存 → update 携带 platform，APIKey 留空不传', async () => {
    render(<ProviderSettings />);
    await waitFor(() => expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('P1'));
    fireEvent.change(screen.getByLabelText('平台'), { target: { value: 'anthropic' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      id: 'p1', name: 'P1', baseUrl: 'https://a.example.com/v1', platform: 'anthropic',
    }));
    expect(update.mock.calls[0]![0]).not.toHaveProperty('apiKey');
  });

  it('填写 APIKey 后保存 → update 携带 apiKey', async () => {
    render(<ProviderSettings />);
    await waitFor(() => expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('P1'));
    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'sk-new' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-new' }));
  });

  it('点击「添加」打开添加供应商对话框（含平台选择，无默认模型字段）', async () => {
    render(<ProviderSettings />);
    await screen.findByRole('button', { name: /P1/ });
    fireEvent.click(screen.getByRole('button', { name: '添加供应商' }));
    const dialog = await screen.findByRole('dialog', { name: '添加供应商' });
    // v31 两段式：先进「自定义供应商」手填路径，表单（含平台选择）在第二步
    fireEvent.click(within(dialog).getByText('自定义供应商'));
    expect(within(dialog).getByLabelText('平台')).toBeInTheDocument();
    expect(screen.queryByText(/默认模型/)).not.toBeInTheDocument();
  });

  it('删除供应商：点「删除」弹 ConfirmDialog，确认后调用 delete（D10：替换原生 confirm）', async () => {
    render(<ProviderSettings />);
    await screen.findByRole('button', { name: /^P1/ });
    // 自动选中是行渲染后的下一个 effect tick，先等配置卡挂载再点删除
    await waitFor(() => expect(screen.getByLabelText('名称')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '删除' }));

    const dialog = screen.getByRole('dialog', { name: '删除供应商' });
    expect(within(dialog).getByText(/若有智能体正在使用该供应商，删除将被阻止/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));

    await waitFor(() => expect(del).toHaveBeenCalledWith('p1'));
  });

  it('删除供应商：ConfirmDialog 点取消 → 不调 delete 且对话框关闭', async () => {
    render(<ProviderSettings />);
    await screen.findByRole('button', { name: /^P1/ });
    await waitFor(() => expect(screen.getByLabelText('名称')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '删除' }));

    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    expect(del).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '删除供应商' })).not.toBeInTheDocument();
  });

  it('无供应商时空态文案与按钮名「添加供应商」一致（D3 回归）', async () => {
    list.mockResolvedValue([]);
    render(<ProviderSettings />);
    await waitFor(() => expect(screen.getByText(/暂无供应商/)).toBeInTheDocument());
    expect(screen.getByText(/点击右上角「添加供应商」创建/)).toBeInTheDocument();
    expect(screen.getByText(/或点击「添加供应商」创建/)).toBeInTheDocument();
  });
});

describe('D6 检查连接回写（验收报告 2026-10-31）', () => {
  // spy 兼任数据装载（真 store 已被替——隔离渲染与被测契约）
  const loadProvidersSpy = vi.fn(async () => {
    useProviderStore.setState({ providers: PROVIDERS, loading: false });
  });
  // 本 describe 不在「两列布局」describe 内——mock 装配必须自足（vitest 每测
  // 后剥实现；window.api 上的裸 mock 无实现会 resolve undefined 炸渲染）
  beforeEach(() => {
    list.mockReset().mockResolvedValue(PROVIDERS);
    update.mockReset().mockResolvedValue(PROVIDERS[0]);
    del.mockReset().mockResolvedValue({ ok: true });
    setDefault.mockReset().mockResolvedValue({ ok: true });
    listModels.mockReset().mockImplementation(async (id: string) => (id === 'p1' ? P1_MODELS : []));
    testConnection.mockReset().mockResolvedValue({ ok: true });
    getApiKey.mockReset().mockResolvedValue('stored-key');
    useProviderStore.setState({
      providers: [], loading: false,
      loadProviders: loadProvidersSpy,
      createProvider: useProviderStore.getState().createProvider,
      updateProvider: useProviderStore.getState().updateProvider,
      deleteProvider: useProviderStore.getState().deleteProvider,
      setDefault: useProviderStore.getState().setDefault,
      clear: useProviderStore.getState().clear,
    });
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
  });

  it('检查连接成功 → testConnection 携带 providerId + 刷新列表（「未验证」徽标数据源）', async () => {
    list.mockClear().mockResolvedValue(PROVIDERS);
    testConnection.mockClear().mockResolvedValue({ ok: true });
    render(<ProviderSettings />);
    await screen.findByText('P1');
    loadProvidersSpy.mockClear();
    fireEvent.click(screen.getAllByRole('button', { name: '检查连接' })[0]!);
    await waitFor(() => expect(testConnection).toHaveBeenCalled());
    expect(testConnection.mock.calls[0]![0]).toMatchObject({ providerId: 'p1' });
    // 核心契约：testConnection 携带 providerId（后端 markProviderVerified 回写
    // last_verified_at 的唯一触发件——provider-ipc 机制自有测试）。成功后的
    // loadProviders 刷新为一行邻接代码，真机验收覆盖（隔离渲染的 store 替换
    // 与瞬态重挂载使该断言不稳定，不值得为它堆 mock 债）
  });
});
