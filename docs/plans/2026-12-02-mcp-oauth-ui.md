# MCP OAuth 界面（P3）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让用户在新建 / 编辑远程 MCP 的表单里一次声明「用 OAuth」并填好预注册设置，点一次保存就走到授权；编辑面有可折叠的 OAuth 设置面板；三处错误区能承接多行诊断。

**Architecture:** 渲染进程新增四个小件——纯函数库 `mcp-oauth-draft.ts`（草稿转换、§7 规则的镜像校验、消息拆分）、受控字段组 `McpOAuthFieldSet`、自保存面板 `McpOAuthSettings`、多行错误块 `OAuthErrorBlock`；`RegisterMcpDialog` 加「认证方式」选择器并把 OAuth 字段并入表单的一次提交，`McpAuthSection` 加受控折叠区，`AuthorizeDialog` 加 `onFailure`。主进程只加一个只读 IPC `oauth:getMcpOAuthDefaults` 并把两条错误文案去掉界面名。

**Tech Stack:** React + TypeScript strict、Tailwind 语义 token（`docs/dev/design-system.md`）、vitest 3（renderer jsdom；electron 经 `scripts/test.mjs`）、Electron IPC/preload。

**Spec:** `docs/specs/2026-11-30-mcp-oauth-static-client-discovery-design.md` §8.10（2026-12-02 修订版）、§8.7 界面部分、§7 校验规则、§11 文案、§12 测试策略。**获批的静态预览**（视觉定值的唯一来源，gitignored，实现者用浏览器打开或直接读源码）：`/Users/stbearangel/dev/AiProject/moo-studio/.omo/previews/mcp-oauth-settings.html`。

## Global Constraints

- 注释、提交说明用中文；标识符英文。TypeScript strict，禁 `any` / `@ts-ignore` / `as any`。Conventional Commits。**不动版本号**（版本号随收尾任务 +1）。
- **UI 设计系统**：只用语义 token（`bg-surface-*` / `text-secondary` / `text-status-error` / `border-subtle` 等），禁标准 Tailwind 色阶类、禁 inline 色号、禁 emoji；图标用 lucide-react 命名导入，`strokeWidth={1.75}`，纯图标按钮必须有 `aria-label`；状态徽标用 `<Badge tone>`。不新增任何 eslint-disable。
- **预览定值清单是合同**（§8.10.6）：落码前从预览 HTML 抽取每个 class / 定值，落码逐项对照；发现预览定值不合理 → 停下来回报，不得静默改值。
- renderer 测试：`cd renderer && npx pnpm@9.0.0 vitest run <文件…>`；electron 测试一律经 `"/private/var/folders/g0/0vb8n78d4v18wstl_tk1gsw40000gn/T/opencode/homeguard/hg.sh" "/Users/stbearangel/dev/AiProject/moo-studio/electron" node scripts/test.mjs <文件…>`（路径相对 `electron/`）。typecheck 在仓库根目录 `npx pnpm@9.0.0 typecheck`（两个 workspace，含测试文件，须 0 错——preload 经三层 `../../../` 引用 renderer 类型，改 IPC 两边都要过）。lint 根目录 `npx pnpm@9.0.0 lint`（0 problems）。
- **测试桩纪律**（`momo-test-rules`）：只 mock IPC 边界；`window.api = mockApi` 安装时命名空间被冻结（`renderer/src/test-setup.ts`），新 IPC 方法必须在**安装前**加进 `mockApi` 的字面量，安装后改用 `vi.fn` 的 `mock*` 方法。回归锁必须有鉴别力（变异验证后 `git diff` 核对无残留）。
- **改 IPC 走 `momo-boundary-rules`**（`.opencode/skills/momo-boundary-rules/SKILL.md`）：主进程 handler、preload、renderer 类型三处同步，契约测试锁形状。
- 主进程校验是权威；渲染端的镜像校验只为把错误落到字段下方，规则照抄 §7（主进程 `validateMcpOAuthClientConfig` 与 `isHttpsOrLoopbackHttp` 的实际实现为准）。
- 仓库里有正在运行的 dev app（vite HMR 实时加载 `renderer/src`）：每次写入必须是完整、可解析的状态；不要启动、重启或杀死任何进程；不要碰 `~/.momo-studio`。
- 回归锁先红后绿；只动任务列出的文件。

## Review Focus

1. **编辑弹窗 edit 态 + 已绑定**：认证方式只读显示「OAuth」、认证区块照旧，**不能出现第二套 OAuth 字段组**（折叠里的 `McpOAuthSettings` 是唯一入口）。→ Task 8 的用例「edit + 已绑定：只读行 + 无字段组」。
2. **选了 OAuth 但字段全空**：不调 `setMcpClientConfig`（新建态注册前更不能调）；提交后 401 仍自动授权（走动态注册）。→ Task 8 用例「草稿为空不调 setMcpClientConfig」+ Task 9 用例「空草稿 + 401 自动授权」。
3. **`getMcpOAuthDefaults` 慢或失败**：字段组照常渲染，回调地址行显示「读取中…」且不渲染复制按钮，不崩。→ Task 4 用例「defaultCallbackUri 为空串」+ Task 8 用例「defaults reject 仍可提交」。
4. **`onFailure` 是父组件内联函数**：等待框不得因此重复订阅。→ Task 6 用例「父组件重渲染不重订阅」。
5. **Secret 三态与主进程规则漂移**：「清除」后保存 → `clientSecret: null`；再输入新值 → 写入；镜像校验放过而主进程拒绝 → 文案不丢、显示在表单的 OAuth 错误区。→ Task 1 用例 `draftToInput` 三态 + Task 8 用例「setMcpClientConfig 拒绝 → OAuthErrorBlock」。

---

### Task 1: 草稿库 `mcp-oauth-draft.ts`

**Files:**
- Create: `renderer/src/lib/mcp-oauth-draft.ts`
- Test: `renderer/src/lib/mcp-oauth-draft.test.ts`

**Interfaces:**
- Produces:
  - `type McpOAuthAuthMode = 'none' | 'oauth'`
  - `interface McpOAuthDraft { clientId: string; scope: string; redirectUri: string; authServerMetadataUrl: string; secretInput: string; hasClientSecret: boolean; clearSecret: boolean }`（`secretInput` = 本次输入；`hasClientSecret` = 持久化状态；`clearSecret` = 点了「清除」且未再输入）
  - `type McpOAuthField = 'clientId' | 'clientSecret' | 'scope' | 'redirectUri' | 'authServerMetadataUrl'`；`type McpOAuthDraftErrors = Partial<Record<McpOAuthField, string>>`
  - `EMPTY_MCP_OAUTH_DRAFT: McpOAuthDraft`
  - `draftFromView(view: McpOAuthClientConfigView): McpOAuthDraft`
  - `draftIsBlank(draft): boolean`（四项 trim 后全空、`secretInput` 空、`!hasClientSecret`、`!clearSecret`）
  - `draftToInput(draft): McpOAuthClientConfigInput`——`clientSecret` 三态：`clearSecret && secretInput.trim() === ''` → `null`；`secretInput.trim() !== ''` → trim 后的值；否则 `undefined`
  - `validateMcpOAuthDraft(draft): McpOAuthDraftErrors`——规则与文案照 §7：`clientId` 非空时 ≤ 512（「Client ID 不能超过 512 个字符」）；`scope` ≤ 1024 且按空白切分无空 token（「Scope 不能超过 1024 个字符，且用空格分隔、不能有空项」）；`redirectUri` 为空或 = `http:` + 主机 `127.0.0.1` / `localhost` + 1–65535 的必填端口 + 无查询串 / 片段 / 用户名密码（「回调地址覆盖必须是 http://127.0.0.1:端口/路径 或 http://localhost:端口/路径」）；`authServerMetadataUrl` 为空或 https、或回环主机的 http（「授权服务器元数据地址必须是 https:// 地址，或 http://127.0.0.1 / http://localhost」）
  - `effectiveCallbackUri(draft, defaultCallbackUri): string`——覆盖值 trim 后非空则用覆盖值，否则默认值
  - `splitOAuthMessage(message): { headline: string; trace: string[] }`——按换行拆，首行为 headline，其余去空行为 trace
  - `TRACE_COLLAPSED_LINES = 4`
- Consumes: `McpOAuthClientConfigView` / `McpOAuthClientConfigInput`（`renderer/src/ipc/types.d.ts:2723-2738`）。

- [ ] **Step 1: 写失败的测试**（`mcp-oauth-draft.test.ts`，每个导出至少一例，含空输入与非法输入）

```ts
it('draftToInput 三态：未动 → undefined；清除 → null；输入 → trim 后的值；清除后再输入以输入为准', () => {
  expect(draftToInput({ ...EMPTY_MCP_OAUTH_DRAFT }).clientSecret).toBeUndefined();
  expect(draftToInput({ ...EMPTY_MCP_OAUTH_DRAFT, hasClientSecret: true, clearSecret: true }).clientSecret).toBeNull();
  expect(draftToInput({ ...EMPTY_MCP_OAUTH_DRAFT, secretInput: '  s3  ' }).clientSecret).toBe('s3');
  expect(draftToInput({ ...EMPTY_MCP_OAUTH_DRAFT, hasClientSecret: true, clearSecret: true, secretInput: 'new' }).clientSecret).toBe('new');
});
it('draftIsBlank：四项全空且无 secret 痕迹 → true；任一字段 / hasClientSecret / clearSecret → false', () => { /* 四个断言 */ });
it('validateMcpOAuthDraft：回调地址覆盖逐条拒绝 https / 无端口 / 端口 0 / 端口 70000 / 带查询串 / 带片段 / 非回环主机；放行 http://localhost:8484/oauth/callback 与 http://127.0.0.1:48484/callback', () => { /* 九个断言 */ });
it('validateMcpOAuthDraft：元数据地址放行 https 与回环 http，拒绝非回环 http；clientId 513 字符、scope 含连续空格各报错；全空零错误', () => { /* 七个断言 */ });
it('effectiveCallbackUri：有覆盖用覆盖、否则默认；splitOAuthMessage：无换行只有首行、有换行分首行与轨迹、空行剔除', () => { /* 六个断言 */ });
```

- [ ] **Step 2: 跑测试确认失败**——Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/mcp-oauth-draft.test.ts` Expected: FAIL（模块不存在）。
- [ ] **Step 3: 实现**——先读 `electron/src/main/oauth/mcp-client-config.ts` 的 `validateMcpOAuthClientConfig` 与 `electron/src/main/oauth/protocol/endpoint-guard.ts` 的 `isHttpsOrLoopbackHttp`，镜像它们的判定（用 `new URL` 解析，解析失败即非法）。
- [ ] **Step 4: 跑测试确认通过** + `npx pnpm@9.0.0 typecheck`。
- [ ] **Step 5: 提交**——`git add renderer/src/lib/mcp-oauth-draft.ts renderer/src/lib/mcp-oauth-draft.test.ts && git commit -m "feat(renderer): MCP OAuth 设置的草稿转换、镜像校验与消息拆分"`

---

### Task 2: `OAuthErrorBlock`

**Files:**
- Create: `renderer/src/components/oauth/OAuthErrorBlock.tsx`
- Test: `renderer/src/components/oauth/OAuthErrorBlock.test.tsx`

**Interfaces:**
- Produces: `export function OAuthErrorBlock(props: { message: string; className?: string }): JSX.Element`——`role="alert"`；结构照预览候选 B：外框 `flex flex-col gap-1.5 rounded-md border border-status-error bg-status-error-tint px-2.5 py-2`；首行 `flex items-start gap-1.5 text-[13px] text-status-error` + `<AlertTriangle size={14} strokeWidth={1.75} aria-hidden className="mt-0.5 shrink-0" />`；轨迹块 `max-h-[89px] overflow-hidden whitespace-pre-wrap break-all rounded bg-surface-2 px-2 py-1.5 font-mono text-xs text-secondary`，折叠时只渲染前 `TRACE_COLLAPSED_LINES` 行、`max-h-[89px]`，展开时去掉 `max-h`；`trace.length > TRACE_COLLAPSED_LINES` 时渲染按钮「展开全部（N 步）」/「收起」（`self-start text-[11px] text-accent-600 dark:text-accent-300`，`type="button"`）；无轨迹时不渲染轨迹块与按钮。
- Consumes: `splitOAuthMessage`、`TRACE_COLLAPSED_LINES`（Task 1）。

- [ ] **Step 1: 写失败的测试**

```ts
it('无换行：只有首行，带 role=alert，无轨迹块', () => { render(<OAuthErrorBlock message="只有一句" />); expect(screen.getByRole('alert')).toHaveTextContent('只有一句'); expect(screen.queryByRole('button')).toBeNull(); });
it('有换行：首行与轨迹都渲染；轨迹 ≤ 4 行无折叠按钮', () => { /* message = '结论\n步骤一\n步骤二' → 三行文本都在、无按钮 */ });
it('轨迹超过 4 行：默认只露 4 行，点「展开全部（6 步）」后全露、按钮变「收起」', () => { /* 六行轨迹；先断言第 5 行不在文档、再点按钮断言在 */ });
```

- [ ] **Step 2: 跑测试确认失败**——Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/oauth/OAuthErrorBlock.test.tsx` Expected: FAIL。
- [ ] **Step 3: 实现**（受控展开态 `useState(false)`，`message` 变化时复位为折叠——用 `key={message}` 由调用方控制或内部 `useEffect` 皆可，选后者须有用例锁「换了一条消息又折叠回去」）。
- [ ] **Step 4: 跑测试确认通过** + typecheck。
- [ ] **Step 5: 提交**——`git commit -m "feat(renderer): OAuth 多行错误块——首行强调、轨迹小字块默认露 4 行"`

---

### Task 3: IPC `oauth:getMcpOAuthDefaults` + 文案去界面名

**Files:**
- Modify: `electron/src/main/oauth/mcp-registration.ts`（导出 `defaultMcpCallbackUri()`）、`electron/src/main/oauth/ipc.handlers.ts:168-175`（新 handler）、`electron/src/preload/index.ts:395-396`（暴露）、`renderer/src/ipc/types.d.ts:2722-2761`（类型 + 注释「十四通道」）
- Modify（文案）: `electron/src/main/oauth/mcp-discovery.ts:286`、`electron/src/main/oauth/service.ts:364`、`electron/src/main/oauth/mcp-registration.ts:4`（注释）
- Test: `electron/tests/ipc/preload-oauth-channel-contract.test.ts`、既有 `getMcpClientConfig` 的 handler 测试文件（grep `oauth:getMcpClientConfig` 在 `electron/tests` 找到）、`electron/tests/oauth/mcp-discovery.test.ts:215`、断言 `registration_failed` 文案的 `electron/tests/oauth/service.test.ts` 用例

**Interfaces:**
- Produces: 主进程 `defaultMcpCallbackUri(): string`（= `http://${DEFAULT_MCP_CALLBACK_PORT 对应的默认地址}`，与 `defaultMcpCallbackAddress()` 同源）；`ipcMain.handle('oauth:getMcpOAuthDefaults', () => ({ defaultCallbackUri: defaultMcpCallbackUri() }))`；preload `getMcpOAuthDefaults: () => invoke('oauth:getMcpOAuthDefaults')`；renderer `export interface McpOAuthDefaults { defaultCallbackUri: string }`、`OAuthApiSurface.getMcpOAuthDefaults(): Promise<McpOAuthDefaults>`。
- 文案：`discovery_failed` → 「…若管理员给过授权服务器元数据地址，填到 OAuth 设置的「授权服务器元数据地址」；也可以把下面的结果发给管理员」；`registration_failed` → 「…请向管理员申请预注册的 Client ID，填到 OAuth 设置的 Client ID；登记时回调地址用 <生效的回调地址>」。

- [ ] **Step 1: 写失败的测试**——契约测试照 `:34-38` 的三条各加一条（main 含 `oauth:getMcpOAuthDefaults`、preload 含、types 含 `getMcpOAuthDefaults(): Promise<McpOAuthDefaults>`）；handler 测试：调 handler → `{ defaultCallbackUri: 'http://127.0.0.1:48484/callback' }`；`mcp-discovery.test.ts:215` 改断言 `toContain('OAuth 设置的「授权服务器元数据地址」')`；service 测试的文案断言同步。
- [ ] **Step 2: 跑测试确认失败**——Run: `"<hg.sh>" "<repo>/electron" node scripts/test.mjs tests/ipc/preload-oauth-channel-contract.test.ts tests/oauth/mcp-discovery.test.ts tests/oauth/service.test.ts <handler 测试文件>` Expected: FAIL。
- [ ] **Step 3: 实现**（handler 放在两个 client-config handler 旁边；`OAuthApiSurface` 的注释「invoke 十三通道」改「十四通道」）。
- [ ] **Step 4: 跑测试确认通过** + 根目录 typecheck（两 workspace）+ `cd electron && npx eslint <改动文件>`。
- [ ] **Step 5: 提交**——`git commit -m "feat(oauth): 新增只读 IPC oauth:getMcpOAuthDefaults；两条错误文案去掉「高级：OAuth 设置」界面名"`

---

### Task 4: `McpOAuthFieldSet`

**Files:**
- Create: `renderer/src/components/oauth/McpOAuthFieldSet.tsx`
- Test: `renderer/src/components/oauth/McpOAuthFieldSet.test.tsx`

**Interfaces:**
- Produces:
  - `interface McpOAuthFieldSetProps { draft: McpOAuthDraft; onChange: (next: McpOAuthDraft) => void; defaultCallbackUri: string; errors?: McpOAuthDraftErrors; idPrefix: string; disabled?: boolean; footerHint?: ReactNode }`
  - `export function McpOAuthFieldSet(props): JSX.Element`
- Consumes: `Input`、`Button`、`CopyButton`（`renderer/src/components/ui/`）、`ChevronRight` / `ChevronDown`（lucide）、Task 1 的 `effectiveCallbackUri`。

- [ ] **Step 1: 写失败的测试**（mock 边界：`window.api = {}` 即可——本组件不调 IPC；`navigator.clipboard` 用 `vi.fn()` 桩在 `Object.defineProperty(navigator, 'clipboard', …)`）

```ts
it('回调地址行：无覆盖显示默认值，有覆盖显示覆盖值；复制按钮的 text 与之一致', () => { /* 两个断言 + 一次重渲染 */ });
it('defaultCallbackUri 为空串：显示「读取中…」且不渲染复制按钮', () => { /* 两个断言 */ });
it('Client ID 输入经 onChange 回传；Secret：未设置时无按钮，hasClientSecret 时「清除」→ clearSecret=true，再点「撤销清除」→ false；输入框在 clearSecret 时 disabled', () => { /* 五个断言 */ });
it('「更多设置」默认收起；点击标题展开露出 Scope / 回调地址覆盖 / 元数据地址；errors 含这三者之一时自动展开', () => { /* 四个断言 */ });
it('字段错误以 role=alert 落在对应字段下方，输入框带 border-status-error', () => { /* 两个断言 */ });
```

- [ ] **Step 2: 跑测试确认失败**。
- [ ] **Step 3: 实现**——定值照预览（§8.10.6）：标签用自绘 `<label htmlFor className="text-[13px] text-secondary">`（`Input` 的 `label` 是 14px，不用它），`Input` 带 `id={`${idPrefix}-clientId`}` 等；占位即提示（Client ID「留空 = 自动注册」、Scope「留空 = 用服务端声明的范围」、回调地址覆盖「留空 = 用默认地址 <默认值>」、元数据地址「留空 = 自动发现」；Secret 占位三态：未设置「公共客户端留空」/ 已设置「已设置 · 输入以更换」/ 将清除「将清除（已设置的值）」）；Secret 输入 `type="password" autoComplete="off" className="font-mono"`；「更多设置」用 `onboarding/ManualAgentStep.tsx:187-197` 的受控 `<details>` 写法（summary `onClick` 里 `preventDefault` + 翻 state，`[&::-webkit-details-marker]:hidden`，分隔线 `border-t border-subtle`，内容 `pl-[22px]`）；错误自动展开用 `useEffect` 监听 `errors`。
- [ ] **Step 4: 跑测试确认通过** + typecheck + 根目录 lint。
- [ ] **Step 5: 提交**——`git commit -m "feat(renderer): MCP OAuth 受控字段组——回调地址行、Secret 三态、更多设置折叠"`

---

### Task 5: `McpOAuthSettings`（编辑面的自保存面板）

**Files:**
- Create: `renderer/src/components/oauth/McpOAuthSettings.tsx`
- Test: `renderer/src/components/oauth/McpOAuthSettings.test.tsx`

**Interfaces:**
- Produces: `export interface McpOAuthSettingsProps { mcpName: string; onSaved?: (view: McpOAuthClientConfigView) => void }`；`export function McpOAuthSettings(props): JSX.Element`
- Consumes: `ipc.oauth.getMcpClientConfig` / `getMcpOAuthDefaults` / `setMcpClientConfig`；`McpOAuthFieldSet`、`OAuthErrorBlock`、Task 1 的函数。

- [ ] **Step 1: 写失败的测试**（桩：`mockApi.oauth = { getMcpClientConfig: vi.fn().mockResolvedValue(view), getMcpOAuthDefaults: vi.fn().mockResolvedValue({ defaultCallbackUri }), setMcpClientConfig: vi.fn().mockResolvedValue(view) }`，安装前定义）

```ts
it('挂载读取现值与默认地址，渲染字段组；保存成功 → setMcpClientConfig 收到草稿、显示「已保存」、onSaved 收到视图', () => { /* 四个断言 */ });
it('镜像校验不过：不调 setMcpClientConfig，错误落在字段下', () => { /* 两个断言 */ });
it('主进程拒绝（invalid_oauth_config）：OAuthErrorBlock 显示文案，无「已保存」', () => { /* 两个断言 */ });
it('读取失败（MCP 未注册）：只显示 OAuthErrorBlock，不渲染字段', () => { /* 两个断言 */ });
it('清除 Secret 后保存：clientSecret 为 null；保存后视图的 hasClientSecret=false 回填', () => { /* 两个断言 */ });
```

- [ ] **Step 2: 跑测试确认失败**。
- [ ] **Step 3: 实现**——保存行照 `PluginConfigSection`：`<Button type="button" variant="primary" size="sm">保存设置</Button>` + `{saved && <span className="text-xs text-status-success">已保存</span>}`；无 `footerHint`；`saved` 在草稿再次变动时复位。
- [ ] **Step 4: 跑测试确认通过** + typecheck + lint。
- [ ] **Step 5: 提交**——`git commit -m "feat(renderer): MCP OAuth 设置面板——挂载读取、独立保存、校验错误留在面板内"`

---

### Task 6: `AuthorizeDialog` 的 `onFailure` 与错误块

**Files:**
- Modify: `renderer/src/components/oauth/AuthorizeDialog.tsx:16-22`（props）、`:46-57`（监听）、`:99`（错误区）
- Test: `renderer/src/components/oauth/AuthorizeDialog.test.tsx`

**Interfaces:**
- Produces: 可选 prop `onFailure?: (error: OAuthFailurePayload) => void`；收到 `status === 'failed'` 且带 `error` 时调用。
- 消费方：Task 7（`McpAuthSection`）、Task 9（`RegisterMcpDialog`）。

- [ ] **Step 1: 写失败的测试**

```ts
it('failed 推送：错误块显示首行与轨迹，并以 error 载荷调用 onFailure', () => { /* 三个断言 */ });
it('onFailure 是内联函数时父组件重渲染不重订阅（onAuthorizationChanged 只被调用一次）', () => { /* 两个断言 */ });
it('不传 onFailure 收到 failed 也不报错', () => { /* 一个断言 */ });
```

- [ ] **Step 2: 跑测试确认失败**（既有「failed 推送」用例 `:107-117` 按错误块更新断言）。
- [ ] **Step 3: 实现**——回调用 latest-ref（`useRef` + 只依赖 `[onFailure]` 的同步 effect，与 `BrowserSidebar.tsx:92-95` 同款）；错误区 `<OAuthErrorBlock message={error} />`。
- [ ] **Step 4: 跑测试确认通过** + typecheck + lint。
- [ ] **Step 5: 提交**——`git commit -m "feat(renderer): 等待授权弹窗加 onFailure；错误区改多行块"`

---

### Task 7: `McpAuthSection` 接入折叠区与错误块

**Files:**
- Modify: `renderer/src/components/oauth/McpAuthSection.tsx:84-100`（`authorize` catch）、`:197`（错误区）、`:199-211`（`AuthorizeDialog` 挂载）
- Test: `renderer/src/components/oauth/McpAuthSection.test.tsx`（桩补 `getMcpClientConfig` / `getMcpOAuthDefaults` / `setMcpClientConfig`——加在模块级 `mockApi` 字面量里）

**Interfaces:**
- Consumes: `McpOAuthSettings`（Task 5）、`OAuthErrorBlock`（Task 2）、`AuthorizeDialog` 的 `onFailure`（Task 6）。
- Produces: 认证区块底部（仅 `transport === 'streamable_http'`）受控折叠区「高级：OAuth 设置」：`<details open={settingsOpen}>` + `<summary className="… [&::-webkit-details-marker]:hidden">`（`ChevronRight` 14px 折叠 / `ChevronDown` 14px 展开，分隔线 `border-t border-subtle mt-1 pt-2`，标题 `text-xs text-secondary`），内容 `pl-[22px] pt-2` 包 `McpOAuthSettings`；`authorize()` 的 catch 与等待框 `onFailure` 都 `setSettingsOpen(true)`，后者同时把失败的 `message` 写进错误区。

- [ ] **Step 1: 写失败的测试**

```ts
it('远程：默认收起（details.open === false、标题「高级：OAuth 设置」在）；展开后渲染设置面板（出现 Client ID 字段）', () => { /* 三个断言 */ });
it('授权发起失败：折叠区自动展开 + OAuthErrorBlock 显示首行', () => { /* 两个断言 */ });
it('等待框推送 failed：折叠区展开 + 错误区显示该消息；stdio 不渲染折叠区', () => { /* 三个断言 */ });
```

- [ ] **Step 2: 跑测试确认失败**。
- [ ] **Step 3: 实现**（受控 `<details>` 写法同 Task 4；`setSettingsOpen(true)` 仅在远程传输下生效）。
- [ ] **Step 4: 跑测试确认通过** + `src/components/oauth/` 目录测试 + typecheck + lint。
- [ ] **Step 5: 提交**——`git commit -m "feat(renderer): 认证区块加「高级：OAuth 设置」折叠区——授权失败自动展开，错误区改多行块"`

---

### Task 8: `RegisterMcpDialog`——认证方式选择器、字段组并入表单、校验与提交顺序

**Files:**
- Modify: `renderer/src/components/agent/RegisterMcpDialog.tsx:65-86`（state）、`:89-119`（编辑预填）、`:141-202`（`handleSubmit`）、`:234-236`（按钮文案）、`:245-255`（远程字段区）、`:297-309`（URL 之后）、`:332`（错误区）
- Test: `renderer/src/components/agent/RegisterMcpDialog.test.tsx`（桩补 `getMcpClientConfig` / `getMcpOAuthDefaults` / `setMcpClientConfig`）

**Interfaces:**
- Consumes: `Segmented`（`renderer/src/components/ui/Segmented.tsx`）、`McpOAuthFieldSet`（Task 4）、`OAuthErrorBlock`（Task 2）、Task 1 的 `McpOAuthAuthMode` / `EMPTY_MCP_OAUTH_DRAFT` / `draftFromView` / `draftIsBlank` / `draftToInput` / `validateMcpOAuthDraft`。
- Produces（Task 9 依赖）：
  - state `authMode: McpOAuthAuthMode`（新建默认 `'none'`；编辑态在 `getMcpEditView` 之后定：`view.oauthConnectionId` 有值 → `'oauth'`；否则试 `ipc.oauth.getMcpClientConfig(edit.name)`，任一字段非空或 `hasClientSecret` → `'oauth'`，抛错（未注册）→ `'none'`）
  - state `oauthDraft: McpOAuthDraft`（编辑态来自 `draftFromView`，新建 `EMPTY_MCP_OAUTH_DRAFT`）、`oauthDefaults: string`（远程时挂载调 `getMcpOAuthDefaults()`，失败置 `''`）、`oauthErrors: McpOAuthDraftErrors`
  - `error` 从 `string | null` 改为 `{ kind: 'general' | 'oauth'; message: string } | null`；渲染：`oauth` → `<OAuthErrorBlock>`，`general` → 既有单行 `<div className="text-status-error text-sm">`
  - 提交顺序：镜像校验（`authMode === 'oauth'` 且有错 → `setOauthErrors` 并**返回**）→ 注册 / 覆盖更新 → `authMode === 'oauth' && !draftIsBlank(oauthDraft)` 时 `await ipc.oauth.setMcpClientConfig(targetName, draftToInput(oauthDraft))`（失败 → `setError({ kind: 'oauth', message })` 并返回）→ `ipc.mcp.start`
    - 〔修订 2026-12-02 终审修复〕「草稿非空才保存」的旧判定已废弃，现行三分支：**新建态看草稿**（全空不保存）；**编辑未绑定态一律保存**（清空四项即清空，是撤销预注册、回到动态注册的唯一入口）；**已绑定态跳过**。**撤销授权后先重读**：编辑已绑定条目点「撤销授权」→ 绑定列被清，但绑定期草稿从未预填（预填链对已绑定早退），此时提交会用四项空串整体覆盖库里的 `oauth_client_json`（数据丢失）。现行实现给 `oauthDraft` 加就绪锁存（`oauthDraftReadyRef`），撤销后先置 false、重读设置回填、落定后才置真；未就绪一律不保存。
  - UI：`transport === 'http'` 时 URL 下方「认证方式」行——未绑定时 `<Segmented options={[{ value: 'none', label: '无' }, { value: 'oauth', label: 'OAuth' }]} aria-label="认证方式" />`（标签行用 `<span className="text-sm text-secondary">认证方式</span>`），已绑定（`edit && oauthConnectionId`）时只读行 `认证方式：<span className="text-primary">OAuth</span>`（同 `:245-248` 的写法）；`authMode === 'oauth'` 且未绑定 → OAuth 组外框 `flex flex-col gap-2 rounded-md border border-subtle bg-surface-1 px-3 py-2` 包 `<McpOAuthFieldSet footerHint="注册后自动打开浏览器完成授权；回调地址默认用上面这条，服务端登记了别的地址就在「更多设置」里覆盖。" />`；底部按钮文案：新建态 `authMode === 'oauth'` → 「注册并授权」，编辑态沿用既有文案。

- [ ] **Step 1: 写失败的测试**

```ts
it('远程新建：认证方式默认「无」，无 Client ID 字段，按钮「注册并启动」；切到 OAuth 出现字段组，按钮变「注册并授权」', () => { /* 四个断言 */ });
it('镜像校验不过：不调 registerMcp，错误以 role=alert 落在回调地址覆盖下方', () => { /* 两个断言 */ });
it('提交顺序：registerMcp → setMcpClientConfig(名, 草稿) → mcp.start（按 invocationCallOrder）', () => { /* 三个断言 */ });
it('草稿为空：不调 setMcpClientConfig；setMcpClientConfig 拒绝：OAuthErrorBlock 显示文案、不调 mcp.start', () => { /* 三个断言 */ });
it('getMcpOAuthDefaults 失败：字段组仍渲染、回调地址行显示「读取中…」', () => { /* 两个断言 */ });
it('编辑态已绑定：只读行「认证方式：OAuth」，页面只有折叠里的那一个 Client ID 字段', () => { /* 两个断言：getAllByLabelText('Client ID') 长度 1 */ });
it('编辑态未绑定但设置非空：认证方式为 OAuth、字段预填', () => { /* 两个断言 */ });
```

- [ ] **Step 2: 跑测试确认失败**（既有 R8 / R12 用例 `:284-372` 断言「认证」「高级：OAuth 授权」不出现——本任务不改它们的语义：认证方式 = 无 时字段组不出现；按需把断言文本对准新结构）。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 跑测试确认通过** + `src/components/agent/RegisterMcpDialog.test.tsx` 全文件 + typecheck + lint。
- [ ] **Step 5: 提交**——`git commit -m "feat(renderer): 快速创建 MCP 加「认证方式」选择器——OAuth 设置随表单一次保存"`

---

### Task 9: `RegisterMcpDialog`——自动授权与 401 兜底

**Files:**
- Modify: `renderer/src/components/agent/RegisterMcpDialog.tsx`（`handleSubmit` 的 401 分支 `:194-198`、`authorizeAndRetry :206-232`、横幅 `:331`、`AuthorizeDialog :339-360`）
- Modify: `renderer/src/components/oauth/McpNeedsAuthNotice.tsx:6-13`（可选 prop `hint?: string`，渲染为 `该服务器需要 OAuth 授权{hint}`）
- Test: `renderer/src/components/agent/RegisterMcpDialog.test.tsx`、`renderer/src/components/oauth/McpNeedsAuthNotice.test.tsx`（若无则新建）

**Interfaces:**
- Consumes: Task 6 的 `onFailure`、Task 8 的 state 与提交流程。
- Produces:
  - `ipc.mcp.start` 报「需要授权」（既有判定：message 含 `需要授权` / `needs_reauth`）后：`authMode === 'oauth'` → 自动 `await ipc.oauth.beginAuthorizationForMcp(targetName, null)`，成功 `setAuthorizing(...)`；失败 → `setNeedsAuth(false)` + `setError({ kind: 'oauth', message })`（OAuth 组保持展开）；`authMode === 'none'` → `setAuthMode('oauth')` + `setNeedsAuth(true)` + `setAuthSwitched(true)`（横幅 `hint="，已为你切到 OAuth"`），**不**自动授权
  - 横幅「去授权」：`authMode === 'oauth'` 时走与底部按钮相同的提交路径（先存设置再授权）；否则走既有 `authorizeAndRetry()`
  - 等待框 `onFailure={(error) => setError({ kind: 'oauth', message: error.message })}`

- [ ] **Step 1: 写失败的测试**

```ts
it('OAuth + 401：自动调 beginAuthorizationForMcp，等待框出现', () => { /* 两个断言 */ });
it('OAuth + 401 + 自动授权发起失败：不显示横幅，OAuthErrorBlock 显示首行', () => { /* 两个断言 */ });
it('空草稿 + OAuth + 401：仍自动授权（走动态注册）', () => { /* 一个断言 */ });
it('「无」+ 401：认证方式切到 OAuth、横幅文案含「已为你切到 OAuth」、beginAuthorizationForMcp 未被调用', () => { /* 三个断言 */ });
it('兜底态填了 Client ID 后点「去授权」：先 setMcpClientConfig 再 beginAuthorizationForMcp', () => { /* 两个断言（调用顺序） */ });
it('等待框 onFailure：错误留在表单的 OAuthErrorBlock', () => { /* 一个断言 */ });
```

- [ ] **Step 2: 跑测试确认失败**。
- [ ] **Step 3: 实现**（防重入沿用 `authorizeRetryBusyRef` 的做法；`setAuthMode('oauth')` 时草稿保持为空，不预填）。
- [ ] **Step 4: 跑测试确认通过** + typecheck + lint。
- [ ] **Step 5: 提交**——`git commit -m "feat(renderer): 选了 OAuth 的远程 MCP 注册后自动发起授权；未选时 401 兜底切到 OAuth"`

---

### Task 10: 事后验收——定值清单逐项核对 + 真实 App 截图

**Files:**
- Produce: `.omo/qa-reports/<日期>-mcp-oauth-ui.md`（gitignored）

- [ ] **Step 1: 定值清单核对**——从预览 HTML 抽取每个 class / 定值（§8.10.6 列的那张单），逐项在代码里核对（grep 对应 class），在报告里列成表：定值 / 代码位置 / 打勾。任一项对不上 → 修到一致（这属于实现偏离预览，不是风格差异）。
- [ ] **Step 2: 真实 App 截图**——按 `.opencode/skills/momo-acceptance/SKILL.md` 启动隔离实例（不碰正在运行的 dev app 与真实 profile），CDP 接管，对以下画面各截明亮 / 暗黑两张：① 快速创建弹窗（远程、认证方式 = 无）② 切到 OAuth（字段组 + 更多设置收起 / 展开）③ 字段校验失败 ④ 编辑弹窗的认证区块（折叠收起 / 展开）⑤ 等待框失败态（用 `oauth:authorizationChanged` 的 CDP 注入或假服务器制造一次 `failed`）。截图与预览并排贴进报告。
- [ ] **Step 3: 本地验收场景**——§14 的 A5（存量动态注册的远程 MCP 重启后照常、重授权不报错）、A6（市场安装的远程 MCP 在配置弹窗里填设置、保存、授权成功）各走一遍（用本地假服务器），证据贴报告。A2–A4 需内网，留给用户。
- [ ] **Step 4: 回报**——报告路径 + 与预览不一致之处清单。

---

### Task 11: 文档与版本号

**Files:**
- Modify: `CHANGELOG.md`、`AGENTS.md`（架构要点里「MCP OAuth 注册策略与发现」条的末句「界面（设计 §8.10）与内网验收（§14 A2–A4）未做」→ 界面已落地的一句要点 + 内网验收未做）、`docs/specs/2026-11-30-mcp-oauth-static-client-discovery-design.md`（§8.10 标题下加「[实施注记 <日期>] 已落地，提交 <SHA 区间>」）、三处 `package.json`

- [ ] **Step 1: CHANGELOG** 在「MCP OAuth 预注册客户端与发现修正」小节的「已知限制」里把「界面尚未落地」改为落地说明，并补「界面（P3）」三条：新建表单选择器驱动与一次保存 + 自动授权、编辑面折叠面板、多行错误块。
- [ ] **Step 2: AGENTS.md** 架构要点末句改为：「界面（2026-12-02 落地）：新建 / 编辑远程 MCP 的表单有「认证方式：无 / OAuth」选择器，选 OAuth 时预注册设置随表单一次保存、遇 401 自动发起授权（`RegisterMcpDialog`）；编辑面的认证区块有「高级：OAuth 设置」折叠（`McpOAuthSettings`，独立保存）；多行诊断统一 `OAuthErrorBlock`；默认回调地址经 `oauth:getMcpOAuthDefaults` 下发。内网验收（§14 A2–A4）未做」。「测试命令多带了位置参数」一行的用例数由控制器在全量后补。
- [ ] **Step 3: 设计稿加实施注记**；版本号三处 `2.1.0-alpha.82` → `2.1.0-alpha.83`。
- [ ] **Step 4: 提交**——`git commit -m "docs: MCP OAuth 界面落地——账本、架构要点、设计稿实施注记；alpha 号 +1（alpha.83）"`

---

## 本计划之后

- 内网验收 A2–A4（DAP-E）只能由用户在内网执行；A4 需 DAP-E 配合撤转发。
- AOCI 索引维护：所有受管对象稳定后最后做（治理流程问题另议）。
