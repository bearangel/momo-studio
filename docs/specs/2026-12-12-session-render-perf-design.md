# 会话切回渲染性能（三刀减负）设计

- 日期：2026-12-12
- 状态：P1 已交付（Task 1-2 合入 main，2026-12-13）；A2/A3 按负责人裁定并入时间线虚拟化专项（附录 B3，spec `docs/specs/2026-12-13-timeline-virtualization-design.md`）
- 上游：用户反馈（Windows 12 代 i5 笔记本，写标书长会话，切回冻结 1-3 秒）
- 关联前科：`docs/specs/` 2026-09-25 工作空间切换卡顿修复（主进程事件裁剪，见 `electron/src/main/im/events-pruning.ts` 头注释）——同一症状的前一半，本次修后一半

## 一句话取舍

**切回已访问会话不重新拉数据，卡的是纯渲染——三条渲染层小刀（共享派生、巨型回复折叠、Markdown 减负）+ 一把测量尺子，不引入虚拟化、不改数据与聚合语义。**

## 1. 背景与症状

用户在 Windows（12 代 i5 笔记本）用单个 agent 写标书：单条 agent 回复含 580+ 工具调用、500+ 思考段，会话累计几百条回复。**从别处切回该会话时界面冻结 1-3 秒**。经确认触发形态为两种：

1. **视图切换**：看板/资源库/设置 → 切回会话视图（`MiddlePanel` 按 `activeView` 分发，IM 面板卸载重挂）
2. **会话切换**：别的会话 → 切回本会话（`MessageList` 换 messages 数组，全部行重挂）

## 2. 诊断（读码结论）

### 2.1 数据侧无罪

`session.store.selectSession`：切回已访问过的会话时 `hasMessages` 为真，**不重拉 IPC**；store（zustand 模块级单例）跨视图切换存活。两条触发路径都是**纯渲染层从零重挂**。主进程侧的历史卡顿（2026-09-25 实录「全量 eventsByMessage … 主进程事件循环阻塞 1-3s」）已由事件裁剪治理（首拉 50 条消息 / 单消息超 2000 事件降级压缩快照 / thinking 2000 字符、工具结果 800 字符 wire 截断），与本症状无关。

### 2.2 渲染层成本叠加（无任何虚拟化——renderer 无 react-window/virtua 依赖）

| 成本 | 机制 | 量级（用户案例） |
|---|---|---|
| 巨型单条回复全量渲染 | `AgentStreamSegments` 把全部段落建成组件：580 `ToolCallChip` + 500 `ThinkingSection` + text 段 | 一条消息 1000+ 组件挂载 |
| O(N²) 会话级派生 | 每条 agent 消息的 `AgentStreamSegments` 与每个 `AgentReplyGroup` 各自 `useMemo` 对**全会话消息数组**跑 `buildCycleIndex`（含周期行 JSON.parse）/ `buildChainCycleNoMap` / `buildStreamTaskIdMap` / `collectRolledStreamIds` / `buildDispatchSegmentByTaskId` | 几百实例 × 全量扫描 |
| Markdown 逐段全量重解析 | `MarkdownBody` 无 memo、无缓存；重挂即重新 ReactMarkdown + remarkGfm parse；终态代码块 shiki 高亮亦是挂载即付 | 几百个 text 段 |

**各成本的真实占比未经实测**（静态分析只能排出场次）。本设计因此把测量夹具作为第一交付物：先量基线拿到构成，再动刀，修后复测量化效果（红线：先复现后修复）。

## 3. 方案

三刀全在 renderer，零新依赖，不改 IPC 契约、不改聚合器（`aggregateEvents`）与 store 语义。

### 3.1 A1 共享派生（消 O(N²)）

**现状**：五个纯函数派生散在各组件的 `useMemo` 里，输入都是同一份 `messagesBySession.get(sessionId)` 数组：

- `buildCycleIndex` / `buildChainCycleNoMap`（`renderer/src/lib/cycle-rows.ts`）
- `buildStreamTaskIdMap` / `collectRolledStreamIds`（`renderer/src/lib/sub-agent-entry.ts`）
- `buildDispatchSegmentByTaskId`（`renderer/src/lib/dispatch-segment.ts`——注意它读 `useStreamStore.getState().streams`，**不是纯函数**）

**改法**：新模块 `renderer/src/lib/session-derivations.ts`，导出 `sessionDerivations(messages: readonly ImMessage[])`，内部按 `messages` 数组**引用**做 WeakMap 缓存（仓库既有惯例：`task.store` 的 `selectBoardTasks` 按引用缓存同款）。一次变更算一份，全树共享。消费点改线：

- `MessageList`、`AgentReplyGroup`、`AgentStreamSegments`（两处调用形态共用）
- `RunPanelBody`（同款派生的第五消费点，顺手受益，不改其行为）

**改线边界（附录 A · A3 修订）**：A1 的边界 = **时间线主路径上的全部会话级同模式扫描**，不止五函数——独立评审查出 `AgentReplyGroup.familyRowIds`（`AgentReplyGroup.tsx:325-342`，逐组逐行扫全会话）与 `countFamilyToolCalls`（`aggregate` 内逐流族扫全会话）量级与五函数同阶且就在症状主路径上，按五函数字面清单执行、门禁会落空。两处并入本刀：`sessionDerivations` 增产一项**会话级族索引**（baseSsi → 行集，`streamSessionId.split('#')[0]` 单次归类），`familyRowIds` 由族索引直接查表、`countFamilyToolCalls` 由族索引 + streams 归并（其缓存键同 §3.1 细节 2 须含 streams 引用）。面板 / hub 路径的同模式扫描（`StreamStatusRow` 直调 `buildStreamTaskIdMap`、其 `familyMessageIds` 逐气泡扫全会话）**顺手改线但进门禁口径外**——不在用户症状主路径。

**分流裁决规则（预写）**：复测中 profiler 若显示时间线主路径仍有同模式扫描占大头 → 本刀内扩；面板 / hub 路径占大头 → 另行立项，不撑大本刀。

**两个必守细节**：

1. `?? []` 会每次渲染造新空数组、击穿引用缓存——空输入统一走模块级共享空数组常量。
2. `buildDispatchSegmentByTaskId` 的缓存键必须含 `streams` Map 的引用（流终态 / `expand*` 都会换 Map），否则派发段反查表会拿陈旧流。单独一层 WeakMap 键 `(messages, streams)` 或流版本号，实现取更简单者。

**配套短路**：`AgentStreamSegments` 里那组派生（`streamTaskIdMap` / `cycleIndex` / `chainCycleNoMap` / `openCycleNo`）只被 `DispatchSegment` 消费——`stream.dispatches.length === 0` 的消息（大多数）整个跳过，不进缓存也不订阅。短路与缓存并存：短路先判，命中才走共享派生。

**行为不变量**：缓存命中与直算逐字段深度相等（回归锁锁死）；messages 数组引用一换即整体失效重建。

### 3.2 A2 巨型回复折叠（新交互，走预览门禁）

**现状**：终态巨型消息的 1000+ 段全量挂载，折叠态段落（`ThinkingSection` / `ToolCallChip`）只是内容少渲染，组件本身全建。

**改法**：折叠点落 `AgentStreamSegments`（组内行 `GroupAgentRow` 与独立气泡 `AgentStreamBubble` 两路共用——单点覆盖）。`renderSegments`（`groupToolSegments` 之后）长度超阈值时，默认只渲染尾部 N 段，头部收进一条折叠条：

- 常量：`FOLD_THRESHOLD = 150`（超过才折）、`FOLD_TAIL = 100`（折叠态渲染尾部段数）——预览与实测后可调
- 触发条件：`!isStreaming && renderSegments.length > FOLD_THRESHOLD`（**流式中永不折叠**——折叠阈值随段数增长反复翻转会造成抖动）
- 折叠条：一条全宽按钮「已折叠更早 N 段 · 点击展开」（N = 总段数 − FOLD_TAIL），点击展开全部段
- 展开状态：模块级 `Set<messageId>`，**内存态**（不落库）；切视图/切会话重挂后不丢（这正是本症状要保的）；App 重启后回到折叠态
- **展开单向**：不提供「再折叠」按钮——避免展开后收起造成滚动位置跳变；重启或阈值调整前保持展开

**红线**：折叠是**纯渲染层**动作——`aggregateEvents` / `stream.store` / 事件数据零改动；段序不变、不吞内容（展开即全量原样）；折叠态不改变 `blankKey` 等流式选择器的输入。

**预览门禁（momo-ui-preview-rules P1，新组件）**：折叠条是时间线内新可见元素——三态静态预览（折叠条 / 展开后无条 / 流式中不出现）先做、确认后实现。视觉基调：与既有 chip 同族（`border-subtle` / `bg-surface-2` / `text-secondary` / 11-12px），不引入新色。

### 3.3 A3 Markdown 渲染减负

**改法**（两层，独立可摘）：

1. **`MarkdownBody` 包 `React.memo`**（props 即 content 字符串 + `deferHighlight`）——同内容重渲染不再重复 parse。防重渲染，不防重挂。
2. **懒渲染 `LazyMarkdownBody`**：挂载时先以纯文本渲染（`whitespace-pre-wrap`），IntersectionObserver 首次命中视口后永久切 `MarkdownBody`；「已见」键（messageId + 段序）记模块级 Set，重挂不再降级闪变。切回场景视口内（底部）的段落直接 markdown，视口外纯文本，滚入自愈。

**条件项（实测驱动）**：终态代码块的 shiki 高亮（挂载即付）若在 profiler 里占大头，把非视口代码块的高亮沿用同一 IntersectionObserver 模式延迟——不预先实现，基线报告说了算。

**已知取舍**：纯文本降级期间无链接/加粗等富格式，滚入视口后自愈；流式活跃段不经过懒渲染（本就 `deferHighlight`）。

### 3.4 测量尺子（夹具 + CDP，第一交付物）

- **夹具**：隔离用户数据目录（`docs/dev/testing.md` 隔离规则），种**两个**会话——会话 A（测量对象）：约 300 条顶层消息（owner/agent 交替 + 少量周期行）+ 1 条巨型终态消息（~2600 事件：580 组 tool_call_start/result + 500 thinking 游程 + text/segment_boundary/todo/final；超 2000 事件 cap，走压缩快照路径，与真实案例同路径）；会话 B（普通小会话）：供「会话切换 → 切回」路径往返。种子脚本直接写隔离 DB（复用 electron 侧 storage 模块），不经 UI。
- **前置态（附录 A · A2 修订，量法正确性命门）**：测量前必须把会话 A 的**全量消息翻页进 store**——首拉只取最近 50 条（`INITIAL_MESSAGES_RECENT`）、`loadOlder` 每页 30、且只在滚到顶触发；不翻页到 `hasMore=false`，store 里只有 50 条，O(N²) 派生与几百个 text 段都量不出来，基线复现不了 1-3s。翻页驱动方式（CDP 滚动 or `Runtime.evaluate` 直调 store）由实施计划定；这是用户真实 store 态（写标书期间实时累积出全量）的复刻，不是可选项。
- **构建形态（附录 A · A1 修订）**：测量一律跑**生产构建**（`pnpm build` 后隔离实例直启内置渲染层）——`renderer/src/main.tsx` 以 `React.StrictMode` 挂载，dev 构建下整棵子树双挂载，本设计量的恰恰是挂载成本，dev 数字被工具链放大数倍、对用户无效；生产构建里 StrictMode 是 no-op。不沿用 momo-acceptance 既有 `VITE_DEV_SERVER_URL` 直启形态（那是功能验收口径）。
- **测量驱动面**：`renderer/src/main.tsx` 挂一个 `window.__momoPerf`（ui / session / stream 三个 store 引用；与既有 `__momoDebug` 同款 window 注册先例，惰性无渲染成本）——CDP `Runtime.evaluate` 经它驱动视图切换、会话切换与翻页前置，不靠坐标点击。
- **量法**：momo-acceptance 流程（隔离实例 + CDP 接管）。两个动作各测：视图切走→切回、会话切换（A↔B）→切回。Performance trace 取 renderer 主线程**最长单任务时长**与动作后时间线首帧呈现时长。
- **机器与门禁（附录 A · A4，已确认）**：开发机为 Apple Silicon mac，与症状机（Windows 12 代 i5）不同——本地 mac 只承担**基线构成分析与逐刀相对复测**，门禁按相对口径：mac 夹具口径下**最长主线程任务较基线改善 ≥ 3 倍**（绝对值 ≤ 500ms / 首帧 ≤ 1s 作参考值，不判生死）。**Windows 真机终验由负责人执行**（悬置项，先例：windows-process-ownership / agent-wake-reliability 的「待负责人执行」条目）——体感无冻结即过，trace 可选。报告落 `.omo/qa-reports/2026-12-12-session-render-perf/`（gitignored）。
- 基线报告同时回答「三刀各命中多少」，指导 A3 条件项与阈值调参。

## 4. 非目标

- **列表虚拟化（方向 C）与渐进渲染（方向 B）**——本设计不覆盖「几百条消息每条都要挂载」的总量问题；A 修完实测仍不达标再单独立项。
- **首次进入会话的成本**（场景 3：切工作空间清缓存重走 IPC + `hydrateFromEvents` + 聚合）——主进程侧已裁剪，本次不动。
- **流式期间性能**（`blankKey` 等选择器）——现状已有 key 门控，不属本症状。
- 数据库 / IPC / 聚合器任何改动。

## 5. 反目标

- 折叠改变聚合语义、吞内容、或把折叠状态写进库 / 磁盘
- 给 Markdown 渲染加磁盘缓存或引入新依赖（react-window / virtua / 缓存库）
- 把派生改成顶层 context 大改组件树——保持函数式引用缓存，消费点最小改线
- 「到点超时杀进程」式的任何语义偷换（本设计不碰 bash/进程域，仅防误伤说明）

## 6. 已知限制

1. **展开单向**：展开后无「再折叠」；重启回到折叠态。
2. **纯文本降级的瞬时视觉差**：A3 懒渲染的代价，滚入视口自愈。
3. **总量未根治**：几百条消息会话的挂载成本只是被三刀摊薄，不是虚拟化的 O(视口)；超大任意会话仍可能有可感延迟。
4. **阈值经验值**：150/100 按夹具与手感定，量级差异大的会话（如 5000+ 段）折叠条展开仍是一次性大挂载（用户主动触发，可接受）。
5. `buildDispatchSegmentByTaskId` 缓存键若漏带 streams 引用会拿陈旧派发段——已在 3.1 列为必守细节，实现与回归锁双保险。

## 7. 验收

1. **性能门禁**（§3.4：mac 相对口径 ≥ 3 倍改善 + Windows 真机终验〔待负责人执行〕；夹具全量翻页前置态；生产构建）
2. **预览门禁**（折叠条三态静态预览确认后实现）
3. **回归锁**（jsdom 逻辑层；布局不可量，靠预览与真机）：
   - 派生缓存等价锁：缓存命中与直算深度相等；messages 引用更换即失效；dispatch 段缓存对 streams 引用更换失效
   - 折叠锁：阈值触发 / streaming 不折叠 / 展开跨重挂持久 / 折叠不触碰 store 与聚合结果
   - 懒 Markdown 锁：初始纯文本 → 命中视口升级且不再降级；「已见」跨重挂保持
   - 既有套件全绿（`MessageList.autoscroll` / `AgentReplyGroup` / `AgentStreamBubble` / `CycleScenario` 等——贴源 colocated 位置不变）
4. 全量门禁：`npx pnpm@9.0.0 typecheck && lint && test`（两 workspace）

## 8. 任务拆分概览（细化由实施计划承接）

1. 测量夹具（双会话 + 全量翻页前置态 + 生产构建直启）+ 基线报告（含成本构成）
2. A1 共享派生（五函数 + 族索引）+ 短路 + 等价回归锁 → 复测
3. A2 折叠条三态预览 → 确认 → 实现 + 回归锁 → 复测
4. A3 Markdown 减负（memo + 懒渲染）+ 回归锁 → 复测（含 shiki 条件项判定）
5. 终测报告 + 文档收尾（消费面矩阵 `.omo/feature-matrices/`）；Windows 真机终验单列为悬置项

---

## 附录 A：独立评审后裁定（builder check，2026-12-12）

评审子代理逐条对码核实诊断全部成立（切回不重拉、视图切换整面板卸载、派生散点与 `?? []` 击穿点、`buildDispatchSegmentByTaskId` 非纯、renderer 无虚拟化、`MarkdownBody` 无 memo、折叠双路径、`AgentStreamSegments` 派生仅 DispatchSegment 消费），并提出四个实施前裁定项，处置如下：

- **A1（已裁定）测量跑生产构建**：StrictMode 在 dev 双挂载全子树，量挂载成本被放大数倍、对用户无效；生产构建 no-op。已并入 §3.4。
- **A2（已裁定）夹具全量翻页前置态 + 双会话**：不翻页到 `hasMore=false` 则 store 只有 50 条、基线复现不了症状；会话切换路径需要第二个会话。已并入 §3.4。
- **A3（已裁定）A1 边界扩到时间线主路径全部同模式扫描**：`familyRowIds` / `countFamilyToolCalls` 并入（族索引共享），`StreamStatusRow` / `familyMessageIds` 顺手改线不进门禁；预写分流裁决规则。已并入 §3.1。
- **A4（已确认，2026-12-12）测量机器与门禁归属**：负责人裁定走「mac 本地构成分析 + 相对门禁（≥ 3 倍改善），Windows 真机终验由负责人执行（悬置项）」。已按该口径落定 §3.4。

---

## 附录 B：实施期修订与 P1 收口（2026-12-13）

- **B1 门禁口径改锚（实施期裁定）**：longest-task 在 React 18 并发渲染下结构性为 0（mac 夹具 6 遍零 longtask——挂载成本被切成 <50ms 片）；门禁改「**主线程繁忙时长（busyMs）中位数较基线改善 ≥ 3 倍**」，首帧作辅助参考。基线（mac arm64，生产构建）：视图切换 busy 262ms / 首帧 140ms；会话切换 184ms / 137ms。
- **B2 已交付（Task 1-2，分支 `fix/session-render-perf`）**：测量尺子（`electron/scripts/perf-seed.mjs` / `perf-measure.mjs`——隔离夹具 300 行 + 巨型 2936 事件、CDP longtask + Profiler 构成分析、生产构建直启、`window.__momoPerf` 驱动钩、隔离守卫 stat 身份 + realpath 双层防误删真实库）与 A1 派生共享缓存（`renderer/src/lib/session-derivations.ts`：五函数 + 族索引，messages/streams 双层 WeakMap 引用键 + `?? []` 击穿防护；AgentStreamSegments 无派发段短路；等价锁 + 空族兜底）。A1 复测：busyMs 视图切换 −24%、会话切换 −21%。
- **B3 意外发现（P1 生产缺陷，并入虚拟化专项修复）**：`listOlderMessages` 的 SQL `WHERE created_at < beforeTs ORDER BY created_at ASC LIMIT 30` 每批取**全局最旧 30 条**而非窗口上方紧邻 30 条——上滑翻页两批即断流（夹具 300 行止步 80 行）；`locate-message.ts` 的 `paginateUntilFound` 定位旧消息随之降级「加载失败」。真实用户全量 store 来自实时累积、不受影响。
- **B4 负责人裁定转专项（2026-12-13）**：客户群体（大型 app 研发 / 标书重度会话）单会话**几千条顶层消息是常态**——A+B 的「常数 × 行数」挂载成本在该量级仍不够，只有消息级虚拟化（O(视口)）到终点。A2 折叠（三态预览已过门禁、定值按推荐确认：ChevronsDown 右置 / 无千分位 / 12px / bg-surface-2 / py-1.5，定值表 `.superpowers/sdd/2026-12-12-session-render-perf/preview/segment-fold-values.md`）、B 段级懒水合与 A3 一并并入**时间线虚拟化专项**（`docs/specs/2026-12-13-timeline-virtualization-design.md`）；本设计的 §3.2/§3.3 由该专项承接，原计划任务 3-5 不再在本计划执行。
