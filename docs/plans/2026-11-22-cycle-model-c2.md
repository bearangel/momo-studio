# 对话周期模型 C2（收尾层：守卫 + 汇总卡 + 问题包 + C1 遗留）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development。
> **Goal:** 落地 spec §6/§7——回合结束守卫（闭合不变量）、汇总卡三变体、周期末问题包；**显式承接 C1 终审两个 Important**（兄弟链恢复等待原语 / 死流 +8s 探活缓解）。
> **Spec:** docs/specs/2026-11-22-conversation-cycle-model-design.md §6/§7；C1 已交付执行层（锚点/屏障/注入/endCycle）。
> **架构:** 守卫在子进程侧 task_reply 出站点拦截（runtime-entry L2457-2488 双点——roundAdjudication 同款先例），续跑注入走既有 cycle-inject 通道；恢复等待= 新 `wait_chains` 工具（对既有链幂等等待，复用 waitForTaskReply 注册表）；汇总卡=cycle_summary 消息行（数据层，渲染归 C3）。

## Global Constraints
同 C1。附：守卫拦截 3 次上限（spec §6.3）；escalated 链 = 周期视角合法终态（spec §6.4 修正版在案）。

## 锚点速查
- task_reply 出站点：runtime-entry.ts L2457-2488（replyStatus 分流）/ 错误路径 L2508-2519
- 注入通道：cycle-inject（steer injectKind）+ resolveCycleInject/resolveCycleEnded（dispatch-wait）
- waitForTaskReply 注册表：dispatch-wait.ts L340（pendingReplies——wait_chains 复用）
- request_human：task-tools.ts（relatedTaskId/contextNote 已有；多问聚合=卡片层，C3 渲染）
- 周期链集：cycleTaskIds(sessionId, cycleNo)；registry listInFlight/listSettled
- 心跳死亡回注：sweepOnce → notifyTaskReply failed resolve pending（C1 终审证实）

---

### Task 1: 兄弟链恢复等待——wait_chains 工具（C1 终审 Important-1，先做）

**Files:** Modify dispatch-wait.ts（waitChains 工具执行器：对**既有链**按 taskId 注册 pendingReplies 等待——幂等，链已 settle 返回缓存回执）、builtin-tools.ts/注册面（wait_chains 工具 schema：`{taskIds: string[]}`，描述「等待已存在的链完成——周期中被注入打断后恢复等待用；已完成的链立即返回其回执」）；Test electron/tests/agent/wait-chains.test.ts

**行为锁：** ①3 链挂起 → 注入中断（3 个 injected result）→ 队长决策轮后调 wait_chains(3 taskId) → 兄弟链继续跑、settle 后回执回注、回合继续挂起（**零独立唤醒消息**——C1-I1 验收句）②已 settle 链立即返回缓存（主进程 bgHandles/迟到收割路径复用）③混合态（1 settle + 2 在途）部分即时部分等待 ④wait_chains 在无周期语境= dispatch_bg 收割同款（不新建语义）。

commit：`feat: wait_chains 工具——注入中断后恢复对既有链的等待（C1-I1）`

### Task 2: 死流探活缓解（C1 终审 Important-2）+ 队长 prompt 纪律

**Files:** Modify router-service.ts fireCycleUserInject（注入前探活队长流——getLane 命中但流已死/无 activeTasks → **跳过防抖直接回落派发**；流活 → 照旧防抖注入）；task-tools.ts dispatch 工具描述补纪律（「注入打断后，若决策无需改动链，用 wait_chains 恢复等待；勿重新 dispatch 已在途工作」）；Test 追加进 cycle-inject.test.ts

**行为锁：** ①死流 +8s 消除（探活失败 → 立即回落，断言 <100ms 派发）②活流防抖语义不变 ③纪律文案进 dispatch/wait_chains 描述。

commit：`fix: 周期死流探活——回落派发不再吃防抖延迟（C1-I2）+ 队长恢复等待纪律`

### Task 3: 回合结束守卫 + 升级闭合

**Files:** Modify runtime-entry.ts（task_reply 出站双点前置守卫：本轮周期链群（周期链集来自 AGENT_CONFIG/上下文——以主进程在周期开启时下发的链集或 cycleTaskIds 查询为准，选 IPC 查询一次缓存的方案，报告注明）存在未决链（in_flight/waiting_leader/waiting_user 未登记问题包/submitted 未验收）→ 不发终态 task_reply，改为发送 guard 拦截事件 → 主进程经 cycle-inject 注入续跑指令（「以下 N 条链未给出验收结论：…请逐链 accept_task/reject_task 或登记升级」）→ 回合继续）；3 次拦截上限 → 放行 + 全部未决登记问题包（escalated）；Test electron/tests/agent/cycle-closing-guard.test.ts

**行为锁：** ①带 1 条 submitted 尝试闭合 → 拦截 → 续跑轮队长 accept → 二次闭合通过（汇总卡正常）②3 次拦截 → 升级闭合（未决链 escalated + 问题包登记 + 锚点 closed）③waiting_leader 链 = 未决（拦截）④waiting_user 已登记问题包 = 合法（放行）⑤错误路径（L2508）同样守卫。计数器：主进程按 (session, cycleNo) 计，closed 重置。

commit：`feat: 回合结束守卫——闭合不变量与三级升级闭合`

### Task 4: 汇总卡（数据层）+ 问题包聚合

**Files:** Create electron/src/main/agent/cycle-summary.ts（insertCycleSummary(sessionId, cycleNo, verdicts, variant)：`event_type='cycle_summary'` 行，body JSON {cycleNo, variant: 'normal'|'user_ended'|'timeout', verdicts: [{taskId, outcome: 'accepted'|'rejected'|'escalated', note}], conclusion, questionBundleRef?}；endCycle 与守卫通过后调用——闭合即产卡）；Modify lifecycle（问题包：守卫升级闭合/C2 聚合轮中队长调 request_human 时 `relatedTaskId=锚点行` + contextNote 注明周期号——聚合语义由多张卡同锚点引用承载，卡片聚合渲染归 C3）；Test electron/tests/agent/cycle-summary.test.ts

**行为锁：** ①正常闭合 → normal 卡（verdicts 与 accept/reject 记录一致）②endCycle('user') → user_ended 变体 + 未决链 escalated ③硬超时 → timeout 变体 ④问题包卡带锚点引用（relatedTaskId）⑤幂等（闭合后二次产卡 no-op）。

commit：`feat: 周期汇总卡三变体与问题包锚点引用——闭合即产卡`

### Task 5: C2 集成回归锁 + 收尾

**Files:** Test electron/tests/integration/cycle-closing-roundtrip.test.ts；CHANGELOG

**场景锁：** 全链一条——3 链挂起 → 全 settle → 守卫拦截（有 submitted）→ 队长 accept×3 → 闭合 → 汇总卡 normal 落库 + 锚点 closed + cycleSessions 清 + 零独立唤醒（全程 system 行 = 锚点 1 + 汇总卡 1）；变体：中断注入 → wait_chains 恢复 → 闭合；升级闭合路径；红绿对照（基线 5f4520fd 上守卫/汇总卡断言红）。CHANGELOG C2 条目。

commit：`test: 周期收尾端到端回归锁 + C2 研发账本`

## Review Focus
1. 守卫的周期链集来源一致性（IPC 查询缓存 vs registry 实时——漂移面）——T3 测试双源对账
2. wait_chains 与迟到回执竞态（注册前已 settle → 缓存路径）——T1 ③
3. 升级闭合的部分失败（登记问题包时 request_human 失败 → 链仍 escalated？）——T3 幂等
4. 汇总卡 verdicts 与 lifecycle accept/reject 记录的一致性（两处真相源）——T4 ①
5. 守卫拦截注入与用户注入的通道冲突（同 8s 防抖队列？守卫应立即注入不排队）——T3 行为锁①时序断言

## Self-Review
Spec §6 全覆盖（守卫 T3 / 汇总卡 T4 / 问题包 T4 / 升级闭合 T3）；§7 守卫 3 次入 T3；C1 遗留 I-1→T1、I-2→T2。wait_chains 签名 {taskIds} 与 T2 纪律文案、T5 场景一致。
