# 远端会话「像本地一样操作」——设计

- 日期：2026-12-25
- 状态：已批准（负责人 2026-12-25 深夜授权「后续所有任务都按推荐方式走」——§12 的待定项与附录 A 的修订均按设计者推荐裁定）；步 1 已实施（2026-12-27，分支 `feat/remote-session-parity`——13 个任务 + 8b 全部完成并通过评审，已并入 `main@9118c755`、未合回 main；执行期裁定 82 条见附录 B5〔第 73–82 条为整分支终审与修复波，2026-12-27〕；真机验收与 hub 1.15 见 §11；2026-12-28：hub 1.15 已在本地分支实施并做过四轮双节点真机验收，见 `docs/specs/2026-12-27-remote-session-hub-1.15-design.md`，发版与 pin 升级仍待负责人）。**实施期修订 B1（2026-12-26）：主节点的数据通道从「帧」改为「原始事件复制」，§6.3 / §6.4 / §7.4 的帧路径不再是同步通道，以附录 B 为准**
- 取舍一句话：**「主节点对子节点的会话不再是一个只读监控面板——子节点是正本、主节点留一份按事件序号对齐的副本，界面直接用本地的消息列表和输入框；控制通道是新开的一组 `session.*` 方法，不是把任务做成永不结束」**
- 上游：负责人 2026-12-25 头脑风暴（主从模式下主节点要能直接向子节点发起会话；委派任务结束后会话要能继续；「跟本地会话一样……无感操作」）。静态预览 `.omo/previews/2026-12-25-remote-session-parity.html` 已获负责人确认（「没有问题」），定值见 §9。消费面矩阵 `.omo/feature-matrices/2026-12-25-remote-session-parity.md`。
- 前置依赖：momo-hub 发一版（协议 1.14.0 → 1.15.0），契约见 §6。hub 是另一个仓（本机 `~/dev/AiProject/momo-hub`，`packages/hub` 为服务端、根 `src` 为协议）；studio 三步先行，hub 侧在本地分支实现，推送与发版由负责人决定（§10）。
- 评审：附录 A 为实现者评审（2026-12-25）后的修订 R1–R14。

## 1. 背景

负责人报的三处问题，读码后对应的现状：

| # | 负责人说的 | 现状（读码确认） |
|---|---|---|
| ① | 「感觉不是在操作一个本地会话，而是仅仅可以监控远端一个操作」 | 外派任务的跟踪会话走另一套面板：`RemoteSessionPanel`（自己滚动、不虚拟化、离线时整列压到 60% 透明）+ `RemoteSteerComposer`（纯文本「补充指令」，上限 4000 字）。本机的任务执行会话用的是 `MessageList` + 悬浮输入框，两边不是一套 |
| ② | 「无法直接新建一个远端会话，只能通过任务委托」 | hub 协议只有任务形的通道：`task.delegate / steer / answer / intervene / accept …`，外加只读的 `view.*`。没有「让子节点的智能体跑一轮」的方法 |
| ③ | 「任务结束后这个会话就无法继续了」 | 任务终态后输入框锁成「任务已结束」。`task.steer` 只对在途任务有效（hub 对终态任务回 conflict）；主进程 `sendUserMessage` 对非终态 `out` 行另有只读闸。任务结束后既没有通道，也没有界面 |

两条已有的通路，是这次能做小的事实基础：

- **上行已通**：子节点把执行会话聚合成帧（正文 / 工具 / 指令），每 500ms 经 hub 推给订阅方（`ViewServer.tick`，`view.tail` → `view.appended`，协议 1.13 的帧形态）。思考事件在聚合时被有意丢弃（`view-frames.ts:124-127`，当时的 D2 裁定）。
- **子节点「发一条消息」是现成的**：`sendUserMessage`（`session-service.ts:355`）——有回合在跑时注入当前流，没有就开新回合，与本机同一套规则。`handleTaskSteered`（`remote-intervene-bridge.ts:897`）已经在用「空闲时收到远端指令就开新回合」的语义，挡在中间的是 hub 对终态任务的校验。

## 2. 目标 / 非目标 / 反目标

**目标**

1. 远端会话与本地会话是同一套界面：同一个消息列表（含长会话虚拟化、回复组、工具芯片、系统卡）、同一个悬浮输入框。
2. 委派任务的会话在任务结束后可以继续：下一条消息在子节点同一个会话里开新一轮，算普通对话，不新建任务、不再验收。
3. 可以直接新建远端会话，不必先建任务。
4. 思考内容不传输，留一个与本地同款的「思考中…」占位。
5. 子节点离线时主节点照样读得到历史，历史能一路翻到头。
6. 远端回合里智能体发起的授权 / 提问 / 手动操作请求，能到达主节点并由主节点答复。

**非目标**

- 不改任务生命周期、派发链、周期引擎、两段式验收。
- 不改 `task.*` 协议的既有语义；`task.steer` 只作降级通道保留。
- 第一版不做：输入框工具按钮（@Agent / @技能 / @文件 / @会话 / @任务）、标题胶囊换对象、切会话临时模型、右侧「运行」面板、展开思考正文、逐字推送（仍是约 500ms 一拍）。
- 不在子节点上删主节点发起的会话，也不在主节点上删子节点的会话（各管各的）。

**反目标**

- 把远端会话做成「一直不收口的委派任务」，靠 `task.steer` 传消息。
- 远端会话在主进程走本地路由（`sendUserMessage` → `RouterService`）：远端会话没有本地成员，任何本地路由都是错的。
- 给远端会话伪造本地 `session_members` 行，让它「看起来像本地会话」——那会把本机的开机恢复、模型芯片、成员启停全部带到远端会话上。
- 为了对齐子节点的时钟，改本地行的排序键；或用子节点的消息 id 以外的键做幂等。
- 保留第二套远端渲染路径（新界面之外再留一个旧面板）。
- 在协议包发布前把 `session.*` 写进生产代码的正式 import 面。
- 让子节点向旧 hub 发新帧种（旧 hub 对未知 `kind` 整批回 `bad_request`，子节点游标不推进，该会话的实时流对所有查看者冻结）。

## 3. 方案取舍

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| **甲 · 新开「远端会话」通道 + 主节点留副本** | hub 加 `session.*` 方法；子节点跑普通会话回合；主节点把帧落进自己的消息表，界面用本地组件 | 要发一版 momo-hub；副本要定同步规则 | **选它**（负责人 2026-12-25「没有问题」） |
| 乙 · 远端会话 = 一直不结束的委派任务 | 不加新方法，消息走 `task.steer`，教子节点空闲时开回合 | hub 的账本、超时、断线恢复全按「任务会结束」设计；限 4000 字纯文本；语义拧着 | 不选 |
| 丙 · 只换界面，不落库 | 帧留在内存，历史每次向子节点拉 | 离线读不了历史（与预览矛盾）；长会话不虚拟化；搜索与导出看不到 | 不选 |

甲里的连带裁定（负责人已确认前两条，其余按授权由设计者定）：

- 子节点上这就是一个普通会话：子节点的所有者在自己的界面里看得到，也能插话和停止。
- 子节点的「接受任务委派」开关（`HubDelegationSettings.acceptTasks`）同时管这件事，不另加开关。
- 三步都做，顺序「看与说」→「请求转发」→「直接新建」（§10）。
- 会话列表不给远端会话加标记（预览未含，§11）。

## 4. 总览

```
主节点（发起方）                                      hub（1.15）                 子节点（执行方）
────────────────────────                            ────────                   ──────────────────────
悬浮输入框 ─ session:send ─▶ 远端会话引擎 ─ session.send ─▶ 校验：组长 → 组员 ─▶ session-server 应答
                            （主进程新模块）              （lf 组；离线 node_offline）   ├ 登记/校验会话
                                                                                      ├ insertMessage(id=clientMessageId) + 直落行事件
                                                                                      └ sendUserMessage（有回合→注入，否则开新回合）
本地 messages / message_events ◀── 投影器 ◀── view.appended（帧，500ms 一拍）◀── view.tail ▲
        │                                                           view.messages（补拉/翻历史）│ ViewServer
        ▼                                                                                    └ 帧聚合器（message/thinking 帧；按 hub 版本门控）
session:message / session:message_event_batch（既有推送，形状不变）
        │
        ▼
MessageList + 悬浮输入框（本地组件，零新渲染路径）
```

> 实施期修订 B1：上图「view.appended（帧）→ 投影器」一段已被「`session.events`（原始事件分页，主节点拉取）→ 复制器」取代，见附录 B。

三个不变量：

1. **子节点是正本**。主节点上的行是副本，只增不删（对端删消息不传播）；副本按对端事件序号（`seq`）对齐，落后多少都能从 `last_remote_seq` 续上。
2. **渲染层不新增数据通路**。副本写进 `messages` / `message_events`，推送用既有的 `session:message` 与 `session:message_event_batch`；渲染层只多「远端模式」的几处闸，不多一条取数路径。
3. **主节点自己的消息只落一次**。发送前主节点生成消息 id，经 `clientMessageId` 透传，子节点用同一个 id 落行；回流的 `user` 帧按 id 幂等，不产生第二条。

## 5. 术语

- **远端会话**：主节点上绑定到某个子节点会话的本地会话（`session_remote_bindings` 有一行）。分两种来源：`delegation`（委派任务的跟踪会话，升级后自动转成远端会话）与 `direct`（经发起器「运行在」直接新建）。
- **对端**：远端会话所在的子节点。
- **帧**：`view.tail / view.appended` 里的 `ViewFrame`，按 `frameId` 整帧替换的快照。
- **直落行**：不经流式事件、由 `insertMessage` 一次写成完整正文的消息行——owner 行（用户消息）与 system 行（里程碑 / 模型提示等）。
- **投影**：把帧写成本地 `messages` / `message_events` 行的过程。

## 6. 协议增量（momo-hub 侧契约）

本节是写给 hub 仓的契约。studio 侧在协议包发布前用本地镜像常量（`hub/session-wire.ts`，与 `view-wire.ts` / `mirror-wire.ts` 同款先例），发布后切 import。

### 6.1 版本与门槛

- `PROTOCOL_VERSION`：`1.14.0` → `1.15.0`。
- 新增 `SESSION_RPC_REQUIRED_MINOR = 15`，`METHOD_REQUIRED_MINOR` 登记 §6.2 的六个方法；低于 15 的节点调它们回 `unsupported_method`。
- 新增 `VIEW_FRAME_EXT_REQUIRED_MINOR = 15`：§6.3 的新帧种与新字段的门槛。
  - **子节点按 hub 版本门控**：`hubProtoVer < 1.15` 时一个新帧种、一个新字段都不发——旧 hub 对未知 `kind` 整批回 `bad_request`，子节点游标不推进（`view-server.ts:565-570`），该会话的实时流对所有查看者冻结。
  - **hub 按订阅者版本剥除**：订阅方协议 < 1.15 时，hub 在 `view.appended` 里丢掉 `message / thinking` 帧、剥掉新字段再转发（hub 保存了每条连接 hello 上报的 `peerProtoVer`，`packages/hub/src/groups.ts:285-292` 同源）。

### 6.2 方法与事件

| 方向 | 名称 | 载荷 | 应答 |
|---|---|---|---|
| 组长 → 组员 | `session.open` | `{ groupId, targetNodeId, workspaceName, target, title? }`。`target` 与任务书的执行编排同形：`{ agentSlug }` 或 `{ team: { members: [{ name, isLeader }] } }` | `{ session: { sessionId, title, agents: [{ slug, name, isLeader, modelName? }] } }` |
| 组长 → 组员 | `session.send` | `{ groupId, targetNodeId, sessionId, body, clientMessageId }` | `{ accepted: true, mode?: 'turn' \| 'steer', agents? }`（`mode` 取不到判据时省略，§7.1） |
| 组长 → 组员 | `session.stop` | `{ groupId, targetNodeId, sessionId }` | `{ ok: true }` |
| 组员 → hub（事件 `session.intervention` 定向组长） | `session.intervene` | `{ groupId, ownerNodeId, sessionId, intervention }`。`intervention` 沿用 `InterventionRequest`（`interventionId / runNo / kind / title / prompt / payload? / options? / deadlineAt?`，`kind ∈ tool_gate | question | manual_action`） | `{ ok: true }`。hub 把 intervention 记进该会话的待达清单（内存态，与任务账本同一寿命），组长在线即定向，不在线留着 |
| 组长 → hub（不转发） | `session.interventions` | `{ groupId, sessionId }` | `{ interventions: InterventionRequest[] }`——该会话仍待达 / 仍 pending 的请求；主节点重连后对账用 |
| 组长 → 组员（事件 `session.interventionAnswered`） | `session.answer` | `{ groupId, targetNodeId, sessionId, interventionId, answer }`。`answer` 与 `task.answer` 同形 | 沿用 `TaskAnswerRes` 的 `disposition`（`granted / denied / stale / answered`）；hub 同时把它从待达清单移除 |

**hub 侧校验**（与 `task.delegate` 同口径）：

- 组必须是 leader-follower 组，调用方必须是组长，目标必须是在线组员；不满足回 `forbidden`，目标离线回 `node_offline`。
- 定向到组员的 `req` 不携带原始节点 id（信封没有 `from`），组员信任 hub 的授权——与 `view.*`、`task.answer` 今天一致。
- `session.intervene`：发送方须是该组成员，`ownerNodeId` 须是该组组长。
- 错误码沿用现有集合（`bad_request / not_found / forbidden / conflict / node_offline / unsupported_method …`）。

### 6.3 帧增量（全部可选，旧节点不带）

> **已被附录 B1 取代**（2026-12-26）：同步通道不再走帧，hub 1.15 不需要放行这些帧种与字段。聚合器侧的能力已实现为默认关闭的可选能力（`view-frames.ts` 的 `ext`），当前没有消费者；本节保留作该能力的定义。

```ts
interface ViewFrame {
  frameId: string;
  seq: number;
  at: number;
  role: 'user' | 'assistant';
  kind: 'text' | 'tool' | 'user' | 'steer' | 'message' | 'thinking'; // 新增 message / thinking
  content?: string;
  streaming?: boolean;
  tool?: ViewToolFrame;
  messageId?: string;          // 新增：tool / thinking / message 帧所属的对端消息 id
  senderSlug?: string;         // 新增：assistant 帧——对端智能体 slug
  senderName?: string;         // 新增：assistant 帧——对端智能体名（主节点本地查不到 slug 时兜底显示）
  origin?: 'owner' | 'local';  // 新增：user 帧——owner = 经 session.send 发来；local = 子节点本机输入
  system?: boolean;            // 新增：正文帧来自对端的系统行（里程碑 / 模型提示等）
  status?: 'streaming' | 'done' | 'failed' | 'aborted'; // 新增：仅 message 帧
  error?: string;              // 新增：仅 message 帧，终态为 failed 时的原因
}
```

| 新帧 | `frameId` | `seq` | 语义 |
|---|---|---|---|
| `message`（生命周期帧） | `msg:<messageId>` | 该消息首事件的 rowid | 一条对端 agent 消息开始即发出；流式期间每拍重发 `status:'streaming'`；终态后 `status` 落定、不再变化。**不带正文**；失败时带 `error` |
| `thinking`（占位帧） | `think:<messageId>` | 最近一个思考事件的 rowid | 该消息出现过思考即发出；`streaming:true` = 最近事件是思考增量且消息未终态。**不带内容** |

这些东西各解决一个问题，不用它们就得靠猜：

- 没有生命周期帧，主节点分不清「回合已开始、还没出字」与「什么都没发生」，也不知道只有工具调用的回合何时结束。
- 没有生命周期帧上的 `error`，失败原因到不了主节点——对端的错误气泡是一行只有 `final{status:'failed', error}` 的消息（`stream-relay.ts:336-362`），没有正文事件就不出正文帧。
- 没有 `messageId`，工具帧挂不到消息上（工具帧的 `frameId` 是调用 id）。
- 没有 `senderSlug`，团队会话里所有回复看起来像同一个人。

**hub 的 `view.tail` 校验是白名单、逐字段重建**（`packages/hub/src/remote-view.ts:53, 102, 117-131`）：不在白名单里的字段与新 `kind` 会被静默丢掉。1.15 必须逐项放行，漏一项等于那一项没做：

- `FRAME_KINDS` 加 `message`、`thinking`。
- 帧级字段加 `messageId / senderSlug / senderName / origin / system / status / error`（各有类型与长度上界）。
- `view.messages` 的帧页应答是透传的（`viewHandler`），不需要改校验。

### 6.4 帧页契约（子节点 `view.messages`，`wire: 2`）

> **与同步通道无关**（附录 B1）：帧页按序号开窗仍已实施，它是给既有「查看节点工作空间」查看器的修复（历史可翻到头、深帧不再冻结），不在远端会话的数据通道上。hub 侧不需要改帧页校验（应答透传）。

现状：帧页永远从「该会话最新 2000 个事件行」的尾窗里过滤（`ViewServer.assembleFramePage`）。向后翻到窗口尽头回空页、向前补拉缺口超过 2000 行时中间静默缺失——两条都让「历史翻到头」与「落后多少都能续上」落空。

1.15 起子节点的帧页按序号开窗，两个方向都保证整帧（做法见 §7.1.2）。应答形状 `ViewFramePage { frames, hasMore }` 不变。

### 6.5 生产者 / 消费者

| 新东西 | 生产者 | 消费者 |
|---|---|---|
| `session.open / send / stop` 请求 | 主节点远端会话引擎（§7.5、§7.9） | 子节点 `hub/session-server.ts`（§7.1） |
| `session.intervene` 请求 | 子节点干预桥（§7.8） | hub → 事件 `session.intervention` → 主节点镜像消费 |
| `session.interventions` 请求 | 主节点重连对账（§7.8） | hub（读待达清单） |
| `session.answer` 请求 | 主节点 `answerHumanRouted` 的会话键分支（§7.8） | hub → 事件 `session.interventionAnswered` → 子节点既有 `handleInterventionAnswered` |
| `message / thinking` 帧与七个新字段 | 子节点 `hub/view-frames.ts`（按 hub 版本门控） | 主节点投影器（§7.4） |
| 直落行事件 `direct_body` | 子节点 `insertMessage` 之后的事件_sink（§7.1） | 子节点自己的帧聚合器（默认分支按 `payload.body` 出帧） |
| `clientMessageId` | 主节点发送路径生成 | 子节点落 `messages.id` → 帧的 `frameId` → 主节点投影器幂等键 |

## 7. 设计

### 7.1 子节点：登记表、三个应答器、直落行事件化

**登记表**（迁移 100）：

```sql
CREATE TABLE session_remote_owners (
  session_id     TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  owner_node_id  TEXT NOT NULL,
  group_id       TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);
```

一行 = 「本机这个会话由某个组长远程驱动」。写入时机：

- `session.open` 建会时。
- 委派建会时（`createDelegatedSession` 之后，`owner_node_id` 取委派记录的 `byNode`）。
- 启动回填：升级前建的委派执行会话，按 `hub_delegations` 记录的 `sessionId / byNode` 补行。

**`session.open`**：`acceptTasks` 关 → 拒；按名找工作空间；按 `target` 解析智能体（单智能体按 slug，团队 / 组合按名——与 `DelegationRunPorts.resolveAgentInstance / resolveAgentInstanceByName` 同两个函数）；`createCollabSession(wsId, title ?? null, target)`（`kind` 取默认 `chat`，不建任务行）；写登记行；广播 `session:listChanged`（子节点界面上立刻看得到）；回 `sessionId / title / agents`。不开回合。

**`session.send`**：`acceptTasks` 关、会话不存在、会话不在登记表 → 拒；`body` 去空白后非空且 ≤ 32 KiB；`clientMessageId` 是合法 UUID（非法则子节点自生成，降级为无幂等键）。然后走 `sendUserMessage` 的**远端来源**形态（§7.1.1）。应答在消息落库、派发完成之后立刻返回，不等回合结束。

`mode` 不是现成的：`routeUserChat` 返回 `Promise<void>`，内部还有排队与拉起失败分支。子节点在调 `sendUserMessage` 之前，用 RouterService 判定「会话有在途流」的同一判据先看一眼：有在途流 → `mode:'steer'`，否则 `mode:'turn'`；取不到判据就省略 `mode`，主节点按「已发送、等第一个生命周期帧」处理（§7.5）。

**`session.stop`**：`RouterService.stopAll(sessionId)`——与本机停止按钮同一入口、同一语义（停本会话全部 agent）。

#### 7.1.1 `sendUserMessage` 的远端来源形态

新增可选入参：

- `messageId`：调用方给定的消息 id（透传到 `insertMessage` 的 `id`）。
- `remoteOrigin: true`：跳过两个人话语义钩子——冲突检测与 `#T` 激活（跨节点的任务号没有意义，和 `systemKickoff` 跳过它们是同一个理由）——并把消息行的 `source` 记为 `'hub'`，帧聚合器据此填 `origin:'owner'`。

路由语义**不变**：不带 `systemKickoff`，所以有回合在跑时注入当前流并带回应义务，没有时开新回合。既有只读闸（`hasActiveOutboundTask`）对子节点上承接外派的会话不触发（那是 `out` 行，子节点上是 `in` 行）。

#### 7.1.2 直落行事件化（仅登记会话）

**问题**：帧只从 `message_events` 聚合（`view-server.ts:129-138` 是内连接），而 owner 行与 system 行只 `insertMessage`、不写事件——今天它们一帧都不产生（`view-frames.ts:199-216` 的「直落行」分支只有单测喂过）。不补这一步，子节点所有者说的话、子节点上的系统卡、`session.send` 那条的回流全都不会出现在主节点。

**做法（写侧）**：`insertMessage` 之后有一个单点的插入后挂钩；对登记在 `session_remote_owners` 里的会话，owner 行与 system 行落库时追加一条带正文的事件：

- 事件类型 `direct_body`，载荷 `{ body }`。子节点自己的流式聚合器不认识这个类型、直接忽略——子节点界面对这些行零变化；帧聚合器的默认分支按 `payload.body` 出帧。
- `seq` 是真实 rowid，尾部推送与翻页自然覆盖，不需要另开游标。
- 挂钩只做一次按主键的登记查询；挂钩里任何失败只记 warn，绝不影响消息行落库。

实现者须验证：子节点界面对登记会话的 owner / system 行渲染零变化；事件压缩、会话重建、记忆提取等读 `message_events` 的地方对 `direct_body` 无不良反应。

**帧页按序号开窗**（同一处改动）：`assembleFramePage` 不再读尾窗，改成从请求的序号起读：

- 向前（`afterSeq`）：读 `rowid > afterSeq` 升序的一窗事件，聚合成帧，按 `seq` 过滤；不足一页就继续往后读，直到凑够 `limit` 帧或读尽。
- 向后（`fromSeq`）：读 `rowid < fromSeq` 降序的一窗事件，聚合成帧；**丢掉没被整窗覆盖的帧**（帧的首事件落在窗口之前——帧的首事件 rowid 聚合器内部已有，不必上协议）；丢完不足 `limit` 帧就继续往前读。返回整帧与 `hasMore`。
- 最新一页（`fromSeq = 0`）：从会话末尾向前，同向后规则。
- 单次读取有行数上界（防 DoS），到上界仍凑不够就返回已有的整帧并置 `hasMore: true`。

这样两个方向都不存在静默缺口，§7.4 原先的「缺口标记」不再需要。订阅种子里「已开始、未终态的帧」那次全量聚合（`subscribe` 里的 `openStarts`）仍读尾窗，不变。

### 7.2 主节点：绑定表

```sql
CREATE TABLE session_remote_bindings (
  session_id        TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  origin            TEXT NOT NULL CHECK (origin IN ('delegation','direct')),
  node_id           TEXT,                       -- 对端节点；组内调度派发在定位到执行节点前可为空
  group_id          TEXT NOT NULL,
  workspace_name    TEXT NOT NULL,              -- 对端工作空间名（与本空间同名）
  remote_session_id TEXT,                       -- 对端会话 id；定位中为空
  agents_json       TEXT,                       -- [{ slug, name, isLeader, modelName }]，取自 open / send 应答
  gone              INTEGER NOT NULL DEFAULT 0, -- 对端会话已不存在
  last_remote_seq   INTEGER NOT NULL DEFAULT 0, -- 已落库的最大对端事件序号（向前补拉的锚点）
  history_exhausted INTEGER NOT NULL DEFAULT 0, -- 向前翻历史已翻到头
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_session_remote_rsid ON session_remote_bindings(remote_session_id) WHERE remote_session_id IS NOT NULL;
CREATE INDEX idx_session_remote_node ON session_remote_bindings(node_id);
ALTER TABLE human_requests ADD COLUMN remote_session_ref TEXT;  -- 第二步用，见 §7.8
```

- 不新增 `sessions.kind`：该列有 `CHECK (kind IN ('chat','task_execution'))`（`storage/migrations/index.ts:658`），SQLite 改 CHECK 要重建被多张表引用的 `sessions`，风险与收益不成比例。委派来源沿用 `task_execution`，直接新建是 `chat`。「是不是远端会话」只看绑定表。
- 新表带 `session_id` 归属键并 `ON DELETE CASCADE`（归属审计锁的出路一），不进 `OWNED_ROWS`；`remote_session_ref` 不是归属键。
- `remote_session_id` 上的唯一索引是帧的路由键：`view.appended` 不带来源节点 id，只能按对端会话 id 找到绑定行（协议 `ViewAppendedEvent`）。
- 在线与否不落库：`live / offline` 是运行态，渲染层从 hub store 的在线集合现算（§9）。

### 7.3 主节点：会话摘要与只读语义的翻转

`SessionSummary` 新增可选字段（旧载荷与存量夹具缺省为「非远端」）：

```ts
remote?: {
  origin: 'delegation' | 'direct';
  nodeId: string | null;
  nodeName: string | null;
  workspaceName: string;
  state: 'pending' | 'live' | 'gone';   // pending = 还没定位到对端会话；gone = 对端会话已不存在
  agents: Array<{ slug: string; name: string; isLeader: boolean; modelName: string | null }>;
} | null;
```

- `readOnly` 的派生从 `delegationRole === 'out'` 改为 `delegationRole === 'out' && remote == null`（`im/session-ops.ts:596`）。两处摘要构造（`getSessionsForWorkspace` 与 `session.ipc.handlers.ts:185`）同口径，用契约测试绑住。
- 渲染层 `activeSessionReadOnly`（`session.store` 的四处 `sessionMembersReadOnly`）对远端会话恒 `false`：远端会话没有本地成员，按成员数判会误判成只读。`lib/member-status.ts` 的表达式本身不动。
- 新增单源 `renderer/src/lib/remote-session.ts`：`isRemoteSession(summary)`、`remoteOnline(summary, hubState)`。渲染层判「远端 / 在线」一律经它。
- 主进程两处闸的判据从「非终态 `out` 行」换成「远端绑定会话（任意状态）」：`sendUserMessage` 的发送闸（`session-service.ts:385-396`）、切会话模型的守卫（`session-ops.ts:778`）。

### 7.4 主节点：投影器（帧 → 本地行）

> **已被附录 B1 取代**（2026-12-26）：主节点改走「原始事件复制」，本节的帧投影规则不再实施；其中仍然有效的约定（`created_at` 单调钳制与首次同步例外、旧指令去重、流 id、`source='hub'`、`last_remote_seq` 落库后才推进、不触发本机断网检测）已并入附录 B 的复制器规则。

纯逻辑住 `hub/remote-session-projector.ts`，写入经既有原语（`insertMessage`、`MessageEventBuffer.append`），不另开落盘路径。`insertMessage` 增一个可选入参 `createdAt`（缺省 `now`，既有调用方零变化）——它今天恒写当前时刻（`repo.ts:104, 131-132`），而镜像行要落对端时间。

| 帧 | 本地落点 | 幂等 / 追加规则 |
|---|---|---|
| `message` | `messages` 行：`id = messageId`、`sender = 'remote-agent:<senderSlug>'`（无 slug 时 `'remote-agent:<senderName>'`）、`status` 按 `status` 映射；终态为 `failed` 且带 `error` 时追加 `final { status:'failed', error }`（本机错误气泡读的就是它） | 按行 id 幂等；`status` 只朝终态走 |
| `thinking` | 该行的事件 `remote_thinking { state: 'start' \| 'end' }` | 每个 message id 的每种状态各一条 |
| `text`（agent，`frameId = <messageId>` 或 `<messageId>#<n>`） | 该行的事件 `text_delta { delta, remoteSeq }`；`streaming:false` 时追加 `final` 并把行置终态 | 新内容以本地已聚合正文为前缀 → 只追加后缀；不是前缀（对端按 `final.body` 整体替换过）→ 删掉该段本地事件、整段落一条 |
| `text`（`system: true`） | `messages` 行 `sender='system'`、正文 = `content`（界面走既有 `SystemEventCard`） | 按 `frameId` 幂等 |
| `user` / `text`（role = user） | `messages` 行 `sender='owner'`、`status='done'`、正文 = `content` | 按 `frameId`（= 对端消息 id）幂等——自己发的那条已在本地，跳过。`origin:'local'`（子节点本机输入）的行 `sender='remote-operator:<nodeId>'`，显示名取节点名 |
| `tool` | 挂到 `messageId` 行：`tool_call_start { toolName, callId, argsExcerpt }` / `tool_call_result { callId, result, success, truncated }` | 按 `callId` 各一条；镜像事件**不带** `isDispatch`（对端子 agent 的嵌套回复没有本地行，不能走嵌套渲染） |
| `steer` | 忽略 | 每条插话在对端都有一条 owner 行，直落行事件化后以 `user` 帧到达；`steer` 帧是它的事件形态，落两次就重复 |

约定：

- **事件载荷的形状**照既有约定（`storage/messages/event-projection.ts` 与 `renderer/src/lib/stream-aggregator.ts`），实现前逐类核对，不新造字段名。
- **工具芯片的保真度**：帧里的工具只有 `name / argsExcerpt（≤200 字）/ result（≤800 字）/ success / truncated`。参数只有摘要、结果到上限就截断，这是帧的边界（`TOOL_RESULT_WIRE_BUDGET = 800`）。聚合器把 `argsExcerpt` 原样透传给 `ToolCallChip`（芯片本就支持 `argsExcerpt` 字符串）；镜像消息上「展开拉全量」不出现——本地库里只有帧带来的那一段。记入已知限制（§11）。
- **`created_at` 取对端时间并做会话内单调钳制**：向前追加的行不早于该会话已落库的最大 `created_at`；向前翻历史拉回的旧行不晚于已落库的最小 `created_at`。对端时钟偏了只影响显示的时刻，不影响顺序**〔2026-12-29 订正：只在主节点不往会话里写行时成立——直发消息与里程碑用本机时钟，对端时钟超前时会被排到实际更早的镜像行之前；自附录 C 起按往返中点估偏移并换算〕**。`listOlderMessages` 的复合游标 `(created_at, rowid)` 因此稳定。
- **首次同步例外**：`last_remote_seq = 0` 的那一轮（这个会话从没同步过）用对端真实时间、不钳到本地最末行，期间不推送，落完一次性推；`session:getMessages` 即使本地已有行也等它（上限 3 秒）。否则存量跟踪会话首同步拉回的全部镜像行都会被钳到本地已有系统卡之后，且落库后不可恢复（渲染层 `receiveMessage` 只在末尾追加）。同一轮里做**旧指令去重**：升级前主节点发的补充指令在本地是「【发起方指令】…」系统行，镜像回来会是一条同文的 owner 行——正文与某条本地系统行（去掉前缀后）相同的 `origin:'owner'` 帧跳过。
- **流 id**：镜像行的 `stream_session_id = 's-remote-<messageId>'`，`parent_stream_session_id` 恒空（不嵌套）。
- **`source`**：镜像行记 `'hub'`。主进程 `MessageRow.source` 的类型并集补上这个值（渲染层 `ImMessage.source` 已有），实现时核对全部按 `source` 分支的地方。
- **`last_remote_seq`** 在一批帧全部落库之后才推进到这批的最大 `seq`。
- **不触发本机的断网检测**：渲染层 `stream.store.applyEventBatch` 有「工具结果像沙箱断网所致 → 弹网络信任卡」的检测（`stream.store.ts:88`）。镜像来的工具结果事件要绕开它——镜像事件带标记或按远端会话整体放行，实现者定，补一条反向用例。
- 旧于 1.13 的 hub 没有帧，`view.appended` 里是 legacy 文本行：按纯文本投影（有正文就落 `text` 行，工具行落成「调用工具 X」的系统行），保住「离线可读」这一条。

### 7.5 主节点：引擎（定位 / 订阅 / 补拉 / 发送 / 停止）

住 `hub/remote-session-engine.ts`，连接生命周期与 `ViewServer` 同款（模块级单例，连接重建不换实例）。

**定位（把对端会话 id 绑上）**

- 委派来源：`ensureTrackingSession` 建跟踪会话时同时写绑定行（`origin='delegation'`，`remote_session_id` 为空）。对端会话 id 有两个来源，谁先到用谁：进度拍 `hub:taskProgress` 的 `sessionId`（最早）；对端 `view.sessions` 里带相同 `delegationId` 的那一行（现渲染层 store 的做法，迁到主进程）。（委派记录 `hub_delegations` 只在执行侧写、记的是执行侧的本机会话 id，主节点上没有这个来源。）
- 启动回填：给升级前就有的 `out` 行执行会话补绑定行（接替 `backfillTrackingSessions` 的一部分职责）。

**帧的路由**：`view.appended` 按它带的 `sessionId` 查 `remote_session_id` 的唯一索引找到绑定行；查不到（没绑定 / 已解散）丢弃并记 debug。

**订阅**

- 需要订阅的情形只有两种：界面上正看着这个会话（渲染层挂载时调 `session:setRemoteViewed`），或本机刚发了一条消息、回合还在途。
- 回合落定且没被看着 → 退订。对端每个订阅每 500ms 读一次库，不看的时候不占对端资源。
- hub 断开或对端下线时 hub 已注销订阅；恢复后重新订阅并补拉。触发点：hub `online`（`onStateChange`）、对端 `node.online`、会话被打开。

**补拉**

- 订阅成功后从 `last_remote_seq` 起用 `view.messages { wire: 2, afterSeq }` 向前拉，直到短页。§7.1.2 之后每一页都从请求的序号开始，没有缺口。
- `session:getMessages` 对远端会话：命中首次同步例外时等它；否则先返回本地行，本地一行都没有且在线时等第一页（上限 3 秒）再返回，避免先闪一个空会话。
- `session:loadOlder` 对远端会话：本地还有更早的行就返回本地；本地翻完了、`history_exhausted = 0` 且在线，用最早一条镜像行记的对端序号做 `fromSeq` 向对端拉一页，投影后返回；对端回空页则置 `history_exhausted = 1`。离线时返回空页。

**发送**（`session:send` 对远端会话的分支）

1. 预检：hub 在线、对端在线、`remote_session_id` 已绑、对端与 hub 协议 ≥ 1.15、`gone = 0`。不满足直接抛人话（与本地发送「目标不可用则零副作用」同一纪律）。
2. 正文带引用上下文（文件 / 技能 / 会话 / 任务 / 图片）→ 拒绝：「远端会话暂不支持引用，请只发文字」（输入框此时不提供这些按钮，这里是兜底）。
3. 生成 `clientMessageId`，调 `session.send`。
4. 应答成功后本地落 owner 行（`id = clientMessageId`）、`touchSessionLastMessage`、首条消息命名（`applyFirstMessageTitle`，直接新建的会话由此得名）、推送 `session:message`；刷新 `agents_json`；保持订阅，并记「回合在途」。

先 RPC 后落行：多等一个往返，换来失败时不用回滚已落的消息行。自己那条的 `user` 帧回流时行已存在，按 id 跳过（不变量 3）。

**停止**（`session:stopAll` 对远端会话的分支）：调 `session.stop`。

**回合在途**：发送应答到达时置位；若应答带 `mode:'steer'`，在途状态沿用发送前的（本来就有回合在跑）。该会话所有 agent 行都到终态、或对端离线、或超过一个宽限期仍无任何帧时清除。停止按钮与「执行中」指示在「回合在途」或本会话有 `streaming` 行时出现，并且**只在对端在线时生效**（§7.6）。

**状态变化的通知**：不新增推送。会话行不变；在线与否渲染层现算；回合状态走既有的消息行与事件推送。

### 7.6 生命周期

| 场景 | 行为 |
|---|---|
| 主节点解散远端会话（`session:delete`） | 退订（尽力而为）→ 走既有 `deleteSessionOp`（停流、墓碑、删行）。绑定行随 `sessions` 级联。**不通知对端**，对端会话保留 |
| 删除工作空间 | 绑定行级联；不发任何远端调用 |
| 对端会话被删 | 下一次订阅 / 拉页回 `not_found` → `gone = 1` → 输入框禁用并说明「对端会话已不存在」；本地历史照常可读 |
| 应用退出 / hub 停止（`stopHub`） | 引擎销毁：清订阅登记与在途标记，不等任何在途请求 |
| 主进程重启 | 开机清扫 `sweepStaleStreaming`（`task/resume.ts:72-76`）今天不分来源，把所有 `streaming` 行标失败并追加 `final`——**镜像行要排除**（`source='hub'`），否则「`status` 只朝终态走」与「重开后回到流式态」都做不到。「回合在途」标记丢失，不恢复；重新打开会话时补拉，对端若还在跑，`message` 帧的 `status:'streaming'` 让镜像行保持流式，停止按钮随之出现。对端离线时残留的 `streaming` 镜像行不被改写，界面上按「对端离线则不显示执行中」处理（§7.7） |
| 已删会话的迟到事件 | 镜像写入的是本机自己的行；会话已删时外键失败，由事件缓冲既有的自愈处理（`MessageEventBuffer.flush`），不需要新的拦截 |

### 7.7 渲染层：远端模式的几处闸

逐点裁定见消费面矩阵 B 组。要点：

- `MiddlePanel` 删除 `kind === 'task_execution' && !localExecution → RemoteSessionPanel` 分支，远端会话与本地会话走同一条渲染路径。`RemoteSessionPanel`、`RemoteSteerComposer`、`RemoteSessionStatusInline`、`remote-session.view.ts` 四个文件删除；`TaskDetailPanel` 用到的 `shortNodeId` 迁到独立叶子模块。
- 输入框（`MentionInput`）远端模式：可输入、Enter 发送；**不解析斜杠命令与 `@` 触发符**，按纯文字发送（`/compact` 这类命令是本机操作，不能落在远端会话上）；不渲染五个工具按钮；离线时占位「节点离线，恢复后可继续发送」且不可发送；对端或 hub 版本在 [1.12, 1.15) 且任务非终态时，发送降级走既有 `task:steer`（保留今天的能力）；版本过低且无降级通道时占位「对方节点或 hub 版本过旧，升级后可对话」。失败时主进程原话照旧显示在输入框上方。
- 头部：只读胶囊「节点 · 工作空间」、状态胶囊（实时 / 已断开）、只读模型芯片（取 `remote.agents` 里主智能体的 `modelName`，取不到不渲染）。
- 成员浮层：只读列出对端智能体。
- 气泡工具条：远端会话里「撤回」不出现（那是本机的整组事务），「复制」照常。
- 思考占位：聚合器识别 `remote_thinking` 事件，产出「占位思考段」；`ThinkingSection` 对占位段显示「思考中…」（流式中）或「思考过程」+ 右侧「远端未传输」（结束后），没有展开箭头。有正文的本地思考段行为不变。
- 名字解析：`remote-agent:` 与 `remote-operator:` 前缀的发送者，显示名与头像取 `remote.agents`（slug 在本空间成员里查得到就用本地的名字与 emoji，查不到用对端给的名字）与 `remote.nodeName`。
- 执行中指示：停止按钮、会话列表的「执行中」脉冲点等由 `streaming` 行驱动的界面，对远端会话只在对端在线时生效。
- 不渲染：`RoomToolBudgetBadge`、`InFlightPanel`（本机车道 / 预算数据）；「用相同成员新开会话」菜单项；`isRunPanelAvailable` 对无成员会话已为假，加一条反向用例锁住。

### 7.8 第二步：远端回合里的人工请求

> **已实施（2026-12-30 加注）**——现行设计以 `docs/specs/2026-12-30-remote-session-step2-step3-design.md` §6 / §4 为准（在本稿基础上修订过：会话键的授权锚是 hub 新增的 `session_owners` 归属表，授权 = 委派账本 ∪ 归属表；待达请求落 hub 表；代答带四种粒度；协议门槛 1.16）。本小节保留为原始设想。

**为什么必须有**：任务结束后接着聊的那几轮、以及直接新建的会话，都没有活动任务。智能体请求授权或提问时，今天的转发桥要求 `task.delegationId` 非空（`remote-intervene-bridge.ts` 的 `sendIntervene`），请求只会落在子节点上，主节点看到的是干等。

**子节点**：`human_requests` 落行时，若没有任务键转发可用（行没有 `task_id`，或任务已终态）且会话在 `session_remote_owners` 里 → `session.intervene { ownerNodeId, sessionId, intervention }`。hub 不可达 → 降级为本地等待并落里程碑（沿用今天「干预桥降级：请求转本地等待」的做法）；组长不在线由 hub 留在待达清单里。子节点自己重连时，对远端会话里仍 pending 的请求重发一次（幂等键 `remote_id`）。

**主节点**：两条路都能把请求带回来——hub 定向的事件 `session.intervention`，以及 hub `online` 后的对账 `session.interventions`（接在既有的 `reconcileOnReconnect` 后面）。镜像行照旧落 `human_requests`（`session_id` = 本地远端会话，`origin_node_id` / `remote_id` 照旧，`UNIQUE(origin_node_id, remote_id)` 保证幂等），`delegation_id` 为空，新列 `remote_session_ref` 记对端会话 id。`HumanRequestPanel` 不改，卡片出现在输入框上方。

**答复**：`answerHumanRouted` 增加一个分支——镜像行没有 `delegation_id` 但有 `remote_session_ref` → `session.answer`。其余（`stale` 透传、本地落 answered、`emitHumanChanged`、留痕）与任务键代答逐字相同。

**子节点消费**：事件 `session.interventionAnswered` 的载荷与 `task.interventionAnswered` 同形（`interventionId` = 子节点本地请求 id），直接交给既有 `handleInterventionAnswered`。

验收类请求（acceptance）不在范围内——普通对话没有验收。

### 7.9 第三步：直接新建入口

> **已实施（2026-12-30 加注）**——现行设计以 `docs/specs/2026-12-30-remote-session-step2-step3-design.md` §5 为准。本小节的候选条件（协议 ≥ 1.15、打开时现拉 `view.workspaces`）已修订为「在线 ∧ 协议 ≥ 1.16 ∧ `allowsView !== false` ∧ 已在本机镜像登记当前工作空间」；授权锚定为 `session.open` 成功时 hub 登记的发起方（`session_owners`）。本小节保留为原始设想。

- 发起器过滤条右侧加「运行在」选择（定值见 §9），默认「本机」，每次打开都重置、不记住上次的选择（远端运行花的是另一台机器的资源，每次都要显式选）。
- 候选 = 自己担任组长的 leader-follower 组里，同时满足四条的组员节点：在线；hub 协议 ≥ 1.15；该节点协议 ≥ 1.15（`memberProtoVerOf`，`group.list` 成员 hello 上报）；对端有与当前工作空间同名的工作空间（打开选择器时现拉 `view.workspaces`，拉不到按无候选处理）。不满足的不列出。
- 提交：新增 IPC `session:createRemote { workspaceId, target, nodeId, groupId }`。主进程把本地目标翻译成协议形状（单智能体 → 成员所在定义的 slug；团队 / 组合 → 成员名与队长，与 `expandTeamPayload` 的产出同形），调 `session.open`，成功后本地建会话（`kind='chat'`、无成员、占位标题「新会话」、`title_auto=1`）并写绑定行（`origin='direct'`），广播 `session:listChanged`，渲染层切到新会话。
- 失败（对端拒收、离线、版本不足）→ 弹窗里原话提示，零落库。

### 7.10 版本门与降级

| hub | 对端 | 读 | 写 | 新建入口 |
|---|---|---|---|---|
| ≥ 1.15 | ≥ 1.15 | 帧（含生命周期 / 思考 / 发言者 / 失败原因） | 开 / 发 / 停 / 请求转发，全部可用 | 可用 |
| ≥ 1.13 | ≥ 1.13（任一侧 < 1.15） | 帧（wire 2；子节点不发新帧种与新月段——回合状态靠正文帧推断，无思考占位、无失败原因） | 任务非终态 → 降级走 `task.steer`（需 ≥ 1.12）；否则只读，占位说明版本过低 | 不可用（「运行在」只列本机） |
| 任一侧 < 1.13 | | legacy 文本行（纯文本投影） | 同上 | 不可用 |
| 对端关闭「接受任务委派」 | | 不受影响（读走的是「允许本组查看」） | `session.open / send` 被对端拒，原话显示 | 打开选择器时探不到，发起失败并说明 |

「运行在」的选择器在 hub < 1.15 时只显示「本机」，不留一个点了就报错的入口。

### 7.11 安全与同意

- **读**：沿用对端的「允许本组查看」（`allowGroupView`）。关了，帧与补拉都回 `forbidden`，远端会话退化为只有本地已有的副本。
- **写**：hub 校验组长身份与组成员关系；子节点校验 `acceptTasks` 与会话归属。没有新增任何对子节点的权限——组长今天就能往组员派任务，远端会话用的是同一份授权。
- **落库**：主节点从此持久化对端的会话内容，加密与访问控制与本地消息相同（都是本机库文件）。`main.log` 不记正文，只记会话 id、节点 id、序号与错误摘要（现有日志纪律）。
- **提示注入面**：与委派任务相同，没有新增。

## 8. 测试与回归锁

实现前逐条先红后绿；以下是可以直接落成用例的清单。

**投影器**（`tests/hub/remote-session-projector.test.ts`，纯函数 + 真库）

- 同一批帧投两次，行数与事件数不变（幂等）。
- 正文前缀增长只追加后缀；非前缀（整体替换）时该段事件被整段替换。
- 自己发的消息：本地已有 `id = clientMessageId` 的行，回流 `user` 帧不新增行。
- `steer` 帧不落行；`origin:'local'` 的 user 帧落 `remote-operator:` 行。
- 工具帧挂到 `messageId`，按 `callId` 各一条，不带 `isDispatch`，`argsExcerpt` 原样进事件，`truncated` 透传。
- 生命周期帧驱动行状态：`streaming → done / failed / aborted` 只朝终态走；带 `error` 的失败帧落 `final { status:'failed', error }`。
- `created_at` 单调钳制：对端时钟落后的 agent 行不排到用户行之前；向前翻历史拉回的旧行排在最前。（只防对端时钟落后的一侧；对端超前的情形由附录 C 的偏移校正处理。）
- 首次同步：不钳制、按对端时间穿插在本地系统卡之间；与本地「【发起方指令】」系统行同文的 owner 帧被跳过；首次同步期间不推送、落完一次性推。
- legacy 文本行按纯文本投影。

**帧页**（`tests/hub/view-server.test.ts` 增补）

- 超过 2000 行的会话：向后翻从最新一路翻到最早，不空页、不重复、每帧完整；向前补拉从任意序号起连续到末尾。
- 窗口边缘的半个帧被丢掉、不当作整帧返回；`hasMore` 如实。
- 既有用例（尾窗语义）改写为新事实，其余不改。

**直落行事件化**（`tests/hub/session-server.test.ts` 或 `tests/storage/messages/`）

- 登记会话的 owner / system 行落库后有 `direct_body` 事件，非登记会话没有。
- 挂钩抛错不影响消息行落库。
- 子节点界面水合：带 `direct_body` 的 owner / system 行渲染与改前逐字相同。
- 帧聚合器：`direct_body` 出 user / system 帧，带 `origin` / `system`。

**引擎**（`tests/hub/remote-session-engine.test.ts`，fake hub client）

- 定位：两个来源任一到达即绑定；绑定只发生一次。
- 帧路由：`view.appended` 按对端会话 id 找到绑定行；未知 id 丢弃。
- 订阅：被看着或回合在途才订阅；回合落定且没被看着即退订。
- 补拉：`afterSeq` 从 `last_remote_seq` 起；落库成功后才推进序号；对端回 `not_found` 置 `gone`。
- 发送：预检失败零副作用；带引用上下文被拒；应答成功后本地落行、首条消息命名、保持订阅并置在途；`mode` 缺省时按「等首个生命周期帧」处理。
- `loadOlder`：本地优先；翻完本地才向对端拉；对端空页置 `history_exhausted`。

**子节点应答器**（`tests/hub/session-server.test.ts`）

- `open`：`acceptTasks` 关 / 工作空间不存在 / 智能体解析不到 → 人话拒绝，零落库；成功 → 会话建成、登记行写入、不开回合。
- `send`：`messageId` 透传落行；`remoteOrigin` 跳过冲突检测与 `#T` 激活；在途判据给出 `mode`；正文空白 / 超 32 KiB 拒绝。
- `stop`：调到 `RouterService.stopAll`。

**帧聚合器与版本门**（`tests/hub/view-frames.test.ts`、`tests/hub/view-server.test.ts` 增补）

- `message` 帧与 `thinking` 帧的 `frameId / seq / streaming / error`；思考内容不出现在任何帧里（变异自证：把 `thinking` 帧改成带 `content` → 用例红）。
- 工具帧带 `messageId`；agent 帧带 `senderSlug / senderName`；`source='hub'` 的 owner 行 → `origin:'owner'`；系统行 → `system:true`。
- hub < 1.15：子节点发出的 `view.tail` 里没有新帧种、没有新字段（变异自证：去掉门控 → 用例红）。
- 旧断言「thinking 整族丢弃」改写为新语义，其余既有用例不改。

**主进程闸与摘要**（`tests/im/`、`tests/task/`）

- 远端会话：`sendUserMessage` 拒绝；`setSessionModelOverride` 拒绝；`session:updateTarget` 拒绝；`readOnly` 为假且 `remote` 投影正确；两处摘要构造口径一致（契约用例）。
- `insertMessage` 的 `createdAt` 入参：给了就用、不给是当前时刻（既有调用方零变化）。
- `sweepStaleStreaming` 跳过 `source='hub'` 的行（变异自证）。
- 归属审计锁对新表通过；`remote_session_id` 唯一索引生效。

**人工请求转发**（第二步，`tests/hub/`）

- 无任务键的远端会话请求走 `session.intervene`；有活动任务的仍走 `task.intervene`（不变）。
- hub 离线降级为本地等待并落里程碑；上线后 pending 请求重发，`remote_id` 幂等。
- 主节点重连对账：`session.interventions` 拉回的请求幂等落镜像行。
- `answerHumanRouted`：会话键镜像行走 `session.answer`；`stale` 透传；任务键路径逐字不变。

**渲染层**（贴源 colocated）

- `MentionInput`：远端模式不渲染五个工具按钮；不解析斜杠命令与 `@`；离线占位与禁用；旧版占位；降级通道走 `task:steer`；停止按钮可见性（对端离线时不出现）。
- `SessionTargetCapsule` / `SessionModelChip` / `MembersPanel`：远端只读变体。
- `session.store`：远端会话 `activeSessionReadOnly` 恒假（四处）。
- `stream.store`：镜像来的工具结果事件不触发断网检测（反向用例）。
- `stream-aggregator` / `ThinkingSection`：占位思考段两种状态。
- `BubbleToolbar`：远端会话无「撤回」。
- `SessionLauncher`：「运行在」候选过滤与提交分支；hub < 1.15 只列本机。
- `session-type`：远端会话运行面板不可得（反向用例）。

**源码读取型锁**

- `RemoteSessionPanel` 等四个文件删除后，`renderer/src` 与 `electron/src` 不再出现这些名字。

**集成**（`tests/hub/simhub-*` 同款）

- 双节点全链路：委派 → 跟踪会话同款界面 → 任务验收通过 → 接着聊 → 新回合的流式回复与停止。
- 直接新建 → 首条消息 → 回合 → 请求卡到达主节点 → 答复 → 子节点继续。
- 断线：子节点回合中途下线 → 主节点状态与历史 → 上线后补拉无重复无缺口。

**真机验收**（`momo-acceptance`，需要 hub 1.15 与两个实例）——照预览逐项对照〔2026-12-28：已做四轮双节点真机验收，报告与结论见 `docs/specs/2026-12-27-remote-session-hub-1.15-design.md` §8〕：

- 存量委派任务会话（升级前已结束）补绑定后可读、可继续；首同步后时间线顺序正确。
- 未绑定的 `out` 会话（hub 离线、对端会话已删）保持只读且有原因说明。
- 定值清单逐项核对（§9）后再做整体截图比对。

## 9. 预览定值清单（合同）

来源：`.omo/previews/2026-12-25-remote-session-parity.html`（自检脚本 `shot-remote-session-parity.mjs`：13 个场景，图标 0 压扁，胶囊 24 / 芯片 24 / 状态胶囊 20px，无溢出截断）。

| # | 位置 | 定值 |
|---|---|---|
| 1 | 头部只读胶囊 | 高 24、圆角 6、`border-subtle`、`bg-surface-2`、`text-secondary`、12px、`gap 6`、`px 8`；图标 Monitor 12；文案「{节点名} · {工作空间名}」；无下拉箭头；点击打开成员浮层 |
| 2 | 状态胶囊 | 高 20、圆角 999、`px 8`、11px、字重 500。在线：`bg-status-success-tint` + `text-status-success` + 圆点 + 「实时」；离线：`bg-surface-3` + `text-tertiary` + `bg-text-disabled` 圆点 + 「已断开 · 重连后恢复」（与现 `RemoteSessionStatusInline` 同值） |
| 3 | 模型芯片 | `SessionModelChip` 现有定值（高 24、`max-w-[220px]`、圆角 6）；远端只读：无下拉箭头 |
| 4 | 时间线 | `MessageList` / `AgentReplyRow` / `ToolCallChip` / `SystemEventCard` 现有定值，零改动 |
| 5 | 悬浮输入框 | 与已获批的 v3 逐项相同：宽 72%、圆角 12、`border-subtle`、`bg-surface-2`、阴影、底部留白 16；占位「有什么可以帮你的？Enter 发送，Shift+Enter 换行」；编辑面最小高 50 |
| 6 | 输入框底行 | 远端会话无工具按钮；停止按钮 = 现有 `IconButton`（ghost、28px）+ `Square` 16 / 1.75，靠右 |
| 7 | 离线占位 | 「节点离线，恢复后可继续发送」，占位色 `text-disabled`；旧版占位「对方节点或 hub 版本过旧，升级后可对话」；对端会话已删「对端会话已不存在」 |
| 8 | 思考占位 | `ThinkingSection` 现有定值（紫调条、圆角 4、`px 8 py 4`、12px）；流式「思考中…」+ 呼吸图标；结束「思考过程」+ 右侧「远端未传输」（11px、`text-tertiary`）；无展开箭头 |
| 9 | 发起器「运行在」 | 位于过滤条右端、在原有右侧元素（`Tab 切换`提示 / 多选时的「自定义标题」）之右；默认无边框、`text-secondary`、11.5px、`padding 3 8`、Monitor 12 + 「运行在：本机」+ 下箭头；选了子节点：`border-subtle` + `bg-surface-active` + `text-accent-600`（暗色 `text-accent-300`）+ 字重 500 |
| 10 | 发起器提示行 | `px 12 py 4`、11px、`text-secondary`、`bg-surface-2`、下边框 `border-subtle`；Monitor 12 取强调色；文案「将在 {节点名} 的「{工作空间名}」上运行 · 使用该节点的模型与文件」 |
| 11 | 「运行在」菜单 | 宽 280、圆角 6、`border-subtle`、`bg-surface-1`、`shadow-lg`；项 `px 12 py 8`、13px；分组头 11px `text-tertiary`；当前项右侧 `Check` 13 取强调色；分组头文案「子节点 · 已镜像「{工作空间名}」」 |
| 12 | 系统卡文案 | 「任务已完成 · 验收通过」为示意，落地时沿用现有里程碑文案 |

## 10. 落地步骤

> 2026-12-30 加注：步 1（本稿）、hub 1.15 配套（`2026-12-27-remote-session-hub-1.15-design.md`）、步 2「请求转发」与步 3「直接新建」（`2026-12-30-remote-session-step2-step3-design.md`）均已实施；各步的现行行为以对应设计稿为准。

三步 studio 侧 + 一步 hub 侧。每步独立可验收。

| 步 | 仓 | 交付 | 依赖 |
|---|---|---|---|
| 1 · 看与说 | studio | 两张表与迁移；子节点三个应答器与直落行事件化；帧增量与版本门；帧页按序号开窗；主节点绑定 / 引擎 / 投影器；渲染层统一（委派会话先行）；任务结束后可继续 | 协议包未发布前用本地镜像常量开发与单测 |
| 2 · 请求转发 | studio | `session.intervene / interventions / answer`；子节点桥的会话键分支；`human_requests.remote_session_ref`；主节点代答路由与重连对账 | 步 1 |
| 3 · 直接新建 | studio | 发起器「运行在」；`session:createRemote` | 步 1（请求转发不是它的前置，但子节点无人值守时没有步 2 的直接新建会卡在授权上——这是把它排在后面的原因） |
| 4 · hub 1.15.0 | momo-hub | §6 的全部：六个方法与两个事件、帧白名单放行、按订阅者版本剥除、待达清单；发一版并用本地 hub 做双实例验收 | 步 1–3 门禁全绿之后；**只做本地分支，不推送、不打标签、不发包**，发不发由负责人定；2026-12-28：hub 1.15 已按 `docs/specs/2026-12-27-remote-session-hub-1.15-design.md` 在本地分支实施（范围缩为三个定向方法 + 门槛登记），四轮双节点真机验收已做，发版与 pin 升级仍待负责人 |
| 收尾 | studio | 协议包发布后：`hub/session-wire.ts` 的本地镜像切成协议包导出、pin 升级、版本门常量改引协议包 | 负责人发版之后，另行安排 |

## 11. 已知限制与已接受的取舍

- 正文按拍出现（约 500ms 一拍），不是逐字。
- 第一版没有工具按钮、换对象、切模型、运行面板、思考正文（非目标，§2）。
- （作废，附录 B1）工具芯片只有参数摘要与截断的结果——改走原始事件后与对端事件同量；镜像调用的「展开拉全量」拉不到本地 `tool_calls` 表里的记录。
- 主节点重启后「回合在途」不恢复；重新打开会话靠补拉追上。
- 对端删消息、改消息不传播；副本只增不删。
- 两个人同时在一个会话里说话（主节点与子节点的所有者）：子节点本机输入的消息在主节点显示为左侧气泡并以节点名标注，不做更细的身份区分。
- 对端子 agent 的嵌套回复在主节点按发言者分组平铺，不做嵌套条目。
- 会话列表行不给远端会话加标记（预览未含）：委派会话的标题带「→ 节点名」，直接新建的会话在列表里与本机会话无从区分。
- 解散远端会话不通知对端；对端的会话会一直留在子节点的列表里。
- `session.send` 正文上限 32 KiB；引用上下文、斜杠命令一律不支持。
- 「运行在」每次打开都重置为「本机」。
- **过渡期**：hub 或对端 < 1.15 时远端会话只读、看不到实时画面（旧帧面板已随本特性删除），hub 升到 1.15 后恢复。
- **同步靠主节点拉取**：界面上正看着的远端会话每 500ms 一次 `session.events` 请求；不看着、也没刚发消息的远端会话不后台同步，重新打开时追平。
- **思考内容不出子节点**：子节点在出口把思考事件的载荷清空，主节点只有占位。
- **对端的嵌套子 agent 回复在主节点是平铺的**：按时间顺序各自成组，不嵌套在派发它的工具芯片下。


- **子节点读查询的成本边界**（2026-12-27 终审修复波，附录 B5 第 75 条）：`session.events` 的读查询是有界写法——稳态每次轮询的成本 = 候选消息（末事件在游标之后的那些）的事件总数；会话闲置时没有候选消息、不碰事件索引（20 万事件的会话 5.9ms → 0.17ms）。追平阶段的每页、以及单条巨型消息在流式时，仍要遍历该消息（或本会话）的索引条目——O(本会话事件数)，20 万事件约 10ms 一页（一次性 / 与改前同级）。消息数上千的会话每次轮询约 0.7µs × 消息数。
- **首同步是「整轮结束一次推、推整轮」**：`prepare` 的 3 秒上限之内落库的页由 `getMessages` 读到；这一轮其余的页在落库之后、本轮结束时一次推送整轮被触碰的全部行。渲染层对晚到的更早镜像行按 `(createdAt, rowId)` 就位（终审修复波），但 `touchSessionLastMessage` 写当前时刻而渲染层按 `createdAt` 更新列表位置——首同步拉回旧历史后列表位置跳一次。
- **游标是 `rowid`，对端删行后新事件可能复用它**：对端删掉含本会话最大 rowid 事件的行（删消息级联）之后，新事件的 rowid 可能落在主节点的 `last_remote_seq` 之前——这一条主节点永久拉不到（既有性质；对端删消息本就不传播）。
- **`locate` 的标题兜底选错会话时**对端回 `not_found` → `gone`，此后不再定位、没有自愈路径；`gone` 只能靠换对端会话清除。`delegationId` 精确匹配通常能命中，面窄。
- **对端离线后残留的 `streaming` 镜像行让计时器空转**（无请求）直到上线或 `not_found`；已删 / `gone` 会话的计时器空转到 120 秒。
- **镜像行参与启动期的压缩快照后台回填**（一次性成本，未量化；真机验收时量；候选后续 = 回填排除 `source='hub'`）。
- **对端离线时头部胶囊的节点名退化成短 id**（`nodeName` 只来自在线节点集合；组清单成员带名字，建会时写进绑定行是候选修法）。
- **`remote.state === 'pending'`（尚未同步上一行）时胶囊照 hub 在线显示「实时」**。
- **`RoomList` 对所有用户常驻 `useHubPresence()` 订阅**（含单机用户）；同一会话视图两份 `useRemoteSessionHub`，每次聚焦各发一次 `group.list` 往返。
- **`sendUserMessage` 热路径上的 `isRemoteBoundSession` 闸没有「查询失败放行」**（库异常时全部会话的消息发不出去——那一刻落库本来也会失败）；远端降级路径 `ipc.task.steer` 的正文同样不在本机校验（由 hub / 对端拒绝）。
- **帧聚合器 `ext` 能力**（Task 3，默认关闭、生产零消费者，约 100 行 + 228 行测试）本分支保留，去留随步 2 / 步 3 的设计定。

## 12. 待负责人

无。原列的三项（三步的步序与范围、hub 发版节奏、会话列表是否加标记）与评审修订（附录 A）均按设计者推荐裁定，依据是负责人 2026-12-25 深夜的授权「后续所有任务都按照你推荐方式走」。

仍然只有负责人能做的一件事：**hub 1.15.0 的推送、打标签与协议包发布**（§10 步 4 与收尾）。

设计者替负责人定的、读的时候顺手核一下：

- 「运行在」每次打开都重置为「本机」（§7.9）。
- `session.send` 正文上限 32 KiB（§7.1）。
- 子节点的同意复用「接受任务委派」开关（§3）。
- 团队 / 组合目标在子节点按成员名解析，与任务委派同一套函数（§6.2、§7.1）。
- 直落行事件化走写侧、只对登记会话（附录 A R1）。
- 帧页按序号开窗、两个方向都保证整帧（附录 A R2）。
- 首次同步开排序例外并做旧指令去重（附录 A R3）。
- hub 侧只在本地分支实现，不推送（§10）。

## 13. 留给实现者的

- 新模块的文件名与内部函数划分（§7 给的是落点与职责，不是目录）。
- 事件载荷逐类对照 `event-projection.ts` / `stream-aggregator.ts` 的既有形状；`remote_thinking`、`direct_body` 这两个新事件类型在 `MessageEventRow['eventType']` 并集里的登记方式。
- `source` 取值 `'hub'` 之后，全仓按 `source` 分支的地方逐个核对。
- 投影器单条消息内「正文段 / 工具 / 思考」的顺序按帧的 `seq` 落事件即可，聚合器自会分段；若发现聚合器对同毫秒事件的排序有额外假设，以聚合器为准。
- 引擎里「被看着」的登记方式（建议一个 IPC `session:setRemoteViewed(sessionId, viewed)`，由渲染层在远端会话挂载 / 卸载时调用）。
- 断网检测的绕开方式（事件带标记，或按远端会话整体放行）。
- 在途判据具体调 RouterService 的哪一个现有方法。
- `hub/view-frames.ts` 里既有的「同文 steer 帧丢弃」「里程碑正文」逻辑在新增 `system` 字段后如何收敛，由实现者在不改既有用例的前提下决定。
- hub 仓（步 4）的目录与测试约定，动手前先读该仓的 `AGENTS.md` / `README`。

## 附录 A：实现者评审后的修订（2026-12-25）

评审者按「拿到设计就要排计划」的口径读了一遍并抽查了全部行号引用，提出 4 个会改变计划的问题与 7 处事实订正。逐条核实属实，裁定如下（负责人已授权按设计者推荐走）。

| # | 评审发现 | 核实 | 裁定 |
|---|---|---|---|
| R1 | 帧只从 `message_events` 聚合，owner / system 行不写事件——设计里「对端的用户消息与系统卡以帧到达」没有生产者 | 属实：事件只在 `runtime-spawner / stream-relay / resume` 等处追加；`sendUserMessage` 与里程碑只 `insertMessage` | 写侧补：登记会话的直落行落库时追加 `direct_body` 事件（§7.1.2）。读侧合成要另开游标，不选 |
| R2 | 帧页只有最新 2000 行的尾窗：向后翻到窗口尽头回空页、向前补拉缺口静默缺失 | 属实（`assembleFramePage`） | 帧页按序号开窗、两个方向保证整帧（§6.4、§7.1.2）；原「缺口标记」作废 |
| R3 | 存量会话首同步：单调钳制 + 有本地行就立刻返回 + 渲染层只追加 = 镜像行全排在本地系统卡之后且不可恢复 | 属实（`receiveMessage` 只追加） | 首次同步开排序例外并做旧指令去重（§7.4） |
| R4 | hub 1.15 的交付与契约范围：计划含不含 hub 实现；帧校验是白名单逐字段重建，没列的静默丢；工具参数 / 结果只有摘要；失败原因到不了主节点；组长离线时的请求没有对账面 | 属实（`packages/hub/src/remote-view.ts` 白名单；`TOOL_RESULT_WIRE_BUDGET = 800`） | hub 在本地分支实现、不推送（§10 步 4）；§6.3 改成逐项列明；`message` 帧加 `error`；新增 `session.interventions` 与待达清单（§6.2、§7.8）；工具保真度记入已知限制 |
| R5 | 子节点必须按 hub 版本门控新帧种，否则旧 hub 整批拒收、游标不推进、实时流冻结 | 属实（`view-server.ts:565-570`） | 新增 `VIEW_FRAME_EXT_REQUIRED_MINOR`；hub 对低版本订阅者剥除（§6.1） |
| R6 | `insertMessage` 忽略 `createdAt`，恒写当前时刻 | 属实（`repo.ts:104, 131-132`） | `insertMessage` 增可选入参 `createdAt`（§7.4） |
| R7 | `routeUserChat` 返回 `Promise<void>`，`mode` 不是现成的 | 属实（`router-service.ts:695`） | 子节点发送前用在途判据判定；取不到省略，主节点按「等首个生命周期帧」处理（§7.1、§7.5） |
| R8 | 主节点没有「委派记录里的 `sessionId`」这个来源 | 属实（`hub_delegations` 只在执行侧写） | 定位来源改为两个（§7.5） |
| R9 | `view.appended` 不带来源节点 id | 属实 | 按对端会话 id 路由；`remote_session_id` 加唯一索引（§7.2、§7.5） |
| R10 | 开机清扫 `sweepStaleStreaming` 不分来源，与「重启后回到流式态」「`status` 只朝终态走」矛盾 | 属实（`task/resume.ts:72-76`） | 清扫排除 `source='hub'` 的行；执行中指示只在对端在线时生效（§7.6、§7.7） |
| R11 | 矩阵漏点：镜像来的工具结果会触发本机断网检测 | 属实（`stream.store.ts:88`） | 镜像事件绕开断网检测（§7.4） |
| R12 | 矩阵漏点：`/compact` 这类斜杠命令在远端会话仍被本机拦截；撤回 / 重试这类本机操作需要隐藏 | 属实 | 远端模式不解析斜杠命令与 `@`；「撤回」不出现（§7.7） |
| R13 | `sessionMembersReadOnly` 是 4 处，矩阵写 3 处 | 属实 | 矩阵 B4 更正 |
| R14 | §12 的两项（步序范围、hub 发版）直接卡计划 | — | 按授权裁定（§10、§12） |

## 附录 B：实施期修订——数据通道改为「原始事件复制」（2026-12-26）

### B1 起因

步 1 的任务 3、任务 4 按 §6.3 / §6.4 / §7.4 把帧协议改造成同步通道，三轮实现与评审暴露出一类问题：帧协议是给**只读查看器**设计的显示投影——段号是窗口相对的（窗口切掉前面的工具边界时后面的段被标成段 0）、`final.body` 与分段拼接不一致时退化成单帧、尾部推送每拍从「最早的未终态帧首」重读整窗。把它当复制日志用时，每修一刀就冒出下一处：尾部重读窗口超过 2000 行时游标被钉回去、实时流冻结；翻页边界上的半帧让主节点可能用截断内容覆盖完整数据；多段消息在底边被误丢；生命周期帧在页切割时丢失；段号错位让同一个 `frameId` 在不同页里指向不同的段。

而 §4 的不变量 1 写的本就是「副本按对端事件序号（`seq`）对齐，落后多少都能从 `last_remote_seq` 续上」——它的字面实现就是复制原始事件，不需要帧。换道后上述问题整类消失，另有一项用户可见的收益：工具参数与结果从「摘要 200 字 / 结果 800 字」变成与对端事件同量（对端事件自身的上限之内；原 §11 的第一条限制作废）。

### B2 协议增量（取代 §6.3；§6.2 的 `session.send / stop` 不变）

| 方向 | 名称 | 载荷 | 应答 |
|---|---|---|---|
| 组长 → 组员（经 hub 定向转发，应答透传） | `session.events` | `{ groupId?, targetNodeId, sessionId, afterSeq?, limit }` | `{ events, messages, agents, hasMore }`（形状见下） |

```ts
export const SESSION_EVENTS_PAGE_MAX = 500;                     // limit 的上界
export const SESSION_EVENTS_PAGE_BYTES_MAX = 2 * 1024 * 1024;   // 一页事件载荷的累计上界
export interface SessionEventWire   { seq: number; messageId: string; eventType: string; payload: Record<string, unknown>; createdAt: number }   // seq = 子节点 message_events.rowid
export interface SessionMessageHead { id: string; sender: string; senderSlug?: string; senderName?: string;
                                      source: 'local' | 'matrix' | 'hub'; status: 'streaming' | 'done' | 'failed' | 'aborted';
                                      body: string; createdAt: number }
export interface SessionEventsRes   { events: SessionEventWire[]; messages: SessionMessageHead[]; agents: SessionRemoteAgent[]; hasMore: boolean;
                                      pageMaxSeq: number }   // 本页返回的原始行（截断之后、清洗之前）的最大序号，空页为 0
```

- **「序号」是 `message_events.rowid`**（跨消息的全序）——线协议的 `seq` / `afterSeq` 与主节点的 `remoteSeq` 都是它；表里的 `seq` 列是单消息内序号（`UNIQUE(message_id, seq)`，主键是 TEXT `id`），不能拿来分页。
- **只有一个方向**：`afterSeq`（缺省 0）取 `rowid > afterSeq`（`rowid` 升序）的前 `limit` 行，`hasMore` = 之后还有行；`limit` 钳到 `[1, 500]`。没有「向更早翻」的方向——主节点的首次同步从 0 追平全部历史，游标之前永远是完整的（定稿时取消：跨边界消息的早段事件若后到，本地 `seq` 会排在其晚段之后）。
- **字节上限**：一页事件载荷按 `payload_json` 长度累计不超过 `SESSION_EVENTS_PAGE_BYTES_MAX`（2 MiB），超限在下一条之前截断（页内一条都没有时不截断，保证每次至少前进一条）。
- **消息头**：返回的事件所属的全部消息各一条（`messages` 表的 `id / sender / source / status / body / created_at`；agent 发送者另带 `senderSlug / senderName`，按本机成员表解析，解析不出不带）。
- **成员快照** `agents`：该会话成员各一条 `{ slug, name, isLeader, modelName }`（模型名经解析链 `resolveMemberModel`），主节点发现与绑定行 `agents_json` 不同才写——头部胶囊、成员浮层与名字解析的数据源。
- **子节点发送前的清洗**（子节点是正本，清洗只发生在出口）：`thinking_delta` / `thinking` 的载荷整体替换为空对象——思考内容永远不出子节点；`thinking_truncated` 整行不发；`steer` 只留 `body / respond / receipt`，剥掉 `context`（展开后的文件全文）；`tool_call_start` 剥掉 `isDispatch / subStreamSessionId / subAgentName / subAgentAvatar`，`tool_call_result` 剥掉 `subStatus`（主节点没有子 agent 的嵌套行，不能走嵌套渲染）；其余事件原样。
- **直落行**（owner / system 行，§7.1.2 的 `direct_body` 事件）照旧靠事件取得 rowid 位置；主节点不落 `direct_body` 事件本身，行由消息头建。
- **`groupId` 可选**：节点直连路由（绑定行 `group_id` 为空串）不带它——hub 的定向转发与子节点应答器都以 `targetNodeId` 为准，应答器不消费 `groupId`。
- **`pageMaxSeq`**：本页返回的原始行（字节上限截断之后、清洗之前）的最大序号，空页为 0——主节点按它推进游标与决定续拉（`pageMaxSeq` 不前进即停）。清洗会丢事件（`thinking_truncated` 等），若按线上事件的最大序号推进，「整页都是被清洗掉的事件」时主节点会卡死在同一个窗口。旧子节点不带该字段时主节点用页内事件最大 `seq` 补齐。
- **校验**：hub 侧同 `session.send`（组长 → 组员、在线）；子节点侧要求会话存在且登记在 `session_remote_owners`，且「允许本组查看」开着（读走的是与 `view.*` 同一份同意）。
- **没有推送**：主节点在会话「热」的时候（界面上正看着，或本机刚发过消息、回合可能在途）每 500ms 拉一次，不另做订阅与推送——子节点无状态，hub 不需要为它保存任何订阅。

### B3 主节点：复制器与引擎（取代 §7.4、改写 §7.5 的「补拉」）

**复制器**（`hub/remote-session-replicator.ts`，事件 → 本地行）：

| 到达的东西 | 本地落点 | 幂等规则 |
|---|---|---|
| 消息头 | `messages` 行：`id` = 对端消息 id、`sender` 见下表、`body` = 终态时的 `body`（流式中为空串）、`status` = 头里的状态、`source='hub'`、`stream_session_id='s-remote-<id>'` | 按行 id 幂等；`status` 只朝终态走；终态时把 `body` 写上 |
| 事件 | 该行的 `message_events`：类型与载荷原样，载荷加 `mirror: true` 与 `remoteSeq`（= 对端 `seq`） | 同一条消息只落 `remoteSeq` 大于本地已有最大值的事件；`direct_body` 事件不落 |

发送者映射：

| 头里的 `sender` / `source` | 本地 `sender` |
|---|---|
| 不是 `owner` 也不是 `system`（agent） | `'remote-agent:' + (senderSlug ?? senderName ?? 'unknown')` |
| `'owner'` 且 `source === 'hub'`（经 `session.send` 发来，含主节点自己发的） | `'owner'` |
| `'owner'` 且其它来源（子节点本机输入） | `'remote-operator:<节点 id>'` |
| `'system'` | `'system'` |

沿用的约定（原 §7.4）：

- **`created_at`**（2026-12-29 起先按附录 C 做时钟偏移校正，带偏移时游标只取镜像行；对端不带 `peerNow` 时仍是下述规则）：非首次同步取对端时间并做会话内单调钳制——不晚于该会话本地最大 `created_at` 的行落成「本地最大值 + 1」，同一轮连续被钳的行严格递增（时间线按 `(created_at, rowId)` 排序，钳成同一时刻会让先后变成随机）。
- **首次同步例外**：绑定行 `history_exhausted` 为假的整轮（这个会话从没追平过）都用对端真实时间、不钳到本地最末行——否则存量跟踪会话拉回的镜像行会被钳到本地系统卡之后，且落库后不可恢复。标志按「首轮是否追平」持久化、不按每页现算：首轮中途断线，恢复后的页若被当成非首次，同样会钳错。首次同步的每一页都做**旧指令去重**（对端 owner 行的正文拼上前缀后与本地某条「【发起方指令】…」系统行相同 → 不建行、它的事件也不落）。每页落完即推送；`session:getMessages` 的 3 秒等待让常见情形下首读到的已是完整副本。
- **对端的嵌套子 agent 行平铺复制**：对端团队会话里子 agent 的回复在子节点上是 `parent_stream_session_id` 非空的嵌套行；消息头不带这层信息，复制出来的一律是平铺行（`parent_stream_session_id` 恒空、`sender` 按该行自己的实例解析），按时间顺序各自成组——工具事件里的派发嵌套标记已在子节点出口剥掉，主节点不做嵌套渲染。
- **主节点自己写的 owner 行不被头改写**（`id = clientMessageId`，正文与时间都是本机的）；并发的同步抢先把这条的头复制过来时，`send` 收尾不再插入。
- **写入**经镜像专用的 `MessageEventBuffer`（不过生产缓冲的写拦截检测）；`mirror: true` 与 `remoteSeq` 由复制器**无条件写入**，不信任线上载荷；`last_remote_seq` 在一页全部落库之后才推进，重投同一页幂等。

**引擎**（§7.5 的替换口径）：

- **定位**（§7.5 的两个来源保留）：进度拍 `hub:taskProgress` 的 `sessionId` 绑到任务的执行会话上；没赶上的（主节点离线期间）在 `prepare` / hub 上线 / 对端上线时到对端 `view.sessions` 里找——`delegationId` 精确匹配优先，没有则标题相同的那行，取 `lastSeq` 最大的。对端会话 id 换了（打回后的新一轮执行）→ `last_remote_seq` 归零、从头同步，对话在同一个本地会话里继续。
- **向前同步** `syncForward`：在线时循环 `session.events { afterSeq: last_remote_seq, limit: 500 }` → 复制 → 推进 `last_remote_seq` 到应答的 `pageMaxSeq`（同一页里顺带更新 `agents_json`），直到 `hasMore: false` 或 `pageMaxSeq` 不前进；每一页的请求返回后重读绑定行，对端会话 id 已变则中止本轮；本轮是首次同步且追平 → `history_exhausted = 1`。热的时候每 500ms 一轮；上一轮未完成不叠加。`replicate` 抛错或应答不成形 → 序号不推进。
- **热**：被看着（`session:setRemoteViewed`），或本机刚发过消息且 2 分钟内还有新事件到达。对端离线、hub 断开、`gone` 时不拉。
- **`not_found`** → `gone = 1`；`forbidden` / `node_offline` → 本轮静默返回、不重试。

### B4 对其它章节的影响

- **§6.1 / §6.5 / §10**：hub 1.15 的工作缩为「三个定向方法（`session.send / stop / events`，应答透传）+ 版本门槛登记」，帧白名单放行与按订阅者版本剥除不再需要。
- **§7.5**：「定位」的两个来源保留（进度拍 + 对端会话清单补查）；「订阅」改为轮询；「补拉」改为首次同步从序号 0 追平（`session:loadOlder` 对远端会话只翻本地行）。
- **§7.1.2**：直落行事件化**仍然需要**（owner / system 行要有 rowid 位置）；帧页按序号开窗与尾流守卫作为既有查看器的修复保留，不在同步通道上。
- **§7.7 思考占位**：数据来源从 `remote_thinking` 事件改为「载荷为空、带 `mirror: true` 的 `thinking_delta`」——聚合器对这类事件产出占位思考段。
- **§8**：投影器的帧用例整体改为复制器的事件用例（B3 两张表逐行）；帧聚合器与帧页的用例作为既有查看器的回归保留。
- **§11**：「工具芯片只有参数摘要与截断的结果」一条作废；新增「同步靠主节点每 500ms 拉取，界面上正看着的远端会话每秒两个请求」「主节点不看、也没刚发消息的远端会话不后台同步，重新打开时追平」「首次打开超长会话要按页顺序追平（每页 500 条事件），3 秒之后的页落库后在本轮结束时一次推送——2026-12-27 终审修复波订正，原写「边落边推」」「镜像工具结果的『展开拉全量』若读本地 `tool_calls` 表则拉不到（镜像调用不在该表）」。
- **§7.10 版本门**：读与写都要求 hub 与对端 ≥ 1.15；任一侧 < 1.15 时远端会话只读——只显示升级前已同步到本地的行与升级提示；对端协议版本取自组成员清单（`remote.groupId` 的组里该节点的 `protoVer`），**未知时不拦发送**（节点直连路由的会话没有组、对端版本无从得知）——交给 RPC，hub 拒绝时原话显示在输入框上方；**不回退到旧帧面板**（旧面板随本特性删除；升级 hub 前委派跟踪会话看不到实时画面，记入 §11 的过渡期限制）。

### B5 执行期裁定（台账摘录，2026-12-26 / 27）

步 1 按计划 `.docs/plans/2026-12-25-remote-session-parity-step1.md` 以子代理驱动的方式执行（每任务：实现者 → 评审 → 修复环），执行中控制者做的每条裁定都记在执行台账 `.superpowers/sdd/2026-12-25-remote-session-parity-step1/progress.md`（gitignored）。下面是其中全部 **Ruling** 的逐条摘录（按所在任务分组、全文顺序编号；格式「裁定了什么 — 为什么 — 代价」），供整分支评审与后续步 2 / 3 / hub 侧参考。纯过程性的事项（工作区、模型配额）只保留与代码相关的部分。

**任务 前置**

1. 基线里那一条 seatbelt 探针失败按已知环境失败处理、照常开工 — AGENTS.md 已登记为环境级既有失败、与本分支零相关 — 代价：若它其实是新回归，会被终门禁的「失败清单」比对漏掉一次（终门禁会逐条点名失败项，可兜住）。

2. hub < 1.13 不做纯文本降级投影，远端会话只读并提示升级 hub（设计 §7.10 原表第三行在本计划内不实现） — 当前 pin 已是 1.14.0，兼容两版之前的 hub 不值得它的复杂度 — 代价：极老 hub 的用户升级前看不到远端会话历史；终门禁后写进设计稿附录 B。

3. `session.open` 不在本计划（`SESSION_RPC` 只含 `send / stop`） — 它只服务步 3「直接新建」 — 代价：无（步 3 计划再加）。


**任务 1**

4. 末位迁移哨兵移交并入 Task 1（11 处哨兵改 100 + 099 用例 E 改 `toContain(99)` + 新测试补「100 是末位迁移」锁） — 计划漏写了本仓惯例（`099_momo_task_edit_tools.ts:10-11` 明文），属计划缺陷；哨兵是机械活、与迁移同提交最自然 — 代价：Task 1 的 diff 多出 11 个测试文件；后续若再加迁移照此办理。

5. Important 2 照评审修（假计时器 + `toBeGreaterThan`） — 计划原文的 `updatedAt ≥ createdAt` 是我写错的断言，规格（Interfaces「同时 bump updated_at」）才是准绳 — 代价：无。

6. `updateRemoteBinding` 对不存在的行保持静默 no-op（void） — 后续任务里「会话已被解散、绑定行随之级联」时引擎的回填更新不该抛错；调用方需要「行还在不在」时用 `getRemoteBinding` 先判 — 代价：调用方漏判时更新无声丢失（Task 8 的派单里带上这条）。


**任务 2**

7. worktree 建出来是游离 HEAD、分支 `feat/remote-session-parity` 并不存在（原生 worktree 工具的行为；任务 2 实现者回报时才发现） — 在当前 HEAD `87357fda` 处 `git branch feat/remote-session-parity HEAD && git switch`，此前六个提交全部锚到分支上，内容零改动；主检出仍在 `main@93843245` — 代价：无（若未发现，收尾时分支会缺失）。

8. 任务 3 计划里「去掉 final 后思考帧 `streaming === true`」与设计 §6.3 矛盾，按设计订正（`streaming` 为真当且仅当最近事件是思考增量且消息未终态），并补「未终态的思考帧恒进 `openStarts`」 — 否则正文开始后思考事件滑出尾部重读窗口，主节点永远收不到「思考结束」 — 代价：无。

9. `aggregateFrames / aggregateTail` 的线上输出保持不变（既有二十余条精确 `toEqual` 用例不改），`firstRowid` 改走 `aggregateFramesDetailed` 与 `TailAggregate.firstRowids` 两条旁路；`FrameEventRow.source` 在任务 3 可选、任务 4 填实 — 计划原文让两个既有函数直接返回带 `firstRowid` 的帧，会迫使既有用例全部改写 — 代价：多一个导出函数与一个映射字段。

10. 设计 §8「旧断言『thinking 整族丢弃』改写为新语义」不执行——`ext` 关闭时思考事件照旧丢弃，该既有断言仍成立。


**任务 3**

11. 顾虑 1 接受——`MessageEventRow.eventType` 是主进程与渲染层的镜像契约，两端必须同提交修改（momo-boundary-rules 第 4 条），任务书的文件清单漏了它 — 代价：无。

12. Task 3 的 Important（`think:` 锚点把整段思考行纳入 tick 重读跨度；未终态帧首距游标超过 `FRAME_ROWS_CAP = 2000` 时 `tickFrames` 把游标钉回 `readFrom + 1999`、该订阅的实时尾流冻结）不在任务 3 返工，并入任务 4 的窗口策略——每拍先取会话最大 rowid，读取窗起点取 `max(原 readFrom, maxSeq - rowWindowRows + 2)`，游标只朝前推进；窗口被裁掉头部的帧是截断视图，由任务 7 的尾缀规则跳过 — 既有机制本来就只对正文 + 工具行有此隐患，思考锚点让它从极端变成常态可达 — 代价：超过窗口上限的单个正文段在流式期间显示滞后到 final（终态全文权威）；计划已补入两条用例与一条规则（`a2404cae`）。

13. 流式 `message` 帧登记进 `openStarts` 保留（评审评估：相对 `think:` 锚点只多锚 1 行，且让 `seq` 等于设计 §6.3 的「该消息首事件的 rowid」）。


**任务 4**

14. A（Important，数据安全）进任务 4 修复轮——向后页的聚合窗口上沿向后再读一段前探（至少 `TAIL_BATCH_MAX`），横跨 `fromSeq` 的帧因此聚整、被 `seq < fromSeq` 滤掉；探针改写成正式回归用例（A1 / A2 / A3）后删除 — 调用方投影器还会加三道守卫（收缩保护、按 callId 去重、向前翻历史时已有帧不缩），前探之外的续帧（一条帧静默超过前探长度后再继续）仍可能是半帧，由投影器兜底 — 代价：向后页每次多读一截。

15. G 记为已知局限、不在本计划修 — 未终态帧首距游标超过窗口上限时被裁出的在途工具帧不上行（ext 关闭时改前同样如此：在途工具不进 openStarts、超过单拍余量即丢）；流式正文不受影响（新段在窗口内），历史翻页可完整取回；彻底修法是把尾部推送改成增量聚合（内存里保存未终态帧的状态、每拍只读新行），另行立项 — 代价：团队会话里一条在途工具前若积压超过 2000 行别的事件，该工具帧在实时流里缺失，直到翻历史才补回。

16. Important 1 照评审修——删掉那道额外的生命周期帧剔除（调用方按行 id 幂等、`status` 只朝终态走，重复无害）；A2 改为断言 `msg:A` 存在且 `status === 'done'`；页边界拆开同消息帧组不在服务端处理（投影器幂等消化） — 那道剔除是修复轮里实现者自加的，与补充要求 7 的字面相反 — 代价：无。

17. Important 2 照评审方向修——底边按「该帧归属消息在窗口首行之前的最后一个事件是不是 `text_delta`」判跨边（是则该段从窗口之前续过来、丢掉），归属消息从 frameId 推导（`<messageId>` 或 `<messageId>#n`；工具帧有 start 才成帧、天然整帧，不丢）；向前页首窗对所有「窗口内有行、`afterSeq` 之前也有行」的消息补齐，预算内补不齐的整条丢 — 窗口相对 `firstRowid` 只认得出窗口首行那一条跨边帧 — 代价：每页多一条按消息分组的存在性查询。

18. Important 3——预算用尽且窗口全落在跨边帧内、凑不出整帧时回 `{ frames: [], hasMore: false }`（如实表示「到不了」，调用方按设计 §7.5「对端回空页则置 history_exhausted」收口），不再回 `hasMore: true` — 空页加 `hasMore:true` 是一个无法被满足的应答；默认预算 8 × 2000 行，触发面是单条消息超过 16000 个事件 — 代价：这种巨型帧之前的更早历史被标为翻尽（已知局限，记入设计附录 B）；计划原文「到上界仍不足则返回已有的整帧并 hasMore: true」订正为「有整帧则返回并 `hasMore: true`；一个整帧都没有则 `{[], hasMore: false}`」。

19. Important 4——守卫只在 `openStarts` 非空（确有未终态帧钉住读窗）时抬窗；为空时沿旧公式每拍推进、不查 `MAX(rowid)` — 冻结只在有帧把读窗钉在游标之前时才发生，纯积压场景旧公式本就不冻 — 代价：无。

20. **数据通道改为「原始事件复制」**——主节点不再消费帧；子节点新增一个按序号分页的只读方法 `session.events`（请求 / 应答，hub 透传，主节点在会话被看着或回合在途时每 500ms 拉一次，不另做推送），返回原始 `message_events` 行（思考事件只留类型与镜像标记、不带内容；steer 的 context 与派发嵌套标记剥掉）与消息头；主节点把事件原样落进本地 `message_events`（载荷加 `mirror: true` 与 `remoteSeq`），渲染由本机既有管线接管 — 帧协议是给只读查看器设计的显示投影：段号窗口相对、T-070 退化单帧、尾部每拍重读整窗，三轮修复每修一刀冒出下一处（半帧 / 冻结 / 生命周期帧丢失 / 段号错位），而设计 §4 不变量 1 的字面就是「副本按对端事件序号对齐」；换道后这些问题整类消失，工具参数与结果从「摘要 200 字 / 结果 800 字」变成全量 — 代价：任务 3 的帧增量与任务 4 的 ext 接线失去消费者（聚合器 ext 能力保留为默认关闭的可选能力，`view-server` 的 ext / agentLabel 接线删除）；任务 7（投影器）与任务 8（引擎）按新通道重写；hub 契约改为「一个透传方法」而不是「帧白名单放行」。

21. 任务 4 继续收口（它对既有「查看节点工作空间」功能是净改进：历史可翻到头、深帧不再冻结），fix round 2 = N1 / N2 用「归属消息首事件进窗口」规则修（底边消息在窗口之前还有事件 ⇒ 续读到该消息首事件进窗或预算用尽，期间不因 `limit` 退出；预算用尽时该消息的正文帧整条不返回）+ 删除 `view-server` 的 ext / agentLabel 接线（换道后无消费者，旧查看器不该收到新帧种）+ 相应用例调整 — F1 夹具在 main 上四帧齐全、新代码下两段正文消失，是必须修的回归 — 代价：再一轮实现与复审。

22. 本检出没有可用的 AOCI 索引（worktree 无 `aoci.txt` / `.aoci`；主检出的 `aoci.txt` 只有 1.4KB 骨架）——压缩恢复后的 Whole-Index 重载没有可加载的对象，建立索引不在本次任务范围，未调用任何 aoci 写入类工具 — 代价：无（收尾的 `aoci_maintain` 同样不适用，最终汇报时告知负责人）。

23. 计划定稿时补四处换道后暴露的缺口——(1) `agents_json` 旧计划无人写值 → `session.events` 应答带对端成员快照 `agents`，引擎发现不同才写；(2) 步 1 取消「向前翻历史」（`beforeSeq` / `pullEarlier`）：首次同步从序号 0 按页追平，否则跨边界消息的早段事件后到会排在其晚段之后；`history_exhausted` 改记「首轮是否已追平」并按轮持久化（不按每页现算 `last_remote_seq === 0`）；(3) 定位保留设计 §7.5 的两个来源：进度拍 + 对端 `view.sessions` 补查（delegationId 精确匹配 → 标题相同 → lastSeq 最大），对端会话 id 变化时序号归零；(4) `session.events` 页加 2 MiB 字节上限 — 代价：引擎任务拆成 8（纯逻辑）与 8b（生产端口 + 接线），多一轮评审。


**任务 5**

24. **「事件序号」= 子节点 `message_events.rowid`**——真实 schema 里 `message_events` 的主键是 TEXT `id`，`seq` 列是单消息内序号（`UNIQUE(message_id, seq)`），跨消息全序只能是 `rowid`；线协议 `seq` / `afterSeq`、主节点 `remoteSeq`、绑定列 `last_remote_seq`、引擎与复制器里的「seq」一律指它（Task 4 的帧页按序号开窗本就用的 rowid）— AGENTS.md「架构关键点」里「`message_events.seq` 自增主键」一句与真实 schema 不符（既有文档漂移，Task 13 改准）— 代价：名字沿用 `seq`（迁移 100 的列名与 Task 5 已落地），靠注释与计划里的术语约束防混用。

25. 实现者额外新增的 `tests/hub/session-server-ports.test.ts` 保留——生产端口的读取 / 字节上限 / 成员解析是本任务最容易出错的一段，任务书的测试清单漏列了它 — 代价：无。

26. `SessionRemoteInfo` 加 `groupId`，渲染层经新增的 `peerProtoVerOf(remote, groups)` 从组成员清单取对端协议版本 — 摘要里原本没有组 id，而对端版本只存在于组成员清单（`HubGroupMember.protoVer`），输入框的「版本过低」占位无从判定 — 代价：摘要多一个字段。

27. 对端协议版本**未知时不拦发送**（hub ≥ 1.15 即可发；对端版本已知且 < 1.15 才拦）— 节点直连路由（无组）的会话对端版本无从得知，按「未知即拦」会永远只读；hub 拒绝时原话显示在输入框上方 — 代价：对端确实过旧时用户看到的是一次失败的发送，而不是事前禁用。

28. `session.*` 请求的 `groupId` 改为可选（绑定行 `group_id` 为空串的节点直连路由不带该键；应答器与 hub 的定向转发以 `targetNodeId` 为准）— Task 5 已按必填落地，类型改动并入 Task 7（它本就改 `session-wire.ts`）；Task 8 / 9 的引擎在空串时不带该键 — 代价：无。

29. Task 6 的 `ensureRemoteBinding` 在「新建会话」与「复用既有会话」两条路径上都调（幂等：已有行不动）— 重试派发会复用升级前建的跟踪会话，只在新建路径写绑定会让这类会话永远绑不上 — 代价：无。

30. 应答器核对请求方——`RequestEnvelope` 若带请求方节点 id，三个方法都在登记校验里核对它等于登记的 `owner_node_id`，不等按「未登记」应答（`not_found`，不暴露会话是否存在）；信封不带请求方则记入报告与代码注释（依赖 hub 侧鉴权）— `session_remote_owners.owner_node_id` 这列本就是为此而设，同组的其它成员不该读写别人的会话 — 代价：回环测试的 fake 要把 `from` 填对。

31. 启动回填顺手给「登记会话里没有任何事件的 owner / system 行」各补一条 `direct_body`（幂等）— 否则升级时已在途 / 已完结的委派会话，升级前的用户指令与系统卡永远到不了主节点（`messages` 只随本页事件返回，无事件的行没有序号位置）；渲染层聚合器对 `direct_body` 无分支、原样忽略 — 代价：升级后首次启动多一次扫描。

32. Critical / Important 的修法——回填只补缺（已登记的跳过，绝不覆盖 `group_id`）、逐条容错；两个启动调用收进一个可测的函数（各自 try/catch + warn），任何失败都不挡 `startClient` — 代价：无。

33. 修复轮一并收三条小项——正文上限改按 UTF-8 字节（`SESSION_SEND_BODY_MAX` 的口径是字节，任务书用例也写「32769 字节」）；`agents` 四键投影的用例让 fake 多带一个键；脏 `payload_json` 不再静默成 `{}`（记 warn）— 代价：无。

34. 对端的嵌套子 agent 行在主节点**平铺**复制（`parent_stream_session_id` 恒空、发送者按该行自己的实例解析）— 消息头不带嵌套信息，工具事件的派发嵌套标记已在子节点出口剥掉（设计 B2），主节点无从嵌套；平铺后按时间顺序各自成组，不丢数据 — 代价：对端团队会话的子 agent 回复在主节点不嵌套在派发它的工具芯片下（设计 §11 已知限制）。

35. Task 6 的 `backfillRemoteBindings()` 在 `initHub` 里的调用同样包 try/catch + warn — 启动期任何回填都不得挡 `startClient`（Task 5 Critical 1 的同类）— 代价：无。


**任务 6**

36. Important 1 照评审修——删掉 `!input.remoteOrigin &&`，回到任务书的写法（闸只看 `isRemoteBoundSession`），并补一条有鉴别力的用例：绑定会话 + `remoteOrigin:true` → 抛「远端会话不能在本机发送」、零写入 — 子节点应答器只会对登记会话带 `remoteOrigin`，登记与绑定互斥，旁路是多余的一条写入通路 — 代价：无。

37. `ensureRemoteBinding` 与启动回填**只给 `kind === 'task_execution'` 的会话写绑定、且永不抛**（会话行不存在 → warn 跳过；复用路径遇悬空的 `execution_session_id` 照旧静默返回 id，与改前一致）；回填 SQL 加 `EXISTS (sessions)` 与种类过滤 — `#T` 激活会把聊天会话写成任务的 `execution_session_id`（`task/activation.ts`），绑上一个带本地历史的聊天会话会被四道闸整体闸死；悬空链接是既有行为（解散跟踪会话不置空） — 代价：无。

38. 摘要路径不引入新的 N+1——`getRemoteBinding` 用缓存的预编译语句，`getSessionsForWorkspace` 用一次 `listRemoteBindings()` 建 Map 做批量投影（`remoteInfoOf(sessionId)` 保留给单会话调用方）— 负责人的库里几千条会话是常态，逐会话 `prepare + get` 是可感知的列表加载成本 — 代价：无。

39. 实现者自加的两条源码读取型锁收紧——`initHub` 锁改匹配「远端会话绑定回填失败」原文与其所在的 try / catch（不再用魔数窗口），名称改成「调用存在且包在 try/catch 里」；provider 装配锁断言数据源是 `hubGetPresenceNodes` 且取 `nodeName` — 原断言弱且对排版脆弱 — 代价：无。


**任务 7**

40. 评审 ⚠️「首次同步落到已有 legacy 投影行的会话时原始事件会重复落一遍」——前提不成立：旧远端面板（`RemoteSessionPanel`）只在内存里渲染帧、从未往主节点库写过镜像行，「hub < 1.13 纯文本降级投影」已裁定不做；主节点的跟踪会话里只有本地系统行（【发起方指令】/ 验收卡）与本地 owner 行，消息 id 与子节点的 UUID 不会相撞 — 代价：若日后发现有历史镜像行，补一次清理迁移。

41. 评审 ⚠️「任务书写加两个应答解析函数、diff 只交付一个」——第二个 `parseSessionSendResponse` 属 Task 9（其 Files 行已列），Task 7 交付一个是正确的；任务书措辞勘误。


**任务 8**

42. 协议补一个字段 `SessionEventsRes.pageMaxSeq`——应答器给出**本页返回的原始行**（字节上限截断之后、清洗之前）的最大序号，空页为 0；解析器缺省时用页内事件最大 `seq` 补齐（旧子节点不带该字段）、非法值按不成形处理；引擎按 `pageMaxSeq` 推进游标与决定是否续拉（`pageMaxSeq <= afterSeq` 即无进展、停）— 否则「整页都是被清洗掉的事件」会让主节点卡死在同一个窗口；同时给循环补上无进展保护 — 代价：协议多一个字段（hub 透传应答、不校验形状，step 4 同步契约）。

43. Important 1 照评审修——`await ports.hubRequest` 之后（成功与 catch 两条路）重读绑定行，`remoteSessionId` 与开轮时不同即中止本轮：不复制、不写绑定、不标 `gone`；`afterRound` 照常（前几页已落库）— 代价：每页多一次绑定行点查（已缓存预编译语句）。

44. Important 3——引擎记住在途轮次的 Promise（`Map<sessionId, Promise<number>>`，`finally` 摘除），`prepare` 等它（仍受 3 秒上限）；`syncForward` 的「不叠加」不变 — 代价：无。

45. Important 2——引擎直接 `import { logger } from '../logger'`（同目录 `delegation-runner` / `mirror-applier` / `tracking-session` 的惯例），测试 `vi.mock` 掉 logger；「纯逻辑」约束不排除 logger（它只是 electron-log 的 scope 与传输配置）— 代价：无。

46. 修复轮一并收的小项——多页中途失败的锁用例（已落库页推进、失败页不推进、返回已落库最大 seq）；空闲轮询不写绑定行（三个可选键都没有且游标不动时跳过，免得被看着的会话每秒两次 `UPDATE`）；`gone` 会话不挂计时器；`prepare` 的 3 秒上限盖住 `locate`；`handleUnlocated` 的拒绝分支记 warn；失败日志按（会话, code）去重；`onViewed(true)` 遇无绑定行的行为写进接口注释；标题匹配对空标题设防 — 代价：无。

47. 第 2 轮一并收六条小项——恢复 `async` 并补锁（被看着的会话挂着计时器时让 `getBinding` 抛，计时器回调不抛、`logger.warn` 收到「同步轮异常」）；失败去重在成功落库一页后清、换对端会话时一并清、非 RPC 桶把错误摘要并进 key；`prepare` 永不拒绝（`fail` 分支记一条 warn 后正常返回，接口注释写明）；游标取 `max(page.pageMaxSeq, 页内事件最大 seq)`（用 `replicated.maxSeq`——对端报小不卡死，正确对端下逐值相同）；`gone` 时摘计时器；`prepare` 等完在途轮次后重读绑定、未追平且无在途时在同一个 3 秒上限内再同步一轮；补两条锁（`prepare` 悬着时 `destroy`、等在途轮次那一路的 3 秒上限）；四处注释改准 — 代价：再一轮实现与复审。


**任务 8b**

48. Important 1 照评审修——`onHubOnline()` 的调用挪进 `onHelloSnapshot`（`presenceSeed = …` 与 `broadcastPresenceSeed` 之后；每次连接的 hello 都会回调）；源码锁改断言它落在 `onHelloSnapshot` 里快照写入之后；补一条行为锁（假 client：先 `onStateChange('online')` 再 `onHelloSnapshot([对端])`，库里有未定位绑定 → `view.sessions` 被请求）— 设计把「hub 上线」列为补查的三个时机之一，接到快照之前等于没接 — 代价：无。

49. 修复轮一并收三条小项——① `tests/hub/manager.test.ts` 文件级 `vi.mock` 掉引擎端口模块（或绑定仓库），11 例既有用例不再靠被吞的异常通过，`safelyRunRemoteSessionHook` 作为「hub 事件分发不因引擎失败而中断」的边界保留；② `replicate` 端口处理 `flush()` 的返回值：先冲掉积压（失败即抛、不复制——否则重拉会重复落事件），复制后再冲（失败即抛）——引擎按「复制失败」处理、游标不推进；③ 补一条锁：镜像的 `thinking_delta { mirror:true }`（没有 `delta`）不会被事件缓冲的相邻合并重建载荷、`mirror` / `remoteSeq` 完整保留 — 代价：无。

50. 接受 `event-buffer.ts` 合并条件的 `mirror !== true` 守卫 — 镜像事件载荷带 `mirror` / `remoteSeq`，D5 相邻合并会重建载荷；守卫只排除 `payload.mirror === true` 的事件、本地事件不带该键、行为逐字不变（`tests/agent` 371 文件口径下全绿）— 代价：共享缓冲多一个条件（复审核实本地合并用例未变）。

51. 转入 Task 9 的前置小项（单独一个 commit，随其评审包核）——① 任务 8 残留：`after_round` 的失败去重清桶挪到 finally 里 afterRound 没抛之后；`gone` 时只摘计时器、不动 `sentAt`；(e) 的负向分支补锁（在途轮次已追平 → 不发第二个请求；`await existing` 路径上 `destroy` 后不再发请求）；两处注释残留；`tick` / `armPollingIfHot` / `onViewed` 里同步端口调用的兜底（try/catch → logger.warn）+ 一条锁；② `tests/hub/client.test.ts` 补「成功 hello 时 `onStateChange('online')` 先于 `onHelloSnapshot`」的次序锁（新接线两次依赖这个次序，现在没有任何测试锁住）；③ 任务 8b 残留：源码锁改为断言整个 `onStateChange` 回调块不含 `onHubOnline`、锁文件头注释改准 — 代价：无。


**任务 9**

52. Important 1 照评审的方向修——把 `PLACEHOLDER_TITLE` 与 `applyFirstMessageTitle`（含标题截断）抽成只依赖 `storage/db` 的叶子 `im/session-title.ts`；`session-ops.ts` / `session-naming.ts` 改为从叶子 re-export（`session-service.ts` 等调用点不动）；端口模块 import 叶子 — 比「端口闭包内调用期动态 import」结构更干净，且不留一条运行期才暴露的依赖 — 代价：多一个小文件与两处 re-export。

53. 修复轮一并收八条小项——`send` 预检在 `await peerProtoVer` 之后重读绑定行（对端会话 id / 节点变了抛 `notReady`——与同步轮「在途核对绑定身份」同口径）；急停的 `isRemoteSession` 为真而 `remoteStop` 未装时抛「未装配」（不静默返回 0/0）；`tick` 兜底的 warn 走 `logFailureOnce`；同轮「页 1 成功、页 2 失败」时失败桶不被清（本轮有过失败就不清）；`gone` 只摘计时器的用例补一条时钟拨过 `REMOTE_SENT_HOT_MS` 的反向锁；`session:setRemoteViewed` 校验参数、hooks 未装配时与其它远端分支抛同一句、`RemoteSessionHooks` 删掉无人读的 `stop`；`manager.test.ts` 的端口替身加 `satisfies RemoteSessionEnginePorts`；引擎文件头补「发送与停止」— 代价：无。

54. 实现者改用 `opencode/deepseek-v4.1-flash-free`（同一个模型、免费通道，不占 GLM 额度）续做任务 9 修复轮与后续任务，直至阿里配额重置；该通道不可用时回落 `zhipuai-coding-plan/glm-5.3-flash`；评审仍用 GLM-5.4 — 负责人定的分工是「按模型」而不是「按提供方」，换通道不改变写代码的模型 — 代价：免费通道的限流未知。

55. `session-server-ports.ts` 出环的修法——重依赖改为**启动期动态 import 预加载**（`bootRemoteSessionChildSide` 异步化：先 `Promise.all` 动态 import 五个模块存进模块级引用，再装挂钩与回填；`hub/index.ts` 的 `session.*` 路由在分发前 `await` 这次预加载；未加载时端口抛明确错误）— `SessionServerPorts` 的同步接口与纯应答器的测试不动；经 `hub/index.ts` 注入会给大环新增环内边（`hub/index` 与 `agent/*` 同在环里），同口径仍不过 — 代价：启动多一次预加载（模块此时多已加载，微秒级）。

56. 导入环门禁的口径自此写明——源码口径（静态值导入 + 值 re-export、跳过 `import type` 与 `import()`）四个既有环，成员**只减不增**、新增环内边 0 条；本分支新增的模块不得出现在任何环里；用 `.superpowers/sdd/2026-12-25-remote-session-parity-step1/import-cycle-scan.mjs` 复核（Task 4–8b 的新模块已核：除 `session-server-ports.ts` 外都不在环里）

57. 接受预加载串行 await 的偏差（模块在启动期多已加载、串行各 < 1 秒；并行形态在测试运行器下死锁无解）与「加载失败后允许重试」— 代价：启动多几次微秒级的 await。

58. 导入环扫描脚本入库——Task 13 把它作为 `electron/scripts/import-cycle-scan.mjs` 提交（带文件头说明与用法），计划全局约束里的路径随之改指仓库内路径 — 这条门禁此前只靠人记得去算，这次的缺口正源于此；gitignored 的一次性脚本在别的检出里找不到 — 代价：多一个 150 行左右的脚本。


**任务 10**

59. Important 1 照评审修——`AggregatedStream` 加 `hasThinkingPlaceholder`（`segments.some(s => s.kind === 'thinking' && s.placeholder === true)`），并进两处门控与 `AgentReplyGroup` 的 memo 键串；补 `MessageBubble` / `AgentReplyGroup` 级行为锁（`thinking_delta{mirror}` + `text_delta{mirror}` + `final{done}` → 渲染出「远端未传输」）— 任务书的 Files 没列这两个文件，是计划缺口 — 代价：本地流逐字不变的前提下多一个派生布尔。

60. Important 2——聚合器加 `case 'thinking'`，与 `thinking_delta` 共用 `mirror === true` 分支（非 mirror 的 legacy `thinking` 维持现状）；补用例。

61. 修复轮一并收五条小项——降级（`task.steer`）路径带引用时抛「远端会话暂不支持引用，请只发文字」（与直发路径主进程的人话拒绝对称，不静默丢 `context`）；hub 离线且无降级通道时抛「节点离线，恢复后可继续发送」而不是「版本过旧」；store 层补一条对端版本路径的行为锁（groups 里对端 `protoVer '1.14.0'`、hub `1.15.0`、out 任务 → 调 `steer`）；`AgentStreamBubble` 的 `placeholder` 透传补回归锁；`ThinkingSection` 的空占位渲染成 `<div>`（不是点不动的 `<button>`）、非空占位给箭头；RED 证据贴原始输出不摘录 — 代价：再一轮实现与复审。

62. Task 10 第 2 轮——`sendMessage` 的远端分支在发送时**现取快照**：`Promise.all([ipc.hub.getStatus(), ipc.hub.getNodes(), ipc.hub.groupList()])`，`online` = hub 状态为 online 且在线节点表含对端，`sendCapable` 由快照现算；任一 IPC 失败则原话抛出（显示在输入框上方）；不再读 `hub.store` / `hub-group.store` — 「生效性 ≠ 可见性」的既有教训（2026-12-06 / 12-14 两次实录）：判定用的数据源必须是新鲜的，不能依赖「恰好有别的视图初始化过 store」— 代价：发送时多三个轻量 IPC。

63. Task 11 的输入框远端模式沿用同一原则——挂载时保证 hub store 已 `init()`（状态 + 在线节点订阅）并拉一次组清单，`online` / `sendCapable` 从 store 现算；打开会话 / 聚焦时刷新。

64. 转入后续任务的小项——Task 11 前置：`timeline-height-estimate.ts` 的门控跟上 `hasThinkingPlaceholder`（回复组行与独立行两处 + 一条占位行用例）；Task 12：镜像行（`source === 'hub'`）不挂 `ChangesChip`；Task 13：主进程 `eventType` 并集补 `'thinking'` 与两端对齐（或加同步锁）、跨端文案 / 谓词的同步锁候选交整分支终审。


**任务 11**

65. Important 1 照评审修——本地读（`getStatus` + `getNodes`，决定 `online`）先到先应用，`groups` 单独到达再合并；首份本地快照到达前胶囊不渲染那两句文案、输入框不按离线禁用（`loaded` 三态）— 这与前置小项 (A) 是同一类问题换到了首帧 — 代价：hook 多一个状态位。

66. Important 2——夹具给一条命令与一个可用成员，键入 `/` `@` `#` 断言三个组头都不出现；以变异自证（去掉 `MentionInput.tsx` 的远端短路 → 必红），原始输出贴进报告。

67. 修复轮一并收十条小项——① 补 `lib/use-remote-session-hub.test.ts`（presence 增删、断线→重连、快照 reject 至少三条）；② hook 改调单源 `remoteOnline`、不手抄；③ 快照加世代号（事件之后丢弃旧世代的 `refresh` 结果）；④ `groupListWithTimeout` 清定时器、并从 hook 模块挪到 `lib/` 叶子（`session.store.ts` 在反向 import 一个 hook 模块）；⑤ 远端模式关掉粘贴图片 / 拖入文件 / 拖拽遮罩（设计 §7.5：输入框不提供引用入口是第一道、主进程拒绝是兜底）；⑥ 删除留下的僵尸——`lib/resolve-tracking-task.ts` 整个模块、`composer-drafts.ts` 的 `saveSteerDraft` / `loadSteerDraft` 与 `steerDrafts` 仓、`globals.css` 的 `.remote-stream-cursor` / `remote-cursor-blink`、`HumanRequestPanel` 的 `onAcceptanceFullscreenChange` 孤儿 prop（逐项 grep 证零消费者再删）；⑦ 未绑定提示对本机任务会话有一帧误闪（`executionTask` 异步反查未返回时）——判定落定前渲染中性的「正在定位执行会话…」而不是未绑定提示；⑧ 芯片的空串模型名按「没有」处理（分支既定口径）；⑨ 头部顺序补「状态胶囊在模型芯片之前」的断言、「页面文本不含补充指令」那条恒真断言改成有效的；⑩ 行高估算用例的推导注释改准 — 代价：再一轮实现与复审。deferred：两个 hook 实例各取一份快照（量级可忽略）。

68. Task 11 第 2 轮——N-1 远端下传空函数（`onDropFiles={() => {}}` / `onPasteImage={() => {}}`）让 `RichComposer` 走到 `preventDefault`，补 `defaultPrevented` 锁（拖放与粘贴各一条）；N-2 `#` 键入后先 `await act`、按 `#T-9 · 委派任务甲` 断言，并补一条非远端会话的正向对照；N-3 状态事件的 `setSnapshot` 带 `loaded: true`；N-4 `getStatus` 悬停时同步断言无状态胶囊、编辑面可写、无离线占位；N-5 pending 窗口照常渲染 `<MessageList />`、只压住未绑定提示（任务会话互切不再重挂）；N-6 超时用例改成「推进 2.1 秒后 groupList 才返回 → peerProtoVer 仍 null」+ `vi.getTimerCount() === 0`；N-8 两处文档改准 — 代价：再一轮实现与复审。


**任务 12**

69. 转入 Task 13 的前置小项（renderer，单独一个 commit）——① 卡片级 `drop` 收窄为「`dataTransfer` 带文件时才 `preventDefault`」（Task 12 前置小项的「一律拦截」把往编辑面拖入文字 / URL 的原生插入也禁掉了——main 既有的可用行为，按回归处理；补一条「文字拖入不被拦截」的锁）；② 远端成员浮层的行与时间线同名同头像（名字经 `remoteDisplayName` 本地优先、头像取本地同 slug 成员 emoji 回落 Bot）；③ `MessageList.test.tsx` 的远端名字断言让本地名与对端名不同以获得鉴别力；④ `remote-operator:unknown` / `remote-agent:unknown` 登记进名字 Map；⑤ 测试夹具里的 `as never[]` / `as never` 改成显式 `Partial<AgentDefinition>` 工厂 — 代价：无。

70. Task 13 拆成三步——13a（实现者）：前置小项 + 回环集成测试 + 事件类型并集两端对齐 + 导入环扫描脚本入库 + 定向测试；**并入 main**（实现者解冲突）；13c：在并入后的代码上跑一遍全量门禁（先重建 dist）；13b（控制者）：文档回填 — 全量门禁在并入 main 之后只跑一遍，省掉一次 10 分钟级的全量 — 代价：无。


**任务 13a**

71. 回环采用第三种做法——**子节点一侧真库、主节点一侧内存仓库**：同一个测试库里放子节点会话 `s-child`（消息与事件）与主节点会话行 `s-master`（空）+ 它的绑定行；主节点一侧用**真引擎 + 真解析器 + 真复制器**，但把主节点写消息 / 事件的仓库端口换成测试内的内存实现（`replicate` = `replicateEvents(…, 内存 ports)`；`getMessage` / `insertOwnMessage` / `pushMessageRow` / `afterRound` 同样换成内存版）— 主节点自己的 owner 行 id 也等于 `clientMessageId`、与子节点同库必撞主键；实现者的甲（进程内切换两个库连接）会踩到仓库模块的模块级预编译语句缓存与事件缓冲单例（本仓测试套件从来是一个文件一个库，切换连接这条路径没人走过）；乙丢掉的恰是回环独有的价值（主节点行与事件的端到端断言）— 代价：主节点一侧的 SQL 落库不在回环里（已由 Task 7 / 8b 的真库单测覆盖），内存仓库需忠实实现八个仓库端口的语义（约 60 行）。

72. 回环用例 ⑥（开机清扫）取消——主节点行不在库里，测不到；`sweepStaleStreaming` 跳过 `source='hub'` 已由 Task 2 的变异自证锁住。其余五个用例的行 / 事件断言落在内存仓库上；用例 ② 在 `syncForward` 之前先 `getEventBuffer().flush()`（子节点的 `direct_body` 事件经生产事件缓冲落库）。

**整分支终审与修复波（2026-12-27）**

73. 文档收尾的三处措辞——`AGENTS.md` 条目里「较 main 侧净增」由带「量级」的转述改成静态口径的确切数；设计稿状态行写「步 1 已实施」（真机验收与 hub 1.15 另列）；计划复选框统一勾选、执行期以台账为准 — 实现者报的数字控制者逐项复核过，没核的不写成事实 — 代价：无。

74. 整分支终审的评审范围取 `9118c755..HEAD`（已并入的 main 顶端），不取分支起点 `93843245` — 后者会把 main 自己的 60 个提交也算进来 — 代价：「冲突解决前后」的差异不单列给评审者，靠评审重点盯。

75. **终审 I1（子节点读查询每次轮询全量扫本会话事件）的修法不采纳评审建议的 `CROSS JOIN`，改用有界写法**——`WITH cand AS (按会话取消息，且该消息的末事件 rowid > 游标)`，再只在这些消息里取游标之后的事件；依赖「同一消息内 seq 与 rowid 同向」（三处写者——事件缓冲落盘、`agent/runtime-spawner` 的直写、启动回填——都是 `nextSeqForMessage` 现算 `MAX(seq)+1` 后追加；rowid 由 SQLite 取表内最大值 + 1） — `CROSS JOIN` 把成本换成「游标之后所有会话的事件」：被看着的会话闲置、子节点在忙别的会话时，每次轮询全扫此后别家追加的行、随时间只增不减（控制者实测稳态一律 17ms，比改前的 1.7–6.6ms 还差）；有界写法稳态 5.9ms → 0.17ms（20 万事件的会话，Electron 内嵌 SQLite 3.53.2），计划与预期一致，结果集与改前查询逐行等价（参照查询留在等价锁里），计划锁对 `CROSS JOIN` 写法也会红 — 代价：追平阶段的每页与「单条巨型消息在流式时」仍是 O(本会话事件数)（一次性 / 与改前同级）；消息数上千的会话每次轮询约 0.7µs × 消息数；不变量靠注释与等价锁守，等价锁守不住「将来出现乱序写者」。

76. 页字节上限按 UTF-8 字节数累计（`Buffer.byteLength`），不按 `payload_json.length`（UTF-16 码元） — 全中文载荷按码元算实际上限接近 3 倍；hub 1.15 的帧上限要对着一个真实的数字定 — 代价：非 ASCII 载荷的页在行数上更早截断。

77. 渲染层 `receiveMessage` 对新行按 `(createdAt, rowId)` 找插入点（与 `loadOlder` 的游标推导共用 `compareTimelineOrder`），插入点在末尾时仍走 `[...existing, msg]` — 首同步超过 `prepare` 的 3 秒上限时 `afterRound` 一次推送整轮被触碰的全部行（含比 `getMessages` 的最近 50 行更早的），改前无条件追加到末尾让时间线中段乱序、直到重启才恢复；本地会话的新行时间恒最大，行为逐字不变 — 代价：无。

78. 导入环门禁机械化——扫描脚本导出 `scanImportCycles` / `parseCliArgs` / `formatBaseline`，`tests/scripts/import-cycle-lock.test.ts` 把基线（`f4146315` 上的四个环 38 / 8 / 3 / 2：成员 51 条、环内有向边 111 条）固化进测试：成员 ⊆ 基线 ∧ 环内有向边 ⊆ 基线 ∧ 环数 ≤ 4 — Task 9 Important 1 的根因（`session-server-ports.ts` 静态导入五个重依赖进大环）是手工跑脚本才发现的；入库一个仍要人记得去跑的脚本，缺口还在 — 代价：把一个大环拆成两个、总数超过 4 会红（出路是有意识地更新基线）；锁每次约 0.4 秒扫描 + 4 次子进程。

79. 终审 I2 / I3 / I4 照评审修；四条 Minor 并入同一波修复（删零消费者的 `deleteEventsByMessage`；远端 `session:send` 在本机校验正文，与子节点应答器共用 `validateSessionSendBody`；hub 快照随 `nodeKey` 重置为未知态；扫描脚本 `--watch` 后随选项不再当路径）；其余 9 条 Minor 记已知限制（§11）不修 — 代价：那 9 条留给 hub 1.15 真机联调时按实际表现定级。

80. 评审「搁置未判」十条逐条裁定：帧聚合器 `ext` 能力（零消费者）本分支保留，去留随步 2 / 步 3 的设计定；镜像行参与启动期压缩快照回填、对端离线后残留 `streaming` 镜像行使计时器空转——记已知限制（§11）；其余七条维持既有裁定 — 代价：`ext` 若最终用不上，约 100 行代码与 228 行测试要多养一阵；启动回填若在大库上成本显著，要补一个排除条件。

81. 修复波实现者的六处偏离全部接受（F2 的改前 RED 以变异补证并如实注明——原始证据文件被一条手滑命令覆盖；F2 测试 2 改为直接断言首元素——游标版在改前实现上也是绿的；多写的用例；`--baseline`；F4.6 多改 4 个同病文件；F6 校验次序） — 代价：无。

82. 范围内复审（`f4146315..f8149aef`）的残留由控制者直接订正、不开第二波修复——两条修复波自己写进去的不实注释（扩展帧类型的生产消费者；有界读查询的成本边界与「只经缓冲」的措辞）与三条 nit（文件头多一个反引号与措辞、CLI 子进程用例加超时），纯注释与测试、零行为变化，提交 `35c6554e` / `e600f6f0`；范围外观察四条记台账与 §11（`seq` / `rowid` 同向的不变量没有锁——候选后续是源码读取型锁或把三处写者收成只能经 `nextSeqForMessage` 追加；`rowid` 复用让主节点漏掉一条；steer 降级路径不在本机校验正文；`lastMessageAt` 旧行写旧时间） — 代价：那四条留给后续立项。

## 附录 C：时钟偏移校正（2026-12-29，分支 `fix/remote-session-clock-skew`）

### C.1 现场

负责人在 Windows 双主机 + 一台服务器（各部署 hub 与 App）上验收远端会话，主节点副本「#T-170 · → jjl-45」的消息顺序错乱；提供的两节点库里，主节点会话 `153d6c16…` 绑定到从节点会话 `86b7f8ee…`（「你可以做什么」）。按时间线口径 `(created_at, rowid)` 排出的主节点副本：`远端已提交验收` → 用户消息 → `【任务启动】` → 回复 → `验收通过` → …→ 用户消息 ×2 → 对前一条消息的回复；正本上每条用户消息后面紧跟它的回复。

同一条直发消息在两边的 `created_at`：`de30ddef` 19:23:57.000 / 19:25:14.000（差 77298 ms）、`1c2c9319` 19:27:11.000 / 19:28:28.000（77317 ms）、`38d2faef` 19:27:51.000 / 19:29:09.000（77307 ms）；五对「从节点写完回复 / 主节点应用终态」的 `updated_at` 也是恒定的 77–78 秒。**从节点的时钟比主节点快约 77.3 秒。**

### C.2 根因（设计缺口，不是实现偏离）

副本把两种时钟混在一条时间线上排序：镜像行的 `created_at` 是对端时钟（首次同步照抄、其后 `max(对端时间, 本地最大值 + 1)`），主节点自己写的行——直发的用户消息、`远端已提交验收` 这类里程碑——是本机时钟；时间线处处按 `(created_at, rowid)` 排序。§7.4「对端时钟偏了只影响显示的时刻，不影响顺序」只在主节点不往会话里写行时成立；单调钳制只防了对端时钟**落后**的一侧（§7.7），对端**超前**且本地行夹在中间时，本地行会被排到实际在它之前产生的镜像行之前。本机验收的两个实例共用一个时钟，所以四轮双节点真机验收都没暴露（正是悬置的「Windows 实机未验」）。

### C.3 修订

1. **协议增量（studio 单仓，hub 不需要发版）**：`session.events` 应答新增可选字段 `peerNow?: number`——子节点装配完这一页之后取的 `Date.now()`（毫秒整数）。hub 对 `session.*` 的应答原样透传、不校验（hub 1.15 设计 §5.4），字段经 hub 不需要任何改动；旧子节点不带该字段。
2. **主节点按往返中点估偏移**：引擎在每次 `session.events` 请求前后取本机时刻 `t0` / `t1`，应答带 `peerNow` 且是安全整数时 `peerOffsetMs = peerNow − round((t0 + t1) / 2)`（NTP 式，误差 ≤ 往返耗时的一半），随 `replicate` 的选项下传；应答不带或字段不成形 → `undefined`。
3. **复制器换算到本机时间帧**：镜像行的落库时间 = `head.createdAt − peerOffsetMs`；首次同步同样换算（修「里程碑排在任务启动之前」）。本节点的 `peerNow − peerOffsetMs = (t0 + t1) / 2 ≤ t1`，换算后的时间不会晚于应答到达本机的时刻。
4. **可信帧下钳制只管镜像行**：带 `peerOffsetMs` 的非首次同步，游标起点改为该会话**镜像行**（`source = 'hub'`）的最大 `created_at`，不再是全部行的最大值——本地行与镜像行已在同一时间帧，可以直接比大小。这样「用户连发两条、第一条的回复还在途」时，在途回复按真实时间落在第一条之后、第二条之前（旧钳制会把它压到第二条之后）。镜像行之间仍严格单调：对端时钟回拨或往返抖动让换算时间不大于游标时，落成「游标 + 1」。
5. **不变的部分**：本节点自己写的行（直发消息、里程碑）的排序键与写入时刻**一字不动**——§2 的反目标「为了对齐子节点的时钟，改本地行的排序键」继续成立；主节点自己的 owner 行仍不被对端头改写；`maxSeq`、事件落库、旧指令去重、`status` 只朝终态走都不变。不带 `peerNow` 时（旧子节点）行为与修订前逐字相同：不换算、游标仍取全部行的最大值。

### C.4 兼容与回退

- 两个节点都是新版才有 `peerNow`；主节点新、子节点旧 → 走旧规则（乱序仍可能出现，见 C.5）。hub 任意版本。
- 回滚：代码回退即回到旧规则；没有迁移、没有新表、没有新列，绑定行不动。
- hub 仓只在协议类型上补这一个可选字段的注释（hub 运行时不读它）。

### C.5 已知限制与已接受的取舍

- **存量副本不回填**：修订前已经落库的镜像行仍是对端时钟的 `created_at`，不重算（没有当时的偏移可依据）。它们与新行的时间帧可能不同：对端时钟超前时，新行换算后更早，会被镜像行游标钳到存量镜像行之后——顺序仍对（新行在事实上更晚），只是时间戳贴着旧行；对端时钟落后时存量行偏早，新行换算后自然更晚。**升级后的过渡窗口里仍会出 C.1 同形的乱序**：对端时钟超前的存量会话，其镜像行带着「+偏移」的旧时间戳，偏移那么长的窗口内新写的本机直发行会排在它们之前（回复被镜像行游标钳到旧行之后）——窗口过去即自愈，存量会话本来就已乱。
- **残余误差 = 往返耗时的一半（含对端装配时间——`peerNow` 在装配结束时取，装配耗时整段记在请求侧，估计的偏移偏大「装配耗时 / 2」，换算时间偏早同样的量；典型页可忽略，2.5 MiB 的追平页可达几十毫秒）**：真实间隔小于误差的两行可能互换（与同机同毫秒并列同一类）。
- **对端时钟在两行之间回拨**：镜像行之间靠游标保持单调，顺序按对端落库先后而非墙钟。
- **对端 `peerNow` 不可信**（伪造或不自洽）：诚实子节点页内每个头的 `createdAt ≤ peerNow`，此时 `peerNow − peerOffsetMs = (t0 + t1) / 2` 是换算时间的上界，不会晚于应答到达本机的时刻。`peerNow` 偏**大** → 偏移偏大 → 镜像行排到更靠前，与今天「对端时钟落后」的后果同类，由镜像行游标兜住单调；偏**小** → 镜像行排到更晚且没有上界（极端 `peerNow: 0` 时换算时间约为当前时刻的两倍，并把该会话的镜像行游标钉在远未来）。**自终审修复波起加一道一致性闸**：页内任一消息头的 `createdAt > peerNow` 时按「无偏移」处理——不伤害真实的大时差（诚实子节点不会出现），只挡不自洽的值。
- **旧子节点**（不带 `peerNow`）：行为与修订前相同，C.1 的乱序在混合版本下仍会出现；两个节点都升级后消失。
- **对时仍是好习惯**：偏移校正让顺序不再依赖两台机器对时，但显示的时刻在换算后是「本机时间帧下的近似值」。

### C.6 回归锁

复制器（`tests/hub/remote-session-replicator.test.ts`）：对端快 77307 ms 的首次同步（里程碑落在回复与验收之间）、非首次同步（两条直发之间的回复各归其位）、在途回复落在第二条之前、对端慢、对端时钟回拨（镜像行游标兜单调）、不带 `peerOffsetMs` 时三条旧时间规则逐字不变、主节点自己的 owner 行不被换算。引擎（`remote-session-engine.test.ts`）：`replicate` 收到的 `peerOffsetMs` 恰等于 `peerNow − round((t0 + t1) / 2)`，`t0` / `t1` 只包住 `hubRequest`；应答缺字段 / 非整数 / 负数 → `undefined`。解析器（`session-events-parse.test.ts`）：安全整数带出、其余丢弃且不判畸形。子节点（`session-server.test.ts`）：应答带 `peerNow` 且不小于页内任何头的 `createdAt`。App 级：隔离实例双节点 + 时钟差代理（`session.events` 应答里的 `createdAt` 与 `peerNow` 同加 77 秒）先在未修复的构建上复现乱序，再在修复后的构建上验正。
