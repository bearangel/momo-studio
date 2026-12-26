# 流式事件批次增量聚合——第三批合入后小项实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把第二批终审与分诊留下的测试侧事项做掉——三处锁的补全（空批不换容器、首次建索引那一批的方法级监控、重建计数跨 `reset()` 不归零）、行为锁的另一种变异留证、两条一行加固——并为「测试专用辅助模块」立约：`.testing.ts(x)` 后缀加一道通用的源码读取型锁，写进 `AGENTS.md`「单元测试文件存放规范」。

**Architecture:** 全部是渲染层的测试文件、一个测试辅助模块的改名与文档；**产品代码零改动**。新锁与 `retirement.test.ts` 同形：扫 `renderer/src` 源码、正则匹配、期望空数组。

**Tech Stack:** vitest 3（renderer，jsdom）、TypeScript strict、Node 24。

**Spec:** `docs/specs/2026-12-25-stream-event-batch-incremental-design.md` 附录 E（及它引用的附录 D、§5 的 T6 行）

## Global Constraints

- **产品代码零改动**：`electron/` 与 `renderer/src` 下除 `*.test.*`、`*.testing.*` 外一行不动。变异自证的临时改动逐次恢复——`git checkout -- <产品文件>` 之后 `git status --short` 里不能出现任何产品文件。
- **既有断言只增不减**：Task 1 只加断言、只改一个标题；原方法锁的监控窗口与期望不变。
- **`big-array-calls` 模块的内容不变**：只改文件名与头注释；两个 store 测试对它的调用一字不动，只改导入说明符。
- **不改 vitest / tsconfig / ESLint 配置**；不给 `*.testing.*` 开任何豁免；不动 `test-setup.ts`。
- 中文注释 / 提交说明；Conventional Commits，每提交单一类型；**不动版本号**。
- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`（非空断言 `!` 允许）。
- Node 24（每条命令前 `source ~/.nvm/nvm.sh && nvm use 24`）；renderer 测试一律 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`。
- 基线：分支 `fix/stream-event-followups-3`，起点 `main@8c6c3621`；renderer 334 文件 / 5561 用例。

## Review Focus

1. **匹配器误报**：说明符长得像但不带后缀（`./testing`、`./testing.utils`、`./x.testing-helper`、`./foo.test`）——产品代码里出现这些不该红。→ Task 2 Step C2 的反样本。
2. **改名后被当成测试**：`big-array-calls.testing.ts` 若被 vitest 的 include 匹配，全量里会多出一个没有用例的「测试文件」。→ Task 2 Step B4 的两条核对。
3. **扫描器空转**：目录取错或什么都没扫到时，锁照样绿。→ Task 2 Step C2 锁文件的第二条用例（两个「至少」）。
4. **窗口没盖住建索引那一批**：新用例也会绿。→ Task 1 Step C2 用重建计数自证（窗口内恰好加一）。
5. **空批的早退被删**：容器被换成内容相同的新 Map、条数不变。→ Task 1 Step A1 的对象身份断言。
6. **`reset()` 把计数归零**：行为锁读的是相对值，发现不了。→ Task 1 Step B1 的跨 `reset()` 加二。

---

### Task 1: `session.store.test.ts`——三处加固与一条变异留证

**Files:**
- Modify: `renderer/src/stores/session.store.test.ts`（`describe('session.store — onIncomingEventBatch', …)` 组里的两条既有用例、组末新增一条用例、方法锁的标题）
- Test: 同文件

**Interfaces:**
- Consumes: 已有导入——`__eventSeqIndexBuildsForTest(): number`、`bigArrayCallsDuring(threshold, run, methods?)`（缺省清单 `BIG_ARRAY_METHODS`，不含 `map` / `filter`）；无需新增导入。
- Produces: 无。

- [ ] **Step A1: 改「空 batch 是 no-op」用例**（设计 E.2 ②）

原文：

```ts
  it('空 batch 是 no-op', () => {
    const before = useSessionStore.getState().eventsByMessage.size;
    useSessionStore.getState().onIncomingEventBatch([]);
    expect(useSessionStore.getState().eventsByMessage.size).toBe(before);
  });
```

改为（条数断言保留，多一句对象身份）：

```ts
  it('空 batch 是 no-op：不换容器，条数不变', () => {
    const mapBefore = useSessionStore.getState().eventsByMessage;
    useSessionStore.getState().onIncomingEventBatch([]);
    // 早退被删掉的话，容器会被换成一个内容相同的新 Map、zustand 照常通知订阅者——条数比不出来，身份比得出来
    expect(useSessionStore.getState().eventsByMessage).toBe(mapBefore);
    expect(useSessionStore.getState().eventsByMessage.size).toBe(mapBefore.size);
  });
```

- [ ] **Step A2: 变异自证**——删掉 `renderer/src/stores/session.store.ts` 的 `onIncomingEventBatch` 开头那一行 `if (batch.length === 0) return;`，跑 `src/stores/session.store.test.ts`。Expected: 只有这条用例变红（身份比较失败，`expected [Map …] to be [Map …]` 之类）。`git checkout -- renderer/src/stores/session.store.ts` 恢复，`git status --short` 里不能有这个文件。

- [ ] **Step B1: 改「reset（登出）之后…」用例**（终审分诊留下的 M3）

原文：

```ts
  it('reset（登出）之后同一个 messageId 重新出现：从空开始，不串味', () => {
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0)]);
    useSessionStore.getState().reset();
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e0', 'm1', 0)]);
    expect(useSessionStore.getState().eventsByMessage.get('m1')!.map((e) => e.id)).toEqual(['e0']);
  });
```

改为：

```ts
  it('reset（登出）之后同一个 messageId 重新出现：从空开始，不串味；重建计数跨 reset 不归零', () => {
    const buildsBefore = __eventSeqIndexBuildsForTest();
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e1', 'm1', 0)]);
    useSessionStore.getState().reset();
    useSessionStore.getState().onIncomingEventBatch([mkEvent('e0', 'm1', 0)]);
    expect(useSessionStore.getState().eventsByMessage.get('m1')!.map((e) => e.id)).toEqual(['e0']);
    // reset 前建一次、reset 后新数组再建一次——恰好加二；reset() 若把计数归零，差值会是 1
    expect(__eventSeqIndexBuildsForTest() - buildsBefore).toBe(2);
  });
```

- [ ] **Step B2: 变异自证**——在 `session.store.ts` 的 `reset()`（约 `:922–948`）里、`set({ … });` 之后临时加一行 `eventSeqIndexBuilds = 0;`，重跑。Expected: 只有这条用例变红，落在「恰好加二」那一句（计数被归零后，终点读数比起点还小，差值是个负数——不再是 2）。恢复，同 A2。

- [ ] **Step A/B 验证并提交**：跑 `src/stores/session.store.test.ts`，Expected: 149 passed（用例数不变——两条是改既有用例）。

```bash
git add renderer/src/stores/session.store.test.ts
git commit -m "test(stream): onIncomingEventBatch 补「空批不换容器」的锁与跨 reset 的重建计数锁"
```

- [ ] **Step C1: 方法锁的标题改准**（只改标题字符串，监控窗口与期望不动）

原文：`  it('一批推送里不对任何大数组做全数组调用（严清单，含 map / filter——这个窗口里没有快照）', () => {`

改为：`  it('索引已建之后的批次里不对任何大数组做全数组调用（严清单，含 map / filter——这个窗口里没有快照；首次建索引的那一批由下一条用例盖住）', () => {`

- [ ] **Step C2: 新增一条用例**（设计 E.2 ③）——放在上面这条之后，作为这个 `describe` 的最后一条：

```ts
  it('首次遇到数组（建索引）的那一批：除合法的一次 map 外没有别的全数组调用（非严清单）', () => {
    const history = Array.from({ length: 40 }, (_, i) => mkEvent(`h${i}`, 'm1', i + 1));
    useSessionStore.setState({ eventsByMessage: new Map([['m1', history]]) });
    // 非严清单不含 map / filter——建索引那一次 map 合法，其余全数组调用都会被记下
    const buildsBefore = __eventSeqIndexBuildsForTest();
    const hits = bigArrayCallsDuring(1, () => {
      useSessionStore.getState().onIncomingEventBatch([mkEvent('n0', 'm1', 100)]);
    });
    // 自证窗口确实盖住了建索引那一批：窗口里索引未命中、恰好建了一次
    expect(__eventSeqIndexBuildsForTest() - buildsBefore).toBe(1);
    expect(hits).toEqual([]);
  });
```

- [ ] **Step C3: 变异自证**——在 `session.store.ts` 的 `onIncomingEventBatch` 里、`if (seqs === undefined) {` 的下一行（`seqs = new Set(list.map((x) => x.seq));` 之前）临时加一行 `list.slice();`，重跑。Expected: 只有 Step C2 的新用例变红（`expected [ 'slice' ] to deeply equal []`）。恢复，同 A2。

- [ ] **Step C 验证并提交**：跑 `src/stores/session.store.test.ts`，Expected: 150 passed。

```bash
git add renderer/src/stores/session.store.test.ts
git commit -m "test(stream): onIncomingEventBatch 补「首次建索引那一批」的方法级监控，方法锁标题改准"
```

- [ ] **Step D: 变异留证**（设计 E.2 ①，只产证据、不提交）——在 `session.store.ts` 里把

```ts
        if (seqs === undefined) {
          seqs = new Set(list.map((x) => x.seq));
```

临时改成

```ts
        if (seqs === undefined || true) {
          seqs = new Set(Array.from(list, (x) => x.seq));
```

重跑 `src/stores/session.store.test.ts`。Expected: **只有**「序号索引只按数组内容重建一次…」变红（`expected 4 to be 2`）；两条方法锁用例保持绿（走迭代器的重建，方法清单看不到）。把失败信息原文记进报告，恢复，同 A2。

---

### Task 2: 约定落地——`Number.isFinite`、改名、源码读取型锁

**Files:**
- Modify: `renderer/src/stores/stream.store.test.ts`（一条断言、一行导入）
- Rename: `renderer/src/stores/big-array-calls.ts` → `renderer/src/stores/big-array-calls.testing.ts`（只改头注释两行）
- Modify: `renderer/src/stores/session.store.test.ts`（一行导入）
- Create: `renderer/src/testing-modules-lock.test.ts`

**Interfaces:**
- Consumes: Task 1 无产出；`bigArrayCallsDuring`、`BIG_ARRAY_METHODS`、`BIG_ARRAY_METHODS_STRICT`（模块内容不变）。
- Produces: 约定——测试专用辅助模块与使用它的代码同目录、文件名以 `.testing.ts(x)` 结尾、不得被产品代码引用；锁 `renderer/src/testing-modules-lock.test.ts`。

- [ ] **Step A1: M1**——`stream.store.test.ts`「纯重复批」用例里，在

```ts
    expect(__aggregatorStatsForTest('m')).toEqual({ size: 2, processed: 2, epoch: expect.any(Number) });
```

之后加两行：

```ts
    // expect.any(Number) 也接受 NaN——再钉一句是有限数
    expect(Number.isFinite(__aggregatorStatsForTest('m')!.epoch)).toBe(true);
```

- [ ] **Step A2: 变异自证**——`renderer/src/stores/stream.store.ts` 的 `__aggregatorStatsForTest` 里把 `epoch: builtEpochs.get(agg)!` 临时改成 `epoch: Number.NaN`，跑 `src/stores/stream.store.test.ts`。Expected: 至少「纯重复批」用例变红，失败信息落在 `Number.isFinite` 那一句（`expected false to be true`）；记下全部变红的用例名。`git checkout -- renderer/src/stores/stream.store.ts` 恢复。

- [ ] **Step A3: 验证并提交**——恢复后跑 `src/stores/stream.store.test.ts`，Expected: 63 passed。

```bash
git add renderer/src/stores/stream.store.test.ts
git commit -m "test(stream): 「纯重复批」用例补一句代数是有限数的断言"
```

- [ ] **Step B1: 改名**——`git mv renderer/src/stores/big-array-calls.ts renderer/src/stores/big-array-calls.testing.ts`；头注释第 1 行的路径改成 `// renderer/src/stores/big-array-calls.testing.ts`；第 3 行开头的 `// 测试辅助：只被 *.test.ts 引用，不进应用打包。` 改成 `// 测试专用辅助模块（文件名以 .testing.ts 结尾——见 AGENTS.md「单元测试文件存放规范」）：只被 *.test.ts 引用，不进应用打包。`。其余一字不动。

- [ ] **Step B2: 改两处导入说明符**——`session.store.test.ts` 的 `from './big-array-calls';` 与 `stream.store.test.ts` 的 `from './big-array-calls';` 各改成 `from './big-array-calls.testing';`。全仓再无 `'./big-array-calls'` 形式的引用（`git grep -n "big-array-calls'" -- renderer/src` 应无输出）。

- [ ] **Step B3: 验证并提交**——跑 `src/stores/stream.store.test.ts src/stores/session.store.test.ts`，Expected: 2 文件 / 213 passed（63 + 150）；根目录 `npx pnpm@9.0.0 typecheck` 退 0。

```bash
git add renderer/src/stores/big-array-calls.testing.ts renderer/src/stores/session.store.test.ts renderer/src/stores/stream.store.test.ts
git commit -m "test(stream): 测试辅助模块按约定改名 big-array-calls.testing.ts"
```

- [ ] **Step B4: 核对后缀不被当成测试**——`cd renderer && npx pnpm@9.0.0 vitest run src/stores/big-array-calls.testing.ts`，Expected: `No test files found`（退出码 1）；`git ls-files 'renderer/src/**/*.testing.*'` 恰好一行。两条的输出记进报告。

- [ ] **Step C1: 新建锁文件** `renderer/src/testing-modules-lock.test.ts`：

```ts
// renderer/src/testing-modules-lock.test.ts
//
// 测试专用辅助模块（*.testing.ts / *.testing.tsx——只被测试引用、自己不是测试文件）的约定锁
//（AGENTS.md「单元测试文件存放规范」；设计 2026-12-25 附录 E）。扫 renderer/src 全量，断言产品代码
// 零引用 *.testing 模块——静态 import、副作用 import、export … from、动态 import() 四种形态都算。
// 匹配器自带正反样本（防它自己失灵），另有两句「至少」断言（防扫描器空转）。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** 引用 *.testing 模块的四种形态；说明符以 .testing 结尾（可带 .ts / .tsx / .js 扩展名） */
const TESTING_IMPORT_RE =
  /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+\.testing(?:\.tsx?|\.js)?)['"]/;

/** 匹配到时返回说明符，否则 null */
function testingImportIn(text: string): string | null {
  const m = TESTING_IMPORT_RE.exec(text);
  return m === null ? null : m[1]!;
}

// vite 会转换 `new URL(字符串, import.meta.url)` 形态——这里走 fileURLToPath 手工取目录（同 retirement.test.ts）
const SRC_ROOT = `${fileURLToPath(import.meta.url).replace(/[^/]+$/, '')}`;

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = `${dir}${name}`;
    if (name === 'node_modules' || name === 'dist') continue;
    if (statSync(full).isDirectory()) {
      out.push(...collectSourceFiles(`${full}/`));
    } else if (/\.(ts|tsx)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

describe('测试专用辅助模块（*.testing）只被测试引用', () => {
  const sources = collectSourceFiles(SRC_ROOT).map((full) => ({
    rel: full.slice(SRC_ROOT.length),
    text: readFileSync(full, 'utf-8'),
  }));
  const testingModules = sources.filter((f) => /\.testing\.tsx?$/.test(f.rel));
  const testFiles = sources.filter((f) => /\.test\.tsx?$/.test(f.rel));
  const productFiles = sources.filter(
    (f) => !/\.test\.tsx?$/.test(f.rel) && !/\.testing\.tsx?$/.test(f.rel),
  );

  it('匹配器：四种引用形态都命中；不带 .testing 后缀的说明符不命中', () => {
    for (const line of [
      `import { bigArrayCallsDuring } from './stores/big-array-calls.testing';`,
      `import x from '@/lib/foo.testing';`,
      `import './fixtures.testing';`,
      `export * from '../a.testing'`,
      `const m = await import('./lazy.testing');`,
      `const m = await import('../x.testing.ts');`,
      `const m = require('../y.testing.js');`,
    ]) {
      expect(testingImportIn(line), line).not.toBeNull();
    }
    for (const line of [
      `import { useSessionStore } from './session.store';`,
      `import { bigArrayCallsDuring } from './big-array-calls.test';`,
      `import helper from './testing';`,
      `import helper from './testing.utils';`,
      `import helper from './x.testing-helper';`,
      `import { it } from 'vitest';`,
      `// 见 stores/big-array-calls.testing.ts`,
    ]) {
      expect(testingImportIn(line), line).toBeNull();
    }
  });

  it('扫描器不空转：renderer/src 里至少有一个 *.testing 模块，且至少两个测试文件引用这类模块', () => {
    expect(testingModules.length).toBeGreaterThan(0);
    const importers = testFiles.filter((f) => testingImportIn(f.text) !== null);
    expect(importers.length).toBeGreaterThanOrEqual(2);
  });

  it('产品代码（非 *.test.*、非 *.testing.*）零引用 *.testing 模块', () => {
    const offenders = productFiles.filter((f) => testingImportIn(f.text) !== null).map((f) => f.rel);
    expect(offenders).toEqual([]);
  });
});
```

- [ ] **Step C2: 跑锁**——`cd renderer && npx pnpm@9.0.0 vitest run src/testing-modules-lock.test.ts`，Expected: 3 passed（正反样本、两个「至少」、零引用）。

- [ ] **Step C3: 变异自证**——在 `renderer/src/stores/session.store.ts` 最后一行 `import`（约 `:43`）之后临时加一行 `import './big-array-calls.testing';`，重跑锁文件。Expected: 只有第三条用例变红，`expected [ 'stores/session.store.ts' ] to deeply equal []`。`git checkout -- renderer/src/stores/session.store.ts` 恢复，`git status --short` 里不能有这个文件。

- [ ] **Step C4: 验证并提交**——恢复后再跑一次锁文件（3 passed）。

```bash
git add renderer/src/testing-modules-lock.test.ts
git commit -m "test(stream): 新增测试专用辅助模块的源码读取型锁——产品代码零引用 *.testing 模块"
```

---

### Task 3: 文档与门禁

**Files:**
- Modify: `AGENTS.md`（三处：「单元测试文件存放规范」表加一行 + 裁定依据补一句；「架构关键点」里 `big-array-calls` 的名字与约定；「项目概述」加第三批条目）
- Modify: `docs/dev/testing.md`（「新写测试要遵守的规则」加一条）
- Modify: `docs/specs/2026-12-25-stream-event-batch-incremental-design.md`（§5 的 T6 行、§8 加一条门禁）
- Modify: 本计划文末「执行期核对」

**Interfaces:**
- Consumes: Task 1、Task 2 的落地事实与门禁日志。
- Produces: 无。

文档每一处的「原文 → 改为」全文由控制者在派单时给定（数字取自日志，实现者不自己改写事实）；要回填的内容：

- [ ] **Step 1: `AGENTS.md` 规范表**——在 `renderer/src/**` 那一行之后加一行：位置 `renderer/src/**/*.testing.ts(x)`；规则「测试专用辅助模块（只被测试引用、自己不是测试文件）：与使用它的代码同目录，文件名以 `.testing.ts` / `.testing.tsx` 结尾，文件头注明「测试专用」；不得被产品代码引用」；强制机制「源码读取型锁 `renderer/src/testing-modules-lock.test.ts`；vitest 的 include 不匹配该后缀；tsconfig 仍做类型检查」。裁定依据末尾补一句（后缀沿用 Angular 生态的惯例；`test-setup.ts` 是 `setupFiles` 引用的测试装置，不在此列）。
- [ ] **Step 2: `AGENTS.md` 架构关键点**——`工作量锁的 spy 与两份清单住在 \`stores/big-array-calls.ts\`，只被测试引用、不进应用打包。` 改成新名字并指向约定；同一段补第三批的三把锁（空批不换容器、首次建索引那一批的方法级监控、重建计数跨 `reset()` 不归零）。
- [ ] **Step 3: `AGENTS.md` 项目概述**——在第二批条目之后、`**真机验收待负责人在 Windows 上执行**` 之前加第三批条目（做了什么、约定、门禁数字）。
- [ ] **Step 4: `docs/dev/testing.md`**——「新写测试要遵守的规则」列表末尾加一条（测试专用辅助模块的约定，指向 `AGENTS.md` 与锁文件）。
- [ ] **Step 5: 设计稿**——§5 的 T6 行把 `stores/big-array-calls.ts` 改成新名字并补第三批三把锁（附录 E）；§8 在第二批那条门禁之后加第三批的门禁一条。
- [ ] **Step 6: 门禁**（两个 workspace 依次跑；日志落 `.superpowers/sdd/2026-12-26-stream-event-followups-3/final-gate/`）
  1. 根目录 `npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`，Expected: 都退 0。
  2. `cd renderer && npx pnpm@9.0.0 build`，Expected: 退 0；仓库根 `grep -rl "bigArrayCallsDuring" renderer/dist | wc -l` 为 0（改名后辅助模块仍不进应用打包）。
  3. renderer 全量 `cd renderer && npx pnpm@9.0.0 vitest run`，Expected: **335 文件 / 5565 用例**全绿（334 + 一把锁；5561 + Task 1 的一条 + 锁的三条）。
  4. electron 只跑直接引用渲染层聚合器的四个文件：`cd electron && node scripts/test.mjs tests/integration/restart-consistency.test.ts tests/integration/task-driven-e2e.test.ts tests/storage/event-compaction.test.ts tests/im/events-pruning.test.ts`，Expected: 4 文件 / 35 用例通过（全量沿用 `8c6c3621` 上的取数——本批产品代码零改动）。
  5. 收尾：`ps -axo pid,ppid,command | grep '[v]itest' | awk '$2==1' | wc -l` 为 0；`git status --short` 为空。
- [ ] **Step 7: 回填本计划「执行期核对」**（与计划的出入逐条记；没有就写「无」）并提交：

```bash
git add AGENTS.md docs/dev/testing.md docs/specs/2026-12-25-stream-event-batch-incremental-design.md docs/plans/2026-12-26-stream-event-followups-3.md
git commit -m "docs: 流式事件批次增量聚合——第三批合入后小项的文档回填与门禁数字"
```

---

## 执行期核对（执行时填写）

执行方式：subagent-driven-development，三个任务逐个实现、评审。与计划的出入：

- 实现者模型：执行时 `alibaba-token-plan-cn` 套餐的月度额度已用完（12-27 00:00 CST 恢复），负责人指定换用 `commandcode/deepseek/deepseek-v4.1-flash`；审稿人不变。
- Task 2 Step C1：锁文件里「至少两个测试文件引用这类模块」的计数排除锁文件自己（它的样本字符串也会匹配正则）——那一行与用例标题按控制者派单时给定的文字落地。
- Task 1 Step B2：计划括注里说变异之下「差值是个负数」——不对：这个测试文件有文件级 `beforeEach`，每条用例前调 `reset()`，变异之下用例开始时读数已是 0，差值是 1（`expected 1 to be 2`）。用例的断言与鉴别力不受影响；设计 E.2 ⑥ 的「差值会是 1」是对的。
- 计划的全局约束写「Task 1 只加断言、只改一个标题」，而任务书的三步各给了一个新标题（A1、B1、方法锁）——实际改了三个，实现与任务书一致；「只改一个」指的只是方法锁那条（它的监控窗口与期望不动）。终审指出后补记。
- 整分支终审修复波（设计 E.5）：锁文件的根目录改用 `path` 模块取并加一句钉住根、样本补两条；「空 batch…」用例加一句 store 状态对象身份；新用例的标题与注释改准；文档措辞（`AGENTS.md` 三处：裁定依据补半句、项目概述与架构关键点写上「不触发 `set`」；`docs/dev/testing.md` 写明是渲染层；设计稿 ② 与 T6 行写上「不触发 `set`」）。
