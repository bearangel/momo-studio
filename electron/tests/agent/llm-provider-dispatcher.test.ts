// electron/tests/agent/llm-provider-dispatcher.test.ts
// LLM 专用 undici Agent 契约锁：
//   1. bodyTimeout=0（terminated P0 方案 A）：Node 全局 fetch 默认 300s body 空闲超时
//      会把深度推理的长静默当死流掐断（实测 failed 回合最后字节→final 恰好 300.000s）。
//   2. headersTimeout=0（2026-12-14 可配置流空闲超时）：解除 undici 固定响应头上限，
//      避免供应商配置 >600s 或 0（不限制）时被底层暗杀，响应头超时统一由 fetchWithRetry 执法。

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createLLMProvider,
  __llmFetchAgentForTest,
  __llmFetchAgentOptionsForTest,
} from '../../src/main/agent/llm-provider';

describe('LLM fetch dispatcher（方案 A + 响应头去暗杀）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('chat 请求 init 携带 LLM 专用 Agent（dispatcher 注入不落空）', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit): Promise<Response> =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
          status: 200,
        }),
    );
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    const llm = createLLMProvider({ model: 'gpt-4o', provider: 'openai' }, 'k');
    await llm.chat([{ role: 'user', content: 'hi' }]);
    expect(fetchMock).toHaveBeenCalled();
    const init = fetchMock.mock.calls[0]?.[1] as (RequestInit & { dispatcher?: unknown }) | undefined;
    expect(init?.dispatcher).toBe(__llmFetchAgentForTest);
  });

  it('Agent 配置契约：bodyTimeout=0 且 headersTimeout=0（禁用底层硬超时，交由上层统一执法）', () => {
    // undici Agent 不暴露内部配置读取——构造入参经 LLM_FETCH_AGENT_OPTIONS 常量单源传入，
    // 此处直接锁定导出实例存在且构造选项两项均为 0。
    expect(__llmFetchAgentForTest).toBeDefined();
    expect(__llmFetchAgentOptionsForTest).toEqual({ bodyTimeout: 0, headersTimeout: 0 });
  });
});
