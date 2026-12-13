# 周期硬超时顺延（活着不砍）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 周期硬超时看门狗改为「到点周期内还有在途链就顺延一个完整窗口、已无在途链才闭合」——正在干活的子 agent 不再被强制回收。

**Architecture:** 改动集中在 `armCycleHardTimeout` 的到点回调：fire 前加顺延判定（`listInFlight(sessionId)` ∩ `cycleTaskIds(sessionId, cycleNo)`，与 `endCycle` b 步中止集同口径）；非空 → 重挂完整窗口；空 → 走既有 fire。零新信号、零新依赖、`endCycle` 一行不动。测试面：新语义四条新用例 + 两条既有用例按新语义改写 + `cycle-idle-edge.test.ts` D17 块五条用例补「链落定」前提。

**Tech Stack:** Electron 主进程 TypeScript（CommonJS），vitest（fake timers），既有 `dispatchRegistry` / `cycleTaskIds` 模块。

**Spec:** `docs/specs/2026-12-13-cycle-hard-timeout-defer-design.md`（本计划的设计依据；执行者先读它）

## Global Constraints

- 所有代码注释用中文；标识符英文；TypeScript strict（禁 `any` / `@ts-ignore` / `as any`）
- Conventional Commits（`feat:` / `test:` / `docs:`）
- electron 测试一律经 `node scripts/test.mjs`（Electron 二进制 node 模式，ABI 149），**不要**裸 `vitest` / 裸 `node`
- 测试夹具不写用户真实库（既有 `AP_USER_DATA_DIR` 隔离已就位，勿自拼路径）
- 版本号纪律：特性合入 main 时三处 `package.json` alpha 号 +1（当前 `2.1.0-alpha.96` → `alpha.97`），提交里不动版本号以外的逻辑
- 分支：`feat/cycle-hard-timeout-defer`（在主检出上开分支执行，dev 后台实例不受影响）

## Review Focus

1. **顺延重挂现读设置**——窗口内 `cycleHardTimeoutMin` 改 0 后到点，重挂读到 0 应不再武装（用户「关」的意图要贯穿顺延路径）→ Task 1 测试 ③-D4 锁
2. **排队 / 等裁决链在途**——`listInFlight` 含无心跳的 queued / needs_input 链，到点应顺延不误砍（与 endCycle 中止集同口径）→ Task 1 测试 ③-D3 锁
3. **顺延后自然闭合**——链落定 + 空闲边沿在下一次 fire 前闭合周期，重挂的定时器必须被 `endCycle` 的 disarm 取消、不残留迟到触发 → Task 1 测试 ③-D2（闭合断言）+ 既有用例① 的 disarm 断言兜底
4. **defer 判定与 endCycle 执行间隙新注册的链**——会被 b 步中止（abort 循环是安全网，行为同改前）→ 无新测试，既有 endCycle abort 语义未动，实现时不得删 b 步循环
5. **到点时周期已闭合 / 翻新**——迟到定时器按 cycleNo 复核丢弃（既有行为不破）→ 既有用例③-续（闭合形态）；翻新形态由 `maintainCycleAnchor` 开新周期时的无条件 disarm 保证，不新增测试

---

### Task 1: 顺延核心 + cycle-lifecycle 测试契约

**Files:**
- Modify: `electron/src/main/agent/cycle-lifecycle.ts:112-130`（`armCycleHardTimeout` 的 setTimeout 回调）
- Test: `electron/tests/agent/cycle-lifecycle.test.ts`（③ 硬超时 describe 块）

**Interfaces:**
- Consumes: 既有 `cycleTaskIds(sessionId, cycleNo): string[]`（cycle-state）、`dispatchRegistry.listInFlight(sessionId?): InFlightChain[]`（dispatch-registry）——cycle-lifecycle.ts 已 import 两者（endCycle 在用），**零新增 import**
- Produces: 无（后续任务不消费新接口）；行为契约 = 顺延路径的 info 日志文案含「顺延」且带 `{ sessionId, cycleNo, inFlightCount }`

- [ ] **Step 1: 写失败测试（③-D1）**

在 ③ describe 块既有用例③之后新增（`setupCycle` / `dispatchRegistry` / `updateGlobalSettings` / `__cycleHardTimersForTest` / `logger` 均已在该文件 import / 就位）：

```typescript
it('③-D1 到点周期内仍有在途链 → 顺延不闭合（活着不砍）：链不被中止、看门狗重挂', async () => {
  const infoSpy = vi.spyOn(logger, 'info');
  const { pm } = await setupCycle();
  await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
  expect(hasOpenCycle(sessChatId).open).toBe(true);
  expect(dispatchRegistry.get('T-cyc-a')?.status).toBe('in_flight');
  expect(dispatchRegistry.get('T-cyc-b')?.status).toBe('in_flight');
  expect(pm.steer).not.toHaveBeenCalled();
  expect(__cycleHardTimersForTest().map((t) => t.sessionId)).toEqual([sessChatId]); // 重挂
  expect(infoSpy).toHaveBeenCalledWith(
    expect.stringContaining('顺延'),
    expect.objectContaining({ sessionId: sessChatId, cycleNo: 1, inFlightCount: 2 }),
  );
});

it('③-D2 顺延后链全部落定、再到点 → 照旧闭合（无链可中止，纯收口）', async () => {
  const { pm } = await setupCycle();
  await vi.advanceTimersByTimeAsync(60 * 60_000 + 1); // 第一轮顺延
  dispatchRegistry.settle('T-cyc-a', 'completed', '测试落定');
  dispatchRegistry.settle('T-cyc-b', 'completed', '测试落定');
  await vi.advanceTimersByTimeAsync(60 * 60_000); // 第二轮到点：无在途 → fire
  expect(hasOpenCycle(sessChatId).open).toBe(false);
  expect(dispatchRegistry.get('T-cyc-a')?.status).toBe('done'); // 落定态不翻转
  expect(pm.steer).toHaveBeenCalledTimes(1);
  const [, , , , sEnded] = pm.steer.mock.calls[0]! as [string, string, unknown, string, string];
  expect(sEnded).toBe('timeout');
  expect(pm.notifyCycleClosed).toHaveBeenCalledWith(sessChatId, 1);
});

it('③-D3 排队中 / 等裁决链在途 → 顺延（与 endCycle 中止集同口径）', async () => {
  await setupCycle();
  dispatchRegistry.settle('T-cyc-a', 'needs_input', '等队长裁决');
  dispatchRegistry.markQueued('T-cyc-b');
  await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
  expect(hasOpenCycle(sessChatId).open).toBe(true);
  expect(__cycleHardTimersForTest().map((t) => t.sessionId)).toEqual([sessChatId]);
});

it('③-D4 顺延重挂现读设置：窗口内改为 0 → 到点顺延读 0 不再武装（0=关意图）', async () => {
  await setupCycle();
  updateGlobalSettings({ cycleHardTimeoutMin: 0 });
  await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
  expect(hasOpenCycle(sessChatId).open).toBe(true); // 周期不闭合
  expect(__cycleHardTimersForTest()).toEqual([]); // 重挂读到 0 → 不再武装
  await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60_000);
  expect(hasOpenCycle(sessChatId).open).toBe(true); // 一周后也无人收口
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-lifecycle.test.ts`
Expected: FAIL——③-D1/D2/D3 断言「周期已闭合 / 链被 cancelled」（现行行为到点即收口），D4 断言 timers 表仍有一条（现行重挂不存在、到点直接 fire 后表空但周期已闭合）

- [ ] **Step 3: 改写两条既有用例到新语义**

- 用例③（`默认 60min：锚点落库武装 → fake 时钟到点走 endCycle(timeout) 同路径`）：`setupCycle()` 之后、推进时钟之前插入 `dispatchRegistry.settle('T-cyc-a', 'completed', '测试落定'); dispatchRegistry.settle('T-cyc-b', 'completed', '测试落定');`——到点无在途 → 照旧闭合。断言改：`dispatchRegistry.get('T-cyc-a')?.status` 为 `'done'`（落定态不翻转，替换原两行 cancelled 断言与 `getTask('T-cyc-b')` 断言——registry 级 settle 不落任务行，不测任务行）；`pm.steer` / `sEnded` / `notifyCycleClosed` 断言原样保留。用例名改为「③ 默认 60min：到点无在途链 → 照旧闭合（timeout 收口回归锁）」
- 用例③-B4（fail-soft）：`seedDispatch(svc, 'T-b4-t')` 之后插入 `dispatchRegistry.settle('T-b4-t', 'failed', '测试落定');`（到点无在途才真正触发 fire 路径）；其余断言原样不动

- [ ] **Step 4: 实现顺延分支**

`armCycleHardTimeout` 的 setTimeout 回调里，「周期已闭合或翻新，丢弃」return 之后、`logger.warn('周期硬超时触发…')` 之前插入：

```typescript
// 顺延判定（spec 2026-12-13-cycle-hard-timeout-defer §核心规则）：到点时
// endCycle(timeout) 本会中止的链集合（listInFlight ∩ 周期链集，与 endCycle
// b 步同口径——含排队 / 等裁决链）非空 → 不闭合，重挂一个完整窗口（活着
// 不砍）。判死权在 sweepDead（在途即活着），零新信号。重挂现读设置：窗口
// 内调大 / 调小则新窗口生效，改为 0 则不再武装（「关」意图贯穿顺延路径）。
const cycleTasks = new Set(cycleTaskIds(sessionId, cycleNo));
const inFlightCount = dispatchRegistry
  .listInFlight(sessionId)
  .filter((chain) => cycleTasks.has(chain.taskId))
  .length;
if (inFlightCount > 0) {
  logger.info('周期硬超时顺延（周期内仍有在途链，活着不砍）', {
    sessionId,
    cycleNo,
    inFlightCount,
    timeoutMin: min,
  });
  armCycleHardTimeout(sessionId, cycleNo, fire); // 回调入口已自删表项，重挂即净新增
  return;
}
```

回调返回类型是 `void`、`armCycleHardTimeout` 递归调用发生在旧回调体内（只设新定时器后即返回，栈深有界）；`disarmCycleHardTimeout` 对已删表项幂等。**`endCycle` 一行不动。**

- [ ] **Step 5: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-lifecycle.test.ts`
Expected: PASS（该文件全绿）

- [ ] **Step 6: Commit**

```bash
git add electron/src/main/agent/cycle-lifecycle.ts electron/tests/agent/cycle-lifecycle.test.ts
git commit -m "feat: 周期硬超时顺延——到点仍有在途链则重挂窗口不闭合（活着不砍，spec 2026-12-13-cycle-hard-timeout-defer）"
```

---

### Task 2: cycle-idle-edge D17 五用例适配

**Files:**
- Test: `electron/tests/agent/cycle-idle-edge.test.ts:800-873`（「硬超时收尾（设计 D17）」describe 块五条用例）

**Interfaces:**
- Consumes: Task 1 的行为契约（到点有在途链 → 顺延不 fire）；`dispatchRegistry` 直连（该文件目前只 import `__resetDispatchRegistryForTest`，需补 import `dispatchRegistry`）
- Produces: 无

背景：五条用例都 `dispatchOne(sess1)` 后直接 `fireHardTimeout`——链留 in_flight，新语义下到点顺延、永不 fire。适配 = 每条在 `dispatchOne` 之后补一行 registry 级落定（不走 `settleIn` 真实路径——completed 会触发回执投递 / 叫起 / 自然闭合机器，把「硬超时收尾」测的不是超时了）：

```typescript
dispatchRegistry.settle('t-1', 'completed', '测试落定（硬超时收尾前提：周期内已无在途链）');
```

（851 行那条 `taskId` 同为默认 `'t-1'`。）

- [ ] **Step 1: 补 import 并改五条用例**

`dispatch-registry` 的 import 行补 `dispatchRegistry`；五条用例（「周期闭合后主 agent 空闲则被叫起收尾」「主 agent 在忙则注入队长自己的流」「车道单条目被成员覆盖」「硬超时叫起不受投递队列已清影响」「挂起期间会话被 stopAll」）各在 `dispatchOne(sess1)`（或其后的辅助调用）与 `fireHardTimeout(sess1)` 之间插入上述 settle 行——具体插入点在 811 / 823 两条里注意保持 `leaderBusyWithStream('ssi-1')` 等既有时序在其后。断言全部原样不动。

- [ ] **Step 2: 跑本文件 + 两个相邻文件确认**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-idle-edge.test.ts tests/agent/receipt-delivery-flow.test.ts tests/agent/router-human-answer.test.ts`
Expected: PASS 三个文件全绿——`receipt-delivery-flow` 的周期 2 用例（链已落定才到点）**零改动**通过，正是「无在途→照旧闭合」的生产路径回归锁；`router-human-answer` 从不推进过窗口，零改动通过

- [ ] **Step 3: Commit**

```bash
git add electron/tests/agent/cycle-idle-edge.test.ts
git commit -m "test: D17 硬超时收尾五用例补链落定前提（新语义下到点有在途链则顺延）"
```

---

### Task 3: 全量门禁 + 文档收口 + 合并

**Files:**
- Modify: `docs/specs/2026-11-22-conversation-cycle-model-design.md`（硬超时节就地加注）
- Modify: `docs/specs/2026-12-13-cycle-hard-timeout-defer-design.md`（状态行）
- Modify: `AGENTS.md`（研发账目 + 架构关键点 + 关键文档）
- Modify: `package.json` / `electron/package.json` / `renderer/package.json`（alpha 96 → 97）

**Interfaces:**
- Consumes: Task 1 / 2 的完成态
- Produces: 合入 main 的最终提交

- [ ] **Step 1: 全量门禁（两 workspace 依次各跑一遍）**

Run: `cd electron && node scripts/test.mjs`（核对汇总行：基线 766 文件 / 8734 用例，本分支不新增文件、用例数 +6 左右——cycle-lifecycle 四条新增 + 两条改写不增数、idle-edge 五条不增数，净增即 D1–D4 的 4 条；任何其它文件冒红 = 有测试隐性依赖「到点砍在途链」旧行为，逐个核场景：链到点前已落定者不受影响，留 in_flight 者需按 Task 2 同法补落定前提）
Run: `cd renderer && npx pnpm@9.0.0 vitest run`（基线 307 文件 / 4826 用例，本分支不涉及 renderer，应持平）
Run: `npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`

- [ ] **Step 2: 上游 spec 加注 + 本设计状态**

- 11-22 spec 硬超时相关节（周期硬超时 / D17 看门狗段）顶部加注：`> 2026-12-13 起：本节硬超时「到点无条件中止在途链」行为已被 docs/specs/2026-12-13-cycle-hard-timeout-defer-design.md 取代——到点仍有在途链则顺延重挂窗口（活着不砍）；闭合步骤不变。`
- defer 设计状态行改：`状态：已实施（分支 feat/cycle-hard-timeout-defer，2026-12-13 合入）`

- [ ] **Step 3: AGENTS.md 三处**

研发期条目（项目概述列表）加一条：日期 / 分支 / 一句话取舍「到点仍有在途链则顺延重挂窗口，活着不砍——判死权在 sweepDead」；「架构关键点」对应对话周期模型要点处补一行；「关键文档」补 spec 链接。

- [ ] **Step 4: 版本号 + 提交**

三处 `package.json` alpha 96 → 97，随文档同一提交：
```bash
git add -A && git commit -m "docs: 周期硬超时顺延收口——上游加注 / AGENTS 要点 / alpha.97"
```

- [ ] **Step 5: 合并 main + 推送**

```bash
git checkout main && git merge --no-ff feat/cycle-hard-timeout-defer && git push origin main
```
推送后向负责人回报门禁汇总行（文件数 / 用例数）与合并提交号。

---

## 自查记录

- **Spec 覆盖**：核心规则（Task 1 Step 4）、含排队/等裁决的同口径（D3）、重挂现读设置含 0（D4）、无在途照旧闭合（改写③ + D2）、不变项（endCycle 零改动——Step 4 只插入回调分支）、已接受取舍（写进 spec，无测试）、测试面清单（Task 1/2 全部落位）✓
- **反目标核对**：无上限（乙）、无询问、不动 endCycle 中止步骤、无活跃度阈值——计划全部遵守 ✓
- **类型一致**：`cycleTaskIds(sessionId, cycleNo): string[]`、`listInFlight(sessionId?): InFlightChain[]`（`.taskId` 字段）、`settle(taskId, 'completed' | 'failed' | 'needs_input', body)`、`markQueued(taskId)` 均与源码签名一致 ✓
- **比例**：spec 1 页、计划约 2.5 页，核心是一个插入分支与两组测试改写，无代码转写 ✓
