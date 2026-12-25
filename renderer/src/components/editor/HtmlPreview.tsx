// renderer/src/components/editor/HtmlPreview.tsx
//
// HTML 沙箱预览（设计 2026-12-25 文件模块优化 §5.8）：
// iframe 经 momo-file 协议加载工作空间内文件，sandbox 恒为写死的 'allow-scripts'
// （不含 allow-same-origin / allow-popups / allow-forms / allow-modals /
// allow-downloads / allow-top-navigation）；reloadKey 作 React key 重建 iframe。
import { momoFileUrl } from '../../lib/momo-file-url';

export function HtmlPreview(props: {
  workspaceId: string;
  filePath: string;
  reloadKey: number;
}): JSX.Element {
  const { workspaceId, filePath, reloadKey } = props;
  return (
    <iframe
      key={reloadKey}
      data-testid="html-preview"
      data-reload-key={reloadKey}
      sandbox="allow-scripts"
      src={momoFileUrl(workspaceId, filePath)}
      title={filePath}
      className="h-full w-full border-0"
    />
  );
}
