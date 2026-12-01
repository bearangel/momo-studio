// provider-ipc handler 委托 + testConnection 成功/URL 构造测试。
// 与 provider-ipc.test.ts（仅测 testConnection 失败路径）互补。
import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';

const { ipcHandlers, crudMocks, fetchMock } = vi.hoisted(() => {
  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
  return {
    ipcHandlers,
    crudMocks: {
      listProviders: vi.fn(() => []),
      getProvider: vi.fn(() => null),
      createProvider: vi.fn(async () => ({ id: 'p1' })),
      updateProvider: vi.fn(async () => ({ id: 'p1' })),
      deleteProvider: vi.fn(async () => undefined),
      setDefaultProvider: vi.fn(() => undefined),
      getProviderApiKey: vi.fn(async () => 'sk-secret'),
      fetchRemoteModels: vi.fn(async () => ['m1', 'm2']),
      listProviderModels: vi.fn(() => []),
      upsertProviderModel: vi.fn(() => undefined),
      setProviderModelEnabled: vi.fn(() => undefined),
      setProviderModelKind: vi.fn(() => undefined),
      removeProviderModel: vi.fn(() => undefined),
    },
    fetchMock: vi.fn(),
  };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../src/main/agent/provider-crud', () => crudMocks);

import { registerProviderHandlers, testProviderConnection } from '../../src/main/agent/provider-ipc';

beforeEach(() => {
  ipcHandlers.clear();
  Object.values(crudMocks).forEach((m) => m.mockClear());
  fetchMock.mockReset();
  global.fetch = fetchMock as never;
  registerProviderHandlers();
});

describe('provider-ipc handler 注册', () => {
  it('注册全部 provider: 通道（含 kind 写通道）', () => {
    for (const ch of [
      'provider:list', 'provider:get', 'provider:create', 'provider:update',
      'provider:delete', 'provider:setDefault', 'provider:testConnection',
      'provider:getApiKey', 'provider:fetchModels', 'provider:listModels',
      'provider:addModel', 'provider:setModelEnabled', 'provider:removeModel',
      'provider:setModelKind',
    ]) {
      expect(ipcHandlers.has(ch)).toBe(true);
    }
  });
});

describe('provider-ipc CRUD 委托', () => {
  it('provider:list → listProviders()', () => {
    crudMocks.listProviders.mockReturnValueOnce([{ id: 'p1' }] as never);
    const res = ipcHandlers.get('provider:list')!();
    expect(crudMocks.listProviders).toHaveBeenCalled();
    expect(res).toEqual([{ id: 'p1' }]);
  });

  it('provider:get → getProvider(id)', () => {
    ipcHandlers.get('provider:get')!({} as never, 'p1');
    expect(crudMocks.getProvider).toHaveBeenCalledWith('p1');
  });

  it('provider:create → createProvider(input)（含 platform 透传）', async () => {
    const input = { name: 'X', baseUrl: 'u', apiKey: 'k', platform: 'anthropic' as const };
    const res = await ipcHandlers.get('provider:create')!({} as never, input);
    expect(crudMocks.createProvider).toHaveBeenCalledWith(input);
    expect(res).toEqual({ id: 'p1' });
  });

  it('provider:update → updateProvider(input)', async () => {
    const input = { id: 'p1', name: 'Y' };
    await ipcHandlers.get('provider:update')!({} as never, input);
    expect(crudMocks.updateProvider).toHaveBeenCalledWith(input);
  });

  it('provider:setDefault → setDefaultProvider(id)', () => {
    ipcHandlers.get('provider:setDefault')!({} as never, 'p1');
    expect(crudMocks.setDefaultProvider).toHaveBeenCalledWith('p1');
  });

  it('provider:getApiKey → getProviderApiKey(id)', async () => {
    const res = await ipcHandlers.get('provider:getApiKey')!({} as never, 'p1');
    expect(crudMocks.getProviderApiKey).toHaveBeenCalledWith('p1');
    expect(res).toBe('sk-secret');
  });

  it('provider:delete 触发 deleteProvider(id)（删 DB + keychain 的入口）', async () => {
    const res = await ipcHandlers.get('provider:delete')!({} as never, 'p1');
    // handler 即刻返回 { ok:true }（fire-and-forget）
    expect(res).toEqual({ ok: true });
    // 刷新挂起的 floating promise 后断言 deleteProvider 被调用
    await new Promise((r) => setTimeout(r, 0));
    expect(crudMocks.deleteProvider).toHaveBeenCalledWith('p1');
  });
});

describe('provider-ipc 模型列表通道（Task 6）', () => {
  it('provider:fetchModels → fetchRemoteModels(id) 返回 string[]', async () => {
    const res = await ipcHandlers.get('provider:fetchModels')!({} as never, 'p1');
    expect(crudMocks.fetchRemoteModels).toHaveBeenCalledWith('p1');
    expect(res).toEqual(['m1', 'm2']);
  });

  it('provider:listModels → listProviderModels(id)', () => {
    crudMocks.listProviderModels.mockReturnValueOnce([{ modelId: 'm1' }] as never);
    const res = ipcHandlers.get('provider:listModels')!({} as never, 'p1');
    expect(crudMocks.listProviderModels).toHaveBeenCalledWith('p1');
    expect(res).toEqual([{ modelId: 'm1' }]);
  });

  it('provider:addModel → upsertProviderModel(id, modelId)，返回 undefined（UI 靠 listModels 刷新）', async () => {
    const res = await ipcHandlers.get('provider:addModel')!({} as never, 'p1', 'm1');
    expect(crudMocks.upsertProviderModel).toHaveBeenCalledWith('p1', 'm1');
    expect(res).toBeUndefined();
  });

  // 拉取标注 hint（kind 能力位 spec §5.3）：无 hint 保持既有两参调用形态，
  // 带 hint 时透传到 upsert 的第五参（新行落值 / 既有行零写的判定在 crud 层）
  it('provider:addModel 带 hint → hint 透传到 upsertProviderModel', async () => {
    await ipcHandlers.get('provider:addModel')!({} as never, 'p1', 'text-embedding-3-large', {
      kind: 'embedding',
    });
    expect(crudMocks.upsertProviderModel).toHaveBeenCalledWith(
      'p1', 'text-embedding-3-large', undefined, undefined, { kind: 'embedding' },
    );
  });

  it('provider:setModelKind → setProviderModelKind(id, modelId, kind)，null（清除）原样透传', async () => {
    await ipcHandlers.get('provider:setModelKind')!({} as never, 'p1', 'm1', 'rerank');
    expect(crudMocks.setProviderModelKind).toHaveBeenCalledWith('p1', 'm1', 'rerank');
    await ipcHandlers.get('provider:setModelKind')!({} as never, 'p1', 'm1', null);
    expect(crudMocks.setProviderModelKind).toHaveBeenLastCalledWith('p1', 'm1', null);
  });

  it('provider:setModelEnabled → setProviderModelEnabled(id, modelId, enabled)', async () => {
    await ipcHandlers.get('provider:setModelEnabled')!({} as never, 'p1', 'm1', false);
    expect(crudMocks.setProviderModelEnabled).toHaveBeenCalledWith('p1', 'm1', false);
  });

  it('provider:removeModel → removeProviderModel(id, modelId)', async () => {
    await ipcHandlers.get('provider:removeModel')!({} as never, 'p1', 'm1');
    expect(crudMocks.removeProviderModel).toHaveBeenCalledWith('p1', 'm1');
  });
});

describe('provider-ipc testConnection 成功与 URL 构造', () => {
  it('HTTP 200 → ok:true', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    const r = await testProviderConnection({ baseUrl: 'https://x/v1', apiKey: 'k', model: 'm' });
    expect(r.ok).toBe(true);
  });

  it('baseUrl 以 /v1 结尾 → 直接拼 /chat/completions', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    await testProviderConnection({ baseUrl: 'https://x/v1', apiKey: 'k', model: 'm' });
    const calledUrl = fetchMock.mock.calls[0]![0] as string;
    expect(calledUrl).toBe('https://x/v1/chat/completions');
  });

  it('baseUrl 不以 /v1 结尾且带尾斜杠 → 裁掉尾斜杠后拼 /chat/completions（不自动补 /v1）', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    await testProviderConnection({ baseUrl: 'https://x/custom/', apiKey: 'k', model: 'm' });
    const calledUrl = fetchMock.mock.calls[0]![0] as string;
    expect(calledUrl).toBe('https://x/custom/chat/completions');
  });

  it('请求携带 Authorization: Bearer <apiKey>', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    await testProviderConnection({ baseUrl: 'https://x/v1', apiKey: 'sk-token', model: 'm' });
    const opts = fetchMock.mock.calls[0]![1] as { headers: Record<string, string> };
    expect(opts.headers.Authorization).toBe('Bearer sk-token');
  });
});

// ─── 并发上限契约（migration 088，spec 2026-11-28-dispatch-provider-concurrency）─────
// IPC 层对 renderer 的两件事：坏值 reject 校验原文案（不吞错不换形）、list 透出
// maxConcurrency 字段。校验单点在 provider-crud 写库前——本文件 crud 整模块 mock，
// 这两条经 vi.importActual 把真实现接入本次调用 + 真 SQLite（mock 造假会绕过校验，
// 违反 momo-test-rules 铁律 1）。真路径不触 keychain（坏值先抛、list 只读库）。
describe('provider-ipc 并发上限契约（migration 088）', () => {
  type CrudModule = typeof import('../../src/main/agent/provider-crud');
  let realCrud: CrudModule;
  const tmpRoot = path.join(os.tmpdir(), `ap-provider-ipc-mc-${Date.now()}`);

  beforeAll(async () => {
    realCrud = await vi.importActual<CrudModule>('../../src/main/agent/provider-crud');
  });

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

  it('provider:update 传非法 maxConcurrency → 以校验原文案 reject（不吞错）', async () => {
    getDb()
      .prepare(
        'INSERT INTO model_providers (id, name, base_url, api_key_ref) VALUES (?, ?, ?, ?)',
      )
      .run('p-mc-bad', '并发坏值户', 'https://x/v1', 'ref-bad');
    const input = { id: 'p-mc-bad', maxConcurrency: 99 };
    crudMocks.updateProvider.mockImplementationOnce(
      () => realCrud.updateProvider(input) as Promise<{ id: string }>,
    );
    await expect(ipcHandlers.get('provider:update')!({} as never, input)).rejects.toThrow(
      '并发上限必须是 0–64 的整数（0 = 不限制）',
    );
  });

  it('provider:list 读回项带 maxConcurrency 字段', () => {
    getDb()
      .prepare(
        'INSERT INTO model_providers (id, name, base_url, api_key_ref, max_concurrency) VALUES (?, ?, ?, ?, ?)',
      )
      .run('p-mc-list', '并发读回户', 'https://x/v1', 'ref-list', 7);
    crudMocks.listProviders.mockImplementationOnce(() => realCrud.listProviders() as never);
    const res = ipcHandlers.get('provider:list')!() as Array<{
      id: string;
      maxConcurrency?: unknown;
    }>;
    expect(res.find((p) => p.id === 'p-mc-list')?.maxConcurrency).toBe(7);
  });
});
