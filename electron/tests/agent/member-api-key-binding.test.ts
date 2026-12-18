// electron/tests/agent/member-api-key-binding.test.ts
//
// 成员密钥覆盖绑定供应商（spec docs/specs/2026-12-15-member-session-model-override-design.md §5.4）。
// 规则：成员密钥覆盖绑定「成员 + 供应商」——新列 api_key_override_provider_id 记录它属于哪个供应商，
// resolveApiKey 仅当归属 === 实际使用的供应商才用覆盖密钥。锁什么：
//   - resolveApiKey 三分支：绑定匹配用覆盖密钥 / 不匹配用供应商密钥（覆盖密钥不出现在返回值里）/
//     存量未回填（标志 1、归属 NULL）按不生效，并留一行日志
//   - updateAssignmentApiKey：设置时记录归属、清除时一并清空；设置时供应商必填（缺了零写入）
//   - addMember 的 apiKeyOverride：绑定到成员当时的生效供应商（刚加入 = 定义的供应商）
//   - 会话临时模型换到别的供应商时不带出原覆盖密钥；回到原供应商照常用
//   - 错误边界：成员行不存在 / 成员表不存在（没跑迁移的库）→ 用供应商密钥，不抛
//   - 跨进程契约：agent:setMemberApiKeyOverride 三参在 handler / preload / 渲染层类型三处同序同形
//
// 夹具：AP_USER_DATA_DIR 指向临时目录 + runMigrations()（走 097 之后的真实迁移）；密钥环装假实现
// （setKeychainImpl），不触真实钥匙串；覆盖密钥一律经生产写入路径落（updateAssignmentApiKey），
// 只有「存量未回填」这一存量形态用裸 SQL 造。库、写入路径、resolveApiKey 全部真实。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 只静音日志（进程边界：控制台 / 日志文件）——迁移链、库、密钥读写全部真实；
// warn 留作 spy：§5.4「未绑定不生效并留一行日志」要在它上面断言。
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Database as DB } from 'better-sqlite3';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { logger } from '../../src/main/logger';
import { resolveApiKey } from '../../src/main/agent/spawn-helpers';
import { addMember, updateAssignmentApiKey } from '../../src/main/agent/crud';
import { buildTurnModelOverride, resolveTurnModel } from '../../src/main/agent/member-model';
import { listMembers } from '../../src/main/agent/agent-queries';

const tmpRoot = path.join(os.tmpdir(), `ap-member-api-key-binding-${process.pid}`);

/** 密钥环假实现的存储（键形如 provider.<id>.api_key / agent.<instanceId>.api_key_override） */
const secrets = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) {
    secrets.set(k, v);
  },
  async getSecret(k) {
    return secrets.get(k) ?? null;
  },
  async deleteSecret(k) {
    secrets.delete(k);
  },
};

const OVERRIDE_KEY = 'override-key-成员单独设置';

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  seedBase();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  secrets.clear();
  vi.mocked(logger.warn).mockClear();
});

// ─── 种子（裸 SQL）──────────────────────────────────────────────────────────

function seedBase(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws1', 'WS', '', '/tmp/ws', 0, '@owner:s', '📁')`,
  ).run();
  const seedProvider = db.prepare(
    `INSERT INTO model_providers
       (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, stream_idle_timeout_sec)
     VALUES (?, ?, ?, ?, NULL, 0, 'openai', NULL, NULL)`,
  );
  seedProvider.run('prov-a', 'A', 'https://prov-a.test/v1', 'provider.prov-a.api_key');
  seedProvider.run('prov-b', 'B', 'https://prov-b.test/v1', 'provider.prov-b.api_key');
  secrets.set('provider.prov-a.api_key', 'key-a');
  secrets.set('provider.prov-b.api_key', 'key-b');

  const seedDef = db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
        source, description, icon_emoji, model_provider_id, model_name, task_driven, thinking_json)
     VALUES (?, ?, ?, '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1, NULL)`,
  );
  seedDef.run('def-a', 'A', 'def-a', 'prov-a', 'm-def-a');
  seedDef.run('def-b', 'B', 'def-b', 'prov-b', 'm-def-b');
  seedDef.run('def-none', 'N', 'def-none', null, 'whatever');
  // 专供 addMember 用例：同 ws 同 def 唯一，加入用例要一条本工作空间里还没有成员的定义
  seedDef.run('def-c', 'C', 'def-c', 'prov-b', 'm-def-c');

  const seedMember = db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, 'ws1', ?, ?, 1)`,
  );
  seedMember.run('m-a', 'def-a', 'agent-m-a');
  seedMember.run('m-b', 'def-b', 'agent-m-b');

  const seedSession = db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at, session_type)
     VALUES (?, 'ws1', '测试会话', 0, 'chat', 1, 1, 'quick')`,
  );
  seedSession.run('s-1');
  seedSession.run('s-2');
}

/** 成员行的覆盖密钥两列（断言夹具与写入路径的终态） */
function overrideRow(instanceId: string): {
  api_key_override: number;
  api_key_override_provider_id: string | null;
} {
  const row = getDb()
    .prepare(
      `SELECT api_key_override, api_key_override_provider_id
         FROM workspace_agent_members WHERE instance_id = ?`,
    )
    .get(instanceId);
  if (!row) throw new Error(`成员行不存在: ${instanceId}`);
  return row as { api_key_override: number; api_key_override_provider_id: string | null };
}

/** 落 / 清会话临时模型行（存量形态直接造；写入 IPC 是别的任务） */
function setSessionOverride(
  db: DB,
  sessionId: string,
  instanceId: string,
  model: { providerId: string; modelName: string } | null,
): void {
  if (model === null) {
    db.prepare('DELETE FROM session_model_overrides WHERE session_id = ? AND instance_id = ?')
      .run(sessionId, instanceId);
    return;
  }
  db.prepare(
    `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (session_id, instance_id) DO UPDATE SET
       model_provider_id = excluded.model_provider_id,
       model_name = excluded.model_name`,
  ).run(sessionId, instanceId, model.providerId, model.modelName);
}

/** 经生产写入路径给成员落一把绑定到 providerId 的覆盖密钥 */
async function setOverride(instanceId: string, providerId: string): Promise<void> {
  await updateAssignmentApiKey(instanceId, OVERRIDE_KEY, providerId);
}

// ─── resolveApiKey 三分支 ───────────────────────────────────────────────────

describe('resolveApiKey：成员密钥覆盖绑定供应商', () => {
  it('绑定匹配时用覆盖密钥', async () => {
    await setOverride('m-a', 'prov-a');
    expect(overrideRow('m-a')).toEqual({ api_key_override: 1, api_key_override_provider_id: 'prov-a' });

    expect(await resolveApiKey('m-a', 'prov-a')).toBe(OVERRIDE_KEY);
  });

  it('绑定不匹配时用供应商密钥：覆盖密钥不出现在返回值里', async () => {
    // 覆盖密钥是为 prov-a 录的；这一轮实际用的供应商是 prov-b（成员配置 / 会话临时换过去的形态）
    await setOverride('m-a', 'prov-a');

    const key = await resolveApiKey('m-a', 'prov-b');
    expect(key).toBe('key-b');
    expect(key).not.toContain('override');
    // 反方向同样：为 prov-b 录的密钥不发给 prov-a
    await setOverride('m-a', 'prov-b');
    expect(await resolveApiKey('m-a', 'prov-a')).toBe('key-a');
    // 同一个成员、换回绑定的供应商，覆盖密钥照常用
    expect(await resolveApiKey('m-a', 'prov-b')).toBe(OVERRIDE_KEY);
  });

  it('存量未回填（标志 1、归属 NULL）不生效：用供应商密钥，并留一行日志（不含密钥）', async () => {
    // 存量形态：097 之前写的覆盖密钥（只有标志位），定义没有模型、迁移回填不到归属
    getDb()
      .prepare(
        `UPDATE workspace_agent_members SET api_key_override = 1, api_key_override_provider_id = NULL
          WHERE instance_id = 'm-a'`,
      )
      .run();
    secrets.set('agent.m-a.api_key_override', OVERRIDE_KEY);

    expect(await resolveApiKey('m-a', 'prov-a')).toBe('key-a');

    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
    const [message, meta] = vi.mocked(logger.warn).mock.calls[0]!;
    expect(String(message)).toContain('未绑定');
    expect(meta).toMatchObject({ instanceId: 'm-a' });
    // 日志里不带密钥
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(OVERRIDE_KEY);
  });

  it('没有覆盖密钥的成员：直接用供应商密钥，不留「未绑定」日志', async () => {
    expect(await resolveApiKey('m-a', 'prov-a')).toBe('key-a');
    expect(vi.mocked(logger.warn)).not.toHaveBeenCalled();
  });

  it('两处都没有 → 抛中文错误（不静默发空密钥）', async () => {
    secrets.delete('provider.prov-a.api_key');
    await expect(resolveApiKey('m-a', 'prov-a')).rejects.toThrow(/API key 丢失/);
  });
});

describe('resolveApiKey 的错误边界', () => {
  it('成员行不存在 → 没有绑定可言，用供应商密钥，不抛', async () => {
    await setOverride('m-a', 'prov-a');
    // 同名的覆盖密钥在钥匙串里（成员行被删后的孤儿 key）——不认
    expect(await resolveApiKey('no-such-member', 'prov-a')).toBe('key-a');
  });

  it('成员表不存在（没跑迁移的库）→ 用供应商密钥，不抛', async () => {
    secrets.set('agent.m-a.api_key_override', OVERRIDE_KEY);
    const bareRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-key-binding-bare-'));
    try {
      closeDb();
      process.env.AP_USER_DATA_DIR = bareRoot;
      getDb(); // 空库：一张表都没有
      expect(await resolveApiKey('m-a', 'prov-a')).toBe('key-a');
    } finally {
      closeDb();
      fs.rmSync(bareRoot, { recursive: true, force: true });
      process.env.AP_USER_DATA_DIR = tmpRoot;
    }
  });
});

// ─── updateAssignmentApiKey ─────────────────────────────────────────────────

describe('updateAssignmentApiKey：设置时记录归属、清除时一并清空', () => {
  it('设置 → 标志 1 + 归属 = 供应商；为另一个供应商重设 → 覆盖前一把（一个成员一把）', async () => {
    await updateAssignmentApiKey('m-a', 'k-1', 'prov-b');
    expect(secrets.get('agent.m-a.api_key_override')).toBe('k-1');
    expect(overrideRow('m-a')).toEqual({ api_key_override: 1, api_key_override_provider_id: 'prov-b' });

    await updateAssignmentApiKey('m-a', 'k-2', 'prov-a');
    expect(secrets.get('agent.m-a.api_key_override')).toBe('k-2');
    expect(overrideRow('m-a')).toEqual({ api_key_override: 1, api_key_override_provider_id: 'prov-a' });
    expect(await resolveApiKey('m-a', 'prov-a')).toBe('k-2');
    expect(await resolveApiKey('m-a', 'prov-b')).toBe('key-b');
  });

  it('清除（apiKey = null）→ 密钥环条目删除、标志 0、归属 NULL', async () => {
    await updateAssignmentApiKey('m-a', 'k-1', 'prov-a');
    await updateAssignmentApiKey('m-a', null, null);

    expect(secrets.has('agent.m-a.api_key_override')).toBe(false);
    expect(overrideRow('m-a')).toEqual({ api_key_override: 0, api_key_override_provider_id: null });
    expect(await resolveApiKey('m-a', 'prov-a')).toBe('key-a');
  });

  it('设置时供应商必填：缺了（null / 空串）→ 抛中文错误，密钥环与两列零写入', async () => {
    await expect(updateAssignmentApiKey('m-a', 'k-1', null)).rejects.toThrow(/供应商/);
    await expect(updateAssignmentApiKey('m-a', 'k-1', '')).rejects.toThrow(/供应商/);
    expect(secrets.has('agent.m-a.api_key_override')).toBe(false);
    expect(overrideRow('m-a')).toEqual({ api_key_override: 0, api_key_override_provider_id: null });
  });

  it('清单上的呈现：hasApiKeyOverride 只在归属 = 生效供应商时为真，另带归属', async () => {
    // m-a 的生效供应商是 prov-a；为 prov-b 录的密钥不生效
    await updateAssignmentApiKey('m-a', 'k-1', 'prov-b');
    expect(listMembers('ws1').find((m) => m.instanceId === 'm-a')).toMatchObject({
      hasApiKeyOverride: false,
      apiKeyOverrideProviderId: 'prov-b',
    });

    await updateAssignmentApiKey('m-a', 'k-2', 'prov-a');
    expect(listMembers('ws1').find((m) => m.instanceId === 'm-a')).toMatchObject({
      hasApiKeyOverride: true,
      apiKeyOverrideProviderId: 'prov-a',
    });

    await updateAssignmentApiKey('m-a', null, null);
    expect(listMembers('ws1').find((m) => m.instanceId === 'm-a')).toMatchObject({
      hasApiKeyOverride: false,
      apiKeyOverrideProviderId: null,
    });
  });
});

// ─── addMember 的 apiKeyOverride ────────────────────────────────────────────

describe('addMember 带 apiKeyOverride：绑定到成员当时的生效供应商', () => {
  it('刚加入、没有成员配置 → 归属 = 定义的供应商；清单返回值即生效', async () => {
    const member = await addMember('ws1', 'def-c', 'agent-new', 'sk-join');

    expect(overrideRow(member.instanceId)).toEqual({
      api_key_override: 1,
      api_key_override_provider_id: 'prov-b',
    });
    expect(secrets.get(`agent.${member.instanceId}.api_key_override`)).toBe('sk-join');
    expect(member.hasApiKeyOverride).toBe(true);
    expect(member.apiKeyOverrideProviderId).toBe('prov-b');
    expect(await resolveApiKey(member.instanceId, 'prov-b')).toBe('sk-join');
    expect(await resolveApiKey(member.instanceId, 'prov-a')).toBe('key-a');
  });

  it('定义没有模型 → 没有可绑定的供应商：拒绝，密钥环零写入、两列不动', async () => {
    await expect(addMember('ws1', 'def-none', 'agent-new', 'sk-join')).rejects.toThrow(/供应商/);

    const row = getDb()
      .prepare(
        `SELECT api_key_override, api_key_override_provider_id
           FROM workspace_agent_members WHERE agent_user_id = 'agent-new'`,
      )
      .get() as { api_key_override: number; api_key_override_provider_id: string | null } | undefined;
    expect(row).toEqual({ api_key_override: 0, api_key_override_provider_id: null });
    expect([...secrets.keys()].filter((k) => k.startsWith('agent.'))).toEqual([]);
  });

  it('不带 apiKeyOverride 的加入不碰两列与密钥环（镜像落位 / 引导落库 / 预置团队的调用形态）', async () => {
    const member = await addMember('ws1', 'def-c', 'agent-plain');
    expect(overrideRow(member.instanceId)).toEqual({
      api_key_override: 0,
      api_key_override_provider_id: null,
    });
    expect([...secrets.keys()].filter((k) => k.startsWith('agent.'))).toEqual([]);
  });
});

// ─── 会话临时模型换供应商 ───────────────────────────────────────────────────

describe('会话临时模型换到别的供应商时不带出原覆盖密钥', () => {
  it('成员在 prov-a 上有覆盖密钥；本会话临时切到 prov-b → 用 prov-b 的密钥；别的会话照常用覆盖密钥', async () => {
    const db = getDb();
    await setOverride('m-a', 'prov-a');
    setSessionOverride(db, 's-1', 'm-a', { providerId: 'prov-b', modelName: 'm-session' });

    const turn = resolveTurnModel('s-1', 'm-a');
    expect(turn).toMatchObject({ source: 'session', providerId: 'prov-b' });
    const payload = await buildTurnModelOverride(turn!, 'm-a');
    expect(payload.llmApiKey).toBe('key-b');
    expect(payload.llmApiKey).not.toBe(OVERRIDE_KEY);

    // 同一个成员在别的会话（没有临时模型，仍用 prov-a）→ 覆盖密钥照常生效
    const configured = resolveTurnModel('s-2', 'm-a');
    expect(configured).toMatchObject({ source: 'definition', providerId: 'prov-a' });
    expect((await buildTurnModelOverride(configured!, 'm-a')).llmApiKey).toBe(OVERRIDE_KEY);
  });
});

// ─── 跨进程契约 ─────────────────────────────────────────────────────────────

const read = (rel: string): string => fs.readFileSync(path.join(__dirname, '../../..', rel), 'utf-8');

/** 截出主进程 handler 的形参表：`ipcMain.handle('channel', async (_evt, …))` */
function mainParams(channel: string): string[] {
  const src = read('electron/src/main/agent/ipc.handlers.ts');
  const match = src.match(
    new RegExp(`ipcMain\\.handle\\(\\s*'${channel}'\\s*,\\s*(?:async\\s*)?\\(([^)]*)\\)`),
  );
  if (!match) throw new Error(`主进程源码里没有 ${channel} 的 handler`);
  return match[1]!
    .split(',')
    .map((decl) => decl.trim())
    .filter((decl) => decl !== '');
}

/** 形参名：`instanceId: string` → `instanceId` */
function paramName(decl: string): string {
  return decl.split(':')[0]!.trim().replace(/\?$/, '');
}

/** 截出 preload 里 `invoke('channel', …)` 的实参表 */
function preloadArgs(channel: string): string[] {
  const src = read('electron/src/preload/index.ts');
  const marker = `'${channel}'`;
  const start = src.indexOf(marker);
  if (start < 0) throw new Error(`preload 源码里没有 ${channel} 的 invoke`);
  let depth = 0;
  let end = -1;
  for (let i = start + marker.length; i < src.length; i += 1) {
    const ch = src[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      if (depth === 0) {
        end = i;
        break;
      }
      depth -= 1;
    }
  }
  if (end < 0) throw new Error(`preload 里 ${channel} 的 invoke 调用没有闭合`);
  return src
    .slice(start + marker.length, end)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

describe('跨进程契约：agent:setMemberApiKeyOverride 三参', () => {
  it('preload 实参序 === handler 形参序（去掉 _evt）：instanceId, apiKey, providerId', () => {
    const handlerNames = mainParams('agent:setMemberApiKeyOverride').slice(1).map(paramName);
    expect(handlerNames).toEqual(['instanceId', 'apiKey', 'providerId']);
    expect(preloadArgs('agent:setMemberApiKeyOverride')).toEqual(handlerNames);
  });

  it('渲染层类型面声明三参签名（providerId 可空：清除时传 null）', () => {
    expect(read('renderer/src/ipc/types.d.ts')).toContain(
      'setMemberApiKeyOverride(instanceId: string, apiKey: string | null, providerId: string | null): Promise<{ ok: boolean }>;',
    );
  });
});
