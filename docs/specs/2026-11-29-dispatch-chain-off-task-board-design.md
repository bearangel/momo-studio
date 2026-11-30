# 2026-11-29 派发链摘出任务看板与协作机制按角色注入设计

> 状态：**已批准**（用户 2026-11-29 审批，原话「没有问题」）。实施计划分三份：P1 生命周期收口 → P2 协作机制按角色注入 → P3 看板摘除，各期独立合入。
> **P1 已实施**（2026-11-29，分支 `feat/dispatch-chain-off-task-board`，代码与用例的首末提交 `496e74d9` … `14fc7078`——含整分支评审后的修复波，其裁定见附录 D「整分支评审修复波」一节；计划 `docs/plans/2026-11-29-dispatch-chain-off-task-board-p1.md`）：覆盖 §5.2 全部（含失败回执修复）、§6 第一行的迁移 089 与 §7 的回归锁 1、2、9、10、12、14；实施期修订见附录 D，实施后带着的已知限制见 §10。**P2 已实施**（2026-11-30，分支 `feat/dispatch-chain-off-task-board-p2`，叠在 P1 分支之上，代码与用例的首末提交 `2dd522ff` … `6a653856`；计划 `docs/plans/2026-11-29-dispatch-chain-off-task-board-p2.md`）：覆盖 §5.3 全部、§5.4、§6 的「Momo 工具清单」（迁移 090，65 → 63）与 §7 的回归锁 5、6、7、8、13，并带上 P1 评审留下的必做项（预加载层类型共享、主 agent 代问的绑卡规则、删除两个验收工具）；另收掉一条 alpha.78 的既有缺口（派发链配额续跑轮缺派发上下文）。实施期修订见附录 E（P2-R1–R21），实施后带着的已知限制见 §10。**主 agent 代问用户时的绑卡规则**（P1 整分支评审 F-R9 的处置）随 P2 落地：只对已停下等决定的链绑卡，在跑或已终态的链落会话级。**P3 已实施**（2026-11-30，分支 `feat/dispatch-chain-off-task-board-p3`，叠在 P2 分支之上，代码与用例的首末提交 `a321870f` … `180588e7`；计划 `docs/plans/2026-11-30-dispatch-chain-off-task-board-p3.md`）：覆盖 §5.5 全部与 §7 的回归锁 3、4；实施期修订见附录 F，三期实施后的已知限制见 §10。**设计三期至此全部落地。**界面改动的事后截图验收留到合并时（跨 4 个组件、以已批准的设计替代前置预览）。
> 前置与被修订的设计：`2026-11-13-task-human-loop-lifecycle-design.md`（§6.9 恢复为现行，措辞随本设计更新）、`2026-11-22-dispatch-scheduling-linearization-design.md`（§5.4 与决议⑥ 甲被本设计取代）、`2026-11-26-autonomous-leader-continuous-reply-design.md`（D15、D22 的「待验收」分支、交接行的「待验收」行被本设计取代）。其余部分不变。
> 触发事件：会话「验收测试1-5」（2026-11-28 19:48 – 11-29 09:04）与「子agent派发上限测试1-1」（2026-11-29 11:23 – 13:26）的实测问题。
> 文中「用户裁定」= 用户在对话里明确决定的（汇总见附录 A）；「设计者裁定」= 设计者替用户做的决定，用户可否决，实施期不得再改。

## 0. 一句话

主 agent 在会话里派发子 agent，**不是看板任务**：看板上看不到它，它没有「待验收」这种状态，子 agent 交回结果这条链就结束。看板只承载用户自己的任务（表单创建、会话里让 agent 代建、其他节点委派）。同时把「协作机制工具」从「能力工具」里分出去：协作机制由平台按运行时角色注入，用户不选、取消不掉，agent 编辑器里不出现。

## 1. 背景与问题

### 1.1 三份设计的演变

| 设计 | 对主 agent 派出的子任务（`origin='dispatch'` 行）怎么说 |
|---|---|
| 11-13 任务生命周期 v2 §6.9 | 属于「编排簿记行」，`auto_accept` 强制 1，**提交即验收通过**，「避免 dispatch 子任务淹没验收面板」 |
| 11-22 调度线性化 §5.4 | 改为：不建用户验收卡，交付后停在 `submitted`，**等队长调 `accept_task` 验收**；为此新增 `accept_task` / `reject_task` |
| 11-26 自主主 agent | 在这个等待态上又加了：周期闭合时「未获验收结论，升级人工」（D15）、针对待验收的收尾提醒（D22 的一支）、交接行「【待验收】…」 |

11-22 决议⑥ 甲写了「看板默认排除 `origin='dispatch'` 行」，但没有落到看板查询上；实际落地的是 11-12 的「来源」多选，缺省「全部」——派发链以只读卡片显示在看板上，卡住的停在「待验收」列。

### 1.2 实测（真实库只读取证，2026-11-29）

- 整库 `tool_calls` 历史上 `accept_task` 0 次调用、`request_adjudication` 0 次调用。
- 两个会话共 16 条派发链停在 `submitted`，全库共 27 条。
- 队长（研发队长，插件 `dev-lead`）自己的话：「我的工具集无此权限，已实测：对『已提交待验收』任务调用 complete_task 返回等待验收错误」。

### 1.3 根因

**协作机制工具被当成了能力工具，靠用户在 agent 的工具清单里勾选。** 四种拿法并存：

| 工具 | 现在怎么到 agent 手里 | 用户没勾的后果 |
|---|---|---|
| `submit_task` / `fail_task` / `request_human` / `complete_task` | 平台恒注入（`spawn-helpers.ts:432-437`，11-19 的补丁） | 没事，但编辑器里的勾选框是摆设 |
| `request_adjudication` / `accept_task` / `reject_task` | 只靠工具清单（迁移 087 只回填了内置 Momo） | 协作断掉 |
| `dispatch:<slug>` / `dispatch_followup` / `wait_chains` | 平台按角色注入（有成员的主 agent） | 没事 |
| `read_task` 等 8 个 | 用户勾（新建 agent 默认勾 5 个只读的） | 没事 |

agent 编辑器把这 15 个全摆在「任务」类里让人勾。于是：队长验收不了；子 agent 被禁止直接问用户、报错又让它用那个它没有的 `request_adjudication`——卡住了谁都问不了。

## 2. 用户的模型（已确认）

1. **看板上的任务只有三个来源，都是用户的任务**：用户用表单创建；用户在会话里让 agent 代建（agent 只是代笔）；其他节点委派。
2. **主 agent 在会话里派发子 agent，不走任务看板。** 子 agent 是主 agent 的手脚：派出去、执行、把结果交回主 agent，这件事就结束。
3. **「验收」只存在于用户的任务上**——用户是发起人，所以由用户验收。节点委派的验收与提问路由沿用 11-13 §8.6（hub 裁决）。
4. 子 agent 干到一半拿不定主意，**回头问主 agent**（保留）。

## 3. 目标、非目标、反目标

**目标**

1. 看板上不出现任何状态的派发链；看板来源里不再有「编排任务」。
2. 任何地方都看不到派发链处于「待验收」：子 agent 交回结果，链随即是 `completed`。
3. 用户自定义 agent、组建团队时，不需要为协作配置任何工具；工具清单怎么配都不会弄坏多 agent 执行。
4. 删除 `accept_task` / `reject_task`；主 agent 对子 agent 结果不满意的唯一返工通道是 `dispatch_followup`。

**非目标（明确不做）**

- 对话周期硬超时（60 分钟墙钟）与模型流空闲超时（120 秒）——另行讨论。
- 跨节点的「主 agent → 子 agent」派发。跨节点只有任务委派这一种形态。
- 「这个 agent 执行任务时能不能提问」一类行为开关。
- 把派发链搬出 `tasks` 表（见 §4）。
- hub 协议、平行草稿、主从/平行组的授权规则。
- 历史数据回填：历史回执行、交接行照常渲染，不改写。

**反目标（做成了也算失败）**

- 看板上出现派发链的任何状态（包括「执行中」「已返回」）。
- 任何观察者（事件流、行快照、界面）看得到派发链处于 `submitted`。
- 用户为了协作去勾任何工具。
- 并发闸门、崩溃恢复与启动对账、追问链（followup）、泳道归属、心跳判死的行为发生变化。

## 4. 方案取舍

| 方案 | 内容 | 结论 |
|---|---|---|
| **做法一（采用）** | 派发链保留为 `tasks` 表里的内部执行记录（`origin='dispatch'`），从看板与看板流程里摘出去 | 用户选定 |
| 做法二 | 派发链搬出 `tasks` 表：独立链表 + 独立执行通道 | 放弃：等于重做一遍执行账本，并把 2.0「一切皆任务」的执行模型劈成两条轨道；工作量数倍、回归风险大 |
| 只藏不拆 | 看板隐藏派发链，但保留队长验收 | 放弃：与用户模型直接冲突 |
| 纯内存 | 派发链不落库 | 放弃：丢掉崩溃恢复，账本当初就是为它才加的 |

**采用做法一的理由**：用户的要求是「看板上看不到、不走看板的流程」，两者都不需要动执行模型。`tasks` 表里的一行之于派发链，等同于「ephemeral task」之于一轮普通聊天——是执行记录，不是看板任务（v2.0 设计：用户发普通消息 → 视为 ephemeral task，不显示在看板）。代价是隔离靠代码与回归锁维持而非表结构，故 §7 配了专项锁。

## 5. 设计

### 5.1 两个概念

- **看板任务**：用户看得见、归用户的任务。`tasks.origin ∈ {'user', 'peer_draft'}`。走完整任务生命周期，包括两段式验收、人工请求、看板卡片的全部操作。
- **内部执行记录**：运行时为了驱动一次 agent 执行而落的行。今天有两类：普通聊天的 ephemeral task（不落 `tasks` 表）与派发链（`origin='dispatch'`，落表）。**派发链属于这一类。** 它落表是因为并发闸门、心跳判死、启动对账、追问链、消息归属都靠这一行——这些全部不动。

### 5.2 派发链的生命周期

**行状态集**（任务行）：`assigned`（排队）→ `in_progress`（执行中）→ `completed` / `failed` / `cancelled`；中途可进 `waiting_human`（等主 agent 决定，或队长代问用户后等用户答复）与 `paused`（用户暂停）。run 的成功终态沿用状态机既有的 `accepted`。**「待验收」不可见**：提交与自动验收在同一个事务内完成（见下表第一行），`submitted` 只存在于事务内部。

**界面状态词**（子 agent 条目 / 链卡）：排队 → 执行中 →（等待裁决）→ 已返回 / 失败 / 已中断。

| 改动点 | 位置 | 改法 |
|---|---|---|
| 派发链落定 completed | `electron/src/main/task/lifecycle-runs.ts`（任务 / run 状态的唯一写者） | 新增服务函数：要求活动 run 在 `running`，在**同一个事务**里走完两步——任务行 `in_progress → submitted → completed`、run `running → submitted → accepted`（全部是状态机既有的合法边，状态机与它的回归锁不改），写 `deliverable_json`（摘要 = 回执正文前 200 字）与 `submitted_at` / `accepted_at`；**不建任何 `human_requests` 行**；**只发最终事件** `task:runChanged(accepted)`，不发 `submitted` 事件 |
| 账本投影 | `electron/src/main/agent/dispatch-task-ledger.ts` `ledgerSettleDispatch` | `outcome === 'completed'` 改调上述函数（今天调 `submitRun`）。`row.status === 'submitted'` 的幂等闸（376–380）改为不变量违例：记 warn 后按终态处理 |
| 工具侧提交 | `electron/src/main/task/lifecycle-runs.ts` `submitRun` | 派发来源在入口直接转上述落定函数（P1 过渡期子 agent 仍看得到 `submit_task`；P2 起对子 agent 不可见，此分支保留作纵深防御） |
| followup 复位 | `electron/src/main/agent/agent-runner.ts:856-875`、`dispatch-task-ledger.ts` 的 followup 分支 | 不再需要处理 `submitted` 的派发行（迁移后不存在）。对 `completed` 行的 followup 复活走既有 `authoritativeReset`，不变 |
| 周期判定 | `electron/src/main/agent/cycle-guard.ts` | `UndecidedChainState` 去掉 `'submitted'`。「未表态」只剩在途、等主 agent 裁决、等用户答复三类 |
| 周期闭合登记 | `electron/src/main/agent/cycle-lifecycle.ts`（b0 未决链收口登记） | 去掉针对已提交链的「周期硬超时未表态，升级人工」；等裁决 / 等答复链的登记不变 |
| 汇总卡 | `electron/src/main/agent/cycle-summary.ts` | 判定类别去掉「验收 / 驳回 / 升级人工（已提交）」，改为已返回 / 失败 / 已中断（随周期结束被中止的等待链单列） |
| 收尾提醒 | `router-service.ts`（D22 实现） | 去掉「已提交待验收」这一支；「等它裁决」「等用户答复但没登记问题包」两支不变 |
| 交接行 | `router-service.ts:2988-2992`、`receipt-meta.ts`、`receipt-delivery.ts` | 不再生产「【待验收】」行与 `state:'submitted'` 标记；**读取与渲染路径保留**（历史行）。「【需裁决】」两行不变 |
| 会话列表注意态 | `electron/src/main/task/human.ipc.handlers.ts:144`、`renderer/src/ipc/types.d.ts:732`、`renderer/src/components/layout/RoomList.tsx:96` | 去掉派发链已提交的标记 `dispatchSubmitted` 及其「验收中」注意态。`MiddlePanel` 的「交付等待裁决」提示属于用户任务的验收，**不动**（设计稿初版误把它列在这里，写计划时更正） |
| 终态文案 | `renderer/src/lib/sub-agent-entry.ts` `TERMINAL_VISUAL` | `completed`：「已验收」→「已返回」 |

**回执**：链落定即落回执行并投递（不变）。完成回执的尾部指引（`router-service.ts:2710-2717`）去掉「等待你验收：通过用 accept_task…打回用 reject_task…」；可保留一句追问提示（`dispatch_followup`）。失败 / 已被停止回执的尾部不变。**顺带修一个既有缺陷**：子 agent 在回合内调用了 `fail_task`（run 已落 `failed`）但终文非空时，回合末的回执仍按 `completed` 投递（`runtime-entry.ts:2770-2776` 只看终文）——队长会收到「已完成」。本期改为：回合内调用过 `fail_task` → 回执按 `failed` 投递。

**不变的部分**：`needs_input`（子 agent 请求裁决）的路由——run 与任务行进 `waiting_human`、不建 `human_requests`、统一回执「待你裁决」、队长拍板后 `dispatch_followup` 续轮；队长代问用户（`request_human` 带 `relatedTaskId`）后该链等用户答复；配额续跑；并发闸门的排队与补位；心跳判死与启动对账。

### 5.3 协作机制与能力

**能力**：agent 能对世界做什么（文件、Shell、浏览器、MCP、记忆、建看板任务…）。用户选，存在 agent 定义的三层能力清单里。

**协作机制**：agent 在协作里扮演某个角色必须有的工具。平台在**每一轮运行**里按角色决定模型能看到哪些；用户不选、取消不掉、编辑器里不出现。

| 角色 | 判定依据（平台在本轮开头已知的事实） | 模型可见的机制工具 |
|---|---|---|
| 队长 | 当前会话有成员，且它是会话的 leader（现有 `getSessionDispatchScope` 非空） | `dispatch:<成员>` × 本会话成员、`dispatch_followup`、`wait_chains`、`request_human`（代问用户） |
| 子 agent | 本轮带 `dispatchContext`（主 agent 派出的链） | `request_adjudication`（问队长）、`fail_task`（报告失败） |
| 执行者 | 这个 runtime 是为执行一条看板任务而启动的（`origin ∈ {'user','peer_draft'}`；含跨节点承接行），且该任务的活动 run 处于 `running` 或 `waiting_human` | `submit_task`（交付给验收人）、`fail_task`、`request_human`（提问） |
| 普通聊天 | 以上都不是 | 无 |

**叠加规则**：取并集。队长同时执行一条看板任务时两套都有。一轮运行只会是「子 agent」或「执行者」之一。

「执行者」按 **runtime 的运行期**判定，不按单回合。回合级的任务标识只在开场回合携带（`runtime-init.ts:54`），人工答复、用户追问、回执叫起这些回合都不带——按回合判会让执行者在答复之后拿不到 `submit_task`。所以判据是「这个 runtime 为哪条任务而启动、该任务是否仍在执行」，开场、答复后、被叫起的回合一视同仁；任务提交（run 进入 `submitted` 等验收）之后，同一 runtime 里的新回合就是普通聊天。

**授权面与可见面分开**（沿用 `dispatch:*` 的「注入即授权」先例）：

- 授权面在 spawn 定型：`spawn-helpers.ts:432-437` 的恒注入名单（4 个）换成机制工具全集（`submit_task`、`fail_task`、`request_human`、`request_adjudication`），并入 `allowedTools`。
- 可见面逐轮决定：在 `runtime-entry.ts` `runChatLoop` 组装本轮工具处（编排工具今天就在这一层逐轮注入，1032–1055）按上表过滤。
- 纵深防御：机制工具的执行体校验本轮角色，不在角色内的调用一律人话拒绝、零副作用（`request_human` 与 `request_adjudication` 今天已有类似的门）。

**子 agent 交回结果不需要工具**：回合正常结束即交回——走既有路径（终文非空 → 回执 `completed` → `ledgerSettleDispatch(completed)`）。`submit_task` / `complete_task` 对子 agent 不可见；模型若仍调用，得到「本链无需提交：回合结束即交回」，不改任何状态。终文为空且未调工具的回合按既有规则记失败（不变）。

**提示词按角色**：

| 位置 | 改法 |
|---|---|
| `runtime-entry.ts` `buildTurnReconcileNotice`（329–345）及其镜像 `renderer/src/lib/turn-reconcile.ts` | 三选一措辞按角色给出：执行者保留「调用 submit_task 交付验收」；子 agent 改为「已完成：如实更新待办，用最后一条回复交回结果；拿不定主意用 request_adjudication 问主 agent；无法完成用 fail_task」。两份镜像与正则锁同步 |
| `builtin-tools.ts:162` `reply_segment` 描述 | 去掉「任务交付请用 submit_task」 |
| `prompt-hints.ts:87`（队长提示） | 改为「子 agent 交回的结果由你判断是否可用；需要返工或追问，用 dispatch_followup(taskId, …)」 |
| `dispatch-wait.ts:214`、`1238-1252`、`1427` | 去掉「该子 agent 提交后需要你验收」与 `accept_task` / `reject_task` 字样 |
| 子 agent 的派发简报（runtime 的子 agent 侧提示） | 明示「做完即结束回合，你的最后一条回复就是交回的结果」 |

**删除的工具**：`accept_task` / `reject_task`（`task-tools.ts` 的定义、`assertAcceptanceAuthority`、execute 分支；目录、迁移冻结名单、内置 YAML 同步）。用户任务 的验收只走验收卡（本地）与 hub `task.accept` / `task.reject`（跨节点），不经 agent 工具。

**目录分层**：`ToolCatalogEntry` 增一个层字段（能力 / 机制），`TASK_CATALOG_META` 里 `submit_task`、`complete_task`、`fail_task`、`request_human`、`request_adjudication` 标为机制。`ALL_BUILTIN_TOOLS` 与 `SAFE_MINIMUM_TOOLS` 的派生方式不变（注册表全集仍是已知工具名的来源）。给编辑器的 `tools:getCatalog`（`electron/src/main/agent/ipc.handlers.ts:345`）**排除机制工具**——勾选列表里不再出现。工具选择面板底部加一行说明：「派发、追问、交回结果、提问、报告失败由平台按角色自动提供，无需配置」。

**能力合并层**：`mergeCapabilities` 的结果剔除机制工具名——存量定义的清单里有没有它们都一样。

**「任务」类里剩下的能力**：「在看板上建任务」（`create_task` + `list_delegation_targets` 在勾选列表里显示为一项，落库仍是两个引用）与 6 个只读查询（`read_task`、`read_task_history`、`read_task_progress`、`list_tasks`、`list_task_groups`、`list_workgroups`）。

### 5.4 跨节点委派与单 agent

跨节点只有「任务委派」：发起方是用户（或替用户建任务的 agent，用到能力「在看板上建任务」），验收人是发起节点的用户（主从组与平行组皆然，11-13 §8.6）。没有跨节点的主 → 子派发。

| 场景 | 角色 | 机制工具 |
|---|---|---|
| 执行节点，目标是单个 agent | 平台建任务执行会话、以任务书开场；runtime 为执行这条看板任务而启动 → 执行者 | `submit_task`、`fail_task`、`request_human` |
| 执行节点，目标是一个团队 | 多成员会话；队长 = 执行者 ∪ 队长 | 队长：两套并集；成员被派出时 = 子 agent |
| 发起节点 | 用户的看板任务（`delegation_role='out'`） | 不涉及机制工具 |

提问与验收送给谁由任务的委派信息决定，hub 裁决（主从组：两边都可答，先答生效；平行组：仅执行节点所有者可答）。agent 只管调用 `request_human`。执行节点承接行的兜底自动提交（`autoSubmitWorkerTaskProduct`）不变——它们是看板任务。

**单 agent（本地）**：与用户单聊 → 普通聊天，无机制工具；被指派看板任务 → 执行者；替用户建任务 → 用能力。同一个 agent 上一轮单聊什么都没有、下一轮跑看板任务自动就有——**注入跟着运行走，不跟着 agent 定义走**。

### 5.5 看板摘除派发链

界面今天只有**一个**任务 store（`renderer/src/stores/task.store.ts`），看板与会话（`RunPanel`、`AgentReplyGroup`、`MessageList`、`RightDock`）读的是同一份数据。所以不能在查询里简单排除派发链，否则会话里的链卡会跟着消失。

| 改动点 | 改法 |
|---|---|
| 数据源 | `task.store.load` 改为并行两查后合并进同一个 `tasks` 数组（会话消费方零改动）：① 看板查询——恒带来源过滤 `origin ∈ {'user','peer_draft'}`，`limit 500`；② 派发链查询——`origin = 'dispatch'`，`limit 500`。两个窗口互不挤占（今天派发行已多于用户行，共用窗口会把用户较早的任务挤出看板） |
| 看板读取面 | 新增派生选择器（按 `origin !== 'dispatch'` 过滤）；看板组件（`TaskBoardView`、`useGroupActions`、`GroupManageList`、`TaskSidebarPanel` 的计数）改读它（`TaskSidebarPanel` 若有依赖 store 的计数，一并改）。`TaskDetailPanel` 按 id 直查不变 |
| 看板自己的查询 | `TaskBoardView.tsx:207`（归档计数）与 `ArchivePanel.tsx:77,266` 补来源过滤 |
| 来源筛选 | `renderer/src/lib/board.ts` 的 `TASK_ORIGINS` 去掉 `'dispatch'`，只剩「用户任务」「平行草稿」；「全部」= 两种。持久化偏好里含 `'dispatch'` 的旧值读时剔除。`TaskOrigin` 类型不变（主进程内部查询与链查询仍用） |
| 卡片与详情 | 删除 `BoardCard.tsx`（122、146、276）与 `TaskDetailPanel.tsx:337` 的派发分支（「编排」徽标、只读态）；`TaskBoardView.tsx:245-254` 的并发计数过滤可简化 |
| 写守卫 | `electron/src/main/task/ipc.handlers.ts` `assertNotDispatchRow` 保留（纵深防御） |
| 看板「待验收」列 | 保留——那是用户任务的两段式验收 |

### 5.6 不变的部分（清单）

派发不等待与回执投递队列；供应商并发闸门（排队、位次、补位、配额续跑让位）；周期锚点与空闲边沿闭合；心跳判死；启动对账；泳道归属与 `messages.task_id`；`needs_input` 裁决路由；看板任务的两段式验收、打回返工、人工请求面板、跨节点协议。

## 6. 迁移

| 迁移 | 内容 | 约束 |
|---|---|---|
| 存量派发链收口（一次性数据迁移） | `origin='dispatch' AND status='submitted'` 的任务行 → `completed`（`completed_at` 取 `submitted_at`，缺则当前时间）；这些任务的 `status='submitted'` 的 run → `accepted`（状态机的成功终态） | 按集合写、幂等；重复执行不变。今天 27 条，以执行时为准。迁移是裸 SQL，不经状态机（082 先例） |
| Momo 工具清单 | 照 087 先例新增迁移整列替换为 catalog 全集（去掉两个验收工具）；`electron/resources/agents/general-assistant.yaml` 的 `defaultTools` 同步；074 系冻结名单测试指向新迁移 | 旧迁移不改 |
| 其余存量定义里的机制工具引用 | 不清。读侧剔除（§5.3 能力合并层） | 已删除的两个验收工具是唯一例外（会触发「引用了已下线工具」的启动告警），由上一行处理 |
| 历史消息 | 不回填、不改写。「【待验收】」交接行与 `state:'submitted'` 标记的历史回执行照常渲染 | — |

迁移编号接 088 之后。实施前备份真实库（沿用 `.pre-<特性>-<时间戳>.bak` 做法）。

## 7. 测试与回归锁（先红后绿；遵守 `momo-test-rules` 的保真度规则）

1. **派发链落定即完成**：子 agent 交回 → 任务行 `completed`、run `accepted`；事件流里没有 `submitted` 事件，调用前后的行快照是 `in_progress`/`running` → `completed`/`accepted`；无 `human_requests` 行。
2. **「待验收」不可见**（不变量锁）：`ledgerSettleDispatch`、followup 复位、启动对账、并发闸门各入口，对 `origin='dispatch'` 行都不留下可观测的 `submitted`（事务外读不到、事件不发）。
3. **看板永不含派发链**：store 的看板查询恒带来源过滤；派生选择器在任意数据下不含 `origin='dispatch'`；来源筛选无「编排任务」；旧持久化偏好含 `'dispatch'` 时被剔除。
4. **会话消费方不退化**：合并后的 `tasks` 仍含派发链，`MessageList` / `RunPanel` / `AgentReplyGroup` 按 taskId 反查链的既有测试照旧。
5. **角色注入矩阵**（工具清单为空的自定义 agent 夹具）：被派出 → 可见面含 `request_adjudication`、`fail_task`，不含 `submit_task`、`request_human`；执行看板任务 → 含 `submit_task`、`fail_task`、`request_human`；单聊 → 四者皆无；队长会话 → 含 `dispatch:*`、`dispatch_followup`、`wait_chains`、`request_human`。执行者在开场回合、人工答复后的回合、被叫起的回合里工具集相同；任务提交后的回合里不再有它们。
6. **角色叠加**：队长同时执行看板任务 → 两套并集。
7. **越权拒绝**：单聊回合里调用 `request_human`、子 agent 回合里调用 `submit_task` → 人话拒绝、零副作用。
8. **编辑器目录**不含机制工具；`ALL_BUILTIN_TOOLS` 不含 `accept_task` / `reject_task`；Momo 清单迁移后与冻结名单相等。
9. **收口路径**：收尾提醒与交接行不再有待验收分支（等裁决、等用户答复两支的既有锁保留）；周期判定不再把任何派发链当作「已提交」。
10. **迁移幂等**：存量 `submitted` 派发行迁移后为 `completed`、其 run 为 `accepted`；重复执行不变。
11. **文案锁**：回执尾部、队长提示、收尾核对提示里不出现 `accept_task` / `reject_task`；`buildTurnReconcileNotice` 与 renderer 镜像逐字同步（既有正则锁改写）。
12. **历史兼容**：「【待验收】」前缀的历史交接行与带 `state:'submitted'` 标记的历史回执行仍按原样渲染。
13. **跨节点**：执行节点单 agent 承接行的回合可见 `submit_task` / `fail_task` / `request_human`（在既有委派测试上补断言）；平行草稿的安排 / 拒收不受影响。
14. **失败回执**：子 agent 回合内调用 `fail_task` 且终文非空 → 回执状态 `failed`、链落 `failed`（既有缺陷的修复锁，先红后绿）。

受影响的存量测试约 50 个文件（引用 `accept_task` / `reject_task` 的 21 个、`waiting_leader` / 「等待裁决」的 20 个、`dispatchSubmitted` / 「编排任务」/ `TASK_ORIGINS` 的 6 个、`request_adjudication` 的 4 个，另有「待验收」相关）。逐个判断是改断言还是删除；**禁止为了让测试通过而保留已被取代的行为**。

## 8. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 模型习惯：子 agent 仍想「提交」 | 工具不可见；若幻觉调用，得到明确的人话指引且零副作用；派发简报明示「做完即结束回合」 |
| 终文为空的回合被判失败 | 既有规则，不变；记入已知限制 |
| 数据源拆分后会话消费方查不到较早的链 | 派发链查询窗口与今天等量（500）；回归锁 4 |
| 迁移把 27 条改成已完成，其中可能有队长并不满意的 | 它们的回执已在会话里；队长或用户随时可 `dispatch_followup`（终态行可复活） |
| 隔离靠回归锁而非表结构，将来被再次耦合 | 锁 2、3 写成不变量锁并在 `AGENTS.md` 研发红线里点名 |
| 测试面大 | 三期分别合入（§9），每期独立全绿 |

## 9. 实施切分建议（供实施计划细化）

| 期 | 内容 | 对应回归锁 |
|---|---|---|
| P1 生命周期收口 | §5.2 全部（含失败回执修复）+ 存量派发链迁移 + 回执尾部文案 | 1、2、9、10、12、14 |
| P2 协作机制按角色注入 | §5.3 全部（含提示词）+ §5.4 + 删除验收工具 + Momo 清单迁移 + 编辑器目录与说明行 | 5、6、7、8、11、13 |
| P3 看板摘除 | §5.5 全部 + 终态文案「已返回」 | 3、4 |

各期独立可验收、可独立合入。P1 与 P3 之间看板会短暂显示派发链的其它状态（执行中 / 已返回），可接受。

## 10. 已知限制（三期实施后，2026-11-30）

三期合入后带着的已知限制。都不破坏 §3 的反目标——没有任何路径让派发链停在 `submitted`（迁移中断的瞬态除外，下次启动自愈）、没有任何观察者看得到它处于 `submitted`（迁移 089 已清掉存量）。

- **子 agent 终文为空且未调工具的回合按失败落定**（既有规则，未改）：回执状态的判定序是「调过 `request_adjudication` → `needs_input`；调过 `fail_task` 或提前中止 → `failed`；终文非空 → `completed`；其余 → `failed`」（`electron/src/main/agent/dispatch-reply-status.ts`）。子 agent 把结果只留在工具调用里、没有最后一条回复时，主 agent 收到的是失败而不是完成。
- **泳道相位的 `submitted` 分支对派发链已不可达，但代码还在**：主进程 `deriveLanePhase` 的 `case 'submitted'` 与界面镜像 `STATUS_TO_LANE_PHASE.submitted` 留给 P3（附录 D 的 Ruling P3）。它们仍服务用户任务的验收单，不能当作死代码删除。**三期已全部落地，结案（附录 F）**：P3 不动这两个分支——它们对派发链不可达，但仍服务用户任务的验收单。
- **迁移运行器不包事务**（既有行为，非本设计引入）：迁移 089 的两条 UPDATE 之间若中断（先 `task_runs` 后 `tasks`），会留下 run 已 `accepted`、任务行仍 `submitted`、版本未登记的中间态；下次启动重跑后终态一致——两段 UPDATE 的 WHERE 都钉住 `submitted`，重放只补剩下的那一半。
- **链完成时任务上仍有未决的提问 / 授权卡 → 改绑会话级、链照常完成**（整分支评审 F-R2，取代附录 D 的 Ruling T2-R3）：完成回执到达时任务上还挂着未决的非验收人工请求——只绑 task 的插件 `tool_gate` 行，或绑在本 run / 旧 run 上的提问、授权卡（追问轮里上一轮 run 上那张没答复的问题卡就是这种）——不再把链转去 `waiting_human`。`completeDispatchChain` 在落定的**同一事务**里把这些请求改绑为会话级（`task_id` / `run_id` 置空、仍 `pending`），链落 `completed`；用户的答复因 `task_id` 为空而恒 live，照常送达主 agent，由主 agent 决定是否 `dispatch_followup`。已知瑕疵：卡片上的链 chip 会 stale 到面板下次刷新（不发 `human:changed`——请求仍在同一会话、仍 `pending`）。此前的形态（转 `waiting_human`）看着可恢复，第二跳其实很糟：主 agent 收到的是「已完成」回执而链卡显示「等待答复」；用户答复后 run 被翻回 `running` 却没有子 agent 在跑——被并发闸门的库口径数成在跑、占该供应商一个名额，约 15 分钟后被孤儿扫描标成 `interrupted` 并落一条「可续派」里程碑；一直不答复则永久等待、子 agent runtime 常驻、会话不可删除。

- **配额续跑的派发链，结果回不到队长**（alpha.78 配额续跑链的既有缺口，P2 评审发现）：配额失败当轮的 `task_reply(failed)` 已把链在队长侧（dispatch-registry）落定为 `done`，续跑轮的终态回执在 `registry.settle` 处被幂等跳过、不投递——P2 做到的是续跑轮恢复子 agent 的角色与 `fail_task` 通道、账本按真实状态落定（`resumeTask` 为派发行补 `dispatchContext`），队长侧的视角仍停在配额失败那一刻。续跑结果如何回到队长（重新登记链 / 账本落定时补投递）需另定设计方向（附录 E 的 P2-R8）。
- **配额续跑轮关闭裁决通道**（P2-R17）：续跑轮不向模型展示 `request_adjudication`、不注入裁决信号；幻觉调用得到「裁决通道已关闭」的人话说明。理由同上——受理了会让链静默挂在 `waiting_human` 而队长永远不会被叫起。代价：续跑轮的子 agent 拿不定主意时只能自行决断或 `fail_task`。
- **续跑轮的断点定位可能命中队长自己的顶层流**（读码推断，未实证）：`resolveBreakpointStreamId` 只看 `parent_stream_session_id IS NULL` 的流，而派发行的执行会话就是队长的会话、子 agent 的流是嵌套行——生产里若队长的最近一条顶层流处于中断态，`rebuildTurn` 会把队长的回合喂给子 agent；队长正在回合中则 `resumeTask` 抛「已被另一活跃流占用」、executor 随即把链落 `failed`。既有用例把子 agent 的流种成顶层流，不是生产形态。修法方向：派发行按 `messages.task_id` 定位自己的流。
- **续跑轮不带 `tool_stream_session_id`**（未持久化在任务行上）：续跑轮不会嵌套渲染在原派发气泡下，且按队长会话的顶层回合跑、会拉队长会话的历史。
- **代问绑卡按被问的任务判，不按调用者角色判**（P2-R19，整分支评审 I-1 订正）：只有调用者自己的看板任务、或已停下等决定（`waiting_human` / `paused`）的任务才绑问题卡；别人的在跑任务与在跑的派发链落会话级——链继续跑、交回照常落定，问题卡是会话级的，答复只回到主 agent。初版按「调用者带执行者角色」判，而团队目标看板任务里的队长必然同时是执行者（未指派 + 队长接待，§5.3 第 131 行、§5.4 第 168 行的预期形态），规则在这种形态下失效——队长对在跑的链代问仍会把链挂起（F-R9 的僵尸链可达），纯执行者的自动绑定会落到会话里更新的在跑链上。订正后两者的用例在 `tests/agent/adjudication-tool.test.ts` 4i–4k。仍成立的限制：已停下等决定的链被代问、用户答复后 `resumeFromWaiting` 把 run 翻回 `running`，若队长不 `dispatch_followup` 则挂到周期闭合或孤儿扫描（AL-R35 既有路径，P2 未改）；跨节点团队任务里绑到链的提问不上行（`remote-intervene-bridge` 对 `delegationId` 为空的行直接返回，既有的桥行为）。
- **「子 agent + 执行者」叠加的边角**：看板任务恰好指派给某个成员、队长又派出它时，该回合同时带两个角色，可见面是两套并集（设计 §5.3 写的是「之一」）；`request_human` 对带子 agent 角色的回合一律拒绝，不受叠加影响。

- **hub 远程视图仍列派发链**（跨节点面，未改）：`electron/src/main/hub/view-server.ts` 的任务列表不带来源过滤——远端看本机任务时仍含派发链，`TASKS_LIMIT` 窗口继续被挤占。设计 §5.5 只管本地看板界面；协议面的收窄需另定。
- **会话列表的「执行中」信号按会话里有无在跑任务计、不看来源**：有派发链在跑的会话仍显示执行中（保留——会话确实在执行）。
- **四处 `load(workspaceId)` 不带来源筛选**：看板的 `refreshTasks`（外派终态推送）、归档面板恢复整组后的重拉、`useGroupActions` 的归档 / 取消归档 / 删除组——都会绕开用户的来源筛选重拉全部非派发任务，直到下次轮询按筛选再拉（既有行为，未改）。同理，归档视图、归档面板、侧栏归档计数从不尊重用户的来源筛选。
- **agent 工具 `list_tasks` 仍把派发链当任务列出**：agent 面不是界面；设计 §5.3 保留只读查询。是否收窄待裁定。
- **用户手输 `#T-xxx` 引用一条链不受 `#` 菜单过滤限制**：菜单只是不列出；手输仍可成 pill。
- **`task.store.load` 没有 await 后的工作区复核**（既有缺口，P3 略微放大了在途窗口——从 1 次 IPC 变成 2 次并行里较慢的那个）：快速切换工作区时，旧工作区的结果可能覆盖新工作区的任务，下次 5 秒轮询自愈。补法是一行 `get().currentWorkspaceId === workspaceId` 再 `set`。
- **存量已归档的派发行在 P3 后不可见、不可恢复**：`task:archive` / `task:unarchive` 对派发行的豁免保留（主进程逻辑零改动），而归档视图 / 面板 / 计数都滤掉了派发行——这些行从此没有界面入口。是否收紧豁免另定。
- **派发查询的 500 窗口之外的链行**：会话侧链集合对账失效时，`MessageList` 会把链行当顶层行渲染（既有窗口语义；P3 把阈值从「混合 500」放宽到「派发 500」，是改善）。
**已知数据形态（不在本计划范围）**：真实库里既有的 25 条已完成派发行中有 21 条缺 `completed_at` / `accepted_at`——生命周期 v2 之前的历史数据，迁移 081 未回填。迁移 089 只收口停在 `submitted` 的行，不碰它们。

## 附录 A：决策记录

| # | 决定 | 谁定的 |
|---|---|---|
| U1 | 看板任务来源三种：表单、会话里让 agent 代建、其他节点委派；都是用户的任务 | 用户裁定 |
| U2 | 主 agent 派发子 agent 不走任务看板；看板上看不到，没有「待验收」 | 用户裁定 |
| U3 | 「验收」只在用户的任务上；节点委派的验收与提问路由沿用 11-13 §8.6 | 用户裁定 |
| U4 | 子 agent 拿不定主意回头问主 agent（保留） | 用户裁定 |
| U5 | 平行草稿（节点委派）保留，是多节点协作的必要功能 | 用户裁定 |
| U6 | 做法一：派发链保留为内部执行记录，不做独立链表 | 用户裁定 |
| U7 | 协作机制按角色注入，用户不选、取消不掉 | 用户裁定 |
| U8 | 协作机制工具不进工具列表，不提供勾选 | 用户裁定 |
| U9 | 跨节点只有任务委派，不做跨节点主 → 子派发 | 用户裁定 |
| U10 | 删除 `accept_task` / `reject_task`；`dispatch_followup` 是唯一返工通道；存量 27 条改为已完成 | 用户裁定（复述确认「其他没有问题」） |
| D1 | 派发链落定 =「提交 + 自动验收」两步在**同一事务**内走完（即 11-13 §6.9 的「提交即验收通过」），只发最终事件；不新增状态机的边、不新增 run 状态 | 设计者裁定：评审者指出 run 没有成功终态 `completed`（只有 `accepted`），且 `in_progress → completed` 是被回归锁守着的非法边。复用既有合法边零风险；原子化加只发最终事件让「待验收」不可见 |
| D2 | 授权面在 spawn 并入机制工具全集，可见面逐轮按角色过滤 | 设计者裁定：角色在本轮开头才完全确定，spawn 时无法一次定型；沿用 `dispatch:*` 先例 |
| D3 | 子 agent 不可见 `submit_task` / `complete_task`，回合结束即交回 | 设计者裁定：贴合「子 agent 那一侧只管执行和交回结果」；插件技能里没有要求调提交工具的指示（已查 `~/.momo-studio/skills`） |
| D4 | `waiting_leader` 的文案维持「等待裁决」 | 设计者裁定：它是设计里对「子 agent 请队长拍板」的既定用词（【需裁决】、待你裁决），去掉「待验收」后已无歧义。用户若想要「等主 agent 决定」可一字改 |
| D5 | `completed` 的界面文案「已验收」→「已返回」 | 设计者裁定 |
| D6 | 「在看板上建任务」在勾选列表里显示为一项（两个引用） | 设计者裁定：`create_task` 离开 `list_delegation_targets` 无法指派，分开勾是陷阱 |
| D7 | 看板与派发链分两个查询、合并进同一个 store 数组 | 设计者裁定：会话消费方零改动；两个 500 窗口互不挤占 |
| D8 | 存量定义里的机制工具引用不清、读侧剔除；Momo 的两个验收工具例外（新迁移整列替换） | 设计者裁定：照 087 先例，旧迁移不改 |
| D11 | 「执行者」按 runtime 运行期判定，不按单回合 | 设计者裁定（评审者指出）：回合级任务标识只在开场回合携带，按回合判会让执行者在人工答复之后拿不到 `submit_task` |
| D12 | 本期顺带修「子 agent 调 `fail_task` 后回执仍是 completed」的既有缺陷 | 设计者裁定（评审者指出）：本设计把 `fail_task` 定为子 agent 的失败通道，回执却报完成则该通道形同虚设；改动小（回合末回执状态判定 + 一条锁） |
| D13 | `submitRun` 对派发来源在入口直接转落定函数（写 P1 计划时补） | 设计者裁定：P1 期间子 agent 仍看得到 `submit_task`（隐藏是 P2），只改账本投影的话子 agent 一调提交链又会停在待验收 |
| D14 | 终态文案「已返回」从 P3 提前到 P1（写 P1 计划时补） | 设计者裁定：P1 合入后链直接完成，条目若仍显示「已验收」会误导 |

## 附录 B：改动坐标（供计划者核对；以读码为准）

**主进程**

- `electron/src/main/task/lifecycle-runs.ts`：`submitRun`（564–633）不再被派发链调用；新增落定服务函数（提交 + 自动验收同事务）
- `electron/src/main/agent/dispatch-task-ledger.ts`：`ledgerSettleDispatch`（323–462）
- `electron/src/main/agent/router-service.ts`：回执尾部（2710–2717）、交接行（2988–2992）、收尾提醒实现
- `electron/src/main/agent/cycle-guard.ts`（31、134–135、157–158）、`cycle-lifecycle.ts`（b0）、`cycle-summary.ts`（193）
- `electron/src/main/agent/receipt-meta.ts`（128、168）、`receipt-delivery.ts`（73）：只停生产，读取保留
- `electron/src/main/agent/prompt-hints.ts`（87）、`dispatch-wait.ts`（214、1238–1252、1427）
- `electron/src/main/agent/spawn-helpers.ts`（427–437）
- `electron/src/main/agent/runtime-entry.ts`：`buildTurnReconcileNotice`（329–345）、`runChatLoop` 的工具组装（1032–1055）、回合末回执状态判定（2770–2776）
- `electron/src/main/agent/builtin-tools.ts`（162，`reply_segment` 描述）
- `electron/src/main/agent/tools/task-tools.ts`：`TASK_CATALOG_META`（812–830）、`assertAcceptanceAuthority`（679–694）、验收工具定义与 execute 分支、`complete_task` 对已提交派发行的报错（461–473）
- `electron/src/main/agent/tools/catalog.ts`、`catalog-entry.ts`；`electron/src/main/agent/ipc.handlers.ts:345`（`tools:getCatalog`）
- `electron/src/main/agent/capability-merger.ts`（`mergeCapabilities`）
- `electron/src/main/agent/agent-runner.ts`（856–875）
- `electron/src/main/task/human.ipc.handlers.ts`（129、144）
- `electron/src/main/storage/tasks/repo.ts`：`listTasks` 的 `origin` / `excludeOrigin`（477–523）已具备，无需改
- `electron/resources/agents/general-assistant.yaml`（`defaultTools`）；`electron/src/main/storage/migrations/`（新增两条，接 088）

**界面**

- `renderer/src/stores/task.store.ts`（118–145）
- `renderer/src/lib/board.ts`（21–34）、`renderer/src/components/task-board/TaskOriginFilter.tsx`
- `renderer/src/components/task-board/`：`TaskBoardView.tsx`（105、207、245–254）、`BoardCard.tsx`（122、146、276）、`TaskDetailPanel.tsx`（167、337）、`ArchivePanel.tsx`（77、266）、`useGroupActions.tsx`（54）、`GroupManageList.tsx`（201）、`TaskSidebarPanel.tsx`
- `renderer/src/lib/task-status.ts`（159–160）、`renderer/src/lib/sub-agent-entry.ts`（130–143）
- `renderer/src/lib/turn-reconcile.ts`
- `renderer/src/components/layout/RoomList.tsx`（96）、`renderer/src/ipc/types.d.ts`（732）
- `renderer/src/components/agent/ToolPickerPanel.tsx`、`CapabilityTabs.tsx`、`AgentCreateWizard.tsx`
- 会话消费方（不改，靠回归锁 4 保护）：`renderer/src/components/im/RunPanel.tsx`（180）、`AgentReplyGroup.tsx`（254）、`MessageList.tsx`（85）、`renderer/src/components/layout/RightDock.tsx`（45）

**文档**

- 本设计；11-13 §6.9、11-22 §5.4 与决议⑥ 甲、11-26 D15 / D22 / 交接行表加「被本设计取代」标注
- `AGENTS.md`「架构关键点」（任务生命周期 v2、自主主 agent 两条）与「研发红线」；`CHANGELOG.md` 研发账本

## 附录 C：留给实施者的决定

- 落定服务函数内部如何复用 `submitRun` / `completeAcceptance` 的既有步骤（抽公共函数还是重写），以及 `task_runs.outcome` 是否沿用 `agent_submitted`（建议沿用，语义读作「agent 已交回」）。
- `complete_task`（`submit_task` 的废弃别名）是否保留为服务端别名一个版本周期。
- 完成回执尾部的追问提示措辞；子 agent 派发简报里「做完即结束回合」的措辞与位置。
- 派发链查询的 `limit`（不得低于 500）；合并数组的方式。
- 角色信息在 `ToolContext` 里的承载形式；执行体校验的实现方式。
- `ToolCatalogEntry` 层字段的命名；`tools:getCatalog` 是在主进程过滤还是在界面过滤（二选一，不得两处都做）。
- 迁移编号与 SQL 细节；`accepted_at` 对迁移行是否留空。
- 存量测试逐个文件的处置。

## 附录 D：P1 实施期修订（2026-11-29）

实施 P1（计划 `docs/plans/2026-11-29-dispatch-chain-off-task-board-p1.md`，首末提交 `496e74d9` … `14fc7078`）的过程中，预检与各任务评审发现了设计或计划没有覆盖、与设计字面不一致、或任务书写错的地方，由控制方逐条裁定。本附录只收**改变了要做什么**的裁定，每条写清决定了什么、为什么、错了的代价；编号沿用实施台账的编号（预检 P1–P5，任务 T1-R1 … T5-R4，整分支评审修复波 F-R1、F-R2）。派单、评审会话、修复轮次之类的过程记录留在台账（`.superpowers/sdd/2026-11-29-dispatch-chain-off-task-board-p1/progress.md`，gitignored），不在此重复。正文保持设计评审时的原貌、未删改，本附录是对它的补充与细化；任务裁定的标识符与文案以 `45d86a63` 的源码为准核过，修复波的以 `14fc7078` 为准。

### 预检裁定（Ruling P1–P5）

| 编号 | 决定 | 理由 | 错了的代价 |
|---|---|---|---|
| P1 | **`completeDispatchChain` 的前置校验顺序**：任务存在 → `origin === 'dispatch'` → 未暂停 → 活动 run 存在 → run 为 `running` → 任务行 `in_progress` → 无未决非验收请求 | 计划的契约表把「任务行 `in_progress`」排在「run 为 `running`」之前；而「run 已 `submitted`」那条拒绝用例同时把任务行置成 `submitted`，会先命中任务行校验、报不出「派发链不应停在待验收（不变量违例）」这句。先校验 run，这句才出得来；任务行与 run 不一致的形态也有明确出口 | 一条前置拒绝用例的文案断言要调 |
| P2 | **历史兼容锁（§7 锁 12）放 `renderer/src/lib/locate-message.test.ts`**，夹具正文以「【待验收】」开头、`sender='system'`；不放计划写的 `SubAgentEntry.test.tsx` | 做判定的是 `isLaneMilestoneRow`（归 `lib/locate-message.ts`），它按正文前缀判定、不依赖 `context_json` 标记——锁要落在做判定的模块上，删掉前缀必红 | 测试放错文件，可移动 |
| P3 | **`submitted` 的泳道相位分支 P1 不动**：主进程 `deriveLanePhase` 的 `case 'submitted'` 与界面镜像 `STATUS_TO_LANE_PHASE.submitted` 留给 P3 | P1 之后对派发链不可达——写入路径只剩落定函数、迁移与 fail / cancel / followup 复位，没有一条让派发链落 `submitted`；这两个分支仍服务用户任务的验收单 | 一条不可达分支多留一期 |
| P4 | **测试命令在计划写法之外加 `hg.sh` 护栏**（HOME / TMPDIR 指向一次性目录） | dev app 正用真实库，多一层隔离；行为等价 | 无 |
| P5 | **起点基线现跑一遍再派 Task 1；有红停下报告** | 上一特性合并时的数字是昨天的，环境可能变 | 白等几分钟 |

### 任务裁定（Ruling T1-R1 … T5-R4）

| 编号 | 决定 | 理由 | 错了的代价 |
|---|---|---|---|
| T1-R1 | **中间态不发插件事件**。`transitionTaskStatus` 增一个可选项 `{ emitPluginEvents: false }`（默认行为不变，既有调用点零改动），`completeDispatchChain` 的中间步（任务行 → `submitted`）用它静默；最终步（→ `completed`）照常发 `taskStatusChanged` / `taskCompleted` | §5.2 只写了 `task:runChanged` 通道「只发最终事件」，漏了插件事件总线——它也是 §3 反目标所说的「观察者」。`transitionTaskStatus` 为每条边无条件发 `taskStatusChanged`，经 HookBus 微任务延后分发：不静默的话，行已是 `completed` 之后订阅方仍收到一条 `submitted` | storage 层多一个可选参数（默认不变） |
| T1-R2 | **未决请求闸按任务计数**（`countPendingNonAcceptanceByTask(taskId)`），不按 run；并带入 Task 2——`ledgerSettleDispatch` 落定前的同一道预检同口径，命中则 `enterWaitingHuman`（后半句「命中则转等待」已被 F-R2 取代：同一道按任务计数的判定现在决定落定时是否同事务改绑会话级，不再转等待） | 拒绝文案本就是任务口径；插件 `humanGate.create` 落的 `tool_gate` 行只绑 task、不带 runId、不进等待态，按 run 计数恒为 0，会把带未决请求的链误落定成完成；落定是不可逆终态，闸从严。`submitRun` 的 run 口径是既有先例，不沿用于本函数 | 一条只绑 task 的陈旧未决请求（含绑在旧 run 上的问题卡，见 T2-R3）会挡住落定函数（`submitRun` 派发入口的缺省路径至今如此——人话拒绝）；账本路径自 F-R2 起不再挡住落定 |
| T1-R3 | **run 处于 `waiting_human` 时的拒绝文案**改为 `任务 <taskId> 的 run 正在等待人工答复，不能落定`；只有 run 已 `submitted` 等其余非 `running` 态才报「不变量违例」 | 等人不是违例——正常挂起，答复后回 `running` 再落定；混用会把正常形态报成违例 | 一条文案 |
| T1-R4（并入 T1-R1） | **任务行两步都走会抛错的 `transitionTaskStatus`**，不用静默跳过非法边的 `projectTaskStatus` | 本函数是严格契约：非法边应回滚整个事务，不应静默跳过后继续往下写 | 无 |
| T2-R1 | **接受实现者按意图处理任务书笔误**：「已提交链代问被拒」用例实际在 `tests/agent/cycle-summary.test.ts` ④b（任务书写成 `task-tools-v2`） | 任务书文件归属写错，属计划缺口 | 用例加错文件（可移动） |
| T2-R2 | **首跑暴露的「链交付后停在 `submitted`」旧锁全部归 Task 2 改断言**（不删、不 skip、不放宽），每个任务结束全量必须绿 | 那些用例锁的正是 Task 2 去掉的形态；归属不清会留红给后续任务——Task 3（失败回执）与 Task 5（未决态与文案）都不拥有它们 | 无；若某条确实属于后续任务的文案，断言对着当时的生产文案写即可 |
| T2-R3 | **（已被 F-R2 取代）**接受 T1-R2 的一个后果，不收紧为「只看本 run」：绑在旧 run 上的未决问题卡会按任务口径拦住 followup 新 run 的落定并转 `waiting_human` | 完成而悬空一张未决卡更糟；答复后经既有续跑链续跑，可恢复、可见——只追了第一跳，第二跳见 F-R2 | 现行为与代价见 F-R2 与 §10「链完成时任务上仍有未决的提问 / 授权卡」一条（原指向「§10 末条」已失效） |
| T3-R1 | **`RuntimeContext` 加同形信号字段 + `toolCtx` 传播点透传**（任务书之外新增的生产接线），让回合内的 `fail_task` 信号能到 `runtime-entry` 收尾处的回执判定 | 不加则生产链上回调到不了 `fail_task`、修复是死代码；与 `signalAdjudication` 的双处声明同构 | 一处多余的可选字段 |
| T3-R2 | **失败信号暂不收紧为「仅当被 fail 的任务 === 本链任务时才置位」**，延后到整分支评审与 P2 再裁 | 收紧依赖 `ctx.taskId` 在派发回合里恒为本链任务 id（未核实）；触发条件是子 agent 对**另一个**活动任务用有效 id 调 `fail_task`，罕见 | 一条链被误报失败（可 `dispatch_followup` 续派） |
| T3-R3 | **回合级行为用例复用 `tests/agent/adjudication-tool.test.ts` 的既有 harness**（同一条信号链的行为级先例），不整份复制夹具 | 只锁判定表（纯函数）证明不了生产链：接线点没有有效回归锁，缺陷行为本身没有行为级用例；修前须在真实路径上先红 | 复制一份夹具，日后两份漂移 |
| T5-R1 | **`cycle-idle-edge` 的 8 条用例不删**（Task 2 已重建为 `needs_input` 载体），任务书里「构造已提交链的用例删除」一句对它们不适用；只改三条过期的用例头注 | Task 2 评审核实这 8 条仍有鉴别力 | 误删 8 条有鉴别力的用例 |
| T5-R2 | **按主题分提交**：周期未决判定与收尾路径 / 汇总卡文案 / 会话注意态 IPC 与界面 / 指针清理 | 便于评审与修复定位 | 无 |
| T5-R3 | **注意态聚合里对派发链保留显式空分支**（dispatch 来源的 `submitted` 行不计入任何标记）并补用例；**不**在 SQL 里整体排除 dispatch | 违例形态（dispatch + `submitted`）在删掉 `dispatchSubmitted` 之后会落到 `submitted=true`，界面显示「待验收」——违反 §5.2；SQL 整体排除 dispatch 会把失败的派发链一并排除，`failed` 徽标跟着消失 | 违例形态在会话列表里不可见（不变量另有锁，且会 warn） |
| T5-R4 | **接受 T5-R3 的一个副作用**：违例形态在注意态里留下一个全 false 的占位条目（`ensure()` 在分流之前调用）；更干净的形态是「跳过挪到 `ensure` 之前」，列入整分支评审的修复波清单 | 消费面无感（`RoomList` 只按徽标派生消费） | 违例形态多一个空条目（无人消费） |
| T5-R5 | **派发链失败也不计入会话注意态**（2026-11-30 裁定 B，验收测试 1-6 实录）：`origin='dispatch'` 的 `failed` 行不再点亮会话「失败」徽标——链失败是链的结局，由队长汇总卡 / 失败回执 / 运行面板呈现，会话徽标只留给看板任务与等人 / 待验收；同时把 T5-R4 的推迟项做掉（跳过挪到 `ensure` 之前 + 零信号条目兜底过滤）。**取代 T5-R3 里「failed 的派发链照常带出」这句** | 子 agent 抖动一次（429 限流）、队长重派成新任务并成功后，旧链 `67b7c1fb` 永久 failed，会话列表永久挂红点；链的失败在会话界面与周期汇总卡里都看得见 | 队长若既不重派也不汇总，用户在会话列表看不到红点，需进会话查看运行面板 |

### 整分支评审修复波（Ruling F-R1、F-R2，`9d60c493` / `14fc7078`）

整分支评审（`b9f8cbda..35c6a489`，结论「修复后可合并」：Critical 0 / Important 2）之后的一轮修复。两条 Important 各对应一处行为变更；其余为文档、注释订正与迁移 089 的边界用例，不改变要做什么，不在此列。

| 编号 | 决定 | 理由 | 错了的代价 |
|---|---|---|---|
| F-R1 | **终态链不绑卡**：`requestHumanFromAgent` 里显式 `relatedTaskId` 指向**已终态**的任务（任何来源）时落会话级卡（`taskId: null`、`runId: null`），`cycleRef` 照带；被问链非终态时绑定行为不变；`answerHuman` 的 `live` 判定不动 | 派发链交回即完成（§5.2）后队长仍可对它代问——卡落在已终态的任务上时 `live` 为假，用户的答复只落「已答复」、不注入不投递，队长永远收不到。「我回答了，队长就该收到」是普通人的期待；比「拒绝并给指引」（Task 2 删掉的旧闸 AL-R34）多保留一次代问；`live` 判定锁着「终态任务的迟到答复不惊动会话」的既有行为，不动 | 用户卡片上少一个链 chip（任务已结束，chip 本就无处可去） |
| F-R2 | **完成回执撞未决请求 → 同事务改绑会话级后落定，不再转等待**（取代 T2-R3）：`completeDispatchChain` 增可选项 `rebindPendingRequests`——为 true 时跳过「无未决非验收请求」的前置校验，在落定的同一事务里把任务上 `pending` 的非验收请求改绑为会话级（`task_id` / `run_id` 置空，仍 `pending`；repo 层 `detachPendingNonAcceptanceByTask`，唯一调用方是它）；`ledgerSettleDispatch` 的 completed 分支按任务口径判定是否带该项。缺省 false 时落定函数行为不变。只绑 run 的 `tool_gate`（db-pro 两段式）同样适用——派发链的执行会话就是主 agent 的会话 | T2-R3 只追了第一跳（「可恢复、可见」）；第二跳是：主 agent 收到「已完成」回执而链卡显示「等待答复」；答复后 `resumeFromWaiting` 把 run 翻回 `running` 而没有子 agent 在跑——被并发闸门的库口径数成在跑、约 15 分钟后被孤儿扫描标成 `interrupted` 并落「可续派」里程碑；一直不答复则永久等待、runtime 常驻、会话不可删除。改绑后答复因 `task_id` 为空而恒 live，照常送达主 agent，由主 agent 决定是否 followup。不新增 `human:changed` 事件种类（那是 IPC 契约；请求仍在同一会话、仍 `pending`） | 主 agent 在链已完成后才收到答复，需要它自己判断是否续派（可见、可 followup）；卡片上的链 chip 会 stale 到面板下次刷新 |
| 过渡期限制（指针） | `submit_task` + 空终文 → 回执 `failed` 而链已 `completed`：**不在本波修代码**，只记入 §10 与 CHANGELOG | 只存在于 P1→P2 窗口；P2 起子 agent 看不到 `submit_task`，路径随之消失 | 窗口期内主 agent 可能对已完成的链重派一次 |

### 计划勘误与计划缺口（未编号）

| 位置 | 内容 | 错了的代价 |
|---|---|---|
| Task 2 评审 | 任务书两处文件归属写错：除 T2-R1 那一处外，`dispatch-task-ledger-terminal-skip.test.ts` 里并没有「旧幂等闸用例」，warn 锁落在 `dispatch-task-ledger.test.ts` | 用例加错文件（可移动） |
| Task 5 | **`dispatchSubmitted` 的三处镜像要一起删**：主进程类型（`human.ipc.handlers.ts`）、`renderer/src/ipc/types.d.ts`、`electron/src/preload/index.ts`——计划只列了前两处。预加载层是手写返回类型，不对着生产者校验，typecheck 拦不住残留（控制方 grep 发现后补删，`ef7f592f`） | 漏删一处镜像，IPC 契约漂移而类型检查不报 |

### 附录 C 留给实现者的决定：P1 已定的部分

附录 C 余下的开放项（子 agent 派发简报的措辞与位置、派发链查询的 `limit`、角色信息在 `ToolContext` 里的承载形式、`ToolCatalogEntry` 层字段的命名、`tools:getCatalog` 在哪一层过滤、P2 / P3 的存量测试处置）归 P2 / P3。

| 附录 C 的开放项 | P1 的定案 | 落点 |
|---|---|---|
| `task_runs.outcome` 是否沿用 `agent_submitted` | 沿用（语义读作「agent 已交回」） | `lifecycle-runs.ts` `completeDispatchChain` |
| 落定函数内部如何复用 `submitRun` / `completeAcceptance` 的既有步骤 | 不抽公共函数：落定函数自带四步事务体（提交与验收两条既有函数的用户任务行为逐字不变） | 同上 |
| `complete_task` 别名是否保留 | P1 未动——过渡期子 agent 仍看得到 `submit_task` / `complete_task`；去留随 P2 定 | — |
| 完成回执尾部的追问提示措辞 | `该子 agent 已交回结果。如需追问或返工，使用 dispatch_followup(<taskId>)；本通知已持久化到会话历史。`（`needs_input` 无尾部；其余失败与停止的尾部不变） | `router-service.ts` `buildChainReceiptBody`（`d944a7fd`） |
| 迁移编号与 SQL 细节；`accepted_at` 对迁移行是否留空 | 迁移 089；**不留空**——任务行 `completed_at` / `accepted_at` 取 `COALESCE(既有值, COALESCE(submitted_at, 当前时间))`，run 的 `ended_at` 取 `COALESCE(既有值, 当前时间)`；顺序先 `task_runs` 后 `tasks`（run 侧的子查询依赖任务行仍是 `submitted`） | `electron/src/main/storage/migrations/089_dispatch_chain_settle_submitted.ts`（`fb0626d2`） |

## 附录 E：P2 实施期修订（2026-11-30）

P2（协作机制按角色注入）实施期间的控制方裁定。格式同附录 D：「错了的代价」写明若该裁定被证明是错的，用户会得到什么。用户可否决任一条。

### 预检与流程裁定（Ruling P2-R1–R4、R7、R13–R15）

| 编号 | 裁定 | 理由 | 错了的代价 |
|---|---|---|---|
| P2-R1 | `MECHANISM_TOOL_NAMES` 在零依赖叶子模块 `tools/catalog-entry.ts` **声明**（唯一真相源），`catalog.ts` 与 `runtime-roles.ts` 再导出；与目录层字段 `tier` 的关系用测试双向锁死 | §5.5 之外的消费方（能力合并层、启动白名单、runtime 启动可见面）不能 import `catalog.ts`——会拉进模块环 | 名单与层字段漂移时由测试拦而非类型系统拦（都会红） |
| P2-R2 | 「直调机制工具的既有用例给 ctx 补角色」归服务端角色闸那一任务，不归可见面那一任务 | 闸落地之前补角色没有意义 | 无 |
| P2-R3 | 主 agent 代问的绑卡规则按计划执行（用户选定子代理驱动、未对该规则提异议） | F-R9 的处置；用户可否决 | 链还在跑时主 agent 的提问卡上没有链入口 |
| P2-R7 | Task 2 的修复轮换新实现者 | 用户规则「虚报即换人」：报告第 72 行的具体陈述与测试文件不符 | 新实现者重建上下文多花几分钟 |
| P2-R8 | 「配额续跑回合缺派发上下文」不是可见面任务的实现缺陷，单独立 Task 2b 修在续跑链 | 只补可见面不行：无 `dispatchContext` 时 `request_adjudication` 因缺注入直接抛错、`fail_task` 缺失败回执信号 | 2b 落地前续跑的子 agent 报不了失败 |
| P2-R13 | 报告里一处既有用例数的计数笔误不按虚报换人 | 它不涉及所做工作的内容（与 P2-R7 那条「声称自己写的用例有某断言而实际没有」性质不同） | 实现者的数字需控制方逐项复核 |
| P2-R14 | 跨节点承接行生产形状（不写指派人、`origin` 缺省 `user`，执行者全靠「未指派 + 会话队长」兜底）的契约锁延后到 chore | 通用规则用例已覆盖其语义 | 若日后 hub 建会改了成员 / 队长标记，跨节点执行者会静默失去提交工具 |
| P2-R15 | Task 2 复审的三条 Minor 随 Task 2b 一起做 | 省一轮派单加一轮评审 | Task 2b 的评审范围略杂 |

### 角色判定与可见面（Ruling P2-R5、R6、R9–R12、R16、R18、R20、R21）

| 编号 | 裁定 | 理由 | 错了的代价 |
|---|---|---|---|
| P2-R6 | **执行者判据从会话级收窄为执行者级**：本会话在跑的非派发任务中，须有一条「指派给本实例」或「未指派且本实例是该会话 `is_leader` 成员」（团队目标 / 目标会话 / 无指派的任务由队长接待执行）；身份未知 → false | 与 §5.3 第 128 / 133 / 168 行逐条对齐（初版计划把它写成会话级，会让同会话的子 agent 与非指派成员也判成执行者）；无状态，runtime 重启后人工答复回合同样认得出执行者 | 若某条启动路径没把真正的执行者记成指派人或会话队长，真执行者会**看不到提交工具、任务卡住**——对冲：契约用例经真实 `startTask` 种夹具 |
| P2-R5 | 执行者探针：空会话 ID 守卫（`'' → false`）；`paused` 且 run `running` 仍算执行者（下游 `submitRun` 有「已暂停」拒绝兜底），补用例钉住不改语义 | 空输入必须有专项用例；paused 的语义是设计层面的取舍，不借测试修复之机改 | 暂停中的任务回合里执行者工具仍可见（调用会被下游拒绝） |
| P2-R9 | 执行者探针的容错：`try` 只包读库语句、`catch (err)` 绑定错误、stderr 单行留痕后返回 false | 直接去掉会让读库错误抛进 `runTaskChatLoop` 的 catch（整回合 end(error) + exit(1)），比降级更糟 | 执行者回合遇真实读库故障仍会降级（仅 stderr 一行），任务以通用摘要进待验收 |
| P2-R21 | 探针 catch 里「库未初始化（`tasks` 表不存在，只可能出现在没跑迁移的测试里）→ 静默」；其余读库错误留痕 | 无库就跑回合的测试文件不止已知的那几个，且有的同时有用真库的用例，不能整份文件打桩；生产里迁移先于任何回合 | 无（生产不可能在无 tasks 表的库上跑回合） |
| P2-R10 | `deniedTools` 对机制工具恢复生效：机制工具定义过 `filterVisibleToolDefs(defs, 角色机制工具名, deniedTools)` | 改动之前进了 `deniedTools` 的机制工具是被隐藏的，不恢复会变成「可见但调用即拒」 | 被禁用的机制工具对需要它的角色不可见（与改动前相同） |
| P2-R12 | 服务端闸：`request_human` 对带 `sub_agent` 角色的回合**一律拒绝**，不论是否同时带执行者角色 | 完整保留「子 agent 不直连用户」的保证；「子 agent + 执行者」罕见但可达（看板任务恰好指派给该成员） | 该组合下子 agent 的 `request_human` 可见但调用即拒（与此前一致） |
| P2-R16 | `fail_task` 的失败回执信号只在「被 fail 的任务 === `ctx.taskId`」时置位（附录 D 的 T3-R2 在此落地） | T3-R2 当初延后所依赖的「`ctx.taskId` 在派发回合恒为本链任务 id」已读码核实（`routeDispatch` 的 `taskId` 与 `dispatchContext.task_id` 同一变量；续跑轮由 P2-R17 的上下文补齐） | 若某条派发路径的 `ctx.taskId` 不是本链 id，子 agent 真失败时回执会按终文判成 completed |
| P2-R17 | **配额续跑轮关闭裁决通道**：`resumeTask` 为派发行写 `dispatchContext.adjudicationClosed: true`；runtime 不展示 `request_adjudication`、不注入裁决信号；幻觉调用得到人话说明 | 配额失败当轮的 failed 回执已把链在队长侧落定，续跑轮的裁决请求无人受理——受理会让链静默挂在 `waiting_human`（P2 引入的挂起态，必须消除）；不动登记表 / 投递队列 | 续跑轮的子 agent 拿不定主意只能自行决断或报失败 |
| P2-R20 | 关闭裁决通道的回合，系统提示尾部用不带 `request_adjudication` 的变体 | 该工具此时不可见，提示里不该引导模型去调 | 无 |
| P2-R18 | `ToolMeta.tier` 可选、缺省 `capability`；`ToolCatalogEntry.tier` 必填由 `buildCatalog` 填充 | 条目上的层恒有值这一保证不变；漏标机制工具由「角色表 ⊆ 名单」锁抓；少 58 处机械改动 | 新增工具若本应是机制工具却忘了标，会被当成能力工具出现在勾选列表（只有在它同时不在任何角色表里时才会漏过锁） |

### 代问与周期模型（Ruling P2-R19）

| 编号 | 裁定 | 理由 | 错了的代价 |
|---|---|---|---|
| P2-R19 | **代问绑卡按被问的任务判**：只有调用者自己的看板任务（执行者判据同源：`findOwnBoardTask`）、或已停下等决定（`waiting_human` / `paused`）的任务才绑问题卡；其余落会话级（显式 `relatedTaskId` 与自动绑定同一条规则；执行者的自动绑定优先取自己的看板任务，绝不取在跑的派发链）。周期模型的判定 1.5 / AL-R35「队长代问链 → 判已表态 → 闭合放行」在该前提下不变（规范语境：呈报裁决 → 例外叫起 → 代问）。**整分支评审 I-1 订正**：初版按「调用者带执行者角色」判——团队目标看板任务里的队长必然同时是执行者，规则在设计内形态下失效 | 旧时序（对在跑的链代问 → 链挂起并被闭合放过）正是 F-R9 的僵尸链来源：行转等待而子 agent 没停，完成回执被「run 等待中」闸吞掉 | 队长想让一条在跑的链暂停等用户答复，现在做不到（链会继续跑完；问题卡是会话级的，答复只回到队长）；已停下等决定的链被代问后若队长不 followup，run 会翻回 `running` 无人在跑（AL-R35 既有路径） |

### 附录 C 留给实现者的决定：P2 已定的部分

| 附录 C 的开放项 | P2 的定案 | 落点 |
|---|---|---|
| 子 agent 派发简报的措辞与位置 | `subAgentRoundHint(adjudicationClosed)`——系统提示 `staticSystem` 的尾部，仅带派发上下文的回合追加；逐字见 `runtime-roles.ts` | `runtime-roles.ts` / `runtime-entry.ts` `runChatLoop` |
| 角色信息在 `ToolContext` 里的承载形式 | `ToolContext.mechanismRoles?: ReadonlySet<RuntimeRole>`（`RuntimeContext.mechanismRoles` 每回合由 `runChatLoop` 写入、`doExecuteTool` 透传） | `tools/types.ts` / `runtime-entry.ts` |
| `ToolCatalogEntry` 层字段的命名 | `tier: 'capability' | 'mechanism'`（P2-R18：`ToolMeta.tier` 可选） | `tools/catalog-entry.ts` |
| `tools:getCatalog` 在哪一层过滤 | 主进程 handler 层：返回 `selectableToolCatalog()`（只含能力工具）；renderer 不做过滤 | `agent/ipc.handlers.ts` / `tools/catalog.ts` |
| P2 的存量测试处置 | 074 系七份冻结名单测试的末位哨兵移交 090；`acceptance-routing` 的 ③④⑤⑥（验收工具与机械闸）整体删除；锁「队长代问在跑的链」的三条用例改为「链先停下等决定、队长再代问」；`BoardCard` 等界面用例归 P3 | 各测试文件头注 |
| `complete_task` 别名是否保留 | 保留为别名一个版本周期：恒进白名单、对任何角色不可见（`submit_task` 的服务端闸同样拒绝非执行者） | `task-tools.ts` / `runtime-roles.ts` |
| 派发链查询的 `limit` | 归 P3（两查合并时定：两个窗口各 500） | — |
## 附录 F：P3 实施期修订（2026-11-30）

P3（看板摘除）实施期间的控制方裁定，格式同附录 D、E。计划稿先过了独立评审（「修后可执行」），三处必改已并入计划；下面是评审之外或随实施定下的裁定。

### 实施期裁定（Ruling P3-R1–R4）

| 编号 | 裁定 | 理由 | 错了的代价 |
|---|---|---|---|
| P3-R1 | `#` 提及菜单过滤派发链（`MentionInput` 本地加 `t.origin !== 'dispatch'`；§5.5 未列） | 并发闸门排队的链是 `assigned` 态，会进「选择要引用的任务」——一个误导入口；选成 pill 后 `detectConflict` 把它当冲突候选。链的正式入口是会话里的链 chip | 不能从 `#` 菜单选一条链（手输 id 仍可） |
| P3-R2 | `MiddlePanel`「指定会话」的关联任务查询补来源过滤（§5.5 未列） | 该查询按执行会话取**最旧一行**、不看来源，而派发链的执行会话就是队长的会话：用户把看板任务绑到一个早先派发过子 agent 的会话时，「前往看板裁决 →」会把派发 id 送进详情抽屉。它是「删 `TaskDetailPanel` 只读分支」这一前提的补丁——计划稿原断言「派发行到不了详情面板」被它证伪 | 无（IPC 契约已支持） |
| P3-R3 | `.omo/feature-matrices/` 的回填只落本地（该目录 gitignored），不 `git add -f` | 与 P1 / P2 相同 | 矩阵不进版本史 |
| P3-R4 | 归档组确认的「未完结数 N」与删除确认的「组内 N 个任务」不单列用例 | 两者按 `groupId` 计数，而派发行的 `group_id` 恒为 NULL——用生产形态的夹具区分不了「过滤前 / 后」；组件已改读 `selectBoardTasks`，只给 `tasks.length` 的「全部」计数补用例 | 若日后派发行开始落组，这两处计数会多算 |

### 计划评审纠出的三处（已并入计划，非裁定）

- Task 1 / Task 3 漏列了会红的既有用例：`TaskBoardView.test.tsx` 14 处 `mockResolvedValue(<夹具>)` 在两查后都会往 store 灌重复行——统一改为按来源分流的 mock；来源筛选一节的断言改看「看板查询」的调用（每次 `load` 两查，计数只看看板查询）。
- 「派发行到不了详情面板」的原断言不成立（见 P3-R2）；`setSelectedTaskId` 的写入口实为七处。
- `TASK_ORIGINS` 改 `as const` 后 `TaskBoardView.tsx` 里 `includes` 的 cast 要随改；每个任务收尾跑类型检查。

### 附录 C 留给实现者的决定：P3 已定的部分

| 附录 C 的开放项 | P3 的定案 | 落点 |
|---|---|---|
| 派发链查询的 `limit` | 两个窗口各 500（`orderBy: created_at_desc`） | `renderer/src/stores/task.store.ts` `load` |
| 看板派生选择器的形态 | `selectBoardTasks(state: TaskState)`，按 `tasks` 引用做模块级缓存（`useShallow` 只能用于 hook 路径，服务不了 `getState()`） | `renderer/src/stores/task.store.ts` |
| `task.list` 测试 mock 的分流 | 各测试文件内各写一个 `listByOrigin(board, dispatch = [])` 辅助（未抽共享文件——文件不多） | 各测试文件 |
| 「归档计数」的位置 | 设计 §5.5 把 `TaskBoardView.tsx:207` 写成归档计数——实际是归档分组视图的行查询；归档计数在 `TaskSidebarPanel`（独立查询、无 `orderBy`）。五处都补了 | `TaskBoardView.tsx` / `ArchivePanel.tsx` / `TaskSidebarPanel.tsx` / `MiddlePanel.tsx` |

### 交接项

界面改动跨 4 个组件、以已批准的设计（用户裁定 U2）替代了前置预览；**事后截图验收留到合并时**——在真实 App 里确认看板上没有派发链卡片、来源筛选只有两项、`#` 菜单不列派发链。

