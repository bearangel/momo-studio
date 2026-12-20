# 工作空间删除与解散会话的数据收尾 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让有分组 / 记忆的工作空间能删除，并在删除工作空间、解散会话之后不留任何归属数据（库内、进程内、库外），同时清扫历史孤儿。

**Architecture:** 三段编排（先停 → 再删 → 后收尾）住 `workspace/delete-workspace.ts`；全部删行 SQL 与清扫谓词集中在新模块 `storage/workspace-teardown.ts`（工作空间 / 会话成批删行的唯一写者），配一条 `PRAGMA` 审计锁把全库归属键与拆除清单钉死；流中继与会话缓冲加常驻防护防「已删消息的事件堵死全局落盘」。零迁移、不改 IPC 通道与事件名。

**Tech Stack:** Electron 主进程（CommonJS、better-sqlite3、`foreign_keys = ON`）、Vitest（electron 套件经 `node scripts/test.mjs` 跑在 Electron 二进制 node 模式）、React + zustand（渲染层）。

**Spec:** `docs/specs/2026-12-19-workspace-delete-teardown-design.md`（附录 A 负责人裁定、附录 B 审稿后修订）

## 执行前准备（非任务）

- 按 `using-git-worktrees` 建 worktree，分支 `fix/workspace-delete-teardown`；把设计稿与本计划拷进 worktree。
- 新 worktree 三件事（AGENTS.md「常见陷阱」）：`npx pnpm@9.0.0 install` → `cd electron && npx electron-rebuild -f -o better-sqlite3,keytar`（canvas 重建失败无害）→ `cd electron && npx pnpm@9.0.0 build`。
- 基线：`cd electron && node scripts/test.mjs tests/workspace/crud.test.ts tests/im/session-ops.test.ts tests/storage/event-buffer-failure.test.ts tests/agent/stream-relay.test.ts` 应全绿。

## Global Constraints

- 设计稿 §2 的非目标与反目标逐条生效：不加迁移、不关外键、不删磁盘目录、不动 `workspace_mirror_registry`、不把拦截扩展到 `insertMessage`。
- 删除顺序硬约束（设计 §5.3）：记忆索引行先于记忆主表行；压缩事件先于消息；会话先于会话分组；任务（随工作空间行级联）先于任务分组；`purgeSessionRows` 先于删会话行。
- 运行时停不住 → 中止删除，不打墓碑、不进后收尾；删除事务失败 → 不丢弃缓冲事件、不进后收尾、不动保留的服务。
- 堤坝两类常驻防护缺一不可：流中继入口的墓碑（丢弃）+ 缓冲区落盘遇外键失败时剪掉已删消息的事件。
- 不新增 IPC 通道、不改名、不改事件名（`workspaceClosed` / `sessionEnded` 照发）。
- TypeScript strict：禁 `any`、`@ts-ignore`、`as any`。注释、文档、commit 说明用中文；标识符英文。
- 版本号不动。Conventional Commits（`fix:` / `feat:` / `test:` / `docs:`）。
- electron 测试一律 `cd electron && node scripts/test.mjs <文件>`；测试放 `electron/tests/` 对应子目录。渲染层测试贴源同目录。
- 渲染层只用语义 token；文案照设计 §5.7 逐字。
- 真实库不碰：测试的用户数据目录经 `AP_USER_DATA_DIR` 或 setup 隔离；钥匙串相关测试先装假实现（`setKeychainImpl` 或 `vi.mock`）。

## Review Focus

1. **删除请求指向不存在 / 已被并发删除的工作空间**——应幂等成功：不抛错、不调任何停止入口、后收尾全部 no-op。（Task 8）
2. **存量消息行 `workspace_id` 为 NULL**——仍必须按 `session_id` 删掉，不能因为按工作空间删而漏行。（Task 2）
3. **清扫时 FTS 影子表不可读**（打包运行时或异常库）——跳过记忆索引部分并 warn，其余表照常清扫、不抛错。（Task 10）
4. **解散会话时 RouterService 尚未启动**（无在途流）——`getRouterService()` 为 null，照常删除、不报错。（Task 9）
5. **审计锁遇到将来新增的、带 `workspace_id` 却无级联的表**——必须变红，报错文案同时给出「加级联外键」「登记进拆除模块并补拆除语句」两条出路。（Task 3）

---

### Task 1: 记忆仓库——按工作空间 / 按会话删记忆

**Files:**
- Modify: `electron/src/main/storage/memories/repo.ts`（文件末尾新增两个导出）
- Test: `electron/tests/storage/memories/repo.test.ts`

**Interfaces:**
- Produces:
  - `deleteMemoriesByWorkspace(workspaceId: string): number`
  - `deleteMemoriesBySessions(sessionIds: readonly string[]): number`
  - 两者都**不开事务**（由调用方放进事务），返回删掉的主表行数；顺序恒为「先删 `memories_fts` 索引行、后删 `memories` 主表行」。

- [ ] **Step 1: 写失败测试**（追加到 `describe('memories repo')` 内）

```ts
it('deleteMemoriesByWorkspace：工作空间级 + 会话级记忆连同索引一起删，全局记忆不动（按词断言）', () => {
  insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'knowledge', content: '空间知识 zzzqa', source: 'agent' });
  insertMemory({ scope: 'session', workspaceId: 'ws1', sessionId: 's1', kind: 'summary', content: '会话摘要 zzzqb', source: 'auto' });
  insertMemory({ scope: 'global', kind: 'rule', content: '全局规则 zzzqc', source: 'user' });
  const db = getDb();
  expect(deleteMemoriesByWorkspace('ws1')).toBe(2);
  expect(db.prepare("SELECT COUNT(*) n FROM memories WHERE workspace_id = 'ws1'").get()).toEqual({ n: 0 });
  expect(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zzzqa'").all()).toEqual([]);
  expect(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zzzqb'").all()).toEqual([]);
  expect(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zzzqc'").all()).toHaveLength(1);
  // 索引与主表零漂移（影子表对照——缺主表行的索引项用行查询看不见）
  expect(db.prepare('SELECT COUNT(*) n FROM memories_fts_docsize WHERE rowid NOT IN (SELECT rowid FROM memories)').get()).toEqual({ n: 0 });
});

it('deleteMemoriesBySessions：只删指定会话的记忆与索引行', () => {
  insertMemory({ scope: 'session', workspaceId: 'ws1', sessionId: 's1', kind: 'summary', content: '甲 zzzqd', source: 'auto' });
  insertMemory({ scope: 'workspace', workspaceId: 'ws1', kind: 'rule', content: '乙 zzzqe', source: 'user' });
  expect(deleteMemoriesBySessions(['s1'])).toBe(1);
  expect(getDb().prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zzzqd'").all()).toEqual([]);
  expect(getDb().prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zzzqe'").all()).toHaveLength(1);
  expect(deleteMemoriesBySessions([])).toBe(0);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/storage/memories/repo.test.ts`
Expected: FAIL——`deleteMemoriesByWorkspace is not a function`（同时把两个新名字加进文件顶部的 import）。

- [ ] **Step 3: 实现两个导出**（`storage/memories/repo.ts`）

`deleteMemoriesByWorkspace`：`DELETE FROM memories_fts WHERE rowid IN (SELECT rowid FROM memories WHERE workspace_id = ?)` → `DELETE FROM memories WHERE workspace_id = ?`，返回第二条的 `changes`。
`deleteMemoriesBySessions`：空数组直接返回 0；会话 id 按 500 一批拼 `IN (?, …)`（同 `events-repo.ts` 的 `IN_CHUNK` 先例），两条语句同款顺序。头注释写明：不开事务、调用方放进事务；顺序理由（主表行没了索引里的词删不掉）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/storage/memories/repo.test.ts`
Expected: PASS（含既有用例）。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/storage/memories/repo.ts electron/tests/storage/memories/repo.test.ts
git commit -m "feat(memory): 记忆仓库提供按工作空间 / 按会话删记忆（先索引行后主表行）"
```

---

### Task 2: 拆除模块与工作空间可删除（修外键报错）

**Files:**
- Create: `electron/src/main/storage/workspace-teardown.ts`
- Modify: `electron/src/main/workspace/crud.ts:134-147`（`deleteWorkspace`）
- Test: `electron/tests/workspace/crud.test.ts`、`electron/tests/storage/workspace-teardown.test.ts`（新）

**Interfaces:**
- Consumes: Task 1 的 `deleteMemoriesByWorkspace` / `deleteMemoriesBySessions`。
- Produces（`storage/workspace-teardown.ts`）:
  - `type OwnerKind = 'workspace' | 'session' | 'task' | 'message'`
  - `interface OwnedTable { table: string; ownerColumns: ReadonlyArray<{ column: string; owner: OwnerKind }>; attribution?: ReadonlyArray<{ column: string; reason: string }>; extraOrphan?: ReadonlyArray<{ column: string; owner: 'task' }> }`
  - `const OWNED_ROWS: readonly OwnedTable[]`——13 张表（设计 §3.1 表格逐行）；`messages` 的 `ownerColumns` 是 `session_id` + `workspace_id` 两项；`task_dependencies` 是 `task_id` + `depends_on_task_id`；`journal_entries` / `tool_calls` 的 `task_id`（及 `journal_entries.session_id`）进 `attribution`，理由「归属标注：变更账 / 调用审计归工作空间，单删任务、解散会话后保留」；`task_scan_baseline` / `task_scan_baseline_path` 的 `task_id` 进 `extraOrphan`；`memories` 的 `session_id` 进 `attribution`（随会话级联，索引由本模块先清）
  - `const DERIVED_INDEXES: ReadonlyArray<{ table: string; contentTable: string }>` = `[{ table: 'memories_fts', contentTable: 'memories' }]`
  - `teardownWorkspaceRows(workspaceId: string): Readonly<Record<string, number>>`——单事务，返回「表名 → 删除行数」
  - `purgeSessionRows(sessionIds: readonly string[]): void`——会话族，不开事务
  - `listWorkspaceMessageIds(workspaceId: string): string[]`、`listSessionMessageIds(sessionIds: readonly string[]): string[]`

- [ ] **Step 1: 写失败测试**——`tests/workspace/crud.test.ts` 追加三条（经生产 `createWorkspace` + `insertSession` / `insertSessionGroup` / `insertMemory` 建数据）

```ts
it('deleteWorkspace：建过会话分组的工作空间可删（回归锁：FOREIGN KEY constraint failed）', async () => {
  const ws = await createWorkspace({ name: '有分组', directoryPath: path.join(tmpRoot, 'g') }, '@o');
  const s = insertSession({ workspaceId: ws.id, title: 'a' });
  const g = insertSessionGroup(ws.id, '分组A');
  getDb().prepare('UPDATE sessions SET group_id = ? WHERE id = ?').run(g.id, s.id);
  expect(() => deleteWorkspace(ws.id)).not.toThrow();
  expect(getWorkspace(ws.id)).toBeNull();
});

it('deleteWorkspace：有工作空间级记忆的工作空间可删，记忆索引同步清、全局记忆不动（按词断言）', async () => { /* insertMemory 两条工作空间级 + 一条全局；deleteWorkspace；断言 workspace 行没了、空间词 MATCH 为空、全局词 MATCH 长度 1、影子表零漂移 */ });

it('deleteWorkspace：目录已被手动删除的工作空间照常可删', async () => { /* 建空间 → fs.rmSync(ws.directoryPath, { recursive: true, force: true }) → 建一条分组 → not.toThrow */ });
```

  新建 `tests/storage/workspace-teardown.test.ts`（真实迁移库）：
  - 夹具 `seedOwnedWorkspace(db, prefix)`：建一个工作空间，在 `OWNED_ROWS` 的每张表各种一行归属它的数据，外加级联链上的代表行（`tasks` 一条、`task_runs` 一条、`teams` 一条、`session_summaries` 一条、`message_events` 一条）；消息里**故意一条 `workspace_id` 为 NULL**；再建第二个工作空间只种一条消息、一条全局记忆作对照。
  - 扫描器 `residueFor(db, ids)`：遍历全库每张表的每个归属键列（`workspace_id` / `session_id` / `task_id` / `message_id` / `depends_on_task_id`），`COUNT(*) WHERE 列 IN (ids)` 求和。

```ts
it('teardownWorkspaceRows：满载工作空间拆完全库零残留，别的空间与全局记忆不受影响，foreign_key_check 为空', () => { /* … expect(residueFor(db, ids)).toBe(0); expect(db.pragma('foreign_key_check')).toEqual([]); 空间词 MATCH 为空、对照词仍命中 */ });
it('teardownWorkspaceRows：中途失败整体回滚（含已执行的记忆索引删除）', () => { /* vi.spyOn(db, 'prepare')：匹配到 'DELETE FROM workspaces' 的语句抛错（事务内的最后几步）→ 拆除前后 residueFor 与 MATCH 结果相同 */ });
it('purgeSessionRows：会话族清空，调用方随后删会话行不报错', () => { /* purgeSessionRows([s1]) → DELETE FROM sessions WHERE id = s1 → 会话级记忆词 MATCH 为空、messages / message_events / message_compact_events / session_file_reads 该会话行为 0 */ });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/workspace/crud.test.ts tests/storage/workspace-teardown.test.ts`
Expected: `crud.test.ts` 两条新用例 FAIL（`FOREIGN KEY constraint failed`）；新文件 FAIL（模块不存在）。

- [ ] **Step 3: 实现 `storage/workspace-teardown.ts`**

`teardownWorkspaceRows`：一个 `db.transaction`，按设计 §5.3 的 12 步顺序逐条执行（全部用子查询按键取数，不展开 id 列表），返回各表 `changes`。`purgeSessionRows`：会话级记忆（`deleteMemoriesBySessions`）→ 压缩事件 → 消息 → 文件读记录，会话 id 按 500 一批拼 `IN`。两个列消息 id 的函数给整理步骤用。头注释写明：本模块是工作空间 / 会话「成批删行」的唯一写者；顺序的理由逐条引用设计 §3.1。

- [ ] **Step 4: `deleteWorkspace` 改接拆除模块**（`workspace/crud.ts`）

保持同步：清会话授权（不变）→ `teardownWorkspaceRows(id)` → 清工作空间授权（不变）→ `logger.info('Workspace 已删除', { id, tables })`。更新函数头注释（原文「FK CASCADE 只删 sessions 行…」改为说明拆除经 `workspace-teardown`；保留「不删除磁盘上的 directory_path」）。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/workspace/crud.test.ts tests/storage/workspace-teardown.test.ts tests/sandbox/write-grant.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/storage/workspace-teardown.ts electron/src/main/workspace/crud.ts electron/tests/workspace/crud.test.ts electron/tests/storage/workspace-teardown.test.ts
git commit -m "fix(workspace): 删除工作空间按依赖顺序显式拆除——修 FOREIGN KEY constraint failed 并清掉归属行"
```

---

### Task 3: 归属审计锁

**Files:**
- Test: `electron/tests/storage/workspace-teardown-audit.test.ts`（新）

**Interfaces:**
- Consumes: Task 2 的 `OWNED_ROWS` / `DERIVED_INDEXES`。

- [ ] **Step 1: 写测试**（真实迁移库；判定规则写在文件头注释）

```ts
it('无级联的归属键列全部被显式认领（所属键 / 归属标注 / 附加孤儿判据）', () => { /* 按 PRAGMA table_info + foreign_key_list 判定，见下 */ });
it('清单里的表与列在 schema 里仍然存在；所属键与附加判据列仍然无级联（防清单过期）', () => { /* 逐项断言；归属标注列只查存在（执行期修订 R-3） */ });
it('派生索引 memories_fts 存在，主表在清单里', () => { /* … */ });
it('新增带 workspace_id 却无级联的表 → 变红，报错给出两条出路', () => {
  getDb().exec('CREATE TABLE future_table (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)');
  expect(() => auditOwnedRows(getDb())).toThrow(/future_table\.workspace_id[\s\S]*ON DELETE CASCADE[\s\S]*OWNED_ROWS/);
});
```

  判定规则：归属键列 = 名为 `workspace_id` / `session_id` / `task_id` / `message_id` / `depends_on_task_id` 的列；表**级联可达** = 每个归属键列都有 `ON DELETE CASCADE` 外键且父表级联可达 / 在清单里 / 是 `workspaces`、`sessions`、`tasks`；无归属键列的表不问；其余表的每个无级联归属键列必须出现在该表 `OWNED_ROWS` 条目的 `ownerColumns` / `attribution` / `extraOrphan` 之一；并且**不可达（非级联可达）∧ 有归属键列 ∧ 未登记的表本身就是违规**（执行期修订 R-4：按设计 §5.6 字面；无归属键列的表不再被当作「已结算的父表」）。反向：清单里的表与列必须仍然存在；`ownerColumns` 与 `extraOrphan` 的列必须仍然无级联（加了级联之后没移除清单也红；反向检查看得见任何列名上的级联外键）；`attribution` 列只查存在（执行期修订 R-3）。判定函数 `auditOwnedRows(db): void` 写在测试文件内（**不导出**——Vitest 不允许测试文件有导出），红时抛 Error。

- [ ] **Step 2: 跑测试确认状态**

Run: `cd electron && node scripts/test.mjs tests/storage/workspace-teardown-audit.test.ts`
Expected: PASS（Task 2 的清单若漏列或写错，这里红——按报错补齐清单，不改测试）。

- [ ] **Step 3: 提交**

```bash
git add electron/tests/storage/workspace-teardown-audit.test.ts
git commit -m "test(storage): 工作空间归属审计锁——归属键列必须被级联或拆除清单显式认领"
```

---

### Task 4: 流中继墓碑与缓冲区自愈（常驻防护）

**Files:**
- Modify: `electron/src/main/agent/stream-relay.ts`（`:177-197` 缓存区、`:370` `routeChunkToBuffer` 入口、文件末尾新增导出）
- Modify: `electron/src/main/storage/messages/event-buffer.ts:74-152`（`flush`）
- Modify: `electron/src/main/storage/messages/repo.ts`（新增 `listExistingMessageIds`）
- Test: `electron/tests/agent/stream-relay-deleted-session.test.ts`（新）、`electron/tests/storage/event-buffer-failure.test.ts`、`electron/tests/storage/event-buffer-fk-selfheal.test.ts`（新）

**Interfaces:**
- Produces（`agent/stream-relay.ts`）:
  - `markSessionsDeleted(sessionIds: readonly string[]): void`
  - `isSessionDeleted(sessionId: string): boolean`
  - `flushEventBuffer(): boolean`
  - `dropPendingEventsForMessages(messageIds: readonly string[]): number`（返回丢弃条数）
  - `__resetDeletedSessionsForTest(): void`
- Produces（`storage/messages/repo.ts`）: `listExistingMessageIds(ids: readonly string[]): Set<string>`（按 500 一批 `IN` 查）
- Produces（`storage/messages/event-buffer.ts`）: `MessageEventBuffer.dropPendingForMessages(messageIds: ReadonlySet<string>): number`

- [ ] **Step 1: 写失败测试**

  `tests/agent/stream-relay-deleted-session.test.ts`（真实迁移库；用 `__routeChunkToBufferForTest` / `__flushEventBufferForTest` / `__resetEventBufferForTest`）：

```ts
it('打了墓碑的会话：迟到的 text / end chunk 被丢弃——不插消息行、不进缓冲', () => { /* start → 记事件数 → markSessionsDeleted([sid]) → text + end → 事件数不变、pendingCount 0 */ });
it('墓碑之后新的 start chunk 也被丢弃（不给已删会话开新流）', () => { /* … messages 行数不变 */ });
it('别的会话照常：墓碑不影响未删除的会话', () => { /* 另一会话 start + text + end → 事件落盘 */ });
it('流→会话归属映射与流→消息缓存同生共灭：start 被处理过的流才知道归属', () => { /* 只发 text（未经 start）→ 不因墓碑误伤，走既有 DB 回落 */ });
```

  `tests/storage/event-buffer-failure.test.ts` 追加（mock 边界不变，新增 mock `listExistingMessageIds`）：

```ts
it('落盘遇外键失败 → 剪掉已不在消息的事件（info 留痕），其余重试落盘成功', () => { /* insertEventBatch 第一次抛 { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }；listExistingMessageIds 回 ['m2']；append m1 + m2 → flush true；onFlush 只收到 m2 的事件；pending 0 */ });
it('非外键失败仍保留 pending 重试（既有语义不变）', () => { /* 既有用例已覆盖——确认不红 */ });
```

  `tests/storage/event-buffer-fk-selfheal.test.ts`（真实库，不 mock）：建会话 + 两条消息，事件各 append 一条；直接删掉其中一条消息行（模拟已删）→ `flush()` 为 true → 另一条的事件已落盘、被删消息的事件不在 pending。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/stream-relay-deleted-session.test.ts tests/storage/event-buffer-failure.test.ts tests/storage/event-buffer-fk-selfheal.test.ts`
Expected: FAIL（新导出不存在 / 自愈未实现）。

- [ ] **Step 3: 实现流中继墓碑**

模块级 `deletedSessions: Set<string>` 与 `streamSessionOwnerCache: Map<string, string>`（流 id → 会话 id）。两处 `streamMessageIdCache.set(...)`（`start` 的续流分支与新行分支）同处写入归属映射；`clearStreamSessionCache` 同处删除。`routeChunkToBuffer` 首行：`start` 取 `chunk.sessionId`，其余 chunk 取归属映射；命中墓碑 → debug 日志后 `return`。归属未知不拦（DB 回落查不到消息行本就安全）。`markSessionsDeleted` 入集；`flushEventBuffer` / `dropPendingEventsForMessages` 委托单例缓冲。

- [ ] **Step 4: 实现缓冲区自愈**

`flush()` 的 `insertEventBatch` 失败分支先判 `isForeignKeyError(err)`（`code === 'SQLITE_CONSTRAINT_FOREIGNKEY'` 或 message 含 `FOREIGN KEY constraint failed`）→ `listExistingMessageIds(pending 的消息 id 集合)` → 剪掉不在的消息的事件 → info 日志 `MessageEventBuffer 丢弃已删消息的事件`（带条数）→ 剩余非空则重试一次落盘；仍失败回到既有「保留 pending」分支。`MessageEventBuffer.dropPendingForMessages` 供中继的整理入口调用。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/stream-relay-deleted-session.test.ts tests/storage/event-buffer-failure.test.ts tests/storage/event-buffer-fk-selfheal.test.ts tests/agent/stream-relay.test.ts tests/agent/stream-relay-roll.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/agent/stream-relay.ts electron/src/main/storage/messages/event-buffer.ts electron/src/main/storage/messages/repo.ts electron/tests/agent/stream-relay-deleted-session.test.ts electron/tests/storage/event-buffer-failure.test.ts electron/tests/storage/event-buffer-fk-selfheal.test.ts
git commit -m "fix(agent): 已删会话的流事件在入口丢弃，缓冲区遇外键失败剪掉已删消息的事件"
```

---

### Task 5: 按工作空间结束保留的后台服务

**Files:**
- Modify: `electron/src/main/sandbox/process-registry.ts`（`killRoundProcess` 之后新增导出）
- Test: `electron/tests/sandbox/process-registry.test.ts`（`describe('keepRoundProcess…')` 内追加）

**Interfaces:**
- Produces: `killKeptProcessesForWorkspace(workspaceId: string): Promise<{ killed: number; errors: string[] }>`

- [ ] **Step 1: 写失败测试**（照该文件 `keepRoundProcess` 既有用例的真实进程写法：两个工作空间各起一个长驻进程并 `keepRoundProcess`）

```ts
it('killKeptProcessesForWorkspace：只结束指定工作空间的保留进程，别的空间的还活着', async () => { /* … 目标进程 process.kill(pid, 0) 抛错；另一空间的不抛；返回 killed = 1 */ });
it('killKeptProcessesForWorkspace：该空间没有保留服务 → { killed: 0, errors: [] }，保留表不变', async () => { /* … */ });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/process-registry.test.ts`
Expected: FAIL（导出不存在）。

- [ ] **Step 3: 实现**

POSIX：遍历 `keptGroups` 里 `workspaceId` 匹配的项，`process.kill(-pgid, 'SIGKILL')`——抛 `ESRCH` = 已退出，不算击杀；其余错误（`EPERM` 等）= 结束不掉，把 `pgid <n> 结束失败（<原因>）` 放进 `errors`；两种情况都从保留表出清（执行期修订 R-5）。Windows 引擎在场（`winEngine() !== null`）：取 `winKeptRoots` 里该空间的 RootKey，复用 `killRoundProcessWin` 后半段的「拍快照 → `killRootsWithSnapshot` → 按 R-P11 结算 → 出清保留表 + 忘根」逻辑——把该段抽成内部函数两处共用，`killRoundProcessWin` 行为逐字不变（既有 Windows 用例全绿为证）。`process.platform === 'win32'` 且无引擎 → `{ killed: 0, errors: ['Windows 进程归属引擎未启用'] }`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/sandbox/process-registry.test.ts tests/sandbox/win-process-registry.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox/process-registry.ts electron/tests/sandbox/process-registry.test.ts
git commit -m "feat(sandbox): 按工作空间结束 process_keep 保留的后台服务"
```

---

### Task 6: 变更日志快照目录随工作空间清理

**Files:**
- Modify: `electron/src/main/journal/store.ts:78-86`
- Test: `electron/tests/journal/journal-root.test.ts`（新）

**Interfaces:**
- Produces: `removeJournalRoot(workspaceId: string): boolean`——删 `<userData>/journal/<workspaceId>/`，返回目录是否确实被删（不存在 / 删除失败都返回 false，失败 warn）

- [ ] **Step 1: 写失败测试**（`AP_USER_DATA_DIR` 指向临时目录）

```ts
it('removeJournalRoot：删掉该空间的整个快照目录，别的空间的与 journal 根下其它内容不动', () => { /* 在 ws-a / ws-b 下各建 objects/ab/abc 文件 → removeJournalRoot('ws-a') 为 true → ws-a 目录不存在、ws-b 文件还在 */ });
it('removeJournalRoot：目录不存在返回 false、不抛错', () => { /* … */ });
it('removeJournalRoot：工作空间 id 含路径分隔符时拒绝（防目录穿越）', () => { /* removeJournalRoot('../x') 为 false，journal 根的上级无变化 */ });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/journal/journal-root.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现**

目标 = `path.join(resolveUserDataDir(), 'journal', workspaceId)`；id 不满足 `/^[a-zA-Z0-9-]+$/` 直接返回 false（同 `plugin/config-store.ts` 的 `assertWorkspaceId` 口径）；`fs.rmSync(target, { recursive: true, force: true })` 包 `try/catch`，warn 留痕。

- [ ] **Step 4: 跑测试确认通过，并提交**

Run: `cd electron && node scripts/test.mjs tests/journal/journal-root.test.ts` → PASS

```bash
git add electron/src/main/journal/store.ts electron/tests/journal/journal-root.test.ts
git commit -m "feat(journal): 删除工作空间时清掉它的变更日志快照目录"
```

---

### Task 7: 浏览器子系统的工作空间删除收尾

**Files:**
- Modify: `electron/src/main/browser/manager.ts:595-654`（workspace 生命周期段）、`electron/src/main/browser/boot.ts:47-60,119-144`
- Test: `electron/tests/browser/manager.test.ts`、`electron/tests/browser/boot-wiring.test.ts`

**Interfaces:**
- Produces: `BrowserManager.onWorkspaceDeleted(wsId: string): Promise<void>`；`BrowserBootHandle.deleteWorkspace(wsId: string): void`

- [ ] **Step 1: 写失败测试**

  `manager.test.ts`：

```ts
it('onWorkspaceDeleted：被删的是活跃空间 → 放行等待中的 agent、视图销毁、活跃态清空、不推送', async () => { /* … */ });
it('onWorkspaceDeleted：非活跃空间 → 只丢 stash 并清分区数据，活跃空间不受影响', async () => { /* 先切走让 ws-1 进 stash，再删 ws-1：factory.clearData('ws-1') 被调、再 switchWorkspace('ws-1') 不恢复旧标签 */ });
```

  `boot-wiring.test.ts`：

```ts
it('deleteWorkspace：委托 manager.onWorkspaceDeleted；clearData 失败只 warn 不抛', () => { /* … */ });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/browser/manager.test.ts tests/browser/boot-wiring.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现**

`onWorkspaceDeleted`：`settleAgentWait(wsId, true)` → 若 `active?.workspaceId === wsId` 则 `destroyTabs(active)`、`ownerCurrent.clear()`、`active = null`（不推送，与 `onWorkspaceDeactivated` 同口径）→ `stashedTabs.delete(wsId)` → `await this.factory.clearData(wsId)`。`BrowserBootHandle.deleteWorkspace`：`void manager.onWorkspaceDeleted(wsId).catch(err => logger.warn('浏览器分区数据清理失败（不阻塞删除）', { wsId, error }))`；接口注释写明语义。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/browser` 
Expected: PASS（`tests/browser/` 全目录，含 15 通道集合锁等既有用例）。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/browser/manager.ts electron/src/main/browser/boot.ts electron/tests/browser/manager.test.ts electron/tests/browser/boot-wiring.test.ts
git commit -m "feat(browser): 工作空间删除时销毁视图、丢弃 stash 并清分区数据"
```

---

### Task 8: 三段编排与 `workspace:delete` 接线

**Files:**
- Create: `electron/src/main/workspace/delete-workspace.ts`
- Modify: `electron/src/main/workspace/ipc.handlers.ts:48-96`、`electron/src/main/ipc/index.ts:63-66,89`、`electron/src/main/index.ts:256-263`
- Modify: `electron/src/main/hub/group-binding-store.ts:3-7`（头注释：删除路径不再唯一）
- Test: `electron/tests/workspace/delete-workspace.test.ts`（新）、`electron/tests/workspace/switch-notify.test.ts`（追加接线锁）

**Interfaces:**
- Consumes: Task 2（`deleteWorkspace`、`listWorkspaceMessageIds`）、Task 4（`markSessionsDeleted` / `flushEventBuffer` / `dropPendingEventsForMessages`）、Task 5（`killKeptProcessesForWorkspace`）、Task 6（`removeJournalRoot`）。
- Produces:
  - `class WorkspaceStopFailedError extends Error`（字段 `instanceId: string`）
  - `interface DeleteWorkspaceDeps { onWorkspaceDeleted?: (workspaceId: string) => void; unbindHubGroup?: (groupId: string) => Promise<unknown> }`
  - `deleteWorkspaceFully(workspaceId: string, deps: DeleteWorkspaceDeps = {}): Promise<void>`
  - `WorkspaceIpcOpts` 新增两个可选字段：`onWorkspaceDeleted?: (wsId: string) => void`、`unbindHubGroup?: (groupId: string) => Promise<unknown>`

- [ ] **Step 1: 写失败测试**（真实迁移库；`vi.mock` 六个协作者并在每个 mock 里保留 spy：`agent/runtime-registry` 的 `stopAgentRuntime`、`mcp/host-manager` 的 `stopAllMcpForWorkspace`、`storage/keychain` 的 `deleteSecret`、`journal/store` 的 `removeJournalRoot`、`sandbox/process-registry` 的 `killKeptProcessesForWorkspace`、`agent/stream-relay` 的三个新函数——`deleteWorkspace` 用真实的）

```ts
it('三段顺序：停（运行时 → 挂起清理 → MCP → 浏览器 → 墓碑 → 排空）→ 删 → 后收尾；工作空间行没了', async () => { /* 造一个在跑成员（mock isAgentRunning 为 true）、一条会话、一个有密钥覆盖的成员、一条 hub 绑定 → 用调用序号数组断言顺序 */ });
it('运行时停不住 → 中止：不删、不打墓碑、不进后收尾，错误点名智能体', async () => { /* stopAgentRuntime 第一次 reject → rejects.toThrow(/无法停止智能体/) → 工作空间行仍在；markSessionsDeleted / deleteSecret / killKeptProcessesForWorkspace 未被调 */ });
it('删除失败 → 工作空间原样、不丢弃缓冲事件、不进后收尾，错误带中文前缀', async () => { /* vi.spyOn(getDb(), 'prepare')：匹配到 'DELETE FROM workspaces' 的语句抛错（事务内）→ rejects.toThrow(/^删除工作空间失败：/) → 工作空间行与它的分组 / 记忆仍在；dropPendingEventsForMessages / deleteSecret / killKeptProcessesForWorkspace 未被调 */ });
it('MCP / 浏览器收尾抛错不阻塞删除', async () => { /* … 工作空间行没了 */ });
it('后收尾：钥匙串只删有密钥覆盖的成员；hub 解绑按绑定行；快照目录与保留服务各处理一次；都发生在删除之后', async () => { /* … */ });
it('删除不存在的工作空间：幂等成功，不调任何停止入口与后收尾', async () => { /* Review Focus 1 */ });
it('被删的是当前活动空间：currentActiveWorkspaceId 置空', async () => { /* 经 ipc.handlers 的测试装置 */ });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/workspace/delete-workspace.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `workspace/delete-workspace.ts`**

读（事务前）：会话 id 列表、`SELECT instance_id FROM workspace_agent_members WHERE workspace_id = ? AND api_key_override = 1`、`SELECT group_id FROM hub_group_bindings WHERE workspace_id = ?`、在跑成员（`listMembers(workspaceId)` 过滤 `isAgentRunning`）。
① 停：逐个 `stopAgentRuntime({ kind: 'member', instanceId }, { by: 'user', cause: '删除工作空间' })`，抛错 → `throw new WorkspaceStopFailedError(...)`（文案 `无法停止智能体「${getMemberByInstanceId(id)?.agentName ?? id}」的运行，工作空间未删除`）；其后各步各自 `try/catch` warn：逐会话 `clearPendingCycleInject` / `clearPendingHumanAnswers`、`stopAllMcpForWorkspace`、`deps.onWorkspaceDeleted?.(id)`；然后 `markSessionsDeleted(sessionIds)`、`flushEventBuffer()`。
② 删：`listWorkspaceMessageIds(id)` → `deleteWorkspace(id)`，抛错则 `throw new Error(\`删除工作空间失败：${原因}\`)`；提交后 `dropPendingEventsForMessages(messageIds)`。
③ 后收尾：逐成员 `deleteSecret(\`agent.${instanceId}.api_key_override\`)`、逐组 `void deps.unbindHubGroup?.(groupId).catch(warn)`、`removeJournalRoot(id)`、`killKeptProcessesForWorkspace(id)`——各自独立 `try/catch`，结尾 info 日志。

- [ ] **Step 4: 接线**

`ipc.handlers.ts`：`workspace:delete` 改为 `await deleteWorkspaceFully(id, { onWorkspaceDeleted: opts.onWorkspaceDeleted, unbindHubGroup: opts.unbindHubGroup })`，其后保留现有的文件索引释放 / 插件配置 / 插件服务 / `workspaceClosed` 事件四步不动；`currentActiveWorkspaceId === id` 时置空。`ipc/index.ts`：`const hubGroups = createGroupClient((m, p, t) => hubRequest(m, p, t))`，`registerWorkspaceHandlers({ ...opts, unbindHubGroup: (groupId) => hubGroups.unbind(groupId) })`。`main/index.ts`：`registerIpcHandlers({ onWorkspaceSwitched: …, onWorkspaceDeleted: (wsId) => browserBoot.deleteWorkspace(wsId) })`。`group-binding-store.ts` 头注释改准（删除路径另有工作空间拆除，本地行由 `workspace-teardown` 在事务里删）。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/workspace tests/hub/ipc.test.ts tests/plugin/event-sources.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/workspace/delete-workspace.ts electron/src/main/workspace/ipc.handlers.ts electron/src/main/ipc/index.ts electron/src/main/index.ts electron/src/main/hub/group-binding-store.ts electron/tests/workspace/delete-workspace.test.ts electron/tests/workspace/switch-notify.test.ts
git commit -m "feat(workspace): 删除工作空间三段编排——先停运行时与连接，再删，后清钥匙串 / hub 绑定 / 快照 / 保留服务"
```

---

### Task 9: 解散会话真正删数据

**Files:**
- Modify: `electron/src/main/im/session-ops.ts:435-444`（`deleteSessionOp`）、`electron/src/main/im/session.ipc.handlers.ts:237,308-316`、`electron/src/main/ipc/index.ts:89`
- Test: `electron/tests/im/session-ops.test.ts`、`electron/tests/im/session.ipc.handlers.test.ts`

**Interfaces:**
- Consumes: Task 2（`purgeSessionRows`、`listSessionMessageIds`）、Task 4（`markSessionsDeleted` / `flushEventBuffer` / `dropPendingEventsForMessages`）。
- Produces: `registerSessionIpcHandlers(opts: { stopSessionStreams?: (sessionId: string) => void } = {})`

- [ ] **Step 1: 写失败测试**

  `session-ops.test.ts`：

```ts
it('deleteSessionOp 真删数据：消息 / 事件 / 压缩事件 / 文件读记录 / 会话级记忆与索引全部清空（记忆按词断言）', () => { /* 建会话 → insertMessage 两条 + 事件、message_compact_events 一条、session_file_reads 一条、会话级记忆一条 → deleteSessionOp → 逐表该会话行为 0；记忆词 MATCH 为空；影子表零漂移 */ });
it('deleteSessionOp 先打墓碑：之后该会话的流 chunk 被丢弃', () => { /* … */ });
```

  `session.ipc.handlers.test.ts`（`describe('session:delete handler')` 追加）：

```ts
it('删除前先停该会话的活跃流（stopSessionStreams），守卫拒绝时不停', async () => { /* 传 opts.stopSessionStreams = spy → 守卫通过时先调 spy 再调 deleteSessionOp；守卫抛错时 spy 未被调 */ });
it('未注入 stopSessionStreams（RouterService 未启动的装配）照常删除', async () => { /* Review Focus 4 */ });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/im/session-ops.test.ts tests/im/session.ipc.handlers.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现**

`deleteSessionOp(id)`：两个挂起清理（不变）→ `markSessionsDeleted([id])` → `flushEventBuffer()` → `listSessionMessageIds([id])` → 一个事务 { `purgeSessionRows([id])`；`deleteSession(id)` } → 提交后 `dropPendingEventsForMessages(ids)`。头注释改准（原「非保护会话级联清理 session_members」补上真删范围）。
`session.ipc.handlers.ts`：`registerSessionIpcHandlers(opts)`；`session:delete` = `assertSessionDeletable` → `opts.stopSessionStreams?.(sessionId)` → `deleteSessionOp(sessionId)`。`ipc/index.ts`：`registerSessionIpcHandlers({ stopSessionStreams: (sessionId) => { getRouterService()?.stopAll(sessionId); } })`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/im tests/agent/cycle-inject.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/im/session-ops.ts electron/src/main/im/session.ipc.handlers.ts electron/src/main/ipc/index.ts electron/tests/im/session-ops.test.ts electron/tests/im/session.ipc.handlers.test.ts
git commit -m "feat(im): 解散会话真正删除消息与事件，删前先停活跃流并打墓碑"
```

---

### Task 10: 历史孤儿清扫与启动接线

**Files:**
- Modify: `electron/src/main/storage/workspace-teardown.ts`（新增导出）、`electron/src/main/index.ts:169-208`（boot 清扫段）
- Test: `electron/tests/storage/workspace-teardown.test.ts`（追加）

**Interfaces:**
- Produces: `interface SweepReport { deleted: number; ftsRebuilt: boolean; byTable: Readonly<Record<string, number>> }`、`sweepOrphanRows(): SweepReport`

- [ ] **Step 1: 写失败测试**

```ts
it('sweepOrphanRows：每类孤儿各种一行 → 全部清零；再跑一遍全为 0；合法行一行不动', () => { /* 直接 SQL 造：会话不存在的消息 + 其事件与压缩事件与文件读记录、端点任务不存在的依赖边、空间不存在的 journal / tool_calls / task_groups / git_policies / hub_group_bindings / 扫描基线两种、任务不存在的扫描基线；另造合法行各一 */ });
it('sweepOrphanRows：记忆索引无条件重建——被 rowid 复用掩盖的漂移也清掉，活着的记忆仍命中', () => { /* 只删 memories 主表行留下孤儿索引项 → 再插一条新记忆复用该 rowid（此时影子表对照为 0、MATCH 旧词仍命中）→ sweepOrphanRows() → MATCH 旧词为空、新词仍命中、ftsRebuilt = true */ });
it('sweepOrphanRows：影子表不可读 → 跳过对照日志、照常重建，其余照常、不抛错', () => { /* Review Focus 3：DROP TABLE memories_fts_docsize 后调用 */ });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/storage/workspace-teardown.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现与接线**

`sweepOrphanRows`：一个事务，按设计 §5.5 的判据逐条执行（表与谓词从 `OWNED_ROWS` 推导：`ownerColumns` 给归属不存在的谓词、`extraOrphan` 给附加判据）。记忆索引**无条件重建**：`INSERT INTO memories_fts (memories_fts) VALUES ('rebuild')`（执行期裁定，见文末「执行期核对」R-1：被 rowid 复用掩盖的漂移，影子表对照与 `integrity-check` 都查不出，只有无条件重建才可靠）；影子表 `memories_fts_docsize` 与 `memories` 的 rowid 对照只用于日志（两个方向的差值），读不到就跳过对照并 warn、照常重建。`main/index.ts` boot 清扫段（bash 日志清扫之后）追加 `setImmediate(() => { try { const r = sweepOrphanRows(); if (r.deleted > 0) logger.info('boot 历史孤儿清扫完成', r); else logger.debug('boot 历史孤儿清扫完成（无孤儿行，记忆索引已重建）', r); } catch (err) { logger.warn('boot 历史孤儿清扫失败（不阻塞启动）', { error }) } })`（执行期修订 R-8：重建无条件执行，`ftsRebuilt` 在健康启动时恒为 true，不能作为 info 的触发条件——设计 §5.5「全部 > 0 才记一条 info」）。

- [ ] **Step 4: 跑测试确认通过，并提交**

Run: `cd electron && node scripts/test.mjs tests/storage/workspace-teardown.test.ts tests/storage/workspace-teardown-audit.test.ts` → PASS

```bash
git add electron/src/main/storage/workspace-teardown.ts electron/src/main/index.ts electron/tests/storage/workspace-teardown.test.ts
git commit -m "feat(storage): 启动时清扫历史孤儿行并修复记忆索引漂移"
```

---

### Task 11: 渲染层——确认文案与本地偏好

**Files:**
- Modify: `renderer/src/components/layout/WorkspaceTabs.tsx:71-78,274`、`renderer/src/components/im/RoomList.tsx:1153,1242`
- Modify: `renderer/src/stores/workspace.store.ts:180-191`、`renderer/src/lib/session-launcher-prefs.ts`（新增导出）、`renderer/src/stores/file.store.ts:47`（新增导出）
- Test: `renderer/src/components/layout/WorkspaceTabs.test.tsx:142`、`renderer/src/components/im/RoomList.test.tsx:291`、`renderer/src/stores/workspace.store.test.ts:122`

**Interfaces:**
- Produces: `clearLauncherPrefs(workspaceId: string): void`（`lib/session-launcher-prefs.ts`）、`clearExpandedPrefs(workspaceId: string): void`（`stores/file.store.ts`）

- [ ] **Step 1: 写失败测试**

```ts
// WorkspaceTabs.test.tsx
it('确认文案如实：移除工作空间及其会话、任务、记忆，目录与文件保留', () => { /* getByText(/不可恢复/) + getByText(/磁盘上的目录与文件保留/) */ });
// RoomList.test.tsx
it('解散确认文案如实：全部消息将被删除、不可恢复（单条与批量）', () => { /* 两个对话框各断言 /全部消息将被删除/ */ });
// workspace.store.test.ts
it('remove 成功后清掉该工作空间的本地偏好键', async () => { /* 预置两把键 → remove('ws-1') → 两把键为 null */ });
it('remove 失败时不清本地偏好键', async () => { /* ipc reject → 键还在 */ });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/layout/WorkspaceTabs.test.tsx src/components/im/RoomList.test.tsx src/stores/workspace.store.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现**

文案逐字照设计 §5.7；`WorkspaceTabs.tsx` 头注释改准；两个 `clear…` 各自 `localStorage.removeItem(键)`；`remove` 在 `await ipc.workspace.delete(id)` 成功后依次调用。

- [ ] **Step 4: 跑测试确认通过，并提交**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/layout/WorkspaceTabs.test.tsx src/components/im/RoomList.test.tsx src/stores/workspace.store.test.ts` → PASS

```bash
git add renderer/src/components/layout/WorkspaceTabs.tsx renderer/src/components/im/RoomList.tsx renderer/src/stores/workspace.store.ts renderer/src/lib/session-launcher-prefs.ts renderer/src/stores/file.store.ts renderer/src/components/layout/WorkspaceTabs.test.tsx renderer/src/components/im/RoomList.test.tsx renderer/src/stores/workspace.store.test.ts
git commit -m "fix(renderer): 删除工作空间与解散会话的确认文案如实，删除后清本地偏好"
```

---

### Task 12: 全量门禁与文档

**Files:**
- Modify: `AGENTS.md`（项目概述加一段、架构关键点加一条、常见陷阱的测试汇总行追加本次取数）、`docs/specs/2026-12-19-workspace-delete-teardown-design.md`（附录 C 实施期修订）、本计划文末「执行期核对」、`.omo/feature-matrices/2026-12-19-workspace-delete-teardown.md`（W5）

- [ ] **Step 1: 门禁**——先 `cd electron && npx pnpm@9.0.0 build` 重建 `electron/dist`，再 `npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`、对改动的测试文件手工 `eslint`，然后两个 workspace **依次**各跑一遍全量：`cd electron && node scripts/test.mjs`、`cd renderer && npx pnpm@9.0.0 vitest run`。Expected: typecheck / lint 退 0；全量零失败（深路径 worktree 里 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…` 一条对检出路径长度脆弱的断言若红，按 AGENTS.md 陷阱表判别后记入、不改产品代码）。

- [ ] **Step 2: 文档**——设计稿加附录 C（实施期修订逐条）；AGENTS.md 三处；矩阵 W5 回填自动化证据（测试名）；计划文末写执行期核对。提交 `docs:`。

---

### Task 13: 隔离真机验收

- [x] 按 `momo-acceptance` 在隔离实例 + mock 模型上执行设计 §7 的九项；报告落 `.omo/qa-reports/2026-12-19-workspace-delete-teardown/report.md`；矩阵 W5 回填；未验项（Windows 保留服务、hub）显式记「待负责人」。**已完成（2026-12-20）**：pass 8 / fail 0 / n-a 1（共 9），缺陷 0；报告实际落在 `.omo/qa-reports/2026-12-20-workspace-delete-teardown/report.md`（按派单日期；gitignored）；矩阵 W5 已回填；仍待负责人——Windows 上保留服务结束路径与快照目录删除失败路径、hub 绑定的工作空间（验收 7，需 hub）、真实库上那 4 个此前不可删的空间自己删一次。

---

## 自查记录（writing-plans Self-Review）

- **Spec coverage**：G1 → Task 2；G2 → Task 2 / 3；G3 → Task 4 / 8；G4 → Task 5 / 6 / 7 / 8 / 11；G5 → Task 9；G6 → Task 10；G7 → Task 11；G8 → Task 3。设计 §5.3 十二步 → Task 2；§5.5 清扫表 → Task 10；§5.6 审计规则 → Task 3；§5.8 失败语义 → Task 8 三条失败用例。
- **与设计的两处细化**（不改行为，记入设计附录 C）：① 只有 `start` chunk 带会话 id（订正：自带会话 id 的是 `start` 与 `todo_update`，入口判定只认 `start`——设计附录 C10、提交 `0f5191d1`），中继同时维护「流 id → 会话 id」归属映射；② `session:delete` 的停流回调经 `registerSessionIpcHandlers(opts)` 注入（`im/` 不直接依赖 `agent/router-bootstrap`，避免成环）。

## 执行期核对

- **R-1（2026-12-19，Task 1 实现者的提示 + 控制者隔离库实测）**：`memories_fts` 的漂移检测有盲区——孤儿索引项的 rowid 被新插入复用后，影子表对照显示零漂移而旧词仍被 `MATCH` 命中，FTS5 的 `integrity-check` 对此也报「通过」。设计 §5.5「有漂移才 rebuild」的字面无法覆盖这种形态；裁定 Task 10 改为**每次启动无条件 `rebuild`**（表小、毫秒级、rowid 保持），影子表对照只用于日志。代价：每次启动多几毫秒到几十毫秒（后台 `setImmediate`）。Task 10 的 Step 1 / Step 3 已按此改写。（就地加注，2026-12-20：**R-1 的机制自 R-13 起作废、意图保留**——FTS5 `'rebuild'` 按原文重新分词，中文检索会全部落空；现行做法是应用层的 `rebuildMemoryIndex`。「表小、毫秒级」是 `'rebuild'` 的口径：应用层重建要逐行分词，实现者实测 186 条中文记忆热态 8–10ms、首次约 73–75ms，2000 条热态约 100ms、首次约 168ms。）
- **R-2（2026-12-19，Task 2 实现者报告）**：Task 2 Step 4 的「清会话授权（不变）→ 拆除 → 清工作空间授权（不变）」改为两步授权清理都在 `teardownWorkspaceRows` 的同一事务里（`deleteWorkspace` 只调用 + 记日志），拆除模块的依赖多一个 `sandbox/write-grant`；补一条「事务失败 → 授权一并回滚」的锁。理由：事务失败时授权不回滚，违反设计 §5.8（设计附录 C6）。
- **R-3（2026-12-19，Task 2 实现者报告）**：Task 3 审计锁的反向规则「登记的列必须仍然无级联」只适用于 `ownerColumns` 与 `extraOrphan`；`attribution` 列只查是否仍存在（`memories.session_id` 带级联外键但登记为归属标注是对的）。`messages.task_id` 登记为归属标注（设计附录 C5）。
- **R-4（2026-12-19，Task 3 评审交回控制者的取舍）**：Task 3 的判定规则原按本计划的转写（「无级联的归属键列必须被认领」）实现，比设计 §5.6 的字面（「不可达的表必须登记」）弱两处（全级联键列的纯环；键列级联进一张无归属键列表）。裁定按设计字面补齐：不再把无归属键的表当作已结算父表；「有归属键列 ∧ 不可达 ∧ 未登记」本身即违规。同轮加固：反向检查看得见任何列名上的级联外键；第 4 条测试的正则把两条出路各自上锁（Review Focus 5）；已登记表只缺列认领时文案说「补登记这一列」。计划 Task 3 的判定规则段已按此改写。审计键名不扩到 `tasks.*_session_id` 等列（它们是任务行上的归属标注；解散后悬空是既有行为，设计 §8）。
- **R-5（2026-12-19，Task 4 实现者报告）**：流归属映射补全两处——`resolveMessageId` 的数据库回落回填处同时登记归属；墓碑之后迟到的 `start` 被丢弃时先登记该流的归属（设计附录 C1 的不变量「凡缓存里有消息 id 的流必有归属」）。任务 4 的一条用例标题随之改准（「归属未知的 chunk 不在入口拦，照旧走数据库回落」）。
- **R-6（2026-12-19，Task 5 实现者报告）**：POSIX 结束保留进程时区分错误——`ESRCH` = 已退出、不计入 `killed`；其余错误（`EPERM` 等）= 结束不掉，写进 `errors`；两种情况都从保留表出清。计划原文的「抛错 = 已退出」把权限错误也当成已退出吞掉了，与设计 §5.2 ③「结束不掉的 warn 留痕」和接口的 `errors` 不符。Task 5 Step 3 已按此改写。
- **R-7（2026-12-20，Task 8 实现者报告）**：两处设计稿与事实的出入已改准（设计附录 C8）——① 浏览器回调由 `main/index.ts` 的启动序列注入（计划 Task 8 本就如此写），hub 解绑回调由 `ipc/index.ts` 注入；② 运行时停不住而中止时，此前已停住的成员保持停止态（设计 §5.8 原文「状态与删除前一致」对它不成立）。另记：Task 8 的派单里 `tests/workspace/agent-availability-entries.test.ts` 路径写错，实际在 `tests/agent/`。
- **R-8（2026-12-20，Task 10 评审）**：启动清扫的日志条件由 `deleted > 0 || ftsRebuilt` 改为只在 `deleted > 0` 时记 info、否则 debug——R-1 把重建改成无条件之后 `ftsRebuilt` 恒为 true，原条件会让每次启动都记一条 info，违反设计 §5.5「全部 > 0 才记一条 info」（是控制者把 R-1 折进计划时的笔误）。另记 Task 10 的三处实现期细化（设计 §5.5 已补记）：13 张表全部参与清扫；`messages` 谓词含「`workspace_id` 非空且工作空间不存在」；先删孤儿消息、再清压缩事件。

## 执行期核对（续）

（2026-12-20，Task 12 补记、其后续记到整分支评审修复波——只收上面 R-1…R-8 没有的裁定；任务正文除下一段所记的一处外照原样保留，复选框不回填——唯一的例外是 Task 13，隔离真机验收完成后勾选、结论记在那一行末尾；实际执行以执行台账 `.superpowers/sdd/2026-12-19-workspace-delete-teardown/progress.md` 为准。）

（订正，2026-12-20：Task 13 任务正文的验收项计数由八项改为九项——设计 §7 补第 9 条〔真实 MCP 子进程随工作空间删除断开〕；提交 `6167305d`。这是 Task 12 对任务正文的唯一一处改动——同一文件另记的 R-1 / R-4 / R-6 也改写过别的任务正文。）

- **R-9（2026-12-20，Task 9 控制者裁定）**：解散会话首次走到 `RouterService.stopAll`，它给内存态 `stoppedSessions` 打的标记在会话删后不再清理（每解散一个会话留一个字符串）。接受为已知限制：条数有界、会话 id 是 UUID 不复用、无功能影响，`RouterService.stop()` 时整体清空；`router-service.ts` 不在任务文件清单内。设计 §8 已记。代价：长会话里累积若干字符串。
- **R-10（2026-12-20，Task 10 控制者裁定）**：三条清扫口径（结论已在 R-8 末尾另记，这里补上裁定出处与代价）——① `messages` 的清扫谓词是「会话不存在，**或** `workspace_id` 非空且工作空间不存在」，按清单的两把所属键推导（设计附录 C4）；后一种组合在外键开着时不可达，写进去是因为清单就是这么登记的。代价若错：外键没开时写下的异常行被清掉（正是清扫的目的）。② 清单里的 13 张表全部参与清扫（含设计 §5.5 表没列的 `memories` / `session_groups`）——它们带无级联外键，只有外键没开时写下的历史行才可能是孤儿。代价若错：无。③ 清扫顺序先删孤儿消息、再清「消息不存在」的压缩事件（与设计 §5.5 表的罗列顺序相反）——否则刚删掉的孤儿消息的压缩事件要等下一次启动才清。设计 §5.5 已按这三条补记。另记：SQLite 3.53.2 拒绝对 FTS5 影子表 `DROP` / `ALTER`，Task 10 第 3 条测试里的 `DROP TABLE memories_fts_docsize` 造不出来，改为在 `prepare` 上注入；重建自身另包 `SAVEPOINT` + `try/catch`（失败只 warn、`ftsRebuilt = false`、不抛）。
- **R-11（2026-12-20，Task 11 评审交回控制者的取舍）**：第三把按工作空间分的本地键 `momo.sessionGroups.collapsed.<workspaceId>` 一并清——评审扫了 `renderer/src` 全部 31 处 `localStorage` 访问，发现设计 §5.7 漏列它（键原本是 `RoomList.tsx` 的私有常量）；它与已清的两把同类，负责人裁定 U2 的「界面本地偏好」覆盖它。代价：多一个零依赖叶子模块（`renderer/src/lib/session-group-prefs.ts`，键函数 `sessionGroupsCollapsedKey` 与 `clearSessionGroupCollapsedPrefs` 导出，落盘键串逐字不变）与一处组件改动。同轮：三个清理函数的 `catch` 各加一行 `console.warn`（与主进程侧尽力步骤的 warn 对齐；测试里 mock 掉保持输出干净）。设计 §5.7 与附录 C9 随之改；上面 Task 11 的任务正文仍写「两把键」，照原样保留——实际清三把。设计稿 §3.3 / §5.1 / §6 里残留的「两把」已在 Task 12 改准。
- **R-12（2026-12-20，Task 12 补记——Task 7 / Task 8 的裁定先前只记在执行台账里）**：① 信任卡等待（`BrowserPolicy.assertAllowed`）**不在**浏览器收口的「放行」范围——它自己会超时（≤ 3 分钟），且编排里先停运行时再到浏览器这一步；`policy.ts` 不动。代价若错：极端时序下（删空间时恰有工具调用在等信任卡）那条调用最多等到超时，不会悬挂。② 删除后**不重置** `policy` 的工作目录根——唯一先过策略门再判活跃的入口是 `userNavigate`，策略放行后照样 `NoViewError`；下一次 `workspace:switch` 会重设。代价若错：无。③ Review Focus 1 要在**请求级**成立——`workspace:delete` 处理器对不存在的工作空间在入口幂等返回，不调停止入口、不发 `workspaceClosed`（任务书的「四步不动」指不重构那四步，不是对不存在的空间也跑；Review Focus 是计划的约束、设计是权威；设计附录 C8 ⑤）；补一条处理器级的锁（`tests/workspace/switch-notify.test.ts`）。代价若错：无。④ 并发的两个删除请求会各跑一遍「先停」并再发一次 `workspaceClosed`——记为已知限制（设计 §8）；彻底修法要在拉起路径加「正在删除」闩，超出本计划。
- **R-13（2026-12-20，整分支评审后的修复波——控制者裁定）**：**R-1 的机制作废**（设计附录 C10）。R-1 把记忆索引的重建改成每次启动无条件，意图不变；错的是机制——它用的 FTS5 `'rebuild'` 在 external content 表上按**原文**用 unicode61 重新分词，索引里的中文词变成整句，中文记忆检索每次启动后全部落空（Critical C1）；「先删索引行」用的普通 `DELETE` 同理删不掉 jieba 词项——主表行没了旧词仍命中、行号被复用后旧词命中新记忆（Important I1；单条 `deleteMemory` / `updateMemory` 在 main 上本来就有）。改为 FTS5 `'delete'` 命令（显式给出分词值）+ 应用层重建（`storage/memories/repo.ts` 的 `rebuildMemoryIndex`：读 `sqlite_master` 的建表语句 → `DROP` → 原样重建 → 逐行按分词写回）。**原因**：R-1 当初的验证与全部回归锁都用英文词——unicode61 对英文的切分与 jieba 一致，看不出这两类缺陷；此后记忆相关的锁一律用中文词按词断言，另加源码读取型锁 `tests/storage/memories/fts-write-discipline.test.ts`（扫描面内禁 `'rebuild'` 命令与裸 `DELETE FROM memories_fts`）。同波收下三处代码修复（设计附录 C10 末段）：D1 处理器在删行提交之后保留的四步逐步兜底；D2 删除工作空间也逐会话停流（可选依赖 `stopSessionStreams`，与解散会话同一个经 `ipc/index.ts` 注入的回调）；D3 清扫的 `setImmediate` 注册在压缩快照后台回填之前、回填自己的第一片也让出一次 immediate。计划 Task 1 / Task 8 / Task 10 的任务正文仍写普通 `DELETE`、不注入停流、用 `'rebuild'`，照原样保留——以设计附录 C10 为准。代价若错：有中文词的回归锁兜底。
- **Task 12 取数（2026-12-20，在 `afe3bb37` 上，先重建 `electron/dist`、两个 workspace 依次各跑一遍）**：build / typecheck / lint 退 0；改动 / 新增的 16 个 electron 测试文件手工 eslint 0 errors / 0 warnings（electron 的 lint 脚本只扫 `src/`）；electron 806 文件 / 9510 用例〔803 文件 / 9491 用例通过，3 文件 / 19 用例为平台条件跳过；零失败——深路径 worktree 里那条对检出路径长度脆弱的断言（`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`）这次通过，本检出的 Electron 二进制路径 185 字符，断言落在截断点之前；三条已知的计时偶红这次都没红、未单跑〕，renderer 316 文件 / 5292 用例全绿〔较上一条记录净增 3 用例〕；真实库 `state.db-wal` 的修改时间在门禁全程未变，`immutable` 只读核对仍是原 6 个工作空间、夹具名 0。Task 13 的隔离真机验收与整分支评审在本条写定时尚未执行。
- **修复波取数（2026-12-20，在 `0f5191d1` 上——整分支评审修复波的最终代码提交，其后的续做只提交文档；先重建 `electron/dist`、两个 workspace 依次各跑一遍）**：build / typecheck / lint 退 0；修复波改动 / 新增的 9 个 electron 测试文件手工 eslint 0 errors / 0 warnings（electron 的 lint 脚本只扫 `src/`；清单在仓库根取 `git diff --name-only 68ee080d HEAD -- electron/tests`，在 `electron/` 下跑）；electron 807 文件 / 9532 用例〔804 文件 / 9513 用例通过，3 文件 / 19 用例为平台条件跳过；零失败——较 Task 12 取数净增 1 个测试文件（新增的 `tests/storage/memories/fts-write-discipline.test.ts`）、22 用例（记忆仓库 +9、拆除模块 +4、三段编排 +2、处理器接线 +1）；深路径 worktree 里那条对检出路径长度脆弱的断言这次通过，三条已知的计时偶红这次都没红、未单跑〕，renderer 316 文件 / 5292 用例全绿〔修复波不涉及 renderer，用例数不变〕；`electron/dist/main` 的静态导入环仍是 4 个既有环（8 / 2 / 3 / 61 个模块），成员与 Task 9 的记录逐字相同；真实库 `state.db-wal` 的修改时间在门禁前后未变，`immutable` 只读核对仍是原 6 个工作空间、夹具名 0。修复波的 9 个测试文件定点取数：186 用例全过（证据 `.superpowers/sdd/2026-12-19-workspace-delete-teardown/final-fix-evidence/`，索引 `00-INDEX.md`）。定点回归验收（设计 §7 第 10 条）在本条写定时尚未执行。
- **第 2 轮取数（2026-12-20，定点复审后的残留项——在 `8958ddaf` 加第 2 轮改动的工作区上取数，即 `56453c82` 的内容；先重建 `electron/dist`、两个 workspace 依次各跑一遍）**：build / typecheck / lint 退 0；本轮改动的 3 个 electron 测试文件手工 eslint 0 errors / 0 warnings；electron 807 文件 / 9537 用例〔804 文件 / 9518 用例通过，3 文件 / 19 用例为平台条件跳过；零失败——较修复波取数净增 5 用例（「分词器不可用」3 条、漂移残留 2 条），文件数不变；深路径断言与三条计时偶红这次都没红、未单跑〕，renderer 316 文件 / 5292 用例全绿；`electron/dist/main` 的静态导入环仍是 4 个既有环（8 / 2 / 3 / 61）；真实库 `state.db-wal` 的修改时间前后未变、仍是原 6 个工作空间。本轮内容：A 删除路径不再硬依赖 jieba（`deleteIndexRow` 对分词失败按漂移处理，设计 §8 第三条降级路径；锁先红后绿）、B 漂移残留之后的写入用例两条（FTS5 `integrity-check` 重建前实测通过——它查不出这种残留；同一种漂移在库里还有别的记忆时 FTS5 不抛也不留 warn，兜底的是启动重建）、C 解散会话接线层的中文词断言（变异 14 证明有牙）与若干文档订正、重建成本实测（186 条中文记忆热态 8–10ms、首次约 73–75ms；2000 条热态约 100ms、首次约 168ms）。定点回归验收（设计 §7 第 10 条）仍未执行（本条写定时）。
- **第 3 轮取数（2026-12-20，定点回归验收 D1 之后的修复——在 `f48ed0b3` 加第 3 轮改动的工作区上取数，即 `87707fe8` 的内容；先重建 `electron/dist`、两个 workspace 依次各跑一遍）**：build / typecheck / lint 退 0；本轮改动的 4 个 electron 测试文件（含新夹具 `tests/storage/concurrent-writer-fixture.ts`）手工 eslint 0 errors / 0 warnings；electron 807 文件 / 9541 用例〔804 文件 / 9522 用例通过，3 文件 / 19 用例为平台条件跳过；零失败——较第 2 轮取数净增 4 用例（「写锁在事务一开始就拿」的四处回归锁），文件数不变；深路径断言与三条计时偶红这次都没红、未单跑〕，renderer 316 文件 / 5292 用例全绿；`electron/dist/main` 的静态导入环仍是 4 个既有环（8 / 2 / 3 / 61）；真实库只做了 `immutable` 只读核对（负责人的 dev 实例在运行）——前后都是原 6 个工作空间。本轮内容：定点回归验收（隔离实例，R1–R6 全过）查出回归 D1——runtime 子进程里 `memory_forget` 作为回合内第一个记忆工具调用时报 `database is locked`（deferred 写事务先读、中间是 jieba 词典冷加载、后写，读快照被主进程的事件落盘弄过期，`SQLITE_BUSY_SNAPSHOT`）；修法是五个写事务改 `BEGIN IMMEDIATE`（记忆仓库的 insert / update / delete、`teardownWorkspaceRows`、`deleteSessionOp`），回归锁四处先红后绿（`final-fix-evidence/round3/01-locks-red.log` / `02-locks-green.log`），变异 15（拿掉五处 `.immediate()`）恰好四处红——`insertMemory` 首条就是写、按设计没有配锁。D1 修复后的隔离实例复验已执行（RC1–RC4 全过、缺陷 0，见下一条）。
- **收尾（2026-12-20）**：定点回归验收（设计 §7 第 10 条，隔离实例 + mock 模型，R1–R6 全过）查出回归 D1，第 3 轮修掉之后的定点复验 RC1–RC4 全过、缺陷 0（报告 `.omo/qa-reports/2026-12-20-workspace-delete-teardown-regression/report.md` 与 `.omo/qa-reports/2026-12-20-workspace-delete-teardown-regression-recheck/report.md`，gitignored）；整分支评审、三轮定点复审（第 2 轮、第 3 轮、收尾）、变异证明（15 条全有牙）与各轮门禁取数的事实以执行台账为准。最终门禁（2026-12-20 在 `d37f5e77` 上取数，先重建 `electron/dist`、两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；electron 807 文件 / 9541 用例〔804 文件 / 9522 用例通过，3 文件 / 19 用例为平台条件跳过；零失败〕，renderer 316 文件 / 5292 用例全绿；导入环仍是 4 个既有环。
