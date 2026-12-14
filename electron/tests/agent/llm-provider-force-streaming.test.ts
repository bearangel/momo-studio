// electron/tests/agent/llm-provider-force-streaming.test.ts
//
// forceStreaming 回归锁（2026-12-10 内网网关 11101）：
//   内网 WorkBuddy/CodeBuddy 系网关只接受流式请求（stream:true），非流式回
//   400 code 11101（displayMsg「请求内容不合法，请重试」）。后台调用
//   （标题 / 记忆提取 / 压缩 / onboarding）经 createLLMProvider 的
//   forceStreaming 选项改走 SSE，并把增量聚合回一次性 LLMResponse。
//
// 保真度：mock 只落在全局 fetch 网络边界，provider 内部走真实 wire 构造与
// SSE 解析；断言的是真实发出的请求体与真实聚合结果。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createLLMProvider } from '../../src/main/agent/llm-provider';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const enc = new TextEncoder();

/** 构造可读的 SSE 响应（按给定 chunk 顺序下发后关闭） */
function sseResponse(chunks: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(enc.encode(chunk));
      c.close();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
}

/** 取本次 fetch 的请求体 */
function sentBody(callIndex = 0): Record<string, unknown> {
  const call = mockFetch.mock.calls[callIndex]!;
  return JSON.parse((call[1] as { body: string }).body) as Record<string, unknown>;
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('forceStreaming —— OpenAI 方言', () => {
  it('chat() 发出 stream:true，并把 SSE 文本增量聚合为完整 content', async () => {
    mockFetch.mockResolvedValueOnce(
      sseResponse([
        'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"世界"},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":7}}\n\n',
        'data: [DONE]\n\n',
      ]),
    );

    const provider = createLLMProvider(
      { provider: 'openai', model: 'internal-chat' },
      'k',
      { forceStreaming: true },
    );
    const res = await provider.chat([{ role: 'user', content: 'hi' }]);

    const body = sentBody();
    expect(body.stream).toBe(true);
    expect(body.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(res.content).toBe('你好世界');
    expect(res.finishReason).toBe('stop');
    expect(res.toolCalls).toEqual([]);
    expect(res.usage).toEqual({ promptTokens: 12, completionTokens: 7 });
  });

  it('未传 forceStreaming 时保持非流式请求体（不带 stream 字段）', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'ok', tool_calls: undefined }, finish_reason: 'stop' }],
      }),
    });

    const provider = createLLMProvider({ provider: 'openai', model: 'm' }, 'k');
    const res = await provider.chat([{ role: 'user', content: 'hi' }]);

    const body = sentBody();
    expect('stream' in body).toBe(false);
    expect(res.content).toBe('ok');
  });
});

describe('forceStreaming —— Anthropic 方言', () => {
  it('chat() 发出 stream:true，并把 text_delta 聚合为完整 content', async () => {
    mockFetch.mockResolvedValueOnce(
      sseResponse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":9}}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"摘要"}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"内容"}}\n\n',
        'data: {"type":"message_delta","usage":{"output_tokens":3}}\n\n',
      ]),
    );

    const provider = createLLMProvider(
      { provider: 'anthropic', model: 'claude-internal' },
      'k',
      { forceStreaming: true },
    );
    const res = await provider.chat([{ role: 'user', content: 'hi' }]);

    const body = sentBody();
    expect(body.stream).toBe(true);
    expect(res.content).toBe('摘要内容');
    expect(res.finishReason).toBe('stop');
    expect(res.usage).toEqual({ promptTokens: 9, completionTokens: 3 });
  });
});

describe('forceStreaming —— 中断语义', () => {
  it('调用方 signal 已中断时 chat() 以 AbortError reject（流式路径真中断）', async () => {
    // 永不结束的 SSE 响应——只有 abort 能让读取退出
    const stream = new ReadableStream<Uint8Array>({ start() {} });
    mockFetch.mockResolvedValueOnce(
      new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
    );

    const provider = createLLMProvider(
      { provider: 'openai', model: 'm' },
      'k',
      { forceStreaming: true },
    );
    const ctrl = new AbortController();
    ctrl.abort();

    await expect(
      provider.chat([{ role: 'user', content: 'hi' }], undefined, ctrl.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('forceStreaming —— 流空闲超时透传（Review Focus #3）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 死 SSE 响应：响应头已返回但 body 永不下发 */
  function deadSseResponse(): Response {
    const stream = new ReadableStream<Uint8Array>({ start() {} });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  }

  it('OpenAI forceStreaming: true 遵守所配 streamIdleTimeoutMs=30s（29s 不触发，30s 触发 StreamIdleTimeout）', async () => {
    vi.useFakeTimers();
    try {
      mockFetch.mockResolvedValueOnce(deadSseResponse());
      const provider = createLLMProvider(
        { provider: 'openai', model: 'internal-chat' },
        'k',
        { forceStreaming: true, streamIdleTimeoutMs: 30_000 },
      );
      let settled = false;
      const p = provider.chat([{ role: 'user', content: 'hi' }]);
      p.then(
        () => { settled = true; },
        () => { settled = true; },
      );

      await vi.advanceTimersByTimeAsync(29_000);
      expect(settled).toBe(false);

      const expectIdle = expect(p).rejects.toMatchObject({
        name: 'StreamIdleTimeout',
        message: expect.stringContaining('流空闲超时（30s'),
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await expectIdle;
    } finally {
      vi.useRealTimers();
    }
  });

  it('Anthropic forceStreaming: true 同样遵守所配 streamIdleTimeoutMs=30s', async () => {
    vi.useFakeTimers();
    try {
      mockFetch.mockResolvedValueOnce(deadSseResponse());
      const provider = createLLMProvider(
        { provider: 'anthropic', model: 'claude-internal' },
        'k',
        { forceStreaming: true, streamIdleTimeoutMs: 30_000 },
      );
      let settled = false;
      const p = provider.chat([{ role: 'user', content: 'hi' }]);
      p.then(
        () => { settled = true; },
        () => { settled = true; },
      );

      await vi.advanceTimersByTimeAsync(29_000);
      expect(settled).toBe(false);

      const expectIdle = expect(p).rejects.toMatchObject({
        name: 'StreamIdleTimeout',
        message: expect.stringContaining('流空闲超时（30s'),
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await expectIdle;
    } finally {
      vi.useRealTimers();
    }
  });
});
