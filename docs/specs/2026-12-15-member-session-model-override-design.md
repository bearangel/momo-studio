# 成员级模型配置与会话临时模型设计

- 状态：已实现，待负责人验收（2026-12-17 全量门禁：electron 793 文件 / 9281 用例里 **1 条失败**——`tests/sandbox/win-process-view.test.ts` 的断言对检出路径长度的脆弱依赖〔K1，不是 main 的缺陷〕——其余通过，renderer 315 文件 / 5231 用例全绿，见附录 C 末段；**终审修复波（2026-12-17，最终代码 `1ee02c4c`）之后重跑的全量门禁**：electron 793 文件 / 9288 用例里仍是那 1 条失败，renderer 315 文件 / 5240 用例全绿，见附录 C 末段。Builder Check 结果见附录 B；实施期修订见附录 C。**头部芯片的收缩方案（R-P10，含 Ruling 41 的 16px 下限）待负责人在预览门禁确认**；隔离真机验收已于 2026-12-17 做过（报告 `.omo/qa-reports/2026-12-17-member-session-model-override/report.md`，pass 22 / 总 27；查出的 D1 / D2 / D3 已在验收缺陷修复波修掉——附录 C R-P14，回归验收已于 2026-12-18 做过，pass 10 / 总 10——报告 `.omo/qa-reports/2026-12-18-member-session-model-override-regression/report.md`）；验收缺陷修复波之后的全量门禁（在 `59ea3fda` 上取数，2026-12-18）：electron 796 文件 / 9344 用例里仍是那 1 条失败，renderer 316 文件 / 5243 用例全绿，见附录 C 末段；真实双节点与 Windows 未验）
- 行号总注：正文里的行号是**设计时**的位置，此后代码几经改动已经漂移——一律以当前代码为准；要定位时按函数名 / 符号名查。
- 日期：2026-12-15
- 分支：`feat/member-session-model-override`
- 取舍一句话：**模型从「定义上的一个字段」变成「三层取值」——会话临时模型 > 成员配置 > 资源库定义；成员配置落库、改配置不停机，会话临时模型按轮随 task-config 下发、不动运行时池**
- 界面依据：P1 静态预览已获确认（主检出 `.omo/previews/2026-12-15-session-model-switch.html`，生成与自检脚本 `build-session-model-switch.mjs` / `shot-session-model-switch.mjs` 同目录；gitignored）。定值清单见 §10
- 上游关系：不改 v25「定义全局 + 成员制」（`docs/specs/2026-08-31-agent-team-session-redesign.md`）；生效方式沿用池内配置代际（`docs/specs/2026-12-02-warm-pool-config-generation-design.md`）；按轮覆盖沿用多模态 `vision` 的接线教义（`docs/specs/2026-09-26-image-input-multimodal-design.md`）

## 1. 背景与问题

负责人实测：在 A 工作空间给 momo 换模型，B 工作空间的 momo 也跟着变。读码确认这不是偶发缺陷，是现行设计：智能体定义全局（`agent_definitions.workspace_id` 列已 DROP），模型三字段（`model_provider_id` / `model_name` / `thinking_json`）存在定义上，`workspace_agent_members` 没有任何模型列。「编辑成员」弹窗保存模型时直接改全局定义（`renderer/src/components/agent/MemberEditDialog.tsx:194` 调 `ipc.agent.updateDefinition`）。

同一根因还有三条路径会把一个工作空间的改动扩散到全部工作空间：

| 路径 | 位置 | 现状 |
|---|---|---|
| 加入工作空间时回写默认模型 | `electron/src/main/agent/ipc.handlers.ts:136-148` | 定义无模型时把全局默认模型写进**定义** |
| 智能体自改档案（含换模型） | `electron/src/main/agent/resource-ops.ts:867-927`（`opUpdateProfile`） | 写**定义**，并对该定义的全部在线成员池内重配置 |
| 资源库改模型 | `agent:updateDefinition` 处理器 → `reconfigureRunningInstancesByDefinition` | 全部在线成员下一轮换模型 |

工具 / MCP / 技能今天已经是成员级增减（三层能力合并 + 成员 deltas），不串工作空间；真正串的只有模型。

## 2. 目标、非目标、反目标

### 目标

1. 每个工作空间的成员可以有自己的模型配置，不影响其他工作空间（**成员级配置**）。
2. 在某个会话里临时换模型完成任务，新建会话不受影响（**会话临时模型**）。
3. 协作会话里可以整体换、也可以按成员单独换。
4. 智能体自改模型只影响自己所在的工作空间。

### 非目标（明确不做）

- 「模板 / 副本」式的定义隔离：资源库定义仍全局，系统提示词、名称、图标、默认能力基线在资源库修改后仍影响全部工作空间。
- 任务执行会话（`kind === 'task_execution'`）、只读会话里的换模型入口。**[2026-12-24 修订]** 本地任务执行会话（非只读）已开放会话临时模型（只读委派跟踪会话仍不出入口、主进程仍拒）——见 `docs/specs/2026-12-24-task-execution-session-ui-design.md` 与本文附录 D。
- 团队管理界面的「队长」文案（`TeamDialog` / `TeamsPanel` / `SessionLauncher`）统一成「主智能体」——另行决定。
- momo-hub 协议变更；会话临时模型不进跨节点快照（它是会话运行态，不是工作空间配置）。
- 自动命名、记忆提取跟随会话临时模型。

### 反目标（做出来即失败）

- 任何路径把成员级或会话级的模型写回 `agent_definitions`。
- 会话临时模型触发运行时重配置、重启或新起一套运行时。
- 成员编辑弹窗里还出现「模型为全局定义属性」的提示或行为。
- 旧载荷（不带新字段）的 `task-config` 行为发生变化。

## 3. 设计总览

| 层 | 存哪里 | 谁写 | 怎么生效 | 生命周期 |
|---|---|---|---|---|
| 会话临时模型 | `session_model_overrides`（按会话 + 成员） | 会话头部的模型入口、会话成员面板 | 每轮开始时随 `task-config` 下发，下一轮生效 | 随会话存盘，会话删除即消失；新建会话不带 |
| 成员配置 | `workspace_agent_members` 新增三个可空列 | 工作空间的成员编辑、智能体自改 | 池内重配置（`reconfigureMemberRuntime`），下一轮生效 | 随成员行 |
| 资源库定义 | `agent_definitions`（现状） | 资源库的编辑 / 配置 | 池内重配置（现状） | 现状 |

取值规则：**某一轮实际使用的模型 = 该会话对该成员的临时模型 ?? 该成员的配置 ?? 定义**。前两层缺省（NULL / 无行）时行为与今天逐字相同。

## 4. 数据模型（迁移 097）

```sql
-- 成员级配置：NULL = 跟随定义
ALTER TABLE workspace_agent_members ADD COLUMN model_provider_id TEXT;
ALTER TABLE workspace_agent_members ADD COLUMN model_name       TEXT;
ALTER TABLE workspace_agent_members ADD COLUMN thinking_json    TEXT;

-- 成员密钥覆盖绑定供应商（§5.4）：存量有覆盖密钥的成员，绑定到它定义当前的供应商
-- （R-P2：列名带表限定，防日后给 agent_definitions 加同名列时静默改义）
ALTER TABLE workspace_agent_members ADD COLUMN api_key_override_provider_id TEXT;
UPDATE workspace_agent_members AS m
   SET api_key_override_provider_id = (SELECT d.model_provider_id FROM agent_definitions d WHERE d.id = m.agent_definition_id)
 WHERE m.api_key_override = 1;

-- 会话临时模型：一行 = 「这个会话里，这个成员用这个模型」
CREATE TABLE session_model_overrides (
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  instance_id       TEXT NOT NULL REFERENCES workspace_agent_members(instance_id) ON DELETE CASCADE,
  model_provider_id TEXT NOT NULL,
  model_name        TEXT NOT NULL,
  thinking_json     TEXT,
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (session_id, instance_id)
);
```

- 除密钥覆盖的供应商回填（§5.4）外不做数据迁移：新列全 NULL、新表为空，升级后行为不变。
- `thinking_json` 的语义两层不同，见 §5.2。
- 成员被移出工作空间、会话被删除时由外键级联清理。
- 列上不加外键：引用完整性由「删除供应商」的阻断查询保证（§12）。

## 5. 解析链（单一入口）

新模块 `electron/src/main/agent/member-model.ts`，叶子模块（只依赖 `storage/db`、`provider-crud`、`spawn-helpers` 的 resolve 系列与 `agent-queries`；实施期另含 `llm/model-catalog`〔`resolveMaxTokensParam` 的实际住处〕与仅类型的 `runtime-config` / `types`——R-P3），禁止 import 注册表 / 路由 / start-chain。

叶子纪律由两把源码读取型锁钉死：`tests/agent/member-model.test.ts`「叶子纪律锁」锁 `member-model.ts` 的 import 清单恰为允许清单（7 项）；`tests/agent/member-model-lookup-lock.test.ts`「定义模型直读允许清单」锁全 `src/main` 的直读面（见 §5.3 表后的说明）。两把锁都不算传递闭包——解析链经 `provider-crud` / `spawn-helpers` 连到很大一片（静态值导入闭包 241 文件，含 `dispatch-concurrency-gate`、`task/executor`、`tools/resource-tools`；把函数体内的动态 `import()` 也算上是 385 文件，再多含 `hub/mirror-applier`、`resource-ops`、`router-service`、`agent-runner`、`memory/extraction`）。所以「谁能 import 解析链」分两类：按宽口径在闭包内的三处不 import 它——并发闸门与让位判定用 `agent-model-ref` 的同口径 SQL 投影、镜像落位读 `rowToMember` 投影的 `effectiveModel`（契约用例锁它与 `resolveMemberModel` 逐值一致）；写成员配置一律经零重依赖的叶子 `agent/member-model-store.ts`（`writeMemberModelOverride`，调用方 = `agent:setMemberModel` / `opUpdateProfile` / `mirror-applier`）。其余读取点（`router-service`、`agent-runner`、`memory/extraction`、`im/session-naming`、`im/session-ops`、`compaction` 经 `resolveSessionLlm`、`resource-ops`、`hub/snapshot-builder` 与拉起链四处）直接 import。

### 5.1 三个函数

```ts
/** 成员的配置模型：成员覆盖 ?? 定义 */
resolveMemberModel(instanceId: MemberModel): { source: 'member' | 'definition'; providerId; modelName; thinkingJson }

/** 某一轮实际使用的模型：会话临时 ?? 成员配置 ?? 定义 */
resolveTurnModel(sessionId, instanceId): { source: 'session' | 'member' | 'definition'; providerId; modelName; thinkingJson } | null

/** 给 spawn / 重配置链用的「有效定义」：成员有覆盖时把定义的模型三字段换掉，其余字段原样 */
applyMemberModel(def: AgentDefinition, memberModel): AgentDefinition
```

所有读取点一律经这三个函数，不得再手写 `def.modelProviderId ?? …` 或各写一份 SQL。

### 5.2 思维模式（`thinking_json`）的取值

- 来源是**定义**：不变——`def.thinkingJson ?? provider_models 里该模型的 thinking ?? auto`（`spawn-helpers.ts` 的 `resolveThinkingConfig`）。
- 来源是**成员配置**或**会话临时**：`该层的 thinkingJson ?? provider_models 里该模型的 thinking ?? auto`。该层留空表示跟随模型级，**不继承定义的 `thinkingJson`**——定义的思维配置是给定义的模型调的，换到别的模型上档位可能越界。

### 5.3 读取点改造清单（主进程）

「层」一列：成 = 需要认成员配置；会 = 还需要认会话临时模型。

| # | 位置 | 现状 | 改法 | 层 |
|---|---|---|---|---|
| 1 | `agent/member-runtime-opts.ts` `buildMemberRuntimeOpts` | 读定义的模型 | `applyMemberModel` 后再走原校验链。验收缺陷修复波（R-P14）补：带 `opts.sessionId` 时未配置成员按本会话的临时模型拉起（仅拉起链——会话 id 由 `pullUpRunner` / `task/resume.ts` 透传；重配置不带会话，第 2 轮起对已有配置的池另以钉住的底座模型兜底，R-P14 ⑥） | 成（拉起链另认会话临时，拉起只有这一条出路；重配置的兜底是钉住底座模型） |
| 2 | `agent/init-runtime.ts:56-67`（开机恢复） | 同上 | 同上 | 成 |
| 3 | `agent/ipc.handlers.ts` `agent:start`（:458-484） | 同上 | 同上 | 成 |
| 4 | `agent/preset-team-bootstrap.ts` `fromWorkspaceDefault`（:103-111） | 读默认成员的定义模型 | `resolveMemberModel` | 成 |
| 5 | `agent/agent-model-ref.ts` `resolveAgentModelRef` | SQL 直连 `d.model_provider_id` | 「成员配置 ?? 定义」的 SQL 投影。实施期口径：`CASE WHEN m.model_provider_id IS NOT NULL AND m.model_name IS NOT NULL THEN m.model_provider_id ELSE d.model_provider_id END`（判据收成一份常量 `MEMBER_OR_DEFINITION_PROVIDER_SQL`，闸门的在跑数 SQL 共用）——两列皆非空才算成员配置，半截行跟随定义；逐列 `COALESCE` 会把半截行拼成「成员的供应商 + 定义的模型名」这个从未存在过的组合，不采用 | 成 |
| 6 | `agent/dispatch-concurrency-gate.ts`（在跑数 SQL） | 按 `d.model_provider_id` 计数 | 认实际供应商，见 §6.4。实施期落法：准入（`admitOrEnqueue`）的供应商由调用方解析好传进来并记在该链的在途登记上；在跑数的库口径只认到「成员配置 ?? 定义」（闸门 import 不到解析链），排除集合改为**全部供应商**的闸门在跑集合 | 成 + 会 |
| 7 | `agent/dispatch-concurrency-gate.ts` `isBlockedForResume`（原列的 `spawn-helpers.ts` `resolveDispatchProviderId` 已删除——零调用点） | 经 #5 | 派发准入的供应商解析移到 `RouterService.routeDispatch`（调 `admitOrEnqueue` 之前经 `resolveTurnModel` 认会话临时模型）；`isBlockedForResume` **不做会话感知**，仍只认到「成员配置 ?? 定义」（R-P4：它只服务已退役的配额续跑遗留行，调用方 `task/executor` 在解析链闭包内、没有会话上下文可传；判定是公平性优化，读库失败按不让位） | 成（准入：成 + 会） |
| 8 | `agent/router-service.ts:1561` `resolveTargetVision`、`:1511` 成员模型 SQL | 按定义的模型算视觉能力 | 经 `resolveTurnModel(sessionId, instanceId)` 的模型算 | 成 + 会 |
| 9 | `im/session-ops.ts:508`（`SessionMemberInfo`） | 按定义的模型算 `vision` | 算法同上，并带上模型字段（§8） | 成 + 会 |
| 10 | `memory/extraction.ts` `resolveSessionLlm`（:239）、`im/session-naming.ts`（:110-143） | 读接待成员的定义模型 | 读成员配置模型；**不认**会话临时模型 | 成 |
| 11 | `compaction/service.ts:89`（压缩摘要） | `resolveSessionLlm`（会话主智能体模型） | 跟随发起该回合的成员在本会话的实际模型 | 成 + 会 |
| 12 | `agent/resource-ops.ts` `opDescribeAgent`、`resolveAgentTarget` 的调用方 | 报定义的模型 | 报 `resolveTurnModel` 的结果。实施期：`describe_agent` 经 `resource-op` 线协议的**可选** `sessionId` 拿到会话（子进程侧只在 `describeAgent` 时带，R-P7）；ctx 没有会话时只报到成员配置这一层，不报别的会话的临时模型。`resource_list` 的 `modelConfigured` 与 `describe_agent` 的 `definition` 段读的是定义自身的值，留在直读锁允许清单里 | 成 + 会 |
| 13 | `hub/snapshot-builder.ts` `memberModelBindingOf`（:266-280） | 按定义的模型导出 | 按成员配置模型导出（不含会话临时）；经 `resolveMemberModel`（该模块不在解析链闭包内）。成员配置引用的供应商已删 → 该成员不带段并留一条 warn，不退回定义的模型 | 成 |
| 14 | `hub/mirror-applier.ts` `balanceMemberModelBinding`（:158-212）与自愈②（:788-812） | 写定义 | 改写**该成员的覆盖**，见 §11。实施期：写经 `member-model-store`、读 `rowToMember` 投影的 `effectiveModel`（该模块按宽口径在解析链闭包内）；自愈①（复用既有定义）同时保留 `thinkingJson`，不再被清成 NULL（既有缺陷，顺手修） | 成 |
| 16 | `agent/spawn-helpers.ts` `resolveApiKey`（:194-205）、`agent/crud.ts` `updateAssignmentApiKey`（:325-340） | 覆盖密钥与供应商无关 | 绑定供应商，见 §5.4 | 成 + 会 |
| 17 | `agent/provider-crud.ts` `deleteProvider`（:435-450） | 只列定义引用 | 见 §12 | 成 + 会 |
| 18 | `agent/agent-queries.ts` `rowToMember`、`WorkspaceMemberRow` | 无模型字段 | 带出覆盖与生效模型（§8） | 成 |

本表共 **17 行**：原清单 18 处，设计时把「记忆提取」（`memory/extraction.ts`）与「会话命名」（`im/session-naming.ts`）两处并进第 10 行；16–18 沿用原序号以便与消费面矩阵 W2 对齐，所以 15 号空缺——矩阵 W2 的第 10 / 11 行 = 本表第 10 行，矩阵第 12–15 行 = 本表第 11–14 行。

`ipc.handlers.ts` 的 `agent:addMember`（加入工作空间时回写默认模型到定义；设计时 `:136-148`，现在是 handler 里的 `if (!def.modelProviderId)` 分支）**不改语义**：那是给模板补一个默认模型，不是用户在工作空间里做的修改。终审修复波（Ruling 37）只修了它后面的一个 main 既有缺陷（K2）：兜底回写之后拉起仍用回写前读的 `def`，`buildSpawnOpts` 必抛「未配置 modelProviderId」、成员行却已插入——现在用带上回写值的有效定义拉起（`agent:start` 同款兜底同修）；「兜底改写成员覆盖而不是定义」的语义变体另行立项。验收缺陷修复波第 1 轮（控制者裁定 2，附录 C R-P14 ⑤）：兜底回写之后追加一次对该定义**全部在线实例**的池内重配置（`reconfigureRunningInstancesByDefinition(def.id)`，fire-and-forget、失败只 warn）——回写本身（给模板补默认模型、写定义）的语义不变；此前无伤大雅，是因为没配模型的定义不可能有在线运行时，而未配置成员可以靠会话临时模型被拉起之后这成了真实的口子。

**直读锁（实施期）**：上表由源码读取型回归锁 `tests/agent/member-model-lookup-lock.test.ts` 机械强制，与 `tests/agent/runner-lookup-lock.test.ts` 并列。它递归读 `src/main/**/*.ts`（不含 `storage/migrations/`），统计三种「不经解析链、直接拿定义的模型字段」的形态——属性读 `<定义>.modelProviderId / .modelName / .thinkingJson`（接收者名字含 def / definition）、带表别名的 SQL `d.model_provider_id`、`agent_definitions` 与无别名的 `model_provider_id` 同现——并**双向**断言命中文件集合与各文件命中数恰为允许清单：清单外的文件出现直读即红；清单内的文件改走解析链之后必须移除（清单不许过期）；SQL 投影写法另按文件登记（`agent/agent-model-ref.ts` 的供应商列与模型名列两个投影常量）。清单里只有解析链自身（`agent/member-model.ts`，「成员配置 ?? 定义」那一条 JOIN）与「读写的本来就是定义本身」的消费面：`crud.ts`（定义写入与合并）、`builtin.ts` / `preset.ts` / `plugin/agent-sync.ts`（定义级模板同步）、`hub/publish.ts`（发布模板）、`agent-queries.ts`（成员清单的 `def_*` 投影列，契约用例锁它与解析链逐值一致）、`spawn-helpers.ts`（消费入参的「有效定义」）、`ipc.handlers.ts`（成员刚建立、必然还没有成员配置的两个入口与模板兜底判定）、`provider-crud.ts`（删供应商的引用清点）、`resource-ops.ts`（`modelConfigured` 与 `definition` 段）、`mirror-applier.ts`（自愈①）。已知盲区（正则锁的边界）：`def!.x`、解构、接收者叫别的名字——新增读取点直接走解析链，不要给变量换名字绕锁。

### 5.4 成员密钥覆盖绑定供应商

现状：`resolveApiKey(instanceId, providerId)` 先读密钥环里的 `agent.<instanceId>.api_key_override`，与传入的供应商无关。过去模型只能在定义上换，问题不显；成员配置和会话临时模型让「换到另一个供应商」从会话头部一键可达，照旧实现会把为供应商 A 录入的密钥发给 B 的端点。

规则：**成员密钥覆盖绑定「成员 + 供应商」**。

- 一个成员同时只有一把覆盖密钥，密钥环键名不变；新列 `api_key_override_provider_id` 记录它属于哪个供应商。
- `updateAssignmentApiKey(instanceId, apiKey, providerId)`：设置时一并记录供应商；清除时一并清空。为另一个供应商重新设置会覆盖前一把（与今天「一个成员一把」一致）。
- `resolveApiKey(instanceId, providerId)`：仅当 `api_key_override_provider_id === providerId` 时用覆盖密钥，否则用该供应商自己的密钥。成员配置或会话临时模型换到别的供应商时自然不会错发。
- 调用方传的供应商一律是**实际使用的供应商**（经 §5.1 解析）。
- 界面（**R-P9，实施期改准**）：原定「成员编辑弹窗的密钥区标明『为 {供应商名} 单独设置』……并允许为 {B} 重设」两条**不适用**——成员密钥设置的界面入口不存在（2026-09-06 的 `557175b7` 已移除弹窗密钥区与卡片的「更新密钥」，`updateMemberApiKey` 在渲染层零调用点），本设计不恢复入口，绑定规则只在数据与解析层生效。密钥相关提示只在成员有历史遗留的覆盖密钥（`apiKeyOverrideProviderId` 非空）时出现：归属 = 当前生效模型的供应商 →「为 {供应商名} 单独设置」；不一致 →「已为 {A} 单独设置密钥；当前模型使用 {B}，该密钥不生效」（成员没有生效模型时说「当前未配置模型」）。常态下界面不出现任何密钥文案。
- `WorkspaceAgentMember.hasApiKeyOverride` 的含义收窄为「对当前生效模型的供应商有覆盖密钥」，另带 `apiKeyOverrideProviderId`。
- 存量行由迁移回填后行为不变；定义本身没有模型、回填不到的保持 NULL，按不生效处理并留一行日志。

## 6. 按轮下发：会话临时模型的运行时接线

### 6.1 为什么能这样做（读码事实）

模型不是绑在子进程上的：`runtime-entry.ts` 的 `runChatLoop` 每一轮都用该轮的 `config` 新建 LLM 客户端（:1220），自动压缩阈值读的也是该轮 `config.contextWindow`（:2047）。主进程今天已经在按轮覆盖字段：`RouterService` 把 `vision` 放进 `TaskConfig`（`router-service.ts:1005-1029`）→ `AgentRunner` 条件透传（`agent-runner.ts:606`）→ `runTaskChatLoop` 并入本轮配置（`runtime-entry.ts:3010`）。会话临时模型走同一条通道，同一个常驻子进程并发服务多个会话也不冲突。

### 6.2 线协议

`TaskConfig`（`runtime-config.ts:381`）新增可选字段：

```ts
/** 本轮使用的模型（会话临时模型在场时由主进程解析并下发；缺省 = 用 AGENT_CONFIG 的模型）。字段名与 AGENT_CONFIG 同名字段一致。
 *  十个字段全部必填（R-P1）：可选字段为 undefined 时过不了 JSON 传输，接收侧按 { ...config, ...model } 合并会沿用原供应商的旧值 */
model?: {
  modelName: string;
  modelBaseUrl: string;
  modelPlatform: 'openai' | 'anthropic';
  llmApiKey: string;
  thinking: ThinkingRequest;
  contextWindow: number;   // 0 = 未知
  outputTokens: number;    // 0 = 未知
  modelMaxTokensParam: 'max_tokens' | 'max_completion_tokens';
  streamIdleTimeoutMs: number;  // 恒发实际供应商的有效值：0 = 不限制，正数 = 自定义或默认 600000
  vision: boolean;
};
```

- 全部派生值由主进程用现有 resolve 系列算好：`resolveModelLimits` / `resolveThinkingConfig` / `resolveVisionCapability` / `resolveMaxTokensParam` / `resolveStreamIdleTimeoutMsOverride`；密钥经 `resolveApiKey(instanceId, providerId)`（成员的密钥覆盖照常优先）。
- `llmApiKey` 走的是和 `AGENT_CONFIG` 同一条父子 IPC，不新增信任边界；不进日志。
- 接收侧（`runtime-entry.ts` 的 task-config 监听，:608-653）今天**不做**形状校验，且监听里的异常会 `process.exit(1)`，连带杀掉同一常驻进程里其它会话的在跑回合。所以读 `model` 块必须不抛错：字段齐全、类型正确才**整块**采用；否则**整块**忽略（视为未带，回落 `AGENT_CONFIG` 的模型）并向 stderr 写一行告警，回合照常进行。不做部分采用。主进程是唯一生产者，发送前保证形状；契约测试锁两端。
- 采用时 `runTaskChatLoop` 把它并入本轮配置：`{ ...config, ...cfg.model }`，位置在两个浅拷贝之前（与 `vision` 同处）；既有的 `vision` 专字段在其后展开——它在场时优先于 `model.vision`（每条消息现解析的视觉位压过按轮下发的快照）。
- 主进程是唯一生产者，发送前的形状保证不是口头约定（实施期）：`AgentRunner` 组出载荷后用接收侧**同一个守卫** `parseTurnModelOverride` 自检，过不了按「不可用」收尾（§6.5）——子进程对坏块只会整块忽略并静默回落，用户看不到原因；组包与守卫两头的字段清单一旦漂移，在这里暴露比静默回落诚实。契约由两层测试锁：进程内的接线锁（`tests/agent/turn-model-override.test.ts` / `turn-model-override-runtime.test.ts`）与真实 fork dist 产物的跨进程契约（`turn-model-override.test.ts` 末尾 `describe.skipIf(!hasDist)` 两个用例——**改了 `runtime-entry.ts` 要先重建 `electron/dist` 再跑**）。
- 不带 `model` 的旧载荷零变化。
- 接收侧解析器 `parseTurnModelOverride`：缺任一字段或类型错即整块拒收（返回 null）；`streamIdleTimeoutMs` 恒在且含合法的 `0`，不能把 `0` 当缺省。

### 6.3 解析点只有一个

在 `AgentRunner.executeTask`（`agent-runner.ts:444`）里解析并附加。理由：`task-config` 只有一个发送点（`agent-runner.ts:582`），`executeTask` 有五个调用方（`router-service.ts:1034 / 1908 / 2108`、`task/resume.ts:517`、`task/dispatcher.ts:135`），覆盖用户消息、人工答复、叫起、派发、断点续跑全部回合入口。在调用方各自解析必漏。

```ts
const turnModel = resolveTurnModel(task.executionSessionId, this.opts.agentAssignmentId);
// source === 'session' 时组装 §6.2 的载荷并条件展开进 task-config；其余情况不附字段
```

解析先于取运行时（此刻没有活跃回合、没有占着的热进程，失败无需收尾）。**两类失败分开处理（R-P5，实施期）**：

- **解析链自身读库抛错**（仅基础设施一类：`getDb()` / SQL 错误——此刻「有没有临时模型」不可判）→ warn 后**不带 `model` 照常派发**，不让一次读库故障卡住全部回合（与工具预算解析的降级同口径）。
- **临时模型在场但组不出载荷**（供应商已删 / 密钥缺失 / 模型解析失败，§6.5），或载荷过不了接收侧的形状守卫 → 不静默回落到配置模型，该回合以错误收尾。数据与配置问题全部在 `buildTurnModelOverride` 里抛，边界划在「知不知道有临时模型」。
- **三层都没有模型**（验收缺陷修复波，R-P14）：`resolveTurnModel` 回 null 且成员行在——未配置成员靠会话临时模型拉起来之后，运行时的底座就是当时的临时模型；临时模型清掉之后再「不带 `model`」派发，子进程会静默用底座上的旧模型。所以这一轮同样以错误收尾（可见性与上一条同两路）。成员行不存在不在其列（解析链对它同样回 null，维持不带 `model` 照常派发的既有行为）。

### 6.4 并发闸门的供应商口径

派发并发上限按供应商计数（`docs/specs/2026-11-28-dispatch-provider-concurrency-design.md`）。链实际使用的供应商可能是成员配置或会话临时模型的，闸门要认实际值：放行时按 `resolveTurnModel(会话, 成员)` 解析供应商；在跑数不能只靠 `d.model_provider_id` 的 SQL 连接。要求：同一供应商的成员配置 / 临时模型链与定义模型链计入同一个上限。

实施期落法：闸门 `dispatch-concurrency-gate.ts` 与 `task/executor.ts` 都在解析链的静态 import 闭包里（import 它即成环），所以会话感知的供应商解析放在 `RouterService.routeDispatch`（调 `admitOrEnqueue` 之前），闸门改成**接收已解析的供应商**并把它记在该链的在途登记上（「记在闸门这边」）；库口径按「成员配置 ?? 定义」归账（`agent-model-ref.ts` 的同一份 SQL 判据），排除集合是**全部供应商**的闸门在跑集合——一条已按 prov-b 登记在跑的链，库行即便归在 prov-a，也不能在 prov-a 的库口径里再数一次。让位判定 `isBlockedForResume` 不做会话感知（R-P4）；名额与视觉位在链的两轮之间可能记错一格（R-P6，§15）。

### 6.5 临时模型不可用时

供应商已删、密钥缺失、模型解析失败：该回合以错误结束，给出人话（例：「本会话临时模型 X 不可用：供应商不存在。请点会话头部的 ✕ 恢复默认，或重新选择。」），不静默回落到配置模型。与 spawn 时「供应商不存在」的现有口径一致。

实施期落法：抛类型化错误 `TurnModelUnavailableError`，住零依赖叶子 `agent/turn-model-unavailable-error.ts`（抛出方 `AgentRunner`、辨认方 `RouterService.routeUserChat`——类住在任一侧都会让两者多一条直接反向值引用；收口只认这一个错误类型，其余错误照旧上抛）。可见性按回合形态分两路：

- **即时对话回合**没有别的上报通道、子进程也不会发 `start` → 主进程自产终态：合成 `start`（建行）+ `end(error)`，走与运行时失败相同的落库路径，界面以既有错误框渲染。用户手输消息的这一路由 `routeUserChat` 收口**不上抛**——气泡已是完整反馈，上抛会让已落库的用户消息被发送方当成「没发出去」（时间线里再多一条「发送失败」、输入框恢复草稿、一回车就重发）。kickoff 轮仍上抛（执行器据此把任务转 `failed`）。
- **派发轮 / 断点续跑轮**不合成流——调用方照旧按「子 agent 未能启动」落定链并投递失败回执 / 回滚断点行，原因即同一句文案。

## 7. 写入路径

### 7.1 成员配置

新 IPC `agent:setMemberModel`：`{ instanceId, model: { providerId, modelName, thinkingJson } | null }`，`null` = 恢复跟随定义。

- 校验：成员存在；供应商存在；`thinkingJson` 形状经 `assertThinkingConfigShape`。模型名不校验是否在列表里（与 `updateAgentDefinition` 一致）。载荷形状先验（IPC 入参不可信）：`model` 非对象 / 缺模型名 / `instanceId` 非字符串 / 缺 `model` 键都报人话错误。
- 写入只落 `workspace_agent_members` 三列——经叶子 `agent/member-model-store.ts` 的 `writeMemberModelOverride`（三列恒同时写 / 同时清，不留半截行；`UPDATE` 命中 0 行按「成员不存在」抛错，不当写成功）。写入方三处共用它：本 IPC、智能体自改（§7.3）、跨节点镜像落位（§11）。
- 成员在线时 `reconfigureMemberRuntime(instanceId)`（池内重配置，在跑回合不变）；离线成员不触发。随后广播 `agent:runtimeChanged`（成员列表刷新）与一次 `session:listChanged`（激活会话重拉成员——验收缺陷 D3，R-P14；渲染层既有的处理器，零改动）；返回值即带现算 `modelOverride` / `effectiveModel` 的成员载荷。
- handler 在写库前没有 `await`（与 `setSkillCategory` 同款纪律）——IPC 按到达顺序同步写，连续两次设置终值是最后一次。

### 7.2 会话临时模型

新 IPC `session:setModelOverride`：`{ sessionId, instanceIds: string[], model: { providerId, modelName } | null }`，单事务；`model` 为 `null` = 清除这些成员的临时模型。返回更新后的会话成员清单。

- 校验：会话存在、`kind === 'chat'`、不是只读会话、`instanceIds` 非空且都是该会话成员、供应商存在；清除时只要求会话与成员匹配。**[2026-12-24 修订]** `kind === 'chat'` 校验已去掉——本地任务执行会话可切，只读委派跟踪会话仍由 `isDelegationTrackingSession` 拒（附录 D）。
- 一次调用覆盖三种操作：单个成员切换、「同步到全部」、恢复默认（`instanceIds` 传全部成员）。选的就是该成员当前的临时模型（无变化）→ 零写入、无系统行。
- 不触发任何重配置：下一轮自然生效。
- 落一条系统行到消息流（§9.7）并推送。**空会话（没有任何消息）不落提示行、不推送（R-P7）**：提示行自己也是 messages 里的一行，空会话落了它就不再是空会话，「空会话换对象」会被已有消息守卫拒掉；时间线里也还没有可标注的对话——表头的模型芯片照常显示状态。「空会话」的判据（`sessionHasMessages`）与换对象守卫共用同一个，判空与写在同一同步事务内，没有并发窗口。
- 「用相同成员新开会话」得到新会话 id，天然不带。空会话换对象（`session:updateTarget`）时清掉被换出成员的临时模型。

### 7.3 智能体自改（`update_profile`）

- `model` 块改写**调用目标成员的配置**（`resolveAgentTarget` 解析出的成员），随后 `reconfigureMemberRuntime(该成员)`；发起者是自己时沿用 `callerReconfigureNow` 的「下一轮生效」语义。
- 其余字段（名称、描述、提示词、图标、禁用工具）仍写定义，行为不变。
- builtin 智能体今天整个 `update_profile` 被拒（`resource-ops.ts:872`，「预设定义只读」）。改后：**只带 `model` 时放行**（模型已是成员级，和成员级调整能力同性质）；带其它字段仍拒绝。
- 插件智能体今天可以 `update_profile`，写的也是定义。改后 `model` 落成员配置；其它字段仍写定义，不新增限制。
- `update_agent_capabilities` 的 `scope: 'definition'` 不在本设计范围，不动。

实施期补充：

- `model` 入参是 `{ providerId, modelName }`，不带思维配置——落成员配置时 `thinkingJson` 恒为 null（跟随模型级）。**没有清除成员配置的入参**：智能体不能经这个工具恢复「跟随定义」（R-P8，已知限制，§15）。
- 重配置按「改配置不停机」：写了定义级字段 → 该定义的全部运行成员池内重配置（发起者除外，发起者自身即时重配置）；只带 `model`、目标是别的成员 → 目标在线才即时重配置，不在线不触发（下次拉起自然读到）。返回值多一个 `model: { appliedTo: 'member', instanceId, providerId, modelName }`——出现即表示本次写入了，向用户复述时以它为准，不要拿 `definition` 上的模型字段当结果。op 成功后经 `resource-ops-bridge` 广播一次 `session:listChanged`（验收缺陷 D3，R-P14——按 op 判，`updateProfile` 成功即发；激活会话的头部芯片与成员面板据此不切会话就刷新）。
- 确认卡（`AgentOpConfirmCard`）的目标按与写入同一条规则定（`profileTouchesDefinition`）：只带 `model` → **成员目标**（卡片不再说在改预设定义、不再提示「确认后自动重启」）；带任一定义级字段（名称 / 描述 / 提示词 / 图标 / 禁用工具——键在但形状不对也按定义算，宁可把影响面说大）→ 定义目标，其中 `model` 一行标「仅本工作空间该成员，不动定义」。此前对 `updateProfile` 恒标「定义（全部工作空间生效）」，把只带 `model` 的影响面说大（计划漏列这个卡片，评审查出后补）。

## 8. 类型与 IPC 载荷

三个 workspace 两侧成对修改并补契约测试（`electron/src/main/agent/types.ts` ↔ `renderer/src/ipc/types.d.ts`；preload 经三层 `../../../` 引用 renderer 类型，两个 workspace 都要 typecheck）。

```ts
// WorkspaceAgentMember（主进程产出，读清单时现算）。定义可能没有模型
// （agent_definitions.model_provider_id 可空），所以生效模型与配置模型都可空
modelOverride: { providerId: string; modelName: string; thinkingJson: ThinkingConfig | null } | null;
effectiveModel: { providerId: string; modelName: string; thinkingJson: ThinkingConfig | null } | null;
/** 覆盖密钥所属的供应商（§5.4）；null = 没有覆盖密钥 */
apiKeyOverrideProviderId: string | null;

// SessionMemberInfo
sessionModel: { providerId: string; modelName: string } | null;   // 本会话临时模型；null = 没有
configuredModel: { providerId: string; modelName: string } | null; // 成员配置模型（成员覆盖 ?? 定义）；null = 未配置
```

旧载荷兼容：`sessionModel` / `configuredModel` 缺省时界面按「跟随配置、模型名未知」处理，不崩。生效模型为空（未配置）的成员，会话头部的芯片显示「未配置」且浮层可用——会话临时模型正好是给它临时指定一个模型的出路。

实施期：上述新字段在两侧类型里声明为**可选且可空**（`modelOverride?: MemberModelRef | null` 等，沿用 `unavailableReason?` 的先例）——消费方要同时处理缺键与 null：界面缺键按「未配置」处理、浮层可用、选了就调用；模型名为**空串一律按「没有」**（空串的临时不算临时、空串的配置不算配置；`model_name` 列 NOT NULL 但可以是空串，解析链只判两列非 NULL、不判空串——界面自己兜住）。`MemberModelRef` 两侧同型，由契约用例逐字比对（`tests/agent/agent-queries-member-model.test.ts`「跨 workspace 契约」）。

验收缺陷修复波（附录 C R-P14）——上面那句「出路」此前落不了地：未配置成员的运行时由**首个带临时模型的回合**按需拉起（拉起链会话感知；开机初始化照旧跳过这类成员，所以首个回合含一次冷启动耗时）；临时模型清掉之后该成员的回合以明确错误收尾（回合起点的失败关闭），不会静默用运行时里残留的旧底座模型。模板兜底回写（`agent:addMember` / `agent:start` 把全局默认模型写进没有模型的定义）让定义获得模型之后，该定义的全部在线实例会被池内重配置——靠临时模型拉起的池随之换底座（附录 C R-P14 ⑤，修复波第 1 轮）。这类池此后也收得到池内重配置：常规重算抛「未配置」时以现有底座的模型为钉住的模型再算一次，能力 / 技能 / MCP / 钩子的变更都到达它（R-P14 ⑥，修复波第 2 轮）。触发前提不限于这类池——成员 / 定义曾有模型、之后被清掉的池同样走钉住，见 R-P14 ⑥。

## 9. 界面

### 9.1 工作空间成员编辑弹窗（`MemberEditDialog`）

模型区从「全局定义属性」变成成员配置：

- **跟随定义**（无覆盖）：显示定义的模型（置灰）+「跟随定义」字样 +「单独设置」按钮。
- **已单独设置**：供应商 / 模型可改，思维模式控件编辑的是成员覆盖的 `thinkingJson`；有「恢复跟随定义」。
- 保存：模型有变 → `ipc.agent.setMemberModel`；不再调 `updateDefinition`。能力 deltas 的保存链不变。实施期细化：`setMemberModel` 先于 `setMemberDeltas`（模型写失败则能力 deltas 不落、弹窗不关、错误显示主进程原话）；草稿与成员配置逐值相等（含思维配置，对象引用不同不算变）即无变化、不调 IPC。
- 删除「模型为全局定义属性，修改对所有工作空间的同名智能体生效。」提示及其回归锁。
- 待重启提示态里过时的「模型变更」分支（2026-12-03 设计 R22）顺手收窄为「仅能力变更」。实施期注：只改模型（含恢复跟随）且成员在线 → 保存后直接关闭；**模型 + 能力同时改且成员在线仍进待重启提示态**——提示文案对模型不准确（模型下一轮已生效），留终审分诊。
- 密钥归属提示按 §5.4（**R-P9**：弹窗没有密钥输入入口；提示只在成员有历史遗留的覆盖密钥时出现，常态下界面不出现任何密钥文案）。
- 实施期取舍（实现者定夺、评审接受）：点「单独设置」的初值 = 当前生效模型（含思维配置），不改直接保存 = 写入与生效等值的成员配置；单独设置态换模型 → 思维配置重置为 null（旧模型的档位不带到新模型上）；恢复跟随的草稿显示定义的模型；换供应商后模型被清空即保存 → 拦截报错、零写入；定义没有模型时「单独设置」从空值起步，不选就保存同样拦截。
- 预览门禁口径（**Ruling 21**）：本弹窗的模型区**不在已确认的预览内**（P1 预览只覆盖会话侧的切换界面），按上面的设计文字落地、没有单独出预览——验收时请逐条对照本节文字，而不是对照预览截图（步骤与预期见计划文末「验收清单」的场景 ③）。

### 9.2 工作空间成员卡片（`agent/MembersPanel` 的 `MemberCard`）

现在显示 `def.modelName`（:240-241）。改显示生效模型；有成员覆盖时带「单独设置」标记（中性徽标，引徽章同源常量）。生效模型为空（定义与成员都没有模型）→ 显示「未配置」，不带标记。模型名为空串同样显示「未配置」（显示名单点：`renderer/src/lib/session-model-label.ts` 的 `modelLabelOf`，与成员编辑弹窗共用）。

实施期取舍（Ruling 23 / 24）：

- 标记**不放在徽标行内**：行内放置会把悬停操作行挤出卡片 51–68px（真 Chromium 实测）→ 改为右缘绝对定位、悬停让位；底行布局与改前逐像素一致。
- 顺带修一个 main 上就有的缺陷（K6）：悬停操作行常驻占位 243px，三列及以上布局下模型名被挤成 0–4px 残笔（`9afe6294` 加「发起会话」之后）——它让「卡片显示生效模型名」形同虚设。按界面 bug 修复处理（不走预览门禁，修完截图证明）：底行允许换行（分界按卡片宽 355px，窄两列布局跟着修）、模型名格保底 80px、占满剩余宽度；静息与悬停两态模型名都可读，一 / 两列布局逐像素不变，按钮数量 / 文案 / 顺序不动。真 Chromium 实测三列 900px 下模型名可见宽 4px → 155px。
- 验收时留意：同一行网格可能混排单行卡与两行卡（默认成员 4 个按钮、不可用成员 3 个）——看含默认 / 不可用成员的三列布局。
- 预览门禁口径（**Ruling 21**）：成员卡片**不在已确认的预览内**，按本节文字落地、没有单独出预览——验收时对照本节文字（三列布局的卡片高度见计划文末「验收清单」的场景 ⑪）。

### 9.3 会话头部模型入口（`MiddlePanel`）

- 位置：对象胶囊右侧（预览场景 ①）。
- 只在 `kind === 'chat'` 且非只读的会话渲染。**[2026-12-24 修订]** 本地任务执行会话同样渲染（`MiddlePanel` 与 `SessionModelChip` 两处 `kind` 闸都已去掉）；只读会话仍不渲染；没有成员时芯片自身返回 null（附录 D）。
- 单人会话：选择即生效。多成员会话：先只切主智能体，再弹「同步到其他成员？」（§9.5）。

实施期细化（组件 `renderer/src/components/im/SessionModelChip.tsx`，自身也守一道闸；渲染位置的闸在 `MiddlePanel`）：

- 芯片显示的是**主智能体**的模型（带 `isLeader` 的成员，没有则取第一个）；会话没有任何成员 → 不渲染芯片。主智能体的身份以会话列表行的成员为准（永远属于当前会话）；模型数据只有当 store 里的成员清单确实属于本会话（`membersSessionId`）时才读它——切会话的窗口里清单还是上一个会话的，而同一实例在两个会话里各有各的临时模型。
- 数据刷新（选择类界面的数据源必须是新鲜的）：切换 / 恢复 / 同步后 `store.setModelOverride` 用 **IPC 返回的清单**更新 `members`；打开浮层时**无条件**后台重拉当前会话成员（先渲染缓存、异步对齐）——空会话上删供应商会清掉临时行却不落提示行、没有消息推送（终审修复波起主进程在清除后广播一次 `session:listChanged`，界面重拉列表与激活会话成员，芯片与成员面板不再停在旧值；浮层打开时的重拉仍保留）；当前会话的系统行到达时尾部防抖 150ms 重拉成员（一批派发链落定就是一串系统行，只重拉一次；别的会话的行与普通消息行不触发）。
- 切会话时浮层与同步窗收起，不对已过期的会话提交；全局新建会话发起器打开时收起模型浮层（避免双浮层叠放抢 Enter / Esc，同对象胶囊的 I-2）。
- 成员配置或它跟随的定义模型在别处被改（验收缺陷 D3，附录 C R-P14）：成员编辑弹窗（`agent:setMemberModel`）、智能体配置弹窗 / 定义编辑（`agent:updateDefinition` 带模型三字段任一）、`update_profile` 工具——主进程写后广播一次 `session:listChanged`，界面重拉会话列表与激活会话的成员，芯片与成员面板**不切会话**就显示新值。此前这三处只刷新（或不刷新）工作空间成员清单，会话成员清单没人重拉，芯片停在旧值直到切会话 / 打开浮层 / 来系统行。模板兜底回写（`agent:addMember` / `agent:start` 把全局默认模型写进没有模型的定义）之后同样广播一次（修复波第 2 轮，评审 Minor 1 / 裁定 47，R-P14 ⑦）——`agent:start` 的被启动成员自己就是从「未配置」变成默认模型的那一个，它就在当前工作空间、可能正是激活会话的成员；定义本来就有模型、或成员自己有配置的分支不广播。
- 失败：主进程的中文原话经 toast 显示（`useModelOverride`，与成员面板同一份），不弹同步窗、芯片保持原态。

### 9.4 两级联动浮层（新组件，经 portal 挂载）

- 左栏供应商，右栏是鼠标划过的供应商的模型；划过即切换，不点击进入、不返回。
- 刚打开时右栏默认展开当前生效模型所在的供应商。
- 右栏每个模型：名称；支持图片输入的带 `Eye` 图标 +「多模态」；当前生效的打勾。底部「恢复默认（跟随配置 X）」，未切换时置灰。
- 数据：`ipc.provider.list()` + `ipc.provider.listModels(providerId)`，只列已启用的对话模型（与 `ProviderModelPicker` 同一过滤）；多模态取 `ProviderModel.effectiveVision`。同一供应商的列表在一次打开内缓存。
- 划过延迟：进入约 100ms 切换、离开约 150ms「关闭」，避免斜着移向右栏时来回闪。这里的「关闭」指**取消划过态、右栏回到默认供应商的模型列表**（同时取消还没到点的切换），不是浮层本身关闭。
- 键盘：↑↓ 选供应商，→ 进入模型列表，Enter 选择，Esc 关闭；点击供应商同样切换右栏。
- 成员面板里的浮层右缘对齐~~被点的控件~~该成员行**第二行容器**、整体向左展开（面板贴近窗口右缘）。**R-P11（笔误更正）**：原文「右缘对齐被点的控件」按仓库惯例视为笔误——按控件右缘对齐会比已确认的预览截图偏左 109–128px；实施期落点改成与预览一致：成员行贴第二行容器右缘，会话头部的浮层**锚挂芯片根**（芯片左缘，芯片底 + 4px）。

实施期细化（`renderer/src/components/im/ModelCascadePopover.tsx`，经 portal 挂载）：

- 边界：`current` 的供应商不在列表里（已被删）→ 回落第一个供应商；没有任何供应商 → 左栏「暂无模型供应商」；供应商列表拉取失败 → 左栏报「供应商列表加载失败」；`listModels` 失败 → 右栏显示主进程原话、不缓存，重新划过会重试。供应商 store 已有缓存时先渲染缓存，打开时仍无条件后台刷新一次。
- 定位：左右都钳在视口内；下方放不下 → 上翻到锚的上方；上下都放不下 → 贴视口底。
- 键盘补充：← 回到供应商栏；进入右栏后 ↑↓ 在模型之间移动（到头不循环）；键盘停在右栏某一行时鼠标划了别的供应商 → 键盘高亮清掉（回车是进入新列表的首个，不选同下标的行）；当前供应商没有可用模型 → 不进入右栏，Enter 也不选；焦点在浮层之外的输入框上时不抢方向键。
- 可达性：打开即把焦点移进浮层；关闭后焦点还给触发件（触发件已不在文档里则不抛错）；Esc `preventDefault` + `stopPropagation`；输入法组字中的 Esc 不关浮层。终审修复波（Ruling 39）改准并修掉两处：① Esc 监听挂在 `window` 冒泡阶段，`stopPropagation` **拦不住同在 `window` 上的其它监听**（同一目标上的监听器各自照常触发；它只保证不往 `document` 等更外层传）——代码注释与用例标题已改准，行为不变；② 焦点归还加条件——关闭时 `document.activeElement` 仍在浮层内、或落在 `body` 上才还给触发件；焦点已经去了别处（如模型浮层开着时按 ⌘N，`SessionLauncher` 刚聚焦的搜索框）就不抢回来，成员面板的行浮层同一机制。芯片主体按钮自带可访问名（`aria-label` 与根上的 `title` 同一句，临时态注明「临时」）。

### 9.5 同步弹窗（方案甲）

队长切换完成后弹出，是「追加」不是「确认」：关掉或 Esc = 仅主智能体。

- 标题「同步到其他成员？」图标 `Users`。
- 正文：「已为主智能体 X 切换为 M。是否同步到其余 N 个成员？」
- 列出受影响成员；其中已有临时模型的成员用强调色并注明模型。
- 说明行：「会覆盖它们各自单独设置的模型。」
- 按钮：`ghost`「仅主智能体」+ `primary`「同步到全部」。
- 只有会话成员数 > 1 时弹。实施期（**Ruling 27**）：**其余成员里只有可用的才算「受影响成员」**——插件已停用的成员（`unavailableReason` 非空；旧载荷缺键 = 可用）不列入、不计入「其余 N 个」、不参与「同步到全部」；排除后一个都不剩（单人会话 / 其余全不可用）就不弹。没有成员标 `isLeader` 时取第一个成员为主智能体。
- 实施期补充：同步在途时两个按钮都禁用、重复点击不重复触发；「同步到全部」失败 → toast 主进程原话、弹窗关闭、不重试；主智能体不在列表首位时仍以它为对象。

### 9.6 会话成员面板（`im/MembersPanel`）

- 宽度 224 → 288px。每个成员第二行是模型控件：有临时模型显示模型名 +「临时」；否则「跟随配置 + 模型名」。点击展开 §9.4 的浮层。
- 底部固定一条：「N 个成员临时切换」+「全部恢复默认」。
- 徽标文案「Leader」→「主智能体」（保留 `Crown` 图标）。

实施期细化：

- 成员没有配置模型 → 第二行显示「未配置」。文案的唯一判定点在 `renderer/src/lib/session-model-label.ts`（`modelLineState` 三态 / `effectiveModelRef` / `resetLabelOf` / `resetTitleOf` / `leaderOf` / `modelLabelOf`）。点击某行 → 浮层右缘对齐该行第二行容器、向左展开（R-P11）；至多一行展开，再点同一行收起。
- 本面板是**管理面**：不可用成员（插件已停用）的模型控件照常可点，不可用的主智能体照常带徽标。
- 「全部恢复默认」以全部成员 id + `null` 调用；没有任何成员时按钮禁用（空数组会被主进程拒）；失败 toast 主进程原话。

### 9.7 消息流提示行

切换和恢复默认时各落一条系统行，走现有 `SystemEventCard`：

- 切换，来源模型相同：「本会话模型：glm-4.7 → gpt-5.2（Momo、Coder）」
- 切换，来源模型不同：「本会话模型：Momo glm-4.7 → gpt-5.2；Coder deepseek-chat → gpt-5.2」
- 恢复默认：「本会话模型已恢复默认（Momo、Coder）」

文案由一个纯函数生成，单测锁定（`electron/src/main/im/session-model-notice.ts`：`formatModelSwitchNotice` / `formatModelRestoreNotice`）。

实施期细化：

- **空会话（没有任何消息）不落提示行、不推送（R-P7）**——理由见 §7.2；删供应商清掉空会话上的临时行时同样不落。
- 括号句式只表示「都切到同一个模型」：成员各自切到不同模型时，即使来源相同也逐成员写；有成员原先没有模型（来源为 null）时，逐成员写法里标「未配置」，不输出 null 字样。没有临时行的成员不出现在恢复文案里；空清单 → 空串（没有变化就不落行）。
- 已切过一次再切：临时行是覆盖不是两行，提示行记的是上一次的临时模型。

### 9.8 文案

本次新增与改动的界面统一用「主智能体」，不出现「队长」。

## 10. 预览定值清单（实现合同，落码逐项核对）

| 项 | 定值 |
|---|---|
| 头部芯片（默认） | `inline-flex h-6 max-w-[220px] shrink-[0.01] items-center gap-1.5 whitespace-nowrap rounded-md border px-2 text-xs` + `border-subtle bg-surface-2 text-secondary hover:bg-surface-3 hover:text-primary`；`Cpu` 12px **三级色**（`text-tertiary`）+ 模型名网格轨道 + `ChevronDown` 12px 三级色。**R-P10（待负责人在预览门禁确认）**：根由 `shrink-0` 改为 `shrink-[0.01]`、不写 `min-w-*`；模型名外套 `grid grid-cols-[minmax(16px,auto)]`（下限原为 40px，Ruling 41 下调），模型名 `min-w-0 truncate`；芯片末尾一个隐形垫片（`w-1 min-w-0 shrink-[10000] -ml-2.5`、`aria-hidden`、空元素）吸收芯片的前 4px 收缩。主体按钮带可访问名（`aria-label`「本会话模型：X，点击切换」）。机制、知悉项与回退见本表后的说明 |
| 头部芯片（临时） | `border-accent-500/40 bg-surface-active font-medium text-accent-600 dark:text-accent-300`；模型名 +「临时」标记 + `X`（无下拉箭头）；根同样是 `max-w-[220px] shrink-[0.01]`、无 `min-w-*`，「临时」标记与 ✕ 均 `shrink-0` 保持可见（临时态下限约 104px） |
| 「临时」标记 | `inline-flex h-4 items-center rounded border border-accent-500/35 bg-canvas px-1 text-[10px] font-medium` |
| 芯片上的 ✕ | `X` 12px；`-ml-0.5 -mr-1 shrink-0 rounded p-0.5 text-tertiary hover:bg-surface-3 hover:text-primary disabled:cursor-not-allowed disabled:opacity-50`（在途时禁用）；可访问名「恢复默认模型」，`title` 写明恢复到哪个配置 |
| 浮层 | 宽 352px；`rounded-lg border border-subtle bg-surface-1 shadow-lg`；头部 `px-3 pt-2 pb-0.5 text-xs text-tertiary`，右侧「下一轮生效」11px |
| 浮层左栏 | 宽 136px；`border-r border-subtle`；行 `flex items-center gap-1 py-1 pl-3 pr-2 text-[13px] leading-5`；划过的行 `bg-surface-active`；`ChevronRight` 12px 三级色（`text-tertiary`） |
| 浮层右栏 | 行 `px-2.5 py-1 text-[13px] leading-5`；悬停 `bg-surface-2`；选中 `bg-surface-active` + `Check` 14px 强调色 |
| 多模态标记 | `Eye` 12px +「多模态」11px，均为三级色（`text-tertiary`）；`title="支持图片输入"` |
| 恢复默认行 | `RotateCcw` 12px；`border-t border-subtle` 之下；未切换时 `text-disabled` |
| 弹出位置 | 头部：`top-full mt-1 left-0`，锚 = **整块芯片**；成员行：`top-full mt-1 right-0`，锚 = **该成员行第二行容器**（R-P11）；实际落点经 `computeCascadePosition` 左右钳在视口内，下方放不下时上翻 |
| 同步弹窗 | `Dialog` 宽 440；正文 13px 次要色；成员胶囊 `h-5 rounded-full bg-surface-3 px-2 text-xs text-secondary`，已有临时的 `bg-surface-active font-medium text-accent-600 dark:text-accent-300`；说明行 12px 三级色 + `Info` 12px；受影响成员只列可用的（Ruling 27） |
| 成员面板 | `w-72`（288px，原 `w-56`）；第二行 `mt-1 pl-5`；控件 `inline-flex items-center gap-1 -ml-1.5 rounded px-1.5 py-0.5 text-xs text-secondary hover:bg-surface-2`，临时态文字用主色；底部 `border-t border-subtle px-3 py-2`，按钮 `h-7 rounded-md px-3 text-[13px] font-medium text-secondary` + `RotateCcw` 12px |
| 主智能体徽标 | `Crown` 10px 强调色 +「主智能体」10px 强调色 |
| 图标 | lucide-react：`Cpu` `Eye` `Check` `ChevronDown` `ChevronRight` `X` `RotateCcw` `Users` `Info` `Crown`；全部 `strokeWidth={1.75}`、`shrink-0` |
| 交互 | 划过 100ms 切换 / 150ms 关闭；键盘 ↑↓ → Enter Esc；同步弹窗关掉 = 仅主智能体 |

自检脚本已验证：图标渲染尺寸等于 svg 属性（无压扁）、芯片与胶囊高度 24px、无文字截断、浮层不伸出画框。

**R-P10：头部芯片可收缩（待负责人在预览门禁确认）**。原定 `shrink-0` 在窄列下有可达性回退：1280 宽窗口 + 左侧栏展开 + 右侧停靠栏 + 长团队名 + 长模型名时，右侧「导出 / 任务进度 / 在途」被推出头部 20–124px（会话列窄到约 700px 以下即开始溢出；改前要到 380px 才溢出）。评审判为 Important 后，五轮实测收敛到现方案：

- **为什么不是固定下限**（候选 `min-w-[96px]` / `min-w-[128px]` 配按比例收缩）：flex 的负空间按「收缩系数 × 基准尺寸」分摊、没有阈值——行哪怕只超约束 0.1px，模型名就从「gpt-5.2」掉成「gpt-…」而标题还有 158–160px；固定下限还会把「未切换 + 短模型名」的芯片从约 97.7px 撑到 128px，与确认过的预览不符。
- **为什么根上不写 `min-w-*`**：不换行文字的最小宽度就是全文宽度，根的自动最小尺寸 = 芯片的自然宽——等价于 `shrink-0`，一次都让不动。
- **现方案**（候选辛 + 垫片）：根 `shrink-[0.01]`、不写 `min-w-*`；模型名外套一条最小 **16px** 的网格轨道（`grid grid-cols-[minmax(16px,auto)]`；原为 40px，Ruling 41 下调），模型名元素的最小宽度变成 16px、最大宽度仍是全文，芯片的下限于是由各状态的固定项自动得出（未切换约 70px、临时态约 104px，改图标或间距不用人工同步）；末尾隐形垫片（宽 4px、`-ml-2.5` 抵消它与前一项的 6px 间距和自身宽度，净占位 0）以 `shrink-[10000]` 吸收芯片的前 4px 收缩——所以标题先让位（标题本来就在截断），标题到 0 之后芯片才开始收缩；真正让位的是模型名（`min-w-0 truncate`），「临时」标记与 ✕ 保持可见。不上 JS（`ResizeObserver` 切换类名需要防抖与滞回，最复杂，未量）。
- **实测口径**（真实构建 CSS）：40px 下限时经五轮实测收敛（≥ 900px 与 `shrink-0` 基线 24 组逐值相同；定值对照表明暗各 144 项不符 0；按放宽口径不符的 90 项全部是下面第一条知悉项；定点复审自建探针复测：不过约束的行上，基线与最终结构的芯片宽逐值相同，落点差 0 / 4px，✕ 与箭头的命中全落在自身）。16px 下限的终审修复波实测（`task-11-12-evidence/task12-xin16-measure.md`，脚本 `task12-layout-xin16.mjs`）：四种芯片状态的自然宽与 `shrink-0` 基线**逐值相同**（未切换·短名 97.73 / 未切换·长名 220 / 临时·短名 130.23 / 临时·长名 220）；自动最小宽度 70 / 70 / 104 / 104（= 固定部分 54 / 88 + 16）；列宽 900 / 720 / 680 / 660 / 620 / 540 × 两种内容 × 侧栏展开 / 收起 × 有 / 无待办共 192 格，按第五轮口径 196 项逐项核对**全过**，内部溢出 0（内容右缘不越过内边距盒、`scrollWidth ≤ clientWidth`）；明暗 400 行逐行相同。第四轮的严格口径（逐值相同）下 41 项不符，全部是 `shrink-[0.01]` 的比例份额带来的外框微缩（最大 0.98px，模型名文字与基线相同），与轨道下限无关。
- **知悉项**：① 长模型名被 220px 上限截住时，右侧内边距随芯片收缩从 8px 逐步减到 4px，顶到 220px 上限时恒为 4px（✕ 的悬停底色离边框只剩 1px）——垫片被压到 0 宽时负外边距仍在，所有列宽；此时模型名比预览多显示 1 个字符。② 模型名窄于 16px 时仍会被轨道下限撑宽——实测只有「o3」（68.61 → 70px，+1.39px）；「未配置」90、「gpt-5」85.05 与 `shrink-0` 基线逐值相同（40px 下限时三者都被撑到 94px，Ruling 41 据此下调）；代价是标题到 0、列宽很窄时模型名可以缩到 1 个字符加省略号（实测最窄处：540px · 侧栏展开 · 有待办，临时态芯片 104px 上是「g…」）。③ 约 540px 以下仍溢出约 32px——来源是 240px `shrink-0` 的团队胶囊（2026-12-14 设计）与定宽工具区，既有问题、另行立项；列宽紧张时右侧工具按钮文字折成两行（「工具上 / 限」「导 / 出」）同样是既有问题，但加了芯片后折行在更宽的列（720px 有待办）就会出现——记 **K7，不在本分支修、另行立项**（Ruling 40）：给触发按钮加 `shrink-0 whitespace-nowrap` 的修法候选**不可用**（终审 B 实测：溢出起点从 560 / 600px 推到 640 / 680px，最窄处「任务 / 在途」被推出 109–143px、点不到，正好抵消本方案想保的东西）；方向是「标签整体换到图标下方」或「窄时只留图标」，硬约束是工具不被推出头部。
- **回退**：退回 `shrink-0`，或改成按状态下限（根 `min-w-[70px]` / `min-w-[104px]`），都是几行；只嫌短名被撑宽的话把轨道下限调回 40px 即可。对照表与截图（候选 A / B / D / 现方案与基线并排）在 `.superpowers/sdd/2026-12-16-member-session-model-override/task-11-12-evidence/chip-shrink/`（gitignored，随 worktree；16px 下限的一轮在其中的 `XIN16/`）。
- **预览**：已补进主检出的静态预览——场景 ⑧「会话列变窄时头部模型芯片怎么让位（待你确认）」，改前 / 最终方案并排各 10 格（五种代表格 × 明暗），截图在主检出 `.omo/previews/shots-session-model-switch/chip-shrink/`（gitignored，不入库）。场景 ⑧ 出图时轨道下限还是 40px——16px 的差异只在短名芯片（「未配置」「gpt-5」不再被撑到 94px），预览文件由控制者更新后请以更新后的为准。

## 11. 跨节点镜像（momo-hub）

协议不变。目标：镜像落位后，目标节点上该工作空间的每个成员用快照里它自己的模型，并且**任何镜像路径都不再改写定义**。

| 现状（`hub/mirror-applier.ts`） | 改后 |
|---|---|
| `balanceMemberModelBinding` 每个定义调一次，在 `addMember` 之前（:661-667） | 成员落位之后按成员调用（需要 `instance_id`） |
| 目标定义已有模型即返回——「只补空」（:165） | 不再看定义：配平链①②命中就把快照绑定写进**该成员的覆盖**。「只补空」原本是为了不让一次镜像改写全局定义；改写成员后这个顾虑不存在，而且镜像本来就会整体置换该工作空间的成员 |
| 链③（落到目标节点的全局默认模型）写定义 | 目标定义无模型时写成成员覆盖（保持「别用目标默认覆盖一个已可用的配置」的原意）；定义已有模型则不写，成员跟随定义 |
| 自愈②（:788-812，供应商已删的绑定修复）写定义 | 改写该成员的覆盖 |
| 链①②命中即写成员覆盖，不看目标定义（见上面「不再看定义」那一行） | **例外（R-P13）**：链①②选中的供应商与模型正是目标定义已绑定的（同 `providerId` 同 `modelName`）→ **不写成员覆盖、成员跟随定义**——写了模型也不会变，只会把定义的思维配置换成 null |

- 快照导出（`hub/snapshot-builder.ts` `memberModelBindingOf`）按成员配置模型，不含会话临时模型。
- 成员级 `thinkingJson` 不跨节点：快照绑定段只有 `{ providerName, platform, modelName }`，目标端落成的覆盖 `thinking_json` 为 NULL（跟随模型级）。接受为已知限制。

实施期细化：

- 闭包事实与计划预期相反：`mirror-applier.ts` 在解析链的依赖闭包里（经 `task-tools` 对 `hub/dispatch-ports` 的动态 `import()` → `hub/index`），`snapshot-builder.ts` 不在——所以镜像侧读 `rowToMember` 投影的 `effectiveModel`、写经 `member-model-store`；快照导出直接 import `resolveMemberModel`。
- 自愈①（重镜像复用既有 custom 定义）同时保留 `thinkingJson`——此前只保留供应商与模型名，把用户在定义上调好的思维配置静默清成 NULL（main 既有缺陷，顺手修，`a538d2ec`；与 `builtin.ts` 启动再同步同口径）。
- 成员覆盖随镜像的**整体置换**消失：重镜像后新成员拿到快照绑定的本机 provider，此前的成员覆盖不保留（既有语义，已写成行为锁）；重镜像前成员覆盖指向的供应商已删 → 置换后不残留。
- **快照绑定与目标定义同供应商同模型 → 不写成员覆盖、成员跟随定义（R-P13，终审修复波）**：任务 9 评审曾把它记为「已接受限制的延伸」（写了成员覆盖，定义上的思维配置从此不作用于该成员），终审判为相对 main 的回退、且与链③「定义已有模型则成员跟随定义」自相矛盾——改为跳过并记「成员跟随定义」日志。判据是链①②**选中的**供应商与 `member.effectiveModel` 同 `providerId` 且同 `modelName`（成员刚落位、还没有成员覆盖，`effectiveModel` 就是定义的模型）；同供应商不同模型照常写。
- 链③的闸把「定义绑到已删供应商」也算「已有模型」（既有，非回归）；`defaultChatModel` 指向已删供应商时保持未配置，不把失效的默认模型写到成员上。
- **真实双节点与 Windows 真机未验证**（只有单测）。

## 12. 删除供应商的引用阻断

`deleteProvider` 现在只查 `agent_definitions`。改后引用方 = 定义 ∪ 有成员覆盖的成员 ∪ 有会话临时模型的会话成员。

- 定义与成员覆盖的引用：**阻断**，报错列出名字（现状口径）。
- 会话临时模型的引用：**自动清除后放行**——它本来就是临时的，不该让一个旧会话卡住删供应商。清除时给每个受影响的会话落一条「已恢复默认」系统行。

实施期细化：三类引用在同一次事务里清点、校验、清除、落行、删除，同成同败（提示行、会话成员顺序与会话列表广播三个模块经动态 import 取，都在任何读写之前；import 之后到事务结束没有 `await`）。报错只列**阻断方**（定义与成员配置各一句，多类并存时换行分隔）——会话临时模型的引用不阻断、不夹带，定义与临时同时引用时也不再让用户「先去恢复默认模型」。只有成员配置引用该供应商时文案带成员名与工作空间名；半截行不算成员配置引用。**空会话上的临时行被清时不落系统行**（R-P7）。**清除之后广播一次 `session:listChanged`**（终审修复波，Ruling 38）：空会话没有系统行可推，而头部芯片与成员面板读的是各自重拉的成员清单——不广播就一直显示「临时」，直到切会话 / 重启；渲染层的既有处理会重拉列表与激活会话成员（与插件启停同一通道），一次删除只广播一次、没清任何临时行时不广播。

## 13. 存量与兼容

- 升级后所有成员跟随定义、所有会话无临时模型，行为与升级前一致。
- 存量成员的既有能力 deltas 不动。
- 旧版 `task-config` 载荷、旧版成员清单载荷在新代码下照常工作（新字段全部可选）。

## 14. 测试与回归锁

先写失败测试再实现（`momo-test-rules`）。至少覆盖：

1. 迁移 097：三列存在且为 NULL；新表存在。
2. `member-model.ts`：三层优先级；`thinkingJson` 的取值规则（§5.2）；`applyMemberModel` 只换模型三字段。
3. §5.3 的 **17 行**读取点（原清单 18 处，设计时把「记忆提取」与「会话命名」并成一行，见 §5.3 表下说明）各一条锁：有成员覆盖 / 无覆盖 / 有会话临时三种输入下的取值。
4. `AgentRunner.executeTask` 接线锁：有会话临时模型时 `task-config` 载荷带 `model` 且字段齐全；没有时不带（旧形态零变化）；五个调用方至少各覆盖一条路径（用户消息、派发、续跑）。
5. `runtime-entry` 接线锁：带 `model` 的回合 `createLLMProvider` 收到的是临时模型；自动压缩阈值用临时模型的窗口；坏形状被拒。
6. 契约测试：`TaskConfig.model` 两端形状；`WorkspaceAgentMember` / `SessionMemberInfo` 新字段。
7. `opUpdateProfile`：只带 `model` 时写成员覆盖、不写定义；builtin 只带 `model` 放行、带其它字段仍拒。确认载荷（`buildConfirmPayload`）与渲染层的 `AgentOpConfirmCard`：只带 `model` → 目标是成员（带工作空间名）、字段变更只有模型一行、提示不带「自动重启」（Ruling 16）。
8. `deleteProvider`：成员覆盖阻断；会话临时自动清除并落系统行（**空会话不落系统行**，R-P7）；清除后广播一次 `session:listChanged`（Ruling 38）。
9. `session:setModelOverride`：事务性、校验分支、清除；换对象时清临时。
10. 压缩摘要跟随实际模型；命名与记忆提取不跟随会话临时。
11. hub 快照 / 镜像：成员覆盖的导出与落位。
12. renderer：`MemberEditDialog`（跟随 / 单独设置 / 恢复；调用 `setMemberModel`；不再调 `updateDefinition`）、`MemberCard` 标记、会话头部芯片三态、两级浮层（默认展开、划过切换、延迟、键盘）、同步弹窗、`im/MembersPanel`（第二行、底部、徽标文案；现有 2 条「Leader」断言改写）、提示行文案函数。
13. 错误路径：临时模型不可用（§6.5）；`setMemberModel` 供应商不存在；`thinkingJson` 坏形状。
14. 密钥覆盖绑定供应商（§5.4）：迁移回填（定义有模型 / 定义无模型两态）；`resolveApiKey` 三分支——绑定匹配用覆盖密钥、不匹配用供应商密钥、存量未回填按不生效；会话临时模型换到别的供应商时不带出原覆盖密钥；成员编辑弹窗的提示两态。
15. `model` 块坏形状（缺字段 / 类型错）：回合不中断、进程不退出、回落 `AGENT_CONFIG` 的模型；整块忽略、不做部分采用。
16. 镜像落位规则（§11 表）：链①②写成员覆盖且不看定义（**例外 R-P13**：链①②选中的供应商与模型就是目标定义已有的 → 不写、成员跟随定义）、链③只在定义无模型时写、自愈②写成员覆盖、定义零写入。

App 级验收走 `momo-acceptance`（隔离实例）——**场景、步骤、预期与要留的证据见计划文末「验收清单」**（`docs/plans/2026-12-16-member-session-model-override.md`；12 个场景，除单人 / 协作切换、成员编辑、重启保留之外，还有存量会话升级后行为不变、builtin 预设成员单独设置模型、空会话上删供应商、1440 宽头部工具区等）。消费面矩阵见 `.omo/feature-matrices/2026-12-15-member-session-model-override.md`（W1–W4 随设计落盘；W5 的自动化证据已于 2026-12-17 回填，App 级验收一栏待真机验收）。**真机验收尚未做**——收尾只跑了全量门禁（结果见附录 C 末段）。*（2026-12-18 更正：隔离真机验收已于 2026-12-17 晚做过，查出 D1 / D2 / D3 三条缺陷并在验收缺陷修复波〔2026-12-18〕修掉——见附录 C 末段与 R-P14；回归验收已于 2026-12-18 做过，pass 10 / 总 10——报告 `.omo/qa-reports/2026-12-18-member-session-model-override-regression/report.md`；回归验收的唯一发现是验收清单 ⑦ 第 8 步的原写法按字面走不到〔成员编辑弹窗的能力保存对在线成员仍是「需重启才能生效」，main 既有，记 K9〕，清单已改准。）*

17. 实施期补的锁（不在原清单）：直读锁（`member-model-lookup-lock.test.ts`）与叶子锁（`member-model.test.ts` 末尾）；`routeUserChat` 对临时模型不可用的收口三态（用户手输不上抛 / kickoff 仍上抛 / 别的错误照旧上抛）；`agent:setMemberModel` 写库前无 `await`；生产者侧用接收侧守卫自检；真实 fork dist 产物的跨进程契约（带合法块与坏块各一条）；`session:setModelOverride` 的载荷形状先验与三处成对；系统行重拉的尾部防抖与成员清单归属（`membersSessionId`）；头部芯片收缩的类名契约（根无 `min-w-*`、网格轨道与垫片的类名全集）。终审修复波补的锁：镜像链①②与目标定义同模型时不写覆盖（三种变异各自有牙）；模板兜底回写后用新定义拉起（`agent:addMember` / `agent:start` 各一条 + 兜底不可用的零写入对照）；删供应商清临时行后广播一次（不广播 / 无条件广播 / 按会话各广播 / 去掉成员排序四种变异）；直读锁的投影写法两列都计次（模型名投影改成逐列 `COALESCE` 即红）；浮层关闭时不抢别处的焦点（去掉判断 / 漏掉 body / 漏掉「仍在浮层里」三种变异）；成员卡片与成员编辑弹窗的空串模型名、`modelLabelOf` 与「常量只留一份」的源码锁；芯片主体按钮的可访问名；「临时」标记定值单一出处。

18. **验收缺陷修复波的锁**（隔离真机验收 D1 / D2 / D3，附录 C R-P14；每条新锁都有变异证明，见 `.superpowers/sdd/2026-12-16-member-session-model-override/acceptance-fix-report.md`）：`tests/agent/unconfigured-member-pullup.test.ts`——`拉起链会话感知：未配置成员按会话临时模型拉起（buildMemberRuntimeOpts）`（7 条：临时模型拉起成功 / 没带 sessionId 抛原句 / 该会话没有临时行抛原句 / 成员自己有配置时不走回落 / 解析链读库抛错抛原句且有 warn / 解析链报出的不是会话临时这一层不采用 / 抛出的是 `ModelNotConfiguredError` 本身）、`透传：会话 id 从拉起点一路带到重算链`（4 条：`ensureMemberRuntime` 基础 / 团队作用域、不传 opts 的既有形状、`task/resume.ts`）、`生产接线：未配置成员的会话发消息（运行时不在位）`（3 条：有临时模型即按需拉起且回合载荷带 `model` / 没有临时模型时失败气泡标题指向真实原因 / 临时模型清掉后再发消息以明确错误收尾、不静默用旧底座）；`tests/agent/turn-model-override.test.ts` › `成员三层都没有模型：回合以明确错误收尾，不静默用运行时里的底座（spec 附录 C R-P14）`（6 条：即时对话回合合成 `start` + `end(error)` / 抛的是 `TurnModelUnavailableError` / `routeUserChat` 不上抛且 kickoff 仍上抛 / 派发轮 / 断点续跑轮 / 成员行不在的 runner 不在此列）；`tests/agent/router-service.test.ts` › `routeUserChat spawn 失败 → 错误气泡（D2）` 补「未配置模型错误（`ModelNotConfiguredError`）→ 气泡标题指向真实原因」；`tests/agent/dispatch-provider-gate.test.ts` 补「补位启动的自动拉起带会话 id」；既有七处 `ensureRunner` 调用形状断言改准（第三实参 = `{ sessionId }`：`router-leader` 2 处、`router-scope` 1 处、`router-dispatch-pullup` 2 处、`receipt-delivery-flow` 2 处、`cycle-idle-edge` 1 处）；`tests/task/resume.test.ts` 与 `task-scope.test.ts` 的夹具给定义补上模型（它们的续跑用例以「成员有可用模型」为前提）。D3：`tests/agent/set-member-model.test.ts` › `agent:setMemberModel 写后广播 session:listChanged`（2 条）与 `写库前没有 await（回归锁）` 补 1 条；`tests/agent/ipc-handlers.test.ts` › `agent:updateDefinition 改了模型 → 写后广播会话列表`（3 条）；`tests/agent/resource-ops-bridge.test.ts` › `updateProfile 成功后广播会话列表`（3 条）；渲染层集成用例 `renderer/src/components/im/SessionModelChip.refresh.test.tsx`（3 条：真实 `subscribeSessionChannels` + 真实芯片与成员面板，广播到达后不切会话显示新模型名、`membersSessionId` 不变、没有广播就不重拉）。修复波第 1 轮（模板兜底回写后的重配置）：`tests/agent/template-fallback-reconfigure.test.ts`（8 条：`reconfigureRunningInstancesByDefinition(def.id)` 恰好一次、不带第二参、调用时定义已回写且新成员行未插 / 定义本来就有模型不发 / 靠临时模型拉起的池在 `agent:addMember`、`agent:start` 兜底回写 + 重配置之后底座换成定义的新模型〔真实 `doReconfigureScope`，`agent:start` 那条同时锁「被启动的成员自己落在重配置清单里」〕/ 重配置 reject、返回失败作用域 → handler 照常成功只留 warn / 成功不留 warn 对照）。

## 15. 已知限制

- 正在跑的一轮不变，下一轮才换；一个任务里可能前后混用两个模型。
- 协作会话切换时在途的子任务那一轮不变，之后的追问和再派发用新模型。
- 同一成员的多个会话共用一个常驻子进程；按轮覆盖所以无冲突，但临时模型的上下文窗口若更小，长会话下一轮可能触发自动压缩。
- 会话临时模型只对「会话」生效：该成员在看板任务、别的会话里仍用配置模型。
- 会话临时模型不跨节点；委派到远端节点的任务用目标节点的配置模型。
- 团队管理界面仍写「队长」，与「主智能体」并存，直到另行统一。
- 成员级思维配置不跨节点：镜像落位时成员覆盖的 `thinking_json` 为空，跟随模型级。
- 一个成员同时只有一把覆盖密钥：为另一个供应商重设会覆盖前一把。
- **名额与视觉位可能记错一格（R-P6）**：链在两轮之间换供应商（链进行中用户切了临时模型）、排队链补位时供应商漂移，以及 `cfg.vision` 压过 `model.vision`——并发名额与视觉位在那一格上可能不准，链落定即恢复（只涉及计数与视觉位，不涉及进程回收——判死权仍在链级心跳与 `sweepDead`）。
- **智能体不能经工具恢复「跟随定义」（R-P8）**：`update_agent_profile` 没有清除成员配置的入参，`model` 只能换、不能清（后续可给 `model: null` 开口）。
- **镜像时成员覆盖随整体置换消失**：重镜像后新成员拿快照绑定的本机 provider，此前的成员覆盖不保留（既有语义）。
- 真实双节点与 Windows 真机**未验证**（跨节点镜像、Windows 上换模型后的下一轮都只有单测）。
- 空会话上删供应商清掉临时行后不落提示行、没有消息推送（空会话不落提示行）：终审修复波起主进程在清除后广播一次 `session:listChanged`，界面重拉列表与激活会话成员，芯片与成员面板不再停在旧值；不在激活会话上的界面在切回时读到新值。打开浮层时的无条件重拉仍保留。
- `resource_list` 的 `modelConfigured` 在「定义没有模型、成员单独配置了」时为 false，智能体可能据此误判自己没有模型（另行立项）。
- **行为变化（修复波，2026-12-18）**：marketplace 重装把定义模型重置为 null 时（`marketplace/installer.ts` 的 `registerInstalledPackage`——同 slug 同来源复用 id 后 `saveAgentDefinition` 覆盖模型列，manifest 解析出的 `modelProviderId` 为 null；main 既有），在线成员的**下一回合以明确错误收尾**（回合起点的失败关闭：成员配置 / 定义 / 会话临时三层皆空）——此前静默沿用运行时里的旧底座模型（它的池若还在，之后第一次池内重配置走 R-P14 ⑥ 的钉住：模型沿用底座、思维配置回落到模型级；底座不被回合使用）。「改写定义模型却不重配置在线实例」的 main 既有路径（预设重复启用、marketplace 重装、插件安装 / 重装）与「重配置了但不广播」的插件重载都不在本波处理，见计划「延后项」K8（四条路径逐条读码核对记在那里）。
- 成员三层都没有模型时后台调用不跑、不报错：`resolveSessionLlm`（后台命名与记忆提取）返回 null 并留一条 warn；`resolveTurnLlm`（压缩摘要）返回 null 并留一条 warn（终审修复波补），压缩由调用方转成显式报错「未配置可用模型服务」。
- 模型 + 能力同时改且成员在线时仍进「待重启」提示（文案对模型不准确——模型下一轮已生效）；成员目标的确认卡不带生效时机说明。两项留终审分诊。
- 会话头部约 540px 以下仍溢出约 32px——来源是 240px `shrink-0` 的团队胶囊（2026-12-14 设计）与定宽工具区，既有问题、另行立项；本设计的芯片还让「右侧工具按钮文字折成两行」在更宽的列就出现（720px 有待办时）——记 **K7，不在本分支修、另行立项**（Ruling 40，R-P10 知悉项 ③）：给触发按钮加 `shrink-0 whitespace-nowrap` 的修法候选**不可用**（实测把「任务 / 在途」推出头部），方向是「标签整体换到图标下方」或「窄时只留图标」，硬约束是工具不被推出头部。
- Tab 不圈在浮层内（两级浮层与同步弹窗都是——`Dialog` 原子件同样不圈 Tab）：按 Tab 可以走到浮层后面的页面上；`SyncModelDialog` 关闭后焦点还会落到 `body`。
- `loadMembers` 没有「过期回包」守卫（后发先至的回包会覆盖新会话的成员清单）——既有的竞态，本分支多了触发源（浮层打开、系统行重拉、删供应商后的会话列表广播）（打开浮层时的无条件重拉、系统行到达的防抖重拉）；另行立项。验收缺陷修复波又多一个触发源（生效模型写入后的一次 `session:listChanged`，R-P14）——刻意没有走「`onRuntimeChanged` 里顺带重拉」那条路，免得运行时每次启停都给这个竞态加一次机会。
- **未配置成员的冷启动出路带来的已知限制（R-P14，一条）**：① 开机初始化照旧跳过这类成员——重启后它的首个带临时模型的回合含一次冷启动耗时（与「零 runner 重启后的第一条消息」同款，不是回归）。原第 ② 条「靠临时模型拉起来的池在池内重配置里恒失败，之后所有池内重配置都到不了它」**已于修复波第 2 轮补掉（2026-12-18，评审 Minor 8 / 控制者裁定 46，附录 C R-P14 ⑥）**：`doReconfigureScope` 的常规重算抛「未配置」且该作用域已有带供应商的配置时，以现有底座的模型为**钉住的模型**再算一次（`buildMemberRuntimeOpts(…, { keepModel })`）——走到这里的有两种池：靠会话临时模型拉起的，和建模时成员 / 定义**曾有**模型、之后三层里都没有模型了的池（后一种的入口：成员配置恢复跟随而定义也没有模型——界面路径；marketplace 重装把定义模型置 null；清空定义的模型不是界面路径。第 3 轮按定点复审 Minor ② 改准、第 5 轮把入口改准，详见附录 C R-P14 ⑥）；技能 / MCP / 钩子 / 成员能力的变更都能到达它们，模型沿用底座的；成员或定义之后配上模型，下一次重配置的第一次重算就成功、底座随之换掉（不再钉住）。钉住的模型密钥解析不了或供应商已不存在时仍走原有的 warn「运行时重配置失败（旧代际继续服务）」并如实返回失败（这时它确实换不了芯，旧代际继续服务）。命中钉住时留一条 info「成员未配置模型，池内重配置沿用现有底座的模型」。原本记在第 ③ 条的「模板兜底回写后运行时底座残留临时模型」**已于修复波第 1 轮补掉（2026-12-18，附录 C R-P14 ⑤）**：`agent:addMember` / `agent:start` 的模板兜底把全局默认模型写进没有模型的定义之后，fire-and-forget 调既有的 `reconfigureRunningInstancesByDefinition(def.id)` 对该定义的**全部在线实例**池内重配置（与定义编辑路径同一个入口、不排除任何实例；失败只 warn，handler 不报错不回滚）——靠临时模型拉起的池随之把底座换成定义的新模型。

## 16. 裁定记录

| # | 裁定 | 来源 |
|---|---|---|
| D1 | 三层优先级：会话临时 > 成员配置 > 定义 | 负责人 |
| D2 | 不做「模板 / 副本」；定义仍全局 | 负责人（缩小范围） |
| D3 | 会话临时模型随会话存盘，重启后仍在 | 设计者建议，负责人同意 |
| D4 | 覆盖层的 `thinkingJson` 留空 = 跟随模型级，不继承定义的 | 设计者 |
| D5 | 会话临时模型按轮下发，不重配置运行时 | 设计者（读码后更正了「与运行时冲突」的初判） |
| D6 | 解析点统一在 `AgentRunner.executeTask` | 设计者 |
| D7 | 压缩摘要跟随会话临时模型；命名、记忆提取不跟随 | 设计者 |
| D8 | 智能体自改的 `model` 落成员配置；builtin 只带 `model` 时放行 | 设计者 |
| D9 | 同步弹窗是追加：关掉 = 仅主智能体 | 设计者建议，负责人同意 |
| D10 | 入口放对象胶囊右侧（带边框芯片） | 负责人（按推荐） |
| D11 | 同步方式用弹窗（方案甲） | 负责人（按推荐） |
| D12 | 保留消息流提示行 | 负责人（按推荐） |
| D13 | 文案用「主智能体」；会话成员面板徽标改名，团队界面暂不动 | 负责人；范围由设计者收窄 |
| D14 | 模型选择两级联动、划过即切换；多模态带眼睛图标 | 负责人 |
| D15 | 刚打开时右栏默认展开当前供应商；键盘与点击退路 | 设计者 |
| D16 | 供应商删除：定义与成员覆盖阻断，会话临时自动清除 | 设计者 |
| D17 | 临时模型不可用时回合报错，不静默回落 | 设计者 |
| D18 | 成员密钥覆盖绑定「成员 + 供应商」：新列记录归属、存量回填到定义的供应商、不匹配时不使用 | 设计者（Builder Check 问题 1；三选一里取「绑定」，否决「照发」〔会把 A 的密钥发给 B〕与「只在等于定义供应商时生效」〔成员换了供应商就没法有自己的密钥〕） |
| D19 | 镜像落位写成员覆盖、定义零写入；配平链①②不看定义是否已有模型（R-P13 例外：选中的就是目标定义已有的供应商与模型 → 不写、成员跟随定义），链③只在定义无模型时写 | 设计者（Builder Check 问题 2） |
| D20 | 运行时读 `model` 块不抛错：坏形状整块忽略并回落，不让一个坏载荷杀掉共用进程里的其它回合 | 设计者（Builder Check 核对出的现状：监听无校验且异常即 `process.exit(1)`） |

## 附录 A：消费面矩阵

路径：`.omo/feature-matrices/2026-12-15-member-session-model-override.md`（gitignored，随 worktree）。锚① 用的三条 grep：主进程 `def\.modelProviderId|def\.modelName|def\.thinkingJson|d\.model_provider_id|d\.model_name`（64 处）、`listAgentDefinitions\(|getAgentDefinition\(`（58 处）、renderer `\.modelName|modelProviderId`（52 处）；锚② 展示面：成员卡片、会话头部、会话成员面板、成员编辑弹窗、资源库详情卡；锚③ 不适用（本设计不翻转既有状态，「临时」是新状态，读取点即 §5.3 与 §9）。

## 附录 B：Builder Check 结果

独立评审者按「拿到文档就要做计划」的角度读了一遍，允许对照源码核对。结果：2 个实质问题、4 处与代码不符的陈述；均已在正文修订，没有需要负责人另行裁决的遗留项。

### B.1 实质问题与裁定

| 问题 | 为什么会改变计划 | 裁定 |
|---|---|---|
| 成员密钥覆盖不绑定供应商。`resolveApiKey` 与传入的供应商无关，成员配置 / 会话临时模型换到供应商 B 时会把 A 的密钥发给 B | 三条路（照发 / 仅等于定义供应商时生效 / 按成员 + 供应商存）的计划与测试面都不同，且涉及密钥外泄 | 按成员 + 供应商绑定（D18，§5.4） |
| 镜像落位保留哪些既有规则：只补空、每定义一次且在加成员之前、链③写定义、自愈②写定义、`thinkingJson` 不跨节点 | 决定 `mirror-applier` 的改动面与「同名成员各用各的」在目标节点是否成立 | 见 §11 表（D19）；`thinkingJson` 不跨节点接受为已知限制 |

### B.2 核对有误并已更正的陈述

| 原文 | 实际 | 更正 |
|---|---|---|
| §7.3「builtin / 插件智能体今天整个 `update_profile` 被拒」 | 只拒 builtin（`resource-ops.ts:872`）；插件智能体今天可以改，写的也是定义 | 拆成两条；插件智能体的其它字段仍写定义、不新增限制 |
| §6.2「接收侧对 `vision` 同款的形状校验」 | 监听（`runtime-entry.ts:608-653`）不做形状校验，异常即 `process.exit(1)` | 改为「不抛错、整块忽略」（D20） |
| §9.4 `ipc.provider.listProviders()` | 不存在，实际是 `ipc.provider.list()` | 已改 |
| §8 `effectiveModel` / `configuredModel` 标为非空 | `agent_definitions.model_provider_id` 可空 | 两个类型改可空，并写明未配置时界面的表现 |

其余引用的位置（§5.3 各处的文件与行号、§6.1 的接线点、`executeTask` 的五个调用方、迁移号 097、`im/MembersPanel` 的宽度与「Leader」断言）核对无误。

## 附录 C：实施期修订

| # | 修订 | 来源 |
|---|---|---|
| R-P1 | §6.2：`TurnModelOverride` 十个字段全部必填，`streamIdleTimeoutMs` 恒发实际供应商的有效值（缺省 600000、`0` 照发）。原文把三个字段写成可选——可选字段过不了 JSON 传输，接收侧合并会沿用原供应商的旧值 | 任务 1+2 评审 Important #1 |
| R-P2 | §4：迁移 097 回填语句的列名带表限定（`WHERE d.id = m.agent_definition_id`） | 任务 1+2 评审 Minor #3 |
| R-P3 | `resolveMaxTokensParam` 实际住 `electron/src/main/llm/model-catalog.ts`（不在 `spawn-helpers` / `provider-crud`）；`member-model.ts` 的叶子依赖随之含 `llm/model-catalog`、`agent-queries`（`rowToDef`、`parseThinkingJsonColumn`），不含 `llm/provider-presets` | 任务 2 实现期 |
| R-P4 | §5.3 #7：`isBlockedForResume` **不做会话感知**——只服务已退役的配额续跑遗留行（调度入口 2026-11-30 已退役），调用方 `task/executor` 在解析链闭包内、没有会话上下文可传；判定是公平性优化，读库失败按不让位。派发准入的供应商解析另由 `RouterService.routeDispatch` 经 `resolveTurnModel` 认会话临时模型；原列的 `resolveDispatchProviderId` 删除（零调用点） | 任务 6 评审，Ruling 11 |
| R-P5 | §6.3：`resolveTurnModel` 读库抛错（仅基础设施一类：`getDb()` / SQL 错误）→ 不带 `model` 照常派发并 warn；数据与配置问题全在 `buildTurnModelOverride` 里抛、走报错收尾。边界划在「知不知道有临时模型」 | 任务 6 评审，Ruling 12 |
| R-P6 | §15：链在两轮之间换供应商 / 排队链补位时供应商漂移 / `cfg.vision` 压过 `model.vision`——名额与视觉位可能记错一格，落定即恢复 | 任务 6 评审，Ruling 13 |
| R-P7 | §5.3 #12 / §7.2 / §9.7 / §12：① `describe_agent` 经 `resource-op` 线协议的**可选** `sessionId` 拿到会话（子进程侧只在 `describeAgent` 时带；向后兼容——缺键时原对象透传，子进程自报的 id 只是查找键，`resolveTurnModel(会话, 成员)` 双键命中才读得到）；② **空会话（没有任何消息）不落提示行、不推送**——落行会让空会话变「已有消息」、`session:updateTarget` 被守卫拒掉；并发窗口不存在，判空与写在同一同步事务内 | 任务 7+8 评审，Ruling 17 |
| R-P8 | §7.3 / §15：`update_agent_profile` 没有清除成员配置的入参，智能体不能经工具恢复「跟随定义」（后续可给 `model: null` 开口） | 任务 7+8 评审，Ruling 19 |
| R-P9 | §5.4：**成员密钥设置的界面入口不存在**（2026-09-06 的 `557175b7` 已移除弹窗密钥区与卡片的「更新密钥」，`updateMemberApiKey` 在渲染层零调用点），本设计不恢复入口；绑定规则只在数据与解析层生效，原定界面两条（「为 {供应商} 单独设置」「允许为 {B} 重设」）不适用；密钥相关提示只在历史遗留的覆盖密钥存在时出现 | 任务 10，Ruling 22 |
| R-P10 | §10「头部芯片」：芯片根由 `shrink-0` 改为 **`shrink-[0.01]`**（不写 `min-w-*`），模型名外套 `grid grid-cols-[minmax(16px,auto)]`，芯片末尾一个隐形垫片（`w-1`、负外边距抵消、`shrink-[10000]`、`aria-hidden`）吸收前 4px 收缩——标题先让位、标题到 0 后芯片才收缩；各状态下限由固定项自动得出（未切换约 70px / 临时态约 104px）。图标颜色「次要色」改准为「三级色」（以代码为准）。**待负责人在预览门禁确认**（已补进预览场景 ⑧；16px 下限随 Ruling 41 一并上会——场景 ⑧ 出图时还是 40px，预览文件由控制者更新）。知悉项：长模型名被 220px 上限截住时模型名比预览多显示 1 个字符，右侧内边距随芯片收缩从 8px 逐步减到 4px、顶到 220px 上限时恒为 4px（✕ 的悬停底色离边框只剩 1px）；窄于 16px 的模型名会被下限撑宽（实测只有「o3」，68.61 → 70px）。**轨道下限 40px → 16px**：终审修复波按 Ruling 41 落实（Ruling 32 的方向）——40px 会把模型名窄于 40px 的芯片在所有列宽下撑到 94px（「未配置」90、「gpt-5」85.05、「o3」68.61）；16px 下三种短名里只有「o3」还差 1.39px，四种代表状态的自然宽与 `shrink-0` 基线逐值相同，实测（`task12-xin16-measure.md`）下限 70 / 104、196 项逐项核对全过、内部溢出 0。经五轮修复收敛（Ruling 25 → 28 → 29 → 30 → 31，逐轮取代前一轮的数值；否决过的候选与实测数字见 §10 表后的说明） | 任务 11+12 评审 Important ①（窄列头部溢出），Ruling 25–32、41 |
| R-P11 | §9.4「成员面板里的浮层右缘对齐被点的控件」为**笔误**：成员行浮层贴**第二行容器**右缘；头部浮层贴**芯片根**（芯片左缘，芯片底 + 4px）。落点与已确认的预览截图一致（按控件右缘对齐会偏左 109–128px） | 任务 11+12 评审 Important ②，Ruling 26 |
| R-P12 | 其它经评审接受、不另开编号的实施口径。**载荷**：新字段「可选且可空」（Ruling 8）。**口径**：成员配置在场 = 供应商与模型名两列皆非空（半截行跟随定义）；`agent-model-ref.ts` 的投影由逐列 `COALESCE` 改为同口径的 `CASE WHEN`，判据收成一份常量供闸门共用；库口径的在跑集合改为全部供应商的闸门在跑集合。**落点**：会话感知的供应商解析放 `routeDispatch`、闸门接收已解析的供应商（Ruling 6 的延续）。**不可用收口**：`TurnModelUnavailableError` 挪到零依赖叶子 `agent/turn-model-unavailable-error.ts`（Ruling 14），`routeUserChat` 对用户手输不上抛、kickoff 仍上抛。**确认卡**：目标按「是否带定义级字段」判，成员目标不再提示自动重启（Ruling 16）。**同步弹窗**排除不可用成员（Ruling 27）。**成员卡片**：标记右缘绝对定位（Ruling 23）；顺带修「悬停操作行挤没模型名」（K6，Ruling 24）。**镜像自愈①** 保留 `thinkingJson`（K5，Ruling 20）。直读锁的 `resource-ops.ts` 条目保留为「定义层合法消费面」（Ruling 18）。终审后定稿（原「编号暂拟」一句作废）。 | 执行台账 |
| R-P13 | §5.3 表下说明 / §11 表与实施期细化 / §14 第 16 条：镜像配平链①②选中的供应商与模型**正是目标定义已绑定的**（同 `providerId` 同 `modelName`）→ **不写成员覆盖、成员跟随定义**。原文「链①②命中不看定义有没有模型」对这种情形是过度覆盖——写了模型也不会变，却把定义的思维配置换成 null（成员覆盖不继承定义的），相对 main 是回退，且与链③「定义已有模型则成员跟随定义」自相矛盾。同供应商不同模型照常写；「成员跟随定义」日志与链③同形态 | 整分支终审 A Important #1，Ruling 36 |
| R-P14 | **未配置成员的冷启动出路 + 回合起点的失败关闭 + 失败气泡按错误类型分流 + 生效模型写入后的刷新**（隔离真机验收缺陷 D1 / D2 / D3，2026-12-18 修复波）。① **拉起链会话感知**（§5.3 #1 / §8 末段）：§8 承诺「会话临时模型正好是给未配置成员临时指定一个模型的出路」，但拉起链只认「成员配置 ?? 定义」——未配置成员永远起不了池（开机初始化跳过它），临时模型救不了冷启动。改：`buildMemberRuntimeOpts(instanceId, teamId, opts?: { sessionId? })`——成员配置与定义都没有模型时，带了会话 id 且本会话对它有临时模型（解析链报 `source === 'session'`）→ 按临时模型装配（密钥按临时模型的供应商解析）；会话 id 由 `RouterService.pullUpRunner`（routeUserChat / 叫起 / routeDispatch / 补位启动四个自动拉起点）与 `task/resume.ts`（任务的执行会话）显式透传到 `ensureMemberRuntime`；其余情形逐字保持原句「未配置 modelProviderId」（没带会话 / 该会话没有临时行 / 解析链读库抛错——warn 后按「没有」处理 / 解析链报出的不是会话临时这一层）。重配置（`doReconfigureScope`）与开机初始化不带会话，常规重算照旧抛错（第 2 轮起池内重配置对这类池有第二个兜底，见 ⑥）——**临时模型的写入与清除仍然不触发任何重配置**，这里的拉起是用户发消息引起的按需冷启动。② **回合起点的失败关闭**（§6.3 / §6.5）：未配置成员的运行时底座就是拉起时的临时模型；临时模型清掉之后若照旧不带 `model` 派发，子进程会静默用底座上的旧模型。改：`resolveTurnModel` 回 null 且成员行在（成员配置 / 定义 / 会话临时三层皆空）→ 复用「临时模型不可用」的两路可见性（即时对话回合合成 `start` + `end(error)`、`routeUserChat` 收口不上抛；派发轮 / 断点续跑轮照旧上抛 `TurnModelUnavailableError`），文案逐字「该智能体没有配置模型，本轮未启动。请点会话头部的模型芯片为本次会话选择模型，或到智能体页编辑成员设置模型后重发。」。**成员行不存在不在失败关闭之列**——解析链对「成员行不存在」与「三层皆空」都回 null，前者维持「不带 model 照常派发」的既有行为（整仓几十条不经成员表构造 runner 的用例锁的就是这一支；新增 `hasMemberRow` 探针区分，只看成员行、不读模型列）。③ **失败气泡标题分流**（D2）：两处「未配置 modelProviderId」抛点改抛零依赖叶子 `ModelNotConfiguredError`（message 逐字不变），`writeSpawnFailureBubble` 对它换标题「智能体未能启动：该智能体没有配置模型。请点会话头部的模型芯片为本次会话选择模型，或到智能体页编辑成员设置模型后重发」——此前一律说「模型服务不可用（供应商已删除或密钥丢失）」，把用户引向设置 → 模型服务；`AgentUnavailableError` 与其余分支逐字不变。④ **生效模型写入后的刷新**（§9.3 / D3）：成员配置或它跟随的定义模型在别处被改之后，激活会话的头部芯片停在旧值。机制取主进程侧——三个写入点写后广播既有的 `session:listChanged`（`agent:setMemberModel` 写库之后、与之同一个同步段；`agent:updateDefinition` 入参带模型三字段任一；`update_profile` 经 `resource-ops-bridge` 在 `updateProfile` 成功后——按 op 判、不细分是否带 `model`，定义级字段也会改会话成员清单上的显示名），渲染层零改动。不选渲染层侧（在 `onRuntimeChanged` 里顺带重拉）的理由：那条通道在运行时每次启停 / 开机都会发，会平白给 `loadMembers` 的过期回包竞态（§15）加触发源，且 `agent:updateDefinition` 根本不发 `runtimeChanged`。其余写入点的逐点裁定见消费面矩阵「验收缺陷修复波」一节。⑤ **模板兜底回写后的重配置**（修复波第 1 轮，控制者裁定 2，`1bb934db`）：`agent:addMember` / `agent:start` 的模板兜底（定义没有模型时把全局默认模型回写进定义，既有语义）此前不重配置该定义的其它在线成员——没配模型的定义不可能有在线运行时，所以无伤大雅；本波让未配置成员可以靠会话临时模型被拉起之后，这成了真实的口子（与 ② 要堵的是同一类问题：清掉临时模型后静默用旧底座）：这样的池底座是临时模型，兜底回写让定义有了模型而池没换底座，该会话的临时模型一清，回合解析到的是定义上刚补的模型（`source === 'definition'`，不按轮下发），子进程实际用的仍是底座上的临时模型。改：回写之后 fire-and-forget 调既有的 `reconfigureRunningInstancesByDefinition(def.id)`（定义编辑路径的同一个入口，**不排除任何实例**），失败只 `logger.warn`（与 `agent:setMemberModel` 同款），只在确实发生了兜底回写的分支里做。次序——`agent:addMember` 发起在插成员行之前：候选清单在调用那一刻同步取定，新成员的行还不存在、不在候选里，既不跟自己随后的拉起抢同一个作用域键，也不会被重复重配置一遍；`agent:start` 的被启动成员若已有池（靠临时模型拉起的那种），`startAgentRuntime` 对它是 no-op、不会换底座——它是在线成员、落在候选清单里，底座由这次重配置换掉；没有池的成员不在候选里，照旧由后面的拉起用带上回写值的有效定义。新增的 import 来自 `ipc.handlers.ts` 此前已 import 的 `./crud`，静态值导入图的环边集合不变。⑥ **池内重配置以钉住的底座模型到达常规重算会抛「未配置」的池**（修复波第 2 轮，评审 Minor 8 / 控制者裁定 46；触发前提与思维配置的差别于第 3 轮按定点复审 Minor ② 改准）：设计 §15 原第 ② 条说得偏轻——靠临时模型拉起的池在 `doReconfigureScope`（不带会话）里恒失败，之后**所有**池内重配置都到不了它（技能、MCP、钩子、成员能力，不只是模型），要等池回收后下一次按需拉起才读到新配置。改：常规重算抛 `ModelNotConfiguredError`、且该作用域已有带供应商的配置时，以现有底座的模型为「钉住的模型」再算一次——`buildMemberRuntimeOpts(instanceId, teamId, { keepModel: { providerId, modelName } })`，其余配置按当前状态重算；两次都不成才走现有的 warn 并返回 false。`keepModel` 与 `sessionId` 一样只在成员配置与定义都没有模型时才用；两者同时给时会话临时优先（会话临时是用户此刻为这个会话挑的模型，钉住只是兜底）、该会话没有临时行才落到 `keepModel`；带 `keepModel` 时走同一条校验链。钉住用的供应商取 opts 上新增的主进程侧元数据 `AgentRuntimeOpts.modelProviderId`（`buildSpawnOpts` 从已解析出的 provider 取；子进程不消费——同 `instanceId` 的先例）：opts 此前只带端点与模型名，而同一端点可以有多家供应商，按端点反查会认错。底座模型仍然只是兜底——轮级显带模型或失败关闭的保证在回合起点，不变。新增的 import（`runtime-registry` → 零依赖叶子 `model-not-configured-error`）不新增环边。**触发前提有两种池**（第 3 轮改准）：常规重算只认「成员配置 ?? 定义」，走到钉住的除了靠会话临时模型拉起的池（成员配置与定义一直没有模型），还有建模时成员 / 定义**曾有**模型、之后三层里都没有模型了的池。后一种的入口按界面上走不走得到排：① 成员配置恢复跟随、而定义也没有模型——成员编辑弹窗的「恢复跟随定义」，界面路径，`tests/agent/pinned-model-reconfigure.test.ts` 的 ⑥d 锁的就是它；② marketplace 重装把定义模型置 null——同 id 的 `saveAgentDefinition` upsert，⑥a 用的同款写法；③ 清空定义的模型**不是界面路径**（智能体配置弹窗要求供应商与模型名非空、`updateAgentDefinition` 的入参类型不收 null），读码结论、不单列（第 5 轮改准——此前这里只列了定义侧的两种清法，成员侧才是界面上走得通的）。后一种同样安全：回合起点照旧失败关闭（三层皆空，底座不用）、密钥面与旧代际相同（钉住的就是底座的供应商）；**唯一差别**是钉住后底座的思维配置回落到模型级——`keepModel` 只带供应商与模型名，有效定义的 `thinkingJson` 为 null，而底座原本带着定义 / 成员配置的思维配置——只在解析链抛错、不带 `model` 派发（R-P5）时可观测（其余路径每轮的 `task-config.model` 显带思维配置；三层皆空时回合以明确错误收尾）。靠会话临时模型拉起的池没有这层差别（会话临时行的 `thinking_json` 恒为 NULL，底座本来就在模型级）。⑦ **兜底回写之后的广播**（同轮，评审 Minor 1 / 控制者裁定 47）：⑤ 的两处兜底分支在回写之后各广播一次 `session:listChanged`（与 D3 同一条通道）——`agent:start` 的被启动成员自己就是从「未配置」变成默认模型的那一个，它就在当前工作空间、可能正是激活会话的成员；定义本来就有模型、或成员自己有配置的分支不广播 | 隔离真机验收 D1 / D2 / D3，2026-12-18 修复波 |

**收尾全量门禁（2026-12-17，最终代码 `4b8892ea`）**：`npx pnpm@9.0.0 build` 退 0（fork 级用例依赖的 `electron/dist` 为新鲜产物）→ `typecheck` / `lint` 退 0 → 两个 workspace **依次**各跑一遍（不并行）：electron `Test Files 1 failed | 789 passed | 3 skipped (793)`、`Tests 1 failed | 9261 passed | 19 skipped (9281)`——唯一失败是 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`，**不是 main 的缺陷**：实现把 stderr 摘要截到 200 字符（`win-process-view.ts` 的 `STDERR_SUMMARY_MAX_CHARS`），本 worktree 的 Electron 二进制路径有 190 字符，`bad option` 被截成 `bad opti`、断言落空；主检出的路径 142 字符，断言落在截断点之前（按字符串算术推算，未在主检出实测）。同一 worktree 的基线（`main@b55df70f`）同样失败、单文件单跑 3 次确定性复现；本分支未触碰 `sandbox/`，不修——要修的是这条断言对截断点附近片段的依赖，另行立项。3 文件 / 19 用例为平台条件跳过；renderer `Test Files 315 passed (315)`、`Tests 5231 passed (5231)`。较基线（electron 780 文件 / 9017 用例、renderer 310 文件 / 5023 用例）净增 electron 13 文件 / 264 用例、renderer 5 文件 / 208 用例。**真机验收、真实双节点与 Windows 未验。**

**终审修复波之后的收尾全量门禁（2026-12-17，在 `fa29bc18` 上取数——最终代码为 `1ee02c4c`，其后只有文档提交）**：build / typecheck / lint 退 0；electron `Test Files 1 failed | 789 passed | 3 skipped (793)`、`Tests 1 failed | 9268 passed | 19 skipped (9288)`（唯一失败仍是上面那条断言）；renderer `Test Files 315 passed (315)`、`Tests 5240 passed (5240)`。较基线净增 electron 13 文件 / 271 用例、renderer 5 文件 / 217 用例。

**终审修复波（2026-12-17；三份整分支终审 A 主进程 / B 渲染层 / C 文档的发现合成一次处理，清单与报告在 `.superpowers/sdd/2026-12-16-member-session-model-override/final-fix-wave-findings.md` / `final-fix-wave-report.md`）**：主进程——镜像链①②与目标定义同模型时不写覆盖（R-P13）、模板兜底回写后用新定义拉起（K2 最小修法，Ruling 37）、删供应商清临时行后广播 `session:listChanged`（Ruling 38）、压缩摘要解析不到模型时补 warn、直读锁把模型名投影也登记进投影写法；渲染层——浮层关闭时不抢别处的焦点（Ruling 39）、模型名轨道下限 16px（Ruling 41）、成员卡片与成员编辑弹窗的空串模型名走单点、芯片主体按钮可访问名、「临时」标记定值单一出处、若干注释与用例改准；文档——K7 改为另行立项（Ruling 40）、验收清单落计划文末、数字与行号改准。**修复波之后的全量门禁数字与最终提交：待控制者回填。**

**验收缺陷修复波（2026-12-18；隔离真机验收报告 `.omo/qa-reports/2026-12-17-member-session-model-override/report.md`〔验收 12-17 晚开始、12-18 早上续做完〕的 D1 / D2 / D3，附录 C R-P14；任务书与报告在 `.superpowers/sdd/2026-12-16-member-session-model-override/acceptance-fix-brief.md` / `acceptance-fix-report.md`）**：主进程——拉起链会话感知（`buildMemberRuntimeOpts` 收 `opts.sessionId`，`RouterService.pullUpRunner` 的四个自动拉起点与 `task/resume.ts` 透传会话 id）、回合起点失败关闭（成员在、三层皆空 → 复用「临时模型不可用」的两路可见性；成员行不在维持原行为）、两处「未配置 modelProviderId」抛点改抛零依赖叶子 `ModelNotConfiguredError` + 失败气泡按类型换标题（`53ec5c18`）；D3——三个生效模型写入点（`agent:setMemberModel` / `agent:updateDefinition` 带模型字段 / `update_profile`）写后广播 `session:listChanged`，渲染层零改动（`9822ddba`）。与任务书的两处出入（都是读码 / 跑既有套件之后定的，报告里记了理由）：失败关闭对「成员行不存在」留了口子——解析链对它同样回 null，而整仓几十条既有用例锁的是「成员行不在 → 照常派发」，新增 `hasMemberRow` 探针把两种 null 分开；`update_profile` 的广播按 op 判、不细分是否带 `model`。`src/main` 静态值导入图的环边集合与 HEAD 相同（不新增直接环边；新增四条边全部指向零依赖叶子或本就在闭包里的 `logger`）。**第 1 轮（2026-12-18，控制者裁定 1 / 2）**：裁定 1——失败关闭保持「成员行在、三层皆空」的口径，无改动；裁定 2——模板兜底回写之后重配置该定义的全部在线实例，补掉上面那条窄窗口的底座残留（R-P14 ⑤，`1bb934db`；环边集合仍不变）。**第 2 轮（2026-12-18，任务评审的 Minor 1–5、8；裁定 46 / 47）**：池内重配置以钉住的底座模型到达靠临时模型拉起的池（Minor 8 / 裁定 46，R-P14 ⑥——原 §15 第 ② 条不再是已知限制）；兜底回写之后广播一次会话列表（Minor 1 / 裁定 47，R-P14 ⑦）；`updateDefinition` 广播条件的 `modelName` 子句补鉴别力（Minor 3）；「被启动成员落在候选清单里」的前提改由注册表写 `last_running = 1` 来锁（Minor 4）；代码与测试注释里的修复波日期改准（Minor 5）；K8 记入计划的延后项、§15 补一条行为变化（Minor 2）。提交见 `git log`。**修复波之后的全量门禁数字：待控制者回填。**

**验收缺陷修复波之后的收尾（2026-12-18）**：全量门禁在 `59ea3fda` 上取数（最终产品代码 `c2027fae`，其后只有测试与文档提交；先构建、两个 workspace 依次各跑一遍）——build / typecheck / lint 退 0；electron `Test Files 1 failed | 792 passed | 3 skipped (796)`、`Tests 1 failed | 9324 passed | 19 skipped (9344)`（唯一失败仍是上面那条对检出路径长度脆弱的断言）；renderer `Test Files 316 passed (316)`、`Tests 5243 passed (5243)`。较修复波前净增 electron 3 文件 / 56 用例、renderer 1 文件 / 3 用例。**回归验收**（复用首轮隔离 profile，报告 `.omo/qa-reports/2026-12-18-member-session-model-override-regression/report.md`）pass 10 / 总 10：重启后未配置成员带临时模型发消息有回复（请求 `m-b`，`main.log` 有「按会话临时模型拉起运行时」）；清掉临时模型后再发 → 出错气泡逐字命中、无新增请求；重启后不指定临时模型 → 新标题的拉起失败气泡；与模型无关的配置变更到达靠临时模型拉起的池（`main.log` 有「池内重配置沿用现有底座的模型」、失败 0 次，下一轮被取消的工具由成功变被拒）；模板兜底换底座并清掉临时后用定义默认模型 `m-a` 而不是旧的 `m-b`，点「启动」后芯片不切会话从「未配置」变 `m-a`；成员编辑 / 定义编辑 / 智能体自改后芯片与成员面板不切会话就刷新（下一轮请求的模型随之变化；自改的当前回合仍是旧模型）；主流程冒烟逐轮对上（`m-a → m-c → m-a`；协作会话只切主智能体时子智能体仍是 `m-a`；工作空间 B 的同名智能体不受 A 的成员配置影响）。回归验收的唯一发现是 P3「spec 不合理」：验收清单 ⑦ 第 8 步原写「经成员编辑弹窗追加勾选技能」按字面走不到——成员编辑弹窗的能力保存对在线成员仍是「需重启才能生效」、不触发池内重配置（main 既有，记 K9，清单已改准）。

## 附录 D：2026-12-24 后续修订（任务执行会话界面开放）

负责人 2026-12-24 反馈团队任务执行会话里缺少模型入口等三项界面问题（隔离实例 T-077 复现，设计见 `docs/specs/2026-12-24-task-execution-session-ui-design.md`）。其中与本文相关的一项：**本地任务执行会话（`kind === 'task_execution'`、非只读）开放会话临时模型**——

- §2 非目标第 2 条相应收窄为「只读会话」：本地任务执行会话的换模型入口不再是非目标；
- §7.2 的 `kind === 'chat'` 校验去掉（`session-ops.ts` 的 `setSessionModelOverride`），只读（委派跟踪）会话仍由 `isDelegationTrackingSession` 拒；
- §9.3 与 `SessionModelChip` 的 `kind` 闸去掉：`MiddlePanel` 渲染闸改为 `!activeSession.readOnly`，芯片只读 / 无成员仍返回 null；
- 写库、系统行、推送、按轮下发、不触发重配置、同步到全部等其余设计一条不改；`MembersPanel` 的模型控件经同一 IPC 对本地任务执行会话随之可用。
