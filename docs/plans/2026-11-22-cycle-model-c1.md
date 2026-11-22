# 对话周期模型 C1（执行层：同步派发 + 注入 + 中止）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development。步骤用 checkbox 跟踪。
> **Goal:** 落地 spec `docs/specs/2026-11-22-conversation-cycle-model-design.md` §4/§5——dispatch 周期化同步等待（去 stage 超时）、挂起可中断注入（裁决/用户输入共用）、队长常驻扩展、周期中止与硬超时、cycle_anchor 数据地基。
> **Architecture:** 不新建挂起机制——`waitForTaskReply` 的 Promise 挂起已是生产先例；C1 做三件事：①等待的周期化（周期内无 stage 超时，settle/周期事件才 resolve）②等待可中断（cycle-inject IPC race，注入时 pending 工具以 injected 标记返回、pendingSteers 自然 drain、下一轮 LLM 决策）③周期数据地基（cycle_anchor 锚点行 + hasOpenCycle 查询 + 中止/超时端点）。
> **Tech Stack:** 同 P1-P3（TS strict / vitest / better-sqlite3）。spec 决议④⑥修正版在案（立即注入 / tool_budget 已剥夺不变）。

## Global Constraints

- Node 24；`cd electron && npx pnpm@9.0.0 vitest run <file>`；tests/task 加 `--pool=forks`；renderer 不涉
- TS strict：禁 any/as any/@ts-ignore；注释中文；Conventional Commits；不动版本号
- typecheck 增量口径（基线 6 错外零新增）；运行中 dev app 不触碰（worktree 内测试内存库）
- runtime-entry.ts（2926 行，子进程 CommonJS）**零 electron 运行期依赖**（G3 门禁）
- 生命周期写路径经 lifecycle-runs 唯一写者；messages 落库经 repo insertMessage

## 实施裁定（C1 期）

1. **注入=可中断等待而非轮内 mini-LLM**：cycle-inject 到达 → race 唤醒等待 → pending dispatch 工具以 `{status:'injected', note}` result 返回 → agent 循环进入下一轮（pendingSteers 已在轮边界 drain——L1460 既有机器）→ 队长在**正常下一轮**里决策（记录/中断重派/确认终止）→ 再派发继续等待。不造「挂起体内嵌 LLM 调用」的特殊机器——复用自然循环，spec §5.3 的「中间轮」即此。
2. **多链并行即周期屏障**：`Promise.allSettled` 并行段（runtime-entry L2007-2029）在周期语境下就是 spec §4 的派发态——全部 settle（含 injected/中断）才进聚合。
3. **dispatch_bg 不动**：异步逃生口原样（不进屏障，回执仍走 routeUserChat 唤醒——P2 机器保留）。
4. **周期开启判定在主进程 routeUserChat**：无未闭合锚点行的用户消息 → 落 cycle_anchor 行（cycleNo 递增）再派发队长；有 → 注入路径。

## 锚点速查（探索实证）

- 挂起先例：dispatch-wait.ts `waitForTaskReply` L340-392（pendingReplies Map，注册先于事件发送防竞态）；渐进超时 `DISPATCH_STAGE_TIMEOUTS_MS=[180_000,360_000]` L34 + `armDispatchTimer` L619-643
- settle 联动：`handleTaskReply` L666-730（resolve L722 / bgHandles→wakeGatherWaiters L677-701）
- 工具循环：runtime-entry 串行段 L2065-2113 / dispatch 并行段 L2007-2029（allSettled 按序回填）
- steer 全链：router-service.ts routeUserChat 分流 L300-310（`runner.steer(streamSessionId, body, context)` 成功即返回）；agent-runner.ts steer L1098-1113（`child.send({type:'steer',...})`）；runtime-entry 消费 L1325-1329（pendingSteers push）+ drain L1460-1519（轮边界合成 user 消息 + event_type='steer' 落库）
- 常驻判定：agent-runner.ts hasWaitingDispatchWork L884-897；接入点 finalizeActiveTask L719-723
- 回合收尾：runtime-entry L2457-2488（task_reply 出站前——C2 守卫插入点，C1 不动）；错误路径 L2508-2519
- messages 查询范式：dispatch-wait.ts L530-533（task_id+session_id 双键）
- abort 族：router-service routeAbortDispatch/abortTurn/stopAll/cancelChain（T1 lane-status 挂点清单在案）

---

### Task 1: 周期数据地基——cycle_anchor 行 + hasOpenCycle + 周期开启判定

**Files:** Create `electron/src/main/agent/cycle-state.ts`（锚点行读写 + hasOpenCycle + cycleNo 派生）；Modify `router-service.ts` routeUserChat（用户消息入口的周期判定）；Test `electron/tests/agent/cycle-state.test.ts`

**Interfaces（产）：**
- `insertCycleAnchor(sessionId: string, taskIds: string[]): number`（落 `sender='system', event_type='cycle_anchor'` 行，body=JSON `{cycleNo, taskIds, status:'open'}`；cycleNo=同 session 既有 anchor 数+1；返回 cycleNo）
- `hasOpenCycle(sessionId: string): { open: boolean; cycleNo?: number; anchorRowId?: number }`（查该会话最新 anchor 的 status；查询失败 return {open:false}——宁可少周期不可断会话）
- `updateCycleAnchorStatus(sessionId: string, cycleNo: number, status: 'open' | 'closed'): void`（幂等；C2 闭合用，C1 先交付接口+测试）
- `cycleTaskIds(sessionId, cycleNo): string[]`（payload 读取）

**行为：** routeUserChat 收用户消息（非 systemKickoff）：`hasOpenCycle(sessionId).open === true` → 走注入路径（Task 3 交付前暂维持现状派发，本任务只加判定+旁路日志）；false → 正常派发队长（锚点行在 Task 2 派发时插入——本任务先交付 insert 的单测与查询）。

**Steps:** ①失败测试四用例（插入递增/hasOpenCycle 两态/status 幂等/cycleTaskIds）→红 ②实现→绿 ③tests/agent 零红+typecheck ④commit `feat: 周期数据地基——cycle_anchor 锚点行与会话周期判定`

### Task 2: dispatch 等待周期化——并行段屏障 + 派发时锚点 + 去超时

**Files:** Modify `dispatch-wait.ts`（executeDispatch 周期语境：stage 超时禁用改为周期事件驱动 resolve）、`runtime-entry.ts`（并行段周期语境标记）、`router-service.ts`（routeDispatch 时若会话无 open anchor 且派发者为会话主 agent → insertCycleAnchor）；Test `electron/tests/agent/cycle-dispatch-barrier.test.ts`

**Interfaces（产）：** executeDispatch 增可选 `cycleCtx?: { cycleNo: number }`（来自 AGENT_CONFIG/派发上下文透传——以 config 现有透传链为准）；周期语境下 `armDispatchTimer` 改为**不设 stage 超时**（等待持续到 settle / cycle-inject / abort），非周期语境（dispatch_bg、无锚点）保持既有 3/6min 渐进超时。

**行为锁：** ①周期语境 3 链并行派发 → 回合保持挂起 >6min（fake 时钟证 stage 超时不触发）→ 逐链 settle → allSettled 回填 → 回合进入聚合轮 ②非周期语境（bg）超时行为不变（既有用例锁）③首次周期派发落锚点行（taskIds=本轮链集合；followup 重派不落新锚点）。

**Steps:** ①失败测试三向→红 ②实现→绿 ③tests/agent + tests/task --pool=forks 零红 ④commit `feat: dispatch 周期化同步等待——并行屏障与去 stage 超时`

### Task 3: 挂起可中断——cycle-inject 注入通道（裁决/用户输入共用）

**Files:** Modify `router-service.ts`（注入分流：裁决 deliverAdjudicationToPm 改 steer 注入；周期中用户消息 routeUserChat → steer 注入 + 5-10s 合批）、`agent-runner.ts`（steer 增 `injectKind: 'adjudication' | 'user_note'` 载荷）、`runtime-entry.ts`（新 IPC type `cycle-inject`：注入时若挂起中 → race resolve pending dispatch 工具为 injected 标记；pendingSteers drain 既有）、`dispatch-wait.ts`（等待体 race cycle-inject 事件）；Test `electron/tests/agent/cycle-inject.test.ts`

**Interfaces（产）：** dispatch 工具 result 新形态 `{"status":"injected","pendingChains":[{taskId,status}],"note":"<注入摘要>"}`；`runner.steer(streamSessionId, body, context, injectKind?)` 第四参可选（缺省=既有 steer 行为零变化）；合批：router 侧 5-10s 窗口（`INJECT_DEBOUNCE_MS=8000` 常量，同会话待注入合并后单发）。

**行为锁：** ①挂起中注入用户修正 → pending 工具返回 injected → 下一轮 pendingSteers drain（`[用户中途补充]` 上下文在）→ 队长产出决策（测试断言：决策轮上下文含注入文本）②挂起中裁决注入（adjudication kind）→ 同路径，链 waiting_leader 语义不变 ③合批：8s 内 3 条 → 单次注入单条合成消息 ④非挂起时注入 → 退化为既有 pendingSteers 排队（下轮 drain）零回归 ⑤注入失败（runner 不活跃）→ 用户消息回落正常派发新回合（裁决回落周期末问题包登记——deliverAdjudicationToPm 保留 fallback 分支）。

**Steps:** ①失败测试五向→红 ②实现→绿 ③全量 electron 零红 ④commit `feat: 挂起可中断注入——裁决与用户输入共用通道（决议④修正版）`

### Task 4: 队长常驻扩展 + 崩溃恢复

**Files:** Modify `agent-runner.ts`（hasWaitingDispatchWork 增第二条件：`EXISTS cycle_anchor open 且该会话为本 agent 的主会话`——会话归属经 session_members leader 判定，SQL 一条带出）；Test `electron/tests/agent/cycle-residency.test.ts`

**行为锁：** ①周期 open 中队长回合结束 → releaseResident（不 kill）②周期闭合后无等待工作 → release ③挂起期 kill 队长 runtime → 锚点行仍在（hasOpenCycle=true）→ 重启后下一次用户消息/兜底 sweeper 唤醒 → 队长聚合已完链（回执在库）+【任务链中断】续派未完链（P1 机器）——重放测试锁。

**Steps:** ①失败测试三向→红 ②实现（一条 SQL + && 条件）→绿 ③commit `feat: 队长常驻周期化——未闭合周期存续 + 崩溃恢复锁`

### Task 5: 周期中止与硬超时

**Files:** Create `electron/src/main/agent/cycle-lifecycle.ts`（endCycle(sessionId, reason: 'user' | 'timeout')：abort 周期内全部在途链（复用 routeAbortDispatch 族）+ 注入 cycle-inject abort 标记（pending 工具 resolve 为 `{status:'cycle_ended', reason}`）+ updateCycleAnchorStatus closed）；Modify `router-service.ts`（IPC 端点 `cycle:end` 暴露 + 硬超时定时器：anchor 落库时 arm `cycle_hard_timeout_min`（settings 扩展，默认 60，0=关），到点 endCycle('timeout')）；Test `electron/tests/agent/cycle-lifecycle.test.ts`

**行为锁：** ①endCycle → 在途链 interruptRunForRestart 收口（P1 机器）+ 挂起工具 cycle_ended 返回 → 回合进入聚合（部分结果语境）②锚点行 status=closed 幂等（二次 endCycle no-op）③硬超时 fake 时钟触发同路径 ④settings 默认值与 0=关两向。

**Steps:** ①失败测试四向→红 ②实现（settings 扩展走 global settings 读写既有范式）→绿 ③commit `feat: 周期中止与硬超时——endCycle 端点与 60min 看门狗`

### Task 6: C1 集成回归锁 + 收尾

**Files:** Test `electron/tests/integration/cycle-sync-roundtrip.test.ts`；Modify `CHANGELOG.md`

**场景锁（端到端，范式照抄 adjudication-roundtrip.test.ts）：** ①周期同步——3 链并行 → 队长单回合挂起（无独立唤醒消息、无系统刷屏行——断言 messages 表周期内 system 行只有 anchor）→ 全 settle → 聚合轮拿到 3 份回执 ②中途修正——注入方向性输入 → injected 返回 → 队长决策轮 → 中断 1 链重派 → 周期继续 → 最终聚合 ③中止——endCycle → 部分结果语境聚合 ④恢复——挂起期 kill → 重启路径。CHANGELOG C1 条目。

**Steps:** ①红绿对照（基线代码上验红）→绿 ②全量+typecheck ③commit `test: 周期同步端到端回归锁 + C1 研发账本`

## Review Focus

1. **注入与 settle 竞态**：cycle-inject 与 task-reply 同瞬间到达——race 语义必须确定性（先到先处理；后到者在下一轮自然消化）——T3 测试显式锁双序
2. **非周期语境零回归**：dispatch_bg / 无锚点旧路径的 stage 超时与唤醒行为原样——T2 ②既有用例即锁
3. **锚点行孤儿**：周期开启后 app 崩溃且永无后续——open anchor 永挂 → hasOpenCycle 永真 → 用户消息永远走注入（退化）——T4 兜底：注入失败回落正常派发（T3 ⑤）+ T5 硬超时闭合；测试锁「open 孤儿 + 用户消息 → 回落派发」
4. **合批定时器泄漏**：会话删除/关闭时 pending debounce timer 清理——T3 实现含 unref + 会话清理钩子
5. **子进程零 electron 依赖**：cycle-inject 消费在 runtime-entry——T3 改动后 grep 验证无 electron import（G3）

## C2-C4 路线图（各期启动时另出计划）

| 期 | spec | 预告 |
|---|---|---|
| C2 收尾层 | §6/§7 | 回合结束守卫（runtime-entry L2466/L2508 双点）+ 升级闭合 3 次上限 + 汇总卡（cycle_summary 行/三变体）+ 问题包聚合（request_human 周期语境） |
| C3 呈现层 | §8 | 运行面板 Dock（MiddlePanel L271 BrowserSidebar 同级插入，LaneBlock 迁移）+ 锚点行/汇总卡渲染 + 输入区周期语义（MentionInput hint + InputToolbar 结束周期按钮）+ 徽标修正 |
| C4 退役清理 | §9 | 待验收立即唤醒/串行投递队列（保留 bg 路径）/系统消息行/徽标误导——退役清单落地 + CHANGELOG |

依赖：C1 → C2 →（C3、C4 并行窗口）。各期独立可验收。

## Self-Review

- Spec 覆盖：§4 状态机（T1/T2/T5）、§5.1 同步化（T2）、§5.2 常驻/恢复（T4）、§5.3 注入（T3，裁定 1 的轮化落地）、§5.4 中止/超时（T5）、§10 数据（T1 零新表）、§11 锁 1/3/4/5/6（T6/T3/T4/T5）。§6-§8 属 C2/C3。
- 裁定 1 与 spec §5.3「中间决策轮」的对应关系：spec 文字描述 mini 轮，实施裁定具体化为「等待中断 + 自然下一轮」——语义等价（队长收到注入→决策→可再派发），实现风险降一个量级；此偏差作为裁定记录，C2 守卫评审时复核。
- 类型一致性：insertCycleAnchor/hasOpenCycle/updateCycleAnchorStatus/cycleTaskIds/endCycle/INJECT_DEBOUNCE_MS 跨任务签名一致；steer 第四参可选保既有调用零改动。
