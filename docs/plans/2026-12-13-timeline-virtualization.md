# 时间线虚拟化（方向 C）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 时间线滚动模型重写为行级虚拟化（react-virtuoso），把切回 / 滚动 / 展开的挂载成本钉到 O(视口)——2500 行夹具下 busyMs 较 `pre-c` 基线 ≥ 3 倍改善且与 300 行量级同级；一并修复合游标翻页断流与两个定位锚点。

**状态（2026-12-13 已实施）**：十任务全部落地；执行期对计划字面的三处必要修正（firstItemIndex 基准 / 挂载期贴底机制 / 懒水合分层）与全部实施期裁定见 spec 附录 B，以 spec 为准。

**Architecture:** flat 行级数据模型（`groupTimelineRows` 展平 + 组框行级装饰）+ Virtuoso 接管滚动（firstItemIndex prepend 锚定 / followOutput 贴底 / startReached 翻页 / scrollToIndex 定位）+ 单条消息内部 A2 折叠 / B 段级懒水合 / A3 Markdown 懒渲染。复合游标翻页（`(createdAt, rowId)`）是唯一放行的 IPC 契约面。

**Tech Stack:** react-virtuoso（**唯一新依赖**）、既有 zustand / vitest / CDP 测量尺子。

**Spec:** `docs/specs/2026-12-13-timeline-virtualization-design.md`（§2.2 滚动语义映射表是验收合同、附录 A 五裁定、附录 A · C1 复合游标契约放行——冲突一律以 spec 为准）

**分支：** `feat/timeline-virtualization`（自 P1 合入后的 main）。**执行环境：worktree**（执行时控制者经 using-git-worktrees 创建，随后 `npx pnpm@9.0.0 install` + `cd electron && npx electron-rebuild -f -w better-sqlite3 -w keytar`（canvas 失败无害）+ `npx pnpm@9.0.0 build`——AGENTS.md 陷阱表「新 worktree」流程；`.omo/qa-reports` 与台账随 worktree、收尾拷回主检出）。

## Global Constraints

- react-virtuoso 是**唯一允许的新依赖**；不装 ws / react-window / 缓存库
- **滚动语义映射表（spec §2.2）逐行是合同**：贴底三条件（首渲染 / 会话切换 / 自己发消息无条件贴底；agent 追加只在本就在底部时跟随）、流式不打断浏览、翻页锚定、定位闪烁
- **行级展平**：组级整块 item 是反目标（几百行组会让虚拟化失效）
- IPC 契约唯一放行面 = 复合游标（`ImMessage.rowId` + `loadOlder` 的 `before: { createdAt, rowId }`）；store 的 messages/events 结构除 rowId 外**零改动**
- 门禁三件套：2500 行夹具 busyMs ≥ 3× 改善 + 与 300 行量级同级 + DOM 锁（切回落定点 `document.querySelectorAll('[data-ml-row]').length ≤ 60`）
- A2 折叠视觉以 **spec §2.4 内联定值合同**为准（ChevronsDown 16/1.75 右置 / 类名全文 / 文案 / mb-2 容器）
- TypeScript strict（禁 any/@ts-ignore）；注释中文；renderer 单测贴源 colocated；Conventional Commits 一律 `feat:`（数据侧修复可 `fix:`）；**不动版本号**（合并时 +1 alpha）
- 测试隔离红线：夹具走 `AP_USER_DATA_DIR`，跑前后核对 `~/.momo-studio/state.db-wal` 修改时间
- jsdom 量不了布局：滚动语义断言以数据层（atBottom 状态 / firstItemIndex / flatRows）为主；凡断言「消息都在 DOM」的既有用例改数据层断言

## Review Focus

（最可能咬人的五类输入——已锚到 owning task）

1. **自己发消息不贴底 / 流式打断浏览**（贴底语义丢失是本类重构的头号事故）→ Task 6 的 followOutput 回调契约测试
2. **prepend 锚定漂移**（翻页后视口跳动）→ Task 6 的 firstItemIndex 算术测试 + Task 3 翻页全量锁
3. **组边界装饰错位**（first/last 在回执行并入组 / 空组抑制 §7.7 / 单行组的边界）→ Task 5 等价锁（展平前后消息集与组归属逐行相等）
4. **同毫秒边界漏行**（复合游标）→ Task 3 的同毫秒对夹具锁
5. **定位链路静默失效**（TaskProgressButton 视口外 `el === null` 静默 return）→ Task 7 改接测试（两锚点都走虚拟定位流）

---

### Task 1: virtuoso 依赖与滚动语义 spike

**Files:**
- Modify: `renderer/package.json`（+`react-virtuoso`，版本取当时最新稳定 4.x）
- Create: `renderer/src/components/im/timeline-virtuoso.test.tsx`（spike 验证沉淀为语义锁；若 jsdom 驱动不了 Virtuoso，改为抽出的纯逻辑测试 + 报告里记录真机核验，测试文件名不变）

**Interfaces:**
- Produces: 依赖就位 + 三项判定记录（进 Task 1 报告，后续任务消费）：① 升序 data + `firstItemIndex` 递减 prepend 的锚定是否成立；② item 内容增长（流式）在 atBottom 时是否保持贴底——**不成立则 Task 6 采用 spec 已知限制 3 的兜底**（内容增长时手动 scrollToBottom）；③ jsdom 下 Virtuoso 可渲染性（决定测试迁移策略的断言层次）

- [ ] **Step 1: 安装依赖**

Run: `cd renderer && npx pnpm@9.0.0 add react-virtuoso`
Expected: package.json + lockfile 更新；typecheck 过（`npx pnpm@9.0.0 typecheck`）

- [ ] **Step 2: 写 spike 测试（先按能写的最深层次写）**

测试三块（jsdom）：① 最小 `Virtuoso` 渲染冒烟（data 3 行、断言 itemContent 被调 / 行内容在 DOM——不成立则 `describe.skipIf` 记录原因）；② followOutput 回调契约：`followOutput={(isAtBottom) => (isAtBottom || forceRef.current ? 'auto' : false)}` 的逻辑抽成纯函数 `followPolicy(isAtBottom, forceSticky: boolean)` 测试三语义（贴底三条件映射）；③ prepend 算术：`firstItemIndex -= newCount` 的纯函数化测试。注：②③是 Task 6 要复用的逻辑，放 `renderer/src/lib/timeline-scroll.ts`（本任务创建）+ 贴源测试。

- [ ] **Step 3: 真机核验（dev server）**

Run: `npx pnpm@9.0.0 dev`（主检出跑，不改代码）→ 人工在任一会话验证 virtuoso 的贴底 / 内容增长跟随手感（不必接入时间线——用一个临时本地页面或直接读 virtuoso 文档行为 + devtools 试验，过程记报告）
Expected: 三项判定记录进报告（含已知限制 3 是否需要兜底的结论）

- [ ] **Step 4: 提交**

```bash
git add renderer/package.json renderer/pnpm-lock.yaml renderer/src/lib/timeline-scroll.ts \
  renderer/src/lib/timeline-scroll.test.ts renderer/src/components/im/timeline-virtuoso.test.tsx
git commit -m "feat: 引入 react-virtuoso 并沉淀滚动语义 spike 锁（followPolicy / prepend 算术）"
```

---

### Task 2: 夹具加量 + 测量脚本扩展 + `pre-c` 基线

**Files:**
- Modify: `electron/scripts/perf-seed.mjs`（`--rows <N>` 参数缺省 2500；`GIANT_IDX = rows − 2`；夹具**故意造同毫秒对**——第 100/200 行位插 3 对同毫秒行供 Task 3 回归锁消费〔种子只负责种〕）
- Modify: `electron/scripts/perf-measure.mjs`（`LABELS` 增 `pre-c|post-c`；报告输出 DOM 行数计数——pre-c 数 `[id^="msg-"]`、post-c 数 `[data-ml-row]`，两个选择器都输出）

**Interfaces:**
- Consumes: Task 1 无依赖；P1 尺子现状（隔离守卫 / busyMs / Profiler）
- Produces: `.omo/qa-reports/2026-12-13-timeline-virtualization/pre-c.{json,md}`（后续所有门禁对比的基线）

- [ ] **Step 1: 种子参数化 + 同毫秒对**

`--rows`（缺省 2500）+ 巨型位缩放 + 同毫秒对（对内两行相同 createdAt、不同 rowid，插在两处固定行位并写进 manifest 供测试断言）。

- [ ] **Step 2: 测量脚本扩展**

LABELS 数组加两值；动作读数后追加 `Runtime.evaluate` 数两个选择器；md/json 报告带计数。前置断言改按 `--rows`（manifest 读 topRows）。

- [ ] **Step 3: 跑 `pre-c` 基线（worktree 内构建后）**

Run: `npx pnpm@9.0.0 build && cd electron && node scripts/perf-seed.mjs && node scripts/perf-measure.mjs --label pre-c`
Expected: 报告生成；2500 行未虚拟化的 busyMs 显著高于 300 行基线（预期数倍——这正是要修的量级）；隔离核对行「未变 ✓」；同毫秒对在 manifest 里可读

- [ ] **Step 4: 提交**

```bash
git add electron/scripts/perf-seed.mjs electron/scripts/perf-measure.mjs
git commit -m "feat: 测量夹具加量至 2500 行（巨型位缩放 + 同毫秒对）与 pre-c 标签"
```

---

### Task 3: 复合游标翻页（数据侧，含 P1 缺陷修复）

**Files:**
- Modify: `electron/src/main/storage/messages/repo.ts`（`MessageRow` 增 `rowId: number`；`rowToCamel` 带 rowid；`listOlderMessages` 复合 WHERE + `DESC, rowid DESC` 取窗口上沿再反转）
- Modify: `electron/src/main/im/session.ipc.handlers.ts`（`session:loadOlder` handler 收 `before: { createdAt, rowId }`）
- Modify: `electron/src/preload/index.ts`（loadOlder 传参形状）
- Modify: `renderer/src/ipc/types.d.ts`（`ImMessage.rowId: number`——注释写明与 electron 端 MessageRow 对齐；`loadOlder(sessionId, before: { createdAt: number; rowId: number }, count?: number)`）
- Modify: `renderer/src/stores/session.store.ts`（`loadOlder`：游标 = 已载入行最小 `(createdAt, rowId)`；页 30 → 50）
- Modify: `renderer/src/lib/locate-message.ts`（`MAX_LOAD_OLDER_BATCHES` 50 → 200）
- Create: `electron/tests/im/session-load-older-cursor.test.ts`

**Interfaces:**
- Produces: `loadOlder(sessionId, before: { createdAt: number; rowId: number }, count?: number): Promise<{ messages: ImMessage[]; eventsByMessage: Record<string, MessageEventRow[]>; hasMore: boolean }>`；`ImMessage.rowId`（Task 6 的游标推导消费）
- 游标推导（renderer 单源）：`existing.reduce((min, m) => (m.createdAt < min.createdAt || (m.createdAt === min.createdAt && m.rowId < min.rowId) ? m : min))` 取 `(createdAt, rowId)`

- [ ] **Step 1: 写失败测试**

`session-load-older-cursor.test.ts`：① 种 120 行（含两处同毫秒对，第 60 行位对 A/B、第 100 行位对 C/D——B/D 的 rowid 更小）；② 50/页从最新往旧翻，断言每批恰好是「窗口上方紧邻 50 条」（对边界批断言同毫秒对的两行**同一批或相邻批连续到达、不漏**）；③ 翻到 `hasMore=false` 时全部 120 行进 store；④ 旧行为死亡锁——断言任何一批的返回不含「全局最旧 30 条」（除非它恰是窗口上沿）。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/im/session-load-older-cursor.test.ts`
Expected: FAIL（现行 `listOlderMessages` 取全局最旧）

- [ ] **Step 3: 实现复合游标**

`listOlderMessages(sessionId, before: { createdAt: number; rowId: number }, limit)`：`WHERE (created_at < ?) OR (created_at = ? AND rowid < ?) ORDER BY created_at DESC, rowid DESC LIMIT ?` 后反转。`rowToCamel` 与 `MessageRow` 全链带 rowId（grep 确认所有 SELECT * 消费点不破——rowid 是 SQLite 隐含列，SELECT * 不含它，**须显式 `SELECT *, rowid`**；同文件所有行查询一并补齐，漏一处即 rowId undefined）。

- [ ] **Step 4: 契约与消费点接线**

preload / handler / types.d.ts / session.store（游标推导 + 页 50）/ locate-message（上限 200）。既有 `session.ipc.handlers.test.ts`、`session.store.test.ts` 里 loadOlder 相关用例按新签名更新（保持原断言语义）。

- [ ] **Step 5: 跑测试确认通过 + 回归**

Run: `cd electron && node scripts/test.mjs tests/im/session-load-older-cursor.test.ts tests/im/session.ipc.handlers.test.ts`；`cd renderer && npx pnpm@9.0.0 vitest run src/stores/session.store.test.ts src/lib/locate-message.test.ts`
Expected: 全 PASS

- [ ] **Step 6: 提交**

```bash
git commit -m "fix: 翻页改复合游标（createdAt,rowId）——修全局最旧断流与同毫秒漏行；页 50、定位上限 200 批"
```

---

### Task 4: 时间线数据模型（flat rows + 组区间）

**Files:**
- Create: `renderer/src/lib/timeline-items.ts`
- Create: `renderer/src/lib/timeline-items.test.ts`
- Consumes: `groupTimelineRows` / `TimelineItem`（`renderer/src/lib/reply-group.ts:30`——**不改它**）

**Interfaces:**
- Produces（Task 5/6/7 消费）:

```ts
export interface FlatRow {
  message: ImMessage;
  /** 所属回复组（null = 独立行——owner / system / 里程碑 / 单行回执行） */
  group: {
    sender: string;
    /** 组内序（0 起） */
    index: number;
    total: number;
    /** 组全部行（组态聚合与 §7.7 空组抑制的输入——引用共享，不复制） */
    messages: readonly ImMessage[];
  } | null;
}
export function flattenTimeline(items: readonly TimelineItem[]): FlatRow[];
/** message id → flat 索引（Task 7 定位查表）；不在返回 -1 */
export function flatIndexOf(rows: readonly FlatRow[], messageId: string): number;
```

- [ ] **Step 1: 写失败测试**

等价锁：对含「用户行 + 连续 agent 组（含回执行并入）+ 不同 agent 换组 + 里程碑打断 + 单行回执行 + 周期行」的夹具，断言：① `flattenTimeline(groupTimelineRows(rows))` 的 `message` 序列与 `rows` 逐行相等（展平零丢失零重排）；② 每组 `index/total/messages` 自洽（index 连续 0..total-1、messages 即组原行）；③ 独立行 `group === null`；④ `flatIndexOf` 正反查（命中 / miss -1）。

- [ ] **Step 2: 跑测试确认失败** → **Step 3: 实现**（纯函数，单次扫描）→ **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/timeline-items.test.ts`

- [ ] **Step 5: 提交**

```bash
git commit -m "feat: 时间线展平数据模型（FlatRow + 组区间 + 定位查表）"
```

---

### Task 5: 行级渲染重组（非虚拟化下先落地）

**Files:**
- Modify: `renderer/src/components/im/AgentReplyGroup.tsx`（拆分：组外框组件变行级装饰 + 组状态行——保留文件，内部重组）
- Create: `renderer/src/components/im/AgentReplyRow.tsx`（单行渲染：MessageFrame 装饰按 first/middle/last + GroupAgentRow 内容复用）
- Modify: `renderer/src/components/im/MessageList.tsx`（渲染 `flattenTimeline(groupTimelineRows(rows))`——**仍是普通滚动容器**，本任务不接 Virtuoso；行容器带 `data-ml-row` 与 `id=msg-<id>`）
- Modify: `renderer/src/components/im/AgentReplyGroup.test.tsx`（按新 DOM 契约重组；**断言语义逐条保真**——组外框视觉等价物、空组抑制、组状态行随末行）
- Modify: `renderer/src/components/im/MessageList.test.tsx` / `MessageList.autoscroll.test.tsx` / `CycleScenario.test.tsx`（受影响断言最小改动）

**Interfaces:**
- Consumes: `FlatRow`（Task 4）
- Produces: `<AgentReplyRow row={FlatRow} />`（Task 6 的 Virtuoso itemContent 直接复用）；组态聚合（blankKey / aggregate / runState / continuedLabel 等既有计算）**只在组末行组件里跑一次**（每组件原有一次 → 重组后仍是每组件一次，无新增成本；组件拆分后组态计算住在末行的 `GroupStatusRow` 段）

- [ ] **Step 1: 重组渲染（先改测试再改实现的 TDD 按「断言迁移 → 实现」走）**

把 `AgentReplyGroup` 的外框/头部（MessageFrame 头）移到首行、组状态行/底部移到末行、中间行裸渲染；§7.7 空组抑制改为「组的全部行都 blank → 该组行全部不渲染」（flat 序上连续判定，等价于原「整组不渲染」）；`continuedBelow` 等组级标记随末行。既有 `GroupAgentRow`（memo）内容零改动。

- [ ] **Step 2: 等价验证**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/`
Expected: 全 PASS（重点：`CycleScenario` / `AgentReplyGroup` / `MessageList` 三套——消息集、组归属、状态行位置逐条与改前等价）

- [ ] **Step 3: typecheck + 提交**

```bash
git commit -m "feat: 回复组拆行级渲染（组框装饰化 + 组状态行随末行，为虚拟化铺路；非虚拟化下等价落地）"
```

---

### Task 6: MessageList 虚拟化重写

**Files:**
- Modify: `renderer/src/components/im/MessageList.tsx`（Virtuoso 接管：`data={flatRows}` 升序、`firstItemIndex` 状态、`followOutput`、`startReached`、`atBottomStateChange`、`scrollToIndex` ref、`increaseViewportBy`；删 `handleScroll`/`pendingScrollRestore`/`isNearBottomRef` 的旧实现——语义映射进新机制）
- Consumes: `timeline-scroll.ts`（Task 1 的 `followPolicy` / prepend 算术）、`AgentReplyRow`（Task 5）

**Interfaces:**
- Produces: `renderer/src/lib/timeline-scroll-bridge.ts`（Create 于本任务）：MessageList 挂载时注册、卸载时注销——`registerTimelineScroll(api: { scrollToMessage(messageId: string): Promise<boolean> })`；**Task 7 的两个锚点消费它**

滚动语义映射（实现合同，逐条对应 spec §2.2）：
- 贴底三条件：`followOutput={(isAtBottom) => followPolicy(isAtBottom, forceStickyRef.current)}`；`forceSticky` 在「首渲染 / 会话切换 / 自己发消息」置 true、贴底一次后清
- 流式增长：Task 1 判定 ② 成立 → followOutput 自然覆盖；不成立 → `useStreamStore.subscribe` 里 atBottom 时 `ref.scrollToBottom()`（spec 已知限制 3 兜底）
- `startReached={() => void loadOlder(activeSessionId)}`（hasMore/loadingOlder 防抖在 store 已有）
- prepend：store 的 loadOlder 前置拼接后，`firstItemIndex -= 新增行数`（去重后净增数）；会话切换重置 `firstItemIndex = 0`
- 行容器：`data-ml-row`（Task 2 的 DOM 锁消费）+ `id=msg-<id>`（flash 用）

- [ ] **Step 1: 写失败测试（数据层断言）**

`MessageList` 新增/迁移用例：① flatRows 变化渲染行数有界（mock Virtuoso 高度或断言 itemContent 回调集合 ⊆ flatRows——jsdom 下按 Task 1 判定 ③ 的层次断言）；② followPolicy 三语义（已有）；③ prepend 后 firstItemIndex 递减（组件状态断言）；④ startReached 触发 loadOlder；⑤ 空会话 / loading 态 / pendingDispatch 占位（既有用例迁移）。

- [ ] **Step 2: 实现 Virtuoso 接管** → **Step 3: 组件回归 + autoscroll 用例迁移**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/ src/lib/`
Expected: 全 PASS

- [ ] **Step 4: 复测（post-c 中期检查）**

Run: `npx pnpm@9.0.0 build && cd electron && node scripts/perf-measure.mjs --label post-c`
Expected: busyMs 显著回落（终值门禁在 Task 10 判定，此处记趋势）；DOM 锁 `[data-ml-row] ≤ 60` 生效

- [ ] **Step 5: 提交**

```bash
git commit -m "feat: MessageList 行级虚拟化（Virtuoso 接管滚动语义：贴底/翻页/流式跟随/定位桥）"
```

---

### Task 7: 定位链路重接（两个锚点）

**Files:**
- Modify: `renderer/src/lib/locate-message.ts`（`revealMessage`：切 im 视图 → 双 rAF → 经 timeline-scroll-bridge `scrollToMessage`（查 `flatIndexOf` → scrollToIndex → rAF → `getElementById` flash）→ 桥未注册或 -1 时按现行降级路径）
- Modify: `renderer/src/components/im/TaskProgressButton.tsx:101-107`（`locate()` 改调同一 `revealMessage(target.messageId)`——不再自己 getElementById）
- Modify: `renderer/src/lib/locate-message.test.ts`、`renderer/src/components/im/TaskProgressButton.test.tsx`

**Interfaces:**
- Consumes: `timeline-scroll-bridge`（Task 6）、`flatIndexOf`（Task 4）

- [ ] **Step 1: 写失败测试**（revealMessage 走桥；桥未注册时降级；TaskProgressButton 不再直接查 DOM——断言其调用 revealMessage）→ **Step 2: 实现** → **Step 3: 回归**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/locate-message.test.ts src/components/im/TaskProgressButton.test.tsx`
Expected: PASS

- [ ] **Step 4: 提交**

```bash
git commit -m "feat: 定位链路改虚拟滚动桥（revealMessage + TaskProgressButton 两锚点，scrollToIndex + flash）"
```

---

### Task 8: A2 巨型回复折叠 + SegmentFoldBar

**Files:**
- Create: `renderer/src/lib/segment-fold.ts` + `.test.ts`
- Create: `renderer/src/components/im/SegmentFoldBar.tsx` + `.test.tsx`
- Modify: `renderer/src/components/im/AgentStreamBubble.tsx`（AgentStreamSegments 接线：foldPlan / 尾部切片 / baseIndex / 折叠条）
- Modify: `renderer/src/components/im/AgentStreamBubble.test.tsx`（折叠集成用例）

**Interfaces:**
- Consumes: spec §2.4 内联定值合同（类名 / 图标 / 文案 / mb-2 容器——**逐字落码**）
- Produces: `FOLD_THRESHOLD = 150` / `FOLD_TAIL = 100` / `foldPlan(segmentCount, isStreaming, messageId)` / `expandSegmentFold` / 模块级展开 Set（`__resetSegmentFoldForTest`）；行级渲染的 `baseIndex`（Task 9 的 cacheKey 消费）

- [ ] **Step 1: 写失败测试**（阈值边界 150/151、hiddenCount、streaming 恒不折、展开跨重挂、store 不被触碰、流式光标在可见末段）→ **Step 2: 实现** → **Step 3: 回归**（`src/components/im/ src/lib/`）→ **Step 4: 提交**

```bash
git commit -m "feat: 巨型回复折叠为尾部 100 段 + SegmentFoldBar（流中不折、展开态跨重挂、纯渲染层）"
```

---

### Task 9: B 段级懒水合 + A3 Markdown 减负

**Files:**
- Create: `renderer/src/components/im/LazySegment.tsx`（+ `.test.tsx`，IO 桩）——**段级占位水合**：未见 → ~30px 占位 div；共享 IntersectionObserver（`rootMargin: '200px'`）首次命中 → 模块级已见 Set + 水合；跨重挂不降级
- Modify: `renderer/src/components/im/MarkdownBody.tsx`（React.memo）
- Create: `renderer/src/components/im/LazyMarkdownBody.tsx` + `.test.tsx`（IO 桩；已见 Set 跨重挂）
- Modify: `renderer/src/components/im/AgentStreamBubble.tsx`（text 段 / tool 段 / thinking 段的展开态接线：折叠态尾部 100 段照常直渲〔量已钉死〕，**展开后的全部段落经 LazySegment 包裹**；text 段内 `LazyMarkdownBody cacheKey={`${message.id}:seg:${baseIndex + i}`}`）
- Modify: `renderer/src/components/im/AgentReplyGroup.tsx`（GroupAgentRow 静态正文 → LazyMarkdownBody）

**Interfaces:**
- Produces: `LazySegment({ cacheKey, children, placeholderHeight? })`；`LazyMarkdownBody({ cacheKey, children, deferHighlight? })`；各自 `__resetLazyForTest`

- [ ] **Step 1: 写失败测试**（占位 → 命中水合 → 跨重挂不降级；LazyMarkdown 三态；IO 桩按 `vi.stubGlobal`）→ **Step 2: 实现** → **Step 3: 回归**（im/ + lib/）→ **Step 4: 复测（--label post-c 趋势记录）** → **Step 5: 提交**

```bash
git commit -m "feat: 段级懒水合 + Markdown 懒渲染（展开 1100 段与展开后切回均 O(视口水合)）"
```

---

### Task 10: 终测、测试迁移收口与文档收官

**Files:**
- Modify: 受虚拟化影响的既有测试文件全集（Task 5/6 已迁大部分；本任务收口扫描——grep `getAllByTestId|querySelectorAll.*msg-|messages.length` 类断言逐个判定）
- Create: `.omo/feature-matrices/2026-12-13-timeline-virtualization.md`（gitignored）
- Modify: `docs/specs/2026-12-13-timeline-virtualization-design.md`（状态行 → 已实施；附录 B 实施期修订）
- Modify: `AGENTS.md`（概览 bullet + 关键文档行——含 spec 附录 A 五裁定的落点）

**Interfaces:**
- Consumes: `pre-c` 基线（Task 2）、spec §2.5 门禁三件套、§2.2 语义合同

- [ ] **Step 1: post-c 终测**

Run: `npx pnpm@9.0.0 build && cd electron && node scripts/perf-measure.mjs --label post-c`
Expected: ① busyMs 较 `pre-c` ≥ 3 倍改善；② 与 P1 的 300 行量级（209ms/149ms）同级；③ `[data-ml-row] ≤ 60`。**不达标 → 回对应刀修复后复测，不得带病收尾。**

- [ ] **Step 2: 全量门禁（两 workspace 依次各跑一遍）**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint && cd electron && node scripts/test.mjs`；另跑 `cd renderer && npx pnpm@9.0.0 vitest run`
Expected: 全绿；记录文件/用例数（基线参考：electron 768 文件 / 8746 用例、renderer 298+ / 4736+，2026-12-12 时点）；前后核对真实库 WAL

- [ ] **Step 3: 语义合同终验清单（真机 / dev）**

逐条人工核 spec §2.2 表五行（贴底三条件 / 流式跟随 / 上滑翻页 / 锚定 / 两锚点定位）+ 已知限制 2 的占位视觉可接受性——记录进终测报告。

- [ ] **Step 4: 消费面矩阵 + Windows 真机终验悬置项 + 文档收官 + 提交**

矩阵行：滚动语义五行 × 修复面；Windows 真机（真实大会话切回体感）悬置；AGENTS bullet、spec 附录 B、台账收口拷回主检出。

```bash
git add docs/specs/2026-12-13-timeline-virtualization-design.md AGENTS.md
git commit -m "docs: 时间线虚拟化收官（附录 B 实施期修订 + AGENTS 概览）"
```
