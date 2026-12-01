// electron/tests/agent/provider-crud-presets.test.ts
//
// migration v31 三列 + 预设种子 + thinking_json 读写 + listModels 富化（spec §3/§6/§7.2）。
// DB 隔离沿用仓库既定模式：AP_USER_DATA_DIR 临时目录 + getDb() 单例 + closeDb() 复位。
// keychain mock：createProvider 走 setSecret，测试环境无 keytar。
// 2026-12-01 增补（kind 能力位 spec §5.2/§5.5）：resolveModelKind 四层链（DB 路径，
// 真实预设表）+ resolveKindFromContext 内核纯函数的层序 / 脏值形态 + listProviderModels
// 的 kind / kindOverride / effectiveVision 富化。预设表层不 mock——与正则结论相反的
// 条目只在纯函数层用手搓 PresetModel 造（评审 fix loop 1：撤文件级 vi.mock）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('../../src/main/storage/keychain', () => ({
  setSecret: vi.fn(async () => undefined),
  getSecret: vi.fn(async () => null),
  deleteSecret: vi.fn(async () => undefined),
}));

import type { ModelKind, PresetModel } from '../../src/main/llm/provider-presets';
import { getProviderPreset } from '../../src/main/llm/provider-presets';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  createProvider,
  listProviders,
  listProviderModels,
  resolveKindFromContext,
  resolveModelKind,
  setProviderModelThinking,
  seedPresetModels,
} from '../../src/main/agent/provider-crud';
import { resolveVisionCapability } from '../../src/main/agent/spawn-helpers';

const tmpRoot = path.join(os.tmpdir(), `ap-provider-presets-${Date.now()}-${process.pid}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('migration v31：三列可空，老行零破坏', () => {
  it('直接 SQL 插入老形状 provider 行可读回 presetKey=null', () => {
    getDb().prepare(
      `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default, platform)
       VALUES ('p1', 'T', 'https://api.test.com', 'ref', NULL, 0, 'openai')`,
    ).run();
    expect(listProviders()[0]!.presetKey).toBeNull();
  });
});

describe('createProvider(presetKey)：种子模型幂等写入', () => {
  it('预设模型全部 enabled 落库；context_window 列保持 NULL；重复种子不覆盖用户改动', async () => {
    const p = await createProvider({
      name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      apiKey: 'k', platform: 'openai', presetKey: 'zhipu',
    });
    expect(p.presetKey).toBe('zhipu');
    const models = listProviderModels(p.id);
    expect(models.map((m) => m.modelId)).toContain('glm-5.3');
    expect(models.every((m) => m.enabled)).toBe(true);
    // 种子行 context_window 列保持 NULL（走预设表 resolve，spec §2.2）
    expect(models.find((m) => m.modelId === 'glm-5.3')!.contextWindow).toBeNull();

    // 用户禁用某模型后重跑种子：不覆盖（INSERT OR IGNORE 幂等）
    getDb().prepare(
      `UPDATE provider_models SET enabled = 0 WHERE provider_id = ? AND model_id = 'glm-4.6'`,
    ).run(p.id);
    seedPresetModels(p.id, 'zhipu');
    expect(listProviderModels(p.id).find((m) => m.modelId === 'glm-4.6')!.enabled).toBe(false);
  });

  it('未知 presetKey 抛错', () => {
    expect(() => seedPresetModels('p-x', 'nope')).toThrow(/未知供应商预设/);
  });

  it('未知 presetKey 在写库前拒绝——不留孤儿行', async () => {
    await expect(
      createProvider({ name: 'T', baseUrl: 'https://api.test.com', apiKey: 'k', platform: 'openai', presetKey: 'nope' }),
    ).rejects.toThrow(/未知供应商预设/);
    expect((await import('../../src/main/agent/provider-crud')).listProviders()).toHaveLength(0);
  });
});

describe('setProviderModelThinking：形状校验与读写往返', () => {
  it('合法配置落库并可读回；null 清除；非法 mode 拒绝', async () => {
    const p = await createProvider({ name: 'T', baseUrl: 'https://api.test.com', apiKey: 'k', platform: 'openai' });
    getDb().prepare(
      `INSERT INTO provider_models (provider_id, model_id, enabled, added_at) VALUES (?, 'glm-5.3', 1, 1)`,
    ).run(p.id);

    setProviderModelThinking(p.id, 'glm-5.3', { mode: 'on', effort: 'high' });
    expect(listProviderModels(p.id)[0]!.thinkingJson).toEqual({ mode: 'on', effort: 'high' });

    setProviderModelThinking(p.id, 'glm-5.3', null);
    expect(listProviderModels(p.id)[0]!.thinkingJson).toBeNull();

    expect(() => setProviderModelThinking(p.id, 'glm-5.3', { mode: 'bad' as 'on', effort: null })).toThrow();
  });
});

describe('listProviderModels 富化：reasoning + effectiveWindow（服务端单点 resolve，spec §6）', () => {
  it('预设供应商：presetKey 命中预设表能力；effectiveWindow 走预设数字', async () => {
    const p = await createProvider({
      name: 'T', baseUrl: 'https://api.test.com', apiKey: 'k',
      platform: 'openai', presetKey: 'moonshot',
    });
    const k3 = listProviderModels(p.id).find((m) => m.modelId === 'kimi-k3')!;
    expect(k3.reasoning).toEqual({ kind: 'effort', values: ['low', 'high', 'max'], default: 'max' });
    expect(k3.effectiveWindow).toBe(1_000_000);
  });

  it('自定义供应商：无 presetKey → 正则目录兜底；未知模型 → none / null', async () => {
    const p = await createProvider({ name: 'T', baseUrl: 'https://api.test.com', apiKey: 'k', platform: 'openai' });
    getDb().prepare(
      `INSERT INTO provider_models (provider_id, model_id, enabled, added_at) VALUES (?, 'glm-4.6', 1, 1)`,
    ).run(p.id);
    getDb().prepare(
      `INSERT INTO provider_models (provider_id, model_id, enabled, added_at) VALUES (?, 'my-model', 1, 2)`,
    ).run(p.id);
    const models = listProviderModels(p.id);
    expect(models.find((m) => m.modelId === 'glm-4.6')!.reasoning).toEqual({ kind: 'toggle' });
    expect(models.find((m) => m.modelId === 'glm-4.6')!.effectiveWindow).toBe(200_000);
    expect(models.find((m) => m.modelId === 'my-model')!.reasoning).toEqual({ kind: 'none' });
    expect(models.find((m) => m.modelId === 'my-model')!.effectiveWindow).toBeNull();
  });

  it('用户覆盖列优先于预设表（effectiveWindow）', async () => {
    const p = await createProvider({
      name: 'T', baseUrl: 'https://api.test.com', apiKey: 'k',
      platform: 'openai', presetKey: 'zhipu',
    });
    getDb().prepare(
      `UPDATE provider_models SET context_window = 131072 WHERE provider_id = ? AND model_id = 'glm-4.6'`,
    ).run(p.id);
    expect(listProviderModels(p.id).find((m) => m.modelId === 'glm-4.6')!.effectiveWindow).toBe(131_072);
  });
});

// ─── kind 能力位（spec 2026-12-01-model-kind-capability-design §5.2 / §5.5）────
// resolve 四层链：provider_models.kind 列 → 预设表 PresetModel.kind → 名字正则
// lookupKindByName → 缺省 'chat'。层序与脏值形态在内核纯函数上直接断言（零 mock，
// 手搓 PresetModel 造「预设与正则结论相反」的条目——真实预设表里没有这种条目，
// DB 路径造不出来）；DB 入口 resolveModelKind / listProviderModels 用真实预设表
// 各断言自己那层接线。预设条目查找两入口共用一对私有函数（presetForProvider /
// findPresetModel），接线只写一处——列表路径的 effectiveVision 种子行用例
// （列 NULL + 预设 vision:true → true）是它在真实数据上的证明。
describe('resolveKindFromContext：resolve 内核纯函数的层序（spec §5.2）', () => {
  const presetEntry = (kind?: ModelKind): PresetModel => ({
    id: 'preset-entry', contextWindow: 1_000, outputTokens: 1_000, reasoning: { kind: 'none' },
    ...(kind ? { kind } : {}),
  });
  // 无特征名：正则判不出
  const plain = 'vendor-plain-model';
  // 强特征名：正则判 embedding
  const embedNamed = 'text-embedding-3-small';

  it('层序：列值压预设 → 预设压正则 → 预设未标注落正则 → 三层无结论缺省 chat', () => {
    // 列值压预设（双向：显式 rerank 压过预设 chat，显式 chat 压过预设 rerank）
    expect(resolveKindFromContext('rerank', presetEntry('chat'), plain)).toBe('rerank');
    expect(resolveKindFromContext('chat', presetEntry('rerank'), plain)).toBe('chat');
    // 预设压正则：名字正则判 embedding，预设说 chat → chat；正则判不出，预设说 rerank → rerank
    expect(resolveKindFromContext(null, presetEntry('chat'), embedNamed)).toBe('chat');
    expect(resolveKindFromContext(null, presetEntry('rerank'), plain)).toBe('rerank');
    // 预设条目未标注 = 本层无结论（不是「命中即 chat」）→ 落正则层
    expect(resolveKindFromContext(null, presetEntry(), embedNamed)).toBe('embedding');
    expect(resolveKindFromContext(null, presetEntry(), plain)).toBe('chat');
    // 无预设条目 → 直接正则层
    expect(resolveKindFromContext(null, null, embedNamed)).toBe('embedding');
    expect(resolveKindFromContext(null, null, 'jina-reranker-v2')).toBe('rerank');
    // 三层无结论 → 缺省 chat
    expect(resolveKindFromContext(null, null, plain)).toBe('chat');
  });

  it('脏值形态（DB 路径造不出）：列缺失 undefined / 非字符串列值 / 预设显式 kind: undefined 键——一律视同 NULL 走链', () => {
    // 列缺失（未跑 092 的库，SELECT 无 kind 列读出 undefined）：视同 NULL
    expect(resolveKindFromContext(undefined, presetEntry('rerank'), plain)).toBe('rerank');
    expect(resolveKindFromContext(undefined, null, embedNamed)).toBe('embedding');
    expect(resolveKindFromContext(undefined, null, plain)).toBe('chat');
    // 非字符串列值：数字 / 布尔 / 对象 / 数组——不得靠 typeof 碰巧相等或 toString 混进值域
    for (const dirty of [0, 1, true, { kind: 'chat' }, ['chat']]) {
      expect(resolveKindFromContext(dirty, presetEntry('rerank'), plain)).toBe('rerank');
      expect(resolveKindFromContext(dirty, null, plain)).toBe('chat');
    }
    // 预设条目带显式 kind: undefined 键：与未标注同义，不是「有键就有结论」
    const explicitUndefined: PresetModel = { ...presetEntry(), kind: undefined };
    expect('kind' in explicitUndefined).toBe(true);
    expect(resolveKindFromContext(null, explicitUndefined, embedNamed)).toBe('embedding');
    expect(resolveKindFromContext(null, explicitUndefined, plain)).toBe('chat');
  });
});

describe('resolveModelKind：DB 入口的四层 resolve 链（spec §5.2，真实预设表）', () => {
  const zhipu = {
    name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: 'k', platform: 'openai' as const, presetKey: 'zhipu',
  };

  it('列值压预设：预设判 embedding 的种子行，kind 列显式写 chat → chat（显式值双向生效）', async () => {
    const p = await createProvider(zhipu);
    // 种子行 kind=NULL：列层无结论，走到预设层
    expect(resolveModelKind(p.id, 'embedding-3')).toBe('embedding');
    getDb().prepare(
      `UPDATE provider_models SET kind = 'chat' WHERE provider_id = ? AND model_id = 'embedding-3'`,
    ).run(p.id);
    expect(resolveModelKind(p.id, 'embedding-3')).toBe('chat');
    // 反向：chat 条目显式写 rerank 同样压过预设
    getDb().prepare(
      `UPDATE provider_models SET kind = 'rerank' WHERE provider_id = ? AND model_id = 'glm-5.3'`,
    ).run(p.id);
    expect(resolveModelKind(p.id, 'glm-5.3')).toBe('rerank');
  });

  it('正则命中：无预设的供应商，embed 名 → embedding、rerank 名 → rerank', async () => {
    const p = await createProvider({ name: '自定义', baseUrl: 'https://api.test.com', apiKey: 'k', platform: 'openai' });
    // 已知限制（model-catalog lookupKindByName）：^bge- 锚不认 org 前缀名（如 BAAI/bge-m3），
    // 保守漏判为 null 走缺省 chat——属 T3 范畴，此处不锁
    getDb().prepare(
      `INSERT INTO provider_models (provider_id, model_id, enabled, added_at)
       VALUES (?, 'text-embedding-foo', 1, 1), (?, 'jina-reranker-v2', 1, 2), (?, 'bge-m3', 1, 3)`,
    ).run(p.id, p.id, p.id);
    expect(resolveModelKind(p.id, 'text-embedding-foo')).toBe('embedding');
    expect(resolveModelKind(p.id, 'jina-reranker-v2')).toBe('rerank');
    expect(resolveModelKind(p.id, 'bge-m3')).toBe('embedding');
  });

  it('缺省 chat：列 / 预设 / 正则三层都无结论', async () => {
    const custom = await createProvider({ name: '自定义', baseUrl: 'https://api.test.com', apiKey: 'k', platform: 'openai' });
    getDb().prepare(
      `INSERT INTO provider_models (provider_id, model_id, enabled, added_at) VALUES (?, 'my-model', 1, 1)`,
    ).run(custom.id);
    expect(resolveModelKind(custom.id, 'my-model')).toBe('chat');
    // 预设条目存在但未标注 kind、名字无特征 → 缺省
    const z = await createProvider(zhipu);
    expect(resolveModelKind(z.id, 'glm-5.3')).toBe('chat');
  });

  it('行不存在 = 无覆盖，照常走链不抛错：预设供应商未落行的条目走预设；ghost provider → chat', async () => {
    const z = await createProvider(zhipu);
    getDb().prepare(`DELETE FROM provider_models WHERE provider_id = ? AND model_id = 'embedding-3'`).run(z.id);
    expect(resolveModelKind(z.id, 'embedding-3')).toBe('embedding');
    expect(resolveModelKind('ghost-provider', 'text-embedding-foo')).toBe('embedding');
    expect(resolveModelKind('ghost-provider', 'anything')).toBe('chat');
  });
});

describe('listProviderModels 富化：kind / kindOverride / effectiveVision（spec §5.5）', () => {
  const zhipu = {
    name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: 'k', platform: 'openai' as const, presetKey: 'zhipu',
  };

  it('种子行（vision 列 NULL + 预设 vision:true）→ effectiveVision=true 且 vision=false（用户列 raw 语义保留）', async () => {
    const p = await createProvider(zhipu);
    const glm53 = listProviderModels(p.id).find((m) => m.modelId === 'glm-5.3')!;
    // vision 是用户覆盖列 raw（NULL → false），原语义不动
    expect(glm53.vision).toBe(false);
    // effectiveVision 是 resolve 生效值（列 NULL → 预设 vision:true）
    expect(glm53.effectiveVision).toBe(true);
    // 预设未标 vision 的条目：两层皆无 → false
    expect(listProviderModels(p.id).find((m) => m.modelId === 'glm-5.2')!.effectiveVision).toBe(false);
  });

  it('vision 列显式值双向压过预设（与 spawn 侧 resolveVisionCapability 同语义，独立实现）', async () => {
    const p = await createProvider(zhipu);
    // 预设 vision:true 的条目显式关；预设无 vision 的条目显式开
    getDb().prepare(`UPDATE provider_models SET vision = 0 WHERE provider_id = ? AND model_id = 'glm-5.3'`).run(p.id);
    getDb().prepare(`UPDATE provider_models SET vision = 1 WHERE provider_id = ? AND model_id = 'glm-5.2'`).run(p.id);
    const models = listProviderModels(p.id);
    const off = models.find((m) => m.modelId === 'glm-5.3')!;
    expect(off.vision).toBe(false);
    expect(off.effectiveVision).toBe(false);
    const on = models.find((m) => m.modelId === 'glm-5.2')!;
    expect(on.vision).toBe(true);
    expect(on.effectiveVision).toBe(true);
  });

  it('effectiveVision 与 spawn 侧 resolveVisionCapability 三态结果一致（防两份实现逐字拷贝漂移，终审 Minor #11）', async () => {
    const p = await createProvider(zhipu);
    const setVision = (modelId: string, v: 0 | 1 | null): void => {
      getDb()
        .prepare(`UPDATE provider_models SET vision = ? WHERE provider_id = ? AND model_id = ?`)
        .run(v, p.id, modelId);
    };
    const effective = (modelId: string): boolean =>
      listProviderModels(p.id).find((m) => m.modelId === modelId)!.effectiveVision;

    // 预设 vision:true 的行（glm-5.3）：NULL → 预设真 / 0 → 显式关 / 1 → 显式开
    for (const [v, expected] of [[null, true], [0, false], [1, true]] as const) {
      setVision('glm-5.3', v);
      expect(effective('glm-5.3')).toBe(expected);
      expect(resolveVisionCapability(p.id, 'glm-5.3')).toBe(expected);
    }
    // 预设无 vision 的行（glm-5.2）：NULL / 0 → 假 / 1 → 显式开
    for (const [v, expected] of [[null, false], [0, false], [1, true]] as const) {
      setVision('glm-5.2', v);
      expect(effective('glm-5.2')).toBe(expected);
      expect(resolveVisionCapability(p.id, 'glm-5.2')).toBe(expected);
    }
  });

  it('kind / kindOverride：预设条目 kind=embedding、kindOverride=null；列显式值时两者相等', async () => {
    const p = await createProvider({
      name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', platform: 'openai', presetKey: 'openai',
    });
    const pick = (id: string) => listProviderModels(p.id).find((m) => m.modelId === id)!;
    const emb = pick('text-embedding-3-small');
    expect(emb.kindOverride).toBeNull();
    expect(emb.kind).toBe('embedding');
    // 未标注的预设条目 → chat
    expect(pick('gpt-5.2').kind).toBe('chat');
    expect(pick('gpt-5.2').kindOverride).toBeNull();
    // 用户覆盖落列：kindOverride 透传、kind 跟随（列压预设）
    getDb().prepare(
      `UPDATE provider_models SET kind = 'chat' WHERE provider_id = ? AND model_id = 'text-embedding-3-small'`,
    ).run(p.id);
    expect(pick('text-embedding-3-small').kindOverride).toBe('chat');
    expect(pick('text-embedding-3-small').kind).toBe('chat');
  });

  it('自定义供应商：正则层结论进 kind（embed 名 → embedding），kindOverride=null', async () => {
    const p = await createProvider({ name: '自定义', baseUrl: 'https://api.test.com', apiKey: 'k', platform: 'openai' });
    getDb().prepare(
      `INSERT INTO provider_models (provider_id, model_id, enabled, added_at) VALUES (?, 'text-embedding-foo', 1, 1)`,
    ).run(p.id);
    const m = listProviderModels(p.id)[0]!;
    expect(m.kind).toBe('embedding');
    expect(m.kindOverride).toBeNull();
    // 自定义供应商无预设：effectiveVision 只看列（NULL → false）
    expect(m.effectiveVision).toBe(false);
  });

  it('预设序 × embedding 条目：含 embedding 的预设供应商仍按预设数组序返回，embedding / rerank 行不被剔除（D12 不破；过滤是 UI 职责）', async () => {
    for (const key of ['zhipu', 'openai', 'dashscope'] as const) {
      const p = await createProvider({
        name: `序-${key}`, baseUrl: 'https://api.test.com', apiKey: 'k', platform: 'openai', presetKey: key,
      });
      const preset = getProviderPreset(key)!;
      const models = listProviderModels(p.id);
      // 返回序 = 预设数组序（含 embedding / rerank 条目，一条不少、一位不挪）
      expect(models.map((m) => m.modelId)).toEqual(preset.models.map((m) => m.id));
      expect(models.some((m) => m.kind === 'embedding')).toBe(true);
      for (const m of preset.models) {
        expect(models.find((x) => x.modelId === m.id)!.kind).toBe(m.kind ?? 'chat');
      }
    }
    // dashscope 同时带 rerank 条目：列表层不按 kind 过滤
    const ds = (await listProviders()).find((x) => x.name === '序-dashscope')!;
    expect(listProviderModels(ds.id).map((m) => m.kind)).toContain('rerank');
  });
});
