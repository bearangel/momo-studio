# 单回合应答模型 P1 → P2/P3/P4 交接备忘

日期：2026-11-25 · 分支 `feat/dispatch-scheduling-p1` · P1 运行时切片已完成（`fee959d5..bae84553`，26 提交，最终整支评审 + 修复波 + 复审全过）
依据：`docs/specs/2026-11-24-single-turn-response-design.md`（§14 切片 2/3/4 即 P2/P3/P4）· 消费面矩阵 `.omo/feature-matrices/2026-11-24-single-turn-response.md`（gitignored，P2/P3 开工输入）

## 一、P1 已落地（P2–P4 的依赖面）

- 派发等待统一 `DispatchReply { taskId, status, body, toolCallsUsed }`（`dispatch-wait.ts` 导出 `replyToToolResult` / `getCachedReceipt` / `clearCachedReceipt` / `cacheReplayReceipts` / `waitForTaskReply`）。
- 队长工具面只剩 `dispatch:<slug>`（阻塞）、`dispatch_followup`（阻塞）、`wait_chains`（周期链集准入）；`DispatchContent.bg` 已删；bg 执行体仍在 `dispatch-wait.ts`（P4 删）。
- 链事件零 `routeUserChat({systemKickoff:true})`（三生产者改落行/注入；hub delegation-ports 是唯一合法保留）。
- 周期语境两通道（task-config 的 `cycleCtx` 与 `routeDispatch` 的 `notifyCycleContext` 快照）同口径经 `registeredCycleChainIds`（cycle-lifecycle.ts）收敛为「锚点 ∩ registry 在册链」（R17/R18）。
- 守卫承认队长 `request_human(relatedTaskId)` 登记的问题包（`hasOpenLeaderQuestion`）；拦截指令按处置三组分栏。
- 人工答复 `deliverHumanAnswer` 注入分流；用户停掉的链以 `cancelled` 回执回队长（`toPmReceipt`）；预算耗尽统一 `budget_exhausted`（R21：`maxToolCalls=0` 禁用档除外，仍是 `stop`）。
- e2e 锁：`cycle-sync-roundtrip` 场景①三断言（零 systemKickoff / 恰一条顶层队长行 / 周期内零【待验收】行）。

## 二、P2（停止）开工须知

- 设计 §8 全部未实施：`stopAll` 扩展（5 秒强杀兜底 + 关人工请求 + `endCycle('user')` 语义改写 + 清注入队列 + `interrupted` 第四 verdict）、输入框停止按钮、气泡停止与「结束周期」退役（IPC `agent:abortTurn` / `cycle:end` 整条删）。
- **矩阵第 5 行 builtin 格的「与设计 §6.4 相反」表述须先修正**（最终评审分诊点名：错误会传导进 P2 的消费面认知）。
- 矩阵 W2 后已有范围说明：设计 §10 六个契约（`agent:abortTurn` / `cycle:end` / `session:stopAll` / 汇总行 body 的 `interrupted` / `CycleEndReason` / `RunPanelFocus`/`RunChainCard` props）届时追加行。
- P1 交接的已知行为：`BudgetRenewalCard`「就此停止」仍只改本地状态（P2 §8.3 修复）；`deliverAcceptanceToPm` 只剩 info 日志，sink 装配在 `router-bootstrap`（P4 清）。

## 三、P3（子 agent 条目）开工须知

- 设计 §9 全部未实施：条目代表链（数据与运行面板链卡同源 `deriveLanePhase`）、七态映射、点击 `focusChain(taskId, cycleNo)`（taskId 从会话消息行反查）、定位后自动展开链卡、气泡内联展开退役（`SubAgentSection` 无其他消费者可删）。
- `AggregatedDispatch` 段无 `taskId` 字段（P3 决定反查方案，见设计 §9.3）；`delegated` 状态只读兼容保留（导出侧三文件同步）。
- 气泡衔接（消息滚动的新旧气泡承接条）按设计 §9.1 补充段实施。

## 四、P4（清场）清单（最终评审分诊汇总）

死代码：bg 执行体族（`executeDispatchBg`/`executeGather`/`bgHandles`/`gatherWaiters`/`executeStatus`/`executeCancel`/`waitEntryFromBg`、`dispatch-bg.test.ts`）、`deliverAcceptanceToPm` sink 装配、`__resetBgStateForTest`（先改 3 个引用它的测试文件的拆卸调用：cycle-lifecycle / cycle-dispatch-barrier / subtask-stop-cancel-chain；R16：校验 b 的 `bgHandles in_flight` 检查此时一并简化为 `pendingReplies.has`）、`MessageList` 生产不可达的 `LaneBlock` 分支、B-1 兜底组「全部完成」标记（bg 链消失后失去触发条件）。
注释/命名族：`resolveWakeTarget`→`resolveDeliveryTarget`、`HumanAnswerKickoff`/`setHumanAnswerKickoff` Kickoff 字样、旧方法名注释漂移 6 文件（messages/repo.ts、human-answer-inject、quota-resume、agent-runner、dispatch-task-ledger、cycle-sync-roundtrip）、「三类→两类」、两处 describe「唤醒」标题、`insertMessageRowsWithTaskPrefix` 命名。
测试补强族：中断链迟到回执不 warn 单测、`completedToolResult` 四文件去重、守卫联动查询发出断言、错误路径零行断言、progressPct 透传、Task 12 的 -1 分支 `tools===undefined` 断言、`followup_round` 无 open 周期开新周期防回潮用例、`ChainReceipt.status` 收窄 `Exclude<ReplyStatus,'injected'|'cycle_ended'>`、`[taskId]` 改调 `registeredCycleChainIds`、`listUndecidedCycleChains` 判定即登记收口函数、prompt-hints 第二用例锁内容不变。
既有问题（非 P1 引入，P4 处置）：`tests/mcp/iserror-propagation.test.ts` 每次全量泄漏 2 个 Electron 孤儿（AGENTS.md 清理命令查不到，需修测试本身）；`tests/hub/view-server.test.ts` 并发时序 flaky（三次全量中两次偶发、隔离重跑恒绿）；A9 查重 ×【需裁决】占位互锁（如需区分两类行，收窄查重口径到回执行前缀）。
文档：周期模型 spec §5.1/§5.4/§8.5/§9/§11 的作废注记、评估备忘「保留两入口」结论作废注记、CHANGELOG 研发账本条目。

## 五、矩阵回填状态

`.omo/feature-matrices/2026-11-24-single-turn-response.md` 的 W5 节已由 Task 13 回填（29 个引用测试文件、提交哈希、2026-11-25 终版复核戳）；P2/P3/P4 行标「待 P2/P3/P4」。P4 收尾时回填剩余行。
