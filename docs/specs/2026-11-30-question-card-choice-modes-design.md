# 问题卡：单选 / 多选 / 自由作答（2026-11-30）

## 背景

`request_human(kind="question")` 的候选项当前是**单选且默认选中第一项**，用户无法取消；「补充说明」只是附加，提交时恒带 `selected: [第一项]`。结果是用户写了自己的想法，agent 仍按默认选项执行。设计文档 `2026-11-13-task-human-loop-lifecycle-design.md` §5.3.1 的 `HumanPayload.question.multiSelect?` 一直没有落地。

## 目标

1. 问题卡支持**单选**与**多选**（由调用方声明），默认**一个都不选**。
2. 用户随时可以清空已选（提示行随状态变成「取消选择 / 清除全部」），或直接写自己的答复。
3. 未选任何候选项时，答复正文明确告诉 agent「这是回答，不是选项」，不再出现「已选」。
4. 无选项的问题仍走自由文本，且必须作答（空提交无意义）。

## 非目标

- 不改 `request_adjudication`（子 agent → 队长）的选项语义——那是模型对模型。
- 不改 `tool_gate` / `manual_action` / `acceptance` 的答复面。
- 不引入「其他」伪选项行（会与真实候选项混淆）。
- 不改 hub 协议：`multiSelect` 落在 `payloadJson.question`，随既有 `payload` 自由形状透传，远端镜像卡同样生效。

## 方案

**载荷**：`request_human` 新增 `multiSelect?: boolean`（仅 `kind=question` 且带 `options` 时可用），写入 `human_requests.payload_json` 的 `{ question: { multiSelect: true } }`。存量卡没有这个键 = 单选。`options_json` 形状不变，hub 桥的 `parseInterventionOptions` 不受影响。

**答复正文**（`human-answer-shared.ts`）：`humanAnswerBody` 增加可选参数 `{ hasOptions }`。`selected` 为空、无 `decision`、无 `completed` 且 `text` 非空时，输出 `回答：<text>`；请求确实带过选项时追加「（未采用候选项）」。其余分支（已选 / 决定 / 操作结果 / 理由）保持原样。

**卡片**（`HumanRequestPanel.tsx` 的 `QuestionBody`）：

- `selected` 从 `string | null` 改为 `Set<string>`，初始为空。
- 单选点击已选项 = 取消；多选逐项切换。
- 提示行放**动作区顶部**（输入框上一行）：卡体内容内部滚动，放选项下方会被滚出视口——「取消选择」必须恒可见。未选时「不选也可以——直接在下面写下你的答复」；已选时「已选 N 项 · 取消选择 / 清除全部」（可点，清空）。
- 提交按钮条件：有选项时「选中 ≥1 项 或 文本非空」；无选项时文本必填。
- 输入框 `aria-label="回答"`，占位符按有无选项区分「回答（可选）…」/「回答（必填）…」。

视觉定值以已批准预览 `.omo/previews/2026-11-30-question-card-free-answer.html` 为准（选项行 7px 9px / 圆角 7px、标记 14px、提示行 11px、输入框 30px、按钮 24px，均走语义 token）。

## 影响文件

| 文件 | 变更 |
|---|---|
| `electron/src/main/agent/tools/task-tools.ts` | `multiSelect` 参数、校验、落 `payloadJson.question` |
| `electron/src/main/task/human-answer-shared.ts` | `hasOptions` 与「回答」分支 |
| `electron/src/main/task/lifecycle-runs.ts` | 调用 `humanAnswerBody` 时传 `hasOptions` |
| `renderer/src/components/im/HumanRequestPanel.tsx` | `QuestionBody` 交互改造 |
| `electron/tests/**`、`renderer/src/components/im/HumanRequestPanel.test.tsx` | 回归锁 |
| `docs/specs/2026-11-13-task-human-loop-lifecycle-design.md` | §5.3.1 补落地说明 |

## 验收

- 定向单测（工具参数 / 答复正文 / 卡片交互）+ 两个 workspace 全量。
- 真实 App 截图对照预览（单选未选、已选、取消后、多选、无选项），按定值清单逐项核。
