# 派发按供应商并发上限 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 每个供应商一个并发上限；超出的派发排队、有空位自动开始；配额续跑启动前同样让位；模型请求的重试退避加随机抖动。

**Architecture:** 主进程 `routeDispatch` 在启动子任务前经闸门模块准入。闸门是纯内存的按供应商队列，外加一个按数据库状态算的计数；名额由链表的出口监听归还。排队行以 `assigned` 加 `routing_json.dispatchQueue` 标记落账本，任务看板的 executor 不拾起它。设置落在 `model_providers.max_concurrency`。

**Tech Stack:** Electron 主进程（TypeScript、CommonJS、better-sqlite3）；React + zustand（renderer）；vitest（electron 经 `node scripts/test.mjs`，renderer 用 `vitest run`）。

**Spec:** `docs/specs/2026-11-28-dispatch-provider-concurrency-design.md`（下称「设计」。执行者须先读它，尤其是 §4 现状事实、§5 设计、附录 A 走查、附录 C 裁定。）

## Global Constraints

- 注释与文档用中文，标识符用英文。TypeScript strict，禁止 `any`、`as any`、`@ts-ignore`。
- electron 的测试一律 `cd electron && node scripts/test.mjs <文件>`，不要用裸 `vitest` 或裸 `node`。renderer 的测试用 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`。全量命令后面不加任何位置参数。
- 任务 / run / 人工请求的状态写入只经 `electron/src/main/task/lifecycle-runs.ts` 或账本的既有权威路径。`electron/tests/task/write-path-consolidation.test.ts` 必须保持通过，不许往它的白名单里加文件。
- 跨边界字段两端同一次提交里改，并加契约测试。不新造任何 ID：`taskId` 与两个流 id 沿用现有生成点。
- 测试只 mock 进程 / 网络边界（`electron` 模块、IPC、fetch），业务逻辑用真实实现；mock 产出的 ID 必须真实唯一。
- 提交用 Conventional Commits（`feat:` / `test:` / `fix:` / `docs:`）。特性提交不动版本号。
- 界面是 P1：Task 1 的预览获用户明确同意之前，不写任何 renderer 的用户可见代码。renderer 只用语义 token 和 lucide 图标（16px、stroke 1.75），状态色只走 `renderer/src/lib/task-status.ts`。
- 固定值：`DEFAULT_PROVIDER_MAX_CONCURRENCY = 3`；合法域 0–64；`0` = 不限制；`NULL` = 默认 3。标记键名 `dispatchQueue`。抖动公式 `delay = base / 2 + rand() * base / 2`。`MAX_LLM_RETRIES` 仍是 5。
- 在 worktree 的特性分支里做（执行时经 using-git-worktrees 建）。main 上有用户未提交的在途改动，不要碰。
- 测试文件位置：主进程测试放 `electron/tests/` 下镜像 `src/` 的子目录；renderer 测试贴源同目录。

## Review Focus

设计隐含、但没有哪个任务的常规用例会碰到、却最可能坑到使用者的五种情况。每一条都在归属任务里有对应的测试。

1. **同一批派发在同一个 tick 内交错到达。** `routeDispatch` 中间有 `await`，6 个事件并发路由时不能少算在跑数而超额启动。→ Task 6「同批 6 个事件并发路由」。
2. **目标 agent 没配供应商，或供应商行已被删除。** 派发不能被卡住，也不能崩，按不限制处理。→ Task 3「`capFor`：供应商行不存在」、Task 6「目标 agent 无供应商」。
3. **排队时队长的回合已经结束。** `steer` 返回 false：不抛错、不另起回合，任务照常排队。→ Task 6「steer 返回 false」。
4. **上限被调小到低于在跑数。** 在跑的不被中断，队列等到在跑数降下来。→ Task 3「上限调小不抢占」。
5. **`routing_json` 是非法 JSON 或数组。** 标记的写入与去除不抛错，结果标记正确。→ Task 5「脏 `routing_json`」。

---

### Task 1: 界面静态预览（用户确认点）

**Files:**
- Create（本地产物，不入库）: `.omo/previews/2026-11-28-dispatch-provider-concurrency.html`、`.omo/previews/2026-11-28-dispatch-provider-concurrency-checklist.md`

本任务没有产品代码，没有提交。

- [ ] **Step 1: 取真实 token 与现状结构**

从 `renderer/src/styles/globals.css` 复制 `:root`（明亮）与 `.dark`（暗黑）的全部 CSS 变量。读 `renderer/src/components/settings/ProviderDialog.tsx`、`ProviderSettings.tsx`、`renderer/src/components/im/RunChainCard.tsx`、`InFlightPanel.tsx` 的现有结构，记下要改的区域。

- [ ] **Step 2: 做预览**

按 `momo-ui-preview-rules`：独立无构建的 HTML；每个颜色、字号、间距都用真实 token；明暗双主题并排；三处变更区域各做 before / after：

1. 新建供应商对话框——新增「并发上限」输入，说明文案「同时执行的派发子任务数上限，超出时自动排队。0 = 不限制，留空 = 3」。
2. 已有供应商的列表行——同一项设置的内联输入。
3. 链卡与在途面板——排队态显示「排队 · 前面 N 个」，N 为 0 时「排队 · 下一个开始」；在途面板里排队的链标「排队」。

mock 数据用接近真实长度的中文（供应商名用 `glm-code`、`DeepSeek`，任务标题用「FC评审B包：web层·费用」这类）。

- [ ] **Step 3: 抽定值清单**

把预览里的每个布局定值（宽高、字号、间距、token 引用、图标名）写进 checklist 文件，Task 10 与 Task 11 落码时逐项对照。

- [ ] **Step 4: 打开并等用户确认**

Run: `open .omo/previews/2026-11-28-dispatch-provider-concurrency.html`
**停下，等用户明确答复。** 用户要改就改预览再确认。未确认不得进入 Task 10。

---

### Task 2: 供应商并发上限的存储与读写

**Files:**
- Create: `electron/src/main/storage/migrations/088_model_providers_max_concurrency.ts`
- Modify: `electron/src/main/storage/migrations/index.ts`（在 087 之后登记）
- Modify: `electron/src/main/agent/provider-crud.ts:22-50, 127-215`
- Modify: `renderer/src/ipc/types.d.ts:1086-1100`
- Test: `electron/tests/storage/migration-088-model-providers-max-concurrency.test.ts`（夹具照 `electron/tests/storage/migration-070-task-dependencies.test.ts`）
- Test: `electron/tests/agent/provider-crud.test.ts`（追加）、`electron/tests/agent/provider-ipc-handlers.test.ts`（追加）

**Interfaces:**
- Produces:
  - `ModelProviderRow.max_concurrency: number | null`；`ModelProvider.maxConcurrency: number | null`（主进程与 renderer `types.d.ts` 各一份，须同改）
  - `createProvider(input: { …; maxConcurrency?: number | null }): Promise<ModelProvider>`
  - `updateProvider(input: { …; maxConcurrency?: number | null }): Promise<ModelProvider>`——`undefined` = 不改，`null` = 清空
  - `parseMaxConcurrency(raw: unknown): number | null`——校验单点；非法值抛 `Error('并发上限必须是 0–64 的整数（0 = 不限制）')`

- [ ] **Step 1: 写失败的迁移测试**

```ts
it('088：model_providers 加 nullable 列 max_concurrency，存量行为 NULL', () => {
  // applyUpTo(db, 87) 后在 087 的库上插一行 provider，再跑完全部迁移
  expect(columnsOf('model_providers')).toContain('max_concurrency');
  expect(rowBefore088.max_concurrency).toBeNull();
  const versions = loadMigrations().map((m) => m.version);
  expect(versions.at(-1)).toBe(88);
  expect(versions).toEqual([...versions].sort((a, b) => a - b));
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/storage/migration-088-model-providers-max-concurrency.test.ts`
Expected: FAIL——最后一版不是 88，列不存在。

- [ ] **Step 3: 新建迁移模块并登记**

`088_model_providers_max_concurrency.ts` 照 `036_v2_11_message_context.ts` 的形状：导出 `migration088: Migration = { version: 88, sql: 'ALTER TABLE model_providers ADD COLUMN max_concurrency INTEGER NULL;' }`，文件头注释写明用途并引用设计文档。`index.ts` 在 087 那一项之后加 `{ version: migration088.version, sql: migration088.sql }` 与一行注释。

- [ ] **Step 4: 跑测试确认通过**

Run: 同 Step 2。Expected: PASS。

- [ ] **Step 5: 写失败的 CRUD 测试**（追加到 `provider-crud.test.ts`）

```ts
it('createProvider 写入 maxConcurrency；缺省为 null', async () => {
  expect((await createProvider({ …base, maxConcurrency: 5 })).maxConcurrency).toBe(5);
  expect((await createProvider({ …base })).maxConcurrency).toBeNull();
});
it('updateProvider：数值写入，null 清空，undefined 不改', async () => {
  const p = await createProvider({ …base, maxConcurrency: 5 });
  expect((await updateProvider({ id: p.id, maxConcurrency: 0 })).maxConcurrency).toBe(0);
  expect((await updateProvider({ id: p.id })).maxConcurrency).toBe(0);
  expect((await updateProvider({ id: p.id, maxConcurrency: null })).maxConcurrency).toBeNull();
});
it('parseMaxConcurrency：0–64 的整数通过，其余抛错', () => {
  expect(parseMaxConcurrency(0)).toBe(0);
  expect(parseMaxConcurrency(64)).toBe(64);
  for (const bad of [65, -1, 2.5, '3', Number.NaN]) {
    expect(() => parseMaxConcurrency(bad)).toThrow('并发上限必须是 0–64 的整数（0 = 不限制）');
  }
});
it('listProviders / getProvider 透出 maxConcurrency', …);
```

`provider-ipc-handlers.test.ts` 追加两条：经 `provider:update` 传非法值，返回的 Promise 以同一句文案 reject；经 `provider:list` 读回的项带 `maxConcurrency` 字段。

- [ ] **Step 6: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/provider-crud.test.ts tests/agent/provider-ipc-handlers.test.ts`
Expected: FAIL——`maxConcurrency` 属性不存在。

- [ ] **Step 7: 实现**

`provider-crud.ts`：两个接口加字段；`listProviders` / `getProvider` 的行映射加 `maxConcurrency: row.max_concurrency`；`createProvider` 的 INSERT 与 `updateProvider` 的 UPDATE 各加一列，入参先过 `parseMaxConcurrency`（`undefined` 原样跳过）。`renderer/src/ipc/types.d.ts` 的 `ModelProvider` 加 `maxConcurrency: number | null`，带一行中文注释说明语义。

- [ ] **Step 8: 跑测试与双 typecheck**

Run: `cd electron && node scripts/test.mjs tests/agent/provider-crud.test.ts tests/agent/provider-ipc-handlers.test.ts`，再 `npx pnpm@9.0.0 typecheck`
Expected: 测试 PASS；两个 workspace 的 typecheck 都通过。

- [ ] **Step 9: Commit**

```bash
git add electron/src/main/storage/migrations/088_model_providers_max_concurrency.ts electron/src/main/storage/migrations/index.ts electron/src/main/agent/provider-crud.ts renderer/src/ipc/types.d.ts electron/tests/storage/migration-088-model-providers-max-concurrency.test.ts electron/tests/agent/provider-crud.test.ts electron/tests/agent/provider-ipc-handlers.test.ts
git commit -m "feat: 供应商并发上限——迁移 088 与 CRUD 读写"
```

---

### Task 3: 闸门模块

**Files:**
- Create: `electron/src/main/agent/dispatch-concurrency-gate.ts`
- Modify: `electron/src/main/agent/spawn-helpers.ts`（新增 `resolveDispatchProviderId`）、`electron/src/main/agent/provider-crud.ts`（`updateProvider` 末尾通知闸门）
- Create（本地产物，不入库）: `.omo/feature-matrices/2026-11-28-dispatch-provider-concurrency.md`
- Test: `electron/tests/agent/dispatch-concurrency-gate.test.ts`（夹具照 `electron/tests/task/dispatch-task-ledger.test.ts` 与 `electron/tests/agent/provider-crud.test.ts` 的 `beforeEach` 种子）

**Interfaces:**
- Consumes: Task 2 的 `model_providers.max_concurrency`。
- Produces:
  - `resolveDispatchProviderId(instanceId: string): string | null`（`spawn-helpers.ts`）——与 `resolveTargetVision`（`router-service.ts:1254`）同一条 JOIN，取 `d.model_provider_id`
  - `DEFAULT_PROVIDER_MAX_CONCURRENCY = 3`
  - `export const dispatchGate`，一个对象，方法如下。不另外导出同名的顶层函数——`release` 这类泛名会污染调用方：
    - `capFor(providerId: string): number`——`0` 表示不限制；行不存在或列为 `NULL` 时返回 3
    - `countActiveDispatchRounds(providerId: string): number`——设计 §5.12 的 SQL
    - `effectiveRunning(providerId: string): number`——`max(闸门在跑集合大小, countActiveDispatchRounds)`
    - `admitOrEnqueue(input: GateAdmitInput): GateAdmitResult`——同步；四步判定见设计 §5.3；闸门不在准入时调用 `start`
    - `release(taskId: string): void`——幂等；在所有供应商里查找该 taskId
    - `providerCapChanged(providerId: string): void`、`pumpAll(): void`
    - `queuePositionOf(taskId: string): number | undefined`
    - `isBlockedForResume(assigneeInstanceId: string): boolean`
    - `reconcile(registry: Pick<DispatchRegistry, 'get'>): void`
    - `setCapacityFreedListener(fn: (() => void) | null): void`
    - `isRunning(taskId: string): boolean`——该链此刻是否在本闸门的「在跑」集合里
    - `queuedTaskIds(providerId: string): string[]`——按先进先出顺序
    - `setQueueChangedListener(fn: ((providerId: string) => void) | null): void`——某个供应商的队列入队、出队、被移除之后调用
  - `interface GateAdmitInput { taskId: string; providerId: string | null; start: () => Promise<void> }`
  - `interface GateAdmitResult { queued: boolean; acquired: boolean; position?: number; running?: number; cap?: number }`
  - `__resetDispatchGateForTest(): void`

- [ ] **Step 1: 落盘功能矩阵并过 8 项门禁**

按 `momo-feature-scope-rules` 跑三锚 grep，把结果与设计附录 B 合成矩阵，写进上面的 `.omo` 路径；四类展示面（资源目录页、选择器候选、命令引用、各编辑器）各至少一行；「反查」节与「门禁」节的 8 个答案都要写。任何一项答不出就停下，回到设计补全，不要带着空白往下做。

- [ ] **Step 2: 写失败的测试**

```ts
it('上限 3：前 3 个立即准入（acquired），第 4 个排队且 position 为 0', …);
it('先进先出：归还一个后队首启动，其余位次各减 1', …);           // start 被调用的 taskId 顺序
it('供应商隔离：A 满不影响 B 的派发立即准入', …);
it('上限调大立即补位；调小不抢占在跑的', …);
it('capFor：列为 0 返回 0；NULL 返回 3；供应商行不存在返回 3', …);
it('providerId 为 null：不排队、不计数（acquired 为 false）', …);
it('release 对不在闸门里的 taskId 是空操作；重复 release 只补位一次', …);
it('已在「在跑」里的 taskId 再次准入：acquired 为 false，不重复计数，start 不被调用', …);
it('start 抛错（同步抛与异步 reject）：不影响调用方，名额被归还，下一个照常启动', …);
it('reconcile：链已不在途的在跑条目被归还；同样条件的排队条目被丢弃', …);
it('countActiveDispatchRounds：数 in_progress 且 run 为 running 的派发行', …);
it('countActiveDispatchRounds 不数：waiting_human 行、run 已 failed 的中断行、别的供应商', …);
it('effectiveRunning 取最大值而不是相加：闸门 1、库 3 → 3', …);
it('库已满、闸门低于上限时 admitOrEnqueue 排队', …);
it('归还后仍有空位时触发容量释放监听', …);
it('isRunning：在跑的 taskId 为 true；排队中或不在闸门里的为 false', …);
it('queuedTaskIds 按先进先出返回；入队、出队、被移除后队列变化监听被调用，参数是该供应商', …);
it('resolveDispatchProviderId：查得到返回 id，成员行缺失返回 null', …);
it('updateProvider 成功后调用 providerCapChanged', …);
```

`start` 的调用顺序用一个数组记录：`start: async () => { order.push(taskId); }`。数据库夹具用真实的 `insertTask` + `startRun` 建在跑轮次。

- [ ] **Step 3: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-concurrency-gate.test.ts`
Expected: FAIL——模块不存在。

- [ ] **Step 4: 实现**

`dispatch-concurrency-gate.ts`：每个供应商一份 `{ running: Set<string>; queue: Array<GateAdmitInput & { enqueuedAt: number }> }`。`capFor` 直接查库（`SELECT max_concurrency FROM model_providers WHERE id = ?`），不 import `provider-crud`，避免成环。补位时调用 `start` 用 `void Promise.resolve().then(input.start).catch(记 error 日志)`。`isBlockedForResume`：解析供应商为 `null` 或上限为 0 → false；否则 `effectiveRunning(P) >= capFor(P)`。`provider-crud.ts` 的 `updateProvider` 在 `return` 之前调用 `dispatchGate.providerCapChanged(input.id)`。

- [ ] **Step 5: 跑测试确认通过**

Run: 同 Step 3。Expected: PASS。

- [ ] **Step 6: Commit**

```bash
git add electron/src/main/agent/dispatch-concurrency-gate.ts electron/src/main/agent/spawn-helpers.ts electron/src/main/agent/provider-crud.ts electron/tests/agent/dispatch-concurrency-gate.test.ts
git commit -m "feat: 派发并发闸门模块——按供应商准入、排队与补位"
```

---

### Task 4: 链表——出口监听与排队标记

**Files:**
- Modify: `electron/src/main/agent/dispatch-registry.ts`
- Test: `electron/tests/agent/dispatch-registry.test.ts`（追加）

**Interfaces:**
- Produces:
  - `DispatchChainHandle.queued?: boolean`、`InFlightChain.queued?: boolean`
  - `type ChainExit = 'settle' | 'user_stop' | 'cancel' | 'session_cancel' | 'dead'`
  - `type ChainExitListener = (taskId: string, exit: ChainExit) => void`
  - `DispatchRegistry.setExitListener(fn: ChainExitListener | null): void`
  - `DispatchRegistry.markQueued(taskId: string): boolean`——链须在 `in_flight`，否则 false
  - `DispatchRegistry.clearQueued(taskId: string): boolean`——置 false 并把 `lastHeartbeatAt` 刷为当前时刻

- [ ] **Step 1: 写失败的测试**

```ts
it.each(['settle-completed', 'settle-failed', 'user_stop', 'cancel', 'session_cancel', 'dead'] as const)(
  '出口 %s 触发监听一次', …);
it('needs_input 与 heartbeat 不触发监听', …);
it('对已不在途的链再调用不触发监听', …);
it('sweepDead 跳过排队中的链；clearQueued 之后重新计时', …);   // 注入 fake clock，静默超过 3 分钟
it('listInFlight 透传 queued', …);
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-registry.test.ts`
Expected: FAIL——`setExitListener` 不是函数。

- [ ] **Step 3: 实现**

在 `settle`、`settleUserStop`、`cancel`、`cancelBySession`（逐链）、`sweepDead`（逐链）里，状态真正翻转之后调用监听。这些方法在链本就不在途时提前返回，那种情况不触发。`sweepDead` 对 `h.queued === true` 的链 `continue`，与现有的 `needs_input` 豁免并列。

- [ ] **Step 4: 跑测试确认通过**

Run: 同 Step 2。Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/dispatch-registry.ts electron/tests/agent/dispatch-registry.test.ts
git commit -m "feat: 链表出口监听与排队标记——排队链不参与心跳判死"
```

---

### Task 5: 生命周期服务与账本——入队、启动、启动对账、executor 排除

**Files:**
- Modify: `electron/src/main/task/lifecycle-runs.ts`（新增 `startRunFromQueue`）
- Modify: `electron/src/main/agent/dispatch-task-ledger.ts:62-156, 193-199, 389-421`
- Modify: `electron/src/main/task/executor.ts:214-242`（`peekNextAssigned` 的谓词）
- Test: `electron/tests/task/dispatch-task-ledger.test.ts`（追加）、`electron/tests/task/boot-reconcile-interrupt.test.ts`（追加）、`electron/tests/task/executor.test.ts`（追加）

**Interfaces:**
- Consumes: Task 2 的 `insertTask` 入参形状；`authoritativeReset`（`lifecycle-runs.ts:1035`）、`markTaskFailed`、`markTaskCancelled`、`resetQuotaRetryCount`（`quota-resume.ts:145`）。
- Produces:
  - `startRunFromQueue(taskId: string, opts: { executionSessionId: string | null }): TaskRunRow`——先 `startRun(taskId, { trigger: 'initial', executionSessionId })`，再 `updateTask(taskId, { startedAt: Date.now(), scheduledAt: null, errorMessage: null, routingJson })`，`routingJson` 为去掉标记后的值。顺序不能反
  - `DISPATCH_QUEUE_MARKER = 'dispatchQueue'`
  - `ledgerEnqueueDispatch(input: DispatchLedgerInput & { queueProviderId: string | null }): void`
  - `ledgerStartDispatch(taskId: string, sessionId: string): void`
  - 标记值：`{ dispatchQueue: { providerId: string | null; enqueuedAt: number } }`，与现有键合并，并删掉 `quotaRetryCount`

- [ ] **Step 1: 写失败的测试**（`dispatch-task-ledger.test.ts`）

```ts
it('新链入队：行 assigned、无活动 run、startedAt 为空、带 dispatchQueue 标记', …);
it('启动：行 in_progress、有 run #1、startedAt 非空、标记消失', …);
it('followup 入队：滞留 run 被终结，行复位 assigned，不建新 run', …);
it('带旧 quotaRetryCount 的链入队后：有 dispatchQueue，没有 quotaRetryCount', …);
it('脏 routing_json（非法 JSON、数组、null）：入队不抛错，标记正确写入', …);
it('入队行被取消：行 cancelled，无 run', …);                      // 经 ledgerCancelDispatch
```

`boot-reconcile-interrupt.test.ts` 追加：

```ts
it('启动对账：带标记的排队行标 failed 并落里程碑；rejectTask 产生的无标记 assigned 行不动', …);
```

`executor.test.ts` 追加（走真实的 `taskExecutor.admitOnce()`）：

```ts
it('executor 不拾起带 dispatchQueue 标记的 assigned 派发行', …);        // sendKickoff 未被调用
it('executor 照常拾起不带标记的配额续跑行', …);
it('同时带 quotaRetryCount 与 dispatchQueue 的行不被拾起', …);
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/dispatch-task-ledger.test.ts tests/task/boot-reconcile-interrupt.test.ts tests/task/executor.test.ts`
Expected: FAIL——`ledgerEnqueueDispatch` 未导出。

- [ ] **Step 3: 实现**

`ledgerEnqueueDispatch`：新链走 `insertTask({ …status: 'assigned', autoAccept: true, routingJson })`，不设 `startedAt`，不建 run。followup 复用链先按现有写法终结滞留 run，再 `authoritativeReset(taskId, { status: 'assigned', title, errorMessage: null, startedAt: null, completedAt: null, submittedAt: null, acceptedAt: null, archivedAt: null, assigneeAgentId, scheduledAt: null, routingJson })`，不建 run。调用 `authoritativeReset` 处的注释必须写明权威来源是「注册表链复用」——该原语要求如此。标记的合并照 `quota-resume.ts` 的 `mergeRetryCount` 写。

`ledgerStartDispatch`：调用 `startRunFromQueue`，外层 `try/catch` 只 warn。`ledgerSettleDispatch` 里「行已排队配额自动续跑」那条日志改成两种排队都说得通的说法。

`reconcileDispatchTasksAtBoot`：追加选 `origin='dispatch' AND routing_json LIKE '%"dispatchQueue"%' AND status IN ('assigned','session_queued')` 的行，逐行 `markTaskFailed(id, '应用重启时任务仍在供应商并发队列中，未开始执行（可续派）')`，并仿照 `insertBootInterruptMilestone` 落一条系统行：「【任务链中断】应用重启时任务仍在排队，未执行（可续派，taskId=…）——请队长 followup 续派」。

`executor.ts` 的谓词第三行改成：

```sql
AND (t.origin <> 'dispatch'
     OR (t.routing_json LIKE '%"quotaRetryCount"%'
         AND t.routing_json NOT LIKE '%"dispatchQueue"%'))
```

- [ ] **Step 4: 跑测试与写路径回归锁**

Run: 同 Step 2，再 `cd electron && node scripts/test.mjs tests/task/write-path-consolidation.test.ts tests/task/runtime-init-quota.test.ts tests/task/dispatch-task-ledger-quota.test.ts`
Expected: 全部 PASS。写路径回归锁不许改白名单。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/task/lifecycle-runs.ts electron/src/main/agent/dispatch-task-ledger.ts electron/src/main/task/executor.ts electron/tests/task/dispatch-task-ledger.test.ts electron/tests/task/boot-reconcile-interrupt.test.ts electron/tests/task/executor.test.ts
git commit -m "feat: 派发排队行的账本投影与启动对账，executor 排除排队行"
```

---

### Task 6: 接入 routeDispatch——准入、排队、补位、收口

**Files:**
- Modify: `electron/src/main/agent/router-service.ts:1287-1527`（`routeDispatch`）、`2579-2623`（`settleChainsOnAgentStop`）、`2700-2705`（`start`）、`2673-2695`（`sweepOnce`）
- Test: `electron/tests/agent/dispatch-provider-gate.test.ts`（新建；夹具照 `electron/tests/agent/dispatch-followup.test.ts` 的 `beforeEach` 种子与 498–520 行的 `new RouterService({ runners })` + `routeEvent` 驱动；`afterEach` 调 `__resetDispatchGateForTest()` 与 `__resetDispatchRegistryForTest()`）

**Interfaces:**
- Consumes: Task 3 的闸门模块；Task 4 的 `setExitListener` / `markQueued` / `clearQueued`；Task 5 的 `ledgerEnqueueDispatch` / `ledgerStartDispatch`；现有 `ledgerInsertDispatch`、`ledgerFailDispatch`、`deliverReceipt`、`maybePushLaneStatus`、`AgentRunner.steer`。
- Produces:
  - `RouterService` 私有方法 `startDispatchRound(input: { taskId: string; assignmentId: string; task: TaskConfig; sessionId: string }): Promise<void>`

- [ ] **Step 1: 写失败的测试**

```ts
it('同批 6 个事件并发路由：3 个立即 executeTask，3 个排队', async () => {
  // Promise.all 同时路由 6 条 dispatch 事件，目标 agent 都在上限为 3 的供应商上
  expect(executeTask).toHaveBeenCalledTimes(3);
  expect(queuedTaskIds()).toEqual([t4, t5, t6]);          // registry 里 queued === true
  expect([4, 5, 6].map((i) => queuePositionOf(ids[i]))).toEqual([0, 1, 2]);
});
it('排队时向队长 steer 一条含 taskId、供应商名、running/cap 与位次的提示', …);
it('一条链落定后队首启动，其余位次前移', …);
it('steer 返回 false（队长回合已结束）：不抛错，任务保持排队', …);
it('经 cancelChain 取消排队中的链：行 cancelled，闸门里不再有它，队长收到「被用户停止」回执', …);
it('目标 agent 无供应商：不排队直接启动', …);
it('stopAll 之后微任务里的补位不启动任何东西', …);
it('补位时 ensureRunner 失败：链以「子 agent 未能启动」落定，下一个照常启动', …);
it('settleChainsOnAgentStop 遇到排队链：行 failed，回执正文含「尚未开始执行」', …);
it('sweepOnce 的 reconcile 归还已不在途的链的名额', …);
```

提示文案断言用子串：`已排队`、供应商名、`3/3`、`前面还有 2 个`；位次 0 时是 `下一个开始`。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-provider-gate.test.ts`
Expected: FAIL——6 个全部 `executeTask`。

- [ ] **Step 3: 实现**

`routeDispatch` 在 `register` 成功与 `maintainCycleAnchor` 之后：解析供应商 → 组装 `TaskConfig`（代码不变，只是挪到闸门判定之前）→ `dispatchGate.admitOrEnqueue({ taskId, providerId, start: () => this.startDispatchRound(…) })`。

- 未排队：`ledgerInsertDispatch` → `maybePushLaneStatus` → `executeTask`，顺序不变；`acquired` 为 true 时 `executeTask` 抛错先 `dispatchGate.release(taskId)` 再原样上抛。
- 排队：`ledgerEnqueueDispatch` → `dispatchRegistry.markQueued` → `maybePushLaneStatus` → `steer` 提示。提示与「重复派发被拒」那条（1430–1436 行）同一种做法，文案见设计 §5.8。

`startDispatchRound` 的六步见设计 §5.4（第 0 步复核、取 runner、`ledgerStartDispatch`、`clearQueued`、推 lane-status 并为同供应商其余排队链各推一次、`executeTask`）。取不到 runner 时照 `sweepOnce` 的三步收口：`dispatchRegistry.settle(taskId, 'failed', failBody, 0)` → `ledgerFailDispatch` → `maybePushLaneStatus` → `deliverReceipt(handle)`。

`settleChainsOnAgentStop`：落定前先记下 `const wasQueued = dispatchRegistry.get(taskId)?.queued === true`；排队链的正文改成「…任务尚未开始执行。可用 dispatch_followup(id) 续作。」，并在 `settleUserStop` 成功后调用 `ledgerFailDispatch(taskId, '子 agent 运行时已停止，任务未开始执行（可续派）')`。

`start()`：`dispatchRegistry.setExitListener((taskId) => dispatchGate.release(taskId))`，并注册 `dispatchGate.setQueueChangedListener((providerId) => 为 dispatchGate.queuedTaskIds(providerId) 里的每条链各推一次 lane-status)`——取消排队链、别的链补位都会让位次变化，统一从这里推。`stop()`：两个监听都置 `null`。`sweepOnce()` 开头：`dispatchGate.reconcile(dispatchRegistry)`。触发 `sweepOnce` 的测试照 `electron/tests/agent/dispatch-heartbeat.test.ts` 现有的做法（定时器），不要用类型断言去碰私有方法。

- [ ] **Step 4: 跑测试与相邻回归**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-provider-gate.test.ts tests/agent/dispatch-followup.test.ts tests/agent/dispatch-heartbeat.test.ts tests/agent/dispatch-user-stop-receipt.test.ts tests/agent/dispatch-cancelled-receipt.test.ts tests/agent/runtime-orchestration-tools.test.ts`
Expected: 全部 PASS。最后一个文件锁住 `dispatch` 的确认文案没有变。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/router-service.ts electron/tests/agent/dispatch-provider-gate.test.ts
git commit -m "feat: routeDispatch 接入按供应商并发闸门——超限排队、补位启动、停止时收口"
```

---

### Task 7: 位次与在途视图

**Files:**
- Modify: `electron/src/main/agent/router-service.ts:2110-2139`（`maybePushLaneStatus`）
- Modify: `electron/src/main/agent/dispatch-registry.ts`（`InFlightChain` 已在 Task 4 加 `queued`）、`electron/src/main/agent/inflight-view.ts:47-64`
- Modify: `renderer/src/ipc/types.d.ts:2067-2078`（`LaneStatus`）、`2118-2132`（`InFlightChainView`）
- Modify: `renderer/src/stores/lane.store.ts:20-36`
- Test: `electron/tests/agent/lane-status.test.ts`（追加）、`electron/tests/agent/interrupt-ipc.test.ts`（追加）、`renderer/src/stores/lane.store.test.ts`（追加）

**Interfaces:**
- Produces:
  - `LaneStatus.queuePosition?: number`——只在链处于闸门排队时出现
  - `InFlightChainView.queued?: boolean`、`InFlightChainView.queuePosition?: number`

- [ ] **Step 1: 写失败的测试**

```ts
// lane-status.test.ts：截获 webContents.send，筛 'session:onLaneStatus'
it('排队链推送 phase 为 queued 且带 queuePosition', …);
it('位次在 5 秒节流窗内变化也立即推送', …);
it('链启动后推 active 且不带 queuePosition', …);
// interrupt-ipc.test.ts
it('listInFlightViews 透传 queued 与 queuePosition', …);
```

```ts
// renderer/src/stores/lane.store.test.ts
it('仅 queuePosition 变化时产生新的 laneStatusByTask 引用', () => {
  const a = receive({ …base, phase: 'queued', queuePosition: 2 });
  const b = receive({ …base, phase: 'queued', queuePosition: 1 });
  expect(b).not.toBe(a);
  expect(b.get(taskId)?.queuePosition).toBe(1);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/lane-status.test.ts tests/agent/interrupt-ipc.test.ts`，再 `cd renderer && npx pnpm@9.0.0 vitest run src/stores/lane.store.test.ts`
Expected: FAIL——载荷里没有 `queuePosition`。

- [ ] **Step 3: 实现**

`maybePushLaneStatus`：链 `queued` 时带上 `queuePosition: dispatchGate.queuePositionOf(taskId)`；节流状态的比较值加上 `queuePosition`；位次变化与相位翻转一样即时放行。`inflight-view.ts` 透传两个字段，位次同样取自 `dispatchGate.queuePositionOf`。`lane.store.ts` 的去重比较加上 `queuePosition`。

- [ ] **Step 4: 跑测试与双 typecheck**

Run: 同 Step 2，再 `npx pnpm@9.0.0 typecheck`
Expected: PASS；两个 workspace 的 typecheck 通过。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/router-service.ts electron/src/main/agent/inflight-view.ts renderer/src/ipc/types.d.ts renderer/src/stores/lane.store.ts electron/tests/agent/lane-status.test.ts electron/tests/agent/interrupt-ipc.test.ts renderer/src/stores/lane.store.test.ts
git commit -m "feat: 排队位次——lane-status 与在途视图透出 queuePosition"
```

---

### Task 8: 配额续跑的让位

**Files:**
- Modify: `electron/src/main/task/executor.ts:99-176`（`admitOnce`、`launch`）、`electron/src/main/task/runtime-init.ts:36-59`（装配）
- Test: `electron/tests/task/executor.test.ts`（追加）、`electron/tests/task/runtime-init-quota.test.ts`（追加）

**Interfaces:**
- Consumes: Task 3 的 `isBlockedForResume`、`pumpAll`、`setCapacityFreedListener`；`isQuotaResumePending`（`quota-resume.ts:137`）。
- Produces: 无新导出。

- [ ] **Step 1: 写失败的测试**

```ts
// executor.test.ts
it('供应商已满：带配额标记的派发行被跳过并保持 assigned，sendKickoff 未被调用', …);
it('有空位时同一行照常启动', …);
it('看板行不受这一步影响', …);
it('被拦下的候选在一轮里只评估一次（不热循环）', …);
it('续跑任务结束后 admitOnce 末尾的 pumpAll 让排队中的派发补位', …);
// runtime-init-quota.test.ts
it('装配：容量释放监听接到 notifyExecutor', …);
it('端到端：3 个同时到点的续跑 + 上限 3 + 已有 1 个在跑 → 2 个启动、1 个等待；一个结束后第三个启动', …);
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/executor.test.ts tests/task/runtime-init-quota.test.ts`
Expected: FAIL——3 个续跑全部启动。

- [ ] **Step 3: 实现**

`launch(task)`：目标校验之后，`task.assigneeAgentId != null && task.origin === 'dispatch' && isQuotaResumePending(task.id) && dispatchGate.isBlockedForResume(task.assigneeAgentId)` → 记 info 日志「配额续跑让位：供应商并发已满」并返回 false。`admitOnce` 的 `try` 块末尾调用 `dispatchGate.pumpAll()`。`runtime-init.ts` 在 `taskExecutor.init(...)` 之后调用 `dispatchGate.setCapacityFreedListener(() => notifyExecutor())`。

- [ ] **Step 4: 跑测试确认通过**

Run: 同 Step 2。Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/task/executor.ts electron/src/main/task/runtime-init.ts electron/tests/task/executor.test.ts electron/tests/task/runtime-init-quota.test.ts
git commit -m "feat: 配额续跑启动前按供应商并发上限让位"
```

---

### Task 9: 重试抖动

**Files:**
- Modify: `electron/src/main/agent/llm-provider.ts:146-153, 274-283`
- Test: `electron/tests/agent/llm-provider-retry.test.ts`（修改现有用例的注入，追加新用例）

**Interfaces:**
- Produces: `__setRetryJitterForTest(rand: () => number): void`——默认随机源是 `Math.random`

- [ ] **Step 1: 改现有用例并写失败的新用例**

现有用例开头加 `__setRetryJitterForTest(() => 1)`，断言不变（1000ms 后第二次请求；35 秒内 6 次）。追加：

```ts
it('随机源恒为 0：第二次请求在 500ms 之后、1000ms 之前', …);
it('固定种子下每档延迟落在 [base/2, base]', …);          // 逐档：先推进 delay-1 无重试，再推进 1 发生重试
it('Retry-After 仍然生效', …);
it('两个调用方在同一刻失败：固定种子下五档延迟不全相同', …);
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/llm-provider-retry.test.ts`
Expected: FAIL——`__setRetryJitterForTest` 未导出。

- [ ] **Step 3: 实现**

`fetchWithRetry` 里 `let delay = jitter(RETRY_DELAYS_MS[attempt] ?? 最后一档)`，`jitter(base) = base / 2 + rand() * base / 2`；`rand` 是模块级变量，默认 `Math.random`，由测试钩子替换。Retry-After 的 `max(...)` 不变。

- [ ] **Step 4: 跑测试确认通过**

Run: 同 Step 2。Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/llm-provider.ts electron/tests/agent/llm-provider-retry.test.ts
git commit -m "fix: 模型请求重试退避加随机抖动——多路同时重试不再同拍"
```

---

### Task 10: 供应商设置界面

前提：Task 1 的预览已获用户明确同意（2026-11-28）。落码以本任务开头的裁定和获准舞台为准。

**Files:**
- Create: `renderer/src/lib/provider-concurrency.ts`（纯常量与转换函数，不依赖 React）
- Modify: `renderer/src/components/settings/ProviderDialog.tsx`、`renderer/src/components/settings/ProviderSettings.tsx`
- Test: `renderer/src/lib/provider-concurrency.test.ts`（新建，贴源）、`renderer/src/components/settings/ProviderDialog.test.tsx`（追加）、`renderer/src/components/settings/ProviderSettings.test.tsx`（追加）、`electron/tests/agent/provider-max-concurrency-contract.test.ts`（新建，契约锁）

**Interfaces:**
- Consumes: Task 2 的 `ModelProvider.maxConcurrency: number | null`（必填）、`ipc.provider.create` / `update` 入参的 `maxConcurrency?: number | null`；`renderer/src/stores/provider.store.ts` 现有的 `updateProvider(input)`。
- Produces:
  - `export const MAX_CONCURRENCY_ERROR_TEXT = '并发上限必须是 0–64 的整数（0 = 不限制）'`
  - `export function toMaxConcurrencyInput(raw: string): number | null`——去掉首尾空白；为空返回 `null`；否则返回 `Number(raw)`（可能是 `NaN`）。校验只在主进程，渲染层不做范围判断。

**落码定值**（获准舞台在 `.omo/previews/2026-11-28-dispatch-provider-concurrency.html`；逐项核对同目录的 `2026-11-28-dispatch-provider-concurrency-checklist.md`）：
- 对话框：`s1-after`（留空）、`s1-valid`、`s1-invalid`。已有供应商：`s2-after`——右列「供应商配置」卡底部独立一行，左边是标签「并发上限」与说明文案，右边是输入框；失焦或回车保存，不点表单里的「保存」。
- 输入框用 Input 原子件，宽度 `w-24`（96px），`type="text" inputMode="numeric"`，不设 `min` / `max` / `step`，不加 `shrink-0`；占位「3（默认）」。
- 说明文案逐字：「同时执行的派发子任务数上限，超出时自动排队。0 = 不限制，留空 = 3」。
- 错误呈现：该字段的校验错误在字段下方内联显示，`<p class="text-xs text-status-error" role="alert">`；判定方式是 IPC 抛出的错误消息里包含 `MAX_CONCURRENCY_ERROR_TEXT`。其他保存错误（重名等）维持现有的 `alert`。对话框不因该字段出错而关闭。
- 已有供应商输入非法值被拒后，输入框回到原值并显示同一条内联错误。

- [ ] **Step 1: 写失败的测试**

```ts
// renderer/src/lib/provider-concurrency.test.ts
it('toMaxConcurrencyInput：空与纯空白返回 null，其余返回 Number(raw)', () => {
  expect(toMaxConcurrencyInput('')).toBeNull();
  expect(toMaxConcurrencyInput('   ')).toBeNull();
  expect(toMaxConcurrencyInput(' 7 ')).toBe(7);
  expect(toMaxConcurrencyInput('abc')).toBeNaN();
});
// electron/tests/agent/provider-max-concurrency-contract.test.ts
it('主进程的校验文案与 renderer 常量逐字一致', () => {
  // 常量从 ../../../../renderer/src/lib/provider-concurrency 导入
  for (const bad of [65, -1, 2.5, Number.NaN]) {
    expect(() => parseMaxConcurrency(bad)).toThrow(MAX_CONCURRENCY_ERROR_TEXT);
  }
});
// ProviderDialog.test.tsx
it('并发上限：留空提交，创建请求带 maxConcurrency: null', …);
it('并发上限：填 5 提交，创建请求带 maxConcurrency: 5', …);
it('并发上限：填 65 提交且主进程以校验文案拒绝，界面内联显示该文案（role=alert），对话框不关闭', …);
it('其他保存错误仍走 alert', …);                      // mock window.alert；拒绝文案用别的
// ProviderSettings.test.tsx
it('已有供应商：修改并发上限并失焦后发出 provider:update，带 maxConcurrency: 5', …);
it('已有供应商：非法输入被拒后输入框回到原值并内联显示错误', …);
it('maxConcurrency 为 null 时输入框显示占位「3（默认）」', …);
it('输入框是文本框：type 为 text、inputMode 为 numeric，没有 min / max / step', …);
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/provider-concurrency.test.ts src/components/settings/ProviderDialog.test.tsx src/components/settings/ProviderSettings.test.tsx`，再 `cd electron && node scripts/test.mjs tests/agent/provider-max-concurrency-contract.test.ts`
Expected: FAIL——找不到「并发上限」与常量模块。

- [ ] **Step 3: 按获准舞台实现**

逐项对照 checklist。同目录 `HubSettingsPanel.tsx` 里「并发上限」的失焦 / 回车保存做法可以参考，但宽度、类型与内联错误以本任务的定值为准。

- [ ] **Step 4: 跑测试、typecheck、lint**

Run: 同 Step 2，再 `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: 测试与 typecheck 通过。lint 的通过标准是相对基线不新增问题：基线是 renderer 2 errors / 9 warnings（`renderer/src/components/layout/RightDock.tsx:14` 与 `renderer/src/components/task/ResumeNotice.tsx:64` 两个未使用变量，早于本功能），electron 0。不要去修这两个文件。

- [ ] **Step 5: 定值核对**

按 checklist 逐项 grep 落码的 class 与样式，全打勾后才算完成。发现某条定值不合理，停下回报，不得静默改值。

- [ ] **Step 6: Commit**

```bash
git add renderer/src/lib/provider-concurrency.ts renderer/src/lib/provider-concurrency.test.ts renderer/src/components/settings/ProviderDialog.tsx renderer/src/components/settings/ProviderSettings.tsx renderer/src/components/settings/ProviderDialog.test.tsx renderer/src/components/settings/ProviderSettings.test.tsx electron/tests/agent/provider-max-concurrency-contract.test.ts
git commit -m "feat: 供应商设置里的并发上限——新建对话框与已有供应商"
```

---

### Task 11: 排队位次与在途面板的呈现

前提同 Task 10。

**Files:**
- Modify: `renderer/src/components/im/RunChainCard.tsx`、`renderer/src/components/im/InFlightPanel.tsx`
- Test: `renderer/src/components/im/RunChainCard.test.tsx`（追加）、`renderer/src/components/im/InFlightPanel.test.tsx`（追加）

**Interfaces:**
- Consumes: Task 7 的 `LaneStatus.queuePosition`、`InFlightChainView.queued / queuePosition`；`renderer/src/lib/task-status.ts` 的 `deriveLanePhase`。

**落码定值**（获准舞台：链卡 `s3-after`；在途面板 `s4-cand`——带位次的那一个）：
- 排队中的链卡：徽标显示「排队 · 前面 N 个」，N 为 0 时「排队 · 下一个开始」；沿用 `queued` 相位的现有视觉（中性色、时钟图标，图标 12px、stroke 1.75）。
- **排队中的链卡不渲染右侧的计数区**（工具调用数、文件变更数、相对时间）。执行中的链卡不变。
- 在途面板：排队中的链显示「排队」与位次，写法同上；行内图标 11px、stroke 1.75。在跑的链不变。
- 对话流里的子 agent 条目（`SubAgentEntry.tsx`）不改。不新造状态色。

- [ ] **Step 1: 写失败的测试**

```ts
// RunChainCard.test.tsx
it('排队且前面有 2 个：显示「排队 · 前面 2 个」', …);
it('排队且位次为 0：显示「排队 · 下一个开始」', …);
it('排队中的链卡不渲染右侧计数区', …);              // 工具调用数、文件变更数、相对时间都不在
it('执行中的链卡显示计数，不显示位次', …);
// InFlightPanel.test.tsx
it('queued 的链显示「排队」与位次', …);
it('在跑的链不显示排队标签', …);
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/RunChainCard.test.tsx src/components/im/InFlightPanel.test.tsx`
Expected: FAIL——找不到「前面 2 个」。

- [ ] **Step 3: 按获准舞台实现**

逐项对照 checklist。

- [ ] **Step 4: 跑测试、typecheck、lint，做定值核对**

Run: 同 Step 2，再 `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: 测试与 typecheck 通过；lint 同 Task 10 的标准。随后按 checklist 逐项核对。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/components/im/RunChainCard.tsx renderer/src/components/im/InFlightPanel.tsx renderer/src/components/im/RunChainCard.test.tsx renderer/src/components/im/InFlightPanel.test.tsx
git commit -m "feat: 链卡与在途面板显示排队位次，排队链隐藏计数"
```

---

### Task 12: 文档

**Files:**
- Modify: `CHANGELOG.md`（「未发布」的研发账本里加一条）、`AGENTS.md`（「架构关键点」加一条、「关键文档」加本设计）、`docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md`（附录 C 加一条修订记录）

- [ ] **Step 1: CHANGELOG**

照顶部现有条目的格式加「派发按供应商并发上限」一条：做了什么、设置在哪、已知限制两条（队长自己的请求、普通会话与看板任务不计入上限；周期硬超时把排队时间算在内）。

- [ ] **Step 2: AGENTS.md**

「架构关键点」加一句要点（按供应商的派发并发闸门、`dispatch-concurrency-gate.ts`、排队行标记 `dispatchQueue`、配额续跑让位），「关键文档」加本设计与设计文档路径。

- [ ] **Step 3: 11-26 设计的附录 C**

按该附录现有条目的格式加一条，指向本设计，说明派发路径新增了准入闸门、「派发不等待」的语义不变。

- [ ] **Step 4: Commit**

```bash
git add CHANGELOG.md AGENTS.md docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md
git commit -m "docs: 派发按供应商并发上限——账本、AGENTS.md 要点与设计修订记录"
```

---

### Task 13: 全量验证

- [ ] **Step 1: 类型与 lint**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: typecheck 两个 workspace 都通过。lint 的通过标准是相对基线不新增问题——基线是 renderer 2 errors / 9 warnings（`renderer/src/components/layout/RightDock.tsx:14`、`renderer/src/components/task/ResumeNotice.tsx:64` 两个未使用变量，早于本功能），electron 0；分支上的数字应与基线相同。不要去修这两个文件，收尾时向用户报告。

- [ ] **Step 2: electron 全量**

Run: `cd electron && node scripts/test.mjs`
Expected: 0 失败。与基线对照——基线是 `AGENTS.md` 记的 673 文件 / 6919 用例；分支上的文件数应等于 673 加本计划新增的测试文件数。对不上先查原因，不要直接改基线。

- [ ] **Step 3: renderer 全量**

Run: `cd renderer && npx pnpm@9.0.0 vitest run`
Expected: 0 失败；文件数等于 276 加新增数。

- [ ] **Step 4: 真实库未被测试触碰**

跑全量前后各看一次 `~/.momo-studio/state.db-wal` 的修改时间，两次应相同。dev app 正在运行时这个判据无效——先关掉它再核对。

- [ ] **Step 5: 界面事后验收**

对真实 App 截图供应商设置与一张排队中的链卡，贴给用户，与 Task 1 的预览并排对照。

- [ ] **Step 6: 版本号与基线（合入时做，不在特性提交里）**

特性提交不动版本号。合入 main 时按 `AGENTS.md` 的纪律把三处 `package.json` 的 alpha 号 +1，并把 `AGENTS.md` 里记录的测试基线数字更新成合入后的全量结果。
