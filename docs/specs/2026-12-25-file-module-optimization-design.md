# 文件模块优化：预览（md / html / svg / 图片）+ 标签页与右键菜单——设计

- 日期：2026-12-25
- 状态：已获负责人确认（2026-12-25；§9 全部 13 条裁定照准）；静态预览两轮确认完毕（2026-12-25，定值清单见 §5.14）；**已实施并验收**（2026-12-25，Task 2–14 产品代码完成、Task 16 隔离真机验收 pass 41/45 → D1–D4 修复与定点复验 → 整分支终审 0 Critical / 2 Important → 终审修复波；实施期修订、验收与终审记录见文末附录 C 与计划文末「执行期修订」）
- 取舍一句话：**四种文件在应用内直接看——预览做成真正的 tab，内容经一个只通向工作空间目录的 `momo-file://` 协议送到界面，HTML 放在沙箱 iframe 里跑；顺带补齐文件树空白处菜单与标签页滚动、右键菜单**
- 需求来源：负责人 2026-12-25 四条原始诉求：① 右击文件列表空白菜单添加「打开所在目录」「复制路径」；② 打开文件的 tab 支持滚动（多文件溢出后看不到）；③ tab 右键菜单加「关闭」「关闭所有」；④ 支持 md、html、svg、图片文件预览。
- 消费面矩阵：`.omo/feature-matrices/2026-12-25-file-module-optimization.md`（`.omo` gitignored）
- 关联设计 / 先例：`2026-10-23` 不可预览占位卡 `FilePreviewNotice`（二进制 / tooLarge 占位卡先例，视觉定值 `.omo/previews/binary-file-notice.html`）；插件面板 `momo-plugin://` 协议（`electron/src/main/plugin/protocol.ts`——本设计协议的安全模式与注入方式照它）；导航安全闸 S2（`electron/src/main/window.ts`）；文件树与搜索 `2026-12-13-unified-fuzzy-search-folder-ref-design.md`
- 性质：主进程新增一个只读静态文件协议 + 一个 IPC 返回值分支 + 一处子 frame 导航闸；renderer 新增预览组件与 tab 交互。不改数据库、不加迁移、不改配置项

## 1. 背景与意图

在 Momo Studio 里看 agent 产出的文件是文件模块的主要用法：md 文档、HTML 页面、SVG 图标、生成的图片。现在：

- 点开 md / html / svg 看到的是源码（Monaco），想看渲染效果必须切到系统应用；
- 点开图片落在一张「二进制文件，无法在编辑器中预览」的占位卡上（瞬态，不占 tab）；
- 打开多个文件后 tab 溢出 tab 栏，溢出部分看不出能滚动、也滚不到；
- 文件树空白处右键只有「新建文件 / 新建文件夹」，行级菜单里的「打开所在目录」「复制路径」没有接过来；
- tab 只能点小 × 关，没有右键菜单。

意图：四种文件在应用内「打开即所见」，源码仍可一键切换继续编辑；文件树与 tab 的操作补齐到与既有行级菜单同样的水平。

## 2. 现状核实（读码结论，2026-12-25）

| # | 现状 | 位置 |
|---|---|---|
| 1 | 空白区右键：`handleEmptyContextMenu` 先把选中目录重置为 `.`，弹出的 `FileContextMenu` 只传 `onNewFile` / `onNewDir`；「打开所在目录」「复制路径」两个条目组件已存在（行级菜单在用） | `FileTree.tsx:199-205, 369-378`；`FileContextMenu.tsx:111-122`；`FileTreeView.tsx:58-74, 194-195` |
| 2 | tab 栏是 `flex … overflow-x-auto` 容器，但 tab 自身不设 `shrink-0`、也不能收缩（flex 项 `min-width:auto` + `whitespace-nowrap`），溢出后无滚轮横向映射、无左右箭头、也不把新开 / 切到的 tab 滚进视野（macOS 覆盖式滚动条不悬停不显示）——「能滚」但看不出、也没人替你滚 | `CodeEditor.tsx:74-111` |
| 3 | tab 没有右键菜单；`closeTab` 直接过滤，不检查 dirty | `editor.store.ts:131-146` |
| 4 | 文件打开：`file:readForEditor` 只分 text / binary / tooLarge（2 MiB 闸门 + utf-8 往返判二进制）；md / html / svg 都是 UTF-8 文本 → 以源码进 Monaco（`detectLanguage` 有 md / html，svg 落 plaintext）；图片非 UTF-8 → 占位卡 | `electron/src/main/files/ipc.handlers.ts:21-28, 184-201`；`ViewSidebar.tsx:54-69`；`CodeEditor.tsx:186-229` |
| 5 | 占位卡 `FilePreviewNotice` 是瞬态 `pendingFileNotice`，**不建 tab**、放在当前工作空间分片、打开任一文本文件或激活任一 tab 即清掉 | `editor.store.ts:15-27, 100-108`；`CodeEditor.tsx:113-119` |
| 6 | 消息气泡的文件 chip 绕开 `readForEditor`：直接 `ipc.file.read`（`buf.toString('utf-8')`）再 `openFile` 当文本打开——点图片 chip 得到乱码文本 tab | `MessageBubble.tsx:199-215` |
| 7 | CSP：`frame-src momo-plugin:; script-src 'self'; img-src 'self' data: blob:; connect-src 'self' ws://localhost:* http://localhost:*` —— `srcdoc` / `blob:` / `data:` 文档是本地 scheme，**继承**父 CSP，`script-src 'self'` 下页内脚本不执行；HTML 页内脚本要跑只能是独立 scheme 的 URL | `renderer/index.html:14-17` |
| 8 | 自定义协议先例：`momo-plugin://`——`registerSchemesAsPrivileged` 于 app ready 前（`main/index.ts:97-101`），handler 在 boot 里注册（`main/index.ts:163`）；`ProtocolLike` 结构性注入，单测零 Electron import | `plugin/protocol.ts`；`browser/protocol.ts` |
| 9 | 主窗口保障：`contextIsolation: true` + `sandbox: true` + `nodeIntegration: false`；`will-navigate` 只放行 app 自身 origin、`setWindowOpenHandler` 一律 deny + `shell.openExternal`；无子 frame 导航闸 | `window.ts:34-39, 52-76` |
| 10 | `WorkspaceFS.assertInWorkspace('.')` 走通（`isInsideDir(root, root)` 为真）→ 空白区菜单复用既有 `file:revealInFolder` / `file:absolutePath` 无需主进程改动 | `platform/paths.ts:44-56`；`workspace-fs.ts:252-262` |

## 3. 目标 / 非目标 / 反目标

**目标**

1. 文件树空白处右键菜单加「打开所在目录」「复制路径」（作用于工作空间根目录）。
2. 编辑器 tab 栏溢出后可发现、可操作地横向滚动（滚轮、箭头、活动 tab 自动进视野、细滚动条）。
3. tab 右键菜单：「关闭」「关闭所有」；有未保存修改时「关闭所有」先确认。
4. 预览：`.md` / `.markdown`、`.html` / `.htm`、`.svg`、位图图片（`.png` `.jpg` `.jpeg` `.gif` `.webp` `.bmp` `.ico` `.avif`）点开即成预览 tab；md / html / svg 可在 tab 内切换「预览 / 源码」，默认预览；图片只有预览。
5. 打开文件收成一个入口：文件树行、搜索结果、消息气泡文件 chip 走同一函数；图片 chip 打开预览而不是乱码文本。

**非目标**

- 不做预览内编辑（md / html / svg 的修改仍走 Monaco 源码视图 + ⌘S）；不做分屏并排、导图、图片缩放 / 旋转 / 编辑。
- 不改 `pendingFileNotice` 语义：非预览类型的二进制（pdf / zip / exe…）与超限文件仍落 `FilePreviewNotice` 占位卡，不建 tab。
- 不改远程查看（hub `RemoteViewPane` 的 `FilePreviewCard`）与 `asset:readDataUrl`（`.momo/assets` 缩略图通道）。
- 协议不支持音视频（mp4 / webm / mp3…）、Range 请求、写入、目录列举、`fetch` / XHR（不开 `supportFetchAPI`，`fetch` / XHR 对 `momo-file:` 在 scheme 层即被拒）；CORS 只为 ES 模块脚本与本地字体服务（§5.7）。
- 不改 `browser-shot://` / `momo-plugin://` 协议与插件面板 iframe 行为。
- 不新增 Monaco 语言包（svg 源码映射到已在预载集的 `xml`）。

**反目标**

- HTML 预览用 `srcdoc` / blob / data URL 凑合（继承父 CSP → 页内脚本不执行、相对资源加载不到）。
- 在 renderer 里写第二套「扩展名 → 打开方式」判断（单源 `previewKindOf`，主进程只认图片分支）。
- HTML iframe 写 `allow-same-origin`（哪怕同时有 `allow-scripts`）——等于把应用 origin 交给页面。
- 协议接受 `..` / 反斜杠 / 绝对路径 / 任意扩展名 / 非 GET；或能读到工作空间之外（绕过 `WorkspaceFS.assertInWorkspace`）。
- 给 `momo-file:` 开 `supportFetchAPI`；或把 `momo-file:` 加进 CSP 的 `script-src` / `connect-src` / `default-src`（`corsEnabled` 只按 §5.7 / 裁定 12 的 ACAO 作用域开，不为 `fetch` 开）。
- 在子 frame 导航闸里干预非预览 frame（插件面板 iframe）或主 frame 的既有导航逻辑。
- 图片 tab 上按 ⌘S 把空 `content` 写回磁盘（保存守卫必须挡住）。
- 把「关闭所有」做成静默丢弃未保存修改（有 dirty 必须先确认）。
- 把预览 tab 与源码 tab 分成两套关不掉的机制（预览就是 tab，同列、同关闭路径）。

## 4. 方案与取舍

预览内容怎么从主进程到界面——三案：

| 方案 | 做法 | 代价 |
|---|---|---|
| **甲（选定）** | `momo-file://` 特权协议，只通向工作空间目录；图片 / svg / md 图片直接 URL；HTML 放沙箱 iframe（`allow-scripts`，无同源） | 主进程多一个只读协议入口（路径约束 + 安全评审）；应用 CSP 加 `frame-src` / `img-src` 两处 |
| 乙 | 不开协议：新 IPC 读字节 → blob / data URL | HTML 只能 srcdoc / blob → 继承 CSP，**页内脚本不执行、相对资源加载不到**，带图表的生成页面基本空白；以后要补还得回头做甲 |
| 丙 | HTML 用独立 `WebContentsView`（复用内置浏览器栈），其它走 IPC | 多一套视图生命周期与几何 / 层级叠放；内置浏览器地址策略硬挡 `file://`，仍要另开协议或改策略 |

选甲（负责人 2026-12-25 确认「走你推荐的」）：一次把四种类型做完整（HTML「打开即所见」）；图片不过 base64；一个机制服务四种类型。其余三条各只有一种合理做法（§5.1–5.3）。

## 5. 设计

### 5.1 空白区右键菜单（`FileTree`）

- `FileTree.tsx` 的空白区 `FileContextMenu` 追加两个已有回调：`onReveal`、`onCopyPath`，路径恒为工作空间根 `'.'`（`handleEmptyContextMenu` 已把 `selectedDir` 置 `.`，与「新建文件 / 新建文件夹」的根级语义一致）。
- 复用行级菜单同一套处理：`ipc.file.revealInFolder(ws, '.')`（`shell.showItemInFolder(root)`——在工作空间的上级目录里选中工作空间文件夹，与文件夹行上同名项的语义一致）与 `ipc.file.absolutePath(ws, '.')` → 剪贴板写绝对路径；失败 `alert`（与行级同款）。
- 主进程零改动；补测试锚（`.` 走通 reveal / absolutePath）。

### 5.2 标签页栏溢出滚动（`CodeEditor`）

功能合同（视觉定值见 §5.14）：

- tab 加 `shrink-0`：不再被挤压；tab 名仍 `truncate max-w-[150px]`。
- 结构：`SidebarRestoreButton` 留在原位不参与滚动；tab 装进独立滚动容器（`min-w-0 flex-1 overflow-x-auto`）；容器左右各一个箭头按钮**只在溢出时出现**（`scrollWidth > clientWidth`，`ResizeObserver` + `scroll` 更新）；到左端 / 右端时对应箭头禁用态。
- 滚轮：`wheel` 事件绑在滚动容器上（原生监听、`{ passive: false }`——React 的 `onWheel` 是被动监听，无法 `preventDefault`）；垂直滚轮（`deltaY` 为主）→ `scrollLeft += deltaY`，横向手势（触控板 `deltaX`）照原生滚；指针不在 tab 容器上不接管。
- 活动 tab 自动滚进视野：`activeTab` 变化（新开 / 点击切换 / 关闭后回落）时对活动 tab 元素 `scrollIntoView({ block: 'nearest', inline: 'nearest' })`；不整页滚动。
- 箭头点击：左右各滚容器可视宽度的 80%（平滑滚动）。
- 滚动条：细条常驻可见；`::-webkit-scrollbar` 样式落在滚动容器专用类上（不改全局滚动条）。
- 不新增「关闭其他 / 关闭右侧」——本轮只要「关闭 / 关闭所有」（§5.3）。

### 5.3 标签页右键菜单（`TabContextMenu`，新组件）

- 任意 tab 上 `onContextMenu` → `preventDefault()`，记 `{ x, y, filePath }`；**不改当前激活 tab**（菜单作用对象 = 被右击的 tab）。
- 菜单两项：「关闭」→ `closeTab(被右击的 filePath)`；‖「关闭所有」→ `closeAllTabs()`。
- 外壳照 `FileContextMenu` / `SessionContextMenu` 模式：全屏遮罩（点击 / 右键关闭）+ `useClampedMenuPosition` 视口钳制 + Escape 关闭。
- 有未保存修改（`tabs.some(t => t.dirty)`）时「关闭所有」先弹 `ui/ConfirmDialog`：标题「关闭所有标签页」，正文「有 N 个文件有未保存的修改，关闭后将丢失。」，确认钮「全部关闭」（danger 变体）；取消则不关任何 tab；无 dirty 直接关。
- 「关闭」单个 tab 维持现状不确认（与 tab 上的 × 一致）。
- `closeAllTabs()`（`editor.store` 新增）：清空当前分片 `tabs`、`activeTab = null`、`pendingFileNotice = null`（编辑器回到空态「双击文件打开编辑器」）；仅作用当前工作空间分片。
- 预览 tab 与源码 tab 同列，一视同仁被「关闭 / 关闭所有」关掉。

### 5.4 预览数据模型：编辑器 tab 扩展（`editor.store`）

```ts
export type PreviewKind = 'markdown' | 'html' | 'svg' | 'image';
export type TabView = 'source' | 'preview';

export interface EditorTab {
  filePath: string;
  content: string;            // 图片 tab 恒 ''
  dirty: boolean;
  /** 无预览能力的普通文本为 undefined；md/html/svg 为对应类型；图片为 'image' */
  previewKind?: PreviewKind;
  /** 仅 previewKind 为 markdown/html/svg 时有意义；'image' 恒按预览渲染，不用此字段 */
  view?: TabView;
}
```

| 组合 | 行为 |
|---|---|
| `previewKind` 缺省 | 现状：只有源码（Monaco） |
| `markdown` / `html` / `svg` | 新开 tab 时 `view: 'preview'`（默认预览）；tab 内可切 `source`；源码即现有 Monaco（`detectLanguage` 补 `svg: 'xml'`——`xml` 已在 `PRELOAD_LANG_IDS`） |
| `image` | 恒预览，无工具栏；`content` 永远 `''`、`dirty` 永远 `false` |

- `openFile(filePath, content, workspaceId?, opts?: { previewKind?: PreviewKind; view?: TabView })`：已存在该 `filePath` → **只激活，不改其 `view`**（保留用户在此 tab 上选过的视图）；新 tab 用 `opts` 初始化。
- 新增 `setTabView(filePath, view)`：只对 `markdown / html / svg` 生效；其它 no-op。
- 新增 `closeAllTabs()`（§5.3）。
- `updateContent` / `markSaved` / `closeTab` / `closeTabIfPath` / `renameTab` 语义不变；图片 tab 永远不走 `updateContent`。
- 工作空间分片隔离沿用 `writeSlice`（新字段随 `tabs` 一并镜像）；tabs 仍是内存态、无持久化（与现状一致，无迁移）。

### 5.5 打开文件单一入口（`renderer/src/lib/open-file-at-path.ts`，新）

`previewKindOf(filePath)` 单源（`renderer/src/lib/preview-kind.ts`，纯函数，扩展名转小写判断）：

| 扩展名 | 预览类型 |
|---|---|
| `md` `markdown` | `markdown` |
| `html` `htm` | `html` |
| `svg` | `svg` |
| `png` `jpg` `jpeg` `gif` `webp` `bmp` `ico` `avif` | `image` |

`openFileAtPath({ workspaceId, filePath }): Promise<OpenFileResult>`：

```ts
export type OpenFileResult =
  | { kind: 'opened' }
  | { kind: 'binary'; filePath: string }
  | { kind: 'tooLarge'; filePath: string; size: number }
  | { kind: 'failed'; message: string };
```

流程：`ipc.file.readForEditor(workspaceId, filePath)` → 按 §5.6 返回分派：

| readForEditor 返回 | 动作 |
|---|---|
| `text` + 可预览扩展名 | `openFile(filePath, content, workspaceId, { previewKind, view: 'preview' })` |
| `text` + 其它 | `openFile(filePath, content, workspaceId)`（现状） |
| `image` | `openFile(filePath, '', workspaceId, { previewKind: 'image' })` |
| `binary` / `tooLarge` | 目标空间是当前分片 → `showFileNotice(...)`（现状占位卡）；否则不写当前分片，只返回结果 |
| 抛错 | 返回 `failed`（不抛给调用方） |

消费者：

- `ViewSidebar.handleSelectFile` → `const r = await openFileAtPath(...)`；`r.kind === 'failed'` → `alert('打开失败：' + r.message)`（与文件树其它操作的 alert 风格一致）；文件树行与搜索结果行都经它。
- `MessageBubble.openInEditor`（文件 chip）→ 同一函数：`opened` 正常；`failed` → `markFailed`；`binary` / `tooLarge` 且是跨工作空间（helper 未写当前分片）→ `markFailed` 置灰（与现状失败降级一致）；同空间时占位卡已由 helper 写进当前分片。
- 效果：图片 chip 打开图片预览 tab（不再乱码文本）；md / html / svg chip 打开预览 tab；普通文本 chip 不变；已打开的文件只激活。

### 5.6 `file:readForEditor` 扩展图片分支（主进程）

`EditorFileContent`（`electron/src/main/files/ipc.handlers.ts` 与 `renderer/src/ipc/types.d.ts` 两处独立定义、结构对齐）增一支：

```ts
| { kind: 'image'; size: number }
```

- 判定顺序：扩展名 ∈ 图片集（与 §5.5 同一张表；主进程侧在 `ipc.handlers.ts` 导出 `IMAGE_EXTENSIONS`，跨进程同值、契约测试比对）→ `statSize` → `size > IMAGE_PREVIEW_MAX_BYTES = 20 MiB` → `{ kind: 'tooLarge', size }`，否则 `{ kind: 'image', size }`（**不读内容**，不做 utf-8 往返）。
- 其余扩展名走现状：`stat > EDITOR_PREVIEW_MAX_BYTES (2 MiB)` → tooLarge → 读入复核 → utf-8 往返失败 → binary → text。
- preload 无新通道（`file:readForEditor` 签名不变）。

### 5.7 `momo-file://` 协议（`electron/src/main/files/protocol.ts`，新）

**常量与注册**

- `MOMO_FILE_SCHEME = 'momo-file'`（主进程导出；renderer 侧 `renderer/src/lib/momo-file-url.ts` 同值常量 + URL 构造器，契约锁比对）。
- `registerSchemesAsPrivileged`（`main/index.ts`，与另两个 scheme 同址）：`{ scheme: MOMO_FILE_SCHEME, privileges: { standard: true, stream: true, corsEnabled: true } }`。`corsEnabled` 只为让 CORS 模式资源（ES 模块脚本、`@font-face` 本地字体）能加载——响应里的 CORS 头只给 `.js` / `.mjs` 与字体扩展名（见下）；实施期真机验证 ES 模块脚本与本地字体无需 `supportFetchAPI` 即可加载，**不开** `supportFetchAPI`（也正因不开，沙箱页面的 `fetch` / XHR 对 `momo-file:` 在 scheme 层即被拒——`fetch('./app.js')` 同样抛，比 CORS 头更严）。**不开** `bypassCSP`、`allowServiceWorkers`。
- handler 注册：`main/index.ts` boot 内与 `registerPluginPanelProtocol(protocol)` 同区域调 `registerFilePreviewProtocol(protocol)`（`ProtocolLike` 结构性注入，单测零 Electron import——照 `plugin/protocol.ts`）。

**URL 形态**

`momo-file://workspace/<workspaceId>/<段1>/<段2>/…`

- host 恒为字面 `workspace`；首段是 workspaceId；其余段是工作空间相对路径逐段 `encodeURIComponent`。
- renderer 构造器 `momoFileUrl(workspaceId, relPath)`：逐段编码拼接。

**handler 校验顺序**

1. 方法非 GET / HEAD → 405。
2. `new URL` 解析失败 → 403。
3. host ≠ `workspace` 或路径不足 2 段 → 403。
4. 逐段 decode：非法 percent / 空段 / `..` / 反斜杠 / NUL → 403（照 `plugin/protocol.ts` 的 `safeSegments`）。
5. `getWorkspace(workspaceId)` 不存在 → 404。
6. 相对路径 → 复用与 `file:*` IPC 同一份 `WorkspaceFS`（`getWorkspaceFs` / `fsCache`）的 `assertInWorkspace(rel)`（字符串边界 + 符号链接锚点 + `.git` 保护）；抛错 → 403。
7. 扩展名 MIME 白名单（见下）；未命中 → 415。
8. `stat`：不存在 / 非普通文件 → 404；`size > FILE_PROTOCOL_MAX_BYTES = 50 MiB` → 413。
9. HEAD 无 body；GET 读文件返回 Response。
10. 响应头：`Content-Type`（白名单值）、`Content-Length`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`；`.js` / `.mjs` 与 `.woff2` `.woff` `.ttf` `.otf` 另带 `Access-Control-Allow-Origin: *`（CORS 模式资源需要），其余类型不带 CORS 头。不加响应 CSP。

**MIME 白名单**（16 行 / 20 个扩展名）

| 扩展名 | Content-Type |
|---|---|
| `.html` `.htm` | `text/html; charset=utf-8` |
| `.css` | `text/css; charset=utf-8` |
| `.js` `.mjs` | `text/javascript; charset=utf-8` |
| `.json` `.map` | `application/json; charset=utf-8` |
| `.svg` | `image/svg+xml` |
| `.png` | `image/png` |
| `.jpg` `.jpeg` | `image/jpeg` |
| `.gif` | `image/gif` |
| `.webp` | `image/webp` |
| `.bmp` | `image/bmp` |
| `.ico` | `image/x-icon` |
| `.avif` | `image/avif` |
| `.woff2` | `font/woff2` |
| `.woff` | `font/woff` |
| `.ttf` | `font/ttf` |
| `.otf` | `font/otf` |

不在表内（含 `.mp4/.webm/.mp3/.wav` 音视频、`.md`、`.txt`）→ 415；不提供 Range、目录、写入。

**CORS 作用域**：只有 `.js` / `.mjs`（ES 模块脚本与模块内相对 `import`）与四个字体扩展名带 `Access-Control-Allow-Origin: *`（只为这两类 CORS 模式资源服务，让 ES 模块脚本与本地字体可加载）；`.json` / `.css` / 图片等不带。**`fetch` / XHR 对 `momo-file:` 在 scheme 层即被拒**（`supportFetchAPI` 不开——连 ACAO 作用域内的 `.js` 也 `fetch('./app.js')` 抛 `TypeError`，读不到任何本地文件内容）；JSON 模块导入照旧缺 ACAO 被挡（`.js` 经协议可执行，等价于 `<script src>` 能做的事，不构成新的读取面）。

**子 frame 导航闸（`window.ts`）**

- `win.webContents.on('will-frame-navigate', details => …)`：仅当 `!details.isMainFrame` 时进入判定。**预览上下文判定**：取被导航 frame（`details.frame`，可能为 null 则退回 `details.initiator`）沿 `WebFrameMain.parent` 上溯的整条链（含被导航 frame 自身）；链上**任一** frame 当前文档是 `momo-file://workspace/…` → 该 frame 处于预览上下文（覆盖页面自己新建的嵌套 iframe：其自身还是 about:blank，但父链里有预览 frame）。非预览上下文（插件面板等其它 iframe）不拦不改。预览上下文内：放行的目标仅限 `momo-file://workspace/<id>/…` 且末段扩展名 `.html` / `.htm`；其余一律 `preventDefault()`（页内 `location.href='https://…'`、`<meta refresh>`、外链点击、嵌套 iframe 指向外网都被挡）。判定抽成纯函数 `isAllowedPreviewNavigation(ancestorUrls: string[], targetUrl: string)`（ancestorUrls = 被导航 frame 及其父链的当前 URL）便于单测。
- 主 frame 既有 `will-navigate` / `setWindowOpenHandler` 一字不动。

### 5.8 HTML 预览（`HtmlPreview`）

- `<iframe sandbox="allow-scripts" src={momoFileUrl(workspaceId, tab.filePath)} title={tab.filePath} />`：sandbox 属性恒为写死字符串 `allow-scripts`（回归锁断言）；**无** `allow-same-origin` / `allow-popups` / `allow-forms` / `allow-modals` / `allow-downloads` / `allow-top-navigation`。
- 可见区域吃满编辑器主区；iframe 内容里相对路径的 CSS / 经典脚本 / ES 模块脚本 / 图片 / 本地字体经协议加载（ES 模块与字体的 CORS 要求由 §5.7 的 ACAO 作用域满足；`fetch` / XHR 对 `momo-file:` 在 scheme 层被拒——`supportFetchAPI` 不开，`fetch('./app.js')` 同样抛；JSON 模块导入缺 ACAO 被挡，见 §8）。
- 重载：React `key` 计数（点「刷新」或保存后 → key+1 重建）；工具栏见 §5.11。
- 页面导航：工作空间内 `.html` 相对链接可在 iframe 内跳转（tab 的 `filePath` 不变；切「源码」仍显示该 tab 的文件）；外链与其它 scheme 静默被挡（§5.7 导航闸）。
- 无 postMessage 桥、无注入脚本——页面与父应用零通信。

### 5.9 Markdown 预览

- **渲染管线复用 `MarkdownBody`**（react-markdown + remark-gfm + 既有 `CodeBlock` / `SafeAnchor` / `table` 覆写；raw HTML 不渲染——现状不变），不新建第二套 markdown 管线。给它加两个**可选** prop（缺省逐字走现状，30 个既有调用方零变化）：
  - `variant?: 'chat' | 'document'`（缺省 `'chat'`）：`'document'` 时外层加 `md-document` 类（文档排版：段落间距、标题层级、列表 / 引用 / 表格留白；样式定值进预览门禁），不套聊天用的 `[&_p]:my-0` 紧凑规则。
  - `fileContext?: { workspaceId: string; filePath: string; onOpenFile: (workspaceId: string, relPath: string) => void }`：
    - `img`：`src` 为 `data:` / `blob:` → 原样；相对路径 → 路径部分解码一次（作者手写的 `%XX` 与上游 `mdast-util-to-hast` 的 `normalizeUri` percent-encode 一并还原）后相对 `filePath` 所在目录解析并做 `..` 归一，落回工作空间内 → `momoFileUrl(workspaceId, resolved)` 单次编码；越出工作空间 / 绝对路径 → 不渲染该图；`http(s):` 远程图片 → 不改应用 CSP（`img-src` 不含 http(s)，与聊天正文现状一致）→ 浏览器按 CSP 拦截，本轮不加载（见 §8 与裁定 11）。
    - `a`：`#…` → 页内锚点滚动（不走 `SafeAnchor` 的 `window.open`；fragment 解码后与标题 slug id 同字面）；标题由 remark 插件生成唯一 slug id（trim → 小写 → 去标点 → 空格转 `-`，同文档重复按 `-1` / `-2` 递增）；`http:` / `https:` / `mailto:` → 既有 `SafeAnchor`（系统浏览器）；相对路径 → 路径部分解码一次（同 img）后解析到工作空间内 → `openFileAtPath` 打开（与文件树同一入口；存在性由打开流程判定）；其它 scheme / 越界 → `preventDefault` 不动作。**解码后命中 scheme / 以 `//` 开头 / 空路径时不渲染解码后的 `href`**（省略 `href`、`resolved = null`）——`defaultUrlTransform` 只在原始串上做 scheme 检查，解码会把 `javascript%3Aalert(1)` 这类已清掉的危险 scheme 重新带回 DOM；该 `href` 会被非主键点击经 Electron 的 `setWindowOpenHandler` 转给 `shell.openExternal`（终审 Important #1，`87b402e9`）。
- 内容来源：`tab.content`（含未保存修改，切到预览即时反映）；预览主区自身可滚动。

### 5.10 SVG / 图片预览

- **SVG**（`SvgPreview`）：`Blob([tab.content], { type: 'image/svg+xml' })` → `URL.createObjectURL` → `<img>`；`content` 变即重建、revoke 旧 URL，卸载 revoke。渲染自 `tab.content`（含未保存修改，实时；与 md 同款）；`<img>` 载入的 SVG 不执行脚本。`onError` → 居中失败态「SVG 无法显示」+ `filePath`。
- **图片**（`ImagePreview`）：`<img src={momoFileUrl(workspaceId, filePath)}>`；主区 `flex-1 flex items-center justify-center overflow-auto` + 留白（定值进预览）；`max-w-full max-h-full object-contain`（小图按原尺寸居中，不强制放大）；`onError` → 居中失败态「图片无法加载」+ `filePath`；无工具栏。> 20 MiB 已在打开前转 `tooLarge` 占位卡（§5.6）。
- **预览分发**（`PreviewPane`）：当前激活 tab 按 `previewKind` 渲染——`markdown` → `MarkdownPreview`（`MarkdownBody variant="document" fileContext=…`）；`html` → `HtmlPreview`；`svg` → `SvgPreview`；`image` → `ImagePreview`。`view === 'source'`（或普通文本）→ 现有 Monaco。

### 5.11 预览工具栏（`PreviewToolbar`，新）

- 渲染条件：当前激活 tab 的 `previewKind` 为 `markdown` / `html` / `svg`（`image` 无工具栏、普通文本无工具栏）。
- 最右（**恒贴最右**）：视图切换「预览 / 源码」（复用 `ui/Segmented` 或等效描边双按钮——形态以预览确认）→ `setTabView(activeTab, view)`。**〔2026-12-25 负责人预览反馈：「预览和源码按钮放在最右边」〕**
- 切换左侧（仅 HTML 预览态）：`IconButton`「刷新」（重载 iframe）+ dirty 时一行提示文字「有未保存的修改，预览的是磁盘上的版本」；其余预览类型（md / svg）与非预览态工具栏左侧为空。
- 布局：tab 栏下方一行（高、字号、间距定值进预览），底边 `border-b border-subtle`，`bg-surface-1`。
- **保存守卫**（`CodeEditor.handleSave`）：`previewKind === 'image'` → 不动作（防把 `content=''` 写回磁盘）；其它照现状写 `tab.content` → `markSaved`；保存成功后若激活 tab 是 HTML 且处于预览态 → iframe key+1 重载（dirty 提示随之消失）。md / svg 保存不重载（预览渲染的就是 `content`）。

### 5.12 消息气泡文件 chip 改走同一入口

见 §5.5 消费者第 2 条。`ContextImageThumb`（气泡内图片缩略图，走 `asset:readDataUrl`）不在本轮范围、零改动。

### 5.13 安全边界（威胁与对策）

| 面 | 约束 |
|---|---|
| 协议可读范围 | 只读、仅工作空间目录内（`WorkspaceFS.assertInWorkspace`：字符串边界 + 符号链接锚点 + `.git` 保护）；逐段解码拒绝 `..` / 反斜杠 / NUL / 空段；未知 workspace 404 |
| 协议资源类型 | 静态资源白名单（§5.7 表），未命中 415；仅 GET / HEAD；单文件 ≤ 50 MiB；`nosniff` + `no-store` |
| 沙箱页面读其它本地文件 | HTML 文档在 `sandbox="allow-scripts"` iframe 里 = opaque origin：不能读父 DOM、拿不到 preload / IPC、不能弹窗 / 表单提交 / 下载 / 导航顶层 / 弹模态；`supportFetchAPI` 不开 → `fetch` / XHR 对 `momo-file:` 在 scheme 层被拒（`fetch('./app.js')` 同样抛）；CORS 头只给 `.js` / `.mjs` 与字体（§5.7，只为 ES 模块与本地字体服务），`import` JSON 缺 ACAO 仍被挡；经典脚本 / CSS / 图片 / 本地字体 / ES 模块脚本（CORS 作用域内）可加载，跨源内容无法被页面读出（`.js` 可执行 = 等价于 `<script src>`，不构成新读取面） |
| 页面导航 | 子 frame 导航闸（§5.7）：预览上下文（被导航 frame 或其父链含预览 frame，含页面自建的嵌套 iframe）只能跳到工作空间内 `.html` / `.htm`；外链、其它 scheme、meta refresh、嵌套 iframe 指外网都被 `preventDefault`；不干预插件面板 iframe 与主 frame |
| 应用自身 | CSP 只加 `frame-src` / `img-src` 的 `momo-file:`（md 图片与协议 iframe 用）；`script-src` / `connect-src` / `default-src` 不变——应用不能把它当脚本执行或 `fetch`；应用读文件正文仍只走既有 IPC |
| 已有面不变 | 顶层 `will-navigate` / `setWindowOpenHandler`、`momo-plugin://`（origin = `momo-plugin://<id>` 隔离）、`browser-shot://`、`asset:readDataUrl` 路径白名单全部原样 |
| 接受的取舍 | 预览页面可访问外网（CDN 字体 / 脚本 / 远程图片），与在浏览器打开该文件一致；协议**无请求方绑定**——预览页面引用白名单静态资源时按 URL 里的 workspaceId 取（知道别的工作空间 id 就能加载该空间的静态资源；工作空间 id 是随机 UUID、预览页面无从枚举，跨源内容读不出来，脚本 / 字体 / 图片最多只能被加载）→ 记为已知限制，不做每预览令牌绑定 |

### 5.14 静态预览门禁（P1）与定值合同

- 本设计全部 UI 改动为 P1：写产品代码前先出 `.omo/previews/2026-12-25-file-module-optimization.html`（明暗双主题并排、真实 token、lucide 内联 SVG、静态近似）：
  1. 空白区右键菜单 before / after（新增两项在菜单中的位置）；
  2. tab 栏溢出 before / after（箭头、细滚动条、活动 tab 进视野、到端禁用态）；
  3. tab 右键菜单（关闭 / 关闭所有）+ 未保存确认弹窗（`ConfirmDialog`）；
  4. 四种预览 after（md 文档、html 页面、svg、图片）+ 预览工具栏（预览态 / 源码态 / HTML dirty 提示 + 刷新）。
- 预览两轮获批（2026-12-25：首轮反馈「预览和源码按钮放在最右边」已并入）后抽定的**定值清单**（`.omo/previews/2026-12-25-file-module-optimization.html` 与 `.superpowers/sdd/2026-12-25-file-module-optimization/task-1-report.md`「定值摘要」为源；实现按此逐项对照 + 截图验收）：

**右键菜单（`FileContextMenu` 外壳，`TabContextMenu` 同壳）**：容器 `min-w-[120px]`、`py-1`、`bg-surface-1`、`border border-subtle`、`rounded`（4px）、`shadow-lg`、`text-sm text-secondary`；条目 `px-3 py-1`（高 28px）、hover `bg-surface-active` + `text-primary`、无图标；分隔线 `border-t border-subtle my-1`。空白区 after 5 项共 129px：新建文件 / 新建文件夹 ‖ 打开所在目录 / 复制路径（不出现「用外部应用打开」）；tab 右键菜单 2 项（关闭 / 关闭所有）高 64px、右击不改激活 tab。

**Tab 与溢出滚动**：tab 高 32px（`px-3 py-1.5`、14px、`shrink-0`）、名称 `max-w-[150px] truncate`、`X` 12px `ml-1`、dirty `●` 在名称前（`gap-2`）；活动 `bg-surface-2`、非活动 hover `bg-surface-3`、右边线 `border-r border-subtle`。滚动容器 `flex-1 min-w-0 overflow-x-auto` + 专用类（`::-webkit-scrollbar { height: 4px }`、thumb `rgb(var(--border-strong))`、圆角 2px、轨道透明、溢出时常驻可见）。左右箭头**仅溢出时出现**：宽 28px、高随行（不溢出 32px / 溢出 36px 含滚动条）、整块为命中区；`ChevronLeft` / `ChevronRight` 16px / 1.75；常态 `text-secondary`、hover `bg-surface-3` + `text-primary`、禁用 `text-disabled`；与 tab 之间 1px `border-subtle`；点击滚可视宽 80%（平滑）。行高：不溢出 33px（32 + 1 底边线）、溢出 37px（32 + 4 滚动条 + 1）。活动 tab 自动 `scrollIntoView({ block: 'nearest', inline: 'nearest' })`；`SidebarRestoreButton` 留在原位不参与滚动。

**预览工具栏（`PreviewToolbar`）**：高 40px（`h-10`）、`px-3`、`bg-surface-1`、底边 `border-b border-subtle`；**整组靠右（`justify-end`）、`gap-2`（8px）**——最右端恒为「预览 / 源码」`Segmented`（沿用 `ui/Segmented`：外高 34px，按钮高 28px / `px-3` / 13px / 500 / 圆角 4px，容器圆角 6px `border-subtle` `bg-surface-2`，选中 `bg-surface-active` + `text-accent-600 dark:text-accent-300`，未选中 `text-secondary`）；Segmented 左侧仅 HTML 预览态出现，从左到右为 dirty 提示（12px / 行高 16px / `text-status-warning` / 纯文字「有未保存的修改，预览的是磁盘上的版本」）→ 刷新 `IconButton`（28×28、圆角 6px、`RotateCw` 16px / 1.75、常态 `text-secondary`、hover `bg-surface-3` + `text-primary`）→ Segmented（dirty=false 时只剩「刷新 → Segmented」）。源码态 / md / svg 预览态：工具栏只有最右端 Segmented；图片与普通文本无工具栏；`previewKind ∈ {markdown, html, svg}` 的 tab 恒显工具栏（含源码态）。

**md 文档（`.md-document`）**：列宽 `max-w-[760px]` 居中、内边距 `28px 32px 44px`；正文 14px / 行高 1.75 `text-primary`；h1 24px / 600 / 行高 1.35 / 下距 14px / `letter-spacing: -0.01em`；h2 18px / 600 / 行高 1.4 / 上 22 下 10 / `pb-1.5`（6px）+ 底边 1px `border-subtle`；h3 15px / 600 / 行高 1.5 / 上 18 下 8；段落下距 12px、`strong` 600、链接 `text-accent-600 dark:text-accent-300` 下划线 `underline-offset-2`；列表上 6 下 12、`pl-[22px]`、项间 4px、`::marker` `text-tertiary`；引用上 10 下 12、左边 3px `border-strong`、`pl-3`、`text-secondary`；表格 13px / 行高 1.6、单元 `px-3 py-1.5`、边 1px `border-strong`、左/顶对齐、th `bg-surface-3` 600、外距 `8px 0 14px`（`.md-table-wrap` 横滚）；代码块复用 `.md-codeblock`（圆角 8px、`border-subtle`、`bg-surface-1`、外距 `10px 0 14px`、语言标签行 `px-3 py-1` 11px mono `text-tertiary`、`pre` `px-3 py-2.5` 12.5px / 1.6 mono `text-primary`）；行内 code 12.5px mono、`bg-surface-2` `border-subtle` 圆角 4px `px-[5px] py-px`；图片 `max-w-full` 圆角 6px 块级上距 10px。

**svg / 图片 / 失败态**：主区 `flex-1 flex items-center justify-center overflow-auto p-6 bg-canvas`；媒体 `max-w-full max-h-full object-contain`（小图按原尺寸居中不放大）；图片无工具栏、svg 有（仅最右端 Segmented）；失败态对齐 `FilePreviewNotice`：居中列 `max-w-[380px] px-6`，40px 图标 `text-tertiary` 下距 12px（图片 `ImageOff`、SVG 图像图标），标题 14px / 600 / 行高 20 下距 6px，路径 12px / 16px mono `text-tertiary break-all`；文案「图片无法加载」/「SVG 无法显示」+ `filePath`。

**未保存确认弹窗（`ui/ConfirmDialog` 现成件，不再改样式）**：width 400、`border-strong` `bg-surface-1` 圆角 8px `shadow-2xl`、遮罩 `bg-backdrop`；标题 14px / 600、正文 14px / 1.5 `text-secondary`、按钮「取消」（ghost）+「全部关闭」（danger）；文案固定：标题「关闭所有标签页」，正文「有 N 个文件有未保存的修改，关闭后将丢失。」。

## 6. 测试与回归锁

**electron**

- `electron/tests/files/protocol.test.ts`（新）：URL 解析与校验矩阵——方法（POST → 405、HEAD 无 body）、host 错 / 段数不足 / 非法 percent / `..` / 反斜杠 / NUL → 403、未知 workspace → 404、越界与符号链接逃逸 → 403（真实临时目录 WorkspaceFS）、`.git` 下文件 → 403、未知扩展名 → 415、缺失 / 目录 → 404、正常 GET → 200 + MIME + `X-Content-Type-Options: nosniff` + `Cache-Control: no-store`、> 50 MiB → 413（稀疏文件或桩 stat）、`momo-file://workspace/<ws>/a/b.png` 编码段往返（中文名 / 空格）；**CORS 作用域**：`.js` / `.mjs` / `.woff2` 响应带 `Access-Control-Allow-Origin: *`，`.json` / `.css` / `.png` 不带；`registerSchemesAsPrivileged` 含 `corsEnabled: true`（读 `main/index.ts` 断言）。
- `electron/tests/files/ipc.handlers.test.ts`（扩）：`readForEditor` 图片分支——小图 → `{ kind:'image', size }` 且未读内容；> 20 MiB → `tooLarge`；非图片二进制仍 `binary`；md / html / svg 仍 `text`；2 MiB 文本闸门不变；`absolutePath('.')` / `revealInFolder('.')` 走通。
- 契约锁：主进程 `IMAGE_EXTENSIONS` 与 renderer `preview-kind.ts` 图片扩展集一致；`MOMO_FILE_SCHEME` 两侧一致；`renderer/index.html` CSP 含 `frame-src` 的 `momo-file:` 与 `img-src` 的 `momo-file:`（读文件断言）；`window.ts` 导航闸纯函数 `isAllowedPreviewNavigation(ancestorUrls, targetUrl)` 单测（链含 momo-file 且目标为 momo-file html → 放行；链含 momo-file 且目标为外链 / 其它扩展 → 拒；链不含 momo-file（插件面板 / 嵌套于非预览页）→ 不介入；接线锁：监听器注册在 `createMainWindow`）。

**renderer**

- `stores/editor.store.test.ts`（扩）：`openFile` 带 `previewKind` / `view` 初始化；再打开已存在文件只激活、不改 `view`；`setTabView` 正反（image / 普通文本 no-op）；`closeAllTabs` 清 tabs / activeTab / pendingFileNotice，且只清当前分片；`closeTabIfPath` / `renameTab` 对预览 tab 生效。
- `lib/preview-kind.test.ts` + `lib/open-file-at-path.test.ts`（新）：扩展名表（含大小写 / 无扩展名 / 双后缀）；分派矩阵（text + 预览扩展 → 预览 tab；text + 普通 → 源码 tab；image → 图片 tab；binary / tooLarge 同空间 → 占位卡、跨空间 → 不写当前分片只返回；抛错 → failed）。
- `components/editor/CodeEditor.test.tsx`（新）：tab 栏溢出逻辑（纯函数抽出的 `computeTabScrollState`：溢出 / 两端禁用）；活动 tab 变化触发 `scrollIntoView`；右键 → 菜单出现且不改激活 tab；「关闭」关被右击的 tab；「关闭所有」无 dirty 直接清空、有 dirty 弹 `ConfirmDialog`、取消不关、确认全关；预览切换（点「源码」→ Monaco，点「预览」→ 预览）；图片 tab 上 ⌘S 不调 `ipc.file.write`；HTML 保存后 iframe 重建；dirty 提示只在 HTML 预览态显示。
- `components/editor/HtmlPreview.test.tsx` / `SvgPreview.test.tsx` / `ImagePreview.test.tsx` / `MarkdownPreview.test.tsx` / `TabContextMenu.test.tsx` / `PreviewToolbar.test.tsx`（新）：iframe `sandbox="allow-scripts"` 精确断言、`src` 为 `momo-file://workspace/<ws>/…` 编码形态；svg blob URL 创建 / revoke、内容更新重建；图片 `src` 与 onError 失败态；md 相对图片 → `momo-file` URL、越界丢弃、外链走 SafeAnchor、`#` 锚点不 `window.open`、相对链接调 `onOpenFile`、代码块走 `CodeBlock`。
- `components/im/MarkdownBody.test.tsx`（扩）：缺省行为逐字不变（既有用例全绿）；`variant="document"` 出 `md-document`；`fileContext` 下 img / a 三态。
- `components/files/FileTree.test.tsx`（扩）：空白区菜单显示「打开所在目录」「复制路径」，点击分别调 `revealInFolder(ws, '.')` 与 `absolutePath(ws, '.')` + 写剪贴板；行级菜单行为不变。
- `components/layout/ViewSidebar.test.tsx`（改）：`handleSelectFile` 走统一入口——文本、预览扩展、图片、binary、tooLarge、failed（alert）。
- `components/im/MessageBubble.test.tsx`（改）：文件 chip 走统一入口——图片 → 预览 tab（不再 `ipc.file.read`）；文本不变；失败置灰；跨空间 binary 置灰。
- 先红后绿：新增 / 改写的界面与主进程用例在改动前代码上确认失败，实现后全绿。

**验收（`momo-acceptance`，隔离实例 + 构建产物直启）**

- 空白区右键两项 → 打开所在目录 / 剪贴板拿到工作空间绝对路径（含中文路径）。
- tab 溢出：开 20 个文件 → 箭头出现、滚轮横滚、活动 tab 自动进视野、到端禁用。
- tab 右键：关闭单个（含非激活 tab）；有未保存修改时关闭所有 → 确认弹窗 → 确认后全关、取消保留。
- 四种预览：md（GFM 表格 / 代码块高亮 / 相对图片 / 锚点 / 相对链接打开）、html（页内脚本运行、相对 css / js / img 加载、外链点击无反应、页内 .html 链接跳转、改源码未保存切预览见 dirty 提示、保存后重载、源码切换）、svg（预览 ↔ 源码、改源码未保存预览实时变）、图片（预览、中文文件名、> 20 MiB 占位卡）。
- 消息 chip：图片预览、md 预览、普通文本源码。
- 存量锚：工作空间里已存在的旧 md / 嵌套目录图片 / 中文文件名均可预览；存量 tab 上再点同一文件只激活不改视图。
- 安全冒烟：HTML 里 `fetch` 读不到工作空间其它文件（`supportFetchAPI` 不开 → `fetch` 在 scheme 层被拒）；`<script src>` 越界路径 403；`<a target="_top">` 改不了应用地址；`window.parent.document` 访问被拒。
- 门禁：build / typecheck / lint 退 0；两个 workspace 全量测试数字回填。

## 7. 实施面（文件清单）

| 文件 | 改动 |
|---|---|
| `electron/src/main/index.ts` | `registerSchemesAsPrivileged` 增 `momo-file`；boot 注册协议 handler |
| `electron/src/main/files/protocol.ts`（新） | `MOMO_FILE_SCHEME`、`registerFilePreviewProtocol`、MIME 白名单、50 MiB 上限、逐段校验 |
| `electron/src/main/files/ipc.handlers.ts` | `readForEditor` 增图片分支（`IMAGE_EXTENSIONS`、`IMAGE_PREVIEW_MAX_BYTES = 20 MiB`）；`getWorkspaceFs` / `fsCache` 供协议复用；`EditorFileContent` 增 `image` |
| `electron/src/main/window.ts` | `will-frame-navigate` 子 frame 导航闸 + `isAllowedPreviewNavigation` 纯函数 |
| `renderer/index.html` | CSP：`frame-src`、`img-src` 加 `momo-file:` |
| `renderer/src/ipc/types.d.ts` | `EditorFileContent` 增 `{ kind: 'image'; size: number }` 及注释 |
| `renderer/src/lib/momo-file-url.ts`（新） | scheme 常量 + `momoFileUrl(workspaceId, relPath)` 逐段编码 |
| `renderer/src/lib/preview-kind.ts`（新） | 扩展名 → `PreviewKind` 单源 |
| `renderer/src/lib/open-file-at-path.ts`（新） | 统一打开入口（§5.5） |
| `renderer/src/stores/editor.store.ts` | `EditorTab` 扩 `previewKind` / `view`；`openFile` 选项；`setTabView`；`closeAllTabs` |
| `renderer/src/components/layout/ViewSidebar.tsx` | `handleSelectFile` 改调统一入口 |
| `renderer/src/components/im/MessageBubble.tsx` | `openInEditor` 改调统一入口 |
| `renderer/src/components/files/FileTree.tsx` | 空白区菜单传 `onReveal` / `onCopyPath`（`'.'`） |
| `renderer/src/components/editor/CodeEditor.tsx` | tab 栏滚动（容器 / 滚轮 / 箭头 / 自动滚进视野）、tab 右键菜单、`PreviewToolbar` 挂载、按 `previewKind` 分发预览、保存守卫、⌘S、`detectLanguage` 补 `svg: 'xml'` |
| `renderer/src/components/editor/TabContextMenu.tsx`（新） | 关闭 / 关闭所有 |
| `renderer/src/components/editor/PreviewToolbar.tsx`（新） | 预览 / 源码切换、刷新、dirty 提示 |
| `renderer/src/components/editor/PreviewPane.tsx`（新） | 四种预览分发 |
| `renderer/src/components/editor/MarkdownPreview.tsx`（新） | md 预览（`MarkdownBody variant="document"` + 相对资源解析） |
| `renderer/src/components/editor/HtmlPreview.tsx` / `SvgPreview.tsx` / `ImagePreview.tsx`（新） | 各预览 |
| `renderer/src/components/im/MarkdownBody.tsx` | 可选 `variant` + `fileContext`（img / a 覆写；缺省零变化） |
| `renderer/src/styles/globals.css` | `md-document` 文档排版 + tab 滚动容器滚动条样式（定值来自预览） |
| 测试 | 上述 §6 的 electron 2 个文件 + renderer 新增 / 扩展文件 |

## 8. 已知限制

- **HTML 预览显示磁盘版本**：tabs 的 `content` 是打开时的快照；HTML 页要加载相对资源只能走协议 URL（磁盘）。改源码未保存时预览有 dirty 提示、保存后自动重载；md / svg 预览渲染 `tab.content`（含未保存修改，实时）。
- **HTML 页内外链点击无反应**（子 frame 导航闸一律挡）；工作空间内 `.html` 相对链接可在 iframe 内跳转（tab 的 `filePath` 不变，切「源码」仍显示原文件）。
- **HTML 页引用本地音视频不播**（协议白名单不含 mp4 / webm / mp3 / wav，也不支持 Range）；要看看用「用外部应用打开」。
- **预览页面可访问外网**（CDN 字体 / 脚本 / 远程图片）——与浏览器打开该文件一致。
- **md 预览里的远程图片（http / https）不加载**：应用 CSP `img-src` 不含 http(s)（与聊天正文现状一致）；放开需要改全局 CSP（聊天正文也会开始显示远程图），本轮不改（裁定 11）。
- **HTML 页里 `fetch` / XHR 读本地文件不工作**（含 `fetch('./data.json')`、`fetch('./app.js')`、JSON 模块导入）——`supportFetchAPI` 不开 → `fetch` / XHR 对 `momo-file:` 在 scheme 层即被拒（`TypeError`）；ACAO 只为 `.js` / `.mjs`（ES 模块脚本）与四个字体扩展名服务，JSON 模块导入缺 ACAO 仍被挡（裁定 12）。
- **协议无请求方绑定**：知道另一工作空间 id 的预览页面可加载它的白名单静态资源（随机 UUID、无从枚举；内容跨源读不出）——已接受的取舍（裁定 13）。
- **无文件监听**：磁盘上的外部改动不会自动刷新已打开的预览（HTML 有「刷新」按钮；md / svg 需重开 tab）。
- **无缩放 / 旋转 / 平移**（图片只做适配显示）；无分屏、无导图。
- **超限**：md / html / svg 文本 > 2 MiB 仍走占位卡（不预览不编辑）；图片 > 20 MiB 走占位卡；协议单文件 > 50 MiB 413。
- **md 的 raw HTML 不渲染**（现有 `MarkdownBody` 无 rehype-raw）；数学公式 / mermaid 不渲染。
- **默认视图不持久化**：重开（关闭后再开）预览类文件回到默认「预览」；已打开的 tab 上再点同一文件只激活、保留你切过的视图。
- **✕ 单个关闭不提示未保存修改**（现状不变）；只有「关闭所有」在有 dirty 时确认。
- **Windows 实机未验**（路径编码段 / 反斜杠规则沿用 `WorkspaceFS` 的跨平台语义，随项目惯例待负责人复验）。

## 9. 我做的裁定（设计期，请顺手确认）

1. 预览做成真正的 tab（不是瞬态卡片）；md / html / svg 新开默认「预览」、可切「源码」；图片只有预览。
2. 有未保存修改时「关闭所有」先确认；单个关闭维持现状不确认。
3. 图片预览上限 20 MiB（超过走现有占位卡）；协议单文件上限 50 MiB；文本 2 MiB 闸门不变（现在对 md / html / svg 的源码与预览同样生效）。
4. HTML 预览渲染磁盘版本 + dirty 提示 + 保存后重载；md / svg 预览渲染 tab 内容（实时含未保存修改）。
5. 协议只服务静态资源白名单（16 行 / 20 个扩展名）、只 GET / HEAD、无 Range、无 `fetch`（不开 `supportFetchAPI`）、无音视频。
6. HTML 页面外链一律挡（不自动拉起系统浏览器）；工作空间内 `.html` 链接可在预览 iframe 内跳转。
7. Markdown 复用 `MarkdownBody`（加可选 `variant` / `fileContext`）；`#` 锚点页内滚、外链系统浏览器、相对链接用统一入口打开、越界图片不渲染；远程图片（http/https）不加载（应用 CSP 现状，与聊天正文一致）。
8. 消息气泡文件 chip 并入统一打开入口（修掉图片乱码文本）。
9. 预览页面可加载外网资源（与浏览器一致）。
10. `closeAllTabs` 同时清 `pendingFileNotice`（回到空态）。
11. **md 预览的远程图片保持不加载**（应用 CSP `img-src` 不放 http(s)，与聊天正文现状一致）；要放开需改全局 CSP（聊天正文也会开始显示远程图）——**这一条最可能需要你否决**。
12. 协议开 `corsEnabled` + 对 `.js` / `.mjs` 与字体扩展名给 `Access-Control-Allow-Origin: *`（ES 模块脚本与本地字体可加载）；其它类型不带 CORS 头；`supportFetchAPI` 不开 → `fetch` / XHR 对 `momo-file:` 在 scheme 层被拒（`fetch('./app.js')` 同样抛），JSON 模块导入缺 ACAO 仍被挡。
13. 协议不做每预览令牌绑定（按 URL 里的 workspaceId 取，无请求方绑定）——跨工作空间静态资源加载记为已知限制；子 frame 导航闸改用「父链含预览 frame」的预览上下文判定（覆盖页面自建的嵌套 iframe）。

## 附录 A：负责人裁定记录

- 2026-12-25：负责人确认设计稿（「没有问题」），§9 全部 13 条裁定照准——含裁定 11（md 预览远程图片保持不加载，不改全局 CSP，要放开另行裁定）。
- 2026-12-25 静态预览第一轮反馈：「预览和源码按钮放在最右边」——已改预览、§5.11 与计划 Task 13（工具栏顺序：最右恒为「预览 / 源码」切换，其左侧依次是刷新与 dirty 提示〔仅 HTML 预览态〕）。
- 2026-12-25 静态预览第二轮确认（「没有问题」）：定值清单已回填 §5.14（预览文件 `.omo/previews/2026-12-25-file-module-optimization.html`，gitignored）。

## 附录 B：Builder Check（2026-12-25，独立评审 subagent `ses_d550cb4deffeeiecSAQ74xyoDv`）

四问与处置：

| # | 评审的问题 | 处置 |
|---|---|---|
| 1 | 预览页面要不要限定只能取自己工作空间的资源？协议无请求方绑定（知道别的工作空间 id 就能取）；新嵌套 iframe 当前文档还不是 `momo-file:`，导航闸盖不住 | 协议不做请求方绑定——跨工作空间静态资源加载记为已知限制并改准 §5.13 措辞（裁定 13）；导航闸改为「被导航 frame 或其父链含预览 frame 即预览上下文」判定，嵌套 iframe 一并受约束（§5.7） |
| 2 | HTML 预览要不要支持本地字体与 ES 模块脚本？（opaque origin + 无 CORS 头 → CORS 模式资源被挡） | 支持：`corsEnabled: true` + ACAO `*` 只给 `.js` / `.mjs` 与四个字体扩展名（§5.7）；`supportFetchAPI` 不开 → `fetch` / XHR 在 scheme 层被拒、JSON 模块导入缺 ACAO 被挡（裁定 12、§8） |
| 3 | md 预览的 `http(s)` 远程图片要不要渲染？（应用 `img-src` 不含 http(s)，放开是全局 CSP / 隐私变更，会同时影响聊天正文） | 不渲染：保持全局 CSP 不动（与聊天正文一致），记为已知限制（裁定 11）；要放开需负责人另行裁定 |
| 4 | §9 十条裁定未获负责人确认 | 并入待负责人确认的裁定清单（§9，现 13 条）；附录 A 待回填 |

## 附录 C：实施期修订（2026-12-25）

实现与设计 / 计划的出入全部落在实现细节，不改变 §5.1–§5.14 的契约与 §9 的 13 条裁定；逐条明细见计划 `docs/plans/2026-12-25-file-module-optimization.md` 文末「执行期修订」。要点：

- **协议读取走 WorkspaceFS 内容通道**（§5.7）：`protocol.ts` 的 GET 读文件走 `wsFs.readFile(relPath)`（`getWorkspaceFs` 复用 `fsCache`）而非直接读盘——亿赛通 `proxy` 模式经内容通道解密；`direct` 模式读到密文硬失败返 403（`EENCRYPTED`），其它读取失败返 500，`ENOENT` / `ENOTDIR` 才返 404；GET 后以实读字节数复核 50 MiB 上限并回填 `Content-Length`。
- **`MarkdownPreview` 外层**用 `flex-1 min-h-0 overflow-y-auto`（配合 `PreviewPane` 的 `flex flex-col` 吃满主区并内部滚动）；`MarkdownBody` 的 `fileContext` 分支补 `urlTransform` 让 `data:` / `blob:` 图片 src 原样放行。
- **`PreviewPane`** 给 `SvgPreview` / `ImagePreview` 加 `key={tab.filePath}`：换文件即换实例，失败态不跨文件泄漏。
- **`PreviewToolbar`** 按 §5.14 定值落位（`h-10` / `px-3` / `justify-end` / `gap-2`；dirty 提示 `text-xs leading-4 text-status-warning`；刷新 `IconButton` `size="sm"` + `h-7 w-7 shrink-0` 即 28×28）。
- **`CodeEditor`** 的 ResizeObserver / 滚轮 effect 依赖含 `isEmptyEditor`（空态 ↔ 占位态切换时滚动容器挂载 / 卸载，防旧箭头残留）；`.editor-tab-scroll` 不写标准 `scrollbar-width`（避免整组禁用 4px WebKit 滚动条定值）。
- 其余偏离（Task 2 过渡收窄被 Task 7 替换、Task 5 契约锁路径、Task 9 示例数值更正）见计划「执行期修订」。

### 实施后验收、缺陷修复与终审修复波（2026-12-25）

- **Task 16 隔离真机验收**（`momo-acceptance`，隔离实例 + mock 模型 + build 产物直启，报告 `.omo/qa-reports/2026-12-25-file-module-optimization/report.md`，gitignored）：**45 个测试点 pass 41 / fail 4 / blocked 0 / n-a 0**——主流程与交付项逐项成立（空白区菜单 / tab 右键与确认框 / html / svg / 图片 / 工具栏 / 消息 chip / 存量锚 / 安全冒烟 / 隔离与真实库只读一致），查出本分支 3 条真实缺陷：
  - **D1（P1）**：多 tab 溢出滚动不生效——`CodeEditor` / 外层 flex 祖先缺 `min-w-0`，`shrink-0` tab 把 min-content 撑到 2501px，`scrollWidth === clientWidth` 判不溢出、箭头不渲染、整页左移。修复 **`7bd77385`**（`CodeEditor.tsx` 三处与 `MiddlePanel.tsx` files 包装层补 `min-w-0` + `CodeEditor.test.tsx` / `MiddlePanel.test.tsx` 祖先链类名契约锁）。
  - **D2（P1）**：md 预览中文相对图片 / 相对链接失效——`react-markdown` 先 percent-encode、img 侧 `momoFileUrl` 二次编码；链接侧按编码串查盘 ENOENT。修复 **`fd246905`**（路径部分解码一次再解析 / 单次编码 + 中文名回归锁）。
  - **D3（P2）**：md `#` 锚点不滚动——标题无 slug id。修复 **`fd246905`**（remark 插件生成唯一 slug id、`#` fragment 解码还原 + 回归锁）。
- **定点复验**（报告 `.omo/qa-reports/2026-12-25-file-module-optimization/report-recheck.md`，gitignored）：**23 个测试点 pass 22 / fail 1 / blocked 0 / n-a 0**——D1 / D2 / D3 全部闭环（R1–R13）、冒烟（R14–R21）与隔离收尾（R22）无回退；唯一 fail 是 **D4（P1，门禁回归）**：`fd246905` 的 `MarkdownBody.test.tsx` 取 `getByRole('link').href` 报 TS2339，`pnpm build` / `pnpm typecheck` 退 2。修复 **`12d2a638`**（测试锚点 href 断言类型；根 typecheck / build 复核退 0、目标测试绿）。验收修复环内运行时代码自 `fd246905` 起未变（终审 Important #1 另动 `MarkdownBody.tsx`，见下）。
- **整分支终审**（`8b057c5b..12d2a638`）：**With fixes——0 Critical / 2 Important**（8 Minor 与 deferred-minor 分诊：仅解码后 scheme href 这条升格必修，其余留后续）。**终审修复波**（`87b402e9` + 文档回填提交）：
  - Important #1：`MarkdownBody` 的 `FileContextAnchor` 解码后命中危险 scheme / `//` / 空路径时不再渲染解码后的 `href`（省略 `href`、`resolved = null`），并在 `MarkdownBody.test.tsx` 加回归锁（`javascript%3Aalert(1)` / `file%3A%2F%2F%2Fetc%2Fpasswd` / `some-registered-scheme%3Ax` / `%2F%2Fevil.example`）。
  - Important #2：本文档与 AGENTS / CHANGELOG / 计划 / 矩阵的验收与终审回填（含 `fetch` 机制措辞与 MIME 扩展名数改准——`supportFetchAPI` 不开 → `fetch` / XHR 在 scheme 层被拒，ACAO 只为 ES 模块脚本与本地字体；16 行 / 20 个扩展名）。
- **终审修复波后门禁**（2026-12-25 在 `87b402e9` 上取数，先重建 `electron/dist` / `renderer/dist`；原始输出 `.superpowers/sdd/2026-12-25-file-module-optimization/final-review-fix-gate/`，gitignored）：build / typecheck / lint 退 0；renderer **332 文件 / 5495 用例全绿**（较 Task 15 的 5479 多 16 条：D1 / D2 / D3 修复回归锁 + Important #1 1 条）；electron 全量**沿用 Task 15 记录**（821 文件 / 10122 用例，1 文件 / 1 用例环境级既有失败 `tests/sandbox/seatbelt-behavior.darwin.test.ts › 允许：同一探针应用被拉起`，3 文件 / 20 用例平台条件跳过）——electron 生产代码自 `ace21df6` 后无改动；3 个改动 electron 测试文件手工 eslint 0 errors / 0 warnings；真实库只读核对前后均 1 个工作空间。
