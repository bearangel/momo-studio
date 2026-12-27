# 远端会话 · 步 1「看与说」实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让主节点上的委派跟踪会话变成本地同款（`MessageList` + 悬浮输入框），子节点是正本、主节点按事件序号留副本，任务结束后可以在同一个会话里接着聊。

**Architecture:** hub 协议 1.15 增量在 studio 侧先用本地镜像常量（`hub/session-wire.ts`）。子节点：登记表 + 三个应答器（`session.send / stop / events`；`open` 属步 3）+ 直落行事件化；主节点在会话「热」的时候每 500ms 拉一页**原始事件**，子节点只在出口清洗一次（思考内容不出子节点）。主节点：绑定表 + 复制器（原始事件 → 本地 `messages / message_events`，镜像专用事件缓冲推送）+ 引擎（定位 / 拉取同步 / 轮询 / 发送 / 停止），会话 IPC 加远端分支；渲染层删除旧远端面板，一律走本地组件，只加「远端模式」的几处闸。帧聚合器增量（Task 3）保留为默认关闭、无消费者的可选能力；帧页按序号开窗（Task 4）是给既有「查看节点工作空间」查看器的修复，不在远端会话的数据通道上。

**Tech Stack:** TypeScript（Electron 主进程 CommonJS）、better-sqlite3、vitest（electron 经 `electron/scripts/test.mjs` 在 Electron node 模式跑；renderer 贴源 colocated）、React + zustand。

**Spec:** `docs/specs/2026-12-25-remote-session-parity-design.md`（执行者须与计划一并阅读；本计划只覆盖 §10 的「步 1 · 看与说」，§7.9 直接新建与 §7.8 请求转发不在本计划内）。

> **实施期修订（2026-12-26，设计附录 B）：** 数据通道从「帧」改为「原始事件复制」。Task 5 / 7 / 8 / 8b / 9 / 10 / 13 已按新通道改写；Task 3 / 6 / 11 / 12 不受影响，Task 4 的帧增量接线已在修复轮 2 删除（各任务标题下有注记）。

## Global Constraints

- 中文注释 / 文档；Conventional Commits；特性提交**不动版本号**。
- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`。
- 本机 shell 默认 node 是 v26；每条命令前先 `source ~/.nvm/nvm.sh && nvm use 24 >/dev/null`。
- electron 测试一律 `cd electron && node scripts/test.mjs tests/<path>`（不裸 vitest / 裸 node）；改动的 electron 测试文件手工 `cd electron && npx eslint tests/<file>` 0 error（electron 的 lint 脚本只扫 `src/`）。renderer 测试 `cd renderer && npx pnpm@9.0.0 vitest run src/<path>`。
- 测试夹具：临时 `AP_USER_DATA_DIR` + `runMigrations()` + `closeDb()`（照 `electron/tests/hub/view-server.test.ts` 顶部）；绝不写真实用户库；钥匙串用 `setKeychainImpl(fake)`。
- 计划里的文件行号是写计划时的位置，以实际代码为准，按符号名定位。
- 镜像写入**不得**经过 `getEventBuffer()` 的生产缓冲（它的 `onFlush` 会跑写拦截检测 `inspectEventBatch`，镜像来的工具结果会在主节点误弹授权卡）——用镜像专用的 `MessageEventBuffer` 实例，`onFlush` 只推 `session:message_event_batch`。镜像事件载荷一律带 `mirror: true`。
- 新模块不在 `hub/remote-session-*.ts` 里静态 import `agent/*`、`im/session-service`——经端口注入，生产装配在 `hub/index.ts` 与 `ipc/index.ts`。`im/` 与 `task/` 不 import `hub/index`、`agent/router-bootstrap`（既有纪律）。
- **不得引入静态导入环**（执行期补入，Task 9 评审 Important 1）：源码口径（静态值导入 + 值 re-export、跳过 `import type` 与 `import()`）四个既有环，成员**只减不增**、新增环内边 0 条；本分支新增的模块不得出现在任何环里。会闭合到 `hub/index` 的重依赖（`agent/*`、`im/session-service` 等）要么抽成只依赖 `storage/*` 的叶子（如 `im/session-title.ts`），要么启动期动态 import 预加载（如 `hub/session-server-ports.ts`）——不要经装配根注入（`hub/index` 与 `agent/*` 同在大环里，注入会新增环内边）。复核脚本：`.superpowers/sdd/2026-12-25-remote-session-parity-step1/import-cycle-scan.mjs`（gitignored；Task 13 把它作为 `electron/scripts/import-cycle-scan.mjs` 入库，届时改指仓库内路径）。
- 帧聚合器的 `ext` 能力（Task 3）保留为**默认关闭、无消费者**的可选能力：`ext` 关闭时聚合器的输出与改前逐字相同，既有 `view-frames` / `view-server` 用例一个不改；`view-server` 不传 `ext`（Task 4 修复轮 2 已删接线）。远端会话的数据通道是 `session.events`（原始事件分页），与帧协议无关。
- **子节点出口清洗只在一处**：`sanitizeEventForWire`（思考内容不出子节点、`steer.context` 与派发嵌套标记剥掉、载荷加 `mirror: true`）；子节点自己的库一行不动。**主节点入口无条件覆盖** `mirror: true` 与 `remoteSeq`（不信任线上载荷）；`last_remote_seq` 只在一页全部落库之后推进。
- **「事件序号」指子节点 `message_events.rowid`**（跨消息的全序）：线协议的 `seq` / `afterSeq`、主节点载荷里的 `remoteSeq`、绑定行的 `last_remote_seq`、引擎与复制器里的「seq」一律是它。表里的 `seq` 列是**单消息内**序号（`UNIQUE(message_id, seq)`，主键是 TEXT `id`），不要拿来排序或比较——分页、取最大、比较一律 `rowid`。（`AGENTS.md`「架构关键点」里「`message_events.seq` 自增主键」一句与真实 schema 不符，Task 13 改准。）
- 远端会话的首次同步从序号 0 按页追平全部历史（没有「向前翻历史」方向）；主节点在会话被看着或本机刚发过消息时才轮询，不看着的远端会话不后台同步。
- 不改任务生命周期 / 派发链 / 两段式验收；`task.*` 协议语义不变。
- 界面定值以 `.omo/previews/2026-12-25-remote-session-parity.html` 为准（设计 §9）。
- **加迁移必须移交末位哨兵**（执行期补入，Task 1 评审 Critical 1）：本仓十余个既有测试断言 `loadMigrations()` 的末位版本号（`tests/storage/` 下 `migration-08x…097`、`099-momo-task-edit-tools`、`skill-categories-repo`、`team-capabilities-migration`、`migrations/092_provider_models_kind`），新迁移落地时把它们逐个改指新版本号、注释同步，被取代的那一条改成 `toContain(<旧版本号>)`，并在新迁移的测试里补一条「新版本注册为末位迁移」锁（末位 + 版本唯一 + 升序）。
- 在 worktree `feat/remote-session-parity` 执行；每任务一个 commit，提交前跑该任务的相关单测。
- 已知环境偶红（与本计划无关，单跑 3 次全过即非回归）：`tests/sandbox/win-process-view.test.ts` 的深路径断言、`seatbelt-behavior.darwin.test.ts` 的环境探针、`runtime-loop-guard-bg-read` 与 `shell-background` 的两条计时用例。

## Review Focus

1. **自己发的消息回流成两条**：主节点先落 owner 行（`id = clientMessageId`），子节点用同一 id 落行，复制器对已存在的同 id 行不重建、不改 `body`；并发同步抢先把头复制过来时 `send` 不再插入（Task 7 幂等用例、Task 9「不重复落行」用例）。
2. **序号推进早于落库**：`replicate` 抛错或应答不成形时 `last_remote_seq` 不得推进，否则这一段事件永久丢失；重投同一页必须幂等（Task 7、Task 8）。
3. **存量会话首同步顺序错乱**：首轮同步的每一页都用对端真实时间、不钳到本地最末行（否则「验收通过」系统卡会排在全部回复之前，且落库后不可恢复）；标志按「首轮是否已追平」持久化，不按每页现算（Task 7 时间规则用例、Task 8 多页用例）。
4. **思考内容出子节点**：`session.events` 应答里任何 `thinking_delta` / `thinking` 事件的载荷恰为 `{ mirror: true }`，`thinking_truncated` 不出现（Task 5 清洗用例、Task 13 回环）。
5. **镜像事件触发本机的断网卡 / 写授权卡**：主进程走专用缓冲不过 `inspectEventBatch`；渲染层 `applyEventBatch` 对 `mirror: true` 的事件不做断网检测（Task 8b、Task 10 反向用例）。
6. **开机清扫把镜像行标失败**：`sweepStaleStreaming` 必须跳过 `source='hub'` 的行（Task 2 变异自证）。
7. **流式行永远停在 streaming**：对端终态的头到达后本地行必须终态且 `body` 写上；终态之后迟到的 `streaming` 头不得改回去（Task 7）。
8. **旧版本下的发送**：hub 或对端协议 < 1.15 时 `send` / `stop` 在发 RPC 之前拒绝（`oldVersion`），零请求、零落库（Task 9 预检用例）。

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

- [x] **Step 1: 写失败测试**（`tests/storage/sessions/remote-bindings.test.ts`，夹具照 Global Constraints）。逐条断言：
  - `runMigrations()` 后 `session_remote_bindings` / `session_remote_owners` 两表存在，`human_requests` 有列 `remote_session_ref`。
  - 建工作空间与会话后 `insertRemoteBinding({ sessionId, origin: 'delegation', nodeId: null, groupId: 'g1', workspaceName: '投标项目部' })` → `getRemoteBinding` 读回 `gone === false`、`lastRemoteSeq === 0`、`historyExhausted === false`、`remoteSessionId === null`；`isRemoteBoundSession(sessionId) === true`。
  - `updateRemoteBinding(id, { remoteSessionId: 'rs-1', lastRemoteSeq: 42, gone: true })` → 读回三值，且 `updatedAt` 被推进：`vi.useFakeTimers()`，插入后把系统时间拨快 1 秒再更新，断言 `updatedAt > created.updatedAt`（执行期订正：原写法 `updatedAt ≥ createdAt` 恒真，删掉 bump 也过）。
  - 末位迁移哨兵：`loadMigrations()` 的末位是 100、版本号唯一且升序；既有测试里断言末位为 99 的那些逐个改指 100（见 Global Constraints）。
  - `findRemoteBindingByRemoteSessionId('rs-1')` 命中；第二个绑定行写同一个 `remoteSessionId` 抛 `UNIQUE` 约束错误。
  - 删除该会话行（`deleteSession`）→ 绑定行消失；`upsertRemoteOwner` 两次（同 `sessionId` 不同 `ownerNodeId`）只留一行且取后写值，删除会话后登记行消失；`getRemoteOwner(未知) === null`。

- [x] **Step 2: 跑测试确认失败** — `cd electron && node scripts/test.mjs tests/storage/sessions/remote-bindings.test.ts`，预期因模块不存在而失败。

- [x] **Step 3: 实现**。迁移 SQL 逐字：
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

- [x] **Step 4: 跑测试确认通过**，并跑 `node scripts/test.mjs tests/storage/workspace-teardown-audit.test.ts tests/storage/workspace-teardown.test.ts`（归属审计锁必须仍绿：两张新表的 `session_id` 带级联）。

- [x] **Step 5: Commit** — `feat(storage): 远端会话绑定表与登记表（迁移 100）`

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

- [x] **Step 1: 写失败测试**（`tests/storage/messages/insert-message-remote.test.ts`）：
  - `insertMessage({ …, createdAt: 1700000000000 })` → 读回 `createdAt === 1700000000000` 且 `updatedAt === 1700000000000`；不传 `createdAt` → `createdAt` 落在调用前后 `Date.now()` 之间（既有调用方零变化）。
  - `insertMessage({ …, source: 'hub' })` 读回 `source === 'hub'`。
  - `setInsertMessageSink(fn)`：插入一行后 `fn` 收到该行（`id` 相同）；`fn` 抛错 → `insertMessage` 仍返回该行、不抛；`setInsertMessageSink(null)` 后不再调用。
  - 给一行插 3 个事件后 `deleteEventsByMessage(id)` 返回 3，再 `listEventsByMessage(id)` 为空。
  - `sweepStaleStreaming`：两行 `status='streaming'`，一行 `source='local'`、一行 `source='hub'` → 清扫后本地行 `status === 'failed'` 且多一条 `final` 事件；镜像行仍是 `'streaming'`、事件数不变。

- [x] **Step 2: 跑测试确认失败。**

- [x] **Step 3: 实现**。`insertMessage`：`const now = Date.now(); const createdAt = input.createdAt ?? now;` 并把它写进 `created_at` 与 `updated_at` 两列；函数末尾 `try { sink?.(row) } catch (err) { logger.warn(…) }`（先 `return` 值算好再调 sink）。`sweepStaleStreaming` 的 SELECT 加 `AND source <> 'hub'`。

- [x] **Step 4: 跑测试确认通过**；并跑 `node scripts/test.mjs tests/storage/messages tests/task/resume`（既有用例不改全绿）。

- [x] **Step 5: Commit** — `feat(storage): insertMessage 认 createdAt 与插入后挂钩；开机清扫跳过镜像行`

---

### Task 3: 子节点帧聚合器增量（按 hub 版本门控）

> **实施期修订（2026-12-26）：** 数据通道改走原始事件（设计附录 B）后，本任务的帧增量能力**保留为默认关闭、无消费者**——`view-server` 不再传 `ext`。本任务已按原计划完成并通过评审，不回改。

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

- [x] **Step 1: 写失败测试**（增补到 `tests/hub/view-frames.test.ts`，新 `describe('帧增量（ext）')`）。行构造沿用文件内既有 helper，补 `source` 列（本地行 `'local'`、远端来源的 owner 行 `'hub'`）：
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

- [x] **Step 2: 跑测试确认失败**（新用例红；既有用例此时因 `source` 缺列可能需要补 helper——补 helper 不改断言）。

- [x] **Step 3: 实现**。`aggregate()`：`owner` 判定不变；`TextAgg` 增 `system: boolean`、`source: string`；`message` / `thinking` 累加器各一（按 `messageId`）；`ext` 为假时完全不进新逻辑。帧的 `seq` / `streaming` 规则照设计 §6.3 的两张表。帧对象本身不带 `firstRowid`：`emit` 同时把 `agg.firstRowid` 记进内部映射，经 `aggregateFramesDetailed` 与 `TailAggregate.firstRowids` 两条旁路给出。

- [x] **Step 4: 跑测试确认通过**（文件内既有用例一个不改）。

- [x] **Step 5: Commit** — `feat(hub): 帧聚合器增量——生命周期帧、思考占位帧与发言者字段（按版本门控）`

---

### Task 4: 子节点帧页按序号开窗 + `view-server` 接版本门

> **实施期修订（2026-12-26，修复轮 2）：** 本任务原含「`view-server` 接版本门、传 `{ ext, agentLabel }`」——数据通道改走原始事件（设计附录 B）后该接线无消费者，已在修复轮 2 删除（`frameExtEnabled` / `ViewServerOpts.agentLabel` 及其用例）。保留的是帧页按序号开窗、两个方向的整帧保证与尾流守卫（既有「查看节点工作空间」查看器的修复）。下文与 ext 接线相关的条目以此为准。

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

- [x] **Step 1: 写失败测试**（增补 `describe('帧页按序号开窗')` 与 `describe('帧增量版本门')`；夹具用文件内原生 SQL helper 造事件，`fakeClient({ protoVer })`）：
  - 造 2500 条 `text_delta` 分属 30 条消息（每条消息首尾各一个事件，`final` 收尾）。`view.messages { wire: 2, fromSeq: 0, limit: 10 }` 返回最新 10 帧且 `hasMore === true`；用返回帧里最小的 `seq` 当 `fromSeq` 连续翻，直到 `hasMore === false`：共拿到 30 帧、无重复、每个 `content` 等于该消息全部 delta 的拼接（整帧，不是前缀）。
  - `afterSeq = 第 5 条消息首事件的 rowid` → 返回其后全部帧、`hasMore === false`、最小 `seq > afterSeq`。
  - 窗口边缘：构造一条事件数超过单次读取行数的消息（实现里把单窗行数做成可注入的常量或私有静态字段，测试把它调小）→ 向后翻页时该消息要么整帧返回、要么不返回，**绝不返回半个**。
  - 版本门：`fakeClient({ protoVer: '1.14.0' })` 下 `view.subscribe { wire: 2 }` 后触发一轮 `tick` → `request` 收到的 `view.tail` 载荷里 `frames` 每帧 `kind ∈ ['text','tool','user','steer']` 且没有 `messageId / senderSlug / senderName / origin / system / status / error` 任何一个键；`view.messages { wire: 2 }` 应答同理。`protoVer: '1.15.0'` → 同样的数据下出现 `message` 帧。
  - `agentLabel` 注入 `() => ({ slug: 'x', name: 'X' })` 且 `protoVer '1.15.0'` → agent 帧带 `senderSlug: 'x'`。
  - **尾流不冻结**（执行期补入，Task 3 评审 Important 1）：`ext` 打开（`protoVer: '1.15.0'`），一条 agent 消息在 `final` 之前有 2500 条 `thinking_delta`；`view.subscribe { wire: 2 }` 后连跑若干轮 `tick` → 最后一轮上行的帧里 `message` 帧 `status === 'done'`、`thinking` 帧 `streaming === false`；随后给同一会话再插一条新消息并 `tick` → 新消息的帧照常上行（游标没有被钉回旧窗口）。改前这个夹具会冻结：读取窗恒截在 `readFrom + 1999`，成功回调把 `cursor` 钉回去，下一拍读到同一批行。
  - `agentLabel` 抛错：注入 `() => { throw new Error('boom'); }` → `tick` 不抛、帧照常上行且不带 `senderSlug / senderName`。

- [x] **Step 2: 跑测试确认失败。**

- [x] **Step 3: 实现**。
  - `sessionEvents` 的 SELECT 增 `m.source AS source`，`toFrameEventRow` 透传。
  - `ext = protocolSupports(client?.hubProtoVer() ?? '', VIEW_FRAME_EXT_REQUIRED_MINOR) && client !== null`；`messages` 应答与 `tickFrames` 都按它传 `{ ext, agentLabel }`；发上线的帧剥掉 `firstRowid`。
  - `tickFrames` 加**尾流不冻结守卫**（执行期补入）：每拍先取该会话当前最大事件 rowid（一条 `MAX(rowid)` 查询）；读取窗起点取 `max(原 readFrom, maxSeq - FRAME_ROWS_CAP + 2)`，保证窗口永远包含最新一行；成功回调里 `cursor` 只朝前推进（取 `max(旧 cursor, 末行 seq)`）。窗口被守卫裁掉头部的帧是**截断视图**（Task 7 的尾缀规则负责跳过，本任务不管落库）。注释写明这个守卫挡的是什么（未终态帧首距游标超过 `FRAME_ROWS_CAP` 时，原实现会把 `cursor` 钉回 `readFrom + 1999`、该订阅的实时尾流从此冻结）。
  - `ViewServerOpts.agentLabel` 的缺省实现（按本库成员表解析 slug 与 name）：每次调用包 `try / catch`，抛错按 `null` 处理并 `logger.warn`，并在单拍内按 sender 记忆化（聚合器每帧调一次）。
  - `assembleFramePage` 改用 Task 3 的 `aggregateFramesDetailed`（帧带 `firstRowid`），应答前剥掉 `firstRowid`；`tickFrames` 继续用 `aggregateTail`（线上帧不带 `firstRowid`）。按设计 §7.1.2：`afterSeq` 向前升序开窗；`fromSeq` / 最新页向后降序开窗，丢掉 `firstRowid <= 窗口首行 rowid` 的帧（`firstRowid` 是**窗口相对**的——恰在窗口首行开始的帧分不清是整帧还是被截了头；续读直到窗口首行所在帧的帧首也落在窗口之内，或读到会话开头为止），不足 `limit` 帧就续读；单次读取行数有上界（沿 `FRAME_ROWS_CAP`），到上界仍不足则返回已有的整帧并 `hasMore: true`。`subscribe` 里的 `openStarts` 种子仍读尾窗，不改。

- [x] **Step 4: 跑测试确认通过**（既有用例不改；原尾窗语义若有用例固化了「翻到窗口尽头回空页」，按新事实改写该一条并在提交说明里点名）。

- [x] **Step 5: Commit** — `feat(hub): 帧页按序号开窗，两个方向保证整帧；帧增量按 hub 版本门控`

---

### Task 5: 子节点登记、`send / stop / events` 应答器、直落行事件化

**Files:**
- Modify: `electron/src/main/hub/session-wire.ts`（`SESSION_RPC` 加 `events`；加 `SESSION_EVENTS_PAGE_MAX`、`SESSION_EVENTS_PAGE_BYTES_MAX`、`SessionEventsReq`、`SessionEventWire`、`SessionMessageHead`、`SessionEventsRes`）
- Create: `electron/src/main/hub/session-server.ts`
- Create: `electron/src/main/hub/session-server-ports.ts`
- Modify: `electron/src/main/hub/delegation-runner.ts`（`DelegationRunPorts` 增可选端口；两处 `createDelegatedSession` 之后各调一次）、`electron/src/main/hub/delegation-ports.ts`（生产实现该端口）
- Modify: `electron/src/main/im/session-service.ts`（`sendUserMessage` 增 `messageId?`、`remoteOrigin?`）
- Modify: `electron/src/main/hub/index.ts`（`handleHubRequest` 增 `session.*` 路由；`initHub` 装直落行挂钩与登记回填）
- Test: `electron/tests/hub/session-server.test.ts`、`electron/tests/hub/session-server-wire.test.ts`、`electron/tests/hub/direct-row-events.test.ts`、`electron/tests/hub/delegation-runner.test.ts`（增补）、既有 `sendUserMessage` 测试文件（增补）

**Interfaces:**
- Consumes: Task 1 的 `remote-owners` 仓库；Task 2 的 `SESSION_RPC`、`SESSION_SEND_BODY_MAX`、`setInsertMessageSink`、`isRemoteBoundSession`；Task 3 的 `direct_body` 事件类型。

> **实施期修订（2026-12-26，修复轮 1）：** ① 启动期的两个调用（装直落行挂钩、登记回填）收进 `hub/session-server-ports.ts` 的 `bootRemoteSessionChildSide()`，三步各自 try/catch + warn，任何失败都不挡 `startClient`；② 登记回填只补缺（已登记的跳过，绝不覆盖 `group_id`——委派账本在正常路径上不带 `groupId`），并对「会话已删、账本还在」的记录逐条容错；③ 启动时给已登记会话里**零事件**的 owner / system 行各补一条 `direct_body`（升级前的直落行没有事件，否则永远到不了主节点）；④ 协议包的 `RequestEnvelope` 不带请求方节点 id，应答器无法核对请求方归属——鉴权依赖 hub（step 4 评估由 hub 在载荷里填请求方）；⑤ 正文上限按 UTF-8 字节计；⑥ 应答带 `pageMaxSeq`（本页返回的原始行——字节上限截断之后、清洗之前——的最大序号，空页为 0；主节点按它推进游标，见 Task 8 的注记）。下文与这六点相关的条目以此为准。
- Produces:
  ```ts
  // hub/session-wire.ts（新增；主节点与子节点共用这一份镜像）
  export const SESSION_EVENTS_PAGE_MAX = 500;              // limit 的上界
  export const SESSION_EVENTS_PAGE_BYTES_MAX = 2 * 1024 * 1024;  // 一页事件载荷的累计上界
  export interface SessionEventsReq { groupId: string; targetNodeId: string; sessionId: string; afterSeq?: number; limit: number }
  export interface SessionEventWire { seq: number; messageId: string; eventType: string; payload: Record<string, unknown>; createdAt: number }
  export interface SessionMessageHead { id: string; sender: string; senderSlug?: string; senderName?: string;
    source: 'local' | 'matrix' | 'hub'; status: 'streaming' | 'done' | 'failed' | 'aborted'; body: string; createdAt: number }
  export interface SessionEventsRes { events: SessionEventWire[]; messages: SessionMessageHead[]; agents: SessionRemoteAgent[]; hasMore: boolean }
  // hub/session-server.ts（纯逻辑，端口注入；不 import electron / agent / im / storage）
  export interface SessionRawEvent { seq: number; messageId: string; eventType: string; payload: Record<string, unknown>; createdAt: number }
  export interface SessionRawMessage { id: string; sender: string; source: string;
    status: 'streaming' | 'done' | 'failed' | 'aborted'; body: string; createdAt: number }
  export interface SessionServerPorts {
    acceptTasks(): boolean;
    allowGroupView(): boolean;
    isRemoteOwnedSession(sessionId: string): boolean;
    isTurnInFlight(sessionId: string): boolean;                       // 生产 = isLaneOccupied
    agentLabel(sender: string): { slug?: string; name?: string } | null;
    sessionAgents(sessionId: string): SessionRemoteAgent[];           // 会话成员快照（队长 + 成员）
    sendRemoteMessage(input: { sessionId: string; body: string; messageId: string }): Promise<void>;
    stopSession(sessionId: string): void;
    /** 清洗前的读取（见 Step 3 的取数规则）；会话不存在 → null */
    readEvents(input: { sessionId: string; afterSeq: number; limit: number }):
      { events: SessionRawEvent[]; messages: SessionRawMessage[]; hasMore: boolean } | null;
  }
  export const SESSION_ERROR_TEXT = {
    acceptOff: '本节点已关闭任务委派接受，不受理远端会话消息',
    notFound: '会话不存在或不受理远端会话消息',
    viewOff: '本节点已关闭「允许本组查看」，不提供远端会话内容',
    bodyInvalid: '消息正文不能为空',
    bodyTooLarge: '消息正文超过上限（32 KiB）',
  } as const;
  export function createSessionServer(ports: SessionServerPorts): {
    handleSessionRequest(req: RequestEnvelope): Promise<HubResponderResult>;
  };
  /** 出口清洗（设计附录 B2）：思考事件只留类型与镜像标记；thinking_truncated 整行不发；steer 剥 context；
   *  工具事件剥派发嵌套标记；保留下来的事件载荷一律加 mirror: true。返回新对象，入参不被改动 */
  export function sanitizeEventForWire(evt: SessionRawEvent): SessionEventWire | null;
  export function projectMessageHeads(messages: readonly SessionRawMessage[],
    agentLabel: (sender: string) => { slug?: string; name?: string } | null): SessionMessageHead[];
  export function createDirectRowSink(deps: { isRemoteOwnedSession(sessionId: string): boolean;
    appendEvent(evt: { messageId: string; eventType: 'direct_body'; payload: { body: string } }): void }): (msg: MessageRow) => void;
  export function backfillRemoteOwnersFromDelegations(records: ReadonlyArray<{ sessionId: string; byNode: string; groupId?: string }>,
    upsert: (input: { sessionId: string; ownerNodeId: string; groupId: string | null }) => void): number;
  // hub/delegation-runner.ts —— DelegationRunPorts 新增可选端口
  registerRemoteOwner?(input: { sessionId: string; ownerNodeId: string; groupId: string | null }): void;
  // im/session-service.ts —— sendUserMessage 新增可选入参
  messageId?: string;      // 透传到 insertMessage 的 id
  remoteOrigin?: boolean;  // 消息行 source='hub'；跳过冲突检测与 #T 激活；路由照常
  ```

- [x] **Step 1: 写失败测试**：
  - `tests/hub/session-server-wire.test.ts`（纯函数，不需要库）：
    - `sanitizeEventForWire`：`thinking_delta { delta: '秘密' }` 与 `thinking { delta: '秘密' }` → 载荷恰为 `{ mirror: true }`；`thinking_truncated` → `null`；`steer { body, context: {…}, respond: true, receipt: 1 }` → 载荷恰为 `{ body, respond: true, receipt: 1, mirror: true }`；`tool_call_start { callId, toolName, args, isDispatch: true, subStreamSessionId, subAgentName, subAgentAvatar }` → 载荷恰为 `{ callId, toolName, args, mirror: true }`；`tool_call_result { callId, toolName, result, success, subStatus: 'dispatched' }` → 载荷恰为 `{ callId, toolName, result, success, mirror: true }`；`text_delta { delta }` → `{ delta, mirror: true }`；入参对象与其 `payload` 未被改动。
    - `projectMessageHeads`：每条消息一个头，`id / sender / source / status / body / createdAt` 逐一对应；agent 发送者经 `agentLabel` 得到 `senderSlug / senderName`（给出哪个带哪个），`agentLabel` 返回 `null` → 两键都不带；`owner` / `system` 发送者不带；`source` 不在并集里 → 按 `'local'`。
  - `tests/hub/session-server.test.ts`（fake ports，`vi.fn` 记录调用；请求信封照 `view-server.test.ts` 的构造方式）：
    - `session.send`：会话不在登记表 → `not_found` + `notFound`，其余端口未被调；登记在但 `acceptTasks()` 假 → `forbidden` + `acceptOff`，`sendRemoteMessage` 未被调；正文全空白 → `bad_request` + `bodyInvalid`；正文 32769 字节 → `bad_request` + `bodyTooLarge`。
    - 合法请求：`isTurnInFlight` 真 → `{ ok:true, payload:{ accepted:true, mode:'steer' } }`，`sendRemoteMessage` 收到 `{ sessionId, body, messageId: clientMessageId }`；假 → `mode:'turn'`。`clientMessageId` 不是合法 UUID → 传给 `sendRemoteMessage` 的 `messageId` 是一个合法 UUID 且不等于原值。`sendRemoteMessage` 抛 `new Error('RouterService 未就绪')` → `{ ok:false, …, message:'RouterService 未就绪' }`（`code` 取 `RpcErrorPayload['code']` 并集里最贴近的一个，在报告里注明选了哪个）。
    - `session.stop`：登记在 → `stopSession` 被调、`{ ok:true, payload:{ ok:true } }`；未登记 → `not_found`。
    - `session.events`：`isRemoteOwnedSession` 假 → `not_found`，`readEvents` 未被调；`allowGroupView()` 假 → `forbidden` + `viewOff`，`readEvents` 未被调；`readEvents` 回 `null` → `not_found`。
    - `session.events` 合法请求：`readEvents` 收到 `{ sessionId, afterSeq, limit }`（`afterSeq` 缺省 0，负数 / `NaN` → 0；`limit` 缺省 / 非正整数 → 200，超过 500 → 500）；应答 `{ ok:true, payload }` 的 `payload` 恰为 `{ events, messages, agents, hasMore }`——`events` 是 `readEvents` 结果逐条过 `sanitizeEventForWire`（返回 `null` 的不在内），`messages` 过了 `projectMessageHeads`，`agents` 等于 `sessionAgents(sessionId)` 的返回、每项恰为 `{ slug, name, isLeader, modelName }`，`hasMore` 原样透传。未知方法 → `unknown_method`。
    - 调用顺序：`session.events` 在 `allowGroupView()` 为假时不得读取事件内容（`readEvents` 未被调即证）。
  - `tests/hub/direct-row-events.test.ts`：登记会话里 `insertMessage` 一条 `sender:'owner'` 与一条 `sender:'system'` → 各有一条 `direct_body` 事件且 `payload.body` 等于正文；未登记会话同样插入 → 零事件；`sender` 为 agent 的行 → 零事件；`appendEvent` 抛错 → 消息行照常存在、不抛。
  - `backfillRemoteOwnersFromDelegations`：`sessionId` 非空的记录被 upsert（`ownerNodeId === byNode`、`groupId` 缺省 → `null`），空串被跳过，返回写入条数。
  - `delegation-runner` 增补：团队分支与单 agent 分支各断言 `registerRemoteOwner` 被调一次，入参 `ownerNodeId === evt.byNode`、`groupId === (evt.groupId ?? null)`；端口缺省（未提供）时不抛。
  - `sendUserMessage` 增补（放进既有的 `sendUserMessage` 测试文件，沿用其 mock 方式）：`messageId` 给定 → 落库行 `id` 等于它；`remoteOrigin:true` 且正文含 `#T-001` → 冲突检测与 `#T` 激活两个依赖的 mock 未被调用、行 `source === 'hub'`；路由照常发生。

- [x] **Step 2: 跑测试确认失败。**

- [x] **Step 3: 实现**。
  - `session-server.ts`：方法分派只在 `Object.values(SESSION_RPC)` 内。`session.events` 的顺序是登记校验 → 查看同意 → 参数归一 → 读取 → 清洗 → 成头 → 成员快照。
  - `session-server-ports.ts`：`sessionServerPorts(): SessionServerPorts`（生产实现：`createHubDelegationSettingsStore(getDb()).read().acceptTasks`、`createHubViewSettingsStore(getDb()).read().allowGroupView`、`isRemoteOwnedSession`、`isLaneOccupied`〔`agent/session-lane.ts`〕、`sendUserMessage({ sessionId, body, messageId, remoteOrigin: true })`、`getRouterService()?.stopAll(sessionId)`）。
    - `agentLabel` / `sessionAgents` 共用一段解析：成员实例 → `workspace_agent_members` 的 slug 与 `agent_definitions` 的 name；`modelName` **只经** `agent/member-model.ts` 的 `resolveMemberModel(instanceId)`（不直读定义的模型字段——`tests/agent/member-model-lookup-lock.test.ts` 的直读锁会红）；`sessionAgents` 的成员清单取 `storage/sessions/repo.ts` 的 `listSessionMembers(sessionId)`，解析不出的成员跳过。
    - `readEvents` 的取数规则：`message_events e JOIN messages m ON m.id = e.message_id WHERE m.session_id = ? AND e.seq > ? ORDER BY e.seq ASC`，取 `limit + 1` 行判 `hasMore`；**字节上限**——按 `payload_json.length` 累计，加上当前这条会超过 `SESSION_EVENTS_PAGE_BYTES_MAX` 时在当前这条**之前**截断（当前这条留到下一页，`hasMore` 为真）；页内一条都没有时不截断（保证每次调用至少前进一条）。`messages` = 返回事件所属消息的全部行。
    - `wireDirectRowSink(): () => void`（装 `createDirectRowSink`，`appendEvent` 走 `getEventBuffer().append`；返回拆卸函数）；`backfillRemoteOwners()`（读 `createHubDelegationStore(getDb()).list()`，交给 `backfillRemoteOwnersFromDelegations`）。
  - `delegation-runner.ts`：`createDelegatedSession` 之后 `ports.registerRemoteOwner?.({ sessionId, ownerNodeId: evt.byNode, groupId: evt.groupId ?? null })`；`delegation-ports.ts` 实现为 `upsertRemoteOwner`。
  - `sendUserMessage`：`messageId` 进 `insertMessage({ id: input.messageId, … })`；`remoteOrigin` 为真时 `source: 'hub'`，且 `if (!input.systemKickoff && !input.remoteOrigin)` 才跑冲突检测与 `#T` 激活两段。
  - `hub/index.ts`：`handleHubRequest` 在 `VIEW_RPC` 判定之后加 `session.*` 路由到模块级懒构造的 session server（ports 在构造处注入，`session-server-ports.ts` 不 import `hub/index`）；`initHub` 里紧接 `backfillTrackingSessions` 之后 `wireDirectRowSink(); backfillRemoteOwners();`。

- [x] **Step 4: 跑测试确认通过**；跑 `node scripts/test.mjs tests/hub tests/im tests/agent/member-model-lookup-lock.test.ts`（既有用例不改全绿）。

- [x] **Step 5: Commit** — `feat(hub): 子节点远端会话登记与 send/stop/events 应答器；直落行事件化`

---

### Task 6: 主节点会话摘要 `remote` 投影与三处闸

> **实施期修订（2026-12-26，修复轮 1）：** ① 发送闸只看 `isRemoteBoundSession`（登记会话不在绑定表里，子节点应答器路径不受影响——不要加 `remoteOrigin` 旁路）；② `ensureRemoteBinding` 与启动回填**只给 `kind === 'task_execution'` 的会话写绑定、且永不抛**（会话行不存在或种类不符 → warn 跳过；回填 SQL 带 `EXISTS (sessions)` 与种类过滤）——`#T` 激活会把聊天会话写成任务的 `execution_session_id`，悬空链接是既有行为；③ 会话列表的远端投影走一次 `listRemoteBindings()` 的批量投影（`remoteInfoFromBinding(row)`），`remoteInfoOf(sessionId)` 只留给单会话调用方；`getRemoteBinding` 用按连接实例失效的预编译语句缓存。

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
    origin: 'delegation' | 'direct'; groupId: string; nodeId: string | null; nodeName: string | null;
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

- [x] **Step 1: 写失败测试**：
  - `tests/im/remote-session-summary.test.ts`：无绑定 → `remoteInfoOf` 为 `null`；绑定行 `remoteSessionId` 为空 → `state === 'pending'`；有值 → `'live'`；`gone === true` → `'gone'`；`agentsJson` 为 `'[]'` 或损坏 JSON → `agents` 为 `[]`，合法 → 逐字段还原；`nodeName` 取自注入的 provider，provider 为 `null` 或返回 `null` → `nodeName === null`；`groupId` 等于绑定行的 `group_id`（节点直连路由为空串）。
  - 同一文件的契约用例：`getSessionsForWorkspace(wsId)` 与 `session:createCollab` IPC 的返回对同一个远端会话给出的 `remote` 与 `readOnly` 逐字段相同。
  - `readOnly`：绑定会话即使关联非终态 `out` 任务也为 `false`；未绑定的 `out` 会话仍为 `true`。
  - 闸（`sendUserMessage` / `setSessionModelOverride` / `session:updateTarget` / `session:command`）：对绑定会话分别抛 `远端会话不能在本机发送` / `远端会话的模型由对端配置决定，不能切换` / `远端会话不能更换对象` / `远端会话不支持斜杠命令`，且零写入；对未绑定会话行为与改前相同。
  - 该闸不拦 `remoteOrigin: true` 的调用（Task 5 应答器路径——登记会话不在绑定表里）：登记会话 + `remoteOrigin:true` → 照常发送、零拦截。
  - `tracking-session` 增补：`ensureTrackingSession` 新建会话后绑定行存在（`origin:'delegation'`、`nodeId` 等于入参、`remoteSessionId === null`、`workspaceName` 等于任务所在工作空间名、`groupId` 取任务 routing 的 groupId、非 group/node 路由为 `''`）；幂等复用既有会话时不重复写。`backfillRemoteBindings`：给一条升级前的终态 `out` 任务（已有执行会话、无绑定）补出绑定行，`nodeId` 取 `outRowWorkerNodeId(task)`；已有绑定的不重复。

- [x] **Step 2: 跑测试确认失败。**

- [x] **Step 3: 实现**。两处摘要构造都调 `remoteInfoOf`；`readOnly: task?.delegationRole === 'out' && remote === null`。`sendUserMessage` 的闸在最前面加 `isRemoteBoundSession` 判定（原 `hasActiveOutboundTask` 闸保留）。`hub/index.ts` 的 `initHub` 在 `backfillTrackingSessions` 之后调 `backfillRemoteBindings()`。

- [x] **Step 4: 跑测试确认通过**；`cd renderer && npx pnpm@9.0.0 vitest run src/stores/session.store.test.ts`（类型镜像变更后仍绿）。

- [x] **Step 5: Commit** — `feat(im): 会话摘要带 remote 投影；远端会话的本机闸`

---

### Task 7: 协议镜像增补与复制器（原始事件 → 本地行）

> **实施期修订（2026-12-26，Task 8 修复轮）：** `SessionEventsRes` 加必填 `pageMaxSeq: number`；解析器在该字段缺省（旧子节点不带）时用页内事件最大 `seq` 补齐、没有事件则 0，非法值按不成形。

**Files:**
- Modify: `electron/src/main/storage/messages/repo.ts`（两个只读查询）、`electron/src/main/storage/messages/events-repo.ts`（一个只读查询；从 `eventType` 并集删掉无人使用的 `'remote_thinking'`）与 `renderer/src/ipc/types.d.ts` 的镜像并集（两端同提交）
- Modify: `electron/src/main/hub/session-wire.ts`（加 `parseSessionEventsResponse`——`parseSessionSendResponse` 属 Task 9；`RemoteViewFrame` 系列是聚合器的输出类型，**保留**；删除已无引用的 `VIEW_FRAME_EXT_REQUIRED_MINOR`；`SessionEventsReq` / `SessionSendReq` / `SessionStopReq` 的 `groupId` 改为可选——绑定行 `group_id` 为空串的节点直连路由不带该键，应答器与 hub 的定向转发都以 `targetNodeId` 为准）
- Create: `electron/src/main/hub/remote-session-replicator.ts`
- Test: `electron/tests/hub/remote-session-replicator.test.ts`、`electron/tests/hub/session-events-parse.test.ts`、`electron/tests/storage/messages/insert-message-remote.test.ts`（增补）

**Interfaces:**
- Consumes: Task 1 `RemoteBindingRow`；Task 2 `insertMessage({ createdAt })` / `updateMessageStatus` / `source: 'hub'`；Task 5 的 `SessionEventsRes`。
- Produces:
  ```ts
  // hub/session-wire.ts
  export type ParsedSessionEvents = { ok: true; page: SessionEventsRes } | { ok: false; code: string; message: string };
  /** 输入是应答器的 payload（hubRequest 成功时直接解析出它，hub/client.ts:232），兼容 { ok:true, payload:<页> }；
   *  形状不成形 → { ok:false, code:'malformed' }。RPC 失败不会走到这里——hubRequest 以 RpcRemoteError 拒绝 */
  export function parseSessionEventsResponse(raw: unknown): ParsedSessionEvents;
  // storage/messages/repo.ts
  export function maxMessageCreatedAt(sessionId: string): number | null;
  export function hasSystemRowEndingWith(sessionId: string, suffix: string): boolean;
  // storage/messages/events-repo.ts（remoteSeq 在 payload_json 里，用 json_extract 取）
  export function lastRemoteSeqOf(messageId: string): number | null;   // 没有镜像事件 → null
  // hub/remote-session-replicator.ts（纯逻辑，端口注入）
  export interface ReplicatorPorts {
    getMessage(id: string): MessageRow | null;
    insertMessage(input: Parameters<typeof insertMessage>[0]): MessageRow;
    updateMessageStatus(id: string, status: MessageRow['status'], body?: string): void;
    appendEvent(evt: { messageId: string; eventType: MessageEventRow['eventType']; payload: Record<string, unknown> }): void;
    lastRemoteSeqOf(messageId: string): number | null;
    maxMessageCreatedAt(sessionId: string): number | null;
    hasSystemRowEndingWith(sessionId: string, suffix: string): boolean;
    workspaceIdOfSession(sessionId: string): string | null;
  }
  export interface ReplicateOptions { firstSync: boolean }        // 本轮是否「首次同步」（绑定行 history_exhausted 为假）
  export interface ReplicateResult { maxSeq: number; touchedMessageIds: string[] }
  export function replicateEvents(binding: RemoteBindingRow, page: SessionEventsRes, opts: ReplicateOptions, ports: ReplicatorPorts): ReplicateResult;
  export function remoteSenderOf(head: SessionMessageHead, nodeId: string | null): string;   // 设计附录 B3 的发送者映射
  export const REMOTE_STREAM_PREFIX = 's-remote-';
  export const REMOTE_LEADER_HINT_PREFIX = '【发起方指令】';
  ```

- [x] **Step 1: 写失败测试**（`tests/hub/remote-session-replicator.test.ts`，真库做 ports——`insertMessage` / `updateMessageStatus` 直连仓库，`appendEvent` 直连事件仓库的单条插入，`workspaceIdOfSession` 返回夹具工作空间 id；事件按 `seq` 升序投）：
  - `remoteSenderOf`：agent 头带 `senderSlug` → `'remote-agent:<slug>'`；只有 `senderName` → 用它；都没有 → `'remote-agent:unknown'`；`owner` + `source:'hub'` → `'owner'`；`owner` + 其它来源（含缺键）→ `'remote-operator:<nodeId>'`，`nodeId` 为 `null` → `'remote-operator:unknown'`；`system` → `'system'`。
  - 建行：一页两条消息——agent 流式（事件 `thinking_delta`、`text_delta`、`tool_call_start`、`tool_call_result`）与 owner 终态（事件 `direct_body`）→ 本地两行：`id` 等于对端消息 id、`source === 'hub'`、`streamSessionId === 's-remote-<id>'`、`parentStreamSessionId` 为空、`workspaceId` 等于 `workspaceIdOfSession` 的返回；agent 行 `sender === 'remote-agent:<slug>'`、`status === 'streaming'`、`body === ''`；owner 行 `sender === 'owner'`、`status === 'done'`、`body` 等于头里的正文。agent 行的事件 `eventType` 与载荷原样落上、载荷多出 `mirror === true` 与 `remoteSeq` 等于对端 `seq`，本地 `seq` 按 `remoteSeq` 升序；`direct_body` 事件不落。
  - 幂等：同一页投两次 → 行数、每行事件数不变，`maxSeq` 不变，第二次 `touchedMessageIds` 为空。
  - 续投：后一页带来同一条 agent 消息的头（`status:'done'`、`body:'全文'`）与 `final` 事件 → 行 `status === 'done'`、`body === '全文'`、`final` 事件落上、`touchedMessageIds` 含它。
  - `status` 只朝终态走：`done` 之后再投 `streaming` 的头 → 仍是 `'done'`、`body` 不变；`failed` 的头照常落（错误在 `final` 事件里）。
  - 对端补发 `remoteSeq` 更小的事件（同一条消息）→ 不落。
  - 线上载荷自带 `mirror:false` 或伪造的 `remoteSeq` → 落库的仍是 `mirror:true` 与对端 `seq`（复制器无条件覆盖）。
  - 自己的消息：本地已有 `id:'c-own'`（`sender:'owner'`、`source:'local'`、`body:'原文本'`）；页里带来同 id 的头（`owner` + `source:'hub'`、`body:'对端文本'`）与一条 `steer` 事件 → 不重建行、`body` 仍是 `'原文本'`、`createdAt` 不变、`steer` 事件落上且带 `mirror`。
  - 时间规则：`firstSync:true` → 行 `createdAt` 等于头里的；`firstSync:false` 且对端时间不晚于该会话本地最大 `created_at` → 等于本地最大值 + 1，同一轮连续两个被钳的行严格递增；`firstSync:false` 且对端时间更晚 → 等于对端时间。
  - 首次同步旧指令去重：本地有 `sender:'system'`、`body:'【发起方指令】先别动'` 的行；`firstSync:true` 时投 `owner` + `source:'hub'`、正文 `'先别动'` 的头（带 `direct_body` 事件）→ 不建行、事件不落、`touchedMessageIds` 不含它；`firstSync:false` 时同样输入 → 建行。
  - 防御：页里有事件、但 `messages` 里没有它的头、本地也没有该行 → 事件跳过、不抛。
  - `maxSeq` 等于页内事件的最大 `seq`（没有事件 → 0）。
  - `session-events-parse.test.ts`：页对象本身与 `{ ok:true, payload:<页> }` 两种合法输入各解析成一页（字段逐一保留）；`events` 不是数组、单个事件缺 `seq` / `messageId` / `eventType` 或 `payload` 不是对象、`messages` / `agents` 不是数组 → `{ ok:false, code:'malformed' }`。
  - 仓库查询（增补到 `insert-message-remote.test.ts`）：`lastRemoteSeqOf` / `maxMessageCreatedAt` / `hasSystemRowEndingWith` 各一正一反。

- [x] **Step 2: 跑测试确认失败。**

- [x] **Step 3: 实现**。复制器的顺序：
  1. **先按头建 / 更新行**（按 `createdAt` 升序）：
     - 本地已有同 id 行 → 不建。是主节点自己写的 owner 行（头的 `sender === 'owner' && source === 'hub'`）→ 什么都不改；是镜像行 → `status` 只朝终态走，到终态时 `updateMessageStatus(id, status, head.body)`，本地已终态则不动。
     - 本地没有：`opts.firstSync` 且头是 `owner` + `source:'hub'` 且 `hasSystemRowEndingWith(sessionId, '【发起方指令】' + head.body)` → 跳过（旧指令去重），该消息的事件也不落。
     - 其余 `insertMessage`：`sender = remoteSenderOf(head, binding.nodeId)`、`source:'hub'`、`streamSessionId = 's-remote-' + head.id`、`parentStreamSessionId` 空、`workspaceId = ports.workspaceIdOfSession(binding.sessionId)`、流式时 `body` 为空串、终态时 `body` 取头。`createdAt` 的规则：`firstSync` → 对端时间；否则游标 `cursor` 初值 = `maxMessageCreatedAt(sessionId) ?? 0`，`createdAt = head.createdAt > cursor ? head.createdAt : cursor + 1`，写完 `cursor = createdAt`。
  2. **再按 `seq` 升序逐事件落**：跳过 `direct_body`；该消息在本地没有行 → 跳过；`seq <= lastRemoteSeqOf(messageId)`（同一次调用内按消息缓存并随写入推进）→ 跳过；否则 `appendEvent({ messageId, eventType, payload: { ...payload, mirror: true, remoteSeq: seq } })`。
  3. 返回 `{ maxSeq, touchedMessageIds }`——`touchedMessageIds` = 本次新建、更新或落了事件的消息 id（去重，保持出现顺序）。
  4. **对端的嵌套子 agent 行平铺复制**：对端团队会话里子 agent 的回复在子节点上是 `parent_stream_session_id` 非空的嵌套行；消息头不带这层信息，复制出来的一律是平铺行（`parentStreamSessionId` 恒空、`sender` 按该行自己的实例解析成 `remote-agent:<slug>`），按时间顺序各自成组——工具事件里的派发嵌套标记已在子节点出口剥掉，主节点不做嵌套渲染（已知限制，设计 §11）。

- [x] **Step 4: 跑测试确认通过**；仓库根 `npx pnpm@9.0.0 typecheck` 退 0；`grep -rn "remote_thinking\|VIEW_FRAME_EXT_REQUIRED_MINOR" electron/src renderer/src electron/tests` 输出为空。

- [x] **Step 5: Commit** — `feat(hub): 远端事件复制器——原始事件落本地消息与事件；应答解析`

---

### Task 8: 引擎核心（定位 / 拉取同步 / 轮询）——纯逻辑

> **实施期修订（2026-12-26，修复轮 1）：** ① 游标推进与续拉判定改用 `page.pageMaxSeq`（`pageMaxSeq <= afterSeq` 即无进展、停）——下文「`hasMore:true` 但 `events` 为空 → 本轮到此为止」一条以「线上页为空但 `pageMaxSeq` 推进 → 继续拉；不推进 → 停」为准（子节点清洗会丢事件，按线上事件推进会卡死在同一个窗口）；② `await hubRequest` 之后重读绑定行，对端会话 id 与开轮时不同即中止本轮（不复制、不写绑定、不标 `gone`）；③ 日志走 `logger`（`console` 在打包后不落 `main.log`）；④ 引擎记住在途轮次的 Promise，`prepare` 等它（`syncForward` 的不叠加不变）；⑤ 空闲轮询不写绑定行、`gone` 会话不挂计时器、`prepare` 的 3 秒上限盖住 `locate`、失败日志按（会话, code）去重。
>
> **修复轮 2（同日）：** `syncForward` 保持 `async`（前置判定的同步抛错由 `fireSync` 的拒绝分支接住——去掉 `async` 会让库读失败直达轮询计时器回调）；游标取 `max(pageMaxSeq, 页内事件最大 seq)`（不信任过小的 `pageMaxSeq`）；`prepare` **永不拒绝**（内部失败只记日志）并在等完在途轮次后重读绑定、未追平再同步一轮；失败去重在成功落库后清；`gone` 时摘计时器。

**Files:**
- Create: `electron/src/main/hub/remote-session-engine.ts`
- Test: `electron/tests/hub/remote-session-engine.test.ts`

**Interfaces:**
- Consumes: Task 1 绑定仓库的 `RemoteBindingRow` / `RemoteBindingPatch`；Task 5 的 `SESSION_RPC.events`；Task 7 的 `replicateEvents` / `parseSessionEventsResponse`。
- Produces:
  ```ts
  // hub/remote-session-engine.ts（纯逻辑，端口注入；不 import electron / storage / agent / im）
  export interface PeerSessionRow { sessionId: string; delegationId: string | null; title: string; lastSeq: number }
  export interface RemoteSessionEnginePorts {
    clientState(): string;                                   // 生产 = hubGetStatus().state；只有 'online' 才工作
    hubRequest(method: string, payload: unknown): Promise<unknown>;   // 生产 = hub/index.ts 的 hubRequest：成功解析出应答 payload，失败以 RpcRemoteError 拒绝
    getBinding(sessionId: string): RemoteBindingRow | null;
    listBindings(): RemoteBindingRow[];
    updateBinding(sessionId: string, patch: RemoteBindingPatch): void;
    getTaskSession(taskId: string): string | null;            // 任务的 execution_session_id（无 → null）
    taskOfSession(sessionId: string): { delegationId: string | null; title: string } | null;
    listPeerSessions(input: { nodeId: string; workspaceName: string; groupId: string | null }): Promise<PeerSessionRow[]>;
    replicate(binding: RemoteBindingRow, page: SessionEventsRes, opts: { firstSync: boolean }): { maxSeq: number; touchedMessageIds: string[] };
    afterRound(sessionId: string, touchedMessageIds: readonly string[]): void;   // 生产：推被触碰的行、刷新会话的末条消息时间
    hasStreamingRows(sessionId: string): boolean;
    nodeOnline(nodeId: string): boolean;
    now(): number;
    setTimer(fn: () => void, ms: number): () => void;         // 测试注入；生产 = setInterval(...).unref() 的清理函数
  }
  export interface RemoteSessionEngine {
    onViewed(sessionId: string, viewed: boolean): void;
    onHubOnline(): void;
    onNodeOnline(nodeId: string): void;
    /** 进度拍带来的对端会话 id：绑到任务的执行会话上（换了对端会话则从头同步） */
    onProgress(taskId: string, remoteSessionId: string): Promise<void>;
    /** 未定位的绑定行：到对端的会话清单里按 delegationId / 标题找；返回是否绑上 */
    locate(sessionId: string): Promise<boolean>;
    /** 一轮向前同步（从 last_remote_seq 拉到 hasMore:false）；返回本轮落库的最大 seq。离线 / 未定位 / gone / 失败 → 0 */
    syncForward(sessionId: string): Promise<number>;
    /** 首页 / 首同步：定位 + 必要时同步一轮；上限 3 秒返回 */
    prepare(sessionId: string): Promise<void>;
    markSent(sessionId: string): void;                         // 发送成功后调用：保持轮询
    destroy(): void;
  }
  export const REMOTE_EVENTS_LIMIT = 500;      // = SESSION_EVENTS_PAGE_MAX
  export const REMOTE_POLL_MS = 500;
  export const REMOTE_PREPARE_TIMEOUT_MS = 3000;
  export const REMOTE_SENT_HOT_MS = 120_000;
  export function createRemoteSessionEngine(ports: RemoteSessionEnginePorts): RemoteSessionEngine;
  ```

- [x] **Step 1: 写失败测试**（ports 全部用 fake：`hubRequest` 用 `vi.fn` 按方法名返回；`setTimer` 用 `vi.fn` 收集回调与清理函数，由用例手动触发；`now` 用可控时钟）。逐条：
  - **定位（进度拍）**：`getTaskSession('T-1') === 's-1'`，`onProgress('T-1', 'rs-9')` → `updateBinding('s-1', { remoteSessionId: 'rs-9' })`；绑定行已是 `rs-9` → `updateBinding` 不被调；绑定行是别的对端会话（`rs-1`）→ `updateBinding('s-1', { remoteSessionId: 'rs-9', lastRemoteSeq: 0, gone: false, historyExhausted: false })`（新一轮执行换了对端会话——从头同步）；任务的执行会话没有绑定行、或任务不存在 → 什么都不做、不抛。
  - **定位（补查）**：绑定行 `remoteSessionId === null`、hub 在线、对端在线 → `listPeerSessions` 被调 `{ nodeId, workspaceName, groupId }`；`delegationId` 精确匹配的那行被绑上；没有精确匹配、有标题等于任务标题的那行 → 绑它；多条候选 → 取 `lastSeq` 最大的；都没有 → 仍为空、返回 `false`；`listPeerSessions` 抛错 → 记 warn、不抛、返回 `false`；hub 或对端离线 → 不发请求。
  - **`syncForward` 基本形状**：绑定行已定位、在线 → `hubRequest` 被调 `'session.events'`，载荷 `{ groupId, targetNodeId: nodeId, sessionId: remoteSessionId, afterSeq: last_remote_seq, limit: 500 }`（绑定行 `groupId` 为空串 → 不带 `groupId` 键）；应答一页 → `replicate(binding, page, { firstSync })` 被调，`firstSync` 等于「绑定行 `historyExhausted` 为假」；成功后 `updateBinding` 带 `lastRemoteSeq` 等于页内最大 `seq`；`hasMore:false` 且本轮是首次 → `updateBinding` 带 `historyExhausted: true`；返回值等于页内最大 `seq`。
  - **多页**：`hasMore:true` → 以后一页最大 `seq` 作 `afterSeq` 再拉，直到 `hasMore:false`；三页里 `replicate` 每次的 `firstSync` 都是本轮开始时定下的同一个值（不随页变）；`afterRound` 在整轮结束时被调一次、`touchedMessageIds` 是三页的并集。
  - **失败不推进**：`replicate` 抛错 → `updateBinding` 不被调、不外抛、返回 0。
  - **错误应答**（`hubRequest` 以 `RpcRemoteError(code, message)` 拒绝，`hub/client.ts:24-34`；用例里让 fake 以 `new RpcRemoteError(code, message)` 拒绝）：`code === 'not_found'` → `updateBinding` 带 `gone: true`、返回 0；`forbidden` / `node_offline` / 其它 code → 不改绑定、返回 0；普通 `Error`（超时 / 连接重置 / 未连接）→ 不改绑定、返回 0；应答形状不成形 → 不推进、返回 0。四种都不外抛。
  - **不发请求的情形**：`clientState()` 非 `online`、对端不在线、绑定行 `gone === true`、`remoteSessionId` 为空、没有绑定行 → `hubRequest` 不被调、返回 0。
  - **成员快照**：应答里的 `agents` 序列化后与绑定行 `agentsJson` 不同 → `updateBinding` 带 `agentsJson`；相同 → 不带。
  - **防死循环**：`hasMore:true` 但 `events` 为空 → 本轮到此为止（不再发第二个请求）。
  - **不叠加**：同一个会话上一轮 `hubRequest` 还悬着时再调 `syncForward` → 第二次立即返回 0，整轮只有一个在途请求序列。
  - **轮询**：`onViewed(id, true)`（已定位、在线）→ 立刻 `syncForward` 一次，并按 `REMOTE_POLL_MS` 挂计时器；每触发一次计时器回调发一轮；上一轮未完成时回调到点不再发请求。`onViewed(id, false)` 且没发过消息 → 计时器被清（`hasStreamingRows` 为真也清）。`markSent(id)` 后没被看着也挂计时器；连续 `REMOTE_SENT_HOT_MS` 没有新事件（各轮返回值不增大）且 `hasStreamingRows` 假 → 计时器被清；期间某一轮返回值增大 → 从那一轮起重新计时；`hasStreamingRows` 为真 → 一直保持。
  - **`prepare`**：(a) 未定位、在线 → 先 `locate`；定位到且 `historyExhausted` 假 → 等 `syncForward`，`hubRequest` 悬停超过 `REMOTE_PREPARE_TIMEOUT_MS` 时按时返回（后台那一轮照常收尾并推进序号）；(b) 已定位、`historyExhausted` 真 → 发起一次 `syncForward` 不等待；(c) 离线 / `gone` / 未定位且对端离线 → 立即返回、不发 `session.events`。
  - **`onHubOnline`**：对所有未定位绑定行里对端在线的调 `listPeerSessions`；对「被看着」的会话各 `syncForward` 一次；没被看着的不发 `session.events`。**`onNodeOnline(nodeId)`**：只处理 `nodeId` 名下的。
  - **`destroy`**：之后任何入口都是 no-op、所有计时器的清理函数都被调。

- [x] **Step 2: 跑测试确认失败。**

- [x] **Step 3: 实现**。运行态结构：`viewed: Set<string>`、`syncing: Set<string>`、`sentAt: Map<string, number>`、`lastActivity: Map<string, number>`、`timers: Map<string, () => void>`。`syncForward` 的骨架：前置判定 → `syncing.add` → 循环 { 请求 → `parseSessionEventsResponse` → 失败分支 → `replicate`（try/catch）→ `updateBinding({ lastRemoteSeq, agentsJson? , historyExhausted? })` → 按 `hasMore` / 空页决定是否继续 } → `afterRound` → `finally { syncing.delete }`。「热」= 被看着 ∥（发过消息且〔2 分钟内有新事件 ∥ 有流式行〕）。日志只记会话 id、节点 id、序号与错误摘要，不记正文。

- [x] **Step 4: 跑测试确认通过。**

- [x] **Step 5: Commit** — `feat(hub): 远端会话引擎——定位、拉取同步与轮询`

---

### Task 8b: 引擎的生产端口与 hub 接线

> **实施期修订（2026-12-26，修复轮 1）：** `onHubOnline()` 接在 `onHelloSnapshot` 里 `presenceSeed` 写入与广播之后，**不是** `onStateChange('online')`——client 先置 online、下一行才回调 hello 快照写入在线节点集合，接在前者会在空集合上空跑（下文 Step 3 与源码锁的相应表述以此为准）。同轮修订：`replicate` 端口处理 `flush()` 的返回值（先冲积压、失败即抛、游标不推进）；`tests/hub/manager.test.ts` 文件级 `vi.mock` 掉引擎端口模块；同步钩子经 `safelyRunRemoteSessionHook`（hub 事件分发不因引擎失败而中断）；`PEER_SESSIONS_LIMIT = 50`（与渲染层 `VIEW_PAGE_SIZE` 同值，对端工作空间第 50 位之后的闲置会话定位不到——已知限制）。

**Files:**
- Create: `electron/src/main/hub/remote-session-engine-ports.ts`
- Modify: `electron/src/main/storage/messages/repo.ts`（`hasStreamingRows`）、`electron/src/main/storage/tasks/repo.ts`（`taskOfSession` 的查询；`listRemoteBindings` 若绑定仓库还没有清单函数则加在 `remote-bindings.ts`）
- Modify: `electron/src/main/hub/index.ts`（模块级懒构造引擎；`onEvent` 的 `task.progress` 与 `node.online` 两处、`onStateChange` 的 `online`、`stopHub`）
- Test: `electron/tests/hub/remote-session-engine-ports.test.ts`、`electron/tests/hub/remote-session-wiring-lock.test.ts`

**Interfaces:**
- Consumes: Task 8 `createRemoteSessionEngine` 与 `RemoteSessionEnginePorts`；Task 7 `replicateEvents`。
- Produces:
  ```ts
  // hub/remote-session-engine-ports.ts
  /** hub 层的能力由 hub/index.ts 在装配点传入（本模块不 import hub/index，避免环） */
  export function createRemoteSessionEnginePorts(hub: {
    clientState(): string;
    hubRequest(method: string, payload: unknown): Promise<unknown>;
    nodeOnline(nodeId: string): boolean;
  }): RemoteSessionEnginePorts;
  // storage/messages/repo.ts
  export function hasStreamingRows(sessionId: string): boolean;
  // hub/index.ts —— 供 ipc/index.ts 取用（Task 9）
  export function remoteSessionEngine(): RemoteSessionEngine;
  ```

- [x] **Step 1: 写失败测试**：
  - `tests/hub/remote-session-engine-ports.test.ts`（真库 + 镜像缓冲）：用生产 ports 的 `replicate` 投一页含 `tool_call_result` 的事件 → 生产 `getEventBuffer()` 未被触发（`vi.spyOn` 观察其 `append` 未被调）、镜像缓冲推了 `session:message_event_batch`（每条事件 `payload.mirror === true`、`payload.remoteSeq` 等于对端 `seq`）、落库的事件行与推送一致；`afterRound` 对每个被触碰的消息行各推一次 `session:message`，并调一次 `touchSessionLastMessage`；`hasStreamingRows` 在有 / 无 `streaming` 行时各一例；`taskOfSession` 对 `execution_session_id` 命中的任务返回 `{ delegationId, title }`，没有 → `null`；`listPeerSessions` 把参数映射成一次 `view.sessions` 请求（`targetNodeId / workspaceName / limit / groupId`，`groupId` 为 `null` 时不带该键）并把应答行映射成 `PeerSessionRow`。
  - `tests/hub/remote-session-wiring-lock.test.ts`（源码读取型锁，先例 `tests/agent/runner-lookup-lock.test.ts`）：`hub/index.ts` 里 `EVT.taskProgress` 分支调 `onProgress(p.taskId, p.sessionId)`、`EVT.nodeOnline` 分支调 `onNodeOnline(…)`、`onStateChange` 的 `online` 分支调 `onHubOnline()`、`stopHub` 里调 `destroy()`；`remote-session-engine-ports.ts` 与 `remote-session-engine.ts` 都不 import `hub/index`、`electron`。

- [x] **Step 2: 跑测试确认失败。**

- [x] **Step 3: 实现**。
  - `replicate` = `replicateEvents(binding, page, opts, { …仓库直连, appendEvent: (evt) => mirrorBuffer.append(evt) })` 然后 `mirrorBuffer.flush()`。镜像缓冲是模块级单例：`new MessageEventBuffer({ onFlush })`，`onFlush` 收到已落盘的事件行 → 广播 `session:message_event_batch`（载荷过 `projectEventsForWire`）——**不调** `inspectEventBatch`（缓冲自己落盘，照生产缓冲的落盘方式，读 `storage/messages/event-buffer.ts` 核对构造项）。
  - `afterRound`：被触碰的 id 各推一次 `session:message`（去重）；非空时调一次 `touchSessionLastMessage(sessionId)`（`storage/sessions/repo.ts:162`，只收会话 id、写当前时刻）——会话列表的排序与摘要在下次加载时是对的。
  - `getTaskSession` = 任务的 `executionSessionId`；`taskOfSession` = 按 `execution_session_id = ?` 且 `delegation_role = 'out'` 取最近一条任务的 `{ delegationId, title }`。
  - `setTimer` = `setInterval(fn, ms)`，句柄 `unref()`，返回清计时器的函数；`now` = `Date.now`。
  - `hub/index.ts`：`remoteSessionEngine()` 模块级懒构造（`createRemoteSessionEngine(createRemoteSessionEnginePorts({ clientState: hubGetStatus().state, hubRequest, nodeOnline }))`）；`onEvent` 的 `EVT.taskProgress` 分支在 `handleProgress` 之后 `void remoteSessionEngine().onProgress(p.taskId, p.sessionId)`（带 `.catch(warn)`）；`EVT.nodeOnline` 分支调 `onNodeOnline`；`onStateChange` 的 `state === 'online'` 分支末尾调 `onHubOnline()`；`stopHub` 里 `destroy()`。`EVT.viewAppended` 的既有 `broadcast('hub:viewAppended', …)` 原样保留（「查看节点工作空间」功能仍在用）。

- [x] **Step 4: 跑测试确认通过**；跑 `node scripts/test.mjs tests/hub tests/storage/messages`（既有用例不改全绿）；仓库根 `npx pnpm@9.0.0 typecheck` 退 0。

- [x] **Step 5: Commit** — `feat(hub): 远端会话引擎的生产端口与 hub 事件接线`

---

### Task 9: 发送 / 停止、会话 IPC 的远端分支

**Files:**
- Modify: `electron/src/main/hub/remote-session-engine.ts`（增 `send` / `stop` 与五个端口）
- Modify: `electron/src/main/hub/remote-session-engine-ports.ts`（补五个端口的生产实现）
- Modify: `electron/src/main/hub/session-wire.ts`（加 `parseSessionSendResponse`）
- Modify: `electron/src/main/im/session.ipc.handlers.ts`（`send` / `getMessages` / `delete` 三个处理器 + 新通道 `session:setRemoteViewed`）
- Modify: `electron/src/main/agent/interrupt-ipc.ts`（`session:stopAll`）
- Modify: `electron/src/main/ipc/index.ts`（装配）
- Modify: `electron/src/preload/index.ts`（`setRemoteViewed`）、`renderer/src/ipc/types.d.ts`（`SessionApiSurface.setRemoteViewed`）
- Test: `electron/tests/hub/remote-session-engine.test.ts`（增补）、`electron/tests/im/session.ipc.handlers.test.ts`（增补）

**Interfaces:**
- Consumes: Task 8 引擎；Task 8b `remoteSessionEngine()`；Task 6 `isRemoteBoundSession`；`im/session-naming.ts` 的 `applyFirstMessageTitle`、`storage/sessions/repo.ts` 的 `touchSessionLastMessage`。
- Produces:
  ```ts
  // 引擎新增（RemoteSessionEngine 接口扩展）
  send(sessionId: string, body: string): Promise<{ mode?: 'turn' | 'steer' }>;
  stop(sessionId: string): Promise<void>;
  // 引擎端口新增
  hubProtoVer(): string | null;
  peerProtoVer(nodeId: string): Promise<string | null>;   // 生产 = hub/dispatch-submit.ts 的 memberProtoVerOf(groupId, nodeId, ports)（异步，每次问一次组清单）；取不到 → null
  getMessage(id: string): MessageRow | null;
  insertOwnMessage(input: { sessionId: string; id: string; body: string }): MessageRow;   // 调用方先查过 getMessage
  pushMessageRow(msg: MessageRow): void;
  touchSession(sessionId: string): void;               // 生产 = touchSessionLastMessage(sessionId)
  applyTitle(sessionId: string, body: string): void;    // 生产 = applyFirstMessageTitle(sessionId, body)——只改仍是占位标题的会话，跟踪会话的标题不受影响
  export const REMOTE_SESSION_ERROR_TEXT = {
    notReady: '远端会话还没定位到对端会话，请稍后再试',
    offline: '节点离线，恢复后可继续发送',
    oldVersion: '对方节点或 hub 版本过旧，升级后可对话',
    gone: '对端会话已不存在',
  } as const;
  // hub/session-wire.ts
  export function parseSessionSendResponse(raw: unknown): { ok: true; mode?: 'turn' | 'steer' } | { ok: false; code: 'malformed'; message: string };   // 输入是应答 payload；失败应答以 RpcRemoteError 拒绝，不走到这里
  // im/session.ipc.handlers.ts
  export interface RemoteSessionHooks {
    prepare(sessionId: string): Promise<void>;
    send(sessionId: string, body: string): Promise<{ mode?: 'turn' | 'steer' }>;
    stop(sessionId: string): Promise<void>;
    setViewed(sessionId: string, viewed: boolean): void;
  }
  export function setRemoteSessionHooks(hooks: RemoteSessionHooks | null): void;
  // IPC 形状不变：send 仍回 { readOnly: boolean }，stopAll 仍回 { stoppedStreams: number; cancelledChains: number }
  // 新通道
  session:setRemoteViewed(sessionId: string, viewed: boolean): Promise<void>
  ```

- [x] **Step 1: 写失败测试**：
  - 引擎增补（`tests/hub/remote-session-engine.test.ts`）：
    - `send` 预检逐条：绑定行不存在或未定位 → 抛 `notReady`；hub 不在线或对端不在线 → 抛 `offline`；`gone === true` → 抛 `gone`；hub 协议 < 1.15（含 `null`）→ 抛 `oldVersion`；对端协议**已知且** < 1.15 → 抛 `oldVersion`；对端协议未知（端口回 `null`——不在任何组 / 组清单不可达）→ 不拦，照常发 RPC（hub 拒绝时原话抛出）。四种情形下 `hubRequest` 都未被调、没有任何落库。
    - 预检通过：`hubRequest` 被调 `'session.send'`，载荷 `{ groupId, targetNodeId, sessionId: remoteSessionId, body, clientMessageId: <合法 UUID> }`（绑定行 `groupId` 为空串时不带该键）；应答（解析出的 payload）`{ accepted:true, mode:'steer' }` → 返回 `{ mode:'steer' }`；随后本地多一条 `sender:'owner'`、`id === clientMessageId` 的行，`touchSession` 与 `applyTitle` 各被调一次，该行被 `pushMessageRow` 推送；`mode` 缺省 → 返回 `{}`。发送成功后即使没被看着也挂上了轮询计时器。
    - **不重复落行**：`hubRequest` 悬停期间并发的同步已把这条消息的头复制成本地行（`getMessage(clientMessageId)` 已存在）→ `send` 收尾时不再插入、不抛、不推送第二次。
    - `hubRequest` 以 `new RpcRemoteError('node_offline', '对端节点不在线')` 拒绝 → `send` 抛出的错误文案是 `'对端节点不在线'`，且**不落**本地行、不调 `touchSession` / `applyTitle`；应答不成形同样不落行。
    - `stop`：`hubRequest` 被调 `'session.stop'`，载荷 `{ groupId, targetNodeId, sessionId: remoteSessionId }`（`groupId` 为空串时同样不带该键）；预检失败同 `send`；以 `RpcRemoteError` 拒绝 → 抛出其 `message`。
  - IPC 增补（`tests/im/session.ipc.handlers.test.ts`，注入 fake hooks；`isRemoteBoundSession` 用 `vi.mock` 控制）：
    - 绑定会话 `session:send` → 不调 `sendUserMessage`，调 `hooks.send`，返回 `{ readOnly: false }`；`body` 带 `context`（任意非空对象）→ 抛 `远端会话暂不支持引用，请只发文字`，`hooks.send` 未被调。未绑定会话 → 行为与改前相同。
    - 绑定会话 `session:getMessages` → 先 `await hooks.prepare` 再读本地；未绑定会话不调 hooks。
    - 绑定会话 `session:loadOlder` → 只翻本地行（不调任何 hook）；本地翻完 → `{ messages: [], eventsByMessage: {}, hasMore: false }`。
    - 绑定会话 `session:delete` → 先调 `hooks.setViewed(sessionId, false)`、`opts.stopSessionStreams`（若给了）、再删行。未绑定会话不调 hooks。
    - `session:stopAll` 对绑定会话 → 调 `hooks.stop`，返回 `{ stoppedStreams: 0, cancelledChains: 0 }`。
    - `session:setRemoteViewed('s1', true)` → `hooks.setViewed('s1', true)`。
  - 生产端口增补（`tests/hub/remote-session-engine-ports.test.ts`）：`insertOwnMessage` 落出 `sender:'owner'`、`status:'done'`、`source:'local'`、`id` 等于入参、`createdAt` 为当前时刻的行，**不经过镜像缓冲**；`peerProtoVer` 取 hub 成员 hello 上报的协议版本（`hub/dispatch-submit.ts` 的 `memberProtoVerOf(groupId, nodeId, ports)`，异步），取不到 → `null`；`hubProtoVer` 取 `hubGetStatus().hubProtoVer`。

- [x] **Step 2: 跑测试确认失败。**

- [x] **Step 3: 实现**。
  - 引擎 `send` 的顺序：预检 → 生成 `clientMessageId`（`randomUUID`）→ RPC → 解析（失败即抛，不落行）→ `if (!ports.getMessage(clientMessageId)) { row = ports.insertOwnMessage(...); ports.pushMessageRow(row); ports.touchSession(sessionId); ports.applyTitle(sessionId, body); }` → `markSent` → 返回 `{ mode }`。
  - `stop`：预检（同 `send`）→ RPC → 解析（失败即抛）。
  - `ipc/index.ts`：`setRemoteSessionHooks({ prepare, send, stop, setViewed })`（绑到 `remoteSessionEngine()` 的方法）、`setRemoteNodeNameProvider`（Task 6）都在这里装；`agent/interrupt-ipc.ts` 的 `deps.stopAll` 之前先判 `isRemoteBoundSession` → 调 `hooks.stop`。
  - preload：`setRemoteViewed: (sessionId: string, viewed: boolean) => invoke('session:setRemoteViewed', sessionId, viewed)`；`types.d.ts` 的 `SessionApiSurface` 同步。

- [x] **Step 4: 跑测试确认通过**；跑 `node scripts/test.mjs tests/im tests/hub`；仓库根 `npx pnpm@9.0.0 typecheck`。

- [x] **Step 5: Commit** — `feat(hub): 远端会话发送与停止；会话 IPC 远端分支`

---

### Task 10: 渲染层基础——远端判定单源、只读豁免、思考占位、断网检测豁免

> **实施期修订（2026-12-26，修复轮 1）：** ① 计划缺口补齐——`MessageBubble` / `AgentReplyGroup` 是否走流式气泡按「有没有思考正文」门控，占位段不写正文、远端回合一结束占位整行消失；`AggregatedStream` 加 `hasThinkingPlaceholder`，并进两处门控与 `AgentReplyGroup` 的 memo 键串（Files 相应多这两个文件与它们的测试）；② 聚合器加 `case 'thinking'`，与 `thinking_delta` 共用 `mirror === true` 分支（主进程出口清洗对两者同一分支处理——两端契约对齐）；③ 降级（`task.steer`）路径带引用时抛「远端会话暂不支持引用，请只发文字」；④ hub 离线且无降级通道时抛「节点离线，恢复后可继续发送」；⑤ `ThinkingSection` 的空占位渲染成 `<div>`、非空占位给箭头；⑥ `shortNodeId` 迁入新模块后旧 store 改为 re-export（单一来源）。
>
> **修复轮 2（同日）：** `sendMessage` 的远端分支在发送时**现取快照**（`ipc.hub.getStatus()` / `getNodes()` / `groupList()`），不再读 `hub.store` / `hub-group.store`——那两份 store 只由工作组 / 设置 / 看板视图初始化，会话视图下 `nodes` 恒空、`status` 可能为 null，读它们会把在线误判成离线、挡死降级通道（生效性 ≠ 可见性）。

**Files:**
- Create: `renderer/src/lib/remote-session.ts`（含从 `stores/remote-session.view.ts` 迁来的 `shortNodeId`）
- Modify: `renderer/src/stores/session.store.ts:58-60`、`:434-435`、`:579-580`、`:711-760`、`:825`、`:853`
- Modify: `renderer/src/lib/stream-aggregator.ts:85-108`、`:155-165`
- Modify: `renderer/src/stores/stream.store.ts:153-158`
- Modify: `renderer/src/components/im/ThinkingSection.tsx`、`renderer/src/components/im/AgentStreamBubble.tsx:289-300`
- Test: `renderer/src/lib/remote-session.test.ts`、`renderer/src/stores/session.store.test.ts`（增补）、`renderer/src/lib/stream-aggregator.test.ts`（增补）、`renderer/src/stores/stream.store.test.ts`（增补）、`renderer/src/components/im/ThinkingSection.test.tsx`（增补）

**Interfaces:**
- Consumes: Task 6 的 `SessionSummary.remote`；Task 9 的 `ipc.session.setRemoteViewed`（类型）。
- Produces:
  ```ts
  // lib/remote-session.ts
  export function shortNodeId(nodeId: string): string;                     // 从 remote-session.view.ts 原样迁入
  export function isRemoteSession(s: Pick<SessionSummary, 'remote'> | null | undefined): boolean;
  export function remoteOnline(s: SessionSummary | null | undefined, hub: { online: boolean; nodeIds: ReadonlySet<string> }): boolean;
  /** 能否经 session.* 发送：hub ≥ 1.15，且对端版本不是「已知且 < 1.15」——对端版本未知不拦（交给 RPC，hub 拒绝时主进程原话显示在输入框上方） */
  export function remoteSendCapable(hubProtoVer: string | null, peerProtoVer: string | null | undefined): boolean;
  /** 对端协议版本：`remote.groupId` 对应的组里 `remote.nodeId` 那位成员的 `protoVer`；不在组里 / 组清单没拉到 / `groupId` 为空串 → null（未知） */
  export function peerProtoVerOf(remote: SessionSummary['remote'] | null | undefined,
    groups: ReadonlyArray<{ groupId: string; members: ReadonlyArray<{ nodeId: string; protoVer?: string }> }>): string | null;
  // SessionSummary.remote（types.d.ts，与主进程 SessionRemoteInfo 同形，可选）
  // StreamSegment
  | { kind: 'thinking'; text: string; placeholder?: boolean }
  // ThinkingSection 新增可选 prop：placeholder?: boolean
  ```

- [x] **Step 1: 写失败测试**：
  - `remote-session.test.ts`：`remote` 为 `null` / `undefined` / 缺键 → `isRemoteSession` 假；有值 → 真。`remoteOnline`：hub 不在线 → 假；在线但 `nodeIds` 不含 `remote.nodeId` → 假；都满足 → 真；`nodeId` 为 `null` → 假。`remoteSendCapable('1.15.0','1.15.0')` 真；`('1.14.0','1.15.0')`、`('1.15.0','1.14.0')`、`(null,'1.15.0')` 假；`('1.15.0', null)` 与 `('1.15.0', undefined)` 真（对端版本未知不拦）。`peerProtoVerOf`：在 `remote.groupId` 的组里找到 `remote.nodeId` → 它的 `protoVer`；组不存在、成员不在组里、成员没有 `protoVer`、`groupId` 为空串、`remote` 为 `null` → `null`。`shortNodeId('abcd1234wxyz') === 'abcd…wxyz'`、`shortNodeId('ab') === 'ab'`。
  - `session.store.test.ts` 增补：远端会话（`members: []`、`remote` 有值）`selectSession` 后 `activeSessionReadOnly === false`；`loadMembers` 后仍为假；`sendMessage` 回包 `{ readOnly: true }` 时仍保持假。`sendMessage`：远端会话正文 `'/compact'` 或 `'//foo'` 不调 `ipc.session.command`、照常调 `ipc.session.send`；远端会话且不可直发、关联非终态 `out` 任务、hub ≥ 1.12 → 调 `ipc.task.steer(taskId, body)` 且不调 `ipc.session.send`；不可直发且任务已终态 → 抛 `对方节点或 hub 版本过旧，升级后可对话`。
  - `stream-aggregator.test.ts` 增补：`thinking_delta { mirror: true, remoteSeq: 12 }`（没有 `delta`）→ 一段 `{ kind:'thinking', text:'', placeholder:true }`；其后再来一条同形事件不增段；其后一条 `text_delta { delta:'a', mirror:true, remoteSeq: 13 }` → 新增文本段 `text === 'a'`（`mirror` / `remoteSeq` 键不进段）；两条真正的 `thinking_delta { delta:'想' }`（本地事件）→ 现有行为不变（`text === '想'`、没有 `placeholder`）；占位段之后紧跟一条本地思考事件 → 并入同一占位段、保持 `placeholder`。
  - `stream.store.test.ts` 增补：批次里只有 `tool_call_result { result:'<命中断网签名的文本>', mirror:true }` → `netBlockedSeen` 不被置位；同一批次去掉 `mirror` → 置位（反向对照）。
  - `ThinkingSection.test.tsx` 增补：`placeholder` 为真且 `isStreaming` → 文案「思考中…」、没有展开箭头；`isStreaming` 为假 → 「思考过程」+ 右侧「远端未传输」；`placeholder` 为假时现有断言不变。

- [x] **Step 2: 跑测试确认失败**（`cd renderer && npx pnpm@9.0.0 vitest run src/lib/remote-session.test.ts src/stores/session.store.test.ts src/lib/stream-aggregator.test.ts src/stores/stream.store.test.ts src/components/im/ThinkingSection.test.tsx`）。

- [x] **Step 3: 实现**。四处 `sessionMembersReadOnly(…)` 外面套 `isRemoteSession(当前会话摘要) ? false : …`（远端会话恒 `false`，不加新的只读原因值）。`applyEventBatch` 的 `netBlocked` 判定加 `e.payload.mirror !== true`。`renderSeg` 把 `seg.placeholder` 透传给 `ThinkingSection`。占位段的规则：`thinking_delta` / `thinking` 事件载荷 `mirror === true` → 取或建「当前思考段」并标 `placeholder`；本地思考事件（载荷没有 `mirror`）照旧 `appendTextSegment('thinking', delta)`，落在占位段上时只追加文字、不改 `placeholder`。

- [x] **Step 4: 跑测试确认通过**；`cd renderer && npx pnpm@9.0.0 vitest run src/components/im/AgentStreamBubble.test.tsx src/components/im/ToolCallChip.test.tsx`。

- [x] **Step 5: Commit** — `feat(renderer): 远端会话判定单源；只读豁免；思考占位段；镜像事件不触发断网检测`

---

### Task 11: 输入框与头部——远端模式，旧远端面板下线

> **实施期补入（2026-12-26）：** ① **前置小项**（单独一个 commit）：`renderer/src/lib/timeline-height-estimate.ts` 的行高估算门控跟上 `hasThinkingPlaceholder`（它自述与 `AgentReplyGroup` / `MessageBubble` 的分流口径一致，是第三份拷贝）——回复组行与独立行两处 + 一条「只有占位、正文为空」行的估算用例。② **数据新鲜度**（取代原先「保证 hub store 已 init」的写法）：新增一个专用 hook（如 `lib/use-remote-session-hub.ts`）给输入框远端模式与状态胶囊共用——挂载时现取快照（`ipc.hub.getStatus()` / `getNodes()` / `groupList()`〔带短超时与 catch，失败按对端版本未知〕），自己订阅 `ipc.hub.onStateChanged` 与节点上下线事件（先例：被删的旧 store `remote-session.view.ts` 就是这么拿在线状态的），窗口聚焦时刷新；**不依赖** `useHubStore.init()` / `hub-group.store` 是否被别的视图初始化过——Task 10 评审查出它们只由工作组 / 设置 / 看板视图初始化、会话视图下不新鲜。③ Task 10 复审残留的前置小项：`sendMessage` 远端分支的 `groupList` 加 2 秒短超时与 `.catch(() => null)`（失败按对端版本未知、不挡直发）；hub 断连用例改成保真形态；补「直发 + 对端不在线 → 仍调 `session.send`」的行为锁。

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

- [x] **Step 1: 写失败测试**：
  - `MentionInput.remote.test.tsx`（把活动会话设为远端会话；沿用 `MentionInput.test.tsx` 的 mock 方式）：渲染后页面上**没有**「选择 Agent / 选择技能 / 引用文件 / 引用其他会话 / 引用任务」五个按钮（按 `aria-label` 或既有 testid 查）；有占位文案「有什么可以帮你的？Enter 发送，Shift+Enter 换行」；键入 `/` 不出现斜杠菜单、键入 `@` 不出现提及菜单；输入文字按 Enter → 调 `sendMessage(body)`。远端会话挂载时 `ipc.session.setRemoteViewed` 被调 `(sessionId, true)`，卸载时 `(sessionId, false)`。
  - 同文件：hub 不在线 → 显示 `composer-remote-offline` 且文案「节点离线，恢复后可继续发送」，输入框 `disabled`；hub 在线但对端离线 → 同上；对端版本过低且任务已终态 → `composer-remote-oldversion` 且文案「对方节点或 hub 版本过旧，升级后可对话」；`remote.state === 'gone'` → 占位「对端会话已不存在」。
  - 同文件：本会话有 `status:'streaming'` 的行且对端在线 → 有 `aria-label="停止"` 的按钮，点击调 `ipc.session.stopAll(sessionId)`；对端离线时同一数据下没有该按钮。
  - `RemoteSessionPill.test.tsx`：在线 → 文案「实时」；离线 → 「已断开 · 重连后恢复」；非远端会话 → 不渲染。
  - `SessionTargetCapsule.test.tsx` 增补：远端会话渲染只读胶囊，文案「办公机 · 投标项目部」，无 `capsule-chevron`，点击调 `onOpenMembers`，不调 `updateSessionTarget`；`kind:'chat'` 的空远端会话同样不可切换。
  - `SessionModelChip.test.tsx` 增补：远端会话渲染芯片，文案取 `remote.agents` 里 `isLeader` 那位的 `modelName`，没有 `session-model-chip-main` 按钮、没有下拉箭头；`agents` 为空或主智能体 `modelName` 为 `null` → 不渲染。
  - `MiddlePanel.test.tsx`：原先断言「远端跟踪任务执行会话渲染 `RemoteSessionPanel`」的用例改写为——远端会话渲染 `MessageList`（沿用现有 `data-testid`）与 `MentionInput`，且页面文本不含「补充指令」；未绑定的 `out` 会话（`remote` 为 `null`）行为另立一例：见 Step 3 的过渡分支。

- [x] **Step 2: 跑测试确认失败。**

- [x] **Step 3: 实现**。
  - `MiddlePanel`：删除 `RemoteSessionPanel` 与 `RemoteSessionStatusInline` 的 import 和分支；`activeSession.kind === 'task_execution' && !localExecution` 这个条件若仍被 `HumanRequestPanel` / `MentionInput` 的挂载判断用到，改成 `isRemoteSession(activeSession) ? false : 原条件` 之外的**新单值** `legacyTracking = activeSession.kind === 'task_execution' && !localExecution && !isRemoteSession(activeSession)`：未绑定的 `out` 会话（hub 离线补不了绑定、或 `backfillRemoteBindings` 之前建的）仍要有东西可看——给它们渲染一条居中提示「此委派会话尚未关联到执行节点，连接 momo-hub 后自动关联」（`data-testid="remote-session-unbound"`）+ `MentionInput`（只读占位）。`HumanRequestPanel` 与 `MentionInput` 对远端会话照常挂载。
  - 头部顺序：标题 → `SessionTargetCapsule` → `RemoteSessionPill` → `SessionModelChip`。`SessionModelChip` 的渲染闸 `!activeSession.readOnly` 不变（远端会话 `readOnly` 为假）。
  - `MentionInput`：`trackingReadOnly` 分支不变（未绑定的 `out` 会话仍走它）；远端模式 = `isRemoteSession(activeSession)`，此时不挂 `InputToolbar`、不挂 hidden file input、不解析 `/` 与 `@` 的菜单触发、`stopVisible` 加 `remoteOnline(...)` 条件；三种远端占位按优先级 `gone` → `!online` → `!sendCapable && 任务终态` 渲染在编辑面位置，`disabled`（`sendCapable = remoteSendCapable(hub store 的 hubProtoVer, peerProtoVerOf(activeSession.remote, hub-group store 的 groups))`）。`useEffect` 里按 `activeSessionId` 调 `setRemoteViewed`（依赖变化时先对旧会话传 `false`）。
  - 删除四个旧文件及其测试；`TaskDetailPanel` 改 import。

- [x] **Step 4: 跑测试确认通过**；`cd renderer && npx pnpm@9.0.0 vitest run src/components src/stores`；`grep -rn "RemoteSessionPanel\|RemoteSteerComposer\|RemoteSessionStatusInline\|remote-session\.view" src --include=*.ts --include=*.tsx | wc -l` 输出 `0`。

- [x] **Step 5: Commit** — `feat(renderer): 远端会话走本地输入框与消息列表；旧远端面板下线`

---

### Task 12: 渲染层收尾——成员浮层只读、名字解析、撤回与克隆隐藏、本机工具不渲染

> **实施期补入（2026-12-26）：** ① **前置小项**（单独一个 commit，Task 11 复审残留）：卡片级 `drop` 一律 `preventDefault`（main 既有——`window.ts` 的 `will-navigate` 对 `file:` 放行，落在卡片非编辑面的文件会让主窗口导航走）+ `defaultPrevented` 锁；hook 的 `loaded` 对 online 事件保持 `prev.loaded`（免首帧闪动）；`MiddlePanel` 及其测试的三处陈旧注释改准；两条「pending 窗口仍渲染列表」的同步断言挪到 `waitFor` 之前使其有牙；两处注释 / 用例标题的措辞。② **镜像行不挂 `ChangesChip`**（Task 10 复审残留）：`source === 'hub'` 的行在 `AgentReplyGroup.tsx` / `AgentStreamBubble.tsx` 两处挂载点不渲染变更芯片（镜像行恒空，省一次 `journal.list` 懒查）。③ **会话列表「执行中」脉冲的数据源**：远端会话行只在 hub 在线且对端在线时显示——列表层用一次 `lib/use-remote-session-hub.ts`（按需扩展它暴露 `hubOnline` / 在线节点集合，供逐行判定），不要每行一个 hook。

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

- [x] **Step 1: 写失败测试**：
  - `remote-names.test.ts`：`remote-agent:architect` 在 `agents` 里按 `slug` 命中 → 「架构师」；只有 `name` 命中 → 用 `name`；都不命中 → `null`；`remote-operator:n1` → `nodeName`，`nodeName` 为 `null` → `shortNodeId('n1')`；本地成员名优先于对端给的 `name`。
  - `MembersPanel.test.tsx` 增补：远端会话列出 `remote.agents` 的名字，没有 `member-model-control`、没有「全部恢复默认」按钮、没有「暂无成员」类空态文案。
  - `useBotNames` / `MessageList`：远端会话里 `sender:'remote-agent:architect'` 的行头部显示「架构师」、头像 emoji 取本地同 slug 成员的 `iconEmoji`；`remote-operator:n1` 的行显示节点名。断言落在 `MessageList.test.tsx`（夹具加一个远端会话）。
  - `BubbleToolbar` / `MessageBubble` 增补：远端会话里不渲染撤回按钮（沿用其既有 testid）；非远端会话不变。
  - `RoomList.test.tsx` 增补：远端会话的右键菜单没有「用相同成员新开会话」；hub 离线时 `streaming` 的远端会话行不显示「执行中」脉冲点，hub 在线且对端在线时显示。
  - `MiddlePanel.test.tsx` 增补：远端会话头部没有 `RoomToolBudgetBadge` 与 `InFlightPanel`（按既有 testid / `aria-label`），有导出按钮。

- [x] **Step 2: 跑测试确认失败。**

- [x] **Step 3: 实现**。`useBotNameMap` 对 `isRemoteSender` 的 id 调 `remoteDisplayName`；头像：`MessageFrame` 对远端发送者取本地同 slug 成员的 emoji，取不到回落 `avatarEmoji`。`canUndo` 的计算处加 `!isRemoteSession(会话)`。`RoomList` 的克隆条件加 `!isRemoteSession(menu.session)`。

- [x] **Step 4: 跑测试确认通过**；`cd renderer && npx pnpm@9.0.0 vitest run src/components src/stores src/lib`；仓库根 `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`。

- [x] **Step 5: Commit** — `feat(renderer): 远端会话的成员浮层只读、名字解析与本机操作隐藏`

---

### Task 13: 回环集成测试、全量门禁、文档

> **实施期补入（2026-12-26 / 27）：** ① **全量门禁前先重建 `electron/dist`**（`cd electron && npx pnpm@9.0.0 build`）——fork / dist 级用例读的是它，本检出的 dist 停在 2026-12-25 23:59，没有 `hub/session-server-ports.js` 与 `im/session-title.js`；renderer 也重建。② 主进程 `eventType` 并集（`electron/src/main/storage/messages/events-repo.ts`）补 `'thinking'`，与渲染层并集对齐（Task 10 修复轮只补了渲染层那份；两端无同步锁——要么补齐、要么加一把同步锁，二选一，报告注明）。③ 导入环扫描脚本入库（见 Step 4）。④ 文档里单列「待真机验证」：远端会话把文件拖到输入框上什么都不发生；hub 1.15 真机联调（步 4 之后）；Windows 实机。⑤ **并入 main 是单独的一步**（Task 13 之后、整分支终审之前）：主检出 `main` 自基点 `93843245` 后有与本分支重叠的改动（`stream.store` / `stream-aggregator` / `session.store` 及其测试、`types.d.ts`），并入后重取全量门禁。

**Files:**
- Create: `electron/tests/hub/remote-session-loopback.test.ts`
- Modify: `AGENTS.md`（项目概述加一条；「常见陷阱」如有新坑各加一行）、`docs/specs/2026-12-25-remote-session-parity-design.md`（状态行改「步 1 已实施」，附录 B 补记执行台账里的每条 Ruling）、`.omo/feature-matrices/2026-12-25-remote-session-parity.md`（W5 回填步 1 的证据）

**Interfaces:**
- Consumes: Task 5 的 `createSessionServer` 与生产 `sessionServerPorts()`（`readEvents` / `agentLabel` / `sessionAgents` 部分）、Task 7 的 `replicateEvents`、Task 8 / 8b / 9 的引擎与生产端口。

- [x] **Step 1: 写回环集成测试**。同一个测试库里模拟两个节点：「主节点」会话 `s-master` 带绑定行（`nodeId:'n-child'`、`remoteSessionId:'s-child'`、`workspaceName` 同名），「子节点」会话 `s-child` 登记在 `session_remote_owners`。fake 的 `hubRequest` 把引擎发出的 `session.events` / `session.send` / `session.stop` 请求就地转给本进程的应答器 `createSessionServer(生产 ports 的读事件 / 成员解析 / 发送落库，其余按用例需要替换).handleSessionRequest`（照 `client.request` 的语义：`ok` 时以 `result.payload` 兑现，否则以 `new RpcRemoteError(result.payload.code, result.payload.message)` 拒绝）。用例：
  - 子节点 `s-child` 里已有 3 条消息（owner 直落行、agent 的 `thinking_delta + text_delta + tool_call_start/result + final`、system 直落行）。主节点 `prepare('s-master')` 后：`s-master` 里按顺序有 owner 行、`sender:'remote-agent:…'` 的行（事件含 `text_delta`、`tool_call_start`、`tool_call_result`、`final` 各至少一条且都带 `mirror:true`；思考事件的载荷里**没有**思考正文）、system 行；agent 行 `status` 已终态；绑定行 `lastRemoteSeq` 等于子节点该会话 `message_events` 的最大 `seq`，`historyExhausted` 为真；`agentsJson` 等于子节点成员快照。
  - 引擎 `send('s-master', '接着说')` → `s-child` 里多一条 `sender:'owner'`、`source:'hub'` 的行，其 `id` 等于主节点本地那条 owner 行的 `id`；随后一轮 `syncForward('s-master')` 之后 `s-master` 里该 id 的行**只有一条**、正文仍是主节点发出的原文。
  - 子节点再跑一轮新回复后 `syncForward('s-master')` → 新行出现、旧行事件数不变。
  - 把 `s-child` 行删掉后 `syncForward('s-master')` → 绑定行 `gone === true`。
  - 长会话：子节点某会话事件数超过 2500 → `prepare` 触发的首轮同步按页推进（`session.events` 被调 ≥ 6 次、`afterSeq` 逐页递增且每次推进量等于上一页的事件数），结束后主节点拿到的行数等于子节点的消息数、事件数等于子节点的事件数减去 `direct_body` 的条数；期间 `prepare` 在 `REMOTE_PREPARE_TIMEOUT_MS` 内返回（用假计时器或把阈值调小后断言）。
  - 开机清扫：对 `s-master` 跑一次 `sweepStaleStreaming` 的等价调用后，其中一条仍是 `streaming` 的镜像行不被标失败。

- [x] **Step 2: 跑新测试确认通过**（这是集成用例，组件已就位；若有红，按 `momo-debug-rules` 先复现后修，修在组件任务的范围里并补该任务的回归锁）。

- [x] **Step 3: 全量门禁**（两个 workspace **依次**各跑一遍，命令前先切 Node 24）：
  - `cd electron && node scripts/test.mjs`（汇总行须与「文件数 / 用例数」口径一致，失败只允许 Global Constraints 列的已知偶红）
  - `cd renderer && npx pnpm@9.0.0 vitest run`
  - 仓库根 `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint && npx pnpm@9.0.0 build`
  - 改动 / 新增的 electron 测试文件逐个 `cd electron && npx eslint tests/<file>` 0 error。
  - `electron/dist/main` 的静态导入环：成员与合并基 `93843245` 逐字相同（4 个环 61 / 8 / 3 / 2），新增的边无一落在环里；新增模块不 import `electron` 运行期依赖。
  - 真实库只读核对（`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1' "SELECT name FROM workspaces"`）前后一致、无夹具名；无孤儿 vitest worker。

- [x] **Step 4: 文档与脚本入库**：
  - 把导入环扫描脚本入库为 `electron/scripts/import-cycle-scan.mjs`（文件头写明口径与用法；在仓库根 `node electron/scripts/import-cycle-scan.mjs` 运行），计划全局约束里的路径改指仓库内路径；在本分支 HEAD 上跑一遍，把四个环的规模与「本分支新模块零入环」的结论写进矩阵 W5。
  - `AGENTS.md`：项目概述加「远端会话（步 1）」一条（要点：子节点是正本、主节点按事件序号复制原始事件、`session.*` 通道、旧远端面板下线、hub 1.15 前置、步 2 / 3 待做），「关键文档」加设计与本计划两行，关键命令不变；顺手改准「架构关键点 · sessions 内核」里「`message_events.seq` 自增主键 = 时间线性显示的天然全序」一句（`seq` 是单消息内序号、`UNIQUE(message_id, seq)`，主键是 TEXT `id`，全序是 `rowid`）。
  - 设计稿：状态行改「步 1 已实施（分支 `feat/remote-session-parity`）」；把执行台账（`.superpowers/sdd/2026-12-25-remote-session-parity-step1/progress.md`）里的每条 Ruling 抄成附录 B 的「执行期裁定」一节。
  - 矩阵 W5：给 A、B 两组每格填测试名（文件 + 用例名）或显式「待验证：需 hub 1.15 真机」。

- [x] **Step 5: Commit** — `test(hub): 远端会话回环集成测试；步 1 全量门禁与文档回填`

---

## 执行期裁量的留痕

执行中做的任何 Ruling 都记进 `.superpowers/sdd/2026-12-25-remote-session-parity-step1/progress.md`，并在 Task 13 抄进设计稿附录 B。已预先裁定的：

- **hub < 1.13 不做纯文本降级投影**：设计 §7.10 原表「任一侧 < 1.13 → legacy 文本行投影」落为「只读 + 提示升级 hub」。当前 pin 已是 1.14.0，再往后兼容两版之前的 hub 不值得它的复杂度；代价是极老 hub 的用户在升级前看不到远端会话的历史。
- **`session.open` 不在本计划**：它只服务「直接新建」（步 3），`SESSION_RPC` 步 1 只含 `send / stop / events`。
- **加迁移必须移交末位哨兵**（Task 1 评审 Critical 1）：见 Global Constraints。
- **数据通道是「原始事件复制」，不是帧**（2026-12-26，设计附录 B）：帧协议是给只读查看器的显示投影（段号窗口相对、退化单帧、尾部每拍重读整窗），当复制日志用时每修一刀冒出下一处；不变量 1 的字面实现就是复制原始事件。代价：Task 3 的帧增量与 Task 4 的 ext 接线失去消费者（前者保留为默认关闭的可选能力，后者已删除）；hub 契约从「帧白名单放行」变成「一个透传方法」。
- **步 1 不做「向前翻历史」**：首次同步从序号 0 按页追平全部历史，本地副本对游标之前永远是完整的，`beforeSeq` 方向、`pullEarlier` 与 `history_exhausted` 的「向对端翻更早」语义一并取消；`history_exhausted` 改记「首轮是否已追平」。代价：首次打开超长会话要顺序追平（每页 500 条），`prepare` 3 秒上限之后的部分边落边推。
- **对端成员快照随 `session.events` 应答返回**：旧计划里 `agents_json` 只有线协议字段、没有任何任务往绑定行写值；现在每页应答带 `agents`，引擎发现与绑定行不同才写。代价：每次轮询多一次成员清单查询（索引查询，量级可忽略）。
- **首次同步的标志按「首轮是否追平」持久化**（绑定行 `history_exhausted`）：不按「当前 `last_remote_seq` 是否为 0」每页现算——首轮中途断线恢复后，后续页若被当成非首次，会被单调钳制到本地系统卡之后。
- **帧聚合器的 `ext` 能力保留为默认关闭、无消费者**：`view-server` 不传 `ext`；是否删除这段能力留整分支评审裁定。
- **回环集成测试不在同一个库里模拟两个节点**（2026-12-27，Task 13a）：`messages.id` 是全局 PRIMARY KEY，而主节点副本的行 id 按设计等于子节点的消息 id——同一个库里复制器 `getMessage(head.id)` 恒命中子节点自己的行、走「已有行」跳过分支，主节点侧恒 0 行。改为子节点一侧真库（生产应答器 `createSessionServer`），主节点一侧真引擎 / 解析 / 复制器 + 内存消息仓库（`ReplicatorPorts` 的内存实现）；进程内切换两个库连接会踩到模块级缓存的预编译语句与事件缓冲单例，不走那条路。Task 13 Step 1 的原文按同库写的，以本条为准。
- **Task 13 实际落成三段**（2026-12-27）：13a「回环用例 + 主进程 `eventType` 并集补 `'thinking'`（与渲染层对齐）并加两端同步锁 + 导入环扫描脚本入库」提交 `884ed13c`（修复轮与复审残留各一个提交 `020b7b36` / `4305ff4c`）；并入 `main@9118c755` 是合并提交 `5551efbe`（四处渲染层冲突按两边保留解决）；文档回填走 `docs:` 提交——`b8c6808a`（设计稿附录 B5）与其后的收尾（`AGENTS.md`、设计稿状态行、本计划的复选框与留痕），与 Step 5 原先写的单笔 `test(hub)` 提交不同（提交单类型纪律）。矩阵 W5 已回填，但目录 gitignored、不进提交。复选框在文档回填时统一勾选，执行期以台账 `.superpowers/sdd/2026-12-25-remote-session-parity-step1/progress.md` 为准。
- **终审修复波改掉的三个计划交付（2026-12-27）**：Task 2 的 `deleteEventsByMessage`（投影器时代「整段替换」的遗留，换道后零消费者）连同测试删除；Task 5 的读查询从 `message_events e JOIN messages m … ORDER BY e.rowid` 改为有界写法（设计附录 B5 第 75 条），页字节上限改按 UTF-8 字节；Task 13a 入库的导入环扫描脚本从「只打印现状」改为由 `tests/scripts/import-cycle-lock.test.ts` 机械把门（附录 B5 第 78 条）。计划正文不回填，以设计稿附录 B5 第 73–82 条与本节为准。
