// fetchRemoteModels 行为测试（真实 DB + 内存 keychain + mock global.fetch）：
//   - 成功：GET {baseUrl}/models + Bearer keychain key，解析 data[] → RemoteModelHint
//   - 401 / 非 JSON / 坏形状（data 非数组 / 条目缺 id）→ 抛错
//   - 协议白名单外拒绝；非本机 http 放行（2026-11-10 与 testConnection 同步放宽，安全提醒不阻断）
//   - ghost provider → 供应商不存在
//   - 远端能力标注（kind 能力位 spec §6.1）：architecture modality / 名字正则兜底 / 坏形状忽略
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import {
  createProvider,
  fetchRemoteModels,
  type RemoteModelHint,
} from '../../src/main/agent/provider-crud';

const tmpRoot = path.join(os.tmpdir(), `ap-provider-fetch-models-${Date.now()}`);
const memStore = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) { memStore.set(k, v); },
  async getSecret(k) { return memStore.get(k) ?? null; },
  async deleteSecret(k) { memStore.delete(k); },
};
const fetchMock = vi.fn();

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  fetchMock.mockReset();
  global.fetch = fetchMock as never;
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

describe('fetchRemoteModels 成功路径', () => {
  it('GET {baseUrl}/models 携带 Bearer key，解析 data[] 返回 RemoteModelHint 数组', async () => {
    const p = await createProvider({
      name: 'GLM', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test',
    });
    fetchMock.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ data: [{ id: 'glm-5.3' }, { id: 'glm-5.2' }] }),
    });
    const models = await fetchRemoteModels(p.id);
    expect(models).toEqual([
      { id: 'glm-5.3', kind: null, vision: null },
      { id: 'glm-5.2', kind: null, vision: null },
    ]);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.example.com/v1/models');
    const opts = fetchMock.mock.calls[0]![1] as { headers: Record<string, string> };
    expect(opts.headers.Authorization).toBe('Bearer sk-test');
  });

  it('baseUrl 尾斜杠被裁掉后再拼 /models（镜像 testConnection 的 URL 构造）', async () => {
    const p = await createProvider({ name: 'A', baseUrl: 'https://x.example.com/custom/', apiKey: 'k' });
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [] }) });
    await fetchRemoteModels(p.id);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://x.example.com/custom/models');
  });

  it('本机回环 http 放行（本地 Ollama 等无 https 场景）', async () => {
    const p = await createProvider({ name: 'Ollama', baseUrl: 'http://localhost:11434/v1', apiKey: 'k' });
    fetchMock.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ data: [{ id: 'llama3' }] }),
    });
    const models = await fetchRemoteModels(p.id);
    expect(models).toEqual([{ id: 'llama3', kind: null, vision: null }]);
    expect(fetchMock.mock.calls[0]![0]).toBe('http://localhost:11434/v1/models');
  });
});

describe('fetchRemoteModels 失败路径', () => {
  it('HTTP 401 → 抛 HTTP 401', async () => {
    const p = await createProvider({ name: 'A', baseUrl: 'https://x.example.com', apiKey: 'bad' });
    fetchMock.mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
    await expect(fetchRemoteModels(p.id)).rejects.toThrow(/HTTP 401/);
  });

  it('非 JSON 响应 → 抛解析错误', async () => {
    const p = await createProvider({ name: 'A', baseUrl: 'https://x.example.com', apiKey: 'k' });
    fetchMock.mockResolvedValue({
      ok: true, status: 200,
      json: async () => { throw new SyntaxError('Unexpected token <'); },
    });
    await expect(fetchRemoteModels(p.id)).rejects.toThrow(/JSON/);
  });

  it('data 非数组 → 抛格式错误', async () => {
    const p = await createProvider({ name: 'A', baseUrl: 'https://x.example.com', apiKey: 'k' });
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: 'nope' }) });
    await expect(fetchRemoteModels(p.id)).rejects.toThrow();
  });

  it('data 条目缺字符串 id → 抛格式错误', async () => {
    const p = await createProvider({ name: 'A', baseUrl: 'https://x.example.com', apiKey: 'k' });
    fetchMock.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ data: [{ object: 'model' }] }),
    });
    await expect(fetchRemoteModels(p.id)).rejects.toThrow();
  });

  it('网络异常向上传播', async () => {
    const p = await createProvider({ name: 'A', baseUrl: 'https://x.example.com', apiKey: 'k' });
    fetchMock.mockRejectedValue(new Error('ETIMEDOUT'));
    await expect(fetchRemoteModels(p.id)).rejects.toThrow(/ETIMEDOUT/);
  });
});

describe('fetchRemoteModels SSRF 防护（镜像 testConnection 校验）', () => {
  // 2026-11-10 放宽：内网 oneapi/本地中转常见纯 http——放行拉取（与 testConnection 同姿态）
  it('非本机 http 地址 → 放行拉取（安全提醒不阻断）', async () => {
    const p = await createProvider({ name: 'A', baseUrl: 'http://192.168.1.5:8080/v1', apiKey: 'k' });
    fetchMock.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: [{ id: 'qwen-max' }] }),
    });
    await expect(fetchRemoteModels(p.id)).resolves.toEqual([
      { id: 'qwen-max', kind: null, vision: null },
    ]);
  });

  it('baseUrl 非 http(s) scheme → 抛错', async () => {
    const p = await createProvider({ name: 'A', baseUrl: 'ftp://x.example.com', apiKey: 'k' });
    await expect(fetchRemoteModels(p.id)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('fetchRemoteModels 前置校验', () => {
  it('供应商不存在 → 抛错', async () => {
    await expect(fetchRemoteModels('ghost-provider')).rejects.toThrow(/供应商不存在/);
  });
});

// ─── 远端能力标注（kind 能力位 spec §6.1）─────────────────────────────────
// 远端标注是「尽力而为」层：识别得了的字段取真值，识别不了的一律 null（不猜），
// 由后端 resolve 链（预设表 → 名字正则 → 缺省 chat）兜底。
describe('fetchRemoteModels 远端能力标注（spec §6.1）', () => {
  let seq = 0;
  /** 用给定 data 数组跑一次拉取（每次新建供应商：供应商名唯一，故带自增后缀） */
  async function fetchWith(data: unknown[]): Promise<RemoteModelHint[]> {
    const p = await createProvider({
      name: `R-${++seq}`, baseUrl: 'https://openrouter.example.com/api/v1', apiKey: 'k',
    });
    fetchMock.mockResolvedValue({
      ok: true, status: 200, json: async () => ({ data }),
    });
    return fetchRemoteModels(p.id);
  }

  it('OpenRouter：output_modalities 含 embeddings → kind=embedding（名字无特征也判得出）', async () => {
    const hints = await fetchWith([
      { id: 'acme/vector-3', architecture: { output_modalities: ['text', 'embeddings'] } },
    ]);
    // 同一列表里 embeddings 与 text 并存 → 取更具体的 embeddings
    expect(hints).toEqual([{ id: 'acme/vector-3', kind: 'embedding', vision: null }]);
  });

  it('OpenRouter：output_modalities 含 rerank → kind=rerank', async () => {
    const hints = await fetchWith([
      { id: 'acme/rank-v2', architecture: { output_modalities: ['rerank'] } },
    ]);
    expect(hints).toEqual([{ id: 'acme/rank-v2', kind: 'rerank', vision: null }]);
  });

  it('OpenRouter：output_modalities 仅 text → kind=chat', async () => {
    const hints = await fetchWith([
      { id: 'acme/rank-v2', architecture: { output_modalities: ['text'] } },
    ]);
    expect(hints).toEqual([{ id: 'acme/rank-v2', kind: 'chat', vision: null }]);
  });

  it('OpenRouter：architecture 结论压过名字正则（text-embedding-* 带 text → chat）', async () => {
    const hints = await fetchWith([
      { id: 'text-embedding-3-large', architecture: { output_modalities: ['text'] } },
    ]);
    expect(hints[0]).toEqual({ id: 'text-embedding-3-large', kind: 'chat', vision: null });
  });

  it('input_modalities 含 image → vision=true；不含 image → null（不猜 false）', async () => {
    const hints = await fetchWith([
      {
        id: 'acme/multi',
        architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
      },
      { id: 'acme/text-only', architecture: { input_modalities: ['text'] } },
    ]);
    expect(hints).toEqual([
      { id: 'acme/multi', kind: 'chat', vision: true },
      { id: 'acme/text-only', kind: null, vision: null },
    ]);
  });

  it('无能力字段端点（OpenAI 官方 / 智谱 / DeepSeek 形态）→ kind 走名字正则兜底', async () => {
    const hints = await fetchWith([
      { id: 'gpt-4o' },
      { id: 'text-embedding-3-large' },
      { id: 'bge-reranker-v2-m3' },
    ]);
    expect(hints).toEqual([
      // 名字无强特征词 → 不猜（缺省 chat 由 resolve 链给）
      { id: 'gpt-4o', kind: null, vision: null },
      { id: 'text-embedding-3-large', kind: 'embedding', vision: null },
      { id: 'bge-reranker-v2-m3', kind: 'rerank', vision: null },
    ]);
  });

  it('architecture 取坏形状（null / 非对象 / 字段非数组 / 元素非字符串）→ 全 null 不炸', async () => {
    const hints = await fetchWith([
      { id: 'm-1', architecture: null },
      { id: 'm-2', architecture: 'nope' },
      { id: 'm-3', architecture: { output_modalities: 'text' } },
      { id: 'm-4', architecture: { output_modalities: [null, 42], input_modalities: {} } },
    ]);
    expect(hints).toEqual([
      { id: 'm-1', kind: null, vision: null },
      { id: 'm-2', kind: null, vision: null },
      { id: 'm-3', kind: null, vision: null },
      { id: 'm-4', kind: null, vision: null },
    ]);
  });

  // Review Focus 1：各家兼容层质量参差——data 条目可能是 null / 非对象。
  // 能力字段解析对这类条目跳过（无从解析），带字符串 id 的条目照常解析；
  // 「对象条目缺字符串 id」仍维持现状抛错（不是容忍项，见下方失败路径用例）。
  it('data 含 null / 非对象条目 → 跳过且不炸，带 id 的条目正常解析', async () => {
    const hints = await fetchWith([
      null,
      'nope',
      42,
      { id: 'acme/vector-3', architecture: { output_modalities: ['embeddings'] } },
    ]);
    expect(hints).toEqual([{ id: 'acme/vector-3', kind: 'embedding', vision: null }]);
  });

  it('data 全为 null / 非对象条目 → 空数组（不炸）', async () => {
    await expect(fetchWith([null, undefined, 'x', 0, false])).resolves.toEqual([]);
  });

  it('对象条目缺字符串 id（含空串 / 非字符串）→ 维持现状抛错', async () => {
    await expect(fetchWith([{ id: 'ok' }, { object: 'model' }])).rejects.toThrow(/缺少字符串 id/);
    await expect(fetchWith([{ id: '' }])).rejects.toThrow(/缺少字符串 id/);
    await expect(fetchWith([{ id: 123 }])).rejects.toThrow(/缺少字符串 id/);
  });
});
