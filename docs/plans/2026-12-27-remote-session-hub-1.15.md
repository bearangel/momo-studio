# 远端会话 · hub 1.15（步 4 · 步 1 部分）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让已合入的步 1（远端会话「看与说」）在真实拓扑里可验、可用：hub 透传 `session.send / stop / events`，事件页不炸连接，studio 补上四处配套，然后做双节点真机验收。

**Architecture:** hub 侧新增 `SessionRouter`（照 `RemoteViewRouter` 的转发 / 挂起 / 对账形状），授权锚定到「创建该执行会话的那条委派的发起方」并每次复核同组，转发时把请求方写进载荷；WS 信封上限 1 → 4 MiB。studio 侧：子节点按序列化字节给事件页做四层预算（单条事件 / 正文 / 整页 / 成员清单）、核对载荷里的请求方、草稿接管时登记所有者、引擎按方法抬高请求超时。两个仓各在自己的分支上，均不推送。

**Tech Stack:** TypeScript；hub = fastify + `@fastify/websocket`（`ws`）+ better-sqlite3 + vitest；studio = Electron 主进程（CommonJS）+ vitest（经 `electron/scripts/test.mjs`）。

**Spec:** `docs/specs/2026-12-27-remote-session-hub-1.15-design.md`（下称「设计稿」；执行者须与计划一并阅读）。上游：`docs/specs/2026-12-25-remote-session-parity-design.md` 附录 B。

## Global Constraints

- **两个仓、两条分支、都不推送**：
  - hub：`/Users/stbearangel/dev/AiProject/momo-hub`，分支 `feat/session-rpc-1.15`（自 `main@a036434`）。**不推送、不打标签、不发包、不改 `package.json` 的版本号**（0.7.7 → 0.7.8 的发版提交留给负责人）。
  - studio：`/Users/stbearangel/.local/share/opencode/worktree/453468/feat/remote-session-parity`（目录名是旧的，检出的是分支 `feat/remote-session-hub-1.15`，自 `main@41703445`）。不动版本号。
- **注释、文档、提交说明一律中文**；标识符英文。TypeScript strict：禁止 `any` / `@ts-ignore` / `as any`。
- hub 的命令（仓根）：`source ~/.nvm/nvm.sh && nvm use 24 >/dev/null`；`npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`、`npx pnpm@9.0.0 test`（全量 21 文件 / 464 用例约 8 秒——每个任务收尾都跑全量）；定向：`cd packages/hub && npx pnpm@9.0.0 exec vitest run tests/<file>`。改动前基线全绿。
- studio 的命令：electron 测试一律 `cd electron && node scripts/test.mjs tests/<路径>`（不要裸 `node` / 裸 `vitest`）；改了 `electron/src/main/**` 后先 `cd electron && npx pnpm@9.0.0 build` 再跑 fork / dist 级用例；仓库根 `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`；改动的 electron 测试文件逐个 `cd electron && npx eslint tests/<file>`（不要带 `-f unix`）。本计划不涉及 renderer。
- 测试文件位置：hub 在 `packages/hub/tests/*.test.ts`；studio 的 electron 测试集中放 `electron/tests/**`。
- Conventional Commits。hub 的先例：`feat(protocol): 1.14.0——…`、`feat: 协议 1.13.1——…`、`chore(release): 0.7.6`。
- **协议常量两边必须逐字一致**：设计稿 §4.2 的名字与数值就是两边的单源（hub `src/session.ts` 与 studio `hub/session-wire.ts`）。
- **所有「线上大小」一律按序列化后的 UTF-8 字节数计**（`Buffer.byteLength(JSON.stringify(x), 'utf8')`），不用原始字符串长度。
- hub 日志**不得**带消息正文或事件载荷。
- 已知环境偶红（不要为它们改无关测试）：studio `tests/sandbox/win-process-view.test.ts` 深路径断言、`seatbelt-behavior.darwin` 探针、`runtime-loop-guard-bg-read` / `shell-background` 计时用例。

## Review Focus

1. **一页应答超过 hub 的 WS 上限**：`ws` 对超限帧断开连接——子节点整个掉线，主节点重试同一页、再断。一个 3 MiB 的工具结果事件或一条 1 MiB 的正文就该触发。期望：任何一页 < 3 MiB，hub 4 MiB 之下不断（Task 3 的关系锁与大页用例、Task 5 的四层预算用例）。
2. **游标在「丢尾部事件」与「整页都是被清洗掉的事件」时卡死或跳过**：`pageMaxSeq` 取原始行的最大序号正是为了前者不卡；改成取线上事件就会让整页被清洗掉（全是 `thinking_truncated`）时游标不动。期望：没丢事件时游标 = 原始最大序号；丢了尾部事件时游标 = 最后一个返回事件的原始序号；整页被清洗掉时游标照常前进（Task 5）。
3. **请求方被伪造或缺失**：hub 转发时覆盖 `fromNodeId`（Task 3 用例 6），子节点核对它（Task 6）——两道闸各一把锁。
4. **退组后仍能访问**：发起方或目标退组、组解散之后，hub 必须回 `forbidden`（Task 2 用例 12）。
5. **慢链路上的大页永远追不平**：studio 的请求超时（原 10 秒）先于 hub 的转发超时（30 秒）到，同一页反复超时。期望：`session.events` 35 秒、`send / stop` 20 秒（Task 8）。

另有三条设计稿点名、由验收盖住（Task 10）：peer 草稿接管的会话一打开就 `gone`（Task 7 先修）；真实链路上的页大小分布；hub 日志里没有正文。

---

## A 部分 · hub 仓（`/Users/stbearangel/dev/AiProject/momo-hub`，分支 `feat/session-rpc-1.15`）

### Task 1: 协议增量 1.15.0——`session.*` 常量、类型与门槛

**Files:**
- Create: `src/session.ts`（协议包新域文件，与 `remote-view.ts` 同级）
- Modify: `src/methods.ts`（`RPC` 加 `session`、`METHOD_REQUIRED_MINOR` 登记）、`src/index.ts`（`export * from './session'`）、`src/version.ts`（`PROTOCOL_VERSION`）
- Test: `packages/hub/tests/protocol-catalog.test.ts`（增补）、`packages/hub/tests/protocol-session.test.ts`（新建）

**Interfaces:**
- Produces（全部从 `momo-hub-protocol` 导出，名字与数值逐字照设计稿 §4.2）：
  - `SESSION_RPC = { send: 'session.send', stop: 'session.stop', events: 'session.events' } as const`、`RPC.session`
  - `SESSION_RPC_REQUIRED_MINOR = 15`、`SESSION_SEND_BODY_MAX = 32 * 1024`、`SESSION_EVENTS_PAGE_MAX = 500`、`SESSION_EVENTS_PAGE_BYTES_MAX = 2 * 1024 * 1024`、`SESSION_EVENTS_PAGE_ENVELOPE_MAX = 2_621_440`、`SESSION_HEAD_BODY_MAX = 512 * 1024`、`SESSION_EVENT_WIRE_MAX = 2 * 1024 * 1024`、`SESSION_AGENTS_MAX = 64`、`SESSION_EVENTS_FORWARD_TIMEOUT_MS = 30_000`、`SESSION_CONTROL_FORWARD_TIMEOUT_MS = 15_000`（hub 转发 `session.events` / `send·stop` 的缺省超时；studio 引擎的请求超时按它推导，见 Task 8）
  - 类型 `SessionRemoteAgent`、`SessionFromNode`、`SessionSendReq / Res`、`SessionStopReq / Res`、`SessionEventsReq / Res`、`SessionEventWire`、`SessionMessageHead`（含 `bodyTruncated?: boolean`）
  - `METHOD_REQUIRED_MINOR[RPC.session.send | stop | events] = 15`；`PROTOCOL_VERSION = '1.15.0'`

- [x] **Step 1: 写失败的测试**（`protocol-session.test.ts`，并在 `protocol-catalog.test.ts` 增补）

```ts
it('PROTOCOL_VERSION 升到 1.15.0', () => { expect(PROTOCOL_VERSION).toBe('1.15.0'); });
it('session.* 三方法名稳定，门槛 15', () => {
  expect(RPC.session).toEqual({ send: 'session.send', stop: 'session.stop', events: 'session.events' });
  expect(SESSION_RPC_REQUIRED_MINOR).toBe(15);
  for (const m of Object.values(SESSION_RPC)) expect(METHOD_REQUIRED_MINOR[m]).toBe(15);
});
it('线上上限常量与设计稿一致', () => {
  expect(SESSION_EVENTS_PAGE_MAX).toBe(500);
  expect(SESSION_EVENTS_PAGE_BYTES_MAX).toBe(2 * 1024 * 1024);
  expect(SESSION_EVENTS_PAGE_ENVELOPE_MAX).toBe(2_621_440);
  expect(SESSION_HEAD_BODY_MAX).toBe(512 * 1024);
  expect(SESSION_EVENT_WIRE_MAX).toBe(2 * 1024 * 1024);
  expect(SESSION_AGENTS_MAX).toBe(64);
  expect(SESSION_SEND_BODY_MAX).toBe(32 * 1024);
  expect(SESSION_EVENTS_FORWARD_TIMEOUT_MS).toBe(30_000);
  expect(SESSION_CONTROL_FORWARD_TIMEOUT_MS).toBe(15_000);
});
```
并在 `protocol-catalog.test.ts` 增一条**既有门槛快照锁**：`METHOD_REQUIRED_MINOR` 里去掉三个 `session.*` 键后，与改前全表逐项相等（改前先跑一段脚本把当前表打印出来，原样贴进测试当快照）。

- [x] **Step 2: 跑测试确认失败** — `cd packages/hub && npx pnpm@9.0.0 exec vitest run tests/protocol-session.test.ts`，预期因导出不存在而失败。
- [x] **Step 3: 实现** — `src/session.ts` 写 §4.2 的常量与类型（注释中文，每个常量一句用途）；`methods.ts` 里 `RPC` 加 `session: SESSION_RPC`，`METHOD_REQUIRED_MINOR` 三行 = 15，带一行注释「1.15.0：session.* 三方法 minor-15——低版本调用方由分发守卫回 unsupported_method」；`index.ts` 导出；`version.ts` 改 `'1.15.0'` 并在版本注释块顶部加一行 1.15.0 的说明（照既有格式）。
- [x] **Step 4: 跑测试确认通过** — 全量 `npx pnpm@9.0.0 test`、`typecheck`、`lint` 退 0。
- [x] **Step 5: Commit** — `feat(protocol): 1.15.0——session.send/stop/events 三方法、线上上限常量与门槛登记`

### Task 2: `SessionRouter`——授权、校验、转发与对账

> **实施期修订（2026-12-27，执行者回报后）：** `server.ts` 的构造选项接口实名 `CreateHubServerOpts`（计划写成 `HubServerOptions`）；授权 SQL 的占位符用匿名 `?`（better-sqlite3 位置数组绑定不认 `?1/?2/?3`，设计稿已改准）；`clientMessageId` 补长度上界 128（随 Task 3 落地）。

**Files:**
- Create: `packages/hub/src/session.ts`
- Modify: `packages/hub/src/server.ts`（分发表登记、上行 `res` 分流、`onNodeOffline` 钩子、`HubServerOptions`）
- Test: `packages/hub/tests/session.test.ts`（新建；装置照抄 `peer-mode.test.ts` 的 `connect / callRpc / errCode / report`，委派与 running 回填的调用照抄 `server.integration.test.ts` 里的委派用例）

**Interfaces:**
- Consumes: Task 1 的 `RPC.session`、常量与类型；`groups.ts` 的 `RpcOutcome`、`GroupHandlerContext`、`isMember`；`registry.ts` 的 `NodeRegistry.sendTo / get`；协议包的 `minorOf`、`ResponseEnvelope`。
- Produces:
  ```ts
  export interface SessionRouterOpts { forwardTimeoutMs?: number }   // 测试注入：同时覆盖两类超时
  export class SessionRouter {
    constructor(db: Database.Database, registry: NodeRegistry, opts?: SessionRouterOpts)
    handleSession(ctx: GroupHandlerContext, method: string, payload: unknown): Promise<RpcOutcome>
    acceptSessionRes(fromNodeId: string, res: ResponseEnvelope): void
    onNodeOffline(nodeId: string): void
  }
  export function isSessionRpcMethod(method: string): boolean
  ```
  `HubServerOptions` 加 `sessionForwardTimeoutMs?: number`。缺省超时取协议常量 `SESSION_EVENTS_FORWARD_TIMEOUT_MS`（30 秒）与 `SESSION_CONTROL_FORWARD_TIMEOUT_MS`（15 秒）；测试注入的 `forwardTimeoutMs` 同时覆盖两者。

- [x] **Step 1: 写失败的测试**（`session.test.ts`；夹具：L 组长建 lf 组、W 入组；L `task.delegate` 给 W；W `report(taskId, { status: 'running', sessionId, progress: {...} })` 回填会话）

```ts
it('发起方调 session.events：W 收到换过 id 的请求、载荷带 fromNodeId=L、其余字段原样；应答逐字段透传（含 pageMaxSeq）', …)
// 断言：W 侧 req.id !== L 侧原 id；req.payload.fromNodeId === L.nodeId；req.payload.sessionId/afterSeq/limit/targetNodeId 等于 L 发的；
// L 侧 res.ok 且 res.payload toEqual W 回的页对象
it('旁观者 X 调同一会话 → forbidden，W 没收到请求；账本里没有的会话 → forbidden；targetNodeId 与账本不符 → forbidden', …)
it('终态委派（W report done）的会话照常放行', …)
it('W 离线 → node_offline；W 在途掉线 → 立即 node_offline（不占超时窗）', …)
it('调用方协议 1.14.0 → 分发守卫 unsupported_method{requiredMinor:15}', …)
it('形状校验：limit 0 / 501、afterSeq -1、body 超 32 KiB、缺 sessionId、clientMessageId 缺失 → bad_request，W 没收到请求', …)
it('超时：W 不应答 → L 收到 internal「目标节点响应超时」（forwardTimeoutMs 调小）', …)
it('迟到 / 重复的 res 被静默忽略（W 回两次，L 只收到一次应答，hub 不抛）', …)
it('退组即收回：W 退组后 L 调 → forbidden；L 退组后调 → forbidden；组解散后 → forbidden', …)
```

- [x] **Step 2: 跑测试确认失败** — `npx pnpm@9.0.0 exec vitest run tests/session.test.ts`，预期 `unknown_method`（方法未登记）。
- [x] **Step 3: 实现 `SessionRouter`**
  - `handleSession` 的校验序：载荷形状（设计稿 §5.2 的 `bad_request` 条目）→ 授权 SQL（§5.2：`delegations.session_id = sessionId AND target_node_id = targetNodeId AND by_node_id = ctx.nodeId` + 两个 `group_members` 存在性判断；不命中 `forbidden`「仅该会话所属委派的发起方可访问」）→ 目标在线（`sendTo` 回 `'offline'` → `node_offline`）→ 转发。
  - 转发：`{ v:1, kind:'req', id: randomUUID(), method, payload: { ...(载荷对象), fromNodeId: ctx.nodeId } }`；挂起表 `Map<id, { method, callerNodeId, targetNodeId, settle, timer }>`；超时回 `internal`「目标节点响应超时」。
  - `acceptSessionRes`：挂起项存在且 `targetNodeId === fromNodeId` 才结算 `{ ok: res.ok, payload: res.payload }`。
  - `onNodeOffline(nodeId)`：目标或调用方为 `nodeId` 的挂起项都以 `node_offline` 结算。
  - `server.ts`：三方法登记 → `(ctx, payload) => sessionRouter.handleSession(ctx, <method>, payload)`；`session.*` **不进** `LEADER_ONLY_METHODS`；`res` 分流在 `isViewRpcMethod` 之后、镜像回执兜底之前加 `else if (isSessionRpcMethod(env.method)) sessionRouter.acceptSessionRes(session.nodeId, env)`；close 处理器里加 `sessionRouter.onNodeOffline(session.nodeId)`。
  - 日志：授权失败 / 超时 / 离线结算各一条 `logger.warn`，字段只有 `method / callerNodeId / targetNodeId / sessionId`。
- [x] **Step 4: 跑测试确认通过** — 定向 + 全量 `test`、`typecheck`、`lint`。
- [x] **Step 5: Commit** — `feat(hub): session.* 定向透传——授权锚定委派发起方并复核同组、换 id 转发、挂起对账`

### Task 3: 目标版本门、WS 上限 4 MiB、大页与伪造请求方、peer 组、CHANGELOG

**Files:**
- Modify: `packages/hub/src/session.ts`（目标版本门）、`packages/hub/src/server.ts`（`HUB_WS_MAX_PAYLOAD_BYTES` 与注释）
- Modify: `CHANGELOG.md`（顶部新增小节）
- Test: `packages/hub/tests/session.test.ts`（增补）

**Interfaces:**
- Produces: `HUB_WS_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024`；目标协议 minor < 15 → `node_unsupported`（message 含目标版本与所需版本）。

- [x] **Step 1: 写失败的测试**

```ts
it('W 协议 1.14.0（connect 时报旧版本）→ L 收到 node_unsupported（message 含 1.14.0 与 1.15），W 没收到请求', …)
it('L 伪造 payload.fromNodeId=X → W 收到的 fromNodeId 仍是 L', …)
it('大页：W 应答约 2.5 MiB 的 session.events 载荷 → L 完整收到（逐字节长度一致）', …)
it('WS 上限关系锁：HUB_WS_MAX_PAYLOAD_BYTES − (SESSION_EVENT_WIRE_MAX + SESSION_HEAD_BODY_MAX) ≥ 1 MiB', …)
it('peer 组：成员间草稿委派、W report running 回填会话后，发起方调 session.events 成功；组长之外的成员调 → forbidden', …)
it('日志不带正文：授权失败 / 超时 / 离线结算三条 warn 的参数序列化后不含 body 与事件载荷原文（spy logger.warn）', …)
```
（`HUB_WS_MAX_PAYLOAD_BYTES` 需从 `server.ts` 导出供断言。）

- [x] **Step 2: 跑测试确认失败** — 预期：目标版本门用例收到的是透传结果而非 `node_unsupported`；关系锁因 1 MiB 上限红。
- [x] **Step 3: 实现** — `handleSession` 在授权之后、转发之前取 `registry.get(targetNodeId)?.peerProtoVer`，`minorOf` 低于 15 则不转发并回 `node_unsupported`（照 `delegations.handleAnswer` 的目标版本复核写法）；`HUB_WS_MAX_PAYLOAD_BYTES` 改 4 MiB，注释改准（设计稿 §5.5 的上界证明一句带过）；`CHANGELOG.md` 顶部加 `## 0.7.8（未发布，协议 1.14.0 → 1.15.0）`——三方法、授权锚与复核同组、`fromNodeId`、**WS 上限 1 → 4 MiB 是安全参数变化请负责人知悉**、引用设计稿路径 `docs/specs/2026-12-27-remote-session-hub-1.15-design.md`（studio 仓）。
- [x] **Step 4: 跑测试确认通过** — 全量 `test`、`typecheck`、`lint` 退 0。
- [x] **Step 5: Commit** — `feat(hub): session.* 目标版本门与 4 MiB 信封上限；peer 组发起方放行；CHANGELOG 0.7.8 未发布`

---

## B 部分 · studio 仓（分支 `feat/remote-session-hub-1.15`）

### Task 4: 镜像常量与类型对齐协议包（`fromNodeId` / `bodyTruncated` / 四个上限）+ 同步锁

**Files:**
- Modify: `electron/src/main/hub/session-wire.ts`
- Test: `electron/tests/hub/session-events-parse.test.ts`（增补）、`electron/tests/hub/session-wire-sync.test.ts`（新建）

**Interfaces:**
- Produces（与 Task 1 逐字一致）：`SESSION_EVENTS_PAGE_ENVELOPE_MAX`、`SESSION_HEAD_BODY_MAX`、`SESSION_EVENT_WIRE_MAX`、`SESSION_AGENTS_MAX`、`SESSION_EVENTS_FORWARD_TIMEOUT_MS`、`SESSION_CONTROL_FORWARD_TIMEOUT_MS`；`SessionSendReq / SessionStopReq / SessionEventsReq` 加 `fromNodeId?: string`；`SessionMessageHead` 加 `bodyTruncated?: boolean`（解析器：布尔或缺失，其它类型 → malformed）。
- `session-wire-sync.test.ts`：从 `'momo-hub-protocol'` 动态取上述常量（含两个转发超时）与 `SESSION_RPC / SESSION_RPC_REQUIRED_MINOR / SESSION_EVENTS_PAGE_MAX / SESSION_EVENTS_PAGE_BYTES_MAX / SESSION_SEND_BODY_MAX`，任一取不到（pin < 1.15）→ 整文件 `describe.skip` 并 `console.info` 一行说明；取得到则逐项 `toBe` 镜像值。

- [x] **Step 1: 写失败的测试** — 解析器：`bodyTruncated: true` 通过且字段保留；`bodyTruncated: 'yes'` → `malformed`。同步锁文件在当前 pin 下 skip（跑一遍确认是 skip 不是 fail）。
- [x] **Step 2: 跑测试确认失败** — `cd electron && node scripts/test.mjs tests/hub/session-events-parse.test.ts`。
- [x] **Step 3: 实现** — 常量与类型加进 `session-wire.ts`（每个常量一句注释，与协议包同文）；解析器认 `bodyTruncated`。
- [x] **Step 4: 跑测试确认通过** — 定向 + `npx pnpm@9.0.0 typecheck`。
- [x] **Step 5: Commit** — `feat(hub): session-wire 镜像对齐协议 1.15——线上上限四常量、fromNodeId、bodyTruncated；协议包同步锁（升 pin 后生效）`

### Task 5: 页信封预算——四层防线与游标

**Files:**
- Create: `electron/src/main/hub/session-page-budget.ts`（叶子：只依赖 `session-wire.ts` 的常量与类型，不碰 DB、不碰 electron）
- Modify: `electron/src/main/hub/session-server.ts`（`SESSION_RPC.events` 分支接线）
- Test: `electron/tests/hub/session-page-budget.test.ts`（新建）、`electron/tests/hub/session-server.test.ts`（增补接线用例）

**Interfaces:**
- Produces:
  ```ts
  export function wireBytes(value: unknown): number;   // Buffer.byteLength(JSON.stringify(value), 'utf8')
  export function capEventForWire(event: SessionEventWire): SessionEventWire;   // 序列化 > SESSION_EVENT_WIRE_MAX → payload 换成 { truncated: true, originalBytes }
  export function capHeadForWire(head: SessionMessageHead): SessionMessageHead; // JSON.stringify(body) > SESSION_HEAD_BODY_MAX → 截到上限内（UTF-8 字符边界）+ bodyTruncated: true
  export interface SessionPageToFit { events: SessionEventWire[]; rawSeqs: number[]; messages: SessionMessageHead[]; agents: SessionRemoteAgent[]; hasMore: boolean; rawPageMaxSeq: number }
  export function fitEventsPage(page: SessionPageToFit): SessionEventsRes;
  ```
  `rawSeqs[i]` = `events[i]` 对应的原始行序号（与 `events` 等长）。`fitEventsPage` 的游标规则：没丢事件 → `pageMaxSeq = rawPageMaxSeq`；丢了 → `pageMaxSeq = rawSeqs` 的最大值；`events` 为空 → `rawPageMaxSeq`。

- [x] **Step 1: 写失败的测试**（`session-page-budget.test.ts`）

```ts
it('单条事件序列化 > 2 MiB → payload 换成占位、其余字段不变；≤ 上限的原样', …)
it('正文 JSON.stringify 后 > 512 KiB → 截到上限内、bodyTruncated=true、截点在 UTF-8 字符边界（含emoji）；含大量引号/换行的正文按转义后字节算', …)
it('成员清单 > 64 条截断', …)
it('整页序列化 > 2.5 MiB → 从尾部丢事件、无引用的消息头一并丢、hasMore=true；丢后 ≤ 2.5 MiB', …)
it('游标：没丢事件 → pageMaxSeq = rawPageMaxSeq；丢了 → 等于最后返回事件的 rawSeqs；events 为空 → rawPageMaxSeq', …)
it('只剩一条事件时不丢（至少前进一条），且该页序列化 < 3 MiB', …)
```
接线用例（`session-server.test.ts`）：经 `handleSessionRequest(SESSION_RPC.events)` 返回的页，`wireBytes(payload) ≤ SESSION_EVENTS_PAGE_ENVELOPE_MAX`，或只剩一条事件时 `< 3 MiB`。

- [x] **Step 2: 跑测试确认失败** — 模块不存在而失败。
- [x] **Step 3: 实现** — 叶子函数照接口注释；`session-server.ts` 的 events 分支：清洗循环里并行记 `rawSeqs`（清洗后为 null 的行不记），`pageMaxSeq` 改记原始最大 `rawPageMaxSeq`，最后 `return { ok: true, payload: fitEventsPage({ events, rawSeqs, messages, agents, hasMore: page.hasMore, rawPageMaxSeq }) }`。**变异自证**：把 `fitEventsPage` 换成恒等函数 → 「整页 > 2.5 MiB」与「只剩一条 < 3 MiB」两条必红，原始输出贴报告，然后还原。
- [x] **Step 4: 跑测试确认通过** — 定向：`node scripts/test.mjs tests/hub/session-page-budget.test.ts tests/hub/session-server.test.ts tests/hub/session-server-ports.test.ts tests/hub/remote-session-loopback.test.ts`；仓库根 typecheck / lint。
- [x] **Step 5: Commit** — `fix(hub): 子节点事件页按序列化字节做四层预算——单条事件/正文/整页/成员清单；丢尾部事件时游标落在最后返回事件`

### Task 6: 子节点核对载荷里的请求方

**Files:**
- Modify: `electron/src/main/hub/session-server.ts`（`SessionServerPorts` 加 `remoteOwnerOf`、三个分支核对）、`electron/src/main/hub/session-server-ports.ts`（生产实现）、`electron/tests/hub/remote-session-loopback.test.ts`（假 hub 转发时带 `fromNodeId`）
- Test: `electron/tests/hub/session-server.test.ts`（增补）、`electron/tests/hub/remote-session-loopback.test.ts`（增补）

**Interfaces:**
- `SessionServerPorts` 加 `remoteOwnerOf(sessionId: string): string | null`（生产 = `getRemoteOwner(sessionId)?.ownerNodeId ?? null`）。既有测试的假 ports 补这一项。

- [x] **Step 1: 写失败的测试**
```ts
it('fromNodeId 等于登记的 owner → 照常；不等于 → not_found（与未登记同码）；缺失 → 维持只校验已登记', …)   // 三个方法各一遍
```
回环：假 hub 转发时 `payload.fromNodeId = <绑定行的 ownerNodeId>`（正例照常通过）；增补一条「假 hub 填错的 fromNodeId → 主节点那一轮同步失败、游标不推进」。
- [x] **Step 2: 跑测试确认失败** — 填错的 `fromNodeId` 现在被放行。
- [x] **Step 3: 实现** — `handleSessionRequest` 开头取 `p.fromNodeId`，三个分支在 `isRemoteOwnedSession` 之后核对；不等回 `not_found`（`SESSION_ERROR_TEXT.notFound`，不泄露）。
- [x] **Step 4: 跑测试确认通过** — 定向 + typecheck。
- [x] **Step 5: Commit** — `feat(hub): 子节点核对 session.* 载荷里的请求方（hub 权威置位的 fromNodeId）`

### Task 7: 平行草稿接管执行时登记所有者

**Files:**
- Modify: `electron/src/main/hub/delegation-runner.ts`（`adoptDraftExecution`）
- Test: `electron/tests/hub/delegation-runner.test.ts`（增补到平行草稿接管的既有用例旁）

- [x] **Step 1: 写失败的测试** — 「平行草稿被接管执行后 `registerRemoteOwner` 立刻被调、参数为该草稿的 `byNode / groupId / 新建会话 id`」（现有用例应断言未调，改前先红）。
- [x] **Step 2: 跑测试确认失败** — `node scripts/test.mjs tests/hub/delegation-runner.test.ts`。
- [x] **Step 3: 实现** — `adoptDraftExecution` 里 `store.upsert` 之前加 `ports.registerRemoteOwner?.({ sessionId, ownerNodeId: record.byNode, groupId: record.groupId ?? null })`（幂等；注释写明「不登记则远端会话一打开就被回 not_found、绑定标 gone」）。
- [x] **Step 4: 跑测试确认通过** — 定向 + typecheck。
- [x] **Step 5: Commit** — `fix(hub): 平行草稿接管执行时登记远端会话所有者——此前只有重启回填才补`

### Task 8: 引擎的请求超时按方法抬高

**Files:**
- Modify: `electron/src/main/hub/remote-session-engine.ts`（`RemoteSessionEnginePorts.hubRequest` 加第三参、两处调用传超时）、`electron/src/main/hub/remote-session-engine-ports.ts`（透传）、`electron/src/main/hub/index.ts:329` 附近（透传到 `hubRequest<T>(method, payload, timeoutMs)`）
- Test: `electron/tests/hub/remote-session-engine.test.ts`（增补；第 540 行附近的 `toHaveBeenCalledWith('session.events', {...})` 改为带第三参）

**Interfaces:**
- `RemoteSessionEnginePorts.hubRequest(method: string, payload: unknown, timeoutMs?: number): Promise<unknown>`
- 导出常量 `SESSION_EVENTS_RPC_TIMEOUT_MS = SESSION_EVENTS_FORWARD_TIMEOUT_MS + 5_000`（35 秒）、`SESSION_CONTROL_RPC_TIMEOUT_MS = SESSION_CONTROL_FORWARD_TIMEOUT_MS + 5_000`（20 秒）——住 `remote-session-engine.ts`，按 `session-wire.ts` 镜像的协议常量推导，不写死数字（「studio 恒高于 hub」是机械关系）。

- [x] **Step 1: 写失败的测试** — `session.events` 的调用第三参为 35_000，`session.send / stop` 为 20_000；假计时器下 34 秒返回的页不算超时。
- [x] **Step 2: 跑测试确认失败**。
- [x] **Step 3: 实现** — 签名加参并透传三处；引擎在 `SESSION_RPC.events` 调用传 `SESSION_EVENTS_RPC_TIMEOUT_MS`，`send / stop` 传 `SESSION_CONTROL_RPC_TIMEOUT_MS`。
- [x] **Step 4: 跑测试确认通过** — 定向：`node scripts/test.mjs tests/hub/remote-session-engine.test.ts tests/hub/remote-session-engine-ports.test.ts tests/hub/remote-session-engine-wiring.test.ts tests/hub/remote-session-loopback.test.ts`；typecheck。
- [x] **Step 5: Commit** — `fix(hub): 远端会话引擎的请求超时按方法抬高到高于 hub 转发超时（events 35s / send·stop 20s）`

### Task 9: 文档回填与两仓全量门禁

**Files:**
- Modify: `AGENTS.md`（项目概述加「远端会话 · hub 1.15」一条；关键文档两行）、`CHANGELOG.md`（alpha.107 的远端会话小节补一段）、`docs/specs/2026-12-27-remote-session-hub-1.15-design.md`（状态行「已实施」、附录 A 补执行期裁定）、本计划（复选框、文末「执行期裁量的留痕」）
- 读：`.superpowers/sdd/2026-12-27-remote-session-hub-1.15/progress.md`（台账，gitignored）

- [x] **Step 1: hub 全量门禁** — 仓根 `typecheck` / `lint` / `test`，汇总行抄进报告（预期 23 文件上下 / 用例数按实际）。
- [x] **Step 2: studio 全量门禁** — 先 `cd electron && npx pnpm@9.0.0 build`，两个 workspace 依次各跑一遍（renderer 也跑——确认零影响）；仓库根 typecheck / lint；改动的 electron 测试文件逐个 eslint；`node electron/scripts/import-cycle-scan.mjs` 环规模仍 `38 / 8 / 3 / 2`（新叶子 `session-page-budget.ts` 不得入环）；真实库只读核对（`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1' "SELECT name FROM workspaces"`）前后一致；无孤儿 vitest worker。
- [x] **Step 3: 文档** — 照台账里的每条 Ruling 回填设计稿附录 A；AGENTS.md 条目写清：hub 侧三方法与授权锚、WS 上限 4 MiB 是安全参数变化、studio 四处配套、门禁数字、「hub 未发版、studio 未升 pin 时远端会话只读」。
- [x] **Step 4: Commit** — `docs: 远端会话 hub 1.15——文档回填与两仓门禁`

---

## C 部分 · 验收

### Task 10: 双节点真机验收（`momo-acceptance`）

**装置**（隔离实例 + mock 模型 + CDP 接管，细则由 `momo-acceptance` 技能给）：
- hub：`cd /Users/stbearangel/dev/AiProject/momo-hub && npx pnpm@9.0.0 build`，`MOMO_HUB_PORT=<空闲端口> MOMO_HUB_DATA_DIR=<临时目录> node packages/hub/dist/index.js`；启动日志里有加入凭证。
- 两个隔离 studio 实例（独立 profile，构建产物直启）。**协议包临时指向本地 hub 检出**：`electron/package.json` 的 `momo-hub-protocol` 改成 `link:/Users/stbearangel/dev/AiProject/momo-hub` → `npx pnpm@9.0.0 install` → `npx pnpm@9.0.0 build`；**这两个文件的改动不提交**，验收后 `git checkout -- electron/package.json pnpm-lock.yaml && npx pnpm@9.0.0 install`，以 `git diff --quiet` 为准。
- A 为组长（建 lf 组），B 入组；两实例都接同一个本地 hub。

- [x] **Step 1: 装置起得来** — 两个实例都 hello 成功（hub 日志两条）、A 的组成员清单里有 B。
- [x] **Step 2–13: 逐项验收并留证据**（设计稿 §8 的 12 项；每项截图 / CDP 读数 / hub 与主进程日志摘录）：
  1. 委派后 A 出现远端会话，B 的执行内容按序出现；思考是占位、工具芯片有参数与结果。
  2. 任务中 A 发言 → B 的会话里出现 A 的消息并触发回合；A 上回显只有一条。
  3. 任务结束后 A 发言 → 得到回复。
  4. peer 组草稿委派、B 接管 → A 的远端会话可用（Task 7 的现场）。
  5. 长会话首次打开按页追平、时间线顺序正确；hub 日志里页大小分布。
  6. B 被看着时 B 主进程 CPU。
  7. B 离线 → A 胶囊「节点离线」与离线占位；B 回来 → 自动追平。
  8. A 停止 → B 的回合停。
  9. 对端离线时头部胶囊的节点名。
  10. B 退组 → A 的远端会话只读、提示无权限；B 重新入组 → 恢复。
  11. hub 日志里没有消息正文。
  12. 不链协议包的实例（studio 报 1.14）→ 远端会话只读、提示升级、不崩。
- [x] **Step 14: 报告** — `.omo/qa-reports/2026-12-27-remote-session-hub-1.15/report.md`：pass / fail / blocked / n-a 逐项、缺陷编号与严重度、证据路径。缺陷按 `momo-debug-rules` 先复现后修——修复另立任务（不在本任务里顺手改产品代码）。
- [x] **Step 15: 还原临时指向** — `git diff --quiet -- electron/package.json pnpm-lock.yaml` 退 0；停掉 hub 与两个实例；清理临时目录（保留验收 profile 供复验）。

---

## D 部分 · 验收缺陷修复（Task 10 查出，2026-12-27 追加）

### Task 11a: 主节点引擎——进度拍定位、打开即定位、标题兜底收紧、被拒即停、自身版本预检（D1 / D2 / D4 / D5 / D6）

**Files:**
- Modify: `electron/src/main/hub/remote-session-engine-ports.ts`（`getTaskSession` 端口）、`electron/src/main/storage/tasks/repo.ts`（按委派 id 找执行会话的查询）、`electron/src/main/hub/remote-session-engine.ts`（`onViewed`、`locate`、`precheckControl`、轮询与错误处理、自身版本预检）
- Test: `electron/tests/hub/remote-session-engine.test.ts`、`electron/tests/hub/remote-session-engine-ports.test.ts`、`electron/tests/hub/remote-session-engine-wiring*.test.ts`

**缺陷与修法（复现证据见 `.omo/qa-reports/2026-12-27-remote-session-hub-1.15/report.md` §3）：**
- **D1（P1）** 进度拍事件里的 `taskId` 是 hub 的委派 id，端口 `getTaskSession` 按本地任务 id 查 → 恒 null。修法：端口先按本地任务 id 查 `execution_session_id`，查不到再按 `tasks.delegation_id = ?` 查（新增仓库函数）；生产端口用真库锁「委派 id ≠ 本地任务 id 时 `onProgress` 仍能绑上」（此前测试两边同一个 id，测不出）。
- **D2（P1）** `onViewed(sessionId, true)` 对「未定位、未 gone」的绑定什么都不做；`send / stop` 的预检（`precheckControl`）对未定位直接抛 `notReady`——任务先跑完再打开时里程碑行已在 store 里、不再调 `getMessages`，于是永远没人定位。修法：`onViewed(true)` 对未定位绑定发起 `locate`（每会话单飞；成功后 `fireSync` + `armPollingIfHot`）；`precheckControl` 在抛 `notReady` 之前先 `await locate(sessionId)` 一次（受 3 秒 `prepare` 同款上限）。
- **D4（P2）** `locate` 的标题兜底在「已知委派 id 但对端清单里没有匹配」时仍生效，可跨任务错绑。修法：标题兜底只在 `task.delegationId === null` 且恰好一个候选时成立；已知委派 id 而无匹配 → 不绑。
- **D5（P3）** hub 对被拒的 `session.events` 每次记一条 warn、studio 不退避。修法：`session.*` 的 RPC 以 `forbidden` 失败时，该绑定停轮询（摘计时器）直到下一次 `onViewed` 切换 / hub 重连 / 节点上线事件，失败只记一次。
- **D6（P3）** 引擎在自身协议版本 < 1.15 时仍每 500ms 发被拒的 `session.events`。修法：`session.*` 发出前按自身协议版本预检（`minorOf(PROTOCOL_VERSION) < SESSION_RPC_REQUIRED_MINOR` → 不发；`send / stop` 回人话「客户端协议包版本过旧（1.14.0），需升级到 1.15 及以上」；同步轮直接跳过）。

- [x] **Step 1: 写失败的测试**（每条缺陷先有红：D1 用真库造「本地任务 id ≠ 委派 id」的夹具；D2 `onViewed(true)` 未定位绑定 → `locate` 被调且成功后有一轮同步、`send` 在未定位时先定位；D4 两条同名会话、已知委派 id 无匹配 → 不绑；D5 `forbidden` 后计时器被摘、再次 `onViewed` 恢复；D6 自身版本 1.14 时零 `hubRequest`）
- [x] **Step 2: 跑测试确认失败**
- [x] **Step 3: 实现**
- [x] **Step 4: 跑测试确认通过** — `cd electron && node scripts/test.mjs tests/hub`；仓库根 typecheck / lint；改动的测试文件 eslint
- [x] **Step 5: Commit** — `fix(hub): 远端会话引擎——进度拍按委派 id 定位、打开与发送即定位、标题兜底收紧、被拒即停、自身版本预检（验收缺陷 D1 / D2 / D4 / D5 / D6）`

### Task 11b: 本机渲染层出口不推 `direct_body`（D3，步 1 回归）

**Files:**
- Modify: `electron/src/main/storage/messages/event-projection.ts`（`projectEventsForWire` 等 renderer 出口）、`electron/src/main/im/events-pruning.ts`（历史拉取的 `eventsByMessage`）
- Test: `electron/tests/storage/messages/*event-projection*`、`electron/tests/im/*`；渲染层防御锁 `renderer/src/components/im/MessageBubble.test.tsx`

**缺陷与修法：** 子节点本机看执行会话时，任务书 / 发起方插话等 owner 行显示成**空气泡 +「处理中」**——`direct_body` 事件（只为远端通道服务）经全局事件缓冲被推给了本机渲染层，`MessageBubble` 见该消息有流就走 `AgentStreamBubble`。修法：renderer 出口（实时推送与历史 `eventsByMessage`）一律不推 `direct_body`（落库不动，`session.events` 照常读）；渲染层补一条防御锁——owner / system 行即使 stream store 里有流也不走 `AgentStreamBubble`。

- [x] **Step 1: 写失败的测试** — 主进程：`projectEventsForWire` 与历史出口都滤掉 `direct_body`、其它事件不受影响；渲染层：owner 行有流时仍渲染静态气泡
- [x] **Step 2: 跑测试确认失败**
- [x] **Step 3: 实现**
- [x] **Step 4: 跑测试确认通过** — `cd electron && node scripts/test.mjs tests/storage/messages tests/im`；`cd renderer && npx pnpm@9.0.0 vitest run src/components/im/MessageBubble.test.tsx`；typecheck / lint
- [x] **Step 5: Commit** — `fix(hub): 本机渲染层出口不推 direct_body——子节点本机看执行会话时 owner 行不再显示成空气泡（验收缺陷 D3，步 1 回归）`

### Task 12: 定点复验（`momo-acceptance`，复用首轮隔离 profile）

- [x] 复验 #1「B 先跑完再打开」：不手动触发 `getMessages`，打开即出现内容
- [x] 复验 #4「peer 组草稿」：B 接管后 A 侧自动定位、可看可说
- [x] 复验 D3：B 本机看执行会话——任务书、发起方插话是正常气泡（非空气泡「处理中」）
- [x] 复验 D5 / D6：退组后 hub 日志不再每次一条 warn；旧 pin 组合零被拒轮询、发送得到人话提示（当轮 fail——文案不成立，立 D6 残留，Task 13 / 14 闭环）
- [x] 回归冒烟：#2 / #3 / #7 / #8 各一遍
- [x] 报告 `.omo/qa-reports/2026-12-27-remote-session-hub-1.15/report-recheck.md`

### Task 13: 复验残留修复（D8 / D5 残留 / D6 残留）

> 实施期修订（2026-12-28，整分支终审 A25）：自身过旧不再一刀切禁用——外派未结束任务、hub ≥ 1.12、对端在线时仍可经 `task.steer` 发补充指令，送不到才报自身话术；见设计 §6.7 / A25。

**Files:**
- Create: `electron/src/main/storage/messages/direct-body-backfill.ts`（叶子：给指定会话〔或全部已登记会话〕的零事件 owner / system 直落行补 `direct_body`；只依赖事件仓库与 db）
- Modify: `electron/src/main/hub/delegation-ports.ts`（`registerRemoteOwner` 登记后调叶子补该会话）、`electron/src/main/hub/session-server-ports.ts`（启动回填改调叶子）、`electron/src/main/hub/remote-session-engine.ts` + `hub/index.ts`（`group.changed` 接到引擎：`onGroupChanged()`）、`electron/src/main/hub/ipc.handlers.ts` + `renderer/src/ipc/types.d.ts`（hub 状态载荷加 `clientProtoVer`）、`renderer/src/lib/remote-session.ts`、`renderer/src/lib/use-remote-session-hub.ts`、`renderer/src/stores/session.store.ts`（能力判定认得自身版本）
- Test: 对应各模块的既有测试文件旁

**缺陷与修法（复验报告 `.omo/qa-reports/2026-12-27-remote-session-hub-1.15/report-recheck.md` §二）：**
- **D8（P2）** 平行草稿接管路径：任务书行比会话登记早落库、没有 `direct_body` → 主节点副本缺任务书。修法：`registerRemoteOwner` 登记后立刻给该会话的零事件 owner / system 行补 `direct_body`（幂等；直写库不推送——D3 之后本机出口本就滤掉它）；启动回填 `backfillDirectBodyEvents` 改调同一叶子（可按会话过滤）。用例：先插 owner 行、后登记 → 补出一条 `direct_body`；已有事件的行不动；未登记会话不补。
- **D5 残留（P3）** 对端退组期间任务跑完、之后才入组 → 没有进度拍即无重挂触发，轮询不自动恢复。修法：hub 的 `group.changed` 事件接到引擎（`onGroupChanged()`）——对处于被拒退避或未定位的绑定清掉退避并 `armPollingIfHot`（不带间隔）；用例：被拒退避中收到组变更 → 计时器重挂、退避清掉。
- **D6 残留（P3）** 渲染层能力判定不含自身协议版本，把「自己过旧」说成「对端过旧」。修法：主进程 hub 状态载荷加 `clientProtoVer`（= `PROTOCOL_VERSION`，旧主进程缺字段 → 视为未知、不拦）；渲染层 `remoteSendCapable` 认得自身版本——自身 < 1.15 时输入框占位与发送失败都用「当前 Momo Studio 版本过旧，暂不支持远端会话，请升级应用」，不再走 `task.steer` 旧通道；hub / 对端过旧的话术不变。用例：自身 1.14 + hub 1.15 → 自身话术、零 IPC；自身 1.15 + 对端 1.14 → 旧话术。

- [x] **Step 1: 写失败的测试**（三条各先红）
- [x] **Step 2: 跑测试确认失败**
- [x] **Step 3: 实现**
- [x] **Step 4: 跑测试确认通过** — `cd electron && node scripts/test.mjs tests/hub tests/storage/messages`；`cd renderer && npx pnpm@9.0.0 vitest run src/lib src/stores src/components/im`；typecheck / lint / eslint；导入环仍 `38 / 8 / 3 / 2`
- [x] **Step 5: Commit** — `fix(hub): 复验残留——登记所有者后补直落行事件、组变更接到引擎、渲染层能力判定认得自身协议版本（D8 / D5 / D6 残留）`（按单类型拆提交）

### Task 14: 三点定点复验（`momo-acceptance`，复用隔离 profile）

- [x] D8：平行草稿接管后 A 的副本里有任务书行
- [x] D5 残留：B 退组期间任务跑完再入组 → A 的轮询在组变更后自动恢复（不切走再切回）
- [x] D6 残留：协议包换回后 A 的输入框显示「当前 Momo Studio 版本过旧…」、任务进行中也不再经 `task.steer` 放行、零 `session.*` 请求（验的是 A24 的禁用形态；A25 之后改回 steer 降级，见 Task 13 标题下的修订）
- [x] 报告追加到 `report-recheck.md`（新起一节「Task 14 三点复验」）

## 执行期裁量的留痕

执行中做的每条 Ruling 都记在 `.superpowers/sdd/2026-12-27-remote-session-hub-1.15/progress.md`，要点已抄进设计稿附录 A（A12–A18）与各节。这里只记与计划原文的出入：

- **协议常量多了两个**（预检裁定）：hub 的两个转发超时 `SESSION_EVENTS_FORWARD_TIMEOUT_MS` / `SESSION_CONTROL_FORWARD_TIMEOUT_MS` 进了协议包与 studio 镜像，Task 8 的两个请求超时常量按「协议常量 + 余量」推导；余量在 Task 9a 由 5 秒抬到 60 秒（events 90 秒、send·stop 75 秒——计划原文写的 35 / 20 秒已作废）。
- **Task 2**：`server.ts` 的构造选项接口实名 `CreateHubServerOpts`（计划写成 `HubServerOptions`）；授权 SQL 的占位符用匿名 `?`；`clientMessageId` 补长度上界 128（随 Task 3 落地）。
- **Task 3 并入八条前置小项**（Task 1 的三条、Task 2 的四条、上界）；**Task 5 并入一条**（`SESSION_EVENTS_PAGE_BYTES_MAX` 注释口径）；**Task 6 并入三条**（Task 5 的注释）；**Task 8 并入四条**（Task 6 的 `onRequesterMismatch` 端口与两处测试打磨、Task 7 的 `isRemoteOwnedSession` 断言）。
- **Task 5**：超出 Files 清单的改动——设计 §6.1 第 1 条的 warn 经可选端口 `onEventCapped` 落地（动到 `session-server-ports.ts` 一行）；第 3 层用二分而非逐条丢（结果等价，371ms → 9ms）。
- **Task 6**：回环夹具的 owner 行原本填错（注释写「主节点 id」而值是子节点 id），修正为 `MASTER_NODE_ID`；owner 投影读不到而登记判据为真时 fail-closed。
- **Task 9 拆成 9a（实现者：两仓代码收口 + 两仓全量门禁）与 9b（控制者：文档）**；9a 未按字面做 S5（生产透传恒转发三个实参，钉实参个数无行为意义）。
- **并入 main**：`main@5dc33686`（另一会话的「测试边界锁」小批）在 Task 9a 之后并入 studio 分支（合并提交 `49577290`，零重叠），全量门禁在并入后的树上重取。

- **D 部分（验收缺陷修复，2026-12-27 / 28）**：Task 11a 并入 Task 1–3 的 minor；Task 11b 并入 Task 11a 的六条小项，评审后又加跟进小项 F1–F6（被拒重挂 10 秒间隔、独立日志桶、JSDoc、导出 `endedAt`、`read_task_progress`）；Task 11b 修复轮 1 的 Important 1 订正了 D8 之外的一处事实陈述（事件缓冲落盘时才算 seq，不会撞 UNIQUE）；Task 13 的修复轮 1 改注释与用例标题、叶子纪律锁补裸副作用导入、渲染层自身过旧判定挪到等组清单之前（M4 缩进是评审看错位置，未改）。四轮验收共查出 11 条缺陷（前三轮 10 条——首轮 D1–D7、Task 12 新查 D8 与 D5 / D6 两条残留；Task 15 加测子点 1 条 P2〔D9〕记已知限制）：D1 / D2 / D3 / D5〔退避〕/ D6〔预检〕/ D8 与两条残留修复并经定点复验；D4 只有旁证；D7 记已知限制；D5 的另一半（被拒后界面无提示）记设计 §9。

- **终审与修复波（2026-12-28）**：先把 `main@4dedc0e4` 并入分支（`c4a3ea00`——`im/events-pruning` 两处冲突按两边保留解决，并把 D3 的规则补到 main 第五批新增的 `buildWireEventsAndSnapshots` 两个出口，A26），在合并结果上按领域切五路终审——hub / A1 主节点引擎 / A2 子节点侧 / B 渲染层与出口四路都是「可以合并」（0 Critical / 3 Important / 36 Minor——四路代码终审合计 0 / 2 / 36，另 1 条 Important 是并入 main 时发现的 A26）；文档切面（C）在修复波与最终门禁之后。修复波一个实现者一次做完（`fix-wave-brief.md`：S1–S19 + H1–H3，H3 核对后不改）——studio `c4a3ea00..8dfde417`、hub `a44a3ed..0352f23`（其后只有 CHANGELOG 订正 `cffcf06`）；范围内复审：全部已修、无新的 Critical / Important 问题（S1–S19、H1–H2 逐条到位，H3 无需改动；残留一条过期注释与一条版式 nit 由控制者订正 `976b0ca8`，只动注释）；残留由控制者订正 `976b0ca8`。
- **Task 15（定点验收，`momo-acceptance`）**：S1 是界面行为修复，按 `momo-ui-preview-rules` 不走前置预览、修后补真实 App 的截图证据——pin 窗口的三种形态（可 steer → 可写 + 提示；不可 steer → 禁用；对端离线 → 禁用）+ 1.15 直发冒烟 + 两项回归冒烟：pass 7 / fail 1 / blocked 0 / n-a 0——任务书的五个点位全过：15.1 pin 窗口里外派未结束任务的远端会话输入框可写、占位逐字 = `REMOTE_SESSION_OWN_TOO_OLD_STEER_HINT`（`composer-remote-ownoldsteer`）、无停止按钮，发送经 `task.steer` 送达、A 零 `session.*`（明暗各一张截图）；15.2 非外派 / 任务已终态的会话禁用并占位自身话术；15.3 可 steer 但对端离线 → 禁用；15.4 1.15 直发冒烟（占位恢复正常、发言得到回复）；15.5 两条回归冒烟（「B 先跑完再打开」「退组期间任务跑完再入组自动恢复」）。加测子点查出 **D9（P2）**：发起方验收之后远端会话的输入框仍是「可 steer」形态（会话摘要不随任务终态重拉——10 秒后、切走再切回都不变），发言被 hub 以 conflict 拒绝「任务当前状态为 done，不可补充指令」——现行 main 在 hub 过旧时的 steer 降级同形（A24 的一刀切禁用只是盖住了它）、升到 1.15 后不可见；记 §9 已知限制与另立项候选。证据 `evidence-recheck-15/`（239 个文件、22 张截图）。
- **计划执行口径补记（2026-12-28，文档切面终审）**：Task 9 Step 3 / 4 的复选框在 AGENTS.md 与 CHANGELOG 回填之前就勾上了（`10c93692` 只含设计稿与计划、提交说明也与 Step 4 写的不同；Step 3 写的「alpha.107 小节补一段」实际是新起一节）——两份文档的回填在整分支终审修复波之后随最终门禁数字一起提交。Task 10 装置一节写的 `link:` + `pnpm install` 方案在执行期改为换 `node_modules` 里协议包的编译产物（A18），四轮验收都按后者。
- **打包与合入（2026-12-29）**：按版本号纪律把三处 `package.json` 升到 `2.1.0-alpha.109`、CHANGELOG 节标题加「alpha.109 打包」；合并门禁在打包树上取数（与最终门禁逐项相同）；快进合入 main 并推送——负责人「合并到 main，并推送」。hub 仓分支同日快进合入 hub main 并推送（负责人「hub 和 studio 都合并到 main，然后推送」）；版本号 / tag / 发版与 studio 的 pin 升级待负责人。
