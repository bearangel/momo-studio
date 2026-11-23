# 消费面矩阵 · 运行面板 UX rev2（验收反馈四改）

日期：2026-11-23 · 分支：feat/dispatch-scheduling-p1 · 依据：`.omo/previews/2026-11-23-runpanel-ux-rev2.html` 用户确认（方案 B / 350px / 80% 上限 / 单一 Dock）

## W1 消费点清单（三锚 grep 产物）

| # | 消费点 | 分类 |
|---|---|---|
| 1 | `MessageList.tsx L374-388` cycle 行渲染（CycleSummaryCard/CycleAnchorRow 分支） | 展示面 |
| 2 | `cycle-rows.ts`（isCycleAnchorRow/isCycleSummaryRow/buildCycleIndex/hasOpenCycle） | 数据通路（保留） |
| 3 | `RunPanel.tsx L192` buildCycleIndex 消费 | 数据通路（面板数据源） |
| 4 | `InputToolbar.tsx L64` / `MentionInput.tsx L279` hasOpenCycle 消费 | 数据通路（周期 hint/徽标） |
| 5 | `MessageList.tsx L103` cycleSession 判定 → 泳道降级隐藏 + 里程碑 chip「在面板查看」 | 数据通路（保留判定） |
| 6 | `CycleAnchorRow.tsx` / `CycleSummaryCard.tsx` 组件（消费方仅 MessageList；CycleAnchorHeader 仅被 SummaryCard 复用） | 展示面（删除） |
| 7 | `TaskChip` 消费方：RunChainCard / LaneBlock / MessageList 里程碑链入口 | 展示面 |
| 8 | `RunPanel.tsx` DOCK_WIDTH_CLASS w-[300px] 固定宽 | 布局 |
| 9 | `BrowserSidebar.tsx` SIDEBAR_WIDTH_{DEFAULT,MIN,MAX} 280..720 + clampSidebarWidth + 键盘调宽 + style width | 布局 |
| 10 | 宽度持久化：`ipc.browser.getSettings/updateSettings` sidebarWidth（main settings-store DEFAULT 380；ipc.ts 仅 number/finite 校验，无范围钳制） | 装配链 |
| 11 | `MiddlePanel.tsx L275/277` RunPanel + BrowserSidebar 同级装配 | 装配链 |
| 12 | `run-panel.store` collapsed/focusCycle/focusChain（消费方：RunPanel 折叠 + focus effect；MessageList 里程碑 chip focusChain） | 状态读取点 |
| 13 | `browser-visibility.store` isVisible/setVisible（消费方仅 BrowserSidebar：L69/L135 expandHint/L214 折叠钮） | 状态读取点 |
| 14 | `WorkspaceAgentMember`（instanceId/agentName JOIN 产出）+ `TaskRow.assigneeAgentId`（= subAssignmentId = instanceId，router-service L830-937 / inflight-view nameMapForSession 实证） | 数据通路（名称解析源） |

## W2 矩阵（行 = 消费点；列 = 对象生命周期）

> 本改动不新增资源类型；生命周期列映射为：新建 = 新建周期/新会话路径，存量 = 已有周期（重开会话 reload），builtin = builtin agent 成员（名称解析降级面）。四类展示面 checklist：资源目录页 / 选择器候选 / 命令引用入口（/、@）/ 编辑器——本改动均**不涉及**（无资源注册/命令/编辑器面），显式裁定为不改。

| 消费点 | 新建周期 | 存量周期（reload） | builtin agent |
|---|---|---|---|
| 1 MessageList cycle 行渲染 | 改：不再产 cycle 行（方案 B） | 改：锚点/汇总行同样不渲染（孤儿汇总行也不渲染） | n/a |
| 2 cycle-rows 数据层 | 不改：保留（面板/hint 数据源） | 不改：50 窗口补齐逻辑（25d3b870）继续生效 | n/a |
| 3 RunPanel buildCycleIndex | 不改（数据源） | 不改 | n/a |
| 4 hasOpenCycle 消费 | 不改 | 不改 | n/a |
| 5 cycleSession 判定 | 不改（泳道隐藏/面板语义依赖） | 不改 | n/a |
| 6 周期行组件 | 改：CycleAnchorRow/CycleSummaryCard + 测试删除（死代码） | 同左 | n/a |
| 7 TaskChip 消费方 | 改：RunChainCard/LaneBlock 头部换 agent 名·标题；MessageList 里程碑 chip 保留 #id 形态（消息流内链入口，用户未提且上下文在消息内） | 同左 | 改：builtin 成员 agentName 经 JOIN 已产出，直接显示；成员缺失降级「未知成员」+ tooltip 短 taskId |
| 8 RunPanel 固定宽 | 改：350 默认 + 280 下限 + 80% 视口动态上限 + 拖拽/键盘 + 持久化 | 同左（落库值越界 re-clamp） | n/a |
| 9 BrowserSidebar 宽度域 | 改：宽度上提 RightDock 共用（默认 350 同步 main DEFAULT）；键盘调宽迁移；720 上限退役为 80% 视口 | 同左 | n/a |
| 10 宽度持久化通道 | 改：语义从「浏览器侧栏宽」变「右侧 Dock 宽」——字段/类型/校验不动（number/finite），无其他消费方（main 仅存取不消费布局）；零 IPC 面变更 | 落库旧值（380/720 内）继续有效 | n/a |
| 11 MiddlePanel 装配 | 改：RunPanel+BrowserSidebar → 单一 RightDock | 同左 | n/a |
| 12 run-panel.store | 改：collapsed 迁 dock 级；focusCycle/focusChain 保留并扩语义（联动时切 run tab） | 同左 | n/a |
| 13 browser-visibility.store | 不改：per-session 记忆保留（tab=browser 且 sessionVisible 才有内容）；expandHint 额外切 browser tab（新增消费，非语义翻转） | 同左 | n/a |
| 14 名称解析 | 改：renderer 侧 members(instanceId)→agentName map（useAgentStore 已有 members 数据） | 同左 | 同第 7 行 |

## W3 diff 反查

W1 清单 14 点 vs W2 矩阵 14 行——逐一对应，差集为空。

## W4 放行门禁

1. / 命令类引用入口：不涉及（无命令面），裁定空集 ✓
2. 编辑器候选列表：不涉及 ✓
3. 资源目录页签：不涉及 ✓
4. 存量对象兼容路径：存量周期行 reload 不渲染；落库宽度越界 re-clamp；成员缺失降级「未知成员」——已写明 ✓
5. builtin/只读对象通道：builtin agent 成员 agentName 由成员 JOIN 产出（后端数据面，v2.2 修复已有）✓
6. 状态翻转类（锚点行渲染翻转、宽度语义翻转）：读取点（buildCycleIndex/hasOpenCycle/cycleSession/浏览器可见性/宽度 clamp）逐点见矩阵 2-5/9/13 ✓
7. 生效层 vs 可见层分别裁定：生效层 = cycle-rows 数据层 + RunPanel 数据源（不改）；可见层 = MessageList 渲染（改）✓
8. 验收锚点：存量 = 重开「验收测试1-2」（含已闭合+进行中周期）；builtin = coder/requirement-analyst 内置 agent 成员链卡头名称显示 ✓

## W5 验收回填（2026-11-23 实现完成）

| 格 | 证据 |
|---|---|
| ① 对话流零周期行 | MessageList.test 3 用例（进行中/闭合/孤儿汇总「不渲染」断言）+ 坏载荷平铺保持；CycleScenario 全链场景锁改方案 B 语义（绿） |
| ② 宽度域 | use-dock-width.test 9 用例（钳制三界/拖拽/键盘/resize re-clamp/竞速守卫）；RightDock.test 宽度接线 + 窄屏抽屉用例；electron settings-store/ipc 默认 350 断言同步（316/316 绿） |
| ③ 链卡头 agent 名 | RunChainCard.test 3 用例（名/降级「未知成员」/tooltip 含 taskId）；LaneBlock.test 头部改版 3 用例；RunPanel.test 集成 1 用例（instanceId 经成员表解析） |
| ④ RightDock | right-dock.store.test 5 用例（switchTab/autoTab/reveal/联动/折叠）；RightDock.test 11 用例（tab 门控/touched/focusChain/expandHint/折叠/宽度/抽屉）；MiddlePanel.test mock 换装（138/138 绿） |
| 全量 | renderer 272 文件 3805/3805 绿 + tsc 0 错；electron 660 文件 6636 绿（2 skipped 为既有）+ tsc 0 错 |
| 存量验收锚点（重开「验收测试1-2」） | 待用户实机验收（App 已带四改重启，17:57） |
| builtin（coder/requirement-analyst 成员名显示） | 待用户实机验收（数据链 = 成员表 JOIN agentName 既有） |
