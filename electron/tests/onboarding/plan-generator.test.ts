// electron/tests/onboarding/plan-generator.test.ts
//
// plan-generator 测试（spec 2026-10-10 §6.1）：prompt 组装 / 围栏剥离 /
// 4000 截断 / 静默修复一轮 / 两轮失败上抛 / provider 校验。
// LLM 经 PlanDeps 注入 mock——保真边界在 LLMResponse 形状（momo-test-rules）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setKeychainImpl } from '../../src/main/storage/keychain';
import { setBuiltinAgentsDir } from '../../src/main/agent/builtin';
import { createLLMProvider, type LLMProvider, type LLMResponse } from '../../src/main/agent/llm-provider';
import { logger } from '../../src/main/logger';
import {
  generateOnboardingPlan,
  buildPlanPrompt,
  stripJsonFence,
  type PlanDeps,
} from '../../src/main/onboarding/plan-generator';

// D1 超时链测试：mock createLLMProvider 捕获 opts/signal（LLM 边界 mock，
// 业务链路真实执行——momo-test-rules mock 收窄）
vi.mock('../../src/main/agent/llm-provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/llm-provider')>();
  return { ...actual, createLLMProvider: vi.fn() };
});

const tmpRoot = path.join(os.tmpdir(), `onboarding-gen-${Date.now()}`);

const VALID_YAML = `
apiVersion: v1
kind: AgentDefinition
metadata:
  name: 需求讨论师
  slug: requirement-analyst
  version: 1.0.0
  description: 帮用户梳理需求
spec:
  type: standalone
  runtime: declarative
  declarative:
    systemPrompt: "你是需求分析师"
    model:
      provider: anthropic
      model: claude-3-5-sonnet
  defaultTools:
    - kind: builtin
      ref: read_file
`;

/** LLMResponse 形状保真（mock 边界与真实一致） */
function llmReply(content: string): LLMResponse {
  return { content, toolCalls: [], finishReason: 'stop' };
}

const VALID_PLAN_JSON = JSON.stringify({
  agents: [
    { kind: 'preset', slug: 'requirement-analyst', reason: '梳理需求', mcps: [], skills: [] },
  ],
  defaultAgentIndex: 0,
});

function seedProvider(): void {
  getDb().prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default, created_at, platform, preset_key)
     VALUES ('prov-1', '测试供应商', 'https://api.test/v1', 'provider.prov-1.api_key', NULL, 1, datetime('now'), 'openai', NULL)`,
  ).run();
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  // keychain 注入（memory/extraction.test.ts 同款惯例）：prov-1 的 key 恒可解析
  setKeychainImpl({
    async getSecret(key: string) {
      return key === 'provider.prov-1.api_key' ? 'sk-test' : null;
    },
    async setSecret() {},
    async deleteSecret() {},
  });
  const agentDir = path.join(tmpRoot, 'agents');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'requirement-analyst.yaml'), VALID_YAML, 'utf-8');
  setBuiltinAgentsDir(agentDir);
  seedProvider();
});

afterEach(() => {
  closeDb();
  setBuiltinAgentsDir(null);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('stripJsonFence', () => {
  it('剥离 ```json 围栏', () => {
    expect(stripJsonFence('```json\n{"a":1}\n```')).toBe('{"a":1}');
  });
  it('无围栏原样返回', () => {
    expect(stripJsonFence('{"a":1}')).toBe('{"a":1}');
  });
  it('前后杂文取首个 { 到末个 } 的片段', () => {
    expect(stripJsonFence('好的，这是方案：{"a":1} 以上')).toBe('{"a":1}');
  });
});

describe('buildPlanPrompt', () => {
  it('系统指令含 schema 描述与硬性规则，上下文含预制/MCP/skill 白名单，用户消息含需求', () => {
    const { system, user } = buildPlanPrompt({
      requirement: '我要写周报',
      presets: [
        {
          slug: 'requirement-analyst',
          name: '需求讨论师',
          description: '梳理需求',
          systemPrompt: '',
          tools: [],
          mcps: [],
          skills: [],
          iconEmoji: '📋',
        },
      ],
      mcpNames: ['filesystem'],
      skills: [{ slug: 'doc-writer', name: '文档写手', description: '写文档' }],
    });
    expect(system).toContain('JSON');
    expect(system).toContain('preset');
    expect(system).toContain('filesystem');
    expect(user).toContain('我要写周报');
  });
});

describe('generateOnboardingPlan', () => {
  const baseInput = { requirement: '帮我做需求分析', providerId: 'prov-1', modelId: 'glm-test' };

  it('合法 JSON 直接产出方案', async () => {
    const deps: PlanDeps = { callLlm: async () => llmReply(VALID_PLAN_JSON) };
    const { plan } = await generateOnboardingPlan(baseInput, deps);
    expect(plan.agents[0]).toMatchObject({ kind: 'preset', slug: 'requirement-analyst' });
  });

  it('围栏包裹的 JSON 可解析（Review Focus 1）', async () => {
    const deps: PlanDeps = {
      callLlm: async () => llmReply('```json\n' + VALID_PLAN_JSON + '\n```'),
    };
    const { plan } = await generateOnboardingPlan(baseInput, deps);
    expect(plan.agents.length).toBe(1);
  });

  it('第一轮解析失败 → 静默修复一轮成功', async () => {
    let calls = 0;
    const deps: PlanDeps = {
      callLlm: async () => {
        calls += 1;
        return calls === 1 ? llmReply('我觉得你应该自己配') : llmReply(VALID_PLAN_JSON);
      },
    };
    const { plan } = await generateOnboardingPlan(baseInput, deps);
    expect(calls).toBe(2);
    expect(plan.agents.length).toBe(1);
  });

  it('两轮失败 → 中文错误上抛', async () => {
    const deps: PlanDeps = { callLlm: async () => llmReply('仍然不是 JSON') };
    await expect(generateOnboardingPlan(baseInput, deps)).rejects.toThrow('格式无效');
  });

  it('供应商不存在 → 中文错误（Review Focus 3）', async () => {
    const deps: PlanDeps = { callLlm: async () => llmReply(VALID_PLAN_JSON) };
    await expect(
      generateOnboardingPlan({ ...baseInput, providerId: 'ghost' }, deps),
    ).rejects.toThrow('供应商不存在');
  });

  it('API key 为空 → 中文错误，不产生半配置（Review Focus 3 另一半）', async () => {
    // 覆盖 keychain stub：prov-1 的 key 解析为 null
    setKeychainImpl({
      async getSecret() {
        return null;
      },
      async setSecret() {},
      async deleteSecret() {},
    });
    const deps: PlanDeps = { callLlm: async () => llmReply(VALID_PLAN_JSON) };
    await expect(generateOnboardingPlan(baseInput, deps)).rejects.toThrow('API key 未配置');
  });

  it('需求超 4000 字符截断（Review Focus 6）', async () => {
    let seen = '';
    const deps: PlanDeps = {
      callLlm: async (messages) => {
        seen = messages.map((m) => m.content).join('\n');
        return llmReply(VALID_PLAN_JSON);
      },
    };
    await generateOnboardingPlan({ ...baseInput, requirement: '长'.repeat(5000) }, deps);
    expect(seen.includes('长'.repeat(4000))).toBe(true);
    expect(seen.includes('长'.repeat(4001))).toBe(false);
  });
});

describe('默认 LLM 链路（D1 超时链修复，验收报告 2026-10-31 D1）', () => {
  const mockCreate = vi.mocked(createLLMProvider);
  const glmInput = { requirement: '做游戏设计', providerId: 'prov-glm', modelId: 'glm-5.3-flash' };

  /** 录制型 provider：chat 按脚本返回；chatStream 不会被调到（防御性提供） */
  function recorderProvider(chatImpl: LLMProvider['chat']): LLMProvider {
    return {
      chat: chatImpl,
      async *chatStream() {
        yield { type: 'done' as const, finishReason: 'stop' as const };
      },
    };
  }

  beforeEach(() => {
    mockCreate.mockReset();
    // zhipu 预设供应商（真方言链：toggle-effort + GLM5 effort 型）
    getDb()
      .prepare(
        `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default, created_at, platform, preset_key)
         VALUES ('prov-glm', '智谱 GLM', 'https://open.bigmodel.cn/api/paas/v4', 'provider.prov-glm.api_key', NULL, 0, datetime('now'), 'openai', 'zhipu')`,
      )
      .run();
    setKeychainImpl({
      async getSecret(key: string) {
        return key.startsWith('provider.') ? 'sk-test' : null;
      },
      async setSecret() {},
      async deleteSecret() {},
    });
  });

  it('显式关思考：经方言解析链传 mode=off（zhipu→toggle-effort 方言，方案生成是白名单选择题无思考增益）', async () => {
    mockCreate.mockImplementation(() =>
      recorderProvider(async () => llmReply(VALID_PLAN_JSON)),
    );
    await generateOnboardingPlan(glmInput);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    const [, apiKey, opts] = mockCreate.mock.calls[0]!;
    expect(apiKey).toBe('sk-test');
    expect(opts?.thinking).toEqual({
      wire: 'toggle-effort',
      kind: 'effort',
      mode: 'off',
      effort: null,
    });
    // 内网「仅流式」网关（400/11101）：后台方案生成同样强制流式传输
    expect(opts?.forceStreaming).toBe(true);
  });

  it('chat 调用携带 AbortSignal（超时中断的唯一通路——不再靠丢弃结果的 race）', async () => {
    let captured: unknown;
    mockCreate.mockImplementation(() =>
      recorderProvider(async (_m, _t, signal) => {
        captured = signal;
        return llmReply(VALID_PLAN_JSON);
      }),
    );
    await generateOnboardingPlan(glmInput);
    expect(captured).toBeInstanceOf(AbortSignal);
  });

  it('60s 超时 → 真 abort 底层请求 + 模型无关文案 + 日志落痕', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    let chatAborted = false;
    try {
      // 死等实现：唯一出路是被 signal abort——超时若只丢弃结果不中断，本用例挂死
      mockCreate.mockImplementation(() =>
        recorderProvider((_m, _t, signal) =>
          // 保真：真实 fetch 在 signal abort 时 reject——mock 同形（momo-test-rules 铁律 1）
          new Promise<LLMResponse>((_, reject) => {
            signal?.addEventListener('abort', () => {
              chatAborted = true;
              reject(new Error('aborted-by-test'));
            });
          }),
        ),
      );
      const p = generateOnboardingPlan(glmInput);
      const expectTimeout = expect(p).rejects.toThrow('AI 生成超时（60 秒）');
      await vi.advanceTimersByTimeAsync(60_000);
      await expectTimeout;
      expect(chatAborted, '超时必须真中断底层请求（abort 传导到 chat）').toBe(true);
      expect(warnSpy).toHaveBeenCalled();
      const err = await p.catch((e: unknown) => e);
      expect(err instanceof Error && err.message.includes('转手动配置')).toBe(true);
      expect(err instanceof Error && err.message.includes('flash')).toBe(false);
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
    }
  });

  it('回归锁（spec §5.2 / N3）：供应商设为 stream_idle_timeout_sec = 30 或 0 时，createLLMProvider 第三参不含 streamIdleTimeoutMs（保持独立 60s 限时）', async () => {
    for (const sec of [30, 0]) {
      mockCreate.mockReset();
      getDb()
        .prepare('UPDATE model_providers SET stream_idle_timeout_sec = ? WHERE id = ?')
        .run(sec, 'prov-glm');
      mockCreate.mockImplementation(() =>
        recorderProvider(async () => llmReply(VALID_PLAN_JSON)),
      );
      await generateOnboardingPlan(glmInput);
      expect(mockCreate).toHaveBeenCalledTimes(1);
      const [, , opts] = mockCreate.mock.calls[0]!;
      expect(opts).toBeDefined();
      expect(Object.prototype.hasOwnProperty.call(opts, 'streamIdleTimeoutMs')).toBe(false);
      expect(opts?.streamIdleTimeoutMs).toBeUndefined();
    }
  });
});
