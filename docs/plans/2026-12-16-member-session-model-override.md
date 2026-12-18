# 成员级模型配置与会话临时模型 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 模型从「定义上的一个字段」变成三层取值（会话临时 > 成员配置 > 资源库定义），每个工作空间的成员可以有自己的模型，会话里可以临时换模型。

**Architecture:** 成员配置落 `workspace_agent_members` 三个可空列，走现有池内重配置；会话临时模型落 `session_model_overrides` 表，在 `AgentRunner.executeTask` 这一个点解析并随 `task-config` 按轮下发，运行时把它并入本轮配置（不重配置运行时）。主进程所有读取点经单一解析模块 `agent/member-model.ts`。

**Tech Stack:** Electron 主进程（CommonJS、better-sqlite3、内联 SQL 迁移）、React + TypeScript renderer、vitest（electron 套件经 `scripts/test.mjs` 跑在 Electron 二进制 node 模式）。

**Spec:** `docs/specs/2026-12-15-member-session-model-override-design.md`（下称「设计」；节号以它为准）

## Global Constraints

- 语言：代码注释、文档、说明一律中文；标识符英文。
- TypeScript strict：禁止 `any`、`@ts-ignore`、`as any`。
- 写路径红线：任务 / run / human_requests 只经 `lifecycle-runs.ts`；本计划不触碰。
- 运行时配置代际红线：不给任何「改配置」路径加停机；会话临时模型不触发重配置（设计 D5）。
- runner 查找一律经 `RouterService.runnerFor` / `scopeForSession`，禁止裸 `runners.get(instanceId)`。
- renderer：只用语义 token；图标 lucide-react、`strokeWidth={1.75}`、`shrink-0`；原子组件优先（`components/ui/`）。
- 版本号：本分支不动 `package.json` 版本号。
- 测试位置：electron 单测在 `electron/tests/`（镜像 `src/` 结构）；renderer 单测与源码同目录。
- 跑法：electron 单文件 `cd electron && node scripts/test.mjs tests/<path>.test.ts`；renderer 单文件 `cd renderer && npx pnpm@9.0.0 vitest run src/<path>.test.tsx`；全量两个 workspace **依次**各跑一遍（不并行）。
- 提交：Conventional Commits（`feat:` / `fix:` / `test:` / `docs:` / `refactor:` / `chore:`），一个任务一个提交，提交说明中文。
- 文案：新增与改动的界面统一用「主智能体」，不出现「队长」。
- 新 IPC 改动：`electron/src/main` 处理器、`electron/src/preload/index.ts`、`renderer/src/ipc/types.d.ts` 三处成对修改，两个 workspace 都过 typecheck。

## Review Focus

1. **窄窗口 + 长团队名 + 长模型名**：标题不应被挤没。头部芯片最大宽度 220px、模型名内部截断——任务 12。
2. **在会话里选了与配置相同的模型**：等于恢复默认（清除临时，不落一条多余的临时行）——任务 8。
3. **供应商没有已启用的对话模型**：浮层右栏显示「该供应商暂无可用的对话模型」，不是空白——任务 11。
4. **跟随定义的成员只改能力、没动模型**：保存后不得产生成员覆盖——任务 10。
5. **设置会话临时模型时该成员正有一轮在跑**：在跑的回合不变，下一轮生效（解析发生在 `executeTask` 调用时）——任务 6。

---

### Task 1: 迁移 097

**Files:**
- Create: `electron/src/main/storage/migrations/097_member_session_model_override.ts`（照 `096_model_providers_stream_idle_timeout.ts` 的写法）
- Modify: `electron/src/main/storage/migrations/index.ts`（登记 097）
- Test: `electron/tests/storage/migration-097-member-model.test.ts`（照 `migration-057-plugin-registry.test.ts` 的夹具方式）

**Interfaces:**
- Produces: 表结构——`workspace_agent_members` 新列 `model_provider_id TEXT` / `model_name TEXT` / `thinking_json TEXT` / `api_key_override_provider_id TEXT`（全可空）；新表 `session_model_overrides(session_id, instance_id, model_provider_id, model_name, thinking_json, updated_at)`，主键 `(session_id, instance_id)`，两个外键 `ON DELETE CASCADE`。SQL 原文见设计 §4。

- [ ] **Step 1: 写失败测试**，用例与断言：
  - `三列存在且存量行为 NULL`：建库到 096 → 插一个工作空间、一个定义、一个成员 → 跑 097 → `PRAGMA table_info(workspace_agent_members)` 含四个新列；该成员四列均为 NULL。
  - `有覆盖密钥的存量成员回填到定义的供应商`：096 库里插成员（`api_key_override = 1`）且定义有 `model_provider_id = 'prov-a'` → 跑 097 → 该成员 `api_key_override_provider_id = 'prov-a'`。
  - `定义没有模型的存量成员保持 NULL`：同上但定义 `model_provider_id` 为 NULL → 回填后仍是 NULL。
  - `新表存在且级联清理`：跑 097 → 插会话与成员 → 插一行临时模型 → 删成员行 → 该行消失；删会话行 → 该行消失。
- [ ] **Step 2: 跑测试确认失败**。Run: `cd electron && node scripts/test.mjs tests/storage/migration-097-member-model.test.ts`。Expected: FAIL（列 / 表不存在）。
- [ ] **Step 3: 实现 097**（SQL 取设计 §4 原文）并在 `index.ts` 登记。
- [ ] **Step 4: 跑测试确认通过**。Expected: PASS。
- [ ] **Step 5: 提交** `feat: 迁移 097——成员模型配置列、密钥归属列与会话临时模型表`

---

### Task 2: 解析链 `member-model.ts`

**Files:**
- Create: `electron/src/main/agent/member-model.ts`
- Modify: `electron/src/main/agent/types.ts`（新增 `MemberModelRef`）
- Test: `electron/tests/agent/member-model.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // types.ts
  export interface MemberModelRef { providerId: string; modelName: string; thinkingJson: ThinkingConfig | null }
  // member-model.ts（叶子模块：只依赖 storage/db、provider-crud、spawn-helpers 的 resolve 系列、agent/types）
  export type ModelSource = 'session' | 'member' | 'definition';
  export interface ResolvedModel { source: ModelSource; providerId: string; modelName: string; thinkingJson: ThinkingConfig | null }
  export function readMemberModelOverride(instanceId: string): MemberModelRef | null;        // 成员行三列；坏 JSON 的 thinking_json 读回 null
  export function resolveMemberModel(instanceId: string): ResolvedModel | null;               // 成员覆盖 ?? 定义；两处都没有模型 → null
  export function resolveTurnModel(sessionId: string, instanceId: string): ResolvedModel | null; // 会话临时 ?? 成员配置 ?? 定义
  export function applyMemberModel(def: AgentDefinition, override: MemberModelRef | null): AgentDefinition; // 只换模型三字段；override 为 null 原样返回
  export async function buildTurnModelOverride(resolved: ResolvedModel, instanceId: string): Promise<TurnModelOverride>;
  ```
  `buildTurnModelOverride` 用 `getProvider`、`resolveModelLimits`、`resolveThinkingConfig`、`resolveVisionCapability`、`resolveMaxTokensParam`、`resolveStreamIdleTimeoutMsOverride`、`resolveApiKey` 算出设计 §6.2 的载荷；供应商不存在时抛中文 Error（「供应商不存在: <id>」）。`TurnModelOverride` 类型在任务 6 定义；本任务先在 `runtime-config.ts` 里加类型（只加类型与 `parseTurnModelOverride` 留到任务 6），避免前向引用。
- 叶子纪律：`member-model.ts` 不得 import `runtime-registry` / `start-chain` / `router-*`；加一条源码读取型测试锁住（照 `tests/agent/runner-lookup-lock.test.ts` 的做法）。

- [ ] **Step 1: 写失败测试**（在内存库里插工作空间 / 定义 / 成员 / 会话，走 097 之后的真实迁移）：
  - `三层优先级`：同一成员——无覆盖 → `resolveMemberModel` 为 `definition`；设成员覆盖 → `member`；再设该会话的临时模型 → `resolveTurnModel` 为 `session`，而别的会话仍是 `member`。
  - `成员留空思维配置不继承定义的`：定义 `thinking_json = {"mode":"on","effort":"high"}`、成员覆盖 `thinking_json` 为 NULL → 结果 `thinkingJson` 为 null；成员覆盖写了思维配置 → 取成员的。
  - `applyMemberModel 只换模型三字段`：名称、提示词、默认工具逐字段不变；`thinkingJson` 被换成覆盖的值（含 null）。
  - `定义与成员都没有模型`：`resolveMemberModel` 返回 null。
  - `叶子纪律锁`：`member-model.ts` 的 import 列表不含被禁模块。
- [ ] **Step 2: 跑测试确认失败**。Run: `cd electron && node scripts/test.mjs tests/agent/member-model.test.ts`。Expected: FAIL（模块不存在）。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 跑测试确认通过**。Expected: PASS。
- [ ] **Step 5: 提交** `feat: 模型解析链 member-model——成员配置、会话临时、定义三层取值`

---

### Task 3: 密钥覆盖绑定供应商

**Files:**
- Modify: `electron/src/main/agent/spawn-helpers.ts:194-205`（`resolveApiKey`）
- Modify: `electron/src/main/agent/crud.ts:325-340`（`updateAssignmentApiKey`）
- Modify: `electron/src/main/agent/ipc.handlers.ts`（`agent:setMemberApiKeyOverride` 处理器多收一个 `providerId`）
- Modify: `electron/src/preload/index.ts:207-208`、`renderer/src/ipc/types.d.ts`（对应签名）
- Test: `electron/tests/agent/member-api-key-binding.test.ts`

**Interfaces:**
- Consumes: 任务 1 的列；任务 2 的 `resolveMemberModel`。
- Produces: `updateAssignmentApiKey(instanceId: string, apiKey: string | null, providerId: string | null): Promise<void>`（设置时 `providerId` 必填；清除时传 null）；`resolveApiKey(instanceId, providerId)` 签名不变，行为改为：仅当成员行的 `api_key_override_provider_id === providerId` 才用覆盖密钥。

- [ ] **Step 1: 写失败测试**（钥匙串装假实现 `setKeychainImpl`）：
  - `绑定匹配时用覆盖密钥`：成员覆盖密钥归属 `prov-a`，`resolveApiKey(id, 'prov-a')` 返回覆盖密钥。
  - `绑定不匹配时用供应商密钥`：`resolveApiKey(id, 'prov-b')` 返回 `prov-b` 的密钥，覆盖密钥不出现在返回值里。
  - `存量未回填不生效`：`api_key_override = 1` 但归属为 NULL → 用供应商密钥。
  - `设置时记录归属、清除时一并清空`：`updateAssignmentApiKey(id, 'k', 'prov-b')` → 归属为 `prov-b`；传 null → 标志 0、归属 NULL、密钥环条目删除。
- [ ] **Step 2: 跑测试确认失败**。Run: `cd electron && node scripts/test.mjs tests/agent/member-api-key-binding.test.ts`。Expected: FAIL。
- [ ] **Step 3: 实现**；同步更新现有调用 `updateAssignmentApiKey` 的调用方（`addMember` 的 `apiKeyOverride` 入参传成员当时的生效供应商）与既有测试。
- [ ] **Step 4: 跑测试确认通过**，并跑受影响的既有用例：`cd electron && node scripts/test.mjs tests/agent/crud-assignment.test.ts tests/agent/membership-crud.test.ts`。Expected: PASS。
- [ ] **Step 5: 双 typecheck**。Run: `npx pnpm@9.0.0 typecheck`。Expected: 退 0。
- [ ] **Step 6: 提交** `feat: 成员密钥覆盖绑定供应商——换供应商不再错发密钥`

---

### Task 4: 成员与会话成员载荷带模型字段

**Files:**
- Modify: `electron/src/main/agent/types.ts`（`WorkspaceAgentMember` 新增 `modelOverride` / `effectiveModel` / `apiKeyOverrideProviderId`；`hasApiKeyOverride` 语义收窄）
- Modify: `electron/src/main/agent/agent-queries.ts`（`WorkspaceMemberRow`、`rowToMember`、`listMembers` 的 SELECT 带上新列）
- Modify: `electron/src/main/im/session-ops.ts`（`SessionMemberInfo` 新增 `sessionModel` / `configuredModel`；`vision` 改按实际模型算）
- Modify: `renderer/src/ipc/types.d.ts`（两侧同型）
- Test: `electron/tests/agent/agent-queries-member-model.test.ts`、`electron/tests/im/session-members-model.test.ts`

**Interfaces:**
- Consumes: 任务 2 的 `readMemberModelOverride` / `resolveMemberModel` / `resolveTurnModel`。
- Produces（两侧同型，均可空）:
  ```ts
  // WorkspaceAgentMember
  modelOverride: MemberModelRef | null;
  effectiveModel: MemberModelRef | null;
  apiKeyOverrideProviderId: string | null;
  // hasApiKeyOverride === (api_key_override = 1 且 api_key_override_provider_id === effectiveModel.providerId)
  // SessionMemberInfo
  sessionModel: { providerId: string; modelName: string } | null;
  configuredModel: { providerId: string; modelName: string } | null;
  ```

- [ ] **Step 1: 写失败测试**：
  - `rowToMember 带出覆盖与生效模型`：有成员覆盖 → `modelOverride` 非空、`effectiveModel` 取覆盖；无覆盖 → `modelOverride` 为 null、`effectiveModel` 取定义。
  - `hasApiKeyOverride 只对当前供应商为真`：覆盖密钥归属 `prov-a`、成员生效供应商 `prov-b` → false；相同 → true。
  - `会话成员带临时与配置模型`：设了临时 → `sessionModel` 非空、`configuredModel` 是成员配置；没设 → `sessionModel` 为 null。
  - `会话成员的 vision 按实际模型算`：临时模型与配置模型的视觉能力位不同 → 取临时模型的。
- [ ] **Step 2: 跑测试确认失败**。Expected: FAIL。
- [ ] **Step 3: 实现**；`session-ops.ts` 原来按定义算 vision 的 SQL（约 :508）改走 `resolveTurnModel`。
- [ ] **Step 4: 跑测试确认通过**，并跑 `tests/agent/definition-availability*.test.ts`、`tests/im/` 下与会话成员相关的既有用例。Expected: PASS。
- [ ] **Step 5: 双 typecheck**。Expected: 退 0。
- [ ] **Step 6: 提交** `feat: 成员清单与会话成员清单带出生效模型、会话临时模型与密钥归属`

---

### Task 5: 成员级读取点改造

**Files:**
- Modify: `electron/src/main/agent/member-runtime-opts.ts`、`agent/init-runtime.ts`、`agent/ipc.handlers.ts`（`agent:start`）、`agent/preset-team-bootstrap.ts`
- Modify: `electron/src/main/agent/agent-model-ref.ts`、`agent/provider-crud.ts`（`deleteProvider`）
- Create: `electron/tests/agent/member-model-lookup-lock.test.ts`（源码读取型锁）
- Test: `electron/tests/agent/member-model-read-sites.test.ts`

**Interfaces:**
- Consumes: 任务 2 的 `applyMemberModel` / `resolveMemberModel`；任务 4 的 `readMemberModelOverride`。
- Produces: `buildMemberRuntimeOpts` 产出的 `AgentRuntimeOpts` 模型字段来自成员生效模型；`resolveAgentModelRef(instanceId)` 返回成员配置模型（SQL 用 `COALESCE(m.model_provider_id, d.model_provider_id)`）；`deleteProvider` 的阻断查询引用方 = 定义 ∪ 成员覆盖 ∪ 会话临时模型（会话临时的放行规则在任务 8 接上，本任务先把三类都查出来）。

- [ ] **Step 1: 写失败测试**：
  - `重配置链用成员覆盖的模型`：成员覆盖到 `prov-b/m-b` → `buildMemberRuntimeOpts` 的 `modelName` 为 `m-b`、`modelBaseUrl` 为 `prov-b` 的。
  - `无覆盖时与今天逐字相同`：对照（spy `buildSpawnOpts` 的 `def.modelProviderId`）。
  - `开机恢复不因成员覆盖而跳过`：定义无模型、成员有覆盖 → 不跳过；两者都无 → 跳过（现状）。
  - `agent-model-ref 取成员覆盖`：有覆盖取覆盖；无覆盖取定义。
  - `deleteProvider 被成员覆盖阻断`：只有成员覆盖引用该供应商 → 抛错且报错文案带成员名与工作空间名。
  - `直读锁`：`electron/src/main` 下直接读 `def.modelProviderId` / `def.modelName` / `def.thinkingJson` 或 SQL 直连 `d.model_provider_id` 的文件清单等于允许清单（`member-model.ts`、`crud.ts`、`builtin.ts`、`preset.ts`、`preset-team.ts`、`plugin/agent-sync.ts`、`hub/publish.ts`、`hub/mirror-applier.ts`、`marketplace/installer.ts`、`onboarding/plan-applier.ts`、`provider-crud.ts`）；新增读取点必须改清单。
- [ ] **Step 2: 跑测试确认失败**。Expected: FAIL。
- [ ] **Step 3: 实现**四处读取点与两处 SQL；按直读锁的报错逐个把漏网读取点改走解析链。
- [ ] **Step 4: 跑测试确认通过**，并跑 `tests/agent/config-trigger-sources.test.ts`、`tests/agent/start-chain-scope.test.ts`、`tests/agent/dispatch-concurrency-gate.test.ts`、`tests/agent/preset-team-bootstrap.test.ts`。Expected: PASS。
- [ ] **Step 5: 提交** `feat: 拉起链、开机恢复与并发闸门读成员配置模型；删供应商阻断认成员覆盖`

---

### Task 6: 会话临时模型按轮下发

**Files:**
- Modify: `electron/src/main/agent/runtime-config.ts`（`TurnModelOverride` 类型、`TaskConfig.model?`、`parseTurnModelOverride`）
- Modify: `electron/src/main/agent/agent-runner.ts:444`（`executeTask` 解析并附加）、`:582-616`（条件透传）
- Modify: `electron/src/main/agent/runtime-entry.ts:3001-3011`（并入本轮配置）、task-config 监听（约 :608-653）
- Modify: `electron/src/main/agent/router-service.ts:1511`、`:1557-1575`（视觉能力两处）
- Modify: `electron/src/main/agent/dispatch-concurrency-gate.ts:140`、`agent/spawn-helpers.ts`（`resolveDispatchProviderId`、`isBlockedForResume` 调用处）
- Test: `electron/tests/agent/turn-model-override.test.ts`、`electron/tests/agent/turn-model-override-runtime.test.ts`

**Interfaces:**
- Consumes: 任务 2 的 `resolveTurnModel` / `buildTurnModelOverride`。
- Produces:
  ```ts
  // runtime-config.ts
  export interface TurnModelOverride { /* 设计 §6.2 的十个字段 */ }
  export function parseTurnModelOverride(raw: unknown): TurnModelOverride | null; // 不抛错；任一字段缺失或类型错 → null
  // TaskConfig
  model?: TurnModelOverride;
  ```
  `executeTask` 在发送 `task-config` 之前调用 `resolveTurnModel(task.executionSessionId, this.opts.agentAssignmentId)`；`source === 'session'` 时 `await buildTurnModelOverride(...)` 并条件展开 `model`。解析或组包失败：该回合以 `end(error)` 收尾，错误文案「本会话临时模型 X 不可用：<原因>。请点会话头部的 ✕ 恢复默认，或重新选择。」，不发送 `task-config`。

- [ ] **Step 1: 写失败测试**：
  - `executeTask 接线锁·带临时`：会话对成员设了临时模型 → 发出的 `task-config` 载荷带 `model` 且十个字段齐全、`modelName` 是临时模型。
  - `executeTask 接线锁·不带`：没有临时模型（含成员有配置覆盖的情况）→ 载荷不带 `model` 键（旧形态零变化）。
  - `在跑回合不变`：第一次 `executeTask` 之后才设置临时模型 → 第一次的载荷不带 `model`，第二次带（Review Focus 5）。
  - `派发与续跑路径也带`：经 `routeDispatch` 与 `task/resume.ts` 的调用方各验一次载荷带 `model`。
  - `临时模型不可用`：供应商已删 → 不发送 `task-config`，发 `end` 且 `finishReason: 'error'`、文案如上。
  - `parseTurnModelOverride`：合法载荷原样返回；缺 `llmApiKey`、`modelPlatform` 为 `'foo'`、`contextWindow` 为字符串 → null（整块拒绝）。
  - `runtime 合并`：`runTaskChatLoop` 收到带 `model` 的 `cfg` → `createLLMProvider` 收到临时模型的 `model` / `baseUrl` / `provider` / 密钥；坏形状 → 用 `AGENT_CONFIG` 的模型且回合正常结束、进程不退出（Review：监听不得因该字段抛错）。
  - `自动压缩阈值用临时模型窗口`：`model.contextWindow` 与 `AGENT_CONFIG` 不同 → 阈值判断读临时值。
  - `视觉能力按实际模型`：`resolveTargetVision` 与成员模型 SQL 在有临时 / 有成员覆盖 / 都没有三种输入下的取值。
  - `并发闸门认实际供应商`：成员配置在 `prov-b` 的链计入 `prov-b` 的上限，不计入定义供应商的。
- [ ] **Step 2: 跑测试确认失败**。Run: `cd electron && node scripts/test.mjs tests/agent/turn-model-override.test.ts tests/agent/turn-model-override-runtime.test.ts`。Expected: FAIL。
- [ ] **Step 3: 实现**。并发闸门：放行时按 `resolveTurnModel` 解析供应商并记到该链的在途登记上，在跑数按登记值计（数据库口径的并集保持该设计「有效在跑数」一节的语义）。
- [ ] **Step 4: 跑测试确认通过**，并跑 `tests/agent/agent-runner.test.ts`、`tests/agent/runtime-task-driven.test.ts`、`tests/agent/cycle-turn-start.test.ts`、`tests/agent/dispatch-session-boundary.test.ts`、`tests/agent/mcp-turn-start-refresh.test.ts`。Expected: PASS。
- [ ] **Step 5: 双 typecheck**。Expected: 退 0。
- [ ] **Step 6: 提交** `feat: 会话临时模型随 task-config 按轮下发——executeTask 单点解析、运行时整块并入`

---

### Task 7: 后台调用与智能体自改

**Files:**
- Modify: `electron/src/main/memory/extraction.ts`（`resolveSessionLlm`）、`electron/src/main/im/session-naming.ts`
- Modify: `electron/src/main/compaction/service.ts`、`electron/src/main/agent/runtime-spawner.ts:208-236`（压缩请求带上发起回合的成员）
- Modify: `electron/src/main/agent/resource-ops.ts`（`opUpdateProfile`、`opDescribeAgent`）
- Test: `electron/tests/agent/background-model-resolution.test.ts`、在 `tests/agent/` 既有 `update_profile` 用例文件里追加

**Interfaces:**
- Consumes: 任务 2 的 `resolveMemberModel` / `resolveTurnModel`；任务 8 的 `setMemberModel`（本任务先用内部函数 `writeMemberModelOverride(instanceId, model)`，任务 8 的 IPC 调它——把它放在 `agent/member-model-store.ts`）。
- Produces: `resolveSessionLlm(sessionId)` 与会话命名用成员配置模型（不认会话临时）；`generateCompaction` 新增入参 `instanceId`，用 `resolveTurnModel(sessionId, instanceId)` 的实际模型；`opUpdateProfile` 的 `model` 块写成员覆盖并 `reconfigureMemberRuntime(该成员)`，其余字段不变；builtin 只带 `model` 放行。

- [ ] **Step 1: 写失败测试**：
  - `命名与记忆提取用成员配置、不认会话临时`：成员覆盖 `m-b`、会话临时 `m-c` → `resolveSessionLlm` 的模型是 `m-b`。
  - `压缩跟随会话临时`：同上 → 压缩调用的模型是 `m-c`；没有临时 → `m-b`。
  - `update_profile 只带 model 写成员覆盖`：定义的模型三字段不变；该成员的覆盖等于入参；发起者在线时调用了 `reconfigureMemberRuntime(发起者)`。
  - `update_profile 带其它字段仍写定义`（插件智能体）：名称照旧写定义；`model` 不写定义。
  - `builtin 只带 model 放行、带其它字段仍拒`。
  - `describe 报实际模型`：`opDescribeAgent` 在有临时 / 有覆盖 / 都没有三种输入下的模型字段。
- [ ] **Step 2: 跑测试确认失败**。Expected: FAIL。
- [ ] **Step 3: 实现**；更新既有 `update_profile` 用例与工具说明文案里「写定义」的描述。
- [ ] **Step 4: 跑测试确认通过**，并跑 `tests/agent/config-trigger-sources.test.ts`、`tests/agent/config-generation-regression.test.ts`、`tests/compaction/`。Expected: PASS。
- [ ] **Step 5: 提交** `feat: 后台调用读成员配置模型、压缩跟随会话临时；智能体自改模型落成员配置`

---

### Task 8: 写入 IPC 与提示行

**Files:**
- Create: `electron/src/main/agent/member-model-store.ts`（任务 7 已建则并入）：`writeMemberModelOverride(instanceId, model: MemberModelRef | null): void`
- Create: `electron/src/main/im/session-model-notice.ts`
- Modify: `electron/src/main/agent/ipc.handlers.ts`（`agent:setMemberModel`）、`electron/src/main/im/session.ipc.handlers.ts`（`session:setModelOverride`；`session:updateTarget` 清被换出成员的临时模型）
- Modify: `electron/src/main/agent/provider-crud.ts`（`deleteProvider`：会话临时引用自动清除）
- Modify: `electron/src/preload/index.ts`、`renderer/src/ipc/types.d.ts`
- Test: `electron/tests/agent/set-member-model.test.ts`、`electron/tests/im/set-model-override.test.ts`、`electron/tests/im/session-model-notice.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // IPC agent:setMemberModel
  { instanceId: string; model: { providerId: string; modelName: string; thinkingJson: ThinkingConfig | null } | null } → WorkspaceAgentMember
  // IPC session:setModelOverride（单事务；model 为 null = 清除；返回更新后的会话成员清单）
  { sessionId: string; instanceIds: string[]; model: { providerId: string; modelName: string } | null } → SessionMemberInfo[]
  // session-model-notice.ts
  export function formatModelSwitchNotice(changes: ReadonlyArray<{ name: string; from: string | null; to: string }>): string;
  export function formatModelRestoreNotice(names: ReadonlyArray<string>): string;
  ```
  文案规则见设计 §9.7。`setModelOverride` 校验：会话存在、`kind === 'chat'`、非只读、`instanceIds` 非空且都是该会话成员；设置时供应商须存在。**选中与该成员配置相同的模型 = 清除该成员的临时行**（Review Focus 2）。落系统行：`insertMessage({ sessionId, sender: 'system', eventType: 'm.room.message', body })` + `pushSessionMessage`（照 `agent-runner.ts` 的 `insertInterruptMilestone`）。

- [ ] **Step 1: 写失败测试**：
  - `setMemberModel 设置与恢复`：设置后成员覆盖为入参、在线成员触发 `reconfigureMemberRuntime`；`model: null` 清除。
  - `setMemberModel 校验`：成员不存在 / 供应商不存在 / `thinkingJson` 坏形状 → 人话报错、零写入。
  - `setModelOverride 单成员`：落一行；返回清单里该成员 `sessionModel` 非空；落了一条系统行，文案「本会话模型：glm-4.7 → gpt-5.2（Momo）」。
  - `setModelOverride 同步到全部`：三个成员一次落三行；来源不同时文案「本会话模型：Momo glm-4.7 → gpt-5.2；Coder deepseek-chat → gpt-5.2」。
  - `选了与配置相同的模型等于清除`：该成员已有临时行、配置模型即所选 → 行被删、落「已恢复默认」行。
  - `setModelOverride 校验`：任务执行会话 / 只读会话 / 非会话成员 / 空 `instanceIds` / 供应商不存在 → 报错且零写入、无系统行。
  - `恢复默认文案`：「本会话模型已恢复默认（Momo、Coder）」。
  - `换对象清临时`：空会话换对象后，被换出成员的临时行消失，换入成员没有。
  - `删供应商清会话临时`：只有会话临时引用该供应商 → 删除成功；临时行被清；受影响会话各落一条「已恢复默认」行。
- [ ] **Step 2: 跑测试确认失败**。Expected: FAIL。
- [ ] **Step 3: 实现**；`agent:setMemberModel` 处理器在写库前没有 `await`（回归锁）。
- [ ] **Step 4: 跑测试确认通过**，并跑 `tests/im/session-handlers*.test.ts`、`tests/agent/provider-crud*.test.ts`。Expected: PASS。
- [ ] **Step 5: 双 typecheck**。Expected: 退 0。
- [ ] **Step 6: 提交** `feat: 成员模型配置与会话临时模型的写入 IPC、消息流提示行`

---

### Task 9: 跨节点镜像

**Files:**
- Modify: `electron/src/main/hub/snapshot-builder.ts`（`memberModelBindingOf`）
- Modify: `electron/src/main/hub/mirror-applier.ts`（`balanceMemberModelBinding` 调用时机与写法；自愈②）
- Test: `electron/tests/hub/snapshot-model-binding.test.ts`（或并入既有 `mirror-applier.test.ts`）

**Interfaces:**
- Consumes: 任务 2 的 `resolveMemberModel`；任务 7 / 8 的 `writeMemberModelOverride`。
- Produces: 四条规则见设计 §11 表——链①②命中写成员覆盖且不看定义；链③只在目标定义无模型时写成员覆盖；自愈②写成员覆盖；任何路径不写定义；按成员调用、在 `addMember` 之后。

- [ ] **Step 1: 写失败测试**：
  - `快照按成员配置模型导出`：两个工作空间的同名成员配置不同 → 各自的 `modelBinding` 不同；没有成员覆盖时等于定义模型（现状）。
  - `镜像链①②写成员覆盖`：目标定义已有模型 → 定义不变，成员覆盖为快照绑定。
  - `镜像链③只在定义无模型时写`：定义有模型 → 不写覆盖，成员跟随定义；定义无模型 → 覆盖为目标默认模型。
  - `镜像自愈②写成员覆盖`：定义不被改写。
  - `镜像后定义零写入`：整个 apply 过程 spy `updateAgentDefinition` / `saveAgentDefinition` 的模型字段未被改写。
- [ ] **Step 2: 跑测试确认失败**。Run: `cd electron && node scripts/test.mjs tests/hub/mirror-applier.test.ts`。Expected: FAIL。
- [ ] **Step 3: 实现**；更新既有断言（原先断言写定义的用例按新规则改写，并在用例名里注明「成员级」）。
- [ ] **Step 4: 跑测试确认通过**，并跑 `tests/hub/` 全目录。Expected: PASS。
- [ ] **Step 5: 提交** `feat: 跨节点镜像按成员落模型、定义零写入`

---

### Task 10: 渲染层——成员编辑弹窗与成员卡片

**Files:**
- Modify: `renderer/src/components/agent/MemberEditDialog.tsx`、`MemberEditDialog.test.tsx`
- Modify: `renderer/src/components/agent/MembersPanel.tsx`（`MemberCard`）、`MembersPanel.test.tsx`
- Modify: `renderer/src/stores/agent.store.ts`、`agent.store.test.ts`
- Test: 上述同名测试文件

**Interfaces:**
- Consumes: 任务 4 的 `WorkspaceAgentMember` 新字段；任务 3 的 `ipc.agent.setMemberApiKeyOverride(instanceId, apiKey, providerId)`；任务 8 的 `ipc.agent.setMemberModel`。
- Produces: `useAgentStore.setMemberModel(instanceId, model)`。

- [ ] **Step 1: 写失败测试**：
  - `跟随定义态`：成员无覆盖 → 模型区显示定义的模型（置灰）、「跟随定义」、「单独设置」；保存时不调用 `setMemberModel`（Review Focus 4：只改能力）。
  - `单独设置态`：点「单独设置」→ 选供应商与模型 → 保存调用 `setMemberModel(instanceId, { providerId, modelName, thinkingJson })`，**不调用** `updateDefinition`。
  - `恢复跟随`：已有覆盖 → 点「恢复跟随定义」→ 保存调用 `setMemberModel(instanceId, null)`。
  - `旧提示消失`：界面不再出现「模型为全局定义属性，修改对所有工作空间的同名智能体生效。」。
  - `待重启提示只在能力变更时出现`：只改模型、成员在线 → 不进待重启提示态。
  - `密钥区提示`：覆盖密钥归属与当前生效供应商不同 → 显示「已为 {A} 单独设置密钥；当前模型使用 {B}，该密钥不生效」；相同时显示「为 {A} 单独设置」。
  - `成员卡片`：显示生效模型名；有覆盖时带「单独设置」标记。
- [ ] **Step 2: 跑测试确认失败**。Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/MemberEditDialog.test.tsx src/components/agent/MembersPanel.test.tsx`。Expected: FAIL。
- [ ] **Step 3: 实现**；替换既有「全局定义属性」回归锁。
- [ ] **Step 4: 跑测试确认通过**。Expected: PASS。
- [ ] **Step 5: 双 typecheck + lint**。Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`。Expected: 退 0。
- [ ] **Step 6: 提交** `feat: 成员编辑弹窗的模型区写成员配置；成员卡片显示生效模型`

---

### Task 11: 渲染层——两级联动浮层

**Files:**
- Create: `renderer/src/components/im/ModelCascadePopover.tsx`、`ModelCascadePopover.test.tsx`
- Create: `renderer/src/lib/session-model-label.ts`、`session-model-label.test.ts`
- Modify: `renderer/src/stores/provider.store.ts`（如需缓存模型列表）

**Interfaces:**
- Produces:
  ```ts
  // lib/session-model-label.ts
  export type ModelLineState = { kind: 'temp'; modelName: string } | { kind: 'follow'; modelName: string } | { kind: 'unconfigured' };
  export function modelLineState(sessionModel: { modelName: string } | null | undefined, configuredModel: { modelName: string } | null | undefined): ModelLineState;
  // ModelCascadePopover
  interface Props {
    anchorEl: HTMLElement;                 // 定位锚
    align: 'left' | 'right';               // 右缘对齐时向左展开
    current: { providerId: string; modelName: string } | null;
    resetLabel: string;                     // 例「恢复默认（跟随配置 glm-4.7）」
    resetDisabled: boolean;
    onSelect(model: { providerId: string; modelName: string }): void;
    onReset?: () => void;
    onClose(): void;
  }
  ```
  数据经 `ipc.provider.list()` 与 `ipc.provider.listModels(providerId)`，只列已启用的对话模型（复用 `filterChatModels` / `isChatKind`）；多模态取 `effectiveVision`。经 portal 挂载（照 `ui/Dialog` 的 `createPortal`）。定值取设计 §10。

- [ ] **Step 1: 写失败测试**：
  - `modelLineState 三态`：有临时 → `temp`；无临时有配置 → `follow`；都没有 → `unconfigured`。
  - `默认展开当前供应商`：`current` 属于「智谱 GLM」→ 打开时右栏是它的模型、当前模型带勾。
  - `划过切换右栏`：鼠标进入「OpenAI」行约 100ms 后右栏换成 OpenAI 的模型（用假定时器）。
  - `点击供应商立即切换`：延迟未到就点击 → 立即切换（不被延迟吞掉）。
  - `键盘`：↓ 移到下一个供应商；→ 焦点进入右栏首个模型；Enter 触发 `onSelect`；Esc 调用 `onClose`。
  - `多模态标记`：`effectiveVision: true` 的模型行有「多模态」文字与眼睛图标；false 的没有。
  - `空态`（Review Focus 3）：供应商没有已启用的对话模型 → 右栏显示「该供应商暂无可用的对话模型」。
  - `恢复默认置灰`：`resetDisabled` 时不可点。
- [ ] **Step 2: 跑测试确认失败**。Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/ModelCascadePopover.test.tsx src/lib/session-model-label.test.ts`。Expected: FAIL。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 跑测试确认通过**。Expected: PASS。
- [ ] **Step 5: 双 typecheck + lint**。Expected: 退 0。
- [ ] **Step 6: 提交** `feat: 两级联动的模型选择浮层——划过即切换、多模态标记、键盘与点击退路`

---

### Task 12: 渲染层——会话头部入口、同步弹窗、会话成员面板

**Files:**
- Create: `renderer/src/components/im/SessionModelChip.tsx`、`SessionModelChip.test.tsx`
- Create: `renderer/src/components/im/SyncModelDialog.tsx`、`SyncModelDialog.test.tsx`
- Modify: `renderer/src/components/im/MembersPanel.tsx`、`MembersPanel.test.tsx`
- Modify: `renderer/src/components/layout/MiddlePanel.tsx:206-240`
- Modify: `renderer/src/stores/session.store.ts`、`session.store.test.ts`
- Modify: `renderer/src/ipc/types.d.ts`（任务 8 已加类型，这里核对）

**Interfaces:**
- Consumes: 任务 4 的 `SessionMemberInfo` 新字段；任务 8 的 `ipc.session.setModelOverride`；任务 11 的 `ModelCascadePopover` / `modelLineState`。
- Produces: `useSessionStore.setModelOverride(sessionId, instanceIds, model)`（调用 IPC 后用返回值更新 `members`）。

- [ ] **Step 1: 写失败测试**：
  - `芯片三态`：未切换显示配置模型名；临时显示模型名 +「临时」+ ✕；成员未配置模型显示「未配置」。类名契约：`max-w-[220px]`、模型名带 `truncate`、图标 `shrink-0`（Review Focus 1）。
  - `单人会话选择即生效`：选模型 → 调用 `setModelOverride(sessionId, [member], model)`；不弹窗。
  - `多成员会话先切主智能体再弹窗`：选模型 → 先以 `[leader]` 调用；弹窗出现，正文含「已为主智能体 Momo 切换为 gpt-5.2」。
  - `同步弹窗两分支`：「同步到全部」→ 以其余成员 id 调用；「仅主智能体」与 Esc → 不再调用。
  - `✕ 恢复默认`：以 `[member]` + `null` 调用。
  - `只在普通会话渲染`：`kind === 'task_execution'` 或只读会话不渲染芯片。
  - `成员面板`：宽 288（`w-72`）；每行第二行——有临时显示模型名 +「临时」，否则「跟随配置 + 模型名」，未配置显示「未配置」；底部「N 个成员临时切换」+「全部恢复默认」，点击以全部成员 id + `null` 调用。
  - `成员行单独切换`：点某行 → 浮层右缘对齐、向左展开 → 选择后只对该成员调用。
  - `徽标文案`：「主智能体」+ `Crown`；现有 2 条「Leader」断言改写。
- [ ] **Step 2: 跑测试确认失败**。Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/SessionModelChip.test.tsx src/components/im/SyncModelDialog.test.tsx src/components/im/MembersPanel.test.tsx src/components/layout/MiddlePanel.test.tsx`。Expected: FAIL。
- [ ] **Step 3: 实现**；定值逐项取设计 §10。
- [ ] **Step 4: 跑测试确认通过**。Expected: PASS。
- [ ] **Step 5: 双 typecheck + lint**。Expected: 退 0。
- [ ] **Step 6: 提交** `feat: 会话头部模型入口、同步弹窗与会话成员面板的单成员换模型`

---

### Task 13: 收尾——全量门禁、矩阵回填、文档

**Files:**
- Modify: `.omo/feature-matrices/2026-12-15-member-session-model-override.md`（W5 回填自动化证据）
- Modify: `docs/specs/2026-12-15-member-session-model-override-design.md`（附录 C：实施期修订）
- Modify: `docs/plans/2026-12-16-member-session-model-override.md`（文末执行期核对）
- Modify: `AGENTS.md`（「项目概述」加一条、「架构关键点」加一条、「关键文档」加两行）
- Modify: `electron/src/main/agent/runner-lookup-lock.test.ts` 不动；若任务 5 的直读锁与它并列，在 `AGENTS.md` 陷阱表补一行

- [ ] **Step 1: 构建 electron 产物**（fork 级用例依赖）。Run: `cd electron && npx pnpm@9.0.0 build`。Expected: 退 0。
- [ ] **Step 2: 类型与规范**。Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`。Expected: 退 0。
- [ ] **Step 3: electron 全量**。Run: `cd electron && node scripts/test.mjs`。Expected: 全绿；记录「文件数 / 用例数」与基线的差。
- [ ] **Step 4: renderer 全量**。Run: `cd renderer && npx pnpm@9.0.0 vitest run`。Expected: 全绿；记录差值。
- [ ] **Step 5: 矩阵 W5 回填**：每格填测试名或「待真机验收」。
- [ ] **Step 6: 文档**：设计附录 C 记实施期修订（裁定编号 R-P1 起）；计划文末记执行期核对；`AGENTS.md` 三处按既有条目的写法补（要点见设计「取舍一句话」）。
- [ ] **Step 7: 提交** `docs: 成员级模型配置与会话临时模型——矩阵回填、实施期修订与仓库指南`

## 自查记录

- 设计覆盖：§4（任务 1）、§5.1–5.2（2）、§5.3 十七行（原清单十八处，设计时把「记忆提取」与「会话命名」并成一行；3–9）、§5.4（3、4、10）、§6（6）、§7（7、8、10、12）、§8（4、8）、§9（10–12）、§10（11、12）、§11（9）、§12（5、8）、§13（1、全任务的旧载荷零变化锁）、§14（各任务）、§15（文档）。
- Review Focus 五条各有所属任务的测试。
- 类型一致：`MemberModelRef` / `ResolvedModel` / `TurnModelOverride` / `writeMemberModelOverride` / `setModelOverride` 在各任务间名称一致。

## 执行期核对（2026-12-17 收尾追加）

事实来源：执行台账 `.superpowers/sdd/2026-12-16-member-session-model-override/progress.md`（控制者的裁定与延后项以它为准；下文只做摘要）。设计侧的实施期修订见设计附录 C（R-P1–R-P13）。

### 实际执行顺序

计划 1 → 2 → 3 → 4 …；实际 **1+2 → 4+3 → 5 → 6 → 7+8 → 9 → 10 → 11+12 → 13**。两处调整：

- **合并派单与合并评审**（Ruling 4，为省用量）：批次 = (1+2) (4+3) (5) (6) (7+8) (9) (10) (11+12) (13)，每批一个实现者、一个评审者，每任务仍各一个提交。
- **任务 4 先于任务 3**（Ruling 2）：任务 3 的渲染层调用点要传 `member.effectiveModel?.providerId`，而 `effectiveModel` 由任务 4 落。

执行期裁定（preflight）：`TurnModelOverride` 类型由任务 2 加进 `runtime-config.ts`、任务 6 只加 `TaskConfig.model?` 与解析器（Ruling 1）；`spawn-helpers.ts` 不得 import `member-model`——会话感知的供应商解析放主进程侧调用方（Ruling 6）；任务 5 的直读锁允许清单先含尚未改造的四个文件，任务 7 / 9 改造时移除（Ruling 3）。

### 各任务提交范围（以 `git log` 为准，BASE `f4929225`）

| 任务 | 提交 | 评审 |
|---|---|---|
| 1 迁移 097 | `34db4339`（本体）+ `9b57769d`（修复轮：回填子查询列名带表限定，R-P2） | 1 轮修复后通过 |
| 2 解析链 | `ccb64091`（本体）+ `90c466e4`（十字段必填、恒发流空闲超时，R-P1）+ `8564f49e` + `6c46f544` | 1 轮修复后通过 |
| （控制者） | `b60eb2c0` 设计文档同步 R-P1–R-P3 | — |
| 4 载荷带模型字段 | `8ff8e898` | 通过 |
| 3 密钥覆盖绑定供应商 | `6264b6eb` | 通过 |
| 5 成员级读取点 | `f2cc295a`（本体）+ `611cebf0`（直读锁注释与用例名改准） | 通过 |
| 6 会话临时模型按轮下发 | `8ee8643b`（本体）+ `646a43a7`（即时对话不上抛）+ `93f18036`（错误类挪到零依赖叶子） | 1 轮修复后通过 |
| 7 后台调用与智能体自改 | `d88197c7` | 1 轮修复后通过（与任务 8 共用修复轮 `58ba10ad`） |
| 8 写入 IPC 与提示行 | `f1ebedb2` | 同上 |
| 9 跨节点镜像 | `87b5d268`（本体）+ `a538d2ec`（自愈① 保留思维配置） | 通过 |
| 10 成员编辑弹窗与成员卡片 | `da176546`（本体）+ `dd4db029`（密钥文案全文扫描锁）+ `d92375f5`（成员卡片修复） | 通过 |
| 11 两级联动浮层 | `d7883982` | 通过（与任务 12 同批评审） |
| 12 会话头部入口、同步弹窗、会话成员面板 | `e7a343c7` + 修复轮 `7f5f2101`、`1fc55837`、`65108e5d`、`4b8892ea`（另有一轮 NEEDS_CONTEXT、无提交） | 五轮修复后复审 clean |
| 13 收尾 | `eda040d3`（矩阵回填、实施期修订与仓库指南）+ `d718ec2a`（更正收尾门禁里那条失败的定性）——两个 `docs:` 提交；其后另有整分支终审的修复波（提交见文末「终审分诊结论」） | — |

### 与计划的出入

- **Task 1+2**：`TurnModelOverride` 十字段全必填、`streamIdleTimeoutMs` 恒发实际供应商的有效值（R-P1）；迁移回填子查询列名带表限定（R-P2）；叶子依赖面与计划写的不一样（R-P3）。实现者五处自定口径经评审接受：成员配置在场 = 两列皆非空；成员行不存在抛人话；叶子锁带正向允许清单；`ResolvedModel extends MemberModelRef`；迁移测试夹具照 089 / 094 / 096 的存量升级先例。
- **Task 5**：直读锁的允许清单比计划列的多（`spawn-helpers.ts`、`ipc.handlers.ts`、`provider-crud.ts`、`resource-ops.ts`、`agent-queries.ts`），SQL 投影另按文件登记；`COALESCE` 从全局豁免改为按文件登记、逐列 `COALESCE` 算直读（任务 6 统一半截行口径后）。
- **Task 6**：`isBlockedForResume` 不做会话感知（R-P4）；读库抛错 fail-open（R-P5）；名额 / 视觉位漂移记已知限制（R-P6）；**计划漏了一条**——即时对话回合的临时模型不可用时 `agent-runner` 合成失败气泡后仍上抛到 `session:send`，会多落一条「发送失败」并恢复草稿：类型化错误 + `routeUserChat` 收口（`646a43a7`）；错误类挪到零依赖叶子（Ruling 14——不给 `router-service → agent-runner` 添直接值引用；静态值依赖本就是 `router-service → … → agent-runner` 单向，算上函数体内的动态 `import()` 两者同处既有的大环）。`resolveDispatchProviderId` 删除（零调用点），判据收成一份 SQL 常量；库口径排除集合改为全供应商的闸门在跑集合。
- **Task 7+8**：`describe_agent` 要拿会话——给 `resource-op` 线协议加可选 `sessionId`，多改 `resource-ops-bridge.ts` / `tools/resource-tools.ts` 两个文件（R-P7）；空会话不落提示行（R-P7）；`update_agent_profile` 不能清除成员配置（R-P8）；**计划漏了确认卡**——`buildConfirmPayload` 对 `updateProfile` 恒标「定义级」，把只带 `model` 的影响面说大（Ruling 16，主进程载荷与 `AgentOpConfirmCard` 一并修）；直读锁 `resource-ops.ts` 条目保留为「定义层合法消费面」（Ruling 18）。
- **Task 9**：追加一个修复——重镜像复用既有定义时自愈① 把 `thinking_json` 清成 NULL（main 既有缺陷，顺手修，`a538d2ec`）。闭包事实与派单预期相反（算上函数体内动态 `import()` 的口径：`mirror-applier` 在解析链闭包内、`snapshot-builder` 不在；只看静态值导入则两者都不在），镜像侧读 `rowToMember` 投影的 `effectiveModel`。
- **Task 10**：成员密钥设置的界面入口不存在（R-P9，不恢复）；标记改右缘绝对定位（Ruling 23）；追加成员卡片修复——悬停操作行常驻占位把模型名挤成 0–4px（main 既有 K6，Ruling 24，`d92375f5`）。
- **Task 11+12**：五轮修复（Ruling 25 → 28 → 29 → 30 → 31，逐轮取代）——头部芯片窄列溢出（R-P10，**待负责人在预览门禁确认**）、浮层落点与预览不一致（R-P11）、同步弹窗排除不可用成员（Ruling 27），以及评审跟进小项（系统行重拉尾部防抖、0 成员时「全部恢复默认」禁用、成员清单归属守卫、浮层关闭还焦点 + Esc `stopPropagation`、变异证明补漏）。`ModelCascadePopover` 的 Props 与计划一致（可达性与定位都在组件内部实现，没有新增入参）；计划外新增 `useModelOverride.ts`（切换 / 恢复的失败文案与在途状态的唯一出处，芯片与成员面板共用）。
- **Task 13 追加项**（台账）：K4 `manage-agent/SKILL.md` 的过时生效时机说明改准；`agent/turn-model-unavailable-error.ts` 头注改准。
- **分支本身**：worktree 起初是游离 HEAD、分支不存在，批次 (1+2) 期间 `git switch -c feat/member-session-model-override` 补建，此前提交全部保留。

### 延后项（各任务评审当时的记录；终审分诊见本节末「终审分诊结论」，以它为准；编号沿用台账）

下面各条是各任务评审当时记下的原始条目，**保留原貌**、只在已被终审修复波处理的条目末尾加了标注；一条里哪些已处理、哪些仍是「合入后另行立项 / 不成立」，以本节末的分诊结论为准。

**既有问题、本分支不处理**

- K1（收尾更正定性：**不是 main 的缺陷**）：`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…` 只在深路径的检出里失败——实现把 stderr 摘要截到 200 字符（`STDERR_SUMMARY_MAX_CHARS`），本 worktree 的 Electron 二进制路径有 190 字符，`bad option` 被截成 `bad opti`；主检出的路径 142 字符，断言落在截断点之前（按字符串算术推算，未在主检出实测）。台账把它记为「main 既有」是因为基线也在本 worktree 取数。这是测试对检出路径长度的脆弱依赖（用例注释「只断言截断点之前一定在的部分」在深路径下不成立），本分支不修，另行处理。
- K2：**已在本分支修最小修法**（终审修复波，Ruling 37 取代 Ruling 10）——`agent:addMember` / `agent:start` 的模板兜底把全局默认模型回写定义之后，现在用带上回写值的有效定义拉起（`ipc.handlers.ts` 的 `agent:addMember` handler `:187-206`、`agent:start` handler `:569-585`；此前必抛「未配置 modelProviderId」，抛点 `spawn-helpers.ts:480-482`，成员行却已插入、要再点一次启动）。带语义变化的版本（兜底改写成员覆盖而不是定义）另行立项。
- K3：`src/main` 值导入图里有 4 个既有环（42 / 8 / 3 / 2 个模块）；本分支只保证不新增直接环边。是否立通用的环检测锁、既有环怎么拆，请负责人裁定。
- `resource_list` 的 `modelConfigured` 在「定义无模型、成员单独配置了」时为 false，智能体可能误判——另行立项（需产品判断）。
- 会话头部约 540px 以下仍溢出（240px `shrink-0` 的团队胶囊与定宽工具区）——另行立项。

**评审 Minor（未在本分支处理）**

- Task 1+2：契约用例 `llmApiKey` 一项同义反复；叶子锁不分仅类型 import、抓不到 `require`。
- Task 4+3：`getSessionMembersInfo` 每成员多 1–2 次点查（Ruling 9：留到终审与真机验收，出现可感知回退再立项批量读）；「行 → 模型」映射在 `member-model.ts` 与 `agent-queries.ts` 各一份（台账建议收尾合并——本任务不改产品代码，交终审裁定）；`addMember` 先插行后校验供应商（当前不可达）；`rowToMember` 守卫只查 `def_*` 三列；契约用例的 `check` 只跑三种输入；`agent.store.test.ts:252/:257` 注释与夹具对调（**最后一条已在终审修复波改准**）。
- Task 5：直读锁盲区（`def!.x`、解构、`defs[0].modelName`、SQL 只读 `d.model_name` / `d.thinking_json`）；顾虑①的副作用缺用例；`agent:addMember` / `agent:enablePreset` 套解析链后 `ipc.handlers.ts` 可移出清单；`buildSpawnOpts` 的 JSDoc 没写「def 须是有效定义」（**已在终审修复波补上**）、调用方现状枚举改为指向锁的过渡条目；一个任务两个提交；`provider-crud.ts` 的清单注记不准确。
- Task 6：`turn-model-override.test.ts` 近 1400 行七个 suite，建议把 fork 契约与闸门拆到各自模块名下；续跑轮不可用（`task/resume.ts:524-529` 回滚文案）无用例；派发轮启动失败后名额归还没显式断言；`agent-runner.ts:476` 缩进多两格（纯外观）。
- Task 7+8：`deleteProvider` 清点 O(n²)、每次调用都动态 import `im/session-ops`、`sessionTitle` 无消费方（**O(n²) 与 `sessionTitle` 已在终审修复波处理**：清点先按会话分组、去掉无消费方的查询；每次调用的动态 import 留待另行立项）；压缩摘要用的 `resolveTurnLlm` 三层都无模型时静默返回 null（**已在终审修复波补 warn**；`resolveSessionLlm` 本就有 warn）；`isDelegationTrackingSession` 两份实现；`thinkingJson` 形状守卫两份包装；`opUpdateProfile` 定义写入与成员写入不在同一事务（实际不可达）；成员目标的确认卡不带生效时机说明（产品取舍，已知）。
- Task 9：`hub/snapshot-model-binding.ts:32-33` 头注释过期（**已在终审修复波改准**）；链③的闸把「定义绑到已删 provider」也算「已有模型」；快照绑定与目标定义同供应商同模型时仍写成员覆盖（**已在终审修复波处理**：不写、成员跟随定义，设计 R-P13）；自愈①对未绑定的既有定义 `modelName` 仍取 YAML 值；两条改写断言的用例标题未注明「成员级」；「成员加入失败 → 不配平」无用例；缩进与测试文件长度。
- Task 10：空模型名口径三处不一（新组件已沿用「空串也算未配置」，卡片与跟随态仍是 `??`）（**已在终审修复波处理**：三处都走 `session-model-label.ts` 的 `modelLabelOf`）；同一行网格可能混排单行卡与两行卡（**验收清单场景 ⑪**）；绑定的模型不在候选里时空下拉能保存；模型换走再换回后思维档位不恢复；提示上的 `role="alert"` 可改 `status`；测试手抄 Badge 基类字面量；模型 + 能力同时改且成员在线时仍进待重启提示（文案对模型不准确）；九档长页比法里两列宽卡 6–15 像素差落在未改动的卡片头部（真实 App 截图验收时核）。（「两处用例缺口」已在任务 10 评审 #6 补上，不再列。）
- Task 11+12（评审）：`ModelCascadePopover.tsx` 约 555 行建议拆分；Tab 不圈在浮层内。
- Task 11+12（定点复审）：**① 模型名窄于 40px 时芯片被轨道下限撑宽**——**已在终审修复波处理**（Ruling 41：下限降到 16px，实测见设计 §10）；**② 焦点归还会抢走发起器的焦点**——**已处理**（Ruling 39）；**③ Esc 监听挂在 `window` 冒泡阶段，`stopPropagation` 拦不住同在 `window` 的监听——代码注释与用例标题说过头**——**已改准**；**④ `session.store.ts:956-969` JSDoc 错位**——**已挪正**；⑤ 范围外：`im/MembersPanel.tsx:43-44`、`:72` 的 `openInstanceId` / `anchorEl` 不随会话切换复位（修前就有）——**不成立**（成员面板随会话切换整体卸载，终审 B）。另：提交 `1fc55837` 标 `test:` 但含生产代码删减（不改写历史，终审知悉）。
- **K7（不在本分支修，另行立项；Ruling 40 取代「终审修复波候选」）**：列宽紧张时右侧工具按钮文字折成两行（「工具上 / 限」「导 / 出」）——既有问题（评审 Minor 记过「680px 起」），本特性把阈值推高了（720px 有待办时也出现）。原修法候选「`RoomToolBudgetBadge` 与 `ExportChatButton` 的触发按钮加 `shrink-0 whitespace-nowrap`」**不可用**——终审 B 真实构建 CSS 实测：溢出起点从 560 / 600px 推到 640 / 680px，最窄处「任务 / 在途」被推出 109–143px、点不到，正好抵消芯片收缩想保的东西。方向是「标签整体换到图标下方」或「窄时只留图标」，硬约束是工具不被推出头部。验收时按已知项看待（验收清单场景 ⑩）。
- **K8（main 既有、不在本分支修；验收缺陷修复波第 2 轮的任务评审 Minor 2 记入，2026-12-18 读码核对）**：几条改写**定义模型**的写入路径，不重配置在线实例、不广播会话列表（或只做其一）——生效模型的三个常规写入点（设计 R-P14）与模板兜底回写（R-P14 ⑤ ⑦）之外的口子。四条路径：
  1. **预设重复启用**：`agent/preset.ts` 的 `enablePresetDef` 对已启用的定义走 `updateAgentDefinition` 写入模型三字段；调用方是 `agent:enablePreset`（`enablePresetWithJoin`）与引导 `onboarding/plan-applier.ts:76-80`（经 `enablePresetDef` 改写的是**全局**定义，不只是新工作空间的）。不重配置、不广播。
  2. **marketplace 重装**：`marketplace/installer.ts` 的 `registerInstalledPackage` 同 slug 同来源复用 id 后 `saveAgentDefinition` 覆盖模型列（`parseAgentManifest` 给的 `modelProviderId` 是 null）；`reconfigureAfterPackageInstall` 只对 skill / mcp 包触发（注释的前提「agent 包不改变既有成员的 AGENT_CONFIG」在重装覆盖同 id 定义时不成立）。不重配置、不广播。
  3. **插件安装 / 重装**：`plugin/installer.ts` 的 `activateDeclarativeComponents` → `registerPluginAgents`（`resolveModelBinding`：① 既有显式配置原样保留、② 从未绑定的套全局默认模型）→ `releasePluginAgents`。**有广播**（`releasePluginAgents` 里那次），**不逐成员重配置**。
  4. **插件重载**：`plugin/reload.ts` 的 `reloadPlugin` → `rebuildAffectedRuntimes` → `rebuildWorkspaceRuntimes`（不传 `pluginAgents`）。**逐成员重配置**（阶段二），**不广播**。（第 1 轮实现报告把「插件重载也不重配置」写错了——重载链逐成员重配置，缺的只是广播；矩阵 D-10 已改准。）

  修复波之后的实际影响：模型本身不会用错——每轮的 `task-config.model` 现读三层取值，三层皆空时回合以明确错误收尾（设计 §15 的行为变化）；留下的是**运行时底座不随定义换**（只影响兜底）与**界面不刷新**（头部芯片与成员面板第二行停在旧值，直到切会话 / 打开浮层 / 来系统行）。方向：这几处写后接既有的 `reconfigureRunningInstancesByDefinition(def.id)` 与 `broadcastSessionListChanged()`，另立项。
- **K9（main 既有、不在本分支修；回归验收 D1 记入，2026-12-18）**：成员编辑弹窗里改能力（`agent:setMemberDeltas`）对在线成员仍走「已保存。该智能体正在运行，需重启才能生效」的提示（稍后 / 立即重启），**不触发任何池内重配置**——选「稍后」则下一轮仍是旧配置。基线上该提示的条件是「模型或能力有变化且成员在线」，本分支只把「模型」从条件里拿掉（改模型走池内重配置，Ruling 16）；能力这一半与「改配置不停机」的总原则（2026-12-02 设计）不一致，另行立项候选。证据：`.omo/qa-reports/2026-12-18-member-session-model-override-regression/report.md` 的 D1 与其 `evidence/22-r5b-*`、`evidence/38-r8b-restart-prompt.a11y.txt`。
- 收尾自查发现：`agent/member-model-store.ts:13` 头注说 `resource-ops` 在解析链闭包内，而 `resource-ops.ts:16` 说不在——按 TypeScript 编译器 API 算静态值导入闭包（241 文件）后者为准，前一句过时。（**已在终审修复波改准**：注明是「含函数体内动态 import 的宽口径」。）

**待负责人执行**

- 真机验收（`momo-acceptance`，隔离实例）：**已由控制者派验收子代理做过两轮**——首轮 2026-12-17 / 18 照文末「验收清单」执行（pass 22 / 总 27，报告 `.omo/qa-reports/2026-12-17-member-session-model-override/report.md`；n-a 两点：场景 ⑤ 的近似口径、只读会话芯片以自动化证据为准），查出的 D1 / D2 / D3 在验收缺陷修复波修掉（设计附录 C R-P14；5 轮，报告在 `.superpowers/sdd/2026-12-16-member-session-model-override/acceptance-fix-report.md`）；回归验收 2026-12-18 pass 10 / 总 10（报告 `.omo/qa-reports/2026-12-18-member-session-model-override-regression/report.md`）。修复波之后的收尾全量门禁（在 `59ea3fda` 上取数，2026-12-18；产品代码自 `c2027fae` 起未变）：build / typecheck / lint 退 0；electron 796 文件 / 9344 用例〔唯一失败是 K1〕、renderer 316 文件 / 5243 用例全绿。负责人仍可照清单亲自走一遍（尤其场景 ⑫ 的预览门禁裁定）。
- R-P10 头部芯片收缩方案的预览门禁确认（含 Ruling 41 的 16px 轨道下限）——验收清单场景 ⑫。
- 真实双节点镜像与 Windows 真机。

### 终审分诊结论（2026-12-17，三份整分支终审 A 主进程 / B 渲染层 / C 文档）

三份终审的结论均为「修复后可合入」、无 Critical。发现合成一次修复波处理（清单 `final-fix-wave-findings.md`、报告 `final-fix-wave-report.md`，均在本计划的 `.superpowers/sdd/` 目录里）。上面各条的去向：

**已在终审修复波处理**

| 发现 | 处理 | 提交 |
|---|---|---|
| A Important #1：镜像链①②与目标定义同模型时仍写覆盖（定义的思维配置失效） | 选中的供应商与模型就是目标定义已有的 → 不写、成员跟随定义（设计 R-P13） | `bf7e600d` |
| A Important #2 = K2：模板兜底回写后仍用旧 `def` 拉起 | 兜底回写后用带上回写值的有效定义拉起（最小修法） | `7975e81c` |
| B Important #1：空会话上删供应商后芯片与成员面板停在旧值 | `deleteProvider` 清掉临时行后广播一次 `session:listChanged`（Ruling 38）；顺手：清点先按会话分组、删掉无消费方的 `sessionTitle` | `f70247ad` |
| B Important #2：浮层关闭时抢走发起器的焦点 | 只在焦点仍在浮层内或落在 body 上时才还给触发件（Ruling 39） | `57917c8d` |
| B Minor #1 = 定点复审 ①：模型名窄于 40px 时芯片被撑宽 | 轨道下限 40px → 16px（Ruling 41），真实构建 CSS 重测 | `4ba5d574` |
| A Minor #4：压缩摘要无模型时静默 | 补 warn | `f9deb6bd` |
| A Minor #5 / #10、任务 9 #1：注释过期或不准 | `buildSpawnOpts` JSDoc、快照成员段注释、闭包口径、task-config 五个调用方 | `90bcec8d` |
| A Minor #6：直读锁没登记模型名投影 | 投影写法两列都计次，模型名投影改成逐列 `COALESCE` 即红 | `5cebd44b` |
| B Minor #2：成员卡片 / 编辑弹窗的空串模型名渲染成空白、常量两份 | 走单点 `modelLabelOf`，常量只留 lib 一份 | `08e0c13f` |
| B Minor #3：`TEMP_TAG_CLASS` 两份 | 收成一份导出 | `d8ca09a3` |
| B Minor #4：`MembersPanel.test.tsx` 的间谍未还原 | `afterEach` 还原 | `0d18700b` |
| B Minor #5：芯片主体按钮没有可访问名 | 补 `aria-label` | `e13a091a` |
| 定点复审 #3：Esc 注释与用例标题说过头 | 改准（行为不变） | `f8dba6c8` |
| 定点复审 #4：`session.store.ts` JSDoc 错位 | 常量连同注释挪到函数注释之前 | `1ee02c4c` |
| 任务 4+3 评审 #7：`agent.store.test.ts` 注释与夹具对调 | 改准 | `6ad21b44` |
| C Important #1–#4 与 Minor 12 条 | K7 改为另行立项；验收清单落本文末；矩阵 W4 第 8 条改指清单；数字 / 行号 / 措辞改准；R-P12 定稿 | 文档提交（见 `git log`） |

**不成立**

- 定点复审 ⑤：`im/MembersPanel.tsx` 的 `openInstanceId` / `anchorEl` 不随会话切换复位——成员面板随会话切换整体卸载（终审 B）。
- 终审 A 清点为「已落实」的项不再列。

**合入后另行立项 / 补测 / 需产品判断**（不在本分支做）

- 主进程：`agent:setMemberModel` 重配置失败对界面不可见；`setMemberApiKeyOverride` 的 `providerId` 可由主进程自解；`addMember` 先插行后校验（不可达）；`resource_list.modelConfigured` 只看定义（需产品判断）；续跑轮不可用 / 派发轮名额归还 / 成员加入失败不配平三条用例（合入后补）；`isDelegationTrackingSession` 与「行 → 模型」映射收拢；`session_model_overrides.thinking_json` 恒 NULL；`deleteProvider` 每次调用都动态 import `im/session-ops`；测试文件拆分；K2 带语义变化的版本（兜底改写成员覆盖）。
- 渲染层：K7（工具按钮折行，方向见上）；约 540px 以下溢出（团队胶囊）；`Dialog` 原子件的焦点归还与 Tab 圈（浮层不圈 Tab、`SyncModelDialog` 关闭后焦点落到 body）；`loadMembers` 过期回包守卫（既有竞态）；0 个临时时「全部恢复默认」仍可点；成员目标确认卡不带生效时机；模型 + 能力同改时的待重启文案；绑定模型不在候选时空下拉能保存；`role="alert"`；预览 CSS 补充定值登记进设计 §10。
- 既有、与本分支无关：K1（`win-process-view` 断言对检出路径长度的脆弱依赖，要修的是断言）；K3（`src/main` 既有的环，是否立环检测锁由负责人定）；`task/dispatcher.ts:135` 未接线的 `executeTask` 调用点。

### 验收缺陷修复波（2026-12-18，隔离真机验收 D1 / D2 / D3）

隔离真机验收报告 `.omo/qa-reports/2026-12-17-member-session-model-override/report.md`（T8 / T23 / T26 三条 fail，对应缺陷 D1 / D2 / D3）；任务书与实现报告在本计划的 `.superpowers/sdd/` 目录里（`acceptance-fix-brief.md` / `acceptance-fix-report.md`，证据在同目录 `acceptance-fix-evidence/`）。设计依据是附录 C **R-P14**，已知限制见设计 §15 末段（条数以那里为准，现一条）。

| 缺陷 | 处理 | 提交 |
|---|---|---|
| D1（P2）：未配置成员 + 会话临时模型，运行时不在位时发不出消息——拉起链只认「成员配置 ?? 定义」，而未配置成员开机不初始化 | 拉起链会话感知（`buildMemberRuntimeOpts` 收 `opts.sessionId`，`RouterService.pullUpRunner` 的四个自动拉起点与 `task/resume.ts` 透传会话 id）+ 回合起点失败关闭（成员在、三层皆空 → 以明确错误收尾，不静默用运行时里残留的旧底座） | `53ec5c18` |
| D2（P3）：拉起失败气泡标题写死「模型服务不可用（供应商已删除或密钥丢失）」 | 两处「未配置 modelProviderId」抛点改抛零依赖叶子 `ModelNotConfiguredError`（message 逐字不变），`writeSpawnFailureBubble` 按类型换标题 | `53ec5c18` |
| D3（P3）：成员配置在别处被改后，激活会话的头部芯片停在旧值 | 三个生效模型写入点（`agent:setMemberModel` / `agent:updateDefinition` 带模型字段 / `update_profile`）写后广播既有的 `session:listChanged`，渲染层零改动 | `9822ddba` |
| 第 1 轮（控制者裁定 1 / 2，2026-12-18）：裁定 1 = 失败关闭保持「`resolveTurnModel` 回 null **且成员行在**」的口径，无改动；裁定 2 = 模板兜底回写之后的底座残留不留成已知限制 | `agent:addMember` / `agent:start` 的模板兜底把全局默认模型回写进定义之后，fire-and-forget 调既有的 `reconfigureRunningInstancesByDefinition(def.id)` 对该定义的全部在线实例池内重配置（不排除任何实例；失败只 `logger.warn`，handler 不报错不回滚；只在确实发生了兜底回写的分支里做）。次序：`agent:addMember` 发起在插成员行之前——候选清单在调用那一刻同步取定，新成员的行还不存在、不在候选里，既不跟自己随后的拉起抢同一个作用域键，也不会被白重配置一遍；`agent:start` 的被启动成员若已有池（靠临时模型拉起的那种），`startAgentRuntime` 对它是 no-op、不会换底座——它是在线成员、落在候选清单里，底座由这次重配置换掉。设计附录 C R-P14 ⑤ | `1bb934db` |
| 第 2 轮（任务评审 Minor 1–5、8；控制者裁定 46 / 47，2026-12-18）：裁定 46 = 池内重配置要到达靠会话临时模型拉起的池；裁定 47 = 模板兜底回写之后广播一次会话列表 | ⑥ **池内重配置到达靠临时模型拉起的池**（Minor 8 / 裁定 46）：`doReconfigureScope` 的常规重算抛 `ModelNotConfiguredError`、且该作用域已有配置时，以现有底座的模型为「钉住的模型」再算一次（`buildMemberRuntimeOpts(instanceId, teamId, { keepModel: { providerId, modelName } })`）——技能 / MCP / 钩子 / 成员能力的变更都能到达这类池，模型沿用底座的；成员或定义之后配上模型，下一次重配置的第一次重算就成功、底座换掉；两次都不成才走原有的 warn「运行时重配置失败（旧代际继续服务）」并如实返回失败。钉住用的供应商取 `AgentRuntimeOpts.modelProviderId`（新增的可选字段，主进程侧元数据、子进程不消费——opts 此前只带端点与模型名，同一端点可以有多家供应商）。⑦ **兜底回写之后广播一次会话列表**（Minor 1 / 裁定 47）：`agent:addMember` / `agent:start` 的兜底分支回写之后各 `broadcastSessionListChanged()` 一次（`agent:start` 的被启动成员自己就从「未配置」变成默认模型、可能正在激活会话里）；定义本来就有模型、或成员自己有配置的分支不广播。同轮的小项：`agent:updateDefinition` 广播条件的 `modelName` 子句补鉴别力（Minor 3）；「被启动成员落在候选清单里」的前提改由注册表写 `last_running = 1` 来锁（Minor 4）；注释里的修复波日期改准为 2026-12-18（Minor 5）；K8 记入延后项、设计 §15 补一条行为变化（Minor 2） | `df947bd9`（裁定 46）、`f0a14084`（裁定 47 + Minor 3 / 4） |
| 第 3 轮（定点复审 Minor ①②③，2026-12-18）：注释、措辞、日志次序，不动行为 | ① `member-runtime-opts.ts` 头注里「重配置与开机初始化不带会话，照旧抛『未配置』」与紧随其后的「钉住的模型」一段自相矛盾——改准（开机初始化照旧抛；重配置不带会话，常规重算抛「未配置」时由 `doReconfigureScope` 以钉住的底座模型再算一次）。② 触发前提写窄了：走到钉住的不只是靠会话临时模型拉起的池，还有建模时成员 / 定义**曾有**模型、之后三层里都没有模型了的池（入口例子第 5 轮改准：成员配置恢复跟随而定义也没有模型——界面路径；marketplace 重装把定义模型置 null；清空定义的模型不是界面路径）——`runtime-registry.ts` 的 JSDoc、设计附录 C R-P14 ⑥、矩阵 L10、设计 §15 一并改准，并写明差别（后一种池钉住后底座的思维配置回落到模型级，只在解析链抛错、不带 `model` 派发〔R-P5〕时可观测；回合起点照旧失败关闭、密钥面与旧代际相同）。③ `doReconfigureScope` 里 info「沿用现有底座的模型」挪到「池仍在册」复核之后（与确实生效同点，内容不变），补一条锁 | `c2027fae`（③ + 锁）、文档提交见 `git log` |
| 第 4 轮（只加测试，2026-12-18）：补 R-P14 ⑥ 第二种触发情形的锁 | `pinned-model-reconfigure.test.ts` 补 ⑥a–⑥d（池在定义有模型时建的、定义模型被 marketplace 重装同款的 upsert 清掉 → 重配置走钉住；同一状态下的回合起点失败关闭、不用钉住的底座发请求；带会话临时模型的会话里请求按轮下发临时模型；成员配置恢复跟随而定义也没有模型 → 同样走钉住）；变异 8 种 | `3fd35f4e` |
| 第 5 轮（措辞改准，纯文档，2026-12-18）：定点复审指出第 3 轮新增的括注只列了定义侧的两种清法、没列成员侧的入口 | 第二种触发情形的入口按「界面上走不走得到」排：① 成员配置恢复跟随而定义也没有模型（成员编辑弹窗的「恢复跟随定义」，界面路径，⑥d）；② marketplace 重装把定义模型置 null（⑥a 用的同款写法）；③ 清空定义的模型不是界面路径（智能体配置弹窗要求非空、`updateAgentDefinition` 的入参类型不收 null）。`runtime-registry.ts` JSDoc、`member-runtime-opts.ts` 头注、测试文件头注与 ⑥ 段注释、设计 §15 与 R-P14 ⑥、`AGENTS.md`、矩阵 L10 一并改准 | 文档提交见 `git log` |

**与任务书的出入**（都是读码 / 跑既有套件之后定的，理由记在实现报告里）：

- 回合起点的失败关闭只针对「成员行在、三层皆空」。任务书写的是「`resolveTurnModel` 返回 null 即失败关闭」，但解析链对「成员行不存在」同样回 null——照字面落地会让 8 个既有测试文件的 54 条用例变红（`agent-runner` / `agent-runner-budget` / `resume` / `cycle-turn-start` / `shutdown-preserve` / `lifecycle-event-forwarding` / `exit-judgment-convergence` / `task-scope` 的夹具不经成员表构造 runner、或成员行在而定义没有模型）。新增解析链探针 `hasMemberRow` 把两种 null 分开；`tests/task/resume.test.ts` 与 `task-scope.test.ts` 的夹具是成员行在、定义没有模型，属失败关闭的范围——给定义补上模型（它们的续跑用例本就以「成员有可用模型」为前提）。
- `update_profile` 的广播在 `resource-ops-bridge` 里按 op 判（`updateProfile` 成功即发），不细分是否带 `model`——定义级字段（名称）同样会改会话成员清单上的显示名。
- `member-runtime-opts.ts` 的静态依赖是七个而不是任务书估的六个：留痕要用 `logger`（本就在原五个依赖的静态闭包里），错误类是零依赖叶子；`src/main` 的环边集合与修复前相同。
- `agent:updateDefinition` 带模型三字段任一时也接了广播（「定义模型的写入点逐个裁定」里属「同一机制顺带覆盖」）。
- 第 1 轮（裁定 2）与首版的两点不同：首版把「模板兜底回写后底座残留临时模型」记成了已知限制，裁定认为它与本波要堵的是同一类问题（清掉临时模型后静默用旧底座）、要补掉；首版的设计 §15 与矩阵 D-2 / D-3 两行据此改准。另：变异证明里「把重配置挪到回写之前」只让「调用时定义已回写」那条断言变红、真实换底座那条不变红——回写与发起重配置在同一个同步段里，`doReconfigureScope` 总在微任务里才读定义，所以这次序对真实路径没有可观测的差别，只有调用点的快照分得出来。
- 记一条读码时看到、没有改的事实：合成失败流的条件 `task.taskId === null && !task.dispatchContext` 里，后半个子条件对派发轮是冗余的（派发轮 `taskId` 恒非空）——保留作防御，所以「去掉它」这种变异没有用例会红。

**第 2 轮与任务书的出入**（读码 / 跑套件之后定的，理由记在实现报告的第 2 轮一节）：

- 钉住用的供应商取 `AgentRuntimeOpts.modelProviderId`（新增可选字段），不是按端点反查供应商：opts 只带 `modelName` / `modelBaseUrl` / `modelPlatform` / `llmApiKey`，而同一端点可以有多家供应商（各自的密钥），按端点反查会认错。任务书允许「字段名可按 `AgentRuntimeOpts` 实际携带的定」；这个字段随 `AGENT_CONFIG` 下发，子进程的 `parseConfig` 不读它（同 `instanceId` 的先例），没有键集契约测试受影响。
- `sessionId` 与 `keepModel` 同时给时**会话临时优先**、该会话没有临时行才落到 `keepModel`（实现者定）：会话临时是用户此刻为这个会话挑的模型，钉住只是兜底；生产里 `doReconfigureScope` 恒不带会话，这个优先级只在重算链的接口上成立，有锁（`unconfigured-member-pullup.test.ts`）。
- 变异证明首跑有三处是跑批计划自身的毛病、不是锁的问题，各补跑一遍（首跑的表原样保留）：G7「优先级反了」的变异体少一个闭合括号、没编译过（脚本记成「未红：匹配 0 条」）；G15「keepModel 被忽略」的目标里多列了「④ 调用形状」——它锁的是注册表侧的调用形状，重算链忽略 `keepModel` 时注册表照样调两次，本就不该红；H4「agent:start 无条件广播」让「② 兜底回写之后恰好一次」也变红（广播落到了回写之前）——如实列为目标。
- Minor 6（D2 气泡用例的 warn 打进测试输出）：`router-service.test.ts` 里没有任何 logger 相关处理 / 静音先例，按「没有先例就不动」不改。
- Minor 5 的日期改准有几处落在了 `fix:` 提交里（`df947bd9` 带着 `member-runtime-opts.ts` 头注的一处，`f0a14084` 带着 `ipc.handlers.ts` 的一处——后者的提交说明只写了测试文件）。都是注释，不改行为，不为此改写历史。

**修复波新增的已知限制**（设计 §15 末段，现一条）：开机不预热未配置成员（重启后它的首个带临时模型的回合含冷启动耗时）。另两条已先后补掉、不再列：「模板兜底回写不重配置该定义的其它在线成员（窄窗口里运行时底座残留临时模型）」——第 1 轮，裁定 2；「全量重配置的触发源每来一次，靠临时模型拉起来的池就 warn 一句『运行时重配置失败（旧代际继续服务）』」——第 2 轮，裁定 46（上表末行）。

**待负责人**：修复后的回归验收——文末「验收清单」场景 ⑦（新增第 3–5 步）与 ⑨-1 的新步骤；第 2 轮之后加看两处，已写进清单——⑦ 第 8 步（未配置成员靠临时模型在线时追加技能，下一轮生效；此前要等池回收）与 ⑨ 第 5 幕（模板兜底回写之后，头部的芯片不切会话就从「未配置」变成默认模型）。

## 验收清单（真机验收照此执行）

写给「明天来验收、没读过代码」的人。设计 §14 末段与消费面矩阵的「App 级验收」都指向这一节。

- **环境**：隔离实例（`momo-acceptance` 的做法，不碰你日常用的库）；两个工作空间 A / B；至少两家模型供应商、各有一个可用模型（下文以「智谱 / glm-4.7」与「OpenAI / gpt-5.2」为例，换成你手头的即可）；智能体页里至少一个成员**没有配置模型**。报告落 `.omo/qa-reports/<日期>-member-session-model/report.md`，截图放同目录。
- **入口速查**：会话头部的模型芯片在对象胶囊右侧；会话成员面板由输入框工具栏右端的「成员」按钮打开；成员编辑在智能体页成员卡片悬停后的「编辑」；供应商与并发上限在「设置 → 模型服务」。
- **Ruling 21**：成员编辑弹窗的模型区与成员卡片**没有过预览门禁**（已确认的预览只覆盖会话侧的切换界面），按设计文字落地——验收场景 ③ ⑥ ⑪ 请对照设计 §9.1 / §9.2 的文字，而不是对照预览截图。

| # | 场景 | 步骤 | 预期 | 要留的证据 |
|---|---|---|---|---|
| ① | 单人会话临时切换与恢复（芯片三态、提示行、新建会话不带） | 1. ⌘N 新建单人会话，发一条消息（让它不再是空会话）。<br>2. 看头部芯片。<br>3. 点芯片 → 浮层左栏划到另一家供应商 → 点一个模型。<br>4. 看消息流与芯片。<br>5. 点芯片上的 ✕。<br>6. ⌘N 再新建一个会话，看它的芯片；回到第一个会话再发一条消息。 | 2. 显示配置模型名，带下拉箭头，无「临时」。<br>3–4. 选完即生效，不弹窗、不重启；消息流多一条系统行「本会话模型：glm-4.7 → gpt-5.2（成员名）」；芯片变成「gpt-5.2」+「临时」+ ✕，没有下拉箭头。<br>5. 系统行「本会话模型已恢复默认（成员名）」；芯片回到配置模型名。<br>6. 新会话的芯片是它自己的配置模型（临时模型不带过去）；第一个会话回复正常。 | 三态芯片各一张（未切换 / 临时 / 恢复后）；两条系统行；新会话的芯片 |
| ② | 协作会话：只切主智能体 → 同步弹窗两分支 → 成员面板单独换人 → 全部恢复默认；徽标文案 | 1. ⌘N 多选 3 个成员建协作会话，指定主智能体，发一条消息。<br>2. 点头部芯片选一个别的模型 → 出现「同步到其他成员？」。<br>3. 点「仅主智能体」。<br>4. 再切一次，点「同步到全部」。<br>5. 点工具栏「成员」打开成员面板，点某个成员第二行的模型控件，在浮层里选另一个模型。<br>6. 点面板底部「全部恢复默认」。 | 2. 先只切了主智能体；弹窗写「已为主智能体 X 切换为 M。是否同步到其余 N 个成员？」并列出受影响成员。<br>3. 弹窗关闭，其余成员不变。<br>4. 其余**可用**成员的第二行都变成该模型 +「临时」；底部计数变成「N 个成员临时切换」。<br>面板里主智能体的徽标写「主智能体」（不是「Leader」）。<br>5. 只有那一个成员变了，别的不动。<br>6. 全部回到「跟随配置 + 模型名」，计数归零。 | 同步弹窗（两个按钮都看得见）；两分支之后与单独切换之后的成员面板；全部恢复后的面板与系统行 |
| ③ | 成员编辑弹窗：跟随 / 单独设置 / 恢复，**不影响另一个工作空间的同名智能体**（本特性的起点）；卡片显示生效模型与「单独设置」徽标 | 1. 工作空间 A、B 里各有同一个智能体的成员。<br>2. 在 A：智能体页 → 该成员卡片 → 悬停 →「编辑」→ 模型区点「单独设置」→ 选供应商与模型 → 保存。<br>3. 对比 A 与 B 的成员卡片。<br>4. 在 A 的会话里发一条消息。<br>5. 回到编辑弹窗点「恢复跟随定义」→ 保存。 | 2. 只改模型时保存后直接关闭、不提示重启。<br>3. A 的卡片显示新模型名 +「单独设置」徽标；**B 的卡片还是原来的模型、没有徽标**。<br>4. 下一轮回复就用新模型；成员在线也不会被重启（卡片仍是「运行中」）。<br>5. A 的卡片回到定义的模型、徽标消失。<br>已知项：模型 + 能力一起改且成员在线时会进「需重启」提示。 | A / B 两张卡片并排；编辑弹窗的跟随态与单独设置态；恢复后 |
| ④ | 重启应用后临时模型仍在 | 在 ① 里切到临时模型后彻底退出（⌘Q）→ 重新启动 → 打开该会话，再发一条消息。 | 芯片仍是「临时」态、模型名不变；成员面板第二行仍带「临时」；回复正常。 | 重启后的芯片与成员面板 |
| ⑤ | 存量会话升级后行为不变（本功能的起点场景） | 用升级前的数据目录启动新版本 → 逐个打开旧会话 → 发一条消息 → 点头部芯片看浮层里打勾的是哪个模型。 | 没有任何成员被单独设置、没有任何会话带「临时」；旧会话的芯片显示成员原来的模型；浮层里打勾的就是原模型；回复正常；设置里的供应商与默认模型原样。 | 旧会话列表与芯片；一条正常回复 |
| ⑥ | builtin 预设成员可单独设置模型 | 智能体页 → 预设 → 启用一个内置智能体并加入工作空间 → 卡片「编辑」→「单独设置」→ 选模型 → 保存 → 发一条消息。 | 允许保存（写的是这个成员的配置，不改预置定义）；卡片显示新模型 +「单独设置」；回复正常；在别的工作空间再加入同一个预置智能体，它用的仍是定义的模型。 | 编辑弹窗；卡片；另一工作空间的新成员卡片 |
| ⑦ | 未配置成员的芯片「未配置」→ 临时指定（含重启后这一幕与两条错误路径）；只读会话与任务执行会话不出芯片 | 1. 用没有配置模型的成员新建会话，看芯片。<br>2. 点芯片选一个模型，发一条消息。<br>3. **重启应用**（未配置成员开机不初始化运行时），回到该会话再发一条消息。<br>4. 点芯片上的 ✕ 恢复默认，再发一条消息。<br>5. 不指定临时模型，直接发一条消息。<br>6. 在看板跑一个任务，打开它的执行会话，看头部。<br>7.（有外派任务时）打开委派跟踪会话，看头部。<br>8. **（第 2 轮）在线时做一次与模型无关的配置变更**：回到第 3 步之后的状态（这个会话有临时模型、成员已被拉起）→ 走一条**会触发池内重配置**的路径——在智能体配置弹窗里改该定义的能力（取消勾选一个默认启用的工具）、安装 / 更新一个技能、更新供应商，或让智能体自改 `update_agent_capabilities` → 保存 → 回到会话发一条消息（能让模型调用被取消的那个工具最好）。**不要走成员编辑弹窗**：那里改能力（`agent:setMemberDeltas`）对在线成员仍是「需重启才能生效」、不触发池内重配置（main 既有，见延后项 K9）——回归验收实测原写法按字面走不到（`.omo/qa-reports/2026-12-18-member-session-model-override-regression/report.md` 的 D1）。 | 1. 芯片显示「未配置」，仍能点开浮层。<br>2. 选完即临时生效，芯片变临时态；发消息有回复（不再报「未配置模型」）。<br>3. 同样有回复——运行时不在位时，这一条消息会先按需拉起（比平时多一次冷启动的等待是预期的）；`main.log` 里有「成员未配置模型，按会话临时模型拉起运行时」一行。*（验收 D1：修复前重启后发不出消息，报「智能体未能启动：模型服务不可用…」。）*<br>4. 出错气泡：「该智能体没有配置模型，本轮未启动。请点会话头部的模型芯片为本次会话选择模型，或到智能体页编辑成员设置模型后重发。」——**不会**静默用刚才的临时模型回复。<br>5. 出错气泡标题：「智能体未能启动：该智能体没有配置模型。请点会话头部的模型芯片为本次会话选择模型，或到智能体页编辑成员设置模型后重发」；技术详情是主进程原话「agent 定义「…」未配置 modelProviderId，请到 Agent 库配置」。*（验收 D2：修复前标题是「模型服务不可用（供应商已删除或密钥丢失）」。）*<br>6. 执行会话的头部**没有**模型芯片。<br>7. 只读会话也没有；没有双节点环境做不了时，以自动化证据为准（`MiddlePanel.test.tsx`「只在普通会话渲染」）并在报告里注明。<br>8. 变更在下一轮生效（被取消的工具调用被拒）；`main.log` 里有一条「成员未配置模型，池内重配置沿用现有底座的模型」，**没有**「运行时重配置失败（旧代际继续服务）」。*（第 2 轮 / 裁定 46：修复前这类成员的池收不到任何池内重配置，要等池回收后才生效。）* | 「未配置」芯片；临时指定之后；重启后的回复与 `main.log` 里那一行；恢复默认后的出错气泡；不指定临时模型的出错气泡；执行会话的头部；变更后的回复（工具被拒）与 `main.log` 里那一行 |
| ⑧ | 空会话两幕：临时模型后换对象；临时模型 + 删供应商后回到会话 | **第一幕**：⌘N 新建单人会话、**不发消息** → 点芯片切一个模型 → 点头部对象胶囊换一个成员。<br>**第二幕**：再新建一个空会话 → 切到一个只被这个临时模型引用的供应商（下称 P2）上的模型 → 切到别的会话 → 设置 → 模型服务 → 删除 P2 → 回到刚才的空会话。 | 第一幕：空会话上切换**不落系统行**（它还是空会话，所以换对象不被拒）；被换出的成员的临时模型随换对象清掉，换入的成员没有临时。<br>第二幕：删除成功（不提示被引用）；空会话仍不落系统行；回到会话后芯片**立即**是配置模型、没有「临时」（不用点开浮层）；成员面板也不再显示临时。 | 换对象前后的头部；删除供应商；回到会话后的芯片与成员面板 |
| ⑨ | 主进程五幕 | 1. **在线成员改模型后的下一回合**：先打开与某成员的会话并保持激活 → 智能体页 →「编辑」→「单独设置」换模型 → 保存 → 回到会话页（**不点会话列表**）→ 发消息。<br>2. **临时模型下派发并撞并发上限**：设置 → 模型服务 → 把临时模型所在供应商的「并发上限」设为 1 → 在多成员会话里把主智能体临时切到该供应商的模型 → 让它同时派 3 个子任务（例：「同时让三位成员各写一段…」）。<br>3. **删一个只被会话临时模型引用的供应商**：在**有消息**的会话里把成员临时切到 P2 → 删除 P2。<br>4. **临时态会话跑 `/compact`**：输入 `/compact` 回车。<br>5. **（第 2 轮）模板兜底回写后的刷新**：用一个没有配置模型的成员（定义也没有模型；同场景 ⑦ 的那个）新建会话并**保持激活**（芯片「未配置」）→ 智能体页 → 该成员卡片：显示「运行中」就先点「停止」→ 再点「启动」→ 回到会话页看头部（**不点会话列表**）。 | 1. 成员不被重启（卡片保持「运行中」）；回到会话页时头部芯片**不切会话**就是新模型名（*验收 D3：修复前停在旧值、切一次会话才变*）；下一轮回复正常。<br>2. 第一个子任务立即开始，其余排队（不丢、不报错），前一个结束后排队的自动开始；测完把并发上限改回去。<br>3. 删除成功；会话落一条「本会话模型已恢复默认（成员名）」；芯片回到配置模型。<br>4. 压缩成功（出现压缩确认卡片），不报「未配置可用模型服务」。<br>5. 定义被回写为全局默认模型、成员启动；头部的芯片**不切会话**就从「未配置」变成默认模型名，成员面板第二行同步。*（第 2 轮 / 裁定 47：修复前停在「未配置」，切会话 / 打开浮层 / 来系统行才变。）* | 每幕前后截图；`main.log` 相关片段（标时间戳） |
| ⑩ | 视觉四条 | 1. **头部工具区**：窗口 1440 宽、展开左侧栏与右侧面板、选团队名很长的协作会话、有待办任务 → 看头部；再把会话列慢慢拉窄到约 900 / 720 / 680 / 620px。<br>2. **短名芯片间距**：看模型名很短的成员（如「o3」「gpt-5」）与未配置成员的芯片。<br>3. **长模型名顶到上限**：临时态 + 很长的模型名。<br>4. **空会话删供应商后回来**：在真实 App 上再做一遍 ⑧ 第二幕。 | 1. 芯片先让标题、标题到 0 后自己才收缩；「导出 / 任务 / 在途」始终留在头部里、能点到。列宽很紧时工具按钮文字折成两行是**已知项 K7**——记下你看到的折行起点，不算失败。<br>2. 芯片紧贴内容、两侧留白一致，没有被撑宽（「未配置」「gpt-5」与不加收缩时一样宽，「o3」最多宽约 1.4px）。<br>3. 芯片最宽 220px；模型名截断带省略号；「临时」与 ✕ 完整可见、能点；✕ 的悬停底色贴近右边框（约 1px）是已知偏差。<br>4. 同 ⑧。 | 各状态明 / 暗各一张；可对照 `task-11-12-evidence/task12-xin16-measure.md` 的数字 |
| ⑪ | 含默认成员与不可用成员的三列成员卡片布局（卡片高度是否不齐） | 智能体页 → 把窗口调到成员卡片排成三列的宽度（内容区约 900px）→ 成员里同时有「默认成员」（多一个按钮）与「不可用成员」（停用一个带智能体的插件）→ 逐张悬停。 | 每张卡的模型名都完整可读（不被悬停操作行挤没）；悬停时卡片高度不跳。同一行里单行卡与两行卡可能并存——**卡片高度是否不齐、观感是否可接受，设计没有规定，请把结论写进报告**。 | 三列布局的静息与悬停两张 |
| ⑫ | 预览门禁：确认或改回芯片收缩方案（R-P10） | 打开主检出的 `.omo/previews/2026-12-15-session-model-switch.html`，看场景 ⑧「会话列变窄时头部模型芯片怎么让位（待你确认）」。 | 请裁定：采用「标题先让位、芯片后收缩」（含 16px 轨道下限），或要求改回。**改回 `shrink-0` 的方法**：`renderer/src/components/im/SessionModelChip.tsx` 里把芯片根的 `shrink-[0.01]` 改成 `shrink-0`，删掉模型名外面的网格轨道包裹层（`grid grid-cols-[minmax(16px,auto)]`）与芯片末尾的隐形垫片，`SessionModelChip.test.tsx` 的「类名契约」「隐形垫片」「模型名网格轨道」三组用例随之改写——代价是窄列下右侧工具会被推出头部。注意场景 ⑧ 出图时轨道下限还是 40px，16px 只影响短名芯片（「未配置」「gpt-5」不再被撑宽）；预览文件由控制者更新后以更新后的为准。 | 你的结论（一句话）写进验收报告 |
