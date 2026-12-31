# 远端会话 · 步 2「请求转发」+ 步 3「直接新建」设计（2026-12-30）

> 上游：`2026-12-25-remote-session-parity-design.md`（下称「步 1 设计」）——§6 协议增量、§7.8、§7.9、§9 定值 9–11 已给出方向；本稿把它们落到可实施的形状，并补上 hub 侧（步 1 设计把 hub 留给了 1.15 那一版，只做了三个方法）。与本稿冲突处以本稿为准；步 1 设计的 §7.8 / §7.9 在实施时就地加注。

## 1. 背景与目标

步 1「看与说」与 hub 1.15 已合入：委派出来的远端会话能看、能直发。负责人 2026-12-30 测试时发现「新建会话选节点」没有——设计稿 §7.9 有、原型有、从未实现（落地步骤表里的第 3 步）。同时步 1 留下一个现状缺口：任务结束后接着聊的那几轮，子节点的智能体一请求授权或提问，请求只落在子节点本机（`sendIntervene` 要求 `task.delegationId` 非空，`remote-intervene-bridge.ts:233` 静默返回），主节点只看到智能体停住——「干等」。直接新建的会话天生没有任务，一上来就会撞到这个缺口，所以两步一起做。

**目标**
- G1 直接新建：发起器里选「运行在」某个子节点，会话在那台机器的同名工作空间里、由那边的智能体执行；主节点像本地会话一样看和说。
- G2 请求转发：远端回合里的授权 / 提问卡转到主节点的远端会话里，代答送回子节点继续。
- G3 无人值守：代答带粒度（只这一次 / 本会话 / 本工作空间 / 永久），放行落在执行节点上——同类授权不再反复弹卡，子节点可以无人值守。

**非目标**
- 「打开外部应用」申请卡（`PermissionService` 内存表，不是 `human_requests` 行、无跨节点通道）——卡片仍只在执行节点弹，那台机器可以设「始终允许」。记已知限制。
- 验收类请求（acceptance）——普通对话没有验收。
- 平行组（`mode='peer'`）直接新建——候选不列、hub 拒。
- 步 1 的读通道（`session.events`、复制器、时钟偏移校正）不动。

**反目标**
- 让主节点用任务形的通道凑合「新建」（先建任务再委派）——那是负责人明确不想要的绕路。
- 把子节点的授权颗粒度收成「只这一次」——负责人 2026-12-30 明确要求支持四种粒度。
- hub 侧内存态的待达清单（hub 重启就丢）。
- 「运行在」记住上次的选择（远端运行花的是另一台机器的资源，每次都要显式选）。
- 给 hub 的 `session.*` 授权加「看组模式 / 看委派状态」之类的分支（步 1 的授权 SQL 只认账本行，保持单一语义；直接新建用新表，不改旧路径）。

## 2. 方案取舍

| 决定 | 候选 | 选了什么、为什么 |
|---|---|---|
| 直接新建会话的归属锚 | A hub 受理时登记「会话所有者 = 发起方」／B 每次按「调用方是组长 + 对端在同组」判／C 只在子节点登记 | **A**（负责人 2026-12-30 选）。与步 1 同一语义——只有创建者能操作；hub 重启不丢；子节点侧的归属核对原样沿用。代价：hub 加一张表 |
| 待达请求清单 | 内存态（步 1 设计 §6.2）／落 hub 表 | **落表** `session_interventions`：hub 的任务账本与 `delegation_interventions` 都是 SQLite，`task.interventions` 靠它跨重启对账；直接新建没有任务行，主节点重连只能按绑定行对账，清单必须活得过 hub 重启 |
| 「运行在」候选数据源 | `view.workspaces` 逐节点探查（步 1 设计 §7.9）／本机镜像登记 `workspace_mirror_registry` | **镜像登记**：今天外派的前置检查（`routingPrecheck`）就用它——「谁镜像了我这个工作空间」，本地、即时、与外派同一口径；两者不一致时以发起失败的原话为准（已知限制） |
| 代答粒度 | 只这一次／四粒度 | **四粒度**（负责人 2026-12-30 更正）：`InterventionAnswer` 加可选 `scope`，三道白名单（studio 转发映射、hub 解析、子节点解析）一并放行；**任务键代答今天也丢粒度**（界面上选了「本工作空间」、对端按缺省「本会话」落），同一处一并修 |
| 新建会话的幂等 | 带 `requestId` 由子节点去重（需迁移 101）／不做幂等 | **不做**：主节点每次点击都换新 id、hub 不存应答、客户端不重试——去重分支照写出来是不可达代码。应答丢失后用户再点一次会在对端建出第二个会话，记已知限制（Builder Check 1） |
| 请求转发的授权锚 | owner 须是现任组长／只认账本或归属表登记的发起方 | **只认登记的发起方**（不看组长、不看组模式）：与步 1 的 `session.*` 授权同一语义；平行组里的委派会话、转移组长后的直接会话都能转发（Builder Check 2） |
| 版本与发布 | 复用 1.15 加可选字段／升 1.16.0 | **1.16.0**：四个新方法各有门槛（minor 16），hub 0.7.9 发版、studio pin 升到 `#v0.7.9`；没升的节点只是不出现在候选里、请求转发退回今天的行为 |

## 3. 协议增量（hub `src/session.ts` ↔ studio `hub/session-wire.ts`，两仓同改、同步锁钉住）

- `PROTOCOL_VERSION` 1.15.0 → **1.16.0**；`SESSION_RPC` 增 `open` / `intervene` / `interventions` / `answer`；`METHOD_REQUIRED_MINOR` 四个新方法登记 **16**（`send / stop / events` 仍走 `SESSION_RPC_REQUIRED_MINOR = 15`）。`SESSION_RPC_REQUIRED_MINOR` 仍为 15——它是步 1 三方法的门槛。
- 事件：`session.intervention`、`session.interventionAnswered`。
- 线上上限（新常量，hub 侧同名导出）：`SESSION_OPEN_TITLE_MAX = 200`、`SESSION_OPEN_WORKSPACE_MAX = 255`、`SESSION_OPEN_MEMBERS_MAX = 8`——**按码元计**（hub `boundedStr` 即 `raw.length <= max`，报错文案说「字符」；子节点同口径。计划里写的「201 字节 / 256 字节」是笔误，实施期订正：按字节量会让 150 个汉字的标题 hub 放行、子节点拒，≥ 86 个汉字的工作空间名永远不能当远端目标——附录 B E3）。干预载荷上限沿用 `task.intervene` 的（`prompt` ≤ 16KB、`payload` + `options` ≤ 64KB、`options` ≤ 32 项）；`InterventionRequest.runNo` 保持必填正整数，**会话键恒填 `1`**（会话没有 run，hub 的会话路径不读它——不为会话另造一个请求类型）。
- 转发超时：只有 `session.open` 经 hub 转发（`SESSION_CONTROL_FORWARD_TIMEOUT_MS` 15 秒）；`intervene / interventions / answer` 在 hub 本地处理、不转发，用客户端缺省的请求超时（10 秒）。

| 方法 | 方向 | 请求 | 应答 | 错误码 |
|---|---|---|---|---|
| `session.open` | 组长 → hub → 组员 | `{ groupId, targetNodeId, workspaceName, target, title? }`；`target = { agentSlug }` 或 `{ team: { members: [{ name, isLeader }] } }`（1..8 人、恰一个队长） | `{ session: { sessionId, title, agents: [{ slug, name, isLeader, modelName? }] } }` | `forbidden`（不是组长 / 组是平行组 / 任一方不在组）；`node_unsupported`（目标 < 1.16）；`node_offline`；`bad_request`；子节点原话：`not_found`（同名工作空间不存在 / 目标解析不到）、`conflict` |
| `session.intervene` | 组员 → hub（不挂起） | `{ groupId, ownerNodeId, sessionId, intervention: InterventionRequest }` | `{ accepted: boolean; delivered: boolean; disposition?: 'answered'; answer?: InterventionAnswer }` | `forbidden`（调用方不是该会话的执行节点 / `ownerNodeId` 不是账本或归属表登记的发起方）；`conflict`（同 id 属于别的会话） |
| `session.interventions` | 组长 → hub（不转发） | `{ groupId, sessionId }`（hub **不校验也不消费** `groupId`——授权走会话锚〔委派账本 ∪ 归属表〕；字段保留为载荷形状，附录 B E10） | `{ interventions: SessionInterventionRecord[] }`——该会话仍 `pending` 的请求 | `forbidden`（调用方不是所有者也不是执行节点） |
| `session.answer` | 组长 → hub（不挂起）→ 事件给组员 | `{ groupId, targetNodeId, sessionId, interventionId, answer }` | `{ disposition: 'answered' | 'stale'; delivered: boolean }` | `forbidden`（调用方不是所有者）；`node_offline` 不作为错误——`delivered:false`，行仍落 `answered`，子节点重连后经 `session.intervene` 的幂等路径取回答案 |

- 组清单成员信息（`group.list` 的 `members[]`）增可选字段 `allowsView?: boolean`（「允许本组查看」开关）。hub 侧该开关**只是内存态**——`RemoteViewRouter` 的 `consents: Map<nodeId, boolean>`（`packages/hub/src/remote-view.ts:197`，hello 后 `handleConsent` 写入、断连即删），不在任何表里；所以不落表、不加列：给 `GroupHandlerContext` 与 `SessionRouter` 各注入一个读端口 `viewConsentOf(nodeId): boolean | undefined`（`RemoteViewRouter` 暴露 `consentOf(nodeId)`），`handleList` 对在线成员填 `allowsView`（未上报过则省略键），`session.open` 对 `viewConsentOf(target) === false` 直接回 `forbidden`「目标节点已关闭本组查看，无法在其上新建远端会话」——不白跑一趟子节点。
- `InterventionAnswer` 增 `scope?: 'once' | 'session' | 'workspace' | 'forever'`（可选；旧端缺省——子节点按既有缺省 `'session'` 处理，`permissions/service.ts:710-714` 的现行口径不变）。
- `SessionInterventionRecord = InterventionRequest & { status; answer?; answeredBy?; answeredAt?; createdAt }`（与任务干预的记录同形）。

## 4. hub 侧设计（`packages/hub`，版本 0.7.9）

### 4.1 两张新表（迁移 v11，追加到 `db.ts` 的 `MIGRATIONS`）

```sql
CREATE TABLE session_owners (
  session_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, workspace_name TEXT NOT NULL,
  owner_node_id TEXT NOT NULL, target_node_id TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX idx_session_owners_owner ON session_owners(owner_node_id);
CREATE TABLE session_interventions (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
  payload_json TEXT NOT NULL, answer_json TEXT, answered_by TEXT, answered_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX idx_session_interventions_session ON session_interventions(session_id, status);
```

无外键、不级联（与 `delegation_interventions` 一致）；组解散不动这两张表——授权每次复核组成员关系，退组后自然 `forbidden`。

### 4.2 `SessionRouter`（`packages/hub/src/session.ts`）

- **授权改成两源**（`send / stop / events / intervene / interventions / answer` 共用）：步 1 的委派账本 SQL 原样保留，`OR` 上 `session_owners.session_id = ? AND owner_node_id = 调用方 AND target_node_id = 目标`，并要求 `session_owners.group_id` 的组里同时有调用方与目标（两个 `group_members` 存在性）。**不看组长、不看组模式**（与步 1 一致）。`intervene` 的方向相反：调用方须是该会话的执行节点（`delegations.target_node_id` 或 `session_owners.target_node_id`），`payload.ownerNodeId` 须等于账本的 `by_node_id` 或归属表的 `owner_node_id`——所以**任务结束后接着聊的委派会话**（账本行还在）与**直接新建的会话**（归属行）都能转发。不命中一律 `forbidden`，不泄露会话是否存在。
- **`session.open`**：形状校验（上表上限；`members` 1..8、恰一个队长、名字非空）→ 授权：组存在且 `mode = 'leader-follower'`、`groups.leader_node_id = 调用方`、调用方与目标都在 `group_members` → `viewConsentOf(target) === false` 即 `forbidden`（见 §3）→ 目标版本门（minor ≥ 16，不足 `node_unsupported`）→ 换 id 转发（`payload.fromNodeId` 置为调用方）→ 子节点成功应答后**先写 `session_owners` 再结算挂起项**（保证主节点拿到应答后紧接着的 `session.send` 已能过授权）。失败应答不落行。不做幂等（§2）。
- **`session.intervene`**：校验 → 授权（见上）→ 按 `interventionId` 三态：不存在 → 插入 `status='pending'`；存在且 `pending` 且同会话 → 幂等重投；存在且 `answered` 且同会话 → `{ accepted:false, disposition:'answered', answer }`（让子节点把答案补上，不走错误码）；存在但属于别的会话 → `conflict`。随后给所有者发事件 `session.intervention { sessionId, intervention }`——所有者在线 `delivered:true`，离线 `delivered:false`（行留在表里，等所有者重连对账）。不挂起、不等子节点确认。
- **`session.interventions`**：调用方是所有者或执行节点 → `status='pending'` 的行（按 `created_at` 升序）。
- **`session.answer`**：调用方是所有者 → `UPDATE … SET status='answered', answer_json, answered_by, answered_at WHERE id=? AND status='pending'`（first-wins；0 行 → `stale`）→ 给执行节点发 `session.interventionAnswered { sessionId, interventionId, answer, answeredBy }` → `{ disposition:'answered', delivered }`。不挂起对账。
- 分发与角色：四个方法进 `server.ts` 的 `RPC_HANDLERS`；**不进 `LEADER_ONLY_METHODS`**（提取器按 groupId / taskId 反查，对 `session.open` 的 groupId 能取到，但平行组会被 `checkGroupRole` 的 peer 分支放行到 handler——权限一律在 handler 里判，与步 1 一致）。
- 上行 res 分流（`server.ts:229-234`）与断连钩子（`:367-376`）不变——新方法不挂起。

### 4.3 协议包与锁

`src/version.ts` 升 1.16.0 并按版本记变更；`src/methods.ts` 的 `RPC` 聚合、`RpcMethodName`、`METHOD_REQUIRED_MINOR` 加四项；`src/events.ts` 加两个事件；`src/delegation.ts` 的 `InterventionAnswer` 加 `scope?`，`parseInterventionAnswer`（`delegations.ts:341-372`）白名单放行 `scope`（只认四个字面量，其余丢弃不报错）。测试同步：`protocol-session.test.ts`（版本、方法集、导出顺序）、`protocol-catalog.test.ts` 门槛快照（只剔 `session.*` 键的清单扩到七个）、`session.test.ts` 源码形态锁；新增 `session-open.test.ts` / `session-intervention.test.ts`。**studio 侧同步锁 `tests/hub/session-wire-sync.test.ts` 要先按 minor 拆面**：它对 `SESSION_RPC` 整体 `toStrictEqual`（`:112`），pin 还在 1.15.0 时锁已是 run 态，镜像一加四个方法就红——拆成「1.15 面（send / stop / events 与既有常量，严格）」与「1.16 面（四个新方法与新常量，按协议包自报版本 < 1.16 整组 skip）」，pin 升到 `#v0.7.9` 后 1.16 面自动生效。

## 5. studio · 步 3「直接新建」

### 5.1 发起器「运行在」（renderer，定值见步 1 设计 §9 的 9 / 10 / 11）

- 只在 **create 模式**渲染（switch 模式只快切、不建会话）；位置在过滤条右端、原有右侧元素（搜索提示 / 多选时「自定义标题」/ `Tab 切换`）之右——原元素改成左对齐、`ml-auto` 让「运行在」贴右。
- 默认「本机」，**每次打开都重置**；外观按定值 9（默认无边框 `text-secondary` 11.5px；选了子节点加边框与强调色）。
- 菜单按定值 11：「本机」一项；分组头「子节点 · 已镜像「{工作空间名}」」；候选 = `hub:groupList`（短超时 2 秒，拉不到按无候选）里 `mode !== 'peer'` 且 `leaderNodeId === 自己` 的组 × 成员满足 **在线 ∧ `protoVer ≥ 1.16` ∧ `allowsView !== false` ∧ 在 `workspace_mirror_registry` 里登记了当前工作空间**；按节点名排序。**自身协议版本 < 1.16 或 hub 协议 < 1.16（`getStatus()` 的 `clientProtoVer` / `hubProtoVer`，与引擎 `ownSupportsSessionRpc` 同款判定）时只有「本机」**——pin 未升的窗口里 hub 对 `session.open` 回的是 `unsupported_method`（分发守卫按调用方 hello 的版本），复核挡不住，候选就不能列。
- 选了子节点 → 过滤条下多一行提示（定值 10）：「将在 {节点名} 的「{工作空间名}」上运行 · 使用该节点的模型与文件」。
- 成员 / 团队 / 多选 / 自定义标题照旧；提交时多带 `nodeId` / `groupId`。失败（主进程抛错）→ 发起器里的错误行原话显示、不关闭、零落库；成功 → 切到新会话。

### 5.2 主进程 `session:createRemote`（新模块 `hub/remote-session-open.ts`）

入参 `{ workspaceId, title?: string, target: CollabTarget, nodeId, groupId }`（渲染层传来的 `groupId` / `nodeId` **不信任**，主进程复核）。

1. 复核：工作空间存在；hub `online`、自身 `PROTOCOL_VERSION ≥ 1.16` 且 `hubProtoVer ≥ 1.16`；组清单里该组 `leaderNodeId === 自己` 且 `mode !== 'peer'`；该节点在成员里、在线、`protoVer ≥ 1.16`、`allowsView !== false`；镜像登记含该节点。任一不满足抛人话（「所选节点不在线」「所选节点尚未镜像工作空间「X」」「当前 hub 版本过低」…）。
2. 目标翻译（本地 `CollabTarget` → 协议 `target`）：`{type:'agent', instanceId}` → 该成员定义的 slug（`identityOfInstance` 一类，`session-server-ports.ts:120` 的先例）→ `{ agentSlug }`；`{type:'team', teamId}` → `expandTeamPayload` 的产出 → `{ team }`；`{type:'members', instanceIds, leaderInstanceId}` → 新函数 `expandMembersPayload(workspaceId, instanceIds, leaderInstanceId)` 产出同形的 `{ members: [{ name: agentName, isLeader }] }`（`agentName` 取成员名，与团队展开同一取法）。
3. `hubRequest(SESSION_RPC.open, { groupId, targetNodeId, workspaceName, target, title }, 15s + 60s 余量)`——超时沿用步 1 的「协议转发超时 + 60 秒」推导。
4. 成功：`insertSession({ workspaceId, title: title ?? '新会话', kind: 'chat', titleAuto: !title })`（无成员、`session_type` NULL——列表按快速会话归类，头部胶囊已覆盖远端分支）→ `insertRemoteBinding({ sessionId, origin: 'direct', nodeId, groupId, workspaceName, remoteSessionId: res.session.sessionId })`（`storage/sessions/remote-bindings.ts:64-71`，**直调**，不经 `hub/tracking-session.ts` 的 `ensureRemoteBinding`——它写死 `kind='task_execution'` 与 `origin='delegation'`；该函数没有 `agentsJson` 入参）→ `updateRemoteBinding(sessionId, { agentsJson })` 写成员快照 → `touchSessionLastMessage` → 广播 `session:listChanged` → 返回会话 id。绑定行一开始就有 `remoteSessionId`，引擎的 `isLocated` 为真，查看时照常轮询、发言走 `session.send`（授权过 `session_owners`）。
5. 失败：抛错给渲染层，零落库。不做幂等：超时后用户再点一次会在对端再建一个会话（见 §9）。

### 5.3 子节点 `session.open` 应答器（`hub/session-server.ts` + `session-server-ports.ts`）

`handleSessionRequest` 增 `open` 分支，次序与 `send` 一致：
1. 形状校验 → 请求方核对这一步**跳过**（此时还没有登记行，由 hub 的授权兜）→ `acceptTasks` 设置（与 `send` 同口径）→ **`allowGroupView` 关闭时直接拒**：`forbidden`「该节点关闭了「允许本组查看」，无法在其上新建远端会话」——否则会话建得成、此后 `session.events` 恒 `forbidden`，主节点每次发起都在对端留一个看不到的会话（Builder Check 3）。
2. 同名工作空间：`listWorkspaces().find(w => w.name === workspaceName)`，没有 → `not_found`「工作空间「X」不存在」。
4. 目标解析：`{ agentSlug }` → `resolveAgentInstanceProduct(workspaceId, agentSlug)`，`null` → `not_found`「智能体「X」不可用」→ `{type:'agent', instanceId}`；`{ team: { members } }` → 逐个 `resolveAgentInstanceByNameProduct(workspaceId, name)`（`null` → `not_found`「智能体「X」不存在或不可用」）→ `{type:'members', instanceIds, leaderInstanceId}`（恰一个队长，否则 `bad_request`）。
5. `createCollabSession(workspaceId, title ?? null, target, { kind: 'chat' })` → 经 `delegation-runner` 的既有端口 `registerRemoteOwnerSafely` / `upsertRemoteOwner`（`hub/delegation-ports.ts:385` 一带）登记所有者 `(sessionId, fromNodeId, groupId)`（`group_id` 在这里**非空**——与步 1 回填路径的 NULL 不同）→ 应答 `{ session: { sessionId, title, agents } }`（`agents` 用 `session.events` 同一个 `sessionAgents` 端口）。
6. 依赖装载：`createCollabSession`（`im/session-ops.ts`）、`resolveAgentInstanceProduct` / `…ByNameProduct`（`hub/delegation-ports.ts`）、`listWorkspaces` 都在大导入环里——**只能经 `RemoteSessionChildDeps` 动态预加载**（`session-server-ports.ts:61-111`，串行 `await import`），`session-server-ports.ts` / `session-server.ts` 不得静态 import 它们；导入环锁基线不变。

### 5.4 删除与停止

- 主节点删除 direct 会话：若该会话有回合在途，先尽力发 `session.stop`，再走既有删除流程；**不删对端会话**（已知限制）。
- 对端删了会话：主节点下次 `session.events` 得 `not_found` → 绑定行 `gone=1`，与步 1 一致。

## 6. studio · 步 2「请求转发」

### 6.1 子节点发送（`hub/remote-intervene-bridge.ts`）

- 触发点不变（`requestHuman` 的 `emitRemoteIntervene`、tool_gate 行 sink）。
- `sendIntervene(request, kind)` 在既有「`task.delegationId === null` 即静默返回」（`:233`）**之前**插入会话键分支，判据：该请求的会话在 `session_remote_owners` 有登记行 ∧ **没有可用的任务键**。可用任务键 = `delegationId` 非空 ∧ 任务状态 ∈ {assigned, session_queued, in_progress, waiting_human, paused}（本机十一态里的在途态，`storage/tasks/state-machine.ts:37-50`；对应 hub `handleIntervene` 的受理集 pending / running / waiting / interrupted——hub 对 `submitted` 与终态回 `conflict`）。**`submitted`（待验收）与终态都归会话键**：待验收期间同一会话的后续回合也要能转发（今天这条路是 hub `conflict` 后降级）。有可用任务键 → 仍走今天的 `task.intervene`（行为不变）；没有 → 会话键。
- 会话键：`groupId` 取登记行的 `group_id`；为空（步 1 回填路径写过 NULL）时回落到「自己是成员且所有者是组长」的 lf 组，找不到 → 降级。`ownerNodeId` 取登记行。载荷 `{ groupId, ownerNodeId, sessionId, intervention }`。
- 结果处理：`accepted:true` 正常；`accepted:false, disposition:'answered'` → 立即把 `answer` 交给 `handleInterventionAnswered`（子节点重连后的补答路径）；hub 非 online 或请求失败 → 降级——既有的 `writeDegradedMilestone` 要 `TaskRow`（写进任务的 `executionSessionId`），会话键没有任务行，**另写按会话 id 落系统行的变体**（同一句里程碑文案「已转本地等待」，不重试）。
- **重连重发**：hub 转 `online` 时，对本机仍 `pending` 且其会话有登记行、无可用任务键的 `human_requests` 各重发一次（幂等键 `interventionId`）。
- `handleInterventionAnswered` 扩成两种载荷：`{ taskId?, sessionId?, interventionId, answer, answeredBy }`——子节点侧 `interventionId` 就是本机 `human_requests.id`（`:449` 的现行做法），有 `sessionId` 时同样按它取本机请求落答案；`parseInterventionAnswer`（`:404-422`）白名单放行 `scope`。落答案仍走 `answerHuman(req.id, answer, 'remote:<by>')`——`scope` 由 `resolvePermissionToolGate`（`sandbox/ipc.handlers.ts:128` → `sandbox/permissions/service.ts:680-717`）消费：`approve(entry, scope)` → `saveApproval`，会话级 / 工作空间级 / 永久分别落**子节点**的 `permission_grant_session_*` / `permission_grant_workspace_*` / `permission_rules_user_v1`。`scope` 不在该请求 `view.scopes` 内 → 子节点回 `'授权范围不可用'`（既有语义）；主节点卡片的按钮本来就按请求载荷里的 `permission.scopes` 禁用，正常不会选到。

### 6.2 hub 事件到主节点（`hub/index.ts` 的 `onEvent`）

- `session.intervention` → 新函数 `handleSessionInterventionMirror(payload)`：按 `sessionId` 反查绑定行（`findRemoteBindingByRemoteSessionId`，`remote-bindings.ts:116`）→ 本地会话 id；落镜像行 `{ kind, session_id: 本地会话, remote_session_ref: 对端会话 id, origin_node_id: 绑定行的 node_id, remote_id: interventionId, delegation_id: null, payload }`，`UNIQUE(origin_node_id, remote_id)` 幂等（同一 id 既有任务键镜像又有会话键镜像时以先落者为准）→ `emitHumanChanged`。**`human_requests.remote_session_ref` 接进仓库**：`HumanRequestRow` 加 `remoteSessionRef`、`rowToCamel` / `insertHumanRequest` 读写（列在迁移 100 已加，今天零读零写）。
- `session.interventionAnswered` 在主节点只用于把本地镜像行标成已答（若主节点不是答复方——今天不会发生，防御性处理）。
- 超时：镜像行沿用既有 sweeper 的五策略（`deadlineAt` 来自请求载荷）。

### 6.3 主节点代答（`task/human.ipc.handlers.ts` 的 `answerHumanRouted`）

在「`delegationId === null` → 抛 hub 未接入」（`:312`）**之前**插入分支：镜像行 ∧ `delegation_id` 为空 ∧ `remote_session_ref` 非空 → 取绑定行（`node_id` / `group_id`）→ `session.answer { groupId, targetNodeId, sessionId: remote_session_ref, interventionId: remote_id, answer }`。`stale` → 与任务键分支相同的本地处理；成功 → `tryAnswer` + `emitHumanChanged` + 留痕，逐字沿用任务键分支的收尾。
- 转发器：今天的单例 `setMirrorAnswerForwarder`（`:206`）扩成两个（任务键 / 会话键），或一个带判别联合的转发器——**映射里读 `answer.scope` 并透传**（任务键与会话键都带；`ipc/index.ts:160-165` 的映射一并修）。

### 6.4 重连对账（`hub/reconnect-reconcile.ts`）

`reconcileOnReconnect` 增一个阶段（阶段四）：按 `session_remote_bindings`（两种 origin）枚举绑定行（`gone`、`remote_session_id` 或 `node_id` 为空的不要）→ `session.interventions { groupId, sessionId }` → 把仍 `pending` 的请求镜像落行（幂等）；本地有 `pending` 镜像行、hub 清单里没有 → 标 `expired`（对端已答 / 已超时）并推 `human:changed`（渲染层只靠推送重拉）。**不设「节点在线」前置闸**（实施期订正，附录 B E10）：`session.interventions` 在 hub 本地处理、不转发，离线节点的 pending 清单照样可拉。**自身协议 < 1.16 时整段跳过**（零请求、记一条 info）——与 hub 1.15 定下的不变量「自身过旧时 `session.*` 一个都不发」同口径（附录 B E10）。时序：该阶段排在既有阶段之后（是函数末段——早退 `return` 依赖这一点，代码里有注释）。

### 6.5 界面

不改。`HumanRequestPanel` 对镜像行与本地行渲染相同（五粒度按钮按 `permission.scopes` 禁用、`RemoteAnswerHint`「代答后 {节点} 原地继续」）。

## 7. 版本门与降级

| hub | 对端 | 「运行在」 | 请求转发 |
|---|---|---|---|
| ≥ 1.16 | ≥ 1.16 | 可用 | 可用（会话键） |
| ≥ 1.15 且任一侧 < 1.16 | | 只列「本机」 | 退回今天：有任务键走任务键；没有 → 本地等待里程碑 |
| 任一侧 < 1.15 | | 只列「本机」 | 同上 |

hub 已发 0.7.9 而 studio pin 未升的窗口：studio 在 hello 里报 1.15.0，hub 的分发守卫按**调用方**版本对 `session.open` 回 `unsupported_method`（`server.ts:317-326`）——候选与主进程复核都先按**自身** `PROTOCOL_VERSION` 挡住，不会发出去。

## 8. 测试与回归锁（概要，细节归计划）

- **hub**：授权两源（委派账本 / 会话归属表，各正反向；退组后 `forbidden`；平行组 `open` 拒）；`open` 转发、目标版本门、成功后先落表再结算、失败不落行；`intervene` 三态幂等与 `delivered` 真假；`interventions` 只列 pending；`answer` first-wins 与离线 `delivered:false`；`parseInterventionAnswer` 放行四个 `scope` 字面量、其余丢弃；协议锁三把同步 + 新方法集。
- **studio 步 3**：`createRemoteSession` 的复核（组长 / 在线 / 版本 / 镜像，各一条反例）、三类目标翻译（`agentSlug` / 团队 / 临时组队）、落库形状（`chat` + 无成员 + `title_auto` + 绑定 `origin='direct'` 且 `remoteSessionId` 直填）、失败零落库、RPC 超时推导；子节点 `open` 应答器（同名空间缺失、目标不可用、`allowGroupView` 关闭即拒、登记所有者带 `group_id`）；引擎对 direct 绑定可直接同步；发起器（候选过滤五条件含 `allowsView`、自身 / hub 版本不足时只有「本机」、默认重置、提示行文案、提交载荷、失败原话）；`RemoteSessionChildDeps` 预加载新模块、导入环锁基线不变；同步锁随 pin 升到 v0.7.9 自动生效。
- **studio 步 2**：子节点分流（任务键优先、终态任务走会话键、无登记行静默、`group_id` 为空回落、降级）；`remote_session_ref` 仓库读写；主节点镜像落行与 `UNIQUE` 幂等；代答分支（`stale` 透传、成功收尾）；`scope` 三道透传（任务键 + 会话键，变异：任一道丢 `scope` 即红）；重连对账两方向；子节点重发与补答。
- **双节点真机验收**（隔离实例 + 真 hub 0.7.9 + mock 模型）：发起器候选与提示行截图（明暗）；直接新建 → 首条消息 → 回合 → 思考 / 工具 / 回复落主节点；授权卡到主节点 → 选「本工作空间」→ 子节点落工作空间级 grant → 同类操作不再弹卡；提问卡 → 回答 → 继续；主节点离线期间的请求在上线后补达；子节点重连后补答；任务结束后接着聊的会话同样走通；与步 1 的委派会话互不影响；时钟差代理冒烟（直接新建的会话在 77 秒偏差下顺序正确）。

## 9. 已知限制与已接受的取舍

- 「打开外部应用」申请卡不转发（只在执行节点弹）。
- 平行组不支持直接新建。
- 主节点删除 direct 会话不删对端会话；不做幂等——`session.open` 应答丢失后用户再点一次会在对端建出第二个会话。
- 候选以本机镜像登记为准，与对端真实状态不一致时发起失败、原话提示。
- direct 会话在列表里与本机会话无从区分（步 1 设计 §11 的既有限制），类型按快速会话归类。
- 跨节点代答的 `scope` 缺席时子节点按既有缺省 `'session'`。
- 代答粒度只对 tool_gate 有意义（question / manual_action 没有 scope）。
- hub 0.7.9 未部署 / pin 未升的窗口：入口不出现、转发退回今天的行为。
- 对端离线且主节点重启后头部胶囊显示短 id（步 1 的 D7，不在本稿）。

实施期新增（2026-12-30，各任务评审与修复轮查出的边界；裁定见附录 B）：

- **删除 direct 会话的「尽力 stop」是有界等待**（上限 5 秒，`REMOTE_STOP_WAIT_MS`）后再删、只对 `origin='direct'` 的绑定：上限小于引擎 `stop` 自身的时延上界（`group.list` 往返 + 75 秒请求超时），hub 挂住时帧可能发不出去、本地行就删了（尽力而为的边界）；等待期间重入（再次确认删除）会多发一帧 `session.stop` 与一条 `sessionEnded` 插件事件，界面最坏 5 秒后列表才消失（常态一两个往返）。任务书原写的「不等待」fire-and-forget 在生产里恒不生效（引擎 `stop` 在首个 await 后重读绑定行，而删除同 tick 抹掉它）——附录 B E5。
- **子节点 `session.open`**：建会之后、登记所有者之前失败（同进程两条同步 SQLite 写，窗口只在库级故障）留下一个无登记行的本机会话（此后 `session.send / events` 对它 `not_found`），不做事务补偿；应答阶段 `sessionAgents` 抛错同形（两笔写都已成功、调用方却拿到 `internal`、重试再建一个）——附录 B E9。
- 团队目标按名字解析撞名时取第一个可用成员（既有 M5.3 口径，§5.3 第 4 条选定）；应答里的 `agents` 快照足以让主节点看出错配，但没人比对。
- 重连对账阶段四每个绑定一次 `session.interventions`（串行、无上界）；绑定行随看过的远端会话只增不减。
- 窗口期（hub 0.7.9 已发、pin 未升）主节点 `session.answer` 转发器与 `hub/index.ts` 的两个 `session.intervention*` onEvent 分支没有自身版本预检——窗口期没有镜像行的来源（hub 1.15 不投递、对账已门槛化），不可达；子节点 `session.intervene` 的首发与重发有预检（附录 B E11）。
- 自身版本判定有两种形态：引擎经端口 `ownProtoVer()`，转发桥与重连对账直读协议包常量——同源、不漂移，日后收口。
- 发起器「运行在」：点外收起不回灌触发按钮焦点（指针语义）；同一节点在两个本机组长的组里会出两行同名。

整分支终审与双节点真机验收后的补充（2026-12-31；裁定见附录 B E15–E22）：

- **hub 侧 `session_interventions` 永不过期、无清除写者**（只有 pending → answered 一条转移；清单无上限）——子节点本地早已超时的请求在 hub 里永远 pending，主节点每次重连对账都会拉回（镜像落行幂等、过期卡由 sweeper 收：功能正确、只是浪费）；子节点本地降级后 hub 行仍 pending（无撤销方法）→ 所有者日后升级到 1.16 时对账会镜像出一张过期的卡，代答到达时按幂等收口（最坏多一张卡）。发版前由负责人定保留期后另批（E16）。
- **任务键先落、任务转终态后重发走会话键**：hub 多出一行永远答不了的 pending，主节点那张卡仍走任务键被 hub 回 `conflict`——卡卡死这一半是任务键路径的既有问题，步 2 没让它变好也没变坏。
- **平行组**：会话键转发与代答不看组模式（C10）——与步 1「平行草稿发起方能读整个会话、能发言」同一模型，没有新增暴露面；任务键路径的「平行组不转发人工请求」是发起方还看不到会话的年代定下的口径（E17）。
- **删除整个工作空间**不对 direct 会话发 `session.stop`（§5.4 只写单会话删除）；删除 direct 会话后子节点会话、子节点 `session_remote_owners` 行、hub `session_owners` 行都留下（「不删对端会话」的推论——hub 对已删绑定的授权仍成立，主节点不再发起请求）。
- **两端标题各自演化**：主节点 `applyTitle`、子节点 LLM 自动命名，`session:rename` 不传导；主节点不采用应答里的 `res.title`（同代码库常量）。
- 团队目标的远端会话在子节点落成**无团多人会话**（团队附加能力 / 团队作用域运行时不随行，§5.3 第 4 条选定）；**含停用插件成员的团队**远端恒 `not_found`（与 M5.3 委派口径一致——本地同名路径会剔除非队长的不可用成员后建成）。
- 子节点本机用户也能往远端会话里打字（它在那边是普通本机会话——是特性：子节点上的本机监督）；远端来源的消息不触发子节点记忆提取（步 1 既有）。
- 发起器：**键盘用户到达触发按钮依赖发起器既有的 Tab 策略**（空查询时 Tab / Shift+Tab 被拿去切分段，要先键入一个字符）；Esc 只收菜单的机制绑定「宿主是 window 冒泡监听」——放进 `ui/Dialog` 之前要先接 `registerEscapeConsumer`（E18）；打开期间不随 hub 连接态刷新候选；`runOn` 不随候选刷新校验（模态下不可达、主进程复核兜底）；菜单开着时 Enter / ⌘Enter 是原生选中聚焦项（提交要先选完）。
- `deadlineAt` 是子节点时钟域（任务干预既有口径，附录 C 只管步 1 复制器）；`'sent'` 只代表进了 socket 缓冲（拉取式恢复是 C5）；所有权不随组长转移（C10）。
- **hub 混合版本**：所有者侧版本门（E19）修后，< 1.16 的**在线**所有者 → `session.intervene` 回 `node_unsupported` → 子节点落会话级降级里程碑；所有者**离线**时上报仍落 pending，所有者随后以 1.15 重连则既拉不了也答不了——请求在子节点本地超时（残余窗口）。
- 源码读取型锁（副作用 import / `require` 检测）是近似判法，真门禁是导入环锁；`maybeReconfigureBaseLeader` 接线锁依赖 vitest 手工 mock 的调用栈语义（测试文件里有注释与显式守卫）。

## 10. 落地步骤

1. hub 0.7.9：协议 1.16.0、两张表、四个方法、两个事件、锁与测试——**本地分支实现，发版 / 部署到服务器由负责人定**。
2. studio 步 2（协议镜像常量先用 `hub/session-wire.ts` 本地镜像开发，pin 升级后同步锁自动生效）。
3. studio 步 3（静态预览门禁先行）。
4. 全量门禁 → 双节点真机验收 → 文档回填。
5. 负责人：hub 发版与部署、studio pin 升到 `#v0.7.9`、Windows 实机复验。

## 11. 待负责人

- hub 0.7.9 的发版与部署；pin 升级时机（两者同批最好）。
- 发起器「运行在」的静态预览确认（P1 门禁；沿用已确认原型的第三节与定值 9–11，只补「本机 + 候选为空」的形态）。
- 候选「必须已镜像」的口径（§2）如需放宽为「在线即可、没有同名工作空间时发起失败」，在预览确认时一并说。

## 12. 实施记录（2026-12-30）

### 12.1 提交清单

- **hub** `feat/session-1.16`（基线 `main@9dec6ef`，head `8472e54`，25 文件 +1953 / −134）：A1 `c68fdde`（协议 1.16.0）+ 控制者补丁 `ee3c7da`（`SessionOpenReq extends SessionFromNode`、导出顺序锁、注释）；A2 `3abcebd`（两张表 / 两源授权 / 四个处理器）+ 修复轮 `94e873e`（六组负向锁、重投发库里的行、`intervention_stale`、落行次序措辞）+ `8472e54`（`iv-resend` 改观察第二个事件）。
- **studio** `feat/remote-session-step2-step3`（基线 `origin/main@3000902b`，代码 head `7549e194`，45 文件 +8118 / −128）：B1 `f6fbfabd` + `3027b87a` / `c5ee4e24`；B2 `d7bf2507`；B3 `b25f206c` + 小修 `c4c0a43a`；B4 `5ebbad6d` + 修复轮 `3a6e492c` / `7cfe21cb`；C1 `336e6ad0` + 修复轮 `3e661d53`；C2 `de26b288` + 修复轮 `b8696242`；C3 `1f7b80cd` + 修复轮 `7549e194`；Minor 清扫波 `0e298e38` + `b0855922`。
- 执行方式：subagent-driven-development——每个任务一位实现者（glm-5.3-flash）+ 一位评审（glm-5.4），每个修复轮各有范围内复审；台账 `.superpowers/sdd/2026-12-30-remote-session-step2-step3/progress.md`（gitignored）。三次撞「5 小时使用上限」中断（B4 与 A2 修复轮、C2、B4 复审），现场核对后续做、无半成品丢失。

### 12.2 与计划的出入

见附录 B：E3（上限按码元）、E4（会话键端口的装配位置）、E5（删除前的有界等待 + 本地落库单事务）、E7（归组第 6 参）、E8（`RUN_ON_REQUIRED_MINOR` 同值锁）、E9（`fromNodeId` fail-closed、建会与登记不做补偿）、E10 / E11（自身版本预检）、E12（`answeredBy` 必填）、E14（新常量的位置）；另：事件名常量自 `SESSION_EVENTS` 改名 `SESSION_EVENT_NAMES`（B1 评审 Minor）。

### 12.3 门禁（2026-12-30）

- **studio**（代码 head `7549e194`；先 `npx pnpm@9.0.0 build`，两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；electron 884 文件 / 11286 用例〔881 文件 / 11262 用例通过，3 文件 / 24 用例跳过 = 20 条平台条件 + `session-wire-sync` 的 1.16 面 4 条（pin 1.15.0）；零失败〕；renderer 343 文件 / 5838 用例全绿；改动的 15 个 electron 测试文件手工 eslint 0 problems；导入环锁 18/18（在全量内，基线不变）；真实库 `immutable` 只读核对前后一致（2 个工作空间、夹具名 0）。
- **hub**（head `8472e54`）：build / typecheck / lint / test 退 0；25 文件 / 528 用例全绿（手工 tsc 30 条 = 仓既有基线，任务文件零条）。

### 12.4 评审结果一览

A1 Approved（4 Minor）；A2 Needs fixes（1 Important：任务书明列的负向用例缺失、两道授权闸零覆盖）→ 修复轮 1 全部 ADDRESSED；B1 Approved；B2 Approved；B3 Approved（12 Minor，11 条补做于 `c4c0a43a`）；B4 Needs fixes（Important：清算后缺 `human:changed` 推送）→ 修复轮 1 全部 ADDRESSED → 修复轮 2（新发现：阶段四缺自身版本预检、`remote-session-engine-wiring` D6 恒红）全部 ADDRESSED；C1 Needs fixes（1 Critical / 2 Important：尽力 stop 在生产里恒不生效、未按 `origin` 收窄、本地落库非事务）→ 全部 ADDRESSED；C2 Needs fixes（1 Important：上限字节 / 码元）→ 全部 ADDRESSED；C3 Needs fixes（2 Important：归组缺口、同值锁）→ 全部 ADDRESSED；Minor 清扫波 Approved。留给整分支终审修复波的清单见消费面矩阵 W5 节。

### 12.5 整分支终审（2026-12-31，glm-5.4，按领域切四路）

| 路 | 范围 | 结论 | Critical / Important |
|---|---|---|---|
| R1 | hub 仓 `9dec6ef..8472e54` | With fixes | I1 `session.intervene` 缺所有者侧版本门（hub 1.16 + 子节点 1.16 + 所有者 1.15：hub 落行、向 1.15 所有者发它不认得的事件、仍回 `delivered:true` → 子节点不落降级里程碑——请求被静默吞掉，相对改前是回退）；协议 ↔ 镜像人眼逐项比对全部一致 |
| R2 | studio 步 2 主进程 | With fixes | **C1** `session.interventionAnswered` 在执行节点被路由到主节点的防御分支——子节点的 `handleInterventionAnswered` 没有任何 `onEvent` 调用点，稳定连接下会话键代答静默丢弃（B3 写好了消费函数、B4 的分发器没接；没有任何测试让事件经过 `onEvent`）；I1 `...wireSessionKeyBridgePorts(...)` 的生产装配无锁 |
| R3a | studio 步 3 主进程 + 子节点应答器 | With fixes | I1 子节点 `session.open` 建会后不广播 `session:listChanged`；I2 建出无团多成员会话后不重配 leader 基础作用域——同根：`session.open` 是子节点上第三条 `createCollabSession` 调用路径，照抄了 §5.3 的调用清单、漏了兄弟路径在建会后各自做的事 |
| R3b | 渲染层 + 文档 | With fixes | I1 「运行在」菜单被内容高度的面板（`overflow-hidden`）截掉底部——搜索态只剩 1 行时恒触发、键盘路径必经；文档事实核对（门禁数字、附录 B 十四条 vs 台账、提交清单 vs `git log`、旧稿加注指向）全部通过 |

四路合计 1 Critical / 5 Important / 38 Minor；Minor 的分诊与控制者对「Declined to judge」的裁定见附录 B E15–E22 与 §9 的补充段。

### 12.6 双节点真机验收（2026-12-31，`momo-acceptance`）

pass 8 / fail 4 / blocked 0 / n-a 1（总 13）+ 终审追加观察点 3 条成立、1 条 n-a。它独立复现了终审的 R2 C1 / R3a I1 / I2，并多抓到一条终审与任务评审都漏掉的 **P1**：`hub:mirrorRegistry` 的主进程 handler 返回数组、preload 与 `types.d.ts` 声明成 `{ mirrors }`、hook 读 `.mirrors` 的 TypeError 被 `.catch` 吞成 `[]`——步 3 的界面入口在真实 hub 下不可达；单测的 mock 按类型声明造形所以全绿（教训：「IPC 类型镜像 vs handler 真实返回形状」要有一把经真实 handler 的契约锁）。四粒度在子节点的落点各有实证（once 不落库 / `permission_grant_session_*` / `permission_grant_workspace_*` / `permission_rules_user_v1`）。口径：协议包装置换（pin 包 `dist/` 改名备份、拷入 hub 仓根 `dist/`；pin / 锁文件不动；收尾换回自检）；组经 IPC `hub.enroll` + `group.create` / `invite` / `join`；镜像登记 = 直接写 A 隔离库夹具行（真实镜像的 `replace` 会动 B 的同名空间）。报告 `.omo/qa-reports/2026-12-30-remote-session-step2-step3/report.md`（gitignored）。

### 12.7 终审修复波（2026-12-31）

- **hub**：`8b6675d`（所有者侧版本门、干预锚 `ORDER BY`、`forbidden` 留日志、`open` 自指与 `groupId` 上界、归属撞车回 `conflict`、事件送达有界等待、`delegations.session_id` 索引、幂等补答带 `answeredBy`、协议包注释改准）+ `ccdf435`（复审后七处注释 / 文案）。范围复审：全部 ADDRESSED，无新的 Critical / Important（复审者用临时库实证 0.7.8 → 0.7.9 的升级路径会建出索引）。
- **studio**：`42d9cb55`（代答在执行节点接消费 + 装配锁）、`43385667`（重发失败不重复落里程碑、答复长度预检、补答复用 `answeredBy`、会话键载荷抽纯函数）、`a55e5ca9`（子节点建会后广播列表 + 重配 leader 作用域）、`82859523`（自指 / 上限 / 入参 / 成员归属预检、超时推导合一）、`5bbae01a`（`hub:mirrorRegistry` 形状契约）、`bb7b2543`（菜单 portal、焦点离开即收起、长名截断、ARIA group、显式在线判定、同值锁收口）、`53db8fb5`（夹具跟进）+ 微收尾 `e064613d`（建会后两步各自兜底、按钮宽度上限、菜单纵向钳制、测试前提注释与守卫、文案插值、`title` 类型校验）/ `5daecbcc`（菜单宽度改走 `style.width`——Tailwind 任意值类名不能用模板串拼）。范围复审：31 条里 30 条 ADDRESSED、C6 PARTIALLY（由微收尾补）；无新的 Critical / Important。微收尾由控制者读码核对（E20）。

### 12.8 最终门禁

- hub：`ccdf435` 上 build / typecheck / lint / test 退 0；25 文件 / 539 用例全绿（较修复波前多 11 条）。
- studio：`5daecbcc` 上（先 build，两个 workspace 依次各跑一遍，2026-12-31）：build / typecheck / lint 退 0；electron 884 文件 / 11319 用例〔881 文件 / 11295 用例通过，3 文件 / 24 用例跳过 = 20 条平台条件 + 同步锁 1.16 面 4 条；零失败〕；renderer 343 文件 / 5849 用例全绿；改动的 20 个 electron 测试文件手工 eslint 0；导入环锁 18/18；真实库只读核对前后一致。较首轮门禁（`7549e194`：11262 通过 / 5838）多 33 条 electron 用例与 11 条 renderer 用例——全部来自终审修复波与微收尾的锁。
- pin 升级门禁（2026-12-31，`144bc81a`：pin `#v0.7.9` / 协议 1.16.0；先 `pnpm install` 与 build）：build / typecheck / lint 退 0；electron 884 文件 / 11320 用例〔881 文件 / 11300 用例通过，3 文件 / 20 用例为平台条件跳过——同步锁 1.16 面的 4 条由跳过变实跑并通过；零失败〕；renderer 343 文件 / 5849 用例全绿；导入环锁 18/18。

### 12.9 定点复验（2026-12-31，`momo-acceptance`，被测产物 = `53db8fb5` 的构建 + hub `ccdf435`）

**pass 7 / fail 0 / blocked 0 / n-a 1（总 8）**：R-D1 候选在真实 hub下可达（菜单列出「QA-B-执行方」、分组头与提示行文案正确、重开回「本机」）；R-D2 代答**不重连即消费**（B 的行立即 answered、工作空间级 grant 落子节点、同类操作不再弹卡；提问卡即时继续）；R-D3 团队目标直接新建后首条消息队长可派发、可 `request_human`；R-D4 B 的侧栏 +0.7–1.3 秒出现新会话；R-D5 补答复答者是 `remote:<A 节点 id>`；R-C2 短面板（搜索到只剩 1 行）下菜单经 portal 完整可点；回归冒烟（直接新建 → 回合落主节点；任务在途仍走任务键、实时代答送达）通过；n-a = hub「所有者 1.15 → `node_unsupported`」（两实例共用 `node_modules`，引 hub 单测「所有者侧版本门」）。残留缺陷 0。四条观察：O-a mock 14ms 回话造成 1ms 级镜像行倒序（附录 C.5 残差界限内）；O-b 周期芯片裸 JSON（D6，main 既有）；O-c 主节点侧栏把多成员远端会话画成「快速会话」且无「运行」页签（§9 既有限制：direct 会话本地 = `chat` + 无成员，类型按快速会话归类）；O-d 正打开的远端会话带「有未读消息」（步 1 复制行的已读标记——另立项候选）。**被测产物不含微收尾两提交**（`e064613d` / `5daecbcc`：建会后两步兜底、按钮宽度上限、菜单纵向钳制与宽度）——合并前在真机上看一眼菜单。报告 `.omo/qa-reports/2026-12-30-remote-session-step2-step3/report-recheck.md`（证据 `evidence-recheck/000`–`239`；装置由上一位验收者搭建、报告由接手者补写）。

### 12.10 待负责人

§11 不变；另：hub 0.7.9 已打 tag（`v0.7.9`@`83ed3f9`，hub main 已推送）、studio pin 已升到 `#v0.7.9`（`144bc81a`，2026-12-31）、负责人的本地 hub 已重启到 0.7.9——**服务器 hub 的部署**仍待负责人（旧 hub < 1.16 时远端会话退回步 1 行为）；hub `session_interventions` 的保留期（E16）；归属源会话的 `forbidden` 文案批次（M8）；验收缺陷 D6（周期芯片可访问名是裸 JSON，main 既有）；Windows 实机与真实模型未验；AOCI 之外的小项：`lfGroupOfOwnerProduct` 的第三种组判定口径、`agentSlug` 的 64 码元上限预检、A2 锁不覆盖 `lfGroupOfOwner` 单独缺失。

## 附录 A：控制者裁定（负责人可逐条核对）

| # | 裁定 | 理由 | 代价 |
|---|---|---|---|
| C1 | 候选只列自己当组长的主从组里、在线、协议 ≥ 1.16、已镜像当前工作空间的节点 | 与外派前置检查同一口径；平行组没有「组长」语义 | 想在未镜像的节点上建会话要先去监控台镜像 |
| C2 | 候选以本机镜像登记为准，不逐节点 `view.workspaces` 探查 | 本地即时；`view.workspaces` 对平行组恒拒、每候选一次 RPC | 登记与对端真实状态可能不一致 → 发起失败原话提示 |
| C3 | 待达请求落 hub 表 | hub 重启不丢；直接新建没有任务行可枚举 | hub 加一张表 |
| C4 | 不做幂等（Builder Check 后修订：原「子节点按 `requestId` 去重」没有重试方，是不可达代码） | 主节点每次点击都换新 id、hub 不存应答、客户端不重试 | 应答丢失后用户再点会建第二个会话 |
| C5 | 子节点重连后用 `session.intervene` 的幂等路径取回答案，不另加「拉答案」方法 | 少一个方法；重发本来就是步 1 设计的要求 | 每个待答请求重连时一次往返 |
| C6 | 代答 `scope` 在任务键路径也一并透传 | 同一处 bug；负责人要无人值守 | 旧行为「一律按本会话」变成按用户所选——更正确 |
| C7 | 「打开外部应用」申请卡不纳入 | 不是 `human_requests` 行、无跨节点通道；另有「始终允许」 | 无人值守节点上的 `open` 类命令会等到 10 分钟超时 |
| C8 | direct 会话本地形态 = `chat` + 无成员 + `title_auto` | 步 1 设计 §7.9；胶囊已覆盖远端分支 | 列表里与本机会话无从区分 |
| C9 | hub 版本 0.7.9 / 协议 1.16.0，四个方法门槛 16 | 新方法各有消费者再进协议 | 多一次发版与 pin 升级 |
| C10 | 请求转发的授权只认账本 / 归属表登记的发起方，不要求现任组长、不看组模式 | 与步 1 `session.*` 同一语义；平行组的委派会话与转移组长后的直接会话都能转发 | 组里任何曾是成员、且被登记为发起方的人才能操作——边界与步 1 相同 |
| C11 | 对端关「允许本组查看」时 `session.open` 直接拒（hub 按内存里的开关先拒、子节点再兜一道）；hub 组清单成员带 `allowsView`，候选提前排掉 | 否则会话建得成、读不到，每次发起都在对端留一个看不到的会话 | hub 的 `group.list` 载荷多一个可选字段；开关是内存态，hub 重启后节点重新 hello 才有值（未上报省略键、不排掉） |
| C12 | 待验收（`submitted`）与终态的任务都归会话键转发 | hub 对这两种状态回 `conflict`；待验收期间同一会话的后续回合也要能转发 | 与今天「conflict 后降级」相比是行为改进，无回退面 |
| C13 | 会话键的 `InterventionRequest.runNo` 恒填 `1` | 类型保持必填，不为会话另造请求类型 | hub 账本里的 runNo 对会话键无意义 |
| C14 | studio 同步锁先按 minor 拆面（1.15 面严格 / 1.16 面 pin ≥ 1.16 才跑） | 整体 `toStrictEqual` 在 pin 未升时必红 | pin 升级前 1.16 面没有锁，靠 hub 仓的协议测试兜 |

## 附录 B：执行期裁定（2026-12-30，控制者按台账逐条回填；负责人可逐条核对）

任务书与设计意图冲突、或评审发现与计划文本相抵时，以设计稿为权威裁定；每条记「裁定 — 理由 — 代价」。

| # | 裁定 | 理由 | 代价 |
|---|---|---|---|
| E1 | hub 与 studio 镜像的 `SessionOpenReq` 各补可选 `fromNodeId?`（hub 转发时注入调用方、子节点登记所有者要用）；`SessionRemoteAgent.modelName` 沿用既有必填 `string \| null`，§3 表的 `modelName?` 改准 | 否则类型与运行时载荷不符；复用既有类型不另造 | 两处一行改动 |
| E2 | hub `session_owners` 落行次序按实现形态接受：结算挂起项 → 微任务里同步 INSERT → 应答写出（INSERT 早于应答与任何节点的下一条消息），只改 JSDoc / CHANGELOG 措辞；`answer` 的 UPDATE 加 `AND session_id`；两张表 SQL 补 `IF NOT EXISTS`；事件载荷接口留在 hub `session.ts` 导出；`send / stop / events` 的 `forbidden` 文案保留 1.15 原文；成员名与 `agentSlug` 钳 1..64 | 与设计目标等价；跨会话改写防线；仓的 v7 重放仿真测试依赖 | 归属源会话的 `forbidden` 文案略不准（另批） |
| E3 | `title` / `workspaceName` 上限按**码元**计（hub `boundedStr` 即 `raw.length`），子节点对齐、文案同 hub 说「字符」；计划原稿的「201 字节 / 256 字节」是控制者笔误 | hub 协议包是线上上限的权威，子节点不得比 hub 更严（按字节：150 个汉字的标题 hub 放行、子节点拒；≥ 86 个汉字的空间名永远不能当远端目标） | 无 |
| E4 | 会话键的两个端口（`remoteOwnerOf?` / `lfGroupOfOwner?`）做成可选成员，生产实现单点 `delegation-ports.ts` 的 `wireSessionKeyBridgePorts`，由 B4 在 `hub/index.ts` 的端口字面量里展开；`lfGroupOfOwner` 为异步（组清单唯一来源是 hub RPC `group.list`），离线 / 失败按 null 降级 | 否则 typecheck 红在 B4 才能改的文件；同步签名生产不可实现 | B3 与 B4 之间生产上会话键路径静默（合入前 B4 必到） |
| E5 | 删除 direct 会话的「尽力 stop」= **有界等待（上限 5 秒）后再删**、只对 `origin === 'direct'` 的绑定；stop 放 handler 层；`session:createRemote` hub 成功后的本地四步写入包进**单事务**（广播在提交之后） | 任务书的「不等待」fire-and-forget 在生产里恒不生效（引擎 `stop` 在首个 await 后重读绑定行，而删除同 tick 抹掉它；唯一真发得出帧的是设计没让停的空组 delegation 绑定）；计划 Review Focus 2「失败零落库」不能被半写破坏 | 删除 IPC 最坏多等 5 秒（仅 hub 往返挂起时）；回滚时可能有一条已发出的 `sessionStarted` 插件事件（与 `createCollabSession` 先例同时序）；已知限制见 §9 |
| E6 | ~~`remote-session-open.ts` 再次推导「控制转发超时 + 余量」而不复用引擎的 `SESSION_CONTROL_RPC_TIMEOUT_MS`——接受~~ **终审订正（R3a M5）**：`remote-session-engine.ts` 不在任何环上、`remote-session-open.ts` 本就静态 import 它的余量常量——原裁定「不得 import 大环文件」的前提不成立（控制者记错）。终审修复波已合一：直接 import `SESSION_CONTROL_RPC_TIMEOUT_MS`，删 `controlForwardTimeoutMs` 端口与第二份推导 | 导入环约束并不存在；两处推导同一数字是多余 | 无 |
| E7 | 发起器 store action `createRemoteSession` 加可选第 6 参 `localGroupId?: string`，归组取 `localGroupId ?? pendingCreateGroupId`；调用点传 `targetGroupId ?? undefined` | 任务书签名缺陷：第 5 参是 hub 组 id，占了本地组 id 的位置——「分组右键建会 + 选远端节点」建成后不归组、顶部却写「将归入分组」 | 签名多一个可选参数 |
| E8 | 渲染层 `RUN_ON_REQUIRED_MINOR = 16` 补源码读取型同值锁（对手：`SESSION_OPEN_REQUIRED_MINOR`、`SESSION_INTERVENTIONS_REQUIRED_MINOR`） | 与整分支终审修复波 S13 的先例同款（渲染层与主进程写同一个数字却没有任何东西钉在一起） | 一把十行的锁 |
| E9 | 子节点 `fromNodeId` 缺失 / 非非空字符串 → `bad_request`（fail-closed，不建会话）；建会之后、登记所有者之前失败**不做事务补偿**，记已知限制 | hub 恒注入，拿不到发起方就不能登记所有者；同进程两条同步 SQLite 写、失败窗口只在库级故障 | 库级故障时子节点可能留下一个无主的本机会话 |
| E10 | `session.interventions` 的 `groupId` 协议形状不动（hub 不消费、studio 恒发）；重连对账阶段四**不设「节点在线」前置闸**、加自身版本预检（minor 16）、撤回「空 `groupId` 过滤」 | hub 对 `groupId` 既不校验也不消费（授权走会话锚），过滤会让空组绑定被永久跳过对账；「自身过旧时 `session.*` 一个都不发」是 hub 1.15 的不变量（D6 测试自 B4 起红、修复轮 2 修掉） | 窗口期阶段四静默跳过（记 info）；线上多一个冗余字段 |
| E11 | 子节点 `session.intervene` 的**首发与重发**补自身版本预检（首发直落既有降级路径、零请求；重发静默跳过）；主节点 `session.answer` 转发器与 `hub/index.ts` 的两个 `session.intervention*` onEvent 分支**不加**。**终审订正（R2 M3）**：后两者不是「窗口期不可达」——镜像行的另一来源是 onEvent 收 `session.intervention`，前提是 hub ≥ 1.16 且**执行节点** ≥ 1.16，与本节点版本无关；混合机群里 1.15 的主节点会落镜像卡、代答被 hub 以 `unsupported_method` 拒、报 hub 原文——可见但不可答，别据此删掉这条分支的防御 | 消掉 E4 接受的窗口期噪声（每次重连对会话键 pending 各落一条降级里程碑）；后两者在 pin 未升的严格窗口里没有镜像行的来源 | 混合版本下主节点看到卡却答不了（报 hub 原文）；若将来镜像行有了别的来源，转发器会在窗口期发一次注定被拒的请求 |
| E15 | `SESSION_INTERVENTIONS_REQUIRED_MINOR` 与 `SESSION_OPEN_REQUIRED_MINOR` **不合并**（R3a 建议合并、R3b 建议不合并——取后者）：步 2 与步 3 的门槛各自可演化，正是分开的理由；渲染层 `RUN_ON_REQUIRED_MINOR` 的同值锁只对 `SESSION_OPEN_REQUIRED_MINOR` | 把两条特性的生命周期耦在一个数字上没有收益 | 两个同值常量并存 |
| E16 | hub `session_interventions` 的过期 / 保留期 / 清单上限（R1 M2）**不在本次修复波** | studio 对账阶段四会随它「永不过期」每次重连拉回全部历史 pending，但镜像落行幂等、过期卡由 sweeper 收——功能正确只是浪费；保留期天数是负责人的决定 | 0.7.9 发布到下一版之间 hub 表只增不减、对账多拉 |
| E17 | 平行组里会话键照转请求内容并可代答（R1 / R2 的 Declined）= **有意**（C10） | 步 1 起平行草稿的发起方就是该执行会话的登记所有者，能经 `session.events` 读整个会话（请求正文就在会话记录里）、能经 `session.send` 发言——会话键转发与代答没有新增暴露面，是「能看就能说」的延伸；hub 1.11「平行组不转发人工请求」针对的是任务键路径上发起方看不到会话的年代 | 平行组里任务结束后发起方可代答该会话的请求（他本就能读、能发言） |
| E18 | Esc 机制与 `ui/Dialog` 的 `consumeEscape` 登记表对齐（C3 ③）**不在本次**——唯一宿主是发起器（window 冒泡监听），放进 Dialog 才失效；`RunOnPicker` 文件头写明宿主约束 | 今天不可达；对齐要改发起器的 Esc 分支先问登记表 | 宿主换成 Dialog 时要先接 `registerEscapeConsumer` |
| E19 | hub `session.intervene` 的所有者侧版本门（终审 R1 I1）放在锚校验之后、`existing` 查询之前——< 1.16 的在线所有者连「重投取答案」也被拒（保守侧） | 已答行只可能由 ≥ 1.16 的所有者答出（`session.answer` 的调用方门槛 16），「已答行 + 在线 1.15 所有者」只可能来自降级；所有者离线时行为不变（落 pending） | 残余窗口：所有者离线上报落 pending、随后以 1.15 重连则请求卡在子节点本地超时（§9） |
| E20 | 终审修复波：hub 与 studio 各一位实现者、各一次范围复审；复审留下的 Minor 由一次微收尾处理、**控制者读码核 diff + 覆盖测试、不另派复审席位**（改动是 try/catch 包裹、宽度上限、注释与守卫、文案插值、类型校验） | 改动无新逻辑面；再派评审席位的收益低于成本 | 微收尾未经独立评审——控制者读码时核出一处 Tailwind 字面量回归（模板串拼 `w-[280px]`，下一次构建会丢宽度），已修 `5daecbcc` |
| E21 | R3a 的十三项 Declined to judge：工作空间删除不发 stop / 两端标题各自演化 / 团队落无团多人会话 / 含停用插件成员的团队恒 `not_found` / 不采用 `res.title` / 建会即 `touch` / 子节点跑 LLM 自动命名 / 子节点本机用户也能打字（特性）/ 删除后两侧归属行留下 / 远端消息不触发记忆提取 = **按现状、记 §9**；自指目标与上限预检 = 修（B4 / B5）；M5.3 团队外派建会缺 leader 重配 = 随 I2 的助手一并覆盖（既有行为改进、配测试） | 设计沉默或既有口径；同 bug 类一并修比留着便宜 | 见 §9 各条 |
| E22 | R3b 的 Declined：菜单开着时 ⌘Enter 是原生选中聚焦项、打开期间不随 hub 连接态刷新、`runOn` 不随候选刷新校验、点遮罩同时收菜单与关发起器、选中远端节点后照写最近使用、归组失败只写 error 返回 true（既有语义）= **按现状** | 都是既有模型或不可达 / 有兜底 | 见 §9 |
| E12 | `session.interventionAnswered` 的 `answeredBy` 恢复**必填**（缺失即丢弃） | 设计 §6.1 写的是非可选，任务书写成 `answeredBy?` 是控制者笔误；既有任务键事件路径上的行为不应被放宽 | 无 |
| E13 | 发起器「运行在」：候选为空 / 加载中同样只渲染「本机」（不显示骨架）；`open` 由 false 变 true 的 effect 里重置 `runOn`（不在渲染期重置） | 短超时后自然落定；与渲染期重置的竞态 | 无 |
| E14 | `SESSION_INTERVENTIONS_REQUIRED_MINOR = 16` 落 `hub/session-wire.ts`（与 `SESSION_RPC_REQUIRED_MINOR = 15` 并列）；C1 的 `SESSION_OPEN_REQUIRED_MINOR = 16` 留在 `remote-session-open.ts`（各有锁）。**终审裁定不合并**（E15） | 文件归属与任务边界；hub `METHOD_REQUIRED_MINOR` 四个新方法都是 16 | 两个同值的常量 |
