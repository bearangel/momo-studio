// electron/tests/window-preview-nav.test.ts
//
// 子 frame 导航闸纯函数 + 接线 / CSP 契约锁（设计 2026-12-25 §5.7 / §5.13）：
// - 预览上下文（被导航 frame 或其父链含 momo-file://workspace/…）内目标只放行
//   工作空间内 .html / .htm；外链 / 其它 scheme / 非 html 扩展一律拒
// - 嵌套 iframe（自身 about:blank、父链含预览 frame）仍受限
// - 非预览上下文（插件面板 iframe 等）不介入
// - window.ts 注册 will-frame-navigate 并调纯函数；renderer/index.html CSP 两处放行
import { describe, it, expect } from 'vitest';
import fsSync from 'node:fs';
import path from 'node:path';
import {
  PREVIEW_CONTEXT_PREFIX,
  isAllowedPreviewNavigation,
} from '../src/main/window-preview-nav';

const P = 'momo-file://workspace/ws-1/docs/page.html';

describe('isAllowedPreviewNavigation', () => {
  it('预览上下文前缀常量与设计逐字一致', () => {
    expect(PREVIEW_CONTEXT_PREFIX).toBe('momo-file://workspace/');
  });

  it('预览上下文内：momo-file 工作空间 .html 放行；外链 / 其它扩展 / javascript: 拒', () => {
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/docs/other.html')).toBe(
      true,
    );
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/docs/OTHER.HTM')).toBe(
      true,
    );
    expect(isAllowedPreviewNavigation([P], 'https://example.com')).toBe(false);
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/docs/pic.png')).toBe(false);
    expect(isAllowedPreviewNavigation([P], 'javascript:alert(1)')).toBe(false);
  });

  it('嵌套 iframe：自身 about:blank 但父链含预览 frame → 仍受限', () => {
    expect(isAllowedPreviewNavigation(['about:blank', P], 'https://evil.example')).toBe(false);
    expect(isAllowedPreviewNavigation(['about:blank', P], 'momo-file://workspace/ws-1/x.html')).toBe(
      true,
    );
  });

  it('非预览上下文（插件面板等）不介入', () => {
    expect(isAllowedPreviewNavigation(['momo-plugin://p1/panel.html'], 'https://example.com')).toBe(
      true,
    );
    // 空父链（details.frame / initiator 都为 null）→ 非预览上下文 → 不介入
    expect(isAllowedPreviewNavigation([], 'https://example.com')).toBe(true);
  });

  it('预览上下文内目标 URL 防御：非 workspace host / 段数不足 / 空段 / 越界 / 反斜杠 / NUL / 编码斜杠 / 非法 URL', () => {
    // 非 workspace host
    expect(isAllowedPreviewNavigation([P], 'momo-file://other/ws-1/a.html')).toBe(false);
    // 段数不足（缺路径段 / 缺 workspaceId）
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1')).toBe(false);
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/')).toBe(false);
    // 空段（尾斜杠 / 双斜杠）
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/docs/')).toBe(false);
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1//a.html')).toBe(false);
    // `..` 穿越：URL 归一后落到工作空间 id 段之上（只剩 1 段）→ 拒
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/../a.html')).toBe(false);
    expect(
      isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/docs/%2e%2e/%2e%2e/a.html'),
    ).toBe(false);
    // 反斜杠 / NUL（编码形态）
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/docs%5Ca.html')).toBe(
      false,
    );
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/a%00.html')).toBe(false);
    // 编码斜杠不得制造段边界
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/docs%2Fa.html')).toBe(
      false,
    );
    // 非法 percent-encoding → decode 失败 → 拒
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/%ZZ.html')).toBe(false);
    // 非法 URL 在预览上下文内 → false
    expect(isAllowedPreviewNavigation([P], 'not a url')).toBe(false);
    expect(isAllowedPreviewNavigation([P], 'http://[bad')).toBe(false);
  });

  it('预览上下文内扩展名判定大小写不敏感，且只认末段 .html / .htm', () => {
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/a.htm')).toBe(true);
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/sub/dir/A.HTML')).toBe(
      true,
    );
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/a.html.bak')).toBe(false);
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/a.html/readme')).toBe(
      false,
    );
    // query / hash 不改变 pathname 判定
    expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/a.html?x=1#top')).toBe(
      true,
    );
  });

  it('预览上下文由祖先链任一 URL 以前缀开头决定（大小写敏感、非 /workspace 形式不算）', () => {
    expect(isAllowedPreviewNavigation(['about:blank'], 'https://example.com')).toBe(true);
    expect(
      isAllowedPreviewNavigation(['momo-file://other/ws-1/a.html'], 'https://example.com'),
    ).toBe(true);
    expect(isAllowedPreviewNavigation([P, 'about:blank'], 'https://example.com')).toBe(false);
  });
});

describe('接线与 CSP 契约锁', () => {
  it('window.ts 在 createMainWindow 内注册 will-frame-navigate 并调 isAllowedPreviewNavigation(chain, details.url)', () => {
    const src = fsSync.readFileSync(path.join(__dirname, '../src/main/window.ts'), 'utf-8');
    expect(src).toContain("from './window-preview-nav'");
    expect(src).toContain("'will-frame-navigate'");
    expect(src).toContain('isAllowedPreviewNavigation(chain, details.url)');

    // 注册位置：createMainWindow 内、既有 will-navigate 注册之后
    const createIdx = src.indexOf('export function createMainWindow');
    const willNavIdx = src.indexOf("on('will-navigate'");
    const frameNavIdx = src.indexOf("on('will-frame-navigate'");
    expect(createIdx).toBeGreaterThan(-1);
    expect(willNavIdx).toBeGreaterThan(createIdx);
    expect(frameNavIdx).toBeGreaterThan(willNavIdx);

    // 只处理子 frame：主 frame 早退
    expect(src).toMatch(/if\s*\(details\.isMainFrame\)\s*return;/);
    // 拒绝分支调用 preventDefault
    expect(src).toMatch(/if\s*\(!isAllowedPreviewNavigation\(chain, details\.url\)\)\s*details\.preventDefault\(\);/);
  });

  it('window-preview-nav.ts 为叶子纯函数（零 electron / 其它主进程模块 import）', () => {
    const src = fsSync.readFileSync(
      path.join(__dirname, '../src/main/window-preview-nav.ts'),
      'utf-8',
    );
    expect(src).not.toMatch(/from\s+['"]electron['"]/);
    expect(src).not.toMatch(/require\(\s*['"]electron['"]\s*\)/);
    expect(src).not.toMatch(/^import\s/m);
  });

  it('renderer/index.html CSP：frame-src / img-src 放行 momo-file:，其余指令原样且不含 momo-file', () => {
    const html = fsSync.readFileSync(
      path.join(__dirname, '../../renderer/index.html'),
      'utf-8',
    );
    // 只对 CSP meta 的 content 值做指令级断言（注释里的说明文字不参与）
    const cspMatch = html.match(
      /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/,
    );
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch?.[1] ?? '';
    expect(csp).toContain('frame-src momo-plugin: momo-file:;');
    expect(csp).toContain("img-src 'self' data: blob: momo-file:;");
    // 既有指令逐字保留
    expect(csp).toContain("default-src 'self';");
    expect(csp).toContain("script-src 'self';");
    expect(csp).toContain("style-src 'self' 'unsafe-inline';");
    expect(csp).toContain("font-src 'self' data:;");
    expect(csp).toContain("connect-src 'self' ws://localhost:* http://localhost:*;");
    expect(csp).toContain("worker-src 'self' blob:;");
    // script-src / connect-src / default-src 不得出现 momo-file
    expect(csp).not.toMatch(/script-src[^;]*momo-file/);
    expect(csp).not.toMatch(/connect-src[^;]*momo-file/);
    expect(csp).not.toMatch(/default-src[^;]*momo-file/);
    expect(csp).not.toMatch(/worker-src[^;]*momo-file/);
  });
});
