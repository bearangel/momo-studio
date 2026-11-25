# P3「子 agent 条目」实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 队长气泡里的派发段从 `DispatchChip`（紫底可展开）改为与工具调用同样式的不可展开行，条目代表链（实时状态与运行面板链卡同源），点击定位到运行面板并自动展开链卡；气泡断开衔接标注；内联展开退役。

**Architecture:** renderer 内部切片（无 IPC / wire 协议变更）。数据层纯函数（链→条目状态映射、taskId 反查、链→周期号表、滚动行判定）落 `lib/`；新组件 `SubAgentEntry` 按 `ToolCallChip` 同样式渲染并自订 task/lane store；定位复用 `focusChain` 现成链路，唯一缺口是 `RunChainCard` 展开受控化。delegated 历史兼容零改动（三文件只读保留）。

**Tech Stack:** React + zustand + Tailwind 语义 token + lucide-react（renderer workspace，vitest 贴源 colocated）。

**Spec:** `docs/specs/2026-11-24-single-turn-response-design.md` §9（L323-392）· §12.1 锁 9/12 · §16 裁定 #9/#10/#18/#21 · §17 实施者决定。勘察锚点：`.omo/p3-explore-report.md`（全部 file:line 已实证，2026-11-25）。

## Global Constraints

- electron 测试只经 `cd electron && node scripts/test.mjs <文件路径>`（**不写 run 前缀**）；renderer 测试 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`；全量根 `npx pnpm@9.0.0 test`；typecheck 根 `npx pnpm@9.0.0 typecheck`（双 ws）。
- TS strict 禁 `any`/`@ts-ignore`；注释全中文；Conventional Commits 不动版本号。
- UI 纪律（v2.1 设计系统）：语义 token；lucide 图标条目状态图标 12px（`ToolCallChip` 既有口径）/ stroke 1.75；禁 emoji；状态色单源 `lib/task-status.ts`——**不新造色**（§9.2：色调类名与 `ToolCallChip`、徽章 tone 同源）。
- renderer 单测贴源 colocated（`Foo.test.tsx` 与 `Foo.tsx` 同目录）。
- **预览门禁**：Task 3/5（UI 形态）须 `.omo/previews/2026-11-25-subagent-entries.html` 获用户确认后开工；落码按「定值清单逐项对照」纪律（momo-ui-preview-rules）。Task 1/2 不涉 UI 形态（矩阵 + 纯函数，文案为 spec 钉死值）可在预览等待期先行。
- 不改 wire 协议、无 IPC 变更（§10：`RunPanelFocus`/`RunChainCard` props 均 renderer 内部）；不动 `lifecycle-runs.ts` 唯一写者。
- `delegated` 只读兼容：`stream-aggregator.ts` L319-342 / `export-aggregator.ts` / `markdown-exporter.ts` 零改动（§9.5，勘察 C16 已证兼容面现成）。
- mock 纪律：store 边界真实 zustand store / `window.api` 边界 mock；纯函数真实执行不 mock。
- 不用 codegraph（索引对本 worktree 漂移——一律直读）。

## Review Focus（spec 沉默处按合理用户预期，测试钉进所属任务）

1. **派单空窗**（taskId 反查 miss）：条目回落工具结果状态、点击定位到所属周期分组——Task 3 专项用例（锁 9）。
2. **归档/重启后的历史会话**（无 live 推送、任务行可能缺）：回落渲染不崩溃、旧 delegated 段按「已派出」渲染——Task 3/6 用例（锁 12）。
3. **终态翻转与 lane-status 陈旧竞态**（accepted/rejected 终局不经 lane 推送）：条目以 task 行终态为准（`deriveLanePhase` 权威度序）——Task 2 单测钉映射、Task 3 接线用例。
4. **滚动断开瞬间的在途链**：旧气泡条目定格断开时刻状态（不随链继续跑而更新）、新气泡「继续等待 N 个子 agent」行与重复条目、全部收口后该行隐藏——Task 5 专项用例。
5. **计数口径反转**（§9.1 末条）：在途/完成计数从「工具结果」改为「链实时状态」——被打断的等待不再误判已完成——Task 3 计数断言（分段 status 落 completed 但链仍 active 时，在途计数为 1）。

---

### Task 1: 消费面矩阵 P3 行

**Files:**
- Modify: `.omo/feature-matrices/2026-11-24-single-turn-response.md`（gitignored，不进提交；从 P2 worktree 复制而来，**只允许追加「P3 范围」节，P1/P2 节零改动**）

**Interfaces:**
- Produces: 矩阵「P3 范围」节（W1 消费点清单 / W2 契约行 / W3 反查 / W4 门禁八问）——Task 2-6 的对照面。
- Consumes: 勘察报告 `.omo/p3-explore-report.md` 的锚点清单（复核后引用）。

- [ ] **Step 1: W1 三锚 grep 枚举**（排除 `*.test.*`，命令逐字收录进矩阵）
  - 锚① 能力名消费点：`grep -rn "DispatchChip\|SubAgentSection\|AggregatedDispatch\|subStreamSessionId\|streamIdToMessageId" electron/src renderer/src tests/e2e --include="*.ts" --include="*.tsx" | grep -v "\.test\."`
  - 锚② 展示动词面：`grep -rnE "dispatches|segments\.map|renderSegments|RunChainCard|LaneBlock" renderer/src electron/src/main/im --include="*.ts" --include="*.tsx" | grep -v "\.test\."`
  - 锚③ 状态读取点：`grep -rn "deriveLanePhase\|lanePhaseStyle\|dispatchStatusStyle\|STATUS_TO_LANE_PHASE" renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."`
- [ ] **Step 2: W2 矩阵落盘**——至少 9 行（条目组件与样式 / 状态映射主路径+回落 / 数据接线（taskId 反查+task/lane store） / 计数换源 / 点击定位与链卡受控展开 / 气泡断开衔接 / 退役面（DispatchChip/SubAgentSection/单链停止/活动提示/自动展开）/ delegated 历史兼容 / e2e hub-distribution 改写），每行 新建/存量/builtin 三格「改/不改+理由」无留白；四类展示面 checklist 逐类显式裁定（资源目录/候选列表/命令引用入口/各编辑器——预期均「不改+理由」：P3 是会话内呈现切片，不触资源域）。
- [ ] **Step 3: W3 反查差集闭合** + **Step 4: W4 门禁八问**逐问作答带矩阵行号。
- [ ] **Step 5: 自查**——P1/P2 节零改动（diff P2 原版验证）；`git status --porcelain` 零新增；报告写 `.superpowers/sdd/` 工作区。

### Task 2: 条目数据层（renderer 纯函数）

**Files:**
- Create: `renderer/src/lib/sub-agent-entry.ts` + `renderer/src/lib/sub-agent-entry.test.ts`
- Modify: `renderer/src/lib/cycle-rows.ts`（追加 `buildChainCycleNoMap`）+ `renderer/src/lib/cycle-rows.test.ts`
- Modify: `renderer/src/components/im/MessageList.tsx:104-111`（局部表改引共享函数）

**Interfaces（Task 3/4/5 消费，签名冻结）:**
```ts
// sub-agent-entry.ts
export type EntryState =
  | { kind: 'chain'; phase: LanePhase; taskStatus: TaskStatus }
  | { kind: 'fallback'; status: AggregatedDispatch['status'] };
export function deriveEntryState(
  task: TaskRow | undefined, live: LaneStatus | undefined, fallbackStatus: AggregatedDispatch['status'],
): EntryState;
// chain 优先：task 行 + live 经 deriveLanePhase；task 与 live 双缺 → fallback
// P3-R9：fallback 状态类型 = AggregatedDispatch['status']（七值含 'timeout'，
// stream-aggregator L26-43 现成）——DispatchStatus 六值不含 timeout 且属退役链，
// 不引入该依赖；timeout 直接映射「超时」（spec §9.2 回落表）。
export type EntryTone = 'neutral' | 'accent' | 'warning' | 'violet' | 'success' | 'error';
export type EntryIcon = 'clock' | 'loader' | 'hourglass' | 'circle-check' | 'pause-circle' | 'circle-slash' | 'circle-x' | 'send';
export interface EntryVisual { icon: EntryIcon; label: string; tone: EntryTone }
export function entryVisualFor(state: EntryState): EntryVisual;   // §9.2 两表逐字
export function entryElapsedMs(task: TaskRow | undefined, now: number): number | null;
// startedAt → completedAt ?? acceptedAt ?? submittedAt ?? now；startedAt 缺 → null（不显示）
export function entryToolCount(live: LaneStatus | undefined, task: TaskRow | undefined): number | null;
// live.toolCalls ?? task.toolCallsUsed；双缺 → null
export function buildStreamTaskIdMap(messages: ImMessage[]): Map<string, string>;  // streamSessionId → taskId
export function collectRolledStreamIds(messages: ImMessage[]): Set<string>;        // '#roll<N>' 后缀行 → 基础 ssi
// cycle-rows.ts
export function buildChainCycleNoMap(cycleIndex: CycleIndex): Map<string, number>; // 锚点 taskIds → cycleNo
```
- **状态映射表（§9.2 主路径，逐字）**：排队（queued/assigned/session_queued/draft/pending）`Clock` 中性；执行中（active/in_progress）`Loader2` accent；等待答复（waiting_human）`Hourglass` warning；等待裁决（waiting_leader/submitted）`CircleCheck` warning；暂停（standby/paused）`PauseCircle` violet；已验收（terminal/completed）`CircleCheck` success；已中断（terminal/cancelled）`CircleSlash` 中性；失败（terminal/failed）`CircleX` error + 原因首行占摘要位。**回落表（§9.2）**：queued→排队中性；executing→执行中 warning；completed→已结束 success；failed→失败 error；timeout→超时 error；aborted→已中断 中性；delegated→已派出 `Send` 中性。
- **实现锚点**：`STATUS_TO_LANE_PHASE`（task-status.ts L171-184）全枚举覆盖（含 draft/pending/assigned/session_queued→queued）；`deriveLanePhase` L196-204 权威度序；`TaskRow` 字段 types.d.ts L250-288；`ImMessage.taskId` L858；roll 后缀格式 `'<ssi>#roll<N>'`（stream-relay L579）。

- [ ] **Step 1: 写红灯测试**——§9.2 两表逐值断言（icon/label/tone 全 8+7 格）；`deriveEntryState` 三源优先级（task 终态 > live > fallback / 双缺 fallback / 空窗无 task 行）；`entryElapsedMs`（startedAt 缺 null、completedAt/acceptedAt/submittedAt 界点、执行中 now）；`entryToolCount`（live 优先、兜底 toolCallsUsed、双缺 null）；`buildStreamTaskIdMap`（命中/miss/roll 行 taskId 继承）；`collectRolledStreamIds`（#roll2 后缀解析、无 roll 时空集）；`buildChainCycleNoMap`（多周期 taskIds、未分组不含）。既有 MessageList 测试全绿作共享函数等价锁。
- [ ] **Step 2: 跑红** `cd renderer && npx pnpm@9.0.0 vitest run src/lib/sub-agent-entry.test.ts`
- [ ] **Step 3: 实现**（纯函数零 React 依赖；注释解释「为什么」——条目代表链非工具调用的理由写进文件头）
- [ ] **Step 4: 跑绿 + MessageList.test + 根 typecheck**
- [ ] **Step 5: Commit** `feat(im): 子 agent 条目数据层（链状态映射/周期号表/滚动反查）`

### Task 3: 条目组件 + 气泡接入 + 退役（预览门禁）

**Files:**
- Create: `renderer/src/components/im/SubAgentEntry.tsx` + `SubAgentEntry.test.tsx`
- Modify: `renderer/src/components/im/AgentStreamBubble.tsx`（`DispatchSegment` L89-111 重接、计数 L190-197 换源、`streamIdToMessageId` L168-174 扩读 taskId）
- Delete: `renderer/src/components/im/DispatchChip.tsx` + `DispatchChip.test.tsx`、`SubAgentSection.tsx` + `SubAgentSection.test.tsx`
- Modify: `renderer/src/components/im/AgentStreamBubble.test.tsx`（dispatch 集成区 L283-434/485-551 大改）
- Modify: `tests/e2e/hub-distribution.spec.ts`（气泡内单链停止用例改走「在途任务」面板入口）

**Interfaces:**
- Consumes: Task 2 全部导出；`useTaskStore`/`useLaneStore` selector；`focusChain(taskId, cycleNo)`/`focusCycle(cycleNo)`（run-panel.store L34-51）。
- Produces: `SubAgentEntry({ segment, taskId, cycleNo, frozen }: { segment: AggregatedDispatch; taskId: string | undefined; cycleNo: number | null; frozen?: boolean })`——Task 5 消费 `frozen`；点击行为冻结为 Task 4 前可先接 `focusChain`。
- **行形态（§9.1 + 预览定值合同）**：容器 `flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs` + toneCls（`ToolCallChip` L116-119 同款，无 border 无紫底）；`[状态图标 12px] [子 agent名（非等宽，占工具名位 text-primary）] [任务摘要 min-w-0 truncate text-[11px] text-secondary（title ?? task 首行；failed 显示原因首行）] [右侧元信息 ml-auto text-[11px] text-tertiary：进行中「耗时 · 工具 N 次」/已结束「总耗时」/缺数据不显示] [PanelRightOpen 12px 最右]`。toneCls 六档：**neutral `bg-surface-3 text-secondary`（`BADGE_TONE_CLASSES.neutral` 同源——P3-R12：预览画布 bg-canvas ≠ 生产气泡 surface-2，原 surface-2 会「同色叠同色」行面消失；用户已确认补丁预览方案 B）**、warning `bg-status-warning-tint text-status-warning`、success `bg-status-success-tint text-success`、error `bg-status-error-tint text-status-error`（`ToolCallChip` L93-99 现成）；**accent 取徽章 accent 同对 token（`BADGE_TONE_CLASSES.accent` 的 bg/text token 对——task-status.ts 实测定值，不新造色）**、violet 取 `DispatchChip` 既有 `bg-status-violet-tint` + `text-status-violet`。
- **store 订阅粒度**：`SubAgentEntry` 内部 `useTaskStore(s => taskId ? s.tasks.find(t => t.id === taskId) : undefined)` + `useLaneStore(s => taskId ? s.laneStatusByTask.get(taskId) : undefined)`；派单空窗（taskId undefined）走 fallback。
- **计数换源（§9.1 末条）**：`dispatchTotal/dispatchCompleted/inFlightSubs` 改为按段逐条 `deriveEntryState`：在途 = chain 模式 phase ≠ terminal / fallback 模式 status ∈ executing|queued；其余计完成。段级 taskId 用 `AgentStreamBubble` 内一次 `useMemo`（`buildStreamTaskIdMap(messages)`）。
- **退役面**：DispatchChip/SubAgentSection 整删（grep 零残留）；活动提示（`deriveActivity`）、`LastActivity`（条目路径；InFlightPanel L134 保留）、自动展开逻辑随组件消失；单链停止按钮退役（§8.4/§9.4——单链停止唯一保留面 = 在途任务面板）。

- [ ] **Step 1: 写红灯测试**（锁 9 组件面）：8 主态 + 回落态的图标/文字/色调渲染；不可展开（无展开区/无 chevron）；点击调 `focusChain(taskId, cycleNo)`（store spy）；taskId 缺时空窗渲染 fallback 视觉；delegated 段「已派出」；计数换源断言（段 status=completed 但链 active → 在途 1）；既有 `AgentStreamBubble` 用例适配。
- [ ] **Step 2: 跑红 → Step 3: 实现**（`DispatchSegment` 重接 + 新组件 + 删除退役面 + `hub-distribution.spec.ts` 改写）→ **Step 4: 跑绿 + 根 typecheck**（Playwright spec 仅 typecheck；实际跑归 Task 6）
- [ ] **Step 5: Commit** `feat(im): 子 agent 条目组件接入队长气泡并退役 DispatchChip/SubAgentSection`

### Task 4: 点击定位与链卡受控展开

**Files:**
- Modify: `renderer/src/components/im/RunChainCard.tsx`（L55 内部 state 受控化）+ `RunChainCard.test.tsx`
- Modify: `renderer/src/components/im/RunPanel.tsx`（focus effect L281-311 扩展）+ `RunPanel.test.tsx`
- Modify: `renderer/src/components/im/SubAgentEntry.tsx`（点击接定位：taskId 有 → `focusChain`；空窗 → `focusCycle(cycleNo)` 定位分组）+ 测试

**Interfaces:**
- Produces: `RunChainCard` props 追加 `expanded: boolean; onToggle: () => void`（**删除内部 useState**，外部全控）；`RunPanel` 新增 `expandedChains: ReadonlySet<string>` state（用户手开/手合 + focus 自动展开同写此表）。
- Consumes: `RunPanelFocus` **不扩展**（`targetTaskId`+`seq` 足够——P3-R2 裁定）；`focusChain` 已内置 `reveal('run')`（run-panel.store L48-51）。
- **定位语义（§9.3）**：focus effect 追加两步——① `expandedChains` 加 targetTaskId（自动展开链过程）；② `runningOnly` 开着且目标链 `deriveLanePhase === 'terminal'` 时先 `setRunningOnly(false)`（§9.3「只看运行中」先关）。空窗点击（无 taskId）→ `focusCycle` 定位周期分组（现成语义）；链不在锚点下 → 未分组兜底（`cycleNo = null`，现状保留）。

- [ ] **Step 1: 写红灯测试**——受控展开（props 驱动 / onToggle 回调 / 内部 state 删除后用户手开仍可用）；focus → 链卡展开 + 滚动高亮（既有 L421-479 断言扩展）；runningOnly 开 + 终态链 → 定位前自动关；条目点击空窗 → `focusCycle`；锁 9「定位后链卡展开」。
- [ ] **Step 2: 跑红 → Step 3: 实现 → Step 4: 跑绿（含 RunPanel/RunChainCard/MessageList/RightDock 回归）+ 根 typecheck**
- [ ] **Step 5: Commit** `feat(im): 条目点击定位与链卡受控展开`

### Task 5: 气泡断开衔接（预览门禁）

**Files:**
- Modify: `renderer/src/components/im/AgentStreamBubble.tsx`（rolled 判定 + 标签覆盖 + 新气泡承接块）+ `AgentStreamBubble.test.tsx`
- Modify: `renderer/src/components/im/SubAgentEntry.tsx`（`frozen` 快照）+ 测试

**Interfaces:**
- Consumes: Task 2 `collectRolledStreamIds`/`buildStreamTaskIdMap`；Task 3 `SubAgentEntry.frozen`。
- **语义（§9.1 衔接段 + P3-R4/R5 裁定）**：
  - 旧行 rolled 判定 = 行 `streamSessionId ∈ collectRolledStreamIds(messages)`；旧气泡状态标签「已结束」→「**已收到你的补充，回应见下方**」（仅 rolled 行覆盖；正常结束行不变）。
  - 旧气泡内条目 `frozen`：roll 检出瞬间快照当时的 `EntryVisual`（capture-on-flip）；历史加载时已 rolled → mount 时快照当前最优值。冻结后不随链继续跑而更新。
  - 新气泡（`streamSessionId` 带 `#roll<N>` 后缀）开头承接块：`[Hourglass 12px] 继续等待 N 个子 agent` 一行 + 这些链的条目重复视图（live）；N = **当前未闭合周期的在途链数**（`buildCycleIndex` 锚 taskIds → deriveLanePhase ≠ terminal）；条目名/摘要来源 = taskId→段反查（`buildStreamTaskIdMap` 反转），段缺失回落 `TaskRow.title` + assignee 名；**全部收口（N=0）后整块隐藏**。
- [ ] **Step 1: 写红灯测试**——rolled 旧气泡标签文案 + 正常行不变；冻结（roll 后链状态推进，旧气泡条目不变）；新气泡承接行 + 重复条目 + live 更新；N=0 隐藏；无 roll 会话零影响。
- [ ] **Step 2: 跑红 → Step 3: 实现 → Step 4: 跑绿 + 根 typecheck**
- [ ] **Step 5: Commit** `feat(im): 气泡断开衔接（旧气泡定格标注与新气泡继续等待行）`

### Task 6: 集成锁 + 全量验证 + 矩阵回填

**Files:**
- Modify: `renderer/src/components/im/AgentStreamBubble.test.tsx`/`SubAgentEntry.test.tsx`/`RunPanel.test.tsx`（锁 9 收口核对，缺则补）
- Modify: `.omo/feature-matrices/2026-11-24-single-turn-response.md`（W5 回填 P3 行，gitignored）

**Interfaces:**
- Consumes: Task 1-5 全部交付。
- **锁 9 全项清单**（逐条核对在场）：各链状态图标与文字 / 等待被注入打断后条目仍显示执行中与耗时（roll 冻结场景）/ 链提交后显示等待裁决 / 取不到任务行回落工具结果状态 / 点击 `focusChain(taskId, cycleNo)` 且不渲染内联展开 / 派单空窗回退分组定位 / 定位后链卡展开。**锁 12**：含 `delegated` 段与旧系统行的历史会话按 §9.5 渲染不崩溃。
- [ ] **Step 1: 锁 9/12 逐项核对**（缺项补用例；空窗/竞态/历史三类错误路径专项在场）
- [ ] **Step 2: e2e `hub-distribution.spec.ts` 实跑**——先 `npx pnpm@9.0.0 build` 再单 spec（`npx pnpm@9.0.0 e2e -- tests/e2e/hub-distribution.spec.ts` 按仓库实际 e2e 入口）；构建/环境受阻则如实记录，归 App 级验收（momo-acceptance）复核，不得静默跳过
- [ ] **Step 3: 全量**——根 `npx pnpm@9.0.0 typecheck` + 根 `npx pnpm@9.0.0 test`（双 ws 全量 EXIT=0）；vitest 非正常退出清孤儿；renderer 全量后复跑一次确认无 flaky 误报
- [ ] **Step 4: 矩阵 W5 回填**（P3 行证据 / P4 行标「待 P4」；预览定值逐项对照表落报告）
- [ ] **Step 5: Commit** `test: 子 agent 条目集成锁与全量验证`

## 我的裁定（P3-R，实施中不得静默偏离）

| # | 裁定 | 依据 |
|---|---|---|
| P3-R1 | 新 lib `sub-agent-entry.ts` + 组件 `SubAgentEntry.tsx` 命名；共享「会话在跑」selector 沿用 P2 `useSessionRunning` 不动 | §17 决定点 1 |
| P3-R2 | `RunChainCard` 全受控（`expanded`+`onToggle`，内部 state 删）；`RunPanel` 维护 `expandedChains` Set（仿 `expandedHistory` 先例 L194）；`RunPanelFocus` 不扩展 | §17 决定点 2 |
| P3-R3 | 耗时主取 `TaskRow.startedAt→终态界点`（`LaneStatus` 无 startedAt，勘察 D20-2）；工具次数 `live.toolCalls ?? task.toolCallsUsed`；缺数据不显示 | §17 决定点 5 |
| P3-R4 | 承接块显示条件 = 未闭合周期存在在途链；全收口隐藏；条目名/摘要 taskId→段反查、缺段回落 TaskRow.title + assignee 名 | §9.1 衔接段 |
| P3-R5 | 冻结 = capture-on-flip 快照；历史加载已 rolled → mount 快照 | §9.1「定格为断开时刻的状态」 |
| P3-R6 | 执行中 accent 行底取 `BADGE_TONE_CLASSES.accent` 同对 token；violet 取 DispatchChip 既有对——零新造色 | §9.2「同源不新造色」 |
| P3-R7 | 计数口径：在途 = chain 模式非 terminal / fallback 模式 executing\|queued | §9.1 末条 |
| P3-R8 | 气泡内单链停止 e2e 改走「在途任务」面板（InFlightPanel cancelChain——§8.4 唯一保留面） | §17 决定点 8 |
| P3-R9 | EntryState fallback 状态类型 = `AggregatedDispatch['status']`（七值含 'timeout'）；`DispatchStatus` 与 `mapDispatchStatus`（timeout→failed 归并）随 DispatchChip 退役不复活；`DISPATCH_LABEL`/`DISPATCH_TONE` 随 dispatchStatusStyle 一并删 | spec §9.2 回落表 + Task 1 评审 Important（DispatchStatus 六值无 timeout，矩阵行 7 消费方实证归零） |
| P3-R10 | `entryElapsedMs` 终态且三界点全缺 → null（缺数据不显示） | Task 2 评审 Minor #2（`?? now` 渲染「越等越久」）+ spec §17 |
| P3-R11 | 工具次数仅「执行中」（tone=accent）显示，对齐预览 B 组 | Task 3 评审 Minor #4（预览 B 组排队/等待/暂停 meta 为空） |
| P3-R12 | neutral toneCls = **`bg-surface-3 text-secondary`**（`BADGE_TONE_CLASSES.neutral` 同源）——原 surface-2 与生产气泡同色、行面消失；用户已确认补丁预览方案 B（`.omo/previews/2026-11-25-subagent-entries-neutral-fix.html`） | Task 3 评审 Minor 0（预览画布 bg-canvas ≠ 生产气泡 surface-2）+ 用户 2026-11-25 裁定 |

## 验收（切片 3 完成标志，§14）

锁 9 全绿 + 锁 12 全绿 + 双 ws 全量 EXIT=0 + 预览定值逐项对照全打勾 + 矩阵 W5 P3 行回填。
