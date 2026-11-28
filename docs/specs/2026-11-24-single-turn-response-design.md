# 2026-11-24 单回合应答模型设计（子 agent = 阻塞工具调用）

> 状态：**已确认**（2026-11-24 用户确认：「一次应答」按回合理解——你补充几句就有几个气泡；派发即等待，不做「边等边干」）
> **已被取代**（2026-11-28）：本设计自 2026-11-28 起被 `docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md` 部分取代——D1 / D2 / D10、反目标前两条、INV-2 / INV-3 / INV-4 / INV-5 与 §6 运行时设计不再适用；保留 §8 停止设计、§9.1–§9.3 / §9.5 条目设计与点击定位、D6 / D7 / D9；逐条对应见新设计附录 B。
> 分支：`feat/dispatch-scheduling-p1`
> 上游：`docs/specs/2026-11-22-conversation-cycle-model-design.md`（对话周期模型）、`docs/analysis/2026-11-23-dispatch-dual-path-assessment.md`（双派发链路评估）
> 关系：本设计**取代**周期模型 spec §5.1 末条（`dispatch_bg` 逃生口）与 §9 中全部「仅保留给 dispatch_bg」的保留项；评估备忘「保留两入口」的结论**作废**（其 §五的「同一张考卷」由本设计作答）。

## 0. 背景与问题

**实录**（验收会话「验收测试1-3」，2026-11-23 19:56 用户发送「发任务继续」）：此后 48 分钟内队长产生 **7 个气泡**，其中 6 个由系统回执唤醒（5 次【待验收】、1 次【dispatch 回执自动送达】）。用户看到的是「主 agent 不停地根据子 agent 的回执另起回复」。

**根因（四层）**：

1. **后台派发不进周期**。`routeDispatch` 的锚点门带 `content.bg !== true`，`dispatch_bg` 派出的链不落锚点，回合结束守卫、周期闭合、周期内验收对它全部不生效。
2. **回执送达 = 开新回合**。链终态、提交验收、裁决兜底三个生产者都会 `routeUserChat(systemKickoff)` 唤醒队长。
3. **prompt 教育诱导结束回合**。`formatDispatchHint` 明写「派发长任务后不必驻留等待——先做其他工作或结束回合」。
4. **追问是异步的**。`dispatch_followup` 立即返回送达确认，回答只能经自动送达回到队长，必然另起回合；而打回返工的唯一续派路径就是追问。

**附带缺口**：等待状态（`pendingReplies` 等）存在回合进程内存里，回合一结束即失效，新回合看不到本周期已有的链。1-3 中队长第一个气泡自己写了「句柄不被 wait_chains 识别」，正是因为它面对的是上一回合留下的链。

**用户决议（2026-11-24）**：

1. 一个周期只允许一次应答。队长派出子 agent 后留在本回合等齐全部结果，再整合回复（参照 opencode / codex / claude：子 agent 是一个会阻塞的工具调用）。
2. 停止按钮统一放在输入框内最右侧；点击后立刻停止所有 agent 运行。气泡内的停止按钮废弃。
3. 主 agent 气泡中的子 agent 退化为一条工具调用条目；点击由「展开」改为「打开运行面板并定位到该子 agent」。
4. 实现路线选 **方案 B**（子 agent = 阻塞工具调用）。

## 1. 目标 / 非目标 / 反目标

**目标**

- G1 一个周期 = 队长的一个回合。回合不因子 agent 的事件而中断或重开，这是运行时事实，不是界面上的合并。界面上，气泡只在你发消息的地方断开。
- G2 队长派发后留在本回合内等齐全部子 agent 的结果，逐链给出验收结论，再输出最终回复。
- G3 「停止」只有一个入口（输入框内），点击立即停止本会话全部 agent 并结束当前周期。
- G4 气泡内的子 agent 是一条工具调用样式的条目，点击打开运行面板并定位到该链。

**非目标**

- 不迁移历史会话。
- 不改任务生命周期 v2 的状态机与 `lifecycle-runs.ts` 唯一写者纪律。
- 不改子 agent 侧运行时。
- 不提供队长侧的单链取消工具（`dispatch_status` / `dispatch_cancel` 随后台句柄一并退役；单链止损由用户在「在途任务」面板操作）。
- 不做跨会话 / 全局停止，不做 Esc 快捷键，不做停止二次确认。
- 不改周期硬超时的默认值与设置项。
- 只读跟踪会话（hub 跟踪）不加停止按钮。
- 不重构运行错误 / 崩溃后的恢复机制（只保证恢复回合遵守本设计的不变量）。

**反目标（做成这样即算失败）**

- 任何子 agent 事件在用户没有操作的情况下产生第二个队长气泡。
- 队长把「结束回合」当作等待手段。
- 界面上存在两个语义不同的「停止」。
- 点了停止之后仍有 agent 在跑，或停止后会话卡在「周期进行中」。

## 2. 决议记录（2026-11-24）

| 编号 | 决议 | 来源 |
|---|---|---|
| D1 | 走方案 B：撤掉后台派发，派发与追问一律阻塞 | 用户「走B」 |
| D2 | 一个周期只允许一次应答 | 用户 |
| D3 | 停止 = 本会话急停，唯一入口在输入框内最右侧 | 用户 |
| D4 | 子 agent 条目点击 = 打开运行面板并定位 | 用户 |
| D5 | 停止的范围是**当前会话**，不是整个应用 | 我的裁定（用户未反对） |
| D6 | 你在队长等待期间补充的消息注入当前回合。队长此前已输出过内容时，旧气泡定格，回应出现在你消息下方的新气泡；同一回合、同一上下文，子 agent 不受影响 | 既有实现（消息滚动），设计沿用 |
| D7 | 预算耗尽是唯一会多出一个气泡的情况，且由你点「继续任务」才触发 | 我的裁定（用户未反对；细节见 §7） |
| D8 | 周期硬超时到点时，队长用已有结果在当前回合内收尾 | 我的裁定（用户未反对） |
| D9 | 「一次应答」按回合理解：你不发消息就只有一个气泡；每补充一条消息，回应多占一个气泡（排在你的消息下方） | 用户确认（2026-11-24） |
| D10 | 派发即等待，不做「边等边干」；主 agent 与在跑的子 agent 不同时工作，但可分波次派发 | 用户确认（2026-11-24） |

其余由我补齐的口径集中在 §16，请一并核对。

## 3. 术语

- **周期**：你发一句话到队长答完的一整个过程。数据上是会话里一条 `cycle_anchor` 锚点行所覆盖的链群。
- **回合**：队长的一次连续运行，对应一条顶层 agent 消息行，界面上是一个气泡。
- **队长**：主 agent（会话 leader）。**链**：一次派发（或其后续追问轮）形成的任务，以 `taskId` 标识。
- **回执**：子 agent 一轮运行结束后回到队长的结果（`task_reply`）。
- **未决链**：队长尚未给出验收结论、也未登记问题包的链（在途、待验收、待裁决）。
- **挂起**：队长回合因预算耗尽结束、周期仍保持进行中的状态。

## 4. 方案比较

| | 做法 | 代价 |
|---|---|---|
| **A 收编** | 保留 `dispatch_bg` / `dispatch_gather`，但让后台链也进周期、让 `wait_chains` 认它们、周期内禁止回执唤醒 | 改动最小。但两条路并存，模型仍会走「派发 → 收割 2 分钟超时 → 想收尾 → 被守卫拦」，本次翻车就是这条路 |
| **B 子 agent = 阻塞工具调用**（选定） | 从队长的工具里撤掉后台派发。派发和追问一律阻塞到该子 agent 给出本轮结果，结果作为工具结果回到同一回合。`wait_chains` 只用于「你插话后恢复等待」。守卫留作兜底 | 约 32 个测试文件、170 余个用例受影响，其中约 45–50 个随退役直接删除（见附录 A）；追问要新修结果回填通道；队长等待期间不能自己干活 |
| **C 只合并界面** | 运行时不动，把连续的队长气泡在界面上并成一个 | 行为不变：每条回执仍唤醒一个新回合，重复重建上下文，停止盲区也还在。不满足「收集并等待」 |

**选 B 的理由**：用户的要求是一条行为约束。B 把旁路删掉，让约束在结构上成立；A 留着旁路靠规则去管，而模型偏好旁路正是本次事故的起因。

## 5. 核心不变量

| 编号 | 不变量 | 违反时的兜底 |
|---|---|---|
| **INV-1** 一个周期一次应答 | 一个周期 = 队长的一个回合。不经你操作，队长至多产生一个气泡；你每补充一条消息，回应可以多占一个气泡（排在你的消息下方），但仍是同一个回合 | — |
| **INV-2** 派发即阻塞 | 队长的每个派发类工具调用（`dispatch` / `dispatch_followup`）在本轮结果返回前不返回；周期内等待不设工具级超时 | 只受用户停止与周期硬超时约束 |
| **INV-3** 回执不唤醒 | 链终态、提交验收、裁决请求**一律不得**开启队长新回合；它们只能通过队长正在等待的工具调用的返回值、或注入通道进入回合 | 三个生产者不再有 `systemKickoff` 分支 |
| **INV-4** 想走走不掉 | 队长在仍有未决链时试图结束回合，守卫拦截并要求继续等待 | 连续 3 次拦截 → 升级闭合（既有） |
| **INV-5** 队长不在时链不回头找人 | 队长回合结束（含挂起）后到达的链结果只落库，不唤醒 | 落库为链内系统行，进面板与历史 |

**队长回合能被外力终止的情形只有四种**：用户停止、周期硬超时、工具预算耗尽、运行错误或应用退出。其中只有预算耗尽允许在周期未闭合时结束回合。

## 6. 运行时设计

### 6.1 队长工具面

| 工具 | 变化 | 行为 |
|---|---|---|
| `dispatch:<slug>` | 不改签名，仍阻塞 | 派发后挂起到该链本轮出结果。成功结果末尾追加**系统附注**（taskId + 验收指引，见 6.2） |
| `dispatch_followup(taskId, question)` | **改为阻塞** | 对已有链追问 / 下达裁决 / 下达返工要求，挂起到回复返回（见 6.6） |
| `wait_chains(taskIds)` | **泛化** | 等待本周期仍在执行的链。用于：被用户补充或裁决打断后恢复等待；续作回合里接上上一回合留下的在途链（见 6.5） |
| `dispatch_bg:<slug>` | **退役** | — |
| `dispatch_gather` | **退役** | — |
| `dispatch_status` | **退役** | 只读后台句柄表；阻塞模式下队长没有调用时机 |
| `dispatch_cancel` | **退役** | 同上；单链止损由用户在「在途任务」面板操作 |

相互独立的子任务仍然用「同一条回复里连续发出多个 `dispatch` 调用」实现并行（既有机制，不动）。

### 6.2 派发等待的结果形状

- 子进程内 `pendingReplies` 的等待结果统一为 `{ status, body, toolCallsUsed }`，终态回执一律 **resolve**，不再 reject。
  - **终态**：`completed` / `failed` / `needs_input` / `cancelled`。
  - **控制标记**（既有，保留）：`injected`（等待被注入打断，载荷含 `pendingChains`）与 `cycle_ended`（周期被结束）。它们不是回执，一律作为成功结果返回给模型。
- **对模型可见的成功 / 失败映射不变**：`completed` 与控制标记是成功结果（正文原样）；`failed` / `needs_input` / `cancelled` 以失败结果返回，文案沿用 `子 agent 回复状态 "<status>": <body>`。预算追扣仍然只认 `completed`；条目的状态不再取自工具结果（见 9.2）。
- **`cancelled` 的生产者**：链因你的动作落终态（停止 agent 运行、任务取消、任务暂停）而队长正内联等待时，主进程不转发子 agent 那条「failed (中断)」回执，改以 `cancelled` 回执，正文固定说明「该子 agent 已被用户停止 / 取消 / 暂停，不要重新派发，等用户指示」。没有这一步，队长看到的是一条普通失败，可能把你刚停掉的链立刻重派。
- `completed` 的成功结果末尾追加固定附注：

  ```
  ---【系统附注】taskId=<taskId>。该子 agent 已提交交付，等待你验收：通过用 accept_task(taskId)；打回用 reject_task(taskId, reason)，打回后用 dispatch_followup(taskId, …) 下达返工要求并等待结果。
  ```

  理由：dispatch 链的回执一律把任务落到 `submitted`（两段式验收）。今天队长只能靠回合末守卫拦截才知道要验收，拦截前已写出的终文会留在气泡里，形成「草稿 + 验收 + 终文」两段文本。把指引放进工具结果，队长通常会在写终文前完成验收。

### 6.3 周期锚点：撤销两处豁免

`routeDispatch` 的锚点门从

```ts
roomId !== '' && content.followup_round !== true && content.bg !== true && isSessionLeader(roomId, dispatchFrom)
```

改为

```ts
roomId !== '' && isSessionLeader(roomId, dispatchFrom)
```

- 删 `bg` 条件：后台派发已退役，`DispatchContent.bg` 字段整体删除（事件是进程内瞬态，不落库，无兼容问题）。
- 删 `followup_round` 条件：原假设「追问沿用原链 taskId，已在锚点集合」只对同周期追问成立。跨周期追问旧链时，这条链必须加入当前周期，否则它的等待会退回 3+6 分钟的渐进超时，且回执会在周期外唤醒队长。`appendCycleTask` 对已在集合内的 taskId 幂等，同周期追问不受影响。

### 6.4 回执不唤醒（INV-3 / INV-5）

三个生产者的 `routeUserChat(systemKickoff)` 分支**无条件删除**（不按周期状态设门——少一个可漂移的判定）：

| 生产者 | 触发 | 现状（周期内） | 目标 |
|---|---|---|---|
| `deliverChainResult` | 链终态且未被内联消费 | 锚点集内的非追问链整体跳过（连落库都没有）；追问轮 → 唤醒 | 不唤醒。未被内联消费的回执**落库为链内系统行**（`sender='system'` + `taskId`，沿用现有行格式），进面板链卡与队长下一回合的历史 |
| `deliverAcceptanceToPm` | 子 agent 提交验收 | 跳过 | 不变（跳过）；验收指引改由 6.2 的附注承载 |
| `deliverAdjudicationToPm` | 子 agent 请求裁决 | 先尝试 steer 注入挂起回合；失败则唤醒 | 注入不变；失败兜底改为**挂起不唤醒**：落【需裁决】系统行（带 `taskId`，含完整裁决材料），链保持 `waiting_leader`，队长下一回合从历史读到 |

- 自动投递机器（`tryDeliver` / `takeNextDeliverable` / `markPmIdle` 的 `awaitWake`）不再有通往 `routeUserChat` 的路径。它保留的职责只有一件：队长不在场时把未消费的回执落库。
- **回执行的写入不变**：链内系统行照常落库并推送 renderer——包括【dispatch 回执自动送达】行、「被用户停止 / 已被用户取消 / 已被用户暂停」标题行、【需裁决】行。它们是队长不在场时结果的唯一载体，也是面板链卡的过程记录。变的只有「不再跟一次唤醒」。
- **队长提问的答复走注入分流**（同属 INV-3）。队长用 `request_human` 向你提问后，你的答复现在由 `human-answer-inject.ts` 的 `sendSystemKickoffMessage` 无条件开新回合。队长回合存续时，这会并发出第二个队长回合、第二个气泡，并覆盖会话车道。改为：队长回合存续 → 经注入通道进入当前回合（与你的补充消息同通道）；回合已结束 → 开启下一周期的新回合（既有语义）。
- hub 跨节点委派的任务书下发（`delegation-ports.ts` 的 `systemKickoff: true`）不属于链事件，**不受本条约束**。

### 6.5 `wait_chains` 泛化

对每个 `taskId` 按序判定，**必须立即返回的情况一律不注册等待**（挂住的等待只能靠硬超时解）：

1. **缓存命中** → 立即返回该回执并发 ack。缓存的来源有三：等待返回时写入（`dispatch` / `dispatch_followup` / `wait_chains` 任一返回即登记）、6.7 的重放、无等待者匹配但属于本会话周期链集的回执。裁决等待的链在这里以 `needs_input` 返回，队长据此去 `dispatch_followup`，不会对着它空等。
2. **不属于本会话当前周期的链集**（来自 6.7 的周期语境）→ note 拒绝。删除 `bgHandles` 分支；`interruptedChains` 不再是准入条件，只保留作缓存回执的身份来源。
3. **已在等待中**（`pendingReplies.has`）→ note，不重复注册。
4. 其余 → 注册等待。周期语境下无超时；队长被中止时原样抛 `AbortError`（既有纪律）。

- 全部返回后一并返回。结局条目携带真实状态：`{ taskId, status, body, toolCallsUsed }`，`status` 取 `completed` / `failed` / `needs_input` / `cancelled`；`completed` 的链附带与 6.2 相同的验收指引。
- **不提供「不传参数表示全部」的简写**。`taskIds` 的来源已经固定为两处——注入回填的 `pendingChains`、守卫指令里列出的链；无参简写只会增加队长误等已终结链的机会。
- 上限 `WAIT_CHAINS_LIMIT = 8` 保留。

### 6.6 `dispatch_followup` 阻塞化

- 保留现有校验三连（链存在 / 同链无在途轮 / 会话边界）。校验 b 的拒绝文案改写，去掉「回执完成后会作为新输入自动送达」。
- 校验通过后**先注册等待、再发送派发事件**（与 `executeDispatch` 相同的防竞态纪律），然后挂起到回复返回。返回与 `dispatch` 同一映射（6.2）。
- `inFlightFollowups` 在途集由 `pendingReplies` 的存在性取代。
- **重派同一链时清除该链的缓存回执**（`chainReceipts`）：否则队长追问后对同链调 `wait_chains` 会立即拿到旧的 `needs_input` 回执，并误发 ack。
- 追问轮经 6.3 加入当前周期，等待带周期语境（无渐进超时）。

### 6.7 回合启动的周期同步

队长回合启动时，若会话有未闭合周期，主进程做两件事：

1. **随回合下发周期语境**：`TaskConfig.cycleCtx = { cycleNo, taskIds, receipts }`（作为可选字段随 task-config 同一条消息到达，无时序窗口；子进程在 chat loop 开始时 `applyCycleContext`）。
2. **重放已有回执**：对周期链集内**所有非在途的链**（已终结，或处于裁决等待），把最近一次回执（正文取注册表句柄）放进同一份 `cycleCtx.receipts` 下发，**不论队长上一回合是否已消费**。不走单独的 IPC 跟随消息：队长回合是 `await` 派发的，紧跟发送时子进程可能还没登记活跃任务，消息会丢。子进程侧把回执写入 `chainReceipts`（不发 ack），并把「无等待者匹配、但属于本会话周期链集」的终态回执也写入——把今天只对 `interruptedChains` 生效的缓存分支泛化到周期链集。

为什么需要：周期语境今天只在派发时经 `cycle-context` IPC 下发，缓存回执与等待表又都是回合进程内存。续作回合、恢复回合是新进程。拿不到语境，等待会退回 9 分钟渐进超时、守卫因链集为空而不触发、`wait_chains` 无法准入；拿不到回执，队长分不清「已出过结果」和「还在跑」，会把两者一起传给 `wait_chains`，对前者一直挂到硬超时。

只重放「未消费」的回执不够：上一回合已内联消费、但尚未验收的链对新进程同样不可见。重放已消费的回执没有副作用——缓存命中后再次 ack 是幂等的。

### 6.8 回合结束守卫

主体不变（3 次拦截上限、升级闭合、拦截即续跑）；未决判定增加一步「队长已登记问题包」（见下）。守卫是 INV-4 的兜底，不再是常规路径上的必经点。

- `buildGuardInstruction` 把未决链**按处置方式分组**列出，这是续作回合里队长得知待办的入口：
  - 需恢复等待（执行中）——用 `wait_chains(taskIds)`；
  - 待你裁决——用 `dispatch_followup(taskId, 决定)` 下达并等待结果；
  - 已提交待验收——`accept_task` / `reject_task`。
- 原文案里的「确认中断」去掉（队长侧已无取消工具）。已登记问题包的链不再列入指令。
- **接通「队长主动升级」**。周期模型 spec 的意图是队长可用 `request_human` 登记问题包、登记即计为已表态。但实现里守卫只认主进程内存表 `escalationRegistry`，而 `request_human` 只建一条 `human_requests` 行，两者没接上。现状是队长登记后守卫照拦，空转 3 轮才以「升级闭合」收场，每拦一轮气泡里多留一段草稿。阻塞模型下这是队长把决定交给你并结束回合的正式出口，必须接通：`listUndecidedCycleChains` 增加一步——该链存在**队长在本周期发起、尚未答复**的提问（`human_requests` 的 `task_id` 绑该链）→ 判为已表态，同时写入 `escalationRegistry`（`source: 'leader'`），让汇总卡的 verdict 与守卫结论一致。读持久化行而不是新开一条登记通道，重启后判定也不丢。

### 6.9 prompt 教育改写（`formatDispatchHint`）

删除「异步编排工具」「回执自动送达」两节与「不必驻留等待」结论，替换为：

```
**派发工具**：
- dispatch:<slug>：阻塞派发。工具调用保持挂起，直到该子 agent 给出本轮结果（完成 / 需要裁决 / 失败），结果作为工具结果返回。相互独立的子任务在同一次回复里连续发出多个 dispatch 即并行执行。
- dispatch_followup(taskId, question)：对已有链追问、下达裁决或返工要求。同样挂起到回复返回。
- wait_chains(taskIds)：等待本周期仍在执行的链给出结果。taskIds 取自被中断等待回填的 pendingChains，或回合结束守卫指令里列出的链。已出结果的链立即返回。

**回合纪律（必须遵守）**：
- 你的一次回复就是一个回合。派发后必须留在本回合内等齐全部链的结果，逐链给出验收结论（accept_task / reject_task），整合后再输出最终回复。
- 所有链有结论之前不得结束回合。系统会拦截并要求你继续等待。
- 子 agent 的结果只会在本回合内以工具结果的形式到达——没有「稍后再送」的机制。不要为了等待而结束回合。
- 需要用户决定的事项：用 request_human(relatedTaskId=该链) 登记问题包。登记后该链即计为已表态，回合可以结束；用户的答复会成为下一周期的输入。
- 用户在你等待时发来的补充会直接注入当前回合：按补充调整后用 wait_chains 恢复等待，不要对在途的工作重新派发。
- 子 agent 请求裁决会打断你当前的等待：用 dispatch_followup(taskId, 决定) 下达并等待结果，再用 wait_chains 恢复其余链的等待。
- 回执状态为 cancelled 表示用户主动停止、取消或暂停了这条链：如实告知用户，不要重新派发。
- 子 agent 每分钟上报心跳；静默超过 3 分钟会被判无响应并以失败返回。如实向用户说明，确需该结果可重新 dispatch。
- 回执里的 toolCallsUsed 是系统客观计数，统计子 agent 工具用量以它为准。
- 委派测试 / 演示类任务时，在任务描述中指定产出目录为 .momo-scratch/<任务名>/，并行子 agent 各用各的子目录。
```

「拆分原则」五条与「长任务自身管理」一节不动。

### 6.10 预算耗尽的收尾统一为「待续期」

现状有两种收尾：预算在工具执行前耗尽或派发段被预算截断时，回合以 `budget_exhausted` 结束，界面出续期卡；预算被回执追扣到 0 之后，下一轮请求不带工具，模型只能输出文本并以 `stop` 结束——守卫被跳过，**没有续期卡**，但链可能尚未验收。

目标：**凡因预算耗尽而收尾的回合，一律以 `finishReason = budget_exhausted` 结束**（出续期卡）。被预算截断的派发段仍等段内链全部返回后才退出（既有行为），所以已派出的子 agent 不会被打断。**「禁用工具」（`maxToolCalls = 0`）不是预算耗尽**：预算从未启用，该档会话的正常收尾仍是 `stop`，不弹续期卡（续期卡的「继续任务」还会把用户的禁用配置静默改写成无限制——裁定 R21）。

### 6.11 非周期语境的超时文案

`armDispatchTimer` 的超时错误文案去掉「结果会在完成后作为新输入自动送达」与「改用 dispatch_bg + dispatch_gather 编排」，改为可用 `wait_chains` 继续等待、确认无响应可重新派发。周期语境下不武装该计时器，此文案只在锚点维护失败等降级场景出现。

## 7. 边界流程

| 场景 | 队长回合 | 周期 | 链 | 用户看到 |
|---|---|---|---|---|
| 自然结束（全部链已表态，守卫通过） | 结束 | 自然闭合 | 无在途 | 一个气泡 + 汇总卡 |
| **你中途补充消息** | 继续（注入） | 进行中 | 等待被打断，队长处理后用 `wait_chains` 恢复 | 约 8 秒内进入队长上下文；旧气泡定格，回应出现在你消息下方的新气泡 |
| **子 agent 提交验收** | 继续 | 进行中 | 已出结果 | 派发条目显示等待裁决；队长在回合内验收 |
| **打回返工** | 继续 | 进行中 | 追问轮在途 | `reject_task` 后 `dispatch_followup` 阻塞到返工结果，回合内再验收 |
| **子 agent 请求裁决** | 继续（等待被注入打断） | 进行中 | 请求链挂起，兄弟链继续 | 队长在回合内拍板并等待结果 |
| **子 agent 向你提问 / 请求授权** | 继续（等待） | 进行中 | 挂起等你答复 | 请求面板出现请求；你答复后链继续，队长仍在等 |
| **队长向你提问**（`request_human`） | 继续等兄弟链，或就此结束回合 | 进行中 | 该链计为已表态 | 请求面板出现提问；周期闭合后汇总卡引用问题包 |
| **你答复队长的提问** | 队长回合存续则注入当前回合；已结束则开新回合 | 进行中 / 下一周期 | — | 存续时回应出现在你消息下方的新气泡 |
| **你从「在途任务」停掉某一条链** | 继续 | 进行中 | 该链中断 | 条目标「已中断」；队长如实告知，不重派 |
| **工具预算耗尽** | 结束（待续期） | 保持进行中（挂起） | 已派出的链不被打断 | 续期卡；点「继续任务」才开新回合（同周期） |
| **周期硬超时**（默认 60 分钟） | 继续到聚合收尾 | 闭合（超时变体） | 剩余在途链被中止 | 当前回合内的阶段性总结 |
| **你点停止** | 立即中断 | 立即闭合 | 全部中断 | 气泡标「已中断」；无聚合收尾 |
| 守卫连续 3 次拦截 | 结束 | 闭合（升级变体） | 未决链被中止并登记问题包 | 汇总卡标「N 条链未决，已升级人工」 |
| 链心跳判死（静默约 3–4 分钟） | 继续 | 进行中 | 判失败 | 派发条目标失败；队长如实说明 |
| 运行错误 / 应用崩溃 | 中断 | 既有恢复机制 | 既有重启对账 | 错误气泡；恢复回合开始时携带周期语境（6.7） |
| 跨周期追问旧链 | 继续 | 旧链加入当前周期 | 追问轮在途 | 链卡同时出现在两个周期的分组里 |

**预算挂起态的三条细则**

1. 挂起期间到达的链结果与裁决请求只落库、不唤醒（INV-5）。
2. 你直接发消息（不点「继续任务」）会开一个新回合，周期不变。新回合携带周期语境，队长先处理已返回未验收的链。
3. 输入框的周期提示「发送 = 立即送达队长…」只在队长回合进行中显示，挂起时不显示（此时发送会开新回合，提示会误导）。

## 8. 停止

### 8.1 定义

**停止 = 本会话急停。** 点击后：

1. 队长当前回合、本会话全部子 agent（含追问轮、返工轮）立即中断。
2. 没跑完的链记为「已中断」，不是失败；周期汇总卡里同样记「已中断」。
3. 没送达的回执作废，不再唤醒队长。
4. 与本会话相关的人工请求关闭：在途链上的验收 / 提问 / 授权，以及队长在本周期向你提的问题。看板上与本次会话无关的任务验收卡不受影响。
5. 当前周期立即结束并出汇总卡。**不触发队长的聚合收尾**（与旧「结束周期」不同：停止就是停，不要再输出总结），也不把被中断的链登记成「待你决定」。
6. 已输出的内容与文件改动保留。你的下一句话开启一个新周期。
7. 你在等待期间发出、还没来得及送达队长的那条补充消息作废（消息本身留在历史里，需要的话重新发送）。

范围是当前会话。只读跟踪会话不提供此按钮。

### 8.2 主进程：`RouterService.stopAll(sessionId)` 扩展为完整急停

现有步骤保留：取消本会话全部在途链（`cancelBySession` + 账本投影 + lane-status 推送）→ 中止本会话全部活跃流（`abortTasksBySession`）→ 清待投递队列。

新增：

- **5 秒强杀兜底**：`abortTasksBySession` 今天只发 abort，没有 `abortStream` 那样的强杀兜底。「立刻停止」要求对每条被中止的流武装同款兜底。
- **关闭人工请求**：本会话在途链关联的未决 `human_requests` 置 `cancelled`（复用任务取消路径的既有函数；写路径遵守 `lifecycle-runs.ts` 唯一写者纪律）。
- **结束周期**：调用 `endCycle(sessionId, 'user')`，并把 reason `user` 的语义整体改为「停止」——旧「结束周期」按钮退役后它是唯一调用方。三处随之改：
  - **不注入聚合指令**。队长不会收到「请基于已收回的结果聚合收尾」的 steer。
  - **不登记问题包**。`endCycle` 现在会把未决链登记成「升级人工」；被你停掉的链不是待决定事项。
  - **verdict 记「已中断」**。周期汇总行的 verdict 现在只有 `accepted` / `rejected` / `escalated` 三值，被取消的链会被记成「驳回：任务已取消」。新增第四个结局 `interrupted`：停止时尚未验收的链一律记它，已验收 / 已打回的链保留原结论。这是汇总行 body 的契约变更（§10），读侧枚举校验与汇总卡渲染同步改。`user_ended` 变体的结论文案改为「由用户停止」。
- **清空注入合批队列**：该会话 8 秒注入窗口里排队的用户补充不再回流成新回合（现状会由 `RouterService.endCycle` 回流派发）。

返回形状 `{ stoppedStreams, cancelledChains }` 不变。hub 的会话级急停（`delegation-ports.ts`）共用此入口，语义扩展对它同样成立。

### 8.3 界面：输入框内的停止按钮

- **位置**：输入框容器内底行最右端，与左下角的导入按钮（回形针）同一行对称。底行现在是 `flex items-end gap-2 px-2 pb-2`，只有左侧一个 `IconButton`；停止按钮加 `ml-auto` 放右端。`RichComposer` 不改。
- **形态**：与回形针同规格的图标按钮（`IconButton`，28px，`Square` 16px / stroke 1.75），默认 `text-secondary`，hover 转 `text-status-error`，`aria-label`「停止」，tooltip「停止本会话全部 agent」。不带文字。确切定值以静态预览为准。
- **显示条件**：本会话有 agent 在运行。判定 = 会话内任一消息行对应的流处于 `streaming`（现成纯函数 `sessionHasRunningTurn`）**或** 会话有未闭合周期。新建共享 selector / hook 供输入框消费；不要在 `MentionInput` 里订阅整个 `streams` Map（按 `usePendingWrapUp` 的布尔 selector 写法）。
- **点击**：调用 `ipc.session.stopAll(sessionId)`。点击后立即进入「停止中」态（按钮禁用、tooltip「停止中…」），运行态归零后恢复隐藏；5 秒仍未归零则解除禁用允许重试。
- **发送习惯不变**：Enter 仍是发送，不引入发送按钮。
- **续期卡的「就此停止」与停止同语义**：改为调用 `ipc.session.stopAll(sessionId)`。它现在只改卡片本地状态、不通知主进程——挂起期间若还有子 agent 在跑，点了之后照样在跑。

### 8.4 退役

| 退役项 | 理由 |
|---|---|
| 气泡内停止按钮（`BubbleToolbar` 的 streaming 分支） | 用户决议；且它只中止挂在当前回合上的链，有盲区 |
| IPC 通道 `agent:abortTurn`（preload / types / `interrupt-ipc` / `RouterService.abortTurn`） | 唯一调用方是气泡按钮；避免两套停止语义 |
| 工具条「结束周期」按钮及其二次确认（`InputToolbar`） | 由停止取代：一个会话级控制点 |
| IPC 通道 `cycle:end` | renderer 无调用方；主进程 `endCycle` 方法保留（停止、硬超时、守卫共用） |

**保留**：「在途任务」面板（`InFlightPanel`）里的单链停止（`ipc.dispatch.cancelChain`）。那是「只停某一个子 agent」的管理操作，与停止不同粒度。

## 9. 子 agent 工具条目

### 9.1 形态

队长气泡里的每个派发段由 `DispatchChip` 改为一条**与其它工具调用同样式的行**，不可展开：

```
[状态图标 12px] [子 agent 名] [任务摘要，单行截断] ……… [耗时 · 工具 N 次] [面板图标 12px]
```

- **条目代表的是链，不是那次工具调用。** 状态取链的实时状态，数据与运行面板链卡同源（`task.store` 的任务行 + `lane.store` 的 lane-status，经 `deriveLanePhase` 合成）。原因：等待被你的补充或裁决请求打断后，原派发调用已经返回，但链还在跑，等待转由 `wait_chains` 承接。若以工具结果为准，这些条目会错误地定格成「已完成」，而队长还要再等几十分钟。取不到任务行时（派单空窗、已归档的历史会话）回落到工具结果里的状态。
- **气泡在你补充消息处断开时的衔接。** 这一步系统已经有了，叫「消息滚动」：旧气泡定格，新气泡承接后续输出。现状有两处让人误解——旧气泡的状态标签显示「已结束」（其实回合还在继续）；子 agent 条目留在旧气泡里，新气泡里只有一行「恢复等待」，得往上翻才知道子 agent 还在跑。改为：旧气泡标注「已收到你的补充，回应见下方」；新气泡开头显示一行「继续等待 N 个子 agent」，并重复显示这些链的条目。条目代表的是链，同一条链可以在两个气泡里各有一个视图，旧气泡里的定格为断开时刻的状态。
- 行容器、字号、内边距、状态色调沿用 `ToolCallChip`。不再使用紫色底与边框。
- 子 agent 名占工具名的位置（不用等宽字体）；任务摘要取派发的 `title`，缺省取 `task` 首行。
- 右侧元信息：进行中显示耗时与「工具 N 次」；已结束显示总耗时。
- 最右是「打开面板」图标（lucide `PanelRightOpen`，12px），代替展开箭头。
- 气泡底部的「等待 N/M 子任务完成」进度行与状态行里的「Z 个子任务在途」保留，但在途 / 完成计数改用同一数据源（现在按工具结果算，会被「被打断」误判成已完成）。

### 9.2 状态映射

> 状态词（本表「文字」列）不作行内渲染（行形态仅图标 + 色调，见 §9.1 五段图），作条目 aria-label 的状态位来源，与 `lanePhaseStyle` 同口径；耗时与「工具 N 次」等元信息按 §9.1 行内显示，不在本条范围。

**主路径：链的实时状态。** 文案与色调复用 `lanePhaseStyle` 的口径，和运行面板链卡一致；终态再按任务行细分。

| 链状态 | 图标 | 文字 | 色调 |
|---|---|---|---|
| 排队（`assigned` / `session_queued` 等） | `Clock` | 排队 | 中性 |
| 执行中（`in_progress`） | `Loader2`（旋转） | 执行中 · 耗时 · 工具 N 次 | accent |
| 等待你答复（`waiting_human`） | `Hourglass` | 等待答复 | warning |
| 等待队长裁决（`submitted`，即已交付待验收） | `CircleCheck` | 等待裁决 | warning |
| 暂停（`paused`） | `PauseCircle` | 暂停 | violet |
| 已验收（`completed`） | `CircleCheck` | 已验收 · 耗时 | success |
| 已中断（`cancelled`） | `CircleSlash` | 已中断 | 中性 |
| 失败（`failed`） | `CircleX` | 失败 + 原因首行（占摘要位） | error |

**回落：工具结果里的段状态**（取不到任务行时）。

| 段状态 | 图标 | 文字 | 色调 |
|---|---|---|---|
| `queued` | `Clock` | 排队 | 中性 |
| `executing` | `Loader2`（旋转） | 执行中 · 耗时 | warning |
| `completed` | `CircleCheck` | 已结束 | success |
| `failed` / `timeout` | `CircleX` | 失败 / 超时 | error |
| `aborted` | `CircleSlash` | 已中断 | 中性 |
| `delegated`（仅历史数据） | `Send` | 已派出 | 中性 |

色调类名与 `ToolCallChip`、徽章 tone 同源，不新造色。

### 9.3 点击行为

点击整行 → 打开运行面板并定位到该链：

1. 切到运行页签并展开 Dock（现成 `useRightDockStore.reveal('run')`）。
2. 滚动到该链的链卡，高亮 1.6 秒（现成 `focusChain` 联动）。
3. **自动展开该链的过程**。`RunChainCard` 的展开状态现在是组件内部 state，需加受控入口；「只看运行中」开着而链已终态时，定位前先关掉该过滤。

定位需要的两个键：

- `taskId`：派发段只有 `subStreamSessionId`。从会话消息行反查——子 agent 消息行的 `streamSessionId` 就是它，取该行的 `taskId`。不改 wire 协议。反查不到（派单空窗，子 agent 首行还没落库）时，点击定位到所属周期分组。
- `cycleNo`：按锚点行 `taskIds` 建链 → 周期号查找表（`MessageList` 已有同构的局部表，抽成共享纯函数）。

`focusChain` 的链不在任何锚点下时落到「未分组」兜底组（`cycleNo = null`），现成语义保留。

### 9.4 退役

- 气泡内的内联展开（`SubAgentSection` 在队长气泡中的使用）。子 agent 的实时过程只在运行面板的链卡里看。`SubAgentSection` 若无其它消费者则一并删除。
- 条目上的单链停止按钮（随 `DispatchChip` 退役；单链停止见 8.4）。
- 条目上的活动提示、「最后活动」指示、忙态自动展开 / 失败自动展开逻辑。

### 9.5 历史兼容

旧会话里的后台派发段（`dispatch_bg:*`、状态 `delegated`）按新条目样式渲染，状态显示「已派出」。`delegated` 在类型、聚合器（`stream-aggregator.ts` 的终态收敛）、导出侧（`export-aggregator.ts`、`markdown-exporter.ts`）保留为只读兼容，不再有新的生产者。旧的【待验收】【dispatch 回执自动送达】系统行原样保留。

## 10. 契约变更清单

按「生产者 / 消费者成对修改 + 契约测试」执行：

| 契约 | 变更 | 生产者 | 消费者 |
|---|---|---|---|
| `DispatchContent.bg` | 删除 | `buildDispatchMessage`（dispatch.ts） | `routeDispatch` 锚点门 |
| `DispatchContent.followup_round` | 字段保留；不再豁免锚点与投递 | `executeFollowup` | `routeDispatch`、`dispatchRegistry.register` |
| 队长工具定义（`getOrchestrationToolDefs`） | 删 4 个工具，改 2 个描述 | builtin-tools.ts | runtime-entry 工具路由、`formatDispatchHint` |
| `TaskConfig`（主进程 → runtime） | 新增可选 `cycleCtx?: { cycleNo; taskIds; receipts }`（`receipts` 是周期内非在途链的最近回执） | `RouterService.dispatchChatTask` | runtime-entry `runTaskChatLoop` → `applyCycleContext` 与回执缓存 |
| `pendingReplies` 等待结果（runtime 进程内） | resolve 值扩为 `{ status, body, toolCallsUsed }` | `handleTaskReply` | `executeDispatch` / `executeFollowup` / `executeWaitChains` |
| stream chunk：`tool_call`（`toolName` 以 `dispatch_bg:` 开头）及其 `tool_result.subStatus` 回链 | 不再产生；类型保留 | runtime-entry | stream-aggregator |
| IPC `agent:abortTurn` | 整条通道删除 | — | `BubbleToolbar` |
| IPC `cycle:end` | 整条通道删除 | — | `InputToolbar` |
| IPC `session:stopAll` | 语义扩展（强杀兜底 + 关人工请求 + 闭合周期 + 清注入队列）；返回形状不变 | `RouterService.stopAll` | `MentionInput`、续期卡、hub delegation-ports |
| 周期汇总行 body（`cycle_summary`） | verdict 的 `outcome` 新增第四值 `interrupted`；`user_ended` 变体的结论文案改为「由用户停止」 | `cycle-summary.ts`（`buildCycleVerdicts` / `buildConclusion` / 读侧枚举校验） | renderer `lib/cycle-rows.ts` 解析、汇总卡渲染 |
| `CycleEndReason` 的 `user` | 语义改为「停止」：不登记问题包、不注入聚合指令、未决链记 `interrupted` | `RouterService.stopAll` | `cycle-lifecycle.ts` 的 `endCycle` |
| 人工答复投递（`sendSystemKickoffMessage`） | 由无条件开新回合改为注入分流：队长回合存续则注入，否则开新回合 | `human-answer-inject.ts` | `RouterService.routeUserChat` |
| `human_requests`（只读） | 守卫未决判定新增读取：队长发起、绑该链、未答复的提问 | `request_human` 工具（写入不变） | `listUndecidedCycleChains` |
| `RunPanelFocus`、`RunChainCard` props | renderer 内部，无跨进程 | RunPanel | RunChainCard |

预加载层经 `../../../` 引用 renderer 的 `types.d.ts`，IPC 变更须两个 workspace 同时 typecheck。

## 11. 数据与迁移

- **无 schema 变更**。锚点行、汇总行格式不变；设置项不变。
- **历史会话不迁移**，保持原样（含旧的多气泡历史）。
- **运行面板的「未分组」兜底组保留**（只读兼容）。后台派发退役后新数据几乎不再产生锚点外的链，但存量会话仍会命中；它同时是锚点维护失败时的呈现兜底。其注释里的动机（「leader 以 dispatch_bg 并行派发是常态」）随之过期，切片 4 更新。
- **升级时若有会话处于「后台链在途」**：旧 runtime 进程随升级退出，链按既有重启对账收敛（【任务链中断】里程碑），不唤醒队长。

## 12. 测试与回归锁

### 12.1 新增 / 强化的回归锁

1. **周期同步锁**：5 链并行 `dispatch` → 队长单回合挂起 → 全部返回后一次聚合。断言全程 `routeUserChat` 未被以 `systemKickoff` 调用；你没有补充消息时，队长只有一条顶层消息行。
2. **回执不唤醒锁**：周期进行中依次触发链终态、提交验收、裁决请求（注入失败分支）→ 三个生产者均不调用 `routeUserChat`；未内联消费的回执落库为带 `taskId` 的系统行。
3. **追问阻塞锁**：`dispatch_followup` 在回复到达前不返回；回复作为工具结果回到同一回合；重派同链时旧缓存回执被清除。
4. **`wait_chains` 准入锁**：周期链集内的在途链可等待（含上一回合留下的链）；集外的 taskId 立即返回 note；本回合已返回过结果的链、裁决等待中的链、上一回合已出结果的链命中缓存立即返回——每种都要有「不会挂起」的专项用例。
5. **回合启动周期同步锁**：会话有未闭合周期时，新回合的 `TaskConfig` 携带 `cycleCtx`，子进程等待不武装渐进超时、守卫链集非空；周期链集内所有非在途链的回执（含已消费的、裁决等待的）被重放并进入缓存，`wait_chains` 立即返回。
6. **预算收尾锁**：预算被回执追扣到 0 后收尾 → `finishReason = budget_exhausted`；在途链不被中止；挂起期间链结果只落库不唤醒。
7. **停止锁（主进程）**：`stopAll` 后链全部 `cancelled`、流全部中止（含 5 秒强杀路径）、相关人工请求 `cancelled`、锚点 `closed`、汇总卡里未验收的链记 `interrupted` 且未登记问题包、队长未收到聚合 steer、注入合批队列已清空。
8. **停止锁（界面）**：队长流式中 / 仅周期进行中 / 无任何运行 三种状态下按钮的显隐；点击调用 `ipc.session.stopAll`；气泡内无停止按钮；工具条无「结束周期」。
9. **子 agent 条目锁**：各链状态的图标与文字；等待被注入打断后条目仍显示执行中与耗时，链提交后显示等待裁决；取不到任务行时回落到工具结果状态；点击调用 `focusChain(taskId, cycleNo)` 且不渲染内联展开；派单空窗回退分组定位；定位后链卡展开。
10. **prompt 锁**：`formatDispatchHint` 不含 `dispatch_bg` / `dispatch_gather` / 「自动送达」；含「回合纪律」。
11. **退役回归**：队长工具定义不含四个已退役工具；派发事件不含 `bg` 字段。
12. **存量会话呈现锁**：含 `delegated` 段与旧系统行的历史会话按 9.5 渲染，不崩溃。
13. **队长升级锁**：队长 `request_human(relatedTaskId)` 后守卫放行、周期自然闭合、verdict 为 `escalated`；没有提问的未决链仍被拦截。
14. **人工答复分流锁**：队长回合存续时答复被注入当前回合、不产生第二条队长流；回合已结束时答复开新回合。
15. **单链停止锁**：用户停掉一条在途链 → 队长的等待以 `cancelled` 回执返回，正文含「不要重新派发」；条目显示已中断。
16. **「就此停止」锁**：续期卡点「就此停止」调用 `ipc.session.stopAll`。

回归锁必须仿真真实运行时语义（this 绑定、ID 唯一性、进程边界），错误路径与空输入各有专项用例。

### 12.2 现有测试的处置

见附录 A。

## 13. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 首条完整回复的时延等于最长的那条链（1-3 实测 48 分钟） | 等待期间气泡内每个子 agent 条目实时显示耗时与状态，过程在运行面板可看；可随时停止；周期硬超时兜底 |
| 模型仍按旧习惯调用已退役的工具名 | 工具不存在会以错误返回，模型自纠；prompt 明示；用户级 skill 与插件已清查无引用（`~/.momo-studio/skills`、`plugins`） |
| 守卫拦截前写出的终文留在气泡里，形成两段文本 | 派发结果附注引导队长先验收再写终文 |
| 预算挂起态是「队长空闲、周期进行中」的唯一状态 | 细则三条（§7 末）；停止按钮在此态仍可用 |
| 停止没有二次确认，可能误触 | 按定义「立刻停止」；按钮在输入框右下角，远离 Enter；上线后观察误触率再议 |
| 删除面大 | 分两步：先让不变量成立（切片 1–3），再清死代码（切片 4）；每个切片全量测试 |
| 心跳判死只回执失败、不杀子 agent 进程 | 既有行为，本次不改；记入后续待办 |
| 崩溃 / 错误恢复路径未重构 | 只保证恢复回合携带周期语境、不产生回执唤醒；恢复机制本身沿用既有并在验收中覆盖一次 |
| rolled 行 status 仍 streaming 时（异常数据边缘），状态行「处理中 · N 个子任务在途」随 live 更新 | 已知限制（P4-R6，不修）：P3-R15 只裁了进度行随 roll 定格，状态行仍随 live 更新；仅异常数据边缘触发 |
| 断开衔接的条目「定格」（capture-on-flip）是组件实例级快照，会话切走再回 / 列表重挂载后显示链当前态而非断开时刻 | 已知限制（P4-R9，不修）：真定格需把 roll 时刻条目视觉落数据层（后续待办）——详见 `docs/analysis/2026-11-25-single-turn-response-p3-handoff.md` §二「定格跨重挂载」 |

## 14. 实施切分（供计划细化）

| 切片 | 内容 | 完成标志 |
|---|---|---|
| **0 消费面矩阵与预览** | 按 `momo-feature-scope-rules` 落 `.omo/feature-matrices/2026-11-24-single-turn-response.md`；按 `momo-ui-preview-rules` 出 `.omo/previews/` 静态预览（输入框停止按钮、子 agent 条目七态，明暗双主题，before / after） | 矩阵落盘；预览获用户确认 |
| **1 运行时不变量** | 6.1–6.11：工具面退役、锚点门、回执不唤醒、`cancelled` 回执、`wait_chains` 泛化、追问阻塞、回合启动周期同步、守卫接通队长主动升级、人工答复注入分流、prompt、预算收尾、超时文案 | 不变量 1–5 的回归锁全绿 |
| **2 停止** | 8.1–8.4：`stopAll` 扩展、`endCycle('user')` 语义改写与 `interrupted` 结局、输入框按钮、续期卡「就此停止」、气泡按钮与「结束周期」退役 | 停止锁全绿；真实 App 验收 |
| **3 子 agent 条目** | 9.1–9.5：条目组件接入链实时状态、定位与自动展开、内联展开退役 | 条目锁全绿；预览定值逐项对照 |
| **4 清场** | 删除后台派发族死代码（`executeDispatchBg` / `executeGather` / `bgHandles` / `bgDispatchCallLinks` 等）、自动投递机器里通往唤醒的死路径、对应测试；`MessageList` 中生产不可达的 `LaneBlock` 分支；文档修订（周期模型 spec、评估备忘作废注记） | 全量测试 + typecheck 全绿；无死导出 |

切片 1 → 2 → 3 顺序执行（3 依赖 1 的状态语义稳定）；切片 0 在设计批准后立即开始；切片 4 最后。

## 15. 与既有文档的关系

| 文档 | 关系 |
|---|---|
| `docs/specs/2026-11-22-conversation-cycle-model-design.md` | §5.1 末条（`dispatch_bg` 逃生口）废止；§5.4「结束周期 → 强制聚合」改为「停止 → 立即中断，不聚合」；§8.5「结束周期按钮」由输入框停止取代；§9 退役清单中「仅保留给 dispatch_bg」「dispatch_bg 路径除外」的保留项全部转为彻底退役；§11 第 9 条随之作废 |
| `docs/analysis/2026-11-23-dispatch-dual-path-assessment.md` | 「保留两入口」结论作废；§四 B-1 软收口（兜底组「全部完成」）随后台链消失而失去触发条件，切片 4 一并清理 |
| `docs/specs/2026-11-22-dispatch-scheduling-linearization-design.md` 及 P2 / P3 计划 | 裁决协议与验收归属不变；本设计只改其回传通道（追问阻塞、不唤醒） |

## 16. 我的裁定（请逐条核对）

这些是我补的口径，你没有明确说过。不同意的直接划掉。

1. **停止不做二次确认**，也不做 Esc 快捷键。旧的「结束周期」有确认弹窗，按「立刻停止」的定义去掉了。
2. **工具条上的「结束周期」按钮退役**，由输入框停止取代。区别：停止不会让队长再做一次总结。
3. **停止的范围是当前会话**。
4. **单链停止只留在「在途任务」面板**。队长侧的 `dispatch_status` / `dispatch_cancel` 两个工具随后台派发退役。
5. **预算耗尽时已派出的子 agent 不被打断**，周期保持进行中；点「继续任务」开的新回合与原回合同属一个周期。另外把「预算扣完后静默收尾、不出续期卡」的那种情况并进了待续期。
6. **派发成功的结果末尾追加一段验收指引**（给模型看的，不影响界面）。队长对成功 / 失败的判断方式不变。
7. **队长的新回合会同步到周期现状**：拿到周期语境，并收到上一回合没来得及读的回执。这样预算耗尽后点「继续任务」，队长能直接接着验收，不会对着已经出结果的链空等。
8. **跨周期追问旧链时，旧链加入当前周期**。副作用是这条链的卡片会同时出现在两个周期的分组里。
9. **子 agent 条目沿用工具调用的行样式**，不再用现在的紫色底。历史数据里的「已派出」状态保留显示。
10. **点击条目定位后自动展开该链的过程**。
11. **周期提示「发送 = 立即送达队长」只在队长回合进行中显示**。
12. **停止补 5 秒强杀兜底**，并关闭与本会话相关的人工请求（看板上无关任务的验收卡不动）。
13. **历史会话不迁移**。
14. **停止后的汇总卡把被中断的链记为「已中断」**。汇总卡现在只有「验收 / 驳回 / 升级人工」三种结论，被停掉的链会被记成「驳回」。我加了第四种「已中断」，也不把被停掉的链登记成「待你决定」。
15. **停止时，还没来得及送达队长的那条补充消息作废**（留在历史里，可以重发）。否则它会立刻触发一个新回合。
16. **续期卡上的「就此停止」现在真的会停**。它目前只改卡片显示，不通知主进程。
17. **你从「在途任务」单独停掉一条链时，队长会收到明确的「已被用户停止，不要重派」**，条目显示「已中断」而不是「失败」。
18. **子 agent 条目显示的是链的实时状态**，不是那次工具调用的结果。否则你插一句话之后，所有条目都会错误地定格成「已完成」。
19. **队长向你提问后可以就此结束回合**。周期模型原本就是这个意图，但实现里没接上，现状是队长登记后仍被拦 3 次。
20. **你答复队长的提问时，如果队长回合还在进行，答复注入当前回合**（回应同样排在你消息下方），不会与原回合并发第二个回合。
21. **气泡只在你发消息的地方断开。** 你补充一条消息，主 agent 的回应就排在你的消息下方，占一个新气泡；回合、上下文、子 agent 都是同一个。这是现有实现（消息滚动），我沿用，并补上新旧气泡的衔接标注。

## 17. 留给实施者的决定

- 共享「会话有 agent 在运行」selector / hook 的文件位置与命名；链 → 周期号查找表抽取为纯函数的位置。
- `RunChainCard` 受控展开的 prop 形态，以及 `RunPanelFocus` 是否需要扩展字段。
- `CycleTurnContext` / `CycleReplayReceipt` 类型的落点：须主进程与子进程共用，且不引入 import 环。
- `executeWaitChains` 的内部重构方式；`interruptedChains` / `chainReceipts` 两张表的收敛方案。
- 耗时数据的来源（子流 `startedAt` 与终态事件时间；缺数据时不显示）。
- 自动投递机器的删除深度：硬约束是「链事件到 `routeUserChat` 无路径」，其余由实施者按死代码原则清理。
- 测试文件的拆分与命名；e2e `hub-distribution.spec.ts` 中依赖气泡内单链停止按钮的用例改写方式。
- 条目接入链实时状态后，「工具 N 次」与耗时从 lane-status 取值的具体字段。
- 【dispatch 回执自动送达】行的前缀是否改成更贴切的措辞。它不再伴随唤醒，字面略有出入；但改名会牵动 `SystemEventCard` 的头部解析与其测试，不改也不影响行为。
- `__resetBgStateForTest` 被 11 个测试文件引入，其中 3 个（`cycle-lifecycle` / `cycle-dispatch-barrier` / `subtask-stop-cancel-chain`）并不锁定后台派发行为。删除该符号前先改这 3 个文件的拆卸调用，否则编译失败。

## 附录 A：现有测试锁定面清点

静态清点（未运行测试，用例数为文件内计数）。分类：**A** = 整份文件都是将被退役的行为；**B** = 只有部分用例涉及退役的工具或状态；**C** = 保留，但要改语义或断言。

| 分类 | 文件数 | 用例数（约） | 处置 |
|---|---|---|---|
| A | 1 | 35 | 整份删除 |
| B | 8 | 40 | 约 15 例随 `dispatch_bg` / `dispatch_gather` / `delegated` 收敛删除，其余改写工具面 |
| C | 23 | 97（另 `wait-chains.test.ts` 12 例间接） | 约 45 例改断言；约 52 例是守卫、周期 e2e、未分组呈现的回归伞，保持 |
| 合计 | 32 | 约 172 | 直接删除约 45–50 例 |

路径前缀省略：`electron/tests/` 与 `renderer/src/`。

### A.1 直接删除（随工具或组件退役）

- `agent/dispatch-bg.test.ts`（35 例：句柄表、`executeDispatchBg`、`executeGather`、`executeStatus`、`executeCancel`）。
- `agent/runtime-orchestration-tools.test.ts`：`dispatch_bg` 路由、`dispatch_gather` 透传与报错、F2 状态回链 patch、status / cancel 用例。
- `integration/orchestration-e2e.test.ts`：bg 三连派 → gather、gather 超时 → 迟到 reply 两例。
- `agent/dispatch-title.test.ts`：`dispatch_bg:<slug>` schema 用例。
- `im/export-aggregator.test.ts`、`im/markdown-exporter.test.ts`、`lib/stream-aggregator.test.ts`：gather 回链 patch 翻终态的用例。其中 `delegated` 收敛与渲染的用例**保留**（§9.5 只读兼容）。
- `agent/interrupt-cascade-e2e.test.ts`、`agent/interrupt-ipc.test.ts` 中 `abortTurn` 的用例随 IPC 通道退役，级联断言并入 `stopAll`。
- `components/im/BubbleToolbar.test.tsx` 的 streaming 停止分支、`components/im/InputToolbar.test.tsx` 的「结束周期」二次确认流、`components/im/CycleScenario.test.tsx` 的 `endCycle` 通道形状断言。
- `components/im/DispatchChip.test.tsx`（51 例）随组件退役，重写为子 agent 条目测试；`components/im/SubAgentSection.test.tsx`（6 例）随组件删除。

### A.2 反转断言（原断言与新不变量相反）

- `agent/cycle-delivery-retirement.test.ts`：bg 逃生口「恰一次唤醒」「bg 不进锚点集」删除；followup 轮在 open 周期内恒投递 → 不唤醒；`deliverAcceptanceToPm` 周期内零唤醒保留。
- `agent/cycle-dispatch-barrier.test.ts`：「followup 重派不落新锚点不追加」→ 同周期追问幂等不追加、跨周期追问追加进当前周期。
- `agent/adjudication-routing.test.ts`、`agent/cycle-inject.test.ts`：裁决回落 `systemKickoff` 唤醒 → 落【需裁决】行、不唤醒。
- `task/acceptance-routing.test.ts`、`integration/adjudication-roundtrip.test.ts`：周期内与闭合后的【待验收】【需裁决】唤醒 → 不唤醒。
- `agent/dispatch-auto-delivery.test.ts`、`agent/dispatch-registry.test.ts`、`agent/dispatch-followup.test.ts`、`agent/dispatch-user-stop-receipt.test.ts`、`agent/dispatch-task-user-action-receipt.test.ts`、`integration/lane-attribution.test.ts`、`agent/wait-chains.test.ts`：凡断言「送达 = 落行 + 唤醒」的用例改为「落行、不唤醒」。回执行格式、「被用户停止 / 已被用户取消」标题行、A9 查重、B6 串行化中仍有意义的部分保留。
- `agent/runtime-orchestration-tools.test.ts`、`integration/orchestration-e2e.test.ts`、`agent/dispatch-followup.test.ts` 中 followup「立即返回送达确认」→ 阻塞到回复返回。
- `agent/cycle-lifecycle.test.ts`、`agent/cycle-summary.test.ts` 中「用户结束周期 → 登记问题包 + 强制聚合 + 被取消链记驳回」的用例 → 停止语义（不登记、不注入、记 `interrupted`）。
- `task/human-answer-inject` 相关用例：无条件唤醒 → 注入分流。
- `renderer/src/components/im/BudgetRenewalCard.test.tsx`：「就此停止零发送零写库」→ 调用 `stopAll`。

### A.3 换载体（验证目标不变，只是原来借后台链构造场景）

- `agent/interrupt-cascade-e2e.test.ts` 场景 2（借 `dispatch_bg` 链验证 abort 级联）、`agent/wait-chains.test.ts` 中用 `executeDispatchBg` 造句柄的两例。
- `components/im/CycleScenario.test.tsx`、`components/im/MessageList.test.tsx`、`components/im/RunPanel.test.tsx`、`components/layout/RightDock.test.tsx` 中以 bg 链验证未分组兜底组与自动切 tab 的用例：改用锚点外链的存量数据夹具构造。
- e2e `tests/e2e/hub-distribution.spec.ts` 中点按气泡内单链停止按钮的用例：改走「在途任务」面板。

### A.4 保持不动

- 守卫与周期 e2e 回归伞：`agent/cycle-closing-guard.test.ts`、`integration/cycle-closing-roundtrip.test.ts`、`integration/cycle-sync-roundtrip.test.ts`、`agent/cycle-summary.test.ts` 的守卫接线。其中 `cycle-closing-roundtrip` 场景③（没有提问的未决链被拦 3 次后升级闭合）保持，另增「登记提问后放行」的用例。
- 只把 `dispatch_bg:writer` 当样本工具名的用例（`agent/llm-provider.test.ts`、`agent/stream-relay-args-fidelity.test.ts`）。
- 只把回执行当呈现样本的 renderer 用例（`SystemEventCard.test.tsx`、`LaneBlock.test.tsx`、`lib/locate-message.test.ts` 等）。（**括注 2026-11-25**：`LaneBlock.test.tsx` 未按「保持不动」处置——控制方裁定 P4-R12，切片 4「无死导出」优先：组件生产零挂载、唯一代码引用即其自养测试，`32eb58ca` 将组件与测试一并删除，`formatAgoLabel` 迁 `renderer/src/lib/relative-time.ts`，原格式锁迁 `relative-time.test.ts`。）
- hub 跨节点委派的 `Delegated` 概念与后台派发无关，不动。

### A.5 退役后的符号级死代码

没有整份生产文件只被这些测试引用，死代码都是符号级。清点确认的无消费方符号集中在：`dispatch-wait.ts`（后台句柄表与 gather / status / cancel 执行体）、`runtime-entry.ts`（bg / gather / cancel 路由分支与 F2 回链）、`builtin-tools.ts`（两个工具定义）、`prompt-hints.ts`（两节文案）、`dispatch.ts` 的 `bg` 字段、`router-service.ts` 的 bg / followup 豁免与三处 `systemKickoff` 分支。清理落在 §14 切片 4。

> **清偿记录（2026-11-25，P4 收口回填）**：清单已全部清偿——
> - `dispatch-wait.ts` 后台句柄表与 gather / status / cancel 执行体、`handleTaskReply` bg 分支：**已随 P4 删除**（`37032a83`，含 `dispatch-bg.test.ts` 整文件与 12 个测试文件的 `__resetBgStateForTest` 拆卸链）；
> - `runtime-entry.ts` bg / gather / cancel 路由分支与 F2 回链：已随 P1 删除（`ef8d2bad`）；
> - `builtin-tools.ts` 两个工具定义：已随 P1 删除（`ef8d2bad`）；
> - `prompt-hints.ts` 两节文案：已随 P1 删除（`ef8d2bad`，改写为回合纪律）；
> - `dispatch.ts` 的 `bg` 字段：已随 P1 删除（`ef8d2bad`）；
> - `router-service.ts` bg 豁免：已随 P1 删除（`ef8d2bad`）；锚点门 followup 轮豁免：已随 P1 删除（`384c9a6b`）；回执投递 followup 轮豁免与链事件三处 `systemKickoff` 唤醒分支：已随 P1 删除（`7ca20865`——现存 `systemKickoff` 分支仅服务任务 kickoff 族〔任务启动/恢复、配额续跑、hub 任务书〕，非链事件，属合法保留）。
