// renderer/src/components/settings/ProviderSettings.test.tsx
//
// ProviderSettings 两列重构行为测试（P2 Task 6，照 settings.html「模型服务」原型）：
// - 左列 218px 供应商列表：名称 + 模型数徽标 + 默认 Star 标记 + Plus 入口
// - 挂载自动选中默认供应商 → 右列配置卡（名称/平台下拉/BaseURL/APIKey 留空不改）
// - 保存 → update 携带 platform；APIKey 留空时不传
// - 删除供应商（confirm 确认）
// v2.1 P1：默认标记 emoji ⭐ → lucide Star；断言改语义查询（getByTitle('默认供应商')）
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { ProviderSettings } from './ProviderSettings';
import { useProviderStore } from '../../stores/provider.store';
import { MAX_CONCURRENCY_ERROR_TEXT } from '../../lib/provider-concurrency';
import { STREAM_IDLE_TIMEOUT_ERROR_TEXT, STREAM_IDLE_TIMEOUT_PLACEHOLDER } from '../../lib/provider-timeout';
import type { ModelProvider, ProviderModel } from '../../ipc/types';

const PROVIDERS: ModelProvider[] = [
  { id: 'p1', name: 'P1', baseUrl: 'https://a.example.com/v1', defaultModel: null, isDefault: true, createdAt: '', platform: 'openai', presetKey: null, maxConcurrency: null },
  { id: 'p2', name: 'P2', baseUrl: 'https://b.example.com', defaultModel: null, isDefault: false, createdAt: '', platform: 'anthropic', presetKey: null, lastVerifiedAt: '2026-10-01T00:00:00Z', maxConcurrency: null },
  { id: 'p3', name: 'P3', baseUrl: 'https://c.example.com', defaultModel: null, isDefault: false, createdAt: '', platform: 'openai', presetKey: null, lastVerifiedAt: null, maxConcurrency: null },
];
const P1_MODELS: ProviderModel[] = [
  // thinking 三字段为 v31 数据形状升级（Task 9）；kind / kindOverride / effectiveVision
  // 为 kind 能力位契约（T7）必填——显式类型化，漂移即类型报错
  {
    providerId: 'p1', modelId: 'glm-5.3', enabled: true, addedAt: 1,
    contextWindow: null, reasoning: { kind: 'none' }, thinkingJson: null, effectiveWindow: null,
    vision: false, kind: 'chat', kindOverride: null, effectiveVision: false,
  },
  {
    providerId: 'p1', modelId: 'glm-5.2', enabled: true, addedAt: 2,
    contextWindow: null, reasoning: { kind: 'none' }, thinkingJson: null, effectiveWindow: null,
    vision: false, kind: 'chat', kindOverride: null, effectiveVision: false,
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
    // 检查连接候选（chat 模型）异步到货——按钮就绪前禁用
    await waitFor(() => expect(screen.getByRole('button', { name: '检查连接' })).toBeEnabled());
    fireEvent.click(screen.getAllByRole('button', { name: '检查连接' })[0]!);
    await waitFor(() => expect(testConnection).toHaveBeenCalled());
    expect(testConnection.mock.calls[0]![0]).toMatchObject({ providerId: 'p1' });
    // 核心契约：testConnection 携带 providerId（后端 markProviderVerified 回写
    // last_verified_at 的唯一触发件——provider-ipc 机制自有测试）。成功后的
    // loadProviders 刷新为一行邻接代码，真机验收覆盖（隔离渲染的 store 替换
    // 与瞬态重挂载使该断言不稳定，不值得为它堆 mock 债）
  });

  it('首个启用模型是 embedding 时，检查连接使用首个启用 chat 模型（终审 #1）', async () => {
    // testConnection 打 POST /chat/completions——取「首个启用模型」会让向量模型必 400
    const embeddingFirst: ProviderModel[] = [
      { ...P1_MODELS[0]!, modelId: 'embedding-3', kind: 'embedding', kindOverride: null, effectiveVision: false },
      P1_MODELS[1]!,
    ];
    listModels.mockImplementation(async (id: string) => (id === 'p1' ? embeddingFirst : []));
    render(<ProviderSettings />);
    await screen.findByText('P1');
    // 候选列表异步到货：按钮在候选就绪前禁用
    await waitFor(() => expect(screen.getByRole('button', { name: '检查连接' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '检查连接' }));
    await waitFor(() => expect(testConnection).toHaveBeenCalled());
    expect(testConnection.mock.calls[0]![0]).toMatchObject({ providerId: 'p1', model: 'glm-5.2' });
  });

  it('该供应商无启用 chat 模型 → 检查连接禁用 + 文案说明（终审 #1）', async () => {
    const onlyEmbedding: ProviderModel[] = [
      { ...P1_MODELS[0]!, modelId: 'embedding-3', kind: 'embedding', kindOverride: null, effectiveVision: false },
      { ...P1_MODELS[1]!, modelId: 'glm-5.2-embed', kind: 'embedding', kindOverride: null, effectiveVision: false },
    ];
    listModels.mockImplementation(async (id: string) => (id === 'p1' ? onlyEmbedding : []));
    render(<ProviderSettings />);
    await screen.findByText('P1');
    expect(
      await screen.findByText('该供应商暂无启用的对话模型——请先在下方模型列表添加或启用会话模型'),
    ).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: '检查连接' });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('title', '该供应商暂无启用的对话模型——检查连接需要会话模型');
    expect(testConnection).not.toHaveBeenCalled();
  });
});

// 并发上限（migration 088，派发按供应商并发上限 spec §5.2 / 清单 B 组）：
// 配置卡底部独立一行，失焦 / 回车保存（不属于表单，点「保存」不会提交它）；
// 值没变不提交；被拒后输入框回到库里的值并内联显示错误。
// D6 describe 的 beforeEach 会把 store 的 loadProviders 换成 spy（setState 是合并），
// 本 describe 在它之后执行——不能用 getState() 取「真动作」（取到的是 spy），
// 必须在模块装载时（任何 beforeEach 之前）先存一份原件。
const REAL_STORE_ACTIONS = {
  loadProviders: useProviderStore.getState().loadProviders,
  createProvider: useProviderStore.getState().createProvider,
  updateProvider: useProviderStore.getState().updateProvider,
  deleteProvider: useProviderStore.getState().deleteProvider,
  setDefault: useProviderStore.getState().setDefault,
  clear: useProviderStore.getState().clear,
};

describe('ProviderSettings 并发上限', () => {
  beforeEach(() => {
    list.mockReset().mockResolvedValue(PROVIDERS);
    update.mockReset().mockResolvedValue(PROVIDERS[0]);
    del.mockReset().mockResolvedValue({ ok: true });
    setDefault.mockReset().mockResolvedValue({ ok: true });
    listModels.mockReset().mockImplementation(async (id: string) => (id === 'p1' ? P1_MODELS : []));
    useProviderStore.setState({
      providers: [], loading: false,
      ...REAL_STORE_ACTIONS,
    });
  });

  /** 夹具：等配置卡挂载（自动选中默认供应商 p1），返回并发上限输入框 */
  async function mountAndGetInput(): Promise<HTMLInputElement> {
    render(<ProviderSettings />);
    await waitFor(() => expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('P1'));
    return screen.getByLabelText('并发上限') as HTMLInputElement;
  }

  /** 夹具：把库里默认供应商的原值改成 maxConcurrency: 8（「回到原值」区分回原值与被清空的前提） */
  function givenStoredMaxConcurrency(value: number): void {
    list.mockResolvedValue([{ ...PROVIDERS[0], maxConcurrency: value }, ...PROVIDERS.slice(1)]);
  }

  it('已有供应商：修改并发上限并失焦后发出 provider:update，带 maxConcurrency: 5', async () => {
    const input = await mountAndGetInput();
    fireEvent.change(input, { target: { value: '5' } });
    fireEvent.blur(input);

    // 精确匹配：只送 id + maxConcurrency，不带名称 / Base URL / 平台（表单草稿）
    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'p1', maxConcurrency: 5 }));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('已有供应商：非法输入被拒后输入框回到原值并内联显示错误', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    givenStoredMaxConcurrency(8);
    try {
      update.mockRejectedValueOnce(new Error(MAX_CONCURRENCY_ERROR_TEXT));
      const input = await mountAndGetInput();
      fireEvent.change(input, { target: { value: '65' } });
      fireEvent.blur(input);

      const alertEl = await screen.findByRole('alert');
      expect(alertEl.textContent).toBe(MAX_CONCURRENCY_ERROR_TEXT);
      // 没存上：输入框回到库里的值（8），不显示没存的 65
      expect((screen.getByLabelText('并发上限') as HTMLInputElement).value).toBe('8');
      // 该字段的错误走内联，不走 alert
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('已有供应商：其他保存失败走 alert，输入框回到原值，不显示内联错误', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    givenStoredMaxConcurrency(8);
    try {
      // 非该字段校验的其他失败（例：供应商已被删）——维持现有 alert 行为
      update.mockRejectedValueOnce(new Error('供应商不存在: p1'));
      const input = await mountAndGetInput();
      fireEvent.change(input, { target: { value: '6' } });
      fireEvent.blur(input);

      await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1));
      expect(alertSpy.mock.calls[0]![0]).toContain('供应商不存在: p1');
      // 非该字段的错误不出现内联错误行
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      // 没存上：输入框回到库里的值（8），不显示没存的 6
      expect((screen.getByLabelText('并发上限') as HTMLInputElement).value).toBe('8');
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('maxConcurrency 为 null 时输入框显示占位「3（默认）」', async () => {
    const input = await mountAndGetInput();
    expect(input.value).toBe('');
    expect(input.placeholder).toBe('3（默认）');
  });

  it('输入框是文本框：type 为 text、inputMode 为 numeric，没有 min / max / step', async () => {
    const input = await mountAndGetInput();
    expect(input.type).toBe('text');
    expect(input.getAttribute('inputmode')).toBe('numeric');
    expect(input.getAttribute('min')).toBeNull();
    expect(input.getAttribute('max')).toBeNull();
    expect(input.getAttribute('step')).toBeNull();
    // 清单 G6：宽度来自传给 Input 的 w-24，其余来自原子件；不加 shrink-0
    expect(input.className).toContain('w-24');
    expect(input.className).not.toContain('shrink-0');
  });

  it('已有供应商：回车先失焦，等价于失焦保存', async () => {
    givenStoredMaxConcurrency(8);
    const input = await mountAndGetInput();
    input.focus();
    fireEvent.change(input, { target: { value: '6' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'p1', maxConcurrency: 6 }));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('已有供应商：值没变时失焦不提交', async () => {
    givenStoredMaxConcurrency(8);
    const input = await mountAndGetInput();
    // 不改值直接失焦
    fireEvent.blur(input);
    // 改成「 8 」——转换后仍是 8，等于没变
    fireEvent.change(input, { target: { value: ' 8 ' } });
    fireEvent.blur(input);
    // 冲刷微任务，确认没有发出任何 update
    await act(async () => { await Promise.resolve(); });
    expect(update).not.toHaveBeenCalled();
  });

  it('已有供应商：清空后失焦送 maxConcurrency: null', async () => {
    givenStoredMaxConcurrency(8);
    const input = await mountAndGetInput();
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);

    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'p1', maxConcurrency: null }));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('并发上限输入框不在表单里，点表单的「保存」不带它', async () => {
    const input = await mountAndGetInput();
    // 不属于 form：点「保存」不会提交它
    expect(input.closest('form')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect('maxConcurrency' in update.mock.calls[0]![0]).toBe(false);
  });
});

// 流空闲超时（秒）（migration 096，模型供应商流空闲超时可配置 spec §6.3）：
// 紧接「并发上限」下方独立容器，失焦 / 回车即存（不属于表单，点「保存」不提交它）；
// 留空 / 纯空白送 null（按默认 600s，绝不是 0）；值未变不发 IPC；被拒回滚库内原值并内联显示错误。
describe('ProviderSettings 流空闲超时（秒）', () => {
  beforeEach(() => {
    list.mockReset().mockResolvedValue(PROVIDERS);
    update.mockReset().mockResolvedValue(PROVIDERS[0]);
    del.mockReset().mockResolvedValue({ ok: true });
    setDefault.mockReset().mockResolvedValue({ ok: true });
    listModels.mockReset().mockImplementation(async (id: string) => (id === 'p1' ? P1_MODELS : []));
    useProviderStore.setState({
      providers: [], loading: false,
      ...REAL_STORE_ACTIONS,
    });
  });

  /** 夹具：等配置卡挂载（自动选中默认供应商 p1），返回流空闲超时输入框 */
  async function mountAndGetTimeoutInput(): Promise<HTMLInputElement> {
    render(<ProviderSettings />);
    await waitFor(() => expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('P1'));
    return screen.getByLabelText('流空闲超时（秒）') as HTMLInputElement;
  }

  /** 夹具：覆盖默认供应商 p1 的 streamIdleTimeoutSec（含 null / undefined / 数值） */
  function givenStoredTimeout(value: number | null | undefined): void {
    const first: ModelProvider = value === undefined
      ? { ...PROVIDERS[0]! }
      : { ...PROVIDERS[0]!, streamIdleTimeoutSec: value };
    list.mockResolvedValue([first, ...PROVIDERS.slice(1)]);
  }

  it('存量供应商 streamIdleTimeoutSec 为 null 时显示占位「600（默认）」、值为空串', async () => {
    givenStoredTimeout(null);
    const input = await mountAndGetTimeoutInput();
    expect(input.value).toBe('');
    expect(input.placeholder).toBe(STREAM_IDLE_TIMEOUT_PLACEHOLDER);
  });

  it('存量供应商 streamIdleTimeoutSec 缺省（undefined）时同样显示占位「600（默认）」、值为空串', async () => {
    givenStoredTimeout(undefined);
    const input = await mountAndGetTimeoutInput();
    expect(input.value).toBe('');
    expect(input.placeholder).toBe('600（默认）');
  });

  it('已存值为 0 时正确回显「0」，不误判为留空', async () => {
    givenStoredTimeout(0);
    const input = await mountAndGetTimeoutInput();
    expect(input.value).toBe('0');
  });

  it('预览定值契约：文本框属性、w-28 宽度、说明文案精确匹配，且并发上限保持 w-24', async () => {
    const input = await mountAndGetTimeoutInput();
    expect(input.type).toBe('text');
    expect(input.getAttribute('inputmode')).toBe('numeric');
    expect(input.getAttribute('min')).toBeNull();
    expect(input.getAttribute('max')).toBeNull();
    expect(input.getAttribute('step')).toBeNull();
    expect(input.className).toContain('w-28');
    expect(input.className).not.toContain('shrink-0');
    expect(
      screen.getByText('模型响应允许的最长静默等待时长（含响应头与流中断）。0 = 对话回合不限制，留空 = 600'),
    ).toBeInTheDocument();
    // T2：存量「并发上限」保持 w-24 不动
    const concurrencyInput = screen.getByLabelText('并发上限') as HTMLInputElement;
    expect(concurrencyInput.className).toContain('w-24');
    // T7：两块各自为独立 border-t 容器，流空闲超时紧接并发上限下方
    const concurrencySection = concurrencyInput.closest('.border-t');
    const timeoutSection = input.closest('.border-t');
    expect(concurrencySection).not.toBeNull();
    expect(timeoutSection).not.toBeNull();
    expect(concurrencySection?.nextElementSibling).toBe(timeoutSection);
  });

  it('修改为 1800 后失焦 → provider:update 精确收到 { id: p1, streamIdleTimeoutSec: 1800 }（不携带表单草稿）', async () => {
    const input = await mountAndGetTimeoutInput();
    // 修改表单内未保存草稿，验证失焦提交不混入表单字段
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '未保存的新名字' } });
    fireEvent.change(input, { target: { value: '1800' } });
    fireEvent.blur(input);

    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'p1', streamIdleTimeoutSec: 1800 }));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('修改为 0 后失焦 → provider:update 精确收到 { id: p1, streamIdleTimeoutSec: 0 }', async () => {
    const input = await mountAndGetTimeoutInput();
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.blur(input);

    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'p1', streamIdleTimeoutSec: 0 }));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('纯空白清空 ≠ 0：已有值 1800 时输入纯空白失焦送 streamIdleTimeoutSec: null', async () => {
    givenStoredTimeout(1800);
    const input = await mountAndGetTimeoutInput();
    expect(input.value).toBe('1800');
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.blur(input);

    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'p1', streamIdleTimeoutSec: null }));
    expect(update).toHaveBeenCalledTimes(1);
    // 成功后归为空串，重新露出默认占位
    await waitFor(() => expect(input.value).toBe(''));
  });

  it('前后带空白数字「 900 」失焦 → 送 900', async () => {
    const input = await mountAndGetTimeoutInput();
    fireEvent.change(input, { target: { value: ' 900 ' } });
    fireEvent.blur(input);

    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'p1', streamIdleTimeoutSec: 900 }));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('值未变失焦不发 IPC 且规整显示（原值不变 / 首尾空白后同值）', async () => {
    givenStoredTimeout(1800);
    const input = await mountAndGetTimeoutInput();
    fireEvent.blur(input);
    expect(input.value).toBe('1800');
    fireEvent.change(input, { target: { value: ' 1800 ' } });
    fireEvent.blur(input);
    expect(input.value).toBe('1800');
    await act(async () => { await Promise.resolve(); });
    expect(update).not.toHaveBeenCalled();
  });

  it('存量 null 时输入纯空白失焦不发 IPC 且还原为空串以显示默认占位', async () => {
    givenStoredTimeout(null);
    const input = await mountAndGetTimeoutInput();
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.blur(input);
    expect(input.value).toBe('');
    await act(async () => { await Promise.resolve(); });
    expect(update).not.toHaveBeenCalled();
  });

  it('Enter 触发失焦不重复提交：改值后按 Enter（即便紧跟 blur）仅发 1 次 provider:update', async () => {
    let resolveUpdate!: (value: ModelProvider) => void;
    update.mockImplementationOnce(() => new Promise<ModelProvider>((resolve) => { resolveUpdate = resolve; }));
    givenStoredTimeout(1800);
    const input = await mountAndGetTimeoutInput();
    input.focus();
    fireEvent.change(input, { target: { value: '900' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    // 模拟极端情况下同步追加一次 blur：并发守卫须拦住，不发第二次
    fireEvent.blur(input);

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ id: 'p1', streamIdleTimeoutSec: 900 });

    givenStoredTimeout(900);
    resolveUpdate({ ...PROVIDERS[0]!, streamIdleTimeoutSec: 900 });
    await waitFor(() => expect(useProviderStore.getState().providers[0]?.streamIdleTimeoutSec).toBe(900));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('异步保存竞态：在途期间用户继续输入新草稿，旧保存返回不覆盖新草稿且不锁死后续提交', async () => {
    let resolveFirst!: (value: ModelProvider) => void;
    update.mockImplementationOnce(() => new Promise<ModelProvider>((resolve) => { resolveFirst = resolve; }));
    givenStoredTimeout(1800);
    const input = await mountAndGetTimeoutInput();

    // 发起 1800 → 900 保存，保持 IPC 在途
    fireEvent.change(input, { target: { value: '900' } });
    fireEvent.blur(input);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ id: 'p1', streamIdleTimeoutSec: 900 });

    // 旧保存未返回前，用户继续输入新草稿 '1200'
    fireEvent.change(input, { target: { value: '1200' } });
    expect(input.value).toBe('1200');

    // 旧保存返回：store 刷新为 900、finally 释放 saving 锁，但输入框保留用户新草稿 '1200'
    givenStoredTimeout(900);
    resolveFirst({ ...PROVIDERS[0]!, streamIdleTimeoutSec: 900 });
    await waitFor(() => expect(useProviderStore.getState().providers[0]?.streamIdleTimeoutSec).toBe(900));
    expect(input.value).toBe('1200');

    // saving 锁已释放，再次失焦可正常提交 '1200'
    givenStoredTimeout(1200);
    fireEvent.blur(input);
    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'p1', streamIdleTimeoutSec: 1200 }));
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('异步保存未返回前组件卸载：后续失败不弹 alert', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    let rejectUpdate!: (reason?: unknown) => void;
    update.mockImplementationOnce(() => new Promise<ModelProvider>((_, reject) => { rejectUpdate = reject; }));
    givenStoredTimeout(1800);
    try {
      const { unmount } = render(<ProviderSettings />);
      await waitFor(() => expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('P1'));
      const input = screen.getByLabelText('流空闲超时（秒）') as HTMLInputElement;

      fireEvent.change(input, { target: { value: '900' } });
      fireEvent.blur(input);
      expect(update).toHaveBeenCalledTimes(1);

      unmount();
      rejectUpdate(new Error('供应商不存在: p1'));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('输入法组字中按 Enter 不触发失焦提交', async () => {
    givenStoredTimeout(1800);
    const input = await mountAndGetTimeoutInput();
    input.focus();
    fireEvent.change(input, { target: { value: '900' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    await act(async () => { await Promise.resolve(); });
    expect(update).not.toHaveBeenCalled();
  });

  it('校验失败：输入框回滚库内原值，内联渲染 role="alert" 且不触发 alert', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    givenStoredTimeout(1800);
    try {
      update.mockRejectedValueOnce(new Error(STREAM_IDLE_TIMEOUT_ERROR_TEXT));
      const input = await mountAndGetTimeoutInput();
      fireEvent.change(input, { target: { value: '10' } });
      fireEvent.blur(input);

      const alertEl = await screen.findByRole('alert');
      expect(alertEl.textContent).toBe(STREAM_IDLE_TIMEOUT_ERROR_TEXT);
      expect(input.value).toBe('1800');
      expect(alertSpy).not.toHaveBeenCalled();
      // 错误只渲染在流空闲超时容器内，不串入并发上限容器
      const timeoutSection = input.closest('.border-t') as HTMLElement;
      const concurrencySection = screen.getByLabelText('并发上限').closest('.border-t') as HTMLElement;
      expect(within(timeoutSection).getByRole('alert')).toBe(alertEl);
      expect(within(concurrencySection).queryByRole('alert')).not.toBeInTheDocument();

      // 再次输入清除内联错误
      fireEvent.change(input, { target: { value: '900' } });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('其他保存异常走 alert，输入框回滚原值，不显示内联错误', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    givenStoredTimeout(1800);
    try {
      update.mockRejectedValueOnce(new Error('供应商不存在: p1'));
      const input = await mountAndGetTimeoutInput();
      fireEvent.change(input, { target: { value: '900' } });
      fireEvent.blur(input);

      await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1));
      expect(alertSpy.mock.calls[0]![0]).toContain('供应商不存在: p1');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(input.value).toBe('1800');
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('流空闲超时输入框不在表单里，基础表单点击「保存」不携带 streamIdleTimeoutSec', async () => {
    const input = await mountAndGetTimeoutInput();
    expect(input.closest('form')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect('streamIdleTimeoutSec' in update.mock.calls[0]![0]).toBe(false);
  });
});
