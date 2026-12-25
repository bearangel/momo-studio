// renderer/src/lib/preview-kind.ts
//
// 文件预览类型单源（设计 2026-12-25 文件模块优化 §5.5）。
// 纯函数、零依赖：previewKindOf(filePath) 只按末段文件名的扩展名（转小写）判定，
// 普通文本 / 其它扩展名返回 undefined（走现有 Monaco 源码视图）。

/** 支持预览的类型（markdown / html / svg / image） */
export type PreviewKind = 'markdown' | 'html' | 'svg' | 'image';

/** 图片预览扩展名集合（小写、不含点）。与主进程 electron/src/main/files/ipc.handlers.ts
 *  的 IMAGE_EXTENSIONS 同序同值（契约测试比对）——主进程按它分流，不读图片内容。 */
export const IMAGE_EXTENSIONS: readonly string[] = [
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'avif',
];

/** 取末段文件名、最后一个 '.' 之后的 lowercase（dot 下标 ≤ 0 视为无扩展名） */
function extensionOf(filePath: string): string | undefined {
  const base = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return undefined;
  return base.slice(dot + 1).toLowerCase();
}

/** 扩展名 → PreviewKind；未命中返回 undefined（设计 §5.5 表） */
export function previewKindOf(filePath: string): PreviewKind | undefined {
  const ext = extensionOf(filePath);
  if (ext === undefined) return undefined;
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (ext === 'svg') return 'svg';
  if (IMAGE_EXTENSIONS.includes(ext)) return 'image';
  return undefined;
}
