# 流式事件批次增量聚合——合入后小项批次实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 处理主分支合入后登记的五项小项——一句旧注释、两把没锁住的行为、一个直接的「是否重建」判据、一处重复的规则——产品行为零变化。

**Architecture:** 只动渲染层。测试侧加两把锁（`session.store.test.ts` 的 `null` 值用例、`stream.store.test.ts` 的监控清单）；产品侧两处小改（`stream-aggregator.ts` 抽纯函数 `convergeStaleDispatch`；`stream.store.ts` 的测试钩子多返回一个「重建代数」`epoch`）。`ipc/types.d.ts` 那句旧注释已随设计附录 C 提交，不在任务里。

**Tech Stack:** TypeScript（renderer，ESM）、Zustand、vitest（jsdom）、Node 24。

**Spec:** `docs/specs/2026-12-25-stream-event-batch-incremental-design.md` 的附录 C（执行者须连同 §4.3、§4.4、§5 一并阅读）

## Global Constraints

- 中文注释 / 文档 / 提交说明；Conventional Commits，每提交单一类型；**不动版本号**。
- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`。
- Node 24：每条命令前先 `source ~/.nvm/nvm.sh && nvm use 24`。renderer 测试一律 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`。
- **产品行为零变化**：两处产品代码改动一个是重构（Task 2 的纯函数）、一个只供测试（Task 2 的钩子）。主进程、IPC 形状、界面组件零改动。
- **既有断言不放宽**：Task 2 改动的既有断言是口径变更（钩子的返回多一个字段、「时间线数组引用」这个代理换成直接判据），不是放宽；断言数量只增不减。
- 黄金参照 `legacyAggregateEvents`（`stream-aggregator.test.ts`）一个字不动。
- 只做计划里写的事，不顺手改别的（YAGNI）。

## Review Focus

1. **监控清单扩大后，带合成标记的消息走快路径时不误报**——它的快照每批有一次时间线的展开复制，是设计接受的（D1）。→ Task 1 Step 8：`stream.store.test.ts` 整文件全绿，含「历史加载带合成标记后续流：仍走快路径（整批没有全数组方法调用）」。
2. **展开 thinking / 工具结果之后的第一批：折叠被删后重建，代数必须恰好加一**。→ Task 2 Step B1 在「展开 thinking / 工具结果后继续实时批次」用例里加 `toBe(epochBefore + 1)`。
3. **`convergeStaleDispatch` 只在未落定时介入**——把调用改成无条件时既有用例必须变红。→ Task 2 Step A4 的变异自证。
4. **`null` 条目被换成新数组后，后续批次的去重按新数组来**。→ Task 1 Step 1 的用例里包含第二次推送。
5. **`reset()` 不归零代数**——用例只比「前后」、不比绝对值；跨 reset 仍然单调。→ Task 2 Step B1 的新用例「reset 之后重建代数只增不减」。

---

### Task 1: 两把回归锁（`null` 值的容忍度、整体复制类的工作量）

**Files:**
- Modify: `renderer/src/stores/session.store.test.ts`（`describe('session.store — onIncomingEventBatch')`，在「序号索引以数组对象为键（WeakMap）…（源码锁）」那条之后追加一条用例）
- Modify: `renderer/src/stores/stream.store.test.ts:655-658`（`BIG_ARRAY_METHODS` 及其注释）

**Interfaces:**
- Consumes: `mkEvent(id: string, messageId: string, seq: number): MessageEventRow`（`session.store.test.ts:196`，已存在）；`bigArrayCallsDuring(threshold: number, run: () => void): string[]`（`stream.store.test.ts`，已存在）。
- Produces: `BIG_ARRAY_METHODS` 为十八个方法（Task 3 的文档回填引用这个数字）。

- [ ] **Step 1: 写 `null` 值的用例**

```ts
  it('表里的值是 null（类型契约被违反）时：换成新数组，不抛错，去重按新数组来', () => {
    useSessionStore.setState({
      eventsByMessage: new Map([['m1', null as unknown as MessageEventRow[]]]),
    });
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0)]);
    const arr = useSessionStore.getState().eventsByMessage.get('m1')!;
    expect(arr.map((e) => e.id)).toEqual(['e1']);
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1-dup', 'm1', 0), mkEvent('e2', 'm1', 1)]);
    expect(arr.map((e) => e.id)).toEqual(['e1', 'e2']);
  });
```

- [ ] **Step 2: 跑一遍，确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/session.store.test.ts`
Expected: 147 条通过（原 146 + 1）。行为已存在（主分支 `d1173e9f` 的 `list == null`），这把锁是补的，所以直接是绿的。

- [ ] **Step 3: 变异自证——证明这把锁有牙**

把 `renderer/src/stores/session.store.ts` 里的 `if (list == null) {` 临时改成 `if (list === undefined) {`，重跑 Step 2 的命令。
Expected: 新用例变红，报错是 `TypeError`（对 `null` 取 `.map`）。其余 146 条不受影响。
恢复：`git checkout -- renderer/src/stores/session.store.ts`，然后 `git diff --stat` 里没有这个文件。

- [ ] **Step 4: 工作量锁——先证明盲区**

在 `renderer/src/stores/stream.store.ts` 快路径里、`log.push(e)` 所在的 `for (const e of events) {` 之前临时加一行 `log.slice();`。
Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/stream.store.test.ts`
Expected: 全绿（62 条）——现有清单抓不到整体复制。保持这个变异，做 Step 5。

- [ ] **Step 5: 监控清单加六个整体复制方法**

`renderer/src/stores/stream.store.test.ts` 的 `BIG_ARRAY_METHODS` 改为：

```ts
const BIG_ARRAY_METHODS = [
  'some', 'sort', 'indexOf', 'lastIndexOf', 'includes', 'find', 'findIndex',
  'forEach', 'every', 'reduce', 'findLast', 'findLastIndex',
  'slice', 'concat', 'flat', 'flatMap', 'toSorted', 'toReversed',
] as const;
```

它上方的注释保留「不含 map / filter」那一句，并在其后补一句：整体复制类（`slice` / `concat` / `flat` / `flatMap` / `toSorted` / `toReversed`）自 2026-12-26 起也在监控内；靠迭代器的展开语法 / `Array.from` / `for…of` 不监控——带合成标记的消息每批快照有一次时间线的展开复制（设计 D1），监控了会误报。

- [ ] **Step 6: 同一变异下重跑**

Run: 同 Step 4。
Expected: 至少一条用例变红，失败信息里出现 `'slice'`。
恢复：`git checkout -- renderer/src/stores/stream.store.ts`。

- [ ] **Step 7: 记下已知盲区（不写断言）**

把 Step 4 的变异换成 `[...log];`，重跑 Step 4 的命令。
Expected: 仍全绿。这是设计附录 C ③ 记下的已知盲区——把这一行结果写进报告，不要为它加断言。
恢复：`git checkout -- renderer/src/stores/stream.store.ts`；`git diff --stat` 只有本任务的两个测试文件。

- [ ] **Step 8: 两个文件一起跑，确认全绿**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/session.store.test.ts src/stores/stream.store.test.ts src/lib/stream-aggregator.test.ts src/stores/event-batch-cost.test.ts`
Expected: 4 个文件全绿——`session.store.test.ts` 147 条、`stream.store.test.ts` 62 条、`stream-aggregator.test.ts` 64 条、`event-batch-cost.test.ts` 2 条，共 275 条。

- [ ] **Step 9: Commit**

```bash
git add renderer/src/stores/session.store.test.ts renderer/src/stores/stream.store.test.ts
git commit -m "test(stream): 补 null 值容忍度的回归锁；工作量锁的监控清单加六个整体复制方法"
```

---

### Task 2: 抽 `convergeStaleDispatch`；测试钩子加「重建代数」

**Files:**
- Modify: `renderer/src/lib/stream-aggregator.ts`（新增模块级函数；`projectSegment` 的 dispatch 分支约 `:479-482`；`snapshot()` 的派发投影约 `:536-542`）
- Modify: `renderer/src/stores/stream.store.ts:160-166`（测试钩子）、`:205-210`（`rebuildAggregator`）
- Modify: `renderer/src/stores/stream.store.test.ts:695-740` 一带，以及 `describe('applyEventBatch 增量路径与回退路径（设计 2026-12-25 §4.4）')` 的末尾

**Interfaces:**
- Consumes: 无（不依赖 Task 1）。
- Produces: `__aggregatorStatsForTest(messageId: string): { size: number; processed: number; epoch: number } | undefined`（`epoch` 是该消息当前折叠的「重建代数」——模块级计数器的当前值，每次从头重建加一）。

#### A. 抽 `convergeStaleDispatch`

- [ ] **Step A1: 新增纯函数并让两处调用它**

在 `renderer/src/lib/stream-aggregator.ts` 的 `StreamAggregator` 接口之后、`StreamAggregatorImpl` 类之前新增：

```ts
/**
 * 流终态时仍未落定的派发段收敛成什么（F2）：`dispatch_bg:` 的后台委派走 gather 旁路，
 * 仍未收割的收敛为 delegated（已派出）；同步 dispatch 才收敛 aborted。
 * 「是否处于终态且未落定」由调用处判断——两处的状态来源不同（段上的状态 / Map 里的状态或缺省）。
 */
function convergeStaleDispatch(toolName: string): 'delegated' | 'aborted' {
  return toolName.startsWith('dispatch_bg:') ? 'delegated' : 'aborted';
}
```

`projectSegment` 的 dispatch 分支改为 `return { ...seg, status: convergeStaleDispatch(seg.toolName) };`；`snapshot()` 派发投影里的赋值改为 `status = convergeStaleDispatch(start.toolName);`。两处的 `if` 条件原样保留。

- [ ] **Step A2: 跑聚合器的测试**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/stream-aggregator.test.ts`
Expected: 64 条全绿（黄金参照等价锁与随机差分钉住行为不变）。

- [ ] **Step A3: 变异自证——既有用例守着这条规则**

把函数体临时改成 `return 'aborted';`，重跑 Step A2。
Expected: 至少一条既有用例变红。恢复后 `git diff` 里这个函数只有 Step A1 的样子。

- [ ] **Step A4: Commit**

```bash
git add renderer/src/lib/stream-aggregator.ts
git commit -m "refactor(stream): 抽 convergeStaleDispatch——dispatch_bg 的终态收敛规则只写一处"
```

#### B. 测试钩子加「重建代数」（先红后绿）

- [ ] **Step B1: 先改测试**

`renderer/src/stores/stream.store.test.ts`：

1. 两处整体相等的断言补上 `epoch`：
   - `expect(__aggregatorStatsForTest('m')).toEqual({ size: 2, processed: 2 });` → `expect(__aggregatorStatsForTest('m')).toEqual({ size: 2, processed: 2, epoch: expect.any(Number) });`
   - `expect(__aggregatorStatsForTest('m')).toEqual({ size: 3, processed: 3 });` → 同理补 `epoch: expect.any(Number)`。
2. 「快路径」用例：删掉 `const eventsBefore = useStreamStore.getState().streams.get('m')!.events;`、`expect(useStreamStore.getState().streams.get('m')!.events).toBe(eventsBefore);` 与它们上方那两行解释数组引用的注释；在第一批之后加 `const epochBefore = __aggregatorStatsForTest('m')!.epoch;`，第二批之后加 `expect(__aggregatorStatsForTest('m')!.epoch).toBe(epochBefore);`，上方注释写「从头重建会换一个新的折叠、代数加一——代数相同就证明没有重建」。
3. 「纯重复批」用例：同样删掉 `eventsBefore` 与它的断言，换成批前记 `epochBefore`、批后 `toBe(epochBefore)`。
4. 「乱序批（序号回退）」用例：第一批之后记 `epochBefore`，第二批之后加 `expect(__aggregatorStatsForTest('m')!.epoch).toBe(epochBefore + 1);`（注释：回退且日志变了，从头重建）。
5. 「展开 thinking / 工具结果后继续实时批次」用例：在调 `expandToolResults` **之前**记 `epochBefore`（展开会让聚合器缓存失效，之后钩子暂时返回 `undefined`），实时批之后加 `expect(__aggregatorStatsForTest('m')!.epoch).toBe(epochBefore + 1);`（中间只有这一批、恰好一次从头重建）。
6. 在该 `describe` 末尾新增一条用例：

```ts
  it('reset 之后重建代数只增不减（代数是模块级计数器，不随 reset 归零）', () => {
    useStreamStore.getState().applyEventBatch([text(0, '甲')]);
    const epochBefore = __aggregatorStatsForTest('m')!.epoch;
    useStreamStore.getState().reset();
    expect(__aggregatorStatsForTest('m')).toBeUndefined();
    useStreamStore.getState().applyEventBatch([text(0, '甲')]);
    expect(__aggregatorStatsForTest('m')!.epoch).toBeGreaterThan(epochBefore);
  });
```

- [ ] **Step B2: 跑一遍，确认按预期失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/stream.store.test.ts`
Expected: 改动过的用例变红（`epoch` 现在是 `undefined`，`expect.any(Number)` 不匹配、`.epoch` 上的比较失败）；其余用例不受影响。

- [ ] **Step B3: 实现**

`renderer/src/stores/stream.store.ts`：

- 模块级新增 `let aggregatorEpoch = 0;` 与 `const builtEpochs = new WeakMap<StreamAggregator, number>();`（放在 `aggregators` 之后，注释写明：代数只增不减、`reset()` 不归零，`builtEpochs` 以折叠对象为键，所以不需要随 `aggregators.delete` 清理）。
- `rebuildAggregator`：在把新折叠登记进 `aggregators` 之前 `aggregatorEpoch += 1; builtEpochs.set(rebuilt, aggregatorEpoch);`。
- `__aggregatorStatsForTest`：返回类型改为 `{ size: number; processed: number; epoch: number } | undefined`，返回 `{ size: agg.size, processed: agg.processed, epoch: builtEpochs.get(agg)! }`（折叠只经 `rebuildAggregator` 进表，所以必有代数）。

- [ ] **Step B4: 跑一遍，确认通过**

Run: 同 Step B2。
Expected: 63 条全绿（原 62 + 1）。

- [ ] **Step B5: Commit**

```bash
git add renderer/src/stores/stream.store.ts renderer/src/stores/stream.store.test.ts
git commit -m "refactor(stream): 测试钩子返回折叠的重建代数，用例改比代数"
```

---

### Task 3: 文档与门禁

**Files:**
- Modify: `docs/specs/2026-12-25-stream-event-batch-incremental-design.md`（§5 的 T3 行、§7 新增一条、§8 新增门禁结果）
- Modify: `AGENTS.md`（「项目概述」与「架构关键点」两条目各追加一句）
- Modify: `docs/plans/2026-12-26-stream-event-followups.md`（文末「执行期核对」）

**Interfaces:**
- Consumes: Task 1 产出的十八个方法清单；Task 2 产出的 `epoch`。
- Produces: 无代码。

- [ ] **Step 1: 类型检查与 lint**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`（仓库根目录）
Expected: 两条都退 0。

- [ ] **Step 2: renderer 全量**

Run: `cd renderer && npx pnpm@9.0.0 vitest run`
Expected: 全绿；**核对汇总行**：应为 334 文件 / 5559 用例（main 侧 334 / 5557，加本批的 2 条用例）。数字对不上就如实报告。

- [ ] **Step 3: electron（先四个直接引用渲染层聚合器的文件，再全量）**

Run: `cd electron && node scripts/test.mjs tests/integration/restart-consistency.test.ts tests/integration/task-driven-e2e.test.ts tests/storage/event-compaction.test.ts tests/im/events-pruning.test.ts`
Expected: 4 个文件全过。

Run（真实库只读核对前后各一次：`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1' "SELECT name FROM workspaces" | wc -l` 与同一条命令接 `| shasum -a 256 | cut -c1-16`，只记数量与哈希）: `cd electron && node scripts/test.mjs`
Expected: 与基线 829 文件 / 10228 用例同量级；已知的环境偶红只有两条——`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`（深路径 worktree 的路径长度断言）与 `tests/sandbox/seatbelt-behavior.darwin.test.ts` 的探针用例（主分支的合并门禁里它们同样失败）。其它任何失败都如实报告，不去改与本批无关的测试。不要跑 `electron-rebuild` 或构建——本批不改主进程、不改依赖。

- [ ] **Step 4: 回填文档**

1. 设计稿 §5 的 T3 行：把方法清单改成十八个（在原十二个之后加 `slice` / `concat` / `flat` / `flatMap` / `toSorted` / `toReversed`），并把括注补全：「不含 `map` / `filter`——快照对段数组的 `map` 是 G1 允许的成本；也不监控靠迭代器的展开语法 / `Array.from` / `for…of`——带合成标记的消息每批快照有一次时间线的展开复制（D1），见 §7」。
2. 设计稿 §7 新增一条：`- **靠迭代器的整体遍历不在工作量锁的监控内**（已知盲区）：展开语法、Array.from、for…of 对日志做一次整体遍历约 0.03 ms @ 6 万事件、约 0.1 ms @ 20 万事件，耗时比锁要到约 140 万事件才抓得到。不监控是因为带合成标记的消息每批快照就有一次时间线的展开复制（D1）；给它开白名单会让「每批恰好一次」变成测试里的口子，不接受。`
3. 设计稿 §8 新增门禁结果一条（数字取自 Step 1–3）。
4. `AGENTS.md`：「项目概述」条目在「**真机验收待负责人在 Windows 上执行**」之前追加一句「**2026-12-26 合入后小项批次**（分支 `fix/stream-event-followups`，设计附录 C，计划 `docs/plans/2026-12-26-stream-event-followups.md`）：……」——写清五项各做了什么、门禁数字；「架构关键点」条目在「⑦ **回归锁 T1–T7**」那一句里把监控清单与已知盲区改准（十二个方法加六个整体复制方法；迭代器类不监控），并在「已知成本」后补「重建代数」一句（`__aggregatorStatsForTest` 的 `epoch` 是判断「折叠有没有被重建」的直接判据）。
5. 本计划文末「执行期核对」：执行中与计划有出入时逐条记录。

- [ ] **Step 5: Commit**

```bash
git add AGENTS.md docs/specs/2026-12-25-stream-event-batch-incremental-design.md docs/plans/2026-12-26-stream-event-followups.md
git commit -m "docs: 流式事件批次增量聚合——合入后小项批次的文档回填与门禁数字"
```

---

## 执行期核对（执行时填写）

执行方式：subagent-driven-development，三个任务逐个实现、评审。与计划的出入：

- Task 1：工作量锁的监控清单由计划的六个整体复制方法变成八个——评审指出同类的 ES2023 方法 `toSpliced` / `with` 也该在清单里，并入 Task 2 的派发、排在 A 部分之前（单独一个提交 `1311c2dc`；执行台账 R-1）。清单共二十个，设计附录 C ③ 与 §5 的 T3 行已同步改准。
- Task 2：先红阶段「纯重复批」那条用例没有变红（实现前两边的 `epoch` 都是 `undefined`）；实现后该断言有牙。评审的四条可选加固记在执行台账，未做。
- Task 3：门禁数字见设计稿 §8 与 `AGENTS.md`。
- Task 3：整分支终审指出已知盲区的折算数字初稿写成「约 140 万事件」——按那句话自己给的速率折算只到约 40 万；终审人与两轮定点复审人另做的独立微基准把几类复制分开量了，其中裸的展开语法 / `Array.from` 与带第二项非空的展开字面量两次测量相差约 2 倍——设计稿取两次的并集并明说不一致（裸的展开语法 / `Array.from` 约 0.03–0.09 ms、约 12–35 万事件；带第二项非空的展开字面量约 0.1–0.2 ms、约 5–11 万事件；对照：已在监控内的 `slice` 约 0.03–0.045 ms、约 25–35 万事件），见设计稿 §7 与附录 C ③。本计划 Task 3 Step 4 第 2 点里的那句是计划原文，未改，以设计稿为准。
