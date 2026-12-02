# 2026-12-02 WarmPool 配置代际（池内换芯）设计

> 状态：**已批准并实施**（用户 2026-12-02 批准，含 D11「按推荐做」；同日在分支 `feat/warm-pool-config-generation` 实施：T1 池子代际 → T2 注册表重配置入口与删旧机制 → T3 回归锁）。实施期修订见附录 A 末尾的「实施期补充」。
> 取代：`2026-12-01-team-scoped-capabilities-design.md` §4.6 / §4.7 的「换芯队列两态」与「非团队配置变更立即全停」——本设计落地后，那两节的机制整体删除，附录 C 的 D14 / D15 / D23 / D26 随之作废。
> 文中「用户裁定」= 用户明确决定；「设计者裁定」= 设计者替用户决定，用户可否决。

## 0. 一句话

改配置不再「停掉进程池重建」，而是让进程池自己分代：新回合只用新代际的子进程，正在跑的旧代际回合跑完自然退出。**零等待、不杀任何在跑回合、运行时对象不换。**

## 1. 问题

`WarmPool` 的启动配置在池子创建时被 spawn 闭包捕获（`runtime-registry.ts` `registerTaskDrivenRuntime`），池子孵出的每个子进程都带同一份 `AGENT_CONFIG`。于是「换配置」= 「换池子」；换池子又不能杀在跑回合 → 只能等池上全部回合归零（团队作用域设计 §4.6）。后果：

- 同一个池里只要有一个长任务在跑，这个成员在其他会话里的新回合都拿不到新配置。
- 用户主动改配置走的是「立即全停」（D12），会打断团队会话的在途回合。

## 2. 用户的模型（已确认）

- 改配置后，**正在跑的那一轮不变**（用旧工具面跑完），**下一轮起用新配置**；新会话的第一轮也是新配置。
- 不接受「等同池所有在跑回合结束」；也不接受打断在跑回合。

## 3. 方案

### 3.1 `WarmPool` 加代际（`electron/src/main/agent/warm-pool.ts`）

```ts
export interface WarmRuntime { child; spawnedAt; agentId; generation: number }   // 新增字段

export class WarmPool {
  private generation = 0;
  /** 换配置：代际 +1 → 清掉空闲的旧代际进程（预热池条目 + 常驻条目）→ 按当前 spawn 配置补预热 */
  async reconfigure(): Promise<void>;
}
```

规则（每条都有用例锁）：
1. **代际在 spawn 开始时捕获**（`const gen = this.generation` 放在 `await this.spawn()` 之前）：换配置时已在途的预热子进程，即便晚于代际自增才孵出来，也标为旧代际。
2. **`acquire` 只发当前代际**：预热条目是旧代际 → 销毁并跳过；常驻条目是旧代际且**未被借出** → 销毁并跳过；常驻条目是旧代际但**借用计数 > 0**（有回合正在用）→ 跳过、不销毁（最后一个借者归还时再按代际销毁）；都没有 → 现孵（新代际，冷启动由这一回合承担）。
3. **`releaseResident` 旧代际 → 直接销毁**（不放回常驻表）；新代际照旧。
4. **借出标记**（设计者裁定 D5，实施期修订 D16 改为借用计数）：常驻条目记 `borrowCount`，`acquire` 借出 +1、`releaseResident` 对当前常驻条目 −1，`release` / `evict` / 空闲回调整条删除；计数 > 0 时不重武装、不杀。既有「借出后条目仍在表里」的锁不动——`reconfigure` 据此跳过在跑回合正在用的常驻条目，不杀它。
5. **`reconfigure()`**：**同步**部分先做 `generation += 1`（之后任何 `acquire` 都不会再拿到旧代际）；再异步：若有在途的 `warm()` 先等它结束 → 清掉全部旧代际且未被借出的预热条目与常驻条目（kill；在跑回合借走的子进程不动）→ **返回**；补预热 `warm()` 在后台进行（设计者裁定 D7：调用方拿到「代际已换」即可，不为预热等握手；下一个回合若撞上空池就现孵）。幂等：连续两次 `reconfigure` 只是代际再 +1。
6. **`destroyAll()` 是终态**（设计者裁定 D6）：置 `disposed`；之后任何在途 `warm` / `replenish` / `acquire` 晚到的子进程立即 kill、不入池；`acquire` 对已 dispose 的池抛错（调用方的 ensure 路径会建新池）。今天 `destroyScopeRuntime` / `destroyTaskDrivenRuntime` / 关机路径都是销毁即丢弃，不会复用，语义不变。
7. `evict` / `release` / 常驻空闲计时器不变。

### 3.2 注册表：换配置入口（`runtime-registry.ts`）

```ts
/** 重算某作用域的 AGENT_CONFIG 并喂给它的池（runner / 注册表键不动） */
export async function reconfigureScopeRuntime(scope: RuntimeScope): Promise<void>;
/** 该成员的全部活作用域逐个重配置（每个作用域按自己的 teamId 重算——团队作用域保留团队能力） */
export async function reconfigureMemberRuntime(instanceId: string): Promise<void>;
/** 某团队的全部活作用域逐个重配置 */
export async function reconfigureTeamRuntime(teamId: string): Promise<void>;
```

- 池的 spawn 闭包改为读 `scopeConfigs.get(key)`（模块级 `Map<runtimeKey, AgentRuntimeOpts>`）而不是捕获构造时的 `opts`；`reconfigureScopeRuntime` 先 `scopeConfigs.set(key, newOpts)` 再 `pool.reconfigure()`。**顺序不可反**（设计者裁定 D4）：先写配置再抬代际——两步之间来取进程的回合会拿到「新配置、旧代际」的子进程（只是归还时被多销毁一次，无害）；反过来会出现「旧配置、新代际」的子进程常驻池中，那就是真 bug。
- `newOpts` 经既有链路重算：成员行 → def → provider → `resolveApiKey` → `buildSpawnOpts({ ..., teamId: scope.teamId })`（与 `ensureMemberRuntime` 同一条链，抽成共享函数，不复制）。
- 未建立的作用域不处理（首次拉起自然读到新配置）。重算失败只 warn（旧代际继续服务，下次拉起 / 下次换配置自愈）。
- 每个 `await` 之后复核 `agentWarmPools.get(key) === pool`：不等说明期间作用域已被停止 / 解散，放弃后续步骤（配合 §3.1 规则 6 的终态池，不会留下幽灵进程）。

### 3.3 调用点替换

| 触发 | 今天 | 改为 |
|---|---|---|
| agent 自改能力（`resource-ops.ts` `callerRespawnOnIdle` 两处） | 登记到归零边沿，边沿上全停 | `await reconfigureMemberRuntime(instanceId)`（至少等到代际已换；在跑回合不受影响，`'next-turn'` 语义成立） |
| 团队能力增删（`team:add/removeCapability`） | 空闲立即换芯 / busy 登记 | `void reconfigureTeamRuntime(teamId).catch(warn)` |
| 成员能力 / 模型变更（`crud.ts:625` 改定义、`resource-ops.ts:712` 改成员 delta） | `stopAgentRuntime({kind:'member'})` 全停 + 重启基础 | `reconfigureMemberRuntime(instanceId)` |
| **插件停用与插件重载**（`plugin/reload.ts`） | 全停 | **改为「先失效 MCP 池、再逐成员池内重配置」**（2026-12-02 修订 D9：`getOrStartMcp` 的插件守卫封住「旧代际在跑回合复活已停用 MCP」后，停用 / 重载不再停机；撤销语义的边界见 D9） |
| 默认 agent 切换（`workspace/ipc.handlers.ts` `restartDefaultAgentInstance`，即原「workspace 配置变更」路径） | 全停 + 重启 | **删除这次重启**（设计者裁定 D8）：默认 agent 标志自 v25 起不进 `AGENT_CONFIG`，这次重启只为「刷新快照」、无任何效果；留着只会让最常用实例每次切换都冷启动一代 |
| workspace 级能力分配增删（`allocation:add / remove`，Layer 2） | **今天不触发任何刷新**——改了要等下次冷启动才生效 | 可选（设计者裁定 D11，待用户定）：`reconfigureWorkspaceRuntime(workspaceId)`——对该 workspace 全部在线成员逐个重配置，让「工作空间共享能力」也是下一轮生效 |
| 成员移除、定义删除、团队解散、用户点停止 | 停 | **不变**（仍停——这些是真正的停止） |

分类规则（设计者裁定 D1）：**只有 `AGENT_CONFIG` 变了的路径走重配置；`AgentRunner` 构造参数（`agentUserId` / `workspaceId` / `workspaceDir`）变了的路径仍停**（实现时核实：这三者今天没有可变的写路径——`workspace.directoryPath` 无 UPDATE 语句；若将来加了，走停）。~~撤销类变更（停用插件）仍停~~ 2026-12-02 修订：停用插件改走重配置（D9，桥侧守卫到位后）。实现时逐个调用点按这条规则判定并在注释里写明。

**返回契约**（设计者裁定 D10）：`resource-ops` 的 `restarted` / `effectiveFrom: 'next-turn'` / `'next-turn'` 等 LLM 可见的工具结果字段**保持原名原值**——`'next-turn'` 仍为真（下一轮生效），`restarted: true` 的含义改为「运行时已重配置」（注释写明）；`agent:updateDefinition` 的 `stoppedInstanceIds` 改为空数组（不再停）。锁这些形状的既有用例按新语义改断言（从「stopAgentRuntime 被调」改为「reconfigureMemberRuntime 被调、stopAgentRuntime 未被调」）。

### 3.4 删除的机制

`pendingRespawn` / `pendingScopeRespawn` / `respawnWindows` / `lastMemberStops` / `stopEpoch` / `respawnScopeNow` / `drainRespawnQueue` / `requestRespawnAfterIdle` / `requestRespawnForTeamScopes` 及其测试后门——整体删除。保留：`armTeamScopeIdleTimer`（空闲回收，与配置无关）、`stopAgentRuntime` 的两种目标、`liveScopesOf*`、`runnerFor` 单一解析器、`runner-lookup-lock`。

## 4. 行为表（改后）

| 场景 | 正在跑的回合 | 同池其他会话的下一轮 | 新会话第一轮 |
|---|---|---|---|
| 快速会话池空闲时改配置 | — | 新配置 | 新配置 |
| 快速会话池有回合在跑时改配置 | 跑完（旧配置） | **新配置**（可能现孵一个新进程：macOS 数百毫秒，Windows 数秒） | 新配置（同上） |
| 团队能力增删 | 该团队会话在跑的回合跑完 | 该团队会话下一轮新配置；别的队伍不受影响 | 新配置 |
| agent 自改 | 它自己这一轮跑完 | 新配置 | 新配置 |

唯一的妥协：改配置后的**第一个新回合**若恰好没有现成的新代际预热进程，要等一个冷启动。预热会立刻补上，所以通常只有第一个回合撞上。

## 5. 非目标

- 不改 `AgentRunner`（它不持有能力配置，`acquire` / `releaseResident` 调用不变）。
- 不改注册表键、车道、回执投递、派发链。
- 不做「改配置时重置子进程内部状态」（旧代际进程跑完即销毁）。
- 跨节点（momo-hub）会话不在范围。

## 6. 风险与防线

| 风险 | 防线 |
|---|---|
| 旧代际子进程泄漏（换配置后既不在表里也没被杀） | 在跑回合借走的常驻条目带借用计数，最后一个借者归还时 `releaseResident` 按代际销毁；`destroyAll` / `evict` 兜底；用例锁「换配置后旧代际归还必销毁」 |
| `reconfigure` 误杀在跑回合正在用的常驻条目 | 借用计数 + `acquire` 对「旧代际且计数 > 0」只跳过不销毁；用例锁 |
| `reconfigure` 与在途 `warm()` 竞态 → 旧代际条目漏清 | 代际在 spawn 开始时捕获 + `reconfigure` 先等在途 `warm` 再清；用例锁 |
| 并发停止撞上在途 `reconfigure` / `warm` → 幽灵进程 | `destroyAll()` 终态化（`disposed`），晚到子进程立即 kill；注册表每个 `await` 后复核池仍在册；用例锁 |
| 停用插件后被旧代际在跑回合复活 MCP | `getOrStartMcp` 的插件守卫（MCP 按需启动唯一入口）+ 停用时同步逐出该插件全部 MCP 的池条目（D9 修订）；插件工具 / 技能在旧代际回合内仍可用到回合结束——见 D9 的撤销边界 |
| 误把真正的停止改成重配置（成员移除 / 删除定义） | 调用点按 §3.3 规则逐个分类；既有停止用例不动 |
| 第一个新回合冷启动（Windows 数秒） | 可接受（比等长任务好）；`reconfigure` 返回后后台补预热 |

## 7. 回归锁

1. `reconfigure` 杀空闲旧代际（预热 + 未借出常驻）、代际同步 +1、后台补新代际。
2. `acquire` 只发当前代际；旧代际预热条目被销毁而非发出；旧代际且借用计数 > 0 的常驻条目被跳过而非销毁（新回合现孵新代际）。
3. `releaseResident` 旧代际 → 销毁；新代际 → 入常驻表且借用计数为 0。
4. 在途 `warm()` 晚于代际自增孵出的子进程标为旧代际并被清掉。
5. `destroyAll` 后在途 `warm` / `replenish` 晚到的子进程被 kill、不入池；`acquire` 对已 dispose 的池抛错。
6. `reconfigureMemberRuntime` 对基础 + 两个团队作用域各按自己的 `teamId` 重算（团队作用域的 `mcpNames` 含团队能力、基础不含），runner 对象不变。
7. 回合在跑时重配置：该回合的子进程未被 kill，跑完归还后销毁；下一回合拿到新代际且 `runtimeConfig` 为新配置。
8. 自改类 op 立即重配置、不再有归零边沿等待（`resource-ops` 两处）；`'next-turn'` 返回值不变。
9. 成员能力 / 模型变更、workspace 配置变更三条路径不再 `stopAgentRuntime`：在跑回合不中断、`last_running` 不变。
10. 插件停用 / 重载改为失效池 + 重配置（`stopAgentRuntime` 未被调；`invalidateMcpByName` / `stopMcp` 先于重配置；桥侧守卫拒绝拉起已停用插件的 MCP——`tests/plugin/plugin-mcp-guard.test.ts` 含真池闭环锁与阴性对照）；默认 agent 切换不再重启任何运行时。
11. 成员移除 / 定义删除 / 团队解散 / 用户停止仍停（既有用例保持绿）。
12. `runner-lookup-lock` 与空闲回收用例保持绿；删除的机制无残留引用（grep 锁）。

## 8. 工作量

`WarmPool` 改造 + 用例（0.5 人日）；注册表重配置入口 + 调用点替换 + 删除旧机制 + 用例（1–1.5 人日）；设计 / AGENTS.md 更新与评审（0.5 人日）。合计约 **2–2.5 人日**。分两步提交：先池子（独立可合、行为不变），再换入口与删旧机制。

## 附录 A 裁定

**用户裁定**
- U1 走丙（池内代际），不走甲（逐作用域归零换芯）或蓝绿双池。
- U2 改配置后正在跑的回合不变、下一轮起新配置、新会话第一轮新配置；接受第一个新回合可能冷启动。

**设计者裁定（可否决）**
- D1 调用点分类规则：只有 `AGENT_CONFIG` 变了的走重配置；`AgentRunner` 构造参数变了的仍停。
- D2 删除归零边沿换芯的全部机制，不保留开关。
- D3 重算失败只 warn、旧代际继续服务。
- D4 `reconfigureScopeRuntime` 的两步顺序：先写新配置、再抬代际（见 §3.2）。
- D5 常驻条目加借出标记（实施期修订 D16：布尔 `inUse` → 借用计数 `borrowCount`）；`reconfigure` / `acquire` 对「旧代际且有借者」只跳过不销毁。
- D6 `WarmPool.destroyAll()` 是终态（`disposed`）：晚到子进程立即 kill、不入池。
- D7 `reconfigure()` 在代际已换、空闲旧代际已清后即返回；补预热在后台。
- D8 删除「切换默认 agent 时重启运行时」——该标志自 v25 起不进 `AGENT_CONFIG`，重启无效果。
- D9 ~~插件停用 / 重载保留停机路径~~ **已被取代（2026-12-02，分支 `fix/post-merge-minors` T4）**：`getOrStartMcp`（MCP 按需启动的唯一入口：mcp:start / spawner 桥 / callTool 池 miss 全经它）增加插件守卫——`config.source === 'plugin'` 且所属插件在该 workspace 停用 → 拒绝拉起。守卫到位后，插件停用 / 重载从「停机重建」改为「先失效 MCP 池、再逐成员池内重配置」。**撤销语义的边界（整分支评审核实，用户须知）**：MCP（守卫 + 逐出）、hooks（`removePluginHooks`）、service（`stopPluginService`）在停用瞬间撤销；**插件工具与插件技能在旧代际在跑回合内仍可执行到该回合结束**（`pluginTools` / 插件 skills 在 spawn 时定型，回合开始时子进程内 `require`，无逐次启停复核）——改前的停机重建会立刻打断该回合。这是「改配置不停机」的有意取舍；若用户要求停用时立刻撤销工具，`rebuildWorkspaceRuntimes` 加 `mode: 'stop' | 'reconfigure'`、停用方向保留 `stopAgentRuntime({kind:'member'})`（代价是重新引入杀在跑回合）。
- D10 LLM 可见的工具结果字段保持原名原值（`restarted` / `'next-turn'` / `effectiveFrom`），`stoppedInstanceIds` 改为空数组；既有锁形状的用例按新语义改断言。
- D11（可选，待用户定）workspace 级能力分配增删（`allocation:add/remove`）今天不触发任何刷新、要等冷启动才生效；可顺手接 `reconfigureWorkspaceRuntime(workspaceId)`，让 Layer 2 也是下一轮生效。（用户 2026-12-02 裁定：按推荐做。）

**实施期补充（2026-12-02，任务评审核实）**
- D12 `releaseResident` 对已 dispose 的池不接收归还（直接销毁）——规则 6 的精神落到归还路径；`acquire` 冷启动 `await` 后的 `disposed` 复核有专项回归锁。
- D13 **同键重配置按运行键串行**（`scopeReconfigureChains`，后发起者赢）：并发两次重配置各自读到不同 DB 快照时，「后完成者赢」会让旧配置后写并再抬一次代际——keytar 原生调用的完成序不可控。串行后每次重算都在前一次落定后读 DB。
- D14 `dispatchNotice` 三行 LLM 可见文案改为如实措辞（已无「重启」/「respawn」），`restarted` / `effectiveFrom` 字段名与值不变。
- D15 `reconfigureWorkspaceRuntime` 用内联 SQL 取 `last_running = 1` 的成员（与 `listMembers` 等价，少一次 JOIN）。
- D16 **常驻条目的借出标记从布尔 `inUse` 改为借用计数 `borrowCount`**（整分支评审 Important 1）：并发回合可共用一个常驻子进程（既有行为保留），`acquire` 借出 +1、`releaseResident` 对当前常驻条目 −1——计数仍 > 0 时不重武装空闲计时器、不杀；最后一个借者归还时旧代际销毁、新代际重武装；`reconfigure()` 第 3 步只杀计数为 0 的条目。布尔版本在「A 借出 → B 共用 → A 先归还」的时序下会把 B 的进程暴露给空闲计时器或被 reconfigure 杀掉。
- D17 `allocation:add/remove` 幂等重复（`changes === 0`）时跳过重配置（否则无效变更也会抬代际、杀光在线成员的预热进程）。
- D18 `agent:updateDefinition` 的重配置改为 fire-and-forget（与 `team:addCapability` 同款），返回候选清单；自改工具调用仍 `await`（保证 `'next-turn'` 为真）。
- D19 重算失败时结果形状如实：`reconfigureScopeRuntime` 返回成败、`reconfigureMemberRuntime` 返回失败的作用域键；`resource-ops` 在失败非空时附 `notice`（D10 允许加字段）——此前 `restarted: true` / `'next-turn'` 在 keytar 失败或 def 无 provider 时会对 agent 说谎。
- D20 串行链环加结构性防御（`.then(runIt, runIt)`），不再依赖被调方的 catch-all 才不断链。
- D21 **触发源扩展**（2026-12-02，T3）：技能更新（`opUpdateSkill`）、MCP 更新（`opUpdateMcp` 含 OAuth 401 已写入出口）、供应商更新（`provider:update`）、成员 API key override（`agent:setMemberApiKeyOverride`）、技能上传安装（`skill/zip-uploader.ts`，含部分落盘也触发）、git 导入（`skill/git-import.ts`）、市场安装器（`marketplace/installer.ts`）写成功后均接 `reconfigureAllRunningMembers()` / `reconfigureMemberRuntime()`（fire-and-forget + 部分失败汇总 warn）；`update_skill` 工具描述同步为「`needsRestart` 为兼容字段、恒无需重启、已发起重配置」。**MCP 连接字段编辑（设置界面两条写路径与 `opUpdateMcp`）不接重配置**（整分支评审修订）：AGENT_CONFIG 里与 MCP 相关的只有 `mcpNames`，编辑 transport / url / headers 不改变它，真正生效的是池驱逐（`evictMcpByName` / `updateMcpEntry` 内）——接重配置只会抬一次无效代际、杀掉全部空闲预热进程。
- 已知限制（2026-12-02 `fix/post-merge-minors` 分支收尾口径）：已解决——「覆盖归还」不顶掉有借者的条目（T1，连带无借者的旧条目改销毁不再留孤儿）；四条「仍靠冷启动生效」的写路径与第二批（技能上传 / git 导入 / 市场安装器）全部接入重配置（T3 / T6，D21）；停用插件的桥侧守卫（T4，D9）；`buildMemberRuntimeOpts` 迁出为叶子模块 `member-runtime-opts.ts`（T6，调用期动态 import 纪律随之删除）；聚合入口丢弃失败清单（T2）；会话列表团队名改 JOIN、链止损单次 get、常驻判定按作用域、store 三 action 单测（T5 / T6）。**仍留后续**：`agent:updateDefinition` 只改 name / description / icon 时仍会重配置（未按字段 diff）；全量重配置在循环调用方（市场安装器逐包、镜像落装逐 slug）无尾沿合并；`hub/mirror-applier` 的启用方向（修复波并入）；停用后旧代际回合内插件工具 / 技能仍可用到回合结束（D9 的边界，待用户裁定）；成员 / 定义级 `CapabilityTabs` 同款候选池滤法可能有隐形引用；`update_mcp` 未限制 custom 源、`setMcpEnabled` 不触发重配置。
