// electron/tests/plugin/setenabled-rebuild.test.ts
//
// 启停即时生效（spec 2026-10-21 §7；T4 起改池内重配置，不再 stop→start）：
//   ① 停用 → 该 ws lastRunning 成员池内重配置（新 AGENT_CONFIG）+ 该插件 MCP 池失效
//     （失效先于重配置——防复活由 getOrStartMcp 插件守卫兜底）
//   ② 启用 → 同款重配置（无池失效）
//   ③ 不再停机：stopAgentRuntime / startAgentRuntime 均不被调
// mock 形态镜像 reload.test.ts（runtime-registry / host-manager 隔离，锁调用形状）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';

const registryFns = vi.hoisted(() => ({
  startAgentRuntime: vi.fn(async () => undefined),
  stopAgentRuntime: vi.fn(async () => undefined),
  // 整分支评审修复波：整体替身要给全导出——plugin:setEnabled 停用方向的阶段零取 suspendAgentRuntime
  //（挂起插件智能体成员），缺了它时一旦工作空间里有该插件的成员就是「导出未定义」的 TypeError
  suspendAgentRuntime: vi.fn(async (_instanceId: string, _trigger?: unknown) => undefined),
  reconfigureMemberRuntime: vi.fn(async () => [] as string[]),
  // M2.2 T3：write-blocked-emit 经 runtime-registry 广播即时拒——import 链要求该导出在 mock 在场
  broadcastWriteGrantDenied: vi.fn(),
}));
vi.mock('../../src/main/agent/runtime-registry', () => registryFns);

const hostFns = vi.hoisted(() => ({
  registerMcpDefinition: vi.fn(),
  stopMcp: vi.fn(async (_workspaceId: string, _mcpName: string) => undefined),
}));
vi.mock('../../src/main/mcp/host-manager', () => hostFns);

const busFns = vi.hoisted(() => ({
  getPluginBus: vi.fn(() => ({ dispatch: vi.fn() })),
}));
vi.mock('../../src/main/plugin/bus-instance', () => busFns);

const hookFns = vi.hoisted(() => ({
  syncPluginHooks: vi.fn(),
  removePluginHooks: vi.fn(),
}));
vi.mock('../../src/main/plugin/hook-sync', () => hookFns);

const panelFns = vi.hoisted(() => ({
  notifyPanelsChanged: vi.fn(),
  listPluginPanels: vi.fn(() => []),
}));
vi.mock('../../src/main/plugin/panel-sync', () => panelFns);

import { registerPluginHandlers } from '../../src/main/plugin/ipc.handlers';
import { upsertPlugin, setPluginEnabled } from '../../src/main/plugin/registry';
import type { PluginRecord } from '../../src/main/plugin/types';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-seset-'));
const ipcHandlers = new Map<string, (evt: unknown, ...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (evt: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(ch, fn);
    },
  },
  app: { getPath: () => tmpRoot, getVersion: () => '2.1.0' },
}));

function seedAll(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws1', 'T', '/tmp/x', '@o')`,
  ).run();
  const rec: PluginRecord = {
    id: 'cg',
    version: '1.0.0',
    manifestJson: JSON.stringify({ id: 'cg', name: 'cg', version: '1.0.0', description: '', components: {} }),
    state: 'active',
    source: 'dev',
    sourcePath: path.join(tmpRoot, 'cg'),
    installedAt: 'x',
  };
  fs.mkdirSync(rec.sourcePath ?? tmpRoot, { recursive: true });
  upsertPlugin(rec);
  setPluginEnabled('cg', 'ws1', true);
  // MCP 定义（plugin source）+ lastRunning 成员 + def
  db.prepare(
    `INSERT INTO mcp_definitions (id, name, version, command, args, transport, source, plugin_id)
     VALUES ('plugin-cg-cgx', 'cgx', '0.0.0', 'npx', '[]', 'stdio', 'plugin', 'cg')`,
  ).run();
  db.prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES ('def1', 'T', 't', '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'pid', 'm', 1)`,
  ).run();
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running, created_at)
     VALUES ('inst1', 'ws1', 'def1', '@a:home', 1, datetime('now'))`,
  ).run();
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seedAll();
  registryFns.stopAgentRuntime.mockClear();
  registryFns.startAgentRuntime.mockClear();
  registryFns.reconfigureMemberRuntime.mockClear();
  registryFns.suspendAgentRuntime.mockClear();
  hostFns.stopMcp.mockClear();
  registerPluginHandlers();
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('plugin:setEnabled 即时生效（spec §7；T4 池内重配置）', () => {
  it('停用 → 该 ws 在线成员池内重配置 + 该插件 MCP 池失效（不再停机）', async () => {
    const h = ipcHandlers.get('plugin:setEnabled')!;
    await h({}, 'cg', 'ws1', false);
    await new Promise((r) => setTimeout(r, 20)); // rebuild fire-and-forget：flush 微任务
    expect(registryFns.reconfigureMemberRuntime).toHaveBeenCalledWith('inst1');
    // 不再 stop→start 重建（池内换芯：runner / 进程不动）
    expect(registryFns.stopAgentRuntime).not.toHaveBeenCalled();
    expect(registryFns.startAgentRuntime).not.toHaveBeenCalled();
    // M5：按 workspace 逐出（替代跨 ws 全量的 invalidateMcpByName）
    expect(hostFns.stopMcp).toHaveBeenCalledWith('ws1', 'cgx');
  });

  it('启用 → 重配置但无池失效', async () => {
    setPluginEnabled('cg', 'ws1', false);
    const h = ipcHandlers.get('plugin:setEnabled')!;
    await h({}, 'cg', 'ws1', true);
    await new Promise((r) => setTimeout(r, 20));
    expect(registryFns.reconfigureMemberRuntime).toHaveBeenCalledTimes(1);
    expect(registryFns.stopAgentRuntime).not.toHaveBeenCalled();
    expect(hostFns.stopMcp).not.toHaveBeenCalled();
  });

  it('失效先于重配置（顺序锁，T4 改写终审 I-2 两阶段）：stopMcp → reconfigure', async () => {
    const h = ipcHandlers.get('plugin:setEnabled')!;
    await h({}, 'cg', 'ws1', false);
    await new Promise((r) => setTimeout(r, 20));
    const invOrder = hostFns.stopMcp.mock.invocationCallOrder[0]!;
    const reconfOrder = registryFns.reconfigureMemberRuntime.mock.invocationCallOrder[0]!;
    // 旧代际手里的池内活连接先断；此后旧代际按需拉起由 getOrStartMcp 插件守卫拒绝
    //（防复活不再依赖「stop 之后才失效」的窗口——stop 本身已不存在）
    expect(invOrder).toBeLessThan(reconfOrder);
    // 启用方向不失效
    await h({}, 'cg', 'ws1', true);
    await new Promise((r) => setTimeout(r, 20));
    expect(hostFns.stopMcp).toHaveBeenCalledTimes(1);
  });
});
