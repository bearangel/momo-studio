// electron/tests/workspace/preset-auto-provision.test.ts
//
// workspace IPC 接线（设计 2026-12-25-preset-team-auto-provision §「触发点」3 / 5）：
//   - workspace:create 在 createWorkspace 成功后 await 补位，应答返回前 4 人 + 山海小队已就位；
//   - workspace:setDefaultAgent 设为非空成员后补位；传 null 清除不触发；
//   - 引导未完成（pending）门禁与无绑定来源照旧：不提前落位、不置 flag；
//   - 两 handler 返回形状与抛错语义不变。
//
// 保真度（momo-test-rules）：真 DB + 真 YAML + 真编排层；仅 mock electron.ipcMain.handle 捕获
// 生产 handler 直调（switch-notify.test.ts 同款约定）与 logger（避免日志刷屏）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const handlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
  },
}));
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setBuiltinAgentsDir, clearBuiltinSuggestionsForTest } from '../../src/main/agent/builtin';
import { registerWorkspaceHandlers } from '../../src/main/workspace/ipc.handlers';
import { getWorkspace } from '../../src/main/workspace/crud';
import { markOnboardingDone } from '../../src/main/onboarding/status';
import { updateGlobalSettings } from '../../src/main/settings/crud';
import { addMember, listMembers } from '../../src/main/agent/crud';
import { listTeams } from '../../src/main/agent/team';
import { isShanhaiPresetDone } from '../../src/main/agent/preset-team-bootstrap';
import type { Workspace } from '../../src/main/workspace/types';

// 真身仓库资源目录（preset-team.test.ts 同源）——启用链解析真 YAML
const AGENTS_DIR = path.resolve(__dirname, '../../resources/agents');
const tmpRoot = path.join(os.tmpdir(), `ap-ws-preset-auto-${Date.now()}-${process.pid}`);

/** 插入测试供应商行（model_providers）——preset-team-bootstrap.test.ts 同款夹具 */
function seedProvider(id: string): void {
  getDb()
    .prepare(
      `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default, created_at, platform, preset_key)
       VALUES (?, '测试供应商', 'https://api.test/v1', ?, NULL, 0, datetime('now'), 'openai', NULL)`,
    )
    .run(id, `provider.${id}.api_key`);
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  clearBuiltinSuggestionsForTest();
  setBuiltinAgentsDir(AGENTS_DIR);
  seedProvider('prov-a');
  handlers.clear();
  registerWorkspaceHandlers();
});

afterEach(() => {
  closeDb();
  setBuiltinAgentsDir(null);
  clearBuiltinSuggestionsForTest();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('workspace IPC 预置团队接线', () => {
  it('workspace:create 已配置默认模型 → 应答返回前 4 人 + 山海小队已就位', async () => {
    markOnboardingDone(true);
    updateGlobalSettings({ defaultChatModel: { providerId: 'prov-a', modelId: 'm' } });
    const ws = (await handlers.get('workspace:create')!(null, {
      name: '新空间',
      directoryPath: path.join(tmpRoot, 'ws-create'),
    })) as Workspace;
    const members = listMembers(ws.id);
    expect(members).toHaveLength(4);
    expect(members.map((m) => m.agentDefinitionId).sort()).toEqual([
      'builtin-general-assistant',
      'builtin-kaiming',
      'builtin-yinglong',
      'builtin-zouwu',
    ]);
    const teams = listTeams(ws.id);
    expect(teams).toHaveLength(1);
    expect(teams[0]!.name).toBe('山海小队');
    expect(teams[0]!.members).toHaveLength(4);
    const momo = members.find((m) => m.agentDefinitionId === 'builtin-general-assistant')!;
    expect(teams[0]!.leaderInstanceId).toBe(momo.instanceId);
    expect(getWorkspace(ws.id)?.defaultAgentInstanceId).toBe(momo.instanceId);
    expect(isShanhaiPresetDone(ws.id)).toBe(true);
  });

  it('workspace:create 无绑定来源 → 不建成员 / 团队、不置 flag，ws 正常返回', async () => {
    markOnboardingDone(true);
    const ws = (await handlers.get('workspace:create')!(null, {
      name: '空空间',
      directoryPath: path.join(tmpRoot, 'ws-empty'),
    })) as Workspace;
    expect(ws.name).toBe('空空间');
    expect(listMembers(ws.id)).toEqual([]);
    expect(listTeams(ws.id)).toEqual([]);
    expect(isShanhaiPresetDone(ws.id)).toBe(false);
  });

  it('workspace:create 引导未完成（pending）→ 即使有默认模型也不提前落位', async () => {
    updateGlobalSettings({ defaultChatModel: { providerId: 'prov-a', modelId: 'm' } });
    const ws = (await handlers.get('workspace:create')!(null, {
      name: '引导中',
      directoryPath: path.join(tmpRoot, 'ws-onboarding'),
    })) as Workspace;
    expect(listMembers(ws.id)).toEqual([]);
    expect(listTeams(ws.id)).toEqual([]);
    expect(isShanhaiPresetDone(ws.id)).toBe(false);
  });

  it('workspace:setDefaultAgent 设为有模型的成员 → 补齐 4 个预置与山海小队', async () => {
    markOnboardingDone(true);
    const wsId = 'ws-default-agent';
    getDb()
      .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, '默认', '/tmp', '@o')`)
      .run(wsId);
    getDb()
      .prepare(
        `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, model_provider_id)
         VALUES ('cust-def', '自定义', 'cust', '1', 'p', 'm', 'prov-a')`,
      )
      .run();
    const custom = await addMember(wsId, 'cust-def', 'agent-cust');
    await expect(
      handlers.get('workspace:setDefaultAgent')!(null, wsId, custom.instanceId),
    ).resolves.toEqual({ ok: true });
    expect(listMembers(wsId)).toHaveLength(5); // 自定义 1 + 预置 4
    const teams = listTeams(wsId);
    expect(teams).toHaveLength(1);
    expect(teams[0]!.name).toBe('山海小队');
    expect(teams[0]!.members.map((m) => m.agentDefinitionId).sort()).toEqual([
      'builtin-general-assistant',
      'builtin-kaiming',
      'builtin-yinglong',
      'builtin-zouwu',
    ]);
    expect(getWorkspace(wsId)?.defaultAgentInstanceId).toBe(custom.instanceId);
    expect(isShanhaiPresetDone(wsId)).toBe(true);
  });

  it('workspace:setDefaultAgent 传 null 清除 → 不触发补位', async () => {
    markOnboardingDone(true);
    updateGlobalSettings({ defaultChatModel: { providerId: 'prov-a', modelId: 'm' } });
    const wsId = 'ws-clear-default';
    getDb()
      .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, '清空', '/tmp', '@o')`)
      .run(wsId);
    await expect(
      handlers.get('workspace:setDefaultAgent')!(null, wsId, null),
    ).resolves.toEqual({ ok: true });
    expect(listMembers(wsId)).toEqual([]);
    expect(listTeams(wsId)).toEqual([]);
    expect(isShanhaiPresetDone(wsId)).toBe(false);
  });
});
