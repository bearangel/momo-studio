# 远端会话 · hub 1.15（步 4 · 步 1 部分）——设计

- 日期：2026-12-27
- 状态：**已实施**（2026-12-27）。按负责人授权（「按照你的方式推进项目，任务开始」）由设计者按推荐方案裁定，未逐项请示；实现者评审的四条问题已分诊并写入（§3.1、§5.2、§5.5、§6.1、§6.5、§6.6），裁定清单见附录 A（A1–A11 为设计裁定，A12–A27 为执行期裁定）。hub 侧 `feat/session-rpc-1.15@cffcf06`（已快进合入 hub main 并推送，2026-12-29；未打标签、未发包、版本号未动；`033febc` 之后只有 CHANGELOG 订正、两条测试与再一次 CHANGELOG 订正）；studio 侧 `feat/remote-session-hub-1.15`（已把 `main@4dedc0e4` 并入本分支——先后两次：`49577290` 把 `main@5dc33686` 并入、`c4a3ea00` 把 `main@4dedc0e4` 并入；随 `2.1.0-alpha.109` 打包快进合入 main（2026-12-29）；整分支终审修复波之后 HEAD `8dfde417`〔`976b0ca8` 只动注释〕；后一次在 `im/events-pruning` 把 D3 的「投影后为空省略 key」补到 main 第五批新增的 `buildWireEventsAndSnapshots` 两个出口——语义冲突，git 不报）。双节点真机验收做了四轮（2026-12-27 / 28），结果见 §8 末尾；验收查出的步 1 缺陷由 Task 11a / 11b / 13 修复、Task 12 / 14 复验闭环。负责人可随时纠正。
- 上游：`docs/specs/2026-12-25-remote-session-parity-design.md`（下称「步 1 设计」）——它的 §6 是写给 hub 仓的原始契约，但附录 B 换道后 hub 侧的范围变了：帧白名单放行与按订阅者版本剥除**作废**（同步通道不再走帧），新增 `session.events`（原始事件复制）。本稿重列步 1 真正需要的 hub 侧范围，并补上 studio 侧的配套改动与验收。
- 涉及的仓：
  - **momo-hub**（`~/dev/AiProject/momo-hub`，`main@a036434` = `v0.7.7`，协议 1.14.0）：本地分支 `feat/session-rpc-1.15`，**不推送、不打标签、不发包**，发不发由负责人定。改动前基线：typecheck / lint 退 0，测试 21 文件 / 464 用例全绿。
  - **studio**（分支 `feat/remote-session-hub-1.15`，自 `main@41703445`——步 1 已合入）：配套改动 + 验收。
- 取舍一句话：**hub 1.15 先只放行步 1 的三个方法（`session.send / stop / events`），授权锚定到「创建该执行会话的那条委派的发起方」且每次复核同组，WS 信封上限 1 → 4 MiB 给事件页让路；studio 侧补「页信封预算」「子节点核对请求方」「草稿接管时登记所有者」与按方法抬高的请求超时——让步 1 在真实拓扑里可验、可用。**

## 1. 背景

### 1.1 为什么现在做

步 1 已合入 main，但远端会话在真机上恒只读——hub 不透传 `session.*`，studio 的版本门判「hub 过旧」。真机验收一项没做（隔离实例界面、双节点联调、三个专项、Windows）。步 2（请求转发）与步 3（直接新建）都叠在这条通道上：先在真实拓扑里把通道验实，比在没验过的地基上再盖两层稳；步 1 + hub 1.15 也是最先能用起来的一块价值。步 2 / 步 3 的方法等它们实现时再加到同一个本地分支——分支不发版，后面加不花钱。

### 1.2 hub 现状（读码事实，`a036434`）

- **分发**（`packages/hub/src/server.ts`）：一张 `RPC_HANDLERS` 表；入表方法先过「调用方协议 minor ≥ 方法门槛」守卫（低于回 `unsupported_method{method, requiredMinor}`），再过 `checkGroupRole`（只有 `LEADER_ONLY_METHODS` 里的方法受组角色约束），再进 handler。handler 拿 `ctx.nodeId`（来自连接鉴权，可信）。
- **透传先例**（`remote-view.ts` 的 `handleView / forward / acceptViewRes`）：校验 → 换 id 定向转发 `{ v:1, kind:'req', id, method, payload }` → 挂起表按 id 等目标的 `res` → `{ ok, payload }` 原样回给调用方；目标离线即回 `node_offline`，超时回 `internal`。`view.*` 每次调用都复核调用方与目标同组。
- **委派账本**（`delegations` 表）：`task_id, group_id, target_node_id, by_node_id, status, session_id（目标节点经 `task.report` 首拍 running 回填）…`——hub 知道每条委派的发起方、目标与**执行会话 id**。账本行不随组关系消失（退组只删成员行；组解散把在途委派置 `cancelled`，终态行留作历史）。
- **组模式**：`leader-follower`（缺省，组长独占委派 / 查看）与 `peer`（1.10 平行模式，任意成员点对点草稿委派，「查看全拒」）。`task.steer / accept / reject / continue` 的授权锚都是「调用方 = 发起方（`by_node_id`）」，不看组长。
- **信封**（`src/envelope.ts`）：`{ v, kind, id, method, payload }`，**没有请求方字段**；结构校验严格、未知字段容忍。
- **WS 上限**：`HUB_WS_MAX_PAYLOAD_BYTES = 1 MiB`（0.7.4 的安全加固：已认证节点单条巨包打 `JSON.parse`）。`ws` 对超限帧的处理是**断开连接**（1009），hub 进程本身不崩。
- 测试：vitest，真 socket wire（`createHubServer` + 临时库 + `enrollNode`），先例 `peer-mode.test.ts`、`server.integration.test.ts`、`protocol-catalog.test.ts`。

### 1.3 studio 现状

- 协议 1.15 的 studio 侧是本地镜像常量（`electron/src/main/hub/session-wire.ts`）：`SESSION_RPC`、`SESSION_RPC_REQUIRED_MINOR = 15`、`SESSION_EVENTS_PAGE_MAX = 500`、`SESSION_EVENTS_PAGE_BYTES_MAX = 2 MiB`（事件载荷按 UTF-8 字节）与全部请求 / 应答类型。pin 仍是 `momo-hub-protocol@v0.7.7`（协议 1.14.0）。
- 子节点 `session.events` 一页 = 事件（≤ 500 条、载荷合计 ≤ 2 MiB）+ 这些事件所属消息的**整行消息头**（含正文）+ 成员清单；`readEventsFromDb` 读的是落库原始行，**逐条没有上限**（本机推给界面的流另有 `event-projection.ts` 截断思考与工具结果，那条路径不经这里）。
- studio 节点在 hello 里报的 `protoVer` 取自 pin 的协议包（现为 `1.14.0`）。
- 子节点应答器只校验「会话已登记」，无从核对请求方（信封没有）；登记表 `session_remote_owners.owner_node_id` 写了但没人读。
- **子节点只在非草稿路径登记所有者**（`delegation-runner.ts` 的两处 `registerRemoteOwner`）；平行草稿被接管执行的 `adoptDraftExecution` 不登记，只有重启时的启动回填才补——真实拓扑里 peer 草稿的执行会话一打开就被子节点回 `not_found`，主节点把绑定标成 `gone` 且不可恢复（实现者评审查出）。
- 主节点调 `session.*` 的请求超时是 `hub/client.ts` 的缺省 10 秒（引擎不传超时）；主节点 ws 客户端没设 `maxPayload`（ws 默认 100 MiB）。

## 2. 目标 / 非目标 / 反目标

**目标**

1. hub 1.15.0 透传 `session.send / stop / events`：发起方 → hub → 目标节点，应答原样回，`pageMaxSeq` 等字段不丢。
2. 授权精确到会话、随组关系收回：只有「创建该执行会话的那条委派的发起方」、且双方仍在该组时能对它调这三个方法；两种组模式都成立。
3. 事件页在真实链路上不炸连接：任何一页、任何一条事件都**按构造**不会超过 hub 的 WS 上限。
4. 步 1 的真机验收可以做了，并且做完。

**非目标**

- `session.open`（步 3）与 `session.intervene / interventions / answer`（步 2）——等它们在 studio 侧实现时再加。
- 帧白名单放行、按订阅者版本剥除（步 1 设计 §6.1 / §6.3）——已作废。
- hub 发版（版本号提交、tag、推送、发包）与 studio 的 pin 升级——负责人的事；本稿只把路铺到「可以发」。
- 步 1 设计 §6.2 写的信封带 `from`——改在载荷里带（§4.3），信封不动。

**反目标（做出来就是错的）**

- 改变任何既有方法的 wire 形状、门槛或授权。
- hub 校验或改写 `session.*` 的**应答**载荷（应答是子节点与主节点之间的事，hub 只认 `ok`）。
- hub 把消息正文、事件载荷写进日志。
- 为了过 WS 上限把 studio 的事件页缩到 1 MiB 以下（往返翻倍；该动的是上限）。
- 授权锚用「组长」——peer 组里远端会话会恒只读。
- 用「原始字节」当线上大小的度量（JSON 转义会膨胀）——所有上限一律按序列化后的字节计。

## 3. 方案

| 方案 | 做法 | 结论 |
|---|---|---|
| **甲（采用）** | hub 1.15 放行步 1 的三方法；授权锚 = 委派发起方 + 会话精确匹配 + 每次复核同组；hub 转发时把请求方写进载荷；WS 上限 1 → 4 MiB；studio 补页信封预算、请求方核对、草稿接管登记、请求超时；双节点真机验收 | 让步 1 先在真实拓扑里可验、可用；每个方法都有消费者可测 |
| 乙 | 按步 1 设计 §6 一次做完六个方法两个事件（含 `session.open`、干预转发、待达清单） | studio 侧没有消费者，端到端测不了；「待达清单」这类有状态语义只能靠猜。不选 |
| 丙 | hub 不动，studio 把事件页缩进 1 MiB、用假 hub 验收 | 验不到真实 hub 的鉴权、转发、版本门、断连；步 1 的真机项继续悬着。不选 |

### 3.1 甲之下的取舍（设计者裁定，附录 A）

1. **WS 上限提到 4 MiB**，不让 studio 缩页——事件页上限 2 MiB 是为少跑往返定的；4 MiB 仍远低于 ws 默认的 100 MiB，且只有已认证节点能连。这是改 0.7.4 定的安全参数，CHANGELOG 与终报单独点名。
2. **授权锚 = 委派发起方 + 会话精确匹配**（hub 账本的 `session_id` 列）**并每次复核双方仍在组**，不用「组长」——peer 组没有组长特权；精确到会话，同节点的其他发起方读不到别人的会话；退组 / 组解散即收回（与 `view.*` 的每次复核同组一致）。
3. **请求方写在载荷里**（`fromNodeId`，hub 权威置位），不放信封——studio 现在的协议包 pin 是 v0.7.7，旧解析器读不到新信封字段；载荷字段旧 pin 也读得到，子节点的 `owner_node_id` 这才真正派上用场。hub 仓里有先例（1.10「落点」字段 hub 权威置位、客户端值被忽略）。
4. **hub 包版本号不动**（0.7.7 → 0.7.8 的发版提交与 tag 留给负责人），CHANGELOG 先写「0.7.8 未发布」；验收时 studio 实例临时把协议包指向本地 hub 检出（不提交）——否则 studio 节点在 hello 里报 1.14.0，会被 hub 的调用方版本守卫挡在 `session.*` 外面。
5. **草稿接管时登记所有者纳入本稿**——不修则 peer 组的远端会话在真机上一打开就永久失效（§6.5）。
6. **线上大小一律按序列化后的字节计**，单条事件上限 2 MiB、消息头正文上限 512 KiB、页预算 2.5 MiB——按构造任何一页 < 3 MiB，hub 4 MiB 之下留 1 MiB 余量（§5.5、§6.1）。
7. **studio 的请求超时按方法抬高到高于 hub 的转发超时**——按「协议转发超时 + 60 秒余量」推导（events 90 秒、`send / stop` 75 秒），让 hub 的明确错误先到；余量盖的是应答回传的时间，慢链路上一页最多 2.5 MiB 也不会每次都在 studio 侧先超时（§6.6；首版余量 5 秒只盖「hub 转发超时先到」，执行期订正）。

## 4. 协议增量 1.15.0（hub 仓根 `src/`，协议包）

### 4.1 版本与门槛

- `PROTOCOL_VERSION`：`1.14.0` → `1.15.0`。
- 新增 `SESSION_RPC_REQUIRED_MINOR = 15`；`METHOD_REQUIRED_MINOR` 登记 `session.send / stop / events` = 15。低于 15 的调用方由 hub 分发守卫回 `unsupported_method{method, requiredMinor: 15}`；低于 15 的**目标**由 §5.3 的转发前复核拦下。
- `METHOD_REQUIRED_MINOR` 既有条目一个不动（回归锁：改前全表快照逐项相等）。

### 4.2 方法目录与类型

新增 `SESSION_RPC`，挂进 `RPC.session`；全部从协议包 `src/index.ts` 导出。**字段与 studio 镜像 `hub/session-wire.ts` 逐字一致**（名字也一样——步 1 设计说的「发布后切 import」要能做到零改动），只多 `fromNodeId?`、`bodyTruncated?` 与四个上限常量（随本稿一并写进 studio 镜像，两边同一次改动对齐）：

```ts
export const SESSION_RPC = { send: 'session.send', stop: 'session.stop', events: 'session.events' } as const;
export const SESSION_RPC_REQUIRED_MINOR = 15;
/** 会话发言正文字节上限（UTF-8）——与 studio 镜像同值。 */
export const SESSION_SEND_BODY_MAX = 32 * 1024;
/** session.events 单页事件条数上界（limit 钳制上限）。 */
export const SESSION_EVENTS_PAGE_MAX = 500;
/** session.events 单页事件载荷累计上界（每条事件序列化后的 UTF-8 字节数之和）。 */
export const SESSION_EVENTS_PAGE_BYTES_MAX = 2 * 1024 * 1024;
/**
 * session.events 单页信封预算：整个应答载荷（{ events, messages, agents, hasMore, pageMaxSeq }）
 * 序列化后的 UTF-8 字节数 ≤ 此值（多事件页，§6.1）。
 */
export const SESSION_EVENTS_PAGE_ENVELOPE_MAX = 2_621_440; // 2.5 MiB
/** 单条消息头正文的线上上限（JSON.stringify(body) 的 UTF-8 字节数；超出截断并带 bodyTruncated）。 */
export const SESSION_HEAD_BODY_MAX = 512 * 1024;
/** 单条事件序列化后的线上上限（UTF-8 字节；超出以占位载荷替换，§6.1）。 */
export const SESSION_EVENT_WIRE_MAX = 2 * 1024 * 1024;
/** session.events 应答里成员清单的条数上限（超出截断）。 */
export const SESSION_AGENTS_MAX = 64;

export interface SessionRemoteAgent { slug: string; name: string; isLeader: boolean; modelName: string | null }

/** hub 权威置位：发起该请求的节点 id（hub 转发时写入并覆盖客户端携带值；客户端不得依赖自己填的值）。 */
export interface SessionFromNode { fromNodeId?: string }

export interface SessionSendReq extends SessionFromNode {
  groupId?: string; targetNodeId: string; sessionId: string; body: string; clientMessageId: string;
}
export interface SessionSendRes { accepted: true; mode?: 'turn' | 'steer'; agents?: SessionRemoteAgent[] }
export interface SessionStopReq extends SessionFromNode { groupId?: string; targetNodeId: string; sessionId: string }
export interface SessionStopRes { ok: true }
export interface SessionEventsReq extends SessionFromNode {
  groupId?: string; targetNodeId: string; sessionId: string; afterSeq?: number; limit: number;
}
/** seq = 目标节点 message_events.rowid 的投影（表里的 seq 列是单消息内序号，不当分页游标）。 */
export interface SessionEventWire { seq: number; messageId: string; eventType: string; payload: Record<string, unknown>; createdAt: number }
export interface SessionMessageHead {
  id: string; sender: string; senderSlug?: string; senderName?: string; source: 'local' | 'matrix' | 'hub';
  status: 'streaming' | 'done' | 'failed' | 'aborted'; body: string; createdAt: number;
  /** 正文在线上被截断（超过 SESSION_HEAD_BODY_MAX）时为真——主节点副本是有损显示副本。 */
  bodyTruncated?: boolean;
}
export interface SessionEventsRes {
  events: SessionEventWire[]; messages: SessionMessageHead[]; agents: SessionRemoteAgent[]; hasMore: boolean;
  /** 游标落点，三条规则（A14）：没丢事件 → 本页原始行（截断之后、清洗之前）的最大序号；
 *  丢了尾部事件 → 最后返回事件的原始序号；线上事件为空（整页被清洗掉）→ 原始最大序号；原始就为空 → 0 */
  pageMaxSeq: number;
}
```

### 4.3 `fromNodeId`

- 只有 hub 写：转发 `session.*` 给目标节点时 `payload.fromNodeId = ctx.nodeId`，**覆盖**客户端携带的同名键。
- 目标节点读到字符串就核对（§6.2）；读不到则退回只校验会话已登记。
- 信封不变：`RequestEnvelope` 不加字段，`parseEnvelope` 不动。

### 4.4 不变的东西

信封、既有全部方法与门槛、`view.*` 与 `task.*` 的授权、帧校验、`task.steered` 等事件。

## 5. hub 行为（`packages/hub/src/`）

### 5.1 分发与守卫

- 新模块 `session.ts`：`SessionRouter`（照 `RemoteViewRouter` 的形状）——`handleSession(ctx, method, payload)`、`acceptSessionRes(fromNodeId, env)`、`onNodeOffline(nodeId)`、`isSessionRpcMethod(method)`。
- `server.ts`：`RPC_HANDLERS` 登记三个方法 → `handleSession`；`session.*` **不进** `LEADER_ONLY_METHODS`（与 `task.steer` 同例：权限锚在 handler 的来源校验）；上行 `res` 分流加一支 `isSessionRpcMethod(env.method) → sessionRouter.acceptSessionRes(...)`，排在镜像回执兜底之前。

### 5.2 授权（会话精确 + 每次复核同组）

```sql
SELECT 1 FROM delegations d
 WHERE d.session_id = ? AND d.target_node_id = ? AND d.by_node_id = ?
   AND EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = d.group_id AND m.node_id = d.by_node_id)
   AND EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = d.group_id AND m.node_id = d.target_node_id)
 LIMIT 1
```

参数依次为 `payload.sessionId`、`payload.targetNodeId`、`ctx.nodeId`。命中才转发；不命中回 `forbidden`（「仅该会话所属委派的发起方可访问」）——不区分「会话不存在 / 不是你的 / 目标不对 / 已退组」，不泄露会话是否存在。

- **不看委派状态**：步 1 的目的之一就是任务结束后接着聊，终态委派的执行会话照常放行。
- **每次复核同组**：发起方或目标任一方退组、组解散，访问即收回（账本行留作历史，不等于授权留作历史）。与 `view.*` 的每次复核同组一致。
- **不看组模式**：peer 组的发起方同样成立。
- 目标与账本不符（`targetNodeId` 不是该委派的目标）同样 `forbidden`。

载荷形状校验（`bad_request`）：`targetNodeId`、`sessionId` 非空字符串且有长度上界（64 / 128）；`send` 另要 `body` 为字符串且 UTF-8 ≤ `SESSION_SEND_BODY_MAX`、`clientMessageId` 非空字符串且 ≤ 128（studio 生成的是 UUID；子节点对非 UUID 的值会换成随机 id，上界只是 hub 自己的载荷卫生——执行期裁定）；`events` 另要 `afterSeq`（缺省 0）为非负安全整数、`limit` 为 [1, `SESSION_EVENTS_PAGE_MAX`] 内的整数。未知字段容忍（minor 向前兼容纪律）。hub 不校验应答。

### 5.3 目标版本门

转发前按目标连接的 `peerProtoVer` 复核 minor ≥ 15（先例：`delegations.handleAnswer` 对目标 worker 的复核）；低于则不转发，回调用方既有错误码 **`node_unsupported`**（M3.1 起：定向目标协议 minor 低于方法门槛），message 写明目标节点版本与所需版本。hub 侧的版本门 warn 带 `method / callerNodeId / targetNodeId / sessionId / targetProtoVer` 五个字段、不带正文（2026-12-28 终审订正：此前写作四个字段）。它与分发守卫对**调用方**版本回的 `unsupported_method{method, requiredMinor: 15}` 是两个码、两道闸；与 studio 主节点的预检（对端 < 1.15 不发）是第三道。

### 5.4 转发与对账

- 换 id：`{ v:1, kind:'req', id: randomUUID(), method, payload: { ...clientPayload, fromNodeId: ctx.nodeId } }` 定向发目标；挂起表按 id 记 `{ id, method, callerNodeId, targetNodeId, settle, timer }`。
- 超时（`sessionForwardTimeoutMs` 可配，供测试）：`session.events` 缺省 30 秒（一页最多 2.5 MiB，广域网上要留够），`send / stop` 缺省 15 秒；超时回 `internal`「目标节点响应超时」。studio 侧的请求超时恒高于这两个值（§6.6）。
- `sendTo` 回 `'offline'` → 立即回 `node_offline`（不占超时窗）。
- `acceptSessionRes(fromNodeId, env)`：挂起项存在且 `targetNodeId === fromNodeId` 才结算（迟到 / 重复 / 伪造的 res 静默忽略）；结算 = `{ ok: env.ok, payload: env.payload }` 原样回调用方。
- `onNodeOffline(nodeId)`：目标为该节点的挂起项立即以 `node_offline` 结算；调用方为该节点的挂起项同样结算并丢弃结果（防泄漏给已重连的另一条连接）。

### 5.5 WS 信封上限

`HUB_WS_MAX_PAYLOAD_BYTES`：1 MiB → **4 MiB**。注释改准：自 1.15 起协议最大合法载荷是 `session.events` 应答。

**上界证明（按构造，§6.1）**：

- 多事件页：整个应答载荷序列化后 ≤ `SESSION_EVENTS_PAGE_ENVELOPE_MAX`（2.5 MiB）。
- 只剩一条事件的例外页：事件 ≤ `SESSION_EVENT_WIRE_MAX`（2 MiB）+ 它的消息头（正文序列化后 ≤ `SESSION_HEAD_BODY_MAX` 512 KiB）+ 成员清单 ≤ `SESSION_AGENTS_MAX` 条（每条字段有界，合计 < 64 KiB——以成员名 / slug / 模型名是短字符串为前提，它们没有字节上限，见 §9）+ 信封与逐项字段 < 10 KiB ≈ **2.6 MiB**。
- 两种页都 < 3 MiB（同上，以成员名等短字符串为前提）；4 MiB 之上仍拦。

回归锁（关系锁，改一个不改另一个会红）：`HUB_WS_MAX_PAYLOAD_BYTES − (SESSION_EVENT_WIRE_MAX + SESSION_HEAD_BODY_MAX) ≥ 1 MiB`。

### 5.6 日志

授权失败、目标版本不足、超时、离线结算各一条 `warn`，字段只带 `method / callerNodeId / targetNodeId / sessionId`（目标版本不足那条另带 `targetProtoVer`——目标连接 hello 上报的协议版本，排障用）——**不带正文、事件载荷**。成功路径不记（与 `view.*` 转发一致）。

### 5.7 包版本与 CHANGELOG

- `package.json` 版本不动（0.7.7 → 0.7.8 的发版提交是负责人的事）。
- `CHANGELOG.md` 顶部新增 `## 0.7.8（未发布，协议 1.14.0 → 1.15.0）`：三个方法、授权锚与复核同组、`fromNodeId`、WS 上限 1 → 4 MiB（**点名是安全参数变化，请负责人知悉**）、指向本稿。按仓里先例引用 studio 侧 spec 路径。

## 6. studio 配套（分支 `feat/remote-session-hub-1.15`）

### 6.1 页信封预算（子节点 `readEventsFromDb`）

现状一页 = 事件（≤ 500 条、≤ 2 MiB）+ 消息头整行（无上限）。一页超过 hub 的 WS 上限时 `ws` **断开连接**——子节点整个掉线，主节点重试同一页、再断，是个死循环。所有度量一律按**序列化后的字节**（`Buffer.byteLength(JSON.stringify(x), 'utf8')`）——原始字节的度量会被 JSON 转义膨胀打穿。四层防线：

1. **单条事件上限**：一条事件序列化后 > `SESSION_EVENT_WIRE_MAX`（2 MiB）→ 线上以 `{ truncated: true, originalBytes: N }` 替换其 `payload`（`seq / messageId / eventType / createdAt` 不动），子节点记一条 `warn`。落库的原始行不动。
2. **消息头正文上限**：`JSON.stringify(body)` > `SESSION_HEAD_BODY_MAX`（512 KiB）→ 截到上限之内（截点退到 UTF-8 字符边界，按序列化后字节二分或逐段收缩）并带 `bodyTruncated: true`。
3. **页预算**：整个应答载荷 `{ events, messages, agents, hasMore, pageMaxSeq }` 序列化后 ≤ `SESSION_EVENTS_PAGE_ENVELOPE_MAX`（2.5 MiB）。既有的事件条数（500）与事件载荷合计（2 MiB）上限先照旧截；再算整个载荷的字节数，超了从尾部丢事件、重算消息头（没有剩余事件引用的消息头一并丢），直到达标或只剩一条；丢了就 `hasMore = true`。`pageMaxSeq` 的落点有三条规则（执行期订正——首版写「取实际返回事件的最大序号」，整页都是被清洗掉的事件时会让游标卡死）：没丢事件 → 原始最大序号（含被清洗掉的行，游标照常前进）；丢了尾部事件 → 最后一个返回事件对应的**原始序号**（不卡死、也不跳过没返回的事件）；线上事件为空 → 原始最大序号。
4. **成员清单**：超过 `SESSION_AGENTS_MAX`（64）条截断。

「页内一条都不截断（每次至少前进一条）」的既有规则保留——由第 1、2、4 层保证只剩一条时也 < 3 MiB。

主节点侧：`SessionMessageHead` 镜像类型加 `bodyTruncated?: boolean`，解析器认它（布尔或缺失）；复制器不落库该字段（副本正文就是截断后的）。主节点收到占位载荷的事件照常落库——`eventType` 不变，渲染层对缺字段的载荷按既有口径显示。

### 6.2 子节点核对请求方

`handleSessionRequest`：读到 `payload.fromNodeId` 为字符串时，核对它等于登记表里该会话的 `owner_node_id`，不等回 `not_found`（与「会话未登记」同码，不泄露）；缺失时维持只校验会话已登记。回环测试的假 hub 补上 `fromNodeId`（正反各一条用例）。

### 6.3 镜像与协议包的同步锁（现在写、升 pin 后生效）

新测试 `tests/hub/session-wire-sync.test.ts`：从 `momo-hub-protocol` 动态取 `SESSION_RPC / SESSION_RPC_REQUIRED_MINOR / SESSION_EVENTS_PAGE_* / SESSION_HEAD_BODY_MAX / SESSION_EVENT_WIRE_MAX / SESSION_AGENTS_MAX` 等导出，与 `hub/session-wire.ts` 镜像逐项比对；skip 严格等价于「协议包自报的 `PROTOCOL_VERSION` 早于 1.15」——整组 `skip` 并 `console.info` 一行说明（列出缺的名字）；不早于 1.15 却缺导出 → 抛错（pin 与协议包内容不一致，不再被 skip 掩盖）；判定本身由一组不随 pin 跳过的用例把守（执行期订正）。pin 升级后无需改测试即生效。

### 6.4 验收用的临时协议包指向

真机验收要让 studio 节点在 hello 里报 1.15.0：把 `electron/package.json` 的 `momo-hub-protocol` 临时改为 `link:<本地 hub 检出>`，`pnpm install` + build。**不提交**（`package.json` 与 `pnpm-lock.yaml` 的改动在验收后还原并重新 `pnpm install`，以 `git diff --quiet` 为准）。（**已被 A18 取代**：实际验收换的是 `node_modules` 里协议包的编译产物，不动 `package.json` 与锁文件。）

### 6.5 接管草稿执行时登记所有者（步 1 缺陷）

`delegation-runner.ts` 的 `adoptDraftExecution` 补调 `ports.registerRemoteOwner?.({ sessionId, ownerNodeId: <该委派的发起方>, groupId: <该委派的组> })`——与两条非草稿路径同一口径。补 `delegation-runner` 用例：平行草稿被接管后登记表里立刻有该会话的 owner（不必等重启回填）；`m2-integration` 在真端口 + 真库上断言 `isRemoteOwnedSession` 为真（「接管后立刻 `session.events` → 不是 `not_found`」的完整回环由 §8 第 4 项真机验收盖住）。登记调的是与两条非草稿路径同一个 live 端口（`upsertRemoteOwner`：同键 upsert、同值重写）——「只补缺不覆盖」是启动回填的语义，不是这个端口的（执行期订正）。

### 6.6 请求超时按方法抬高

主节点引擎调 `session.events` 的请求超时 90 秒、`send / stop` 75 秒——`SESSION_EVENTS_RPC_TIMEOUT_MS = SESSION_EVENTS_FORWARD_TIMEOUT_MS + SESSION_RPC_TRANSMIT_MARGIN_MS`、`SESSION_CONTROL_RPC_TIMEOUT_MS = SESSION_CONTROL_FORWARD_TIMEOUT_MS + SESSION_RPC_TRANSMIT_MARGIN_MS`，余量 `SESSION_RPC_TRANSMIT_MARGIN_MS = 60_000`（具名常量、不写死数字；协议常量两边逐字一致、同步锁覆盖——「studio 恒高于 hub」是机械关系）。余量盖两件事：hub 转发超时先到（30 / 15 秒，hub 的明确错误先到）与应答回传（慢链路上一页最多 2.5 MiB）；hub 挂住不回话时该会话的同步最长停 90 秒（只影响这一个会话——每会话至多一轮在途）。引擎的 `prepare` 3 秒上限与「每会话至多一轮在途」不变。补用例：假计时器下 hub 转发超时内返回的页不算超时、到 90 秒才按超时收尾（游标不推进、不标 `gone`）。

### 6.7 版本预检与渲染层话术（验收缺陷 D5 / D6，执行期补；终审修复波后定稿）

- **引擎**：`session.*` 发出前按自身协议版本预检——自身 < 1.15 时不发请求、回人话（与渲染层同文）；`session.events` 被 forbidden / 版本码拒绝即停轮询，进度拍触发的重挂有 10 秒最小间隔（用户动作、hub 重连、节点上线、组变更不受限）；hub 的 `group.changed` 接到引擎（`onGroupChanged` 只处理该组的绑定，对被拒退避或未定位的绑定清退避并重挂）；「对端清单里没有匹配的会话」记 `info` 并按会话去重（`logger.debug` 在生产日志里不出现——未定位绑定是 D1 / D2 那类问题唯一的现场）。
- **hub 状态载荷**带 `clientProtoVer`（主进程 = 协议包的 `PROTOCOL_VERSION`，进程期常量；旧主进程缺字段视为未知、不拦）；渲染层判定单点 `lib/remote-session.ts` 的 `remoteOwnTooOld` / `remoteSendCapable`（自身、hub、对端三方）。
- **自身过旧时的降级（A25，取代 A24 的「不再降级」）**：直发与轮询照旧不发（`session.*` 零请求）；**外派且未结束的委派任务、hub ≥ 1.12、对端在线 → 仍可经 `task.steer` 发补充指令**（与 hub 1.12–1.14 下的降级同一条路——现行 main 在 pin 窗口里本就能发），输入框保持可写、占位 `REMOTE_SESSION_OWN_TOO_OLD_STEER_HINT`；送不到（非外派任务 / 对端离线 / hub < 1.12）→ 报 `REMOTE_SESSION_OWN_TOO_OLD_ERROR`「当前 Momo Studio 版本过旧，暂不支持远端会话，请升级应用」。自身过旧时发送路径不发组清单往返（对端版本对 steer 无意义；状态 hook 仍会发一次 2 秒短超时的组清单——既有行为、不阻塞），判定在拿到 `getStatus` 之后立即做、不等任何往返。
- **占位优先级**：gone → 本机过旧（不可 steer → 禁用占位；可 steer 且对端在线 → 可写 + 提示；可 steer 但对端离线 → 禁用占位）→ 离线 → 对端 / hub 过旧 → 可写。文案与引擎同文由源码读取型契约锁钉住；渲染层的 `REMOTE_SESSION_REQUIRED_MINOR` 与镜像的 `SESSION_RPC_REQUIRED_MINOR` 由源码读取型锁钉成同值。

## 7. 测试与回归锁

**hub**（`packages/hub/tests/session.test.ts`，真 socket，照 `peer-mode.test.ts` 的装置：临时库 + `createHubServer` + `enrollNode`；发起方 L、执行方 W、旁观者 X）：

1. lf 组：L 委派 → W 上报 running 并回填会话 → L 调 `session.events`：W 收到的请求 `id` 与原 id 不同、`payload.fromNodeId === L`、其余字段原样；W 应答一页（含 `pageMaxSeq`）→ L 收到逐字段相同的应答。
2. X 调同一会话 → `forbidden`，W 没收到任何请求；L 调账本里没有的会话 → `forbidden`；`targetNodeId` 与账本不符 → `forbidden`。
3. W 离线 → `node_offline`；W 在途时掉线 → 立即 `node_offline`。
4. W 协议 1.14（裸 ws 客户端报 1.14.0）→ L 收到 `node_unsupported`（message 含双方版本），W 没收到请求。
5. 调用方协议 1.14 → 分发守卫 `unsupported_method`（既有守卫对新方法生效）。
6. L 伪造 `payload.fromNodeId = X` → W 收到的仍是 L。
7. 形状校验：`limit` 0 / 501、`afterSeq` 负数、`body` 超限、缺 `sessionId` → `bad_request`，零转发。
8. 大页：W 应答约 2.5 MiB → L 完整收到（上限 4 MiB 的正向锁）；超过 4 MiB 的帧 → 连接被断（ws 行为，记录为事实）。
9. 超时：W 不应答 → L 收到 `internal`（`sessionForwardTimeoutMs` 调小）。
10. peer 组：成员间草稿委派、W 上报 running 回填会话后发起方调 `session.events` 成功（hub 授权不看组模式；子节点侧的登记由 §6.5 的 studio 用例与验收盖住）。
11. 终态委派（done）的会话照常放行。
12. 退组即收回：W 退组后 L 调 → `forbidden`；L 退组后同样；组解散后同样。

`protocol-catalog.test.ts` 补：`PROTOCOL_VERSION === '1.15.0'`、`RPC.session` 三方法名、三个方法的 `requiredMinor === 15`、`SESSION_RPC_REQUIRED_MINOR === 15`、`METHOD_REQUIRED_MINOR` 既有条目快照不变。`server.ts` 的 WS 上限关系锁（§5.5）。

**studio**：`session-server-ports.test.ts` 补四层防线各一组用例（含变异自证：去掉占位 → 构造 > 2 MiB 的事件 → 页超 3 MiB 的断言红）；`session-server.test.ts` 补 `fromNodeId` 核对；`session-events-parse` 补 `bodyTruncated` 与占位载荷；回环补假 hub 的 `fromNodeId`；`delegation-runner` 补接管登记；引擎端口补请求超时；`session-wire-sync.test.ts`。

## 8. 验收（双节点真机，`momo-acceptance`）

装置：本地 hub（分支构建，`MOMO_HUB_DATA_DIR` 指向临时目录，回环监听）+ 两个隔离 studio 实例（独立 profile，协议包按 §6.4 临时指向本地 hub 检出；mock 模型）。A 为组长，B 入组。

步 1 设计里挂着的真机项与本稿新增，逐项：

1. A 委派任务给 B → A 上出现远端会话（标题带「→ 节点名」），B 的执行会话内容在 A 的时间线里按序出现；思考是占位、工具芯片有参数与结果。
2. 任务进行中 A 发言（插话 / 新回合）→ B 的会话里出现 A 的消息并触发回合；A 上的回显只有一条（`clientMessageId` 幂等）。
3. 任务结束后 A 接着发言 → 照常得到回复（步 1 的核心场景）。
4. **peer 组草稿委派**：平行组里 A 把草稿委派给 B、B 接管执行 → A 上的远端会话可用（§6.5 的现场）。
5. B 上一个长会话（预先灌入几千条事件）首次打开：同步按页追平、时间线顺序正确（终审 I2 的现场）、A 的主进程无长任务卡顿；hub 日志里页的大小分布。
6. B 的会话被看着时 B 主进程的 CPU（终审 I1 的现场：有界读查询）。
7. B 离线 → A 的胶囊「节点离线」、输入框离线占位；B 回来 → 自动追平。（实测定值：胶囊「已断开 · 重连后恢复」+ 输入框离线占位——报告 T7）
8. A 停止 → B 的回合停。
9. 对端离线时头部胶囊的节点名（终审 Minor）。
10. B 退组 → A 的远端会话只读、提示无权限（hub 回 `forbidden`）；B 重新入组 → 恢复。
11. hub 日志里没有消息正文。
12. 旧组合：hub 1.15 + studio 报 1.14（不链协议包的实例）→ 远端会话只读、提示升级，不崩。

验收报告落 `.omo/qa-reports/2026-12-27-remote-session-hub-1.15/`（gitignored）。查出的缺陷按 `momo-debug-rules` 先复现后修。
### 验收结果（2026-12-27 / 28，四轮；报告 `.omo/qa-reports/2026-12-27-remote-session-hub-1.15/`）

装置：本地 hub（分支构建，`MOMO_HUB_DATA_DIR` 指向临时目录、回环监听、经观测代理接两实例）+ 两个隔离 studio 实例（独立 profile、mock 模型、构建产物直启；验收口径：隔离 profile 未做真实镜像——建任务弹窗的「执行位置」被镜像前置守门挡住，lf 委派与平行草稿经弹窗提交的同一 IPC 落点提交、B「安排」草稿经指派框「确定」的同一串 IPC；接入 hub / 建组首轮走界面、后两轮走 IPC；「先镜像再从弹窗外派」这条界面路径未验）+ 协议包编译产物临时换入（备份 → 拷入 hub 的 `dist/*` → 收尾换回并自检；`package.json` 与锁文件一字不动——比 §6.4 原定的 `link:` 方案少动两个受版本控制的文件，附录 A A18）。

- **首轮（Task 10，13 点 pass 11 / fail 2）**：§8 的 12 项里 hub 本稿范围逐项成立——授权锚（旁观者与账本不符都 `forbidden`、终态委派放行、退组即收回）、目标版本门、换 id 转发与应答透传、WS 上限（1504 条事件 4 页 500/500/500/4、约 110KB/页、hub 往返 5–6ms、整轮约 53ms）、日志无正文（12 个正文片段 grep 命中 0）、旧组合（1.14.0 客户端一律 `unsupported_method`；「能看不能说、提示升级、不崩」）。**两条 fail 都是步 1 主节点侧在真实拓扑下暴露的缺陷**：#1「B 先跑完再打开 → 远端会话空白且不能自愈」、#4「平行草稿 A 侧永远定位不到」。缺陷 7 条（3 P1 / 1 P2 / 3 P3）。
- **复验（Task 12，pass 6 / fail 1）**：D1 / D2 / D3 判收——「B 先跑完再打开」不手动触发 `getMessages` 即出现内容、错过进度拍后重启补查、平行草稿 0 次 `view.sessions` 自动定位、B 本机用户行是正常气泡；被拒间隔 20 秒 107 条 → 60 秒 6 条（≥ 10.5 秒）。新查 D8（P2）与两条残留。
- **三点复验（Task 14，pass 5 / fail 0、残留 0）**：入组后 0.504 秒自动恢复；旧 pin 下输入框占位且禁用、零 `session.*` 零 `task.steer`。

验收缺陷与去向：

| 编号 | 级 | 要点 | 修复 |
|---|---|---|---|
| D1 | P1 | 进度拍定位传委派 id、端口按本地任务 id 查 → 真机上恒 null（进程内测试两边同一个 id，从没露出） | Task 11a：`executionSessionOfDelegation`，端口先本地 id 后委派 id；真库用例把「本地 id ≠ 委派 id」写成断言 |
| D2 | P1 | 任务先结束再打开：里程碑行先进 store → 不调 `getMessages` → 不定位；`send` 也无自愈 | Task 11a：`onViewed(true)` 对未定位绑定单飞定位；`precheckControl` 先定位再抛 `notReady` |
| D3 | P1 | 步 1 回归：本机 owner 行空气泡「处理中」——`direct_body` 被推给本机渲染层 | Task 11b：`projectEventsForWire` 批级剔除 + `MessageBubble` 防御；同根收口导出 `endedAt` 与 `read_task_progress` |
| D4 | P2 | 标题兜底可跨任务错绑 | Task 11a：只在不知道委派 id 且恰一候选时成立（没有专门的失败场景可造，只有旁证——复验期间 `main.log` 里 `UNIQUE constraint` / `定位失败` 0 条） |
| D5 | P3 | 被拒不退避（hub 每次一条 warn） | Task 11a 停轮询 + Task 11b 10 秒最小间隔 + Task 13 `group.changed` 接到引擎 |
| D6 | P3 | 旧 pin 下每 500ms 发被拒请求；界面把「自己过旧」说成「对端过旧」 | Task 11a 引擎按自身版本预检 + Task 13 渲染层能力判定认得自身版本 |
| D7 | P3 | 对端离线 + 主节点重启后胶囊显示短 id | 记 §9 已知限制（修法要给绑定行加列） |
| D8 | P2 | 平行草稿的主节点副本缺任务书行（任务书比会话登记早落库、没有 `direct_body`） | Task 13：登记所有者后给该会话的零事件直落行补 `direct_body`（只在首次登记时补——避免与缓冲里待落盘的挂钩事件重复） |


### 整分支终审与修复波（2026-12-28）

整分支终审（2026-12-28，把 `main@4dedc0e4` 并入分支后按领域切五路）：四路代码终审都是「可以合并」——**0 Critical / 3 Important / 36 Minor**（四路代码终审合计 0 / 2 / 36——hub 仓 0 / 0 / 7、A1 主节点引擎 0 / 1 / 8、A2 子节点侧 0 / 0 / 10、B 渲染层与出口 0 / 1 / 11；另 1 条 Important 是并入 main 时发现的语义冲突 A26）；三条 Important：pin 窗口里 steer 降级消失（A25——hub 0.7.8 发版与 pin 升级都待负责人，窗口期里用户没有可升的版本，一刀切禁用是相对现行 main 的能力回退）、「对端清单里没有匹配的会话」记 `debug`、生产日志里不出现（改按会话去重的 `info`）、合并 main 时 git 不报的语义冲突（A26）。修复波一个实现者一次做完：studio `c4a3ea00..8dfde417`（18 个提交）+ hub `a44a3ed..0352f23`（2 个只动测试的提交）。范围内复审：全部已修、无新的 Critical / Important 问题（S1–S19、H1–H2 逐条到位，H3 无需改动；残留一条过期注释与一条版式 nit 由控制者订正 `976b0ca8`，只动注释）。文档切面（C）的终审在修复波与最终门禁之后做。S1 是界面行为修复，按 `momo-ui-preview-rules` 不走前置预览门禁、修后补真实 App 的截图证据（Task 15）：pass 7 / fail 1 / blocked 0 / n-a 0——任务书的五个点位全过：15.1 pin 窗口里外派未结束任务的远端会话输入框可写、占位逐字 = `REMOTE_SESSION_OWN_TOO_OLD_STEER_HINT`（`composer-remote-ownoldsteer`）、无停止按钮，发送经 `task.steer` 送达、A 零 `session.*`（明暗各一张截图）；15.2 非外派 / 任务已终态的会话禁用并占位自身话术；15.3 可 steer 但对端离线 → 禁用；15.4 1.15 直发冒烟（占位恢复正常、发言得到回复）；15.5 两条回归冒烟（「B 先跑完再打开」「退组期间任务跑完再入组自动恢复」）。加测子点查出 **D9（P2）**：发起方验收之后远端会话的输入框仍是「可 steer」形态（会话摘要不随任务终态重拉——10 秒后、切走再切回都不变），发言被 hub 以 conflict 拒绝「任务当前状态为 done，不可补充指令」——现行 main 在 hub 过旧时的 steer 降级同形（A24 的一刀切禁用只是盖住了它）、升到 1.15 后不可见；记 §9 已知限制与另立项候选。证据 `evidence-recheck-15/`（239 个文件、22 张截图）。

## 9. 已知限制与待负责人

- **步 2 / 步 3 已实施（2026-12-30 加注）**：`session.open / intervene / interventions / answer` 与两个事件已加到 hub 本地分支 `feat/session-1.16`（协议 1.16.0，未发版）；下面「`session.open`（步 3）的授权锚未定」自此有了答案——`session.open` 成功时 hub 把发起方登记进 `session_owners`，两源授权 = 委派账本 ∪ 归属表（只认登记的发起方、不要求现任组长、不看组模式）。见 `docs/specs/2026-12-30-remote-session-step2-step3-design.md` §4。

- **发版与 pin**：hub 0.7.8 的版本号提交、tag、推送、发包，以及 studio `electron/package.json` 的 pin 升级（`#v0.7.8`）——负责人。pin 升级后 `session-wire-sync.test.ts` 自动生效；之后可按步 1 设计 §10「收尾」把镜像切成协议包导出。
- **WS 上限 1 → 4 MiB 是安全参数变化**：hub 的内存上限从「每条消息 1 MiB」变成「4 MiB」；只有已认证节点能连。请负责人知悉，不同意的话出路是 studio 把页预算降到 1 MiB 以下（往返翻倍）。
- **退组 / 组解散即收回访问**是按最小权限做的裁定：离开组之后主节点留着自己已同步的副本可读，但不能再拉、不能再发。若希望「委派关系存续期间仍可访问」，改 §5.2 的 SQL 去掉两个存在性判断即可。
- **「hub 已发 1.15、studio 未升 pin」的窗口**：studio 节点报 1.14.0——引擎按自身版本不发 `session.*`（hub 的调用方守卫本来也会回 `unsupported_method`），远端会话只能看到旧里程碑行、不能直发；**外派且未结束的委派任务仍可经 `task.steer` 发补充指令**（A25：与现行 main 在 hub 1.12–1.14 下的降级同一条路，能力持平、不回退），输入框占位如实说明；送不到时报「当前 Momo Studio 版本过旧，暂不支持远端会话，请升级应用」。升 pin 即愈。**合并进 main 不等于发版——pin 升级前从 main 打的 alpha 包就是这个窗口形态**；hub 0.7.8 的发版与 pin 升级最好同批落地。
- **`session.open`（步 3）的授权锚未定**：不是委派创建的会话没有账本行可锚，要在步 3 设计（候选：hub 侧登记会话所有者）。
- **hub 能看到明文**：与 `task.delegate` 的 prompt、`task.steer` 的指令一致，不是新增的暴露面。
- **单条巨型事件 / 超长正文 / 超大团队在线上是有损的**（占位 / 截断 / 截断）：主节点副本在极端情形下不是逐字节副本；主节点本机库里的事件不受影响。
- **主节点 ws 客户端没设 `maxPayload`**（ws 默认 100 MiB）：既有，本稿不动。
- 步 1 设计 §11 的已知限制全部仍然成立。
- **「恒高于 hub」只对协议常量的缺省值成立**（执行期知悉）：hub 的 `sessionForwardTimeoutMs` 可配（仅测试注入）；它被调高后 studio 又会先超时。更慢的链路（2.5 MiB 回传超过 60 秒）同样 studio 先超时——不推进游标、下轮重试，安全但追不平。
- **请求方不匹配的两端留痕**（执行期知悉）：子节点侧 `onRequesterMismatch` 记一条 warn（只带 method / sessionId / fromNodeId，不去重——主节点收到 `not_found` 即标 `gone`、轮询入口见 `gone` 就返回，每轮至多一条）；主节点侧的 warn 是「对端会话不存在（not_found），标记 gone」，`gone` 后同步停止、直到换了对端会话 id 才清（步 1 设计 §11 的「`locate` 标题兜底选错后无自愈」同根）。真出现 hub 账本与子节点登记表不一致时，要靠子节点那条 warn 定位真因。
- **hub 仓的 typecheck / lint 不覆盖 `tests/`**（仓的既有缺口，记给负责人）：本计划各任务靠评审者与收口步骤手工 tsc（strict + `noUncheckedIndexedAccess` + `noUnusedLocals`）补；是否把 `tests/` 纳入仓的门禁由负责人定。
- **登记所有者的调用不再能打断委派流**（整分支终审修复波 S16）：三处调用点（草稿接管与两条非草稿路径）经 `delegation-runner.ts` 的 `registerRemoteOwnerSafely` 包 try/catch → 一条不带正文的 warn——此前是裸调，抛错会中断接管并经 `superviseDrafts()` 的 `setInterval` 逃出（触发条件窄：只剩悬空 `execution_session_id` 的历史数据）。`superviseDrafts()` 在 tick 里无 try/catch 仍是既有结构。
- **占位事件每次被拉到都记一次 warn**（重连 / 二次首同步会重复）；hub 对超限帧的关闭码（1006 / 1009）不可控，测试只锁「连接被断」。
- **真机验收留下的知悉项**（2026-12-28）：D7——对端离线 + 主节点重启后头部胶囊显示短 id（节点名只来自在线节点集合；修法是建会时把节点名写进绑定行，要加列）；`view.sessions` 只取首页 50 条（lastSeq 降序），忙碌节点上错过全部进度拍的绑定会一直定位不到（另立项：加 `delegationId` 精确查询或翻页）；`tasks.delegation_id` 无索引（每拍进度主键落空后全表扫，千行内无感）；D8 守卫「再次登记不多补一条」只有旁证（真机上未走到再次接管）；hub / 对端过旧的组合在 Task 14 未重测；`onGroupChanged` 不按组过滤与「自身过旧时停止按钮仍出现」两条已由终审修复波修掉（S5 / S12）；D9（P2，Task 15）：发起方验收之后远端会话的输入框仍是「可 steer」形态（会话摘要不随任务终态重拉——10 秒后、切走再切回都不变），发言被 hub 以 conflict 拒绝「任务当前状态为 done，不可补充指令」——现行 main 在 hub 过旧时的 steer 降级同形（A24 的一刀切禁用只是盖住了它）、升到 1.15 后不可见；记 §9 已知限制与另立项候选（修法：会话摘要随关联任务的终态刷新，或 steer 被拒后刷新摘要）。**Task 14 对 D6 的真机证据（输入框禁用、零 `task.steer`）描述的是 A24 的行为**——终审修复波按 A25 改为保留 steer 降级后以单测为准（store 8 条、`MentionInput` 7 条、停止按钮 2 条），真实 App 的截图证据见 Task 15（已验：可 steer 形态可写 + 提示、送不到禁用）。
- **整分支终审留下的知悉项**（2026-12-28）：hub 现在会按请求产出并缓存多 MiB 的出向帧，在途转发没有数量上限 / 背压（`remote-view` / `delegations` 同形的仓级既有形态，只是单条应答体量比从前大了两个数量级——请负责人知悉，「每调用方在途上限」另立 hub 小项）；出向帧是 hub 重新序列化的结果、没有硬上限（数字写法会略膨胀；要同组协作者主动作恶，后果是该连接重连一次）；同一 `session_id` 出现在多条委派上时各发起方都获准（依赖 studio「一条委派一个执行会话」的约定）；被拒即停后界面没有任何提示（时间线静默冻结到重新入组或切走再切回——另立项候选：拒绝时通知渲染层）；`bodyTruncated` 在主节点不落库、不显示（用户看到的是被静默截到 512 KiB 的正文）；占位的 `tool_call_result` 在主节点副本上是一枚没有结果的工具芯片（是否给「内容超限未同步」文案是产品取舍）；非字符串 `fromNodeId` 按缺失放行（hub 1.15 恒写字符串、旧 hub 不转发，生产不可达）；send / stop 的 75 秒对半开连接的等待变长（此前 10 秒即报超时，现在要等心跳判死约 25–50 秒——A9 / A15 的代价，可给控制类方法单独一个小余量）；`precheckControl` 里 `peerProtoVer` 走 `group.list` 仍是 10 秒缺省，一次发言最坏先等 3 秒定位 + 10 秒；两份按委派 id 的反查（`executionSessionOfDelegation` 与 `remote-intervene-bridge` 的 `findTaskByDelegationId`）在多条 `out` 行时取舍不同；hub 仓的 `tests/` 不在 typecheck / lint 覆盖面内，既有测试里有 30 条类型错误（本分支新增的测试零错误）；pin 窗口里经 `task.steer` 发送的补充指令在主节点不落 owner 行、以系统行「指令经 hub task.steer 送达 · 回合边界注入执行上下文」回显（`SteeredMilestoneCard`），对方的回复升级前看不到——与现行 main 的 hub 过旧降级同一形态（Task 12 复验报告的观察 O2 实录）；占位文案未提「回复升级后才看得到」。终审 B 的两条 Minor 未处理（记录在案）：切会话时 `clientProtoVer` 随 `IDLE_SNAPSHOT` 归 null、首份本地读到达前闪一帧可写；一批全是 `direct_body` 时镜像缓冲向渲染层推空数组（两个 store 对空批 no-op，无害）。hub 每次请求重新 `db.prepare`（500ms 轮询下每秒两次编译，量级可忽略）。「只服务远端通道的事件类型」的字面量在 `task-tools` / `session.ipc.handlers` / `view-frames` / `remote-session-replicator` / `event-projection` 各一份——三条不同的规则，不抽成一个谓词。验收报告的观察项里不在本计划处理的：B 任务详情抽屉对无目标的平行草稿提示「点击『编辑』选择 agent / 团队 / 会话后即可启动」而编辑弹窗里没有指派字段（真正的入口是把卡片拖进「排队中」，首轮 O4）；被婉拒 / 被停止的委派的跟踪会话留在会话列表里、点开是空的「实时」会话（首轮 O6）；B 并发上限缺省 2、待验收的委派仍占位（首轮 O2）；`useHubStore.status` 为陈旧快照时 `MiddlePanel` 的兜底拉取不触发（复验 O1）；react-virtuoso「Zero-sized element」console.error（时间线虚拟化既有）；B 重启续跑的「委派续跑回合启动失败（退避重试中）」后成功（既有 boot 竞态退避）。
- **另立项候选**（都不在本计划）：`tasks.delegation_id` 补索引的迁移；`view.sessions` 加 `delegationId` 精确查询或翻页；「永远定位不上的存量绑定」的负缓存（收敛 hub 上线 / 节点上线 / 组变更三个触发的扇出）；两份委派 id 反查收成一个查询；控制类方法（`send` / `stop`）单独一个小余量；hub「每调用方在途上限」；hub 把 `tests/` 纳入 typecheck / lint；被拒即停的界面提示；pin 窗口 steer 提示里补一句「对方的回复升级后才看得到」；steer 降级路径的会话摘要随关联任务的终态刷新（Task 15 的 D9）。

## 附录 A 设计者裁定（按推荐方案，负责人可纠正）

| # | 裁定 | 理由 | 错了的代价 |
|---|---|---|---|
| A1 | hub 1.15 先做步 1 的三方法，步 2 / 步 3 的方法后续加 | 每个方法都要有消费者才能端到端验；本地分支不加发版成本 | 负责人若只想发一版 hub，要多等步 2 / 步 3 做完再发 |
| A2 | WS 上限 1 → 4 MiB | 事件页合法体量到了 2.5 MiB；缩页等于往返翻倍 | hub 单条消息的内存上限 ×4（仍远低于 ws 默认） |
| A3 | 授权锚 = 委派发起方 + 会话精确匹配（账本 `session_id`） | peer 组没有组长特权；精确到会话 | 账本里 `session_id` 未回填的会话被拒（发起方本就只在拿到会话 id 后才调用） |
| A4 | 请求方放载荷（`fromNodeId`），不放信封 | 旧 pin 的解析器读不到新信封字段 | 载荷多一个键；hub 仓里多一处「hub 权威置位」字段 |
| A5 | hub 包版本号不动，CHANGELOG 先写「未发布」 | 发版是负责人的事 | 无 |
| A6 | 验收用临时 `link:` 指向本地 hub 检出，不提交（**已被 A18 取代**——实际验收换的是协议包编译产物） | studio 节点要报 1.15.0 才过得了 hub 的调用方守卫 | 忘记还原会让 `package.json` / 锁文件带脏改动（以 `git diff --quiet` 把关） |
| A7 | 不看委派状态（终态也放行），但每次复核双方仍在组 | 步 1 的核心场景是任务结束后接着聊；组关系是访问权限的生命周期，按最小权限 | 已取消但未退组的委派，其执行会话发起方仍可访问；退组后想继续看的会话被收回 |
| A8 | 线上大小一律按序列化字节计：单条事件 2 MiB / 正文 512 KiB / 页 2.5 MiB，按构造任何页 < 3 MiB | 原始字节的度量会被 JSON 转义打穿（实现者评审查出首版算术不成立） | 超过 2 MiB 的单条事件在线上只剩占位；超过 512 KiB 的正文在线上被截断 |
| A9 | 超时：hub 侧 events 30 秒、send / stop 15 秒；studio 侧 = 协议转发超时 + 60 秒余量（90 / 75 秒，执行期由首版的 5 秒余量订正） | 让 hub 的明确错误先到，余量还要盖应答回传；一页最多 2.5 MiB，广域网要留够 | 挂住的 RPC 让该会话的同步最长停 90 秒（只影响这一个会话） |
| A10 | hub 不校验、不改写应答 | 应答是两端的事；hub 只认 `ok` | 畸形应答由主节点解析器判 malformed（已有） |
| A11 | 草稿接管时登记所有者纳入本稿 | 不修则 peer 草稿的远端会话一打开就永久失效（实现者评审查出） | 无（纯补漏） |
| A12 | （执行期）hub 的两个转发超时也放进协议常量，studio 引擎的请求超时按「协议常量 + 余量」推导 | 「studio 恒高于 hub」由文档约定变成机械关系（计划预检裁定） | 协议包多两个常量（它们本是 hub 的实现参数） |
| A13 | （执行期）授权 SQL 的占位符用匿名 `?`；`clientMessageId` 补长度上界 128 | better-sqlite3 位置数组绑定不认 `?1/?2/?3`；上界只是 hub 自己的载荷卫生（子节点对非 UUID 会换随机 id） | 极端长的自定义 id 被 hub 拒（本就不会有） |
| A14 | （执行期）`pageMaxSeq` 的落点写成三条规则 | 首版「取实际返回事件的最大序号」在整页被清洗掉时会让游标卡死（Task 5 实现者指出） | 无 |
| A15 | （执行期）请求超时余量 5 秒 → 60 秒 | 评审指出 5 秒只盖「hub 转发超时先到」、不盖应答回传 | hub 挂住不回话时该会话的同步最长停 90 秒 |
| A16 | （执行期）各任务评审的 minor 按「同文件、便宜」并入后续任务作前置小项，其余留台账给整分支终审 | 不值得单独立项、又不该悄悄丢 | 后续任务的派单变长；留台账的那些要靠终审分诊 |
| A17 | （执行期）hub 三段对无害重构会误红的源码读取型锁删掉（保留导出名集合与两条计数断言） | 它们锁的是写法（中文数词、`[^}]*` 方法体、`Object.values` 形态），不是行为 | 少三段「写法锁」；行为锁仍在 |
| A18 | （执行期）验收时让 studio 节点报 1.15.0 的办法：换 node_modules 里协议包的编译产物（备份 → 拷入 hub 的 `dist` → 验收后换回），不改 `package.json`、不 `pnpm install` | 比设计 §6.4 的 `link:` 方案少动两个受版本控制的文件与整个 `node_modules` 布局 | 换入期间 `node_modules` 与锁文件声明的版本不一致（仅验收装置，`git status` 看不出来，靠台账与收尾自检把关） |
| A19 | （执行期）验收缺陷另立修复任务（11a 引擎 / 11b 渲染层出口 / 13 复验残留）+ 两轮复验，不并入已有任务；D7 记已知限制 | 按 `momo-debug-rules` 先复现后修、修复另起任务 | 计划延长三个实现任务 + 两轮复验 |
| A20 | （执行期）D6 只修引擎侧 → 复验后补渲染层 | 引擎预检止住被拒请求；界面话术要对（渲染层判定数据源不含自身版本，补 `clientProtoVer`） | 旧 pin 下用户先看到占位（不是发送后才提示） |
| A21 | （执行期）E2 被拒后的重挂加 10 秒最小间隔；`handleUnlocated` / `onHubOnline` 与用户动作不受限；`group.changed` 接到引擎 | 进度拍 500ms 合并会把被拒请求带回来（约每秒 1–2 次）；非周期触发不构成噪音循环 | 退组后重新入组最长 10 秒才恢复（有进度拍时）；任务已跑完时靠组变更事件恢复 |
| A22 | （执行期）E3 多认 `unknown_method`；D5 只对 `session.events` 的被拒停轮询（`send` 的同码是「本节点已关闭任务委派接受」的策略） | hub 过旧时对不认识的方法回 `unknown_method`；发言必先看着会话，轮询先撞上 | 多一行 + 一条用例 |
| A23 | （执行期）D8 的守卫「只在首次登记时补」保留——理由是避免与缓冲里待落盘的挂钩事件重复（同一条消息两份 `direct_body`），不是「落盘瘫痪」（缓冲落盘时才算 seq） | 首轮评审把后果说重了，复审用探针实证：去掉守卫后同一条消息落 seq 0 + seq 1 | 挂钩追加失败的行不在重挂时补（由每次启动先于再次接管的启动回填兜住） |
| A24 | （执行期）渲染层「本机过旧」排最前、不再降级 `task.steer`；M3「先等 getStatus 再并发其余两读」 | 自身版本是本机定论，离线 / 对端过旧的话术此时是误导；组清单往返在自身过旧时没有意义 | 其余路径的两读晚一个本地读的间隔起跑（无回归）。「不再降级」的一半被 A25 取代 |
| A25 | （执行期，整分支终审后）自身过旧时保留 `task.steer` 降级：外派未结束任务、hub ≥ 1.12、对端在线 → 可发补充指令；直发与轮询照旧不发、发送路径不发组清单往返；送不到才报自身话术 | hub 0.7.8 的发版与 pin 升级都待负责人——窗口期里用户没有可升的版本，而现行 main 在 hub 1.12–1.14 下本就能经 steer 发补充指令，一刀切禁用是相对现行 main 的能力回退（终审 B 的 Important 1） | A24「任务进行中也不再经 `task.steer`」的口径作废；Task 14 对 D6 的真机证据描述的是改前行为（改后以单测为准、真机未复验）；降级通道送得到指令、在这里看不到回复 |
| A26 | （执行期，整分支终审后）合并 main 时把 D3 的「投影后为空省略 key」补到 main 第五批新增的 `buildWireEventsAndSnapshots` 两个出口（修改了 main 的新函数，收成 `putWireEvents`） | 两边意图的并集：main 重构了出口、本分支定了规则；合并后 `session:getMessages` / `loadOlder` 实际走的是这个新函数，不补则带 `direct_body` 的直落行以「零事件的流」回到渲染层——git 不报这种语义冲突 | 合并提交里含对 main 新函数的小改动，由范围内复审看 `--cc` diff 把关 |
| A27 | （执行期，hub 终审「留置不判」的裁定）在途转发不加数量上限 / 背压、超限页的后果、hub 不校验应答、授权每请求复核、同一 `session_id` 多条委派各发起方都获准——维持现状并记 §9 | 前三项是仓级既有形态或设计已接受；后两项是设计如此 | hub 现在会按请求产出并缓存多 MiB 的出向帧且没有在途上限——请负责人知悉；「每调用方在途上限」另立 hub 小项 |
