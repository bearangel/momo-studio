// electron/src/main/files/protocol.ts
//
// momo-file:// 只读工作空间文件协议（设计 2026-12-25 §5.7 / §5.13）。
//
// `momo-file://workspace/<workspaceId>/<段1>/<段2>/…` → 该工作空间内白名单
// 静态文件（HTML 预览 iframe、Markdown 相对图片、图片预览共用）。
//
// 安全边界：
//   - 仅 GET / HEAD；只读、无 Range、无写入
//   - 逐段 decode 拒绝非法 percent / 空段 / `.` / `..` / 反斜杠 / NUL
//   - 路径囚禁复用与 file:* IPC 同一份 WorkspaceFS.assertInWorkspace
//     （字符串边界 + 符号链接锚点 + .git 保护）——本模块不自己判边界
//   - 扩展名白名单（MIME_BY_EXT）；未命中 415
//   - 单文件 ≤ 50 MiB（先 stat 再读，超限 413 不读内容）
//   - 响应头固定 nosniff + no-store；仅 .js / .mjs 与四个字体扩展名带
//     Access-Control-Allow-Origin: *（ES 模块与 @font-face 的 CORS 模式所需），
//     其余不带——沙箱页面的 fetch / XHR / JSON 模块导入照旧被 CORS 挡
// protocol 经结构性注入（ProtocolLike）——单测零 Electron import，照 plugin/protocol.ts。
import fs from 'node:fs';
import path from 'node:path';
import { WorkspaceFS } from './workspace-fs';
import { getWorkspaceFs } from './ipc.handlers';

/** 协议 scheme 常量（boot registerSchemesAsPrivileged 与 renderer 构造器契约） */
export const MOMO_FILE_SCHEME = 'momo-file';

/** URL host 恒为字面 `workspace` */
export const MOMO_FILE_HOST = 'workspace';

/** 单文件读取上限：50 MiB（超过 → 413，不读内容） */
export const FILE_PROTOCOL_MAX_BYTES = 50 * 1024 * 1024;

/** 静态资源 MIME 白名单（设计 §5.7 表逐项；未命中 → 415） */
export const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

/** 带 CORS 头的扩展名作用域（ES 模块脚本 + 四个字体扩展名） */
export const CORS_ALLOW_EXTS: ReadonlySet<string> = new Set([
  '.js',
  '.mjs',
  '.woff2',
  '.woff',
  '.ttf',
  '.otf',
]);

/** electron protocol 的结构性子集（注入——生产传 electron protocol，测试传桩） */
export interface ProtocolLike {
  handle(
    scheme: string,
    handler: (request: { url: string; method?: string }) => Response | Promise<Response>,
  ): void;
}

/**
 * 逐段解码 pathname 并做路径防御（纵深防御：standard scheme 已先归一 `.` / `..`）。
 * 安全时返回解码后的段数组（首段 = workspaceId）；任何异常形态返回 null → 403。
 */
function decodeSegments(rawPathname: string): string[] | null {
  if (!rawPathname.startsWith('/')) return null;
  const raw = rawPathname.slice(1);
  if (raw === '') return null;
  const out: string[] = [];
  for (const rawSeg of raw.split('/')) {
    if (rawSeg === '') return null; // 空段（// 或结尾 /）
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return null; // 非法 percent-encoding
    }
    if (decoded === '' || decoded === '.' || decoded === '..') return null;
    if (decoded.includes('/')) return null; // 编码斜杠（`%2F`）不得制造段边界
    if (decoded.includes('\\')) return null; // Windows 分隔符注入
    if (decoded.includes('\0')) return null;
    out.push(decoded);
  }
  return out;
}

/**
 * 注册 momo-file:// handler。deps.workspaceDir 注入即完全接管工作空间目录解析
 * （测试用；生产缺省走与 file:* IPC 同一份 getWorkspaceFs / fsCache）。
 */
export function registerFilePreviewProtocol(
  protocol: ProtocolLike,
  deps: { workspaceDir?: (workspaceId: string) => string | null } = {},
): void {
  protocol.handle(MOMO_FILE_SCHEME, async (request) => {
    // 1) 方法：仅 GET / HEAD（缺省按 GET）
    const method = request.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('momo-file 仅支持 GET / HEAD', { status: 405 });
    }

    // 2) URL 解析
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return new Response('非法 momo-file URL', { status: 403 });
    }

    // 3) host 恒为 workspace
    if (parsed.host !== MOMO_FILE_HOST) {
      return new Response('momo-file URL host 非法', { status: 403 });
    }

    // 4) 逐段 decode + 段数 ≥ 2（workspaceId + 至少一个路径段）
    const segments = decodeSegments(parsed.pathname);
    if (!segments || segments.length < 2) {
      return new Response('momo-file 拒绝非法路径', { status: 403 });
    }
    const workspaceId = segments[0] as string;
    const relPath = segments.slice(1).join('/');

    // 5) 工作空间解析（注入优先；生产走 getWorkspaceFs，未知 workspace 抛错 → 404）
    let wsFs: WorkspaceFS;
    if (deps.workspaceDir) {
      let dir: string | null;
      try {
        dir = deps.workspaceDir(workspaceId);
      } catch {
        dir = null;
      }
      if (!dir) return new Response('工作空间不存在', { status: 404 });
      wsFs = new WorkspaceFS(dir);
    } else {
      try {
        wsFs = getWorkspaceFs(workspaceId);
      } catch {
        return new Response('工作空间不存在', { status: 404 });
      }
    }

    // 6) 路径囚禁：字符串边界 + 符号链接锚点 + .git 保护（复用 WorkspaceFS）
    let absPath: string;
    try {
      absPath = wsFs.assertInWorkspace(relPath);
    } catch {
      return new Response('momo-file 拒绝访问该路径', { status: 403 });
    }

    // 7) 扩展名 MIME 白名单
    const ext = path.extname(absPath).toLowerCase();
    const contentType = MIME_BY_EXT[ext];
    if (contentType === undefined) {
      return new Response('momo-file 不支持的文件类型', { status: 415 });
    }

    // 8) stat：缺失 / 非常规文件 → 404；超过 50 MiB → 413（不读内容）
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(absPath);
    } catch {
      return new Response('文件不存在', { status: 404 });
    }
    if (!stat.isFile()) {
      return new Response('非文件目标', { status: 404 });
    }
    if (stat.size > FILE_PROTOCOL_MAX_BYTES) {
      return new Response('文件大小超过上限（50 MiB）', { status: 413 });
    }

    const headers: Record<string, string> = {
      'Content-Type': contentType,
      // HEAD 只能取 stat 的磁盘字节数：proxy 模式下可能是密文 / 填充长度，
      // GET 会在走内容通道解密后以实际读到的字节数回填
      'Content-Length': String(stat.size),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    };
    if (CORS_ALLOW_EXTS.has(ext)) {
      headers['Access-Control-Allow-Origin'] = '*';
    }

    // 9) HEAD 无 body；GET 经 WorkspaceFS 内容通道读文件
    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }
    let body: Buffer;
    try {
      // 必须走 wsFs.readFile（内容通道）：proxy 模式由 FileIoService / 桥代理解密；
      // direct + strict 读到 E-SafeNet 密文硬失败（EENCRYPTED），绝不把密文当静态资源吐出
      body = await wsFs.readFile(relPath);
    } catch (err) {
      const code =
        err !== null && typeof err === 'object' && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
      // 区分「文件不存在」（竞态删除等）与读取失败：EENCRYPTED 拒绝吐密文，
      // 其它读取错误不伪装成 404
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return new Response('文件不存在', { status: 404 });
      }
      if (code === 'EENCRYPTED') {
        return new Response('文件为加密格式，无法读取', { status: 403 });
      }
      return new Response('文件读取失败', { status: 500 });
    }
    // stat 与 read 之间文件可能增长：以实际读到的长度复核上限
    if (body.byteLength > FILE_PROTOCOL_MAX_BYTES) {
      return new Response('文件大小超过上限（50 MiB）', { status: 413 });
    }
    headers['Content-Length'] = String(body.byteLength);
    return new Response(body, { status: 200, headers });
  });
}
