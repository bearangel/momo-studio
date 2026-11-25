# P4「清场」实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 删除后台派发族死代码与自动投递死路径，落实死通道/命名/注释裁定，补测试锁与文档作废注记——达成 spec §14 切片 4 完成标志：**全量测试 + typecheck 全绿；无死导出**。

**Architecture:** electron 主进程删除面为主（dispatch-wait bg 执行体族 / router-service 自动投递 / dispatch-registry 死原语 / 通道暴露层）+ renderer 两处不可达呈现 + 测试补强与既有问题修复。每个删除任务先「grep 零消费实证 → 删 → 目标套件 → 全量」；删除不触语义面（P1–P3 不变量已由回归锁固定）。

**Tech Stack:** 不变（Electron 主进程 CommonJS + React renderer；vitest）。

**Spec:** `docs/specs/2026-11-24-single-turn-response-design.md` §14 切片 4 + §15 文档关系。任务输入：`docs/analysis/2026-11-25-single-turn-response-p1-handoff.md` §四 · `-p2-handoff.md` §三 · `-p3-handoff.md` §二 · 矩阵 `.omo/feature-matrices/2026-11-24-single-turn-response.md` P4 表。

## Global Constraints

- **删除纪律**：每删一个符号前 `grep -rn "<符号>" electron/src renderer/src tests/e2e` 实证零生产消费（测试自养可随删）；删除后 `npx pnpm@9.0.0 typecheck` + 目标套件 + 全量 EXIT=0。禁止删跨切片仍被消费的符号（如 `abortStreamBySessionId` 被 session-lane 内部用——只删 IPC 暴露层）。
- **不留半成品**：删除后无死 import / 空拆卸调用 / 恒真断言（tests 里被删行为的锁改「不存在」断言，不是删断言了事）。
- electron 测试 `cd electron && node scripts/test.mjs <文件>`（**不写 run 前缀**）；renderer `cd renderer && npx pnpm@9.0.0 vitest run <文件>`；全量根 `npx pnpm@9.0.0 test`。
- TS strict 禁 any；注释中文；Conventional Commits 不动版本号（合入 main 时统一 alpha +1）；矩阵 gitignored 不进提交；文档修订进提交。
- **UI 唯一视觉项**（Task 4）：停止按钮 disabled+hover 微差——P2 级（确切值 `disabled:hover:bg-transparent disabled:hover:text-secondary`、单组件、无布局位移）→ 不做前置预览，**事后截图验收**（Task 7）。
- 不用 codegraph（索引对本 worktree 漂移——一律直读）。

## Review Focus（spec 沉默处按合理用户预期）

1. **bg 族删除误伤**：`executeGather`/`gatherWaiters` 与 `wait_chains` 泛化后的新等待路径是否有隐蔽耦合——删前调用方逐一核（含 cycle-guard / dispatch-task-ledger / warm-pool）。
2. **`__resetBgStateForTest` 拆卸链**（41 处引用跨测试）：3 个非锁定文件（cycle-lifecycle / cycle-dispatch-barrier / subtask-stop-cancel-chain）改拆卸调用后不得留空；其余随各测试文件退役。
3. **自动投递死路径删除后回执仍落库**：只删「回执 → 唤醒」通路，回执落库/D3 行/守卫消费面必须原样（P1 回归锁 cycle-sync-roundtrip 仍绿）。
4. **iserror-propagation 孤儿泄漏修复必须自身验证**：全量后本 worktree PPID=1 Electron 计数归零（修复目标是测试本身不泄漏，不是清理脚本）。
5. **文档注记与代码事实一致**：周期模型 spec §5.1/§5.4/§8.5/§9/§11 作废注记逐条对得上实际改了什么；评估备忘「保留两入口」作废；CHANGELOG 条目按研发账本口径。

---

### Task 1: bg 执行体族删除

**Files:**
- Modify: `electron/src/main/agent/dispatch-wait.ts`（`executeDispatchBg` / `executeGather` / `bgHandles` / `gatherWaiters` / `bgDispatchCallLinks` / `waitEntryFromBg` / `executeStatus` / `executeCancel` 及其私有依赖——以 grep 实证为准）
- Delete: `electron/tests/agent/dispatch-bg.test.ts`
- Modify: `electron/tests/agent/cycle-lifecycle.test.ts` / `cycle-dispatch-barrier.test.ts` / `subtask-stop-cancel-chain.test.ts`（`__resetBgStateForTest` 拆卸调用）
- Modify: `electron/src/main/agent/*`（`__resetBgStateForTest` 本体 + 导出随删；R16 校验 b 的 `bgHandles in_flight` 简化为 `pendingReplies.has`）

**Interfaces:**
- Consumes: 无（纯删除）。
- Produces: 删除后的编译面（无死导出）——Task 7 复核。

- [ ] **Step 1: 删前普查**——`grep -rn "executeDispatchBg\|executeGather\|bgHandles\|gatherWaiters\|bgDispatchCallLinks\|waitEntryFromBg\|executeStatus\|executeCancel\|__resetBgStateForTest" electron/src electron/tests` 全量调用盘点；逐一确认「生产消费为零 / 仅测试自养 / 守卫与账本无耦合」并记入报告。
- [ ] **Step 2: 删除 + 拆卸链改调用**（3 个非锁定测试文件）；R16 校验简化。
- [ ] **Step 3: 验证**——`cd electron && node scripts/test.mjs` 全量（此套件最重，直接全量）→ 期望 0 failed；根 `npx pnpm@9.0.0 typecheck`。
- [ ] **Step 4: 复查死导出**——`grep -rn "<各已删符号>" electron/src renderer/src tests/e2e` 零命中（注释除外）。
- [ ] **Step 5: Commit** `refactor(agent): 删除后台派发执行体族死代码（P4 清场）`

### Task 2: 自动投递死路径 + MessageList 不可达分支 + B-1 标记

**Files:**
- Modify: `electron/src/main/agent/router-service.ts`（`deliverAcceptanceToPm` 方法 + 自动投递机器中通往唤醒的死路径——只删唤醒通路，回执落库保留）
- Modify: `electron/src/main/agent/router-bootstrap.ts`（acceptance sink 装配删除）
- Modify: `renderer/src/components/im/MessageList.tsx`（生产不可达的 `LaneBlock` 分支——先实证不可达再删；`LaneBlock` 若另有消费者则保留组件）
- Modify: `electron/src/main/agent/cycle-*`（B-1 兜底组「全部完成」标记——bg 链消失后失去触发条件，按评估备忘 §四 删除）

**Interfaces:**
- Consumes: Task 1 删除后的 bg 族状态（`pendingReplies` 只剩同步等待）。
- Produces: 回执落库路径不变（D3 行/守卫消费面原样）——回归锁 `cycle-sync-roundtrip` / `cycle-closing-*` 全绿即证。

- [ ] **Step 1: 删前实证**——`deliverAcceptanceToPm` 全仓消费盘点（只应剩 bootstrap 装配 + 注释）；`LaneBlock` 在 MessageList 的分支可达性论证（P1 交接 §四「生产不可达」+ `locate-message` 判定链直读）；B-1 标记触发条件的生产者是否存在。
- [ ] **Step 2: 删除**（保留回执落库与消费面）。
- [ ] **Step 3: 验证**——electron 目标套件（cycle-sync-roundtrip / cycle-closing-roundtrip / cycle-closing-guard / dispatch-auto-delivery）+ renderer（MessageList / LaneBlock）+ 根 typecheck。
- [ ] **Step 4: Commit** `refactor(agent): 删除自动投递唤醒死路径与不可达呈现（P4 清场）`

### Task 3: 死 API / 死通道裁定落实

**Files:**
- Modify: `electron/src/main/agent/dispatch-registry.ts`（删 `cancelByPmStream`）+ `electron/tests/agent/dispatch-registry.test.ts`（对应例删）
- Modify: `electron/src/preload/index.ts`（删 `abortStream` 暴露）+ `renderer/src/ipc/types.d.ts`（删成员）+ `electron/src/main/agent/stream-relay.ts`（删 `agent:abortStream` handler 与注册——**保留 `abortStreamBySessionId` 内部函数**，session-lane 在用）

**Interfaces:**
- Produces: IPC 通道面 = `session:stopAll` / `dispatch:cancelChain` / 其余会话面（`agent:abortStream` 三端消失）；Task 4（P2）的精确集合锁测试若断言通道数需同步更新。

- [ ] **Step 1: 删前普查**——`cancelByPmStream`（生产零消费实证）；`agent:abortStream`（renderer 生产零消费；主进程仅 session-lane 直调函数）；确认 `interrupt-ipc.test` 通道集合锁不受影响或需更新。
- [ ] **Step 2: 删除三层**（preload / types / handler+注册）；测试 mock 里的 abortStream 引用清理。
- [ ] **Step 3: 验证**——electron（dispatch-registry / stream-relay / interrupt-ipc / session-lane 相关）+ renderer 全量 + 根 typecheck。
- [ ] **Step 4: Commit** `refactor(ipc): 删除死通道 agent:abortStream 暴露与死原语 cancelByPmStream（P4 清场）`

### Task 4: 命名/注释族 + P3 残留小修 + UI 微差

**Files:**
- `electron/src/main/task/human-answer-inject.ts`（`resolveWakeTarget` → `resolveDeliveryTarget`，含 remote-intervene-bridge 注释引用同步）
- `HumanAnswerKickoff` / `setHumanAnswerKickoff` → 去 Kickoff 字样（grep 9 处，以实际为准）
- 旧方法名注释漂移 6 文件（messages/repo.ts、human-answer-inject、quota-resume、agent-runner、dispatch-task-ledger、cycle-sync-roundtrip）
- 「三类→两类」、两处 describe「唤醒」标题（以 grep 为准）
- P2 注释簇：`abort-inflight-tool.test.ts:5` / `dispatch-task-ledger-terminal-skip.test.ts:4`（历史叙事补「旧入口已随 P2 退役」）；`cycle-sync-roundtrip` 头注释「无收尾轮零新行」+ 硬编码 `:715` 行号
- `renderer/src/components/im/RunPanel.tsx:346` 注释纠偏（「el===null 即清」事实陈述，非条件分支）
- `renderer/src/components/im/SubAgentEntry.tsx` aria-label 末端追加 metaText（a11y：耗时/工具次数进可达名）
- `renderer/src/components/im/MentionInput.tsx` 停止按钮 `disabled:hover:bg-transparent disabled:hover:text-secondary`（P2 级 UI 微差，事后截图验收）

- [ ] **Step 1: 普查**——每个改名/注释项 grep 实证位置与引用；`insertMessageRowsWithTaskPrefix` 已零命中（P4-R3：stale 跳过，报告标注）。
- [ ] **Step 2: 改名/注释/UI 微差落地**（改名全仓一致；注释表述与代码事实一致）。
- [ ] **Step 3: 验证**——相关 electron 套件 + renderer（MentionInput / SubAgentEntry / RunPanel）+ 根 typecheck。
- [ ] **Step 4: Commit** `refactor: 命名与注释族清理（唤醒→投递/Kickoff 去名/注释漂移）`

### Task 5: 测试补强族（P1 十一项）

**Files:** 按条目就近落（`electron/tests/agent/*` / `electron/tests/integration/*` / `electron/tests/task/*`；以 P1 交接 §四「测试补强族」为准）

条目：①中断链迟到回执不 warn 单测 ②`completedToolResult` 四文件去重 ③守卫联动查询发出断言 ④错误路径零行断言 ⑤`progressPct` 透传 ⑥Task 12 的 -1 分支（`tools===undefined`） ⑦`followup_round` 无 open 周期开新周期防回潮用例 ⑧`ChainReceipt.status` 收窄 `Exclude<ReplyStatus,'injected'|'cycle_ended'>` ⑨`[taskId]` 改调 `registeredCycleChainIds` ⑩`listUndecidedCycleChains` 判定即登记收口函数 ⑪prompt-hints 第二用例锁内容不变

- [ ] **Step 1-3: 逐条红→绿**（每条：先写断言（当前实现下应绿或红——补强项多为锁现状，若红则报 NEEDS_CONTEXT 不硬改实现）→ 跑 → 记录）；⑧⑨⑩为类型/口径收窄，随 typecheck 验证。
- [ ] **Step 4: 验证**——受影响套件 + 根 typecheck；**不得弱化既有断言**。
- [ ] **Step 5: Commit** `test: 测试补强族（P1 交接清单十一项）`

### Task 6: 测试补强族（P2/P3）+ 既有问题修复

**Files:**
- P2：`MentionInput.test` ⑦`vi.getTimerCount()===0` / ⑧失败后 `toBeDisabled`；`BudgetRenewalCard.test` 重试成功旧 error 清除；`stop-all-emergency.test` stopAll ②→③ 时序探针
- P3：锁 12 用例迁 `MessageList.test`（P4-R4）；墙钟精确秒值体检（未冻结 describe）
- 既有问题：`electron/tests/mcp/iserror-propagation.test.ts` 修复自身泄漏（全量后 PPID=1 归零）；`electron/tests/hub/view-server.test.ts` 并发时序 flaky 定位（P1 交接记名：三次全量两次偶发）——修复测试或产品侧竞态；`tests/e2e/hub-distribution.spec.ts` 既有 6 条 lint error 清理

- [ ] **Step 1: 逐项落地**（flaky 项先复现再修——momo-debug-rules）。
- [ ] **Step 2: 验证**——目标套件 + **全量后孤儿计数校验**（`ps -axo pid,ppid,command | awk '$2==1 && /dispatch-scheduling-p4-cleanup/'` 复检 0）。
- [ ] **Step 3: Commit** `test: 测试补强与既有问题修复（P2/P3 清单 + 孤儿泄漏 + flaky）`

### Task 7: 文档修订 + 全量 + 矩阵回填 + 收尾核对

**Files:**
- `docs/specs/2026-11-22-conversation-cycle-model-design.md`（§5.1/§5.4/§8.5/§9/§11 作废注记，逐条对代码事实）
- `docs/analysis/2026-11-23-dispatch-dual-path-assessment.md`（「保留两入口」结论作废注记）
- `CHANGELOG.md`（v2.x 研发账本条目：单回合应答模型 P1–P4）
- 矩阵 `.omo/feature-matrices/2026-11-24-single-turn-response.md`（W5 P4 行回填，gitignored）

- [ ] **Step 1: 文档注记**（每条注记引用实际 commit/代码位置）。
- [ ] **Step 2: 全量**——根 typecheck + 根 test（双 ws EXIT=0）；孤儿清理记录；renderer/e2e flaky 若现则隔离复跑。
- [ ] **Step 3: 无死导出核对**——对 P4 全部已删符号 grep 零命中；矩阵 P4 行 W5 回填（测试名/提交哈希/声明级归口项标注）。
- [ ] **Step 4: Commit** `docs: 周期模型 spec 与评估备忘作废注记 + CHANGELOG（P4 清场）`

## 我的裁定（P4-R，实施中不得静默偏离）

| # | 裁定 | 依据 |
|---|---|---|
| P4-R1 | `agent:abortStream` 删三层暴露（preload/types/handler+注册），保留 `abortStreamBySessionId` 内部函数（session-lane 在用） | 矩阵 P4 行（renderer 生产零消费）+ 死代码原则 |
| P4-R2 | `dispatchRegistry.cancelByPmStream` 删除（仅测试自养）；`cancelBySession` 保留（stopAll 消费） | P2 终审 M-2 登记 + grep 实证 |
| P4-R3 | `insertMessageRowsWithTaskPrefix` 已零命中 → stale 跳过（不追认不存在的项） | 2026-11-25 实测 grep |
| P4-R4 | 锁 12 用例从 `AgentStreamBubble.test` 迁 `MessageList.test`（归属） | P3 终审 M / 台账 parked |
| P4-R5 | `view-server` flaky：先复现定位；确认为测试侧竞态则修测试，产品侧竞态则修产品；不得用 skip 掩盖 | momo-debug-rules 先复现后修复 |
| P4-R6 | rolled 行「status 仍 streaming」的状态行 live 泄漏（异常数据边缘）→ 不修，文档注记 | P3 复审观察 |
| P4-R7 | 组级定位精化（回落键与段实际周期无强关联）→ 不修（spec 只承诺组级定位） | P3 终审残留裁定 |
| P4-R8 | `closeSessionHumanRequests` 的 human:changed 推送 → 不修（P2-R6：等用户反馈） | P2-R6 |
| P4-R9 | 定格跨重挂载失真（需数据层）→ 不修，文档注记 | P3 终审 M-5 |

## 验收（spec §14 切片 4 完成标志）

全量测试 + typecheck 全绿；无死导出（P4 已删符号 grep 零命中）；矩阵 P4 行 W5 回填；P2 级 UI 微差事后截图对照。
