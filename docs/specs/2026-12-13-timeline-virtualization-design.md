# 时间线虚拟化（方向 C）设计

- 日期：2026-12-13
- 状态：待独立评审后终审
- 上游：`docs/specs/2026-12-12-session-render-perf-design.md`（会话渲染性能 P1；其附录 B4 裁定本专项立项，A2/A3/B 并入本文）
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

### 2.3 翻页数据侧（含 P1 缺陷修复）

- `listOlderMessages` SQL 改 `ORDER BY created_at DESC, rowid DESC LIMIT ?` 取**窗口上方紧邻 N 条**再反转（与 `listRecentMessagesBySession` 同款语义）——修「取全局最旧」断流缺陷；`hasMore` 口径不变（本批填满 count）。
- 页大小 30 → **50**（与首拉 `INITIAL_MESSAGES_RECENT` 一致；虚拟化下翻页由 `startReached` 自动驱动，页大减少 IPC 往返）。
- 翻页回归锁：夹具 300 行按 50/页翻到 `hasMore=false` 全量进 store（断旧行为的死亡测试反过来锁新行为）。

### 2.4 单条消息内部策略（并入自 P1 设计 §3.2/§3.3，语义不变）

- **A2 折叠**：`FOLD_THRESHOLD=150` / `FOLD_TAIL=100`；`AgentStreamSegments` 渲染尾部 100 段 + 折叠条「已折叠更早 N 段 · 点击展开」；流中永不折叠；展开单向、模块级 Set 跨重挂保持。**视觉定值已过预览门禁（负责人按推荐确认）**：ChevronsDown 16/1.75 右置 / 无千分位 / 12px / `bg-surface-2` / py-1.5——定值表 `.superpowers/sdd/2026-12-12-session-render-perf/preview/segment-fold-values.md`。
- **B 段级懒水合**：展开后全部段落先挂**轻量占位行**（约 30px，折叠段行高近均匀——跳动风险低），单个共享 `IntersectionObserver` 命中视口才水合成真组件；「已见」键（messageId+段序）模块级 Set 跨重挂不降级。**解决两个卡点**：展开那一下（挂 1100 个占位 div ≈ 几十 ms）与展开后切回重挂（同量级）。
- **A3**：`MarkdownBody` 包 `React.memo` + `LazyMarkdownBody` 视口懒渲染（纯文本降级 → 命中视口升级且不降级）——原 P1 设计 §3.3 逐字沿用。

### 2.5 测量与门禁（复用 P1 尺子）

- 夹具**加量至 2500 顶层行**（巨型消息与双会话不变）——按负责人客户群体校准；种子脚本行数参数化（`--rows`）。
- 复测序列沿用：`npx pnpm@9.0.0 build` → `node scripts/perf-measure.mjs --label <c|post-c>`；**C 基线（label `pre-c`）须在加量夹具上重跑**（A1 已合入、未虚拟化）。
- **门禁**：2500 行夹具下，视图/会话切换 busyMs 较 `pre-c` 基线改善 ≥ 3 倍；且与 300 行量级同级（O(视口) 的直接证明——行数 8 倍、成本不涨）。DOM 锁：滚动停稳后，时间线挂载行数 ≤ 视口行数 × 3。Windows 真机终验仍为负责人悬置项。

## 3. 非目标

- **store 内存窗口化**（滚过的页回收 / 降级 events）——v2 立项；v1 events 仍常驻内存（GC 压力记入已知限制）
- 主进程 / IPC 契约改动（除 §2.3 的翻页 SQL 与页大小）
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

1. **性能门禁**（§2.5：≥ 3 倍 + 量级无关性 + DOM 行数锁；报告落 `.omo/qa-reports/2026-12-13-timeline-virtualization/`）
2. **滚动语义回归锁**（§2.2 表逐行对应测试：贴底三条件 / 流式跟随不打断浏览 / startReached 翻页 / prepend 锚定 / scrollToIndex 定位）
3. **翻页修复锁**（50/页全量翻到 hasMore=false；locate-message 定位旧消息不再降级）
4. **A2/B/A3 回归锁**（P1 计划任务 3/4 的测试设计原样沿用：折叠阈值 / 流中不折 / 跨重挂 / 占位水合不降级）
5. 全量门禁两 workspace（typecheck / lint / test，两遍各跑）
6. Windows 真机终验（负责人悬置项）

## 7. 任务拆分概览（细化由实施计划承接）

1. virtuoso spike：依赖引入 + 升序 data + firstItemIndex prepend + 内容增长贴底三个最小验证
2. 数据模型：flat items + 组区间派生（复用 groupTimelineRows）+ 组框行级装饰重组 AgentReplyGroup
3. MessageList 重写（滚动行为 §2.2 全重接）
4. locate-message 重接（scrollToIndex + 查表）
5. A2 折叠 + SegmentFoldBar（预览定值落码）
6. B 段级懒水合 + A3 Markdown
7. 翻页数据侧（SQL 修复 + 页大小 50 + 回归锁）
8. 夹具加量 + `pre-c` 基线
9. 测试迁移（凡断言「消息都在 DOM」的用例改数据层 / 驱动滚动）
10. 终测 + 消费面矩阵 + 文档收尾
