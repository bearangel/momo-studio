// renderer/src/components/editor/PreviewToolbar.tsx
//
// 预览工具栏（设计 2026-12-25 文件模块优化 §5.11 / §5.14 定值）：
// 整组靠右（justify-end）、gap-2（8px），最右端恒为「预览 / 源码」Segmented；
// Segmented 左侧仅 HTML 预览态出现：dirty 提示（可选）→ 刷新 IconButton。
import { RotateCw } from 'lucide-react';
import type { TabView } from '../../stores/editor.store';
import { IconButton } from '../ui/IconButton';
import { Segmented } from '../ui/Segmented';

export function PreviewToolbar(props: {
  view: TabView;
  previewKind: 'markdown' | 'html' | 'svg';
  dirty: boolean;
  onViewChange: (view: TabView) => void;
  onReload: () => void;
}): JSX.Element {
  const { view, previewKind, dirty, onViewChange, onReload } = props;
  const showHtmlActions = previewKind === 'html' && view === 'preview';

  return (
    <div
      data-testid="preview-toolbar"
      className="flex h-10 shrink-0 items-center justify-end gap-2 border-b border-subtle bg-surface-1 px-3"
    >
      {showHtmlActions && (
        <>
          {dirty && (
            <span
              data-testid="html-preview-dirty-hint"
              className="text-xs leading-4 text-status-warning"
            >
              有未保存的修改，预览的是磁盘上的版本
            </span>
          )}
          <IconButton
            aria-label="刷新预览"
            size="sm"
            className="h-7 w-7 shrink-0"
            onClick={onReload}
          >
            <RotateCw size={16} strokeWidth={1.75} aria-hidden />
          </IconButton>
        </>
      )}
      <Segmented<'preview' | 'source'>
        aria-label="视图切换"
        options={[
          { value: 'preview', label: '预览' },
          { value: 'source', label: '源码' },
        ]}
        value={view}
        onChange={onViewChange}
      />
    </div>
  );
}
