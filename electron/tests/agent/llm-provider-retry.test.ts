// electron/tests/agent/llm-provider-retry.test.ts
//
// fetchWithRetry 指数退避重试逻辑测试。通过 mock 全局 fetch 模拟各种
// HTTP 状态码和网络异常，配合 vi.useFakeTimers 跳过真实退避延迟。
// 重试抖动（spec 2026-11-28 §5.10）：退避落在 [base/2, base]，随机源可注入
// （__setRetryJitterForTest）——恒等 1 即得未抖动的固定延迟（既有用例靠它保持精确时长）。

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { createLLMProvider, __setRetryJitterForTest } from '../../src/main/agent/llm-provider';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function okResponse(data: unknown): Response {
  return { ok: true, status: 200, json: async () => data } as unknown as Response;
}

function errorResponse(status: number): Response {
  return { ok: false, status, text: async () => `HTTP ${status}` } as unknown as Response;
}

/** 文件级 stdout 截获：实现的重试日志不漏到测试输出（beforeEach 装配 / afterEach 还原） */
let stdoutSpy: MockInstance<typeof process.stdout.write>;

/** 已执行的用例计数：供「默认随机源」用例的顺序护栏断言自己是本文件首个用例 */
let testsRun = 0;

beforeEach(() => {
  mockFetch.mockReset();
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  testsRun += 1;
});

afterEach(() => {
  stdoutSpy.mockRestore(); // 与 beforeEach 的装配配对还原
  __setRetryJitterForTest(Math.random); // 恢复默认随机源，不串到别的用例
  vi.useRealTimers();
});

// ── 默认随机源（必须排在全文件最前——顺序护栏见用例体第一行）──────────────────
describe('llm-provider 重试抖动 · 默认随机源', () => {
  it('不设随机源时，上界不变且默认源确实在抖', async () => {
    // 本用例必须先于任何 __setRetryJitterForTest 调用执行：文件级 afterEach 会把随机源
    // 恢复成 Math.random 字面量，排在其后就读不到模块的初始默认值——「默认源被改成
    // 恒等 1」这种回归会被掩蔽。挪动用例顺序前先读这段。
    expect(testsRun).toBe(1);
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
    // 首次重试落在 [500, 999]（Math.random 取不到 1）→ 默认随机源确实在抖：
    // 999ms 内重试已发生（若默认源被改成恒等 1——完全不抖——这里只会有 1 次请求）
    await vi.advanceTimersByTimeAsync(999);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    // 上界不变：第二次重试最早在 t₁+500 ≥ 1500ms——再推 1ms（共 1000ms）仍是 2 次
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await p;
  });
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
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await p;
  });

  it('固定种子下每档延迟落在 [base/2, base]', async () => {
    vi.useFakeTimers();
    // 同种子镜像两个生成器：一个注入实现（包 vi.fn 锁「每次重试各取一次」），
    // 一个留在测试侧按相同顺序取数算期望——两边序列一致又不互抢随机数
    const randSpy = vi.fn(mulberry32(20261128));
    __setRetryJitterForTest(randSpy);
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
      // 区间断言：标题承诺的 [base/2, base]
      expect(expected).toBeGreaterThanOrEqual(JITTER_BASES[i]! / 2);
      expect(expected).toBeLessThanOrEqual(JITTER_BASES[i]!);
      await vi.advanceTimersByTimeAsync(expected - 1);
      // 此刻第 i+1 次请求已返回 500、实现已为这一档取过一次数、定时器未触发
      // ——恰好 i+1 次；若实现改成循环外一次预取五个，第一档这里就会看到 5 次
      expect(randSpy).toHaveBeenCalledTimes(i + 1);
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
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await p;
  });

  it('两个调用方在同一刻失败：同一档重试的延迟不同（不同拍）', async () => {
    vi.useFakeTimers();
    __setRetryJitterForTest(mulberry32(42));
    mockFetch.mockResolvedValue(errorResponse(500));

    const provider = createLLMProvider({ provider: 'openai', model: 'gpt-4o' }, 'key');
    const p1 = provider.chat([{ role: 'user', content: 'a' }]);
    const p2 = provider.chat([{ role: 'user', content: 'b' }]);
    p1.catch(() => {});
    p2.catch(() => {});

    await vi.advanceTimersByTimeAsync(35_000);
    await Promise.allSettled([p1, p2]);

    // 从文件级 stdoutSpy 的截获里解析每条重试日志的序号 + 退避值，按档分组
    const delaysByAttempt = new Map<number, number[]>();
    for (const call of stdoutSpy.mock.calls) {
      const m = String(call[0]).match(/重试 #(\d+).*退避=(\d+)ms/);
      if (m) {
        const attempt = Number(m[1]);
        const group = delaysByAttempt.get(attempt) ?? [];
        group.push(Number(m[2]));
        delaysByAttempt.set(attempt, group);
      }
    }
    // 两个调用方 × 五档重试 = 十条日志，分属五档、每档恰好两路；
    // 锁的性质：同一档重试，两个调用方的延迟不同（不同拍）——
    // 抖动整个去掉（每档两路都等于基准）或随机数只取一次（两路每档同值）都会在此变红
    expect(delaysByAttempt.size).toBe(5);
    for (const [attempt, delays] of delaysByAttempt) {
      expect(delays, `重试 #${attempt} 应恰有两条日志`).toHaveLength(2);
      expect(delays[0], `重试 #${attempt} 两路延迟不同拍`).not.toBe(delays[1]);
    }
  });
});
