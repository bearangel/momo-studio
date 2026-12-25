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
    function renderWithContext(markdown: string, filePath = 'docs/a.md') {
      const onOpenFile = vi.fn();
      const result = render(
        <MarkdownBody
          fileContext={{ workspaceId: 'w1', filePath, onOpenFile }}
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

    it('解码后才出现危险 scheme / 协议相对路径的链接不渲染 href', () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
      const cases = [
        'javascript%3Aalert(1)',
        'file%3A%2F%2F%2Fetc%2Fpasswd',
        'some-registered-scheme%3Ax',
        '%2F%2Fevil.example',
      ];
      for (const target of cases) {
        const { onOpenFile, unmount } = renderWithContext(`[危险](${target})`);
        const anchor = screen.getByText('危险').closest('a')!;
        // urlTransform 只在原始串上做 scheme 检查；解码后才现形的危险串不能再写回 DOM
        const href = anchor.getAttribute('href');
        expect(href).toBeNull();
        const event = new MouseEvent('click', { bubbles: true, cancelable: true });
        anchor.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        expect(onOpenFile).not.toHaveBeenCalled();
        unmount();
      }
      expect(openSpy).not.toHaveBeenCalled();
      openSpy.mockRestore();
    });

    it('中文文件名相对图片单次编码（不是二次编码）', () => {
      const { container } = renderWithContext(
        '![本地图](./assets/图.png)',
        'docs/中文说明.md',
      );
      const img = container.querySelector('img');
      expect(img).not.toBeNull();
      expect(img!.getAttribute('src')).toBe(
        'momo-file://workspace/w1/docs/assets/%E5%9B%BE.png',
      );
    });

    it('中文文件名相对链接点击调 onOpenFile 并 preventDefault', () => {
      const { onOpenFile } = renderWithContext(
        '[打开其他文档](./其他文档.md)',
        'docs/中文说明.md',
      );
      const link = screen.getByText('打开其他文档').closest('a')!;
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(onOpenFile).toHaveBeenCalledWith('w1', 'docs/其他文档.md');
    });

    it('作者手写的已编码相对路径（%E5%9B%BE / %20）还原后同样解析', () => {
      const img = renderWithContext('![](./assets/%E5%9B%BE.png)', 'docs/中文说明.md');
      expect(img.container.querySelector('img')!.getAttribute('src')).toBe(
        'momo-file://workspace/w1/docs/assets/%E5%9B%BE.png',
      );
      img.unmount();
      const second = renderWithContext('[空格](./a%20b.md)', 'docs/中文说明.md');
      const link = screen.getByText('空格').closest('a')!;
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(second.onOpenFile).toHaveBeenCalledWith('w1', 'docs/a b.md');
    });

    it('编码后的越界路径解码后仍被拒（不渲染 / 不打开）', () => {
      const img = renderWithContext('![](./%2e%2e/%2e%2e/out.png)', 'docs/a.md');
      expect(img.container.querySelector('img')).toBeNull();
      img.unmount();
      const link = renderWithContext('[越界编码](./%2e%2e/%2e%2e/out.md)', 'docs/a.md');
      const anchor = screen.getByText('越界编码').closest('a')!;
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      anchor.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(link.onOpenFile).not.toHaveBeenCalled();
    });
  });

  describe('标题 slug 与 # 锚点', () => {
    it('document 变体为标题生成 slug id（中文保留、标点去除、空格转 -）', () => {
      const { container } = render(
        <MarkdownBody variant="document">
          {'# 标题\n\n## 跳转目标\n\n### Sub Title!\n\n#### snake_case-v2'}
        </MarkdownBody>,
      );
      const ids = Array.from(container.querySelectorAll('h1, h2, h3, h4')).map((h) => h.id);
      expect(ids).toEqual(['标题', '跳转目标', 'sub-title', 'snake_case-v2']);
    });

    it('重复标题按 -1 / -2 递增去重（同一文档内）', () => {
      const { container } = render(
        <MarkdownBody variant="document">{'# 同名\n\n## 同名\n\n### 同名'}</MarkdownBody>,
      );
      const ids = Array.from(container.querySelectorAll('h1, h2, h3')).map((h) => h.id);
      expect(ids).toEqual(['同名', '同名-1', '同名-2']);
    });

    it('重复 slug 与显式同名标题（A / A-1 / A）不撞 id', () => {
      const { container } = render(
        <MarkdownBody variant="document">{'# A\n\n## A-1\n\n### A'}</MarkdownBody>,
      );
      const ids = Array.from(container.querySelectorAll('h1, h2, h3')).map((h) => h.id);
      expect(ids).toEqual(['a', 'a-1', 'a-2']);
    });

    it('缺省 chat 变体标题不带 id（既有调用方 DOM 不变）', () => {
      const { container } = render(<MarkdownBody>{'# 标题'}</MarkdownBody>);
      expect(container.querySelector('h1')!.hasAttribute('id')).toBe(false);
    });

    it('只传 fileContext（variant 缺省）也生成标题 id', () => {
      const { container } = render(
        <MarkdownBody
          fileContext={{ workspaceId: 'w1', filePath: 'docs/中文说明.md', onOpenFile: vi.fn() }}
        >
          {'# 标题'}
        </MarkdownBody>,
      );
      expect(container.querySelector('h1')!.id).toBe('标题');
    });

    it('文件预览下 [跳转](#跳转目标) 的 href 原样不编码、点击不拦截也不 window.open', () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
      const { container } = render(
        <MarkdownBody
          fileContext={{ workspaceId: 'w1', filePath: 'docs/中文说明.md', onOpenFile: vi.fn() }}
        >
          {'[跳到跳转目标](#跳转目标)\n\n## 跳转目标'}
        </MarkdownBody>,
      );
      const link = screen.getByRole('link');
      expect(link.getAttribute('href')).toBe('#跳转目标');
      expect(container.querySelector('h2')!.id).toBe('跳转目标');
      // 锚点按浏览器口径解码 fragment 后能命中目标标题（原生锚点滚动的回归锁）
      const anchor = link as HTMLAnchorElement;
      const hash = new URL(anchor.href).hash;
      expect(document.getElementById(decodeURIComponent(hash.slice(1)))).toBe(
        container.querySelector('h2'),
      );
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(openSpy).not.toHaveBeenCalled();
      openSpy.mockRestore();
    });

    it('已编码的 # 锚点 fragment 解码后同样命中标题 id', () => {
      const { container } = render(
        <MarkdownBody
          fileContext={{ workspaceId: 'w1', filePath: 'docs/中文说明.md', onOpenFile: vi.fn() }}
        >
          {'[已编码](#%E8%B7%B3%E8%BD%AC%E7%9B%AE%E6%A0%87)\n\n## 跳转目标'}
        </MarkdownBody>,
      );
      expect(screen.getByRole('link').getAttribute('href')).toBe('#跳转目标');
      expect(container.querySelector('h2')!.id).toBe('跳转目标');
    });
  });
});
