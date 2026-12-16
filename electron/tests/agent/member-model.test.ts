// electron/tests/agent/member-model.test.ts
//
// 模型解析链 member-model.ts（spec docs/specs/2026-12-15-member-session-model-override-design.md
// §5.1 / §5.2 / §6.2）。锁什么：
//   - 三层优先级：会话临时 ?? 成员配置 ?? 定义；别的会话不受影响
//   - 思维配置按层取值（§5.2）：成员 / 会话这层留空 = null（跟随模型级），不继承定义的
//   - applyMemberModel 只换模型三字段；override 为 null 原样返回
//   - 定义与成员都没有模型 → null；成员行不存在 → null
//   - 坏 JSON / 形状不合法的 thinking_json 读回 null（不炸）
//   - buildTurnModelOverride：与 buildSpawnOpts 对同一「有效定义」的产出逐字段一致
//     （同一套 resolve 系列）；十个字段全部必填；streamIdleTimeoutMs 恒发实际供应商的有效值
//     （跨供应商不沿用配置模型那一份）；密钥经 resolveApiKey（成员覆盖优先）；供应商不存在抛中文错误
//   - 叶子纪律：member-model.ts 的 import 不含 runtime-registry / start-chain / router-*，
//     依赖面恰为允许清单（源码读取型锁，照 runner-lookup-lock.test.ts）
//
// 夹具：AP_USER_DATA_DIR 指向临时目录 + runMigrations()（走 097 之后的真实迁移）+ getDb()
// 单例（范式同 resolve-model-limits.test.ts）；存量形态行用裸 SQL 造——写入路径（IPC）是后续
// 任务，这里只造读取面的输入。密钥环装假实现（setKeychainImpl），不触真实钥匙串。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 只静音日志（进程边界：控制台 / 日志文件）——迁移链、库、resolve 系列全部真实。
// 不静音的话每条用例打印近百行「Applying migration」，淹没真正的失败信息（同目录既有做法）。
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Database as DB } from 'better-sqlite3';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import {
  applyMemberModel,
  buildTurnModelOverride,
  readMemberModelOverride,
  resolveMemberModel,
  resolveTurnModel,
} from '../../src/main/agent/member-model';
import { buildSpawnOpts } from '../../src/main/agent/spawn-helpers';
import { DEFAULT_STREAM_IDLE_TIMEOUT_SEC } from '../../src/main/agent/provider-crud';
import { getAgentDefinition } from '../../src/main/agent/agent-queries';
import type { AgentDefinition } from '../../src/main/agent/types';
import type { ResolvedModel } from '../../src/main/agent/member-model';

/** 设计 §6.2 的十个字段——`TurnModelOverride` 全部必填 */
const TURN_MODEL_FIELDS = [
  'modelName',
  'modelBaseUrl',
  'modelPlatform',
  'llmApiKey',
  'thinking',
  'contextWindow',
  'outputTokens',
  'modelMaxTokensParam',
  'streamIdleTimeoutMs',
  'vision',
] as const;

const tmpRoot = path.join(os.tmpdir(), `ap-member-model-test-${Date.now()}-${process.pid}`);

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
});

// ─── 种子（裸 SQL）──────────────────────────────────────────────────────────

function seedWorkspace(db: DB, wsId: string): void {
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, 'WS', '', '/tmp/ws', 0, '@owner:s', '📁')`,
  ).run(wsId);
}

interface ProviderSeed {
  platform?: 'openai' | 'anthropic';
  baseUrl?: string;
  /** 迁移 096：NULL=默认 600s，0=不限制 */
  streamIdleTimeoutSec?: number | null;
}

function seedProvider(db: DB, id: string, seed: ProviderSeed = {}): void {
  db.prepare(
    `INSERT INTO model_providers
       (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, stream_idle_timeout_sec)
     VALUES (?, ?, ?, ?, NULL, 0, ?, NULL, ?)`,
  ).run(
    id,
    id,
    seed.baseUrl ?? `https://${id}.test/v1`,
    `provider.${id}.api_key`,
    seed.platform ?? 'openai',
    seed.streamIdleTimeoutSec ?? null,
  );
}

interface ModelRowSeed {
  contextWindow?: number | null;
  thinkingJson?: string | null;
  vision?: number | null;
}

/** provider_models 行（用户覆盖列可空） */
function seedModelRow(db: DB, providerId: string, modelId: string, seed: ModelRowSeed = {}): void {
  db.prepare(
    `INSERT INTO provider_models (provider_id, model_id, enabled, added_at, context_window, thinking_json, vision)
     VALUES (?, ?, 1, 1000, ?, ?, ?)`,
  ).run(providerId, modelId, seed.contextWindow ?? null, seed.thinkingJson ?? null, seed.vision ?? null);
}

interface DefinitionSeed {
  /** null = 定义没有模型（agent_definitions.model_provider_id 可空） */
  providerId: string | null;
  modelName: string;
  thinkingJson?: string | null;
}

function seedDefinition(db: DB, defId: string, seed: DefinitionSeed): void {
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
        source, description, icon_emoji, model_provider_id, model_name, task_driven, thinking_json)
     VALUES (?, ?, ?, '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1, ?)`,
  ).run(defId, defId.toUpperCase(), defId, seed.providerId, seed.modelName, seed.thinkingJson ?? null);
}

function seedMember(db: DB, instanceId: string, defId: string): void {
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, 'ws1', ?, ?, 1)`,
  ).run(instanceId, defId, `agent-${instanceId}`);
}

function seedSession(db: DB, sessionId: string): void {
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at, session_type)
     VALUES (?, 'ws1', '测试会话', 0, 'chat', 1, 1, 'quick')`,
  ).run(sessionId);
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
  ).run(
    model?.providerId ?? null,
    model?.modelName ?? null,
    model?.thinkingJson ?? null,
    instanceId,
  );
}

/** 落 / 清会话临时模型行（主键 session_id + instance_id，重设是覆盖不是两行） */
function setSessionOverride(
  db: DB,
  sessionId: string,
  instanceId: string,
  model: RawModelColumns | null,
): void {
  if (model === null) {
    db.prepare(
      'DELETE FROM session_model_overrides WHERE session_id = ? AND instance_id = ?',
    ).run(sessionId, instanceId);
    return;
  }
  db.prepare(
    `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name, thinking_json)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (session_id, instance_id) DO UPDATE SET
       model_provider_id = excluded.model_provider_id,
       model_name = excluded.model_name,
       thinking_json = excluded.thinking_json`,
  ).run(sessionId, instanceId, model.providerId, model.modelName, model.thinkingJson ?? null);
}

/**
 * 成员密钥覆盖的绑定态（spec §5.4）：一把覆盖密钥 + 成员行两列记归属（迁移 097 的
 * api_key_override / api_key_override_provider_id）。设置 = 两样一起写，清除 = 两样一起清。
 * 写入路径（updateAssignmentApiKey 绑定供应商）是后续任务，这里按规则的终态直接造。
 */
function setApiKeyOverride(instanceId: string, providerId: string | null): void {
  if (providerId === null) secrets.delete(`agent.${instanceId}.api_key_override`);
  else secrets.set(`agent.${instanceId}.api_key_override`, 'override-key');
  getDb()
    .prepare(
      `UPDATE workspace_agent_members
          SET api_key_override = ?, api_key_override_provider_id = ?
        WHERE instance_id = ?`,
    )
    .run(providerId === null ? 0 : 1, providerId, instanceId);
}

/** 成员行的密钥覆盖两列（断言夹具确实处在绑定态 / 已清除，不让夹具悄悄漂移） */
function apiKeyOverrideRow(instanceId: string): {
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
  return row as {
    api_key_override: number;
    api_key_override_provider_id: string | null;
  };
}

/** 基线夹具：工作空间 + 两个供应商（各有密钥）+ 定义 def-1（prov-a / m-def）+ 成员 m-1 + 会话 s-1 / s-2 */
function seedBase(): void {
  const db = getDb();
  seedWorkspace(db, 'ws1');
  seedProvider(db, 'prov-a');
  seedProvider(db, 'prov-b');
  secrets.set('provider.prov-a.api_key', 'key-a');
  secrets.set('provider.prov-b.api_key', 'key-b');
  seedDefinition(db, 'def-1', { providerId: 'prov-a', modelName: 'm-def' });
  seedMember(db, 'm-1', 'def-1');
  seedSession(db, 's-1');
  seedSession(db, 's-2');
}

// ─── 三层优先级 ─────────────────────────────────────────────────────────────

describe('resolveMemberModel / resolveTurnModel：三层优先级', () => {
  it('三层优先级：无覆盖 → definition；成员覆盖 → member；会话临时 → session，别的会话仍是 member', () => {
    const db = getDb();

    // 1) 没有任何覆盖：跟随定义
    expect(resolveMemberModel('m-1')).toEqual({
      source: 'definition',
      providerId: 'prov-a',
      modelName: 'm-def',
      thinkingJson: null,
    });

    // 2) 设成员配置：成员覆盖压过定义
    setMemberOverride(db, 'm-1', { providerId: 'prov-b', modelName: 'm-member' });
    expect(resolveMemberModel('m-1')).toEqual({
      source: 'member',
      providerId: 'prov-b',
      modelName: 'm-member',
      thinkingJson: null,
    });

    // 3) 再设该会话的临时模型：只有 s-1 用它，别的会话仍是成员配置
    setSessionOverride(db, 's-1', 'm-1', { providerId: 'prov-a', modelName: 'm-session' });
    expect(resolveTurnModel('s-1', 'm-1')).toEqual({
      source: 'session',
      providerId: 'prov-a',
      modelName: 'm-session',
      thinkingJson: null,
    });
    expect(resolveTurnModel('s-2', 'm-1')).toEqual({
      source: 'member',
      providerId: 'prov-b',
      modelName: 'm-member',
      thinkingJson: null,
    });
    // 成员配置本身不因会话临时模型而变
    expect(resolveMemberModel('m-1')?.source).toBe('member');
    expect(readMemberModelOverride('m-1')).toEqual({
      providerId: 'prov-b',
      modelName: 'm-member',
      thinkingJson: null,
    });
  });

  it('会话临时之下没有成员配置时直接是定义；清除临时模型后回落到定义', () => {
    const db = getDb();
    setSessionOverride(db, 's-1', 'm-1', { providerId: 'prov-b', modelName: 'm-session' });
    expect(resolveTurnModel('s-1', 'm-1')).toEqual({
      source: 'session',
      providerId: 'prov-b',
      modelName: 'm-session',
      thinkingJson: null,
    });

    setSessionOverride(db, 's-1', 'm-1', null);
    expect(resolveTurnModel('s-1', 'm-1')).toEqual({
      source: 'definition',
      providerId: 'prov-a',
      modelName: 'm-def',
      thinkingJson: null,
    });
  });

  it('定义与成员都没有模型：resolveMemberModel 返回 null（连带 resolveTurnModel / readMemberModelOverride）', () => {
    const db = getDb();
    seedDefinition(db, 'def-none', { providerId: null, modelName: '' });
    seedMember(db, 'm-none', 'def-none');

    expect(resolveMemberModel('m-none')).toBeNull();
    expect(resolveTurnModel('s-1', 'm-none')).toBeNull();
    expect(readMemberModelOverride('m-none')).toBeNull();
  });

  it('成员行不存在：三个读取函数都返回 null（不抛）', () => {
    expect(resolveMemberModel('m-nope')).toBeNull();
    expect(resolveTurnModel('s-1', 'm-nope')).toBeNull();
    expect(readMemberModelOverride('m-nope')).toBeNull();
  });

  it('半截配置行（只写了供应商、没写模型名）按没有配置处理 → 跟随定义', () => {
    const db = getDb();
    db.prepare(`UPDATE workspace_agent_members SET model_provider_id = 'prov-b' WHERE instance_id = 'm-1'`).run();

    expect(readMemberModelOverride('m-1')).toBeNull();
    expect(resolveMemberModel('m-1')).toEqual({
      source: 'definition',
      providerId: 'prov-a',
      modelName: 'm-def',
      thinkingJson: null,
    });
  });
});

// ─── 思维配置按层取值 ───────────────────────────────────────────────────────

describe('思维配置按层取值（spec §5.2）', () => {
  it('成员留空思维配置不继承定义的', () => {
    const db = getDb();
    db.prepare(`UPDATE agent_definitions SET thinking_json = ? WHERE id = 'def-1'`).run(
      JSON.stringify({ mode: 'on', effort: 'high' }),
    );

    // 来源是定义：带上定义的思维配置
    expect(resolveMemberModel('m-1')?.thinkingJson).toEqual({ mode: 'on', effort: 'high' });

    // 成员配置留空 → null（不是定义的那份：定义的思维配置是给定义的模型调的）
    setMemberOverride(db, 'm-1', {
      providerId: 'prov-b',
      modelName: 'm-member',
      thinkingJson: null,
    });
    expect(resolveMemberModel('m-1')).toEqual({
      source: 'member',
      providerId: 'prov-b',
      modelName: 'm-member',
      thinkingJson: null,
    });

    // 成员配置写了思维配置 → 取成员的
    setMemberOverride(db, 'm-1', {
      providerId: 'prov-b',
      modelName: 'm-member',
      thinkingJson: JSON.stringify({ mode: 'off', effort: null }),
    });
    expect(resolveMemberModel('m-1')?.thinkingJson).toEqual({ mode: 'off', effort: null });
  });

  it('会话临时层留空思维配置：不继承成员配置的，也不继承定义的', () => {
    const db = getDb();
    db.prepare(`UPDATE agent_definitions SET thinking_json = ? WHERE id = 'def-1'`).run(
      JSON.stringify({ mode: 'on', effort: 'high' }),
    );
    setMemberOverride(db, 'm-1', {
      providerId: 'prov-b',
      modelName: 'm-member',
      thinkingJson: JSON.stringify({ mode: 'off', effort: null }),
    });
    setSessionOverride(db, 's-1', 'm-1', {
      providerId: 'prov-a',
      modelName: 'm-session',
      thinkingJson: null,
    });

    expect(resolveTurnModel('s-1', 'm-1')?.thinkingJson).toBeNull();

    // 会话层写了 → 取会话的
    setSessionOverride(db, 's-1', 'm-1', {
      providerId: 'prov-a',
      modelName: 'm-session',
      thinkingJson: JSON.stringify({ mode: 'auto', effort: null }),
    });
    expect(resolveTurnModel('s-1', 'm-1')?.thinkingJson).toEqual({ mode: 'auto', effort: null });
  });

  it('坏 JSON / 形状不合法的 thinking_json 读回 null（成员层与会话层，不炸）', () => {
    const db = getDb();
    for (const bad of ['{not json', '{"mode":"bogus"}', '[]', '"on"', '{"mode":"on"}']) {
      setMemberOverride(db, 'm-1', {
        providerId: 'prov-b',
        modelName: 'm-member',
        thinkingJson: bad,
      });
      setSessionOverride(db, 's-1', 'm-1', {
        providerId: 'prov-a',
        modelName: 'm-session',
        thinkingJson: bad,
      });

      // 模型引用照常读出，只有思维配置读回 null
      expect(readMemberModelOverride('m-1'), `成员层 ${bad}`).toEqual({
        providerId: 'prov-b',
        modelName: 'm-member',
        thinkingJson: null,
      });
      expect(resolveMemberModel('m-1')?.thinkingJson, `成员层 ${bad}`).toBeNull();
      expect(resolveTurnModel('s-1', 'm-1')?.thinkingJson, `会话层 ${bad}`).toBeNull();
    }
  });
});

// ─── applyMemberModel ───────────────────────────────────────────────────────

describe('applyMemberModel', () => {
  function makeDef(): AgentDefinition {
    return {
      id: 'def-1',
      name: '小助手',
      slug: 'def-1',
      version: '1',
      runtime: 'declarative',
      systemPrompt: '你是小助手',
      defaultTools: [{ kind: 'builtin', ref: 'read_file' }],
      defaultMcps: [{ kind: 'mcp', ref: 'fs' }],
      defaultSkills: [{ kind: 'skill', ref: 'code-review' }],
      source: 'custom',
      description: '描述',
      iconEmoji: '🤖',
      workspaceId: null,
      modelProviderId: 'prov-a',
      modelName: 'm-def',
      taskDriven: true,
      thinkingJson: { mode: 'on', effort: 'high' },
      deniedTools: ['bash'],
    };
  }

  it('applyMemberModel 只换模型三字段', () => {
    const def = makeDef();
    const override = {
      providerId: 'prov-b',
      modelName: 'm-member',
      thinkingJson: { mode: 'off' as const, effort: null },
    };

    const out = applyMemberModel(def, override);

    // 逐字段：等于「定义 + 恰好三个模型字段被替换」——不许多出键（如 providerId）、不许少字段
    const expected: AgentDefinition = {
      ...def,
      modelProviderId: 'prov-b',
      modelName: 'm-member',
      thinkingJson: { mode: 'off', effort: null },
    };
    expect(out).toEqual(expected);
    expect(Object.keys(out).sort()).toEqual(Object.keys(def).sort());
    expect(out.modelProviderId).toBe('prov-b');
    expect(out.modelName).toBe('m-member');
    // 名称、提示词、默认工具 / MCP / 技能等原样
    expect(out.name).toBe('小助手');
    expect(out.systemPrompt).toBe('你是小助手');
    expect(out.defaultTools).toEqual([{ kind: 'builtin', ref: 'read_file' }]);
    expect(out.defaultTools).toBe(def.defaultTools);
    expect(out.defaultMcps).toBe(def.defaultMcps);
    expect(out.defaultSkills).toBe(def.defaultSkills);
    expect(out.deniedTools).toBe(def.deniedTools);
    // 入参不被改写
    expect(def.modelProviderId).toBe('prov-a');
    expect(def.thinkingJson).toEqual({ mode: 'on', effort: 'high' });

    // thinkingJson 被换成覆盖的值，含 null（留空 = 跟随模型级，不保留定义的）
    const blank = applyMemberModel(def, { ...override, thinkingJson: null });
    expect(blank.thinkingJson).toBeNull();
    expect(blank.modelProviderId).toBe('prov-b');
  });

  it('override 为 null 时原样返回（同一对象引用，不克隆不丢字段）', () => {
    const def = makeDef();
    expect(applyMemberModel(def, null)).toBe(def);
  });
});

// ─── buildTurnModelOverride ─────────────────────────────────────────────────

describe('buildTurnModelOverride', () => {
  /** 解析不出模型直接让用例失败（而不是把 null 传下去炸在别处） */
  function mustResolve(sessionId: string, instanceId: string): ResolvedModel {
    const resolved = resolveTurnModel(sessionId, instanceId);
    if (!resolved) throw new Error(`resolveTurnModel(${sessionId}, ${instanceId}) 应解析出模型`);
    return resolved;
  }

  /** 把会话临时模型落到 s-1 / m-1：glm-4.6 @ prov-a，用户列覆盖窗口，供应商流空闲超时设 0 */
  function seedSessionModel(): void {
    const db = getDb();
    db.prepare(`UPDATE model_providers SET stream_idle_timeout_sec = 0 WHERE id = 'prov-a'`).run();
    seedModelRow(db, 'prov-a', 'glm-4.6', { contextWindow: 131072, vision: 1 });
    setSessionOverride(db, 's-1', 'm-1', { providerId: 'prov-a', modelName: 'glm-4.6' });
  }

  it('与 buildSpawnOpts 对同一「有效定义」的产出逐字段一致（同一套 resolve 系列），定值不漂移', async () => {
    seedSessionModel();

    const resolved = mustResolve('s-1', 'm-1');
    const payload = await buildTurnModelOverride(resolved, 'm-1');

    // 对照组：spawn 链对「模型三字段换成会话临时模型」的有效定义会产出什么
    const def = getAgentDefinition('def-1');
    if (!def) throw new Error('夹具定义 def-1 不存在');
    const opts = await buildSpawnOpts({
      instanceId: 'm-1',
      agentUserId: 'agent-m-1',
      workspaceId: 'ws1',
      workspaceDir: '/tmp',
      def: applyMemberModel(def, {
        providerId: resolved.providerId,
        modelName: resolved.modelName,
        thinkingJson: resolved.thinkingJson,
      }),
      llmApiKey: payload.llmApiKey,
    });
    // 十个字段对同一「有效定义」逐字段等于 spawn 链的产出；只有 streamIdleTimeoutMs 不同口径——
    // 本载荷恒发有效值（spawn 侧缺省不带键 → 这里补默认 600s），见下方专项用例
    expect(payload).toEqual({
      modelName: opts.modelName,
      modelBaseUrl: opts.modelBaseUrl,
      modelPlatform: opts.modelPlatform,
      llmApiKey: opts.llmApiKey,
      thinking: opts.thinking,
      contextWindow: opts.contextWindow,
      outputTokens: opts.outputTokens,
      modelMaxTokensParam: opts.modelMaxTokensParam,
      streamIdleTimeoutMs: opts.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_SEC * 1000,
      vision: opts.vision,
    });

    // 十个字段全部必填（评审 Important #1）：键集恰好是这十个、没有 undefined——
    // toEqual 会忽略值为 undefined 的键，单靠它锁不住「字段在场」
    expect(Object.keys(payload).sort()).toEqual([...TURN_MODEL_FIELDS].sort());
    expect(Object.values(payload).some((v) => v === undefined)).toBe(false);

    // 定值：不只看「两处一致」，逐项钉住设计 §6.2 的十个字段
    expect(payload).toEqual({
      modelName: 'glm-4.6',
      modelBaseUrl: 'https://prov-a.test/v1',
      modelPlatform: 'openai',
      llmApiKey: 'key-a',
      thinking: { wire: 'effort', kind: 'toggle', mode: 'auto', effort: null },
      contextWindow: 131072, // 用户列覆盖
      outputTokens: 96000, // 目录（glm-4.6）
      modelMaxTokensParam: 'max_tokens', // 自定义端点
      streamIdleTimeoutMs: 0, // 供应商设 0 = 不限制
      vision: true, // provider_models.vision = 1
    });
  });

  it('思维配置按层解析：会话层留空 → 模型级 → auto，不带上定义的 on/high', async () => {
    const db = getDb();
    // 定义给自己的模型调的是 on/high；成员配置 on/high；会话临时层留空
    db.prepare(`UPDATE agent_definitions SET thinking_json = ? WHERE id = 'def-1'`).run(
      JSON.stringify({ mode: 'on', effort: 'high' }),
    );
    setMemberOverride(db, 'm-1', {
      providerId: 'prov-b',
      modelName: 'm-member',
      thinkingJson: JSON.stringify({ mode: 'on', effort: 'high' }),
    });
    seedModelRow(db, 'prov-a', 'm-session');
    setSessionOverride(db, 's-1', 'm-1', { providerId: 'prov-a', modelName: 'm-session' });

    const resolved = mustResolve('s-1', 'm-1');
    const blank = await buildTurnModelOverride(resolved, 'm-1');
    // 模型级没有配置 → auto（不是 on）
    expect(blank.thinking).toEqual({ wire: 'effort', kind: 'none', mode: 'auto', effort: null });

    // 模型级有配置 → 跟随模型级
    db.prepare(`UPDATE provider_models SET thinking_json = ? WHERE model_id = 'm-session'`).run(
      JSON.stringify({ mode: 'off', effort: null }),
    );
    const modelLevel = await buildTurnModelOverride(resolved, 'm-1');
    expect(modelLevel.thinking).toEqual({ wire: 'effort', kind: 'none', mode: 'off', effort: null });

    // 会话层写了 → 取会话层的
    setSessionOverride(db, 's-1', 'm-1', {
      providerId: 'prov-a',
      modelName: 'm-session',
      thinkingJson: JSON.stringify({ mode: 'on', effort: null }),
    });
    const sessionLevel = await buildTurnModelOverride(mustResolve('s-1', 'm-1'), 'm-1');
    expect(sessionLevel.thinking).toEqual({ wire: 'effort', kind: 'none', mode: 'on', effort: null });

    // 来源是成员配置时同理：成员层留空 → 跟随模型级（上面已把该模型级设成 off），
    // 不带上定义的 on/high
    setSessionOverride(db, 's-1', 'm-1', null);
    setMemberOverride(db, 'm-1', {
      providerId: 'prov-a',
      modelName: 'm-session',
      thinkingJson: null,
    });
    const memberBlank = await buildTurnModelOverride(
      mustResolve('s-1', 'm-1'),
      'm-1',
    );
    expect(memberBlank.thinking).toEqual({ wire: 'effort', kind: 'none', mode: 'off', effort: null });
  });

  it('密钥经 resolveApiKey：成员覆盖密钥优先，其次供应商密钥；都没有则抛中文错误', async () => {
    const db = getDb();
    setSessionOverride(db, 's-1', 'm-1', { providerId: 'prov-a', modelName: 'm-session' });
    const resolved = mustResolve('s-1', 'm-1');

    // 成员没有覆盖密钥 → 供应商自己的密钥
    expect(apiKeyOverrideRow('m-1')).toEqual({
      api_key_override: 0,
      api_key_override_provider_id: null,
    });
    const byProvider = await buildTurnModelOverride(resolved, 'm-1');
    expect(byProvider.llmApiKey).toBe('key-a');

    // 成员覆盖密钥优先。绑定态（spec §5.4）= 密钥环里的覆盖密钥 + 成员行两列记归属
    // （迁移 097 的 api_key_override / api_key_override_provider_id）——夹具按规则的终态造，
    // 读取面落地绑定规则后不用再改
    setApiKeyOverride('m-1', 'prov-a');
    expect(apiKeyOverrideRow('m-1')).toEqual({
      api_key_override: 1,
      api_key_override_provider_id: 'prov-a',
    });
    const byOverride = await buildTurnModelOverride(resolved, 'm-1');
    expect(byOverride.llmApiKey).toBe('override-key');

    // 都没有 → 抛错（不静默发空密钥）：覆盖密钥清除（两列一并清空）、供应商密钥也没有
    setApiKeyOverride('m-1', null);
    expect(apiKeyOverrideRow('m-1')).toEqual({
      api_key_override: 0,
      api_key_override_provider_id: null,
    });
    secrets.delete('provider.prov-a.api_key');
    await expect(buildTurnModelOverride(resolved, 'm-1')).rejects.toThrow(/API key 丢失/);
  });

  it('供应商不存在：抛「供应商不存在: <id>」', async () => {
    const db = getDb();
    // 供应商已删、临时模型行还在（存量形态：密钥 / 供应商被删后残留的引用）
    setSessionOverride(db, 's-1', 'm-1', { providerId: 'prov-gone', modelName: 'm-session' });
    const resolved = mustResolve('s-1', 'm-1');

    await expect(buildTurnModelOverride(resolved, 'm-1')).rejects.toThrow('供应商不存在: prov-gone');
  });

  it('成员不存在：抛中文错误（拿不到定义，思维配置无从按层解析）', async () => {
    const resolved = { source: 'session' as const, providerId: 'prov-a', modelName: 'm-x', thinkingJson: null };
    await expect(buildTurnModelOverride(resolved, 'm-nope')).rejects.toThrow('成员不存在: m-nope');
  });

  it('streamIdleTimeoutMs 恒发实际供应商的有效值：缺省 = 600000，0 = 不限制，自定义秒数 → 毫秒', async () => {
    const db = getDb();
    const resolved = {
      source: 'session' as const,
      providerId: 'prov-a',
      modelName: 'm-session',
      thinkingJson: null,
    };

    // 缺省（NULL）→ 默认 600 秒。不是「不带键」：接收侧按 { ...config, ...model } 并入，
    // 不带键会沿用本轮配置里配置模型供应商的那一份（见下一个用例）
    const byDefault = await buildTurnModelOverride(resolved, 'm-1');
    expect(byDefault.streamIdleTimeoutMs).toBe(600000);

    // 0 = 不限制 → 照发 0
    db.prepare(`UPDATE model_providers SET stream_idle_timeout_sec = 0 WHERE id = 'prov-a'`).run();
    const unlimited = await buildTurnModelOverride(resolved, 'm-1');
    expect(unlimited.streamIdleTimeoutMs).toBe(0);

    // 自定义秒数 → 毫秒
    db.prepare(`UPDATE model_providers SET stream_idle_timeout_sec = 30 WHERE id = 'prov-a'`).run();
    const custom = await buildTurnModelOverride(resolved, 'm-1');
    expect(custom.streamIdleTimeoutMs).toBe(30000);

    // 改回缺省 → 每次现读，回到默认
    db.prepare(`UPDATE model_providers SET stream_idle_timeout_sec = NULL WHERE id = 'prov-a'`).run();
    const backToDefault = await buildTurnModelOverride(resolved, 'm-1');
    expect(backToDefault.streamIdleTimeoutMs).toBe(600000);
  });

  it('临时模型的供应商与配置模型的供应商不同时，超时值取临时模型供应商的（并入本轮配置后压过配置模型那一份）', async () => {
    const db = getDb();
    // 配置模型（定义 def-1）在 prov-a；会话临时模型在 prov-b——两个供应商各有各的流空闲超时
    setSessionOverride(db, 's-1', 'm-1', { providerId: 'prov-b', modelName: 'm-session' });
    const setProv = db.prepare(`UPDATE model_providers SET stream_idle_timeout_sec = ? WHERE id = ?`);

    /** 配置模型那一份：spawn 链对定义（prov-a / m-def）的产出，即 AGENT_CONFIG 会带的值 */
    async function configOptsOfDefinition() {
      const def = getAgentDefinition('def-1');
      if (!def) throw new Error('夹具定义 def-1 不存在');
      return buildSpawnOpts({
        instanceId: 'm-1',
        agentUserId: 'agent-m-1',
        workspaceId: 'ws1',
        workspaceDir: '/tmp',
        def,
        llmApiKey: 'key-a',
      });
    }

    const cases = [
      // 配置模型的供应商「不限制」、临时模型的供应商缺省：临时模型那一轮用默认 600 秒——
      // 沿用配置模型那一份的话，临时模型的死连接永不超时
      { a: 0, b: null, expected: 600000 },
      // 配置模型的供应商 30 秒、临时模型的供应商缺省：仍是默认 600 秒——沿用的话 30 秒空闲即被砍
      { a: 30, b: null, expected: 600000 },
      // 临时模型的供应商自己设了值：取它自己的，不看配置模型的
      { a: null, b: 30, expected: 30000 },
      { a: 0, b: 0, expected: 0 },
    ];
    for (const { a, b, expected } of cases) {
      setProv.run(a, 'prov-a');
      setProv.run(b, 'prov-b');
      const label = `prov-a=${a} / prov-b=${b}`;

      const configOpts = await configOptsOfDefinition();
      // 场景坐实：配置模型的供应商设了值时，AGENT_CONFIG 那一份确实带着它
      expect(configOpts.streamIdleTimeoutMs).toBe(a === null ? undefined : a === 0 ? 0 : a * 1000);

      const payload = await buildTurnModelOverride(mustResolve('s-1', 'm-1'), 'm-1');
      expect(payload.streamIdleTimeoutMs, label).toBe(expected);

      // 接收侧的并入公式（设计 §6.2 `{ ...config, ...model }`）：并入后本轮生效的是临时模型供应商的值
      const merged = { ...configOpts, ...payload };
      expect(merged.streamIdleTimeoutMs, `并入后 ${label}`).toBe(expected);
    }
  });

  it('输出上限参数名跟随 resolveMaxTokensParam：官方端点 + gpt-5 系 → max_completion_tokens', async () => {
    const db = getDb();
    seedProvider(db, 'prov-openai', { baseUrl: '' });
    secrets.set('provider.prov-openai.api_key', 'key-o');
    setSessionOverride(db, 's-1', 'm-1', { providerId: 'prov-openai', modelName: 'gpt-5-mini' });

    const resolved = mustResolve('s-1', 'm-1');
    const payload = await buildTurnModelOverride(resolved, 'm-1');
    expect(payload.modelMaxTokensParam).toBe('max_completion_tokens');
    expect(payload.llmApiKey).toBe('key-o'); // 用的是实际供应商的密钥
  });
});

// ─── 叶子纪律锁 ─────────────────────────────────────────────────────────────

const MEMBER_MODEL_SRC = path.resolve(__dirname, '../../src/main/agent/member-model.ts');

/** 允许的依赖面（设计 §5「叶子模块」+ resolveMaxTokensParam / parseThinkingConfig 两个叶子工具模块） */
const ALLOWED_IMPORTS = [
  '../storage/db', // getDb
  '../llm/model-catalog', // resolveMaxTokensParam
  '../llm/provider-presets', // parseThinkingConfig、ThinkingConfig 类型
  './agent-queries', // rowToDef（定义行映射单点）
  './provider-crud', // getProvider、resolveStreamIdleTimeoutMsOverride
  './runtime-config', // TurnModelOverride（仅类型）
  './spawn-helpers', // resolve 系列
  './types', // AgentDefinition、MemberModelRef（仅类型）
];

/** 抽出全部 import 的模块说明符（静态 / 仅类型 / 动态），注释行不参与 */
function extractImportSpecifiers(src: string): string[] {
  const code = src
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join('\n');
  const found: string[] = [];
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of code.matchAll(re)) {
      if (m[1] !== undefined) found.push(m[1]);
    }
  }
  return found;
}

describe('叶子纪律锁（源码读取型，照 runner-lookup-lock.test.ts）', () => {
  it('member-model.ts 的 import 不含 runtime-registry / start-chain / router-*，依赖面恰为允许清单', () => {
    const src = fs.readFileSync(MEMBER_MODEL_SRC, 'utf8');
    const specifiers = extractImportSpecifiers(src);
    // 扫描面健全性：确实抽到了 import（正则失效时这里先红，而不是空集合恒绿）
    expect(specifiers.length).toBeGreaterThan(0);

    // 任务书的禁入清单：注册表 / start-chain / 路由
    const banned = specifiers.filter((s) => /runtime-registry|start-chain|router-/.test(s));
    expect(banned).toEqual([]);

    // 设计 §5：叶子模块只依赖下列模块——新增依赖必须同步改这份清单
    expect([...new Set(specifiers)].sort()).toEqual([...ALLOWED_IMPORTS].sort());
  });
});
