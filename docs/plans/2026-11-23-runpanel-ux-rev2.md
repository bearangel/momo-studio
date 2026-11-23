# 实施计划 · 运行面板 UX rev2（验收反馈四改）

日期：2026-11-23 · 分支：feat/dispatch-scheduling-p1
依据：`.omo/previews/2026-11-23-runpanel-ux-rev2.html`（用户确认：①方案 B ②350 默认/80% 上限 ③照预览 ④单一 Dock）
矩阵：`.omo/feature-matrices/2026-11-23-runpanel-ux-rev2.md`

## 目标

1. **①方案 B**：对话流完全移除周期行（锚点行 + 汇总卡不再渲染；周期信息全在运行面板）。数据层（cycle-rows.ts / 锚点落库 / 50 窗口补齐）不动——RunPanel/InputToolbar/MentionInput 的数据源依赖保持。
2. **②宽度**：运行面板缺省 350px、下限 280、上限 80% 视口（动态，随窗口 resize re-clamp）；拖拽左缘 + 键盘（←/→ ±16，Home/End 到界）；持久化复用 `browser:updateSettings.sidebarWidth`（语义上提为「右侧 Dock 宽」，IPC 契约零变更）。
3. **③链卡头**：`agent名 · 标题` 替代 `#UUID + 标题`；名称源 = `TaskRow.assigneeAgentId`（= instanceId）→ `useAgentStore.members` JOIN `agentName`；缺失降级「未知成员」+ tooltip 短 taskId。RunChainCard 与 LaneBlock（非周期会话泳道）同步改；MessageList 里程碑 chip 保留原形态。
4. **④RightDock**：MiddlePanel 中 RunPanel + BrowserSidebar 合并为单一右侧 Dock——Tab 条「浏览器 | 运行」（运行 Tab 仅协作会话出现；有进行中周期显示 5px accent 点；缺省浏览器）；共用宽度/折叠；`focusCycle/focusChain` 联动切 run tab；`expandHint` 联动切 browser tab。

## 任务切分（顺序执行，每步测试红绿）

### T1 运行面板宽度可调（RunPanel.tsx）

- 移除 `DOCK_WIDTH_CLASS w-[300px]`，宽度改 inline style。
- 常量：`WIDTH_DEFAULT=350` / `WIDTH_MIN=280` / `maxWidthPx() = Math.max(WIDTH_MIN, Math.round(window.innerWidth*0.8))`。
- 拖拽手柄：左缘 6px（`col-resize`，hover 显 2px accent 竖条）——移植 BrowserSidebar 手势（dragStartRef + document mousemove/up + widthUserTouchedRef 防晚到落库值覆盖）。
- 键盘：容器 tabIndex + ArrowLeft/Right/Home/End（±16 / 到界）。
- 窗口 resize 监听 re-clamp。
- 持久化：挂载读 `ipc.browser.getSettings(workspaceId).sidebarWidth`（越界/非有限 re-clamp）；拖拽/键盘提交 `updateSettings({sidebarWidth})`。workspaceId 从活跃会话行取。
- 窄屏抽屉模式（<1100px）不变（宽度仅 dock 模式生效）。
- 测试：默认 350 渲染、clamp 三界、越界落库值 re-clamp、持久化提交调用、resize re-clamp（jsdom mock innerWidth）。

### T2 链卡头 agent 名（RunChainCard / LaneBlock / RunPanel / 数据源）

- 新建 `useAgentNameByInstance(): Map<string, string>`（useAgentStore members → Map<instanceId, agentName>）——或直接在 RunPanel/LaneBlock 消费方构建（members 已在 useBotNameMap 同源加载）。
- `RunChainCard`：头 `agent名 · 标题`（名 text-xs 500 text-primary；「·」分隔；标题 truncate；phase/计数列不变；title 属性 = `taskId` 全量 + 标题）。`FallbackChip`（task 缺席）→「未知成员」+ 短 taskId tooltip。
- `LaneBlock`：同步换头（同一形态）。
- MessageList 里程碑 chip 不动。
- 测试：名称渲染、多链可辨、降级「未知成员」、tooltip 含 taskId。

### T3 对话流零周期行（方案 B）

- `MessageList.tsx` timeline rows 循环：锚点/汇总行分支不再 push cycle 行，仅维护 `inOpenCycle` 游标 + `emittedCycles`（保证行被跳过不按普通消息渲染）。渲染分支（row.kind==='cycle'）与 imports 删除。
- 删除组件：`CycleAnchorRow.tsx`、`CycleSummaryCard.tsx` + 两者测试文件。`CycleAnchorHeader` 无其他消费方（grep 实证）。
- `cycle-rows.ts`、locate-message.ts、isTopLevelMessage 周期分支：**不动**（数据层 + 泳道降级判定依赖）。
- 测试改写：MessageList 周期会话——锚点/汇总行不渲染、里程碑 chip「在面板查看」仍在、owner 消息「已送达队长」标记仍在（inOpenCycle 逻辑保留的回归锁）；非周期会话泳道行为不变。

### T4 RightDock 合并（新组件 + MiddlePanel + BrowserSidebar 退役宽度）

> 终审裁定（2026-11-23）：①自动切 tab 取 runLive 上升沿 + 会话变化二条件——同会话周期闭合不切走（方案 B 后运行 tab 是周期汇总唯一入口）；②链卡头降级 tooltip 用完整 taskId（优于本计划原定的短 id——更利排查，实现与测试以此为准）。

- 新 `renderer/src/components/layout/RightDock.tsx` + `renderer/src/stores/right-dock.store.ts`（activeTab: 'browser'|'run'、collapsed、touched 标志——zustand，与 run-panel.store 同范式）。
- 装配：MiddlePanel L275/277 替换为 `<RightDock workspaceId={workspace.id} />`。
- Tab 规则：非协作会话无 run tab；切换会话时若协作 + hasOpenCycle(该会话消息) 且未 touched → 自动切 run；touched 在会话切换时重置；expandHint（agent 导航）→ 切 browser。
- 内容：tab=browser → `<BrowserSidebar workspaceId/>` 原样（tab 切走即卸载——其卸载零报/重挂恢复语义已备）；tab=run → `<RunPanelBody/>` 逻辑迁入（会话门控在 dock 层）。
- 宽度/折叠/键盘/持久化从 T1 的 RunPanel 上提到 RightDock；run-panel.store 的 `collapsed` 迁 dock（`focusCycle/focusChain` 保留在 run-panel.store，语义扩为「切 run tab + 展开 dock」——RunPanel focus effect 或 dock 层消费）。
- BrowserSidebar：宽度状态/拖拽/键盘/持久化退役（容器 `w-full` 填满 dock 内容区；rect 上报走 DOM 实测，自动跟随 dock 宽度）；per-session visible（折叠条）保留；main DEFAULT_BROWSER_SETTINGS.sidebarWidth 380→350（settings-store 常量，旧库已有值照读）。
- 窄屏：dock 转底部抽屉（tab 条 + 当前 tab 内容）——沿用 RunPanel 现有 NARROW_VIEWPORT_PX 语义。
- 测试：RightDock 渲染/切 tab/非协作无 run tab/自动切 run/expandHint 切 browser/折叠；MiddlePanel 装配断言更新；BrowserSidebar 宽度退役后既有测试改写。

## 红线对照

- 数据层/写路径不动：锚点落库、50 窗口补齐、cycle-rows 全保留（25d3b870 修复语义不回退）。
- IPC 零面变更：sidebarWidth 字段复用（number/finite 校验不变）；不动 hub 协议。
- 设计系统：语义 token / lucide 16px stroke1.75 / 原子组件（Switch/IconButton/Badge 复用）。
- 版本号不动；Conventional Commits；注释中文。

## 验收（W5 回填）

1. 重开「验收测试1-2」（存量）：对话流无周期行；Dock 出现；run tab 周期分组含已闭合+进行中；链卡头显示 coder / requirement-analyst 名；拖宽至 80% 视口；切浏览器 tab 网页正常。
2. 新建协作会话派发（新建周期）：切会话自动到 run tab；锚点行不再出现在对话流；里程碑 chip「在面板查看」仍可定位。
3. 快速会话：无 run tab；Dock = 浏览器单 tab。
4. 双 workspace typecheck 0 错；renderer 全量绿；electron 套件不受影响（数据层未动）。
