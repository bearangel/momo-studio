// renderer/src/components/editor/PreviewPane.tsx
//
// 预览分发（设计 2026-12-25 文件模块优化 §5.10）：
// 按 tab.previewKind 分发 markdown / html / svg / image；其它返回 null。
import type { EditorTab } from '../../stores/editor.store';
import { MarkdownPreview } from './MarkdownPreview';
import { HtmlPreview } from './HtmlPreview';
import { SvgPreview } from './SvgPreview';
import { ImagePreview } from './ImagePreview';

export function PreviewPane(props: {
  workspaceId: string;
  tab: EditorTab;
  reloadKey: number;
  onOpenFile: (workspaceId: string, relPath: string) => void;
}): JSX.Element | null {
  const { workspaceId, tab, reloadKey, onOpenFile } = props;
  let body: JSX.Element | null;
  switch (tab.previewKind) {
    case 'markdown':
      body = (
        <MarkdownPreview
          workspaceId={workspaceId}
          filePath={tab.filePath}
          content={tab.content}
          onOpenFile={onOpenFile}
        />
      );
      break;
    case 'html':
      body = <HtmlPreview workspaceId={workspaceId} filePath={tab.filePath} reloadKey={reloadKey} />;
      break;
    case 'svg':
      body = <SvgPreview content={tab.content} filePath={tab.filePath} />;
      break;
    case 'image':
      body = <ImagePreview workspaceId={workspaceId} filePath={tab.filePath} />;
      break;
    default:
      return null;
  }
  return (
    <div data-testid="preview-pane" className="flex-1 min-h-0 flex flex-col">
      {body}
    </div>
  );
}
