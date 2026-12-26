# 流式事件批次增量聚合——第二批合入后小项实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 `session.store` 的 `onIncomingEventBatch` 补上与 `applyEventBatch` 对等的两把回归锁（序号索引只按数组内容重建一次、一批推送里没有对大数组的全数组调用），并把上一批留下的四条可选的断言加固做掉——产品行为零变化。

**Architecture:** 只动渲染层的测试与一个只供测试的钩子。工作量锁的 spy 与方法清单从 `stream.store.test.ts` 抽到测试辅助模块 `renderer/src/stores/big-array-calls.ts`，两个 store 的测试共用；`session.store.ts` 加一个模块级计数器与钩子 `__eventSeqIndexBuildsForTest`。设计依据是设计稿附录 D。

**Tech Stack:** TypeScript（renderer，ESM）、Zustand、vitest（jsdom）、Node 24。

**Spec:** `docs/specs/2026-12-25-stream-event-batch-incremental-design.md` 的附录 D（执行者须连同附录 C、§4.4、§4.6、§5 一并阅读）

## Global Constraints

- 中文注释 / 文档 / 提交说明；Conventional Commits，每提交单一类型；**不动版本号**。
- TypeScript strict：禁止 `any` / `@ts-ignore` / `as any`（非空断言 `!` 允许）。
- Node 24：每条命令前先 `source ~/.nvm/nvm.sh && nvm use 24`。renderer 测试一律 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`。
- **产品行为零变化**：`session.store.ts` 的唯一改动是一个模块级计数器与一个只供测试的钩子；`onIncomingEventBatch` 的行为不变（按 seq 去重、保持首次出现顺序、原地追加、每批换容器、空批不 `set`）。
- **`applyEventBatch` 的工作量锁口径不变**：仍用二十个方法的清单，不含 `map` / `filter`。
- **既有断言不放宽**：Task 1 的改动只收紧；断言数量只增不减。黄金参照 `legacyAggregateEvents` 一个字不动。
- 测试辅助模块 `renderer/src/stores/big-array-calls.ts` 只被 `*.test.ts` 引用；应用打包产物里不得含它（Task 2 Step A4 核对）。
- 只做计划里写的事，不顺手改别的（YAGNI）。

## Review Focus

1. **共用 spy 抽出之后，`applyEventBatch` 那一侧的工作量锁口径必须一字未变**（二十个方法、不含 `map` / `filter`）。→ Task 2 Step A3：四个测试文件全绿、数量不变；Step A4：构建产物里不含这个辅助模块。
2. **监控窗口必须排在「首次建索引」之后**——数组第一次被遇到时合法地用了 `map`。→ Task 2 Step C1 的用例先推一批不进窗口；Step C3 的变异 (ii) 证明窗口里再出现 `map` 会红。
3. **数组被换掉时，只给被换的那条消息重建索引**，同一批里的另一条消息不重建。→ Task 2 Step B1 用例的第三个断言。
4. **空批不建索引**。→ Task 2 Step B1 用例里夹一个空批，断言计数不变。
5. **「每批重建一次序号集合」这种回归必须被抓住**——耗时比锁对它放得过。→ Task 2 Step C3 的变异 (ii)：行为锁与方法锁两条用例都要红。

---

### Task 1: 四条断言加固

**Files:**
- Modify: `renderer/src/stores/stream.store.test.ts`（「纯重复批」用例，约 `:710-721`；文件末尾的「reset 之后重建代数只增不减」用例，约 `:842-849`）

**Interfaces:**
- Consumes: `__aggregatorStatsForTest(messageId: string): { size: number; processed: number; epoch: number } | undefined`（已存在）。
- Produces: 无。

- [ ] **Step 1: 改「纯重复批」用例——补一句 `epoch` 是数字的断言，标题改准**

整条用例改成：

```ts
  it('纯重复批：结果不变，折叠不被重建（代数不变）', () => {
    useStreamStore.getState().applyEventBatch([text(0, '甲'), text(1, '乙')]);
    // 先钉住 epoch 是数字——否则下面对「代数相同」的比较在两边都是 undefined 时会空转
    expect(__aggregatorStatsForTest('m')).toEqual({ size: 2, processed: 2, epoch: expect.any(Number) });
    const prevStream = useStreamStore.getState().streams.get('m')!;
    const before = structuredClone(pick(prevStream));
    const epochBefore = __aggregatorStatsForTest('m')!.epoch;
    useStreamStore.getState().applyEventBatch([text(1, '乙')]);
    const afterStream = useStreamStore.getState().streams.get('m')!;
    expect(pick(afterStream)).toEqual(before);
    expect(__aggregatorStatsForTest('m')!.processed).toBe(2);
    // 从头重建会换一个新的折叠、代数加一——代数相同就证明没有重建
    expect(__aggregatorStatsForTest('m')!.epoch).toBe(epochBefore);
    // 每批仍产出新的 StreamState 对象（设计 §4.7 I5）
    expect(afterStream).not.toBe(prevStream);
  });
```

- [ ] **Step 2: 改「reset 之后」用例——由「变大」改成精确的「加一」，标题一起改**

整条用例改成：

```ts
  it('reset 之后代数不归零，重新出现的消息恰好重建一次（代数加一）', () => {
    useStreamStore.getState().applyEventBatch([text(0, '甲')]);
    const epochBefore = __aggregatorStatsForTest('m')!.epoch;
    useStreamStore.getState().reset();
    expect(__aggregatorStatsForTest('m')).toBeUndefined();
    useStreamStore.getState().applyEventBatch([text(0, '甲')]);
    expect(__aggregatorStatsForTest('m')!.epoch).toBe(epochBefore + 1);
  });
```

- [ ] **Step 3: 跑一遍，确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/stream.store.test.ts`
Expected: 63 条全绿——断言收紧后在现有实现上仍然成立。

- [ ] **Step 4: 两处变异自证（做完各自恢复）**

- **`with` 这把锁有牙**：在 `renderer/src/stores/stream.store.ts` 快路径里、`log.push(e)` 所在的 `for (const e of events) {` 之前临时加一行 `log.with(0, log[0]!);`，重跑 Step 3 的命令。Expected: 至少一条用例变红，失败信息里出现 `'with'`。
- **Step 1 补的断言有牙**：`stream.store.ts` 里有两处 `active = agg;`——快路径里一处（约 `:258`，不要动它）和回退路径里「纯重复批且折叠仍同步时保留原折叠」的 `else` 分支里一处（约 `:281`）。把**后者**临时改成 `active = rebuildAggregator(msgId, log);`，重跑。Expected: 「纯重复批」用例变红（代数变了）。

两处都用 `git checkout -- renderer/src/stores/stream.store.ts` 恢复，`git status --short` 里不能有这个文件。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/stores/stream.store.test.ts
git commit -m "test(stream): 纯重复批与 reset 两条用例的代数断言加固，标题改准"
```

---

### Task 2: `onIncomingEventBatch` 的两把锁

**Files:**
- Create: `renderer/src/stores/big-array-calls.ts`
- Modify: `renderer/src/stores/stream.store.test.ts:653-690`（删掉本地的清单与 spy，改从辅助模块导入）
- Modify: `renderer/src/stores/session.store.ts`（`eventSeqIndex` 声明之后；`onIncomingEventBatch` 里按内容建集合的分支）
- Modify: `renderer/src/stores/session.store.test.ts`（顶部导入；`describe('session.store — onIncomingEventBatch')` 末尾追加两条用例）

**Interfaces:**
- Consumes: `mkEvent(id: string, messageId: string, seq: number): MessageEventRow`（`session.store.test.ts:196`，已存在）。
- Produces:
  - `renderer/src/stores/big-array-calls.ts` 导出 `BIG_ARRAY_METHODS`（二十个方法）、`BIG_ARRAY_METHODS_STRICT`（二十个加 `map` / `filter`）、`type BigArrayMethod`、`bigArrayCallsDuring(threshold: number, run: () => void, methods?: readonly BigArrayMethod[]): string[]`（第三个参数缺省为 `BIG_ARRAY_METHODS`）。
  - `renderer/src/stores/session.store.ts` 导出 `__eventSeqIndexBuildsForTest(): number`（序号索引按数组内容重建的累计次数；模块级、只增不减，`reset()` 不归零）。

#### A. 把 spy 与方法清单抽成共用的辅助模块（行为不变）

- [ ] **Step A1: 新建 `renderer/src/stores/big-array-calls.ts`**

```ts
// renderer/src/stores/big-array-calls.ts
//
// 测试辅助：只被 *.test.ts 引用，不进应用打包。工作量锁用的全数组方法清单与 spy，
// session.store 与 stream.store 两个 store 的测试共用——方法清单只写一处，免得两边漂
//（设计 2026-12-25 附录 D）。
import { vi } from 'vitest';

/** 工作量锁监控的全数组方法。不含 map / filter：快照对段数组的 map（stream-aggregator.ts 的 snapshot）是设计
 *  G1 允许的 O(段数) 成本，加进来会在段数随事件数增长的形态里误报。
 *  整体复制类（slice / concat / flat / flatMap / toSorted / toReversed / toSpliced / with）自 2026-12-26 起也在监控内；靠迭代器的展开语法 /
 *  Array.from / for…of 不监控——带合成标记的消息每批快照有一次时间线的展开复制（设计 D1），监控了会误报。 */
export const BIG_ARRAY_METHODS = [
  'some', 'sort', 'indexOf', 'lastIndexOf', 'includes', 'find', 'findIndex',
  'forEach', 'every', 'reduce', 'findLast', 'findLastIndex',
  'slice', 'concat', 'flat', 'flatMap', 'toSorted', 'toReversed',
  'toSpliced', 'with',
] as const;

/** 严清单：用在「窗口里没有快照」的场合（如 session.store 的 onIncomingEventBatch）——那里没有合法的大数组 map，
 *  所以把 map / filter 也监控上。 */
export const BIG_ARRAY_METHODS_STRICT = [...BIG_ARRAY_METHODS, 'map', 'filter'] as const;

export type BigArrayMethod = (typeof BIG_ARRAY_METHODS_STRICT)[number];
type ArrayMethod = (this: unknown[], ...args: unknown[]) => unknown;

/** 监控「对大数组调用全数组方法」：run 执行期间给 Array.prototype 的 methods（缺省 BIG_ARRAY_METHODS）各装一个保留原行为的
 *  spy；调用者的 this.length > threshold 时记一次方法名。安装与执行都在 try 里，结束（含抛错）后在 finally 里逆序
 *  mockRestore，再返回记录——断言必须在它返回之后做，免得断言自身的数组操作被记进来 */
export function bigArrayCallsDuring(
  threshold: number,
  run: () => void,
  methods: readonly BigArrayMethod[] = BIG_ARRAY_METHODS,
): string[] {
  const hits: string[] = [];
  const spies: Array<{ mockRestore: () => void }> = [];
  // 方法名是联合类型时 vi.spyOn 的重载对不上——经一个 Record 视图取原方法与装 spy
  const proto = Array.prototype as unknown as Record<BigArrayMethod, ArrayMethod>;
  try {
    for (const name of methods) {
      const original = proto[name];
      spies.push(
        vi.spyOn(proto, name).mockImplementation(function (this: unknown[], ...args: unknown[]) {
          if (this.length > threshold) hits.push(name);
          return Reflect.apply(original, this, args);
        }),
      );
    }
    run();
  } finally {
    for (let i = spies.length - 1; i >= 0; i--) spies[i]!.mockRestore();
  }
  return hits;
}
```

- [ ] **Step A2: `stream.store.test.ts` 改为导入**

删掉它本地的 `BIG_ARRAY_METHODS`、两个类型别名与 `bigArrayCallsDuring`（约 `:653-690`，连同它们上方的注释）——这个文件里 `BIG_ARRAY_METHODS` 只在那个 spy 内部用到，五处用例调用的都只是 `bigArrayCallsDuring`。在文件顶部的导入里加一行 `import { bigArrayCallsDuring } from './big-array-calls';`（放在 `./stream.store` 那一行导入之后）。五处用例的调用一个字不改。

- [ ] **Step A3: 跑四个文件，确认口径未变**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/stream-aggregator.test.ts src/stores/stream.store.test.ts src/stores/session.store.test.ts src/stores/event-batch-cost.test.ts`
Expected: 全绿，数量与改前相同（64 / 63 / 147 / 2，共 276 条）。再跑 `npx pnpm@9.0.0 typecheck` 与 `npx pnpm@9.0.0 lint`（仓库根目录），都退 0。

- [ ] **Step A4: 核对构建产物里不含这个辅助模块**

Run: `cd renderer && npx pnpm@9.0.0 build`（约半分钟）之后 `grep -rl "toSpliced" renderer/dist | wc -l`（仓库根目录）
Expected: 0——方法清单只给测试用，没有被应用打包带走。（`renderer/dist` 是 gitignored 的，构建不会弄脏工作区。）

- [ ] **Step A5: Commit**

```bash
git add renderer/src/stores/big-array-calls.ts renderer/src/stores/stream.store.test.ts
git commit -m "test(stream): 工作量锁的 spy 与方法清单抽成两个 store 的测试共用的辅助模块"
```

#### B. 行为锁：序号索引只按数组内容重建一次（先红后绿）

- [ ] **Step B1: 先写用例**

`session.store.test.ts` 顶部从 `./session.store` 的导入里加上 `__eventSeqIndexBuildsForTest`；在 `describe('session.store — onIncomingEventBatch')` 的最后一条用例之后追加：

```ts
  it('序号索引只按数组内容重建一次：同一数组的后续批次与空批不重建，数组被换掉才给那一条重建', () => {
    const buildsBefore = __eventSeqIndexBuildsForTest();
    // 两条消息各是第一次出现 → 各建一次
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0), mkEvent('e2', 'm2', 0)]);
    expect(__eventSeqIndexBuildsForTest() - buildsBefore).toBe(2);
    // 数组没被换掉：后续批次与空批都不重建
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e3', 'm1', 1), mkEvent('e4', 'm2', 1)]);
    useSessionStore.getState().onIncomingEventBatch([]);
    expect(__eventSeqIndexBuildsForTest() - buildsBefore).toBe(2);
    // 模拟别的写点把 m1 的数组整个换掉（m2 的数组原样保留）→ 只有 m1 重建一次
    const m2List = useSessionStore.getState().eventsByMessage.get('m2')!;
    useSessionStore.setState({ eventsByMessage: new Map([['m1', [mkEvent('x5', 'm1', 5)]], ['m2', m2List]]) });
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e6', 'm1', 6), mkEvent('e5', 'm2', 2)]);
    expect(__eventSeqIndexBuildsForTest() - buildsBefore).toBe(3);
  });
```

- [ ] **Step B2: 跑一遍，确认按预期失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/session.store.test.ts`
Expected: 新用例变红（`__eventSeqIndexBuildsForTest` 还没有导出，调用它抛 `TypeError`）；其余 147 条不受影响。

- [ ] **Step B3: 实现**

`renderer/src/stores/session.store.ts`：

- 紧接 `const eventSeqIndex = new WeakMap<MessageEventRow[], Set<number>>();` 之后新增：
```ts
/** 测试钩子：序号索引按数组内容重建的累计次数（模块级、只增不减，reset() 不归零）。 */
let eventSeqIndexBuilds = 0;
export function __eventSeqIndexBuildsForTest(): number {
  return eventSeqIndexBuilds;
}
```
- `onIncomingEventBatch` 里按内容建集合的分支改成：
```ts
        let seqs = eventSeqIndex.get(list);
        if (seqs === undefined) {
          seqs = new Set(list.map((x) => x.seq));
          eventSeqIndex.set(list, seqs);
          eventSeqIndexBuilds += 1;
        }
```
  其余一行不动；`reset()` 不动（计数不归零）。

- [ ] **Step B4: 跑一遍，确认通过**

Run: 同 Step B2。Expected: 148 条全绿。

- [ ] **Step B5: Commit**

```bash
git add renderer/src/stores/session.store.ts renderer/src/stores/session.store.test.ts
git commit -m "test(stream): onIncomingEventBatch 补行为锁——序号索引只按数组内容重建一次"
```

#### C. 方法锁：一批推送里不对大数组做全数组调用

- [ ] **Step C1: 写用例**

`session.store.test.ts` 顶部加 `import { BIG_ARRAY_METHODS_STRICT, bigArrayCallsDuring } from './big-array-calls';`；在同一条用例（Step B1 那条）之后追加：

```ts
  it('一批推送里不对任何大数组做全数组调用（严清单，含 map / filter——这个窗口里没有快照）', () => {
    // 先遇到这个数组一次：建索引的那一批合法地用了 map，不进监控窗口
    const history = Array.from({ length: 40 }, (_, i) => mkEvent(`h${i}`, 'm1', i + 1));
    useSessionStore.setState({ eventsByMessage: new Map([['m1', history]]) });
    useSessionStore.getState().onIncomingEventBatch([mkEvent('n0', 'm1', 100)]);
    const hits = bigArrayCallsDuring(
      1,
      () => {
        useSessionStore.getState().onIncomingEventBatch([mkEvent('n1', 'm1', 101)]);
      },
      BIG_ARRAY_METHODS_STRICT,
    );
    expect(hits).toEqual([]);
  });
```

- [ ] **Step C2: 跑一遍**

Run: 同 Step B2。Expected: 149 条全绿——行为早已存在，这把锁是补的，所以直接是绿的。

- [ ] **Step C3: 两处变异自证（做完各自用 `git checkout -- renderer/src/stores/session.store.ts` 恢复）**

- **(i) 退回线性去重**：把 `if (seqs.has(e.seq)) continue;` 临时改成 `if (seqs.has(e.seq) || list.some((x) => x.seq === e.seq)) continue;`，重跑。Expected: 方法锁用例变红，失败信息里出现 `'some'`；行为锁用例不受影响。
- **(ii) 每批都重建序号集合**（本任务要堵的缺口——耗时比锁对它放得过）：把 `if (seqs === undefined) {` 临时改成 `if (seqs === undefined || true) {`，重跑。Expected: 行为锁用例变红（计数多增）**且**方法锁用例变红，失败信息里出现 `'map'`。

恢复后重跑：149 条全绿。

- [ ] **Step C4: Commit**

```bash
git add renderer/src/stores/session.store.test.ts
git commit -m "test(stream): onIncomingEventBatch 补方法锁——一批推送里不对大数组做全数组调用"
```

---

### Task 3: 文档与门禁

**Files:**
- Modify: `docs/specs/2026-12-25-stream-event-batch-incremental-design.md`（§5 的 T6 行；§8 新增门禁一条）
- Modify: `AGENTS.md`（「项目概述」与「架构关键点」两条目各追加一句）
- Modify: `docs/plans/2026-12-26-stream-event-followups-2.md`（文末「执行期核对」）

**Interfaces:**
- Consumes: Task 2 产出的两个清单与一个钩子。
- Produces: 无代码。

- [ ] **Step 1: 类型检查与 lint**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`（仓库根目录）
Expected: 两条都退 0。

- [ ] **Step 2: renderer 全量**

Run: `cd renderer && npx pnpm@9.0.0 vitest run`
Expected: 全绿；**核对汇总行**：应为 334 文件 / 5561 用例（main 侧 334 / 5559，加本批的 2 条）。数字对不上就如实报告。

- [ ] **Step 3: electron（四个直接引用渲染层聚合器的文件，再全量）**

Run: `cd electron && node scripts/test.mjs tests/integration/restart-consistency.test.ts tests/integration/task-driven-e2e.test.ts tests/storage/event-compaction.test.ts tests/im/events-pruning.test.ts`
Expected: 4 个文件全过。

Run（真实库只读核对前后各一次：`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1' "SELECT name FROM workspaces" | wc -l` 与同一条命令接 `| shasum -a 256 | cut -c1-16`，只记数量与哈希）: `cd electron && node scripts/test.mjs`
Expected: 与基线 829 文件 / 10228 用例同量级；已知的环境偶红只有两条——`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…` 与 `tests/sandbox/seatbelt-behavior.darwin.test.ts` 的探针用例。其它任何失败都如实报告，不去改与本批无关的测试。不要跑 `electron-rebuild`。

- [ ] **Step 4: 回填文档（文字由控制者在派发时原样给出）**

1. 设计稿 §5 的 T6 行：在「序号索引的类型必须是 `WeakMap`」之后补两把锁（重建计数钩子、严清单的方法锁；spy 与清单住在 `stores/big-array-calls.ts`）。
2. 设计稿 §8 新增本批的门禁一条（数字取自 Step 1–3）。
3. `AGENTS.md`：「架构关键点」条目在 ⑦ 的工作量锁那一句之后补 `onIncomingEventBatch` 的两把锁；「项目概述」条目在上一批那句之后追加本批一句（五项各做了什么、门禁数字）。
4. 本计划文末「执行期核对」：执行中与计划有出入时逐条记录。

- [ ] **Step 5: Commit**

```bash
git add AGENTS.md docs/specs/2026-12-25-stream-event-batch-incremental-design.md docs/plans/2026-12-26-stream-event-followups-2.md
git commit -m "docs: 流式事件批次增量聚合——第二批合入后小项的文档回填与门禁数字"
```

---

## 执行期核对（执行时填写）

执行方式：subagent-driven-development，三个任务逐个实现、评审。与计划的出入：

- Task 2 Step A4：计划让到构建产物里搜 `toSpliced`、预期 0——这个标记不唯一（Monaco 的 TypeScript worker 里自带 ES2023 标准库表，必然命中 1 处）。实现者如实报告后改用只属于新模块的四个字符串核对（`bigArrayCallsDuring`、`BIG_ARRAY_METHODS`、`big-array-calls`、`工作量锁`，全部 0）；控制者在最终分支头上重新构建复核，同样全部 0。计划原文未改。
- Task 1 Step 4 (a)：任务书字面是让把 `log.with(0, log[0]!)` 加在 `for (const e of events) {` 之前，实现者加在了循环体内（`log.push(e);` 之前）——实际结果 5 条用例变红、失败信息里有 `'with'`；Task 1 的审稿人按代码核过两种放法等价（五处用例的监控窗口里都有走快路径的批次，那一行放在循环前同样会命中），循环前的放法没有另跑一次。实际放法记在执行台账；计划原文未改。
