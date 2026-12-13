# 全类型模糊跳词搜索、高性能文件索引与文件夹引用设计

- 日期：2026-12-13
- 状态：已批准（待实施；已完成独立构建评审并补全裁定，见附录 A）
- 消费面矩阵：`.omo/feature-matrices/2026-12-13-unified-fuzzy-search-folder-ref.md`（W1–W4 已完成）
- 上游参考：`docs/specs/2026-09-08-sidebar-search-design.md`（侧边栏搜索现行基线，本设计在文件搜索、任务检索与统一匹配算法上对其进行演进升级）

---

## 1. 背景与目标

### 1.1 问题背景

用户在挂载超大型多仓 ERP 项目（同一工作空间下包含前端仓库、后端仓库、需求文档仓库，总计数十万文件与大量构建产物）时，会话快捷引用（`@`、`/`、`#`）、输入框上方 5 个快捷按钮（Agent / 技能 / 文件 / 会话 / 任务）及侧边栏搜索暴露出四类核心痛点：

1. **文件搜索极慢、卡顿且频繁触发「扫描已达上限」**：现行 `WorkspaceFS.searchNames` 无索引、无缓存、无取消能力，每次敲字（200ms 防抖）都在 Electron 主进程重新执行顺序 DFS `readdir`，每进入一个子目录还同步调用 `assertInWorkspace`（最多 5 次同步 `existsSync`/`realpathSync`），且仅跳过 `.git*` 和 `node_modules`，不读子仓 `.gitignore`、不跳过 `target/`、`dist/`、`build/`、`logs/` 等巨型构建目录。在多仓大项目下，1.5 秒时间预算刚扎进第一个仓库即耗尽，后续仓库永远扫不到；此外命中满 200 条即早停（且不标 `truncated`），导致单个同名文件夹就能把其他仓库的同名核心文件挤出结果。
2. **模糊/跳词搜索失效，出现「短词搜不到、输全名才出来」**：全应用搜索目前全部采用连续子串 `String.prototype.includes`，不支持跳字、多词无序或全半角归一；同时 `#` 任务菜单在内存中无相关性排序，直接按创建时间倒序 `.slice(0, 10)` 且不提示截断，并受限于 `task.store.load` 的最新 500 条窗口。
3. **文件引用不支持直接选中文件夹**：空 `@` 菜单直接滤掉了根目录文件夹；搜索命中的目录行点击只能钻入子目录，无法作为上下文引用交给 Agent 分析整个模块/文档目录，用户只能手工输入路径让 Agent 自行全仓查找。
4. **现存功能缺陷**：`MentionInput.tsx` 中会话组过滤误用 `query` 而非 `effQuery`，点击上方「会话」按钮后在弹出搜索框内打字完全不触发过滤；`FileTree.tsx` 对后端返回的搜索结果调用 `sortSearchHits` 重排为纯字母序，会破坏后端相关性排序。

### 1.2 目标

- **全类型统一模糊与跳词匹配**：会话快捷引用（`@`、`/`、`#` 及上方 5 按钮）以及左侧文件树、会话列表、任务看板、归档面板、资源库、能力配置选择器等全部前端搜索面，统一接入同一套高性能模糊打分引擎（支持跳字子序列、空格多词无序、路径段匹配、大小写与全半角归一、相关度优先排序与「还有 N 条匹配」明确截断提示）。
- **高性能文件搜索索引**：为工作空间在独立后台进程维护内存路径索引（含文件与文件夹），逐层尊重各子仓 `.gitignore` 与常见构建/日志目录黑名单，使用系统级文件监听增量维护，主进程零同步阻塞，10 万级源码路径搜索达到毫秒级响应，消除常规多仓项目下的 1.5s 扫描上限误报与跨仓漏扫。
- **任务搜索直查库**：`#` 与上方「任务」按钮改为直查 SQLite（不受 `task.store` 500 条窗口限制），同步支持按 `id`、标题（模糊跳词）与描述（多词）检索，补齐加载态与截断提示。
- **端到端文件夹引用**：文件快捷搜索支持展示并直接选中文件夹（同时保留「进入目录浏览子项」操作）；消息发送后按**选择 1（目录结构清单 + 工具聚焦指引）**展开注入 Agent 上下文，消息气泡展示文件夹芯片并支持点击定位到左侧文件树。
- **顺带修补缺陷**：修复上方「会话」按钮弹窗搜索不生效的 bug；消除 `FileTree` 搜索结果二次字母重排。

### 1.3 非目标

- 文件内容全文搜索（grep / FTS5）及会话消息内容全文搜索。
- 修改 Agent 内部工具 `grep` / `glob`（`search-tools.ts`）。
- 汉字拼音首字母/全拼检索（按已确认范围不引入拼音词典依赖）。
- 放宽 `#` 任务可引用状态范围（仍保持 `draft` / `pending` / `assigned`，且继续严格排除 `origin = 'dispatch'` 派发链）。
- 改变 `FileTree` 侧边栏搜索中点击目录的行为（在文件树搜索框里点目录仍是展开浏览子项，而非插入消息引用）。

### 1.4 反目标（绝对禁止）

- **禁止在 Electron 主进程执行全盘递归扫盘或每目录同步 `realpathSync`**，避免阻塞 IPC 与界面响应。
- **禁止引入需要打包三平台原生二进制或破坏「本地零外部依赖」约定的第三方搜索引擎**（如随包分发 ripgrep / `@parcel/watcher`）。
- **禁止在未完成全量匹配打分前按遍历顺序或创建时间早停截断**，避免再次出现「模糊搜不到、输全名才出来」。
- **禁止将文件夹下所有文件正文整包内联塞进首轮 prompt**，防止大目录瞬间撑爆上下文窗口。
- **禁止破坏存量数据向后兼容**：历史 `messages.context_json`（无 `folders` 键）、旧草稿 JSON、旧测试 mock（`SearchResponse` 无新可选字段）必须零迁移正常工作。

---

## 2. 约束

- **运行时与打包约束**：Electron 44 + Node 24；主进程 CommonJS、渲染层 ESM。后台文件索引进程采用与 `runtime-spawner.ts` 相同的 `child_process.fork`（`ELECTRON_RUN_AS_NODE=1`）模式，透明读取 `app.asar`，其静态依赖图**严禁**出现 `electron` 运行期依赖（须通过三平台打包门禁 G3/G4 同口径约束）。
- **跨端共享约束**：纯算法模块 `fuzzy-match.ts` 不得跨 workspace 直接 import（避免 `tsc` 将 renderer 文件编进 `electron/dist`）；采用本仓既有的「双端镜像 + 同步锁测试」模式（先例：`recurrence-rule.ts` ↔ `electron/tests/task/recurrence-rule-sync.test.ts`）。
- **IPC 契约约束（`momo-boundary-rules`）**：所有 IPC 通道与数据结构变更在 `renderer/src/ipc/types.d.ts`、`electron/src/preload/index.ts` 与主进程 handler 三端成对修改；新增字段优先可选（向后兼容旧消费者），改后双 workspace `typecheck`。
- **安全与企业环境约束**：
  - 遍历工作空间严格遵守沙箱边界：启动时解析根目录规范路径，遍历时绝不跟随符号链接目录（防逃逸、防死循环），隐藏 `.git*` 前缀条目（与 `listDir` 一致）。
  - 兼容企业透明加密环境（eSafeNet）：读取 `.gitignore` 文件内容时经 `looksEncrypted(buf)` 自检，检测到密文或读取异常时静默跳过该 `.gitignore`（绝不抛错中断建索引），同时内置默认忽略黑名单始终生效。
- **UI 变更门禁（`momo-ui-preview-rules`）**：本次涉及在快捷菜单目录行新增「进入 →」动作控件、新增文件夹 pill 与气泡文件夹芯片、新增「正在建立文件索引… / 还有 N 条匹配」提示行，属于 **P1 级 UI 变更**；实现渲染层 UI 前必须先出独立静态 HTML 预览（`.omo/previews/2026-12-13-search-folder-ref.html`，含明暗双主题与真实语义 token）并获用户确认，再按定值清单落码。

---

## 3. 方案选型（Approaches）

### 3.1 文件搜索架构方案对比

| 方案 | 核心做法 | 优点 | 代价与风险 | 结论 |
|---|---|---|---|---|
| 方案 1：仅给现有扫描减负（不建索引） | 去掉每目录同步 `realpathSync`、加嵌套 `.gitignore` 与默认忽略、改并发 BFS、支持取消、移出主进程 | 改动小，无内存索引和监听一致性复杂度 | 每次按键仍需现扫磁盘；数十万条目大仓在 Windows + 杀软下仍需数百毫秒至 1 秒，无法满足连续输入「性能很好」要求 | 放弃 |
| **方案 2：后台进程内存路径索引 + 系统级文件监听 + 统一纯 JS 模糊打分（已采纳）** | 独立 `child_process.fork` 后台进程维护工作空间路径内存索引；逐层解析多仓 `.gitignore`；用 Node 24 原生 `fs.watch` 增量维护（异常自动降级重建/扫描）；内存内统一模糊打分 | 零新原生依赖、跨平台打包零额外风险；主进程 0 阻塞；搜索毫秒级响应（10 万路径 < 25ms）；不再撞 1.5s 扫描上限；天然支持文件夹清单秒出 | 需维护索引进程生命周期、监听防抖/重建逻辑与内存上限（单仓 30 万条目约 40–60MB，LRU 限 2 仓） | **采纳** |
| 方案 3：引入第三方原生工具（ripgrep + `@parcel/watcher` + Fuse.js） | 安装包内置三平台 `rg` 二进制扫盘 + C++ 文件监听 + 第三方模糊库 | 冷盘极限扫描略快、Git 忽略语义完全原生 | 三平台二进制打包与体积膨胀；企业 Windows 杀软/加密环境下未知 `.exe` 子进程易被拦截；`@parcel/watcher` 引入额外原生 ABI 维护负担；`rg` 仍是每次现扫无索引 | 放弃 |

### 3.2 文件夹引用上下文展开方案对比

| 方案 | 核心做法 | 权衡 | 结论 |
|---|---|---|---|
| **选择 1：目录结构清单 + 工具聚焦指引（已采纳）** | 向 Agent 注入 `<folder path="...">` 块，内含过滤 `.gitignore` 与构建产物后的受控目录结构清单（最多 200 条 + 总文件/目录数）及聚焦工具指引，由 Agent 按需调用 `list_dir`/`glob`/`grep`/`read_file` 读取 | 小目录一眼看清全部文件，大目录绝不爆上下文，行为跨目录规模完全一致可预期 | **采纳**（用户拍板） |
| 选择 2：小目录自动内联正文、大目录降级清单 | 设定文件数与字节数双阈值，低于阈值整包读入正文，超出退回清单 | 省小目录一轮工具调用，但引入二进制/加密/部分内联等复杂边界，用户难以预期行为分界 | 放弃 |

---

## 4. 详细设计

### 4.1 统一模糊与跳词匹配引擎（`fuzzy-match.ts`）

#### 4.1.1 文件落位与镜像同步锁

- 主进程源：`electron/src/main/search/fuzzy-match.ts`（零外部依赖纯 TS，主进程 `task:search`、文件索引 worker、兜底 `WorkspaceFS.searchNames` 共用）
- 渲染层镜像：`renderer/src/lib/fuzzy-match.ts`（与主进程源除头注释外逐字相同）
- 同步锁测试：`electron/tests/search/fuzzy-match-sync.test.ts`（复用 `recurrence-rule-sync.test.ts` 模式：断言导出键一致 + 去行首 `//` 注释后源码逐字一致 + 共享用例表双端结果全等）

#### 4.1.2 文本归一化（`normalizeSearchText`）

- ASCII 与 Unicode 统一转小写（`.toLowerCase()`）。
- 全角转半角：全角 ASCII 区 `U+FF01..U+FF5E` 减去 `0xFEE0` 映射到 `U+0021..U+007E`（涵盖全角字母、数字、括号 `（）`、逗号 `，`、斜杠 `／`、连字符 `－` 等）；全角空格 `U+3000` 转半角空格 `' '`；中文常见等效符号 `、` → `,`、`—`/`–` → `-`。
- 路径归一化（`normalizeSearchPath`）：在 `normalizeSearchText` 基础上将反斜杠 `\` 统一为 `/`，使 Windows 风格输入（如 `backend\order`）等价匹配。

#### 4.1.3 匹配语义（跳字 + 多词无序）

将归一化后的查询按空白切分为词元数组 `tokens = normQuery.split(/\s+/).filter(Boolean)`：

- **空查询（`tokens.length === 0`）**：视为全部命中，交由调用方默认排序（文件按浅层优先，任务/会话按时间倒序等）。
- **词元间关系**：**AND 且不限顺序**——输入 `"开发 订单"` 与 `"订单 开发"` 等价命中 `"采购订单列表页开发"`；输入 `"T-12 审批"` 时 `"T-12"` 命中任务 id、`"审批"` 命中标题，跨字段仍算匹配。
- **单词元内匹配模式**：
  - **`fuzzy` 模式（短标识字段）**：先判连续子串（`indexOf`，热路径最高分），未命中时回落为**有序跳字子序列**（如 `"订单开发"` 命中 `"采购订单列表页开发"`，`"ordsvc"` 命中 `"OrderService.java"`，`"be/ord"` 命中 `"backend/erp-order/OrderService.java"`）。
  - **`substring` 模式（长正文字段）**：如 `task.description`、`resource.description`。单词元要求连续子串命中（多词间仍无序 AND），避免在数千字长描述里出现「第 1 行一个字、第 20 行一个字」的跳字噪音误报。
  - **超长词元保护**：若某词元长度 > 目标串长度，直接判不命中（O(1) 剪枝）。

#### 4.1.4 相关性打分规则

采用单遍无正则纯数值打分（分数越高越靠前，`null` 表示不命中）：

1. **单词元命中档位**（从高到低）：
   - 完全相等（Exact）
   - 前缀命中（Prefix）
   - 词边界连续子串（位于串首，或紧跟 `/`、`-`、`_`、`.`、空格、或驼峰大写跳变位置）
   - 普通连续子串（越靠前分越高）
   - 有序跳字子序列：按命中边界数加分、按相邻命中字符的跳跃间隔与总跨度扣分（连续片段越多、跨度越短分越高）
2. **路径专项打分（`scorePathMatch`）**：
   - 同时评估 `basename`（通过 `baseStart` 下标切片）与完整相对路径 `fullPath`。
   - 每个查询词元优先取 `basename` 命中分（加高档位加权），未中再取 `fullPath` 命中分；若全部词元均命中 `basename`，再给额外文件名聚焦加分——保证搜 `order` 时 `backend/order` 与 `.../OrderService.java` 稳定排在 `backend/order/utils/DateHelper.java` 之前。
   - **目录钻入与路径前缀语义（评审裁定 R4）**：`fuzzy-match.ts` 保持无状态，**不做**基于活目录集合的隐式硬排除，仅在两类显式场景下做目录范围硬限定：
     1. **调用方显式传入 `dirPrefix`**（点击 `[进入 →]` / 按 `→` 钻入目录后由 UI 跟踪传入，见 §4.5.1）：先过滤只保留 `lowerPath.startsWith(normPrefix + '/')` 的后代条目（排除目录自身），再对相对该目录的剩余路径用完整 `query` 做模糊/多词匹配（天然支持钻入后继续输入空格多词如 `采购 审批`，也兼容含空格的目录名如 `需求文档/ERP 二期`）；
     2. **未传 `dirPrefix` 但原始去首尾空白查询以 `/` 结尾**（如手敲 `shell/` 或 `需求文档/ERP 二期/`）：先按整段前缀（不先按空格拆分）做目录范围限定，只返回该前缀下的后代（排除目录自身），空后缀按浅层优先排序（与现有 `workspace-fs-search.test.ts` 第 91 行契约一致）。
     3. **其它含 `/` 的自由输入（如手敲 `docs/order` 或 `be/ord`）**：不做硬排除，全索引参与 `scorePathMatch`，其中**路径开头精确前缀命中**（如 `docs/order.md`）获得显著前缀加分自然排在首位，同时不隐藏子仓里的 `backend/docs/order-api.md`，兼顾跨子仓召回与排序直觉。
   - 平手排序键：高分优先 → 路径更浅（`depth` 小优先）→ 同层同档目录优先于文件（与现有测试契约一致）→ 路径更短 → 自然序（`localeCompare({ numeric: true, sensitivity: 'base' })`）→ 码元序保底。
3. **多字段对象打分（`scoreRecordMatch`）**：
   - 接收字段列表 `Array<{ text: string; weight: number; mode: 'fuzzy' | 'substring' }>`。
   - 对每个 `token`，取所有字段中的最高加权分；任一 `token` 在所有字段都未命中则整条淘汰；总分为各 `token` 最佳加权分之和。
   - 返回统一结果结构：`{ items: T[]; totalMatched: number }`，始终全量打分后再取前 `limit` 条（大集合用有界小顶堆或全量筛后排序），`totalMatched` 准确反映命中总数。

---

### 4.2 工作空间文件索引与后台进程

#### 4.2.1 模块划分与进程模型

```text
renderer (MentionInput / FileTree)
   │  ipc.file.searchNames(wsId, query, opts)
   │  ipc.file.onIndexReady(cb)
   ▼
main process:
   ├─ files/ipc.handlers.ts            # IPC 入口 + 写操作通知索引
   ├─ files/index/file-index-manager.ts # 宿主管理器：懒启 worker / LRU / 降级兜底 / 退出清理
   └─ files/workspace-fs.ts            # 同步升级为无阻塞并发 BFS 降级兜底实现
          │ child_process.fork (ELECTRON_RUN_AS_NODE=1)
          ▼
worker process (单一共享后台子进程):
   ├─ files/index/file-index-worker.ts  # 子进程入口（零 electron 依赖，IPC 消息路由）
   ├─ files/index/workspace-file-index.ts # 纯引擎：并发 BFS 扫描 + 嵌套 .gitignore 栈 + fs.watch 增量更新
   ├─ files/index/ignore-rules.ts       # 默认黑名单 + 嵌套 .gitignore 解析（含 looksEncrypted 密文自检）
   └─ search/fuzzy-match.ts             # 共享模糊跳词打分器
```

- **为什么用单个共享 `child_process.fork` 子进程而非 `worker_threads`**：
  - `child_process.fork` 配合 `ELECTRON_RUN_AS_NODE=1` 已在本仓 `runtime-spawner.ts` 与三平台打包门禁 G3/G4 中长期实证可透明加载 `app.asar` 内的 JS 与 `node_modules`（如 `ignore`），无需额外 `asarUnpack` 折腾；
  - 内存、CPU、GC 与 OS 文件监听回调完全隔离在主进程外，彻底消除主进程卡顿；
  - 在 `electron/scripts/test.mjs`（同样运行在 `ELECTRON_RUN_AS_NODE=1`）下与生产 GUI 行为完全一致。
- **打包门禁**：三平台打包脚本（`package-win.mjs` / `package-mac.mjs` / `package-linux.mjs`）的 G3/G4 静态检查同时覆盖 `dist/main/files/index/file-index-worker.js`，确保绝无顶层 `electron` 依赖。

#### 4.2.2 扫描与忽略规则（面向多仓超大型项目）

1. **零同步每层 `realpathSync`**：
   - 扫描前仅对 `rootDir` 解析一次真实根路径；
   - 使用并发度 `SCAN_CONCURRENCY = 16` 的队列式 BFS（广度优先）执行 `fs.promises.readdir(absDir, { withFileTypes: true })`；
   - **符号链接安全规则**：`dirent.isSymbolicLink()` 永不递归进入（彻底杜绝符号链接逃逸与目录环，与既有契约一致）；符号链接指向文件时按普通文件条目收录（不调用 `stat`）；
   - 单目录读取遇到 `EACCES` / `EPERM` / `ENOENT` 时记录 debug 日志并跳过该目录，绝不中断整个工作空间扫描。
2. **两层叠加忽略规则（任一命中即剪枝）**：
   - **固定黑名单（`DEFAULT_IGNORE_DIR_NAMES`，小写精确匹配目录名，与 `.git*` 前缀规则叠加）**：
     - `.git*` 前缀（文件与目录均不进入不返回，保持与 `listDir` 及既有测试一致）；
     - 常见依赖/构建/缓存/日志目录：`node_modules`、`target`、`dist`、`build`、`out`、`logs`、`.gradle`、`.idea`、`.next`、`.nuxt`、`.cache`、`.turbo`、`.parcel-cache`、`__pycache__`、`.venv`、`venv`、`vendor`、`.momo-scratch`。
     - 注意：**不忽略** `imports`、`.github`、`.vscode` 等用户常需引用的目录。
   - **多仓嵌套 `.gitignore` 栈（含 eSafeNet `proxy` 兼容，评审裁定 R3）**：
     - 进入任意目录（含工作空间根与下级前端/后端/需求子仓目录及更深子目录）时，若目录条目中存在名为 `.gitignore` 的常规文件：
       - **直读优先、密文走桥兜底**：先在 worker 内直接异步读取（超过 `256 KiB` 跳过），经 `looksEncrypted(buf)`（`files/file-io/cipher-detect.ts`）自检——绝大多数场景（macOS / Linux / 普通 Windows / 明文 `.gitignore`）零 IPC 跳直接解析；
       - 若检测到 `looksEncrypted(buf) === true` 且主进程当前 `fileIoMode === 'proxy'`，通过既有 `file-io-bridge`（`requestFileIoRead` → 主进程 `handleFileIoRequestMsg` → `FileIoService` 白名单 `node.exe`）取回明文再自检解析（主进程经 `file-index-manager.ts` 复用 `handleFileIoRequestMsg` 并做 `workspaceDir` 路径囚禁）；
       - 若仍为密文、处于 `direct` 模式或读取/代理失败，静默跳过该 `.gitignore` 并记 warn，绝不中断建索引（内置固定黑名单始终生效）。
       - 当设置页经 `syncFileIoDefaults` 把文件访问切换为 `proxy` 时，主进程通知 worker 更新 `fileIoMode`；若该工作空间此前曾因密文跳过过 `.gitignore`，触发一次后台双缓冲重建。
       - 使用仓内现成的 `ignore` 包解析，以 `{ baseRelDir, matcher }` 压入当前目录的不可变规则栈向下透传。
     - 判定某相对路径 `rel` 是否忽略时，按栈从顶到底（或从外到内遵循 Git 后置覆盖语义，跳过非本子树前缀的栈帧）对相对 `baseRelDir` 的子路径进行判定；目录判定带尾 `/`（`rel + '/'`），命中即整棵剪枝不再遍历。
3. **内存数据结构与安全天花板**：
   - 条目结构：`{ path: string; lowerPath: string; baseStart: number; depth: number; isDirectory: boolean }`（单条额外开销极低，不重复存 `basename` 字符串）。
   - 单工作空间索引条数硬上限 `MAX_INDEX_ENTRIES = 500_000`（忽略构建产物与 `.gitignore` 后计）。触顶时停止追加并标记 `indexTruncated = true`，搜索响应如实透传 `truncated: true`。
   - 最多常驻 `MAX_CACHED_WORKSPACES = 2` 个工作空间索引（LRU 淘汰最久未用工作空间以控内存）。

#### 4.2.3 文件监听、增量更新与降级

1. **OS 级递归监听**：
   - 索引构建启动时挂载 `fs.watch(rootDir, { recursive: true })`（macOS 走 FSEvents、Windows 走 ReadDirectoryChangesW，均只需单个内核句柄）。
   - Linux 平台尝试启用递归监听，若捕获 `ENOSPC` / `EMFILE` / `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` 或运行期 `error` 事件，则安全关闭 watcher 并将该工作空间标为 `watchDegraded = true`，退化为**内部写操作通知 + 惰性后台重扫**（搜索时若距上次完整扫描超过 `STALE_REFRESH_MS = 30_000`，先立刻用当前内存索引秒回结果，同时后台静默双缓冲重建）。
2. **事件合并与增量策略（防抖窗口 300ms）**：
   - 收到原始事件后，先用路径段快速过滤 `.git*` 与固定黑名单目录（`node_modules`、`target` 等高频构建写入直接丢弃，不触发后续 IO）。
   - 300ms 窗口到期统计去重后的变更路径集：
     - 若包含任意 `.gitignore` 变更，或变更路径数超过 `REBUILD_THRESHOLD = 200`（典型场景：`git checkout`、`git pull`、大批量生成）→ 触发**双缓冲后台全量重建**（构建新表期间旧表照常提供 0ms 搜索，建完原子替换）；
     - 否则（≤ 200 条常规编辑/增删）→ 逐路径检查规则栈 + `fs.promises.lstat`：
       - 不存在 → 从索引移除该路径（若曾是目录则移除该目录及其全部子孙路径）；
       - 存在且不被忽略 → 新增/更新条目；若是新目录，仅对该目录做一次局部 BFS 子树扫描并合入索引。
3. **内部写路径即时通知**：
   - `file:create`、`file:delete`、`file:rename`（`files/ipc.handlers.ts`）与 `asset:importFile`（`files/asset-ipc.ts`）写盘成功后，立即调用 `fileIndexManager.notifyMutated(workspaceId, mutatedRelPaths)`，跳过 OS watcher 延迟，新创建或导入的文件毫秒内可被搜到。

#### 4.2.4 生命周期、冷启动与故障降级

- **预热与清理接线**：
  - 应用启动（`electron/src/main/index.ts`）：在首工作空间激活处 fire-and-forget 预热 `fileIndexManager.activateWorkspace(firstWorkspace.id, firstWorkspace.directoryPath)`，绝不阻塞启动窗口展示；
  - 切换工作空间（`workspace:switch` 的 `onWorkspaceSwitched` 回调）：激活新工作空间索引并停用旧工作空间的 watcher（旧索引内存留在 LRU 槽内供切回秒用，超过 2 个淘汰）；
  - 删除工作空间（`workspace:delete`）：立即释放该工作空间索引与 watcher；
  - 应用退出（`quit-sequence.ts` 接入新步骤 `stop-file-index-worker`，单步超时 1000ms）：关闭全部 watcher 并终止子进程，超时强杀。**顺序要求（评审裁定 R3）**：`stop-file-index-worker` 必须排在 `closeFileIoForQuit()`（`will-quit` / 超预算兜底清理）之前，避免 worker 在途代理读 `.gitignore` 时撞上已关闭的 `FileIoService`。
- **冷启动体验（索引尚未建完时用户立即开搜）**：
  - 查询到达时若目标工作空间正处于首次构建中：最多等待 `COLD_WAIT_MS = 200` ms（中小仓 200ms 内即构建完成，零闪烁直接返回完整结果）；
  - 若 200ms 后仍在构建（超大型多仓）：立即基于当前已扫描出的条目快照执行搜索并返回 `{ hits, truncated: false, totalMatched, indexing: true }`，同时主进程在构建完成后向所有窗口广播 `file:indexReady`（`{ workspaceId }`），处于打开状态的搜索框收到事件后自动静默重查一次补全结果。
- **新请求覆盖旧请求**：
  - 渲染层保留 `seqRef` 丢弃迟到响应；worker 侧按 `(workspaceId, channelKey)` 记最新请求号，队列中已被覆盖的旧搜索请求直接跳过，避免无谓算力浪费。
- **空查询策略**：
  - `file:searchNames(wsId, '')`（点击上方「文件」按钮初始打开）：从索引中按 `depth ASC → isDirectory DESC → 自然序` 取前 `limit` 条（先呈现工作空间顶层各子仓目录与根文件，再按层展开），不再 DFS 塞满单个深目录的 200 个文件。
- **子进程异常熔断与兜底**：
  - 若后台子进程意外退出，宿主清空句柄并在下次请求时尝试重启；1 分钟内连续崩溃 3 次则熔断，本次运行期间降级到主进程直调重构后的 `WorkspaceFS.searchNames`（已升级为并发 BFS + 同样默认忽略与嵌套 `.gitignore` + 共享模糊打分 + 取消信号，去掉每层同步 `realpathSync`），保证搜索永不彻底不可用。

#### 4.2.5 `file:searchNames` 契约演进（向后兼容）

```ts
export interface FileSearchOptions {
  /** 返回条数上限，缺省 200（与既有契约一致） */
  limit?: number;
  /** 调用渠道标识（'mention' | 'fileTree'），用于 worker 侧同通道覆盖旧请求 */
  channel?: string;
  /** 显式目录范围限定（不含尾斜杠，点击「进入 →」后由调用方透传；评审裁定 R4） */
  dirPrefix?: string;
  /** 仅返回工作空间根目录一层且过滤忽略项（空 @ 菜单专用，冷启动不等待全盘索引；评审裁定 R2） */
  rootOnly?: boolean;
}

export interface SearchResponse {
  hits: SearchHit[];
  /** 索引触及 50 万上限或降级扫描超时，结果可能不完整 */
  truncated: boolean;
  /** 匹配总数（用于展示「还有 N 条匹配」；可选兼容既有测试 mock） */
  totalMatched?: number;
  /** 首次文件索引仍在后台构建中（可选；UI 据此展示提示并监听 file:indexReady 自动补刷） */
  indexing?: boolean;
}
```

- `file:searchNames(workspaceId: string, query: string, opts?: FileSearchOptions): Promise<SearchResponse>`：第 3 参可选，既有两参调用方零破坏。
- 新增推送订阅 `file:onIndexReady(cb: (e: { workspaceId: string }) => void): () => void`（`file:indexReady` 通道）。

---

### 4.3 任务直查库（`task:search` IPC）

#### 4.3.1 通道契约

- 主进程注册：`ipcMain.handle('task:search', ...)`（`electron/src/main/task/ipc.handlers.ts`）
- 入参 `TaskSearchOpts`：
  ```ts
  export interface TaskSearchOpts {
    workspaceId: string;
    query: string;
    statuses?: TaskStatus[];
    origins?: TaskOrigin[];
    archived?: 'exclude' | 'only' | 'all';
    limit?: number; // 缺省 50，上限 200
  }
  ```
- 返回 `TaskSearchResponse`：
  ```ts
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
  ```

#### 4.3.2 查询实现与性能

- 新增 `searchTasks` 函数（`electron/src/main/storage/tasks/repo.ts`）：
  - SQL 仅查轻量列：`SELECT id, title, description, status, created_at, group_id FROM tasks WHERE workspace_id = ? ... ORDER BY created_at DESC`（不 `SELECT *` 大 JSON 列、不执行 `deriveBlockedBy` 依赖表 JOIN、不设 500 行截断）；
  - 当 `query.trim() === ''` 时，直接按 `created_at DESC` 取前 `limit` 条并附 `totalMatched = rows.length`；
  - 当 `query.trim() !== ''` 时，使用共享 `scoreRecordMatch` 逐行打分：
    - `id`：权重 `3.0`，`fuzzy` 模式（输入 `T-12`、`12` 精准置顶）；
    - `title`：权重 `2.0`，`fuzzy` 模式（完整跳字与多词无序）；
    - `description`：权重 `1.0`，`substring` 模式（支持多词无序，防长描述跳字噪音）；
    - 平手按 `createdAt DESC` 排序；取前 `limit` 条并返回完整 `totalMatched`。
- **调用侧（`MentionInput.tsx`）**：
  - `#` 手动菜单与上方「任务」按钮统一调用 `ipc.task.search({ workspaceId, query: effQuery, statuses: ['draft', 'pending', 'assigned'], origins: boardOrigins(), archived: 'exclude', limit })`（手动 `limit = 10`，按钮 `limit = 100`）；
  - 非空输入防抖 `100ms`，空输入打开即查；配 `taskSearchSeqRef` 竞态守卫与 `taskLoading` 状态（加载期间显示「正在搜索任务…」，不再误报「暂无可引用任务 / 无匹配」）；
  - 当 `totalMatched > items.length` 时，菜单底部显示 `还有 ${totalMatched - items.length} 条匹配，继续输入可缩小范围`。

---

### 4.4 文件夹引用端到端设计（选择 1）

按 `momo-boundary-rules` 逐跳锁死协议与全链路消费者：

#### 4.4.1 编辑器与序列化

- `composer-segments.ts`：`PillKind` 扩展为 `'agent' | 'file' | 'folder' | 'task' | 'skill' | 'command' | 'image' | 'session'`；`PILL_KINDS` 同步追加 `'folder'`；`draftToSegments` 天然兼容。
- `RichComposer.tsx`：`folder` pill 渲染文件夹图标（内联 lucide `Folder` SVG，与 `IMAGE_PILL_ICON` 同机制）+ `@${pill.label}/` 文本，视觉沿用中性文件 pill 语义 token。
- `serializeSegments`：
  - `case 'folder'`：正文追加 `@${normalizedPath}/`（剥除多余尾斜杠后补单一 `/`），同时向 `folders` 数组去重推入 `{ path: normalizedPath }`；
  - `context` 对象在 `skills/files/folders/images/sessions` 任一非空时返回（空正文仅含文件夹 pill 允许发送）。

#### 4.4.2 跨进程与持久化契约

- `renderer/src/ipc/types.d.ts`：
  ```ts
  /** 输入框上下文项——workspace 文件夹路径引用（相对路径，'/' 分隔，无尾斜杠） */
  export interface FolderContextItem {
    path: string;
  }
  export interface MessageContext {
    skills: SkillContextItem[];
    files: FileContextItem[];
    /** 文件夹引用（可选：旧消息 / 无引用缺省 = 无；目录清单 + 工具聚焦指引） */
    folders?: FolderContextItem[];
    images?: ImageContextItem[];
    sessions?: SessionContextItem[];
  }
  ```
- `electron/src/main/im/session.ipc.handlers.ts`（`sanitizeMessageContext`）：
  - 校验可选 `folders` 数组：元素须为对象且 `path` 为非空字符串，归一化去除首尾空白与尾 `/`（过滤掉空串或 `.`）；单条消息上限 `MAX_CONTEXT_FOLDERS = 10`；非数组时剔除字段（不污染 `skills`/`files`）。
- `electron/src/main/im/session-service.ts`：空正文自动会话标题回退链补充 `input.context.folders?.[0]?.path.split('/').pop()`。
- `renderer/src/lib/message-context.ts`（`parseMessageContext`）与 `electron/src/main/agent/turn-reconstructor.ts`（`parseContextJson`）：
  - 两侧同步新增 `shapeValidFolders`（元素均 `{ path: 非空 string }`）；非数组/畸形元素降级为缺省，不连累合法的 `skills`/`files`；
  - `turn-reconstructor.ts` 同时补全 `shapeValidSessions`，确保断点续跑重放时文件夹与会话引用均不丢失。

#### 4.4.3 主进程上下文展开与 Prompt 注入

- `electron/src/main/agent/runtime-config.ts`：
  ```ts
  export interface ExpandedFolderItem {
    path: string;
    /** 相对该文件夹的条目清单（子目录带尾 '/'，浅层优先，最多 MAX_FOLDER_MANIFEST_ENTRIES 条） */
    entries: string[];
    /** 过滤忽略规则后的文件总数（预算截断时为已扫描数） */
    totalFiles: number;
    /** 过滤忽略规则后的子目录总数 */
    totalDirs: number;
    /** 清单是否因条目上限或扫描预算被截断 */
    truncated: boolean;
    /** 目录不存在 / 非目录 / 路径越界 → true */
    missing: boolean;
  }
  ```
  `ExpandedContext` 新增可选字段 `folders?: ExpandedFolderItem[]`；`router-service.ts` 的 `mergeExpandedContexts` 同步拼接 `folders`（及 `sessions`）。
- `electron/src/main/im/context-expander.ts`（`expandMessageContext` 新增第 5 步）：
  - 常量：`MAX_CONTEXT_FOLDERS = 10`、`MAX_FOLDER_MANIFEST_ENTRIES = 200`、`FOLDER_FALLBACK_TIME_BUDGET_MS = 500`、`FOLDER_FALLBACK_VISIT_CAP = 20_000`。
  - 逐项先经 `isSafeRelativePath` + `wsFs.assertInWorkspace(f.path)` + `fs.promises.stat(abs)` 核验存在且 `stat.isDirectory()`；任一失败降级为 `{ path: f.path, entries: [], totalFiles: 0, totalDirs: 0, truncated: false, missing: true }`（维持永不抛错契约）。
  - **优先快路径**：若 `workspaceId` 的文件索引已就绪，直接向 `fileIndexManager.listFolderManifest(workspaceId, normalizedPath, MAX_FOLDER_MANIFEST_ENTRIES)` 查询——从内存索引切出该目录前缀下的全部后代，统计 `totalFiles`/`totalDirs`，按 `depth ASC → isDirectory DESC → 自然序` 取前 200 条（子目录带尾 `/`），耗时 < 2ms。
  - **兜底路径**（索引未就绪 / 注入测试目录）：就地执行带同套忽略规则（固定黑名单 + 嵌套 `.gitignore` + 符号链接不进入）的有界 BFS 扫描（500ms / 20,000 条预算），取前 200 条。
- `electron/src/main/agent/turn-context.ts`（`renderUserContext`）：
  - 遍历 `context.folders ?? []`：
    - `missing === true`：
      ```xml
      <folder path="backend/erp-order">
      该文件夹不存在或不可访问。
      </folder>
      ```
    - 正常目录：
      ```xml
      <folder path="backend/erp-order" files="42" dirs="6">
      用户引用此文件夹作为分析范围。请使用 list_dir / glob / grep / read_file 工具聚焦该目录按需读取分析。
      目录结构清单（已排除 .gitignore 与构建产物，共展示 48/48 项）：
      - pom.xml
      - src/
      - src/main/java/OrderController.java
      </folder>
      ```
    - 空目录（`entries.length === 0 && !truncated`）：写明「该文件夹当前为空（或全部内容已被 .gitignore 忽略）」。
    - 截断目录（`truncated === true`）：附注「（仅展示前 200 项，更多文件请在该目录下调用 list_dir / glob 查看）」。

#### 4.4.4 消息气泡芯片与文件树定位

- `renderer/src/components/im/MessageBubble.tsx`：
  - 解析 `ctxFolders = ctx?.folders?.filter(isRenderableFolder) ?? []`，纳入 `hasContextChips`；
  - 渲染文件夹芯片按钮：`Folder` 图标（11px）+ `${lastSegment}/`，`title={f.path}` 与 `aria-label={f.path}` 保留完整相对路径；
  - 点击动作：若 `message.workspaceId === null` 或与当前激活 `workspaceId` 不一致（或目录在 `revealDir` 中加载失败），记入失败态置 disabled；否则切 `useUiStore.getState().setActiveView('files')` 并调用 `useFileStore.getState().revealDir(message.workspaceId, f.path)`。
- `renderer/src/stores/file.store.ts` 新增 `revealDir(workspaceId, dirPath)`：
  - 先对目标目录调用一次 `loadDir(workspaceId, dirPath)` 验证目录存在（失败抛错供芯片降级禁用）；
  - 将根 `'.'`、全部祖先目录及 `dirPath` 本身加入 `expandedDirs` 并持久化，逐级并行拉取未缓存的祖先目录条目，设置 `selectedDir = dirPath`、`selectedFile = null`。

---

### 4.5 全应用前端搜索面与交互细节

#### 4.5.1 `MentionInput.tsx`（`@`、`/`、`#` 与上方 5 按钮）

1. **空 `@` 菜单改为忽略过滤后的根目录条目（评审裁定 R2）**：
   - 不再调未经过滤的 `ipc.file.list('.')`（否则多仓大项目根目录下 `.idea/`、`target/`、`dist/`、`node_modules/`、`.momo-scratch/` 会占满前 8 格，且点进去/引用后被忽略规则剪成空目录）；
   - 改为调用 `ipc.file.searchNames(workspaceId, '', { limit: FILE_MENU_LIMIT, channel: 'mention', rootOnly: true })`：索引就绪时直接取内存 `depth === 0` 条目，冷启动未就绪时在主进程/worker 立即做单层 `readdir('.')` 并叠加固定黑名单 + 根 `.gitignore` 过滤（毫秒级返回、`indexing: false`，零闪烁、不等待全盘扫描），按「目录优先 → 文件 → 自然序」展示前 8 项；
   - 同步更新 `MentionInput.test.tsx` 中锁定旧「空 `@` 调 `file.list` 且排除目录」契约的用例。`FileTreeView` 目录树仍走 `ipc.file.list` 不变。
2. **目录行双动作交互与钻入状态（评审裁定 R1 / R4）**：
   ```text
     📁 backend/erp-order                 [进入 →]
     📄 backend/erp-order/OrderService.java
   ```
   - 点击目录行主体 / 按 `Enter` / `Tab`：**直接选中并插入文件夹 pill**（`selectFolder(f)`）；
   - 点击行尾「进入 →」按钮（`e.stopPropagation()`，阻止触发行点击，带 `aria-label="进入目录 backend/erp-order"` 与 `title="展开目录内容"`），或在目录行高亮且输入框/搜索框光标位于末尾时按 `ArrowRight`：**钻入目录**（`drillIntoDir(f.path)`）：
     - **按钮限定「文件」菜单 & `FileTree` 搜索框**：组件状态记录 `drilledDir = f.path` 并把搜索框文本设为 `${f.path}/`；后续用户继续输入（含空格多词，如 `backend/erp-order/采购 审批` 或含空格目录 `需求文档/ERP 二期/采购 审批`），只要搜索词仍以 `${drilledDir}/` 开头，发请求时拆成 `{ dirPrefix: drilledDir, query: remaining }`；一旦用户退格删掉 `${drilledDir}/`，`drilledDir` 自动清空回到全局搜索。
     - **手动 `@` 模式**：若目录路径**不含空白**，沿用就地替换为 `@${f.path}/`（保持菜单打开继续单 token 过滤）；若目录路径**包含空白**（如 `需求文档/ERP 二期`），为避免空白破坏行内 `@` 触发正则并意外关闭菜单，先清除光标前的 `@query` 局部文本，平滑切入限定文件浏览器（`mentionScope = 'file'`、`drilledDir = f.path`、`scopeQuery = '${f.path}/'`），选中文件/文件夹后再插回输入框。
   - 手工继续输入 `/` 同样自然触发目录过滤。
3. **修复会话按钮过滤 Bug**：
   - `MentionInput.tsx` 第 560 行 `filteredSessions` 将 `query` 改为 `effQuery`，并接入 `fuzzyFilter`（字段：`title`，平手保留 `sessions` 原序即 `lastMessageAt DESC`）。
4. **全组统一模糊打分、空白边界与截断提示（评审裁定 R1）**：
   - **手动行内触发（`@`、`/`、`#`）保持单 token 空白终结语义**：行内正则仍禁止空白，确保正常打字输入空格后自然退出菜单、不劫持 `Enter` 发送；在单 token 内全面支持跳字模糊与路径段缩写（如 `#订单开发`、`@be/ordsvc`、`/技能写`）。
   - **上方 5 个快捷按钮的菜单搜索框（`scope-search`）与全部独立搜索框**（文件树 / 会话列表 / 看板 / 归档 / 资源库 / 能力配置选择器）：全面支持**空格分隔的无序多词 + 跳字模糊**（如「开发 订单」、「ERP 审批」、「backend order」）。
   - Agent 组（`agentName`，仍受 `isMemberOnline` 约束）、技能组（`name` + `slug`，仍受 `installed && !pluginDisabled` 约束）、命令组（`name` + `description`）、会话组（`title`）、任务组（`task:search`）、文件/文件夹组（`file:searchNames`）全部输出 `{ items, totalMatched }`。
   - 截断提示条：当某组（或按钮限定菜单）`!truncated && totalMatched > displayedCount` 时，底部显示 `还有 ${totalMatched - displayedCount} 条匹配，继续输入可缩小范围`；文件组若 `indexing === true` 显示非阻塞 `正在建立文件索引…` 并在收到 `file:indexReady`（同 `workspaceId`）时自动静默重查；仅在 `truncated === true` 时显示警告色 `扫描已达上限，结果可能不完整——输入更具体的关键词`。
   - 统一菜单（手动 `@` 含三组）在任一组被截断时可于该组下方或底部简洁提示，避免视觉堆叠过满（具体排版在 P1 静态预览中定值确认）。

#### 4.5.2 其余前端搜索面全量接入 `fuzzy-match.ts`

| 组件 / 模块 | 原实现 | 改造后 |
|---|---|---|
| `renderer/src/components/files/FileTree.tsx` | `ipc.file.searchNames` + `sortSearchHits(results)` 二次字母重排 | 消费新 `SearchResponse`，**移除 `sortSearchHits`** 保留后端相关度排序；监听 `file:indexReady` 在 `indexing` 后自动重查；底部按 `truncated` / `totalMatched > results.length` 分别提示；点击目录仍为钻入 `${hit.path}/` |
| `renderer/src/components/im/RoomList.tsx` | `s.title.toLowerCase().includes(q)` | `fuzzyFilter`（`title`，`fuzzy` 模式；空输入保持原序，非空按相关度排序） |
| `renderer/src/lib/board.ts`（`filterBoardTasks`，供 `TaskBoardView` 与归档组视图） | `t.title/description.includes(needle)` | `scoreRecordMatch`（`id` `fuzzy` + `title` `fuzzy` + `description` `substring` 多词；保留看板列内 `sortColumn` 排序规则，仅做精准过滤） |
| `renderer/src/components/task-board/ArchivePanel.tsx` | 归档任务与循环链 `title/id.includes(q)` | `scoreRecordMatch`（`id`/`chainRoot` `fuzzy` + `title` `fuzzy`） |
| `renderer/src/components/resource-library/TypePageShell.tsx` | `name/description/slug/category.includes(q)` | `fuzzyFilter`（`name`/`slug`/`category` `fuzzy` + `description` `substring` 多词；非空按相关度排） |
| `renderer/src/components/resource-library/FetchDialog.tsx` | `name/description/slug.includes(q)` | `fuzzyFilter`（`name`/`slug` `fuzzy` + `description` `substring`） |
| `renderer/src/components/agent/capability-panel-model.ts` | `fields.some(f => f.includes(needle))` | `scoreRecordMatch`（名称/展示名/标识 `fuzzy` + 描述 `substring`） |
| `renderer/src/components/resource-library/SkillCategoryField.tsx` | `c.includes(query)` | `fuzzyFilter`（候选分类名 `fuzzy`） |

---

## 5. 错误处理与边界条件

| 场景 | 预期行为 |
|---|---|
| 后台文件索引 worker 首次冷启动未完成（大仓 > 200ms） | 返回已扫条目 + `indexing: true`，不卡主进程；完成后发 `file:indexReady`，打开中的搜索框自动重查补齐 |
| 后台文件索引 worker 意外崩溃 | 清空句柄下次懒重启；1 分钟内连崩 3 次触发熔断，降级到无阻塞 `WorkspaceFS.searchNames` 并发 BFS |
| `.gitignore` 语法异常 / 超大（>256KB） / eSafeNet 密文 / 无权限 | 单文件跳过并记 warn/debug，不影响其余子仓 `.gitignore` 与内置黑名单生效 |
| 遍历遇到权限受限目录或坏符号链接 | 单目录跳过，不中断其余目录；符号链接目录绝不递归进入 |
| Linux `fs.watch` 触达 `inotify` 上限 | 优雅降级为「内部写操作即时通知 + 30s 惰性双缓冲重扫」，不抛错不崩进程 |
| `git checkout` / 大量文件变动瞬间爆发上千 watch 事件 | 300ms 防抖合并，>200 路径变更自动切双缓冲全量重建，重建期间旧索引继续零延迟响应 |
| 引用的文件夹在发送前已被删除 / 已被改成文件 / 越界 | `expandMessageContext` 降级 `missing: true`，渲染 `<folder>` 不可访问提示，不阻塞消息发送 |
| 历史消息 `context_json` 无 `folders` 或 `folders` 损坏 | `parseMessageContext` / `parseContextJson` 忽略非法字段，保留 `skills`/`files`/`images`/`sessions`，气泡与重放不崩 |
| 跨工作空间消息气泡点击文件夹芯片 | 拒绝跳转当前工作空间的文件树，按钮降级禁用，不污染当前树状态 |
| `task:search` IPC 失败 | 菜单显示轻量错误或静默空态（遵循既有不阻塞输入原则），不崩编辑器 |

---

## 6. 性能目标与验收基线

以下指标作为自动化性能基准测试与真机验收目标：

1. **模糊匹配引擎吞吐**：100,000 条模拟多仓 ERP 文件路径上执行典型跳词/路径段模糊查询（如 `be/ordsvc`、`采购审批`、`order ctrl`），单次查询 P95 **< 30ms**。
2. **超大工作空间建索引不阻塞主进程**：模拟含 3 个子仓、各自带 `.gitignore` 且内含巨型忽略目录（如 `node_modules` / `target` / `logs`）的目录树，索引构建全部在后台子进程完成，主进程事件循环同步阻塞 **0ms**；排在最后的子仓目标文件/文件夹 100% 命中，不触发 `truncated`。
3. **任务直查库**：SQLite 写入 1,500 条任务时，`task:search` 跳词搜索第 1,200 条老任务（超出旧 500 条窗口）耗时 **< 20ms** 且精准命中排在首位。
4. **打包门禁**：`file-index-worker.js` 纳入打包依赖图检查，零 `electron` 运行期依赖。

---

## 7. 验收场景清单（含存量与 builtin 锚点）

- **P1 静态预览验收（落码前门禁）**：`.omo/previews/2026-12-13-search-folder-ref.html` 明暗双主题确认目录行「进入 →」、文件夹 pill、气泡文件夹芯片、索引中/还有 N 条提示行，抽取定值清单并事后逐项核对。
- **多仓文件索引与嵌套 `.gitignore`**：三子仓工作空间（前端含 `dist/` + `.gitignore`，后端含 `target/` + `logs/` + `.gitignore`，需求仓在末位含中文路径文档），验证冷启后输入跳词/路径段能毫秒级命中需求仓文件与文件夹，且忽略产物不出现、不报扫描上限。
- **文件增量监听与写联动**：工作空间内新建、重命名、删除文件/目录，以及外部终端改动文件后，重新输入 `@` 能即时反映变更。
- **文件夹引用全链路**：
  - 空 `@` 弹出根目录文件夹；搜索命中的文件夹行点击/回车插入文件夹 pill，点「进入 →」或 `→` 键展开子项；
  - 发送带文件夹 pill（含空正文仅带文件夹 pill）的消息 → Agent 收到的 `<user-context>` 含 `<folder path="..." files="..." dirs="...">` 清单与工具指引 → Agent 能直接聚焦该目录分析；
  - 气泡展示文件夹芯片，点击切换到文件视图并展开定位到该目录。
- **全类型模糊跳词与会话 bug 修复**：
  - 手动 `#` 输入跳词（如「订单开发」命中「采购订单列表页开发」）、点上方「任务」按钮输入无序多词（「开发 订单」）、描述词、历史第 500 条之外的任务均能搜到并按相关度置顶，超限时展示「还有 N 条匹配」；
  - 手动 `@` 钻入含空格文件夹时自动平滑切入限定文件浏览器，不意外关闭菜单；钻入目录后继续输入多词（如 `backend/erp-order/采购 审批`）正常在目录内过滤；
  - 点上方「会话」按钮输入跳词与多词正常过滤会话列表；
  - `/` 跳词搜索 **builtin 只读技能**与自定义技能均正常命中；
  - 资源库四页签、看板、归档、能力配置选择器均支持跳词与多词搜索。
- **存量兼容与边界回归**：
  - 历史无 `folders` 字段的 `messages.context_json` 消息正常渲染与断点重放；
  - 只读会话输入区禁用不变；跨工作空间消息点文件夹芯片安全禁用；
  - 模拟 eSafeNet 密文 `.gitignore`：`direct` 模式下跳过不阻塞索引、`proxy` 模式下走 `file-io-bridge` 解密生效；模拟退出应用验证 worker 在 `closeFileIoForQuit()` 之前干净退出无残留孤儿。

---

## 8. 留给实施者的边界（What's Left to the Builder）

以下实现细节不在设计文档中过度钉死，交由实施计划与实现者结合代码实况自主决定：

- `fuzzy-match.ts` 内各档位（精确/前缀/词边界/连续/跳字/跳跃惩罚）的具体分值常数，只要满足 §4.1.4 的序关系不变量与 §6 性能目标即可；
- `file-index-worker.ts` 与 `file-index-manager.ts` 之间进程间消息的精确字段命名与错误编码细节；
- `file-index-worker` 内部有界 Top-K 选优或排序的具体数据结构选择；
- 各类单测、镜像同步锁、fork 集成测试与性能基准测试的夹具拆分组织方式；
- 核实 `electron/src/main/im/export-rich*` 若涉及 `context_json` 导出，顺带决定是否补充文件夹引用的文本呈现（不阻塞核心路径）。

---

## 附录 A：独立构建评审裁定（设计者收口，2026-12-13）

独立构建评审提出 4 项与既有代码接缝相关的边界问题，均属工程可自决项，已就地并入正文并列出供审批核对：

| 编号 | 评审问题 | 裁定（我的选择） | 理由 |
|---|---|---|---|
| **R1** | 手动行内 `@`/`/`/`#` 是否支持空格多词？含空格目录在手动 `@` 下钻入怎么办？ | 手动行内保持空白结束触发（单 token 内完整跳字模糊）；空格无序多词落在 5 个快捷按钮搜索框与全部独立搜索框。手动 `@` 钻入**含空格目录**时自动清掉 `@query` 并平滑切入「文件」按钮限定浏览器。 | 保留空格退出触发才不会劫持正文打字与 Enter 发送；平滑切入限定浏览器避免了含空格目录（如中文 ERP 需求目录）点「进入」瞬间关菜单的挫败体验。 |
| **R2** | 空 `@` 继续调未过滤 `file.list('.')` 会列出 `node_modules`/`target` 占满 8 格且钻入/引用后为空。 | 空 `@` 改走 `file:searchNames(wsId, '', { limit: 8, channel: 'mention', rootOnly: true })`：索引就绪读内存 `depth === 0`，冷启做单层 `readdir('.')` + 同套忽略过滤（毫秒返回、无闪烁）。`FileTreeView` 仍用 `file.list` 不变。 | 空 `@`、搜索、钻入、文件夹展开四处口径完全一致，不被构建产物目录挤占 8 个槽位，且零冷启动卡顿。 |
| **R3** | 企业亿赛通（eSafeNet）`proxy` 模式下 worker 读 `.gitignore` 是直读跳过还是走既有 `file-io-bridge`？ | **直读优先、密文走桥兜底**：先直读并做 `looksEncrypted` 自检（99.9% 明文场景零 IPC 跳）；仅命中密文且处于 `proxy` 模式时经既有 `file-io-bridge` / `handleFileIoRequestMsg` 走白名单 `node.exe` 解密读取；`quit-sequence` 保证先停文件索引 worker 再 `closeFileIoForQuit()`。 | 复用既有桥几乎零额外协议成本，在常态环境零开销、在密文环境不丢子仓 `.gitignore` 规则。 |
| **R4** | `existingDir/suffix` 隐式硬限定会在有根 `docs/` 时隐藏 `backend/docs/`，且与多词/含空格目录冲突。 | `fuzzy-match.ts` 保持无状态；仅当调用方显式传 `dirPrefix`（点击「进入 →」后维护 `drilledDir` 状态）或原始查询以 `/` 结尾时做目录范围硬限定；手敲 `docs/order` 全仓参与打分、精确前缀自然排第一但不隐藏子仓同名目录。 | 同时保住多仓跨仓召回、含空格目录钻入、以及钻入后继续空格多词过滤三个场景。 |
