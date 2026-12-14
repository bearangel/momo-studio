# 2026-12-14 模型供应商流空闲超时可配置设计

> 状态：**已实施**（2026-12-14，分支 `feat/provider-stream-idle-timeout`；实施期微调与预览定值见附录 A）
> 关联既有设计：`docs/specs/2026-10-31-execution-trust-package-design.md` §3.2（已就地加注，本设计取代其「120s 硬编码、不做设置项」裁定）、`docs/specs/2026-11-28-dispatch-provider-concurrency-design.md`（复用供应商级设置交互与契约先例）、`docs/specs/2026-12-02-warm-pool-config-generation-design.md`（复用池内配置代际热生效机制）
> 消费面矩阵：`.omo/feature-matrices/2026-12-14-provider-stream-idle-timeout.md`（W1–W5 已完成）
> 文中「用户裁定」= 用户在对话里明确决定的；「设计者裁定」= 设计者补齐的细节，用户可在评审时调整。

---

## 0. 一句话

把硬编码的 120 秒流空闲看门狗升级为**按模型供应商可配置**：默认从 120 秒抬高到 **600 秒（10 分钟）**，支持在「设置 → 模型服务」与「添加供应商」弹窗中按供应商自定义 **30–3600 秒**或设为 **0（不限制）**，改完经池内配置代际下一轮自动生效；同时解除底层 `undici` 的 `headersTimeout` 硬上限、让响应头阶段超时与所配值对齐且超时不再盲目重发 5 次、修复常驻子进程并发多回合的 15 分钟看门狗误杀，并顺手把回合内自动压缩的 IPC 超时从 10 秒放宽到 30 秒。

---

## 1. 背景与动机

### 1.1 触发场景

用户在 momo-studio 中测试使用大模型生产视频，监控到部分模型在生成超大回复或后台组装结果时，会在服务端静默等待较长时间（超过 2 分钟无 SSE 数据块下发），结果被系统硬编码的 **120 秒流空闲超时**直接判失败：

> `流空闲超时（120s 无数据，疑似连接中断）`

同时用户反馈此前已多次遇到会话自动压缩不生效，排查定位到回合内压缩 IPC 桥存在 10 秒硬编码超时门控。

### 1.2 现状核实（代码事实）

探查 `electron/src/main/agent/llm-provider.ts` 与运行链路，确认存在四处相互叠加的限制：

1. **流读循环看门狗硬编码 120 秒**：2026-09-26 为兼容深度推理模型，已在 `llmFetchAgent` 上特意关闭了 undici 的 `bodyTimeout: 0`（注释明写「深度推理模型思考静默可超 5 分钟，属正常流不是死流」）；但 2026-10-31（D2）为兜底两次 TCP 静默死连接（12–17 分钟），在 `chatStreamOpenAI` / `chatStreamAnthropic` 读循环内加了 `STREAM_IDLE_TIMEOUT_MS = 120_000`，且明确未做配置项。触发后抛 `StreamIdleTimeout`，不匹配 `STREAM_INTERRUPTED_RE`，直接终止回合。
2. **响应头阶段藏有第二道硬上限与盲目重试**：
   - `fetchWithRetry` 默认 `LLM_REQUEST_TIMEOUT_MS = 300_000`（5 分钟），若网关在发 HTTP 响应头之前长时间缓冲，只抬高 120 秒仍会在 5 分钟被掐断；
   - `llmFetchAgent` 构造时设了固定 `headersTimeout: 600_000`（10 分钟），即使用户配置超过 600 秒或设为不限制，也会在 10 分钟被 undici 暗杀；
   - `fetchWithRetry` 捕获超时触发的 `AbortError` 后未将其与瞬态网络错误区分，会按指数退避连续重试 5 次（最多 6 次提交同一大请求，既拖长时间又重复消耗 token）。
3. **常驻子进程并发多回合存在 15 分钟隐藏自杀**：`warm-pool.ts` 允许同一常驻 `runtime-entry.ts` 子进程通过 `borrowCount` 并发跑多个回合，但 `runtime-entry.ts` 的 `activeStandbyWatchdog`（`STANDBY_SUICIDE_MS = 15 * 60_000`）仅做无计数的布尔 `disarm()` / `arm()`——回合 A 进入 20 分钟慢流等待期间，同进程并发的短回合 B 结束调用 `sendTaskEndFlushed()` 会无条件重新 `arm()`，15 分钟后直接 `process.exit(0)` 误杀仍在等待的回合 A。
4. **回合内自动压缩 IPC 硬编码 10 秒超时**：`compaction-ipc.ts` 的 `COMPACTION_REQUEST_TIMEOUT_MS = 10_000` 固定 10 秒，慢模型在回合内触发自动压缩 / 溢出恢复时大概率超 10 秒失败。
5. **其余链路不误杀慢流**：派发链心跳由 `runTaskChatLoop` 独立定时器维护，对话周期硬超时自 2026-12-13 起在有在途链时自动顺延。

---

## 2. 目标 / 非目标 / 反目标

### 目标

- **G1 合理默认**：所有未单独配置的供应商（含升级前的存量供应商），流空闲超时默认从 120 秒提升至 **600 秒（10 分钟）**。
- **G2 按供应商可配且可关闭**：每个模型供应商可单独配置 `streamIdleTimeoutSec`——留空走默认 600 秒、`0` 表示不限制（禁用空闲与响应头自动超时）、`30–3600` 秒整数为自定义阈值。
- **G3 响应头与流读取统一口径**：所配阈值同时作用于「等待 HTTP 响应头」和「SSE 流连续无字节」两阶段；底层 undici `headersTimeout` 设为 `0`，不再存在绕过用户配置的隐蔽上限；响应头超时直接报类型化超时错误，不再盲目重发 5 次。
- **G4 改配置不停机**：在供应商配置卡修改超时后，复用现有 `provider:update → reconfigureAllRunningMembers()` 池内配置代际机制，正在跑的回合不受影响，下一轮起自动用新超时。
- **G5 覆盖主进程后台/命令调用并防死锁兜底（用户裁定）**：除可手动停止的 agent 主/子回合外，主进程里的手动 `/compact`、后台记忆提取与会话自动命名同样遵守供应商的有限自定义秒数（`30–3600`）；但因这三处调用没有前端取消入口（手动 `/compact` 期间还会锁定当前会话发送框），当供应商设为 `0`（不限制）时，这三处**强制回退 600 秒有限兜底**，仅可手动停止的 agent 对话/任务回合真正生效不限制。
- **G6 消除并发慢回合 15 分钟误杀（设计者裁定）**：常驻子进程的 `activeStandbyWatchdog` 改为按活跃回合引用计数，仅在活跃回合数归零时才重新 `arm()`，防止短回合收尾把并发慢回合在 15 分钟时杀掉。
- **G7 缓解回合内自动压缩 10 秒门控（用户裁定）**：将 `compaction-ipc.ts` 的 `COMPACTION_REQUEST_TIMEOUT_MS` 从 `10_000`（10 秒）调高至 `30_000`（30 秒）。

### 非目标

- **N1** 不做全局「会话设置」开关，也不做「全局 + 供应商」两级覆盖。
- **N2** 不做按单个模型（`provider_models` 行）或按单个会话/成员粒度的超时覆盖。
- **N3** 不改引导向导方案生成（`onboarding/plan-generator.ts`）的独立 60 秒限时，也不改「检查连接」（`testProviderConnection`）的短探测逻辑。
- **N4** 不将 `StreamIdleTimeout` 纳入 `runtime-entry.ts` 的 `STREAM_INTERRUPTED_RE` 自动重发（慢模型超长等待后整轮重发只会白烧 token 且再次超时）。
- **N5** 不将本机超时配置纳入 `momo-hub` 跨节点镜像快照（节点间网络与代理环境各自独立）。
- **N6** 不改 `LastActivity`（在途面板「活动 Xs 前」超过 30s 转警示色）的非破坏性提示逻辑。
- **N7** 不给手动 `/compact` 新增取消按钮与取消 IPC；也不改造 `compaction-ipc.ts` 的跨进程取消协议或按供应商动态同步 IPC 超时（本次只把常量 10s → 30s，完整压缩取消与动态对齐另行立项）。

### 反目标（做成了也算失败）

- **A1 用户设为 0 或 1800s 后，仍在 300s、600s 或 15 分钟被隐藏超时暗杀**：`LLM_REQUEST_TIMEOUT_MS`、undici `headersTimeout` 或 `activeStandbyWatchdog` 并发误杀任一漏修即触发。
- **A2 设为 0 后用户点「停止」失效**：禁用看门狗绝不能影响 `AbortSignal` 手动中断（建连阶段与 SSE 读循环阶段均须即时响应 `signal`）。
- **A3 设为 0 后手动 `/compact` 遇到死连接导致会话输入框永久锁死**：无取消入口的主进程调用不得透传 `0`。
- **A4 响应头超时后自动重发 5 次**：重复向慢模型/视频生成接口提交大请求、成倍消耗费用。
- **A5 修改供应商其他字段（名称/Base URL/默认模型，含镜像同步）意外清空或覆盖已配超时**。
- **A6 破坏既有的默认配置 wire 契约**：`streamIdleTimeoutSec` 为 `null`（默认）时，不得破坏现有测试对 `createLLMProvider` 第三参的既有形状断言。

---

## 3. 方案取舍

### 3.1 策略取舍（用户裁定：保留看门狗 + 抬高默认 + 开放可配含 0 关闭）

- 否决「完全取消自动判死，只靠手动停止」：后台子 agent 与无人值守定时任务在遇到真 TCP 静默死连接时会永久挂死占名额（注册表心跳只测进程存活，测不到死 socket）。
- 否决「只改大硬编码常量、不做配置」：不同模型与中转网关的缓冲时长差异巨大，硬编码上限早晚再次撞墙。

### 3.2 配置落点取舍（用户裁定：方案一）

| 维度 | 方案一：按模型供应商配置（已选） | 方案二：全局「会话设置」 | 方案三：全局 + 供应商两级 |
|---|---|---|---|
| 落点 | `model_providers.stream_idle_timeout_sec` + 供应商配置卡 / 新建弹窗 | `GlobalSettings`（`kv_store` JSON）+ 会话设置表单 | 两处各配一份 |
| 粒度适配 | 慢网关/视频供应商单设高值或 0，日常快速供应商保持 10 分钟兜底 | 一刀切，为单个慢供应商关掉超时会让全部快速供应商失去死连接保护 | 最灵活 |
| 热生效基建 | 复用 `provider:update → reconfigureAllRunningMembers()` | 需给 `settings:updateGlobal` 补接全员重配置 | 同方案一 + 二 |
| 复杂度 | 中（1 次单列迁移，完全对标 `maxConcurrency`） | 低（零迁移） | 高（两处入口 + 优先级理解成本） |

### 3.3 评审补充裁定

1. **无取消入口的主进程调用在 `0` 时保留 600s 兜底（用户裁定）**：避免为了 `0` 语义把 `/compact` 取消链路与输入框交互改造拉入本次范围，同时彻底杜绝输入框永久锁死。
2. **回合内自动压缩 IPC 超时先调高至 30s（用户裁定）**：零协议改动立即缓解 10s 门控导致的自动压缩不生效；跨进程取消与动态对齐另行立项（已知限制：若主进程压缩耗时超过 30s，子进程会报超时，但主进程既有调用会在有限上限内自然收口）。
3. **常驻子进程看门狗改引用计数（设计者裁定）**：改动极小（约 15 行 + 1 个并发单测），直接封堵多回合并发时 15 分钟误杀并发慢回合的漏洞，是履行反目标 A1 的必要拼图。

---

## 4. 数据模型与校验契约

### 4.1 数据库迁移（`096_model_providers_stream_idle_timeout.ts`）

- 在 `electron/src/main/storage/migrations/` 新增 `096_model_providers_stream_idle_timeout.ts` 并在 `index.ts` 注册（对标 `088_model_providers_max_concurrency.ts`）：
  ```sql
  ALTER TABLE model_providers ADD COLUMN stream_idle_timeout_sec INTEGER NULL;
  ```
- **列语义**：
  - `NULL`：未显式设置，运行期按默认 **600 秒（600,000 ms）** 生效。存量行自动落 `NULL`，升级即无痛从 120s 抬升至 600s，无需数据回填。
  - `0`：明确禁用可中断对话/任务回合的自动空闲与响应头超时（不限制）。
  - `30–3600`（整数）：自定义超时秒数（含两端边界 30 与 3600）。

### 4.2 校验与解析单点（`electron/src/main/agent/provider-crud.ts`）

- 常量与类型：
  - `DEFAULT_STREAM_IDLE_TIMEOUT_SEC = 600`
  - `MIN_STREAM_IDLE_TIMEOUT_SEC = 30`
  - `MAX_STREAM_IDLE_TIMEOUT_SEC = 3600`
  - 错误文案单源：`流空闲超时须为 0（不限制）或 30–3600 的整数（秒）`
- **`parseStreamIdleTimeoutSec(raw: unknown): number | null`**（写入口唯一校验点）：
  - `raw === null` → 返回 `null`
  - `typeof raw === 'number' && Number.isInteger(raw) && (raw === 0 || (raw >= 30 && raw <= 3600))` → 返回 `raw`
  - 其余任何值（`NaN`、小数、负数、`1–29`、`>3600`、非数字）→ 抛出 `new Error('流空闲超时须为 0（不限制）或 30–3600 的整数（秒）')`，拒绝落库。
- **双读侧安全解析（设计者裁定，显式分离可中断与不可中断语义）**：
  - **`resolveStreamIdleTimeoutMsOverride(sec: number | null | undefined): number | undefined`**（供可手动停止的 agent 对话/任务回合使用）：
    - `sec === 0` → 返回 `0`（显式关闭）
    - `typeof sec === 'number' && Number.isInteger(sec) && sec >= 30 && sec <= 3600` → 返回 `sec * 1000`
    - 其余（`null` / `undefined` / 数据库越界脏值）→ 返回 `undefined`，交由 `llm-provider.ts` 回落到 `STREAM_IDLE_TIMEOUT_MS`（`600_000`）。
  - **`resolveBoundedStreamIdleTimeoutMsOverride(sec: number | null | undefined): number | undefined`**（供无取消入口的主进程后台/命令调用使用：`/compact`、记忆提取、会话自动命名）：
    - `typeof sec === 'number' && Number.isInteger(sec) && sec >= 30 && sec <= 3600` → 返回 `sec * 1000`
    - 其余（含 `0` / `null` / `undefined` / 脏值）→ 返回 `undefined`（回落默认 600s 有限兜底，满足 A3）。
  - 理由：保持「默认走常量、覆盖才显式透传」，既保证单源默认值，又确保未设超时的供应商保持既有 `createLLMProvider` 第三参形态（满足 A6）。
- **CRUD 三态语义**（与 `maxConcurrency` 逐条对称）：
  - `ModelProviderRow` 增加 `stream_idle_timeout_sec: number | null`；`ModelProvider` 增加 `streamIdleTimeoutSec: number | null`；`rowToProvider` 映射 `row.stream_idle_timeout_sec ?? null`。
  - `createProvider`：可选 `streamIdleTimeoutSec?: number | null`，缺省视为 `null`，过 `parseStreamIdleTimeoutSec` 后写入 `INSERT`。
  - `updateProvider`：可选 `streamIdleTimeoutSec?: number | null`——`undefined` 沿用 `existing.streamIdleTimeoutSec`（确保改名/改 URL/镜像更新不动超时）；`null` 或数字过 `parseStreamIdleTimeoutSec` 后写入 `UPDATE`。

---

## 5. 运行时与 LLM 传输层设计

### 5.1 跨进程透传链路（`AGENT_CONFIG` 契约）

遵循 `momo-boundary-rules`：主进程单点解析，子进程只消费不重复判别，新字段可选向后兼容旧载荷。

1. `electron/src/main/agent/runtime-config.ts`：
   - `AgentRuntimeOpts` 与 `RuntimeConfig` 新增可选字段 `streamIdleTimeoutMs?: number`（`0` = 不限制；正整数 = 自定义毫秒数；`undefined` = 未覆盖，走 `llm-provider.ts` 默认 600s）。
   - `parseConfig`：仅当 `typeof r.streamIdleTimeoutMs === 'number' && Number.isFinite(r.streamIdleTimeoutMs) && r.streamIdleTimeoutMs >= 0` 时透传，缺省/非法一律回退 `undefined`。
2. `electron/src/main/agent/spawn-helpers.ts`：
   - `buildSpawnOpts` 读已查到的 `provider`，经 `resolveStreamIdleTimeoutMsOverride(provider.streamIdleTimeoutSec)` 得出 `streamIdleTimeoutMs`；仅在非 `undefined` 时挂到返回值（`runtime-spawner.ts` 经 `...runtimeConfig` 自动序列化进 `AGENT_CONFIG`）。
3. `electron/src/main/agent/runtime-entry.ts`：
   - `runChatLoop` 构造 `llmOpts` 时追加 `...(config.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: config.streamIdleTimeoutMs } : {})`，透传给 `createLLMProvider`。
4. **热生效**：`provider-ipc.ts` 的 `provider:update` 已无条件调用 `reconfigureAllRunningMembers()`，通过 `buildMemberRuntimeOpts → buildSpawnOpts → scopeConfigs.set → pool.reconfigure()` 使在线成员下一轮即切换至新超时，正在运行的回合不被中断。

### 5.2 主进程其他 LLM 调用点与压缩 IPC

- `electron/src/main/memory/extraction.ts`（`resolveSessionLlm`，同时服务记忆提取与手动/自动压缩）：
  `const streamIdleTimeoutMs = resolveBoundedStreamIdleTimeoutMsOverride(provider.streamIdleTimeoutSec);`
  传给 `createLLMProvider` 第三参：`{ forceStreaming: true, ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}) }`。
  - 行为：供应商为 `null` 或 `0` → 走默认 600s（且不附带多余键，兼容既有 `{ forceStreaming: true }` 测试锁）；供应商为 `30–3600` → 按所配秒数生效。
- `electron/src/main/im/session-naming.ts`（`generateLlmTitle`）：同上，使用 `resolveBoundedStreamIdleTimeoutMsOverride`。
- `electron/src/main/onboarding/plan-generator.ts`：保持现有 `{ thinking, forceStreaming: true }` 与独立 60s `AbortController`，不透传供应商超时（见 N3）。
- `electron/src/main/agent/compaction-ipc.ts`：`COMPACTION_REQUEST_TIMEOUT_MS` 从 `10_000` 调整为 `30_000`（30s），其余协议与接口不变（见 G7 / N7）。

### 5.3 `electron/src/main/agent/llm-provider.ts` 传输层语义

1. **默认常量提升**：
   - `export const STREAM_IDLE_TIMEOUT_MS = 600_000;`（由 `120_000` 提至 600s，与 `DEFAULT_STREAM_IDLE_TIMEOUT_SEC` 一致）。
   - `LLM_REQUEST_TIMEOUT_MS` 同步对齐至 `STREAM_IDLE_TIMEOUT_MS`（`600_000`），避免未传参调用时响应头早于流看门狗超时。
2. **undici 底层超时去暗杀**：
   - `const llmFetchAgent = new UndiciAgent({ bodyTimeout: 0, headersTimeout: 0 });`（取消原 `headersTimeout: 600_000` 固定天花板，统一由 `fetchWithRetry` 单点执法）。
3. **`createLLMProvider` 选项解析**：
   - `opts` 新增 `streamIdleTimeoutMs?: number`。
   - 统一归一化函数 `resolveEffectiveStreamTimeoutMs(raw: number | undefined): number`：
     - `raw === 0` → `0`（明确禁用）
     - `typeof raw === 'number' && Number.isFinite(raw) && raw > 0` → `raw`
     - 其余（`undefined` / 负数 / `NaN` / `Infinity`）→ `STREAM_IDLE_TIMEOUT_MS`（`600_000`）
   - `OpenAIProvider` 与 `AnthropicProvider` 持有该解析值，向下透传到 `chat()`、`chatStreamOpenAI()`、`chatStreamAnthropic()`。
4. **`fetchWithRetry`（建连 + 响应头阶段）**：
   - `timeoutMs` 透传 `effectiveTimeoutMs`：
     - 当 `timeoutMs === 0` 时：**不创建** `timeoutCtrl` 与 `setTimeout`，仅把 `callerSignal`（如有）传给 `fetch`——用户点停止仍即时生效，永不因响应头耗时自动中断。
     - 当 `timeoutMs > 0` 时：保持 `AbortSignal.any([callerSignal, timeoutCtrl.signal])`，收到 HTTP 响应头后 `clearTimeout(timer)`。
   - **超时不再重试**（关键修复）：在 `catch (err)` 中，判断调用方中断优先（`callerSignal?.aborted` → 原样抛 `AbortError`）；若非调用方中断且 `timeoutCtrl?.signal.aborted`，**立即跳出重试循环并抛出类型化错误**：
     - `err.name = 'StreamIdleTimeout'`
     - `err.message = \`响应超时（\${Math.round(timeoutMs / 1000)}s 未收到服务响应，疑似等待过久或连接中断；可在「设置 → 模型服务」调整该供应商的流空闲超时）\``
   - 其余真实网络异常（`ECONNREFUSED`、DNS 失败等）与可重试 HTTP 状态码（429/500/502/503）的指数退避带抖动重试逻辑保持不变。
5. **SSE 读循环看门狗（`chatStreamOpenAI` / `chatStreamAnthropic`）**：
   - 当 `effectiveTimeoutMs === 0` 时：不挂空闲看门狗（不建 `setTimeout`），读循环仅执行 `Promise.race([reader.read(), abortPromise])`；用户中止随时立即生效。
   - 当 `effectiveTimeoutMs > 0` 时：沿用 `createIdleWatchdog(effectiveTimeoutMs)`，每次 `reader.read()` 返回即 `idle.reset()`（SSE keep-alive ping 同样重置），`finally` 必 `idle.dispose()`。
   - 触发错误保持 `err.name = 'StreamIdleTimeout'`，文案更新为：
     `流空闲超时（${Math.round(timeoutMs / 1000)}s 无数据，疑似连接中断；可在「设置 → 模型服务」调整该供应商的流空闲超时）`
     （保留「流空闲超时」前缀以兼容既有日志识别与测试语义，并直接指引用户调参入口）。

### 5.4 常驻子进程 `StandbyWatchdog` 并发引用计数（`electron/src/main/agent/runtime-entry.ts`）

- 引入模块级活跃回合计数器 `activeTaskTurnCount`（初值 `0`；`__setActiveStandbyWatchdogForTest` 切换/重置看门狗时同步归零以防单测串态）。
- `runTaskChatLoop` 入口：`activeTaskTurnCount += 1; activeStandbyWatchdog?.disarm();`。
- `runTaskChatLoop` 外层包 `try { ... } finally { activeTaskTurnCount = Math.max(0, activeTaskTurnCount - 1); if (activeTaskTurnCount === 0) activeStandbyWatchdog?.arm(); }`，并移除 `sendTaskEndFlushed` 里的无条件 `activeStandbyWatchdog?.arm()`。
- **不变量**：只要当前常驻子进程仍有 ≥1 个回合在跑（含 20 分钟+ 慢流等待），`activeStandbyWatchdog` 绝不会被其他并发回合的结束提前重装；全部并发回合收尾归零后，立即重新武装 15 分钟孤儿自杀兜底，保持原有单回合与孤儿退出语义不变。

---

## 6. IPC 与渲染层界面设计

### 6.1 IPC 类型与 Store（跨 workspace 成对修改）

- `renderer/src/ipc/types.d.ts`：
  - `ModelProvider` 新增 `streamIdleTimeoutSec?: number | null;`（与 `lastVerifiedAt` 同款可选声明：主进程恒返回 `number | null`，既保类型安全又免改无关测试夹具）。
  - `ipc.provider.create` 与 `ipc.provider.update` 入参各新增 `streamIdleTimeoutSec?: number | null;`。
- `renderer/src/stores/provider.store.ts`：
  - `createProvider` 与 `updateProvider` 入参类型同步新增 `streamIdleTimeoutSec?: number | null;`。

### 6.2 纯转换与错误识别模块（`renderer/src/lib/provider-timeout.ts`）

完全镜像 `renderer/src/lib/provider-concurrency.ts` 模式，主进程单一校验源、渲染层不做范围拦截（用 `type="text" inputMode="numeric"`，防止浏览器原生校验拦截导致看不到中文错误提示）：

- `STREAM_IDLE_TIMEOUT_ERROR_TEXT = '流空闲超时须为 0（不限制）或 30–3600 的整数（秒）'`（与主进程逐字一致，由跨端契约锁测试钉死）
- `STREAM_IDLE_TIMEOUT_PLACEHOLDER = '600（默认）'`
- `toStreamIdleTimeoutInput(raw: string): number | null`（trim 后空串 → `null`，否则 `Number(trimmed)`）
- `isStreamIdleTimeoutError(err: unknown): boolean`（检查错误消息包含 `STREAM_IDLE_TIMEOUT_ERROR_TEXT`）

### 6.3 界面落点与交互（P1 静态预览门禁）

两处改动（涉及两组件且新增区块导致高度变化，按 `momo-ui-preview-rules` 定级为 **P1**——进入 renderer 实现前须先产出 `.omo/previews/provider-stream-idle-timeout.html` 明暗双主题静态预览并获用户确认）：

1. **`renderer/src/components/settings/ProviderSettings.tsx`（`ProviderConfigCard`）**：
   - 紧接「并发上限」行下方，独立于 `<form>`（点击「保存」按钮不提交它，编辑基础字段不影响它的草稿）：
     - 标题：`流空闲超时（秒）`
     - 说明：`模型响应允许的最长静默等待时长（含响应头与流中断）。0 = 对话回合不限制，留空 = 600`
     - 右侧输入框：`Input`（`aria-label="流空闲超时（秒）"`、`type="text"`、`inputMode="numeric"`、`placeholder="600（默认）"`，宽度待预览定值确认——候选 `w-28` 确保 7 字占位无截断）
     - 交互：失焦即存、按 Enter 触发失焦；值未变不发 IPC；只发送 `{ id: provider.id, streamIdleTimeoutSec: next }`；校验失败时输入框回滚至库内值，行下方显示内联 `role="alert"` 错误文案；其他保存异常仍走 `alert`。
2. **`renderer/src/components/settings/ProviderDialog.tsx`**：
   - 在表单内「并发上限」字段块下方新增同结构字段块（预设表单与自定义表单共用）：
     - label：`流空闲超时（秒）`
     - 说明同上
     - `placeholder="600（默认）"`，随提交一并发送 `streamIdleTimeoutSec: toStreamIdleTimeoutInput(streamIdleTimeoutRaw)`（留空送 `null`）
     - 校验错误命中 `isStreamIdleTimeoutError(err)` 时内联显示在字段下方、不关闭弹窗；弹窗重新打开时重置草稿与错误态。

---

## 7. 验证与测试策略

1. **主进程单元测试（electron）**：
   - 迁移 096 测试：升级后 `model_providers` 存在 `stream_idle_timeout_sec` 列，存量行读出 `null`。
   - `provider-crud` 测试：`parseStreamIdleTimeoutSec` 边界（`null`、`0`、`30`、`3600` 合法；`-1`、`1`、`29`、`3601`、`30.5`、`NaN` 拒绝）；`createProvider` / `updateProvider` 三态（`undefined` 保原值、`null` 清空、合法数字落库）；`resolveStreamIdleTimeoutMsOverride` 与 `resolveBoundedStreamIdleTimeoutMsOverride` 对 `0` / 有限值 / `null` / 越界脏值的区别验证。
   - 跨端文案契约锁（`electron/tests/agent/provider-stream-idle-timeout-contract.test.ts`）：`parseStreamIdleTimeoutSec` 抛出文案与 `renderer/src/lib/provider-timeout.ts` 的 `STREAM_IDLE_TIMEOUT_ERROR_TEXT` 精确 `toBe` 一致。
   - `llm-provider` 测试（OpenAI + Anthropic 双协议）：
     - 未传 `streamIdleTimeoutMs` → 默认 600s 触发 `StreamIdleTimeout`（更新既有 120s 用例断言与注释），120s/300s 均不误杀；
     - 传入自定义值（如 `30_000` / `900_000`）→ 按自定义值触发，错误文案含对应秒数与设置提示；
     - 传入 `0` → 推进超长虚拟时间（如 1 小时）不触发超时，用户 `AbortController.abort()` 立即抛 `AbortError`；
     - 响应头阶段超时：`fetch` 永不返回时按所配 `streamIdleTimeoutMs` 触发 `StreamIdleTimeout` 且**仅调用 `fetch` 1 次（零重试）**；`streamIdleTimeoutMs = 0` 时 `fetch` 永不超时且可被 `callerSignal` 中断；
     - `llmFetchAgent` 契约锁同步覆盖 `headersTimeout = 0`。
   - 运行时与后台调用点测试：
     - `buildSpawnOpts` → `parseConfig` → `runChatLoop` → `createLLMProvider` 端到端透传自定义值、`0` 与 `null`（缺省保旧 wire 形态）；
     - `memory/extraction.ts`（`resolveSessionLlm`）与 `im/session-naming.ts` 在供应商有有限自定义值时透传，为 `null` 或 `0` 时保持 `{ forceStreaming: true }`（走 600s 兜底）；
     - `onboarding/plan-generator.ts` 不受供应商自定义超时影响（独立 60s 不变）；
     - `provider:update` 改 `streamIdleTimeoutSec` 触发 `reconfigureAllRunningMembers()`（池内换芯下一轮生效）；
     - `runtime-residency.test.ts` 新增并发回合看门狗回归锁：回合 A 挂起期间回合 B 结束不重装看门狗、超阈值不退出，待回合 A 同样结束后才武装并在超阈值后自杀退出；
     - `compaction/ipc-bridge.test.ts` 验证 `COMPACTION_REQUEST_TIMEOUT_MS === 30_000` 且按 30s 超时。
2. **渲染层单元测试（renderer）**：
   - `ProviderSettings.test.tsx`：存量供应商 `null` 显示占位「600（默认）」；修改失焦只送 `{ id, streamIdleTimeoutSec }`；设为 `0` / 清空送 `null`；非法值（如 `10`、`4000`、`abc`）回滚原值并显示内联错误；基础表单点击「保存」不携带 `streamIdleTimeoutSec`。
   - `ProviderDialog.test.tsx`：留空提交带 `streamIdleTimeoutSec: null`；填 `0` / `1800` 正确提交；非法值内联报错不关窗；重开弹窗重置状态。
3. **P1 静态预览与真机验收**：
   - 预览定值确认 → 实施后跑双 workspace `typecheck`、`lint`、全量测试（按仓库纪律两 workspace 依次跑，先重建 `electron/dist`）→ 按预览定值清单与真机截图核验设置页与弹窗，并做存量供应商 + builtin 成员热生效验证，回填消费面矩阵 W5。
4. **文档同步**：
   - 实施完成后在 `docs/specs/2026-10-31-execution-trust-package-design.md` §3.2 就地加注，说明 120s 硬编码与不做配置项的裁定已被本设计取代。

---

## 8. 已知限制与后续项

- **回合内自动压缩 IPC 超时与取消**：本次先将 `COMPACTION_REQUEST_TIMEOUT_MS` 从 10s 放宽至 30s 缓解误超时；若某慢模型压缩耗时超过 30s，子进程仍会报超时（主进程压缩请求受限于 600s 或供应商有限秒数不会永久挂起，但子进程超时不会主动取消主进程请求，迟到完成仍可能写回 `session_compactions`）。跨进程取消协议与按供应商动态对齐作为后续独立事项处理。
- **手动 `/compact` 无取消按钮**：已通过 G5 约束（供应商为 `0` 时强制 600s 兜底）杜绝输入框永久锁死；如需执行中手动取消，另行立项。

---

## 9. 留给实施者决定的细节

以下细节可在实施计划或编码阶段按仓库惯例自行定夺，无需回问：

- 预览阶段确定 `ProviderSettings` / `ProviderDialog` 输入框的精确宽度（`w-24` vs `w-28`）与两行失焦字段间的间距（共用一个 `border-t` 容器内纵向排列 vs 各自 `border-t`）。
- `DEFAULT_STREAM_IDLE_TIMEOUT_SEC` 与 `STREAM_IDLE_TIMEOUT_MS` 的单源组织方式（可由 `llm-provider.ts` 或无依赖常量定义导出，避免引入模块循环依赖）。
- 已有 `llm-provider.test.ts` 中 120s 看门狗用例的升级写法（改为默认 600s 断言并补充自定义阈值与 0 禁用用例）。

---

## 附录 A：实施期修订与预览定值（2026-12-14）

- **单源常量零新增依赖边（预检裁定 R1）**：`provider-crud.ts` 直接定义并导出 `DEFAULT_STREAM_IDLE_TIMEOUT_SEC = 600`，不反向 import `llm-provider.ts`（避免把 `undici` 引入 `spawn-helpers` 的 CRUD 叶子依赖链）；跨模块一致性由 `electron/tests/agent/provider-stream-idle-timeout-contract.test.ts` 精确锁定（`provider-crud.DEFAULT_STREAM_IDLE_TIMEOUT_SEC === llm-provider.DEFAULT_STREAM_IDLE_TIMEOUT_SEC`、`STREAM_IDLE_TIMEOUT_MS === DEFAULT * 1000`、`STREAM_IDLE_TIMEOUT_PLACEHOLDER === "${DEFAULT}（默认）"`）。
- **流式 AbortSignal 监听清理加固（Task 2）**：将原 `buildAbortPromise` 升级为带 `dispose()` 且预挂 `.catch(() => {})` 的 `createAbortWatcher`，在 OpenAI / Anthropic 两条流式路径 `finally` 中同步移除 `abort` 监听并清计时器，避免长连接复跑泄漏监听器。
- **P1 预览定值确认（T1–T9，用户 2026-12-14 批准）**：无头 Chrome 实测占位 `'600（默认）'` 在 `13px` 下宽 `76.44px`，`w-24` 内容区 `70px` 会截断末尾括号，因此新增「流空闲超时（秒）」输入框定值 `w-28`（`112px`，内容区 `86px`），存量「并发上限」保持 `w-24` 不动；配置卡两行各自独立 `border-t border-subtle pt-3`，弹窗维持 `420px` 宽。真机隔离实例实测全部 T1–T9 定值、明暗双主题截图、DB 持久化与空白归 `NULL` 均通过。
