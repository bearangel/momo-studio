# MCP OAuth 预注册客户端与发现修正设计（对齐 opencode 注册策略）

> 日期：2026-11-30
> 状态：设计稿，待用户确认（独立审读已完成：1 项问题，已采纳进 §8.7）
> 上游输入：DAP-E 平台侧《momo-studio MCP OAuth 认证兼容性优化报告》（2026-11-23）；opencode 官方文档 MCP servers · OAuth；MCP 规范 2025-11-25 Authorization
> 与既有设计的关系：修订 `docs/specs/2026-11-10-oauth-module-design.md`——落实其 §7.2 已规定但实现漏接的「401 头优先」发现顺序；把其 §18 风险表里「大量 AS 不支持 DCR → 手工 client_id 是一等路径」接到 MCP 主流程上
> 消费面矩阵：`.omo/feature-matrices/2026-11-30-mcp-oauth-client-config.md`（gitignored，W1–W4 已完成）

## 1. 背景与目标

momo-studio 作为 MCP 客户端连接内网 DAP-E（`https://10.51.104.84:39530/dape/mcp/mcp`，带 context 路径 `/dape/mcp`）时 OAuth 授权失败。平台侧定位到两个阶段，并给出优化报告。逐条核对源码后，问题与报告的描述有三处出入（附录 A），归纳为五件事：

1. **MCP 授权路径只走动态注册**：`buildRequirement` 的 MCP 分支把 `clientId` 写死为 null（`electron/src/main/oauth/service.ts:205`），没有注册端点就抛 `registration_failed`（`:224-230`）；`mcp_definitions` 表没有任何能存 client_id 的列。企业内网授权服务器普遍只做静态注册，动态注册在 RFC 7591 / MCP 规范里都是可选能力。
2. **资源元数据发现在 context 路径下会断**：生产唯一调用点把 401 响应头丢掉（`service.ts:195` 传 `null`），改成按完整端点地址猜三个位置，而 DAP-E 的元数据放在 context 根 `/dape/mcp/.well-known/oauth-protected-resource`，三个都不是。阶段一 currently 是靠 DAP-E 在 nginx 上的临时转发放过去的，转发一撤就回退。
3. **回调地址不可预知**：MCP 分支固定 `127.0.0.1` + 随机端口 + `/callback`（`protocol/loopback-server.ts:14,122,129`）。静态注册要求回调地址与服务端登记值逐字一致，所以光加 Client ID 入口不够。
4. **与规范的出入**：scope 取的是授权服务器声明的全集（`service.ts:207`），规范要求优先用 401 头 / 资源元数据声明的范围；`resource` 取完整端点地址（`:208`），规范要求用服务端声明的规范化资源地址；令牌请求不带 `resource`（`protocol/token.ts:186-224`）。
5. **浏览器回调路径的失败是静默的**：授权服务器带错误回跳、等待超时，只写一行日志（`service.ts:301-309`）；换令牌失败连日志都没有——`finishAuthorization` 入口先删 pending（`:367`），异常回到 `:306` 时直接 return。等待框会一直显示「等待授权」。这是现有缺陷；预注册客户端的典型失败点（Secret 填错、回调地址与登记不符、Scope 被拒）全在这条路上，所以一并修。

**目标**：一个通用 MCP 客户端，在不要求服务商增加动态注册的前提下，能连上 DAP-E 这类静态注册 + context 路径 + 元数据位置非标准的服务；注册策略与 opencode 对齐；出错时用户看得出下一步该填什么。

**成功的样子**：内网 DAP-E 上，用户只填一个管理员给的 Client ID（或让管理员按界面展示的回调地址登记）就能完成授权码 + PKCE 全流程；DAP-E 撤掉 nginx 临时转发后仍能连上。

## 2. 非目标

- **Client ID Metadata Documents（CIMD）**：需要在公网托管一份元数据文档，内网授权服务器取不到；本轮不做（用户确认）。
- 授权服务器发现的候选顺序调整：现有 6 候选（`protocol/discovery.ts:185-188`）维持现状。
- 步进授权（`insufficient_scope` 后追加 scope）、PAR、设备码流程。
- 内网自签名证书的跳过校验开关：连接层与 OAuth 通道都不新增。
- 全局回调端口设置项：默认端口是常量，按 MCP 覆盖即可（用户确认）。
- 刷新请求带 scope；`code_challenge_methods_supported` 缺失即拒绝的规范硬性检查。列入 §18。
- 等待框的其它交互：失败后自动关闭、重试按钮、倒计时。
- 手工端点分支（`{ manual }`）的行为不变。

## 3. 决策记录（用户已确认，2026-11-30）

| # | 决策 | 依据 |
|---|---|---|
| U1 | 注册策略直接对齐 opencode：预注册客户端 → 动态注册（注册后复用）；设置项含 Client ID / Client Secret / Scope / 回调地址 / 授权服务器元数据地址 | 用户选定「直接对齐 opencode 策略」 |
| U2 | 设置从每个 MCP 自带的 OAuth 设置块进入（方案 A），不做纯失败后引导，也不复用手工端点表单 | 用户选定方案 A |
| U3 | 回调端口规则：服务端已登记的端口不能换，没登记的随便换。预注册客户端用全局默认固定端口，首次动态注册用系统分配端口，复用时用上次登记的端口；被占时分三种情况处理（§8.4） | 用户确认 |
| U4 | CIMD 不做 | 用户未反对，按建议执行 |
| U5 | 默认回调地址不取 opencode 的 19876，避免两个客户端同机同时授权时抢端口 | 用户确认 |
| U6 | 浏览器回调路径的失败（带错误回跳 / 超时 / 换令牌失败）推送到等待框，纳入本次范围 | 用户 2026-11-30 确认 |
| U7 | **界面（2026-12-02，P1 预览后）**：新建表单改为选择器驱动——远程时多一行「认证方式：无 / OAuth」，选 OAuth 时整组设置随表单一次保存，启动遇 401 自动打开浏览器授权；多行错误取「首行强调 + 轨迹小字块」（候选 B）；编辑面保留「高级：OAuth 设置」折叠。取代 R12「没有 401 时不出现任何 OAuth 痕迹」在新建面的口径 | 用户 2026-12-02 选定形状 1、自动授权、候选 B |

## 4. 现状事实锚（2026-11-30 读码核实，`33cf1cab`）

| 事实 | 锚点 |
|---|---|
| MCP 分支 `clientId: null`、`clientAuthMethod: 'none'`、scope 取自授权服务器元数据、`resource = config.url`、回调 `127.0.0.1` + 端口 null | `electron/src/main/oauth/service.ts:196-215` |
| 有 clientId 即跳过注册；无注册端点抛 `registration_failed`「该授权服务器不支持动态注册（若刚出现网络波动，请重试）」 | `service.ts:220-244` |
| 连接复用按 `provider_key = identity\|client_id\|resource\|scopes`，MCP 分支在注册前计算（client_id 段为空串） | `service.ts:147-159, 250-264` |
| 回环服务器：路径常量 `/callback`；host 只认 `localhost` 与 `127.0.0.1`；`listen(opts.port ?? 0)`；`EADDRINUSE → redirect_port_in_use`；返回的 `redirectUri` 含实际端口 | `electron/src/main/oauth/protocol/loopback-server.ts:14, 50-52, 66-72, 113-129` |
| 连接行存的是 `req.redirectPort`（配置值），不是实际端口 | `service.ts:404`、`oauth/store.ts:46-50` |
| 连接表有 `redirect_host` / `redirect_port` / `client_id` / `client_auth_method` / `scopes` / `resource` 列；无「服务端登记的回调地址」列 | `oauth/store.ts:46-50`、`migrations/079_oauth_module.ts` |
| 密钥键按连接 id：`oauth.<connectionId>.access_token / refresh_token / client_secret`；`clearTokenSet` 连带删 client_secret | `electron/src/main/oauth/keys.ts:9-16, 41-45` |
| 401 的 `WWW-Authenticate` 被 `McpHttpError` 带出并进了 `OAuthFailure`，但授权发起不使用；`parseResourceMetadataUrl` 已存在 | `electron/src/main/mcp/http-client.ts:113,128`、`mcp/host-manager.ts:192-208`、`protocol/discovery.ts:61-65` |
| 资源元数据候选 = 完整端点地址的 插入式 → 根 → 追加式；非 2xx / 非 JSON 返回 null 后试下一个 | `protocol/discovery.ts:161-175, 142-150, 239-242` |
| 授权服务器发现：`oauth-authorization-server` 与 `openid-configuration` 各三种形态，共 6 候选；带 `registration_endpoint` 的文档立即定案 | `protocol/discovery.ts:177-231` |
| 授权 URL 已带 `resource`；令牌交换与刷新都不带 | `protocol/authorize.ts:28`、`protocol/token.ts:186-224`、`oauth/lifecycle.ts:97-105` |
| `registerMcpDefinition` 是 `INSERT OR REPLACE` 整行覆盖，6 个调用方（市场安装、插件同步、agent 资源操作 ×2、包导入、界面注册） | `mcp/host-manager.ts:384-414` 及其调用点 |
| `mcp_definitions` 的其余写入都是按列 `UPDATE` 或 `DELETE` | `host-manager.ts:442,496,534,556,580`、`plugin/mcp-sync.ts:150,175`、`hub/publish-writeback.ts:98` |
| `McpAuthSection` 由配置弹窗与注册弹窗渲染；注册弹窗的远程表单只在「编辑态且已绑定」时渲染（R12：未绑定时零 OAuth 痕迹，绑定主路径 = 提交后 401 横幅）；横幅路径上没有任何填写入口 | `renderer/src/components/resource-library/McpConfigDialog.tsx:222-231`、`renderer/src/components/agent/RegisterMcpDialog.tsx:207-232, 312-333` |
| 认证区块的错误只渲染 `err.message` 单行 | `renderer/src/components/oauth/McpAuthSection.tsx:197` |
| OAuth IPC：11 个 invoke + 2 个推送；同步阶段失败经 invoke 拒绝只到 `message` | `oauth/ipc.handlers.ts:39-149`、`electron/src/preload/index.ts:371-398`、`renderer/src/ipc/types.d.ts:2588-2680` |
| 浏览器回调路径的失败只写日志（带错误回跳、超时）或完全静默（`finishAuthorization` 抛错）；`status: 'failed'` 推送的唯一生产点是「授权成功后回写绑定失败」 | `service.ts:301-309, 364-383`、`oauth/ipc.handlers.ts:52-72` |
| 等待框收到 `failed` 推送后显示错误、不关窗（有测试锁）；错误区单行渲染；注册弹窗的错误区也是单行 | `renderer/src/components/oauth/AuthorizeDialog.tsx:46-57, 99`、`AuthorizeDialog.test.tsx:107`、`RegisterMcpDialog.tsx:333` |
| 回调带 `error=` 时回环服务器以 `authorization_cancelled` 拒绝，错误码只嵌在 message 里 | `protocol/loopback-server.ts:88-98` |
| 连接层对地址原样使用，四处入口校验只看协议头或「https 任意主机」——带 context 路径的地址在连接层没有问题 | `mcp/http-client.ts:214-227`、`host-manager.ts:371-373`、`renderer/src/lib/mcp-json.ts:30`、`renderer/src/lib/url-guard.ts:8` |
| 最新迁移 090；给 `mcp_definitions` 加列的先例是 079 | `migrations/index.ts`、`migrations/079_oauth_module.ts:46-47` |

## 5. 方案取舍（Approaches）

| 方案 | 做法 | 结论 |
|---|---|---|
| **A 每个 MCP 自带一块 OAuth 设置**（选定） | 认证区块加折叠的「高级：OAuth 设置」，独立组件、独立保存；授权失败时报错说明该填哪项并原地展开（**2026-12-02 修订**：新建表单改为「认证方式」选择器驱动、随表单一次保存并自动授权，折叠只留给编辑面，见 §8.10） | 与 opencode「每个服务一个 `oauth` 块」同形；支持提前配置；设置是用户级状态，市场装的、定义只读的远程 MCP 也能填。代价：五个选填字段、一次迁移、两个新 IPC |
| B 失败后再引导 | 平时不露字段，失败时弹只收缺项的对话框 | 预注册客户端必须提前配置——用户要先拿到回调地址才能找管理员登记，纯靠失败后引导覆盖不到，至少还得另开一个提前看回调地址的入口 |
| C 复用手工端点表单再绑到 MCP | 手工填全部端点和 client_id 建连接，再选它绑到 MCP | 用户得抄三四个端点地址；发现的问题没解决；要新加「选已有连接」入口，而独立连接管理页当初评审时砍掉过 |

与 opencode 的差异：opencode 的注册链中间还有 CIMD，本轮不做（U4）；opencode 首次动态注册也先试默认端口，本轮首次动态注册维持随机端口（U3），对用户可见行为无差别。

## 6. 总体方案（一页）

**生效层（主进程，`source: 'mcp'` 分支）**

1. **发现**：先向 MCP 端点发一次不带令牌的 `initialize` 探测，读 401 的 `WWW-Authenticate`；有 `resource_metadata` 就直接取，没有才按候选去猜，候选里补上「去掉结尾 `/mcp`、`/sse` 的基路径」形态（DAP-E 的形状）。用户填了「授权服务器元数据地址」则跳过这一步直连。资源地址取资源元数据里声明的 `resource`，没有就用规范化后的端点地址。
2. **注册策略三级**：填了 Client ID → 预注册客户端；否则找同授权服务器、同资源、服务端已登记过的客户端复用；都没有才动态注册。
3. **scope**：设置里的 Scope → 401 头的 `scope` → 资源元数据的 `scopes_supported` → 授权服务器元数据的 `scopes_supported`（最后一级是保留的兜底，见 §17）。
4. **令牌请求**：授权码交换与刷新都带 `resource`。
5. **诊断**：发现与注册的每一步记进 trace，失败时首行是结论与下一步，其后是逐条结果。浏览器回调路径的失败（带错误回跳 / 超时 / 换令牌失败）推送到等待框，不再静默。

**可见层（renderer）**

6. 新组件 `McpOAuthSettings`：默认回调地址（可复制）+ 五个字段 + 独立「保存设置」。出现在三处：配置弹窗的认证区块、注册弹窗已绑定的编辑态、注册弹窗 401 横幅下方。

**数据**

7. `mcp_definitions.oauth_client_json`（设置，非密）、`oauth_connections.registered_redirect_uri`（服务端登记的回调地址）；client_secret 进密钥环。

## 7. 设置块的字段

| 字段 | 界面标签 | 缺省 | 作用 |
|---|---|---|---|
| `clientId` | Client ID | 空 | 非空 = 预注册模式，不再动态注册 |
| `clientSecret` | Client Secret | 未设置 | 机密客户端才填；公共客户端留空。只写不读 |
| `scope` | Scope | 空 | 空格分隔；覆盖 §8.5 的自动取值 |
| `redirectUri` | 回调地址覆盖 | 空 | 一整条回调地址；空 = 默认 `http://127.0.0.1:48484/callback` |
| `authServerMetadataUrl` | 授权服务器元数据地址 | 空 | 服务端不发布资源元数据、或发布位置猜不到时手填；填了就跳过 §8.1 的探测与候选 |

**校验（主进程，`validateMcpOAuthClientConfig`，拒绝即 `OAuthFailure('invalid_oauth_config', …)`）**

- 全部字段 trim；空串即「未设置」。
- `clientId`：非空时长度 ≤ 512。
- `scope`：长度 ≤ 1024，按空白切分后无空 token。**[实施注记 2026-12-02]** 主进程实装与字面不同：`normalizeScope` 先把连续空白折叠为单个空格（`trim` + `split(/\s+/)` 重拼），只查归一后的 1024 长度，**从不因空白形态拒绝**；渲染端镜像（`mcp-oauth-draft.ts` 的 `normalizeScope` / `validateMcpOAuthDraft`）与主进程同口径。
- `redirectUri`：为空或必须同时满足——`http:` 协议；主机是 `127.0.0.1` 或 `localhost`；端口是 1–65535 的整数且必填；路径以 `/` 开头；无查询串、无片段、无用户名密码。这是安全边界：覆盖项不得把回调引到非回环地址。
- `authServerMetadataUrl`：为空或通过 `isHttpsOrLoopbackHttp`。

**存储**

- 非密四项：`mcp_definitions.oauth_client_json TEXT NULL`，JSON 形状 `{"clientId","scope","redirectUri","authServerMetadataUrl"}`；NULL 与缺键按空串处理（存量行全是 NULL）。
- `clientSecret`：密钥环 `oauth.mcp.<mcpName>.client_secret`（沿用 `oauth.` 前缀，整域清理可扫到）。
- 读写函数放 `mcp/host-manager.ts`，与 `setMcpOAuthBinding` 同风格（`host-manager.ts:574-584`）：`getMcpOAuthClientConfig(name)`、`setMcpOAuthClientConfig(name, json)`；密钥存取放 `oauth/keys.ts`。依赖方向不变：oauth → mcp，反向禁止。

## 8. 详细设计

### 8.1 发现（MCP 分支）

新函数 `resolveMcpAuthorization(config, settings, deps)`（建议放 `oauth/mcp-discovery.ts`），产出 `{ authServer, resource, scopes, challengeScope?, trace }`，`buildRequirement` 的 MCP 分支只消费它的产出。现有 `discoverForResource` / `discoverAuthorizationServer` 保留，由新函数复用。**[实施注记 2026-12-01]** 本节已落地于 `oauth/mcp-discovery.ts`：`discoverAuthorizationServer` 保留复用；`discoverForResource` 经等价重构（候选循环抽成 `fetchResourceMetadata`）后因生产无调用方而删除（`4adcda45`）。

**步骤 0 · 直连模式**：`settings.authServerMetadataUrl` 非空时，直接 GET 该地址（走现有 `getJsonFollowingValidatedRedirects`），按授权服务器元数据解析：要求 `issuer`、`authorization_endpoint`、`token_endpoint` 齐全，端点逐个 `assertEndpointAllowed`。资源地址 = 规范化端点地址（拿不到资源元数据）。失败 → `discovery_failed`，trace 记该地址与结果。

**步骤 1 · 探测**：`POST config.url`，请求体与请求头同 `HttpMcpClient.connect` 的 `initialize`（`mcp/http-client.ts:64-70, 214-227`），带上 `config.headers` 但去掉 `Authorization`（大小写不敏感），超时 10 秒。任何失败（网络、超时、非 401）都不抛，只记 trace，继续步骤 2。读到 `www-authenticate` 后解析 `resource_metadata`（现有 `parseResourceMetadataUrl`）与 `scope`（新增 `parseChallengeScope`，正则与前者同式）。

> 为什么主动探测而不是沿用连接时那次 401 的头：那次失败在 `host-manager` 里，头要跨三层才到得了授权发起；探测让发现自包含于主进程一处，认证区块的「授权」按钮、401 横幅、agent 侧三条入口都走同一条路。代价是每次发起授权多一个请求。

**步骤 2 · 候选**（`resourceMetadataCandidates(resourceUrl, hintUrl)`，去重保序）：

| 序 | 形态 | 对 DAP-E 端点 `…/dape/mcp/mcp` 的取值 | 来源 |
|---|---|---|---|
| 1 | 401 头给的地址 | `…/dape/mcp/.well-known/oauth-protected-resource` | MCP 规范：有则必须用 |
| 2 | 完整路径插入式 | `…/.well-known/oauth-protected-resource/dape/mcp/mcp` | RFC 9728 / 规范 |
| 3 | 根 | `…/.well-known/oauth-protected-resource` | RFC 9728 / 规范 |
| 4 | 基路径插入式 | `…/.well-known/oauth-protected-resource/dape/mcp` | 本设计新增 |
| 5 | 基路径追加式 | `…/dape/mcp/.well-known/oauth-protected-resource` | 本设计新增（DAP-E 的实际位置） |
| 6 | 完整路径追加式 | `…/dape/mcp/mcp/.well-known/oauth-protected-resource` | 现有第三候选，保留 |

「基路径」= 端点路径去掉结尾的 `/mcp` 或 `/sse` 一段；端点路径不以这两者结尾时 4、5 不产生。首个含 `authorization_servers` 数组的文档胜出。每个候选的结果都记 trace（URL → HTTP 状态 / 错误类别）。候选拿去请求前过 `assertEndpointAllowed`（现状语义不变：不合规直接抛 `insecure_endpoint`）。

**步骤 3**：对 `authorization_servers` 逐个调用现有 `discoverAuthorizationServer`（不变）。

**步骤 4 · 产出**

- `resource`：资源元数据的 `resource`（非空字符串）→ 否则规范化端点地址。规范化 = `new URL(url)`，清空 `hash`，路径去尾部斜杠，`toString()`；解析失败则原样。
- `scopes`：见 §8.5。
- 全部候选失败 → `discovery_failed`，文案见 §11。

### 8.2 注册策略（MCP 分支）

`ensureClientRegistration`（`service.ts:220-244`）改为三级，产出 `{ clientId, clientSecret, clientAuthMethod, callback: { host, port, path }, mode, reusedConnectionId? }`：

| 级 | 条件 | 客户端 | 回调地址 |
|---|---|---|---|
| 1 预注册 | `settings.clientId` 非空 | `clientId = settings.clientId`；secret 取密钥环；认证方式 = 有 secret 则 `client_secret_post`，否则 `none` | §8.4 |
| 2 复用 | 无预注册，且 `findRegisteredClient(issuer, resource)` 命中 | 旧连接行的 `client_id` / 认证方式 + 其密钥环里的 secret | 旧连接行的 `registered_redirect_uri`；端口被占则落到第 3 级 |
| 3 动态注册 | 其余 | 现有 `registerClient` | 系统分配端口（现状） |

- 第 3 级在元数据无 `registration_endpoint` 时才抛 `registration_failed`，文案改为可执行的指引（§11）。
- `findRegisteredClient(identity, resource)`（`oauth/store.ts`）：`source = 'mcp'` 且 `client_id != ''` 且 `registered_redirect_uri IS NOT NULL` 且 `status != 'revoked'`，按 `issuer`（无 issuer 时按授权端点 origin，与 `computeProviderKey` 的 identity 同口径）与 `resource` 匹配，`created_at` 倒序取一条。排除 `revoked` 的理由：用户主动撤销时密钥环里的 secret 已被清掉，复用会得到一个没有 secret 的机密客户端。**[实施注记 2026-12-01]** 无 issuer 时跳过复用级、直接落动态注册（`planMcpClientRegistration` 记轨迹「元数据无 issuer，不复用已注册客户端」）；复用查找严格按 issuer 匹配（SQL `issuer = ?`），原稿「无 issuer 时按授权端点 origin」的口径未实施。
- **复用排除预注册来源 [修订 2026-12-01，迁移 093]**：`oauth_connections.client_origin` 记录连接行的客户端是怎么来的——`'preregistered'`（用户在设置块填的 Client ID）/ `'dynamic'`（RFC 7591 动态注册，或复用自动获得的客户端）/ `NULL`（manual / preset 来源的连接，以及升级前的存量行——存量都来自动态注册，视为自动获得，迁移不回填）。落库时机：`finishAuthorization` 按 pending 上记录的注册模式写（`'preregistered'` 记预注册；动态 / 复用记 `'dynamic'`；非 mcp 来源 NULL）。`findRegisteredClient` 增加 `AND (client_origin IS NULL OR client_origin <> 'preregistered')`：「清空 Client ID」= 用户想回到自动注册，之前预注册得到的客户端不再被复用级捞回来。
- `provider_key` 的计算时机与规则不变（仍在解析客户端之前算，client_id 段为空串）。预注册模式下 client_id 段就是填写的值，重授权时 key 稳定。
- **复用的客户端已失效**（授权服务器删了它）：回环回调带回 `error=invalid_client` 或 `unauthorized_client` 且本次是第 2 级 → 把那条旧连接的 `registered_redirect_uri` 置 NULL（下次自然走第 3 级），报错文案提示「已注册的客户端失效，请重新点授权」。授权服务器只弹错误页不回跳的情况无法自动识别，出口是现有的「撤销授权」——`revoked` 行不参与复用。识别与作废都发生在 §8.7 的异步失败处理里。

### 8.3 已登记回调地址的记录

`finishAuthorization`（`service.ts:387-409`）落连接行时，`source = 'mcp'` 的连接写 `registered_redirect_uri = item.redirectUri`（回环服务器实际监听并已告知服务端的那条）；手工分支写 NULL。现有 `redirect_port` 列语义不动（仍是「配置的固定端口，空 = 随机」），避免一列两义。

### 8.4 回调地址与端口规则

- 默认回调地址 = `http://127.0.0.1:48484/callback`。端口 48484：IANA 未登记（2026-11-30 核对 service-names-port-numbers）、不在系统临时端口段、不是常见开发端口、不与 opencode 的 19876 相同（U5）。常量名 `DEFAULT_MCP_CALLBACK_PORT`，定义在 `oauth/protocol/loopback-server.ts`。
- `redirectUri` 覆盖非空时，按 §7 的校验拆成 host / port / path 使用。
- `LoopbackServerOptions` 新增 `callbackPath?: string`（缺省 `/callback`；以 `/` 开头、无查询、无片段、长度 ≤ 128），回调处理器按它比对路径；返回值新增 `port`（实际端口）。监听主机仍只有 `127.0.0.1` 与 `localhost`。
- 端口被占（`EADDRINUSE`）时：

| 场景 | 行为 |
|---|---|
| 第 1 级预注册、未填覆盖 | 不换端口。抛 `redirect_port_in_use`，文案区分「本应用另一个授权正在进行」（`pending` 非空）与「被其他程序占用」，并说明出口是让管理员换一个回调地址重新登记后填到「回调地址覆盖」，或释放端口 |
| 第 1 级预注册、填了覆盖 | 同上，出口是改覆盖项 |
| 第 2 级复用 | 不报错，落到第 3 级动态注册 |
| 第 3 级动态注册 | 系统分配端口，不会被占 |

不静默回落：服务端已登记的回调地址换了端口必然被拒，报错优于诡异的失败（11-10 设计 §18 已有此原则）。

### 8.5 scope 取值（MCP 分支）

优先级：`settings.scope` → 401 头的 `scope` → 资源元数据的 `scopes_supported`（空格连接）→ 授权服务器元数据的 `scopes_supported` → 省略 `scope` 参数。

前三级的依据是 MCP 规范的 Scope Selection Strategy。第四级是本设计的保留（§17）：规范写的是第三级拿不到就省略，但今天的实现一直按第四级请求，对那些只在授权服务器元数据里列 scope 的服务器，改成省略会让它们拿到默认范围的令牌，可能反而不够用；在前三级都拿不到时维持今天的行为。

动态注册请求的 `scope` 也用这个结果。`provider_key` 含 scope 串，规则不变。

### 8.6 resource 与令牌请求

- 授权 URL 的 `resource` 取 §8.1 的产出（`buildAuthorizationUrl` 本身不变）。
- `ExchangeCodeRequest` / `RefreshRequest` 新增可选 `resource?: string | null`；`exchangeCode` 与 `refreshTokens` 在有值时写入请求体，先于 `extraParams`（显式配置仍可覆盖）。
- `finishAuthorization` 传 `req.resource`；`lifecycle.doRefresh`（`lifecycle.ts:97-105`）传 `conn.resource`。手工分支连接的 `resource` 原本就有值，刷新时从此也带上——这是对存量手工连接的唯一行为变化，见 §9。

### 8.7 诊断

**同步阶段（授权发起）**

- 新类型 `OAuthTrace`：`Array<{ step: string; url?: string; result: string }>`，只记 URL、HTTP 状态或错误类别、解析到的关键字段（`authorization_servers`、`issuer`、有无 `registration_endpoint`、`resource`、各级 scope 来源、最终注册方式、使用的回调地址）。**不记响应体、不记 client_secret、不记令牌。**
- 失败时 `OAuthFailure.message` = 首行结论与下一步 + 换行后的逐条 trace；`detail` = 同内容单行。理由：invoke 拒绝只把 `message` 带到 renderer，放进 message 才能在界面上看到；不改任何 IPC 返回契约。
- 主进程 `logger.warn('OAuth 授权失败', { code, headline, trace })`。
- 界面：三处错误区改为多行渲染 **[修订 2026-12-02：统一用 `OAuthErrorBlock`（首行强调 + 轨迹小字块，§8.10.1）]**——认证区块（`McpAuthSection.tsx`）、注册弹窗的 OAuth 错误（`RegisterMcpDialog.tsx`；非 OAuth 错误维持单行）、等待框（`AuthorizeDialog.tsx`）。

**异步阶段（浏览器已打开之后）**

现状里这段的失败是静默的（§4）。改为：

- `service.ts` 新增失败监听钩子 `setAuthorizationFailureListener((pendingId, failure: OAuthFailure) => void)`，与 `setAuthorizationCompleteListener` 并列；`oauth/ipc.handlers.ts` 注册它并广播 `oauth:authorizationChanged { pendingId, status: 'failed', error: { code, message, connectionId?, detail? } }`。事件形状不变。现有「回写绑定失败」那一路的广播（`ipc.handlers.ts:62-71`）同样补上 `detail`。
- 触发点只有浏览器回调链（`service.ts:301-309` 的 `waitForCallback().then(finishAuthorization).catch(…)`）：

  | 情形 | code | message 首行 |
  |---|---|---|
  | 回调带 `error=` | `authorization_cancelled`（现状码，沿用） | 按错误码给提示（下表） |
  | 等待超时 | `authorization_timeout` | 「等待授权超时（10 分钟），请重新点授权」 |
  | `finishAuthorization` 抛错（换令牌被拒、密钥环不可用等） | 原错误码；非 `OAuthFailure` 的异常归一为 `token_exchange_failed` | 客户端 / 范围三类码给「提示（原 message）」，其余原 message（见下方按阶段取表） |

- 不触发：用户取消（IPC 层已推 `cancelled`，`ipc.handlers.ts:129`；pending 先删后关，回调链的 catch 按「预期路径」返回）；手动粘贴回调路径（`completeWithManualCallback` 直接向调用方拒绝，等待框已经显示，不得重复推送）；TTL 清扫。
- 所有失败都写 `logger.warn('OAuth 授权未完成', { pendingId, code, message, detail })`——补上换令牌失败没有日志的缺口。
- 回跳 `error=` 的错误码：回环服务器拒绝时把它放进 `OAuthFailure.detail`（`loopback-server.ts:90` 现在只嵌在 message 里），主进程据此识别。
- **复用的客户端已失效**：失败来自回跳 `error=invalid_client` / `unauthorized_client` 且本次是第 2 级复用 → 在这里把被复用那条连接的 `registered_redirect_uri` 置 NULL，message 换成「授权服务器不认识之前自动注册的客户端，已改为重新注册，请再点一次授权」。只弹错误页不回跳的情况识别不了，出口仍是「撤销授权」。
- 常见回跳错误码的提示（其余原样显示错误码）：

  | `error` | 提示 |
  |---|---|
  | `access_denied` | 「你在授权页取消了授权」 |
  | `invalid_client` / `unauthorized_client` | 「授权服务器不认可这个客户端，请核对 Client ID 与 Client Secret」 |
  | `invalid_scope` | 「授权服务器不接受请求的范围，请在 Scope 里填写管理员登记的范围」 |
  | `invalid_request` | 「授权请求被拒，常见原因是回调地址与服务端登记的不一致，请核对「回调地址覆盖」」 |

- **提示按阶段取表 [修订 2026-12-01]**：上表只用于回跳阶段（`authorization_cancelled`，`challengeFailureMessage` 五码全表）。换令牌阶段（`token_exchange_failed`）只认 `tokenStageHint` 的三类——`invalid_client` / `unauthorized_client`（客户端）与 `invalid_scope`（范围），文案与上表同码同文；换令牌阶段的 `access_denied` / `invalid_request` 与授权页无关（授权码已正常下发，失败发生在换令牌一步，套「你在授权页取消了授权」文不对题），其余码保留服务端原文。落点在失败收口 `notifyBrowserPathFailure`（`service.ts`）按 `failure.code` 选表。

- 等待框收到失败后保持打开、显示错误（现状对绑定失败的做法，`AuthorizeDialog.test.tsx:107`）；新增可选 prop `onFailure?(error: OAuthFailurePayload)`，认证区块与注册弹窗用它把 OAuth 设置面板置为展开。

### 8.8 数据落点

迁移 `091_mcp_oauth_client_config.ts`（SQL 住独立模块，登记进 `migrations/index.ts`，约定同 032-090）：

```sql
ALTER TABLE mcp_definitions ADD COLUMN oauth_client_json TEXT;
ALTER TABLE oauth_connections ADD COLUMN registered_redirect_uri TEXT;
```

两列都允许 NULL，存量行为 NULL 即「未设置」。`oauth_connections` 的列清单 `COLUMNS`（`store.ts:46-50`）、`rowToConnection`、`insertConnection`、`OAuthConnection` / `OAuthConnectionInsert` 同步加字段。

### 8.9 IPC / preload / 类型

新增两个 invoke（命名空间 `oauth:`，`OAuthApiSurface` 从 11 个 invoke 变 13 个）：

| 通道 | 入参 | 返回 | 语义 |
|---|---|---|---|
| `oauth:getMcpClientConfig` | `mcpName: string` | `McpOAuthClientConfigView` | 读设置；`hasClientSecret` 表示密钥环里有没有 secret，secret 本身永不出主进程 |
| `oauth:setMcpClientConfig` | `mcpName: string, input: McpOAuthClientConfigInput` | `McpOAuthClientConfigView` | 非密四项**整体替换**；`clientSecret` 三态：`undefined` = 保留现值，`null` 或空串 = 清除，非空字符串 = 写入 |

```ts
/** 与 electron 端 McpOAuthClientConfig 对齐（跨进程独立定义，仅结构对齐） */
export interface McpOAuthClientConfig {
  clientId: string;
  scope: string;
  redirectUri: string;
  authServerMetadataUrl: string;
}
export interface McpOAuthClientConfigView extends McpOAuthClientConfig {
  hasClientSecret: boolean;
}
export interface McpOAuthClientConfigInput extends McpOAuthClientConfig {
  clientSecret?: string | null;
}
```

- handler 里对入参做防御（`requireId` 校验名称；`input` 非对象即拒；字段类型不对即 `invalid_oauth_config`），与 `oauth/ipc.handlers.ts:31-37` 同手法。
- `beginAuthorizationForMcp(mcpName, envVar)` 签名与返回不变；`McpConfigView` / `McpEditView` 不变（设置面板自己调用新通道读取）。
- `OAuthErrorCode`（`oauth/types.ts:7-20`）新增 `'invalid_oauth_config'`。
- 契约测试：扩 `electron/tests/ipc/preload-oauth-channel-contract.test.ts` 锁两个新通道的 preload 形状；handler 测试覆盖畸形入参与 secret 三态。
- 两个 workspace 都要 typecheck（preload 三层 `../../../` 引用 renderer 类型）。

### 8.10 界面

**[实施注记 2026-12-02]** 本节已落地（`3875f545`…`4153c42a`），验收见 `.omo/qa-reports/2026-12-02-mcp-oauth-ui/report.md`（gitignored）。

**[修订 2026-12-02——用户在 P1 静态预览后裁定，取代本节初稿的「401 主路径」方案]** 新建表单改为**选择器驱动**：用户在表单里一次声明「这个用 OAuth」并填好设置，点一次保存就走到授权，不必先注册失败一次再回头补设置。预览（已获批，gitignored）：`.omo/previews/mcp-oauth-settings.html`；定值清单见 §8.10.6。

#### 8.10.1 组件

| 组件 | 文件 | 职责 |
|---|---|---|
| `McpOAuthFieldSet` | `renderer/src/components/oauth/McpOAuthFieldSet.tsx` | 受控字段组（无保存按钮）：生效回调地址一行 + `CopyButton`；Client ID；Client Secret（三态：未设置 / 已设置·输入以更换 +「清除」/ 将清除 +「撤销清除」——照搬 `PluginConfigSection` 敏感字段）；「更多设置」折叠（Scope / 回调地址覆盖 / 授权服务器元数据地址，含逐字段提示与错误） |
| `McpOAuthSettings` | `renderer/src/components/oauth/McpOAuthSettings.tsx` | 编辑面的自包含面板：挂载时 `oauth:getMcpClientConfig` 取现值 → `McpOAuthFieldSet` → 「保存设置」调 `oauth:setMcpClientConfig`；成功「已保存」、失败把主进程文案显示在面板内（§17-8：独立保存，不随宿主表单） |
| `OAuthErrorBlock` | `renderer/src/components/oauth/OAuthErrorBlock.tsx` | 多行错误（候选 B）：首行结论（`role="alert"`、error 边框 + `bg-status-error-tint`、13px、警示图标）+ 轨迹块（`bg-surface-2`、12px 等宽、默认露 4 行 ≈ 89px（= 4 × 19.2 + 12）、超出时「展开全部（N 步）」/「收起」）。`message` 首个换行之前为首行，其余为轨迹；无换行则只有首行 |
| 草稿与校验 | `renderer/src/lib/mcp-oauth-draft.ts` | `McpOAuthDraft` ↔ `McpOAuthClientConfigView` / `McpOAuthClientConfigInput` 转换、§7 规则的渲染端镜像校验（字段级错误落点；主进程仍是权威）、`effectiveCallbackUri`、`splitOAuthMessage` |

#### 8.10.2 新建表单（`RegisterMcpDialog`，`transport === 'http'`）

- URL 下方加「认证方式」`Segmented`：`无`（默认）/ `OAuth`，与「传输方式」同款。**不落库**：编辑态的初值 = 已绑定连接、或设置块任一字段非空 → `OAuth`，否则 `无`。
- 选 `OAuth` → 出现 OAuth 组（`McpOAuthFieldSet`，外框 `rounded-md border border-subtle bg-surface-1 px-3 py-2`），字段是表单草稿，随表单**一次保存**；底部按钮文案：`OAuth` → 「注册并授权」（已注册过的覆盖更新同文案），否则「注册并启动」。
- 提交流程：注册 / 覆盖更新 → **认证方式 = OAuth 且草稿非空或 Secret 有变更**时 `oauth:setMcpClientConfig(targetName, draftToInput(draft))` → `ipc.mcp.start` → 报「需要授权」→ **认证方式 = OAuth 时自动** `beginAuthorizationForMcp(targetName, null)`（成功 → 等待框；失败 → 错误留在表单的 `OAuthErrorBlock`、OAuth 组保持展开、可改后再点）。**[修订 2026-12-02 终审修复]** 「草稿非空」门只管**新建态**（选 OAuth 但什么都没填不写库）：**编辑未绑定态一律保存**——清空四项即清空，这是用户「撤销预注册、回到动态注册」的唯一入口（未绑定远程条目只有这个表单能编设置）；**已绑定态跳过保存**——认证方式只读、字段组由认证区块的「高级：OAuth 设置」接管，拿空草稿覆盖会抹掉库里已存的 Client ID。
- 字段校验：渲染端镜像校验先行（回调地址覆盖必须是回环 http 且带端口、元数据地址须 https 或回环 http、长度上限），错误落在字段下方（`role="alert"`），不发请求；主进程拒绝（`invalid_oauth_config`）时文案显示在表单错误区。
- **401 兜底**（认证方式 = 无）：横幅「该服务器需要 OAuth 授权，已为你切到 OAuth」+ 认证方式自动切到 `OAuth` + OAuth 组出现（字段空）；**不自动授权**——用户填好设置再点「注册并授权」，或点横幅上的「去授权」走自动注册。
- 切回 `无`：OAuth 组隐藏，草稿保留在本次弹窗会话内（不落库）。
- 没有 401、认证方式 = 无 时，弹窗只比今天多「认证方式」一行。

#### 8.10.3 编辑面（认证区块 `McpAuthSection`）

- 仅 `transport === 'streamable_http'` 时渲染受控 `<details>`「高级：OAuth 设置」（分隔线 + chevron 14px + 12px secondary），默认收起，包住 `McpOAuthSettings`；`authorize()` 失败与等待框 `onFailure` 都把它置为展开。
- 错误区改 `OAuthErrorBlock`。stdio 不渲染折叠区（现状不变）。
- 编辑弹窗（`RegisterMcpDialog` 的 `edit` 态）的远程态也显示「认证方式」行：已绑定 → `OAuth` 且不可切换（认证区块照旧）；未绑定 → 可选，选 `OAuth` 显示 OAuth 组（同新建），提交流程同 §8.10.2。

#### 8.10.4 等待框（`AuthorizeDialog`）

- 新增可选 prop `onFailure?(error: OAuthFailurePayload)`；错误区改 `OAuthErrorBlock`；收到 `failed` 时保持打开（§17-10）并调用 `onFailure`。

#### 8.10.5 主进程配套

- 新 IPC `oauth:getMcpOAuthDefaults` → `{ defaultCallbackUri: string }`（`http://127.0.0.1:48484/callback`，主进程单一来源）。为什么不复用 `getMcpClientConfig`：它对未注册的 MCP 名抛错（防把设置存到不存在的行上），而新建表单在注册前就要显示默认地址。`OAuthApiSurface` 从十三个 invoke 变十四个。
- 文案去界面名：`discovery_failed`「…填到 OAuth 设置的「授权服务器元数据地址」」、`registration_failed`「…填到 OAuth 设置的 Client ID」（新建面没有「高级：OAuth 设置」这个名字，编辑面有；两处都要读得通）。

#### 8.10.6 预览定值清单（已获批，落码后逐项核对）

「认证方式」用原子件 `Segmented`（label 14px secondary）；OAuth 组外框 `rounded-md border border-subtle bg-surface-1 px-3 py-2`、内距 8px；回调地址 code 条 12px 等宽 + `CopyButton`（11px）；Client ID / Secret 标签 13px secondary、输入与 `Input` 原子件一致（实际 37.5px；原子件优先，避免与同弹窗其它输入错位）/ 6px 圆角 / `bg-surface-2`；「更多设置」折叠 = 分隔线 + chevron 14px + 12px secondary，展开后内容左缩进 22px；提示行 12px tertiary；底部按钮 OAuth 时「注册并授权」；401 横幅文案追加「，已为你切到 OAuth」；Secret 三态按钮 secondary sm「清除 / 撤销清除」；编辑面保存行 primary「保存设置」+「已保存」12px success；字段级错误 12px error `role="alert"`；`OAuthErrorBlock` 6px 圆角、error 边框 + error-tint 底、首行 13px error、轨迹块 `bg-surface-2` 12px 等宽、默认露 4 行（约 89px，= 4 × 19.2 + 12）+「展开全部（N 步）」。

### 8.11 整行覆盖与删除路径

- **覆盖时保留设置**：`registerMcpDefinition`（`host-manager.ts:384-414`）在 `INSERT OR REPLACE` 前读出同名行的 `oauth_client_json`，随 INSERT 写回。不做这一步，插件贡献的 MCP 每次启动同步（`plugin/mcp-sync.ts:125`）、市场更新（`marketplace/installer.ts:331`）、agent 创建（`resource-ops.ts:1166,1183`）都会把用户填的设置冲掉。**[修订 2026-12-01] 绑定两列与启停对同一个插件也保留**（原稿「不在本次范围内（§16 风险 6）」的搁置项已落地，`721e417a`）：`keepUserState` 三合取——本次 `config.source === 'plugin'` ∧ 旧行 `source === 'plugin'` ∧ `plugin_id` 相同——成立时写回 `oauth_connection_id` / `oauth_env_var` / `enabled` 原值（保存插件配置 / 重载 / 更新插件后的重新同步不冲掉用户状态）；不成立时维持原稿现状（`enabled` 回默认 1、绑定两列回 NULL）。不同插件同名 MCP 的覆盖不继承前任的绑定与启停；非插件来源的覆盖安装仍清绑定（已知限制，见 §9 行 11）。
- **删除时清密钥**：`deleteRegistered`（`host-manager.ts:556`）与插件卸载的两处 `DELETE`（`plugin/mcp-sync.ts:150,175`）删行时一并删 `oauth.mcp.<name>.client_secret`，防止孤儿密文。
- 其余 `UPDATE`（`host-manager.ts:442,496,534,580`、`publish-writeback.ts:98`）的 SET 列表不含新列，自然保留，不改。
- hub 发布 / 镜像 / 上手计划不导出 `mcp_definitions` 的 OAuth 列（grep 无引用），新列同样不导出——设置是每台机器自己的状态。

## 9. 行为变化清单

| # | 变化 | 影响到谁 | 说明 |
|---|---|---|---|
| 1 | MCP 分支 scope 默认值从「授权服务器全集」改为 §8.5 的四级 | 所有走动态注册的远程 MCP | 资源元数据声明了 `scopes_supported` 的服务器，请求的 scope 会变窄（规范与 opencode 的行为）。变窄后若出现 403，用户在 Scope 里手填 |
| 2 | `resource` 优先取资源元数据声明的值，否则规范化端点地址 | 所有远程 MCP | 对外 SaaS 两者通常相同，只差尾部斜杠规范化；DAP-E 这类从完整端点变为 context 根 |
| 3 | 令牌交换与刷新请求带 `resource` | 所有连接（含存量手工连接的刷新） | 规范要求；忽略该参数的服务器不受影响 |
| 4 | 重授权时复用已注册客户端 | 走动态注册的远程 MCP | 存量连接行的新列为 NULL，不参与复用，首次重授权仍动态注册一次并补记；之后才复用 |
| 5 | 每次发起授权多一个不带令牌的 `initialize` 探测请求 | 所有远程 MCP | 10 秒超时，失败不阻断 |
| 6 | 认证区块的错误文案变多行 | 看到 OAuth 报错的所有用户 | 首行结论，其后诊断 |
| 7 | `redirect_port_in_use` 文案区分占用来源 | 配了固定端口的用户（当前只有手工分支） | 纯增益 |
| 8 | 浏览器回调路径的三类失败（带错误回跳 / 超时 / 换令牌失败）现在显示在等待框里并写日志 | 所有授权入口 | 原先等待框一直显示「等待授权」；这是现有缺陷的修复 |
| 9 | 换令牌阶段（`token_exchange_failed`）前置可执行提示，但只限客户端（`invalid_client` / `unauthorized_client`）与范围（`invalid_scope`）三类码 [补 2026-12-01] | 预注册 Secret 抄错等换令牌失败的用户 | 提示按阶段取表：换令牌阶段的 `access_denied` / `invalid_request` 不套回跳文案（与授权页无关），保留服务端原文（§8.7） |
| 10 | 复用级排除预注册来源的连接（`client_origin`，迁移 093）[补 2026-12-01] | 清空 Client ID 的用户 | 清空 Client ID = 回到动态注册，之前预注册得到的客户端不再被复用级捞回（§8.2）；存量行 NULL 视为自动获得，行为不变 |
| 11 | 插件重同步不再冲掉同一个插件的 OAuth 绑定两列与启停 [补 2026-12-01] | 插件贡献的远程 MCP | 保存插件配置 / 重载 / 更新插件后的整行覆盖保留绑定两列（`oauth_connection_id` / `oauth_env_var`）与 `enabled`（`keepUserState` 三合取，§8.11）；不同插件同名覆盖不继承，非插件来源覆盖安装仍清空 |

## 10. 安全设计

- 回环服务器只绑 `127.0.0.1` / `localhost`（现状）；`redirectUri` 覆盖在主进程强校验为回环地址，renderer 的校验只是提示。
- `clientSecret` 只进密钥环；`getMcpClientConfig` 不返回它；日志与 trace 不含 secret、令牌、响应体。
- `authServerMetadataUrl` 与其解析出的端点都过 `assertEndpointAllowed`（https 任意 + http 仅回环）；资源元数据候选同样过。
- 探测请求不带 `Authorization`，避免把旧令牌发到一个只是为了读响应头的请求里。
- `INSERT OR REPLACE` 保留的是用户自己填的设置，不引入新的提权面；删除路径清密钥防孤儿密文。
- `state` + PKCE S256 不变。

## 11. 错误码与文案

| 场景 | code | 首行文案（trace 另起） |
|---|---|---|
| 设置校验失败 | `invalid_oauth_config`（新增） | 具体到字段，如「回调地址覆盖必须是 http://127.0.0.1:端口/路径 或 http://localhost:端口/路径」 |
| 所有资源元数据候选失败 | `discovery_failed` | 「无法找到这个服务器的 OAuth 配置信息。若管理员给过授权服务器元数据地址，填到 OAuth 设置的「授权服务器元数据地址」；也可以把下面的结果发给管理员」 |
| 元数据地址直连失败 | `discovery_failed` | 「无法读取填写的授权服务器元数据地址：<url>」 |
| 无注册端点且未填 Client ID | `registration_failed` | 「该授权服务器不支持自动注册。请向管理员申请预注册的 Client ID，填到 OAuth 设置的 Client ID；登记时回调地址用 <生效的回调地址>」 |
| 动态注册请求失败 / 非 2xx | `registration_failed` | 现状文案 + trace |
| 预注册端口被占 | `redirect_port_in_use` | §8.4 |
| 回跳带 `error=` | `authorization_cancelled`（现状码，沿用） | §8.7 提示表 |
| 等待超时 | `authorization_timeout` | 「等待授权超时（10 分钟），请重新点授权」 |
| 换令牌被拒 | `token_exchange_failed` | 令牌端点返回的错误描述（现状） |
| 复用的客户端失效 | `authorization_cancelled` | 「授权服务器不认识之前自动注册的客户端，已改为重新注册，请再点一次授权」 |

括号里那句「若刚出现网络波动，请重试」删除：它来自 2026-11-10 tinyfish/Clerk 瞬断的排查，在静态注册场景里把用户引向了错误方向（报告 §1 的用户原话就是这句）。

## 12. 测试策略（按 `momo-test-rules`）

- **发现**（`electron/tests/oauth/`，真实 `http.createServer` 假服务器，不 mock fetch）：401 头指向 context 根的元数据 → 只请求该地址；无头 + 基路径追加式命中 → 请求序列与 §8.1 表一致；全部 404 → `discovery_failed` 且 trace 逐条列出；元数据地址直连成功 / 返回缺字段 / 返回非 JSON；`scope` 解析（带引号、不带引号、缺失、夹在其它参数中间）；带 `Authorization` 的配置头不出现在探测请求里。
- **注册策略**：预注册（元数据无 `registration_endpoint`）走通全流程——真实回环 socket，固定端口 48484，授权 URL 与令牌请求体断言 `client_id` 与 `redirect_uri` 逐字；`client_secret_post` 时令牌请求体含 secret；复用——旧连接行在，断言零次注册请求、监听旧端口；旧端口被另一个真实服务器占住 → 落到动态注册；`revoked` 行不参与；回调 `error=invalid_client` → 旧行 `registered_redirect_uri` 置 NULL；预注册端口被占且 `pending` 为空 / 非空 → 两种文案。
- **scope 与 resource**（契约测试：生产者真实产出 → 消费者真实请求体）：四级优先级各一例；授权 URL、令牌交换体、刷新体三处的 `resource` 一致；`extraParams` 仍能覆盖。
- **存储与覆盖**：迁移 091 在存量库上加列后旧行读出为空设置；`registerMcpDefinition` 覆盖同名行后 `oauth_client_json` 仍在；`deleteRegistered` 与插件卸载后密钥环里无该键（`findSecretKeysByPrefix`）。
- **IPC**：preload 契约测试锁两个新通道；handler 对畸形入参（名称为空、`input` 为 null、字段类型错）的拒绝；secret 三态（保留 / 清除 / 写入）且读通道永不含 secret。
- **renderer**（`mcp-oauth-draft.test.ts`、`OAuthErrorBlock.test.tsx`、`McpOAuthFieldSet.test.tsx`、`McpOAuthSettings.test.tsx`、扩 `McpAuthSection.test.tsx` / `AuthorizeDialog.test.tsx` / `RegisterMcpDialog.test.tsx` / `McpConfigDialog.test.tsx`）**[2026-12-02 按 §8.10 修订]**：草稿转换与镜像校验（空草稿 → `draftToInput` 为 null；Secret 三态；§7 规则逐字段）；错误块（无换行只有首行、有换行分首行与轨迹、轨迹超 4 行折叠与展开）；字段组（回调地址行取覆盖值否则默认值、Secret 三态按钮、「更多设置」折叠与错误时自动展开）；编辑面面板（加载、保存成功与失败、清除 Secret）；认证区块（默认收起、授权失败自动展开、等待框 `onFailure` 自动展开、stdio 不渲染）；注册弹窗（认证方式默认「无」只多一行、选 OAuth 出现字段组、按钮文案、提交顺序 注册 → 存设置 → 启动、字段校验失败不发请求、OAuth + 401 自动发起授权、发起失败错误留在表单、「无」+ 401 自动切到 OAuth 且不自动授权、编辑态已绑定时选择器不可切换）。mock 只打在 IPC 边界，且必须作用在 `vi.fn` 本体上（`renderer/src/ipc/client.ts` 的命名空间缓存会让「替换属性」式的 mock 静默失效——2026-11-30 ResumeNotice 用例的教训；`test-setup.ts` 已把命名空间冻结，替换属性会直接抛错）。
- **IPC（P3 追加）**：`oauth:getMcpOAuthDefaults` 的 preload 形状锁；返回值恒为 `http://127.0.0.1:48484/callback`（与 `DEFAULT_MCP_CALLBACK_PORT` 同源）；`discovery_failed` / `registration_failed` 文案不再含「高级：OAuth 设置」。
- **异步失败推送**（真实回环 socket + 假令牌端点）：`?error=invalid_scope` 回跳 → 钩子收到 `authorization_cancelled`、`detail = 'invalid_scope'`；超时 → `authorization_timeout`；令牌端点返回 `invalid_client` → `token_exchange_failed` 且有 warn 日志；用户取消不触发钩子；手动粘贴路径失败不触发钩子（不重复推送）；第 2 级复用 + `error=invalid_client` → 旧行 `registered_redirect_uri` 为 NULL。
- **renderer 异步失败**：`AuthorizeDialog` 收到 `failed` 多行渲染并调用 `onFailure`；`McpAuthSection` 经 `onFailure` 把「高级：OAuth 设置」置为展开；`RegisterMcpDialog` 经 `onFailure` 把错误留在表单、OAuth 组保持展开。
- **错误路径与空输入专项**：每个新函数至少覆盖空输入与一种非法输入（`momo-test-rules` 第 3 条）。

## 13. 存量兼容

- 升级后 `oauth_client_json` 全为 NULL → 所有远程 MCP 的行为按 §9 变化，设置面板显示全空。
- 存量连接：令牌刷新照常，从此带 `resource`；`registered_redirect_uri` 为 NULL → 重授权时不复用，动态注册一次后补记。
- scope 默认值变化会让部分服务器的 `provider_key` 变化：只影响「需要发起新授权」时的令牌复用判断，已连接的令牌不受影响（刷新不走 key）。
- 手工端点分支：只有「刷新带 `resource`」一处变化。

## 14. 验收

| # | 场景 | 通过标准 |
|---|---|---|
| A1 | 本地假服务器全套（自动化） | §12 各用例全绿；typecheck 两 workspace 0 错；lint 0 error |
| A2 | 内网 DAP-E，方式一：管理员按界面展示的默认回调地址 `http://127.0.0.1:48484/callback` 重新登记 `momo-studio` | 新建表单选「认证方式：OAuth」、只填 Client ID → 「注册并授权」→ 浏览器登录 → 回跳 → 连接成功；`tools/list` 可用 |
| A3 | 内网 DAP-E，方式二：不动服务端登记，用户在「更多设置」的「回调地址覆盖」填 `http://localhost:8484/oauth/callback` | 同上 |
| A4 | 内网 DAP-E，DAP-E 撤掉 nginx 根路径临时转发后重试 | 发现仍成功（经 401 头）；授权成功 |
| A5 | 存量：升级前已连上的某个动态注册远程 MCP | 重启后照常工作；令牌刷新成功；触发重授权时不报错 |
| A6 | 市场安装的远程 MCP（只读定义） | 配置弹窗里能填设置、保存、授权成功 |
| A7 | 插件贡献的远程 MCP | 填设置后重启应用，设置仍在 |
| A8 | 另一程序占住 48484 时用预注册客户端授权 | 明确报错并说明出口；动态注册的服务器不受影响 |
| A9 | 制造一次发现失败 | 界面上能看到试过的地址与各自结果 |

A2–A4 需要内网环境；A4 需要 DAP-E 配合撤转发。验收前与验收后各核对一次真实库 `~/.momo-studio/state.db-wal` 的修改时间（`docs/dev/testing.md`）。

## 15. 分期建议（实施计划可调整）

| 期 | 内容 | 依赖 |
|---|---|---|
| P1 发现、诊断与异步失败推送 | §8.1、§8.5、§8.6、§8.7 的主进程部分（纯主进程，无界面） | 无 |
| P2 注册策略与存储 | §7、§8.2–§8.4、§8.8、§8.9、§8.11 | P1 的产出形状 |
| P3 界面 | §8.10 与 §8.7 的界面部分（新建表单选择器驱动 + 一次保存 + 自动授权、编辑面折叠与 `McpOAuthSettings`、三处 `OAuthErrorBlock`、等待框的 `onFailure`、新 IPC `oauth:getMcpOAuthDefaults`、文案去界面名），**先过静态预览门禁**（2026-12-02 已过） | P2 的两个 IPC |
| P4 收尾 | 内网验收、`AGENTS.md` 要点与关键文档、`CHANGELOG.md`、11-10 设计就地加注、三处 `package.json` alpha 号 +1（alpha.79 → alpha.80） | P1–P3 |

## 16. 风险

| # | 风险 | 应对 |
|---|---|---|
| 1 | DAP-E 这类 Spring 授权服务器对 scope / `resource` 校验严格，实际行为只能内网验证 | Scope 与元数据地址都是手填出口；A2–A4 验收 |
| 2 | scope 变窄后某些服务器返回 403 | 用户在 Scope 里手填；§9 已列为行为变化 |
| 3 | 48484 被占 | 预注册有明确报错与覆盖出口；动态注册不受影响 |
| 4 | 主动探测对某些服务器是多余的未认证请求 | 10 秒超时、失败不阻断、不带令牌 |
| 5 | 授权服务器只弹错误页不回跳，复用的失效客户端无法自动识别 | 带错误码回跳的情况已能自动识别（§8.7）；剩余情况的出口是「撤销授权」 |
| 6 | **已修（2026-12-01，`721e417a`）**：绑定两列在整行覆盖路径上会被清空的问题——`registerMcpDefinition` 现对**同一个插件**（本次与旧行 `source` 同为 plugin 且 `plugin_id` 相同）保留 `oauth_connection_id` / `oauth_env_var` / `enabled` 原值（`keepUserState` 三合取，见 §8.11），插件每次启动同步不再丢绑定与启停 | 已修；剩余面：非插件来源的覆盖安装仍清空绑定与启停（已知限制） |
| 7 | DAP-E 报告提到服务端加过「Origin 豁免」，原因不明 | A2 验收时若授权页或令牌请求出现跨域类错误，记录并回报 |

## 17. 我替你定的（待你核对）

| # | 取舍 | 理由 | 不这样做的代价 |
|---|---|---|---|
| 1 | 默认端口 48484 | IANA 未登记、不在临时端口段、不与 opencode 撞 | 换一个数没有本质差别，但要是常量 |
| 2 | scope 第四级保留「授权服务器元数据全集」作兜底，偏离规范的「省略」 | 不改变今天能连上的服务器的行为 | 严格按规范可能让部分服务器令牌范围不足 |
| 3 | 主动探测 401，而不是把连接时那次 401 的头跨层传过来 | 发现自包含于一处，三条入口同路 | 多一个请求 |
| 4 | `registered_redirect_uri` 新列，不复用 `redirect_port` | 一列一义 | 复用会让 `redirect_port` 从「配置值」悄悄变成「实际值」 |
| 5 | 诊断放进 `message`，不改 invoke 的返回契约；推送事件的形状也不变 | renderer 零契约变化就能显示 | 文案偏长；界面用多行小字承接 |
| 6 | 复用排除 `revoked` 与预注册来源（`client_origin`，[修订 2026-12-01]）；失效客户端按回跳的 `error` 码识别 | `revoked` 时 secret 已被清掉；排除预注册来源后「清空 Client ID」能真正回到自动注册（迁移 093） | 只弹错误页的服务器识别不了 |
| 7 | **已落地（2026-12-01，`721e417a`）**：原取舍「整行覆盖只保留新列、不动绑定两列」就此作废——覆盖现在保留 `oauth_client_json`，并对同一个插件（`plugin_id` 相同）追加保留绑定两列与启停（`keepUserState`，见 §8.11） | 插件启动同步冲掉用户级状态的问题已随 §16 风险 6 一并修复 | 非插件来源的覆盖安装仍清空绑定与启停（已知限制） |
| 8 | 面板独立保存，不随宿主表单的「保存」 | 注册弹窗 401 路径上宿主没有保存动作可搭 | 认证区块里绑定是即时生效、设置是按钮保存，两种节奏并存 |
| 9 | 删掉「若刚出现网络波动，请重试」 | 把静态注册场景的用户引向了错误方向 | 瞬断场景少一句提示；瞬断已有自动重试一次的机制 |
| 10 | 失败后等待框保持打开 | 与现有绑定失败的做法一致，有测试锁 | 自动关会让错误一闪而过 |
| 11 | 回跳错误码放进 `detail` 供主进程识别 | `detail` 字段现成，语义就是「排障细节」 | 只嵌在 message 里就得解析中文文案 |
| 12 | 给四类常见回跳错误配中文提示 | 这四类正好对应四个可填字段 | 其余错误码原样显示 |
| 13 | 非 `OAuthFailure` 的异步异常归一为 `token_exchange_failed` | 推送载荷的 `code` 是必填字符串 | — |
| 14 | **（用户裁定 2026-12-02）** 新建表单选择器驱动：认证方式「无 / OAuth」，选 OAuth 时设置随表单一次保存，401 后自动打开浏览器授权；「无」+ 401 只自动切换、不自动授权 | 用户不想「先注册失败再回头补设置」；自动授权只在用户明确选了 OAuth 时发生，避免意外弹浏览器 | 认证方式 = 无 的远程 MCP 多看到一行选择器（取代 R12 的「零痕迹」） |
| 15 | **（用户裁定 2026-12-02）** 多行错误取候选 B（首行强调 + 轨迹小字块，默认露 4 行）；注册弹窗的非 OAuth 错误维持单行 | 用户选定；轨迹动辄十几行，全展开会把认证区块撑长 | 多一个组件与一个展开态 |
| 16 | 默认回调地址经新 IPC `oauth:getMcpOAuthDefaults` 下发，不复用 `getMcpClientConfig`（对未注册名抛错是刻意的保护） | 新建表单注册前就要显示默认地址；渲染端不复制主进程常量 | 多一个只读通道（十四个 invoke） |

## 18. 未来工作

- CIMD：有公网托管地址后可加，注册链插在预注册与动态注册之间。
- PKCE 能力检查：`code_challenge_methods_supported` 缺失即拒绝（规范 MUST）。
- 步进授权（`insufficient_scope`）。
- 刷新请求带已授予的 scope（opencode 的行为）。
- 内网自签名证书的受信任方式（系统证书库 / 按服务器放行）。
- 11-10 设计 §10 的调试面板（展示 pending、发现的端点、最近一次错误）。

## 附录 A：与 DAP-E 报告逐条对照

| 报告说法 | 核对结果 | 依据 |
|---|---|---|
| MCP 分支强制动态注册、`clientId` 恒为 null、没有静态 client_id 入口 | **属实** | `service.ts:205, 224-230`；`mcp_definitions` 无相关列 |
| 「momo-studio 的静态 client_id 与 redirect_uri 服务端已就绪」 | **不成立**：DAP-E 登记的是 `http://localhost:8484/oauth/callback`，momo-studio 实际发出的是 `http://127.0.0.1:<随机端口>/callback`，主机、端口、路径三处都不同；授权服务器按规范逐字校验回调地址 | `loopback-server.ts:14, 122, 129`；MCP 规范 Open Redirection 一节「MUST validate exact redirect URIs」 |
| 阶段一「只试了根路径、没有回退序列」，建议按 §4.2 实现授权服务器发现的回退表 | **归因错位**：授权服务器发现自 2026-11-10 起就有 6 个候选，某个返回 400 会试下一个；按报告自己的数据第三种形态就能通。断的是前一步——资源元数据发现丢了 401 头、按完整端点地址猜不到 context 根。§4.2 的表基本已实现，不用重做 | `discovery.ts:161-188, 142-150`；`service.ts:195`；11-10 设计 §7.2 本就规定「401 `WWW-Authenticate` 取 `resource_metadata`」优先 |
| §4.1 静态注册回退（核心必修） | **采纳**，并扩展为 §7 的五个字段与 §8.2 的三级策略 | — |
| §4.1 建议 2：完成一次授权后复用 client_id | **采纳**，范围是重授权时复用已注册客户端 | §8.2、§8.3 |
| §4.1 建议 3：识别 `client_registration_types_supported` 之类的静态注册说明字段 | **不采纳**：该字段没有标准依据；静态注册靠用户填 Client ID（规范 Preregistration 一节列的第 2 种方式） | — |
| §4.2 末句：解析 401 的 `resource_metadata` | **采纳**，这是阶段一的真正修法 | §8.1 |
| §4.3 报错带诊断细节 | **采纳**，不记响应体 | §8.7 |
| §4.4 日志分级 | **采纳**：发现过程 debug、失败 warn | §8.7 |
| 报告未提：scope 与 `resource` 的取值、令牌请求缺 `resource` | **本设计补上** | §8.5、§8.6 |

## 附录 B：规范依据摘录

- **MCP 2025-11-25 Authorization**
  - 资源元数据发现：客户端必须同时支持两种机制，「use the resource metadata URL from the parsed `WWW-Authenticate` headers when present; otherwise … fall back to constructing and requesting the well-known URIs」（端点路径插入式 → 根）。
  - scope：「Use `scope` parameter from the initial `WWW-Authenticate` header … If `scope` is not available, use all scopes defined in `scopes_supported` from the Protected Resource Metadata document, omitting the scope parameter if `scopes_supported` is undefined.」
  - 注册方式优先级：预注册 → CIMD → 动态注册 →「Prompt the user to enter the client information if no other option is available」。Preregistration：「Present a UI to users that allows them to enter these details」。
  - `resource`：「MUST be included in both authorization requests and token requests」，取规范化资源地址，与 RFC 9728 的 `resource` 一致。
  - 回调地址：「Authorization servers MUST validate exact redirect URIs against pre-registered values」。
- **RFC 9728** §2（`resource` 与规范化资源地址一致）、§3.1、§5.1（`WWW-Authenticate` 的 `resource_metadata`）。
- **RFC 8707** §2（资源指示）。
- **RFC 8414 / RFC 7591**：注册端点与元数据发现（现状实现，不改）。
- **opencode 文档**（MCP servers · OAuth）：预注册客户端字段 `client_id` / `client_secret` / `scope` / `callback_port` / `redirect_uri` / `auth_server_metadata_url`；默认回调地址 `http://127.0.0.1:19876/mcp/oauth/callback`（二进制字段说明原文核实）；动态注册「registers a client and reuses it on later sign-ins, listening on the port it registered. If that port is taken, it registers again」；scope 缺省取服务端拒绝未登录请求时声明的范围。
