// renderer/src/components/oauth/McpOAuthSettings.test.tsx
//
// McpOAuthSettings（编辑面自保存面板）行为锁：挂载读取现值与默认地址、独立保存、
// 镜像校验拦截（不发 IPC）、主进程拒绝（整块错误、无「已保存」）、读取失败（只显示
// 错误块）、清除 Secret 的三态与回填。只 mock IPC 边界（window.api.oauth）——
// 草稿映射与镜像校验走 Task 1 真实实现（momo-test-rules：mock 收窄到边界）；
// 桩在 window.api 安装前定义完整（安装时命名空间被 Object.freeze，见 test-setup.ts）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, act } from '@testing-library/react';
import { McpOAuthSettings } from './McpOAuthSettings';
import type { McpOAuthClientConfigView } from '../../ipc/types';

const getMcpClientConfig = vi.fn();
const getMcpOAuthDefaults = vi.fn();
const setMcpClientConfig = vi.fn();
const mockApi = {
  oauth: { getMcpClientConfig, getMcpOAuthDefaults, setMcpClientConfig },
};

const DEFAULT_CB = 'http://127.0.0.1:48484/callback';

/** 视图夹具：四项 + hasClientSecret，只覆写关心的字段 */
function viewOf(overrides?: Partial<McpOAuthClientConfigView>): McpOAuthClientConfigView {
  return {
    clientId: '',
    scope: '',
    redirectUri: '',
    authServerMetadataUrl: '',
    hasClientSecret: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
  getMcpClientConfig.mockResolvedValue(viewOf());
  getMcpOAuthDefaults.mockResolvedValue({ defaultCallbackUri: DEFAULT_CB });
  setMcpClientConfig.mockResolvedValue(viewOf());
});

describe('McpOAuthSettings（编辑面自保存面板）', () => {
  it('挂载读取现值与默认地址，渲染字段组；保存成功 → setMcpClientConfig 收到草稿、显示「已保存」、onSaved 收到视图', async () => {
    getMcpClientConfig.mockResolvedValue(viewOf({ clientId: 'cid-1', scope: 'read write', hasClientSecret: true }));
    const savedView = viewOf({ clientId: 'cid-2', scope: 'read write', hasClientSecret: true });
    setMcpClientConfig.mockResolvedValue(savedView);
    const onSaved = vi.fn();
    render(<McpOAuthSettings mcpName="gh" onSaved={onSaved} />);

    // 挂载读取：字段组渲染现值，生效回调地址显示默认地址
    expect(await screen.findByLabelText('Client ID')).toHaveValue('cid-1');
    expect(screen.getByText(DEFAULT_CB)).toBeInTheDocument();
    expect(getMcpClientConfig).toHaveBeenCalledWith('gh');

    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'cid-2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));

    await waitFor(() => expect(setMcpClientConfig).toHaveBeenCalledTimes(1));
    // 草稿 → 入参：未输入新 Secret、未点清除 → clientSecret: undefined（保留现值）
    expect(setMcpClientConfig).toHaveBeenCalledWith('gh', {
      clientId: 'cid-2',
      scope: 'read write',
      redirectUri: '',
      authServerMetadataUrl: '',
      clientSecret: undefined,
    });
    expect(screen.getByText('已保存')).toBeInTheDocument();
    expect(onSaved).toHaveBeenCalledWith(savedView);
  });

  it('镜像校验不过：不调 setMcpClientConfig，错误落在字段下', async () => {
    render(<McpOAuthSettings mcpName="gh" />);
    await screen.findByLabelText('Client ID');
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'x'.repeat(513) } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    expect(await screen.findByText('Client ID 不能超过 512 个字符')).toBeInTheDocument();
    expect(setMcpClientConfig).not.toHaveBeenCalled();
  });

  it('保存出现字段错误后，修正哪个字段就清哪个字段的红字；其余字段的错误保留', async () => {
    render(<McpOAuthSettings mcpName="gh" />);
    await screen.findByLabelText('Client ID');
    // 制造两个镜像错误：Client ID 超长 + 回调地址覆盖非法（后者在「更多设置」里，先展开）
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'x'.repeat(513) } });
    fireEvent.click(screen.getByText(/更多设置/));
    fireEvent.change(screen.getByLabelText('回调地址覆盖'), { target: { value: 'https://example.com/cb' } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    // 两个错误都落在字段下
    expect(await screen.findByText('Client ID 不能超过 512 个字符')).toBeInTheDocument();
    expect(
      screen.getByText('回调地址覆盖必须是 http://127.0.0.1:端口/路径 或 http://localhost:端口/路径'),
    ).toBeInTheDocument();
    // 修正回调地址覆盖 → 只清它的红字；Client ID 的错误仍在（等下次保存重算）
    fireEvent.change(screen.getByLabelText('回调地址覆盖'), { target: { value: 'http://127.0.0.1:9000/mcp' } });
    expect(
      screen.queryByText('回调地址覆盖必须是 http://127.0.0.1:端口/路径 或 http://localhost:端口/路径'),
    ).toBeNull();
    expect(screen.getByText('Client ID 不能超过 512 个字符')).toBeInTheDocument();
  });

  it('保存期间字段组锁定：请求在途时 Client ID 禁编辑，落定后恢复', async () => {
    let resolveSave: (v: unknown) => void = () => undefined;
    setMcpClientConfig.mockImplementationOnce(
      () => new Promise((resolve) => { resolveSave = resolve; }),
    );
    render(<McpOAuthSettings mcpName="gh" />);
    const clientId = await screen.findByLabelText('Client ID');
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(clientId).toBeDisabled());
    await act(async () => { resolveSave(viewOf()); });
    expect(screen.getByLabelText('Client ID')).toBeEnabled();
  });

  it('主进程拒绝（invalid_oauth_config）：OAuthErrorBlock 显示文案，无「已保存」', async () => {
    getMcpClientConfig.mockResolvedValue(viewOf({ clientId: 'cid-1' }));
    setMcpClientConfig.mockRejectedValue(new Error('invalid_oauth_config: clientId 与登记值不一致'));
    render(<McpOAuthSettings mcpName="gh" />);
    await screen.findByLabelText('Client ID');
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'cid-2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    expect(await screen.findByTestId('oauth-error-headline')).toHaveTextContent(
      'invalid_oauth_config: clientId 与登记值不一致',
    );
    expect(screen.queryByText('已保存')).toBeNull();
  });

  it('读取失败（MCP 未注册）：只显示 OAuthErrorBlock，不渲染字段', async () => {
    getMcpClientConfig.mockRejectedValue(new Error('MCP nope 未注册'));
    render(<McpOAuthSettings mcpName="nope" />);
    expect(await screen.findByTestId('oauth-error-headline')).toHaveTextContent('MCP nope 未注册');
    expect(screen.queryByLabelText('Client ID')).toBeNull();
    expect(screen.queryByRole('button', { name: '保存设置' })).toBeNull();
  });

  it('读取中：Spinner 在、无字段（getMcpClientConfig 永不 resolve）', () => {
    getMcpClientConfig.mockImplementation(() => new Promise(() => undefined));
    render(<McpOAuthSettings mcpName="gh" />);
    expect(screen.getByRole('status', { name: 'OAuth 设置读取中' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Client ID')).toBeNull();
  });

  it('草稿再次变动：saved 与 saveError 复位——成功后改字段「已保存」消失，被拒后改字段错误块消失', async () => {
    render(<McpOAuthSettings mcpName="gh" />);
    const input = await screen.findByLabelText('Client ID');
    // 成功 →「已保存」；改 Client ID →「已保存」消失
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    expect(await screen.findByText('已保存')).toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'cid-2' } });
    expect(screen.queryByText('已保存')).toBeNull();
    // 被拒 → 错误块；改 Client ID → 错误块消失
    setMcpClientConfig.mockRejectedValue(new Error('invalid_oauth_config: 变更冲突'));
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    expect(await screen.findByTestId('oauth-error-headline')).toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'cid-3' } });
    expect(screen.queryByTestId('oauth-error-headline')).toBeNull();
  });

  it('成功保存后直接切走（未经过被拒）：无「已保存」、字段为 B 的值', async () => {
    const { rerender } = render(<McpOAuthSettings mcpName="gh" />);
    await screen.findByLabelText('Client ID');
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    expect(await screen.findByText('已保存')).toBeInTheDocument();
    getMcpClientConfig.mockResolvedValue(viewOf({ clientId: 'cid-b' }));
    rerender(<McpOAuthSettings mcpName="gh2" />);
    expect(await screen.findByLabelText('Client ID')).toHaveValue('cid-b');
    expect(screen.queryByText('已保存')).toBeNull();
  });

  it('原地切换 mcpName：界面状态复位——无「已保存」、无错误块，字段为 B 的值', async () => {
    const { rerender } = render(<McpOAuthSettings mcpName="gh" />);
    await screen.findByLabelText('Client ID');
    // A：先成功（「已保存」）再被拒（错误块）
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    expect(await screen.findByText('已保存')).toBeInTheDocument();
    setMcpClientConfig.mockRejectedValue(new Error('invalid_oauth_config: 变更冲突'));
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    expect(await screen.findByTestId('oauth-error-headline')).toBeInTheDocument();
    // 原地切到 B（桩对 B 返回另一份视图）：已保存与错误块都不得挂到 B
    getMcpClientConfig.mockResolvedValue(viewOf({ clientId: 'cid-b' }));
    rerender(<McpOAuthSettings mcpName="gh2" />);
    expect(await screen.findByLabelText('Client ID')).toHaveValue('cid-b');
    expect(screen.queryByText('已保存')).toBeNull();
    expect(screen.queryByTestId('oauth-error-headline')).toBeNull();
  });

  it('保存 A 未落定时切到 B：落定后 B 的面板仍是 B 的值、onSaved 未被调用（代际设防）', async () => {
    let resolveA: (v: unknown) => void = () => undefined;
    setMcpClientConfig.mockImplementationOnce(
      () => new Promise((resolve) => { resolveA = resolve; }),
    );
    const onSaved = vi.fn();
    const { rerender } = render(<McpOAuthSettings mcpName="gh" onSaved={onSaved} />);
    await screen.findByLabelText('Client ID');
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    // A 的保存挂起中切到 B
    getMcpClientConfig.mockResolvedValue(viewOf({ clientId: 'cid-b' }));
    rerender(<McpOAuthSettings mcpName="gh2" />);
    expect(await screen.findByLabelText('Client ID')).toHaveValue('cid-b');
    // A 的保存落定：不回填 A 的视图、不通知 onSaved
    await act(async () => {
      resolveA(viewOf({ clientId: 'cid-a', hasClientSecret: true }));
    });
    expect(screen.getByLabelText('Client ID')).toHaveValue('cid-b');
    expect(screen.queryByText('已保存')).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('不改草稿连续保存：成功后再拒 → 只剩错误块；拒绝后再成 → 只剩「已保存」（互斥）', async () => {
    render(<McpOAuthSettings mcpName="gh" />);
    await screen.findByLabelText('Client ID');
    // 第一次保存成功 → 显示「已保存」
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    expect(await screen.findByText('已保存')).toBeInTheDocument();
    // 不改草稿再保存、被拒：「已保存」消失，只剩错误块
    setMcpClientConfig.mockRejectedValue(new Error('invalid_oauth_config: 与登记值不一致'));
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    expect(await screen.findByTestId('oauth-error-headline')).toHaveTextContent('invalid_oauth_config: 与登记值不一致');
    expect(screen.queryByText('已保存')).toBeNull();
    // 不改草稿再保存、成功：错误块消失，只剩「已保存」
    setMcpClientConfig.mockResolvedValue(viewOf({ clientId: 'cid-3' }));
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    expect(await screen.findByText('已保存')).toBeInTheDocument();
    expect(screen.queryByTestId('oauth-error-headline')).toBeNull();
  });

  it('清除 Secret 后保存：clientSecret 为 null；保存后视图的 hasClientSecret=false 回填', async () => {
    getMcpClientConfig.mockResolvedValue(viewOf({ clientId: 'cid-1', hasClientSecret: true }));
    setMcpClientConfig.mockResolvedValue(viewOf({ clientId: 'cid-1', hasClientSecret: false }));
    render(<McpOAuthSettings mcpName="gh" />);
    await screen.findByLabelText('Client ID');
    fireEvent.click(screen.getByRole('button', { name: '清除' }));
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(setMcpClientConfig).toHaveBeenCalledTimes(1));
    // 点了清除且未再输入 → clientSecret: null（清除）
    expect(setMcpClientConfig).toHaveBeenCalledWith('gh', expect.objectContaining({ clientSecret: null }));
    // 回填：返回视图 hasClientSecret=false →「清除」按钮消失、占位回到未设置文案
    expect(screen.queryByRole('button', { name: '清除' })).toBeNull();
    expect(screen.getByPlaceholderText('公共客户端留空')).toBeInTheDocument();
  });
});
