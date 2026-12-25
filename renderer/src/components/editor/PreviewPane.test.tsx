// renderer/src/components/editor/PreviewPane.test.tsx
//
// 预览分发测试（设计 2026-12-25 文件模块优化 §5.10）：
// 按 tab.previewKind 分发 markdown / html / svg / image；无 previewKind 返回 null。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { PreviewPane } from './PreviewPane';
import type { EditorTab } from '../../stores/editor.store';

const createObjectURL = vi.fn(() => 'blob:svg-1');
const revokeObjectURL = vi.fn();
let origCreate: typeof URL.createObjectURL;
let origRevoke: typeof URL.revokeObjectURL;

beforeEach(() => {
  origCreate = URL.createObjectURL;
  origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL;
});

afterEach(() => {
  // 先卸载组件（effect cleanup 还需要 URL.revokeObjectURL），再还原原始实现
  cleanup();
  if (origCreate === undefined) delete (URL as { createObjectURL?: unknown }).createObjectURL;
  else URL.createObjectURL = origCreate;
  if (origRevoke === undefined) delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
  else URL.revokeObjectURL = origRevoke;
});

function tabOf(partial: Partial<EditorTab> & { filePath: string }): EditorTab {
  return { content: '', dirty: false, ...partial };
}

const shared = {
  workspaceId: 'ws-1',
  reloadKey: 0,
  onOpenFile: vi.fn(),
};

describe('PreviewPane', () => {
  it('外层容器为 flex-1 min-h-0 flex flex-col', () => {
    const { container } = render(
      <PreviewPane
        {...shared}
        tab={tabOf({ filePath: 'docs/readme.md', content: '# T', previewKind: 'markdown' })}
      />,
    );
    const pane = screen.getByTestId('preview-pane');
    expect(pane.className).toContain('flex-1');
    expect(pane.className).toContain('min-h-0');
    expect(pane.className).toContain('flex-col');
    expect(container.querySelector('[data-testid="preview-pane"]')).not.toBeNull();
  });

  it('markdown → MarkdownPreview（# T 渲染 h1）', () => {
    render(
      <PreviewPane
        {...shared}
        tab={tabOf({ filePath: 'docs/readme.md', content: '# T', previewKind: 'markdown' })}
      />,
    );
    expect(screen.getByTestId('markdown-preview')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('T');
  });

  it('html → HtmlPreview（iframe + reloadKey 透传）', () => {
    render(
      <PreviewPane
        {...shared}
        reloadKey={3}
        tab={tabOf({ filePath: 'docs/page.html', content: '<p>x</p>', previewKind: 'html' })}
      />,
    );
    const iframe = screen.getByTestId('html-preview');
    expect(iframe.tagName).toBe('IFRAME');
    expect(iframe.getAttribute('data-reload-key')).toBe('3');
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('svg → SvgPreview（img blob URL）', () => {
    render(
      <PreviewPane
        {...shared}
        tab={tabOf({ filePath: 'icon.svg', content: '<svg></svg>', previewKind: 'svg' })}
      />,
    );
    const img = screen.getByRole('img');
    expect(img.getAttribute('src')).toBe('blob:svg-1');
    expect(img.getAttribute('alt')).toBe('icon.svg');
  });

  it('image → ImagePreview（img momoFileUrl）', () => {
    render(
      <PreviewPane
        {...shared}
        tab={tabOf({ filePath: 'assets/图.png', previewKind: 'image' })}
      />,
    );
    const img = screen.getByRole('img');
    expect(img.getAttribute('src')).toBe(
      'momo-file://workspace/ws-1/assets/%E5%9B%BE.png',
    );
    expect(img.getAttribute('alt')).toBe('assets/图.png');
  });

  it('无 previewKind 返回 null（container 空）', () => {
    const { container } = render(
      <PreviewPane
        {...shared}
        tab={tabOf({ filePath: 'src/index.ts', content: 'const a = 1;' })}
      />,
    );
    expect(container.firstChild).toBeNull();
    expect(container.innerHTML).toBe('');
  });
});
