// renderer/src/components/editor/MarkdownPreview.tsx
//
// Markdown 文档预览（设计 2026-12-25 文件模块优化 §5.9）：
// 渲染管线复用 MarkdownBody（variant="document" + fileContext），不新建第二套
// markdown 管线；滚动容器吃满主区，.md-document 承载 760px 列宽与文档排版。
import { useMemo } from 'react';
import { MarkdownBody } from '../im/MarkdownBody';

export function MarkdownPreview(props: {
  workspaceId: string;
  filePath: string;
  content: string;
  onOpenFile: (workspaceId: string, relPath: string) => void;
}): JSX.Element {
  const { workspaceId, filePath, content, onOpenFile } = props;
  const fileContext = useMemo(
    () => ({ workspaceId, filePath, onOpenFile }),
    [workspaceId, filePath, onOpenFile],
  );
  return (
    <div data-testid="markdown-preview" className="flex-1 min-h-0 overflow-y-auto">
      <MarkdownBody variant="document" fileContext={fileContext}>
        {content}
      </MarkdownBody>
    </div>
  );
}
