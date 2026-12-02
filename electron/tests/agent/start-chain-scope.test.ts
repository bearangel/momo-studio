// electron/tests/agent/start-chain-scope.test.ts
//
// start-chain 团队作用域接线回归锁（2026-12-01 团队作用域设计；T5 评审补）。
// 锁「团队会话 → 团队作用域 → 队长有派发面」链条在 spawn 装配层的第一跳：
// ensureMemberRuntime(instanceId, 团队作用域) 时——
//   1. buildSpawnOpts 收到的入参带 teamId（下游 buildDispatchSnapshot §5.2 按
//      会话团队归属过滤、团队能力层 §5.1 并入，都以这个入参为前提）
//   2. startAgentRuntime 收到的 scope 就是那个团队作用域（注册表按 inst@t1 键落地）
//
// 替身边界只有两个（各 vi.fn()，其余全真）：spawn-helpers 的 buildSpawnOpts、
// runtime-registry 的 startAgentRuntime——不真 spawn 子进程、不真注册运行时。
// resolveApiKey 走真路径：keychain 测试缝（setKeytarBackendForTest）注入 fake
// keytar 后端供 key。DB 用真实迁移链 + 裸 SQL 成员/定义/工作区/团队行。
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  setKeytarBackendForTest,
  setSecret,
  type KeytarLike,
} from '../../src/main/storage/keychain';
import { ensureMemberRuntime } from '../../src/main/agent/start-chain';
import { buildSpawnOpts } from '../../src/main/agent/spawn-helpers';
import {
  startAgentRuntime,
  agentRunners,
  __clearRuntimeRegistryForTest,
} from '../../src/main/agent/runtime-registry';
import { baseScope } from '../../src/main/agent/runtime-scope';

// 只替身两个边界；importOriginal 保留其余导出（resolveApiKey / agentRunners 等全真）
vi.mock('../../src/main/agent/spawn-helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/spawn-helpers')>();
  return { ...actual, buildSpawnOpts: vi.fn() };
});
vi.mock('../../src/main/agent/runtime-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/runtime-registry')>();
  return { ...actual, startAgentRuntime: vi.fn() };
});

const tmpRoot = path.join(os.tmpdir(), `ap-start-chain-scope-${Date.now()}-${process.pid}`);

const INST_ID = 'inst-sc';
const PROVIDER_ID = 'prov-sc';
const TEAM_ID = 'team-sc';
const TEAM_SCOPE = { instanceId: INST_ID, teamId: TEAM_ID };

// fake keytar 后端（进程内 Map；setSecret 经真实门面写入，getSecret 读回）
const secretStore = new Map<string, string>();
const fakeKeytar: KeytarLike = {
  setPassword: async (_service, account, value) => {
    secretStore.set(account, value);
  },
  getPassword: async (_service, account) => secretStore.get(account) ?? null,
  deletePassword: async (_service, account) => {
    secretStore.delete(account);
    return true;
  },
  findCredentials: async () => [],
};

beforeAll(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();

  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws-sc', 'WS一', '', '/tmp', 0, '@owner:s', '📁')`,
  ).run();
  db.prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default)
     VALUES (?, 'P', 'https://api.test.com', 'provider.prov-sc.api_key', null, 0)`,
  ).run(PROVIDER_ID);
  db.prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, model_provider_id)
     VALUES ('def-sc', 'A', 'a', '1', 'p', 'm', ?)`,
  ).run(PROVIDER_ID);
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, 'ws-sc', 'def-sc', 'agent-inst-sc', 0)`,
  ).run(INST_ID);
  db.prepare(
    `INSERT INTO teams (id, workspace_id, name, icon_emoji, leader_instance_id)
     VALUES (?, 'ws-sc', '山海小队', '⛰️', ?)`,
  ).run(TEAM_ID, INST_ID);

  // 假后端必须在 setSecret 之前安装，否则 setSecret 走生产 keytar，
  // 把测试值写进用户真实钥匙串（2026-12-02 发现，见 docs/dev/testing.md）
  setKeytarBackendForTest(fakeKeytar);

  // provider key 走真实 resolveApiKey 链解析成功（fake keytar 后端供值）
  await setSecret(`provider.${PROVIDER_ID}.api_key`, 'k');
  // 钉住：值落进了假后端（进程内 Map）而不是真实钥匙串
  expect(secretStore.get(`provider.${PROVIDER_ID}.api_key`)).toBe('k');
});

afterAll(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  setKeytarBackendForTest(null);
});

describe('ensureMemberRuntime × 团队作用域（spawn 装配层接线）', () => {
  beforeEach(() => {
    __clearRuntimeRegistryForTest();
    vi.mocked(buildSpawnOpts).mockClear();
    vi.mocked(startAgentRuntime).mockClear();
  });

  it('团队作用域：buildSpawnOpts 入参带 teamId，startAgentRuntime 收到同一团队作用域', async () => {
    await ensureMemberRuntime(INST_ID, TEAM_SCOPE);

    // 边界 1：装配入参携带作用域团队归属（派发快照过滤 + 团队能力并入的前提）
    expect(vi.mocked(buildSpawnOpts)).toHaveBeenCalledTimes(1);
    const input = vi.mocked(buildSpawnOpts).mock.calls[0]![0];
    expect(input.instanceId).toBe(INST_ID);
    expect(input.teamId).toBe(TEAM_ID);
    // 其余装配入参仍是成员身份（member row 真实读出）
    expect(input.agentUserId).toBe('agent-inst-sc');
    expect(input.workspaceId).toBe('ws-sc');

    // 边界 2：注册 scope 原样透传（注册表将按 inst@team-sc 键落地）
    expect(vi.mocked(startAgentRuntime)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(startAgentRuntime).mock.calls[0]![1]).toEqual(TEAM_SCOPE);

    // 未真 spawn / 未真注册：注册表保持空（startAgentRuntime 被替身）
    expect(agentRunners.size).toBe(0);
  });

  it('缺省作用域（基础）：buildSpawnOpts 入参 teamId=null，scope=基础作用域（既有行为锁）', async () => {
    await ensureMemberRuntime(INST_ID);

    const input = vi.mocked(buildSpawnOpts).mock.calls[0]![0];
    expect(input.teamId).toBeNull();
    expect(vi.mocked(startAgentRuntime).mock.calls[0]![1]).toEqual(baseScope(INST_ID));
  });
});
