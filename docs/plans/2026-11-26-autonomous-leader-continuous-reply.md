# 自主主 agent 实施计划（派发不等待 · 攒齐再叫 · 连续回复框）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 主 agent 派发后不被挂起，子 agent 的结果攒齐后叫起它一次，连续的回复在界面上合成一个带外框的整体。

**Architecture:** 子进程侧 `dispatch` / `dispatch_followup` 立即返回，不再注册等待；主进程在链落定时即时落回执行，经每会话一条投递队列按「忙则注入、闲则攒齐再叫」送达；回合结束守卫退役，周期闭合挂到主 agent 的空闲边沿；渲染层把同一 agent 的连续行与回执行归成回复组，套描边浅底外框。

**Tech Stack:** Electron 主进程（TypeScript / CommonJS / Node 24）、React 渲染层、SQLite `messages` 表、vitest。

**Spec:** `docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md`（main `18a0d256`）
**消费面矩阵：** `.omo/feature-matrices/2026-11-26-autonomous-leader.md`（W1–W4 已完成，W5 实施期回填）
**预览定值来源：** `.omo/previews/agent-reply-continuity.html`（方案二 + 描边浅底外框）

## Global Constraints

- Node 24（`nvm use 24`）。
- 测试命令：electron `cd electron && node scripts/test.mjs <文件>`（**不写 `run` 前缀**）；渲染层 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`。
- 类型检查：根目录 `npx pnpm@9.0.0 typecheck`（双 workspace），每个任务结束前必须通过。
- TypeScript strict：禁 `any`、`@ts-ignore`、`as any`。注释与文档一律中文。
- Conventional Commits；**不动版本号**。
- 线协议字段两端同一个 commit 修改并补形状锁（设计 §8）。
- 改名或删除前，grep 范围必须包含 `electron/tests`。
- 渲染层只用语义 token 与 lucide 图标（16px、描边 1.75）；外框与回执行的定值以设计 §7.2 / §7.3 为准。
- 面向模型与用户的文案逐字取自设计（§6.2 / §6.3 / §6.7 / §7.4 / §7.5 / §6.10）。
- 不修改 `AGENTS.md`（用户有在途修改）；`CHANGELOG.md` 只加条目。
- 集成测试（`electron/tests/integration/cycle-*`、`orchestration-e2e`、`task-reply-return-chain`、`adjudication-roundtrip`、`lane-attribution`）跨主进程与子进程两侧，在 Task 12 之前处于**预期失败**状态，由 Task 12 统一改写；Task 1–11 的验证步骤不包含它们。

## Review Focus

1. **快速会话（单 agent、无派发工具）与无周期会话**：同步占道不能把先后到达的两条用户消息吞掉或错误串成注入。——Task 2 的测试。
2. **主 agent 在忙时收到失败或需裁决的回执**：立即注入，不进待发集合。——Task 5 的测试。
3. **叫起回合里主 agent 又派了新活然后收工**：周期保持进行中，新链结果回来再次叫起，旧回执不重复投递。——Task 5 的测试。
4. **叫起时主 agent 的运行时不在位**：自动拉起，这次叫起不丢。——Task 5 的测试。
5. **同一个主 agent 同时带着两个会话**：一个会话的在途数与待发集合不影响另一个。——Task 5 的测试。

---

## 阶段 A · 主进程地基

### Task 1: 回执行落库统一与历史重建回归锁

链落定时即时落回执行；回执行不带流 id、带结构化标记、按轮次去重。先写一条会红的测试复现「今天的回执行被历史重建丢弃」。

**Files:**
- Create: `electron/src/main/agent/receipt-meta.ts`
- Modify: `electron/src/main/storage/messages/repo.ts:277-288`（`hasReceiptRow`）
- Modify: `electron/src/main/agent/router-service.ts`（`persistChainReceipt` :1761-1805、`applyRegistryReply` :1572-1597、`deliverAdjudicationToPm` :1822-1878、`routeDispatch` :924-932 的补落分支）
- Test: `electron/tests/agent/dispatch-receipt-row.test.ts`（新）、`electron/tests/agent/turn-reconstructor.test.ts`、`electron/tests/agent/session-context-reconstructor.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // receipt-meta.ts
  export type ReceiptStatus = 'completed' | 'failed' | 'needs_input' | 'cancelled';
  export interface ReceiptMeta { kind: 'receipt'; taskId: string; round: number; status: ReceiptStatus }
  export function buildReceiptMeta(meta: ReceiptMeta): string;        // JSON，键序固定为 kind, taskId, round, status
  export function receiptKey(taskId: string, round: number): string;  // `${taskId}#${round}`
  // repo.ts
  export function hasReceiptRow(sessionId: string, taskId: string, round?: number): boolean;
  ```

- [ ] **Step 1: 写会红的测试** `electron/tests/agent/dispatch-receipt-row.test.ts`（夹具沿用 `dispatch-cancelled-receipt.test.ts` 的注册链 + `routeEvent(task_reply)` 写法）

  ```ts
  it('链落定即落回执行，不等主 agent 空闲', () => {
    registerChain({ taskId: 't-1', pmAssignmentId: 'pm-1', sessionId: 'sess-1' });
    setRunnerBusy('pm-1', true);
    settleViaReply('t-1', 'completed', '做完了');
    expect(hasReceiptRow('sess-1', 't-1')).toBe(true);
  });

  it('回执行不带流 id，带结构化标记', () => {
    const row = latestReceiptRow('sess-1', 't-1');
    expect(row.streamSessionId).toBeNull();
    expect(JSON.parse(row.contextJson!)).toEqual({ kind: 'receipt', taskId: 't-1', round: 1, status: 'completed' });
  });

  it('追问轮每轮各落一行', () => {
    settleRound('t-1', 1); registerFollowup('t-1'); settleRound('t-1', 2);
    expect(hasReceiptRow('sess-1', 't-1', 1)).toBe(true);
    expect(hasReceiptRow('sess-1', 't-1', 2)).toBe(true);
  });

  it('完成类正文含验收指引', () => {
    expect(latestReceiptRow('sess-1', 't-1').body).toContain(`accept_task(t-1)`);
    expect(latestReceiptRow('sess-1', 't-1').body).toContain(`reject_task(t-1, reason)`);
  });

  it('需裁决落回执行，不再产生【需裁决】里程碑行', () => {
    settleViaReply('t-2', 'needs_input', adjudicationBody('选哪个方案'));
    expect(JSON.parse(latestReceiptRow('sess-1', 't-2').contextJson!).status).toBe('needs_input');
    expect(latestReceiptRow('sess-1', 't-2').body).toContain('选哪个方案');
    expect(countRows('sess-1', (r) => r.body.startsWith('【需裁决】'))).toBe(0);
  });

  it('旧回执行（无标记）按第 1 轮参与去重', () => {
    insertLegacyReceiptRow('sess-1', 't-3');   // sender=system、带流 id、无 context_json
    expect(hasReceiptRow('sess-1', 't-3', 1)).toBe(true);
    expect(hasReceiptRow('sess-1', 't-3', 2)).toBe(false);
  });
  ```

- [ ] **Step 2: 写会红的历史重建测试** `electron/tests/agent/turn-reconstructor.test.ts`

  ```ts
  it('回执行作为用户轮进入后续回合的重建上下文', () => {
    insertReceiptRow('sess-r', 't-9', '【dispatch 回执自动送达】任务链 t-9（第 1 轮）已完成。--- 回执正文 ---\n结果 A\n--- 回执结束 ---');
    const ctx = rebuildSessionContext('sess-r', { limitTurns: 20, excludeTrailingOwnerRow: false });
    expect(ctx.messages).toContainEqual({ role: 'user', content: expect.stringContaining('结果 A') });
  });
  ```
  `insertReceiptRow` 是测试内的小夹具，按 Step 3 的行形状落库（不带流 id）。

- [ ] **Step 3: 跑测试确认失败**

  Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-receipt-row.test.ts` 与 `tests/agent/turn-reconstructor.test.ts`
  Expected: FAIL——`hasReceiptRow` 不接受第三参 / 行带了流 id / 重建结果里没有回执行。

- [ ] **Step 4: 实现**

  - `receipt-meta.ts` 按 Interfaces 落实。
  - `hasReceiptRow`：传了 `round` 时追加条件 `COALESCE(json_extract(context_json, '$.round'), 1) = ?`；不传时行为不变。
  - `persistChainReceipt(h)`：任何落定形态都可调用。状态取法——`h.userStopped === true || h.status === 'cancelled'` → `cancelled`，否则 `h.outcome`。去重键带 `h.round`。`insertMessage` 不传 `streamSessionId`，传 `contextJson: buildReceiptMeta({ kind: 'receipt', taskId: h.taskId, round: h.round, status })`。正文：
    - 标题行与「回执正文」包裹沿用今天；完成的尾句改为 `该子 agent 已提交交付，等待你验收：通过用 accept_task(${taskId})；打回用 reject_task(${taskId}, reason)，打回后用 dispatch_followup(${taskId}, …) 下达返工要求。`
    - 需裁决：沿用今天 `deliverAdjudicationToPm` 的正文模板（标题、问题、候选方案、下达方式）。
    - 被用户停止 / 取消 / 暂停：沿用今天的标题分支。
  - `applyRegistryReply`：`settle` 之后对完成与失败立即 `persistChainReceipt(handle)`；需裁决分支改为「落回执行 + 保留今天的 steer 直投」，删除 `deliverAdjudicationToPm` 里「流不在场时落【需裁决】行」的兜底。
  - `routeDispatch` 里「链复用前补落上一轮未落行回执」的分支随「即时落行」退役。

- [ ] **Step 5: 跑测试确认通过**

  Run: 同 Step 3，加 `tests/agent/dispatch-cancelled-receipt.test.ts`、`tests/agent/dispatch-task-user-action-receipt.test.ts`、`tests/agent/dispatch-user-stop-receipt.test.ts`、`tests/agent/adjudication-routing.test.ts`、`tests/agent/cycle-delivery-retirement.test.ts`
  Expected: PASS。`dispatch-cancelled-receipt`、`dispatch-task-user-action-receipt`、`dispatch-user-stop-receipt`、`adjudication-routing`、`cycle-delivery-retirement` 这五个文件里断言「回执行带流 id」「【需裁决】里程碑行」的用例按新行形状改写；其余保留。

- [ ] **Step 6: 类型检查并提交**

  Run: `npx pnpm@9.0.0 typecheck` → 双 workspace 通过。
  ```bash
  git add electron/src/main/agent/receipt-meta.ts electron/src/main/storage/messages/repo.ts electron/src/main/agent/router-service.ts electron/tests/agent/dispatch-receipt-row.test.ts electron/tests/agent/turn-reconstructor.test.ts
  git commit -m "feat(agent): 回执行即时落库、带结构化标记并进入主 agent 历史"
  ```

### Task 2: 会话车道同步占道

主 agent 的回合入口在派发前先登记车道，挡住两个入口前后脚各开一个回合。kickoff 的既有覆盖语义不变。

**Files:**
- Modify: `electron/src/main/agent/session-lane.ts`
- Modify: `electron/src/main/agent/router-service.ts`（`routeUserChat` :433-451、`dispatchChatTask` :457-513）
- Test: `electron/tests/agent/session-lane-claim.test.ts`（新）、`electron/tests/agent/session-lane.test.ts`、`electron/tests/agent/router-steer.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // session-lane.ts
  /** 该会话已有车道条目或占道标记 → null；否则登记占道并返回释放函数 */
  export function tryClaimLane(sessionId: string, assignmentId: string): (() => void) | null;
  /** 等到该会话上本 agent 的车道完成登记，或占道被释放 */
  export function whenLaneRegistered(sessionId: string, assignmentId: string): Promise<void>;
  /** 车道登记完成的监听（Task 5 的 RouterService 订阅） */
  export function onLaneRegistered(listener: (sessionId: string, entry: LaneEntry) => void): () => void;
  ```
- 规则：`registerLane`（任何调用方，含 `task/resume.ts:452` 与 kickoff）清除该会话的占道标记、resolve 全部等待方、通知监听方。释放函数同样清除标记并 resolve 等待方。

- [ ] **Step 1: 写会红的测试** `electron/tests/agent/session-lane-claim.test.ts`（RouterService 夹具沿用 `router-steer.test.ts`）

  ```ts
  it('两条用户消息前后脚到达只开一个回合', async () => {
    const runner = mockRunner({ executeTask: () => nextTick(), busy: false });
    const p1 = router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '第一条' });
    const p2 = router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '第二条' });
    await Promise.all([p1, p2]);
    expect(runner.executeTask).toHaveBeenCalledTimes(1);
    // 第二条等车道登记完成后注入第一回合（此时 steer 还是 5 个参数）
    expect(runner.steer).toHaveBeenCalledWith(runner.lastStreamSessionId, '第二条', undefined, undefined, undefined);
  });

  it('占道在派发失败时释放', async () => {
    const runner = mockRunner({ executeTask: () => Promise.reject(new Error('启动失败')) });
    await router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '一' }).catch(() => undefined);
    await router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '二' }).catch(() => undefined);
    expect(runner.executeTask).toHaveBeenCalledTimes(2);
  });

  it('无周期的单 agent 会话：第一回合结束后第二条消息照常开新回合', async () => {
    const runner = mockRunner({ executeTask: async () => undefined });
    await router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '一' });
    clearLaneIfMatch('s', runner.lastStreamSessionId);     // 模拟第一回合收尾
    await router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '二' });
    expect(runner.executeTask).toHaveBeenCalledTimes(2);
  });

  it('registerLane 唤醒等待方并清除占道', async () => {
    const release = tryClaimLane('s', 'a');
    expect(release).not.toBeNull();
    expect(tryClaimLane('s', 'a')).toBeNull();
    const waiting = whenLaneRegistered('s', 'a');
    registerLane('s', { taskId: null, streamSessionId: 'ssi', assignmentId: 'a' });
    await waiting;
    expect(tryClaimLane('s', 'a')).toBeNull();   // 车道已登记，仍不可再占
  });
  ```

- [ ] **Step 2: 跑测试确认失败**

  Run: `cd electron && node scripts/test.mjs tests/agent/session-lane-claim.test.ts`
  Expected: FAIL——`tryClaimLane` 未导出 / `executeTask` 被调用两次。

- [ ] **Step 3: 实现**

  - `session-lane.ts`：占道标记表（会话 → assignmentId）、等待方队列、监听方列表；`registerLane` 末尾清标记、resolve、通知。
  - `routeUserChat`：周期进行中的 8 秒合批分支保持在前不动。其后对**非 kickoff** 输入走「占道循环」——`tryClaimLane` 成功 → 带释放函数调 `dispatchChatTask`（成功由 `registerLane` 清标记，抛错则释放后原样抛出）；失败 → 若 `getLane(sessionId)?.assignmentId === 输入的 assignmentId` 且 `runner.steer(...)` 成功则返回，否则 `await whenLaneRegistered(...)` 后重试，最多 3 次，仍失败回落到今天的行为（直接派发）。kickoff 路径不占道。

- [ ] **Step 4: 跑测试确认通过**

  Run: `cd electron && node scripts/test.mjs tests/agent/session-lane-claim.test.ts`、`tests/agent/session-lane.test.ts`、`tests/agent/router-steer.test.ts`、`tests/agent/router-context.test.ts`、`tests/agent/cycle-inject.test.ts`、`tests/task/human-answer-inject.test.ts`、`tests/task/resume.test.ts`
  Expected: PASS（后四个文件零改动或仅夹具适配）。

- [ ] **Step 5: 类型检查并提交**

  ```bash
  git add electron/src/main/agent/session-lane.ts electron/src/main/agent/router-service.ts electron/tests/agent/session-lane-claim.test.ts
  git commit -m "feat(agent): 会话车道同步占道，主 agent 回合入口串行"
  ```

---

## 阶段 B · 子进程侧

### Task 3: 派发与追问不等待，派发结果状态 `dispatched`

**Files:**
- Modify: `electron/src/main/agent/dispatch-wait.ts`（`executeDispatch` :805-862、`executeFollowup` :926-1043、`replyToToolResult` :1226-1230、`handleTaskReply` :1193 附近）
- Modify: `electron/src/main/agent/runtime-entry.ts`（`doExecuteTool` 派发分支 :2868-2914、`execDispatchCall` :1485-1497）
- Modify: `electron/src/main/agent/stream-chunk.ts:98`
- Modify: `electron/src/main/im/export-aggregator.ts`（:21 状态联合、:111-112、:169-180 收敛，以及派发状态的导出文案表）
- Modify: `renderer/src/lib/stream-aggregator.ts`（:42 状态联合、:196-205）
- Modify: `renderer/src/lib/sub-agent-entry.ts`（`isEntryInFlight` :52、`FALLBACK_VISUAL` :119）
- Test: `electron/tests/agent/dispatch-wait.test.ts`、`dispatch-result-shape.test.ts`、`dispatch-followup.test.ts`、`dispatch-parallel.test.ts`、`dispatch-session-boundary.test.ts`、`runtime-orchestration-tools.test.ts`、`runtime-stream.test.ts`、`runtime-task-driven.test.ts`、`cycle-dispatch-barrier.test.ts`、`electron/tests/im/export-aggregator.test.ts`、`renderer/src/lib/stream-aggregator.test.ts`、`renderer/src/lib/sub-agent-entry.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // dispatch-wait.ts
  export function dispatchAckText(taskId: string, subName: string): string;
  export function followupAckText(taskId: string): string;
  export function executeDispatch(/* 参数不变 */): Promise<{ taskId: string; subName: string }>;   // 立即返回
  export function executeFollowup(/* 参数不变 */): Promise<string>;                                // 立即返回
  export function markLocalInFlight(taskId: string): void;
  export function clearLocalInFlight(taskId: string): void;
  export function __localInFlightForTest(): string[];
  // stream-chunk.ts
  subStatus?: 'completed' | 'failed' | 'timeout' | 'dispatched';
  ```
- 文案（设计 §6.2）：
  - `dispatchAckText`：`已派出：${taskId}（${subName}）。结果回来后系统会自动通知你，你不必在这里等。该子 agent 提交后需要你验收（accept_task / reject_task）。`
  - `followupAckText`：`已发出追问：${taskId}。回复到达后系统会自动通知你。`
- `AggregatedDispatch['status']` 新增 `'dispatched'`（非终态）。回落表新增 `dispatched: { icon: 'loader', label: '执行中', tone: 'warning' }`。

- [ ] **Step 1: 改写子进程侧测试** `electron/tests/agent/dispatch-wait.test.ts`

  ```ts
  it('executeDispatch 派出后立即返回任务号且不注册等待', async () => {
    const before = sentDispatchEvents().length;
    const res = await executeDispatch('coder', '做点事', config, 's-sub', 's-pm', 'sess-1');
    expect(typeof res.taskId).toBe('string');
    expect(sentDispatchEvents().length).toBe(before + 1);
    expect(__pendingWaitCountForTest()).toBe(0);
  });

  it('executeFollowup 立即返回确认文案且不注册等待', async () => {
    await expect(executeFollowup('t-1', '继续', config, 'sess-1', 's-pm')).resolves.toContain('已发出追问：t-1');
    expect(__pendingWaitCountForTest()).toBe(0);
  });

  it('同链结果未回时追问被人话拒绝，结果到达后可再追问', async () => {
    const { taskId } = await executeDispatch('coder', '做点事', config, 's-sub', 's-pm', 'sess-1');
    await expect(executeFollowup(taskId, '继续', config, 'sess-1', 's-pm')).rejects.toThrow('上一轮仍在进行中');
    clearLocalInFlight(taskId);     // Task 4 起由回执被读到时自动清除
    await expect(executeFollowup(taskId, '继续', config, 'sess-1', 's-pm')).resolves.toContain('已发出追问');
  });
  ```

- [ ] **Step 2: 写两端聚合器与导出器的形状锁**

  `renderer/src/lib/stream-aggregator.test.ts`：
  ```ts
  it('subStatus=dispatched 的派发段：状态为 dispatched，流终态后不收敛为 aborted', () => {
    const s = aggregateEvents([dispatchStart('c1'), dispatchResult('c1', 'dispatched'), final('done')]);
    expect(s.dispatches[0]!.status).toBe('dispatched');
    expect(s.segments[0]).toMatchObject({ kind: 'dispatch', status: 'dispatched' });
  });
  ```
  `renderer/src/lib/sub-agent-entry.test.ts`：
  ```ts
  it('回落状态 dispatched 显示执行中并计入在途', () => {
    expect(entryVisualFor({ kind: 'fallback', status: 'dispatched' })).toMatchObject({ label: '执行中' });
    expect(isEntryInFlight({ kind: 'fallback', status: 'dispatched' })).toBe(true);
  });
  ```
  `electron/tests/im/export-aggregator.test.ts`：
  ```ts
  it('导出聚合不把 dispatched 收敛为 aborted，文案为「执行中」', () => {
    const doc = exportSession([dispatchStart('c1'), dispatchResult('c1', 'dispatched'), final('done')]);
    expect(doc).not.toContain('已中断');
    expect(doc).toContain('执行中');
  });
  ```

- [ ] **Step 3: 跑测试确认失败**

  Run: Step 1、2 涉及的文件。
  Expected: FAIL——返回值仍是回执 / `pendingReplies` 仍有注册 / `dispatched` 未被识别。

- [ ] **Step 4: 实现**

  - `executeDispatch`：`dispatchOnce` 的 `onBuilt` 里不再调 `waitForTaskReply`，改为 `markLocalInFlight(taskId)` 并记下任务号；函数返回 `{ taskId, subName: sub.name ?? sub.slug }`。`signal` 与 `cycleCtx` 参数保留在签名里，当前不使用。
  - `executeFollowup`：校验 b 改用本地在途集（错误文案不变）；发出事件后 `markLocalInFlight` 并返回 `followupAckText(taskId)`。删除末尾的 `waitForTaskReply` 与 `await`。
  - `handleTaskReply` 解析等待的路径末尾调用 `clearLocalInFlight`。`replyToToolResult` 无调用方，删除；`completedSystemNote` 保留给 `wait_chains`。
  - `doExecuteTool` 派发分支：返回 `dispatchAckText(reply.taskId, reply.subName)`；删除派发时的预算追扣。追问分支直接返回。
  - `execDispatchCall` 成功路径的 `subStatus` 改为 `'dispatched'`。
  - 两个聚合器与导出器：识别 `dispatched`（与另外三个状态同样更新派发段），终态收敛只改写 `executing` / `queued`。

- [ ] **Step 5: 改写以阻塞派发为载体的既有测试**

  处置规则：锁的行为仍在 → 改写载体；锁的行为已被设计推翻 → 退役。本任务负责——
  - `dispatch-result-shape.test.ts`：回执到工具结果的映射已不存在 → 退役；其中 `completedSystemNote` 的断言若有独立价值，迁入 `wait-chains.test.ts`。
  - `dispatch-followup.test.ts`：校验三连保留；「阻塞到回复返回」改为「立即返回确认文案」。
  - `dispatch-parallel.test.ts`：并行派出各自立即返回；预算追扣的用例迁到 Task 4。
  - `dispatch-session-boundary.test.ts`、`runtime-task-driven.test.ts`、`runtime-stream.test.ts`、`cycle-dispatch-barrier.test.ts`：行为不变，只适配返回值。
  - `runtime-orchestration-tools.test.ts`：路由断言改为返回确认文案。
  - `wait-chains.test.ts`：以派发等待作载体的用例改用导出的 `waitForTaskReply`，或直接调 `handleTaskReply`。
  在报告里给出处置表（文件 → 保留 / 改写 / 退役 + 理由）。
  以下文件同样以阻塞派发为载体，由后续任务接手，本任务结束后处于预期失败：`cycle-inject.test.ts`（Task 4）、`subtask-stop-cancel-chain.test.ts` 与 `interrupt-cascade-e2e.test.ts`（Task 6）、`cycle-lifecycle.test.ts`（Task 7）。

- [ ] **Step 6: 跑测试、类型检查并提交**

  Run: Files 里列出的全部测试文件；`npx pnpm@9.0.0 typecheck`（跨 workspace，必须双过）。
  Expected: PASS。
  ```bash
  git add electron/src/main/agent/dispatch-wait.ts electron/src/main/agent/runtime-entry.ts electron/src/main/agent/stream-chunk.ts electron/src/main/im/export-aggregator.ts renderer/src/lib/stream-aggregator.ts renderer/src/lib/sub-agent-entry.ts electron/tests renderer/src/lib
  git commit -m "feat(agent): 派发与追问不等待，派发结果带非终态 dispatched"
  ```

### Task 4: 回执注入、已读确认、强制滚动、未读再走一轮、叫起回合

**Files:**
- Modify: `electron/src/main/agent/runtime-config.ts`（`TaskConfig`）、`electron/src/main/agent/agent-runner.ts`（主进程侧 `TaskConfig` 类型）—— 两处加 `turnKind?: 'wake'`
- Modify: `electron/src/main/agent/runtime-entry.ts`（`abortListener` :1358-1401、`pendingSteers` :1347、drain :1518-1573、回合末 :1849-1850、`runChatLoop` 签名 :921-961、`rebuildSessionContext` 调用 :1027-1033、`runTaskChatLoop` 透传）
- Modify: `electron/src/main/agent/stream-chunk.ts`（steer 载荷 :162 一带）、`electron/src/main/agent/stream-relay.ts:508-522`
- Modify: `electron/src/main/agent/turn-reconstructor.ts`（`rebuildStreamMessages` 的 steer 分支 :412-433、`rebuildSessionContext` 步骤② :643-654）
- Modify: `electron/src/main/agent/dispatch.ts`、`internal-event.ts`
- Test: `electron/tests/agent/receipt-steer.test.ts`（新）、`runtime-entry-steer.test.ts`、`cycle-turn-start.test.ts`、`turn-reconstructor.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // dispatch.ts / internal-event.ts
  export const RECEIPT_READ_EVENT_TYPE = 'io.momo-studio.receipt_read';
  export function sendReceiptReadEvent(sessionId: string, from: string, content: { task_id: string; round: number }): void;
  // runtime-entry.ts —— 末尾新增可选参数
  export async function runChatLoop(/* 前 11 个参数不变 */, turnKind?: 'wake'): Promise<string>;
  ```
- 子进程读取的 steer 载荷新增字段（发送方在 Task 5 接线）：`injectKind: 'receipt'`、`receipt: { taskId: string; round: number; status: ReceiptStatus; toolCallsUsed: number }`、`forceRoll?: true`。
- 落库的 steer 事件载荷新增可选 `receipt: { taskId: string; round: number; status: ReceiptStatus }`。
- 上下文标签：完成 / 失败 / 中断 → `[子 agent 已返回] `；需裁决 → `[子 agent 请求裁决] `。历史重建用同一组标签。

- [ ] **Step 1: 写会红的测试** `electron/tests/agent/receipt-steer.test.ts`（子进程驱动夹具沿用 `cycle-inject.test.ts`）

  ```ts
  it('回执注入以「子 agent 已返回」标签进入上下文并回已读确认', async () => {
    await runTurn(script.textOnly('先做着'), (turn) =>
      turn.steer({ injectKind: 'receipt', body: 'R1', receipt: { taskId: 't-1', round: 1, status: 'completed', toolCallsUsed: 3 } }),
    );
    expect(secondRequest(turn).messages).toContainEqual({ role: 'user', content: '[子 agent 已返回] R1' });
    expect(sentInternalEvents()).toContainEqual(expect.objectContaining({
      eventType: 'io.momo-studio.receipt_read', content: { task_id: 't-1', round: 1 },
    }));
  });

  it('forceRoll：没有新文本也先滚动', async () => {
    await runTurn(script.toolOnly('read_file'), (turn) => turn.steer(receiptSteer('t-1', 'completed', 'R1', { forceRoll: true })));
    expect(sentChunks()).toContainEqual(expect.objectContaining({ type: 'message_roll' }));
  });

  it('回合正要结束时收到回执注入：不结束，再走一轮', async () => {
    const turn = await runTurn(script.textOnly('快说完了'), (t) => t.steerDuringFinalResponse(receiptSteer('t-1', 'completed', 'R1')));
    expect(turn.requestCount()).toBe(2);
    expect(secondRequest(turn).messages).toContainEqual(expect.objectContaining({ role: 'user', content: '[子 agent 已返回] R1' }));
  });

  it('需裁决回执注入打断 wait_chains 等待', async () => {
    applyCycleContext('sess-1', 1, ['t-1']);                          // t-1 在周期链集内才可等待
    const wait = executeWaitChains(['t-1'], config, 'sess-1', 's-pm');
    steerNow(receiptSteer('t-1', 'needs_input', '裁决材料'));
    await expect(wait).resolves.toMatchObject({
      done: [{ taskId: 't-1', status: 'injected', body: expect.stringContaining('裁决请求已注入') }],
    });
  });

  it('叫起回合安静收工：没有文本也没有工具时终文为空串', async () => {
    const turn = await runTurn(script.silence(), { turnKind: 'wake' });
    expect(turn.finalText()).toBe('');
    expect(turn.finalText()).not.toContain('空回复');
  });

  it('注入路径追扣子链工具用量', async () => {
    // 预算 10：派发预扣 1 余 9；回执 toolCallsUsed=7 再扣余 2；随后一次调 3 个工具 → 预算耗尽
    const withReceipt = await runTurn(script.dispatchThenThreeTools(), { maxToolCalls: 10 },
      (t) => t.steer(receiptSteer('t-1', 'completed', 'R1', { toolCallsUsed: 7 })));
    expect(withReceipt.endChunk().finishReason).toBe('budget_exhausted');
    const withoutReceipt = await runTurn(script.dispatchThenThreeTools(), { maxToolCalls: 10 },
      (t) => t.steer(receiptSteer('t-1', 'completed', 'R1', { toolCallsUsed: 0 })));
    expect(withoutReceipt.endChunk().finishReason).toBe('stop');
  });
  ```

- [ ] **Step 2: 写历史重建的去重测试** `electron/tests/agent/turn-reconstructor.test.ts`

  ```ts
  it('回合时间窗内的回执行：流内有同键注入事件才去重，否则保留', () => {
    const family = seedFamily('sess-d', ['正文']);                         // 起止时刻 [t0, t1]
    const row = insertReceiptRowAt('sess-d', 't-5', '【dispatch 回执自动送达】…', within(family));
    expect(rebuild('sess-d').messages.some((m) => m.role === 'user' && m.content.includes('t-5'))).toBe(true);
    appendSteerEvent(family, { body: '回执全文', receipt: { taskId: 't-5', round: 1, status: 'completed' } });
    const ctx = rebuild('sess-d');
    expect(ctx.messages.filter((m) => m.role === 'user' && (m.content.includes('t-5') || m.content.includes('回执全文')))).toHaveLength(1);
    expect(ctx.messages).toContainEqual({ role: 'user', content: '[子 agent 已返回] 回执全文' });
  });
  ```

- [ ] **Step 3: 跑测试确认失败**

  Run: `cd electron && node scripts/test.mjs tests/agent/receipt-steer.test.ts`、`tests/agent/turn-reconstructor.test.ts`
  Expected: FAIL——标签仍是「用户中途补充」/ 没有发已读确认 / 终文是「(空回复)」。

- [ ] **Step 4: 实现**

  - `pendingSteers` 元素增加 `receipt?` 与 `forceRoll?`。`abortListener`：`injectKind === 'receipt'` 且载荷形状合法时，状态为需裁决则先 `resolveCycleInject(streamSessionId, '裁决请求已注入…')`，再入队。
  - drain 前的滚动条件改为 `hasNewTextSinceLastRoll || 队列里有 forceRoll 项`。drain 循环里：按状态贴标签；调用 `clearLocalInFlight`；完成的回执按 `toolCallsUsed` 追扣 `budgetRemaining`（与今天回执追扣同一处账，预算无限时不扣）；发已读确认；落库的 steer chunk 带上 `receipt`。
  - 回合末（`process.off('message', abortListener)` 之前）：队列里仍有回执项 → 置「需要滚动」并 `continue`。
  - `runChatLoop`：`turnKind === 'wake'` 时历史重建不带 `excludeTrailingOwnerRow`，终文兜底从 `'(空回复)'` 改为 `''`。`runTaskChatLoop` 从 `cfg.turnKind` 透传。
  - `stream-relay` 的 steer 分支透传 `receipt`。`turn-reconstructor`：steer 分支按 `receipt.status` 贴标签；步骤② 对带回执标记的用户行改为「同时间窗内存在同键（`taskId#round`）注入事件才跳过」。

- [ ] **Step 5: 跑测试确认通过**

  Run: `cd electron && node scripts/test.mjs tests/agent/receipt-steer.test.ts`、`tests/agent/runtime-entry-steer.test.ts`、`tests/agent/cycle-turn-start.test.ts`、`tests/agent/cycle-inject.test.ts`、`tests/agent/wait-chains.test.ts`、`tests/agent/turn-reconstructor.test.ts`
  Expected: PASS。`cycle-inject.test.ts` 里以派发等待作为「可被注入打断的等待」的用例改用 `executeWaitChains` 作载体。

- [ ] **Step 6: 类型检查并提交**

  ```bash
  git add electron/src/main/agent electron/tests/agent
  git commit -m "feat(agent): 回执注入带标签、已读确认与强制滚动；叫起回合可安静收工"
  ```

---

## 阶段 C · 主进程投递与闭合

### Task 5: 投递队列与攒齐再叫

**Files:**
- Create: `electron/src/main/agent/receipt-delivery.ts`
- Modify: `electron/src/main/agent/router-service.ts`（`applyRegistryReply` :1572-1597、`sweepOnce` :1997-2017、`routeEvent` :674-713、`onPmIdle` :1889-1895、`stopAll` :1421-1497、`dispatchChatTask` :457-513）
- Modify: `electron/src/main/agent/agent-runner.ts`（`steer` :1143-1166、主进程侧 `TaskConfig`、`maybeFireIdle` :348、`onIdle` 类型 :187）、`electron/src/main/agent/router-bootstrap.ts:80`
- Modify: `electron/src/main/agent/cycle-lifecycle.ts`（新增 `countInFlightCycleChains`）、`electron/src/main/agent/cycle-guard.ts`（新增 `awaitingLeaderChains`）
- Modify: `electron/src/main/agent/dispatch-registry.ts`（`takeNextDeliverable` :378-391、`requeueUndelivered` :399-404、`markPmIdle` :348-367）
- Test: `electron/tests/agent/receipt-delivery.test.ts`（新）、`receipt-delivery-flow.test.ts`（新）、`dispatch-registry.test.ts`、`dispatch-auto-delivery.test.ts`、`cycle-delivery-retirement.test.ts`、`adjudication-routing.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // receipt-delivery.ts
  export type ReceiptKind = 'normal' | 'exception';
  export interface ReceiptItem {
    key: string;              // receiptKey(taskId, round)
    sessionId: string; pmAssignmentId: string; taskId: string; round: number;
    status: ReceiptStatus; body: string; kind: ReceiptKind; toolCallsUsed: number;
  }
  export interface AwaitingItem { taskId: string; state: 'submitted' | 'waiting_leader' | 'waiting_user' }
  export type DeliveryAction =
    | { kind: 'inject'; item: ReceiptItem }
    | { kind: 'wake'; items: ReceiptItem[]; variant: 'batch' | 'exception' }
    | { kind: 'hold' } | { kind: 'drop' };
  export function classifyReceipt(status: ReceiptStatus, opts: { isFollowupRound: boolean }): ReceiptKind;
  export function decideDelivery(input: { cycleOpen: boolean; leaderBusy: boolean; item: ReceiptItem; held: ReceiptItem[]; inFlightCount: number }): DeliveryAction;
  export function buildBatchWakeBody(items: ReceiptItem[], awaiting: AwaitingItem[], inFlightTaskIds: string[]): string;
  export function buildExceptionWakeBody(item: ReceiptItem, held: ReceiptItem[], awaiting: AwaitingItem[], inFlightTaskIds: string[]): string;
  export interface ReceiptDeliveryPorts {
    isCycleOpen(sessionId: string): boolean;
    inFlightCount(sessionId: string): number;
    isLeaderBusy(sessionId: string, pmAssignmentId: string): boolean;
    inject(item: ReceiptItem): boolean;                                   // steer 发出即 true；送达以 onReceiptRead 为准
    wake(items: ReceiptItem[], variant: 'batch' | 'exception'): void;
  }
  export class ReceiptDelivery {
    constructor(ports: ReceiptDeliveryPorts)
    settle(item: ReceiptItem): void;
    onReceiptRead(key: string): void;
    onLeaderTurnStarted(sessionId: string): void;    // 清待发集合、解除挂起
    onLeaderIdle(sessionId: string): boolean;        // 未确认的注入重投；返回是否因此叫起了回合
    suspend(sessionId: string): void;
    clear(sessionId: string): void;
    heldItems(sessionId: string): ReceiptItem[];
  }
  // cycle-lifecycle.ts
  export function countInFlightCycleChains(sessionId: string): number;   // in_flight 且 outcome !== 'needs_input'
  // cycle-guard.ts
  export function awaitingLeaderChains(sessionId: string, cycleNo: number): AwaitingItem[];   // listUndecidedCycleChains 里 state ∈ 三类
  // agent-runner.ts
  export interface SteerOptions { receipt?: { taskId: string; round: number; status: ReceiptStatus; toolCallsUsed: number }; forceRoll?: true }
  steer(streamSessionId, body, context?, injectKind?: 'adjudication' | 'user_note' | 'receipt', cycleEnded?, opts?: SteerOptions): boolean;
  // router-service.ts
  RouteUserChatInput.turnKind?: 'wake';
  // 空闲回调带收尾原因（Task 7 据此区分正常收工与强制收尾）
  // agent-runner.ts
  onIdle?: (assignmentId: string, forcedExit: boolean, roundStartedAt: number,
            finishReason?: 'stop' | 'budget_exhausted' | 'interrupted' | 'error') => void;
  // router-service.ts
  notifyRunnerIdle(assignmentId: string, forcedExit?: boolean, roundStartedAt?: number, finishReason?: FinishReason): void;
  onPmIdle(assignmentId: string, forcedExit?: boolean, roundStartedAt?: number, finishReason?: FinishReason): void;
  /** 流程测试读取队列状态 */
  __receiptDeliveryForTest(): ReceiptDelivery;
  ```
  其中 `type FinishReason = 'stop' | 'budget_exhausted' | 'interrupted' | 'error'`（导出，Task 7 复用）。
- 叫起正文（设计 §6.7）：批次以 `【子 agent 结果已返回】` 开头，每条一行 `- <taskId>（<状态词>）：<正文首行>`（状态词：已完成 / 失败 / 待你裁决 / 已中断）；仍在执行的追加 `仍在执行，结果到了会再通知你：<taskId 列表>`；结尾 `完整回执见上方回执行与运行面板。请继续处理。`
- 构造器的选用：`RouterService` 的 `wake(items, variant)` 里，`batch` → `buildBatchWakeBody(items, awaiting, inFlightTaskIds)`；`exception` → `buildExceptionWakeBody(items 的最后一条, 其余条目, awaiting, inFlightTaskIds)`。两者用同一个标题与结尾，`exception` 额外列仍在执行的链。

- [ ] **Step 1: 写纯函数的表格化测试** `electron/tests/agent/receipt-delivery.test.ts`

  ```ts
  it('decideDelivery 表', () => {
    const item = mk('t-1', 'normal');
    expect(decideDelivery({ cycleOpen: false, leaderBusy: false, item, held: [], inFlightCount: 0 })).toEqual({ kind: 'drop' });
    expect(decideDelivery({ cycleOpen: true, leaderBusy: true, item, held: [], inFlightCount: 0 })).toEqual({ kind: 'inject', item });
    expect(decideDelivery({ cycleOpen: true, leaderBusy: false, item: mk('t-2', 'exception'), held: [item], inFlightCount: 1 }))
      .toEqual({ kind: 'wake', items: [item, mk('t-2', 'exception')], variant: 'exception' });
    expect(decideDelivery({ cycleOpen: true, leaderBusy: false, item, held: [], inFlightCount: 1 })).toEqual({ kind: 'hold' });
    expect(decideDelivery({ cycleOpen: true, leaderBusy: false, item: mk('t-3', 'normal'), held: [item], inFlightCount: 0 }))
      .toEqual({ kind: 'wake', items: [item, mk('t-3', 'normal')], variant: 'batch' });
  });

  it('classifyReceipt：完成是普通，其余与追问轮是例外', () => {
    expect(classifyReceipt('completed', { isFollowupRound: false })).toBe('normal');
    expect(classifyReceipt('completed', { isFollowupRound: true })).toBe('exception');
    expect(classifyReceipt('failed', { isFollowupRound: false })).toBe('exception');
    expect(classifyReceipt('needs_input', { isFollowupRound: false })).toBe('exception');
  });

  it('批次叫起正文：每条一行，带仍在执行的链，不重复回执正文', () => {
    const item = mk('t-1', 'normal', '做完了\n细节：改了三个文件');
    const body = buildBatchWakeBody([item], [], ['t-2']);
    expect(body).toContain('【子 agent 结果已返回】');
    expect(body).toContain('- t-1（已完成）：做完了');
    expect(body).toContain('仍在执行，结果到了会再通知你：t-2');
    expect(body).toContain('完整回执见上方回执行与运行面板。请继续处理。');
    expect(body).not.toContain('细节：改了三个文件');   // 只列首行，不重复正文
  });
  ```
  `mk(id, kind, body = '做完了')` 构造一条 `ReceiptItem`，`kind` 为 `exception` 时状态取 `failed`。

- [ ] **Step 2: 写流程测试** `electron/tests/agent/receipt-delivery-flow.test.ts`（RouterService 夹具沿用 `cycle-delivery-retirement.test.ts`）

  ```ts
  it('两条回执前后脚到达只叫起一次', () => {
    dispatchTwo();                       // t-1、t-2 在途，主 agent 空闲
    settle('t-1'); expect(wakeCount()).toBe(0);      // t-2 仍在途 → 暂存
    settle('t-2'); expect(wakeCount()).toBe(1);
    expect(lastWake().body).toContain('- t-1（已完成）：');
    expect(lastWake().body).toContain('- t-2（已完成）：');
    expect(lastWake().turnKind).toBe('wake');
  });

  it('例外回执立即叫起，并列出仍在执行的链', () => {
    dispatchTwo(); settle('t-1', 'failed');
    expect(wakeCount()).toBe(1);
    expect(lastWake().body).toContain('仍在执行，结果到了会再通知你：t-2');
  });

  it('心跳判死的链：落回执行并作为例外立即投递', () => {
    dispatchOne(); advanceClockBeyondHeartbeat(); sweep();     // 判死夹具沿用 dispatch-heartbeat.test.ts
    expect(hasReceiptRow('sess-1', 't-1')).toBe(true);
    expect(wakeCount()).toBe(1);
    expect(lastWake().body).toContain('- t-1（失败）：');
  });

  it('主 agent 在忙时注入并标记待确认；确认后不再重投', () => {
    dispatchOne(); leaderBusyWithStream('ssi-1');
    settle('t-1');
    expect(runner.steer).toHaveBeenCalledWith('ssi-1', expect.stringContaining('t-1'), undefined, 'receipt', undefined,
      { receipt: { taskId: 't-1', round: 1, status: 'completed', toolCallsUsed: 0 }, forceRoll: true });
    receiptRead('t-1', 1);
    router.onPmIdle('pm-1', false, 0, 'stop');
    expect(wakeCount()).toBe(0);
  });

  it('主 agent 在忙时失败回执立即注入，不进待发集合', () => {
    dispatchTwo(); leaderBusyWithStream('ssi-1'); settle('t-1', 'failed');
    expect(runner.steer).toHaveBeenCalledTimes(1);
    expect(heldItemsOf('sess-1')).toEqual([]);
  });

  it('未确认的注入在空闲边沿重投', () => {
    dispatchOne(); leaderBusyWithStream('ssi-1'); settle('t-1');
    router.onPmIdle('pm-1', false, 0, 'stop');
    expect(wakeCount()).toBe(1);
    expect(lastWake().body).toContain('- t-1（已完成）：');
  });

  it('主 agent 开启新回合后待发集合清空', () => {
    dispatchTwo(); settle('t-1');
    router.routeUserChat({ sessionId: 'sess-1', assignmentId: 'pm-1', body: '继续' });
    expect(heldItemsOf('sess-1')).toEqual([]);
  });

  it('挂起期间不叫起', () => {
    dispatchOne(); router.__receiptDeliveryForTest().suspend('sess-1'); settle('t-1');
    expect(wakeCount()).toBe(0);
    expect(heldItemsOf('sess-1').map((i) => i.taskId)).toEqual(['t-1']);   // 留在待发集合
  });

  it('周期闭合后到达的迟到回执只落行不投递', () => {
    dispatchOne(); closeCycle('sess-1'); settle('t-1');       // 派发在闭合之前，回执在闭合之后
    expect(wakeCount()).toBe(0);
    expect(hasReceiptRow('sess-1', 't-1')).toBe(true);
  });

  it('会话停止后队列清空，不再叫起', () => {
    dispatchTwo(); settle('t-1'); router.stopAll('sess-1'); settle('t-2');
    expect(wakeCount()).toBe(0);
  });

  it('重复的已读确认与重复落定不产生第二次投递', () => {
    dispatchOne(); settle('t-1'); settle('t-1');
    expect(wakeCount()).toBe(1);
  });

  it('叫起时主 agent 运行时不在位：自动拉起', () => {
    removeRunner('pm-1'); dispatchOne(); settle('t-1');
    expect(ensureRunner).toHaveBeenCalledWith('pm-1');
    expect(wakeCount()).toBe(1);
  });

  it('叫起回合里再派发：新链结果回来再次叫起，旧回执不重复', () => {
    dispatchOne(); settle('t-1');                                   // 第一次叫起
    onWakeTurnDispatch('t-9'); router.onPmIdle('pm-1', false, 0, 'stop');   // 叫起回合里派了新活并收工
    expect(wakeCount()).toBe(1);
    settle('t-9');
    expect(wakeCount()).toBe(2);
    expect(lastWake().body).not.toContain('t-1（已完成）');
  });

  it('同一个主 agent 的两个会话互不影响', () => {
    dispatchIn('sess-1', 't-1'); dispatchIn('sess-1', 't-2'); dispatchIn('sess-2', 't-3');
    settleIn('sess-1', 't-1'); settleIn('sess-2', 't-3');
    expect(wakeCountFor('sess-2')).toBe(1);
    expect(wakeCountFor('sess-1')).toBe(0);
  });
  ```
  测试助手：`wakeCount()` / `wakeCountFor(s)` / `lastWake()` 统计 `executeTask` 收到的 `turnKind === 'wake'` 派发；`heldItemsOf(s)` 读 `router.__receiptDeliveryForTest().heldItems(s)`。

- [ ] **Step 3: 跑测试确认失败**

  Run: `cd electron && node scripts/test.mjs tests/agent/receipt-delivery.test.ts`、`tests/agent/receipt-delivery-flow.test.ts`
  Expected: FAIL——模块不存在。

- [ ] **Step 4: 实现纯函数与 `ReceiptDelivery`**

  `ReceiptDelivery` 的内部状态按会话分三份：待发集合、已注入未确认的回执、是否挂起。`settle` 先查重（同键已处理过 → 丢弃并记日志），挂起中 → 直接进待发集合；否则调 `decideDelivery` 执行。

- [ ] **Step 5: 在 RouterService 接线**

  - 落定处统一走一个私有方法 `deliverReceipt(handle)`：落回执行（Task 1）→ `classifyReceipt` → `receiptDelivery.settle(item)`。调用点有四处：`applyRegistryReply` 的三种状态、心跳判死（`sweepOnce` :1997-2017 里拿到句柄之后，替代末尾的条件式补落行）、Task 6 的三条止损路径。需裁决的专用直投 `deliverAdjudicationToPm` 退役。
  - `wake(items)`：取会话的主 agent（`resolveDeliveryTarget` 同口径），运行时不在位先 `ensureRunner`，再 `dispatchChatTask(runner, { sessionId, assignmentId, body, turnKind: 'wake' }, undefined)`；`dispatchChatTask` 把 `input.turnKind` 写进 `TaskConfig`。它不走 `routeUserChat`，因此不进 8 秒合批窗口；`dispatchChatTask` 内部经 Task 2 的占道与 `registerLane`。
  - `inject(item)`：`getLane(sessionId)` 命中主 agent 的活跃流时 `runner.steer(streamSessionId, item.body, undefined, 'receipt', undefined, { receipt: {...}, forceRoll: true })`。
  - `routeEvent` 新增 `RECEIPT_READ_EVENT_TYPE` 分支：发送者经 `resolveSender` 反查后必须等于该链的 `pmAssignmentId`，才调 `onReceiptRead(receiptKey(...))`。
  - 订阅 `onLaneRegistered`：车道登记的 agent 是该会话主 agent 时调 `onLeaderTurnStarted(sessionId)`。
  - `maybeFireIdle` 把 `active.lastFinish?.finishReason` 作为第四参透传给 `onIdle`；`notifyRunnerIdle`、`router-bootstrap` 的注入、`onPmIdle` 同步新签名。`onPmIdle` 对该主 agent 名下每个有未闭合周期的会话调 `onLeaderIdle`。
  - `stopAll` 开头调 `clear(sessionId)`，末尾删除 `pendingDeliveries.clear()`。
  - 退役：`persistUndeliveredReceipts`、`pendingDeliveries`、`takeNextDeliverable`、`requeueUndelivered`、`markPmIdle` 的补投逻辑、句柄上的 `awaitWake`。删除前对每个名字 grep `electron/src` 与 `electron/tests`。

- [ ] **Step 6: 改写既有投递测试并跑通**

  - `dispatch-auto-delivery.test.ts`：自动投递机器（busy 门、一回合一条）退役；其中仍成立的断言（同链不重复落行）迁入 `receipt-delivery-flow.test.ts`。
  - `dispatch-registry.test.ts`：删 `takeNextDeliverable`、`requeueUndelivered`、`markPmIdle` 相关用例，其余保留。
  - `cycle-delivery-retirement.test.ts`、`adjudication-routing.test.ts`：「只落行不投递」改为「落行并按队列投递」；裁决改为经统一回执。
  Run: Files 里列出的全部测试；`npx pnpm@9.0.0 typecheck`。
  Expected: PASS。
  ```bash
  git add electron/src/main/agent electron/tests/agent
  git commit -m "feat(agent): 每会话回执投递队列，攒齐再叫、忙则注入"
  ```

### Task 6: 用户止损的三条路径

**Files:**
- Modify: `electron/src/main/agent/router-service.ts`（`cancelChain` :1504-1518、`settleChainsOnAgentStop` :1907-1936、`settleChainForTaskUserAction` :1950-1988）
- Test: `electron/tests/agent/dispatch-cancelled-receipt.test.ts`、`dispatch-user-stop-receipt.test.ts`、`dispatch-task-user-action-receipt.test.ts`、`subtask-stop-cancel-chain.test.ts`、`interrupt-cascade-e2e.test.ts`、`stop-all-emergency.test.ts`

**Interfaces:**
- Consumes: `deliverReceipt(handle)`（Task 5）、`ReceiptDelivery.clear`（Task 5）。
- 规则（设计 §6.5 / D14）：在途任务面板停止单链、停掉子 agent 运行、任务面板取消或暂停——三种都落回执行（状态 `cancelled`）并作为例外立即投递；会话停止不投递、不补行。

- [ ] **Step 1: 写会红的测试** `electron/tests/agent/dispatch-cancelled-receipt.test.ts`（改写）

  ```ts
  it.each([
    ['在途任务面板停止单链', (r) => r.cancelChain({ taskId: 't-1' })],
    ['停掉子 agent 运行', (r) => r.settleChainsOnAgentStop('sub-1')],
    ['任务面板取消', (r) => r.settleChainForTaskUserAction('t-1', 'cancelled')],
    ['任务面板暂停', (r) => r.settleChainForTaskUserAction('t-1', 'paused')],
  ])('%s：落回执行并立即投递', (_name, act) => {
    dispatchOne(); act(router);
    const row = latestReceiptRow('sess-1', 't-1');
    expect(JSON.parse(row.contextJson!).status).toBe('cancelled');
    expect(row.body).toMatch(/已被用户(停止|取消|暂停)/);
    expect(row.body).toContain('不要重新派发');
    expect(wakeCount()).toBe(1);
  });
  ```
  `stop-all-emergency.test.ts` 追加：
  ```ts
  it('会话停止：不落回执行、不投递、不补行', () => {
    dispatchOne(); router.stopAll('sess-1');
    expect(countReceiptRows('sess-1', 't-1')).toBe(0);
    expect(wakeCount()).toBe(0);
  });
  ```

- [ ] **Step 2: 跑测试确认失败**

  Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-cancelled-receipt.test.ts`、`tests/agent/stop-all-emergency.test.ts`
  Expected: FAIL——前两种没有回执行 / 叫起次数为 0。

- [ ] **Step 3: 实现**

  - `cancelChain`：把 `dispatchRegistry.cancel` 换成 `settleUserStop(taskId, '【系统回执】该子 agent 已被用户停止。不要重新派发这条链，等用户指示后再处理。', 'runtime-stopped')`；账本、lane-status、abort 广播三步不变；随后 `deliverReceipt(handle)`。
  - `settleChainsOnAgentStop` 与 `settleChainForTaskUserAction`：保留 `settleUserStop`、`notifyTaskReply`（让正在 `wait_chains` 的等待以 cancelled 返回）；把条件式的补落行换成 `deliverReceipt(handle)`。
  - `stopAll`：保持 `cancelBySession`，不落行、不投递（Task 5 已加 `clear`）。

- [ ] **Step 4: 跑测试确认通过**

  Run: Files 里列出的全部测试。
  Expected: PASS。`subtask-stop-cancel-chain.test.ts` 与 `interrupt-cascade-e2e.test.ts` 里断言链状态为 `cancelled` 的用例改为 `done + userStopped`。

- [ ] **Step 5: 类型检查并提交**

  ```bash
  git add electron/src/main/agent/router-service.ts electron/tests/agent
  git commit -m "feat(agent): 单链止损落回执行并立即通知主 agent，会话停止不投递"
  ```

### Task 7: 守卫退役与周期闭合规则

**Files:**
- Modify: `electron/src/main/agent/cycle-guard.ts`、`cycle-lifecycle.ts`（`endCycle` :197-310、`CycleEndReason` :181、`SUMMARY_VARIANT_BY_REASON` :161）、`cycle-state.ts`、`cycle-summary.ts`
- Modify: `electron/src/main/agent/router-service.ts`（`routeCycleGuardQuery` :1294-1394、`onPmIdle` :1889-1895、`notifyRunnerIdle` :96、`routeDispatch` :992 的超时回调、`endCycle` 包装 :1254-1271）
- Modify: `electron/src/main/agent/agent-runner.ts`（`notifyCycleGuardResponse` 删除）
- Modify: `electron/src/main/agent/runtime-entry.ts`（回合末守卫查询 :1818-1848、错误路径 :2646-2648）、`dispatch-wait.ts`（`waitForCycleGuardDecision`）、`internal-event.ts`（`sendCycleGuardQueryEvent`）、`dispatch.ts`（`CYCLE_GUARD_QUERY_EVENT_TYPE`）
- Test: `electron/tests/agent/cycle-idle-edge.test.ts`（新）、`cycle-closing-guard.test.ts`、`cycle-summary.test.ts`、`cycle-lifecycle.test.ts`、`cycle-turn-start.test.ts`、`cycle-snapshot-convergence.test.ts`、`cycle-residency.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // cycle-state.ts
  export function listOpenCycleSessionsForLeader(assignmentId: string): string[];
  // cycle-lifecycle.ts
  export type CycleEndReason = 'natural' | 'user' | 'timeout';     // 去掉 'guard'
  // receipt-delivery.ts 追加
  export function buildReminderBody(pending: AwaitingItem[]): string;
  export function buildCycleTimeoutBody(cycleNo: number): string;
  ```
- Consumes: `onPmIdle(assignmentId, forcedExit?, roundStartedAt?, finishReason?)` 与 `FinishReason` 类型（Task 5）、`ReceiptDelivery` 的 `onLeaderIdle` / `suspend` / `clear`、`countInFlightCycleChains` 与 `awaitingLeaderChains`（均 Task 5 产出）。
- 文案：
  - 提醒正文以 `【以下事项还在等你处理】` 开头，每条一行（`- <taskId>：待验收` / `待你裁决` / `等用户答复，未登记问题包`），结尾 `请处理后再结束；确实需要用户先决定的，说明后结束，系统会把这些事项转给用户。`
  - 超时收尾正文：`【周期已到时限】周期 #${cycleNo} 已到硬超时，在途的子 agent 已中止。已返回的结果见上方回执行，请基于已有结果向用户说明进展；不要再派发。`
  - 交接行（每条链一行，设计 §7.5）：已提交待验收 → 前缀 `【待验收】`，正文 `子 agent 已提交交付，主 agent 结束时未验收。你可以让主 agent 验收（accept_task），或在运行面板查看。`；等裁决 → 前缀 `【需裁决】`，正文 `子 agent 在等一个裁决，主 agent 结束时未处理，该链已随周期结束中止。你可以告诉主 agent 如何决定，或重新派发。`；等用户答复但未登记问题包 → 前缀 `【需裁决】`，正文 `子 agent 在等用户答复，主 agent 结束时没有登记问题包，该链已随周期结束中止。你可以告诉主 agent 如何处理，或重新派发。`

- [ ] **Step 1: 写会红的测试** `electron/tests/agent/cycle-idle-edge.test.ts`

  ```ts
  it('正常收工且无未决链：周期自然闭合', () => {
    openCycleWithNoChains('sess-1'); idle('pm-1', { finishReason: 'stop' });
    expect(hasOpenCycle('sess-1').open).toBe(false);
  });

  it('仍有在途链：不闭合、不提醒', () => {
    dispatchOne('sess-1'); idle('pm-1', { finishReason: 'stop' });
    expect(hasOpenCycle('sess-1').open).toBe(true);
    expect(wakeCount()).toBe(0);
  });

  it('已提交未验收：第一次收工提醒一次，第二次闭合并落交接行', () => {
    submitChain('sess-1', 't-1');
    idle('pm-1', { finishReason: 'stop' });
    expect(wakeCount()).toBe(1);
    expect(lastWake().body).toContain('【以下事项还在等你处理】');
    expect(lastWake().body).toContain('- t-1：待验收');
    expect(hasOpenCycle('sess-1').open).toBe(true);
    idle('pm-1', { finishReason: 'stop' });
    expect(wakeCount()).toBe(1);
    expect(hasOpenCycle('sess-1').open).toBe(false);
    expect(latestSystemRowsFor('sess-1', 't-1').map((r) => r.body)).toContainEqual(expect.stringContaining('【待验收】子 agent 已提交交付，主 agent 结束时未验收。'));
  });

  it('提醒标记按周期计：新周期重新提醒', () => {
    submitChain('sess-1', 't-1'); idle('pm-1', { finishReason: 'stop' }); idle('pm-1', { finishReason: 'stop' });
    expect(wakeCount()).toBe(1);                                    // 第一周期：提醒一次后闭合
    submitChainInNewCycle('sess-1', 't-2'); idle('pm-1', { finishReason: 'stop' });
    expect(wakeCount()).toBe(2);                                    // 第二周期重新提醒
  });

  it('预算耗尽收尾：不闭合、不提醒、挂起期间不叫起；续期回合开启后恢复', () => {
    submitChain('sess-1', 't-1'); dispatchOne('sess-1', 't-2');
    idle('pm-1', { forcedExit: true, finishReason: 'budget_exhausted' });
    expect(hasOpenCycle('sess-1').open).toBe(true);
    settle('t-2'); expect(wakeCount()).toBe(0);           // 挂起中
    leaderTurnStarts('sess-1');                           // 续期
    expect(heldItemsOf('sess-1')).toEqual([]);
  });

  it('出错收尾：不闭合，后续回执照常投递', () => {
    submitChain('sess-1', 't-1'); dispatchOne('sess-1', 't-2');
    idle('pm-1', { forcedExit: true, finishReason: 'error' });
    settle('t-2'); expect(wakeCount()).toBe(1);
  });

  it('需裁决链在主 agent 表态前阻止闭合', () => {
    settleNeedsInput('sess-1', 't-1');                     // 例外叫起一次
    idle('pm-1', { finishReason: 'stop' });                // 提醒
    idle('pm-1', { finishReason: 'stop' });                // 闭合并交接
    expect(hasOpenCycle('sess-1').open).toBe(false);
    expect(latestSystemRowsFor('sess-1', 't-1').map((r) => r.body)).toContainEqual(expect.stringContaining('【需裁决】子 agent 在等一个裁决，主 agent 结束时未处理'));
  });

  it('硬超时：周期闭合后主 agent 空闲则被叫起收尾', () => {
    dispatchOne('sess-1'); fireHardTimeout('sess-1');
    expect(hasOpenCycle('sess-1').open).toBe(false);
    expect(wakeCount()).toBe(1);
    expect(lastWake().body).toContain('【周期已到时限】周期 #1 已到硬超时');
  });

  it('硬超时：主 agent 在忙则注入，不另起回合', () => {
    dispatchOne('sess-1'); leaderBusyWithStream('ssi-1'); fireHardTimeout('sess-1');
    expect(wakeCount()).toBe(0);
  });
  ```
  测试助手：`idle(pm, { forcedExit?, finishReason? })` 调 `router.onPmIdle(pm, forcedExit ?? false, 0, finishReason ?? 'stop')`；`submitChain(s, t)` 让该链的任务行落 `submitted`、周期里没有在途链；`leaderTurnStarts(s)` 触发 `onLaneRegistered` 的监听方；`wakeCount()` 统计 `turnKind === 'wake'` 的派发（夹具与 Task 5 的流程测试共用）。

- [ ] **Step 2: 跑测试确认失败**

  Run: `cd electron && node scripts/test.mjs tests/agent/cycle-idle-edge.test.ts`
  Expected: FAIL——空闲边沿没有任何闭合与提醒逻辑。

- [ ] **Step 3: 退役守卫**

  删除：主进程 `routeCycleGuardQuery`、`notifyCycleGuardResponse`、`cycle-guard.ts` 的拦截计数与 `buildGuardInstruction`、`GUARD_INTERCEPT_LIMIT`、`resetGuardCountersForSession`；子进程 `waitForCycleGuardDecision`、回合末与错误路径的守卫查询、`sendCycleGuardQueryEvent`、`CYCLE_GUARD_QUERY_EVENT_TYPE`；`CycleEndReason` 的 `'guard'` 与汇总卡变体映射里对应的一项。保留：`listUndecidedCycleChains`、问题包登记函数、`cycleGuardScope`（`wait_chains` 仍用）。删除前对每个名字 grep `electron/src`、`electron/tests`、`renderer/src`。

- [ ] **Step 4: 实现空闲边沿**

  `onPmIdle` 对该主 agent 名下每个未闭合周期的会话依次执行：
  1. `receiptDelivery.onLeaderIdle(sessionId)`；若因此叫起了回合 → 本次到此为止。
  2. 强制收尾：`finishReason === 'budget_exhausted'` → `suspend(sessionId)`；然后返回（不闭合、不提醒）。
  3. `countInFlightCycleChains(sessionId) > 0` → 返回。
  4. `awaitingLeaderChains(sessionId, cycleNo)` 为空 → `endCycle(sessionId, 'natural')`。
  5. 本周期未提醒过 → 记标记（键 `会话#周期号`，闭合时清除）并叫起 `buildReminderBody(pending)`。
  6. 已提醒过 → 落交接行，再 `endCycle(sessionId, 'natural')`。

  硬超时回调改为：`receiptDelivery.clear(sessionId)` → `endCycle(sessionId, 'timeout')`（既有的中止在途链、在忙时注入聚合指令、产卡不变）→ 车道上没有主 agent 的活跃流时叫起 `buildCycleTimeoutBody(cycleNo)`。`endCycle` 包装在闭合成功后调 `clear(sessionId)` 并清提醒标记。

- [ ] **Step 5: 改写既有守卫测试并跑通**

  - `cycle-closing-guard.test.ts`：拦截、三次拦截后升级闭合的用例退役；「自然闭合」的断言迁入 `cycle-idle-edge.test.ts`。
  - `cycle-summary.test.ts`：去掉 `guard` 变体的产出用例；读侧解析旧 `guard` 卡的用例保留。
  - `cycle-turn-start.test.ts`、`cycle-snapshot-convergence.test.ts`、`cycle-lifecycle.test.ts`、`cycle-residency.test.ts`：删守卫查询相关的夹具与断言，其余保留。
  Run: Files 里列出的全部测试；`npx pnpm@9.0.0 typecheck`。
  Expected: PASS。
  ```bash
  git add electron/src/main/agent electron/tests/agent
  git commit -m "feat(agent): 回合结束守卫退役，周期闭合挂到主 agent 空闲边沿并加收尾提醒"
  ```

### Task 8: 提示词与工具描述

**Files:**
- Modify: `electron/src/main/agent/prompt-hints.ts`（`formatDispatchHint` :76-91）、`electron/src/main/agent/builtin-tools.ts`（`getDispatchToolDefs` :94、`getOrchestrationToolDefs` :120/:133）、`electron/src/main/agent/tools/task-tools.ts`（`accept_task` / `reject_task` 描述）
- Test: `electron/tests/agent/prompt-hints-dispatch.test.ts`、`runtime-orchestration-tools.test.ts`、`copy-neutral.test.ts`、`mandate-hint.test.ts`

**Interfaces:** 无新接口；只改字符串。

- [ ] **Step 1: 改写断言** `electron/tests/agent/prompt-hints-dispatch.test.ts`

  ```ts
  it('派发指引：不等待口径，含安静收工与被提醒后的出口', () => {
    const hint = formatDispatchHint(leaderConfig);
    expect(hint).toContain('派出后立即返回任务号，不占用你的回合');
    expect(hint).toContain('结果齐了系统会把你叫起来接着做');
    expect(hint).toContain('可以直接结束，不写任何内容');
    expect(hint).toContain('系统会把这些事项转给用户');
    expect(hint).not.toContain('必须留在本回合内等齐');
    expect(hint).not.toContain('不得结束回合');
    expect(hint).not.toContain('回合结束守卫');
  });
  ```

- [ ] **Step 2: 跑测试确认失败**

  Run: `cd electron && node scripts/test.mjs tests/agent/prompt-hints-dispatch.test.ts`
  Expected: FAIL。

- [ ] **Step 3: 实现文案**

  - `formatDispatchHint` 的「派发工具」与「回合纪律」两节替换为设计 §6.10 的「派发工具」与「工作方式」（逐字）；心跳、`toolCallsUsed`、演示目录三条保留。
  - `dispatch:<slug>` 描述去掉「被中途输入打断后…用 wait_chains 恢复等待」，改为 `${sub.description 或既有回落}。派出后立即返回，结果到达后系统会自动通知你。`
  - `dispatch_followup` 描述：`对已有链追问、下达裁决或返工要求。发出后立即返回；回复到达后系统会自动通知你。`
  - `wait_chains` 描述：`可选。在本次回复里阻塞等待指定链的结果；已出结果的链立即返回。`
  - `accept_task` / `reject_task` 描述里的「子 agent 收到【待验收】通知后由队长调用」改为「回执提示该链已提交待验收时由队长调用」；`taskId` 参数说明里的「【待验收】通知内嵌的链 ID」改为「回执里的任务链 ID」。

- [ ] **Step 4: 跑测试确认通过并提交**

  Run: Files 里列出的四个测试。
  Expected: PASS。
  ```bash
  git add electron/src/main/agent electron/tests/agent
  git commit -m "feat(agent): 派发指引与工具描述改为不等待口径"
  ```

---

## 阶段 D · 渲染层

### Task 9: 回执行进对话流——标记解析、顶层口径、分组规则

**Files:**
- Create: `renderer/src/lib/receipt-meta.ts`、`renderer/src/lib/reply-group.ts`
- Modify: `renderer/src/lib/locate-message.ts`（`LANE_PROCESS_PREFIX` :44、`isTopLevelMessage` :60-80）、`renderer/src/components/im/RunPanel.tsx:252-257`
- Test: `renderer/src/lib/receipt-meta.test.ts`（新）、`reply-group.test.ts`（新）、`locate-message.test.ts`、`renderer/src/components/im/RunPanel.test.tsx`

**Interfaces:**
- Produces:
  ```ts
  // receipt-meta.ts
  export const RECEIPT_ROW_PREFIX = '【dispatch 回执自动送达】';
  export type ReceiptStatus = 'completed' | 'failed' | 'needs_input' | 'cancelled';
  export interface ReceiptMeta { kind: 'receipt'; taskId: string; round: number; status: ReceiptStatus }
  export function parseReceiptMeta(contextJson: string | null | undefined): ReceiptMeta | null;
  export function isReceiptRow(msg: ImMessage): boolean;   // sender=system、taskId 非空、正文以前缀开头、标记合法
  // reply-group.ts
  export type TimelineItem =
    | { kind: 'row'; message: ImMessage }
    | { kind: 'group'; sender: string; messages: ImMessage[] };
  export function groupTimelineRows(rows: readonly ImMessage[]): TimelineItem[];
  ```
- 分组规则（设计 §7.1）：agent 行归入当前组（没有当前组则开新组）；回执行归入当前组（没有当前组则作为单独的行）；其他行结束当前组并各自成行。

- [ ] **Step 1: 写会红的测试**

  `renderer/src/lib/receipt-meta.test.ts`：
  ```ts
  it('parseReceiptMeta：合法形状返回，其余为 null', () => {
    expect(parseReceiptMeta(JSON.stringify({ kind: 'receipt', taskId: 't-1', round: 2, status: 'completed' })))
      .toEqual({ kind: 'receipt', taskId: 't-1', round: 2, status: 'completed' });
    expect(parseReceiptMeta(null)).toBeNull();
    expect(parseReceiptMeta('not json')).toBeNull();
    expect(parseReceiptMeta(JSON.stringify({ kind: 'receipt', taskId: 't-1', round: '2', status: 'completed' }))).toBeNull();
    expect(parseReceiptMeta(JSON.stringify({ kind: 'receipt', taskId: 't-1', round: 2, status: 'queued' }))).toBeNull();
  });

  it('isReceiptRow：带标记的回执行为真，旧回执行为假', () => {
    expect(isReceiptRow(msg({ sender: 'system', taskId: 't-1', body: '【dispatch 回执自动送达】任务链 t-1（第 1 轮）已完成。', contextJson: meta('t-1', 1, 'completed') }))).toBe(true);
    expect(isReceiptRow(msg({ sender: 'system', taskId: 't-1', body: '【dispatch 回执自动送达】任务链 t-1（第 1 轮）已完成。', contextJson: null }))).toBe(false);
  });
  ```
  `renderer/src/lib/reply-group.test.ts`：
  ```ts
  it('groupTimelineRows 表', () => {
    const a1 = agent('a1', 'agent-x'), r1 = receipt('r1'), u1 = user('u1'), m1 = milestone('m1'), a2 = agent('a2', 'agent-x');
    expect(groupTimelineRows([a1, r1, a2])).toEqual([{ kind: 'group', sender: 'agent-x', messages: [a1, r1, a2] }]);
    expect(groupTimelineRows([a1, u1, a2])).toEqual([{ kind: 'group', sender: 'agent-x', messages: [a1] }, { kind: 'row', message: u1 }, { kind: 'group', sender: 'agent-x', messages: [a2] }]);
    expect(groupTimelineRows([a1, m1, a2])).toEqual([{ kind: 'group', sender: 'agent-x', messages: [a1] }, { kind: 'row', message: m1 }, { kind: 'group', sender: 'agent-x', messages: [a2] }]);
    expect(groupTimelineRows([r1])).toEqual([{ kind: 'row', message: r1 }]);
  });
  ```
  `renderer/src/lib/locate-message.test.ts` 追加：
  ```ts
  it('带标记的回执行是顶层行；无标记的旧回执行不是', () => {
    expect(isTopLevelMessage(receiptWithMeta('t-1'), () => true)).toBe(true);
    expect(isTopLevelMessage(legacyReceipt('t-1'), () => true)).toBe(false);
  });
  ```
  `renderer/src/components/im/RunPanel.test.tsx` 追加（链卡的查询方式沿用本文件既有的链卡用例）：
  ```ts
  it('回执行进对话流后仍留在链卡 body', () => {
    seedSessionWithChain('t-1', [receiptWithMeta('t-1')]);
    renderRunPanel();
    expect(within(chainCard('t-1')).getByText(/任务链 t-1（第 1 轮）已完成/)).toBeInTheDocument();
  });
  ```

- [ ] **Step 2: 跑测试确认失败**

  Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/receipt-meta.test.ts src/lib/reply-group.test.ts src/lib/locate-message.test.ts`
  Expected: FAIL——模块不存在。

- [ ] **Step 3: 实现**

  - 两个新模块按 Interfaces 落实；`locate-message.ts` 的前缀常量改为从 `receipt-meta.ts` 引入。
  - `isTopLevelMessage`：在「过程行 → 非顶层」的判定之前，`isReceiptRow(msg)` 为真即返回 `true`。
  - `RunPanel.tsx:255` 的条件改为 `(!isTopLevelMessage(m, isPanelChain) || isReceiptRow(m)) && !isLaneMilestoneRow(m)`。

- [ ] **Step 4: 跑测试确认通过并提交**

  Run: Step 1 的四个文件；`npx pnpm@9.0.0 typecheck`。
  Expected: PASS。
  ```bash
  git add renderer/src/lib/receipt-meta.ts renderer/src/lib/reply-group.ts renderer/src/lib/locate-message.ts renderer/src/components/im/RunPanel.tsx renderer/src
  git commit -m "feat(im): 回执行进对话流，回复组分组规则"
  ```

### Task 10: 回执行组件

**Files:**
- Create: `renderer/src/components/im/ReceiptRow.tsx`
- Modify: `renderer/src/lib/sub-agent-entry.ts`（新增 `receiptRowModel`）
- Test: `renderer/src/components/im/ReceiptRow.test.tsx`（新）、`renderer/src/lib/sub-agent-entry.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // sub-agent-entry.ts
  export interface ReceiptRowModel { statusWord: string; tone: EntryTone; icon: EntryIcon; summary: string | null; elapsedMs: number | null }
  export function receiptRowModel(status: ReceiptStatus, task: TaskRow | undefined, now: number): ReceiptRowModel;
  // ReceiptRow.tsx
  export function ReceiptRow(props: { message: ImMessage; name: string; cycleNo: number | null }): JSX.Element | null;
  ```
- 状态词与色调（设计 §7.3）：完成 →「已返回」success `CircleCheck`；失败 →「失败」error `CircleX`；中断 →「已中断」neutral `CircleSlash`；需裁决 →「待你裁决」warning `Hourglass`。
- 定值：淡底取同色相的 `status-*-tint`，左侧 2px 同色相实色内嵌条；文字 12px（名字 `text-primary` 500、状态词同状态色、摘要 11px `text-secondary` 超宽截断）；右侧耗时 11px `text-tertiary`（口径同 `entryElapsedMs`）+ `PanelRightOpen` 12px `text-tertiary`；点击 `focusChain(taskId, cycleNo)`；可达名 `名字，状态词，摘要，耗时，打开运行面板`。

- [ ] **Step 1: 写会红的测试**

  `renderer/src/lib/sub-agent-entry.test.ts`：
  ```ts
  it('receiptRowModel 表', () => {
    expect(receiptRowModel('completed', undefined, 0)).toMatchObject({ statusWord: '已返回', tone: 'success', icon: 'circle-check', summary: null, elapsedMs: null });
    expect(receiptRowModel('failed', undefined, 0)).toMatchObject({ statusWord: '失败', tone: 'error', icon: 'circle-x' });
    expect(receiptRowModel('cancelled', undefined, 0)).toMatchObject({ statusWord: '已中断', tone: 'neutral', icon: 'circle-slash' });
    expect(receiptRowModel('needs_input', undefined, 0)).toMatchObject({ statusWord: '待你裁决', tone: 'warning', icon: 'hourglass' });
  });
  ```
  `renderer/src/components/im/ReceiptRow.test.tsx`：
  ```ts
  it('四种状态各显示对应的状态词', () => {
    expect(renderRow('t-1', 1, 'completed')).toHaveTextContent('已返回');
    expect(renderRow('t-1', 1, 'failed')).toHaveTextContent('失败');
    expect(renderRow('t-1', 1, 'cancelled')).toHaveTextContent('已中断');
    expect(renderRow('t-1', 1, 'needs_input')).toHaveTextContent('待你裁决');
  });
  it('显示耗时并点击定位到链', () => {
    seedTask({ id: 't-1', startedAt: 1_000, submittedAt: 1_000 + 125_000, title: '修复回调' });
    render(<ReceiptRow message={receipt('t-1', 1, 'completed')} name="coder-fix" cycleNo={2} />);
    expect(screen.getByRole('button', { name: 'coder-fix，已返回，修复回调，2分 05秒，打开运行面板' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button'));
    expect(useRunPanelStore.getState().focusChain).toHaveBeenCalledWith('t-1', 2);   // spy 的写法沿用 SubAgentEntry.test 的点击定位用例
  });
  it('标记不合法时不渲染', () => { expect(container.firstChild).toBeNull(); });
  ```
  `renderRow(taskId, round, status)` 渲染 `<ReceiptRow message={receipt(taskId, round, status)} name="coder-fix" cycleNo={null} />` 并返回那行按钮。

- [ ] **Step 2: 跑测试确认失败**

  Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/ReceiptRow.test.tsx src/lib/sub-agent-entry.test.ts`
  Expected: FAIL。

- [ ] **Step 3: 实现**

  - `receiptRowModel`：摘要取任务行标题的首行，没有任务行 → `null`；耗时调 `entryElapsedMs`。
  - `ReceiptRow`：`parseReceiptMeta(message.contextJson)` 为空 → 返回 `null`；否则订阅任务行（`taskId`）渲染一行按钮，样式取值与 `SubAgentEntry` 同一套类名。

- [ ] **Step 4: 跑测试确认通过并提交**

  Run: 同 Step 2；`npx pnpm@9.0.0 typecheck`。
  ```bash
  git add renderer/src/components/im/ReceiptRow.tsx renderer/src/lib/sub-agent-entry.ts renderer/src
  git commit -m "feat(im): 回执行组件"
  ```

### Task 11: 回复组容器与状态行；承接块、断开定格、进度行退役

**Files:**
- Create: `renderer/src/components/im/AgentReplyGroup.tsx`
- Modify: `renderer/src/components/im/MessageList.tsx`（rows :116-147、渲染 :266-296）、`renderer/src/components/im/AgentStreamBubble.tsx`
- Test: `renderer/src/components/im/AgentReplyGroup.test.tsx`（新）、`MessageList.test.tsx`、`AgentStreamBubble.test.tsx`

**Interfaces:**
- Produces:
  ```ts
  // AgentStreamBubble.tsx —— 从现有 JSX 提出来的两个展示组件，两处共用
  export function AgentStreamSegments(props: { stream: AggregatedStream; message: ImMessage; isStreaming: boolean }): JSX.Element;
  export function StreamStatusRow(props: { stream: AggregatedStream; message: ImMessage; labelOverride?: string }): JSX.Element | null;
  // AgentReplyGroup.tsx
  export type GroupRunState =
    | { kind: 'streaming' }
    | { kind: 'waiting'; inFlight: number }
    | { kind: 'ended' };
  export function deriveGroupRunState(streams: Array<StreamState | undefined>, openCycleInFlight: number): GroupRunState;
  export function AgentReplyGroup(props: { sender: string; senderName?: string; messages: ImMessage[]; continuedBelow: boolean }): JSX.Element;
  ```
- `data-testid`：`reply-group-box`（外框）、`reply-group-status`（状态行）；框内不设任何分隔元素。
- 外框定值（设计 §7.2）：边框 1px `border-subtle`；圆角 8px；内边距上下 8px、左右 12px；底色 `bg-surface-2`；列宽 90% 撑满；头像与名字行在框外，整组一次；状态行在框内底部（上边线 1px `border-subtle`、上外间距 8px、上内间距 6px、文字 11px）；框内不画分隔线。
- 状态行文案（设计 §7.4）：输出中沿用今天的流式文案；等待态 `等待 N 个子 agent 返回` + `结果到了主 agent 会自动接着回复`；结束后沿用 `已结束` / `出错` / `已中断` / `待续期` 与 `工具 N 次（含子链 M）`；`continuedBelow` 为真且末行已断开时用既有文案 `已收到你的补充，回应见下方`。

- [ ] **Step 1: 写会红的测试**

  `renderer/src/components/im/AgentReplyGroup.test.tsx`（造行助手 `agent` / `user` / `receipt` 与 `reply-group.test.ts` 同款；`renderGroup(rows)` 以「架构助手」为名渲染一个组）：
  ```ts
  it('外框定值、单次头部、单份动作簇', () => {
    const { container, getAllByText } = renderGroup([agentRow('a1', '第一段'), receiptRow('r1', 'coder-fix'), agentRow('a2', '第二段')]);
    const box = container.querySelector('[data-testid="reply-group-box"]');
    expect(box).toHaveClass('border-subtle', 'rounded-lg', 'bg-surface-2', 'px-3', 'py-2');
    expect(getAllByText('架构助手')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="bubble-toolbar"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="reply-group-separator"]')).toBeNull();   // 框内不画分隔线
  });

  it('回执行按原序夹在两段之间', () => {
    const { container } = renderGroup([agentRow('a1', '第一段'), receiptRow('r1', 'coder-fix'), agentRow('a2', '第二段')]);
    const text = container.querySelector('[data-testid="reply-group-box"]')!.textContent!;
    expect(text.indexOf('第一段')).toBeLessThan(text.indexOf('coder-fix'));
    expect(text.indexOf('coder-fix')).toBeLessThan(text.indexOf('第二段'));
    expect(text).toContain('已返回');
  });

  it('deriveGroupRunState 表', () => {
    expect(deriveGroupRunState([stream('streaming')], 0)).toEqual({ kind: 'streaming' });
    expect(deriveGroupRunState([stream('done')], 2)).toEqual({ kind: 'waiting', inFlight: 2 });
    expect(deriveGroupRunState([stream('done')], 0)).toEqual({ kind: 'ended' });
  });

  it('等待态：显示在途子 agent 数', () => {
    seedOpenCycleInFlight(['t-1', 't-2']);     // 周期未闭合、两条链在途；种子方式同 AgentStreamBubble.test 的承接块用例
    const { getByTestId } = renderGroup([agentRow('a1', '先做着')]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('等待 2 个子 agent 返回');
    expect(getByTestId('reply-group-status')).toHaveTextContent('结果到了主 agent 会自动接着回复');
  });

  it('用户消息断开外框', () => {
    const items = groupTimelineRows([agent('a1', 'agent-x'), user('u1'), agent('a2', 'agent-x')]);
    expect(items.map((i) => i.kind)).toEqual(['group', 'row', 'group']);
    const { getAllByText } = renderItems(items);
    expect(getAllByText('架构助手')).toHaveLength(2);
  });

  it('空回合行不渲染占位', () => {
    const { container } = renderGroup([agentRow('a2', '', { noTools: true })]);
    expect(container.querySelector('[data-testid="reply-group-box"]')).toBeNull();
  });
  ```

- [ ] **Step 2: 跑测试确认失败**

  Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/AgentReplyGroup.test.tsx`
  Expected: FAIL——组件不存在。

- [ ] **Step 3: 实现**

  - 从 `AgentStreamBubble` 提出 `AgentStreamSegments`（思考 / 工具 / 派发条目 / 上下文组 / 正文五类段落）与 `StreamStatusRow`；`AgentStreamBubble` 改为调用它们，运行面板链卡继续用 `AgentStreamBubble`。
  - `AgentReplyGroup`：`MessageFrame` 式外壳（头像、名字、时间取首行）包住外框；组内逐行渲染——回执行 → `ReceiptRow`（名字沿用 `fallbackCarrySegment` 的取法，周期号取 `buildChainCycleNoMap`）；agent 行有流内容 → `AgentStreamSegments`，只有正文 → `MarkdownBody`，空行 → 不渲染；末尾一条组级状态行与一份 `BubbleToolbar`（复制取整组正文）。
  - 在途数：未闭合周期的链集里 `isChainInFlight` 为真的条数（与今天 `carryRows` 同口径）。
  - 退役 `AgentStreamBubble` 里的承接块、`frozen` 定格（`SubAgentEntry` 的 `frozen` 属性与 capture-on-flip 一并删除）、「等待 N/M 子任务完成」进度行。
  - `MessageList`：用 `groupTimelineRows` 把顶层行变成条目；组渲染 `AgentReplyGroup`，`continuedBelow` 取「末行是滚动承接基行且下一条目是用户消息」；里程碑 chip 与 `msg-<id>` 锚点逐行保留（组内每行也包一层带锚点的 `div`）。

- [ ] **Step 4: 改写既有测试并跑通**

  - `MessageList.test.tsx`：承接块、断开定格、泳道相关用例退役；新增「连续 agent 行与回执行同框、用户消息断开、旧会话单回合呈现不变」。
  - `AgentStreamBubble.test.tsx`：删承接块与定格用例；段落渲染断言迁到 `AgentReplyGroup.test.tsx` 或保留为 `AgentStreamSegments` 的断言。
  Run: 三个测试文件；`npx pnpm@9.0.0 typecheck`；`npx pnpm@9.0.0 lint`（ESLint：禁 `any`、设计系统禁令——外框与回执行不得出现标准色阶类或内联颜色）。
  Expected: PASS。
  ```bash
  git add renderer/src/components/im renderer/src
  git commit -m "feat(im): 回复组外框呈现，退役承接块与断开定格"
  ```

### Task 12: 场景整合与端到端场景改写

**Files:**
- Create: `electron/tests/integration/autonomous-leader-roundtrip.test.ts`
- Modify: `electron/tests/integration/cycle-sync-roundtrip.test.ts`、`cycle-closing-roundtrip.test.ts`、`orchestration-e2e.test.ts`、`task-reply-return-chain.test.ts`、`adjudication-roundtrip.test.ts`、`lane-attribution.test.ts`、`tests/e2e/hub-distribution.spec.ts`（场景 16）

**Interfaces:** 无新接口；本任务把此前处于预期失败的集成测试改写到新模型。

- [ ] **Step 1: 写整链往返测试** `electron/tests/integration/autonomous-leader-roundtrip.test.ts`（夹具沿用 `cycle-sync-roundtrip.test.ts`）

  ```ts
  it('派两个子 agent、收工、结果齐了叫起一次、验收后周期闭合', async () => {
    await runLeaderScript(dispatchTwoThenEnd());
    expect(leaderTurnCount()).toBe(1);
    reply('t-1', 'completed'); expect(leaderTurnCount()).toBe(1);       // t-2 仍在途
    reply('t-2', 'completed'); await leaderTurnDone();
    expect(leaderTurnCount()).toBe(2);
    expect(hasOpenCycle('sess-1').open).toBe(false);
  });

  it('忙时注入：回执行排在主 agent 回应之前', async () => {
    await runLeaderScript(dispatchOneThenKeepWorking(), async () => {
      reply('t-1', 'completed');                  // 回执到达时主 agent 仍在回合里
      await leaderTurnDone();
    });
    // 依次：派发那一行（被注入前滚动定格）、回执行、承接行（含对回执的处理）
    expect(topLevelRows('sess-1').slice(-3).map(rowKind)).toEqual(['agent', 'receipt:t-1', 'agent']);
  });

  it('用户插话断开：插话前后的两段分属两个回复组', async () => {
    await runLeaderScript(dispatchOneThenEnd());
    await userSays('顺便补一句'); await leaderTurnDone();
    reply('t-1', 'completed'); await leaderTurnDone();
    expect(groupTimelineRows(topLevelRows('sess-1')).map((i) => i.kind)).toEqual(['group', 'row', 'group']);
  });

  it('历史重建：每条回执在后续回合的上下文里恰好一次', async () => {
    reply('t-1', 'completed', '结果甲'); reply('t-2', 'completed', '结果乙');
    await leaderTurnDone();
    const ctx = rebuildSessionContext('sess-1', { limitTurns: 20, excludeTrailingOwnerRow: false });
    expect(userMessagesContaining(ctx.messages, '结果甲')).toHaveLength(1);
    expect(userMessagesContaining(ctx.messages, '结果乙')).toHaveLength(1);
  });
  ```
  助手：`topLevelRows(s)` 取会话顶层行并剔除周期行（`cycle_anchor` / `cycle_summary`）；`rowKind` 把带回执标记的系统行记为 `receipt:<taskId>`，其余记 `agent` 或 `user`。

- [ ] **Step 2: 改写既有集成测试**

  按处置规则逐个处理 Files 里列出的六个文件，在报告里给出处置表。`orchestration-e2e.test.ts` 的 forcedExit 场景改为「主 agent 收工后崩溃重启，回执行仍在历史里」。

- [ ] **Step 3: 改写端到端场景 16** `tests/e2e/hub-distribution.spec.ts`

  场景由「条目忙态 → 面板停止 → 翻终态」改为「派发后主 agent 收工 → 外框显示等待 N 个子 agent 返回 → 子 agent 返回后回执行出现在框内 → 主 agent 被叫起续写」。Playwright 断言使用 Task 11 的 `data-testid`。本任务只改写不执行；执行归 App 级验收。

- [ ] **Step 4: 跑测试**

  Run: `cd electron && node scripts/test.mjs tests/integration/autonomous-leader-roundtrip.test.ts` 及改写的六个集成测试（**DB 重度，加 `--pool=forks`**）；`npx pnpm@9.0.0 typecheck`。
  Expected: PASS。
  ```bash
  git add electron/tests/integration tests/e2e/hub-distribution.spec.ts
  git commit -m "test: 自主主 agent 整链往返与既有集成测试改写"
  ```

### Task 13: 全量回归处置、文档与账本

**Files:**
- Modify: `CHANGELOG.md`、`docs/specs/2026-11-24-single-turn-response-design.md`（头部加取代注记）、`.omo/feature-matrices/2026-11-26-autonomous-leader.md`（W5 回填，不进提交）

- [ ] **Step 1: 全量测试与类型检查**

  Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 test`（electron 与 renderer **顺序**跑，避免并行负载引发的既有 flaky）。
  Expected: 双 workspace 通过。出现失败时隔离复跑定位；属于本设计推翻的行为 → 改写或退役，并记入处置表；与本设计无关 → 记录用例名，不修。

- [ ] **Step 2: 测试处置总表**

  在报告里给出全量处置表：每个被改写或退役的测试文件一行（文件 → 保留 / 改写 / 退役 + 理由）。随行为退役的用例数与改写数分别统计。

- [ ] **Step 3: 文档**

  - `CHANGELOG.md`：按「研发账本」既有格式加一条「自主主 agent（派发不等待 · 攒齐再叫 · 连续回复框）」，写明推翻 11-24 的三条、评审修订的五个缺口、可见变化（外框、回执行进对话流、交接行）。
  - `docs/specs/2026-11-24-single-turn-response-design.md`：头部加一行取代注记，指向 `docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md` 与附录 B 的对应表。
  - 矩阵 W5：每个消费点回填证据（测试名 / 提交），含一个存量会话场景与一个内置 agent 场景。

- [ ] **Step 4: 提交**

  ```bash
  git add CHANGELOG.md docs/specs/2026-11-24-single-turn-response-design.md
  git commit -m "docs: 自主主 agent 研发账本条目与旧设计取代注记"
  ```

---

## 自查记录

- **规格覆盖**：设计 §5 的 INV-1（Task 5 查重）、INV-2（Task 2）、INV-3 / INV-4（Task 5）、INV-5 与守卫退役（Task 7）、INV-6（Task 4）、INV-7（Task 9 / 11）、INV-8（Task 7）、INV-9（Task 6）均有对应任务；D7–D22 逐条落在 Task 1–11；§8 契约的每个字段都在使用它的任务里同 commit 修改并带形状锁。
- **Review Focus**：五条各有一条测试，落在 Task 2 与 Task 5。
- **类型一致**：`ReceiptStatus`、`ReceiptItem`、`AwaitingItem`、`DeliveryAction` 在 Task 1 / 5 / 7 / 9 / 10 中的用法一致；`onPmIdle` 的新签名在 Task 5 声明，Task 5 的流程测试与 Task 7 的实现都用它。
- **比例**：计划里代码块约占一半，绝大部分是测试断言与接口签名，不含任何函数体。设计文档把实现细节留给实现者，计划补的正是它没有的签名与测试。
- **自查中发现并补进计划的两个缺口**：
  1. 心跳判死走 `sweepOnce`，不经过正常的落定入口——补了「落回执行并作为例外立即投递」（Task 5）。
  2. 忙时注入若落在会丢的窗口里，回执行会被历史重建按时间窗去重掉，而对应的注入事件并不存在——去重改为按内容键（Task 4）。
