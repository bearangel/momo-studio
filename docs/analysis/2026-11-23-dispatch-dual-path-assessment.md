# 双派发链路评估备忘（dispatch 前台 / dispatch_bg 后台）

日期：2026-11-23 · 分支：feat/dispatch-scheduling-p1
背景：验收会话「验收测试1-3」（leader 以 `dispatch_bg:code-reviewer` × 5 并行派发）暴露周期模型覆盖面缺口，引发「是否有必要保留两条派发链路」的架构评估。

## 一、结论

**保留两条路径——准确表述：保留「同一派发机器的两个入口」。** 底层 95% 共享（routeDispatch / dispatch-registry / session-lane / dispatch-task-ledger / 回执链路 / abort 族），唯一本质差异是 **leader 派发后是否挂起等待**（前台 = 阻塞等回执 + 周期屏障保护伞；后台 = 立即返回句柄 + gather/回执自动送达收割机器）。表达力上前台可由 `dispatch_bg + wait_chains` 组合替代，合并技术可行，但成本不成比例（见三）。

## 二、评估依据

### 保留理由

1. **差异是真实使用模式，非历史包袱**：单链同步（一问一派一答，高频低摩擦）与多链异步（并行 + 先走后收，delegation-playbook 教育常态）都成立；入口贴合形态，底层不重复。
2. **周期模型与前台等待共生**：守卫升级 / 用户输入 8s 合批注入 / 闭合收口（endCycle 汇总 + abort）全部锚定「队长在场等待中」这个物理状态。全 bg 化后这些机器的触发条件需要 spec 级重推敲。
3. **实测数据不足**：仅一次 bg 会话实录，「leader 偏好 bg」是推测（prompt 教育倾向）。在 bg 占比 / 收口缺失痛点频率有数据前，不动地基。

### 合并（删前台）的成本清单（若未来重议）

- 周期模型地基重设计（守卫/注入/常驻语义与等待状态解耦后的触发条件）
- 单链同步场景两步化（派发 + 显式等待），LLM 出错面 +1
- 协议面（bg 字段 / cycle-context / dispatch-wait 周期语境分支）与 prompt 教育全动
- 存量在途链迁移；dispatch-wait / router-service / 工具族测试重写

## 三、已落地的缓解（呈现层解耦，不碰机制）

commit `54b7605c`（UX rev2 bg 裁定修订）：

- **泳道/面板判定与锚点解耦**：`panelMode = 有锚点 ∥ 消息流存在 dispatch 链活动`——bg 会话（零锚点）同样泳道降级、过程进面板；对话流内联泳道退役（LaneBlock 分支保留为防御不可达）。
- **RunPanel 未分组兜底组去掉「周期会话」前提**：无锚点会话的本会话链全进兜底组（推翻原 spec §10「非周期不设兜底组、泳道留对话流」零迁移裁定）。
- **RightDock runLive 扩为 open 周期 ∥ 本会话非终态链**：bg 派发即自动切运行 tab。

锚点/周期语义（开窗、闭合、超时、验收边界）**零改动**。

## 四、B：软收口（B-1 已实施；B-2 裁定降级）

**问题**：纯 bg 会话无 endCycle——没有「全部完成 → 收口」时刻，链各自 settle 后靠 leader 回执送达整合；leader 不动则会话无「完」的仪式（1-3 实录：用户手动 abort 五链）。

**B-1（已实施，纯 renderer）**：RunPanel 兜底组内链全部终态 → 组头显示「全部完成」标记（CircleCheck 成功色 + tooltip）；任一链回非终态即退场。回归锁在 RunPanel.test（「B 软收口」用例）。

**B-2（裁定降级为后续可选，不排期）**：RoomList「已完成」徽标。裁定理由：①「已完成」非待处理语义——RoomList 的 attention 徽标体系（等待中/运行中/待验收/验收中/已提交/失败）全是待办信号、驱动「待处理分区」排序，「已完成」放分区语义矛盾，只能做主列表行内信号（改徽标双宿主结构）；②价值是「不点会话也知道完成」，B-1 已覆盖「看面板即知」的主路径；③形态未经用户确认。若后续实测 B-1 信号不够（用户仍频繁点开空会话确认），再按 feature-scope 流程立 B-2。

**明确不做**：自动 endCycle、自动通知 leader 开新回合（回执自动送达机器已承担「找 leader」，软收口只补「用户可感知的完成信号」）。

## 五、重议合并的触发条件（任一出现即立 spec）

1. bg 派发占比持续 > 70%，前台路径实际沦为死代码；
2. 软收口上线后，用户仍频繁手动 abort bg 会话（异步收割机器不闭环的实证）；
3. 周期语义（守卫/注入）被证实在 bg 场景有等价需求，被迫复制一套。

届时与「周期认领 bg 链」（原评估方向 C：开周期时把在途 bg 链收进锚点集）**同一张考卷**一并作答——两者都要重设计 endCycle 的 abort/verdicts 边界。

## 六、关联

- 周期模型 spec：`docs/specs/2026-11-22-conversation-cycle-model-design.md`（§5.1 bg 逃生口裁定）
- 派发调度 spec：`docs/specs/2026-11-22-dispatch-scheduling-linearization-design.md`（§10 零迁移裁定——已被 54b7605c 推翻呈现面，生命周期面仍有效）
- UX rev2 计划/矩阵：`docs/plans/2026-11-23-runpanel-ux-rev2.md`、`.omo/feature-matrices/2026-11-23-runpanel-ux-rev2.md`
