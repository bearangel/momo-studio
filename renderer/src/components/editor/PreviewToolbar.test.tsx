// renderer/src/components/editor/PreviewToolbar.test.tsx
// 预览工具栏（设计 2026-12-25 文件模块优化 §5.11 / §5.14）：
// 最右恒为「预览 / 源码」Segmented；HTML 预览态左侧依次为 dirty 提示（可选）→ 刷新 IconButton；
// md / svg / 源码态左侧为空；定值类名与 DOM 顺序锁。
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { PreviewToolbar } from './PreviewToolbar';
import type { TabView } from '../../stores/editor.store';

function renderToolbar(overrides?: {
  view?: TabView;
  previewKind?: 'markdown' | 'html' | 'svg';
  dirty?: boolean;
  onViewChange?: (view: TabView) => void;
  onReload?: () => void;
}) {
  const props = {
    view: (overrides?.view ?? 'preview') as TabView,
    previewKind: overrides?.previewKind ?? 'html',
    dirty: overrides?.dirty ?? false,
    onViewChange: overrides?.onViewChange ?? vi.fn(),
    onReload: overrides?.onReload ?? vi.fn(),
  };
  const result = render(<PreviewToolbar {...props} />);
  return { ...props, result };
}

describe('PreviewToolbar', () => {
  it('容器定值：高 40px / px-3 / 整组靠右 justify-end / gap-2 / 顶边与底色', () => {
    renderToolbar({ previewKind: 'markdown', view: 'preview' });
    const toolbar = screen.getByTestId('preview-toolbar');
    for (const cls of [
      'flex',
      'h-10',
      'shrink-0',
      'items-center',
      'justify-end',
      'gap-2',
      'border-b',
      'border-subtle',
      'bg-surface-1',
      'px-3',
    ]) {
      expect(toolbar).toHaveClass(cls);
    }
  });

  it('渲染「预览」「源码」两个 radio：点击各自调用 onViewChange', () => {
    const onViewChange = vi.fn();
    renderToolbar({ previewKind: 'markdown', view: 'preview', onViewChange });
    const previewRadio = screen.getByRole('radio', { name: '预览' });
    const sourceRadio = screen.getByRole('radio', { name: '源码' });
    expect(previewRadio).toHaveAttribute('aria-checked', 'true');
    expect(sourceRadio).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(sourceRadio);
    expect(onViewChange).toHaveBeenLastCalledWith('source');
    fireEvent.click(previewRadio);
    expect(onViewChange).toHaveBeenLastCalledWith('preview');
  });

  it('Segmented 带 aria-label「视图切换」且恒为工具栏最后一个子元素', () => {
    renderToolbar({ previewKind: 'markdown', view: 'source', dirty: true });
    const toolbar = screen.getByTestId('preview-toolbar');
    const radiogroup = screen.getByRole('radiogroup', { name: '视图切换' });
    expect(toolbar.lastElementChild).toBe(radiogroup);
  });

  it('HTML 预览态 dirty=true：显示未保存提示 + 刷新按钮，DOM 顺序为 提示 → 刷新 → Segmented', () => {
    const onReload = vi.fn();
    renderToolbar({ previewKind: 'html', view: 'preview', dirty: true, onReload });
    const hint = screen.getByTestId('html-preview-dirty-hint');
    expect(hint).toHaveTextContent('有未保存的修改，预览的是磁盘上的版本');
    expect(hint).toHaveClass('text-xs', 'leading-4', 'text-status-warning');
    expect(hint.querySelector('svg')).toBeNull();

    const refresh = screen.getByRole('button', { name: '刷新预览' });
    expect(refresh).toHaveClass('h-7', 'w-7', 'shrink-0', 'rounded-md', 'text-secondary');
    const icon = refresh.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon).toHaveAttribute('width', '16');
    expect(icon).toHaveAttribute('height', '16');
    expect(icon).toHaveAttribute('stroke-width', '1.75');
    expect(icon).toHaveAttribute('aria-hidden', 'true');

    fireEvent.click(refresh);
    expect(onReload).toHaveBeenCalledTimes(1);

    const toolbar = screen.getByTestId('preview-toolbar');
    const radiogroup = screen.getByRole('radiogroup', { name: '视图切换' });
    expect(Array.from(toolbar.children)).toEqual([hint, refresh, radiogroup]);
    expect(toolbar.lastElementChild).toBe(radiogroup);
  });

  it('HTML 预览态 dirty=false：无提示，但有刷新按钮，顺序为 刷新 → Segmented', () => {
    renderToolbar({ previewKind: 'html', view: 'preview', dirty: false });
    expect(screen.queryByTestId('html-preview-dirty-hint')).not.toBeInTheDocument();
    const refresh = screen.getByRole('button', { name: '刷新预览' });
    const toolbar = screen.getByTestId('preview-toolbar');
    const radiogroup = screen.getByRole('radiogroup', { name: '视图切换' });
    expect(Array.from(toolbar.children)).toEqual([refresh, radiogroup]);
  });

  it('HTML 源码态：无刷新按钮、无提示，只剩最右 Segmented', () => {
    renderToolbar({ previewKind: 'html', view: 'source', dirty: true });
    expect(screen.queryByRole('button', { name: '刷新预览' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('html-preview-dirty-hint')).not.toBeInTheDocument();
    const toolbar = screen.getByTestId('preview-toolbar');
    const radiogroup = screen.getByRole('radiogroup', { name: '视图切换' });
    expect(Array.from(toolbar.children)).toEqual([radiogroup]);
    expect(toolbar.lastElementChild).toBe(radiogroup);
  });

  it('markdown 预览态（即使 dirty=true）：无刷新按钮、无提示，只剩最右 Segmented', () => {
    renderToolbar({ previewKind: 'markdown', view: 'preview', dirty: true });
    expect(screen.queryByRole('button', { name: '刷新预览' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('html-preview-dirty-hint')).not.toBeInTheDocument();
    const toolbar = screen.getByTestId('preview-toolbar');
    const radiogroup = screen.getByRole('radiogroup', { name: '视图切换' });
    expect(Array.from(toolbar.children)).toEqual([radiogroup]);
  });

  it('svg 预览态（即使 dirty=true）：无刷新按钮、无提示，只剩最右 Segmented', () => {
    renderToolbar({ previewKind: 'svg', view: 'preview', dirty: true });
    expect(screen.queryByRole('button', { name: '刷新预览' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('html-preview-dirty-hint')).not.toBeInTheDocument();
    const toolbar = screen.getByTestId('preview-toolbar');
    const radiogroup = screen.getByRole('radiogroup', { name: '视图切换' });
    expect(Array.from(toolbar.children)).toEqual([radiogroup]);
  });
});
