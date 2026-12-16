# 任务看板 UI 优化实施计划（新建/编辑任务弹窗双栏 + 详情抽屉拖宽）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 新建/编辑任务弹窗换「表单左 · 描述右」840px 双栏（描述整高编辑）；任务详情抽屉默认 640px 分区重排、可拖宽、≥900px 自动切「左功能区 · 右描述」双栏，宽度持久化。

**Architecture:** 纯 renderer 布局重构——弹窗侧只动 `CreateTaskDialog` / `EditTaskDialog` 的布局容器（字段状态机逐字保留）；抽屉侧 `ui.store` 新增宽度状态（照 `sidebarWidths`/`launcherHeight` 双先例），`TaskDetailDrawer` 持拖拽与视口钳制、把有效宽度透传给 `TaskDetailPanel`，面板按阈值自派生单列/双栏两套布局。提交载荷 / IPC / 主进程零改动。

**Tech Stack:** React 18 + TypeScript strict + Tailwind 语义 token + zustand（ui.store + localStorage 持久化）+ vitest + React Testing Library（jsdom——布局锁只能锁类名/结构契约，算不了真实布局）。

**Spec:** `docs/specs/2026-12-15-task-board-ui-design.md`（含定值合同 §7 与评审裁定 R1–R6；预览 `.omo/previews/2026-12-15-task-board-ui.html` 已获批）

## Global Constraints（每个任务隐含遵守）

- 所有注释中文；Conventional Commits（`feat:` / `test:` / `refactor:`）；**特性 commit 一律不动版本号**。
- 视觉只用语义 token（`bg-surface-*` / `text-*` / 状态色经 `lib/task-status.ts`）；禁标准 Tailwind 色阶、inline 硬编码色、emoji 图标；lucide 图标 16px / stroke 1.75（现状沿用）。
- **提交载荷 / IPC / 主进程 / 数据库零改动**；任务 / run / human_requests 写路径红线不触。
- **字段状态机逐字保留**：F4 footer `form` 属性关联、K8 预填快照（依赖收窄 `[open]`）、`RecurrenceField`「只在挂载时读 value」契约、ESC 让位嵌套弹窗、F6 切任务关弹窗、peer 草稿退场语义。
- renderer 单测贴源 colocated（与组件同目录）；单文件跑法 `cd renderer && npx pnpm@9.0.0 vitest run <path>`；全量两 workspace **依次各跑一遍**（`cd electron && node scripts/test.mjs`、`cd renderer && npx pnpm@9.0.0 vitest run`）。
- 布局锁 = `data-testid` / 类名 / 结构契约断言（jsdom 量不了布局）；定值以 spec §7 为合同，漏一项 = bug。
- 测试文件里的 store 交互照 `ui.store.test.ts` 既有 `loadStore()`（模块重载）手法。

## Review Focus（最可能咬人的输入类；每行已钉进所属任务的测试）

1. **拖拽预览期间写 store**（每帧 setState + localStorage 写入 → 卡顿）→ Task 4「拖拽中不调 setTaskDetailWidth」用例锁死。
2. **双栏阈值边界**（899/900 一像素之差 + 取整）→ Task 3 边界用例（899 单列 / 900 双栏）。
3. **批量无路由回落 520 的判定单源**（`mode === 'batch' && !routingAvailable`；批量有路由但选「本机执行」不回落）→ Task 6 判定用例。
4. **持久化值校验**（坏 JSON / 非有限 / 超界 → 回默认 640，不钳制补救）→ Task 1 load 校验用例。
5. **视口钳制覆写存储值**（缩窗后存储被改小、回大屏不恢复）→ Task 4「钳制不覆写存储」用例（launcherHeight 同款语义）。

---

### Task 1: ui.store——taskDetailWidth 常量、状态与持久化

**Files:**
- Modify: `renderer/src/stores/ui.store.ts`
- Test: `renderer/src/stores/ui.store.test.ts`

**Interfaces（本任务产出，后续任务消费）:**
```ts
export const TASK_DETAIL_WIDTH_MIN = 480;
export const TASK_DETAIL_WIDTH_DEFAULT = 640;
export const TASK_DETAIL_WIDTH_MAX = 1200;
export const TASK_DETAIL_DUAL_THRESHOLD = 900;
export const TASK_DETAIL_VIEWPORT_RATIO = 0.8;
// useUiStore 增：taskDetailWidth: number（初值 = 持久化读取，缺省 640）
//           setTaskDetailWidth(width: number): void（钳制 [480,1200] + Math.round + 持久化）
//           resetTaskDetailWidth(): void（回 640 并写回）
// 持久化键 'ui.taskDetail.v1'，载荷 { width }；读取校验：非有限数值或超 [480,1200] 回默认
```

- [ ] **Step 1: 建分支**

```bash
git checkout main && git pull && git checkout -b feat/task-board-ui
```

- [ ] **Step 2: 写失败测试**（`ui.store.test.ts` 末尾新增 describe，照 `loadStore()` 手法；`DETAIL_KEY = 'ui.taskDetail.v1'`，`beforeEach` 清 localStorage）

用例（名字即合同）：
1. `'默认宽度 640，常量边界与设计一致；无持久化/损坏 JSON/超界值回落默认 640'`——断言五个常量值；`localStorage.setItem(DETAIL_KEY, '{broken')` 重载 → 640；`{width: 200}` 与 `{width: 20000}` 重载 → 640。
2. `'setTaskDetailWidth(780) 钳制取整并持久化到 ui.taskDetail.v1'`——`setTaskDetailWidth(780.6)` → **781**（四舍五入，与 spec §5.1 及 Interfaces 注释 `Math.round` 一致；执行期修订 R-P7——原稿误写 780）；`JSON.parse(localStorage.getItem(DETAIL_KEY))` → `{width: 781}`；`setTaskDetailWidth(2000)` → 1200；`setTaskDetailWidth(100)` → 480；`setTaskDetailWidth(Number.NaN)` → 640（非有限输入回落默认，照 `setLauncherHeight` 防御形态，R-P8）；重载后仍 781。
3. `'resetTaskDetailWidth() 恢复 640 并写回持久化'`。

- [ ] **Step 3: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/ui.store.test.ts`
Expected: 新 describe 三个用例 FAIL（常量未导出 / 字段不存在）。

- [ ] **Step 4: 实现**（`ui.store.ts`，照 `launcherHeight` 的 load/persist 对称写法：模块级 `loadPersistedTaskDetailWidth()` / `persistTaskDetailWidth()`，写失败静默；`clampTaskDetailWidth` 内联闭包或文件内函数，提交时钳制）

- [ ] **Step 5: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/ui.store.test.ts`
Expected: 全文件 PASS（含既有 sidebar/launcher 用例零回归）。

- [ ] **Step 6: Commit**

```bash
git add renderer/src/stores/ui.store.ts renderer/src/stores/ui.store.test.ts
git commit -m "feat: ui.store 新增任务详情抽屉宽度状态与持久化（480-1200，默认 640）"
```

### Task 2: TaskDetailPanel——单列分区重排 + width prop

**Files:**
- Modify: `renderer/src/components/task-board/TaskDetailPanel.tsx`
- Test: `renderer/src/components/task-board/TaskDetailPanel.test.tsx`、`renderer/src/components/task-board/TaskDetailDrawer.test.tsx`（标题断言适配）

**Interfaces:**
- Consumes: `TASK_DETAIL_WIDTH_DEFAULT`（Task 1）
- Produces: `TaskDetailPanelProps = { taskId: string; onClose: () => void; width?: number }`（缺省 `TASK_DETAIL_WIDTH_DEFAULT`——既有 ≈60 处测试 render 不必补 prop）；`data-testid="task-detail-desc-card"`（描述卡）、`data-testid="task-detail-actions"`（底部操作栏）；分区标题文案「任务描述」「基本信息」（锁进测试）。

- [ ] **Step 1: 写失败测试**（`TaskDetailPanel.test.tsx` 新增 describe「单列分区重排（spec 2026-12-15 §5.4）」）

用例（缺省 width=640 → 单列）：
1. `'头部两行：#id+徽标行与标题行分离，标题 14px/600 类名'`——`#task-1` 与任务名分属两个元素（getByText 各自命中）；标题元素类含 `text-[14px] font-semibold`。
2. `'描述进任务描述分区卡（surface-2 卡 + max-h-220 内滚类）'`——`screen.getByText('任务描述')` 存在；`getByTestId('task-detail-desc-card')` 类含 `bg-surface-2` 与 `max-h-[220px] overflow-y-auto`；描述文本在卡内。
3. `'描述为空 → 分区常驻 + 「暂无描述」空态'`（R6）——description 空的夹具：`getByText('任务描述')` 与 `getByText('暂无描述')` 均命中。
4. `'基本信息分区：meta 网格类名（grid-cols-2 gap-x-4 gap-y-2）'`——`getByText('基本信息')` 存在，其后网格容器类含 `grid grid-cols-2`。
5. `'操作栏分组：主操作组 + 取消任务 danger-outline 分离'`——`getByTestId('task-detail-actions')` 内取消任务按钮类含 `border-status-error text-status-error`（danger-outline）；编辑/暂停在主操作组容器（组内 flex-1）。
6. `'readOnly（归档）→ 操作栏整栏不渲染'`——archivedAt 夹具：`queryByTestId('task-detail-actions')` 为 null（现状行为锁）。
7. `'警示块（draft 未指派 / errorMessage）在徽标行与描述分区之间'`——draft 无目标夹具：警示文本的元素先于 `task-detail-desc-card` 出现（DOM 序断言）。

- [ ] **Step 2: 既有断言适配**（拆两行破坏的合并标题断言，逐处改为 `#task-1` + 任务名两次断言）：
  - `TaskDetailPanel.test.tsx` 行 572 / 605 / 619 / 826 / 834 / 879 / 1002 / 1018 的 `findByText('#task-1 示例任务')` 形态；
  - `TaskDetailDrawer.test.tsx` 行 119 / 126 / 134 / 143 / 161 的 `findByText('#task-1 抽屉示例任务')` 形态。

- [ ] **Step 3: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/TaskDetailPanel.test.tsx src/components/task-board/TaskDetailDrawer.test.tsx`
Expected: 新用例 FAIL；适配行在改断言前同红。

- [ ] **Step 4: 实现单列重排**（`TaskDetailPanel.tsx`）

要点：props 增可选 `width`（本任务暂只用于接住类型，双栏分支在 Task 3；避免 unused——可 `void width` 或留 TODO 注释并 ESLint 过）；头部两行（行 1 = `#id` + 徽标 + 待收尾 + 已归档只读 + 放行提示 inline span + 关闭 X 右；行 2 = 标题 `text-[14px] font-semibold`；路由行不变）；滚动区 `p-4 flex flex-col gap-4`，分区序照 spec §5.4（任务描述卡 → 基本信息 → run 时间线〔既有〕→ 未决请求〔既有〕→ 验收操作〔既有〕→ TaskChangesView〔既有〕→ 进入执行会话〔既有〕）；底部操作栏改分组（左组 flex + 各按钮 flex-1，右 danger-outline 取消任务）；警示块落位照 §5.4（放行提示留头部行 1 inline，R1）；所有既有条件渲染谓词、轮询、订阅、F6、K8、嵌套弹窗零改动。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/TaskDetailPanel.test.tsx src/components/task-board/TaskDetailDrawer.test.tsx`
Expected: PASS（含适配后的既有用例）。

- [ ] **Step 6: Commit**

```bash
git add renderer/src/components/task-board/TaskDetailPanel.tsx renderer/src/components/task-board/TaskDetailPanel.test.tsx renderer/src/components/task-board/TaskDetailDrawer.test.tsx
git commit -m "feat: 任务详情单列分区重排（头部两行/描述卡/基本信息/操作分组）"
```

### Task 3: TaskDetailPanel——双栏布局分支（width ≥ 900）

**Files:**
- Modify: `renderer/src/components/task-board/TaskDetailPanel.tsx`
- Test: `renderer/src/components/task-board/TaskDetailPanel.test.tsx`

**Interfaces:**
- Consumes: `TASK_DETAIL_DUAL_THRESHOLD`（Task 1）、`width` prop（Task 2）
- Produces: `data-testid="task-detail-col-functional"`（左功能区列）、`data-testid="task-detail-col-desc"`（右描述列）；`dual = width >= TASK_DETAIL_DUAL_THRESHOLD`（面板内自派生）。

- [ ] **Step 1: 写失败测试**（新增 describe「双栏布局（spec §5.5，阈值 900）」）

用例：
1. `'width=900 → 双栏：左功能区列 + 右描述列，栅格类 1.2fr/1fr'`——render 带 `width={900}`：两 testid 均命中；外层 grid 容器类含 `grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]`；基本信息 / run 时间线在左列内（`within(colFunctional)`）；描述卡在右列内（`within(colDesc)`）且类含 `flex-1 min-h-0 overflow-y-auto`（整高内滚）。
2. `'width=899 → 仍单列（边界）'`（Review Focus #2）——两列 testid 均 `queryByTestId` 为 null。
3. `'双栏描述为空 → 右列常驻「暂无描述」'`（R6 两布局一致）。
4. `'双栏下操作栏整宽固定底部（不在任一列内）'`——`task-detail-actions` 是两列 grid 的兄弟节点。
5. `'双栏下警示块置功能区顶部'`——draft 夹具 + `width={1000}`：警示块在左列内、先于基本信息分区。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/TaskDetailPanel.test.tsx`
Expected: 新 describe FAIL（无双栏分支）。

- [ ] **Step 3: 实现双栏分支**

要点：`const dual = width >= TASK_DETAIL_DUAL_THRESHOLD`；体区渲染成两个形态：单列 = Task 2 的分区流；双栏 = `grid grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] gap-5 p-4 min-h-0`，左列 `overflow-y-auto` 装（警示块 → 基本信息 → run 时间线 → 未决请求 → 验收操作 → TaskChangesView → 进入执行会话），右列装「任务描述」分节 + 描述卡 `flex-1`；头部与操作栏两形态共用（头部通栏 / 操作栏整宽）。分区内容抽成局部变量/小组件复用，避免两份拷贝漂移。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/TaskDetailPanel.test.tsx`
Expected: PASS 全文件。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/components/task-board/TaskDetailPanel.tsx renderer/src/components/task-board/TaskDetailPanel.test.tsx
git commit -m "feat: 任务详情按宽度阈值 900 切换左功能区/右描述双栏布局"
```

### Task 4: TaskDetailDrawer——拖宽接线（手柄 + 视口钳制 + width 透传）

**Files:**
- Modify: `renderer/src/components/task-board/TaskDetailDrawer.tsx`
- Test: `renderer/src/components/task-board/TaskDetailDrawer.test.tsx`

**Interfaces:**
- Consumes: `useUiStore.taskDetailWidth / setTaskDetailWidth / resetTaskDetailWidth` + `TASK_DETAIL_WIDTH_*` 常量（Task 1）；`TaskDetailPanel` 的 `width` prop（Task 2/3）。
- Produces: `data-testid="task-detail-resizer"`（拖拽手柄命中区）；抽屉 `aside` 宽度 = effectiveWidth。

- [ ] **Step 1: 写失败测试**（照 `Sidebar.test.tsx` 拖拽手法：`fireEvent.pointerDown(getByTestId('task-detail-resizer'), { clientX })` → `fireEvent.pointerMove(window, …)` → `fireEvent.pointerUp(window, …)`）

用例（jsdom `window.innerWidth` 默认 1024 → 视口上限 819；用例内可 `vi.stubGlobal` / 直接赋 `window.innerWidth` 控制视口，测完还原）：
1. `'默认宽度 640：aside style.width=640px，向 Panel 透传 width'`。
2. `'拖拽：down→move 实时预览宽度，up 一次提交（不写 store 于预览中）'`（Review Focus #1）——store 真实接线（不 mock ui.store 或 mock `setTaskDetailWidth` 计数）：pointerDown(clientX=700)（左缘在 1024-640=384 …按实现起点推导 clientX 使拖宽 100）→ pointerMove → 断言期间 `setTaskDetailWidth` 未被调用且 aside 宽度已变 → pointerUp → `setTaskDetailWidth` 调用一次、值为钳制后的提交值。
3. `'拖拽钳制：低于 480 提交 480，高于 1200 提交 1200'`（方向：左拖 = 变宽，公式与 Sidebar 镜像 `width = start.width + start.x - clientX`）。
4. `'双击重置 640'`——`fireEvent.doubleClick(getByTestId('task-detail-resizer'))` → `resetTaskDetailWidth` 被调。
5. `'视口钳制不覆写存储值'`（Review Focus #5）——store 存 1100，`window.innerWidth = 1000`（80% = 800）→ aside 宽 800，`useUiStore.getState().taskDetailWidth` 仍 1100；`window.innerWidth = 1600` → 宽 1100 恢复；resize 事件（`fireEvent.resize(window)`）后同断言。
6. `'手柄可访问性契约：role=separator + aria-orientation=vertical + aria-label'`。
7. `'ESC 让位嵌套弹窗行为不变'`——既有用例（drawer test 行 148 起）跑绿即可，不新写。
8. `'轻点手柄（未拖动）不覆写存储值'`（执行期修订 R-P9：照 `SessionLauncher` 先例「有看得见的变化才落库」）——store 1100、`window.innerWidth = 1000`（显示 800）：同一 `clientX` 的 pointerDown + pointerUp → `setTaskDetailWidth` 未被调用，store 仍 1100。
9. `'拖拽预览同受视口钳制'`（执行期修订 R-P10，所见即所得）——`window.innerWidth = 1000`（上限 800）：拖到远超上限 → 预览宽度止于 800，不出现「拖时双栏、松手回落」。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/TaskDetailDrawer.test.tsx`
Expected: 新用例 FAIL（无手柄 / 固定 380）。

- [ ] **Step 3: 实现**（`TaskDetailDrawer.tsx`）

要点：`w-[380px]` → `style={{ width: effectiveWidth }}`；`stored = useUiStore((s) => s.taskDetailWidth)`、`previewWidth` 本地态（拖拽中）；视口钳制 `clampToViewport(w) = max(TASK_DETAIL_WIDTH_MIN, min(w, floor(window.innerWidth * TASK_DETAIL_VIEWPORT_RATIO)))`，**存储值与拖拽预览同受此钳制**：`effectiveWidth = clampToViewport(previewWidth ?? stored)`（执行期修订 R-P10——预览与松手后同口径，杜绝「拖时双栏、松手回落」）；挂 `resize` 监听（passive）更新一个视口态；手柄 = 左缘全高 12px 命中区 + 内部 pill（`w-1 h-10 bg-strong rounded-full`，hover/拖拽中 `bg-accent-500` + `h-[60px]`），`role="separator"` + `aria-orientation="vertical"` + `aria-label="调整任务详情宽度（双击重置默认宽度）"`，`cursor-ew-resize touch-none`；拖拽机制照 `Sidebar.tsx`（pointer capture try/catch、window move/up/cancel、双击重置、拖拽中容器 `select-none`），**提交条件照 `SessionLauncher.tsx`**（执行期修订 R-P9：起点取按下时的 effectiveWidth，up / pointercancel 时仅当 `clampToViewport(提交值)` ≠ 起点显示宽度——**所见值比较**——才调 `setTaskDetailWidth`，提交值本身只钳 [480,1200]：存意图、视口钳制只在渲染期，launcherHeight 同款纪律；轻点不覆写存储偏好）；拖拽中组件卸载：移除 window 监听、不提交；`<TaskDetailPanel taskId={taskId} onClose={onClose} width={effectiveWidth} />`。进场动画 `translate-x-full` 语义不变。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/TaskDetailDrawer.test.tsx`
Expected: PASS 全文件。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/components/task-board/TaskDetailDrawer.tsx renderer/src/components/task-board/TaskDetailDrawer.test.tsx
git commit -m "feat: 任务详情抽屉支持拖拽调宽（480-1200/视口钳制/双击重置/持久化）"
```

### Task 5: CreateTaskDialog——单任务双栏（表单左 · 描述右）

**Files:**
- Modify: `renderer/src/components/im/CreateTaskDialog.tsx`
- Test: `renderer/src/components/im/CreateTaskDialog.test.tsx`

**Interfaces:**
- Produces: `data-testid="create-task-left-col"` / `data-testid="create-task-desc-col"`；`htmlFor="create-task-desc"` 保留。

- [ ] **Step 1: 写失败测试**（新增 describe「双栏布局（spec §4.1–§4.2 / §4.4）」）

用例：
1. `'Dialog width=840，内容区定高 600 壳类'`——弹窗容器 `style.width` 840；body 类含 `overflow-hidden`（壳）。
2. `'左栏承载表单字段、右栏描述整高'`——标题输入在左列（`within`）；`getByTestId('create-task-desc-col')` 内 textarea `getByLabelText('描述 · 任务书全文，会原样发给执行 agent')` 且类含 `flex-1` `resize-none`；右栏底部提示文案「支持长任务书直接粘贴」命中。
3. `'左栏字段序：标题→委派目标类型→委派目标→分组→优先级→循环规则→计划开始→验收方式'`（本机无 workspaceName 场景，DOM 序断言）。
4. `'remote 场景：执行位置与执行方式进左栏（标题之后）'`——带 `workspaceName="dev-ws"`：RunRoutingField（radio 组「执行位置」）与「执行方式」分段在左列内。
5. `'peer 草稿：左栏 = 标题→执行位置→优先级'`——`routingAvailable` + peer 组夹具（沿用既有 peerDraft 用例的 mock 手法）。
6. `'preset 预填：title 进左栏、description 进右栏'`——preset 夹具断言两个输入值。

- [ ] **Step 2: 既有断言适配**（`CreateTaskDialog.test.tsx`）：
  - 行 1969 附近 D2 `[scrollbar-gutter:stable]` 断言——类从 Dialog body 迁到左栏容器，断言目标改为左栏 testid 节点；
  - 其余 `getByLabelText` / `getByDisplayValue` / 提交类用例不动（label htmlFor 保留，预期零改动跑绿；如有因 DOM 层级变化的个别红，逐处修断言不改产品语义）。

- [ ] **Step 3: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/CreateTaskDialog.test.tsx`
Expected: 新 describe FAIL；D2 断言红。

- [ ] **Step 4: 实现单任务双栏**

要点：`width={520}` → `840`；`bodyClassName="flex flex-col overflow-hidden min-h-0"`（定高 600 用 `h-[600px]` 进 bodyClassName）；form 换 `grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-5 h-full`；左栏 `overflow-y-auto pr-1 [scrollbar-gutter:stable] flex flex-col gap-3` 装既有字段序（执行位置 / 执行方式 / peer 优先级按 §4.4 插位）；右栏装描述 field（label 后缀文案 + textarea `flex-1 min-h-0 resize-none leading-relaxed` + 提示行）；footer / header / Segmented / 字段状态机 / 提交逻辑零改动。批量分支本任务暂保持单列原样（Task 6 改）——栅格仅包单任务分支。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/CreateTaskDialog.test.tsx`
Expected: PASS 全文件（既有批量用例仍绿）。

- [ ] **Step 6: Commit**

```bash
git add renderer/src/components/im/CreateTaskDialog.tsx renderer/src/components/im/CreateTaskDialog.test.tsx
git commit -m "feat: 新建任务弹窗改 840px 双栏（表单左/描述整高右）"
```

### Task 6: CreateTaskDialog——批量模式双栏与 520 回落（R5）

**Files:**
- Modify: `renderer/src/components/im/CreateTaskDialog.tsx`
- Test: `renderer/src/components/im/CreateTaskDialog.test.tsx`

**Interfaces:**
- Consumes: Task 5 的栅格壳。
- Produces: 无新接口（`width` 计算式为 `mode === 'batch' && !routingAvailable ? 520 : 840`，判定单源在 render 顶部）。

- [ ] **Step 1: 写失败测试**（新增 describe「批量模式与 520 回落（spec §4.3 / R5）」）

用例：
1. `'批量 + 有路由：左栏 = 执行位置（+并发提示），右栏 = 批量任务书整高'`——`workspaceName="dev-ws"` 切批量：`getByTestId('create-task-left-col')` 内有「执行位置」radio 组与超限提示位；`create-task-desc-col` 内 `getByLabelText('批量任务书 · 每行一个任务')` 的 textarea 类含 `flex-1`；弹窗宽仍 840。
2. `'批量 + 无路由（会话内入口）：回落 width=520 单列，任务书全宽整高'`（Review Focus #3）——无 `workspaceName` 切批量：弹窗 `style.width` 520；左/右列 testid 均 null；textarea 类含 `flex-1`（整高）。
3. `'切回单任务恢复 840 双栏'`——同一 render 内 Segmented 切批量→单任务，宽度断言 840 且两列回归。
4. `'批量 + 有路由但选本机执行：不回落（左栏有执行位置）'`——remote 夹具 + `routing local`：宽度 840。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/CreateTaskDialog.test.tsx`
Expected: 新 describe FAIL。

- [ ] **Step 3: 实现批量形态**

要点：批量分支套同一双栏栅格——左栏 = 执行位置（含并发提示行）/ peer 优先级 / 执行方式区（条件同现状），右栏 = 批量任务书 label + 整高 textarea；`width` 与栅格按 R5 判定式收缩（回落时 form 变单列 `flex flex-col`，textarea `flex-1`）；`canSubmit` / `submitLabel` / 批量错误位逻辑零改动。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/CreateTaskDialog.test.tsx`
Expected: PASS 全文件。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/components/im/CreateTaskDialog.tsx renderer/src/components/im/CreateTaskDialog.test.tsx
git commit -m "feat: 批量新建双栏化；无路由入口回落 520 单列整高（R5）"
```

### Task 7: EditTaskDialog——双栏同步

**Files:**
- Modify: `renderer/src/components/task-board/EditTaskDialog.tsx`
- Test: `renderer/src/components/task-board/EditTaskDialog.test.tsx`

**Interfaces:**
- Produces: `data-testid="edit-task-left-col"` / `data-testid="edit-task-desc-col"`；`htmlFor="edit-task-desc"` 保留。

- [ ] **Step 1: 写失败测试**（新增 describe「双栏布局（spec §4.5）」）

用例：
1. `'Dialog width=840 + 定高 600 壳，左右两列'`。
2. `'左栏字段序：标题→（执行位置 canRoute 时）→委派目标类型→委派目标→优先级→循环规则→计划开始→验收方式；右栏描述整高（预填 task.description）'`。
3. `'右栏 label 与新建同款（R3 同壳原则）'`——`getByLabelText('描述 · 任务书全文，会原样发给执行 agent')`。
4. `'F4 footer form 关联与错误位不变'`——既有用例（行 618 / 650 describe）跑绿即可。
5. `'K8 快照语义回归'`——既有「快照语义（K8）」describe 跑绿（轮询换 task prop 引用不重置表单）。

既有断言适配：`EditTaskDialog.test.tsx` 行 670 的 D2「滚动条槽」describe——`[scrollbar-gutter:stable]` 类从 Dialog body 迁到左栏容器，断言目标改为 `edit-task-left-col` 节点（与 Task 5 对 CreateTaskDialog 的同款迁移）。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/EditTaskDialog.test.tsx`
Expected: 新 describe FAIL（480 单列）。

- [ ] **Step 3: 实现同壳双栏**（照 Task 5 的栅格壳；编辑左栏无分组字段；执行位置 `canRoute && precheck` 条件插位；状态机 / 重置 effect / RecurrenceField 接线 / `retryDispatch` 逐字不动）

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/EditTaskDialog.test.tsx`
Expected: PASS 全文件（含 K8 / F4 / 滚动条槽 D2 既有 describe）。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/components/task-board/EditTaskDialog.tsx renderer/src/components/task-board/EditTaskDialog.test.tsx
git commit -m "feat: 编辑任务弹窗同步 840px 双栏（描述整高右栏）"
```

### Task 8: 全量门禁 + 真机验收 + 矩阵回填 + 文档收尾

**Files:**
- Modify: `.omo/feature-matrices/2026-12-15-task-board-ui.md`（W5 回填）、`AGENTS.md`（项目概述新增条目）
- Test: 全量

- [ ] **Step 1: 类型检查 + Lint**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: 双绿（electron lint 只扫 src/；测试文件手工过一遍无 `any`）。

- [ ] **Step 2: 全量测试（两 workspace 依次各跑一遍）**

Run: `cd electron && node scripts/test.mjs`；然后 `cd renderer && npx pnpm@9.0.0 vitest run`
Expected: electron 与 renderer 全绿（对齐最近基线：electron 766 文件 / 8734 用例上下、renderer 307 / 4826 上下，本分支只增不破）；任何偶红先判别与本分支相关性再处理。

- [ ] **Step 3: 真机验收（momo-acceptance 技能：隔离实例 + CDP）**

验收清单（对照 spec §7 定值逐项核——属性级 `getComputedStyle` 抽查 + 截图，明暗双主题）：
1. 新建弹窗五形态：本机单（840 双栏、描述整高）/ 批量有路由 / remote / preset 预填 / **会话内入口批量（520 回落）**。
2. 详情抽屉：默认 640 单列分区 → 拖宽跨 900 实时切双栏 → 拖回切回 → 双击重置 640 → 重启 App 宽度记忆。
3. 归档只读任务两布局（操作栏隐藏）；空描述任务两布局「暂无描述」。
4. 既有行为抽查：ESC 让位编辑弹窗、F6 切任务关弹窗、K8 轮询不打扰编辑中表单。
报告落 `.omo/qa-reports/2026-12-15-task-board-ui/report.md`。

- [ ] **Step 4: 矩阵 W5 回填 + 文档收尾**

- `.omo/feature-matrices/2026-12-15-task-board-ui.md` W5 每格回填证据（测试名 / 截图锚）。
- `AGENTS.md` 项目概述加一条（一句话取舍 + spec/plan/矩阵/报告链接）。
- spec 若有实施期修订 → 追加附录 C（照仓库惯例）。

- [ ] **Step 5: Commit + 收尾**

```bash
git add .omo/feature-matrices/2026-12-15-task-board-ui.md AGENTS.md docs/specs/2026-12-15-task-board-ui-design.md
git commit -m "docs: 任务看板 UI 优化矩阵回填与文档收尾"
```

（`.omo/qa-reports/` 与 `.omo/previews/` gitignored 不入库；在 worktree 执行时报告目录随 worktree，收尾拷回主检出。）

---

## 执行台账

按仓库惯例：`.superpowers/sdd/2026-12-15-task-board-ui/progress.md`（gitignored）——每个任务一份任务书、实现者报告与评审包落此目录。

---

## 执行期修订（2026-12-15）

按仓库惯例计划原文不改、以执行台账为准（`.superpowers/sdd/2026-12-15-task-board-ui/progress.md`，gitignored）；例外是执行期已随提交就地改准的两处——Task 1 用例 2 的取整断言（780 → 781，并补非有限输入断言，`15668435`）与 Task 4 的用例 8 / 9、Step 3 的 R-P9 / R-P10 措辞（`7fb57f64`、`0cdc1e4d`）。设计层面的裁定与勘误见设计文档附录 C（C1–C23）；这里按任务列一行摘要并指向台账：

- 预检：Task 1 Step 1（建分支）由控制者代行——worktree 内 `git switch -c feat/task-board-ui`、基 `main@b55df70f`，实现者跳过、不再 `git pull`（台账 R-P1）；Task 5 / Task 7 的栅格壳各自内联、不抽共享组件（R-P4，设计附录 C6）；Task 4 的 `ui.store` mock 扩展形态（R-P5，设计附录 C11）。
- Task 1：取整口径 `Math.round`——用例 2 的 780 是计划笔误（R-P7）；`setTaskDetailWidth` 对非有限输入回落 640（R-P8）。实现者首轮用 `Math.trunc` 迎合笔误断言，按裁定改回并补防御（`612a4d13`）。设计附录 C9。
- Task 2：滚动区补 `min-h-0 overflow-y-auto`（头部与操作栏固定、滚动区内滚）；两个测试文件的 `ui.store` mock 改 `importOriginal` 透传常量；「进入执行会话 →」包块级容器；评审 Important（分区标题序无回归锁）补用例「分区顺序：…」（`84198630`）——新 describe 共 9 条（任务书 7 条 + 滚动区 + 分区顺序）。设计附录 C10 / C11 / C12。
- Task 3：跨阈值时 `TaskChangesView` 被 React 重建，不做 keep-alive；双栏体区补 `text-sm`、左列 `gap-4`；另加用例 6「双栏左列分区顺序」（共 6 条）。设计附录 C13 / C14。
- Task 4：开工前 NEEDS_CONTEXT（照 Sidebar「up 无条件提交」会让轻点覆盖存储偏好）→ R-P9（轻点不落库）/ R-P10（预览同受视口钳制），计划就地修订并重生成任务书（+用例 8 / 9），评审 BASE 改为 `7fb57f64`；判据为所见值比较、提交值只钳 [480,1200]（设计附录 C15–C18）。测试共 18 条：既有 5 条 + 新增 13 条（任务书 8 条新用例〔第 7 条用既有「ESC 让位」〕+ 4 条准许的附加锁〔视口钳制边界 / 预览跨 900 / pointercancel 同路径 / 拖拽中卸载〕+ 1 条手柄布局契约）。另补已知限制：视口宽 < 1125 时双栏不可达（设计附录 C19）。延后：拖拽中按 ESC 的组合未单独锁（既有「ESC 让位」用例跑绿）。
- Task 5：壳用 `flex-initial h-[600px]`（不是控制者提示的 `flex-none`，也不是任务书字面的「`flex flex-col overflow-hidden min-h-0` + `h-[600px]`」）；D2 describe 改名并加「壳不带槽」断言；描述框去 `mt-1`（label→框 8px → 4px，当时记延后、后经裁定采用）；批量分支在本任务与 Task 6 之间的中间态会裁内容——不出分支、Task 6 立即接上（设计附录 C1–C3 / C7）。新增 describe 6 条。
- Task 6：批量 textarea 加 `resize-none`；额外用例「批量 + peer 草稿」准许（共 5 条）；对齐提交 `4480f5dc`（批量右栏 label→框 4px，与单任务右栏一致）；§4.3「整高 600」实为壳 600 / 框 568（对齐前 564）；Tab 序随 DOM（`autoFocus` 在右栏任务书）并入 Task 8 走查（设计附录 C4 / C5 / C8）。
- Task 7：同壳 `flex-initial`；右栏类名取 `flex min-h-0 flex-col gap-1`（与新建两右栏同款）；描述 label→框 4px（同裁定）；本弹窗 `flex-none` 阈值为视口高 750（header 矮 14）；`Dialog.tsx` 第 81–83 行仅注释修正（代码零改动；`Dialog.test.tsx:121–125` 同样过时、延后）（设计附录 C1 / C3 / C7）。新增 describe 3 条。
- Task 8：拆 8a（全量门禁 + 真机验收，无提交）/ 8b（矩阵 W5 回填 + `AGENTS.md` + 设计附录 C + 本节，有提交）。矩阵在 `.omo/`（gitignored）——Step 4 的回填只落本地文件、Step 5 的 `git add .omo/feature-matrices/…` 不可执行，提交只含 `AGENTS.md` 与设计、计划两份文档（台账 R-P2，设计附录 C23）；新 worktree 跑 electron 套件先 `cd electron && npx electron-rebuild -f -o better-sqlite3,keytar` 再 `npx pnpm@9.0.0 build`（R-P3；动手前核对两份检出的原生二进制各自独立、修后核对主检出那份哈希未变）。Step 2 的基线按分支基点 `main@b55df70f` 的实际数字对齐（任务书写的 766 / 8734、307 / 4826 是 2026-12-13 的取数，main 此后已增长；本分支对 `electron/` 零改动）。结果：typecheck + lint 双绿；electron 777 文件 / 8998 用例〔3 文件 / 19 用例为平台条件跳过〕、renderer 310 文件 / 5068 用例全绿〔终审修复波后最终门禁 5069〕；真机验收 34 项 pass 30 / fail 1（spec §6 图标表述，设计附录 C20）/ n-a 3（设计附录 C22），P0–P2 为零。收尾提交信息改为 `docs: 任务看板 UI 优化收尾——AGENTS.md 概述与基线、设计附录 C 实施期修订、计划执行期修订`（Step 5 原文的两条命令不再照抄）。
- 评审各轮的 deferred minor 与「⚠️ 控制者核实」项见台账：设计相关的已收进设计附录 C（C6 / C7 / C8 / C10 / C21），纯代码与测试卫生类（注释漂移、断言冗余、spy 还原位置等）未动。
