# 团队附加能力（按会话作用域的运行时）实施计划

> **给执行者：** 按任务顺序逐条实现，每条自带测试与提交。设计以 `docs/specs/2026-12-01-team-scoped-capabilities-design.md` 为准，本计划只补「改哪些文件、什么签名、什么测试」。

**Goal:** 团队可挂技能与 MCP，且只在从该团队建立的会话里生效；同一 agent 在快速会话与其他队伍保持自身能力。

**Architecture:** 运行时加一维作用域（`instanceId + teamId`），每作用域一份 WarmPool + AgentRunner，能力在各自 spawn 时定型。会话记 `team_id`，路由按会话解析作用域。团队能力存 `team_capabilities`，增删后对活作用域登记换芯。

**Tech Stack:** Electron 主进程（CommonJS / TypeScript strict）、SQLite（内联迁移）、React renderer、vitest。

**Spec:** `docs/specs/2026-12-01-team-scoped-capabilities-design.md`

## Global Constraints

- 所有注释、文档用中文；标识符英文。
- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`。
- 版本号不动（研发期策略）。
- electron 测试一律 `cd electron && node scripts/test.mjs tests/...`；renderer 用 `npx pnpm@9.0.0 vitest run src/...`。
- 迁移 SQL 内联在 TS 字符串里（`migrations/index.ts` + 独立模块）。
- 写路径红线：任务/run/人工请求只经 `lifecycle-runs.ts`（本计划不改任务状态写入）。
- IPC 改动两处都要 typecheck（`renderer/src/ipc/types.d.ts` + `electron/src/preload/index.ts`）。

## Review Focus

1. **作用域串味**：同一成员的 base 与团队作用域进程必须拿到各自的能力面与派发快照。
2. **停止边界**：停一个团队作用域不得落定其他作用域的在途链与任务。
3. **换芯时机**：团队能力增删后，活作用域在空闲边沿换芯；未建立的作用域首拉起即生效。
4. **存量兼容**：`sessions.team_id` 全 NULL、`team_capabilities` 空表时行为与今天逐字节一致。
5. **团队解散**：先停活作用域再删行，会话回落基础作用域，不留孤儿进程。

---

## P1 数据层（可独立合入，零行为变化）

### Task 1: 迁移 094

**Files:** Create `electron/src/main/storage/migrations/094_team_capabilities.ts`；Modify `migrations/index.ts`（import + 数组尾部追加）；Test `electron/tests/storage/team-capabilities-migration.test.ts`

- [ ] 迁移 SQL：`team_capabilities`（PK `(team_id, capability_type, capability_ref)`、FK teams CASCADE、`added_at`）与 `sessions.team_id`（FK teams `ON DELETE SET NULL`）+ 索引。
- [ ] 测试：跑迁移后表存在、列存在；插入未知 team 的 capability 被 FK 拒绝；删 team 级联清 capability、sessions.team_id 置 NULL。
- [ ] 提交 `feat: 团队能力与会话团队归属迁移（094）`

### Task 2: 团队能力服务

**Files:** Modify `electron/src/main/agent/team.ts`；Test `electron/tests/agent/team-capabilities.test.ts`

- [ ] `listTeamCapabilities(teamId): { skills: string[]; mcps: string[] }`
- [ ] `addTeamCapability(teamId, type: 'skill'|'mcp', ref)`：校验团队存在、ref 已安装/已注册（`listInstalledSkills` / `listRegistered`）、重复幂等。
- [ ] `removeTeamCapability(teamId, type, ref)`：不存在幂等 no-op。
- [ ] `deleteTeam` 补「解散前停活作用域」的钩子（P2 提供实现后接线，P1 先留 TODO 注释与测试占位）。
- [ ] 测试：增删读回、未知 ref 拒绝、重复幂等、删团队级联。

### Task 3: IPC 与类型面

**Files:** Modify `electron/src/main/agent/ipc.handlers.ts`、`electron/src/preload/index.ts`、`renderer/src/ipc/types.d.ts`、`renderer/src/stores/agent.store.ts`；Test `renderer/src/stores/agent.store.test.ts`

- [ ] `team:listCapabilities` / `team:addCapability` / `team:removeCapability` 三个 handler。
- [ ] preload `team.*Capability` + types.d.ts `TeamApiSurface`。
- [ ] store：`addTeamCapability` / `removeTeamCapability` 调用后重载团队。
- [ ] 测试：store 转发与错误上抛。

### Task 4: 会话团队归属

**Files:** Modify `storage/sessions/repo.ts`（`insertSession` 加 `teamId?`、`SessionRow.teamId`）、`im/session-ops.ts`（`insertSessionWithMembers` 透传、`createCollabSession` 团队分支写 teamId）、`task/starter.ts`（`createTeamTaskRoom` 写 teamId）、`tools/task-tools.ts`（`create_task` 写 `sourceSessionId`）；Test `electron/tests/im/session-team-link.test.ts`

- [ ] `SessionRow.teamId: string | null`，`rowToCamel` 映射。
- [ ] 团队建会 / 团队任务执行会话写入；临时组队与快速会话为 null。
- [ ] 测试：四种建会路径各自的 teamId；`create_task` 带 sourceSessionId。

---

## P2 运行时作用域

### Task 5: 作用域类型与注册表改键

**Files:** Create `electron/src/main/agent/runtime-scope.ts`；Modify `runtime-registry.ts`；Test `electron/tests/agent/runtime-scope.test.ts`

- [ ] `RuntimeScope` / `runtimeKey` / `baseScope` / `parseRuntimeKey` / `scopesOf`（活作用域枚举）。
- [ ] `agentRunners` / `agentWarmPools` 键改 `runtimeKey`；`registerTaskDrivenRuntime(opts, scope)`。
- [ ] `AgentRunner` 记 `runtimeKey` 与 `teamId`。
- [ ] 测试：键派生、同实例双作用域共存、枚举按团队过滤。

### Task 6: 启停与恢复

**Files:** Modify `runtime-registry.ts`、`start-chain.ts`、`init-runtime.ts`、`plugin/reload.ts`、`workspace/ipc.handlers.ts`、`agent/crud.ts`、`agent/ipc.handlers.ts`、`agent/resource-ops.ts`；Test `electron/tests/agent/runtime-scope-stop.test.ts`

- [ ] `stopAgentRuntime(target: {kind:'member'|'scope'}, trigger)`。
- [ ] `ensureScopeRuntime(scope)` 懒拉起；`ensureMemberRuntime(instanceId, scope?)`。
- [ ] 启动恢复只建 base。
- [ ] 换芯队列两态（member / scope）。
- [ ] 测试：停 scope 不伤心 base；停 member 全停；恢复只建 base。

### Task 7: 崩溃与链止损归因

**Files:** Modify `runtime-registry.ts`、`router-service.ts`（`settleChainsOnAgentStop` 过滤）、`task/...`；Test `electron/tests/agent/runtime-scope-attribution.test.ts`

- [ ] `pauseRunningTasksForAgent(scope)` 按 `sessions.team_id` 过滤。
- [ ] 链止损按「链 → 会话 → team_id」过滤。
- [ ] 测试：双作用域并发时互不误伤。

---

## P3 路由与装配

### Task 8: 装配与派发快照

**Files:** Modify `spawn-helpers.ts`（`buildSpawnOpts` 加 `scope`、团队层并集、`buildDispatchSnapshot` 按作用域）；Test `electron/tests/agent/spawn-helpers-team-scope.test.ts`

- [ ] `buildSpawnOpts({ ..., scope })`：`merged.mcps/skills ∪= teamCapabilities`。
- [ ] `buildDispatchSnapshot(workspaceId, instanceId, teamId)` 按会话团队过滤。
- [ ] 测试：base 无团队能力；团队作用域有；跨队不串。

### Task 9: 路由解析器与 17 处查找

**Files:** Modify `router-service.ts`、`router-bootstrap.ts`；Test `electron/tests/agent/router-scope.test.ts`

- [ ] `resolveScopeForSession(sessionId)`（读 `sessions.team_id`）+ `runnerFor(sessionId, instanceId)`。
- [ ] 全部 `runners.get(assignmentId)` 换成按会话解析；确保 `ensureRunner(scope)`。
- [ ] 测试：同一成员两会话交替派发，各自命中各自作用域；runner 缺失时 lazy 拉起。

### Task 10: 任务与恢复路径

**Files:** Modify `task/executor.ts`、`task/resume.ts`、`task/starter.ts` 调用侧；Test `electron/tests/task/task-scope.test.ts`

- [ ] 任务启动/恢复按执行会话解析作用域。
- [ ] 测试：团队任务执行会话落在团队作用域；普通任务落 base。

### Task 11: 团队能力变更的生效路径

**Files:** Modify `team.ts` / `resource-ops.ts`（能力写入后登记换芯）、`team.ts`（`deleteTeam` 停作用域）；Test `electron/tests/agent/team-capability-respawn.test.ts`

- [ ] 加/删能力 → 活作用域逐个 `requestRespawnAfterIdle(scope key)`。
- [ ] 解散 → 停活作用域（system 触发「团队解散」）→ 删行。
- [ ] 测试：换芯登记、解散停进程。

---

## P4 界面与回归锁

### Task 12: 团队编辑的能力页签

**Files:** Modify `renderer/src/components/agent/TeamDialog.tsx`（+ test）、复用 `CapabilityTabs` 的展示；Test `TeamDialog.test.tsx`

- [ ] 两个页签「技能」「MCP」，勾选即增删；只列已安装/已注册项。
- [ ] 样式只用设计系统语义 token。

### Task 13: 团队卡片与会话头信息

**Files:** Modify `TeamsPanel.tsx`、会话头部组件；Test 对应用例

- [ ] 团队卡片显示「+N 技能 / +M MCP」。
- [ ] 协作会话头部显示所属团队徽标。

### Task 14: 回归锁

**Files:** Test `electron/tests/agent/team-scope-regression.test.ts`

- [ ] 覆盖设计 §12 的 14 条锁（按可测面实现，纯 UI 的 2 条由 renderer 用例覆盖）。

---

## 执行方式

用户已指定：按推荐方式执行 —— **native（本会话逐任务实现）**，完成后派一名独立评审做整分支复查。理由：P2/P3 的接口彼此咬合，跨任务契约（`runtimeKey` / `scope`）在同一上下文里改比逐任务交接更稳。

每完成一个 Phase：`npx pnpm@9.0.0 typecheck` + 相关测试目录 → 提交。
全部完成：两个 workspace 全量测试 + lint + 整分支评审。
