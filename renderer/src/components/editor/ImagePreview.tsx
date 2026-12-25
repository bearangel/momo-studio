// renderer/src/components/editor/ImagePreview.tsx
//
// 图片预览（设计 2026-12-25 文件模块优化 §5.10 / §5.14）：
// <img src={momoFileUrl(workspaceId, filePath)}>，小图按原尺寸居中不放大；
// 无工具栏；onError → 居中失败态「图片无法加载」+ 路径。
import { useEffect, useState } from 'react';
import { ImageOff } from 'lucide-react';
import { momoFileUrl } from '../../lib/momo-file-url';

export function ImagePreview(props: {
  workspaceId: string;
  filePath: string;
}): JSX.Element {
  const { workspaceId, filePath } = props;
  const [failed, setFailed] = useState(false);

  // 同一实例被复用到另一张图片（切换图片 tab 而 PreviewPane 未加 key 时）也必须复位失败态
  useEffect(() => {
    setFailed(false);
  }, [workspaceId, filePath]);

  return (
    <div
      data-testid="image-preview"
      className="flex-1 flex min-h-0 items-center justify-center overflow-auto p-6 bg-canvas"
    >
      {failed ? (
        <div className="max-w-[380px] px-6 text-center">
          <div className="text-tertiary mb-3 flex justify-center">
            <ImageOff size={40} strokeWidth={1.75} aria-hidden />
          </div>
          <div className="text-sm font-semibold mb-1.5">图片无法加载</div>
          <div className="text-xs font-mono text-tertiary break-all">{filePath}</div>
        </div>
      ) : (
        <img
          src={momoFileUrl(workspaceId, filePath)}
          alt={filePath}
          onError={() => setFailed(true)}
          className="max-w-full max-h-full object-contain"
        />
      )}
    </div>
  );
}
