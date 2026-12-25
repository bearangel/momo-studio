// renderer/src/lib/momo-file-url.ts
//
// momo-file:// URL 构造器单源（设计 2026-12-25 文件模块优化 §5.7）。
// 与主进程 electron/src/main/files/protocol.ts 同值（契约测试比对）：
//   `momo-file://workspace/<workspaceId>/<段1>/<段2>/…`
// 相对路径按 '/' 切段、丢弃空段与 '.'、逐段 encodeURIComponent 后拼接；
// 主进程逐段 decode 后会再次拒绝空段 / '.' / '..' / 反斜杠 / NUL。

/** 协议 scheme 常量（与主进程 protocol.ts 的 MOMO_FILE_SCHEME 同值，契约测试比对） */
export const MOMO_FILE_SCHEME = 'momo-file';

/** URL host 恒为字面 `workspace`（与主进程 protocol.ts 的 MOMO_FILE_HOST 同值，契约测试比对） */
export const MOMO_FILE_HOST = 'workspace';

/** 相对路径按 '/' 切段、丢弃空段与 '.'、逐段 encodeURIComponent 后拼在 `momo-file://workspace/<workspaceId>/` 之后 */
export function momoFileUrl(workspaceId: string, relPath: string): string {
  const segments = relPath
    .split('/')
    .filter((seg) => seg !== '' && seg !== '.')
    .map((seg) => encodeURIComponent(seg));
  return `${MOMO_FILE_SCHEME}://${MOMO_FILE_HOST}/${workspaceId}/${segments.join('/')}`;
}
