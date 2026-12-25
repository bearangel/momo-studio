// renderer/src/components/editor/SvgPreview.tsx
//
// SVG 预览（设计 2026-12-25 文件模块优化 §5.10 / §5.14）：
// 渲染自 tab.content（含未保存修改，实时）：Blob(image/svg+xml) →
// URL.createObjectURL → <img>；content 变即重建并 revoke 旧 URL，卸载 revoke。
// <img> 载入的 SVG 不执行脚本；onError → 居中失败态「SVG 无法显示」+ 路径。
import { useEffect, useState } from 'react';
import { Image } from 'lucide-react';

export function SvgPreview(props: { content: string; filePath: string }): JSX.Element {
  const { content, filePath } = props;
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    const objectUrl = URL.createObjectURL(new Blob([content], { type: 'image/svg+xml' }));
    setUrl(objectUrl);
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [content]);

  return (
    <div
      data-testid="svg-preview"
      className="flex-1 flex min-h-0 items-center justify-center overflow-auto p-6 bg-canvas"
    >
      {failed ? (
        <div className="max-w-[380px] px-6 text-center">
          <div className="text-tertiary mb-3 flex justify-center">
            <Image size={40} strokeWidth={1.75} aria-hidden />
          </div>
          <div className="text-sm font-semibold mb-1.5">SVG 无法显示</div>
          <div className="text-xs font-mono text-tertiary break-all">{filePath}</div>
        </div>
      ) : (
        url !== null && (
          <img
            src={url}
            alt={filePath}
            className="max-w-full max-h-full object-contain"
            onError={() => setFailed(true)}
          />
        )
      )}
    </div>
  );
}
