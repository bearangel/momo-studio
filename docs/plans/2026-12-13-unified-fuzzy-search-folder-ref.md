# 全类型模糊跳词搜索、高性能文件索引与文件夹引用实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 Momo Studio 落地后台进程内存文件索引（多仓嵌套 `.gitignore` + 增量监听）、全应用统一的模糊与跳词打分引擎、SQLite 任务直查、端到端文件夹引用（选择 1：目录清单 + 工具聚焦指引），并修复上方「会话」按钮过滤失效与文件树搜索结果二次重排缺陷。

**Architecture:**
1. 纯 TS 模糊跳词打分引擎以双端镜像（`electron/src/main/search/fuzzy-match.ts` ↔ `renderer/src/lib/fuzzy-match.ts`）+ 同步锁测试形式供主进程与全应用前端搜索面共用；
2. 独立共享后台子进程（`child_process.fork` + `ELECTRON_RUN_AS_NODE=1`）维护工作空间并发 BFS 内存路径索引与 `fs.watch` 增量更新，直读 `.gitignore` 遇亿赛通密文在 `proxy` 模式下自动复用既有 `file-io-bridge` 解密，异常熔断降级至重构后的无阻塞 `WorkspaceFS.searchNames`；
3. 新增轻量 `task:search` 直查 SQLite 突破 500 行窗口；沿 `PillKind → MessageContext → sanitize → expandMessageContext → ExpandedContext → renderUserContext / MessageBubble` 全链路新增可选 `folders` 通道并保持存量零迁移兼容。

**Tech Stack:** Electron 44、Node 24、TypeScript strict、React 18、Zustand、better-sqlite3、`ignore`（已有依赖）、Vitest、lucide-react。

**Spec:** `docs/specs/2026-12-13-unified-fuzzy-search-folder-ref-design.md`（消费面矩阵：`.omo/feature-matrices/2026-12-13-unified-fuzzy-search-folder-ref.md`）

## Global Constraints

- 运行时与测试：Node 24 LTS；electron 单测一律经 `cd electron && node scripts/test.mjs <路径>`（ABI 149），renderer 单测经 `cd renderer && npx pnpm@9.0.0 vitest run <路径>`；禁裸 `vitest` 跑 electron。
- 语言与风格：所有代码注释、中文错误文案与文档使用中文；TypeScript strict，禁止 `any` / `@ts-ignore` / `as any`；Conventional Commits，**严禁改动版本号**。
- 零新第三方原生依赖：不得引入 ripgrep、`@parcel/watcher` 或拼音词典库；复用已有 `ignore` 与 `better-sqlite3`。
- 子进程与打包红线：`file-index-worker.ts` 及其全部静态可达模块**严禁**顶层 `require('electron')` / `import 'electron'`；三平台打包脚本 G3/G4 必须覆盖该入口。
- 跨边界契约（`momo-boundary-rules`）：IPC 类型变更必须 `renderer/src/ipc/types.d.ts` + `electron/src/preload/index.ts` + 主进程 handler 同批修改并跑双 workspace `npx pnpm@9.0.0 typecheck`；所有新增载荷字段（`SearchResponse.totalMatched/indexing`、`MessageContext.folders`、`ExpandedContext.folders`）均保持可选向后兼容。
- 隔离与安全红线：测试一律不触真实 `~/.momo-studio` 或真实钥匙串；遍历绝不递归符号链接目录，不暴露 `.git*`；`#` 任务检索继续排除 `origin = 'dispatch'` 派发链且仅放行 `draft / pending / assigned`；插件停用成员不进入 `@` 候选。
- UI 规范与门禁（`momo-ui-preview-rules`）：renderer 仅用语义 token（`bg-surface-*` / `text-secondary` 等）与 lucide-react 图标；Task 9 的 P1 静态 HTML 预览须先获用户确认并抽取定值清单，之后才进入 Task 10–12 渲染层编码。

## Review Focus

1. **空/纯空白/全角空格/反斜杠/孤立 `/` 查询**：`"　"`、`"backend\\order"`、`"/"`、`""` 不得抛错、不得把全角空格当字符导致 0 命中、`"/"` 不得匹配根自身（归属 **Task 1**、**Task 3**）。
2. **含空格中文目录钻入 + 多词叠加 + 退格退出限定**：手动 `@` 钻入 `需求文档/ERP 二期` 时清掉 `@query` 并平滑切入限定文件浏览器不关菜单；钻入后输入 `采购 审批` 保持在目录内过滤；退格删掉 `/` 后自动清空 `drilledDir` 回到全局搜索（归属 **Task 3**、**Task 11**）。
3. **跨工作空间切换与事件风暴竞态**：旧工作空间的迟到 `file:indexReady` 或旧搜索回包绝不污染当前工作空间结果；`git checkout` 触发 >200 条 watch 事件走双缓冲重建期间旧索引继续 0ms 响应（归属 **Task 3**、**Task 4**、**Task 11**、**Task 12**）。
4. **文件夹引用并发变更、越界与重放完整性**：选中文件夹后发送前目录被删/改文件/变越界符号链接时 `expandMessageContext` 安全降级 `missing: true` 不抛错不泄密；周期合批注入（`mergeExpandedContexts`）与断点续跑重放（`parseContextJson`）均保留 `folders` 与 `sessions`（归属 **Task 7**、**Task 8**）。
5. **异常熔断降级、退出先后序与打包门禁**：`file-index-worker` 1 分钟内连崩 3 次自动熔断并降级并发 BFS 兜底仍支持模糊跳词；应用退出 `stop-file-index-worker` 严格早于 `closeFileIoForQuit()` 执行且超时强杀不留孤儿；`asar-probe.cjs` 与三平台打包脚本锁死 `file-index-worker.js` 零 `electron` 依赖（归属 **Task 4**、**Task 5**、**Task 13**）。

---

## 文件结构总览

| 归属 | 新建 / 修改文件 | 职责 |
|---|---|---|
| 共享模糊引擎 | 新建 `electron/src/main/search/fuzzy-match.ts`、新建 `renderer/src/lib/fuzzy-match.ts` | 文本归一、跳字/多词打分、路径专项打分、多字段对象打分与统一截取 |
| 忽略规则 | 新建 `electron/src/main/files/index/ignore-rules.ts` | `DEFAULT_IGNORE_DIR_NAMES`、`.git*` 规则、嵌套 `.gitignore` 栈与密文检测/代理读取回调 |
| 内存文件索引 | 新建 `electron/src/main/files/index/workspace-file-index.ts`、修改 `electron/src/main/files/workspace-fs.ts` | 并发 BFS 扫描、`fs.watch` 增量更新与双缓冲重建、目录清单提取；兜底 `searchNames` 同步去同步 `realpathSync` 升级 |
| 后台进程与宿主 | 新建 `electron/src/main/files/index/file-index-protocol.ts`、`file-index-worker.ts`、`file-index-manager.ts` | 进程间消息协议、零 `electron` 后台子进程、LRU/熔断/冷启等待/`file-io-bridge` 代理接线 |
| 主进程接线与打包门禁 | 修改 `files/ipc.handlers.ts`、`files/asset-ipc.ts`、`files/file-io/index.ts`、`workspace/ipc.handlers.ts`、`main/index.ts`、`preload/index.ts`、`renderer/src/ipc/types.d.ts`、`scripts/asar-probe.cjs`、`scripts/package-{win,mac,linux}.mjs` | `file:searchNames`、`file:indexReady`、写操作通知、启动/切换/删除/退出接线、打包 G3/G4 覆盖 |
| 任务直查 | 修改 `storage/tasks/repo.ts`、`task/ipc.handlers.ts`、`preload/index.ts`、`renderer/src/ipc/types.d.ts` | 轻量 SQLite 查询 `searchTasks` + `task:search` IPC |
| 文件夹上下文主进程链 | 修改 `im/session.ipc.handlers.ts`、`im/session-service.ts`、`agent/runtime-config.ts`、`im/context-expander.ts`、`agent/turn-context.ts`、`agent/router-service.ts`、`agent/turn-reconstructor.ts` | `folders` 消毒、空正文标题回退、目录清单展开（索引快路径 + BFS 兜底）、`<folder>` XML、合批与重放 |
| 渲染层 UI 与全搜索面 | 预览 `.omo/previews/2026-12-13-search-folder-ref.html`；修改 `composer-segments.ts`、`RichComposer.tsx`、`message-context.ts`、`file.store.ts`、`MessageBubble.tsx`、`MentionInput.tsx`、`FileTree.tsx`、`RoomList.tsx`、`lib/board.ts`、`ArchivePanel.tsx`、`TypePageShell.tsx`、`FetchDialog.tsx`、`capability-panel-model.ts`、`SkillCategoryField.tsx` | P1 预览确认、文件夹 pill/芯片/定位、`MentionInput` 全组升级与 bug 修复、全应用其余搜索面接入 `fuzzy-match` |

---

### Task 1: 共享模糊与跳词匹配引擎 + 双端镜像同步锁

**Files:**
- Create: `electron/src/main/search/fuzzy-match.ts`
- Create: `renderer/src/lib/fuzzy-match.ts`
- Test: `electron/tests/search/fuzzy-match.test.ts`
- Test: `electron/tests/search/fuzzy-match-sync.test.ts`

**Interfaces:**
- Consumes: 无（零外部依赖纯 TS 叶子模块）
- Produces:
  ```ts
  export type MatchMode = 'fuzzy' | 'substring';
  export interface SearchField { text: string; weight: number; mode: MatchMode; }
  export interface PathCandidate {
    path: string;
    lowerPath: string;
    baseStart: number;
    depth: number;
    isDirectory: boolean;
  }
  export interface FuzzyFilterResult<T> { items: T[]; totalMatched: number; }
  export function normalizeSearchText(raw: string): string;
  export function normalizeSearchPath(raw: string): string;
  export function tokenizeQuery(normalizedQuery: string): string[];
  export function scoreTokenMatch(token: string, normText: string, mode: MatchMode, origText?: string): number | null;
  export function scoreRecordMatch(query: string, fields: readonly SearchField[]): number | null;
  export function scorePathMatch(
    query: string,
    candidate: PathCandidate,
    opts?: { dirPrefix?: string },
  ): number | null;
  export function fuzzyFilterRecords<T>(
    items: readonly T[],
    query: string,
    getFields: (item: T) => readonly SearchField[],
    opts?: { limit?: number; tieBreak?: (a: T, b: T) => number },
  ): FuzzyFilterResult<T>;
  export function fuzzyFilterPaths<T extends PathCandidate>(
    items: readonly T[],
    query: string,
    opts?: { limit?: number; dirPrefix?: string },
  ): FuzzyFilterResult<T>;
  ```

- [ ] **Step 1: 编写失败单测 `electron/tests/search/fuzzy-match.test.ts` 与镜像同步锁 `electron/tests/search/fuzzy-match-sync.test.ts`**

在 `fuzzy-match.test.ts` 中断言：
1. 归一化：大小写、全角 ASCII（`（ERP）` → `(erp)`）、全角空格 `　` 视作空白（Review Focus #1）、`、` / `—` 归一、路径 `\` → `/`；
2. 跳字子序列：`订单开发` 命中 `采购订单列表页开发`、`ordsvc` 命中 `OrderService.java`、`be/ord` 命中 `backend/erp-order/OrderService.java`；
3. 空格多词无序：`开发 订单` 与 `订单 开发` 均命中 `采购订单列表页开发`；跨字段多词 `T-12 审批`（`T-12` 中 `id`、`审批` 中 `title`）命中；
4. 字段模式区分：`description`（`substring`）下 `订单 审批` 命中含两词的长正文，但跳字 `订审` 不误报长正文；
5. 打分序关系：精确 > 前缀 > 边界连续子串 > 普通连续子串 > 紧密跳字 > 松散跳字；路径打分中 basename 命中高于纯路径命中，且 `docs/order` 下 `docs/order.md` 排在 `backend/docs/order-api.md` 之前且后者不被隐藏（R4）；
6. 显式 `dirPrefix` 与尾 `/`：传入 `{ dirPrefix: 'backend/erp-order' }` 时排除 `backend/erp-order` 自身且对 `采购 审批` 做目录内多词匹配；未传 `dirPrefix` 但查询以 `/` 结尾（`shell/`、`需求文档/ERP 二期/`）只返回该目录后代、排除目录自身；孤立 `"/"` 安全返回空不抛错（Review Focus #1）；
7. 全量打分再截取：`fuzzyFilterRecords` 100 条匹配取 `limit: 10` 时，精确匹配项排第 1 且 `totalMatched === 100`；
8. 性能基线锁：构造 100,000 条模拟多仓 ERP `PathCandidate`，连续 5 次执行 `fuzzyFilterPaths(items, 'be/ordsvc', { limit: 200 })`，单次中位耗时 **< 30ms**（CI 慢机放宽断言到 `< 150ms` 并在控制台打印实测值，真机验收按 `< 30ms` 核）。

在 `fuzzy-match-sync.test.ts` 中复用 `recurrence-rule-sync.test.ts` 写法：
1. 断言 `Object.keys(renderer).sort()` 等于 `Object.keys(main).sort()`；
2. 去掉行首 `//` 注释行后 `renderer/src/lib/fuzzy-match.ts` 与 `electron/src/main/search/fuzzy-match.ts` 源码逐字一致；
3. 同一批查询与样本在两侧跑 `normalizeSearchText`、`scoreRecordMatch`、`scorePathMatch`、`fuzzyFilterRecords`、`fuzzyFilterPaths` 结果全等。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/search/fuzzy-match.test.ts tests/search/fuzzy-match-sync.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `electron/src/main/search/fuzzy-match.ts` 并镜像复制到 `renderer/src/lib/fuzzy-match.ts`**

实现要点：
- 无正则热路径：逐字符扫描归一化与子序列匹配，不匹配时零数组分配；
- `fuzzyFilterPaths`：在 `query.trim() === ''`（或尾 `/` 空后缀）时按 `depth ASC → isDirectory DESC → 自然序` 排序截取；非空查询先识别 `opts?.dirPrefix` 或原始尾 `/` 前缀（在空格拆分前检查尾 `/`），过滤前缀后对剩余后缀执行多词+跳字路径打分；对超大集合命中数 > `limit * 4` 时维护最小堆或一次排序取前 `limit` 并精确计数 `totalMatched`；
- 完成后将除文件头 `//` 路径注释外的全部代码原样镜像写入 `renderer/src/lib/fuzzy-match.ts`。

- [ ] **Step 4: 运行测试与双端 typecheck 确认通过**

Run: `cd electron && node scripts/test.mjs tests/search/fuzzy-match.test.ts tests/search/fuzzy-match-sync.test.ts && cd .. && npx pnpm@9.0.0 typecheck`
Expected: PASS（两测试全绿，双端 typecheck 0 错）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/search/fuzzy-match.ts renderer/src/lib/fuzzy-match.ts electron/tests/search/fuzzy-match.test.ts electron/tests/search/fuzzy-match-sync.test.ts
git commit -m "feat(search): add shared fuzzy skip-word matcher with dual-workspace sync lock"
```

---

### Task 2: 忽略规则与多仓嵌套 `.gitignore` 栈（含密文自检与代理读回调）

**Files:**
- Create: `electron/src/main/files/index/ignore-rules.ts`
- Test: `electron/tests/files/ignore-rules.test.ts`

**Interfaces:**
- Consumes: `ignore`（已有依赖）、`looksEncrypted`（`electron/src/main/files/file-io/cipher-detect.ts`）
- Produces:
  ```ts
  export const DEFAULT_IGNORE_DIR_NAMES: ReadonlySet<string>;
  export const GITIGNORE_MAX_BYTES = 256 * 1024;
  export interface GitignoreLayer { baseRelDir: string; matcher: ReturnType<typeof ignore>; }
  export interface IgnoreLoadHooks {
    /** 仅在直读命中密文且处于 proxy 模式时触发（由 worker 桥接主进程解密） */
    readEncryptedFallback?: (absPath: string) => Promise<Buffer | null>;
    /** 记录因密文跳过的 .gitignore，供模式切 proxy 后触发重建 */
    onEncryptedSkipped?: (absPath: string) => void;
    logWarn?: (msg: string, meta?: Record<string, unknown>) => void;
  }
  export function isAlwaysHiddenEntry(name: string, isDirectory: boolean): boolean;
  export function hasAlwaysIgnoredPathSegment(relPath: string): boolean;
  export function loadGitignoreLayer(
    absDir: string,
    baseRelDir: string,
    hooks?: IgnoreLoadHooks,
  ): Promise<GitignoreLayer | null>;
  export function isIgnoredByLayers(
    relPath: string,
    isDirectory: boolean,
    layers: readonly GitignoreLayer[],
  ): boolean;
  ```

- [ ] **Step 1: 编写失败单测 `electron/tests/files/ignore-rules.test.ts`**

在真实临时目录上断言：
1. `isAlwaysHiddenEntry`：`.git`、`.gitignore`、`.gitmodules`（文件与目录）全隐藏；`DEFAULT_IGNORE_DIR_NAMES` 全部 18 个目录（`node_modules`、`target`、`dist`、`build`、`out`、`logs`、`.gradle`、`.idea`、`.next`、`.nuxt`、`.cache`、`.turbo`、`.parcel-cache`、`__pycache__`、`.venv`、`venv`、`vendor`、`.momo-scratch`）在 `isDirectory=true` 时忽略；`imports`、`.github`、`.vscode` 不被忽略；同名普通文件如 `logs` 不被目录黑名单误伤；
2. 嵌套 `.gitignore` 栈：根目录 `.gitignore` 忽略 `*.tmp`，`frontend/.gitignore` 忽略 `gen/`，`backend/.gitignore` 忽略 `*.class`——断言 `frontend/gen/a.ts` 被忽略、`backend/gen/a.ts` **不被**忽略（子仓规则只作用本子树）、`backend/Foo.class` 被忽略、`docs/Foo.class` 不被忽略；
3. 超大 `.gitignore`（> 256 KiB）与坏权限安全跳过返回 `null`；
4. eSafeNet 密文模拟（带 `looksEncrypted` 魔数头）：
   - 无 `readEncryptedFallback`（`direct` 模式）→ 返回 `null` 并触发 `onEncryptedSkipped`；
   - 提供 `readEncryptedFallback` 返回明文 Buffer（`proxy` 模式）→ 解析成功、规则生效；
   - `readEncryptedFallback` 抛错或仍返回密文 → 安全跳过返回 `null` 不抛错。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/files/ignore-rules.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `electron/src/main/files/index/ignore-rules.ts`**

实现要点：
- 严禁 import `electron`；
- `loadGitignoreLayer` 先 `fs.promises.stat` 校验常规文件且 `size <= GITIGNORE_MAX_BYTES`，再直读 `fs.promises.readFile`；仅当 `looksEncrypted(buf)` 为真时才调 `hooks?.readEncryptedFallback`；
- `isIgnoredByLayers` 仅检查 `baseRelDir === ''` 或 `relPath.startsWith(baseRelDir + '/')` 的栈帧，传给 `ignore` 的路径相对该 `baseRelDir`，目录形态附尾 `'/'`；遵循外层到内层 `test()` 语义（若任一更深层显式否定 unignore 则放行）。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/files/ignore-rules.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/files/index/ignore-rules.ts electron/tests/files/ignore-rules.test.ts
git commit -m "feat(files): add nested gitignore stack and default ignore rules with cipher detection"
```

---

### Task 3: 纯内存工作空间文件索引引擎 `WorkspaceFileIndex` + 重构兜底 `WorkspaceFS.searchNames`

**Files:**
- Create: `electron/src/main/files/index/workspace-file-index.ts`
- Modify: `electron/src/main/files/workspace-fs.ts:14-44,214-280`
- Test: `electron/tests/files/workspace-file-index.test.ts`
- Test: `electron/tests/files/workspace-fs-search.test.ts`

**Interfaces:**
- Consumes: Task 1（`fuzzy-match.ts`）、Task 2（`ignore-rules.ts`）
- Produces:
  ```ts
  export const MAX_INDEX_ENTRIES = 500_000;
  export const SCAN_CONCURRENCY = 16;
  export const WATCH_DEBOUNCE_MS = 300;
  export const WATCH_REBUILD_THRESHOLD = 200;
  export const STALE_REFRESH_MS = 30_000;
  export interface IndexSearchOptions {
    limit?: number;
    dirPrefix?: string;
    rootOnly?: boolean;
  }
  export interface IndexSearchResult {
    hits: Array<{ path: string; isDirectory: boolean }>;
    truncated: boolean;
    totalMatched: number;
    indexing: boolean;
  }
  export interface FolderManifestResult {
    entries: string[];
    totalFiles: number;
    totalDirs: number;
    truncated: boolean;
  }
  export class WorkspaceFileIndex {
    constructor(rootDir: string, opts?: {
      maxEntries?: number;
      enableWatch?: boolean;
      ignoreHooks?: IgnoreLoadHooks;
      onReady?: () => void;
    });
    start(): Promise<void>;
    isReady(): boolean;
    isIndexing(): boolean;
    hasSkippedEncryptedGitignore(): boolean;
    search(query: string, opts?: IndexSearchOptions): Promise<IndexSearchResult>;
    listFolderManifest(folderRelPath: string, maxEntries: number): FolderManifestResult | null;
    notifyMutated(relPaths: readonly string[]): Promise<void>;
    scheduleRebuild(): void;
    stopWatcher(): void;
    dispose(): void;
  }
  ```
  - `WorkspaceFS.searchNames` 签名保持向后兼容：`searchNames(query: string, limit?: number, timeBudgetMs?: number, traversalCap?: number, opts?: { dirPrefix?: string; rootOnly?: boolean; signal?: AbortSignal }): Promise<SearchResponse>`

- [ ] **Step 1: 编写失败单测 `electron/tests/files/workspace-file-index.test.ts` 并扩展 `workspace-fs-search.test.ts`**

在 `workspace-file-index.test.ts`（全部真实临时目录，零 mock）中断言：
1. **三子仓 ERP 结构**：`frontend/`（含 `.gitignore` 忽略 `gen/` + `node_modules/` + `dist/`）、`backend/`（含 `.gitignore` 忽略 `*.class` + `target/` + `logs/`）、`需求文档/`（含 `ERP 二期/采购单审批接口.md`）——建索引后：
   - 跳字搜 `采购审批` 命中 `需求文档/ERP 二期/采购单审批接口.md`；
   - 路径段搜 `be/ordsvc` 命中 `backend/src/OrderService.java`；
   - 所有被忽略目录与 `.git*` 均不在索引中且 `truncated === false`；
2. **`rootOnly: true`（空 `@` 契约 R2）**：冷启动未建完时调用 `search('', { rootOnly: true, limit: 8 })` 立即返回过滤了 `node_modules`/`target`/根 `.gitignore` 后的顶层目录与文件（含 `frontend`、`backend`、`需求文档`，`indexing === false`）；
3. **显式 `dirPrefix` + 含空格目录 + 尾 `/` + 多词（Review Focus #1 / #2 / R4）**：
   - `search('采购 审批', { dirPrefix: '需求文档/ERP 二期' })` 只返回该目录下匹配项；
   - `search('需求文档/ERP 二期/')` 只返回该目录后代、不含目录自身；
   - `search('docs/order')` 在同时存在根 `docs/order.md` 和 `backend/docs/order-api.md` 时，前者排第 1 且后者仍命中；
   - `search('/')` 返回空不抛错；
4. **`listFolderManifest`**：返回相对该文件夹的浅层优先清单（子目录带尾 `/`）、准确统计 `totalFiles` / `totalDirs`，超过 `maxEntries` 时置 `truncated: true`；
5. **符号链接安全与上限保护**：符号链接目录绝不递归进入（防环），`maxEntries` 触顶时安全停止并置 `truncated: true`；
6. **增量变更与风暴双缓冲重建（Review Focus #3）**：
   - `notifyMutated(['new-file.ts'])` 立即搜到新增文件，删除后再 `notifyMutated` 立即消失；新增子目录补扫其下文件；
   - 启用 `enableWatch: true` 时外部写入真实文件经防抖进入索引；模拟一次注入 >200 条变更触发双缓冲重建，重建期间 `search` 仍立刻命中旧索引无空窗，重建完毕原子切换新索引；
   - `stopWatcher()` / `dispose()` 后不再留活跃句柄。

在 `workspace-fs-search.test.ts` 中追加断言：
1. 保持全部 11 条既有断言通过（验证向后兼容）；
2. 新增断言：`WorkspaceFS.searchNames` 支持跳字模糊（`ordsvc` 命中 `OrderService.java`）、跳过 `target/`/`dist/`/`logs/` 与嵌套 `.gitignore`、`signal` 中止时安全返回、`totalMatched` 正确填充。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/files/workspace-file-index.test.ts tests/files/workspace-fs-search.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `electron/src/main/files/index/workspace-file-index.ts` 并重构 `electron/src/main/files/workspace-fs.ts` 的 `searchNames`**

实现要点：
- `WorkspaceFileIndex`：
  - 扫描前只对 `rootDir` 调一次 `fs.realpathSync`；队列式并发 BFS（`SCAN_CONCURRENCY = 16`）读取 `fs.promises.readdir(abs, { withFileTypes: true })`，永不进入 `dirent.isSymbolicLink()` 目录；
  - 首次扫描期间将已扫出的条目增量写入 `buildingEntries`，使冷启 200ms 超时后仍可对部分快照提供即时搜索（`indexing: true`）；双缓冲重建期间保留已就绪 `entries` 不变，新扫描完成再原子替换；
  - `fs.watch(rootDir, { recursive: true })` 挂载失败（如 Linux `ENOSPC`/`EMFILE`）自动置 `watchDegraded = true`，`search` 时超过 `STALE_REFRESH_MS` 后台异步触发双缓冲重建；
  - `search` 的 `rootOnly: true` 走索引 `depth === 0` 切片（已就绪）或单层 `readdir('.')` + 根 `ignore-rules`（未就绪）；
- `WorkspaceFS.searchNames`：移除 `walk` 内每目录调 `assertInWorkspace`（改根路径一次 realpath + 符号链接目录不进入），改并发 BFS + 复用 `ignore-rules.ts` 与 `fuzzy-match.ts`，仅保留既有 `timeBudgetMs` / `traversalCap` / `limit` 保护语义。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/files/workspace-file-index.test.ts tests/files/workspace-fs-search.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/files/index/workspace-file-index.ts electron/src/main/files/workspace-fs.ts electron/tests/files/workspace-file-index.test.ts electron/tests/files/workspace-fs-search.test.ts
git commit -m "feat(files): add WorkspaceFileIndex engine and upgrade fallback WorkspaceFS.searchNames"
```

---

### Task 4: 后台索引子进程 `file-index-worker` 与宿主管理器 `file-index-manager`

**Files:**
- Create: `electron/src/main/files/index/file-index-protocol.ts`
- Create: `electron/src/main/files/index/file-index-worker.ts`
- Create: `electron/src/main/files/index/file-index-manager.ts`
- Test: `electron/tests/files/file-index-manager.test.ts`
- Test: `electron/tests/files/file-index-worker-fork.test.ts`

**Interfaces:**
- Consumes: Task 3（`WorkspaceFileIndex`、`WorkspaceFS.searchNames`）、`electron/src/main/files/file-io/file-io-bridge.ts`（worker 侧 `handleFileIoResp` / `requestFileIoRead`）、`electron/src/main/files/file-io/main-bridge.ts`（主进程侧 `handleFileIoRequestMsg`）
- Produces:
  ```ts
  export const MAX_CACHED_WORKSPACES = 2;
  export const COLD_WAIT_MS = 200;
  export const WORKER_CRASH_LIMIT = 3;
  export const WORKER_CRASH_WINDOW_MS = 60_000;
  export class FileIndexManager {
    activateWorkspace(workspaceId: string, rootDir: string): void;
    disposeWorkspace(workspaceId: string): void;
    searchNames(
      workspaceId: string,
      rootDir: string,
      query: string,
      opts?: { limit?: number; channel?: string; dirPrefix?: string; rootOnly?: boolean },
    ): Promise<SearchResponse>;
    listFolderManifest(
      workspaceId: string,
      folderRelPath: string,
      maxEntries: number,
    ): Promise<FolderManifestResult | null>;
    notifyMutated(workspaceId: string, relPaths: readonly string[]): void;
    setFileIoMode(mode: EffectiveFileIoMode): void;
    onIndexReady(listener: (workspaceId: string) => void): () => void;
    shutdown(timeoutMs?: number): Promise<void>;
  }
  export function getFileIndexManager(): FileIndexManager;
  export function __resetFileIndexManagerForTest(): Promise<void>;
  ```

- [ ] **Step 1: 编写失败单测 `file-index-manager.test.ts` 与 fork 集成测试 `file-index-worker-fork.test.ts`**

在 `file-index-manager.test.ts` 中断言：
1. 正常路由：激活工作空间 → `searchNames` 转发给 worker 并返回 `{ hits, truncated, totalMatched, indexing }`；同通道 `(workspaceId, channel)` 新请求覆盖排队旧请求；
2. LRU 与隔离：激活 3 个工作空间时保留最近 2 个，切走旧工作空间立即停其 watcher；`disposeWorkspace` 清理状态；
3. 冷启等待：索引 200ms 内就绪直接返完整结果（`indexing: false`）；超过 200ms 返回部分快照（`indexing: true`），就绪后触发 `onIndexReady(workspaceId)`；
4. 熔断降级（Review Focus #5）：模拟 worker 1 分钟内连崩 3 次 → 自动熔断并降级到 `WorkspaceFS.searchNames`，仍正确返回模糊跳词结果不抛错；
5. `setFileIoMode('proxy')` 同步通知 worker，且收到 worker 发来的 `file-io:req` 时经 `handleFileIoRequestMsg`（带目标 `workspaceDir` 路径囚禁）回包 `file-io:resp`；
6. `shutdown(1000)` 正常关闭或超时 `SIGKILL` 子进程，绝不悬挂。

在 `file-index-worker-fork.test.ts`（`describe.skipIf(!hasDist)`，与 `runtime-boot-handshake-fork.test.ts` 同口径；提供 `__setWorkerEntryPathForTest` 钩子指向 `dist/main/files/index/file-index-worker.js`）中断言：
1. 真实 `child_process.fork` 启动 `file-index-worker.js` → 收到 `worker-ready` → 建索引 → 跳字搜索真实临时三仓目录命中 → `notifyMutated` 即时生效 → `listFolderManifest` 返回目录清单 → `shutdown()` 干净退出（进程 `exit` 触发、无孤儿）；
2. 模拟密文 `.gitignore` + `proxy` 模式 → worker 发 `file-io:req` 经主进程桩解密 → 忽略规则生效。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/files/file-index-manager.test.ts tests/files/file-index-worker-fork.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `file-index-protocol.ts`、`file-index-worker.ts`、`file-index-manager.ts`**

实现要点：
- 三个模块均**严禁** import `electron`（保持与 `file-io-bridge.ts`、`quit-sequence.ts` 同边界）；
- `file-index-worker.ts` 启动注册 `process.on('message', ...)` 后发 `{ type: 'worker-ready' }`；监听 `process.on('disconnect', () => { disposeAll(); process.exit(0); })` 防止父进程异常死亡留下孤儿；
- `file-index-worker.ts` 内部对 `file-io:resp` 调用 `handleFileIoResp`，遇到加密 `.gitignore` 且当前 `fileIoMode === 'proxy'` 时调 `requestFileIoRead(absPath)`；
- `file-index-manager.ts` 对每条发给 worker 的 `file-io:req` 按该路径所属活跃工作空间目录做 `workspaceDir` 囚禁后调 `handleFileIoRequestMsg`。

- [ ] **Step 4: 构建 `electron/dist` 并运行两个测试文件确认通过**

Run: `cd electron && npx pnpm@9.0.0 build && node scripts/test.mjs tests/files/file-index-manager.test.ts tests/files/file-index-worker-fork.test.ts`
Expected: PASS（含真实 fork 测试全绿未 skip）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/files/index/file-index-protocol.ts electron/src/main/files/index/file-index-worker.ts electron/src/main/files/index/file-index-manager.ts electron/tests/files/file-index-manager.test.ts electron/tests/files/file-index-worker-fork.test.ts
git commit -m "feat(files): add forked file-index-worker and FileIndexManager with circuit-breaker fallback"
```

---

### Task 5: 文件索引主进程接线、IPC 演进与三平台打包门禁扩展

**Files:**
- Modify: `renderer/src/ipc/types.d.ts`（`FileSearchOptions`、`SearchResponse`、`file.searchNames`、`file.onIndexReady`）
- Modify: `electron/src/preload/index.ts`（`file.searchNames` 透传第 3 参 + `file.onIndexReady` 订阅 `file:indexReady`）
- Modify: `electron/src/main/files/ipc.handlers.ts:69-108`
- Modify: `electron/src/main/files/asset-ipc.ts:255-270`
- Modify: `electron/src/main/files/file-io/index.ts:35-46`
- Modify: `electron/src/main/workspace/ipc.handlers.ts:79-93`
- Modify: `electron/src/main/index.ts:248-260,367-416`
- Modify: `electron/scripts/asar-probe.cjs`
- Modify: `electron/scripts/package-win.mjs`
- Modify: `electron/scripts/package-mac.mjs`
- Modify: `electron/scripts/package-linux.mjs`
- Test: `electron/tests/files/ipc.handlers.test.ts`
- Test: `electron/tests/files/asset-ipc.test.ts`
- Test: `electron/tests/quit-sequence.test.ts`

**Interfaces:**
- Consumes: Task 4（`getFileIndexManager`）
- Produces:
  - IPC 通道 `file:searchNames(workspaceId, query, opts?)` → `Promise<SearchResponse>`
  - IPC 推送 `file:indexReady`（载荷 `{ workspaceId: string }`）→ preload `ipc.file.onIndexReady`
  - 打包门禁 G3 覆盖 `runtime-entry.js` + `file-index-worker.js` 双入口，G4 真实加载验证 `file-index-worker.js`（`ELECTRON_RUN_AS_NODE=1` 无启动即崩；通过 `FILE_INDEX_WORKER_DRY_LOAD=1` 避免探测时常驻事件循环）

- [ ] **Step 1: 编写/扩展失败单测**

- `electron/tests/files/ipc.handlers.test.ts`：
  - `file:searchNames` 走 `FileIndexManager.searchNames` 并透传可选 `opts`（`limit`/`channel`/`dirPrefix`/`rootOnly`）；
  - `file:create`、`file:delete`、`file:rename` 成功后触发 `notifyMutated`；
- `electron/tests/files/asset-ipc.test.ts`：
  - `importFile` 成功后触发 `notifyMutated(workspaceId, [targetRel])`；
- `electron/tests/quit-sequence.test.ts`：
  - 新增退出步骤顺序锁（Review Focus #5）：`stop-file-index-worker`（单步超时 1000ms）执行早于 `closeFileIoForQuit()`，超时不阻塞后续步骤。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/files/ipc.handlers.test.ts tests/files/asset-ipc.test.ts tests/quit-sequence.test.ts`
Expected: FAIL

- [ ] **Step 3: 完成主进程、preload、类型声明与打包脚本接线**

实现要点：
- `files/ipc.handlers.ts`：注册 `file:searchNames` 先经 `getWorkspace(workspaceId)` 校验存在（缺失沿既有文案抛 `Workspace 不存在: ${workspaceId}`），再调 `getFileIndexManager().searchNames(workspaceId, ws.directoryPath, query, opts)`；同时订阅 `getFileIndexManager().onIndexReady` 向所有存活 `BrowserWindow` 广播 `file:indexReady`（仅广播，不直接引 `electron` 进 `file-index-manager.ts`）；
- `files/file-io/index.ts`：`syncFileIoDefaults` 内调用 `getFileIndexManager().setFileIoMode(svc.effectiveMode())`；
- `workspace/ipc.handlers.ts`：`workspace:delete` 调 `getFileIndexManager().disposeWorkspace(id)`；
- `main/index.ts`：
  - `firstWorkspace` 处 fire-and-forget 调 `getFileIndexManager().activateWorkspace(firstWorkspace.id, firstWorkspace.directoryPath)`；
  - `onWorkspaceSwitched` 同时调 `browserBoot.switchWorkspace(wsId, dir)` 与 `getFileIndexManager().activateWorkspace(wsId, dir)`；
  - `before-quit` 的 `steps` 追加 `{ name: 'stop-file-index-worker', timeoutMs: 1000, run: () => getFileIndexManager().shutdown(1000) }`（在 `closeFileIoForQuit()` 之前，且在 `exitNow` 兜底中同步兜底强杀）；
- `asar-probe.cjs`：同时 `collectEager` 检查 `agent/runtime-entry.js` 与 `files/index/file-index-worker.js`，将后者的 `electron` 违规项并入 `offenders`；
- `package-win.mjs` / `package-mac.mjs` / `package-linux.mjs`：G4 在加载 `runtime-entry.js` 后追加以 `ELECTRON_RUN_AS_NODE=1` + `FILE_INDEX_WORKER_DRY_LOAD=1` 校验 `require('.../files/index/file-index-worker.js')` 成功输出 `LOADED_OK`（`file-index-worker.ts` 检测到 `process.env.FILE_INDEX_WORKER_DRY_LOAD === '1'` 时不挂 `process.on('message')` 直接返回）。

- [ ] **Step 4: 运行测试 + 双端 typecheck + 验证 `asar-probe.cjs` 探针逻辑**

Run: `cd electron && npx pnpm@9.0.0 build && node scripts/test.mjs tests/files/ipc.handlers.test.ts tests/files/asset-ipc.test.ts tests/quit-sequence.test.ts && cd .. && npx pnpm@9.0.0 typecheck`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add renderer/src/ipc/types.d.ts electron/src/preload/index.ts electron/src/main/files/ipc.handlers.ts electron/src/main/files/asset-ipc.ts electron/src/main/files/file-io/index.ts electron/src/main/workspace/ipc.handlers.ts electron/src/main/index.ts electron/src/main/files/index/file-index-worker.ts electron/scripts/asar-probe.cjs electron/scripts/package-win.mjs electron/scripts/package-mac.mjs electron/scripts/package-linux.mjs electron/tests/files/ipc.handlers.test.ts electron/tests/files/asset-ipc.test.ts electron/tests/quit-sequence.test.ts
git commit -m "feat(files): wire file index lifecycle, IPC channels, and packaging G3/G4 gates"
```

---

### Task 6: 任务直查库（`searchTasks` + `task:search` IPC）

**Files:**
- Modify: `electron/src/main/storage/tasks/repo.ts`
- Modify: `electron/src/main/task/ipc.handlers.ts`
- Modify: `electron/src/preload/index.ts`
- Modify: `renderer/src/ipc/types.d.ts`
- Test: `electron/tests/task/task-search.test.ts`

**Interfaces:**
- Consumes: Task 1（`scoreRecordMatch`、`fuzzyFilterRecords`）
- Produces:
  ```ts
  export interface TaskSearchOpts {
    workspaceId: string;
    query: string;
    statuses?: TaskStatus[];
    origins?: TaskOrigin[];
    archived?: 'exclude' | 'only' | 'all';
    limit?: number;
  }
  export interface TaskSearchHit {
    id: string;
    title: string;
    status: TaskStatus;
    createdAt: number;
    groupId: string | null;
  }
  export interface TaskSearchResponse {
    items: TaskSearchHit[];
    totalMatched: number;
  }
  export function searchTasks(opts: TaskSearchOpts): TaskSearchResponse;
  // IPC: ipc.task.search(opts: TaskSearchOpts): Promise<TaskSearchResponse>
  ```

- [ ] **Step 1: 编写失败单测 `electron/tests/task/task-search.test.ts`**

断言：
1. 写入 1,500 条真实 SQLite 任务，搜第 1,200 条老任务（超出旧 500 条窗口）的跳字标题（如 `订单开发` 命中 `采购订单列表页开发`）：精准命中且排在第 1 位、单次耗时 `< 50ms`（真机目标 `< 20ms`）；
2. 多词无序（`开发 订单`）、跨字段（`T-0012 审批`）、描述词（`description` 多词连续子串命中，但长描述不因跳字误报）；
3. 精确 id 权重（`3.0`）> 标题（`2.0`）> 描述（`1.0`）；平手按 `createdAt DESC`；
4. 过滤守卫：传 `statuses: ['draft', 'pending', 'assigned']` 与 `origins: ['user', 'peer_draft']` 时，`in_progress`/`completed`/`origin='dispatch'`/已归档任务绝不返回；
5. 空查询按 `createdAt DESC` 截取 `limit`（钳制 `[1, 200]`，缺省 `50`）并返回真实 `totalMatched`。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/task-search.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `searchTasks` 与 `task:search` IPC 通道**

实现要点：
- `storage/tasks/repo.ts` 新增 `searchTasks`：仅查 `SELECT id, title, description, status, created_at, group_id FROM tasks WHERE ... ORDER BY created_at DESC`，不调 `deriveBlockedBy`；调用 `fuzzyFilterRecords` 按字段权重（`id` 3.0 fuzzy、`title` 2.0 fuzzy、`description` 1.0 substring）打分截取；
- `task/ipc.handlers.ts` 注册 `ipcMain.handle('task:search', ...)`，校验 `workspaceId` 非空与 `limit` 钳制；
- 同步更新 `preload/index.ts` 与 `renderer/src/ipc/types.d.ts`。

- [ ] **Step 4: 运行测试与双端 typecheck 确认通过**

Run: `cd electron && node scripts/test.mjs tests/task/task-search.test.ts && cd .. && npx pnpm@9.0.0 typecheck`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/storage/tasks/repo.ts electron/src/main/task/ipc.handlers.ts electron/src/preload/index.ts renderer/src/ipc/types.d.ts electron/tests/task/task-search.test.ts
git commit -m "feat(task): add SQLite-backed fuzzy task:search IPC bypassing 500-row cap"
```

---

### Task 7: 文件夹引用主进程契约、上下文展开与 Prompt 渲染（选择 1）

**Files:**
- Modify: `renderer/src/ipc/types.d.ts`（`FolderContextItem`、`MessageContext.folders`）
- Modify: `electron/src/main/im/session.ipc.handlers.ts:60-134`（`sanitizeMessageContext`）
- Modify: `electron/src/main/im/session-service.ts:423-430`（空正文自动标题回退）
- Modify: `electron/src/main/agent/runtime-config.ts:274-317`（`ExpandedFolderItem`、`ExpandedContext.folders`）
- Modify: `electron/src/main/im/context-expander.ts:20-50,214-365`
- Modify: `electron/src/main/agent/turn-context.ts:10-40`
- Test: `electron/tests/im/session.ipc.handlers.test.ts`
- Test: `electron/tests/im/context-expander.test.ts`
- Test: `electron/tests/agent/turn-context.test.ts`

**Interfaces:**
- Consumes: Task 2（`ignore-rules.ts`）、Task 4（`getFileIndexManager().listFolderManifest`）
- Produces:
  - `FolderContextItem = { path: string }`、`MessageContext.folders?: FolderContextItem[]`
  - `ExpandedFolderItem = { path: string; entries: string[]; totalFiles: number; totalDirs: number; truncated: boolean; missing: boolean }`、`ExpandedContext.folders?: ExpandedFolderItem[]`
  - 常量：`MAX_CONTEXT_FOLDERS = 10`、`MAX_FOLDER_MANIFEST_ENTRIES = 200`、`FOLDER_FALLBACK_TIME_BUDGET_MS = 500`、`FOLDER_FALLBACK_VISIT_CAP = 20_000`

- [ ] **Step 1: 编写失败单测**

- `electron/tests/im/session.ipc.handlers.test.ts`：
  - `sanitizeMessageContext` 透传合法 `folders`、剥尾斜杠、剔除空串/`. `/非对象元素、上限截断至 10、非数组 `folders` 剔除且不连累 `skills`/`files`；
- `electron/tests/im/context-expander.test.ts`：
  - 正常目录展开：排除 `.gitignore` 与 `node_modules`/`target`，子目录带尾 `'/'`，按浅层优先返回，统计 `totalFiles` / `totalDirs`；
  - 超过 200 项时截断并置 `truncated: true`；
  - 并发变更与安全边界（Review Focus #4）：不存在目录、指向普通文件的路径、`../outside` 越界路径、指向工作空间外的符号链接目录 → 一律降级 `missing: true` 且不抛错不泄密；
  - 存量无 `folders` 的 `MessageContext` 返回行为与原契约兼容；
- `electron/tests/agent/turn-context.test.ts`：
  - `renderUserContext` 渲染正常目录 `<folder path="..." files="..." dirs="...">`（含工具聚焦指引与清单）、截断附注、空目录提示、`missing: true` 不可访问提示，并做 XML 属性转义。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/im/session.ipc.handlers.test.ts tests/im/context-expander.test.ts tests/agent/turn-context.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 6 个文件的文件夹引用全链**

实现要点：
- `context-expander.ts` 第 5 步先经 `isSafeRelativePath` + `wsFs.assertInWorkspace` + `fs.promises.stat(abs)` 确认 `stat.isDirectory()`；快路径在未注入测试 `workspaceDir` 且索引就绪时调 `getFileIndexManager().listFolderManifest`，否则走本地有界 BFS 兜底（复用 `ignore-rules.ts`，500ms / 20,000 条预算）；
- `session-service.ts` 空正文标题回退：`skills[0]?.name ?? files[0]?.path.split('/').pop() ?? folders?.[0]?.path.split('/').pop() ?? ''`；
- `turn-context.ts` 按设计文档 §4.4.3 确切中文文案渲染 `<folder>` 块。

- [ ] **Step 4: 运行测试与双端 typecheck 确认通过**

Run: `cd electron && node scripts/test.mjs tests/im/session.ipc.handlers.test.ts tests/im/context-expander.test.ts tests/agent/turn-context.test.ts && cd .. && npx pnpm@9.0.0 typecheck`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add renderer/src/ipc/types.d.ts electron/src/main/im/session.ipc.handlers.ts electron/src/main/im/session-service.ts electron/src/main/agent/runtime-config.ts electron/src/main/im/context-expander.ts electron/src/main/agent/turn-context.ts electron/tests/im/session.ipc.handlers.test.ts electron/tests/im/context-expander.test.ts electron/tests/agent/turn-context.test.ts
git commit -m "feat(im): support folder context sanitization, manifest expansion, and prompt injection"
```

---

### Task 8: 合批注入合并与断点续跑重放保留 `folders`（与 `sessions`）

**Files:**
- Modify: `electron/src/main/agent/router-service.ts:501-512`（`mergeExpandedContexts`）
- Modify: `electron/src/main/agent/turn-reconstructor.ts:241-270`（`parseContextJson`）
- Test: `electron/tests/agent/turn-reconstructor.test.ts`
- Test: `electron/tests/agent/router-context.test.ts`

**Interfaces:**
- Consumes: Task 7（`MessageContext.folders`、`ExpandedContext.folders`）
- Produces: 合批注入合并与断点续跑重放对 `folders`（及 `sessions`）的无损透传（Review Focus #4）

- [ ] **Step 1: 编写失败单测**

- `electron/tests/agent/turn-reconstructor.test.ts`：
  - `rebuildTurn` 重放含 `folders` 与 `sessions` 的起始 user 消息 `context_json` 时，展开结果包含 `<folder path="...">` 与 `<session ...>` 块；
  - 损坏的 `folders`（非数组或元素缺 `path`）被安全忽略，不连累合法 `skills`/`files`；历史无 `folders` 字段的消息照常重放；
- `electron/tests/agent/router-context.test.ts`：
  - 周期合批窗口内合并两条带不同 `folders`（与 `sessions`）的 `ExpandedContext` 时，两份 `folders` 与 `sessions` 均保留不丢失。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/turn-reconstructor.test.ts tests/agent/router-context.test.ts`
Expected: FAIL

- [ ] **Step 3: 更新 `mergeExpandedContexts` 与 `parseContextJson`**

实现要点：
- `router-service.ts` `mergeExpandedContexts` 合并 `folders` 与 `sessions`（仅合并结果非空时携带或按既有风格返回数组，保持无引用时与原测试断言兼容）；
- `turn-reconstructor.ts` `parseContextJson` 补 `shapeValidFolders` 与 `shapeValidSessions`（与 `renderer/src/lib/message-context.ts` 同规则）。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/turn-reconstructor.test.ts tests/agent/router-context.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/router-service.ts electron/src/main/agent/turn-reconstructor.ts electron/tests/agent/turn-reconstructor.test.ts electron/tests/agent/router-context.test.ts
git commit -m "fix(agent): preserve folder and session context in cycle merge and turn replay"
```

---

### Task 9: P1 UI 静态预览门禁（渲染层编码前置关）

**Files:**
- Create: `.omo/previews/2026-12-13-search-folder-ref.html`（gitignored）

**Interfaces:**
- Consumes: `renderer/src/styles/globals.css` 真实 `:root` / `.dark` CSS 变量、`docs/dev/design-system.md`
- Produces: 经用户明确批准的静态预览与**定值清单**（行高、图标尺寸、间距、语义 token、按钮宽度/hover/active 态、提示行排版），供 Task 10–12 逐项落实并在 Task 13 属性级核对。

- [ ] **Step 1: 制作独立静态 HTML 预览 `.omo/previews/2026-12-13-search-folder-ref.html`**

按 `momo-ui-preview-rules` 规范覆盖四组真实中文多仓 ERP 场景，**明暗双主题并排 + Before/After 对比**：
1. 快捷引用菜单（手动 `@` 统一菜单 & 上方「文件」按钮限定弹窗）：文件夹行（`📁 backend/erp-order` + 行尾 `进入 →` 按钮的常态/hover/键盘高亮态）、文件行、底部 `还有 142 条匹配，继续输入可缩小范围` 提示行、冷启 `正在建立文件索引…` 提示行；
2. 富文本输入框内 `folder` pill（与 `file` / `agent` / `task` pill 混排对比）；
3. 消息气泡顶部上下文芯片区的文件夹芯片（常态 / hover / 禁用态，与文件、技能芯片并排）；
4. 任务快捷菜单（`#` / 「任务」按钮）：加载中态「正在搜索任务…」+ 模糊跳词命中列表 + 底部「还有 N 条匹配」。

- [ ] **Step 2: 本机打开预览并停下等待用户明确确认**

Run: `open .omo/previews/2026-12-13-search-folder-ref.html`
向用户交付预览路径与定值摘要；**未经用户明确同意，严禁进入 Task 10–12 写任何渲染层产品代码**。若用户提出修改意见，调整预览直至确认后抽取定值清单进入 Task 10。

---

### Task 10: 富文本 `folder` pill、上下文解析与消息气泡文件夹芯片 + 文件树 `revealDir`

**Files:**
- Modify: `renderer/src/components/im/composer-segments.ts`
- Modify: `renderer/src/components/im/RichComposer.tsx`
- Modify: `renderer/src/lib/message-context.ts`
- Modify: `renderer/src/stores/file.store.ts`
- Modify: `renderer/src/components/im/MessageBubble.tsx`
- Test: `renderer/src/components/im/composer-segments.test.ts`
- Test: `renderer/src/components/im/RichComposer.test.tsx`
- Test: `renderer/src/lib/message-context.test.ts`
- Test: `renderer/src/stores/file.store.test.ts`
- Test: `renderer/src/components/im/MessageBubble.test.tsx`

**Interfaces:**
- Consumes: Task 7（`MessageContext.folders`、`FolderContextItem`）、Task 9 已批准预览定值清单
- Produces:
  - `PillKind` 含 `'folder'`；`serializeSegments` 产出 `body` `@path/` 与 `context.folders`
  - `parseMessageContext` 校验并透传 `folders`
  - `useFileStore.getState().revealDir(workspaceId: string, dirPath: string): Promise<void>`

- [ ] **Step 1: 编写失败单测**

- `composer-segments.test.ts`：`folder` pill 序列化进 `body` 为 `@backend/erp-order/` 且 `context.folders` 为 `[{ path: 'backend/erp-order' }]`（去重、去尾斜杠）；仅含 `folder` pill 空正文合法；`segmentsToDraft`/`draftToSegments` 往返保真且旧草稿兼容；
- `RichComposer.test.tsx`：插入 `folder` pill 渲染文件夹图标与 `@path/`、可按两次 Backspace 原子删除、提取 `getSegments()` 还原 `kind: 'folder'`；
- `message-context.test.ts`：`parseMessageContext` 合法 `folders` 透传、畸形/非数组 `folders` 降级忽略不破坏 `skills`/`files`、历史无 `folders` 兼容；
- `file.store.test.ts`：`revealDir('ws-1', 'backend/erp-order/src')` 验证目标目录存在、展开 `'.'` / `'backend'` / `'backend/erp-order'` / `'backend/erp-order/src'`、加载未缓存祖先并设 `selectedDir = 'backend/erp-order/src'`、`selectedFile = null`；目录不存在时 reject；
- `MessageBubble.test.tsx`：渲染文件夹芯片（`Folder` 图标 + `erp-order/`、`title="backend/erp-order"`）；同 workspace 点击切 `activeView = 'files'` 并调 `revealDir`；跨 workspace 或 `revealDir` 失败时按钮置 disabled 不切视图不崩溃。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/composer-segments.test.ts src/components/im/RichComposer.test.tsx src/lib/message-context.test.ts src/stores/file.store.test.ts src/components/im/MessageBubble.test.tsx`
Expected: FAIL

- [ ] **Step 3: 按 Task 9 预览定值清单实现上述 5 个文件**

- [ ] **Step 4: 运行测试与 typecheck 确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/composer-segments.test.ts src/components/im/RichComposer.test.tsx src/lib/message-context.test.ts src/stores/file.store.test.ts src/components/im/MessageBubble.test.tsx && cd .. && npx pnpm@9.0.0 typecheck`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add renderer/src/components/im/composer-segments.ts renderer/src/components/im/RichComposer.tsx renderer/src/lib/message-context.ts renderer/src/stores/file.store.ts renderer/src/components/im/MessageBubble.tsx renderer/src/components/im/composer-segments.test.ts renderer/src/components/im/RichComposer.test.tsx renderer/src/lib/message-context.test.ts renderer/src/stores/file.store.test.ts renderer/src/components/im/MessageBubble.test.tsx
git commit -m "feat(im): add folder pill, message chip, and FileTree revealDir support"
```

---

### Task 11: `MentionInput` 全组模糊跳词、文件夹选中/钻入、任务直查与会话按钮修复

**Files:**
- Modify: `renderer/src/components/im/MentionInput.tsx`
- Modify: `renderer/src/components/im/RichComposer.tsx`（仅在需要暴露 `deleteBeforeCaret` 与 `isCaretAtEnd` / `ArrowRight` 导航透传时最小增量）
- Test: `renderer/src/components/im/MentionInput.test.tsx`

**Interfaces:**
- Consumes: Task 1（`renderer/src/lib/fuzzy-match.ts`）、Task 5（`ipc.file.searchNames`、`ipc.file.onIndexReady`）、Task 6（`ipc.task.search`）、Task 9 预览定值清单、Task 10（`folder` pill）
- Produces: 完整升级后的 `@`/`/`/`#` 与 5 个快捷按钮引用体验

- [ ] **Step 1: 编写/更新失败单测 `renderer/src/components/im/MentionInput.test.tsx`**

覆盖以下核心与边界断言（同步更新旧「空 `@` 调 `file.list` 且排除目录」断言）：
1. **空 `@` 走忽略过滤根一层（R2）**：调 `ipc.file.searchNames(wsId, '', { limit: 8, channel: 'mention', rootOnly: true })`，展示根目录文件夹与文件；
2. **文件夹行选中与钻入（R1 / R4 / Review Focus #2）**：
   - 点击目录行本体或按 `Enter` / `Tab` → 插入 `folder` pill，菜单关闭；
   - 点击行尾「进入 →」按钮（`stopPropagation`）或高亮目录行按 `ArrowRight` → 不插 pill、进入目录浏览；
   - 按钮「文件」模式下钻入 `backend/erp-order` 后继续输入 `采购 审批`，向 `ipc.file.searchNames` 传入 `{ dirPrefix: 'backend/erp-order', limit: 100, channel: 'mention' }` 与 query `'采购 审批'`；退格删掉 `/` 后清空 `dirPrefix`；
   - 手动 `@` 钻入含空格目录 `需求文档/ERP 二期` → 自动清除 `@query` 并平滑切入 `mentionScope = 'file'` + `drilledDir = '需求文档/ERP 二期'`，不关菜单；
3. **文件索引态与跨空间守卫（Review Focus #3）**：`indexing: true` 时展示「正在建立文件索引…」，收到同 `workspaceId` 的 `file:indexReady` 自动重查一次；收到**别的** `workspaceId` 的 `file:indexReady` 忽略不重查；
4. **任务直查 `ipc.task.search`**：`#` 与「任务」按钮调用 `ipc.task.search({ workspaceId, query, statuses: ['draft', 'pending', 'assigned'], origins: ['user', 'peer_draft'], archived: 'exclude', limit })`，请求在途展示「正在搜索任务…」不误报无匹配，命中超出 `limit` 时展示「还有 N 条匹配，继续输入可缩小范围」；
5. **会话按钮 Bug 修复 + 全组模糊跳词**：点击「会话」按钮在 `scope-search` 输入跳词/无序多词正确过滤会话；Agent、builtin/自定义技能（`/`）、命令均走 `fuzzyFilterRecords` 并支持跳字与截断提示；保持插件停用成员/技能不出现。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/MentionInput.test.tsx`
Expected: FAIL

- [ ] **Step 3: 按 Task 9 定值清单重构 `MentionInput.tsx`（及 `RichComposer.tsx` 最小辅助接口）**

实现要点：
- **保留** `MentionInput` 挂载时对 `loadTasks(workspace.id)` 的既有触发（`MessageList` 的 `dispatchTaskById` 与 `RoomList` 的 `taskRunningSessionIds` 在首屏落 IM 视图时依赖它完成 `task.store` 水合），仅把 `#` / 「任务」按钮的候选检索切至 `ipc.task.search`；`selectTask` 入参收窄为 `Pick<TaskSearchHit, 'id' | 'title'>`。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/MentionInput.test.tsx src/components/im/RichComposer.test.tsx`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add renderer/src/components/im/MentionInput.tsx renderer/src/components/im/RichComposer.tsx renderer/src/components/im/MentionInput.test.tsx
git commit -m "feat(im): upgrade MentionInput with unified fuzzy search, folder selection/drill-in, task:search, and session filter fix"
```

---

### Task 12: 全应用其余搜索面统一接入 `fuzzy-match`

**Files:**
- Modify: `renderer/src/components/files/FileTree.tsx`
- Modify: `renderer/src/components/im/RoomList.tsx`
- Modify: `renderer/src/lib/board.ts`
- Modify: `renderer/src/components/task-board/ArchivePanel.tsx`
- Modify: `renderer/src/components/resource-library/TypePageShell.tsx`
- Modify: `renderer/src/components/resource-library/FetchDialog.tsx`
- Modify: `renderer/src/components/agent/capability-panel-model.ts`
- Modify: `renderer/src/components/resource-library/SkillCategoryField.tsx`
- Test: `renderer/src/components/files/FileTree.test.tsx`
- Test: `renderer/src/components/im/RoomList.test.tsx`
- Test: `renderer/src/lib/board.test.ts`
- Test: `renderer/src/components/task-board/ArchivePanel.test.tsx`
- Test: `renderer/src/components/resource-library/TypePageShell.test.tsx`
- Test: `renderer/src/components/resource-library/FetchDialog.test.tsx`
- Test: `renderer/src/components/agent/capability-panel-model.test.ts`
- Test: `renderer/src/components/resource-library/SkillCategoryField.test.tsx`

**Interfaces:**
- Consumes: Task 1（`renderer/src/lib/fuzzy-match.ts`）、Task 5（`ipc.file.searchNames`、`ipc.file.onIndexReady`）
- Produces: 除记忆全文检索（已走 FTS5 BM25）外，应用内全部其余搜索框统一具备模糊跳词与无序多词能力

- [ ] **Step 1: 为上述 8 个单测文件补充模糊/跳词/无序多词断言**

重点覆盖：
- `FileTree.test.tsx`：移除 `sortSearchHits` 后严格保持后端相关度顺序；点击目录钻入记录 `drilledDir` 并支持目录内多词；`indexing: true` 提示 + `file:indexReady`（按 `workspaceId` 过滤，Review Focus #3）自动补刷；`totalMatched > results.length` 展示 `还有 N 条匹配，继续输入可缩小范围`；
- `RoomList.test.tsx`：跳词（`订单联调`）与无序多词（`联调 订单`）命中会话并按相关度排，空搜索维持原序；
- `board.test.ts`：`filterBoardTasks` 支持 `id`（`T-12`）、`title` 跳词、`description` 多词无序且长描述防跳字误报；
- `ArchivePanel.test.tsx`：归档单任务与循环链组均支持跳词与多词；
- `TypePageShell.test.tsx` & `FetchDialog.test.tsx`：名称/slug/分类跳词 + 描述多词（含 builtin 资源）；
- `capability-panel-model.test.ts` & `SkillCategoryField.test.tsx`：候选列表跳词与多词过滤。

- [ ] **Step 2: 运行这批测试确认新用例失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/files/FileTree.test.tsx src/components/im/RoomList.test.tsx src/lib/board.test.ts src/components/task-board/ArchivePanel.test.tsx src/components/resource-library/TypePageShell.test.tsx src/components/resource-library/FetchDialog.test.tsx src/components/agent/capability-panel-model.test.ts src/components/resource-library/SkillCategoryField.test.tsx`
Expected: FAIL

- [ ] **Step 3: 逐个改造 8 个组件/模型接入 `fuzzy-match.ts`**

实现要点：
- `FileTree.tsx` 去掉对 `results` 的 `sortSearchHits(...)` 调用（`sortDirEntries` 仍供目录树使用，勿删 `sort-entries.ts`）；新增 `drilledDir` 跟踪与 `ipc.file.onIndexReady` 订阅；
- `TypePageShell.tsx`、`RoomList.tsx` 在 `query` 为空时保留原展示序，非空时走 `fuzzyFilterRecords` 相关度排序。

- [ ] **Step 4: 运行上述 8 个测试文件与 `typecheck` 确认全绿**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/files/FileTree.test.tsx src/components/im/RoomList.test.tsx src/lib/board.test.ts src/components/task-board/ArchivePanel.test.tsx src/components/resource-library/TypePageShell.test.tsx src/components/resource-library/FetchDialog.test.tsx src/components/agent/capability-panel-model.test.ts src/components/resource-library/SkillCategoryField.test.tsx && cd .. && npx pnpm@9.0.0 typecheck`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add renderer/src/components/files/FileTree.tsx renderer/src/components/im/RoomList.tsx renderer/src/lib/board.ts renderer/src/components/task-board/ArchivePanel.tsx renderer/src/components/resource-library/TypePageShell.tsx renderer/src/components/resource-library/FetchDialog.tsx renderer/src/components/agent/capability-panel-model.ts renderer/src/components/resource-library/SkillCategoryField.tsx renderer/src/components/files/FileTree.test.tsx renderer/src/components/im/RoomList.test.tsx renderer/src/lib/board.test.ts renderer/src/components/task-board/ArchivePanel.test.tsx renderer/src/components/resource-library/TypePageShell.test.tsx renderer/src/components/resource-library/FetchDialog.test.tsx renderer/src/components/agent/capability-panel-model.test.tsx renderer/src/components/resource-library/SkillCategoryField.test.tsx
git commit -m "feat(renderer): adopt unified fuzzy skip-word matching across all search surfaces"
```

---

### Task 13: 全量门禁、隔离真机验收（含 P1 定值对照与多仓夹具）与矩阵 W5 回填

**Files:**
- Modify: `.omo/feature-matrices/2026-12-13-unified-fuzzy-search-folder-ref.md`（W5 验证证据回填）
- Modify: `docs/specs/2026-12-13-unified-fuzzy-search-folder-ref-design.md`（如有实施期修订补录附录 B，状态更新）
- Modify: `AGENTS.md`（补充本次特性摘要与架构要点）

- [ ] **Step 1: 全量构建、类型检查、Lint 与顺序全量测试**

依次执行（遵循 `AGENTS.md` 陷阱规范：先构建 `electron/dist`，两个 workspace 顺序跑避免并行超额订阅）：
```bash
npx pnpm@9.0.0 build
npx pnpm@9.0.0 typecheck
npx pnpm@9.0.0 lint
cd electron && node scripts/test.mjs
cd ../renderer && npx pnpm@9.0.0 vitest run
```
核对全部通过、零意外跳过（`file-index-worker-fork.test.ts` 与既有两个 fork 测试实跑通过），核对 `~/.momo-studio/state.db-wal` 未被测试污染。

- [ ] **Step 2: 隔离真机验收（`momo-acceptance` + P1 定值对照）**

按 `momo-acceptance` 启动隔离实例（独立 `--user-data-dir`，不碰用户真实库），构造含前端/后端/需求三子仓（各自独立 `.gitignore` + 大型忽略目录 `target/`/`node_modules/` + 含空格中文目录）+ 历史无 `folders` 消息 + builtin 技能的隔离夹具，实测并截图验收：
1. P1 定值逐项属性对照（`getComputedStyle` + 明暗双主题截图对比 Task 9 预览）；
2. `@` / 文件按钮 / 左侧 `FileTree` 跳词与路径段搜索排在末位的需求仓文件毫秒出结果，无扫描上限误报；
3. 文件夹行点击选中插入 `folder` pill、`进入 →` 钻入含空格目录后继续多词过滤；发送消息后验证 `<folder>` 清单注入与气泡文件夹芯片点击定位文件树；
4. `#` / 「任务」按钮跳词与无序多词、会话按钮过滤修复、`/` 跳词搜 builtin 技能；
5. 退出应用后确认无残留 `file-index-worker` 孤儿进程。
产出报告至 `.omo/qa-reports/2026-12-13-unified-fuzzy-search-folder-ref/report.md`。

- [ ] **Step 3: 回填矩阵 W5 证据与更新文档**

将自动化测试名、基准耗时、打包门禁结果与真机验收报告路径逐格回填进 `.omo/feature-matrices/2026-12-13-unified-fuzzy-search-folder-ref.md`，更新设计文档状态与 `AGENTS.md` 项目概述/架构关键点，并收口提交。

```bash
git add docs/specs/2026-12-13-unified-fuzzy-search-folder-ref-design.md AGENTS.md
git commit -m "docs: record unified fuzzy search and folder reference completion in spec and AGENTS"
```
