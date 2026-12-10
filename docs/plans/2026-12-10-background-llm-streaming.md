# 后台 LLM 调用改用流式传输实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让会话标题、记忆提取、压缩、onboarding 方案生成四个后台 LLM 调用在内网「仅流式」网关上可用，同时保持外部供应商与主聊天链路行为不变。

**Architecture:** `createLLMProvider` 增加 `forceStreaming` 选项；为 true 时 provider 的 `chat()` 内部走 `chatStream()` 并把 SSE 增量聚合为一次性 `LLMResponse`。三个后台 provider 创建点打开该选项（覆盖四个功能）。压缩 prompt 从单字符串改为 `[system, user]`，满足网关「首条消息必须是 system」约束。

**Tech Stack:** Electron 主进程（CommonJS + TypeScript strict）、vitest（`electron/scripts/test.mjs`，Electron ABI）、undici fetch。

**Spec:** `docs/specs/2026-12-10-background-llm-streaming-design.md`

## Global Constraints

- Node 24（`nvm use 24`）；electron 测试一律 `cd electron && node scripts/test.mjs <文件>`，不用裸 vitest / node。
- TypeScript strict：禁止 `any` / `@ts-ignore` / `as any`。
- 源码注释、文档、commit 说明用中文；代码标识符英文。
- Conventional Commits；本修复不动版本号。
- 不改变主聊天链路、`/compact` 窗口与游标语义、摘要模板固定文案。
- 回归锁必须走真实 provider 的 fetch 边界（不 mock 业务逻辑）。

## Review Focus

1. `forceStreaming: true` 时 wire 请求体必须带 `stream: true`，`false` 时保持原样（不带 `stream`）。
2. SSE 文本增量按序拼接、空 delta 安全；`finishReason` 与 `usage` 从 `done` 透传。
3. 压缩请求首条消息必须是 `system`（内网网关 11128 规则）。
4. onboarding 的 60s AbortSignal 在流式路径仍能真中断。
5. 未打开选项的 `chat()` 调用（既有 provider 测试覆盖的请求形状/重试）零变化。

---

### Task 1: Provider `forceStreaming` + 流式聚合

**Files:**
- Modify: `electron/src/main/agent/llm-provider.ts`（`createLLMProvider` opts、两个 Provider 类、模块内 `collectStream`）
- Create: `electron/tests/agent/llm-provider-force-streaming.test.ts`

**Interfaces:**
- Produces: `createLLMProvider(model, apiKey, opts?: { thinking?; maxTokens?; maxTokensParam?; forceStreaming?: boolean })`
- Produces: `OpenAIProvider` / `AnthropicProvider` 的 `chat()` 在 `forceStreaming: true` 时返回聚合后的 `LLMResponse`。

- [ ] **Step 1: 写失败测试**

新建 `electron/tests/agent/llm-provider-force-streaming.test.ts`：
- mock 全局 fetch，返回 SSE（`content-type: text/event-stream`），捕获请求体。
- 用例 1（OpenAI）：`createLLMProvider({provider:'openai', model:'m'}, 'k', { forceStreaming: true }).chat([...])`
  - 断言 `JSON.parse(init.body).stream === true`；
  - SSE 两个 `delta.content` 文本 + 末尾 `data: [DONE]` → 返回 `content` 为拼接结果；
  - 末包 `finish_reason: 'stop'` + `usage` → `finishReason` / `usage` 透传。
- 用例 2（Anthropic）：同选项下断言请求体 `stream === true`，SSE `text_delta` 聚合。
- 用例 3（守卫）：不传 `forceStreaming` 时请求体不带 `stream`（既有非流式路径）。
- 用例 4（abort）：传入已 abort 的 signal → `chat()` 以 `AbortError` reject。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/llm-provider-force-streaming.test.ts`
Expected: FAIL（`forceStreaming` 未生效 / 请求体无 `stream`）。

- [ ] **Step 3: 实现**

`llm-provider.ts`：
- `createLLMProvider` 的 opts 类型加 `forceStreaming?: boolean`，传给两个 Provider 构造函数。
- 新增模块内函数：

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
  }
  return { content, toolCalls, finishReason, ...(usage ? { usage } : {}) };
}
```

- `OpenAIProvider.chat()` / `AnthropicProvider.chat()` 首行：
  `if (this.forceStreaming) return collectStream(this.chatStream(messages, tools, signal ?? new AbortController().signal));`
- 其余非流式实现逐字不动。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/llm-provider-force-streaming.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/llm-provider.ts electron/tests/agent/llm-provider-force-streaming.test.ts
git commit -m "feat: LLM provider 支持 forceStreaming 流式聚合"
```

---

### Task 2: 压缩 prompt 拆 system + user

**Files:**
- Modify: `electron/src/main/compaction/prompt.ts`（`buildCompactionPrompt` → `buildCompactionMessages`）
- Modify: `electron/src/main/compaction/service.ts:18,94-97`（改用 messages）
- Modify: `electron/tests/compaction/prompt.test.ts`
- Modify: `electron/tests/compaction/service.test.ts`

**Interfaces:**
- Produces: `buildCompactionMessages(input: { conversation: string; previousSummary?: string }): LLMMessage[]`，恒返回 `[system, user]` 两条。
- Consumes: `LLMMessage`（`electron/src/main/agent/llm-provider.ts`）。

- [ ] **Step 1: 改失败测试（prompt）**

`prompt.test.ts` 全部改用 `buildCompactionMessages`：
- 断言 `messages.length === 2`、`messages[0].role === 'system'`、`messages[1].role === 'user'`。
- 原有关键内容断言保留，按角色落位：
  - system 含五节模板、terse 规则、「保留精确标识符」规则、「勿提及摘要过程本身」、prior 三句合并指令；
  - user 含 `<conversation>` / `</conversation>` 与对话原文；有 prior 时含 `<prior-summary>`。
- 五节顺序断言改为对 system 内容做。

- [ ] **Step 2: 改失败测试（service）**

`service.test.ts`：
- `buildPromptMock` 改为返回 `[{ role:'system', content:'SYS' }, { role:'user', content:`PROMPT[...]` }]`。
- ① 断言 `chatMock` 收到 2 条消息、`[0].role==='system'`、`[1].role==='user'`。
- ④ 断言 mock 收到 `previousSummary`、`messages[1].content` 含 prior 标记。
- ⑤ 不变。

- [ ] **Step 3: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/compaction/prompt.test.ts tests/compaction/service.test.ts`
Expected: FAIL（`buildCompactionMessages` 不存在 / 仍单条消息）。

- [ ] **Step 4: 实现**

`prompt.ts`：
- `buildCompactionMessages(input)` 组装：
  - system：`你是结构化对话摘要助手。` + 五节模板 + 写作规则 +（有 prior 时）三句合并指令。
  - user：（有 prior 时）`<prior-summary>…</prior-summary>` + `请基于以下对话生成结构化摘要。` + `<conversation>…</conversation>`。
- 固定文案（`SECTION_SKELETON` / `RULES_BLOCK` / `PRIOR_MERGE_INSTRUCTIONS`）逐字保留。
- 删除 `buildCompactionPrompt`（无其他生产调用方）。

`service.ts`：
- import 改 `buildCompactionMessages`；
- `const messages = buildCompactionMessages({...}); const res = await llm.chat(messages);`

- [ ] **Step 5: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/compaction/prompt.test.ts tests/compaction/service.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/compaction electron/tests/compaction
git commit -m "fix: 压缩摘要请求拆 system 与 user，满足首条 system 约束"
```

---

### Task 3: 三个 provider 创建点打开 forceStreaming

**Files:**
- Modify: `electron/src/main/im/session-naming.ts:138-141`
- Modify: `electron/src/main/memory/extraction.ts:263-266`
- Modify: `electron/src/main/onboarding/plan-generator.ts:134-138`
- Modify: `electron/tests/im/session-naming.test.ts:303-306`
- Modify: `electron/tests/memory/extraction.test.ts:219-222`
- Modify: `electron/tests/onboarding/plan-generator.test.ts:236-243`

**Interfaces:**
- Consumes: `createLLMProvider` 的 `forceStreaming` 选项（Task 1）。

- [ ] **Step 1: 改测试断言（先红）**

三处 `expect(createLLMProviderMock).toHaveBeenCalledWith(...)` 的第三参补 `{ forceStreaming: true }`（onboarding 为 `{ thinking: ..., forceStreaming: true }`，与实现后的实参同形）。跑测试应因第三参不匹配而失败。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/im/session-naming.test.ts tests/memory/extraction.test.ts tests/onboarding/plan-generator.test.ts`
Expected: FAIL（缺少 `forceStreaming`）。

- [ ] **Step 3: 实现**

- `session-naming.ts`：`createLLMProvider(..., apiKey, { forceStreaming: true })`。
- `extraction.ts` `resolveSessionLlm`：同上（标题外的提取与压缩都走这里）。
- `plan-generator.ts`：`createLLMProvider(..., { thinking, forceStreaming: true })`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/im/session-naming.test.ts tests/memory/extraction.test.ts tests/onboarding/plan-generator.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/im/session-naming.ts electron/src/main/memory/extraction.ts electron/src/main/onboarding/plan-generator.ts electron/tests/im/session-naming.test.ts electron/tests/memory/extraction.test.ts electron/tests/onboarding/plan-generator.test.ts
git commit -m "fix: 后台 LLM 调用改用流式传输（内网网关 11101）"
```

---

### Task 4: 门禁与真实产物

- [ ] **Step 1: 类型检查**

Run: `npx pnpm@9.0.0 typecheck`
Expected: 退出码 0。

- [ ] **Step 2: Lint**

Run: `npx pnpm@9.0.0 lint`
Expected: 退出码 0。

- [ ] **Step 3: 相关套件 + 全量 electron**

Run:
`cd electron && node scripts/test.mjs tests/agent tests/compaction tests/im tests/memory tests/onboarding`
然后 `cd electron && node scripts/test.mjs`
Expected: 全绿；若出现与本改动无关的计时/沙箱偶红，单跑复验并在回报中写明。

- [ ] **Step 4: 回填验收**

把 Task 1–3 的测试名写进设计文档 §8（或回报里），并说明内网环境待用户实测。

- [ ] **Step 5: 提交**

```bash
git add docs/specs/2026-12-10-background-llm-streaming-design.md
git commit -m "docs: 回填后台 LLM 流式改造验收"
```
