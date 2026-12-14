# 模型供应商流空闲超时可配置 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把硬编码的 120 秒 LLM 流空闲看门狗升级为按模型供应商可配置（默认 600 秒、支持 30–3600 秒整数或 0 不限制、改完池内换芯下一轮生效），同步消除响应头阶段 300s/600s 隐藏上限与超时重试 5 次、修复常驻子进程并发多回合 15 分钟误杀，并把回合内自动压缩 IPC 超时从 10 秒放宽至 30 秒。

**Architecture:** 数据库迁移 096 在 `model_providers` 新增可空列 `stream_idle_timeout_sec`，`provider-crud.ts` 作为写侧唯一校验源并提供无界/有界两条读侧毫秒解析；agent 运行时经 `buildSpawnOpts → AGENT_CONFIG → parseConfig → runChatLoop` 透传 `streamIdleTimeoutMs` 到 `createLLMProvider`（复用 `provider:update → reconfigureAllRunningMembers()` 热生效），主进程无取消入口调用（`/compact`、记忆提取、自动命名）使用有界解析在 `0` 时保留 600s 兜底；传输层 `llm-provider.ts` 取消 undici `headersTimeout` 硬顶并把响应头超时与流看门狗统一到同一配置；渲染层对标 `maxConcurrency` 在供应商配置卡与新建弹窗提供独立配置入口。

**Tech Stack:** Electron 44 (Node 24 LTS, CommonJS), React 18 + Vite + Tailwind 语义 token, SQLite (`better-sqlite3`), undici, Vitest (`electron/scripts/test.mjs` & renderer `vitest`).

**Spec:** `docs/specs/2026-12-14-provider-stream-idle-timeout-design.md`（消费面矩阵：`.omo/feature-matrices/2026-12-14-provider-stream-idle-timeout.md`）

---

## Global Constraints

- **语言**：所有源码注释、文档、测试说明使用中文；代码标识符保持英文。
- **运行时与测试命令**：Node 24 LTS；electron 单测一律经 `cd electron && node scripts/test.mjs <path>` 执行（严禁裸 `vitest`）；renderer 单测经 `cd renderer && npx pnpm@9.0.0 vitest run <path>` 执行；全量测试两个 workspace 依次跑（先 `cd electron && npx pnpm@9.0.0 build` 再测），严禁触碰用户真实库 `~/.momo-studio/state.db`。
- **类型与样式纪律**：TypeScript strict 禁 `any` / `@ts-ignore` / `as any`；renderer 只用语义 token 与 lucide 16px 图标；修改 `renderer/src/ipc/types.d.ts` 后双 workspace 均须 `typecheck`。
- **单源常量与文案契约**：默认值 `DEFAULT_STREAM_IDLE_TIMEOUT_SEC = 600`、`STREAM_IDLE_TIMEOUT_MS = 600_000`；合法域 `0` 或 `30–3600` 整数；错误文案精确为 `'流空闲超时须为 0（不限制）或 30–3600 的整数（秒）'`，主进程校验与渲染层常量由跨端契约锁 `toBe` 绑定。
- **P1 界面预览门禁**：`ProviderSettings.tsx` 与 `ProviderDialog.tsx` 改动定级 P1，落码前须产出 `.omo/previews/provider-stream-idle-timeout.html`（真实 `globals.css` 明暗双主题 + before/after 对比）获用户明确同意并抽取定值清单。
- **版本号与无关文件**：特性分支不动 `package.json` 版本号；不触碰工作区中用户未提交的既有文件（`docs/analysis/...`、`electron/aircraft/`、`electron/preview_iso2.png`）。

---

## Review Focus

1. **响应头超时与用户手动停止同拍竞争**：`fetchWithRetry` 中若 `callerSignal` 与 `timeoutCtrl` 几乎同时触发 abort，必须优先识别 `callerSignal.aborted` 抛出 `AbortError`（回合收尾 `interrupted`），而非误报 `StreamIdleTimeout`（失败）或继续重试。→ 钉在 **Task 2**（`electron/tests/agent/llm-provider.test.ts`）。
2. **数据库被外部写入越界脏值（如 `-10` / `5` / `9999`）**：写入口已拦截坏值，但读侧若直接拿库内脏值乘 1000 会导致极短误杀或负数计时器；`resolveStreamIdleTimeoutMsOverride`、`resolveBoundedStreamIdleTimeoutMsOverride`、`parseConfig` 与 `llm-provider` 均须将越界脏值安全回落到默认 `600_000ms`。→ 钉在 **Task 3**（`provider-crud.test.ts`）与 **Task 4**（`stream-idle-timeout-wiring.test.ts`）。
3. **`forceStreaming: true` 网关与无取消入口主进程调用在供应商为 `0` 时**：内网「仅流式」网关经 `forceStreaming: true` 走 `chatStream`；`memory/extraction.ts`（含 `/compact`）与 `im/session-naming.ts` 在供应商为 `0` 时必须走 600s 兜底（不透传 `0`），同时验证 `forceStreaming: true` 显式传有限 `streamIdleTimeoutMs` 确实生效。→ 钉在 **Task 2**（`llm-provider-force-streaming.test.ts`）与 **Task 5**（`extraction.test.ts` / `session-naming.test.ts`）。
4. **界面输入纯空白与 Enter/失焦连发防重**：JS 中 `Number('') === 0` 且 `Number('   ') === 0`，若转换函数未先 `trim()` 判空，清空输入框会误保存为 `0`（不限制）而非 `null`（默认 600s）；且 Enter 触发 `blur` 不得发出重复 `provider:update`。→ 钉在 **Task 7**（`ProviderSettings.test.tsx` / `ProviderDialog.test.tsx`）。
5. **常驻子进程并发回合里某回合异常早退时的看门狗计数不泄漏**：`runTaskChatLoop` 异常分支经 `finally` 扣减 `activeTaskTurnCount`，不能导致计数卡在 `>0`（看门狗永久失活）或提前归零（误杀仍在等慢流的并发回合）。→ 钉在 **Task 5**（`runtime-residency.test.ts`）。

---

## 文件结构总览

| 文件 | 操作 | 职责 |
|---|---|---|
| `electron/src/main/storage/migrations/096_model_providers_stream_idle_timeout.ts` | 新建 | 迁移 096：`model_providers` 新增可空列 `stream_idle_timeout_sec INTEGER NULL` |
| `electron/src/main/storage/migrations/index.ts` | 修改 | 注册 `migration096` |
| `electron/src/main/agent/llm-provider.ts` | 修改 | 抬升默认至 600s、导出 `DEFAULT_STREAM_IDLE_TIMEOUT_SEC`、undici `headersTimeout: 0`、支持 `opts.streamIdleTimeoutMs`（含 `0` 禁用）、响应头超时统一阈值且零重试 |
| `electron/src/main/agent/provider-crud.ts` | 修改 | 读写 `stream_idle_timeout_sec`、写侧校验 `parseStreamIdleTimeoutSec`、无界/有界读侧解析单点 |
| `electron/src/main/agent/runtime-config.ts` | 修改 | `AgentRuntimeOpts` / `RuntimeConfig` / `parseConfig` 增加可选 `streamIdleTimeoutMs` |
| `electron/src/main/agent/spawn-helpers.ts` | 修改 | `buildSpawnOpts` 读 `provider.streamIdleTimeoutSec` 经无界解析注入 `streamIdleTimeoutMs` |
| `electron/src/main/agent/runtime-entry.ts` | 修改 | `runChatLoop` 透传 `config.streamIdleTimeoutMs`；`activeStandbyWatchdog` 改为活跃回合引用计数 |
| `electron/src/main/memory/extraction.ts` | 修改 | `resolveSessionLlm` 使用有界解析透传 `streamIdleTimeoutMs` |
| `electron/src/main/im/session-naming.ts` | 修改 | `generateLlmTitle` 使用有界解析透传 `streamIdleTimeoutMs` |
| `electron/src/main/agent/compaction-ipc.ts` | 修改 | `COMPACTION_REQUEST_TIMEOUT_MS` 从 `10_000` 调整为 `30_000` |
| `renderer/src/ipc/types.d.ts` | 修改 | `ModelProvider` 与 `provider.create`/`update` 新增 `streamIdleTimeoutSec?: number | null` |
| `renderer/src/stores/provider.store.ts` | 修改 | `createProvider`/`updateProvider` 类型同步透传 `streamIdleTimeoutSec` |
| `renderer/src/lib/provider-timeout.ts` | 新建 | 对标 `provider-concurrency.ts` 的文案常量、占位、文本转换与错误识别 |
| `.omo/previews/provider-stream-idle-timeout.html` | 新建（gitignored） | P1 明暗双主题静态预览（确认后落 Task 7） |
| `renderer/src/components/settings/ProviderSettings.tsx` | 修改 | `ProviderConfigCard` 新增独立失焦保存的「流空闲超时（秒）」行 |
| `renderer/src/components/settings/ProviderDialog.tsx` | 修改 | 新建弹窗表单新增「流空闲超时（秒）」字段块与内联错误分流 |
| `docs/specs/2026-10-31-execution-trust-package-design.md` | 修改 | §3.2 就地加注已被 2026-12-14 设计取代 |

---

### Task 1: 数据库迁移 096 与末位哨兵移交

**Files:**
- Create: `electron/src/main/storage/migrations/096_model_providers_stream_idle_timeout.ts`
- Modify: `electron/src/main/storage/migrations/index.ts`（导入并追加 `migration096` 到 `MIGRATIONS` 末尾）
- Test (Create): `electron/tests/storage/migration-096-model-providers-stream-idle-timeout.test.ts`
- Test (Modify — 末位哨兵 95 → 96 移交):
  - `electron/tests/storage/migration-088-model-providers-max-concurrency.test.ts:72`
  - `electron/tests/storage/migration-089-dispatch-chain-settle.test.ts:83`
  - `electron/tests/storage/migration-090-momo-remove-acceptance-tools.test.ts:114`
  - `electron/tests/storage/migration-091-mcp-oauth-client-config.test.ts:93`
  - `electron/tests/storage/migrations/092_provider_models_kind.test.ts:142`
  - `electron/tests/storage/migration-093-oauth-client-origin.test.ts:84`
  - `electron/tests/storage/team-capabilities-migration.test.ts:86`
  - `electron/tests/storage/skill-categories-repo.test.ts:75`

**Interfaces:**
- Consumes: `Migration` 类型与 `loadMigrations()`（`electron/src/main/storage/migrations/index.ts`）
- Produces: `migration096: Migration`（`version: 96`，`model_providers.stream_idle_timeout_sec INTEGER NULL`）

- [ ] **Step 1: 编写失败测试 `electron/tests/storage/migration-096-model-providers-stream-idle-timeout.test.ts`**

参照 `migration-088-model-providers-max-concurrency.test.ts` 风格（临时目录 SQLite 库，不碰真实库），覆盖三条断言：
1. `096` 已注册在 `loadMigrations()` 末位（`versions.at(-1) === 96`、升序、无重复）；
2. 从 095 终态库（含存量 provider 行 `p-095`）升级到 096 后：`model_providers` 包含列 `stream_idle_timeout_sec`，存量行读出 `null`；
3. SQL 面包含 `stream_idle_timeout_sec INTEGER NULL`，且可正常写入/读回 `null`、`0`、`30`、`3600`。

- [ ] **Step 2: 运行测试确认红灯**

Run: `cd electron && node scripts/test.mjs tests/storage/migration-096-model-providers-stream-idle-timeout.test.ts`
Expected: FAIL（`migration 096 未注册进 MIGRATIONS 数组`）

- [ ] **Step 3: 新增迁移 096 并注册进 `index.ts`，同步移交 8 处末位哨兵**

1. 创建 `electron/src/main/storage/migrations/096_model_providers_stream_idle_timeout.ts`：
   ```ts
   import type { Migration } from '.';

   export const migration096: Migration = {
     version: 96,
     sql: `ALTER TABLE model_providers ADD COLUMN stream_idle_timeout_sec INTEGER NULL;`,
   };
   ```
2. 在 `electron/src/main/storage/migrations/index.ts` 导入 `migration096` 并追加至 `MIGRATIONS` 末尾（带中文说明注释）。
3. 将上述 8 个存量迁移测试里的末位版本号断言 `95` 移交为 `96`（同步更新行内移交注释）。

- [ ] **Step 4: 运行迁移相关测试确认全绿**

Run: `cd electron && node scripts/test.mjs tests/storage/migration-096-model-providers-stream-idle-timeout.test.ts tests/storage/migration-088-model-providers-max-concurrency.test.ts tests/storage/migration-089-dispatch-chain-settle.test.ts tests/storage/migration-090-momo-remove-acceptance-tools.test.ts tests/storage/migration-091-mcp-oauth-client-config.test.ts tests/storage/migrations/092_provider_models_kind.test.ts tests/storage/migration-093-oauth-client-origin.test.ts tests/storage/team-capabilities-migration.test.ts tests/storage/skill-categories-repo.test.ts`
Expected: PASS（9 files）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/storage/migrations/096_model_providers_stream_idle_timeout.ts electron/src/main/storage/migrations/index.ts electron/tests/storage/migration-096-model-providers-stream-idle-timeout.test.ts electron/tests/storage/migration-088-model-providers-max-concurrency.test.ts electron/tests/storage/migration-089-dispatch-chain-settle.test.ts electron/tests/storage/migration-090-momo-remove-acceptance-tools.test.ts electron/tests/storage/migration-091-mcp-oauth-client-config.test.ts electron/tests/storage/migrations/092_provider_models_kind.test.ts electron/tests/storage/migration-093-oauth-client-origin.test.ts electron/tests/storage/team-capabilities-migration.test.ts electron/tests/storage/skill-categories-repo.test.ts
git commit -m "feat(storage): add migration 096 for model_providers.stream_idle_timeout_sec"
```

---

### Task 2: LLM 传输层流空闲看门狗与响应头超时改造（`llm-provider.ts`）

**Files:**
- Modify: `electron/src/main/agent/llm-provider.ts:135-156, 244-315, 508-728, 743-899, 909-1128`
- Test (Modify):
  - `electron/tests/agent/llm-provider.test.ts:716-836`（更新 D2 默认 120s 用例至 600s，并新增自定义超时、0 禁用、响应头超时零重试、同拍 abort 优先、脏值回退用例）
  - `electron/tests/agent/llm-provider-dispatcher.test.ts`（扩展 `headersTimeout = 0` 契约说明与断言）
  - `electron/tests/agent/llm-provider-force-streaming.test.ts`（新增 `forceStreaming: true` 透传 `streamIdleTimeoutMs` 验证）

**Interfaces:**
- Consumes: 无新增外部模块依赖（保持叶子属性）
- Produces:
  - `export const DEFAULT_STREAM_IDLE_TIMEOUT_SEC = 600;`
  - `export const STREAM_IDLE_TIMEOUT_MS = DEFAULT_STREAM_IDLE_TIMEOUT_SEC * 1000;`（`600_000`）
  - `export const __llmFetchAgentOptionsForTest: { readonly bodyTimeout: number; readonly headersTimeout: number };`（供契约锁直接断言两者均为 `0`）
  - `createLLMProvider(model, apiKey, opts?: { thinking?: ThinkingRequest; maxTokens?: number; maxTokensParam?: 'max_tokens' | 'max_completion_tokens'; forceStreaming?: boolean; streamIdleTimeoutMs?: number }): LLMProvider`

- [ ] **Step 1: 编写/更新失败测试（覆盖 OpenAI + Anthropic + 响应头 + Review Focus #1/#3）**

1. 在 `electron/tests/agent/llm-provider.test.ts` 更新并新增用例：
   - 既有 D2 默认用例升级：未传 `streamIdleTimeoutMs` 时，推进 `120_000ms` 与 `599_000ms` 均不触发；推进至 `600_000ms` 触发 `StreamIdleTimeout`，`message` 包含 `'流空闲超时（600s'` 与 `'设置 → 模型服务'`（OpenAI 与 Anthropic 各一例；正常收尾用例推进 `610_000ms` 无迟到火情）；
   - 自定义阈值：传入 `{ streamIdleTimeoutMs: 30_000 }` 时，29s 不触发、30s 触发 `StreamIdleTimeout` 且文案含 `'30s'`（OpenAI / Anthropic）；
   - 禁用阈值（`0`）：传入 `{ streamIdleTimeoutMs: 0 }` 时，推进 `3_600_000ms`（1 小时）不触发超时；随后 `abortCtrl.abort()` 立即以 `name: 'AbortError'` reject（OpenAI / Anthropic）；
   - 脏值防御：传入 `-100` / `Number.NaN` / `Number.POSITIVE_INFINITY` 回落默认 `600_000ms`；
   - 响应头阶段超时（`fetch` 挂起永不返回）：
     - 传入 `{ streamIdleTimeoutMs: 30_000 }`，推进 `30_000ms` 后 reject `{ name: 'StreamIdleTimeout', message: expect.stringContaining('响应超时（30s') }`，且 `expect(fetchMock).toHaveBeenCalledTimes(1)`（**零重试**）；
     - 传入 `{ streamIdleTimeoutMs: 0 }`，推进 `3_600_000ms` 不超时；随后 `callerCtrl.abort()` 立即以 `name: 'AbortError'` reject；
     - **Review Focus #1 同拍竞争**：`fetch` 仅在收到 `init.signal` abort 时 reject `AbortError`；在 `timeoutMs` 到点前或同拍主动 `callerCtrl.abort()`，断言结果是 `AbortError` 而非 `StreamIdleTimeout`，且 `fetchMock` 仅调 1 次。
2. 在 `electron/tests/agent/llm-provider-dispatcher.test.ts` 新增断言：`expect(__llmFetchAgentOptionsForTest).toEqual({ bodyTimeout: 0, headersTimeout: 0 })`。
3. 在 `electron/tests/agent/llm-provider-force-streaming.test.ts` 新增用例（**Review Focus #3**）：`createLLMProvider(..., { forceStreaming: true, streamIdleTimeoutMs: 30_000 })` 调 `chat()` 对死 SSE 响应在 30s 触发 `StreamIdleTimeout`（证明 `forceStreaming` 路径遵守所配超时）。

- [ ] **Step 2: 运行测试确认红灯**

Run: `cd electron && node scripts/test.mjs tests/agent/llm-provider.test.ts tests/agent/llm-provider-dispatcher.test.ts tests/agent/llm-provider-force-streaming.test.ts`
Expected: FAIL（默认仍 120s、缺少 `streamIdleTimeoutMs` 支持与 `__llmFetchAgentOptionsForTest`、响应头超时仍在 300s 且重试）

- [ ] **Step 3: 实现 `electron/src/main/agent/llm-provider.ts` 超时改造**

按 Spec §5.3 实现：
1. 定义并导出：
   - `export const DEFAULT_STREAM_IDLE_TIMEOUT_SEC = 600;`
   - `export const STREAM_IDLE_TIMEOUT_MS = DEFAULT_STREAM_IDLE_TIMEOUT_SEC * 1000;`
   - `const LLM_REQUEST_TIMEOUT_MS = STREAM_IDLE_TIMEOUT_MS;`
   - `const LLM_FETCH_AGENT_OPTIONS = { bodyTimeout: 0, headersTimeout: 0 } as const;`
   - `const llmFetchAgent = new UndiciAgent(LLM_FETCH_AGENT_OPTIONS);`
   - `export const __llmFetchAgentOptionsForTest = LLM_FETCH_AGENT_OPTIONS;`
2. 新增内部归一化函数 `resolveEffectiveStreamTimeoutMs(raw: number | undefined): number`：`raw === 0` → `0`；有限正数 → `raw`；其余 → `STREAM_IDLE_TIMEOUT_MS`。
3. 更新 `fetchWithRetry`：
   - `const timeoutMs = opts?.timeoutMs ?? LLM_REQUEST_TIMEOUT_MS;`
   - `timeoutMs === 0` 时不创建 `timeoutCtrl` / `timer`，`signal` 直接取 `callerSignal`；
   - `timeoutMs > 0` 时创建 `timeoutCtrl` + `timer`，合并 `callerSignal`；
   - `catch (err)` 中先判 `callerSignal?.aborted`（若是则直接抛 `AbortError`，处理同拍竞争）；再判 `timeoutCtrl?.signal.aborted`（若是则立即 `throw` `StreamIdleTimeout` 错误，消息：`响应超时（${Math.round(timeoutMs / 1000)}s 未收到服务响应，疑似等待过久或连接中断；可在「设置 → 模型服务」调整该供应商的流空闲超时）`，**绝不重试**）。
4. 更新 `createLLMProvider`、`OpenAIProvider`、`AnthropicProvider`、`chatStreamOpenAI`、`chatStreamAnthropic`：
   - 接收并透传解析后的 `streamIdleTimeoutMs`（用于 `fetchWithRetry` 的 `timeoutMs` 与 SSE 读循环看门狗）；
   - SSE 读循环：`streamIdleTimeoutMs === 0` 时不调用 `createIdleWatchdog`，`Promise.race([reader.read(), abortPromise])`；`> 0` 时创建 `createIdleWatchdog(streamIdleTimeoutMs)`，`finally` 照旧 `idle?.dispose()`；
   - 更新 `createIdleWatchdog` 错误文案为：`流空闲超时（${Math.round(timeoutMs / 1000)}s 无数据，疑似连接中断；可在「设置 → 模型服务」调整该供应商的流空闲超时）`。

- [ ] **Step 4: 运行全部 LLM provider 相关测试确认全绿**

Run: `cd electron && node scripts/test.mjs tests/agent/llm-provider.test.ts tests/agent/llm-provider-dispatcher.test.ts tests/agent/llm-provider-force-streaming.test.ts tests/agent/llm-provider-stream.test.ts tests/agent/llm-provider-retry.test.ts`
Expected: PASS（5 files）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/llm-provider.ts electron/tests/agent/llm-provider.test.ts electron/tests/agent/llm-provider-dispatcher.test.ts electron/tests/agent/llm-provider-force-streaming.test.ts
git commit -m "feat(llm): support configurable stream idle and header timeouts with 600s default"
```

---

### Task 3: 供应商 CRUD 校验与双读侧解析单点（`provider-crud.ts`）

**Files:**
- Modify: `electron/src/main/agent/provider-crud.ts:30-61, 107-120, 240-343`
- Test (Modify):
  - `electron/tests/agent/provider-crud.test.ts`
  - `electron/tests/agent/provider-ipc-handlers.test.ts`

**Interfaces:**
- Consumes: `DEFAULT_STREAM_IDLE_TIMEOUT_SEC`（`electron/src/main/agent/llm-provider.ts`）
- Produces（导出自 `electron/src/main/agent/provider-crud.ts`）:
  - `export { DEFAULT_STREAM_IDLE_TIMEOUT_SEC } from './llm-provider';`
  - `export const MIN_STREAM_IDLE_TIMEOUT_SEC = 30;`
  - `export const MAX_STREAM_IDLE_TIMEOUT_SEC = 3600;`
  - `export const STREAM_IDLE_TIMEOUT_ERROR_TEXT = '流空闲超时须为 0（不限制）或 30–3600 的整数（秒）';`
  - `export function parseStreamIdleTimeoutSec(raw: unknown): number | null`
  - `export function resolveStreamIdleTimeoutMsOverride(sec: number | null | undefined): number | undefined`
  - `export function resolveBoundedStreamIdleTimeoutMsOverride(sec: number | null | undefined): number | undefined`
  - `ModelProvider.streamIdleTimeoutSec: number | null`
  - `createProvider` / `updateProvider` 入参新增 `streamIdleTimeoutSec?: number | null`

- [ ] **Step 1: 编写失败测试（覆盖校验边界、CRUD 三态、Review Focus #2 脏值防御、IPC 透传）**

1. 在 `electron/tests/agent/provider-crud.test.ts` 新增 `describe('streamIdleTimeoutSec 校验、三态 CRUD 与双读侧解析')`：
   - `parseStreamIdleTimeoutSec`：`null` → `null`；`0` / `30` / `600` / `3600` 原样返回；`-1` / `1` / `29` / `3601` / `30.5` / `Number.NaN` / `'600'` 全部精确抛出 `STREAM_IDLE_TIMEOUT_ERROR_TEXT`；
   - `createProvider`：不传 → `null`；传 `0` → `0`；传 `1800` → `1800`；传 `10` 抛错且不落库；
   - `updateProvider` 三态：传 `{ id, name: '新名' }`（`streamIdleTimeoutSec` 为 `undefined`）保留原值 `1800`；传 `null` 清空回 `null`；传 `0` 写 `0`；传 `29` 抛错且库内原值不变；
   - 双读侧解析（含 **Review Focus #2** 脏值防御）：
     - `resolveStreamIdleTimeoutMsOverride`：`0` → `0`、`30` → `30_000`、`3600` → `3_600_000`、`null`/`undefined`/`-10`/`5`/`9999`/`30.5`/`NaN` → `undefined`；
     - `resolveBoundedStreamIdleTimeoutMsOverride`：`30` → `30_000`、`3600` → `3_600_000`、`0`/`null`/`undefined`/`-10`/`5`/`9999` → `undefined`（`0` 回落默认 600s）。
2. 在 `electron/tests/agent/provider-ipc-handlers.test.ts` 新增三条断言（对标 `maxConcurrency`）：
   - `provider:update` 传非法 `streamIdleTimeoutSec: 15` → 以原文案 `流空闲超时须为 0（不限制）或 30–3600 的整数（秒）` reject；
   - `provider:update` 传合法 `streamIdleTimeoutSec: 1800` → 写成功后触发 `reconfigureAllRunningMembers()`（池内换芯下一轮生效）；
   - `provider:list` 读回项带 `streamIdleTimeoutSec` 字段（含 `0` 与自定义值）。

- [ ] **Step 2: 运行测试确认红灯**

Run: `cd electron && node scripts/test.mjs tests/agent/provider-crud.test.ts tests/agent/provider-ipc-handlers.test.ts`
Expected: FAIL（`parseStreamIdleTimeoutSec` 等未导出）

- [ ] **Step 3: 实现 `electron/src/main/agent/provider-crud.ts`**

按 Spec §4.2 实现：
1. `ModelProviderRow` 增加 `stream_idle_timeout_sec: number | null`；`ModelProvider` 增加 `streamIdleTimeoutSec: number | null`；`rowToProvider` 映射 `row.stream_idle_timeout_sec ?? null`。
2. 导出 `DEFAULT_STREAM_IDLE_TIMEOUT_SEC`、`MIN_STREAM_IDLE_TIMEOUT_SEC`、`MAX_STREAM_IDLE_TIMEOUT_SEC`、`STREAM_IDLE_TIMEOUT_ERROR_TEXT`、`parseStreamIdleTimeoutSec`、`resolveStreamIdleTimeoutMsOverride`、`resolveBoundedStreamIdleTimeoutMsOverride`。
3. `createProvider` 与 `updateProvider` 按与 `maxConcurrency` 完全相同的三态分支解析并读写 `stream_idle_timeout_sec`（`updateProvider` 对 `undefined` 沿用 `existing.streamIdleTimeoutSec`）。

- [ ] **Step 4: 运行测试确认全绿**

Run: `cd electron && node scripts/test.mjs tests/agent/provider-crud.test.ts tests/agent/provider-ipc-handlers.test.ts`
Expected: PASS（2 files）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/provider-crud.ts electron/tests/agent/provider-crud.test.ts electron/tests/agent/provider-ipc-handlers.test.ts
git commit -m "feat(provider): add streamIdleTimeoutSec validation, resolvers and CRUD support"
```

---

### Task 4: 跨进程运行时配置透传（`AGENT_CONFIG` → `runChatLoop` → `createLLMProvider`）

**Files:**
- Modify: `electron/src/main/agent/runtime-config.ts:105-149, 230-265, 585-606`
- Modify: `electron/src/main/agent/spawn-helpers.ts:15-30, 575-594`
- Modify: `electron/src/main/agent/runtime-entry.ts:1191-1210`
- Test (Create): `electron/tests/agent/stream-idle-timeout-wiring.test.ts`

**Interfaces:**
- Consumes: `resolveStreamIdleTimeoutMsOverride`（Task 3）、`createLLMProvider(..., { streamIdleTimeoutMs })`（Task 2）
- Produces:
  - `AgentRuntimeOpts.streamIdleTimeoutMs?: number`
  - `RuntimeConfig.streamIdleTimeoutMs?: number`
  - `parseConfig` 对非负有限数字透传（含 `0`），其余/缺省归一 `undefined`

- [ ] **Step 1: 编写失败测试 `electron/tests/agent/stream-idle-timeout-wiring.test.ts`**

覆盖完整接线与边界（含 **Review Focus #2** 与 Spec §2 A6）：
1. `parseConfig`：旧载荷缺省 `streamIdleTimeoutMs` → `undefined`；合法值 `0` → `0`、`900_000` → `900_000`；脏值 `-1` / `NaN` / `'600'` / `Infinity` → `undefined`；
2. `buildSpawnOpts`（真实 DB + `setKeychainImpl` 假钥匙串，覆盖 builtin 与 custom 定义）：
   - 供应商 `streamIdleTimeoutSec = null` → `opts.streamIdleTimeoutMs` 为 `undefined`；
   - 供应商 `streamIdleTimeoutSec = 1800` → `opts.streamIdleTimeoutMs === 1_800_000`；
   - 供应商 `streamIdleTimeoutSec = 0` → `opts.streamIdleTimeoutMs === 0`；
   - 存量库中手工写入越界脏值 `5` → `opts.streamIdleTimeoutMs` 为 `undefined`（安全回落 600s）；
3. `runTaskChatLoop`（mock `createLLMProvider`）：
   - `config.streamIdleTimeoutMs === 1_800_000` → `createLLMProvider` 第三参含 `{ streamIdleTimeoutMs: 1_800_000 }`；
   - `config.streamIdleTimeoutMs === 0` → 第三参含 `{ streamIdleTimeoutMs: 0 }`；
   - `config.streamIdleTimeoutMs === undefined`（且无 thinking/outputTokens）→ 第三参仍为 `undefined`（保旧 wire 契约锁 A6）。

- [ ] **Step 2: 运行测试确认红灯**

Run: `cd electron && node scripts/test.mjs tests/agent/stream-idle-timeout-wiring.test.ts`
Expected: FAIL（`streamIdleTimeoutMs` 尚未在三处接线）

- [ ] **Step 3: 实现三处跨进程透传**

1. `electron/src/main/agent/runtime-config.ts`：
   - `AgentRuntimeOpts` 与 `RuntimeConfig` 新增可选字段 `streamIdleTimeoutMs?: number`（中文注释说明 `0=不限制`、`正数=自定义毫秒`、`undefined=默认 600s`）；
   - `parseConfig`：`streamIdleTimeoutMs: typeof r.streamIdleTimeoutMs === 'number' && Number.isFinite(r.streamIdleTimeoutMs) && r.streamIdleTimeoutMs >= 0 ? r.streamIdleTimeoutMs : undefined`。
2. `electron/src/main/agent/spawn-helpers.ts`：
   - 导入 `resolveStreamIdleTimeoutMsOverride`；
   - 在 `buildSpawnOpts` 计算 `const streamIdleTimeoutMs = resolveStreamIdleTimeoutMsOverride(provider.streamIdleTimeoutSec);`，并在返回对象中条件展开 `...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {})`。
3. `electron/src/main/agent/runtime-entry.ts`：
   - 在 `runChatLoop` 的 `llmOpts` 类型与字面量中追加 `streamIdleTimeoutMs?: number` 与 `...(config.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: config.streamIdleTimeoutMs } : {})`。

- [ ] **Step 4: 运行接线测试与既有运行时契约测试确认全绿**

Run: `cd electron && node scripts/test.mjs tests/agent/stream-idle-timeout-wiring.test.ts tests/agent/runtime-task-driven.test.ts tests/agent/resolve-model-limits.test.ts`
Expected: PASS（3 files）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/runtime-config.ts electron/src/main/agent/spawn-helpers.ts electron/src/main/agent/runtime-entry.ts electron/tests/agent/stream-idle-timeout-wiring.test.ts
git commit -m "feat(runtime): propagate provider streamIdleTimeoutMs through AGENT_CONFIG"
```

---

### Task 5: 主进程后台有界兜底 + 并发看门狗引用计数 + 压缩 IPC 30s 放宽

**Files:**
- Modify: `electron/src/main/memory/extraction.ts:18-26, 260-272`
- Modify: `electron/src/main/im/session-naming.ts:15-25, 135-146`
- Modify: `electron/src/main/agent/compaction-ipc.ts:14-16`
- Modify: `electron/src/main/agent/runtime-entry.ts:535-545, 2735-2745, 2935-2948, 3165-3182`
- Test (Modify):
  - `electron/tests/memory/extraction.test.ts`
  - `electron/tests/im/session-naming.test.ts`
  - `electron/tests/onboarding/plan-generator.test.ts`
  - `electron/tests/compaction/ipc-bridge.test.ts`
  - `electron/tests/agent/runtime-residency.test.ts`

**Interfaces:**
- Consumes: `resolveBoundedStreamIdleTimeoutMsOverride`（Task 3）
- Produces:
  - `COMPACTION_REQUEST_TIMEOUT_MS = 30_000`（`electron/src/main/agent/compaction-ipc.ts`）
  - `runTaskChatLoop` 并发安全的引用计数 `StandbyWatchdog` 装/解机制

- [ ] **Step 1: 编写失败测试（覆盖 G5/G6/G7 与 Review Focus #3/#5）**

1. `electron/tests/memory/extraction.test.ts` 新增两条用例（**Review Focus #3**）：
   - 供应商 `stream_idle_timeout_sec = 900` → `createLLMProvider` 第三参为 `{ forceStreaming: true, streamIdleTimeoutMs: 900_000 }`；
   - 供应商 `stream_idle_timeout_sec = 0` → 第三参保持 `{ forceStreaming: true }`（不透传 `0`，走 600s 有界兜底，防 `/compact` 与记忆提取永久挂死）。
2. `electron/tests/im/session-naming.test.ts` 新增同样两条用例（`900` → 透传 `900_000`；`0` → 保持 `{ forceStreaming: true }`）。
3. `electron/tests/onboarding/plan-generator.test.ts` 新增回归锁：供应商设为 `stream_idle_timeout_sec = 30` 或 `0` 时，`createLLMProvider` 第三参不含 `streamIdleTimeoutMs`（引导向导保持独立 60s 限时）。
4. `electron/tests/compaction/ipc-bridge.test.ts` 新增断言：`expect(COMPACTION_REQUEST_TIMEOUT_MS).toBe(30_000)`，并将超时用例标题同步为 30s。
5. `electron/tests/agent/runtime-residency.test.ts` 新增两条并发回合看门狗回归锁（**Review Focus #5**）：
   - 并发双回合：回合 A 挂起等待慢流期间，回合 B 启动并正常结束 → 快进超过 `suicideMs` 仍**不**触发 `exit(0)`；待回合 A 也结束后快进超过 `suicideMs` → 正常触发 `exit(0)`；
   - 并发回合异常早退：回合 A 挂起期间，回合 B `chatStream` 抛错走异常退出分支 → 不误重装看门狗（回合 A 存活）；随后回合 A 正常结束 → 计数准确归零、看门狗重新武装并在超阈值后退出（计数未泄漏）。

- [ ] **Step 2: 运行测试确认红灯**

Run: `cd electron && node scripts/test.mjs tests/memory/extraction.test.ts tests/im/session-naming.test.ts tests/onboarding/plan-generator.test.ts tests/compaction/ipc-bridge.test.ts tests/agent/runtime-residency.test.ts`
Expected: FAIL（有界透传未接、`COMPACTION_REQUEST_TIMEOUT_MS` 仍为 10000、并发回合 B 收尾提前 `arm()` 触发误杀）

- [ ] **Step 3: 实现四处改动**

1. `electron/src/main/memory/extraction.ts`（`resolveSessionLlm`）与 `electron/src/main/im/session-naming.ts`（`generateLlmTitle`）：
   导入 `resolveBoundedStreamIdleTimeoutMsOverride`，计算 `const streamIdleTimeoutMs = resolveBoundedStreamIdleTimeoutMsOverride(provider.streamIdleTimeoutSec);`，传 `{ forceStreaming: true, ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}) }`。
2. `electron/src/main/agent/compaction-ipc.ts`：`COMPACTION_REQUEST_TIMEOUT_MS` 改为 `30_000`（更新注释说明 2026-12-14 由 10s 放宽至 30s）。
3. `electron/src/main/agent/runtime-entry.ts`：
   - 新增 `let activeTaskTurnCount = 0;`（并在 `__setActiveStandbyWatchdogForTest` 内重置 `activeTaskTurnCount = 0`）；
   - `runTaskChatLoop` 首行 `activeTaskTurnCount += 1; activeStandbyWatchdog?.disarm();`，整个函数体包入 `try { ... } finally { activeTaskTurnCount = Math.max(0, activeTaskTurnCount - 1); if (activeTaskTurnCount === 0) activeStandbyWatchdog?.arm(); }`；
   - 移除 `sendTaskEndFlushed` 里的无条件 `activeStandbyWatchdog?.arm()`（重装统一收口到 `runTaskChatLoop` 的 `finally` 归零边沿）。

- [ ] **Step 4: 运行测试确认全绿**

Run: `cd electron && node scripts/test.mjs tests/memory/extraction.test.ts tests/im/session-naming.test.ts tests/onboarding/plan-generator.test.ts tests/compaction/ipc-bridge.test.ts tests/agent/runtime-residency.test.ts`
Expected: PASS（5 files）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/memory/extraction.ts electron/src/main/im/session-naming.ts electron/src/main/agent/compaction-ipc.ts electron/src/main/agent/runtime-entry.ts electron/tests/memory/extraction.test.ts electron/tests/im/session-naming.test.ts electron/tests/onboarding/plan-generator.test.ts electron/tests/compaction/ipc-bridge.test.ts electron/tests/agent/runtime-residency.test.ts
git commit -m "feat(agent): bound background timeouts, ref-count standby watchdog and raise compaction IPC timeout to 30s"
```

---

### Task 6: IPC 类型、Store、纯转换模块、跨端契约锁 + P1 静态预览门禁

**Files:**
- Modify: `renderer/src/ipc/types.d.ts:1213-1230, 3156-3175`
- Modify: `renderer/src/stores/provider.store.ts:10-20`
- Create: `renderer/src/lib/provider-timeout.ts`
- Test (Create): `electron/tests/agent/provider-stream-idle-timeout-contract.test.ts`
- Preview (Create, gitignored): `.omo/previews/provider-stream-idle-timeout.html`

**Interfaces:**
- Consumes: `parseStreamIdleTimeoutSec`（Task 3）
- Produces（导出自 `renderer/src/lib/provider-timeout.ts`）:
  - `export const STREAM_IDLE_TIMEOUT_ERROR_TEXT = '流空闲超时须为 0（不限制）或 30–3600 的整数（秒）';`
  - `export const STREAM_IDLE_TIMEOUT_PLACEHOLDER = '600（默认）';`
  - `export function toStreamIdleTimeoutInput(raw: string): number | null`
  - `export function isStreamIdleTimeoutError(err: unknown): boolean`

- [ ] **Step 1: 编写失败的跨端文案契约锁 `electron/tests/agent/provider-stream-idle-timeout-contract.test.ts`**

参照 `provider-max-concurrency-contract.test.ts`，验证：
1. 对 `[-1, 1, 29, 3601, 30.5, Number.NaN]`，主进程 `parseStreamIdleTimeoutSec` 抛出的 `Error.message` 与 `STREAM_IDLE_TIMEOUT_ERROR_TEXT` 精确 `toBe` 一致；
2. `toStreamIdleTimeoutInput` 对 `''` 与 `'   '` 返回 `null`（绝不是 `0`），对 `'0'` 返回 `0`，对 `' 1800 '` 返回 `1800`，对 `'abc'` 返回 `NaN`（交主进程拒绝）；
3. `isStreamIdleTimeoutError(new Error('Error invoking remote method ...: ' + STREAM_IDLE_TIMEOUT_ERROR_TEXT))` 为 `true`，对其他错误（含 `MAX_CONCURRENCY_ERROR_TEXT`）为 `false`。

- [ ] **Step 2: 运行契约测试确认红灯**

Run: `cd electron && node scripts/test.mjs tests/agent/provider-stream-idle-timeout-contract.test.ts`
Expected: FAIL（`renderer/src/lib/provider-timeout.ts` 不存在）

- [ ] **Step 3: 实现 `renderer/src/lib/provider-timeout.ts` 并更新 IPC 类型与 `provider.store.ts`**

1. 创建 `renderer/src/lib/provider-timeout.ts`（对标 `renderer/src/lib/provider-concurrency.ts` 全部注释与纯函数实现）。
2. 在 `renderer/src/ipc/types.d.ts`：
   - `ModelProvider` 新增 `streamIdleTimeoutSec?: number | null;`；
   - `provider.create` 与 `provider.update` 入参各新增 `streamIdleTimeoutSec?: number | null;`。
3. 在 `renderer/src/stores/provider.store.ts`：`createProvider` 与 `updateProvider` 入参新增 `streamIdleTimeoutSec?: number | null;`。

- [ ] **Step 4: 运行契约测试与双 workspace `typecheck` 确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/provider-stream-idle-timeout-contract.test.ts && cd .. && npx pnpm@9.0.0 typecheck`
Expected: PASS（契约锁全绿，electron 与 renderer `typecheck` 均 0 错误）

- [ ] **Step 5: 提交类型、纯转换模块与契约锁**

```bash
git add renderer/src/ipc/types.d.ts renderer/src/stores/provider.store.ts renderer/src/lib/provider-timeout.ts electron/tests/agent/provider-stream-idle-timeout-contract.test.ts
git commit -m "feat(ipc): add provider streamIdleTimeoutSec types, helpers and contract lock"
```

- [ ] **Step 6: 产出 P1 静态 HTML 预览并停下等待用户确认（`momo-ui-preview-rules` 门禁）**

1. 从 `renderer/src/styles/globals.css` 原样复制 `:root` 与 `.dark` 全部真实 CSS 变量，生成 `.omo/previews/provider-stream-idle-timeout.html`：
   - 明暗双主题并排；
   - **视图 A：`ProviderConfigCard`（设置 → 模型服务）before / after 对比**（含默认留空 `600（默认）`、已填 `0`、已填 `1800` 及校验报错红字内联态，验证输入框宽度 `w-28` 在中文占位下无截断）；
   - **视图 B：`ProviderDialog`（添加供应商弹窗，420px 宽）before / after 对比**（展示新增「流空闲超时（秒）」后的整窗高度与报错态）。
2. macOS 主机运行 `open .omo/previews/provider-stream-idle-timeout.html`，列出**定值清单**（输入框宽度、字号、说明文案、分隔线间距、错误色 token）请用户明确确认。**未获确认前不得写 Task 7 产品代码。**

---

### Task 7: 供应商配置卡与新建供应商弹窗 UI（按批准预览定值落实）

**Files:**
- Modify: `renderer/src/components/settings/ProviderSettings.tsx:10-20, 173-180, 244-262, 343-372`
- Modify: `renderer/src/components/settings/ProviderDialog.tsx:10-18, 34-52, 100-122, 177-186`
- Test (Modify):
  - `renderer/src/components/settings/ProviderSettings.test.tsx`
  - `renderer/src/components/settings/ProviderDialog.test.tsx`

**Interfaces:**
- Consumes: `renderer/src/lib/provider-timeout.ts`（Task 6）、已批准的 P1 预览定值清单
- Produces: 供应商配置卡与新建弹窗中的「流空闲超时（秒）」完整交互

- [ ] **Step 1: 编写失败测试（覆盖新建/存量/非法值/Review Focus #4 空白与防重）**

1. 在 `renderer/src/components/settings/ProviderSettings.test.tsx` 新增 `describe('ProviderSettings 流空闲超时（秒）')`：
   - 存量供应商 `streamIdleTimeoutSec: null`（及缺省 `undefined`）时输入框显示占位 `'600（默认）'`、值为 `''`；
   - 修改为 `'1800'` 后失焦 → `provider:update` 精确收到 `{ id: 'p1', streamIdleTimeoutSec: 1800 }`（不携带表单草稿字段）；
   - 修改为 `'0'` 失焦 → 收到 `{ id: 'p1', streamIdleTimeoutSec: 0 }`；
   - **Review Focus #4（纯空白清空 ≠ 0）**：已有值 `1800` 时输入 `'   '` 并失焦 → 收到 `{ id: 'p1', streamIdleTimeoutSec: null }`（绝不是 `0`）；输入 `' 900 '` → 收到 `900`；值未变失焦不发 IPC；
   - **Review Focus #4（Enter 触发失焦不重复提交）**：改值后按 Enter，仅发 1 次 `provider:update`；
   - 校验失败（主进程以 `STREAM_IDLE_TIMEOUT_ERROR_TEXT` reject）：输入框回滚库内原值，渲染 `role="alert"` 内联错误文案且不触发 `alert`；
   - 基础表单点击「保存」按钮不携带 `streamIdleTimeoutSec` 字段。
2. 在 `renderer/src/components/settings/ProviderDialog.test.tsx` 新增 `describe('ProviderDialog 流空闲超时（秒）')`：
   - 留空提交 → `provider:create` 带 `streamIdleTimeoutSec: null`；
   - 输入 `'   '`（纯空白）提交 → 带 `streamIdleTimeoutSec: null`；
   - 输入 `'0'` 或 `'1800'` 提交 → 分别带 `0` / `1800`；
   - 主进程以 `STREAM_IDLE_TIMEOUT_ERROR_TEXT` reject → 内联显示错误、不关闭弹窗、不触发 `alert`；重新打开弹窗重置草稿与错误态。

- [ ] **Step 2: 运行渲染层测试确认红灯**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/settings/ProviderSettings.test.tsx src/components/settings/ProviderDialog.test.tsx`
Expected: FAIL（找不到「流空闲超时（秒）」控件）

- [ ] **Step 3: 严格按批准的预览定值清单实现 `ProviderSettings.tsx` 与 `ProviderDialog.tsx`**

1. `ProviderSettings.tsx`（`ProviderConfigCard`）：
   - 新增状态 `streamIdleTimeoutRaw`（初值 `provider.streamIdleTimeoutSec == null ? '' : String(provider.streamIdleTimeoutSec)`）、`streamIdleTimeoutError`、`streamIdleTimeoutSaving` ref；
   - 新增 `saveStreamIdleTimeout`（与 `saveMaxConcurrency` 同构：并发守卫 → `toStreamIdleTimeoutInput` → 同值短路 → `updateProvider({ id: provider.id, streamIdleTimeoutSec: next })` → 失败回滚原值并按 `isStreamIdleTimeoutError` 分流内联/`alert`）；
   - 在底部独立区「并发上限」下方按预览定值渲染「流空闲超时（秒）」行（`aria-label="流空闲超时（秒）"`、`type="text"`、`inputMode="numeric"`、`placeholder={STREAM_IDLE_TIMEOUT_PLACEHOLDER}`、Enter 触发 `blur()`、错误以 `role="alert"` 内联渲染）。
2. `ProviderDialog.tsx`：
   - 新增状态 `streamIdleTimeoutRaw`、`streamIdleTimeoutError`（随 `open` effect 重置）；
   - `handleSubmit` 始终带 `streamIdleTimeoutSec: toStreamIdleTimeoutInput(streamIdleTimeoutRaw)`；
   - `catch (err)` 在 `isMaxConcurrencyError` 后追加 `if (isStreamIdleTimeoutError(err)) { setStreamIdleTimeoutError(STREAM_IDLE_TIMEOUT_ERROR_TEXT); return; }`；
   - 在表单内「并发上限」字段块下方按预览定值渲染「流空闲超时（秒）」字段块。

- [ ] **Step 4: 运行渲染层单测与 ESLint 确认全绿**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/settings/ProviderSettings.test.tsx src/components/settings/ProviderDialog.test.tsx && cd .. && npx pnpm@9.0.0 lint`
Expected: PASS（两测试文件全绿，全仓 lint 0 error / 0 warning）

- [ ] **Step 5: 提交**

```bash
git add renderer/src/components/settings/ProviderSettings.tsx renderer/src/components/settings/ProviderDialog.tsx renderer/src/components/settings/ProviderSettings.test.tsx renderer/src/components/settings/ProviderDialog.test.tsx
git commit -m "feat(ui): add stream idle timeout setting to provider card and creation dialog"
```

---

### Task 8: 文档同步、全量门禁、P1 真机截图验收与消费面矩阵 W5 回填

**Files:**
- Modify: `docs/specs/2026-10-31-execution-trust-package-design.md`（§3.2 就地加注，说明 120s 硬编码与不做配置项的裁定已被 2026-12-14 设计取代）
- Modify: `docs/specs/2026-12-14-provider-stream-idle-timeout-design.md`（更新状态为「已实施」并记录实施期任何修订）
- Modify: `AGENTS.md` / `CHANGELOG.md`（按仓库研发账本与架构要点同步，不动版本号）
- Modify (gitignored): `.omo/feature-matrices/2026-12-14-provider-stream-idle-timeout.md`（回填 W5 验收证据）

- [ ] **Step 1: 更新 `docs/specs/2026-10-31-execution-trust-package-design.md` §3.2 加注与 `CHANGELOG.md` / `AGENTS.md`**

1. 在 `2026-10-31-execution-trust-package-design.md` §3.2 顶部追加注记，指明默认阈值 600s 与按供应商可配置（含 0 禁用）以 `docs/specs/2026-12-14-provider-stream-idle-timeout-design.md` 为准；
2. 更新 `CHANGELOG.md` 未发布账本与 `AGENTS.md` 概述/关键文档索引；**不动三处 `package.json` 版本号**。

- [ ] **Step 2: 跑全量门禁（先重建 `electron/dist`，两 workspace 依次跑测，核查真实库隔离）**

1. 记录 `~/.momo-studio/state.db-wal`（若存在）的修改时间；
2. 依次运行：
   - `npx pnpm@9.0.0 typecheck`
   - `npx pnpm@9.0.0 lint`
   - `cd electron && npx pnpm@9.0.0 build`
   - `cd electron && node scripts/test.mjs`（记录总文件数与通过用例数，确认零红）
   - `cd renderer && npx pnpm@9.0.0 vitest run`（记录总文件数与通过用例数，确认零红）
3. 复核 `~/.momo-studio/state.db-wal` 修改时间未变。

- [ ] **Step 3: P1 事后定值核对与隔离真机验收**

1. 启动隔离 profile 真实 App（`momo-acceptance` 隔离方式，不碰真实库），打开「设置 → 模型服务」与「添加供应商」弹窗；
2. **定值清单逐项核对**（`getComputedStyle` 核验输入框宽度、字号、间距、明暗 token 色值）+ 明暗双主题截图，对照已批准预览确认无偏差；
3. 验收两条核心锚点：
   - **存量供应商场景**：升级后留空显示「600（默认）」，失焦改为 `0` / `900` 落库且刷新持久化；非法值 `10` 内联报错并回滚；
   - **builtin 智能体热生效场景**：绑定该供应商的内置智能体（如 Momo）在线状态下修改供应商超时后，验证 `reconfigureAllRunningMembers()` 触发，下一轮对话按新超时工作。
4. 将全部自动化测试名与真机截图证据回填至 `.omo/feature-matrices/2026-12-14-provider-stream-idle-timeout.md` W5。

- [ ] **Step 4: 文档提交与 AOCI 终态维护**

1. 提交文档变更（注意只 add 本特性相关文件，不动用户工作区无关文件）：
   ```bash
   git add docs/specs/2026-12-14-provider-stream-idle-timeout-design.md docs/plans/2026-12-14-provider-stream-idle-timeout.md docs/specs/2026-10-31-execution-trust-package-design.md CHANGELOG.md AGENTS.md
   git commit -m "docs: finalize provider stream idle timeout design, plan and changelog"
   ```
2. 全部受管理文件进入稳定终态后，按 `AGENTS.md` AOCI 规则调用一次 `aoci_maintain` 同步认知条目（如返回候选则完整提交）。
