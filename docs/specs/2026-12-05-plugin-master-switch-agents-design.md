# 2026-12-05 插件总闸覆盖插件智能体（附：资源库随工作空间切换）设计

> 状态：**已批准**（用户 2026-12-05 批准设计并指示开始实施；brainstorming 对话定稿于同日：用户选定「插件智能体与 MCP / 技能同等对待」与做法「标记 + 动作闸」）。实施计划：`docs/plans/2026-12-05-plugin-master-switch-agents.md`。
> 独立评审（实施者检查，2026-12-05）提出 5 个问题，已回填为设计者裁定 R16–R21、矩阵行 44–49 与 §5 的已知限制；它指出的 4 处事实偏差（加入入口是 `agent:addMember`、`agent:list` 有第三个不带工作空间的调用点、启用的第三个写入点、行 43 的锚点）已就地改正。
> 上游：`2026-10-21-plugin-scoped-activation-design.md`（插件按工作空间激活）。本设计把它的「总闸」从 MCP / 工具 / 技能 / 面板 / 服务 / 配置扩展到**插件自带的智能体**；10-21 设计的其余部分不变，落地后在它的 §2 就地加注。
> 文中「用户裁定」= 用户明确决定；「设计者裁定」= 设计者替用户决定，用户可否决。裁定编号见 §9，做法取舍见 §10。
> 行号以 `main@6105bde2` 为准。

## 0. 一句话

插件在某个工作空间停用后，它自带的智能体在这个工作空间里**保留但不可用**——不进任何「可选 / 可派发 / 可指派」的名单，不能启动，不被拉起；重新启用后原样恢复。数据一行不动：一个判定函数、一道拉起总闸、各入口提前拒绝。另修一个确定的 bug：资源库的插件启停开关不随工作空间切换刷新。

## 1. 问题

### 1.1 资源库的插件开关不跟工作空间走（确定的 bug）

- 资源库视图在 `MiddlePanel` 里先于工作空间守卫分发（`renderer/src/components/layout/MiddlePanel.tsx:135`，注释还写着「不需要 workspace 上下文」——那是 10-21 插件改为按工作空间启用之前的结论），不随工作空间切换重挂载（`MainLayout.tsx:81` 的 `<MiddlePanel />` 没有 key）。
- `useResourceStore.load()`（`renderer/src/stores/resource.store.ts:216`）在调用时读活动工作空间并随 `resource:list` 下发。插件的 `enabled`（`electron/src/main/plugin/resources.ts:40`）与插件源 MCP / 技能 / 智能体行上的 `pluginDisabled`（`electron/src/main/resource/custom.ts:58,97,144`）都按它计算。但 `load` 只在挂载、切类型页、切来源、写操作、`resource:changed` 后触发——**切工作空间不触发**。
- 后果：开关（`ResourceCard.tsx:288` `checked={item.plugin.enabled}`）与「已启用 / 已停用」徽标停在上一个工作空间；而点击时写入的是**当前**工作空间（`ResourceLibraryView.tsx:259`）。在一个其实已停用的工作空间里开关显示「开」，点一下写入「停用」（本来就是），提示「已停用插件」，重拉后才显示「关」——要点第二次才真的启用。
- 同源受影响：MCP / 技能 / 智能体页的「插件已停用」徽标、来源计数（都由同一份 `items` 派生）。

### 1.2 插件停用了，它自带的智能体还在用（设计缺口）

10-21 设计的模型是两层正交：总闸（工作空间启用插件）管「能力池是否可用」，授权管「哪个 agent 拥有能力」。它裁定了「停用后 MCP / tool / skill 失效」，**没有提插件自带的智能体**。现状（核对范围：`isPluginEnabled` 全部调用方 + `electron/src/main/agent/` 下所有提到 plugin 的文件）：

- **MCP / 工具 / 技能**：生效层已关——spawn 侧过滤（`agent/spawn-helpers.ts:497-529`）、`getOrStartMcp` 的插件守卫（`mcp/host-manager.ts:166`）、hooks / 面板 / service 各自的闸。展示层按 10-21「管理面保留行 + 徽标」保留卡片；但插件源卡片上「插件已停用」旁边**同时挂着绿色「已安装」**（`ResourceCard.tsx:235-246`——插件源行没有 `mcp` 字段，落进 else 分支），看着像开着。
- **插件智能体**：定义是全局行（`agent_definitions`，`source='plugin'`，id 形如 `plugin:<pluginId>:<slug>`，`plugin/agent-sync.ts`），加入工作空间走成员制。agent 域里没有任何一处按插件启停判定：
  - 「添加智能体到工作空间」照列（`agent/AddAgentDialog.tsx:41` → `agent:list` → `listAgentDefinitions` 不过滤，`agent/agent-queries.ts:120`）；
  - 已加入的成员可以启动（`agent:assign` / `agent:start` handler 无检查，`agent/ipc.handlers.ts:343,428`）；
  - 可以被派发（`buildDispatchSnapshot` 只 JOIN 成员与定义，`spawn-helpers.ts:111`）；
  - 会被懒拉起（`ensureMemberRuntime` → `buildMemberRuntimeOpts` → `buildSpawnOpts`，`agent/start-chain.ts:30`、`agent/member-runtime-opts.ts:30`）；
  - 可以被指派看板任务（executor 的 `validateTarget` 只查成员在不在，`task/executor.ts:282`）。

所以今天停用插件只让它失去插件的 MCP / 工具 / 技能，agent 本体照常运行。

## 2. 用户的模型（已确认）

用户 2026-12-05 对话确认的行为：

- 插件在工作空间里停用后，它自带的智能体**和 MCP / 技能同等对待：停用即不可用**。
- 正在跑的立刻停：在途派发链落定并回执，名下在跑的看板任务转「已暂停」，原因写明「所属插件已停用」。
- 已加入的成员在成员列表里**保留**、显示「插件已停用」，启动不可用，仍可移除。
- 停用期间：不能加入工作空间、不能作为协作会话目标、不能进团队或当队长；已有会话和团队不动，成员标「插件已停用」、不会被叫起，从团队建会话时跳过；它是队长 / 会话主 agent 时建会话、发消息被明确拒绝；它是工作空间默认智能体时快速会话走现有引导；看板上指派给它的任务不启动、原地等待；跨节点委派给它被拒。
- 重新启用后全部自动恢复：成员关系、团队、任务、默认智能体设置都没动过。
- 顺带的展示修订：插件停用时它的 MCP / 技能 / 智能体卡片不再同时显示绿色「已安装」；插件详情照常列「提供的能力」，停用时加一行提示。

## 3. 方案

### 3.1 判定函数（唯一真相源）

新模块 `electron/src/main/agent/definition-availability.ts`，叶子模块，只依赖 `plugin/registry`（`isPluginEnabled`）与 `storage/db`：

```ts
export type AgentUnavailableReason = 'plugin_disabled';

/** 插件智能体定义 id（plugin:<pluginId>:<slug>）→ pluginId；非插件定义 → null */
export function pluginIdOfAgentDef(defId: string): string | null;
/** 这个定义在这个工作空间是否可用；不可用返回原因。非插件定义恒为 null（可用）。 */
export function agentUnavailableReason(defId: string, workspaceId: string): AgentUnavailableReason | null;
/** 按成员实例判（入口用）：成员不存在 → null。 */
export function memberUnavailableReason(instanceId: string): AgentUnavailableReason | null;
/** 总闸与各入口共用：不可用即抛中文错误（§3.6），可用时零副作用。 */
export function assertAgentDefAvailable(defId: string, workspaceId: string, displayName?: string): void;
```

规则：

1. **每次现算**，读 `plugin_enablements`，不落第二份状态（R1）。落了就会和启停表漂移——那正是这次要修的那类不一致。
2. 只看定义 id 前缀与启停表。插件 `missing` 态（目录丢失）不在判定里，沿用现状（§5）。
3. 非插件定义不触库，直接返回 null——builtin / custom / marketplace 智能体在没跑迁移的测试库里照常可用。

### 3.2 契约：列表结果带「不可用原因」

新增字段，不改任何旧字段的语义（boundary-rules 第 3 条）：

| 载荷 | 新增字段 | 生产点 |
|---|---|---|
| `WorkspaceAgentMember`（`agent:listMembers`、`agent:addMember` 返回值、`team:list` 里展开的 members） | `unavailableReason: AgentUnavailableReason \| null` | `rowToMember`（`agent-queries.ts:101`）——行里已有 `agent_definition_id` 与 `workspace_id`，直接算。全部成员清单自动带：`listMembers`、团队的 `loadMembersByTeam`（`agent/team.ts:45`）、`getMemberByInstanceId` |
| `SessionMemberInfo`（会话成员面板、@ 菜单、路由选目标的数据源） | 同上 | `getSessionMembersInfo`（`im/session-ops.ts:382`）——SELECT 补 `a.workspace_id` |
| `AgentDefinition`（`agent:list(workspaceId?)`） | 同上；**未传 workspaceId 时不附该字段**（`undefined`，视为可用） | `listAgentDefinitions(workspaceId)`（`agent-queries.ts:120`）——参数语义改为「可用性判定的工作空间上下文」：不过滤，返回仍是全部定义（R15） |

三处都是**可选**字段（`?: AgentUnavailableReason | null`），缺省 = 可用（实施期修订，2026-12-05：仓库里大量测试夹具用字面量构造这些对象，改成必填会大面积破坏 typecheck）。

- `lastRunning` **语义不变**（仍是 DB 里的在线意图）。被挂起的成员可能 `lastRunning=true`，所以渲染层判「在线」一律经 §3.4 的 helper，不直接读它（R2）。
- 镜像改动：`renderer/src/ipc/types.d.ts` 三处接口 + 新类型；`electron/src/main/agent/types.ts`、`im/session-ops.ts`。预加载透传不改。两个 workspace 都要 typecheck。
- `agent:list` 的三个不带工作空间的调用点改为带活动工作空间：`agent/AddAgentDialog.tsx:41`、`agent/TeamDialog.tsx:61`、`layout/MainLayout.tsx:40`。最后一处也要改：它加载的 definitions 供名字映射用，本身不需要可用性，但不带工作空间的加载会把 store 里的 `unavailableReason` 整体刷成 null，和「添加智能体」弹窗自己的加载之间有先后竞态。

### 3.3 生效层

**(a) 拉起总闸。** `assertAgentDefAvailable` 抛带类型的错误 `AgentUnavailableError`（message 即 §3.6 的中文）。它在两处把关：

1. `buildSpawnOpts` 首行（`spawn-helpers.ts:404`）——快速失败、错误干净。四条拉起路径都经它：手动启动（`agent:start`、`agent:addMember`）、开机恢复（`initTaskDrivenRuntime`）、消息 / 任务懒拉起（`ensureMemberRuntime` → `buildMemberRuntimeOpts`）、配置变更的池内重配置（`doReconfigureScope` → `buildMemberRuntimeOpts`）。
2. `registerTaskDrivenRuntime` 首行（`runtime-registry.ts:173`，同步函数，紧挨着写注册表之前）——按实例复核（`memberUnavailableReason(instanceId)`），不可用就抛、不注册（R19）。这一刀堵一个竞态窗口：拉起链在首行闸之后还有 `await resolveModelLimits`（`spawn-helpers.ts:429`），停用瞬间在途的拉起可能在 suspend 之后才注册，留下一个停用插件的在册 runner——runner 在册时路由不再拉起，也就不再过闸。注册与 suspend 的销毁都是主线程上的同步段，先后各有确定结局：suspend 先完成，复核读到「已停用」而拒绝；注册先完成，被 suspend 销毁。

其余三点：

- 懒拉起失败的用户可见面：`routeUserChat` 的失败气泡（`router-service.ts:633` → `writeSpawnFailureBubble`，`:1212`）的标题今天写死「模型服务不可用」。改为按错误类型切标题——`AgentUnavailableError` → `智能体未能启动：所属插件在本工作空间已停用`，其余错误的标题与正文逐字不变（R18）。不经 `sendUserMessage` 预检、会走到这个气泡的路径：待派发队列冲刷（`im/session-service.ts:210`）、跨节点人工介入（`hub/remote-intervene-bridge.ts:789`）、停用后晚到的拉起。
- 开机恢复在 `buildSpawnOpts` **之前**显式跳过不可用成员并记一条 info（`init-runtime.ts:44` 的过滤层级加一条）——否则每次启动、每个此类成员一条 warn。
- 重配置路径对不可用成员是空转：它们没有活作用域，`reconfigureMemberRuntime` 不做事。

**(b) 动作入口提前拒绝。** 中文错误、零副作用。闸加在入口，不加进服务层原语（R3，理由见表后）：

| 入口 | 位置 | 行为 |
|---|---|---|
| 加入工作空间 | **`agent:addMember` handler**（`agent/ipc.handlers.ts:112`——渲染层「添加智能体」走的就是它：模型兜底 + 加成员 + 立即启动）；`agent:assign`（`:343`，只有 e2e 在用）；agent 工具 `opAddMember`（`agent/resource-ops.ts:958`） | 拒绝。闸必须在 handler 首行：`agent:addMember` 走到 `buildSpawnOpts`（`:149`）之前已经写了模型绑定（`:124`）和成员行（`:140`），只靠总闸做不到零副作用 |
| 启动 | `agent:start` handler（`:428`） | 拒绝（总闸兜底） |
| 设为默认智能体 | `workspace:setDefaultAgent`（`workspace/ipc.handlers.ts:126`） | 拒绝；传 `null`（清除）照常 |
| 协作会话 | `createCollabSession`（`im/session-ops.ts:224`，`session:createCollab` 与委派进站的唯一入口） | `agent` 目标不可用 → 拒绝；`members` 目标里有不可用成员（不论是否主 agent）→ **整笔拒绝**；`team` 目标队长不可用 → 拒绝，非队长成员不可用 → 剔除后建（R11） |
| 快速会话 | `createQuickSession`（`:198`） | 默认智能体不可用 → 抛 `NoDefaultAgentError`（走现有引导） |
| 团队 | `team:create` / `team:addMember` / `team:setLeader` 三个 handler（`agent/ipc.handlers.ts:486,562,554`）；agent 工具 `opCreateTeam`（`resource-ops.ts:1422`） | 拒绝 |
| 发消息 | `sendUserMessage`（`im/session-service.ts:335`） | 见 (d) |
| 任务指派 | `createTaskFromForm`（`task/ipc.handlers.ts:184`）、`task:update`（`:547`，补丁带指派对象或目标团队时）、agent 工具 `create_task`（`agent/tools/task-tools.ts`——agent 工具里没有改任务工具） | 指派成员不可用、或目标团队队长不可用 → 拒绝 |
| 启动任务 | `startTaskAndKickoff`（`task/lifecycle.ts:77`——`task:start` 与看板拖入「进行中」同源，`task/move.ts:117`） | 接待者不可用 → 在 `startTask` 之前拒绝，任务留在原状态（R20） |
| 恢复已暂停的任务 | `resumePausedTask`（`task/lifecycle.ts:125`——`task:resume` 的 paused 分支与 move 同源） | 同上。这正是停用后任务所处的状态，卡片上带着「所属插件已停用」的暂停原因，用户很可能先点恢复 |
| 答复人工请求 | `answerHuman`（`task/lifecycle-runs.ts:967`，`human:answer` 的本地直达；投递经 `deliverHumanAnswer`，`task/human-answer-inject.ts:44`） | question / manual_action / tool_gate 三类：投递目标（会话队长）不可用 → 在写入答复之前拒绝，请求保持待答复（R17）。acceptance 不经此通道 |
| 跨节点委派进站 | `resolveAgentInstanceProduct` / `resolveAgentInstanceByNameProduct`（`hub/delegation-ports.ts:177,192`） | 不可用 → 返回 null，走既有「找不到智能体」的拒绝分支（`hub/delegation-runner.ts:840`） |

R20（设计者裁定）：启动与恢复这两条路径**不经执行器**——会先走完 `startTask` 的事务（建执行会话、转 `in_progress`、开 run，`task/starter.ts:102`）再发 kickoff。接待者不可用时如果让 kickoff 静默跳过，会留下一个没人驱动的 `in_progress` 任务；如果让 kickoff 抛错，`startTaskAndKickoff` 的 catch 会 `failRun`（`lifecycle.ts:104-115`），踩中反目标「判失败」。所以和其它入口一样先拒绝。拒绝而不是「转回 assigned 交执行器等待」：不改状态机的边，和「停用期间不能指派新任务」同一口径；启用后由用户再点一次启动 / 恢复，与 R5 一致。

R17（设计者裁定）：人工答复为什么也要先拒——`answerHuman` 是先落 answered 再投递的；投递目标被挂起时 `routeUserChat` 的拉起会被总闸拒绝，结果变成「请求显示已答复、agent 没收到」，启用后也没有补救入口。先拒并提示，请求保持待答复，启用后重答一次。

R3（设计者裁定）：`addMember`（`agent/crud.ts:246`）、`createTeam`（`agent/team.ts:75`）等**服务层原语不加闸**。镜像落位（`hub/mirror-applier.ts` `applyConfig` 整体置换成员与团队）、引导落库（`onboarding/plan-applier.ts`）、预置团队（`agent/preset-team.ts`）都直接调它们，必须原样复制配置。复制进来的不可用成员按 §3.1 的判定自然不可用，不需要、也不能被拒。

R11（设计者裁定）：`members` 目标里选了不可用成员为什么整笔拒绝而不是悄悄剔除——用户明确选了三个，结果只建了两个，是静默改写用户输入；团队目标是另一回事，团队的成员关系跨启停长期存在，不剔除就没法给「含有一个停用插件智能体的团队」建会话。

**(c) 名单排除。** 「可选 / 可派发 / 可指派」类清单不列不可用成员：

| 清单 | 位置 | 做法 |
|---|---|---|
| 主 agent 的派发快照 `subAgents` | `buildDispatchSnapshot`（`spawn-helpers.ts:111`） | SQL 补 `d.id`，取回后经判定函数过滤。不可用成员**同时不计入**「有效成员数 > 1」——只剩队长的会话不注入派发工具 |
| agent 工具 `list_delegation_targets` | `agent/tools/task-tools.ts:662` | agents 不列不可用成员；队长不可用的团队不列 |
| agent 工具 `resource_list` | `resource-ops.ts:373` `opList` | agents（按工作空间判）与 members 都不列不可用的 |
| 跨节点节点查看 | `hub/view-server.ts:323` `assembleWorkspace` | `agentMembers` 不列不可用成员；队长不可用的团队不列，其余团队的成员名只列可用的（R9） |

不改的（数据反查 / 描述性，裁定保留）：历史消息署名反查（`im/session.ipc.handlers.ts:383`）、`agent/inflight-view.ts` 名字表、`im/context-expander.ts:181` 会话元信息的成员名、`session-tools.ts` 的 `buildNameMaps`、`agent/effective-capabilities.ts`、`mcp-config.ts` / `resource/plugin-dedup.ts` / `hub/ownership.ts` / `resource/catalog-adapter.ts` 里的定义查询、LLM 会话命名（`im/session-naming.ts`——用队长定义的模型绑定发一次直连请求，不运行 agent）、记忆提取。

R9（设计者裁定，**细化了对话里的一句话**）：对话里说的是「节点快照不再把它列为可委派目标」。落下来分两半——真正生效的是**委派进站被拒**；供别的节点浏览目标用的**节点查看**不列它。**节点快照（`hub/snapshot-builder.ts:512`）不改**：它是配置面的忠实描述，不是委派目标清单；镜像端按同一判定派生出同样的不可用（镜像会同步插件启停，`mirror-applier.ts:751`），滤掉反而让镜像端的成员 / 团队随本机启停来回增删。

**(d) 发消息与只读态**（R10）：

- `sendUserMessage`：先用既有逻辑在全成员里选目标（`pickRoutingTarget`，`session-service.ts:309`）。**目标不可用**时——
  - 用户消息：**不落库**，在 `insertMessage` 之前抛 `主 agent「X」所属插件在本工作空间已停用——启用插件后再发送，或 @ 一位可用成员`（@ 到的是不可用成员时主语换成那个成员）；
  - 系统 kickoff：不派发、记 warn，返回值照常。这只是兜底——启动与恢复两条路径已在入口拒绝（R20），执行器也已跳过（见 (e)）。
  - 目标本来就选不出（会话没有队长的既有情形）：**行为不变**——落库、不派发。
- 「会话只读」判定扩一条：**成员全部不可用 = 只读**，与既有的「成员全部失效」并列。判定单点 `sessionMembersReadOnly(members)`：主进程 `im/session-ops.ts` 一份（`sendUserMessage` 的返回值用它）；渲染层 `session.store` 的三处派生改调同名 helper（`loadMembers:479`、`selectSession:351`、`sendMessage:643` 用主进程返回值），契约测试读主进程源码对齐。
- 渲染层的只读提示按原因给文案（§3.6）。

**(e) 执行器。** `TaskExecutor.launch`（`task/executor.ts:138`）最前面加一步「接待者可用性」。接待者按任务目标三选一：指派成员；无指派时目标团队的队长；两者皆无时目标会话的队长（`getSessionMembersInfo` 里 `isLeader` 的那个）。接待者**存在且不可用** → 本轮跳过：返回 false、不占槽、不改状态，行留在 `assigned` / `session_queued`，记一条 info。启用插件后 `notifyExecutor()` 让它们照常放行（U5）。

接待者不存在（无队长会话）的既有情形不在这一步里，行为不变。

「谁是接待者」的判定抽成一个叶子模块 `task/reception.ts`（`taskReception(task)` → 接待成员或 null；`taskReceptionUnavailableReason(task)`），执行器、`startTaskAndKickoff`、`resumePausedTask` 共用——三处各写一份就会漂移。`task/resume.ts` 里断点续跑已有一份相近的「决议执行 agent」（assignee > team leader > 断点流 agent），实施时核对能否复用它的前两级。

**(f) 停用 / 启用时的运行时处置。** `rebuildWorkspaceRuntimes`（`plugin/reload.ts:90`）是 `plugin:setEnabled` 与镜像启停（`hub/mirror-applier.ts:539` `rebuildAfterPluginEnablement`）共用的单工作空间生效链。加一个显式方向参数，两个调用点都传：

```ts
export async function rebuildWorkspaceRuntimes(
  pluginId: string,
  workspaceId: string,
  opts: { invalidateMcpNames?: string[]; pluginAgents?: 'suspend' | 'release' },
): Promise<void>
```

- **停用（`suspend`）**：新增阶段零——对该工作空间内属于这个插件的全部智能体成员逐个 `suspendAgentRuntime`；阶段二的重配置循环跳过不可用成员。既有顺序「先失效 MCP 池、再逐成员重配置」（12-02 设计 D4 / D9）不变，阶段零挂在最前。
- `suspendAgentRuntime(instanceId, trigger)`（`agent/runtime-registry.ts` 新导出）= 成员级停止的运行时面，**不写 `last_running`**：暂停名下在跑看板任务、销毁全部作用域运行时、止损（在途派发链落终态并给主 agent 回执）。从 `stopAgentRuntime`（`:624`）的成员分支抽出这三步共用；成员级停止多一步 `UPDATE last_running = 0`，既有调用点逐字不变。
  - R4：**不动 `last_running`**。它是用户的在线意图，停用可逆，启用后要原样恢复。不选「停用时写 0、启用时写回 1」——分不清「被总闸关掉的」和「用户自己停掉的」，会覆盖用户的下线意图。
  - 触发源 `{ by: 'system', cause: '所属插件已停用', suspended: true }`。`AgentStopTrigger` 增加可选的 `suspended` 标记：任务暂停原因与止损回执正文都据它选模板，既有调用点不传、文案逐字不变（同一个来源，守住 runtime-registry 里「暂停原因与对话里的止损回执必须同源一致」的既有约束）。
  - **暂停范围**（R21）：与手动停止逐字同一口径——只暂停**指派给它**的 `in_progress` 任务（`pauseRunningTasksForAgent`，`runtime-registry.ts:690`）。无指派、由它当队长接待的团队任务，以及 `waiting_human` 的任务，不随挂起转暂停。这是手动停止今天的既有范围，本设计不扩大；后果写在 §5 的已知限制里。
  - **止损回执**（R16）：`settleChainsOnAgentStop` 的两处正文模板（`router-service.ts:3136-3145`）给挂起各加一个变体，不再说「已被系统重启」、也不再无条件地说「可用 dispatch_followup 续作」——在跑链与排队链的逐字文案见 §3.6。链的停止类别仍是 `runtime-restarted`（不新增类别：它在代码里的语义是「系统停掉了运行时」，界面标题「被系统中止」对挂起同样成立）。
  - R5：**已暂停的任务不自动续跑**，与手动停止后再启动一致，由用户 / 队长恢复。「原样恢复」指成员关系与可用性，不含替用户续跑被暂停的任务。
- **启用（`release`）**：无运行时动作，下次消息 / 任务自然拉起；`notifyExecutor()` 放行等待中的看板任务。启用方向的收尾（`notifyExecutor()` + 广播）抽成一个小函数。
- 启用还有**第三个写入点**：安装 / 重装（`plugin/installer.ts:322`，在安装它的那个工作空间写 `enabled=1`），不经 `rebuildWorkspaceRuntimes`。可用性是现算的，功能不受影响；但重装同一个 dev 插件（成员行还在）时，等待中的任务要等 30 秒兜底扫描才放行。安装链在 `activateDeclarativeComponents` 之后也调一次那个收尾函数。
- 两个方向都在写完后 `broadcastSessionListChanged()`，渲染层据此刷新（§3.4 末条）。

### 3.4 可见层（渲染层）

通则（R6）：

- **候选类**（加入工作空间、建会话选成员、建团队 / 改队长、选默认智能体、看板指派对象、@ 菜单）：**不列**不可用的插件智能体——与 MCP / 技能候选「停用插件的能力不列」同一规则。
- **管理类**（成员卡片、会话成员面板、团队成员、看板卡片上的执行者）：**保留并标「插件已停用」**；启动、设为默认禁用；移除、编辑照常。
- **反查类**（历史署名、在途面板名字）：不动。

新 helper `renderer/src/lib/member-status.ts`：`memberStatus(m)` → `'unavailable' | 'online' | 'offline'`、`isMemberOnline(m)`、`availableMembers(list)`、`sessionMembersReadOnly(members)`。渲染层判「在线」一律经它（R2）。

**源码读取型回归锁**：`renderer/src` 的生产代码里 `.lastRunning` 只允许出现在 helper、类型文件与一份允许清单里（先例：`electron/tests/agent/runner-lookup-lock.test.ts`）。没有这道锁，「保留 `last_running`」就会被漏改的展示点变成「显示运行中」。

**刷新**：`session:listChanged` 的渲染层处理（`session.store.ts:775`）在 `pullSessionList()` 之后补两步——重拉当前会话成员（`loadMembers(activeSessionId)`）、重拉当前工作空间的 agent 成员（`useAgentStore` 的 `loadMembers`）。主进程在启停两个方向写完后都广播（§3.3(f)）；没有这一步，停在会话视图里切去资源库启停插件再回来，成员标记还是旧的。

逐点裁定见 §6。

### 3.5 资源库（问题 ① 与展示修订）

1. **切工作空间重拉**（R14）：给 `useResourceStore` 加一个幂等订阅入口（与 `initResourceChanged` 同款，`resource.store.ts:398`，由 `ResourceLibraryView` 的挂载 effect 一并调用）——订阅 `useWorkspaceStore`，活动工作空间 id 变了就 `get().load()`。`loadSeq` 丢弃过期响应（连切两次时后到的旧响应不落地）。没有活动工作空间（标签全关）时不拉。
   - 订阅挂在 store 而不是视图的 effect 上：`items` 是全局单例；订阅常驻、幂等，与 `resource:changed` 订阅同一口径。
   - 不选「按工作空间重挂载整个视图」：每次切换丢滚动位置和打开的详情，还重拉一次 hub 目录。
2. **插件源卡片**（R13）：`pluginDisabled` 为真时不再显示绿色「已安装」（`ResourceCard.tsx:235-246` 加一个前置分支），只留「插件已停用」。
3. **插件详情**（R7）：插件在当前工作空间停用时，「提供的能力」上方加一行提示（§3.6）。清单**照列**——它描述的是插件包，不是本工作空间的生效面。`getPluginDetail`（`plugin/inventory.ts:32`）的工具组今天按工作空间启停过滤（停用时为空），与 MCP / 技能 / 智能体三组口径不一致：改为**四组都不按启停过滤**。
4. **设置页「插件」分区**（`settings/PluginSettings.tsx`）：配置表单照列全部插件，不改——配置保存后要等插件启用才生效，这是既有语义。

### 3.6 文案（逐字）

| 场景 | 文案 |
|---|---|
| 界面标记（成员卡片、会话成员、看板执行者、团队成员） | `插件已停用`（与资源库既有徽标同文） |
| 加入工作空间 | `所属插件在本工作空间已停用，无法加入：「X」` |
| 启动 / 拉起总闸 | `无法启动「X」：所属插件在本工作空间已停用` |
| 注册时复核（此处取不到显示名） | `无法启动：所属插件在本工作空间已停用` |
| 设为默认智能体 | `「X」所属插件在本工作空间已停用，不能设为默认智能体` |
| 协作会话 | `「X」所属插件在本工作空间已停用，不能作为会话成员`；团队：`团队「T」的队长所属插件在本工作空间已停用，无法创建会话` |
| 团队 | `「X」所属插件在本工作空间已停用，不能加入团队或设为队长` |
| 发消息 | 目标是队长：`主 agent「X」所属插件在本工作空间已停用——启用插件后再发送，或 @ 一位可用成员`；@ 到的是不可用的非队长成员：`「X」所属插件在本工作空间已停用——启用插件后再发送，或 @ 一位可用成员` |
| 任务指派 | `指派的智能体「X」所属插件在本工作空间已停用`；团队：`团队「T」的队长所属插件在本工作空间已停用` |
| 暂停原因（任务详情可见） | `agent 运行时已被系统停止（所属插件已停用）` |
| 止损回执（在跑链） | `子 agent 运行时已被系统停止（所属插件已停用）· 已产出文件变更 N 处 · 工具调用 N 次（截至停止）。产出已落盘，插件启用后可用 dispatch_followup(T) 续作。` |
| 止损回执（排队链） | `子 agent 运行时已被系统停止（所属插件已停用），任务尚未开始执行。插件启用后可用 dispatch_followup(T) 续作。` |
| 启动任务 | `任务「T」的执行智能体「X」所属插件在本工作空间已停用，启用插件后再启动` |
| 恢复已暂停的任务 | `任务「T」的执行智能体「X」所属插件在本工作空间已停用，启用插件后再恢复` |
| 答复人工请求 | `该请求的接待智能体「X」所属插件在本工作空间已停用——启用插件后再答复` |
| 拉起失败气泡的标题 | `智能体未能启动：所属插件在本工作空间已停用`（`||details||` 之后照旧带总闸那句） |
| 止损回执的触发原因 | `所属插件已停用` |
| 会话只读提示 | `会话的智能体所属插件已停用，会话只读（历史可查看）` |
| 插件详情提示行 | `所属插件在当前工作空间已停用，以下能力不可用` |

### 3.7 界面预览门禁

R8（设计者裁定，可否决）：按 P1 处理。本设计新增七处用户可见的停用态，用户确认的是行为与文案、没有看过样子：成员卡片状态胶囊（第三态）、成员卡片的操作行、会话成员面板徽标、会话只读提示、看板卡片与任务详情的执行者标记、团队成员与队长标记、资源卡与插件详情的停用态。实施 renderer 部分之前出一份静态预览 `.omo/previews/2026-12-05-plugin-master-switch-agents.html`（明暗双主题、before / after、项目真实 token），确认后落码，落码后按定值清单逐项核对。

想省掉这一轮，可以把这七处降为 P2（文案已定、都是既有组件里加一个状态），在设计评审时说一声即可。

## 4. 行为表（改后）

| 场景 | 结果 |
|---|---|
| 工作空间 A 启用插件 P，B 没启用；P 自带智能体 X 已加入 A 和 B | A 里 X 一切照常；B 里 X 标「插件已停用」，不能启动、不在派发工具与 @ 菜单里、不能被指派新任务 |
| 在 A 停用 P | X 正在跑的回合中断：在途派发链落定并回执，名下在跑看板任务转「已暂停」；X 的运行时销毁；X 仍在成员列表里，标「插件已停用」 |
| 停用期间 | 发给 X 的消息不落库并提示；加入 / 建会话 / 进团队 / 设默认 / 指派新任务 / 委派进站全部被拒；已排队的任务原地等待，卡片上执行者标「插件已停用」 |
| 停用期间手动启动指派给 X 的任务，或恢复因停用被暂停的任务 | 被拒并提示「启用插件后再启动 / 再恢复」，任务留在原状态 |
| 停用期间答复 X 的提问 / 授权卡 | 被拒并提示，请求保持待答复 |
| 重新启用 P | X 恢复可用；成员关系、团队、默认智能体设置未变；等待中的看板任务自动放行；已暂停的任务不自动续跑 |
| 应用重启（P 在 B 停用，X 在 B 的在线意图为「在线」） | 开机恢复跳过 X，一条 info |
| 资源库插件页开着切工作空间 | 开关与徽标立即切到当前工作空间 |
| 新建工作空间 | 所有插件默认停用（10-21 设计不变），插件智能体在该工作空间不可加入——启用插件后可以 |

## 5. 非目标与反目标

非目标：

- 不改 MCP / 工具 / 技能 / hooks / 面板 / service 的停用语义。
- 不处理插件 `missing` 态（安装目录丢失）下的智能体可用性——另一个状态，沿用现状。
- 不改 `last_running` 的含义。
- 不做「停用插件时的二次确认 / 影响面预查」。停用现在会打断在跑的智能体并暂停任务，一个像「停用预设」那样的披露式确认是有价值的后续项，本设计不做。
- 跨节点出站（把任务委派到别的节点）不在范围；只管进站与节点查看。

已知限制（都是既有口径的沿用，写明以免当成遗漏）：

- **暂停范围同手动停止**（R21）：无指派、由它当队长接待的团队任务不随挂起转暂停——回合被打断后任务停在「进行中」，启用后要手动暂停再恢复。`waiting_human` 的任务也不转暂停，停用期间它的请求不能答复（R17），可能等到超时策略生效。
- **排队中的派发链账本行**：失败原因沿用既有系统触发文案「子 agent 运行时已被系统重启，任务未开始执行（可续派）」。它只按停止类别取常量、不带原因；带上要改 dispatch-registry 的链句柄，本设计不做。链本身的状态标题「被系统中止」是准确的。
- **委派进站被拒的文案**：沿用既有的「找不到智能体」那句，不细化成「所属插件已停用」。

反目标（做到任何一条就是把设计改回去）：

- 在 `listMembers` / `listAgentDefinitions` 里把不可用成员过滤掉（做法一，§10）。
- 给 `addMember` / `createTeam` 加拒绝。
- 把 `lastRunning` 改成「在线且可用」，或停用时把 `last_running` 写 0。
- 给接待者不可用的任务判失败。
- 把不可用性落成第二份持久状态（成员表加列、快照表等）。

## 6. 消费面矩阵（裁定表）

列的含义：**新装** = 刚装的插件（只有安装它的那个工作空间启用）；**存量** = 已经加入各工作空间的插件智能体成员（升级后按判定变为不可用，无需迁移）；**builtin** = 系统预置 / 自定义 / 市场智能体（非插件来源，恒可用）。机械枚举的锚点与行号见 `.omo/feature-matrices/2026-12-05-plugin-master-switch-agents.md`。

| # | 消费点 | 分类 | 新装 | 存量 | builtin | 裁定 |
|---|---|---|---|---|---|---|
| 1 | 判定函数 `agent/definition-availability.ts`（新） | 数据通路 | 改：新增 | 改：同一函数 | 改：恒可用、不触库 | 改 |
| 2 | 成员行映射 `rowToMember`、会话成员 `getSessionMembersInfo`、定义清单 `listAgentDefinitions(wsId)` | 数据通路 | 改：带 `unavailableReason` | 同左 | 改：恒 null | 改 |
| 3 | 拉起总闸 `buildSpawnOpts`；开机恢复 `initTaskDrivenRuntime` | 生效层 | 改：抛错 / 跳过 | 同左 | 不改：非插件不触库 | 改 |
| 4 | `agent:addMember`（渲染层「添加智能体」的真实入口）、`agent:assign`（只有 e2e 在用）、`agent:start`、`workspace:setDefaultAgent` | 生效层·入口 | 改：拒绝（`agent:addMember` 在 handler 首行） | 同左 | 不改：断言恒通过 | 改 |
| 5 | `opAddMember`、`opCreateTeam`（agent 工具） | 生效层·入口 | 改：拒绝 | 同左 | 不改 | 改 |
| 6 | `createCollabSession`、`createQuickSession` | 生效层·入口 | 改：拒绝 / 剔除 / `NoDefaultAgentError` | 同左 | 不改 | 改 |
| 7 | `team:create` / `addMember` / `setLeader` 三个 handler | 生效层·入口 | 改：拒绝 | 同左 | 不改 | 改 |
| 8 | `sendUserMessage`、`pickRoutingTarget`、`sendUserMessage` 返回的 `readOnly` | 生效层·入口 | 改：目标不可用拒绝 / 只读判定 | 同左 | 不改 | 改 |
| 9 | 任务写入口：`createTaskFromForm`、`task:update`、agent 工具 `create_task` | 生效层·入口 | 改：拒绝 | 同左 | 不改 | 改 |
| 10 | 执行器 `TaskExecutor.launch` | 生效层 | 改：接待者不可用跳过 | 改：已排队任务原地等待 | 不改 | 改 |
| 11 | `buildDispatchSnapshot` | 生效层·名单 | 改：不列、不计入成员数 | 同左 | 不改 | 改 |
| 12 | `list_delegation_targets`、`resource_list`（agent 工具） | 生效层·名单 | 改：不列 | 同左 | 不改 | 改 |
| 13 | `rebuildWorkspaceRuntimes`、`suspendAgentRuntime`、`AgentStopTrigger.suspended` | 生效层·启停 | 改：新增 | 同左 | 不改：不属于任何插件 | 改 |
| 14 | `addMember`、`createTeam`、`removeMember` 等服务层原语；镜像 `applyConfig`、引导 `plan-applier`、预置 `preset-team` | 数据通路 | **不改**：原语不加闸（R3） | 同左 | 同左 | 不改 |
| 15 | 委派进站 `resolveAgentInstance*` | 生效层·跨节点 | 改：返回 null | 同左 | 不改 | 改 |
| 16 | 节点查看 `assembleWorkspace` | 展示面·跨节点 | 改：不列 | 同左 | 不改 | 改 |
| 17 | 节点快照 `buildWorkspaceSnapshot` | 数据通路·跨节点 | **不改**（R9） | 同左 | 不改 | 不改 |
| 18 | 署名 / 名字反查：`session.ipc.handlers.ts:383`、`inflight-view`、`context-expander`、session-tools `buildNameMaps`、`effective-capabilities` | 数据通路·反查 | **不改** | 同左 | 不改 | 不改 |
| 19 | 定义查询：`mcp-config`、`plugin-dedup`、`hub/ownership`、`catalog-adapter`、`marketplace/installer`、`resource/custom.ts` | 数据通路 | **不改**：与可用性无关 | 同左 | 不改 | 不改 |
| 20 | LLM 会话命名、记忆提取 | 数据通路 | **不改**：直连模型请求，不运行 agent | 同左 | 不改 | 不改 |
| 21 | `agent/store` 的 `loadDefinitions` 调用点（`AddAgentDialog`、`TeamDialog`、`MainLayout` 改带工作空间） | 数据通路·渲染层 | 改 | 同左 | 不改 | 改 |
| 22 | `session.store`：只读判定三处、`onListChanged` 补重拉 | 数据通路·渲染层 | 改 | 同左 | 改：非插件成员不受影响 | 改 |
| 23 | 资源库·插件页开关与徽标（`ResourceCard`、`ResourceDetail`） | 资源目录页 | 改：切工作空间重拉（R14） | 同左 | — | 改 |
| 24 | 资源库·插件源 MCP / 技能 / 智能体卡片（`ResourceCard.tsx:235`） | 资源目录页 | 改：停用时不显示绿色「已安装」（R13） | 同左 | 不改：非插件行不走这个分支 | 改 |
| 25 | 资源库·插件详情「提供的能力」（`plugin/inventory.ts`、`ResourceDetail`） | 资源目录页 | 改：四组不过滤 + 停用提示行（R7） | 同左 | — | 改 |
| 26 | 资源库·插件智能体卡片：徽标、「配置」按钮 | 资源目录页 | 不改：徽标已有；配置（模型绑定）允许 | 同左 | — | 不改 |
| 27 | 「添加智能体到工作空间」`AddAgentDialog` | 选择器候选 | 改：不列（R6） | 同左 | 不改 | 改 |
| 28 | 成员卡片 `agent/MembersPanel.tsx` | 编辑器·管理 | 改：状态胶囊第三态「插件已停用」；启动、设为默认禁用；移除、编辑照常 | 同左 | 不改 | 改 |
| 29 | 成员编辑 `MemberEditDialog.tsx:204` | 编辑器 | 改：不可用时不给「保存后重启」 | 同左 | 不改 | 改 |
| 30 | 协作会话 `im/CollabSessionDialog.tsx` | 选择器候选 | 改：成员候选不列；团队候选照列，队长不可用的团队由主进程拒绝并显示原因 | 同左 | 不改 | 改 |
| 31 | 团队 `agent/TeamDialog.tsx`、`agent/TeamsPanel.tsx` | 选择器候选 + 管理 | 改：成员 / 队长候选不列；团队成员与队长标「插件已停用」 | 同左 | 不改 | 改 |
| 32 | 默认智能体 `im/DefaultAgentPickerDialog.tsx` | 选择器候选 | 改：不列 | 同左 | 不改 | 改 |
| 33 | 会话成员面板 `im/MembersPanel.tsx` | 编辑器·管理 | 改：徽标「插件已停用」取代在线 / 离线 | 同左 | 不改 | 改 |
| 34 | @ 菜单 `im/MentionInput.tsx:486` | 命令引用入口 | 改：不列 | 同左 | 不改 | 改 |
| 35 | 会话输入框只读态 `im/MentionInput.tsx:1089` | 命令引用入口 | 改：按原因给提示文案（R10） | 同左 | 改：既有「成员全部移出」文案不变 | 改 |
| 36 | 看板：`TaskBoardView` 派生的指派选项（→ 工具栏、侧栏、建任务 / 改任务 / 指派弹窗） | 选择器候选 | 改：指派候选不列；编辑任务的下拉里当前值不可用时保留为禁用选项并标记，不悄悄清掉 | 改：已指派任务在编辑弹窗里看得到原因 | 不改 | 改 |
| 37 | 看板卡片与任务详情的执行者（`BoardCard.tsx:207`、`TaskDetailPanel`） | 编辑器·管理 | 改：标「插件已停用」 | 同左 | 不改 | 改 |
| 38 | `/` 技能菜单、成员编辑与智能体配置里的 MCP / 技能页签、团队能力选择器 | 命令引用入口 + 编辑器 | 不改：10-21 已按 `pluginDisabled` 过滤，本次状态不涉及 | 不改 | 不改 | 不改 |
| 39 | 引导（onboarding）里的智能体选择（`onboarding/ManualAgentStep.tsx:35`） | 选择器候选 | 不改：数据源是 `resource.listBuiltinPresets('agent')`，只有系统预置，不含插件智能体 | — | 不改 | 不改 |
| 40 | 设置页「插件」分区 `PluginSettings` | 设置 | 不改（§3.5 第 4 条） | 不改 | — | 不改 |
| 41 | 其它名字反查：`renderer/src/lib/useBotNames.ts`、`workspace/BrowserSidebar.tsx:61`（浏览器标签归属名） | 数据通路·反查 | **不改**（R6 反查类） | 同左 | 不改 | 不改 |
| 42 | agent 工具里针对成员的配置类操作（`resolveAgentTarget`，`resource-ops.ts:441-454`——更新能力、改模型等） | 编辑器·agent 工具 | **不改**：配置编辑对不可用成员照常允许，启用后生效 | 同左 | 不改 | 不改 |
| 43 | 断点续跑 `task/resume.ts:393`（`resumeTask` 的 in_progress 分支，`ensureMemberRuntime`） | 生效层 | **不改入口**：仍不可用时总闸报错，文案即可用的那句 | 同左 | 不改 | 不改 |
| 44 | 启动任务 `startTaskAndKickoff`（`task:start`、看板拖入「进行中」）；恢复已暂停任务 `resumePausedTask`（`task:resume` 的 paused 分支、move） | 生效层·入口 | 改：接待者不可用先拒绝（R20） | 同左 | 不改 | 改 |
| 45 | 答复人工请求 `answerHuman` → `deliverHumanAnswer` | 生效层·入口 | 改：投递目标不可用先拒绝（R17） | 同左 | 不改 | 改 |
| 46 | 接待者判定 `task/reception.ts`（新，执行器 / 启动 / 恢复共用） | 数据通路 | 改：新增 | 同左 | 不改：非插件恒可用 | 改 |
| 47 | 注册时复核 `registerTaskDrivenRuntime`（`runtime-registry.ts:173`） | 生效层 | 改：不可用不注册（R19） | 同左 | 不改 | 改 |
| 48 | 止损回执正文 `settleChainsOnAgentStop`（`router-service.ts:3136-3145`）；失败气泡标题 `writeSpawnFailureBubble`（`:1212`） | 生效层·展示 | 改：挂起变体 / 按错误类型切标题（R16 / R18） | 同左 | 不改：既有分支逐字不变 | 改 |
| 49 | 启用的第三个写入点 `plugin/installer.ts:322` | 生效层·启停 | 改：补启用方向的收尾 | 同左 | — | 改 |

行 41–43 是矩阵反查（W3）补进来的，行 44–49 是独立评审补进来的。

四类展示面 checklist：

1. 资源目录页：行 23–26。
2. 选择器候选列表：行 27、30–32、36、39。
3. 命令引用入口：行 34、35、38。
4. 各编辑器：行 28、29、33、37、38、42。

## 7. 风险与防线

| 风险 | 防线 |
|---|---|
| 漏改某个读 `lastRunning` 的展示点 → 不可用成员显示「运行中」 | 源码读取型锁（§3.4）；新增读取点必须登记 |
| 某条拉起路径绕过总闸 | 四条路径都经 `buildSpawnOpts` 首行，注册前再经 `registerTaskDrivenRuntime` 首行复核；用例逐条锁「不可用即抛」；变异证明两种形态（删总闸、判定恒可用）都应让用例变红 |
| 停用瞬间在途的拉起：过了首行闸、在 suspend 之后才注册 | 注册时同步复核（R19）——注册与销毁同在主线程同步段，先后各有确定结局；用例锁「过闸 → suspend → 注册 → 拒绝且注册表无该键」 |
| 启动 / 恢复任务绕过执行器直接 kickoff | 两条路径的共享函数首行拒绝（R20）；用例锁零副作用（不建执行会话、不改状态、不开 run） |
| 人工答复先落账、投递才失败 → 请求显示已答但 agent 没收到 | 写入答复之前先判投递目标（R17）；用例锁请求保持 pending |
| 总闸错误经失败气泡呈现时标题误导 | 带类型的错误 + 按类型切标题（R18）；用例锁两类标题 |
| 挂起时成员在线意图与实际不符（DB 在线、无运行时） | 对外语义就是「不可用」：展示点先看 `unavailableReason`；@ 菜单经 helper。`isAgentRunning`（读 DB）的既有调用点——定义变更时挑重配置候选（`crud.ts:427,618`）、agent 工具里的重启提示（`resource-ops.ts:580,790,808`）——都通向 `reconfigureMemberRuntime`，没有活作用域时不做事，对挂起成员是空转 |
| 停用插件打断用户没意识到的在跑工作 | 与手动停止同一止损链（回执 + 暂停原因写明）；二次确认列为后续项（§5） |
| 执行器对接待者不可用的任务每轮扫描都记日志 | 一条 info；等待任务是少数，可接受。若实测刷屏，留给实施者降级 |
| 存量测试夹具里有插件智能体成员但没种启停行 | 升级后它们变成不可用，相关用例会红——按夹具语义逐个处理：该可用的种 `plugin_enablements` 行，断言「不可用」的新写用例 |
| `rowToMember` 给插件成员行多一次点查 | 只对 `plugin:` 前缀的行查；清单都很短。实测有热点再批量 |
| 镜像 / 引导 / 预置被误伤 | 闸只在入口（R3）；用例锁「镜像 `applyConfig` 能落不可用成员」 |

## 8. 回归锁与验收

回归锁（先红后绿；锁「某事不发生」的按 `momo-test-rules` 做变异证明）：

**electron**

1. 判定函数：插件智能体启用 / 停用 / 无行、非插件定义、畸形 id；非插件定义不触库。
2. `rowToMember` / `getSessionMembersInfo` / `listAgentDefinitions(wsId)` 带 `unavailableReason`；不传工作空间时定义恒 null。
3. 四条拉起路径对不可用成员都抛总闸错误；开机恢复跳过并记 info；注册时复核——过闸 → suspend → 注册 → 抛错且注册表无该键。
4. 各入口拒绝且**零副作用**（断言没有新行写入）：`agent:addMember`（不写模型绑定、不写成员行）、`agent:assign`、`agent:start`、`workspace:setDefaultAgent`、`createCollabSession` 三种目标、`createQuickSession` 抛 `NoDefaultAgentError`、`team:create` / `addMember` / `setLeader`、`opAddMember`、`opCreateTeam`、任务写入口、`startTaskAndKickoff` 与 `resumePausedTask`（不建执行会话、不改状态、不开 run）、`answerHuman`（请求保持 pending）、委派进站解析返回 null。
5. `createCollabSession` 的 team 目标：队长不可用拒绝；非队长不可用剔除后建。
6. `buildDispatchSnapshot`：不可用成员不在 `subAgents`、不计入成员数（队长 + 一个不可用成员 → `isLeader=false`）。
7. 执行器：三种目标的接待者不可用时返回 false、任务行状态不变；启用后 `notifyExecutor` 放行。
8. 停用链：`suspendAgentRuntime` 暂停在跑任务（原因逐字）、销毁全部作用域、止损回执的挂起变体逐字（在跑链 / 排队链）、**`last_running` 不变**；`stopAgentRuntime` 成员级既有行为逐字不变（`suspended` 缺省，既有锁不动）。
9. `sendUserMessage`：目标不可用的用户消息不落库并抛错；kickoff 不派发不抛；无队长会话行为不变；只读判定。
10. `opList`、`list_delegation_targets`、节点查看不列；节点快照不变。
11. 服务层原语无闸：`addMember` / `createTeam` 对不可用成员照常成功。
12. `getPluginDetail` 四组都不按启停过滤。
13. `AgentUnavailableError` → 失败气泡标题切换；其它错误的标题与正文逐字不变。
14. 安装 / 重装链启用后调用启用方向的收尾（`notifyExecutor` + 广播）。

**renderer**

15. 资源库：活动工作空间变化触发 `load`，调用时带新的 `workspaceId`；连切两次只有最后一次落地；无活动工作空间不拉。
16. `member-status` helper 与源码读取型锁（`.lastRunning` 允许清单）。
17. 候选类不列（`AddAgentDialog`、`CollabSessionDialog`、`TeamDialog`、`DefaultAgentPickerDialog`、看板指派选项）；管理类标记与禁用（成员卡片、会话成员面板、看板卡片、团队成员）；@ 菜单；只读提示文案；编辑任务下拉保留禁用选项。
18. 插件源卡片停用时不显示「已安装」；插件详情提示行。
19. `session:listChanged` 后重拉当前会话成员与 agent 成员。
20. 契约测试：`sessionMembersReadOnly` 与主进程源码对齐；`unavailableReason` 字段形状。

**验收锚点**（App 级，走 `momo-acceptance`；含存量与 builtin 场景）

- 存量：一个已装插件（带智能体）在两个工作空间里启停不同——停用的那个：成员卡片标记、启动被拒、会话里发消息被拒且不落库、派发工具里没有它、已指派任务等待、手动启动与恢复被拒、答复它的提问卡被拒；重新启用后恢复。
- builtin：山海小队 / `general-assistant` 在上述操作前后行为一致。
- 资源库：插件页开着在两个工作空间之间切换，开关与徽标跟随；在「其实已停用」的工作空间里点一次开关即启用。

## 9. 裁定清单

用户裁定（2026-12-05 对话）：

- **U1** 插件在工作空间里停用后，它自带的智能体与 MCP / 技能同等对待：停用即不可用。
- **U2** 正在跑的停掉；重新启用后原样恢复。
- **U3** 已加入的成员保留、标「插件已停用」，不隐藏。
- **U4** 做法：标记 + 动作闸（否决「读侧过滤」与「停用即摘除」）。
- **U5** 看板上指派给它的任务不启动、原地等待。

设计者裁定（用户已在行为回放里确认 R6、R7、R10、R13 的行为，可否决；**R16–R21 来自独立评审提出的问题**，同样可否决）：

- **R1** 可用性每次现算，不落第二份状态。
- **R2** `lastRunning` 语义不变；渲染层经 helper 判在线，配源码读取型锁。
- **R3** 闸加在入口，服务层原语不加。
- **R4** 挂起不动 `last_running`。
- **R5** 已暂停的任务不自动续跑。
- **R6** 可见层通则：候选类不列、管理类保留标记、反查类不动。
- **R7** 插件详情四组组件都不按启停过滤，停用时加提示行。
- **R8** 界面预览门禁按 P1（可降 P2）。
- **R9** 跨节点：委派进站拒绝、节点查看不列、节点快照不改。
- **R10** 发消息只对「目标不可用」拒绝；只读判定扩「成员全部不可用」。
- **R11** `members` 目标含不可用成员整笔拒绝；team 目标剔除非队长的不可用成员。
- **R12** 不做「停用插件时的二次确认 / 影响面预查」，列为后续项。
- **R13** 插件源卡片停用时不显示绿色「已安装」。
- **R14** 资源库的重拉订阅挂在 store 的幂等订阅入口。
- **R15** `agent:list(workspaceId)` 的参数语义改为「可用性判定的工作空间上下文」（不过滤）。
- **R16** 止损回执给挂起加正文变体（不再说「重启」、续作提示加「插件启用后」）；链的停止类别与排队链账本行的原因常量不改。
- **R17** 答复人工请求时投递目标不可用 → 写入之前拒绝，请求保持待答复。
- **R18** 总闸抛带类型的错误；失败气泡按错误类型切标题。
- **R19** 注册运行时之前同步复核一次可用性，堵「过闸后、suspend 后才注册」的窗口。
- **R20** 启动任务 / 恢复已暂停任务在接待者不可用时先拒绝，任务留在原状态；不转 assigned、不判失败。
- **R21** 暂停范围与手动停止同一口径（只暂停指派给它的 `in_progress` 任务），不扩大。

## 10. 做法取舍

**问题 ①（开关不跟工作空间）**只有一种合理做法：切工作空间时重拉。另一个选项「按工作空间重挂载整个资源库视图」被否——每次切换丢滚动位置和打开的详情，还重拉一次 hub 目录。

**问题 ②A（插件智能体纳入总闸）**考虑了三种：

- **做法一：读侧过滤。** 让「列成员」「列定义」直接不返回不可用的插件智能体。否决：`listMembers` 在主进程有二十来处调用，不少是名字反查与数据核对（在途面板、上下文展开、节点镜像），数据层一藏就变成「成员不存在」；与 U3「保留并标记」冲突；定义是全局行，没法按工作空间滤；拦不住启动与懒拉起。
- **做法二：标记 + 动作闸（选定）。** 数据不动，加判定函数、拉起总闸、入口拒绝、名单排除，列表结果带 `unavailableReason` 供界面显示。代价是触点多（主进程十几处、渲染层十来处），每个都要裁定——所以有 §6 的矩阵。好处：数据不坏、可逆，与 MCP / 技能 / 协作机制工具已有的做法同构（标记 + 执行体校验）。
- **做法三：停用即摘除。** 停用时级联删成员、团队、默认智能体，启用时加回来。否决：重新加入会生成新的实例 id，会话成员、团队、任务指派、能力覆盖全部断链；撞上「队长不能移除」的既有守卫；与「总闸关不删任何行」和 U2 矛盾。

做法二内部还否了一个变体：把不可用性物化成成员表上的一列（停用时写、启用时清）。它多出一份会漂移的状态，不如现算。

## 11. 留给实施者的

- 各标记的具体样式值（以 §3.7 的预览定值为准）。
- 测试文件的落位（electron 集中在 `electron/tests/` 对应子目录，renderer 贴源）。
- `rowToMember` 的可用性点查要不要批量（默认不批量）。
- 执行器跳过时的日志级别（默认 info）。
- `session:listChanged` 渲染层处理里两步重拉的落点（`session.store` 内或 `App.tsx` 的订阅处，以不引入 store 循环引用为准）。
- `task/reception.ts` 与 `task/resume.ts` 里既有的「决议执行 agent」能否共用前两级。
- 资源库 `.omo` 预览文件的具体排版。

## 12. 落地时要同步的文档

- `docs/specs/2026-10-21-plugin-scoped-activation-design.md` §2：就地加注「总闸范围自 2026-12-05 起含插件自带智能体，见本设计」。
- `AGENTS.md`「架构关键点」加一条要点；测试汇总行按收尾时的实测数回填。
- `CHANGELOG.md`。
- 消费面矩阵 `.omo/feature-matrices/2026-12-05-plugin-master-switch-agents.md` 的验收回填（W5）。

## 13. 关联文档

- `docs/specs/2026-10-21-plugin-scoped-activation-design.md` —— 插件按工作空间激活（本设计的上游）
- `docs/specs/2026-12-02-warm-pool-config-generation-design.md` —— 启停改池内重配置（本设计在它前面挂一个阶段零，顺序不变）
- `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md` §5.3 —— 「标记 + 执行体校验」的先例
- `docs/specs/2026-12-01-team-scoped-capabilities-design.md` —— `stopAgentRuntime` 的目标判别联合
