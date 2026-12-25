// electron/tests/agent/preset-auto-provision.test.ts
//
// agent IPC 接线（设计 2026-12-25-preset-team-auto-provision §「触发点」6）：
//   - agent:enablePreset 新加入成员且默认模型就绪 → 补齐其余 3 人与山海小队（就位后置 flag）；
//   - 再次启用同一预设（joinedNow=false）不触发补位；
//   - 引导未完成（pending）→ 手动启用只加入该成员、不触发补位、不置 flag。
//
// 保真度（momo-test-rules）：真 DB + 真 YAML + 真编排层；只替身进程 / OS 边界——
// spawnForAgent 与假钥匙串取自 availability-runtime-stubs，RouterService 懒启动打桩，
// 其余（WarmPool / buildSpawnOpts / resolveApiKey / 注册表）都是生产实现。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ipcMain } from 'electron';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../src/main/agent/runtime-spawner', () => ({ spawnForAgent: vi.fn() }));
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureRouterService: vi.fn(async () => undefined),
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setKeychainImpl, __resetKeychainImplForTest } from '../../src/main/storage/keychain';
import { setBuiltinAgentsDir, clearBuiltinSuggestionsForTest } from '../../src/main/agent/builtin';
import { registerAgentHandlers } from '../../src/main/agent/ipc.handlers';
import { listMembers } from '../../src/main/agent/crud';
import { listTeams } from '../../src/main/agent/team';
import { getWorkspace } from '../../src/main/workspace/crud';
import { markOnboardingDone } from '../../src/main/onboarding/status';
import { updateGlobalSettings } from '../../src/main/settings/crud';
import { isShanhaiPresetDone } from '../../src/main/agent/preset-team-bootstrap';
import { __clearRuntimeRegistryForTest } from '../../src/main/agent/runtime-registry';
import { fakeKeychain, armSpawnStub } from './availability-runtime-stubs';

// 真身仓库资源目录（preset-team.test.ts 同源）——启用链解析真 YAML
const AGENTS_DIR = path.resolve(__dirname, '../../resources/agents');
const tmpRoot = path.join(os.tmpdir(), `ap-agent-preset-auto-${Date.now()}-${process.pid}`);

function handlerOf(channel: string): (...args: unknown[]) => unknown {
  const call = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.find(
    (c: unknown[]) => c[0] === channel,
  );
  if (!call) throw new Error(`通道未注册: ${channel}`);
  return call[1] as (...args: unknown[]) => unknown;
}

/** 插入测试供应商行（model_providers）——availability-runtime-stubs.fakeKeychain 匹配 pid 的 key */
function seedProvider(id: string): void {
  getDb()
    .prepare(
      `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default, created_at, platform, preset_key)
       VALUES (?, '测试供应商', 'https://api.test/v1', ?, NULL, 0, datetime('now'), 'openai', NULL)`,
    )
    .run(id, `provider.${id}.api_key`);
}

/** 裸 SQL 直插工作空间（preset-team-bootstrap.test.ts 夹具形状；不经 createWorkspace 的目录副作用） */
function seedWorkspace(id: string): void {
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, '@owner')`,
    )
    .run(id, id, path.join(tmpRoot, id));
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  clearBuiltinSuggestionsForTest();
  setBuiltinAgentsDir(AGENTS_DIR);
  seedProvider('pid');
  seedWorkspace('ws-enable');
  __clearRuntimeRegistryForTest();
  setKeychainImpl(fakeKeychain);
  armSpawnStub();
  (ipcMain.handle as ReturnType<typeof vi.fn>).mockClear();
  registerAgentHandlers();
});

afterEach(() => {
  __clearRuntimeRegistryForTest();
  __resetKeychainImplForTest();
  closeDb();
  setBuiltinAgentsDir(null);
  clearBuiltinSuggestionsForTest();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('agent IPC 预置团队接线', () => {
  it('agent:enablePreset 新加入成员且默认模型就绪 → 补齐 4 人与山海小队', async () => {
    markOnboardingDone(true);
    updateGlobalSettings({ defaultChatModel: { providerId: 'pid', modelId: 'm' } });
    const res = (await handlerOf('agent:enablePreset')(null, {
      slug: 'general-assistant', modelProviderId: 'pid', modelName: 'm', joinWorkspaceId: 'ws-enable',
    })) as { member: { instanceId: string } };
    expect(res.member.instanceId).toBeTruthy();
    expect(listMembers('ws-enable')).toHaveLength(4);
    const teams = listTeams('ws-enable');
    expect(teams).toHaveLength(1);
    expect(teams[0]!.name).toBe('山海小队');
    expect(teams[0]!.leaderInstanceId).toBe(res.member.instanceId);
    expect(getWorkspace('ws-enable')?.defaultAgentInstanceId).toBe(res.member.instanceId);
    expect(isShanhaiPresetDone('ws-enable')).toBe(true);
  });

  it('agent:enablePreset 再次启用同一预设（joinedNow=false）→ 不触发补位', async () => {
    markOnboardingDone(true);
    await handlerOf('agent:enablePreset')(null, {
      slug: 'general-assistant', modelProviderId: 'pid', modelName: 'm', joinWorkspaceId: 'ws-enable',
    });
    // 第一次触发时无绑定来源（noBinding）：只有 1 名成员、无团队、flag 未置
    expect(listMembers('ws-enable')).toHaveLength(1);
    expect(listTeams('ws-enable')).toEqual([]);
    updateGlobalSettings({ defaultChatModel: { providerId: 'pid', modelId: 'm' } });
    await handlerOf('agent:enablePreset')(null, {
      slug: 'general-assistant', modelProviderId: 'pid', modelName: 'm', joinWorkspaceId: 'ws-enable',
    });
    expect(listMembers('ws-enable')).toHaveLength(1);
    expect(listTeams('ws-enable')).toEqual([]);
    expect(isShanhaiPresetDone('ws-enable')).toBe(false);
  });

  it('引导未完成（pending）→ 手动启用只加入该成员，不触发补位', async () => {
    updateGlobalSettings({ defaultChatModel: { providerId: 'pid', modelId: 'm' } });
    await handlerOf('agent:enablePreset')(null, {
      slug: 'general-assistant', modelProviderId: 'pid', modelName: 'm', joinWorkspaceId: 'ws-enable',
    });
    expect(listMembers('ws-enable')).toHaveLength(1);
    expect(listTeams('ws-enable')).toEqual([]);
    expect(isShanhaiPresetDone('ws-enable')).toBe(false);
  });
});
