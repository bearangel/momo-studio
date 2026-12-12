# 会话切回渲染性能（三刀减负）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把「切回大会话（单条回复 580 工具 + 500 思考、会话几百条回复）时 1-3 秒渲染冻结」修到 mac 夹具口径下最长主线程任务较基线改善 ≥ 3 倍（Windows 真机终验由负责人执行，悬置项）。

> **状态（2026-12-13，P1 收口）**：Task 1-2（测量尺子 + A1 共享派生）已交付并合入 main；Task 3-5（A2 折叠 / A3 Markdown / 终测）按负责人裁定并入时间线虚拟化专项（`docs/specs/2026-12-13-timeline-virtualization-design.md` 及其计划）。本文件其余部分作历史参考，执行台账见 `.superpowers/sdd/2026-12-12-session-render-perf/progress.md`。

**Architecture:** 三刀全在 renderer——A1 会话级派生按 messages/streams 引用共享缓存（消 O(N²)）；A2 巨型回复超阈值折叠成尾部 N 段 + 「展开」按钮（模块级内存态）；A3 MarkdownBody memo + 视口懒渲染。外加一把测量尺子：隔离用户数据目录种夹具会话 + 生产构建直启 + CDP longtask/Profiler 量基线与逐刀复测。

**Tech Stack:** React 18 + zustand（既有）、Electron CDP（Node 24 全局 WebSocket，零新依赖）、renderer vitest（colocated）。

**Spec:** `docs/specs/2026-12-12-session-render-perf-design.md`（诊断、方案取舍、门禁口径、附录 A 裁定均以 spec 为准；本计划从它推导）

**分支：** `fix/session-render-perf`（Conventional Commits 一律 `fix:` 前缀；不动版本号）

## Global Constraints

- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`（ESLint `no-explicit-any: error` 已启用）
- 零新依赖（不装 react-window / virtua / ws / 缓存库——CDP 用 Node 24 全局 WebSocket）
- 折叠展开态与「已见」集是**模块级内存态**：不落库、不写盘、App 重启回默认
- `aggregateEvents` 与 stream.store 的既有语义**零改动**（只允许：新增只读派生缓存模块、main.tsx 惰性 debug 钩子；store 状态形状不变）
- renderer 新 UI（SegmentFoldBar）只用语义 token（`bg-surface-2` / `text-secondary` / `border-subtle` 族）、lucide-react 图标 16px / stroke 1.75、禁 emoji；状态色经 `lib/task-status.ts`（本组件用不到则不引入色）
- renderer 单测**贴源 colocated**（`Foo.test.tsx` 与源文件同目录）；不建 `renderer/tests/`
- 全部注释中文；测试夹具一律走 `AP_USER_DATA_DIR` 隔离目录，禁碰 `~/.momo-studio`（`docs/dev/testing.md`）
- jsdom 算不了布局：视觉结论走预览门禁与真机；jsdom 只锁逻辑与 DOM 契约

## Review Focus

（spec 未明说、最可能咬人的五类输入——每条已锚到 owning task 的测试步）

1. **流式中段落跨阈值**：阈值翻转反复折叠会造成抖动 + 流式光标错位 → 流中永不折叠（Task 3 集成测试）
2. **展开态跨切回丢失**：正是本 bug 的病灶（视图切换卸载重挂）→ 模块级 Set 跨重挂保持（Task 3 remount 测试）
3. **streams Map 换引用后缓存不失效**：派发段名 / 族计数拿陈旧值 → 双层 WeakMap（messages→streams）失效测试（Task 2）
4. **`?? []` 每次造新空数组**：引用缓存被静默击穿、O(N²) 无声回归 → 共享空常量 + 身份测试（Task 2）
5. **LazyMarkdown 永久停留纯文本**：IO 回调丢失即内容降级不可恢复 → 升级后跨重挂不降级测试（Task 4）

---

### Task 1: 测量夹具与基线报告

**Files:**
- Create: `electron/scripts/perf-seed.mjs`
- Create: `electron/scripts/perf-measure.mjs`
- Modify: `renderer/src/main.tsx`（`__momoPerf` 钩子注册，随 app 一次执行）
- Output（gitignored，不提交）: `.omo/qa-reports/2026-12-12-session-render-perf/`、`.omo/tmp/perf-fixture/`（隔离用户数据目录）

**Interfaces:**
- Consumes: `electron/dist` 的 `runMigrations`/`getDb`（`storage/db.js`）、`createSession`（`im/session-ops.js`，泛化入口——测试夹具正是其注释点名的用途）、`insertMessage`（`storage/messages/repo.js`）、`insertEventBatch`（`storage/messages/events-repo.js`）
- Produces: `window.__momoPerf = { ui: useUiStore, session: useSessionStore, stream: useStreamStore }`（store 引用，`.getState()` 驱动；Task 1 的测量脚本与后续任务的复测共用）
- Produces: 种子清单 `<userDir>/perf-fixture.json`：`{ workspaceId, sessionA: { id, topRows: 300 }, sessionB: { id, topRows: 20 }, giant: { messageId, eventCount } }`（测量脚本读它取 id）

- [ ] **Step 1: 生产构建**

Run: `npx pnpm@9.0.0 build`
Expected: `renderer/dist` 与 `electron/dist` 均刷新（测量跑生产构建——StrictMode 在 dev 双挂载，量挂载成本的数字无效，spec §3.4 附录 A1）

- [ ] **Step 2: main.tsx 挂 `__momoPerf`**

`renderer/src/main.tsx` 在 app 挂载附近注册（与 `session.store.ts:864` 的 `__momoDebug` 同款 window 注册先例；纯赋值、无渲染成本）：

```ts
import { useUiStore } from './stores/ui.store';
import { useSessionStore } from './stores/session.store';
import { useStreamStore } from './stores/stream.store';
if (typeof window !== 'undefined') {
  (globalThis as unknown as Record<string, unknown>).__momoPerf = {
    ui: useUiStore, session: useSessionStore, stream: useStreamStore,
  };
}
```

注：session.store 与 ui.store 均为叶子级 zustand store（ui.store 零内部 import；session.store 已 import stream.store），main.tsx 处汇合无环。

- [ ] **Step 3: 写种子脚本 `electron/scripts/perf-seed.mjs`**

用法 `node scripts/perf-seed.mjs [--user-data-dir <dir>]`（缺省 `.omo/tmp/perf-fixture`）。要点：

- **先**设 `process.env.AP_USER_DATA_DIR = <dir>`，**再**动态 `import()` dist 模块（env 在 `paths.resolveUserDataDir` 读取，顺序不能反）
- `runMigrations()` → 直接 SQL 插 workspace 行（**不**走 `workspace/crud.ts` 的建库函数——它带 git init 副作用）：`INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji) VALUES (uuid, '性能夹具', '', <dir>/ws, 0, 'owner', '')`
- 会话经 `createSession({ workspaceId, title, memberInstanceIds: [] })`（无成员会话照常出现在列表——`listSessionsWithGroup` 是 LEFT JOIN 不内联成员；只读「empty」变体不影响时间线渲染，见 `sessions/repo.ts:120-130`）
- **会话 A（300 条顶层行）**：150 条 owner 行（`sender:'owner'`）+ 149 条普通 agent 行（`sender:'perf-agent'`，`streamSessionId:'s-perf-<i>'`，各带 ~8 事件）+ 1 条巨型 agent 行（第 ~299 行，`streamSessionId:'s-perf-giant'`）+ 6 条周期行（3 锚点 + 3 汇总，`sender:'system'`、`eventType:'cycle_anchor'/'cycle_summary'`，body JSON 形状按 `renderer/src/lib/cycle-rows.ts` 的 `parseCycleAnchorBody`/`parseCycleSummaryBody` 可解析形状——喂 buildCycleIndex 的 parse 成本）。全部 `eventType:'m.room.message'`（周期行除外）、`status:'done'`、`createdAt` 递增（巨型行之后留 1-2 行，模拟「切回贴底时巨幅内容在视野内」）
- **巨型行事件（~2900 条，>2000 cap 走压缩快照路径）**，交错序列（思考→工具→每 6 轮一段正文）：
  - 580 组 `tool_call_start` + `tool_call_result`：400 组 `toolName:'bash'`（独立 chip）、180 组 `toolName:'read_file'`（按 3-5 连续段排，喂 context-group 合并）
  - 500 条 `thinking_delta`（各 ~120 字符）
  - ~100 条 `text_delta`（各 ~200 字符）
  - 每组段前 1 条 `segment_boundary`；3 条 `todo_update`；1 条 `final` `{status:'done'}`
  - payload 键：`thinking_delta`/`text_delta` `{delta}`；`tool_call_start` `{callId, toolName, args}`；`tool_call_result` `{callId, result, success:true}`（result ~200 字符）；`segment_boundary` `{}`；`todo_update` 按 `TodoItem`（`stream-aggregator.ts`）形状
- **会话 B**：`createSession` + 20 条小行
- 写 `perf-fixture.json` + stdout 打印计数（300 顶层行 / 巨型事件数 / 20 行）后退出
- 批量插入用 `insertEventBatch`（单事务）；seq 用 `nextSeqForMessage` 起点后自增

- [ ] **Step 4: 跑种子并核对**

Run: `cd electron && node scripts/perf-seed.mjs`
Expected: stdout 计数 = 300 / ~2900 / 20；`ls .omo/tmp/perf-fixture/state.db` 存在且 `~/.momo-studio/state.db-wal` 修改时间**未变**（隔离红线，跑前后各核对一次）

- [ ] **Step 5: 写测量脚本 `electron/scripts/perf-measure.mjs`**

用法 `node scripts/perf-measure.mjs --label <baseline|a1|a2|a3|final> [--user-data-dir <dir>]`。结构：

- 启动：`spawn('npx', ['electron', '--user-data-dir=<dir>/chromium', '--remote-debugging-port=9223', '.'])`，cwd=electron、env 带 `AP_USER_DATA_DIR`、**不带** `VITE_DEV_SERVER_URL`（→ `window.ts:103` `loadFile` 走生产渲染层）。两个坑：① Chromium 开关必须在应用路径**之前**（其后参数进 process.argv 不进 Chromium）；② 单实例锁按 Electron userData 键（`index.ts:69`）——`--user-data-dir` 指到隔离目录即与常驻实例分键，Chromium profile（renderer localStorage 等偏好）也一并隔离保确定性；若启动即退仍命中锁，先退出本机正在运行的 Momo Studio。轮询 `http://127.0.0.1:9223/json/list` 取 page target，用 Node 24 全局 WebSocket 连 CDP；极简客户端（自增 id → pending Map，`Runtime.evaluate` / `Profiler.*`）
- 就绪：等 5s → `Runtime.evaluate` 断言 `!!window.__momoPerf` → `selectSession(A)` → 等 3s（首访含巨型消息压缩快照回填）→ 断言 `session.getState().messagesBySession.get(A).length === 300`
- **翻页前置（量法命门，spec 附录 A2）**：`awaitPromise` 跑页内循环——`while (s.hasMoreBySession.get(A) !== false) await s.loadOlder(A)`；再断言 300（首拉只取 50 条，不翻页则 O(N²) 与几百 text 段都量不出来）
- 采集器（页内一次性安装）：`window.__lt=[]; new PerformanceObserver(l=>{for(const e of l.getEntries())window.__lt.push({start:e.startTime,dur:e.duration})}).observe({entryTypes:['longtask']})`
- 每个动作跑 3 遍取中位数：
  - **视图切换**：`ui.getState().setActiveView('tasks')` → 静置 1s → 记 `mark=performance.now()` → `setActiveView('im')` → 等 2×rAF + 1500ms
  - **会话切换**：`session.getState().selectSession(B)` → 静置 1s → mark → `selectSession(A)` → 同上
  - 每遍产出：`start>mark` 的 longtask 的最长时长 / 总和 / 条数、动作后首个 rAF 时刻（time-to-first-frame）
- **构成分析**：mark 前 `Profiler.start`、读数后 `Profiler.stop`，按 `profile.nodes` 的 `callFrame.functionName` 聚合 `hitCount` 取 top 15（修哪刀的依据）
- 输出：`<label>.json` + `<label>.md`（两动作 × 指标 + top 函数表）落 `.omo/qa-reports/2026-12-12-session-render-perf/`；finally 杀 electron

- [ ] **Step 6: 跑基线并核对**

Run: `cd electron && node scripts/perf-measure.mjs --label baseline`
Expected: 报告两文件生成、双动作各有 3 遍中位数与 top 函数表。**Sanity**：若基线最长任务 < 300ms（mac 复现不了量级）→ 如实记录并停下向负责人升级（夹具需加量，如 500 行 / 双巨型行——不得悄悄改门禁口径）

- [ ] **Step 7: 提交**

```bash
git add electron/scripts/perf-seed.mjs electron/scripts/perf-measure.mjs renderer/src/main.tsx
git commit -m "fix: 会话渲染性能测量夹具与基线尺子（种子脚本 + CDP 测量脚本 + __momoPerf 驱动钩）"
```

（报告与隔离目录 gitignored，不提交；基线数字记入执行台账 `.superpowers/sdd/2026-12-12-session-render-perf/progress.md`）

---

### Task 2: A1 会话级共享派生 + 消费点改线

**Files:**
- Create: `renderer/src/lib/session-derivations.ts`
- Create: `renderer/src/lib/session-derivations.test.ts`
- Modify: `renderer/src/components/im/MessageList.tsx`（96-98、172-176 的四个 useMemo 派生改线）
- Modify: `renderer/src/components/im/AgentReplyGroup.tsx`（209-231、242-245、325-342 familyRowIds、348-382 aggregate）
- Modify: `renderer/src/components/im/AgentStreamBubble.tsx`（177-196 AgentStreamSegments 派生 + 短路；319-352 StreamStatusRow 的 familyMessageIds / streamTaskIdMap / familyCount）
- Modify: `renderer/src/components/im/RunPanel.tsx`（199-206、218 RunPanelBody 的 buildDispatchSegmentByTaskId / buildCycleIndex）

**Interfaces:**
- Consumes: `buildCycleIndex`/`buildChainCycleNoMap`（`lib/cycle-rows.ts`）、`buildStreamTaskIdMap`/`collectRolledStreamIds`（`lib/sub-agent-entry.ts`）、`buildDispatchSegmentByTaskId`（`lib/dispatch-segment.ts`）、`countFamilyToolCalls`（`lib/stream-family.ts`，签名 `(messages, streams: Map<string,{toolCalls:unknown[]}>, ssi) => {own,sub}`）
- Produces（Task 3/4 与各消费点依赖）:

```ts
export interface SessionDerivations {
  cycleIndex: CycleIndex;
  chainCycleNoMap: Map<string, number>;
  streamTaskIdMap: Map<string, string>;
  rolledStreamIds: Set<string>;
  /** baseSsi → 族内行 id 集（segmentOf=null 且（parent=null 且 base(ssi)=base，或 parent≠null 且 base(parent)=base）） */
  familyIndex: Map<string, string[]>;
}
export function sessionDerivations(messages: readonly ImMessage[] | undefined): SessionDerivations;
export function dispatchSegmentByTaskIdCached(messages: readonly ImMessage[] | undefined): Map<string, AggregatedDispatch>;
export function familyToolCountsCached(
  messages: readonly ImMessage[] | undefined,
  streams: ReadonlyMap<string, { toolCalls: unknown[] }>,
): Map<string, { own: number; sub: number }>; // 键 = baseSsi；语义与 countFamilyToolCounts(messages, streams, <族内任一 ssi>) 逐值相等
export function __resetSessionDerivationsForTest(): void;
```

缓存机制（实现唯一解）：`WeakMap<readonly ImMessage[], SessionDerivations>` 按 **messages 数组引用** 键（`task.store` 的 `selectBoardTasks` 同款惯例）；streams 依赖的两个函数用**双层 WeakMap**（messages → WeakMap<streams → 值>）——stream.store 每个 set 都 `new Map(state.streams)`（`applyEventBatch:178` / `hydrateFromEvents:215` / `expandThinking:265` / `expandToolResults:313`，已核），引用键成立。`undefined` 入参返回**模块级共享空常量**（EMPTY——`?? []` 每次造新数组会击穿引用缓存，Review Focus ④）。

- [ ] **Step 1: 写失败测试 `session-derivations.test.ts`**

夹具消息集（含周期锚点/汇总行、owner 行、带 `#roll1` 后缀的流行、`parentStreamSessionId` 子行、`segmentOf` 分段行、多种 ssi）：

1. **等价锁**：`sessionDerivations(msgs)` 四字段与直调 `buildCycleIndex` / `buildChainCycleNoMap` / `buildStreamTaskIdMap` / `collectRolledStreamIds` 深度相等；`familyIndex` 的每个 base 的 id **集合**等于把 `AgentReplyGroup.tsx:325-342` 旧内联逻辑抄进测试作参考实现的结果（集相等，序不比——计数键只消费集合）
2. **引用缓存**：同数组引用两次调用返回**同一对象**（`toBe`）；内容相等的新数组 → 重算（非同一对象）
3. **undefined 共享空常量**：两次 `sessionDerivations(undefined)` 同一引用、且各项为空容器
4. **familyToolCountsCached**：夹具每个 distinct base 的值 === 直调 `countFamilyToolCounts(msgs, streams, 该族任一 ssi)`；换一个内容已变的**新** streams Map（某行 toolCalls 变多）→ 结果反映新值（缓存失效，Review Focus ③）
5. **dispatchSegmentByTaskIdCached**：与直调 `buildDispatchSegmentByTaskId` 相等；streams 换引用且 dispatches 有变 → 反映新值
6. `__resetSessionDerivationsForTest` 后缓存清空（同引用重算）

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/session-derivations.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `session-derivations.ts`**

按 Interfaces 块实现；`familyToolCountsCached` 内部逻辑 = `countFamilyToolCalls` 的逐 base 参数化（`stream-family.ts:12` 的 `ownBases` 恒为单元素集 `{base}`——其循环只 add 与 base 相同的值，inFamily(x) ≡ base(x)===base，可直接按 base 一遍归类）；`dispatchSegmentByTaskIdCached` 内部复用 `sessionDerivations(messages).streamTaskIdMap`。文件头注释写明缓存键契约（messages 引用 + streams 引用双层）与击穿陷阱（`?? []`）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/session-derivations.test.ts`
Expected: PASS（全用例）

- [ ] **Step 5: 消费点改线（五个文件，行为逐字不变）**

- `AgentStreamSegments`（AgentStreamBubble.tsx:177-196）：**短路先行**——`stream.dispatches.length === 0` 时整组派生不计算（大多数行命中）；需要时 `const derivs = sessionDerivations(sessionMessages)`，`openCycleNo` 派生保留、改吃 `derivs.cycleIndex`。`useSessionStore` 订阅本身保留（selector 便宜）
- `MessageList`（96-98、172-176）：四个 useMemo 改为调 `sessionDerivations(messages)` / `dispatchSegmentByTaskIdCached(messages)`（useMemo 壳可保留以维持依赖语义，内部换缓存函数）
- `AgentReplyGroup`：同上五项换缓存函数；`familyRowIds`（325-342 的双重循环）改为：组内行 `streamSessionId===null` → 自身 id，否则 `derivs.familyIndex.get(base) ?? []`，并集去重；`aggregate`（348-382）的 `countFamilyToolCalls` 调用改为 `familyToolCountsCached(sessionMessages, streams).get(base)`（**先 `__reset` 不需要**——streams 从 `useStreamStore.getState().streams` 现取，引用即键）；既有 `familyCountKey` / `aggregateTaskKey` / `aggregateLaneKey` 门控全部保留（它们是重渲染触发器，与缓存互补）
- `StreamStatusRow`（319-352）：`familyMessageIds` → `sessionDerivations(sessionMessages).familyIndex.get(base) ?? []`；`familyCount` → `familyToolCountsCached(...).get(base)`（`streamSessionId` 为 null 的降级分支原样保留）；`streamTaskIdMap` → `derivs.streamTaskIdMap`
- `RunPanelBody`（199-218）：`buildDispatchSegmentByTaskId` → `dispatchSegmentByTaskIdCached(messages)`；`buildCycleIndex` → `sessionDerivations(messages).cycleIndex`；`dispatchSegmentsKey` 门控保留（缓存按 streams 引用失效，key 仍是重渲染触发器）

- [ ] **Step 6: 组件回归**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/ src/lib/`
Expected: 全 PASS（重点 `AgentReplyGroup.test.tsx`、`AgentStreamBubble.test.tsx`、`MessageList.autoscroll.test.tsx`、`MessageList.test.tsx`、`CycleScenario.test.tsx`、`RunPanel` 相关）

- [ ] **Step 7: typecheck + 复测**

Run: `npx pnpm@9.0.0 typecheck`；`cd electron && node scripts/perf-measure.mjs --label a1`
Expected: typecheck 过；a1 报告生成，与 baseline 相比视图/会话切换最长任务下降（数字记入执行台账；不达标不阻塞本任务——A2/A3 未上）

- [ ] **Step 8: 提交**

```bash
git add renderer/src/lib/session-derivations.ts renderer/src/lib/session-derivations.test.ts \
  renderer/src/components/im/MessageList.tsx renderer/src/components/im/AgentReplyGroup.tsx \
  renderer/src/components/im/AgentStreamBubble.tsx renderer/src/components/im/RunPanel.tsx
git commit -m "fix: 会话级派生共享缓存消 O(N²)（五函数 + 族索引；AgentStreamSegments 无派发段短路）"
```

---

### Task 3: A2 巨型回复折叠（预览门禁 → 实现）

**Files:**
- Create: `renderer/src/lib/segment-fold.ts`
- Create: `renderer/src/lib/segment-fold.test.ts`
- Create: `renderer/src/components/im/SegmentFoldBar.tsx`
- Create: `renderer/src/components/im/SegmentFoldBar.test.tsx`
- Modify: `renderer/src/components/im/AgentStreamBubble.tsx`（AgentStreamSegments 渲染段 198-271）
- Modify: `renderer/src/components/im/AgentStreamBubble.test.tsx`（折叠集成用例）
- Preview（gitignored）: `.superpowers/sdd/2026-12-12-session-render-perf/preview/`

**Interfaces:**
- Consumes: `RenderSegment` / `groupToolSegments`（`lib/group-tool-segments.ts`）、Task 2 无依赖（纯渲染层）
- Produces:

```ts
// lib/segment-fold.ts
export const FOLD_THRESHOLD = 150;
export const FOLD_TAIL = 100;
export interface FoldPlan { folded: boolean; hiddenCount: number; renderFrom: number; }
export function foldPlan(segmentCount: number, isStreaming: boolean, messageId: string): FoldPlan;
export function isSegmentFoldExpanded(messageId: string): boolean;
export function expandSegmentFold(messageId: string): void;
export function __resetSegmentFoldForTest(): void;
```

```tsx
// components/im/SegmentFoldBar.tsx
export function SegmentFoldBar({ hiddenCount, onExpand }: { hiddenCount: number; onExpand: () => void }): JSX.Element;
// 按钮文案「已折叠更早 N 段 · 点击展开」；类名以预览定值单为准（token-only）
```

- [ ] **Step 1: 三态静态预览（momo-ui-preview-rules 门禁）**

加载 skill `momo-ui-preview-rules`，按其流程产出三态静态预览：①折叠条态（150+ 段终态消息，尾部 100 段 + 顶部折叠条）②展开后态（无条、全段）③流式中态（条不出现）。预览文件与定值记录落 `.superpowers/sdd/2026-12-12-session-render-perf/preview/`。**产出后停下，交负责人确认后才继续 Step 2**（P1 新组件门禁；类名以确认的定值单为准）。

- [ ] **Step 2: 写失败测试**

`segment-fold.test.ts`：阈值边界（150 不折、151 折、hiddenCount=51）；`isStreaming=true` 恒不折；展开后不折；`__resetSegmentFoldForTest` 复位。
`SegmentFoldBar.test.tsx`：渲染「已折叠更早 N 段」与 N；点击触发 onExpand。
`AgentStreamBubble.test.tsx` 扩展（终端流造 200 个 tool 段）：折叠态渲染段数=100 且折叠条在；`isStreaming` 200 段全渲染、无条；点击展开 → 200 段全渲染、条消失；**卸载重挂仍展开**（Review Focus ②）；折叠前后 `useStreamStore` 的 streams 引用与内容不变（纯渲染层锁）；流式光标仍在可见末段（streaming 用例）。

- [ ] **Step 3: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/segment-fold.test.ts src/components/im/SegmentFoldBar.test.tsx src/components/im/AgentStreamBubble.test.tsx`
Expected: FAIL（模块不存在 / 折叠用例红）

- [ ] **Step 4: 实现 `segment-fold.ts` + `SegmentFoldBar.tsx`**

`foldPlan` 纯函数按 Interfaces 块（streaming / 未超阈值 / 已展开 → `{folded:false, hiddenCount:0, renderFrom:0}`）；展开态存模块级 `Set<string>`。`SegmentFoldBar` 按预览定值单实现。

- [ ] **Step 5: AgentStreamSegments 接线**

```tsx
const plan = foldPlan(renderSegments.length, isStreaming, message.id);
const [foldTick, setFoldTick] = useState(0); // 模块 Set 非响应式——展开后本地驱动一次重渲染
const onExpand = () => { expandSegmentFold(message.id); setFoldTick((t) => t + 1); };
const baseIndex = plan.folded ? plan.renderFrom : 0;
const visible = plan.folded ? renderSegments.slice(plan.renderFrom) : renderSegments;
// plan.folded 时段列表上方渲染 <SegmentFoldBar hiddenCount={plan.hiddenCount} onExpand={onExpand} />
// map 的 i 改为 baseIndex + i（Task 4 的 cacheKey 要用全量稳定索引）
// isLastSegment 按 visible 计算（流式光标键不变）
```

- [ ] **Step 6: 跑测试确认通过 + 组件回归**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/ src/lib/`
Expected: 全 PASS

- [ ] **Step 7: typecheck + 复测**

Run: `npx pnpm@9.0.0 typecheck`；`cd electron && node scripts/perf-measure.mjs --label a2`
Expected: a2 报告生成（期望视图/会话切换最长任务显著下降——巨型消息 1000+ 段是主诉大头；数字记台账）

- [ ] **Step 8: 提交**

```bash
git add renderer/src/lib/segment-fold.ts renderer/src/lib/segment-fold.test.ts \
  renderer/src/components/im/SegmentFoldBar.tsx renderer/src/components/im/SegmentFoldBar.test.tsx \
  renderer/src/components/im/AgentStreamBubble.tsx renderer/src/components/im/AgentStreamBubble.test.tsx
git commit -m "fix: 巨型回复超阈值折叠为尾部 100 段 + 展开条（纯渲染层、流中不折、展开态跨重挂保持）"
```

---

### Task 4: A3 Markdown 渲染减负

**Files:**
- Modify: `renderer/src/components/im/MarkdownBody.tsx`（包 `React.memo`）
- Create: `renderer/src/components/im/LazyMarkdownBody.tsx`
- Create: `renderer/src/components/im/LazyMarkdownBody.test.tsx`
- Modify: `renderer/src/components/im/AgentStreamBubble.tsx`（AgentStreamSegments text 段 → LazyMarkdownBody）
- Modify: `renderer/src/components/im/AgentReplyGroup.tsx`（GroupAgentRow 静态正文 → LazyMarkdownBody）

**Interfaces:**
- Consumes: `MarkdownBody`（props `children: string; deferHighlight?: boolean`）
- Produces:

```tsx
export function LazyMarkdownBody({ cacheKey, children, deferHighlight }: {
  cacheKey: string; children: string; deferHighlight?: boolean;
}): JSX.Element;
export function __resetLazyMarkdownForTest(): void;
```

行为契约：模块级 `seen: Set<string>`；已见 → 直接 `MarkdownBody`；未见 → 纯文本 div（`whitespace-pre-wrap break-words` + 正文文本 token 类，保 break 与换行）+ ref 挂 `IntersectionObserver`（`rootMargin:'200px'`）首次命中 → `seen.add(cacheKey)` + 置本地 visible → 渲染 `MarkdownBody` 并 disconnect。`deferHighlight` 透传。流式活跃段不经懒渲染（现状即 defer）。

- [ ] **Step 1: 写失败测试 `LazyMarkdownBody.test.tsx`**

jsdom 无 IntersectionObserver → 文件内 `vi.stubGlobal('IntersectionObserver', <桩类>)`（桩构造记录 callback/element，暴露 `trigger()` 手动派发——momo-test-rules：不 mock 全局语义之外的任何东西）：

1. 初次挂载：纯文本（断言 `whitespace-pre-wrap` 与原文在场、无 `.md-body`）
2. 桩 `trigger()` 后：`.md-body` 在场（升级且 disconnect 被调）
3. 同 `cacheKey` 新实例再挂载：直接 `.md-body`，不降级（Review Focus ⑤）
4. `__resetLazyMarkdownForTest` 后回纯文本
5. `cacheKey` 不同互不影响

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/LazyMarkdownBody.test.tsx`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `LazyMarkdownBody.tsx` + `MarkdownBody` 包 memo**

`MarkdownBody` 导出改为 `memo(function MarkdownBodyImpl(...) {...})`（props 均原始值，Object.is 命中；memo 是重渲染防护、行为不可直接断言——不加假测试，靠既有 MarkdownBody 相关用例回归）。`LazyMarkdownBody` 按 Interfaces 契约实现。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/LazyMarkdownBody.test.tsx`
Expected: PASS

- [ ] **Step 5: 两处接线**

- `AgentStreamSegments` text 段：`<LazyMarkdownBody cacheKey={`${message.id}:seg:${baseIndex + i}`} deferHighlight={isStreaming && isLastSegment}>{seg.text}</LazyMarkdownBody>`（`baseIndex` 来自 Task 3——折叠/展开间索引稳定；Task 3 已并线则直接用其变量）
- `GroupAgentRow` 静态正文（AgentReplyGroup.tsx:186）：`<LazyMarkdownBody cacheKey={message.id}>{message.body}</LazyMarkdownBody>`
- `MessageBubble` owner 正文与 `ThinkingSection` 展开内容**不动**（owner 行量少；思考区用户主动展开）

- [ ] **Step 6: 组件回归 + typecheck**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/`；`npx pnpm@9.0.0 typecheck`
Expected: 全 PASS

- [ ] **Step 7: 复测 + shiki 条件项判定**

Run: `cd electron && node scripts/perf-measure.mjs --label a3`
Expected: a3 报告生成。**读 a1/a2/a3 报告的 top 函数表**：若 CodeBlock/shiki 高亮函数进 top 5 → 在报告与台账记「跟进项」（按 spec §3.3 条件项，不在本计划实现）；否则判定关闭。

- [ ] **Step 8: 提交**

```bash
git add renderer/src/components/im/MarkdownBody.tsx renderer/src/components/im/LazyMarkdownBody.tsx \
  renderer/src/components/im/LazyMarkdownBody.test.tsx \
  renderer/src/components/im/AgentStreamBubble.tsx renderer/src/components/im/AgentReplyGroup.tsx
git commit -m "fix: MarkdownBody memo + 视口懒渲染（重挂不再全量重新 parse）"
```

---

### Task 5: 终测、全量门禁与收尾

**Files:**
- Modify: `docs/specs/2026-12-12-session-render-perf-design.md`（状态行 → 已实施；附录 B 实施期修订记录）
- Modify: `AGENTS.md`（项目概述加 2026-12-12 条目 + 关键文档加 spec/plan 两行）
- Create: `.omo/feature-matrices/2026-12-12-session-render-perf.md`（gitignored）

**Interfaces:**
- Consumes: Task 1 的测量脚本与全部标签报告；spec §3.1 预写的分流裁决规则（复测不达标时用）

- [ ] **Step 1: 终测**

Run: `cd electron && node scripts/perf-measure.mjs --label final`
Expected: final 报告两动作的 longest-task 中位数较 baseline 改善 ≥ 3 倍（mac 相对口径，spec §3.4）。**不达标 → 按 spec §3.1 分流裁决处理（时间线主路径残余扫描占大头 → 本分支内扩；面板/hub 路径 → 记另行立项），不得带病收尾。**

- [ ] **Step 2: 全量门禁（两 workspace 依次各跑一遍——AGENTS.md 陷阱表）**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint && cd electron && node scripts/test.mjs`（另开一遍）`cd renderer && npx pnpm@9.0.0 vitest run`
Expected: 全绿；记录文件/用例数进台账（基线参考：electron 768 文件 / 8746 用例、renderer 298 文件 / 4736 用例，2026-12-12 时点）；跑前跑后核对 `~/.momo-studio/state.db-wal` 修改时间未变

- [ ] **Step 3: 消费面矩阵**

写 `.omo/feature-matrices/2026-12-12-session-render-perf.md`：行 = 三刀 × 消费面（视图切换重挂 / 会话切换重挂 / 流式中 / loadOlder 上滑 / 巨型消息展开 / 面板 RunPanel 路径），列 = W1–W4 自动化证据（测试名 / 复测标签）+ W5 真机验收（待负责人，悬置）。

- [ ] **Step 4: Windows 真机终验悬置项**

在最终报告与台账写明操作（负责人执行）：真机上打开真实大会话（或拷贝夹具目录到 Windows `%APPDATA%` 对应位置），从看板/别的会话切回，体感无 ≥1s 冻结即过；可选 `--remote-debugging-port` 取 trace。先例：windows-process-ownership / agent-wake-reliability 的「待负责人执行」条目。

- [ ] **Step 5: 文档收尾 + 提交**

spec 状态行改「已实施（附录 B 实施期修订见下）」并把执行期裁定追加为附录 B；AGENTS.md 概述 bullet（一段话：取舍 + 三刀 + 测量口径 + Windows 悬置）与关键文档两条；执行台账收口（worktree 执行时台账随 worktree，收尾拷回主检出——AGENTS.md 惯例）。

```bash
git add docs/specs/2026-12-12-session-render-perf-design.md AGENTS.md
git commit -m "docs: 会话切回渲染性能修复收官（spec 附录 B + AGENTS 概览）"
```
