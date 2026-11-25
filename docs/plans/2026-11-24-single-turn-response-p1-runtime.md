# 单回合应答模型 · 运行时不变量 实施计划（P1 / 共 4 份）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让「一个周期 = 队长的一个回合，子 agent 的结果只作为工具结果回到这个回合」成为运行时事实（设计 §5 的 INV-1 至 INV-5）。

**Architecture:** 改动集中在主进程（`router-service.ts`、`cycle-*.ts`、`human-answer-inject.ts`）与队长 runtime 子进程（`dispatch-wait.ts`、`runtime-entry.ts`、`prompt-hints.ts`、`builtin-tools.ts`）。派发等待统一为带状态的 resolve；后台派发族工具从队长工具面撤下；三处「回执唤醒新回合」的分支删除；追问改为阻塞；`wait_chains` 按周期链集准入；新回合随 task-config 携带周期语境与已有回执。

**Tech Stack:** TypeScript strict；Electron 主进程 ↔ runtime 子进程 IPC；SQLite（better-sqlite3）；vitest。

**Spec:** `docs/specs/2026-11-24-single-turn-response-design.md`（下称「设计」）。本计划实现其 §6、§7、§10、§12，对应 §14 的切片 0 与切片 1。界面改动（停止按钮、子 agent 条目）与死代码清理在后续三份计划（P2 停止、P3 子 agent 条目、P4 清场），**本计划不删 `dispatch-wait.ts` 里的后台派发执行体**——它们失去调用方后留到 P4 统一清理，`dispatch-bg.test.ts` 在此之前保持原样通过。

## Global Constraints

- Node 24。electron 测试一律 `cd electron && node scripts/test.mjs <vitest 参数>`（直接跑 vitest 会撞 ABI）。
- TypeScript strict：禁止 `any`、`@ts-ignore`、`as any`。
- Conventional Commits；特性提交不动版本号；代码注释用中文，标识符用英文。
- 任务、run、`human_requests` 的写路径只经 `lifecycle-runs.ts`，禁止直写 `updateTask({ status })`。
- 跨进程 ID 单点生成、沿线透传；跨进程字段的生产者与消费者在同一个提交里修改，并带契约测试。
- 回归锁必须仿真真实运行时语义（`this` 绑定、ID 唯一性、主进程与子进程的进程边界）；每个错误路径与空输入都有专项用例。
- 改到跨进程字段的提交，跑 `npx pnpm@9.0.0 typecheck`（两个 workspace 都要过）。
- 每个任务结束时工作树干净（已提交）。

## Review Focus

设计的任务测试没有覆盖、但真实使用中最可能咬人的五种情况。每条在括号里标了承接它的任务。

1. 新回合的进程里没有上一回合的记录：`wait_chains` 收到不在本周期链集里的 taskId（或上一回合已出结果的链）时必须立即返回，不能挂到硬超时。（Task 7）
2. 上一回合异常结束、周期没闭合：新回合照样拿到周期语境与已有回执。（Task 8）
3. 子 agent 回来一个不认识的状态值：既不 resolve 也不缓存，记 warn，等待继续。（Task 2）
4. 回执行落库失败：不唤醒、不抛错、记 warn，周期主链路不受影响。（Task 5）
5. 预算初始大于 0、被回执追扣到 0 或负：按设计 §6.10 以 `budget_exhausted` 收尾（出续期卡）；配置为 0（「禁用工具」档，预算从未启用）的会话正常收尾是 `stop`——禁用不是耗尽（裁定 R21，最终评审 I-1：续期卡还会静默把用户的禁用配置改写成无限制）。（Task 12）

---

### Task 1: 落消费面矩阵

**Files:**
- Create: `.omo/feature-matrices/2026-11-24-single-turn-response.md`（`.omo` 已 gitignored，不提交）

**Interfaces:**
- Consumes: 设计 §10、附录 A。
- Produces: 无代码。矩阵是 `momo-feature-scope-rules` 的放行前置，后续任务开始前必须存在。

- [ ] **Step 1: 跑 W1 三锚 grep，把输出整理成「消费点清单」节**

```bash
cd /Users/stbearangel/dev/AiProject/moo-studio/.worktrees/dispatch-scheduling-p1
grep -rnE "dispatch_bg|dispatch_gather|executeDispatchBg|executeGather|bgHandles|dispatch_status|dispatch_cancel" electron/src renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
grep -rnE "systemKickoff|deliverChainResult|tryDeliver|takeNextDeliverable|requeueUndelivered|awaitWake" electron/src --include="*.ts" | grep -v "\.test\."
grep -rnE "hasOpenCycle|delegated|isFollowupRound|content\.bg|followup_round" electron/src renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
grep -rnE "list[A-Z][a-zA-Z]*|候选|选择器|resource\.list|/ *命令|slash" electron/src/main/resource electron/src/main/plugin renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
```

第四条是项目规则文件 W1 的「锚② 展示动词面」。只需对其中与 `dispatch_bg` / `dispatch_gather` / `dispatch_status` / `dispatch_cancel` 相关的命中逐条裁定；零命中就记下命令与退出码。

- [ ] **Step 2: 写 W2 矩阵。行与裁定如下，每格附 Step 1 的 file:line**

列按 `momo-feature-scope-rules` 定义：新建（新派发、新回合） / 存量（历史会话数据、升级时在途的链） / builtin（内置 agent 与资源）。格式照 `.omo/feature-matrices/2026-11-23-runpanel-ux-rev2.md`。

| 消费点 | 新建 | 存量 | builtin |
|---|---|---|---|
| 队长工具定义 `getOrchestrationToolDefs` | 改：删 `dispatch_bg` / `dispatch_gather` / `dispatch_status` / `dispatch_cancel` | 队长进程重启后生效 | 内置 agent YAML 无引用，不改 |
| 工具路由 `doExecuteTool` 的 bg / gather / status / cancel 分支 | 删 | 同上 | 不改 |
| `DispatchContent.bg` 字段 | 删 | 事件不落库，无兼容 | 不改 |
| 锚点门（`routeDispatch`） | 改：去掉 `bg` 与 `followup_round` 两个条件 | 历史锚点行不动 | 不改 |
| 三处回执唤醒（`deliverChainResult` / `deliverAcceptanceToPm` / `deliverAdjudicationToPm`） | 删唤醒；未消费的回执只落行 | 历史回执行原样 | 不改 |
| 自动投递机器（`tryDeliver` 等） | 降级为「队长不在场时落行」 | 同左 | 不改 |
| `executeFollowup` | 改阻塞 | 升级前已送达的异步追问按重启对账收敛 | 不改 |
| `executeWaitChains` | 改准入 | 同上 | 不改 |
| `pendingReplies` 等待结果形状 | 改带状态 resolve | 进程内存，无存量 | 不改 |
| `TaskConfig.cycleCtx` | 新增 | 旧 task-config 不带该字段，可选 | 不改 |
| 守卫 `listUndecidedCycleChains` / `buildGuardInstruction` | 改 | 历史提问行按同一规则判 | 不改 |
| `sendSystemKickoffMessage`（人工答复投递） | 改注入分流 | 同左 | 不改 |
| `cancelled` 回执 | 新增生产者 | 同左 | 不改 |
| 预算收尾（`runtime-entry.ts` 终局块） | 改 | 不改 | 不改 |
| `formatDispatchHint` 与 `armDispatchTimer` 超时文案 | 改 | 不改 | 不改 |
| renderer 读侧（`delegated`、`dispatch_bg:*` 段、回执行、导出） | 不产生新数据 | 只读兼容，不改 | 不改 |
| hub `delegation-ports` 的 `systemKickoff` | 不改（任务书下发，不是链事件） | 不改 | 不改 |
| 用户级 skill / 插件（`~/.momo-studio/skills`、`plugins`） | 已清查无 bg 引用，不改 | 不改 | 不改 |

四类展示面 checklist（资源目录页、选择器候选、命令引用入口、各编辑器）：本改动不新增资源类型、不改任何注册面，逐类裁定为不改并写明理由。

- [ ] **Step 3: 写 W3「反查」节与 W4「门禁」节**

反查：Step 1 清单里不在上表的点逐个补裁定；差集为空就写「反查差集为空」。
门禁 8 问逐条作答（设计 §10 与附录 A 是答案来源）。第 8 问的验收锚点写明两个场景：存量会话「验收测试1-3」的历史呈现；内置 agent（`pm-agent` + `coder`）组队的会话跑一次完整周期。

- [ ] **Step 4: 验证**

Run: `test -f .omo/feature-matrices/2026-11-24-single-turn-response.md && grep -c "门禁" .omo/feature-matrices/2026-11-24-single-turn-response.md`
Expected: 文件存在，「门禁」节有 8 行答案，「反查」节存在。

---

### Task 2: 等待结果统一为带状态的 resolve

**Files:**
- Modify: `electron/src/main/agent/dispatch-wait.ts`（`waitForTaskReply`、`handleTaskReply`、`resolveCycleInject`、`resolveCycleEnded`、`ChainReceipt`）
- Modify: `electron/src/main/agent/dispatch.ts`（`TaskReplyContent['status']` 与 `VALID_REPLY_STATUSES` 加入 `cancelled`——`parseTaskReply` 是回执状态的闸口，不放行则 `cancelled` 回执在入口被丢弃）
- Modify: `electron/src/main/agent/runtime-entry.ts`（`doExecuteTool` 的 `dispatch:` 分支）
- Test: Create `electron/tests/agent/dispatch-result-shape.test.ts`；Modify `electron/tests/agent/dispatch-wait.test.ts`、`cycle-inject.test.ts`、`wait-chains.test.ts`、`adjudication-routing.test.ts`（凡是断言「失败回执 → reject」的用例）

**Interfaces:**
- Produces（`dispatch-wait.ts`，后续任务全部依赖）:

```ts
export type ReplyStatus = 'completed' | 'failed' | 'needs_input' | 'cancelled' | 'injected' | 'cycle_ended';
export interface DispatchReply { taskId: string; status: ReplyStatus; body: string; toolCallsUsed: number; }
export interface ChainReceipt { status: ReplyStatus; body: string; toolCallsUsed: number; ackSessionId: string; ackAgentUserId: string; }
// waitForTaskReply(...): Promise<DispatchReply>
// completed 与两个控制标记返回 body（completed 末尾追加设计 §6.2 的系统附注，其中的任务链 ID 用 reply.taskId 内插）；其余抛 Error，文案 `子 agent 回复状态 "${status}": ${body}`
export function replyToToolResult(reply: DispatchReply): string;
export function getCachedReceipt(taskId: string): ChainReceipt | undefined;
export function clearCachedReceipt(taskId: string): void;
```

- [ ] **Step 1: 写失败测试**（夹具照 `dispatch-wait.test.ts`；每个用例前调 `__resetCycleStateForTest()`）

```ts
// dispatch-result-shape.test.ts
it('completed 回执 resolve 为带状态的 DispatchReply', async () => {
  const p = registerWaitForTest('t1', 'sess-1'); // 经 dispatch:<slug> 路径注册等待的测试辅助，见 Step 3
  handleTaskReply({ task_id: 't1', status: 'completed', body: '报告正文', tool_calls_used: 4 });
  expect(await p).toEqual({ status: 'completed', body: '报告正文', toolCallsUsed: 4 });
});
it.each(['failed', 'needs_input', 'cancelled'])('%s 回执 resolve 而不是 reject', async (status) => {
  const p = registerWaitForTest('t1', 'sess-1');
  handleTaskReply({ task_id: 't1', status, body: '正文', tool_calls_used: 0 });
  await expect(p).resolves.toMatchObject({ status, body: '正文' });
});
it('replyToToolResult：completed 返回正文加验收附注', () => {
  const out = replyToToolResult({ status: 'completed', body: '报告', toolCallsUsed: 1 });
  expect(out.startsWith('报告')).toBe(true);
  expect(out).toContain('accept_task(taskId)');
  expect(out).toContain('dispatch_followup(taskId');
});
it('replyToToolResult：非成功状态抛错并保留原文案', () => {
  expect(() => replyToToolResult({ status: 'failed', body: '出错', toolCallsUsed: 0 }))
    .toThrow('子 agent 回复状态 "failed": 出错');
});
it.each(['injected', 'cycle_ended'])('控制标记 %s 作为成功结果返回', (status) => {
  expect(replyToToolResult({ status, body: '{"status":"injected"}', toolCallsUsed: 0 })).toContain('status');
});
it('未知状态值：不 resolve、不缓存', async () => {
  const p = registerWaitForTest('t1', 'sess-1');
  handleTaskReply({ task_id: 't1', status: 'mystery', body: 'x' });
  expect(getCachedReceipt('t1')).toBeUndefined();
  await expect(Promise.race([p, new Promise((r) => setTimeout(() => r('pending'), 30))])).resolves.toBe('pending');
});
it('无等待者但属于周期链集的回执进缓存；集外的不进', () => {
  applyCycleContext('sess-1', 1, ['t1']);
  handleTaskReply({ task_id: 't1', status: 'needs_input', body: '裁决材料', tool_calls_used: 0 });
  handleTaskReply({ task_id: 't2', status: 'completed', body: '无关', tool_calls_used: 0 });
  expect(getCachedReceipt('t1')?.body).toBe('裁决材料');
  expect(getCachedReceipt('t2')).toBeUndefined();
});
```

另有三条用例写进同文件，断言如下：`resolveCycleInject` 的 resolve 值 `status` 为 `'injected'` 且 body 含 `pendingChains`；`resolveCycleEnded` 的 `status` 为 `'cycle_ended'`；等待正常返回后 `getCachedReceipt(taskId)` 有值。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-result-shape.test.ts`
Expected: FAIL，`replyToToolResult` / `getCachedReceipt` 未定义。

- [ ] **Step 3: 实现**

- `dispatch-wait.ts`：`PendingReply.resolve` 的值类型改为 `DispatchReply`，每个 resolve 值携带该等待对应的 `taskId`（`injected` / `cycle_ended` 控制标记同样：同一次注入打断的每条等待各自带自己的 taskId）。`handleTaskReply` 对终态回执（`completed` / `failed` / `needs_input` / `cancelled`）一律 resolve 并带 `status`，并照旧发送 `task_reply_ack`（ack 身份取注册时的 entry；主进程靠它知道该回执已被内联消费，不发则所有链都会在队长空闲时被落行）；其余状态值记 warn 后返回。没有等待者匹配的**终态**回执，taskId 在任一 `cycleSessions` 条目的 `taskIds` 里就写入 `chainReceipts`（ack 身份留空串）。每次**终态**等待返回都写入 `chainReceipts`；控制标记（`injected` / `cycle_ended`）不是回执，不入缓存——缓存命中优先级最高，入缓存会让 `wait_chains` 把标记当回执立即返回。导出 `ChainReceipt`、`ReplyStatus`、`DispatchReply`、`replyToToolResult`、`getCachedReceipt`、`clearCachedReceipt`。系统附注原文见设计 §6.2。
- `registerWaitForTest(taskId, ackSessionId)`：测试文件内的辅助函数，用 `executeDispatch` 同款参数调起一次等待（mock 掉派发事件发送），返回等待的 Promise。它只存在于测试文件。
- `runtime-entry.ts` 的 `dispatch:` 分支：`if (reply.status === 'completed' && dispatchInfo) dispatchInfo.toolCallsUsed = reply.toolCallsUsed;` 然后 `return replyToToolResult(reply)`。

- [ ] **Step 4: 跑测试并修既有用例**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-result-shape.test.ts tests/agent/dispatch-wait.test.ts tests/agent/cycle-inject.test.ts tests/agent/wait-chains.test.ts tests/agent/adjudication-routing.test.ts`
Expected: PASS。因 resolve 化而失败的既有用例，把 `rejects.toThrow` 改为断言 resolve 值的 `status`；工具层文案不变。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/dispatch-wait.ts electron/src/main/agent/dispatch.ts electron/src/main/agent/runtime-entry.ts electron/tests/agent
git commit -m "feat(agent): 派发等待统一为带状态的 resolve，等待返回即入回执缓存"
```

---

### Task 3: 撤下后台派发族工具，改写 prompt 与超时文案

**Files:**
- Modify: `electron/src/main/agent/builtin-tools.ts`（`getOrchestrationToolDefs`）
- Modify: `electron/src/main/agent/runtime-entry.ts`（`doExecuteTool` 的 bg / gather / status / cancel 分支、`bgDispatchCallLinks`、工具循环里 `startsWith('dispatch_bg:')` 的跳过条件、相关 import）
- Modify: `electron/src/main/agent/dispatch.ts`（`bg` 字段的类型、构造、映射）
- Modify: `electron/src/main/agent/prompt-hints.ts`（`formatDispatchHint`）
- Modify: `electron/src/main/agent/dispatch-wait.ts`（`armDispatchTimer` 的超时文案）
- Test: Modify `electron/tests/agent/runtime-orchestration-tools.test.ts`、`dispatch-title.test.ts`、`dispatch.test.ts`；Create `electron/tests/agent/prompt-hints-dispatch.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `replyToToolResult`。
- Produces: `getOrchestrationToolDefs(subAgents)` 只返回 `dispatch_followup` 与 `wait_chains` 两个定义（签名不变）。`DispatchContent` 不再有 `bg`。

- [ ] **Step 1: 写失败测试**

```ts
// prompt-hints-dispatch.test.ts（夹具：isLeader=true 且 subAgents 非空的 RuntimeConfig）
it('派发提示不再出现后台派发与自动送达', () => {
  const hint = formatDispatchHint(leaderConfig);
  for (const banned of ['dispatch_bg', 'dispatch_gather', '自动送达', '不必驻留']) expect(hint).not.toContain(banned);
  expect(hint).toContain('回合纪律');
  expect(hint).toContain('wait_chains(taskIds)');
});
// runtime-orchestration-tools.test.ts：替换原 bg / gather / status / cancel 用例
it('编排工具只剩 dispatch_followup 与 wait_chains', () => {
  const names = getOrchestrationToolDefs([reviewer]).map((d) => d.name).sort();
  expect(names).toEqual(['dispatch_followup', 'wait_chains']);
});
```

`dispatch.test.ts` 增一条：`buildDispatchMessage` 的返回 content 没有 `bg` 键。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/prompt-hints-dispatch.test.ts tests/agent/runtime-orchestration-tools.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现**

- 删除四个工具定义与对应路由分支、`bgDispatchCallLinks` 及其回链 patch。工具循环里原 `if (!tc.name.startsWith('dispatch_bg:'))` 的包裹去掉，普通 chip 无条件发送。
- `dispatch_followup` 与 `wait_chains` 的描述改用设计 §6.9 的原文。`formatDispatchHint` 按 §6.9 整段替换，其余段落不动。
- 超时文案（`armDispatchTimer`）改为：`等待子 agent ${subSlug} 回执超时（已等待 ${totalMin} 分钟，期间无有效进度信号）。该任务可能仍在运行或已无响应。可用 wait_chains 继续等待；如确认无响应可重新派发。`
- `runtime-orchestration-tools.test.ts` 删除 bg / gather / status / cancel 的用例，保留并改写工具清单与描述用例；`dispatch-title.test.ts` 删 bg schema 用例。

- [ ] **Step 4: 跑测试**

Run: `cd electron && node scripts/test.mjs tests/agent`
Expected: PASS（`dispatch-bg.test.ts` 测的是执行体本身，此时仍通过）。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent electron/tests/agent
git commit -m "feat(agent): 队长工具面撤下后台派发族，提示词改为回合纪律"
```

---

### Task 4: 周期锚点撤销两处豁免

**Files:**
- Modify: `electron/src/main/agent/router-service.ts`（`routeDispatch` 的锚点门）
- Test: Modify `electron/tests/agent/cycle-dispatch-barrier.test.ts`、`cycle-delivery-retirement.test.ts`

**Interfaces:**
- Produces: 锚点门条件恒为 `roomId !== '' && isSessionLeader(roomId, dispatchFrom)`。后续任务的「追问链在周期内」依赖它。

- [ ] **Step 1: 写失败测试**（夹具照 `cycle-dispatch-barrier.test.ts`）

```ts
it('同周期追问：锚点 taskIds 不重复追加', async () => {
  // 先 routeDispatch(t1)，再以 followup_round:true 重派 t1
  expect(cycleTaskIds(sessionId, 1)).toEqual(['t1']);
});
it('跨周期追问旧链：旧链追加进当前周期', async () => {
  // 周期 1 含 t1 且已闭合；开启周期 2 含 t2；再以 followup_round:true 重派 t1
  expect(cycleTaskIds(sessionId, 2)).toEqual(['t2', 't1']);
});
```

`cycle-delivery-retirement.test.ts` 删掉「bg 逃生口恰一次唤醒」「bg 不进锚点集」两条用例。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-dispatch-barrier.test.ts`
Expected: 第二条 FAIL（`['t2']`）。

- [ ] **Step 3: 实现**：锚点门去掉 `content.followup_round !== true && content.bg !== true &&`。更新门上方注释。

- [ ] **Step 4: 跑测试**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-dispatch-barrier.test.ts tests/agent/cycle-delivery-retirement.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/router-service.ts electron/tests/agent
git commit -m "feat(agent): 周期锚点不再豁免追问轮，跨周期追问的链加入当前周期"
```

---

### Task 5: 回执不唤醒

**Files:**
- Modify: `electron/src/main/agent/router-service.ts`（`deliverChainResult`、`tryDeliver` 及其 7 处调用、`deliverAcceptanceToPm`、`deliverAdjudicationToPm`）
- Test: Modify `electron/tests/agent/dispatch-auto-delivery.test.ts`、`cycle-delivery-retirement.test.ts`、`adjudication-routing.test.ts`、`dispatch-user-stop-receipt.test.ts`、`dispatch-task-user-action-receipt.test.ts`、`electron/tests/task/acceptance-routing.test.ts`、`electron/tests/integration/adjudication-roundtrip.test.ts`、`lane-attribution.test.ts`

**Interfaces:**
- Produces: `private persistUndeliveredReceipts(pmAssignmentId: string): void`（取代 `tryDeliver`）；`private persistChainReceipt(h: DispatchChainHandle): void`（取代 `deliverChainResult`）。`RouterService` 内不再有任何由链事件触发的 `routeUserChat({ systemKickoff: true })`。

- [ ] **Step 1: 写失败测试**（夹具照 `dispatch-auto-delivery.test.ts`）

```ts
it('队长空闲后链终结：落回执行，不唤醒', async () => {
  // 注册一条 isFollowupRound=true 的链并翻为 done（这样它才会被取走处理）；PM runner 空闲
  router.onPmIdle(pmAssignment);
  expect(hasReceiptRow(sessionId, taskId)).toBe(true);
  expect(routeUserChatSpy).not.toHaveBeenCalledWith(expect.objectContaining({ systemKickoff: true }));
});
it('回执行落库失败：不抛、不唤醒', async () => {
  vi.mocked(insertMessage).mockImplementationOnce(() => { throw new Error('db down'); });
  expect(() => router.onPmIdle(pmAssignment)).not.toThrow();
  expect(routeUserChatSpy).not.toHaveBeenCalled();
});
it('裁决注入通道已关：落【需裁决】行，不唤醒', async () => {
  // 链 outcome=needs_input，pmRunner.steer 返回 false
  await router.deliverAdjudicationToPm(chain, adjudication);
  expect(insertMessage).toHaveBeenCalledWith(expect.objectContaining({ taskId, body: expect.stringContaining('【需裁决】') }));
  expect(routeUserChatSpy).not.toHaveBeenCalled();
});
```

其余文件的改法一致：凡断言「落行 + 唤醒」的用例改为断言「行在、`routeUserChat` 未被以 `systemKickoff` 调用」；回执行格式、「被用户停止 / 已被用户取消」标题行、A9 查重、B6 串行化的断言保留。`acceptance-routing` 与 `adjudication-roundtrip` 里闭合后【待验收】【需裁决】唤醒的用例改为不唤醒。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-auto-delivery.test.ts`
Expected: FAIL（`routeUserChat` 被以 `systemKickoff` 调用）。

- [ ] **Step 3: 实现**

- `deliverChainResult` → `persistChainReceipt`：去掉周期门，保留 `hasReceiptRow` 查重；落行并 `pushSessionMessage`；删除末尾的 `routeUserChat`。落库失败只 warn。
- `tryDeliver` → `persistUndeliveredReceipts`，循环体改调 `persistChainReceipt`；全部调用点改名。`delivered` 标记语义不变（取走即标，防重复落行）。
- `deliverAcceptanceToPm`：方法体只留一行 info 日志并返回（不落行、不唤醒）。sink 装配不动，留给 P4 清理。
- `deliverAdjudicationToPm`：steer 注入段不变；兜底段落【需裁决】行（`streamSessionId` 用 `randomUUID()`）并推送，删除 `routeUserChat`。

- [ ] **Step 4: 跑测试**

Run: `cd electron && node scripts/test.mjs tests/agent tests/task tests/integration`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/router-service.ts electron/tests
git commit -m "feat(agent): 链事件不再唤醒队长新回合，未消费的回执只落行"
```

---

### Task 6: `dispatch_followup` 改为阻塞

**Files:**
- Modify: `electron/src/main/agent/dispatch-wait.ts`（`executeFollowup`、`inFlightFollowups`、`__resetBgStateForTest` 里对它的清理）
- Test: Modify `electron/tests/agent/dispatch-followup.test.ts`、`runtime-orchestration-tools.test.ts`（followup 路由用例改为断言阻塞语义）、`electron/tests/integration/orchestration-e2e.test.ts`、`cycle-delivery-retirement.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `waitForTaskReply` 新形状、`replyToToolResult`、`clearCachedReceipt`。
- Produces: `export async function executeFollowup(taskId: string, question: string, config: RuntimeConfig, executionSessionId?: string, pmStreamSessionId?: string, subStreamSessionId?: string, signal?: AbortSignal): Promise<string>`。`runtime-entry.ts` 的调用点补传 `ctx.abortSignal`。

- [ ] **Step 1: 写失败测试**（夹具照 `dispatch-followup.test.ts`）

```ts
it('回复到达前不返回；回复作为返回值回到同一回合', async () => {
  const pending = executeFollowup('t1', '继续', config, 'sess-1', 'pm-1');
  let settled = false;
  void pending.then(() => { settled = true; });
  await new Promise((r) => setTimeout(r, 30));
  expect(settled).toBe(false);
  handleTaskReply({ task_id: 't1', status: 'completed', body: '返工完成', tool_calls_used: 2 });
  await expect(pending).resolves.toContain('返工完成');
  expect(getCachedReceipt('t1')?.status).toBe('completed');
});
it('重派同一条链时清除旧的缓存回执', async () => {
  applyCycleContext('sess-1', 1, ['t1']);
  handleTaskReply({ task_id: 't1', status: 'needs_input', body: '旧裁决', tool_calls_used: 0 });
  const pending = executeFollowup('t1', '决定', config, 'sess-1', 'pm-1');
  expect(getCachedReceipt('t1')).toBeUndefined();
  handleTaskReply({ task_id: 't1', status: 'completed', body: '新回复', tool_calls_used: 1 });
  await pending;
});
it('同链在途：拒绝，文案不再提自动送达', async () => {
  // 先起一个未返回的 executeFollowup
  await expect(executeFollowup('t1', '再问', config, 'sess-1', 'pm-1')).rejects.toThrow('上一轮仍在进行中');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-followup.test.ts`
Expected: FAIL（现实现同步返回送达确认）。

- [ ] **Step 3: 实现**

- 函数改 `async`。校验 b 的在途判定改为 `pendingReplies.has(taskId)`，拒绝文案：`任务链 ${taskId} 上一轮仍在进行中——等待它返回后再追问`。
- 校验通过后：`clearCachedReceipt(taskId)`；**同步**注册 `waitForTaskReply(taskId, sub.slug, config, executionSessionId, resolvedSubStream, signal, sessionCycleCtx(executionSessionId), pmStreamSessionId)`（必须先注册、后 `sendDispatchEvent`）；`await` 后 `return replyToToolResult(reply)`。
- 删除 `inFlightFollowups` 及其全部读写（含 `handleTaskReply` 里的清理与 `__resetBgStateForTest` 的那一行；该函数本身保留，另有 3 个测试文件引用它）。
- `orchestration-e2e.test.ts` 的 followup e2e：原断言「立即返回确认 + 二轮回执经投递落库」改为「阻塞到回复、全程零唤醒」。`cycle-delivery-retirement.test.ts` 的 followup 恒投递用例改为不唤醒。

- [ ] **Step 4: 跑测试**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-followup.test.ts tests/integration/orchestration-e2e.test.ts tests/agent/cycle-delivery-retirement.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent electron/tests
git commit -m "feat(agent): dispatch_followup 改为阻塞，回复回到同一回合"
```

---

### Task 7: `wait_chains` 按周期链集准入

**Files:**
- Modify: `electron/src/main/agent/dispatch-wait.ts`（`executeWaitChains`、`waitEntryFromBg`）
- Test: Modify `electron/tests/agent/wait-chains.test.ts`

**Interfaces:**
- Consumes: Task 2 的缓存 API；`cycleGuardScope(sessionId)`。
- Produces: `executeWaitChains` 签名不变；`WaitChainEntry.status` 类型为 `ReplyStatus`。Review Focus 第 1 条在此承接。

- [ ] **Step 1: 写失败测试**（夹具照 `wait-chains.test.ts`）

```ts
it('周期链集内的在途链可等待，包括上一回合留下的', async () => {
  applyCycleContext('sess-1', 7, ['t-old']);
  const p = executeWaitChains(['t-old'], config, 'sess-1', 'pm-2');
  handleTaskReply({ task_id: 't-old', status: 'completed', body: '旧链结果', tool_calls_used: 3 });
  await expect(p).resolves.toEqual({ done: [{ taskId: 't-old', status: 'completed', body: '旧链结果', toolCallsUsed: 3 }], notes: [expect.stringContaining('accept_task')] });
});
it.each([
  ['不在周期链集', ['t-x'], /不存在/],
])('%s 的链立即返回 note，不注册等待', async (_label, ids, re) => {
  applyCycleContext('sess-1', 7, ['t-old']);
  const p = executeWaitChains(ids as string[], config, 'sess-1', 'pm-2');
  await expect(p).resolves.toMatchObject({ notes: [expect.stringMatching(re as RegExp)] });
  expect(pendingWaitCountForTest()).toBe(0);
});
it('上一回合已出结果的链：命中重放缓存立即返回，不挂起', async () => {
  applyCycleContext('sess-1', 7, ['t-done']);
  cacheReplayReceipts([{ taskId: 't-done', status: 'completed', body: '上一轮的结果', toolCallsUsed: 2 }]); // Task 8 提供的函数，此处先以 it.skip 标记，Task 8 落地后启用
});
it('本回合已返回过结果的链：命中缓存立即返回', async () => { /* 先完成一次 dispatch 等待，再对同链 wait_chains */ });
it('裁决等待中的链：以 needs_input 立即返回', async () => { /* 先缓存一条 needs_input，再 wait_chains */ });
```

`pendingWaitCountForTest()` 是测试辅助：返回 `pendingReplies.size`（在 `dispatch-wait.ts` 导出一个仅供测试的读取函数 `__pendingWaitCountForTest()`）。原文件里借 `executeDispatchBg` 造句柄的两条用例改用前台链构造。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/wait-chains.test.ts`
Expected: FAIL（`t-old` 被判不存在）。

- [ ] **Step 3: 实现**

对每个 taskId 依次判定：缓存命中 → 立即产出条目；`cycleGuardScope(executionSessionId)?.taskIds` 不含它 → note `任务链 ${taskId} 不存在（不在本周期链集内）`；`pendingReplies.has(taskId)` → 保留现有 note；其余注册等待。删除 `bgHandles` 分支与 `waitEntryFromBg`。等待返回的条目带真实 `status`；`completed` 的条目在返回值的 `notes` 里追加一行验收指引（设计 §6.5）。

- [ ] **Step 4: 跑测试**

Run: `cd electron && node scripts/test.mjs tests/agent/wait-chains.test.ts tests/agent/cycle-inject.test.ts`
Expected: PASS（除 Task 8 才启用的那条 `it.skip`）。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/dispatch-wait.ts electron/tests/agent/wait-chains.test.ts
git commit -m "feat(agent): wait_chains 按周期链集准入，不该等的一律立即返回"
```

---

### Task 8: 新回合携带周期语境与已有回执

**Files:**
- Modify: `electron/src/main/agent/dispatch.ts`（新增两个类型）
- Modify: `electron/src/main/agent/cycle-lifecycle.ts`（新增 `buildCycleTurnContext`）
- Modify: `electron/src/main/agent/agent-runner.ts`、`runtime-config.ts`（`TaskConfig.cycleCtx`）
- Modify: `electron/src/main/agent/router-service.ts`（`dispatchChatTask` 填充 `cycleCtx`）
- Modify: `electron/src/main/agent/dispatch-wait.ts`（`cacheReplayReceipts`）
- Modify: `electron/src/main/agent/runtime-entry.ts`（`applyCycleCtxFromTaskConfig`，在 `runTaskChatLoop` 开头调用）
- Test: Create `electron/tests/agent/cycle-turn-start.test.ts`；Modify `wait-chains.test.ts`（启用 Task 7 留下的 `it.skip`）

**Interfaces:**
- Produces:

```ts
// dispatch.ts（主进程与子进程共用的载荷定义模块）
export interface CycleReplayReceipt { taskId: string; status: 'completed' | 'failed' | 'needs_input' | 'cancelled'; body: string; toolCallsUsed: number; }
export interface CycleTurnContext { cycleNo: number; taskIds: string[]; receipts: CycleReplayReceipt[]; }
// TaskConfig（两处 interface 同步）
cycleCtx?: CycleTurnContext;
// cycle-lifecycle.ts：会话无未闭合周期时返回 undefined
export function buildCycleTurnContext(sessionId: string): CycleTurnContext | undefined;
// dispatch-wait.ts：把重放的回执写入 chainReceipts，不发 ack
export function cacheReplayReceipts(receipts: CycleReplayReceipt[]): void;
// runtime-entry.ts
export function applyCycleCtxFromTaskConfig(cfg: TaskConfig): void;
```

- [ ] **Step 1: 写失败测试**

```ts
// cycle-turn-start.test.ts（夹具照 cycle-lifecycle.test.ts）
it('无未闭合周期：不产生 cycleCtx', () => {
  expect(buildCycleTurnContext('sess-1')).toBeUndefined();
});
it('有未闭合周期：带周期号、链集与非在途链的回执', () => {
  // 周期 2 含 t-done（done，已 ack）、t-run（in_flight）、t-ask（in_flight + needs_input）
  expect(buildCycleTurnContext('sess-1')).toEqual({
    cycleNo: 2,
    taskIds: ['t-done', 't-run', 't-ask'],
    receipts: [
      { taskId: 't-done', status: 'completed', body: '结果', toolCallsUsed: 5 },
      { taskId: 't-ask', status: 'needs_input', body: '裁决材料', toolCallsUsed: 1 },
    ],
  });
});
it('上一回合异常结束、周期未闭合：新回合的 task-config 仍带 cycleCtx', async () => {
  // mock runner.executeTask 捕获 TaskConfig
  await router.routeUserChat({ sessionId, assignmentId: leader, body: '继续', streamSessionId: 'pm-9' });
  expect(capturedTaskConfig.cycleCtx?.cycleNo).toBe(2);
});
it('cacheReplayReceipts 写入缓存且不触发 ack', () => {
  cacheReplayReceipts([{ taskId: 't-done', status: 'completed', body: '结果', toolCallsUsed: 5 }]);
  expect(getCachedReceipt('t-done')?.body).toBe('结果');
  expect(processSendSpy).not.toHaveBeenCalled();
});
it('applyCycleCtxFromTaskConfig：应用周期语境并缓存回执；缺字段时 no-op', () => {
  applyCycleCtxFromTaskConfig({ executionSessionId: 'sess-1', cycleCtx: { cycleNo: 2, taskIds: ['t-done'], receipts: [{ taskId: 't-done', status: 'completed', body: '结果', toolCallsUsed: 5 }] } } as TaskConfig);
  expect(sessionCycleCtx('sess-1')).toEqual({ cycleNo: 2 });
  applyCycleCtxFromTaskConfig({ executionSessionId: 'sess-2' } as TaskConfig); // 不抛
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-turn-start.test.ts`
Expected: FAIL，函数未定义。

- [ ] **Step 3: 实现**

- `buildCycleTurnContext`：`hasOpenCycle` 不 open → `undefined`。否则 `taskIds` = 锚点链集 ∩ registry 在册链（裁定 R17：丢失链〔cap 驱逐或崩溃重启后 registry 无记录〕不进集——它们没有生产者也没有回执可重放，wait_chains 对它们应立即拒绝而非挂到无超时的等待；守卫侧以锚点为权威，仍会把这类链引导到 accept / reject 路径）；逐链查 `dispatchRegistry.get`：`in_flight` 且 `outcome !== 'needs_input'` 的跳过；其余生成回执，`status` 取 `cancelled`（链已取消）、`needs_input`、否则 `chain.outcome ?? 'completed'`。**已消费的也重放**（设计 §6.7）。
- `dispatchChatTask` 构造 `TaskConfig` 时写入 `...(buildCycleTurnContext(input.sessionId) ? { cycleCtx } : {})`。
- `cacheReplayReceipts`：逐条 `chainReceipts.set(taskId, { ...receipt, ackSessionId: '', ackAgentUserId: '' })`，走 `enforceWaitReceiptsCap`。
- `applyCycleCtxFromTaskConfig(cfg)`：有 `cycleCtx` 且 `executionSessionId` 非空时，先 `applyCycleContext(sessionId, cycleNo, taskIds)`，再 `cacheReplayReceipts(receipts)`。`runTaskChatLoop` 在首次 LLM 请求之前调用它。
- 启用 `wait-chains.test.ts` 里 Task 7 留下的那条用例，断言 `done[0].body === '上一轮的结果'` 且 `__pendingWaitCountForTest() === 0`。

- [ ] **Step 4: 跑测试与类型检查**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-turn-start.test.ts tests/agent/wait-chains.test.ts tests/agent/router-service.test.ts && cd .. && npx pnpm@9.0.0 typecheck`
Expected: PASS；typecheck 两个 workspace 均 0 错误。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent electron/tests/agent
git commit -m "feat(agent): 新回合随 task-config 携带周期语境与已有回执"
```

---

### Task 9: 守卫接通「队长主动升级」

**Files:**
- Modify: `electron/src/main/agent/cycle-guard.ts`（`listUndecidedCycleChains`、`buildGuardInstruction`）
- Modify: `electron/src/main/agent/router-service.ts`（`routeDispatch` 里 `notifyCycleContext` 的快照收敛为「锚点链集 ∩ registry 在册链」——裁定 R18：不收敛则丢失链经这条通道重新进集，R17 堵住的 wait_chains 挂起可复发）
- Modify: `electron/src/main/agent/cycle-lifecycle.ts`（`buildCycleTurnContext` 一处注释「守卫不受影响」改准确：全丢失边界下守卫发火门会随空集静默关闭）
- Test: Modify `electron/tests/agent/cycle-closing-guard.test.ts`、`electron/tests/integration/cycle-closing-roundtrip.test.ts`；Create `electron/tests/agent/cycle-snapshot-convergence.test.ts`

**Interfaces:**
- Produces: `export function hasOpenLeaderQuestion(taskId: string, cycleNo: number): boolean`。

- [ ] **Step 1: 写失败测试**（夹具照 `cycle-closing-guard.test.ts`）

```ts
it('队长已就该链向用户提问：判为已表态并登记问题包', () => {
  // 周期 1 含 t1，链 in_flight；插入一条 human_requests：kind='question'、待答复、payloadJson.cycleRef.cycleNo=1、task_id=t1
  expect(listUndecidedCycleChains('sess-1', 1)).toEqual([]);
  expect(listCycleEscalations('sess-1', 1)[0]).toMatchObject({ taskId: 't1', source: 'leader' });
});
it('提问属于别的周期，或已经答复：不算已表态', () => { /* 两条数据各断言一次 still undecided */ });
it('拦截指令按处置方式分组', () => {
  const text = buildGuardInstruction([
    { taskId: 'a', state: 'in_flight' },
    { taskId: 'b', state: 'waiting_leader' },
    { taskId: 'c', state: 'submitted' },
  ]);
  expect(text).toContain('需恢复等待');
  expect(text).toContain('待你裁决');
  expect(text).toContain('已提交待验收');
  expect(text.indexOf('需恢复等待')).toBeLessThan(text.indexOf('待你裁决'));
  expect(text).not.toContain('确认中断');
});
```

`cycle-closing-roundtrip.test.ts`：场景③（没有提问的未决链被拦 3 次后升级闭合）保持；新增「队长 `request_human(relatedTaskId)` 后守卫放行、周期自然闭合、verdict 为 `escalated`」。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-closing-guard.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现**

- `hasOpenLeaderQuestion`：`listByTask(taskId)`（`human-requests-repo.ts`）里存在 `kind === 'question'`、待答复（与 `listPendingBySession` 同一判定）、`JSON.parse(payloadJson)?.cycleRef?.cycleNo === cycleNo` 的行。
- `listUndecidedCycleChains` 在「问题包登记表命中」一步之后增加：`hasOpenLeaderQuestion` 为真 → `registerCycleEscalation(taskId, { sessionId, cycleNo, source: 'leader', note: '队长已代问用户，等待答复' })` 并 `continue`。
- `buildGuardInstruction` 输出三组：「需恢复等待（用 wait_chains）」「待你裁决（用 dispatch_followup 下达并等待结果）」「已提交待验收（accept_task / reject_task）」，固定按此顺序；删除「确认中断」。
- **裁定 R18**：`routeDispatch` 里 `notifyCycleContext` 下发的快照（现取 `cycleTaskIds(roomId, cycleNo)` 锚点全量）收敛为「锚点链集 ∩ registry 在册链」，与 `buildCycleTurnContext` 同一口径；新测试文件 `cycle-snapshot-convergence.test.ts` 锁两点：派发新链后下发的快照含该链、不含 registry 无记录的丢失链。

- [ ] **Step 4: 跑测试**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-closing-guard.test.ts tests/agent/cycle-summary.test.ts tests/integration/cycle-closing-roundtrip.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/cycle-guard.ts electron/tests
git commit -m "feat(agent): 守卫承认队长登记的问题包，拦截指令按处置方式分组"
```

---

### Task 10: 人工答复改为注入分流

**Files:**
- Modify: `electron/src/main/task/human-answer-inject.ts`
- Modify: 全部调用点（`grep -rn "sendSystemKickoffMessage" electron/src electron/tests`）
- Test: Modify 调用 `sendSystemKickoffMessage` 的既有用例；新增用例写在 `electron/tests/task/human-answer-inject.test.ts`（不存在则创建）

**Interfaces:**
- Produces: `export function deliverHumanAnswer(sessionId: string, body: string, metaJson?: string): void`（取代 `sendSystemKickoffMessage`，参数不变）。re-export 的 `HumanAnswerInput`、`humanAnswerBody` 不动。

- [ ] **Step 1: 写失败测试**

```ts
it('队长回合存续：经注入分流，不开新回合', () => {
  // 车道里是队长的活跃流；router 为 mock
  deliverHumanAnswer('sess-1', '答复内容');
  expect(router.routeUserChat).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1', body: '答复内容' }));
  expect(router.routeUserChat).not.toHaveBeenCalledWith(expect.objectContaining({ systemKickoff: true }));
});
it('无 RouterService 或会话无队长：只落行，不抛', () => {
  expect(() => deliverHumanAnswer('sess-x', '答复')).not.toThrow();
});
```

`routeUserChat` 自身的分流（周期注入、steer、回落新回合）由既有 `router-steer.test.ts` / `router-service.test.ts` 覆盖，本任务不重测。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/human-answer-inject.test.ts`
Expected: FAIL，函数未定义。

- [ ] **Step 3: 实现**：函数改名；`routeUserChat` 调用去掉 `systemKickoff: true`。更新文件头注释（不再是「无条件唤醒」）与全部调用点。

- [ ] **Step 4: 跑测试**

Run: `cd electron && node scripts/test.mjs tests/task tests/agent tests/im`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src electron/tests
git commit -m "feat(task): 人工答复走注入分流，队长回合存续时不再并发第二个回合"
```

---

### Task 11: 用户停掉的链以 `cancelled` 回执回到队长

**Files:**
- Modify: `electron/src/main/agent/router-service.ts`（`routeTaskReply` 的转发处、`settleChainsOnAgentStop`、`settleChainForTaskUserAction`）
- Test: Create `electron/tests/agent/dispatch-cancelled-receipt.test.ts`；Modify `dispatch-user-stop-receipt.test.ts`、`dispatch-task-user-action-receipt.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `cancelled` 状态。
- Produces: `private toPmReceipt(h: DispatchChainHandle, fallback: TaskReplyNotification): TaskReplyNotification`——链已取消或带 `userStopped` 时返回 `cancelled` 回执，否则原样返回 `fallback`。

- [ ] **Step 1: 写失败测试**

```ts
it.each([
  [undefined, '停止'], ['task-cancelled', '取消'], ['task-paused', '暂停'],
])('用户动作 kind=%s：队长收到 cancelled 与不重派指示', (kind, verb) => {
  // 链 status='cancelled'、userStopped=true、userStopKind=kind；PM runner 的 notifyTaskReply 为 spy
  expect(notifyTaskReplySpy).toHaveBeenCalledWith({ taskId, status: 'cancelled', body: `【系统回执】该子 agent 已被用户${verb}。不要重新派发这条链，等用户指示后再处理。`, toolCallsUsed: 0 });
});
it('回执先于取消到达：以注册表为准，仍发 cancelled', () => { /* 子 agent 回 status=completed，而链已 cancelled */ });
it('正常终结的链：原样转发', () => { /* 链 done，无 userStopped → spy 收到原子 agent 的回执 */ });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-cancelled-receipt.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现**：`grep -n "notifyTaskReply(" electron/src/main/agent/router-service.ts` 的每一处（目标三处）改经 `toPmReceipt`。`userStopKind` 缺省时用「停止」。两份既有回执测试补一条断言：队长侧收到的是 `cancelled`。

- [ ] **Step 4: 跑测试**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-cancelled-receipt.test.ts tests/agent/dispatch-user-stop-receipt.test.ts tests/agent/dispatch-task-user-action-receipt.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/router-service.ts electron/tests/agent
git commit -m "feat(agent): 用户停掉的链以 cancelled 回执回到队长，避免被立刻重派"
```

---

### Task 12: 预算耗尽的收尾统一为待续期

**Files:**
- Modify: `electron/src/main/agent/runtime-entry.ts`（`runChatLoop` 终局块里 `sendEndChunk({ type: 'end', streamSessionId, finishReason: 'stop' })`）
- Test: Modify `electron/tests/agent/runtime-entry-turn-reconcile.test.ts`（或同目录里覆盖终局块的既有文件；用 `grep -rln "finishReason: 'stop'" electron/tests/agent` 定位）

**Interfaces:**
- Produces: 终局块的 `finishReason` 为 `budgetRemaining <= 0 ? 'budget_exhausted' : 'stop'`。下游（`stream-relay` 的 `reason: 'budget_exhausted'`、renderer 的 `awaiting_renewal`）走既有路径，不改。

- [ ] **Step 1: 写失败测试**

```ts
it.each([[0, 'stop'], [-1, 'budget_exhausted'], [1, 'stop']])('剩余预算 %i → finishReason 为 %s', (remaining, reason) => {
  // 0 = 配置「禁用工具」档（maxToolCalls: 0）——预算从未启用，不是耗尽（裁定 R21）
  // -1 = 初始 1 被回执追扣到负——真耗尽；1 = 正常
  expect(sendEndChunkSpy).toHaveBeenCalledWith(expect.objectContaining({ finishReason: reason }));
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs <Step 1 定位到的测试文件>`
Expected: `0` 与 `-1` 两条 FAIL。

- [ ] **Step 3: 实现**：终局块的 `finishReason` 为 `budgetRemaining <= 0 && maxToolCalls !== 0 ? 'budget_exhausted' : 'stop'`（`maxToolCalls=0` 是「禁用工具」档——预算从未启用不是耗尽，且该档全程无追扣判别安全）。在其上方注释写明设计 §6.10 的理由（预算扣完后模型没有工具可用，收尾不是「做完了」）。

- [ ] **Step 4: 跑测试**

Run: `cd electron && node scripts/test.mjs tests/agent/budget-exhausted-outcome.test.ts tests/agent/stream-relay-budget-reason.test.ts <Step 1 定位到的测试文件>`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/runtime-entry.ts electron/tests/agent
git commit -m "feat(agent): 预算耗尽的回合一律以待续期收尾"
```

---

### Task 13: 端到端回归锁与全量验证

**Files:**
- Modify: `electron/tests/integration/cycle-sync-roundtrip.test.ts`
- Test: 同上

**Interfaces:**
- Consumes: Task 1–12 全部。

- [ ] **Step 1: 加强既有 e2e**

在「并行挂起一次聚合」用例里补三条断言：

```ts
expect(routeUserChatKickoffCount()).toBe(0); // 全程没有以 systemKickoff 调用 routeUserChat
expect(topLevelLeaderRows(sessionId)).toHaveLength(1); // 用户没有补充消息：队长只有一条顶层消息行
expect(insertMessageRowsWithTaskPrefix(sessionId, '【待验收】')).toHaveLength(0); // 周期内不产生待验收行
```

三个辅助函数写在该测试文件里，取数方式与同文件既有断言一致。

- [ ] **Step 2: 全量测试与类型检查**

Run: `cd /Users/stbearangel/dev/AiProject/moo-studio/.worktrees/dispatch-scheduling-p1 && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 test`
Expected: 两个 workspace 类型检查 0 错误；全量测试全绿。若有 vitest 非正常退出（exit 139 / 137），按 AGENTS.md 陷阱表清理孤儿 worker 后重跑。

- [ ] **Step 3: 矩阵回填**

在 `.omo/feature-matrices/2026-11-24-single-turn-response.md` 的「验收回填」节，给本计划涉及的行填上证据（测试名）。

- [ ] **Step 4: 提交**

```bash
git add electron/tests/integration/cycle-sync-roundtrip.test.ts
git commit -m "test(agent): 周期同步 e2e 锁定零唤醒、单回合、无待验收行"
```
