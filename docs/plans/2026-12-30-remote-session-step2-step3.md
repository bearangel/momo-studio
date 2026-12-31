# 远端会话 · 步 2「请求转发」+ 步 3「直接新建」· 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 发起器里选「运行在」某个子节点即可在那台机器的同名工作空间里直接新建会话；远端回合里的授权 / 提问卡转到主节点的远端会话里，代答带四种粒度送回子节点，子节点可无人值守。

**Architecture:** hub 0.7.9（协议 1.16.0）加四个方法 / 两个事件 / 两张表（`session_owners` 归属登记、`session_interventions` 待达请求），`session.*` 授权从单一委派账本改成「账本 ∪ 归属表」两源；studio 子节点在任务键不可用时改走会话键 `session.intervene`，主节点按绑定行镜像落卡并经 `session.answer` 代答；直接新建 = 主进程翻译目标 → `session.open` → 本地建 `chat` 会话 + 直填 `remoteSessionId` 的 `direct` 绑定行。

**Tech Stack:** TypeScript strict；hub（Fastify + ws + better-sqlite3，vitest）；studio electron 主进程（CommonJS，vitest 经 `node scripts/test.mjs`）与 renderer（React，vitest）。

**Spec:** `docs/specs/2026-12-30-remote-session-step2-step3-design.md`（下称「设计稿」；§3 协议、§4 hub、§5 步 3、§6 步 2、§8 测试概要、附录 A 裁定 C1–C14）。上游 `docs/specs/2026-12-25-remote-session-parity-design.md` §7.8 / §7.9 / §9。

## Global Constraints

- 全部代码注释与文档使用中文；代码标识符保持英文。TypeScript strict：禁止 `any`、`@ts-ignore`、`as any`。
- **两个仓**：studio 在 `/Users/stbearangel/.local/share/opencode/worktree/453468/feat/remote-session-parity`（分支 `feat/remote-session-step2-step3`，基于 `origin/main@3000902b`）；hub 在 `/Users/stbearangel/dev/AiProject/momo-hub`（分支 `feat/session-1.16`，基于 `main@9dec6ef`）。每条命令前 `source ~/.nvm/nvm.sh && nvm use 24`。
- studio 测试一律 `cd electron && node scripts/test.mjs <文件…>`（全量 `node scripts/test.mjs` 后面什么都不加）、renderer `cd renderer && npx pnpm@9.0.0 vitest run <文件>`；hub 测试 `cd packages/hub && npx pnpm@9.0.0 exec vitest run <文件> --config vitest.config.ts`。hub 的 typecheck / lint 不覆盖 `tests/`——改测试后手工 `npx pnpm@9.0.0 exec tsc --noEmit -p tsconfig.json`（仓的既有缺口，新增测试零新增错误即可）。
- **协议镜像两仓同改**：hub `src/session.ts` / `src/events.ts` / `src/delegation.ts` / `src/groups.ts` ↔ studio `electron/src/main/hub/session-wire.ts`（及对应镜像文件）名字与常量逐字一致；studio 的 pin 仍是 `#v0.7.8`（协议 1.15.0）——1.16 面的同步锁按协议包版本 skip，不升 pin、不改 `package.json` / 锁文件。
- **不得引入静态导入环**（studio：`electron/tests/scripts/import-cycle-lock.test.ts` 基线不变；`hub/session-server-ports.ts` / `session-server.ts` 不得静态 import `im/session-ops`、`hub/delegation-ports`、`workspace/*`——只能进 `RemoteSessionChildDeps` 动态预加载）。
- 写路径红线：任务 / run / 人工请求只经 `lifecycle-runs.ts`；`human_requests` 镜像行照既有镜像落行的做法经 `insertHumanRequest`（不是任务写）。
- 版本号与发版不动（hub 的 `package.json` 版本、studio 的 pin 由负责人定）。
- Conventional Commits：`feat(hub)` / `fix(hub)` / `test(hub)` / `feat(renderer)` / `docs`，按任务书里的提交信息。
- 写测试与 mock 的保真度守 `.opencode/skills/momo-test-rules`（实现者动手前加载）。

## Review Focus

1. hub 重启后 `session_owners` / `session_interventions` 仍在（落表），但内存里的查看开关丢了——`session.open` 不能因此误拒（未上报 = 省略键 = 不拒）。（A2）
2. 主节点在 `session.open` 成功但本地落库前崩溃 / 失败——对端留下一个没有绑定的孤儿会话；本地零落库的要求不能被半写破坏（C1）。
3. 同一请求既走任务键又走会话键（待验收期间从任务键切到会话键）——`UNIQUE(origin_node_id, remote_id)` 保证只有一张卡，答案不能答两次。（B3 / B4）
4. 代答的 `scope` 在三道白名单任一处被丢——变异：任一处删掉 `scope` 透传，对应测试必须红。（A2 / B3 / B4）
5. 子节点 `allowGroupView` / `acceptTasks` 关闭、或 hub 版本 < 1.16 时直接新建——主节点零落库、原话提示；候选里看不到。（C1 / C2 / C3）

---

# Part A · hub 0.7.9（hub 仓）

### Task A1: 协议包 1.16.0

**Files:**
- Modify: `src/version.ts`（`PROTOCOL_VERSION` + 文件头变更记录）、`src/session.ts`、`src/events.ts`、`src/delegation.ts`、`src/methods.ts`、`src/groups.ts`
- Test: `packages/hub/tests/protocol-session.test.ts`、`packages/hub/tests/protocol-catalog.test.ts`

**Interfaces:**
- Produces（与 studio 镜像逐字一致）:
  - `SESSION_RPC = { send, stop, events, open: 'session.open', intervene: 'session.intervene', interventions: 'session.interventions', answer: 'session.answer' } as const`；`SESSION_RPC_REQUIRED_MINOR` 仍 `15`
  - `SESSION_OPEN_TITLE_MAX = 200`、`SESSION_OPEN_WORKSPACE_MAX = 255`、`SESSION_OPEN_MEMBERS_MAX = 8`
  - `export type InterventionAnswerScope = 'once' | 'session' | 'workspace' | 'forever'`；`InterventionAnswer.scope?: InterventionAnswerScope`
  - `export type SessionOpenTarget = { agentSlug: string } | { team: { members: Array<{ name: string; isLeader: boolean }> } }`
  - `export interface SessionOpenReq { groupId: string; targetNodeId: string; workspaceName: string; target: SessionOpenTarget; title?: string }`
  - `export interface SessionOpenRes { session: { sessionId: string; title: string; agents: SessionRemoteAgent[] } }`（`SessionRemoteAgent` 已存在于 `src/session.ts`）
  - `export interface SessionInterveneReq { groupId: string; ownerNodeId: string; sessionId: string; intervention: InterventionRequest }`
  - `export interface SessionInterveneRes { accepted: boolean; delivered: boolean; disposition?: 'answered'; answer?: InterventionAnswer }`
  - `export interface SessionInterventionsReq { groupId: string; sessionId: string }`；`export interface SessionInterventionsRes { interventions: InterventionRecord[] }`（`InterventionRecord` 已存在于 `src/delegation.ts:197-203`）
  - `export interface SessionAnswerReq { groupId: string; targetNodeId: string; sessionId: string; interventionId: string; answer: InterventionAnswer }`
  - `export interface SessionAnswerRes { disposition: 'answered' | 'stale'; delivered: boolean }`
  - `EVT` 增 `sessionIntervention: 'session.intervention'`、`sessionInterventionAnswered: 'session.interventionAnswered'`（放在 `EVT` 对象末尾，不打乱既有顺序）
  - `METHOD_REQUIRED_MINOR`：四个新方法 = `16`；`RpcMethodName` 联合类型含四个新方法名
  - `GroupMember.allowsView?: boolean`（`src/groups.ts:61-75`）

- [x] **Step 1: 写失败的测试**——`protocol-session.test.ts`：`PROTOCOL_VERSION` 为 `'1.16.0'`；`RPC.session` 恰为七键；`SESSION_RPC_REQUIRED_MINOR` 仍 15 且三老方法门槛 15；四新方法门槛各 16；`protocolSupports('1.15.0', 16)` 为 false、`('1.16.0', 16)` 为 true；源码形态锁（`:45-69`）按新的导出名集合与顺序更新；`protocol-catalog.test.ts` 的 `METHOD_REQUIRED_MINOR_BASELINE` 不变（四个新方法都是 `session.*`，`:66-72` 的剔除清单随 `SESSION_RPC` 自动覆盖——加一条断言「四新方法都在 `SESSION_RPC` 里」防回退）。
- [x] **Step 2: 跑测试确认失败**

Run: `cd packages/hub && npx pnpm@9.0.0 exec vitest run tests/protocol-session.test.ts tests/protocol-catalog.test.ts --config vitest.config.ts`
Expected: FAIL（版本仍是 1.15.0、方法集缺四键）

- [x] **Step 3: 实现**——按 Interfaces 改六个协议文件；`src/version.ts` 文件头按既有格式记「1.16.0：session.open / intervene / interventions / answer、两个事件、InterventionAnswer.scope、GroupMember.allowsView」。
- [x] **Step 4: 跑测试确认通过**

Run: 同 Step 2
Expected: PASS

- [x] **Step 5: 提交**

```bash
git add src/version.ts src/session.ts src/events.ts src/delegation.ts src/methods.ts src/groups.ts packages/hub/tests/protocol-session.test.ts packages/hub/tests/protocol-catalog.test.ts
git commit -m "feat(hub): 协议 1.16.0——session.open / intervene / interventions / answer、两个事件、InterventionAnswer.scope、GroupMember.allowsView"
```

### Task A2: hub 两张表、两源授权与四个处理器

**Files:**
- Modify: `packages/hub/src/db.ts`（`MIGRATIONS` 追加 v11）、`packages/hub/src/session.ts`（`SessionRouter`）、`packages/hub/src/delegations.ts:341-372`（`parseInterventionAnswer` 放行 `scope`）、`packages/hub/src/remote-view.ts`（暴露 `consentOf`）、`packages/hub/src/groups.ts`（`handleList` 填 `allowsView`）、`packages/hub/src/server.ts`（`RPC_HANDLERS` 四条 + `GroupHandlerContext.viewConsentOf`）
- Test: Create `packages/hub/tests/session-open.test.ts`、`packages/hub/tests/session-intervention.test.ts`；Modify `packages/hub/tests/session.test.ts`（两源授权的正反向）

**Interfaces:**
- Consumes: Task A1 的协议类型与常量
- Produces: `SessionRouter` 构造选项增 `viewConsentOf?: (nodeId: string) => boolean | undefined`；`RemoteViewRouter.consentOf(nodeId: string): boolean | undefined`（读 `consents` Map，`:197`）；`GroupHandlerContext.viewConsentOf?: (nodeId: string) => boolean | undefined`；`handleSession(ctx, method, payload)` 对七个方法都接（`open` 经 `handleOpen`，其余三个干预类方法本地处理）

- [x] **Step 1: 写失败的测试**（夹具沿用 `session.test.ts:31-210` 的 `connect` / `callRpc` / `callAwaitForward` / `replyTarget` / `setupLfGroup` / `setupPeerGroup`）
  - `session-open.test.ts`：
    - 「组长在 lf 组 `session.open` → 转发给组员，组员回 `{ session: {...} }` → 调用方拿到同形应答，`session_owners` 落一行（session_id / group_id / owner = 组长 / target = 组员）」
    - 「随后组长的 `session.send` 过授权（调用 `callAwaitForward(l, w, RPC.session.send, {...})` → 转发到组员）」
    - 「组员调 `session.send` 到同一会话（方向反）→ `forbidden`」；「第三方节点 x → `forbidden`」；「组长退组后 → `forbidden`」
    - 「平行组 → `forbidden`」；「组员 `protoVer` 1.15 → `node_unsupported` 且不转发」；「组员离线 → `node_offline` 且 `session_owners` 零行」
    - 「组员回失败（`ok:false`）→ `session_owners` 零行」
    - 「`viewConsentOf(target) === false` → `forbidden`、零转发」（`SessionRouter` 构造时注入 `viewConsentOf: (id) => id === w.nodeId ? false : undefined`）；「返回 `undefined`（未上报）→ 照常转发」
    - 「形状：`members` 9 人 / 两个队长 / `workspaceName` 256 字符 / `title` 201 字符 → `bad_request`，零转发」（上限按码元计——执行期订正：计划原稿写「字节」，hub `boundedStr` 实为 `raw.length`）
  - `session-intervention.test.ts`（先 `session.open` 建好归属行，或直接 `db.exec` 插一行 `session_owners`）：
    - 「组员 `session.intervene` → `session_interventions` 落 `pending`；组长在线收到事件 `session.intervention { sessionId, intervention }`，应答 `{ accepted:true, delivered:true }`」
    - 「组长离线 → `delivered:false`，行仍 `pending`；组长重连后 `session.interventions { groupId, sessionId }` 列出它」
    - 「同 id 重投（仍 pending）→ `accepted:true` 且再次收到事件；答过之后重投 → `{ accepted:false, disposition:'answered', answer }`；同 id 另一会话 → `conflict`」
    - 「组长 `session.answer` → 行 `answered`（first-wins：第二次 `stale`）；组员收到 `session.interventionAnswered { sessionId, interventionId, answer, answeredBy }`，应答 `{ disposition:'answered', delivered:true }`；组员离线 → `{ disposition:'answered', delivered:false }`」
    - 「`answer.scope = 'workspace'` 原样进 `answer_json` 与事件；`scope = 'forever'` 同；`scope = 'bogus'` → 被丢弃（`answer_json` 无 `scope` 键、不报错）」
    - 「方向：组长调 `intervene` → `forbidden`；组员调 `interventions` 可以（执行节点）；第三方 → `forbidden`；`ownerNodeId` 与归属行不符 → `forbidden`」
    - 「委派会话（`delegateAndRun` 后）组员 `session.intervene { ownerNodeId: l.nodeId }` → 过授权（账本源）」
    - 「hub 重启（新进程读同一 `dataDir`）后 `session_owners` / `session_interventions` 仍在」（参照 `session.test.ts` 里已有的重启夹具写法；没有就 `openHubDatabase(dataDir)` 二次打开断言表里行数）
  - `session.test.ts` 加一条「步 1 的委派会话授权不受归属表影响（负向：归属表里的会话 id 与委派账本不同时互不串）」。

- [x] **Step 2: 跑测试确认失败**

Run: `cd packages/hub && npx pnpm@9.0.0 exec vitest run tests/session-open.test.ts tests/session-intervention.test.ts --config vitest.config.ts`
Expected: FAIL（`unknown_method` / 表不存在）

- [x] **Step 3: 实现**
  - `db.ts`：`MIGRATIONS` 末尾追加一个字符串（v11），SQL 照设计稿 §4.1 逐字。
  - `session.ts`：授权 SQL 改两源（设计稿 §4.2）；`handleOpen`：形状校验（上限常量）→ 组与角色 → `viewConsentOf` → 目标版本门（`METHOD_REQUIRED_MINOR[RPC.session.open]`）→ `forward`（15 秒）→ 成功应答 `ok:true` 时先 `INSERT session_owners` 再 `settlePending`；`handleIntervene` / `handleListInterventions` / `handleAnswer` 按设计稿 §4.2 三态与 first-wins；事件发送用既有 `sendEvent` 一类的定向发送函数（找 `task.intervention` 的发送处 `delegations.ts:966-969` 照做）。
  - `delegations.ts:341-372`：`parseInterventionAnswer` 增 `scope`——`a.scope` 是四个字面量之一才写入 `answer.scope`，其余静默丢弃。
  - `remote-view.ts`：公开 `consentOf(nodeId)`；`server.ts`：构造 `GroupHandlerContext` 与 `SessionRouter` 时传 `viewConsentOf: (id) => remoteView.consentOf(id)`；`groups.ts handleList`：在线成员 `ctx.viewConsentOf !== undefined` 且取到 `false` → `allowsView: false`，取到 `true` → `allowsView: true`，`undefined` → 省略键。
- [x] **Step 4: 跑测试确认通过**

Run: `cd packages/hub && npx pnpm@9.0.0 test`（全量）
Expected: PASS（含既有 `session.test.ts` / `interventions.test.ts`）

- [x] **Step 5: 门禁与提交**

Run: `npx pnpm@9.0.0 build && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`（仓根）；新增两个测试文件手工 `npx pnpm@9.0.0 exec tsc --noEmit -p tsconfig.json` 零新增错误
Expected: 全部退 0

```bash
git add packages/hub/src/db.ts packages/hub/src/session.ts packages/hub/src/delegations.ts packages/hub/src/remote-view.ts packages/hub/src/groups.ts packages/hub/src/server.ts packages/hub/tests/session-open.test.ts packages/hub/tests/session-intervention.test.ts packages/hub/tests/session.test.ts CHANGELOG.md
git commit -m "feat(hub): session_owners / session_interventions 两张表、session.* 两源授权、session.open 转发与干预三方法、InterventionAnswer.scope 透传、组清单 allowsView"
```
（`CHANGELOG.md` 加「未发布」节一行一条，写清四个方法 / 两张表 / 两源授权 / `scope` / `allowsView`；版本号不动。）

---

# Part B · studio 步 2「请求转发」

### Task B1: 协议镜像与同步锁拆面

**Files:**
- Modify: `electron/src/main/hub/session-wire.ts`（1.16 面的类型与常量镜像；事件名镜像在哪个文件就改哪个——`grep -n "taskIntervention" electron/src/main/hub/*.ts` 找 `EVT` 镜像）、`electron/tests/hub/session-wire-sync.test.ts`
- Test: 同上测试文件

**Interfaces:**
- Produces（与 Task A1 逐字一致）: `SESSION_RPC` 七键、三个 `SESSION_OPEN_*` 常量、`InterventionAnswerScope`、`SessionOpenTarget` / `SessionOpenReq` / `SessionOpenRes` / `SessionInterveneReq` / `SessionInterveneRes` / `SessionInterventionsReq` / `SessionInterventionsRes` / `SessionAnswerReq` / `SessionAnswerRes`；`EVT` 两个新事件名
- 注意：`InterventionAnswer` 在 studio 侧直接用协议包的（`hub/protocol.ts` 的 `export *`）——pin 未升前协议包没有 `scope`，**本地镜像要有一个带 `scope?` 的 `InterventionAnswerWire`（= 协议包 `InterventionAnswer` 与 `{ scope?: InterventionAnswerScope }` 的交叉类型）供新代码使用**；`InterventionRequest` / `InterventionRecord` 同理直接用协议包的。

- [x] **Step 1: 写失败的测试**——`session-wire-sync.test.ts` 拆成两组：`describe('1.15 面')`（既有 `SESSION_RPC` 断言改成只比三老方法 + 既有常量，严格）与 `describe('1.16 面')`（四新方法名与三个常量与协议包逐值一致、两个事件名一致——`describe.skipIf(!protocolSupports(protocol.PROTOCOL_VERSION, 16))`）。另加「本地镜像的 1.16 面常量值锁」（不依赖协议包：`SESSION_OPEN_TITLE_MAX` 200、`SESSION_OPEN_WORKSPACE_MAX` 255、`SESSION_OPEN_MEMBERS_MAX` 8、七键字面量）。
- [x] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/hub/session-wire-sync.test.ts`
Expected: FAIL（镜像缺四键 / 常量）

- [x] **Step 3: 实现**——按 Interfaces 在 `session-wire.ts` 与事件镜像文件加 1.16 面；`InterventionAnswerWire` 导出。
- [x] **Step 4: 跑测试确认通过**

Run: 同 Step 2
Expected: PASS（1.16 面在 pin 1.15.0 下 skip）

- [x] **Step 5: 提交**

```bash
git add electron/src/main/hub/session-wire.ts electron/tests/hub/session-wire-sync.test.ts <事件镜像文件>
git commit -m "feat(hub): 协议 1.16 面的本地镜像（session.open / intervene / interventions / answer）与同步锁按 minor 拆面"
```

### Task B2: `human_requests.remote_session_ref` 接进仓库

**Files:**
- Modify: `electron/src/main/storage/tasks/human-requests-repo.ts`（`:28-52` 行接口、`:81` `rowToCamel`、`:109-186` insert / select 的列清单）
- Test: 仓库的既有测试文件（`grep -rln "insertHumanRequest" electron/tests` 找到它，在其上加组）

**Interfaces:**
- Produces: `HumanRequestRow.remoteSessionRef: string | null`；`insertHumanRequest` 入参增 `remoteSessionRef?: string | null`；所有 select 语句的列清单含 `remote_session_ref`。既有调用方不传时落 `NULL`。

- [x] **Step 1: 写失败的测试**：「insert 带 `remoteSessionRef: 'rs-1'` → `getHumanRequest` 回 `remoteSessionRef: 'rs-1'`；不带 → `null`；`listPendingBySession` / `listRequests` / `findRemoteMirrorRequest` 返回的行也带该字段」。
- [x] **Step 2 → 4**: 红 → 实现 → 绿（Run: `cd electron && node scripts/test.mjs <该测试文件>`）。
- [x] **Step 5: 提交** `git commit -m "feat(storage): human_requests.remote_session_ref 接进仓库（行接口 / 插入 / 查询列）"`

### Task B3: 子节点——会话键发送、补答与重发

**Files:**
- Create: `electron/src/main/hub/intervention-key.ts`（零依赖叶子）
- Modify: `electron/src/main/hub/remote-intervene-bridge.ts`、`electron/src/main/hub/delegation-runner.ts`（`handleOnline` :953 一带的重发）、`electron/src/main/hub/delegation-ports.ts`（`createDelegationRunner` / 桥的端口接线）
- Test: `electron/tests/hub/remote-intervene-bridge.test.ts`（或既有同主题测试文件——`ls electron/tests/hub | grep intervene`）、Create `electron/tests/hub/intervention-key.test.ts`

**Interfaces:**
- Produces: `export function hasUsableTaskKey(task: { delegationId: string | null; status: string } | null): boolean`——`delegationId !== null && status ∈ {'assigned','session_queued','in_progress','waiting_human','paused'}`
- `RemoteInterveneBridgePorts` 增：`remoteOwnerOf(sessionId: string): { ownerNodeId: string; groupId: string | null } | null`、`lfGroupOfOwner(ownerNodeId: string): string | null`（本机是成员、`leaderNodeId === ownerNodeId`、`mode !== 'peer'` 的组 id；找不到 `null`）
- `parseInterventionAnswer(raw: unknown): HumanAnswerInput | null`（`:404-422`）增 `scope`（四个字面量才透传）；`handleInterventionAnswered` 的载荷 `{ taskId?: string; sessionId?: string; interventionId: string; answer: unknown; answeredBy?: string }`——`taskId` 变可选，落答案仍按 `interventionId` = 本机 `human_requests.id`

- [x] **Step 1: 写失败的测试**
  - `intervention-key.test.ts`：六态在途 → true；`submitted` / `completed` / `failed` / `cancelled` / `delegationId` null / `task` null → false。
  - 桥的测试（沿用文件里的既有夹具与假 client）：
    - 「有可用任务键（`in_progress`）→ 发 `task.intervene`，零 `session.intervene`」（既有行为锁）
    - 「任务 `submitted` ∧ 会话已登记所有者 → 发 `session.intervene { groupId: 登记行, ownerNodeId, sessionId, intervention }`，载荷 `interventionId = request.id`、`runNo = 1`、`kind / title / prompt / payload / options / deadlineAt` 与任务键路径同形；零 `task.intervene`」
    - 「无任务（`taskId` null、无活动任务）∧ 已登记 → 同上」；「未登记所有者 → 静默返回、零请求」
    - 「登记行 `groupId` 为 null → `lfGroupOfOwner` 回落到 lf 组 id；回落不到 → 落会话级降级里程碑、零请求」
    - 「hub 非 online → 降级里程碑（按会话 id 落系统行，正文含「已转本地等待」）、零请求」；「请求 reject → 降级里程碑」
    - 「应答 `{ accepted:false, disposition:'answered', answer: { decision:'approve', scope:'workspace' } }` → 立即对本机请求 `answerHuman`，答案含 `scope:'workspace'`」
    - 「`parseInterventionAnswer`：`scope` 四字面量透传、`'bogus'` 丢弃、缺省不带键」
    - 「`handleInterventionAnswered({ sessionId, interventionId, answer, answeredBy })` → 按 `interventionId` 落答案、来源 `remote:<answeredBy>`」
    - 重发：「hub 转 online 时，对 pending ∧ 会话已登记 ∧ 无可用任务键的请求各重发一次；有可用任务键的不重发」（放在 runner 的在线处理测试里，或桥测试里直接调新导出的 `resendPendingSessionIntervenes()`）
- [x] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/hub/intervention-key.test.ts tests/hub/remote-intervene-bridge.test.ts`
Expected: FAIL

- [x] **Step 3: 实现**——`sendIntervene`（`:228`）改成：`taskKeyUsable = task !== null && task.delegationId !== null && hasUsableTaskKey(task) && isWorkerExecution(task, ports.selfNodeId())`；`taskKeyUsable` → 既有路径逐字不变；否则若 `ports.remoteOwnerOf(request.sessionId) !== null` → `sendSessionIntervene(request, kind, owner)`，否则 `return`。`sendSessionIntervene`：`groupId = owner.groupId ?? ports.lfGroupOfOwner(owner.ownerNodeId)`；`client` 非 online / 无 `groupId` / 请求失败 → `writeSessionDegradedMilestone(sessionId, kind, reason)`（新私有函数：按 `sessionId` 落系统行，正文与 `writeDegradedMilestone` 的「已转本地等待」同句）；载荷构造复用 `:251-272` 的构造逻辑（抽成私有 `buildInterventionRequest(request, runNo, kind)`，任务键路径 `runNo = activeRun?.runNo ?? 1`、会话键路径 `1`）。`runNo`、`kind` 校验与 hub 一致。重发：新导出 `resendPendingSessionIntervenes()`（在桥里按 `listRequests({ status: 'pending' })` 过滤）接到 `delegation-runner.ts:953` 一带的 `handleOnline` 之后。
- [x] **Step 4: 跑测试确认通过**

Run: 同 Step 2 加 `tests/hub/delegation-runner*.test.ts`（文件名按 `ls electron/tests/hub | grep delegation-runner`）
Expected: PASS

- [x] **Step 5: 提交** `git commit -m "feat(hub): 子节点在任务键不可用时经 session.intervene 转发人工请求（会话键）、幂等补答、重连重发；代答 scope 解析放行"`

### Task B4: 主节点——镜像落卡、代答分支、scope 透传与重连对账

**Files:**
- Create: `electron/src/main/hub/session-intervention-mirror.ts`
- Modify: `electron/src/main/hub/index.ts`（`onEvent` :735-745 一带加两个分支）、`electron/src/main/task/human.ipc.handlers.ts`（`answerHumanRouted` :283-339、新 forwarder）、`electron/src/main/ipc/index.ts`（:149-178 映射）、`electron/src/main/hub/reconnect-reconcile.ts`（增「阶段四」）
- Test: Create `electron/tests/hub/session-intervention-mirror.test.ts`；Modify `electron/tests/task/human-answer-routed*.test.ts`（按 `ls electron/tests/task | grep -i human` 找）、`electron/tests/hub/reconnect-reconcile.test.ts`、`electron/tests/hub/session-wire`…（无）

**Interfaces:**
- Produces: `handleSessionInterventionMirror(payload: unknown): Promise<void>`——载荷 `{ sessionId: string; intervention: InterventionRequest }`；`findRemoteBindingByRemoteSessionId(sessionId)` 为 null → `logger.debug` 返回；`findRemoteMirrorRequest(binding.nodeId, intervention.interventionId)` 已有 → 返回；否则 `insertHumanRequest({ sessionId: binding.sessionId, taskId: null, runId: null, kind, title, prompt, payloadJson: JSON.stringify(intervention.payload ?? null), optionsJson: intervention.options === undefined ? null : JSON.stringify(intervention.options), deadlineAt: intervention.deadlineAt ?? null, delegationId: null, originNodeId: binding.nodeId, remoteId: intervention.interventionId, remoteSessionRef: binding.remoteSessionId })` → `emitHumanChanged({ sessionId, requestId, kind: 'inserted' })`
- `setSessionAnswerForwarder(fn: ((input: { groupId: string; targetNodeId: string; remoteSessionRef: string; remoteId: string; answer: HumanAnswerInput }) => Promise<'answered' | 'stale'>) | null): void`
- `toInterventionAnswer(answer: HumanAnswerInput): InterventionAnswerWire`（`ipc/index.ts` 内部函数，两条 forwarder 共用；`scope` 在四个字面量内才带）
- `answerHumanRouted` 新分支位置：在 `const task = …` 之后、`if (task?.origin === 'peer_draft')` 之前——`req.originNodeId !== null && req.remoteId !== null && req.delegationId === null && req.remoteSessionRef !== null` → 取 `getRemoteBindingByRemoteSessionId(req.remoteSessionRef)`（为 null → 抛「远端会话绑定已不存在」）→ forwarder 为 null → 抛与任务键分支同一句「hub 未接入…」→ `forward` → `stale` → `{ disposition:'stale' }`；否则 `tryAnswer` + `emitHumanChanged({ kind:'answered' })` → `{ disposition:'answered' }`（无任务行，不写里程碑）

- [x] **Step 1: 写失败的测试**
  - 镜像：「`session.intervention` → 绑定行存在 → 落镜像行（字段逐一断言：`delegationId` null、`remoteSessionRef` = 对端会话 id、`originNodeId` = 绑定 `nodeId`、`remoteId` = interventionId）+ `emitHumanChanged`」；「同一 id 重复事件 → 只有一行」；「绑定不存在 → 零行、不抛」。
  - 代答：「会话键镜像行（`delegationId` null、`remoteSessionRef` 非空）→ forwarder 收到 `{ groupId, targetNodeId, remoteSessionRef, remoteId, answer }`；`answer.scope = 'workspace'` 原样在 → forwarder 回 answered → 本地 `tryAnswer` + `emitHumanChanged`」；「forwarder 未装 → 抛『hub 未接入…』、本地行仍 pending」；「forwarder 回 stale → `{ disposition:'stale' }`、本地行仍 pending」。
  - 映射（`ipc/index.ts` 的 forwarder 工厂若无法直接测，就测 `toInterventionAnswer`）：`scope` 四字面量透传、`'bogus'` 不带键、`reason` 并进 `text`（既有行为）。
  - 对账：`reconcileOnReconnect` 的假 client 对 `session.interventions` 返回一条 pending → 经 `handleSessionInterventionMirror` 落行；本地有一条该绑定的 pending 镜像行不在返回里 → `markExpired`；`gone` 或 `remoteSessionId` null 的绑定行不请求。
- [x] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/hub/session-intervention-mirror.test.ts tests/task/<human 测试文件> tests/hub/reconnect-reconcile.test.ts`
Expected: FAIL

- [x] **Step 3: 实现**——按 Interfaces；`onEvent` 增 `EVT.sessionIntervention` → `void handleSessionInterventionMirror(evt.payload)`、`EVT.sessionInterventionAnswered` → 找本地镜像行（`findRemoteMirrorRequest`）仍 pending 则 `tryAnswer`（防御）；`ipc/index.ts` 两条 forwarder 都经 `toInterventionAnswer`；`reconcileOnReconnect` 增「阶段四」：`listRemoteBindings().filter(b => !b.gone && b.remoteSessionId !== null && b.nodeId !== null)` 逐行 `deps.client.request(SESSION_RPC.interventions, { groupId: b.groupId, sessionId: b.remoteSessionId })`（`try/catch`，失败只 debug），pending → `handleSessionInterventionMirror({ sessionId: b.remoteSessionId, intervention })`，然后 `listPendingBySession(b.sessionId).filter(r => r.remoteSessionRef === b.remoteSessionId && !ids.has(r.remoteId))` → `markExpired(r.id)`。
- [x] **Step 4: 跑测试确认通过**

Run: 同 Step 2 加 `tests/hub/remote-session-loopback.test.ts`
Expected: PASS

- [x] **Step 5: 提交** `git commit -m "feat(hub): 主节点镜像 session.intervention 落卡、会话键代答经 session.answer（含 scope 透传）、重连按绑定行对账"`

---

# Part C · studio 步 3「直接新建」

### Task C1: 主进程 `session:createRemote`

**Files:**
- Create: `electron/src/main/hub/remote-session-open.ts`（纯逻辑 + 端口注入）、`electron/src/main/hub/remote-session-open-ports.ts`（生产端口）
- Modify: `electron/src/main/hub/dispatch-submit.ts`（`expandMembersPayload`，放 `expandTeamPayload` 旁）、`electron/src/main/im/session.ipc.handlers.ts`（`session:createRemote` handler）、`electron/src/preload/index.ts`、`renderer/src/ipc/types.d.ts`、`electron/src/main/ipc/index.ts`（装配端口）
- Test: Create `electron/tests/hub/remote-session-open.test.ts`；Modify `electron/tests/im/session-create-remote.test.ts`（新建，走真实库）

**Interfaces:**
- Consumes: Task B1 的 `SESSION_RPC.open` / `SessionOpenReq` / `SessionOpenRes`
- Produces:
  - `export function expandMembersPayload(workspaceId: string, instanceIds: string[], leaderInstanceId: string, ports: { getMemberByInstanceId(instanceId: string): { agentName: string } | null }): { members: Array<{ name: string; isLeader: boolean }> }`——每个 id 必须解析到成员、`leaderInstanceId` 必须在 `instanceIds` 里，否则抛人话；1..8 人
  - `export interface CreateRemoteSessionInput { workspaceId: string; title?: string | undefined; target: CollabTarget; nodeId: string; groupId: string }`
  - `export async function createRemoteSession(input: CreateRemoteSessionInput, ports: CreateRemoteOpenPorts): Promise<SessionRow>`；`CreateRemoteOpenPorts { status(): { state: string; hubProtoVer: string | null; clientProtoVer?: string; nodeId: string | null }; listGroups(): Promise<HubGroupListResult>; mirrorRegistry(workspaceName?: string): MirrorRegistryRow[]; workspaceById(workspaceId: string): { id: string; name: string } | null; identityOfInstance(instanceId: string): { slug: string; name: string } | null; getMemberByInstanceId(instanceId: string): { agentName: string } | null; getTeamSnapshot(workspaceId: string, teamId: string): { name: string; members: Array<{ agentName: string; isLeader: boolean }> } | null; hubRequest<T>(method: string, payload: unknown, timeoutMs?: number): Promise<T>; insertSession(input: { workspaceId: string; title: string; kind: 'chat'; titleAuto: boolean }): SessionRow; insertRemoteBinding(input: { sessionId: string; origin: 'direct'; nodeId: string; groupId: string; workspaceName: string; remoteSessionId: string }): RemoteBindingRow; updateRemoteBinding(sessionId: string, patch: RemoteBindingPatch): void; touchSessionLastMessage(sessionId: string): void; broadcastSessionListChanged(): void; protocolVersion(): string; controlForwardTimeoutMs(): number }`
  - `export function checkRemoteOpenPreconditions(args: { workspace: { id; name } | null; status: { state: string; hubProtoVer: string | null; clientProtoVer?: string; nodeId: string | null }; protocolVersion: string; group: { groupId: string; mode?: string; leaderNodeId: string; members: Array<{ nodeId: string; online: boolean; protoVer?: string; allowsView?: boolean }> } | undefined; nodeId: string; mirroredNodeIds: string[] }): string | null`——返回第一条不满足的人话（「工作空间不存在」「hub 未连接」「当前版本不支持在远端节点上新建会话，请升级」「hub 版本过低」「所选工作组不存在或你不是组长」「所选节点不在线」「所选节点版本过低，请升级」「所选节点已关闭本组查看」「所选节点尚未镜像工作空间「X」」），全满足 `null`
  - IPC `session:createRemote(workspaceId: string, title: string | undefined, target: CollabTarget, nodeId: string, groupId: string): Promise<SessionSummary>`；`broadcastSessionListChanged` = 既有会话列表变更广播（找 `session:listChanged` 的发送处照做）

- [x] **Step 1: 写失败的测试**
  - `expandMembersPayload`：「两个成员一个队长 → `{ members: [{name:'甲', isLeader:true},{name:'乙', isLeader:false}] }`」；「队长不在 ids 里 → 抛『主 agent 必须是所选成员之一』」；「成员不存在 → 抛含该 id 的错误」；「9 人 → 抛」。
  - `checkRemoteOpenPreconditions`：九条人话各一条反例 + 全满足 `null`。
  - `createRemoteSession`（端口全用内存替身；`hubRequest` 用 `vi.fn` 回 `{ session: { sessionId: 'rs-1', title: '新会话', agents: [] } }`）：
    - 「三类目标翻译：`{type:'agent', instanceId:'m-1'}` → payload.target `{ agentSlug: 'general-assistant' }`；`{type:'team', teamId:'t-1'}` → `{ team: { members: [...] } }`（与 `expandTeamPayload` 同形）；`{type:'members', instanceIds:['m-1','m-2'], leaderInstanceId:'m-2'}` → `{ team: {...} }`」
    - 「请求载荷 = `{ groupId, targetNodeId, workspaceName, target, title }`（无标题时不带 `title` 键）；超时 = `controlForwardTimeoutMs() + 60_000`」
    - 「成功：`insertSession({ title: '新会话', kind:'chat', titleAuto:true })`（无标题）/ `({ title:'投标', titleAuto:false })`（有标题）→ `insertRemoteBinding({ origin:'direct', remoteSessionId:'rs-1', … })` → `updateRemoteBinding(sessionId, { agentsJson: JSON(res.session.agents) })` → `touchSessionLastMessage` → `broadcastSessionListChanged`；返回会话行」
    - 「`hubRequest` reject → 抛原话、`insertSession` / `insertRemoteBinding` 零调用」；「复核不通过 → 抛人话、`hubRequest` 零调用」
  - `session-create-remote.test.ts`（真实库 + 生产端口，`hubRequest` 替身）：「落库形状：`sessions` 行 `kind='chat'`、无成员、`session_type` NULL、`title_auto=1`；`session_remote_bindings` 行 `origin='direct'`、`remote_session_id='rs-1'`、`agents_json` 非空」。
- [x] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/hub/remote-session-open.test.ts tests/im/session-create-remote.test.ts`
Expected: FAIL（模块不存在）

- [x] **Step 3: 实现**——`identityOfInstance` 今天是 `session-server-ports.ts:120` 的私有函数：把它移到零依赖叶子 `electron/src/main/storage/sessions/member-identity.ts`（`export function identityOfInstance(instanceId: string): { slug: string; name: string } | null`，SQL 原样搬），两处引用；`createRemoteSession` 的顺序：复核 → 翻译 → `hubRequest` → 落库；`session.ipc.handlers.ts` 注册 handler，装配在 `ipc/index.ts`（与 `setRemoteSessionHooks` 同处）。**删除 direct 会话时尽力 stop**：`im/session-ops.ts` 的删除路径在既有 `stopSessionStreams` 之后、若 `getRemoteBinding(sessionId)` 非 null 且 `!gone` → `void remoteSessionEngine().stop(sessionId).catch(() => undefined)`（不等待）。
- [x] **Step 4: 跑测试确认通过**

Run: 同 Step 2 加 `tests/hub/session-server-ports.test.ts`
Expected: PASS

- [x] **Step 5: 提交** `git commit -m "feat(hub): session:createRemote——发起器「运行在」的主进程入口：复核、目标翻译、session.open、本地建会话与 direct 绑定"`

### Task C2: 子节点 `session.open` 应答器

**Files:**
- Modify: `electron/src/main/hub/session-server.ts`（`SessionServerPorts` + `open` 分支）、`electron/src/main/hub/session-server-ports.ts`（`RemoteSessionChildDeps` 与生产端口）
- Test: `electron/tests/hub/session-server.test.ts`、`electron/tests/hub/session-server-ports.test.ts`

**Interfaces:**
- Consumes: Task B1 的 `SessionOpenReq` / `SessionOpenRes`；Task C1 的 `identityOfInstance` 新位置（若用到）
- Produces: `SessionServerPorts` 增 `workspaceIdByName(name: string): string | null`、`resolveAgentBySlug(workspaceId: string, agentSlug: string): string | null`、`resolveAgentByName(workspaceId: string, agentName: string): string | null`、`createChatSession(input: { workspaceId: string; title: string | null; target: CollabTarget }): SessionRow`、`registerOwner(input: { sessionId: string; ownerNodeId: string; groupId: string }): void`；`handleSessionRequest` 对 `SESSION_RPC.open` 的处理次序：形状校验（常量上限、`members` 1..8 恰一队长）→ `acceptTasks()` 假 → `forbidden`「该节点未开启「接受任务委派」」→ `allowGroupView()` 假 → `forbidden`「该节点关闭了「允许本组查看」，无法在其上新建远端会话」→ 工作空间 → 目标 → 建会话 → 登记所有者 → `{ ok: true, payload: { session: { sessionId, title, agents: ports.sessionAgents(sessionId) } } }`

- [x] **Step 1: 写失败的测试**（`session-server.test.ts` 的既有端口夹具上加端口）：
  - 「合法 `{ agentSlug:'general-assistant' }` → `createChatSession` 被调（`{ title: null }`→`null`、`{ title:'投标' }`→原样）、`registerOwner({ sessionId, ownerNodeId: fromNodeId, groupId })`、应答 `session.agents` = 端口返回值」
  - 「`{ team: { members:[{name:'甲',isLeader:true},{name:'乙',isLeader:false}] } }` → `createChatSession` 收到 `{ type:'members', instanceIds:[…], leaderInstanceId: 甲的实例 }`」
  - 「工作空间不存在 → `not_found`「工作空间「X」不存在」、零建会话」；「slug 解析不到 → `not_found`「智能体「X」不可用」」；「成员名解析不到 → `not_found`」；「两个队长 / 零队长 → `bad_request`」
  - 「`acceptTasks` 假 → `forbidden`」；「`allowGroupView` 假 → `forbidden` 且零建会话」
  - 「`title` 201 字符 / `workspaceName` 256 字符 / `members` 9 人 → `bad_request`」（上限按码元计、与 hub `boundedStr` 同口径——执行期订正：计划原稿写「字节」是控制者笔误，按字节的实现被 C2 评审判 Important、修复轮改回码元并补中文边界用例）
  - `session-server-ports.test.ts`：「`loadRemoteSessionChildDeps` 后新端口可用；未加载时调 `createChatSession` 抛『远端会话子节点依赖未加载』」；「`session-server-ports.ts` 与 `session-server.ts` 不静态 import `im/session-ops` / `hub/delegation-ports` / `workspace/*`」（源码读取型断言）。
- [x] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/hub/session-server.test.ts tests/hub/session-server-ports.test.ts`
Expected: FAIL

- [x] **Step 3: 实现**——`RemoteSessionChildDeps` 增 `createCollabSession`（动态 `import('../im/session-ops')`）、`resolveAgentInstanceProduct` / `resolveAgentInstanceByNameProduct`（动态 `import('./delegation-ports')`）、`listWorkspaces`（动态 `import('../workspace/crud')`，路径按 `hub/index.ts:237` 现用 import 为准）；`loadRemoteSessionChildDeps` 的串行 `await import` 链里追加这三段（保持串行，头注 :84-87 的原因）；`registerOwner` 端口直接用已静态 import 的 `upsertRemoteOwner`。
- [x] **Step 4: 跑测试确认通过 + 导入环锁**

Run: 同 Step 2 加 `tests/scripts/import-cycle-lock.test.ts tests/hub/remote-session-loopback.test.ts`
Expected: PASS（导入环基线不变）

- [x] **Step 5: 提交** `git commit -m "feat(hub): 子节点 session.open 应答器——开关 / 同名工作空间 / 目标解析 / 建会话 / 登记所有者；重依赖经 RemoteSessionChildDeps 预加载"`

### Task C3: 发起器「运行在」（renderer）

**Files:**
- Create: `renderer/src/components/im/RunOnPicker.tsx`、`renderer/src/lib/use-run-on-candidates.ts`
- Modify: `renderer/src/components/im/SessionLauncher.tsx`、`renderer/src/stores/session.store.ts`、`renderer/src/ipc/types.d.ts`（若 C1 未加 store 用到的类型）
- Test: Create `renderer/src/components/im/RunOnPicker.test.tsx`、`renderer/src/lib/use-run-on-candidates.test.ts`；Modify `renderer/src/components/im/SessionLauncher.test.tsx`、`renderer/src/stores/session.store.test.ts`

**Interfaces:**
- Consumes: `ipc.hub.groupList()`、`lib/hub-snapshot.ts` 的 `groupListWithTimeout()`、`ipc.hub.mirrorRegistry({ workspaceName })`、`ipc.hub.getStatus()`、Task C1 的 `ipc.session.createRemote`
- Produces:
  - `export interface RunOnCandidate { nodeId: string; groupId: string; nodeName: string }`
  - `export function filterRunOnCandidates(args: { workspaceName: string; groups: HubGroupListResult | null; mirrors: HubMirrorRegistryRow[]; status: HubStatus | null; selfNodeId: string | null }): RunOnCandidate[]`（纯函数：`clientProtoVer` / `hubProtoVer` 任一 < 1.16 或缺失 → `[]`；组 `mode !== 'peer'` ∧ `leaderNodeId === selfNodeId`；成员 `online` ∧ `protoVer ≥ 1.16` ∧ `allowsView !== false` ∧ 镜像登记里 `(targetNodeId, workspaceName)` 命中；按 `nodeName` 排序）
  - `export function useRunOnCandidates(workspaceId: string | null, workspaceName: string | null): { candidates: RunOnCandidate[]; loaded: boolean }`（挂载与 `workspaceName` 变化时拉三份数据，先渲染空数组；短超时沿用 `groupListWithTimeout`）
  - `RunOnPicker` props：`{ candidates: RunOnCandidate[]; workspaceName: string; value: RunOnCandidate | null; onChange(value: RunOnCandidate | null): void; disabled?: boolean }`；testid `launcher-run-on`（按钮）、`launcher-run-on-menu`、`launcher-run-on-hint`；定值照设计稿 §5.1（步 1 设计 §9 的 9 / 10 / 11）
  - store action `createRemoteSession(workspaceId: string, title: string | undefined, target: CollabTarget, nodeId: string, groupId: string): Promise<boolean>`（与 `createCollabSession` 同形：`ipc.session.createRemote` → `activateNewSession` → `selectSession` → 归组 → `revealSessionId`）

- [x] **Step 1: 写失败的测试**
  - `filterRunOnCandidates`：「版本不足 → `[]`」；「非本机组长的组 / 平行组 → 不列」；「离线 / `protoVer` 1.15 / `allowsView:false` / 未镜像 → 各不列」；「全满足 → 按名字排序」。
  - `RunOnPicker`：「默认按钮文案『运行在：本机』、`data-testid="launcher-run-on"`；点击展开菜单：首项「本机」带 ✓、分组头「子节点 · 已镜像「投标项目部」」、候选两项；选「办公机」→ `onChange({ nodeId, groupId, nodeName:'办公机' })`、按钮进入选中态、出现提示行「将在 办公机 的「投标项目部」上运行 · 使用该节点的模型与文件」；再选「本机」→ `onChange(null)`、提示行消失」；「候选为空 → 菜单只有「本机」、无分组头」。
  - `SessionLauncher`：「create 模式渲染 `launcher-run-on`，switch 模式不渲染」；「关闭后重开 → 回到「本机」（默认重置）」；「选了节点后提交 → `createRemoteSession(workspaceId, title, target, nodeId, groupId)` 被调、`createCollabSession` 零调用；失败 → 错误行显示 store 的 error、面板不关」。
  - store：「`createRemoteSession` 成功路径与 `createCollabSession` 一致（`revealSessionId`、归组）；失败 `set({ error })` 回 `false`」。
- [x] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/RunOnPicker.test.tsx src/lib/use-run-on-candidates.test.ts src/components/im/SessionLauncher.test.tsx src/stores/session.store.test.ts`
Expected: FAIL

- [x] **Step 3: 实现**——过滤条改造成 `[Segmented + 原右侧元素]` 左组 + `RunOnPicker`（`ml-auto`）——原右侧三态元素改成紧跟 `Segmented`（`gap-2`），不再 `justify-between`；提示行插在过滤条与列表之间；`isSwitch` 不渲染 `RunOnPicker` 与提示行；`open` 由 false 变 true 时重置 `runOn` 为 null；提交分支：`runOn !== null` → `createRemoteSession(...)`。
- [x] **Step 4: 跑测试确认通过**

Run: 同 Step 2
Expected: PASS

- [x] **Step 5: 提交** `git commit -m "feat(renderer): 发起器「运行在」——候选节点选择、提示行与远端新建提交（定值照预览 2026-12-30-remote-session-run-on）"`

---

# Part D · 文档、门禁与验收（控制者）

### Task D1: 文档回填与全量门禁

- [x] 两份设计稿就地加注（步 1 设计 §7.8 / §7.9 / §10「已实施，见 2026-12-30 设计稿」）；`AGENTS.md`（项目概述一条、架构关键点「远端会话」条补 hub 两源授权 / 会话键转发 / direct 绑定、常见陷阱两行：「代答粒度在三道白名单处被丢」「hub 的查看开关是内存态」）、`CHANGELOG.md`；消费面矩阵 `.omo/feature-matrices/2026-12-30-remote-session-step2-step3.md`。
- [x] 全量门禁：studio `npx pnpm@9.0.0 build` → `cd electron && node scripts/test.mjs` → `cd renderer && npx pnpm@9.0.0 vitest run` → `typecheck` → `lint` → 改动测试文件手工 eslint → 导入环锁；hub `build` / `typecheck` / `lint` / `test`。真实库 `immutable` 只读核对前后一致。
- [x] 回填设计稿 §12「实施记录」与计划文末「执行期核对」。

### Task D2: 双节点真机验收（`momo-acceptance`，GLM-5.4）

- [x] hub 0.7.9 本地构建起独立实例（`MOMO_HUB_PORT=18787`，数据目录在 RUN 下）；两个隔离 studio 实例（发起方 A / 执行方 B，同名工作空间 `QA-S23-WS`，mock 模型）；lf 组 + 镜像登记（经既有镜像 IPC 或直接写 `workspace_mirror_registry` 夹具行——记明口径）。
- [x] 测试点（设计稿 §8 末段）：发起器候选与提示行（明暗截图）；直接新建 → 首条消息 → 回合 → 思考 / 工具 / 回复落主节点；授权卡到主节点 → 选「本工作空间」→ 子节点 `kv_store` 落工作空间级 grant → 同类操作不再弹卡；提问卡 → 回答 → 继续；主节点离线期间的请求上线后补达；子节点重连后补答；任务结束后接着聊的会话走通；委派会话不受影响；时钟差代理冒烟；候选为空 / 对端关组查看 / 对端版本 1.15 三条负向。
- [x] 报告 `.omo/qa-reports/2026-12-30-remote-session-step2-step3/report.md`；矩阵 W5 回填；收尾停净、负责人环境（8787 / 9222 / 9223 / 5173）不动。

---

## 执行期核对

（2026-12-30 回填；逐条裁定与每轮评审结果见台账 `.superpowers/sdd/2026-12-30-remote-session-step2-step3/progress.md` 与设计稿附录 B / §12。）

**任务与提交**：A1 `c68fdde` + 控制者补丁 `ee3c7da`；A2 `3abcebd` + 修复轮 `94e873e` + `8472e54`；B1 `f6fbfabd` + `3027b87a` / `c5ee4e24`；B2 `d7bf2507`；B3 `b25f206c` + 小修 `c4c0a43a`；B4 `5ebbad6d` + 修复轮 `3a6e492c` / `7cfe21cb`；C1 `336e6ad0` + 修复轮 `3e661d53`；C2 `de26b288` + 修复轮 `b8696242`；C3 `1f7b80cd` + 修复轮 `7549e194`；跨文件 Minor 清扫波 `0e298e38` + `b0855922`；D1 文档回填（本提交）。三次撞「5 小时使用上限」中断（B4 与 A2 修复轮、C2、B4 复审），现场核对后续做、无半成品丢失。

**与计划的出入**（设计附录 B）：E3 上限按码元（本计划 :97 / :306 的「字节」是笔误，已就地改准）；E4 会话键两个端口做成可选成员、生产实现单点 `wireSessionKeyBridgePorts`、由 B4 在 `hub/index.ts` 展开（B3 与 B4 之间生产上会话键路径静默——合入前 B4 必到）；E5 删除 direct 会话的「尽力 stop」改有界等待 5 秒后再删、只对 direct 绑定（任务书的「不等待」在生产里恒不生效）+ `session:createRemote` 本地四步写入单事务；E7 发起器 store action 加第 6 参 `localGroupId`（任务书签名的缺陷：第 5 参是 hub 组 id）；E8 `RUN_ON_REQUIRED_MINOR` 补主进程同值锁；E9 `fromNodeId` fail-closed、建会与登记不做事务补偿；E10 / E11 重连对账阶段四与子节点 `session.intervene` 首发 / 重发补自身版本预检（D6 不变量；B4 修复轮 2）；E12 `answeredBy` 恢复必填（任务书写成可选是笔误）；E14 `SESSION_INTERVENTIONS_REQUIRED_MINOR` 新常量、`SESSION_OPEN_REQUIRED_MINOR` 留在 `remote-session-open.ts`。

**评审结果**：A1 Approved；A2 Needs fixes → 修复轮 1 全部 ADDRESSED；B1 / B2 Approved；B3 Approved（12 Minor，11 条补做）；B4 Needs fixes → 两轮全部 ADDRESSED；C1 Needs fixes（1 Critical / 2 Important）→ 全部 ADDRESSED；C2 Needs fixes（1 Important）→ 全部 ADDRESSED；C3 Needs fixes（2 Important）→ 全部 ADDRESSED；Minor 清扫波 Approved。

**门禁**（设计稿 §12.3）：studio 在 `7549e194` 上 build / typecheck / lint 0、electron 884 文件 / 11286 用例零失败（24 跳过）、renderer 343 文件 / 5838 用例全绿、导入环锁 18/18、真实库只读核对一致；hub 在 `8472e54` 上 build / typecheck / lint / test 0、25 文件 / 528 用例全绿。

**D2 双节点真机验收**（2026-12-31，`momo-acceptance`，隔离实例 A / B + hub 18787〔hub 仓 `packages/hub/dist`〕+ mock + 代理 + 协议包装置换；组经 IPC `hub.enroll` + `group.create` / `invite` / `join`，镜像登记 = 直接写 A 隔离库夹具行）：**pass 8 / fail 4 / blocked 0 / n-a 1（总 13）**；pass：T0、N1、S2、S5、S6、S8、S9、N2；fail：S1（D1）、S3 / S4 / S7（D2）；n-a：N3。缺陷：**D1 P1**「运行在」候选恒空——`hub:mirrorRegistry` 的主进程 handler 返回数组、preload 与 `types.d.ts` 声明成 `{ mirrors }`、hook 读 `.mirrors` 的 TypeError 被 `.catch` 吞成 `[]`（mock 按类型声明造形，所以单测全绿；任务评审与终审 R3b 都信了类型声明）；**D2 P1** = 终审 R2 C1（代答在执行节点不消费）；**D3 P2** = R3a I2（不重配 leader 池）；**D4 P2** = R3a I1（不广播会话列表）；D5 P3 补答复答者记 `remote:hub`；D6 P3（main 既有、范围外）周期芯片可访问名是裸 JSON。报告 `.omo/qa-reports/2026-12-30-remote-session-step2-step3/report.md`（gitignored）。定点复验（R-D1–R-D5 + 菜单目视 + 回归冒烟）：〔见设计稿 §12.8〕。

**整分支终审**（2026-12-31，glm-5.4，按领域切四路——R1 hub 仓 / R2 studio 步 2 主进程 / R3a studio 步 3 主进程 / R3b 渲染层 + 文档）：合计 **1 Critical / 5 Important**——R1 I1 `session.intervene` 缺所有者侧版本门（混合版本窗口静默吞请求）；R2 C1 代答在执行节点不消费、I1 会话键端口装配无锁；R3a I1 子节点建会不广播列表、I2 不重配 leader 作用域；R3b I1 菜单被面板裁切。文档事实核对全部通过。修复波：hub `8b6675d` + `ccdf435`；studio `42d9cb55` … `53db8fb5` + 微收尾 `e064613d` / `5daecbcc`（〔最终门禁数字见设计稿 §12.7〕）。裁定全表见设计稿附录 B（E1–E22）与台账。
