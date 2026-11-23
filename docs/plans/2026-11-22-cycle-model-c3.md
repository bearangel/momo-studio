# 对话周期模型 C3（呈现层：面板 + 锚点行 + 输入区 + 徽标）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development。
> **Goal:** 落地 spec §8——运行面板 Dock（方案 1）+ 锚点行/汇总卡渲染 + 输入区周期语义 + 会话徽标修正。
> **Spec:** docs/specs/2026-11-22-conversation-cycle-model-design.md §8；数据层已由 C1/C2 交付（cycle_anchor/cycle_summary 行、cycleRef、cycle:end IPC、lane-status 通道）。
> **UI 门禁裁定（沿用）**：用户明示统一验收——免中间预览门，设计系统 token 纪律全约束（语义 token/禁标准色阶/lucide 16px stroke1.75/原子组件/task-status 单源）。

## Global Constraints
同前各期。附 Ruling（C1-T3 遗留落档）：**周期内 @-成员消息=对队长的补充输入**（spec §4 注入语义；@ 直达在周期外不变）——C3「已送达队长」标记统一按此文案。

## 锚点速查
- 布局插入点：MiddlePanel.tsx L271 BrowserSidebar 同级（右 Dock）；输入区 MentionInput.tsx（hint 区）/InputToolbar（结束周期按钮挂载，旁例头部按钮簇 L206-210）
- 消息层：MessageList/LaneBlock（P3 已建）；里程碑前缀集 locate-message.ts（LANE_MILESTONE_PREFIXES）
- 数据源：lane-status 通道+lane.store（P3）/ task.store（live 补行已建）/ cycle_anchor·cycle_summary 行（messages event_type）/ cycle:end IPC（C1-T5 已留通道，preload 契约在）
- 徽标：resolve-tracking-task.ts（P2 遗留最小修——origin=dispatch 的 submitted 显示中性「验收中」）

---

### Task 1: 锚点行与汇总卡渲染（对话层周期可见性）

**Files:** Modify `renderer/src/lib/locate-message.ts`（cycle_anchor/cycle_summary 归顶层里程碑类——新增前缀/事件类型判定；锚点行**不进泳道**）、`MessageList.tsx`（锚点行渲染：单行卡=周期徽章+链群迷你点+「运行面板查看」点击；汇总卡渲染：verdicts 三色行+conclusion+变体样式 normal/⚠ user_ended/⚠ timeout/⚠ guard；**锚点行与紧随汇总行合并呈现**——渲染层合并、数据两行保留）、新 `CycleAnchorRow.tsx`/`CycleSummaryCard.tsx`（components/im/，语义 token）；Test colocated

**行为锁：** ①锚点行顶层单行（不折叠不进泳道）②汇总卡 verdicts 逐链（accepted 绿/rejected 红/escalated 紫 Ben+note）+ questionBundleRef 有无的「问题包」提示行 ③变体样式 ④锚点+汇总合并呈现（对话里每周期=问/派/结三段观感）⑤旧会话（无周期行）零变化。

commit：`feat: 周期锚点行与汇总卡渲染——对话层三段式`

### Task 2: 运行面板 Dock（方案 1 核心）

**Files:** Create `renderer/src/components/im/RunPanel.tsx`（+ 子组件；MiddlePanel L271 插入，可折叠默认协作会话展开）；Modify LaneBlock 迁移复用（面板内链卡片：TaskChip+phase 徽标 lanePhaseStyle+调用数/耗时+可选最新事件；点击展开过程事件）；Test colocated

**行为锁：** ①面板=周期分组（顶部进行中、历史折叠组标题）②链卡片实时（lane-status 通道数据）③锚点行点击→面板定位+分组高亮（跨组件联动）④「只看运行中」过滤开关 ⑤窄屏 <1100px 降级底部抽屉 ⑥快速会话隐藏面板 ⑦设计系统合规（token/图标/原子件——硬门禁）。

commit：`feat: 运行面板 Dock——周期分组链卡片与锚点联动`

### Task 3: 输入区周期语义 + 徽标修正 + @ 文案落档

**Files:** Modify MentionInput.tsx（周期中 hint：「发送=立即送达队长（不打断周期，队长自行判断是否调整链）」+ 消息「已送达队长 · 周期进行中」标记——周期态来自 lane.store/锚点查询）、InputToolbar 或 MentionInput 按钮行（「结束周期」常显按钮 → ipc agent.endCycle(sessionId)）、resolve-tracking-task.ts（origin=dispatch submitted → 中性「验收中」chip；进行中周期 → 「运行中」）；spec 补一行（§4 Ruling 落档：周期内 @=队长补充输入）；Test colocated + electron 侧徽标测试

**行为锁：** ①hint/标记文案 ②结束周期按钮（周期中显示/闭合后隐藏）调 IPC ③徽标三态（运行中/验收中/待验收-user）④@ 文案与 Ruling 一致。

commit：`feat: 输入区周期语义与会话徽标修正`

### Task 4: C3 集成回归 + 收尾

**Files:** Test（renderer colocated 集成性用例 + electron 若需）；CHANGELOG

**场景锁：** 全呈现链一条——锚点行出现（周期开）→ 面板链卡实时 → 中途输入「已送达」标记 → 闭合后汇总卡+锚点合并+输入解锁+徽标翻转。CHANGELOG C3 条目。红绿对照（C3 前基线验红）。

commit：`test: 周期呈现链回归锁 + C3 研发账本`

## Review Focus
1. 锚点行/汇总行的顶层判定与泳道白名单不冲突（cycle_anchor/cycle_summary 不得被 P3 过程行白名单误收）
2. 面板与泳道的数据源一致性（lane-status 双消费方不互相干扰）
3. 结束周期按钮的误触防护（确认弹层？——裁定：二次确认，破坏性操作）
4. 徽标修正对 P2 既有徽标测试的回归
5. 设计系统合规（终审抽检）

## Self-Review
Spec §8 全覆盖（8.1-8.5）；Ruling 落档；C1/C2 遗留（@-成员/pendingChains 粗粒度——后者 C2 聚合轮已用 registry，呈现层忽略快照 status）入案。
