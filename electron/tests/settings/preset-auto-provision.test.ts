// electron/tests/settings/preset-auto-provision.test.ts
//
// settings IPC 接线（设计 2026-12-25-preset-team-auto-provision §「触发点」4）：
//   - settings:updateGlobal 的 patch 含非空 defaultChatModel 时，对全部尚未预置的工作空间补位，
//     补位完成后才返回 getGlobalSettings()；
//   - 无关 patch（不含 defaultChatModel）不触发补位；
//   - 引导未完成（pending）门禁：设置照常保存、不触发补位；
//   - defaultChatModel 指向已删供应商（ghost）：无绑定来源跳过、不置 flag，应答形状不变。
//
// 保真度（momo-test-rules）：真 DB + 真 YAML + 真编排层；仅 mock electron.ipcMain.handle 捕获
// 生产 handler 直调（workspace/preset-auto-provision.test.ts 同款约定）与 logger（避免日志刷屏）。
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
import { registerSettingsIpc } from '../../src/main/settings/ipc.handlers';
import { markOnboardingDone } from '../../src/main/onboarding/status';
import { listMembers } from '../../src/main/agent/crud';
import { listTeams } from '../../src/main/agent/team';
import { isShanhaiPresetDone } from '../../src/main/agent/preset-team-bootstrap';

// 真身仓库资源目录（preset-team.test.ts 同源）——启用链解析真 YAML
const AGENTS_DIR = path.resolve(__dirname, '../../resources/agents');
const tmpRoot = path.join(os.tmpdir(), `ap-settings-preset-auto-${Date.now()}-${process.pid}`);

/** 插入测试供应商行（model_providers）——preset-team-bootstrap.test.ts 同款夹具 */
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
  seedProvider('prov-a');
  handlers.clear();
  registerSettingsIpc();
});

afterEach(() => {
  closeDb();
  setBuiltinAgentsDir(null);
  clearBuiltinSuggestionsForTest();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('settings IPC 预置团队接线', () => {
  it('settings:updateGlobal 写入 defaultChatModel → 所有未预置工作空间补位', async () => {
    markOnboardingDone(true);
    seedWorkspace('ws-1');
    seedWorkspace('ws-2');
    const res = (await handlers.get('settings:updateGlobal')!(null, {
      defaultChatModel: { providerId: 'prov-a', modelId: 'm' },
    })) as { defaultChatModel: { providerId: string; modelId: string } };
    expect(res.defaultChatModel).toEqual({ providerId: 'prov-a', modelId: 'm' });
    for (const wsId of ['ws-1', 'ws-2']) {
      expect(listMembers(wsId)).toHaveLength(4);
      expect(listTeams(wsId)).toHaveLength(1);
      expect(isShanhaiPresetDone(wsId)).toBe(true);
    }
  });

  it('无关 patch（不含 defaultChatModel）→ 不触发补位', async () => {
    markOnboardingDone(true);
    seedWorkspace('ws-1');
    await handlers.get('settings:updateGlobal')!(null, { auditQuotaMb: 200 });
    expect(listMembers('ws-1')).toEqual([]);
    expect(listTeams('ws-1')).toEqual([]);
    expect(isShanhaiPresetDone('ws-1')).toBe(false);
  });

  it('引导未完成（pending）→ 设置照常保存但不触发补位', async () => {
    seedWorkspace('ws-1');
    const res = (await handlers.get('settings:updateGlobal')!(null, {
      defaultChatModel: { providerId: 'prov-a', modelId: 'm' },
    })) as { defaultChatModel: { providerId: string; modelId: string } };
    expect(res.defaultChatModel).toEqual({ providerId: 'prov-a', modelId: 'm' });
    expect(listMembers('ws-1')).toEqual([]);
    expect(listTeams('ws-1')).toEqual([]);
    expect(isShanhaiPresetDone('ws-1')).toBe(false);
  });

  it('defaultChatModel 指向已删供应商 → 跳过不置 flag，应答形状不变', async () => {
    markOnboardingDone(true);
    seedWorkspace('ws-1');
    const res = (await handlers.get('settings:updateGlobal')!(null, {
      defaultChatModel: { providerId: 'ghost', modelId: 'm' },
    })) as { defaultChatModel: { providerId: string; modelId: string } };
    expect(res.defaultChatModel).toEqual({ providerId: 'ghost', modelId: 'm' });
    expect(listMembers('ws-1')).toEqual([]);
    expect(listTeams('ws-1')).toEqual([]);
    expect(isShanhaiPresetDone('ws-1')).toBe(false);
  });
});
