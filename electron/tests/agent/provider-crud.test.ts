// provider CRUD 单测：用内存 keychain + 临时 DB，验证增删改查 + is_default 排他
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import {
  listProviders, createProvider, updateProvider, deleteProvider,
  setDefaultProvider, getProvider, markProviderVerified,
  listProviderModels, upsertProviderModel, parseMaxConcurrency, resolveModelKind,
} from '../../src/main/agent/provider-crud';

const tmpRoot = path.join(os.tmpdir(), `ap-provider-test-${Date.now()}`);
const memStore = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) { memStore.set(k, v); },
  async getSecret(k) { return memStore.get(k) ?? null; },
  async deleteSecret(k) { memStore.delete(k); },
};

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

describe('provider-crud', () => {
  it('createProvider 落库 + apiKey 入 keychain', async () => {
    runMigrations();
    const p = await createProvider({
      name: 'GLM', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      apiKey: 'sk-xxx', defaultModel: 'glm-5.2',
    });
    expect(p.name).toBe('GLM');
    expect(p.isDefault).toBe(false);
    // apiKey 入 keychain（key = provider.<id>.api_key）
    expect(memStore.get(`provider.${p.id}.api_key`)).toBe('sk-xxx');
    // 查询返回不含 apiKey
    expect(listProviders()).toHaveLength(1);
  });

  it('验收补修（2026-11-02）：createProvider 携带 defaultModel → provider_models 落行（自定义供应商不再空列表）', async () => {
    runMigrations();
    const p = await createProvider({
      name: '自定义网关', baseUrl: 'https://gw.example.com/v1', apiKey: 'k',
      defaultModel: 'my-model-x',
    });
    const models = listProviderModels(p.id);
    expect(models.map((m) => m.modelId)).toEqual(['my-model-x']);
    expect(models[0]!.enabled).toBe(true);
    expect(getProvider(p.id)!.defaultModel).toBe('my-model-x');
  });

  it('验收补修：createProvider 未携带 defaultModel → 不凭空造模型行（既有语义保持）', async () => {
    runMigrations();
    const p = await createProvider({ name: '裸建', baseUrl: 'u', apiKey: 'k' });
    expect(listProviderModels(p.id)).toEqual([]);
    expect(getProvider(p.id)!.defaultModel).toBeNull();
  });

  it('listProviders 不返回 apiKey', async () => {
    runMigrations();
    await createProvider({ name: 'A', baseUrl: 'u', apiKey: 'k' });
    const list = listProviders();
    expect(list[0]).not.toHaveProperty('apiKey');
  });

  it('setDefaultProvider 排他（仅一个 is_default=1）', async () => {
    runMigrations();
    const a = await createProvider({ name: 'A', baseUrl: 'u', apiKey: 'k', isDefault: true });
    const b = await createProvider({ name: 'B', baseUrl: 'u', apiKey: 'k' });
    setDefaultProvider(b.id);
    expect(getProvider(a.id)?.isDefault).toBe(false);
    expect(getProvider(b.id)?.isDefault).toBe(true);
  });

  it('updateProvider 仅在 apiKey 非空时更新 keychain', async () => {
    runMigrations();
    const p = await createProvider({ name: 'A', baseUrl: 'u', apiKey: 'old' });
    await updateProvider({ id: p.id, name: 'A2' }); // 不传 apiKey
    expect(memStore.get(`provider.${p.id}.api_key`)).toBe('old');
    expect(getProvider(p.id)?.name).toBe('A2');
    await updateProvider({ id: p.id, apiKey: 'new' });
    expect(memStore.get(`provider.${p.id}.api_key`)).toBe('new');
  });

  it('deleteProvider 删 DB + 删 keychain', async () => {
    runMigrations();
    const p = await createProvider({ name: 'A', baseUrl: 'u', apiKey: 'k' });
    await deleteProvider(p.id);
    expect(listProviders()).toHaveLength(0);
    expect(memStore.has(`provider.${p.id}.api_key`)).toBe(false);
  });

  it('createProvider name 唯一约束冲突抛错', async () => {
    runMigrations();
    await createProvider({ name: 'A', baseUrl: 'u', apiKey: 'k' });
    await expect(createProvider({ name: 'A', baseUrl: 'u', apiKey: 'k' })).rejects.toThrow();
  });
});

// 走查 2026-10-12 修复配套：D3 删除阻断 / D7 验证时刻 / D12 preset 序。
describe('provider-crud 走查修复（D3/D7/D12）', () => {
  function insertAgentDef(id: string, name: string, providerId: string): void {
    getDb().prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', ?, 'm', 1)`,
    ).run(id, name, id, providerId);
  }

  it('D3：供应商被 agent 定义引用时删除被阻断并列出引用方', async () => {
    runMigrations();
    const p = await createProvider({ name: 'GLM', baseUrl: 'u', apiKey: 'k' });
    insertAgentDef('def-1', 'Momo', p.id);
    insertAgentDef('def-2', 'Smith', p.id);
    await expect(deleteProvider(p.id)).rejects.toThrow(/Momo、Smith/);
    // 引用清空后删除放行（DB + keychain 均清）
    getDb().prepare('DELETE FROM agent_definitions WHERE model_provider_id = ?').run(p.id);
    await deleteProvider(p.id);
    expect(listProviders()).toHaveLength(0);
    expect(memStore.has(`provider.${p.id}.api_key`)).toBe(false);
  });

  it('D7：createProvider 默认未验证；verifiedAtCreation 记录时刻；markProviderVerified 回写', async () => {
    runMigrations();
    const a = await createProvider({ name: 'A', baseUrl: 'u', apiKey: 'k' });
    expect(a.lastVerifiedAt).toBeNull();
    const b = await createProvider({ name: 'B', baseUrl: 'u', apiKey: 'k', verifiedAtCreation: true });
    expect(b.lastVerifiedAt).toBeTruthy();
    expect(new Date(b.lastVerifiedAt!).getTime()).toBeGreaterThan(0);
    markProviderVerified(a.id);
    expect(getProvider(a.id)?.lastVerifiedAt).toBeTruthy();
  });

  it('D12：preset 供应商模型按预设数组序返回（同毫秒种子不再落字母序），自添模型排后', async () => {
    runMigrations();
    const p = await createProvider({ name: 'Z', baseUrl: 'u', apiKey: 'k', presetKey: 'zhipu' });
    const ids = listProviderModels(p.id).map((m) => m.modelId);
    // zhipu 预设序：5.3 系在前、4.x 在后、4.6v 视觉线、embedding-3 收尾
    // （kind 能力位补录的 embedding 条目排在预设数组末位——列表层不按 kind 剔除，过滤是 UI 职责）
    expect(ids[0]).toBe('glm-5.3');
    expect(ids.indexOf('glm-5.2')).toBeLessThan(ids.indexOf('glm-4.7'));
    expect(ids.indexOf('glm-4.6')).toBeLessThan(ids.indexOf('glm-4.5'));
    expect(ids.indexOf('glm-4.6v')).toBeLessThan(ids.indexOf('glm-4.6v-flash'));
    expect(ids[ids.length - 1]).toBe('embedding-3');
    // 用户自添模型（不在 preset 内）排预设模型之后
    upsertProviderModel(p.id, 'glm-custom-9');
    const withCustom = listProviderModels(p.id).map((m) => m.modelId);
    expect(withCustom[withCustom.length - 1]).toBe('glm-custom-9');
  });

  it('D12：无 preset 供应商保持 added_at 序（不受 preset 排序影响）', async () => {
    runMigrations();
    const p = await createProvider({ name: 'C', baseUrl: 'u', apiKey: 'k' });
    upsertProviderModel(p.id, 'm-early');
    upsertProviderModel(p.id, 'm-late');
    const ids = listProviderModels(p.id).map((m) => m.modelId);
    expect(ids.indexOf('m-early')).toBeLessThan(ids.indexOf('m-late'));
  });
});

// ─── 供应商并发上限（migration 088，spec docs/specs/2026-11-28-dispatch-provider-concurrency-design.md）───
// 校验单点 parseMaxConcurrency + create/update 三态 + 读链透出；
// 边界 0/64 与非法值 65/-1/小数/字符串/NaN 全覆盖（含 keychain 无孤儿副产物）。
describe('provider-crud 并发上限（migration 088）', () => {
  const base = {
    name: '并发上限供应商',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    apiKey: 'sk-xxx',
    platform: 'openai' as const,
  };

  it('createProvider 写入 maxConcurrency；缺省为 null', async () => {
    runMigrations();
    expect((await createProvider({ ...base, name: '并发5', maxConcurrency: 5 })).maxConcurrency).toBe(5);
    expect((await createProvider({ ...base, name: '并发缺省' })).maxConcurrency).toBeNull();
    // 显式 null 同缺省（创建即未设置，落 NULL）
    expect((await createProvider({ ...base, name: '并发空', maxConcurrency: null })).maxConcurrency).toBeNull();
  });

  it('updateProvider：数值写入，null 清空，undefined 不改', async () => {
    runMigrations();
    const p = await createProvider({ ...base, maxConcurrency: 5 });
    expect((await updateProvider({ id: p.id, maxConcurrency: 0 })).maxConcurrency).toBe(0);
    expect((await updateProvider({ id: p.id })).maxConcurrency).toBe(0);
    expect((await updateProvider({ id: p.id, maxConcurrency: null })).maxConcurrency).toBeNull();
  });

  it('parseMaxConcurrency：0–64 的整数通过，null 透传清空，其余抛错', () => {
    expect(parseMaxConcurrency(0)).toBe(0);
    expect(parseMaxConcurrency(64)).toBe(64);
    expect(parseMaxConcurrency(3)).toBe(3);
    expect(parseMaxConcurrency(null)).toBeNull();
    for (const bad of [65, -1, 2.5, '3', Number.NaN]) {
      expect(() => parseMaxConcurrency(bad)).toThrow('并发上限必须是 0–64 的整数（0 = 不限制）');
    }
  });

  it('listProviders / getProvider 透出 maxConcurrency', async () => {
    runMigrations();
    const p = await createProvider({ ...base, maxConcurrency: 7 });
    expect(getProvider(p.id)?.maxConcurrency).toBe(7);
    expect(listProviders().find((x) => x.id === p.id)?.maxConcurrency).toBe(7);
  });

  it('边界往返：createProvider 写 0 / 64 落库读回一致（0 = 不限制语义位）', async () => {
    runMigrations();
    const zero = await createProvider({ ...base, name: '边界0', maxConcurrency: 0 });
    const max = await createProvider({ ...base, name: '边界64', maxConcurrency: 64 });
    expect(getProvider(zero.id)?.maxConcurrency).toBe(0);
    expect(getProvider(max.id)?.maxConcurrency).toBe(64);
  });

  it('非法值在写库源头拒绝：create 不留行不留 keychain，update 不改原值', async () => {
    runMigrations();
    const rowsBefore = listProviders().length;
    const keysBefore = memStore.size;
    await expect(
      createProvider({ ...base, name: '坏值户', maxConcurrency: 65 }),
    ).rejects.toThrow('并发上限必须是 0–64 的整数（0 = 不限制）');
    expect(listProviders().length).toBe(rowsBefore);
    expect(memStore.size).toBe(keysBefore); // keychain 无孤儿密钥
    const p = await createProvider({ ...base, name: '存值户', maxConcurrency: 5 });
    await expect(
      updateProvider({ id: p.id, maxConcurrency: 2.5 }),
    ).rejects.toThrow('并发上限必须是 0–64 的整数（0 = 不限制）');
    expect(getProvider(p.id)?.maxConcurrency).toBe(5); // 原值未被坏值破坏
  });
});

// ─── kind 列读侧归一（kind 能力位 spec 2026-12-01 §5.2 Review Focus 2）────────
// migration 092 的 CHECK 由触发器模拟，写通道拒绝值域外的值；但外部工具直连
// SQLite 可以绕过触发器落脏值——读侧（rowToProviderModel / resolveModelKind）
// 对不在 MODEL_KINDS 内的列值一律按 NULL 处理走链（fail-safe），不透传给 UI。
describe('provider-crud kind 列读侧归一（migration 092）', () => {
  it('未知列值（摘触发器模拟外部工具直写）→ 归一 NULL 走 resolve 链：kindOverride=null、kind=预设结论', async () => {
    runMigrations();
    const p = await createProvider({ name: 'Z', baseUrl: 'u', apiKey: 'k', presetKey: 'zhipu' });
    const writeAudio = () =>
      getDb().prepare(`UPDATE provider_models SET kind = 'audio' WHERE provider_id = ? AND model_id = 'embedding-3'`).run(p.id);
    // 触发器在位时写侧拒绝坏值（证明下方必须摘触发器才能模拟绕过）
    expect(writeAudio).toThrow(/provider_models\.kind/);
    // 模拟外部工具直写：摘掉 UPDATE 触发器后落值域外的 'audio'
    // （本测试库逐用例销毁——afterEach closeDb + rmSync——触发器不复原）
    getDb().prepare('DROP TRIGGER trg_provider_models_kind_update').run();
    expect(writeAudio).not.toThrow();
    const m = listProviderModels(p.id).find((x) => x.modelId === 'embedding-3')!;
    expect(m.kindOverride).toBeNull();
    expect(m.kind).toBe('embedding'); // 归一 NULL → 预设层结论，不是把 'audio' 透传出去
    expect(resolveModelKind(p.id, 'embedding-3')).toBe('embedding');
  });
});
