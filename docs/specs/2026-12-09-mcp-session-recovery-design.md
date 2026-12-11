# MCP 会话恢复与回合起点补发现（2026-12-09）设计

> 状态：**已实施（真机验收通过：2026-12-09 首轮 + D2 修复后的定点复验）**（2026-12-09，分支 fix/mcp-session-recovery，已同步 main；整分支评审修复波后最终全量：electron 753 文件 / 8327 用例〔10 用例为平台条件跳过〕，renderer 296 文件 / 4715 用例——两个 workspace 依次各跑一遍、先重建 electron/dist）。实施期修订见附录 C。
> 取舍一句话：**「带旧会话的 404 不是失败，是服务器说换张票再来——客户端按规范就地重建；启动时没发现到的工具不判死刑，常驻进程在下一回合开始时再找一次。」**
> 消费面矩阵：`.omo/feature-matrices/2026-12-09-mcp-session-recovery.md`（gitignored）。
> 上游：MCP 规范 2025-03-26 Streamable HTTP「Session Management」；远程 MCP 传输的现行实现 `electron/src/main/mcp/http-client.ts`（2026-09-22 引入，09-23 补会话头回显）。

## 1. 意图

正式用户通过本地代理接一个远程 MCP（streamable HTTP，上游有状态、会过期）。现象是「时通时断」：会话里首次使用正常，隔一段时间后的回合里该 MCP 的全部工具消失，模型调用时报「工具 mcp:jt-dap:xxx 不在允许列表中」，主进程日志是 `MCP tool discovery failed { serverName: 'jt-dap', error: '远程 MCP tools/list 失败：HTTP 404' }`。缺陷报告把它归因于「客户端探测 /sse、/.well-known 被计为 tools/list 失败」，建议客户端重试、收敛探测路径、惰性重试。

排查结论（证据见附录 A）：**是客户端问题，根因不在探测路径。**

- 进程池里的 HTTP 客户端一直带着 initialize 时拿到的 `Mcp-Session-Id`。上游会话终止后（空闲过期、重启、负载均衡换实例都会），下一个请求得到 404——这是规范规定的服务器行为。
- 规范要求客户端在这种情况下**必须**发起新的 initialize。`HttpMcpClient` 只实现了会话 id 回显，没实现这一条：404 被当成普通失败。
- 工具发现每个 runtime 进程只做一次，失败就跳过，所以该进程整个存活期都缺这个 MCP 的工具；白名单只并入发现到的工具，模型凭会话历史去调，就被「不在允许列表中」拦下。
- 下一次 spawn 会自愈（404 把池内连接标成断开，下一次启动重建），所以表现成「有的会话全有、有的全没有」。

两处要补：

- **甲 传输层会话恢复**——会话终止对调用方透明。发现、`tools/call`、设置界面的列工具 / 试调全部受益。
- **乙 回合起点补发现**——常驻 runtime 进程里 boot 时发现失败的服务器，后续回合开始时自动重试，恢复后工具回到白名单与模型可见面。盖住「启动时不可用、后来恢复」这一类（服务器重启、本地代理没起好、网络抖动）。

## 2. 现状（改之前的事实）

读码结论，行号以 2026-12-09 的 `main`（`073aca8e`）为准。

| 事实 | 位置 |
|---|---|
| `HttpMcpClient` 只在 initialize 响应里读会话 id，之后每个请求回显；无状态服务器不发则不带 | `electron/src/main/mcp/http-client.ts:71-72`、`:221` |
| `rpc()` 对任何非 2xx 一律置 `connected=false` 并抛 `McpHttpError`；全文件没有 404 分支 | `http-client.ts:111-114` |
| `send()` 是这个类唯一的出网点，只 POST 配置的 url；没有 GET、没有探测 | `http-client.ts:214-227` |
| 进程池按 `workspaceId:mcpName` 存 Promise；`getOrStartMcp` 命中且 `isConnected` 就复用同一实例；HTTP 客户端没有空闲回收、没有保活 | `electron/src/main/mcp/host-manager.ts:137`、`:188-196` |
| runtime 进程 boot 时发现一次：`buildRuntimeContext` → `discoverMcpTools`；失败只写 stderr、上报一次 `mcp-discovery-failed`、跳过 | `electron/src/main/agent/runtime-entry.ts:479`、`:782`；`electron/src/main/agent/mcp-bridge.ts:99-128` |
| 白名单只并入发现到的动态工具名；可见面再按白名单过滤 | `runtime-entry.ts:800-804`、`:819-823` |
| 常驻进程用 boot 时的 `config` / `ctx` 服务每个回合；每回合先浅拷贝出 `taskConfig` / `runCtx` 再进 `runChatLoop`；`chatTools` 每回合由 `ctx.tools` 组装 | `runtime-entry.ts:662`、`:2800`、`:2832`、`:1856` |
| 处理 `abort` / `steer` 的监听器在 `runChatLoop` 内部才注册，晚于 `runTaskChatLoop` 的入口；`runChatLoop` 第 7 参 `externalAbortSignal` 可接收外部中止信号并转给本地 `abortController`，`runTaskChatLoop` 现在传 `undefined` | `runtime-entry.ts:1520-1597`、`:1479-1481`、`:2875` |
| 主进程 `abortStream` 发 abort 后武装 5 秒强杀：到期合成 `end(interrupted)` 并 `finalizeActiveTask`（杀子进程）；`steer()` 只看 `child.send` 成败 | `electron/src/main/agent/agent-runner.ts:1181-1204`、`:1223-1249` |
| `doExecuteTool` 先 `assertToolAllowed`；白名单不含该名字就抛「工具 X 不在允许列表中」 | `runtime-entry.ts:3100`；`electron/src/main/agent/tools/shared/permission.ts:31` |
| 主进程桥：`mcp:listTools` = `ensureMcpStarted`（即 `getOrStartMcp`）+ `listMcpTools`；`mcp-discovery-failed` 累积到下一个 start chunk，落一条 `status_change` 通知 | `electron/src/main/agent/runtime-spawner.ts:481-491`、`:423-433`、`:337-377` |
| stdio 客户端：子进程退出即 `isConnected=false`，下次先重建再用——请求不会带着死连接发出去。HTTP 的死会话在使用前无从得知，这是只有 HTTP 中招的原因 | `electron/src/main/mcp/client.ts:171-174`、`host-manager.ts:190-196` |
| 报告里的 `BASE_PATH_SUFFIXES = ['/mcp', '/sse']` 与 `/.well-known/oauth-protected-resource` 属于 OAuth 发现模块，只在 401 授权流程里跑，不在 tools/list 路径上 | `electron/src/main/oauth/mcp-discovery.ts:67` |

规范（2025-03-26，Session Management）：

- §3 服务器可以随时终止会话，之后对带该会话 id 的请求**必须**回 404。
- §4 客户端带 `Mcp-Session-Id` 的请求收到 404 时，**必须**发起新的 initialize（不带会话 id）。
- §5 不再需要的会话**应该**发 DELETE 终止（本次不做）。

## 3. 目标、非目标、反目标

**目标**

- G1 会话终止对调用方透明：发现与 `tools/call` 不再因为会话过期、上游重启、负载均衡换实例而失败。
- G2 常驻 runtime 进程里 boot 时发现失败的服务器，在后续回合起点自动重试；恢复后工具回到白名单与模型可见面。
- G3 可诊断：主进程日志能看出「会话已重建」；重试仍失败时，发现失败的提示照旧落到那个回合的消息事件上（只落库与日志；界面渲染是既有缺口，见 §9）；模型调用发现失败的工具时，看到的是原因而不是权限口吻的拒绝。
- G4 重试等待期间用户的「停止」照常生效，不落到主进程的 5 秒强杀。

**非目标**

- 服务器真的不可用时的可用性（不做重试风暴）。
- OAuth 令牌过期后的重授权（既有 401 路径不动）。
- 保活 / 心跳、DELETE 会话（规范 SHOULD，另议）。
- 让工具在回合**中途**出现或消失。
- 回合入口既有的「监听器注册前」窗口里的中途补充丢失（见 §9）。

**反目标**

- 把「不带会话 id 的 404」（地址填错）也当会话失效去重试。
- 对 400 / 401 / 403 / 5xx 自动重试。
- 改 IPC 线协议、改数据库、改界面（R19 的 `mcp-discovery-recovered` 是追加型内部消息，见 §5 R19 与附录 C）。

## 4. 约束

- TypeScript strict；注释中文。
- `mcp-bridge.ts` 是子进程侧的叶子模块（运行时引导早期加载，现在只依赖 `node:crypto`），不能 import `runtime-entry`（成环）。
- `HttpMcpClient` 对外表面不变（`connect` / `isConnected` / `listTools` / `callTool` / `disconnect`）；`TransientMcpClient` 与 `host-manager` 不改。
- `McpHttpError` 的文案不变；现有用例「HTTP 非 2xx 抛错且 isConnected=false」必须继续绿。
- 回归锁保真度：只 mock 网络，业务逻辑全真（`momo-test-rules`）。
- 写路径红线不涉及。

## 5. 裁定（设计者裁定，负责人可在审阅时否决）

| 编号 | 裁定 |
|---|---|
| R1 | 甲只认一种情况：响应 404 **且**该请求发出时带了会话 id。缺一不重试。 |
| R2 | 恢复 = 完整握手（initialize + notifications/initialized）。握手前先把会话 id 置空——规范要求新 initialize 不带会话 id，也保证 initialize 自己失败时不会递归恢复。 |
| R3 | 并发撞上 404 时分三种情形：没人换过会话 id 的，自己发起握手（握手单飞）；发现别人**正在**握手的，等它换完；发现已经换好的，直接用新会话重发。 |
| R4 | 握手进行期间到达的新请求先等握手完成再发（不带会话 id 发出去会被要求会话的服务器回 400，造成假失败）。握手自己的两个请求不等。 |
| R5 | 每个请求最多恢复一次；重发后仍非 2xx，走现行错误路径（`connected=false` + `McpHttpError`）。 |
| R6 | 握手失败就抛握手自己的错误（`connected=false`）；等在那次握手上的请求直接抛同一个错误，不再发请求。不吞、不再试。 |
| R7 | 404 的响应体在做出重试决定后立即取消（释放连接）。只在新增路径上做，现行错误路径不动。 |
| R8 | 成功恢复记一条 info 日志，不带 url 与 headers（沿用「token 不进日志」约束）。 |
| R9 | 乙的触发点是 `runTaskChatLoop` 里 `applyCycleCtxFromTaskConfig` 之后、构造 `taskConfig` / `runCtx` 之前——必须早于这两个浅拷贝，本回合才用得上。任何情况下不抛错。 |
| R10 | 乙只重试「本进程 boot 时发现失败」的服务器，只在回合起点做，回合中途不做。没有到期重试时同步返回，零 IPC、零等待。 |
| R11 | 退避按进程计：boot 失败后的第一次重试不等（下一回合即试）；之后每失败一次按 60 秒 → 5 分钟 → 15 分钟（封顶）退避。 |
| R12 | 乙的合并规则与 boot 同源：白名单经 `unionDynamicToolNames` 并入（规则单一来源在 `runtime-entry`），可见面经 `filterVisibleToolDefs` 过滤后追加进 `ctx.tools`。两者都换成新数组、不就地改——并发回合里已经在跑的回合不受影响。 |
| R13 | 发现失败的状态住在 `mcp-bridge.ts` 的模块级表里（一个 runtime 进程只服务一份配置，与 `todoStore` / `readTracker` 同形态），带测试复位钩子；不往 `RuntimeContext` 加字段。 |
| R14 | 乙不改主进程桥：重试复用 `mcp:listTools`，重试失败复用 `mcp-discovery-failed`（通知落在触发重试的那个回合的消息上）；恢复成功不另发通知。（R19 起恢复成功会发内部消息 `mcp-discovery-recovered` 撤回待发提示——不给用户新增通知。） |
| R15 | 发现失败的服务器被模型调用、且被白名单拒绝时，把「不在允许列表中」换成说明原因的一句话。`deniedTools` 命中的拒绝文案不变。（负责人 2026-12-09 确认要做。） |
| R16 | 重试等待期间装一个只认本回合的停止闩：收到本流的 `abort` 就中断等待，并把中止信号经 `runChatLoop` 第 7 参交给它，回合按既有的「已中断」路径收尾。等待结束后摘闩。 |
| R17 | 刷新整体单飞，单飞点在 `runtime-entry` 的 `refreshFailedMcpDiscovery`（并发的回合起点共用一次重试与一次合并）；多个到期服务器并行重试。单飞的刷新本身不因某个回合的停止而取消——并发的其它回合还要用它的结果，被停止的那个回合只是不再等。 |
| R18 | 等待期间收到的中途补充不在本次范围：接住它要在 `runChatLoop`（34 个调用点）里加「监听器注册后补放」的钩子，而既有的入口窗口（读记忆、沙箱探测）同样会丢。写进已知限制，要治另立项、治整个窗口。 |
| R19 | 重试成功时子进程发一条追加型内部消息 `mcp-discovery-recovered`，主进程撤回该服务器待发的失败提示；待发列表按服务器去重（同一 `serverName` 只留一条、原地替换 `error`）。原因是常驻进程预热：启动时失败进了待发列表，第一个回合到来时服务器已恢复、回合起点重试成功，工具其实可用——不撤回就会给用户一句不成立的「本次回合该 MCP 工具不可用」。用户可见面、数据库、既有消息形状都不变。（写计划时补充，负责人经两次告知未反对。） |

## 6. 做法

### 6.1 甲：`HttpMcpClient` 会话恢复

文件：`electron/src/main/mcp/http-client.ts`。

1. 把 `connect()` 的主体抽成私有 `handshake()`（initialize → 读会话头 → error 检查 → notifications/initialized）。`connect()` = `await this.handshake()` + 置 `connected` + 原样的一行 info 日志。对外行为与日志逐字不变。
2. 新增私有 `reestablishSession()`（单飞）：置空会话 id → `await this.handshake()` → info 日志「远程 MCP 会话已失效，已重建会话」。
3. `rpc()` 改成：

```ts
// R4：握手进行中，同一客户端上的其它请求先等它完成（握手自己的请求跳过这一步）
if (this.reestablishing !== null) await this.reestablishing;
const id = this.nextId++;
const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
const sentWith = this.sessionId;
let response = await this.send(body);
if (response.status === 404 && sentWith !== null) {
  void response.body?.cancel().catch(() => undefined);
  if (this.sessionId === sentWith) {
    await this.reestablishSession(); // R3：没人换过会话 id——我来握手
  } else if (this.reestablishing !== null) {
    await this.reestablishing; // R3：别人正在换——等它换完（失败则抛同一个错误，R6）
  }
  // 否则会话 id 已经换好：直接用新会话重发
  response = await this.send(body);
}
if (!response.ok) {
  this.connected = false;
  throw new McpHttpError(method, response.status, response.headers.get('www-authenticate'));
}
```

   重发用的是同一个请求体（同一个 JSON-RPC id）：第一次被 404 拒在会话校验，服务器没有处理它。置空会话 id 与登记在途握手在同一段同步代码里完成，其它请求看不到「已置空、未登记」的中间态。

4. `notify()` / `post()` / `listTools()` / `callTool()` / `send()` / `disconnect()` 不动。

调用方全部无感：

- `getOrStartMcp` 走 `connect()`，此时没有会话 id，恢复不会触发；握手失败的 401 / 403 翻译不变。
- `listMcpTools` / `callMcpTool`、渲染层 IPC、resource-ops 的瞬态客户端（每次新建客户端、全新握手）都不用改。

### 6.2 乙：回合起点补发现

> 加注（2026-12-10，agent 唤醒可靠性修复）：**boot 的启动期发现现带独立预算**——单 server 10s、总预算 20s（`mcp-bridge.ts` 的 `BOOT_MCP_DISCOVERY_PER_SERVER_MS` / `BOOT_MCP_DISCOVERY_TOTAL_MS`，只在 boot 传给 `discoverMcpTools`）；预算超时 / 跳过的服务器走同一个 `reportDiscoveryFailure` 登记，首次失败立即到期，由本节的首回合起点重试补发现。父进程 `runtime-ready` 握手超时由 30s 提到 60s（`runtime-spawner.ts` 的 `RUNTIME_READY_TIMEOUT_MS`，与预算有关系锁 `≥ 总预算 + 30s`）。本节的回合起点重试与 `tools/call` 仍是 30s 单请求上限，不传预算。见 `docs/specs/2026-12-10-agent-wake-reliability-design.md`。

**`electron/src/main/agent/mcp-bridge.ts`**

- 模块级登记表 `Map<serverName, { error, failures, nextRetryAt }>` 与退避表 `[60s, 5min, 15min]`。
- `discoverMcpTools` 的 catch 分支抽成 `reportDiscoveryFailure(mcpName, err)`：登记 + 原样的 stderr 一行 + 原样的 `mcp-discovery-failed`。启动发现与重试共用它，两条路径的文本与消息形状不会分叉。
- 新增 `hasDueMcpDiscoveryRetry(config)`：同步判断有没有「登记了失败、仍在 `mcpNames` 里、退避已到期」的服务器。
- 新增 `retryFailedMcpDiscovery(config)`：对这些服务器**并行**各请求一次 `mcp:listTools`。成功的转成工具定义返回并删登记；失败的走 `reportDiscoveryFailure`。永不抛错。
- 新增 `mcpDiscoveryFailureOf(serverName)`：读最近一次错误文本（给 R15 用）。
- 新增 `listMcpDiscoveryFailures()`：登记表服务器名的只读快照（给 R15 拒绝分支的线协议名反查用，真机验收 D2 后补）。
- 测试钩子：复位登记表、注入时钟。

**`electron/src/main/agent/runtime-entry.ts`**

- 新增 `refreshFailedMcpDiscovery(config, ctx, signal?)`：
  - 没有到期的重试时同步返回（R10）。已有刷新在进行时直接等它。
  - 否则发起一次单飞的刷新（R17）：调 `retryFailedMcpDiscovery`，有恢复出来的定义时按 R12 合并到**启动时的** `config` 与 `ctx`（后续回合浅拷贝时自然继承）。整体 try/catch，异常只写 stderr。
  - 本回合等这次刷新，等待可被 `signal` 中止；中止只影响等待，不影响刷新本身。
- `runTaskChatLoop` 在 `applyCycleCtxFromTaskConfig(cfg)` 之后：
  1. 装停止闩（R16）：一个 `AbortController` 加一个只认「`type === 'abort'` 且 `streamSessionId` 等于本流」的监听器，与 `runChatLoop` 既有监听器同一匹配纪律。
  2. `await refreshFailedMcpDiscovery(config, ctx, 闩的信号)`，`finally` 里摘闩。
  3. 调 `runChatLoop` 时第 7 参由 `undefined` 换成闩的信号。闩已摘，这个信号只可能在中途被触发过一次，回合进行中的行为与现在逐字相同。
- R15：`permission.ts` 把白名单拒绝改成抛 `ToolNotAllowedError`（`Error` 的子类，文案逐字不变）；`doExecuteTool` 捕获到它、且工具名是 `mcp:<server>:…` 而 `<server>` 登记了发现失败时，改抛「MCP "<server>" 的工具本回合不可用：工具发现失败（<原因>）。请把这个情况告诉用户，不要重复调用。」工具不在本回合工具表时模型用的是线协议名（编解码器无从回映），判定必须同时认内部名与线协议名（真机验收 D2）。

**主进程侧只加消息消费，不改启动 / 连接逻辑。** `mcp:listTools` 的 handler 先 `ensureMcpStarted`：上次启动失败留在池里的 rejected promise 会在这一步重建连接，重试天然走得通。R19 上主进程侧要加两处：`mcp-discovery-failed` 入待发列表时按 `serverName` 去重；新增 `mcp-discovery-recovered` 分支，撤回该服务器的全部待发提示（确实移除了才记一条 info）。

## 7. 消费面

见消费面矩阵（31 行，反查差集为零）。要点：

- 生效层改四处：`http-client.ts` 的 `rpc()`；`mcp-bridge.ts` 的失败登记与重试；`runtime-entry.ts` 的回合入口（接线、停止闩、`runChatLoop` 第 7 参）；`doExecuteTool` 与 `permission.ts` 的失败文案（R15）。
- 展示面全部不改：通知协议不变。**渲染层目前不消费 `notice`**（真机验收 D1 查出——`status_change` 的 `notice` 载荷没有界面消费者，提示只在 `message_events` 与 `main.log` 里），界面呈现另立项、不在本分支范围；资源库、选择器、命令入口、编辑器都不涉及。
- builtin 只读面不受影响：stdio 客户端、无状态服务器、不配 MCP 的预置 agent。
- 主进程侧只新增 `mcp-discovery-recovered` 的消费分支（R19）与待发列表按服务器去重；连接与启动逻辑不改。重试等待期间的停止不再落到 5 秒强杀（R16）。

## 8. 回归锁与验收

先红后绿。测试只 mock 网络（或用真实本地服务器），业务代码全真。

**甲（`electron/tests/mcp/http-client.test.ts` 新增一组）**

| 编号 | 锁什么 |
|---|---|
| A1 | tools/list 带会话 id 收到 404 → 自动重新握手（新 initialize 不带旧会话 id，之后的请求带新会话 id）→ 重发成功；结果正确；`isConnected` 仍为 true；请求序列精确 |
| A2 | initialize 即 404（地址填错）→ 不握手、不重发，抛 `McpHttpError(404)`，`isConnected=false` |
| A3 | 无状态服务器的 tools/list 404 → 同 A2 |
| A4 | tools/call 带会话 id 收到 404 → 恢复后调用成功，服务器只执行一次 |
| A5 | 重握手失败（initialize 500 / 401 / 网络错误）→ 抛握手错误、`isConnected=false`、请求数封顶 |
| A6 | 恢复后重发仍 404 → 抛 `McpHttpError`、`isConnected=false`；只握手一次 |
| A7 | 并发：两个请求带同一旧会话 id 同时 404，第二个的 404 在握手进行中到达 → 等握手完成、只握手一次、两个都用新会话 id 重发成功 |
| A8 | 并发：第二个的 404 在握手完成之后到达 → 不重复握手，直接用新会话重发 |
| A9 | 握手进行中到达的新请求等握手完成后才发出 |
| A10 | 握手失败时，等在它上面的请求直接抛同一个错误，不发请求 |
| A11 | 400 / 401 / 403 / 500 不触发恢复（请求数不变） |
| A12 | 恢复日志不含 url 与 headers |
| A13 | 真实套接字、零 mock：本地会过期的 streamable HTTP 服务器 + 真实 `getOrStartMcp` / `listMcpTools` / `callMcpTool`——池内连接的会话过期后发现与调用透明成功，池内仍是同一客户端实例 |
| A15 | 握手失败后才到达的并发 404：不再无会话重发，以它自己的 404 走错误路径（整分支评审修复波；改前 B 拿到误导性的 HTTP 400） |
| A16 | 服务器重启后变成无状态（不再签发会话 id、旧会话全部失效）：「已经换好」分支靠握手成功这个事实仍然成立，重发的请求不带会话头也成功（A1 修法的回归保护；变异 `sessionRestored` 恒 false → 红） |

**乙**

| 编号 | 锁什么 | 位置 |
|---|---|---|
| B1 | 启动失败登记；下一回合重试成功 → 返回定义、登记清除、不发 `mcp-discovery-failed` | `mcp-bridge` 单测 |
| B2 | 重试失败 → 登记更新、stderr 与 `mcp-discovery-failed` 照发 | 同上 |
| B3 | 退避期内不重试；到期重试；首次重试不等 | 同上（注入时钟） |
| B4 | 多个到期服务器并行重试（总等待约等于最慢的一个，不是求和） | 同上 |
| B5 | `refreshFailedMcpDiscovery`：非空白名单并入、`deniedTools` 通配仍过滤、`ctx.tools` 追加；合并换新数组（已在跑的回合手里的旧数组不变） | `runtime-entry` 单测 |
| B6 | 没有到期重试时零 IPC、同步返回；并发两个回合起点共用一次重试、工具只追加一次 | 同上 |
| B7 | 接线锁：调用点早于 `taskConfig` / `runCtx` 的浅拷贝（晚于则红） | 同上 |
| B8 | 停止闩：重试等待期间注入本流的 `abort` → 等待立即结束、闩被摘除、`runChatLoop` 发起首次模型请求时拿到的信号已中止、回合以「已中断」收尾；别的流的 `abort` 不触发 | 同上 |
| B9 | R15：登记了失败的服务器被白名单拒绝 → 新文案；`deniedTools` 命中仍报「被禁止使用」；未登记的服务器文案不变；线协议名同样说明真实原因（B9d 直接给线协议名、B9e 经 `runTaskChatLoop` 真实链路、B9f 真机的连字符形状、B9g / B9h 归属精度）；编解码器本体的消毒出站与未知名透传由 W1 / W2（`llm-provider.test.ts`）锁 | 同上 |
| B10 | 真实 fork dist 产物：启动发现失败 → 回合起点重试成功 → 该回合工具进模型工具表、失败提示被撤回；「第一回合没有、第二回合有」由进程内用例 B7 覆盖（同一 config / ctx 连跑两回合） | fork 级（取数前先构建 `electron/dist`） |
| X4 | 重试应答的工具列表形状畸形（`{}` / 字符串）→ 不抛、登记保留、无 `mcp-discovery-recovered`、补一条 `mcp-discovery-failed`（整分支评审修复波；改前在 try 外抛 `tools.map is not a function`，登记已删、recovered 已发） | 同上 |
| B6c | R17 单飞全景：A 等待重试期间被本流 abort 中止收尾，B 共用同一次在途刷新拿到工具并正常收尾；全链只有两条 `mcp:listTools`（1 条启动发现 + 1 条两回合共用的重试）、工具只追加一次（整分支评审补锁；变异关掉单飞早退 → 红） | 同上 |
| W3 | 流式调用点的未知名透传：tools 面没有的线协议名照常产出 `tool_use`、不丢弃不改写（OpenAI 与 Anthropic 两条流式路径；整分支评审补锁——W2 只锁非流式 `chat()`，流式调用点变异下 W2 与 B9e 仍绿） | `llm-provider.test.ts` |

**门禁**：typecheck、lint、两个 workspace 的全量测试（依次各跑一遍，核对汇总行文件数与用例数）。

**真机验收（`momo-acceptance`）**：隔离实例 + 本地会过期的 MCP + mock 模型。首回合工具可用 → 空闲到会话过期 → 新回合工具仍可用，`main.log` 出现「远程 MCP 会话已失效，已重建会话」。

## 9. 已知限制

- 上游的会话空闲超时未知。甲是反应式的：每个空闲窗口后的第一个请求仍会多付一次往返（404 + 两次握手 + 重发）。不做保活。
- 只认「带会话 id 的 404」。用 400 或自定义错误码表达会话失效的服务器（不合规范）不在覆盖范围。
- `tools/call` 重试的前提是「404 = 请求没被处理」（规范语义）。上游处理完请求仍回 404 的话可能重复执行——官方 SDK 的客户端是同样的取舍。
- 一回合一进程的非常驻 runtime 没有「下一回合」，乙对它无感。快速会话的回合由 WarmPool 预热子进程服务（不是每回合各 fork 一个）：工具发现发生在预热子进程启动时（`agent.start` 时或上一回合进行中），启动发现失败的预热进程在它服务的第一个回合起点重试——真机 T3 / T4 实证（附录 C8）。
- 退避期内该服务器的工具不可用，但没有新提示（上一次失败提示仍然成立）。
- 服务器挂起不响应时，回合起点的重试最多等 30 秒（与启动发现同一个单请求上限）；退避保证最多 60 秒 / 5 分钟 / 15 分钟一次。**重试等待期间**「停止」生效（R16），主进程那边的 `mcp:listTools` 处理会继续跑完，无害。（2026-12-10 加注：boot 的启动期发现已改为独立预算——单 server 10s / 总 20s，不再是这里的 30s 单请求上限；本条说的是回合起点重试，仍 30s。见 `docs/specs/2026-12-10-agent-wake-reliability-design.md`。）
- 等待期间收到的中途补充会丢（R18）。这是回合入口既有窗口的同类问题（读记忆、沙箱探测阶段同样会丢），本次不治。
- 摘闩之后到 `runChatLoop` 注册 abort 监听器之间还有若干 `await`（读记忆等），这段窗口里点「停止」同样会丢消息、落到主进程 5 秒强杀——R16 只覆盖重试等待本身，不覆盖整段回合入口（与上一条中途补充的窗口同类）。
- 每个请求各有 30 秒超时，恢复路径最多 4 个 POST。这是既有类别（首次连接本来就是最多 3 个），不是新增风险。
- 「工具发现失败」提示只落库与日志，不在界面渲染（既有缺口：渲染层没有 `notice` 的消费者）。模型侧经 R15 的说明文案得知原因并被要求转告用户；界面呈现另立项。
- R15 的线协议名前缀反查取**第一个**前缀命中的登记项（不是最长匹配）：服务器名前缀嵌套时（如登记了 `ms` 与 `ms_q`，`mcp_ms_q_x` 对两者都命中）归到先登记的那个——此时两个服务器的工具都同样不可用，只影响文案里写的服务器名与括号内的原因，不影响白名单判定与工具可用性。

## 10. 文档联动

- 合入时在 `AGENTS.md`「架构关键点」加一条要点。
- 给缺陷报告方的反馈不在仓库内，结论见附录 A。

## 11. 做法比较

| 做法 | 能解决 | 代价 | 结论 |
|---|---|---|---|
| **甲 传输层会话恢复** | 会话过期、上游重启、负载均衡换实例；发现与 tools/call 都受益 | 改动集中在一个文件；不解决服务器短暂不可达 | 做 |
| **乙 回合起点补发现** | 启动时不可用、后来恢复 | 要动运行时的工具表与白名单（只在回合开始前变）；单独做解决不了回合中途的 `tools/call` 404 | 做 |
| 丙 池侧空闲驱逐或定时 ping | — | 要猜上游超时；保活持续灌客户代理的日志；重启也盖不住 | 不做 |

对缺陷报告三条建议的评价：① 重试的方向对，但必须重新 initialize，原样重发还是 404，400 不该重试；② 收敛探测路径不需要，本来就没有探测；③ 惰性重试即乙。

## 12. 留给实现者

- 测试文件命名与摆放（主进程单测放 `electron/tests/mcp/`、`electron/tests/agent/`，子目录镜像 `src/`）。
- 新增日志与错误文案的字段措辞（以本稿给出的文本为准，可微调标点）。
- 退避表与超时常量的命名和位置。
- `handshake()` 的参数形态（内部布尔参数或私有发送函数均可，满足 R2 / R4 即可）。
- 停止闩是否抽成可单测的小函数。
- 实现前看一眼 `electron/tests/setup/forks-ipc-guard.ts` 对进程 IPC 监听的约束，闩的监听器不得违反。

## 附录 A · 缺陷结论与证据摘要（2026-12-09）

**结论**：客户端问题。`HttpMcpClient` 没有实现规范 Session Management §4（带会话 id 的请求收到 404 必须重新 initialize）。

**证据**

1. 客户代理日志的请求体大小正好是 momo 请求的指纹（initialize=160B、notifications/initialized=66B、tools/list=58B，按现行源码算出）。2026-12-09 00:50:21（UTC）与主进程报错同一秒：

   | 时间 | 代理日志 | 对应请求 | 上游结果 |
   |---|---|---|---|
   | .394 | POST /mcp 58B | tools/list，带旧会话 id | 404 |
   | .930 | POST /mcp 160B | initialize（新连接） | 200 |
   | .937 | POST /mcp 66B | notifications/initialized | 202 |
   | .955 | POST /mcp 58B | tools/list，新会话 id | 200 |

   上游状态码是推断的（代理不记）；本地复现的同一序列实测如此。
2. 本地复现（仓库 `electron/dist` 的真实产物 + 客户未改动的 `proxy.js` + 会话会过期的模拟上游）逐项对上：`MCP tool discovery failed { serverName: 'jt-dap', error: '远程 MCP tools/list 失败：HTTP 404' }` → `工具 mcp:jt-dap:query_order 不在允许列表中` → 代理日志只有一行 POST、无任何报错 → 下一个 spawn 重建成功 → 同一进程再来一回仍失败 → 回合中途会话过期时 `远程 MCP tools/call 失败：HTTP 404`。
3. 报告里三处不成立：「日志无 404」不是证据（`proxy.js` 不记上游状态码，本地 404 分支也不打日志）；momo 不探测 `/sse`、`/.well-known`（那两个字符串属于 OAuth 发现模块）；压测每轮都是新会话，测不出旧会话的问题。

**没能确认的**：上游为什么丢会话（空闲超时、重启、负载均衡多实例）——上游不可达，5 次失败只有第 5 次落在代理日志的时间窗内。不影响修法。

**给报告方的反馈**

- 代理补「每个请求的响应状态码」日志，本地 404 分支也记一行。
- 「伪装探测路径」不用做。
- access_token 有效期 24 小时而 refresh_token 为空，到期后 `proxy.js` 会直接回 502（另一个故障，需要重新登录）。

## 附录 B · 独立评审后的修订（2026-12-09）

评审者以实施者视角读稿后提出两个问题、自行裁定了四处细节；逐条对照源码核实后的处置：

| 编号 | 修订 |
|---|---|
| R-P1 | **§6.1 伪代码有漏洞（评审查出）**：原稿「会话 id 没被换过就自己握手，否则直接重发」在并发时会漏——后到的请求在握手进行中发现会话 id 已被置空，会不带会话 id 重发，被要求会话的服务器回 400。改为 R3 的三种情形，A7 / A8 / A10 相应细化。 |
| R-P2 | **停止闩（R16 / G4）**：评审指出重试等待发生在 `runChatLoop` 的 abort 监听器注册之前，等待期间点停止会落到主进程 5 秒强杀，常驻进程上并发的其它回合一起被杀。处置：装停止闩并把信号经 `runChatLoop` 第 7 参传入。 |
| R-P3 | **中途补充（R18）**：同一窗口里的中途补充会丢。处置：不在本次范围，写进已知限制——接住它要在 `runChatLoop` 加补放钩子，且既有入口窗口同样会丢，应另立项治整个窗口。 |
| R-P4 | **R15 确认要做**（负责人 2026-12-09）。由「可选」转为正式裁定，B9 为必做回归锁。 |
| R-P5 | **单飞点上移（R17）**：原稿在 `mcp-bridge` 的重试函数上单飞，并发的回合起点各自合并会把同一批工具追加两次。改为在 `refreshFailedMcpDiscovery` 上单飞（重试与合并共用一次），多个到期服务器并行重试。 |
| R-P6 | **合并换新数组（R12）**、**等在失败握手上的请求直接抛同一个错误（R6）**：评审的自行裁定，采纳并写明。 |

## 附录 C · 实施期修订（2026-12-09）

| 编号 | 修订 |
|---|---|
| C1 | **R19 落地**：设计原文的「主进程侧不改 / 零改动」按实施修正——`runtime-spawner.ts` 新增 `mcp-discovery-recovered` 消费分支与待发列表按服务器去重（任务 4，提交 `36b5be7e`）。§3 反目标、§5、§6.2、§7 已就地加注。 |
| C2 | 任务 1–4 的实施期小项（A5 / A6 的测试落法、deferred minor 清单）以 SDD 台账 `.superpowers/sdd/2026-12-09-mcp-session-recovery/progress.md` 为准。 |
| C3 | 设计 §8 的 B10 按实际落法收窄：真实 fork 用例锁的是「启动发现失败 → 回合起点重试成功 → 该回合工具进模型工具表、失败提示被撤回」单回合流程；「第一回合没有、第二回合有」由进程内用例 B7（同一 config / ctx 连跑两回合）覆盖。 |
| C4 | fork 级锁与 CI：`describe.skipIf(!hasDist)` 让所有 fork 级锁在未构建 dist 时静默跳过。本分支基线（`073aca8e`）上只有打 `v*` 标签的 `build.yml`（先 test 后 build）；main 已于 2026-12-09 合入每次推送都跑的 `checks.yml`（`d4775be9`，先构建 `electron/dist` 再跑测试），本分支合入后推送 CI 上 fork 锁即生效。分支上还有只跑 Playwright 的 `e2e.yml`；`checks.yml` 的触发是 push 到 main 与 PR。本地与全量取数一律先构建 dist，锁正常生效。与既有 `runtime-boot-handshake-fork.test.ts` 同一模式。 |
| C5 | 任务 1–8 评审留下的 deferred minor 清单在 SDD 台账 `.superpowers/sdd/2026-12-09-mcp-session-recovery/progress.md`，由整分支评审统一裁定。 |
| C6 | 真机验收 D2（任务 11 修复）：R15 的说明文案在真实链路上进不去——工具不在本回合工具表时 `ToolNameCodec.decode` 查不到映射、线协议名原样透传，模型调用的是消毒后的名字，原拒绝分支只认 `mcp:` 内部名。修复：`llm-provider.ts` 导出消毒规则单源 `toWireToolName`（`ToolNameCodec` 改用它）；`mcp-bridge.ts` 导出 `listMcpDiscoveryFailures`；`doExecuteTool` 的拒绝分支对登记了失败的服务器按同一规则反查线协议名前缀，文案逐字不变、`deniedTools` 的拒绝不变。回归锁 B9d（直接给线协议名）/ B9e（经 `runTaskChatLoop` → `runChatLoop` 真实链路；provider 桩直接给出透传后的名字、不经编解码器——encode 表外兜底与 decode 透传两步由 W2 锁）/ W1（消毒规则单源）/ W2（编解码器透传两步）/ B9f（真机的连字符形状）/ B9g / B9h（归属精度）。§6.2 R15 已就地补注。 |
| C7 | 真机验收 D1（任务 11 改准，不改代码）：「工具发现失败」提示只落库与日志（`message_events` 的 `status_change` 带 `notice` 与 `mcpDiscoveryFailed`），渲染层没有 `notice` 的消费者——既有缺口，不是本分支引入；设计 §7 与消费面矩阵原陈述（「渲染层只渲染通用 notice 文本」）不成立，已改准；界面呈现另立项、不在本分支范围。§3 G3、§7、§9 已就地加注。 |
| C8 | 真机验收 O3（任务 11 改准）：快速会话的回合由 WarmPool 预热子进程服务，工具发现发生在预热子进程启动时（`agent.start` 时或上一回合进行中），不是每回合各做一次；启动发现失败的预热进程在它服务的第一个回合起点重试——真机 T3（重试仍失败，登记更新、提示照发）/ T4（重试成功，工具回到模型工具表、待发提示被撤回）实证。§9「一回合一进程……每回合重新发现」一句按此改准。 |
| C9 | **整分支评审的修复波（2026-12-09，提交 `1a05eb39` / `90a96ea6`）**：① 甲 1（握手失败后才到达的并发 404 被当成「会话已换好」、无会话重发拿到误导性的 HTTP 400）——404 分支补失效判定：第三种情形下若 `connected` 已被上次握手失败置 false，不再重发、以它自己的 404 走错误路径；A15（先红：`expected 400 to be 404`）/ A16（服务器重启成无状态时该分支仍成立——变异 `sessionRestored` 恒 false → 红）为证。② 甲 2（重试成功分支的 `tools.map` 在 try 外，主进程回畸形形状时抛 `tools.map is not a function`、而登记已删 / recovered 已发）——成功分支整体进 try 并校验 `Array.isArray(tools)`，畸形走既有失败路径；X4（先红后绿）为证。③ 测试补锁 B6c（R17 单飞全景——变异关掉单飞早退 → 红）与 W3（流式调用点未知名透传，OpenAI / Anthropic 两条路径——变异流式丢弃未知名 → 红；W2 只锁非流式）。④ 评审建议的 B3（fork 级用例加会话过期）**不做**：前提被代码核实证伪——boot 的 500 把池内客户端置 disconnected，回合起点重试经 `ensureMcpStarted` → `getOrStartMcp` 重建连接（`host-manager.ts` 的 `isConnected` 检查），旧会话 id 不会再次发出，「池内旧会话 404 → 重建」在该流程中不可达。 |
