# 成员级模型配置与会话临时模型设计

- 状态：待负责人批准（Builder Check 已做，结果见附录 B）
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
- 任务执行会话（`kind === 'task_execution'`）、只读会话里的换模型入口。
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

新模块 `electron/src/main/agent/member-model.ts`，叶子模块（只依赖 `storage/db`、`provider-crud`、`spawn-helpers` 的 resolve 系列与 `agent-queries`），禁止 import 注册表 / 路由 / start-chain。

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
| 1 | `agent/member-runtime-opts.ts` `buildMemberRuntimeOpts` | 读定义的模型 | `applyMemberModel` 后再走原校验链 | 成 |
| 2 | `agent/init-runtime.ts:56-67`（开机恢复） | 同上 | 同上 | 成 |
| 3 | `agent/ipc.handlers.ts` `agent:start`（:458-484） | 同上 | 同上 | 成 |
| 4 | `agent/preset-team-bootstrap.ts` `fromWorkspaceDefault`（:103-111） | 读默认成员的定义模型 | `resolveMemberModel` | 成 |
| 5 | `agent/agent-model-ref.ts` `resolveAgentModelRef` | SQL 直连 `d.model_provider_id` | `COALESCE(m.model_provider_id, d.model_provider_id)` | 成 |
| 6 | `agent/dispatch-concurrency-gate.ts:140`（在跑数 SQL） | 按 `d.model_provider_id` 计数 | 认实际供应商，见 §6.4 | 成 + 会 |
| 7 | `agent/spawn-helpers.ts` `resolveDispatchProviderId`（:398）、`isBlockedForResume` | 经 #5 | 改传 `sessionId`，经 `resolveTurnModel` | 成 + 会 |
| 8 | `agent/router-service.ts:1561` `resolveTargetVision`、`:1511` 成员模型 SQL | 按定义的模型算视觉能力 | 经 `resolveTurnModel(sessionId, instanceId)` 的模型算 | 成 + 会 |
| 9 | `im/session-ops.ts:508`（`SessionMemberInfo`） | 按定义的模型算 `vision` | 算法同上，并带上模型字段（§8） | 成 + 会 |
| 10 | `memory/extraction.ts` `resolveSessionLlm`（:239）、`im/session-naming.ts`（:110-143） | 读接待成员的定义模型 | 读成员配置模型；**不认**会话临时模型 | 成 |
| 11 | `compaction/service.ts:89`（压缩摘要） | `resolveSessionLlm`（会话主智能体模型） | 跟随发起该回合的成员在本会话的实际模型 | 成 + 会 |
| 12 | `agent/resource-ops.ts` `opDescribeAgent`、`resolveAgentTarget` 的调用方 | 报定义的模型 | 报 `resolveTurnModel` 的结果 | 成 + 会 |
| 13 | `hub/snapshot-builder.ts` `memberModelBindingOf`（:266-280） | 按定义的模型导出 | 按成员配置模型导出（不含会话临时） | 成 |
| 14 | `hub/mirror-applier.ts` `balanceMemberModelBinding`（:158-212）与自愈②（:788-812） | 写定义 | 改写**该成员的覆盖**，见 §11 | 成 |
| 16 | `agent/spawn-helpers.ts` `resolveApiKey`（:194-205）、`agent/crud.ts` `updateAssignmentApiKey`（:325-340） | 覆盖密钥与供应商无关 | 绑定供应商，见 §5.4 | 成 + 会 |
| 17 | `agent/provider-crud.ts` `deleteProvider`（:435-450） | 只列定义引用 | 见 §12 | 成 + 会 |
| 18 | `agent/agent-queries.ts` `rowToMember`、`WorkspaceMemberRow` | 无模型字段 | 带出覆盖与生效模型（§8） | 成 |

`ipc.handlers.ts:136-148`（加入工作空间时回写默认模型到定义）**不改**：那是给模板补一个默认模型，不是用户在工作空间里做的修改。

### 5.4 成员密钥覆盖绑定供应商

现状：`resolveApiKey(instanceId, providerId)` 先读密钥环里的 `agent.<instanceId>.api_key_override`，与传入的供应商无关。过去模型只能在定义上换，问题不显；成员配置和会话临时模型让「换到另一个供应商」从会话头部一键可达，照旧实现会把为供应商 A 录入的密钥发给 B 的端点。

规则：**成员密钥覆盖绑定「成员 + 供应商」**。

- 一个成员同时只有一把覆盖密钥，密钥环键名不变；新列 `api_key_override_provider_id` 记录它属于哪个供应商。
- `updateAssignmentApiKey(instanceId, apiKey, providerId)`：设置时一并记录供应商；清除时一并清空。为另一个供应商重新设置会覆盖前一把（与今天「一个成员一把」一致）。
- `resolveApiKey(instanceId, providerId)`：仅当 `api_key_override_provider_id === providerId` 时用覆盖密钥，否则用该供应商自己的密钥。成员配置或会话临时模型换到别的供应商时自然不会错发。
- 调用方传的供应商一律是**实际使用的供应商**（经 §5.1 解析）。
- 界面：成员编辑弹窗的密钥区标明「为 {供应商名} 单独设置」。已设密钥的供应商与当前生效模型的供应商不同时提示「已为 {A} 单独设置密钥；当前模型使用 {B}，该密钥不生效」，并允许为 {B} 重设。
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
- 采用时 `runTaskChatLoop` 把它并入本轮配置：`{ ...config, ...cfg.model }`，位置在两个浅拷贝之前（与 `vision` 同处）。主进程是唯一生产者，发送前保证形状；契约测试锁两端。
- 不带 `model` 的旧载荷零变化。
- 接收侧解析器 `parseTurnModelOverride`：缺任一字段或类型错即整块拒收（返回 null）；`streamIdleTimeoutMs` 恒在且含合法的 `0`，不能把 `0` 当缺省。

### 6.3 解析点只有一个

在 `AgentRunner.executeTask`（`agent-runner.ts:444`）里解析并附加。理由：`task-config` 只有一个发送点（`agent-runner.ts:582`），`executeTask` 有五个调用方（`router-service.ts:1034 / 1908 / 2108`、`task/resume.ts:517`、`task/dispatcher.ts:135`），覆盖用户消息、人工答复、叫起、派发、断点续跑全部回合入口。在调用方各自解析必漏。

```ts
const turnModel = resolveTurnModel(task.executionSessionId, this.opts.agentAssignmentId);
// source === 'session' 时组装 §6.2 的载荷并条件展开进 task-config；其余情况不附字段
```

### 6.4 并发闸门的供应商口径

派发并发上限按供应商计数（`docs/specs/2026-11-28-dispatch-provider-concurrency-design.md`）。链实际使用的供应商可能是成员配置或会话临时模型的，闸门要认实际值：放行时按 `resolveTurnModel(会话, 成员)` 解析供应商；在跑数不能只靠 `d.model_provider_id` 的 SQL 连接。实现方式留给实现者（提示：放行时把解析出的供应商记到该链的在途登记上、计数按登记值；数据库口径的并集如何保持见该设计的「有效在跑数」一节）。要求：同一供应商的成员配置 / 临时模型链与定义模型链计入同一个上限。

### 6.5 临时模型不可用时

供应商已删、密钥缺失、模型解析失败：该回合以错误结束，给出人话（例：「本会话临时模型 X 不可用：供应商不存在。请点会话头部的 ✕ 恢复默认，或重新选择。」），不静默回落到配置模型。与 spawn 时「供应商不存在」的现有口径一致。

## 7. 写入路径

### 7.1 成员配置

新 IPC `agent:setMemberModel`：`{ instanceId, model: { providerId, modelName, thinkingJson } | null }`，`null` = 恢复跟随定义。

- 校验：成员存在；供应商存在；`thinkingJson` 形状经 `assertThinkingConfigShape`。模型名不校验是否在列表里（与 `updateAgentDefinition` 一致）。
- 写入只落 `workspace_agent_members` 三列。
- 成员在线时 `reconfigureMemberRuntime(instanceId)`（池内重配置，在跑回合不变）；随后刷新成员列表。
- handler 在写库前没有 `await`（与 `setSkillCategory` 同款纪律）。

### 7.2 会话临时模型

新 IPC `session:setModelOverride`：`{ sessionId, instanceIds: string[], model: { providerId, modelName } | null }`，单事务；`model` 为 `null` = 清除这些成员的临时模型。返回更新后的会话成员清单。

- 校验：会话存在、`kind === 'chat'`、不是只读会话、`instanceIds` 非空且都是该会话成员、供应商存在；清除时只要求会话与成员匹配。
- 一次调用覆盖三种操作：单个成员切换、「同步到全部」、恢复默认（`instanceIds` 传全部成员）。
- 不触发任何重配置：下一轮自然生效。
- 落一条系统行到消息流（§9.7）并推送。
- 「用相同成员新开会话」得到新会话 id，天然不带。空会话换对象（`session:updateTarget`）时清掉被换出成员的临时模型。

### 7.3 智能体自改（`update_profile`）

- `model` 块改写**调用目标成员的配置**（`resolveAgentTarget` 解析出的成员），随后 `reconfigureMemberRuntime(该成员)`；发起者是自己时沿用 `callerReconfigureNow` 的「下一轮生效」语义。
- 其余字段（名称、描述、提示词、图标、禁用工具）仍写定义，行为不变。
- builtin 智能体今天整个 `update_profile` 被拒（`resource-ops.ts:872`，「预设定义只读」）。改后：**只带 `model` 时放行**（模型已是成员级，和成员级调整能力同性质）；带其它字段仍拒绝。
- 插件智能体今天可以 `update_profile`，写的也是定义。改后 `model` 落成员配置；其它字段仍写定义，不新增限制。
- `update_agent_capabilities` 的 `scope: 'definition'` 不在本设计范围，不动。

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

## 9. 界面

### 9.1 工作空间成员编辑弹窗（`MemberEditDialog`）

模型区从「全局定义属性」变成成员配置：

- **跟随定义**（无覆盖）：显示定义的模型（置灰）+「跟随定义」字样 +「单独设置」按钮。
- **已单独设置**：供应商 / 模型可改，思维模式控件编辑的是成员覆盖的 `thinkingJson`；有「恢复跟随定义」。
- 保存：模型有变 → `ipc.agent.setMemberModel`；不再调 `updateDefinition`。能力 deltas 的保存链不变。
- 删除「模型为全局定义属性，修改对所有工作空间的同名智能体生效。」提示及其回归锁。
- 待重启提示态里过时的「模型变更」分支（2026-12-03 设计 R22）顺手收窄为「仅能力变更」。
- 密钥区按 §5.4：标明「为 {供应商名} 单独设置」；已设密钥的供应商与当前生效模型的供应商不同时提示该密钥不生效。

### 9.2 工作空间成员卡片（`agent/MembersPanel` 的 `MemberCard`）

现在显示 `def.modelName`（:240-241）。改显示生效模型；有成员覆盖时带「单独设置」标记（中性徽标）。

### 9.3 会话头部模型入口（`MiddlePanel`）

- 位置：对象胶囊右侧（预览场景 ①）。
- 只在 `kind === 'chat'` 且非只读的会话渲染。
- 单人会话：选择即生效。多成员会话：先只切主智能体，再弹「同步到其他成员？」（§9.5）。

### 9.4 两级联动浮层（新组件，经 portal 挂载）

- 左栏供应商，右栏是鼠标划过的供应商的模型；划过即切换，不点击进入、不返回。
- 刚打开时右栏默认展开当前生效模型所在的供应商。
- 右栏每个模型：名称；支持图片输入的带 `Eye` 图标 +「多模态」；当前生效的打勾。底部「恢复默认（跟随配置 X）」，未切换时置灰。
- 数据：`ipc.provider.list()` + `ipc.provider.listModels(providerId)`，只列已启用的对话模型（与 `ProviderModelPicker` 同一过滤）；多模态取 `ProviderModel.effectiveVision`。同一供应商的列表在一次打开内缓存。
- 划过延迟：进入约 100ms 切换、离开约 150ms 关闭，避免斜着移向右栏时来回闪。
- 键盘：↑↓ 选供应商，→ 进入模型列表，Enter 选择，Esc 关闭；点击供应商同样切换右栏。
- 成员面板里的浮层右缘对齐被点的控件、整体向左展开（面板贴近窗口右缘）。

### 9.5 同步弹窗（方案甲）

队长切换完成后弹出，是「追加」不是「确认」：关掉或 Esc = 仅主智能体。

- 标题「同步到其他成员？」图标 `Users`。
- 正文：「已为主智能体 X 切换为 M。是否同步到其余 N 个成员？」
- 列出受影响成员；其中已有临时模型的成员用强调色并注明模型。
- 说明行：「会覆盖它们各自单独设置的模型。」
- 按钮：`ghost`「仅主智能体」+ `primary`「同步到全部」。
- 只有会话成员数 > 1 时弹。

### 9.6 会话成员面板（`im/MembersPanel`）

- 宽度 224 → 288px。每个成员第二行是模型控件：有临时模型显示模型名 +「临时」；否则「跟随配置 + 模型名」。点击展开 §9.4 的浮层。
- 底部固定一条：「N 个成员临时切换」+「全部恢复默认」。
- 徽标文案「Leader」→「主智能体」（保留 `Crown` 图标）。

### 9.7 消息流提示行

切换和恢复默认时各落一条系统行，走现有 `SystemEventCard`：

- 切换，来源模型相同：「本会话模型：glm-4.7 → gpt-5.2（Momo、Coder）」
- 切换，来源模型不同：「本会话模型：Momo glm-4.7 → gpt-5.2；Coder deepseek-chat → gpt-5.2」
- 恢复默认：「本会话模型已恢复默认（Momo、Coder）」

文案由一个纯函数生成，单测锁定。

### 9.8 文案

本次新增与改动的界面统一用「主智能体」，不出现「队长」。

## 10. 预览定值清单（实现合同，落码逐项核对）

| 项 | 定值 |
|---|---|
| 头部芯片（默认） | `inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-subtle bg-surface-2 px-2 text-xs text-secondary`；`Cpu` 12px 次要色 + 模型名 + `ChevronDown` 12px 次要色 |
| 头部芯片（临时） | `border-accent-500/40 bg-surface-active font-medium text-accent-600 dark:text-accent-300`；模型名 +「临时」标记 + `X` |
| 「临时」标记 | `inline-flex h-4 items-center rounded border border-accent-500/35 bg-canvas px-1 text-[10px] font-medium` |
| 芯片上的 ✕ | `X` 12px；`-ml-0.5 -mr-1 rounded p-0.5 text-tertiary hover:bg-surface-3 hover:text-primary`；可访问名「恢复默认模型」 |
| 浮层 | 宽 352px；`rounded-lg border border-subtle bg-surface-1 shadow-lg`；头部 `px-3 pt-2 pb-0.5 text-xs text-tertiary`，右侧「下一轮生效」11px |
| 浮层左栏 | 宽 136px；`border-r border-subtle`；行 `flex items-center gap-1 py-1 pl-3 pr-2 text-[13px] leading-5`；划过的行 `bg-surface-active`；`ChevronRight` 12px 次要色 |
| 浮层右栏 | 行 `px-2.5 py-1 text-[13px] leading-5`；悬停 `bg-surface-2`；选中 `bg-surface-active` + `Check` 14px 强调色 |
| 多模态标记 | `Eye` 12px +「多模态」11px，均为次要色；`title="支持图片输入"` |
| 恢复默认行 | `RotateCcw` 12px；`border-t border-subtle` 之下；未切换时 `text-disabled` |
| 弹出位置 | 头部：`top-full mt-1 left-0`；成员行：`top-full mt-1 right-0` |
| 同步弹窗 | `Dialog` 宽 440；正文 13px 次要色；成员胶囊 `h-5 rounded-full bg-surface-3 px-2 text-xs text-secondary`，已有临时的 `bg-surface-active font-medium text-accent-600 dark:text-accent-300`；说明行 12px 三级色 + `Info` 12px |
| 成员面板 | `w-72`（288px，原 `w-56`）；第二行 `mt-1 pl-5`；控件 `inline-flex items-center gap-1 -ml-1.5 rounded px-1.5 py-0.5 text-xs text-secondary hover:bg-surface-2`，临时态文字用主色；底部 `border-t border-subtle px-3 py-2`，按钮 `h-7 rounded-md px-3 text-[13px] font-medium text-secondary` + `RotateCcw` 12px |
| 主智能体徽标 | `Crown` 10px 强调色 +「主智能体」10px 强调色 |
| 图标 | lucide-react：`Cpu` `Eye` `Check` `ChevronDown` `ChevronRight` `X` `RotateCcw` `Users` `Info` `Crown`；全部 `strokeWidth={1.75}`、`shrink-0` |
| 交互 | 划过 100ms 切换 / 150ms 关闭；键盘 ↑↓ → Enter Esc；同步弹窗关掉 = 仅主智能体 |

自检脚本已验证：图标渲染尺寸等于 svg 属性（无压扁）、芯片与胶囊高度 24px、无文字截断、浮层不伸出画框。

## 11. 跨节点镜像（momo-hub）

协议不变。目标：镜像落位后，目标节点上该工作空间的每个成员用快照里它自己的模型，并且**任何镜像路径都不再改写定义**。

| 现状（`hub/mirror-applier.ts`） | 改后 |
|---|---|
| `balanceMemberModelBinding` 每个定义调一次，在 `addMember` 之前（:661-667） | 成员落位之后按成员调用（需要 `instance_id`） |
| 目标定义已有模型即返回——「只补空」（:165） | 不再看定义：配平链①②命中就把快照绑定写进**该成员的覆盖**。「只补空」原本是为了不让一次镜像改写全局定义；改写成员后这个顾虑不存在，而且镜像本来就会整体置换该工作空间的成员 |
| 链③（落到目标节点的全局默认模型）写定义 | 目标定义无模型时写成成员覆盖（保持「别用目标默认覆盖一个已可用的配置」的原意）；定义已有模型则不写，成员跟随定义 |
| 自愈②（:788-812，供应商已删的绑定修复）写定义 | 改写该成员的覆盖 |

- 快照导出（`hub/snapshot-builder.ts` `memberModelBindingOf`）按成员配置模型，不含会话临时模型。
- 成员级 `thinkingJson` 不跨节点：快照绑定段只有 `{ providerName, platform, modelName }`，目标端落成的覆盖 `thinking_json` 为 NULL（跟随模型级）。接受为已知限制。

## 12. 删除供应商的引用阻断

`deleteProvider` 现在只查 `agent_definitions`。改后引用方 = 定义 ∪ 有成员覆盖的成员 ∪ 有会话临时模型的会话成员。

- 定义与成员覆盖的引用：**阻断**，报错列出名字（现状口径）。
- 会话临时模型的引用：**自动清除后放行**——它本来就是临时的，不该让一个旧会话卡住删供应商。清除时给每个受影响的会话落一条「已恢复默认」系统行。

## 13. 存量与兼容

- 升级后所有成员跟随定义、所有会话无临时模型，行为与升级前一致。
- 存量成员的既有能力 deltas 不动。
- 旧版 `task-config` 载荷、旧版成员清单载荷在新代码下照常工作（新字段全部可选）。

## 14. 测试与回归锁

先写失败测试再实现（`momo-test-rules`）。至少覆盖：

1. 迁移 097：三列存在且为 NULL；新表存在。
2. `member-model.ts`：三层优先级；`thinkingJson` 的取值规则（§5.2）；`applyMemberModel` 只换模型三字段。
3. §5.3 的 18 个读取点各一条锁：有成员覆盖 / 无覆盖 / 有会话临时三种输入下的取值。
4. `AgentRunner.executeTask` 接线锁：有会话临时模型时 `task-config` 载荷带 `model` 且字段齐全；没有时不带（旧形态零变化）；五个调用方至少各覆盖一条路径（用户消息、派发、续跑）。
5. `runtime-entry` 接线锁：带 `model` 的回合 `createLLMProvider` 收到的是临时模型；自动压缩阈值用临时模型的窗口；坏形状被拒。
6. 契约测试：`TaskConfig.model` 两端形状；`WorkspaceAgentMember` / `SessionMemberInfo` 新字段。
7. `opUpdateProfile`：只带 `model` 时写成员覆盖、不写定义；builtin 只带 `model` 放行、带其它字段仍拒。
8. `deleteProvider`：成员覆盖阻断；会话临时自动清除并落系统行。
9. `session:setModelOverride`：事务性、校验分支、清除；换对象时清临时。
10. 压缩摘要跟随实际模型；命名与记忆提取不跟随会话临时。
11. hub 快照 / 镜像：成员覆盖的导出与落位。
12. renderer：`MemberEditDialog`（跟随 / 单独设置 / 恢复；调用 `setMemberModel`；不再调 `updateDefinition`）、`MemberCard` 标记、会话头部芯片三态、两级浮层（默认展开、划过切换、延迟、键盘）、同步弹窗、`im/MembersPanel`（第二行、底部、徽标文案；现有 2 条「Leader」断言改写）、提示行文案函数。
13. 错误路径：临时模型不可用（§6.5）；`setMemberModel` 供应商不存在；`thinkingJson` 坏形状。
14. 密钥覆盖绑定供应商（§5.4）：迁移回填（定义有模型 / 定义无模型两态）；`resolveApiKey` 三分支——绑定匹配用覆盖密钥、不匹配用供应商密钥、存量未回填按不生效；会话临时模型换到别的供应商时不带出原覆盖密钥；成员编辑弹窗的提示两态。
15. `model` 块坏形状（缺字段 / 类型错）：回合不中断、进程不退出、回落 `AGENT_CONFIG` 的模型；整块忽略、不做部分采用。
16. 镜像落位四条规则（§11 表）：链①②写成员覆盖且不看定义、链③只在定义无模型时写、自愈②写成员覆盖、定义零写入。

App 级验收走 `momo-acceptance`（隔离实例）：单人切换、协作会话弹窗两分支、成员面板单独切换与恢复、重启后临时模型仍在、新建会话不带、成员编辑不影响另一工作空间。消费面矩阵见 `.omo/feature-matrices/2026-12-15-member-session-model-override.md`（W1–W4 随设计落盘，W5 验收回填）。

## 15. 已知限制

- 正在跑的一轮不变，下一轮才换；一个任务里可能前后混用两个模型。
- 协作会话切换时在途的子任务那一轮不变，之后的追问和再派发用新模型。
- 同一成员的多个会话共用一个常驻子进程；按轮覆盖所以无冲突，但临时模型的上下文窗口若更小，长会话下一轮可能触发自动压缩。
- 会话临时模型只对「会话」生效：该成员在看板任务、别的会话里仍用配置模型。
- 会话临时模型不跨节点；委派到远端节点的任务用目标节点的配置模型。
- 团队管理界面仍写「队长」，与「主智能体」并存，直到另行统一。
- 成员级思维配置不跨节点：镜像落位时成员覆盖的 `thinking_json` 为空，跟随模型级。
- 一个成员同时只有一把覆盖密钥：为另一个供应商重设会覆盖前一把。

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
| D19 | 镜像落位写成员覆盖、定义零写入；配平链①②不看定义是否已有模型，链③只在定义无模型时写 | 设计者（Builder Check 问题 2） |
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
