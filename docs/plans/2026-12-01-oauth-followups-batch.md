# OAuth 后续小修复批次实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 收掉 MCP OAuth 分支与插件重同步修复之后遗留的一批小问题：一个能让主进程抛未捕获异常的缝、一个令牌可能进日志的缺口、若干搁置的测试与规则项、9 个 renderer lint warning，并把文档与项目规则同步到位。

**Architecture:** 全部是定点修复。主进程侧：消息事件缓冲区的计时器路径不再向外抛；OAuth 发现轨迹里的资源地址去查询串；提示文案按阶段限定；清空 Client ID 后不再复用预注册客户端（新增 `client_origin` 列）；插件重同步只对同一个插件保留用户状态；删掉已无调用方的 `discoverForResource`。渲染进程侧：清掉 9 个 lint warning（零行为变化为前提）；测试桩的命名空间成员改为不可写。文档侧：CHANGELOG、AGENTS.md、两份设计稿、测试规则技能。

**Tech Stack:** TypeScript strict、better-sqlite3（内联 SQL 迁移）、vitest 3（真实 socket / 真库）、React hooks、ESLint。

**Spec:** `docs/specs/2026-11-30-mcp-oauth-static-client-discovery-design.md`（下文「OAuth 设计稿」）；本批次对它的修订见各任务的「设计变更」。

## Global Constraints

- 注释、提交说明用中文；标识符英文。TypeScript strict，禁 `any` / `@ts-ignore` / `as any`。Conventional Commits（`fix:` / `test:` / `refactor:` / `docs:` / `chore:`）。不动版本号（版本号随界面那份计划合并时统一 +1）。
- electron 的测试一律 `cd electron && node scripts/test.mjs <文件…>`，绝不用裸 `vitest` / 裸 `node`。全量命令后面什么都不加。测试文件按既有写法自建隔离（`AP_USER_DATA_DIR` 临时目录 + `runMigrations()` + `afterEach` 里 `closeDb()` 并删临时目录）。
- **electron 的 typecheck 含测试文件**（`tsc -p tsconfig.test.json`）：每个任务提交前在仓库根目录跑 `npx pnpm@9.0.0 typecheck`，两个 workspace 0 错。
- 测试保真度（`momo-test-rules`）：只 mock 进程 / 网络边界；错误路径与空输入各有专项用例；**回归锁必须有鉴别力**——新用例落地前先证明它能抓住目标缺陷（变异验证：临时改坏生产代码 → 恰好目标用例变红 → 还原 → 全绿，还原后用 `git diff` 核对无残留）。
- 日志、trace、IPC 返回值里不得出现 secret、令牌、带令牌的 URL。
- 仓库里有正在运行的 dev app（主检出）：不要启动、重启或杀死任何进程；不要碰 `~/.momo-studio` 下的文件。
- 每条迁移落地后，「末位迁移哨兵」要随迁：`electron/tests/storage/migration-0xx-*.test.ts` 里断言 `versions.at(-1)).toBe(N)` 的用例，`N` 改成新的末位版本号，行尾注释同步（先例：加 090、091 的提交）。先 `grep -rn "toBe(<当前末位>)" electron/tests/storage` 找全。
- 依赖方向：`oauth/*` 可以 import `mcp/host-manager`，反向禁止。

## Review Focus

1. **事件缓冲区的同步刷盘路径**（`append` 达到批量阈值时的 `flush()`）在数据库不可用时，异常仍会抛到调用方——这是既有行为，但本批次改了 `flush()` 的错误处理后，要确认同步路径的调用方（`routeChunkToBuffer` 的 try/catch）仍拿得到该拿的。→ Task 1 Step 1 的用例 ④。
2. **`client_origin` 为 NULL 的存量连接**在本批次之后仍应能被复用级查到——升级前动态注册的连接全是 NULL。→ Task 5 Step 1 的用例 ③。
3. **插件更新（版本变化、`plugin_id` 不变）后用户状态仍保留**——Task 6 加了「同一个插件」判定，别把更新路径误伤。→ Task 6 Step 1 的用例 ②。
4. **renderer 测试桩的命名空间冻结后，`vi.fn()` 成员的 `mockResolvedValue` 等配置方法必须照常可用**——138 处 `window.api = {…}` 都依赖这一点。→ Task 8 Step 1 的用例 ②。
5. **清掉 lint warning 的改动不得改变 effect 的触发次数**——尤其是 `BrowserSidebar` 的订阅 effect 与 `PluginSettings` 的 memo。→ Task 7 Step 3 对每个文件跑既有测试 + 全量 renderer。

---

### Task 1: 消息事件缓冲区——计时器路径不向外抛，测试关库前销毁

**Files:**
- Modify: `electron/src/main/storage/messages/event-buffer.ts:63-120`（`flush()`）
- Modify: `electron/tests/storage/event-buffer-failure.test.ts`（追加 4 条）
- Modify: `electron/tests/agent/mcp-discovery-notice.test.ts:112-125`（钩子）+ 追加 2 条用例
- Modify: `electron/src/main/agent/stream-relay.ts`（终审修复波追加——「flush 之后读事件表 / 标 done」的调用点按返回值判定）
- Modify: `electron/tests/agent/stream-relay.test.ts`（终审修复波追加——flush 失败不标 done 的回归锁）
- Modify: `electron/src/main/task/resume.ts`（终审修复波追加——快照前的 flush 判定）

**Interfaces:**
- Produces: `MessageEventBuffer.flush()` 保证不向外抛（算 seq 失败 → 记 error、保留 pending、不触发 `onFlush`；`onFlush` 抛错 → 记 error、事件已落盘）；返回 `boolean`——false 表示有 pending 保留待重试，同步路径上「先刷盘再读库 / 标 done」的调用方按返回值判定（终审修订，消除与 Review Focus 1 的矛盾）。`pendingCount()` 可用于断言。
- Consumes: `__resetEventBufferForTest()`（`electron/src/main/agent/stream-relay.ts:118`）、`getEventBuffer()`（`:91`）、`__flushEventBufferForTest()`（`:168`）。

**根因（已核实）:** `flush()` 里「算 seq」（`:94-98` 调 `nextSeqForMessage` → `getDb().prepare(...)`）与 `onFlush(inserted)`（`:117-119`）都不在 try/catch 里，而 `flush()` 跑在 `setTimeout` 回调（`:59`）中——这两步一抛就是主进程未捕获异常（本仓无 `uncaughtException` 处理器）。测试侧 `mcp-discovery-notice.test.ts` 的用例 C、F 往缓冲区 append 后不销毁，50ms 计时器在 `afterEach` 删掉 `AP_USER_DATA_DIR` 之后触发，`getDb()` 惰性重开一个没跑过迁移的空库，`prepare` 报 `no such table: message_events`。

- [ ] **Step 1: 写失败的测试**

`electron/tests/storage/event-buffer-failure.test.ts`（该文件已 mock `events-repo` 与 `logger`，`nextSeqForMessage: vi.fn(() => 0)`、`insertEventBatch: vi.fn(...)`；从 `events-repo` 追加导入 `nextSeqForMessage`）追加：

```ts
it('nextSeqForMessage 抛错（同步 flush）→ 不向外抛、pending 保留、logger.error、onFlush 不触发', () => {
  const onFlush = vi.fn();
  const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
  buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'a' } });
  vi.mocked(nextSeqForMessage).mockImplementationOnce(() => { throw new Error('no such table: message_events'); });
  expect(() => buf.flush()).not.toThrow();
  expect(buf.pendingCount()).toBe(1);
  expect(logger.error).toHaveBeenCalledWith('MessageEventBuffer 计算 seq 失败（pending 保留待重试）', expect.objectContaining({ batchSize: 1, error: 'no such table: message_events' }));
  expect(onFlush).not.toHaveBeenCalled();
  buf.destroy();
});

it('onFlush 抛错 → 不向外抛、logger.error、pending 已清空（事件已落盘）', () => {
  const onFlush = vi.fn(() => { throw new Error('win destroyed'); });
  const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
  buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'a' } });
  expect(() => buf.flush()).not.toThrow();
  expect(buf.pendingCount()).toBe(0);
  expect(logger.error).toHaveBeenCalledWith('MessageEventBuffer 刷盘后通知失败（事件已落盘）', expect.objectContaining({ error: 'win destroyed' }));
  buf.destroy();
});

it('计时器路径：append 后到点自动 flush，nextSeqForMessage 抛错 → 无未捕获异常、pending 保留', () => {
  vi.useFakeTimers();
  try {
    const onFlush = vi.fn();
    const buf = new MessageEventBuffer({ flushMs: 50, onFlush });
    buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'a' } });
    vi.mocked(nextSeqForMessage).mockImplementationOnce(() => { throw new Error('no such table: message_events'); });
    expect(() => vi.advanceTimersByTime(60)).not.toThrow();
    expect(buf.pendingCount()).toBe(1);
    expect(onFlush).not.toHaveBeenCalled();
    buf.destroy();
  } finally {
    vi.useRealTimers();
  }
});

it('同步路径的异常仍交给调用方的是 insertEventBatch 之外的既定行为：恢复后同一批事件重试成功', () => {
  const onFlush = vi.fn();
  const buf = new MessageEventBuffer({ flushMs: 1000, onFlush });
  buf.append({ messageId: 'm1', eventType: 'text_delta', payload: { delta: 'a' } });
  vi.mocked(nextSeqForMessage).mockImplementationOnce(() => { throw new Error('db closed'); });
  buf.flush();
  expect(buf.pendingCount()).toBe(1);
  vi.mocked(nextSeqForMessage).mockImplementation(() => 0); // 恢复
  buf.flush();
  expect(buf.pendingCount()).toBe(0);
  expect(onFlush).toHaveBeenCalledTimes(1);
  buf.destroy();
});
```

（注意该文件 `beforeEach` 里有 `vi.clearAllMocks()`——`mockImplementationOnce` 的队列会不会被 clear 清掉，以 vitest 3 的实际行为为准；若用例 ① 在 `clearAllMocks` 之后才设 once，无影响。用例 ④ 的标题若与实现不符可微调措辞，断言不变。）

`electron/tests/agent/mcp-discovery-notice.test.ts`：把 `afterEach` 的四步抽成一个函数并复用：

```ts
import { __resetEventBufferForTest, getEventBuffer } from '../../src/main/agent/stream-relay';
// …
function teardownDb(): void {
  __resetEventBufferForTest(); // 先销毁缓冲区（清 50ms 刷盘计时器），再关库
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
}
afterEach(teardownDb);
```

文件末尾追加 `describe('缓冲区计时器不跨用例存活')`：

```ts
it('G. start chunk 后按 afterEach 的步骤收尾 → 缓冲区无悬挂事件与计时器', async () => {
  const handler = await setupHandler((c: StreamChunk) => handleStreamChunk(c));
  await handler({ type: 'start', streamSessionId: 'ssi-timer', sessionId: '!sess-mcp', senderAgentId: '@bot:mcp' } as StreamChunk);
  expect(getEventBuffer().pendingCount()).toBe(1); // 计时器已起、事件未刷
  teardownDb();
  expect(getEventBuffer().pendingCount()).toBe(0); // 旧缓冲区已销毁；新缓冲区为空
});

it('H. 复现原故障序列（不销毁就关库删目录）→ 计时器到点只记 error、不再未捕获', async () => {
  const handler = await setupHandler((c: StreamChunk) => handleStreamChunk(c));
  await handler({ type: 'start', streamSessionId: 'ssi-db-outage-2', sessionId: '!sess-mcp', senderAgentId: '@bot:mcp' } as StreamChunk);
  const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
  // 故意复刻有缺陷的旧收尾顺序：不 __resetEventBufferForTest
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  await new Promise((r) => setTimeout(r, 150)); // 让 50ms 计时器触发
  expect(errorSpy).toHaveBeenCalledWith('MessageEventBuffer 计算 seq 失败（pending 保留待重试）', expect.objectContaining({ batchSize: 1 }));
  errorSpy.mockRestore();
});
```

（用例 H 结束后 `afterEach` 的 `teardownDb` 会再跑一遍——`__resetEventBufferForTest` 把带 pending 的缓冲区销毁，`closeDb` 幂等。`setupHandler` / `handleStreamChunk` / `tmpRoot` / `StreamChunk` 都是本文件既有的。）

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/storage/event-buffer-failure.test.ts tests/agent/mcp-discovery-notice.test.ts`
Expected: FAIL——`event-buffer-failure` 新增的 ①③ 抛 `no such table`（未捕获）；`mcp-discovery-notice` 的 G 红在 `pendingCount` 为 1；H 红在没有那条 error 日志（且 vitest 报 Unhandled Error）。

- [ ] **Step 3: 实现 `flush()` 的错误处理**

- 把「算 seq」那段（`const seqCache … coalesced.map(…)`，`:93-98`）包进 try/catch：catch 里 `logger.error('MessageEventBuffer 计算 seq 失败（pending 保留待重试）', { batchSize: coalesced.length, error: err instanceof Error ? err.message : String(err) })` 后 `return`（pending 不动、不重设计时器——与既有的 insert 失败分支同语义）。
- `this.onFlush(inserted)` 包进 try/catch：catch 里 `logger.error('MessageEventBuffer 刷盘后通知失败（事件已落盘）', { error: … })`。
- 文件头或函数注释补一句：`flush()` 可能跑在 `setTimeout` 回调里（`:59`），任何向外抛都是主进程未捕获异常，故两处 DB / 回调边界各自兜底并留痕。
- 不改 `append` / `destroy` / 合并逻辑。

- [ ] **Step 4: 跑测试确认通过 + 鉴别力验证**

Run: `cd electron && node scripts/test.mjs tests/storage tests/agent/mcp-discovery-notice.test.ts tests/agent/stream-relay.test.ts tests/agent/stream-relay-roll.test.ts tests/agent/stop-all-emergency.test.ts`
Expected: PASS。

鉴别力：临时去掉「算 seq」那层的 try/catch → 恰好 `event-buffer-failure` 的 ①③ 与 `mcp-discovery-notice` 的 H 变红；临时去掉 `afterEach` 里的 `__resetEventBufferForTest()` → 恰好 G 变红。两次都还原，`git diff` 核对只还原了变异处。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/storage/messages/event-buffer.ts electron/tests/storage/event-buffer-failure.test.ts electron/tests/agent/mcp-discovery-notice.test.ts
git commit -m "fix(storage): 消息事件缓冲区刷盘不再向外抛未捕获异常；测试关库前销毁缓冲区"
```

---

### Task 2: OAuth 发现轨迹里的资源地址去查询串 + DAP-E 形态回归锁

**Files:**
- Modify: `electron/src/main/oauth/mcp-discovery.ts:372-381`（「resource 取值」轨迹）
- Test: `electron/tests/oauth/mcp-discovery.test.ts`（追加 3 条）

**Interfaces:**
- Consumes: `stripQuery(url)`（`electron/src/main/oauth/trace.ts:45-53`）。
- Produces: `McpAuthorizationInfo.resource` **不变**（仍可能带查询串——RFC 8707 允许，且要原样发给授权服务器）；轨迹里「resource 取值」那行的 `result` 用去查询串后的地址。

- [ ] **Step 1: 写失败的测试**（夹具沿用该文件：`routes` / `hits` / `mcpChallenge` / `abs`）

```ts
it('端点地址带查询串令牌且资源元数据未声明 resource：轨迹不泄露令牌，resource 原样保留', async () => {
  routes['/dape/mcp/.well-known/oauth-protected-resource'] = { status: 200, body: { authorization_servers: [`${base}/dape/oauth`] } }; // 无 resource
  routes['/dape/oauth/.well-known/oauth-authorization-server'] = { status: 200, body: { issuer: `${base}/dape/oauth`, authorization_endpoint: `${base}/a`, token_endpoint: `${base}/t` } };
  const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp?token=abc` }, { scope: '', authServerMetadataUrl: '' });
  expect(info.resource).toBe(`${base}/dape/mcp/mcp?token=abc`);
  const traceText = formatTrace(info.trace);
  expect(traceText).toContain('「resource 取值：');
  expect(traceText).not.toContain('token=abc');
  expect(traceText).not.toContain('abc');
});

it('DAP-E 形态（nginx 根路径转发开着）：根路径候选回 400 HTML，元数据只在 context 根 → 经 401 头成功', async () => {
  const html400 = { status: 400, raw: '<html><body>400 The plain HTTP request was sent to HTTPS port</body></html>' };
  routes['/.well-known/oauth-protected-resource/dape/mcp/mcp'] = html400;
  routes['/.well-known/oauth-protected-resource'] = html400;
  routes['/.well-known/oauth-authorization-server/dape/oauth'] = html400;
  routes['/.well-known/oauth-authorization-server'] = html400;
  routes['/dape/mcp/.well-known/oauth-protected-resource'] = { status: 200, body: { resource: `${base}/dape/mcp`, authorization_servers: [`${base}/dape/oauth`], scopes_supported: ['mcp:access'] } };
  routes['/dape/oauth/.well-known/oauth-authorization-server'] = { status: 200, body: { issuer: `${base}/dape/oauth`, authorization_endpoint: `${base}/dape/oauth/oauth2/authorize`, token_endpoint: `${base}/dape/oauth/oauth2/token`, code_challenge_methods_supported: ['S256'] } };
  mcpChallenge = { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${base}/dape/mcp/.well-known/oauth-protected-resource", scope="mcp:access"` } };
  const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' });
  expect(info.authServer.registrationEndpoint).toBeNull();
  expect(info.resource).toBe(`${base}/dape/mcp`);
  expect(info.scopes).toBe('mcp:access');
  expect(hits).not.toContain('/.well-known/oauth-protected-resource/dape/mcp/mcp');
});

it('DAP-E 形态（nginx 根路径转发已撤）：无 401 头，根路径候选 400 → 基路径候选命中', async () => {
  // 同上两条路由；mcpChallenge = { status: 404, body: {} }
  mcpChallenge = { status: 404, body: {} };
  const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' });
  expect(info.authServer.issuer).toBe(`${base}/dape/oauth`);
  expect(info.scopes).toBe('mcp:access extra'); // 若沿用任务 7 的 scopes_supported 两条夹具则按实际值写；本用例自行声明 ['mcp:access'] 时断言 'mcp:access'
  expect(hits).toContain('/dape/mcp/.well-known/oauth-protected-resource');
});
```

（第三条用例的路由设置与第二条相同，复制那一段即可；`scopes` 断言按你实际放的 `scopes_supported` 写。）

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/oauth/mcp-discovery.test.ts`
Expected: 第一条红在 `traceText` 含 `token=abc`；后两条是回归锁（当前应绿，若红说明 DAP-E 形态有未覆盖的缺口——停下来回报）。

- [ ] **Step 3: 实现**

`mcp-discovery.ts` 的「resource 取值」轨迹（`:375-381`）：`result` 模板里的 `resource` 改为 `stripQuery(resource)`（`resource` 变量本身不动）。补一行注释：轨迹会进 `message` 与 `main.log`，端点地址可能带查询串令牌。

- [ ] **Step 4: 跑测试确认通过 + 鉴别力**

Run: `cd electron && node scripts/test.mjs tests/oauth`
Expected: PASS。鉴别力：临时把 `stripQuery(resource)` 改回 `resource` → 恰好第一条红；还原。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/oauth/mcp-discovery.ts electron/tests/oauth/mcp-discovery.test.ts
git commit -m "fix(oauth): 发现轨迹里的资源地址去掉查询串；补 DAP-E 形态回归锁"
```

---

### Task 3: 提示按阶段限定 + 修复波留下的三条测试卫生

**Files:**
- Modify: `electron/src/main/oauth/service.ts:513-576`（`notifyBrowserPathFailure`）
- Modify: `electron/tests/oauth/service.test.ts:174-188`（`afterEach`）+ 追加 3 条 + 改 1 条
- Modify: `docs/plans/2026-11-30-mcp-oauth-client-config.md:904`（一处片段）

**Interfaces:**
- Consumes: `challengeFailureMessage(code)`（`service.ts:87-100`，五码全表）；`updateConnection` 的透传 mock（`service.test.ts:33-36`）。
- Produces: 回跳阶段（`authorization_cancelled`）沿用五码全表；换令牌阶段（`token_exchange_failed`）只对 `invalid_client` / `unauthorized_client` / `invalid_scope` 给提示。

- [ ] **Step 1: 写失败的测试**

`service.test.ts`：

```ts
it('换令牌阶段回 access_denied：不套「授权页取消」的提示，保留服务端原文', async () => {
  tokenStatus = 400; tokenError = { error: 'access_denied', error_description: 'denied by policy' };
  const seen: OAuthFailure[] = [];
  setAuthorizationFailureListener((_id, f) => seen.push(f));
  const begin = await beginAuthorization({ mcpName: 'mcp' });
  const state = new URL(begin.authorizationUrl!).searchParams.get('state');
  await fetch(`${begin.redirectUri}?code=a&state=${state}`);
  await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
  expect(seen[0]!.code).toBe('token_exchange_failed');
  expect(seen[0]!.message).toBe('denied by policy');
});

it('换令牌阶段回 invalid_scope：套 Scope 提示', async () => {
  tokenStatus = 400; tokenError = { error: 'invalid_scope', error_description: 'scope not granted' };
  const seen: OAuthFailure[] = [];
  setAuthorizationFailureListener((_id, f) => seen.push(f));
  const begin = await beginAuthorization({ mcpName: 'mcp' });
  const state = new URL(begin.authorizationUrl!).searchParams.get('state');
  await fetch(`${begin.redirectUri}?code=a&state=${state}`);
  await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
  expect(seen[0]!.message).toContain('请在 Scope 里填写');
});

it('复用模式 + 换令牌回 invalid_client：给提示，但旧连接行的已登记地址不被作废', async () => {
  // 沿用文件里「复用已注册客户端」的夹具：先插一条 needs_reauth、registeredRedirectUri 指向 freePort() 的旧连接
  const p1 = await freePort();
  const old = insertConnection({ providerKey: 'k-tok-reuse', displayName: 'mcp', authorizationEndpoint: `${base}/authorize`, tokenEndpoint: `${base}/token`, issuer: base, resource: `${base}/mcp`, clientId: 'dcr-old', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: `http://127.0.0.1:${p1}/callback` });
  tokenStatus = 400; tokenError = { error: 'invalid_client', error_description: 'Invalid client' };
  const seen: OAuthFailure[] = [];
  setAuthorizationFailureListener((_id, f) => seen.push(f));
  const begin = await beginAuthorization({ mcpName: 'mcp' });
  expect(begin.redirectUri).toBe(`http://127.0.0.1:${p1}/callback`); // 确认走的是复用
  const state = new URL(begin.authorizationUrl!).searchParams.get('state');
  await fetch(`${begin.redirectUri}?code=a&state=${state}`);
  await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 3000 });
  expect(seen[0]!.message).toContain('请核对 Client ID 与 Client Secret');
  expect(getConnection(old.id)?.registeredRedirectUri).toBe(`http://127.0.0.1:${p1}/callback`); // 未作废
});
```

并把既有用例「作废失效复用客户端时数据库写入抛错：仍然推送、仍然告警」（`:659-675`）的 `warnSpy` 还原挪进 `try/finally`（若已是则不动）；`afterEach` 末尾加一行 `resetUpdateConnectionMock();`，其中：

```ts
const actualStore = await importOriginal<typeof import('../../src/main/oauth/store')>(); // 若 vi.mock 工厂已拿到 actual，导出一个 reset 助手即可
function resetUpdateConnectionMock(): void {
  vi.mocked(updateConnection).mockReset();
  vi.mocked(updateConnection).mockImplementation(actualUpdateConnection);
}
```

（写法以文件顶部 `vi.mock` 的既有形态为准：目标是每条用例结束后 `updateConnection` 的 mock 调用记录与 once 队列清空、透传实现恢复。）

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/oauth/service.test.ts`
Expected: 第一条红（message 被套上了「你在授权页取消了授权（…）」）；后两条为回归锁（应绿——第三条若红说明复用模式在换令牌失败时误作了废，停下来回报）。

- [ ] **Step 3: 实现**

`service.ts` `notifyBrowserPathFailure`（`:541-546`）：提示的取法改为

```ts
const hint =
  failure.code === 'authorization_cancelled'
    ? challengeFailureMessage(failure.detail ?? '')
    : failure.code === 'token_exchange_failed'
      ? tokenStageHint(failure.detail ?? '')
      : null;
```

并新增模块内函数 `tokenStageHint(code: string): string | null`：`invalid_client` / `unauthorized_client` → 「授权服务器不认可这个客户端，请核对 Client ID 与 Client Secret」；`invalid_scope` → 「授权服务器不接受请求的范围，请在 Scope 里填写管理员登记的范围」；其余 null（文案与 `challengeFailureMessage` 同码同文，可复用其返回值）。注释写明「换令牌阶段的 `access_denied` / `invalid_request` 与授权页无关，不套回跳阶段的提示」。

`docs/plans/2026-11-30-mcp-oauth-client-config.md:904` 附近 Task 10 的测试片段 `message: 'client unknown'` 改为 `message: expect.stringContaining('client unknown')`，并加一句「（执行期修订：换令牌失败也套提示）」。

- [ ] **Step 4: 跑测试确认通过 + 鉴别力**

Run: `cd electron && node scripts/test.mjs tests/oauth`
Expected: PASS。鉴别力：临时把 `tokenStageHint` 换成 `challengeFailureMessage` → 恰好第一条红；临时让 `shouldInvalidate` 不再要求 `authorization_cancelled` → 恰好第三条红；还原。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/oauth/service.ts electron/tests/oauth/service.test.ts docs/plans/2026-11-30-mcp-oauth-client-config.md
git commit -m "fix(oauth): 换令牌阶段的提示只限客户端与范围两类；补复用模式换令牌失败的回归锁"
```

---

### Task 4: 删除已无调用方的 `discoverForResource` 与 `accept` 参数

**Files:**
- Modify: `electron/src/main/oauth/protocol/discovery.ts:333-411`（`fetchResourceMetadata` 签名与 `discoverForResource`）
- Modify: `electron/tests/oauth/discovery.test.ts:428-588`（`describe('discoverForResource')` 11 条）与 `accept` 那条用例

**Interfaces:**
- Produces: `fetchResourceMetadata(candidates: string[], fetchImpl: FetchLike, onAttempt?: (url: string, result: string) => void): Promise<{ url: string; doc: ResourceMetadataDocument } | null>`（去掉第 4 个参数 `accept`）。
- Consumes: `electron/src/main/oauth/mcp-discovery.ts` 是 `fetchResourceMetadata` 唯一的生产调用方（不传 `accept`）。

- [ ] **Step 1: 确认零引用**

Run: `grep -rn "discoverForResource\|accept" electron/src/main/oauth electron/tests/oauth --include="*.ts"`
Expected: `discoverForResource` 只出现在 `discovery.ts` 自身与 `discovery.test.ts`；`accept` 只出现在 `discovery.ts` 的 `fetchResourceMetadata` 与 `discovery.test.ts` 的一两条用例。若有别的生产引用，停下来回报。

- [ ] **Step 2: 删除 + 更新测试**

删 `discoverForResource`（含其 JSDoc）与 `fetchResourceMetadata` 的 `accept` 参数及「`授权服务器均不可用`」那条分支；`discovery.test.ts` 删 `describe('discoverForResource')` 整节与 `accept` 用例，import 里去掉 `discoverForResource`。文件头注释里提到 `discoverForResource` 的句子改掉。

- [ ] **Step 3: 验证**

Run: `cd electron && node scripts/test.mjs tests/oauth` → PASS；根目录 `npx pnpm@9.0.0 typecheck` → 0 错；`cd electron && npx eslint src/main/oauth/protocol/discovery.ts tests/oauth/discovery.test.ts` → 0 error。

- [ ] **Step 4: 提交**

```bash
git add electron/src/main/oauth/protocol/discovery.ts electron/tests/oauth/discovery.test.ts
git commit -m "refactor(oauth): 删除无调用方的 discoverForResource 与 fetchResourceMetadata 的 accept 参数"
```

---

### Task 5: 清空 Client ID 后不再复用预注册客户端（`client_origin` 列）

**Files:**
- Create: `electron/src/main/storage/migrations/093_oauth_client_origin.ts`（形状照 `091_mcp_oauth_client_config.ts`：`export const migration093: Migration = { version: 93, sql: … }`）
- Modify: `electron/src/main/storage/migrations/index.ts`（登记）；`electron/tests/storage/migration-088…092` 五个文件里的末位哨兵（`toBe(92)` → `toBe(93)`，注释同步）；Create: `electron/tests/storage/migration-093-oauth-client-origin.test.ts`（照 `migration-091-…test.ts` 的体例：090 终态库上…这里用 092 终态库，插一行旧行 → 跑 093 → `client_origin` 为 NULL、列存在、末位哨兵 93）
- Modify: `electron/src/main/oauth/types.ts`（`OAuthConnection.clientOrigin: 'preregistered' | 'dynamic' | null`；`OAuthConnectionInsert.clientOrigin?`；`export type OAuthClientOrigin`）、`electron/src/main/oauth/store.ts`（`Row` / `COLUMNS` / `rowToConnection` / `insertConnection` / `findRegisteredClient`）、`electron/src/main/oauth/service.ts`（`PendingAuthorization.clientMode`、`beginAuthorization` 写入、`finishAuthorization` 落库）、`electron/src/main/oauth/mcp-registration.ts`（无逻辑改动；若类型需要则跟随）
- Test: `electron/tests/oauth/store.test.ts`、`electron/tests/oauth/mcp-registration.test.ts`、`electron/tests/oauth/service.test.ts`

**设计变更（对 OAuth 设计稿 §8.2 的修订）:** 「清空 Client ID」= 用户想回到自动注册。复用级只复用**自动获得**的客户端（动态注册、或复用自动获得的）；预注册客户端的连接不参与复用。存量行 `client_origin` 为 NULL 视为自动获得（升级前的连接都来自动态注册）。

- [ ] **Step 1: 写失败的测试**

`store.test.ts`：
```ts
it('findRegisteredClient 排除预注册来源的连接；NULL（存量）与 dynamic 仍可复用', () => {
  const base = { providerKey: '', displayName: 'd', authorizationEndpoint: 'https://as/a', tokenEndpoint: 'https://as/t', issuer: 'https://as', resource: 'https://rs/mcp', source: 'mcp' as const, status: 'needs_reauth' as const, registeredRedirectUri: 'http://127.0.0.1:40011/callback' };
  insertConnection({ ...base, providerKey: 'pre', clientId: 'pre-1', clientOrigin: 'preregistered' });
  expect(findRegisteredClient('https://as', 'https://rs/mcp')).toBeNull();
  const legacy = insertConnection({ ...base, providerKey: 'legacy', clientId: 'leg-1' });
  expect(findRegisteredClient('https://as', 'https://rs/mcp')?.id).toBe(legacy.id);
  const dyn = insertConnection({ ...base, providerKey: 'dyn', clientId: 'dyn-1', clientOrigin: 'dynamic' });
  expect(findRegisteredClient('https://as', 'https://rs/mcp')?.id).toBe(dyn.id);
});
```

`mcp-registration.test.ts`：
```ts
it('只有预注册连接可复用时：Client ID 已清空 → 不复用，落到动态注册并记轨迹', async () => {
  const old = insertConnection({ providerKey: 'k', displayName: 'd', authorizationEndpoint: 'https://as/a', tokenEndpoint: 'https://as/t', issuer: 'https://as', resource: 'https://rs/mcp', clientId: 'pre-1', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: 'http://127.0.0.1:40012/callback', clientOrigin: 'preregistered' });
  const trace: OAuthTrace = [];
  const plan = await planMcpClientRegistration({ mcpName: 'x', settings: EMPTY_MCP_OAUTH_CLIENT_CONFIG, issuer: 'https://as', resource: 'https://rs/mcp', trace });
  expect(plan.mode).toBe('dynamic');
  expect(old.id).toBeTruthy();
});
```

`service.test.ts`：
```ts
it('预注册授权完成后的连接带 client_origin=preregistered；清空 Client ID 再发起 → 走动态注册', async () => {
  // dape 的授权服务器无注册端点——换用带注册端点的 mcp，并在设置里填 clientId
  setMcpOAuthClientConfigJson('mcp', JSON.stringify({ clientId: 'pre-mcp', scope: '', redirectUri: `http://127.0.0.1:${await freePort()}/callback`, authServerMetadataUrl: '' }));
  const begin = await beginAuthorization({ mcpName: 'mcp' });
  const state = new URL(begin.authorizationUrl!).searchParams.get('state');
  const view = await completeWithManualCallback({ pendingId: begin.pendingId!, input: `${begin.redirectUri}?code=a&state=${state}` });
  expect(getConnection(view.id)?.clientOrigin).toBe('preregistered');
  setMcpOAuthClientConfigJson('mcp', null);
  registerHits = 0;
  const again = await beginAuthorization({ mcpName: 'mcp' });
  expect(registerHits).toBe(1); // 没有复用 pre-mcp，重新动态注册
  await cancelAuthorization(again.pendingId!);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/oauth/store.test.ts tests/oauth/mcp-registration.test.ts tests/oauth/service.test.ts`
Expected: FAIL（`clientOrigin` / `client_origin` 不存在）。

- [ ] **Step 3: 实现**

- 迁移 093：`ALTER TABLE oauth_connections ADD COLUMN client_origin TEXT;`，注释写明取值与 NULL 的含义。
- `types.ts` / `store.ts`：列、类型、插入（`input.clientOrigin ?? null`）、`findRegisteredClient` 的 SQL 加 `AND (client_origin IS NULL OR client_origin <> 'preregistered')`；`PATCHABLE` 不加（该列不可改）。
- `service.ts`：`PendingAuthorization` 加 `clientMode: ClientRegistrationMode`（从 `mcp-registration.ts` 导入类型），`beginAuthorization` 在 `pending.set` 时写 `clientMode: effectivePlan.mode`；`finishAuthorization` 的 `insertConnection` 加 `clientOrigin: req.source === 'mcp' ? (item.clientMode === 'preregistered' ? 'preregistered' : 'dynamic') : null`。
- 五个哨兵测试 `toBe(92)` → `toBe(93)`；新建 `migration-093-oauth-client-origin.test.ts`。
- `mcp-registration.ts` 的 JSDoc / 轨迹文案补一句「预注册来源的连接不参与复用」。

- [ ] **Step 4: 跑测试确认通过 + 鉴别力**

Run: `cd electron && node scripts/test.mjs tests/oauth tests/storage` → PASS。鉴别力：临时去掉 SQL 里的 `client_origin` 条件 → 恰好 `store.test` 与 `mcp-registration.test` 的新用例红；还原。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/storage/migrations/093_oauth_client_origin.ts electron/src/main/storage/migrations/index.ts electron/tests/storage electron/src/main/oauth/types.ts electron/src/main/oauth/store.ts electron/src/main/oauth/service.ts electron/src/main/oauth/mcp-registration.ts electron/tests/oauth/store.test.ts electron/tests/oauth/mcp-registration.test.ts electron/tests/oauth/service.test.ts
git commit -m "feat(oauth): 清空 Client ID 后不再复用预注册客户端——连接记录客户端来源（迁移 093）"
```

---

### Task 6: 插件重同步只对同一个插件保留用户状态

**Files:**
- Modify: `electron/src/main/mcp/host-manager.ts:399-433`（`registerMcpDefinition` 的 SELECT 与 `keepUserState`）
- Test: `electron/tests/plugin/mcp-sync.test.ts`（「重新同步保留用户级状态」describe 追加 2 条）

**Interfaces:**
- Produces: `keepUserState = config.source === 'plugin' && prev?.source === 'plugin' && prev.plugin_id === (config.pluginId ?? null)`；SELECT 多读 `plugin_id`。

- [ ] **Step 1: 写失败的测试**

```ts
it('不同插件带同名 MCP：后者覆盖前者 → 不继承前者的绑定与启停', () => {
  const mcpJson = JSON.stringify({ servers: { shared: { transport: 'streamable_http', url: 'http://127.0.0.1:9/mcp' } } });
  const recA = mkPlugin('p-shared-a', mcpJson);
  const recB = mkPlugin('p-shared-b', mcpJson);
  syncPluginMcps(recA);
  setMcpOAuthBinding('shared', 'conn-a', null);
  setMcpEnabledDefinition('shared', false);

  syncPluginMcps(recB); // 插件 B 的同名 MCP 覆盖了 A 的行

  const row = getMcpConfig('shared');
  expect(row?.oauthConnectionId).toBeUndefined();
  expect(row?.enabled).toBe(true);
  expect(getMcpOAuthClientConfigJson('shared')).toBeNull(); // 顺带确认设置块按既有规则（无条件保留）——此处原本就为空
});

it('同一插件换版本重新同步（plugin_id 不变）→ 用户状态保留', () => {
  const rec = mkPlugin('p-shared-v', JSON.stringify({ servers: { vsvc: { transport: 'streamable_http', url: 'http://127.0.0.1:9/mcp' } } }));
  syncPluginMcps(rec);
  setMcpOAuthBinding('vsvc', 'conn-v', null);
  setMcpEnabledDefinition('vsvc', false);
  // 模拟版本更新：同一 id、目录换成 0.2.0（mkPlugin 写死 0.1.0，这里手工建目录）
  const root = path.join(tmpRoot, 'plugins', 'installed', 'p-shared-v', '0.2.0');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'mcp.json'), JSON.stringify({ servers: { vsvc: { transport: 'streamable_http', url: 'http://127.0.0.1:9/mcp-v2' } } }));
  fs.writeFileSync(path.join(root, 'momo-plugin.json'), JSON.stringify({ id: 'p-shared-v', name: 'p-shared-v', version: '0.2.0', description: '', components: { mcp: './mcp.json' } }));
  syncPluginMcps({ ...rec, version: '0.2.0', manifestJson: fs.readFileSync(path.join(root, 'momo-plugin.json'), 'utf-8') });

  const row = getMcpConfig('vsvc');
  expect(row?.url).toBe('http://127.0.0.1:9/mcp-v2');
  expect(row?.oauthConnectionId).toBe('conn-v');
  expect(row?.enabled).toBe(false);
});
```

（第二条依赖 `resolvePluginRoot(rec)` 按 `id` + `version` 推目录——若它对版本目录有别的约束，以实际实现为准，目标是「同 id 不同版本目录」的重同步。）

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/plugin/mcp-sync.test.ts`
Expected: 第一条红（绑定被继承、enabled 为 false）；第二条为回归锁（应绿）。

- [ ] **Step 3: 实现**

SELECT 加 `plugin_id`；`keepUserState` 追加 `&& prev.plugin_id === (config.pluginId ?? null)`；JSDoc 与函数内注释把「同为插件来源」改为「同一个插件」。

- [ ] **Step 4: 跑测试确认通过 + 鉴别力**

Run: `cd electron && node scripts/test.mjs tests/plugin tests/mcp` → PASS。鉴别力：临时去掉 `plugin_id` 合取项 → 恰好第一条红；还原。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/mcp/host-manager.ts electron/tests/plugin/mcp-sync.test.ts
git commit -m "fix(mcp): 插件重同步只对同一个插件保留 OAuth 绑定与启停状态"
```

---

### Task 7: 清掉 renderer 的 9 个 lint warning（零行为变化）

**Files:**
- Modify: `renderer/src/components/im/MentionInput.tsx:345-367`
- Modify: `renderer/src/components/layout/ActivityBar.tsx:47-52`、`renderer/src/components/task-board/ArchivedGroupSection.tsx:47-49`、`renderer/src/components/task-board/GroupManageList.tsx:220-224`、`renderer/src/components/task-board/TaskSidebarPanel.tsx:27-42`（同一类：effect 闭包读了整个 `workspace` 对象）
- Modify: `renderer/src/components/settings/PluginSettings.tsx:92-122`
- Modify: `renderer/src/components/task-board/TaskDetailPanel.tsx:304`
- Modify: `renderer/src/components/workspace/BrowserSidebar.tsx:38-106`

- [ ] **Step 1: 逐条修（每条先读代码，按下面的定向改；拿不准的以「不改变 effect / memo 的触发次数」为准）**

| # | 位置 | 改法 |
|---|---|---|
| 1 | `MentionInput.tsx:367` | 依赖数组补 `closeMentionScope`（zustand 选择器取到的 action 引用稳定，补进去不改变触发次数） |
| 2,5,6,8 | 四处 `workspace` | effect 内改为 `const workspaceId = workspace?.id; if (!workspaceId) return;` 之后只用 `workspaceId`；依赖数组保持 `[workspaceId, …]`（原来就是 `workspace?.id`）。不要把整个 `workspace` 对象加进依赖 |
| 3,4 | `PluginSettings.tsx:92-122` | 让两个 `useMemo` 的输入引用稳定：`viewResolved` 的三元在非 resolved 态每次渲染新建对象——改成从 `view` 直接派生（`view` 为 resolved 时取其 `schema`，否则用**模块级常量** `EMPTY_SCHEMA`），`useMemo(..., [schema])` |
| 7 | `TaskDetailPanel.tsx:304` | 删掉那行已无对应告警的 `// eslint-disable-next-line react-hooks/exhaustive-deps` |
| 9 | `BrowserSidebar.tsx:106` | `onReveal` 是 prop，直接加进依赖会让父组件每次渲染都重订阅——改用 ref 持有最新回调（`const onRevealRef = useRef(onReveal); useEffect(() => { onRevealRef.current = onReveal; }, [onReveal]);` 订阅回调里调 `onRevealRef.current?.()`），订阅 effect 的依赖保持 `[workspaceId]` |

- [ ] **Step 2: 每个文件跑它自己的测试**

Run（renderer 目录）: `npx pnpm@9.0.0 vitest run src/components/im/MentionInput.test.tsx src/components/layout/ActivityBar.test.tsx src/components/settings/PluginSettings.test.tsx src/components/task-board/ArchivedGroupSection.test.tsx src/components/task-board/GroupManageList.test.tsx src/components/task-board/TaskDetailPanel.test.tsx src/components/task-board/TaskSidebarPanel.test.tsx src/components/workspace/BrowserSidebar.test.tsx`
Expected: 全过（文件名以实际存在的为准；不存在的跳过并在报告里列出）。若有用例因 effect 触发次数变化而红——说明改动改变了行为，回到 Step 1 换改法，不要改测试迁就。

- [ ] **Step 3: 全量 + lint**

Run（renderer 目录）: `npx pnpm@9.0.0 vitest run` → 278 文件 / 4060 用例全过；仓库根目录 `npx pnpm@9.0.0 lint` → renderer **0 problems**（原来 9 个 warning），electron 干净；根目录 `npx pnpm@9.0.0 typecheck` → 0 错。

- [ ] **Step 4: 提交**

```bash
git add renderer/src/components/im/MentionInput.tsx renderer/src/components/layout/ActivityBar.tsx renderer/src/components/task-board/ArchivedGroupSection.tsx renderer/src/components/task-board/GroupManageList.tsx renderer/src/components/task-board/TaskSidebarPanel.tsx renderer/src/components/settings/PluginSettings.tsx renderer/src/components/task-board/TaskDetailPanel.tsx renderer/src/components/workspace/BrowserSidebar.tsx
git commit -m "chore(renderer): 清掉 9 个 react-hooks lint warning（依赖数组与 memo 输入修正，行为不变）"
```

---

### Task 8: renderer 测试桩——`window.api` 的命名空间成员不可写

**Files:**
- Modify: `renderer/src/test-setup.ts`
- Create: `renderer/src/test-setup.test.ts`

**背景:** `ipc` 命名空间在首次访问时整体拷贝并缓存（`renderer/src/ipc/client.ts` 的 `wrapNamespace` / `namespaceCache`），测试里「替换 `mockApi.task.resume` 属性」对组件不可见——2026-11-30 ResumeNotice 的用例因此空转了 11 天。让这种写法**在赋值那一刻就报错**：`window.api` 改成存取器属性，赋值时把每个命名空间对象 `Object.freeze`。`vi.fn()` 成员不受影响（`mockResolvedValue` 等改的是 mock 内部状态，不是属性）。

- [ ] **Step 1: 写失败的测试**（`renderer/src/test-setup.test.ts`）

```ts
import { describe, it, expect, vi } from 'vitest';

type ApiStub = { task: { resume: ReturnType<typeof vi.fn> }; hub: Record<string, unknown> };
const win = window as unknown as { api: ApiStub };

describe('window.api 测试桩', () => {
  it('安装后替换命名空间成员立刻报错（不再静默失效）', () => {
    win.api = { task: { resume: vi.fn() }, hub: {} };
    expect(() => { win.api.task.resume = vi.fn(); }).toThrow(TypeError);
  });

  it('vi.fn 成员的配置方法照常可用；整体重新赋值照常可用', () => {
    win.api = { task: { resume: vi.fn() }, hub: {} };
    expect(() => win.api.task.resume.mockResolvedValue({ ok: true })).not.toThrow();
    win.api = { task: { resume: vi.fn().mockResolvedValue(1) }, hub: {} };
    expect(win.api.task.resume).not.toThrow();
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run（renderer 目录）: `npx pnpm@9.0.0 vitest run src/test-setup.test.ts`
Expected: 第一条红（成员仍可写）；第二条绿。

- [ ] **Step 3: 实现**

`renderer/src/test-setup.ts` 追加：

```ts
// window.api 测试桩：命名空间成员不可写（见本文件头注释）
type ApiLike = Record<string, unknown>;
let installedApi: unknown = undefined;
function freezeNamespaces(api: unknown): void {
  if (api === null || typeof api !== 'object') return;
  for (const value of Object.values(api as ApiLike)) {
    if (value !== null && typeof value === 'object') Object.freeze(value);
  }
}
Object.defineProperty(window, 'api', {
  configurable: true,
  enumerable: true,
  get: () => installedApi,
  set: (next: unknown) => { freezeNamespaces(next); installedApi = next; },
});
```

文件头注释写明缘由（命名空间缓存 + ResumeNotice 案例）。

- [ ] **Step 4: 全量 renderer**

Run（renderer 目录）: `npx pnpm@9.0.0 vitest run`
Expected: 279 文件（多一个 `test-setup.test.ts`）/ 4062 用例全过。若有既有用例因为「安装后又改命名空间成员」而红——**那些正是空转或潜在空转的用例**：逐个改成在 `window.api = {…}` 之前改成员、或改用 `vi.fn` 的 `mock*` 方法，并在报告里列出每一处。不要为了让它们过而放宽冻结。

- [ ] **Step 5: 提交**

```bash
git add renderer/src/test-setup.ts renderer/src/test-setup.test.ts
git commit -m "test(renderer): window.api 测试桩的命名空间成员改为不可写——替换属性的写法立即报错"
```

---

### Task 9: 文档与规则同步

**Files:**
- Modify: `.opencode/skills/momo-test-rules/SKILL.md`
- Modify: `CHANGELOG.md`、`AGENTS.md`、`docs/specs/2026-11-10-oauth-module-design.md`、`docs/specs/2026-11-30-mcp-oauth-static-client-discovery-design.md`

- [ ] **Step 1: 测试规则技能**：在「回归锁标准写法」之后加一节「回归锁的鉴别力验证（先坐实盲区，再用变异证明）」：① 测试落地即绿的改写（尤其是锁「某事不发生」的）先在**旧用例**上施加目标缺陷、确认旧用例漏网；② 对新用例用**至少两种形态**的变异证明有牙（如「同步删行」与「延迟重拉后删行」），每种变异恰好让目标用例变红；③ 每次变异后 `git checkout -- <生产文件>` 还原并核对 `git status --porcelain`；④ 把红 / 还原 / 绿的输出写进报告。案例摘要补 ResumeNotice（2026-11-30）。

- [ ] **Step 2: CHANGELOG**：在文件顶部 `## [未发布] — 模型用途类别…` 之前新增 `## [未发布] — MCP OAuth 预注册客户端与发现修正（主进程）` 小节，分「能力」「修正」「已知限制」三块：能力（设置块与两个 IPC 通道、注册策略三级、`effectiveCallbackUri`、失败推送与提示表、删除 MCP 清 Secret）；修正（401 头优先与基路径候选、scope 四级、`resource` 进令牌请求、`discoverForResource` 等价重构后删除、密钥环失败回滚、换令牌阶段提示、资源地址去查询串、插件重同步保留用户状态〔同一个插件〕、清空 Client ID 不复用预注册客户端、事件缓冲区不向外抛）；已知限制（CIMD 不做；授权服务器发现遇 issuer 不一致直接抛；非插件来源的覆盖安装仍清空 OAuth 绑定；界面尚未落地）。引用两份设计稿。

- [ ] **Step 3: AGENTS.md**：「架构关键点」加一条「**MCP OAuth 注册策略与发现（2026-11-30 设计，12-01 主进程落地）**」——取舍一句话「预注册 → 复用 → 动态，发现以 401 头为准」，要点：设置块（`mcp_definitions.oauth_client_json` + 密钥环）、三级策略与端口规则、`client_origin`、`resolveMcpAuthorization` 的候选顺序与 scope 四级、失败推送 `setAuthorizationFailureListener`、整行覆盖注册对同一个插件保留用户级状态；「关键文档」加 11-30 设计稿与两份计划；「测试命令多带了位置参数」一行的汇总数字留给控制器在全量跑完后填（本任务先不写数字）。

- [ ] **Step 4: 设计稿加注**：`2026-11-10-oauth-module-design.md` 顶部加一段「2026-11-30 起 MCP 分支的注册与发现由 `2026-11-30-mcp-oauth-static-client-discovery-design.md` 接管：§7.2 的 401 头优先已落实；§18 风险表『手工 client_id 一等路径』已接到主流程；§8 的发起流程按新设计稿 §8.2–§8.7」。`2026-11-30-…-design.md` 就地修订：§8.2 加 `client_origin` 规则（清空 Client ID 不复用预注册客户端）；§8.7 提示表按阶段（换令牌阶段只三类）；§8.11 整行覆盖对同一个插件保留绑定两列与启停；§9 行为变化表补三行；§16 风险 6 标「已修（2026-12-01）」；§17 第 6 条与 Minor 7 的「park」改为已落地。

- [ ] **Step 5: 提交**

```bash
git add .opencode/skills/momo-test-rules/SKILL.md CHANGELOG.md AGENTS.md docs/specs/2026-11-10-oauth-module-design.md docs/specs/2026-11-30-mcp-oauth-static-client-discovery-design.md
git commit -m "docs: OAuth 后续小修复批次的账本、架构要点与设计稿同步；测试规则补鉴别力验证"
```

---

## 本计划之后

- 界面那份计划（OAuth 设计稿 §8.10）：`McpOAuthSettings` 面板与三处接入、多行报错、等待框 `onFailure`；**先出静态预览给用户确认**；版本号随它合并时 +1。
- 内网验收（DAP-E）：只能由用户在内网执行；本批次的 Task 2 已把 DAP-E 的两种形态做成本地回归锁。
- AOCI 索引维护：所有受管对象稳定后最后做。
