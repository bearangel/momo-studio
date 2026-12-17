// electron/tests/agent/member-model-read-sites.test.ts
//
// 成员级读取点改造（spec docs/specs/2026-12-15-member-session-model-override-design.md §5.3 的
// #1 / #2 / #3 / #4 / #5 / #17 与 §5.4；计划 Task 5）。锁什么：
//   #1  buildMemberRuntimeOpts（重配置 / 懒拉起共用的重算链）：模型字段来自成员生效模型；
//       成员没配时与改造前逐字相同
//   #2  initTaskDrivenRuntime（开机恢复）：定义没有模型、成员配了 → 不跳过；两者都没有 → 跳过（现状）
//   #3  agent:start：成员配了模型 → 拉起用它；此时不要求定义有模型、也不拿全局默认模型去补模板
//   #4  preset-team-bootstrap 的绑定来源①：取工作空间默认成员的配置模型
//   #5  resolveAgentModelRef：成员配置 ?? 定义（派发让位判定与在跑数的数据源；派发准入自
//       2026-12-15 起另经解析链认会话临时模型，见 turn-model-override.test.ts）
//   #17 deleteProvider：引用方 = 定义 ∪ 成员配置 ∪ 会话临时模型；定义与成员配置阻断（文案带成员名与
//       工作空间名），会话临时自动清除后放行并落「已恢复默认」行（完整用例在 tests/im/set-model-override.test.ts）
//   §5.4 以上各处 resolveApiKey 收到的都是实际使用的供应商
//
// 保真度（momo-test-rules）：真库（迁移之后的真实 schema）+ 真解析链 + 真 buildSpawnOpts /
// 注册表 / handler（ipcMain.handle 捕获后直接调用）。只替身进程 / OS 边界：runtime-spawner
//（假子进程）、钥匙串、RouterService 懒启动。spawn-helpers 与 preset-team 经 vi.mock(importOriginal)
// 包成透传 vi.fn——行为不变，只看入参。成员配置 / 会话临时模型行用裸 SQL 造（写入路径是任务 7 / 8）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain } from 'electron';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
// 只静音日志——迁移链、库、解析链、注册表全部真实（同目录 member-model.test.ts 的做法）
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../src/main/agent/runtime-spawner', () => ({ spawnForAgent: vi.fn() }));
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureRouterService: vi.fn(async () => undefined),
}));
// 编排层透传 spy：行为不变（真 DB / 真 YAML），只为读传给它的绑定
vi.mock('../../src/main/agent/preset-team', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/preset-team')>();
  return { ...actual, assemblePresetTeam: vi.fn(actual.assemblePresetTeam) };
});
// spawn-helpers 透传 spy：只为看 buildSpawnOpts 收到的有效定义与 resolveApiKey 收到的供应商
vi.mock('../../src/main/agent/spawn-helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/spawn-helpers')>();
  return {
    ...actual,
    buildSpawnOpts: vi.fn(actual.buildSpawnOpts),
    resolveApiKey: vi.fn(actual.resolveApiKey),
  };
});

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Database as DB } from 'better-sqlite3';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertMessage, listMessagesBySession } from '../../src/main/storage/messages/repo';
import {
  setKeychainImpl,
  __resetKeychainImplForTest,
  type KeychainImpl,
} from '../../src/main/storage/keychain';
import { buildMemberRuntimeOpts } from '../../src/main/agent/member-runtime-opts';
import { initTaskDrivenRuntime } from '../../src/main/agent/init-runtime';
import { registerAgentHandlers } from '../../src/main/agent/ipc.handlers';
import { resolveAgentModelRef } from '../../src/main/agent/agent-model-ref';
import { resolveMemberModel } from '../../src/main/agent/member-model';
import { buildSpawnOpts, resolveApiKey } from '../../src/main/agent/spawn-helpers';
import {
  dispatchGate,
  __resetDispatchGateForTest,
} from '../../src/main/agent/dispatch-concurrency-gate';
import { deleteProvider, getProvider } from '../../src/main/agent/provider-crud';
import { getAgentDefinition, getMemberByInstanceId } from '../../src/main/agent/agent-queries';
import {
  agentRunners,
  agentWarmPools,
  __clearRuntimeRegistryForTest,
} from '../../src/main/agent/runtime-registry';
import { spawnForAgent } from '../../src/main/agent/runtime-spawner';
import { setBuiltinAgentsDir, clearBuiltinSuggestionsForTest } from '../../src/main/agent/builtin';
import { assemblePresetTeam, SHANHAI_ROSTER } from '../../src/main/agent/preset-team';
import { ensureShanhaiTeamsBootstrapped } from '../../src/main/agent/preset-team-bootstrap';
import { setDefaultAgent } from '../../src/main/workspace/crud';
import { updateGlobalSettings } from '../../src/main/settings/crud';
import { logger } from '../../src/main/logger';
import { mkSpawnChild } from './availability-runtime-stubs';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';
import type { PresetTeamBinding } from '../../src/main/agent/preset-team';

const tmpRoot = path.join(os.tmpdir(), `ap-member-model-read-sites-${Date.now()}-${process.pid}`);

/** 密钥环假实现的存储（provider.<id>.api_key / agent.<instanceId>.api_key_override） */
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

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  seedBase();
  __clearRuntimeRegistryForTest();
  __resetDispatchGateForTest();
  vi.mocked(spawnForAgent).mockReset();
  vi.mocked(spawnForAgent).mockImplementation(async (opts: { assignmentId: string }) => ({
    child: mkSpawnChild(),
    assignmentId: opts.assignmentId,
    spawnedAt: Date.now(),
  }));
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.info).mockClear();
  // 透传 spy 只清调用记录、不动实现（vitest 不自动清，上一条用例的调用会漏进 toHaveBeenCalledWith）
  vi.mocked(buildSpawnOpts).mockClear();
  vi.mocked(resolveApiKey).mockClear();
  vi.mocked(assemblePresetTeam).mockClear();
  (ipcMain.handle as ReturnType<typeof vi.fn>).mockClear();
  registerAgentHandlers();
});

afterEach(() => {
  __clearRuntimeRegistryForTest();
  __resetDispatchGateForTest();
  __resetKeychainImplForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  secrets.clear();
});

// ─── 种子（裸 SQL）──────────────────────────────────────────────────────────

/** created_at 显式给：删除供应商的报错按工作空间的创建顺序列成员，不靠同一秒的默认值碰运气 */
function seedWorkspace(db: DB, wsId: string, name: string, createdAt: string): void {
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji, created_at)
      VALUES (?, ?, '', ?, 0, '@owner:s', '📁', ?)`,
  ).run(wsId, name, `/tmp/${wsId}`, createdAt);
}

function seedProvider(db: DB, id: string, platform: 'openai' | 'anthropic' = 'openai'): void {
  db.prepare(
    `INSERT INTO model_providers
        (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, stream_idle_timeout_sec)
      VALUES (?, ?, ?, ?, NULL, 0, ?, NULL, NULL)`,
  ).run(id, id, `https://${id}.test/v1`, `provider.${id}.api_key`, platform);
}

interface DefinitionSeed {
  /** null = 定义没有模型（agent_definitions.model_provider_id 可空） */
  providerId: string | null;
  modelName: string;
  thinkingJson?: string | null;
}

function seedDefinition(db: DB, defId: string, name: string, seed: DefinitionSeed): void {
  db.prepare(
    `INSERT INTO agent_definitions
        (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
         source, description, icon_emoji, model_provider_id, model_name, task_driven, thinking_json)
      VALUES (?, ?, ?, '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1, ?)`,
  ).run(defId, name, defId, seed.providerId, seed.modelName, seed.thinkingJson ?? null);
}

function seedMember(db: DB, instanceId: string, wsId: string, defId: string): void {
  db.prepare(
    `INSERT INTO workspace_agent_members
        (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
      VALUES (?, ?, ?, ?, 1)`,
  ).run(instanceId, wsId, defId, `agent-${instanceId}`);
}

function seedSession(db: DB, sessionId: string, wsId: string, title: string): void {
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at, session_type)
      VALUES (?, ?, ?, 0, 'chat', 1, 1, 'quick')`,
  ).run(sessionId, wsId, title);
}

/** 一个模型引用的裸列值（thinkingJson 是列里的 JSON 文本；null = 该层留空） */
interface RawModelColumns {
  providerId: string;
  modelName: string;
  thinkingJson?: string | null;
}

/** 落成员配置三列；model 传 null = 清空（恢复跟随定义） */
function setMemberOverride(db: DB, instanceId: string, model: RawModelColumns | null): void {
  db.prepare(
    `UPDATE workspace_agent_members
        SET model_provider_id = ?, model_name = ?, thinking_json = ?
      WHERE instance_id = ?`,
  ).run(model?.providerId ?? null, model?.modelName ?? null, model?.thinkingJson ?? null, instanceId);
}

function setSessionOverride(
  db: DB,
  sessionId: string,
  instanceId: string,
  model: RawModelColumns,
): void {
  db.prepare(
    `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name, thinking_json)
      VALUES (?, ?, ?, ?, ?)`,
  ).run(sessionId, instanceId, model.providerId, model.modelName, model.thinkingJson ?? null);
}

/**
 * 基线夹具：
 *   工作空间 ws1「WS-甲」/ ws2「WS-乙」；供应商 prov-a（openai，key-a）/ prov-b（anthropic，key-b）
 *   定义 def-1「Momo」（prov-a / m-def）、def-nomodel「NoModel」（没有模型）
 *   成员 m-1（ws1 × def-1）、m-2（ws2 × def-1）、m-nm（ws1 × def-nomodel）；会话 s-1「会话甲」（ws1）
 */
function seedBase(): void {
  const db = getDb();
  seedWorkspace(db, 'ws1', 'WS-甲', '2026-01-01 00:00:01');
  seedWorkspace(db, 'ws2', 'WS-乙', '2026-01-02 00:00:01');
  seedProvider(db, 'prov-a', 'openai');
  seedProvider(db, 'prov-b', 'anthropic');
  secrets.set('provider.prov-a.api_key', 'key-a');
  secrets.set('provider.prov-b.api_key', 'key-b');
  seedDefinition(db, 'def-1', 'Momo', { providerId: 'prov-a', modelName: 'm-def' });
  seedDefinition(db, 'def-nomodel', 'NoModel', { providerId: null, modelName: 'm-x' });
  seedMember(db, 'm-1', 'ws1', 'def-1');
  seedMember(db, 'm-2', 'ws2', 'def-1');
  seedMember(db, 'm-nm', 'ws1', 'def-nomodel');
  seedSession(db, 's-1', 'ws1', '会话甲');
}

/** buildSpawnOpts 最近一次收到的入参（透传 spy） */
function lastSpawnInput() {
  const calls = vi.mocked(buildSpawnOpts).mock.calls;
  const input = calls.at(-1)?.[0];
  if (!input) throw new Error('buildSpawnOpts 没被调用');
  return input;
}

/** 某成员的子进程拿到的 AGENT_CONFIG（经 runtime-spawner 的桩） */
function runtimeConfigGivenTo(instanceId: string): AgentRuntimeOpts {
  const call = vi.mocked(spawnForAgent).mock.calls.find(([opts]) => opts.assignmentId === instanceId);
  if (!call) throw new Error(`没有为成员 ${instanceId} 拉起子进程`);
  return call[0].runtimeConfig;
}

/** logger.warn 里消息全等的调用（参数原样返回，便于断言留痕语境） */
function warnCallsWith(message: string): unknown[][] {
  return vi.mocked(logger.warn).mock.calls.filter(([msg]) => msg === message);
}

function handlerOf(channel: string): (...args: unknown[]) => unknown {
  const call = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.find(
    (c: unknown[]) => c[0] === channel,
  );
  if (!call) throw new Error(`通道未注册: ${channel}`);
  return call[1] as (...args: unknown[]) => unknown;
}

/** 调函数并取它抛出的错误（没抛返回 undefined）——断言文案用 */
async function errorOf(call: unknown): Promise<unknown> {
  return Promise.resolve(call).then(
    () => undefined,
    (err: unknown) => err,
  );
}

// ─── #1 buildMemberRuntimeOpts ──────────────────────────────────────────────

describe('#1 buildMemberRuntimeOpts：重配置 / 懒拉起链读成员生效模型', () => {
  it('成员单独配置到 prov-b / m-b → 产出的模型是 m-b、端点与平台是 prov-b 的、密钥按 prov-b 解析', async () => {
    setMemberOverride(getDb(), 'm-1', {
      providerId: 'prov-b',
      modelName: 'm-b',
      thinkingJson: JSON.stringify({ mode: 'on', effort: 'high' }),
    });

    const opts = await buildMemberRuntimeOpts('m-1', null);

    expect(opts.modelName).toBe('m-b');
    expect(opts.modelBaseUrl).toBe('https://prov-b.test/v1');
    expect(opts.modelPlatform).toBe('anthropic');
    expect(opts.llmApiKey).toBe('key-b');
    // §5.4：密钥按实际使用的供应商解析
    expect(resolveApiKey).toHaveBeenCalledWith('m-1', 'prov-b');
    // buildSpawnOpts 收到的是「有效定义」：模型三字段换成成员配置的，其余字段原样
    const raw = getAgentDefinition('def-1')!;
    expect(lastSpawnInput().def).toEqual({
      ...raw,
      modelProviderId: 'prov-b',
      modelName: 'm-b',
      thinkingJson: { mode: 'on', effort: 'high' },
    });
  });

  it('无覆盖时与今天逐字相同：定义原样进 buildSpawnOpts、密钥按定义的供应商、产出等于改造前的算法', async () => {
    const opts = await buildMemberRuntimeOpts('m-1', null);

    // 对照（任务书）：buildSpawnOpts 收到的 def 就是定义的模型
    const def = lastSpawnInput().def;
    expect(def.modelProviderId).toBe('prov-a');
    expect(def.modelName).toBe('m-def');
    expect(def.thinkingJson).toBeNull();
    expect(resolveApiKey).toHaveBeenCalledWith('m-1', 'prov-a');

    // 改造前的算法（成员行 → def → resolveApiKey(定义的供应商) → buildSpawnOpts）直接算一遍
    const reference = await buildSpawnOpts({
      instanceId: 'm-1',
      agentUserId: 'agent-m-1',
      workspaceId: 'ws1',
      workspaceDir: '/tmp/ws1',
      def: getAgentDefinition('def-1')!,
      llmApiKey: 'key-a',
      teamId: null,
    });
    expect(opts).toEqual(reference);
    expect(opts.llmApiKey).toBe('key-a');
  });

  it('成员留空思维配置时不继承定义的（§5.2）：有效定义的 thinkingJson 是 null', async () => {
    getDb()
      .prepare(`UPDATE agent_definitions SET thinking_json = ? WHERE id = 'def-1'`)
      .run(JSON.stringify({ mode: 'off', effort: null }));
    setMemberOverride(getDb(), 'm-1', { providerId: 'prov-b', modelName: 'm-b' });

    await buildMemberRuntimeOpts('m-1', null);

    expect(lastSpawnInput().def.thinkingJson).toBeNull();
  });

  it('定义没有模型、成员配了 → 不被「定义未配模型」拦下', async () => {
    setMemberOverride(getDb(), 'm-nm', { providerId: 'prov-b', modelName: 'm-b' });

    const opts = await buildMemberRuntimeOpts('m-nm', null);

    expect(opts.modelName).toBe('m-b');
    expect(opts.llmApiKey).toBe('key-b');
  });

  it('成员密钥覆盖只对实际使用的供应商生效（§5.4）：绑定 prov-a 的覆盖密钥不会被带给 prov-b', async () => {
    secrets.set('agent.m-1.api_key_override', 'override-a');
    getDb()
      .prepare(
        `UPDATE workspace_agent_members SET api_key_override = 1, api_key_override_provider_id = 'prov-a'
          WHERE instance_id = 'm-1'`,
      )
      .run();

    // 成员配置换到 prov-b：用 prov-b 自己的密钥
    setMemberOverride(getDb(), 'm-1', { providerId: 'prov-b', modelName: 'm-b' });
    expect((await buildMemberRuntimeOpts('m-1', null)).llmApiKey).toBe('key-b');

    // 没有成员配置（实际供应商 = prov-a）：覆盖密钥照常优先
    setMemberOverride(getDb(), 'm-1', null);
    expect((await buildMemberRuntimeOpts('m-1', null)).llmApiKey).toBe('override-a');
  });

  it('错误路径：成员 / 定义不存在、两者都没有模型、成员配置指向已删的供应商', async () => {
    await expect(buildMemberRuntimeOpts('m-nope', null)).rejects.toThrow('未找到 agent 成员: m-nope');

    // 「成员行在、定义行不在」只有外键关着才造得出（库开着外键时删定义会级联删成员）——
    // 这里只为走到既有的守卫分支
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    seedMember(db, 'm-orphan', 'ws2', 'def-gone');
    db.pragma('foreign_keys = ON');
    await expect(buildMemberRuntimeOpts('m-orphan', null)).rejects.toThrow('未找到 agent 定义: def-gone');

    seedMember(db, 'm-nm2', 'ws2', 'def-nomodel');
    await expect(buildMemberRuntimeOpts('m-nm2', null)).rejects.toThrow('未配置 modelProviderId');

    // 成员配置指向已删的供应商：重算链先解析密钥、后到 buildSpawnOpts 的供应商校验——报出来的是
    // 「API key 丢失」那句，带供应商 id（与定义指向已删供应商时既有的一致）
    setMemberOverride(db, 'm-1', { providerId: 'prov-gone', modelName: 'm-gone' });
    await expect(buildMemberRuntimeOpts('m-1', null)).rejects.toThrow('providerId=prov-gone');
  });
});

// ─── #2 开机恢复 ────────────────────────────────────────────────────────────

describe('#2 initTaskDrivenRuntime：开机恢复读成员生效模型', () => {
  it('定义没有模型、成员配了 → 不跳过：照常恢复，子进程拿到的是成员配置的模型与密钥', async () => {
    // 同一个定义（没有模型）的另一个成员，放在另一个工作空间（同 ws 同定义的成员唯一）
    seedMember(getDb(), 'm-ov', 'ws2', 'def-nomodel');
    setMemberOverride(getDb(), 'm-ov', { providerId: 'prov-b', modelName: 'm-b' });

    await initTaskDrivenRuntime();

    expect(agentRunners.has('m-ov')).toBe(true);
    expect(agentWarmPools.has('m-ov')).toBe(true);
    const cfg = runtimeConfigGivenTo('m-ov');
    expect(cfg.modelName).toBe('m-b');
    expect(cfg.modelBaseUrl).toBe('https://prov-b.test/v1');
    expect(cfg.llmApiKey).toBe('key-b');
    expect(resolveApiKey).toHaveBeenCalledWith('m-ov', 'prov-b');
    // 对照（同一个定义的另一个成员）：两者都没有 → 跳过（现状），留痕指名道姓
    expect(agentRunners.has('m-nm')).toBe(false);
    expect(warnCallsWith('Agent 未配置 modelProviderId，跳过 task-driven 初始化')).toEqual([
      ['Agent 未配置 modelProviderId，跳过 task-driven 初始化', { instanceId: 'm-nm', slug: 'def-nomodel' }],
    ]);
  });

  it('没有成员覆盖时与现状相同：子进程拿到定义的模型与定义供应商的密钥', async () => {
    await initTaskDrivenRuntime();

    const cfg = runtimeConfigGivenTo('m-1');
    expect(cfg.modelName).toBe('m-def');
    expect(cfg.modelBaseUrl).toBe('https://prov-a.test/v1');
    expect(cfg.llmApiKey).toBe('key-a');
    expect(resolveApiKey).toHaveBeenCalledWith('m-1', 'prov-a');
    // 没配模型的成员照旧不恢复
    expect(agentRunners.has('m-nm')).toBe(false);
  });
});

// ─── #3 agent:start ─────────────────────────────────────────────────────────

describe('#3 agent:start：成员配了模型就用它的', () => {
  it('成员单独配置到 prov-b / m-b → 拉起用 m-b、密钥按 prov-b 解析，定义不被改写', async () => {
    setMemberOverride(getDb(), 'm-1', { providerId: 'prov-b', modelName: 'm-b' });

    await expect(
      handlerOf('agent:start')(null, { member: getMemberByInstanceId('m-1'), workspaceId: 'ws1' }),
    ).resolves.toEqual({ instanceId: 'm-1' });

    const cfg = runtimeConfigGivenTo('m-1');
    expect(cfg.modelName).toBe('m-b');
    expect(cfg.modelBaseUrl).toBe('https://prov-b.test/v1');
    expect(cfg.llmApiKey).toBe('key-b');
    expect(resolveApiKey).toHaveBeenCalledWith('m-1', 'prov-b');
    expect(getAgentDefinition('def-1')!.modelProviderId).toBe('prov-a');
  });

  it('定义没有模型、成员配了：不要求设默认模型，也不拿全局默认模型去补模板', async () => {
    setMemberOverride(getDb(), 'm-nm', { providerId: 'prov-b', modelName: 'm-b' });

    await handlerOf('agent:start')(null, { member: getMemberByInstanceId('m-nm'), workspaceId: 'ws1' });

    expect(runtimeConfigGivenTo('m-nm').modelName).toBe('m-b');
    // 模板兜底没有发生：拉起用得上的是成员配置，定义的模型绑定原样
    expect(getAgentDefinition('def-nomodel')!.modelProviderId).toBeNull();
  });

  it('没有成员覆盖时与现状相同：定义的模型、定义供应商的密钥', async () => {
    await handlerOf('agent:start')(null, { member: getMemberByInstanceId('m-1'), workspaceId: 'ws1' });

    const cfg = runtimeConfigGivenTo('m-1');
    expect(cfg.modelName).toBe('m-def');
    expect(cfg.llmApiKey).toBe('key-a');
    expect(resolveApiKey).toHaveBeenCalledWith('m-1', 'prov-a');
  });
});

// ─── 模板兜底后的拉起（K2 最小修法）──────────────────────────────────────────

// 定义没有模型、成员也没配、已设全局默认模型：兜底把默认模型回写进定义是既有语义；回写之后
// 拉起必须用回写后的定义。改前两个入口都拿回写前读的 def 去 buildSpawnOpts——必抛
// 「未配置 modelProviderId」，成员行却已经插入，用户得再点一次启动才成功。
describe('模板兜底：兜底回写后用回写后的定义拉起（一次成功）', () => {
  it('agent:addMember：定义没有模型 + 已设全局默认 → 回写定义、一次拉起成功（子进程拿到默认模型与它的密钥）', async () => {
    updateGlobalSettings({ defaultChatModel: { providerId: 'prov-b', modelId: 'm-default' } });

    const res = (await handlerOf('agent:addMember')(null, {
      workspaceId: 'ws2',
      agentDefinitionId: 'def-nomodel',
    })) as { instanceId: string };

    // 定义被兜底回写（既有语义）
    expect(getAgentDefinition('def-nomodel')!.modelProviderId).toBe('prov-b');
    expect(getAgentDefinition('def-nomodel')!.modelName).toBe('m-default');
    // 拉起用的就是回写后的模型——定义刚回写、库里还没有成员配置，密钥按默认模型的供应商解析
    const cfg = runtimeConfigGivenTo(res.instanceId);
    expect(cfg.modelName).toBe('m-default');
    expect(cfg.modelBaseUrl).toBe('https://prov-b.test/v1');
    expect(cfg.llmApiKey).toBe('key-b');
    expect(resolveApiKey).toHaveBeenCalledWith(res.instanceId, 'prov-b');
  });

  it('agent:start：定义没有模型 + 成员没配 + 已设全局默认 → 回写定义、一次启动成功', async () => {
    updateGlobalSettings({ defaultChatModel: { providerId: 'prov-b', modelId: 'm-default' } });

    await expect(
      handlerOf('agent:start')(null, { member: getMemberByInstanceId('m-nm'), workspaceId: 'ws1' }),
    ).resolves.toEqual({ instanceId: 'm-nm' });

    expect(getAgentDefinition('def-nomodel')!.modelProviderId).toBe('prov-b');
    const cfg = runtimeConfigGivenTo('m-nm');
    expect(cfg.modelName).toBe('m-default');
    expect(cfg.modelBaseUrl).toBe('https://prov-b.test/v1');
    expect(cfg.llmApiKey).toBe('key-b');
    expect(resolveApiKey).toHaveBeenCalledWith('m-nm', 'prov-b');
  });

  it('兜底不可用（没设全局默认）→ 两个入口照旧拒绝、不插成员行、不拉起', async () => {
    const errAdd = await errorOf(
      handlerOf('agent:addMember')(null, { workspaceId: 'ws2', agentDefinitionId: 'def-nomodel' }),
    );
    expect((errAdd as Error).message).toContain('未配置模型');
    const errStart = await errorOf(
      handlerOf('agent:start')(null, { member: getMemberByInstanceId('m-nm'), workspaceId: 'ws1' }),
    );
    expect((errStart as Error).message).toContain('未配置模型');
    expect(getDb().prepare(`SELECT COUNT(*) AS n FROM workspace_agent_members WHERE workspace_id = 'ws2'`).get()).toEqual({ n: 1 });
    expect(vi.mocked(spawnForAgent)).not.toHaveBeenCalled();
  });
});

// ─── #4 预置团队的绑定来源 ──────────────────────────────────────────────────

describe('#4 预置团队绑定来源①：工作空间默认成员的配置模型', () => {
  // 真身仓库资源目录——编排层经真 YAML 启用预置成员（preset-team-bootstrap.test.ts 同源）
  const AGENTS_DIR = path.resolve(__dirname, '../../resources/agents');

  beforeEach(() => {
    setBuiltinAgentsDir(AGENTS_DIR);
  });
  afterEach(() => {
    setBuiltinAgentsDir(null);
    clearBuiltinSuggestionsForTest();
  });

  /** 造一名「工作空间默认智能体」并返回它的 instanceId */
  function seedDefaultAgent(instanceId: string, defId: string, seed: DefinitionSeed): string {
    seedDefinition(getDb(), defId, defId, seed);
    seedMember(getDb(), instanceId, 'ws1', defId);
    setDefaultAgent('ws1', instanceId);
    return instanceId;
  }

  function bindingsGivenTo(rosterCall = 0): PresetTeamBinding[] {
    const call = vi.mocked(assemblePresetTeam).mock.calls[rosterCall];
    if (!call) throw new Error('assemblePresetTeam 没被调用（无绑定来源）');
    return call[2];
  }

  it('默认成员单独配置了模型 → 全员取它的配置模型，而不是定义的', async () => {
    seedDefaultAgent('m-pick', 'def-pick', { providerId: 'prov-a', modelName: 'm-def' });
    setMemberOverride(getDb(), 'm-pick', { providerId: 'prov-b', modelName: 'm-b' });

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(summary.created).toEqual(['ws1']);
    expect(summary.noBinding).toEqual(['ws2']);
    expect(bindingsGivenTo()).toEqual(
      SHANHAI_ROSTER.memberSlugs.map((slug) => ({ slug, modelProviderId: 'prov-b', modelName: 'm-b' })),
    );
  });

  it('定义没有模型、默认成员配了 → 绑定来源取成员配置（不再落到「无来源」）', async () => {
    seedDefaultAgent('m-pick', 'def-pick', { providerId: null, modelName: 'm-x' });
    setMemberOverride(getDb(), 'm-pick', { providerId: 'prov-b', modelName: 'm-b' });

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(summary.created).toEqual(['ws1']);
    expect(new Set(bindingsGivenTo().map((b) => b.modelProviderId))).toEqual(new Set(['prov-b']));
  });

  it('默认成员没单独配置 → 取定义的模型（现状）', async () => {
    seedDefaultAgent('m-pick', 'def-pick', { providerId: 'prov-a', modelName: 'm-def' });

    await ensureShanhaiTeamsBootstrapped();

    expect(bindingsGivenTo()).toEqual(
      SHANHAI_ROSTER.memberSlugs.map((slug) => ({ slug, modelProviderId: 'prov-a', modelName: 'm-def' })),
    );
  });

  it('成员配置指向已删的供应商 → 该档不可用：不置 flag、不建队（下次启动重试）', async () => {
    seedDefaultAgent('m-pick', 'def-pick', { providerId: 'prov-a', modelName: 'm-def' });
    setMemberOverride(getDb(), 'm-pick', { providerId: 'prov-gone', modelName: 'm-gone' });

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(assemblePresetTeam).not.toHaveBeenCalled();
    expect(summary.noBinding).toEqual(expect.arrayContaining(['ws1']));
  });
});

// ─── #5 agent-model-ref ─────────────────────────────────────────────────────

describe('#5 resolveAgentModelRef：成员配置 ?? 定义', () => {
  it('有成员配置取配置，没有取定义——与解析链 resolveMemberModel 逐值一致', () => {
    expect(resolveAgentModelRef('m-1')).toEqual({ providerId: 'prov-a', modelName: 'm-def' });

    setMemberOverride(getDb(), 'm-1', { providerId: 'prov-b', modelName: 'm-b' });
    expect(resolveAgentModelRef('m-1')).toEqual({ providerId: 'prov-b', modelName: 'm-b' });

    // 三条可达状态（跟随定义 / 单独配置 / 定义没有模型且成员没配）下与解析链同一个供应商、
    // 同一个模型名。第三条解析链给 null、这里给 { providerId: null }——本模块的既有契约
    // （定义存在但两处都没配供应商 → providerId 为 null），消费方取的是 `?.providerId ?? null`
    for (const instanceId of ['m-1', 'm-2', 'm-nm']) {
      const chain = resolveMemberModel(instanceId);
      const ref = resolveAgentModelRef(instanceId);
      expect(ref?.providerId ?? null, instanceId).toBe(chain?.providerId ?? null);
      if (chain) expect(ref?.modelName, instanceId).toBe(chain.modelName);
    }
  });

  it('成员行不存在 → null；定义没有模型且成员没配 → providerId 为 null、modelName 仍是定义的', () => {
    expect(resolveAgentModelRef('m-nope')).toBeNull();
    expect(resolveAgentModelRef('m-nm')).toEqual({ providerId: null, modelName: 'm-x' });
  });

  it('派发让位判定的数据源跟着走：按成员配置的供应商判（派发准入自 2026-12-15 起另经解析链认会话临时模型，见 turn-model-override.test.ts）', () => {
    setMemberOverride(getDb(), 'm-1', { providerId: 'prov-b', modelName: 'm-b' });
    expect(resolveAgentModelRef('m-1')?.providerId).toBe('prov-b');

    // prov-b 上限 1 且已被别的链占满；prov-a 有空位
    getDb().prepare(`UPDATE model_providers SET max_concurrency = 1 WHERE id = 'prov-b'`).run();
    dispatchGate.admitOrEnqueue({ taskId: 't-other', providerId: 'prov-b', start: async () => undefined });

    // 成员配置在 prov-b 的链按 prov-b 判满 → 让位
    expect(dispatchGate.isBlockedForResume('m-1')).toBe(true);
    // 对照：跟随定义（prov-a）的成员不受 prov-b 满的影响
    expect(dispatchGate.isBlockedForResume('m-2')).toBe(false);
  });
});

// ─── #17 deleteProvider ─────────────────────────────────────────────────────

describe('#17 deleteProvider：定义与成员配置阻断；会话临时自动清除后放行（§12）', () => {
  const DEFS_SENTENCE =
    '请先在这些智能体中更换模型（智能体页 → 配置），或删除相关智能体后再删除供应商。';
  const MEMBERS_SENTENCE = '请先在这些成员里恢复跟随定义，或移除相关成员后再删除供应商。';

  it('只有成员配置引用该供应商 → 阻断；文案带成员名与工作空间名；供应商与密钥都还在', async () => {
    setMemberOverride(getDb(), 'm-1', { providerId: 'prov-b', modelName: 'm-b' });
    setMemberOverride(getDb(), 'm-2', { providerId: 'prov-b', modelName: 'm-b' });

    const err = await errorOf(deleteProvider('prov-b'));

    expect((err as Error).message).toBe(
      `供应商正在被 2 个工作空间成员单独使用：Momo（工作空间「WS-甲」）、Momo（工作空间「WS-乙」）。${MEMBERS_SENTENCE}`,
    );
    expect(getProvider('prov-b')).not.toBeNull();
    expect(secrets.has('provider.prov-b.api_key')).toBe(true);
  });

  it('只有会话临时模型引用 → 自动清除后放行：供应商删掉、临时行清空、受影响会话落一条「已恢复默认」行', async () => {
    setSessionOverride(getDb(), 's-1', 'm-1', { providerId: 'prov-b', modelName: 'm-b' });
    // 会话里有一轮对话才落提示行（空会话不落——见下一条）
    insertMessage({ sessionId: 's-1', sender: 'owner', eventType: 'm.room.message', body: '你好' });

    await expect(deleteProvider('prov-b')).resolves.toBeUndefined();

    expect(getProvider('prov-b')).toBeNull();
    expect(secrets.has('provider.prov-b.api_key')).toBe(false);
    expect(
      getDb().prepare('SELECT COUNT(*) AS n FROM session_model_overrides WHERE model_provider_id = ?').get('prov-b'),
    ).toEqual({ n: 0 });
    // 文案与系统行形状的完整用例在 tests/im/set-model-override.test.ts；这里只锁「受影响会话各一条」
    const bodies = listMessagesBySession('s-1')
      .filter((m) => m.sender === 'system')
      .map((m) => m.body);
    expect(bodies).toEqual(['本会话模型已恢复默认（Momo）']);
  });

  it('空会话（没有任何消息）上的临时行被清时不落系统行——落了它就不再是空会话', async () => {
    setSessionOverride(getDb(), 's-1', 'm-1', { providerId: 'prov-b', modelName: 'm-b' });

    await expect(deleteProvider('prov-b')).resolves.toBeUndefined();

    expect(getProvider('prov-b')).toBeNull();
    expect(
      getDb().prepare('SELECT COUNT(*) AS n FROM session_model_overrides WHERE model_provider_id = ?').get('prov-b'),
    ).toEqual({ n: 0 });
    expect(listMessagesBySession('s-1')).toEqual([]);
  });

  it('三类同时引用 → 仍阻断；文案只有定义与成员配置两句（会话临时不阻断，不夹带），临时行与供应商都不动', async () => {
    seedDefinition(getDb(), 'def-b', 'Coder', { providerId: 'prov-b', modelName: 'm-b' });
    setMemberOverride(getDb(), 'm-1', { providerId: 'prov-b', modelName: 'm-b' });
    setSessionOverride(getDb(), 's-1', 'm-1', { providerId: 'prov-b', modelName: 'm-b' });

    const err = await errorOf(deleteProvider('prov-b'));

    expect((err as Error).message).toBe(
      [
        `供应商正在被 1 个智能体使用：Coder。${DEFS_SENTENCE}`,
        `供应商正在被 1 个工作空间成员单独使用：Momo（工作空间「WS-甲」）。${MEMBERS_SENTENCE}`,
      ].join('\n'),
    );
    expect(getProvider('prov-b')).not.toBeNull();
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM session_model_overrides').get()).toEqual({ n: 1 });
    expect(listMessagesBySession('s-1')).toEqual([]);
  });

  it('只被定义引用 → 文案与改造前逐字相同（不夹带另外两句）', async () => {
    const err = await errorOf(deleteProvider('prov-a'));

    expect((err as Error).message).toBe(`供应商正在被 1 个智能体使用：Momo。${DEFS_SENTENCE}`);
    expect(getProvider('prov-a')).not.toBeNull();
  });

  it('成员没单独配置的不算成员配置引用；半截行也不算（与解析链「两列皆非空才算配置」同口径）', async () => {
    // m-1 / m-2 跟随定义（定义在 prov-a）——对 prov-b 没有引用
    // 半截行：只写了供应商、没写模型名
    getDb()
      .prepare(`UPDATE workspace_agent_members SET model_provider_id = 'prov-b' WHERE instance_id = 'm-1'`)
      .run();

    await expect(deleteProvider('prov-b')).resolves.toBeUndefined();

    expect(getProvider('prov-b')).toBeNull();
    expect(secrets.has('provider.prov-b.api_key')).toBe(false);
  });
});
