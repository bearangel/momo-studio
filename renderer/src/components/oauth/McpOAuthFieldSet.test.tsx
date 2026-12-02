// renderer/src/components/oauth/McpOAuthFieldSet.test.tsx
//
// McpOAuthFieldSet 单测：受控回传 / 回调地址行 / Secret 三态 / 「更多设置」折叠与
// 错误自动展开 / 字段错误落点。组件不调 IPC——window.api 无需桩；
// CopyButton 的 clipboard 桩照 ui/CopyButton.test.tsx 的 Object.assign 写法。
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { EMPTY_MCP_OAUTH_DRAFT, type McpOAuthDraft, type McpOAuthDraftErrors } from '../../lib/mcp-oauth-draft';
import { McpOAuthFieldSet } from './McpOAuthFieldSet';

const writeText = vi.fn().mockResolvedValue(undefined);
Object.assign(navigator, { clipboard: { writeText } });

const DEFAULT_CB = 'http://127.0.0.1:48484/callback';

function renderSet(overrides?: {
  draft?: McpOAuthDraft;
  errors?: McpOAuthDraftErrors;
  defaultCallbackUri?: string;
}): { onChange: ReturnType<typeof vi.fn>; view: ReturnType<typeof render> } {
  const onChange = vi.fn();
  const view = render(
    <McpOAuthFieldSet
      draft={overrides?.draft ?? EMPTY_MCP_OAUTH_DRAFT}
      onChange={onChange}
      defaultCallbackUri={overrides?.defaultCallbackUri ?? DEFAULT_CB}
      errors={overrides?.errors}
      idPrefix="fs"
    />,
  );
  return { onChange, view };
}

describe('McpOAuthFieldSet', () => {
  it('回调地址行：无覆盖显示默认值，有覆盖显示覆盖值；复制按钮的 text 与之一致', () => {
    const { view } = renderSet();
    // 无覆盖 → 显示默认地址，复制内容与之一致
    expect(screen.getByText(DEFAULT_CB)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect(writeText).toHaveBeenLastCalledWith(DEFAULT_CB);
    // 一次重渲染：带覆盖（含前后空白与大写主机）→ 显示归一后的覆盖值，复制内容跟随之
    view.rerender(
      <McpOAuthFieldSet
        draft={{ ...EMPTY_MCP_OAUTH_DRAFT, redirectUri: '  http://LOCALHOST:9000/mcp ' }}
        onChange={vi.fn()}
        defaultCallbackUri={DEFAULT_CB}
        idPrefix="fs"
      />,
    );
    expect(screen.getByText('http://localhost:9000/mcp')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect(writeText).toHaveBeenLastCalledWith('http://localhost:9000/mcp');
  });

  it('defaultCallbackUri 为空串：显示「读取中…」且不渲染复制按钮', () => {
    renderSet({ defaultCallbackUri: '' });
    expect(screen.getByText('读取中…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '复制' })).not.toBeInTheDocument();
  });

  it('defaultCallbackUri 为空串但有合法覆盖值：显示覆盖值并给复制按钮（生效地址已知，不算读取中）', () => {
    renderSet({
      defaultCallbackUri: '',
      draft: { ...EMPTY_MCP_OAUTH_DRAFT, redirectUri: 'http://127.0.0.1:9000/mcp' },
    });
    expect(screen.queryByText('读取中…')).not.toBeInTheDocument();
    expect(screen.getByText('http://127.0.0.1:9000/mcp')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect(writeText).toHaveBeenLastCalledWith('http://127.0.0.1:9000/mcp');
  });

  it('Client ID 输入经 onChange 回传；Secret：未设置时无按钮，hasClientSecret 时「清除」→ clearSecret=true，再点「撤销清除」→ false；输入框在 clearSecret 时 disabled', () => {
    const { onChange, view } = renderSet();
    // ① Client ID 输入回传草稿
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'my-client' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ clientId: 'my-client' }));
    // ② 未设置过 Secret：无「清除」按钮
    expect(screen.queryByRole('button', { name: '清除' })).not.toBeInTheDocument();

    // ③ hasClientSecret：点「清除」→ clearSecret=true 且本次输入清空
    onChange.mockClear();
    view.rerender(
      <McpOAuthFieldSet
        draft={{ ...EMPTY_MCP_OAUTH_DRAFT, hasClientSecret: true, secretInput: 's3cret' }}
        onChange={onChange}
        defaultCallbackUri={DEFAULT_CB}
        idPrefix="fs"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '清除' }));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ clearSecret: true, secretInput: '' }));
    // ④⑤ clearSecret 态：输入框 disabled；点「撤销清除」→ clearSecret=false
    view.rerender(
      <McpOAuthFieldSet
        draft={{ ...EMPTY_MCP_OAUTH_DRAFT, hasClientSecret: true, clearSecret: true }}
        onChange={onChange}
        defaultCallbackUri={DEFAULT_CB}
        idPrefix="fs"
      />,
    );
    expect(screen.getByLabelText('Client Secret')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '撤销清除' }));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ clearSecret: false }));
  });

  it('「更多设置」默认收起；点击标题展开露出 Scope / 回调地址覆盖 / 元数据地址；errors 含这三者之一时自动展开', () => {
    const { view } = renderSet();
    // 默认收起：高级字段不在文档，标题为长文案
    expect(screen.queryByLabelText('Scope')).not.toBeInTheDocument();
    expect(screen.getByText('更多设置（Scope / 回调地址覆盖 / 授权服务器元数据地址）')).toBeInTheDocument();
    // 点击标题展开：标题切短文案，三个字段露出
    fireEvent.click(screen.getByText('更多设置（Scope / 回调地址覆盖 / 授权服务器元数据地址）'));
    expect(screen.getByText('更多设置')).toBeInTheDocument();
    expect(screen.getByLabelText('Scope')).toBeInTheDocument();
    expect(screen.getByLabelText('回调地址覆盖')).toBeInTheDocument();
    expect(screen.getByLabelText('授权服务器元数据地址')).toBeInTheDocument();

    // errors 含高级字段之一：新挂载（收起态初始值）自动展开，无需点击
    view.unmount();
    renderSet({ errors: { redirectUri: '回调地址覆盖必须是 http://127.0.0.1:端口/路径 或 http://localhost:端口/路径' } });
    expect(screen.getByLabelText('回调地址覆盖')).toBeInTheDocument();
  });

  it('字段错误以 role=alert 落在对应字段下方，输入框带 border-status-error', () => {
    renderSet({ errors: { clientId: 'Client ID 不能超过 512 个字符' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Client ID 不能超过 512 个字符');
    expect(screen.getByLabelText('Client ID')).toHaveClass('border-status-error');
  });

  it('字段非空时下方渲染提示行、为空时不渲染；defaultCallbackUri 空串时提示与占位都省略后半句', () => {
    const { view } = renderSet({
      draft: {
        ...EMPTY_MCP_OAUTH_DRAFT,
        redirectUri: 'http://localhost:9000/mcp',
        authServerMetadataUrl: 'https://ids.example.com/.well-known/oauth-authorization-server',
      },
    });
    fireEvent.click(screen.getByText('更多设置（Scope / 回调地址覆盖 / 授权服务器元数据地址）'));
    // 有值：两个提示行都在（文案照预览「更多设置展开」格）
    expect(screen.getByText(`留空 = 用默认地址 ${DEFAULT_CB}`)).toBeInTheDocument();
    expect(screen.getByText('留空 = 自动发现；服务端不发布资源元数据、或发布位置猜不到时手填')).toBeInTheDocument();
    // 清空字段：提示行消失（占位承载同一信息）
    view.rerender(
      <McpOAuthFieldSet draft={EMPTY_MCP_OAUTH_DRAFT} onChange={vi.fn()} defaultCallbackUri={DEFAULT_CB} idPrefix="fs" />,
    );
    expect(screen.queryByText(`留空 = 用默认地址 ${DEFAULT_CB}`)).not.toBeInTheDocument();
    expect(screen.queryByText('留空 = 自动发现；服务端不发布资源元数据、或发布位置猜不到时手填')).not.toBeInTheDocument();
    // defaultCallbackUri 空串（读取中）：提示与占位都省略后半句、无尾随空格
    view.rerender(
      <McpOAuthFieldSet
        draft={{ ...EMPTY_MCP_OAUTH_DRAFT, redirectUri: 'http://localhost:9000/mcp' }}
        onChange={vi.fn()}
        defaultCallbackUri=""
        idPrefix="fs"
      />,
    );
    expect(screen.getByText('留空 = 用默认地址')).toBeInTheDocument();
    expect(screen.getByLabelText('回调地址覆盖')).toHaveProperty('placeholder', '留空 = 用默认地址');
  });

  it('自动展开按错误跃迁触发：errors 挂载后到达即展开；同一错误持续期间用户收起后，新对象同键的 errors 不再拉开', () => {
    const { view } = renderSet();
    expect(screen.queryByLabelText('Scope')).not.toBeInTheDocument();
    // errors 挂载后到达 → 自动展开
    view.rerender(
      <McpOAuthFieldSet
        draft={EMPTY_MCP_OAUTH_DRAFT}
        onChange={vi.fn()}
        defaultCallbackUri={DEFAULT_CB}
        errors={{ scope: 'Scope 不能超过 1024 个字符' }}
        idPrefix="fs"
      />,
    );
    expect(screen.getByLabelText('Scope')).toBeInTheDocument();
    // 用户收起
    fireEvent.click(screen.getByText('更多设置'));
    expect(screen.queryByLabelText('Scope')).not.toBeInTheDocument();
    // 新对象、同键的 errors：按引用比较会重新拉开（旧实现），按布尔跃迁应保持收起
    view.rerender(
      <McpOAuthFieldSet
        draft={EMPTY_MCP_OAUTH_DRAFT}
        onChange={vi.fn()}
        defaultCallbackUri={DEFAULT_CB}
        errors={{ scope: 'Scope 不能超过 1024 个字符' }}
        idPrefix="fs"
      />,
    );
    expect(screen.queryByLabelText('Scope')).not.toBeInTheDocument();
  });

  it('Secret 三态占位与输入：未设置「公共客户端留空」可输入、已设置「已设置 · 输入以更换」、将清除「将清除（已设置的值）」；输入框经 wrapper 撑满行宽', () => {
    const { onChange, view } = renderSet();
    // 未设置：占位「公共客户端留空」，可输入并经 onChange 回传
    expect(screen.getByLabelText('Client Secret')).toHaveProperty('placeholder', '公共客户端留空');
    fireEvent.change(screen.getByLabelText('Client Secret'), { target: { value: 's3cret' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ secretInput: 's3cret' }));
    // 已设置：占位「已设置 · 输入以更换」
    view.rerender(
      <McpOAuthFieldSet
        draft={{ ...EMPTY_MCP_OAUTH_DRAFT, hasClientSecret: true, secretInput: '' }}
        onChange={onChange}
        defaultCallbackUri={DEFAULT_CB}
        idPrefix="fs"
      />,
    );
    expect(screen.getByLabelText('Client Secret')).toHaveProperty('placeholder', '已设置 · 输入以更换');
    // 将清除：占位「将清除（已设置的值）」；结构锁——flex 项是 wrapper（flex-1）、input 撑满（w-full）
    view.rerender(
      <McpOAuthFieldSet
        draft={{ ...EMPTY_MCP_OAUTH_DRAFT, hasClientSecret: true, clearSecret: true }}
        onChange={onChange}
        defaultCallbackUri={DEFAULT_CB}
        idPrefix="fs"
      />,
    );
    const secretInput = screen.getByLabelText('Client Secret');
    expect(secretInput).toHaveProperty('placeholder', '将清除（已设置的值）');
    // 结构锁：Input 原子件外包一层自己的 wrapper，行内 flex 项（原子件 wrapper 的父级）才有 flex-1
    expect(secretInput.parentElement).toHaveClass('flex flex-col gap-1');
    expect(secretInput.parentElement?.parentElement).toHaveClass('min-w-0 flex-1');
    expect(secretInput).toHaveClass('w-full');
  });
});
