# 后台 LLM 调用改用流式传输（内网网关兼容）设计

日期：2026-12-10
状态：待批准
上游问题：会话自动标题与 `/compact` 在内网模型上报「请求内容不合法、请重试」

## 1. 背景与根因

代码里只有 4 个地方走非流式 `llm.chat()`（`electron/src/main/agent/llm-provider.ts`）：

| 调用点 | 文件 | 用户可见性 |
|---|---|---|
| 会话自动标题 | `im/session-naming.ts` | 失败静默，标题回退为「新会话 · 日期」 |
| `/compact` 摘要 | `compaction/service.ts`（经 `memory/extraction.ts` 的 `resolveSessionLlm` 取模型） | 命令直接报错 |
| 记忆提取 | `memory/extraction.ts` | 失败只写日志 |
| onboarding 方案生成 | `onboarding/plan-generator.ts` | 走到 AI 生成时直接报错 |

主聊天全部走 `chatStream()`，请求体带 `stream: true`。非流式 `chat()` 的请求体**不带 `stream` 字段**。

内网 WorkBuddy/CodeBuddy 系网关对非流式请求返回：

```
HTTP 400
{"code":11101,"msg":"Non-stream chat request is currently not supported",
 "displayMsg":{"en":"Invalid request. Please retry","zh":"请求内容不合法，请重试"}}
```

- 该网关真正的「内容安全策略拦截」是另一个码 `11140`，与当前错误文案不同。
- 因此这不是会话内容触发风控，而是传输形态不兼容：内网网关只接受 SSE 流式请求；外部官方 API 同时支持非流式，所以只在用户内网环境复现。
- 该网关还有一条同源约束：`messages` 首条必须是 `system`，否则回 `11128 first message is not system`。标题 / 记忆提取 / onboarding 已经是 system 在前；**压缩目前只有一条 user 消息**，流式修好后会撞 11128，需要一并拆成 system + user。

待用户环境确认（不属于本设计的实现范围，但验收前应核）：对同一 baseUrl 直接发非流式 curl 应得 `11101`；主进程日志里「记忆提取失败」的 error 应带同样报文。

## 2. 目标 / 非目标

### 目标

1. 上述 4 个后台调用在内网网关上可用（请求体 `stream: true`）。
2. 压缩请求满足「首条消息是 system」。
3. 外部供应商的既有行为不变：只有显式打开新选项的 4 个调用点走流式聚合，其余 `chat()` 调用保持原样。
4. 带回回归锁：provider 级锁请求体 `stream: true` 与聚合结果；压缩 prompt 级锁首条 system。

### 非目标

- 不引入按供应商的「仅支持流式」配置项（方案 B）。
- 不做「先非流式、收到 11101 再降级流式」的自适应重试（方案 C）。
- 不改主聊天链路、不改 `/compact` 的消息窗口 / 尾部保留 / `covered_until` 语义、不改摘要模板文案。
- 不处理压缩 IPC 的 10 秒超时（`compaction-ipc.ts`，既有行为）。

## 3. 方案与裁定

用户 2026-12-10 选定 **A**。

- **A（选定）**：`createLLMProvider` 增加可选 `forceStreaming`；为 true 时 `chat()` 内部改用 `chatStream()` 并把 SSE 增量聚合为一次性 `LLMResponse`。3 个 provider 创建点打开该选项（覆盖 4 个功能）。压缩 prompt 改为 `[system, user]` 两条消息。
- **B（排除）**：供应商级「仅流式」开关。多一个用户配置面，且问题本质是后台调用形态，不是供应商能力缺失。
- **C（排除）**：非流式失败后按错误码降级流式。每次失败多打一次请求，依赖错误码/文案枚举，业界已多次证明脆弱。

## 4. 详细设计

### 4.1 provider：`forceStreaming`

`createLLMProvider(model, apiKey, opts?)` 的 `opts` 增加：

```ts
opts?: {
  thinking?: ThinkingRequest;
  maxTokens?: number;
  maxTokensParam?: 'max_tokens' | 'max_completion_tokens';
  /** 为 true 时 chat() 走流式传输（SSE）并把增量聚合为一次性响应 */
  forceStreaming?: boolean;
}
```

`OpenAIProvider` / `AnthropicProvider` 各持有该布尔值。`chat()` 首行：

```ts
async chat(messages, tools, signal) {
  if (this.forceStreaming) {
    return collectStream(this.chatStream(messages, tools, signal ?? new AbortController().signal));
  }
  // ……既有非流式实现原样保留
}
```

聚合函数（模块内私有）：

```ts
async function collectStream(stream: AsyncIterable<StreamDelta>): Promise<LLMResponse> {
  let content = '';
  const toolCalls: LLMToolCall[] = [];
  let finishReason: 'stop' | 'tool_use' = 'stop';
  let usage: LLMUsage | undefined;
  for await (const d of stream) {
    if (d.type === 'text') content += d.content;
    else if (d.type === 'tool_use') toolCalls.push(d.toolCall);
    else if (d.type === 'done') { finishReason = d.finishReason; usage = d.usage; }
    // thinking delta 丢弃：与非流式 chat 的返回形状一致
  }
  return { content, toolCalls, finishReason, ...(usage ? { usage } : {}) };
}
```

行为差异（可接受）：
- 错误文案从 `OpenAI API 错误 400: <body>` 变为 `buildStreamErrorMessage` 的「主文案 + ||details|| + HTTP 状态与响应体」——排障信息不丢，用户看到的更可读。
- Anthropic 流式默认 `max_tokens` 是 16384，非流式是 4096。后台调用与主聊天使用同一模型，主聊天本身就是 16384；对能用主聊天的模型无新增约束。
- 429/5xx 重试仍在建连阶段生效（`fetchWithRetry`），与非流式路径一致。

### 4.2 三个 provider 创建点

| 创建点 | 改动 | 覆盖功能 |
|---|---|---|
| `im/session-naming.ts` `generateLlmTitle` | `createLLMProvider(..., { forceStreaming: true })` | 自动标题 |
| `memory/extraction.ts` `resolveSessionLlm` | 同上 | 记忆提取 + `/compact`（CompactionService 复用此链） |
| `onboarding/plan-generator.ts` | `{ thinking, forceStreaming: true }` | onboarding 方案生成 |

调用方仍调用 `llm.chat(...)`——聚合是 provider 的实现细节，不改 `LLMProvider` 接口。

### 4.3 压缩 prompt：system + user

`compaction/prompt.ts` 的 `buildCompactionPrompt(input): string` 改为 `buildCompactionMessages(input): LLMMessage[]`：

- **system**：
  - `你是结构化对话摘要助手。`
  - 五节模板骨架（`SECTION_SKELETON`）
  - 写作规则（`RULES_BLOCK`）
  - 有 prior 时的三句合并指令（`PRIOR_MERGE_INSTRUCTIONS`）
- **user**：
  - 有 prior 时：`<prior-summary>…</prior-summary>`
  - `请基于以下对话生成结构化摘要。` + `<conversation>…</conversation>`

固定文案逐字保留（模板 / 规则 / 合并指令），只改变消息角色与位置。`compaction/service.ts` 改为 `llm.chat(buildCompactionMessages({...}))`。

旧 spec `docs/specs/2026-09-09-compaction-overhaul-design.md` §4.1 的单字符串签名 `buildCompactionPrompt` 由本设计取代；实施时在新设计注明即可，不回改历史 spec 正文。

### 4.4 消费面枚举（W1）

机械锚：`grep -rn "\.chat\(" electron/src` → 4 个调用点，全部在本设计范围内；`createLLMProvider` 的 3 个后台创建点全部打开 `forceStreaming`。

本次改动不新增资源类型 / 功能入口 / 状态语义，也不改任何界面展示：
- 资源目录、选择器、`/` 命令入口、各编辑器：无改动（压缩命令本身的行为与返回文案不变）。
- 新建 / 存量 / builtin 生命周期：无新增对象；存量会话的标题与压缩行为只在传输形态上变化。
- 因此 `.omo/feature-matrices/` 的展示面矩阵不适用；消费面清单以上表为准。

## 5. 影响文件

- `electron/src/main/agent/llm-provider.ts`（新选项 + 聚合）
- `electron/src/main/im/session-naming.ts`（provider 选项）
- `electron/src/main/memory/extraction.ts`（provider 选项）
- `electron/src/main/onboarding/plan-generator.ts`（provider 选项）
- `electron/src/main/compaction/prompt.ts`（改为 messages）
- `electron/src/main/compaction/service.ts`（调用 messages）
- 测试：
  - 新增 `electron/tests/agent/llm-provider-force-streaming.test.ts`
  - `electron/tests/compaction/prompt.test.ts`
  - `electron/tests/compaction/service.test.ts`
  - `electron/tests/im/session-naming.test.ts`（断言 createLLMProvider 第三参）
  - `electron/tests/memory/extraction.test.ts`（同上）
  - `electron/tests/onboarding/plan-generator.test.ts`（同上）

## 6. 测试计划（回归锁）

1. **provider 锁**：`forceStreaming: true` 时 `chat()` 发出的请求体 `stream === true`；SSE 文本增量被拼成完整 `content`；`done` 的 `finishReason` / `usage` 透传；未开选项时请求体仍不带 `stream`（既有测试已覆盖，另加一条守卫）。
2. **压缩 prompt 锁**：`buildCompactionMessages` 返回两条消息，`messages[0].role === 'system'`；模板 / 规则 / 合并指令在 system；`<conversation>` / `<prior-summary>` 在 user。
3. **调用点锁**：session-naming、extraction（含 `/compact` 复用链）、onboarding 三处 `createLLMProvider` 断言带 `forceStreaming: true`。
4. **失败路径**：流式返回空文本时 `generateCompaction` 仍抛「压缩摘要生成为空，请重试」；标题仍回退稳定名。
5. 类型检查、lint、相关目录单测；全量门禁按计划执行。

## 7. 风险与已知限制

- 若某个供应商只支持非流式、不支持 SSE，4 个后台功能会在该供应商上失败。主聊天本身已经强制流式，实际可用的 agent 模型都支持流式；onboarding 理论上可能选中一个未用于聊天的非流式端点，作为已知限制记录，不在本期加降级。
- 压缩 IPC 10 秒超时未改；长摘要 + 慢模型仍可能超时（与本次问题无关）。
- Anthropic 流式默认 `max_tokens` 高于非流式（见 §4.1），对支持主聊天的模型无影响。
- 内网网关的 11128 首条 system 规则以「压缩拆 system + user」覆盖；若该网关还有别的请求形状要求（如 typed content blocks），本期不做猜测性适配，按实际错误再开跟进。

## 8. 验收

自动化回归锁（2026-12-10 实施）：

- `electron/tests/agent/llm-provider-force-streaming.test.ts`（4 例）：`forceStreaming` 请求体 `stream: true`；OpenAI / Anthropic 增量聚合；未开选项时保持非流式；已中断 signal 以 `AbortError` 退出。
- `electron/tests/compaction/prompt.test.ts`（17 例）：恒返回 `[system, user]`；五节模板 / 规则 / 合并指令在 system；`<conversation>` / `<prior-summary>` 在 user。
- `electron/tests/compaction/service.test.ts`（11 例）：服务把两条消息送入 LLM；空摘要 / 无模型 / 异常 / 截断路径不变。
- `electron/tests/im/session-naming.test.ts`、`tests/memory/extraction.test.ts`、`tests/onboarding/plan-generator.test.ts`：`createLLMProvider` 断言带 `forceStreaming: true`。
- `typecheck` / `lint` 通过；相关目录（im / memory / onboarding / compaction）492 例全绿。

内网环境（用户侧）：
  - 新会话首轮后标题被 LLM 命名替换（不再回退为「新会话 · 日期」）。
  - `/compact` 成功并产出 CompactNotice。
  - 主进程日志不再出现「记忆提取失败」的 11101。
  - onboarding 的 AI 生成可用（如走到该路径）。
- 外部供应商回归：标题、/compact 与改动前行为一致。

## 9. 决策记录

- U1（2026-12-10）：用户选择方案 A。
- D1：聚合放在 provider 内部、以 `forceStreaming` 选项打开；不新增 `LLMProvider` 方法、不新增调用侧 helper——保持调用方 `chat()` 语义，测试 mock 面最小。
- D2：压缩 prompt 拆 `system + user`；固定文案逐字保留。
- D3：只改 3 个后台 provider 创建点；主聊天与其余 `chat()` 调用不动。
