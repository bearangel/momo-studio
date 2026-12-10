# 运行面板链卡显示委派任务书与追问（短设计）

- 日期：2026-12-10
- 状态：已批准（2026-12-10）；P1 预览已确认，定值见「实施定值（预览获批）」
- 类型：短设计（renderer 局部改动，无主进程契约变化）

## 意图与为什么

运行面板的链卡头只有「agent 名 · task.title」；`title` 是 dispatch 的短标题（≤20 字）或正文截断 80 字，完整任务书没有落进任务行。用户想知道某个子 agent 收到了什么任务，只能回对话流里翻派发段。

目标：展开链卡即可读到任务书原文；追问按时间顺序以对话形态出现在链内。

## 目标

1. 链卡展开后，头部下方新增「委派任务」块：显示 dispatch body 原文（Markdown），限高滚动（具体值由预览定）。
2. `dispatch_followup` 的追问行在链内时间线按原顺序以对话形态渲染：无用户头像/身份，保留轻量「追问」标记。
3. 回执、里程碑、中断行继续用 `SystemEventCard`，零变化。
4. 数据缺失（旧链超出 500 行窗口 / 排队链尚无子消息行）时回退 `task.title` 并显示「完整任务书不可用」，不空着。

## 非目标 / 反目标

- 不做底部独立追问列表（会打乱追问与后续过程的先后顺序）。
- 不改主进程 / IPC / 任务行 schema；追问行已由 `appendFollowupQuestionRow` 落库，任务书可从父流 dispatch 段取。
- 不新增面板 / 页面 / 新的 store。
- 不让追问行以 owner 用户身份出现（链卡内没有「对话用户」）。

## 现有数据与取数

- **任务书**：`AggregatedDispatch.task`（父流 dispatch 段，派发时创建），`buildDispatchSegmentByTaskId` 按 taskId 反查（`renderer/src/components/im/AgentReplyGroup.tsx:138-149`）。RunPanel 复用同一 helper；为解除 RunPanel → AgentReplyGroup 的组件反向依赖，把 helper 抽到 `renderer/src/lib/dispatch-segment.ts`，两处共用。
- **追问**：`appendFollowupQuestionRow` 以 `sender='system'`、`taskId=链`、`parentStreamSessionId=PM 流` 落行（`electron/src/main/agent/chain-writer.ts:25-39`），已进 `RunPanel.chainRowsByTask`（`renderer/src/components/im/RunPanel.tsx:247-268`）。
- **区分追问行与回执 / 里程碑**：既有落库形状已足够——回执行 `parent_stream_session_id IS NULL`，追问行带 `parentStreamSessionId`（`hasReceiptRow` 的查询正是靠这条排除追问行，见 `electron/src/main/storage/messages/repo.ts:287-291`）；里程碑有固定前缀且为顶层。渲染层用 `sender='system' && taskId !== null && parentStreamSessionId !== null && !isReceiptRow && !isLaneMilestoneRow` 判定即可，不需要改主进程或新增标记，也不改变 `rebuildSubConversation` 的 user 轮语义。

## 方案与取舍

- **A（选定）**：任务书顶部块 + 追问行按时间线对话化。数据已存在，改动集中在 renderer；风险是追问行识别与长文本处理。
- **B**：追问单独放卡片底部区域。实现简单，但打乱过程与追问的先后关系，不选。
- **C**：主进程把任务书/追问作为新 IPC 字段下发。改动面大且与现有消息行重复，不选。

## 交互与视觉（P1，定值待预览确认）

- 展开态：头部行不变；其下「委派任务」块（标题 + 正文；`max-height` 约 200px，超出滚动；`break-words` 防长 URL 横向溢出；不折叠——展开链卡就是为了看任务）。定值、字号、间距、明暗均以获批预览为准。
- 追问行：链内时间线中的对话块（正文复用 `MarkdownBody` / 消息排版；无头像、无身份行；轻量「追问」标签 + 小图标）。长追问与任务书同策略（限高滚动 + `break-words`）。
- 仅用语义 token，遵循 `docs/dev/design-system.md`。
- 本变更判 **P1**（布局新增区块 + 新呈现形态），按 `momo-ui-preview-rules` 出独立 HTML 静态预览（明暗并排 / before-after / 真实长文案 / 340px 面板），用户确认后再落码；落码后按预览定值清单逐项核对并截图验收。

## 实施定值（预览获批）

2026-12-10 用户确认 `.omo/previews/2026-12-10-run-panel-chain-brief.html`。以下为落码合同：

- 面板宽度：340px。
- 任务书块：外层 `border-t border-subtle px-2.5 py-1.5`；标签 `flex items-center gap-1 text-[11px] text-tertiary` + `FileText` 11px / strokeWidth 1.75。
- 任务书正文：`mt-1 max-h-[200px] overflow-auto break-words text-xs text-secondary`；行高 1.5；Markdown 标题 12px / 600 / `text-primary`。
- 追问行：`py-1`；标签 `flex items-center gap-1 text-[11px] text-tertiary` + `CornerDownRight` 11px / strokeWidth 1.75 +「追问」。
- 追问正文：`mt-0.5 max-h-[200px] overflow-auto break-words text-xs text-secondary`；行高 1.5（长追问按设计同策略限高滚动；预览只展示了短追问）。
- 回退文案：`mt-1 text-xs text-tertiary`；「完整任务书不可用，仅显示任务标题：<title>」。
- 回执行 / 里程碑：继续 `SystemEventCard`，零变化。

## 验收

- 展开链卡能看到与父流 dispatch 段逐字一致的完整任务书；长文本可滚动。
- 追问行按时间顺序出现在对应位置，视觉上与回执 / 里程碑区分，不显示用户身份。
- 回执 / 里程碑 / 中断行零变化。
- 旧链 / 排队链回退 `title` 并给出「完整任务书不可用」提示。
- RunPanel / RunChainCard 现有测试全绿；新增取数、回退、追问行渲染用例。

## 留给构建者

- 追问行判定的边界（与回执 / 里程碑 / 其他嵌套系统行共存）。
- helper 抽取位置与命名。
- 预览定值（限高、字号、间距、标签样式）。
- 是否给任务书块加复制按钮（可后续，不阻塞）。
