# 派发链摘出任务看板 P1：生命周期收口 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 主 agent 派出的子 agent 交回结果时，派发链直接完成（任务行 `completed`、run `accepted`），不再停在「待验收」等主 agent 验收；顺带修掉「子 agent 报告失败后回执仍报完成」的既有缺陷，并收口只为「待验收」存在的周期判定、收尾提醒、交接行与文案。

**Architecture:** 派发链仍是 `tasks` 表里 `origin='dispatch'` 的内部执行记录，执行模型不动。`lifecycle-runs.ts` 新增落定服务函数，把「提交 + 自动验收」两步放进同一事务、只发最终事件；账本投影与 `submitRun` 的派发分支改接它。周期未决判定去掉 `submitted` 态，收尾提醒 / 交接行 / 叫起清单只剩「等裁决」「等用户答复」两类。存量卡住的行用一次性迁移收口。

**Tech Stack:** Electron 主进程（CommonJS、TypeScript strict、better-sqlite3、内联 SQL 迁移）、React renderer、vitest（electron 套件一律经 `node scripts/test.mjs`）。

**Spec:** `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md`——本计划实现 §5.2 全部、§5.3 中回执尾部与队长提示两句、§6 的存量派发链迁移、§7 的锁 1 / 2 / 9 / 10 / 11 / 12 / 14，以及设计稿附录 A 的 D1 / D12 / D13 / D14。P2（协作机制按角色注入）、P3（看板摘除）另有计划，本计划不做。

## Global Constraints

- **写路径红线**：任务 / run / 人工请求的状态只经 `electron/src/main/task/lifecycle-runs.ts` 写；迁移是裸 SQL 的唯一例外。
- **状态机不改**：任务行 `in_progress → submitted → completed`、run `running → submitted → accepted`，全是既有合法边。不新增状态、不新增边、不改 `state-machine.ts` 与它的回归锁。
- **「待验收」不可见**（设计稿 §3 反目标）：事务外读不到派发链的 `submitted`，事件流不发 `submitted`。
- TypeScript strict：禁 `any`、`@ts-ignore`、`as any`；ESLint `no-explicit-any: error`。
- 代码注释、文档、commit 说明用中文；标识符英文。Conventional Commits：`feat:` / `fix:` / `refactor:` / `test:` / `docs:` / `chore:`。
- 迁移：内联 SQL 字符串、forward-only、幂等；**不改旧迁移**，新迁移注册在 `MIGRATIONS` 末位。
- 测试：electron 一律 `cd electron && node scripts/test.mjs <文件…>`（不裸跑 vitest / node）；新写测试的用户数据目录经 `AP_USER_DATA_DIR` 指向临时目录（沿 `lifecycle-runs-submit.test.ts` 的夹具形态），**不得碰 `~/.momo-studio`**；renderer 用 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`。mock 与回归锁遵守 `momo-test-rules` 的保真度规则。
- **禁止为了让测试通过而保留被取代的行为**：锁着「派发链停在待验收」「队长验收」的旧用例一律改断言或删除。
- 版本号不动（合并时由控制方把三处 `package.json` 的 alpha 号 +1）。
- **不动的东西**（设计稿 §5.6）：并发闸门、心跳判死、启动对账、追问链（followup）、`needs_input` 裁决路由、看板任务的两段式验收、跨节点协议、`MiddlePanel` 的本机验收提示。

## Review Focus

1. **P1 过渡期子 agent 仍会调 `submit_task`**——必须让链完成，不能又停在待验收。→ Task 2 的 `submitRun` 派发分支用例。
2. **终文为空的回合**（没调工具、没说话）——按既有规则记失败，不因新判定函数变成完成。→ Task 3 判定表用例的最后一行。
3. **重复落定与迟到钩子**（回执与 task-end 先后到达）——先到者胜，后到者不得改写终态。→ Task 1 的「重复落定」用例、Task 2 的终态跳过用例。
4. **历史数据**——旧会话里的「【待验收】」交接行与 `state:'submitted'` 标记在收口之后仍要能解析、能渲染。→ Task 5 的解析用例（保留不动并在说明里点名）、Task 7 的渲染用例。
5. **迁移遇到 `ended_at` 为空的 run，以及同库里的用户任务**——前者补时间，后者一行不动。→ Task 6 的迁移用例。

---

### Task 1: 派发链落定服务函数 `completeDispatchChain`

**Files:**
- Modify: `electron/src/main/task/lifecycle-runs.ts`（`submitRun` 之后，约 634 行）
- Test: `electron/tests/task/lifecycle-runs-dispatch-complete.test.ts`（Create）

**Interfaces:**
- Produces: `export function completeDispatchChain(taskId: string, opts: DeliverableInput): void`（同步；`DeliverableInput` 即同文件既有类型）。

行为契约（后续任务与测试都以它为准）：

| 前置 | 不满足时抛错（原文） |
|---|---|
| 任务存在且 `origin === 'dispatch'` | `任务 ${taskId} 不是派发链（origin=${task.origin}），不能走派发链落定` |
| 任务行 `in_progress`（`paused` 单列） | `paused` → `任务 ${taskId} 已暂停，先恢复或取消`；其余 → `任务 ${taskId} 状态为 ${task.status}，派发链只能从执行中落定` |
| 有活动 run 且状态 `running` | 无活动 run → `requireActiveRun` 既有文案；非 `running` → `任务 ${taskId} 的 run 已处于 ${active.status}——派发链不应停在待验收（不变量违例）` |
| 无未决非验收请求 | `任务 ${taskId} 有 ${pending} 条未决人工请求，请先处理未决请求后再落定` |

满足后在**一个事务**内依次写四步：run → `submitted`（`deliverableJson`、`outcome: 'agent_submitted'`）→ 任务行 → `submitted`（`submittedAt`）→ run → `accepted`（`endedAt`）→ 任务行 → `completed`（`acceptedAt`、`completedAt`）。事务提交后只发一个事件 `emitRunChanged(taskId, runId, 'accepted')`。**不**建 `human_requests` 行、**不**调 `emitRemoteIntervene`、**不**调 `spawnNextInstanceIfRecurring`。

- [ ] **Step 1: 写失败测试**（夹具照抄 `lifecycle-runs-submit.test.ts` 的 `beforeEach` / `afterEach` / 工作空间与会话种子）

```ts
function seedRunningChain(extra: Record<string, unknown> = {}): string {
  const id = insertTask({
    workspaceId: 'ws1', title: '链', creatorUserId: 'agent:lead', assigneeAgentId: 'inst-sub',
    status: 'in_progress', origin: 'dispatch', executionSessionId: execSessionId, autoAccept: true,
    ...extra,
  }).id;
  startRun(id, { trigger: 'initial', executionSessionId: execSessionId });
  return id;
}

it('派发链落定：任务行 completed、run accepted、时间戳与摘要落账', () => {
  const taskId = seedRunningChain();
  completeDispatchChain(taskId, { summary: '评审完成' });
  const task = getTask(taskId)!;
  expect(task.status).toBe('completed');
  expect([task.submittedAt, task.acceptedAt, task.completedAt]).toEqual([expect.any(Number), expect.any(Number), expect.any(Number)]);
  expect(getActiveRun(taskId)).toBeNull();
  const run = listRuns(taskId).at(-1)!;
  expect(run.status).toBe('accepted');
  expect(run.endedAt).toBeTypeOf('number');
  expect(JSON.parse(run.deliverableJson!)).toEqual({ summary: '评审完成', files: [], artifacts: [] });
});

it('只发最终事件：runChanged 仅 accepted；不建人工请求', () => {
  const taskId = seedRunningChain();
  const seen: string[] = [];
  setTaskRunChangedSink((e) => { seen.push(e.status); });
  try { completeDispatchChain(taskId, { summary: 'x' }); } finally { setTaskRunChangedSink(null); }
  expect(seen).toEqual(['accepted']);
  expect(listByTask(taskId)).toEqual([]);
});

it('重复落定：第二次抛「无活动 run」，行不变', () => {
  const taskId = seedRunningChain();
  completeDispatchChain(taskId, { summary: 'x' });
  expect(() => completeDispatchChain(taskId, { summary: 'y' })).toThrow(/无活动 run/);
  expect(getTask(taskId)!.status).toBe('completed');
});

it('前置拒绝：非派发来源 → 抛「不是派发链」，零写入', () => {
  const taskId = seedRunningChain({ origin: 'user' });
  expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(/不是派发链/);
  expect(getTask(taskId)!.status).toBe('in_progress');
  expect(getActiveRun(taskId)!.status).toBe('running');
});
it('前置拒绝：已暂停', () => { /* seedRunningChain → transitionTaskStatus(id,'paused') → toThrow(/已暂停/) */ });
it('前置拒绝：无活动 run', () => { /* 只 insertTask（不 startRun）→ toThrow(/无活动 run/) */ });
it('前置拒绝：run 已 submitted', () => {
  const taskId = seedRunningChain();
  updateRun(getActiveRun(taskId)!.id, { status: 'submitted' });   // 仅测试直写，造不变量违例形态
  transitionTaskStatus(taskId, 'submitted');
  expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(/不应停在待验收/);
});
it('前置拒绝：有未决人工请求', () => {
  const taskId = seedRunningChain();
  seedPendingQuestion(taskId, getActiveRun(taskId)!.id);   // 同文件既有夹具形态（insertHumanRequest kind=question）
  expect(() => completeDispatchChain(taskId, { summary: 'x' })).toThrow(/未决人工请求/);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/lifecycle-runs-dispatch-complete.test.ts`
Expected: FAIL——`completeDispatchChain` 不是函数。

- [ ] **Step 3: 在 `lifecycle-runs.ts` 实现 `completeDispatchChain`**

前置校验 → `getDb().transaction(...)` 四步 → 提交后 `emitRunChanged(…, 'accepted')`。头注释写明设计依据（设计稿 §5.2、D1）与「只发最终事件」的理由。若 `updateRun` 的状态机校验不读库内当前状态，改成先读后写——两步 run 更新必须都过 `canTransitionRun`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/task/lifecycle-runs-dispatch-complete.test.ts`
Expected: PASS（8 个用例）。

- [ ] **Step 5: 类型检查并提交**

Run: `npx pnpm@9.0.0 typecheck` → 两个 workspace `Done`。

```bash
git add electron/src/main/task/lifecycle-runs.ts electron/tests/task/lifecycle-runs-dispatch-complete.test.ts
git commit -m "feat: 派发链落定服务函数——提交与自动验收同事务完成，只发最终事件"
```

---

### Task 2: 账本投影、`submitRun` 派发分支与工具侧改接

**Files:**
- Modify: `electron/src/main/task/lifecycle-runs.ts`（`submitRun` 入口与内部的 `isDispatch` 分支）
- Modify: `electron/src/main/agent/dispatch-task-ledger.ts`（`ledgerSettleDispatch`，约 376–421 行）
- Modify: `electron/src/main/agent/agent-runner.ts`（约 859–866 行的 `submitted` 分支）
- Modify: `electron/src/main/agent/tools/task-tools.ts`（`requestHumanFromAgent`，约 460–475 行）
- Test: `electron/tests/task/lifecycle-runs-submit.test.ts`、`electron/tests/task/dispatch-task-ledger.test.ts`、`electron/tests/task/dispatch-task-ledger-terminal-skip.test.ts`、`electron/tests/task/acceptance-routing.test.ts`、`electron/tests/agent/tools/task-tools-v2.test.ts`（Modify）

**Interfaces:**
- Consumes: Task 1 的 `completeDispatchChain(taskId, opts)`。

改法（四处）：

1. `lifecycle-runs.ts` `submitRun`：取到 `task` 后立即 `if (task.origin === 'dispatch') { completeDispatchChain(id, opts); return; }`。函数内原有的两处 `isDispatch` 分支（事务内 `return null`、事务后 `return`）随之成为死代码，删除；头注释里「P2 验收归属」一段换成设计稿 D13 的说明。
2. `dispatch-task-ledger.ts` `ledgerSettleDispatch`：
   - `if (outcome === 'completed' && row.status === 'submitted') return;` → 对任何 `outcome`：行处于 `submitted` 即 `logger.warn('dispatch 账本 settle：派发链处于 submitted（不变量违例，设计 2026-11-29 §5.2），跳过', { taskId, outcome })` 后 `return`。
   - `completed` 分支里的 `void submitRun(...).catch(...)` → `completeDispatchChain(taskId, { summary: body?.slice(0, 200) ?? '编排链完成交付' })`（同步；异常由外层既有 `catch` 记 warn）。删除不再使用的 `submitRun` 导入。
3. `agent-runner.ts`：删除「dispatch 行已提交待验收——迟到 task-end 是同 run 重复钩子」这一分支及其注释。
4. `task-tools.ts` `requestHumanFromAgent`：删除「已提交待验收的链在落卡之前拒绝代问」的闸（整段含注释）；`autoTask` 的 `submitted` 特判去掉，`const autoTask = activeTask;`。

不动的地方：`dispatch-task-ledger.ts` 的 followup 复位分支（`cancelLingeringRun` 按任意 run 状态终结滞留 run，无需改）；工具 `submit_task` 的返回形状（仍回报 `status: 'submitted'`——P1 过渡期保留，P2 起该工具对子 agent 不可见）。

- [ ] **Step 1: 改写与新增测试**

`lifecycle-runs-submit.test.ts` 第 ⑥ 组里「origin=dispatch（P2 §5.4）→ auto_accept 旗标让位：不建用户卡 + 不自动验收」替换为：

```ts
it('origin=dispatch → submitRun 即完成：任务 completed、run accepted、无 acceptance 行', async () => {
  const taskId = seedAssignedTask({ origin: 'dispatch' });   // 状态推到 in_progress + startRun 沿同组既有夹具
  await submitRun(taskId, { summary: '交回' });
  expect(getTask(taskId)!.status).toBe('completed');
  expect(listRuns(taskId).at(-1)!.status).toBe('accepted');
  expect(listByTask(taskId)).toEqual([]);
});
```

`dispatch-task-ledger.test.ts` 新增两条：

```ts
it('链落定 completed → 任务行 completed、run accepted，事件流无 submitted', () => { /* 经 ledgerInsertDispatch + startRun 造链；订阅 setTaskRunChangedSink；ledgerSettleDispatch(id,'completed','正文')；断言状态与 seen 不含 'submitted' */ });
it('行已处于 submitted（不变量违例）→ 跳过并 warn，零写入', () => { /* spy logger.warn；断言被调用且行状态仍为 submitted */ });
```

`acceptance-routing.test.ts` 第 ① 组改为「origin=dispatch 链落定 → 无 acceptance 行 + 任务行 completed + 统一回执行落库」。`dispatch-task-ledger-terminal-skip.test.ts` 里锁旧幂等闸的用例改成新 warn 语义。`task-tools-v2.test.ts` 删除「已提交链代问被拒」用例，「在途链代问」用例保留。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/lifecycle-runs-submit.test.ts tests/task/dispatch-task-ledger.test.ts tests/task/acceptance-routing.test.ts`
Expected: FAIL——新用例红（派发链仍停在 `submitted`）。

- [ ] **Step 3: 按上面四处改代码**

- [ ] **Step 4: 跑受影响的套件确认通过**

Run: `cd electron && node scripts/test.mjs tests/task/ tests/agent/agent-runner-quota.test.ts tests/agent/runtime-residency.test.ts tests/agent/tools/task-tools-v2.test.ts tests/agent/dispatch-task-ledger-terminal-skip.test.ts tests/task/boot-reconcile-interrupt.test.ts`
Expected: PASS。`tests/task/` 下若有用例因第 3、4 处改动变红，逐个判断：锁旧行为的改断言或删除，并在提交说明里列出。

- [ ] **Step 5: 类型检查并提交**

```bash
git add -A electron/src/main/task/lifecycle-runs.ts electron/src/main/agent/dispatch-task-ledger.ts electron/src/main/agent/agent-runner.ts electron/src/main/agent/tools/task-tools.ts electron/tests
git commit -m "feat: 派发链落定改接——账本投影与 submitRun 派发分支直接完成，不再停在待验收"
```

---

### Task 3: 失败回执修复——回合内调过 `fail_task` 则回执按失败投递

**Files:**
- Create: `electron/src/main/agent/dispatch-reply-status.ts`
- Modify: `electron/src/main/agent/tools/types.ts`（`ToolContext`，`signalAdjudication` 旁）
- Modify: `electron/src/main/agent/runtime-entry.ts`（`runCtx` 组装约 2702–2714 行；回执状态约 2770–2776 行）
- Modify: `electron/src/main/agent/tools/task-tools.ts`（`case 'fail_task'`）
- Test: `electron/tests/agent/dispatch-reply-status.test.ts`（Create）、`electron/tests/agent/tools/task-tools.test.ts`（Modify）

**Interfaces:**
- Produces（`dispatch-reply-status.ts`）:

```ts
export type DispatchReplyStatus = 'completed' | 'failed' | 'needs_input';
export function resolveDispatchReplyStatus(input: {
  adjudication: boolean;   // 回合内调过 request_adjudication
  failed: boolean;         // 回合内调过 fail_task
  aborted: boolean;        // stats.aborted
  hasFinalText: boolean;
}): DispatchReplyStatus;
```

判定序：`adjudication` → `needs_input`；`failed || aborted` → `failed`；`hasFinalText` → `completed`；否则 `failed`。
- Produces（`ToolContext`）: `signalTaskFailure?: () => void`——仅 dispatch 回合由 `runtime-entry` 注入，语义同既有的 `signalAdjudication`。

- [ ] **Step 1: 写失败测试**

```ts
// dispatch-reply-status.test.ts
it.each([
  [{ adjudication: true,  failed: false, aborted: false, hasFinalText: true  }, 'needs_input'],
  [{ adjudication: false, failed: true,  aborted: false, hasFinalText: true  }, 'failed'],   // 今天错报 completed 的那一行
  [{ adjudication: false, failed: true,  aborted: true,  hasFinalText: false }, 'failed'],
  [{ adjudication: false, failed: false, aborted: true,  hasFinalText: true  }, 'failed'],
  [{ adjudication: false, failed: false, aborted: false, hasFinalText: true  }, 'completed'],
  [{ adjudication: false, failed: false, aborted: false, hasFinalText: false }, 'failed'],
] as const)('%o → %s', (input, expected) => {
  expect(resolveDispatchReplyStatus(input)).toBe(expected);
});

it('接线锁：runtime-entry 注入 signalTaskFailure 并经 resolveDispatchReplyStatus 取回执状态', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../../src/main/agent/runtime-entry.ts'), 'utf8');
  expect(src).toMatch(/signalTaskFailure:/);
  expect(src).toMatch(/resolveDispatchReplyStatus\(\{/);
});
```

```ts
// task-tools.test.ts 新增
it('fail_task 调用后 ctx.signalTaskFailure 被调用一次', async () => { /* 真库 + 活动任务；ctx 带 signalTaskFailure: spy；断言 spy 调用 1 次 */ });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-reply-status.test.ts`
Expected: FAIL——模块不存在。

- [ ] **Step 3: 实现**

- `dispatch-reply-status.ts`：按判定序实现，头注释引用设计稿 D12。
- `types.ts`：`ToolContext` 增 `signalTaskFailure?: () => void`。
- `runtime-entry.ts`：`let roundTaskFailed = false;`（`roundAdjudication` 旁）；`dispatchContext` 成立时在 `runCtx` 的展开里加 `signalTaskFailure: () => { roundTaskFailed = true; }`；回执状态改为 `resolveDispatchReplyStatus({ adjudication: roundAdjudication !== null, failed: roundTaskFailed, aborted: stats.aborted, hasFinalText: finalText.length > 0 })`。
- `task-tools.ts` `case 'fail_task'`：`await failTask(...)` 之后 `ctx.signalTaskFailure?.();`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-reply-status.test.ts tests/agent/tools/task-tools.test.ts tests/agent/adjudication-routing.test.ts tests/integration/adjudication-roundtrip.test.ts`
Expected: PASS（裁决路由的既有锁不受影响）。

- [ ] **Step 5: 类型检查并提交**

```bash
git add electron/src/main/agent/dispatch-reply-status.ts electron/src/main/agent/tools/types.ts electron/src/main/agent/runtime-entry.ts electron/src/main/agent/tools/task-tools.ts electron/tests/agent/dispatch-reply-status.test.ts electron/tests/agent/tools/task-tools.test.ts
git commit -m "fix: 子 agent 调 fail_task 后回执按失败投递（提取派发回执状态判定）"
```

---

### Task 4: 回执尾部与队长侧文案

**Files:**
- Modify: `electron/src/main/agent/router-service.ts`（`buildChainReceiptBody` 的 `tail`，约 2705–2717 行）
- Modify: `electron/src/main/agent/dispatch-wait.ts`（约 214、1237–1252、1426–1428 行及其注释）
- Modify: `electron/src/main/agent/prompt-hints.ts`（第 87 行）
- Test: `electron/tests/agent/prompt-hints-dispatch.test.ts`、`electron/tests/agent/wait-chains.test.ts`、`electron/tests/agent/dispatch-receipt-row.test.ts`、`electron/tests/agent/receipt-delivery.test.ts`、`electron/tests/agent/receipt-steer.test.ts`、`electron/tests/agent/session-context-reconstructor.test.ts`（Modify）

**Interfaces:**
- Consumes: 无。Produces: 无新符号，只改文案（下列原文即契约，测试逐字断言）。

| 位置 | 新文案（原文） |
|---|---|
| 完成回执尾部 | `该子 agent 已交回结果。如需追问或返工，使用 dispatch_followup(${chainIdText})；本通知已持久化到会话历史。` |
| 派发返回语（214 行） | `已派出：${taskId}（${subName}）。结果回来后系统会自动通知你，你不必在这里等。` |
| `wait_chains` 完成条目的系统附注 | `---【系统附注】taskId=${taskId}。该子 agent 已交回结果；需要追问或返工，使用 dispatch_followup(${taskId})。` |
| 队长提示第 87 行 | `- 子 agent 交回的结果由你判断是否可用：需要返工或追问，用 dispatch_followup(taskId, …)；回复到达后自动通知你。` |

- [ ] **Step 1: 改写并新增测试**

- 既有逐字断言旧尾部的用例改成上表新文案。
- `prompt-hints-dispatch.test.ts` 新增：`expect(hint).not.toMatch(/accept_task|reject_task|验收/)`。
- `dispatch-receipt-row.test.ts` 新增：`expect(body).not.toMatch(/accept_task|reject_task|等待你验收/)`。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/prompt-hints-dispatch.test.ts tests/agent/dispatch-receipt-row.test.ts`
Expected: FAIL——正文仍含 `accept_task`。

- [ ] **Step 3: 按上表改四处文案**（同步更新对应注释，删除「两段式验收指引」的说明）

- [ ] **Step 4: 跑受影响的套件确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/wait-chains.test.ts tests/agent/dispatch-wait.test.ts tests/agent/dispatch-receipt-row.test.ts tests/agent/receipt-delivery.test.ts tests/agent/receipt-delivery-flow.test.ts tests/agent/receipt-steer.test.ts tests/agent/session-context-reconstructor.test.ts tests/agent/runtime-orchestration-tools.test.ts tests/agent/prompt-hints-dispatch.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/router-service.ts electron/src/main/agent/dispatch-wait.ts electron/src/main/agent/prompt-hints.ts electron/tests/agent
git commit -m "refactor: 派发链回执与队长提示去掉验收指引——交回即结束，返工走 dispatch_followup"
```

---

### Task 5: 周期未决判定、收尾提醒、交接行与汇总卡收口

**Files:**
- Modify: `electron/src/main/agent/cycle-guard.ts`（`UndecidedChainState`、`listUndecidedCycleChains`、`awaitingLeaderChains` 及头注释）
- Modify: `electron/src/main/agent/receipt-delivery.ts`（`AwaitingItem`、`AWAITING_WORD`、`REMINDER_WORD`）
- Modify: `electron/src/main/agent/router-service.ts`（`writeHandoffRows`、`closeOrRemindOnIdle` 的注释）
- Modify: `electron/src/main/agent/receipt-meta.ts`（`buildHandoffMeta` 的入参类型）
- Modify: `electron/src/main/agent/cycle-summary.ts`（文案三处）
- Modify: `electron/src/main/task/human.ipc.handlers.ts`（约 144 行）
- Modify: `renderer/src/ipc/types.d.ts`（约 732 行）、`renderer/src/components/layout/RoomList.tsx`（约 96 行）
- Test: `electron/tests/agent/cycle-closing-guard.test.ts`、`electron/tests/agent/cycle-summary.test.ts`、`electron/tests/agent/receipt-delivery.test.ts`、`electron/tests/agent/cycle-idle-edge.test.ts`、`electron/tests/integration/cycle-closing-roundtrip.test.ts`、`electron/tests/task/human-ipc.test.ts`、`renderer/src/components/im/RoomList.test.tsx`（Modify）

**Interfaces:**
- `UndecidedChainState = 'in_flight' | 'waiting_leader' | 'waiting_user'`（去掉 `'submitted'`）。
- `AwaitingItem.state: 'waiting_leader' | 'waiting_user'`。
- `buildHandoffMeta(meta: Omit<HandoffMeta, 'state'> & { state: 'waiting_leader' | 'waiting_user' })`。**`HandoffState` 与 `parseHandoffMeta` 不变**——读侧继续接受 `'submitted'`（历史行）。
- 会话注意态类型删除 `dispatchSubmitted` 字段。

改法：

- `cycle-guard.ts`：删除 `submitted` 推入未决的分支；在其位置加 `if (task.status === 'submitted') { logger.warn('未决判定：派发链处于 submitted（不变量违例），按已表态处理', { sessionId, cycleNo, taskId }); continue; }`。`awaitingLeaderChains` 只过滤 `waiting_leader`。
- `receipt-delivery.ts`：`AWAITING_WORD`、`REMINDER_WORD` 删除 `submitted` 键。
- `router-service.ts` `writeHandoffRows`：删除「【待验收】…」一行及其条件分支；`handoffState` 的类型随之收窄。
- `cycle-summary.ts` 文案（原文）：完成链的 note `'已返回'`（默认序与 `userStop` 序两处）；兜底 verdict 的 note `'周期闭合时仍未落定，升级人工'`；`stat` 为 `` `${verdicts.length} 条链：${count('accepted')} 已返回 / ${count('rejected')} 未完成 / ${count('escalated')} 升级人工 / ${count('interrupted')} 已中断` ``。`CycleVerdict.outcome` 四值枚举**不改**（历史卡读侧依赖）。
- `human.ipc.handlers.ts`：`SessionAttention` 接口（约 64–74 行）删除 `dispatchSubmitted` 字段，连同初始化（约 105–107 行）、注释（约 88–90 行）与赋值（约 144 行）；`types.d.ts` 删字段；`RoomList.tsx` 删「验收中」分支。
- `cycle-lifecycle.ts` 的 b0 步**不需要改代码**：它登记的是 `listUndecidedCycleChains` 的结果，判定收窄后「周期硬超时未表态，升级人工」自然只落在等裁决 / 等答复的链上。

- [ ] **Step 1: 改写与新增测试**

```ts
// cycle-closing-guard.test.ts
it('任务行 submitted 的派发链不再算未决：warn 后按已表态', () => { /* spy logger.warn；listUndecidedCycleChains 不含该链 */ });
it('awaitingLeaderChains 只返回 waiting_leader', () => { /* 一条 needs_input 在途 + 一条 waiting_human：结果仅前者 */ });

// receipt-delivery.test.ts
it('收尾提醒与叫起清单只有「待你裁决」「等用户答复」两种行', () => {
  expect(buildReminderBody([{ taskId: 'T-a', state: 'waiting_leader' }, { taskId: 'T-b', state: 'waiting_user' }]))
    .toBe('【以下事项还在等你处理】\n- T-a：待你裁决\n- T-b：等用户答复，未登记问题包\n请处理后再结束；确实需要用户先决定的，说明后结束，系统会把这些事项转给用户。');
});
it('历史兼容：parseHandoffMeta 仍接受 state=submitted', () => {
  expect(parseHandoffMeta('{"kind":"handoff","taskId":"T-1","state":"submitted"}')).toEqual({ kind: 'handoff', taskId: 'T-1', state: 'submitted' });
});
```

`cycle-summary.test.ts` 里断言 `'验收通过'` 与旧 `stat` 的用例改成新文案；`cycle-idle-edge.test.ts` / `cycle-closing-roundtrip.test.ts` 里构造「已提交链」来触发提醒或交接行的用例删除（该形态不再产生），「等裁决」「等用户答复未登记」两条路径的既有锁保留。`human-ipc.test.ts`、`RoomList.test.tsx` 删除 `dispatchSubmitted` 相关断言。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-closing-guard.test.ts tests/agent/cycle-summary.test.ts tests/agent/receipt-delivery.test.ts`
Expected: FAIL——类型里仍有 `submitted` / 文案未改。

- [ ] **Step 3: 按上面改代码**

- [ ] **Step 4: 跑受影响的套件确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-closing-guard.test.ts tests/agent/cycle-summary.test.ts tests/agent/cycle-lifecycle.test.ts tests/agent/cycle-idle-edge.test.ts tests/agent/cycle-inject.test.ts tests/agent/cycle-delivery-retirement.test.ts tests/agent/cycle-residency.test.ts tests/agent/receipt-delivery.test.ts tests/agent/receipt-delivery-flow.test.ts tests/agent/lane-status.test.ts tests/integration/cycle-closing-roundtrip.test.ts tests/integration/cycle-sync-roundtrip.test.ts tests/integration/autonomous-leader-roundtrip.test.ts tests/task/human-ipc.test.ts`
Expected: PASS。

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/RoomList.test.tsx`
Expected: PASS。

- [ ] **Step 5: 类型检查并提交**

```bash
git add electron/src/main/agent electron/src/main/task/human.ipc.handlers.ts electron/tests renderer/src/ipc/types.d.ts renderer/src/components/layout/RoomList.tsx renderer/src/components/im/RoomList.test.tsx
git commit -m "refactor: 周期未决判定去掉待验收态——收尾提醒、交接行、叫起清单只剩等裁决与等用户答复"
```

---

### Task 6: 存量派发链迁移 089

**Files:**
- Create: `electron/src/main/storage/migrations/089_dispatch_chain_settle_submitted.ts`
- Modify: `electron/src/main/storage/migrations/index.ts`（`MIGRATIONS` 末位注册，约 1302 行后）
- Test: `electron/tests/storage/migration-089-dispatch-chain-settle.test.ts`（Create）、`electron/tests/storage/migration-088-model-providers-max-concurrency.test.ts`（末位哨兵移交）

**Interfaces:**
- Produces: `export const migration089: Migration = { version: 89, sql: \`…\` }`（SQL 见 Step 3）。

- [ ] **Step 1: 写失败测试**（夹具照抄 `task-lifecycle-migration-082.test.ts`：内存库 `applyUpTo(db, 88)` + FK 父行种子）

```ts
it('089 注册为末位迁移，链升序且无重复', () => { /* versions.at(-1) === 89；含 88；Set 大小相等；升序 */ });

it('存量派发链：任务行 → completed、run → accepted 且补 ended_at；用户任务一行不动', () => {
  // 种子：T-d（origin='dispatch'，submitted，submitted_at=500）+ 其 run（submitted，ended_at NULL）
  //       T-u（origin='user'，submitted）+ 其 run（submitted）
  db.exec(m089.sql);
  expect(db.prepare(`SELECT status, completed_at, accepted_at FROM tasks WHERE id='T-d'`).get())
    .toEqual({ status: 'completed', completed_at: 500, accepted_at: 500 });
  const run = db.prepare(`SELECT status, ended_at FROM task_runs WHERE task_id='T-d'`).get() as { status: string; ended_at: number | null };
  expect(run.status).toBe('accepted');
  expect(run.ended_at).toBeGreaterThan(0);
  expect(db.prepare(`SELECT status FROM tasks WHERE id='T-u'`).get()).toEqual({ status: 'submitted' });
  expect(db.prepare(`SELECT status FROM task_runs WHERE task_id='T-u'`).get()).toEqual({ status: 'submitted' });
});

it('幂等：重复执行不变', () => { /* exec 两次；断言同上；T-d 的 run ended_at 第二次不变 */ });
```

`migration-088-…test.ts` 里 `expect(versions.at(-1)).toBe(88)` 改为 `.toBe(89)`（末位哨兵移交，083 的先例）。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/storage/migration-089-dispatch-chain-settle.test.ts`
Expected: FAIL——089 未注册。

- [ ] **Step 3: 写迁移并注册**

```sql
UPDATE task_runs
   SET status = 'accepted',
       ended_at = COALESCE(ended_at, CAST(strftime('%s','now') AS INTEGER) * 1000)
 WHERE status = 'submitted'
   AND task_id IN (SELECT id FROM tasks WHERE origin = 'dispatch' AND status = 'submitted');
UPDATE tasks
   SET status = 'completed',
       completed_at = COALESCE(completed_at, COALESCE(submitted_at, CAST(strftime('%s','now') AS INTEGER) * 1000)),
       accepted_at = COALESCE(accepted_at, COALESCE(submitted_at, CAST(strftime('%s','now') AS INTEGER) * 1000)),
       updated_at = CAST(strftime('%s','now') AS INTEGER) * 1000
 WHERE origin = 'dispatch' AND status = 'submitted';
```

先改 run 再改任务行（run 的子查询依赖任务行仍是 `submitted`）。头注释写明设计稿 §6 与「这是写路径红线的例外：一次性数据迁移」。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/storage/`
Expected: PASS（含 074 系冻结名单测试——本任务不改 `ALL_BUILTIN_TOOLS`）。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/storage/migrations/089_dispatch_chain_settle_submitted.ts electron/src/main/storage/migrations/index.ts electron/tests/storage
git commit -m "feat: 迁移 089——存量停在待验收的派发链收口为已完成"
```

---

### Task 7: 界面终态文案与历史兼容锁

**Files:**
- Modify: `renderer/src/lib/sub-agent-entry.ts`（`TERMINAL_VISUAL.completed`，约 140 行）
- Test: `renderer/src/lib/sub-agent-entry.test.ts`、`renderer/src/components/im/SubAgentEntry.test.tsx`（Modify）

**Interfaces:**
- `TERMINAL_VISUAL.completed = { icon: 'circle-check', label: '已返回', tone: 'success' }`。`STATUS_TO_LANE_PHASE`（`task-status.ts`）本任务不动，留给 P3。

- [ ] **Step 1: 改写测试**——两份测试里 `'已验收'` 的期望值全部改为 `'已返回'`；`SubAgentEntry.test.tsx` 新增：

```ts
it('历史兼容：带 state=submitted 标记的交接行仍按里程碑行渲染', () => { /* makeMsg 带 contextJson handoff/submitted；断言 isLaneMilestoneRow 为 true（沿 locate-message.test.ts 既有夹具） */ });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/sub-agent-entry.test.ts src/components/im/SubAgentEntry.test.tsx`
Expected: FAIL——文案仍是「已验收」。

- [ ] **Step 3: 改 `TERMINAL_VISUAL.completed` 的 `label`**

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/sub-agent-entry.test.ts src/components/im/SubAgentEntry.test.tsx src/components/im/MessageList.test.tsx src/lib/reply-group.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add renderer/src/lib/sub-agent-entry.ts renderer/src/lib/sub-agent-entry.test.ts renderer/src/components/im/SubAgentEntry.test.tsx
git commit -m "feat: 子 agent 条目终态文案「已验收」改为「已返回」"
```

---

### Task 8: 全量回归、文档与基线

**Files:**
- Modify: `AGENTS.md`（「架构关键点」里任务生命周期 v2 与自主主 agent 两条；「研发红线」加一条）
- Modify: `CHANGELOG.md`（研发账本新条目）
- Modify: `docs/specs/2026-11-22-dispatch-scheduling-linearization-design.md`（§5.4、决议⑥ 甲加「被 2026-11-29 设计取代」）、`docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md`（D15、D22 的待验收分支、交接行表的「待验收」行同上）、`docs/specs/2026-11-13-task-human-loop-lifecycle-design.md`（§6.9 加注「恢复为现行，措辞见 2026-11-29 设计」）
- Modify: `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md`（状态行记 P1 已实施；新增「附录 D：P1 实施期修订」，记控制方在实施期做的每一条裁定）

- [ ] **Step 1: 全量类型检查与 lint**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: typecheck 两个 workspace `Done`；lint 与基线一致（renderer 2 errors / 9 warnings 为 main 既有，electron 0）。

- [ ] **Step 2: 全量测试**（先记下 `~/.momo-studio/state.db-wal` 的修改时间，跑完核对未变）

Run: `cd electron && node scripts/test.mjs` 与 `cd renderer && npx pnpm@9.0.0 vitest run`（命令后面什么都不加）
Expected: 两套全绿、失败 0；汇总行的文件数 / 用例数记进 `AGENTS.md` 的基线数字；日志里零处 `/Users/<你>/.momo-studio`；`ps` 里无 PPID=1 的 vitest 孤儿。

- [ ] **Step 3: 写文档**

- `AGENTS.md`「任务生命周期 v2」条：两段式验收的范围写明「只用于用户任务（`origin ∈ {user, peer_draft}`）；派发链交回即完成」；新增一条架构要点「派发链不是看板任务（2026-11-29 设计）」；「研发红线」加：「派发链不出现在看板、不进入待验收；协作机制工具由平台按角色注入，不进用户的工具清单——P1 落前者，P2 落后者」。
- `CHANGELOG.md`：P1 条目（做了什么、修了什么缺陷、迁移 089、已知限制：终文为空的回合按失败）。
- 三份旧设计加取代标注；本设计加附录 D。
- 真实库升级提示写进 CHANGELOG：首次启动会执行迁移 089，建议先备份。

- [ ] **Step 4: 提交**

```bash
git add AGENTS.md CHANGELOG.md docs/specs
git commit -m "docs: P1 生命周期收口——设计取代标注、研发账本与测试基线"
```
