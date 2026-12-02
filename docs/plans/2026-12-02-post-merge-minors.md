# 三档遗留小项全量处理实施计划（2026-12-02）

> **给执行者：** 按任务顺序逐条实现，每条自带测试与提交。依据：`docs/specs/2026-12-02-warm-pool-config-generation-design.md` 附录 A「已知限制」+ `docs/specs/2026-12-01-team-scoped-capabilities-design.md` 附录 C「已知限制」。本计划处理全部三档遗留项（用户 2026-12-02 裁定「三档全量处理」）。

**Goal:** 清掉两份设计里「可留后续」的 13 条：借用语义残余、失败不可见、触发源缺口、插件停用的桥侧守卫、界面孤儿引用、性能一行项、测试卫生。

**Architecture:** 沿用「池内配置代际」现行机制；本批只补调用面、可见面与边界，不引入新机制。部分项带有设计修订（插件停用/重载改重配置、插件 MCP 拒绝拉起），需要就地更新设计文档（控制器负责）。

**Tech Stack:** Electron 主进程（CommonJS / TS strict）、vitest。

## Global Constraints

- 注释中文；TypeScript strict：禁 `any` / `@ts-ignore` / `as any`。
- electron 测试一律 `cd electron && node scripts/test.mjs <文件>`；全量命令后面什么都不加；**没有任何用例真的 spawn 子进程**。
- 运行键只经 `runtimeKey()`；runner 查找只经 `runnerFor` / `scopeForSession`（`runner-lookup-lock` 允许清单不得被破坏）。
- 任务状态只经 `pauseForTask` / `lifecycle-runs.ts`；错误处理留痕不吞。
- Conventional Commits 中文 subject；不动版本号 / CHANGELOG；设计文档与 AGENTS.md 由控制器改。

## Review Focus

1. **不杀在跑回合**：任何新路径都不得让在跑的回合失去它的子进程。
2. **失败可见**：LLM 可见的工具结果不得把部分失败报成成功。
3. **停用插件真的停用**：桥侧拒绝拉起要覆盖全部按需启动路径。
4. **行为不变**：没有配置变更时，池 / 路由 / 停机的行为与改动前一致。

---

## T1 WarmPool「覆盖归还」不顶掉有借者的条目

**Files:** Modify `electron/src/main/agent/warm-pool.ts`；Test `electron/tests/agent/warm-pool-borrow.test.ts`（新）

- [ ] `releaseResident(agentId, runtime)` 的「覆盖归还」分支：若当前常驻条目 `borrowCount > 0` 且 `runtime` 不是它 → **不顶掉条目**（不 `clearTimeout`、不 `delete`），返回的 `runtime` 直接 `release`（销毁；注释写明「有借者的条目由最后一个借者归还时再处置」）。条目不是有借者时维持既有覆盖语义。
- [ ] 锁：四轮时序——A/B 共借旧代际 R1（计数 2）→ `reconfigure()` 跳过 R1 → C `acquire` 得新代际 R2 → C 归还 R2 → A 归还 R1（**R1 的 kill 未发生**、计数 1）→ B 归还 R1（kill 一次、条目移除）。变异验证：还原成「顶掉」→ 用例红。
- [ ] 既有 `warm-pool*.test.ts` 全绿。

## T2 失败清单如实（LLM 可见结果）

**Files:** Modify `runtime-registry.ts`（`reconfigureTeamRuntime` / `reconfigureWorkspaceRuntime` 返回失败作用域键）、`crud.ts`（`reconfigureInstanceRuntimes` 返回 `{ attempted: string[]; failed: string[] }`）、`resource-ops.ts`（def 分支与 other-instances 路径把 failed 并入 `notice`）、`agent/ipc.handlers.ts`（`agent:updateDefinition` 返回 `failedInstanceIds` + `notice`）、`renderer/src/ipc/types.d.ts`（可选字段）；Test `tests/agent/runtime-reconfigure.test.ts`（+）、`config-generation-regression.test.ts`（+）

- [ ] 三个聚合入口回传失败；`resource-ops` 的 `updateCapabilities`（def 分支）与 `updateProfile` 在任一子路径失败时附 `RECONFIG_PARTIAL_FAILURE_NOTICE`（与 member 分支同一常量）。
- [ ] `agent:updateDefinition`：`stoppedInstanceIds: []`、`reconfiguredInstanceIds: <候选>`、`failedInstanceIds: <失败>`、失败非空时 `notice`。
- [ ] 锁：注入 team / workspace / instance 三处失败 → 对应结果带失败清单与 notice；成功时不带。

## T3 触发源补全（资源编辑 / 供应商 / 成员 key）

**Files:** Modify `runtime-registry.ts`（新增 `reconfigureAllRunningMembers()`）、`resource-ops.ts`（`opUpdateSkill`、`opUpdateMcp` 写成功后 `void reconfigureAllRunningMembers().catch(warn)`）、`provider-ipc.ts`（`provider:update` 后同款）、`agent/ipc.handlers.ts`（`agent:setMemberApiKeyOverride` 后 `reconfigureMemberRuntime(instanceId)`）；Test 对应文件

- [ ] `reconfigureAllRunningMembers()`：遍历全部 workspace 的 `last_running=1` 成员逐个 `reconfigureMemberRuntime`（顺序、失败 warn 继续）。
- [ ] 三处写路径接上（fire-and-forget + warn，含 ref / providerId / instanceId）；成员 key override 写后重配置该成员。
- [ ] 锁：技能更新 / MCP 更新 / 供应商更新 / 成员 key 更新后 `spawnForAgent` 收到新 `runtimeConfig`（key 更新为「新 key 生效」用假 keychain 断言）；失败只 warn。

## T4 插件停用：桥侧拒绝拉起 + 停用/重载改重配置（设计修订）

**Files:** Modify `plugin/assembly.ts`（新增 `isMcpFromDisabledPlugin(workspaceId, mcpName)`）、`mcp/host-manager.ts`（`getOrStartMcp` 增加插件守卫：`config.source==='plugin'` 且所属插件在该 workspace 停用 → throw「插件已停用」）、`plugin/reload.ts`（停用 / 重载从「停 + 起」改为逐个成员 `reconfigureMemberRuntime`；MCP 池失效逻辑保留）；Test `tests/plugin/reload.test.ts`（+）、`tests/agent/mcp-spawner-bridge.test.ts`（+）、`tests/plugin/assembly.test.ts`（+）

- [ ] 守卫覆盖全部按需启动路径（`getOrStartMcp` 是唯一入口）；未注册 / 非插件来源 / 插件启用时行为不变。
- [ ] `rebuildWorkspaceRuntimes` 改为重配置（不再 `stopAgentRuntime`）；`invalidateMcpByName` 时序保持（先失效池再重配置）。
- [ ] 锁：停用插件 → 旧代际在跑回合请求该插件 MCP → 抛「插件已停用」；停用/重载后在线成员被重配置（`stopAgentRuntime` 未被调）；启用插件 → 重配置、新代际 `runtimeConfig` 含新工具。

## T5 界面：团队能力「已失效」引用 + 会话列表团队名 JOIN

**Files:** Modify `renderer/src/components/agent/TeamCapabilityPicker.tsx`（+ test）、`electron/src/main/storage/sessions/repo.ts`（`listSessionsWithGroup` LEFT JOIN teams → `teamName`）、`electron/src/main/im/session-ops.ts`（摘要用 JOIN 结果，不再逐会话点查）

- [ ] Picker：`value` 中不在候选池的 ref 单独列「已失效（N）」分组，每行可取消勾选（`removeTeamCapability`）；计数分母取 `max(候选数, 已选数)` 防「2/1」。
- [ ] `SessionWithGroupRow.teamName`；`getSessionsForWorkspace` 用它；`session.ipc.handlers` 单会话路径保持 `lookupTeamName`（或同样 JOIN，二选一并在报告说明）。
- [ ] 锁：孤儿 ref 渲染与移除；列表团队名来自 JOIN（去掉点查的调用计数断言）。

## T6 资源小项与测试卫生

**Files:** Modify `router-service.ts`（`settleChainsOnAgentStop` 每条链单次 `dispatchRegistry.get`）、`start-chain.ts` + 新叶子 `member-runtime-opts.ts`（`buildMemberRuntimeOpts` 迁出；若依赖方向无法保持再报）、`agent-runner.ts` + `runtime-registry.ts`（`AgentRunner` 增 `teamId`，`hasWaitingDispatchWork` 按作用域过滤）、`renderer/src/stores/agent.store.test.ts`（+ 三个 action 直测）、`tests/agent/team-capability-reconfigure.test.ts`（同键用例零等待写法）

- [ ] 三处一行/小改；`hasWaitingDispatchWork`：任务侧重「任务执行会话的团队归属 = 本作用域」，周期侧同样；**不改变**「无作用域信息时的保守常驻」语义（缺 teamId 的旧构造按全量）。
- [ ] T1 评审遗留（并入本任务）：`warm-pool.ts` 覆盖归还销毁路径补一行 `logger.info`（含 agentId / pid）；`warm-pool-borrow.test.ts` 补一条「同一 runtime、`borrowCount === 1` 的归还 → 入表 + 武装、不销毁」用例（显式锁 `existing.runtime !== runtime` 身份判定）；把四轮时序拆成两个 `it`（覆盖归还契约 / 借者进程不被误杀），让变异证据能直接落到危害断言。
- [ ] T2 评审遗留（并入本任务）：`tests/agent/ipc-stop-start.test.ts` 的 `reconfigureRunningInstancesByDefinition` 替身对齐新形状 `{ attempted: [], failedScopes: [] }`；`updateProfile` 批量失败 notice 补一例；fire-and-forget 汇总 warn 的 `failedScopeCount` 补断言；两条聚合用例注明依赖顺序。
- [ ] 测试：作用域化常驻判定（团队会话有等待链 → 基础作用域不收为常驻）；store 三个 action 转发与错误上抛；同键用例去掉 1.5s 探测（用测试缝或同步断言）。
- [ ] 全量 0 failed。

## 执行方式

subagent-driven：T1–T6 各由 `deepseek/deepseek-flash` 实现、同模型任务评审；全部完成后整分支评审 → 一轮修复波 → 合并 main。
