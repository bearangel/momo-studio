# 远端会话 · 步 1「看与说」实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让主节点上的委派跟踪会话变成本地同款（`MessageList` + 悬浮输入框），子节点是正本、主节点按事件序号留副本，任务结束后可以在同一个会话里接着聊。

**Architecture:** hub 协议 1.15 增量在 studio 侧先用本地镜像常量（`hub/session-wire.ts`）。子节点：登记表 + 三个应答器（`session.send / stop`；`open` 属步 3）+ 直落行事件化 + 帧聚合器增量 + 帧页按序号开窗。主节点：绑定表 + 投影器（帧 → 本地 `messages / message_events`，镜像专用事件缓冲推送）+ 引擎（定位 / 订阅 / 补拉 / 发送 / 停止），会话 IPC 加远端分支；渲染层删除旧远端面板，一律走本地组件，只加「远端模式」的几处闸。

**Tech Stack:** TypeScript（Electron 主进程 CommonJS）、better-sqlite3、vitest（electron 经 `electron/scripts/test.mjs` 在 Electron node 模式跑；renderer 贴源 colocated）、React + zustand。

**Spec:** `docs/specs/2026-12-25-remote-session-parity-design.md`（执行者须与计划一并阅读；本计划只覆盖 §10 的「步 1 · 看与说」，§7.9 直接新建与 §7.8 请求转发不在本计划内）。

## Global Constraints

- 中文注释 / 文档；Conventional Commits；特性提交**不动版本号**。
- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`。
- 本机 shell 默认 node 是 v26；每条命令前先 `source ~/.nvm/nvm.sh && nvm use 24 >/dev/null`。
- electron 测试一律 `cd electron && node scripts/test.mjs tests/<path>`（不裸 vitest / 裸 node）；改动的 electron 测试文件手工 `cd electron && npx eslint tests/<file>` 0 error（electron 的 lint 脚本只扫 `src/`）。renderer 测试 `cd renderer && npx pnpm@9.0.0 vitest run src/<path>`。
- 测试夹具：临时 `AP_USER_DATA_DIR` + `runMigrations()` + `closeDb()`（照 `electron/tests/hub/view-server.test.ts` 顶部）；绝不写真实用户库；钥匙串用 `setKeychainImpl(fake)`。
- 镜像写入**不得**经过 `getEventBuffer()` 的生产缓冲（它的 `onFlush` 会跑写拦截检测 `inspectEventBatch`，镜像来的工具结果会在主节点误弹授权卡）——用镜像专用的 `MessageEventBuffer` 实例，`onFlush` 只推 `session:message_event_batch`。镜像事件载荷一律带 `mirror: true`。
- 新模块不在 `hub/remote-session-*.ts` 里静态 import `agent/*`、`im/session-service`——经端口注入，生产装配在 `hub/index.ts` 与 `ipc/index.ts`。`im/` 与 `task/` 不 import `hub/index`、`agent/router-bootstrap`（既有纪律）。
- 子节点发新帧种 / 新字段的前提：hub 协议 ≥ 1.15（`VIEW_FRAME_EXT_REQUIRED_MINOR`）。`ext` 关闭时聚合器的输出与改前逐字相同，既有 `view-frames` / `view-server` 用例一个不改。
- 不改任务生命周期 / 派发链 / 两段式验收；`task.*` 协议语义不变。
- 界面定值以 `.omo/previews/2026-12-25-remote-session-parity.html` 为准（设计 §9）。
- **加迁移必须移交末位哨兵**（执行期补入，Task 1 评审 Critical 1）：本仓十余个既有测试断言 `loadMigrations()` 的末位版本号（`tests/storage/` 下 `migration-08x…097`、`099-momo-task-edit-tools`、`skill-categories-repo`、`team-capabilities-migration`、`migrations/092_provider_models_kind`），新迁移落地时把它们逐个改指新版本号、注释同步，被取代的那一条改成 `toContain(<旧版本号>)`，并在新迁移的测试里补一条「新版本注册为末位迁移」锁（末位 + 版本唯一 + 升序）。
- 在 worktree `feat/remote-session-parity` 执行；每任务一个 commit，提交前跑该任务的相关单测。
- 已知环境偶红（与本计划无关，单跑 3 次全过即非回归）：`tests/sandbox/win-process-view.test.ts` 的深路径断言、`seatbelt-behavior.darwin.test.ts` 的环境探针、`runtime-loop-guard-bg-read` 与 `shell-background` 的两条计时用例。

## Review Focus

1. **旧 hub 收到新帧种**：hub 协议 < 1.15 时，子节点上行 `view.tail` 里不得出现 `message` / `thinking` 帧与任何新字段——旧 hub 整批回 `bad_request`、游标不推进，该会话实时流对所有查看者冻结（Task 3、Task 4 的版本门用例）。
2. **自己发的消息回流成两条**：主节点先落 owner 行，子节点用同一 `clientMessageId` 落行，回流 `user` 帧必须按 id 跳过（Task 7 幂等用例、Task 9 发送用例）。
3. **存量会话首同步顺序错乱**：首同步若钳到本地最末行之后，「验收通过」系统卡会排在全部回复之前（Task 7 首同步用例）。
4. **镜像事件触发本机的断网卡 / 写授权卡**：主进程走专用缓冲不过 `inspectEventBatch`；渲染层 `applyEventBatch` 对 `mirror: true` 的事件不做断网检测（Task 8、Task 10 反向用例）。
5. **开机清扫把镜像行标失败**：`sweepStaleStreaming` 必须跳过 `source='hub'` 的行（Task 2 变异自证）。

---

### Task 1: 迁移 100 与两张表的仓库

**Files:**
- Create: `electron/src/main/storage/migrations/100_session_remote_parity.ts`
- Modify: `electron/src/main/storage/migrations/index.ts`（`MIGRATIONS` 数组末尾，照 `migration099` 的接法）
- Create: `electron/src/main/storage/sessions/remote-bindings.ts`
- Create: `electron/src/main/storage/sessions/remote-owners.ts`
- Test: `electron/tests/storage/sessions/remote-bindings.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // storage/migrations/100_session_remote_parity.ts
  export const migration100: Migration;   // version: 100；SQL 见 Step 3
  // storage/sessions/remote-bindings.ts
  export type RemoteBindingOrigin = 'delegation' | 'direct';
  export interface RemoteBindingRow {
    sessionId: string; origin: RemoteBindingOrigin; nodeId: string | null; groupId: string;
    workspaceName: string; remoteSessionId: string | null; agentsJson: string | null;
    gone: boolean; lastRemoteSeq: number; historyExhausted: boolean; createdAt: number; updatedAt: number;
  }
  export type RemoteBindingPatch = Partial<Pick<RemoteBindingRow,
    'nodeId' | 'remoteSessionId' | 'agentsJson' | 'gone' | 'lastRemoteSeq' | 'historyExhausted'>>;
  export function insertRemoteBinding(input: { sessionId: string; origin: RemoteBindingOrigin; nodeId: string | null;
    groupId: string; workspaceName: string; remoteSessionId?: string | null }): RemoteBindingRow;
  export function getRemoteBinding(sessionId: string): RemoteBindingRow | null;
  export function findRemoteBindingByRemoteSessionId(remoteSessionId: string): RemoteBindingRow | null;
  export function updateRemoteBinding(sessionId: string, patch: RemoteBindingPatch): void;   // 同时 bump updated_at
  export function listRemoteBindings(): RemoteBindingRow[];
  export function isRemoteBoundSession(sessionId: string): boolean;
  // storage/sessions/remote-owners.ts
  export function upsertRemoteOwner(input: { sessionId: string; ownerNodeId: string; groupId: string | null }): void;
  export function getRemoteOwner(sessionId: string): { ownerNodeId: string; groupId: string | null } | null;
  export function isRemoteOwnedSession(sessionId: string): boolean;
  ```

- [ ] **Step 1: 写失败测试**（`tests/storage/sessions/remote-bindings.test.ts`，夹具照 Global Constraints）。逐条断言：
  - `runMigrations()` 后 `session_remote_bindings` / `session_remote_owners` 两表存在，`human_requests` 有列 `remote_session_ref`。
  - 建工作空间与会话后 `insertRemoteBinding({ sessionId, origin: 'delegation', nodeId: null, groupId: 'g1', workspaceName: '投标项目部' })` → `getRemoteBinding` 读回 `gone === false`、`lastRemoteSeq === 0`、`historyExhausted === false`、`remoteSessionId === null`；`isRemoteBoundSession(sessionId) === true`。
  - `updateRemoteBinding(id, { remoteSessionId: 'rs-1', lastRemoteSeq: 42, gone: true })` → 读回三值，且 `updatedAt` 被推进：`vi.useFakeTimers()`，插入后把系统时间拨快 1 秒再更新，断言 `updatedAt > created.updatedAt`（执行期订正：原写法 `updatedAt ≥ createdAt` 恒真，删掉 bump 也过）。
  - 末位迁移哨兵：`loadMigrations()` 的末位是 100、版本号唯一且升序；既有测试里断言末位为 99 的那些逐个改指 100（见 Global Constraints）。
  - `findRemoteBindingByRemoteSessionId('rs-1')` 命中；第二个绑定行写同一个 `remoteSessionId` 抛 `UNIQUE` 约束错误。
  - 删除该会话行（`deleteSession`）→ 绑定行消失；`upsertRemoteOwner` 两次（同 `sessionId` 不同 `ownerNodeId`）只留一行且取后写值，删除会话后登记行消失；`getRemoteOwner(未知) === null`。

- [ ] **Step 2: 跑测试确认失败** — `cd electron && node scripts/test.mjs tests/storage/sessions/remote-bindings.test.ts`，预期因模块不存在而失败。

- [ ] **Step 3: 实现**。迁移 SQL 逐字：
  ```sql
  CREATE TABLE session_remote_owners (
    session_id    TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    owner_node_id TEXT NOT NULL,
    group_id      TEXT,
    created_at    INTEGER NOT NULL
  );
  CREATE TABLE session_remote_bindings (
    session_id        TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    origin            TEXT NOT NULL CHECK (origin IN ('delegation','direct')),
    node_id           TEXT,
    group_id          TEXT NOT NULL,
    workspace_name    TEXT NOT NULL,
    remote_session_id TEXT,
    agents_json       TEXT,
    gone              INTEGER NOT NULL DEFAULT 0,
    last_remote_seq   INTEGER NOT NULL DEFAULT 0,
    history_exhausted INTEGER NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX idx_session_remote_rsid ON session_remote_bindings(remote_session_id) WHERE remote_session_id IS NOT NULL;
  CREATE INDEX idx_session_remote_node ON session_remote_bindings(node_id);
  ALTER TABLE human_requests ADD COLUMN remote_session_ref TEXT;
  ```
  行映射 snake_case ↔ camelCase（照 `storage/sessions/repo.ts` 的写法）。

- [ ] **Step 4: 跑测试确认通过**，并跑 `node scripts/test.mjs tests/storage/workspace-teardown-audit.test.ts tests/storage/workspace-teardown.test.ts`（归属审计锁必须仍绿：两张新表的 `session_id` 带级联）。

- [ ] **Step 5: Commit** — `feat(storage): 远端会话绑定表与登记表（迁移 100）`

---

### Task 2: 协议镜像常量、消息仓库三处小改、开机清扫排除镜像行

**Files:**
- Create: `electron/src/main/hub/session-wire.ts`
- Modify: `electron/src/main/storage/messages/repo.ts:99-135`（`insertMessage`）、`:16-47`（`MessageRow.source`）
- Modify: `electron/src/main/storage/messages/events-repo.ts`（`deleteEventsByMessage`）
- Modify: `electron/src/main/task/resume.ts:72-100`（`sweepStaleStreaming`）
- Test: `electron/tests/storage/messages/insert-message-remote.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // hub/session-wire.ts（协议 1.15 的 studio 侧本地镜像；不 import 'momo-hub-protocol' 字面量，类型经 ./protocol 取）
  export const SESSION_RPC_REQUIRED_MINOR = 15;
  export const VIEW_FRAME_EXT_REQUIRED_MINOR = 15;
  export const SESSION_SEND_BODY_MAX = 32 * 1024;
  export const SESSION_RPC = { send: 'session.send', stop: 'session.stop' } as const;
  export interface SessionRemoteAgent { slug: string; name: string; isLeader: boolean; modelName: string | null }
  export interface SessionSendReq { groupId: string; targetNodeId: string; sessionId: string; body: string; clientMessageId: string }
  export interface SessionSendRes { accepted: true; mode?: 'turn' | 'steer'; agents?: SessionRemoteAgent[] }
  export interface SessionStopReq { groupId: string; targetNodeId: string; sessionId: string }
  export interface SessionStopRes { ok: true }
  export type RemoteViewFrameKind = 'text' | 'tool' | 'user' | 'steer' | 'message' | 'thinking';
  export interface RemoteViewFrame extends Omit<ViewFrame, 'kind'> {
    kind: RemoteViewFrameKind; messageId?: string; senderSlug?: string; senderName?: string;
    origin?: 'owner' | 'local'; system?: boolean; status?: 'streaming' | 'done' | 'failed' | 'aborted'; error?: string;
  }
  // storage/messages/repo.ts
  export type MessageRowSource = 'local' | 'matrix' | 'hub';          // MessageRow.source 改用它
  export type InsertMessageSink = (msg: MessageRow) => void;
  export function setInsertMessageSink(sink: InsertMessageSink | null): void;
  // storage/messages/events-repo.ts
  export function deleteEventsByMessage(messageId: string): number;   // 返回删掉的行数
  ```

- [ ] **Step 1: 写失败测试**（`tests/storage/messages/insert-message-remote.test.ts`）：
  - `insertMessage({ …, createdAt: 1700000000000 })` → 读回 `createdAt === 1700000000000` 且 `updatedAt === 1700000000000`；不传 `createdAt` → `createdAt` 落在调用前后 `Date.now()` 之间（既有调用方零变化）。
  - `insertMessage({ …, source: 'hub' })` 读回 `source === 'hub'`。
  - `setInsertMessageSink(fn)`：插入一行后 `fn` 收到该行（`id` 相同）；`fn` 抛错 → `insertMessage` 仍返回该行、不抛；`setInsertMessageSink(null)` 后不再调用。
  - 给一行插 3 个事件后 `deleteEventsByMessage(id)` 返回 3，再 `listEventsByMessage(id)` 为空。
  - `sweepStaleStreaming`：两行 `status='streaming'`，一行 `source='local'`、一行 `source='hub'` → 清扫后本地行 `status === 'failed'` 且多一条 `final` 事件；镜像行仍是 `'streaming'`、事件数不变。

- [ ] **Step 2: 跑测试确认失败。**

- [ ] **Step 3: 实现**。`insertMessage`：`const now = Date.now(); const createdAt = input.createdAt ?? now;` 并把它写进 `created_at` 与 `updated_at` 两列；函数末尾 `try { sink?.(row) } catch (err) { logger.warn(…) }`（先 `return` 值算好再调 sink）。`sweepStaleStreaming` 的 SELECT 加 `AND source <> 'hub'`。

- [ ] **Step 4: 跑测试确认通过**；并跑 `node scripts/test.mjs tests/storage/messages tests/task/resume`（既有用例不改全绿）。

- [ ] **Step 5: Commit** — `feat(storage): insertMessage 认 createdAt 与插入后挂钩；开机清扫跳过镜像行`

---

### Task 3: 子节点帧聚合器增量（按 hub 版本门控）

**Files:**
- Modify: `electron/src/main/hub/view-frames.ts`
- Modify: `electron/src/main/storage/messages/events-repo.ts:10-35`（`eventType` 并集加 `'direct_body' | 'remote_thinking'`）
- Test: `electron/tests/hub/view-frames.test.ts`（增补）

**Interfaces:**
- Produces:
  ```ts
  // hub/view-frames.ts
  export interface FrameEventRow { seq: number; at: number; messageId: string; sender: string; source?: string;  // 新增 source（本任务可选；Task 4 让 view-server 的查询与 toFrameEventRow 把它填实）
    eventType: string; payload: Record<string, unknown> | null }
  export interface AgentLabel { slug?: string; name?: string }
  export interface AggregateOptions { ext?: boolean; agentLabel?: (sender: string) => AgentLabel | null }
  /** 内部帧：线上帧 + 整帧首事件的 rowid（帧页开窗用，不上协议） */
  export type AggregatedFrame = RemoteViewFrame & { firstRowid: number };
  /** 既有签名不变：返回线上帧（不带 firstRowid），ext 关闭时输出与改前逐字相同 */
  export function aggregateFrames(rows: FrameEventRow[], opts?: AggregateOptions): RemoteViewFrame[];
  /** 新增：帧页开窗用（Task 4 的 assembleFramePage 消费；上线前剥掉 firstRowid） */
  export function aggregateFramesDetailed(rows: FrameEventRow[], opts?: AggregateOptions): AggregatedFrame[];
  export interface TailAggregate {
    frames: RemoteViewFrame[];                              // 线上帧（不带 firstRowid）
    openStarts: ReadonlyMap<string, number>;                // 既有：未终态帧 frameId → 帧首 rowid
    firstRowids: ReadonlyMap<string, number>;               // 新增：frameId → 帧首 rowid
  }
  export function aggregateTail(rows: FrameEventRow[], opts?: AggregateOptions): TailAggregate;
  ```
  执行期订正：原写法让 `aggregateFrames / aggregateTail` 直接返回带 `firstRowid` 的帧——既有二十余条用例对帧对象做精确 `toEqual`，那会迫使他们全部改写，与「既有用例一个不改」冲突。`firstRowid` 改由 `aggregateFramesDetailed` 与 `TailAggregate.firstRowids` 两条旁路给出。

- [ ] **Step 1: 写失败测试**（增补到 `tests/hub/view-frames.test.ts`，新 `describe('帧增量（ext）')`）。行构造沿用文件内既有 helper，补 `source` 列（本地行 `'local'`、远端来源的 owner 行 `'hub'`）：
  - `ext` 缺省：同样输入下 `aggregateFrames(rows)` 与改前输出逐字段相同（对既有夹具断言 `toEqual` 一份硬编码期望），没有任何 `message` / `thinking` 帧、没有新字段键（`Object.keys` 断言）；`aggregateTail(rows).frames` 同理，且新增的 `firstRowids` 对每个帧都给出「该帧第一个事件的 `seq`」（`aggregateFramesDetailed` 的每帧 `firstRowid` 同值）——帧页开窗（Task 4）靠它判断整帧，与 `ext` 无关。
  - `ext: true`：
    - agent 消息 `m1` 的事件序 `thinking_delta` → `text_delta` → `final{status:'done'}`：产出 `kind:'message'` 帧（`frameId === 'msg:m1'`、`messageId === 'm1'`、`status === 'done'`、无 `content`）与 `kind:'thinking'` 帧（`frameId === 'think:m1'`、`messageId === 'm1'`、`streaming === false`、无 `content`）；思考正文的任何片段不出现在任何帧里。
    - 同序去掉 `final`：`message` 帧 `status === 'streaming'`；`thinking` 帧 `streaming === false`（正文已开始——`streaming` 为真**当且仅当**最近事件是思考增量且消息未终态，设计 §6.3；执行期订正：原写 `true` 与设计稿矛盾）。
    - 只有 `thinking_delta`、没有正文也没有 `final` 的消息：`thinking` 帧 `streaming === true`；用 `aggregateTail` 聚合时 `openStarts` 含 `think:<messageId>`，值 = 该消息第一条思考事件的 rowid——**未终态的思考帧恒进 `openStarts`**（否则正文开始后思考事件滑出尾部重读窗口，主节点永远收不到「思考结束」）；消息终态后不再进 `openStarts`。
    - `final{status:'failed', error:'模型未配置'}`：`message` 帧 `status === 'failed'` 且 `error === '模型未配置'`。
    - `tool_call_start{callId:'c1', toolName:'bash'}` / `tool_call_result{callId:'c1', …}` → 工具帧带 `messageId === 'm1'`。
    - `agentLabel: () => ({ slug: 'architect', name: '架构师' })` → agent 帧带 `senderSlug === 'architect'`、`senderName === '架构师'`；`agentLabel` 返回 `null` → 两字段都不带。
    - sender `'owner'` + `source 'hub'` 的 `direct_body{body:'你好'}` → `kind:'user'`、`origin:'owner'`、`frameId === '<messageId>'`、`content === '你好'`；`source 'local'` → `origin:'local'`。
    - sender `'system'` 的 `direct_body` → `kind:'text'`、`system === true`、`content` 为正文。
    - `aggregateFramesDetailed` 每个输出帧的 `firstRowid`、以及 `aggregateTail().firstRowids`，等于该帧第一个事件的 `seq`（含 `message` / `thinking` 帧）。
  - `eventType` 并集扩两个类型后 `cd electron && npx pnpm@9.0.0 typecheck`（在仓库根执行）仍退 0。

- [ ] **Step 2: 跑测试确认失败**（新用例红；既有用例此时因 `source` 缺列可能需要补 helper——补 helper 不改断言）。

- [ ] **Step 3: 实现**。`aggregate()`：`owner` 判定不变；`TextAgg` 增 `system: boolean`、`source: string`；`message` / `thinking` 累加器各一（按 `messageId`）；`ext` 为假时完全不进新逻辑。帧的 `seq` / `streaming` 规则照设计 §6.3 的两张表。帧对象本身不带 `firstRowid`：`emit` 同时把 `agg.firstRowid` 记进内部映射，经 `aggregateFramesDetailed` 与 `TailAggregate.firstRowids` 两条旁路给出。

- [ ] **Step 4: 跑测试确认通过**（文件内既有用例一个不改）。

- [ ] **Step 5: Commit** — `feat(hub): 帧聚合器增量——生命周期帧、思考占位帧与发言者字段（按版本门控）`

---

### Task 4: 子节点帧页按序号开窗 + `view-server` 接版本门

**Files:**
- Modify: `electron/src/main/hub/view-server.ts`（`handleViewRequest` 的 `messages` 分支、`assembleFramePage`、`tickFrames`、`subscribe`、`toFrameEventRow`、`sessionEvents`、`ViewServerOpts`）
- Test: `electron/tests/hub/view-server.test.ts`（增补）

**Interfaces:**
- Consumes: Task 3 的 `AggregateOptions` / `AggregatedFrame` / `RemoteViewFrame`、Task 2 的 `VIEW_FRAME_EXT_REQUIRED_MINOR`。
- Produces:
  ```ts
  export interface ViewServerOpts { /* 既有两项不变 */ agentLabel?: (sender: string) => AgentLabel | null }   // 缺省 = 按本库成员表解析（slug + name）
  // 私有：assembleFramePage(sessionId, fromSeq, limit, afterSeq, ext): { frames: RemoteViewFrame[]; hasMore: boolean }
  ```

- [ ] **Step 1: 写失败测试**（增补 `describe('帧页按序号开窗')` 与 `describe('帧增量版本门')`；夹具用文件内原生 SQL helper 造事件，`fakeClient({ protoVer })`）：
  - 造 2500 条 `text_delta` 分属 30 条消息（每条消息首尾各一个事件，`final` 收尾）。`view.messages { wire: 2, fromSeq: 0, limit: 10 }` 返回最新 10 帧且 `hasMore === true`；用返回帧里最小的 `seq` 当 `fromSeq` 连续翻，直到 `hasMore === false`：共拿到 30 帧、无重复、每个 `content` 等于该消息全部 delta 的拼接（整帧，不是前缀）。
  - `afterSeq = 第 5 条消息首事件的 rowid` → 返回其后全部帧、`hasMore === false`、最小 `seq > afterSeq`。
  - 窗口边缘：构造一条事件数超过单次读取行数的消息（实现里把单窗行数做成可注入的常量或私有静态字段，测试把它调小）→ 向后翻页时该消息要么整帧返回、要么不返回，**绝不返回半个**。
  - 版本门：`fakeClient({ protoVer: '1.14.0' })` 下 `view.subscribe { wire: 2 }` 后触发一轮 `tick` → `request` 收到的 `view.tail` 载荷里 `frames` 每帧 `kind ∈ ['text','tool','user','steer']` 且没有 `messageId / senderSlug / senderName / origin / system / status / error` 任何一个键；`view.messages { wire: 2 }` 应答同理。`protoVer: '1.15.0'` → 同样的数据下出现 `message` 帧。
  - `agentLabel` 注入 `() => ({ slug: 'x', name: 'X' })` 且 `protoVer '1.15.0'` → agent 帧带 `senderSlug: 'x'`。
  - **尾流不冻结**（执行期补入，Task 3 评审 Important 1）：`ext` 打开（`protoVer: '1.15.0'`），一条 agent 消息在 `final` 之前有 2500 条 `thinking_delta`；`view.subscribe { wire: 2 }` 后连跑若干轮 `tick` → 最后一轮上行的帧里 `message` 帧 `status === 'done'`、`thinking` 帧 `streaming === false`；随后给同一会话再插一条新消息并 `tick` → 新消息的帧照常上行（游标没有被钉回旧窗口）。改前这个夹具会冻结：读取窗恒截在 `readFrom + 1999`，成功回调把 `cursor` 钉回去，下一拍读到同一批行。
  - `agentLabel` 抛错：注入 `() => { throw new Error('boom'); }` → `tick` 不抛、帧照常上行且不带 `senderSlug / senderName`。

- [ ] **Step 2: 跑测试确认失败。**

- [ ] **Step 3: 实现**。
  - `sessionEvents` 的 SELECT 增 `m.source AS source`，`toFrameEventRow` 透传。
  - `ext = protocolSupports(client?.hubProtoVer() ?? '', VIEW_FRAME_EXT_REQUIRED_MINOR) && client !== null`；`messages` 应答与 `tickFrames` 都按它传 `{ ext, agentLabel }`；发上线的帧剥掉 `firstRowid`。
  - `tickFrames` 加**尾流不冻结守卫**（执行期补入）：每拍先取该会话当前最大事件 rowid（一条 `MAX(rowid)` 查询）；读取窗起点取 `max(原 readFrom, maxSeq - FRAME_ROWS_CAP + 2)`，保证窗口永远包含最新一行；成功回调里 `cursor` 只朝前推进（取 `max(旧 cursor, 末行 seq)`）。窗口被守卫裁掉头部的帧是**截断视图**（Task 7 的尾缀规则负责跳过，本任务不管落库）。注释写明这个守卫挡的是什么（未终态帧首距游标超过 `FRAME_ROWS_CAP` 时，原实现会把 `cursor` 钉回 `readFrom + 1999`、该订阅的实时尾流从此冻结）。
  - `ViewServerOpts.agentLabel` 的缺省实现（按本库成员表解析 slug 与 name）：每次调用包 `try / catch`，抛错按 `null` 处理并 `logger.warn`，并在单拍内按 sender 记忆化（聚合器每帧调一次）。
  - `assembleFramePage` 改用 Task 3 的 `aggregateFramesDetailed`（帧带 `firstRowid`），应答前剥掉 `firstRowid`；`tickFrames` 继续用 `aggregateTail`（线上帧不带 `firstRowid`）。按设计 §7.1.2：`afterSeq` 向前升序开窗；`fromSeq` / 最新页向后降序开窗，丢掉 `firstRowid <= 窗口首行 rowid` 的帧（`firstRowid` 是**窗口相对**的——恰在窗口首行开始的帧分不清是整帧还是被截了头；续读直到窗口首行所在帧的帧首也落在窗口之内，或读到会话开头为止），不足 `limit` 帧就续读；单次读取行数有上界（沿 `FRAME_ROWS_CAP`），到上界仍不足则返回已有的整帧并 `hasMore: true`。`subscribe` 里的 `openStarts` 种子仍读尾窗，不改。

- [ ] **Step 4: 跑测试确认通过**（既有用例不改；原尾窗语义若有用例固化了「翻到窗口尽头回空页」，按新事实改写该一条并在提交说明里点名）。

- [ ] **Step 5: Commit** — `feat(hub): 帧页按序号开窗，两个方向保证整帧；帧增量按 hub 版本门控`

---

### Task 5: 子节点登记与 `send / stop` 应答器、直落行事件化

**Files:**
- Create: `electron/src/main/hub/session-server.ts`
- Create: `electron/src/main/hub/session-server-ports.ts`
- Modify: `electron/src/main/hub/delegation-runner.ts`（`DelegationRunPorts` 增可选端口；两处 `createDelegatedSession` 之后各调一次）
- Modify: `electron/src/main/hub/delegation-ports.ts`（生产实现该端口）
- Modify: `electron/src/main/im/session-service.ts:355-376`（`sendUserMessage` 增 `messageId?`、`remoteOrigin?`）
- Modify: `electron/src/main/hub/index.ts:460-496`（`handleHubRequest` 增 `session.*` 路由）、`:850`（`initHub` 装挂钩与回填）
- Test: `electron/tests/hub/session-server.test.ts`、`electron/tests/hub/direct-row-events.test.ts`、`electron/tests/agent/delegation-runner.test.ts`（增补）、既有 `sendUserMessage` 测试文件（增补两例）

**Interfaces:**
- Consumes: Task 1 的 `remote-owners` 仓库；Task 2 的 `SESSION_RPC*`、`setInsertMessageSink`、`isRemoteOwnedSession`；Task 3 的 `direct_body` 事件类型。
- Produces:
  ```ts
  // hub/session-server.ts（纯逻辑，端口注入，不 import electron / agent / im）
  export interface SessionServerPorts {
    settings(): { acceptTasks: boolean };
    isRemoteOwnedSession(sessionId: string): boolean;
    isTurnInFlight(sessionId: string): boolean;                       // 生产 = isLaneOccupied
    sendRemoteMessage(input: { sessionId: string; body: string; messageId: string }): Promise<void>;
    stopSession(sessionId: string): void;
  }
  export const SESSION_ERROR_TEXT = {
    acceptOff: '本节点已关闭任务委派接受，不受理远端会话消息',
    notFound: '会话不存在或不受理远端会话消息',
    bodyInvalid: '消息正文不能为空',
    bodyTooLarge: '消息正文超过上限（32 KiB）',
  } as const;
  export function createSessionServer(ports: SessionServerPorts): {
    handleSessionRequest(req: RequestEnvelope): Promise<HubResponderResult>;
  };
  export function createDirectRowSink(deps: { isRemoteOwnedSession(sessionId: string): boolean;
    appendEvent(evt: { messageId: string; eventType: 'direct_body'; payload: { body: string } }): void;
  }): (msg: MessageRow) => void;
  export function backfillRemoteOwnersFromDelegations(records: ReadonlyArray<{ sessionId: string; byNode: string; groupId?: string }>,
    upsert: (input: { sessionId: string; ownerNodeId: string; groupId: string | null }) => void): number;
  // hub/delegation-runner.ts —— DelegationRunPorts 新增可选端口
  registerRemoteOwner?(input: { sessionId: string; ownerNodeId: string; groupId: string | null }): void;
  // im/session-service.ts —— sendUserMessage 新增可选入参
  messageId?: string;      // 透传到 insertMessage 的 id
  remoteOrigin?: boolean;  // 跳过冲突检测与 #T 激活；消息行 source='hub'
  ```

- [ ] **Step 1: 写失败测试**：
  - `tests/hub/session-server.test.ts`（fake ports，`vi.fn` 记录调用）：
    - `session.send`：`acceptTasks=false` → `{ ok:false, code:'forbidden', message: SESSION_ERROR_TEXT.acceptOff }`，`sendRemoteMessage` 未被调；会话不在登记表 → `code:'not_found'` + `SESSION_ERROR_TEXT.notFound`（与「会话不存在」同一句，防探测）；正文全空白 → `bad_request` + `bodyInvalid`；正文 32769 字节 → `bad_request` + `bodyTooLarge`。
    - 合法请求：`isTurnInFlight` 返回 `true` → 应答 `{ ok:true, payload:{ accepted:true, mode:'steer' } }`，`sendRemoteMessage` 收到 `{ sessionId, body: '<原正文>', messageId: clientMessageId }`；返回 `false` → `mode:'turn'`。
    - `clientMessageId` 不是合法 UUID（如 `'abc'`）→ 传给 `sendRemoteMessage` 的 `messageId` 是一个合法 UUID 且不等于 `'abc'`。
    - `sendRemoteMessage` 抛 `new Error('RouterService 未就绪')` → 应答 `{ ok:false, code:'internal', message:'RouterService 未就绪' }`。
    - `session.stop`：会话登记在 → `stopSession` 被调、应答 `{ ok:true, payload:{ ok:true } }`；未登记 → `not_found`。
    - 未知方法 → `unknown_method`。
  - `tests/hub/direct-row-events.test.ts`：登记会话里 `insertMessage` 一条 `sender:'owner'` 与一条 `sender:'system'` → 各有一条 `direct_body` 事件且 `payload.body` 等于正文；未登记会话同样插入 → 零事件；`sender` 为 agent 的行 → 零事件；`appendEvent` 抛错 → 消息行照常存在。
  - `backfillRemoteOwnersFromDelegations`：`sessionId` 非空的记录被 upsert、空串被跳过，返回写入条数。
  - `delegation-runner` 增补：团队分支与单 agent 分支各断言 `registerRemoteOwner` 被调一次，入参 `ownerNodeId === evt.byNode`。
  - `sendUserMessage` 增补（放进既有的 `sendUserMessage` 测试文件，沿用其 mock 方式）：`messageId` 给定 → 落库行 `id` 等于它；`remoteOrigin:true` 且正文含 `#T-001` → 冲突检测与 `#T` 激活两个依赖的 mock 未被调用、行 `source === 'hub'`；路由照常发生。

- [ ] **Step 2: 跑测试确认失败。**

- [ ] **Step 3: 实现**。
  - `session-server.ts`：方法分派只在 `Object.values(SESSION_RPC)` 内；`code` 用 `RpcErrorPayload['code']` 里已有的值（`internal` 若该并集没有，改用 `conflict` 并在报告里注明）。
  - `session-server-ports.ts`：`sessionServerPorts(): SessionServerPorts`（生产实现：`createHubDelegationSettingsStore(getDb()).read()`、`isRemoteOwnedSession`、`isLaneOccupied`、`sendUserMessage({ sessionId, body, messageId, remoteOrigin: true })`、`getRouterService()?.stopAll(sessionId)`）、`wireDirectRowSink(): () => void`（装 `createDirectRowSink`，`appendEvent` 走 `getEventBuffer().append`；返回拆卸函数）、`backfillRemoteOwners()`（读 `createHubDelegationStore(getDb()).list()`，交给 `backfillRemoteOwnersFromDelegations`）。
  - `delegation-runner.ts`：`createDelegatedSession` 之后 `ports.registerRemoteOwner?.({ sessionId, ownerNodeId: evt.byNode, groupId: evt.groupId ?? null })`；`delegation-ports.ts` 实现为 `upsertRemoteOwner`。
  - `sendUserMessage`：`messageId` 进 `insertMessage({ id: input.messageId, … })`；`remoteOrigin` 为真时 `source: 'hub'`，且 `if (!input.systemKickoff && !input.remoteOrigin)` 才跑冲突检测与 `#T` 激活两段。
  - `hub/index.ts`：`handleHubRequest` 在 `VIEW_RPC` 判定之后加 `session.*` 路由到模块级懒构造的 session server；`initHub` 里紧接 `backfillTrackingSessions` 之后 `wireDirectRowSink(); backfillRemoteOwners();`。

- [ ] **Step 4: 跑测试确认通过**；跑 `node scripts/test.mjs tests/hub tests/im`（既有用例不改全绿）。

- [ ] **Step 5: Commit** — `feat(hub): 子节点远端会话登记与 send/stop 应答器；直落行事件化`

---

### Task 6: 主节点会话摘要 `remote` 投影与三处闸

**Files:**
- Create: `electron/src/main/im/remote-session-summary.ts`
- Modify: `electron/src/main/im/session-ops.ts:138-178`（`SessionSummary`）、`:552-600`（`getSessionsForWorkspace`）、`:768-779`（切模型守卫）
- Modify: `electron/src/main/im/session.ipc.handlers.ts:169-187`（`toSummary`）、`:292-299`（`updateTarget`）、`:570`（`command`）
- Modify: `electron/src/main/im/session-service.ts:377-396`（发送闸）
- Modify: `electron/src/main/hub/tracking-session.ts:41-72`（建会话时写绑定行）、`:79`（回填补绑定）
- Modify: `renderer/src/ipc/types.d.ts:2111-2150`（`SessionSummary.remote`）
- Test: `electron/tests/im/remote-session-summary.test.ts`、`electron/tests/hub/tracking-session.test.ts`（增补）、`electron/tests/im/set-model-override.test.ts`（增补）、`electron/tests/im/session.ipc.handlers.test.ts`（增补）

**Interfaces:**
- Consumes: Task 1 的 `remote-bindings` 仓库。
- Produces:
  ```ts
  // im/remote-session-summary.ts
  import type { SessionRemoteAgent } from '../hub/session-wire';
  export interface SessionRemoteInfo {
    origin: 'delegation' | 'direct'; nodeId: string | null; nodeName: string | null;
    workspaceName: string; state: 'pending' | 'live' | 'gone'; agents: SessionRemoteAgent[];
  }
  export type RemoteNodeNameProvider = (nodeId: string) => string | null;
  export function setRemoteNodeNameProvider(fn: RemoteNodeNameProvider | null): void;   // ipc/index.ts 装配；测试拆卸传 null
  export function remoteInfoOf(sessionId: string): SessionRemoteInfo | null;
  // SessionSummary（主进程与 renderer 两端同步）
  remote?: SessionRemoteInfo | null;
  // hub/tracking-session.ts 新增
  export function ensureRemoteBinding(input: { sessionId: string; nodeId: string | null; groupId: string;
    workspaceName: string }): void;                 // 幂等：已有行不动
  export function backfillRemoteBindings(): number; // 给 out 行的执行会话补绑定
  ```

- [ ] **Step 1: 写失败测试**：
  - `tests/im/remote-session-summary.test.ts`：无绑定 → `remoteInfoOf` 为 `null`；绑定行 `remoteSessionId` 为空 → `state === 'pending'`；有值 → `'live'`；`gone === true` → `'gone'`；`agentsJson` 为 `'[]'` 或损坏 JSON → `agents` 为 `[]`，合法 → 逐字段还原；`nodeName` 取自注入的 provider，provider 为 `null` 或返回 `null` → `nodeName === null`。
  - 同一文件的契约用例：`getSessionsForWorkspace(wsId)` 与 `session:createCollab` IPC 的返回对同一个远端会话给出的 `remote` 与 `readOnly` 逐字段相同。
  - `readOnly`：绑定会话即使关联非终态 `out` 任务也为 `false`；未绑定的 `out` 会话仍为 `true`。
  - 闸（`sendUserMessage` / `setSessionModelOverride` / `session:updateTarget` / `session:command`）：对绑定会话分别抛 `远端会话不能在本机发送` / `远端会话的模型由对端配置决定，不能切换` / `远端会话不能更换对象` / `远端会话不支持斜杠命令`，且零写入；对未绑定会话行为与改前相同。
  - `tracking-session` 增补：`ensureTrackingSession` 新建会话后绑定行存在（`origin:'delegation'`、`nodeId` 等于入参、`remoteSessionId === null`、`workspaceName` 等于任务所在工作空间名、`groupId` 取任务 routing 的 groupId、非 group/node 路由为 `''`）；幂等复用既有会话时不重复写。`backfillRemoteBindings`：给一条升级前的终态 `out` 任务（已有执行会话、无绑定）补出绑定行，`nodeId` 取 `outRowWorkerNodeId(task)`；已有绑定的不重复。

- [ ] **Step 2: 跑测试确认失败。**

- [ ] **Step 3: 实现**。两处摘要构造都调 `remoteInfoOf`；`readOnly: task?.delegationRole === 'out' && remote === null`。`sendUserMessage` 的闸在最前面加 `isRemoteBoundSession` 判定（原 `hasActiveOutboundTask` 闸保留）。`hub/index.ts` 的 `initHub` 在 `backfillTrackingSessions` 之后调 `backfillRemoteBindings()`。

- [ ] **Step 4: 跑测试确认通过**；`cd renderer && npx pnpm@9.0.0 vitest run src/stores/session.store.test.ts`（类型镜像变更后仍绿）。

- [ ] **Step 5: Commit** — `feat(im): 会话摘要带 remote 投影；远端会话的本机闸`

---

### Task 7: 投影器（帧 → 本地行）

**Files:**
- Create: `electron/src/main/hub/remote-session-projector.ts`
- Modify: `electron/src/main/storage/messages/repo.ts`（两个小查询）
- Test: `electron/tests/hub/remote-session-projector.test.ts`

**Interfaces:**
- Consumes: Task 1 `RemoteBindingRow`、Task 2 `RemoteViewFrame` 与 `insertMessage({ createdAt })` / `deleteEventsByMessage`、Task 3 的 `remote_thinking` 事件类型。
- Produces:
  ```ts
  export interface ProjectorPorts {
    getMessage(id: string): MessageRow | null;
    insertMessage(input: Parameters<typeof insertMessage>[0]): MessageRow;
    updateMessageStatus(id: string, status: MessageRow['status'], body?: string): void;
    deleteEventsByMessage(messageId: string): number;
    appendEvent(evt: { messageId: string; eventType: MessageEventRow['eventType']; payload: Record<string, unknown> }): void;
    pushMessageRow(msg: MessageRow): void;
    maxCreatedAt(sessionId: string): number | null;     // repo 新增
    minCreatedAt(sessionId: string): number | null;     // repo 新增
    hasSystemRowEndingWith(sessionId: string, suffix: string): boolean;   // repo 新增：sender='system' 且 body 以 suffix 结尾
  }
  export interface ProjectOptions { firstSync: boolean }
  export interface ProjectResult { maxSeq: number; touched: MessageRow[] }
  export const REMOTE_THINKING_EVENT = 'remote_thinking';
  export function projectFrames(binding: RemoteBindingRow, frames: RemoteViewFrame[], opts: ProjectOptions, ports: ProjectorPorts): ProjectResult;
  ```

- [ ] **Step 1: 写失败测试**（真库做 ports，`appendEvent` / `pushMessageRow` 用数组收集；`binding` 的 `workspaceName`、`nodeId` 按需构造）。逐条：
  - 幂等：同一批帧投两次 → 第二次后 `messages` 行数、每行事件数与第一次相同，`touched` 第二次为空。
  - 正文前缀：`text` 帧 `{ frameId:'m1', content:'你好', streaming:true }` → 一条 `text_delta`，`payload.delta === '你好'` 且 `payload.mirror === true`；再投 `{ content:'你好，世界', streaming:true }` → 新增的那条 `delta === '，世界'`。非前缀（`content:'再见'`）→ 该行 `text_delta` 只剩一条且 `delta === '再见'`。
  - **截断视图**（执行期补入）：本地正文已是 `'你好，世界'`，投来的快照是 `'好，世界'`（本地以它结尾——对端的尾流重读窗口被上限裁掉了头部）→ 跳过，不落任何事件、`touched` 为空。
  - 段：`frameId:'m1#1'` 与 `'m1'` 各自成段，互不影响。
  - 自己的消息：本地已有 `id === 'c-own'` 的 owner 行，投 `user` 帧 `{ frameId:'c-own', content:'同文' }` → 行数不变。
  - `steer` 帧 → 不落任何行。`user` 帧 `origin:'local'` → 行 `sender === 'remote-operator:<nodeId>'`；`origin:'owner'` 或缺省 → `sender === 'owner'`。`system:true` 的正文帧 → `sender === 'system'`。
  - 工具：`tool` 帧 `{ frameId:'c1', messageId:'m1', tool:{ name:'bash', argsExcerpt:'ls docs' } }` → `m1` 行上一条 `tool_call_start`，`payload.callId === 'c1'`、`toolName === 'bash'`、`argsExcerpt === 'ls docs'`、`args` 缺省、无 `isDispatch`；再投 `tool:{ name:'bash', result:'a.md', success:true, truncated:true }` → 一条 `tool_call_result`，`result === 'a.md\n…（远端结果已截断）'`；重复投 → 事件数不变。`truncated` 为假 → `result` 原样。
  - 生命周期：`message` 帧 `{ frameId:'msg:m1', messageId:'m1', senderSlug:'architect', senderName:'架构师', status:'streaming' }` → 行 `sender === 'remote-agent:architect'`、`status === 'streaming'`、`source === 'hub'`、`streamSessionId === 's-remote-m1'`；投 `{ status:'failed', error:'模型未配置' }` → 行 `status === 'failed'` 且新增一条 `final`，`payload.error === '模型未配置'`；再投 `{ status:'done' }` → 仍是 `'failed'`（只朝终态走）。
  - 无生命周期帧时：`text` 帧 `streaming:false` → 该行 `status === 'done'`。
  - `message` 帧终态但该消息没有任何正文帧（对端是只有 `final{body}` 的分段快照行 / roll 旧行）→ 只落 agent 行与 `final` 事件、行 `status === 'done'`，不造正文、不抛。
  - 思考：`thinking` 帧 `streaming:true` → 一条 `remote_thinking { state:'start', mirror:true }`；`streaming:false` → 再一条 `state:'end'`；重复投不增。
  - 时间：`firstSync:false` 时，对端 `at` 早于该会话本地最大 `created_at` 的帧 → 落库 `createdAt` 等于本地最大值；`firstSync:true` → 等于对端 `at`。向前翻历史（`frames` 的 `at` 都早于本地最小值且 `firstSync:false`）→ 落库不晚于本地最小值。
  - 首次同步去重：本地有一条 `sender:'system'`、`body:'【发起方指令】先别动'` 的行，投 `user` 帧 `origin:'owner'`、`content:'先别动'` 且 `firstSync:true` → 不落行；`firstSync:false` 时同样输入 → 落行。
  - `maxSeq` 等于本批帧的最大 `seq`；空批次 → `0`。

- [ ] **Step 2: 跑测试确认失败。**

- [ ] **Step 3: 实现**。落点对照表以设计 §7.4 为准。事件载荷键名：`text_delta { delta, mirror, remoteSeq }`、`tool_call_start { callId, toolName, argsExcerpt, mirror }`、`tool_call_result { callId, toolName, result, success, mirror }`、`final { status, error?, mirror }`、`remote_thinking { state, mirror }`。agent 行的 `sender` 取 `'remote-agent:' + (senderSlug ?? senderName ?? 'unknown')`。

- [ ] **Step 4: 跑测试确认通过。**

- [ ] **Step 5: Commit** — `feat(hub): 远端帧投影器——帧落本地消息与事件`

---

### Task 8: 引擎核心（定位 / 订阅 / 补拉 / 帧路由）

**Files:**
- Create: `electron/src/main/hub/remote-session-engine.ts`
- Create: `electron/src/main/hub/remote-session-engine-ports.ts`
- Modify: `electron/src/main/hub/index.ts`（`onEvent` 的 `view.appended` / `task.progress` / `node.online` 三处、`onStateChange` 的 `online`、`stopHub`）
- Test: `electron/tests/hub/remote-session-engine.test.ts`

**Interfaces:**
- Consumes: Task 1 绑定仓库、Task 4 帧页、Task 7 `projectFrames`。
- Produces:
  ```ts
  export interface RemoteSessionEnginePorts {
    clientState(): HubConnectionState;
    hubRequest<T>(method: string, payload: unknown): Promise<T>;
    getBinding(sessionId: string): RemoteBindingRow | null;
    findBindingByRemoteSessionId(remoteSessionId: string): RemoteBindingRow | null;
    getTaskSession(taskId: string): string | null;                 // 任务的 execution_session_id（无则 null）
    updateBinding(sessionId: string, patch: RemoteBindingPatch): void;
    project(binding: RemoteBindingRow, frames: RemoteViewFrame[], opts: { firstSync: boolean }): { maxSeq: number };
    nodeOnline(nodeId: string): boolean;
  }
  export interface RemoteSessionEngine {
    onViewed(sessionId: string, viewed: boolean): void;
    onHubOnline(): void;
    onNodeOnline(nodeId: string): void;
    onAppended(payload: { sessionId: string; frames?: unknown[] }): void;
    onProgress(taskId: string, remoteSessionId: string): void;
    /** 首页 / 首同步：必要时订阅并补拉；上限 3 秒返回 */
    prepare(sessionId: string): Promise<void>;
    syncNow(sessionId: string): Promise<number>;                    // 立即补拉一轮，返回落库的最大 seq
    destroy(): void;
  }
  export function createRemoteSessionEngine(ports: RemoteSessionEnginePorts): RemoteSessionEngine;
  ```

- [ ] **Step 1: 写失败测试**（ports 用 fake：`hubRequest` 用 `vi.fn` 按方法名返回）。逐条：
  - `onProgress('T-1', 'rs-9')` 且任务执行会话有绑定行 → `updateBinding` 被调 `{ remoteSessionId:'rs-9' }`；同一 `remoteSessionId` 再来一次 → 不再调。
  - `onAppended({ sessionId:'rs-9', frames:[…] })` → 找到绑定行并 `project`；未知 `rs` → `project` 未被调。
  - `prepare`：绑定行 `lastRemoteSeq === 0` 且在线 → 先 `view.subscribe { targetNodeId, sessionId:'rs-9', groupId, wire:2 }`，再 `view.messages { wire:2, afterSeq: 0, limit: 200, … }`，`project` 以 `firstSync:true` 被调；应答返回帧后 `updateBinding` 带 `lastRemoteSeq` 等于帧的最大 `seq`；`project` 抛错 → `updateBinding` 不被调（序号不推进）。
  - 订阅回包不带 `wire: 2` → 之后的补拉不带 `wire`（降级为纯文本行，`project` 收到的帧对象原样透传，不做加工）。
  - 订阅 / 补拉回 `node_offline` 或 `forbidden` → `prepare` 正常返回（不抛）、不再重试；回 `not_found` → `updateBinding` 带 `gone: true`。
  - 多页：`view.messages` 第一次回满 200 帧且 `hasMore:true` → 以返回帧的最大 `seq` 作 `afterSeq` 再拉，直到 `hasMore:false`。
  - `onViewed(id, true)` 且绑定行已定位 → 触发一次 `prepare`；`onViewed(id, false)` → `view.unsubscribe` 被调一次；同一会话重复 `onViewed(true)` → `subscribe` 只发一次。
  - `onHubOnline`：只对「被看着」的会话重新 `subscribe` + 补拉；没被看着的不发请求。`onNodeOnline(nodeId)`：只重新同步 `nodeId` 名下被看着的会话。
  - 离线（`clientState()` 返回 `'disconnected'`）时 `prepare` 不发任何请求、立即返回。
  - `destroy` 后任何入口都是 no-op。

- [ ] **Step 2: 跑测试确认失败。**

- [ ] **Step 3: 实现**。`viewed: Set<string>`、`subscribed: Set<string>` 两个运行态集合；`prepare` 用 `Promise.race` 给 3 秒上限，超时静默返回（补拉结果照常落库，只是不等）。`remote-session-engine-ports.ts` 提供生产 ports（`project` = Task 9 之前先用 `projectFrames` 直连真库的薄包装；镜像专用缓冲在 Task 9 换上）。

- [ ] **Step 4: 跑测试确认通过。**

- [ ] **Step 5: 接线**。`hub/index.ts`：模块级懒构造引擎；`onEvent` 里 `EVT.viewAppended` 分支末尾调 `onAppended`（挑字段：`sessionId` 字符串、`frames` 数组才传）；`EVT.taskProgress` 分支在 `handleProgress` 之后调 `onProgress(p.taskId, p.sessionId)`；`EVT.nodeOnline` 分支调 `onNodeOnline`；`onStateChange` 的 `state === 'online'` 分支末尾调 `onHubOnline()`；`stopHub` 里 `destroy()`。既有 `broadcast('hub:viewAppended', …)` 原样保留（「查看节点工作空间」功能仍在用）。

- [ ] **Step 6: 跑 `node scripts/test.mjs tests/hub`（既有用例不改全绿）并 Commit** — `feat(hub): 远端会话引擎——定位、订阅、补拉与帧路由`

---

### Task 9: 发送 / 停止、镜像专用缓冲、会话 IPC 的远端分支

**Files:**
- Modify: `electron/src/main/hub/remote-session-engine.ts`（增 `send` / `stop` / `pullEarlier` / `markInFlight`）
- Modify: `electron/src/main/hub/remote-session-engine-ports.ts`（镜像专用 `MessageEventBuffer`、`project` 的生产实现）
- Modify: `electron/src/main/im/session.ipc.handlers.ts`（`send` / `getMessages` / `loadOlder` / `delete` 四个处理器 + 新通道 `session:setRemoteViewed`）
- Modify: `electron/src/main/agent/interrupt-ipc.ts:19-23`（`session:stopAll`）
- Modify: `electron/src/main/ipc/index.ts`（装配）
- Modify: `electron/src/preload/index.ts`（`setRemoteViewed`）、`renderer/src/ipc/types.d.ts`（`SessionApiSurface.setRemoteViewed`）
- Test: `electron/tests/hub/remote-session-engine.test.ts`（增补）、`electron/tests/im/session.ipc.handlers.test.ts`（增补）

**Interfaces:**
- Consumes: Task 8 引擎；Task 6 `isRemoteBoundSession`；`im/session-naming.ts:40` 的 `applyFirstMessageTitle`、`storage/sessions/repo.ts:162` 的 `touchSessionLastMessage`。
- Produces:
  ```ts
  // 引擎新增（RemoteSessionEngine 接口扩展）
  send(sessionId: string, body: string): Promise<{ mode?: 'turn' | 'steer' }>;
  stop(sessionId: string): Promise<void>;
  /** 向对端拉更早的一页；返回是否拿到帧 */
  pullEarlier(sessionId: string): Promise<boolean>;
  export const REMOTE_SESSION_ERROR_TEXT = {
    notReady: '远端会话还没定位到对端会话，请稍后再试',
    offline: '节点离线，恢复后可继续发送',
    oldVersion: '对方节点或 hub 版本过旧，升级后可对话',
    gone: '对端会话已不存在',
  } as const;
  // im/session.ipc.handlers.ts
  export interface RemoteSessionHooks {
    prepare(sessionId: string): Promise<void>;
    pullEarlier(sessionId: string): Promise<boolean>;
    send(sessionId: string, body: string): Promise<{ mode?: 'turn' | 'steer' }>;
    stop(sessionId: string): Promise<void>;
    setViewed(sessionId: string, viewed: boolean): void;
    beforeDelete(sessionId: string): void;
  }
  export function setRemoteSessionHooks(hooks: RemoteSessionHooks | null): void;
  // IPC 形状不变：send 仍回 { readOnly: boolean }，stopAll 仍回 { stoppedStreams: number; cancelledChains: number }
  // 新通道
  session:setRemoteViewed(sessionId: string, viewed: boolean): Promise<void>
  ```

- [ ] **Step 1: 写失败测试**：
  - 引擎增补（`tests/hub/remote-session-engine.test.ts`）：
    - `send` 预检逐条：绑定行未定位 → 抛 `notReady`；`clientState()` 非 `online` → 抛 `offline`；`gone === true` → 抛 `gone`；hub 或对端协议 < 1.15（ports 注入两个版本串）→ 抛 `oldVersion`。四种情形下 `hubRequest` 都未被调、没有任何落库。
    - 预检通过：`hubRequest` 被调 `session.send { groupId, targetNodeId, sessionId: remoteSessionId, body, clientMessageId: <合法 UUID> }`；应答后本地多一条 `sender:'owner'`、`id === clientMessageId` 的行，`touchSessionLastMessage` 与首条消息命名各被调一次；应答 `mode:'steer'` → 返回 `{ mode:'steer' }`。
    - `hubRequest` 回 `node_offline` → 抛出 hub 的人话原文，且**不落**本地行。
    - `stop`：`hubRequest` 被调 `session.stop { groupId, targetNodeId, sessionId: remoteSessionId }`；预检失败同 `send`。
    - `pullEarlier`：绑定行 `historyExhausted === true` → 不发请求、返回 `false`；否则用本地最早一条镜像行事件里的 `remoteSeq` 作 `fromSeq` 调 `view.messages { wire:2, fromSeq, limit: 200 }`，拿到帧 → `project` 且返回 `true`；对端回空 → `updateBinding` 带 `historyExhausted: true`、返回 `false`；本地一行都没有 → 用当前 `lastRemoteSeq` 作 `fromSeq`。
  - IPC 增补（`tests/im/session.ipc.handlers.test.ts`，注入 fake hooks；`remote-bindings` 的 `isRemoteBoundSession` 用 `vi.mock` 控制）：
    - 绑定会话 `session:send` → 不调 `sendUserMessage`，调 `hooks.send`，返回 `{ readOnly: false }`；`body` 带 `context`（任意非空对象）→ 抛 `远端会话暂不支持引用，请只发文字`，`hooks.send` 未被调。未绑定会话 → 行为与改前相同。
    - 绑定会话 `session:getMessages` → 先 `await hooks.prepare` 再读本地；未绑定会话不调 hooks。
    - 绑定会话 `session:loadOlder`：本地有更早的行 → 直接返回、不调 `pullEarlier`；本地翻完 → 调 `pullEarlier`，返回 `true` 时再读一页本地；`false` 时返回 `{ messages: [], eventsByMessage: {}, hasMore: false }`。
    - 绑定会话 `session:delete` → 依次调 `hooks.beforeDelete`、`opts.stopSessionStreams`（若给了）、再删行。未绑定会话不调 `beforeDelete`。
    - `session:stopAll` 对绑定会话 → 调 `hooks.stop`，返回 `{ stoppedStreams: 0, cancelledChains: 0 }`。
    - `session:setRemoteViewed('s1', true)` → `hooks.setViewed('s1', true)`。
  - `remote-session-engine-ports.test.ts`（新文件）：用生产 ports 的 `project` 投一批含 `tool_call_result` 的帧 → 生产 `getEventBuffer()` 的 `onFlush` **没有**被触发（用 `vi.spyOn` 观察其 `flush` 不产生推送），镜像缓冲推了一批 `session:message_event_batch`，每条事件 `payload.mirror === true`。

- [ ] **Step 2: 跑测试确认失败。**

- [ ] **Step 3: 实现**。
  - 引擎：`send` 的顺序是预检 → RPC → 落本地行（先 RPC 后落行，设计 §7.5）；成功后把该会话标为在途并 `prepare` 一次。
  - 镜像缓冲：`new MessageEventBuffer({ onFlush: (events) => pushToMainWindow('session:message_event_batch', projectEventsForWire(events)) })`，模块级单例；`project` 的生产 ports 用它 `append`，随后 `flush()` 一次。首同步期间先攒 `touched` 行、落完统一 `pushMessageRow`。
  - `ipc/index.ts`：`setRemoteSessionHooks({ …engine 的方法… })`、`setRemoteNodeNameProvider`（Task 6）都在这里装；`agent/interrupt-ipc.ts` 的 `deps.stopAll` 之前先判 `isRemoteBoundSession` → 调 `hooks.stop`。
  - preload：`setRemoteViewed: (sessionId: string, viewed: boolean) => invoke('session:setRemoteViewed', sessionId, viewed)`；`types.d.ts` 的 `SessionApiSurface` 同步。

- [ ] **Step 4: 跑测试确认通过**；跑 `node scripts/test.mjs tests/im tests/agent/interrupt* tests/hub`；在仓库根 `npx pnpm@9.0.0 typecheck`。

- [ ] **Step 5: Commit** — `feat(hub): 远端会话发送与停止；镜像专用事件缓冲；会话 IPC 远端分支`

---

### Task 10: 渲染层基础——远端判定单源、只读豁免、思考占位、工具摘要、断网检测豁免

**Files:**
- Create: `renderer/src/lib/remote-session.ts`（含从 `stores/remote-session.view.ts` 迁来的 `shortNodeId`）
- Modify: `renderer/src/stores/session.store.ts:58-60`、`:434-435`、`:579-580`、`:711-760`、`:825`、`:853`
- Modify: `renderer/src/lib/stream-aggregator.ts:85-108`、`:155-210`
- Modify: `renderer/src/stores/stream.store.ts:153-158`
- Modify: `renderer/src/components/im/ThinkingSection.tsx`
- Modify: `renderer/src/components/im/AgentStreamBubble.tsx:289-315`（`renderSeg` 透传）
- Test: `renderer/src/lib/remote-session.test.ts`、`renderer/src/stores/session.store.test.ts`（增补）、`renderer/src/lib/stream-aggregator.test.ts`（增补）、`renderer/src/stores/stream.store.test.ts`（增补）、`renderer/src/components/im/ThinkingSection.test.tsx`（增补）

**Interfaces:**
- Produces:
  ```ts
  // lib/remote-session.ts
  export function shortNodeId(nodeId: string): string;                     // 从 remote-session.view.ts 原样迁入
  export function isRemoteSession(s: Pick<SessionSummary, 'remote'> | null | undefined): boolean;
  export function remoteOnline(s: SessionSummary | null | undefined, hub: { online: boolean; nodeIds: ReadonlySet<string> }): boolean;
  /** 能否经 session.* 发送：hub 与对端都 ≥ 1.15（版本由调用方从 hub store 取） */
  export function remoteSendCapable(hubProtoVer: string | null, peerProtoVer: string | null | undefined): boolean;
  // SessionSummary.remote（types.d.ts，与主进程 SessionRemoteInfo 同形，可选）
  // StreamSegment
  | { kind: 'thinking'; text: string; placeholder?: boolean }
  | { kind: 'tool_call'; …; argsExcerpt?: string }
  // ThinkingSection 新增可选 prop：placeholder?: boolean
  ```

- [ ] **Step 1: 写失败测试**：
  - `remote-session.test.ts`：`remote` 为 `null` / `undefined` / 缺键 → `isRemoteSession` 假；有值 → 真。`remoteOnline`：hub 不在线 → 假；在线但 `nodeIds` 不含 `remote.nodeId` → 假；都满足 → 真；`nodeId` 为 `null` → 假。`remoteSendCapable('1.15.0','1.15.0')` 真；`('1.14.0','1.15.0')`、`('1.15.0',null)`、`(null,'1.15.0')` 假。`shortNodeId('abcd1234wxyz') === 'abcd…wxyz'`、`shortNodeId('ab') === 'ab'`。
  - `session.store.test.ts` 增补：远端会话（`members: []`、`remote` 有值）`selectSession` 后 `activeSessionReadOnly === false`、`activeSessionReadOnlyReason` 不是 `'empty'`；`loadMembers` 后仍为假；`sendMessage` 回包 `{ readOnly: true }` 时仍保持假。`sendMessage`：远端会话正文 `'/compact'` 或 `'//foo'` 不调 `ipc.session.command`、照常调 `ipc.session.send`；远端会话且不可直发、关联非终态 `out` 任务、hub ≥ 1.12 → 调 `ipc.task.steer(taskId, body)` 且不调 `ipc.session.send`；不可直发且任务已终态 → 抛 `对方节点或 hub 版本过旧，升级后可对话`。
  - `stream-aggregator.test.ts` 增补：`tool_call_start` 载荷无 `args`、有 `argsExcerpt:'ls docs'` → 段 `args` 为 `undefined`… 以 `Record` 论为空对象、`argsExcerpt === 'ls docs'`；`remote_thinking {state:'start'}` → 一段 `{ kind:'thinking', text:'', placeholder:true }`，其后 `{state:'end'}` 不新增段；同一状态重复出现不增段；`text_delta { delta:'a', mirror:true }` → 文本段 `text === 'a'`（`mirror` 键不进段）。
  - `stream.store.test.ts` 增补：批次里只有 `tool_call_result { result:'<命中断网签名的文本>', mirror:true }` → `netBlockedSeen` 不被置位；同一批次去掉 `mirror` → 置位（反向对照）。
  - `ThinkingSection.test.tsx` 增补：`placeholder` 为真且 `isStreaming` → 文案「思考中…」、没有 `aria-expanded` 展开箭头；`isStreaming` 为假 → 「思考过程」+ 右侧「远端未传输」；`placeholder` 为假时现有断言不变。

- [ ] **Step 2: 跑测试确认失败**（`cd renderer && npx pnpm@9.0.0 vitest run src/lib/remote-session.test.ts src/stores/session.store.test.ts src/lib/stream-aggregator.test.ts src/stores/stream.store.test.ts src/components/im/ThinkingSection.test.tsx`）。

- [ ] **Step 3: 实现**。四处 `sessionMembersReadOnly(…)` 外面套 `isRemoteSession(当前会话摘要) ? false : …`；`readOnlyVariant` 同理对远端会话返回一个新原因值 `'remote'`??——**不加新原因值**：远端会话恒 `false`，原因沿用 `'empty'`（只在只读时才有意义）。`applyEventBatch` 的 `netBlocked` 判定加 `e.payload.mirror !== true`。`renderSeg` 把 `seg.argsExcerpt` 透传给 `ToolCallChip`。`remote_thinking` 成段规则：`start` 推入占位段；`end` 只把该段标为结束（`placeholder` 段没有 `streaming` 语义，由 `isLastSegment && isStreaming` 决定文案，不必另存状态）。

- [ ] **Step 4: 跑测试确认通过**；`cd renderer && npx pnpm@9.0.0 vitest run src/components/im/AgentStreamBubble.test.tsx src/components/im/ToolCallChip.test.tsx`。

- [ ] **Step 5: Commit** — `feat(renderer): 远端会话判定单源；只读豁免；思考占位段；镜像事件不触发断网检测`

---

### Task 11: 输入框与头部——远端模式，旧远端面板下线

**Files:**
- Modify: `renderer/src/components/im/MentionInput.tsx:318-335`、`:362-370`、`:1283`、`:1560-1660`
- Modify: `renderer/src/components/layout/MiddlePanel.tsx:16-49`、`:221-290`
- Create: `renderer/src/components/im/RemoteSessionPill.tsx`
- Modify: `renderer/src/components/im/SessionTargetCapsule.tsx:66-245`
- Modify: `renderer/src/components/im/SessionModelChip.tsx:63-252`
- Delete: `renderer/src/components/hub/RemoteSessionPanel.tsx`（及 `.test.tsx`）、`renderer/src/components/hub/RemoteSteerComposer.tsx`（及 `.test.tsx`）、`renderer/src/components/hub/RemoteSessionStatusInline.tsx`、`renderer/src/stores/remote-session.view.ts`（及 `.test.ts`）
- Modify: `renderer/src/components/task-board/TaskDetailPanel.tsx:77`（改从 `lib/remote-session` 取 `shortNodeId`）
- Test: `renderer/src/components/im/MentionInput.remote.test.tsx`（新）、`renderer/src/components/im/RemoteSessionPill.test.tsx`（新）、`renderer/src/components/im/SessionTargetCapsule.test.tsx`（增补）、`renderer/src/components/im/SessionModelChip.test.tsx`（增补）、`renderer/src/components/layout/MiddlePanel.test.tsx`（改写远端分支用例）

**Interfaces:**
- Consumes: Task 10 的 `isRemoteSession` / `remoteOnline` / `remoteSendCapable`；Task 6 的 `SessionSummary.remote`；Task 9 的 `ipc.session.setRemoteViewed`。
- Produces:
  ```tsx
  // components/im/RemoteSessionPill.tsx —— 头部状态胶囊（定值见设计 §9 第 2 项）
  export function RemoteSessionPill({ session }: { session: SessionSummary }): React.JSX.Element | null;
  // MentionInput：data-testid="composer-remote-offline"（离线占位）、"composer-remote-oldversion"（旧版占位）
  ```

- [ ] **Step 1: 写失败测试**：
  - `MentionInput.remote.test.tsx`（把活动会话设为远端会话；沿用 `MentionInput.test.tsx` 的 mock 方式）：渲染后页面上**没有**「选择 Agent / 选择技能 / 引用文件 / 引用其他会话 / 引用任务」五个按钮（按 `aria-label` 或既有 testid 查）；有占位文案「有什么可以帮你的？Enter 发送，Shift+Enter 换行」；键入 `/` 不出现斜杠菜单、键入 `@` 不出现提及菜单；输入文字按 Enter → 调 `sendMessage(body)`。远端会话挂载时 `ipc.session.setRemoteViewed` 被调 `(sessionId, true)`，卸载时 `(sessionId, false)`。
  - 同文件：hub 不在线 → 显示 `composer-remote-offline` 且文案「节点离线，恢复后可继续发送」，输入框 `disabled`；hub 在线但对端离线 → 同上；对端版本过低且任务已终态 → `composer-remote-oldversion` 且文案「对方节点或 hub 版本过旧，升级后可对话」；`remote.state === 'gone'` → 占位「对端会话已不存在」。
  - 同文件：本会话有 `status:'streaming'` 的行且对端在线 → 有 `aria-label="停止"` 的按钮，点击调 `ipc.session.stopAll(sessionId)`；对端离线时同一数据下没有该按钮。
  - `RemoteSessionPill.test.tsx`：在线 → 文案「实时」；离线 → 「已断开 · 重连后恢复」；非远端会话 → 不渲染。
  - `SessionTargetCapsule.test.tsx` 增补：远端会话渲染只读胶囊，文案「办公机 · 投标项目部」，无 `capsule-chevron`，点击调 `onOpenMembers`，不调 `updateSessionTarget`；`kind:'chat'` 的空远端会话同样不可切换。
  - `SessionModelChip.test.tsx` 增补：远端会话渲染芯片，文案取 `remote.agents` 里 `isLeader` 那位的 `modelName`，没有 `session-model-chip-main` 按钮、没有下拉箭头；`agents` 为空或主智能体 `modelName` 为 `null` → 不渲染。
  - `MiddlePanel.test.tsx`：原先断言「远端跟踪任务执行会话渲染 `RemoteSessionPanel`」的用例改写为——远端会话渲染 `MessageList`（沿用现有 `data-testid`）与 `MentionInput`，且页面文本不含「补充指令」；未绑定的 `out` 会话（`remote` 为 `null`）行为另立一例：见 Step 3 的过渡分支。

- [ ] **Step 2: 跑测试确认失败。**

- [ ] **Step 3: 实现**。
  - `MiddlePanel`：删除 `RemoteSessionPanel` 与 `RemoteSessionStatusInline` 的 import 和分支；`activeSession.kind === 'task_execution' && !localExecution` 这个条件若仍被 `HumanRequestPanel` / `MentionInput` 的挂载判断用到，改成 `isRemoteSession(activeSession) ? false : 原条件` 之外的**新单值** `legacyTracking = activeSession.kind === 'task_execution' && !localExecution && !isRemoteSession(activeSession)`：未绑定的 `out` 会话（hub 离线补不了绑定、或 `backfillRemoteBindings` 之前建的）仍要有东西可看——给它们渲染一条居中提示「此委派会话尚未关联到执行节点，连接 momo-hub 后自动关联」（`data-testid="remote-session-unbound"`）+ `MentionInput`（只读占位）。`HumanRequestPanel` 与 `MentionInput` 对远端会话照常挂载。
  - 头部顺序：标题 → `SessionTargetCapsule` → `RemoteSessionPill` → `SessionModelChip`。`SessionModelChip` 的渲染闸 `!activeSession.readOnly` 不变（远端会话 `readOnly` 为假）。
  - `MentionInput`：`trackingReadOnly` 分支不变（未绑定的 `out` 会话仍走它）；远端模式 = `isRemoteSession(activeSession)`，此时不挂 `InputToolbar`、不挂 hidden file input、不解析 `/` 与 `@` 的菜单触发、`stopVisible` 加 `remoteOnline(...)` 条件；三种远端占位按优先级 `gone` → `!online` → `!sendCapable && 任务终态` 渲染在编辑面位置，`disabled`。`useEffect` 里按 `activeSessionId` 调 `setRemoteViewed`（依赖变化时先对旧会话传 `false`）。
  - 删除四个旧文件及其测试；`TaskDetailPanel` 改 import。

- [ ] **Step 4: 跑测试确认通过**；`cd renderer && npx pnpm@9.0.0 vitest run src/components src/stores`；`grep -rn "RemoteSessionPanel\|RemoteSteerComposer\|RemoteSessionStatusInline\|remote-session\.view" src --include=*.ts --include=*.tsx | wc -l` 输出 `0`。

- [ ] **Step 5: Commit** — `feat(renderer): 远端会话走本地输入框与消息列表；旧远端面板下线`

---

### Task 12: 渲染层收尾——成员浮层只读、名字解析、撤回与克隆隐藏、本机工具不渲染

**Files:**
- Modify: `renderer/src/components/im/MembersPanel.tsx`
- Modify: `renderer/src/lib/useBotNames.ts`、`renderer/src/components/im/MessageList.tsx:247`、`renderer/src/components/im/MessageFrame.tsx:83`、`renderer/src/components/im/avatars.ts`
- Modify: `renderer/src/components/im/BubbleToolbar.tsx:19-30`、`renderer/src/components/im/MessageBubble.tsx`（`canUndo` 的计算处）
- Modify: `renderer/src/components/im/RoomList.tsx:1206-1208`、`renderer/src/components/im/RoomList.tsx`（会话行「执行中」脉冲点的数据源处）
- Modify: `renderer/src/components/layout/MiddlePanel.tsx:245-249`
- Test: 各被改组件的贴源测试（增补）；新 `renderer/src/lib/remote-names.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // lib/remote-names.ts（新）
  /** 'remote-agent:<x>' → agents 里按 slug 再按 name 匹配；'remote-operator:<nodeId>' → nodeName ?? shortNodeId */
  export function remoteDisplayName(sender: string, remote: SessionSummary['remote'], localNameOfSlug?: (slug: string) => { name: string; iconEmoji: string } | null): string | null;
  export function isRemoteSender(sender: string): boolean;
  ```

- [ ] **Step 1: 写失败测试**：
  - `remote-names.test.ts`：`remote-agent:architect` 在 `agents` 里按 `slug` 命中 → 「架构师」；只有 `name` 命中 → 用 `name`；都不命中 → `null`；`remote-operator:n1` → `nodeName`，`nodeName` 为 `null` → `shortNodeId('n1')`；本地成员名优先于对端给的 `name`。
  - `MembersPanel.test.tsx` 增补：远端会话列出 `remote.agents` 的名字，没有 `member-model-control`、没有「全部恢复默认」按钮、没有「暂无成员」类空态文案。
  - `useBotNames` / `MessageList`：远端会话里 `sender:'remote-agent:architect'` 的行头部显示「架构师」、头像 emoji 取本地同 slug 成员的 `iconEmoji`；`remote-operator:n1` 的行显示节点名。断言落在 `MessageList.test.tsx`（夹具加一个远端会话）。
  - `BubbleToolbar` / `MessageBubble` 增补：远端会话里不渲染撤回按钮（沿用其既有 testid）；非远端会话不变。
  - `RoomList.test.tsx` 增补：远端会话的右键菜单没有「用相同成员新开会话」；hub 离线时 `streaming` 的远端会话行不显示「执行中」脉冲点，hub 在线且对端在线时显示。
  - `MiddlePanel.test.tsx` 增补：远端会话头部没有 `RoomToolBudgetBadge` 与 `InFlightPanel`（按既有 testid / `aria-label`），有导出按钮。

- [ ] **Step 2: 跑测试确认失败。**

- [ ] **Step 3: 实现**。`useBotNameMap` 对 `isRemoteSender` 的 id 调 `remoteDisplayName`；头像：`MessageFrame` 对远端发送者取本地同 slug 成员的 emoji，取不到回落 `avatarEmoji`。`canUndo` 的计算处加 `!isRemoteSession(会话)`。`RoomList` 的克隆条件加 `!isRemoteSession(menu.session)`。

- [ ] **Step 4: 跑测试确认通过**；`cd renderer && npx pnpm@9.0.0 vitest run src/components src/stores src/lib`；仓库根 `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`。

- [ ] **Step 5: Commit** — `feat(renderer): 远端会话的成员浮层只读、名字解析与本机操作隐藏`

---

### Task 13: 回环集成测试、全量门禁、文档

**Files:**
- Create: `electron/tests/hub/remote-session-loopback.test.ts`
- Modify: `AGENTS.md`（项目概述加一条；「常见陷阱」如有新坑各加一行）、`docs/specs/2026-12-25-remote-session-parity-design.md`（状态行改「步 1 已实施」，文末加「附录 B：实施期修订」）、`.omo/feature-matrices/2026-12-25-remote-session-parity.md`（W5 回填步 1 的证据）
- Test: 上述新文件 + 全量门禁

**Interfaces:**
- Consumes: Task 5 的 `createSessionServer`、Task 4 的 `ViewServer`、Task 8/9 的引擎与 `projectFrames`、生产 ports 的 `project`。

- [ ] **Step 1: 写回环集成测试**。同一个测试库里模拟两个节点：「主节点」会话 `s-master` 带绑定行（`nodeId:'n-child'`、`remoteSessionId:'s-child'`、`workspaceName` 同名），「子节点」会话 `s-child` 登记在 `session_remote_owners`。一个 fake `hubRequest` 把引擎发出的请求就地转给本进程的应答器：`session.send` → `createSessionServer(测试 ports).handleSessionRequest`；`view.subscribe` → `ViewServer.handleViewRequest`；`view.messages` → 同上；并在每次 `view.tail` 到达时把载荷里的帧转成 `onAppended`。用例：
  - 子节点 `s-child` 里已有 3 条消息（owner 直落行、agent 的 `thinking_delta + text_delta + tool_call_start/result + final`、system 直落行）。主节点 `prepare('s-master')` 后：`s-master` 里按顺序有 owner 行、`sender:'remote-agent:…'` 的行（事件含 `text_delta`、`tool_call_start`、`tool_call_result`、`final`、`remote_thinking` 各至少一条且都带 `mirror:true`）、system 行；`status` 都已终态；绑定行 `lastRemoteSeq` 等于子节点该会话 `message_events` 的最大 rowid。
  - 引擎 `send('s-master', '接着说')` → `s-child` 里多一条 `sender:'owner'`、`source:'hub'` 的行，其 `id` 等于主节点本地那条 owner 行的 `id`；随后一轮 `onAppended` 后 `s-master` 里该 id 的行**只有一条**。
  - 子节点再跑一轮新回复后 `syncNow('s-master')` → 新行出现、旧行事件数不变。
  - 把 `s-child` 行删掉后 `prepare` → 绑定行 `gone === true`。
  - 事件数超过 2000 的长会话：`pullEarlier` 连续调用直到返回 `false`，主节点拿到的行数等于子节点的消息数。

- [ ] **Step 2: 跑新测试确认通过**（这是集成用例，组件已就位；若有红，按 `momo-debug-rules` 先复现后修，修在组件任务的范围里并补该任务的回归锁）。

- [ ] **Step 3: 全量门禁**（两个 workspace **依次**各跑一遍，命令前先切 Node 24）：
  - `cd electron && node scripts/test.mjs`（汇总行须与「文件数 / 用例数」口径一致，失败只允许 Global Constraints 列的已知偶红）
  - `cd renderer && npx pnpm@9.0.0 vitest run`
  - 仓库根 `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint && npx pnpm@9.0.0 build`
  - 改动 / 新增的 electron 测试文件逐个 `cd electron && npx eslint tests/<file>` 0 error。
  - `electron/dist/main` 的静态导入环：成员与合并基 `93843245` 逐字相同（4 个环 61 / 8 / 3 / 2），新增的边无一落在环里；新增模块不 import `electron` 运行期依赖。
  - 真实库只读核对（`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1' "SELECT name FROM workspaces"`）前后一致、无夹具名；无孤儿 vitest worker。

- [ ] **Step 4: 文档**：
  - `AGENTS.md`：项目概述加「远端会话（步 1）」一条（要点：子节点是正本、主节点留副本、`session.*` 通道、旧远端面板下线、hub 1.15 前置、步 2 / 3 待做），「关键文档」加设计与本计划两行，关键命令不变。
  - 设计稿：状态行改「已批准；步 1 已实施（分支 `feat/remote-session-parity`）」；文末加「附录 B：实施期修订」，把执行台账里的每条 Ruling 抄成一节。
  - 矩阵 W5：给 A、B 两组每格填测试名（文件 + 用例名）或显式「待验证：需 hub 1.15 真机」。

- [ ] **Step 5: Commit** — `test(hub): 远端会话回环集成测试；步 1 全量门禁与文档回填`

---

## 执行期裁量的留痕

执行中做的任何 Ruling 都记进 `.superpowers/sdd/<本计划>/progress.md`，并在 Task 13 的「附录 B」里抄录。已预先裁定的两条：

- **hub < 1.13 不做纯文本降级投影**：设计 §7.10 原表「任一侧 < 1.13 → legacy 文本行投影」在本计划里落为「只读 + 提示升级 hub」。当前 pin 已是 1.14.0，再往后兼容两版之前的 hub 不值得它的复杂度；代价是极老 hub 的用户在升级前看不到远端会话的历史。
- **`session.open` 不在本计划**：它只服务「直接新建」（步 3），`SESSION_RPC` 步 1 只含 `send / stop`。
