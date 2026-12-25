// MarkdownBody 单测：统一 components 映射——围栏代码块走 CodeBlock、行内 code
// 不误判、表格滚动容器、SafeAnchor 链接拦截。CodeBlock mock 掉（契约分层）。
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MarkdownBody } from './MarkdownBody';

vi.mock('./CodeBlock', () => ({
  CodeBlock: ({ code, lang }: { code: string; lang: string }) => (
    <div data-testid="codeblock" data-lang={lang}>
      {code}
    </div>
  ),
}));

describe('MarkdownBody', () => {
  it('GFM 表格包进横向滚动容器', () => {
    const { container } = render(<MarkdownBody>{'| a | b |\n|---|---|\n| 1 | 2 |'}</MarkdownBody>);
    expect(container.querySelector('.md-table-wrap table')).not.toBeNull();
  });

  it('围栏代码块走 CodeBlock 且语言正确提取', () => {
    render(<MarkdownBody>{'```ts\nconst a = 1\n```'}</MarkdownBody>);
    expect(screen.getByTestId('codeblock').dataset.lang).toBe('ts');
  });

  it('无语言围栏走 CodeBlock 且 lang 为空（不渲染标签行由 CodeBlock 保证）', () => {
    render(<MarkdownBody>{'```\nplain\n```'}</MarkdownBody>);
    expect(screen.getByTestId('codeblock').dataset.lang).toBe('');
  });

  it('行内代码不走 CodeBlock，渲染为 code 元素', () => {
    render(<MarkdownBody>{'使用 `seq` 去重'}</MarkdownBody>);
    expect(screen.queryByTestId('codeblock')).toBeNull();
    expect(screen.getByText('seq').tagName).toBe('CODE');
  });

  it('链接点击被拦截，window.open 带noopener 代跳', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(<MarkdownBody>{'[docs](https://example.com)'}</MarkdownBody>);
    fireEvent.click(screen.getByRole('link'));
    expect(openSpy).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');
    openSpy.mockRestore();
  });

  it('deferHighlight 透传给 CodeBlock', () => {
    render(
      <MarkdownBody deferHighlight={true}>{'```ts\nconst a\n```'}</MarkdownBody>,
    );
    expect(screen.getByTestId('codeblock').textContent).toBe('const a');
  });
});

describe('MarkdownBody 可选扩展（variant / fileContext）', () => {
  it('缺省外层类逐字不变（聊天紧凑段落规则，无 md-document）', () => {
    const { container } = render(<MarkdownBody>{'段落'}</MarkdownBody>);
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toBe(
      'md-body overflow-hidden min-w-0 [&_p]:my-0 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0',
    );
    expect(root).not.toHaveClass('md-document');
  });

  it("variant=\"document\" 带 md-document 且不套聊天紧凑段落类", () => {
    const { container } = render(<MarkdownBody variant="document">{'# 标题'}</MarkdownBody>);
    const root = container.firstElementChild as HTMLElement;
    expect(root).toHaveClass('md-body');
    expect(root).toHaveClass('md-document');
    expect(root.className).not.toContain('[&_p]:my-0');
    expect(root.className).not.toContain('[&_p:first-child]:mt-0');
  });

  describe('fileContext 覆写 img / a', () => {
    function renderWithContext(markdown: string, onOpenFile = vi.fn()) {
      const result = render(
        <MarkdownBody
          fileContext={{ workspaceId: 'w1', filePath: 'docs/a.md', onOpenFile }}
        >
          {markdown}
        </MarkdownBody>,
      );
      return { ...result, onOpenFile };
    }

    it('相对图片解析为 momo-file URL，保留 alt / title', () => {
      const { container } = renderWithContext('![图示](./img.png "标题")');
      const img = container.querySelector('img');
      expect(img).not.toBeNull();
      expect(img!.getAttribute('src')).toBe('momo-file://workspace/w1/docs/img.png');
      expect(img!.getAttribute('alt')).toBe('图示');
      expect(img!.getAttribute('title')).toBe('标题');
    });

    it('越界相对图片 / 绝对路径图片不渲染', () => {
      const out = renderWithContext('![](../../x.png)');
      expect(out.container.querySelector('img')).toBeNull();
      out.unmount();
      const abs = renderWithContext('![](/abs.png)');
      expect(abs.container.querySelector('img')).toBeNull();
    });

    it('外链 / protocol-relative / data: 图片 src 原样保留', () => {
      const remote = renderWithContext('![](https://x/y.png)');
      expect(remote.container.querySelector('img')!.getAttribute('src')).toBe(
        'https://x/y.png',
      );
      remote.unmount();
      const protoRel = renderWithContext('![](//cdn.example.com/a.png)');
      expect(protoRel.container.querySelector('img')!.getAttribute('src')).toBe(
        '//cdn.example.com/a.png',
      );
      protoRel.unmount();
      const data = renderWithContext('![](data:image/png;base64,AAAA)');
      expect(data.container.querySelector('img')!.getAttribute('src')).toBe(
        'data:image/png;base64,AAAA',
      );
    });

    it('外链点击走 SafeAnchor（window.open）', () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
      renderWithContext('[外链](https://example.com)');
      fireEvent.click(screen.getByRole('link'));
      expect(openSpy).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');
      openSpy.mockRestore();
    });

    it('# 锚点点击不调用 window.open（页内滚动不拦截）', () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
      renderWithContext('[锚](#sec)');
      fireEvent.click(screen.getByRole('link'));
      expect(openSpy).not.toHaveBeenCalled();
      openSpy.mockRestore();
    });

    it('相对链接点击调 onOpenFile 并 preventDefault', () => {
      const { onOpenFile } = renderWithContext('[相对](./other.md)');
      const link = screen.getByRole('link');
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(onOpenFile).toHaveBeenCalledWith('w1', 'docs/other.md');
    });

    it('越界相对链接点击只 preventDefault，不调 onOpenFile / window.open', () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
      const { onOpenFile } = renderWithContext('[越界](../../out.md)');
      const link = screen.getByRole('link');
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(onOpenFile).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();
      openSpy.mockRestore();
    });

    it('javascript: scheme 链接点击只 preventDefault，不调 onOpenFile / window.open', () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
      const { onOpenFile } = renderWithContext('[js](javascript:alert(1))');
      // react-markdown 默认 urlTransform 会把 javascript: 清成空 href（a 无 link role），按文本取锚点
      const link = screen.getByText('js').closest('a')!;
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(onOpenFile).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();
      openSpy.mockRestore();
    });
  });
});
