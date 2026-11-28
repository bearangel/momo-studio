// electron/tests/agent/llm-provider-retry.test.ts
//
// fetchWithRetry 指数退避重试逻辑测试。通过 mock 全局 fetch 模拟各种
// HTTP 状态码和网络异常，配合 vi.useFakeTimers 跳过真实退避延迟。
// 重试抖动（spec 2026-11-28 §5.10）：退避落在 [base/2, base]，随机源可注入
// （__setRetryJitterForTest）——恒等 1 即得未抖动的固定延迟（既有用例靠它保持精确时长）。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createLLMProvider, __setRetryJitterForTest } from '../../src/main/agent/llm-provider';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function okResponse(data: unknown): Response {
  return { ok: true, status: 200, json: async () => data } as unknown as Response;
}

function errorResponse(status: number): Response {
  return { ok: false, status, text: async () => `HTTP ${status}` } as unknown as Response;
}

beforeEach(() => {
  mockFetch.mockReset();
});

afterEach(() => {
  __setRetryJitterForTest(Math.random); // 恢复默认随机源，不串到别的用例
  vi.useRealTimers();
});

describe('llm-provider 重试逻辑', () => {
  it('第一次 429 → 第二次 200：重试一次后成功', async () => {
    vi.useFakeTimers();
    __setRetryJitterForTest(() => 1); // 抖动后延迟 = 基准值：断言保持未抖动的精确时长
    mockFetch
      .mockResolvedValueOnce(errorResponse(429))
      .mockResolvedValueOnce(
        okResponse({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        }),
      );

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'key');
    const p = provider.chat([{ role: 'user', content: 'hi' }]);
    await vi.advanceTimersByTimeAsync(1000);
    const result = await p;

    expect(result.content).toBe('ok');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('全部 500：重试 5 次耗尽后返回最后 response（共 6 次请求，chat 抛带响应体的业务错）', async () => {
    vi.useFakeTimers();
    __setRetryJitterForTest(() => 1);
    mockFetch.mockResolvedValue(errorResponse(500));

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'key');
    const p = provider.chat([{ role: 'user', content: 'hi' }]);
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(35_000);
    await expect(p).rejects.toThrow('500');
    expect(mockFetch).toHaveBeenCalledTimes(6);
  });

  it('400 客户端错误：不重试，直接返回（provider 抛业务异常）', async () => {
    mockFetch.mockResolvedValueOnce(errorResponse(400));

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'key');
    await expect(provider.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow('400');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('401 不重试（认证错误无意义重试）', async () => {
    mockFetch.mockResolvedValueOnce(errorResponse(401));

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'bad-key');
    await expect(provider.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow('401');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('fetch 抛网络异常 → 重试', async () => {
    vi.useFakeTimers();
    __setRetryJitterForTest(() => 1);
    mockFetch
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce(
        okResponse({
          choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }],
        }),
      );

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'key');
    const p = provider.chat([{ role: 'user', content: 'hi' }]);
    await vi.advanceTimersByTimeAsync(1000);
    const result = await p;

    expect(result.content).toBe('recovered');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('502 和 503 同样触发重试', async () => {
    vi.useFakeTimers();
    __setRetryJitterForTest(() => 1);
    mockFetch
      .mockResolvedValueOnce(errorResponse(502))
      .mockResolvedValueOnce(errorResponse(503))
      .mockResolvedValueOnce(
        okResponse({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        }),
      );

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'key');
    const p = provider.chat([{ role: 'user', content: 'hi' }]);
    await vi.advanceTimersByTimeAsync(3000);
    const result = await p;

    expect(result.content).toBe('ok');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('网络异常持续 → 重试 5 次后抛带 URL 与原始 message 的错误（共 6 次请求）', async () => {
    vi.useFakeTimers();
    __setRetryJitterForTest(() => 1);
    mockFetch.mockRejectedValue(new Error('connection refused'));

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'key');
    const p = provider.chat([{ role: 'user', content: 'hi' }]);
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(35_000);
    await expect(p).rejects.toThrow('connection refused');
    expect(mockFetch).toHaveBeenCalledTimes(6);
  });
});

// ── 重试抖动（spec 2026-11-28 §5.10）：delay = base/2 + rand()*base/2 ∈ [base/2, base] ──
describe('llm-provider 重试抖动', () => {
  /** 五档退避基准（与实现 RETRY_DELAYS_MS 一致；断言用，不导入私有常量） */
  const JITTER_BASES = [1000, 2000, 4000, 8000, 16000];

  /**
   * 确定性伪随机序列（mulberry32，与 platform/paths.test.ts 同款）：
   * 测试既用它驱动 __setRetryJitterForTest，也用它算出期望延迟。
   */
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + (Math.imul(t ^ (t >>> 7), t | 61) >>> 0);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it('随机源恒为 0：第二次请求在 500ms 之后、1000ms 之前', async () => {
    vi.useFakeTimers();
    __setRetryJitterForTest(() => 0);
    mockFetch
      .mockResolvedValueOnce(errorResponse(429))
      .mockResolvedValueOnce(
        okResponse({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        }),
      );

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'key');
    const p = provider.chat([{ role: 'user', content: 'hi' }]);
    // delay = floor(1000/2 + 0) = 500ms
    await vi.advanceTimersByTimeAsync(499);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('固定种子下每档延迟落在 [base/2, base]', async () => {
    vi.useFakeTimers();
    // 同种子镜像两个生成器：一个注入实现（它每次重试各取一次数），一个留在
    // 测试侧按相同顺序取数算期望——两边序列一致又不互抢随机数
    __setRetryJitterForTest(mulberry32(20261128));
    const expectedRand = mulberry32(20261128);
    mockFetch.mockResolvedValue(errorResponse(500));

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'key');
    const p = provider.chat([{ role: 'user', content: 'hi' }]);
    p.catch(() => {});

    // 逐档验证：实现每次重试各取一次随机数，测试从镜像序列取同位随机数算期望
    // （期望延迟 = floor(base/2 + r*base/2)，与实现同式同取整）
    for (let i = 0; i < JITTER_BASES.length; i++) {
      const r = expectedRand();
      const expected = Math.floor(JITTER_BASES[i]! / 2 + r * JITTER_BASES[i]! / 2);
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(mockFetch).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(mockFetch).toHaveBeenCalledTimes(i + 2);
    }
    // 五档耗尽：第 6 次请求后重试配额用完，chat 抛业务错
    await vi.advanceTimersByTimeAsync(35_000);
    await expect(p).rejects.toThrow('500');
    expect(mockFetch).toHaveBeenCalledTimes(6);
  });

  it('Retry-After 仍然生效', async () => {
    vi.useFakeTimers();
    __setRetryJitterForTest(() => 0);
    mockFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: { get: () => '3' },
        text: async () => '429',
      } as unknown as Response)
      .mockResolvedValueOnce(
        okResponse({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        }),
      );

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'key');
    const p = provider.chat([{ role: 'user', content: 'hi' }]);
    // 抖动后 delay=500ms，但 Retry-After 主导：max(500, min(3000, 60000)) = 3000ms
    await vi.advanceTimersByTimeAsync(2999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('不设随机源时，上界不变', async () => {
    vi.useFakeTimers();
    // 刻意不调用 __setRetryJitterForTest（默认 Math.random）：delay ∈ [500, 1000]
    mockFetch
      .mockResolvedValueOnce(errorResponse(429))
      .mockResolvedValueOnce(
        okResponse({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        }),
      );

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'key');
    const p = provider.chat([{ role: 'user', content: 'hi' }]);
    // 无论随机数取到多少：第一次重试不晚于 1000ms；第二次重试最早在
    // t₁+500 ≥ 1500ms——推进 1000ms 恰好 2 次请求
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('两个调用方在同一刻失败：固定种子下五档延迟不全相同', async () => {
    vi.useFakeTimers();
    __setRetryJitterForTest(mulberry32(42));
    mockFetch.mockResolvedValue(errorResponse(500));

    // 截获重试日志（mock 吞掉输出，不漏到测试 stdout），收集退避值
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'key');
      const p1 = provider.chat([{ role: 'user', content: 'a' }]);
      const p2 = provider.chat([{ role: 'user', content: 'b' }]);
      p1.catch(() => {});
      p2.catch(() => {});

      await vi.advanceTimersByTimeAsync(35_000);
      await Promise.allSettled([p1, p2]);

      const delays: number[] = [];
      for (const call of stdoutSpy.mock.calls) {
        const m = String(call[0]).match(/退避=(\d+)ms/);
        if (m) delays.push(Number(m[1]));
      }
      // 两个调用方 × 五档重试 = 十条退避日志；抖动后去重不止一个值（不同拍）
      expect(delays).toHaveLength(10);
      expect(new Set(delays).size).toBeGreaterThan(1);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});
