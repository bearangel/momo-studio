# 会话底部悬浮输入框设计（2026-12-25）

> 状态：已批准（静态预览 `.omo/previews/2026-12-25-session-input-floating-v3.html` 经负责人确认）
> 范围：renderer 单侧（`InputToolbar` / `MentionInput` / `MiddlePanel` / `RichComposer`）；主进程 / IPC / 数据库零改动。

## 1. 背景与意图

会话页底部原来是两条通栏灰底带：`InputToolbar`（五个文字选择按钮 + 成员按钮）和 `MentionInput`（`border-t bg-surface-1 p-3`，输入卡片撑满整列）。负责人希望参考 DeepSeek 的形态——**输入框与工具同在底部居中的一张悬浮卡片里，宽度用百分比适应不同屏幕**，并在评估预览后确定：

1. 去掉通栏灰底与横向分隔线，画布延续到窗口底部；整张输入卡片居中悬浮。
2. 底行工具改为**仅图标 + 悬停提示**（五个：Agent / 技能 / 文件 / 会话 / 任务），宽度用百分比（72%）不写死。
3. **删除「成员」按钮**：会话标题旁的对象 / 团队胶囊（`SessionTargetCapsule`）已能打开成员浮层，更合理。
4. **删除回形针（从电脑导入）按钮**：点「文件」按钮打开的菜单底部已有「从电脑导入…」入口（`pinnedImportVisible` 行），拖拽 / 粘贴导入照旧。

## 2. 目标与非目标

**目标**
- 统一悬浮输入框视觉与结构：一张 `rounded-xl` 卡片内含输入区、五个仅图标工具按钮、停止按钮。
- 所有宽度按主列百分比（72%）计算，不设 px 固定宽度 / 上下限。
- 保持既有输入、菜单、草稿、发送失败提示、只读态、停止按钮、导入管线行为不变。
- 成员浮层仍可从标题旁胶囊打开；「从电脑导入…」仍可从文件菜单打开。

**非目标**
- 不改 `HumanRequestPanel`（人工请求卡）布局与挂载位置（仍悬在输入列上方、不在本次范围）。
- 不改远端会话面板（`RemoteSessionPanel` / `RemoteSteerComposer`）。
- 不改 `MembersPanel` 本体与标题胶囊的打开逻辑。
- 不改导入管线、`@`/`#`/`/` 菜单数据源与能力合并。
- 不改主进程、IPC、数据库、测试夹具数据。

**反目标**
- 给悬浮框加 px 固定宽度或 `max-w-[Npx]` 上限。
- 保留通栏灰底 / 通栏分隔线 / 独立工具条。
- 保留成员按钮或回形针按钮。
- 用原生 `title` 与自定义 Tooltip 双重提示（工具按钮只走现有 `Tooltip` 组件）。
- 让工具按钮文字标签重新出现（仅图标 + 悬停名称）。

## 3. 已批准的方案与取舍

三个候选：A 只收窄输入卡片（工具条仍通栏，左右边不齐）；B 整条底部操作区收成一列（工具条仍在卡片外、但居中）；C 工具条并入卡片底行（最像 DeepSeek、改动最大）。负责人选择「统一悬浮框 + 仅图标」，并在第二轮要求删除成员按钮与回形针。最终落地方案 = **C 的融合形态**：一张悬浮卡片承载输入区 + 仅图标工具 + 停止；没有独立工具条；画布延续到底。

## 4. 定值清单（落码与验收合同，来自已批准预览 v3）

### 4.1 悬浮外层与输入列（`MentionInput` 根）
- 根容器：`relative shrink-0 pb-4`（底部 16px 留白；透明背景、无 `border-t`、无 `bg-surface-1`、无内边距修饰的灰带）。
- 输入列：`relative mx-auto w-[72%]`（宽度 = 主列百分比；不写死 px、无 `min-w`/`max-w` 上限）。
- 菜单、提示行与卡片都在输入列内；`@` 菜单在原根部的 `bottom-full left-3 right-3 mb-1` 改为列内的 `bottom-full left-0 right-0 mb-2`（与卡片同宽，上方 8px）。

### 4.1.1 负责人追加（2026-12-25 实施中）
- 输入框至少容纳 2 行输入：编辑面 `min-h-[3.125rem]`（50px；见 §4.2）。
- 占位文案改为 `有什么可以帮你的？Enter 发送，Shift+Enter 换行`。

### 4.2 悬浮卡片
- 类名：`relative rounded-xl border bg-surface-2 shadow-lg focus-within:border-focus transition-colors`；拖拽态 `border-dashed border-focus`；暗色阴影加深（预览定值：`dark:shadow-[0_12px_24px_-6px_rgba(0,0,0,0.55),0_4px_8px_-4px_rgba(0,0,0,0.45)]`）。
- 文本编辑面（`RichComposer`）：`px-3.5 pt-2.5`（左右 14px、上 10px；原 `px-3 pt-2`），`min-h-[3.125rem]`（50px：至少 2 行输入——14px / line-height 20px 两行 40px + 上内边距 10px；2026-12-25 负责人追加「输入框提供至少 2 行输入」）。
- 占位文案（2026-12-25 负责人追加「符合目前 AI 时代文案」）：正常态 `有什么可以帮你的？Enter 发送，Shift+Enter 换行`（原「输入消息，Enter 发送。也可以点上方按钮选择引用」随工具栏移到底行而作废）；只读 / 无会话占位文案不变（`会话只读` / `请先选择房间`）。
- 底行：`flex items-end gap-1 px-2.5 pb-2.5`（左右 10px、底 10px、间距 4px）。

### 4.3 工具按钮
- 五个仅图标选择按钮，定序不变：Agent / 技能 / 文件 / 会话 / 任务。
- 每个：`h-7 w-7`（28×28）、`rounded-md`、`text-secondary`；hover `bg-surface-3 text-primary`；激活（`mentionScope === kind`）`bg-surface-active text-accent-600 dark:text-accent-300`；disabled `opacity-40 cursor-not-allowed`。图标 16px / `strokeWidth 1.75`。
- 外层用现有 `Tooltip` 组件（`renderer/src/components/ui/Tooltip.tsx`），`content` 为：选择 Agent / 选择技能 / 引用文件 / 从电脑导入 / 引用其他会话 / 引用任务；保留 `aria-label`（Agent 等）与 `aria-pressed`；去掉原生 `title` 防双重提示。
  - **2026-12-25 整分支评审修复**：`Tooltip` 从「常驻 DOM 仅 `opacity-0`」改为**未激活时不渲染**（hover / 键盘 focus 才挂载 `role="tooltip"` 节点），显示时以唯一 id + `aria-describedby` 关联触发按钮（未激活时不挂 `aria-describedby`）。避免隐藏文案污染文本查询 / 无障碍树（此前与 `@` 菜单组头撞名曾令既有 e2e `getByText('引用文件')` 在 strict mode 多命中）。
- 工具组容器 `inline-flex items-center gap-0.5`（2px）。
- 删除「成员」按钮及其 props（`showMembers` / `onToggleMembers`）；`MiddlePanel` 仍通过标题胶囊的 `onOpenMembers` 渲染 `MembersPanel`。
- 删除回形针按钮；保留 hidden `file input`（菜单「从电脑导入…」与拖拽/粘贴继续用）。
- 停止按钮：保持既有 `IconButton`（28×28、`ml-auto`、hover 状态红、`title` 文案、显隐逻辑不变），位于底行最右。

### 4.4 提示行
- 发送失败提示行：改为 `px-1.5 pb-1.5 text-xs text-status-warning`（无 `border-t`）；内层图标+文字结构不变。仍在卡片正上方（`nextElementSibling === composerBox`）。
- 命令提示行：`px-1.5 pb-1.5 text-xs text-secondary`（无 `border-t`），贴合悬浮形态。
- 其余只读提示 / 命令进度 / 图片提示 / 能力提示保持原类名与内容（只读提示 `mb-2 text-xs text-tertiary inline-flex items-center gap-1` 有精确类名测试，保留）。
- `composer-hydrating` / `composer-readonly` 占位框：`rounded-xl border border-subtle bg-surface-2`（与卡片同底色，避免透明画布上看不见）。

## 5. 行为不变量

- 五个工具按钮点击经 `bumpMentionTrigger(kind)` 触发（信号一次性消费、焦点不抢编辑器、零文本侵入），`mentionScope` 激活高亮不变。
- 无选中会话（`!activeSessionId`）或会话只读（`activeSessionReadOnly`）时五个工具禁用；委派跟踪只读会话仍整体替换为只读占位（无编辑面、无卡片）。
- `@` 菜单键盘导航、浏览器语义、空态文案、文件菜单固定「从电脑导入…」条目与 hidden input 触发不变。
- `MiddlePanel` 不再渲染独立 `InputToolbar`；`showMembers` / `MembersPanel` 仍由标题胶囊路径打开；关闭路径：背景遮罩点击（鼠标）+ **Escape 键**（2026-12-25 整分支评审修复：删除输入框「成员」按钮后补回键盘关闭路径，`showMembers` 为真时注册 window keydown，关闭后卸载）。
- 会话切换 / 卸载清理草稿、菜单、scope、提示行等行为不变。

## 6. 已知限制与接受项

- 主列极窄（< ~560px）时文字占位符会自然折行；仅图标按钮仍能放下（72% ≈ 402px 时底行余量充足）。
- 删除成员按钮后，`SessionTargetCapsule` 返回 null 的会话（无成员无团队且不可切换）不再有输入框侧的成员入口；负责人已确认接受。
- 成员浮层仍覆盖 chat 列右侧（既有行为）。

## 7. 验收

- 单元测试：`InputToolbar.test.tsx`（仅图标 + Tooltip 条件渲染/aria-describedby + 无成员）、`MentionInput.test.tsx`（悬浮列 / 卡片 / ≥2 行输入 / 新占位文案 / 无回形针 / 菜单导入入口 / 发送失败行类名 / 只读禁用 / 停止按钮 / 底部整宽渐变与 pointer-events）、`MiddlePanel.test.tsx`（不再挂独立工具条，胶囊开成员浮层 + Escape / 遮罩关闭 + 消息列表铺满主体与底部悬浮层）、`Tooltip.test.tsx`、`CycleScenario.test.tsx`（工具组新形态）、`MessageList.scroll-contract.test.tsx`（底部悬浮区占位）。
- 属性级对照已批准预览 v3 的定值清单（4.1–4.4）+ 2026-12-25 追加（≥2 行输入、占位文案）+ 2026-12-29 追加（底部整宽渐变）。
- renderer 全量测试、typecheck、lint、build 通过；真实 App 截图与预览对照（P1 事后验收）。
- 消费面矩阵 `.omo/feature-matrices/2026-12-25-session-floating-composer.md` W1–W5 回填。

## 8. 2026-12-29 追加：底部整宽渐变透明区域（已实施）

负责人在已上线悬浮输入框基础上追加：**输入框所在的整个宽度区域做透明/渐变，输入卡片本身保持不透明；消息列表滚动时可进入该区域**。评估后选择 A 渐变带（非毛玻璃、非完全透明）。

### 8.1 定值与结构
- 会话主体（`chat-body`）：`relative flex-1 min-h-0`；消息列表以 `absolute inset-0` 铺满整列（不再与输入区上下排布）。
- 底部悬浮层（`composer-overlay`）：`pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-col`；内部人工请求面板与输入面各自 `pointer-events-auto`；高度经 `ResizeObserver` 写入父级 CSS 变量 `--composer-overlay-height`（jsdom 无布局时回落 `122px` = 上留白 16 + 卡片 90 + 下留白 16）。
- 输入面根（`MentionInput` 最外层）：`pointer-events-none relative shrink-0 bg-gradient-to-b from-canvas/70 to-canvas/90 pt-4 pb-4`——整宽、从上到下 70%→90% 不透明度渐变（上虚下实），不拦截消息点击；输入列 `pointer-events-auto relative mx-auto w-[72%]`，卡片保持不透明 `bg-surface-2`。
- 消息列表底部占位（`TimelineFooter`）：`height: var(--composer-overlay-height, 122px)`，让最后一条消息滚到底时停在渐变区域上沿（输入卡片上方 16px）；滚动过程中消息可进入底部渐变区域。
- 顶部边距：消息列表头已有 `h-4`（16px）占位，与底部 16px 一致，本追加不再改顶部。
- 人工请求面板（`HumanRequestPanel`）随输入面一起放进底部悬浮层（在其上方），其高度也计入 `--composer-overlay-height`。

### 8.2 行为不变量
- 输入卡片本身始终不透明、可交互；渐变只作用于其所在的整宽底部区域。
- 消息列表可滚动到输入卡片后方；最后一条消息滚到底时与输入卡片保持 16px 间隙（渐变区域上留白）。
- 悬浮层不拦截两侧消息点击；卡片、工具按钮、人工请求面板可正常交互。
- `legacyTracking`（未绑定跟踪会话）分支保持原上下排布与只读占位，不套用底部悬浮层。

### 8.3 验收
- `MentionInput.test.tsx`：根带 `bg-gradient-to-b from-canvas/70 to-canvas/90 pointer-events-none` 与上下留白 `pt-4 pb-4`，输入列 `pointer-events-auto`。
- `MiddlePanel.test.tsx`：普通会话渲染 `chat-body` + `composer-overlay`，请求面板与输入框在悬浮层内；CSS 变量回落 `122px`。
- `MessageList.scroll-contract.test.tsx`：底部占位高度为 `var(--composer-overlay-height, 122px)`。
- 真机（隔离实例，2026-12-30 修订后复验；视口 1470×858）：渐变 computed `linear-gradient(rgba(255,255,255,0.7), rgba(255,255,255,0.9))`（暗色 `rgba(8, 9, 10, 0.7→0.9)`）、根 `pointer-events: none`、列 `auto`、带 padding `16px 16px`、带上沿→卡片顶 16 / 卡片底→带底 16、带与会话主体左 / 右 / 底偏移均为 0（整宽贴底）、`--composer-overlay-height` 122 / 底部占位 122 / 卡片 90、滚到底时最后一行底→卡片顶 16；上滑后有一行同时穿过上沿 16px 条带与卡片后方（带内两侧可见、渐变压淡），卡片背景不透明（`rgb(241,241,243)` / 暗色 `rgb(24,26,31)`）。证据 `.omo/qa-reports/2026-12-29-session-bottom-gradient/evidence/008-light-bottom.png`、`008b-light-bottom-closeup.png`、`009-light-underlap.png`、`009b-light-underlap-closeup.png`、`010-dark-underlap.png`、`011-dark-bottom.png`、`011b-dark-bottom-closeup.png`；报告 `report.md`。同目录 `001`–`006` 是修订前（带高 106、无上留白）的首轮截图，仅作历史对照。

### 8.4 2026-12-30 验收反馈修订：输入卡片与透明区域之间的 16px 边距
- **反馈**：负责人看过首版后指出「会话输入框和透明背景有一个 16px 的边距——没有做吗？」。
- **原因**：已批准预览 `.omo/previews/2026-12-29-session-bottom-band.html` 的 `.band` 高 106px（卡片 90 + 下留白 16）、卡片 `bottom: 16px`，**带上沿与卡片顶齐平、没有上方留白**；首版照预览落码，所以 106 / `pb-4` / 占位 `calc(var + 8px)` 都与预览一致——偏离的是预览本身没把这条边距画出来。
- **修订**（P2：负责人给出确切值、单组件）：输入面根加 `pt-4`（带上留白 16，与下留白 16 对称）→ 带高 122；`ComposerOverlay` 的 jsdom 回落 106 → 122；底部占位由 `calc(var(--composer-overlay-height, 106px) + 8px)` 改为**恰等于悬浮层高度** `var(--composer-overlay-height, 122px)`——最后一条消息滚到底停在渐变带上沿，与输入卡片之间隔着 16px 的渐变留白。
- **不变量**：渐变带始终整宽贴底；卡片始终不透明；带自身不拦截指针；`legacyTracking` 分支不动。
- **门禁**（修订后新鲜取数）：renderer 338 文件 / 5775 用例全绿，typecheck / lint / build 退 0；三条断言先红后绿（`pt-4` / 122px / 占位表达式）。
