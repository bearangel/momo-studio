// electron/src/main/window-preview-nav.ts
//
// 子 frame 导航闸纯函数（设计 2026-12-25 §5.7 / §5.13）。
//
// 预览上下文 = 被导航 frame 自身或其父链上任一 frame 的当前文档是
// `momo-file://workspace/…`（覆盖 HTML 预览页自建的嵌套 iframe：其自身
// 可能还是 about:blank，但父链里有预览 frame）。非预览上下文（插件面板
// 等其它 iframe）不介入，返回 true。
//
// 预览上下文内只放行目标 `momo-file://workspace/<workspaceId>/<路径…>`
// 且末段扩展名 `.html` / `.htm`（大小写不敏感）；外链、其它 scheme、
// 非 html 扩展、非法路径形态一律拒。叶子纯函数：零 electron / 零 import。

/** 预览上下文前缀（momo-file:// 协议 URL 的固定形态） */
export const PREVIEW_CONTEXT_PREFIX = 'momo-file://workspace/';

/**
 * 目标 URL 是否为允许在预览上下文内导航的 momo-file 工作空间 HTML：
 * 逐段解码校验（同 files/protocol.ts 的段防御）：非法 percent / 空段 /
 * `.` / `..` / 编码斜杠 / 反斜杠 / NUL 拒；至少 2 段（workspaceId + 路径）；
 * 末段扩展名 `.html` / `.htm`（大小写不敏感）。
 */
function isAllowedPreviewTarget(targetUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'momo-file:') return false;
  if (parsed.host !== 'workspace') return false;
  if (!parsed.pathname.startsWith('/')) return false;
  const raw = parsed.pathname.slice(1);
  if (raw === '') return false;
  const segments: string[] = [];
  for (const rawSeg of raw.split('/')) {
    if (rawSeg === '') return false; // 空段（// 或结尾 /）
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return false; // 非法 percent-encoding
    }
    if (decoded === '' || decoded === '.' || decoded === '..') return false;
    if (decoded.includes('/')) return false; // 编码斜杠（`%2F`）不得制造段边界
    if (decoded.includes('\\')) return false; // Windows 分隔符注入
    if (decoded.includes('\0')) return false;
    segments.push(decoded);
  }
  if (segments.length < 2) return false; // workspaceId + 至少一个路径段
  const last = segments[segments.length - 1] as string;
  const lower = last.toLowerCase();
  return lower.endsWith('.html') || lower.endsWith('.htm');
}

/**
 * 子 frame 导航闸判定。
 *
 * - 非预览上下文（ancestorUrls 无一条以 PREVIEW_CONTEXT_PREFIX 开头）→ true（不介入）。
 * - 预览上下文内：仅放行 momo-file://workspace/<id>/… 且末段扩展名
 *   .html / .htm（大小写不敏感）的目标；其余一律 false。
 *
 * @param ancestorUrls 被导航 frame 及其父链的当前 URL（frame.url 可能抛错的由调用方跳过）
 * @param targetUrl    本次导航的目标 URL
 */
export function isAllowedPreviewNavigation(
  ancestorUrls: readonly string[],
  targetUrl: string,
): boolean {
  const inPreviewContext = ancestorUrls.some((u) => u.startsWith(PREVIEW_CONTEXT_PREFIX));
  if (!inPreviewContext) return true;
  return isAllowedPreviewTarget(targetUrl);
}
