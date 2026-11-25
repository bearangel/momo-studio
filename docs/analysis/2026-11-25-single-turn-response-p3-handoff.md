# 单回合应答模型 P3 → P4 交接备忘

日期：2026-11-25 · 分支 `feat/dispatch-scheduling-p3-entries`（基 = P2 head `11e733be`，堆叠于 P1→P2 之上）· P3「子 agent 条目」切片已完成（`11e733be..` 至 P3 收尾，13 提交：计划/文档 5 + 实现 5 + 修复 2 + 交接 1；整支终审 With fixes → 唯一修复波 → 复审全闭合）
依据：`docs/specs/2026-11-24-single-turn-response-design.md` §9（条目形态/状态映射/点击/退役/兼容）· §12.1 锁 9/12 · §16 裁定 #9/#10/#18/#21 · §17 实施者决定 · 预览（获批定值合同）`.omo/previews/2026-11-25-subagent-entries.html` + 补丁 `-neutral-fix.html`（方案 B）

## 一、P3 已落地（P4 的依赖面）

- **条目组件 `SubAgentEntry`**（`renderer/src/components/im/SubAgentEntry.tsx`）：ToolCallChip 同样式不可展开行；状态/文案/色调单源 `lib/sub-agent-entry.ts` 的 `entryVisualFor`（§9.2 主路径 8 格 + 回落 7 格，`Record` 类型编译期强制）；六档 toneCls 全引既有 token（neutral=`BADGE_TONE_CLASSES.neutral`/surface-3，accent=Badge accent 同对，violet=既有紫 tint）；图标 12px/stroke 1.75；子 agent 名非等宽；摘要 title→task 首行、失败原因占摘要位；元信息「耗时 · 工具 N 次」（工具次数仅执行中相位，P3-R11）；最右 PanelRightOpen；`aria-label` 消费 lib label（动作语义）。
- **数据链**：`streamSessionId → taskId（buildStreamTaskIdMap）→ task.store 行 + lane.store → deriveEntryState（三源：task 终态 > live > task 推导）→ entryVisualFor → 组件`。task 行缺 → 回落段状态（`AggregatedDispatch['status']` 七值含 timeout，P3-R9）。
- **计数换源**（§9.1 末条）：气泡在途/完成计数与条目视觉同一谓词族（`isEntryInFlight`/`isChainInFlight`/`isDispatchInFlight`），被打断的等待不再误判已完成。
- **点击定位**（§9.3）：taskId 有 → `focusChain(taskId, cycleNo)`；空窗（派单窗口）→ `openCycleNo`（当前 open 周期最大号）`focusCycle` 回落分组；无周期 no-op。`RunChainCard` 全受控（`expanded`+`onToggle`），`RunPanel.expandedChains` 单表吃「手开手合 + focus 展开」，focus 时「只看运行中」对终态目标先关。
- **气泡断开衔接**（§9.1 衔接段 + P3-R4/R5/R13/R15）：rolled 旧行标签「已收到你的补充，回应见下方」（仅 done 行）+ 徽章 plain（P3-R14）+ 条目定格（capture-on-flip 快照）+ rolled 行不渲染进度行；新气泡承接块「继续等待 N 个子 agent」+ 在途链条目重复视图（live，排除本气泡正文已渲染链，N=承接行数；中间代不挂块；N=0 整块隐藏）。
- **退役**：DispatchChip/SubAgentSection 整删（净 −945 行）；`dispatchStatusStyle`/`DISPATCH_LABEL`/`DISPATCH_TONE`/`mapDispatchStatus`/`DispatchStatus` 随删；气泡内单链停止按钮退役（单链停止唯一保留面 = 在途任务面板 InFlightPanel）；活动提示/最后活动/自动展开退役。
- **历史兼容**（§9.5）：delegated 段「已派出」渲染；`stream-aggregator`/`export-aggregator`/`markdown-exporter` 三文件零改动；旧系统行原样保留（锁 12 有 MessageList+真实 aggregateEvents 用例）。
- **e2e**：`hub-distribution.spec.ts` 按新形态改写（条目忙态 `lucide-loader-circle` / 单链停止改在途面板 aria-label / 翻终态按图标类）；实跑 5 passed / 1 failed / 8 did not run（场景 3 被**既有**活动栏「设置」按钮 detach 阻塞——P3 零改动面，**声明级归因，无 P3 前基线对照**）；顺带修复场景 2 既有文案漂移（「镜像工作空间…」→「同步配置」，计划外前置修复，控制方确认有意为之）。

## 二、P4 清场增量（P3 终审分诊 + 矩阵登记）

P1/P2 交接备忘的清场清单全部沿用。P3 新增：

- **组件抽 lib + perf**：`AgentStreamBubble`（~600 行 / 14 hook）抽 `pickOpenCycle`/`buildCarryRows` 到 lib；三个 key-gated selector 每次 task 更新做 `dispatches × tasks.find`——合并成一份派发键（carry 与 counting 各扫一遍 `stream.dispatches`）。
- **定格跨重挂载**：capture-on-flip 是组件实例级快照；会话切走再回（或列表重挂载）时 frozen mount 快照取链当前态 → 旧气泡显示「已验收」而标注仍「已收到你的补充」（P3-R5 已批准该降级）。真要真定格需把 roll 时刻条目视觉落数据层（`message_events` 或 roll 行 payload）——本切片补不了。
- **测试面**：锁 12 用例（挂 `AgentStreamBubble.test`）迁 `MessageList.test`；P3 测试面墙钟精确秒值脆弱（已冻结 2 describe，其余未冻结）；e2e spec 既有 6 条 lint error 清理。
- **已消/闭环（不重复登记）**：矩阵 5 行补哈希、计数改正、P4 表 3 例 flaky 登记（AuditLog 配额卡 / MoveToGroupDialog 分组列表 / MemberEditDialog default，隔离复跑全绿）；`ROLLED_TONE_CLS` 同源化；M-9 spec §9.2 文字列已标注（文字作 aria-label/tooltip 源，不作行内渲染）。

## 三、App 级验收观察项（momo-acceptance，合并后做）

- **硬门禁**：e2e `hub-distribution.spec.ts` 场景 16（P3 目标场景：条目忙态 → 面板停止 → 条目翻终态）**零执行证据**——必须真实 App 跑通；其余 13 场景同样未体检。
- 真实内置 agent（pm-agent + coder）组队下条目的全状态走查（矩阵 builtin 锚点归 App 级）。
- 条目点击定位（含派单空窗窗口）的实感、承接块在真实滚动中的观感、定格条目「不随链推进」的体感。
- 耗时不跳动（依赖 lane 推送节律，≥5s/链且值变化才推）——用户若反馈「耗时不动」再挂共享 1s ticker（P4 或 P3 补丁）。
- 停止按钮真实视觉对照（P2 项，若尚未做）。

## 四、切片状态

- P1 运行时：已完成（`fee959d5..bae84553`，待集成决策）。
- P2 停止：已完成（`a7c3dea9..11e733be`，待集成决策）。
- P3 子 agent 条目：已完成（`11e733be..06d728c1`，待集成决策）。
- P4 清场：未开工（本备忘 §二 + P1/P2 清单 + 矩阵 P4 表为输入）。
