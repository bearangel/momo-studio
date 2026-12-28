# 流式事件批次增量聚合——设计

> **取舍一句话**：每批推送只处理本批新增的事件——聚合改成可续算的折叠、快照是纯投影，每批成本与消息已累积的事件数无关。
>
> - 分支 `fix/stream-event-batch-incremental`（自 main `52a67d1f`，alpha.105）
> - 日期 2026-12-25；状态：设计定稿（负责人 2026-12-25 批准方向与回归锁口径；附录 A 为设计者裁定，附录 B 为 Builder Check 修订）
> - 范围：纯 renderer——`lib/stream-aggregator.ts`、`stores/stream.store.ts`、`stores/session.store.ts` 与它们的测试。主进程、IPC、数据库、界面组件零改动。
> - 版本号不动（修复提交一律不动版本号）。

## 1. 问题与证据

### 1.1 现象

Windows 生产环境（alpha.99 及之后），挂着多个大任务离开一段时间回来，应用白屏几十秒；之后点击会话一直「加载中」、任务详情只剩灰色遮罩、智能体编辑弹窗显示加载中、开发者工具的控制台 / 元素 / 源码三个面板全无响应。重启应用后恢复，之后再次出现。

最初以为是「锁屏 / 唤醒」触发。取证后的结论：触发条件不是锁屏，而是**一条消息持续流式输出很久**——这通常发生在挂着大任务离开的时候。

### 1.2 根因（2026-12-25 卡顿现场的 DevTools 性能跟踪 + 进程转储）

渲染层每收到一批流式事件（主进程 `MessageEventBuffer` 每 50 毫秒或每 30 条推送一批），都会把这条消息**从第一个事件起重新处理一遍**。消息累积到几万个事件后，每批耗时足以占满主线程。

性能跟踪（192.8 秒，t+60 至 t+115 秒满载，主线程忙碌 91.7%，出帧数为 0）：

| 去向 | 耗时 | 代码位置（改前） |
|---|---:|---|
| 从头重新聚合全部事件 | 18.3 秒 | `stream-aggregator.ts` `aggregateEvents` |
| `applyEventBatch` 自身（整体排序与去重循环） | 6.3 秒 | `stream.store.ts:173-175` |
| 去重比较回调 | 2.7 秒 | `stream.store.ts:168` |
| 断网签名正则扫描本批工具结果 | 2.6 秒 | `stream.store.ts:150-158` |
| `onIncomingEventBatch` 的去重与逐事件数组复制 | 4.5 秒 | `session.store.ts:687-700` |
| 跨桥回调的其余开销 | 2.6 秒 | — |
| 垃圾回收（重新聚合产生的大量临时对象） | 11.4 秒 | — |

- 该回调（`ipc.session.onMessageEventBatch` 的处理器）窗口内 1,367 次，平均 28.6 毫秒，最长 122 毫秒；主进程每秒约推 24 批。
- 进程转储（同一渲染进程）：主线程累计 822 秒用户态 CPU，几个垃圾回收工作线程各 60 到 128 秒。
- 负责人实测：出问题的那条消息约 **20 万个事件**（一个回合内几百次工具调用）。按基准斜率外推，20 万事件时每批约 87 毫秒，与实测最长 122 毫秒吻合（Windows 那台机器单核更慢）。

主进程健康（UI 线程忙碌 9.8%，日志无 error），GPU 进程与渲染进程均未重启——问题只在渲染进程的主线程。

### 1.3 改前的成本构成

| 位置 | 做法 | 每批成本 |
|---|---|---|
| `session.store.onIncomingEventBatch` | 每个事件先对整条消息的事件数组做一次线性去重，再整个复制一遍追加 | 事件数 × 日志长度 |
| `stream.store.applyEventBatch` | 每个事件线性去重；整条日志重新排序；`aggregateEvents(全部事件)` 从头折叠并重新分配全部输出对象 | 日志长度（分配量也是） |
| `aggregateEvents` 末尾的隐藏上下文剥离 | 对整段正文与每个正文段做 `includes('<secrecy>')` | 正文总长度 |

N 为这条消息已累积的事件数时，每批是 O(N)，整条消息累计是 O(N²)。此前在本机用生产代码实测（Node 24、Apple Silicon，无 mock）：每批 30 个事件的耗时从 1 千事件时的 0.47 毫秒线性涨到 10 万事件时的 43 毫秒；一条消息累计 10 万事件，光接收就花 70 秒 CPU。

### 1.4 侦察结论（决定方案形状的四个事实）

- `session.store` 的 `eventsByMessage` **只写不读**：全仓没有组件读它（只有 store 自己的加载、翻页、重载、批量推送在写）。修它的复杂度不牵动任何界面。
- `AgentStreamBubble.tsx:253` 用 `stream.segments` 的**数组引用**做 `useMemo` 依赖——段内容变了，数组引用必须变。
- `AggregatedStream.events`（时间线）**没有界面消费者**（全仓 `.events` 的读取点都在无关模块）。
- **历史加载会追加合成标记**。主进程的历史加载路径（`electron/src/main/storage/messages/event-projection.ts` 的 `truncateThinkingForWire`）对**终态消息**在事件数组末尾追加一个合成的 `thinking_truncated` 标记，序号是 `THINKING_TRUNCATED_SEQ = 1_000_000_000`；真实序号由数据库计数器分配，是小整数递增。消息恢复续流时，主进程往**同一条消息行**追加 `status_change: streaming` 后继续写真实事件（`task/resume.ts` 的 `flipMessageBackToStreaming`）。渲染层目前没有这个常量的镜像。

## 2. 目标 / 非目标 / 反目标

### 目标

- **G1** 每批的处理成本只与本批事件数、当前段数、工具调用数有关，与这条消息已累积的事件总数无关。
- **G2** 聚合结果逐字不变：任意事件序列下，改后的输出与改前深度相等。
- **G3** 界面更新时机不变：每批照常产生新的 `StreamState` 对象，照常触发订阅组件重渲染；不节流。
- **G4** 回归锁钉住「工作量与历史长度无关」，而不是只卡耗时。
- **G5** 「重启应用后恢复任务、消息继续输出」这条路径必须走增量路径（报障里「重启后恢复、之后再次出现」的就是它）。

### 非目标

- 不改主进程、IPC 形状、事件持久化、数据库。
- 不处理「打开含巨型消息的会话时一次拉回全部事件」（见 §7）。
- 不给一条消息的事件总量设上限，不切分回合。
- 不清理 `eventLogByMessage` 的累积（与现状同量级）。

### 反目标

- 用合并节流 / 防抖当作修法：一次处理的耗时和间隔一样长时节流无效（Cline 的公开问题 #15360 就是这个结论；§3 的方案 B 同理）。
- 截断事件窗口让流式显示与重启后显示不一致——违反 A 子系统核心不变量「实时显示与重启显示完全一致」。
- 为实时路径另写一份与 `aggregateEvents` 平行的聚合逻辑——两路必须共用同一个折叠。
- 让快照就地修改折叠的内部状态（终态收敛写回段对象）——流终态后翻回流式续流时会与全量重算不一致。
- 靠事件类型猜「是不是合成标记」——判定只认序号阈值（§4.1），否则对任意输入的等价性会被破坏。
- 对正在累积的长字符串取尾部（`slice(-8)` 之类）——会把整串拍平，每次都是 O(正文长度)。
- 用消息历史长度换取「看起来变快」的任何办法。

## 3. 方案对比

| 方案 | 做法 | 结论 |
|---|---|---|
| **A 增量聚合（采用）** | 聚合改成可续算的折叠：每批只把新事件推进去；快照是对当前状态的纯投影。去重与排序只在本批范围内做，遇到重复 / 乱序回退到全量重建 | 成本从 O(N)/批降到 O(本批 + 段数)。结果逐字不变。与同类系统的客户端侧做法一致（§6） |
| B 合并节流 | 把推送攒起来每 250–500 毫秒处理一次 | 实现小，但每批仍 O(N)：20 万事件时每秒 2–4 次 × 约 100 毫秒仍占两到四成主线程，消息再大照样满载；界面变迟钝。治标 |
| C 截断事件窗口 | 每条消息只保留最近 K 个事件 | 内存有界，但改变用户看到的内容，且与重启后显示不一致 |

负责人批准的方向是 A（2026-12-25）。

## 4. 设计

### 4.1 聚合器：可续算的折叠（`lib/stream-aggregator.ts`）

新增导出：

```ts
export interface StreamAggregator {
  /** 按到达顺序处理一个事件 */
  push(event: MessageEventRow): void;
  /** 当前聚合结果；对聚合语义是纯投影（终态收敛与隐藏上下文剥离都输出新对象，不写回段与聚合状态——只写剥离缓存与「已暴露」标记），可重复调用 */
  snapshot(): AggregatedStream;
  /** 已处理的事件数（含合成标记） */
  readonly size: number;
  /** 累计 push 次数（回归锁用）；当前与 size 是同一个计数，只为回归锁保留 */
  readonly processed: number;
}
export function createStreamAggregator(): StreamAggregator;
```

`aggregateEvents(events)` 的签名与语义不变，实现改为「创建折叠 → 依次 push → snapshot」。`stream.store` 的三条全量路径（`hydrateFromEvents` / `expandThinking` / `expandToolResults`）继续调它——两条路共用同一个折叠，一致性由构造保证。

`push` 里每个事件类型的处理分支，是现 `aggregateEvents` 循环体的原样搬入（`thinking_delta` / `text_delta` / `tool_call_start` / `tool_call_result` / `todo_update` / `dispatch_start` / `dispatch_result` / `segment_boundary` / `thinking_truncated` / `status_change` / `final`）。唯一的写法变化：对已有段的就地修改改成写时复制（§4.3）。

折叠的内部状态就是现函数的局部变量：`thinking`、`text`（原始未剥离）、`status`、`streamError`、`thinkingTruncated`、`thinkingFullChars`、`todos`、`toolStarts`、`toolResults`、`dispatchStarts`、`dispatchStatuses`、`segments`（带逐段元数据）、`timeline`、`markers`。

现实现是「一遍循环 + 循环后处理」：每个事件的作用只取决于它之前的事件（左折叠），循环后的三段处理只取决于最终状态。这是它能改成续算的前提。

**合成标记**。序号 ≥ `THINKING_TRUNCATED_SEQ` 的事件是线协议合成的标记，不是真实事件（生产上只有 `thinking_truncated` 一种）。折叠把「是否合成」作为一条显式规则：

- 渲染层镜像常量 `THINKING_TRUNCATED_SEQ` 与判定函数 `isSyntheticMarkerSeq(seq)` 住 `lib/stream-aggregator.ts`，由同步锁钉住与主进程常量一致（T7）。
- `push` 对合成标记照常走事件类型分支（置 `thinkingTruncated` / `thinkingFullChars`），但时间线上单独登记（§4.3），不参与「到达序是否递增」的判断。
- 判定只认序号阈值，不看事件类型。这样对任意输入，输出都与改前「按 seq 升序」的结果相同——改前的防御性排序本来就把大序号排到最后。

### 4.2 快照：纯投影

现函数循环之后的三段后处理全部移到 `snapshot()`，并且**不改聚合语义**（只写剥离缓存与「已暴露」标记）：

- **终态收敛**（`status !== 'streaming'`）：不再写段对象，也不写 `toolResults` / `dispatchStatuses`，而是在输出时生成——`tool_call` 段 `result === null` 时输出 `{ ...seg, result: 待定文案, success: false }`；`dispatch` 段为 `executing` / `queued` 时输出改写后的 status；`toolCalls` 里缺结果的条目输出 `{ result: 待定文案, success: false }`；`dispatches` 同理。待定文案的取值与现在相同（`aborted` 终态为 `(已中断)`，其它终态为 `(未返回结果)`；`dispatch_bg:` 前缀的派发收敛为 `delegated` 而不是 `aborted`）。
  理由：流到终态后可能翻回 streaming 续流。现实现每次从头重算，内部的段从不受上一次收敛的影响；折叠必须保持这一点。
- **隐藏上下文剥离**：见 §4.5。
- **`toolCalls` / `dispatches`**：每次快照由两张 Map 现算，顺序为 Map 插入顺序（与现在相同）；元素对象每次新建（与现在相同）。
- **`todos`**：指向最近一次 `todo_update` 的载荷（与现在相同）。
- **时间线 `events`**：真实事件按到达顺序进 `timeline`，合成标记进 `markers`。两部分各自到达序递增时（快路径恒成立），快照在 `markers` 为空时直接返回 `timeline`（§4.3），否则返回 `[...timeline, ...markers]`——与现在「按 seq 升序」的结果相同，因为合成标记的序号恒大于一切真实序号。任一部分到达序不递增时，返回整体按 seq 升序的副本（与现在的防御性排序同比较器、同为稳定排序）。

### 4.3 对象身份规则

界面依赖的对象身份只有一处（§1.4）：`segments` 的数组引用。规则如下。

1. **`segments`**：每次 `snapshot()` 返回**新数组**。段对象：自上次快照以来被修改过的段返回**新对象**，没改过的段复用同一对象（结构共享）。
   实现：内部段带「已对外暴露」标记。修改一个已暴露的段之前先克隆再改——对外暴露过的对象永远不会被就地修改；新数组在每次快照时构建，每段各做一次投影检查——成本 O(段数)、约 10 ns 一段（§4.8），不只是指针拷贝。
2. **`text` / `thinking`**：字符串，按值比较。
3. **`toolCalls` / `dispatches`**：每次快照新数组、新元素对象。
4. **`events`（时间线）**：没有合成标记时是**共享的活数组**——快照返回内部 `timeline` 本身，后续推送会继续往里追加。有合成标记时每批返回 `[...timeline, ...markers]` 的新数组（一次指针拷贝，无对象分配）。
   依据：没有界面消费者，内容与现在逐字相同。不每批拷贝的原因：20 万事件的时间线每批拷贝一次是 1.6MB，每秒 24 批就是每秒近 40MB 的大对象垃圾；带标记的消息（恢复续流的被截断消息）每批多这一次拷贝，20 万事件约 0.1 毫秒量级，接受。
   **约束**：新增消费者不得用 `events` 的引用做缓存依赖；需要稳定快照就自己拷贝。这条写进字段注释。

### 4.4 `applyEventBatch`：增量路径与回退路径（`stores/stream.store.ts`）

模块级新增 `aggregators: Map<messageId, StreamAggregator>`，与 `eventLogByMessage` 同生命周期（`reset()` 一起清）。

```
applyEventBatch(batch):
  空批直接返回
  断网签名检测（不变，只看本批）
  按 messageId 分组，保持批内顺序，按批内首次出现的顺序处理
  对每组 (msgId, events):
    log = eventLogByMessage.get(msgId) ?? []
    agg = aggregators.get(msgId)
    快路径条件 = agg 存在 且 agg.size === log.length（聚合器与日志同步）
              且 events 全是真实事件（seq < THINKING_TRUNCATED_SEQ）
              且 events 的 seq 批内严格递增
              且 第一个 seq > log 里最后一个真实事件的 seq
    快路径：逐个 log.push(e)、agg.push(e)        // 不扫描、不排序
    回退路径：按 seq 对 log 去重后并入（现逻辑），整体按 seq 排序，
              aggregators.set(msgId, 从头折叠 log)   // O(N)，只在异常时发生
    快照 → newStreams.set(msgId, { ...快照, messageId, startedAt, lastEventAt })
  set({ streams: newStreams, ...(netBlocked ? { netBlockedSeen: true } : {}) })
```

- **「最后一个真实事件的序号」**：从日志末尾往前跳过合成标记得到（标记至多一两个，O(1)）。不能用「日志末尾的序号」，原因见下条。
- **恢复续流的场景必须走快路径（G5）**。重启后加载会话时，滞留的流式消息已被扫成终态，历史加载会给它追加合成标记（思考超过 2000 字符时）；用户恢复任务后主进程往同一条消息续写真实事件。此时日志形如「真实事件…、合成标记、真实事件…」：末尾的序号是小整数，但中间有一个 10 亿。判据若比较末尾序号，这条消息的每一批都会走回退路径——修复在这条路径上静默失效，而且测试全绿发现不了。
- **日志此时不是全局按 seq 升序的**（合成标记夹在真实事件之间）。依赖顺序的地方只有三处，都安全：真实事件之间仍然升序；回退路径与 `expandThinking` / `hydrateFromEvents` 都会重新整体排序；`startedAt` 取 `log[0]`，仍是第一个真实事件。
- **新事件是合成标记**（序号 ≥ 阈值）→ 走回退路径。生产上合成标记只随历史加载进入，不随实时推送进入。
- **`startedAt`**：`log[0]?.createdAt ?? Date.now()`（不变）。
- **`lastEventAt`**：快照 `status === 'streaming'` 时为 `Date.now()`，否则保留此前的值（不变）。
- **纯重复批**（序号全部已存在）：日志不变；聚合器若仍同步则不重建；仍按现行为产出新的 `StreamState`（streaming 时刷新 `lastEventAt`）。
- **聚合器失效**：`hydrateFromEvents` / `expandThinking` / `expandToolResults` 改写日志后 `aggregators.delete(messageId)`，下一批走回退路径重建一次。这三条路径自身不变（仍调 `aggregateEvents`）——多付一次 O(N) 换实现简单，相对它们本身要做的 IPC 拉取可以忽略。
- **首次见到某条消息**：没有日志也没有聚合器，走回退路径（等价于从头折叠）。
- **批内同一条消息出现重复序号**（同一批里重放了同一条）→ 不满足「批内严格递增」→ 该消息走回退路径。

什么时候会走回退路径：flush 边界的重复回放、乱序到达、水合 / 展开之后的第一批、首次见到。生产上绝大多数批次走快路径。主进程按 pending 顺序分配序号、按序推送（`event-buffer.ts`），这是快路径成立的前提。

### 4.5 隐藏上下文标签标志

`stripHiddenContext(text)` 的快速路径是对整串做 `includes('<secrecy>')`，成本是正文总长度。20 万事件约 8MB 正文，每批扫两遍（平铺正文与各正文段）仍是随历史增长的几毫秒。

改法：折叠期为平铺正文和每个正文段各维护一个「是否出现过开标签」标志。追加增量时只检查「前文末尾 8 个字符 + 本增量」这个窗口（`<secrecy>` 长 9，跨增量边界被切开的开标签一定落在这个窗口里）。标志为假时快照直接返回原串，不扫描；为真时对该串调用与现在相同的 `stripHiddenContext`，正文段的剥离结果缓存在段上、段再被修改时失效。（**2026-12-27 附录 G ⑧ 修订**：为真时改由增量状态机按增量推进（`HiddenContextStripper`，外部态尾窗 8 / 内部态尾窗 9），快照只读缓存结果；上句「调用与现在相同的 `stripHiddenContext`」的描述已被附录 G ⑧ 取代，仅作原设计记录。）

末尾 8 个字符必须单独维护成一个短字符串，随每次追加更新。不得对正在累积的长字符串取尾部——那会把整串拍平，每次都是 O(正文长度)。（对标志检测仍成立；增量状态机 `HiddenContextStripper` 的内部态尾窗是 9，对应 10 字符闭标签 `</secrecy>`。）

保持不变的既有表现：只剥离 `kind === 'text'` 的段与平铺 `text`，`thinking` 不剥离；按段各自判断——某个正文段含未闭合开标签时整段被剥掉，后续只剩闭标签的段原样显示。逐段标志正是按这个语义维护。

### 4.6 `onIncomingEventBatch`（`stores/session.store.ts`）

现状：每个事件先对整条消息的数组做一次线性去重，再整个复制一遍追加。改后：

- 模块级 `WeakMap<MessageEventRow[], Set<number>>`，以数组对象为键，值是该数组里已有的序号集合。不按 messageId 建键。
- 取当前消息的数组（`state.eventsByMessage.get(messageId)`）；`WeakMap` 里没有它的序号集合（首次遇到，或数组被别的写点换成了新数组）就按数组内容建一次。
- 批内每个事件：序号已存在则跳过；否则 `list.push(e)`（原地追加）并记入序号集合。
- 每批换一次容器：`set({ eventsByMessage: new Map(state.eventsByMessage) })`，数组本身同一，所以 `WeakMap` 的键不变。

语义不变：按 seq 去重、保持首次出现顺序、内容与现在相同。唯一的差别是数组身份——现在原地增长。没有组件订阅这些数组（§1.4），既有用例断言的是长度与内容，不受影响。

用 `WeakMap` 的理由：`eventsByMessage` 有五处写点会把数组或整张表换掉——`loadSessions`（切换工作空间，换成空表）、`selectSession`（首次加载）、`loadOlder`（翻页）、`reloadMessages`（重载，并清掉已删消息）、`reset`（登出，换成空表）。以数组为键，旧数组被丢弃时序号集合随之释放，不需要在任何写点加清理；若按 messageId 建键，数组被换成新数组后条目不会失效——序号集合变陈旧、去重会出错，要在五处写点各加清理（切换工作空间 / 登出后还得记得清空整张索引）。

### 4.7 不变项

- **I1** `aggregateEvents(events)` 对任意输入的输出与改前深度相等（含乱序输入的防御性排序）。
- **I2** 实时路径：任意批次序列（含重复、乱序、水合、展开、终态后翻回流式、历史加载带合成标记后续流）之后，`streams.get(id)` 的聚合字段等于 `aggregateEvents(该消息日志)` 的输出。
- **I3** `StreamState` 的形状与字段不变；`startedAt`、`lastEventAt`、`netBlockedSeen` 语义不变。
- **I4** `eventLogByMessage` 的内容语义不变（同 seq 去重、元素就是推送来的事件对象）；真实事件之间按 seq 升序。合成标记在日志里的位置不再保证是末尾（恢复续流后它后面会跟着真实事件），聚合输出里它仍在时间线末尾（由 I1 / I2 覆盖）。
- **I5** 界面每批照常得到新的 `StreamState` 对象；`segments` 数组引用随内容变化而变化。
- **I6** 断网签名检测只看本批，只认 `tool_call_result`，只在实时路径生效。
- **I7** `hydrateFromEvents` / `expandThinking` / `expandToolResults` 三条全量路径的行为不变（除多一步让聚合器缓存失效）。

### 4.8 成本

每批快路径：O(本批事件数 + 段数 + 工具调用数 + 派发数)，与这条消息已累积的事件总数无关；不再重新分配全部输出对象——每批新建一个段指针数组（随段数）、工具调用与派发各自的输出对象（随各自的个数）、本批改动到的已暴露段的克隆（随本批改动数，与历史长度无关）；投影时需要改写的段（终态收敛、隐藏上下文剥离）每次快照各新建一个输出对象（随这类段的个数）。

带比值断言的基准只覆盖「事件总数」这一个维度（基准为 §5 的 T4：6 万条纯正文增量按 30 条一批——1 段、0 次工具调用；本机 macOS 26.5.2 arm64、`nvm use 24` 后的 Node v24.14.1）：前 20 批中位数 0.0532 ms、后 20 批中位数 0.0167 ms（前段含 JIT 预热，后段更快）。「20 万事件、约 3 千段、约 500 次工具调用的消息每批在 1 毫秒以内」没有直接实测，是外推：事件总数这一维由上面的基准钉住，段数这一维按下面实测的每段约 10 ns 折算约 0.03 ms；工具调用数这一维没有测量（每次快照为每个工具调用新建一个输出对象）。

逐事件交替形态（段数随事件数增长，每批快照要投影全部段——按 G1 是允许的已知限制，只记录不断言）前 20 批中位数 0.0360 ms、后 20 批中位数 0.6294 ms。它是第二条用例、接在纯正文形态之后跑，函数已经预热，所以前段反而低于纯正文形态的 0.0532 ms——两个形态的前段不可直接比较。

变异验证（`event-batch-cost.test.ts` 第一条用例的比值断言）：把 `stream.store.ts` 换回 `52a67d1f` 的改前实现，后 20 批中位数 10.1031 ms、约为前段 0.1825 ms 的 55 倍，断言失败；只把 `session.store.ts` 换回 `52a67d1f` 的改前实现，后 20 批中位数 6.9517 ms、约为前段 0.1329 ms 的 52 倍，同样断言失败。另一处取证（2026-12-25，批数降到 600 的同一条用例）：在折叠里改成对整段平铺正文 `slice(-8)` 取尾——反目标点名的那种写法——后 20 批中位数 3.24 ms、约为前段 0.119 ms 的 27 倍，断言失败。

两项随消息增长的成本（按 G1 是允许的）：段数——`snapshot()` 每次用 `map` 生成新的段数组，每段各调一次 `projectSegment`（流式状态下不需要改写的段原样返回并标「已暴露」；需要改写的段——终态收敛、隐藏上下文剥离——输出新对象），不只是指针拷贝；逐事件交替时每个事件各成一段（段数等于事件数），6 万段实测每批约 0.63 ms，约 10 ns 一段，按此外推 10 万段约 1 ms。带合成标记的消息每批多一次时间线指针拷贝。两者本身只新建指针数组；段对象只为需要改写的段新建。

## 5. 测试与回归锁

先写失败测试、再实现（TDD）。既有用例一条不改、全绿：`stream-aggregator.test.ts` 46 条、`stream.store.test.ts` 47 条（整文件）；`session.store.test.ts` 141 条，其中 4 条直接相关（`onIncomingEventBatch` 三条 + 订阅接线一条）。

| 编号 | 锁什么 | 落在哪 | 口径 |
|---|---|---|---|
| **T1 等价锁** | I1 | `stream-aggregator.test.ts` | 把改前的 `aggregateEvents`（`git show 52a67d1f:renderer/src/lib/stream-aggregator.ts`）原样拷进测试文件作黄金参照，注明来源提交。脚本化序列 + 固定种子的随机序列（事件类型按真实分布抽取，含 `isDispatch` 与 `subStatus`、终态后再 `streaming`、乱序 seq、含 `<secrecy>` 以及被增量边界切开的开标签、序号 10 亿的合成标记出现在任意位置——包括夹在两批真实事件之间）。断言「新的 `aggregateEvents(全部)`」与「随机分块 push 后 `snapshot()`」都跟黄金参照深度相等 |
| **T2 身份锁** | I5 | `stream-aggregator.test.ts` | 连续两次快照：没变的段是同一对象，被追加的段是新对象，`segments` 每次都是新数组；旧快照里的段对象不随之后的 push 改变；有合成标记时 `events` 每次是新数组且标记在末尾，没有时是同一个数组 |
| **T3 工作量锁** | G1 | `stream.store.test.ts` | 6 万事件分批喂入：每批聚合器的 `processed` 增量等于本批新增数；快路径批次执行期间，`some` / `sort` / `indexOf` / `lastIndexOf` / `includes` / `find` / `findIndex` / `forEach` / `every` / `reduce` / `findLast` / `findLastIndex` / `slice` / `concat` / `flat` / `flatMap` / `toSorted` / `toReversed` / `toSpliced` / `with`（共二十个）对长度大于批大小的数组零调用（spy；不含 `map` / `filter`——快照对段数组的 `map` 是 G1 允许的成本；也不监控靠迭代器的展开语法 / `Array.from` / `for…of`——带合成标记的消息每批快照有一次时间线的展开复制（D1），见 §7。整分支终审后补齐 `forEach` 等五个：带轻回调的 `forEach` 全量遍历只有约 0.04 毫秒，耗时比锁也放得过；2026-12-26 合入后的小项批次再补八个整体复制方法，见附录 C）；200 事件的消息与 2 万事件的消息处理同一批的工作量计数相等。事件形态含「逐事件交替」（段数随事件数增长）——这种形态的工作量也必须只跟本批有关 |
| **T4 耗时比锁** | G1 | 新文件 `stores/event-batch-cost.test.ts` | 6 万条纯正文增量按 30 一批经 `onIncomingEventBatch` + `applyEventBatch` 喂入——段数与工具调用数都不随喂入增长，只隔离「历史长度」这一个变量；正文占大头。后 20 批耗时的中位数不超过前 20 批中位数的 4 倍（改前约 50 倍）。这条锁同时能抓住「对长字符串取尾部」把字符串拍平的写法。逐事件交替形态（成本按设计允许随段数增长）只记录耗时不设比值断言，它的工作量由 T3 钉住（变异取证见 §4.8） |
| **T5 路径锁** | I2、G5 | `stream.store.test.ts` | 纯重复批：结果不变、不重建聚合器；乱序批（seq 回退）走回退路径后结果等于全量；展开 thinking / 工具结果后继续实时批次结果等于全量；终态 → `status_change: streaming` → 新工具调用 → 再终态，结果等于全量；**历史加载带合成标记 → 续流：仍走快路径（整批没有全数组方法调用）且结果等于全量**。水合后继续实时批次已有用例覆盖 |
| **T6 session.store 锁** | I4 | `session.store.test.ts` | 既有用例不改全绿；新增：数组原地增长、容器每批换新、重复序号不追加、数组被换成新数组后去重仍然正确；源码读取型锁——序号索引的类型必须是 `WeakMap`；2026-12-26 第二批小项补两把（附录 D）——序号索引只按数组内容重建一次（重建计数钩子 `__eventSeqIndexBuildsForTest`：同一数组的后续批次与空批不重建，数组被换掉才给那一条重建）、一批推送里不对大数组做全数组调用（严清单 `BIG_ARRAY_METHODS_STRICT`，含 `map` / `filter`；监控窗口排在首次建索引之后）；工作量锁的 spy 与两份清单住在 `stores/big-array-calls.testing.ts`，两个 store 的测试共用；2026-12-26 第三批小项再补三把（附录 E）——空批不换容器、不触发 `set`（对象身份）、首次建索引那一批的方法级监控（非严清单；窗口里重建计数恰好加一，自证盖住了那一批）、重建计数跨 `reset()` 不归零 |
| **T7 同步锁** | 合成标记阈值 | `stream-aggregator.test.ts` | 渲染层 `THINKING_TRUNCATED_SEQ` 与主进程 `storage/messages/event-projection.ts` 的同名常量数值相等（测试读主进程源码）——两侧必须同一次提交一起改 |

测试保真度（照 `momo-test-rules`）：直接驱动生产 store 与聚合器，不 mock 被测对象；黄金参照必须是改前源码的原样拷贝，不许手写简化版。

## 6. 同类系统的做法（对照与借鉴）

| 系统 | 做法 | 可借鉴之处 |
|---|---|---|
| opencode | 聚合在服务端；增量片段是临时的、不落库，一段文字结束时才落一条带完整内容的记录；客户端只往当前段追加 | 以「段」为单位、已结束的段不再变；中途加入的客户端由服务端把已累积的内容叠上去 |
| Vercel AI SDK | 客户端状态机按「段开始 / 增量 / 结束」处理，只改当前消息；节流只作用于界面更新 | 段的生命周期模型；快照成本不能随消息变大 |
| assistant-ui | 协议里显式区分「整体赋值」与「追加文字」；用测试钉住「一个增量在 2 条消息和 200 条消息的会话里开销相同」 | 工作量与会话长度无关的契约测试（本设计的 T3 / T4） |
| OpenHands | 前端持有事件数组；踩过同一个坑——每来一个事件复制整个数组，整场会话平方级 | 改存储结构而不是节流；用测试监控全数组方法调用 |
| Cline / Roo Code | 每次更新把整个任务状态序列化推给界面；长任务里每 50 毫秒推 17MB，最后内存耗尽 | 一次处理的耗时和间隔一样长时，防抖无效 |
| Claude Code | 会话记录逐行落文件；长会话恢复时开销随历史平方增长 | 只渲染可见部分、增量读取、清理旧历史 |

本设计对应的是这些系统在**客户端一侧**的共通做法。它们在**生产端**的做法（聚合放在生产端、以段为持久化单位、中途加载只取快照）记为后续项（§7）。

## 7. 已知限制与后续项

- **打开含巨型消息的会话仍一次拉回全部事件**（`session:getMessages`）。〔**旧行为**；已于附录 G（G.2.13）改为：巨型消息（原始事件数 > 2000）不再发 `eventsByMessage`、只发 `streamSnapshots`（生产端聚合快照），中途打开只取快照、不取原始事件；后续项目已落地，残余限制见 G.2.13 已知限制（流式快照构建仍需主进程读一次 DB 原始事件并压缩、无持久化段快照表），原始接口形状说明如下。要改接口形状，须走 `momo-boundary-rules`。〕
- **一条消息可以有 20 万事件**（一个回合内几百次工具调用）。别的系统以「一次模型调用」为单位。是否切分是产品决策，待负责人。
- **`eventLogByMessage` 与聚合器缓存随消息累积**，只在 `reset()` 清理。内存与现状同量级（日志本身不变）。
- **`events` 时间线是共享的活数组**（无合成标记时），新增消费者不得以其引用做缓存依赖（§4.3）。
- **回退路径仍是 O(N)**。纯重复批不触发重建；若主进程持续推送乱序事件，会反复重建。主进程按 pending 顺序分配序号、按序推送，前提成立；恢复续流时合成标记夹在日志中间的情形由「按最后一个真实序号判快路径」覆盖（§4.4）。
- **快照的段投影是 O(段数)**（G1 允许）：每次快照对全部段各做一次投影检查，约 10 ns 一段；逐事件交替时每个事件各成一段，6 万段每批约 0.63 ms（§4.8）。设计稿估算事故那条消息约 3 千段，折算每批约 0.03 ms。
- **正文里出现过 `<secrecy>` 开标签后，快照的剥离成本随正文长度增长**（G1 的例外，§4.5；**旧行为，已于附录 G ⑧ 落地取代**）：标志为假时每次快照直接返回原串、不扫描；为真时每次快照对整段平铺正文（以及每个带标志、且自上次快照后被追加过的正文段）重跑 `stripHiddenContext`——先 `includes` 再两次正则替换，本机实测约 0.6 ns 一字符：平铺正文 200 万字符约 0.9 ms、800 万字符（约 20 万事件）约 5 ms 一次。`<secrecy>` 块是模型写进输出的内部策略文本（`storage/messages/text-hygiene.ts`），出现的消息才付这笔成本。后续项：把剥离也改成按增量处理（只处理新增的后缀、已处理的前缀缓存起来），要新增一台跨增量的状态机并补等价锁。〔**2026-12-27 附录 G ⑧ 修订**：后续项已落地——`HiddenContextStripper` 增量状态机按增量推进（`append(delta)` O(delta)），快照不再重跑全文正则；本段的 O(正文长度) 成本句与「后续项」作废，新的增量成本 O(增量) 由附录 G.2 表格 ⑧ 记录。〕
- **带合成标记的消息每批多一次时间线指针拷贝**（恢复续流的被截断消息），无对象分配。
- **靠迭代器的整体遍历不在工作量锁的监控内**（已知盲区）：不在监控内的几种一次整体遍历（6 万事件）——裸的展开语法与 `Array.from` 约 0.03–0.09 ms（两次独立微基准不一致）；带第二项非空的展开字面量（快照里 `[...timeline, ...markers]` 的形状）与预分配的 `for…of` 约 0.1–0.2 ms；`for…of` 逐项 `push` 约 0.23–0.28 ms。耗时比锁的余量约 0.18 ms（门槛是前段中位数的 4 倍、约 0.2 ms，减去稳态每批约 0.02 ms）——折算：裸的展开语法 / `Array.from` 约 12–35 万事件才会红，快照形状的展开与预分配 `for…of` 约 5–11 万，`for…of` 逐项 `push` 在 6 万事件时就红。这些数来自独立微基准（换成能效核慢约 4 倍），只能当量级读。对照：已在工作量锁监控内的 `slice` 一次约 0.03–0.045 ms，耗时比锁单独要到约 25–35 万事件才抓得到。不监控是因为带合成标记的消息每批快照就有一次时间线的展开复制（D1）；给它开白名单会让「每批恰好一次」变成测试里的口子，不接受。
- **2026-12-25 上午那次卡顿未能证明是同一个原因**（当时正在输出的消息都还小）。修复后若再出现，按同样方法取证（带调试端口启动 + 性能跟踪 + 事件规模统计）。
- **真机验收待负责人在 Windows 上执行**：用一个带巨型消息的会话复现（含「重启后恢复任务」的路径），对比修复前后的性能跟踪里该回调的耗时与主线程忙碌占比。

## 8. 文档与门禁

- `AGENTS.md`：项目概述增一条、架构关键点增一条、关键文档增两行、常见陷阱增一行（耗时比锁的偶红判别）。
- `CHANGELOG.md` 研发账本：随下一次打包的特性分组补——最近两次合入 main 的分支（时间线滚动修复、悬浮输入框）都没有单独补，2026-12-26 合并时沿此惯例。
- 版本号不动。
- 门禁：`typecheck`、`lint`、renderer 全量。本分支不改 electron 源码，但有四个 electron 测试文件直接引用渲染层的 `aggregateEvents`——`tests/integration/restart-consistency.test.ts`、`tests/integration/task-driven-e2e.test.ts`、`tests/storage/event-compaction.test.ts`、`tests/im/events-pruning.test.ts`——必须经 `node scripts/test.mjs` 跑到；收尾时两个 workspace 依次各跑一遍全量。
- 门禁结果（2026-12-25，取数提交 `f3ff32bd`，两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；四个直接引用渲染层聚合器的 electron 测试（`tests/integration/restart-consistency` / `tests/integration/task-driven-e2e` / `tests/storage/event-compaction` / `tests/im/events-pruning`）4 文件 / 35 用例通过；renderer 333 文件 / 5535 用例全绿；electron 826 文件 / 10207 用例〔820 文件 / 10184 用例通过、3 文件 / 3 用例失败、3 文件 / 20 用例跳过；两条已知环境级既有失败——`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`（深路径 worktree 里的路径长度断言）与 `tests/sandbox/seatbelt-behavior.darwin.test.ts › 允许：同一探针应用被拉起（标记文件出现）——证明探针有效`（本分支对 `electron/` 零改动，`git diff 52a67d1f --stat -- electron/` 为空）；另有一条已知计时偶红 `tests/agent/runtime-loop-guard-bg-read.test.ts`「带等待的读取连续 4 次不触发循环检测，回合正常收尾」——单跑 3/3 全过（7/7 用例）〕。
- 整分支终审修复波之后的门禁（2026-12-26，在 `d1173e9f` 上取数，只跑受影响的范围）：typecheck / lint 退 0；renderer 333 文件 / 5535 用例全绿；四个直接引用渲染层聚合器的 electron 测试 4 文件 / 35 用例通过。electron 全量沿用上面的取数——修复波不改主进程与原生模块。
- 合并门禁（2026-12-26，在合并结果 `f462027b` 上取数——先把 main 并入分支〔`AGENTS.md` 两侧条目按时间先后拼接〕、重新构建，两个 workspace 依次各跑一遍；其后只有文档提交）：build / typecheck / lint 退 0；renderer 334 文件 / 5557 用例全绿（较 main 侧 333 / 5517 多 1 个文件、40 条用例）；electron 829 文件 / 10228 用例〔824 文件 / 10206 用例通过、2 文件 / 2 用例失败——两条已知环境失败：`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`（深路径 worktree 里的路径长度断言）与 `tests/sandbox/seatbelt-behavior.darwin.test.ts › 允许：同一探针应用被拉起（标记文件出现）——证明探针有效`，与合并前的两次取数相同；3 文件 / 20 用例跳过〕。
- 合入后小项批次的门禁（2026-12-26，在 `5743139c` 上取数，两个 workspace 依次各跑一遍；本批不改主进程，不重新构建）：typecheck / lint 退 0；renderer 334 文件 / 5559 用例全绿（较 main 侧 334 / 5557 多 2 条用例）；四个直接引用渲染层聚合器的 electron 测试 4 文件 / 35 用例通过；electron 全量 829 文件 / 10228 用例〔824 文件 / 10206 用例通过、2 文件 / 2 用例失败——两条已知环境失败：`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`（深路径 worktree 里的路径长度断言）与 `tests/sandbox/seatbelt-behavior.darwin.test.ts › 允许：同一探针应用被拉起（标记文件出现）——证明探针有效`（探针返回 1）；3 文件 / 20 用例跳过〕。
- 第二批合入后小项的门禁（2026-12-26，在 `6c9016fc` 上取数，两个 workspace 依次各跑一遍；不构建 electron）：typecheck / lint 退 0；renderer 334 文件 / 5561 用例全绿（较 main 侧 334 / 5559 多 2 条用例）；四个直接引用渲染层聚合器的 electron 测试 4 文件 / 35 用例通过；electron 全量 829 文件 / 10228 用例〔825 文件 / 10207 用例通过、1 文件 / 1 用例失败——已知环境偶红 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`（深路径 worktree 里的路径长度断言，主分支合并门禁同样失败）；另一条已知环境偶红 `tests/sandbox/seatbelt-behavior.darwin.test.ts` 的探针用例这次通过；3 文件 / 20 用例跳过〕；renderer 构建产物里不含测试辅助模块 `big-array-calls`——按只属于它的字符串核对（`bigArrayCallsDuring` 等四个都是 0；`toSpliced` 这类标准库方法名不能当标记，Monaco 的 TypeScript worker 里就有）。
- 第三批合入后小项的门禁（2026-12-26，在 `168716d3` 上取数，两个 workspace 依次各跑一遍；不构建 electron）：typecheck / lint 退 0；renderer 335 文件 / 5565 用例全绿（较第二批的 334 / 5561 多 1 个文件、4 条用例）；electron 只跑直接引用渲染层聚合器的四个测试文件 4 文件 / 35 用例通过（全量沿用 `8c6c3621` 上的取数——本批产品代码零改动）；renderer 构建产物里不含 `bigArrayCallsDuring`（改名后的 `big-array-calls.testing.ts` 仍不进应用打包）；`vitest run src/stores/big-array-calls.testing.ts` 找不到测试文件（`.testing.ts` 不被 vitest 的 include 匹配）。
- 第三批的合并门禁（2026-12-26，先把 main〔`70e1d243`〕并入分支——`AGENTS.md` 两侧改动按行三方合并、互不重叠——在合并结果 `8074b081` 上取数，先重新构建，两个 workspace 依次各跑一遍；其后只有文档提交）：build / typecheck / lint 退 0；renderer 335 文件 / 5565 用例全绿；electron 829 文件 / 10231 用例〔825 文件 / 10210 用例通过、1 文件 / 1 用例失败 = 已知环境失败（`win-process-view` 的深路径断言）、3 文件 / 20 用例跳过；较合并前多 3 条用例，来自 main 侧〕。
- 第四批合入后小项的门禁（2026-12-27，在 `e1dd6704` 上取数，两个 workspace 依次各跑一遍；不构建 electron）：typecheck / lint 退 0；renderer 335 文件 / 5565 用例全绿（只加断言，数字不变）；electron 830 文件 / 10235 用例〔825 文件 / 10213 用例通过、2 文件 / 2 用例失败——已知环境偶红 `tests/sandbox/win-process-view.test.ts`（深路径 worktree 里的路径长度断言）、已知计时偶红 `tests/agent/runtime-loop-guard-bg-read.test.ts`「带等待的读取连续 4 次不触发循环检测，回合正常收尾」（单跑 3/3 全过）、3 文件 / 20 用例跳过；另一条已知环境偶红 `tests/sandbox/seatbelt-behavior.darwin.test.ts` 的探针用例这次通过〕；新锁 `electron/tests/testing-boundary-lock.test.ts` 4 条用例通过，两处变异自证（产品文件里临时 import 进 `tests/` → 红、临时引用 `vitest` → 红）见执行台账。
- 第四批的合并门禁（2026-12-27，先把 main〔`41703445`〕并入分支——无冲突——在合并结果 `3e139a3f` 上取数，先重新构建，两个 workspace 依次各跑一遍；其后只有注释与文档提交）：build / typecheck / lint 退 0；renderer 338 文件 / 5677 用例全绿；electron 846 文件 / 10637 用例〔842 文件 / 10616 用例通过、1 文件 / 1 用例失败 = 已知环境失败（`win-process-view` 的深路径断言）、3 文件 / 20 用例跳过〕。
- 第五批（13 条候选清理 + 生产端聚合快照）的门禁（2026-12-27，在 `429e2cb3` 上取数，先重建 `electron/dist` 与 `renderer/dist`，两个 workspace 依次各跑一遍；日志在 `.superpowers/sdd/2026-12-27-stream-event-followups-5/final-gate/`）：build / typecheck / lint 退 0；renderer `338` 文件 / `5712` 用例全绿；electron `847` 文件 / `10663` 用例〔`843` 文件 / `10642` 用例通过、1 文件 / 1 用例失败 = 已知环境失败（`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`，深路径 worktree 里 stderr 摘要截断在 `bad opti`）、`3` 文件 / `20` 用例平台条件跳过〕；`tests/scripts/import-cycle-lock.test.ts` 通过、静态口径 仍是 4 个既有环 38 / 8 / 3 / 2 个成员（成员与环内边与基线一致、`stream-snapshot` 不在任何环里；`--watch electron/src/main/im/stream-snapshot.ts` 退出 0；`tests/scripts/import-cycle-lock.test.ts` 18/18 通过）；真实库只读核对前后一致（`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1'` 前后均 2 个工作空间、`SELECT name FROM workspaces` 哈希 `5d186dabfc7fdb35`、文件 SHA-256 `a329889b6522494c45a3c3cd30dd1036a9ee8b042bdd9ac53ea4ceae6ed18644`；较 12-25 基线多出的 `sculta` 由运行中的负责人 dev 实例写入〔目录 `AiProject/sculta`、created_at `2026-12-25 14:24:30` UTC〕，本批首次只读核对即已存在、门禁前后未变）；新改测试文件手工 eslint 0 errors / 0 warnings。
- `electron/src/main/im/export-aggregator.ts` 是 `stream-aggregator.ts` 配对规则的镜像实现（文件头注明：改配对规则时须同步）。本设计不改配对规则，不触发同步。实现时若发现不得不动配对规则，停下来重新评审。

## 附录 A：设计者裁定

以下是设计过程中我做的决定（负责人批准的是方向与回归锁口径，这些是实现层面的取舍，列出来供核对）：

| 编号 | 裁定 | 理由 |
|---|---|---|
| D1 | 时间线 `events` 在没有合成标记时用共享的活数组，不每批拷贝 | 没有界面消费者；每批拷贝在 20 万事件时是每秒近 40MB 的大对象垃圾 |
| D2 | 水合 / 展开三条路径不改，只让聚合器缓存失效 | 多付一次 O(N) 换实现简单；相对它们本身的 IPC 拉取可忽略 |
| D3 | 回退条件取「不满足快路径条件」而不是分别识别重复与乱序 | 两种异常的处理是同一个动作（去重、排序、从头折叠）；分别识别没有收益 |
| D4 | `eventsByMessage` 的数组原地增长 | 该结构只写不读；保持每次复制就等于没修这个热点 |
| D5 | `session.store` 的序号索引用 `WeakMap`，以数组对象为键 | 写点有五处会把数组或整张表换掉；以数组为键则旧数组被丢弃时索引自动释放，不需要在任何写点加清理，数组被换成新数组后也不会拿到陈旧的序号集合 |
| D6 | 等价锁的黄金参照取改前源码的原样拷贝 | 两个新路径互比只能证明它们一致，证明不了与改前一致 |
| D7 | 设计稿放 `docs/specs/`、计划放 `docs/plans/` | 仓库惯例优先于技能的默认位置 |
| D8 | 快路径按「日志里最后一个真实事件的序号」判，合成标记（序号 ≥ `THINKING_TRUNCATED_SEQ`）单独登记 | 恢复续流的消息日志形如「真实…、标记、真实…」，按末尾序号判会让这条路径每一批都回退——正是报障里「重启后恢复、之后再次出现」的场景 |
| D9 | 渲染层镜像 `THINKING_TRUNCATED_SEQ` 并加同步锁；判定只认序号阈值 | 渲染层此前没有这个常量；靠事件类型猜会破坏对任意输入的等价性（I1） |
| D10 | T4 的耗时比锁只用「段数与工具调用数不增长」的形态；逐事件交替形态只记录不断言 | 比值锁只能隔离一个变量；按 G1 允许随段数增长的成本不该被判违规 |
| D11 | 隐藏上下文的尾部 8 字符单独维护成短字符串 | 对正在累积的长字符串取尾部会把它拍平，每次都是 O(正文长度) |

## 附录 B：Builder Check 修订（2026-12-25）

设计稿初稿由一个独立的审稿人（以实现者身份）对照源码读过一遍，提出三个问题与三处事实出入，逐条核实后修订如下：

| 编号 | 发现 | 核实 | 修订 |
|---|---|---|---|
| B1 | 快路径判据「第一个 > 日志末尾序号」遇到历史加载带进来的合成标记（序号 10 亿）会永久回退——重启后恢复任务的路径上修复静默失效 | 属实。`truncateThinkingForWire` 只对终态消息在末尾追加 `thinking_truncated` 标记；`flipMessageBackToStreaming` 往同一条消息续写真实事件 | 改按「最后一个真实事件的序号」判；合成标记在折叠里单独登记；新增渲染层常量镜像与同步锁 T7、路径锁 T5 的一项、目标 G5（§1.4、§4.1–§4.4、D8、D9） |
| B2 | T4 的「4 倍」与 G1 允许的成本增长冲突；逐事件交替形态大概率过不了 | 属实 | T4 只用段数与工具调用数不增长的形态；交替形态改为 T3 的工作量锁加 T4 的记录项（D10）。顺带把「不得对长字符串取尾部」写进设计（§4.5、D11） |
| B3 | `session.store` 的序号索引条目永不释放，切换工作空间 / 登出后会一直强引用旧数组 | 属实（害处措辞见 §4.6 订正） | 索引改成以数组对象为键的 `WeakMap`（§4.6、D5）（2026-12-25 实施后订正措辞：按 messageId 建键的害处是换数组后序号集合陈旧，不是强引用旧数组，见 §4.6） |
| B4 | 事实出入：首载写点叫 `selectSession` 而不是 `loadMessages`，`reset` 未列出；「既有 105 条用例」数目对不上；有四个 electron 测试直接引用渲染层的 `aggregateEvents` | 属实 | §4.6 列全五处写点；§5 改成逐文件的实际数目；§8 把四个 electron 测试加进门禁，并记下 `export-aggregator` 的镜像关系 |

## 附录 C：合入后的小项批次（2026-12-26）

分支 `fix/stream-event-followups`（基线 `main@70c3a2ad`）处理主分支合入后登记的五项小项。它们都是整分支终审与修复波复审留下的推迟项，不阻塞合并；产品行为零变化——两处产品代码改动一个是重构、一个只供测试的钩子。第 3 组的三个候选后续项（`<secrecy>` 的剥离成本、主进程 `isTerminal`、`detectNetBlocked` 的正则扫描）不在本批。

### C.1 目标 / 非目标 / 反目标

- 目标：把会误导人的注释改准；给两处没有被锁住的行为补锁（`null` 值的容忍度、整体复制类的工作量）；让「折叠有没有被重建」有直接的判据；消掉一处沿袭的重复规则。
- 非目标：不改任何产品行为；不扩大工作量锁对迭代器类遍历的监控（理由见 C.2 ③）；不处理第 3 组。
- 反目标：为了监控迭代器而给带合成标记的消息开白名单；让测试直接拿折叠对象比身份；改黄金参照；为这批小项新增文件或抽象。

### C.2 逐项设计与取舍

| 项 | 做法 | 放弃的做法与理由 |
|---|---|---|
| ① `renderer/src/ipc/types.d.ts` 的旧注释 | 「两路用同一份 events 数组 + 同一个 aggregateEvents 函数聚合」改成「共用同一个折叠」的现行说法；只动注释，IPC 形状不变 | 无 |
| ② `null` 值的容忍度补回归锁 | `session.store.test.ts` 加一条用例：往 `eventsByMessage` 里塞一个值为 `null` 的条目，推一批，断言不抛错、该消息的数组被换成只含新事件的新数组，再推同序号不重复 | 不改类型去「修」这个输入——它只在契约被违反时出现，容忍即可 |
| ③ 工作量锁补整体复制方法 | `stream.store.test.ts` 的 `BIG_ARRAY_METHODS` 加 `slice` / `concat` / `flat` / `flatMap` / `toSorted` / `toReversed` / `toSpliced` / `with`（共二十个；后两个是 Task 1 的评审指出后并入的，见执行台账 R-1）；变异自证：快路径里加 `log.slice()` 必须红 | 连迭代器类（展开语法、`Array.from`、`for…of`）一起监控——带合成标记的消息每批快照有一次时间线的展开复制（设计 D1 接受的成本），监控了就会在「历史加载带合成标记后续流」的用例里误报；给那种消息开白名单则测试要给「每批恰好一次」留口子，脆。这一类记为已知盲区（§7，数字只能当量级读）：不在监控内的几种一次整体遍历（6 万事件）——裸的展开语法与 `Array.from` 约 0.03–0.09 ms（两次独立微基准不一致），耗时比锁单独抓得到约 12–35 万事件；带第二项非空的展开字面量与预分配的 `for…of` 约 0.1–0.2 ms，约 5–11 万事件。对照：已在监控内的 `slice` 约 0.03–0.045 ms、约 25–35 万事件 |
| ④ 抽 `delegated` 收敛的小函数 | `stream-aggregator.ts` 新增模块级纯函数 `convergeStaleDispatch(toolName: string): 'delegated' \| 'aborted'`（`dispatch_bg:` 前缀 → `delegated`，否则 `aborted`），`projectSegment` 与 `snapshot()` 的派发投影两处调用；「是否处于 `executing` / `queued`」的条件判断留在调用处 | 把条件也收进函数——两处的条件来源不同（一处是段上的状态、一处是 Map 里的状态或缺省），收进去要多传参数、可读性反而差 |
| ⑤ 测试钩子加「重建代数」 | `__aggregatorStatsForTest(messageId)` 返回 `{ size, processed, epoch }`。`epoch` 是模块级计数器的当前值：每次 `rebuildAggregator` 加一，并记在 `builtEpochs: WeakMap<StreamAggregator, number>` 上；`reset()` 不归零（代数只增不减，跨 reset 仍有区分度）。两条靠「时间线数组引用」做代理的用例改成比 `epoch`；乱序批、展开之后的第一批各加一条「`epoch` 加一」，另加一条「`reset` 之后代数只增不减」 | 暴露折叠对象让测试比身份——测试能顺手调它的方法，不如一个数字干净；继续用数组引用做代理——它绑在 D1（共享活数组）上，将来改 D1 会以非回归的方式变红 |

### C.3 不变项

- `aggregateEvents(events)` 的输出不变（黄金参照等价锁与随机差分钉住 ④）。
- 快路径 / 回退路径的判据与动作不变；`epoch` 只在 `rebuildAggregator` 里递增（⑤）。
- 工作量锁的口径只增不减：原有十二个方法照旧监控；`map` / `filter` 仍不监控（③）。
- 时间线数组的身份规则不变（§4.3）；它的断言继续住在聚合器自己的身份锁里（`stream-aggregator.test.ts`）。

### C.4 门禁

typecheck、lint、renderer 全量；electron 跑直接引用渲染层聚合器的四个测试文件与全量各一遍（本批不改主进程，但 `ipc/types.d.ts` 是两个 workspace 共用的类型文件）。数字回填到 §8 与 `AGENTS.md`。

## 附录 D：第二批合入后小项（2026-12-26）

分支 `fix/stream-event-followups-2`（基线 `main@bb7ee7a9`）。上一批终审与分诊留下的两类事项：① `session.store` 的 `onIncomingEventBatch` 没有方法级监控——工作量锁只包着 `applyEventBatch`；② 上一批评审留下的四条可选的断言加固。产品行为零变化：唯一的产品文件改动是一个只供测试的计数器与钩子。

### D.1 目标 / 非目标 / 反目标

- 目标：给 `onIncomingEventBatch` 补上与 `applyEventBatch` 对等的回归锁——「序号索引只按数组内容重建一次」有直接判据，「一批推送里没有对大数组的全数组调用」有方法级监控；把上一批的四条可选加固做掉。
- 非目标：不改 `onIncomingEventBatch` 的行为；不监控靠迭代器的遍历（同附录 C ③ 的已知盲区）；不改耗时比锁。
- 反目标：靠耗时比锁兜底「每批重建一次序号集合」（6 万事件时实测每批约 +0.1 ms、比值约 2 倍，它放得过）；在两个测试文件里各抄一份 spy；改黄金参照。

### D.2 设计与取舍

| 项 | 做法 | 放弃的做法与理由 |
|---|---|---|
| ① 四条断言加固 | `stream.store.test.ts`：「纯重复批」用例开头补一句 `epoch` 是数字的断言（它比代数的那一句自身不防 `undefined`），标题里的「processed 不变」改成「代数不变」；「reset 之后」用例由「变大」改成精确的「加一」，标题一起改；`with` 补做一次变异自证（只产证据，不改代码） | 无 |
| ② 行为锁：序号索引的重建计数 | `session.store.ts` 加模块级计数器 `eventSeqIndexBuilds`，只在「按数组内容建集合」的那个分支里加一；导出测试钩子 `__eventSeqIndexBuildsForTest(): number`（只增不减，`reset()` 不归零——与折叠的重建代数同一口径）。用例：两条新消息的第一批各建一次；同一数组的后续批次不建；数组被换掉后的第一批只给那条消息重建一次 | 只用方法监控——「每批重建」最常见的两种写法是 `new Set(list.map(...))` 与 `new Set(list)`，后者走迭代器，任何方法清单都看不到；计数才是直接判据 |
| ③ 方法锁：共用一个 spy | 把 `BIG_ARRAY_METHODS` 与 `bigArrayCallsDuring` 从 `stream.store.test.ts` 抽到测试辅助模块 `renderer/src/stores/big-array-calls.ts`（只被 `*.test.ts` 引用，应用打包够不着它——计划里有一步核对构建产物）；加一份「严清单」`BIG_ARRAY_METHODS_STRICT`（二十个方法加 `map` / `filter`）与可选的第三个参数 `methods`。`onIncomingEventBatch` 的窗口用严清单——这个窗口里没有快照，不存在「段数组的 `map` 是合法成本」 | 在 `session.store.test.ts` 里另抄一份 spy——方法清单两处会漂；把这条用例放进 `stream.store.test.ts`——被测的行为属于 `session.store`，放错文件 |
| 窗口的安排 | 数组第一次被遇到时必然要建一次索引（那里合法地用了 `map`），所以窗口排在这一次之后：先让索引建好，窗口里只监控「同一数组的后续一批」；阈值取 1，历史 40 条 | 无 |

### D.3 不变项

- `onIncomingEventBatch` 的行为不变：按 seq 去重、保持首次出现顺序、原地追加、每批换容器、空批不 `set`。
- `applyEventBatch` 的工作量锁口径不变：仍用二十个方法的清单，不含 `map` / `filter`。
- 四条加固只收紧断言，不改被测行为。

### D.4 门禁

同附录 C 的 C.4；另加一步：renderer 构建产物里不含 `big-array-calls`（测试辅助不进应用打包）。

## 附录 E：第三批合入后小项——锁的补全与测试辅助模块的约定（2026-12-26）

分支 `fix/stream-event-followups-3`（基线 `main@8c6c3621`——第二批合入、并把 `origin/main` 上的 alpha.106 打包提交并进来之后）。第二批终审与分诊留下的三类事项：① 三处可选的测试加固——行为锁的另一种变异没有实跑留证、「空批不换容器」没有锁、建索引那一批不在任何方法级窗口里（方法锁的标题也因此偏宽）；② 「测试辅助模块只被测试引用」只有注释与一次人工核对在守，而且这类文件（不是测试文件、只给测试用）在渲染层没有存放约定——此前只有 vitest `setupFiles` 引用的 `test-setup.ts` 一个；③ 终审分诊留下的两条一行加固（M1、M3）。**产品代码零改动**：全部是测试文件、一个测试辅助模块的改名与文档。

### E.1 目标 / 非目标 / 反目标

- 目标：把上列六项做掉；给「测试专用辅助模块」立一条可机械执行的约定——文件名后缀 `.testing.ts(x)` 加一道通用的源码读取型锁——写进 `AGENTS.md`「单元测试文件存放规范」。
- 非目标：不改产品代码；不改 vitest / tsconfig / ESLint 配置；不动 `test-setup.ts`（它是测试装置，不是辅助模块）；不做主进程侧与第三组候选（`<secrecy>` 剥离的增量维护、`isTerminal`、`detectNetBlocked`）。
- 反目标：为了过锁放宽既有断言；把 `*.testing.*` 加进 vitest 的 include（会被当成测试跑）或从 tsconfig 里排除（会失去类型检查）；给 `*.testing.*` 开 ESLint 豁免；把辅助模块搬进专门的目录（与「贴源」的既有规范相悖，且放在别处的辅助模块躲过按后缀的锁）；写死文件名的锁。

### E.2 设计与取舍

| 项 | 做法 | 放弃的做法与理由 |
|---|---|---|
| ① 行为锁的另一种变异留证 | 临时把建索引的分支改成每批都重建、且走迭代器（`if (seqs === undefined \|\| true) { seqs = new Set(Array.from(list, (x) => x.seq));`），跑 `session.store.test.ts`：预期行为锁红（期望 2、实际 4）、方法锁绿。只产证据（记进执行台账），不改代码 | 无 |
| ② 「空批不换容器」的锁 | `session.store.test.ts`「空 batch 是 no-op」用例：调用前记下 `eventsByMessage` 这个对象，调用后断言还是同一个对象（`.toBe`）；原有的条数断言保留；整分支终审后追加一句 `useSessionStore.getState()` 是同一个对象——盖住「空批不 `set`」（`set(() => ({}))` 这种写法容器不换、state 对象会换）。变异自证：删掉 `onIncomingEventBatch` 开头的早退 → 红 | 维持只比条数——早退删掉后容器被换成一个内容相同的新 Map，条数不变、zustand 照常通知订阅者，测试却绿 |
| ③ 建索引那一批的方法级监控 | `session.store.test.ts` 新增一条用例：让一个 40 条的数组第一次被遇到（建索引的那一批），用非严清单 `BIG_ARRAY_METHODS`（不含 `map` / `filter`）、阈值 1 监控，期望 `[]`；并用重建计数自证窗口确实盖住了建索引那一批——窗口内 `__eventSeqIndexBuildsForTest()` 恰好加一（那一批正是索引未命中、建索引的那一批）。原方法锁的标题改成「索引已建之后的批次里……」并注明首次建索引的那一批由另一条用例盖住（监控窗口与期望不动）。变异自证：建索引分支里加一行 `list.slice();` → 新用例红 | 用严清单盖这一批——建索引合法地用一次 `map`，会误报；用「严清单恰好记下 `['map']`」当自证——它钉的是「建索引用的是 `list.map`」这个实现细节，① 的变异（换成 `Array.from`）会让它误红，而重建计数与写法无关；维持现状——在建索引分支里夹带 `sort` 之类的整段调用没人抓。仍盖不住的：走迭代器的遍历（同 D.1 的已知盲区），由 ① 那把重建计数与耗时比锁兜底 |
| ④ 约定：测试专用辅助模块 | 定义：只被测试引用、自己不是测试文件的模块。规则：(a) 与使用它的代码同目录；(b) 文件名以 `.testing.ts` / `.testing.tsx` 结尾；(c) 不得被产品代码引用；(d) 文件头注明「测试专用」。`test-setup.ts` 不在此列。现有 `big-array-calls.ts` 改名为 `big-array-calls.testing.ts`（两处测试导入跟着改；模块内容不变，只改头注释里的路径） | 不加后缀——名字上看不出用途，锁只能写死文件名，每加一个辅助模块都要改锁；专门的目录 `renderer/src/testing/`——与贴源规范相悖，且放在别处的辅助模块躲过按后缀的锁；别的后缀候选（`.test-helper.ts` 容易被当成 `*.test.*`；`-testing-utils.ts` 没有现成惯例）。`.testing.ts` 是 Angular 生态的现成惯例，且不与 vitest 的 `*.test.{ts,tsx}` 收集规则相撞 |
| ⑤ 锁：只被测试引用 | 新用例文件 `renderer/src/testing-modules-lock.test.ts`（与 `retirement.test.ts` 同形）：扫 `renderer/src/**/*.{ts,tsx}`——(a) 任何非测试文件（既不是 `*.test.*` 也不是 `*.testing.*`）里不得有指向 `.testing` 模块的引用：静态 `import … from`、副作用 `import '…'`、`export … from`、动态 `import(…)`，说明符以 `.testing` 结尾（可带 `.ts` / `.tsx` / `.js` 扩展名）；(b) 匹配器的正反样本各一组（防扫描器空转）；(c) 至少扫到一个 `*.testing.*` 模块、且至少有一个别的测试文件引用这类模块（不计锁文件自己；「至少两个」自附录 F 起放宽——防「后缀规则没人用」靠前半句就够）。变异自证：在 `session.store.ts` 里临时加一行 `import './big-array-calls.testing';` → 红 | ESLint `no-restricted-imports`——要动根配置，且 lint 不在测试门禁里；只靠构建产物核对——只能证明当下这一次，不防回归（保留为门禁里的一次性核对） |
| ⑥ 顺手两条 | M1：`stream.store.test.ts`「纯重复批」用例在「代数是数字」那句后面加一句 `Number.isFinite`（`expect.any(Number)` 也接受 `NaN`）。M3：`session.store.test.ts`「reset（登出）之后…」用例读两次重建计数、断言跨 `reset()` 恰好加二（`reset` 前建一次、`reset` 后新数组再建一次）——`reset()` 若把计数归零，差值会是 1。各自变异自证 | 无 |
| 文档 | `AGENTS.md`「单元测试文件存放规范」表加一行（`renderer/src/**/*.testing.ts(x)`），裁定依据补一句；`docs/dev/testing.md`「新写测试要遵守的规则」加一条；指向现状的 `big-array-calls.ts` 引用改成新名字（`AGENTS.md` 架构关键点、本稿 §5 的 T6 行），历史记录（附录 C / D、前两批的计划与台账）不动 | 无 |

### E.3 不变项

- 产品代码零改动：`electron/` 与 `renderer/src` 下除测试文件、`*.testing.*` 模块外一行不动。
- 既有断言只增不减：② 保留条数断言；③ 原方法锁的监控窗口与期望不变，只改标题。
- `big-array-calls` 模块的内容不变（导出、清单、函数体），两个 store 测试对它的调用不变——只改导入说明符。
- vitest 收集到的测试文件只多一把锁（新文件），不因改名多出「被当成测试的辅助模块」。

### E.4 门禁

typecheck、lint（新文件与改名后的模块都在扫描面内）、renderer 全量——文件数 334 → 335（多一把锁，改名不改数），用例数按实际新增回填；electron 只跑直接引用渲染层聚合器的四个测试文件（本批不改主进程，也不改两个 workspace 共用的类型文件；全量沿用 `8c6c3621` 上的取数）。另加两步核对：renderer 构建产物里不含 `bigArrayCallsDuring`（改名后辅助模块仍不进应用打包）；`vitest run src/stores/big-array-calls.testing.ts` 找不到测试文件（后缀不被当成测试收集）。数字回填到 §8 与 `AGENTS.md`。

### E.5 整分支终审修复波（2026-12-26）

终审结论「可以合并」（0 严重 / 0 重要），八条次要项里合并前顺手做掉这些：

- **锁的根目录**：`testing-modules-lock.test.ts` 改用 `path.resolve(path.dirname(fileURLToPath(import.meta.url)))` 取根（原写法用正则切文件名，Windows 上会把整串剥空），第二条用例加一句钉住根（`toContain('testing-modules-lock.test.ts')`——根取错时先红）；样本补「`from` 换行的多行 import」与「注释里原样写了一句带引号的 import 也会命中」两条。
- **「空批」锁**：追加 `useSessionStore.getState()` 是同一个对象——盖住「空批不 `set`」。
- **措辞**：新用例的标题与注释写明 `map` / `filter` 与迭代器遍历不在监控内；`AGENTS.md` 的裁定依据写明锁把 `test-setup.ts` 算作非测试文件、项目概述与架构关键点两处写上「不触发 `set`」；`docs/dev/testing.md` 写明约定是渲染层的。
- 修复波之后在 `f06f914a` 上复跑：typecheck / lint 退 0；renderer 335 文件 / 5565 用例全绿。
- **留到以后的**（裁定记在执行台账）：锁在 `describe` 体里读盘——纯风格，两种读法在根目录出错时都会红；(c) 的「至少两个别的测试文件」门槛在排除锁文件自己之后恰好等于现状，下次动这把锁时改成 `>= 1`——已于附录 F 落地。

## 附录 F：第四批合入后小项——约定的收尾（2026-12-26）

分支 `fix/stream-event-followups-4`（基线 `main@9118c755`）。第三批终审与定点复审留下的三条后续项：① `renderer/src/retirement.test.ts` 的根目录还是旧写法（正则切文件名，Windows 上会把整串剥空），也没有钉住根；② `testing-modules-lock.test.ts` 的「至少两个引用方」门槛在排除锁文件自己之后恰好等于现状——辅助模块合法地收成一个引用方时会红；③ electron 侧的测试辅助模块（14 个，被 72 个测试文件、84 处 import 引用）没有约定也没有锁。**产品代码零改动**。

### F.1 目标 / 非目标 / 反目标

- 目标：① 改成可移植的取根并加一句钉住根；② 门槛改成「至少一个别的测试文件」（防「后缀规则没人用」靠「至少一个 `.testing` 模块」那半句就够）；③ 给 electron 的辅助模块立约——**位置即边界**：`electron/tests/` 下不以 `.test.ts` 结尾的 `.ts` 文件都是测试专用，与使用它的测试同目录、不要求后缀；加一道锁，从产品代码一侧把守——`electron/src` 下全部 `.ts` 文件不得 import 进 `tests/`，也不得引用 `vitest`。
- 非目标：不改 14 个辅助模块的名字、位置或内容；不给 electron 引入 `.testing.ts` 后缀；不改 vitest / tsconfig / ESLint 配置；不动 `tests/setup/` 下两个 `setupFiles`；不检查反方向（辅助模块引用产品代码是合法的）；不给 electron 的辅助模块再加「后缀锁」。
- 反目标：为了与渲染层「对称」给 electron 也上后缀——位置已是边界，后缀是重复的信号，还要改 84 处 import；把辅助模块集中搬进专门目录——与「子目录镜像 `src/` 结构」相悖；按文件名猜辅助模块（`*-fixture.ts`、`*-stubs.ts`、`fake-*`… 命名五花八门，猜不全）。

### F.2 设计与取舍

| 项 | 做法 | 放弃的做法与理由 |
|---|---|---|
| ① `retirement.test.ts` 取根 | `SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)))`；扫描入口传 `${SRC_ROOT}/`；「文件本体已删除」那组路径改用 `path.join(SRC_ROOT, rel)`；第一条用例加一句钉住根（扫到的相对路径里要有 `retirement.test.ts`）。变异自证：把入口临时改成 `${SRC_ROOT}/lib/` → 钉住根那一句红 | 只换取根、不钉根——根取错时整把锁静默全绿（第三批复审已指出） |
| ② 门槛 | `importers.length >= 1`；用例标题与 E.2 ⑤ (c) 的表述改成「至少一个别的测试文件」；E.5 的留后项加注「已于附录 F 落地」 | 维持两个——辅助模块合法地收成一个引用方时会被迫放宽门槛，最顺手的改法恰恰是放宽 |
| ③ 约定：位置即边界 | electron 以位置为边界：`electron/tests/` 下不以 `.test.ts` 结尾的 `.ts` 文件是测试专用辅助模块（夹具 / 桩 / 假实现，以及 `setupFiles` 引用的测试装置），与使用它的测试同目录、不要求后缀 | 方案 B（也用 `.testing.ts` 后缀）——14 个文件改名、84 处 import 跟着改，而位置已是边界；方案 C（专门目录 `tests/testing/`）——同样 84 处，且与镜像结构相悖。与渲染层不对称的理由：渲染层的辅助模块贴在产品源码旁边，只能靠后缀区分 |
| ④ 锁：从产品代码一侧把守 | 新用例文件 `electron/tests/testing-boundary-lock.test.ts`（照既有 electron 源码锁的写法：`path.resolve(__dirname, …)` 取根、`fs.readdirSync(dir, { withFileTypes: true })` 递归）——(a) 匹配器：静态 import（含不带 `from` 的副作用 import）、动态 `import(…)`、`require(…)` 三种形态取说明符，带正反样本；(b) 判据：相对说明符按所在文件目录解析后落在 `tests/` 下才算（`path.relative` 的结果不以 `..` 开头），包名、指向 `src` 的、名字像 tests 的兄弟目录都不算，带样本；(c) 自检：根取对了（`electron/src` 下扫到 `main/index.ts` 与两层深的 `main/agent/runtime-entry.ts`）、`tests/` 下至少 10 个辅助模块且其中有 `agent/fake-llm-sse.ts`（附录 G 补齐：多钉一个 `main/oauth/protocol/authorize.ts`；`.js` / `.cjs` 夹具脚本同理；相对路径字符串字面量解析后落进 `tests/` 同禁——覆盖 `fork` / `spawn` 等形态）；(d) 断言：`electron/src` 下全部 `.ts` 零说明符落进 `tests/`、零引用 `vitest`（含 `vitest/…`）。变异自证：产品文件里临时加一行 import 进 `tests/` → 红；再加一行 `from 'vitest'` → 红 | 只锁 import 进 `tests/`、不锁 `vitest`——产品代码可以绕开辅助模块直接引用测试框架，「测试专用模块不得进产品代码」少一半（负责人同意一起锁）；按文件名猜辅助模块再锁「不得被产品引用」——命名五花八门猜不全，从产品一侧按解析结果判不依赖命名 |
| 文档 | `AGENTS.md` 规范表 electron 行补规则与强制机制、裁定依据写明不对称的理由、项目概述加第四批条目、架构关键点的约定句补 electron 半边；`docs/dev/testing.md` 加一条；设计稿 E.2 ⑤ (c) 与 E.5 留后项加注、§8 加门禁；计划与文末「执行期核对」 | 无 |

### F.3 不变项

- 产品代码零改动：`electron/src` 与 `renderer/src` 下除测试文件外一行不动。
- 14 个 electron 辅助模块的名字、位置、内容不变；84 处 import 不变。
- `retirement.test.ts` 的判据（四个退役模块名、两种引用形态、「文件本体已删除」清单）不变；`testing-modules-lock.test.ts` 的匹配器与前两句自检不变。

### F.4 门禁

typecheck、lint（electron 的 lint 只扫 `src/`，新测试文件另做一次手工 eslint）；renderer 全量（文件数与用例数不变：335 / 5565——只加断言）；electron 跑新锁文件一遍与全量一遍（新增 1 个测试文件 4 条用例）。数字回填到 §8 与 `AGENTS.md`。

## 附录 G：第五批——13 条候选一次过清理与生产端聚合快照（2026-12-27）

分支 `fix/stream-event-followups-5`（基线 `main@5dc33686`，alpha.107）。第四批收尾时还开着的 13 条候选一次处理完：6 条测试锁边角、2 条文档措辞、1 条提交 scope 约定、4 条主修复留下的后续项。其中第 13 条「打开含巨型消息的会话仍一次拉回全部事件」是设计 §7 的后续项——负责人选定方案 A，本批按「生产端提供可续流的聚合快照，中途打开只取快照、不取原始事件」落地（新增线协议字段与一条展开懒拉 IPC 通道）。

### G.1 目标 / 非目标 / 反目标

- 目标：
  - 测试锁边角 6 条：electron 测试边界锁补 `require.resolve`、以 `..` 开头的目录名、`@vitest/`、深度 3–4 的文件钉点、`fork` / `spawn` 等以相对路径字符串字面量指向 `tests/` 的形态；渲染层辅助模块锁把读盘从 `describe` 体内移到用例里惰性读。
  - 文档措辞 2 条：设计稿 F.1「任何文件」改准、F.2 ④ (c) 与锁文件头补 `.js` / `.cjs` 夹具脚本半句；`AGENTS.md` 架构关键点的约定句补同一半句。
  - 提交 scope 约定 1 条：两个 workspace 的测试提交统一写 `test(renderer)` / `test(electron)`，记进 `docs/dev/testing.md`。
  - 主修复遗留 3 条：`<secrecy>` 剥离改增量状态机；主进程 `isTerminal` 改为按最终状态判定；断网检测在一次性标志置位后不再扫描、tag 只在 `exit_code` / `sandbox` 头部匹配。
  - 第 13 条（方案 A）：`session:getMessages` / `session:loadOlder` 对单消息事件数超过 `FULL_EVENTS_PER_MESSAGE_CAP`（2000）的「巨型消息」只发 `streamSnapshots`、不发 `eventsByMessage`；主进程镜像聚合器产出可续流快照；渲染层原样导入后既能显示、也能继续吃实时批次；展开 thinking / 工具结果经新通道 `session:getMessageEvents` 按需懒拉该消息的 wire 事件后走既有展开路径。
- 非目标：
  - 不把聚合快照落库（不加迁移、不新增持久化表——设计 §7 的「以段为持久化单位」仍在后续）；流式巨型消息构建快照时主进程仍要读一次 DB 原始事件并压缩。
  - 不改非巨型消息的 wire 形态（`eventsByMessage` 照旧；`buildEventsByMessage` 的既有行为与测试契约不变）。
  - 不改压缩快照算法（`event-compaction.ts` 零改动）、不改 wire 截断预算（thinking 2000 / 工具结果 800）、不改 `eventsByMessage` 在 `session.store` 的存法、不改远端复制语义。
  - 不把「渲染层产品代码 import `*.test.*` / `test-setup.ts` / `import type`」纳入锁（第四批已裁定范围外）。
  - 不改 UI 布局 / 视觉（展开按钮与样式不变，只换数据来源）。
- 反目标：
  - 快照与渲染层各写一套聚合语义——主进程状态必须能被渲染层既有折叠原样导入、续推与重聚合逐字段相等；不得另起一个「只供显示」的精简聚合。
  - 巨型消息快照在 `eventsByMessage` 里也留一份（两份同时出现）；
  - 快照水合后直接丢掉先到的实时批次（必须按 `coveredThroughSeq` 合并尾部）；
  - 用「丢失首条前的事件」的日志重建（快照基线模式下日志只有尾部事件，任何回退重建都必须先有完整事件——守卫不让这种情形发生）；
  - 快照改写 `electron/src` 与 `renderer/src` 的导入环基线（新模块不进任何环）；
  - 给 `<secrecy>` 增量剥离留「按全文重跑」的后备路径；
  - 把断网检测改到历史回放里（`hydrateFromEvents` / 快照水合也不检测，原语义不变）。

### G.2 设计与取舍

| 项 | 做法 | 放弃的做法与理由 |
|---|---|---|
| ① electron 锁 `require.resolve` | `SPECIFIER_RE` 的 `require` 一支扩成 `\brequire\s*(?:\.\s*resolve\s*)?\(\s*`；匹配器样本补 `require.resolve('../../tests/agent/fake-llm-sse')`；盲区注释删掉 `require.resolve` | 不改——`require.resolve` 是真实可解析进 `tests/` 的形态 |
| ② electron 锁 `..` 开头目录名 | `resolvesIntoTests` 改为 `rel === '' || (!(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)))`；判据样本补 `../../tests/..helpers/a` → true | 维持 `!rel.startsWith('..')`——`tests/` 下名字以 `..` 开头的目录会被错当外部 |
| ③ electron 锁 `@vitest/` | 抽 `isVitestRef(specifier)`：`vitest` / `vitest/…` / `@vitest/…`；样本正反各一；全量扫描判据改调它 | 不判——仓库依赖今天用不到，但判据不应依赖包布局；成本一行 |
| ④ electron 锁更深钉点 | 自检再多钉一个深度 3–4 的真实文件（`main/oauth/protocol/authorize.ts`，两层深的 `main/agent/runtime-entry.ts` 保留） | 只钉两层——递归在三四层失效时扫不到却全绿；多钉一处即够（不为 172 个文件全列清单） |
| ⑤ 渲染层锁读盘时机 | `testing-modules-lock.test.ts` 的 `collectSourceFiles` / `readFileSync` 从 `describe` 体移进一个惰性加载函数（首次调用缓存），三条 `it` 里取用；断言与样本一字不动 | 留在 `describe` 体——三把先例都在 `it` 里惰性读，收集阶段读盘会报成收集失败 |
| ⑥ electron 锁 fork/spawn 路径字面量 | 新匹配器 `RELATIVE_PATH_LITERAL_RE = /['"](\.\.?\/[^'"\n]*)['"]/g`，把相对路径字符串字面量按所在文件目录解析，落进 `tests/` 即违规（覆盖 `fork(...)` / `spawn(...)` / `path.join(...)` 等字符串传路径形态）；样本正反各几行，全量扫描断言 offenders 为空；注释里带引号的相对路径也会命中（方向安全，已知） | 只匹配 `fork(` / `spawn(` 调用——括号嵌套（`fork(path.join(...))`）正则切不准；按字面量扫更广且现有 `electron/src` 零命中（实查过） |
| ⑦ 文档措辞两处 | 设计稿 F.1「`electron/src` 的任何文件」→「`electron/src` 下全部 `.ts` 文件」；F.2 ④ (c) / 锁文件头 / `AGENTS.md` 架构关键点约定句补「`.js` / `.cjs` 夹具脚本同理」与路径字面量扫描；`docs/dev/testing.md` 加提交 scope 约定一条（`test(renderer)` / `test(electron)`） | 只改代码不改文档——读者会把锁当成比实际更宽或更窄 |
| ⑧ `<secrecy>` 增量剥离 | `renderer/src/lib/text-hygiene.ts` 新增 `HiddenContextStripper`（流式状态机：外部态持有 ≤8 字符的待定后缀识别 9 字符开标签 `<secrecy>`；内部态持有 ≤9 字符尾串识别 10 字符闭标签 `</secrecy>`——窗口按「标签长度 − 1」的最长真前缀推，含 `</secrecy` + `>` 跨批切开这一刀；`append(delta)` O(delta)，`value()` 返回当前剥离结果；语义与 `stripHiddenContext(全文)` 逐字符等价）。聚合器的段 `meta` 与平铺 `text` 首次检测到开标签时用当前全文构造 stripper，其后只 `append`；`stripped` / 平铺结果缓存清空改由 append 失效；`projectSegment` / `snapshot()` 读缓存。等价锁：随机片段（完整标签、被切开的 `<sec` / `cy>` / `</secrecy` / `</secrecy`+`>` 片段、多块、未闭合尾段、嵌套、杂散闭标签）差分对照 `stripHiddenContext(拼接全文)`；聚合器随机差分既有黄金参照照跑；工作锁：含标签追加多批后快照不再调用 `stripHiddenContext` | 每次快照重跑全文正则（已知成本随正文增长，800 万字符约 5ms）；靠「按 Δ 做正则替换」——跨增量边界的标签与状态需要状态机，不能用无状态正则 |
| ⑨ 主进程 `isTerminal` | `event-projection.ts` 的 `isTerminal(events)` 改为扫到末尾的最终状态：`status_change` / `final` 的合法状态覆盖（`final` 无 `status` 按 `done`；其他未知状态忽略，与 renderer aggregateEvents 收敛口径一致），只有最终状态 ∈ {done, failed, aborted} 才返回 true。`truncateThinkingForWire` 与 `truncateToolResultsForWire` 自动受益 | 遇第一个终态即返回（当前实现）——恢复续流（旧 final 之后 `status_change=streaming`、后续又有新事件）的流式消息一被历史加载就截断 thinking / 工具结果并带 marker |
| ⑩ 断网检测扫描 | `detectNetBlocked` 的 tag 判定改成锚定头部：`^exit_code: [^\n]*\n\nsandbox: (?:seatbelt|bwrap)\/net-off`（与 shell 工具「tag 紧跟 exit_code 行」的生产契约绑定，不再对整段巨型输出跑找不到匹配的正则）；`applyEventBatch` 用 `(set, get)`，`netBlockedSeen` 已为真时跳过整批扫描 | 只加 `includes` 预筛——对 net-on 的巨型输出仍是 O(全文)；不跳过已置位批次——一次性标志每 app 运行至多置一次，置位后再扫无意义 |
| ⑪ 提交 scope | 新提交测试一律 `test(renderer)` / `test(electron)`；`docs/dev/testing.md` 记一句 | 继续 `test(stream)`——第四批终审记为不一致项，统一到 workspace 口径 |

#### G.2.13 生产端聚合快照（第 13 条，方案 A）

**协议（两端成对改，`momo-boundary-rules`）**

- `session:getMessages` 与 `session:loadOlder` 的返回新增**可选** `streamSnapshots?: Record<string, StreamSnapshot>`（空对象时省略该 key，旧消费者不受影响）。对「巨型消息」（该消息原始事件数 > `perMessageCap`，缺省 `FULL_EVENTS_PER_MESSAGE_CAP` = 2000；**流式与终态一视同仁**）：
  - `eventsByMessage` 中**没有**该消息的 key；
  - `streamSnapshots[messageId]` 给快照；两者互斥（契约锁）。
  - 非巨型消息照旧走 `eventsByMessage`（最近窗口全量 / 更早终态压缩快照 / 流式全量——旧行为）。
- `StreamSnapshot` 形状（声明镜像：主进程 `electron/src/main/im/stream-snapshot.ts` 与 `renderer/src/ipc/types.d.ts`，preload 三处对齐）：
  - `coveredThroughSeq: number` ——快照覆盖到的消息**原始事件最大真实 seq**（不含合成标记；终态快照不取压缩事件的游程锚点、流式快照压缩前取最大值；由 `events-repo` 的 `MAX(seq)` 分组查询给出）；续流去重与快进判据的基线，也是「旧日志里 ≤ 它的事件已被快照覆盖」的判据。
  - `firstCreatedAt: number | null` ——该消息第一条事件 `createdAt`（`startedAt` 用；无事件 null）。
  - `state: StreamSnapshotState` ——可直接导入渲染层折叠的内部状态，全部 JSON 可序列化（Map 用 `[key, value][]` 数组）：
    - 标量 / 聚合字段：`thinking`、`text`、`status`、`streamError?`、`thinkingTruncated`、`thinkingFullChars?`、`todos`、`thinkingPlaceholder`；
    - 内部配对表：`toolStarts`、`toolResults`、`dispatchStarts`、`dispatchStatuses`；
    - 段与时间线：`segs`（**原始未剥离**正文的 `StreamSegment[]`，与折叠内部同形）、`timeline`、`markers`、`realMonotonic`、`markersMonotonic`、`processedCount`。
    - **不传**派生元数据：`meta` 的 `hasHiddenTag` / `tail` / `exposed` / `stripped` / stripper、平铺正文的同类状态，由渲染层导入时从原始文本重建（`hasHiddenTag = text.includes('<secrecy>')`、`tail = 末 8 字符`、有标签则 `new HiddenContextStripper(text)`；`exposed = false`）。
- 新 IPC `session:getMessageEvents(messageId): { events: MessageEventRow[] }`（仅展开路径调用）：返回该消息按**旧事件路径**裁出的 wire 事件（终态巨型走压缩快照 + 截断；非巨型照旧；`buildEventsByMessage([message], { fullRecentCount: 1 })` 结果里该消息的 events）。参数非字符串抛错；消息不存在抛中文错误。preload 与 `types.d.ts` 同步加方法。
- 新增 `session:getMessages` / `loadOlder` 返回类型的 `streamSnapshots` 字段与 `getMessageEvents` 方法都落进 `renderer/src/ipc/types.d.ts` 的 `SessionApiSurface`；preload 的 `api` 按 `ApiSurface` 类型检查，两端一起 typecheck。

**主进程镜像聚合器（`electron/src/main/im/stream-snapshot.ts`）**

- 导出 `buildStreamSnapshotState(events: MessageEventRow[]): StreamSnapshotState`：把给定事件流逐条按渲染层 `StreamAggregatorImpl.push` 的**同一语义**折成原始状态（raw 正文、不剥离 secrecy、不收敛终态——收敛与剥离是渲染层 `snapshot()` 的投影）。必须覆盖：thinking/thinking_delta（含 `mirror` 占位分支与 legacy `thinking` 忽略）、text_delta、tool_call_start（含 `isDispatch` 分流）、tool_call_result（含 `subStatus` 派发回执、`truncated/fullLength` 透传）、todo_update、dispatch_start、dispatch_result、segment_boundary、thinking_truncated、status_change、final（含旧形状无 status 兜底、`budget_exhausted` → awaiting_renewal）、以及合成标记序号判定（用主进程既有 `THINKING_TRUNCATED_SEQ`，不写字面量）。
- 模块只依赖 `events-repo` 的类型、`event-projection` 的常量与主进程 `TodoItem` 类型（叶子化，不 import `hub/index` / `router-bootstrap` 等重模块，确保导入环不新增成员）。
- 契约锁（electron 测试可 import 渲染层——先例 `event-compaction.test.ts`）：用同一份事件集（含全事件类型、畸形 payload、secrecy 被切开的增量——含开标签与 `</secrecy` + `>` 闭标签两种切法、镜像占位、合成标记、多条派发、截断标志），断言
  1. `createStreamAggregatorFromState(buildStreamSnapshotState(events)).snapshot()` 与 `createStreamAggregator()` 逐条 push 后的 `snapshot()` **整对象深相等**（含 `events` 时间线）；
  2. JSON 往返（`JSON.parse(JSON.stringify(state))`）后导入仍深相等（无 undefined/Map 漏网）；
  3. **可续流**：`fromState(buildState(prefix))` 再 push suffix，与一次 push `prefix+suffix` 的 snapshot 深相等；
  4. **压缩等价**（流式巨型所用形态）：`fromState(buildState(compactEventDeltas(prefix)))` 再 push suffix，与一次 push `prefix+suffix` 在渲染消费字段（thinking/text/status/error/toolCalls/dispatches/todos/segments/thinkingTruncated/thinkingFullChars/hasThinkingPlaceholder）逐项相等——沿用 `event-compaction.test.ts` 的口径（不比较 `events` 时间线：压缩后 seq 是游程锚点）。

**主进程事件裁剪（`events-pruning.ts` + `session.ipc.handlers.ts` + preload）**

- 既有 `buildEventsByMessage(messages, opts)` **行为与签名不变**（强制事件路径；既有测试零改动）。新增 `buildWireEventsAndSnapshots(messages, opts): Promise<{ eventsByMessage; streamSnapshots }>`：`countEventsByMessage` 覆盖全部消息（不只最近窗口），超过 `perMessageCap` 的进 `snapshotIds`（不论流式 / 终态）；其余消息分类同旧规则。
  - 终态快照：复用 `backfillCompactSnapshots`（分片让出）取压缩事件 → 过 `projectEventsForWire` → `truncateThinkingForWire` → `truncateToolResultsForWire` → `compactEventDeltas`（幂等）→ `buildStreamSnapshotState`；`coveredThroughSeq` = **压缩前**该消息在 `message_events` 的原始最大真实 seq（`MAX(seq)` 分组查询——压缩事件的游程锚点不取；否则「消息从普通长成巨型」或末段是 delta 游程时，旧日志里锚点之后已被快照覆盖的事件会被误当尾部重放、正文 / thinking 重复）；`firstCreatedAt = events[0]?.createdAt ?? null`（压缩不改变首事件 createdAt）。
  - 流式快照：`listEventsForMessages` 取原始事件 → 同一投影/截断管线（`isTerminal` 修好后恢复续流的流式不截断；若事件最终状态为终态则按终态截断，与旧路径一致）→ **压缩** `compactEventDeltas` → `buildStreamSnapshotState`；`coveredThroughSeq` = **压缩前**原始 wire 事件真实事件最大 seq（不是压缩锚点）；`firstCreatedAt` 同。
  - 输出里 `streamSnapshots` 只在非空时有意义；`eventsByMessage` 省略快照消息 key；零事件消息照旧省略。`buildWireEventsAndSnapshots` 的测试须带「末尾是 delta 游程（最后一个原始事件被游程锚点取代）」的终态巨型样本，断言快照的 `coveredThroughSeq` 等于原始最大真实 seq（不是游程锚点 seq）、且 `hydrateFromSnapshot` 不重放已被快照覆盖的事件。
- `withEvents`（`session.ipc.handlers.ts` 内）改为调 `buildWireEventsAndSnapshots`，返回 `{ messages, eventsByMessage, ...(有快照 ? { streamSnapshots } : {}) }`；`session:getMessages` 与 `session:loadOlder` 同享。`session:getMessageEvents` handler：校验 `messageId` 为字符串、`getMessage(messageId)` 存在（不存在抛「消息不存在：<id>」），调 `buildEventsByMessage([message], { fullRecentCount: 1 })` 返回 `{ events: eventsByMessage[messageId] ?? [] }`。
- preload 加 `getMessageEvents(messageId)`；`ipc/types.d.ts` 的 `SessionApiSurface.getMessages` / `loadOlder` 返回类型加 `streamSnapshots?: Record<string, StreamSnapshot>`，`getMessageEvents` 声明，并加 `StreamSnapshot` / `StreamSnapshotState` / `StreamSnapshotSegment` 的本地声明（types.d.ts 不 import renderer 其他源码——既有约束）。

**渲染层（`stream-aggregator.ts` + `stream.store.ts` + `session.store.ts` + 两个展开组件）**

- `stream-aggregator.ts` 新导出 `createStreamAggregatorFromState(state: StreamAggregatorState): StreamAggregator`（类型与 `types.d.ts` 的 `StreamSnapshotState` 结构一致）：把状态原样装回 `StreamAggregatorImpl`（Maps 重建、段元数据从原始文本重建——带 secrecy 标签的段/平铺正文构造增量 stripper）；之后 `push` / `snapshot` 与从头折叠完全一致，`size`/`processed` = `processedCount`。
- `stream.store.ts`：
  - 模块级 `snapshotBases: Map<messageId, { baseSize: number; lastRealSeq: number; startedAt: number }>`（与 `eventLogByMessage` / `aggregators` 同生命周期）；`fallbackBodyByMessage: Map<messageId, string | undefined>` 记录水合时的正文回退（`hydrateFromEvents` 与 `hydrateFromSnapshot` 在传入 `fallbackBody !== undefined` 时写入；`hydrateFromEvents` 缺省 `fallbackBody` 时取用该表里已存值——展开懒拉重建时 ToolCallChip 不传 fallback 也能保住正文回退）。
  - 新 action `hydrateFromSnapshot(messageId, snapshot, fallbackBody?)`：构造折叠 → 保留先到的尾部（`eventLogByMessage` 既有事件里真实事件且 `seq > coveredThroughSeq`，按 seq 升序去重）→ 逐条 push 尾部进折叠 → `eventLogByMessage.set(messageId, tail)`、`aggregators.set`（登记 `builtEpochs` 代数）、`snapshotBases.set(messageId, { baseSize: snapshot.state.processedCount, lastRealSeq: tail 最后 seq 或 coveredThroughSeq, startedAt: snapshot.firstCreatedAt ?? Date.now() })` → `set` 写 stream（与 `hydrateFromEvents` 同款 fallback 逻辑、`lastEventAt` 保留既有值）。不触发断网检测。
  - `applyEventBatch`：`create` 改 `(set, get)`；断网检测见 ⑩。分组后每条消息：
    - 若 `snapshotBases.has(msgId) && aggregators.get(msgId)`：快照基线分支——批内真实事件里 `seq > lastRealSeq` 的才收（≤ 已覆盖的视为重复丢弃；同 seq 首见胜出），按 seq 升序 push 进尾部日志与折叠并更新 `lastRealSeq`；`active = agg`；`startedAt` 用 `snapshotBases` 记的值（不用尾部首事件）。维护不变量 `agg.size === baseSize + log.length`（尾部日志只存快照之后事件）。
    - 其余照旧走既有快路径 / 回退（`canAppendIncrementally` 等一行不改）。
  - `hydrateFromEvents`：`snapshotBases.delete(messageId)`（完整事件权威覆盖快照基线），其余逻辑不变；`expandThinking` / `expandToolResults` 在 `snapshotBases.has(messageId)` 时早退（尚未懒拉原始事件，防用尾部日志重聚合；组件先懒拉再调）。`reset()` 清 `snapshotBases` 与 `fallbackBodyByMessage`。导出模块函数 `isSnapshotHydrated(messageId): boolean` 供组件判断。
  - `hydrateFromEvents` 的 body 回退：`const effectiveFallback = fallbackBody ?? fallbackBodyByMessage.get(messageId)`，`fallbackBody !== undefined` 时记入表（既有调用传 fallback 的行为不变）。
- `session.store.ts`：`selectSession` / `loadOlder` / `reloadMessages` 三处把响应里的 `streamSnapshots ?? {}` 逐个调 `hydrateFromSnapshot(msgId, snap, bodyById.get(msgId))`；`eventsByMessage` 新表不写快照消息；`reloadMessages` 对 `streamSnapshots` 的 msgId 从 `evMap` 删除旧条目（消息从普通变巨型时不留陈旧事件表）。其余 store 逻辑不动。
- 展开组件：
  - `ThinkingSection.loadFullThinking`：先取 `getMessageThinking`；若 `isSnapshotHydrated(messageId)` → `const { events } = await ipc.session.getMessageEvents(messageId)` → `hydrateFromEvents(messageId, events, fallbackBody)` → 再 `expandThinking(messageId, runs, fallbackBody)`。失败落既有 `fetchError` 重试。
  - `ToolCallChip.loadFullResults`：同理，`isSnapshotHydrated` 时取 `getMessageEvents` → `hydrateFromEvents(messageId, events)`（用表里存的 fallback）→ `expandToolResults(messageId, results)`。
  - 快照消息没有折叠日志时点展开先懒拉；非快照消息行为一字不变。

**边界与竞态（写进测试）**

- 实时批次先于快照响应到达：`hydrateFromSnapshot` 的尾部重放把它补进快照基底（快照未覆盖 `seq > coveredThroughSeq`）；结果等于一次折完全部。尾部重放里合成标记丢弃（快照状态已含自己的时间线标记）。
- 快照响应先到、同一批的旧事件（≤ covered）后到：`applyEventBatch` 丢掉已覆盖项不重复计入；不含新事件时不改显示。
- `reloadMessages` 再次拿快照：新快照替换旧基底、仍保留旧尾部里未被新快照覆盖的事件；**消息从「普通事件路径」长成巨型后重载**——旧日志里快照游程锚点之后、但 ≤ `coveredThroughSeq`（原始 MAX(seq)）的事件不得被误当尾部重放（否则正文重复）；`hydrateFromEvents`（非快照路径）清掉旧快照基底。
- 快照消息的 `eventsByMessage` 绝不出现（互斥）；`streamSnapshots` 只为超阈值消息出现；`buildEventsByMessage` 旧语义一格不动。
- 压缩等价口径只承诺渲染消费字段（`events` 时间线在流式巨型快照里是压缩锚点序——生产上无消费者，沿用既有 `event-compaction` 契约口径并写进设计已知限制）。
- 已知限制：流式巨型消息建快照仍需主进程读一次 DB 原始事件并压缩（没有持久化段快照表）；`session:getMessageEvents` 对恢复续流中的流式巨型消息会走旧事件路径（量大，但只有出现截断标志、用户点展开时才触发；流式快照本就不截断，正常不触发）；终态快照 `coveredThroughSeq` 取 `Math.max(同步段 MAX(seq), wire 最大真实 seq)`，在「压缩快照新鲜但不含新事件」的病理窗口下可能高于实际折叠覆盖（与改前压缩快照陈旧性同族残余；事件写者都先抬 `updated_at` / 翻 status，现路径不可达）。

### G.3 不变项

- 实时显示与重启后显示完全一致：渲染层折叠仍是唯一聚合真相源；快照状态导入后续推、重聚合、实时批次继续增量折叠与从头折叠逐字段相等（契约锁见 G.2.13）。
- `buildEventsByMessage` 的既有签名、行为与测试（`events-pruning.test.ts` 现有用例）零改动；`event-compaction.ts`、`export-aggregator.ts` 零改动。
- wire 截断预算、`THINKING_TRUNCATED_SEQ`（两侧同步锁）、`<secrecy>` 可见面投影语义（事件库原文保真、UI 投影剥离）不变。
- 断网检测的既有双条件与豁免（仅实时批次、仅 `tool_call_result`、`mirror` 豁免、`reset()` 不清标志）不变。
- 存储侧零迁移；`electron/dist` 的静态导入环基线不新增成员/环内边；真实库只读核对前后一致。
- 提交 scope 本批起统一 `test(renderer)` / `test(electron)`。

### G.4 门禁与验收

- 每任务小门禁 + 变异自证（改坏实现 → 对应锁定用例逐条点名红 → 恢复后复跑全绿；记录在实现者报告与控制者核实里）。
- 全量门禁（收尾时、先重建 `electron/dist` 与 `renderer/dist`、两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；renderer 全量；electron 全量（已知环境失败 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…` 单列；已知计时偶红单跑判别）；新测试文件手工 eslint 0；导入环静态口径四个既有环成员不变、新模块不入环；真实库 `immutable` 只读核对一致；无孤儿 worker。
- 消费面矩阵 `.omo/feature-matrices/2026-12-27-stream-snapshot-and-followups.md`（W1–W5：技能无新入口，但数据通路新增 `streamSnapshots` / `hydrateFromSnapshot` / `getMessageEvents` / `createStreamAggregatorFromState`，按「会话首载 / 翻页 / 重载 / 实时续流 / 展开 thinking / 展开工具结果 / 非巨型消息 / 零事件消息 / 存量旧消息 / 远端镜像 / 重置登出」逐面裁定并回填证据）。
- 门禁结果（2026-12-27，在 `429e2cb3` 上取数，先重建 dist、两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；renderer `338` 文件 / `5712` 用例全绿；electron `847` 文件 / `10663` 用例〔`843` 文件 / `10642` 用例通过、1 文件 / 1 用例失败 = 已知环境失败（`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`，深路径 worktree 里 stderr 摘要截断在 `bad opti`）、`3` 文件 / `20` 用例平台条件跳过〕；导入环 仍是 4 个既有环 38 / 8 / 3 / 2 个成员（成员与环内边与基线一致、`stream-snapshot` 不在任何环里；`--watch electron/src/main/im/stream-snapshot.ts` 退出 0；`tests/scripts/import-cycle-lock.test.ts` 18/18 通过）；真实库只读核对前后一致（`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1'` 前后均 2 个工作空间、`SELECT name FROM workspaces` 哈希 `5d186dabfc7fdb35`、文件 SHA-256 `a329889b6522494c45a3c3cd30dd1036a9ee8b042bdd9ac53ea4ceae6ed18644`；较 12-25 基线多出的 `sculta` 由运行中的负责人 dev 实例写入〔目录 `AiProject/sculta`、created_at `2026-12-25 14:24:30` UTC〕，本批首次只读核对即已存在、门禁前后未变）；无孤儿 worker。
- 待负责人：Windows 真机验收（主批事项；本批新增路径可重点看展开与续流）、推送决定、alibaba 套餐状态。

### G.5 实施期修订（2026-12-27）

- 评审模型：Task 1–4 评审时 `zhipuai-coding-plan` 套餐撞 5 小时上限，临时用 `commandcode/zai-org/GLM-5.3`；负责人指示后 Task 5 起评审与整分支终审回到 `zhipuai-coding-plan/glm-5.4`（Ruling T1-R2 / T5-R0）。
- Task 1：计划测试夹具笔误——`'续写</secrecy>还在'` 的「续写」在闭标签前应隐藏，第二批 delta 改为 `'</secrecy>续写还在'` 保留期望字面量（T1-R1）；尾窗常量由标签长度推导（开 8 / 闭 9）。
- Task 4：计划变异⑤「删掉钉点断言不会红」，改用等价形态（递归限深 / 临时挪走 `authorize.ts`）自证（T4-R1）；渲染层锁第一条匹配器 `it` 不调 `loadSources()`（更惰性，无未使用变量）；`RELATIVE_PATH_LITERAL_RE` 对含 `${}` 的模板串会按静态前缀命中（保守正确，报告措辞已记；变量段才指向 tests 的拼接路径是已知盲区）。
- Task 5：修复轮 1 补上「不做终态收敛」与「终态前缀 + `status_change streaming` 续流」锁（契约 1 原始状态断言、契约 3 新用例、M4 收敛变异红 2 条），契约锁 9 → 10 条；`dispatchStatuses` 用与渲染层一致的 inline 联合。
- Task 6：`coveredThroughSeq` 读序修订（T6-R1）——初版 `maxSeqs.get(id) ?? maxRealSeq(wire)` 在「让出事件循环后再读原始事件 / 压缩快照」次序下有缺口；改为删除开头早读全局 `maxSeqs`，流式取后读 `rawEvents` 的 `maxRealSeq`，终态在分片同步段紧贴 `backfillCompactSnapshots` 取 `chunkMax = maxEventSeqByMessage(chunk)` 再 `Math.max(chunkMax, maxRealSeq(wire))`；补 2 条陈旧 `MAX` 读序锁（`max 3` + 原始 `seq 0..5` → `coveredThroughSeq === 5`）。
- Task 6：`buildWireEventsAndSnapshots` 的 `withEvents` 只在 `streamSnapshots` 非空时带 key（非巨型旧 `toEqual` 契约不动）；`maxEventSeqByMessage` 只对终态分片查询。
- Task 7：畸形 `snapshot.state` 在 `hydrateFromSnapshot` 构造期 `try/catch` + 轻量形状校验（`console.warn` 后 return，不建快照基线、不抛、不设 stream state → 回退静态气泡）——Task 5 遗留 Minor 归口；错误路径用例覆盖四份畸形夹具。
- Task 7：`hydrateFromSnapshot` 的 `startedAt` 用单次计算值（`snapshot.firstCreatedAt ?? Date.now()`），比计划「两处 `?? Date.now()`」更严格。
- 延后 Minor（不阻塞合并，终审分诊）：Task 1 3 条（`value()` 的 `pending` 空串短路 / 文件头 electron 镜像注记 / `DELTA_PIECES` 无闭标签两半）；Task 2 3 条（doneThenWeird 强度 / 旧形状恢复续流 / 冗余断言）；Task 3 2 条（报告 RED 引文数字只影响报告 / spy 零调用断言脆性）；Task 4 3 条（报告模板串叙述 / 第一条 it 不读盘 / 标题滞后）；Task 5 5 条（双向类型锁 / 契约 4 `toEqual` / 畸形 state → Task 7 已兜底 / 续流缺 mirror / 修复轮注释查 toolCalls 非 segments 与 `:199` toEqual）；Task 6 9 条（注释顺序 / 文件头与 cap 注释 / 终态缺 id 空 state 建议 continue / 窗口锁 / types 同步锁 / 测试类型 import / 查全部 ids 已随 T6-R1 收窄 / 畸形 state 指针已归 Task 7 / `events-repo` 注释措辞）；Task 7 6 条（`startedAt` 锁 / `coveredThroughSeq` 有限数校验 / 空 events 早退顺序 / `baseSize` 只写不读 / fallback 表生命周期 / 夹具 messageId 参数化）。详见台账。
