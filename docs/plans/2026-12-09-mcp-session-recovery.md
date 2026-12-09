# MCP 会话恢复与回合起点补发现 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 远程 MCP 的会话被服务器终止后，客户端按规范就地重建并重试（甲）；常驻 runtime 进程在回合起点补做启动时失败的 MCP 工具发现（乙）。

**Architecture:** 甲只动 `HttpMcpClient` 一个类——`rpc()` 里「带会话 id 的请求收到 404」触发单飞重握手后重发一次，所有调用方无感。乙分三处：子进程侧 `mcp-bridge.ts` 登记发现失败并按退避重试，`runtime-entry.ts` 在回合起点把恢复出来的工具合并进白名单与可见面并装停止闩，主进程桥撤回已不成立的待发提示。

**Tech Stack:** TypeScript（Electron 主进程 CommonJS + runtime 子进程）、vitest（electron 套件跑在 Electron 二进制 node 模式）、Node `http` / `fetch`。

**Spec:** `docs/specs/2026-12-09-mcp-session-recovery-design.md`（下称「设计」；裁定编号 R1–R19、回归锁编号 A1–A14 / B1–B10 与本文一致）。消费面矩阵：`.omo/feature-matrices/2026-12-09-mcp-session-recovery.md`。

## Global Constraints

- 分支 `fix/mcp-session-recovery`，从 `main` 切出；Conventional Commits，提交说明用中文；**不动版本号**（修复不递增 alpha 号）。
- TypeScript strict：禁止 `any`、`@ts-ignore`、`as any`。源码注释用中文。
- `electron/src/main/agent/mcp-bridge.ts` 是子进程侧叶子模块，**不得 import `runtime-entry`**。
- `HttpMcpClient` 对外表面不变（`connect` / `isConnected` / `listTools` / `callTool` / `disconnect`）；`McpHttpError` 文案逐字不变（`远程 MCP ${method} 失败：HTTP ${status}`）。
- 回归锁只 mock 进程 / 网络边界（IPC、fetch），业务代码用真实实现；响应桩用真 `Response`。子进程下行消息用 `electron/tests/agent/child-ipc-sim.ts` 的 `emitChildIpcMessage` 投递，**不要** `process.emit('message', …)`（forks 池下会抛 TypeError，见 `tests/setup/forks-ipc-guard.ts`）。
- 先红后绿。落地即绿的锁（实现已先于用例完成）必须做变异验证：至少两种变异、每种恰好让目标用例变红、每次变异后 `git checkout -- <生产文件>` 还原并核对 `git status --porcelain`（实现尚未提交时先 `git add` 暂存实现，checkout 从索引还原），红 / 还原 / 绿的输出写进实现报告。
- electron 的测试一律 `cd electron && node scripts/test.mjs <文件>`；全量命令后面不加位置参数；两个 workspace 依次各跑一遍，核对汇总行的文件数与用例数。新 worktree 先 `cd electron && npx electron-rebuild -f -w better-sqlite3 -w keytar`，并在取数前 `cd electron && npx pnpm@9.0.0 build`。
- 测试的用户数据目录经 `AP_USER_DATA_DIR` 指到临时目录；跑前跑后核对 `~/.momo-studio/state.db-wal` 的修改时间没变。
- 命令统一写 `npx pnpm@9.0.0`。typecheck：`npx pnpm@9.0.0 typecheck`；lint：`npx pnpm@9.0.0 lint`（electron 的 lint 不扫 tests，测试文件手工 `cd electron && npx eslint <文件>`）。

## Review Focus

设计隐含、但最容易伤到使用者的五类输入——每条都钉在拥有那段代码的任务里：

1. **404 响应没有 body**（有些网关回空体，或流已被读过）——恢复不能因此中断。→ 任务 3 的 A14。
2. **重试拿到的是字符串 rejection，或子进程没有 IPC 通道**——登记的错误文本不能是 `"undefined"`，重试函数不能抛错。→ 任务 4 的 X1、X2。
3. **恢复出来的工具与已在可见面的工具重名**（并发回合共用一次刷新）——不能追加两次。→ 任务 5 的 B6。
4. **停止闩收到别的流的中止、或非中止类型的消息**——不能误触发。→ 任务 6 的 L2。
5. **失败次数远超退避表长度**——等待时间停在封顶值，不能变成 `NaN` 或负数。→ 任务 4 的 B3。

---

### Task 1: 甲——会话失效就地重建（核心路径）

**Files:**
- Modify: `electron/src/main/mcp/http-client.ts:63-77`（`connect`）、`:104-117`（`rpc`）
- Create: `electron/tests/mcp/http-client-session-recovery.test.ts`
- Create: `electron/tests/mcp/session-recovery-real-socket.test.ts`

**Interfaces:**
- Produces（类内私有，任务 2 要用）：`private handshake(): Promise<void>`；`private reestablishSession(): Promise<void>`（单飞）；私有字段 `private reestablishing: Promise<void> | null = null`。

- [ ] **Step 1: 写服务器桩与失败用例 A1**（`http-client-session-recovery.test.ts`）

夹具照 `electron/tests/mcp/http-client.test.ts` 头部（`vi.spyOn(globalThis, 'fetch')`、`cfg`）。新增有会话的服务器桩，任务 1–3 共用：

```ts
interface ReqLog { method: string; session: string | null; body: string }
/** 有会话的服务器桩：记录每个请求的 method 与携带的会话 id；缺会话头回 400、会话不存在回 404 */
function makeSessionServer() {
  const log: ReqLog[] = [];
  const sessions = new Set<string>();
  const hold: { initialize: Promise<void> | null; list: Promise<void> | null } = { initialize: null, list: null };
  let initCount = 0;
  let initStatus = 200;
  const respond = async (_url: unknown, init?: RequestInit): Promise<Response> => { // fetch 的 mock 收到 (url, init)
    const msg = JSON.parse(String(init?.body ?? '{}')) as { method: string; id?: number };
    const session = (init?.headers as Record<string, string> | undefined)?.['Mcp-Session-Id'] ?? null;
    log.push({ method: msg.method, session, body: String(init?.body) });
    if (msg.method === 'initialize') {
      initCount += 1;
      if (hold.initialize) await hold.initialize;
      if (initStatus !== 200) return new Response('boom', { status: initStatus });
      const id = `s-${initCount}`;
      sessions.add(id);
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: {}, capabilities: {} } }),
        { status: 200, headers: { 'content-type': 'application/json', 'Mcp-Session-Id': id } },
      );
    }
    if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let response: Response;
    if (session === null) response = new Response(null, { status: 400 });
    else if (!sessions.has(session)) response = new Response(null, { status: 404 });
    else {
      const result = msg.method === 'tools/list'
        ? { tools: [{ name: 'query', description: 'd', inputSchema: {} }] }
        : { content: [{ type: 'text', text: 'ok' }], isError: false };
      response = new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (hold.list && msg.method === 'tools/list') await hold.list; // 延迟应答，用来控制 404 到达的先后
    return response;
  };
  return {
    log, respond, hold,
    expireAll: () => sessions.clear(),
    setInitStatus: (s: number) => { initStatus = s; },
    methods: () => log.map((r) => r.method),
    sessionsOf: (method: string) => log.filter((r) => r.method === method).map((r) => r.session),
  };
}
```

```ts
it('A1 tools/list 带会话 id 收到 404 → 重新握手 → 用新会话 id 重发成功', async () => {
  const srv = makeSessionServer();
  fetchSpy.mockImplementation(srv.respond);
  const client = new HttpMcpClient(cfg);
  await client.connect();
  srv.expireAll();
  const tools = await client.listTools();
  expect(tools.map((t) => t.name)).toEqual(['query']);
  expect(client.isConnected).toBe(true);
  expect(srv.methods()).toEqual([
    'initialize', 'notifications/initialized', 'tools/list',
    'initialize', 'notifications/initialized', 'tools/list',
  ]);
  expect(srv.sessionsOf('initialize')).toEqual([null, null]);   // 两次握手都不带会话 id
  expect(srv.sessionsOf('tools/list')).toEqual(['s-1', 's-2']);  // 重发带的是新会话 id
  expect(srv.log[2]!.body).toBe(srv.log[5]!.body);                // 同一个请求体（同一个 JSON-RPC id）
});
```

```ts
it('A4 tools/call 带会话 id 收到 404 → 恢复后调用成功，服务器只执行一次', async () => {
  const srv = makeSessionServer();
  fetchSpy.mockImplementation(srv.respond);
  const client = new HttpMcpClient(cfg);
  await client.connect();
  srv.expireAll();
  await expect(client.callTool('query', {})).resolves.toEqual({
    content: [{ type: 'text', text: 'ok' }], isError: false,
  });
  expect(srv.methods()).toEqual([
    'initialize', 'notifications/initialized', 'tools/call',
    'initialize', 'notifications/initialized', 'tools/call',
  ]);
  // 第一次调用带旧会话 id，被 404 拒在会话校验；只有重发的那次带新会话 id、真正被执行
  expect(srv.sessionsOf('tools/call')).toEqual(['s-1', 's-2']);
});
```

- [ ] **Step 2: 写池级真实套接字用例 A13**（`session-recovery-real-socket.test.ts`）

DB 隔离照 `electron/tests/mcp/host-manager-edit.test.ts` 头部（`AP_USER_DATA_DIR` + `runMigrations()` + `closeDb()`）。不起 fetch 桩：用 `node:http` 在 `127.0.0.1` 起一个真实服务器，会话语义与上面的桩相同，另暴露 `expireAll()` 与 `statuses()`（每个请求的响应状态码，按序）。`registerMcpDefinition` 注册一条指向它的远程定义 `ms-real` 后：

```ts
it('A13 池内连接的会话过期后发现与调用透明成功，池内仍是同一客户端实例', async () => {
  const ws = 'ws-real';
  const cfgNow = getMcpConfig('ms-real')!;
  const first = await getOrStartMcp(ws, cfgNow);
  expect((await listMcpTools(ws, 'ms-real')).map((t) => t.name)).toEqual(['query']);
  server.expireAll();
  // 修复前：下面这行抛「远程 MCP tools/list 失败：HTTP 404」
  const second = await getOrStartMcp(ws, cfgNow);
  expect(second).toBe(first);                                        // 没有换成新客户端
  expect((await listMcpTools(ws, 'ms-real')).map((t) => t.name)).toEqual(['query']);
  expect((await callMcpTool(ws, 'ms-real', 'query', {})).text).toBe('ok');
  server.expireAll();
  expect((await callMcpTool(ws, 'ms-real', 'query', {})).text).toBe('ok'); // tools/call 同样恢复
  expect(server.statuses()).toEqual([200, 202, 200, 404, 200, 202, 200, 200, 404, 200, 202, 200]);
});
```

- [ ] **Step 3: 跑两个文件，确认红**

Run: `cd electron && node scripts/test.mjs tests/mcp/http-client-session-recovery.test.ts tests/mcp/session-recovery-real-socket.test.ts`
Expected: A1、A4、A13 失败，报错含 `远程 MCP tools/list 失败：HTTP 404` 或 `远程 MCP tools/call 失败：HTTP 404`。

- [ ] **Step 4: 实现 `handshake()` 与 `reestablishSession()`，改 `rpc()`**（`http-client.ts`）

- `handshake()`：把现 `connect()` 主体（initialize → 读 `mcp-session-id` → error 检查 → `notify('notifications/initialized', {})`）原样搬入，头注释写明「首次连接与会话重建共用」。
- `connect()`：`await this.handshake(); this.connected = true;` + 原有那行 `logger.info('远程 MCP 已连接', …)`（逐字不变）。
- `reestablishSession()`：单飞。首次调用时在同一段同步代码里置 `this.sessionId = null`（R2）并登记 `this.reestablishing`，其值为「`await this.handshake()`」的 Promise，`finally` 里把 `reestablishing` 置回 `null`。
- `rpc()`：`const sentWith = this.sessionId;` 记下请求发出时带的会话 id；`response.status === 404 && sentWith !== null` 且 `this.sessionId === sentWith` 时 `await this.reestablishSession()`，然后用同一个 `body` 重发一次；其余逻辑不动。

- [ ] **Step 5: 跑三个文件，确认绿且既有用例没打坏**

Run: `cd electron && node scripts/test.mjs tests/mcp/http-client-session-recovery.test.ts tests/mcp/session-recovery-real-socket.test.ts tests/mcp/http-client.test.ts`
Expected: 全过（含既有用例「HTTP 非 2xx 抛错且 isConnected=false」）。

- [ ] **Step 6: Commit**

```bash
git add electron/src/main/mcp/http-client.ts electron/tests/mcp/http-client-session-recovery.test.ts electron/tests/mcp/session-recovery-real-socket.test.ts
git commit -m "fix(mcp): HttpMcpClient 会话失效时就地重建并重试（规范 Session Management 第 4 款）"
```

---

### Task 2: 甲——并发与握手期间的等待

**Files:**
- Modify: `electron/src/main/mcp/http-client.ts`（`rpc` 签名、`handshake` 内的 `rpc` 调用）
- Test: `electron/tests/mcp/http-client-session-recovery.test.ts`

**Interfaces:**
- Consumes: 任务 1 的 `reestablishSession()`、`reestablishing`。
- Produces: `private async rpc(method: string, params: Record<string, unknown>, insideHandshake = false)`。

- [ ] **Step 1: 写四个失败用例**（同步点一律 `await vi.waitFor(() => expect(srv.methods()).toEqual([...]))`，不要用固定 sleep）

```ts
it('A7 并发：第二个请求的 404 在重握手进行中到达 → 等它换完，只握手一次，两个都用新会话 id 重发', async () => {
  const srv = makeSessionServer();
  fetchSpy.mockImplementation(srv.respond);
  const client = new HttpMcpClient(cfg);
  await client.connect();
  srv.expireAll();
  let release!: () => void;
  srv.hold.initialize = new Promise<void>((r) => { release = r; });
  const a = client.listTools();
  const b = client.listTools();
  // A 的 404 触发重握手并卡在 initialize；B 的 404 此时已到达
  await vi.waitFor(() => expect(srv.methods()).toEqual([
    'initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'initialize',
  ]));
  release();
  expect((await a).length).toBe(1);
  expect((await b).length).toBe(1);
  expect(srv.methods().filter((m) => m === 'initialize')).toHaveLength(2);     // 只重握手一次
  expect(srv.sessionsOf('tools/list')).toEqual(['s-1', 's-1', 's-2', 's-2']);   // 重发都带新会话 id
});

it('A8 并发：第二个请求的 404 在重握手完成之后到达 → 不重复握手，直接用新会话重发', async () => {
  const srv = makeSessionServer();
  fetchSpy.mockImplementation(srv.respond);
  const client = new HttpMcpClient(cfg);
  await client.connect();
  srv.expireAll();
  let release!: () => void;
  srv.hold.list = new Promise<void>((r) => { release = r; });   // B 的 404 被扣住
  const b = client.listTools();                                   // B 带旧会话 id 发出
  await vi.waitFor(() => expect(srv.sessionsOf('tools/list')).toEqual(['s-1']));
  srv.hold.list = null;
  expect((await client.listTools()).length).toBe(1);              // A 走完整个恢复
  release();                                                      // B 的 404 这才到达
  expect((await b).length).toBe(1);
  expect(srv.methods().filter((m) => m === 'initialize')).toHaveLength(2);     // 没有第二次重握手
  expect(srv.sessionsOf('tools/list')).toEqual(['s-1', 's-1', 's-2', 's-2']);
});

it('A9 握手进行中到达的新请求等握手完成后才发出', async () => {
  const srv = makeSessionServer();
  fetchSpy.mockImplementation(srv.respond);
  const client = new HttpMcpClient(cfg);
  await client.connect();
  srv.expireAll();
  let release!: () => void;
  srv.hold.initialize = new Promise<void>((r) => { release = r; });
  const a = client.listTools();
  // 先等 A 的 404 触发重握手、卡在 initialize，再发新请求——同一同步块里发出的请求带的是旧会话 id，那是另一种情形
  await vi.waitFor(() => expect(srv.methods()).toEqual([
    'initialize', 'notifications/initialized', 'tools/list', 'initialize',
  ]));
  const callP = client.callTool('query', {});
  expect(srv.sessionsOf('tools/call')).toEqual([]);        // 此刻还没发出去
  release();
  await a;
  await expect(callP).resolves.toEqual({ content: [{ type: 'text', text: 'ok' }], isError: false });
  expect(srv.sessionsOf('tools/call')).toEqual(['s-2']);   // 发出去时带的是新会话 id
});

it('A10 握手失败时，等在它上面的请求直接抛同一个错误，不发请求', async () => {
  // 同 A9 的前半段，另加 srv.setInitStatus(500)，release 之后：
  await expect(a).rejects.toThrow(/远程 MCP initialize 失败：HTTP 500/);
  await expect(callP).rejects.toThrow(/远程 MCP initialize 失败：HTTP 500/);
  expect(srv.sessionsOf('tools/call')).toEqual([]);        // 没有发出去
  expect(client.isConnected).toBe(false);
  expect(srv.methods().filter((m) => m === 'initialize')).toHaveLength(2); // 没有第二次重握手
});
```

- [ ] **Step 2: 跑文件，确认红**

Run: `cd electron && node scripts/test.mjs tests/mcp/http-client-session-recovery.test.ts`
Expected: A7、A9、A10 失败（不带会话 id 的请求被桩回 400）；A8 可能已绿。

- [ ] **Step 3: 实现 R3 / R4**

`rpc()` 开头：`if (!insideHandshake && this.reestablishing !== null) await this.reestablishing;`。404 分支改成三种情形——`this.sessionId === sentWith` 则 `await this.reestablishSession()`；否则 `this.reestablishing !== null` 则 `await this.reestablishing`；否则直接重发。`handshake()` 里的 `rpc('initialize', …, true)` 传 `true` 跳过等待（`notify` 只被握手调用，不需要等）。

- [ ] **Step 4: 跑两个文件确认绿**

Run: `cd electron && node scripts/test.mjs tests/mcp/http-client-session-recovery.test.ts tests/mcp/session-recovery-real-socket.test.ts`
Expected: 全过。

- [ ] **Step 5: A8 的变异验证**（落地即绿）

两种变异，每种都应让 A8 变红：① 把 404 分支里 `this.sessionId === sentWith` 改成恒真（B 也发起握手，A8 出现第三次 initialize）；② 在重发前加一行 `this.sessionId = sentWith;`（重发带回了旧会话 id，再次 404）。每次变异后 `git checkout -- electron/src/main/mcp/http-client.ts` 还原，核对 `git status --porcelain` 只剩测试文件。输出写进实现报告。

- [ ] **Step 6: Commit**

```bash
git add electron/src/main/mcp/http-client.ts electron/tests/mcp/http-client-session-recovery.test.ts
git commit -m "fix(mcp): 会话重建单飞——并发 404 共用一次握手，握手期间到达的请求先等握手完成"
```

---

### Task 3: 甲——边界、不触发恢复的状态码、日志

**Files:**
- Modify: `electron/src/main/mcp/http-client.ts`（404 分支内一行、`reestablishSession` 的失败路径与日志、相关注释）
- Test: `electron/tests/mcp/http-client-session-recovery.test.ts`

**Interfaces:**
- Consumes: 任务 1、2 的 `rpc()`。
- Produces: 无新签名。

- [ ] **Step 1: 写用例**

| 用例 | 断言 |
|---|---|
| A2 | `setInitStatus(404)` 后 `connect()` → 抛 `McpHttpError` 且 `status === 404`、`client.isConnected === false`、`fetchSpy` 只调用 1 次 |
| A3 | 服务器不发会话头（`initialize` 响应不带 `Mcp-Session-Id`）且 `tools/list` 回 404 → 抛 `McpHttpError(404)`、`isConnected === false`、`fetchSpy` 共 3 次、无第二次 initialize |
| A5 | 恢复中的 `initialize` 分别回 500 / 401 / 网络错误 → 抛握手自己的错误、`isConnected === false`、总请求数恰为 4。网络错误的一次性注入要排成 FIFO 两个再放行第 4 次 fetch（重握手的 initialize）——按字面只排一个会被更早的请求消费，拒绝落不到恢复路径上 |
| A5b | 并发：两个请求带同一旧会话 id 同时 404（同 A7 的前半段），重握手回 500 → 两个请求都以 `/远程 MCP initialize 失败：HTTP 500/` 拒绝，`srv.sessionsOf('tools/list')` 仍是 `['s-1', 's-1']`（等在握手上的那个没有重发），initialize 共 2 次，`isConnected === false` |
| A6 | 恢复成功但重发仍 404（用桩的 `hold.notify` 开关在通知应答前插入 `expireAll()`——纯微任务时序下，测试代码插不进「握手完成 → 重发」之间）→ 抛 `McpHttpError` 且 `status === 404`、`isConnected === false`、initialize 共 2 次 |
| A11 | 带会话 id 的 `tools/list` 分别回 400 / 401 / 403 / 500 → 各自抛错、`isConnected === false`、`fetchSpy` 共 3 次（没有重试） |
| A12 | `vi.spyOn(logger, 'info')`：恢复后有一条消息为 `'远程 MCP 会话已失效，已重建会话'`；全部 info 调用的参数 `JSON.stringify` 后不含 `cfg.url` 与 `cfg.headers.Authorization` |
| A14 | 404 分两种形态各来一次——body 是带 `cancel` spy 的 `ReadableStream` 的真 `Response`；无 body 的假对象 `{ ok: false, status: 404, headers: new Headers() }` → 恢复都成功，前一种的 `cancel` spy 被调用 |
| A9 / A10 加固 | A9 末尾补一条完整的 `srv.methods()` 序列断言，`tools/call` 排在第二个 `notifications/initialized` 之后（锁的是「等握手完成」的「完成」）；A10 把 `a` 与 `callP` 的拒绝原因接出来做 `toBe`（R6 的「同一个错误」是同一个对象，不只是同文案） |
| 文件头 | 测试文件的头注释改成覆盖任务 1–3（现在只写了任务 1） |

- [ ] **Step 2: 跑文件**

Run: `cd electron && node scripts/test.mjs tests/mcp/http-client-session-recovery.test.ts`
Expected: A12 失败（日志行还没加）、A14 的 spy 断言失败、A5 的网络错误变体失败（握手失败的 `connected = false` 兜底还没加）；其余用例应已绿——它们是落地即绿的锁，走 Step 4 的变异验证。

- [ ] **Step 3: 实现 R6 / R7 / R8**

404 分支进入后先 `void response.body?.cancel().catch(() => undefined);`；`reestablishSession()` 握手成功后记 `logger.info('远程 MCP 会话已失效，已重建会话', { name: this.config.name })`。
**R6（任务 1 评审查出的计划缺口）**：`rpc()` 在 `await this.send(body)` 处因 fetch 拒绝 / 超时抛出时，不经过它自己的 `connected = false`——所以 `reestablishSession()` 必须在自己的失败路径上兜底：握手以任何方式失败（HTTP 非 2xx、fetch 拒绝或超时、JSON-RPC error）都先置 `this.connected = false` 再原样抛出。同时把 `connect()` 与 `sessionId` 字段上「失败置 disconnected 并抛错」「null = 无状态服务器不发」两处注释改准（R6 评审次要项 1、6）。

- [ ] **Step 4: 变异验证（落地即绿的锁）**

| 变异（每次只做一种，做完还原） | 应变红 |
|---|---|
| 去掉 `sentWith !== null` 条件 | A2、A3 |
| 重发仍非 2xx 时再恢复一次（去掉次数上限） | A6 |
| 把恢复条件从 `status === 404` 放宽成 `!response.ok` | A11 |
| `reestablishSession()` 里吞掉握手错误（`catch` 后不重抛） | A5 |
| 去掉 `response.body?.cancel()` 那行 | A14 |
| 把 404 分支里的 `await this.reestablishing` 改成 `await this.reestablishing.catch(() => undefined)` | A5b |

红 / 还原 / 绿的输出写进实现报告。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/mcp/http-client.ts electron/tests/mcp/http-client-session-recovery.test.ts
git commit -m "fix(mcp): 会话恢复的边界锁——不带会话 id 的 404 不重试、握手失败不吞、恢复日志不带地址与凭据"
```

---

### Task 4: 乙——桥的两端：失败登记、退避重试、撤回待发提示

**Files:**
- Modify: `electron/src/main/agent/mcp-bridge.ts`
- Modify: `electron/src/main/agent/runtime-spawner.ts:11`（文件头消息清单注释）、`:322-334`（待发列表）、`:423-434`（消息分支）
- Create: `electron/tests/agent/mcp-discovery-retry.test.ts`
- Test: `electron/tests/agent/mcp-discovery-notice.test.ts`（追加）

**Interfaces:**
- Produces（`mcp-bridge.ts` 导出）:

```ts
export type McpDiscoveryRetryConfig = Pick<RuntimeConfig, 'workspaceId' | 'mcpNames'>;
/** 同步判断：有没有「登记了失败、仍在配置里、退避已到期」的服务器 */
export function hasDueMcpDiscoveryRetry(config: McpDiscoveryRetryConfig): boolean;
/** 对到期的服务器并行各重试一次；返回恢复出来的工具定义；永不抛错 */
export function retryFailedMcpDiscovery(config: McpDiscoveryRetryConfig): Promise<LLMToolDef[]>;
/** 最近一次发现失败的错误文本；没有登记返回 null */
export function mcpDiscoveryFailureOf(mcpName: string): string | null;
export function __resetMcpDiscoveryStateForTest(): void;
export function __setMcpDiscoveryClockForTest(now: () => number): void;
```

- Produces（线协议，追加型）: 子进程 → 主进程 `{ type: 'mcp-discovery-recovered'; serverName: string }`。

- [ ] **Step 1: 写子进程侧的失败用例**（`mcp-discovery-retry.test.ts`）

夹具：`beforeEach` 里 `__resetMcpDiscoveryStateForTest()`、`__setMcpDiscoveryClockForTest(() => clock)`（`clock` 是用例可改的局部变量）、把 `process.send` 换成「把消息推进 `sent` 数组并返回 true」的函数（还原照 `electron/tests/agent/cycle-turn-start.test.ts` 的 `originalSend` 做法）。应答一律 `emitChildIpcMessage({ id, … })`，`id` 取 `sent` 里最近一条 `mcp:listTools` 的 `id`；发出到应答之间用 `await vi.waitFor(() => expect(sent.filter(isList)).toHaveLength(n))` 同步。`cfg = { workspaceId: 'ws', mcpNames: ['ms'] }`。

| 用例 | 断言 |
|---|---|
| B1 | `discoverMcpTools(cfg)` 应答 `{ id, error: '连不上' }` → `mcpDiscoveryFailureOf('ms') === '连不上'`、`hasDueMcpDiscoveryRetry(cfg) === true`；随后 `retryFailedMcpDiscovery(cfg)` 应答 `{ id, tools: [{ name: 'query', description: 'd', inputSchema: {} }] }` → 返回 `[{ name: 'mcp:ms:query', description: 'd', inputSchema: {} }]`、`mcpDiscoveryFailureOf('ms') === null`；重试成功**没有**再发 `mcp-discovery-failed`，发了一条 `{ type: 'mcp-discovery-recovered', serverName: 'ms' }` |
| B2 | 重试应答 `{ id, error: '还是连不上' }` → 返回 `[]`、`mcpDiscoveryFailureOf('ms') === '还是连不上'`、发了一条 `mcp-discovery-failed`（`serverName` / `error` 精确）、此刻 `hasDue === false` |
| B3 | 时钟：启动失败后立即到期；重试失败后 `+59_999` 不到期、`+60_000` 到期；再失败 → 冷却 `300_000`；再失败 → `900_000`；再失败两次 → 仍是 `900_000`（封顶） |
| B4 | `mcpNames: ['a', 'b']` 两个都登记失败：调用重试后、任何应答之前，两条 `mcp:listTools` 都已发出 |
| X1 | `process.send` 桩对 `mcp:listTools` 消息同步抛出字符串 `'boom'`（其余消息照常返回 true）→ `discoverMcpTools` 不抛；登记文本与上报的 `mcp-discovery-failed.error` 都是 `'boom'`，不是 `'undefined'` |
| X2 | `process.send` 为 `undefined` 时调 `retryFailedMcpDiscovery` → 不抛、返回 `[]`、登记文本含「工具发现不可用」 |
| X3 | 登记了 `ms` 的失败但 `mcpNames: []` → `hasDue === false`、不发请求 |

- [ ] **Step 2: 写主进程侧的失败用例**（追加到 `mcp-discovery-notice.test.ts`，沿用其 `setupHandler` 与用例 C 的落库断言流程）

| 用例 | 断言 |
|---|---|
| F. 去重 | 同一 `serverName` 连报两次（`error` 不同）→ start chunk 后该消息只有**一条** `mcpDiscoveryFailed` 事件，`error` 是后一次的 |
| G. 撤回 | 先报 `mcp-discovery-failed`，再 `handler({ type: 'mcp-discovery-recovered', serverName: 'broken-mcp' })` → start chunk 后没有该 server 的事件；缺 `serverName` / 未知 `serverName` → 不崩、不影响别的待发项 |
| H. 契约 | `process.send` 桩：`mcp:listTools` 请求由测试应答（第一次 `{ id, error }`、第二次 `{ id, tools }`），其余消息原样转交真实 handler。真实 `discoverMcpTools(cfg)` → 真实 `retryFailedMcpDiscovery(cfg)` → start chunk 后没有 `mcpDiscoveryFailed` 事件 |

- [ ] **Step 3: 跑两个文件，确认红**

Run: `cd electron && node scripts/test.mjs tests/agent/mcp-discovery-retry.test.ts tests/agent/mcp-discovery-notice.test.ts`
Expected: 子进程侧用例因导出不存在而失败；F、G、H 失败。

- [ ] **Step 4: 实现 `mcp-bridge.ts`**

- 模块级：`discoveryFailures: Map<string, { error: string; failures: number; nextRetryAt: number }>`、`MCP_DISCOVERY_RETRY_BACKOFF_MS = [60_000, 300_000, 900_000]`、`nowMs()`（测试可注入，缺省 `Date.now`）。
- `discoverMcpTools` 的 catch 分支抽成 `reportDiscoveryFailure(mcpName, err)`：错误文本用 `err instanceof Error && err.message !== '' ? err.message : String(err)` 收敛；`failures` 加一；`nextRetryAt` 在 `failures === 1` 时为 `0`，否则 `nowMs() + MCP_DISCOVERY_RETRY_BACKOFF_MS[Math.min(failures - 2, MCP_DISCOVERY_RETRY_BACKOFF_MS.length - 1)]`；stderr 一行与 `mcp-discovery-failed` 消息**逐字保持原样**。
- `hasDueMcpDiscoveryRetry` / `retryFailedMcpDiscovery` / `mcpDiscoveryFailureOf` 按接口块实现；重试用 `Promise.all` 并行、逐个 `try/catch`，成功分支删登记并发 `mcp-discovery-recovered`。

- [ ] **Step 5: 实现 `runtime-spawner.ts` 的两个分支**

- `mcp-discovery-failed`：入待发列表前按 `serverName` 去重（已有则原地替换 `error`）。把测试文件里「实现里没有去重，目前会重复」的过期注释改准。
- 紧随其后新增 `mcp-discovery-recovered` 分支：从待发列表移除该 `serverName` 的全部条目；确实移除了才记一条 `logger.info('MCP tool discovery recovered（已撤回待发提示）', { assignmentId, serverName })`。

- [ ] **Step 6: 跑三个文件确认绿**

Run: `cd electron && node scripts/test.mjs tests/agent/mcp-discovery-retry.test.ts tests/agent/mcp-discovery-notice.test.ts tests/agent/mcp-spawner-bridge.test.ts`
Expected: 全过（含原有 A–E 用例）。

- [ ] **Step 7: Commit**

```bash
git add electron/src/main/agent/mcp-bridge.ts electron/src/main/agent/runtime-spawner.ts electron/tests/agent/mcp-discovery-retry.test.ts electron/tests/agent/mcp-discovery-notice.test.ts
git commit -m "feat(mcp): 发现失败按退避登记并可在回合起点重试；重试成功撤回待发的失败提示"
```

---

### Task 5: 乙——runtime 侧的刷新、合并与回合入口接线

**Files:**
- Modify: `electron/src/main/agent/runtime-entry.ts:542`（`unionDynamicToolNames` 旁）、`:2786`（`runTaskChatLoop`）
- Create: `electron/tests/agent/mcp-turn-start-refresh.test.ts`

**Interfaces:**
- Consumes: 任务 4 的 `hasDueMcpDiscoveryRetry` / `retryFailedMcpDiscovery`。
- Produces:

```ts
/** 回合起点补发现：合并到启动时的 config 与 ctx；永不抛错 */
export function refreshFailedMcpDiscovery(config: RuntimeConfig, ctx: RuntimeContext): Promise<void>;
export function __resetMcpRefreshForTest(): void;
```

- [ ] **Step 1: 搭夹具并写失败用例**（`mcp-turn-start-refresh.test.ts`）

夹具照抄 `electron/tests/agent/cycle-turn-start.test.ts` 里「runTaskChatLoop 接线锁」一组（`vi.mock('electron')`、`vi.mock` llm-provider、`stubMemoryProvider`、`makeRunConfig` / `makeRunContext`、`vi.useFakeTimers`、`__setMemoryProviderForTest`），外加任务 4 的 `process.send` 记录桩与 `emitChildIpcMessage` 应答；`afterEach` 里 `__resetMcpDiscoveryStateForTest()` 与 `__resetMcpRefreshForTest()`。`makeRunConfig({ mcpNames: ['ms'], allowedTools: ['read_file'] })`。

| 用例 | 断言 |
|---|---|
| B5 合并 | 先让真实 `discoverMcpTools(config)` 失败一次；调 `refreshFailedMcpDiscovery(config, ctx)` 并应答工具 → `config.allowedTools` 含 `'mcp:ms:query'` 与 `'read_file'`；`ctx.tools` 含该工具；两者都换成了新数组，调用前留的旧引用内容不变；`deniedTools: ['mcp:ms:*']` 时白名单并入但 `ctx.tools` 不含 |
| B6a 零开销 | 没有登记时调用 → `process.send` 没有收到任何 `mcp:listTools` |
| B6b 单飞 | 并发调两次 → 只发一条 `mcp:listTools`；`ctx.tools` 里 `mcp:ms:query` 只出现一次 |
| B7 接线锁 | 真实 `runTaskChatLoop`：`chatStream` 桩在首次请求时断言 `tools` 参数含 `mcp:ms:query`，并产出一次 `{ type: 'tool_use', toolCall: { id: 'c1', name: 'mcp:ms:query', arguments: {} } }`；对随之而来的 `mcp:callTool` 应答 `{ id, result: 'ok', isError: false }`；断言 `tool_result` chunk 的 `success === true` 且 `result` 不含「不在允许列表中」。同一个 `config` / `ctx` 连跑两个回合，两回合都成立 |

- [ ] **Step 2: 跑文件，确认红**

Run: `cd electron && node scripts/test.mjs tests/agent/mcp-turn-start-refresh.test.ts`
Expected: 全部失败（`refreshFailedMcpDiscovery` / `__resetMcpRefreshForTest` 未导出）。

- [ ] **Step 3: 实现 `refreshFailedMcpDiscovery` 并接线**

- 单飞：模块级 `refreshInFlight: Promise<void> | null`；已有刷新在进行 → 等它；没有到期的重试且没有 → 直接返回；否则发起一次「`retryFailedMcpDiscovery` + 合并」，`finally` 清空。
- 合并：`config.allowedTools = unionDynamicToolNames(config.allowedTools, recovered, new Set(getAllToolDefs(ctx.toolModules).map((t) => t.name)))`；`ctx.tools = [...ctx.tools, ...filterVisibleToolDefs(recovered, config.allowedTools, config.deniedTools)` 里名字不在原 `ctx.tools` 的项]。整体 `try/catch`，异常只写一行 stderr。
- 接线：`runTaskChatLoop` 里 `applyCycleCtxFromTaskConfig(cfg);` 之后加 `await refreshFailedMcpDiscovery(config, ctx);`，注释写明「必须早于下方 `taskConfig` / `runCtx` 的浅拷贝」并指向 B7。

- [ ] **Step 4: 跑两个文件确认绿**

Run: `cd electron && node scripts/test.mjs tests/agent/mcp-turn-start-refresh.test.ts tests/agent/cycle-turn-start.test.ts`
Expected: 全过（既有接线锁不受影响）。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/runtime-entry.ts electron/tests/agent/mcp-turn-start-refresh.test.ts
git commit -m "feat(mcp): 常驻 runtime 在回合起点补做失败的 MCP 工具发现，恢复的工具并入白名单与可见面"
```

---

### Task 6: 乙——停止闩

**Files:**
- Create: `electron/src/main/agent/turn-abort-latch.ts`
- Modify: `electron/src/main/agent/runtime-entry.ts`（`refreshFailedMcpDiscovery` 签名、`runTaskChatLoop` 的接线段与 `:2875` 的第 7 参）
- Create: `electron/tests/agent/turn-abort-latch.test.ts`
- Test: `electron/tests/agent/mcp-turn-start-refresh.test.ts`

**Interfaces:**
- Produces:

```ts
// turn-abort-latch.ts
export interface TurnAbortLatch { readonly signal: AbortSignal; detach(): void }
/** 只认「type === 'abort' 且 streamSessionId 等于本流」的消息；命中即 abort */
export function createTurnAbortLatch(streamSessionId: string): TurnAbortLatch;
// runtime-entry.ts（签名变更）
export function refreshFailedMcpDiscovery(config: RuntimeConfig, ctx: RuntimeContext, signal?: AbortSignal): Promise<void>;
```

- [ ] **Step 1: 写失败用例**

| 用例 | 断言 |
|---|---|
| L1（`turn-abort-latch.test.ts`） | 创建后 `process.listeners('message').length` 加一、`detach()` 后回到原数；`emitChildIpcMessage({ type: 'abort', streamSessionId: 's1' })` → `signal.aborted === true` |
| L2 | `streamSessionId` 不同、或 `type` 不是 `abort` → 不触发；`detach()` 之后再投递本流的 abort → 不触发 |
| B8（`mcp-turn-start-refresh.test.ts`） | 登记一次到期失败；`process.send` 桩收到 `mcp:listTools` 后**不应答**；起 `runTaskChatLoop`；等请求发出后 `emitChildIpcMessage({ type: 'abort', streamSessionId: <本回合> })`；`chatStream` 桩断言收到的 `signal.aborted === true`；回合结束后应答 `{ id, tools: [{ name: 'query', description: 'd', inputSchema: {} }] }`，`await vi.waitFor(() => expect(ctx.tools.map((t) => t.name)).toContain('mcp:ms:query'))`——刷新本身没有被这次停止取消（R17） |

- [ ] **Step 2: 跑两个文件，确认红**

Run: `cd electron && node scripts/test.mjs tests/agent/turn-abort-latch.test.ts tests/agent/mcp-turn-start-refresh.test.ts`
Expected: L1 / L2 因模块不存在失败；B8 因 `signal.aborted === false` 失败。

- [ ] **Step 3: 实现**

- `turn-abort-latch.ts`：`AbortController` + 一个 `process.on('message')` 监听器，按接口块语义实现；`detach()` 用 `process.off`。
- `refreshFailedMcpDiscovery`：等待改成可被 `signal` 中止——`signal` 已中止直接返回，否则 `Promise.race([刷新, 中止])`；刷新本身不受影响（R17）。
- `runTaskChatLoop`：刷新前 `const latch = createTurnAbortLatch(streamSessionId);`，`try { await refreshFailedMcpDiscovery(config, ctx, latch.signal); } finally { latch.detach(); }`；调 `runChatLoop` 时第 7 参由 `undefined` 换成 `latch.signal`，把那行「暂无外部 abort_dispatch event 监听」的注释改准。

- [ ] **Step 4: 跑四个文件确认绿**

Run: `cd electron && node scripts/test.mjs tests/agent/turn-abort-latch.test.ts tests/agent/mcp-turn-start-refresh.test.ts tests/agent/cycle-turn-start.test.ts tests/agent/abort-inflight-tool.test.ts`
Expected: 全过。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/turn-abort-latch.ts electron/src/main/agent/runtime-entry.ts electron/tests/agent/turn-abort-latch.test.ts electron/tests/agent/mcp-turn-start-refresh.test.ts
git commit -m "feat(mcp): 回合起点补发现的等待期间停止照常生效——停止闩经 runChatLoop 外部中止信号走既有中断路径"
```

---

### Task 7: R15——发现失败的工具被调用时说明原因

**Files:**
- Modify: `electron/src/main/agent/tools/shared/permission.ts:18-34`
- Modify: `electron/src/main/agent/runtime-entry.ts:3100`（`assertToolAllowed` 调用处）
- Test: `electron/tests/agent/tools/shared/permission.test.ts`（追加）、`electron/tests/agent/mcp-turn-start-refresh.test.ts`（追加）

**Interfaces:**
- Produces: `export class ToolNotAllowedError extends Error { constructor(readonly toolName: string) }`（文案逐字为 `` `工具 ${toolName} 不在允许列表中` ``，`name = 'ToolNotAllowedError'`）。

- [ ] **Step 1: 写失败用例**

| 用例 | 断言 |
|---|---|
| P1（`permission.test.ts`） | 白名单不含时抛出的是 `ToolNotAllowedError`，`toolName` 与 message 与改前一致；`deniedTools` 命中时抛的**不是** `ToolNotAllowedError` |
| B9a | 真实 `doExecuteTool`：登记了 `ms` 的发现失败、`allowedTools: ['read_file']`，调 `mcp:ms:query` → 抛错文案为 `MCP "ms" 的工具本回合不可用：工具发现失败（连不上）。请把这个情况告诉用户，不要重复调用。` |
| B9b | 同上但 `deniedTools: ['mcp:ms:*']` → 仍抛「被禁止使用」 |
| B9c | 没有登记失败的服务器 → 仍抛「工具 mcp:other:query 不在允许列表中」 |

- [ ] **Step 2: 跑三个文件，确认红**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shared/permission.test.ts tests/agent/mcp-turn-start-refresh.test.ts tests/agent/runtime-whitelist.test.ts`
Expected: P1、B9a 失败；B9b、B9c 落地即绿。

- [ ] **Step 3: 实现**

`permission.ts` 第 31 行改抛 `ToolNotAllowedError`。`doExecuteTool` 把 `assertToolAllowed(name, config)` 包进 `try/catch`：捕获到 `ToolNotAllowedError`、工具名以 `mcp:` 开头、且 `mcpDiscoveryFailureOf(<server>)` 非 `null` 时，抛 `` new Error(`MCP "${server}" 的工具本回合不可用：工具发现失败（${failure}）。请把这个情况告诉用户，不要重复调用。`) ``；否则原样重抛。`<server>` 取 `name.split(':')[1]`。

- [ ] **Step 4: 跑三个文件确认绿；B9b / B9c 做变异验证**

变异 ① 不看错误类型（任何错误都换文案）→ B9b 变红；变异 ② 去掉「登记了失败」这一条件 → B9c 变红。每次还原并核对 `git status --porcelain`。

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shared/permission.test.ts tests/agent/mcp-turn-start-refresh.test.ts tests/agent/runtime-whitelist.test.ts`
Expected: 全过。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/tools/shared/permission.ts electron/src/main/agent/runtime-entry.ts electron/tests/agent/tools/shared/permission.test.ts electron/tests/agent/mcp-turn-start-refresh.test.ts
git commit -m "fix(mcp): 发现失败的 MCP 工具被调用时说明原因，不再报成权限口吻的「不在允许列表中」"
```

---

### Task 8: fork 级端到端锁

**Files:**
- Create: `electron/tests/agent/mcp-turn-start-refresh-fork.test.ts`

**Interfaces:**
- Consumes: `spawnForAgent`、`__setRuntimeEntryPathForTest`（`runtime-spawner.ts`）；`registerMcpDefinition`（`host-manager.ts`）；`getMessageByStreamSessionId`、`listEventsByMessage`。

- [ ] **Step 1: 构建 dist**

Run: `cd electron && npx pnpm@9.0.0 build`
Expected: 成功（本任务锁的是编译产物 + 生产 spawn 链）。

- [ ] **Step 2: 写用例**（夹具照 `electron/tests/agent/runtime-boot-handshake-fork.test.ts`：`describe.skipIf(!hasDist)`、临时 `AP_USER_DATA_DIR`、`startFailingLlm` 的写法与 `waitForChunk`）

两个本地服务器：一个 MCP 服务器（会话语义同任务 1，另带 `setFailToolsList(boolean)` 开关，开着时 `tools/list` 回 500），一个把收到的 POST 请求体记进数组并恒回 400 的 LLM 端点。`registerMcpDefinition` 注册 `ms-fork`；`runtimeConfig.mcpNames = ['ms-fork']`。

```ts
it('B10 启动时发现失败、回合开始前服务器恢复 → 该回合发给模型的工具表里有这个工具，且没有落失败提示', async () => {
  mcpServer.setFailToolsList(true);
  const runtime = await spawnForAgent({ assignmentId: 'inst-fork', runtimeConfig, onChunk: (c) => chunks.push(c), onExit: vi.fn() });
  mcpServer.setFailToolsList(false);
  runtime.child.send({ type: 'task-config', taskId: null, executionSessionId: 'sess-fork', body: 'x', streamSessionId: 'ss-fork-1', mentions: [], maxToolCalls: 3 });
  await waitForChunk(chunks, 'end', 20_000);
  const bodies = llmServer.recordedBodies();
  expect(bodies.length).toBeGreaterThan(0);
  for (const raw of bodies) {
    const names = (JSON.parse(raw).tools ?? []).map((t: { function: { name: string } }) => t.function.name);
    expect(names).toContain('mcp_ms-fork_query');    // 线协议名：冒号消毒成下划线
  }
  const messageId = getMessageByStreamSessionId('ss-fork-1')?.id;
  expect(messageId).toBeDefined();
  expect(listEventsByMessage(messageId!).filter((e) => e.payload.mcpDiscoveryFailed !== undefined)).toEqual([]);
  runtime.child.kill();
}, 45_000);
```

- [ ] **Step 3: 变异验证**（B10 落地即绿；每次变异后重建 dist，做完 `git checkout -- <生产文件>` 还原并核对 `git status --porcelain`）

| 变异 | 应红的原因 |
|---|---|
| 注释掉 `runTaskChatLoop` 里的 `refreshFailedMcpDiscovery` 接线 | 回合起点没有重试，模型工具表里没有 `mcp_ms-fork_query` |
| 去掉 `refreshFailedMcpDiscovery` 合并里对 `ctx.tools` 的追加 | 白名单并入了，但模型可见面没有这个工具 |

红 / 还原 / 绿的输出写进实现报告。

- [ ] **Step 4: 跑两个文件确认绿**

Run: `cd electron && node scripts/test.mjs tests/agent/mcp-turn-start-refresh-fork.test.ts tests/agent/runtime-boot-handshake-fork.test.ts`
Expected: 全过。若红，先看隔离目录下的 `logs/main.log` 判断失败发生在桥、刷新还是合并，不要改断言。

- [ ] **Step 5: Commit**

```bash
git add electron/tests/agent/mcp-turn-start-refresh-fork.test.ts
git commit -m "test(mcp): 真实 fork 产物的端到端锁——启动发现失败后回合起点补发现，工具进入模型工具表"
```

---

### Task 9: 全量门禁与文档联动

**Files:**
- Modify: `docs/specs/2026-12-09-mcp-session-recovery-design.md`（状态行、附录 C）、`.omo/feature-matrices/2026-12-09-mcp-session-recovery.md`（W5）、`AGENTS.md`（「架构关键点」一条）

- [ ] **Step 1: 类型检查与 lint**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: 零错误。另对本次新增 / 修改的测试文件逐个 `cd electron && npx eslint <文件>`。

- [ ] **Step 2: 全量测试，两个 workspace 依次各跑一遍**

Run: `cd electron && node scripts/test.mjs`，然后 `cd renderer && npx pnpm@9.0.0 vitest run`
Expected: 全过。把汇总行的文件数与用例数记进设计文档的状态行（基线：electron 747 文件 / 8266 用例，renderer 296 文件 / 4699 用例；本次应净增 electron 的测试文件数）。若有非正常退出，按 `AGENTS.md` 陷阱表清理孤儿 worker。

- [ ] **Step 3: 核对真实库没被碰**

Run: `stat -f '%Sm %N' -t '%Y-%m-%d %H:%M:%S' ~/.momo-studio/state.db-wal`
Expected: 修改时间与开工前一致。

- [ ] **Step 4: 文档回填**

- 设计文档状态行改为「已实施（待真机验收）」并写入全量数字；新增「附录 C · 写计划与实施期的修订」，至少三条：① 新增内部消息 `mcp-discovery-recovered` 与待发列表去重（R19，见文末「计划对设计的补充」）；② 落地位置以代码为准的偏差；③ 实施中发现的其它问题。
- 矩阵 W5 逐行回填证据（用例编号或「不涉及」）；行 9、10 改为「改」并写明新增的消息分支与去重。
- `AGENTS.md`「架构关键点」加一条「远程 MCP 会话恢复与回合起点补发现（2026-12-09）」：取舍一句话、设计路径、两条红线（带会话 id 的 404 才重试；补发现的合并必须早于回合的浅拷贝）。

- [ ] **Step 5: Commit**

```bash
git add AGENTS.md docs/specs/2026-12-09-mcp-session-recovery-design.md docs/plans/2026-12-09-mcp-session-recovery.md
git commit -m "docs: MCP 会话恢复与回合起点补发现——设计回填与架构要点"
```

---

### Task 10: 真机验收

**Files:**
- Create: `.omo/qa-reports/2026-12-09-mcp-session-recovery/report.md`

- [ ] **Step 1:** 加载 `momo-acceptance` 技能，起隔离实例 + mock 模型 + 一个本地会过期的 MCP（把任务 1 的真实服务器抽成独立脚本，空闲 20 秒过期）。
- [ ] **Step 2:** 走三个测试点并记入报告：① 首回合调用 MCP 工具成功；② 空闲到会话过期后新回合仍能调用，`main.log` 出现「远程 MCP 会话已失效，已重建会话」，界面上没有「工具发现失败」提示；③ 停掉本地 MCP 后等常驻进程的下一回合：出现「工具发现失败」提示、模型调用该工具时看到的是说明原因的文案；再启起来，退避到期后的回合工具恢复。
- [ ] **Step 3:** 报告里贴出证据（日志行号、截图），把发现的问题回填到设计文档附录 C；需要修的另起提交。

---

## 计划对设计的补充（需负责人知情）

写计划时对照夹具发现设计没覆盖的一种情形，**与已确认设计里「不改 IPC 线协议」一句有出入**，已在任务 4 的落地方式上做了最小扩展：

- **情形**：常驻进程是预热出来的。boot 时发现失败，失败提示进了主进程的待发列表；等第一个回合到来时服务器已恢复、回合起点重试成功，工具其实可用——但那条待发提示仍会落在该回合的消息上，写着「本次回合该 MCP 工具不可用」。
- **处置（设计 R19）**：重试成功时子进程发一条内部消息 `mcp-discovery-recovered`，主进程撤回该服务器的待发提示；待发列表按服务器去重（boot 那次与回合起点重试那次落在同一个回合时，只留一条）。这是追加型的内部消息，用户可见面、数据库、既有消息形状都不变。
- 若不接受这条扩展，退化方案是：重试成功的回合仍会显示一条不成立的提示（不改动协议）。
