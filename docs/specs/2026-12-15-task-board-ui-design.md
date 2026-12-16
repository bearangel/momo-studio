# 任务看板 UI 优化设计（新建/编辑任务弹窗双栏 + 任务详情抽屉拖宽切双栏）

- 日期：2026-12-15
- 状态：已获负责人批准方向（预览 `.omo/previews/2026-12-15-task-board-ui.html`，2026-12-15 两轮确认）；**2026-12-15 已实施**（Task 1–7，分支 `feat/task-board-ui`，最终代码 `96b92869`）——最终落地形态以正文加注与附录 C 为准
- 消费面矩阵：`.omo/feature-matrices/2026-12-15-task-board-ui.md`（`.omo` 整体 gitignored——矩阵与验收报告只落本地、不随分支进库，见附录 C23）
- 性质：纯 renderer 布局重构 + 新交互（抽屉拖宽）；提交载荷 / IPC / 主进程 / 数据库**零改动**

## 1. 背景与目标

负责人对任务看板两个面的体验反馈（2026-12-15 原话要点）：

1. **新建任务表单**：一列表单字段过多，经常超出一屏需要滚动；任务描述框非常小（80px），要经常拉大才能查看——体验差。建议双列：表单左、描述右。
2. **任务详情**：打开是很窄的边框（380px 抽屉），任务描述大时完全没办法正常查看；布局杂乱无章。

目标：新建 / 编辑任务弹窗换「表单左 · 描述右」双栏（方案 A，已确认）；任务详情抽屉默认 640px 分区重排，支持**拖拽变宽**，拖过 900px 阈值自动切「左功能区 · 右描述」双栏（TD-A + 拖拽，已确认含定值表）。

非目标（不做）：

- 不改任何提交载荷形状、IPC 通道、store 数据语义（`task:create` / `task:update` / `task.store` 零变化）
- 不动 `AssignTargetDialog`（指派并放入队列弹窗——同域但本次未提；记为后续可选跟进）
- 描述展示不做 Markdown 渲染（维持 `whitespace-pre-wrap` 纯文本）
- 拖宽不做键盘操作（与侧栏拖宽同款限制，见 §10）

## 2. 现状核实（读码结论）

| 面 | 现状 | 位置 |
|---|---|---|
| 新建任务弹窗 | `Dialog width={520}` 单列 `flex flex-col gap-3`；本机场景 11 个纵向字段（标题 / 描述 80px / 执行位置 / 执行方式 / 委派目标类型 / 委派目标 / 分组 / 优先级 / 循环规则六段式 / 计划开始 / 验收方式 2 卡），满载总高 ≈1000px+；批量模式 textarea 104px + 执行位置 + 优先级 + 执行方式 | `renderer/src/components/im/CreateTaskDialog.tsx` |
| 编辑任务弹窗 | `Dialog width={480}` 同构单列，无分组字段；footer form 关联（F4）、预填快照语义（K8）、RecurrenceField 挂载即回调契约 | `renderer/src/components/task-board/EditTaskDialog.tsx` |
| 详情抽屉壳 | portal 到 body，`fixed right top-10 w-[380px]`，遮罩点击关 / ESC capture 关 / ESC 让位嵌套弹窗 | `renderer/src/components/task-board/TaskDetailDrawer.tsx` |
| 详情面板 | 单列 `p-4 space-y-3`：标题行 → 路由行 → 裸文本描述 → 徽标行 → 警示块 → 2 列 meta 网格（最多 14 项）→ run 时间线 → 未决请求 → 验收操作 → TaskChangesView → 进入执行会话；底部操作栏 N 个按钮全 `flex-1` 平铺；readOnly（归档）隐藏操作栏；5s 轮询 + runChanged / human 订阅 | `renderer/src/components/task-board/TaskDetailPanel.tsx` |
| 宽度持久化先例 | `sidebarWidths`（拖宽：提交钳制 [MIN,MAX] + localStorage `ui.sidebar.v1`）；`launcherHeight`（渲染期视口钳制不覆写存储值）；`Sidebar.tsx` 拖拽交互（pointer capture + 本地预览 + up 一次提交 + 双击重置） | `renderer/src/stores/ui.store.ts`、`renderer/src/components/layout/Sidebar.tsx` |

消费面（锚① grep 枚举，矩阵 W1 共 12 点）：新建入口 ×2（TaskBoardView 带 workspaceName/defaultGroupId；InlineTaskSuggestion 带 preset、无 workspaceName）、编辑入口 ×2（TaskDetailPanel / BoardCard 内嵌）、详情抽屉入口 ×2（看板卡片 / 归档区，汇同一 `selectedTaskId` 通道）。

## 3. 方案与取舍

**新建任务**（候选见预览）：

- **A｜表单左 · 描述右（选定）**：840px、内容区定高 600px 双栏。左栏全部表单字段（栏内滚动），右栏描述撑满整高——治本：描述编辑区从 80px 变 ≈560px 整高，表单一屏装下。与智能体配置弹窗（1000px 双栏，`AgentFormDialog`）同语言。代价：弹窗宽 840px（应用内已有 1000px 先例，可接受）。
- B｜宽弹窗 + 字段两列（落选）：循环规则六段式必须全宽、总长仍超一屏、描述仍压底部——治标。

**任务详情**：

- **TD-A + 拖宽切双栏（选定）**：抽屉形态不变（看板上下文保留、实现改动集中）；默认 640px 单列分区重排；拖宽连续、≥900px 自动切双栏（左功能区 / 右描述）。描述阅读宽度从 380px 一行十几个字 → 640px 约 40 字 / 双栏右列约 440px 且整高滚动。
- TD-B｜居中双栏弹窗（落选）：阅读最宽但看板被完全遮挡，抽屉→弹窗行为面（ESC 链 / 遮罩 / 嵌套编辑弹窗 / 测试面）变化大，收益不成比例。
- TD-C｜最小改（落选）：560px 治标，分区层级问题不解。

负责人 2026-12-15 确认记录：新建走 A「没有问题」；详情走 A 且「提供拖拉宽度功能，拖拉到一定宽度后变成双列，左边功能区、右边任务描述」；第二稿（含定值表：阈值 900 / 范围 480–1200 / 视口 80% 钳制 / 持久化 ui.store / 拖动实时切换）回复「没有问题」。

## 4. 新建 / 编辑任务弹窗（方案 A 定值）

### 4.1 壳与栅格（新建 / 编辑共用）

| 定值 | 值 | 依据 |
|---|---|---|
| Dialog `width` | **840**（新建与编辑同值） | 预览定值；智能体配置 1000px 先例同量级 |
| 内容区高度 | **定高 600px**（`bodyClassName="flex flex-col overflow-hidden min-h-0"`；**2026-12-15 实施期修订，见附录 C1**：壳落地为 `flex-initial h-[600px] overflow-hidden min-h-0 flex flex-col`——放得下时定高 600、矮窗口收缩保 footer 可见） | 弹窗总高 ≈710px，1080p / 笔记本一屏（**2026-12-15 实测 731.5**〔新建〕/ 717.5–718〔编辑〕；定高 600 只在视口内容区高 ≥ 763.5px（即 ≥ 764）〔编辑 ≥ 750〕时成立，见附录 C2） |
| 栅格 | `grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-5`（两栏等分） | 预览定值 |
| 左栏 | `overflow-y-auto pr-1 [scrollbar-gutter:stable]`，字段流 `flex flex-col gap-3`（落地类名 `flex min-h-0 flex-col gap-3 overflow-y-auto pr-1 [scrollbar-gutter:stable]`，见附录 C2） | 循环规则满载时栏内滚动（预览实测） |
| 右栏 | `flex flex-col min-h-0`：label + textarea `flex-1 min-h-0 resize-none leading-relaxed` + 底部提示行（落地 `flex min-h-0 flex-col gap-1`——`gap-1` 即 label→框 4px，见附录 C2 / C3） | 预览定值 |
| header / footer | 不变：header = 标题 + 单/批量 Segmented + 关闭钮（仅新建有 Segmented）；footer = 错误位 + 取消 / 提交（`form` 属性关联，F4 契约不变） | 现状零变化 |

### 4.2 单任务模式字段分布（本机场景）

- **左栏（自上而下）**：标题* → 委派目标类型 → 委派目标（条件渲染，类型联动）→ 分组（仅新建；编辑弹窗本就无分组字段）→ 优先级 → 循环规则（`RecurrenceField`）→ 计划开始（+ cron 时间点提示行）→ 验收方式（2 张 radio 卡，紧凑文案同现状）。
- **右栏**：label「描述 · 任务书全文，会原样发给执行 agent」+ 整高 textarea + 提示行「支持长任务书直接粘贴；右栏随弹窗高度自适应。」（预览文案，定值）。

### 4.3 批量模式（同壳换内容）

- **左栏**：执行位置（`RunRoutingField`，`routingAvailable` 时）→ 优先级（peer 草稿分支）→ 执行方式区（remote 非 peer）。批量并发超限提示行**随左栏执行位置之下**（与执行位置强相关）。
- **右栏**：label「批量任务书 · 每行一个任务」+ 整高 textarea（原 `min-h-[104px]` 退役；textarea 另加 `resize-none`，见附录 C5）。
- **无路由入口的批量形态（评审 R5，2026-12-15 负责人裁定）**：会话内入口（`InlineTaskSuggestion`，无 `workspaceName` → `routingAvailable=false`）切到批量时左栏渲染项为空——弹窗**回落 `width=520` + 内容区单列**（栅格塌一列），批量任务书全宽整高 600px（**2026-12-15 实施期修订，见附录 C4**：600 是壳高，任务书框实测 568〔对齐 4px 之前 564〕）；切回单任务恢复 840 双栏（模式切换时宽度跳变为预期行为）。判定单源：`mode === 'batch' && !routingAvailable`。此形态为预览外补定（预览未画该组合，评审发现的缺口）。

### 4.4 远程路由 / peerDraft 场景

- 远程路由（`workspaceName` 在场）：执行位置、执行方式区**进左栏**，位置在标题之后、委派目标类型之前；委派目标三选在 remote 分支本就不渲染（现状语义不动）。
- peer 草稿（`peerDraft`）：左栏 = 标题 → 执行位置 → 优先级；右栏 = 描述。执行方式区退场语义不变。
- 会话内入口（`InlineTaskSuggestion`，无 `workspaceName`）：左栏无执行位置区（`routingAvailable=false` 分支现状不变）；preset 的 `description` 预填进右栏、`title` 进左栏标题。

### 4.5 编辑任务弹窗（同壳）

- 左栏：标题* → 执行位置（`canRoute && precheck` 在场时）→ 委派目标类型 → 委派目标（条件）→ 优先级 → 循环规则 → 计划开始 → 验收方式。无分组字段（现状如此）。
- 右栏：描述（预填 `task.description`），label 与新建同款「描述 · 任务书全文，会原样发给执行 agent」（评审 R3：同壳原则）。
- **字段状态机全部不动**：打开重置 effect、RecurrenceField「只在挂载时读 value」契约、验收策略随任务重置、K8 快照语义（依赖收窄 `[open]`）、保存后 `retryDispatch`——只动布局容器，字段状态逻辑逐字保留。
- **〔2026-12-15 实施期修订，见附录 C6〕**「同壳」指同一套定值：两弹窗的栅格壳各自内联（`Dialog` props + 一个 grid 容器），不抽共享组件。

### 4.6 弹窗既有契约保留清单

- footer 提交按钮 `form={formId}` 关联（F4）；批量 / 单任务错误位常驻 footer。
- `bodyClassName` 的 `[scrollbar-gutter:stable]` 只在需要的弹窗传（D2 纪律：双栏壳内容区 overflow-hidden 时右栏自带滚动——左栏仍需 gutter，防字段滚动时横向抖动）。**〔2026-12-15 实施期修订，见附录 C7〕** 落地为：槽落在各弹窗**自己的左栏滚动容器**上，不再经 `bodyClassName` 传给内容区壳——`bodyClassName` 传的是壳类名（见附录 C1），壳 `overflow-hidden`、不带槽；D2 纪律本身不变。
- `Dialog` 原子件零改动（`width` / `bodyClassName` 既有扩展点，智能体配置先例同款；代码零改动，仅 `Dialog.tsx` 第 81–83 行注释随 Task 7 改准，见附录 C7）。
- `max-w-[calc(100vw-2rem)]` 兜底保留：窄视口下双列压缩（已知限制，见 §10）。

## 5. 任务详情抽屉（TD-A + 拖宽定值）

### 5.1 宽度状态与持久化（ui.store 扩展）

| 定值 | 值 |
|---|---|
| 常量 | `TASK_DETAIL_WIDTH_MIN = 480`、`TASK_DETAIL_WIDTH_DEFAULT = 640`、`TASK_DETAIL_WIDTH_MAX = 1200`、`TASK_DETAIL_DUAL_THRESHOLD = 900`、`TASK_DETAIL_VIEWPORT_RATIO = 0.8`（导出，测试锁引用） |
| store 字段 | `taskDetailWidth: number` + `setTaskDetailWidth(width)`（提交时钳制 [480,1200] 并四舍五入）+ `resetTaskDetailWidth()`（回 640）（**2026-12-15 实施期修订，见附录 C9**：四舍五入 = `Math.round`；非有限输入回落 640） |
| 持久化键 | `ui.taskDetail.v1`，载荷 `{ width }`；读取校验：非有限数值或超 [480,1200] 回默认 640（非法值不信任、不钳制补救——sidebarWidths 同款纪律）；写失败静默 |
| 渲染期视口钳制 | `effectiveWidth = min(stored, floor(window.innerWidth * 0.8))`，下限保底 `TASK_DETAIL_WIDTH_MIN`；**不覆写存储值**（launcherHeight 同款纪律：大屏拖宽后缩窗口不裁内容、回大屏自动恢复）；抽屉挂 `window resize` 监听更新（**2026-12-15 实施期修订，见附录 C16**：拖拽预览同受此钳制——`effectiveWidth = clampToViewport(previewWidth ?? stored)`） |
| 工作空间维度 | 全局单值（非 per-workspace）——与 sessionLauncher / sidebar 同口径 |

### 5.2 拖拽手柄（Sidebar.tsx 交互同款 + 预览视觉）

- 位置：抽屉**左缘全高**，命中区 12px 宽；视觉 pill：4px 宽 × 40px 高圆条垂直居中，`bg-strong`（token 类名；评审 R2——`bg-border-strong` 类不存在，预览 CSS 的 `rgb(var(--border-strong))` 对应它）；hover / 拖拽中 → `bg-accent-500` 且 60px 高（预览定值）。
- 可访问性：`role="separator"` `aria-orientation="vertical"` `aria-label="调整任务详情宽度（双击重置默认宽度）"`，`data-testid="task-detail-resizer"`，`cursor-ew-resize touch-none`；拖拽中容器 `select-none`。
- 交互：`pointerdown` 记 `{x, width}` 起点 → `setPointerCapture`（jsdom try/catch guard）→ window 级 `pointermove` / `pointerup` / `pointercancel`；**拖拽期间本地 `previewWidth` 状态实时渲染（不写 store）**；up 时一次提交钳制值（每帧 setState + localStorage 写入的代价只在松手时付一次）；双击重置 640。**〔2026-12-15 实施期修订，见附录 C15 / C17 / C18〕** up / pointercancel 并非无条件提交：起点取按下时的**显示**宽度，仅当 `clampToViewport(提交值)` ≠ 起点显示宽度（所见值比较）才调 `setTaskDetailWidth`——轻点不落库；提交值本身只钳 [480,1200]。
- 方向：左缘向左拖 = 变宽（`width = start.width + (start.x - clientX)`，与 Sidebar 右缘公式镜像）。
- 拖拽预览期间布局**实时切换**：预览宽跨 900 即切双栏、跨回即切回（所见即所得）。**〔2026-12-15 实施期修订，见附录 C16〕** 预览同受视口钳制——`effectiveWidth = clampToViewport(previewWidth ?? stored)`，原 §10.4「视口钳制非响应式于拖拽中」作废。

### 5.3 抽屉壳改造（TaskDetailDrawer）

- `w-[380px]` → `style={{ width: effectiveWidth }}`（`effectiveWidth = previewWidth ?? min(stored, 视口钳制)`；**2026-12-15 实施期修订，见附录 C16**：落地为 `effectiveWidth = clampToViewport(previewWidth ?? stored)`——预览值先过视口钳制）。
- 其余全部不变：portal / 遮罩 / ESC capture 关闭 / ESC 让位嵌套弹窗（`EditTaskDialog` / `RejectReasonDialog`）/ 进场动画（translate-x 语义随宽度状态照常）。
- `TaskDetailPanel` 新增 prop `width?: number`（**可选，缺省 `TASK_DETAIL_WIDTH_DEFAULT`**——评审 R4：≈60 处测试直接 render 面板不必都补 prop）；传 effectiveWidth（含拖拽预览），面板自派生 `dual = width >= TASK_DETAIL_DUAL_THRESHOLD`。

### 5.4 单列布局（width < 900，默认态）

- **头部**（`p-3 border-b`）：行 1 = `#id` + 状态徽标 + 派生徽标（待收尾 / 已归档只读）+ 等待调度放行提示 + 关闭 X（右）；行 2 = 标题 `text-[14px] font-semibold`；行 3 = 路由行（out 行「→ 节点 · 工作站」+ 进入会话钮，仅 out 且有段时）。
- **滚动区**（`p-4 flex flex-col gap-4`；**2026-12-15 实施期修订，见附录 C10**：落地补 `min-h-0 overflow-y-auto`——滚动区内滚、头部与操作栏固定，分区序不变）分区顺序：
  1. **任务描述**：分节标题（12px/600）+ 描述卡（`bg-surface-2 border border-subtle rounded-md p-3`，`max-h-[220px] overflow-y-auto`，`whitespace-pre-wrap` 纯文本维持）——**描述为空时分区常驻、卡内显示「暂无描述」**（评审 R6，2026-12-15 负责人裁定：两布局统一空态，见 §5.5）
  2. **基本信息**：2 列 meta 网格（`gap-x-4 gap-y-2 text-xs`，字段集与现状一致：优先级 / 指派 / 目标团队 / 目标会话 / 计划开始 / 截止 / 循环规则 / 母任务 / 来源 / 创建 / 开始 / 结束 / 归档 / 执行进度；条件渲染不变）
  3. **run 时间线**（现状渲染不变，归入分区）
  4. **未决请求**
  5. **验收操作**（仅 submitted）
  6. **变更查看**（TaskChangesView，现状保留）
  7. 进入执行会话链接（执行会话已删除态同现状）
- **警示块落位**：draft 未指派提示 / errorMessage / actionError → 徽标行与描述分区之间（单列）；双栏时置功能区顶部。样式（warning/error tint）不变。**「等待调度放行」提示不在警示块内**——它现状是徽标行内的 inline span（`text-xs text-status-warning`，`TaskDetailPanel.test.tsx` 既有锁），落位维持头部行 1 inline（评审 R1：正文 §5.4 警示块清单原文误列，落位表为准，已删）。
- **底部操作栏**（`p-3 border-t`，分组）：左组 `flex-1` = 编辑（secondary）/ 启动 / 暂停 / 催收尾 / 恢复（按现有资格谓词条件渲染，各自 `flex-1`）；右侧 = 取消任务（`danger-outline`，与主操作分离）。readOnly（归档）整栏隐藏（现状不变）。（**2026-12-15 记录，见附录 C12**：`assigned` 态主操作组为空，操作栏只剩右侧描边「取消任务」——分组的直接结果，真机目视可接受。）

### 5.5 双栏布局（width ≥ 900）

- **头部通栏**：同单列头部（跨两列）。
- **体区**：`grid grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] gap-5 p-4`（预览定值），`min-h-0`（**2026-12-15 实施期修订，见附录 C13**：落地另有 `flex-1 text-sm`；左列 `flex min-h-0 flex-col gap-4 overflow-y-auto`——列间距取 16px，预览是 14px，两形态统一）。
  - **左列（功能区）**：`overflow-y-auto`，分区块 = 基本信息 → run 时间线 → 未决请求 → 验收操作 → 变更查看 → 进入执行会话；警示块置顶部。（跨阈值切换时 `TaskChangesView` 会被 React 重建，见 §10.3 注与附录 C14。）
  - **右列（任务描述）**：分节标题「任务描述」+ 描述卡 `flex-1 min-h-0 overflow-y-auto`（整高独立滚动——长任务书阅读不被功能区内容推走）。
- **底部操作栏**：整宽固定底部（同单列分组）。
- 描述为空的任务：右列渲染空态文案「暂无描述」（评审 R6：现状 `task.description &&` 条件渲染改为**分区常驻 + 空态，且单列 / 双栏两布局同款**——一致性优先，双栏右列不塌陷、单列不再整节消失）。

### 5.6 状态分支落位表（矩阵行 9 的逐格裁定）

| 状态块 | 单列落位 | 双栏落位 |
|---|---|---|
| 标题 / 路由行（out） | 头部 | 头部（通栏） |
| 状态徽标 + 待收尾 + 已归档只读 + 放行提示 | 头部行 1 | 头部行 1 |
| draft 未指派警示 | 徽标后、描述前 | 功能区顶部 |
| errorMessage / actionError | 徽标后、描述前 | 功能区顶部 |
| 任务描述 | 分区 1（卡内滚 220px） | 右列（整高内滚） |
| 基本信息（14 项条件网格） | 分区 2 | 左列分区 1 |
| run 时间线（打回理由 / 交付摘要） | 分区 3 | 左列分区 2 |
| 未决请求（PendingRequestBlock） | 分区 4 | 左列分区 3 |
| 验收操作（submitted） | 分区 5 | 左列分区 4 |
| 变更查看（TaskChangesView） | 分区 6 | 左列分区 5 |
| 进入执行会话（含已删除禁用态） | 分区 7 尾 | 左列尾 |
| 操作栏（资格谓词条件渲染） | 底部整宽分组 | 底部整宽分组 |
| 嵌套弹窗（Edit / Reject） | 现状不变（ESC 让位链保留） | 同左 |

### 5.7 抽屉既有行为保留清单（红线）

- ESC capture 关闭 + 让位嵌套 Dialog（现有测试锁）；遮罩点击关闭。
- 5s 轮询、`runChanged` / `onChanged` 订阅、三路刷新。
- F6：切 taskId 时关上一任务打开的编辑 / 打回弹窗。
- readOnly（归档）自动只读、操作栏隐藏。
- K8：`EditTaskDialog` 预填 = 打开瞬间快照（依赖收窄 `[open]`），轮询换引用不重置表单。
- store 首帧命中行渲染（零等待防空白）。
- 写路径红线：本设计不触任何任务 / run / human_requests 写路径。

## 6. 视觉规范遵守

全部用语义 token（`bg-surface-*` / `text-*` / `border-*` / 状态色经 `lib/task-status.ts`），零标准 Tailwind 色阶、零 inline 硬编码色、图标 lucide-react 16px / stroke 1.75（关闭 X、Bot / Users / MessagesSquare / Calendar / Clock 等现状图标沿用）；`truncate` + `shrink-0` 纪律沿现状（指派行方案 C 不动）。**〔2026-12-15 实施期修订，见附录 C20〕** 图标尺寸表述改准：抽屉里的现状图标沿用、**尺寸随现状**（关闭 X 14px、基本信息行图标 11px、Shield / Eye 12px），stroke 全部 1.75——这些尺寸在 main 上就是如此，本分支只挪位置；本分支未新增图标、也未改任何图标尺寸（弹窗关闭 X 本就 16px、弹窗内其余 lucide 图标本就 14px；抽屉现状 14 / 12 / 11px）。

## 7. 预览定值对照合同（落码 + 事后验收的核对清单）

预览获批页的全部定值（实现漏一项 = bug，不是风格差异）：

**弹窗**：width 840 / 内容区高 600〔见附录 C1 / C2〕/ 栅格 `minmax(0,1fr)×2 gap-5` / 左栏滚动右栏整高 / 描述 label 后缀文案 / 右栏底部提示行 / 批量右栏任务书整高。

**抽屉**：默认 640 / min 480 / max 1200 / 视口 80% / 阈值 900 / 手柄（12px 命中区、pill 4×40、hover 60 + accent）/ 头部两行（#id+徽标行、标题 14px/600）/ 描述卡（surface-2 + border-subtle + rounded-md + p-3；单列 max-h 220 内滚、双列整高）/ 分区标题 12px/600 / meta 网格 gap-x-4 gap-y-2 / 双栏栅格 `minmax(0,1.2fr) minmax(0,1fr) gap-5` / 操作栏分组（左组 flex-1，取消任务 danger-outline 右侧分离）。

## 8. 实施面（文件清单）

| 文件 | 改动 |
|---|---|
| `renderer/src/components/im/CreateTaskDialog.tsx` | 840 双栏壳；单 / 批量 / remote / peer 四形态字段分布（§4）；字段状态机不动 |
| `renderer/src/components/task-board/EditTaskDialog.tsx` | 840 双栏同壳（§4.5）；状态机不动 |
| `renderer/src/components/task-board/TaskDetailDrawer.tsx` | 宽度状态 + 视口钳制 + 拖拽手柄 + resize 监听；向 Panel 传 `width` |
| `renderer/src/components/task-board/TaskDetailPanel.tsx` | `width` prop → 单列 / 双栏两套布局 + 分区重排（§5.4–5.6）；数据流 / 轮询 / 操作谓词不动 |
| `renderer/src/stores/ui.store.ts` | `taskDetailWidth` + 常量 + 持久化（§5.1） |
| 测试 | `ui.store.test.ts`、`TaskDetailDrawer.test.tsx`、`TaskDetailPanel.test.tsx`、`CreateTaskDialog.test.tsx`、`EditTaskDialog.test.tsx`、`TaskBoardView.test.tsx`、`BoardCard.test.tsx` 适配 + 新增布局 / 拖拽 / 持久化锁 |

> **〔2026-12-15 实施期修订〕** 清单外的实际改动：`renderer/src/components/ui/Dialog.tsx` 只改了第 81–83 行的注释（代码零改动，见附录 C7）；清单里的 `TaskBoardView.test.tsx` / `BoardCard.test.tsx` 零改动、全量跑绿（新锁只落在前五个测试文件）。

## 9. 测试与验收

- **布局锁**：弹窗双栏结构（`data-testid` 锚：左栏 / 右栏 / 描述 textarea 整高类）；抽屉单列 / 双栏两分支（阈值边界 899/900）；分区标题序；操作栏分组与 readOnly 隐藏。
- **拖拽锁**：pointerdown→move→up 提交值与钳制（含越界 clamp）、拖拽中不写 store、双击重置、ESC 不被拖拽误触发（capture 语义）。
- **持久化锁**：`ui.taskDetail.v1` 读写校验（合法 / 超界回默认 / 坏 JSON 回默认）；渲染期视口钳制不覆写存储值（launcherHeight 同款用例形状）。
- **既有行为回归**：F4 footer form 关联、K8 快照、RecurrenceField 挂载回调、ESC 让位、F6 切任务关弹窗、preset 预填回落——现有用例全量跑绿。
- **〔2026-12-15 实施期修订，见附录 C11〕** 测试夹具：`TaskDetailPanel.test.tsx` / `TaskDetailDrawer.test.tsx` 既有的 `ui.store` 整模块替换 mock 改为 `importOriginal` 透传常量（面板现在 import `TASK_DETAIL_WIDTH_DEFAULT`，整模块替换会让两个文件全炸）。
- **真机验收**（`momo-acceptance`）：明暗双主题下弹窗五形态（本机单 / 批量 / remote / preset 预填 / **会话内入口批量·520 单列回落〔R5〕**）+ 抽屉拖拽手感（跨阈值实时切换 / 双击重置 / 重启后宽度记忆）+ 归档只读两布局 + 长描述滚动 + **空描述任务两布局空态〔R6〕**；对照 §7 定值清单逐项核（属性级 `getComputedStyle` 抽查 + 截图）。**〔2026-12-15 实施期修订，见附录 C20 / C22〕** 已在隔离实例（无模型）执行：34 项 pass 30 / fail 1（§6 图标表述，口径「spec 不合理」）/ n-a 3——会话内入口预填、520 回落、批量最高形态不可达，只有单测兜底，**待负责人带模型的实例复验**；Windows 实机未验。
- 矩阵 W5 回填 `.omo/feature-matrices/2026-12-15-task-board-ui.md`（`.omo` gitignored——只本地回填、不随分支进库，见附录 C23）。

## 10. 已知限制

1. **窄视口弹窗**：`max-w-[calc(100vw-2rem)]` 兜底下双列压缩（桌面应用视口常态 ≥1080；不做单列降级分支）。
2. **手柄无键盘调整**：与侧栏拖宽同款（role=separator 提供语义，不提供方向键调整）；双击重置可作补救路径。
3. **拖拽实时切布局的重排闪动**：跨阈值瞬间 React 重渲染整面板（描述卡高度跳变）——接受，不做事务化过渡动画。（**2026-12-15 实施期修订，见附录 C14**：具体表现是 `TaskChangesView` 被 React 重建——展开态重置、账本重查一次；其余分区没有内部状态。）
4. **视口钳制非响应式于拖拽中**：拖拽预览只受 [480,1200] 钳制；视口 80% 上限在松手提交后的渲染期生效（拖拽中极端窄窗可短暂超视口，松手即回）。**〔2026-12-15 作废，见附录 C16〕** 拖拽预览自 R-P10 起同受视口钳制，本条不再成立；替代的已知限制是下面的第 6 条。
5. **宽度持久化为全局单值**：非 per-workspace（与 sidebar / launcher 同口径）。
6. **小窗口里双栏不可达**（2026-12-15 新增，见附录 C19）：双栏要求视口 80% 上限 ≥ 900，即视口宽 ≥ 1125px；应用窗口 `minWidth: 960`（上限 768 < 900）——视口宽 < 1125 时拖到头也是单列，不会出现双栏。另一条环境事实：`window.ts` 在没有持久化窗口状态时 `maximize()`，首启是最大化（实测 1470×859）而不是默认尺寸 1280×800（1280×800 只是窗口的正常尺寸）。
7. **矮窗口下弹窗内容区不足 600**（2026-12-15 新增，见附录 C1 / C2）：视口内容区高 < 763.5px（即 ≤ 763px；编辑弹窗 < 750px）时壳按 `flex-initial` 收缩（1280×720：新建 556.5 / 编辑 570.5；真机 1100×700：537 / 551），footer 始终可见、左栏仍可滚。
8. **Tab 序随 DOM**（2026-12-15 新增，见附录 C8）：描述框 / 批量任务书在右栏，Tab 序排在左栏各字段之后（改前描述是第 2 站）；批量模式 `autoFocus` 保留在任务书上，去「执行位置」要 Shift+Tab 或鼠标。
9. **〔已修，见终审修复波〕真机验收记录的两条 P3，本分支未处理**（2026-12-15 新增，见附录 C21）：描述卡没有 `break-words`——无空格的长路径 / URL 会在卡内出横向滚动条（既有行为延续到新描述卡，一行类名可修，待分诊）；`ui/Dialog` 无焦点圈——从弹窗最后一个按钮再按 Tab，焦点走到弹窗后面的页面（既有、范围外）。**〔2026-12-16 终审修复波〕** 前半条已修：描述卡两串类名各加 `break-words`（头部标题行 / 三个警示块 / run 时间线打回理由块同批一并加），无空格的长路径 / URL 在块内折行、不再出横向滚动条；后半条（`ui/Dialog` 无焦点圈）维持不处理。

## 附录 A：负责人裁定记录

- 2026-12-15 第一轮：新建任务走 A（原话「新建任务表单走A没有问题」）；详情走 TD-A + 拖宽切双栏（原话「我走A，但是我想提供的拖拉宽度功能，拖拉多一定宽度后变成双列，左边是功能区、右边是任务描述」）。
- 2026-12-15 第二轮：定值表（阈值 900 / 范围 480–1200 / 视口 80% / 默认 640 / 持久化 ui.store / 拖动实时切换）逐项确认（原话「没有问题」）。

## 附录 B：Builder Check 评审裁定（2026-12-15，独立评审 ses_d8864f9d）

评审读完设计 + 矩阵 + 全部触及源码与测试，提出 3 问 + 3 小项：

- **R1（笔误修正）**：「等待调度放行」提示的落位正文自相矛盾（警示块清单 vs 落位表）——以落位表为准：**头部行 1 inline span，维持现状样式与既有测试锁**；§5.4 警示块清单已删该项。
- **R2（设计者裁定）**：手柄 pill 底色用 `bg-strong`——`bg-border-strong` 类在代码库不存在（token 类名为 `strong`，`runDotClass` 已用）；§5.2 已改。
- **R3（设计者裁定）**：编辑弹窗右栏 label 与新建同款（同壳原则）；§4.5 已补。
- **R4（设计者裁定）**：`TaskDetailPanel` 的 `width` prop 可选、缺省 `TASK_DETAIL_WIDTH_DEFAULT`（测试人体工学）；§5.3 已改。
- **R5（已裁定，2026-12-15 负责人）**：批量模式在无路由入口（会话内 `InlineTaskSuggestion`）下**回落 520px 单列整高**——判定单源 `mode === 'batch' && !routingAvailable`，切回单任务恢复 840 双栏；§4.3 已落。
- **R6（已裁定，2026-12-15 负责人）**：**两布局统一**「任务描述」分区常驻 + 空态「暂无描述」；§5.4 / §5.5 已落。

## 附录 C：实施期修订与勘误（2026-12-15，C1–C23）

执行中对本稿的偏离、细化与补全，编号 C 起（区别于附录 A 的负责人裁定与附录 B 的评审裁定 R1–R6），每条写清「原稿怎么说 → 落地怎么样 → 依据」。事实依据：执行台账 `.superpowers/sdd/2026-12-15-task-board-ui/progress.md`（gitignored）——台账里已有 R-P 编号的裁定在条目标题后括注原编号（R-P2、R-P4、R-P5、R-P7–R-P10）；流程类裁定（R-P1 建分支由控制者代行、R-P3 新 worktree 跑 electron 套件先 `electron-rebuild` 再 `build`、Task 8 拆 8a / 8b 两段）不改设计形态，记在实施计划文末「执行期修订」。正文被取代处已就地加注、原文未删。门禁与验收（Task 8a）：typecheck + lint 双绿；electron 777 文件 / 8998 用例、renderer 310 文件 / 5068 用例全绿；真机验收（隔离实例、无模型、macOS、明暗双主题）34 项 pass 30 / fail 1 / n-a 3，P0–P2 为零（见 C20 / C22）。

**弹窗（§4）**

- **C1（§4.1，弹窗壳用 `flex-initial` 而非 `flex-none`）** 原稿只说「定高 600px（`bodyClassName="flex flex-col overflow-hidden min-h-0"`）」，没定怎么覆盖 Dialog 默认的 `flex-1`。落地：新建与编辑两个弹窗的壳同为 `flex-initial h-[600px] overflow-hidden min-h-0 flex flex-col`——放得下时定高 600，放不下时收缩，footer 始终可见。依据：真 Chromium 三变体对照——留着 Dialog 默认 `flex-1` 时 `h-full` 无处解析、栅格涨到内容高、左栏不滚；换 `flex-none` 则视口内容区高 < 763.5px（即 ≤ 763px）时 footer 被顶出视口（1280×720 即发生；编辑弹窗 header 矮 14px，阈值 750），1366×768 屏的最大化窗口与应用最小窗口 960×600 都在这一侧——改前 Dialog body 可滚、footer 常驻，`flex-none` 会让 F4 契约回归。代价：矮窗口下内容区不足 600（新增已知限制，见 §10 第 7 条）。回归锁：两弹窗「Dialog width=840 … 壳类」用例锁 `flex-initial` 在、`flex-1` 不在。
- **C2（§4.1 定值勘误与类名补全）** 原稿「弹窗总高 ≈710px」；左栏 `overflow-y-auto pr-1 [scrollbar-gutter:stable]`、右栏 `flex flex-col min-h-0`。落地：总高实测 731.5（新建：header 62 + 壳 600 + footer 67.5 + 上下边框各 1px）/ 717.5–718（编辑：header 48），定高 600 只在视口内容区高 ≥ 763.5（编辑 ≥ 750）时成立；1280×800 下两栏各 389、gap 20、描述框 389×544。类名补全：左栏 `flex min-h-0 flex-col gap-3 overflow-y-auto pr-1 [scrollbar-gutter:stable]`（`min-h-0` 按预览与 `AgentFormDialog` 先例，当前结构里不承重）、右栏 `flex min-h-0 flex-col gap-1`（`gap-1` 给出 label→框 4px，见 C3）、栅格 `grid h-full …`（`h-full` 承重：丢掉它栅格回落内容高、左栏不滚）。依据：Task 5 / Task 7 的真 Chromium 测量与真机验收 T1 / T26。**〔2026-12-16 勘误〕** 分解原漏计上下边框各 1px（62 + 600 + 67.5 = 729.5，与 731.5 差 2px），补上后阈值由 763 改 763.5——731.5 加 `max-h-[calc(100vh-2rem)]` 的上下留白 32；阈值探针里 `C@1280x763` 壳高 599.5、`C@1280x764` 壳高 600（Task 5 的 `measure.json`）。
- **C3（右栏 label→框间距 8px → 4px，§4.1 / §4.3 / §4.5）** 原稿没有给这个间距定值；旧实现的 textarea 带 `mt-1`，叠在容器 `gap-1` 上共 8px。落地：新建单任务描述框、批量任务书、编辑弹窗描述框三处都去掉 `mt-1`，间距 4px（与 `Input` / `Select` 原子件的 label→控件 4px、获批预览 `.field` 的 `gap: 4px` 一致）；单任务 ↔ 批量切换时右栏框顶边不跳。依据：按预览定值落码；批量一侧先按「没有定值保持现状」留 8px，控制者裁定对齐后由 `4480f5dc` 改准；真机验收 T8（两形态都是 4px、框顶边同为 y = 150.8）。
- **C4（§4.3「全宽整高 600px」勘误）** 原稿写回落形态「批量任务书全宽整高 600px」。落地：600 是壳高；任务书框 = 壳内容高 592 − label 20 − 间距 4 = **568**（对齐 4px 之前是 564），回落形态 478×568、双栏 389×568。依据：Task 6 真 Chromium 测量与真机验收 T4（双栏 textarea 389×568 直抵表单底边）。连带裁定：批量分支在 Task 5（壳改定高）与 Task 6（批量双栏化）之间的中间提交里会裁内容（批量最高形态 1280×800 下底部裁 10.8px）——不出分支、Task 6 立即接上，并要求批量两形态（840 双栏 / 520 单列回落）都能滚到全部内容（真 Chromium 12 场景 × 4 视口 0 翻红）；中间态不发布，代价为零。
- **C5（批量 textarea 加 `resize-none`，§4.3）** 原稿只让 `min-h-[104px]` 退役。落地：textarea 类含 `resize-none`（与单任务右栏描述框同款）。依据：框吃满整高后 Preflight 给的纵向拉伸手柄成了拉不动的死控件（探针实测：inline height 设 1000px，框高不变）。
- **C6（两弹窗的栅格壳各自内联，不抽共享组件；台账 R-P4）** 原稿「新建 / 编辑共用」指同一套定值，没说要不要抽组件。落地：`CreateTaskDialog` 与 `EditTaskDialog` 各自内联栅格壳（Dialog props + 一个 grid 容器，约 8 行类名），同值不同文件。依据：两弹窗字段集与条件分支不同（新建四形态 + 回落、编辑单形态），抽组件的接口成本高于收益。代价：两处壳类名需同步维护；`CreateTaskDialog` 内批量与单任务的左栏 / 右栏类名字面量也各是两份（Task 6 评审 minor）——改壳类名时一并改。
- **C7（§4.6 D2 表述修正；`Dialog` 原子件只改注释）** 原稿「`bodyClassName` 的 `[scrollbar-gutter:stable]` 只在需要的弹窗传」。落地：槽落在各弹窗**自己的左栏滚动容器**上，不再经 `bodyClassName` 传给内容区壳——`bodyClassName` 现在传的是壳类名（见 C1），壳 `overflow-hidden` 且不带槽。`Dialog` 原子件代码零改动，只有 `Dialog.tsx` 第 81–83 行的注释随 Task 7 改准（原文「经 bodyClassName 自行传入」已不成立；`Dialog.test.tsx:121–125` 的注释与用例名同样过时，延后）。依据：真 Chromium 实测——左栏带槽时滚动前后标题框右缘横移 0px，不带槽横移 8px；槽若留在壳上，两栏各缩 8px、右缘不对称（Task 5 反向对照 N8、Task 7 反向对照 N5）。回归锁：两弹窗的「滚动条槽（D2）」用例改为「左栏容器带槽；内容区壳不带」。
- **C8（Tab 序随 DOM——新增已知限制，§10 第 8 条）** 原稿未提。落地：描述框 / 批量任务书在右栏，DOM 序排在左栏各字段之后——单任务 Tab 序为 标题 → 执行位置 → … → 验收方式 → 描述 → 取消 → 创建；改前描述是第 2 站。批量模式 `autoFocus` 按计划要求保留在任务书上，去「执行位置」要 Shift+Tab 或鼠标。依据：这是「左栏字段 / 右栏描述」栏位 + 保留 `autoFocus` 的自然结果，真机验收 T33 逐站记录。

**抽屉（§5）**

- **C9（§5.1 取整口径与非有限输入；台账 R-P7 / R-P8）** 原稿「提交时钳制 [480,1200] 并四舍五入」，且只规定读取侧校验。落地：四舍五入 = `Math.round`（与 `sidebarWidths` / `launcherHeight` 先例一致；实施计划原把 `780.6` 的断言写成 780，属笔误，已改 781）；`setTaskDetailWidth` 对非有限输入（`NaN` / `Infinity`）回落默认 640。依据：写入侧与读取侧同口径，且防把 `null` 写进 localStorage（照 `setLauncherHeight` 的 `Number.isFinite` 防御）。代价：≤ 1px 的取整差，无感。
- **C10（§5.4 滚动区类名补全：`min-h-0 overflow-y-auto`；「进入执行会话 →」包块级容器）** 原稿滚动区类名 `p-4 flex flex-col gap-4`。落地：`flex-1 min-h-0 overflow-y-auto p-4 text-sm flex flex-col gap-4`——滚动区内滚、头部与操作栏固定。依据：改前面板根容器带 `overflow-y-auto`、滚动区只是 `flex-1` 子项，内容一长是**整个面板**滚（头部和操作栏跟着滚走；真 Chromium 最小复现：滚到底后头部 top 40 → −2101）；本稿叫它「滚动区」、§5.5 写「操作栏整宽固定底部」、获批预览是 `.d-head / .d-scroll(flex:1;overflow-y:auto) / .d-actions` 三段式——任务书类名清单不全属计划遗漏。根容器上的 `overflow-y-auto` 保留（极矮视口安全网）。连带：滚动区变 flex 列后「进入执行会话 →」按钮被默认的 `align-items: stretch` 拉到整列宽（链接右侧空白变可点区），包了一层块级 `div`（真 Chromium 实测按钮宽 400 → 113）。另：头部行 2（标题）与行 3（路由行）同在一个无类名容器内，路由行与标题的间距是 `mt-0.5` 而非头部的 `gap-1.5`（Task 2 评审 minor，延后；路由行可视为标题副标）。
- **C11（测试夹具：`ui.store` mock 透传常量；台账 R-P5）** 原稿与计划没提。落地：`TaskDetailPanel.test.tsx` / `TaskDetailDrawer.test.tsx` 既有的 `ui.store` 整模块替换 mock 改为 `importOriginal` 透传常量、再覆盖 `useUiStore`（抽屉测试的 mock 另扩展提供 `taskDetailWidth / setTaskDetailWidth / resetTaskDetailWidth`，带调用计数、真写宽度）。依据：面板现在 import `TASK_DETAIL_WIDTH_DEFAULT`，vitest 对 mock 模块上未定义的导出访问即抛——不改 mock，面板测试文件 67 条全炸（变异 M10 坐实）；透传比手抄常量更保真。代价：mock 与真实 store 形状漂移的风险，由 Task 1 的真实 store 用例兜底。
- **C12（`assigned` 态操作栏只剩右对齐描边「取消任务」——记录，不改）** 原稿 §5.4「右侧 = 取消任务（与主操作分离）」。落地：排队中的任务在资格谓词下主操作组为空（不可编辑 / 无启动 / 无暂停），操作栏只剩右侧「取消任务」。依据：这是分组设计的直接结果，不是缺陷；真机验收 T22 目视——按钮贴右、左侧留白与常规态一致，可接受。
- **C13（§5.5 双栏体区类名补全：`flex-1 text-sm`、左列 `gap-4`）** 原稿体区 `grid grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] gap-5 p-4` + `min-h-0`。落地：体区 `flex-1 min-h-0 grid … gap-5 p-4 text-sm`；左列 `flex min-h-0 flex-col gap-4 overflow-y-auto`；右列 `flex min-h-0 flex-col`。依据：`flex-1` 是预览定值（正文漏列；丢掉它操作栏不钉底——真 Chromium 反向对照 N3）；`text-sm` 与单列滚动区对齐（否则「进入执行会话 →」链接在两种形态下字号不同）；左列 `gap-4` 取本稿 §5.4 单列的 16px，预览是 14px——两形态统一 16px。代价：与预览差 2px。
- **C14（§10.3 细化：跨阈值时 `TaskChangesView` 被 React 重建）** 原稿 §10.3「跨阈值瞬间 React 重渲染整面板（描述卡高度跳变）」。落地：两种形态树形不同（各分区在父节点下的位置变了），React 按位置与类型对齐时 `TaskChangesView` 这一块对不上——跨 900 时该分区被重建，展开态重置、账本重查一次；其余分区没有内部状态，用户不可见；滚动位置因容器更换本来就不保留。依据：实现期用临时探针核实（899 → 1000：展开态 true → false、账本查询 1 次 → 2 次），不做跨形态 keep-alive（要保留状态得改结构，是设计决定）；真机验收 T13 / T23 目视——已接受的重排代价。
- **C15（拖拽提交条件：轻点不落库；台账 R-P9）** 原稿 §5.2「up 时一次提交钳制值」（照 `Sidebar.tsx`）。落地：提交条件照 `SessionLauncher.tsx`——`pointerdown` 记下按下时的**显示**宽度作起点，`pointerup` / `pointercancel` 仅当松手后的显示宽度 ≠ 起点显示宽度才调 `setTaskDetailWidth`；轻点、同坐标 move、拖出去又拖回原位、被视口上限挡住（拖出去了但屏幕没变）都不落库。依据：实现者开工前指出，逐条照 Sidebar「up 无条件提交」会让小窗口下的一次轻点覆盖存储偏好（存 1100 / 视口 1000 显示 800 → 轻点后存成 800、回大屏不恢复）——与 AGENTS.md 反目标「小视口下轻点拖拽手柄就覆写持久化高度」同源。回归锁：「轻点手柄（未拖动）不覆写存储值」。
- **C16（拖拽预览同受视口钳制；台账 R-P10——§10.4 作废）** 原稿 §10.4「拖拽预览只受 [480,1200] 钳制；视口 80% 上限在松手提交后的渲染期生效（拖拽中极端窄窗可短暂超视口，松手即回）」。落地：`effectiveWidth = clampToViewport(previewWidth ?? stored)`——存储值与拖拽预览过同一道视口钳制，预览与松手后同口径。依据：负责人确认的「拖动实时切换」须所见即所得；否则 `window.ts` `minWidth: 960`（上限 768）等小窗口下会「拖时双栏、松手回落」。§10.4 自此作废，替代的已知限制见 §10 第 6 条。真机验收 T19（1100×700）：拖到头 880 全程单列、松手无回落。
- **C17（R-P9 的判据是所见值比较）** 裁定原文「仅当钳制后的提交值 ≠ 起点显示宽度才提交」里的「钳制后」有两种读法。落地：比较的是 `clampToViewport(提交值)` 与起点显示宽度——**含视口钳制的所见值**。依据：两种口径只在「起点已是视口上限、继续向外拖」时不同——所见口径不落库、存储值不动，与 `SessionLauncher` 的 `visibleChange` 及「有看得见的变化才落库」一致；字面口径会把被钳的大值（如 1100）改成更小的值，用户往宽拖、大屏偏好反而变窄。
- **C18（提交值不含视口钳制）** 落地：提交值只钳 [480,1200]（`clampDragWidth`），视口钳制只在渲染期——存的是意图。依据：与 `launcherHeight`「大屏拖高后缩窗不裁、回大屏恢复」同款纪律，与 §5.1「渲染期钳制不覆写存储值」同义。代价：小窗口拖到头存 1200、显示 800，回大屏变 1200（若改为存所见值则回大屏仍 800）。
- **C19（新增已知限制：小窗口双栏不可达；首启窗口最大化）** 原稿 §10 只列了窄视口的宽度兜底，没写这条。落地：双栏要求视口 80% 上限 ≥ 900，即视口宽 ≥ 1125px；应用窗口 `minWidth: 960`（上限 768）——视口宽 < 1125 时拖到头也是单列（见 §10 第 6 条）。另一条环境事实：`window.ts` 在没有持久化窗口状态时 `maximize()`，首启是最大化（实测 1470×859）而不是默认尺寸 1280×800——1280×800 只是窗口的正常尺寸；验收换窗口尺寸靠改 `kv_store` 的 `window_state` 后重启（CDP 调不了窗口尺寸）。依据：Task 8 真机验收环境记录。

**视觉、验收与收尾（§6 / §9 / §10）**

- **C20（§6 图标尺寸表述修正——真机验收唯一 fail 的口径）** 原稿「图标 lucide-react 16px / stroke 1.75（关闭 X、Bot / Users / MessagesSquare / Calendar / Clock 等现状图标沿用）」，验收清单同句。落地：**抽屉里的现状图标沿用、尺寸随现状**——关闭 X 14、基本信息行 Bot / Users / MessagesSquare / Calendar / Clock 11、未决请求 Shield 与路由行 Eye 12px，stroke 全部 1.75；这些尺寸在 main 上就是如此，本分支只把它们随分区重排挪了位置。本分支未新增图标、未改任何图标尺寸：弹窗关闭 X 本就 16×16、弹窗内其余 lucide 图标本就 14×14，抽屉现状 14 / 12 / 11px。依据：判据字面与现状自相矛盾，属「spec 不合理」，不改代码；真机验收 T31 记 fail（P3）。
- **〔已修，见终审修复波〕C21（真机验收记录的两条 P3，本分支均未处理）** ① 描述卡没有 `overflow-wrap` / `break-words`：描述里出现无空格的长路径或长 URL 时卡内出**横向**滚动条（文字不溢出卡外；亮暗、单列双栏一样）——既有行为延续到新描述卡，预览的 `.desc-card` 同样没加，Task 2 评审 minor、真机坐实（验收缺陷 D1）；一行类名可修，交终审分诊（§10 第 9 条）。**〔2026-12-16 终审修复波已修〕** 描述卡两串类名各加 `break-words`（`overflow-wrap: break-word`），头部标题行、三个警示块（draft 未指派提示 / errorMessage / actionError）、run 时间线打回理由块一并加上。真 Chromium 复量（Chrome 159，视口 1280×800，修复前 / 修复后两份真实渲染产物对照，明暗同值）：描述卡放 302 字符的无空格 URL，卡 `scrollWidth / clientWidth` 单列 823 / 605 → 605 / 605、双栏 823 / 428 → 428 / 428；警示块放 154 字符的无断行机会路径，单列滚动区 933 / 639 → 639 / 639、双栏左列 917 / 517 → 517 / 517。带连字符 / 空格的路径本就能在连字符后折行，修前修后一样（对照场景实测）。数字与复跑脚本见 `.superpowers/sdd/2026-12-15-task-board-ui/final-fix-report.md`（gitignored）。② `ui/Dialog` 无焦点圈：从弹窗最后一个按钮再按 Tab，焦点走到弹窗后面的页面——既有、范围外（`Dialog.tsx` 本分支只改注释），不处理（验收缺陷 D3）。
- **C22（真机验收未覆盖项）** 隔离实例没有模型、没有智能体，三项不可达、判 n-a，只有单测与真 Chromium 测量兜底：会话内入口（`InlineTaskSuggestion`）的 preset 预填（T6）、该入口切批量的 520 回落（T7）、批量最高形态〔外派 + 组内调度 + 团队协作 + 超并发提示行〕不裁内容（T5）——**待负责人带模型的实例复验**。remote 路由 / peer 草稿形态同样不可达（未镜像工作组、未接 hub）。**Windows 实机未验**（本次仅 macOS；Windows 经典滚动条下左栏 `scrollbar-gutter: stable` 常驻槽对循环规则行宽的影响未量）。另：run 时间线 / 未决请求 / 验收操作 / `assigned` / 变更查看几节的布局结论是停应用后向隔离库写夹具走查的，不代表真实运行时产物；F6 用 DOM `.click()` 触发、B8「回大屏恢复」的存储值用 `localStorage.setItem` 预置——验收报告均已标注。
- **C23（`.omo` 整体 gitignored；台账 R-P2）** 原稿把消费面矩阵与验收报告当作分支产物引用。落地：仓库 `.gitignore:12` 忽略 `.omo`——矩阵（含 W5 回填）、预览页、验收报告都只落本地文件，不随分支进库；文档收尾提交只含 `AGENTS.md`、本稿与实施计划。依据：与仓库既有惯例一致（AGENTS.md 明言 qa-reports / previews gitignored）。代价：矩阵不随分支进库（本就是仓库现状）。
