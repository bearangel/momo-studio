# db-pro 脚本文件执行通道设计（工作空间内路径）

| 项目 | 内容 |
|---|---|
| 状态 | 已批准（2026-12-10） |
| 日期 | 2026-12-10 |
| 上游需求 | 大型 ERP 的几 MB 级种子 / 迁移脚本无法经 agent 上下文传入；希望按路径执行 |
| 实施仓库 | `momo-plugin`（db-pro 插件）；`momo-studio` 仅设计文档、消费面矩阵与一条宿主审批卡回归测试 |
| 范围 | 仅当前工作空间内脚本文件；内联 `script` 通道行为不变 |

---

## 1. 背景与问题

db-pro 的 `script_execute` 只接受 `script` 正文：

- 宿主 agent 必须先读到脚本全文才能调用，几 MB 的 SQL 会直接撑爆上下文；
- `service/script-state.js` 另有 2MB 硬上限，几 MB 的脚本即使不看上下文也会被拒；
- 审批门把脚本全文写进 `human_requests.payload_json`（`script-state.js` 的 gate payload），而面板列表、广播与跨节点桥都按整行 `SELECT *` 携带 payload——几 MB 会同时撑大数据库行、IPC 与 hub 桥。

本设计增加一个「工作空间内脚本文件路径」入口，让 agent 只传路径；文件读取、分析与执行全部留在插件内。

## 2. 目标 / 非目标 / 反目标

**目标**

- `script_execute` 支持 `script_path`（与 `script` 二选一），路径按当前工作空间解析与校验。
- 脚本正文不经过 agent 上下文，也不写进 `human_requests.payload_json`。
- 审批卡仍可读：文件名、大小、sha256 短码、语句分类计数、目标表与头部预览。
- 「批准的字节 = 执行的字节」：批准后重读文件并校验 sha256，变化或缺失则拒绝执行。

**非目标**

- 工作空间之外的目录 / 任意绝对路径（后续可另做「脚本目录授权」）。
- 文件上传 UI、脚本管理页、脚本版本库。
- 放宽语句数上限（仍 10000 条）。
- 修改宿主的审批卡渲染、IPC 或 hub 协议。

**反目标**

- 把几 MB 全文写回 `human_requests.payload_json` 或经 IPC / hub 传递。
- 允许路径逃逸工作空间，或让 db-pro 变成 agent 的任意文件读取通道。
- 批准 A 文件、执行时静默执行变化后的 B 文件。
- dryrun 把上万条语句 / 预检项全量打印进上下文。

## 3. 关键决策

| # | 决策 | 理由 |
|---|---|---|
| D1 | 工作空间路径的唯一主门在工具层 `toolCtx.wsFs.assertInWorkspace()` | 与 `read_file` 同一沙箱：越界、symlink 逃逸、`.git` 保护全部复用，宿主零改动 |
| D2 | service 只收绝对路径 + `workspaceDir`，读取 / 分析 / 哈希都在 service 内完成 | 大正文不经过运行时子进程的 IPC；工具保持薄壳 |
| D3 | service 侧再做一次 realpath 包含校验 | 工具层之外的第二次防线；插件面板直接调 service 时同样受约束 |
| D4 | 审批 payload 只存 `scriptPath` / `workspaceDir` / `scriptFilePath` / `scriptHash` / `scriptSize` + 现有摘要与头部预览 | 面板列表、广播、hub 桥保持小载荷 |
| D5 | 执行时重读文件并校验 sha256 + 大小；不一致 → 新状态 `file_changed`，不执行 | 保证审批所见的字节就是执行的字节 |
| D6 | 文件上限 32MB；内联上限仍 2MB；语句数上限仍 10000 | 覆盖「几个 MB」的 ERP 脚本，同时保留现有规模护栏 |
| D7 | dryrun 渲染最多 200 条语句 / 200 条预检项、输出总字符上限 32KB；service 的 dryrun 语句投影去掉 `text` | 防止大脚本的 dryrun 再次撑爆上下文；也不让完整正文在 tool→service 桥上往返。投影与输出上限对 inline 与 path 同时生效 |
| D8 | 内联通道（非 dryrun）零行为变化（2MB、payload 全文、执行路径照旧）；dryrun 的语句投影例外（D7） | 回归面最小；存量审批中的请求不受影响 |
| D9 | 宿主零代码改动 | `parseDbGate` 只读 `db.connection/sql/opClass`；`isDbGatePayload` 只认 `db` 键；路径 payload 两者都满足 |

## 4. 工具面（`plugins/db-pro/tools/index.js`）

`script_execute` 入参：

```js
{
  connection: string,              // 必填
  script?: string,                 // 与 script_path 二选一；≤2MB
  script_path?: string,            // 与 script 二选一；当前工作空间内路径；≤32MB
  on_error?: 'abort' | 'continue',
  dryrun?: boolean,
}
// required: ['connection']
```

执行层：

1. `script_path` → `scriptPath` 改名；若为非空字符串：
   - `toolCtx.wsFs.assertInWorkspace(scriptPath)` 解析为工作空间内绝对路径（越界直接抛）；
   - 注入 `workspaceDir = toolCtx.workspaceDir`；
   - 删除原 `script_path` 键。
2. `script` 与 `script_path` 的二选一校验在 service 做（工具保持薄壳，错误文案单源）。
3. 工具不读文件、不回传正文。

渲染层：

- 提交成功：`脚本执行请求已创建（requestId: …，N 条语句 · 文件 <scriptFilePath>），等待用户批准。…`
- dryrun 头部追加 `· 文件 <scriptFilePath>`；语句明细与预检项各截断到 200 条，附「共 N 条，仅列出前 200 条」。
- `script_status` 新增 `file_changed`：`脚本未执行：<note>`。
- `script_history` 有 `scriptFilePath` 时在行内显示。

## 5. service 面（`plugins/db-pro/service/script-state.js`）

### 5.1 提交

```js
const hasInline = typeof p.script === 'string';
const hasPath = typeof p.scriptPath === 'string' && p.scriptPath !== '';
// 两者同时或同时缺失 → 人话错误
// path 模式：readScriptFile({ scriptPath, workspaceDir })
```

`readScriptFile`：

1. `workspaceDir` 必须是非空字符串；`scriptPath` 必须是绝对路径（工具层应已解析）。
2. `fs.realpathSync(workspaceDir)` 与 `fs.realpathSync(scriptPath)`；用 `path.relative(wsReal, fileReal)` 判定包含（拒绝 `..` / 跨盘 / 空 rel）。
3. `statSync(fileReal).isFile()` 且 `size <= MAX_SCRIPT_FILE_BYTES`（32MB）；读入 Buffer 后复核长度（防 stat→read 之间增长）。
4. 返回 `{ script, fileReal, relPath, size, hash }`；`hash` = 原始字节的 SHA-256 hex。
5. 错误文案：不存在 / 不是文件 / 越界 / 超过 32MB / 工作空间目录不存在。

analyze、权限检查、`dryrun` 预检全部复用现有 `analyze` / `precheck` / 权限位逻辑。`dryrun` 返回给工具层的语句清单只保留 `{idx, line, keyword, cls, tables}`——`script-splitter` 的 `text`（完整语句正文）不出 service，避免几 MB 正文在 tool→service 桥上往返。

### 5.2 审批卡与 payload

path 模式：

- 标题：`脚本执行：<basename> · <connection> · <N> 语句`
- prompt 增加一行：`脚本文件：<relPath>（<size 人类可读> · sha256 <前 12 位>）`
- `db.sql`（宿主审批卡实际展示的「命令块」）以两行注释开头，再接正文前 18 行（合计 ≤20 行），并有 **4096 字符总上限**（单行几 MB 的 dump 文件不整段进 payload / hub；截断时附「预览已截断」）。

  ```
  -- 脚本文件：scripts/a.sql（3.2 MB · sha256 1a2b3c4d5e6f）
  -- 语句：42 · DDL×3 · DML×18 · proc×2
  <正文前 18 行>
  ```

  宿主 `ToolGateBody` 对 db 载荷只展示 `db.opClass · db.connection` 与 `db.sql`，不展示 `prompt` 或 `title`（展开态）；元数据必须放进 `db.sql` 才能被人看到，且保持宿主零改动。`--` 注释对四种方言都合法。
- payload：

```json
{ "db": {
  "kind": "script", "connection": "…", "sql": "<元数据注释 + 头部预览>", "opClass": "script",
  "scriptPath": "/abs/workspace/scripts/x.sql",
  "workspaceDir": "/abs/workspace",
  "scriptFilePath": "scripts/x.sql",
  "scriptHash": "<sha256 hex>",
  "scriptSize": 123456,
  "onError": "abort", "summary": { }, "scriptNo": "…"
} }
```

inline 模式 payload 保持原样（含 `script` 全文）。

提交返回在 path 模式追加 `scriptFilePath`（inline 不新增字段，保持现有精确断言）。

### 5.3 批准后执行

1. `status` 先查历史：`prior.status === 'stale'` → 直接返回 `{ status: 'file_changed', note }`（重复轮询不重复落账）。
2. 解析 payload：
   - `db.scriptPath` 存在 → path 模式；缺 `workspaceDir` / `scriptHash` / `scriptSize` → `invalid_payload`；
   - 否则 `db.script` 存在 → inline 模式（行为不变）。
3. path 模式：重读文件 → 路径复核 + `size` / `hash` 与 payload 一致 → 把正文以临时 `script` 字段交给 `run(payload)`。
4. 重读失败、hash 或大小不一致 → 追加历史 `status: 'stale'`（仅一次），返回 `{ status: 'file_changed', note: '脚本文件在批准后已变化（sha256 不一致），本次未执行——请核对文件后重新发起' }`；不得回退到提交时的内容。
5. 文件被删除 / 不可读同样落 `file_changed`，不执行。

### 5.4 历史

`script-history.jsonl` 的提交 / 执行条目在有文件时附 `scriptFilePath`（工作空间相对路径）；`history()` 回吐该字段。stale 条目不存结果正文。

## 6. 错误与状态

| 场景 | 返回 / 行为 |
|---|---|
| `script` 与 `script_path` 同时给或都不给 | 提交报错：`script 与 script_path 必须二选一…` |
| 路径越界 / 非绝对路径 / 不存在 | 提交报错，零写入、不建审批卡 |
| 文件 >32MB | 提交报错：`脚本文件超过 32MB 上限——请拆分后分批执行` |
| 审批前文件被改 / 删 | 执行前拦截 → `file_changed`，历史 `stale`，不触库 |
| 内联脚本超 2MB | 行为不变：`脚本超过 2MB 上限…` |
| dryrun 大脚本 | 只回 200 条明细 + 总数 + 分类计数 |

## 7. 安全与边界

- **主门**：工具层 `wsFs.assertInWorkspace`——与 `read_file` 同门禁，agent 不因 db-pro 获得工作空间外读取面。
- **未声明参数注入**：宿主不校验 `inputSchema` 的 `additionalProperties`，模型可直接伪造 service 契约同名键 `scriptPath` / `workspaceDir`。工具层必须**无条件剔除**这两个键，路径模式只由受信任的 `script_path` 分支从 `toolCtx` 重新注入；否则 `workspaceDir: '/'` 会让 service 的包含校验形同虚设。
- **次门**：service realpath 包含校验，防插件内部调用方的路径穿越。
- **防 TOCTOU**：sha256 锁；批准后任何变化都不执行。
- **预览上限**：审批卡预览 4096 字符；dryrun 语句 / 预检各 200 条且总输出 32KB——单行几 MB 的 dump 不会整段进 payload / IPC / hub。
- **错误回显面**：数据库错误可能带 SQL 片段，但文件内容被限制在工作空间内，与 agent 既有读权限等价，不扩大攻击面。
- **hub**：payload 变小；远端审批只看到头部预览与文件元数据，执行节点的文件路径只在执行节点有意义（已知限制）。

## 8. 测试矩阵

| 层 | 用例 |
|---|---|
| `tests/db-pro/script-state.test.mjs` | 路径提交：payload 无全文、含 hash/size/relPath；越界 / 相对路径 / symlink 逃逸 / 不存在 / 非文件 / 超 32MB 拒绝；二选一校验；单行超长脚本的预览上限；内联回归 |
| 同上 | 执行：hash 一致 → `run` 收到文件正文；文件修改 / 删除 → `file_changed`、`run` 不调用、stale 只落一次 |
| `tests/db-pro/tools.test.mjs` | schema（`script_path`、required 仅 `connection`）；`scriptPath`/`workspaceDir` 透传；越界由 wsFs 拒绝；伪造成同名参数被剔除；dryrun 200 条截断 + 总字符上限；`file_changed` 文案 |
| `renderer/src/components/im/HumanRequestPanel.test.tsx`（宿主回归） | path payload（无 `script`）仍渲染 db 审批卡 |
| 全量 | `momo-plugin` 的 db-pro 单测全绿；宿主 renderer 该测试文件全绿 |

## 9. 已知限制

- 脚本文件必须在批准与执行期间保持内容不变；文件改动后需重新发起（有意为之）。
- 只能执行当前工作空间内的文件；工作空间外目录需另立「脚本目录授权」。
- 语句数仍上限 10000；超出需拆分或另做「结果收缩 + 上限放宽」。
- 32MB 为硬常量，暂不做配置项。
- 远端节点审批时，文件路径只在执行节点本地有意义。

## 10. 实施落点

`momo-plugin`：

- `plugins/db-pro/tools/index.js`：schema、`script_path` 解析、渲染与 dryrun 截断。
- `plugins/db-pro/service/script-state.js`：路径读取 / 哈希 / 审批 payload / 执行校验 / 新状态 / 历史字段。
- `plugins/db-pro/README.md`、`plugins/db-pro/skills/db-usage/SKILL.md`：使用说明。
- `plugins/db-pro/momo-plugin.json`、`plugins/db-pro/package.json`：版本 0.3.0 → 0.4.0（两处同步，沿用既有发版约定）。
- `tests/db-pro/tools.test.mjs`、`tests/db-pro/script-state.test.mjs`。

`momo-studio`：

- 本设计、实施计划、消费面矩阵。
- `renderer/src/components/im/HumanRequestPanel.test.tsx`：一条宿主审批卡兼容回归（仅测试，运行时零改动）。
