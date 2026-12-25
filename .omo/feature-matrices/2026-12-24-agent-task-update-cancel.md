# 消费面矩阵：agent 修改与取消看板任务（`update_task` / `cancel_task`）

- 日期：2026-12-24
- 设计：`docs/specs/2026-12-24-agent-task-update-cancel-design.md`
- 状态：W1–W4 完成（设计期，含 Builder Check 修订）；W5 待验收回填

## W1 机械枚举

**锚① 能力名消费点**（代表名取 `create_task`——任务写工具；以及被复用的两条写通道 `task:update` / `cancelTask`）

```bash
grep -rn "create_task" electron/src renderer/src --include="*.ts" --include="*.tsx"   # 120+ 命中（含注释与测试）
grep -rnE "['\"\`]create_task['\"\`]" electron/src/main renderer/src --include="!*.test.*"
grep -rn "create_task" electron/resources   # .md / .yaml（上面的 include 漏掉的一类）
grep -rnE "(task\.update\(|task:(update|cancel)\b)" electron/src renderer/src --include="!*.test.*"
```

命中分类：

| # | 位置 | 类别 | 命中内容 |
|---|---|---|---|
| 1 | `electron/src/main/agent/tools/task-tools.ts`（`:1036` 定义、`:979` 目录元数据、`:1344` `handles()`、`:1391` 起执行分支、`:1462-1467` 未挂靠警示的追加） | 数据通路 + 目录源 | 工具定义 / 目录元数据 / `handles` / `execute`（含软门禁） |
| 2 | `electron/src/main/agent/tools/task-ipc-bridge.ts` | 数据通路 | `task-op` 桥（`list_workgroups` / `create_routed`） |
| 3 | `electron/src/main/agent/agent-runner.ts`（`:525`、`:820`） | 数据通路 | 主进程侧 `task-op` 分派 |
| 4 | `electron/src/main/task/ipc.handlers.ts`（`:635-762` `task:update`、`:796` `task:cancel`、`:594` `task:setRelations`、`:183` `assertBoardGroupValid`） | 数据通路 | 界面写通道（校验主体）+ 分组三重校验 |
| 5 | `electron/src/main/task/reception.ts`（`assertAssignTargetsAvailable`） | 数据通路 | 指派目标可用性断言 |
| 6 | `electron/src/main/task/recurrence-rule.ts`（`validateRecurrenceRule`） | 数据通路 | 循环规则校验与归一 |
| 7 | `electron/src/main/task/relations.ts`（`setTaskRelations`） | 数据通路 | 父子 / 依赖写单点 |
| 8 | `electron/src/main/task/move.ts`（`executeMove`） | 数据通路 | 入队单点 |
| 9 | `electron/src/main/task/lifecycle.ts`（`cancelTask`、`buildKickoffBody` 的消费方 `startTaskAndKickoff`） | 数据通路 | 取消单点；任务书在开工时生成 |
| 10 | `electron/src/main/task/lifecycle-runs.ts`（`enqueueTask` / `markTaskCancelled` / `markSessionQueued` / `promoteDraftToPending`） | 数据通路 | 状态投影单点 |
| 11 | `electron/src/main/task/create-status.ts` | 数据通路 | 落态决策（只读引用） |
| 12 | `electron/src/main/task/executor.ts`（`validateTarget` `:151-155`；选行 `:261-291`） | 数据通路 | 放行前的目标校验（现为私有函数） |
| 13 | `electron/src/main/hub/dispatch-submit.ts:358-383` | 数据通路 | `pending` 行先落库后派发（无候选时 `routing` 保留、`delegationId` 空） |
| 14 | `electron/src/main/agent/tools/catalog.ts`（`ALL_BUILTIN_TOOLS` 64） | 目录派生 | 由模块目录派生 |
| 15 | `electron/src/main/agent/tools/catalog-entry.ts`（`MECHANISM_TOOL_NAMES`） | 目录源 | 协作机制名单 |
| 16 | `electron/src/main/agent/tools/shared/mandate-warning.ts` | 数据通路 | 未挂靠警示文案 |
| 17 | `electron/src/main/storage/migrations/074…098`（9 个迁移硬编码内置默认工具名单） | 数据通路 | 内置助手默认工具整列替换 |
| 18 | `electron/resources/agents/general-assistant.yaml`（`version: 2.6.0`，`:128` `create_task`） | 预置 | 内置助手默认工具 |
| 19 | `electron/resources/skills/create-agent/references/tool-catalog.md:56-57` | 展示面（`create_agent` 的工具速查表） | 任务类工具逐个列出 |
| 20 | `renderer/src/lib/tool-companions.ts`（`ROW_COMPANIONS`） | 展示面（勾选列表合并行） | `create_task → list_delegation_targets` |
| 21 | `renderer/src/components/agent/CapabilityPanel.tsx:763-773`（`toggleRow` 按整行名单增删） | 展示面（能力面板） | 取消勾选会连带删伴随工具 |
| 22 | `renderer/src/components/resource-library/AgentCapabilityCard.tsx`（`:68` `HOST_OF_COMPANION`） | 展示面（能力卡） | 伴随 → 宿主反查（兜底文案） |
| 23 | `renderer/src/components/agent/capability-panel-model.ts`、`renderer/src/lib/capability-helpers.ts` | 展示面（能力面板） | 读目录与伴随表，无硬编码工具名 |
| 24 | `electron/src/preload/index.ts:728,733`、`renderer/src/ipc/types.d.ts` | 数据通路（界面 IPC） | `task:update` / `task:cancel` 通道 |
| 25 | `renderer/src/lib/board.ts:55-63`（`isEditableStatus`） | 展示面（编辑入口资格） | 界面仅 `draft` / `pending` 可编辑 |
| 26 | `renderer/src/components/task-board/EditTaskDialog.tsx:186-202` | 编辑器（任务） | 补丁不带截止时间 / 分组 / 关系键 |
| 27 | `renderer/src/components/task-board/TaskBoardView.tsx`、`TaskDetailPanel.tsx`、`renderer/src/stores/task.store.ts`、`renderer/src/App.tsx:74` | 展示面（看板） | 刷新口径（`task:runChanged` 订阅、详情 5 秒轮询） |
| 28 | 测试锁：`tests/agent/tools/task-tools*.test.ts`、`scope-gate.test.ts`、`task-ipc-bridge.test.ts`、`tests/agent/tools-catalog.test.ts`、`builtin-yaml-tier1.test.ts`、`preset-consistency.test.ts`、`074` 系迁移测试、`tests/task/ipc-handlers.test.ts`、`reception.test.ts`、`executor` 测试、renderer `AgentCapabilityCard.test.tsx`、`capability-helpers.test.ts`、`capability-panel-model` 测试 | 回归锁 | 数量 / 名单 / 行为锁 |
| 29 | `tests/e2e/task-dependencies.spec.ts`（`w.api.task.update`） | 回归锁（端到端） | 经界面通道，不直连实现 |

**锚② 展示动词面**（把能力「列出来给人看 / 选」的位置）

```bash
grep -rnE "list[A-Z][a-zA-Z]*|候选|选择器|resource\.list|/ *命令|slash" electron/src/main/resource electron/src/main/plugin renderer/src --include="*.ts" --include="*.tsx"
```

工具（非资源）会出现的展示面有两处：能力面板（定义编辑 / 成员编辑 / 内置助手能力卡）与 `create_agent` 的工具速查表（行 19）。`/` 命令与 `@` 引用列的是技能 / 智能体 / 任务 / 会话 / 文件夹，不含工具；资源库各页签列的是 MCP / 技能 / 智能体 / 团队 / 供应商，不含内置工具。

**锚③ 状态读取点**：不适用——本次不是状态翻转类改动（没有改任何判定函数的语义）。分档闸是新读 `TaskRow.status` 的点，读取点只此一处（主进程侧入口），设计 §5.2 钉表。

**枚举教训**：锚① 的第一遍 grep 用 `--include="*.ts" --include="*.tsx"`，漏掉了 `electron/resources` 下的 `.md` / `.yaml`——由 Builder Check 指出后才补上（行 19）。能力名的枚举要不限扩展名。

## W2 矩阵

列 = 对象生命周期：**新建**（升级后新建的智能体与任务）/ **存量**（已存在的自定义智能体、升级前建的任务行）/ **builtin 只读**（内置 `general-assistant`）。

| # | 消费点 | 新建 | 存量 | builtin 只读 |
|---|---|---|---|---|
| 1 | `task-tools.ts` 工具定义 / 目录元数据 / `handles` | **改**：增 `update_task`、`cancel_task` | 同左（目录与任务行无关） | 同左 |
| 1b | `task-tools.ts` 未挂靠警示（`create_task` 执行分支内追加，`:1462-1467`；没有独立名单） | **改**：两个新工具的执行分支照同款追加 | 同左 | 同左 |
| 1c | `task-tools.ts` `create_task` 描述 | **改**：补一句「已有任务要改用 `update_task`」（D9） | 存量智能体的 `create_task` 描述随之更新（描述是运行时现读） | 同左 |
| 2 | `task-ipc-bridge.ts` | **改**：`op` 增 `update` / `cancel`，两个请求函数 | — | — |
| 3 | `agent-runner.ts` `routeTaskOpToChild` | **改**：两个 `op` 分派 | — | — |
| 4 | `task/ipc.handlers.ts` `task:update` | **改**：校验主体抽成 `applyTaskUpdate`，处理函数一行转调 | 界面编辑弹窗行为逐字不变 | — |
| 5 | `task/reception.ts` | **不改**：共用函数内部调用；agent 入口经共用函数得到同一道闸 | 存量任务「指派值变化才校验」口径不变 | — |
| 6 | `task/recurrence-rule.ts` | **不改**：复用 | 存量旧编码规则：原样回传不校验、变化才归一（共用函数既有口径） | — |
| 7 | `task/relations.ts` | **不改**：被调用（存在性 + 环检测） | — | — |
| 8 | `task/move.ts` `executeMove` | **不改**：被调用（入队单点） | 升级前的草稿任务被 agent 指派后同样入队 | — |
| 9 | `task/lifecycle.ts` `cancelTask` | **不改**：被调用 | — | — |
| 10 | `task/lifecycle-runs.ts` | **不改**：状态投影单点；agent 通道不直写 `status` | — | — |
| 11 | `task/create-status.ts` | **不改**（注释可补「修改入队走 executeMove」） | — | — |
| 12 | `task/executor.ts` `validateTarget` | **改**：抽成可共用函数，executor 与 agent 入口同调（D11）；executor 行为不变，`targetSessionId` 的归属判据补齐 | — | — |
| 13 | `hub/dispatch-submit.ts`（`pending` 行） | **不改**：这类行在 agent 入口被拒（D7） | — | — |
| 14 | `agent/tools/catalog.ts` | **不改代码**：`ALL_BUILTIN_TOOLS` 64 → 66 自动派生；目录锁测试更新 | — | — |
| 15 | `agent/tools/catalog-entry.ts` | **不改**：两个新工具不是协作机制工具 | — | — |
| 16 | `mandate-warning.ts` | **不改**：文案复用 | — | — |
| 17 | 迁移（新 099，号以合入时为准） | **改**：内置默认工具整列替换 64 → 66 | 对已有库执行后内置助手带上两个工具；新库无害 no-op | 同左 |
| 18 | `general-assistant.yaml` | **改**：两个 ref + `version` 2.7.0 | — | **改**：默认工具带上两个新工具 |
| 19 | `create-agent/references/tool-catalog.md` | **改**：补两行（Builder Check B9） | — | — |
| 20 | `renderer/src/lib/tool-companions.ts` | **不改**（D12）：不给 `update_task` 挂伴随 | 同左 | 同左 |
| 21 | `CapabilityPanel.tsx` `toggleRow` | **不改**：正因取消勾选按整行名单删，才不挂多宿主伴随 | — | — |
| 22 | `AgentCapabilityCard.tsx` | **不改代码** | — | **不改代码**：内置助手能力卡「任务」组多两行（目录派生） |
| 23 | 能力面板（`capability-panel-model` / `capability-helpers`） | **不改代码**：「任务」类目 7 行 → 9 行，两行都不带伴随 | **不改代码、不自动启用**：存量自定义智能体由用户勾选（D8） | 同 22 |
| 24 | preload / `types.d.ts`（界面 IPC） | **不改**：不新增界面通道（`task-op` 是子进程 ↔ 主进程的内部协议，不过 preload） | — | — |
| 25 | `renderer/src/lib/board.ts` `isEditableStatus` | **不改**：界面编辑资格不变（排队中的任务 agent 可全字段改、界面仍锁定——Q-1 已定：保持宽） | — | — |
| 26 | `EditTaskDialog.tsx` | **不改**：走共用函数，行为不变（既有测试为锁）；其补丁不带截止时间 / 分组 / 关系键，agent 入口这四类键的写路径见设计 §7 | — | — |
| 27 | 看板列表 / 详情 / 任务 store | **不改**：刷新口径与 `create_task` 一致（已知限制，设计 §10） | — | — |
| 28 | 回归锁 | **改 / 新增**：见设计 §11 | — | — |
| 29 | e2e（`api.task.update`） | **不改**：经界面通道 | — | — |
| 30 | `/` 命令、`@` 引用（`MentionInput`） | **不改**：工具不是可引用对象 | — | — |
| 31 | 资源库各页签 | **不改**：内置工具不是资源类型 | — | — |
| 32 | 选择器候选（成员编辑 MCP / 技能页签、工作空间配置页、团队附加能力选择器） | **不改**：这些候选不含内置工具；新工具只在工具页签出现（行 23） | — | — |
| 33 | 插件装配面（`plugin:listAssembledTools` 等） | **不改**：内置工具不经插件装配 | — | — |
| 34 | hub 跨节点（`hub/delegation-sync`、`delegation-ports`、`hub:submitRoutedTask`） | **不改**：跨节点行在 agent 入口被拒（D7） | — | — |
| 35 | 系统提示 / `prompt-hints` | **不改**：全仓无 `create_task` 提示文案；引导写在工具描述（行 1c） | — | — |
| 36 | 文档（`AGENTS.md` 架构关键点、`CHANGELOG.md`、关键文档） | **改**：实现时回填 | — | — |

## W3 反查（W1 清单 − 矩阵行）

逐条核对锚① / 锚② 命中，以下几处不在矩阵初稿里，补裁定：

| 命中 | 裁定 |
|---|---|
| `task/lifecycle-runs.ts:1132` `promoteDraftToPending`（`task:update` 的 `routing` 改道消费） | **不改**：抽取时原样带走；agent 通道不传 `routing`，对它是死代码 |
| `hub/ipc.handlers.ts` `hub:submitRoutedTask` → `createTaskFromForm` | **不改**：不经 `task:update` 处理函数 |
| `task/acceptance-policy.ts`（`create_task` 的 `acceptancePolicy` 映射） | **不改**：`update_task` 不收验收方式 |
| `agent/tools/todo-tools.ts:60`（`create_task` 门禁注释提及 `hasPendingUserTodos`） | **不改**：同一道未挂靠软门禁，两个新工具在行 1b 并入 |
| `storage/tasks/state-machine.ts` | **不改**：不增状态边（`assigned → draft` 不开放，D6） |
| `tests/agent/tools/task-tools-context.test.ts`（上下文注入锁） | **改**：`update_task` / `cancel_task` 的 `workspaceId` 同样只取自 `ToolContext` |
| `task/ipc.handlers.ts:183` `assertBoardGroupValid`（分组三重校验） | **不改或抽成叶子**：agent 入口的 `groupId` 校验与它同源（留给实现者，设计 §12） |
| `task/executor.ts` `validateTarget` | 矩阵行 12（Builder Check B3）：抽成可共用函数 |
| `hub/dispatch-submit.ts`（`pending` 行先落库后派发） | 矩阵行 13（Builder Check B1）：跨节点守卫按执行位置判，`pending` 行整体拒绝 |
| `renderer/src/lib/board.ts` `isEditableStatus` | 矩阵行 25（Builder Check 指出「与界面不一致」）：界面不改；差异按 Q-1（已定：保持宽）记录 |
| `EditTaskDialog.tsx:186-202`（补丁字段） | 矩阵行 26（Builder Check B6）：截止时间 / 分组 / 关系键没有弹窗校验可共用，写路径见设计 §7 |
| `CapabilityPanel.tsx` `toggleRow` | 矩阵行 21（Builder Check B4）：不挂多宿主伴随，渲染层零改动 |
| `electron/resources/skills/create-agent/references/tool-catalog.md` | 矩阵行 19（Builder Check B9）：补两行 |

反查差集：以上 13 条均已裁定，无遗留。

## W4 放行门禁

1. `/` 命令类引用入口已逐个裁定？——**是**：矩阵行 30（工具不进 `/` 与 `@`）。
2. 各编辑器的候选列表展示已逐个裁定？——**是**：行 19、23、32（工具页签多两行、速查表补两行；MCP / 技能候选不含工具）。
3. 资源目录各页签的展示态已裁定？——**是**：行 31。
4. 存量对象的改造 / 兼容路径已写明？——**是**：存量自定义智能体不自动启用、由用户勾选（行 23）；存量任务走同一入口（行 5、6、8）；迁移对新库是无害 no-op（行 17）。
5. builtin / 只读对象的管理通道已回答？——**是**：内置助手经迁移 + YAML 版本升级带上默认工具（行 17、18、22）；成员级差异仍走既有 deltas。
6. 状态翻转类：每个状态读取点都已裁定？——**不适用**（非状态翻转类改动；锚③已说明）。
7. 生效层与可见层两层分别有裁定？——**是**：生效层 = 行 1–13（工具定义、桥、主进程入口、共用函数、目标校验）；可见层 = 行 19–23（能力面板、能力卡、速查表）、行 25–27（编辑入口、编辑弹窗、看板）。
8. 验收锚点含至少一个存量对象 + 一个 builtin 只读对象场景？——**是**：设计 §11 隔离真机验收第 7 项（存量自定义智能体）与第 8 项（内置助手）。

## W5 验收回填

待实现后回填（每格填测试名 / 截图 / 日志行号，或显式「待验证」）。
