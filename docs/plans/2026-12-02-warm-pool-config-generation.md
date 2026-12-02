# WarmPool 配置代际（池内换芯）实施计划

> **给执行者：** 按任务顺序逐条实现，每条自带测试与提交。设计以 `docs/specs/2026-12-02-warm-pool-config-generation-design.md` 为准，本计划只补「改哪些文件、什么签名、什么测试」。

**Goal:** 改配置不再停进程池重建：池内子进程分配置代际，新回合只用新代际，在跑回合跑完自然退出——零等待、不杀在跑回合、运行时对象不换。

**Architecture:** `WarmPool` 加代际与 `reconfigure()`；注册表把「停 + 重建」换成「重算 AGENT_CONFIG 喂给池」；归零边沿换芯的全部机制删除；五类触发源（自改 / 团队能力 / 成员配置 / 工作空间分配 / 删除默认 agent 重启）按设计 §3.3 改接。

**Tech Stack:** Electron 主进程（CommonJS / TypeScript strict）、vitest。

**Spec:** `docs/specs/2026-12-02-warm-pool-config-generation-design.md`

## Global Constraints

- 注释中文；标识符英文。TypeScript strict：禁 `any` / `@ts-ignore` / `as any`。
- electron 测试一律 `cd electron && node scripts/test.mjs <文件>`；全量命令后面什么都不加；**没有任何用例真的 spawn 子进程**（`spawnForAgent` / 池的 `spawn` 注入替身返回假 child）。
- 运行键：基础作用域 = `instanceId`，团队作用域 = `instanceId@teamId`；runner 查找只经 `runnerFor` / `scopeForSession`（`tests/agent/runner-lookup-lock.test.ts` 的允许清单不得被破坏）。
- 写路径红线：任务状态只经 `pauseForTask` / `lifecycle-runs.ts`；错误处理留痕不吞。
- Conventional Commits，中文 subject；不动版本号与 CHANGELOG。
- 设计文档 / AGENTS.md 由控制器修订，实现者不改。

## Review Focus

1. **换配置误杀在跑回合**：回合借出的常驻子进程（`inUse`）在任何路径都不被 `reconfigure` / `acquire` 销毁。
2. **旧代际泄漏**：旧代际子进程归还时必销毁；`destroyAll` 后晚到的子进程必 kill。
3. **两步顺序**：先写新配置、再抬代际——反过来会留下「旧配置、新代际」常驻进程。
4. **插件停用仍停**：撤销类变更不得被改成重配置。
5. **存量行为不变**：池子改造在没人调 `reconfigure` 时与改动前逐字节一致（既有 `warm-pool*.test.ts` 全绿）。

---

## T1：WarmPool 配置代际（独立可合，行为不变）

**Files:** Modify `electron/src/main/agent/warm-pool.ts`；Test `electron/tests/agent/warm-pool-generation.test.ts`；既有 `tests/agent/warm-pool*.test.ts` 必须保持绿。

**Interfaces（Produces）:**
```ts
export interface WarmRuntime { child: ChildProcess; spawnedAt: number; agentId: string; generation: number }
export class WarmPool {
  /** 当前代际（测试可读） */
  get currentGeneration(): number;
  /** 换配置：同步抬代际 → 等在途 warm → 清掉旧代际且未被借出的预热 / 常驻条目 → 返回；补预热在后台 */
  reconfigure(): Promise<void>;
  /** 是否已 dispose（测试可读） */
  get isDisposed(): boolean;
}
```

规则（设计 §3.1，逐条有用例）：
- 代际在 `spawn` 开始时捕获（`const gen = this.generation` 放在 `await this.spawn()` 之前）。
- `acquire`：预热条目旧代际 → 销毁跳过；常驻条目旧代际且 `!inUse` → 销毁跳过；旧代际且 `inUse` → 跳过不销毁；都没有 → 现孵（新代际）。借出常驻时置 `inUse = true`。
- `releaseResident`：旧代际 → `release(runtime)` 销毁；新代际 → 入表并置 `inUse = false`。`release` / `evict` 清 `inUse`。
- `reconfigure()`：第一行同步 `this.generation += 1`；然后 `await` 在途 `warming`；清旧代际且 `!inUse` 的预热条目与常驻条目（kill）；`void this.warm(agentId).catch(warn)` 后台补预热（注意 `WarmPool` 是按 agentId 分池的——`reconfigure()` 需要对**所有** agentId 的条目生效：遍历 `pools` / `residents` / `warming` 的全部键）；返回。
- `destroyAll()` 置 `disposed = true`；`warm` / `replenishAsync` / `acquire` 的每个 `await` 之后检查 `disposed`，晚到的 child 立即 `kill` 且不入池；`acquire` 对已 dispose 的池 `throw new Error('WarmPool 已销毁')`。

**Steps:**
- [ ] 写失败测试（用例 1–5 对应设计 §7 锁 1–5：reconfigure 杀空闲旧代际 / acquire 只发当前代际且跳过在用 / releaseResident 按代际 / 在途 warm 晚孵的旧代际被清 / dispose 后晚到 child 被 kill）
- [ ] 跑红 → 实现 → 跑绿；既有 `warm-pool*.test.ts` 全绿
- [ ] `npx pnpm@9.0.0 typecheck`；提交 `feat: WarmPool 配置代际与 reconfigure（T1）`

## T2：注册表重配置入口、删除归零边沿换芯、调用点改接

**Files:** Modify `electron/src/main/agent/runtime-registry.ts`、`start-chain.ts`、`resource-ops.ts`、`agent/ipc.handlers.ts`、`agent/crud.ts`、`workspace/ipc.handlers.ts`；Test：改写 `tests/agent/team-capability-respawn.test.ts`（重命名为 `team-capability-reconfigure.test.ts`）、`runtime-scope-stop.test.ts`、`team-scope-regression.test.ts`、`resource-ops-restart.test.ts`、`definition-impact.test.ts` 等受影响用例；新增 `tests/agent/runtime-reconfigure.test.ts`。

**Consumes:** T1 的 `reconfigure()` / `currentGeneration`。

**Interfaces（Produces）:**
```ts
// runtime-registry.ts
/** 重算某作用域的 AGENT_CONFIG 并喂给它的池（runner / 注册表键不动）。每个 await 后复核池仍在册 */
export async function reconfigureScopeRuntime(scope: RuntimeScope): Promise<void>;
/** 该成员的全部活作用域逐个重配置 */
export async function reconfigureMemberRuntime(instanceId: string): Promise<void>;
/** 某团队的全部活作用域逐个重配置 */
export async function reconfigureTeamRuntime(teamId: string): Promise<void>;
/** 某 workspace 全部在线成员逐个重配置（D11：Layer 2 分配增删） */
export async function reconfigureWorkspaceRuntime(workspaceId: string): Promise<void>;
```
`start-chain.ts` 抽出共享链 `buildMemberRuntimeOpts(instanceId, teamId: string | null): Promise<AgentRuntimeOpts>`（成员行 → def → provider → workspace → `resolveApiKey` → `buildSpawnOpts({ ..., teamId })`），`ensureMemberRuntime` 与 `reconfigureScopeRuntime` 共用。

**删除**（整段删，不留开关）：`pendingRespawn` / `pendingScopeRespawn` / `respawnWindows` / `lastMemberStops` / `stopEpoch` / `respawnScopeNow` / `dropPendingScopeRespawnOfMember` / `drainRespawnQueue` / `requestRespawnAfterIdle` / `requestRespawnForTeamScopes` 及测试后门 `__drainRespawnQueueForTest` / `__pendingScopeRespawnForTest` / `__addPendingScopeRespawnForTest`。`registerTaskDrivenRuntime` 的 `onIdle` 闭包只保留 `notifyRunnerIdle` + `armTeamScopeIdleTimer(scope)`。保留：`armTeamScopeIdleTimer`、`stopAgentRuntime` 两种目标、`liveScopesOf*`、`destroyScopeRuntime`。

**调用点（设计 §3.3）：**
| 位置 | 改为 |
|---|---|
| `resource-ops.ts` `callerRespawnOnIdle`（:546 附近）与成员自改（:705 附近） | `await reconfigureMemberRuntime(caller)`；返回值 `'next-turn'` 不变 |
| `resource-ops.ts` 非自改成员配置变更（:712 `stopAgentRuntime` 成员级） | `await reconfigureMemberRuntime(instanceId)`（不再 stop / start） |
| `agent/ipc.handlers.ts` `team:addCapability` / `removeCapability` | `void reconfigureTeamRuntime(teamId).catch(err => logger.warn(...))` |
| `agent/ipc.handlers.ts` `agent:updateDefinition` 的 `stoppedInstanceIds` | 空数组（不再停） |
| `crud.ts:625` 改定义触发的成员停止 | `reconfigureMemberRuntime(instanceId)` |
| `workspace/ipc.handlers.ts` `restartDefaultAgentInstance` | **删除该函数及调用**（D8） |
| `workspace/ipc.handlers.ts` `allocation:add` / `allocation:remove` | `void reconfigureWorkspaceRuntime(workspaceId).catch(warn)`（D11） |
| `plugin/reload.ts` | **不改**（停用 / 重载仍停，D5） |
| 成员移除 / 定义删除 / 团队解散 / 用户停止 | **不改** |

**Steps:**
- [ ] 写失败测试 `runtime-reconfigure.test.ts`（设计 §7 锁 6–9：基础 + 两个团队作用域各按自己的 `teamId` 重算、runner 对象不变；回合在跑时重配置该回合子进程未被 kill、归还后销毁、下一回合拿到新代际且 `runtimeConfig` 为新配置；自改立即重配置无归零等待、`'next-turn'` 不变；成员配置变更三条路径不再 `stopAgentRuntime`、`last_running` 不变）
- [ ] 跑红 → 实现入口与删除 → 调用点改接 → 改写受影响用例 → 跑绿
- [ ] `plugin/reload` 既有用例保持绿（锁 10 前半）；默认 agent 切换不再重启（锁 10 后半，改 `workspace` 相关用例）
- [ ] typecheck + 全量；提交 `feat: 配置变更改为池内重配置，删除归零边沿换芯（T2）`

## T3：回归锁收口

**Files:** Test `electron/tests/agent/config-generation-regression.test.ts`（新）；Modify `team-scope-regression.test.ts` 头注释矩阵（§12-3 / §12-12 / §12-14 的「换芯」锁改为「重配置」口径）。

- [ ] 设计 §7 十二条锁的对照矩阵写进头注释；补缺：D11 `allocation:add/remove` 触发 workspace 重配置；旧代际子进程泄漏专项（回合借出 → reconfigure → 归还 → 销毁，`spawnForAgent` 替身记录 kill）；grep 锁：被删符号在 `src` 与 `tests` 零引用。
- [ ] 全量 0 failed；提交 `test: 配置代际回归锁收口（T3）`

## 执行方式

subagent-driven：T1 → T2 → T3 各由 glm-5.3-flash 实现、glm-5.4 任务评审；全部完成后整分支评审 → 一轮修复波 → 快进 main。
