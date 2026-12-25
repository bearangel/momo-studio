# agent 修改与取消看板任务（`update_task` / `cancel_task`）设计

- 日期：2026-12-24
- 状态：已实施（2026-12-25，分支 `feat/agent-task-update-cancel`）
- 取舍一句话：**agent 建得了任务就改得了任务——两个能力工具经桥在主进程执行，字段校验与界面「编辑任务」共用一个函数；按任务阶段分档，验收方式与执行位置不开放**
- 关联设计：派发链不是看板任务（`2026-11-29-dispatch-chain-off-task-board-design.md`）、任务生命周期 v2（`2026-11-13-task-human-loop-lifecycle-design.md`）、插件总闸（`2026-12-05-plugin-master-switch-agents-design.md`）、循环规则（`2026-12-07-cron-recurrence-design.md`）
- 消费面矩阵：`.omo/feature-matrices/2026-12-24-agent-task-update-cancel.md`（gitignored）
- 评审记录：附录 B（Builder Check 修订）、附录 C（实施期修订）

## 1. 背景与意图

**实录**：负责人让 agent 经某个 MCP 工具拉一批待办，agent 用 `create_task` 建了一串任务——没带指派对象，全部落在草稿。负责人分析之后说「委派 xxx 去完成 T-YYY」，agent 没有任何工具能改 T-YYY，只能再建一条带指派的新任务。结果看板上出现重复：T-YYY 留在草稿，新任务已经入队。

**读码核对**（2026-12-24，`electron/src/main/agent/tools/task-tools.ts`）：13 个工具定义里，可写的只有 `create_task` 与提交 / 失败 / 提问 / 裁决几个协作机制工具，其余全部只读。没有任何工具能修改、指派或取消已有任务。

**加剧问题的两处既有语义**：

- `create_task` 带指派对象时「建即入队」（`task/create-status.ts` 的 agent 分支：有目标 `assigned`，无目标 `draft`）；
- 草稿任务想开工只能由用户到看板上手动编辑指派、再拖进排队；任务一旦排队，界面就锁定编辑（`renderer/src/lib/board.ts` 的 `isEditableStatus`，2026-09-30 负责人收敛的规则）。

**意图**：让 agent 能把已有任务指派出去、按需修改任务内容、取消任务——「委派 xxx 去完成 T-YYY」的结果是 T-YYY 被指派并开工，而不是多出一条任务。

## 2. 目标 / 非目标 / 反目标

### 目标

- **G1 指派**：agent 能给已有任务指定或更换执行对象（agent / 团队 / 会话）；草稿任务被指派后直接入队开工。
- **G2 编辑**：agent 能改任务的标题、描述、优先级、截止时间、计划开始、循环规则、分组、父子与依赖关系；各字段的校验复用界面与新建任务已经在用的那几道（§7 列明哪一道管哪些键）。
- **G3 取消**：agent 能取消任务，走看板取消按钮背后的同一个函数；例外是待验收的任务（§5.2）。
- **G4 校验单源**：界面通道与 agent 通道共用同一个函数，不出现两套规则。
- **G5 验收不被绕过**：两段式验收里「通过 / 打回」仍然只在用户手里。

### 非目标（本次不做）

- 不开放修改**验收方式**（`autoAccept` / `acceptancePolicy`）——agent 能改，就能在提交前把「人工验收」切成「自动验收」。
- 不开放修改**执行位置**（跨节点 `routing`）。
- 不支持任何**跨节点任务**（执行位置不是本机、在账、承接或外派，见 D7）的修改与取消。
- 不开放启动、暂停、恢复、验收（通过 / 打回）。
- 不做「在跑的任务原地换人」——换人 = 取消 + 照原样新建并指派。
- 不弹确认卡（与 `create_task` 一致）。
- 不做修改留痕界面（哪个 agent 改过哪些字段）。
- 不新增「任务已变更」的界面推送（看板刷新沿用现状，见 §10）。
- 存量自定义智能体不自动带上新工具。
- 不给 `create_task` 补指派对象的存在性校验与 `deadlineAt` / 父任务入参（后续候选）。

### 反目标

- 在 agent 通道再抄一份界面通道的校验（必须抽成共用函数）。
- 改变界面通道的行为（界面编辑仍只对草稿开放、编辑草稿不入队，逐字不变）。
- 用 `updateTask` 直写 `status`（入队走 `executeMove` → `enqueueTask`，取消走 `cancelTask` → `markTaskCancelled`）。
- 把派发链簿记行（`origin='dispatch'`）暴露给修改或取消。
- 给 `update_task` 加回 `acceptancePolicy` / `routing` 键。
- 让子进程直连数据库执行取消（中止执行只有主进程做得到）。
- 把两个新工具放进协作机制名单（`MECHANISM_TOOL_NAMES`）或改成默认勾选。
- 让一个伴随工具挂两个宿主（能力面板的取消勾选逻辑会误删，见 D12）。
- 靠提示词约束代替执行体的闸（提示词只负责引导该用哪个工具）。

## 3. 已定结论

### 负责人裁定（2026-12-24）

- **U1 范围**：指派 + 编辑字段 + 取消，做成两个工具。
- **U2 在跑的任务 agent 可以取消**：取消只让任务显示「已取消」，不会伪装成完成；代价是 agent 判断错了会掐断正在干的活，已接受。
- **U3 实现路线**：在主进程执行、校验抽成共用函数（负责人：按推荐走）。

### 设计者裁定（已向负责人说明、未表异议；审稿时可推翻）

- **D1 入队**：草稿任务被指派后入队；`queue: false` 留在草稿。触发条件见 §6 第 7 步（附录 B 的 B2 收紧过）。
- **D2 / D3**：验收方式、执行位置不开放（见非目标）。
- **D4 工具层**：能力工具（用户在智能体配置里勾选）、`defaultOn: false`、不弹确认卡。
- **D5 分档**：按任务阶段分档（§5.2）；排队中的任务全字段可改（Q-1 已定：保持宽，比界面宽）。
- **D6 排队中的任务不能取消指派**：状态机不允许 `assigned → draft`，撤回请取消任务。
- **D7 跨节点行拒绝**：执行位置不是本机（`routing.mode !== 'local'`）、在账（`delegationId` 非空）、承接或外派（`delegationRole` 非空）的任务，修改与取消一律拒绝。`pending` 状态的行（跨节点待派发，或迁移 051 之前的存量遗留）同此。
- **D8 内置助手**：`general-assistant` 的默认工具带上两个新工具（迁移 + 版本号，照 `install_skill` 先例）。
- **D9 工具描述互相指引**：`create_task` 补一句「已有任务要改就用 `update_task`，不要重复创建」。
- **D10 不做留痕、不做看板推送**：列入已知限制与后续候选。
- **D11 指派对象写前校验**：三类指派对象都要真实存在且属于本工作空间，否则拒绝、零写入，并在报错里列出当前可指派的对象（附录 B 的 B3）。
- **D12 `update_task` 不带伴随工具**：能力面板与伴随表零改动（附录 B 的 B4）。

## 4. 做法比较

| 做法 | 取舍 | 结论 |
|---|---|---|
| **甲 主进程执行 + 校验抽成共用函数** | agent 工具在子进程只收参数，经 `task-op` 桥转到主进程；主进程把界面 `task:update` 处理函数的校验主体抽成函数，界面与 agent 共用；取消直接调 `lifecycle.ts` 的 `cancelTask`。代价：动界面的处理函数（纯抽取），多一次进程往返（毫秒级，`create_task` 的跨节点分支已经这么走） | **选它（U3）** |
| 乙 子进程直连数据库改（`create_task` 本机路径的做法） | 取消做不了——中止正在跑的执行流、落定在途派发链只有主进程做得到；校验得在子进程再写一份；入队后调度要等 30 秒兜底扫描 | 不选 |
| 丙 直接复用界面的 IPC 通道 | 界面通道没有分档、没有「指派后入队」，要加就会改变界面自己的行为 | 不选 |

## 5. 工具契约

两个工具都注册在 `TaskTools`（`electron/src/main/agent/tools/task-tools.ts`）：进 `getDefs()`、`TASK_CATALOG_META`（类目「任务」、`tier` 缺省即 capability、`defaultOn: false`、`riskNote: '任务板状态变更'`）与 `handles()`。显示名：「修改任务」「取消任务」。

### 5.1 `update_task`

**入参**（只传要改的字段，没传的不动）：

| 键 | 类型 | 清空写法 | 说明 |
|---|---|---|---|
| `taskId` | string（必填） | — | 任务 ID，精确匹配 |
| `assigneeAgentId` / `targetTeamId` / `targetSessionId` | string \| null | 传 `null` | **替换语义**：三者任一被传入，指派对象就以本次传入为准，没传的另两个清空；三者都没传则不动 |
| `title` | string | — | 不能为空或空白 |
| `description` | string | `""` | |
| `priority` | number | — | 整数；不设范围校验（界面「高」写 10，`create_task` 也不强制） |
| `deadlineAt` / `scheduledAt` | number \| null | 传 `null` | 毫秒时间戳 |
| `recurrenceRule` | string \| null | 传 `null` | 与 `create_task` 同一套规则；值变化才校验，合法则归一后入库 |
| `groupId` | string \| null | 传 `null` | 看板分组 |
| `dependsOn` | string[] | `[]` | 全量替换 |
| `parentTaskId` | string \| null | 传 `null` | 父任务 |
| `queue` | boolean | — | 见 §6 第 7 步：缺省时只有本次调用带了指派键才会入队；`true` 显式要求入队；`false` 留在草稿。对非草稿任务无意义 |

**白名单之外的一切键都拒绝**，整笔不落。其中三个键另带一句原因：`status`（状态只能经入队 / 取消改变）、`acceptancePolicy` 与 `autoAccept`（验收方式建后不可改）、`routing`（执行位置不可改）。

**返回**：任务行的关键字段（`id` / `title` / `status` / 三个指派列 / `priority` / `scheduledAt` / `deadlineAt` / `recurrenceRule` / `groupId`）+ `queued: boolean` + `note?`（需要调用者知道的事，例如未入队的原因）。规则非空时带与 `create_task` 同形的 `schedule` 回显（人话摘要 + 接下来 3 次）。本轮没有 `source=user` 待办挂靠时追加既有的未挂靠警示（`mandate-warning.ts`，与 `create_task` 同款）。

### 5.2 分档（D5）

| 阶段 | 任务状态 | `update_task` 可改 | `cancel_task` |
|---|---|---|---|
| 未开工 | `draft` | 全部可改字段 | 可以 |
| 排队中 | `assigned` | 全部可改字段（Q-1 已定：保持宽——比界面宽） | 可以 |
| 已开工 | `session_queued`（已放行、等会话车道）、`in_progress`、`waiting_human`、`paused` | 只有 `title`、`priority`、`deadlineAt` | 可以 |
| 待验收 | `submitted` | 不可以 | 不可以 |
| 已结束 | `completed`、`failed`、`cancelled` | 不可以 | 不可以 |
| 跨节点与待派发 | `pending`，以及任何执行位置不是本机的行 | 不可以（D7） | 不可以（D7） |

- 「已开工」按**键**判，不看值：这一档携带其余任何键都拒绝。
- `session_queued` 归「已开工」：它已过放行边界、目标会话车道已定，此时换指派对象会和已排的车道对不上。
- `pending` 不归「未开工」：它现在主要是跨节点待派发行（`hub/dispatch-submit.ts` 先落库后派发；界面编辑把草稿改成外派路由时也会提级），归 D7 整体拒绝。
- 待验收锁住：这时候球在用户手里，通过还是打回由用户决定。界面的取消按钮对它开放，agent 这边不开放，是有意的例外。
- 拒绝文案说清三件事：当前阶段能改什么、为什么不行、出路是什么（在跑的任务补充要求用插话；换人先取消再新建）。

**Q-1（2026-12-25 定：保持宽）**：界面的编辑入口从 `assigned` 起就锁定（`renderer/src/lib/board.ts:55-63`，2026-09-30 负责人反馈收敛，理由是防「已分配 / 进行中还能改字段」与任务简报漂移）。本设计对排队中的任务保持全字段可改——负责人 2026-12-25「继续」指示下采纳设计者倾向（未另表异议；要收紧成与界面一致时说一声即可改回）：

- 任务书是开工那一刻才从任务行生成的（`lifecycle.ts` 的 `buildKickoffBody`），排队中的任务还没交到任何 agent 手里，此时改描述不存在简报漂移；
- 「把排队中的任务改派给别人」正是这次要解决的那类事，界面锁着做不到，agent 能一步到位；
- 界面的锁定不动。

## 6. 主流程（主进程侧）

子进程侧的 `execute` 分支只做入参归一（照 `create_task` 的 `parseStringArg` 风格），然后经桥转主进程。主进程侧的入口分两支：

**修改**（纯读校验全部先于任何写；任一校验失败整笔不落）

1. 存在性 + 工作空间归属：任务不存在 → 提示先用 `list_tasks` 查真实 ID；任务的 `workspaceId` 与调用方工作空间不一致 → 拒绝。
2. 行类守卫：`origin='dispatch'` 拒；已归档拒（先在看板恢复）；跨节点与待派发行拒（D7）。
3. 键白名单（§5.1）。
4. 分档闸（§5.2），按任务当前状态逐键判。
5. 归一与校验：
   - 标题非空；`priority` 是整数；
   - 指派对象替换语义合成补丁；**排队中及之后的任务清空指派 → 拒绝**（D6）；
   - 指派对象**存在且属于本工作空间**（D11；判据与 executor 的 `validateTarget` 共用一个函数，不另抄）；
   - 指派对象可用性（`task/reception.ts` 的 `assertAssignTargetsAvailable`，只校验变化的那一列）；
   - 循环规则（`validateRecurrenceRule`）；
   - 分组三重校验（存在 / 同工作空间 / 未归档，与新建任务同源）。
6. 写，一个事务：字段 + 分组 + 父子与依赖（`task/relations.ts` 的 `setTaskRelations`，自带存在性与环检测）。任一失败整体回滚。
7. 入队（D1）。三个条件同时成立才入队：任务当前是 `draft`；补丁后有指派对象；**本次调用传入了任一指派键，或显式 `queue: true`**。且 `queue: false` 时不入队。成立时——
   - 依赖未完成：不入队，任务留在草稿，`queued: false` 并在 `note` 说明「依赖完成后需再次调用或到看板入队」；
   - 否则调 `task/move.ts` 的 `executeMove(id, { column: 'assigned', groupId: 当前分组 })`。它是看板上「拖进排队中」的单点，自带首跑时间对齐与转态（`enqueueTask`），两条入口的入队规则逐字一致。

   只改标题、描述等其它字段、不带 `queue` 的调用，不会把一条已有指派的草稿顺手放出去（例如界面上带指派建的草稿，或上一笔 `queue: false` 留下的）。
8. 返回摘要。

**取消**

1. 存在性 + 工作空间归属。
2. 行类守卫：`origin='dispatch'` 拒；跨节点与待派发行拒。
3. 分档：`submitted` 拒；终态拒。
4. `await cancelTask(id)`（`task/lifecycle.ts`：`markTaskCancelled` → 中止执行 → 联动落定在途派发链 → `notifyExecutor`）。不另加归档闸，等同界面的 `task:cancel`。

## 7. 各键的写路径与校验来源

界面「编辑任务」弹窗的补丁只带标题、描述、优先级、三个指派列、循环规则、计划开始、执行位置与验收方式（`EditTaskDialog.tsx:186-202`）；截止时间、分组、父子与依赖不走这个补丁。所以 agent 入口的各键来源如下：

| 键 | 写路径 | 校验来源 |
|---|---|---|
| `title` / `description` / `priority` / `scheduledAt` / `deadlineAt` | 共用函数 `applyTaskUpdate` → `updateTask` | `applyTaskUpdate`（截止时间只有类型校验，界面不编辑这一列） |
| 三个指派列 | 同上 | `applyTaskUpdate` 里的指派目标可用性 + agent 入口的存在与归属（D11） |
| `recurrenceRule` | 同上 | `applyTaskUpdate` 里的循环规则校验与归一 |
| `groupId` | 与字段同一个事务里的 `updateTask` | 分组三重校验（`ipc.handlers.ts` 的 `assertBoardGroupValid`，或抽取后的叶子） |
| `dependsOn` / `parentTaskId` | `setTaskRelations` | 其自带的存在性与环检测 |

**共用函数的抽取**（界面通道逐字不变）：

- 从 `task/ipc.handlers.ts` 的 `task:update` 处理函数（约 `:635`–`:762`）抽出 `applyTaskUpdate(id, patch, …)`，原样带走：`assertNotDispatchRow`、`assertUpdatedAssignTargetsAvailable`、受保护字段剥离与 warn、循环规则校验（带键 `undefined` 视同未携带）、`routing` 分支（含草稿 → `pending` 提级）、`updateTask`、`notifyExecutor`。处理函数变成一行转调。
- **界面通道行为逐字不变**：既有处理函数测试一个不改即是最强的锁。界面编辑草稿任务并指派，仍然停在草稿。
- agent 通道不传 `routing`，`applyTaskUpdate` 的 `routing` 分支对它是死代码；保留不删，界面仍要走它。
- 取消不抽：`cancelTask` 已经是单点。
- executor 的目标校验 `validateTarget`（`task/executor.ts`，现为私有函数）抽成可共用的函数，executor 与 agent 入口同调；`targetSessionId` 的工作空间归属一并纳入判据。

## 8. 桥与线协议（`momo-boundary-rules`：生产者消费者成对）

- `agent/tools/task-ipc-bridge.ts`：`op` 并集增 `update` 与 `cancel`；新增两个请求函数；超时沿用 `TASK_OP_BRIDGE_TIMEOUT_MS`（30 秒）与两段中文文案（超时 / 非 fork 环境）。
- 主进程侧 `agent/agent-runner.ts` 的 `routeTaskOpToChild`（约 `:525`、`:820`）增两个 `op` 的分派；失败经 `ok: false` + 中文 `error` 回传。
- 载荷带 `ctx.workspaceId`（归属核对用）。两端同一次提交修改。
- 非 fork 环境（单测直调）走与 `create_task` 相同的分支：直接调主进程侧入口。`agent/tools/task-tools.ts` **不得静态 import** 主进程侧入口——它静态依赖 `task/lifecycle.ts`，而后者静态依赖运行时注册表与路由服务，本模块又经 `spawn-helpers` 被它们引用（`task-tools.ts:233-235` 的文件头注释记了同类静态链成环的缘由）；照 `defaultPorts()` 的先例在函数体内动态 `import()`，导入环门禁验证。
- 主进程侧入口不得被 `agent/tools/` 下的子进程工具模块静态导入（`runtime-child-electron-isolation` 与导入环门禁的既有口径）。

## 9. 目录、预置与存量

- **工具目录**：`ALL_BUILTIN_TOOLS` 64 → 66（派生，无代码改动）；目录类锁测试按既有先例更新。
- **能力面板与伴随表零改动**（D12）：两个新工具在「任务」类目各占一行（7 行 → 9 行），不带伴随工具。不给 `update_task` 挂 `list_delegation_targets` 的原因：`CapabilityPanel.tsx` 的 `toggleRow` 取消勾选时按整行名单删（`:763-773`），一个伴随挂两个宿主后，取消任一宿主行会把另一行还需要的伴随一起删掉。指派对象的 ID 发现靠三点：内置助手默认带 `list_delegation_targets`；勾过「在看板上建任务」行的智能体也带；都没有时，`update_task` 对不存在的指派对象会在报错里列出当前可指派的对象（D11）。
- **`create_agent` 的工具速查表**（`electron/resources/skills/create-agent/references/tool-catalog.md`）补两行，否则模型经 `create_agent` 给新智能体配工具时不知道有这两个工具。
- **内置助手**（`electron/resources/agents/general-assistant.yaml`）：默认工具增两个 ref，`version` 2.6.0 → 2.7.0；新增迁移（写作时最新是 098，以合入时的下一个空号为准）照 `098_momo_install_skill_tool.ts` 做「整列替换」，并更新 074 系测试的末位哨兵。
- **存量自定义智能体**：不自动加。发布说明提醒：给已有智能体勾上两个新工具，否则它仍然只能新建。
- **工具描述**：`create_task` 末尾补 D9 那一句；两个新工具的描述必须讲到——什么时候用（用户让把已有任务指派给谁、改内容、取消）、不要用新建替代修改、入队与 `queue` 的三种写法、分档规则摘要、验收方式与执行位置改不了、换人的做法是取消后新建。

## 10. 已知限制

- **看板不实时刷新**：主进程没有「任务已变更」的界面推送，看板在进入时拉取、任务详情面板 5 秒轮询——与 `create_task` 同口径。取消在跑的任务会经 `task:runChanged` 刷新那一行。看板与会话同屏时，agent 改完要等下一次拉取才看得到。
- **执行者取消自己正在执行的任务**：`cancelTask` 会中止该任务的执行流，调用方当前这一轮一起被中止，工具结果回不去——与用户在看板上点取消是同一个效应。
- **agent 发起的取消，在途派发链的回执按「用户取消」措辞**（`notifyTaskUserAction` 的现状文案）。
- **无修改留痕**：界面上看不出一个任务被哪个 agent 改过；工具调用卡片在会话时间线里可见。
- **并发编辑**：agent 与用户同时改同一个任务，后写的覆盖先写的（`updateTask` 是全字段写），与现状一致。
- **分档与界面不一致**（有意）：界面对 `assigned` 起的任务锁定编辑，agent 按分档表仍可改（Q-1：保持宽）；界面对待验收的任务可取消，agent 不可以。
- **换人重建会丢两项**：`create_task` 没有 `deadlineAt` 与父任务入参，「取消 + 照原样新建」之后这两项要由用户到看板上补。
- **`create_task` 的同类缺口未补**：给 `create_task` 传一个不存在的指派对象，任务会建成后在 executor 处落 `failed`——本次只给 `update_task` 加了存在性校验。

**后续候选**（不在本次范围）：`create_task` 补指派对象存在性校验与 `deadlineAt` / 父任务入参；主进程在 agent 改完任务后推一个 `task:changed`、渲染层照 `task:runChanged` 的订阅刷新；任务级修改留痕；在跑的任务原地换人；跨节点行支持。

## 11. 验证

### 单元与集成锁

- **抽取等价**：`task:update` 处理函数与 executor 的既有测试一个不改全绿。
- **分档矩阵**：各阶段 × 可改键全集 × 两个工具，逐格断言放行或拒绝，并断言拒绝时零写入。
- **入队**：草稿 + 指派 → `assigned` 且调度器被叫到；只改标题不入队；显式 `queue: true` 入队；`queue: false` 留草稿；依赖未完成留草稿且带 `note`；带 cron 规则且未填计划开始 → 首跑对齐到下一个时间点；排队的任务改指派不改变状态。
- **守卫**：任务不存在、跨工作空间、派发链簿记行、已归档、执行位置非本机、在账 / 承接 / 外派、`pending`、排队中清空指派、白名单外的键（三个带原因的键各一条）。
- **替换语义**：传一个指派对象清掉另两个；三个都不传不动。
- **指派对象校验**：不存在、不在本工作空间 → 拒绝且报错里列出可用对象；已停用插件的智能体 → 拒绝（`task/reception.test.ts` 的口径）；全部零写入。
- **取消**：未开工 / 在跑 / 待验收 / 终态 / 跨节点五种；在跑的取消后执行流被中止。
- **桥**：两个新 `op` 的往返、超时、非 fork 环境文案（`task-ipc-bridge.test.ts`）。
- **目录与预置**：`ALL_BUILTIN_TOOLS` 66 且两个新条目的 `tier` 是 capability；迁移的冻结名单与目录全集一致；YAML 版本与预置一致性；`create-agent` 速查表含两个新工具。
- **渲染层**：能力面板「任务」类目多两行、两行都不带伴随；勾选载荷只含该行工具。
- **源码读取型锁**：`agent/tools/task-tools.ts` 里不出现对 `status` 的直写（`updateTask(…{ status` / `transitionTaskStatus`），agent 入口不静态出现在 `agent/tools/` 的 import 里。
- **未挂靠警示**：两个新工具与 `create_task` 同款追加。
- **`priority: 10` 通过**（界面自己会写出这个值）。

### 隔离真机验收（`momo-acceptance`）

1. **复现实录**：隔离实例里让 agent 经 `create_task` 建一条无指派草稿 T-A，再经 IPC 直调 `update_task` 给它指派 → T-A 进排队、执行会话建立；看板没有多出任务。
2. `queue: false` 指派后停在草稿；到看板拖进排队能正常开工。
3. 改描述 / 优先级 / 截止时间 / 分组后，任务详情面板与看板显示新值。
4. 在跑的任务：改描述被拒、改截止时间成功。
5. 取消在跑的任务：执行中止，卡片进「已取消」。
6. 待验收的任务：改、取消都被拒。
7. **存量自定义智能体**：未勾选时工具不可见；勾选后同会话可调。
8. **内置助手**：升级后自带两个工具；能力卡「任务」组出现两行新行。
9. 界面「编辑任务」弹窗：给草稿指派后仍停在草稿；排队中的任务仍没有编辑入口（逐字不变）。
10. 主进程 `main.log` 无 error；页面 console 无 error。

**待负责人在真实模型下确认**：面对「委派 xxx 去完成 T-YYY」，agent 选 `update_task` 而不是 `create_task`（mock 模型验不了选型）；Windows 实机。

## 12. 留给实现者

- 主进程侧入口、共用函数、目标校验函数的文件名与导出名。
- 拒绝文案的具体措辞——必须是中文人话，说清「能改什么 / 为什么不行 / 出路」。
- 迁移号与迁移文件名（以合入时的下一个空号为准）。
- 事务的包法（字段、分组、关系写如何放进同一个事务）与 `notifyExecutor` 的调用位置；分组三重校验是直接用 `assertBoardGroupValid` 还是抽成叶子。
- `notifyTaskUserAction` 是否顺手带一个「发起方」参数以改准回执措辞（可不做，做了要补锁）。
- 测试文件落位（`electron/tests/` 镜像 `src/` 结构；renderer 贴源）。
- 文档回填：`AGENTS.md` 架构关键点一条、`CHANGELOG.md`、关键文档清单。

## 附录 A：读码核对清单（2026-12-24）

| 事实 | 位置 |
|---|---|
| agent 任务类工具 13 个定义，仅 `create_task` 与协作机制工具可写 | `agent/tools/task-tools.ts:6-19`、`handles()` `:1344` |
| `create_task` 带目标 `assigned`、无目标 `draft` | `task/create-status.ts:13` |
| 界面 `task:update`：部分字段补丁、剥离受保护字段（含 `groupId`）、指派 / 循环规则 / `routing` 校验、`notifyExecutor` | `task/ipc.handlers.ts:635-762` |
| 界面编辑资格仅 `draft` / `pending`，进入执行管线即锁定 | `renderer/src/lib/board.ts:55-63` |
| 界面编辑弹窗的补丁字段（不带截止时间 / 分组 / 关系键），验收方式可改，优先级写 1 / 5 / 10 | `renderer/src/components/task-board/EditTaskDialog.tsx:186-202` |
| 入队单点 `executeMove`：无目标拒、依赖未完成拒、首跑对齐、`enqueueTask` | `task/move.ts:54-119` |
| 取消单点 `cancelTask`：`markTaskCancelled` → `abortTaskExecution` → `notifyExecutor` | `task/lifecycle.ts:162` |
| 状态全集 11 个；`assigned → session_queued → in_progress` | `storage/tasks/state-machine.ts:37-65`、`task/lifecycle-runs.ts:1119` |
| `pending` 仍在产出，主要是跨节点待派发行（先落库后派发；无候选时 `routing` 保留、`delegationId` 空） | `hub/dispatch-submit.ts:358-383`、`task/ipc.handlers.ts:742-747`、`task/lifecycle-runs.ts:1132` |
| executor 放行前做目标校验，不过即落 `failed` | `task/executor.ts:151-155` |
| `task-op` 桥：`list_workgroups` / `create_routed` 两个 op，30 秒超时 | `agent/tools/task-ipc-bridge.ts:9-13,29` |
| 主进程侧分派 | `agent/agent-runner.ts:525,820` |
| 持久副作用未挂靠警示：`create_task` 的执行分支在本轮无 `source=user` 待办时追加，不阻断 | `agent/tools/shared/mandate-warning.ts`、`task-tools.ts:1462-1467` |
| 勾选列表的伴随关系 `create_task → list_delegation_targets`；取消勾选按整行名单删 | `renderer/src/lib/tool-companions.ts:18`、`components/agent/CapabilityPanel.tsx:763-773` |
| `create_agent` 的工具速查表逐个列出任务类工具 | `electron/resources/skills/create-agent/references/tool-catalog.md:56-57` |
| 内置助手默认工具整列替换的迁移先例（64 项） | `storage/migrations/098_momo_install_skill_tool.ts`、`resources/agents/general-assistant.yaml:44`（2.6.0） |
| 主进程没有「任务已变更」的界面推送（只有 `task:runChanged` / `human:changed` / `session:listChanged`） | 全仓 grep `task:listChanged` / `task:changed` 零命中；`renderer/src/App.tsx:74` |

## 附录 B：Builder Check 修订（2026-12-24）

独立评审（照设计稿排计划的视角）提出 3 个问题与 7 处与代码不符的陈述，逐条核实后裁定：

- **B1 跨节点守卫的判据太窄**（原 D7 只认 `delegationId` / `delegationRole` 非空）。外派行先落库后派发，无候选或派发失败时两列皆空，这类行能过原判据、再被自动入队，而 executor 选行不看执行位置——外派任务会在本机静默执行。改为按执行位置整体拒，`pending` 行一并拒绝，D1 只对 `draft` 触发。
- **B2 入队触发条件收紧**。原文「补丁后有指派对象就入队」会让一次只改标题的调用把界面上带指派建的草稿顺手放出去。改为：带指派键、或显式 `queue: true` 才入队。
- **B3 指派对象写前校验存在与归属**（新 D11）。幻觉出的指派对象加上自动入队，会让用户已有任务在 executor 处落终态 `failed`。`create_task` 的同类缺口不在本次范围，记入已知限制与后续候选。
- **B4 `update_task` 不带伴随工具**（新 D12）。一个伴随挂两个宿主会让能力面板取消勾选时误删，渲染层零改动更稳。
- **B5 `priority` 不设范围校验**。原文写「0–9」，但界面「高」写 10。
- **B6 写路径写清**。截止时间、分组、父子与依赖不经界面编辑弹窗的补丁，没有「弹窗那一套校验」可共用；§7 逐键列明写路径与校验来源。
- **B7 措辞订正**。G2 的「同一套」改为列明共用哪几道；G3 的「等同看板」补上待验收的例外。
- **B8 换人重建会丢截止时间与父任务关系**（`create_task` 没有这两个入参），记入已知限制。
- **B9 漏了一处消费面**：`create-agent` 的工具速查表，矩阵与 §9 同步补上。
- **Q-1（2026-12-25 定：保持宽）**：排队中的任务，agent 能不能全字段改——界面自 2026-09-30 起从 `assigned` 就锁定编辑，agent 分档表比界面宽。按负责人「继续」指示采纳设计者倾向：agent 全字段可改、界面不动。

## 附录 C：实施期修订（2026-12-25）

- **Ruling F1（executor 判据）**：`taskTargetError` 按设计 D11 新增「目标会话不属于本工作空间」判据（以及终审修复波补的「目标团队不属于本工作空间」），executor 放行前做目标校验、不过即落 `failed`——executor 既有的被测行为不变，只新增这一条拒绝（跨空间会话 / 团队目标以前能跑、现在在 executor 处转 `failed`；这类配置本身是误配）。
- **`isCrossNodeRouting` 导出**：Task 1 抽出 `update-service.ts` 时把 `isCrossNodeRouting` 一并导出（`task/create-status.ts` 的 `createTaskFromForm` 仍在用，行为不变）。
- **T5 事务内次序与 `notifyExecutor`（R-T5-1）**：外层事务内的写入次序定为 `setTaskRelations`（自带嵌套事务，降级 SAVEPOINT）→ 直接 `updateTask` 写 `groupId` → `applyTaskUpdate`（循环规则校验 / 可用性 / 字段写入，内含 `notifyExecutor`）。关系写排在 `applyTaskUpdate` 之前，使存在性 / 自身 / 环检测的抛错在通知之前发生、回滚路径走不到通知；关系被触碰且事务提交成功后，再在事务外单独 `notifyExecutor()` 一次（回滚不通知）。已知现象：字段 + 关系同笔成功时 `notifyExecutor` 会被调两次（`applyTaskUpdate` 内一次 + 事务提交后一次，去抖无害，仅关系路径锁「恰好一次」）。
- **字段校验严于 brief**：`groupId` / `parentTaskId` 是「null 或非空字符串」，只含空白的串也拒（比 brief 的「非空字符串」略严，文案为自拟；`groupId` 校验顺序：类型 → 三重纯读校验先于任何写）。
- **T9-1（未挂靠警示）**：计划 Task 9 的 `execute` 代码片段里 `hasPendingUserTodos(ctx.streamSessionId)` 漏写 `!`——按 brief 测试要求「无挂靠时附 warning」与 `create_task` 先例，实现为 `!hasPendingUserTodos(...)` 并双向锁定（有挂靠不带 warning、无挂靠带 `SIDEEFFECT_UNLINKED_WARNING`）。
- **T10-1（迁移测试改指 099）**：计划写「098 自己的测试不动」，但 098 测试的 D/E/F 断言对活目录（64 项）/ YAML 版本（2.6.0）/ 末位迁移（98）做断言，与「Task 10 后全部绿」矛盾——按 087 先例把 D/E/F 与末位哨兵改指 099（A–C 断言不动）；另更新 3 个 builtin 版本锁测试（`builtin` / `builtin-resync` / `builtin-shanhai`）与 9 个末位迁移哨兵测试（均为新事实更新，非放宽）。Ruling F2：plan 里猜的 preset 测试路径按实际存在的 `tests/agent/builtin-yaml-tier1.test.ts` 与 `tests/skill/preset-consistency.test.ts` 执行。
- **终审修复波（2026-12-25，提交 `508c5fdd`）**：
  - **D11 团队归属**：`agent/team.ts` 导出 `getTeamWorkspaceId(teamId)`；`taskTargetError` 对团队改为存在性 + 归属双判据——不存在仍报 `目标团队已解散: <id前12位>`，存在但属别的工作空间报 `目标团队不属于本工作空间: <id前12位>`；去掉 assignee 分支的提前 `return null`（其余目标列仍逐列校验），三目标全空判据相应改为 `assigneeAgentId` 也为空才成立。
  - **三选一互斥闸**：`agentUpdateTask` 归一指派三列后先数非空个数，> 1 抛人话错误「指派对象只能指定一个：assigneeAgentId / targetTeamId / targetSessionId 三选一」（零写入，不让 SQLite 触发器原话「任务委派目标三列（agent/team/session）最多一个非空」成为用户文案）。
  - **`queue: true` 但无指派对象**：草稿 + 无目标 + 显式 `queue: true` 时不入队（`queued: false`），`note` 为「任务未设置指派对象，无法入队；请同时指定 assigneeAgentId / targetTeamId / targetSessionId」。
  - **取消路径文案**：`agentCancelTask` 工作空间归属拒绝改为「该任务不属于当前工作空间，不能取消」（`agentUpdateTask` 保持「不能修改」）。
  - **外层事务改 `BEGIN IMMEDIATE`**：`agentUpdateTask` 的落库事务由 deferred 改 `.immediate()`（先读依赖图后写，按 AGENTS.md 口径防 `SQLITE_BUSY_SNAPSHOT`；嵌套的 `setTaskRelations` 事务降级为 SAVEPOINT，既有回滚用例不变）。
  - **锁补强**：`task-tools-context.test.ts` 补消费面 W3 锁——`update_task` / `cancel_task` 的 `workspaceId` 只认 `ToolContext`（args 里的 `workspaceId` 对跨空间任务不作数、对本空间任务按不支持字段拒；`cancel_task` 同类）；`task-edit-source-lock.test.ts` 加正锚（同一判定体必须能检出 `updateTask(id, { status: 'x' })` 违规样本与 re-export / 多级路径导入样本）+ 静态导入扫描放宽到任意前缀路径（`from\s+['"][^'"]*agent-task-edit['"]` 等）；`targets.test.ts` / `agent-task-edit.test.ts` 补跨空间团队、三选一互斥、queue 无目标 note 与 `schedule.nextRuns` 从对齐后 `scheduledAt` 起算的断言。
  - **变异自证**：临时去掉团队归属判据（只留存在性）→ `tests/task/targets.test.ts` 与 `tests/agent/tools/agent-task-edit.test.ts` 两条新用例红（2 failed / 61 passed），恢复后 4 文件 76 用例全绿。
- **门禁取数（2026-12-25，终审修复波之后在 `508c5fdd` 上；先 `pnpm build`（`electron/dist/main/index.js` 13:03:00），两个 workspace 依次各跑一遍）**：`pnpm build` / `pnpm typecheck` / `pnpm lint` 退 0；改动的 4 个测试文件手工 eslint 0 errors / 0 warnings；`electron` 全量 **824 文件 / 10170 用例**（820 文件 / 10149 用例通过，1 文件 / 1 用例失败 = 既有环境问题 `tests/sandbox/seatbelt-behavior.darwin.test.ts › 允许：同一探针应用被拉起`，本分支零 sandbox 改动，3 文件 / 20 用例平台条件跳过；较修复波前 10162 净增 8 用例：agent-task-edit +3、targets +1、task-tools-context +3、source lock +1）；`renderer` **319 文件 / 5347 用例全绿**。
- **并入 main 与打包（2026-12-25）**：以 `--no-ff` 合并为 `4b69872a`（无冲突；main 侧同期多两个纯文档提交——文件模块优化设计稿与计划）；三处版本号升至 `2.1.0-alpha.104`、CHANGELOG 本特性小节标题改「alpha.104 打包」；合并结果上重取全量门禁（见 CHANGELOG「合并门禁」条与 AGENTS.md 条目）：build / typecheck / lint 退 0，electron 824 文件 / 10170 用例（唯一失败 = 既有环境 seatbelt 探针），renderer 319 文件 / 5347 用例全绿。
