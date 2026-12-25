# 时间线滚动「底部弹跳 / 果冻」修复设计

- 日期：2026-12-25
- 状态：已实施（renderer 单侧；无 IPC / 主进程 / 数据库改动）
- 触发事实（负责人 2026-12-25 反馈）：会话在底部（特别是大型会话、几万个事件流）往上滚动 / 拖滚动条时，出现**很多次底部弹跳的果冻效果**。
- 上游：`docs/specs/2026-12-13-timeline-virtualization-design.md`（react-virtuoso 行级虚拟化；本次是它的滚动模型后续修订，不改数据模型 / IPC / A2 折叠语义务）

## 一句话取舍

**给 Virtuoso 逐行喂初始高度估算（`heightEstimates`），翻页前置时以全量估算重挂并用旧画面快照盖住过渡，再让 Markdown 懒渲染的纯文本占位按同一估算器预留高度——把「未测行高度与实际差 7 倍」引起的向上补偿回拉、翻页新行统估、水合高度跳变三个来源一起消掉。**

## 1. 复现与根因（隔离夹具 + CDP 实测）

夹具：`electron/scripts/perf-seed.mjs` 的 2500 行会话（owner 行 103px / 带思考+工具+正文的 agent 行 741px / 巨型折叠行 ~5685px；真实总高 1,058,041px）；另做内容多样的变体会话（402 行：短消息 / 多段 markdown / 代码块 / 多种流分段，真实总高 137,325px）。从底部往上滚动 / 拖滚动条，逐帧记录 `scrollTop`、`scrollHeight` 与 Virtuoso 对 `scrollBy` 的调用（精确复现脚本在 `.omo/tmp/jelly-repro/`，gitignored）。

### 1.1 根因一：未测行高度估算严重偏低 → 向上补偿把滚动位置拉回底部

- 修复前夹具 A：初始 `scrollHeight` **266,422**（底部只测到末行 ~106px，其余 2498 条未测行全按它估算），真实总高 1,058,041。
- 向上拖滚动条时每批新行被测量：`scrollHeight` 一路涨到 491,928+；每批测量触发 Virtuoso 的「Upward scrolling compensation」`scrollBy({ top: +1932 … +6524 })`——把 `scrollTop` 往底部方向拉回数千 px，与用户向上滚的动作对抗，表现为反复底部弹跳。
- 这是 react-virtuoso 变高列表的已知行为（上游 issue #273 / #449 等）；4.16.0 为此新增 `heightEstimates` 逐项初始高度。

### 1.2 根因二：`loadOlder` 翻页前置的新行没有逐行估算

- 会话首次打开只拉最近 50 条（`INITIAL_MESSAGES_RECENT`）。翻页前置 50 条时，`firstItemIndex` 机制只保锚定，新前置行的高度沿用旧的单一行高（实测 50 行全按 428px 估），行高方差大时每测到一行就触发补偿数百 px（实测换页后滚动出现 ±400–550px 的多次跳变）；`heightEstimates` 只在 Virtuoso 实例首次挂载生效，prop 后续变化被忽略。
- 变体会话进一步放大：一次载入 402 行（50→402 的批量前置）时，`scrollHeight` 从估算 23,962 一路修正为 137k，向上补偿抖动 ±900px。

### 1.3 根因三：`LazyMarkdownBody` 纯文本降级与 markdown 行高不一致

- A3 懒渲染的纯文本降级（`whitespace-pre-wrap`）与升级后的 markdown 行高可差 ~50px（实测 611px → 556px）；行滚入视口（IO 200px 预载带）触发水合时 Virtuoso 重测行高并按总高变化做向上补偿，即使初始高度估算准确（见 1.1 修复后）仍会出现 55–120px 的每帧微抖动；巨型折叠行内部多段文本滚入视口时反复水合，表现为连续小跳。
- 注：把共享 `IntersectionObserver` 的 `rootMargin` 调大不能预水合视口外的已挂载行——IO 命中按滚动容器的 overflow 裁剪计算（实测 `rootMargin` 200 → 10000 对抖动零改善）。

## 2. 方案

### 2.1 逐行初始高度估算 + `heightEstimates`（`lib/timeline-height-estimate.ts` 新）

- 纯函数层：按 `FlatRow` + stream 快照 + 宽度估算每行高度（与各组件 Tailwind 类 / globals.css 同源的垂直常量）：
  - `estimateMarkdownHeight`：`.md-body` 布局模型（段落 20px 行高 / 列表 24px 行高 + 4/8 外边距 + 20px 缩进 / 标题 / 引用 / 围栏代码块 `.md-codeblock` 标签行 29 + pre 22 + 20px/行 + my-2 / 表格粗估）。
  - `AgentStreamSegments`：复用 `groupToolSegments` + `foldPlan`（折叠只算尾部 `FOLD_TAIL` 段、展开态头部按 `LazySegment` 30px 占位）；thinking 24+8 / tool_call、context-group 24+4 / dispatch 24+8 / text = markdown 高度 + 8；todos 头 34。
  - 组行（`AgentReplyRow`）：单行组 / 首行 / 中间 / 末行的外框 padding / border / 头部 16 / 组级状态行 27+8 / 回执行 `mt-3 mb-2`；空行与整组空抑制按渲染口径归零。
  - 独立行（`MessageBubble` / system / 回执行 / 里程碑）：owner 气泡 70% 宽 / agent 气泡 90% 宽、py-2 16、时间戳 / 名字行、cycleDelivered 标记近似、上下文图片（96px 宽按 aspectRatio）/ chips 的 flex-wrap 行数、系统卡 30（实测行高）/ 回执行 24+8。
- 在 `MessageList` 把估算数组传给 `<Virtuoso heightEstimates={…}>`；估算按 `WeakMap<message|stream>` 缓存，行集变化（追加 / 翻页）时只重算变化行。
- **宽度测量**：`MessageList` 列表分支包一层 host div，`useLayoutEffect` 量 `clientWidth − 8`（全局 8px 滚动条槽）存 `listWidth`；首帧 `listWidth === null` 不挂 Virtuoso，同帧 layout effect 后重渲染补挂（绘制前完成、无可见空窗）；`ResizeObserver` 跟踪宽变。jsdom / 隐藏容器宽度为 0 时回退 800。
- 实测（夹具 A）：初始 `scrollHeight` 1,060,546（真实 1,058,041，误差 0.24%）；向上拖滚动条 90 帧 `scrollTop` 与目标最大偏差 **4px**（修复前 6,524px），`scrollBy` 只有 −2/−4px，全程 `scrollHeight` 只变 15px。
- 实测（变体会话 402 行）：估算总和 137,777 vs 实际 137,325（+0.33%），单行最大误差 29px（巨型行），其余 ≤8px。

### 2.2 前置拼接重挂 + 锚点定位 + 旧画面快照（`MessageList.tsx`）

- 检测到前置行（旧首行 id 在新 `flatRows` 的位次 `prepended > 0`）且旧滚动容器可见时：
  1. 渲染期读取旧视口顶部可见行作为锚点（消息 id + 相对滚动容器顶的偏移 px），并克隆旧滚动容器 DOM 作为静态快照（去掉 id / data-testid / data-virtuoso-scroller / data-ml-row，避免污染查询面；只铺底色、pointer-events none）。
  2. 渲染期 `setLayoutGeneration(g+1)`（React 同组件渲染期更新，丢弃本次输出、立即重跑）→ Virtuoso `key` 变化重挂，新实例拿到覆盖全量行（含新前置页）的 `heightEstimates`。
  3. 新实例 `initialTopMostItemIndex={0}`（走 Virtuoso `Ke` 短路：不进它的 4 帧初始落位等待 / 隐藏态）。
  4. `useLayoutEffect([layoutGeneration])` 挂上旧画面快照并启动 rAF 循环：等新实例内容渲染出来（有行、`scrollHeight > 0`）后按「header 高 + 锚点上方估算总高 − 锚点屏上偏移」直接写新滚动容器 `scrollTop`（不走 `scrollToIndex`——避开其 150ms 落点复算在测量刷新时把用户刚滚走的位移再拉回锚点）；等锚点行出现在 DOM 且偏移差 < 200px（或 800ms 超时）即移除快照并释放引用。
- StrictMode（dev）兼容：layout effect 重跑时先收掉上一轮遮罩 / rAF，快照节点保留在 ref 内复用；`useEffect([activeSessionId])` 清理遮罩与快照。
- 无可见锚点（如 jsdom）→ 保留原 `firstItemIndex` 前置语义不重挂（既有单测不变）。
- 实测（变体会话 402 行）：翻页前置后初始总高 137,370 vs 全量实测 137,374（4px 误差）；拖滚动条 90 帧最大偏差 7px（修复前 902px）。
- 实测（连续滚轮 60px/帧、跨越 50→100→150→200→250 四页共 1400 帧）：除 4 次换页过渡各 5 帧（约 80ms，快照遮罩下短暂停）外，其余 1380 帧可见内容位移恒为 +60px；修复前同类流程有 60+ 帧出现 ±55–550px 的回弹 / 抖动。

### 2.3 Markdown 懒渲染占位预留高度（`TimelineEstimateScope.tsx` 新 + `LazyMarkdownBody.tsx`)

- `MessageList` 用 `TimelineEstimateScope` 把 `listWidth` 经 React context 下发给时间线子树；`LazyMarkdownBody` 未水合时按同一个 `estimateMarkdownHeight(children, agent 内宽)` 给纯文本占位设 `style.height`（`overflow-hidden` 已有）——降级 → 水合的行高差从 ~50px 收到 ~1–8px，滚入视口的重测不再触发可见补偿抖动。
- 无 Scope（单测 / 非时间线调用）→ 不设高度，行为保持原样。

## 3. 改动文件

- 新：`renderer/src/lib/timeline-height-estimate.ts`（估算器 + 缓存）、`renderer/src/lib/timeline-height-estimate.test.ts`（15 条）、`renderer/src/components/im/TimelineEstimateScope.tsx`
- 改：`renderer/src/components/im/MessageList.tsx`（宽度测量 / heightEstimates / 前置重挂 + 锚点 + 快照遮罩 / Scope）、`renderer/src/components/im/LazyMarkdownBody.tsx`（占位预留高度）、`renderer/src/components/im/MessageList.scroll-contract.test.tsx`（+4 条：heightEstimates 合同、前置重挂、降级 fallback）、`renderer/src/components/im/LazyMarkdownBody.test.tsx`（+1 条：预留高度）
- 不改：主进程 / IPC / 数据库 / A2 折叠与 A3 懒渲染的语义 / `lazy-observe` 行为

## 4. 回归锁

- `timeline-height-estimate.test.ts`：文本宽度 / 空文本 / 夹具 owner 正文 60px（实测 60）/ 夹具 agent 文本 ≈602px（实测 602）/ 列表 / 代码块 109px / 混合 markdown ≈260px（实测 260）/ owner 行 103px / 单行 agent 组 ≈741px（实测 741）/ 组首中末差异 / 空组抑制 / 系统卡与回执行 / 巨型折叠 vs 展开 / 零宽与畸形输入不抛。
- `MessageList.scroll-contract.test.tsx`：`heightEstimates` 随 flatRows 等长同序重算；前置拼接时 key 代数变化重挂（新实例 `initialTopMostItemIndex=0`、估算长度 4、`firstItemIndex` 递减）；无锚点几何时保留原 prepend（不重挂）。
- `LazyMarkdownBody.test.tsx`：Scope 在场时纯文本占位预留高度 = 估算器高度；无 Scope 不设高度。
- 真机级验证：隔离夹具 / 变体会话 CDP 探针（见 §1、§2.1–2.3 的实测数字）；开发构建（StrictMode）下重挂过渡遮罩正常挂载与移除。

## 5. 已知限制

- 估算不是像素级精确（变高 markdown 的代码块 / 表格 / 图片 / 自定义组件按近似模型），误差会让总高有 ~0.3–1% 的初始偏差（远小于修复前的 3–4 倍）；被渲染行随即实测覆盖。
- 前置重挂需要克隆旧列表 DOM 一次（可见 5–10 行；巨型行含较多段时克隆成本 1–5ms 量级），过渡期约 4–5 帧（~64–83ms）由快照覆盖、该窗口内滚动输入不能推进新列表（可见画面保持旧内容）。
- 估算器里的垂直常量与组件 Tailwind 类 / globals.css 同源，组件样式改动后需同步（偏差只影响估算精度，不影响正确性）。
- 窗口宽度变化后已挂载实例不重新采纳新的 `heightEstimates`（Virtuoso 限制），由测量接管；下一次重挂使用新宽度估算。
- 展开后的折叠巨型行头部段落仍走 `LazySegment` 30px 占位（与真实段高差小，保留）；`@` 技能 / 图片等特殊内容的高度仍近似处理。
- 未在 Windows 实机复验体感；`scrollHeight` 初始误差在小窗 / 很窄容器（markdown 折行敏感）下可能略大。

## 6. 验收

1. 夹具 A（2500 行）：从底部向上拖滚动条，`scrollTop` 单帧偏差 ≤10px（实测 4px）、无千 px 级 `scrollBy`；初始 `scrollHeight` 与实际总高误差 < 1%。
2. 变体会话（402 行）：同上前置 / 翻页后无 ±400px 级回弹；滚轮逐帧可见位移恒等于滚轮步长（换页过渡 5 帧除外）。
3. 现有 renderer 全量门禁绿（typecheck / lint / vitest）；既有前置锚定 / 首挂载贴底 / 流式贴底等合同锁不回归。
