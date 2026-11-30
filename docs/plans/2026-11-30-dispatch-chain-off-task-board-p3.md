# 派发链摘出任务看板 P3：看板摘除 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 看板——卡片、计数、归档面、来源筛选、`#` 提及菜单——不再出现派发链；会话界面照常读到派发链。

**Architecture:** 界面只有一个任务 store，看板与会话读同一份数据，所以不能在查询里简单排除。`task.store.load` 改为并行两查后合并进同一个 `tasks` 数组：看板查询恒带非派发来源、派发链查询单列（两个窗口各 500，互不挤占）。看板组件改读派生选择器 `selectBoardTasks`；不经 store 的四处归档查询与「指定会话」的关联任务查询补来源过滤；来源筛选去掉「编排任务」。

**Tech Stack:** React + zustand 4.5（renderer，Vite / vitest）；Electron 主进程（CommonJS——本计划**不改主进程逻辑**，只加一条 IPC 行为级测试并同步两处注释）。

**Spec:** `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md` §5.5、§7 的回归锁 3 与 4、§9 的 P3 一行。前置：P1（生命周期收口）与 P2（协作机制按角色注入）已实施，本计划以 P2 之后的代码为基线。

**前置事实（写计划时只读摸底 + 计划评审核对，基线 = P2 终态 `23f7722c`；点名的 renderer 文件自 `16432376` 起无改动）：**

- store：`renderer/src/stores/task.store.ts` 的 `load(workspaceId, opts?: { origin?: TaskOrigin[] })` 今天只发一次 `ipc.task.list({ workspaceId, orderBy: 'created_at_desc', limit: 500, ...origin })`（约 118–141 行）；`origin` 键只在「给了且 `length < TASK_ORIGINS.length`」时带（按长度判，不看集合）。store 没有任何选择器，派生全在组件里内联。state 类型 `TaskState`（约 37 行）**未导出**——`selectBoardTasks` 的签名需要先把它导出。
- 主进程 `task:list`（`electron/src/main/task/ipc.handlers.ts:521-523`）纯转发 `listTasks(opts)`；`ListOpts.origin?: TaskOrigin[]`，仓储实现是 `origin IN (...)`、空数组 = 不过滤（`storage/tasks/repo.ts:536-540`）。**IPC 契约不需要改。**`electron/tests/task/move-ipc.test.ts:163` 已有 `task:list` 的透传锁（真库 + 只 mock electron 边界）。
- 读 store `tasks` 的看板侧组件：`TaskBoardView.tsx:105`（并发计数 `:249-250` 已排除 dispatch；`visibleTasks` `:275-278` 读的是 `tasks` 变量、本身不看 origin）、`GroupManageList.tsx:201`（组计数 `:226-232`、「全部」行 `tasks.length` `:344`）、`useGroupActions.tsx:54`（进行中计数 `:68-72`、删除确认计数 `:180`）。
- 不经 store 的任务列表查询（都不带 origin）：`TaskBoardView.tsx:207`（归档分组视图的行）、`ArchivePanel.tsx:77`、`:266`（归档面板）、`TaskSidebarPanel.tsx:29-30`（归档计数；无 `orderBy`）、`layout/MiddlePanel.tsx:106`（「指定会话」的关联任务：`ipc.task.list({ executionSessionId, archived: 'all' })`，无 `orderBy` → 默认 `created_at ASC`，取 `rows[0]`）。
- 会话侧消费方（必须继续读到派发链）：`im/RunPanel.tsx:180`、`im/AgentReplyGroup.tsx:254`、`im/MessageList.tsx:85`、`layout/RightDock.tsx:45`、`im/RoomList.tsx:496-505`（会话「执行中」）、`im/AgentStreamBubble.tsx:360-368`、`im/MentionInput.tsx:277`（整 store 订阅）、`stores/lane.store.ts:43-46` 全表订阅后按 `origin === 'dispatch'` / 会话 / id 取用；`im/ReceiptRow.tsx:72`、`im/SubAgentEntry.tsx:77`、`im/HumanRequestPanel.tsx:221-223` 按 id 查。它们的测试大多直接 mock store 模块，不经 `load`。
- **`setSelectedTaskId` 的写入口共 7 处**：`MiddlePanel.tsx:64`（「前往看板裁决 →」，任务 id 来自 `:106` 查询的 `rows[0]`——**今天能把派发 id 送进去**：派发链的执行会话就是队长会话，而该查询不看来源）、`TaskBoardView.tsx:328`（归档组视图 `onSelect`，行来自不过滤的 `:207`——归档域豁免写守卫，归档的派发行真实存在）、`TaskBoardView.tsx:201 / :352 / :359 / :370`（清空、画板卡、关闭、新建）、`TaskDetailPanel.tsx:568`（母任务跳转——派发行无母任务）。本计划把前两处关掉：`:106` 的查询补来源过滤（Task 3）、`:207` 补来源过滤（Task 2）。此后派发行到不了详情面板；主进程写守卫 `assertNotDispatchRow`（`ipc.handlers.ts:82-87`，11 处调用）保留作纵深防御。
- `TaskDetailPanel.tsx` 的 `dispatchReadOnly` 使用点共**四处**：`:338`、`:339`、`:340`、`:778`。
- 来源筛选：`renderer/src/lib/board.ts:21` `TASK_ORIGINS` 的类型是 `readonly TaskOrigin[]`，值 `['user', 'dispatch', 'peer_draft']`；词表 `TASK_ORIGIN_LABELS` / `TASK_ORIGIN_DESCS`（`:24-35`）是 `Record<TaskOrigin, string>`，消费方只有 `TaskOriginFilter.tsx:26`、`:116`、`:117`（都经 `TASK_ORIGINS` 迭代取键）；持久化键 `'kanban-origin-filter'`（`TaskBoardView.tsx:49`、读 `:85-98`、写 `:143-150`），读时按 `TASK_ORIGINS.includes(v as TaskOrigin)` 过滤、空值回落全部。`TaskOriginFilter.toggle` 是**追加**（`TaskOriginFilter.tsx:48`），调用方传给 `load` 的数组顺序不固定（如 `['peer_draft', 'user']`）。
- `#` 提及菜单 `im/MentionInput.tsx:490-501` 按 `MENU_STATUSES`（`:125`：draft / pending / assigned）过滤、不看 origin——并发闸门排队的派发行是 `assigned` 态，会进菜单；选成 pill 后 `detectConflict` 会把它当冲突候选。`MentionInput.test.tsx` 存在，且整份 mock 了 store 模块（新导出的选择器在那里是 `undefined`——菜单过滤不能用 `selectBoardTasks`）。
- 设计附录 A 的 D14 已把「终态文案『已返回』」提前到 P1——本计划不再动它。附录 D 的 Ruling P3（泳道相位的 `submitted` 分支）是「不得当死代码删」：它们仍服务用户任务的验收单，P3 无代码动作，在文档里结案。

## Global Constraints

- **会话消费方零改动**：上列会话侧组件与 `lane.store.ts` 的源码不改（`MentionInput` 只改 `#` 菜单的过滤一行）；合并后的 `tasks` 必须仍含派发链。
- **IPC 契约不改**；主进程**逻辑**零改动（只加测试、同步 `repo.ts` 与 `types.d.ts` 里「渲染层三处消费」的注释）。`TaskOrigin` 类型不变（仍含 `'dispatch'`）。
- **写守卫 `assertNotDispatchRow` 保留。** 看板「待验收」列保留（用户任务的两段式验收）。
- UI 设计系统：只用语义 token、lucide-react 图标；本计划只删界面元素（「编排」徽标、「编排任务」选项）并加一行说明文字，不新增组件。界面改动分级：跨 4 个组件、以已批准的设计（用户裁定 U2）替代前置预览；**事后截图验收是合并时的显式交接项**（Task 4 写明）。
- TypeScript strict：禁 `any`、`@ts-ignore`、`as any`。注释、commit 说明用中文；标识符英文；Conventional Commits。
- 测试：renderer `cd "$WT/renderer" && npx pnpm@9.0.0 vitest run <文件…>`；electron `"$HG" "$WT/electron" node scripts/test.mjs <文件…>`（`HG=/private/var/folders/g0/0vb8n78d4v18wstl_tk1gsw40000gn/T/opencode/homeguard/hg.sh`，`WT=/Users/stbearangel/.local/share/opencode/worktree/453468/dispatch-provider-concurrency`）。类型检查 `cd "$WT" && npx pnpm@9.0.0 typecheck`，**每个任务收尾都跑**。不得读写 `~/.momo-studio`。renderer 单测贴源 colocated；electron 单测在 `electron/tests/` 镜像目录。
- 测试保真度：只 mock 进程 / 网络边界（IPC），业务逻辑用真实实现；每条用例先断言前置状态；`task.list` 的测试 mock 必须按来源分流（见 Task 1）。
- 版本号不动。

## Review Focus

1. **用户只看「平行草稿」**：看板查询带 `origin: ['peer_draft']`，派发链查询照旧——会话里的链卡不能跟着消失（今天带来源筛选时会话消费方会丢掉全部派发行，本计划顺手修好）。→ Task 1
2. **旧持久化偏好只含 `['dispatch']`**：读时剔除后为空 → 回落「全部」，既不是空列表也不报错。→ Task 3
3. **派发链先于看板加载到达**（泳道推送经 `lane.store` 补行，store 里只有派发行）：看板渲染空列、不报错、计数为 0。→ Task 2
4. **已归档的派发链**：归档计数、归档面板、归档分组视图都不再计入；归档分组视图里也点不开它。→ Task 2
5. **`#` 提及菜单**：`assigned` 态的派发行不出现。→ Task 3

---

### Task 1: 任务 store 两查合并、看板派生选择器、IPC 行为级锁

**Files:**
- Modify: `renderer/src/lib/board.ts`（新增 `boardOrigins()`）
- Modify: `renderer/src/stores/task.store.ts`（导出 `TaskState`；`load` 约 118–141 行；新增 `selectBoardTasks`；删约 20 行不再使用的 `TASK_ORIGINS` import）
- Modify: `renderer/src/stores/task.store.test.ts`（load 契约用例 103–170 与工作区切换用例 185–197）
- Modify: `renderer/src/components/task-board/TaskBoardView.test.tsx`（`task.list` 的 mock 分流——含约 147–387 行共 14 处 `mockResolvedValue(<非空夹具>)`；`:554-567`「默认不带 origin」与 `:602-607`「非法存储不带 origin」两条改断言）
- Modify: `renderer/src/components/task-board/ArchivePanel.test.tsx`（`:206-240` 恢复整组后 store 行数）
- Modify: `electron/tests/task/move-ipc.test.ts`（`task:list` 一节加来源过滤的行为级用例）

**Interfaces:**
- Produces:
  - `renderer/src/lib/board.ts`：`export function boardOrigins(): TaskOrigin[]`——`TASK_ORIGINS` 去掉 `'dispatch'`（Task 3 把 `'dispatch'` 从 `TASK_ORIGINS` 删掉后它返回全集；实现不必改）。
  - `renderer/src/stores/task.store.ts`：`export type TaskState`（把现有 state 类型导出）；`export function selectBoardTasks(state: TaskState): TaskRow[]`——`state.tasks` 里 `origin !== 'dispatch'` 的行；按 `state.tasks` 的**引用**做模块级缓存（`lastTasks` / `lastResult` 两个模块级变量：同一引用返回同一个结果数组——zustand 4.5 的 `create` 不传 equalityFn，不缓存则每次 store 变更所有看板组件都重渲）。
  - `load` 的签名不变。行为（逐字）：

    ```
    boardOrigin（去重后）与 boardOrigins() 集合相等（含「为空」的情况）→ 取 boardOrigins()
    否则 → 保留调用方给的顺序（真子集，如 ['peer_draft', 'user']）
    入参里的 'dispatch' 一律先剔除再判
    看板查询   = { workspaceId, orderBy: 'created_at_desc', limit: 500, origin: boardOrigin }   ← origin 键恒带：不带键 = 不过滤 = 把派发链查回来
    派发链查询 = { workspaceId, orderBy: 'created_at_desc', limit: 500, origin: ['dispatch'] }
    两查 Promise.all；tasks = 两结果合并，按 createdAt 降序、同刻按 id 降序（字典序）
    任一失败 → set({ loading: false, error })，tasks 不动（与今天一致）；在途乐观移动 / 拖拽 / 工作区切换的既有分支不变
    ```

- [ ] **Step 1: 写失败测试**

```ts
// renderer/src/stores/task.store.test.ts（load 的 mock 从单一返回值改为按 opts.origin 分流：
//   含 'dispatch' → 派发夹具；否则 → 看板夹具）
it('默认加载：看板查询恒带 origin: [user, peer_draft]，派发链查询 origin: [dispatch]', async () => {
  await useTaskStore.getState().load('ws-1');
  expect(mockApi.task.list).toHaveBeenCalledTimes(2);
  expect(mockApi.task.list).toHaveBeenCalledWith({ workspaceId: 'ws-1', orderBy: 'created_at_desc', limit: 500, origin: ['user', 'peer_draft'] });
  expect(mockApi.task.list).toHaveBeenCalledWith({ workspaceId: 'ws-1', orderBy: 'created_at_desc', limit: 500, origin: ['dispatch'] });
});
it('合并后 tasks 仍含派发链（回归锁 4），按 createdAt 降序、同刻按 id 降序', async () => {
  // 看板返回 [t-b1(300), t-b2(100)]，派发返回 [t-d1(200), t-d2(300)]
  // → tasks 的 id 序 = [t-d2, t-b1, t-d1, t-b2]（t-d2 与 t-b1 同刻，'t-d2' > 't-b1'）
  expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(['t-d2', 't-b1', 't-d1', 't-b2']);
});
it('只看平行草稿：看板查询 origin: [peer_draft]，派发链查询不变，合并后仍含派发链', async () => { /* load('ws-1', { origin: ['peer_draft'] }) */ });
it('传入全集的另一种顺序（TaskOriginFilter.toggle 是追加）→ 归一为 boardOrigins() 的顺序', async () => { /* load('ws-1', { origin: ['peer_draft', 'user'] }) → 看板查询 origin: ['user', 'peer_draft'] */ });
it('看板查询的 origin 在任何入参下都不含 dispatch', async () => {
  for (const origin of [undefined, [], ['user'], ['peer_draft'], ['dispatch'], ['user', 'dispatch'], ['dispatch', 'peer_draft', 'user']]) {
    mockApi.task.list.mockClear();
    await useTaskStore.getState().load('ws-1', origin === undefined ? undefined : { origin });
    const board = mockApi.task.list.mock.calls.map((c) => c[0]).find((o) => !o.origin.includes('dispatch'));
    expect(board?.origin, JSON.stringify(origin)).not.toContain('dispatch');
    expect(board?.origin.length, JSON.stringify(origin)).toBeGreaterThan(0);
  }
});
it('任一查询失败：error 置位、tasks 不变', async () => { /* 派发链查询 reject */ });
it('selectBoardTasks：任意数据下不含 origin = dispatch', () => { /* [user, dispatch, peer_draft, dispatch] → [user, peer_draft]；[] → [] */ });
it('selectBoardTasks：tasks 引用不变 → 同一结果引用；引用变了 → 新引用', () => { /* 同一 state 对象调两次 toBe；换 tasks 后 not.toBe */ });
```

`TaskBoardView.test.tsx` 的 `task.list` mock 统一改为分流（文件内 14 处 `mockResolvedValue(<夹具>)` 与 `:440-443` 的 `mockImplementation`）：

```ts
/** 两查分流：派发链查询回派发夹具（默认空），其余回看板夹具 */
function listByOrigin(board: TaskRow[], dispatch: TaskRow[] = []) {
  return vi.fn(async (opts?: { origin?: string[] }) => (opts?.origin?.includes('dispatch') ? dispatch : board));
}
```
并改两条断言（它们锁的正是本任务要改掉的行为）：`:554-567`「默认不带 origin」→「默认带 `origin: ['user', 'peer_draft']`」；`:602-607`「非法存储值回退后不带 origin」→「…回退后带非派发全集」。`ArchivePanel.test.tsx:206-240` 同法分流（两查都返回同一夹具会让 store 出现重复行）。

```ts
// electron/tests/task/move-ipc.test.ts（task:list 一节；真库 + 只 mock electron 边界，与该文件既有 mock 一致）
it('task:list 按 origin 数组过滤（真库种 user / dispatch / peer_draft 各一行）', async () => {
  // opts = { workspaceId, origin: ['user', 'peer_draft'] } → 返回 id 集合 = {user 行, peer_draft 行}，不含 dispatch 行
  // opts = { workspaceId, origin: ['dispatch'] } → 只含 dispatch 行；opts 不带 origin → 三行全回
});
```

- [ ] **Step 2: 跑测试确认失败** — `cd "$WT/renderer" && npx pnpm@9.0.0 vitest run src/stores/task.store.test.ts`（FAIL：只调一次 `task.list`、看板查询不带 origin）；electron 用例在实现前不存在（无「先红」可言，写完即跑）。
- [ ] **Step 3: 实现 `boardOrigins()`、导出 `TaskState`、`selectBoardTasks`、`load` 的两查合并；测试 mock 分流**
- [ ] **Step 4: 跑测试确认通过** — `cd "$WT/renderer" && npx pnpm@9.0.0 vitest run src/stores/ src/components/task-board/`；逐条核对因两查而红的既有用例都已按分流修好（不是改断言迁就）。
- [ ] **Step 5: 类型检查并提交** — `cd "$WT" && npx pnpm@9.0.0 typecheck`；`git commit -m "feat: 任务 store 两查合并——看板查询恒带非派发来源、派发链查询单列；看板派生选择器；task:list 来源过滤行为锁"`

---

### Task 2: 看板组件改读选择器；四处归档查询补来源过滤

**Files:**
- Modify: `renderer/src/components/task-board/TaskBoardView.tsx:105`、`:207`、`:249-250`
- Modify: `renderer/src/components/task-board/GroupManageList.tsx:201`
- Modify: `renderer/src/components/task-board/useGroupActions.tsx:54`
- Modify: `renderer/src/components/task-board/ArchivePanel.tsx:77`、`:266`
- Modify: `renderer/src/components/task-board/TaskSidebarPanel.tsx:29-30`
- Test: `TaskBoardView.test.tsx`（含 `:456-461` 归档视图精确参数）、`GroupManageList.test.tsx`、`ArchivePanel.test.tsx`（含 `:138` 精确参数）、`TaskSidebarPanel.test.tsx`（含 `:139` 精确参数）；`useGroupActions` 的用例落在它现有消费方的测试文件里（`GroupManageList.test.tsx` / `GroupMenu.test.tsx` / `ArchivedGroupSection.test.tsx`）

**Interfaces:**
- Consumes: Task 1 的 `selectBoardTasks`、`boardOrigins()`。
- 改法：三个看板组件的 `useTaskStore((s) => s.tasks)` 改为 `useTaskStore(selectBoardTasks)`；并发计数（`TaskBoardView.tsx:249-250`）去掉 `&& t.origin !== 'dispatch'`（看板任务里已没有派发行）；四处归档查询加 `origin: boardOrigins()`。

- [ ] **Step 1: 写失败测试**

```ts
// TaskBoardView.test.tsx
it('store 里有派发行：不渲染为卡片，并发计数只算用户行', () => {
  // store.tasks = [用户 in_progress, 派发 in_progress] → 只有一张卡；并发「进行中」= 1
}); // 取代「dispatch 不占并发、卡片仍可见、两枚『编排』chip」（:366-382）
it('store 里只有派发行：看板渲染空列、不报错', () => { /* 不抛、无卡片、并发 0 */ });
it('归档分组视图的查询带来源过滤（不含 dispatch）', () => {
  // task.list 被以 { workspaceId, archived: 'only', orderBy: 'created_at_desc', limit: 500, origin: ['user', 'peer_draft'] } 调用
});
// GroupManageList.test.tsx（派发行不落任何组——用未分组夹具，贴近生产形态）
it('「全部」计数与组计数不含派发行', () => { /* [用户(未分组), 派发(未分组)] → 全部 = 1 */ });
it('归档确认的进行中计数与删除确认计数不含派发行', () => { /* useGroupActions 路径 */ });
// ArchivePanel.test.tsx
it('打开与恢复整组后的重拉都带来源过滤', () => { /* 两次 task.list 调用都含 origin: ['user','peer_draft'] */ });
// TaskSidebarPanel.test.tsx
it('归档计数查询带来源过滤', () => { /* 精确参数 { workspaceId, archived: 'only', limit: 500, origin: ['user','peer_draft'] }；显示「归档 N」= 返回行数 */ });
```

- [ ] **Step 2: 跑测试确认失败** — `cd "$WT/renderer" && npx pnpm@9.0.0 vitest run src/components/task-board/` — Expected: FAIL。
- [ ] **Step 3: 实现五处改动**
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2，PASS。
- [ ] **Step 5: 类型检查并提交** — `cd "$WT" && npx pnpm@9.0.0 typecheck`；`git commit -m "feat: 看板组件只读非派发任务；归档计数 / 归档面板 / 归档分组视图补来源过滤"`

---

### Task 3: 来源筛选去 dispatch、旧偏好剔除、`#` 菜单与「指定会话」过滤、卡片与详情删派发分支

**Files:**
- Modify: `renderer/src/lib/board.ts:21-35`（`TASK_ORIGINS` 改 `as const`、去掉 `'dispatch'`；词表去掉 `dispatch` 条目、键类型改 `(typeof TASK_ORIGINS)[number]`）
- Modify: `renderer/src/components/task-board/TaskBoardView.tsx:92`（`TASK_ORIGINS.includes(v as TaskOrigin)` 的 cast 改为 `(typeof TASK_ORIGINS)[number]`——逻辑不改）
- Modify: `renderer/src/components/im/MentionInput.tsx:490-501`（`#` 菜单加 `t.origin !== 'dispatch'`——**不要**改用 `selectBoardTasks`，该文件的测试整份 mock 了 store 模块）
- Modify: `renderer/src/components/layout/MiddlePanel.tsx:106`（查询加 `origin: ['user', 'peer_draft']`）
- Modify: `renderer/src/components/task-board/BoardCard.tsx:118-125`、`:146-152`、`:273-294`
- Modify: `renderer/src/components/task-board/TaskDetailPanel.tsx:337-340`、`:778`
- Modify（只改注释）: `renderer/src/ipc/types.d.ts`（`TaskRow.origin` 的「渲染层三处消费」）、`electron/src/main/storage/tasks/repo.ts:102-105`（同义注释）、`MentionInput.tsx:15`、`TaskOriginFilter.tsx:6`、`TaskBoardView.tsx:245-246`、`task.store.ts` 头注
- Test: `renderer/src/components/task-board/TaskOriginFilter.test.tsx`（`:27`、`:46-50`、`:62-72`）、`TaskBoardView.test.tsx`（`:610-631`、`:633-654`、`:658-681` 三条防抖 / 竞态用例改写为点「平行草稿」；新增旧偏好两条）、`renderer/src/components/im/MentionInput.test.tsx`、`renderer/src/components/layout/MiddlePanel.test.tsx`、`BoardCard.test.tsx:468-561`（只删派发专属的 `:468-500`、`:520-527`、`:531-543`、`:545-554`；**保留** `:502-505`、`:507-516`、`:556-560` 三条用户行对照）、`TaskDetailPanel.test.tsx:178-194`

**Interfaces:**
- Produces: `TASK_ORIGINS = ['user', 'peer_draft'] as const`（展示序不变）；`TASK_ORIGIN_LABELS` / `TASK_ORIGIN_DESCS` 去掉 `dispatch` 条目，类型改为 `Record<(typeof TASK_ORIGINS)[number], string>`。`TaskOrigin` 类型不变。
- 改法：`MentionInput` 的任务过滤加 `t.origin !== 'dispatch'`；`BoardCard` 删三处派发分支（非终态卡片右键一律弹菜单；删「编排」徽标；顶置菜单项不再按 origin 判断）；`TaskDetailPanel` 删 `dispatchReadOnly` 及其四处使用；两处「渲染层三处消费」注释改为现状。`readStoredOriginFilter` 的逻辑不改——它已按 `TASK_ORIGINS.includes` 过滤、空值回落全部；用例把这个行为钉住。

- [ ] **Step 1: 写失败测试**

```ts
// TaskOriginFilter.test.tsx
it('选项只有「用户任务」「平行草稿」', () => { /* 无「编排任务」 */ });
it('取消「平行草稿」→ 上抛 [user]', () => { /* 取代「取消编排任务」 */ });
// TaskBoardView.test.tsx（来源筛选一节）
it('持久化值为 ["dispatch"] → 回落全部：看板查询 origin: [user, peer_draft]', () => { /* localStorage 预置；mount；断言 task.list 的看板查询参数 */ });
it('持久化值为 ["user","dispatch"] → ["user"]', () => { /* 看板查询 origin: ['user'] */ });
it('切换筛选后写入的持久化值不含 dispatch', () => { /* 读 localStorage */ });
// TaskBoardView.test.tsx 既有三条防抖 / 切 ws 竞态用例（:610-631、:633-654、:658-681）：
//   它们今天点「编排任务」——改写为点「平行草稿」。注意「至少保留一项」守卫：起始勾选两项，点一次 = 取消 → [user]
// MentionInput.test.tsx
it('# 菜单不含 assigned 态的派发行', () => { /* store.tasks = [用户 assigned, 派发 assigned] → 菜单只有用户那条 */ });
// MiddlePanel.test.tsx
it('指定会话里早于看板任务的派发链不会被当作关联任务（不把派发 id 交给 setSelectedTaskId）', () => { /* task.list mock 按来源分流；断言查询带 origin 且点「前往看板裁决 →」setSelectedTaskId 收到的是用户任务 id */ });
// BoardCard.test.tsx
it('非终态的用户任务卡片右键弹出任务菜单', () => { /* 断言「任务菜单」出现 */ });
// TaskBoardView.test.tsx
it('看板上不渲染「编排」徽标', () => { /* queryByText('编排') 为 null */ });
```

删除的既有用例（在报告里逐条列出）：`BoardCard.test.tsx:468-500`（编排徽标）、`:520-527`（在途派发行不弹菜单）、`:531-543`（终态派发行只归档）、`:545-554`（派发行归档生效）；`TaskDetailPanel.test.tsx:178-194`（D4 只读）；`TaskOriginFilter.test.tsx:62-72`（取消编排任务）；`TaskBoardView.test.tsx:569-585`（取消编排任务）。

- [ ] **Step 2: 跑测试确认失败** — `cd "$WT/renderer" && npx pnpm@9.0.0 vitest run src/components/task-board/ src/components/im/ src/components/layout/` — Expected: FAIL。
- [ ] **Step 3: 实现七处改动 + 注释同步**
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2；再跑 renderer 全量 `cd "$WT/renderer" && npx pnpm@9.0.0 vitest run`（命令后不加参数）。
- [ ] **Step 5: 类型检查并提交** — `cd "$WT" && npx pnpm@9.0.0 typecheck`；`git commit -m "feat: 来源筛选去掉「编排任务」、旧偏好读时剔除；# 菜单与指定会话的关联任务不列派发链；看板卡片与详情删除派发分支"`

---

### Task 4: 全量回归、文档与基线

**Files:**
- Modify: `AGENTS.md`（「派发链不是看板任务」条：P3 已落地；研发红线措辞；测试基线）、`CHANGELOG.md`（P3 条目）、`docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md`（状态行；新增「附录 F：P3 实施期修订」；§10 补 P3 后仍成立的限制）、`.omo/feature-matrices/2026-11-29-dispatch-chain-off-task-board.md`（W1 反查节补行：`#` 菜单、`MiddlePanel` 关联任务、`RoomList` 执行中、`refreshTasks`、`view-server`、agent 工具 `list_tasks`；W2 第 12 / 28 / 29 行〔`submitted` 泳道相位〕回填「保留——仍服务用户任务的验收单」结掉 Ruling P3；W5 回填——**该目录在 `.gitignore`，回填只落本地、不 `git add -f`**，与 P1 / P2 相同）
- Test: 无新增；两套全量。

- [ ] **Step 1: 全量回归** — `cd "$WT" && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`（lint 基线：electron 0；renderer 2 errors / 9 warnings 为 main 既有）；electron 全量 `"$HG" "$WT/electron" node scripts/test.mjs`；renderer 全量 `cd "$WT/renderer" && npx pnpm@9.0.0 vitest run`。Expected: 两套全绿；汇总行的文件数 / 用例数记进 `AGENTS.md` 基线格（写清「派发链摘出任务看板 P3 分支收尾时」）；日志里零处 `/Users/<你>/.momo-studio`；无孤儿 worker。
- [ ] **Step 2: 写文档**。附录 F 要记的实施期裁定：`#` 菜单过滤（设计 §5.5 未列；`assigned` 态的排队链进「选择要引用的任务」是误导入口；链的正式入口是会话里的链 chip，手输 id 仍可）；「指定会话」关联任务查询补来源过滤（设计 §5.5 未列；是「删只读分支」前提的补丁）；Ruling P3 结案。§10 要写的 P3 已知限制：① hub 远程视图 `electron/src/main/hub/view-server.ts:444-451` 的任务列表不带来源过滤——远端看本机任务时仍含派发链（跨节点面，未改）；② 会话列表的「执行中」信号按会话里有无在跑任务计、不看来源（保留：会话确实在执行）；③ `TaskBoardView.tsx` 的 `refreshTasks` 不带来源筛选——外派终态推送会绕开用户的来源筛选重拉全部**非派发**任务（既有行为）；④ agent 工具 `list_tasks` 仍把派发链当任务列出（agent 面，设计 §5.3 保留只读查询；是否收窄待裁定）；⑤ 用户手输 `#T-xxx` 引用一条链不受 `#` 菜单过滤限制。
- [ ] **Step 3: 提交** — `git commit -m "docs: P3 看板摘除——设计附录 F、研发账本与测试基线"`
- [ ] **Step 4: 交接项（写进最终汇报）** — **界面改动的事后截图验收留到合并时**：合并后在真实 App 里确认看板上没有派发链卡片、来源筛选只有两项、编辑器勾选列表底部说明行在位。本计划跨 4 个组件、以已批准的设计替代了前置预览，这一步不能省。

---

## 留给实施者的决定

- `selectBoardTasks` 的缓存写法（建议模块级两个变量；`useShallow` 只能用于 hook 路径，服务不了 `getState()`）。
- `task.list` 的测试 mock 分流是各文件各写，还是抽一个仅供测试的辅助函数（放 `renderer/src/components/task-board/` 或 `src/stores/` 下，文件名不含 `.test`）。
- `useGroupActions` 的两条用例落在哪个现有测试文件。
