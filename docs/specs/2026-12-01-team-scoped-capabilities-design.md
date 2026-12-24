# 2026-12-01 团队附加能力（按会话作用域的运行时）设计

> 状态：**已批准并实施**（用户 2026-12-01 审批，原话「整体没有问题」；同日深夜至 12-02 在分支 `feat/team-scoped-capabilities` 实施，P1 数据层 → T5 作用域基础 → T6 路由 → T7 启停与生效 → T8 界面 → T9 回归锁）。实施期修订见附录 C（D14–D19）。**2026-12-02 修订**：§4.6 换芯队列与 §4.7 非团队配置变更的「立即全停」已被 `2026-12-02-warm-pool-config-generation-design.md`（池内配置代际）取代，附录 C 的 D14 / D15 / D23 / D26 随之作废；其余章节（作用域、运行键、单一解析器、作用域级停止、空闲回收、界面）仍为现行。
> 触发：用户提出「团队能否附加 skill 与 MCP——让团队具备扩张能力，而不用逐个改 agent」。
> 相关设计：`2026-08-31-agent-team-session-redesign.md`（v25 团队/成员/双会话）、`2026-08-23-v2.0.0-platform-refactor-design.md`（task-driven runtime 与 WarmPool）。
> 文中「用户裁定」＝用户在对话里明确决定的；「设计者裁定」＝设计者替用户做的决定，用户可否决，实施期不得再改。汇总见附录 A。

## 0. 一句话

团队可以挂技能与 MCP；这些能力**只在从这支团队建立的会话里生效**——同一个 agent 在快速会话、临时组队会话、其他团队的会话里，仍然只有它自己的能力。落地方式是给运行时加一维「作用域」（实例 + 团队），而不是在回合里做可见面收窄。

## 1. 背景

### 1.1 现状：能力三层，团队不带能力

| 层 | 存在形式 | 生效范围 |
|---|---|---|
| Layer 1 | `agent_definitions.default_tools / default_mcps / default_skills` | 该定义的全部成员 |
| Layer 2 | `workspace_allocations(workspace_id, capability_type, capability_ref)` | 整个工作空间 |
| Layer 3 | `workspace_agent_members` 上的能力 delta（`assignment-capabilities.ts`） | 单个成员实例 |

合并顺序见 `electron/src/main/agent/capability-merger.ts:64`（def ∪ allocation，再 ± 成员 delta），装配见 `spawn-helpers.ts:386` `buildSpawnOpts`。

`teams` 只有 `name / icon_emoji / leader_instance_id`（`migrations/index.ts:733`），`team_members` 只有 `(team_id, instance_id)`——**团队本身没有任何能力面**。

### 1.2 三个硬事实（决定了实现形态）

1. **同 ws 同 def 只能有一个成员实例**：`UNIQUE INDEX idx_wam_unique ON workspace_agent_members(workspace_id, agent_definition_id)`（`migrations/index.ts:729`）。所以「再建一支山海小队」复用的是同一批成员实例，不是另一组同名 agent。
2. **运行时按实例定型**：`agentRunners: Map<instanceId, AgentRunner>`、`agentWarmPools: Map<instanceId, WarmPool>`（`runtime-registry.ts:47,50`），`buildSpawnOpts` 只拿 `instanceId + workspaceId`，能力在 spawn 时快照进 `AGENT_CONFIG`。同一实例只能有一份能力面。
3. **协作会话本来就能从团队建**：`CollabTarget` 第三态 `{ type: 'team', teamId }`（`im/session-ops.ts:44`），`createCollabSession` 按团队当前成员快照展开 `session_members`（`im/session-ops.ts:240-249`）；团队目标的任务执行会话由 `createTeamTaskRoom` 建（`task/starter.ts:217`）。会话上目前只记 `session_type: 'quick' | 'collab'`（迁移 067），**没有团队归属**。

事实 1 + 2 合起来意味着：要让「项目专属能力只属于某支队伍」，能力就不能再按「人」定型，必须按「人 × 队伍」定型。

### 1.3 用户场景

用户有一支山海小队（墨墨带队 + 驺吾/应龙/开明）。要做项目 A 时，他希望再建一支同构的队伍，挂上项目 A 需要的技能与 MCP，让这支队伍完成项目 A 的工作；而墨墨在快速会话里、在山海小队里，仍然是原来那个通用 agent。

### 1.4 为什么现成的两条路都不够

- **workspace 分配**：粒度是整个工作空间，挂上就所有 agent 都有，达不到「只给这支队伍」。
- **成员 delta**：要一个个成员点，而且点了就对这个人全局生效（含快速会话），正是用户要避免的「影响 agent 通用性」。

## 2. 用户的模型（已确认）

> 用户原话：「快速会话中 agent 只有它配置的能力；协作会话中 agent 可调用的能力 = 它自己的能力 + 团队附加能力。」

| 会话 | 团队归属 | agent 可用能力 |
|---|---|---|
| 快速会话（`createQuick`） | 无 | 自身（Layer 1 ∪ 2 ± 3） |
| 协作会话（从团队建，`CollabTarget.type='team'`） | 该团队 | 自身 ∪ 团队能力 |
| 协作会话（临时组队，`type='members'`） | 无 | 自身 |
| 协作会话（单 agent，`type='agent'`） | 无 | 自身 |
| 任务执行会话（团队目标，`targetTeamId`） | 该团队 | 自身 ∪ 团队能力 |
| 任务执行会话（其他来源） | 无 | 自身 |

补充裁定：

- **团队能力清单可加可删**（用户裁定）。删掉即不再提供；不支持「团队禁用成员已有能力」的 deny 语义（那是定义级 `deniedTools` 的地盘）。
- **团队能力只覆盖技能与 MCP**（用户原话就是 skill + MCP）。内置工具不在本期范围，见 §10。

## 3. 备选与结论

| 方案 | 做法 | 代价 |
|---|---|---|
| **甲** 一次装配取并集、按会话收窄 | spawn 时取「自身 ∪ 全部所属团队」的并集；每回合按会话收窄工具可见面与白名单，技能索引按会话重建 | 不动运行时键，但能力是「宽装配、窄呈现」，权限面与可见面分离；技能索引每回合重算 |
| **乙** 按（实例 + 团队）起运行时 | 每个作用域一个 WarmPool + AgentRunner，能力在各自 spawn 时定型 | 运行时身份重构：注册表键、router 17 处查找、启停/恢复/崩溃归因、30–50 个测试夹具 |
| 丙 只给队长 / 只给任务会话 | 缩小生效面 | 与用户规则不符（协作会话里所有成员都该有） |

**结论：走乙**（用户裁定）。理由：权限面与可见面天然一致，不需要「模型看不见但权限放行」的兜底；同一成员并发参与两支队伍时各自正确；快速会话天然干净，无需额外判定。

## 4. 运行时作用域

### 4.1 定义

```ts
interface RuntimeScope {
  instanceId: string;      // 成员实例（不变，仍作为子进程身份与 DB 归属）
  teamId: string | null;   // null = 基础作用域
}
// 运行键：单点派生，全仓唯一（实施期修订 D16：基础作用域的键就是 instanceId 本身）
runtimeKey(scope) = scope.teamId === null ? scope.instanceId : `${scope.instanceId}@${scope.teamId}`
```

- **子进程身份不变**：`AGENT_CONFIG.agentAssignmentId` 仍是 `instanceId`，DB 里的 `assignee_agent_id` / `session_members.instance_id` 一律仍是 `instanceId`。变的只是**主进程内存侧的注册表键与回调载荷里的运行键**。
- **跨切规则**：所有回调/账本/注册表里原本表示「runners 的键」的 `assignmentId` 字段，语义统一改为运行键；需要真实成员 id 的展示与归属处，从 scope 解构，不得再从键上解析字符串。

### 4.2 作用域从哪来

唯一来源是会话：`sessions.team_id`（§6.2）。

```ts
resolveScopeForSession(sessionId, instanceId): RuntimeScope   // 主进程单点
```

- `sessions.team_id` 非空 → 该团队作用域；
- 空 → 基础作用域；
- 会话不存在（不该发生的调用）→ 返回 null 并由调用方 warn 放弃，不静默回退（回退会串作用域）。

**快照语义**：会话建立时定型，之后团队加/减成员不改已有会话（与 `createCollabSession` 现有「团队变更不影响本会话」一致，`im/session-ops.ts:206`）。团队**能力清单**是活的——共用 `team_capabilities` 当前内容，改了就对该作用域登记换芯（§6.3）。

**作用域的枚举口径**：需要「按团队找出一批作用域」时（能力变更、团队解散），一律以注册表里的**活作用域**为准——遍历 `agentWarmPools` / `agentRunners` 的键解构出 scope，**不按 `team_members` 推导**。原因：已移出团队但会话仍在跑的作用域仍属于该团队的会话（§9 快照语义），按成员表枚举会漏掉它。尚未建立的作用域不必列举——它首次 spawn 时自然读到最新能力。

### 4.3 启停语义（用户裁定：成员一个主开关）

- `last_running`（`workspace_agent_members` 列）语义不变：**成员级启停结果**（用户动作写它，系统自动拉起也写它），不再等于「每队都有进程」。
- **自动拉起仍是既有语义**：`routeUserChat` 在 runner 缺失时经 `ensureRunner` 拉起并写 `last_running=1`（`router-service.ts:562-577`）。团队作用域的懒拉起同理——有消息就拉起、并把成员标为在线，与今天的「自动拉起」逐字一致，不新增「离线也能被拉起」的例外。
- **停止**：该成员全部作用域一起销毁 + `last_running=0`；在途链按既有 `notifyAgentStopped` 止损（`runtime-registry.ts:340`）。
- **启动**：只建基础作用域并预热 1 个进程；团队作用域不预热。
- **团队作用域懒拉起**：首次有消息/任务落到该作用域时，经 `ensureScopeRuntime(scope)` 建池并预热。
- 在线徽标 = `last_running`。界面不展示作用域矩阵（本期）。

### 4.4 预热与回收（用户裁定：只预热基础作用域）

- 每作用域一个 `WarmPool`，`DEFAULT_POOL_SIZE = 1`、`RESIDENT_CAP = 4`、空闲 10 分钟回收（`warm-pool.ts:48-53`）——参数不动。
- 启动恢复（`init-runtime.ts:39`）遍历 `last_running=1` 的成员时，只建基础作用域。
- 进度上界：进程数 = 在线成员数（基础）+ 有活动会话的团队作用域数。无活动的队伍不占进程。
- MCP 连接不随进程线性增长：`mcp/host-manager.ts:134` 的池按 server 名共享，多个作用域进程复用同一条连接，各自只多一份工具定义发现。
- **空闲团队作用域回收（实施期修订 D21）**：`WarmPool` 的 10 分钟常驻回收只挂在 resident 上，预热池条目没有计时器——团队作用域一经使用就会永久占一个预热子进程，与本节「无活动的队伍不占进程」不符。实施期补上：团队作用域的 runner 归零后武装 10 分钟计时器，到点复核「不 busy 且无待换芯」即 `destroyScopeRuntime(scope)`（不发 `notifyAgentStopped`、不暂停任务；`waiting_human` / `paused` 的任务不需要进程，答复注入时经路由的懒拉起恢复）。基础作用域不变。

### 4.5 崩溃与止损归因

- `handleChildExit` → 作用域：只暂停**本作用域**名下在跑的任务（`pauseRunningTasksForAgent` 改按 `assignee_agent_id + sessions.team_id` 过滤，`runtime-registry.ts:348`）。
- **在途派发链的止损同样按作用域收口**：`notifyAgentStopped → settleChainsOnAgentStop`（`router-service.ts:3038`）现在按 `inFlightTaskIdsBySubAgent(instanceId)` 取链、不区分会话；改造为「链 → 会话 → `sessions.team_id`」过滤。不改这一条，解散或换芯一支队伍会连带落定基础作用域和其他队伍在途的链，§9 的「解散只停本队」就不成立。
- 停止一个作用域（团队解散、换芯）不得波及基础作用域与其他队伍的任务。
- `stopAgentRuntime` 签名改为显式目标：
  ```ts
  stopAgentRuntime(target: { kind: 'member'; instanceId: string } | { kind: 'scope'; scope: RuntimeScope }, trigger)
  ```
  与 AL-R21 的 `trigger` 必填同款——用类型逼出全部调用点重新声明语义。

### 4.6 换芯队列的两态

> **已被取代（2026-12-02）**：本节的归零边沿换芯队列（含实施期修订 D14 / D15）已被 `2026-12-02-warm-pool-config-generation-design.md` 的「池内配置代际」整体取代——改配置不再停进程池，`WarmPool.reconfigure()` 同步抬代际、新回合只用新代际、在跑回合跑完自然退出。`pendingRespawn` / `pendingScopeRespawn` / `respawnWindows` 等机制已从代码中删除。本节仅作历史参考。

`pendingRespawn`（`runtime-registry.ts:271`）由纯 `instanceId` 改为两种条目：

| 条目 | 何时登记 | 作用面 |
|---|---|---|
| `member` | **自改类 op**（`OpContext` 只有 `callerInstanceId`、拿不到会话，`resource-ops.ts:57`）——与既有「绝不 mid-call 杀自己」的回合归零语义一致 | 该成员的全部活作用域 + 基础作用域 |
| `scope` | 团队能力增删（§6.3）时，该团队**有活跃回合**的活作用域 | 单个团队作用域 |

- 两类都在**回合归零边沿**执行（`drainRespawnQueue`）。
- 成员能力/模型变更、插件重载、workspace 配置变更**不走本队列**——它们是外部动作，保持今天的「立即生效」（§4.7）。
- 自改类操作不需要给 `OpContext` 补 sessionId：按 `member` 全量换芯即可，代价只是多换几个空闲进程。
- **实施期修订 D14**：作用域级条目只在**该作用域自己**的归零边沿排干（`onIdle` 带上本 runner 的作用域）——同成员其他作用域归零不得提前触发，否则会 mid-turn 杀掉正在跑的团队作用域。成员级条目不变（本就是「该成员任一作用域归零」触发，停的是全部）。
- **实施期修订 D15（修订本节与 §6.3）**：团队能力增删时，**已空闲的活作用域立即换芯**（`requestRespawnForTeamScopes` 为 async，IPC handler `await`），只有有活跃回合的才登记到归零边沿。不补这一条，用户加完能力后的第一条消息会落在旧工具面上。

### 4.7 非团队配置变更的传播

> **已被取代（2026-12-02）**：本节的「立即全停 + 只重启基础作用域」（D12）已被 `2026-12-02-warm-pool-config-generation-design.md` 取代——成员能力 / 模型变更、改定义、工作空间分配增删一律改为池内重配置（在跑回合不中断、下一轮起新配置）；只有撤销类（插件停用 / 重载）与真正的停止（成员移除 / 定义删除 / 团队解散 / 用户停止）仍停机。本节仅作历史参考。

现有三条路径都只按 `instanceId` 操作：成员能力写入（`resource-ops.ts:698-718`）、workspace 侧重启（`workspace/ipc.handlers.ts:176-179`）、插件重载（`plugin/reload.ts:103-119`）。改造规则：

- 保持「立即生效」的既有语义 → `stopAgentRuntime({ kind: 'member' })` 全停，然后只重启基础作用域；团队作用域按需重新拉起（懒拉起会读到新配置）。
- 代价明确：这些动作会中断该成员在各队伍的在途工作——与今天中断其唯一运行时的行为同性质，只是范围更宽。
- 不采用「只重建基础作用域」，否则团队作用域会长期跑旧工具面（「改了成员的技能，团队会话里没变」）。

## 5. 能力装配

### 5.1 装配顺序

```
merged = mergeCapabilities(def, allocation, memberDeltas)      // 既有三层
if (scope.teamId) merged.mcps   ∪= teamCapabilities(scope.teamId, 'mcp')
if (scope.teamId) merged.skills ∪= teamCapabilities(scope.teamId, 'skill')
→ 失效 ref 过滤（dropUnknownToolRefs 同款）→ 插件合并 → AGENT_CONFIG
```

- 团队层是**最后的并集**：成员自身的 removed 不否决团队层（成员级移除是个人偏好，团队能力是负责人显式配置）——设计者裁定。
- 团队挂的能力若已下线（技能被卸载 / MCP 被注销）：`team_capabilities` 行仍在，装配层**不过滤也不告警**（实施期修订 D22，更正本条原文「spawn 时过滤并 warn」）——MCP 未注册名作为悬空引用保留在 `mcpNames` 里，子进程按名发现不到工具、自然不出现；技能未安装走 userData 悬空路径、注册失败时子进程 stderr 留痕并跳过。后果：界面侧该引用既不列出也无法取消勾选，页签计数可能出现「已选 > 总数」（已知限制，见附录 C）。

### 5.2 派发快照按作用域

`buildDispatchSnapshot(workspaceId, instanceId)` 现在跨全部会话取并集（`spawn-helpers.ts:104`），改为按作用域过滤：团队作用域只看该团队的会话，基础作用域只看无团队会话。`isLeader` 与 `subAgents` 随之按作用域定型。这同时修掉一处隐性串味：基础作用域的成员不再因为「某个团队的会话里是 leader」而拿到派发工具。

### 5.3 团队技能索引

技能索引随 `AGENT_CONFIG.skills` 进入子进程 system prompt（`runtime-entry.ts:739`）。作用域进程只注册本作用域的技能 → 快速会话看不到团队技能，无需每回合重建索引。

## 6. 数据模型与迁移

### 6.1 新表 `team_capabilities`（迁移 094）

```sql
CREATE TABLE team_capabilities (
  team_id         TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  capability_type TEXT NOT NULL,          -- 'skill' | 'mcp'（本期只有这两种）
  capability_ref  TEXT NOT NULL,
  added_at        INTEGER NOT NULL,
  PRIMARY KEY (team_id, capability_type, capability_ref)
);
CREATE INDEX idx_team_capabilities_team ON team_capabilities(team_id);
```

- 与 `workspace_allocations` 同构（`migrations/index.ts:208`），便于阅读与迁移思维复用。
- `ON DELETE CASCADE`：团队解散即能力消失，无需清理任务。
- 写入前校验：技能 slug 必须已安装、MCP 名必须已注册；不合法人话拒绝（在 `team.ts` 服务层，参照 `addTeamMember` 的拒绝风格）。

### 6.2 `sessions.team_id`（同一迁移）

```sql
ALTER TABLE sessions ADD COLUMN team_id TEXT REFERENCES teams(id) ON DELETE SET NULL;
CREATE INDEX idx_sessions_team ON sessions(team_id);
```

写入点（三处生产路径）：

| 建会话路径 | 是否写 team_id |
|---|---|
| `createCollabSession(target.type='team')`（`im/session-ops.ts:240`） | 写 `target.teamId` |
| `createTeamTaskRoom(task.targetTeamId)`（`task/starter.ts:217`） | 写 `task.targetTeamId` |
| `create_task` 在团队会话里创建看板任务 | 任务行补写 `source_session_id`（`tools/task-tools.ts:234` 目前两个来源列都不写，`startTask` 因此走 `createNewTaskRoom` 建出 `team_id` 为 NULL 的执行会话）。补写后经 `startTask` 既有的「`sourceSessionId` 复用会话」分支（`task/starter.ts:127`）自然继承 `team_id`；若后续新增「新建执行会话」分支，必须复制来源会话的 `team_id` |
| `createCollabSession(type='agent' / 'members')`、`createQuick`、其他任务会话 | 不写（NULL） |

存量会话一律 NULL → 行为与今天完全一致（零迁移风险）。

`ON DELETE SET NULL` 的语义：团队解散后会话保留、回落基础作用域，其团队能力随之消失。

### 6.3 生效与失效时机

| 动作 | 数据写入 | 对模型生效 |
|---|---|---|
| 团队加技能/MCP | `team_capabilities` 插行 | **〔已作废 2026-12-02：改为池内重配置，见 12-02 设计〕** 该团队的**活作用域**：空闲的**立即换芯**（D15），有活跃回合的登记到它自己的归零边沿换芯（`scope` 条目，D14）；未建立的作用域首次 spawn 自然读到新能力 |
| 团队删能力 | 删行 | 同上 |
| 团队成员变化 | `team_members` | 已建会话不变（快照）；新建会话按新成员 |
| 团队解散 | 删 `teams` 行 | 先停该队全部活作用域（`{kind:'scope'}`，system 触发「团队解散」）→ `deleteTeam`（`session.team_id` 置 NULL、能力级联清空）→ 再清扫一轮停-删窗口里新懒拉起的作用域（D26）→ 下次派发按基础作用域拉起；确认文案如实披露后果（D25） |
| 成员停止 | `last_running=0` | 全部作用域停（既有语义） |
| 成员能力/模型变更、插件重载、workspace 配置变更 | 各自原表 | `{kind:'member'}` 全停 → 只重启基础作用域 → 团队作用域懒拉起（§4.7） |
| 自改类 op（agent 改自己的能力） | 原路径 | 登记 `member` 换芯，在回合归零边沿执行（§4.6） |

## 7. 路由改造（最大一块）

### 7.1 单一解析器

新增 `getRunnerForSession(sessionId, instanceId): AgentRunner | undefined` 与 `ensureScopeRuntime(scope)`。所有「按会话找运行中 agent」的地方只走这两个，不允许各自拼键。

### 7.2 现有查找点

`runners.get/has` 在 `src` 共 19 处，其中 17 处位于 `router-service.ts`（3245 行）：`routeUserChat`（`:562`）、周期注入、派发链两侧（pm/sub）、追问与裁决回执、车道恢复等。改造规则：

- 入站消息路径：`RouteUserChatInput` 已带 `sessionId`，直接解析作用域。
- 派发链：链记录里保存作用域（或保存会话 id 解析），pm 与 sub 两侧必须同作用域。
- 车道（`task/ipc.handlers.ts:360`）、任务恢复（`task/resume.ts:376`）：任务 → `execution_session_id` → 作用域。
- `ensureRunner` 注入的 `ensureMemberRuntime` 签名改为 `(scope) => Promise<void>`（`router-bootstrap.ts:33,66`；`start-chain.ts:32`）。

### 7.3 任务与恢复路径

- `executor.launch` / `startTaskAndKickoff`：任务启动后拿到 `executionSessionId`，再解析作用域。
- `resumeTask`：`resolveAssignmentId` 之后按任务会话解析作用域（续跑轮沿用同一作用域，不重算能力）。
- `initTaskDrivenRuntime`：只恢复基础作用域（§4.4）。

## 8. 界面

| 位置 | 改动 |
|---|---|
| 团队编辑（`TeamDialog.tsx`） | 新增「技能」「MCP」两个页签，复用 `CapabilityTabs` 的展示与勾选语义；勾选 = 加，取消 = 删；只列已安装技能 / 已注册 MCP |
| 团队卡片（`TeamsPanel.tsx`） | 显示「+N 技能 / +M MCP」，便于一眼看出这支队伍带了什么 |
| 会话界面 | 协作会话头部显示所属团队徽标；团队被解散后该会话回落为普通协作会话（可选一次性提示） |
| 成员面板 | 不变（在线 = `last_running`） |

> **[2026-12-24 修订]** 会话头部的团队标签改为由对象胶囊 `SessionTargetCapsule` 统一承载（普通会话与任务执行会话都走胶囊，原非 chat 会话的独立静态团队徽标已删除、团队名只渲染一份）；任务执行会话里的胶囊点击打开成员浮层。见 `docs/specs/2026-12-24-task-execution-session-ui-design.md`。

## 9. 兼容、边界与失败模式

- **存量数据**：`sessions.team_id = NULL`、`team_capabilities` 为空 → 行为与今天逐字节一致。
- **一个成员参与两支队伍**：两个作用域进程，各自的能力面互不影响（这是本设计的目标场景）。
- **团队会话里建的看板任务**：执行会话继承该团队（经 `source_session_id` 复用），队伍能力对成员成立；这是「在团队里让队长派活」该有的语义，不是额外特权。
- **会话建立后把成员移出团队**：会话成员快照不变、作用域能力不变（能力由会话绑定的团队清单决定，准入由会话成员表决定）。想收回能力 = 解散/重建会话，或删掉团队的这条能力。
- **团队解散时在跑**：立即停该队作用域 → 在跑任务转 paused（可恢复），会话回落基础作用域。
- **技能/MCP 被卸载**：spawn 时过滤 + warn，不阻塞。
- **子进程崩溃**：只影响本作用域；`last_running` 不动（用户意图未变），下次派发自然拉起。
- **OOM/进程数**：上界见 §4.4；无活动队伍不占进程。

## 10. 非目标

- 团队挂内置工具（权限白名单语义与 deny 交互复杂；表结构留 `capability_type` 扩展位，后续另议）。
- 团队级模型/供应商覆盖。
- 团队级 deny（禁用成员已有能力）。
- 团队嵌套 / 团队能力继承。
- 跨 workspace 团队。
- 作用域运行时的可视化运维面板（本期只做日志）。

## 11. 风险与防线

| 风险 | 防线 |
|---|---|
| 17 处 lookup 漏改 → 取到错误作用域的 runner（能力串味） | 单一解析器 + 「运行键」类型化（`type RuntimeKey = string & { __brand: 'runtimeKey' }`），禁止裸 `instanceId` 直接当键；派发链/车道/恢复各一条回归锁 |
| 停止语义被打散（停一个作用域误停全部 / 停成员留半个） | `stopAgentRuntime` 目标改判别联合类型，编译器逼出全部调用点 |
| 在途链止损过宽（解散一支队伍落定别队的链） | `settleChainsOnAgentStop` 按「链 → 会话 → team_id」过滤 + 用例矩阵 |
| 换芯时机不对（改了团队能力但进程没换） | 能力写入路径登记活作用域换芯；未建立的作用域靠首 spawn 自然生效 |
| 反向枚举漏项（按成员表推团队作用域） | 枚举一律以注册表活作用域为准，禁止按 `team_members` 推导（§4.2） |
| 自改类 op 拿不到会话、无法解析作用域 | 登记 `member` 级换芯（回合归零边沿），不给 `OpContext` 补 sessionId |
| 崩溃归因过宽（暂停了别的作用域的任务） | `pauseRunningTasksForAgent` 按 `sessions.team_id` 过滤 + 用例矩阵 |
| 启动恢复把团队作用域也预热 → 进程数翻倍 | `initTaskDrivenRuntime` 只遍历基础作用域 |
| 插件重载/配置变更只重建基础作用域 → 团队侧跑旧配置 | 统一走 `{kind:'member'}` 全停再只重启基础（§4.7） |
| 团队解散留下孤儿进程 | 解散路径先停活作用域再删行（§6.3） |

## 12. 回归锁清单

1. 快速会话里成员的 `mcpNames` / `skills` 不含团队附加项。
2. 同一成员属两队、两会话交替派发 → 各自工具面互不混入，且是两个独立运行键。
3. 团队加/删能力 → 空闲换芯后再派发，工具面相应出现/消失。
4. 停止成员 → 全部作用域销毁 + `last_running=0`；在途链止损回执触发源正确。
5. 停止单个作用域（团队解散）→ 只暂停本作用域任务，基础作用域任务不受影响。
6. 团队删能力/解散后，存量会话 `team_id` 为 NULL → 回落基础作用域。
7. 派发子 agent 落在同一团队作用域，不串到基础作用域或其他队伍。
8. `buildDispatchSnapshot` 按作用域过滤：基础作用域不再看到团队会话的 subAgents。
9. 任务恢复（断点续跑 / 配额续跑）沿用原作用域。
10. 迁移 094 后旧库行为不变（`team_id` 全 NULL、能力表为空）。
11. 停止单个作用域时，别的作用域在途派发链不被落定（链 → 会话 → team_id 过滤）。
12. 成员配置变更 / 插件重载后，该成员的团队作用域重建时读到新配置。
13. 团队会话里建的看板任务，执行会话继承团队；其成员在任务里保有团队能力。
14. 团队能力变更只对**活作用域**登记换芯；未建立的团队作用域首次拉起即生效（无遗漏、无重复）。

## 13. 分期与工作量

| 期 | 内容 | 规模 |
|---|---|---|
| P1 数据层 | 迁移 094、`team_capabilities` CRUD、`team.ts` 校验、IPC/类型、`session.team_id` 三个写入点 | 0.5–1 人日，可独立合入（能力尚未消费，零行为变化） |
| P2 运行时 | 作用域类型/运行键、注册表改键、启停判别联合、懒拉起、启动恢复、崩溃归因、链止损按作用域、换芯队列两态 | 2–2.5 人日 |
| P3 路由与装配 | 作用域解析器、17 处 lookup、派发快照、`buildSpawnOpts` 团队层、任务/恢复路径 | 2–3 人日（最大风险段） |
| P4 界面与回归锁 | 团队能力页签、团队卡片徽标、会话团队徽标、§12 十四条锁 | 1–1.5 人日 |

合计约 **5.5–8 人日**（熟手，不含评审回合）。测试面：直接引用运行时注册表的用例文件 18 个，加 router/派发夹具，预计改动 30–50 个文件。

## 附录 A 裁定汇总

**用户裁定**
- U1 走乙（按实例 + 团队起运行时），不走「并集 + 每回合收窄」。
- U2 团队能力清单可加可删。
- U3 在线与启停：成员一个主开关（停 = 全停，起 = 懒拉起）。
- U4 预热：只预热基础作用域，团队作用域首次使用才起。

**设计者裁定（可否决）**
- D1 团队层为最后并集，成员级 removed 不否决团队层。
- D2 团队作用域看活的 `team_capabilities`，成员资格看会话快照。
- D3 团队解散：先停作用域，`session.team_id` 置 NULL 回落基础作用域。
- D4 临时组队会话不挂团队（与用户规则一致：不是来自团队的会话没有团队能力）。
- D5 本期只覆盖技能与 MCP。
- D6 运行键类型化，禁止裸 instanceId 当键。
- D7 界面本期不做作用域运维面板。
- D8 「按团队找作用域」一律枚举注册表活作用域，禁止按 `team_members` 推导（已移出团队但会话仍在跑的作用域会被漏掉）。
- D9 在途链止损按作用域过滤（链 → 会话 → team_id），避免解散/换芯波及别队。
- D10 自改类 op 不做会话级解析，按 `member` 级换芯（回合归零边沿），不给 `OpContext` 补 sessionId。
- D11 团队会话里建的看板任务继承团队（`create_task` 补写 `source_session_id`）。
- D12 非团队的配置变更保持「立即生效」语义：全停该成员的全部作用域，再只重启基础作用域。
- D13 `last_running` 仍是自动拉起会写的列（与今天 `routeUserChat` 的自动拉起一致），不引入「离线不能被拉起」的新例外。

## 附录 B 评审记录（2026-12-01，独立评审）

评审提出的 6 条全部已回填正文，无需用户裁决：

| # | 问题 | 落到哪 |
|---|---|---|
| 1 | 单作用域停止时在途链止损是否按作用域过滤 | §4.5 第三条 + D9 + 锁 11 |
| 2 | 「该团队全部成员的作用域」从哪个集合枚举 | §4.2 枚举口径 + D8 + 锁 14 |
| 3 | 非团队配置变更是否也要换芯团队作用域 | §4.7 + D12 + 锁 12 |
| 4 | 自改类 op 拿不到会话，作用域无法解析 | §4.6 两态队列 + D10 |
| 5 | 队长 `create_task` 派出的任务落在哪个作用域 | §6.2 第三个写入点 + D11 + 锁 13 |
| 6 | 懒拉起会不会把已停止成员拉回来并点亮在线 | §4.3 自动拉起段 + D13 |

## 附录 C 实施期修订（2026-12-01/02，分支 `feat/team-scoped-capabilities`）

以下为实施期由设计者做的裁定（均经任务评审核实），用户可否决：

- **D16 基础作用域的运行键 = `instanceId` 本身**（修订 §4.1 的键形状）。只有团队作用域才带 `@<teamId>`。理由：路由里既有的按实例查找在无团队会话下零改动即正确，团队作用域是纯增量。已就地修订 §4.1。
- **D17 `create_task` 只在「所在会话挂了团队」时才落 `source_session_id`**（§6.2 第三写入点的收窄）。普通会话维持「新建执行会话」的既有行为——本设计不顺带改变所有 agent 建任务的执行会话选择。锁：`tests/im/session-team-link.test.ts`。
- **D18 RouterService 对「会话不存在」不回落**（§4.2 原文的落实细节）：`runnerFor` 得 undefined + warn，不静默回落基础作用域；`sessions` 表不存在（只在没跑迁移的测试里出现）视为基础作用域、静默；其他读库故障 stderr 留痕后按「会话不存在」处理（先例 `runtime-roles.ts` 的 `tasksTablePresent`〔2026-12-07 加注：`tasksTablePresent` 已随分支 `feat/plugin-master-switch-agents` 移除——表存在判定收口为 `storage/db.ts` 的 `tableExists(name)`，`runtime-roles.ts` / `runtime-scope.ts` / `definition-availability.ts` 三处都从它取，见 `docs/specs/2026-12-05-plugin-master-switch-agents-design.md` 附录 A 的 A1；本条其余内容不变〕）。附带收紧：`routeDispatch` 的 runner 查找前移到校验之前后，未校验事件不再能触发进程拉起。既有「幽灵会话不阻塞派发」的测试夹具随新语义改为真实会话行。
- **〔已作废 2026-12-02，见 12-02 设计〕D14 作用域级换芯只在本作用域自己的归零边沿排干**（修订 §4.6）。任务评审发现：按成员取条目会让同成员其他作用域的归零边沿 mid-turn 杀掉正在跑的团队作用域。
- **〔已作废 2026-12-02，见 12-02 设计〕D15 已空闲的活作用域立即换芯**（修订 §4.6 / §6.3）。任务评审发现：只登记到归零边沿的话，空闲的团队作用域要等下一次回合结束才换芯，用户加完能力后的第一条消息会落在旧工具面上。
- **D19 `task/resume.ts` 续跑在执行会话行缺失时回落基础作用域**（`scopeForSession(...) ?? baseScope(...)`，与 §4.2 的「不回落」不对称）。只为保留「无执行会话的任务保持原行为」；只在会话行被删的竞态下可达；整分支评审后补了 `logger.warn` 留痕。
- **D20 D6「运行键类型化」不实现品牌类型，以源码读取型回归锁替代**（整分支评审实录：`cycle-lifecycle.ts` 一处裸键查找漏网，团队会话硬超时的聚合注入静默失效——T6 的 grep 门禁只扫了一个文件）。替代防线：`tests/agent/runner-lookup-lock.test.ts` 递归扫 `electron/src/main/**/*.ts`，`runners.get(` / `agentRunners.get(` / `agentRunners.has(` 的出现位置必须恰好等于允许清单（`router-service` 的 `runnerFor` 内 1 处、`cycle-lifecycle` 的未注入回退 1 处、`task/resume` / `task/ipc.handlers` / `start-chain` / `init-runtime` 各 1 处）。同时 `CycleLifecycleDeps` 加可选 `runnerFor`，`RouterService.endCycle` 注入 `(s, i) => this.runnerFor(s, i)`。
- **D21 空闲团队作用域回收**（修订 §4.4）：团队作用域归零后 10 分钟、不 busy 且无待换芯 → 销毁该作用域的 runner / pool（不发停止通知、不暂停任务）。
- **D22 团队挂的已下线能力不过滤不告警**（更正 §5.1 原文）：MCP 未注册名作悬空引用保留、技能未安装走悬空路径；~~界面侧不可见不可移除~~ **界面侧已可见可移除（2026-12-02 修订，分支 `fix/post-merge-minors` T5）**：`listTeamCapabilities` 回传 `unresolvedSkills` / `unresolvedMcps`（含插件在本工作空间停用的 MCP），`TeamCapabilityPicker` 把「已失效」与「不在候选池」的引用单列「不可用（N）」组、可移除，已选数取与候选的交集（不再出现「已选 > 候选」）；`TeamsPanel` 徽标排除未解析——原已知限制。
- **〔已作废 2026-12-02，见 12-02 设计〕D23 能力增删 IPC 不等待换芯**（修订 §6.3 / D15）：`team:add/removeCapability` 只 `await` DB 写，`requestRespawnForTeamScopes` 改为 fire-and-forget（失败 `logger.warn`，能力已写入、下次拉起仍读到新能力）。原因：立即换芯含子进程握手（Windows 实测单次数秒到十余秒），`await` 会让勾选框冻结。
- **D24 冲突 fork 的新建执行会话复制来源会话的 `team_id`**（§6.2 预留的注意事项落实：`createNewTaskRoom` 经 `teamIdForSession(task.sourceSessionId)`）。
- **D25 解散团队的确认文案如实披露后果**（§8 补充）：「从该团队建立的会话将失去团队附加能力，进行中的回合会被中止（任务转为暂停，可恢复）」。
- **〔已作废 2026-12-02，见 12-02 设计〕D26 换芯的并发停止窗口用代际计数复核**：模块级 `stopEpoch` 在每次 `stopAgentRuntime` 自增，`respawnScopeNow` 拉起前复核代际（快照取在自家 stop 之后——自家 stop 也会让代际自增）；`team:delete` 在删行后再清扫一轮 `liveScopesOfTeam`。

实施后带着的已知限制（整分支评审登记、留待后续）：
- 成员级换芯（自改类 op）在「任一作用域归零」时全停：agent 在快速会话里自改能力，会 mid-turn 打断它在本团队会话里的在途任务（任务转 paused 可恢复）。与 §4.7 接受的代价同性质；后续可改为「全部活作用域都空闲」再排干。
- ~~`AgentRunner.hasWaitingDispatchWork` 按实例全库查~~ 已随 `fix/post-merge-minors` T6 解决：按 `AgentRunner.teamId` 作用域过滤（基础 `IS NULL`、团队 `= ?`、`undefined` 保持全量供旧构造），基础与团队作用域各有正反向常驻锁。
- ~~孤儿能力引用不可见不可移除（D22）~~ 已随 `fix/post-merge-minors` T5 解决（见 D22）。残留（既有、留后续）：成员 / 定义级的 `CapabilityTabs` 同款候选池滤法，插件停用的 MCP 大概率有同款隐形引用；候选拉取失败时已选项不可见（重开弹窗即恢复）。
- ~~`lookupTeamName` 逐会话点查；`agent.store` 三个 action 无单测；`settleChainsOnAgentStop` 每链两次 `get`~~ 均已随 `fix/post-merge-minors` T5 / T6 解决（会话列表改 `LEFT JOIN teams`；store 三 action 有转发 / 刷新 / 错误上抛断言；每链单次 `get`）。
- 任何停止路径与 `routeUserChat` 取到旧 runner 后跨过一次停止，旧池的 `acquire` 会冷启动一个不在注册表里的子进程（靠常驻空闲计时器兜底回收）——既有暴露面，非本设计引入。
- 立即换芯经 `stopAgentRuntime({kind:'scope'})` 会把并发闸门里排队未开跑的链一并落定（回执「可续派」，续派即带新能力）。
