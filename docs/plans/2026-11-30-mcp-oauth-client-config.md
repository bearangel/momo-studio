# MCP OAuth 客户端设置与发现修正（主进程）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 MCP 授权路径支持预注册客户端与 context 路径下的资源元数据发现，并把浏览器回调路径的失败送到界面。

**Architecture:** 全部改动在 Electron 主进程。发现抽成 `oauth/mcp-discovery.ts`（401 头优先、基路径候选、scope / resource 取值），注册策略抽成 `oauth/mcp-registration.ts`（预注册 → 复用 → 动态），每个 MCP 的设置存 `mcp_definitions.oauth_client_json` + 密钥环，`service.ts` 只做编排。对 renderer 的契约变化只有两个新 IPC 通道与一个既有的推送事件多带 `detail`。

**Tech Stack:** TypeScript strict、better-sqlite3（内联 SQL 迁移）、Electron IPC、vitest（真实 `http.createServer`，不打 fetch mock）。

**Spec:** `docs/specs/2026-11-30-mcp-oauth-static-client-discovery-design.md`（下文「设计稿」；本计划覆盖其 §15 的 P1 与 P2，P3 界面与 P4 收尾另出计划）

> **[加注 2026-12-01]** `discoverForResource` 已删除（`4adcda45`——本计划实施后期其生产调用方归零；候选循环已抽成 `fetchResourceMetadata`，连其 `accept` 参数一并删除），下文涉及 `discoverForResource` 的段落仅作历史参考；现行发现主流程为 `resolveMcpAuthorization`。

## Global Constraints

- 注释、提交说明用中文；标识符英文。TypeScript strict，禁 `any` / `@ts-ignore` / `as any`。Conventional Commits（`feat:` / `test:` / `refactor:`）。不动版本号。
- 依赖方向：`oauth/*` 可以 import `mcp/host-manager`，反向禁止——mcp 侧需要的 oauth 行为一律经 setter 注入（先例：`setMcpAuthResolver`）。
- 密钥只进密钥环（`storage/keychain` 的 `setSecret` / `getSecret` / `deleteSecret`），绝不落 SQLite；日志、trace、IPC 返回值里不得出现 secret、令牌、响应体。
- electron 的测试一律 `cd electron && node scripts/test.mjs <文件>`，绝不用裸 `vitest` 或裸 `node`。全量命令后面什么都不加。每个测试文件按既有写法自建隔离：`process.env.AP_USER_DATA_DIR` 指向临时目录、`runMigrations()`、`setKeychainImpl({ setSecret, getSecret, deleteSecret })` 换成内存 Map、`afterEach` 里 `closeDb()` 并删临时目录（样板见 `electron/tests/oauth/store.test.ts:30-40`）。
- 测试保真度（`momo-test-rules`）：网络边界用真实 socket；错误路径与空输入各有专项用例；只 mock 进程 / 网络边界。
- 改到 `electron/src/preload/index.ts` 或 `renderer/src/ipc/types.d.ts` 的任务，提交前在仓库根目录跑 `npx pnpm@9.0.0 typecheck`，两个 workspace 都要 0 错。
- 默认回调地址 `http://127.0.0.1:48484/callback`；默认端口常量 `DEFAULT_MCP_CALLBACK_PORT = 48484`。
- 本工作区上有正在运行的开发实例：不要启动、重启或杀死任何进程。
- 每个任务提交前：定点 `npx eslint <改动的 src 文件>` 0 error；测试文件要手工 eslint（electron 的 lint 不扫 tests/）。

## Review Focus

1. **库里的设置 JSON 被改坏**（手工编辑、旧版本写入）——读出来必须是「全空设置」并写一条 warn，不能让授权发起崩掉 → Task 3 Step 1。
2. **带 secret 的客户端**（复用一个机密客户端，或预注册时填了 Secret）——secret 必须从密钥环取出来，令牌请求体里要有它 → Task 9 Step 1。
3. **回调地址覆盖的边角写法**（大写主机、不写路径）——`http://LOCALHOST:8484` 与 `http://127.0.0.1:8484/` 都应被接受并归一 → Task 3 Step 1。
4. **授权服务器不支持动态注册、还没填 Client ID**——报错要说明该填 Client ID，并给出生效的回调地址 → Task 9 Step 1。
5. **两个预注册客户端同时授权**——第二个的报错要说「本应用另一个授权正在进行」，而不是「被其他程序占用」→ Task 9 Step 1。

---

### Task 1: 迁移 091 与连接表的「服务端登记的回调地址」

**Files:**
- Create: `electron/src/main/storage/migrations/091_mcp_oauth_client_config.ts`
- Modify: `electron/src/main/storage/migrations/index.ts`（数组末尾登记，约定同 032-090）
- Modify: `electron/src/main/oauth/types.ts:38-88`（`OAuthConnection` / `OAuthConnectionInsert`）
- Modify: `electron/src/main/oauth/store.ts:46-50, 65-154, 186-212`（`COLUMNS` / `Row` / `rowToConnection` / `insertConnection` / `PATCHABLE`）
- Test: `electron/tests/oauth/store.test.ts`
- Test:（执行期修订）末位哨兵测试文件——迁移数组「末位登记」约定靠既有哨兵锁定：`electron/tests/storage/migration-088-model-providers-max-concurrency.test.ts`、`electron/tests/storage/migration-089-dispatch-chain-settle.test.ts`、`electron/tests/storage/migration-090-momo-remove-acceptance-tools.test.ts`；新建 `electron/tests/storage/migration-091-mcp-oauth-client-config.test.ts`

**Interfaces:**
- Produces: `OAuthConnection.registeredRedirectUri: string | null`；`OAuthConnectionInsert.registeredRedirectUri?: string | null`；`updateConnection` 的 patch 支持 `registeredRedirectUri: string | null`；
  `findRegisteredClient(identity: string, resource: string): OAuthConnection | null`（`identity` = 连接行的 `issuer`）。
- Consumes: 无。

- [ ] **Step 1: 写失败的测试**（追加到 `store.test.ts`）

```ts
it('registered_redirect_uri 往返；updateConnection 可置 NULL', async () => {
  const c = insertConnection({ providerKey: 'k1', displayName: 'd', authorizationEndpoint: 'https://as/a', tokenEndpoint: 'https://as/t', clientId: 'c', issuer: 'https://as', source: 'mcp', registeredRedirectUri: 'http://127.0.0.1:40001/callback' });
  expect(getConnection(c.id)?.registeredRedirectUri).toBe('http://127.0.0.1:40001/callback');
  updateConnection(c.id, { registeredRedirectUri: null });
  expect(getConnection(c.id)?.registeredRedirectUri).toBeNull();
});

it('findRegisteredClient：同 issuer + resource、mcp 来源、已登记、非 revoked 的最近一条', () => {
  const base = { providerKey: '', displayName: 'd', authorizationEndpoint: 'https://as/a', tokenEndpoint: 'https://as/t', issuer: 'https://as', resource: 'https://rs/mcp', source: 'mcp' as const };
  insertConnection({ ...base, providerKey: 'a', clientId: 'revoked', status: 'revoked', registeredRedirectUri: 'http://127.0.0.1:40001/callback' });
  insertConnection({ ...base, providerKey: 'b', clientId: 'none', status: 'needs_reauth' });            // registered_redirect_uri 为 NULL
  insertConnection({ ...base, providerKey: 'c', clientId: 'other', resource: 'https://rs/other', registeredRedirectUri: 'http://127.0.0.1:40002/callback' });
  expect(findRegisteredClient('https://as', 'https://rs/mcp')).toBeNull();
  const ok = insertConnection({ ...base, providerKey: 'd', clientId: 'ok', status: 'needs_reauth', registeredRedirectUri: 'http://127.0.0.1:40003/callback' });
  expect(findRegisteredClient('https://as', 'https://rs/mcp')?.id).toBe(ok.id);
});

it('存量行读出 registeredRedirectUri 为 NULL（迁移只加列）', () => {
  const c = insertConnection({ providerKey: 'k2', displayName: 'd', authorizationEndpoint: 'https://as/a', tokenEndpoint: 'https://as/t', clientId: 'c', source: 'manual' });
  expect(getConnection(c.id)?.registeredRedirectUri).toBeNull();
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/oauth/store.test.ts`
Expected: FAIL，`registeredRedirectUri` 为 `undefined`、`findRegisteredClient` 不是函数。

- [ ] **Step 3: 实现**

`091_mcp_oauth_client_config.ts` 与 `079_oauth_module.ts` 同形（`export const migration091: Migration = { version: 91, sql: … }`），SQL：

```sql
ALTER TABLE mcp_definitions ADD COLUMN oauth_client_json TEXT;
ALTER TABLE oauth_connections ADD COLUMN registered_redirect_uri TEXT;
```

`store.ts`：`COLUMNS` 末尾加 `, registered_redirect_uri`；`Row` / `rowToConnection` / `insertConnection`（缺省写 NULL）/ `PATCHABLE` 与 `Patch` 同步加字段。`findRegisteredClient`：

```sql
SELECT ${COLUMNS} FROM oauth_connections
WHERE source = 'mcp' AND client_id != '' AND registered_redirect_uri IS NOT NULL
  AND status != 'revoked' AND issuer = ? AND resource = ?
ORDER BY created_at DESC, rowid DESC LIMIT 1
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/oauth/store.test.ts`
Expected: PASS（原有用例 + 新增 3 条）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/storage/migrations/091_mcp_oauth_client_config.ts electron/src/main/storage/migrations/index.ts electron/src/main/oauth/types.ts electron/src/main/oauth/store.ts electron/tests/oauth/store.test.ts
git commit -m "feat(oauth): 迁移 091——连接表记录服务端登记的回调地址"
```

---

### Task 2: MCP 行的 OAuth 设置列——整行覆盖保留、删除时通知

**Files:**
- Modify: `electron/src/main/mcp/host-manager.ts:384-414`（`registerMcpDefinition`）、`:547-560`（`deleteRegistered`）、文件末尾（setter 与新函数）
- Modify: `electron/src/main/plugin/mcp-sync.ts:150, 175`（两处裸 `DELETE`）
- Test: `electron/tests/mcp/mcp-oauth-config-column.test.ts`（新建，DB 隔离样板照抄 `electron/tests/mcp/host-manager-edit.test.ts`）

**Interfaces:**
- Produces:
  - `getMcpOAuthClientConfigJson(name: string): string | null`
  - `setMcpOAuthClientConfigJson(name: string, json: string | null): void`（未注册抛 `Error('MCP <name> 未注册')`）
  - `deleteMcpDefinitionRow(name: string): void`（删行，存在则调用删除钩子；不存在静默）
  - `setMcpDefinitionDeleteHook(hook: ((mcpName: string) => void) | null): void`
- Consumes: Task 1 的迁移（`oauth_client_json` 列）。

- [ ] **Step 1: 写失败的测试**

```ts
it('设置列可写可读；整行覆盖同名行后仍在', () => {
  const cfg: McpServerConfig = { id: 'i-1', name: 'dape', version: '1.0.0', transport: 'streamable_http', command: '', args: [], url: 'https://example.com/dape/mcp/mcp', source: 'custom' };
  registerMcpDefinition(cfg);
  setMcpOAuthClientConfigJson('dape', '{"clientId":"momo-studio"}');
  expect(getMcpOAuthClientConfigJson('dape')).toBe('{"clientId":"momo-studio"}');
  registerMcpDefinition({ ...cfg, url: 'https://example.com/dape/mcp/mcp2' });   // INSERT OR REPLACE 整行覆盖
  expect(getMcpOAuthClientConfigJson('dape')).toBe('{"clientId":"momo-studio"}');
});

it('未注册的名称写入抛中文错；读不存在的名称得 null', () => {
  expect(() => setMcpOAuthClientConfigJson('nope', '{}')).toThrow(/MCP nope 未注册/);
  expect(getMcpOAuthClientConfigJson('nope')).toBeNull();
});

it('deleteMcpDefinitionRow 删行并通知钩子；不存在的名称不通知', () => {
  const seen: string[] = [];
  setMcpDefinitionDeleteHook((n) => seen.push(n));
  registerMcpDefinition({ id: 'i-2', name: 'dape', version: '1.0.0', transport: 'streamable_http', command: '', args: [], url: 'https://example.com/mcp', source: 'custom' });
  deleteMcpDefinitionRow('dape');
  deleteMcpDefinitionRow('ghost');
  expect(getMcpConfig('dape')).toBeNull();
  expect(seen).toEqual(['dape']);
});

it('插件模块不再直接 DELETE mcp_definitions（写路径收敛回归锁）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../src/main/plugin/mcp-sync.ts'), 'utf-8');
  expect(src).not.toContain('DELETE FROM mcp_definitions');
  expect(src).toContain('deleteMcpDefinitionRow(');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/mcp/mcp-oauth-config-column.test.ts`
Expected: FAIL，三个新函数未导出。

- [ ] **Step 3: 实现**

- `registerMcpDefinition`：INSERT 前读出同名行的 `oauth_client_json`，把它加进 INSERT 的列与值（没有旧行写 NULL）。
- `deleteRegistered`（`host-manager.ts:547-560`）末尾的 DELETE 改为调用 `deleteMcpDefinitionRow`。
- `deleteMcpDefinitionRow`：`DELETE FROM mcp_definitions WHERE name = ?`，`changes > 0` 时调用钩子（`try/catch`，异常只 warn）。
- `mcp-sync.ts` 的 `pruneStaleMcpDefs` 与 `removePluginMcps` 两处裸 DELETE 改为 `deleteMcpDefinitionRow(name)`（从 `./…/mcp/host-manager` 导入，该文件已在导入 `registerMcpDefinition`）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/mcp/mcp-oauth-config-column.test.ts`
Expected: PASS（4 条）

Run: `cd electron && node scripts/test.mjs tests/mcp/host-manager-edit.test.ts tests/plugin`
Expected: PASS（相邻行为未变）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/mcp/host-manager.ts electron/src/main/plugin/mcp-sync.ts electron/tests/mcp/mcp-oauth-config-column.test.ts
git commit -m "feat(mcp): MCP 行的 OAuth 设置列——整行覆盖保留、删除时通知"
```

---

### Task 3: 设置块的类型、校验与密钥环读写

**Files:**
- Create: `electron/src/main/oauth/mcp-client-config.ts`（纯类型 + 校验 + 解析；只 import `../util/url-guard` 与 `./types`）
- Create: `electron/src/main/oauth/mcp-settings.ts`（库 + 密钥环编排）
- Modify: `electron/src/main/oauth/keys.ts`（新增一个键函数）
- Modify: `electron/src/main/oauth/types.ts:7-20`（`OAuthErrorCode` 加 `'invalid_oauth_config'`）
- Test: `electron/tests/oauth/mcp-client-config.test.ts`、`electron/tests/oauth/mcp-settings.test.ts`

**Interfaces:**
- Produces（`mcp-client-config.ts`）:

```ts
export interface McpOAuthClientConfig { clientId: string; scope: string; redirectUri: string; authServerMetadataUrl: string; }
export interface McpOAuthClientConfigView extends McpOAuthClientConfig { hasClientSecret: boolean; }
/** clientSecret 三态：undefined = 保留现值；null 或空串 = 清除；非空字符串 = 写入 */
export interface McpOAuthClientConfigInput extends McpOAuthClientConfig { clientSecret?: string | null; }
export const EMPTY_MCP_OAUTH_CLIENT_CONFIG: Readonly<McpOAuthClientConfig>;
export function isMcpOAuthClientConfigInput(value: unknown): value is McpOAuthClientConfigInput;   // 四个字符串字段必须都在且都是字符串
/** trim 并校验（scope 按空白切分后以单个空格拼回）；不合法抛 OAuthFailure('invalid_oauth_config', <指明字段>) */
export function validateMcpOAuthClientConfig(raw: McpOAuthClientConfig): McpOAuthClientConfig;
/** 只接受 http://127.0.0.1:端口/路径 或 http://localhost:端口/路径（无查询、无片段、无用户名密码）；否则 null */
export function parseLoopbackRedirectUri(redirectUri: string): { host: '127.0.0.1' | 'localhost'; port: number; path: string } | null;
/** 容错读取：NULL / 空 / 坏 JSON / 非对象 → EMPTY（坏值 warn 一条）；字段缺键按空串 */
export function parseMcpOAuthClientConfigJson(json: string | null | undefined): McpOAuthClientConfig;
```

- Produces（`mcp-settings.ts`）:

```ts
export function readMcpOAuthClientConfig(mcpName: string): McpOAuthClientConfig;                                   // 同步
export async function loadMcpOAuthClientConfigView(mcpName: string): Promise<McpOAuthClientConfigView>;
export async function saveMcpOAuthClientConfig(mcpName: string, input: McpOAuthClientConfigInput): Promise<McpOAuthClientConfigView>;
export async function getMcpOAuthClientSecret(mcpName: string): Promise<string | null>;
export async function clearMcpOAuthClientSecret(mcpName: string): Promise<void>;
```

- Produces（`keys.ts`）: `mcpClientSecretKey(mcpName: string): string` → `` `oauth.mcp.${mcpName}.client_secret` ``。
- Consumes: Task 2 的两个 json 读写函数。

- [ ] **Step 1: 写失败的测试**（`mcp-client-config.test.ts`）

```ts
it('校验：trim、空串即未设置', () => {
  expect(validateMcpOAuthClientConfig({ clientId: '  momo-studio ', scope: ' a  b ', redirectUri: '', authServerMetadataUrl: '' }))
    .toEqual({ clientId: 'momo-studio', scope: 'a b', redirectUri: '', authServerMetadataUrl: '' });
});
it('校验：回调地址覆盖只接受回环地址', () => {
  for (const bad of ['https://127.0.0.1:8484/callback', 'http://evil.com:8484/callback', 'http://127.0.0.1/callback', 'http://127.0.0.1:8484/callback?x=1', 'http://127.0.0.1:8484/callback#f', 'http://u:p@127.0.0.1:8484/callback', '127.0.0.1:8484/callback']) {
    expect(() => validateMcpOAuthClientConfig({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, redirectUri: bad })).toThrow(/回调地址覆盖/);
  }
  expect(parseLoopbackRedirectUri('http://LOCALHOST:8484')).toEqual({ host: 'localhost', port: 8484, path: '/' });
  expect(parseLoopbackRedirectUri('http://127.0.0.1:8484/oauth/callback')).toEqual({ host: '127.0.0.1', port: 8484, path: '/oauth/callback' });
});
it('校验：元数据地址须 https 或回环 http；scope 不含空 token', () => {
  expect(() => validateMcpOAuthClientConfig({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, authServerMetadataUrl: 'http://example.com/meta' })).toThrow(/元数据地址/);
  // （执行期修订）scope 先归一（trim + 折叠空白）再校验：`'a   '` 归一为 `'a'`，不抛；
  // 超长才抛——`'x'.repeat(1025)` 抛 /Scope/
  expect(validateMcpOAuthClientConfig({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, scope: 'a   ' }).scope).toBe('a');
  expect(() => validateMcpOAuthClientConfig({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, scope: 'x'.repeat(1025) })).toThrow(/Scope/);
  expect(validateMcpOAuthClientConfig({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, authServerMetadataUrl: 'http://127.0.0.1:9/meta' }).authServerMetadataUrl).toBe('http://127.0.0.1:9/meta');
});
it('容错读取：NULL / 坏 JSON / 非对象 → 全空；缺键按空串', () => {
  expect(parseMcpOAuthClientConfigJson(null)).toEqual(EMPTY_MCP_OAUTH_CLIENT_CONFIG);
  expect(parseMcpOAuthClientConfigJson('{oops')).toEqual(EMPTY_MCP_OAUTH_CLIENT_CONFIG);
  expect(parseMcpOAuthClientConfigJson('[1]')).toEqual(EMPTY_MCP_OAUTH_CLIENT_CONFIG);
  expect(parseMcpOAuthClientConfigJson('{"clientId":"c"}')).toEqual({ clientId: 'c', scope: '', redirectUri: '', authServerMetadataUrl: '' });
});
it('入参守卫：非对象、字段类型错、clientSecret 类型错都拒绝', () => {
  expect(isMcpOAuthClientConfigInput(null)).toBe(false);
  expect(isMcpOAuthClientConfigInput({ clientId: 1 })).toBe(false);
  expect(isMcpOAuthClientConfigInput({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientSecret: 5 })).toBe(false);
  expect(isMcpOAuthClientConfigInput({ ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientSecret: null })).toBe(true);
});
```

（`mcp-settings.test.ts`，DB + vault 样板照抄 `store.test.ts`；先 `registerMcpDefinition` 一条远程 MCP）

```ts
it('保存即整体替换非密四项；secret 三态；读视图不带 secret', async () => {
  const v1 = await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c1', clientSecret: 's3cret' });
  expect(v1).toEqual({ clientId: 'c1', scope: '', redirectUri: '', authServerMetadataUrl: '', hasClientSecret: true });
  expect(JSON.stringify(await loadMcpOAuthClientConfigView('dape'))).not.toContain('s3cret');
  expect(vault.get('oauth.mcp.dape.client_secret')).toBe('s3cret');
  await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c2' });          // undefined = 保留
  expect(vault.get('oauth.mcp.dape.client_secret')).toBe('s3cret');
  await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientSecret: null });     // null = 清除
  expect(vault.has('oauth.mcp.dape.client_secret')).toBe(false);
  expect(readMcpOAuthClientConfig('dape').clientId).toBe('c2');
});
it('校验失败不落库；未注册的 MCP 抛错；清除 secret 幂等', async () => {
  await expect(saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, redirectUri: 'http://evil.com/x' })).rejects.toMatchObject({ code: 'invalid_oauth_config' });
  expect(getMcpOAuthClientConfigJson('dape')).toBeNull();
  await expect(loadMcpOAuthClientConfigView('ghost')).rejects.toThrow(/MCP ghost 未注册/);
  await clearMcpOAuthClientSecret('ghost');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/oauth/mcp-client-config.test.ts tests/oauth/mcp-settings.test.ts`
Expected: FAIL，两个模块不存在。

- [ ] **Step 3: 实现**

- `mcp-client-config.ts` 按 Interfaces 实现。`parseLoopbackRedirectUri` 用 `new URL()` 解析：协议 `http:`、主机小写后属于 `127.0.0.1` / `localhost`、`port` 非空且 1–65535、`pathname` 以 `/` 开头（空则取 `/`）、`search` / `hash` / `username` / `password` 均为空。
- `mcp-settings.ts`：`saveMcpOAuthClientConfig` 先 `validateMcpOAuthClientConfig`，再 `setMcpOAuthClientConfigJson(name, JSON.stringify(config))`，再按三态处理 secret（`setSecret` / `deleteSecret`）。`loadMcpOAuthClientConfigView` 在 `getMcpOAuthClientConfigJson` 返回 NULL 且 MCP 未注册时抛 `Error('MCP <name> 未注册')`（以 `getMcpConfig(name) === null` 判断）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/oauth/mcp-client-config.test.ts tests/oauth/mcp-settings.test.ts`
Expected: PASS（5 + 2 条）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/oauth/mcp-client-config.ts electron/src/main/oauth/mcp-settings.ts electron/src/main/oauth/keys.ts electron/src/main/oauth/types.ts electron/tests/oauth/mcp-client-config.test.ts electron/tests/oauth/mcp-settings.test.ts
git commit -m "feat(oauth): MCP OAuth 设置块的类型、校验与密钥环读写"
```

---

### Task 4: 设置读写的两个 IPC 通道

**Files:**
- Modify: `electron/src/main/oauth/ipc.handlers.ts:74-149`（新增两个 handler）
- Modify: `electron/src/preload/index.ts:371-385`（`oauth` 命名空间）
- Modify: `renderer/src/ipc/types.d.ts:2574-2680`（三个接口 + `OAuthApiSurface` 两个方法；注释「invoke 十一通道」改「十三通道」）
- Test: `electron/tests/ipc/preload-oauth-channel-contract.test.ts`（扩一个 `it`）

**Interfaces:**
- Consumes: Task 3 的 `isMcpOAuthClientConfigInput` / `saveMcpOAuthClientConfig` / `loadMcpOAuthClientConfigView`。
- Produces: 通道 `oauth:getMcpClientConfig(mcpName: string) → Promise<McpOAuthClientConfigView>`、`oauth:setMcpClientConfig(mcpName: string, input: McpOAuthClientConfigInput) → Promise<McpOAuthClientConfigView>`；renderer 类型 `McpOAuthClientConfig` / `McpOAuthClientConfigView` / `McpOAuthClientConfigInput`（与 electron 端仅结构对齐，跨进程独立定义）。

- [ ] **Step 1: 写失败的测试**（追加到 `preload-oauth-channel-contract.test.ts`）

```ts
it('设置读写的两个通道两侧都有，且 renderer 类型面声明了对应方法', () => {
  const main = extractChannels(read('electron/src/main/oauth/ipc.handlers.ts'));
  expect(main).toContain('oauth:getMcpClientConfig');
  expect(main).toContain('oauth:setMcpClientConfig');
  const types = read('renderer/src/ipc/types.d.ts');
  expect(types).toContain('getMcpClientConfig(mcpName: string): Promise<McpOAuthClientConfigView>');
  expect(types).toContain('setMcpClientConfig(mcpName: string, input: McpOAuthClientConfigInput): Promise<McpOAuthClientConfigView>');
  expect(types).toContain('interface McpOAuthClientConfigView extends McpOAuthClientConfig');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/ipc/preload-oauth-channel-contract.test.ts`
Expected: FAIL，通道不存在。

- [ ] **Step 3: 实现**

handler（入参防御与 `requireId` 同手法）：

```ts
ipcMain.handle('oauth:getMcpClientConfig', (_evt, mcpName: unknown) =>
  loadMcpOAuthClientConfigView(requireId(mcpName, 'MCP 名称')));
ipcMain.handle('oauth:setMcpClientConfig', (_evt, mcpName: unknown, input: unknown) => {
  const name = requireId(mcpName, 'MCP 名称');
  if (!isMcpOAuthClientConfigInput(input)) throw new OAuthFailure('invalid_oauth_config', 'OAuth 设置参数无效');
  return saveMcpOAuthClientConfig(name, input);
});
```

preload 两个 `invoke`；`types.d.ts` 加三个接口（定义照 Task 3 的 Interfaces）与两个方法。

- [ ] **Step 4: 跑测试与类型检查**

Run: `cd electron && node scripts/test.mjs tests/ipc/preload-oauth-channel-contract.test.ts`
Expected: PASS（3 条）

Run: `npx pnpm@9.0.0 typecheck`（仓库根目录）
Expected: 两个 workspace 0 错

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/oauth/ipc.handlers.ts electron/src/preload/index.ts renderer/src/ipc/types.d.ts electron/tests/ipc/preload-oauth-channel-contract.test.ts
git commit -m "feat(oauth): OAuth 设置读写的两个 IPC 通道"
```

---

### Task 5: 回环服务器——路径可配、返回实际端口、回跳错误码进 detail

**Files:**
- Modify: `electron/src/main/oauth/protocol/loopback-server.ts:13-29`（常量与 `LoopbackServerOptions` / `LoopbackServer`）、`:66-72`、`:88-98`、`:113-129`
- Test: `electron/tests/oauth/loopback-server.test.ts`

**Interfaces:**
- Produces: `DEFAULT_MCP_CALLBACK_PORT = 48484`（导出常量）；
  `LoopbackServerOptions.callbackPath?: string`（缺省 `/callback`；不合法在监听前抛 `OAuthFailure('invalid_oauth_config', '回调路径必须以 / 开头且不含查询串或片段')`）；
  `LoopbackServer.port: number`（实际监听端口）；
  回调带 `error=` 时拒绝的 `OAuthFailure` 第 4 参 `detail` = 错误码原文（如 `'invalid_scope'`）。
  （执行期修订）带 `error=` 的拒绝有两处——浏览器回环回调（`waitForCallback` 以该失败拒绝）与 `parseManualCallback`（手动粘贴的回调 URL 带 `error=`），两处的第 4 参都带错误码原文。

- [ ] **Step 1: 写失败的测试**

```ts
it('自定义回调路径：只认该路径，redirectUri 与 port 一致', async () => {
  const server = await startLoopbackServer({ host: '127.0.0.1', port: null, callbackPath: '/oauth/callback', expectedState: 'st-p', timeoutMs: 5000 });
  expect(server.redirectUri).toBe(`http://127.0.0.1:${server.port}/oauth/callback`);
  expect((await fetch(`${server.redirectUri.replace('/oauth/callback', '/callback')}?code=x&state=st-p`)).status).toBe(404);
  const waiting = server.waitForCallback();
  await fetch(`${server.redirectUri}?code=ok&state=st-p`);
  await expect(waiting).resolves.toEqual({ code: 'ok' });
  await server.close();
});
it('回调路径不合法在监听前拒绝', async () => {
  await expect(startLoopbackServer({ host: '127.0.0.1', port: null, callbackPath: 'callback', expectedState: 's' }))
    .rejects.toMatchObject({ code: 'invalid_oauth_config' });
});
it('?error= 回跳：拒绝并带错误码 detail', async () => {
  const server = await startLoopbackServer({ host: '127.0.0.1', port: null, expectedState: 'st-e', timeoutMs: 5000 });
  const waiting = server.waitForCallback();
  await fetch(`${server.redirectUri}?error=invalid_scope&state=st-e`);
  await expect(waiting).rejects.toMatchObject({ code: 'authorization_cancelled', detail: 'invalid_scope' });
  await server.close();
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/oauth/loopback-server.test.ts`
Expected: FAIL，`callbackPath` / `port` / `detail` 不存在。

- [ ] **Step 3: 实现**

- `const CALLBACK_PATH = '/callback'` 改为缺省值；路径校验抽成小函数，`startLoopbackServer` 开头调用。
- 处理器里 `url.pathname !== CALLBACK_PATH` 改为与 `opts.callbackPath ?? '/callback'` 比较；`redirectUri` 用同一路径。
- `:90` 的 `new OAuthFailure('authorization_cancelled', \`授权被拒绝：${error}\`)` 加第 4 参 `error`。
- 返回对象加 `port: address.port`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/oauth/loopback-server.test.ts`
Expected: PASS（原有 + 新增 3 条）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/oauth/protocol/loopback-server.ts electron/tests/oauth/loopback-server.test.ts
git commit -m "feat(oauth): 回环服务器支持自定义回调路径并返回实际端口"
```

---

### Task 6: 发现层——抽出候选循环、直连读取、解析 401 头的 scope

**Files:**
- Modify: `electron/src/main/oauth/protocol/discovery.ts:60-65`、`:177-260`
- Test: `electron/tests/oauth/discovery.test.ts`（夹具：`routes` / `hits`，见文件头）

**Interfaces:**
- Produces:
  - `parseChallengeScope(wwwAuthenticate: string): string | null`（正则与 `parseResourceMetadataUrl` 同式；执行期修订：带引号的取值整段取（`[^"]+`）——scope 按 RFC 6750 §3 是空格分隔列表，照抄 resource_metadata 的 `[^"\s,]+` 会在第一个空格截断、丢掉其余 scope 词）
  - `interface ResourceMetadataDocument { resource?: unknown; authorization_servers?: unknown; scopes_supported?: unknown }`
  - `fetchResourceMetadata(candidates: string[], fetchImpl: FetchLike, onAttempt?: (url: string, result: string) => void, accept?: (doc: ResourceMetadataDocument) => Promise<boolean>): Promise<{ url: string; doc: ResourceMetadataDocument } | null>`（逐个：`assertEndpointAllowed` → GET → `authorization_servers` 是数组才算命中；每个候选都回调 `onAttempt(url, 'HTTP 404' | '网络错误' | '缺少 authorization_servers' | 'HTTP 200')`；执行期修订：第 4 个可选参数 `accept` 对命中文档终审——返回 false 视为「这份文档里没有可用的授权服务器」，回调 `onAttempt(url, '授权服务器均不可用')` 并回退下一候选；`discoverForResource` 用它做逐 issuer 试发现）
  - `fetchAuthorizationServerMetadata(url: string, fetchImpl?: FetchLike): Promise<AuthServerMetadata>`（直连一个元数据地址；缺必需字段抛 `discovery_failed('授权服务器元数据缺少必需字段')`，取不到抛 `discovery_failed('无法读取授权服务器元数据')`；端点逐个过准入）
- `discoverForResource` 的行为不变，改为调用 `fetchResourceMetadata`。

- [ ] **Step 1: 写失败的测试**

```ts
it('parseChallengeScope：带引号 / 不带引号 / 缺失 / 夹在其它参数中间', () => {
  expect(parseChallengeScope('Bearer resource_metadata="https://x/.well-known/oauth-protected-resource", scope="mcp:access files:read"')).toBe('mcp:access files:read');
  expect(parseChallengeScope('Bearer scope=abc, resource_metadata="https://x"')).toBe('abc');
  expect(parseChallengeScope('Bearer resource_metadata="https://x"')).toBeNull();
  expect(parseChallengeScope('')).toBeNull();
});
it('fetchResourceMetadata：逐个候选，逐个回报结果，命中即停', async () => {
  routes['/dape/mcp/.well-known/oauth-protected-resource'] = { status: 200, body: { resource: `${base}/dape/mcp`, authorization_servers: [base] } };
  routes['/nope'] = { status: 404, body: {} };
  routes['/noservers'] = { status: 200, body: { resource: `${base}/x` } };
  const abs = (p: string) => `${base}${p}`;
  const seen: Array<[string, string]> = [];
  const hit = await fetchResourceMetadata([abs('/nope'), abs('/noservers'), abs('/dape/mcp/.well-known/oauth-protected-resource'), abs('/never')], fetch as unknown as FetchLike, (u, r) => seen.push([u.replace(base, ''), r]));
  expect(hit?.url).toBe(abs('/dape/mcp/.well-known/oauth-protected-resource'));
  expect(seen).toEqual([['/nope', 'HTTP 404'], ['/noservers', '缺少 authorization_servers'], ['/dape/mcp/.well-known/oauth-protected-resource', 'HTTP 200']]);
});
it('fetchAuthorizationServerMetadata：直连读取；缺字段 / 非 JSON 报 discovery_failed', async () => {
  routes['/meta/ok'] = { status: 200, body: { issuer: base, authorization_endpoint: `${base}/a`, token_endpoint: `${base}/t`, registration_endpoint: `${base}/r` } };
  routes['/meta/bad'] = { status: 200, body: { issuer: base } };
  routes['/meta/html'] = { status: 200, raw: '<html>' };
  expect((await fetchAuthorizationServerMetadata(`${base}/meta/ok`)).registrationEndpoint).toBe(`${base}/r`);
  await expect(fetchAuthorizationServerMetadata(`${base}/meta/bad`)).rejects.toMatchObject({ code: 'discovery_failed' });
  await expect(fetchAuthorizationServerMetadata(`${base}/meta/html`)).rejects.toMatchObject({ code: 'discovery_failed' });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/oauth/discovery.test.ts`
Expected: FAIL，三个新导出不存在。

- [ ] **Step 3: 实现**

- 把 `discoverForResource` 里「逐候选 GET → 取 authorization_servers」的循环抽成 `fetchResourceMetadata`；`discoverForResource` 调用它后再对每个 issuer 调 `discoverAuthorizationServer`（现有测试全部保持绿）。
- `discoverAuthorizationServer` 里「解析一份文档为 `AuthServerMetadata`」的部分抽成内部函数 `parseAuthorizationServerDocument`，供 `fetchAuthorizationServerMetadata` 复用（后者不比对 issuer 与来源）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/oauth/discovery.test.ts`
Expected: PASS（原有 + 新增 3 条）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/oauth/protocol/discovery.ts electron/tests/oauth/discovery.test.ts
git commit -m "refactor(oauth): 发现层抽出资源元数据候选循环，支持直连读取与解析 401 头的 scope"
```

---

### Task 7: MCP 授权发现——401 头优先、基路径候选、scope 与 resource 取值

**Files:**
- Create: `electron/src/main/oauth/mcp-discovery.ts`
- Create: `electron/src/main/oauth/trace.ts`
- Modify: `electron/src/main/oauth/types.ts`（文件末尾加 trace 类型）
- Test: `electron/tests/oauth/mcp-discovery.test.ts`（新建；夹具照 `discovery.test.ts`，另记 `reqHeaders`）

**Interfaces:**
- Produces（`types.ts`）: `interface OAuthTraceEntry { step: string; url?: string; result: string }`、`type OAuthTrace = OAuthTraceEntry[]`。
- Produces（`trace.ts`）:
  - `formatTrace(trace: OAuthTrace, separator = '\n'): string`（每条 `「<step>：<url> → <result>」`，无 `url` 时省略中段）
  - `failWithTrace(code: OAuthErrorCode, headline: string, trace: OAuthTrace): OAuthFailure`（`message` = 首行 + 换行 + trace；`detail` = trace 单行）
- Produces（`mcp-discovery.ts`）:

```ts
export interface McpAuthorizationTarget { url: string; headers?: Record<string, string> }
export type McpScopeSource = 'settings' | 'challenge' | 'resource-metadata' | 'authorization-server' | 'none';
export interface McpAuthorizationInfo {
  authServer: AuthServerMetadata; resource: string; scopes: string; scopeSource: McpScopeSource; trace: OAuthTrace;
}
export function canonicalResourceUri(url: string): string;                       // 清 fragment、路径去尾斜杠；解析失败原样返回
export function resourceMetadataCandidates(resourceUrl: string, hintUrl: string | null): string[];
export async function probeMcpChallenge(target: McpAuthorizationTarget, fetchImpl: FetchLike, onAttempt?: (result: string) => void): Promise<{ status: number; wwwAuthenticate: string | null } | null>;   // （执行期修订）第 3 个可选参数 onAttempt 回报每次尝试的结果（「HTTP <状态>」/「HTTP <状态>（无 WWW-Authenticate）」/「超时」/「网络错误」），调用方记进轨迹
export async function resolveMcpAuthorization(
  target: McpAuthorizationTarget,
  settings: Pick<McpOAuthClientConfig, 'scope' | 'authServerMetadataUrl'>,
  fetchImpl?: FetchLike,
  trace?: OAuthTrace,                      // 每一步追加一条，调用方拿去拼诊断文案
): Promise<McpAuthorizationInfo>;
```

- Consumes: Task 6 的 `fetchResourceMetadata` / `fetchAuthorizationServerMetadata` / `parseChallengeScope` / `parseResourceMetadataUrl` / `discoverAuthorizationServer`；Task 3 的 `McpOAuthClientConfig`。

- [ ] **Step 1: 写失败的测试**

夹具路由（`base` = 本地服务器地址）：
- `POST /dape/mcp/mcp` → 401，头 `www-authenticate: Bearer resource_metadata="<base>/dape/mcp/.well-known/oauth-protected-resource", scope="mcp:access"`；记录请求头。
- `GET /dape/mcp/.well-known/oauth-protected-resource` → `{ resource: '<base>/dape/mcp', authorization_servers: [base], scopes_supported: ['mcp:access', 'extra'] }`
- `GET /.well-known/oauth-authorization-server` → `{ issuer: base, authorization_endpoint: '<base>/a', token_endpoint: '<base>/t', scopes_supported: ['as1', 'as2'] }`（**无** `registration_endpoint`）

```ts
it('401 头优先：只请求头里给的元数据地址；resource 取元数据声明；scope 取头里的', async () => {
  const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' });
  expect(hits).toContain('/dape/mcp/.well-known/oauth-protected-resource');
  expect(hits).not.toContain('/.well-known/oauth-protected-resource/dape/mcp/mcp');
  expect(info.resource).toBe(`${base}/dape/mcp`);
  expect(info.scopes).toBe('mcp:access');
  expect(info.scopeSource).toBe('challenge');
  expect(info.authServer.registrationEndpoint).toBeNull();
});
it('无 401 头时按候选猜，基路径追加式命中（DAP-E 的形状）', async () => {
  routes['/dape/mcp/mcp'] = { status: 404, body: {} };        // 覆盖：不带 www-authenticate
  const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' });
  expect(hits.filter((h) => h.includes('oauth-protected-resource'))).toEqual([
    '/.well-known/oauth-protected-resource/dape/mcp/mcp',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/dape/mcp',
    '/dape/mcp/.well-known/oauth-protected-resource',
  ]);
  expect(info.scopes).toBe('mcp:access extra');
  expect(info.scopeSource).toBe('resource-metadata');
});
it('候选顺序与去重（纯函数）', () => {
  expect(resourceMetadataCandidates('https://h/dape/mcp/mcp', null)).toEqual([
    'https://h/.well-known/oauth-protected-resource/dape/mcp/mcp', 'https://h/.well-known/oauth-protected-resource',
    'https://h/.well-known/oauth-protected-resource/dape/mcp', 'https://h/dape/mcp/.well-known/oauth-protected-resource',
    'https://h/dape/mcp/mcp/.well-known/oauth-protected-resource',
  ]);
  expect(resourceMetadataCandidates('https://h/mcp', 'https://h/x/.well-known/oauth-protected-resource')).toEqual([
    'https://h/x/.well-known/oauth-protected-resource', 'https://h/.well-known/oauth-protected-resource/mcp',
    'https://h/.well-known/oauth-protected-resource', 'https://h/mcp/.well-known/oauth-protected-resource',
  ]);
});
it('scope 四级：设置 > 401 头 > 资源元数据 > 授权服务器元数据 > 省略', async () => {
  expect((await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: 'custom', authServerMetadataUrl: '' })).scopeSource).toBe('settings');
  routes['/dape/mcp/.well-known/oauth-protected-resource'] = { status: 200, body: { resource: `${base}/dape/mcp`, authorization_servers: [base] } };   // 无 scopes_supported
  routes['/dape/mcp/mcp'] = { status: 404, body: {} };                                                      // 也无头
  const viaAs = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: '' });
  expect(viaAs.scopes).toBe('as1 as2');
  expect(viaAs.scopeSource).toBe('authorization-server');
});
it('填了元数据地址：不探测 MCP 端点；resource 用规范化端点地址', async () => {
  routes['/dape/oauth/.well-known/oauth-authorization-server'] = { status: 200, body: { issuer: `${base}/dape/oauth`, authorization_endpoint: `${base}/a`, token_endpoint: `${base}/t` } };
  const info = await resolveMcpAuthorization({ url: `${base}/dape/mcp/mcp` }, { scope: '', authServerMetadataUrl: `${base}/dape/oauth/.well-known/oauth-authorization-server` });
  expect(hits).not.toContain('/dape/mcp/mcp');
  expect(info.resource).toBe(`${base}/dape/mcp/mcp`);
  expect(info.scopeSource).toBe('none');
});
it('全部候选失败 → discovery_failed，message 逐条列出试过的地址与结果', async () => {
  await expect(resolveMcpAuthorization({ url: `${base}/nothing/here` }, { scope: '', authServerMetadataUrl: '' }))
    .rejects.toMatchObject({ code: 'discovery_failed', message: expect.stringContaining('/.well-known/oauth-protected-resource/nothing/here') });
});
it('探测请求不带 Authorization，形状同 HttpMcpClient 的 initialize', async () => {
  await probeMcpChallenge({ url: `${base}/dape/mcp/mcp`, headers: { Authorization: 'Bearer stale', 'X-A': '1' } }, fetch as unknown as FetchLike);   // 直接用全局 fetch
  expect(lastProbeHeaders.authorization).toBeUndefined();
  expect(lastProbeHeaders['x-a']).toBe('1');
  expect(JSON.parse(lastProbeBody).method).toBe('initialize');
});
it('canonicalResourceUri：去片段与尾斜杠，大写归一；解析失败原样', () => {
  expect(canonicalResourceUri('HTTPS://Example.com:443/mcp/#f')).toBe('https://example.com/mcp');
  expect(canonicalResourceUri('not a url')).toBe('not a url');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/oauth/mcp-discovery.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现**

`resolveMcpAuthorization` 的顺序（设计稿 §8.1）：
1. `settings.authServerMetadataUrl` 非空 → `fetchAuthorizationServerMetadata(url)`；`resource = canonicalResourceUri(target.url)`；scope 只看设置与授权服务器元数据；失败经 `failWithTrace('discovery_failed', '无法读取填写的授权服务器元数据地址：' + url, trace)` 抛出。
2. `probeMcpChallenge`：`POST target.url`，请求头 `Content-Type: application/json`、`Accept: application/json, text/event-stream`、去掉 `authorization` 后的 `target.headers`，请求体同 `electron/src/main/mcp/http-client.ts:64-70` 的 `initialize`，`AbortSignal.timeout(10_000)`；任何失败返回 null 并记 trace。
3. `fetchResourceMetadata(resourceMetadataCandidates(url, hint), fetchImpl, 记 trace)` → null 则 `failWithTrace('discovery_failed', '无法找到这个服务器的 OAuth 配置信息。若管理员给过授权服务器元数据地址，填到「高级：OAuth 设置」里；也可以把下面的结果发给管理员', trace)`。
4. 对每个 issuer 调 `discoverAuthorizationServer`（trace 记 `issuer`、有无 `registration_endpoint`）。
5. scope 按 `settings.scope` → 头 → `doc.scopes_supported` → `authServer.scopesSupported` → `''`；`resource` = `doc.resource`（非空字符串）否则 `canonicalResourceUri(target.url)`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/oauth/mcp-discovery.test.ts`
Expected: PASS（8 条）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/oauth/mcp-discovery.ts electron/src/main/oauth/trace.ts electron/src/main/oauth/types.ts electron/tests/oauth/mcp-discovery.test.ts
git commit -m "feat(oauth): MCP 授权发现——401 头优先、基路径候选、scope 与 resource 取值"
```

---

### Task 8: 令牌交换与刷新请求带 resource

**Files:**
- Modify: `electron/src/main/oauth/protocol/token.ts:17-37, 186-224`
- Modify: `electron/src/main/oauth/service.ts:373-383`（`exchangeCode` 调用）
- Modify: `electron/src/main/oauth/lifecycle.ts:97-105`（`refreshTokens` 调用）
- Test: `electron/tests/oauth/token.test.ts`、`electron/tests/oauth/lifecycle.test.ts`

**Interfaces:**
- Produces: `ExchangeCodeRequest.resource?: string | null`、`RefreshRequest.resource?: string | null`；有值时写进请求体，先于 `extraParams`（显式配置仍可覆盖）。

- [ ] **Step 1: 写失败的测试**（`token.test.ts`，沿用文件里捕获请求体的夹具）

```ts
it('授权码交换带 resource；为空不带；extraParams 可覆盖', async () => {
  expect(await captureExchangeBody({ resource: 'https://rs/mcp' })).toMatch(/(^|&)resource=https%3A%2F%2Frs%2Fmcp(&|$)/);
  expect(await captureExchangeBody({ resource: null })).not.toContain('resource=');
  expect(await captureExchangeBody({ resource: 'https://rs/mcp', extraParams: { resource: 'https://rs/other' } })).toContain('resource=https%3A%2F%2Frs%2Fother');
});
it('刷新请求带 resource；为空不带', async () => {
  expect(await captureRefreshBody({ resource: 'https://rs/mcp' })).toContain('resource=https%3A%2F%2Frs%2Fmcp');
  expect(await captureRefreshBody({ resource: null })).not.toContain('resource=');
});
```

（`lifecycle.test.ts`）

```ts
it('doRefresh 把连接行上的 resource 写进刷新请求体', async () => {
  // 插一条 connected 连接：resource 'https://rs/mcp'，带 refresh_token；让令牌端点临近过期
  await ensureFreshAccessToken(conn.id);
  expect(lastRefreshBody.get('resource')).toBe('https://rs/mcp');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/oauth/token.test.ts tests/oauth/lifecycle.test.ts`
Expected: FAIL，请求体里没有 `resource`。

- [ ] **Step 3: 实现**

`token.ts` 两个请求接口加可选字段；`exchangeCode` / `refreshTokens` 在 `applyClientAuth` 之后、`extraParams` 循环之前 `if (req.resource) body.set('resource', req.resource)`。`service.ts` 传 `resource: req.resource`；`lifecycle.ts` 传 `resource: conn.resource`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/oauth/token.test.ts tests/oauth/lifecycle.test.ts`
Expected: PASS（原有 + 新增 3 条）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/oauth/protocol/token.ts electron/src/main/oauth/service.ts electron/src/main/oauth/lifecycle.ts electron/tests/oauth/token.test.ts electron/tests/oauth/lifecycle.test.ts
git commit -m "feat(oauth): 令牌交换与刷新请求带 resource"
```

---

### Task 9: 注册策略三级与 `service.ts` 的编排改造

**Files:**
- Create: `electron/src/main/oauth/mcp-registration.ts`
- Modify: `electron/src/main/oauth/service.ts:147-317, 364-409`（`computeProviderKey` 抽 identity、`buildRequirement` MCP 分支、`ensureClientRegistration` → `attachClient`、`beginAuthorization`、`finishAuthorization`）
- Test: `electron/tests/oauth/mcp-registration.test.ts`（新建）、`electron/tests/oauth/service.test.ts`（扩 MCP 分支用例）

**Interfaces:**
- Produces（`mcp-registration.ts`）:

```ts
export type ClientRegistrationMode = 'preregistered' | 'reused' | 'dynamic' | 'manual';
export interface McpCallbackAddress { host: '127.0.0.1' | 'localhost'; port: number | null; path: string }   // port null = 系统分配
export interface RegistrationPlan {
  mode: ClientRegistrationMode; callback: McpCallbackAddress;
  clientId: string | null; clientSecret: string | null; clientAuthMethod: ClientAuthMethod;
  reusedConnectionId: string | null;
}
export function defaultMcpCallbackAddress(): McpCallbackAddress;                 // { host: '127.0.0.1', port: DEFAULT_MCP_CALLBACK_PORT, path: '/callback' }
export function toDynamicPlan(plan: RegistrationPlan): RegistrationPlan;         // 端口置 null、客户端清空、mode 'dynamic'
export function portInUseMessage(port: number, anotherAuthorizationPending: boolean, mode: ClientRegistrationMode): string;
export function providerIdentity(req: Pick<AuthRequirement, 'issuer' | 'authorizationEndpoint'>): string;   // issuer ?? origin(authorizationEndpoint)，与 computeProviderKey 同口径
export function effectiveCallbackUri(settings: Pick<McpOAuthClientConfig, 'redirectUri'>): string;           // （执行期修订）预注册将生效的回调地址：覆盖值可解析用归一值，否则默认地址——指引文案用
export async function planMcpClientRegistration(input: {
  mcpName: string; settings: McpOAuthClientConfig; issuer: string | null; resource: string; trace: OAuthTrace;   // （执行期修订）issuerIdentity: string → issuer: string | null——元数据缺 issuer 时为 null → 跳过复用并记轨迹，落动态注册
}): Promise<RegistrationPlan>;
```

- Produces（`service.ts`）: `setAuthorizationFailureListener` 属 Task 10；本任务不动它。
- Consumes: Task 1 `findRegisteredClient`；Task 3 `parseLoopbackRedirectUri` / `parseMcpOAuthClientConfigJson` / `getMcpOAuthClientSecret`；Task 2 `getMcpOAuthClientConfigJson`；Task 5 `callbackPath` / `port`；Task 7 `resolveMcpAuthorization` / `failWithTrace`。

- [ ] **Step 1: 写失败的测试**（`mcp-registration.test.ts`，DB + vault 样板；纯函数部分不需要 DB）

```ts
it('默认回调地址与端口占用文案', () => {
  expect(defaultMcpCallbackAddress()).toEqual({ host: '127.0.0.1', port: 48484, path: '/callback' });
  expect(portInUseMessage(48484, false, 'preregistered')).toContain('被其他程序占用');
  expect(portInUseMessage(48484, true, 'preregistered')).toContain('本应用另一个授权正在进行');
  expect(portInUseMessage(48484, false, 'preregistered')).toContain('回调地址覆盖');
  expect(portInUseMessage(8484, false, 'manual')).not.toContain('回调地址覆盖');
});
it('预注册：clientId 非空即用；有 secret 走 client_secret_post；覆盖地址被拆成 host/port/path', async () => {
  vault.set('oauth.mcp.dape.client_secret', 'sec');
  const plan = await planMcpClientRegistration({ mcpName: 'dape', settings: { clientId: 'momo-studio', scope: '', redirectUri: 'http://localhost:8484/oauth/callback', authServerMetadataUrl: '' }, issuer: 'https://as', resource: 'https://rs/mcp', trace: [] });
  expect(plan).toMatchObject({ mode: 'preregistered', clientId: 'momo-studio', clientSecret: 'sec', clientAuthMethod: 'client_secret_post', callback: { host: 'localhost', port: 8484, path: '/oauth/callback' } });
});
it('复用：取旧连接的客户端与已登记回调地址，secret 从旧连接的键取；端口被占不在这一层处理', async () => {
  const old = insertConnection({ providerKey: 'k', displayName: 'd', authorizationEndpoint: 'https://as/a', tokenEndpoint: 'https://as/t', issuer: 'https://as', resource: 'https://rs/mcp', clientId: 'dcr-9', clientAuthMethod: 'client_secret_basic', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: 'http://127.0.0.1:40009/callback' });
  vault.set(`oauth.${old.id}.client_secret`, 'dcr-secret');
  const plan = await planMcpClientRegistration({ mcpName: 'dape', settings: EMPTY_MCP_OAUTH_CLIENT_CONFIG, issuer: 'https://as', resource: 'https://rs/mcp', trace: [] });
  expect(plan).toMatchObject({ mode: 'reused', clientId: 'dcr-9', clientSecret: 'dcr-secret', clientAuthMethod: 'client_secret_basic', reusedConnectionId: old.id, callback: { port: 40009 } });
});
it('无可复用、或已登记地址解析不出 → 动态注册（系统分配端口）', async () => {
  expect((await planMcpClientRegistration({ mcpName: 'x', settings: EMPTY_MCP_OAUTH_CLIENT_CONFIG, issuer: 'https://as', resource: 'https://rs/none', trace: [] })).mode).toBe('dynamic');
});
```

（`service.test.ts` 追加。夹具补四样：① `POST /dape/mcp/mcp` → 401，头 `www-authenticate: Bearer resource_metadata="<base>/dape/mcp/.well-known/oauth-protected-resource", scope="mcp:access"`；② `GET /dape/mcp/.well-known/oauth-protected-resource` → `{ resource: '<base>/dape/mcp', authorization_servers: ['<base>/static'] }`；③ `GET /.well-known/oauth-authorization-server/static` → `{ issuer: '<base>/static', authorization_endpoint: '<base>/static/a', token_endpoint: '<base>/token' }`，**不带** `registration_endpoint`（必须放在路径感知的位置：授权服务器发现对 issuer 不一致的文档是直接抛错，不是跳过）；④ 计数器 `registerHits`（`POST /register` 的次数）。注册三条远程 MCP：`dape` 与 `dape2`（url 都是 `<base>/dape/mcp/mcp`，`source: 'custom'`），以及 url 为 `<base>/mcp` 的 `mcp`（走原有夹具，带注册端点）。助手：`freePort()` 起一个 `listen(0)` 的服务器读端口后关掉；`blockPort(p)` 起一个监听 `p` 的服务器并返回它的关闭函数。）

```ts
it('预注册 + 无动态注册端点：固定回调地址走通全流程，不发注册请求', async () => {
  registerMcpDefinition({ id: 'i-dape', name: 'dape', version: '1.0.0', transport: 'streamable_http', command: '', args: [], url: `${base}/dape/mcp/mcp`, source: 'custom' });
  const port = await freePort();
  setMcpOAuthClientConfigJson('dape', JSON.stringify({ clientId: 'momo-studio', scope: '', redirectUri: `http://127.0.0.1:${port}/callback`, authServerMetadataUrl: '' }));
  registerHits = 0;
  const begin = await beginAuthorization({ mcpName: 'dape' });
  expect(begin.redirectUri).toBe(`http://127.0.0.1:${port}/callback`);
  const authUrl = new URL(begin.authorizationUrl!);
  expect(authUrl.searchParams.get('client_id')).toBe('momo-studio');
  expect(authUrl.searchParams.get('redirect_uri')).toBe(`http://127.0.0.1:${port}/callback`);
  expect(authUrl.searchParams.get('resource')).toBe(`${base}/dape/mcp`);
  expect(authUrl.searchParams.get('scope')).toBe('mcp:access');
  expect(registerHits).toBe(0);
  const view = await completeWithManualCallback({ pendingId: begin.pendingId!, input: `${begin.redirectUri}?code=a&state=${authUrl.searchParams.get('state')}` });
  const conn = getConnection(view.id)!;
  expect(conn.clientId).toBe('momo-studio');
  expect(conn.registeredRedirectUri).toBe(`http://127.0.0.1:${port}/callback`);
  expect(lastTokenRequest!.body.get('resource')).toBe(`${base}/dape/mcp`);
});
it('预注册端口被占：不换端口，报 redirect_port_in_use 并指出出口', async () => {
  const blocker = http.createServer(); await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
  const port = (blocker.address() as AddressInfo).port;
  setMcpOAuthClientConfigJson('dape', JSON.stringify({ clientId: 'momo-studio', scope: '', redirectUri: `http://127.0.0.1:${port}/callback`, authServerMetadataUrl: '' }));
  await expect(beginAuthorization({ mcpName: 'dape' })).rejects.toMatchObject({ code: 'redirect_port_in_use', message: expect.stringContaining('回调地址覆盖') });
  await new Promise<void>((r) => blocker.close(() => r()));
});
it('预注册且带 secret：令牌请求体里有 client_secret（client_secret_post）', async () => {
  vault.set('oauth.mcp.dape.client_secret', 'sec');
  setMcpOAuthClientConfigJson('dape', JSON.stringify({ clientId: 'momo-studio', scope: '', redirectUri: `http://127.0.0.1:${await freePort()}/callback`, authServerMetadataUrl: '' }));
  const begin = await beginAuthorization({ mcpName: 'dape' });
  const state = new URL(begin.authorizationUrl!).searchParams.get('state');
  await completeWithManualCallback({ pendingId: begin.pendingId!, input: `${begin.redirectUri}?code=a&state=${state}` });
  expect(lastTokenRequest!.body.get('client_secret')).toBe('sec');
});
it('两个预注册授权同时进行：第二个报「本应用另一个授权正在进行」', async () => {
  const cfg = JSON.stringify({ clientId: 'c', scope: '', redirectUri: `http://127.0.0.1:${await freePort()}/callback`, authServerMetadataUrl: '' });
  setMcpOAuthClientConfigJson('dape', cfg);
  setMcpOAuthClientConfigJson('dape2', cfg);
  const first = await beginAuthorization({ mcpName: 'dape' });
  await expect(beginAuthorization({ mcpName: 'dape2' })).rejects.toMatchObject({ code: 'redirect_port_in_use', message: expect.stringContaining('本应用另一个授权正在进行') });
  await cancelAuthorization(first.pendingId!);
});
it('复用已注册客户端：不发注册请求，监听上次登记的端口；端口被占则改走动态注册', async () => {
  // 走带 registration_endpoint 的默认授权服务器路由；先插一条 needs_reauth 的旧连接
  const p1 = await freePort();
  const old = insertConnection({ providerKey: 'k-old', displayName: 'dape', authorizationEndpoint: `${base}/authorize`, tokenEndpoint: `${base}/token`, issuer: base, resource: `${base}/mcp`, clientId: 'dcr-old', status: 'needs_reauth', source: 'mcp', registeredRedirectUri: `http://127.0.0.1:${p1}/callback` });
  registerHits = 0;
  const begin = await beginAuthorization({ mcpName: 'mcp' });
  expect(registerHits).toBe(0);
  expect(begin.redirectUri).toBe(`http://127.0.0.1:${p1}/callback`);
  expect(new URL(begin.authorizationUrl!).searchParams.get('client_id')).toBe('dcr-old');
  await cancelAuthorization(begin.pendingId!);
  await blockPort(p1);                                            // 占住 p1
  const again = await beginAuthorization({ mcpName: 'mcp' });
  expect(registerHits).toBe(1);
  expect(again.redirectUri).not.toBe(`http://127.0.0.1:${p1}/callback`);
  await cancelAuthorization(again.pendingId!);
  expect(getConnection(old.id)?.registeredRedirectUri).toBe(`http://127.0.0.1:${p1}/callback`);   // 端口被占不作废旧行
});
it('无注册端点、未填 Client ID：报错说明该填什么并给出回调地址', async () => {
  setMcpOAuthClientConfigJson('dape', null);
  await expect(beginAuthorization({ mcpName: 'dape' })).rejects.toMatchObject({
    code: 'registration_failed',
    message: expect.stringContaining('请向管理员申请预注册的 Client ID'),
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/oauth/mcp-registration.test.ts tests/oauth/service.test.ts`
Expected: FAIL，`mcp-registration` 模块不存在；`beginAuthorization` 对 `dape` 仍报旧文案。

- [ ] **Step 3: 实现**

- `mcp-registration.ts` 按 Interfaces；`planMcpClientRegistration` 的三级与设计稿 §8.2 一致，每级把结论写进 `trace`（`step: '注册策略'`）。
- `service.ts`：
  - `computeProviderKey` 改为调用 `providerIdentity`。
  - `buildRequirement(input, trace)`：MCP 分支读设置（`parseMcpOAuthClientConfigJson(getMcpOAuthClientConfigJson(config.name))`），调 `resolveMcpAuthorization({ url: config.url, headers: config.headers }, settings, undefined, trace)`，`scopes` / `resource` 取其产出；返回值带上 `mcpName` 与 `settings`。
  - 新内部函数 `startCallbackServer(plan, expectedState): Promise<{ server: LoopbackServer; plan: RegistrationPlan }>`：`redirect_port_in_use` 且 `plan.mode === 'reused'` → `toDynamicPlan` 后以系统分配端口重起；否则抛 `OAuthFailure('redirect_port_in_use', portInUseMessage(port, pending.size > 0, plan.mode))`。
  - `ensureClientRegistration` 改为 `attachClient(req, plan, server)`：`mode` 非 `dynamic` 直接填客户端信息；`dynamic` 且无 `registrationEndpoint` → `failWithTrace('registration_failed', '该授权服务器不支持自动注册。请向管理员申请预注册的 Client ID，填到「高级：OAuth 设置」；登记时回调地址用 ' + server.redirectUri, trace)`；`registerClient` 抛出的 `OAuthFailure` 先包成 `failWithTrace(err.code, err.message, trace)` 再抛。
  - `beginAuthorization`：手动分支构造 `mode: 'manual'` 的 plan（回调取 `redirectHost` / `redirectPort`，客户端取 `clientId` 等）；其余照Interfaces 编排。`PendingAuthorization` 加 `reusedConnectionId: string | null`。
  - `finishAuthorization`：`insertConnection` 加 `registeredRedirectUri: req.source === 'mcp' ? item.redirectUri : null`。
  - `beginAuthorization` 的 catch 里 `logger.warn('OAuth 授权发起失败', { mcpName, code, message })` 后原样抛出。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/oauth/mcp-registration.test.ts tests/oauth/service.test.ts`
Expected: PASS（`service.test.ts` 原有用例里断言令牌请求体整体相等的，按新增的 `resource` 更新期望值）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/oauth/mcp-registration.ts electron/src/main/oauth/service.ts electron/src/main/oauth/mcp-discovery.ts electron/tests/oauth/mcp-registration.test.ts electron/tests/oauth/service.test.ts
git commit -m "feat(oauth): 注册策略三级——预注册、复用已注册、动态注册"
```

---

### Task 10: 浏览器回调路径的失败推送与诊断收口

**Files:**
- Modify: `electron/src/main/oauth/service.ts:54-63, 95-124, 300-309`（失败监听、pending 结构、回调链）
- Modify: `electron/src/main/oauth/ipc.handlers.ts:39-72`（注册失败监听；绑定失败的广播补 `detail`）
- Modify: `electron/src/main/oauth/adapters/mcp.ts:74-85`（`wireMcpOAuth` 里挂删除钩子）
- Test: `electron/tests/oauth/service.test.ts`（扩）、`electron/tests/ipc/preload-oauth-channel-contract.test.ts`（扩一条源码文本断言）

**Interfaces:**
- Produces（`service.ts`）:
  - `type OnAuthorizationFailure = (pendingId: string, failure: OAuthFailure) => void;`
  - `setAuthorizationFailureListener(listener: OnAuthorizationFailure | null): void`（`__resetOAuthServiceForTest` 一并复位）
  - `challengeFailureMessage(errorCode: string): string | null`（`access_denied` / `invalid_client` / `unauthorized_client` / `invalid_scope` / `invalid_request` 五个码各一句，设计稿 §8.7 的表；其余 null）
  - `setOAuthServiceTestHooks(hooks: { loopbackTimeoutMs?: number }): void`（测试缝，先例 `setOAuthLifecycleTestHooks`；`__resetOAuthServiceForTest` 复位）
- Consumes: Task 1 的 `updateConnection` patch（作废被复用的连接：`updateConnection(id, { registeredRedirectUri: null })`）；Task 2 的 `setMcpDefinitionDeleteHook`；Task 3 的 `clearMcpOAuthClientSecret`；Task 5 的 `detail`；Task 9 的 `reusedConnectionId`。

- [ ] **Step 1: 写失败的测试**（`service.test.ts` 追加；夹具的 `/token` 路由改为可配——`tokenStatus` 缺省 200、`tokenError` 缺省 null，非 null 时按 `tokenStatus` 返回 `{ error, error_description }`；`afterEach` 复位并调 `setOAuthServiceTestHooks({})`。执行期修订：片段里读 `seen[0].message` 在仓库 TS 配置（noUncheckedIndexedAccess）下不过 typecheck，实现时写成 `seen[0]!.message`——前面 `vi.waitFor` 已保证条目存在，断言条件不变）

```ts
it('回跳 error=invalid_scope：失败监听收到可执行的提示', async () => {
  const seen: OAuthFailure[] = [];
  setAuthorizationFailureListener((_id, f) => seen.push(f));
  const begin = await beginAuthorization({ mcpName: 'mcp' });
  const state = new URL(begin.authorizationUrl!).searchParams.get('state');
  await fetch(`${begin.redirectUri}?error=invalid_scope&state=${state}`);
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  expect(seen[0]).toMatchObject({ code: 'authorization_cancelled', detail: 'invalid_scope' });
  expect(seen[0]!.message).toContain('Scope');
});
it('等待超时：authorization_timeout', async () => {
  setOAuthServiceTestHooks({ loopbackTimeoutMs: 30 });
  const seen: OAuthFailure[] = [];
  setAuthorizationFailureListener((_id, f) => seen.push(f));
  const begin = await beginAuthorization({ mcpName: 'mcp' });
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  expect(seen[0]).toMatchObject({ code: 'authorization_timeout' });
  expect(seen[0]!.message).toContain('请重新点授权');
});
it('换令牌被拒：token_exchange_failed，带服务端的错误描述', async () => {
  tokenStatus = 400; tokenError = { error: 'invalid_client', error_description: 'client unknown' };
  const seen: OAuthFailure[] = [];
  setAuthorizationFailureListener((_id, f) => seen.push(f));
  const begin = await beginAuthorization({ mcpName: 'mcp' });
  const state = new URL(begin.authorizationUrl!).searchParams.get('state');
  await fetch(`${begin.redirectUri}?code=a&state=${state}`);
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  // 执行期修订：换令牌失败也套提示
  expect(seen[0]).toMatchObject({ code: 'token_exchange_failed', message: expect.stringContaining('client unknown'), detail: 'invalid_client' });
});
it('用户取消、手动粘贴失败都不触发失败监听', async () => {
  const seen: OAuthFailure[] = [];
  setAuthorizationFailureListener((_id, f) => seen.push(f));
  const a = await beginAuthorization({ mcpName: 'mcp' });
  await cancelAuthorization(a.pendingId!);
  const b = await beginAuthorization({ mcpName: 'mcp' });
  tokenStatus = 400; tokenError = { error: 'invalid_grant' };
  const state = new URL(b.authorizationUrl!).searchParams.get('state');
  await expect(completeWithManualCallback({ pendingId: b.pendingId!, input: `${b.redirectUri}?code=a&state=${state}` })).rejects.toBeInstanceOf(OAuthFailure);
  await new Promise((r) => setTimeout(r, 20));
  expect(seen).toEqual([]);
});
it('复用的客户端失效：作废旧行的已登记地址，下次改走动态注册', async () => {
  // 同 Task 9 的复用夹具（旧连接 + p1）
  const seen: OAuthFailure[] = [];
  setAuthorizationFailureListener((_id, f) => seen.push(f));
  const begin = await beginAuthorization({ mcpName: 'mcp' });
  const state = new URL(begin.authorizationUrl!).searchParams.get('state');
  await fetch(`${begin.redirectUri}?error=invalid_client&state=${state}`);
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  expect(seen[0]!.message).toContain('已改为重新注册');
  expect(getConnection(old.id)?.registeredRedirectUri).toBeNull();
});
it('删除 MCP 定义时清掉它的 client_secret', async () => {
  await saveMcpOAuthClientConfig('dape', { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG, clientId: 'c', clientSecret: 'sec' });
  wireMcpOAuth();
  deleteMcpDefinitionRow('dape');
  await vi.waitFor(() => expect(vault.has('oauth.mcp.dape.client_secret')).toBe(false));
});
```

（`preload-oauth-channel-contract.test.ts` 追加）

```ts
it('IPC 层注册了授权失败监听，且失败载荷带 detail', () => {
  const src = read('electron/src/main/oauth/ipc.handlers.ts');
  expect(src).toContain('setAuthorizationFailureListener(');
  expect((src.match(/toFailurePayload\(/g) ?? []).length).toBeGreaterThanOrEqual(3);   // 定义 + 失败监听 + 绑定失败两处使用
  expect(src).toContain('detail: failure.detail');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/oauth/service.test.ts tests/ipc/preload-oauth-channel-contract.test.ts`
Expected: FAIL，`setAuthorizationFailureListener` 未导出。

- [ ] **Step 3: 实现**

- `service.ts`：浏览器回调链改为

```ts
void server
  .waitForCallback()
  .then(async ({ code }) => {
    const item = pending.get(pendingId);
    if (!item) return;                                   // 手动回调 / 取消已接管
    try {
      await finishAuthorization(pendingId, code);
    } catch (err) {
      await notifyBrowserPathFailure(item, err);         // finishAuthorization 已删 pending，item 从这里带出
    }
  })
  .catch((err: unknown) => {
    const item = pending.get(pendingId);
    if (!item) return;                                   // 取消 / 清扫先删 pending 再关服务器：预期路径
    pending.delete(pendingId);
    void notifyBrowserPathFailure(item, err);            // 超时 / 带 error= 回跳
  });
```

  `notifyBrowserPathFailure`：非 `OAuthFailure` 归一为 `token_exchange_failed('授权完成处理失败')`；`authorization_cancelled` 且有 `detail` 时按 Interfaces 换文案（复用 + `invalid_client` / `unauthorized_client` → 先 `updateConnection(item.reusedConnectionId, { registeredRedirectUri: null })`）；`logger.warn('OAuth 授权未完成', { pendingId, code, message, detail })`；调用监听（异常只 warn）。
- `ipc.handlers.ts`：`registerOAuthHandlers` 里 `setAuthorizationFailureListener((pendingId, failure) => broadcast(AUTHORIZATION_CHANGED, { pendingId, status: 'failed', error: toFailurePayload(failure) }))`；现有绑定失败的广播改用同一个 `toFailurePayload`（含可选 `connectionId` / `detail`）。
- `adapters/mcp.ts` 的 `wireMcpOAuth`：`setMcpDefinitionDeleteHook((name) => { void clearMcpOAuthClientSecret(name).catch(() => undefined); })`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/oauth/service.test.ts tests/ipc/preload-oauth-channel-contract.test.ts`
Expected: PASS

- [ ] **Step 5: 全量回归**

Run: `cd electron && node scripts/test.mjs`
Expected: 全部通过，汇总行的文件数 = 之前的 688 + 3（新建三个测试文件），无失败

Run: `cd renderer && npx pnpm@9.0.0 vitest run`
Expected: 277 文件 / 4021 用例全过（本计划只动了 renderer 的类型文件）

Run: `npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`
Expected: typecheck 两个 workspace 0 错；lint 退出码 0（renderer 仍是 9 个既有 warning，electron 0）

核对真实库未被测试写入：`stat -f '%Sm' ~/.momo-studio/state.db-wal` 前后一致。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/oauth/service.ts electron/src/main/oauth/ipc.handlers.ts electron/src/main/oauth/adapters/mcp.ts electron/tests/oauth/service.test.ts electron/tests/ipc/preload-oauth-channel-contract.test.ts
git commit -m "feat(oauth): 浏览器回调路径的失败推送与诊断收口"
```

---

## 本计划之后

- **Plan B（设计稿 §15 的 P3 + P4）**：界面（`McpOAuthSettings` 组件与三处接入、三处多行渲染、等待框的 `onFailure`）先出静态预览过门禁；内网验收 A2–A4；`AGENTS.md` 要点与关键文档、`CHANGELOG.md`、11-10 设计就地加注、三处 `package.json` alpha 号 +1。
- `discoverForResource` 在生产已无调用方（MCP 分支改走 `resolveMcpAuthorization`），其测试仍有效；是否删除留给 Plan B 收尾时一并裁定。
