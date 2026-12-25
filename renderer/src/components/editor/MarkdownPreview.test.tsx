// renderer/src/components/editor/MarkdownPreview.test.tsx
//
// Markdown 文档预览测试（设计 2026-12-25 文件模块优化 §5.9）：
// 渲染管线复用 MarkdownBody（variant="document" + fileContext），
// 标题 / 粗体 / .md-document 类 / 相对图片解析 / 相对链接打开。
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MarkdownPreview } from './MarkdownPreview';

vi.mock('../im/CodeBlock', () => ({
  CodeBlock: ({ code, lang }: { code: string; lang: string }) => (
    <div data-testid="codeblock" data-lang={lang}>
      {code}
    </div>
  ),
}));

describe('MarkdownPreview', () => {
  it('渲染标题 / 粗体并带 .md-document 文档排版类', () => {
    const { container } = render(
      <MarkdownPreview
        workspaceId="w1"
        filePath="docs/readme.md"
        content={'# 标题\n\n**粗体**'}
        onOpenFile={vi.fn()}
      />,
    );
    expect(screen.getByTestId('markdown-preview')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('标题');
    expect(screen.getByText('粗体').tagName).toBe('STRONG');
    expect(container.querySelector('.md-document')).not.toBeNull();
    expect(container.querySelector('.md-body')).not.toBeNull();
  });

  it('相对图片按 filePath 所在目录解析为 momo-file URL', () => {
    const { container } = render(
      <MarkdownPreview
        workspaceId="w1"
        filePath="docs/readme.md"
        content={'![图](./img.png)'}
        onOpenFile={vi.fn()}
      />,
    );
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe('momo-file://workspace/w1/docs/img.png');
  });

  it('越界相对图片不渲染、相对链接点击走 onOpenFile', () => {
    const onOpenFile = vi.fn();
    const { container } = render(
      <MarkdownPreview
        workspaceId="w1"
        filePath="docs/readme.md"
        content={'![](../../x.png)\n\n[另一篇](./other.md)'}
        onOpenFile={onOpenFile}
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    const link = screen.getByRole('link');
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(onOpenFile).toHaveBeenCalledWith('w1', 'docs/other.md');
  });

  it('代码块走 CodeBlock', () => {
    render(
      <MarkdownPreview
        workspaceId="w1"
        filePath="docs/readme.md"
        content={'```ts\nconst a = 1\n```'}
        onOpenFile={vi.fn()}
      />,
    );
    expect(screen.getByTestId('codeblock').dataset.lang).toBe('ts');
  });

  it('中文文件名相对图片单次编码、相对链接走 onOpenFile', () => {
    const onOpenFile = vi.fn();
    const { container } = render(
      <MarkdownPreview
        workspaceId="w1"
        filePath="docs/中文说明.md"
        content={'![本地图](./assets/图.png)\n\n[打开其他文档](./其他文档.md)'}
        onOpenFile={onOpenFile}
      />,
    );
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe(
      'momo-file://workspace/w1/docs/assets/%E5%9B%BE.png',
    );
    const link = screen.getByRole('link');
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(onOpenFile).toHaveBeenCalledWith('w1', 'docs/其他文档.md');
  });

  it('标题带 slug id，页内锚点 href 不编码且点击不 window.open', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const { container } = render(
      <MarkdownPreview
        workspaceId="w1"
        filePath="docs/中文说明.md"
        content={'[跳到跳转目标](#跳转目标)\n\n## 跳转目标'}
        onOpenFile={vi.fn()}
      />,
    );
    expect(container.querySelector('h2')!.id).toBe('跳转目标');
    const link = screen.getByRole('link');
    expect(link.getAttribute('href')).toBe('#跳转目标');
    fireEvent.click(link);
    expect(openSpy).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });
});
