# 文件模块优化（预览 + 标签页与右键菜单）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 文件模块四条：空白区右键加「打开所在目录 / 复制路径」；tab 栏溢出可横向滚动；tab 右键「关闭 / 关闭所有」；md / html / svg / 图片在应用内预览（预览是 true tab，内容经只读 `momo-file://` 协议送达，HTML 进沙箱 iframe）。

**Architecture:** 主进程新增只读静态协议 `momo-file://`（仿 `plugin/protocol.ts` 的 `ProtocolLike` 注入 + 安全边界）、`file:readForEditor` 返回值增 `image` 分支、`window.ts` 加子 frame 导航闸；renderer 加 `preview-kind` / `momo-file-url` / `open-file-at-path` 三个单源与预览组件，`editor.store` 的 tab 增 `previewKind` / `view` 并补 `setTabView` / `closeAllTabs`，`CodeEditor` 扩散为 tab 滚动 + tab 右键菜单 + 预览分发 + 工具栏。文件树行、搜索结果、消息气泡 chip 统一走 `openFileAtPath`。

**Tech Stack:** TypeScript（Electron 主进程 CommonJS + React renderer）、Electron 44 自定义协议 / `will-frame-navigate`、React 18、zustand、react-markdown + remark-gfm（复用 `MarkdownBody`）、Monaco、vitest（electron 经 `scripts/test.mjs` 在 Electron node 模式跑）、Node 24。

**Spec:** `docs/specs/2026-12-25-file-module-optimization-design.md`（执行者须与计划一并阅读；§9 的 13 条裁定是硬约束）

## Global Constraints

- 中文注释 / 文档；Conventional Commits（`feat:` / `test:` / `docs:`）；特性提交**不动版本号**；TS strict（禁 `any` / `@ts-ignore` / `as any`）。
- 分支 `feat/file-module-preview`（自 `main@799f7391`），在独立 worktree 执行（`using-git-worktrees`）；新 worktree 先 `nvm use 24 && npx pnpm@9.0.0 install`、`cd electron && npx electron-rebuild -f -o better-sqlite3,keytar`、`cd electron && npx pnpm@9.0.0 build`。
- electron 测试一律 `cd electron && node scripts/test.mjs tests/<path>`（不裸 vitest / 裸 node）；renderer 测试 `cd renderer && npx pnpm@9.0.0 vitest run src/<path>`。
- 每个任务：相关单测绿 + 改动的 electron 测试文件手工 `npx eslint tests/<file>` 0 error / 0 warning + 一个任务一个 commit。
- 不加数据库迁移、不加 preload 通道（`file:readForEditor` 只扩返回形状）；不改 `pendingFileNotice` 语义、不改 hub 远程查看 / `asset:readDataUrl` / `browser-shot://` / `momo-plugin://`。
- CSP 只加两处（逐字）：`frame-src momo-plugin:;` → `frame-src momo-plugin: momo-file:;`；`img-src 'self' data: blob:;` → `img-src 'self' data: blob: momo-file:;`——`script-src` / `connect-src` / `default-src` 一字不动。
- HTML 预览 iframe 的 `sandbox` 恒为写死字符串 `allow-scripts`（不得出现 `allow-same-origin` / `allow-popups` / `allow-forms` / `allow-modals` / `allow-downloads` / `allow-top-navigation`）。
- 协议 privileges 恒为 `{ standard: true, stream: true, corsEnabled: true }`；CORS 头 `Access-Control-Allow-Origin: *` 只给 `.js` `.mjs` `.woff2` `.woff` `.ttf` `.otf`；不加 `bypassCSP` / `allowServiceWorkers` / `supportFetchAPI`（实施期探针若实测模块脚本必须 `supportFetchAPI` 才可加载，再补开并在执行期修订记一条——不影响 ACAO 作用域）。
- 设计 §9 十三条裁定照准：含**md 远程图片不加载、不改全局 CSP**；阈值 `IMAGE_PREVIEW_MAX_BYTES = 20 MiB`、`FILE_PROTOCOL_MAX_BYTES = 50 MiB`、文本 `EDITOR_PREVIEW_MAX_BYTES = 2 MiB` 不变。
- UI 为 **P1**：Task 1 的静态预览经负责人确认之前**不写任何 renderer 产品代码**；实现后按回填的定值清单逐项对照（`momo-ui-preview-rules`）。
- 设计系统：只用语义 token（`bg-surface-*` / `text-*` / `border-*` / 状态色），零标准 Tailwind 色阶、零 inline 硬编码颜色；图标 lucide-react，stroke 1.75。

## Review Focus

规格隐含、主体测试未必覆盖、最容易咬人的五类输入——每条都在下列任务的测试里加了对应锁：

1. **扩展名的大小写与异常形态**：`README.MD`、`photo.JPG` 要识别；`a.tar.gz`、无扩展名、点开头的隐藏文件（`.md`）不识别（Task 5 `previewKindOf` 测试）。
2. **路径编码往返**：中文名、空格、`#`、`?`、`%` 的相对路径在 `momoFileUrl` 编码、协议逐段解码、md 图片重写三处往返不走样（Task 3 协议测试 + Task 5 构造器测试 + Task 11 图片测试）。
3. **右击非激活 tab**：「关闭」关的是被右击的那一个、不改激活 tab；「关闭所有」的 dirty 计数含非激活 tab（Task 10）。
4. **Markdown 越界相对路径与锚点**：`../../outside.png` 不渲染、越界链接不打开；`#anchor` 点击不触发 `window.open`（Task 11）。
5. **预览 iframe 的沙箱与导航**：sandbox 只有 `allow-scripts`；预览上下文（含页面自建的嵌套 iframe）外链 / 非 `.html` 目标被 `preventDefault`；插件面板 iframe 不受影响（Task 4 `isAllowedPreviewNavigation` + Task 12 iframe 断言）。

---

### Task 1: P1 静态预览门禁（负责人确认前不写 renderer 产品代码）

**Files:**
- Create: `.omo/previews/2026-12-25-file-module-optimization.html`（gitignored，不入库）
- Modify: `docs/specs/2026-12-25-file-module-optimization-design.md`（§5.14 回填定值清单；附录 A 追记批准日期）

**内容要求（设计 §5.14）：** 从 `renderer/src/styles/globals.css` 复制 `:root`（明亮）与 `.dark`（暗黑）真实变量；明暗双主题并排；lucide 内联 SVG（16px / stroke 1.75）；真实中文文案与真实文件名的 mock 数据；**before / after 并排**：

1. 空白区右键菜单：before（新建文件 / 新建文件夹）与 after（新建文件、新建文件夹 ‖ 打开所在目录、复制路径——与 `FileContextMenu.tsx:104-122` 的实际渲染序一致）。
2. tab 栏溢出：before（多 tab 溢出被裁）与 after（左右箭头仅溢出时出现、细滚动条、活动 tab 在视野内、到端禁用态）。
3. tab 右键菜单（关闭 / 关闭所有）+ 未保存确认弹窗（`ui/ConfirmDialog`：标题「关闭所有标签页」、正文「有 N 个文件有未保存的修改，关闭后将丢失。」、按钮「取消」+「全部关闭」）。
4. 四种预览：md 文档预览（工具栏「预览 / 源码」+ 标题 / 段落 / 表格 / 代码块 / 图片）、html 预览（dirty 提示「有未保存的修改，预览的是磁盘上的版本」+ 刷新按钮）、svg 预览、图片预览；失败态（「图片无法加载」+ 路径）；工具栏在「源码」态的样子。

- [x] **Step 1** 写预览 HTML（静态近似，不写交互 JS）。
- [x] **Step 2** `open .omo/previews/2026-12-25-file-module-optimization.html`，**停下等负责人明确答复**（确认 / 修改意见 → 改预览 → 再确认）。
- [x] **Step 3** 获批后回填设计稿：把预览里的全部定值抄成 §5.14 的「定值清单」（工具栏高 / 字号 / 间距、Segmented 形态与尺寸、滚动箭头尺寸 / 位置 / 命中区、滚动条粗细、`md-document` 文档列宽 / 字号 / 段落与标题间距、图片 / svg 区留白、菜单宽度 / 条目高度 / 字号、失败态排版）；附录 A 追记「预览批准日期」。Task 9 / 10 / 11 / 13 / 14 的视觉值一律以该清单为准。
- [x] **Step 4 Commit**（只提交 docs）：`docs: 文件模块优化静态预览定值清单回填`

---

### Task 2: `file:readForEditor` 图片分支（主进程 + 契约类型）

**Files:**
- Modify: `electron/src/main/files/ipc.handlers.ts`
- Modify: `renderer/src/ipc/types.d.ts`（`EditorFileContent`）
- Test: `electron/tests/files/ipc.handlers.test.ts`

**Interfaces:**
- Produces（`ipc.handlers.ts` 新导出）：
  ```ts
  export const IMAGE_EXTENSIONS: readonly string[] = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif'];
  export const IMAGE_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
  export type EditorFileContent =
    | { kind: 'text'; content: string }
    | { kind: 'binary' }
    | { kind: 'tooLarge'; size: number }
    | { kind: 'image'; size: number };
  ```
- `file:readForEditor` handler **先**判图片：取路径最后一段扩展名（`lastIndexOf('.')` 之后的 lowercase；点开头隐藏文件不算扩展）；命中 `IMAGE_EXTENSIONS` → `await wsFs.statSize(filePath)` → `size > IMAGE_PREVIEW_MAX_BYTES` ? `{ kind: 'tooLarge', size }` : `{ kind: 'image', size }`——**不调 `readFile`**。否则逐字走现有路径（2 MiB 闸门 → 读入复核 → utf-8 往返 → binary / text）。
- `renderer/src/ipc/types.d.ts` 的 `EditorFileContent` union 同步加 `| { kind: 'image'; size: number }`（注释补 image 含义）。

- [x] **Step 1: 写失败测试**（`electron/tests/files/ipc.handlers.test.ts`，沿用文件顶部 `fakeWorkspace` / `getWorkspaceMock` / `mockStatSize` / `mockReadFile` 装置）

```ts
it('file:readForEditor 图片（.png）→ {kind:"image", size} 且不读内容', async () => {
  getWorkspaceMock.mockReturnValue(fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1')));
  mockStatSize.mockResolvedValue(4096);
  const r = await ipcHandlers.get('file:readForEditor')!({}, 'ws-1', 'assets/海报.PNG');
  expect(r).toEqual({ kind: 'image', size: 4096 });
  expect(mockReadFile).not.toHaveBeenCalled();
});
it('file:readForEditor 图片超 20 MiB → {kind:"tooLarge", size} 且不读内容', async () => {
  getWorkspaceMock.mockReturnValue(fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1')));
  mockStatSize.mockResolvedValue(IMAGE_PREVIEW_MAX_BYTES + 1);
  const r = await ipcHandlers.get('file:readForEditor')!({}, 'ws-1', 'big.jpg');
  expect(r).toEqual({ kind: 'tooLarge', size: IMAGE_PREVIEW_MAX_BYTES + 1 });
  expect(mockReadFile).not.toHaveBeenCalled();
});
it('file:readForEditor 非图片扩展名的二进制仍 binary；svg 仍 text', async () => {
  /* logo.bin（PNG 魔数）→ { kind: 'binary' }；icon.svg + 文本缓冲 → { kind: 'text', content } */
});
```
同时**改**既有用例「二进制文件（PNG 魔数）→ binary」：夹具路径 `logo.png` 改为 `logo.bin`（图片扩展名现在走 image 分支，旧断言在改前会红、改后应绿）。新增导出 `IMAGE_PREVIEW_MAX_BYTES` 在测试里 import 自 `../../src/main/files/ipc.handlers`。

- [x] **Step 2: 跑测试确认失败**：`cd electron && node scripts/test.mjs tests/files/ipc.handlers.test.ts` → Expected: FAIL（`IMAGE_PREVIEW_MAX_BYTES` 未导出 / `logo.png` 返回 `text` 或旧断言失败）。
- [x] **Step 3: 实现**（`ipc.handlers.ts` + `types.d.ts`）。
- [x] **Step 4: 跑测试确认通过**（整文件绿）。
- [x] **Step 5: Commit**：`feat: file:readForEditor 增图片分支（≤20MiB 返回 image，不读内容）`

---

### Task 3: `momo-file://` 协议 handler 与注册

**Files:**
- Create: `electron/src/main/files/protocol.ts`
- Modify: `electron/src/main/files/ipc.handlers.ts`（`getWorkspaceFs` 改为 `export function getWorkspaceFs` 供协议复用）
- Modify: `electron/src/main/index.ts`（`registerSchemesAsPrivileged` 数组加 `{ scheme: MOMO_FILE_SCHEME, privileges: { standard: true, stream: true, corsEnabled: true } }`；boot 内与 `registerPluginPanelProtocol(protocol)` 同址调 `registerFilePreviewProtocol(protocol)`；补 import）
- Test: `electron/tests/files/protocol.test.ts`（新）

**Interfaces:**
```ts
// electron/src/main/files/protocol.ts
export const MOMO_FILE_SCHEME = 'momo-file';
export const MOMO_FILE_HOST = 'workspace';
export const FILE_PROTOCOL_MAX_BYTES = 50 * 1024 * 1024;
export const MIME_BY_EXT: Readonly<Record<string, string>>;   // 设计 §5.7 表逐项（16 行 / 20 个扩展名）
export const CORS_ALLOW_EXTS: ReadonlySet<string>;            // new Set(['.js', '.mjs', '.woff2', '.woff', '.ttf', '.otf'])
export interface ProtocolLike {
  handle(scheme: string, handler: (request: { url: string; method?: string }) => Response | Promise<Response>): void;
}
export function registerFilePreviewProtocol(
  protocol: ProtocolLike,
  deps?: { workspaceDir?: (workspaceId: string) => string | null },  // 测试注入（同 asset-read-ipc.ts 的 setAssetReadDeps 模式）；缺省走 getWorkspaceFs
): void;
```
handler 顺序（设计 §5.7）：方法非 GET / HEAD → 405；`new URL` 失败 → 403；host ≠ `workspace` 或段数 < 2 → 403；逐段 `decodeURIComponent`（非法 percent / 空段 / `..` / 反斜杠 / NUL → 403）；workspace 不存在 → 404；相对路径 `wsFs.assertInWorkspace(rel)`（抛错 → 403；`deps.workspaceDir` 注入时 `new WorkspaceFS(dir)`）；扩展名不在 `MIME_BY_EXT` → 415；`stat` 非普通文件 → 404；`size > FILE_PROTOCOL_MAX_BYTES` → 413；HEAD 无 body；GET 读文件返回 `new Response(body, { status: 200, headers })`——`Content-Type`（白名单值）、`Content-Length`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`；扩展名 ∈ `CORS_ALLOW_EXTS` 时另加 `Access-Control-Allow-Origin: *`。

- [x] **Step 1: 写失败测试**（`electron/tests/files/protocol.test.ts`，真实临时目录作 workspace，`deps.workspaceDir` 注入；`beforeEach` 建 `tmpRoot/ws/{index.html,app.js,data.json,img.png,style.css,font.woff2,中文 页.html,大.bin}` 等夹具，`afterEach` 清理）

```ts
function call(url: string, method = 'GET') {
  let h: ((r: { url: string; method?: string }) => Response | Promise<Response>) | undefined;
  registerFilePreviewProtocol({ handle: (_s, fn) => { h = fn; } }, { workspaceDir: (id) => (id === 'ws-1' ? wsDir : null) });
  return Promise.resolve(h!({ url, method }));
}
it('GET 正常 → 200 + MIME + nosniff + no-store', async () => {
  const r = await call('momo-file://workspace/ws-1/index.html');
  expect(r.status).toBe(200);
  expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8');
  expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  expect(r.headers.get('cache-control')).toBe('no-store');
  expect(r.headers.get('access-control-allow-origin')).toBeNull();
});
it('CORS 作用域：.js / .woff2 带 ACAO *，.json / .css / .png 不带', async () => { /* 5 个断言 */ });
it('中文 / 空格 / # / ? 编码段往返 → 200', async () => {
  /* momo-file://workspace/ws-1/%E4%B8%AD%E6%96%87%20%E9%A1%B5.html 与 a%23b%3Fc.png（夹具名 'a#b?c.png'） */
});
it('路径穿越 / 反斜杠 / NUL / 非法 percent → 403；未知 workspace → 404；未知扩展名 → 415', async () => { /* 各一例 */ });
it('越界、符号链接逃逸、.git 下文件 → 403；目录 / 缺失 → 404；POST → 405；> 50 MiB → 413', async () => {
  /* fs.symlinkSync(outsidePng, ws/link.png) → 403；ws/.git/config → 403；
     稀疏文件 fs.truncateSync 到 FILE_PROTOCOL_MAX_BYTES + 1 → 413；HEAD 无 body 断言 response.body === null */
});
it('协议注册契约：electron/src/main/index.ts 含 momo-file scheme + corsEnabled: true + registerFilePreviewProtocol(protocol)', () => {
  /* fs.readFileSync 两份源码的字符串断言（读 path.resolve(__dirname, '../../src/main/index.ts')） */
});
```
- [x] **Step 2: 跑测试确认失败**：`cd electron && node scripts/test.mjs tests/files/protocol.test.ts` → Expected: FAIL（`Cannot find module '../../src/main/files/protocol'`）。
- [x] **Step 3: 实现**（`protocol.ts` 新建 + `getWorkspaceFs` 导出 + `index.ts` 接线）。
- [x] **Step 4: 跑测试确认通过**（`protocol.test.ts` 全绿）+ `tests/files/ipc.handlers.test.ts` 仍绿 + `npx eslint tests/files/protocol.test.ts` 0 error。
- [x] **Step 5: Commit**：`feat: momo-file:// 只读工作空间文件协议（白名单 MIME / CORS 作用域 / 50MiB 上限）`

---

### Task 4: 子 frame 导航闸 + 应用 CSP

**Files:**
- Create: `electron/src/main/window-preview-nav.ts`（叶子纯函数，零 electron import）
- Modify: `electron/src/main/window.ts`
- Modify: `renderer/index.html`
- Test: `electron/tests/window-preview-nav.test.ts`（新）

**Interfaces:**
```ts
// electron/src/main/window-preview-nav.ts
export const PREVIEW_CONTEXT_PREFIX = 'momo-file://workspace/';
/** 非预览上下文（ancestorUrls 无一条以 PREVIEW_CONTEXT_PREFIX 开头）→ true（不介入）。
 *  预览上下文内：仅放行 momo-file://workspace/<id>/… 且末段扩展名 .html / .htm（大小写不敏感）的目标。 */
export function isAllowedPreviewNavigation(ancestorUrls: readonly string[], targetUrl: string): boolean;
```
`window.ts` 的 `createMainWindow()` 内、既有 `will-navigate` 注册之后：
```ts
win.webContents.on('will-frame-navigate', (details) => {
  if (details.isMainFrame) return;
  const chain: string[] = [];
  let f = details.frame ?? details.initiator ?? null;
  while (f) {
    try { chain.push(f.url); } catch { /* frame 已销毁 */ }
    f = f.parent;
  }
  if (!isAllowedPreviewNavigation(chain, details.url)) details.preventDefault();
});
```
`renderer/index.html` CSP meta 逐字两处改动（见 Global Constraints），并更新注释（`frame-src` / `img-src` 的 `momo-file:` 用途）。

- [x] **Step 1: 写失败测试**（`electron/tests/window-preview-nav.test.ts`）

```ts
import { isAllowedPreviewNavigation } from '../src/main/window-preview-nav';
const P = 'momo-file://workspace/ws-1/docs/page.html';
it('预览上下文内：momo-file 工作空间 .html 放行；外链 / 其它扩展 / javascript: 拒', () => {
  expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/docs/other.html')).toBe(true);
  expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/docs/OTHER.HTM')).toBe(true);
  expect(isAllowedPreviewNavigation([P], 'https://example.com')).toBe(false);
  expect(isAllowedPreviewNavigation([P], 'momo-file://workspace/ws-1/docs/pic.png')).toBe(false);
  expect(isAllowedPreviewNavigation([P], 'javascript:alert(1)')).toBe(false);
});
it('嵌套 iframe：自身 about:blank 但父链含预览 frame → 仍受限', () => {
  expect(isAllowedPreviewNavigation(['about:blank', P], 'https://evil.example')).toBe(false);
  expect(isAllowedPreviewNavigation(['about:blank', P], 'momo-file://workspace/ws-1/x.html')).toBe(true);
});
it('非预览上下文（插件面板等）不介入', () => {
  expect(isAllowedPreviewNavigation(['momo-plugin://p1/panel.html'], 'https://example.com')).toBe(true);
});
it('契约锁：window.ts 注册 will-frame-navigate + 调 isAllowedPreviewNavigation；index.html CSP 两处 exact', () => {
  /* 读 window.ts：含 "'will-frame-navigate'" 与 "isAllowedPreviewNavigation(chain, details.url)"；
     读 renderer/index.html：含 "frame-src momo-plugin: momo-file:;" 与 "img-src 'self' data: blob: momo-file:;"；
     且 "script-src 'self';" 与 "connect-src 'self' ws://localhost:* http://localhost:*;" 原样、不含 momo-file */
});
```
- [x] **Step 2: 跑测试确认失败**：`cd electron && node scripts/test.mjs tests/window-preview-nav.test.ts` → FAIL（模块不存在）。
- [x] **Step 3: 实现**（`window-preview-nav.ts` + `window.ts` 接线 + `index.html` CSP）。
- [x] **Step 4: 跑测试确认通过** + `npx eslint tests/window-preview-nav.test.ts` 0 error。
- [x] **Step 5: Commit**：`feat: 预览子 frame 导航闸与 CSP 放行 momo-file（frame-src / img-src）`

---

### Task 5: renderer 单源——`momo-file-url.ts` + `preview-kind.ts` + 契约锁

**Files:**
- Create: `renderer/src/lib/momo-file-url.ts`
- Create: `renderer/src/lib/preview-kind.ts`
- Test: `renderer/src/lib/momo-file-url.test.ts`、`renderer/src/lib/preview-kind.test.ts`（新）

**Interfaces:**
```ts
// renderer/src/lib/momo-file-url.ts
export const MOMO_FILE_SCHEME = 'momo-file';
export const MOMO_FILE_HOST = 'workspace';
/** 相对路径按 '/' 切段、丢弃空段与 '.'、逐段 encodeURIComponent 后拼在 `momo-file://workspace/<workspaceId>/` 之后 */
export function momoFileUrl(workspaceId: string, relPath: string): string;

// renderer/src/lib/preview-kind.ts
export type PreviewKind = 'markdown' | 'html' | 'svg' | 'image';
export const IMAGE_EXTENSIONS: readonly string[] = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif'];
/** 取末段文件名、最后一个 '.' 之后的 lowercase（dot 下标 ≤ 0 视为无扩展名）→ PreviewKind | undefined */
export function previewKindOf(filePath: string): PreviewKind | undefined;
```
- [x] **Step 1: 写失败测试**

```ts
// momo-file-url.test.ts
expect(momoFileUrl('ws-1', 'docs/中文 图片.png')).toBe('momo-file://workspace/ws-1/docs/%E4%B8%AD%E6%96%87%20%E5%9B%BE%E7%89%87.png');
expect(momoFileUrl('ws-1', 'a#b?c.png')).toBe('momo-file://workspace/ws-1/a%23b%3Fc.png');
expect(momoFileUrl('ws-1', './docs//x.html')).toBe('momo-file://workspace/ws-1/docs/x.html');
expect(MOMO_FILE_SCHEME).toBe('momo-file');
// preview-kind.test.ts
expect(previewKindOf('README.MD')).toBe('markdown');
expect(previewKindOf('photo.JPG')).toBe('image');
expect(previewKindOf('docs/a.html')).toBe('html');
expect(previewKindOf('icon.svg')).toBe('svg');
expect(previewKindOf('a.tar.gz')).toBeUndefined();
expect(previewKindOf('Makefile')).toBeUndefined();
expect(previewKindOf('.md')).toBeUndefined();
expect(previewKindOf('notes.markdown')).toBe('markdown');
// 契约锁（读主进程源码，路径 path.resolve(__dirname, '../../../electron/src/main/files/…)）：
// ipc.handlers.ts 的 IMAGE_EXTENSIONS 与 renderer IMAGE_EXTENSIONS 集合相等；protocol.ts 含 MOMO_FILE_SCHEME = 'momo-file'
```
- [x] **Step 2: 跑测试确认失败**：`cd renderer && npx pnpm@9.0.0 vitest run src/lib/momo-file-url.test.ts src/lib/preview-kind.test.ts`。
- [x] **Step 3: 实现**两文件。
- [x] **Step 4: 跑测试确认通过**。
- [x] **Step 5: Commit**：`feat: renderer 的 momo-file URL 构造器与预览类型单源`

---

### Task 6: `editor.store` 扩展（previewKind / view / setTabView / closeAllTabs）

**Files:**
- Modify: `renderer/src/stores/editor.store.ts`
- Test: `renderer/src/stores/editor.store.test.ts`

**Interfaces:**
```ts
import type { PreviewKind } from '../lib/preview-kind';
export type { PreviewKind };
export type TabView = 'source' | 'preview';
export interface EditorTab {
  filePath: string;
  content: string;            // 图片 tab 恒 ''
  dirty: boolean;
  previewKind?: PreviewKind;
  view?: TabView;
}
// EditorState 增：
openFile(filePath: string, content: string, workspaceId?: string, opts?: { previewKind?: PreviewKind; view?: TabView }): void;
setTabView(filePath: string, view: TabView): void;   // 仅 previewKind ∈ markdown/html/svg 生效；其余（含 image、无 previewKind、找不到）no-op
closeAllTabs(): void;                                // 当前分片：tabs=[]、activeTab=null、pendingFileNotice=null
```
- `openFile`：已存在该 `filePath` → 现有「只激活」分支不动（**保留原 `view`**）；新 tab 时 `opts.previewKind` 存在才写入 `previewKind`（`opts.view` 一并写入，缺省不写）。
- `closeTab` / `closeTabIfPath` / `renameTab` / `updateContent` / `markSaved` / `setActive` 不改语义（预览 tab 自动适用）。

- [x] **Step 1: 写失败测试**（追加 `editor.store.test.ts`，沿用文件顶部的 workspace 绑定装置）
  - `openFile('docs/a.md', '# x', undefined, { previewKind: 'markdown', view: 'preview' })` → tab `{ previewKind: 'markdown', view: 'preview' }`。
  - 已存在 `a.md` 后 `openFile('docs/a.md', 'changed', undefined, { previewKind: 'markdown', view: 'source' })` → tabs 仍 1 条、`activeTab` 指向它、`view` 仍是 `'preview'`、内容不变。
  - `setTabView('docs/a.md', 'source')` → `'source'`；`setTabView('img.png','source')`（image tab）no-op；普通 ts tab no-op。
  - `closeAllTabs()` → 当前分片 `tabs=[]`、`activeTab=null`、`pendingFileNotice=null`；另一个工作空间分片不动；切回该空间后再 `setWorkspace` 能看到其分片原状。
  - `renameTab` 预览 tab 后 `previewKind` / `view` 保留；`closeTabIfPath` 删预览 tab 生效。
- [x] **Step 2: 跑测试确认失败**：`cd renderer && npx pnpm@9.0.0 vitest run src/stores/editor.store.test.ts`。
- [x] **Step 3: 实现**。
- [x] **Step 4: 跑确认全绿**（既有用例全绿）。
- [x] **Step 5: Commit**：`feat: 编辑器 tab 支持预览类型与视图切换、关闭所有`

---

### Task 7: 统一打开入口 `openFileAtPath` + ViewSidebar / MessageBubble 接入

**Files:**
- Create: `renderer/src/lib/open-file-at-path.ts`
- Modify: `renderer/src/components/layout/ViewSidebar.tsx`
- Modify: `renderer/src/components/im/MessageBubble.tsx`
- Test: `renderer/src/lib/open-file-at-path.test.ts`（新）、`renderer/src/components/layout/ViewSidebar.test.tsx`（改）、`renderer/src/components/im/MessageBubble.test.tsx`（改）

**Interfaces:**
```ts
// renderer/src/lib/open-file-at-path.ts
export type OpenFileResult =
  | { kind: 'opened' }
  | { kind: 'binary'; filePath: string }
  | { kind: 'tooLarge'; filePath: string; size: number }
  | { kind: 'failed'; message: string };
export async function openFileAtPath(input: { workspaceId: string; filePath: string }): Promise<OpenFileResult>;
```
分派：`readForEditor` 抛错 → `{ kind:'failed', message }`（`err instanceof Error ? err.message : String(err)`）；`text` → `previewKindOf(filePath)` 为 `markdown/html/svg` 时 `openFile(filePath, content, workspaceId, { previewKind, view: 'preview' })`，否则 `openFile(filePath, content, workspaceId)`；`image` → `openFile(filePath, '', workspaceId, { previewKind: 'image' })`；`binary` / `tooLarge` → `currentWorkspaceId === workspaceId` 时 `showFileNotice(...)`（否则不写当前分片），返回同名结果。成功均返回 `{ kind: 'opened' }`。

- `ViewSidebar.handleSelectFile`：`const r = await openFileAtPath({ workspaceId: workspace.id, filePath }); if (r.kind === 'failed') alert(\`打开失败：${r.message}\`);`（删掉直连 `readForEditor` / `openFile` / `showFileNotice` 的代码与 import）。
- `MessageBubble.openInEditor`：`const r = await openFileAtPath({ workspaceId: message.workspaceId, filePath });`——`failed` → `markFailed(filePath)`；`binary` / `tooLarge` 且 `useEditorStore.getState().currentWorkspaceId !== message.workspaceId` → `markFailed(filePath)`；其余正常（删除 `ipc.file.read` 调用）。

- [x] **Step 1: 写失败测试**
  - `open-file-at-path.test.ts`：`window.api = { file: { readForEditor: vi.fn() } }` + 重置 editor store（`setWorkspace('ws-1')`）；分派矩阵：`text` + `.md` → tab `{ previewKind: 'markdown', view: 'preview' }`；`text` + `.html` / `.svg` 同理；`text` + `.ts` → 源码 tab 无 previewKind；`image` → 图片 tab `{ content: '', dirty: false, previewKind: 'image' }`；`binary` 同空间 → `pendingFileNotice = { kind:'binary', … }` + 返回 binary；`binary` 跨空间（当前 ws-2、目标 ws-1）→ 当前分片 `pendingFileNotice` 仍 null + 返回 binary；`tooLarge` 带 `size` 同/跨空间同理；reject → `failed` 且 message 原文。
  - `ViewSidebar.test.tsx` 改写现有 `handleSelectFile` describe：`a.ts` 文本 → 源码 tab（无 previewKind）；`docs/a.md` → 预览 tab；`assets/b.png` + `{ kind: 'image', size: 1 }` → 图片 tab；`binary` → 占位卡；`tooLarge` → 占位卡；readForEditor reject → `window.alert` 收到 `打开失败：…`（`vi.spyOn(window, 'alert').mockImplementation(() => {})`）。
  - `MessageBubble.test.tsx`：chip 点击图片路径（`readForEditor` 返回 `{ kind: 'image', size: 1 }`）→ `useEditorStore` 出现图片预览 tab，且 `window.api.file.read` 未被调用；`docs/a.md` chip → 预览 tab；`a.ts` chip → 源码 tab；reject → chip 变 disabled（`markFailed`）；跨空间 `binary` → chip disabled。
- [x] **Step 2: 跑测试确认失败**：三文件依次 `cd renderer && npx pnpm@9.0.0 vitest run src/lib/open-file-at-path.test.ts src/components/layout/ViewSidebar.test.tsx src/components/im/MessageBubble.test.tsx`。
- [x] **Step 3: 实现**三处改动。
- [x] **Step 4: 跑确认全绿**（`MessageBubble.test.tsx` 既有 chip 用例适配后全绿）。
- [x] **Step 5: Commit**：`feat: 文件打开单一入口 openFileAtPath（文件树 / 搜索 / 消息 chip 统一）`

---

### Task 8: 文件树空白区右键菜单（打开所在目录 / 复制路径）

**Files:**
- Modify: `renderer/src/components/files/FileTree.tsx`
- Test: `renderer/src/components/files/FileTree.test.tsx`

**改动：** 在 `FileTree` 内加两个根级处理（与 `FileTreeView.tsx:58-74` 同文案同顺序）：
```ts
const revealRoot = async () => { if (!workspace) return; try { await ipc.file.revealInFolder(workspace.id, '.'); } catch (e) { alert(`打开所在目录失败：${ipcErrorMessage(e)}`); } };
const copyRootPath = async () => { if (!workspace) return; try { await navigator.clipboard.writeText(await ipc.file.absolutePath(workspace.id, '.')); } catch (e) { alert(`复制路径失败：${ipcErrorMessage(e)}`); } };
```
空白区 `FileContextMenu`（`FileTree.tsx:369-378`）加 `onReveal={() => void revealRoot()}` 与 `onCopyPath={() => void copyRootPath()}`（`onNewFile` / `onNewDir` / `isDirectory` 不动）。补 import `ipcErrorMessage`。

- [x] **Step 1: 写失败测试**（追加 `FileTree.test.tsx`，沿用顶部 `mockApi` 与 `navigator.clipboard` defineProperty 先例）
  - 空白区右键（`fireEvent.contextMenu(screen.getByText('工作区文件').closest('div[class*="overflow-auto"]')!, { clientX: 10, clientY: 10 })`）→ 菜单项「新建文件」「新建文件夹」「打开所在目录」「复制路径」全部在。
  - 点「打开所在目录」→ `expect(mockApi.file.revealInFolder).toHaveBeenCalledWith('ws-1', '.')`。
  - 点「复制路径」→ `expect(mockApi.file.absolutePath).toHaveBeenCalledWith('ws-1', '.')` + `writeText` 收到 `/tmp/ws/abs`。
  - 行级右键菜单仍含同名两项且传文件路径（既有用例保持绿）。
- [x] **Step 2: 跑测试确认失败**：`cd renderer && npx pnpm@9.0.0 vitest run src/components/files/FileTree.test.tsx`。
- [x] **Step 3: 实现**；**Step 4**: 跑确认全绿；**Step 5 Commit**：`feat: 文件树空白区右键菜单增加打开所在目录与复制路径`

---

### Task 9: 标签页栏溢出滚动

**Files:**
- Create: `renderer/src/lib/tab-scroll.ts`
- Modify: `renderer/src/components/editor/CodeEditor.tsx`
- Modify: `renderer/src/styles/globals.css`（tab 滚动容器类 + 细滚动条，定值取自 Task 1 清单）
- Test: `renderer/src/lib/tab-scroll.test.ts`（新）、`renderer/src/components/editor/CodeEditor.test.tsx`（新）

**Interfaces:**
```ts
// renderer/src/lib/tab-scroll.ts
export interface TabScrollMetrics { scrollLeft: number; scrollWidth: number; clientWidth: number; }
export interface TabScrollState { overflow: boolean; canScrollLeft: boolean; canScrollRight: boolean; }
export const TAB_SCROLL_STEP_RATIO = 0.8;
export function computeTabScrollState(m: TabScrollMetrics): TabScrollState;
// overflow = scrollWidth > clientWidth + 1；canScrollLeft = overflow && scrollLeft > 0；
// canScrollRight = overflow && scrollLeft + clientWidth < scrollWidth - 1
```
`CodeEditor` 改动：外层 tab 行 `flex items-center`（`SidebarRestoreButton` 留在原位不参与滚动）；其右放 `[左箭头（仅 overflow 时渲染）] [滚动容器] [右箭头（仅 overflow 时渲染）]`：
- 滚动容器：`<div ref={tabScrollRef} role="tablist" data-testid="editor-tab-scroll" className="editor-tab-scroll flex min-w-0 flex-1 items-center overflow-x-auto" onScroll={refreshScrollState}>`，tab 全部在内且 tab 根 div 加 `shrink-0`。
- `refreshScrollState` = `setScrollState(computeTabScrollState(el))`；`useEffect` 绑 `ResizeObserver`（存在才建）+ 依赖 `[tabs.length, activeTab]` 再刷一次。
- 左右箭头：`<button type="button" data-testid="tab-scroll-left" aria-label="向左滚动标签页" disabled={!scrollState.canScrollLeft} onClick={() => tabScrollRef.current?.scrollBy({ left: -el.clientWidth * TAB_SCROLL_STEP_RATIO, behavior: 'smooth' })}>`（右箭头对称、`aria-label="向右滚动标签页"`、`ChevronLeft` / `ChevronRight` size 16 stroke 1.75；视觉尺寸 / 位置按 Task 1 清单）。
- 滚轮：`useEffect` 原生 `el.addEventListener('wheel', onWheel, { passive: false })`；`onWheel`：`const el = tabScrollRef.current; if (!el || el.scrollWidth <= el.clientWidth) return; if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { el.scrollLeft += e.deltaY; e.preventDefault(); }`；卸载移除。
- 活动 tab 自动进视野：`useEffect(() => { tabScrollRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); }, [activeTab, tabs.length]);`。

- [x] **Step 1: 写失败测试**
  - `tab-scroll.test.ts`：`{0,100,100}` → 不溢出；`{0,600,300}` → overflow、左不可 / 右可；`{300,600,300}` → 两端都不可；`{100,600,300}` → 都不可?（`100+300=400 < 599` → 右可）；阈值 ±1 边界。
  - `CodeEditor.test.tsx`（新文件顶部 `vi.mock('@monaco-editor/react', () => ({ Editor: () => <div data-testid="monaco-stub" /> }))`；`beforeEach` 装 `window.api = { file: { write: vi.fn() } }`、重置 `useEditorStore`（`setWorkspace('ws-1')` + `setState({ tabs: [...], activeTab })`）与 `useThemeStore`）：
    - 初始（jsdom 尺寸全 0）→ 两个箭头都不渲染。
    - `Object.defineProperty(el, 'scrollWidth', { value: 600, configurable: true })` / `clientWidth` 300 → `fireEvent.scroll(el)` → 右箭头出现、左箭头 disabled；点右箭头 → 桩 `el.scrollBy = vi.fn()` 收到 `{ left: 240, behavior: 'smooth' }`。
    - 滚轮：`scrollLeft = 0`、`const notPrevented = fireEvent.wheel(el, { deltaY: 120 })` → `expect(notPrevented).toBe(false)`、`el.scrollLeft === 120`。
    - 自动进视野：`Element.prototype.scrollIntoView = vi.fn()`，切 `useEditorStore.setState({ activeTab: 'b.ts' })` → `scrollIntoView` 被以 `{ block: 'nearest', inline: 'nearest' }` 调用。
    - tab 根带 `shrink-0`（类名契约）。
- [x] **Step 2: 跑测试确认失败**：`cd renderer && npx pnpm@9.0.0 vitest run src/lib/tab-scroll.test.ts src/components/editor/CodeEditor.test.tsx`。
- [x] **Step 3: 实现**；**Step 4**: 全绿；**Step 5 Commit**：`feat: 编辑器标签页栏溢出可滚动（滚轮 / 箭头 / 活动 tab 自动进视野）`

---

### Task 10: 标签页右键菜单（关闭 / 关闭所有 + 未保存确认）

**Files:**
- Create: `renderer/src/components/editor/TabContextMenu.tsx`
- Modify: `renderer/src/components/editor/CodeEditor.tsx`
- Test: `renderer/src/components/editor/TabContextMenu.test.tsx`（新）、`renderer/src/components/editor/CodeEditor.test.tsx`（扩）

**Interfaces:**
```ts
export function TabContextMenu(props: {
  x: number; y: number; onClose: () => void; onCloseTab: () => void; onCloseAll: () => void;
}): JSX.Element;
```
- 外壳照 `FileContextMenu.tsx:88-138`：全屏遮罩（点击 / 右键关闭）+ `<ul ref={ref} className="fixed z-50 border border-subtle bg-surface-1 rounded shadow-lg py-1 text-sm text-secondary min-w-[120px]" style={{ left, top }}>`（`useClampedMenuPosition`）+ window `keydown` Escape 关闭；两项按钮「关闭」→ `onCloseTab(); onClose();`、「关闭所有」→ `onCloseAll(); onClose();`（条目 hover 样式同 `FileContextMenu` 的 `MenuButton`：`w-full text-left px-3 py-1 hover:bg-surface-active hover:text-primary`）。
- `CodeEditor`：state `tabMenu: { x: number; y: number; filePath: string } | null`；每个 tab 根 div 加 `onContextMenu={(e) => { e.preventDefault(); setTabMenu({ x: e.clientX, y: e.clientY, filePath: tab.filePath }); }}`（**不改 activeTab**）；渲染：
  ```tsx
  {tabMenu && <TabContextMenu x={tabMenu.x} y={tabMenu.y} onClose={() => setTabMenu(null)} onCloseTab={() => closeTab(tabMenu.filePath)} onCloseAll={requestCloseAll} />}
  {confirmCloseAll && <ConfirmDialog title="关闭所有标签页" message={`有 ${tabs.filter((t) => t.dirty).length} 个文件有未保存的修改，关闭后将丢失。`} confirmLabel="全部关闭" onConfirm={closeAllTabs} onClose={() => setConfirmCloseAll(false)} />}
  ```
  `requestCloseAll = () => { if (tabs.some((t) => t.dirty)) setConfirmCloseAll(true); else closeAllTabs(); }`（`closeAllTabs` 从 store 取）。

- [x] **Step 1: 写失败测试**
  - `TabContextMenu.test.tsx`：渲染两项「关闭」「关闭所有」；点「关闭」调 `onCloseTab` + `onClose`；点「关闭所有」调 `onCloseAll` + `onClose`；按 Escape 调 `onClose`。
  - `CodeEditor.test.tsx` 扩：三个 tab `a.ts`（active）/`b.md`（dirty，`previewKind:'markdown', view:'preview'`）/`c.txt`，右击 `b.md` tab（`fireEvent.contextMenu(screen.getByText('b.md'))`——按 role=tab 查：`screen.getAllByRole('tab')` 中名字含 `b.md` 的元素）→ 菜单出现且 `activeTab` 仍 `a.ts`；点「关闭」→ `b.md` 被移除、`a.ts` 仍 active；重来点「关闭所有」→ 出 ConfirmDialog（`screen.getByText('关闭所有标签页')`、正文含「有 1 个文件有未保存的修改」）且 tabs 未动；点「取消」→ tabs 不动；再开菜单点「关闭所有」再点「全部关闭」→ tabs 全空、`activeTab` null。无 dirty 时点「关闭所有」→ 直接清空、无 ConfirmDialog。
- [x] **Step 2: 跑测试确认失败**：`cd renderer && npx pnpm@9.0.0 vitest run src/components/editor/TabContextMenu.test.tsx src/components/editor/CodeEditor.test.tsx`。
- [x] **Step 3: 实现**；**Step 4**: 全绿；**Step 5 Commit**：`feat: 编辑器标签页右键菜单（关闭 / 关闭所有，未保存先确认）`

---

### Task 11: `MarkdownBody` 可选扩展 + `MarkdownPreview`

**Files:**
- Create: `renderer/src/lib/workspace-relative.ts`、`renderer/src/components/editor/MarkdownPreview.tsx`
- Modify: `renderer/src/components/im/MarkdownBody.tsx`
- Modify: `renderer/src/styles/globals.css`（`.md-document` 文档排版，定值来自 Task 1 清单）
- Test: `renderer/src/lib/workspace-relative.test.ts`、`renderer/src/components/editor/MarkdownPreview.test.tsx`（新）、`renderer/src/components/im/MarkdownBody.test.tsx`（扩）

**Interfaces:**
```ts
// renderer/src/lib/workspace-relative.ts
/** fromFile 所在目录 + rel 归一；rel 先剥 '?' 查询与 '#' 片段；绝对路径（/ 开头）/ 反斜杠 / 带 scheme / 越出工作空间 → null */
export function resolveWorkspaceRelative(fromFile: string, rel: string): string | null;

// MarkdownBody.tsx
export interface MarkdownFileContext {
  workspaceId: string;
  filePath: string;
  onOpenFile: (workspaceId: string, relPath: string) => void;
}
interface Props {
  children: string;
  deferHighlight?: boolean;
  /** 缺省 'chat'（现状逐字不变）；'document'：外层 'md-body md-document overflow-hidden min-w-0'（不套聊天的紧凑段落规则） */
  variant?: 'chat' | 'document';
  /** 仅提供时覆写 img / a；缺省走现状组件表 */
  fileContext?: MarkdownFileContext;
}
```
- `fileContext` 下 `img` 覆写：`src` 带 scheme（`/^[a-z][a-z0-9+.-]*:/i`，含 `http:` `https:` `data:` `blob:`）或以 `//` 开头 → 原样 `<img>`；`/` 开头 → 不渲染（返回 null）；相对路径 → `resolveWorkspaceRelative(fileContext.filePath, src)` 为 null → 返回 null，否则 `src={momoFileUrl(workspaceId, resolved)}`（`alt` / `title` 保留）。
- `fileContext` 下 `a` 覆写：`href` 以 `#` 开头 → 普通 `<a href>`（默认锚点滚动，不拦截）；`/^(https?:|mailto:)/` → 既有 `SafeAnchor`；相对路径 → `resolved = resolveWorkspaceRelative(filePath, href)`，渲染 `<a href={href} onClick={(e) => { e.preventDefault(); if (resolved) fileContext.onOpenFile(workspaceId, resolved); }}>`；其它 scheme（`javascript:` `file:` 等）/ 解析失败 → `onClick` 只 `preventDefault()`。
- `MarkdownPreview.tsx`：
  ```ts
  export function MarkdownPreview(props: {
    workspaceId: string; filePath: string; content: string;
    onOpenFile: (workspaceId: string, relPath: string) => void;
  }): JSX.Element;
  ```
  外层 `<div data-testid="markdown-preview" className="h-full overflow-y-auto">` + 内层文档列宽容器（类来自 Task 1 清单）+ `<MarkdownBody variant="document" fileContext={{ workspaceId, filePath, onOpenFile }}>{content}</MarkdownBody>`。

- [x] **Step 1: 写失败测试**
  - `workspace-relative.test.ts`：`('docs/a/b.md', '../img.png')` → `'docs/img.png'`；`('docs/a.md', '../../x.png')` → null；`('a.md', 'img.png')` → `'img.png'`；`('a.md', './x.png?raw=1#frag')` → `'x.png'`；`('a.md', '/abs.png')` → null；`('a.md', 'a\\b.png')` → null；`('a.md', 'https://x/y.png')` → null；`('a.md', '')` → null。
  - `MarkdownBody.test.tsx` 扩：既有用例全绿（缺省零变化）；`variant="document"` 外层带 `md-document` 且不带 `[&_p]:my-0` 类串；`fileContext`：`![](./img.png)`（filePath `docs/a.md`）→ `img` 的 `src` 为 `momo-file://workspace/w1/docs/img.png`；`![](../../x.png)` → 无 `img` 元素；`![](https://x/y.png)` → `src` 原样；`[外链](https://example.com)` 点击 → `window.open`（既有 SafeAnchor 行为）；`[锚](#sec)` 点击 → `window.open` 未被调用；`[相对](./other.md)` 点击 → `onOpenFile('w1', 'docs/other.md')` 且 `defaultPrevented`；`[越界](../../out.md)` / `[js](javascript:alert(1))` 点击 → `onOpenFile` 未调用且 `window.open` 未调用。
  - `MarkdownPreview.test.tsx`：`'# 标题\n\n**粗体**'` → `h1` 文本「标题」、`strong` 文本「粗体」、存在 `.md-document`；相对图片走 fileContext 规则。
- [x] **Step 2: 跑测试确认失败**：`cd renderer && npx pnpm@9.0.0 vitest run src/lib/workspace-relative.test.ts src/components/editor/MarkdownPreview.test.tsx src/components/im/MarkdownBody.test.tsx`。
- [x] **Step 3: 实现**；**Step 4**: 全绿（`MarkdownBody.test.tsx` 既有 30+ 用例零改动绿）；**Step 5 Commit**：`feat: Markdown 文档预览（variant/fileContext 扩展 + 相对图片链接解析）`

---

### Task 12: `HtmlPreview` / `SvgPreview` / `ImagePreview` / `PreviewPane`

**Files:**
- Create: `renderer/src/components/editor/HtmlPreview.tsx`、`SvgPreview.tsx`、`ImagePreview.tsx`、`PreviewPane.tsx`
- Test: `renderer/src/components/editor/HtmlPreview.test.tsx`、`SvgPreview.test.tsx`、`ImagePreview.test.tsx`、`PreviewPane.test.tsx`（新）

**Interfaces:**
```ts
export function HtmlPreview(props: { workspaceId: string; filePath: string; reloadKey: number }): JSX.Element;
// <iframe key={reloadKey} data-testid="html-preview" data-reload-key={reloadKey} sandbox="allow-scripts"
//   src={momoFileUrl(workspaceId, filePath)} title={filePath} className="h-full w-full border-0" />
export function SvgPreview(props: { content: string; filePath: string }): JSX.Element;
// useEffect([content])：URL.createObjectURL(new Blob([content], { type: 'image/svg+xml' })) → setUrl；cleanup URL.revokeObjectURL；
// 容器 'flex-1 flex min-h-0 items-center justify-center overflow-auto p-4'；img 'max-w-full max-h-full object-contain'（alt=filePath，onError → failed）
// failed（content 变化时复位）：'SVG 无法显示' + filePath 两行（居中 text-tertiary，定值按 Task 1 清单）
export function ImagePreview(props: { workspaceId: string; filePath: string }): JSX.Element;
// <img src={momoFileUrl(workspaceId, filePath)} alt={filePath} onError={() => setFailed(true)} className="max-w-full max-h-full object-contain" />
// failed → '图片无法加载' + filePath；容器同 SvgPreview
export function PreviewPane(props: {
  workspaceId: string; tab: EditorTab; reloadKey: number;
  onOpenFile: (workspaceId: string, relPath: string) => void;
}): JSX.Element | null;
// 外层 'flex-1 min-h-0 flex flex-col' data-testid="preview-pane"；按 tab.previewKind 分发：
// markdown → MarkdownPreview；html → HtmlPreview；svg → SvgPreview；image → ImagePreview；其它 → null
```
- [x] **Step 1: 写失败测试**
  - `HtmlPreview.test.tsx`：`iframe` 的 `sandbox` 属性**精确等于** `'allow-scripts'`（`expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')`，并反向 `not.toContain('allow-same-origin')`）；`src` 为 `momoFileUrl('ws-1', 'docs/页面.html')` 的编码结果；`reloadKey` 1 → `data-reload-key="1"`。
  - `SvgPreview.test.tsx`（`beforeEach` 桩 `URL.createObjectURL = vi.fn(() => 'blob:svg-1')` / `URL.revokeObjectURL = vi.fn()`）：`img` 的 `src` 为 `blob:svg-1`；`rerender` 新 content → `revokeObjectURL('blob:svg-1')` 被调、新 URL 用上；`unmount` → revoke；`fireEvent.error(img)` → 文本「SVG 无法显示」+ 路径；改 content 后失败态复位。
  - `ImagePreview.test.tsx`：`src` 为 `momoFileUrl('ws-1', 'assets/图.png')`；`fireEvent.error(img)` → 「图片无法加载」+ 路径。
  - `PreviewPane.test.tsx`：四种 `tab.previewKind` 各渲染对应子组件（`markdown` 用内容 `# T` 断言 `h1`；`html` 断言 `iframe`；`svg`/`image` 断言 `img`）；无 `previewKind` → 返回 null（`container` 空）。
- [x] **Step 2: 跑测试确认失败**：`cd renderer && npx pnpm@9.0.0 vitest run src/components/editor/HtmlPreview.test.tsx src/components/editor/SvgPreview.test.tsx src/components/editor/ImagePreview.test.tsx src/components/editor/PreviewPane.test.tsx`。
- [x] **Step 3: 实现**；**Step 4**: 全绿；**Step 5 Commit**：`feat: HTML 沙箱 / SVG / 图片预览组件与 PreviewPane 分发`

---

### Task 13: `PreviewToolbar`

**Files:**
- Create: `renderer/src/components/editor/PreviewToolbar.tsx`
- Test: `renderer/src/components/editor/PreviewToolbar.test.tsx`（新）

**Interfaces:**
```ts
export function PreviewToolbar(props: {
  view: TabView;                                   // 'source' | 'preview'
  previewKind: 'markdown' | 'html' | 'svg';
  dirty: boolean;
  onViewChange: (view: TabView) => void;
  onReload: () => void;
}): JSX.Element;
```
- 容器类按设计 §5.14 定值清单：`flex h-10 shrink-0 items-center justify-end gap-2 border-b border-subtle bg-surface-1 px-3`，`data-testid="preview-toolbar"`（旧例 `h-[32px]` / `justify-between` / `px-2` 是 Task 1 回填清单之前的旧稿，已作废——见执行期修订「Task 13 修订」）。
- 最右（**恒贴最右**，2026-12-25 负责人预览反馈）：`<Segmented<'preview' | 'source'> aria-label="视图切换" options={[{ value: 'preview', label: '预览' }, { value: 'source', label: '源码' }]} value={view} onChange={onViewChange} />`（`../ui/Segmented`）。
- 切换左侧（仅 `previewKind === 'html' && view === 'preview'`）：`dirty && <span data-testid="html-preview-dirty-hint" className="text-xs leading-4 text-status-warning">有未保存的修改，预览的是磁盘上的版本</span>` + `<IconButton aria-label="刷新预览" size="sm" className="h-7 w-7 shrink-0" onClick={onReload}><RotateCw size={16} strokeWidth={1.75} aria-hidden /></IconButton>`（按 §5.14 的 28×28 定值——`size="sm"` 默认更小，`h-7 w-7` 由 twMerge 覆盖）；其余预览类型的工具栏左侧为空。

- [x] **Step 1: 写失败测试**：渲染含「预览」「源码」两个 radio（`getByRole('radio', { name: '源码' })`），点击调 `onViewChange('source')`；`previewKind='html' | view='preview' | dirty` → dirty 提示在 + 点「刷新预览」调 `onReload`；`dirty=false` → 无提示但刷新按钮在；`view='source'` 或 `previewKind='markdown'` → 无刷新按钮 / 无提示。
- [x] **Step 2: 跑测试确认失败**：`cd renderer && npx pnpm@9.0.0 vitest run src/components/editor/PreviewToolbar.test.tsx`。
- [x] **Step 3: 实现**；**Step 4**: 全绿；**Step 5 Commit**：`feat: 预览工具栏（预览 / 源码切换、HTML 刷新与未保存提示）`

---

### Task 14: `CodeEditor` 整合（预览分发、工具栏、保存守卫、HTML 保存后重载、svg 源码高亮）

**Files:**
- Modify: `renderer/src/components/editor/CodeEditor.tsx`
- Test: `renderer/src/components/editor/CodeEditor.test.tsx`（扩）

**改动：**
- store 取 `setTabView`、`closeAllTabs`（Task 6/10 已接）；新 state `const [htmlReloadKey, setHtmlReloadKey] = useState(0);`。
- 渲染顺序（内容区）：`pendingFileNotice !== null && workspace`（现状）→ 否则 `activeTabData?.previewKind && !(activeTabData.previewKind !== 'image' && activeTabData.view === 'source')` → `<PreviewPane workspaceId={workspace.id} tab={activeTabData} reloadKey={htmlReloadKey} onOpenFile={handleOpenRelative} />` → 否则 Monaco（现状）。
  `handleOpenRelative = useCallback((wsId: string, rel: string) => { void openFileAtPath({ workspaceId: wsId, filePath: rel }).then((r) => { if (r.kind === 'failed') alert(\`打开失败：${r.message}\`); }); }, []);`
- 工具栏：`activeTabData?.previewKind && activeTabData.previewKind !== 'image' && workspace && pendingFileNotice === null` → `<PreviewToolbar view={activeTabData.view ?? 'preview'} previewKind={activeTabData.previewKind} dirty={activeTabData.dirty} onViewChange={(v) => setTabView(activeTabData.filePath, v)} onReload={() => setHtmlReloadKey((k) => k + 1)} />`，位于 tab 栏与内容区之间。
- `handleSave`：开头 `const tab = tabs.find(...); if (!tab || tab.previewKind === 'image') return;`；写盘 + `markSaved(filePath)` 后：`if (tab.previewKind === 'html' && tab.view === 'preview') setHtmlReloadKey((k) => k + 1);`。
- `detectLanguage` 映射加 `svg: 'xml'`（`xml` 已在 `PRELOAD_LANG_IDS`）。

- [x] **Step 1: 写失败测试**（`CodeEditor.test.tsx` 扩，沿用 Task 9 的 mock 装置；Monaco 桩改成 `Editor: (p: { language?: string }) => <div data-testid="monaco-stub" data-lang={p.language} />`）
  - md tab（`previewKind:'markdown', view:'preview', content:'# 标题'`）→ `h1` 点「源码」radio → `monaco-stub` 出现、`h1` 消失、store 该 tab `view === 'source'`；点「预览」radio → 回到 `h1`。
  - html tab（`previewKind:'html', view:'preview', dirty:true`）→ dirty 提示在；`fireEvent.keyDown(容器, { key: 's', metaKey: true })`（`window.api.file.write` mock resolved）→ `write` 收到 `(ws.id, path, content)`、该 tab `dirty === false`、`iframe` 的 `data-reload-key` 由 `"0"` 变 `"1"`。
  - 图片 tab（`previewKind:'image', content:''`）→ 渲染 `img`；按 ⌘S → `write` 未被调用。
  - svg tab 预览 → `img` 的 `src` 为 blob URL（桩 createObjectURL）；切「源码」→ `monaco-stub[data-lang="xml"]`。
  - `pendingFileNotice` 非 null 且存在 tab → 仍渲染 `file-preview-notice`、不渲染工具栏 / 预览（现状不回归）。
- [x] **Step 2: 跑测试确认失败**：`cd renderer && npx pnpm@9.0.0 vitest run src/components/editor/CodeEditor.test.tsx`。
- [x] **Step 3: 实现**；**Step 4**: 全绿（含 Task 9/10 既有用例）；**Step 5 Commit**：`feat: 编辑器接入四类预览分发、预览工具栏与保存守卫`

---

### Task 15: 文档回填 + 消费面矩阵 W5 + 全量门禁

**Files:**
- Modify: `AGENTS.md`（项目概述追加特性条目 + 关键文档两行）
- Modify: `CHANGELOG.md`（研发账本条目，放在当前 alpha 节；**三处 package.json 版本号不动**——合入 / 打包提交另做）
- Modify: `.omo/feature-matrices/2026-12-25-file-module-optimization.md`（W5 回填证据；gitignored）
- Modify: `docs/specs/2026-12-25-file-module-optimization-design.md`（若实现与设计有出入：§5.14 补「实施期修订」/ 附录）

- [x] **Step 1: 消费面矩阵 W5**：给 W2 的 17 行逐行填证据（测试文件 + 用例名 / 截图路径）；实现中偏离设计处列进 W3/矩阵备注；无证据的格显式写「待验证」+ 原因。
- [x] **Step 2: AGENTS.md / CHANGELOG.md 回填**：特性条目按既有格式（取舍一句话、改动点、门禁数字、已知限制、分支与提交范围）；关键文档两行（设计 + 计划）。
- [x] **Step 3: 全量门禁**（依次执行，不并行；先 `cd electron && npx pnpm@9.0.0 build`）：
  - `npx pnpm@9.0.0 build`（退 0）
  - `npx pnpm@9.0.0 typecheck`（退 0）
  - `npx pnpm@9.0.0 lint`（退 0）
  - `cd electron && node scripts/test.mjs`（零失败；记录 `Test Files` / `Tests` 实际行与前值对比；新增 protocol / window-preview-nav 两文件 + ipc.handlers 用例）
  - `cd renderer && npx pnpm@9.0.0 vitest run`（零失败；记录 `Test Files` / `Tests` 行）
  - 改动的 electron 测试文件逐个 `npx eslint tests/...` 0 error / 0 warning
  - 真实库只读核对：`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?mode=ro' "SELECT count(*) FROM workspaces"` 前后一致
- [x] **Step 4: 文档提交**：`docs: 文件模块优化文档回填与消费面矩阵（门禁数字）`
- [x] **Step 5: 汇报**：每个任务提交 hash、门禁数字、任何偏离计划之处。

---

### Task 16: 隔离真机验收（`momo-acceptance`）

**Files:**
- Create: `.omo/qa-reports/2026-12-25-file-module-optimization/report.md`（gitignored，随已有做法收尾时拷回主检出）
- 任何验收查出的缺陷：回 Task 修（或记入已知限制并写明理由）

前置：`npx pnpm@9.0.0 build` 后以隔离实例 + 构建产物直启（隔离 profile，真实库只读副本；不碰负责人 dev 实例）。

- [x] **Step 1: 空白区右键**：右键文件树空白 → 菜单含「打开所在目录」「复制路径」；点两项 → Finder 定位到工作空间目录 / 剪贴板拿到绝对路径（含中文路径工作空间）。
- [x] **Step 2: tab 溢出**：打开 20 个文件 → 箭头出现、滚轮可横滚（垂直滚轮）、点击箭头滚动、活动 tab 自动进视野、到两端禁用。
- [x] **Step 3: tab 右键**：关闭单个（含非激活 tab，激活 tab 不变）；无未保存时「关闭所有」直接清空；有未保存修改时弹「关闭所有标签页」确认——取消保留、确认全关并回空态。
- [x] **Step 4: 四种预览**（用隔离工作空间里预置的真实文件：中文名 md、带相对 css/js/图片与内联脚本的 html、含 `<script type="module">` 与本地 @font-face 的 html、svg、png/jpg）：
  - md：GFM 表格 / 代码块高亮 / 相对图片 / `#` 锚点滚动 / 外链走系统浏览器 / 相对链接打开目标 tab / 远程图片不加载（裁定 11）；
  - html：页内脚本运行、相对 css / js / img / 字体加载（含 ES 模块）、外链点击无反应、页内 `.html` 链接跳转、改源码未保存切预览见 dirty 提示、保存后 iframe 自动重载、切源码 / 预览；
  - svg：预览 ↔ 源码（源码 `xml` 高亮）、改源码未保存预览实时变；
  - 图片：正常预览、中文文件名、超 20 MiB 图片落「文件过大」占位卡。
- [x] **Step 5: 消息 chip**：图片 chip → 图片预览 tab（不是乱码文本）；md chip → 预览 tab；普通文本 chip → 源码 tab。
- [x] **Step 6: 存量锚**：已存在的旧 md / 嵌套目录图片 / 中文名文件均可预览；已打开 tab 再点同一文件只激活、不改视图。
- [x] **Step 7: 安全冒烟**：html 里 `fetch('momo-file://workspace/<ws>/secrets.json')` 读不到（`supportFetchAPI` 不开 → `fetch` 在 scheme 层被拒，`fetch('./app.js')` 同样抛）；`<img src="momo-file://workspace/<ws>/../outside.png">` 403；`<script src="momo-file://workspace/<ws>/.git/config">` 403；`<a target="_top" href="https://example.com">` 改不了应用地址；`window.parent.document` 访问被拒；页面自建 `<iframe src="https://example.com">` 被导航闸拦。
- [x] **Step 8: 汇报**：报告路径、逐项 pass/fail/n-a、缺陷与处置。

---

## 自审（写计划时已做）

- **规格覆盖**：设计 §5.1 → Task 8；§5.2 → Task 9；§5.3 → Task 6（store）+ Task 10；§5.4 → Task 6；§5.5 → Task 7；§5.6 → Task 2；§5.7 → Task 3；§5.7 导航闸 + CSP → Task 4；§5.8 → Task 12；§5.9 → Task 11；§5.10 → Task 12；§5.11 → Task 13 + Task 14；§5.12 → Task 7；§5.13 安全 → Task 3/4 测试 + Task 16 冒烟；§5.14 预览门禁 → Task 1；§6 测试 → 各任务测试步骤 + Task 15 门禁 + Task 16 验收；§7 文件清单 → 各任务 Files。无缺口。
- **步骤粒度**：每步一个可判定动作；测试给断言与关键夹具，实现只给签名 / 常量 / 逐字文案，不抄函数体。
- **类型一致**：`PreviewKind` 单源 `lib/preview-kind.ts`（Task 5 定义，Task 6/7/11/12 消费）；`TabView` 单源 `editor.store.ts`（Task 6 定义，Task 13/14 消费）；`EditorTab.previewKind` / `view` 与 `openFile` 的 `opts` 跨 Task 6/7/12/14 一致；`momoFileUrl(workspaceId, relPath)`（Task 5 定义，Task 11/12 消费）；`openFileAtPath` 返回联合类型（Task 7 定义，Task 14 消费）；`isAllowedPreviewNavigation(ancestorUrls, targetUrl)`（Task 4）；`IMAGE_EXTENSIONS`（Task 2 主进程，Task 5 renderer 同值 + 契约锁）。
- **Review Focus**：5 条各有锁——1 → Task 5；2 → Task 3/5/11；3 → Task 10；4 → Task 11；5 → Task 4/12。
- **比例**：计划约为设计的 1.4 倍，无代码转抄。

## 执行期修订

（执行中偏离处记在这里。）

### Task 1 修订（2026-12-25）

- 负责人预览第一轮反馈「预览和源码按钮放在最右边」：预览 HTML、设计 §5.11 / 附录 A 与本计划 Task 13 的工具栏左右顺序改为「**最右恒为预览 / 源码切换**；其左侧依次是刷新按钮与 dirty 提示（仅 HTML 预览态）；其余预览类型工具栏左侧为空」。

### Task 2 / Task 7 修订（2026-12-25）

- `ViewSidebar.tsx` 在 Task 2 因 `EditorFileContent` 新增 `image` 成员触发 TS2339，做了 1 行过渡收窄（`image` 暂与 `binary` 同走占位卡）；Task 7 把 `handleSelectFile` 整段替换为统一入口 `openFileAtPath`，该过渡分支已消失（不在最终代码里，仅留历史）。

### Task 3 修订（2026-12-25）

- fix round 1（`fffa0f15`）：协议读文件改走 `WorkspaceFS.readFile` 内容通道（经 `getWorkspaceFs` 复用 `fsCache`）而非 `fs.promises.readFile`——亿赛通 `proxy` 模式经内容通道解密、`direct` 模式读到密文硬失败返 403（`EENCRYPTED`），其余读取失败不伪装成 404（`ENOENT` / `ENOTDIR` → 404，其它 → 500）；GET 后以实读字节数复核 50 MiB 上限、`Content-Length` 回填实读长度（HEAD 用 stat 值）。
- 裁定 R3：`new URL` 对标准 scheme 会先归一 `.` / `..` 点段，`..` 用例以最终 403 为断言，`decodeSegments` 的 `..` / `.` 校验保留为纵深防御；反斜杠 / `%00` / 非法 percent 在自定义 scheme 下原样到 handler 逐段校验。

### Task 5 修订（2026-12-25）

- 裁定 R1：renderer 是 ESM（无 `__dirname`），契约锁读主进程源码改用 `path.join(process.cwd(), '../electron/src/main/files/…')`（计划里 `path.resolve(__dirname, …)` 作废）。

### Task 9 修订（2026-12-25）

- 裁定 R2：`computeTabScrollState` 以 Interfaces 的公式为准，计划 Step 1 的示例数值更正（`{300,600,300}` → 左可 / 右不可，`{100,600,300}` → 左右皆可）。
- `CodeEditor` 的 ResizeObserver / 滚轮 effect 依赖多一个 `isEmptyEditor`（空态 ↔ 占位态 / 有 tab 态切换时滚动容器挂载 / 卸载，防旧溢出箭头残留；Task 9 评审认可、有测试）。
- `.editor-tab-scroll` 刻意不写标准 `scrollbar-width: thin`——Chromium 下标准属性非 `auto` 会整组禁用 `::-webkit-scrollbar` 规则，4px 定值即失效。

### Task 11 修订（2026-12-25）

- `MarkdownPreview` 外层用 `flex-1 min-h-0 overflow-y-auto`（计划字面是 `h-full overflow-y-auto`——`PreviewPane` 是 `flex flex-col`，`flex-1 min-h-0` 才能吃满并内部滚动）。
- `MarkdownBody` 在 `fileContext` 下补 `urlTransform`：`data:` / `blob:` 图片 src 原样放行，其余走 `defaultUrlTransform`（`javascript:` 仍被 sanitize）。

### Task 12 修订（2026-12-25）

- fix round 1（`b7261079`）：`PreviewPane` 给 `SvgPreview` / `ImagePreview` 加 `key={tab.filePath}`——换文件即换实例，图片失败态不带到下一张；`SvgPreview` 同内容换文件也复位。

### Task 13 修订（2026-12-25）

- 控制器裁定：设计 §5.14 定值清单（负责人两轮确认）为权威；计划 Task 13 正文的旧容器示例类（`h-[32px]` / `justify-between` / `px-2`）是 Task 1 回填清单之前的旧稿、作废——已改准为 `h-10` / `px-3` / `justify-end` / `gap-2`、dirty 提示 `text-xs leading-4 text-status-warning`、刷新按钮 `size="sm"` + `h-7 w-7 shrink-0`（按清单 28×28，twMerge 取后者）。

### Task 15 修订（2026-12-25）

- 文档回填：设计 / 计划两行进 `AGENTS.md` 关键文档；门禁数字回填 `AGENTS.md` / `CHANGELOG.md` 与消费面矩阵 W5；设计稿状态行当时改为「已实施（Task 16 真机验收待执行）」（Task 16 修订后已改为「已实施并验收（2026-12-25）」）。
- 遗留 Minor（Task 2–14 评审台账）不随 Task 15 修，全表列在消费面矩阵「W5 备注 · 遗留 Minor」供整分支评审分诊。

### Task 16 修订（2026-12-25）

- **Task 16 隔离真机验收**（`momo-acceptance`，隔离实例 + mock 模型 + build 产物直启；报告 `.omo/qa-reports/2026-12-25-file-module-optimization/report.md`，gitignored）：**45 个测试点 pass 41 / fail 4 / blocked 0 / n-a 0**——Step 1（空白区菜单）、Step 3（tab 右键与确认框）、Step 4 的 html / svg / 图片 / 工具栏、Step 5（消息 chip）、Step 6（存量锚）、Step 7（安全冒烟）、Step 8（隔离与真实库只读一致）逐项通过；查出 3 条本分支缺陷：
  - **D1（P1，Step 2）**：多 tab 溢出滚动不生效（`CodeEditor` 外层 flex 祖先缺 `min-w-0`，被 `shrink-0` tab 撑到 2501px）。修复 **`7bd77385`**（`CodeEditor.tsx` 三处 + `MiddlePanel.tsx` files 包装层补 `min-w-0`；`CodeEditor.test.tsx` / `MiddlePanel.test.tsx` 祖先链类名契约锁）。
  - **D2（P1，Step 4 md）**：中文相对图片 / 相对链接失效（上游 percent-encode → 二次编码 / 按编码串查盘）。修复 **`fd246905`**（路径部分解码一次再解析、单次编码 + 中文名回归锁）。
  - **D3（P2，Step 4 md）**：`#` 锚点不滚动（标题无 slug id）。修复 **`fd246905`**（remark 插件生成唯一 slug id、fragment 解码还原 + 回归锁）。
- **定点复验（recheck）**（报告 `.omo/qa-reports/2026-12-25-file-module-optimization/report-recheck.md`，gitignored）：**23 个测试点 pass 22 / fail 1 / blocked 0 / n-a 0**——D1（R1–R6）/ D2（R7–R9）/ D3（R11–R13）全部闭环、冒烟（R14–R21）与隔离收尾（R22）无回退；唯一 fail 是 **D4（P1，门禁回归）**：`fd246905` 的 `MarkdownBody.test.tsx` 取 `getByRole('link').href` 报 TS2339 → `pnpm build` / `pnpm typecheck` 退 2。修复 **`12d2a638`**（测试锚点 href 断言类型）；根 typecheck / build 复核退 0、目标测试 33/33 绿。验收修复环内运行时代码自 `fd246905` 起未变（终审 Important #1 `87b402e9` 另动 `MarkdownBody.tsx`）；复验以 `vite build` 直出产物验证运行时（因 D4 未落正常根 build 产物），修 D4 后已重取正常 `pnpm build`。
- **整分支终审**（`8b057c5b..12d2a638`）：With fixes——**0 Critical / 2 Important**；终审修复波 **`87b402e9`** 修 Important #1（`MarkdownBody` 的 `FileContextAnchor` 解码后命中 scheme / 以 `//` 开头 / 空路径时不再渲染解码后的 `href`——省略 `href`、`resolved = null`，加回归锁 `javascript%3Aalert(1)` / `file%3A%2F%2F%2Fetc%2Fpasswd` / `some-registered-scheme%3Ax` / `%2F%2Fevil.example`），本回填提交收 Important #2（文档与最终 HEAD 门禁：`fetch` / XHR 实为 scheme 层被拒（`supportFetchAPI` 不开）；MIME 16 行 = 20 个扩展名；勾选 16 个任务复选框）。
- **终审修复波后门禁**（在 `87b402e9` 上取数，原始输出 `.superpowers/sdd/2026-12-25-file-module-optimization/final-review-fix-gate/`，gitignored）：build / typecheck / lint 退 0；renderer **332 文件 / 5495 用例全绿**（较 Task 15 的 5479 多 16 条）；electron 全量沿用 Task 15 记录（821 文件 / 10122 用例，1 文件 / 1 用例环境级既有失败 `seatbelt-behavior.darwin.test.ts › 允许：同一探针应用被拉起`，3 文件 / 20 用例平台条件跳过）——electron 生产代码自 `ace21df6` 后无改动；3 个改动 electron 测试文件手工 eslint 0 errors / 0 warnings；真实库只读核对前后均 1 个工作空间。
