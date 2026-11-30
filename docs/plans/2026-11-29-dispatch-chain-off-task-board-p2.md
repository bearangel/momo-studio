# 派发链摘出任务看板 P2：协作机制按角色注入 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把「协作机制工具」从「能力工具」里分出去：派发、追问、交回结果、提问、报告失败由平台按运行时角色注入，用户不选、取消不掉，agent 编辑器里不出现；删除 `accept_task` / `reject_task`；收掉 P1 留下的过渡期不一致；定下「主 agent 代问用户」的绑卡规则。

**Architecture:** 机制工具继续注册在工具注册中心、继续进启动白名单（「注入即授权」的既有先例），但**不再出现在启动时的模型可见面**；每一轮由 `runChatLoop` 判定本轮角色（队长 / 子 agent / 执行者，可叠加），按角色把机制工具加进本轮工具列表——与编排工具 `dispatch_followup` / `wait_chains` 同一个注入点。机制工具的执行体按角色做服务端校验（纵深防御）。编辑器的勾选目录在 IPC 层过滤掉机制工具，能力合并层在读侧剔除它们。

**Tech Stack:** Electron 主进程与 runtime 子进程（CommonJS、TypeScript strict、better-sqlite3、内联 SQL 迁移）、React renderer、vitest（electron 套件一律经 `node scripts/test.mjs`）。

**Spec:** `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md`——本计划实现 §5.3 全部、§5.4、§6 的「Momo 工具清单」一行、§7 的锁 5 / 6 / 7 / 8 / 13，以及附录 A 的 U7 / U8 / U9、D2 / D3 / D6 / D8。P1（生命周期收口）已实施，是本计划的前置；P3（看板摘除）另有计划。

**前置事实（P1 实施期核实，写计划时已读码确认）：**

- 启动白名单在 `electron/src/main/agent/spawn-helpers.ts` `buildSpawnOpts` 定型，今天恒注入 `submit_task / fail_task / request_human / complete_task`（D3-A）。
- 模型每轮看到的工具列表在 `electron/src/main/agent/runtime-entry.ts` `runChatLoop` 的 `chatTools`（约 1763 行）组装：`ctx.tools` + 编排工具；启动时的 `ctx.tools` 由 `buildRuntimeContext` 的 `filterVisibleToolDefs` 按白名单收敛。
- 看板任务的开场回合 `TaskConfig` 只带 `hostTaskId`、`taskId` 为 null（`router-service.ts` 约 806–811 行）；人工答复、用户追问、被叫起的回合两者都不带。**执行者角色不能靠 `taskId` 判定。**
- 派发链的执行会话就是主 agent 的会话（`tasks.execution_session_id = roomId`）。
- 收尾核对提示 `buildTurnReconcileNotice` 由 `hostTaskId` 门控，只在看板任务的开场回合触发——派发链的子 agent 从来看不到它，**不需要按角色改写**（P1 计划里为 P2 预留的这条作废）。
- `requestHuman`（`lifecycle-runs.ts`）只要带了任务 ID 且该任务有活动 run，就调 `enterWaitingHuman`——主 agent 对一条**还在跑**的链代问时，链的行被改成「等待人工」而子 agent 并没有停；其后的完成回执被账本的「run 等待中 → 幂等跳过」闸吞掉，用户答复后 run 翻回 running 却没有子 agent 在跑（P1 整分支评审的范围外观察，归 P2）。
- 内置 Momo 的清单：YAML `electron/resources/agents/general-assistant.yaml`（版本 2.3.0，含 `accept_task` / `reject_task`）每次启动经 `syncBuiltinPresetVersions` 按 YAML 版本再同步；迁移 074–087 另以 SQL「整列替换」回填，并有冻结名单测试（085、087 两份测试把「末位哨兵」指向 087 的 65 项名单）。

## Global Constraints

- **写路径红线**：任务 / run / 人工请求的状态只经 `electron/src/main/task/lifecycle-runs.ts` 写；迁移是裸 SQL 的唯一例外。
- **注入即授权**：机制工具全部进启动白名单（与 `dispatch:*`、编排工具同一先例）；模型可见面逐轮按角色决定；执行体按角色校验。三层缺一不可。
- **机制工具的唯一真相源**：`MECHANISM_TOOL_NAMES`（由工具目录的层字段派生）——启动白名单、每轮可见面、目录过滤、能力合并层的剔除，四处都读它，不得各写一份名单。
- **角色 → 工具**（逐字）：

  | 角色 | 判定依据 | 机制工具 |
  |---|---|---|
  | 队长 | 当前会话有成员且它是 leader（既有 `getSessionDispatchScope` 非空） | `request_human` |
  | 子 agent | 本轮带 `dispatchContext` | `request_adjudication`、`fail_task` |
  | 执行者 | 本会话存在一条非终态、非派发来源、活动 run 为 `running` 或 `waiting_human` 的任务 | `submit_task`、`fail_task`、`request_human` |

  叠加取并集。`complete_task`（`submit_task` 的废弃别名）**对任何角色都不可见**，执行体保留为别名一个版本周期。
- **看板任务的行为不变**：执行者提问绑自己的任务并使之转等待、提交后进两段式验收、`auto_accept`、跨节点桥——逐字不变。
- **状态机不改**；迁移 forward-only、幂等、不改旧迁移，新迁移注册在 `MIGRATIONS` 末位。
- TypeScript strict：禁 `any`、`@ts-ignore`、`as any`。代码注释、文档、commit 说明用中文；标识符英文。Conventional Commits。
- 测试：electron 一律 `"$HG" "$WT/electron" node scripts/test.mjs <文件…>`（`HG=/private/var/folders/g0/0vb8n78d4v18wstl_tk1gsw40000gn/T/opencode/homeguard/hg.sh`，`WT=/Users/stbearangel/.local/share/opencode/worktree/453468/dispatch-provider-concurrency`）；renderer `cd "$WT/renderer" && npx pnpm@9.0.0 vitest run <文件…>`。**任何情况下不得读写 `~/.momo-studio`**（用户的真实数据库）。mock 与回归锁遵守 `momo-test-rules` 的五条铁律。
- **禁止为了让测试通过而保留被取代的行为**；删改的旧用例在报告里逐条列出。
- 界面：只用语义 token；本次两处界面改动（勾选列表合并一行、底部一行说明）属 P2 级——用户批准的设计给出确切文案、单组件、不挪动既有元素；**事后截图验收**。
- 改 IPC 契约（预加载层类型）时生产者与消费者成对修改，两个 workspace 都 typecheck。
- 版本号不动（合并时由控制方处理）。

## Review Focus

1. **子 agent 幻觉调用 `submit_task`**（工具不可见但模型仍可能编出来）——应得到人话拒绝、零副作用，回合照常以交回收尾。→ Task 3 的拒绝矩阵。
2. **常驻 runtime 先执行看板任务、提交后同一会话里继续聊天**——后一轮不再是执行者，不该再看到提交 / 提问工具。→ Task 1 的判定表（活动 run 为 `submitted` 不算）+ Task 2 的回合级用例。
3. **执行者的非开场回合**（人工答复后、被叫起）——工具集必须与开场回合相同（这些回合不带 `hostTaskId`）。→ Task 2 的回合级用例。
4. **存量定义的工具清单里残留机制工具名**（如研发队长的 `complete_task` / `fail_task`、Momo 的全部）——启动不得刷「引用了已下线工具」告警，编辑器保存往返不得丢失其它工具。→ Task 5 的合并层与目录用例。
5. **单成员会话里的队长**（没有成员）——既无派发工具也无 `request_human`，就是普通聊天。→ Task 1 判定表 + Task 2。

---

### Task 1: 角色判定与机制工具集（纯函数）

**Files:**
- Create: `electron/src/main/agent/runtime-roles.ts`
- Test: `electron/tests/agent/runtime-roles.test.ts`

**Interfaces:**
- Produces:
  - `export type RuntimeRole = 'leader' | 'sub_agent' | 'executor';`
  - `export type RuntimeRoles = ReadonlySet<RuntimeRole>;`
  - `export function resolveRuntimeRoles(input: { dispatchContext: boolean; hasSessionSubs: boolean; executorTaskActive: boolean }): RuntimeRoles`（纯函数）
  - `export function hasActiveBoardTask(sessionId: string): boolean`（读库：`tasks.execution_session_id = ?`、非终态、`origin <> 'dispatch'`、其活动 run 状态 ∈ {`running`, `waiting_human`}）
  - `export const MECHANISM_TOOLS_BY_ROLE: Record<RuntimeRole, readonly string[]>`（逐字按 Global Constraints 的表）
  - `export function mechanismToolsFor(roles: RuntimeRoles): string[]`（并集，顺序稳定：先按角色序 leader / sub_agent / executor，再按各表内顺序）

- [ ] **Step 1: 写失败测试**

```ts
it.each([
  [false, false, false, []],
  [false, true,  false, ['leader']],
  [true,  false, false, ['sub_agent']],
  [false, false, true,  ['executor']],
  [false, true,  true,  ['leader', 'executor']],
  [true,  true,  false, ['leader', 'sub_agent']],
] as const)('dispatch=%s subs=%s exec=%s → %j', (d, s, e, expected) => {
  expect([...resolveRuntimeRoles({ dispatchContext: d, hasSessionSubs: s, executorTaskActive: e })]).toEqual(expected);
});

it('并集稳定：队长 + 执行者 = request_human, submit_task, fail_task（去重）', () => {
  expect(mechanismToolsFor(new Set(['leader', 'executor']))).toEqual(['request_human', 'submit_task', 'fail_task']);
});
```

读库用例（真库，夹具沿 `tests/task/lifecycle-runs-submit.test.ts`）：派发链在跑 → `hasActiveBoardTask` 为 false；看板任务 `in_progress` + run `running` → true；run `waiting_human` → true；run `submitted` → false；任务已 `completed` → false；无任务 → false；**跨节点承接行**（`delegation_role='in'`、`in_progress`、run `running`、执行会话为本会话——设计稿 §7 锁 13）→ true。

- [ ] **Step 2: 跑测试确认失败**

Run: `"$HG" "$WT/electron" node scripts/test.mjs tests/agent/runtime-roles.test.ts` — Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `runtime-roles.ts`**（`MECHANISM_TOOL_NAMES` 在 Task 5 才落目录层；本任务的 `MECHANISM_TOOLS_BY_ROLE` 先写死，Task 5 加一条「表内名字 ⊆ `MECHANISM_TOOL_NAMES`」的锁）

- [ ] **Step 4: 跑测试确认通过** — 同 Step 2 命令，Expected: PASS。

- [ ] **Step 5: 类型检查并提交** — `cd "$WT" && npx pnpm@9.0.0 typecheck`；`git add electron/src/main/agent/runtime-roles.ts electron/tests/agent/runtime-roles.test.ts && git commit -m "feat: 运行时角色判定与各角色的协作机制工具集"`

---

### Task 2: 启动白名单、每轮可见面与角色接线

**Files:**
- Modify: `electron/src/main/agent/spawn-helpers.ts`（`buildSpawnOpts` 约 427–437 行的恒注入名单）
- Modify: `electron/src/main/agent/runtime-entry.ts`（`buildRuntimeContext` 约 755–790 行；`runChatLoop` 开头的角色判定与 `chatTools` 组装约 1763 行；`RuntimeContext` 类型加 `mechanismRoles`；`doExecuteTool` 组装 `toolCtx` 处透传）
- Modify: `electron/src/main/agent/tools/types.ts`（`ToolContext.mechanismRoles?: RuntimeRoles`）
- Test: `electron/tests/agent/runtime-role-tools.test.ts`（Create）、`electron/tests/agent/spawn-helpers-*.test.ts`（Modify，白名单断言）

**Interfaces:**
- Consumes: Task 1 的 `resolveRuntimeRoles` / `hasActiveBoardTask` / `mechanismToolsFor`。
- Produces: `RuntimeContext.mechanismRoles?: RuntimeRoles`；`ToolContext.mechanismRoles?: RuntimeRoles`。后续任务的服务端闸读它。

改法：
1. `spawn-helpers.ts`：恒注入名单由四个工具改为 `submit_task`、`fail_task`、`request_human`、`complete_task`、`request_adjudication`（Task 5 起改读 `MECHANISM_TOOL_NAMES`）。头注释改写为「协作机制工具恒进白名单（注入即授权）；可见面逐轮按角色决定（设计 2026-11-29 §5.3 / D2）」。
2. `buildRuntimeContext`：`visibleTools` 再剔除五个机制工具（启动可见面里没有它们）。
3. `runChatLoop` 开头（编排工具注入点之前）：`const roles = resolveRuntimeRoles({ dispatchContext: config.chainTaskId !== undefined, hasSessionSubs, executorTaskActive: hasActiveBoardTask(roomId) })`，写到 `ctx.mechanismRoles`（`runChatLoop` 对 `ctx.abortSignal` 的赋值落在 `runTaskChatLoop` 传入的变体上，这里同一做法）。`chatTools` 在编排工具之后追加 `mechanismDefs`——从 `ctx.toolModules` 的 `getDefs()` 里取名字 ∈ `mechanismToolsFor(roles)` 的定义。
4. `doExecuteTool` 组装 `toolCtx`：带 `mechanismRoles: ctx.mechanismRoles`。

- [ ] **Step 1: 写失败测试**（harness 复用 `tests/agent/adjudication-tool.test.ts` 的真实 `runChatLoop` + mock LLM 形态，**不整份复制夹具**；在该文件新增 describe，或抽共享 harness 后放新文件，二选一）

```ts
// 用 mock LLM 捕获 chatStream 收到的 tools 参数（按名字集合断言）
it('子 agent 回合：见 request_adjudication / fail_task，不见 submit_task / request_human', …);
it('执行者回合（看板任务开场）：见 submit_task / fail_task / request_human，不见 request_adjudication', …);
it('执行者的人工答复后回合与被叫起回合：工具集与开场回合相同', …);
it('看板任务提交后同一会话的普通回合：不再有提交 / 提问工具', …);
it('单成员会话的普通聊天：五个机制工具一个都没有', …);
it('队长会话：见 dispatch:* / dispatch_followup / wait_chains / request_human', …);
it('队长 + 执行者（多成员会话里执行看板任务）：两套并集', …);
```

白名单：`spawn-helpers` 既有测试补一条——工具清单为空的自定义 agent，`allowedTools` 含五个机制工具。

- [ ] **Step 2: 跑测试确认失败** — `"$HG" "$WT/electron" node scripts/test.mjs tests/agent/runtime-role-tools.test.ts tests/agent/spawn-helpers-platform.test.ts` — Expected: FAIL。

- [ ] **Step 3: 按上面四处改代码**

- [ ] **Step 4: 跑受影响的套件确认通过**

Run: `"$HG" "$WT/electron" node scripts/test.mjs tests/agent/runtime-role-tools.test.ts tests/agent/adjudication-tool.test.ts tests/agent/runtime-whitelist.test.ts tests/agent/runtime-task-driven.test.ts tests/agent/cycle-turn-start.test.ts tests/agent/spawn-helpers-platform.test.ts tests/agent/runtime-residency.test.ts tests/agent/dispatch-concurrency-gate.test.ts`
Expected: PASS。其它因「启动可见面少了机制工具」而红的既有用例：凡是通过 `TaskTools.execute` 直调机制工具的，给其 ctx 补 `mechanismRoles`（执行者场景补 `new Set(['executor'])`，子 agent 场景补 `new Set(['sub_agent'])`）——逐个在报告里列出。

- [ ] **Step 5: 类型检查并提交** — `git commit -m "feat: 协作机制工具按运行时角色逐轮注入——启动白名单恒含、可见面按角色、角色随工具上下文透传"`

---

### Task 3: 机制工具的服务端角色闸

**Files:**
- Modify: `electron/src/main/agent/tools/task-tools.ts`（`request_human` 约 1316–1325 行的 origin 门、`request_adjudication`、`submit_task` / `complete_task`、`fail_task` 的 execute 分支）
- Test: `electron/tests/agent/tools/task-tools-v2.test.ts`、`electron/tests/agent/tools/task-tools.test.ts`、`electron/tests/agent/adjudication-tool.test.ts`（Modify）

**Interfaces:**
- Consumes: `ToolContext.mechanismRoles`。
- Produces: 模块内 `assertMechanismToolAllowed(ctx: ToolContext, name: string): void`——`ctx.mechanismRoles` 不含该工具所属的任一角色时抛下表文案，零副作用。

| 工具 | 允许的角色 | 越权文案（逐字） |
|---|---|---|
| `submit_task` / `complete_task` | 执行者 | `submit_task 仅在执行看板任务时可用——当前回合不需要提交：做完即结束回合，你的最后一条回复就是交回的结果` |
| `request_adjudication` | 子 agent | 沿用既有文案：`request_adjudication 仅在 dispatch 子任务中可用（当前无队长裁决通道）。需要直接询问用户请改用 request_human` |
| `request_human` | 队长或执行者 | 沿用既有文案：`dispatch 子任务不可直连用户提问——请改用 request_adjudication 把问题呈报队长裁决` |
| `fail_task` | 执行者或子 agent | `fail_task 仅在执行任务时可用（看板任务或被派发的子任务）` |

`request_human` 的 origin 门（`ctx.taskId` 的任务来源为 dispatch 即拒）由角色闸取代——角色为「子 agent」的回合必然是派发回合，语义相同；`request_adjudication` 的 `ctx.signalAdjudication` 检查保留。

- [ ] **Step 1: 写失败测试**（真库；ctx 手工构造 `mechanismRoles`；每条断言抛错文案 + 零副作用：任务行 / run / `human_requests` 不变）

```ts
it('子 agent 调 submit_task → 人话拒绝、零副作用（任务行仍 in_progress、run 仍 running）', …);
it('普通聊天调 request_human → 拒绝（文案同子 agent 那条）', …);
it('普通聊天调 fail_task → 拒绝', …);
it('执行者调 request_adjudication → 拒绝', …);
it('执行者调 submit_task / request_human 照常（既有行为）', …);
it('子 agent 调 request_adjudication / fail_task 照常（既有行为）', …);
// P1 遗留补锁（台账 T2-3）：
it('submitRun 对派发链：run 处于 waiting_human 时 reject「正在等待人工答复」', async () => {
  await expect(submitRun(taskId, { summary: 'x' })).rejects.toThrow('正在等待人工答复');
});
```

- [ ] **Step 2: 跑测试确认失败** — `"$HG" "$WT/electron" node scripts/test.mjs tests/agent/tools/task-tools-v2.test.ts` — Expected: FAIL（越权调用今天会执行成功）。

- [ ] **Step 3: 实现 `assertMechanismToolAllowed` 并接到四个 execute 分支的首行**

- [ ] **Step 4: 跑受影响的套件确认通过**

Run: `"$HG" "$WT/electron" node scripts/test.mjs tests/agent/tools/ tests/agent/adjudication-tool.test.ts tests/agent/adjudication-routing.test.ts tests/integration/adjudication-roundtrip.test.ts tests/task/lifecycle-runs-submit.test.ts`
Expected: PASS。

- [ ] **Step 5: 类型检查并提交** — `git commit -m "feat: 协作机制工具的服务端角色闸——越权调用人话拒绝、零副作用"`

---

### Task 4: 删除 `accept_task` / `reject_task`，迁移 090 收口内置清单

**Files:**
- Modify: `electron/src/main/agent/tools/task-tools.ts`（两工具的定义约 1124–1151 行、`assertAcceptanceAuthority`、execute 分支、`handles`、`TASK_CATALOG_META`）
- Modify: `electron/resources/agents/general-assistant.yaml`（去两条 `ref`；`version: 2.3.0` → `2.4.0`；加一行变更注释）
- Create: `electron/src/main/storage/migrations/090_momo_remove_acceptance_tools.ts`
- Modify: `electron/src/main/storage/migrations/index.ts`（`MIGRATIONS` 末位注册）
- Test: `electron/tests/storage/migration-090-momo-remove-acceptance-tools.test.ts`（Create）；`electron/tests/storage/085-momo-git-tools-removal.test.ts`、`electron/tests/storage/087-momo-acceptance-tools.test.ts`、`electron/tests/storage/migration-089-dispatch-chain-settle.test.ts`（末位哨兵移交）；`electron/tests/task/acceptance-routing.test.ts`（③④⑤⑥ 删除）；`electron/tests/agent/tools-catalog.test.ts`

**Interfaces:**
- Produces: `export const MOMO_OFF_BOARD_ALL_BUILTIN_TOOL_REFS`（63 项 = 087 的 65 项去掉 `accept_task` / `reject_task`，顺序不变）与 `migration090: Migration`（SQL 照 087：`UPDATE agent_definitions SET default_tools = (SELECT json_group_array(json_object('kind','builtin','ref',value)) FROM json_each('<TOOLS_JSON>')) WHERE source = 'builtin' AND slug = 'general-assistant'`）。
- `ALL_BUILTIN_TOOLS` 自此为 63 项。

- [ ] **Step 1: 写失败测试**

```ts
// migration-090-…test.ts（夹具照 087 测试：真库 + runMigrations，或内存库 applyUpTo(89) 后手动 exec）
it('089 终态库上的 Momo 行（65 项）升级后为 63 项，顺序即冻结名单顺序，不含 accept_task / reject_task', …);
it('非目标行零改动；重复执行幂等', …);
it('090 注册为末位迁移；冻结名单与 ALL_BUILTIN_TOOLS 全集一致（含顺序）', () => {
  expect(MOMO_OFF_BOARD_ALL_BUILTIN_TOOL_REFS).toEqual([...ALL_BUILTIN_TOOLS]);
  expect(loadMigrations().map((m) => m.version).at(-1)).toBe(90);
});
it('YAML 的 defaultTools 与冻结名单一致；版本 2.4.0', …);
// tools-catalog.test.ts：
it('ALL_BUILTIN_TOOLS 不含 accept_task / reject_task', …);
```

085、087 测试的「末位哨兵」用例（各自约 101–108 行）改为指向 `MOMO_OFF_BOARD_ALL_BUILTIN_TOOL_REFS`（`toHaveLength(63)`）——照 085 → 087 移交时的做法；`migration-089` 测试的 `versions.at(-1)).toBe(89)` 改 `.toBe(90)`。

- [ ] **Step 2: 跑测试确认失败** — `"$HG" "$WT/electron" node scripts/test.mjs tests/storage/migration-090-momo-remove-acceptance-tools.test.ts tests/agent/tools-catalog.test.ts` — Expected: FAIL。

- [ ] **Step 3: 删除两工具（定义、机械闸、execute 分支、`handles`、目录元数据）；改 YAML；写迁移并注册**

- [ ] **Step 4: 跑受影响的套件确认通过**

Run: `"$HG" "$WT/electron" node scripts/test.mjs tests/storage/ tests/agent/tools-catalog.test.ts tests/agent/tools/ tests/agent/builtin-yaml-tier1.test.ts tests/agent/builtin-resync.test.ts tests/task/acceptance-routing.test.ts`
Expected: PASS。`acceptance-routing.test.ts` 的 ③④⑤⑥（验收工具与机械闸）整体删除并在头注说明去向；该文件 ①② 保留。

- [ ] **Step 5: 类型检查并提交** — `git commit -m "feat: 删除 accept_task / reject_task——迁移 090 收口内置 Momo 的工具清单（65 → 63）"`

---

### Task 5: 目录分层、能力合并层剔除、编辑器勾选列表

**Files:**
- Modify: `electron/src/main/agent/tools/catalog-entry.ts`（`ToolCatalogEntry.tier`）、`electron/src/main/agent/tools/catalog.ts`（`MECHANISM_TOOL_NAMES`、`selectableToolCatalog()`）、`electron/src/main/agent/tools/task-tools.ts`（`TASK_CATALOG_META` 标层；`create_task` 的 `displayName` → `'在看板上建任务'`）、`electron/src/main/agent/ipc.handlers.ts`（`tools:getCatalog` 返回 `selectableToolCatalog()`）、`electron/src/main/agent/capability-merger.ts`（`mergeCapabilities` 的 `tools` 剔除机制工具名）、`electron/src/main/agent/spawn-helpers.ts` 与 `runtime-roles.ts`（改读 `MECHANISM_TOOL_NAMES`）
- Modify: `renderer/src/components/agent/ToolPickerPanel.tsx`（`list_delegation_targets` 作为 `create_task` 的伴随项不单列一行；底部说明行）
- Test: `electron/tests/agent/tools-catalog.test.ts`、`electron/tests/agent/capability-merger.test.ts`、`electron/tests/agent/runtime-roles.test.ts`、`renderer/src/components/agent/ToolPickerPanel.test.tsx`

**Interfaces:**
- `ToolCatalogEntry.tier: 'capability' | 'mechanism'`（必填——`buildCatalog` 的缺 meta 抛错纪律同样适用；其余模块的 meta 全部标 `'capability'`）。
- `export const MECHANISM_TOOL_NAMES: ReadonlySet<string>`（从目录派生）；`export function selectableToolCatalog(): ToolCatalogEntry[]`（只含能力工具）。
- 并集规则（勾选列表）：`create_task` 行的勾选 = 同时增删 `create_task` 与 `list_delegation_targets`；`list_delegation_targets` 不单独成行；组内计数按「可见行数」计。

- [ ] **Step 1: 写失败测试**

```ts
// tools-catalog.test.ts
it('五个机制工具标 mechanism，其余全部 capability；MECHANISM_TOOL_NAMES 恰为这五个', …);
it('selectableToolCatalog() 不含机制工具；ALL_BUILTIN_TOOLS 仍含它们（注册表全集不变）', …);
it('runtime-roles 的角色工具表 ⊆ MECHANISM_TOOL_NAMES', …);
// capability-merger.test.ts
it('def.defaultTools 含机制工具名 → merged.tools 不含它们；其它工具原样', …);
// spawn-helpers 既有测试文件：
it('自定义 agent 的清单里残留 complete_task / fail_task → allowedTools 含全部机制工具且不触发「引用了已下线工具」告警', …);
// ToolPickerPanel.test.tsx
it('「任务」组里没有提交验收 / 标记失败 / 人工请求 / 裁决请求 / 可派发成员 / 验收通过 / 验收打回 这些行', …);
it('勾选「在看板上建任务」→ onChange 的值同时含 create_task 与 list_delegation_targets；取消 → 两者都移除', …);
it('底部说明行逐字为「派发、追问、交回结果、提问、报告失败由平台按角色自动提供，无需配置。」', …);
```

- [ ] **Step 2: 跑测试确认失败** — electron 三文件 + renderer `ToolPickerPanel.test.tsx` — Expected: FAIL。

- [ ] **Step 3: 实现**

- `mergeCapabilities`：Step 2 之后 `tools = tools.filter((t) => !MECHANISM_TOOL_NAMES.has(t))`——`capability-merger.ts` 不得 import `tools/index.ts`（会拉进模块环）；把 `MECHANISM_TOOL_NAMES` 的名字清单放在 `tools/catalog-entry.ts`（零依赖的叶子模块，`catalog.ts` 从那里导出），合并层 import 叶子。
- 编辑器：`ToolPickerPanel` 的 builtin 行渲染跳过 `list_delegation_targets`；`create_task` 行的 `checked` 取两者都在；组计数 `checkedCount / groupKeys.length` 改按可见行数。
- `ipc.handlers.ts` 的 `tools:getCatalog` 改返回 `selectableToolCatalog()`。

- [ ] **Step 4: 跑受影响的套件确认通过**

Run: `"$HG" "$WT/electron" node scripts/test.mjs tests/agent/tools-catalog.test.ts tests/agent/capability-merger.test.ts tests/agent/capability-merger-layer3.test.ts tests/agent/capabilities-rebuild.test.ts tests/agent/effective-capabilities.test.ts tests/agent/runtime-roles.test.ts tests/agent/spawn-helpers-platform.test.ts tests/agent/resource/`
Run: `cd "$WT/renderer" && npx pnpm@9.0.0 vitest run src/components/agent/`
Expected: PASS。

- [ ] **Step 5: 两个 workspace 类型检查、提交** — `git commit -m "feat: 工具目录分层——协作机制工具不进编辑器勾选列表，能力合并层读侧剔除；「在看板上建任务」合并为一项"`

---

### Task 6: 主 agent 代问用户的绑卡规则

**Files:**
- Modify: `electron/src/main/agent/tools/task-tools.ts`（`requestHumanFromAgent` 约 456–503 行；`request_human` 的 execute 分支传入 `callerRole`）
- Test: `electron/tests/agent/adjudication-tool.test.ts`（4a / 4d 旁新增）

**Interfaces:**
- `requestHumanFromAgent` 的入参增 `callerIsExecutor: boolean`（由 `ctx.mechanismRoles?.has('executor') === true && !ctx.mechanismRoles.has('sub_agent')` 得出）。

规则（逐字）：
- 调用者是执行者 → 绑定目标（自己的任务），行为与今天逐字相同（含 `enterWaitingHuman`）。
- 调用者是主 agent（队长或普通聊天）→ 只在目标任务**已停下等决定**（任务行 `waiting_human` 或 `paused`）时绑定；目标任务在跑（`in_progress` / `assigned` / `session_queued` / `pending`）或已终态 → 落会话级卡（`taskId: null`、`runId: null`），`cycleRef` / `contextNote` 照旧。显式 `relatedTaskId` 与自动绑定（会话最新活动任务）走同一条规则。

- [ ] **Step 1: 写失败测试**（真库，沿 4a 的夹具；每个用例先断言前置状态）

```ts
it('主 agent 对在跑的链代问 → 会话级卡；链的任务行仍 in_progress、run 仍 running；随后链交回 → 任务行 completed（不被「run 等待中」闸吞掉）', …);
it('主 agent 对已停下等决定的链（needs_input → waiting_human）代问 → 绑定该链（任务 chip 保留）', …);
it('主 agent 不带 relatedTaskId、会话里只有在跑的派发链 → 会话级卡', …);
it('执行者提问 → 绑自己的任务并转 waiting_human（既有行为）', …);
```

- [ ] **Step 2: 跑测试确认失败** — `"$HG" "$WT/electron" node scripts/test.mjs tests/agent/adjudication-tool.test.ts` — Expected: FAIL（在跑的链今天会被绑定并转等待）。

- [ ] **Step 3: 实现规则；`request_human` 的工具描述同步**（去掉「relatedTaskId 绑链」的笼统说法，改为：代问时链已停下等决定才带 `relatedTaskId`）

- [ ] **Step 4: 跑受影响的套件确认通过**

Run: `"$HG" "$WT/electron" node scripts/test.mjs tests/agent/adjudication-tool.test.ts tests/agent/cycle-closing-guard.test.ts tests/agent/cycle-idle-edge.test.ts tests/integration/cycle-closing-roundtrip.test.ts tests/integration/adjudication-roundtrip.test.ts tests/task/human-ipc.test.ts`
Expected: PASS。锁着「主 agent 代问在跑的链 → 链转等待」的旧用例改断言或删除，逐条列入报告。

- [ ] **Step 5: 类型检查并提交** — `git commit -m "feat: 主 agent 代问用户——只在链已停下等决定时绑卡，在跑或已结束的链落会话级"`

---

### Task 7: 子 agent 回合提示与工具描述

**Files:**
- Modify: `electron/src/main/agent/runtime-entry.ts`（`runChatLoop` 的 `staticSystem` 拼接处，约 1101–1102 行）、`electron/src/main/agent/builtin-tools.ts`（`reply_segment` 的描述）
- Test: `electron/tests/agent/runtime-role-tools.test.ts`（Modify）、`electron/tests/agent/copy-neutral.test.ts`（Modify）

子 agent 回合的系统提示尾部（逐字，仅 `config.chainTaskId !== undefined` 时追加）：

`你正作为子 agent 执行主 agent 派发的一项任务。做完即结束回合——你的最后一条回复就是交回给主 agent 的结果，不需要调用任何提交工具。拿不定主意时用 request_adjudication 把问题呈报主 agent；确实无法完成时用 fail_task 说明原因。`

`reply_segment` 描述删去「（注意：这不是任务完成工具——任务交付请用 submit_task）」。

- [ ] **Step 1: 写失败测试**

```ts
it('派发回合的系统提示含子 agent 尾部；非派发回合不含', …);   // 捕获 mock LLM 收到的 messages[0]
it('reply_segment 描述不再提 submit_task', …);
```

- [ ] **Step 2: 跑测试确认失败** — `"$HG" "$WT/electron" node scripts/test.mjs tests/agent/runtime-role-tools.test.ts tests/agent/copy-neutral.test.ts` — Expected: FAIL。

- [ ] **Step 3: 实现两处文案**

- [ ] **Step 4: 跑测试确认通过** — 同 Step 2，Expected: PASS。

- [ ] **Step 5: 提交** — `git commit -m "feat: 子 agent 回合明示「做完即结束回合」；reply_segment 描述去掉提交指引"`

---

### Task 8: 预加载层 `human:attention` 类型共享

**Files:**
- Modify: `electron/src/preload/index.ts`（约 721–733 行的手写返回类型）
- Test: `electron/tests/task/human-ipc.test.ts`（Modify，加编译期锁）

改法：预加载层的 `attention` 返回类型改为引用 `renderer/src/ipc/types.d.ts` 里既有的对应类型（该文件已在预加载的 `import type` 名单路径上；以实际导出名为准），删除手写的内联类型。编译期锁（typecheck 时生效）：

```ts
import type { SessionAttention } from '../../src/main/task/human.ipc.handlers';
import type { /* renderer 侧对应类型 */ } from '../../../renderer/src/ipc/types';
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
// 两侧字段集合必须一致：任一侧增删字段而另一侧没跟，typecheck 即红
const _attentionKeysLock: Equal<keyof SessionAttention, keyof /* renderer 类型 */> = true;
```

- [ ] **Step 1: 写锁并确认它能抓漂移**——临时给主进程 `SessionAttention` 加一个字段，跑 `npx pnpm@9.0.0 typecheck`，Expected: 红；复原后绿。
- [ ] **Step 2: 改预加载层类型；跑 `node scripts/test.mjs tests/task/human-ipc.test.ts` 与 typecheck** — Expected: PASS / 绿。
- [ ] **Step 3: 提交** — `git commit -m "refactor: 预加载层 human:attention 返回类型改引用共享定义，加字段集合编译期锁"`

---

### Task 9: 全量回归、文档与基线

**Files:**
- Modify: `AGENTS.md`（「派发链不是看板任务」条：P2 已落地、删过渡期说明；「研发红线」相应措辞；测试基线）、`CHANGELOG.md`（P2 条目）、`docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md`（状态行；新增「附录 E：P2 实施期修订」；§10 已知限制去掉 P2 已消解的条目、保留仍成立的）、`docs/specs/2026-11-22-dispatch-scheduling-linearization-design.md`（§5.3 代问绑链一句加取代标注）
- Test: 无新增；全量回归。

- [ ] **Step 1: 全量回归** — `cd "$WT" && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`（lint 基线：electron 0；renderer 2 errors / 9 warnings 为 main 既有）；electron 全量 `"$HG" "$WT/electron" node scripts/test.mjs`；renderer 全量 `cd "$WT/renderer" && npx pnpm@9.0.0 vitest run`。Expected: 两套全绿；汇总行的文件数 / 用例数记进 `AGENTS.md` 基线格（写清「派发链摘出任务看板 P2 分支收尾时」）；日志里零处 `/Users/<你>/.momo-studio`；无孤儿 worker。
- [ ] **Step 2: 写文档**（事实只能来自本分支的代码与本计划台账；数字只能来自 Step 1 的汇总行）
- [ ] **Step 3: 提交** — `git commit -m "docs: P2 协作机制按角色注入——设计附录 E、研发账本与测试基线"`

---

## 留给实施者的决定

- `runtime-roles.ts` 里 `hasActiveBoardTask` 的查询写法（一条 SQL 或 repo 既有函数组合）。
- 机制工具定义的取法（`ctx.toolModules` 的 `getDefs()` 过滤，或注册中心新增一个按名取定义的 helper）。
- 回合级用例的 harness 落点（`adjudication-tool.test.ts` 新增 describe，或抽共享 harness）。
- `ToolCatalogEntry.tier` 在 13 个工具模块 meta 里的补法（机械：每个 `*_CATALOG_META` 条目加 `tier: 'capability'`）。
- 预加载层引用的 renderer 类型名；编译期锁的 `Equal` 写法。
- `request_human` 工具描述的最终措辞（须体现「链已停下等决定才带 relatedTaskId」）。
