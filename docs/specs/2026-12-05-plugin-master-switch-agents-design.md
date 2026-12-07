# 2026-12-05 插件总闸覆盖插件智能体（附：资源库随工作空间切换）设计

> 跟进（2026-12-07）：三个弹窗的空态措辞、看板卡片 / 任务详情的执行者标记摆法（方案 C）、团队面板把标记并进成员 chip（画法甲）见 `docs/specs/2026-12-07-plugin-unavailable-followup-design.md`——它取代本设计定值清单（task-11-preview-values.md）的 §5a / §5b / §6a，并解决了附录 B 的 B1、B2。
> 状态：**已实施**（实施完成 2026-12-06，分支 `feat/plugin-master-switch-agents`；代码提交 `3e8fd2e9` … `12ce6da6`，提交范围以 `git log 6105bde2..HEAD` 为准——其前一条 `8d8fa5ea` 是设计与计划本身的文档提交。批准的来龙去脉：用户 2026-12-05 批准设计并指示开始实施；brainstorming 对话定稿于同日——用户选定「插件智能体与 MCP / 技能同等对待」与做法「标记 + 动作闸」）。实施计划：`docs/plans/2026-12-05-plugin-master-switch-agents.md`。真机验收 42 个测试点（pass 37 / fail 2 / n-a 3；fail 的两条一条已修、一条记为已知限制），报告 `.omo/qa-reports/2026-12-05-plugin-master-switch-agents/report.md`——该目录 gitignored，收尾时已拷到主检出（不含隔离实例的浏览器缓存）。实施期修订见文末附录 A，已知限制见附录 B。
> 独立评审（实施者检查，2026-12-05）提出 5 个问题，已回填为设计者裁定 R16–R21、矩阵行 44–49 与 §5 的已知限制；它指出的 4 处事实偏差（加入入口是 `agent:addMember`、`agent:list` 有第三个不带工作空间的调用点、启用的第三个写入点、行 43 的锚点）已就地改正。
> 上游：`2026-10-21-plugin-scoped-activation-design.md`（插件按工作空间激活）。本设计把它的「总闸」从 MCP / 工具 / 技能 / 面板 / 服务 / 配置扩展到**插件自带的智能体**；10-21 设计的其余部分不变，落地后在它的 §2 就地加注〔2026-12-07 已加注〕。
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
  - 〔2026-12-06 负责人规则，硬规则，逐字〕「如果插件停用，所有选择类，包括 @、下拉、列表都不应该显示这个停用插件下的 agent、skill、mcp」。落地口径：选择类界面——@ 成员菜单、`/` 技能菜单、添加智能体、协作会话的成员候选（含弹窗内的「加入」列表）、建团队 / 编辑团队的成员与队长候选、默认智能体选择、看板指派对象下拉（工具栏筛选与新建 / 编辑 / 指派并放入队列三个弹窗）、智能体配置与成员编辑的 MCP / 技能页签、团队能力选择器——一律**不列**已停用插件的智能体 / 技能 / MCP，不做成禁用项、不带标记；管理与展示面（成员卡片、会话成员栏、看板执行者、团队面板成员列表、资源库）保留并标 `插件已停用`，统一 warning 色。技能与 MCP 的选择类界面是 10-21 起的既有行为，本次只做回归确认（真机验收 T15 / T16 / T42）；智能体的选择类界面由本次落地。
- **管理类**（成员卡片、会话成员面板、团队成员、看板卡片上的执行者）：**保留并标「插件已停用」**；启动、设为默认禁用；移除、编辑照常。
  - 〔已就地修订〕成员卡片的启动 / 停止按钮**不渲染**（不是禁用；「设为默认」才是渲染并禁用）。行内标记抽成了展示组件 `UnavailableMemberTag`（预览定值清单的形状 C——同一句「插件已停用」不要有两种样子）：看板卡片、任务详情、团队面板的成员与队长 chip 共用；成员卡片的状态胶囊与会话成员面板的徽标各只有一处，不抽。
- **反查类**（历史署名、在途面板名字）：不动。

新 helper `renderer/src/lib/member-status.ts`：`memberStatus(m)` → `'unavailable' | 'online' | 'offline'`、`isMemberOnline(m)`、`availableMembers(list)`、`sessionMembersReadOnly(members)`。渲染层判「在线」一律经它（R2）。

**源码读取型回归锁**：`renderer/src` 的生产代码里 `.lastRunning` 只允许出现在 helper、类型文件与一份允许清单里（先例：`electron/tests/agent/runner-lookup-lock.test.ts`）。没有这道锁，「保留 `last_running`」就会被漏改的展示点变成「显示运行中」。

**刷新**：`session:listChanged` 的渲染层处理（`session.store.ts:775`）在 `pullSessionList()` 之后补两步——重拉当前会话成员（`loadMembers(activeSessionId)`）、重拉当前工作空间的 agent 成员（`useAgentStore` 的 `loadMembers`）。主进程在启停两个方向写完后都广播（§3.3(f)）；没有这一步，停在会话视图里切去资源库启停插件再回来，成员标记还是旧的。〔实施结果〕两步重拉落在 `session.store` 内——它引 `agent.store` 不成环（`agent.store` 只引 `workspace.store`，没有别的 store 引 `agent.store`）。

〔2026-12-06 追加（Task 5 评审发现的计划缺口）〕**发送失败提示**：`sendUserMessage` 的拒绝文案原本到不了用户眼前——`MentionInput` 的 catch 只把草稿放回输入框，不显示任何原因（存量的发送失败同样被静默吞掉）。改为：发送失败（任何原因）时在输入框上方显示一行提示，文案是主进程原话（经 `lib/ipc-error` 的 `ipcErrorMessage` 剥 IPC 前缀）；**不自动消失**，下一次真正发出的发送时清、切换会话时清；草稿恢复行为不变。**只读提示的原因**落在 `session.store` 的新字段 `activeSessionReadOnlyReason`（取 `'empty'` 或 `'unavailable'`），与只读布尔在同一处、看同一份成员算出，`MentionInput` 只读它选文案（§6 行 35）。

逐点裁定见 §6。

### 3.5 资源库（问题 ① 与展示修订）

1. **切工作空间重拉**（R14）：给 `useResourceStore` 加一个幂等订阅入口（与 `initResourceChanged` 同款，`resource.store.ts:398`，由 `ResourceLibraryView` 的挂载 effect 一并调用）——订阅 `useWorkspaceStore`，活动工作空间 id 变了就 `get().load()`。`loadSeq` 丢弃过期响应（连切两次时后到的旧响应不落地）。没有活动工作空间（标签全关）时不拉。
   - 订阅挂在 store 而不是视图的 effect 上：`items` 是全局单例；订阅常驻、幂等，与 `resource:changed` 订阅同一口径。
   - 不选「按工作空间重挂载整个视图」：每次切换丢滚动位置和打开的详情，还重拉一次 hub 目录。
2. **插件源卡片**（R13）：`pluginDisabled` 为真时不再显示绿色「已安装」（`ResourceCard.tsx:235-246` 加一个前置分支），只留「插件已停用」。
3. **插件详情**（R7）：插件在当前工作空间停用时，「提供的能力」上方加一行提示（§3.6）。清单**照列**——它描述的是插件包，不是本工作空间的生效面。`getPluginDetail`（`plugin/inventory.ts:32`）的工具组今天按工作空间启停过滤（停用时为空），与 MCP / 技能 / 智能体三组口径不一致：改为**四组都不按启停过滤**。〔已就地修订〕`getPluginDetail` 只装配**被查看的那一个**插件——`listAssembledToolDefs(ws, { includeDisabledPlugins: true, pluginId })`、`buildPluginToolRefs(ws, { includeDisabled: true, pluginId })`，两个函数的 opts 都多了 `pluginId`。不传 opts 的调用一个没动（IPC `plugin:listAssembledTools`、spawn 装配链里的 `buildPluginToolRefs(workspaceId)` 与 `collectModuleToolNames`、`known-tool-names` 与 `resource-ops` 的工具名清单；重载链经 `buildSpawnOpts` 重算配置，同样不带 opts）——缺省口径仍是「只认启用的插件」。首版会先装配全部可解析插件再按 `pluginId` 过滤，打开任何一个插件的详情都会加载工作空间里每一个已停用插件的工具模块，评审后收窄到被查看的那一个。保留的部分：打开一个已停用插件**自己的**详情时，主进程会加载它自己的工具模块（只为取名字与描述）——见附录 B。提示行的位置以已确认的预览为准：「状态」段之后、「配置预览」段之前（即「提供的能力」正上方）。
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

〔**已裁定 2026-12-07**——负责人定措辞为「当前工作空间无可用智能体」（不解释原因），三个弹窗一并改，落在跟进批次：设计 `docs/specs/2026-12-07-plugin-unavailable-followup-design.md` §4.1。以下为当时的待定记录，留作历史〕工作空间**有成员但全部不可用**时，建团队 / 编辑团队（`TeamDialog`）、创建协作会话（`CollabSessionDialog`）、选择默认智能体（`DefaultAgentPickerDialog`）三个弹窗显示的是既有的空态句「当前工作空间暂无智能体成员…」（后半句各弹窗不同）——字面不准（成员在，只是都不可用）。选择类界面按规则不能带「插件已停用」标记，而新增用户可见文案须负责人确认：建议文案「当前工作空间的智能体成员都不可用（所属插件已停用）——启用插件，或添加其他智能体」（各弹窗的后半句沿用既有）；负责人点头后在收尾批次落（三处 + 用例 + 定值清单回填），点头前按已知限制记（附录 B）。同表的「添加智能体」弹窗不在此列——它的空态按可用定义数判，两句既有文案在该角落字面都成立。

〔实施期新增、已生效的文案（经预览确认或随评审落地）〕编辑任务弹窗的占位选项 `请选择 agent（当前指派的智能体所属插件已停用）`；agent 工具 `list_delegation_targets` 滤空后的提示语 `本工作空间的 agent 成员都不可用（所属插件已停用），无法本机指派 assigneeAgentId` 与 `本工作空间的团队队长都不可用（所属插件已停用），无法本机指派 targetTeamId`（原本就没有成员 / 团队时维持既有那句）。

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

- **暂停范围同手动停止**（R21）：无指派、由它当队长接待的团队任务不随挂起转暂停——回合被打断后任务停在「进行中」，启用后要手动暂停再恢复。`waiting_human` 的任务也不转暂停，停用期间它的请求不能答复（R17），可能等到超时策略生效。〔已就地修订——实施结果（Task 6 / Task 7 评审）〕「可能等到超时策略生效」不准确：`answerHuman` 的闸对三类请求、全部调用方一律生效，超时清扫器的 `deny_and_wrap` 自动拒绝经 `answerHuman` 同样被拒——请求保持 pending、清扫器每 60 秒留一条 warn，直到插件重新启用；`fail` / `cancel` 类策略不经 `answerHuman`，照常生效。跨节点代答被拒时事件丢弃、远端无反馈。详见附录 B。
- **排队中的派发链账本行**：失败原因沿用既有系统触发文案「子 agent 运行时已被系统重启，任务未开始执行（可续派）」。它只按停止类别取常量、不带原因；带上要改 dispatch-registry 的链句柄，本设计不做。链本身的状态标题「被系统中止」是准确的。〔实施确认〕挂起方向维持本条（回执换挂起文案、账本行原因不动）；同族的一处——派发路由窗口里 `projectChainSettledDuringRoute` 对挂起的排队链同样写「已被系统重启…」，见附录 B。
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
| 28 | 成员卡片 `agent/MembersPanel.tsx` | 编辑器·管理 | 改：状态胶囊第三态「插件已停用」；启动、设为默认禁用；移除、编辑照常 | 同左 | 不改 | 改〔2026-12-06 更正：启动 / 停止按钮**不渲染**，不是禁用；「设为默认」才是渲染并禁用〕 |
| 29 | 成员编辑 `MemberEditDialog.tsx:204` | 编辑器 | 改：不可用时不给「保存后重启」 | 同左 | 不改 | 改 |
| 30 | 协作会话 `im/CollabSessionDialog.tsx` | 选择器候选 | 改：成员候选不列；团队候选照列，队长不可用的团队由主进程拒绝并显示原因 | 同左 | 不改 | 改 |
| 31 | 团队 `agent/TeamDialog.tsx`、`agent/TeamsPanel.tsx` | 选择器候选 + 管理 | 改：成员 / 队长候选不列；团队成员与队长标「插件已停用」 | 同左 | 不改 | 改〔2026-12-06 负责人规则：`TeamDialog` 里不可用的成员整行不出现——**含已经在团队里的**（新建与编辑共用同一段候选行）；保存不移出被隐藏的成员、现任队长不变（`selected` / `leaderId` 初值不按可见候选清洗）；队长皇冠的自动回落跳过不可用成员；停用期间没有界面路径移出它——负责人定「不补入口」（附录 B）；`TeamsPanel` 的标记经 `UnavailableMemberTag`〕 |
| 32 | 默认智能体 `im/DefaultAgentPickerDialog.tsx` | 选择器候选 | 改：不列 | 同左 | 不改 | 改 |
| 33 | 会话成员面板 `im/MembersPanel.tsx` | 编辑器·管理 | 改：徽标「插件已停用」取代在线 / 离线 | 同左 | 不改 | 改 |
| 34 | @ 菜单 `im/MentionInput.tsx:486` | 命令引用入口 | 改：不列 | 同左 | 不改 | 改 |
| 35 | 会话输入框只读态 `im/MentionInput.tsx:1089` | 命令引用入口 | 改：按原因给提示文案（R10） | 同左 | 改：既有「成员全部移出」文案不变 | 改〔2026-12-06 追加（Task 5 评审发现的计划缺口）：另加**发送失败提示**——发送被主进程拒绝（任何原因）时输入框上方显示主进程原话（经 `ipcErrorMessage` 剥 IPC 前缀），不自动消失，下一次真正发出的发送时清、切换会话时清；只读原因记在 `session.store` 的 `activeSessionReadOnlyReason`（取 `'empty'` 或 `'unavailable'`），与只读布尔同处、看同一份成员算出〕 |
| 36 | 看板：`TaskBoardView` 派生的指派选项（→ 工具栏、侧栏、建任务 / 改任务 / 指派弹窗） | 选择器候选 | 改：指派候选不列；编辑任务的下拉里当前值不可用时保留为禁用选项并标记，不悄悄清掉 | 改：已指派任务在编辑弹窗里看得到原因 | 不改 | 改〔2026-12-06 更正两处。① 事实：只有工具栏筛选由 `TaskBoardView` 派生；新建任务 / 编辑任务 / 指派并放入队列三个弹窗各自直连 `ipc.agent.listMembers`，「侧栏」没有智能体选项——四处都要过滤（`im/CreateTaskDialog`、`task-board/EditTaskDialog`、`task-board/AssignTargetDialog`、`task-board/TaskBoardView`）。② 画法作废：「保留为禁用选项并标记」换成中性占位选项 `请选择 agent（当前指派的智能体所属插件已停用）`——`value` = 当前指派 id、`disabled`、不带名字；不动它保存则指派不变；当前指派是已不存在的成员时不显示占位〕 |
| 37 | 看板卡片与任务详情的执行者（`BoardCard.tsx:207`、`TaskDetailPanel`） | 编辑器·管理 | 改：标「插件已停用」 | 同左 | 不改 | 改 |
| 38 | `/` 技能菜单、成员编辑与智能体配置里的 MCP / 技能页签、团队能力选择器 | 命令引用入口 + 编辑器 | 不改：10-21 已按 `pluginDisabled` 过滤，本次状态不涉及 | 不改 | 不改 | 不改〔2026-12-06：按负责人规则列为**回归确认项**——真机验收 T15 / T16 / T42 确认停用期间不列；规则原文见 §3.4〕 |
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
2. `rowToMember` / `getSessionMembersInfo` / `listAgentDefinitions(wsId)` 带 `unavailableReason`；不传工作空间时定义恒 null。〔2026-12-05 勘误：不传工作空间时**不附该字段**（`undefined`，视为可用），不是 `null`——见 §3.2〕
3. 四条拉起路径对不可用成员都抛总闸错误；开机恢复跳过并记 info；注册时复核——过闸 → suspend → 注册 → 抛错且注册表无该键。
4. 各入口拒绝且**零副作用**（断言没有新行写入）：`agent:addMember`（不写模型绑定、不写成员行）、`agent:assign`、`agent:start`、`workspace:setDefaultAgent`、`createCollabSession` 三种目标、`createQuickSession` 抛 `NoDefaultAgentError`、`team:create` / `addMember` / `setLeader`、`opAddMember`、`opCreateTeam`、任务写入口、`startTaskAndKickoff` 与 `resumePausedTask`（不建执行会话、不改状态、不开 run）、`answerHuman`（请求保持 pending）、委派进站解析返回 null。
5. `createCollabSession` 的 team 目标：队长不可用拒绝；非队长不可用剔除后建。
6. `buildDispatchSnapshot`：不可用成员不在 `subAgents`、不计入成员数（队长 + 一个不可用成员 → `isLeader=false`）。
7. 执行器：三种目标的接待者不可用时返回 false、任务行状态不变；启用后 `notifyExecutor` 放行。
8. 停用链：`suspendAgentRuntime` 暂停在跑任务（原因逐字）、销毁全部作用域、止损回执的挂起变体逐字（在跑链 / 排队链）、**`last_running` 不变**；`stopAgentRuntime` 成员级既有行为逐字不变（`suspended` 缺省，既有锁不动）。
9. `sendUserMessage`：目标不可用的用户消息不落库并抛错；kickoff 不派发不抛；无队长会话行为不变；只读判定。
10. `opList`、`list_delegation_targets`、节点查看不列；节点快照不变。
11. 服务层原语无闸：`addMember` / `createTeam` 对不可用成员照常成功。
12. `getPluginDetail` 四组都不按启停过滤。〔2026-12-06 补：装配收窄到被查看的那一个插件（opts 带 `pluginId`），用例锁「查看 A 的详情不加载 B 的工具模块」〕
13. `AgentUnavailableError` → 失败气泡标题切换；其它错误的标题与正文逐字不变。
14. 安装 / 重装链启用后调用启用方向的收尾（`notifyExecutor` + 广播）。

**renderer**

15. 资源库：活动工作空间变化触发 `load`，调用时带新的 `workspaceId`；连切两次只有最后一次落地；无活动工作空间不拉。
16. `member-status` helper 与源码读取型锁（`.lastRunning` 允许清单）。
17. 候选类不列（`AddAgentDialog`、`CollabSessionDialog`、`TeamDialog`、`DefaultAgentPickerDialog`、看板指派选项）；管理类标记与禁用（成员卡片、会话成员面板、看板卡片、团队成员）；@ 菜单；只读提示文案；编辑任务下拉保留禁用选项。〔2026-12-06 作废末句「编辑任务下拉保留禁用选项」——回归锁改为「中性占位选项 + 不动它保存指派不变」；看板指派的锁覆盖四个选择点（工具栏筛选 + 新建 / 编辑 / 指派三个弹窗）；另加发送失败提示与 `activeSessionReadOnlyReason` 的锁〕
18. 插件源卡片停用时不显示「已安装」；插件详情提示行。
19. `session:listChanged` 后重拉当前会话成员与 agent 成员。
20. 契约测试：`sessionMembersReadOnly` 与主进程源码对齐；`unavailableReason` 字段形状。

**验收锚点**（App 级，走 `momo-acceptance`；含存量与 builtin 场景）

- 存量：一个已装插件（带智能体）在两个工作空间里启停不同——停用的那个：成员卡片标记、启动被拒、会话里发消息被拒且不落库、派发工具里没有它、已指派任务等待、手动启动与恢复被拒、答复它的提问卡被拒；重新启用后恢复。
- builtin：山海小队 / `general-assistant` 在上述操作前后行为一致。
- 资源库：插件页开着在两个工作空间之间切换，开关与徽标跟随；在「其实已停用」的工作空间里点一次开关即启用。
- 〔验收结果 2026-12-06〕42 个测试点，pass 37 / fail 2 / n-a 3。fail 的两条：**D1**——默认智能体所属插件停用时，「选择默认会话智能体」弹窗取消后每次重进会话视图都重弹（P2；已修：`session.store` 增 `clearNeedsDefaultAgent`，选择弹窗取消时复位标志，提交 `69c42591`；修复只有单测钉住，未重起实例做真机复验）；**D2**——看板卡片与任务详情里超长执行者名被标记挤成窄列多行（P3；已随 2026-12-07 跟进批次解决——方案 C，见 `docs/specs/2026-12-07-plugin-unavailable-followup-design.md`）。n-a 的三处：T30 / T31（「标签全关不重拉」「工作空间列表晚到时自动补拉」是不可观察的内部行为，引 `renderer/src/stores/resource.store.test.ts` 的单测）、T40（§3.6 的六句文案在界面上构造不出来，靠 electron 单测）。报告 `.omo/qa-reports/2026-12-05-plugin-master-switch-agents/report.md`（gitignored，随 worktree）；消费面矩阵 `.omo/feature-matrices/2026-12-05-plugin-master-switch-agents.md` 的 W5 已按验收回填。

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

## 附录 A 实施期修订与勘误（2026-12-05 / 06 / 07）

实施期改变了本设计或实施计划字面的裁定、修订与勘误，逐条对应 SDD 台账 `.superpowers/sdd/2026-12-05-plugin-master-switch-agents/progress.md`（gitignored；收尾时已拷到主检出）。正文已加注的位置标「就地加注」；编号 A1–A47 只在本附录内使用（A36–A47 是整分支评审修复波补记与新增的，见 A.6）。

### A.1 判定与契约

- **A1〔修订〕表存在判定收口为 `storage/db.ts` 的 `tableExists(name)`**：只有 `sqlite_master` 明确说没有这张表才 false，其余错误一律 true。`definition-availability.ts`、`runtime-roles.ts`（原 `tasksTablePresent`）、`runtime-scope.ts`（原 `sessionsTablePresent`）三份只差表名的逐字副本合一——计划 Task 1 Step 3「写法抄 `tasksTablePresent`」随之失效；§3.1「只依赖 `plugin/registry` 与 `storage/db`」不变。连带：`runtime-roles-db-open-fault.test.ts` 整体 mock `storage/db` 的工厂补 `tableExists`，原「库本身打不开 → 照常抛」用例改用真实打不开的库。（来源：Task 1 评审 Important + 修复轮 1；提交 `a913f29d`）
- **A2〔勘误〕定义清单不传工作空间时不附 `unavailableReason`**（`undefined`，视为可用），不是 §3.2 表里原写的「恒为 null」；以计划为准，§3.2 与 §8 第 2 条已就地加注。三处契约字段都是**可选**字段（§3.2 正文已注）。（来源：Task 1；docs 提交 `4bd8690f`）
- **A3〔修订〕`unavailableReason` 的契约测试补强为逐接口比对**：`AgentDefinition` / `WorkspaceAgentMember` / `SessionMemberInfo` 三处，每边恰好一处、主进程值 === 渲染层值——任务书原底线「形状串在文件里出现过」对逐接口的单边漂移不会红。成员在线态锁（§3.4）改按 UTF-16 码元抹注释后再统计，允许清单落定为**空**（Task 13 / 14 逐个清零），豁免文件只有 `ipc/types.d.ts` 与 `lib/member-status.ts`。（来源：Task 10 评审 Important ×2 + 修复轮 1；提交 `7abd8aca`）

### A.2 生效层（主进程）

- **A4〔修订〕`writeSpawnFailureBubble` 实际有三处调用**，第三处传的是说明文字：签名改为 `(input, err)` 后对字符串走 `String(err)`、标题走旧文案，行为等价。开机恢复的过滤层用 `memberUnavailableReason(member.instanceId)` 现算，没用清单已附带的字段。（来源：Task 3；提交 `ec55fc49`）
- **A5〔新增〕委派进站的 `startTurn`（`hub/delegation-ports.ts`）在 `sendUserMessage` 返回 `readOnly` 时抛错**，交给既有的退避重试 / 上报失败机制——堵「建会与首回合之间插件被停用」的窄窗口，顺带让存量同形的「无队长会话 kickoff 永无回合」在「会话没有可用成员」时也被接住。（来源：Task 5 评审裁定，Task 8 落地；提交 `fa52e523`）
- **A6〔勘误〕人工答复投递不经过 `sendUserMessage`**（`task/human-answer-inject.ts` 直接调 `router.routeUserChat`）——`answerHuman` 的首行闸是唯一守卫；另两处直调 `routeUserChat` 的入口（启动期补派发、跨节点远端介入）由拉起总闸 + 按错误类型换标题的气泡覆盖。（来源：Task 5 派发更正）
- **A7〔修订〕`assertTaskReceptionAvailable` 对不存在的任务行不抛**，交给调用方既有的「任务不存在」报错路径。（来源：预检裁定 3）
- **A8〔裁定〕接待者按 §3.3(e) 三选一取不到时不拦**：「只带来源会话、没有委派目标」的任务手动启动 / 恢复**不拦**，不加第 4 级回落；恢复团队任务时闸读**现任**队长、kickoff 去执行会话的队长快照。两条记入附录 B。（来源：Task 6 评审两条 Ruling）
- **A9〔勘误〕§5「可能等到超时策略生效」不准确**：`answerHuman` 的闸对三类请求、全部调用方一律生效，超时清扫器的 `deny_and_wrap` 经 `answerHuman` 同样被拒；`fail` / `cancel` 类不经 `answerHuman`，照常生效。§5 已就地加注。（来源：Task 6 / Task 7 评审）
- **A10〔修订〕`task:resume` 对 `assigned` / `session_queued` 的任务补拒绝**（`…启用插件后再恢复`，调 `resumeTask` 之前）——用户显式点「恢复」是明确动作，按 R20「和其它入口一样先拒绝」；执行器的自动放行路径不变（仍是原地等待）。（来源：Task 6 评审裁定，Task 7 落地；提交 `a09def56`）
- **A11〔修订〕`task:update` 只在补丁值与任务行现值不同时校验**（`assertUpdatedAssignTargetsAvailable`）：原样回传不算新指派，清空照旧不校验——渲染层编辑弹窗每次保存都原样回传三列目标，按字面校验会让「已指派给不可用智能体的存量任务」在停用期间连标题都改不了。（来源：Task 7 开工前裁定；提交 `a09def56`）
- **A12〔修订〕带跨节点路由（`routing` 的 `mode` 为 `group` / `node`）的任务不做本地接待者校验**（`create_task` / `createTaskFromForm` / `task:update` 三处）——跨节点任务不在本机执行；`create_task` 的闸排在入参归一之后、既有互斥校验之后。修复轮把跳过条件改为按**补丁之后**的实际 `routing` 判（外派行改回本机时不再被跳过）。（来源：Task 7 裁定 ×2 + 修复轮 1；提交 `a09def56`、`9d9d0898`）
- **A13〔新增〕agent 工具 `list_delegation_targets` 滤空后的提示语如实**：原本有成员、过滤后为空时写「本工作空间的 agent 成员都不可用（所属插件已停用），无法本机指派 assigneeAgentId」，团队队长都不可用时写「本工作空间的团队队长都不可用（所属插件已停用），无法本机指派 targetTeamId」；原本就没有成员 / 团队时维持既有那句（原句「暂无」对 agent 是误导——它区分「没有」与「查询失败」）。文案见 §3.6 表后的加注。（来源：Task 7 裁定 ×2；提交 `a09def56`、`af4fda67`）
- **A14〔修订〕委派进站解析改「先滤后找」**：同 slug / 同名的两个成员里一个不可用时，解析落在可用的那个上（任务书字面是「命中不可用 → null」）。（来源：Task 8；提交 `fa52e523`）
- **A15〔确认〕停用 / 启用处置按 §3.3(f) 落地**：`suspendAgentRuntime` 与成员级停止共用抽出的三步 `runMemberStopSteps`——`afterDestroy` 只有成员级停止传（写 `last_running = 0`），挂起不传，结构上写不到在线意图；止损回执与暂停原因的挂起变体只认「系统触发 + `suspended`」；启用方向的收尾 `releasePluginAgents`（`notifyExecutor()` + 广播）有三个写入点——`plugin:setEnabled` 与镜像启停 `rebuildAfterPluginEnablement` 经 `rebuildWorkspaceRuntimes({ pluginAgents: 'release' })`、安装 / 重装链直接调；阶段零单个成员挂起失败只记 warn、继续其余成员（与重配置循环同款）。（来源：Task 9；提交 `af5e7f41`）
- **A16〔修订〕重配置循环「跳过不可用成员」不分启停方向一律生效**（§3.3(f) 原文只写在停用方向）——防御性过滤：稳态下不可用成员没有活作用域、重配置本是空操作，跳过不改变任何可观测行为。（来源：Task 9；提交 `d8f5eab6`）
- **A17〔确认〕启用方向不主动重建被挂起成员的运行时**（等下一次拉起或开机，首次使用有冷启动）——§3.3(f) 原文；已暂停的任务不自动续跑（R5）。（来源：Task 9）
- **A18〔§11 开放问题的答复〕`task/reception.ts` 与 `task/resume.ts` 的「决议执行 agent」不能共用前两级**：后者语义不完全一致（`resolveAssignmentId` 指派了就原样返回、不看成员行在不在），没有直接替换。（来源：Task 6）

### A.3 界面（渲染层）

- **A19〔新增〕发送失败提示**：「发消息被拒」的文案原本到不了用户眼前（`MentionInput` 的 catch 只把草稿放回输入框，存量的发送失败同样被静默吞掉）——计划漏列的消费面。改为任何发送失败都在输入框上方显示主进程原话；不自动消失，在「真正发出的那次发送」清（过空正文 / 命令执行中两个守卫之后，与 `commandHint` 同一清理点）、切换会话清。§3.4 已加注。（来源：Task 5 评审裁定 → Task 11 预览第 ⑧ 项 → Task 14；提交 `286edefe`）
- **A20〔预览门禁结论〕**（负责人 2026-12-06 确认「按预览落码」）：① 新标记统一 warning 档（底 `bg-status-warning-tint`、字 `text-status-warning`），不改对比度；② 插件详情提示行放在「状态」段之后、「配置预览」段之前；③ 资源卡片的「插件已停用」由中性灰统一成 warning 色；④ 智能体配置详情面板里「已启用」的 MCP / 技能卡片保持现状（不在本次范围）。定值清单 `.superpowers/sdd/2026-12-05-plugin-master-switch-agents/task-11-preview-values.md`（五种形状与逐处定值；预览 `.omo/previews/2026-12-05-plugin-master-switch-agents.html`，gitignored）。（来源：Task 11）
- **A21〔负责人规则，升格〕**§3.4 通则的「候选类不列」升格为覆盖 @、下拉、列表全部选择类界面的硬规则（含技能 / MCP）：一律不列已停用插件的智能体 / 技能 / MCP，不做成禁用项、不带标记；管理面保留并统一 warning 色标记。原文与落地口径见 §3.4 的加注；§6 行 38 随之列为回归确认项。（来源：Task 11）
- **A22〔修订〕编辑任务弹窗的画法作废**：§6 行 36 与计划 Review Focus 第 5 条的「保留为禁用选项并标记」换成中性占位选项 `请选择 agent（当前指派的智能体所属插件已停用）`（`value` = 当前指派 id、`disabled`、不带名字，排在最前）；不动它直接保存则指派**不变**（配合 A11），选别的成员才改；选占位之后的「请选择 agent」再保存**被表单校验拦下**（既有行为——取消指派要把委派目标类型改成「不指派」）；当前指派是已不存在的成员时不显示占位。「不悄悄清掉」的意图不变。（来源：Task 11 裁定 + 更正，Task 14 落地；提交 `286edefe`）
- **A23〔修订〕编辑团队弹窗（`TeamDialog`）隐藏不可用成员的保存语义**：不可用的成员整行不出现（含已在团队里的）；过滤只在渲染层——`selected` 初值仍取自 `editing.members` 的全部 id，保存走既有 diff，被隐藏的成员**不会被移出**、它是现任队长时队长不变；队长皇冠的自动回落（`toggleMember`）跳过不可用成员，没有可用的已选成员则置空（交给既有校验）；「至少选择 2 名团队成员」的校验数的是 `selected.size`，含被隐藏的成员。**禁止**把 `selected` 按可见候选「清洗」。（来源：Task 11 裁定，Task 13 落地；提交 `e92db031`）
- **A24〔新增〕行内标记抽成展示组件 `UnavailableMemberTag`**（形状 C：看板卡片、任务详情、团队面板的成员与队长 chip 共用——同一句话不要有两种样子，逐字复制三份类名会漂移）；成员卡片的启动 / 停止按钮**不渲染**，不是禁用。计划 Task 13 / 14 的两个文件清单里都没有这个组件文件。（来源：Task 11 裁定，Task 13 / 14 落地；提交 `e92db031`、`286edefe`）
- **A25〔修订〕各弹窗空态按过滤后的可用列表判、不新增文案**：`AddAgentDialog` 可用定义为 0 → 「暂无可用智能体定义」，否则「所有智能体均已加入本工作空间」（两句都是既有文案，在该角落字面成立）；`TeamDialog`、`CollabSessionDialog` 的空态条件同改；`DefaultAgentPickerDialog`「仅一名成员时自动选中」按可用列表判。成员有但全部不可用时，建团队 / 创建协作会话 / 选择默认智能体三个弹窗的空态句字面不准——§3.6 的待定项（附录 B）。（来源：Task 11 裁定，Task 13 落地；提交 `e92db031`）
- **A26〔勘误〕§6 行 36 的事实**：只有工具栏筛选由 `TaskBoardView` 派生，新建任务 / 编辑任务 / 指派并放入队列三个弹窗各自直连 `ipc.agent.listMembers`，「侧栏」没有智能体选项——计划 Task 14 的文件清单随之追加 `im/CreateTaskDialog` 与 `task-board/AssignTargetDialog`（按原计划落码，两个弹窗的「委派目标」下拉仍会列出已停用插件的智能体，直接违反负责人规则）。（来源：Task 11 读码核实，Task 14 落地；提交 `286edefe`）
- **A27〔新增〕只读原因落成 `session.store` 的 `activeSessionReadOnlyReason`**（`'empty' | 'unavailable'`）：与只读布尔在同一处、看同一份成员算出（`selectSession` 乐观、`loadMembers` 权威、`reset`），写点四处成对；`MentionInput` 只读它选文案，没有第二份「是否只读」。（来源：Task 14；提交 `286edefe`）
- **A28〔修订〕评审后跟进三项**：① 新建任务弹窗预填的指派对象不可用（或已不存在）时回落为「未指派」（`assigneeAgentId` 置 null、`targetKind` 置 `'none'`；候选到货后只回落「来自预填、用户未动」的值；不加占位、不新增文案——新建弹窗没有「当前指派」要保留）；② 看板工具栏选中的筛选值不在选项里时按「全部 agent」生效并复位（派生值，首帧不误复位）；③ 发送后主进程返回 `readOnly === true` 时追加一次 `loadMembers`（带同会话条件），让原因与布尔同步。（来源：Task 14 评审后跟进；提交 `b9950493`、`d60f2cfa`）

### A.4 资源库

- **A29〔修订〕`getPluginDetail` 的装配范围收窄到被查看的那一个插件**：`listAssembledToolDefs` / `buildPluginToolRefs` 的 opts 多了 `pluginId`，`getPluginDetail` 传 `{ includeDisabledPlugins: true, pluginId }`——计划 Task 12 的 Produces 仍是单选项签名，已失效。不传 opts 的调用一个没动，另有调用点允许清单锁（`electron/tests/plugin/tool-catalog.test.ts`，尽力而为——只认裸函数名与字面量实参）。首版先装配全部可解析插件再按 `pluginId` 过滤：打开任何一个插件的详情都会加载工作空间里每一个已停用插件的工具模块，而设计 R7 只要求被查看的那一个四组照列。§3.5 已就地加注。（来源：Task 12 评审 Important + Ruling，修复轮 1；提交 `ca88e1c8`）
- **A30〔修订〕插件详情提示行的位置以已确认的预览为准**：「状态」段之后、「配置预览」段之前。控制器派发说明里的「『提供的能力』正前方」没核到「配置预览」块排在插件分支之前——错在派发说明，实现者按说明落码并如实报出不一致。（来源：Task 12 评审前裁定；提交 `cebd7207`）
- **A31〔修订〕资源卡片「插件已停用」胶囊的文案改用 `UNAVAILABLE_LABEL`**（定值清单「各处不写字面量」）并统一成 warning 色；`ResourceDetail` 状态段的既有徽标不动（不在本次改动内）。（来源：Task 12；提交 `cebd7207`）
- **A32〔确认〕切工作空间重拉按 R14 落在 store**：幂等订阅入口 `initWorkspaceSync`，`loadSeq` 丢弃过期响应；订阅是进程级的——进过一次资源库后每次切换工作空间都会发一次 `resource:list`（与 R14「订阅常驻」一致）。（来源：Task 2；提交 `019d41c1`）

### A.5 收尾（Task 15）

- **A33〔修订〕执行次序**：计划写的是「全量门禁 → 整分支评审 → 真机验收 → 文档」，改为「真机验收 →（验收发现的缺陷：一个修复者 + 一次限定复审）→ 全量门禁 → 文档提交 → 整分支评审（连同文档与验收后的修正一起看，带上台账全部遗留小项分诊）→ 至多一轮修复波 + 一次限定复审 → 最终全量门禁 → 收尾」——整分支评审若排在文档与验收修正之前，那些提交就没人整体看过；每个任务已各自跑过门禁，单独前置一次全量是重复劳动。计划原文的步骤编号不改。（来源：Task 15 Ruling）
- **A34〔修订〕全量取数方式**：`npx pnpm@9.0.0 test`（两个 workspace 并行）在 8 核机上持续超额订阅，负载敏感的 `electron/tests/sandbox/process-registry.test.ts`「kill by port」10 秒预算被吃掉、连红两次（该文件与沙箱代码在本分支零改动，单跑 3 次全过）——取数改成两个 workspace 依次各跑一遍，汇总行按两遍分别记数；不改与本分支无关的测试。（来源：Task 15；见 AGENTS.md「常见陷阱」）
- **A35〔验收缺陷 D1 的修复〕**工作空间默认智能体所属插件停用时，点「快速会话」弹出「选择默认会话智能体」、取消后每次重进会话视图都重弹——机制既有（`SessionSidebarHeader` 的挂载效应只看 `needsDefaultAgent`，标志只在下一次 `createQuickSession` 开头复位），本设计把「默认智能体不可用」变成常态场景。修法：`session.store` 增 `clearNeedsDefaultAgent`，选择弹窗取消（`onClose`）时复位；不改 `handlePickerContinue` 与 `RoomList` 的本地态弹窗，不新增文案。修复只有单测钉住，未重起实例做真机复验。（来源：Task 15 Ruling + 修复轮；提交 `69c42591`）

### A.6 整分支评审修复波（2026-12-07）

整分支评审（`6105bde2..6a2c241c`，结论「With fixes（非阻塞）——修完可合入」）之后的一轮修复波，代码与用例在提交 `12ce6da6`。A36–A39 是评审者点名的「做了没记」——实施期已落地、当时漏记，此处补记（各自来源标在括号里）；A40–A47 是修复波自己的改动（两处行为修复 A41 / A42、三处行为不变的重构与勘误 A40 / A43 / A44、三处测试补强 A45–A47）。修复波之后的门禁（两个 workspace 依次各跑一遍）：electron 738 文件 / 7963 用例（7953 通过 / 10 平台跳过），renderer 296 文件 / 4622 用例，typecheck / lint 0 错误——比修复波之前净增 electron 2 文件 / 23 用例、renderer 6 用例。

- **A36〔补记〕委派进站的团队外派：team 段任一成员不可用即整单拒收**：`hub/delegation-runner.ts` 的团队分支逐名经 `resolveAgentInstanceByName` 解析，而它只在可用成员里找（§3.3(c)）——任一成员解析不到（含所属插件在本节点停用）就 `decline` 整单，不静默缩编，沿用团队外派「不静默降级 / 缩编」的既有裁定（M5.3 裁定 3）。拒收文案对「成员在、只是不可用」的情形有误导，见附录 B 的 B16。（来源：Task 8）
- **A37〔补记〕`startTurn` 有两处判定，A5 只记了发送后的那一半**：发送前先看 mention 的成员（团队外派首回合 = 队长）里有没有不可用的——有就拒绝，kickoff 不发、零副作用；发送后再看 `sendUserMessage` 返回的 `readOnly`（会话没有可用成员——单智能体会话的执行者不可用，或成员行已全部失效），此时 kickoff 行已落库。两处抛同一句 `会话无可用的接待智能体，回合未注入`，退避重试 / 上报失败由 `delegation-runner` 既有机制接管。（来源：Task 5 裁定，Task 8 落地；提交 `fa52e523`）
- **A38〔补记〕节点查看把「队长的成员行不在」的团队也整队不列**：`assembleWorkspace` 按「队长在可用成员名单里」筛团队（`nameByInstance.has(leaderInstanceId)`）——队长不可用、或队长的成员行已不在（被移出等留下的团队行），落在这条筛选的同一侧，属防御分支；§3.3(c) 表里只写了前一种。既有用例锁的是「队长不可用 → 整队不列」，后一种没有专门用例。（来源：Task 8）
- **A39〔补记〕agent 工具 `opAddMember` 的闸排在幂等返回之前**：对「已是成员但不可用」的智能体得到的是拒绝，而不是既有成员——它在这个工作空间用不了。（来源：Task 4；用例在 `tests/agent/resource-ops-availability.test.ts`）
- **A40〔重构，行为不变〕成员类入口的两个闸收敛为唯一实现，「可用成员」的过滤表达式只此一份**（评审 I-1）：`assertDefJoinable` / `assertTeamEntrantsAvailable` 落在新模块 `agent/availability-gates.ts`，界面入口（`agent/ipc.handlers.ts`）与 agent 工具入口（`resource-ops.ts`）从同一处导入，两句确认过的文案各只剩一份、逐字不变。**没有放进 `definition-availability.ts`**：§3.1 规定它是零依赖叶子，而团队闸要取成员的显示名（`agent-queries` 的 `getMemberByInstanceId`），后者反过来依赖它——放进去即成加载期环；§3.1 的依赖约束不放宽。`agent-queries` 另新增 `listAvailableMembers(workspaceId)`（`listMembers` 之后滤掉 `unavailableReason` 非 null 的），`resource_list` 的 members 段、`list_delegation_targets`、委派进站的两次成员解析、节点查看 `assembleWorkspace` 四处改用它。两处未动：派发快照 `buildDispatchSnapshot` 在行映射之前按定义 id 现判，是另一条输入；`plugin/reload.ts` 阶段二（在线且可用）的过滤表达式是另一款（多了 `lastRunning`），且它的 `listMembers` 取自 `agent/crud` 的再导出、`tests/plugin/reload.test.ts` 整体替身 `agent/crud`——经依赖图核对，从 `agent-queries` 取并不会成环（叶子到不了 `plugin/reload.ts`），不动只是因为替身耦合，要一并收敛得同时重指那份替身。
- **A41〔修复〕`task:update` 的 `routingJson` 旁路**（评审 M-2）：`routingJson` 是 `routing_json` 列原文的载体（配额续跑计数等非 hub 附加键的主进程内部写侧），不是执行位置的编辑入口；此前不在 handler 的受保护字段剥离清单里，补丁带它会原样写进列——不经 `routing` 键就改写了执行位置，同时绕过在账守卫、形状校验与指派目标闸（本机行先经它改道成跨节点、下一笔再指派不可用的智能体；跨节点行经它改回本机；已派发在账的行经它换道）。纳入剥离清单（与 `status` 同款：静默剥离 + warn）。**更正评审原文**：本机行上的单笔补丁 `{ routingJson, assigneeAgentId }` 在修复前就已被闸拒——闸按「补丁带 `routing` 键以补丁为准、否则看任务行现值」判（A12），读不到 `routingJson`；旁路在「先改道、再指派」与跨节点行那一侧。渲染层零使用，只有直连 IPC 能带。
- **A42〔修复〕`session.store` 发送后的只读置位带同会话条件**（评审 M-3）：此前 `set({ activeSessionReadOnly: result.readOnly })` 不带条件，发送在途切走会话时旧会话回的只读布尔写到新会话上——`true` 落到可写会话会让编辑面一直禁用到下一次 `loadMembers`，`false` 落到只读会话则反过来放开输入。现在与 A28 ③ 的重拉共用同一道守卫（发送在途已切走则既不置位也不重拉），附录 B 的 B13 ② 随之作废。同处注释改准（评审 M-12）：主进程只在「按既有规则选得出路由目标、且该目标不可用」时拒绝发送（抛错，走不到置位这一行），成员为空、或全部不可用但选不出目标时消息照常落库不派发并返回 `readOnly: true`——渲染层知道只读时编辑面是禁用的，所以只有渲染层的成员陈旧时才拿得到 `true`。
- **A43〔勘误，只改注释〕代码注释里的设计章节号与裁定编号**（评审 M-6）：主进程 `task/executor.ts`、`task/reception.ts`、`task/lifecycle.ts`、`task/lifecycle-runs.ts` 八处「§3.4」改为 §3.3 生效层（§3.4 是可见层），`executor.ts` 把执行器跳过标成 R17 的改为 U5，`definition-availability.ts` 的「§3.4 判定」改为 §3.1；渲染层看板三处（`BoardCard` / `TaskDetailPanel` / `useTaskEntityNames`）及对应测试的 R10 改为 R6（管理面保留并标是可见层通则，R10 是发消息与只读态）；核对时发现的同类两处一并更正（`im/MembersPanel.tsx`、`EditTaskDialog.test.tsx`）。另改准两处说法：`isCrossNodeRouting` 的注释（对象形态的异形值算在场，随后过不了形状校验）、`CreateTaskDialog.test.tsx` 把 `InlineTaskSuggestion` 称作真实路径（该组件在本检出里没有挂载点，A28 ① 修的是潜在路径）。
- **A44〔重构，视觉不变〕四处 warning 档状态色改引徽章同源常量**：成员卡片状态胶囊、行内标记 `UnavailableMemberTag`、资源卡片「插件已停用」胶囊、插件详情提示行外层——定值清单 §0 要求「不在组件里重造状态色映射」，而 A20 给的是字面量（两者当时值相同）。类的集合与改前相同；`cn` 的输出在行内标记与提示行两处的先后次序与原字面量不同（底色类挪到文字色之前），逐字断言按新的串更新，四处各加一道读源码锁（引常量还是抄字面量，渲染结果分不出来）。
- **A45〔测试补强〕停用 / 启用的方向互斥**（Task 9 评审点名的缺口）：`T-release` 原先在插件智能体成员既无运行时也无在跑任务的状态下断言——把阶段零改成 suspend / release 都执行，用例照样绿（修复波之前的旧用例在两种变异下都是 10 / 10 全绿）；改成先让成员真跑起来、名下有在跑任务，再断言没被挂起（runner 是原对象、任务仍是 `in_progress`）。`T-main` 补「不放行」的锁时发现字面要求的「`notifyExecutor` 未被调」不成立——在跑任务转 paused 的既有联动（`pauseRunningTasksForAgent`）会调一次；改为断言恰好一次且发生在挂起完成日志之前，另加一条「有在册运行时、名下没有在跑任务 → 零调用」。
- **A46〔测试补强〕整体替身补齐缺的导出**：`tests/hub/mirror-applier.test.ts`、`tests/plugin/ipc-handlers.test.ts`、`tests/plugin/ipc-config.test.ts` 替身 `plugin/reload` 而缺 `releasePluginAgents`（`installer.ts` 取它），`tests/plugin/reload.test.ts`、`tests/plugin/setenabled-rebuild.test.ts` 替身 `runtime-registry` 而缺 `suspendAgentRuntime`（停用方向的阶段零取它）——今天不触发，一旦被触发的路径走到就是「导出未定义」的 TypeError；各补上与同文件既有桩同款的桩。`tests/agent/ipc-handlers.test.ts`（Task 4 评审留下的）经闸碰库却没有 mock 也没有迁移与关库，靠「成员表不存在 → null」的静默分支保持绿——改为每个用例一个跑完迁移的临时库并关库，另加一条正例（成员行在、所属插件停用 → 真的被闸拒），删掉迁移那条就红。
- **A47〔测试补强〕`plugin:listAssembledTools` 的 handler 此前没有任何用例调用**（负责人规则的落点）——新增 `tests/plugin/list-assembled-tools-ipc.test.ts`，放在用真 registry 的文件里（`tests/plugin/ipc-handlers.test.ts` 整体替身了 registry，在那里调用 handler 分不出启用 / 停用）：同一工作空间一启一停两个插件，handler 只回启用的那个插件的工具；调用形状恰好是 `(workspaceId)`。经变量转传 opts 的写法只有这道行为锁看得到（`tool-catalog.test.ts` 的词法锁不认）。另：新模块的贴源单测 `tests/agent/availability-gates.test.ts`（含「两个调用方从同一处导入」的源码读取型锁）与 `listAvailableMembers` 的两条用例；两条既有「不发生」锁（编辑任务弹窗无占位 ×2、看板筛选刷新后保持）补了变异记录，未改代码。

## 附录 B 已知限制（实施后）

只收 §5 正文之外、实施后新增或确认的限制——§5 的三条已知限制与非目标仍然有效，不重复。条目取自 SDD 台账与真机验收报告截至文档提交（2026-12-07）时的记录；整分支评审的修复波处置了其中某条的，已就地标注（提交 `12ce6da6`），评审新确认的一条记为 B16（编号是追加的，不打乱既有编号；按性质归在 B.3）。

### B.1 原待负责人定（2026-12-07 均已裁定、随跟进批次解决）

- **B1 空态文案**〔**已解决 2026-12-07**：负责人定措辞「当前工作空间无可用智能体」，不解释原因——设计 `docs/specs/2026-12-07-plugin-unavailable-followup-design.md` §4.1〕：工作空间**有成员但全部不可用**时，建团队 / 编辑团队（`TeamDialog`）、创建协作会话（`CollabSessionDialog`）、选择默认智能体（`DefaultAgentPickerDialog`）三个弹窗显示的是既有空态句「当前工作空间暂无智能体成员…」——字面不准。新增用户可见文案须负责人确认，建议文案见 §3.6 的待定项；点头前维持现状。（来源：Task 13 评审 Important）
- **B2 超长执行者名**〔**已解决 2026-12-07**：负责人定方案 C——名字单行截断、标记排不下才换到名字下方；同一设计 §4.2。团队面板的成员 chip 是同一种结构，一并把标记并进 chip（画法甲，§4.3）〕：看板卡片与任务详情里，超长执行者名（验收夹具 39 字）被不收缩的标记挤成窄列多行——卡片执行者行高 115.5px、名字 66px 宽 7 行（无标记时行高 66px、名字 132px 宽 4 行），任务详情 6 行 96px；不溢出、不跟错人，极短名正常。实现与已确认的定值一致（形状 C 的 `shrink-0 whitespace-nowrap`），定值清单没给超长名的折行策略；改法是视觉取舍（执行者名单行截断 + `title` 全名，或标记另起一行跟在截断名之后），按预览门禁不擅自从已确认的定值里改——要改先改预览、重出定值清单。（来源：真机验收 D2，P3；Task 15 Ruling）

### B.2 负责人已定、不补

- **B3 停用期间没有界面路径能移出团队里的不可用成员**：`TeamDialog` 的编辑态不列它，而 `removeTeamMember` 在渲染层只有这一个调用点，团队面板的团队卡片只有「编辑 / 删除」。负责人 2026-12-06 定「不补入口」。出路：启用插件后在编辑团队里取消勾选——注意启用会恢复该成员的运行时、并放行指派给它的等待任务。被隐藏的成员是现任队长时，从该团队建会话会被拒（队长不可用），直到换队长。（来源：Task 11 更正 + 用户确认）

### B.3 实施确认的限制

- **B4 打开一个已停用插件自己的详情时，主进程会加载它自己的工具模块**（只为取名字与描述）——设计 R7「四组照列」的必然后果，已收窄到被查看的那一个（A29）；「装了即信」模型下与启用插件同一口径。（来源：Task 12）
- **B5 人工答复的闸对全部调用方生效的连带**：① 超时清扫器的 `deny_and_wrap` 自动拒绝经 `answerHuman` 同样被拒——请求保持 pending、清扫器每 60 秒留一条 warn（逐行 catch，不饿死其他行），直到插件重新启用；② 跨节点代答被拒时事件丢弃、远端无反馈。（来源：Task 6 评审）
- **B6 接待者三选一取不到时不拦**：「只带来源会话、没有委派目标」的任务，手动启动 / 恢复不拦，转 `in_progress` 后 kickoff 无人接收——这类行只能来自存量或绕过入口的写法（执行器对它本就判「任务无委派目标，无法自动执行」），可手动暂停、启用插件后恢复。恢复团队任务时闸读现任队长、kickoff 去执行会话的队长快照，换过队长后可能不同。（来源：Task 6 评审）
- **B7 冲突处理 `preempt` / `fork`（`task/conflict-executor.ts`）直接 `startTask`、不经接待者闸**——窗口是「消息通过之后、用户点选之前插件被停用」。（来源：Task 6 评审）
- **B8 排队链账本行的失败原因**：挂起的排队链回执已是挂起文案，账本行仍是「已被系统重启…」（§5 已有，维持）；同族确认——派发路由窗口里 `projectChainSettledDuringRoute` 对挂起的排队链同样写「已被系统重启…」。（来源：Task 9 评审）
- **B9 挂起失败路径下在途链不落定**：`destroyTaskDrivenRuntime` 抛错时 `notifyAgentStopped` 被跳过，在途派发链留给 sweepDead 按心跳超时判死——成员级停止今天也是同一次序（既有）。（来源：Task 9 评审）
- **B10 委派进站的续传路径不在 `readOnly` 判定的覆盖内**（既有，不是本次引入）：`startTurnWithRetry`（`hub/delegation-runner.ts`）不带 mention、不经 `startTurn`——团队会话队长不可用、另有可用成员时仍会落库后永无回合；三次退避后上报 `resume_boot_timeout:…请重启本节点`，真实原因是插件已停用。补法（`sendUserMessage` 返回「是否真的派发」）要改 `im/session-service.ts` 的返回形状，留待后续。（来源：Task 8 评审）
- **B11 弹窗开着期间成员变成不可用**（例如在别处停用插件）：选择类弹窗里已选项不自清，提交时由主进程入口闸拒绝并显示原因。（来源：Task 13）
- **B12 懒拉起路径的原因文案**：闸在 `buildSpawnOpts` 首行，但懒拉起路径（`ensureMemberRuntime` → `buildMemberRuntimeOpts`）先做供应商 / 密钥检查——「插件已停用且密钥缺失」的成员拿到的仍是「模型服务不可用」文案（注册时复核仍会拦住，只是原因说不准）；手动启动的入口闸在 handler 首行，文案准确。（来源：Task 3 评审，计划层面）
- **B16 委派进站的团队任务整单拒收，拒收文案对「成员在、只是不可用」有误导**（整分支评审 M-9，跟进项）：接收节点上，团队外派任务书 team 段的任一成员所属插件在本节点停用时，该成员在逐名解析里当作找不到，整单 `decline`——行为符合既有裁定（团队外派不静默降级 / 缩编，附录 A 的 A36），但文案说的是「团队成员无法解析: X（工作空间 W 无这些 agent）——请先镜像工作空间或改派」：成员其实在，镜像也解决不了，该做的是在本节点启用插件。改文案要先把「不在」与「不可用」两种解析失败分开，留待后续。（来源：整分支评审）

### B.4 既有 / 范围外问题（实施与验收中发现，未在本分支修）

- **B13 发送在途切走会话**（既有；② 已于整分支评审修复波修掉）：① 失败回包后 `MentionInput` 仍把**上一个会话**的草稿写回当前编辑器（提示已按会话键控，草稿恢复没有）；②〔已修，提交 `12ce6da6`，见附录 A 的 A42〕`session.store` 发送后按主进程返回值只翻只读布尔、不带同会话条件，旧会话回的 `true` 会写到新会话上——落到可写会话上会让编辑面一直禁用到下一次 `loadMembers`；现在置位与重拉共用同一道守卫，发送在途切走会话则两者都不做（反方向——旧会话回的 `false` 落到只读会话——一并堵住）；③ `loadMembers` 的回包没有「已切走会话」守卫——重拉在途时切走会话仍可能把旧会话成员落到新会话（窗口一次 IPC 往返），本分支补的「发送后只读为真时重拉成员」带同会话条件（只在发起时刻判），在途窗口与既有两处调用同类；同根的既有闪现：会话列表尚未加载时的跨视图跳转会闪「成员已全部移出」直到 `loadMembers` 回包。（来源：Task 14 评审；② 的修复来源：整分支评审 M-3）
- **B14 `agent:addMember` / `agent:start` 的模型兜底把写库前的旧 `def` 传给 `buildSpawnOpts`**（存量缺陷，2026-12-05 实现中发现）：兜底已落库却仍报「未配置 modelProviderId」；`addMember` 这条路成员行已写入，重试撞「不可重复添加」。触发面窄（插件安装时没配默认聊天模型、添加时才配了）且可恢复（成员已在，再点启动即可）——记为合入后的跟进修复。（来源：Task 4）
- **B15 真机验收观察项**（范围外既有）：D3——任务详情标题把自带 `T-` 前缀的任务 id 再套一层 `#T-`，显示成 `#T-T-001`；D4——移出成员后名下任务的 `assignee_agent_id` 不清（`agent/crud.ts`，2026-09-01 起），看板卡片显示裸实例 id、该任务启动时被判目标无效。（来源：真机验收报告 §4）
