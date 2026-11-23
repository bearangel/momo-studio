# 调度线性化 P3（泳道呈现）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development。
> **Goal:** 落地 spec §6——协作会话按任务分泳道；顶层只留 用户/队长/里程碑；进度分段退役为泳道头部实时状态行；dispatch 短标题。
> **Spec:** `docs/specs/2026-11-22-dispatch-scheduling-linearization-design.md` §6

## Global Constraints
同 P1/P2。**UI 预览门禁裁定**：用户明示「都做完后统一测试」——泳道新组件免中间预览门，按设计系统 token 实现，统一测试即验收。

## 锚点速查（探索已实证）
- 顶层口径单源：`renderer/src/lib/locate-message.ts:27-33` `isTopLevelMessage`（dispatch/task_reply 事件、parentStreamSessionId、segmentOf 四滤）
- 渲染插入点：`MessageList.tsx:163` filter → `:178` `groupProgressSegments`（退役）→ `:178-194` ProgressTimelineCard/MessageBubble 分派
- 进度分段生产端：`router-service.ts:947` 唯一调用（心跳 piggyback）+ progressGate；消息形状 :1005-1023（无 taskId，契约注释 :1002）
- 推送范式：`task:onTaskRunChanged`（:533，载荷 {taskId,runId,status}）/ `session:onPendingDispatch`——lane-status 照抄；订阅层 `session.store.ts:768-789`
- insertMessage：`repo.ts:85-88` taskId 可选透传（P2 里程碑行已带）；回执行**不带**（补齐点）
- TaskChip：`TaskChip.tsx:11-16` 零消费者，样式 `taskStatusStyle` 同源——泳道头部直接复用
- 需裁决/待验收：PM 唤醒行走 message 行（P2 已带 taskId）；用户卡走 human_requests（不动）
- 计数器：countToolCallsForTask / countJournalChangesForTask（进度分段现用）

## Task 1（后端批）：归属补齐 + lane-status 通道 + 进度分段退役 + 短标题

**Files:** router-service.ts（回执行补 taskId；删 maybeEmitProgressSegment+progressGate；lane-status 推送）、dispatch.ts/dispatch-registry.ts/builtin-tools.ts（title 字段）、dispatch-task-ledger.ts（task 标题=短标题，简报留 body）、preload/index.ts+ipc/types.d.ts（`session:onLaneStatus` 通道）、stream-relay.ts（推送函数，5s/链节流+变化检测）；Test electron/tests/agent/

要点：①deliverChainResult 回执行 insertMessage 补 `taskId` ②新 `pushLaneStatus(sessionId, taskId, {toolCalls,fileChanges,phase,updatedAt})`——数据源两个既有计数器+registry/run 状态推 phase(active/standby/waiting_human/waiting_leader/queued)，节流 5s/链且值变化才发 ③删进度分段全链（生产端+renderer 的 progress-segment.ts/ProgressTimelineCard/groupProgressSegments——renderer 侧同步删，旧会话分段行按 SystemEventCard 平铺兼容）④dispatch 工具 schema += `title?`（≤20 字），content 透传，ledgerInsertDispatch 落 task.title=title ?? 截断(briefing)；泳道/板标题即短标题。
commit：`feat: 泳道地基——系统消息归属 + lane-status 通道 + 进度分段退役 + dispatch 短标题`

## Task 2（renderer 批）：泳道分组层

**Files:** locate-message.ts（顶层口径调整：taskId 在场且属 dispatch 链的过程行 → 非顶层）、MessageList.tsx（泳道分组：链首条消息时序位置渲染 LaneBlock）、新 `LaneBlock.tsx`（头部=TaskChip+状态行(lane-status)+展开/折叠；body=链内消息：子 agent 行/回执行；里程碑类【需裁决】【待验收】【任务链中断】保持顶层+带链入口 chip）、session.store.ts 或新 lane.store（onLaneStatus 订阅）；Test colocated

要点：里程碑 vs 过程行判别=body 前缀类（【需裁决】【待验收】【任务链中断】=顶层里程碑；【dispatch 回执自动送达】=泳道内）；链内行集合=messages.filter(m => m.taskId === laneTaskId)（子 agent 行 taskId 契约已在）；无 taskId 旧行/系统行平铺兼容不回填；折叠状态本地 state；语义 token/lucide 图标。
commit：`feat: 协作会话任务泳道——顶层只留用户/队长/里程碑`

## Task 3：回归锁 + CHANGELOG + 终审

集成测试（electron/tests/integration 或 renderer colocated）：泳道归属（回执行带 taskId 落泳道、里程碑留顶层）、lane-status 推送节流、旧数据平铺兼容、短标题落库。CHANGELOG P3 条目。全分支终审（6c9f54b3..HEAD 全 P2+P3 或 P3 段——终审范围裁定见 ledger）。

## Self-Review
- Spec §6 覆盖：6.1→T1①、6.2→T2、6.3→T1②③+T2 状态行、6.4 短标题→T1④、6.5 兼容→T2。风险：两 ID 空间（任务板 id vs chainTaskId）归组错位——T2 实现时以消息行 taskId 与 task store 对账，报告注明口径。
