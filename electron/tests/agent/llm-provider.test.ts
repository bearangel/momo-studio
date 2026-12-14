// electron/tests/agent/llm-provider.test.ts
//
// llm-provider 单元测试：mock 全局 fetch，覆盖
//   1. OpenAI provider 请求格式（URL / Authorization / body.model）
//   2. Anthropic provider 请求格式（URL / x-api-key / system 顶层字段）
//   3. API 错误时抛出含状态码的异常

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createLLMProvider,
  toWireToolName,
  DEFAULT_STREAM_IDLE_TIMEOUT_SEC,
  STREAM_IDLE_TIMEOUT_MS,
} from '../../src/main/agent/llm-provider';
import { resolveMaxTokensParam } from '../../src/main/llm/model-catalog';

// Mock 全局 fetch
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => {
  mockFetch.mockReset();
});

describe('llm-provider 工具名 wire 编解码（冒号工具名 400 修复）', () => {
  // 用户实测：团队会话 leader 的 dispatch:<slug> 工具名含冒号，OpenAI 兼容网关
  // （智谱）按 ^[a-zA-Z0-9_-]+$ 校验 tools[].function.name → 整请求 400。
  // 契约：内部名保持 dispatch:<slug>（runtime/UI/存储零改动），provider 层
  // 出站消毒（非法字符→下划线）、入站回映（wire 名→内部名）。

  const COLON_TOOLS = [
    { name: 'dispatch:coder', description: '调度子 agent', inputSchema: { type: 'object' } },
    { name: 'dispatch_bg:writer', description: '后台派发', inputSchema: { type: 'object' } },
    { name: 'read_file', description: '读文件', inputSchema: { type: 'object' } },
  ];

  it('OpenAI chat：请求 tools 名消毒（dispatch:coder → dispatch_coder）；响应 tool_call 名回映', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: '',
            tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'dispatch_coder', arguments: '{"task":"干活"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      }),
    });
    const provider = createLLMProvider({ provider: 'openai', model: 'glm-5.3' }, 'k');
    const result = await provider.chat([{ role: 'user', content: '派活' }], COLON_TOOLS);

    const body = JSON.parse((mockFetch.mock.calls[0]![1] as { body: string }).body);
    const names = (body.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    expect(names).toEqual(['dispatch_coder', 'dispatch_bg_writer', 'read_file']);
    expect(result.toolCalls[0]!.name).toBe('dispatch:coder');
  });

  it('OpenAI chat：assistant 历史 toolCalls 回放同样消毒（对话续轮请求体合法）', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    });
    const provider = createLLMProvider({ provider: 'openai', model: 'glm-5.3' }, 'k');
    await provider.chat(
      [
        { role: 'user', content: '派活' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'dispatch:coder', arguments: { task: 'x' } }] },
        { role: 'tool', content: '结果', toolCallId: 'tc1' },
        { role: 'user', content: '继续' },
      ],
      COLON_TOOLS,
    );
    const body = JSON.parse((mockFetch.mock.calls[0]![1] as { body: string }).body);
    const echo = body.messages[1].tool_calls[0].function.name;
    expect(echo).toBe('dispatch_coder');
  });

  it('Anthropic chat：tools 名消毒 + tool_use 名回映', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        content: [{ type: 'tool_use', id: 'tu1', name: 'dispatch_bg_writer', input: { task: '写' } }],
        stop_reason: 'tool_use',
      }),
    });
    const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-x' }, 'k');
    const result = await provider.chat([{ role: 'user', content: '后台派' }], COLON_TOOLS);

    const body = JSON.parse((mockFetch.mock.calls[0]![1] as { body: string }).body);
    const names = (body.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toEqual(['dispatch_coder', 'dispatch_bg_writer', 'read_file']);
    expect(result.toolCalls[0]!.name).toBe('dispatch_bg:writer');
  });

  it('OpenAI 流式：请求消毒 + 累积 tool_use 回映', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc1","function":{"name":"dispatch_coder","arguments":""}}]}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"task\":\"y\"}"}}]}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      'data: [DONE]',
    ].join('\n\n');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: { get: () => 'text/event-stream' },
      body: { getReader: () => new StringReader(sse) },
    });
    const provider = createLLMProvider({ provider: 'openai', model: 'glm-5.3' }, 'k');
    const deltas: Array<{ type: string; toolCall?: { name: string } }> = [];
    for await (const d of provider.chatStream([{ role: 'user', content: '派' }], COLON_TOOLS, new AbortController().signal)) {
      deltas.push(d as { type: string; toolCall?: { name: string } });
    }
    const body = JSON.parse((mockFetch.mock.calls[0]![1] as { body: string }).body);
    const names = (body.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    expect(names).toEqual(['dispatch_coder', 'dispatch_bg_writer', 'read_file']);
    const tu = deltas.find((d) => d.type === 'tool_use');
    expect(tu?.toolCall?.name).toBe('dispatch:coder');
  });

  it('回归锁：带连字符 slug 的 dispatch 工具名只有冒号被替换（dispatch:e2e-flow-member → dispatch_e2e-flow-member），响应回映不变', async () => {
    // 消毒正则 /[^a-zA-Z0-9_-]/g 的保留集合含连字符（字符类末尾的 `-` 是字面
    // 连字符）——slug 里的 `-` 原样出站，只有冒号变下划线。e2e 场景 16 的剧本
    // 按同一条规则推导线上工具名（hub-distribution.spec.ts），本用例是该规则的
    // 可执行锁。
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: '',
            tool_calls: [{ id: 'tc-hyphen', type: 'function', function: { name: 'dispatch_e2e-flow-member', arguments: '{"task":"干活"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      }),
    });
    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'k');
    const result = await provider.chat([{ role: 'user', content: '派活' }], [
      { name: 'dispatch:e2e-flow-member', description: '调度子 agent', inputSchema: { type: 'object' } },
    ]);

    const body = JSON.parse((mockFetch.mock.calls[0]![1] as { body: string }).body);
    const names = (body.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    expect(names).toEqual(['dispatch_e2e-flow-member']);
    // 响应 wire 名 → 内部名回映不变（runtime 匹配 dispatch:e2e-flow-member）
    expect(result.toolCalls[0]!.name).toBe('dispatch:e2e-flow-member');
  });

  it('回归锁：wire 合法名（read_file 等）出站字节不变', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    });
    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'k');
    await provider.chat([{ role: 'user', content: 'hi' }], [
      { name: 'read_file', description: 'd', inputSchema: { type: 'object' } },
      { name: 'bash_exec-1', description: 'd', inputSchema: { type: 'object' } },
    ]);
    const body = JSON.parse((mockFetch.mock.calls[0]![1] as { body: string }).body);
    expect(body.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(['read_file', 'bash_exec-1']);
  });

  it('W1：toWireToolName 消毒规则单源——mcp:ms-qa:query → mcp_ms-qa_query（连字符保留），合法名原样返回', () => {
    // 真机验收 D2：R15 的拒绝分支与 ToolNameCodec 共用这一份消毒规则反查服务器名，
    // 不得各写一套（连字符保留与上方 dispatch:e2e-flow-member 回归锁同一条规则）
    expect(toWireToolName('mcp:ms-qa:query')).toBe('mcp_ms-qa_query');
    expect(toWireToolName('read_file')).toBe('read_file');
    expect(toWireToolName('bash_exec-1')).toBe('bash_exec-1');
    expect(toWireToolName('dispatch:e2e-flow-member')).toBe('dispatch_e2e-flow-member');
  });

  it('W2：工具不在本回合 tools 面时——历史 toolCalls 按同规则消毒出站，模型回调线协议名则原样透传', async () => {
    // 真机验收 D2 的前半条链（B9e 的 provider 桩跳过的那两步）：历史回放走
    // encode 的表外兜底（mcp:ms-qa:query → mcp_ms-qa_query，连字符保留）；模型
    // 凭历史调用消毒后的线协议名，decode 查不到映射原样透传——运行时拿到的
    // 就是线协议名（R15 拒绝分支的线协议名解析建立在这两步之上）。
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: '',
            tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'mcp_ms-qa_query', arguments: '{}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      }),
    });
    const provider = createLLMProvider({ provider: 'openai', model: 'glm-5.3' }, 'k');
    const result = await provider.chat(
      [
        { role: 'user', content: 'x' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c0', name: 'mcp:ms-qa:query', arguments: {} }] },
        { role: 'tool', content: 'ok', toolCallId: 'c0' },
        { role: 'user', content: '再查一次' },
      ],
      // 本回合 tools 面只有 read_file——mcp:ms-qa:query 不在映射表里
      [{ name: 'read_file', description: 'd', inputSchema: {} }],
    );

    const body = JSON.parse((mockFetch.mock.calls[0]![1] as { body: string }).body);
    expect(body.messages[1].tool_calls[0].function.name).toBe('mcp_ms-qa_query'); // encode 表外兜底
    expect(result.toolCalls[0]!.name).toBe('mcp_ms-qa_query'); // decode 未知名透传
  });

  it('W3：流式路径未知名原样透传——tools 面没有的线协议名照常产出 tool_use（OpenAI 流式）', async () => {
    // W2 锁的是非流式 chat() 的 decode；流式调用点的 decode 必须同样不丢弃、
    // 不改写未知名（整分支评审核出的缺口：只变异流式调用点时 W2 与 B9e 仍绿）。
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc1","function":{"name":"mcp_ms-qa_query","arguments":""}}]}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      'data: [DONE]',
    ].join('\n\n');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: { get: () => 'text/event-stream' },
      body: { getReader: () => new StringReader(sse) },
    });
    const provider = createLLMProvider({ provider: 'openai', model: 'glm-5.3' }, 'k');
    const deltas: Array<{ type: string; toolCall?: { name: string } }> = [];
    for await (const d of provider.chatStream(
      [{ role: 'user', content: 'x' }],
      [{ name: 'read_file', description: 'd', inputSchema: {} }], // 本回合 tools 面没有 mcp:ms-qa:query
      new AbortController().signal,
    )) {
      deltas.push(d as { type: string; toolCall?: { name: string } });
    }
    const tu = deltas.find((d) => d.type === 'tool_use');
    expect(tu).toBeDefined();
    expect(tu?.toolCall?.name).toBe('mcp_ms-qa_query'); // 未知名透传：没被丢弃、也没被改写
  });

  it('W3 Anthropic 流式：content_block 的 tool_use 未知名同样不改写', async () => {
    const events = [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'mcp_ms-qa_query', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_stop' },
    ];
    const sse = events.map((e) => `event: message\ndata: ${JSON.stringify(e)}\n\n`).join('');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: { get: () => 'text/event-stream' },
      body: { getReader: () => new StringReader(sse) },
    });
    const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-x' }, 'k');
    const deltas: Array<{ type: string; toolCall?: { name: string } }> = [];
    for await (const d of provider.chatStream(
      [{ role: 'user', content: 'x' }],
      [{ name: 'read_file', description: 'd', inputSchema: {} }],
      new AbortController().signal,
    )) {
      deltas.push(d as { type: string; toolCall?: { name: string } });
    }
    const tu = deltas.find((d) => d.type === 'tool_use');
    expect(tu).toBeDefined();
    expect(tu?.toolCall?.name).toBe('mcp_ms-qa_query');
  });
});

/**
 * 测试用 SSE reader：把整段字符串一次性交出（覆盖流式解析的最小 Reader 形状）。
 * 放在文件尾（仅本 describe 消费，避免与既有 fetch mock 文件头 helper 命名冲突）。
 */
class StringReader {
  private done = false;
  constructor(private readonly s: string) {}
  read(): Promise<{ done: boolean; value?: Uint8Array }> {
    if (this.done) return Promise.resolve({ done: true });
    this.done = true;
    return Promise.resolve({ done: false, value: new TextEncoder().encode(this.s) });
  }
  cancel(): Promise<void> {
    return Promise.resolve();
  }
}

describe('llm-provider', () => {
  it('OpenAI provider 发送正确请求', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        choices: [{
          message: { content: '你好', tool_calls: undefined },
          finish_reason: 'stop',
        }],
      }),
    });

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'test-key');
    const result = await provider.chat([
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '你好' },
    ]);

    expect(result.content).toBe('你好');
    expect(result.toolCalls).toEqual([]);
    expect(result.finishReason).toBe('stop');

    // 验证 fetch 被正确调用
    const call = mockFetch.mock.calls[0]!;
    expect(call[0]).toBe('https://api.openai.com/v1/chat/completions');
    const opts = call[1] as { headers: Record<string, string>; body: string };
    expect(opts.headers.Authorization).toBe('Bearer test-key');
    const body = JSON.parse(opts.body);
    expect(body.model).toBe('gpt-4o');
  });

  it('Anthropic provider 发送正确请求', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        content: [{ type: 'text', text: 'Hello!' }],
        stop_reason: 'end_turn',
      }),
    });

    const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-3-5-sonnet' }, 'ant-key');
    const result = await provider.chat([
      { role: 'system', content: 'Be helpful' },
      { role: 'user', content: 'Hi' },
    ]);

    expect(result.content).toBe('Hello!');
    const call = mockFetch.mock.calls[0]!;
    expect(call[0]).toBe('https://api.anthropic.com/v1/messages');
    const opts = call[1] as { headers: Record<string, string>; body: string };
    expect(opts.headers['x-api-key']).toBe('ant-key');
    const body = JSON.parse(opts.body);
    expect(body.system).toBe('Be helpful');
  });

  it('API 错误时抛出异常', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401, text: async () => 'Unauthorized' });
    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'bad-key');
    await expect(provider.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow('401');
  });

  it('chatStream 网络层失败时错误消息包含 URL 与 cause（2.0.0 主机验收：裸 "fetch failed" 不可诊断）', async () => {
    // 仿真 undici 网络层 TypeError：消息只有 "fetch failed"，真实原因在 cause。
    // 2026-09-08 重试语义适配：网络异常进入指数退避——持续失败 + fake timers
    // 推进全部退避（1+2+4+8+16=31s）后耗尽，最终错误仍须带 URL 与 cause。
    vi.useFakeTimers();
    try {
      const netErr = new TypeError('fetch failed');
      netErr.cause = new Error('connect ECONNREFUSED 127.0.0.1:9');
      mockFetch.mockRejectedValue(netErr);

      const provider = createLLMProvider(
        { provider: 'openai', model: 'gpt-4o', baseUrl: 'http://127.0.0.1:9/v1' },
        'test-key',
      );
      const stream = provider.chatStream(
        [{ role: 'user', content: 'hi' }],
        undefined,
        new AbortController().signal,
      );

      let caught: Error | null = null;
      const p = (async () => {
        try {
          for await (const _delta of stream) { void _delta; }
        } catch (err) {
          caught = err as Error;
        }
      })();
      await vi.advanceTimersByTimeAsync(35_000);
      await p;

      expect(caught).not.toBeNull();
      expect(caught!.message).toContain('http://127.0.0.1:9/v1/chat/completions');
      expect(caught!.message).toContain('ECONNREFUSED 127.0.0.1:9');
      expect(mockFetch).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('chatStream abort 时 AbortError 原样上抛（不被连接错误包装吞掉中断语义）', async () => {
    const abortErr = new DOMException('This operation was aborted', 'AbortError');
    mockFetch.mockRejectedValueOnce(abortErr);

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'test-key');
    const stream = provider.chatStream(
      [{ role: 'user', content: 'hi' }],
      undefined,
      new AbortController().signal,
    );

    let caught: Error | null = null;
    try {
      for await (const _delta of stream) { void _delta; }
    } catch (err) {
      caught = err as Error;
    }

    expect(caught).toBe(abortErr);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// P0-3（结果完整性，spec 2026-09-24 §6）：maxTokens 透传为请求体 max_tokens
// 来源 = model-catalog outputTokens（0=未知不透传）。
// ══════════════════════════════════════════════════════════════════════════

describe('llm-provider maxTokens 透传（P0-3）', () => {
  /** OpenAI 非流式应答夹具 */
  const openAiOk = {
    ok: true,
    json: async () => ({
      choices: [{ message: { content: 'ok', tool_calls: undefined }, finish_reason: 'stop' }],
    }),
  };
  /** Anthropic 非流式应答夹具 */
  const anthropicOk = {
    ok: true,
    json: async () => ({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
  };

  function sentBody(): Record<string, unknown> {
    const call = mockFetch.mock.calls[0]!;
    return JSON.parse((call[1] as { body: string }).body) as Record<string, unknown>;
  }

  it('OpenAI：配置 maxTokens → 非流式请求体携带 max_tokens', async () => {
    mockFetch.mockResolvedValueOnce(openAiOk);
    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'k', { maxTokens: 8192 });
    await provider.chat([{ role: 'user', content: 'hi' }]);
    expect(sentBody().max_tokens).toBe(8192);
  });

  it('OpenAI：未配置 → 请求体不携带 max_tokens（沿用模型默认）', async () => {
    mockFetch.mockResolvedValueOnce(openAiOk);
    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'k');
    await provider.chat([{ role: 'user', content: 'hi' }]);
    expect('max_tokens' in sentBody()).toBe(false);
  });

  it('OpenAI：配置 maxTokens → 流式请求体同样携带（非 SSE 降级路径即可断言）', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: { get: (): string => 'application/json' },
      json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
    });
    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'k', { maxTokens: 4096 });
    const stream = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, new AbortController().signal);
    for await (const _d of stream) { void _d; }
    expect(sentBody().max_tokens).toBe(4096);
  });

  it('Anthropic：配置 maxTokens → 非流式请求体 max_tokens = 配置值（替换硬编码 4096）', async () => {
    mockFetch.mockResolvedValueOnce(anthropicOk);
    const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-3-5-sonnet' }, 'k', { maxTokens: 12000 });
    await provider.chat([{ role: 'user', content: 'hi' }]);
    expect(sentBody().max_tokens).toBe(12000);
  });

  it('Anthropic：未配置 → 回退内置缺省 4096（必填参数语义不变）', async () => {
    mockFetch.mockResolvedValueOnce(anthropicOk);
    const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-3-5-sonnet' }, 'k');
    await provider.chat([{ role: 'user', content: 'hi' }]);
    expect(sentBody().max_tokens).toBe(4096);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// B1（安全 review 2026-09-24）：OpenAI 官方 reasoning 模型（gpt-5/o 系）
// 硬拒 max_tokens（400）——maxTokensParam 分流 max_completion_tokens。
// 判别函数 resolveMaxTokensParam 的目录单测同置于此（纯函数，无 DB）。
// ══════════════════════════════════════════════════════════════════════════

describe('llm-provider maxTokensParam 分流（B1）', () => {
  const openAiOk = {
    ok: true,
    json: async () => ({
      choices: [{ message: { content: 'ok', tool_calls: undefined }, finish_reason: 'stop' }],
    }),
  };

  function sentBody(): Record<string, unknown> {
    const call = mockFetch.mock.calls[0]!;
    return JSON.parse((call[1] as { body: string }).body) as Record<string, unknown>;
  }

  it('OpenAI：maxTokensParam=max_completion_tokens → 非流式请求体用该键且无 max_tokens', async () => {
    mockFetch.mockResolvedValueOnce(openAiOk);
    const provider = createLLMProvider(
      { provider: 'openai', model: 'gpt-5' },
      'k',
      { maxTokens: 128000, maxTokensParam: 'max_completion_tokens' },
    );
    await provider.chat([{ role: 'user', content: 'hi' }]);
    const body = sentBody();
    expect(body.max_completion_tokens).toBe(128000);
    expect('max_tokens' in body).toBe(false);
  });

  it('OpenAI：maxTokensParam=max_completion_tokens → 流式请求体同样分流', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: { get: (): string => 'application/json' },
      json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
    });
    const provider = createLLMProvider(
      { provider: 'openai', model: 'o3' },
      'k',
      { maxTokens: 100000, maxTokensParam: 'max_completion_tokens' },
    );
    const stream = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, new AbortController().signal);
    for await (const _d of stream) { void _d; }
    const body = sentBody();
    expect(body.max_completion_tokens).toBe(100000);
    expect('max_tokens' in body).toBe(false);
  });

  it('Anthropic：maxTokensParam 被忽略（该方言恒 max_tokens）', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
    });
    const provider = createLLMProvider(
      { provider: 'anthropic', model: 'claude-sonnet-4' },
      'k',
      { maxTokens: 8192, maxTokensParam: 'max_completion_tokens' },
    );
    await provider.chat([{ role: 'user', content: 'hi' }]);
    expect(sentBody().max_tokens).toBe(8192);
  });
});

describe('resolveMaxTokensParam 目录单测（B1 判别矩阵）', () => {
  it.each([
    ['openai', 'gpt-5', undefined, 'max_completion_tokens'],
    ['openai', 'gpt-5.2-mini', undefined, 'max_completion_tokens'],
    ['openai', 'o1', undefined, 'max_completion_tokens'],
    ['openai', 'o4-mini', undefined, 'max_completion_tokens'],
    ['openai', 'gpt-5', 'https://proxy.example.com/v1', 'max_tokens'],
    ['openai', 'o3', 'https://api.bigmodel.cn/paas/v4', 'max_tokens'],
    // 第三方 OpenAI 兼容模型（kind 同为 effort，但名称不命中官方前缀）
    ['openai', 'glm-5.2', undefined, 'max_tokens'],
    ['openai', 'deepseek-v4', undefined, 'max_tokens'],
    // 官方非 reasoning 模型
    ['openai', 'gpt-4o', undefined, 'max_tokens'],
    ['openai', 'gpt-4.1-mini', undefined, 'max_tokens'],
    // Anthropic 方言不受影响
    ['anthropic', 'claude-sonnet-4', undefined, 'max_tokens'],
  ] as Array<[string, string, string | undefined, string]>)(
    '(%s, %s, baseUrl=%s) → %s',
    (platform, modelId, baseUrl, expected) => {
      expect(resolveMaxTokensParam(platform, modelId, baseUrl)).toBe(expected);
    },
  );
});

// ══════════════════════════════════════════════════════════════════════════
// T3（spec §7）：LLMMessage.images 双平台 parts 映射——provider 层只负责
// 映射，无 vision 能力判定（能力 gating 是 Task 8 runtime 责任）。
// 无 images 时 content 保持 string（字节不变回归锁）。
// ══════════════════════════════════════════════════════════════════════════

describe('llm-provider LLMMessage.images 双平台映射（T3 / spec §7）', () => {
  /** OpenAI 非流式应答夹具 */
  const openAiOk = {
    ok: true,
    json: async () => ({
      choices: [{ message: { content: 'ok', tool_calls: undefined }, finish_reason: 'stop' }],
    }),
  };
  /** Anthropic 非流式应答夹具 */
  const anthropicOk = {
    ok: true,
    json: async () => ({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
  };

  /** 提取本次 fetch 调用发送的 JSON 请求体 */
  function sentBody(): Record<string, unknown> {
    const call = mockFetch.mock.calls[0]!;
    return JSON.parse((call[1] as { body: string }).body) as Record<string, unknown>;
  }

  it('OpenAI：消息含 2 张图 → content 数组 [text, image_url, image_url]，data URL 良构', async () => {
    mockFetch.mockResolvedValueOnce(openAiOk);
    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'k');
    await provider.chat([
      {
        role: 'user',
        content: '描述这两张图',
        images: [
          { mime: 'image/png', base64: 'AAA', w: 1024, h: 768 },
          { mime: 'image/jpeg', base64: 'BBB', w: 800, h: 600 },
        ],
      },
    ]);
    const body = sentBody();
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    const content = messages[0]!.content;
    expect(Array.isArray(content)).toBe(true);
    expect(content).toEqual([
      { type: 'text', text: '描述这两张图' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBB' } },
    ]);
  });

  it('OpenAI：无 images → content 是字符串，深度等于原文（字节不变回归锁）', async () => {
    mockFetch.mockResolvedValueOnce(openAiOk);
    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'k');
    await provider.chat([{ role: 'user', content: '你好' }]);
    const messages = (sentBody().messages as Array<{ role: string; content: unknown }>);
    const content = messages[0]!.content;
    expect(typeof content).toBe('string');
    expect(content).toBe('你好');
  });

  it('Anthropic：消息含 2 张图 → content 数组 [image, image, text]，base64 + media_type + data', async () => {
    mockFetch.mockResolvedValueOnce(anthropicOk);
    const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-3-5-sonnet' }, 'k');
    await provider.chat([
      {
        role: 'user',
        content: '看图说话',
        images: [
          { mime: 'image/png', base64: 'AAA', w: 1024, h: 768 },
          { mime: 'image/jpeg', base64: 'BBB', w: 800, h: 600 },
        ],
      },
    ]);
    const body = sentBody();
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    const content = messages[0]!.content;
    expect(Array.isArray(content)).toBe(true);
    expect(content).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'AAA' },
      },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/jpeg', data: 'BBB' },
      },
      { type: 'text', text: '看图说话' },
    ]);
  });

  it('Anthropic：无 images → content 是字符串（字节不变）', async () => {
    mockFetch.mockResolvedValueOnce(anthropicOk);
    const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-3-5-sonnet' }, 'k');
    await provider.chat([{ role: 'user', content: 'Hi' }]);
    const messages = (sentBody().messages as Array<{ role: string; content: unknown }>);
    const content = messages[0]!.content;
    expect(typeof content).toBe('string');
    expect(content).toBe('Hi');
  });

  it('OpenAI 流式：含 images → chatStream 请求体 content 数组同样带 image_url parts', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: { get: (): string => 'application/json' },
      json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
    });
    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'k');
    const stream = provider.chatStream(
      [
        {
          role: 'user',
          content: '看图',
          images: [{ mime: 'image/png', base64: 'AAA', w: 1024, h: 768 }],
        },
      ],
      undefined,
      new AbortController().signal,
    );
    for await (const _d of stream) { void _d; }
    const messages = (sentBody().messages as Array<{ role: string; content: unknown }>);
    const content = messages[0]!.content;
    expect(content).toEqual([
      { type: 'text', text: '看图' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
    ]);
  });

  it('OpenAI：images 空数组 → content 保持字符串（length===0 不切 parts 边界锁）', async () => {
    mockFetch.mockResolvedValueOnce(openAiOk);
    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'k');
    await provider.chat([{ role: 'user', content: '普通文本', images: [] }]);
    const messages = (sentBody().messages as Array<{ role: string; content: unknown }>);
    const content = messages[0]!.content;
    expect(typeof content).toBe('string');
    expect(content).toBe('普通文本');
  });

  it('Anthropic 流式：含 images → chatStream 请求体 content 数组同样带 image + text blocks', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: { get: (): string => 'application/json' },
      json: async () => ({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
    });
    const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-3-5-sonnet' }, 'k');
    const stream = provider.chatStream(
      [
        {
          role: 'user',
          content: '看图',
          images: [{ mime: 'image/png', base64: 'AAA', w: 1024, h: 768 }],
        },
      ],
      undefined,
      new AbortController().signal,
    );
    for await (const _d of stream) { void _d; }
    const messages = (sentBody().messages as Array<{ role: string; content: unknown }>);
    const content = messages[0]!.content;
    expect(content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
      { type: 'text', text: '看图' },
    ]);
  });
});

// === D2 流空闲看门狗与响应头超时（2026-12-14 升级为按供应商可配置，默认 600s）===

describe('流空闲看门狗（D2）', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** 死 SSE 响应：建连成功（ok + event-stream 头）但 body 永不下发永不关闭——死 socket 语义 */
  function deadSseResponse(): Response {
    const stream = new ReadableStream<Uint8Array>({
      start() {
        /* 永不 enqueue、永不 close */
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  }

  /** 消费流并跟踪 settled 状态（提前挂回调防 fake-timer 推进期间触发 unhandledRejection） */
  function consumeStream(iter: AsyncIterable<unknown>): {
    promise: Promise<void>;
    isSettled: () => boolean;
  } {
    let settled = false;
    const promise = (async () => {
      for await (const d of iter) {
        void d;
      }
    })();
    promise.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    return { promise, isSettled: () => settled };
  }

  /** 构造响应头永不返回的 fetch mock：只在 init.signal abort 时以 AbortError reject */
  function createHangingFetchMock(): ReturnType<typeof vi.fn> {
    return vi.fn(((_url: unknown, init?: RequestInit) => {
      return new Promise<Response>((_, reject) => {
        const onAbort = (): void => {
          const e = new Error('This operation was aborted');
          e.name = 'AbortError';
          reject(e);
        };
        if (init?.signal?.aborted) {
          onAbort();
          return;
        }
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }) as typeof fetch);
  }

  it('默认常量单源：DEFAULT_STREAM_IDLE_TIMEOUT_SEC=600，STREAM_IDLE_TIMEOUT_MS=600_000', () => {
    expect(DEFAULT_STREAM_IDLE_TIMEOUT_SEC).toBe(600);
    expect(STREAM_IDLE_TIMEOUT_MS).toBe(600_000);
  });

  it('OpenAI 流：默认 600s 超时（120s 与 599s 不触发，600s 触发 StreamIdleTimeout 并提示设置入口）', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => deadSseResponse()));
    try {
      const provider = createLLMProvider({ provider: 'openai', model: 'test-m' }, 'k');
      const iter = provider.chatStream([{ role: 'user', content: '写个长文' }], undefined, new AbortController().signal);
      const { promise, isSettled } = consumeStream(iter);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(isSettled()).toBe(false);
      await vi.advanceTimersByTimeAsync(479_000);
      expect(isSettled()).toBe(false);

      const expectIdle = expect(promise).rejects.toMatchObject({
        name: 'StreamIdleTimeout',
        message: expect.stringContaining('流空闲超时（600s'),
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await expectIdle;
      const err = (await promise.catch((e: Error) => e)) as Error;
      expect(err.message).toContain('设置 → 模型服务');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Anthropic 流：默认 600s 超时（120s 与 599s 不触发，600s 触发 StreamIdleTimeout 并提示设置入口）', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => deadSseResponse()));
    try {
      const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-test' }, 'k');
      const iter = provider.chatStream([{ role: 'user', content: '写个长文' }], undefined, new AbortController().signal);
      const { promise, isSettled } = consumeStream(iter);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(isSettled()).toBe(false);
      await vi.advanceTimersByTimeAsync(479_000);
      expect(isSettled()).toBe(false);

      const expectIdle = expect(promise).rejects.toMatchObject({
        name: 'StreamIdleTimeout',
        message: expect.stringContaining('流空闲超时（600s'),
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await expectIdle;
      const err = (await promise.catch((e: Error) => e)) as Error;
      expect(err.message).toContain('设置 → 模型服务');
    } finally {
      vi.useRealTimers();
    }
  });

  it('活性重置：字节持续到达不误杀，静默满 600s 才判死（keep-alive ping 同样算活性）', async () => {
    vi.useFakeTimers();
    const enc = new TextEncoder();
    // t=0 下发一条 thinking delta，随后静默——重置语义的判定样本
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('data: {"choices":[{"delta":{"reasoning_content":"先想一下"}}]}\n\n'));
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } })),
    );
    try {
      const provider = createLLMProvider({ provider: 'openai', model: 'test-m' }, 'k');
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, new AbortController().signal);
      const seen: string[] = [];
      let settled = false;
      const p = (async () => {
        for await (const d of iter) {
          if (d.type === 'thinking') seen.push(d.content);
        }
      })();
      p.then(
        () => { settled = true; },
        () => { settled = true; },
      );
      await vi.advanceTimersByTimeAsync(0); // 冲微任务：首 delta 已产出且已 reset
      expect(seen).toEqual(['先想一下']);
      // 距最后字节 599s：不误杀
      await vi.advanceTimersByTimeAsync(599_000);
      expect(settled).toBe(false);
      expect(seen).toEqual(['先想一下']);
      // 距最后字节 600s+：判死
      const expectIdle = expect(p).rejects.toMatchObject({ name: 'StreamIdleTimeout' });
      await vi.advanceTimersByTimeAsync(2_000);
      await expectIdle;
    } finally {
      vi.useRealTimers();
    }
  });

  it('正常收尾：流结束即解除看门狗与 abort 监听（收尾后 610s 及事后 abort 无迟到火情/无 unhandledRejection）', async () => {
    vi.useFakeTimers();
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('data: [DONE]\n\n'));
        c.close();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } })),
    );
    try {
      const abortCtrl = new AbortController();
      const removeListenerSpy = vi.spyOn(abortCtrl.signal, 'removeEventListener');
      const provider = createLLMProvider({ provider: 'openai', model: 'test-m' }, 'k');
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, abortCtrl.signal);
      const got: string[] = [];
      for await (const d of iter) {
        got.push(d.type);
      }
      expect(got).toEqual(['done']); // [DONE] 不产内容 delta，仅终结
      expect(vi.getTimerCount()).toBe(0); // 看门狗定时器已彻底清理
      expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
      await vi.advanceTimersByTimeAsync(610_000); // 迟到火情会以 unhandledRejection 炸测试进程
      abortCtrl.abort(); // 收尾后复用 signal 触发 abort 也不得遗留监听或炸 unhandledRejection
    } finally {
      vi.useRealTimers();
    }
  });

  it('自定义阈值（OpenAI）：传入 30s → 29s 不触发、30s 触发 StreamIdleTimeout 且文案含 30s', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => deadSseResponse()));
    try {
      const provider = createLLMProvider({ provider: 'openai', model: 'test-m' }, 'k', {
        streamIdleTimeoutMs: 30_000,
      });
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, new AbortController().signal);
      const { promise, isSettled } = consumeStream(iter);

      await vi.advanceTimersByTimeAsync(29_000);
      expect(isSettled()).toBe(false);

      const expectIdle = expect(promise).rejects.toMatchObject({
        name: 'StreamIdleTimeout',
        message: expect.stringContaining('流空闲超时（30s'),
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await expectIdle;
      const err = (await promise.catch((e: Error) => e)) as Error;
      expect(err.message).toContain('设置 → 模型服务');
    } finally {
      vi.useRealTimers();
    }
  });

  it('自定义阈值（Anthropic）：传入 30s → 29s 不触发、30s 触发 StreamIdleTimeout 且文案含 30s', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => deadSseResponse()));
    try {
      const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-test' }, 'k', {
        streamIdleTimeoutMs: 30_000,
      });
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, new AbortController().signal);
      const { promise, isSettled } = consumeStream(iter);

      await vi.advanceTimersByTimeAsync(29_000);
      expect(isSettled()).toBe(false);

      const expectIdle = expect(promise).rejects.toMatchObject({
        name: 'StreamIdleTimeout',
        message: expect.stringContaining('流空闲超时（30s'),
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await expectIdle;
      const err = (await promise.catch((e: Error) => e)) as Error;
      expect(err.message).toContain('设置 → 模型服务');
    } finally {
      vi.useRealTimers();
    }
  });

  it('禁用阈值（0，OpenAI）：推进 1 小时不超时，随后 caller abort 立即以 AbortError reject', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => deadSseResponse()));
    try {
      const abortCtrl = new AbortController();
      const provider = createLLMProvider({ provider: 'openai', model: 'test-m' }, 'k', {
        streamIdleTimeoutMs: 0,
      });
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, abortCtrl.signal);
      const { promise, isSettled } = consumeStream(iter);

      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(isSettled()).toBe(false);
      expect(vi.getTimerCount()).toBe(0); // 禁用时不挂载任何看门狗定时器

      const expectAbort = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      abortCtrl.abort();
      await expectAbort;
    } finally {
      vi.useRealTimers();
    }
  });

  it('禁用阈值（0，Anthropic）：推进 1 小时不超时，随后 caller abort 立即以 AbortError reject', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => deadSseResponse()));
    try {
      const abortCtrl = new AbortController();
      const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-test' }, 'k', {
        streamIdleTimeoutMs: 0,
      });
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, abortCtrl.signal);
      const { promise, isSettled } = consumeStream(iter);

      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(isSettled()).toBe(false);
      expect(vi.getTimerCount()).toBe(0); // 禁用时不挂载任何看门狗定时器

      const expectAbort = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      abortCtrl.abort();
      await expectAbort;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([-100, Number.NaN, Number.POSITIVE_INFINITY])(
    '脏值防御：传入非法 streamIdleTimeoutMs=%s 回落默认 600s',
    async (dirtyValue) => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', vi.fn(async () => deadSseResponse()));
      try {
        const provider = createLLMProvider({ provider: 'openai', model: 'test-m' }, 'k', {
          streamIdleTimeoutMs: dirtyValue,
        });
        const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, new AbortController().signal);
        const { promise, isSettled } = consumeStream(iter);

        await vi.advanceTimersByTimeAsync(599_000);
        expect(isSettled()).toBe(false);

        const expectIdle = expect(promise).rejects.toMatchObject({
          name: 'StreamIdleTimeout',
          message: expect.stringContaining('流空闲超时（600s'),
        });
        await vi.advanceTimersByTimeAsync(1_000);
        await expectIdle;
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('响应头阶段超时（OpenAI chatStream）：30s 挂起直接报 StreamIdleTimeout 且零重试', async () => {
    vi.useFakeTimers();
    const fetchMock = createHangingFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const provider = createLLMProvider({ provider: 'openai', model: 'test-m' }, 'k', {
        streamIdleTimeoutMs: 30_000,
      });
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, new AbortController().signal);
      const { promise, isSettled } = consumeStream(iter);

      await vi.advanceTimersByTimeAsync(29_000);
      expect(isSettled()).toBe(false);

      const expectTimeout = expect(promise).rejects.toMatchObject({
        name: 'StreamIdleTimeout',
        message: expect.stringContaining('响应超时（30s'),
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await expectTimeout;
      const err = (await promise.catch((e: Error) => e)) as Error;
      expect(err.message).toContain('设置 → 模型服务');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('响应头阶段超时（Anthropic chatStream）：30s 挂起直接报 StreamIdleTimeout 且零重试', async () => {
    vi.useFakeTimers();
    const fetchMock = createHangingFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-test' }, 'k', {
        streamIdleTimeoutMs: 30_000,
      });
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, new AbortController().signal);
      const { promise, isSettled } = consumeStream(iter);

      await vi.advanceTimersByTimeAsync(29_000);
      expect(isSettled()).toBe(false);

      const expectTimeout = expect(promise).rejects.toMatchObject({
        name: 'StreamIdleTimeout',
        message: expect.stringContaining('响应超时（30s'),
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await expectTimeout;
      const err = (await promise.catch((e: Error) => e)) as Error;
      expect(err.message).toContain('设置 → 模型服务');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('响应头阶段超时（非流式 chat）：OpenAI 与 Anthropic 均按 30s 触发且零重试', async () => {
    vi.useFakeTimers();
    try {
      for (const dialect of ['openai', 'anthropic'] as const) {
        const fetchMock = createHangingFetchMock();
        vi.stubGlobal('fetch', fetchMock);
        const provider = createLLMProvider({ provider: dialect, model: 'test-m' }, 'k', {
          streamIdleTimeoutMs: 30_000,
        });
        let settled = false;
        const p = provider.chat([{ role: 'user', content: 'hi' }]);
        p.then(
          () => { settled = true; },
          () => { settled = true; },
        );

        await vi.advanceTimersByTimeAsync(29_000);
        expect(settled).toBe(false);

        const expectTimeout = expect(p).rejects.toMatchObject({
          name: 'StreamIdleTimeout',
          message: expect.stringContaining('响应超时（30s'),
        });
        await vi.advanceTimersByTimeAsync(1_000);
        await expectTimeout;
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('响应头阶段禁用（0）：推进 1 小时不超时，随后 caller abort 立即以 AbortError reject 且零重试', async () => {
    vi.useFakeTimers();
    const fetchMock = createHangingFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const callerCtrl = new AbortController();
      const provider = createLLMProvider({ provider: 'openai', model: 'test-m' }, 'k', {
        streamIdleTimeoutMs: 0,
      });
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, callerCtrl.signal);
      const { promise, isSettled } = consumeStream(iter);

      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(isSettled()).toBe(false);
      expect(vi.getTimerCount()).toBe(0); // 禁用时不挂载任何响应头超时定时器

      const expectAbort = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      callerCtrl.abort();
      await expectAbort;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('响应头阶段竞争（Review Focus #1）：timeoutMs 到点前主动 caller abort → AbortError 且仅调 1 次 fetch', async () => {
    vi.useFakeTimers();
    const fetchMock = createHangingFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const callerCtrl = new AbortController();
      const provider = createLLMProvider({ provider: 'openai', model: 'test-m' }, 'k', {
        streamIdleTimeoutMs: 30_000,
      });
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, callerCtrl.signal);
      const { promise, isSettled } = consumeStream(iter);

      await vi.advanceTimersByTimeAsync(15_000);
      expect(isSettled()).toBe(false);

      const expectAbort = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      callerCtrl.abort();
      await expectAbort;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('响应头阶段同拍竞争（Review Focus #1）：timeoutMs 到点同拍 caller abort → caller 优先以 AbortError 退出而非 StreamIdleTimeout', async () => {
    vi.useFakeTimers();
    const fetchMock = createHangingFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const callerCtrl = new AbortController();
      const provider = createLLMProvider({ provider: 'openai', model: 'test-m' }, 'k', {
        streamIdleTimeoutMs: 30_000,
      });
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, callerCtrl.signal);
      const { promise } = consumeStream(iter);
      const expectAbort = expect(promise).rejects.toMatchObject({ name: 'AbortError' });

      // 同步推进使 timeoutCtrl.abort() 在本拍先触发（fetch 排入微任务 reject），
      // 同一拍微任务尚未排空前立刻 callerCtrl.abort()——两个 signal 同时为 aborted
      vi.advanceTimersByTime(30_000);
      callerCtrl.abort();
      await expectAbort;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('SSE 读循环同拍竞争（OpenAI）：看门狗超时与 caller abort 同拍触发 → catch 兜底以 AbortError 退出而非 StreamIdleTimeout', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => deadSseResponse()));
    try {
      const abortCtrl = new AbortController();
      const provider = createLLMProvider({ provider: 'openai', model: 'test-m' }, 'k', {
        streamIdleTimeoutMs: 30_000,
      });
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, abortCtrl.signal);
      const { promise, isSettled } = consumeStream(iter);

      // 推进至 29s：响应头早已就绪，读循环挂起在 Promise.race([reader.read(), abort, idle])
      await vi.advanceTimersByTimeAsync(29_000);
      expect(isSettled()).toBe(false);
      expect(vi.getTimerCount()).toBe(1);

      const expectAbort = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      // 同步推进 1s 先让 idle.promise reject(StreamIdleTimeout)，同一拍微任务排空前立刻 abort →
      // Promise.race 以 StreamIdleTimeout 落入 catch，由 signal.aborted 兜底转为 AbortError
      vi.advanceTimersByTime(1_000);
      abortCtrl.abort();
      await expectAbort;
    } finally {
      vi.useRealTimers();
    }
  });

  it('SSE 读循环同拍竞争（Anthropic）：看门狗超时与 caller abort 同拍触发 → catch 兜底以 AbortError 退出而非 StreamIdleTimeout', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => deadSseResponse()));
    try {
      const abortCtrl = new AbortController();
      const provider = createLLMProvider({ provider: 'anthropic', model: 'claude-test' }, 'k', {
        streamIdleTimeoutMs: 30_000,
      });
      const iter = provider.chatStream([{ role: 'user', content: 'hi' }], undefined, abortCtrl.signal);
      const { promise, isSettled } = consumeStream(iter);

      // 推进至 29s：响应头早已就绪，读循环挂起在 Promise.race([reader.read(), abort, idle])
      await vi.advanceTimersByTimeAsync(29_000);
      expect(isSettled()).toBe(false);
      expect(vi.getTimerCount()).toBe(1);

      const expectAbort = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      vi.advanceTimersByTime(1_000);
      abortCtrl.abort();
      await expectAbort;
    } finally {
      vi.useRealTimers();
    }
  });
});

// === Oracle MUST FIX 回归锁（2026-10-31 终审）：chat() 的 signal 必须真透传 fetch ===
// 此前 mock 边界在 createLLMProvider 工厂层（plan-generator.test.ts），mock 比
// 真实现更保真——signal 死参数全绿漏网。本例 mock 只落 fetch 网络边界。

describe('chat() signal 真透传（fetch 边界）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('caller abort → chat() 以 AbortError reject（底层 fetch 收到同一 signal 并被中断）', async () => {
    const ctrl = new AbortController();
    let fetchGotSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(((_url: unknown, init?: RequestInit) => {
        fetchGotSignal = init?.signal ?? undefined;
        // 死等实现：唯一出路是 init.signal abort——若 chat() 未透传，本用例挂死超时红
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const e = new Error('This operation was aborted');
            e.name = 'AbortError';
            reject(e);
          });
        });
      }) as typeof fetch),
    );
    const provider = createLLMProvider({ provider: 'openai', model: 'm' }, 'k');
    const p = provider.chat([{ role: 'user', content: 'hi' }], undefined, ctrl.signal);
    const expectAbort = expect(p).rejects.toMatchObject({ name: 'AbortError' });
    // fetchWithRetry 内部经 AbortSignal.any 合流——init.signal 是合并信号（非原对象），
    // 身份断言用 instanceof + 传导语义：若 chat() 未透传，fetch mock 收不到 signal，
    // 永不 reject → 本用例挂死超时红（即 Oracle 抓到的死参数形态）
    expect(fetchGotSignal).toBeInstanceOf(AbortSignal);
    ctrl.abort();
    await expectAbort;
  });

  it('Anthropic chat() 同款透传', async () => {
    const ctrl = new AbortController();
    let fetchGotSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(((_url: unknown, init?: RequestInit) => {
        fetchGotSignal = init?.signal ?? undefined;
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const e = new Error('This operation was aborted');
            e.name = 'AbortError';
            reject(e);
          });
        });
      }) as typeof fetch),
    );
    const provider = createLLMProvider({ provider: 'anthropic', model: 'claude' }, 'k');
    const p = provider.chat([{ role: 'user', content: 'hi' }], undefined, ctrl.signal);
    const expectAbort = expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchGotSignal).toBeInstanceOf(AbortSignal);
    ctrl.abort();
    await expectAbort;
  });
});
