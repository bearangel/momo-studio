# 用户插话回应义务（监督控制）设计

- 日期：2026-12-16
- 状态：已批准（负责人 2026-12-16），待实施；计划 `docs/plans/2026-12-16-user-interjection-response.md`
- 上游：`docs/specs/2026-09-08-session-lane-steer-design.md` §5.4「steer 未消费边界」（**被本设计取代**，实施时就地加注）；`docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md` §6.8 INV-6「回执未读不收工」（本设计是它在用户插话上的同构扩展，就地加注）；`docs/specs/2026-09-10-task-resume-design.md`（steer 事件落库自 9 月起从未在生产链生效，见 R5，实施时加注）；`docs/specs/2026-09-14-session-continuity-design.md` §4.2「steer 行去重」（被 R8 改为证据式，实施时加注）
- 分支预命名：`fix/user-interjection-response`（fix 口径：不动版本号）

## 问题（生产实录 2026-12-15 / 16，Windows alpha.98）

**现象**：agent 回合进行中（思考、调工具）用户插话，agent 照原样继续干活，期间不出一个字的正文；用户只能按停止再重发。

**根因不是投递**。两例都在下一个工具边界被读入（思考里逐字引用了用户原话），缺的是「读到了」之后的回应：

| 会话 | 插话 | 被读到 | 之后 | 用户处置 |
|---|---|---|---|---|
| 任务 #T-126（会话 `d7c96a45…`） | 08:31:48「目前系统是否已经启动一些服务？」 | 08:31:54，思考："The user asks… Let me answer the user's question…"，并把各服务状态列了一遍 | 继续调工具，正文 0 条 | 08:51 停止（流 `aborted`），重发 |
| 任务 #T-046（会话 `aa4270dc…`） | 17:13:18「任务补充，dape研发助手可以调用测试环境 dape-mcp 工具…」 | 17:13:38，思考："The user has added a supplement: …" | 同上，正文 0 条 | 17:15 停止，重发 |

**模型侧事实**（general-assistant = `deepseek-v4.1-flash`，思考开、effort high，经 YG-AI 网关）：长任务回合里它把沟通全放进思考，正文只在回合最后一刻出现——T-126 首轮 2 小时 04 分、508 次工具调用，模型正文只在最后 1 分钟出现；第二轮 22 分钟，同样只在最后一分钟。近 10 天生产库回合进行中的插话 9 次，5 次插话后 5 分钟内没有出过正文（最早 12-11，alpha.94）。投递链路代码自 12-13 起未变——**不是回归，是设计缺口**：插话机制只保证「模型看得见」，回不回全靠模型自觉。

**顺藤摸出的两个真 bug**（与主因叠加，必须一起修）：

1. **插话 drain 事件从未落库**。子进程读完插话会发 `steer` chunk（`runtime-entry.ts` drain 段，2026-09-16 起），`stream-relay` 也有落库分支，但主进程转发 chunk 的白名单（`runtime-spawner.ts:601`）漏了 `'steer'`，事件在主进程被静默丢弃。生产库 `message_events` 里 `steer` 事件 0 条。单测没发现是因为夹具手插 steer 事件（`turn-reconstructor.test.ts` 头注自述「生产链尚无法产出的事件…用手插行」）。
2. **插话从后续回合的模型上下文里消失**。`rebuildSessionContext` 的「steer 行去重」按时间窗判定：owner 行落在某流族 `[族首行 created_at, 族末事件 created_at]` 内即视为「已被族内 steer 事件渲染」而跳过（`turn-reconstructor.ts:778-790`）。由于上一条，族内根本没有 steer 事件，于是插话行被跳过、又没有任何东西替它渲染。实证：对生产库副本跑 `rebuildSessionContext`，T-126 那句「目前系统是否已经启动一些服务？」在后续回合的上下文里出现 **0 次**。函数头注与 09-14 设计 §4.5 都声称「未 drain 的 steer 只剩 owner 行，正常渲染」，实现只认时间窗（修法见 R5 + R8）。

## 定位与做法比较

负责人裁定（2026-12-16）：**插话是监督控制，不是留言**——需要即时反馈。

| 做法 | 能满足 | 满足不了 | 结论 |
|---|---|---|---|
| 甲 · 信任模型：只改提示词 | 会边干边说的模型有效 | 这个模型无效；换模型行为就变 | 否 |
| 乙 · 只给回执：界面标「已读」 | 解除「没收到」的焦虑 | 问题仍要等回合结束才有答（可能是几小时） | 不足，界面回执列为后续项 |
| 丙 · 强制回应：读到插话后的下一轮不给工具 | 任何模型都在几秒内有看得见的回答 / 确认 | 每次插话多一轮调用；不带工具时的答可能未经核实 | **取丙** |

理由：① 这是对话协议里的义务，不是要求模型有礼貌——问题是请求必须有应答，指令必须有确认（确认还能让用户早点发现它理解错了）；② Momo 是模型无关的平台，产品契约的一致性只能由平台保证，仓库已有同款先例（INV-6「回执未读不收工」、机制工具按角色注入）；③ 代价很小（该用户 10 天 9 次插话）。

## 设计

取舍一句话：**用户插话未回应，回合不收工——读到插话后的下一轮模型请求不带工具，只能出文字；回应完恢复工具继续干活。**

### 不变量

- **INV-R1**：回合内被读入的用户插话，其后第一次 LLM 请求必不带 tools。
- **INV-R2**：该请求返回后回合不结束；随后第一次请求恢复 tools（除非另有收尾 / 预算理由）。
- **INV-R3**：回合结束时队列里仍有带回应义务的插话 → 不收工（与 INV-6 回执分支同一体）。
- **INV-R4**：回应正文落在换行后的新段（用户消息下方），不并进上方旧段。
- **INV-R5**：回执、裁决、系统提示不触发回应轮。
- **INV-R6**：drain 发出的 `steer` 事件经真实子进程 → 主进程链落到 `message_events`。
- **INV-R7**：已被读到的插话在后续回合的上下文里恰出现一次。
- **INV-R8**：没被读到的插话（没有 steer 事件）在后续回合的上下文里仍作为用户行出现。

### 核心规则

**R1 显式标记，不靠推断**。「这条 steer 是不是用户插话」由发送方在协议上显式声明，子进程不从 `injectKind` 缺席与否去猜——原因：排队提示、重复派发拒绝提示都是裸 steer（无 `injectKind`），周期超时聚合注入也带 `'user_note'`，按「无标记即用户插话」会误伤。

- `AgentRunner.steer(...)` 的 `SteerOptions` 加 `respond?: true`，随 IPC 下发 `{ type: 'steer', …, respond?: true }`。
- 子进程入队项加 `respond?: true`（取自消息，`=== true` 才算）。

**R2 回应轮**（`runtime-entry.ts` `runChatLoop`）。

- drain 时队列里有 `respond` 项 → 置回合级标记 `respondOwed = true`。
- 请求组装：`tools = respondOwed || wrapUpMode || budgetRemaining <= 0 ? undefined : chatTools`（与收尾模式同一出口）。
- 系统消息：`refreshSystem()` 在 `respondOwed` 时追加一段回应指令（文案见下）。既有「drain 后 `refreshSystem()`」的调用点原样复用。
- 回应轮返回 → 在既有「`finishReason === 'stop' || toolCalls.length === 0`」回合结束判定**之前**单独加一个分支（`respondOwed` 为真即进）：把回应压回上下文（`messages.push({ role: 'assistant', content })`，空文本不 push）、`accumulatedText = ''`、`respondOwed = false`、`continue`。**必须排在回合结束判定与收尾校验（F1 / 任务对账）之前**——否则回应轮的正文会被当作终文或对账材料，下一轮又无工具，模型没法调 `todowrite`。放在判定之前还因为：模型在无工具轮仍可能返回 tool_calls，那样既有的结束判定块根本不会进。
- 回应轮不执行任何工具：模型若仍返回 tool_calls，丢弃调用（assistant 消息只保留正文），不重试。
- 回应文本为空：同样清标记继续，不循环强制（该插话仍在上下文里，回合末的总结会看到）。
- 回应轮不扣工具预算（没有工具调用）。中止 / 出错 / 预算耗尽 / 循环检测路径不经回应轮，行为不变。

**R3 强制换行**。drain 里有 `respond` 项时先发 `message_roll`（不看 `hasNewTextSinceLastRoll`）。用户消息行落库在前、换行段创建在后，回应因此显示在用户消息下方；不换行则回应并进上方旧段，读起来像「没头没尾冒出一句」。`stream-relay` 的 `message_roll` 处理与时间线渲染零改动（12-13 生产实录：换行段的文字正常显示）。

**R4 回合末不收工**。既有分支「`pendingSteers` 里有回执项 → 压回终文、`continue`」（INV-6）的判定扩为「有回执项 **或** 有 `respond` 项」。裁决 / 周期超时聚合 / 系统提示的未读项**不**触发（它们的消费本就依赖下一轮带工具，维持现状）。这取代 09-08 §5.4「最后一轮自然结束后未消费的补充不重派发」与 11-26「用户中途补充不触发」两处裁定——覆盖「回合正写最后一段时到达的插话」。

**R5 steer 事件落库——只落该进历史的两类**。`runtime-spawner.ts:601` 白名单加 `'steer'`；同时 `stream-relay` 的 `steer` 分支**只在 chunk 带 `respond` 或带 `receipt` 时落库**（其余 chunk 照常到达主进程但不落事件——子进程侧线协议零变化，既有 drain 用例不动）。随带把 `respond` 写进事件：`stream-chunk.ts` 的 `steer` chunk 加 `respond?: true`，`stream-relay` 落 `payload.respond`，`turn-reconstructor` 重放进 `steers[]` 时透传（`runtime-config.ts` 的 `SteerReplayItem` 加 `respond?: true`）。

为什么不全部落库：白名单一开，所有 steer chunk 都会落库，而会话重建（`rebuildSessionContext`）会把其后有输出的事件一律渲染成用户轮、非回执的都贴 `[用户中途补充]` 标签——排队提示、重复派发拒绝提示、周期超时的「请聚合收尾」指令、子 agent 的裁决材料就会在之后约 20 个回合单位的上下文里反复出现。这些是系统的耳语，不是用户说的话，三个月来从未进过后续上下文，不该从本分支起进去。

效果：用户插话在族内有了 steer 事件，上文「插话从后续上下文消失」的主路随之修好（INV-R7）；断点续跑能区分已读 / 未读的插话；回执注入事件恢复落库，11-26 设计的「每条回执在后续回合上下文里恰好一次」去重键自此才真正生效。裁决材料不落库（与现状一致，见已知限制）。

**R6 可观测性**。普通插话注入成功时主进程记一行 info（`用户消息已注入当前回合`，带 `sessionId` / `streamSessionId`）——现在这条路径零日志，排查只能靠读思考内容。周期注入（`周期用户输入已注入挂起回合`）与补充指令（`本机补充指令已注入执行回合`）已有日志，不动。

**R7 远端面板不重复显示**。hub 委派任务里，发起方发「补充指令」时执行方先落一条里程碑行（`remote-intervene-bridge.ts` `injectExecutionSessionNotice`），再经调用点 2 注入在途回合。里程碑行与这条注入正文相同，R5 生效后发起方的远端会话面板会同时出现「里程碑文本帧」和「steer 帧」，同一条指令显示两遍。处理在主进程投影 `hub/view-frames.ts`：同一聚合内，steer 帧正文与里程碑文本帧正文完全相同 → 丢弃 steer 帧。renderer 与面板外观零变化。

**R8 窗内用户行去重改证据式**（负责人裁定 2026-12-16：拉进本分支）。`rebuildSessionContext` 现行规则是「owner 行落在某流族时间窗内就跳过」，不看族内有没有替它渲染的 steer 事件。改为：**`sender='owner'` 的行，只有在某个「时间窗包含它」的流族里确有 steer 事件正文包含它的正文时才跳过，否则照常渲染。**

- 匹配用「包含」不用「相等」：周期合批注入的事件正文是 `[用户补充 i/n] 原文` 按 `\n\n` 拼接，原文仍是它的子串。空正文（只带引用、无文字的消息）按相等判定，否则空串是任何字符串的子串。
- 只改 `sender='owner'` 的行。system 行（交接行、周期顺延行、`【需裁决】` 等）的去重规则不动——它们的豁免另有专门裁定（AL-R23）。
- 这正是 09-14 会话连续性设计 §4.5 第 3 条写明的口径（「未 drain steer（无事件）由 owner 行渲染」），实现从来没有做到——只认时间窗。R8 是让实现回到原设计。
- 流族需要多带一份「族内 steer 事件正文清单」供判定（`rebuildStreamMessages` 的返回值加一个字段，随 `SessionUnit` 的 family 单位透传； drained 与未 drain 的事件都算——两者的 `undrainedSteersAsUser` 语义下都会渲染）。
- 存量效果：此前被丢掉的历史插话（没有事件）回到各会话最近 20 个回合单位的上下文里；像 T-126「同一句发了两遍」会在上下文里出现两份——如实呈现，不合并。

### 调用点矩阵（steer 的全部生产调用点）

| # | 调用点 | 性质 | 带 `respond` |
|---|---|---|---|
| 1 | `cycle-lifecycle.ts:394` 周期超时聚合注入 | 系统收尾指令（`'user_note'` + `cycleEnded`） | 否 |
| 2 | `router-service.ts:916` `dispatchClaimingLane` a 步 | 经 `routeUserChat` 到达的全部输入：用户手输消息、启动期补派发、人工答复叫起、hub 远端介入（【发起方指令】含 L1 超时保守指令 / 【发起方打回】 / 【发起方要求继续】）、内部事件桥 `m.room.message`、周期注入回落、收尾提醒与超时收尾的叫起 | `input.turnKind !== 'wake'` 时是（前六类都是人的指令或答复，先确认再动手）；叫起回合否 |
| 3 | `router-service.ts:1092` `injectReceipt` | 回执 | 否 |
| 4 | `router-service.ts:1363` `fireCycleUserInject` | 周期进行中的用户输入（8 秒合批） | 是 |
| 5、6 | `router-service.ts:1690` / `1740` 重复派发拒绝提示 | 系统提示 | 否 |
| 7 | `router-service.ts:2203` `notifyPmQueued` | 系统提示 | 否 |
| 8 | `task/ipc.handlers.ts:437` `steerTaskRouted` 本机分支 | 任务会话「补充指令」 | 是 |
| — | 子进程内裁决注入（`injectKind='adjudication'`） | 裁决材料 | 否 |
| — | `resumeTurn.steers` 重放 | 断点前未读完的插话 | 透传事件里的 `respond` |

人工答复在队长忙时走第 4 行（周期未闭合 → `routeUserChat` → 合批注入）→ 带回应义务：agent 问的问题得到回答后先确认、再用工具处理。非周期忙时人工答复走既有排队 + 空闲叫起（12-10），不经 steer，不变。

### 回应轮指令（系统消息追加段）

> 【用户插话】用户在你执行任务期间发来了消息（见对话中最近的 [用户中途补充]）。本轮不提供工具：请直接用正文回应——是问题就回答，是指令或补充就用一两句话确认你的理解和接下来的做法（不认同就说明理由）。不要总结整个任务，不要宣布任务完成；下一轮恢复工具后继续原任务。只依据已掌握的信息作答，不确定的地方直说，并说明你接下来会核实。

### 形状小结

- IPC 主 → 子：`{ type: 'steer', streamSessionId, body, context?, injectKind?, cycleEnded?, receipt?, forceRoll?, respond? }`（`respond` 仅在为 true 时携带——不带时线协议零变化）。
- IPC 子 → 主：`{ type: 'steer', streamSessionId, body, context?, receipt?, respond? }`（子进程对所有 drain 项照发；`stream-relay` 只落 `respond` 项与 `receipt` 项）。
- `message_events`：`event_type='steer'`，`payload = { body, context?, receipt?, respond? }`。

## 不变项

- 投递时机不变：仍是「当前工具调用结束后的下一次请求前」（周期会话仍先过 8 秒合批窗口）。
- 回执注入、裁决注入、周期超时聚合、排队提示、重复派发提示的 steer 形状与回合内消费语义不变（不带 `respond`）；裁决、周期超时聚合、排队与重复派发提示不落 steer 事件（与现状一致）。
- system 行（交接行、周期顺延行、`【需裁决】` 等）的窗内去重规则不变（R8 只改 `sender='owner'` 的行）。
- 收尾模式（`wrapUpMode`）、自动压缩、预算扣减、循环检测、F1 与任务对账的既有逻辑不变；drain 清除收尾模式的交互不变。
- 人工答复的排队 + 空闲叫起（12-10）不变。
- renderer 零改动（无 UI 变更，不触发预览门禁）。
- 版本号不动。

## 已接受的取舍与已知限制

- **不带工具的回应可能未经核实**：指令要求对不确定处直说；不为此开放只读工具（否则模型又可能只调工具不出文字，保证就没了）。
- **每次插话多一轮模型调用**（约 2–10 秒）；同一等待期内多条插话合并为一次回应轮。
- **回应可能被模型写成总结**：指令约束，不做机械截断。
- **回合最后一瞬的窄窗口仍在**：子进程摘掉消息监听之后、主进程清车道之前（约几十毫秒）到达的插话不会被读到，也不会触发 R4。彻底堵住要主进程记在途账 + 空闲边沿复核，列为后续项。
- **插话没被读到就离开回合的三条来路，回应不了，但不会丢**。这些来路下没有 steer 事件；R8 保证插话行留在后续上下文里（下一回合的模型看得到），但那一回合内不会得到回应：
  1. 周期会话 8 秒合批窗口内回合结束：`fireCycleUserInject` 发现车道已清，回落新回合——那一回合看得到（作为回合指令）；
  2. 回合带着队列里的插话直接终止：工具游标处预算耗尽、循环检测终止、分段上限、出错——这些出口不经回应轮；
  3. 进程在「已入队、未到下一个边界」时崩溃。
  续跑（预算续期 / 重启恢复）时这些插话同样靠 R8 回到上下文。
- **裁决材料不落库**：子 agent 的裁决请求被队长读走后若进程崩溃，续跑回合里看不到这份材料（与现状一致）。
- **周期硬超时聚合注入触发不了回应**：它不带 `respond`，属有意（收尾指令要的是队长带工具聚合，不是回话）。
- **续跑回合里的换行编号不跨重启（既有隐患，备案）**：`stream-relay` 的换行计数是主进程内存态，重启后从 `#roll1` 重新数；续跑回合若在断点前已有换行段，再换行会出现同号的两行。本设计让续跑首轮更常换行（重放插话带回应义务时），修法是计数现读库里最新一行，另立项。
- **断点续跑首轮变成回应轮**：续跑时先回应断点前未读完的插话，再恢复工具——与首次读取同规则，属有意。

## 测试面

- 回应轮矩阵（`runChatLoop`，沿 `runtime-entry-steer.test.ts` / `runtime-turn-context.test.ts` 的夹具形态）：
  1. 回合中带 `respond` 的插话 → 下一次 `chatStream` 收到 `tools === undefined` 且 system 含回应指令；返回文本后 → 再下一次 `tools` 恢复、`messages` 里有这条 assistant 回应；回合不结束，`end` chunk 只在最后发一次。
  2. 回应轮前发了 `message_roll`。
  3. 回应轮返回 tool_calls → 不执行、不重试，下一轮恢复工具。
  4. 回应文本为空 → 不循环，继续恢复工具。
  5. 同一等待期两条插话 → 一次回应轮。
  6. 回合末仍有 `respond` 项 → 不收工，回应一轮后才结束（INV-R3）。
  7. 不带 `respond` 的裸 steer → 无回应轮（既有「下一轮以 [用户中途补充] 注入」用例即此锁）。
  8. 回执、裁决、`cycleEnded` 注入 → 无回应轮（INV-R5；INV-6 分支行为不变）。
  9. 回应在收尾校验之前消费：回应轮 + 待对账待办并存时，先回应、再带工具对账。
  10. `resumeTurn.steers` 带 `respond` → 首轮是回应轮。
- 主进程：调用点矩阵逐点断言 `respond`（2 / 4 / 8 是，1 / 3 / 5 / 6 / 7 否；2 的 `turnKind === 'wake'` 否）；`AgentRunner.steer` IPC 载荷形状（带 `respond` 时完整、不带时无此键）；R6 日志行。
- 落库链（INV-R6）：`runtime-spawner` 的 `messageHandler` 真实路径转发 `steer` chunk——不得再只测 `routeChunkToBuffer`；可行时补一条 fork 级端到端锁（真子进程 drain → `message_events` 出现 `steer` 行，`describe.skipIf(!hasDist)`，与既有 fork 夹具同款）。
- 选择性落库（`stream-relay`）：带 `respond` / `receipt` 的 steer chunk 落 `message_events`；不带的不落。子进程对所有 drain 项照发 chunk（裸 steer 的既有 drain 用例应保持绿）。
- 历史重建（INV-R7）：族内有已 drain 的 steer 事件时，窗内插话行恰出现一次（既有 T3a）；补「带 `respond` 的事件重放进 `steers[]` 时透传」。
- 远端面板（R7）：`hub/view-frames` 同一聚合内 steer 帧与里程碑文本帧同文 → 只留里程碑帧；不同文 → 两帧都保留。
- 去重证据式（R8，`session-context-reconstructor.test.ts`）：
  1. 窗内 owner 行 + 族内无 steer 事件 → 渲染（现行为是跳过——本条是红转绿的主锁）；
  2. 窗内 owner 行 + 族内有同文 steer 事件 → 跳过（既有 T3a 保持）；
  3. 窗内 owner 行 + 族内事件正文是 `[用户补充 i/n] 原文` 拼接 → 跳过（包含匹配）；
  4. 空正文：族内有空正文事件 → 跳过；族内只有非空事件 → 渲染；
  5. 时间窗包含它的族没有事件、别的族有 → 渲染（只认窗内的族）；
  6. system 行规则不变（AL-R23 两条保持）；
  7. `excludeFamilySsi` 下同规则。
- 端到端一次性核对（不进套件）：隔离实例、真实链新造一次插话 → `message_events` 出现 `steer` 行，下一回合的重建上下文里恰一次；对生产库副本跑 `rebuildSessionContext`，T-126 那句「目前系统是否已经启动一些服务？」从 0 次 → 1 次。

行为锁迁移（预期受影响，计划期逐条核对）：a 步 / 合批注入 / 补充指令三处的 `toHaveBeenCalledWith` 形状锁（`router-steer.test.ts`、`router-context.test.ts` 等——多出第 6 参 `{ respond: true }`）；`agent-runner.test.ts` I-8 载荷形状锁（加 `respond` 键的用例）。子进程侧既有 drain 用例不带 `respond`、照发 chunk，应保持绿（`runtime-entry-steer.test.ts`、`runtime-turn-context.test.ts` 483、`runtime-resume.test.ts` 461 / 496、`cycle-inject.test.ts` ① / ④）；带 `respond` 的续跑重放首轮变回应轮，另加用例。`session-context-reconstructor.test.ts` C1（437，「族窗内 steer 行仍去重」的夹具若无事件需补事件或改断言）与 `llm-history-repair.test.ts` 295（含 steer 行的重建）随 R8 核对。

## Builder Check 裁定记录（2026-12-16）

独立评审（实施者视角）核过设计引用的全部位置，提出三条：

| 问题 | 裁定 |
|---|---|
| 窗内去重要不要在本分支改成证据式 | **负责人：拉进本分支（R8）**。备选甲「维持后续项」被否——没被读到的插话恰恰出在预算耗尽、循环终止这类时刻 |
| 白名单一开所有 steer 都进后续上下文 | **设计者：只落用户插话与回执（R5）**。全落会让排队提示、「请聚合收尾」、裁决材料反复进上下文 |
| hub 远端面板同一条指令显示两遍 | **设计者：主进程投影去重（R7）**，不动 renderer |
| 调用点 2 未点名的四类输入 | **评审自定、设计者采纳**：全部带回应义务，矩阵逐类写明 |

评审同时纠正了初稿两处不实：「生产库回放 0 → 1」对存量数据不成立（历史插话没有事件，改白名单不会让它们回来——现为 R8 的效果）；「没被读到只剩崩溃一种来路」不准确（实为三条，见已知限制）。

## 文档同步

- 09-08 steer 设计 §5.4：就地加注「2026-12-16 起被本设计取代」。
- 11-26 自主主 agent 设计 §6.8 INV-6 处：加注扩展到用户插话。
- 09-10 断点续跑设计：加注 steer 事件落库此前从未在生产链生效（白名单漏项），自本分支起生效，且只落用户插话与回执。
- 09-14 会话连续性设计 §4.2「steer 行去重」：加注改为证据式（R8）。
- `docs/specs/2026-11-17-remote-session-view-redesign-design.md`：加注远端面板对里程碑同文的 steer 帧去重（R7）。
- `AGENTS.md` 架构关键点加一条；`CHANGELOG.md` 未发布小节。

## 留给实施者

- `respondOwed` 的命名与声明位置（须早于 `refreshSystem` 的调用点）、trace 文案。
- 回应轮丢弃 tool_calls 的具体写法（只保留正文的 assistant 消息）。
- 测试夹具的具体脚本与 fork 级端到端锁是否落在既有文件。
- R6 日志的字段名。
- R8 里「族内 steer 事件正文清单」的字段名与透传形状；R7 去重落在 `aggregate` 的哪一步。

## 反目标

- 靠提示词约束模型「要回应用户」（那是甲，已被否）。
- 给回应轮开放只读工具。
- 回应轮带截断、带长度上限。
- 从 `injectKind` 缺席推断「是用户插话」。
- 让裁决 / 周期超时聚合 / 系统提示也触发回应轮。
- 白名单一开、所有 steer 都落库进后续上下文（只落用户插话与回执）。
- 在远端面板重复显示同一条指令（R7 在主进程投影去重）。
- 合批注入按「相等」匹配去重（会把原行再渲染一遍）；顺手改 system 行的窗内去重。
- 动 8 秒合批窗口、动人工答复的排队 + 叫起。
- 顺手修「时间线宽度变化跳回顶部」（另立项，待负责人确认 Windows 现象后走 UI 预览门禁）。
- 在本分支做界面「已注入」回执标记、主进程在途账（后续项）。

## 验收

- 单测与全量门禁（electron / renderer 两个 workspace 依次各跑一遍）。
- App 级回归走 `momo-acceptance`（隔离实例）：真实工具任务中途插话 → 回应出现在用户消息下方的新段、回合不结束、随后恢复工具；重启后历史里回应与插话都在；库里能看到 `steer` 事件。「生产网关那个模型在新机制下的实际回应质量」只能由负责人在原环境确认。
