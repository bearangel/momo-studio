# 流式事件批次增量聚合实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 渲染层每收到一批流式事件，只处理本批新增的事件——每批成本不再随这条消息已累积的事件数增长，聚合结果与改前逐字相同。

**Architecture:** `lib/stream-aggregator.ts` 的 `aggregateEvents` 改成「可续算的折叠 + 纯投影快照」的薄包装，实时与全量两条路共用同一个折叠。`stores/stream.store.ts` 的 `applyEventBatch` 为每条消息缓存一个折叠，序号递增的批次只把新事件推进去，遇到重复 / 乱序 / 水合之后的第一批回退到全量重建。`stores/session.store.ts` 的 `onIncomingEventBatch` 改为原地追加，去重用以数组对象为键的 `WeakMap` 序号索引。

**Tech Stack:** TypeScript（renderer，ESM）、Zustand、vitest（jsdom）、Node 24。

**Spec:** `docs/specs/2026-12-25-stream-event-batch-incremental-design.md`（执行者须与计划一并阅读；§4 是设计本体，§5 是回归锁口径，附录 A / B 是已定的裁定）。

## Global Constraints

- 中文注释 / 文档；Conventional Commits；修复提交**不动版本号**。
- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`。
- Node 24：每条命令前 `nvm use 24`。renderer 测试一律 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`。
- 在 worktree `fix/stream-event-batch-incremental` 执行；跑 electron 套件前先 `cd electron && npx electron-rebuild -f -o better-sqlite3,keytar`，再 `npx pnpm@9.0.0 build`。
- **既有用例一条不改**：`renderer/src/lib/stream-aggregator.test.ts` 46 条、`renderer/src/stores/stream.store.test.ts` 47 条、`renderer/src/stores/session.store.test.ts` 141 条（本计划只往这三个文件追加）。
- `aggregateEvents(events: MessageEventRow[]): AggregatedStream` 的签名与语义不变；`StreamState` / `AggregatedStream` 的形状与字段不变。
- 合成标记的判定只认序号阈值 `THINKING_TRUNCATED_SEQ`（镜像主进程 `storage/messages/event-projection.ts`，由同步锁钉住），不看事件类型。
- 快路径不得对事件日志做全数组扫描或排序；不得对正在累积的长字符串取尾部。
- 等价锁的黄金参照是改前 `aggregateEvents` 的原样拷贝（来源提交 `52a67d1f`），不许手写简化版。
- 主进程、IPC、界面组件零改动；`electron/src/main/im/export-aggregator.ts`（配对规则的镜像实现）不动——实现中若发现不得不动配对规则，停下来重新评审。
- 测试保真度照 `momo-test-rules`：直接驱动生产 store 与聚合器，不 mock 被测对象。
- 每任务一个 commit；提交前跑该任务涉及的全部测试文件。

## Review Focus

1. **同一批里重复事件与新事件混合**（flush 边界回放：批内前几条是已有序号、后面是新的）→ 走回退路径，新事件不丢，结果等于全量（Task 4）。
2. **`payload.delta` 不是字符串**（畸形载荷：数字、缺失）→ 忽略该事件、不抛错，隐藏上下文的尾部串不被污染（Task 3）。
3. **一批里多条消息、各走各的路径**（一条乱序、一条正常）→ 逐消息独立判定，互不影响（Task 4）。
4. **带合成标记的消息被二次水合**（切走再切回）后继续实时输出 → 走快路径，结果等于全量（Task 4）。
5. **`reset()` 之后同一个 messageId 重新出现**（切换工作空间）→ 不带旧状态：聚合器缓存与序号索引都不串味（Task 4、Task 5）。

---

### Task 1: 合成标记常量镜像与同步锁

**Files:**
- Modify: `renderer/src/lib/stream-aggregator.ts`（文件顶部 import 之后追加导出）
- Test: `renderer/src/lib/stream-aggregator.test.ts`（文件末尾追加）

**Interfaces:**
- Consumes: 无。
- Produces（Task 2 起使用）:
  - `export const THINKING_TRUNCATED_SEQ = 1_000_000_000`
  - `export function isSyntheticMarkerSeq(seq: number): boolean`（`seq >= THINKING_TRUNCATED_SEQ`）

- [ ] **Step 1: 写失败测试**

在测试文件顶部补 `readFileSync`（`node:fs`）、`fileURLToPath`（`node:url`）、`path`（`node:path`） 与 `{ THINKING_TRUNCATED_SEQ, isSyntheticMarkerSeq }` 的导入，文件末尾追加：

```ts
describe('合成标记阈值（镜像主进程 event-projection.ts）', () => {
  it('THINKING_TRUNCATED_SEQ 与主进程同名常量数值相等（同步锁——两侧必须同一次提交一起改）', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(
      path.join(here, '../../..', 'electron/src/main/storage/messages/event-projection.ts'),
      'utf-8',
    );
    const m = /export const THINKING_TRUNCATED_SEQ = ([\d_]+);/.exec(src);
    expect(m).not.toBeNull();
    expect(THINKING_TRUNCATED_SEQ).toBe(Number(m![1]!.replace(/_/g, '')));
  });

  it('isSyntheticMarkerSeq：小于阈值为 false，大于等于阈值为 true', () => {
    expect(isSyntheticMarkerSeq(THINKING_TRUNCATED_SEQ - 1)).toBe(false);
    expect(isSyntheticMarkerSeq(THINKING_TRUNCATED_SEQ)).toBe(true);
  });
});
```

读主进程源码而不 import 的理由同 `member-status.test.ts` 文件头注释（主进程依赖原生模块，渲染层测试环境加载不了）。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/stream-aggregator.test.ts`
Expected: 2 条失败，报 `THINKING_TRUNCATED_SEQ` / `isSyntheticMarkerSeq` 未导出。

- [ ] **Step 3: 实现**

在 `stream-aggregator.ts` 的 import 之后按 Interfaces 的签名与取值追加常量与函数，注释写明：序号达到这个阈值的事件是线协议合成的标记（生产上只有 `thinking_truncated`），真实序号由数据库计数器分配、是小整数；与主进程常量由同步锁钉住。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/stream-aggregator.test.ts`
Expected: 全部通过（46 + 2）。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/lib/stream-aggregator.ts renderer/src/lib/stream-aggregator.test.ts
git commit -m "fix(stream): 渲染层镜像合成标记序号阈值并加同步锁"
```

---

### Task 2: 可续算的折叠（骨架）与黄金参照等价锁

**Files:**
- Modify: `renderer/src/lib/stream-aggregator.ts`（`aggregateEvents` 的实现体）
- Test: `renderer/src/lib/stream-aggregator.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `isSyntheticMarkerSeq`；`stripHiddenContext`（`./text-hygiene`）。
- Produces（Task 3、Task 4 使用）:
  ```ts
  export interface StreamAggregator {
    push(event: MessageEventRow): void;   // 按到达顺序处理一个事件
    snapshot(): AggregatedStream;         // 纯投影，不改内部状态，可重复调用
    readonly size: number;                // 已处理的事件数（含合成标记）
    readonly processed: number;           // 累计 push 次数
  }
  export function createStreamAggregator(): StreamAggregator;
  ```
  `aggregateEvents(events)` 签名不变，实现为「创建折叠 → 依次 `push` → `snapshot()`」。

- [ ] **Step 1: 拷入黄金参照（动 `aggregateEvents` 之前）**

先确认当前文件的 `aggregateEvents` 与来源提交一致：

Run: `git diff 52a67d1f -- renderer/src/lib/stream-aggregator.ts`
Expected: 只有 Task 1 追加的常量与函数，`aggregateEvents` 函数体无差异。

然后把 `aggregateEvents` 函数连同它内部的 `appendTextSegment` 原样拷进测试文件，改名 `legacyAggregateEvents`，函数上方注释写明「改前实现的黄金参照，原样取自 `52a67d1f`，不得修改」。它用到的 `AggregatedStream` / `StreamSegment` / `AggregatedDispatch` 从 `./stream-aggregator` 导入类型，`stripHiddenContext` 从 `./text-hygiene` 导入。

- [ ] **Step 2: 写失败测试**

在测试文件末尾追加。辅助函数：

```ts
function foldOf(chunks: MessageEventRow[][]): AggregatedStream {
  const agg = createStreamAggregator();
  for (const chunk of chunks) for (const e of chunk) agg.push(e);
  return agg.snapshot();
}
```

```ts
describe('折叠与全量等价（黄金参照）', () => {
  it('空序列：折叠与全量都等于黄金参照', () => {
    expect(foldOf([])).toEqual(legacyAggregateEvents([]));
    expect(aggregateEvents([])).toEqual(legacyAggregateEvents([]));
  });

  it('交错序列分三块推进，等于黄金参照', () => {
    const events = [
      ev(0, 'thinking_delta', { delta: '先想' }),
      ev(1, 'tool_call_start', { callId: 'c1', toolName: 'read_file', args: { path: 'a.ts' } }),
      ev(2, 'tool_call_result', { callId: 'c1', result: '内容', success: true }),
      ev(3, 'text_delta', { delta: '正文' }),
      ev(4, 'final', { status: 'done' }),
    ];
    expect(foldOf([events.slice(0, 2), events.slice(2, 4), events.slice(4)])).toEqual(legacyAggregateEvents(events));
    expect(aggregateEvents(events)).toEqual(legacyAggregateEvents(events));
  });

  it('终态收敛：aborted 终态带未配对工具与派发，等于黄金参照', () => {
    const events = [
      ev(0, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
      ev(1, 'tool_call_start', { callId: 'c2', toolName: 'dispatch:bg', args: { task: 'x' }, isDispatch: true, subStreamSessionId: 's1', subAgentName: '甲' }),
      ev(2, 'final', { status: 'aborted' }),
    ];
    expect(foldOf([events.slice(0, 1), events.slice(1)])).toEqual(legacyAggregateEvents(events));
  });

  it('终态后翻回 streaming 再来事件：收敛不得写回内部状态（每次快照都等于黄金参照）', () => {
    const events = [
      ev(0, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
      ev(1, 'final', { status: 'failed', error: '出错' }),
      ev(2, 'status_change', { status: 'streaming' }),
      ev(3, 'tool_call_result', { callId: 'c1', result: '迟到的真实结果', success: true }),
      ev(4, 'final', { status: 'done' }),
    ];
    const agg = createStreamAggregator();
    agg.push(events[0]!);
    agg.push(events[1]!);
    expect(agg.snapshot()).toEqual(legacyAggregateEvents(events.slice(0, 2)));
    agg.push(events[2]!);
    agg.push(events[3]!);
    expect(agg.snapshot()).toEqual(legacyAggregateEvents(events.slice(0, 4)));
    agg.push(events[4]!);
    expect(agg.snapshot()).toEqual(legacyAggregateEvents(events));
    expect(agg.size).toBe(5);
    expect(agg.processed).toBe(5);
  });

  it('乱序到达：折叠输出与全量对同一到达序的输出一致（防御性排序）', () => {
    const events = [ev(2, 'text_delta', { delta: '丙' }), ev(0, 'text_delta', { delta: '甲' }), ev(1, 'text_delta', { delta: '乙' })];
    expect(foldOf([events.slice(0, 1), events.slice(1)])).toEqual(legacyAggregateEvents(events));
    expect(aggregateEvents(events)).toEqual(legacyAggregateEvents(events));
  });

  it('合成标记夹在两批真实事件之间：时间线上标记在末尾，等于黄金参照', () => {
    const events = [
      ev(0, 'thinking_delta', { delta: '思考' }),
      ev(1, 'text_delta', { delta: '正文' }),
      ev(THINKING_TRUNCATED_SEQ, 'thinking_truncated', { fullChars: 8000 }),
      ev(2, 'text_delta', { delta: '续写' }),
    ];
    const out = foldOf([events.slice(0, 2), events.slice(2, 3), events.slice(3)]);
    expect(out).toEqual(legacyAggregateEvents(events));
    expect(out.events.map((e) => e.seq)).toEqual([0, 1, 2, THINKING_TRUNCATED_SEQ]);
  });

  it('含 <secrecy> 的正文（完整块与未闭合尾段）分块推进，等于黄金参照', () => {
    const events = [
      ev(0, 'text_delta', { delta: '可见<secrecy>隐藏</secrecy>后续' }),
      ev(1, 'text_delta', { delta: '结尾<secrecy>未闭合' }),
    ];
    expect(foldOf([events.slice(0, 1), events.slice(1)])).toEqual(legacyAggregateEvents(events));
  });
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/stream-aggregator.test.ts`
Expected: 「折叠与全量等价」下 7 条失败，报 `createStreamAggregator` 未导出；其余通过。

- [ ] **Step 4: 实现折叠**

按 spec §4.1–§4.3。事件类型分支从现循环体原样搬入 `push`。签名与测试定不了的三处算法如下：

```ts
// ① 段的写时复制：段对象与元数据并排存放，元数据记「已对外暴露」
//    修改已有段之前先调它——对外暴露过的对象永不被就地修改
private segForWrite(i: number): StreamSegment {
  if (this.meta[i]!.exposed) {
    this.segs[i] = { ...this.segs[i]! } as StreamSegment;
    this.meta[i] = { exposed: false };
  }
  return this.segs[i]!;
}

// ② push 的末尾：合成标记与真实事件分开登记，只有真实事件参与「到达序是否递增」
if (isSyntheticMarkerSeq(event.seq)) this.markers.push({ seq: event.seq, type: event.eventType });
else {
  if (this.timeline.length > 0 && this.timeline[this.timeline.length - 1]!.seq >= event.seq) this.realMonotonic = false;
  this.timeline.push({ seq: event.seq, type: event.eventType });
}
this.processed++;

// ③ snapshot：投影需要改写某个段时返回新对象，否则返回原段；只有原段被直接输出时才标「已暴露」
const outSegments = this.segs.map((seg, i) => {
  const projected = this.projectSegment(seg);   // 终态收敛 / 隐藏上下文剥离
  if (projected === seg) this.meta[i] = { ...this.meta[i]!, exposed: true };
  return projected;
});
const events = !this.realMonotonic
  ? [...this.timeline, ...this.markers].sort((a, b) => a.seq - b.seq)
  : this.markers.length > 0 ? [...this.timeline, ...this.markers] : this.timeline;
```

终态收敛、`toolCalls` / `dispatches` 的配对、隐藏上下文剥离都放在 `snapshot()` 里按 spec §4.2 做；本任务里隐藏上下文直接对平铺正文和各正文段调用 `stripHiddenContext`（标志优化留给 Task 3）。折叠的内部状态是原函数的局部变量（`thinking` / `text` / `status` / `streamError` / `thinkingTruncated` / `thinkingFullChars` / `todos` / `toolStarts` / `toolResults` / `dispatchStarts` / `dispatchStatuses`），`size` 与 `processed` 同值（每个事件各加一）。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/stream-aggregator.test.ts`
Expected: 全部通过。

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/stream.store.test.ts src/stores/session.store.test.ts`
Expected: 全部通过（`stream.store` 经 `aggregateEvents` 间接使用新实现）。

- [ ] **Step 6: Commit**

```bash
git add renderer/src/lib/stream-aggregator.ts renderer/src/lib/stream-aggregator.test.ts
git commit -m "fix(stream): aggregateEvents 改为可续算的折叠加纯投影快照（结果与改前逐字相同）"
```

---

### Task 3: 隐藏上下文标志、随机差分等价锁与对象身份锁

**Files:**
- Modify: `renderer/src/lib/stream-aggregator.ts`（`snapshot()` 的隐藏上下文部分与 `push` 的增量维护）
- Test: `renderer/src/lib/stream-aggregator.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `createStreamAggregator` / `StreamAggregator`、Task 1 的 `THINKING_TRUNCATED_SEQ`。
- Produces: 接口不变。折叠内部为平铺正文和每个正文段各维护一个「是否出现过开标签」标志，正文段另缓存剥离结果；取尾部用单独维护的短字符串（spec §4.5）。

- [ ] **Step 1: 写失败测试**

在测试文件顶部把 `vi` 加进 vitest 导入，从 `./text-hygiene` 导入 `stripHiddenContext`（下面断言里用的是替身），并把 `./text-hygiene` 的 `stripHiddenContext` 包一层可计数的替身（只替换依赖，不碰被测的聚合器）：

```ts
vi.mock('./text-hygiene', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./text-hygiene')>();
  return { ...actual, stripHiddenContext: vi.fn(actual.stripHiddenContext) };
});
```

文件末尾追加三组测试：

```ts
describe('隐藏上下文标志（没有开标签就不扫描）', () => {
  it('正文从没出现 <secrecy>：追加多批后快照不调用 stripHiddenContext', () => {
    vi.mocked(stripHiddenContext).mockClear();
    const agg = createStreamAggregator();
    for (let i = 0; i < 50; i++) agg.push(ev(i, 'text_delta', { delta: `第${i}段` }));
    agg.snapshot();
    expect(stripHiddenContext).not.toHaveBeenCalled();
  });

  it('开标签被增量边界切开（<sec | re | cy>）：仍然被识别并剥离，等于黄金参照', () => {
    const events = ['可见<sec', 're', 'cy>隐藏</secrecy>续写'].map((delta, i) => ev(i, 'text_delta', { delta }));
    const out = foldOf(events.map((e) => [e]));
    expect(out.text).toBe('可见续写');
    expect(out).toEqual(legacyAggregateEvents(events));
  });

  it('payload.delta 不是字符串（畸形载荷）：忽略、不抛错、尾部串不被污染', () => {
    const agg = createStreamAggregator();
    agg.push(ev(0, 'text_delta', { delta: '甲<sec' }));
    agg.push(ev(1, 'text_delta', { delta: 42 }));
    agg.push(ev(2, 'text_delta', {}));
    agg.push(ev(3, 'text_delta', { delta: 're' }));
    agg.push(ev(4, 'text_delta', { delta: 'cy>隐藏' }));
    const out = agg.snapshot();
    expect(out.text).toBe('甲');
    expect(out).toEqual(legacyAggregateEvents([
      ev(0, 'text_delta', { delta: '甲<sec' }),
      ev(1, 'text_delta', { delta: 42 }),
      ev(2, 'text_delta', {}),
      ev(3, 'text_delta', { delta: 're' }),
      ev(4, 'text_delta', { delta: 'cy>隐藏' }),
    ]));
  });

  it('快照之后继续追加：带开标签的正文段在写时复制之后仍被剥离，等于黄金参照', () => {
    const agg = createStreamAggregator();
    agg.push(ev(0, 'text_delta', { delta: '可见<secrecy>隐藏' }));
    agg.snapshot();   // 该段自此对外暴露；下一次追加会走写时复制
    agg.push(ev(1, 'text_delta', { delta: '更多</secrecy>后续' }));
    const out = agg.snapshot();
    expect(out.text).toBe('可见后续');
    expect(out).toEqual(legacyAggregateEvents([
      ev(0, 'text_delta', { delta: '可见<secrecy>隐藏' }),
      ev(1, 'text_delta', { delta: '更多</secrecy>后续' }),
    ]));
  });
});

describe('折叠快照的对象身份', () => {
  it('segments 每次是新数组；被追加的段是新对象，未变的段是同一对象，旧快照不被后续 push 改动', () => {
    const agg = createStreamAggregator();
    agg.push(ev(0, 'thinking_delta', { delta: '思考' }));
    agg.push(ev(1, 'text_delta', { delta: '甲' }));
    const s1 = agg.snapshot();
    agg.push(ev(2, 'text_delta', { delta: '乙' }));
    const s2 = agg.snapshot();
    expect(s2.segments).not.toBe(s1.segments);
    expect(s2.segments[0]).toBe(s1.segments[0]);
    expect(s2.segments[1]).not.toBe(s1.segments[1]);
    expect(s1.segments[1]).toEqual({ kind: 'text', text: '甲' });
    expect(s2.segments[1]).toEqual({ kind: 'text', text: '甲乙' });
  });

  it('工具结果到达：对应工具段换成新对象，旧快照里的仍是执行中', () => {
    const agg = createStreamAggregator();
    agg.push(ev(0, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }));
    const s1 = agg.snapshot();
    agg.push(ev(1, 'tool_call_result', { callId: 'c1', result: '输出', success: true }));
    const s2 = agg.snapshot();
    expect(s2.segments[0]).not.toBe(s1.segments[0]);
    expect(s1.segments[0]).toEqual({ kind: 'tool_call', callId: 'c1', toolName: 'bash', args: {}, result: null, success: null });
    expect(s2.toolCalls[0]).toEqual({ callId: 'c1', toolName: 'bash', args: {}, result: '输出', success: true });
  });

  it('events：没有合成标记时是同一个活数组；有合成标记时每次是新数组且标记在末尾', () => {
    const plain = createStreamAggregator();
    plain.push(ev(0, 'text_delta', { delta: 'a' }));
    const p1 = plain.snapshot();
    plain.push(ev(1, 'text_delta', { delta: 'b' }));
    const p2 = plain.snapshot();
    expect(p2.events).toBe(p1.events);
    expect(p2.events).toEqual([{ seq: 0, type: 'text_delta' }, { seq: 1, type: 'text_delta' }]);

    const marked = createStreamAggregator();
    marked.push(ev(0, 'text_delta', { delta: 'a' }));
    marked.push(ev(THINKING_TRUNCATED_SEQ, 'thinking_truncated', { fullChars: 8000 }));
    marked.push(ev(1, 'text_delta', { delta: 'b' }));
    const m1 = marked.snapshot();
    const m2 = marked.snapshot();
    expect(m1.events).not.toBe(m2.events);
    expect(m1.events.map((e) => e.seq)).toEqual([0, 1, THINKING_TRUNCATED_SEQ]);
  });
});

describe('折叠与全量等价（随机差分，固定种子）', () => {
  it('200 个随机序列 × 随机分块：折叠与全量都等于黄金参照', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rnd = mulberry32(seed);
      const events = randomEvents(rnd, 4 + Math.floor(rnd() * 60));
      const chunks = randomChunks(rnd, events);
      expect(foldOf(chunks)).toEqual(legacyAggregateEvents(events));
      expect(aggregateEvents(events)).toEqual(legacyAggregateEvents(events));
    }
  });
});
```

测试文件里补两个辅助函数（放在黄金参照之后）：

- `function mulberry32(seed: number): () => number`——任意确定性伪随机数发生器即可，同一种子必须产生同一串数。
- `function randomEvents(rnd: () => number, count: number): MessageEventRow[]`——按下面的分布造事件，`messageId` 恒 `'m1'`，`id` 为 `r${序号}`，`createdAt` 为序号：
  - 序号：默认比当前最大真实序号大 1；约 5% 的概率造一条序号回退的乱序事件；约 5% 的概率造合成标记（`thinking_truncated`，序号 `THINKING_TRUNCATED_SEQ`，`fullChars` 随机）。
  - 类型与载荷：`thinking_delta` / `text_delta`（`delta` 取自一个字符池，池里混有 `<secrecy>`、`</secrecy>`、`<sec`、`cy>` 片段；约 5% 的概率 `delta` 是数字或缺失）；`tool_call_start`（`callId` 取 `c0`…，约三成带 `isDispatch: true` 加 `subStreamSessionId` / `subAgentName`）；`tool_call_result`（`callId` 取已有的或没出现过的；可带 `truncated: true` 加 `fullLength`；约两成带 `subStatus`，取 `completed` / `failed` / `timeout` / `dispatched` 之一）；`dispatch_start` / `dispatch_result`；`todo_update`（`todos` 为数组）；`status_change`（`streaming` / `done` / `failed` / `aborted`）；`final`（可带 `error`、`reason: 'budget_exhausted'`、或非法 `status`）；`segment_boundary`；`steer`。
- `function randomChunks(rnd: () => number, events: MessageEventRow[]): MessageEventRow[][]`——保持顺序，每块 1 到 6 条。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/stream-aggregator.test.ts`
Expected: 「正文从没出现 `<secrecy>`：…不调用 `stripHiddenContext`」失败（Task 2 的实现无条件调用）；其余新增用例通过。若随机差分或畸形载荷用例失败，说明 Task 2 的折叠与改前有出入——先修到通过再继续，不要改测试。

- [ ] **Step 3: 实现隐藏上下文标志**

按 spec §4.5：`push` 追加正文增量时，用「单独维护的尾部短字符串（最近 8 个字符）+ 本增量」判断是否出现 `<secrecy>`，命中就把平铺正文的标志或该正文段的标志置真，然后更新尾部短字符串；只有 `typeof delta === 'string'` 时才做这两步。`snapshot()` 只对标志为真的串调用 `stripHiddenContext`；正文段的剥离结果缓存在段元数据上，该段再次被修改时清除缓存。`thinking` 不剥离（不变）。

写时复制克隆段的时候（Task 2 的 `segForWrite`），元数据里的开标签标志必须带到新段上，只清除剥离缓存——Task 2 的示例写的是整条元数据换成 `{ exposed: false }`，那时元数据只有这一个字段；这里要改成保留标志。标志一旦为真就不会回退（追加只会让正文更长）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/stream-aggregator.test.ts`
Expected: 全部通过。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/lib/stream-aggregator.ts renderer/src/lib/stream-aggregator.test.ts
git commit -m "fix(stream): 折叠快照的隐藏上下文按增量维护标志（没有开标签不扫描）并补随机差分与对象身份锁"
```

---

### Task 4: `applyEventBatch` 的增量路径与回退路径

**Files:**
- Modify: `renderer/src/stores/stream.store.ts`（`applyEventBatch`、`hydrateFromEvents` / `expandThinking` / `expandToolResults` 末尾、`reset`、新增测试钩子）
- Test: `renderer/src/stores/stream.store.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `createStreamAggregator` / `StreamAggregator`、Task 1 的 `isSyntheticMarkerSeq`、既有 `aggregateEvents`。
- Produces:
  - 模块级缓存 `const aggregators = new Map<string, StreamAggregator>()`（与 `eventLogByMessage` 同生命周期）。
  - `export function __aggregatorStatsForTest(messageId: string): { size: number; processed: number } | undefined`（仅供测试读某条消息的折叠计数；没有折叠时返回 `undefined`）。
  - `applyEventBatch(batch)` 的签名与对外行为不变。

- [ ] **Step 1: 写失败测试**

测试文件顶部把 `__aggregatorStatsForTest` 加进 `./stream.store` 的导入；`aggregateEvents`、`AggregatedStream`、`THINKING_TRUNCATED_SEQ` 从 `../lib/stream-aggregator` 导入。文件末尾追加辅助函数与测试（下面两个 describe 开头各加 `beforeEach(() => { useStreamStore.getState().reset(); });`，避免前一组留下的状态影响后一组的计数断言）：

```ts
/** 全量口径：按 seq 去重并升序后交给 aggregateEvents */
function fullOf(events: MessageEventRow[]): AggregatedStream {
  const unique = [...new Map(events.map((e) => [e.seq, e] as const)).values()];
  return aggregateEvents(unique.sort((a, b) => a.seq - b.seq));
}
/** 取聚合字段做比较（messageId / startedAt / lastEventAt 另行断言） */
function pick(s: AggregatedStream) {
  const { thinking, text, toolCalls, todos, dispatches, status, error, thinkingTruncated, thinkingFullChars, events, segments } = s;
  return { thinking, text, toolCalls, todos, dispatches, status, error, thinkingTruncated, thinkingFullChars, events, segments };
}
function expectEqualsFull(messageId: string, events: MessageEventRow[]): void {
  expect(pick(useStreamStore.getState().streams.get(messageId)!)).toEqual(pick(fullOf(events)));
}
/** 监控「对大数组调用全数组方法」：run 执行期间对 Array.prototype 的 some / sort / indexOf / lastIndexOf /
 *  includes / find / findIndex 各装一个保留原行为的 spy；调用者的 this.length > threshold 时记一次方法名。
 *  run 结束（含抛错）后在 finally 里逐个 mockRestore，再返回记录——断言必须在它返回之后做，
 *  免得断言自身的数组操作被记进来 */
function bigArrayCallsDuring(threshold: number, run: () => void): string[] {
  // 逐个 vi.spyOn(Array.prototype, '<方法名>').mockImplementation(function (this: unknown[], ...) { ... })：
  // this.length > threshold 时记下方法名，然后转调原方法
}
```

```ts
describe('applyEventBatch 增量路径与回退路径（设计 2026-12-25 §4.4）', () => {
  const text = (seq: number, delta: string) => mkEvent('m', seq, 'text_delta', { delta });

  it('快路径：序号递增的批次只把新事件推进折叠，每批之后等于全量', () => {
    useStreamStore.getState().applyEventBatch([text(0, '甲'), text(1, '乙')]);
    expect(__aggregatorStatsForTest('m')).toEqual({ size: 2, processed: 2 });
    useStreamStore.getState().applyEventBatch([text(2, '丙')]);
    expect(__aggregatorStatsForTest('m')).toEqual({ size: 3, processed: 3 });
    expectEqualsFull('m', [text(0, '甲'), text(1, '乙'), text(2, '丙')]);
  });

  it('纯重复批：结果不变，折叠不被重建（processed 不变）', () => {
    useStreamStore.getState().applyEventBatch([text(0, '甲'), text(1, '乙')]);
    const before = structuredClone(pick(useStreamStore.getState().streams.get('m')!));
    useStreamStore.getState().applyEventBatch([text(1, '乙')]);
    expect(pick(useStreamStore.getState().streams.get('m')!)).toEqual(before);
    expect(__aggregatorStatsForTest('m')!.processed).toBe(2);
  });

  it('乱序批（序号回退）：走回退路径，三条都在，等于全量', () => {
    useStreamStore.getState().applyEventBatch([text(0, '甲'), text(2, '丙')]);
    useStreamStore.getState().applyEventBatch([text(1, '乙')]);
    expectEqualsFull('m', [text(0, '甲'), text(1, '乙'), text(2, '丙')]);
  });

  it('同一批里重复事件与新事件混合（flush 边界回放）：新事件不丢，等于全量', () => {
    useStreamStore.getState().applyEventBatch([text(0, '甲'), text(1, '乙')]);
    useStreamStore.getState().applyEventBatch([text(1, '乙'), text(2, '丙'), text(0, '甲'), text(3, '丁')]);
    expectEqualsFull('m', [text(0, '甲'), text(1, '乙'), text(2, '丙'), text(3, '丁')]);
  });

  it('展开 thinking / 工具结果后继续实时批次：等于全量', () => {
    useStreamStore.getState().applyEventBatch([
      mkEvent('m', 0, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
      mkEvent('m', 1, 'tool_call_result', { callId: 'c1', result: '预览', success: true, truncated: true, fullLength: 900 }),
    ]);
    useStreamStore.getState().expandToolResults('m', [{ seq: 1, callId: 'c1', result: '全量结果' }]);
    useStreamStore.getState().applyEventBatch([text(2, '后续')]);
    expect(useStreamStore.getState().streams.get('m')!.toolCalls[0]!.result).toBe('全量结果');
    expectEqualsFull('m', [
      mkEvent('m', 0, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
      mkEvent('m', 1, 'tool_call_result', { callId: 'c1', result: '全量结果', success: true }),
      text(2, '后续'),
    ]);
  });

  it('展开 thinking 后继续实时批次：等于全量', () => {
    useStreamStore.getState().applyEventBatch([
      mkEvent('m', 0, 'thinking_delta', { delta: '预览' }),
      text(1, '正文'),
    ]);
    useStreamStore.getState().expandThinking('m', [{ seq: 0, delta: '完整思考' }], undefined);
    useStreamStore.getState().applyEventBatch([text(2, '后续')]);
    expectEqualsFull('m', [
      mkEvent('m', 0, 'thinking_delta', { delta: '完整思考' }),
      text(1, '正文'),
      text(2, '后续'),
    ]);
  });

  it('实时批次里出现合成标记（生产上不会发生）：走回退路径，结果等于全量', () => {
    useStreamStore.getState().applyEventBatch([text(0, '甲')]);
    const marker = mkEvent('m', THINKING_TRUNCATED_SEQ, 'thinking_truncated', { fullChars: 8000 });
    useStreamStore.getState().applyEventBatch([text(1, '乙'), marker]);
    expectEqualsFull('m', [text(0, '甲'), text(1, '乙'), marker]);
    expect(useStreamStore.getState().streams.get('m')!.thinkingTruncated).toBe(true);
  });

  it('终态 → status_change streaming → 新工具调用 → 再终态：等于全量', () => {
    useStreamStore.getState().applyEventBatch([text(0, '甲'), mkEvent('m', 1, 'final', { status: 'failed', error: '出错' })]);
    useStreamStore.getState().applyEventBatch([
      mkEvent('m', 2, 'status_change', { status: 'streaming' }),
      mkEvent('m', 3, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
    ]);
    useStreamStore.getState().applyEventBatch([
      mkEvent('m', 4, 'tool_call_result', { callId: 'c1', result: '输出', success: true }),
      mkEvent('m', 5, 'final', { status: 'done' }),
    ]);
    expectEqualsFull('m', [
      text(0, '甲'),
      mkEvent('m', 1, 'final', { status: 'failed', error: '出错' }),
      mkEvent('m', 2, 'status_change', { status: 'streaming' }),
      mkEvent('m', 3, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
      mkEvent('m', 4, 'tool_call_result', { callId: 'c1', result: '输出', success: true }),
      mkEvent('m', 5, 'final', { status: 'done' }),
    ]);
  });

  it('历史加载带合成标记后续流（重启后恢复任务）：仍走快路径，结果等于全量', () => {
    const history = [text(0, '甲'), text(1, '乙'), mkEvent('m', 2, 'final', { status: 'failed', error: '进程中断' })];
    useStreamStore.getState().hydrateFromEvents(
      'm',
      [...history, mkEvent('m', THINKING_TRUNCATED_SEQ, 'thinking_truncated', { fullChars: 8000 })],
      undefined,
    );
    const resume = [mkEvent('m', 3, 'status_change', { status: 'streaming' }), text(4, '续写')];
    useStreamStore.getState().applyEventBatch(resume);   // 水合之后的第一批走回退（重建）
    expect(bigArrayCallsDuring(2, () => useStreamStore.getState().applyEventBatch([text(5, '再续')]))).toEqual([]);
    expectEqualsFull('m', [...history, ...resume, text(5, '再续')]);
    expect(useStreamStore.getState().streams.get('m')!.thinkingTruncated).toBe(true);
  });

  it('带合成标记的消息被二次水合（切走再切回）后继续实时输出：走快路径，结果等于全量', () => {
    useStreamStore.getState().hydrateFromEvents(
      'm',
      [text(0, '甲'), mkEvent('m', THINKING_TRUNCATED_SEQ, 'thinking_truncated', { fullChars: 8000 })],
      undefined,
    );
    useStreamStore.getState().applyEventBatch([text(1, '乙')]);
    useStreamStore.getState().hydrateFromEvents(
      'm',
      [text(0, '甲'), text(1, '乙'), mkEvent('m', THINKING_TRUNCATED_SEQ, 'thinking_truncated', { fullChars: 8000 })],
      undefined,
    );
    useStreamStore.getState().applyEventBatch([text(2, '丙')]);
    expect(bigArrayCallsDuring(3, () => useStreamStore.getState().applyEventBatch([text(3, '丁')]))).toEqual([]);
    expectEqualsFull('m', [text(0, '甲'), text(1, '乙'), text(2, '丙'), text(3, '丁')]);
  });

  it('一批里多条消息各走各的路径：乱序的那条回退，正常的那条不受影响', () => {
    const a = (seq: number) => mkEvent('a', seq, 'text_delta', { delta: `a${seq}` });
    const b = (seq: number) => mkEvent('b', seq, 'text_delta', { delta: `b${seq}` });
    useStreamStore.getState().applyEventBatch([a(0), a(2), b(0)]);
    useStreamStore.getState().applyEventBatch([a(1), b(1)]);
    expectEqualsFull('a', [a(0), a(1), a(2)]);
    expectEqualsFull('b', [b(0), b(1)]);
    expect(__aggregatorStatsForTest('a')!.processed).toBe(3);   // 回退重建后为 3
    expect(__aggregatorStatsForTest('b')!.processed).toBe(2);   // 全程快路径
  });

  it('reset 之后同一个 messageId 重新出现：不带旧状态', () => {
    useStreamStore.getState().applyEventBatch([text(0, '旧')]);
    useStreamStore.getState().reset();
    expect(__aggregatorStatsForTest('m')).toBeUndefined();
    useStreamStore.getState().applyEventBatch([text(5, '新')]);
    expect(useStreamStore.getState().streams.get('m')!.text).toBe('新');
    expect(useStreamStore.getState().streams.get('m')!.events).toEqual([{ seq: 5, type: 'text_delta' }]);
  });
});

describe('每批的工作量与消息历史长度无关（设计 2026-12-25 G1）', () => {
  function feed(messageId: string, fromSeq: number, count: number, alternate: boolean): MessageEventRow[] {
    const batch: MessageEventRow[] = [];
    for (let i = 0; i < count; i++) {
      const seq = fromSeq + i;
      const type = alternate && seq % 2 === 0 ? 'thinking_delta' : 'text_delta';
      batch.push(mkEvent(messageId, seq, type, { delta: `片段${seq}` }));
    }
    useStreamStore.getState().applyEventBatch(batch);
    return batch;
  }

  it('6 万事件分批喂入：每批只处理本批事件，批内没有对大数组的全数组调用', () => {
    for (let b = 0; b < 2000; b++) {
      const before = __aggregatorStatsForTest('m')?.processed ?? 0;
      if (b === 10 || b === 500 || b === 1999) {
        expect(bigArrayCallsDuring(30, () => feed('m', b * 30, 30, false))).toEqual([]);
      } else {
        feed('m', b * 30, 30, false);
      }
      expect(__aggregatorStatsForTest('m')!.processed - before).toBe(30);
    }
    // 正文 = 6 万个「片段」（2 字）+ 序号 0…59999 的十进制位数之和（288890）
    expect(useStreamStore.getState().streams.get('m')!.text.length).toBe(120_000 + 288_890);
  });

  it('200 事件的消息与 2 万事件的消息处理同一批：工作量计数相等，都没有全数组调用', () => {
    for (let i = 0; i < 200; i += 30) feed('small', i, Math.min(30, 200 - i), false);
    for (let i = 0; i < 20_000; i += 30) feed('big', i, 30, false);
    // 各自取大于自己末尾序号的序号，两条才都走快路径（给 big 用 900 是乱序，会走回退）
    const batch = [mkEvent('small', 900, 'text_delta', { delta: '同一批' }), mkEvent('big', 20_000, 'text_delta', { delta: '同一批' })];
    const beforeSmall = __aggregatorStatsForTest('small')!.processed;
    const beforeBig = __aggregatorStatsForTest('big')!.processed;
    expect(bigArrayCallsDuring(2, () => useStreamStore.getState().applyEventBatch(batch))).toEqual([]);
    expect(__aggregatorStatsForTest('small')!.processed - beforeSmall).toBe(1);
    expect(__aggregatorStatsForTest('big')!.processed - beforeBig).toBe(1);
  });

  it('逐事件交替形态（段数随事件数增长）：工作量仍只跟本批有关', () => {
    for (let b = 0; b < 200; b++) {
      const before = __aggregatorStatsForTest('alt')?.processed ?? 0;
      if (b === 150) {
        expect(bigArrayCallsDuring(30, () => feed('alt', b * 30, 30, true))).toEqual([]);
      } else {
        feed('alt', b * 30, 30, true);
      }
      expect(__aggregatorStatsForTest('alt')!.processed - before).toBe(30);
    }
    expect(useStreamStore.getState().streams.get('alt')!.segments.length).toBe(6_000);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/stream.store.test.ts`
Expected: 既有 47 条通过；新增用例里凡断言 `__aggregatorStatsForTest` 或断言「走快路径（没有全数组调用）」的失败（前者因钩子未导出，后者因改前每批都全量扫描），只断言「结果等于全量」的六条（乱序批、混合批、展开工具结果、展开 thinking、终态翻转、实时批含合成标记）在改前也通过——它们是行为锁，不是红绿锁。

- [ ] **Step 3: 实现**

按 spec §4.4 重写 `applyEventBatch`：

```
按 messageId 分组（保持批内顺序）→ 对每组：
  log = eventLogByMessage.get(msgId) ?? []；agg = aggregators.get(msgId)
  lastReal = 从 log 末尾往前跳过 isSyntheticMarkerSeq(seq) 的事件得到的 seq（没有则为 -Infinity）
  快路径 = agg 存在 且 agg.size === log.length
        且 events 全部 !isSyntheticMarkerSeq(e.seq)
        且 events 批内 seq 严格递增 且 events[0].seq > lastReal
  快路径：逐个 log.push(e)、agg.push(e)；log 为新建数组时 eventLogByMessage.set(msgId, log)
  回退路径：现逻辑（按 seq 去重后并入、整体按 seq 排序），再 aggregators.set(msgId, 从头折叠 log)
  快照 → newStreams.set(msgId, { ...snapshot, messageId, startedAt: log[0]?.createdAt ?? Date.now(), lastEventAt })
```

`lastEventAt` 的取值、`startedAt`、断网签名检测、`set` 的写法保持不变。另外三处：

- `hydrateFromEvents` / `expandThinking` / `expandToolResults` 在 `eventLogByMessage.set(messageId, merged)` 之后加 `aggregators.delete(messageId)`。
- `reset()` 里加 `aggregators.clear()`。
- 新增导出 `__aggregatorStatsForTest`，返回 `{ size: agg.size, processed: agg.processed }`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/stream.store.test.ts`
Expected: 全部通过。

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/session.store.test.ts`
Expected: 全部通过（订阅接线用例经 `applyEventBatch`）。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/stores/stream.store.ts renderer/src/stores/stream.store.test.ts
git commit -m "fix(stream): applyEventBatch 改为增量聚合——快路径只处理本批新增事件，重复/乱序/水合后回退全量重建"
```

---

### Task 5: `onIncomingEventBatch` 改为原地追加与 `WeakMap` 序号索引

**Files:**
- Modify: `renderer/src/stores/session.store.ts`（`onIncomingEventBatch`，约 687–700 行）
- Test: `renderer/src/stores/session.store.test.ts`（`describe('session.store — onIncomingEventBatch')` 内追加）

**Interfaces:**
- Consumes: 无。
- Produces: 模块级 `const eventSeqIndex = new WeakMap<MessageEventRow[], Set<number>>()`。`onIncomingEventBatch(batch)` 的签名不变。

- [ ] **Step 1: 写失败测试**

在 `describe('session.store — onIncomingEventBatch')` 的最后一条用例之后追加（文件顶部补 `readFileSync` / `fileURLToPath` / `path` 导入）：

```ts
it('数组原地增长：第二批后还是同一个数组对象，容器（Map）每批换新', () => {
  useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0)]);
  const arr = useSessionStore.getState().eventsByMessage.get('m1');
  const mapBefore = useSessionStore.getState().eventsByMessage;
  useSessionStore.getState().onIncomingEventBatch([mkEvent('e2', 'm1', 1)]);
  expect(useSessionStore.getState().eventsByMessage.get('m1')).toBe(arr);
  expect(arr).toHaveLength(2);
  expect(useSessionStore.getState().eventsByMessage).not.toBe(mapBefore);
});

it('同 seq 不同 id 不追加（去重按 seq）', () => {
  useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0)]);
  useSessionStore.getState().onIncomingEventBatch([mkEvent('e1-dup', 'm1', 0)]);
  expect(useSessionStore.getState().eventsByMessage.get('m1)).toHaveLength(1);
});

it('数组被别的写点换成新数组后：去重按新数组来，不丢新事件', () => {
  useSessionStore.getState().onIncomingEventBatch([mkEvent('e0', 'm1', 0), mkEvent('e1', 'm1', 1)]);
  // 模拟 selectSession / loadOlder / reloadMessages 把该消息的数组整个换掉
  useSessionStore.setState({ eventsByMessage: new Map([['m1', [mkEvent('x5', 'm1', 5)]]]) });
  useSessionStore.getState().onIncomingEventBatch([mkEvent('dup5', 'm1', 5), mkEvent('e6', 'm1', 6)]);
  const arr = useSessionStore.getState().eventsByMessage.get('m1')!;
  expect(arr.map((e) => e.seq)).toEqual([5, 6]);
});

it('reset（登出）之后同一个 messageId 重新出现：从空开始，不串味', () => {
  useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0)]);
  useSessionStore.getState().reset();
  useSessionStore.getState().onIncomingEventBatch([mkEvent('e0', 'm1', 0)]);
  expect(useSessionStore.getState().eventsByMessage.get('m1')!.map((e) => e.id)).toEqual(['e0']);
});

it('序号索引以数组对象为键（WeakMap），函数体不再逐事件复制数组（源码锁）', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(path.join(here, 'session.store.ts'), 'utf-8');
  expect(src).toContain('new WeakMap<MessageEventRow[], Set<number>>()');
  expect(src).not.toContain('[...list, e]');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/session.store.test.ts`
Expected: 「数组原地增长」与「序号索引以数组对象为键」失败；其余三条通过（现实现的去重结果本来就正确）。

- [ ] **Step 3: 实现**

按 spec §4.6 重写 `onIncomingEventBatch`：

```
if (batch.length === 0) return;                       // 既有：空批不 set
set((state) => {
  const next = new Map(state.eventsByMessage);        // 每批换一次容器（与现行为一致：重复批也换）
  for (const e of batch) {
    let list = next.get(e.messageId);
    if (list === undefined) { list = []; next.set(e.messageId, list); }
    let seqs = eventSeqIndex.get(list);               // 数组被别的写点换过时这里是 undefined → 按新数组重建
    if (seqs === undefined) { seqs = new Set(list.map((x) => x.seq)); eventSeqIndex.set(list, seqs); }
    if (seqs.has(e.seq)) continue;
    list.push(e);                                     // 原地追加；数组对象不变，WeakMap 的键不变
    seqs.add(e.seq);
  }
  return { eventsByMessage: next };
});
```

数组对象在批与批之间保持不变，所以 `WeakMap` 的键稳定；被别的写点换成新数组后，新数组没有索引条目，第一次遇到时按内容重建。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/session.store.test.ts`
Expected: 全部通过（141 + 5）。

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/stream.store.test.ts`
Expected: 全部通过。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/stores/session.store.ts renderer/src/stores/session.store.test.ts
git commit -m "fix(stream): onIncomingEventBatch 改为原地追加，去重用以数组为键的 WeakMap 序号索引"
```

---

### Task 6: 耗时比锁（历史长度不影响每批耗时）

**Files:**
- Create: `renderer/src/stores/event-batch-cost.test.ts`

**Interfaces:**
- Consumes: Task 4、Task 5 之后的 `useSessionStore.getState().onIncomingEventBatch` 与 `useStreamStore.getState().applyEventBatch`。
- Produces: 无（只有测试）。

- [ ] **Step 1: 写测试**

```ts
// renderer/src/stores/event-batch-cost.test.ts
//
// 耗时比锁（设计 2026-12-25 §5 T4）：每批推送的处理耗时不随这条消息已累积的事件数增长。
// 背景：2026-12-25 生产卡顿——一条约 20 万事件的消息让每批耗时近 100 毫秒、主线程满载。
// 只隔离「历史长度」这一个变量：纯正文增量，段数与工具调用数都不随喂入增长。
import { describe, it, expect, beforeEach } from 'vitest';
import { useSessionStore } from './session.store';
import { useStreamStore } from './stream.store';
import type { MessageEventRow } from '../ipc/types';

const BATCH = 30;
const DELTA = '这是一段用于计时的正文增量文字，长度接近真实输出的一个流式片段。';

function batchOf(messageId: string, fromSeq: number, alternate = false): MessageEventRow[] {
  return Array.from({ length: BATCH }, (_, i) => {
    const seq = fromSeq + i;
    return {
      id: `e-${messageId}-${seq}`,
      messageId,
      seq,
      eventType: alternate && seq % 2 === 0 ? 'thinking_delta' : 'text_delta',
      payload: { delta: DELTA },
      createdAt: seq,
    };
  });
}
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}
function feed(messageId: string, batches: number, alternate = false): number[] {
  const perBatch: number[] = [];
  for (let b = 0; b < batches; b++) {
    const batch = batchOf(messageId, b * BATCH, alternate);
    const t0 = performance.now();
    useSessionStore.getState().onIncomingEventBatch(batch);
    useStreamStore.getState().applyEventBatch(batch);
    perBatch.push(performance.now() - t0);
  }
  return perBatch;
}

describe('每批处理耗时不随消息历史长度增长', () => {
  beforeEach(() => {
    useSessionStore.getState().reset();
    useStreamStore.getState().reset();
  });

  it('6 万条正文增量按 30 一批：后 20 批耗时的中位数不超过前 20 批中位数的 4 倍', () => {
    const perBatch = feed('m-cost', 2000);
    const first = median(perBatch.slice(0, 20));
    const last = median(perBatch.slice(-20));
    console.info(`[event-batch-cost] 前 20 批中位数 ${first.toFixed(4)} ms，后 20 批中位数 ${last.toFixed(4)} ms`);
    expect(useStreamStore.getState().streams.get('m-cost')!.text.length).toBe(2000 * BATCH * DELTA.length);
    expect(last).toBeLessThanOrEqual(first * 4);
  }, 60_000);

  it('逐事件交替形态（段数随事件数增长）：结果正确并记录耗时，不设比值断言', () => {
    const perBatch = feed('m-alt', 2000, true);
    console.info(
      `[event-batch-cost] 交替形态 前 20 批中位数 ${median(perBatch.slice(0, 20)).toFixed(4)} ms，` +
        `后 20 批中位数 ${median(perBatch.slice(-20)).toFixed(4)} ms`,
    );
    expect(useStreamStore.getState().streams.get('m-alt')!.segments.length).toBe(60_000);
    expect(perBatch).toHaveLength(2000);
  }, 60_000);
});
```

- [ ] **Step 2: 在修复后的代码上跑，确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/event-batch-cost.test.ts`
Expected: 两条通过；控制台输出两组中位数。

- [ ] **Step 3: 确认这把锁有牙（改前必红）**

把 `stream.store.ts` 临时换回改前实现（`52a67d1f` 的版本——此时新实现早已提交，`git stash` 还原不了）验一次鉴别力：

Run: `git show 52a67d1f:renderer/src/stores/stream.store.ts > renderer/src/stores/stream.store.ts && cd renderer && npx pnpm@9.0.0 vitest run src/stores/event-batch-cost.test.ts`
Expected: 第一条失败（比值远大于 4，量级在几十倍），断言报错里能看到前后中位数。

Run: `git checkout renderer/src/stores/stream.store.ts && git status --short`（在仓库根目录执行）
Expected: `stream.store.ts` 恢复为新实现；`git status` 只有未跟踪的 `event-batch-cost.test.ts`。

（改前的 `applyEventBatch` 每批调 `aggregateEvents(全部事件)` 并对整条日志去重与排序。Task 2 之后 `aggregateEvents` 是新实现的薄包装，单次全量仍要 O(N)，所以比值锁照样红。这个临时版本没有 `__aggregatorStatsForTest` 导出，别的测试文件此时会坏——只跑这一个文件。）

- [ ] **Step 4: 把实测数字回填设计稿**

把 Step 2 控制台输出的四个中位数写进 `docs/specs/2026-12-25-stream-event-batch-incremental-design.md` 的 §4.8 末尾（注明机器：本机、Node 24），替换「估计每批在 1 毫秒以内（实现后以基准实测回填…）」这句里的估计值。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/stores/event-batch-cost.test.ts docs/specs/2026-12-25-stream-event-batch-incremental-design.md
git commit -m "test(stream): 每批处理耗时不随消息历史长度增长的耗时比锁，并回填实测数字"
```

---

### Task 7: 文档与全量门禁

**Files:**
- Modify: `AGENTS.md`（「项目概述」列表末尾、「架构关键点」列表里紧随其后的位置、「关键文档」列表开头）
- Modify: `docs/specs/2026-12-25-stream-event-batch-incremental-design.md`（§8 回填门禁数字）

**Interfaces:**
- Consumes: 前六个任务的提交。
- Produces: 无代码。

- [ ] **Step 1: 写 AGENTS.md 条目**

三处，中文，风格照相邻条目（取舍一句话起头、依据、要点、反目标、门禁数字）：

1. 「项目概述」列表末尾追加一条，开头为 `- **流式事件批次增量聚合（2026-12-25 设计，分支 \`fix/stream-event-batch-incremental\`）**：取舍一句话「**每批推送只处理本批新增的事件——聚合改成可续算的折叠、快照是纯投影，每批成本与消息已累积的事件数无关**」，依据 <设计稿路径> 与 <计划路径>`；随后写：根因一段（渲染层每批从头重新聚合；2026-12-25 卡顿现场的性能跟踪数字——满载 55 秒、该回调占主线程非空闲时间 74%、单条消息约 20 万事件）、要点（折叠 + 纯投影 / 快路径与回退路径 / 合成标记按最后一个真实序号判 / `WeakMap` 序号索引 / 回归锁 T1–T7）、已知限制与后续项（指向设计稿 §7）、真机验收待负责人在 Windows 上执行。
2. 「架构关键点」列表追加一条，标题同上，正文按设计稿 §4.1–§4.7 压缩成要点，并带上反目标（设计稿 §2 的反目标清单逐条保留）。
3. 「关键文档」列表开头追加两行：设计稿与计划，格式照相邻行。

- [ ] **Step 2: 新 worktree 的 electron 套件准备（只做一次）**

Run: `cd electron && npx electron-rebuild -f -o better-sqlite3,keytar && cd .. && npx pnpm@9.0.0 build`
Expected: `canvas` 重建失败可以忽略（AGENTS.md 常见陷阱）；`build` 退 0。

- [ ] **Step 3: 四个直接引用渲染层聚合器的 electron 测试**

Run: `cd electron && node scripts/test.mjs tests/integration/restart-consistency.test.ts tests/integration/task-driven-e2e.test.ts tests/storage/event-compaction.test.ts tests/im/events-pruning.test.ts`
Expected: 4 个文件全部通过。

- [ ] **Step 4: 类型检查与 lint**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: 两条都退 0。

- [ ] **Step 5: renderer 全量**

Run: `cd renderer && npx pnpm@9.0.0 vitest run`
Expected: 全绿；核对汇总行的文件数与用例数（基线 332 文件 / 5495 用例，加 1 个新文件与本计划新增的用例），把数字记下来。

- [ ] **Step 6: electron 全量（两个 workspace 依次各跑一遍）**

Run: `cd electron && node scripts/test.mjs`
Expected: 与基线（826 文件 / 10207 用例）同量级、零失败。已知的环境偶红不是回归：`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`（深路径 worktree 里的路径长度断言）与 `tests/sandbox/seatbelt-behavior.darwin.test.ts` 的探针用例——单跑 3 次同红且与基线逐字相同即非回归，记录但不改。把汇总行的文件数与用例数记下来。

- [ ] **Step 7: 回填门禁数字并提交**

把 Step 3–6 的数字写进设计稿 §8 与 Step 1 的 AGENTS.md 条目。

```bash
git add AGENTS.md docs/specs/2026-12-25-stream-event-batch-incremental-design.md
git commit -m "docs: 流式事件批次增量聚合——AGENTS 条目与全量门禁数字"
```

---

## 执行期核对（执行时填写）

执行方式：subagent-driven-development，七个任务逐个实现、评审；Task 3、Task 4、Task 6、Task 7 各有一轮修复，另有整分支终审后的一波修复。各任务的复选框不回填（计划原文保留），完成情况以提交为准。与计划的出入如下（R-n 是执行台账里的裁定编号）：

- Task 2：黄金参照另需 `AggregatedToolCall`（`./stream-aggregator`）与 `TodoItem`（`../ipc/types`）两个类型的导入，计划没有列全（`TodoItem` 派发时补上，`AggregatedToolCall` 由实现者按黄金参照的需要补上）。
- Task 1：评审指出同步锁的正则没锚到声明行、新 `describe` 上方缺一句「为什么读主进程源码而不 import」——两条次要项并入 Task 3 的提交改掉。
- Task 2：合成标记另加自身的到达序判据——计划的示例只查了 `timeline`，不满足设计 §4.2「任一部分到达序不递增就返回整体排序的副本」（R-9）。
- Task 3：评审指出「快照之后继续追加」那条用例实际没走到写时复制（带开标签的段快照时必然输出剥离副本、内部段不会被标已暴露）——补一条「先暴露未完成的开标签、下一批补全」的用例并订正标题注释（`3a09ceea`）。
- Task 3（续）：`snapshot()` 给直接输出的段标「已暴露」，落地是就地赋值——计划的示例是每次新建一个元数据对象，评审指出 3000 段的消息每批会多 3000 个短命对象，并入 Task 3 的提交改掉。
- Task 4：三处测试数据按原文写不可能通过，按用例自身声明的意图修正（R-11–R-13）——「历史加载带合成标记后续流」与「带合成标记的消息被二次水合」的期望事件列表补上合成标记（原文漏了却断言 `thinkingTruncated === true`）；「2 万事件」的喂入循环改成 `feed('big', i, Math.min(30, 20_000 - i), false)`（原循环步进 30 会喂 20010 条，批次序号 20_000 变成重复回退，与同一用例的注释矛盾）。评审另指出 `processed` 类断言分不清「保留折叠」与「从头重建」（计划强制的写法），快路径与纯重复批两条用例各加一条时间线数组引用断言（R-14，`cab487ac`）。
- Task 5：测试原文的 `get('m1))` 少了引号，按本意改成 `get('m1')`（R-16）。
- Task 6：变异自证在计划 Step 3 之外加一个——只把 `session.store.ts` 换回改前实现（R-17）；耗时比锁的文件头另加三行灵敏度说明（R-18）。§4.8 的回填经两轮修订：第一轮（`427534dd`）把实测与外推分开写、改准段投影的成本；第二轮（定点复审指出「段对象与元数据对象不重复分配」不成立）并入 Task 7 的提交。
- Task 7：并入文档订正——设计稿 §4.3、§4.6、§4.8、§7 与附录 A / B 的几处措辞（R-21、R-24），`session.store.ts` 序号索引的注释同一句一并改准；`AGENTS.md` 条目的根因段只用设计稿 §1.2 里有出处的数字（计划原文里的「该回调占主线程非空闲时间 74%」没有出处，不写，R-22）；`AGENTS.md`「常见陷阱」表加一行（R-20）；设计稿 §7 与 `AGENTS.md` 补记一条已知成本——正文里出现过 `<secrecy>` 开标签后，快照的剥离成本随正文长度增长（R-25）。
- 整分支终审修复波（`8d648c09`、`38d6f33c`、`d1173e9f`、`43f719cc`）：工作量锁的全数组方法清单由七个补到十二个（加 `forEach` / `every` / `reduce` / `findLast` / `findLastIndex`，不含 `map` / `filter`）并改成表驱动、spy 从第一个起就在 `try` 里；随机差分改成每推一块快照一次并与前缀的黄金参照比对、回查上一份快照（除共享的 `events` 外）不随后续 push 改变、失败信息带种子；核心不变量的注释（`stream.store.ts` 文件头与两处文档注释、`stream-aggregator.ts` 三处）改到现行机制；`onIncomingEventBatch` 的判空由 `=== undefined` 改回 `== null`（保持改前对 `null` 值的容忍度）。合并前另有一个纯注释提交（`a0a971da`）：耗时比锁文件头的归因改准，聚合器文件头与设计稿 §4.1 接口块同步到现行机制。
