# 任务看板 UI 优化设计（新建/编辑任务弹窗双栏 + 任务详情抽屉拖宽切双栏）

- 日期：2026-12-15
- 状态：已获负责人批准方向（预览 `.omo/previews/2026-12-15-task-board-ui.html`，2026-12-15 两轮确认）
- 消费面矩阵：`.omo/feature-matrices/2026-12-15-task-board-ui.md`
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
| 内容区高度 | **定高 600px**（`bodyClassName="flex flex-col overflow-hidden min-h-0"`） | 弹窗总高 ≈710px，1080p / 笔记本一屏 |
| 栅格 | `grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-5`（两栏等分） | 预览定值 |
| 左栏 | `overflow-y-auto pr-1 [scrollbar-gutter:stable]`，字段流 `flex flex-col gap-3` | 循环规则满载时栏内滚动（预览实测） |
| 右栏 | `flex flex-col min-h-0`：label + textarea `flex-1 min-h-0 resize-none leading-relaxed` + 底部提示行 | 预览定值 |
| header / footer | 不变：header = 标题 + 单/批量 Segmented + 关闭钮（仅新建有 Segmented）；footer = 错误位 + 取消 / 提交（`form` 属性关联，F4 契约不变） | 现状零变化 |

### 4.2 单任务模式字段分布（本机场景）

- **左栏（自上而下）**：标题* → 委派目标类型 → 委派目标（条件渲染，类型联动）→ 分组（仅新建；编辑弹窗本就无分组字段）→ 优先级 → 循环规则（`RecurrenceField`）→ 计划开始（+ cron 时间点提示行）→ 验收方式（2 张 radio 卡，紧凑文案同现状）。
- **右栏**：label「描述 · 任务书全文，会原样发给执行 agent」+ 整高 textarea + 提示行「支持长任务书直接粘贴；右栏随弹窗高度自适应。」（预览文案，定值）。

### 4.3 批量模式（同壳换内容）

- **左栏**：执行位置（`RunRoutingField`，`routingAvailable` 时）→ 优先级（peer 草稿分支）→ 执行方式区（remote 非 peer）。批量并发超限提示行**随左栏执行位置之下**（与执行位置强相关）。
- **右栏**：label「批量任务书 · 每行一个任务」+ 整高 textarea（原 `min-h-[104px]` 退役）。
- **无路由入口的批量形态（评审 R5，2026-12-15 负责人裁定）**：会话内入口（`InlineTaskSuggestion`，无 `workspaceName` → `routingAvailable=false`）切到批量时左栏渲染项为空——弹窗**回落 `width=520` + 内容区单列**（栅格塌一列），批量任务书全宽整高 600px；切回单任务恢复 840 双栏（模式切换时宽度跳变为预期行为）。判定单源：`mode === 'batch' && !routingAvailable`。此形态为预览外补定（预览未画该组合，评审发现的缺口）。

### 4.4 远程路由 / peerDraft 场景

- 远程路由（`workspaceName` 在场）：执行位置、执行方式区**进左栏**，位置在标题之后、委派目标类型之前；委派目标三选在 remote 分支本就不渲染（现状语义不动）。
- peer 草稿（`peerDraft`）：左栏 = 标题 → 执行位置 → 优先级；右栏 = 描述。执行方式区退场语义不变。
- 会话内入口（`InlineTaskSuggestion`，无 `workspaceName`）：左栏无执行位置区（`routingAvailable=false` 分支现状不变）；preset 的 `description` 预填进右栏、`title` 进左栏标题。

### 4.5 编辑任务弹窗（同壳）

- 左栏：标题* → 执行位置（`canRoute && precheck` 在场时）→ 委派目标类型 → 委派目标（条件）→ 优先级 → 循环规则 → 计划开始 → 验收方式。无分组字段（现状如此）。
- 右栏：描述（预填 `task.description`），label 与新建同款「描述 · 任务书全文，会原样发给执行 agent」（评审 R3：同壳原则）。
- **字段状态机全部不动**：打开重置 effect、RecurrenceField「只在挂载时读 value」契约、验收策略随任务重置、K8 快照语义（依赖收窄 `[open]`）、保存后 `retryDispatch`——只动布局容器，字段状态逻辑逐字保留。

### 4.6 弹窗既有契约保留清单

- footer 提交按钮 `form={formId}` 关联（F4）；批量 / 单任务错误位常驻 footer。
- `bodyClassName` 的 `[scrollbar-gutter:stable]` 只在需要的弹窗传（D2 纪律：双栏壳内容区 overflow-hidden 时右栏自带滚动——左栏仍需 gutter，防字段滚动时横向抖动）。
- `Dialog` 原子件零改动（`width` / `bodyClassName` 既有扩展点，智能体配置先例同款）。
- `max-w-[calc(100vw-2rem)]` 兜底保留：窄视口下双列压缩（已知限制，见 §10）。

## 5. 任务详情抽屉（TD-A + 拖宽定值）

### 5.1 宽度状态与持久化（ui.store 扩展）

| 定值 | 值 |
|---|---|
| 常量 | `TASK_DETAIL_WIDTH_MIN = 480`、`TASK_DETAIL_WIDTH_DEFAULT = 640`、`TASK_DETAIL_WIDTH_MAX = 1200`、`TASK_DETAIL_DUAL_THRESHOLD = 900`、`TASK_DETAIL_VIEWPORT_RATIO = 0.8`（导出，测试锁引用） |
| store 字段 | `taskDetailWidth: number` + `setTaskDetailWidth(width)`（提交时钳制 [480,1200] 并四舍五入）+ `resetTaskDetailWidth()`（回 640） |
| 持久化键 | `ui.taskDetail.v1`，载荷 `{ width }`；读取校验：非有限数值或超 [480,1200] 回默认 640（非法值不信任、不钳制补救——sidebarWidths 同款纪律）；写失败静默 |
| 渲染期视口钳制 | `effectiveWidth = min(stored, floor(window.innerWidth * 0.8))`，下限保底 `TASK_DETAIL_WIDTH_MIN`；**不覆写存储值**（launcherHeight 同款纪律：大屏拖宽后缩窗口不裁内容、回大屏自动恢复）；抽屉挂 `window resize` 监听更新 |
| 工作空间维度 | 全局单值（非 per-workspace）——与 sessionLauncher / sidebar 同口径 |

### 5.2 拖拽手柄（Sidebar.tsx 交互同款 + 预览视觉）

- 位置：抽屉**左缘全高**，命中区 12px 宽；视觉 pill：4px 宽 × 40px 高圆条垂直居中，`bg-strong`（token 类名；评审 R2——`bg-border-strong` 类不存在，预览 CSS 的 `rgb(var(--border-strong))` 对应它）；hover / 拖拽中 → `bg-accent-500` 且 60px 高（预览定值）。
- 可访问性：`role="separator"` `aria-orientation="vertical"` `aria-label="调整任务详情宽度（双击重置默认宽度）"`，`data-testid="task-detail-resizer"`，`cursor-ew-resize touch-none`；拖拽中容器 `select-none`。
- 交互：`pointerdown` 记 `{x, width}` 起点 → `setPointerCapture`（jsdom try/catch guard）→ window 级 `pointermove` / `pointerup` / `pointercancel`；**拖拽期间本地 `previewWidth` 状态实时渲染（不写 store）**；up 时一次提交钳制值（每帧 setState + localStorage 写入的代价只在松手时付一次）；双击重置 640。
- 方向：左缘向左拖 = 变宽（`width = start.width + (start.x - clientX)`，与 Sidebar 右缘公式镜像）。
- 拖拽预览期间布局**实时切换**：预览宽跨 900 即切双栏、跨回即切回（所见即所得）。

### 5.3 抽屉壳改造（TaskDetailDrawer）

- `w-[380px]` → `style={{ width: effectiveWidth }}`（`effectiveWidth = previewWidth ?? min(stored, 视口钳制)`）。
- 其余全部不变：portal / 遮罩 / ESC capture 关闭 / ESC 让位嵌套弹窗（`EditTaskDialog` / `RejectReasonDialog`）/ 进场动画（translate-x 语义随宽度状态照常）。
- `TaskDetailPanel` 新增 prop `width?: number`（**可选，缺省 `TASK_DETAIL_WIDTH_DEFAULT`**——评审 R4：≈60 处测试直接 render 面板不必都补 prop）；传 effectiveWidth（含拖拽预览），面板自派生 `dual = width >= TASK_DETAIL_DUAL_THRESHOLD`。

### 5.4 单列布局（width < 900，默认态）

- **头部**（`p-3 border-b`）：行 1 = `#id` + 状态徽标 + 派生徽标（待收尾 / 已归档只读）+ 等待调度放行提示 + 关闭 X（右）；行 2 = 标题 `text-[14px] font-semibold`；行 3 = 路由行（out 行「→ 节点 · 工作站」+ 进入会话钮，仅 out 且有段时）。
- **滚动区**（`p-4 flex flex-col gap-4`）分区顺序：
  1. **任务描述**：分节标题（12px/600）+ 描述卡（`bg-surface-2 border border-subtle rounded-md p-3`，`max-h-[220px] overflow-y-auto`，`whitespace-pre-wrap` 纯文本维持）——**描述为空时分区常驻、卡内显示「暂无描述」**（评审 R6，2026-12-15 负责人裁定：两布局统一空态，见 §5.5）
  2. **基本信息**：2 列 meta 网格（`gap-x-4 gap-y-2 text-xs`，字段集与现状一致：优先级 / 指派 / 目标团队 / 目标会话 / 计划开始 / 截止 / 循环规则 / 母任务 / 来源 / 创建 / 开始 / 结束 / 归档 / 执行进度；条件渲染不变）
  3. **run 时间线**（现状渲染不变，归入分区）
  4. **未决请求**
  5. **验收操作**（仅 submitted）
  6. **变更查看**（TaskChangesView，现状保留）
  7. 进入执行会话链接（执行会话已删除态同现状）
- **警示块落位**：draft 未指派提示 / errorMessage / actionError → 徽标行与描述分区之间（单列）；双栏时置功能区顶部。样式（warning/error tint）不变。**「等待调度放行」提示不在警示块内**——它现状是徽标行内的 inline span（`text-xs text-status-warning`，`TaskDetailPanel.test.tsx` 既有锁），落位维持头部行 1 inline（评审 R1：正文 §5.4 警示块清单原文误列，落位表为准，已删）。
- **底部操作栏**（`p-3 border-t`，分组）：左组 `flex-1` = 编辑（secondary）/ 启动 / 暂停 / 催收尾 / 恢复（按现有资格谓词条件渲染，各自 `flex-1`）；右侧 = 取消任务（`danger-outline`，与主操作分离）。readOnly（归档）整栏隐藏（现状不变）。

### 5.5 双栏布局（width ≥ 900）

- **头部通栏**：同单列头部（跨两列）。
- **体区**：`grid grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] gap-5 p-4`（预览定值），`min-h-0`。
  - **左列（功能区）**：`overflow-y-auto`，分区块 = 基本信息 → run 时间线 → 未决请求 → 验收操作 → 变更查看 → 进入执行会话；警示块置顶部。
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

全部用语义 token（`bg-surface-*` / `text-*` / `border-*` / 状态色经 `lib/task-status.ts`），零标准 Tailwind 色阶、零 inline 硬编码色、图标 lucide-react 16px / stroke 1.75（关闭 X、Bot / Users / MessagesSquare / Calendar / Clock 等现状图标沿用）；`truncate` + `shrink-0` 纪律沿现状（指派行方案 C 不动）。

## 7. 预览定值对照合同（落码 + 事后验收的核对清单）

预览获批页的全部定值（实现漏一项 = bug，不是风格差异）：

**弹窗**：width 840 / 内容区高 600 / 栅格 `minmax(0,1fr)×2 gap-5` / 左栏滚动右栏整高 / 描述 label 后缀文案 / 右栏底部提示行 / 批量右栏任务书整高。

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

## 9. 测试与验收

- **布局锁**：弹窗双栏结构（`data-testid` 锚：左栏 / 右栏 / 描述 textarea 整高类）；抽屉单列 / 双栏两分支（阈值边界 899/900）；分区标题序；操作栏分组与 readOnly 隐藏。
- **拖拽锁**：pointerdown→move→up 提交值与钳制（含越界 clamp）、拖拽中不写 store、双击重置、ESC 不被拖拽误触发（capture 语义）。
- **持久化锁**：`ui.taskDetail.v1` 读写校验（合法 / 超界回默认 / 坏 JSON 回默认）；渲染期视口钳制不覆写存储值（launcherHeight 同款用例形状）。
- **既有行为回归**：F4 footer form 关联、K8 快照、RecurrenceField 挂载回调、ESC 让位、F6 切任务关弹窗、preset 预填回落——现有用例全量跑绿。
- **真机验收**（`momo-acceptance`）：明暗双主题下弹窗五形态（本机单 / 批量 / remote / preset 预填 / **会话内入口批量·520 单列回落〔R5〕**）+ 抽屉拖拽手感（跨阈值实时切换 / 双击重置 / 重启后宽度记忆）+ 归档只读两布局 + 长描述滚动 + **空描述任务两布局空态〔R6〕**；对照 §7 定值清单逐项核（属性级 `getComputedStyle` 抽查 + 截图）。
- 矩阵 W5 回填 `.omo/feature-matrices/2026-12-15-task-board-ui.md`。

## 10. 已知限制

1. **窄视口弹窗**：`max-w-[calc(100vw-2rem)]` 兜底下双列压缩（桌面应用视口常态 ≥1080；不做单列降级分支）。
2. **手柄无键盘调整**：与侧栏拖宽同款（role=separator 提供语义，不提供方向键调整）；双击重置可作补救路径。
3. **拖拽实时切布局的重排闪动**：跨阈值瞬间 React 重渲染整面板（描述卡高度跳变）——接受，不做事务化过渡动画。
4. **视口钳制非响应式于拖拽中**：拖拽预览只受 [480,1200] 钳制；视口 80% 上限在松手提交后的渲染期生效（拖拽中极端窄窗可短暂超视口，松手即回）。
5. **宽度持久化为全局单值**：非 per-workspace（与 sidebar / launcher 同口径）。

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
