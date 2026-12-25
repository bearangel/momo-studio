// electron/tests/files/protocol.test.ts
//
// momo-file:// 只读工作空间文件协议测试（设计 2026-12-25 §5.7 / §5.13）：
// - 真实临时目录作 workspace（不 mock WorkspaceFS：符号链接逃逸 / .git 保护走真实逻辑）
// - deps.workspaceDir 注入（同 asset-read-ipc.ts 的 setAssetReadDeps 先例；测试零 DB）
// - 覆盖 URL 校验顺序、MIME 白名单、CORS 作用域、大小上限、HEAD、源码接线契约
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CORS_ALLOW_EXTS,
  FILE_PROTOCOL_MAX_BYTES,
  MIME_BY_EXT,
  MOMO_FILE_HOST,
  MOMO_FILE_SCHEME,
  registerFilePreviewProtocol,
  type ProtocolLike,
} from '../../src/main/files/protocol';
import { setDefaultContentIo } from '../../src/main/files/workspace-fs';
import { FileIoError } from '../../src/main/files/file-io/types';

// protocol 默认路径静态引用 ipc.handlers（其顶层 import electron）——测试里桩掉 electron，
// 不让 Electron 主进程模块在纯 Node 测试进程里求值。
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn() },
}));

const WS_ID = 'ws-1';
const INDEX_HTML = '<!doctype html><h1>hello</h1>';
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** E-SafeNet 加密容器头（与 tests/files/workspace-fs-content-io.test.ts 同源） */
const CIPHER_HEAD = Buffer.from(
  '62142365DA00260100000001452D536166654E65740000004C4F434B',
  'hex',
);

let tmpRoot: string;
let wsDir: string;
let outsideDir: string;

type Handler = (request: { url: string; method?: string }) => Response | Promise<Response>;

/** 注册一次协议并直接调用捕获到的 handler（deps.workspaceDir 注入临时目录） */
function call(url: string, method = 'GET'): Promise<Response> {
  let h: Handler | undefined;
  const stub: ProtocolLike = {
    handle: (_scheme, fn) => {
      h = fn;
    },
  };
  registerFilePreviewProtocol(stub, {
    workspaceDir: (id) => (id === WS_ID ? wsDir : null),
  });
  if (!h) throw new Error('handler 未注册');
  return Promise.resolve(h({ url, method }));
}

function writeWsFile(rel: string, content: string | Buffer): void {
  const abs = path.join(wsDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-file-proto-'));
  wsDir = path.join(tmpRoot, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });

  writeWsFile('index.html', INDEX_HTML);
  writeWsFile('app.js', 'console.log("app");');
  writeWsFile('app.mjs', 'export const x = 1;');
  writeWsFile('data.json', '{"ok":true}');
  writeWsFile('img.png', PNG_BYTES);
  writeWsFile('style.css', 'body { color: red; }');
  writeWsFile('font.woff2', Buffer.from([0x77, 0x4f, 0x46, 0x32]));
  writeWsFile('中文 页.html', '<p>中文</p>');
  writeWsFile('a#b?c.png', PNG_BYTES);
  writeWsFile('big.bin', 'binary');
  writeWsFile('enc.png', CIPHER_HEAD);
  writeWsFile('sub/page.html', '<p>nested</p>');
  writeWsFile('.git/config', '[core]\n\trepositoryformatversion = 0\n');
  // 目录：带白名单扩展名，才能走到 stat → 「非普通文件 → 404」
  fs.mkdirSync(path.join(wsDir, 'folder.html'));
  // > 50 MiB 稀疏文件（只 stat 不读内容；扩展名须在白名单内才能到大小检查）
  const bigFd = fs.openSync(path.join(wsDir, 'big.png'), 'w');
  fs.ftruncateSync(bigFd, FILE_PROTOCOL_MAX_BYTES + 1);
  fs.closeSync(bigFd);
  // 指向 workspace 外的符号链接：文件级 + 目录级
  outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsidePng = path.join(outsideDir, 'secret.png');
  fs.writeFileSync(outsidePng, PNG_BYTES);
  fs.writeFileSync(path.join(outsideDir, 'secret.html'), '<p>secret</p>');
  fs.symlinkSync(outsidePng, path.join(wsDir, 'link.png'));
  fs.symlinkSync(outsideDir, path.join(wsDir, 'linkdir'));
});

afterEach(() => {
  setDefaultContentIo(null);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('常量与契约', () => {
  it('常量与设计 §5.7 逐项一致（scheme / host / 上限 / 16 行 MIME 表 / CORS 集）', () => {
    expect(MOMO_FILE_SCHEME).toBe('momo-file');
    expect(MOMO_FILE_HOST).toBe('workspace');
    expect(FILE_PROTOCOL_MAX_BYTES).toBe(50 * 1024 * 1024);
    expect(MIME_BY_EXT).toEqual({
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
    });
    expect([...CORS_ALLOW_EXTS].sort()).toEqual(['.js', '.mjs', '.otf', '.ttf', '.woff', '.woff2']);
  });

  it('注册 scheme = momo-file', () => {
    let scheme: string | undefined;
    registerFilePreviewProtocol(
      {
        handle: (s) => {
          scheme = s;
        },
      },
      { workspaceDir: (id) => (id === WS_ID ? wsDir : null) },
    );
    expect(scheme).toBe('momo-file');
  });

  it('协议注册契约：main/index.ts 特权 scheme + boot 注册；ipc.handlers 导出 getWorkspaceFs', () => {
    const indexSrc = fs.readFileSync(path.join(__dirname, '../../src/main/index.ts'), 'utf-8');
    expect(indexSrc).toContain('MOMO_FILE_SCHEME');
    expect(indexSrc).toContain('corsEnabled: true');
    expect(indexSrc).toContain('registerFilePreviewProtocol(protocol)');
    // 特权项形状（standard + stream + corsEnabled）与 import 接线
    expect(indexSrc).toMatch(
      /\{\s*scheme:\s*MOMO_FILE_SCHEME,\s*privileges:\s*\{\s*standard:\s*true,\s*stream:\s*true,\s*corsEnabled:\s*true\s*\}\s*\}/,
    );
    expect(indexSrc).toContain("from './files/protocol'");

    const handlersSrc = fs.readFileSync(
      path.join(__dirname, '../../src/main/files/ipc.handlers.ts'),
      'utf-8',
    );
    expect(handlersSrc).toMatch(/export function getWorkspaceFs\(/);
  });
});

describe('正常 GET / HEAD', () => {
  it('GET 正常 → 200 + MIME + nosniff + no-store（无 ACAO）', async () => {
    const r = await call('momo-file://workspace/ws-1/index.html');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(r.headers.get('content-length')).toBe(String(Buffer.byteLength(INDEX_HTML)));
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
    expect(await r.text()).toBe(INDEX_HTML);
  });

  it('子目录相对路径（多段）→ 200 + 内容正确', async () => {
    const r = await call('momo-file://workspace/ws-1/sub/page.html');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await r.text()).toBe('<p>nested</p>');
  });

  it('HEAD → 200 响应头齐全且 body 为 null', async () => {
    const r = await call('momo-file://workspace/ws-1/index.html', 'HEAD');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(r.headers.get('content-length')).toBe(String(Buffer.byteLength(INDEX_HTML)));
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.body).toBeNull();
  });

  it('request.method 缺省按 GET 处理', async () => {
    let h: Handler | undefined;
    registerFilePreviewProtocol(
      {
        handle: (_scheme, fn) => {
          h = fn;
        },
      },
      { workspaceDir: (id) => (id === WS_ID ? wsDir : null) },
    );
    const r = await Promise.resolve(h!({ url: 'momo-file://workspace/ws-1/index.html' }));
    expect(r.status).toBe(200);
  });

  it('MIME 头按白名单逐类型给出（png / json / css / woff2 / svg）', async () => {
    expect((await call('momo-file://workspace/ws-1/img.png')).headers.get('content-type')).toBe(
      'image/png',
    );
    expect((await call('momo-file://workspace/ws-1/data.json')).headers.get('content-type')).toBe(
      'application/json; charset=utf-8',
    );
    expect((await call('momo-file://workspace/ws-1/style.css')).headers.get('content-type')).toBe(
      'text/css; charset=utf-8',
    );
    expect((await call('momo-file://workspace/ws-1/font.woff2')).headers.get('content-type')).toBe(
      'font/woff2',
    );
    writeWsFile('icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect((await call('momo-file://workspace/ws-1/icon.svg')).headers.get('content-type')).toBe(
      'image/svg+xml',
    );
  });
});

describe('读取走 WorkspaceFS 内容通道', () => {
  it('经默认内容通道读文件（proxy / 注入内容通道生效，不绕过通道直读磁盘）', async () => {
    const reads: string[] = [];
    setDefaultContentIo({
      readFile: async (p) => {
        reads.push(p);
        return Buffer.from('via-io');
      },
      readFiles: async () => [],
      writeFile: async () => undefined,
    });
    const r = await call('momo-file://workspace/ws-1/index.html');
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('via-io');
    expect(r.headers.get('content-length')).toBe('6');
    expect(reads).toEqual([path.join(wsDir, 'index.html')]);
  });

  it('direct 通道读到 E-SafeNet 密文 → 403（EENCRYPTED 硬失败，不吐密文）', async () => {
    const r = await call('momo-file://workspace/ws-1/enc.png');
    expect(r.status).toBe(403);
    expect(await r.text()).not.toContain('E-SafeNet');
  });

  it('读取失败不伪装成 404（EREAD → 500）', async () => {
    setDefaultContentIo({
      readFile: async () => {
        throw new FileIoError('EREAD', 'boom');
      },
      readFiles: async () => [],
      writeFile: async () => undefined,
    });
    const r = await call('momo-file://workspace/ws-1/index.html');
    expect(r.status).toBe(500);
  });
});

describe('CORS 作用域', () => {
  it('.js / .mjs / .woff2 带 ACAO *，.json / .css / .png 不带', async () => {
    expect((await call('momo-file://workspace/ws-1/app.js')).headers.get('access-control-allow-origin')).toBe('*');
    expect((await call('momo-file://workspace/ws-1/app.mjs')).headers.get('access-control-allow-origin')).toBe('*');
    expect((await call('momo-file://workspace/ws-1/font.woff2')).headers.get('access-control-allow-origin')).toBe('*');
    expect((await call('momo-file://workspace/ws-1/data.json')).headers.get('access-control-allow-origin')).toBeNull();
    expect((await call('momo-file://workspace/ws-1/style.css')).headers.get('access-control-allow-origin')).toBeNull();
    expect((await call('momo-file://workspace/ws-1/img.png')).headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('编码段往返', () => {
  it('中文 / 空格 / # / ? 编码段还原 → 200', async () => {
    const zh = await call('momo-file://workspace/ws-1/%E4%B8%AD%E6%96%87%20%E9%A1%B5.html');
    expect(zh.status).toBe(200);
    expect(zh.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await zh.text()).toBe('<p>中文</p>');

    const special = await call('momo-file://workspace/ws-1/a%23b%3Fc.png');
    expect(special.status).toBe(200);
    expect(special.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await special.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
  });
});

describe('请求拒绝矩阵', () => {
  it('方法非 GET / HEAD → 405', async () => {
    expect((await call('momo-file://workspace/ws-1/index.html', 'POST')).status).toBe(405);
    expect((await call('momo-file://workspace/ws-1/index.html', 'PUT')).status).toBe(405);
    expect((await call('momo-file://workspace/ws-1/index.html', 'DELETE')).status).toBe(405);
  });

  it('非法 URL / host 非 workspace / 路径不足 2 段 → 403', async () => {
    expect((await call('not a url')).status).toBe(403);
    expect((await call('momo-file://evil/ws-1/index.html')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1')).status).toBe(403);
    expect((await call('momo-file://workspace/')).status).toBe(403);
    expect((await call('momo-file://workspace')).status).toBe(403);
  });

  it('路径穿越（.. / %2e%2e / 编码斜杠）→ 403', async () => {
    // 标准 scheme 的 new URL 先归一点段：`ws-1/../index.html` → `/index.html`（只剩 1 段）→ 403
    expect((await call('momo-file://workspace/ws-1/../index.html')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1/%2e%2e/index.html')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1/../../index.html')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1/a/b/../../../index.html')).status).toBe(403);
    // 编码斜杠不制造段边界：整段解码后含 `/` → 403
    expect((await call('momo-file://workspace/ws-1/..%2Foutside%2Fsecret.html')).status).toBe(403);
    // 归一后变成另一个 workspaceId（'outside'）——未知 workspace 404，越不出工作空间边界
    expect((await call('momo-file://workspace/ws-1/../outside/secret.html')).status).toBe(404);
  });

  it('反斜杠 / NUL / 非法 percent / 空段 → 403', async () => {
    expect((await call('momo-file://workspace/ws-1/a\\b.png')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1/a%5Cb.png')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1/index%00.html')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1/%ZZ.png')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1/%E0%A4%A.png')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1//index.html')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1/index.html/')).status).toBe(403);
  });

  it('未知 workspace → 404；未知扩展名 → 415', async () => {
    expect((await call('momo-file://workspace/ws-unknown/index.html')).status).toBe(404);
    expect((await call('momo-file://workspace/ws-1/big.bin')).status).toBe(415);
    expect((await call('momo-file://workspace/ws-1/readme.md')).status).toBe(415);
  });

  it('越界、符号链接逃逸、.git 下文件 → 403', async () => {
    expect((await call('momo-file://workspace/ws-1/link.png')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1/linkdir/secret.png')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1/linkdir/secret.html')).status).toBe(403);
    expect((await call('momo-file://workspace/ws-1/.git/config')).status).toBe(403);
  });

  it('目录 / 缺失 → 404', async () => {
    expect((await call('momo-file://workspace/ws-1/folder.html')).status).toBe(404);
    expect((await call('momo-file://workspace/ws-1/missing.png')).status).toBe(404);
  });

  it('> 50 MiB → 413（稀疏文件，不读内容）', async () => {
    const r = await call('momo-file://workspace/ws-1/big.png');
    expect(r.status).toBe(413);
  });
});
