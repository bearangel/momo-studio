# Agent 唤醒可靠性修复（2026-12-10）设计

> 状态：**已实施（2026-12-10，分支 `fix/agent-wake-reliability`）。单元 / 集成门禁全绿：typecheck / lint 零错；electron 757 文件 / 8424 用例（755 文件 / 8414 用例通过，2 文件 / 10 用例为平台条件跳过；两个 fork 级用例重建 `electron/dist` 后实跑未 skip）；renderer 296 文件 / 4720 用例全绿。Windows 真机复验（慢 MCP 握手 + 面板答复唤醒 + 回归）待负责人执行。**
> 取舍一句话：**「启动握手不该被 MCP 发现拖死；人工答复不该被塞进一个正在结束的回合。」**
> 消费面矩阵：`.omo/feature-matrices/2026-12-10-runtime-boot-mcp-budget.md`、`.omo/feature-matrices/2026-12-10-human-answer-wake.md`（均 gitignored）。
> 证据来源：Windows 生产数据 `~/Desktop/momo-studio-调试`（alpha.94，`main.log` + `state.db` 副本，只读分析；时间均为该机本地时间）。

## 1. 意图

正式用户在 Windows 上报告两个现象。两者都表现为「agent 没有开口」，但根因完全不同；一次电脑重启让第一个现象暂时消失，恰好暴露了它的触发条件是环境、缺陷是代码。

### 1.1 现象一：重启 App 后发消息，runtime 启动握手超时

重启 App、创建协作会话、发送 `hello` 后报：

```
runtime 启动握手超时（30s 内未收到 runtime-ready 信号），子进程已终止，本次派发中止
```

会话 `hello`（`ad361cd0-e1ff-4a05-8295-6763bce4e221`）只有 17:02:13 的一条用户消息，零 agent 回复。日志里的关键时间线：

- 16:50:54.887 为 dape-assistant（`645630da…`）预热 spawn；
- 16:51:24.905 父进程 30s 握手超时并 kill；
- 16:51:25.477 主进程才打印「远程 MCP jt-dap 已连接」——**比 kill 晚 0.6 秒**。

代码结构把两个 30s 叠在了一起：父进程握手限时 30s，子进程 boot 里又要 `await discoverMcpTools`（每个 MCP 单请求也是 30s），发现完之后才发 `runtime-ready`。只要任一 MCP 慢到接近 30s，握手必超时，不是偶发。那一轮启动里带 MCP 的 agent（jt-dap / codegraph）都超时，没 MCP 的 8 个都正常。

**为什么重启电脑后消失**：重启后 MCP 响应回到秒级，boot 重新落进 30s 内。触发条件（MCP 慢）是环境，缺陷（30s 预算里塞了 30s 的发现）是代码；下次 MCP 再慢会原样复现，所以仍要修。

### 1.2 现象二：面板选择后 agent 不回复，需要用户再发一条

会话 `S01001285研发任务衍生任务--通过Agent完成所有语义治理`（`2858c089…`）：

- 16:33:47 用户批准 tool_gate；agent 的回合还在跑（16:32:21 开始，16:33:53 结束）；
- 答复经 `deliverHumanAnswer → routeUserChat`，因有在跑回合走 `steer`，进入子进程的 `pendingSteers`；
- 子进程只在**下一轮 LLM 请求前** drain（`runtime-entry.ts:1853`）；那个回合当时已在最后一段正文（16:33:52 的内容正好是「批准后系统会自动唤醒我」），没有下一轮，16:33:53 回合正常结束，答复从未进入上下文；
- 全库查不到任何 `steer` 事件；直到 16:34:09 用户发「我批准了，继续任务」才开新回合。

会话 `B00864519 …`（`7d61b7ff…`）同样：16:11:16 选择 `merge`，agent 回合 16:11:17 结束（比答复晚 1 秒），16:11:34 用户发「任务继续」才继续。而 16:13:16 那次正常，是因为当时 runtime 已结束、走的是新回合路径。

这个问题不是环境造成的，是 `steer` 与「回合收尾」的竞态；重启电脑不会消失。

## 2. 现状（改之前的事实）

### 2.1 启动握手

| 事实 | 位置 |
|---|---|
| 父进程 `spawnForAgent` 在 fork 后等 `runtime-ready`，默认超时 30s；超时 kill + 中文错误 | `electron/src/main/agent/runtime-spawner.ts:68`、`:96-130`、`:297` |
| 子进程 boot 的 `buildRuntimeContext` 会 `await discoverMcpTools(config)`，之后才注册 task-config 监听器并发 `runtime-ready` | `electron/src/main/agent/runtime-entry.ts:889`、`:676-704` |
| 启动发现逐 server 串行，单请求超时 30s；失败经 `reportDiscoveryFailure` 登记 + 上报 `mcp-discovery-failed` | `electron/src/main/agent/mcp-bridge.ts:16`、`:102-124`、`:171-189` |
| 回合起点已有补发现：`refreshFailedMcpDiscovery` 在每回合 `applyCycleCtxFromTaskConfig` 之后、浅拷贝之前重试到期的失败 server，首次失败立即到期 | `runtime-entry.ts:2935`、`:774-818`；`mcp-bridge.ts:233` |
| 主进程按 `mcp:listTools` 惰性启动连接池：`ensureMcpStarted` → `getOrStartMcp` → `listMcpTools` | `runtime-spawner.ts:514-523`、`:245-249` |
| 所有 runtime 拉起共用 `runtime-registry.ts:211` 的 `spawnForAgent` 闭包（预热 / 路由 / 执行器 / 断点续跑 / 团队作用域） | `runtime-registry.ts:207-235` |

结论：父进程的 30s 覆盖「子进程启动 + 沙箱 + 技能注册 + 启动期 MCP 发现（最多 N×30s）」。只要任一 MCP 慢，就会先被父进程杀掉；子进程自己即使按 30s 超时放弃，也仍会晚于父进程的 30s（它还有启动开销）。

### 2.2 人工答复

| 事实 | 位置 |
|---|---|
| `answerHuman`：tryAnswer 落 answered → question/manual_action 先 `resumeFromWaiting` → 调注入回调；tool_gate 先问沙箱回调，未消费才注入 | `electron/src/main/task/lifecycle-runs.ts:976-1052` |
| 注入回调 `deliverHumanAnswer`：插 `human_answer` 行 + push，然后 `router.routeUserChat` | `electron/src/main/task/human-answer-inject.ts:44-69` |
| `routeUserChat` 在有在跑回合时走 `dispatchClaimingLane` → `runner.steer(streamSessionId, body)`；无回合才派发新回合 | `electron/src/main/agent/router-service.ts:623-696`、`:713-798` |
| `steer` 只是 `child.send`，发出即 true；没有送达确认 | `electron/src/main/agent/agent-runner.ts:1224-1250` |
| 子进程把 steer 推进 `pendingSteers`，只在下一轮 LLM 请求前 drain；「最后一轮自然结束后未消费的补充保留在会话历史，下轮对话可见，不重派发」 | `electron/src/main/agent/runtime-entry.ts:1603-1610`、`:1853-1966` |
| 回执有「已读确认 + 空闲边沿重投」（D19）；人工答复没有对应机制 | `electron/src/main/agent/receipt-delivery.ts:527-537`；`router-service.ts:2955-2996` |
| 2026-11-26 设计 AL-R42 已把 `human_answer` 行按用户轮处理（后续回合历史可见），但「回合收尾时被 steer 的答复」并没有被后续回合看见 | `docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md` §6.3 / AL-R42 |

结论：人工答复的预期语义是「唤醒 agent 继续」（工具描述也这么写），但投递复用了用户消息的 `steer` 分流；当答复恰好在回合收尾的最后几秒到达时，steer 进入一个不会再有下一轮 LLM 请求的回合，答复丢失，空闲边沿也没有任何补偿。

## 3. 目标、非目标、反目标

**目标**

- G1 启动握手不再因为 MCP 发现慢而失败：boot 的发现有一个小于父进程预算的独立预算；超时 / 跳过的 server 按既有失败登记，在首回合起点重试。
- G2 人工答复（question / manual_action / tool_gate 未消费）在目标 agent 忙时不再 steer 进正在结束的回合；排队到回合结束的空闲边沿自动叫起新回合。
- G3 可诊断：入队 / 让位 / 叫起 / 清除各有一条结构化 info 日志；MCP 预算跳过沿用既有 `mcp-discovery-failed` 上报。
- G4 既有语义不回归：用户消息的 steer 分流、回执的已读确认与重投、周期注入的 `user_note`、任务 / run 状态机、面板 / 思路流 / 消息行形状全部不变。

**非目标**

- 让 MCP 在回合**中途**出现或消失（12-09 设计的 R12 仍成立）。
- 为慢 MCP 做无限等待 / 重试风暴；30s 以上仍失败按既有退避。
- 把人工答复持久化到数据库、做跨重启补投（见 §9 已知限制）。
- 改 `answerHuman` 的 live / `resumeFromWaiting` / 插件总闸判定。
- 改周期注入路径（有未闭合周期的会话仍走既有 `routeUserChat`，见 B2 / §9）。

**反目标**

- 把父进程握手超时无条件放大到几分钟来「盖住」慢 MCP。
- 让就绪信号先于 task-config 监听器注册（会复活 2026-11 的 P0 静默丢回合）。
- 让人工答复在目标 agent 忙时也无条件开第二个并行回合（撕裂车道）。
- 在空闲边沿把已由新回合历史看到过的答复再投一次（重复执行）。

## 4. 约束

- TypeScript strict；注释与文档中文。
- `mcp-bridge.ts` 是子进程侧叶子模块，只依赖 `node:crypto` 与类型；不得 import `runtime-entry`。
- 父进程 `runtime-spawner.ts` 不感知 MCP 细节，只持有预算余量常量。
- 人工答复的 `human_answer` 行仍是单一真相源；不新增表 / 迁移 / IPC 通道，不改 renderer。
- 写路径红线不涉及：不改任务 / run / human_requests 的 status 写入；`answerHuman` 的 live / resume 判定保持。
- 回归锁保真度：IPC / 时间 / DB 边界可 mock，业务逻辑全真（`momo-test-rules`）。
- 既有测试的语义锁要随行为更新：`human-answer-inject.test.ts`、`lifecycle-runs-human.test.ts` 的 router mock 从 `routeUserChat` 改为 `routeHumanAnswer`，其余断言不变。

## 5. 裁定（设计者裁定，负责人可在审阅时否决）

### 5.1 启动握手 / MCP 发现预算

| 编号 | 裁定 |
|---|---|
| A1 | 启动期 MCP 发现加**独立预算**：单 server 10s、总预算 20s。预算只包住 `discoverMcpTools` 本身，不含子进程启动 / 技能注册 / 工具装配。 |
| A2 | 预算按 `config.mcpNames` 串行消耗（保持今天的顺序与主进程压力）；当前 server 的请求超时取 `min(10s, 剩余总预算)`；剩余 ≤ 0 时不再发请求，直接按失败登记并跳过。 |
| A3 | 预算超时 / 跳过的 server 走 `reportDiscoveryFailure`（与启动失败同一条登记路径）：stderr 一行 + `mcp-discovery-failed`，首次失败立即到期；首回合起点的 `refreshFailedMcpDiscovery` 会立即重试。 |
| A4 | **回合起点重试与工具调用保持 30s**：`retryFailedMcpDiscovery` / `requestMcpCall` 不传预算；预算只在 boot。 |
| A5 | 父进程 `RUNTIME_READY_TIMEOUT_MS` 30s → **60s**。理由是 boot 的最坏预算 = 子进程启动 / 沙箱（Windows 无快照时最多约 10-12s）+ 发现 20s + 工具装配；60s 给出约 30s 余量。`SpawnOpts.readyTimeoutMs` 测试注入面不变。 |
| A6 | 预算判定用 `Date.now()`（墙钟，与请求超时的 `setTimeout` 同源）；退避仍用 `nowMs()`（可注入时钟）。测试用小的真实超时（如 20ms），不依赖真实 10s。 |
| A7 | 错误文本：单请求超时沿用 `MCP <name> 工具发现超时（<N>s）`；预算用尽跳过的新文本为 `MCP <name> 启动期发现预算已用尽（将在回合起点重试）`。`mcp-discovery-failed` 消息形状（`serverName` / `error`）不变。 |
| A8 | 不改主进程 `mcp:listTools` handler、连接池、`getOrStartMcp`、MCP 启停 / 插件守卫、UI 错误气泡；本次只改子进程发现预算与父进程超时常量。 |
| A9 | 加一条关系锁：`RUNTIME_READY_TIMEOUT_MS >= BOOT_MCP_DISCOVERY_TOTAL_MS + 30_000`（60s ≥ 50s），防止后人把父超时降回 30s。常量导出供测试读取。 |

### 5.2 人工答复投递队列

| 编号 | 裁定 |
|---|---|
| B1 | 新增 `RouterService.routeHumanAnswer({sessionId, assignmentId, body, streamSessionId?})`。`deliverHumanAnswer` 改为调用它；行落库 + `pushSessionMessage` 的顺序与形状不变。 |
| B2 | 有未闭合周期的会话（`hasOpenCycle(...).open`）继续走既有 `routeUserChat`（8s 合批 / `user_note` 等待批注入）——本次不改周期路径；残留竞态见 §9。 |
| B3 | 非周期会话：目标 agent 有在跑顶层回合（`getLaneOf(sessionId, assignmentId) !== null`）或有在途占道（`hasLaneClaim(...)`）→ **不 steer**，把答复放进 `pendingHumanAnswers` 队列；否则立即 `routeUserChat` 开新回合（既有路径）。 |
| B4 | 队列按 `sessionId` 一份，住在 `router-service.ts` 的模块级 Map（与既有 `pendingCycleInjects` / `cycleInjectTimers` 同形态，不进 RouterService 实例）：每条 `{body, streamSessionId?, queuedAt, assignmentId}`。多条答复合并成一个新回合（`\n\n` 连接），回合流 id 取最后一条答复行的 `streamSessionId`。模块级形态让 `im/session-ops.ts` 的 `deleteSessionOp` 能像清周期注入队列一样清它，不引入 `session-ops → router-bootstrap` 的静态环。 |
| B5 | 空闲边沿 `onPmIdle` 的 flush 顺序：leader 门 → 预算耗尽挂起 → `receiptDelivery.onLeaderIdle`（回执优先；它叫起了回合则本次让位）→ **flush 人工答复** → `forcedExit` 返回 → 周期闭合 / 提醒。flush 的返回值**只看结束会话本身是否被叫起**：兄弟会话的排队项被叫起不跳过结束会话的闭合 / 提醒（否则多会话下结束会话的周期闭合会被吞掉）。flush 叫起了结束会话即返回，本次不做周期闭合判定。**flush 的范围是「本 leader 名下所有有排队项的会话」**，不只是刚结束的那个会话：`AgentRunner.maybeFireIdle` 只在该 runner 全部活跃回合归零时触发，且只带最后结束回合的会话 id；同一 agent 在 A、B 两会话各有回合时，A 先结束不会产生 A 的空闲边沿，若只 flush 结束会话，A 的答复会滞留到 A 的下一次回合。空闲边沿时该 runner 已无任何回合，逐会话复核即可（B6 的忙判按会话做）。 |
| B6 | flush 某会话前复核：`hasLaneClaim(sessionId, assignmentId)` 在场（本会话该 agent 的在途派发）→ 丢弃该会话的排队项并记一条 info——在途回合的 task-config 发出后，它的清除块会处理这些答复（该回合历史已含答复行）。只有 `getLaneOf` 在场而没有 claim → **保留队列、跳过本次**（可能是另一作用域的同 agent 在跑回合，或陈旧条目）：那个回合启动于答复之前、历史里没有答复行，删掉就丢答复；保留到下一次空闲边沿再 flush。 |
| B7 | 新回合 task-config 发出后（`dispatchChatTask` 的 `await runner.executeTask(task)` 返回后）清掉本会话中 `queuedAt <= 该时刻` **且 `assignmentId === input.assignmentId`** 的排队项（这些答复行已在该新回合的历史里）；`queuedAt` 更晚的、或目标不是本回合 agent 的（如同一会话里其他成员的 kickoff）保留。 |
| B8 | `stopAll(sessionId)` 在步骤 ⓪ 清空本会话队列（与 `receiptDelivery.clear` 同级）；`deleteSessionOp` 清本会话队列（与既有 `clearPendingCycleInject` 同一位置）；`RouterService.stop()` 清空全部队列。`endCycle('timeout' / 'natural')` **不**清——答复是用户输入，周期闭合后仍要送达，除非用户急停 / 解散会话。 |
| B9 | `answerHuman` 的 `resumeFromWaiting` / live / 插件总闸判定不变；本次只改「未消费 / question / manual_action」的投递路径。 |
| B10 | 不改 IPC、数据库、renderer、`human_requests` 状态机、`human:changed` 推送形状。面板仍显示已答复；用户看到的是 agent 在空闲边沿开始回复。 |
| B11 | 日志：入队（`人工答复已排队（目标回合在跑）`）、让位（`人工答复排队项让位给并发新回合`）、叫起（`人工答复排队项叫起新回合`）、清除（`新回合已开启，清除更早的人工答复排队项`）各一条 info，带 `sessionId` / `assignmentId` / 条数。 |
| B12 | 应用退出 / 重启不持久化队列（§9 已知限制）；Router 未就绪窗口仍只落行（既有行为，§9）。 |

## 6. 做法

### 6.1 启动期 MCP 发现预算

文件：`electron/src/main/agent/mcp-bridge.ts`、`runtime-entry.ts`、`runtime-spawner.ts`。

1. `mcp-bridge.ts` 新增常量与类型：

```ts
/** 启动期发现预算（只在 boot 使用；回合起点重试 / 工具调用仍是 30s） */
export const BOOT_MCP_DISCOVERY_PER_SERVER_MS = 10_000;
export const BOOT_MCP_DISCOVERY_TOTAL_MS = 20_000;

export interface McpBootDiscoveryBudget {
  perServerMs: number;
  totalMs: number;
}
```

2. `requestMcpListTools(workspaceId, mcpName, timeoutMs = MCP_CALL_TIMEOUT_MS)`：超时定时器与错误文本用 `timeoutMs`。

3. `discoverMcpTools(config, budget?: McpBootDiscoveryBudget)`：

```ts
const startedAt = Date.now();
for (const mcpName of config.mcpNames) {
  let timeoutMs = MCP_CALL_TIMEOUT_MS;
  if (budget) {
    const remaining = budget.totalMs - (Date.now() - startedAt);
    if (remaining <= 0) {
      reportDiscoveryFailure(
        mcpName,
        new Error(`启动期发现预算已用尽（${budget.totalMs / 1000}s，将在回合起点重试）`),
      );
      continue;
    }
    timeoutMs = Math.min(budget.perServerMs, remaining);
  }
  try {
    const tools = await requestMcpListTools(config.workspaceId, mcpName, timeoutMs);
    defs.push(...toMcpToolDefs(mcpName, tools));
  } catch (err) {
    reportDiscoveryFailure(mcpName, err);
  }
}
```

- `retryFailedMcpDiscovery` 保持调用 `requestMcpListTools` 不传 timeout；工具调用不变。
- `runtime-entry.ts` 的 `buildRuntimeContext` 改为 `await discoverMcpTools(config, BOOT_MCP_DISCOVERY_BUDGET)`（常量对象在模块顶部）。
- `runtime-spawner.ts` 的 `RUNTIME_READY_TIMEOUT_MS` 改 60_000 并导出；注释改为「子进程 boot（启动 + 有界 MCP 发现 + 装配）远短于此值；发现预算见 mcp-bridge」。
- `runtime-spawner.ts` 的 30s 注释、`turn-abort-latch.ts:6` 的「最长 30 秒」描述（说的是回合起点重试，不受影响）保持。

### 6.2 人工答复投递队列

文件：`electron/src/main/agent/router-service.ts`、`task/human-answer-inject.ts`。

1. `router-service.ts` 模块级新增（与 `pendingCycleInjects` 同形态）：

```ts
export interface RouteHumanAnswerInput {
  sessionId: string;
  assignmentId: string;
  body: string;
  streamSessionId?: string;
}

interface PendingHumanAnswer {
  body: string;
  streamSessionId?: string;
  queuedAt: number;
  /** 目标队长实例 id：空闲边沿按它挑出本 leader 名下所有有排队项的会话 */
  assignmentId: string;
}

/** sessionId → 排队中的人工答复（模块级：deleteSessionOp / stop() 可直接清） */
const pendingHumanAnswers = new Map<string, PendingHumanAnswer[]>();

/** 会话解散时清（与 clearPendingCycleInject 同位置；导出给 im/session-ops） */
export function clearPendingHumanAnswers(sessionId: string): void {
  pendingHumanAnswers.delete(sessionId);
}

/** 测试钩子：只读快照 / 复位（与 __resetCycleInjectForTest 同形态） */
export function __pendingHumanAnswersForTest(): ReadonlyMap<string, readonly PendingHumanAnswer[]> { … }
export function __resetPendingHumanAnswersForTest(): void { pendingHumanAnswers.clear(); }
```

`RouterService` 新增方法：

```ts
async routeHumanAnswer(input: RouteHumanAnswerInput): Promise<void> {
  // B2：周期路径保持既有注入分流
  if (hasOpenCycle(input.sessionId).open) {
    await this.routeUserChat(input);
    return;
  }
  const busy =
    getLaneOf(input.sessionId, input.assignmentId) !== null ||
    hasLaneClaim(input.sessionId, input.assignmentId);
  if (!busy) {
    await this.routeUserChat(input);
    return;
  }
  const item: PendingHumanAnswer = {
    body: input.body,
    ...(input.streamSessionId !== undefined ? { streamSessionId: input.streamSessionId } : {}),
    queuedAt: Date.now(),
    assignmentId: input.assignmentId,
  };
  const cur = pendingHumanAnswers.get(input.sessionId);
  if (cur) cur.push(item);
  else pendingHumanAnswers.set(input.sessionId, [item]);
  logger.info('人工答复已排队（目标回合在跑）', {
    sessionId: input.sessionId,
    assignmentId: input.assignmentId,
    count: pendingHumanAnswers.get(input.sessionId)!.length,
  });
}
```

2. 空闲边沿 flush（`onPmIdle` 内、`receiptDelivery.onLeaderIdle` 之后、`if (forcedExit) return` 之前）：

```ts
if (this.flushPendingHumanAnswers(sessionId, assignmentId)) return;
```

flush 实现：

```ts
private flushPendingHumanAnswers(endingSessionId: string, assignmentId: string): boolean {
  // B5：同一 agent 可能在多个会话各有回合；空闲边沿时它的全部回合已归零，
  // 逐会话复核并叫起——不能只处理最后结束的那个会话。
  // 返回值只看结束会话本身是否被叫起：兄弟会话的叫起不跳过结束会话的闭合 / 提醒。
  let wokeEnding = false;
  for (const [sessionId, items] of [...pendingHumanAnswers]) {
    if (!items.some((i) => i.assignmentId === assignmentId)) continue;
    // B6：本会话该 agent 的在途派发 → 它的清除块会处理；另一作用域的在跑回合 / 陈旧条目 → 保留
    if (hasLaneClaim(sessionId, assignmentId)) {
      pendingHumanAnswers.delete(sessionId);
      logger.info('人工答复排队项让位给并发新回合', { sessionId, assignmentId, count: items.length });
      continue;
    }
    if (getLaneOf(sessionId, assignmentId)) continue;
    pendingHumanAnswers.delete(sessionId);
    const body = items.map((i) => i.body).join('\n\n');
    const streamSessionId = [...items].reverse().find((i) => i.streamSessionId)?.streamSessionId;
    logger.info('人工答复排队项叫起新回合', { sessionId, assignmentId, count: items.length });
    if (sessionId === endingSessionId) wokeEnding = true;
    void this.routeUserChat({
      sessionId,
      assignmentId,
      body,
      ...(streamSessionId !== undefined ? { streamSessionId } : {}),
    }).catch((err: unknown) => {
      logger.warn('人工答复叫起失败（答复行已落库）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  return wokeEnding;
}
```

3. 新回合清队列：`dispatchChatTask` 里 `await runner.executeTask(task)` 返回后（即 task-config 已发出）：

```ts
const dispatchedAt = Date.now();
const cur = pendingHumanAnswers.get(input.sessionId);
if (cur) {
  // 只清本回合 agent 的、且在 task-config 发出前入队的项；别的 agent 的排队项
  //（如同会话其他成员的 kickoff）与更晚入队的保留
  const keep = cur.filter(
    (i) => i.queuedAt > dispatchedAt || i.assignmentId !== input.assignmentId,
  );
  const removed = cur.length - keep.length;
  if (keep.length === 0) pendingHumanAnswers.delete(input.sessionId);
  else pendingHumanAnswers.set(input.sessionId, keep);
  if (removed > 0) {
    logger.info('新回合已开启，清除更早的人工答复排队项', {
      sessionId: input.sessionId,
      removed,
    });
  }
}
```

4. `stopAll` 步骤 ⓪ 增加 `clearPendingHumanAnswers(sessionId);`；`stop()` 增加 `pendingHumanAnswers.clear();`；`im/session-ops.ts` 的 `deleteSessionOp` 在 `clearPendingCycleInject(id)` 后面加 `clearPendingHumanAnswers(id)`（同一 import 来源）。

5. `human-answer-inject.ts`：

```ts
void router
  .routeHumanAnswer({ sessionId, assignmentId: target, body, streamSessionId })
  .catch((err: unknown) => {
    logger.warn('【人工答复】投递派发失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
```

`deliverHumanAnswer` 的签名、落行、push、无 router / 无 leader 的 warn 分支都不变。

6. 测试钩子：`__pendingHumanAnswersForTest()` / `__resetPendingHumanAnswersForTest()`（模块级，与 `__resetCycleInjectForTest` 同形态）；用例 `beforeEach` 复位。

## 7. 消费面与回归锁

完整矩阵见开头两个文件。关键行：

- 启动握手：所有 runtime 拉起共用 `runtime-registry.ts:211` 的 `spawnForAgent`，预热 / 路由 / 执行器 / 续跑 / 团队作用域全部自动受益；stdio 与 streamable_http 都走同一预算；禁用的 MCP 在 spawn 前已过滤。
- 人工答复：question / manual_action / tool_gate 未消费三个入口经 `deliverHumanAnswer` 到 `routeHumanAnswer`；tool_gate 已消费、acceptance、镜像转发、renderer 面板、任务状态机全部不改；周期会话保留既有路径。

回归锁（先红后绿，变异证明有牙——`momo-test-rules`）：

1. `electron/tests/agent/mcp-discovery-budget.test.ts`（新）
   - B1 两个 server、单 server 20ms / 总预算 10ms（fake timers），第一个无响应：第一个按超时登记，第二个按预算用尽登记（零请求）；`discoverMcpTools` 在预算附近返回；两条失败都 `hasDueMcpDiscoveryRetry`。
   - B2 两个快速 server：都返回、无失败登记。
   - B3 总预算 0：零 `mcp:listTools` 请求，全部登记预算用尽。
   - B4 预算跳过 → `retryFailedMcpDiscovery` 仍发请求并恢复（复用既有 B1 形态）。
   - 变异：删掉预算检查 → B1/B3 红；把 `retryFailedMcpDiscovery` 也加预算 → B4 红。
2. `electron/tests/agent/runtime-boot-handshake.test.ts`（既有）补两条锁：① 常量关系锁 `RUNTIME_READY_TIMEOUT_MS >= BOOT_MCP_DISCOVERY_TOTAL_MS + 30_000`（变异把父超时改回 30s → 红）；② 源码读取型锁——`runtime-entry.ts` 必须含 `discoverMcpTools(config, BOOT_MCP_DISCOVERY_BUDGET)`（删掉 boot 调用的第二参数 → 红）。
3. `electron/tests/agent/router-human-answer.test.ts`（新；夹具沿用 `cycle-idle-edge.test.ts` 的真实 SQLite + RouterService + mock runner）
   - B1 队长回合在跑：`routeHumanAnswer` 不调 `steer`、不调 `executeTask`，队列快照 1 条。
   - B2 回合结束 `idle`：`executeTask` 恰一次，`TaskConfig.body` 是答复正文，`streamSessionId` 是答复行的；队列清空。
   - B3 先入队 → 另一个用户消息开新回合（`executeTask` 返回）→ `idle` 不再额外 `executeTask`（历史已含答复行）。
   - B4 `stopAll` → 队列清空、`idle` 不叫起。
   - B5 空闲时直接答复（无 lane）→ 立即 `executeTask`，队列空。
   - B6 周期 open → 走 `routeUserChat`（`executeTask` / 周期注入路径），不进入队列。
   - B7 `clearPendingHumanAnswers(sessionId)`（会话解散路径）→ 队列清空、`idle` 不叫起。
   - B8 同一 agent 的多会话：A 的排队答复在 A 先结束、B 仍在跑时滞留；B 的空闲边沿也 flush A（按 assignmentId 遍历全部有排队项的会话）；B 有未闭合周期时，兄弟会话的叫起不跳过 B 的闭合。
   - B9 同一会话里别的成员开回合（kickoff）：清除块按 `assignmentId` 过滤，不清队长的排队项。
   - B10 flush 时只有另一作用域的在跑车道、没有本会话的在途派发：保留队列、不派发。
   - 变异：忙时仍调 `steer` → B1 红；删掉 idle flush → B2 红；删掉新回合清除 → B3 红；删掉 stopAll / delete 清除 → B4 / B7 红；flush 改回只处理结束会话 → B8 红；去掉清除块的 assignmentId 过滤 → B9 红；把「只有 lane 时保留」改成删除 → B10 红。
4. `electron/tests/task/human-answer-inject.test.ts`（既有）改 mock：`getRouterService` 返回 `{ routeHumanAnswer }`；断言 row / push / 载荷（sessionId / assignmentId / body / streamSessionId）不变；无 router / 无 leader 分支不变。
5. `electron/tests/task/lifecycle-runs-human.test.ts`（既有）改 mock：`routeUserChat` → `routeHumanAnswer`；tool_gate 未消费的「1 条注入 + 派发」与已消费的「零注入零唤醒」断言不变。
6. `electron/tests/hub/worker-answer-consume.test.ts`、`electron/tests/hub/reconnect-reconcile.test.ts`、`electron/tests/hub/simhub-interventions.test.ts`（既有）同样走真实 `deliverHumanAnswer`：router mock 同款机械改名（`routeUserChat` → `routeHumanAnswer`），断言语义零变化。计划首稿漏列，实施期由 Task 4 发现并修入同一提交（2026-12-10）。

**2026-12-11 延后小项修复批次追加的锁**（附录 C；落地即绿的新锁都经变异验证「新用例红、旧用例绿」）：

- `mcp-discovery-budget.test.ts` 追加：B5 回合起点重试不吃预算——29_999ms 未到点、30_000ms 报 `工具发现超时（30s）`；B6 后续 server 的超时钳到总预算剩余（单 100ms / 总 150ms：49ms 未结算、50ms 结算）；B7 超时文案取整（`10s` / `4.3s` / 9987ms 进位成 `10s`）。变异：重试传小超时或改缺省常量 → B5 红；只钳第一个 server、或钳成 `Math.max(1, remaining)` → B6 红；`Math.round` 换 `Math.floor` → B7 红。
- `router-human-answer.test.ts` 追加：B11 同会话多条排队项合并成一次叫起（正文按入队顺序、流 id 取最后一条带的）；B12 两个会话都有排队项时都被叫起、各用自己的正文；B13 结束会话有未闭合周期且有排队项 → 先叫起、周期不闭合；B14 `RouterService.stop()` 清空队列；B15 叫起失败（runner 边界 `executeTask` 拒绝）只 warn 留痕、不产生未处理拒绝。变异：正文倒序 / 流 id 取第一条 → B11 红；只叫起第一个会话 / 都叫到结束会话上 → B12 红；flush 挪到闭合判定之后 / 返回恒 false → B13 红；删掉或条件化 `stop()` 里的清零 → B14 红；删掉 `.catch` / 改成 `logger.error` → B15 红。
- `cycle-inject.test.ts` 追加：窗口内 `RouterService.stop()` → 到期不注入不派发（`stop()` 清周期注入窗口的接线锁）。变异：删掉清窗口循环 / 循环体置空 → 红。
- `human-answer-inject.test.ts` 与 `lifecycle-runs-human.test.ts`：载荷由逐字段 / `objectContaining` 改精确对象，另加键集断言（多出任何字段——包括值为 `undefined` 的——都红）。有牙验证：载荷加 `systemKickoff: true` → 值断言与键集断言都红；加 `context: undefined` → 只有键集断言红。
- 两个 fork 用例（`runtime-boot-handshake-fork` / `mcp-turn-start-refresh-fork`）：LLM 夹具改回一帧合法补全（`tests/agent/fake-llm-sse.ts`），`end` 的 `finishReason` 断言由 `error` 改 `stop`（附录 C.3）。

## 8. 验收

- 单元 / 集成：上面 6 组用例全绿；`npx pnpm@9.0.0 typecheck`；两个 workspace 依次各跑一遍（`cd electron && node scripts/test.mjs`、`cd renderer && npx pnpm@9.0.0 vitest run`）。
- 真机复验（Windows）：
  1. 用一个慢 MCP（本地延迟代理 / 临时把 jt-dap 的响应延迟 >10s）启动 App：期望 boot 不再报握手超时，会话能回复；首回合最多多等一次发现重试，`mcp-discovery-failed` / recovered 日志可见。
  2. 在 agent 正在输出（回合收尾前几秒）时在面板选择 / 批准：期望回合结束后自动开新回合，无需用户再发消息；日志出现「人工答复已排队」+「叫起新回合」。
- 回归：用户消息的 steer 分流、回执重投、周期注入、任务 / run 状态、面板 / 消息流形状不变（既有套件 + 本设计第 7 节）。

## 9. 已知限制

1. **慢 MCP 仍会拖慢首条消息**：boot 预算只是保证握手不失败；首回合起点的重试仍最多等 30s（12-09 设计 R11 的既有上限）。若 server 慢于 30s，首回合没有它的工具，后续回合按退避重试。
2. **周期会话的残留竞态**：有未闭合周期的会话仍走既有 `routeUserChat` → 8s 合批 → `user_note` steer；若回合恰好在这 8s 窗口之后、drain 之前结束，答复仍可能丢。本次不改周期路径（避免夺走等待批的注入语义）；要根治需要给 steer 加送达确认（本次 B 方案未选）。
3. **应用退出 / 重启时未 flush 的排队项**：队列是内存态；答复行在会话历史里，但重启后不会自动叫起，仍需用户再发一条消息。启动期补投（类似 `pendingDispatches` 的持久化 / 扫描）另行立项。
4. **Router 未就绪窗口**：`deliverHumanAnswer` 在 `getRouterService()` 为 null 时仍只落行 + warn（既有行为）；应用启动的几十秒内答复不会自动送达。
5. **父进程 60s 仍可能被其他 boot 慢项打穿**：本次只覆盖 MCP 发现；插件加载 / 磁盘 / 安全软件导致的极端慢启动仍可能触发握手超时（错误文本不变）。
6. **新回合启动的窄窗口可能重复叫起一次**：B7 在 task-config 发出后清掉 `queuedAt <= dispatchedAt` 的排队项；若答复恰在「task-config 已发出、子进程读取历史之前」入队，它既可能被新回合历史看到、又因 `queuedAt > dispatchedAt` 留在队列里，空闲后会再开一个带同一答复的回合。选 at-least-once（宁可多一次，不再丢答复）；要根治需子进程回「历史已读」确认，本次不做。
7. **没有 idle 边沿的路径**：`dispatchChatTask` 在派出后抛错（如拉起失败）只释放占道、不产生 idle 边沿，已被 flush 取走的排队项不会再回队列——答复行仍在历史，用户看到错误气泡，下一条消息会带上它；成员级停止 `stopAgentRuntime` 走 `AgentRunner.destroy()` 不触发 `onPmIdle`，该成员名下的排队项保留到下一次空闲边沿（成员重启后可能叫起一次旧答复）。本次只接 `stopAll`（会话急停）/ 会话解散 / `RouterService.stop()` 三条清理；成员级停止与派发失败的补清另行立项。
8. **跨会话 flush 未复核预算挂起**：`onPmIdle` 的预算耗尽挂起只对结束会话生效；R-P6 的跨会话 flush 会遍历同一 agent 的其它会话，若其中某个会话处于预算挂起（D16）且不忙，它的排队答复会被叫起。本次未加 `ReceiptDelivery.isSuspended` 检查（minor，留待后续）；要补的话在 flush 的逐会话循环里跳过挂起会话并保留队列。
9. **人工答复叫起失败后周期不闭合、界面无提示**：空闲边沿 flush 里 `wokeEnding` 在叫起之前就已置真，叫起失败（runner 的 `executeTask` 拒绝）时 `onPmIdle` 照常提前返回，该会话的周期闭合 / 收尾提醒被跳过，周期留 open 到用户下次发消息；这条失败界面没有提示、只有一行 warn（答复行已落库）。`routeUserChat` 的拉起失败分支不抛、只写失败气泡，不进这个 `.catch`。回归锁 B15 锁的是「只 warn 不抛、不产生未处理拒绝」，不是闭合。与第 7 条同族，另行立项。

## 10. 文档回填（实施后）

- `docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md` §6.3 / AL-R42：加注「人工答复不再 steer 进正在结束的回合；忙时排队、空闲边沿叫起，见 2026-12-10 设计」。
- `docs/specs/2026-11-13-task-human-loop-lifecycle-design.md` §9.2 / 答复注入：加注「同一 run 开新回合」现由 `routeHumanAnswer` 的排队 + 空闲叫起实现；周期路径保持 `user_note` 注入。
- `docs/specs/2026-12-09-mcp-session-recovery-design.md` §6.2 / §9：加注 boot 发现预算（10s/20s）与父进程 60s 的关系；回合起点重试仍 30s。
- `AGENTS.md`「项目概述」：新增一条「启动握手与人工答复唤醒可靠性」，写明预算、队列、入口与已知限制；「关键文档」加本设计。

## 附录 A：证据

### A.1 启动握手日志（`main.log`，2026-12-10）

```
16:50:53.663 App starting { version: '2.1.0-alpha.94' }
16:50:54.887 runtime 已 spawn（等待 boot 握手） { assignmentId: '645630da…', pid: 31896 }
16:51:24.905 [warn] WarmPool 预热失败 {
  instanceId: '645630da…',
  error: 'Error: runtime 启动握手超时（30s 内未收到 runtime-ready 信号），子进程已终止，本次派发中止'
}
16:51:25.477 远程 MCP 已连接 { name: 'jt-dap' }
```

- 同一轮启动里 `general-assistant`（`c3688174…`，唯一 MCP = codegraph）的多次 spawn 也在 30s 处失败；其余无 MCP 的成员未报握手超时。
- 会话 `hello`（`ad361cd0…`）DB 只有 17:02:13 一条 `owner` 消息，无 agent 回复。

### A.2 人工答复（`state.db` 副本）

**会话 `2858c089-de00-468d-955b-9039e17d6dcf`（S01001285…治理2）**

| 事实 | 时间 |
|---|---|
| 用户批准 tool_gate（`human_requests.answered_at`） | 16:33:47 |
| agent 回合消息行 `e6818b17…` 创建 | 16:32:21 |
| 该回合 `final` 事件 | 16:33:53 |
| agent 正文出现「批准后系统会自动唤醒我」 | 16:33:52 |
| 会话内 `message_events` 的 `steer` 事件 | **0 条** |
| 用户补发「我批准了，继续任务」 | 16:34:09 |
| agent 新回合回复 | 16:34:09 |

**会话 `7d61b7ff-598f-4e04-85f0-59b5120f7678`（B00864519）**

| 事实 | 时间 |
|---|---|
| `question` 答复（`human_requests` `c647763a…`，选项 merge） | 16:11:16 |
| 当时回合消息行 `4abeb405…` 创建 / 结束 | 16:09:34 / 16:11:17 |
| 会话内 `steer` 事件 | **0 条** |
| 用户补发「任务继续」 | 16:11:34 |
| 对照：下一次 `question` 答复时 runtime 已结束 → 新回合回复 | 16:13:16 / 16:13:18 |

### A.3 对照：为什么重启电脑让现象一消失

- 重启前 jt-dap 每次启动连接约 30.5-30.6s（第一次 16:51:25.477、第二次 16:53:17.531、第三次 16:55:41.267 都紧随对应的 30s kill）；
- 重启后 MCP 响应回到秒级，boot 不再接近 30s。触发条件消失，代码缺陷仍在。

## 附录 B：实施期裁定（R-P1–R-P12）

> 实施期（写计划与五个任务执行中）产生的裁定，原文在 gitignored 台账
> `.superpowers/sdd/2026-12-10-agent-wake-reliability/progress.md`；本表收录其要旨，
> 使正文与源码注释里的 R-P 编号可就地解析。编号与 §5 的 A / B 裁定相互独立。

| 编号 | 裁定要旨 |
|---|---|
| R-P1 | 预算用例 B1 的预算取 `{ perServerMs: 20, totalMs: 10 }`（总预算严格小于单 server 超时）。**后被实施期评审修复进一步取代**：20/10 下「只发一条请求」断言仍靠定时器精度，B1 改用 `vi.useFakeTimers()` + `advanceTimersByTimeAsync` 时钟锁步断言（最终形态两者兼有）。 |
| R-P2 | fork 级用例（`runtime-boot-handshake-fork.test.ts` 等）跑前先 `cd electron && npx pnpm@9.0.0 build`——改了 `runtime-entry` / `runtime-spawner` 后 dist 是旧的。 |
| R-P3 | `__pendingHumanAnswersForTest()` 返回浅拷贝（Map + 每项数组拷贝），不把 live Map 暴露给测试。 |
| R-P4 | `lifecycle-runs-human.test.ts` 的 `systemKickoff` 载荷断言改为新载荷字段（sessionId / assignmentId / body / streamSessionId）；其余零唤醒断言保留。 |
| R-P5 | 预算测试文件补 `import { vi } from 'vitest'`（计划片段漏写）。 |
| R-P6 | 空闲边沿 flush 按 `assignmentId` 遍历本 leader 名下**全部**有排队项的会话（`PendingHumanAnswer` 带 `assignmentId`；B8 双会话用例）——`AgentRunner.maybeFireIdle` 只在整 runner 空闲时触发、且只带最后结束会话的 id，只 flush 该会话会让同 agent 其它会话的排队答复搁浅。 |
| R-P7 | 新回合清除时点保留 `dispatchedAt`（task-config 发出后）——「已发出、子进程读历史前」的窄窗口可能重复叫起一次，选 at-least-once（§9 第 6 条），不加子进程侧 ack。 |
| R-P8 | 只接 `stopAll` / 会话解散 / `RouterService.stop()` 三处清理；成员级停止与派发失败的补清写进 §9 第 7 条，另行立项。 |
| R-P9 | flush 返回值只看**结束会话本身**是否被叫起——兄弟会话的叫起不跳过结束会话的周期闭合 / 收尾提醒 / 交接行（B8 的 `hasOpenCycle(sess2).open === false` 锁）。 |
| R-P10 | 新回合清除块按 `assignmentId` 过滤——同一会话里其他成员的 kickoff 不清队长的排队项（B9 锁）。 |
| R-P11 | flush 的让位删除只认 `hasLaneClaim`（在途派发——其清除块会处理）；只有 `getLaneOf` 在场（另一作用域的在跑回合 / 陈旧条目，历史里没有答复行）时保留队列、跳过本次（B10 锁）。 |
| R-P12 | 3 个 hub 套件（`worker-answer-consume` / `reconnect-reconcile` / `simhub-interventions`）走真实 `deliverHumanAnswer` + router mock，是合法消费面——机械改名修入 Task 4 同一提交（计划首稿漏列，设计 §7 第 6 条已补列）。 |

## 附录 C：延后小项修复批次（2026-12-11）

分支 `fix/agent-wake-reliability-followups`，计划 `docs/plans/2026-12-11-agent-wake-reliability-followups.md`。合入 main 前的评审分诊留了 14 条「不阻塞合并」的小项，全部在测试、注释、文案层面；本批一次修完，运行时行为不变。追加的回归锁见 §7 末段。

**状态（2026-12-11）**：已实施。三个任务的任务级评审全过；其中 B15 初稿把故障注入打在被测方法 `routeUserChat` 上，评审判为不在进程边界，已改到 runner 边界。

### C.1 清单与处置

| # | 小项 | 处置 | 落点 |
|---|---|---|---|
| 1 | B4 只锁了「重试不吃预算」，没锁「重试仍是 30s」 | 新增 B5：29_999ms 未到点、30_000ms 报 `工具发现超时（30s）` | `mcp-discovery-budget.test.ts` |
| 2 | 钳制分支缺「后续 server 只拿到剩余预算」的形状 | 新增 B6：单 server 100ms / 总 150ms，A 超时后 B 的超时是 50ms | 同上 |
| 3 | 预算用例的 stderr 噪声 | `process.stderr.write` 打桩（同 `mcp-turn-start-refresh.test.ts`） | 同上 |
| 4 | 钳制后超时文案带小数秒 | 新增 `formatTimeoutSeconds`（C.2） | `mcp-bridge.ts` |
| 5 | flush 顺序未锁 | 新增 B11（同会话多条按入队顺序拼接、流 id 取最后一条带的）、B12（两个会话都有排队项时都被叫起）、B13（结束会话有排队项时先叫起、不做周期闭合） | `router-human-answer.test.ts` |
| 6 | 多条排队项合并没测 | 并入 B11（只叫起一次） | 同上 |
| 7 | `RouterService.stop()` 清队列没测 | 新增 B14 | 同上 |
| 8 | 叫起失败的 `.catch` 没测 | 新增 B15：故障注入在 runner 边界（`executeTask` 拒绝）——初稿打在被测方法 `routeUserChat` 上，只证明了「`routeUserChat` 拒绝时会 warn」，任务级评审判为不在进程边界后改掉 | 同上 |
| 9 | 人工答复载荷没用精确断言 | 改精确对象断言，另加键集断言 | `human-answer-inject.test.ts`、`lifecycle-runs-human.test.ts` |
| 10 | 悬空注释 | 删旧句子括号的尾巴 | `lifecycle-runs-human.test.ts` |
| 11 | 重复 SQL | `systemRows` 多返回一列，两处内联 SQL 收进助手 | 同上 |
| 12 | 两条未用的类型导入 | 删除 | `worker-answer-consume.test.ts` |
| 13 | fork 夹具的 HTTP 400 日志 | 夹具改回一帧合法补全（C.3） | 两个 `*-fork.test.ts` |
| 14 | `RouterService.stop()` 清周期注入窗口的接线没锁 | 新增接线锁用例 | `cycle-inject.test.ts` |

两处更正：第 12 条此前误记为在 `lifecycle-runs-human.test.ts`（该文件 eslint 0 问题），实际在 `worker-answer-consume.test.ts`（`TaskRow`、`RemoteInterveneEventInput`，`1241c51f` 引入）；第 14 条此前笼统记为「接线未锁」，`deleteSessionOp`（`session-ops.test.ts`）与 `stopAll`（`stop-all-emergency.test.ts`）两处早有锁，缺的只是 `stop()`。

### C.2 超时文案的取整规则

至多保留一位小数（四舍五入到 0.1s），整秒不带小数点：`10_000` → `10s`、`9_987` → `10s`、`4_320` → `4.3s`、`30_000` → `30s`。只有 `requestMcpListTools` 的超时文案用它；「预算已用尽」一句的秒数恒为常量（20s），不动。测试里 10–20ms 的小预算会显示 `0s`，只出现在已静音的 stderr 行里；生产里总预算剩余落在 1–49ms（前序 server 的耗时贴着总预算）也会出现「工具发现超时（0s）」，那一行会进 stderr、`mcp-discovery-failed` 上报与 R15 的模型侧说明——窗口极窄，本批接受、不改取整规则。

### C.3 fork 夹具为什么改成功路径

子进程 stdio 是 `['inherit', 'inherit', 'inherit', 'ipc']`（`runtime-spawner.ts`），测试拦不住它的 stderr；加测试钩子去静音会把真错误一起藏掉。所以夹具改回一帧合法补全（帧形状同 `runtime-history-toolcalls.test.ts` 的 SSE 夹具），回合正常收尾，那两行日志自然消失。

代价：这两个真实 fork 用例不再顺带覆盖「模型失败 → end(error)」，该路径由 `runtime-task-driven` / `dispatch-parallel` 的源码级用例覆盖。两个用例锁的「start + end chunk 必达」不变，end 的 `finishReason` 由 `error` 变 `stop`。

### C.4 不做的事

- 不改任何运行时行为（取整只动一处展示文本）。
- 不处理 §9 的已知限制（周期路径残留竞态、§9.7、§9.8）。
- 其它测试文件自己的 stderr 噪声不在本批范围。
