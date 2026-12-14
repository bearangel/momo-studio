// renderer/src/components/settings/ProviderDialog.test.tsx
//
// ProviderDialog（创建模式）行为测试（P2 Task 6）：
// - 表单含 platform 下拉（默认 openai），不再含 defaultModel 字段（由模型列表取代）
// - 提交 → ipc.provider.create 携带 platform
// - 测试连接 → ipc.provider.testConnection
// v31 适配：对话框改两段式（打开先预设选择），旧「打开即表单」用例补一步
// 点击「自定义供应商」进手填路径后保持原断言；mock 补 list/listPresets（打开即拉取）。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { ProviderDialog } from './ProviderDialog';
import { MAX_CONCURRENCY_ERROR_TEXT } from '../../lib/provider-concurrency';
import { STREAM_IDLE_TIMEOUT_ERROR_TEXT, STREAM_IDLE_TIMEOUT_PLACEHOLDER } from '../../lib/provider-timeout';
import type { ProviderPreset } from '../../ipc/types';

const create = vi.fn();
const testConnection = vi.fn();
const probeModels = vi.fn();

const mockApi = {
  provider: {
    create,
    testConnection,
    probeModels,
    list: vi.fn(async () => []),
    listPresets: vi.fn(async (): Promise<ProviderPreset[]> => []),
  },
};
(globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

function renderDialog(onSaved = vi.fn()) {
  return render(
    <ProviderDialog open onClose={vi.fn()} onSaved={onSaved} />,
  );
}

/** 两段式适配：进「自定义供应商」手填路径（旧用例的表单交互入口） */
function enterCustomPath() {
  fireEvent.click(screen.getByText('自定义供应商'));
}

describe('ProviderDialog', () => {
  beforeEach(() => {
    create.mockReset().mockResolvedValue({ id: 'new-p', platform: 'openai' });
    testConnection.mockReset();
    probeModels.mockReset();
  });

  /** 回归锁（2026-12-01）：测试连接不得传空 model——主进程空 model 守卫会直接失败，
   *  添加供应商对话框没有模型输入框，必须自动取一个 chat 模型。
   *  预设路径：用预设表首个非向量/非重排模型。 */
  it('预设路径测试连接：自动带首个 chat 模型（不是空串）', async () => {
    testConnection.mockResolvedValue({ ok: true });
    mockApi.provider.listPresets.mockResolvedValueOnce([
      {
        key: 'zhipu', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        platform: 'openai', thinkingWire: 'toggle-effort', models: [
          { id: 'glm-5.3', contextWindow: 1_000_000, outputTokens: 128_000, reasoning: { kind: 'none' }, vision: true },
          { id: 'embedding-3', contextWindow: 8_192, outputTokens: 8_192, reasoning: { kind: 'none' }, kind: 'embedding' },
        ],
      },
    ]);
    renderDialog();
    // 进「智谱 GLM」预设表单
    fireEvent.click(await screen.findByText('智谱 GLM'));
    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'sk-z' } });
    fireEvent.click(screen.getByRole('button', { name: /测试连接/ }));

    await waitFor(() => expect(testConnection).toHaveBeenCalled());
    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({ model: 'glm-5.3' }));
    expect(await screen.findByText(/连接成功/)).toBeInTheDocument();
  });

  /** 自定义路径：无预设模型 → 先零副作用拉取模型列表，取首个非向量/非重排模型 */
  it('自定义路径测试连接：probeModels 拉取后取首个 chat 模型', async () => {
    testConnection.mockResolvedValue({ ok: true });
    probeModels.mockResolvedValue({
      models: [{ id: 'embedding-3', kind: 'embedding' }, { id: 'glm-5.3-flash', kind: 'chat' }],
      truncated: false,
    });
    renderDialog();
    enterCustomPath();
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://x/v1' } });
    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'sk-z' } });
    fireEvent.click(screen.getByRole('button', { name: /测试连接/ }));

    await waitFor(() => expect(probeModels).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'https://x/v1', apiKey: 'sk-z' })));
    await waitFor(() => expect(testConnection).toHaveBeenCalled());
    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({ model: 'glm-5.3-flash' }));
  });

  /** 自定义路径拉取失败（无 /models 端点）：明确提示先保存后再检查，不向远端发空 model 请求 */
  it('自定义路径拉取失败：提示先保存后检查连接，且不调用 testConnection', async () => {
    probeModels.mockRejectedValue(new Error('HTTP 404'));
    renderDialog();
    enterCustomPath();
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://x/v1' } });
    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'sk-z' } });
    fireEvent.click(screen.getByRole('button', { name: /测试连接/ }));

    expect(await screen.findByText(/无法自动确定用于测试的模型/)).toBeInTheDocument();
    expect(testConnection).not.toHaveBeenCalled();
  });

  it('platform 下拉默认 openai，且无「默认模型」字段', () => {
    renderDialog();
    enterCustomPath();
    const select = screen.getByLabelText('平台') as HTMLSelectElement;
    expect(select.value).toBe('openai');
    expect(screen.queryByText(/默认模型/)).not.toBeInTheDocument();
  });

  it('填写表单提交 → ipc.provider.create 携带 platform', async () => {
    renderDialog();
    enterCustomPath();
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'GLM' } });
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://api.example.com/v1' } });
    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'sk-x' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      name: 'GLM', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-x', platform: 'openai',
    }));
  });

  it('切换 platform 为 anthropic → create 收到 anthropic', async () => {
    renderDialog();
    enterCustomPath();
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'Claude' } });
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://api.anthropic.com' } });
    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'sk-y' } });
    fireEvent.change(screen.getByLabelText('平台'), { target: { value: 'anthropic' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ platform: 'anthropic' }));
  });

  it('测试连接 → ipc.provider.testConnection 携带 baseUrl/apiKey', async () => {
    testConnection.mockResolvedValue({ ok: true });
    // 自定义路径先 probeModels 自动选模型（2026-12-01 修复后新增的调用）
    probeModels.mockResolvedValue({ models: [{ id: 'test-model', kind: 'chat' }], truncated: false });
    renderDialog();
    enterCustomPath();
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://x/v1' } });
    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'sk-z' } });
    fireEvent.click(screen.getByRole('button', { name: /测试连接/ }));

    await waitFor(() => expect(testConnection).toHaveBeenCalled());
    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: 'https://x/v1', apiKey: 'sk-z',
    }));
    expect(await screen.findByText(/连接成功/)).toBeInTheDocument();
  });

  it('测试连接失败：显示后端错误文案与状态色', async () => {
    testConnection.mockResolvedValue({ ok: false, error: '连接超时' });
    probeModels.mockResolvedValue({ models: [{ id: 'test-model', kind: 'chat' }], truncated: false });
    renderDialog();
    enterCustomPath();
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://x' } });
    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'k' } });
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));

    expect(await screen.findByText('连接超时')).toHaveClass('text-status-error');
  });

  it('创建成功后触发 onSaved 回调', async () => {
    const onSaved = vi.fn();
    renderDialog(onSaved);
    enterCustomPath();
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'GLM' } });
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://a' } });
    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'k' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });
});

// 并发上限（migration 088，派发按供应商并发上限 spec §5.2 / 清单 A 组）：
// 留空送 null（键始终带）；有值送 Number(raw)；该字段的校验错误内联显示
// （role=alert，对话框不关闭），其他保存错误仍走 alert。
describe('ProviderDialog 并发上限', () => {
  beforeEach(() => {
    create.mockReset().mockResolvedValue({ id: 'new-p', platform: 'openai' });
    testConnection.mockReset();
  });

  /** 夹具：进自定义路径 + 填名称 / Base URL / API Key 三个必填项 */
  function fillRequiredFields(): void {
    enterCustomPath();
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'GLM' } });
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://api.example.com/v1' } });
    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'sk-x' } });
  }

  it('并发上限：留空提交，创建请求带 maxConcurrency: null', async () => {
    renderDialog();
    fillRequiredFields();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(create).toHaveBeenCalled());
    const input = create.mock.calls[0]![0] as Record<string, unknown>;
    // 键始终带（留空时值是 null，不是缺省）
    expect('maxConcurrency' in input).toBe(true);
    expect(input.maxConcurrency).toBeNull();
  });

  it('并发上限：填 5 提交，创建请求带 maxConcurrency: 5', async () => {
    renderDialog();
    fillRequiredFields();
    fireEvent.change(screen.getByLabelText('并发上限'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ maxConcurrency: 5 }));
  });

  it('并发上限：填 65 提交且主进程以校验文案拒绝，界面内联显示该文案（role=alert），对话框不关闭', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const onSaved = vi.fn();
    try {
      create.mockRejectedValueOnce(new Error(MAX_CONCURRENCY_ERROR_TEXT));
      renderDialog(onSaved);
      fillRequiredFields();
      fireEvent.change(screen.getByLabelText('并发上限'), { target: { value: '65' } });
      fireEvent.click(screen.getByRole('button', { name: '保存' }));

      const alertEl = await screen.findByRole('alert');
      expect(alertEl.textContent).toBe(MAX_CONCURRENCY_ERROR_TEXT);
      // 对话框不关闭：保存按钮仍在文档里，onSaved 未被调
      expect(screen.getByRole('button', { name: '保存' })).toBeInTheDocument();
      expect(onSaved).not.toHaveBeenCalled();
      // 输入框保留用户输入
      expect((screen.getByLabelText('并发上限') as HTMLInputElement).value).toBe('65');
      // 该字段的错误走内联，不走 alert
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('其他保存错误仍走 alert', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    try {
      create.mockRejectedValueOnce(new Error('供应商名称已存在'));
      renderDialog();
      fillRequiredFields();
      fireEvent.click(screen.getByRole('button', { name: '保存' }));

      await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1));
      expect(alertSpy.mock.calls[0]![0]).toContain('供应商名称已存在');
      // 非该字段的错误不出现内联错误行
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('并发上限：修改输入或重新打开对话框都会清除该字段的错误', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const onSaved = vi.fn();
    try {
      const { rerender } = render(<ProviderDialog open onClose={vi.fn()} onSaved={onSaved} />);
      fillRequiredFields();
      // 第一次制造内联错误（填 65，主进程以校验文案拒绝）
      create.mockRejectedValueOnce(new Error(MAX_CONCURRENCY_ERROR_TEXT));
      fireEvent.change(screen.getByLabelText('并发上限'), { target: { value: '65' } });
      fireEvent.click(screen.getByRole('button', { name: '保存' }));
      expect(await screen.findByRole('alert')).toBeInTheDocument();

      // 修改输入即清除（裁定 T10-2）
      fireEvent.change(screen.getByLabelText('并发上限'), { target: { value: '12' } });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      // 第二次制造内联错误
      create.mockRejectedValueOnce(new Error(MAX_CONCURRENCY_ERROR_TEXT));
      fireEvent.click(screen.getByRole('button', { name: '保存' }));
      expect(await screen.findByRole('alert')).toBeInTheDocument();

      // 关掉再打开：open 复位清除（裁定 T10-2）。复位后对话框回到第一步（预设选择），
      // 表单不可见——再进「自定义供应商」表单观察复位后的输入框（导航本身不复位字段值）
      rerender(<ProviderDialog open={false} onClose={vi.fn()} onSaved={onSaved} />);
      rerender(<ProviderDialog open onClose={vi.fn()} onSaved={onSaved} />);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      enterCustomPath();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect((screen.getByLabelText('并发上限') as HTMLInputElement).value).toBe('');
    } finally {
      alertSpy.mockRestore();
    }
  });
});

// 流空闲超时（秒）（migration 096，模型供应商流空闲超时可配置 spec §6.3）：
// 留空 / 纯空白送 null（键始终带，绝不是 0）；有值送 Number(trimmed)；
// 校验错误内联显示在对应字段下方、不关闭弹窗且保留用户输入，与并发上限报错互不串位。
describe('ProviderDialog 流空闲超时（秒）', () => {
  beforeEach(() => {
    create.mockReset().mockResolvedValue({ id: 'new-p', platform: 'openai' });
    testConnection.mockReset();
    probeModels.mockReset();
  });

  /** 夹具：进自定义路径 + 填名称 / Base URL / API Key 三个必填项 */
  function fillRequiredFields(): void {
    enterCustomPath();
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'GLM' } });
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://api.example.com/v1' } });
    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'sk-x' } });
  }

  /** 返回某字段所属外层字段块（包含 Input、说明与该字段专属 role="alert"） */
  function fieldContainerOf(label: string): HTMLElement {
    const input = screen.getByLabelText(label);
    // Input 组件自身外包一层 div.flex.flex-col.gap-1，其父级即弹窗中的字段块容器
    const container = input.parentElement?.parentElement;
    if (!container) throw new Error(`未找到「${label}」字段块容器`);
    return container;
  }

  it('预览定值契约：文本框属性、w-28 宽度、说明文案精确匹配，且预设与自定义表单共用', async () => {
    mockApi.provider.listPresets.mockResolvedValueOnce([
      {
        key: 'zhipu', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        platform: 'openai', thinkingWire: 'toggle-effort', models: [],
      },
    ]);
    renderDialog();
    // 预设表单验证
    fireEvent.click(await screen.findByText('智谱 GLM'));
    const presetInput = screen.getByLabelText('流空闲超时（秒）') as HTMLInputElement;
    expect(presetInput.type).toBe('text');
    expect(presetInput.getAttribute('inputmode')).toBe('numeric');
    expect(presetInput.getAttribute('min')).toBeNull();
    expect(presetInput.getAttribute('max')).toBeNull();
    expect(presetInput.getAttribute('step')).toBeNull();
    expect(presetInput.placeholder).toBe(STREAM_IDLE_TIMEOUT_PLACEHOLDER);
    expect(presetInput.className).toContain('w-28');
    expect(
      screen.getByText('模型响应允许的最长静默等待时长（含响应头与流中断）。0 = 对话回合不限制，留空 = 600'),
    ).toBeInTheDocument();
    // T2：并发上限保持 w-24 不动
    expect((screen.getByLabelText('并发上限') as HTMLInputElement).className).toContain('w-24');

    // 预设表单提交同样携带 streamIdleTimeoutSec
    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'sk-preset' } });
    fireEvent.change(presetInput, { target: { value: '1200' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
      presetKey: 'zhipu',
      streamIdleTimeoutSec: 1200,
    })));
  });

  it('自定义表单与预设表单共用同一字段块（返回后再进自定义仍可见）', async () => {
    mockApi.provider.listPresets.mockResolvedValueOnce([
      {
        key: 'zhipu', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        platform: 'openai', thinkingWire: 'toggle-effort', models: [],
      },
    ]);
    renderDialog();
    fireEvent.click(await screen.findByText('智谱 GLM'));
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    enterCustomPath();
    const customInput = screen.getByLabelText('流空闲超时（秒）') as HTMLInputElement;
    expect(customInput.placeholder).toBe('600（默认）');
    expect(customInput.className).toContain('w-28');
  });

  it('留空提交 → provider:create 携带 streamIdleTimeoutSec: null', async () => {
    renderDialog();
    fillRequiredFields();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(create).toHaveBeenCalled());
    const input = create.mock.calls[0]![0] as Record<string, unknown>;
    expect('streamIdleTimeoutSec' in input).toBe(true);
    expect(input.streamIdleTimeoutSec).toBeNull();
  });

  it('输入纯空白「   」提交 → 携带 streamIdleTimeoutSec: null（绝不是 0）', async () => {
    renderDialog();
    fillRequiredFields();
    fireEvent.change(screen.getByLabelText('流空闲超时（秒）'), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(create).toHaveBeenCalled());
    const input = create.mock.calls[0]![0] as Record<string, unknown>;
    expect('streamIdleTimeoutSec' in input).toBe(true);
    expect(input.streamIdleTimeoutSec).toBeNull();
  });

  it('输入 0 提交 → 携带 streamIdleTimeoutSec: 0', async () => {
    renderDialog();
    fillRequiredFields();
    fireEvent.change(screen.getByLabelText('流空闲超时（秒）'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ streamIdleTimeoutSec: 0 }));
  });

  it('输入 1800 提交 → 携带 streamIdleTimeoutSec: 1800', async () => {
    renderDialog();
    fillRequiredFields();
    fireEvent.change(screen.getByLabelText('流空闲超时（秒）'), { target: { value: '1800' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ streamIdleTimeoutSec: 1800 }));
  });

  it('校验失败：内联显示错误、不关闭弹窗、保留输入、不触发 alert；修改输入或重开弹窗清除错误与草稿', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const onSaved = vi.fn();
    const onClose = vi.fn();
    try {
      const { rerender } = render(<ProviderDialog open onClose={onClose} onSaved={onSaved} />);
      fillRequiredFields();
      create.mockRejectedValueOnce(new Error(STREAM_IDLE_TIMEOUT_ERROR_TEXT));
      fireEvent.change(screen.getByLabelText('流空闲超时（秒）'), { target: { value: '10' } });
      fireEvent.click(screen.getByRole('button', { name: '保存' }));

      const alertEl = await screen.findByRole('alert');
      expect(alertEl.textContent).toBe(STREAM_IDLE_TIMEOUT_ERROR_TEXT);
      expect(screen.getByRole('button', { name: '保存' })).toBeInTheDocument();
      expect(onSaved).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect((screen.getByLabelText('流空闲超时（秒）') as HTMLInputElement).value).toBe('10');
      expect(alertSpy).not.toHaveBeenCalled();

      // 修改输入即清除错误
      fireEvent.change(screen.getByLabelText('流空闲超时（秒）'), { target: { value: '600' } });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      // 再次制造内联错误
      create.mockRejectedValueOnce(new Error(STREAM_IDLE_TIMEOUT_ERROR_TEXT));
      fireEvent.click(screen.getByRole('button', { name: '保存' }));
      expect(await screen.findByRole('alert')).toBeInTheDocument();

      // 关掉再重新打开：重置草稿与错误态
      rerender(<ProviderDialog open={false} onClose={onClose} onSaved={onSaved} />);
      rerender(<ProviderDialog open onClose={onClose} onSaved={onSaved} />);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      enterCustomPath();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect((screen.getByLabelText('流空闲超时（秒）') as HTMLInputElement).value).toBe('');
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('双字段隔离：并发上限合法而流空闲超时非法时，仅在流空闲超时字段块下报错且不关窗', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const onClose = vi.fn();
    try {
      create.mockRejectedValueOnce(new Error(STREAM_IDLE_TIMEOUT_ERROR_TEXT));
      render(<ProviderDialog open onClose={onClose} onSaved={vi.fn()} />);
      fillRequiredFields();
      fireEvent.change(screen.getByLabelText('并发上限'), { target: { value: '5' } });
      fireEvent.change(screen.getByLabelText('流空闲超时（秒）'), { target: { value: '10' } });
      fireEvent.click(screen.getByRole('button', { name: '保存' }));

      const timeoutBox = fieldContainerOf('流空闲超时（秒）');
      const concurrencyBox = fieldContainerOf('并发上限');
      expect(await within(timeoutBox).findByRole('alert')).toHaveTextContent(STREAM_IDLE_TIMEOUT_ERROR_TEXT);
      expect(within(concurrencyBox).queryByRole('alert')).not.toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('双字段隔离：流空闲超时合法而并发上限非法时，仅在并发上限字段块下报错且不关窗', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const onClose = vi.fn();
    try {
      create.mockRejectedValueOnce(new Error(MAX_CONCURRENCY_ERROR_TEXT));
      render(<ProviderDialog open onClose={onClose} onSaved={vi.fn()} />);
      fillRequiredFields();
      fireEvent.change(screen.getByLabelText('并发上限'), { target: { value: '65' } });
      fireEvent.change(screen.getByLabelText('流空闲超时（秒）'), { target: { value: '1800' } });
      fireEvent.click(screen.getByRole('button', { name: '保存' }));

      const timeoutBox = fieldContainerOf('流空闲超时（秒）');
      const concurrencyBox = fieldContainerOf('并发上限');
      expect(await within(concurrencyBox).findByRole('alert')).toHaveTextContent(MAX_CONCURRENCY_ERROR_TEXT);
      expect(within(timeoutBox).queryByRole('alert')).not.toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
    }
  });
});
