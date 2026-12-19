# 用户插话回应义务 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让回合进行中的用户插话在下一个工具边界后必得一次看得见的回应，并让插话（含没被读到的）留在后续回合的模型上下文里。

**Architecture:** 子进程 chat loop 加「回应轮」——读到带 `respond` 标记的插话后，下一轮请求不带工具，回应完恢复工具；回合末仍有这类插话则不收工。`respond` 由主进程三个用户输入调用点显式声明，随 IPC 下发、随 drain 的 `steer` chunk 回传并落库（补掉转发白名单的漏项）。会话重建的窗内用户行去重从「只认时间窗」改为「族内确有渲染过它的 steer 事件才跳过」——相等，或合批体按段还原后相等（2026-12-19 终审修复波由「包含」收紧，见文末与设计稿附录 C；Task 6 里的代码片段是收紧前的形态）。

**Tech Stack:** TypeScript strict、Node 24、Electron 主进程 + fork 出的运行时子进程、SQLite（better-sqlite3，Electron ABI）、vitest（electron 套件经 `scripts/test.mjs`）。

**Spec:** `docs/specs/2026-12-16-user-interjection-response-design.md`（执行者先读它；规则编号 R1–R8 与不变量 INV-R1–R8 以它为准）

## Global Constraints

- Node 24（`nvm use 24`）；命令统一 `npx pnpm@9.0.0 …`。
- TypeScript strict：禁 `any`、`@ts-ignore`、`as any`。
- 注释、文档、commit 说明用中文；Conventional Commits 单类型；**版本号不动**（fix 口径）。
- electron 的测试一律 `cd electron && node scripts/test.mjs <文件>`；全量门禁两个 workspace **依次**各跑一遍（`cd electron && node scripts/test.mjs`、`cd renderer && npx pnpm@9.0.0 vitest run`），命令后面不带位置参数。
- 新工作区先 `npx pnpm@9.0.0 install`、`cd electron && npx electron-rebuild -f -o better-sqlite3,keytar`（canvas 失败无害）、`cd electron && npx pnpm@9.0.0 build`——Task 8 的 fork 级用例读 `electron/dist`；之后主进程代码有提交、跑 fork 级用例前都要重建 dist。
- 不动 renderer（2026-12-19 补注：终审修复波订正了 renderer 两处注释，无代码与界面改动）；不动 `lifecycle-runs.ts` 写路径；不动 8 秒合批窗口与人工答复的排队 / 叫起。
- 测试夹具遵守 `momo-test-rules`：mock 仿真真实运行时语义；DB 一律 `AP_USER_DATA_DIR` 临时目录 + `runMigrations()`（2026-12-19 补注：`runtime-entry-*` 一族的夹具按既有惯例不建库，属已知例外）；不碰钥匙串。
- `respond` 只在为 `true` 时携带——不带时 IPC 载荷、chunk、事件 payload 逐字节不变。
- `runChatLoop` 的第 8 参（`streamSessionIdOverride`）与 `ctx.streamSessionId` 在测试里必须相等（生产由 AgentRunner 两边同传）。

## Review Focus

1. 回应轮进行中又来一条带 `respond` 的插话 → 清标记后下一轮再回应一次，不丢 → Task 2 测试 6。
2. 回应轮遇到流中断自动重试 → 重试成功的那个请求仍不带工具 → Task 2 测试 7。
3. 工具预算已耗尽（请求本就无工具）时插话到达 → 仍先回应，再按预算收尾 → Task 2 测试 8。
4. 收尾模式（`wrapUpMode`）下插话到达 → 清收尾、先回应、再恢复工具 → Task 2 测试 13。
5. 回合尚无任何正文时插话到达（续跑首轮的典型形态）→ 仍强制换行，回应落新段 → Task 2 测试 2 + Task 3 测试 4。
6. 回合正要结束、既有待办收尾校验又该触发时插话到达 → 先回应（无工具），再带工具对账 → Task 2 测试 14。

---

### Task 1: 协议字段 `respond`（端到端透传，不带行为）

**Files:**
- Modify: `electron/src/main/agent/agent-runner.ts`（`SteerOptions`、`steer()`）
- Modify: `electron/src/main/agent/stream-chunk.ts`（`steer` chunk 类型）
- Modify: `electron/src/main/agent/runtime-entry.ts`（`pendingSteers` 元素类型、`abortListener` 入队、`resumeTurn.steers` 重放入队、drain 的 `steer` chunk）
- Modify: `electron/src/main/agent/runtime-config.ts`（`SteerReplayItem`）
- Modify: `electron/src/main/agent/stream-relay.ts`（`steer` 分支的 payload）
- Modify: `electron/src/main/agent/turn-reconstructor.ts`（`rebuildStreamMessages` 里 `steers.push` 的透传）
- Test: `electron/tests/agent/agent-runner.test.ts`、`electron/tests/agent/runtime-turn-context.test.ts`、`electron/tests/agent/turn-reconstructor.test.ts`

**Interfaces:**
- Produces: `SteerOptions.respond?: true`；`AgentRunner.steer(streamSessionId, body, context?, injectKind?, cycleEnded?, opts?)` 在 `opts.respond === true` 时下发 `respond: true`。
- Produces: 子进程 `pendingSteers` 元素 `{ orig, context?, receipt?, forceRoll?, respond?: true }`；drain 的 `steer` chunk 与落库事件 payload `{ body, context?, receipt?, respond? }`。
- Produces: `SteerReplayItem = { body, context?, receipt?, respond?: true }`。

- [ ] **Step 1: 写失败的形状锁**——`agent-runner.test.ts` 的 I-8 用例末尾追加：

```ts
child.send.mockClear();
expect(runner.steer('ss-i8', '现在起了哪些服务？', undefined, undefined, undefined, { respond: true })).toBe(true);
expect(child.send.mock.calls[0]![0]).toEqual({
  type: 'steer', streamSessionId: 'ss-i8', body: '现在起了哪些服务？', respond: true,
});
```

- [ ] **Step 2: 跑 `node scripts/test.mjs tests/agent/agent-runner.test.ts` → 红**（`respond` 不在载荷里）
- [ ] **Step 3: 实现**——上述六个文件只加字段与透传，不加任何行为（没有回应轮）。子进程入队处 `...(m.respond === true ? { respond: true } : {})`，drain 的 chunk 与 `stream-relay` 的 payload 同款条件展开。
- [ ] **Step 4: 加两条透传锁并跑绿**
  - `runtime-turn-context.test.ts`「steer drain 线协议」describe 内新增：emit `{ type: 'steer', streamSessionId, body: '现在起了哪些服务？', respond: true }` → `steer` chunk `toMatchObject({ type: 'steer', body: '现在起了哪些服务？', respond: true })`；既有 483 行「无 context → chunk 无多余字段」保持绿。
  - `turn-reconstructor.test.ts` 新增：流末 `steer` 事件 `payload: { body: '先回答我', respond: true }`（其后无输出事件）→ `rebuildTurn()` 的 `steers[0]` `toEqual({ body: '先回答我', respond: true })`。
- [ ] **Step 5: Commit** `fix(agent): steer 协议加 respond 标记并沿线透传`

---

### Task 2: 回应轮（R2、R3）

**Files:**
- Modify: `electron/src/main/agent/runtime-entry.ts`（`runChatLoop`）
- Modify: `electron/src/main/agent/prompt-hints.ts`
- Create: `electron/tests/agent/runtime-steer-respond.test.ts`
- Test: `electron/tests/agent/compact-wrapup.test.ts`、`electron/tests/agent/runtime-entry-todo-reconcile.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `pendingSteers[].respond`。
- Produces: `buildSteerRespondHint(): string`（`prompt-hints.ts`），返回 spec「回应轮指令」一节的文案，逐字。
- Produces（`runChatLoop` 内部）：回合级 `let respondOwed = false`，声明位置紧邻 `wrapUpMode`。

**行为规格：**
- drain 段：队列里有 `respond` 项 → 先发 `message_roll`（不看 `hasNewTextSinceLastRoll`），并置 `respondOwed = true`。
- `refreshSystem()`：`respondOwed` 时在 mandate 段之后追加 `buildSteerRespondHint()`。
- 请求组装：`tools` 在 `respondOwed` 时为 `undefined`（与 `wrapUpMode`、预算耗尽同一出口）。
- 回应轮返回：在既有 `if (finishReason === 'stop' || toolCalls.length === 0)` **之前**加 `if (respondOwed) { …; continue; }`——`accumulatedText.trim() !== ''` 时 `messages.push({ role: 'assistant', content: accumulatedText })`；`accumulatedText = ''`；`respondOwed = false`；`continue`。本轮返回的 tool_calls 不执行。

**测试夹具**：照 `runtime-entry-steer.test.ts`（`vi.mock` llm-provider + `stub-executor-probe`、`emitChildIpcMessage`、`process.send` 收进 `sentChunks`、`stubProvider`、`makeConfig` / `makeContext`）。假 `chatStream` 每次调用把 `(messages, tools)` 记进 `captured`。

- [ ] **Step 1: 写失败的用例**（12 条在 `runtime-steer-respond.test.ts`，另两条放进各自的夹具文件）
  1. 主路：R1 `text '先查一下'` + `compact` 工具调用，generator 结束前 emit `{ type: 'steer', streamSessionId, body: '现在起了哪些服务？', respond: true }`；R2 回 `text '现在跑着 gateway 8000 和 FC 8011'` + stop；R3 回 `text '继续排查'` + stop。断言：`captured[1].tools === undefined`、`captured[1].messages[0].content` 含 `'【用户插话】'` 与 `'不确定的地方直说'`；`captured[2].tools` 是数组；`captured[2].messages` 含 `{ role: 'assistant', content: '现在跑着 gateway 8000 和 FC 8011' }` 与正文以 `'[用户中途补充] 现在起了哪些服务？'` 结尾的 user 消息；`end` chunk 恰 1 个且 `finishReason === 'stop'`。
  2. 强制换行：R1 **只有** `compact`（无 text）→ `sentChunks` 里有 1 个 `message_roll`，且排在 R2 的 text chunk 之前。
  3. R2 多回一个 `tool_use`（`compact`）→ 没有 `tool_result` chunk；`captured[2].tools` 是数组。
  4. R2 只有 `done stop`（空回应）→ LLM 共调用 3 次、`end` 恰 1 个。
  5. 同一等待期 emit 两条 `respond` → `captured` 共 3 次、只有第 2 次无 tools；R2 的 messages 里两条 `[用户中途补充]`。
  6. 回应轮进行中再来一条：R2 的 generator 结束前再 emit 一条 `respond` → `captured[2].tools === undefined`、`captured[3].tools` 是数组。
  7. 流中断重试：`__setStreamRetryDelaysForTest([0, 0, 0])`（用后还原 `[2000, 8000, 30000]`），R2 第一次抛 `new Error('terminated')`、第二次回 text + stop → 重试那次请求 `tools === undefined`。
  8. 预算耗尽：`makeConfig({ maxToolCalls: 1 })`，R1 `compact` + emit → R2 无 tools、messages 含 `[用户中途补充]`；R3 回 text + stop → `end` 的 `finishReason === 'budget_exhausted'`。
  9. 文案：`buildSteerRespondHint()` 与 spec 文案逐字相等。
  10. 不带 `respond` 的裸 steer（照 1 的脚本）→ 三次 `tools` 都是数组。
  11. 不带 `respond` 的裁决注入（`injectKind: 'adjudication'`）→ 下一次 `tools` 是数组（INV-R5）。
  12. 不带 `respond` 的周期超时聚合（`cycleEnded: 'timeout'`）→ 下一次 `tools` 是数组（INV-R5）。
  13.（在 `compact-wrapup.test.ts`，`(c)` 之后）收尾模式 + `respond`：照 `(c)` 的 `script` 夹具，emit 的 steer 加 `respond: true`，脚本改三轮 → `captured[1].tools === undefined`、`captured[2].tools` 是数组。
  14.（在 `runtime-entry-todo-reconcile.test.ts`，用它的 `__setTodosForTest` 夹具）先回应再对账：预置一条 user 来源的 `in_progress` 待办；R1 `compact` + emit `respond`；R2 回 text + stop；R3 回 text + stop → R2 的 messages 不含 `'[系统] 待办收尾校验'` 且 `tools === undefined`；R3 的 messages 含它且 `tools` 是数组。
- [ ] **Step 2: 跑 `node scripts/test.mjs tests/agent/runtime-steer-respond.test.ts` → 红**（第 9 条因函数不存在而红；第 13、14 条在各自文件里同样红）
- [ ] **Step 3: 实现「行为规格」四条**
- [ ] **Step 4: 跑绿**，再跑 `tests/agent/runtime-entry-steer.test.ts`、`runtime-turn-context.test.ts`、`compact-wrapup.test.ts`、`runtime-entry-todo-wrapup.test.ts`、`runtime-entry-todo-reconcile.test.ts`、`runtime-entry-turn-reconcile.test.ts`——既有用例全绿。
- [ ] **Step 5: Commit** `fix(agent): 用户插话回应轮——读到插话后下一轮不带工具`

---

### Task 3: 回合末不收工（R4）

**Files:**
- Modify: `electron/src/main/agent/runtime-entry.ts`（`runChatLoop` 的回合结束判定块）
- Test: `electron/tests/agent/runtime-steer-respond.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `respondOwed` 与回应轮分支。
- Produces: 回合结束判定块里既有「未读回执不收工」分支的判定改为 `pendingSteers.some((s) => s.receipt !== undefined || s.respond === true)`；分支体不变（静默回合不 push 空 assistant、`hasNewTextSinceLastRoll = true`、`continue`）。

- [ ] **Step 1: 写失败的用例**（同一文件，新 describe）
  1. 回合末仍有 `respond` 项：R1 `text '排查完成'` + stop，generator 结束前 emit `respond` → R2（回应轮）text + stop，R3 text + stop；`captured[1].tools === undefined`，其 messages 含 `{ role: 'assistant', content: '排查完成' }` 与 `[用户中途补充]`；`end` 恰 1 个。
  2. 静默回合：`turnKind: 'wake'`（`runChatLoop` 第 12 参〔末位〕，前面用 `undefined` 占位；计划初稿误写「第 14 参」，见文末「执行期修订」1），R1 只有 stop（无正文）+ emit → `captured[1].messages` 里没有空正文的 assistant 消息，`captured[1].tools === undefined`。
  3. 不带 `respond` 的裸 steer 在回合末（R1 text + stop，结束前 emit 裸 steer）→ LLM 只调用 1 次、`end` 恰 1 个（09-08 §5.4 的旧行为，对裸 steer 保持）。
  4. 续跑首轮重放：`resumeTurn.steers = [{ body: '先回答我', respond: true }]`，假 LLM 第一次回 text + stop、第二次回 text + stop → `captured[0].tools === undefined`，`captured[0].messages` 含 `[用户中途补充] 先回答我`，`sentChunks` 的第一个业务 chunk 是 `message_roll`；`runtime-resume.test.ts` 461 / 496（不带 `respond` 的重放）保持绿。
- [ ] **Step 2: 跑 → 红**（第 1、2、4 条）
- [ ] **Step 3: 改判定**
- [ ] **Step 4: 跑绿**，再跑 `tests/agent/runtime-resume.test.ts`、`cycle-inject.test.ts`、`adjudication-roundtrip`（`tests/integration/`）、`cycle-lifecycle.test.ts`——裁决注入与周期超时聚合的用例全绿（它们不带 `respond`，回合末不触发）。
- [ ] **Step 5: Commit** `fix(agent): 回合末仍有未回应的用户插话不收工`

---

### Task 4: 落库链（R5）

**Files:**
- Modify: `electron/src/main/agent/runtime-spawner.ts`（`messageHandler` 里转发 `wrappedOnChunk` 的类型白名单）
- Modify: `electron/src/main/agent/stream-relay.ts`（`steer` 分支）
- Create: `electron/tests/agent/fixtures/emit-steer-chunk.runtime.js`
- Create: `electron/tests/agent/runtime-spawner-steer-forward.test.ts`
- Test: `electron/tests/agent/stream-relay.test.ts`

**Interfaces:**
- Produces：`runtime-spawner` 的白名单含 `'steer'`。
- Produces：`stream-relay` 的 `steer` 分支只在 `chunk.respond === true || chunk.receipt !== undefined` 时 `append` 事件，否则直接 `return`（payload 写法沿用 Task 1）。

- [ ] **Step 1: 写失败的转发锁**——夹具 `emit-steer-chunk.runtime.js`（纯 CJS，零依赖）：

```js
// 测试夹具：模拟 runtime 子进程——握手后发一条 steer chunk，然后保活等父进程结束它
process.send?.({ type: 'runtime-ready' });
process.send?.({ type: 'steer', streamSessionId: 'ss-fwd-1', body: '现在起了哪些服务？', respond: true });
setInterval(() => {}, 60_000);
```

  `runtime-spawner-steer-forward.test.ts`：照 `runtime-history-toolcalls.test.ts` 的 `spawnForAgent` 入参形态，`__setRuntimeEntryPathForTest(<夹具绝对路径>)`，`onChunk` 收进数组；断言 5 秒内收到 `{ type: 'steer', streamSessionId: 'ss-fwd-1', respond: true }`；结束 `runtime.child.kill()` 并 `__setRuntimeEntryPathForTest(null)`。
- [ ] **Step 2: 跑 → 红**（白名单没放行，onChunk 收不到）
- [ ] **Step 3: 白名单加 `'steer'` → 绿**
- [ ] **Step 4: 写落库选择性的三条并实现**（`stream-relay.test.ts`，建流方式照该文件 `ss-egress-1` 用例）：带 `respond` 的 steer → `message_events` 多一行 `event_type='steer'` 且 `payload.respond === true`；不带 `respond` 的裸 steer → 不新增行；带 `receipt` 的 steer → 新增行且 `payload.receipt` 在。先红（第二条：现状裸 steer 也会落）后绿。
- [ ] **Step 5: 跑 `tests/agent/turn-reconstructor.test.ts`、`session-context-reconstructor.test.ts`、`tests/task/resume*.test.ts`——绿**（`session-context-reconstructor.test.ts` 与 `tests/task/resume*.test.ts` 手插事件、不经这条链；`turn-reconstructor.test.ts` 手插与真实链混用——场景 10–15 与 17 里经真实落库链发 steer chunk 的 7 条既有用例须加 `respond: true`，落库闸落地后裸 steer 不再落库。计划初稿写「它们手插事件，不经这条链」有误，见文末「执行期修订」2）
- [ ] **Step 6: Commit** `fix(agent): steer 事件落库——补转发白名单并只落用户插话与回执`

---

### Task 5: 主进程调用点接线与日志（R1、R6）

**Files:**
- Modify: `electron/src/main/agent/router-service.ts`（`dispatchClaimingLane` a 步、`fireCycleUserInject`）
- Modify: `electron/src/main/task/ipc.handlers.ts`（`steerTaskRouted` 本机分支）
- Test: `electron/tests/agent/router-steer.test.ts`、`router-context.test.ts`、`cycle-inject.test.ts`、`electron/tests/task/steer-ipc.test.ts`（计划点名的四个；实施期行为锁迁移实际涉及 8 个文件，另加「否」锁 3 个文件——见文末「执行期修订」5）

**Interfaces:**
- Consumes: Task 1 的 `SteerOptions.respond`。
- Produces（三处调用的形状）：
  - `dispatchClaimingLane` a 步：`input.turnKind !== 'wake'` 时 `runner.steer(streamSessionId, body, expandedContext, undefined, undefined, { respond: true })`，否则维持三参调用；注入成功后 `logger.info('用户消息已注入当前回合', { sessionId: input.sessionId, streamSessionId: mineEntry.streamSessionId })`。
  - `fireCycleUserInject`：`laneRunner.steer(streamSessionId, mergedInjectBody(entries), mergedContext, 'user_note', undefined, { respond: true })`。
  - `steerTaskRouted` 本机分支：`runner.steer(lane.streamSessionId, message, undefined, undefined, undefined, { respond: true }) === true`。

- [ ] **Step 1: 迁移形状锁并加新锁**（先红）
  - `router-steer.test.ts`：既有的 `toHaveBeenCalledWith('s-a', '补充：用 pnpm', undefined)` 改为六参；新增「叫起回合（`turnKind: 'wake'`）撞上在跑回合 → steer 仍是三参、无 `respond`」；新增「注入成功记一条 info（spy `logger.info`，文案 `用户消息已注入当前回合`）」。
  - `router-context.test.ts`：`steer` 的 `toHaveBeenCalledWith` 断言补第 6 参（a 步用例带 `{ respond: true }`，合批注入用例带 `'user_note', undefined, { respond: true }`）。
  - `cycle-inject.test.ts` 主进程侧 C2-②：对 `leader.steer.mock.calls[0]` 追加断言第 6 参 `toEqual({ respond: true })`。
  - `steer-ipc.test.ts`：新增本机分支成功路径——`agentRunners.set(<scope key>, { steer: vi.fn().mockReturnValue(true) })` + `registerLane`，任务 `routing` 为本机 → `steerTaskRouted` 返回 `{ ok: true }`，`steer` 的第 6 参 `toEqual({ respond: true })`。
- [ ] **Step 2: 跑这四个文件 → 红**
- [ ] **Step 3: 实现三处调用与日志**
- [ ] **Step 4: 跑绿**，再跑 `tests/agent/receipt-delivery-flow.test.ts`、`dispatch-provider-gate.test.ts`、`router-human-answer.test.ts`、`tests/task/task-scope.test.ts`——回执 / 系统提示的 steer 形状不变，全绿。
- [ ] **Step 5: Commit** `fix(agent): 三个用户输入调用点带回应义务并补注入日志`

---

### Task 6: 去重证据式（R8）

**Files:**
- Modify: `electron/src/main/agent/turn-reconstructor.ts`（`StreamRebuildResult`、`rebuildStreamMessages`、`SessionUnit` 的 family 单位、`rebuildSessionContext` 的 ② 步）
- Test: `electron/tests/agent/session-context-reconstructor.test.ts`

**Interfaces:**
- Produces: `StreamRebuildResult.steerBodies: string[]`——族内每条 `steer` 事件的正文字符串（`payload.body` 为字符串的都算，drained 与未 drain 都算）。
- Produces: family 单位多带 `steerBodies`（取自 `rebuilt.steerBodies`）。
- Produces（② 步对 `sender === 'owner'` 行的新判定，排在回执行去重之后、交接行豁免之前）：

```ts
const hosts = families.filter((f) => u.row.createdAt >= f.startTs && u.row.createdAt <= f.endTs);
if (hosts.length === 0) return true;
const body = u.row.body;
const rendered = hosts.some((f) => f.steerBodies.some((s) => (body === '' ? s === '' : s.includes(body))));
return !rendered;
```

  非 `owner` 的行（system 等）维持既有「窗内即跳过 + 交接行豁免」。

- [ ] **Step 1: 写失败的用例**（该文件既有 `ownerRow` / `startStream` / `toolCall` / `endStream` / `bumpStreamEventTs` / `insertEvent` 夹具）
  1. 窗内 owner 行 + 族内无 steer 事件 → `ctx.messages` 含这条 user 正文（现状被跳过——主锁）。
  2. 既有 T3a（同文事件 → 跳过）保持绿。
  3. 窗内 owner 行 + 族内事件正文 `'[用户补充 1/2] 先查资料\n\n[用户补充 2/2] ' + 该行正文` → 跳过，且 `[用户中途补充]` 消息恰 1 条。
  4. 空正文：owner 行 `body: ''` + 族内空正文事件 → 跳过；族内只有非空事件 → 渲染。
  5. 两个流族：行只落在甲族窗口内，事件在乙族 → 渲染。
  6. 既有 AL-R23 两条保持绿。
  7. 既有 C1（`excludeFamilySsi`，437 行）：若其夹具靠「窗内无事件也跳过」才绿 → 给夹具补一条同文 steer 事件，断言不变。
- [ ] **Step 2: 跑 → 红**（第 1、3、4、5 条）
- [ ] **Step 3: 实现**
- [ ] **Step 4: 跑绿**，再跑 `tests/agent/turn-reconstructor.test.ts`、`llm-history-repair.test.ts`、`b1-collision-replay.test.ts`、`tests/integration/autonomous-leader-roundtrip.test.ts`、`cycle-closing-roundtrip.test.ts`、`cycle-sync-roundtrip.test.ts`——全绿。
- [ ] **Step 5: Commit** `fix(agent): 会话重建窗内用户行去重改证据式`

---

### Task 7: 远端面板去重（R7）

**Files:**
- Modify: `electron/src/main/hub/view-frames.ts`（`aggregate`）
- Test: `electron/tests/hub/view-frames.test.ts`

**Interfaces:**
- Produces（`aggregate` 内）：`default` 分支里 `r.sender === 'system'` 且 `p.body` 为字符串的行，把 `clamp(p.body)` 记进一个 `Set<string>`（里程碑正文）；把 `steers` 并入 `frames` 的那一步，丢弃正文已在该集合里的 steer 帧。

- [ ] **Step 1: 写失败的用例**（照该文件 `row()` 夹具）：rows = 系统行 `{ sender: 'system', eventType: 'message', payload: { body: '【发起方指令】先补测试' } }`（body 承载事件；计划初稿误写 `'final'`，见文末「执行期修订」3） + steer 行 `{ eventType: 'steer', payload: { body: '【发起方指令】先补测试' } }` → `aggregateFrames` 里 `kind === 'steer'` 的帧 0 个、里程碑文本帧 1 个；对照组 steer 正文为 `'另一条指令'` → 两帧都在。既有「steer 帧」两条保持绿。
- [ ] **Step 2: 跑 `node scripts/test.mjs tests/hub/view-frames.test.ts` → 红**
- [ ] **Step 3: 实现 → 绿**
- [ ] **Step 4: 跑 `tests/hub/` 里引用 `view-frames` 的用例（`grep -l view-frames tests/hub/*.ts`）——绿**
- [ ] **Step 5: Commit** `fix(hub): 远端面板对里程碑同文的 steer 帧去重`

---

### Task 8: fork 级端到端锁（INV-R6）

**前提**：重建 `electron/dist`（见 Global Constraints）。

**Files:**
- Create: `electron/tests/agent/runtime-steer-respond-fork.test.ts`

**Interfaces:**
- Consumes: Task 2–4 的全部行为；`spawnForAgent`、`__setRuntimeEntryPathForTest`（`runtime-spawner.ts`）。

- [ ] **Step 1: 写用例**（照 `runtime-history-toolcalls.test.ts`：`describe.skipIf(!hasDist)`、临时 `AP_USER_DATA_DIR` + `runMigrations()`、本地 OpenAI 兼容 SSE 服务端。**`onChunk` 必须同时调 `handleStreamChunk`**——生产接线就是它（`runtime-registry.ts` 的 `onChunk: (chunk) => handleStreamChunk(chunk)`），只收集不落库测不到落库链。服务端在收到第 1 个请求时经回调通知测试，测试此刻 `runtime.child.send({ type: 'steer', streamSessionId: 'ss-respond-fork', body: '现在起了哪些服务？', respond: true })`——子进程监听器在首个请求前已注册，这样不靠时序。）服务端脚本：R1 回 `text` + `task_complete` 工具调用；其后每个请求都回 `text '收到，现在跑着 gateway 8000'` + stop。等到 `end` chunk 后断言：
  - 捕获的请求里存在一个**不带 `tools` 键**的请求，其 system 消息含 `'【用户插话】'`、messages 含 `'[用户中途补充] 现在起了哪些服务？'`；它之后有带 `tools` 数组的请求。（落地为位置无关断言：不断言「回应轮是第几个请求」，见文末「执行期修订」4）
  - 落盘后（轮询至多 2 秒）`message_events` 里 `event_type='steer'` 恰 1 行，`json_extract(payload_json,'$.respond') = 1`。
- [ ] **Step 2: 跑 `node scripts/test.mjs tests/agent/runtime-steer-respond-fork.test.ts` → 绿**（此时 Task 2–4 已实现；若红按 layered 断言定位：请求形状 → chunk → 落库）
- [ ] **Step 3: 把 `runtime-spawner.ts` 白名单里的 `'steer'` 临时去掉 → 红**（证明锁有牙），还原 → 绿。
- [ ] **Step 4: Commit** `test(agent): 插话回应轮与 steer 事件落库的 fork 级端到端锁`

---

### Task 9: 文档同步、全量门禁与一次性核对

**Files:**
- Modify: `docs/specs/2026-09-08-session-lane-steer-design.md` §5.4、`docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md` §6.8（INV-6 两行处）、`docs/specs/2026-09-10-task-resume-design.md`（steer 事件落库一节）、`docs/specs/2026-09-14-session-continuity-design.md` §4.2 与 §4.5 第 3 条、`docs/specs/2026-11-17-remote-session-view-redesign-design.md`
- Modify: `docs/specs/2026-12-16-user-interjection-response-design.md`（状态行）
- Modify: `AGENTS.md`、`CHANGELOG.md`
- Create: `.omo/feature-matrices/2026-12-16-user-interjection-response.md`

- [ ] **Step 1: 五份旧 spec 就地加注**——每处一句话：「2026-12-16 起被 `docs/specs/2026-12-16-user-interjection-response-design.md` 的 Rn 取代 / 修订」，写明被取代的是哪条裁定。设计稿状态行改「已实施（分支 `fix/user-interjection-response`，YYYY-MM-DD 合入）」。
- [ ] **Step 2: `AGENTS.md`**——「项目概述」列表加一条（照相邻条目的体例：取舍一句话 + 依据 + 要点 + 反目标 + 门禁数据）；「架构关键点」加一条「用户插话回应义务」；「关键文档」加 spec 与本计划两行；「测试命令多带了位置参数」一行末尾追加本次取数。
- [ ] **Step 3: 消费面矩阵** `.omo/feature-matrices/2026-12-16-user-interjection-response.md`——W1 调用点矩阵（设计稿「调用点矩阵」逐行 + 每行的锁名）、W2 新建×存量（无新建面；存量 = 八类输入 × 三种会话类型）、W3 错误路径（空回应 / 回应轮返回工具 / 预算耗尽 / 流中断重试）、W4 相关既有锁迁移清单、W5 验收证据回填位。
- [ ] **Step 4: 全量门禁取数**——`npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`（electron 的 lint 不扫 tests/：本次动过的测试文件手工 `npx eslint <文件>`）、两个 workspace 依次全量；把文件数 / 用例数记进 AGENTS.md 那一行。
- [ ] **Step 5: 一次性核对**——把负责人提供的生产库副本（桌面 `momo-studio-调试/state.db`）拷到临时目录，照 `turn-reconstructor.test.ts` 的夹具方式起库（不跑迁移、只读打开），对会话 `d7c96a45-21e6-4744-821f-5eae4df64d95`（T-126）与 `aa4270dc-17ab-4097-902f-d7749f37978d`（T-046）跑 `rebuildSessionContext(…, { excludeTrailingOwnerRow: true, limitTurns: 500 })`：「目前系统是否已经启动一些服务？」出现 1 次（改前 0 次）；T-046 两条「任务补充」各出现 1 次（改前合计 1 次）。核对完删除副本，结果记进矩阵 W5；不进套件、不进仓库。
- [ ] **Step 6: Commit** `docs: 插话回应义务——spec 加注、AGENTS 要点与研发账本`

---

### Task 10: 隔离实例回归验收

按 `momo-acceptance` 技能执行（隔离实例：`AP_USER_DATA_DIR` + `--user-data-dir` 双隔离；真实模型需负责人明确授权，未授权用 mock 模型只验机制层）。报告落 `.omo/qa-reports/2026-12-16-user-interjection-response/report.md`，证据进 `evidence/`。

- [ ] **Step 1: 测试点清单（每点判四态）**
  1. 真实工具任务进行中插话 → 几秒内回应出现在**用户消息下方的新段**，回合不结束，随后恢复工具继续（库里能看到 `steer` 事件）。
  2. agent 正写最后一段时插话 → 回合不收工，回应接在后面。
  3. 周期会话（队长派发过子 agent）里插话 → 先回应再决策。
  4. 任务会话「补充指令」框发送 → 同样得到回应。（2026-12-19 口径订正：本机执行任务的补充指令走 `task:steer`——本机任务执行会话当前没有独立输入面，只能经 IPC 直达，且不落用户消息行；验收时界面一侧实际用的是底部输入框，走的是调用点 2，见设计稿「验收」。）
  5. 重启后：回应与插话都在时间线里；后续回合的上下文含这条插话（主进程日志或 `steer` 事件行为证）。
  6. 回执到达不触发回应轮（子 agent 交回后队长照旧处理）。
  7. 委派任务的发起方远端面板：发一条补充指令，同一条指令只显示一次（需接 hub 的实例；没有则判 `blocked` 并写明）。
- [ ] **Step 2: 启动、执行、落证据**（截图 + a11y 快照 + 库查询）
- [ ] **Step 3: 出报告并收尾**（停实例、清端口残留；`.omo/qa-reports/` 目录保留并告知路径）
- [ ] **Step 4: 报告结论回填矩阵 W5；有缺陷先入报告，不越界修**

---

## 执行期修订（2026-12-17 / 18）

执行中对计划文本的就地订正与范围出入。事实依据：执行台账 `.superpowers/sdd/2026-12-16-user-interjection-response/progress.md`（gitignored）；设计事实的变化见设计稿附录 B。Task 1–8 均已完成并通过评审（代码提交 `5d5283ca` … `19f32f48`）。

1. **Task 3 测试 2：`turnKind` 是 `runChatLoop` 第 12 参（末位）**，计划初稿写「第 14 参」有误——已就地改准。实现者按真实签名传参，正确。
2. **Task 4 Step 5：`turn-reconstructor.test.ts` 并非「手插事件、不经这条链」**——该文件手插与真实链混用，场景 10–15 与 17 里有 7 条既有用例经 `routeChunkToBuffer` 真实落库链发 steer chunk；落库闸（只落带 `respond` / `receipt` 的两类）落地后裸 steer 不再落库，这 7 条须加 `respond: true`，属必要的行为锁迁移（提交 `bb868da8`）。其余两个文件照旧手插事件。
3. **Task 7 Step 1：里程碑行夹具是 `eventType: 'message'`**（body 承载事件），不是计划写的 `'final'`——已就地改准。另补第三例「steer 行先于里程碑行同样去重（rows 顺序不保证——判定在成帧后）；aggregateTail 出口同享」。
4. **Task 8 Step 1：断言做成位置无关**。插话在服务端收到第 1 个模型请求时下发，被哪一轮 drain 读到由事件循环决定（R1 之后的下一轮，或多跑一个普通轮才读到——回合末不收工）；只断言不变量：不带 `tools` 键的请求恰一次、其前一次带 tools、其后的请求恢复 tools、system 带回应指令、messages 含插话且以它收尾，`message_events` 里 `steer` 事件恰 1 行。不断言「回应轮是第几个请求」。
5. **Task 5：行为锁迁移的范围比计划列的大**。计划点名四个文件（`router-steer` / `router-context` / `cycle-inject` / `steer-ipc`）；实际另迁 `session-lane-claim`（两例）、`receipt-delivery-flow`（队长有在途流时 a 步六参）、`task-scope`（两例）与集成用例 `tests/integration/cycle-sync-roundtrip` 的 ②（经 `RouterService` 驱动真实循环的用例多出一个无工具的回应轮，脚本夹具补一轮纯文本）——合计 8 个测试文件（提交 `a32b9016`）。调用点矩阵的「否」另补断言：提交 `07e3988a` 在 `cycle-lifecycle` / `dispatch-provider-gate` / `receipt-delivery-flow` 给周期超时聚合、两处重复派发拒绝提示、排队提示加「不带 respond」；回执通道由既有逐字形状锁承担。
6. **Task 9 Step 1 / Step 5**：设计稿状态行写成「已实施（分支 `fix/user-interjection-response`，待合入）」；一次性核对没有「照 `turn-reconstructor.test.ts` 的夹具方式起库」——那份夹具会跑迁移。实际做法：副本放临时目录、`AP_USER_DATA_DIR` 指过去、`getDb()` 打开后立即 `PRAGMA query_only = ON`（`getDb()` 本身是读写打开、没有只读参数），不调 `runMigrations()`，并用一次被拒的写证明只读生效。结果：T-126 那句 → 1 次；T-046 两条同文的「任务补充」各 1 次、合计 2 次（改前合计 1 次）。

**其余与计划的出入（记录；设计侧见设计稿附录 B）**

- Task 2：评审修复环补了续作提示（附录 B1）——回应轮之后的请求以合成 user 消息收尾；`runtime-steer-respond.test.ts` 比计划多一条「回应轮不扣工具预算」（回应轮 13 例，加 Task 3 的回合末不收工 4 例，文件共 17 条），`compact-auto.test.ts` 多一条「(h) 锚点跳过末尾合成条」。
- Task 4：转发夹具 `emit-steer-chunk.runtime.js` 与计划一致，只发 `runtime-ready` 即满足 `spawnForAgent` 的握手。
- Task 6：实施期落地三条细则（回执注入事件不计证据、当前轮输入的剔除分普通 / 续跑两种形态、平行时间戳单调钳制——附录 B4–B6），用例从计划的 7 条扩到 `R8-1` 至 `R8-15`（没有 `R8-2`：「同文事件 → 跳过」由既有 T3a 承担），分三个提交（`e8e01c06` / `4bddf179` / `3134b6d9`）。
- 全流程：`runChatLoop` 测试夹具沿用仓库惯例逐文件自持，不抽共享夹具模块；工作区基线用定向 10 文件而非全量，全量门禁在 Task 9 取数。

## 整分支终审与修复波（2026-12-19）

Task 1–10 全部完成后对整分支做了一次终审，结论 **With fixes**：源码与测试没有需要返工的行为缺陷，但有一批与事实相悖的注释、几处便宜的加固与补锁，以及一处要在合并前收掉的去重误判。同日先把 main（成员级模型配置与会话临时模型，`9043853c`）并入本分支（合并提交 `36544928`），修复波在合并结果上做，分三轮；提交号以 `git log` 为准（第 1 轮代码与测试 `ebd03808` … `e3726aad`〔含产品代码提交 `2c35f680` / `a38d3407`〕，第 2 轮注释补充与文档对齐 `4ba01294` / `5a87333a`，第 3 轮全量门禁取数回填 `bfcd1b65`，以及定点复审之后的注释与文档精度修订）。分支仍未合入 main。

- **第 1 轮（代码与测试）**：B 组注释订正；C 组三处加固——续跑形态晚锚加固（Task 6 的 ③ 步：族基行被行窗口或压缩游标滤掉、族单位锚在 `#roll` 行时，晚于族基行的候选跳过，锁 `R8-16`）、远端面板空正文守卫（Task 7：空正文的里程碑行不进集合）、落库展开与闸同一判断（Task 4：`stream-relay` steer 分支 payload 的 `receipt` 展开改 `!== undefined`）；补锁（回合末插话 + 滞留待办、叫起分支不记 R6 日志的反向锁、回应轮内溢出恢复、`cycle-sync-roundtrip` 的 `pmTools` 断言、fork 级 `end` 末位断言）；E 组 R8 收紧。
- **E 组·R8 收紧是终审建议、控制者裁定采纳**：Task 6 Interfaces 里 `s.includes(body)` 的「包含」判定，会让没被读到的短插话恰是同族另一条事件正文的子串时被吞掉——与本分支要修的生产问题同一类。改为零依赖叶子 `electron/src/main/agent/steer-evidence.ts` 的 `steerEventRendersRow`：相等，或合批体按段还原后相等。锁：`steer-evidence.test.ts`、`R8-17`（改前红）/ `R8-18`、往返锁 `cycle-inject.test.ts` ③b（合批体由真实合批路径拼出）。本计划 Task 6 的代码片段与用例清单保持原样（历史文本），现行规则以设计稿 R8 与附录 C 为准。
- **第 2 轮（注释补充 + 文档对齐）**：本文件与设计稿、`AGENTS.md`、`CHANGELOG.md`、三份旧 spec 的加注按事实对齐。
- **第 3 轮（全量门禁取数回填）**：在 `5a87333a` 上两个 workspace 依次各跑一遍，全绿——electron 800 文件 / 9411 用例〔797 文件 / 9392 用例通过，3 文件 / 19 用例为平台条件跳过〕、renderer 316 文件 / 5289 用例；数字已随 `bfcd1b65` 回填进 `AGENTS.md`、`CHANGELOG.md` 与设计稿「验收」。
- **定点复审（2026-12-19）**：结论「全部发现已闭合、无新的 Critical / Important」；九条注释与文档精度上的 Minor 与几条范围外观察在其后的一个 `docs:` 提交里收掉（不重取全量门禁），内容见设计稿附录 C。
- **Task 10 的结果与计划的出入**：测试点 4 按界面实际形态执行（本机任务执行会话没有独立的「补充指令」框，用的是底部输入框）并经 IPC `task:steer` 补测调用点 8（见测试点 4 的括注）；T7 判 blocked（本机无 hub 双实例）。pass 8 / 9，缺陷 0；报告 `.omo/qa-reports/2026-12-16-user-interjection-response/report.md`（gitignored）。
- **验收缺陷 D1（2026-12-19）**：验收之后的隔离实例冒烟（S6）查出——周期闭合后的回落派发那一轮，当前轮输入行在模型上下文里出现两次（步骤③ 普通形态剔掉的是周期汇总行，输入行被 R8 救回、留在历史末尾；基线里它被只认时间窗的去重跳掉，双拼看不出来）。已修（产品代码 `9f552109`）：周期汇总行 + 紧邻它之前的用户行一并剔，只认紧邻（不跳过族、不越过系统行）；锁 `R8-19` … `R8-24` 与一条回合级锁（`runtime-session-context.test.ts`）。与裁定字面的出入（只认紧邻，定点复审后接受）、不越过系统行的边界（记为已知限制）与 `cycle_anchor` 的判断见设计稿附录 C 末条；修复后的全量门禁（在 `68e3cf70` 上，两个 workspace 依次各跑一遍、先重建 `electron/dist`）全绿——electron 800 文件 / 9418 用例〔797 文件 / 9399 用例通过，3 文件 / 19 用例为平台条件跳过〕、renderer 316 文件 / 5289 用例；数字已回填进 `AGENTS.md`、`CHANGELOG.md` 与设计稿「验收」。
