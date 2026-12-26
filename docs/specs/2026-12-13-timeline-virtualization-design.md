# 时间线虚拟化（方向 C）设计

- 日期：2026-12-13
- 状态：已实施（10 任务全落地，2026-12-13，分支 `feat/timeline-virtualization`；终测门禁三件套全过见附录 B；Windows 真机终验与真机核验清单仍为负责人悬置项）
- 上游：`docs/specs/2026-12-12-session-render-perf-design.md`（会话渲染性能 P1；其附录 B4 裁定本专项立项，A2/A3/B 并入本文）
> **2026-12-25 后续修订——滚动「底部弹跳 / 果冻」修复**：向上滚动时未测行估算偏低引发的向上补偿回拉、loadOlder 前置页按旧首行单高估算、LazyMarkdownBody 水合行高跳变三处修复（`heightEstimates` 逐行估算 / 前置拼接重挂 + 锚点 + 旧画面快照 / 占位按同一估算器预留高度）。设计见 `docs/specs/2026-12-25-timeline-scroll-jelly-design.md`。

- 触发事实（负责人 2026-12-13）：客户群体（大型 app 研发 / 标书重度会话）单会话**几千条顶层消息是常态**——P1 的 A+B 路线把挂载成本钉成「常数 × 行数」，该量级下仍不够；只有 O(视口) 是终点。

## 一句话取舍

**DOM 里只有视口附近的行——用 react-virtuoso 重写时间线滚动模型换 O(视口) 挂载；单条巨型消息内部靠 A2 折叠 + B 段级懒水合（并入自 P1 设计）；翻页断流的 P1 缺陷一并修。**

## 1. 背景与现状

- P1 诊断（已实证）：切回已访问会话不重拉数据，卡在渲染层**全量重挂**；`MessageList` 平铺渲染全部顶层行，无任何虚拟化（renderer 现零列表虚拟化依赖）。
- P1 已交付（`main`）：测量尺子（隔离夹具 + CDP busyMs/Profiler，`electron/scripts/perf-seed.mjs` / `perf-measure.mjs`、`window.__momoPerf` 驱动钩）与 A1 派生共享缓存（`renderer/src/lib/session-derivations.ts`，A1 实测 busyMs −24%/−21%）。
- P1 遗留的已知缺陷：`listOlderMessages` ASC+LIMIT 每批取**全局最旧 30 条**（翻页两批断流；`locate-message` 的 `paginateUntilFound` 跟着降级）。
- 交互面存量（虚拟化必须逐条保住的语义，全部在 `MessageList.tsx` / `session.store.ts` / `locate-message.ts`）：
  - 贴底：首渲染 / 会话切换 / 自己发消息**无条件**贴底；agent 追加只在「本就在底部」时跟随（不打断浏览历史）
  - 流式：内容增长发生在 `stream.store`（`AgentStreamBubble` 内部高度增长，非新增行）——经 `useStreamStore.subscribe` + rAF 贴底
  - 上滑：`scrollTop === 0` 触发 `loadOlder`（每页 30）+ 前置拼接滚动锚定（`pendingScrollRestore`）
  - 定位：`locate-message` = 分页直到消息进 store → `getElementById('msg-<id>')` → `scrollIntoView` + 闪烁

## 2. 方案

### 2.1 依赖与数据模型

- **引入 `react-virtuoso`（本设计唯一新依赖，负责人已拍板）**：变高 item + ResizeObserver 自动测量、`followOutput` 贴底、`startReached` 反向无限加载、`scrollToIndex` 定位全内置——选它正是为了把本仓历史上事故密度最高的那类滚动 bug 交给成熟实现。
- **行级展平虚拟化（关键决策）**：虚拟化粒度 = **单条消息行**。`groupTimelineRows` 的分组结果展平成 flat items（`Array<{ message, group: { first, last, sender, senderName } }>`），组的外框视觉改为**行级装饰**——首行带框顶、中间行左右框、末行带框底 + 组级状态行（§7.4 的等待/已结束行随末行渲染）。
  - **否决组级整块 item**：几百行的连续回复组会成为单个数万 px 的 item，部分可见即整组挂载——虚拟化对用户主诉案例（连续回复几百条）失效。
  - 组级聚合（组态判定、计数、组正文复制、continuedBelow）继续按 `messages` 数组计算（P1 的 `session-derivations` 缓存照用），**不依赖 DOM 嵌套**。
- **prepend 用 virtuoso 的 `firstItemIndex` 机制**：`loadOlder` 前置拼接时 `firstItemIndex -= 新增行数`（升序 data + 递减基准索引），滚动锚定由 virtuoso 内建。

### 2.2 滚动行为重接（语义逐条映射）

| 既有语义 | 虚拟化后 |
|---|---|
| 首渲染 / 会话切换 / 自己发消息无条件贴底 | `followOutput` 强制 `scrollToBottom`（`itemsRendered` 后） |
| agent 追加只在底部时跟随 | `atBottomStateChange` 维护「在底部」判定 + followOutput 的 auto 模式 |
| 流式内容增长贴底 | item 高度变化经 virtuoso 重测；`atBottom` 为真时保持贴底（spike 首项验证点） |
| `scrollTop === 0` 触发翻页 | `startReached`（含 overscan 提前量） |
| 翻页前置拼接锚定 | `firstItemIndex` 递减（virtuoso 内建锚定） |
| `getElementById` + `scrollIntoView` 定位 | 数据窗口分页（`paginateUntilFound` 不变）→ message id → flat index 查表 → `scrollToIndex({ align: 'center' })` + 闪烁 |

**定位链路的消费面全枚举（附录 A · C2）**：`msg-<id>` 锚点有**两个**消费方——`locate-message.ts` 的 `revealMessage` 与 `TaskProgressButton.tsx:101-107`（会话头部任务按钮的「定位到消息」，`getElementById` + `scrollIntoView` + 闪烁；全量挂载下恒可用，虚拟化后视口外行不挂载会**静默无效**）。两处一并改接到虚拟化定位流（flat index 查表 + scrollToIndex），消费面矩阵各占一条；不采用「静默降级记已知限制」——本仓红线（生效性 ≠ 可见性、消费面全枚举）不接受已知会坏的用户路径。

### 2.3 翻页数据侧（含 P1 缺陷修复 + 复合游标，附录 A · C1）

- **复合游标修法（取代「一行 SQL」）**：P1 缺陷的正确修复需要 `(createdAt, rowid)` 复合游标——`created_at < beforeTs` 的严格小于会**静默漏掉与边界行同毫秒、rowid 更小的行**（生产 `insertMessage` 用 `Date.now()` 落盘，同毫秒成对行是常态；夹具逐行 +1ms 摊开时间戳正是为绕开它——意味着旧量法永远测不到这个洞）。修法：
  1. `ImMessage` 增 `rowId: number`（SQLite rowid，主进程 `listRecentMessagesBySession` 早已把它当同毫秒并列行的稳定序键）
  2. `session:loadOlder` 契约扩为 `(sessionId, before: { createdAt, rowId }, count)`（preload / handlers / types.d.ts 两 workspace 同步）
  3. `listOlderMessages` 改 `WHERE (created_at < ?) OR (created_at = ? AND rowid < ?) ORDER BY created_at DESC, rowid DESC LIMIT ?` 取**窗口上方紧邻 N 条**再反转；renderer 侧游标 = 已载入行的最小 `(createdAt, rowId)`
  4. 翻页回归锁的夹具**故意造同毫秒边界行**（对齐段：同 ms 多行按 rowid 序翻页不断流、不漏行）
- 页大小 30 → **50**（与首拉 `INITIAL_MESSAGES_RECENT` 一致；虚拟化下翻页由 `startReached` 自动驱动，页大减少 IPC 往返）。
- `locate-message.ts` 的 `MAX_LOAD_OLDER_BATCHES` 由 50 批（页 50 时恰覆盖 2500 行——3500 行会话定位最旧消息会**假报「消息不存在」**，对目标用户群是假错误）抬至 **200 批**（覆盖 1 万行，防御上限语义不变；附录 A · C3）。

### 2.4 单条消息内部策略（并入自 P1 设计 §3.2/§3.3，语义不变）

- **A2 折叠**：`FOLD_THRESHOLD=150` / `FOLD_TAIL=100`；`AgentStreamSegments` 渲染尾部 100 段 + 折叠条「已折叠更早 N 段 · 点击展开」；流中永不折叠；展开单向、模块级 Set 跨重挂保持。**视觉定值已过预览门禁（负责人按推荐确认）**；完整定值合同内联如下（预览定值表 `.superpowers/sdd/2026-12-12-session-render-perf/preview/segment-fold-values.md` 为源记录，gitignored——C 在 worktree 执行时以内联为准，附录 A · C5）：
  - 根元素：`<div className="mb-2"><button type="button"/></div>`（容器间距照抄 `ThinkingSection`）
  - 按钮类名全文：`flex w-full items-center gap-1.5 rounded-md border border-subtle bg-surface-2 px-2 py-1.5 text-xs text-secondary cursor-pointer transition-colors hover:bg-surface-3 hover:text-primary`
  - 图标：lucide-react `ChevronsDown` `size={16}` `strokeWidth={1.75}` `aria-hidden`，尾随右端（外层 `ml-auto shrink-0`）
  - 文案：`已折叠更早 {N} 段 · 点击展开`（N 纯数字无千分位）；focus-visible 零样式吃全局焦点环；无 `aria-expanded`（展开单向，折条即消失）
- **B 段级懒水合**：展开后全部段落先挂**轻量占位行**（约 30px，折叠段行高近均匀——跳动风险低），单个共享 `IntersectionObserver` 命中视口才水合成真组件；「已见」键（messageId+段序）模块级 Set 跨重挂不降级。**解决两个卡点**：展开那一下（挂 1100 个占位 div ≈ 几十 ms）与展开后切回重挂（同量级）。
- **A3**：`MarkdownBody` 包 `React.memo` + `LazyMarkdownBody` 视口懒渲染（纯文本降级 → 命中视口升级且不降级）——原 P1 设计 §3.3 逐字沿用。

### 2.5 测量与门禁（复用 P1 尺子）

- 夹具**加量至 2500 顶层行**——按负责人客户群体校准；种子脚本行数参数化（`--rows`），巨型消息位置随行数缩放（`GIANT_IDX = rows − 2`，其后仍留 1-2 行——保住「切回贴底时巨幅内容在视野内」的测量场景，行数 8 倍而场景不变；附录 A · C4b）。
- 复测序列沿用：`npx pnpm@9.0.0 build` → `node scripts/perf-measure.mjs --label <pre-c|post-c>`（脚本 `LABELS` 增两值；附录 A · C4a）；**C 基线（label `pre-c`）须在加量夹具上重跑**（A1 已合入、未虚拟化）。
- **门禁**：2500 行夹具下，视图/会话切换 busyMs 较 `pre-c` 基线改善 ≥ 3 倍；且与 300 行量级同级（O(视口) 的直接证明——行数 8 倍、成本不涨）。
- **DOM 行数锁（操作定义，附录 A · C4a）**：切回动作落定（busyMs 读数的同一静置点）后，`document.querySelectorAll('[data-ml-row]').length ≤ 60`（虚拟化重写给每个顶层行容器加 `data-ml-row` 锚；60 = 视口 ~20 行 × 3 的整常数；组级状态行不单独计数——它随行渲染）。由测量脚本在报告里输出该计数。
- Windows 真机终验仍为负责人悬置项。

## 3. 非目标

- **store 内存窗口化**（滚过的页回收 / 降级 events）——v2 立项；v1 events 仍常驻内存（GC 压力记入已知限制）
- 主进程 / IPC 契约改动（**除 §2.3 的翻页复合游标契约扩展**——附录 A · C1 裁定：正确性必需，唯一允许的契约面）
- `AgentStreamBubble` 内部组件结构（除 A2/B/A3 接线）
- RunPanel / 运行面板（不在时间线路径上）

## 4. 反目标

- **丢失既有滚动语义**（贴底不打断浏览、前置拼接锚定、定位闪烁）——重接后逐条有回归锁
- 为虚拟化改变消息/事件数据模型（store 结构零改动）
- 引入 react-virtuoso 之外的第二个新依赖
- 回到「组级整块 item」的粗粒度方案（对连续回复几百条的组失效）

## 5. 已知限制

1. **内存未根治（v2）**：几千行 + 各自 events 常驻 renderer 内存；GC 在 Profiler top 里——v2 做 store 窗口化。
2. **快速拖动滚动条**：占位行 / 卸载的行短暂可见（灰底占位）——B 的已知视觉代价，松手自愈。
3. **流式内容增长的贴底**依赖 virtuoso 重测行为——spike 未过则退「内容增长时手动 `scrollToBottom`」兜底，语义不变。
4. jsdom 量不了布局：滚动语义的回归锁以数据层断言（atBottom 状态、firstItemIndex、行数上限）为主，视觉与手感走真机。
5. A2 展开单向、重启回折叠（P1 设计 §6.1 原文沿用）。

## 6. 验收

1. **性能门禁**（§2.5：≥ 3 倍 + 量级无关性 + DOM 行数锁 ≤ 60；报告落 `.omo/qa-reports/2026-12-13-timeline-virtualization/`）
2. **滚动语义回归锁**（§2.2 表逐行对应测试：贴底三条件 / 流式跟随不打断浏览 / startReached 翻页 / prepend 锚定 / scrollToIndex 定位〔含 TaskProgressButton 改接点〕）
3. **翻页修复锁**（50/页全量翻到 hasMore=false；**同毫秒边界行不断流不漏行**〔复合游标〕；locate-message 定位旧消息不再降级）
4. **A2/B/A3 回归锁**（P1 计划任务 3/4 的测试设计原样沿用：折叠阈值 / 流中不折 / 跨重挂 / 占位水合不降级）
5. 全量门禁两 workspace（typecheck / lint / test，两遍各跑）
6. Windows 真机终验（负责人悬置项）

## 7. 任务拆分概览（细化由实施计划承接）

1. virtuoso spike：依赖引入 + 升序 data + firstItemIndex prepend + 内容增长贴底三个最小验证
2. 翻页复合游标（ImMessage.rowId + loadOlder 契约扩展 + listOlderMessages SQL + 同毫秒边界回归锁 + MAX_BATCHES 抬至 200）
3. 数据模型：flat items + 组区间派生（复用 groupTimelineRows）+ 组框行级装饰重组 AgentReplyGroup
4. MessageList 重写（滚动行为 §2.2 全重接）
5. locate-message 重接（scrollToIndex + 查表；**含 TaskProgressButton 改接**）
6. A2 折叠 + SegmentFoldBar（内联定值合同落码）
7. B 段级懒水合 + A3 Markdown
8. 夹具加量（--rows 2500 + 巨型位缩放）+ `pre-c` 基线 + 测量脚本增 pre-c/post-c 与 DOM 行数计数
9. 测试迁移（凡断言「消息都在 DOM」的用例改数据层 / 驱动滚动）
10. 终测 + 消费面矩阵 + 文档收尾

---

## 附录 A：独立评审后裁定（builder check，2026-12-13）

评审核实设计引用的全部代码事实成立（P1 缺陷、`INITIAL_MESSAGES_RECENT=50`、hasMore 口径、派生缓存纯数据、renderer 零虚拟化依赖、A2 单点覆盖两路、e2e 无时间线依赖），提出五项实施前裁定，处置如下：

- **C1（已裁定）翻页游标改复合键**：`created_at < beforeTs` 严格小于会静默漏掉与边界行同毫秒、rowid 更小的行（生产同毫秒成对行常态；夹具 +1ms 摊开恰好测不到）——「一行 SQL」修法不完整。裁定取复合游标（`ImMessage.rowId` + `loadOlder` 契约扩展 + 复合 WHERE），§3 非目标同步放行这一处契约面。代价：多一个任务、动两 workspace 类型。
- **C2（已裁定）定位链路消费面补全**：`msg-<id>` 锚点实为两个消费方（`locate-message.revealMessage` + `TaskProgressButton.tsx:101-107`）——设计 §1 原文「全部在三文件」不实。裁定两处一并改接虚拟化定位流，不留静默降级（红线：生效性 ≠ 可见性）。
- **C3（已裁定）翻页防御上限抬至 200 批**：页 50 × 50 批恰 2500 行——3500 行会话定位最旧消息假报「不存在」，对「几千条常态」用户是假错误。200 批覆盖 1 万行，防御语义不变。
- **C4a（已裁定）DOM 行数锁与测量脚本操作化**：锁 = 切回落定点 `document.querySelectorAll('[data-ml-row]').length ≤ 60`；测量脚本 `LABELS` 增 `pre-c`/`post-c` 并输出该计数。
- **C4b（已裁定）巨型消息位置随夹具行数缩放**：`GIANT_IDX = rows − 2`，保住「贴底时巨幅在视野内」的测量场景（否则 busyMs 改善部分来自巨型行不在视口，pre-c/post-c 对比失真）。
- **C5（已裁定）A2 定值合同内联进设计**：预览定值表在 gitignored 目录（主检出在、worktree 执行时读不到）——完整类名/图标/文案合同内联 §2.4，设计自包含。

---

## 附录 B：实施期修订与终测收口（2026-12-13）

- **B6 流式贴底兜底回接（2026-12-13 真机反馈修复）**：负责人真机实测发现「运行过程底部自动滚动没有了」。根因（真机探针 + dist 源码实证）：Task 1 判定②「内容增长贴底成立、不需要兜底」的**验证形态有缺口**——spike 测的是数据装载后 ~100ms 武装窗内的单次增长（恰好落在 Virtuoso realign 的武装窗内）；**持续流式期间**（行集不变、无 prop 变化）武装事件从不发生，`SIZE_INCREASED` realign 永不触发（探针：15 批 text_delta 增长，漂移 21→481px 无一次回贴）。B2③ 的「rAF 手动贴底退役」据此推翻。**修法 = 已知限制 3 的兜底锚点接回**：`useStreamStore.subscribe`（组件不为此重渲染）→ rAF 等 React 提交 → `atBottom`（120px 窗 = 旧 isNearBottomRef 语义，经 `atBottomStateChange` 维护）为真才 `scrollToIndex({index:'LAST', align:'end'})`；rAF 内二次门控（帧间上滑不滚）；上滑 >120px 即停（不打断浏览历史——旧语义逐字保真）。合同锁 4 条（atBottom 跟随 / 非底部不跟 / 帧间翻假不滚 / 卸载退订）；修后探针漂移恒 1px。

- **B1 复合游标落地（Task 3）**：`listOlderMessages` 改 `WHERE (created_at < ?) OR (created_at = ? AND rowid < ?) ORDER BY created_at DESC, rowid DESC LIMIT ?` 取**窗口上方紧邻 N 条**再反转（旧 ASC+LIMIT 每批取全局最旧的断流缺陷一并消除）；`SELECT *, rowid` 全覆盖 + `SqlRow.rowid` 必填类型防线（漏列变编译错）；页 50、`locate-message` 批次上限 200。**R-T3-1（保留）**：定位空批不再误报「加载失败」，让位 `hasMore` 权威到底——`hasMore=false` 只能来自成功往返，不遮蔽真失败；2500 行 = 50×50 的末批空批是合法终态。测量 prep 的「一次取全量」由顶层哨兵复合游标（created_at 未来值 + rowid 顶值）合法成立。
- **B2 三处语义等价出入（Task 6，评审裁决均语义等价成立）**：实现与任务书字面机制的三处出入——①会话切换贴底走 `key` 重挂 + `initialTopMostItemIndex` 而非 followOutput 挂载期强制（后者挂载期不触发，且字面机制会留残留位把上滑浏览的用户拽回底部——恰违反「不打断浏览」行）；②切换重置基准为 `INITIAL_FIRST_ITEM_INDEX` 而非 0（0 会让 prepend 越负索引）；③`useStreamStore.subscribe` + rAF 手动贴底退役（Virtuoso SIZE_INCREASED 内建路径，Task 1 判定②真机实证成立；spec §5 已知限制 3 的兜底未启用）。
- **B3 分层取舍（Task 9，评审裁决为唯一自洽读法）**：§2.4「展开后全部段落先挂轻量占位」按**分层**落地——尾部 FOLD_TAIL 段折叠/展开两态都直渲（baseIndex 稳定 key 保折→展 DOM 身份，Task 8 设计意图）、展开揭出的**头部**段落经 LazySegment 占位水合、全部 text 段 LazyMarkdownBody（两态同类型同 key）。「全包」与 DOM 身份锁互斥（类型变更必卸载旧节点），经变异实证；尾部换占位且无性能收益。已知行为面补记：同一 messageId 双挂载（时间线 + 运行面板同屏）时一处展开不驱动另一处（模块 Set 非响应式；运行面板在途链恒流式不折，罕见）；展开态续跑流的新段先经占位（lazyWrap 不判 isStreaming——判了会在流结束边沿把已挂段闪成占位）。
- **B4 门禁三件套终测（Task 10，收尾提交 `aadc76dc`，报告 `.omo/qa-reports/2026-12-13-timeline-virtualization/post-c-final.*` 与 `post-c-300.*`）**：①busyMs 较 pre-c ≥ 3×——实测视图切换 1263.5→**27ms（~47×）**、会话切换 927→**22ms（~42×）**（pre-c 基线取 Task 2 报告值；盘上 `pre-c.json` 为 Task 3 复核 rerun 的 1289.5/941，对比性门禁同量级）；②300 行对照 28/21ms 与 2500 行 27/22ms 同级（行数 8 倍成本不涨，O(视口) 直接证明；P1 300 行 a1 基线 209/149ms）；③DOM 锁 `[data-ml-row]` 中位 2 ≤ 60 ✓（夹具 2500 行）。隔离核对（真实库 WAL）前后未变；CDP 语义佐证 3/3（切回落定距底 0.5px / 行集有界 / 末行锚点在视口内）。真机核验清单（§2.2 五行手感 + 折叠/展开/占位视觉可接受性 + 定位手感，Windows 真机与本机 dev 各一遍）交负责人执行。
- **B5 收尾传导项处置（Task 10）**：**做**——`foldTailFrom` 纯函数单源化（折叠 renderFrom 与懒水合 lazyBoundary 同不变量两份计算合一，`segment-fold.ts` 单源）；`atBottomRef` 死代码删（全仓零读者，`atBottomStateChange` 回调随之退役——在底部判定由 Virtuoso 内部维护，followOutput 的 isAtBottom 参数即其输出；`atBottomThreshold=120` 判定带不变）；滚动容器补 `overflow-x-hidden`（Virtuoso className 落在 scroller 上——旧容器的 `py-4` Task 6 已由头脚 Spacer 等价迁移，横向裁剪是漏掉的最后一项）；纯文本降级补 `overflow-hidden min-w-0`（对齐 md-body，消升级帧宽度差）；contract 测试重复注释块去重。**注释不改行为**——forceSticky 过滤行残留边角（被过滤的末行不触发 followOutput → 置位残留由下一次可见追加消费；语义与旧行为同向、触发面极窄）。**记录不做（最终评审 triage）**——revealMessage 双 rAF 的有界轮询（桥侧已有 ≤10 帧重试）、「注册桥 + 被过滤行」等价锁。
