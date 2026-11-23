# 对话周期模型 C4（收官：退役清理 + 遗留收口）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development。
> **Goal:** spec §9 退役清单落地（周期语境下待验收唤醒/回执系统行退役，bg 语境保留）+ C3 评审遗留（未分组链兜底组/合并卡 affordance/里程碑 chip 死交互）+ typecheck 基线清偿 + C1-C4 总账。
> **Spec:** §9 机器退役清单（保留列：request_adjudication/accept_task·reject_task/orphan-sweeper/lane-status/bg 串行投递队列）。

## Global Constraints
同前各期。Ruling（本计划）：退役=**语境条件化**而非删除——周期语境（open anchor）跳过，bg/无周期语境保留既有机器（dispatch_bg 逃生口语义完整）。

## Task 1（后端批）：待验收/回执系统行周期语境退役 + 基线清偿

**Files:** Modify `router-service.ts`（deliverAcceptanceToPm / deliverChainResult 入口：`hasOpenCycle(sessionId).open === true` → 跳过系统行与 systemKickoff（settle 已走 tool_result 回注/守卫聚合），warn 一行留痕；false → 原路径不变——bg/无周期语境完整保留）、`hasReceiptRow` 查重仅保留路径生效（周期语境跳过投递即不触发）；typecheck 基线 6 错清偿（lifecycle-runs-human.test.ts TS2532×5 + human-timeout-sweeper.test.ts TS2345×1——修类型不改语义，测试行为零变化）；Test：electron/tests/agent/ 退役锁（周期内 settle 后 deliverAcceptanceToPm/deliverChainResult 零系统行零唤醒〔C1 锁已有——补 deliverAcceptanceToPm 侧〕+ bg 语境回归〔既有 orchestration-e2e 覆盖——复跑〕）+ InputToolbar.test 的 endCycle mock 形状修正（真实 CycleEndOutcome 形状）。

commit：`feat: 待验收/回执系统行周期语境退役——bg 逃生口语义完整保留（spec §9）+ 基线清偿`

## Task 2（呈现批）：C3 遗留收口 + 集成锁 + 总账

**Files:** Modify `RunPanel.tsx`（未分组链兜底组：dispatchTaskById 中未被任何锚点 taskIds 覆盖的链 → 「未分组」组置于历史组后；空则不渲染）、`CycleSummaryCard.tsx`/`MessageList.tsx`（合并卡锚点头接 focusCycle 联动——「在面板查看」变真交互；里程碑行 chip 在周期会话改为「在面板查看」跳对应链卡片〔复用 focusCycle 定位〕而非展开不存在的泳道）；Test：colocated（兜底组/合并卡可点/里程碑 chip 跳面板）+ 全链集成用例（renderer 侧：锚点→面板→中途输入标记→闭合→汇总卡→徽标翻转——C3-T4 场景锁）；CHANGELOG：C3+C4 条目合并收尾（或分列）。

commit：`feat: 呈现遗留收口——未分组链兜底与面板联动补全 + C3/C4 研发账本`

## Review Focus
1. 退役的条件判定与 bg 路径零回归（orchestration-e2e 复跑为准）
2. hasOpenCycle 查询成本（每次 deliver 一次 SQLite 查询——量级评估，必要时缓存/降频）
3. 兜底组的链状态实时性（lane-status 对未覆盖链照常推送——复用）
4. 基线清偿不改测试语义（断言零变化，仅类型修正）

## Self-Review
Spec §9 覆盖：待验收唤醒①/回执行②/徽标③（C3-T3 已落）/查重简化④；保留列五项不动。C1/C2/C3 遗留全部入 Task 1/2。
