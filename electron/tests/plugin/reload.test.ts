// electron/tests/plugin/reload.test.ts
//
// plugin:reload 生效链锁（spec §3.3；T4 起停用/重载改池内重配置，不再 stop→start）：
// 重读 manifest → registry upsert → 声明式组件重激活 → 受影响 workspace 的
// 在线成员逐个 reconfigureMemberRuntime（池内换芯，runner / 进程不动）。
// runtime-registry / host-manager 以 vi.mock 隔离（生效链只锁调用形状——真实
// spawn 集成面由 reload-reconfigure.test.ts 覆盖）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';

const registryFns = vi.hoisted(() => ({
  stopAgentRuntime: vi.fn(),
  startAgentRuntime: vi.fn(),
  // 整分支评审修复波：整体替身要给全导出——plugin/reload 的阶段零取 suspendAgentRuntime（停用方向
  // 挂起插件智能体成员），缺了它时一旦工作空间里有该插件的成员就是「导出未定义」的 TypeError
  suspendAgentRuntime: vi.fn(async (_instanceId: string, _trigger?: unknown) => undefined),
  // 参数形参化（_instanceId）让失败注入用例的 mockImplementation(按 instanceId 分流) 类型对齐
  reconfigureMemberRuntime: vi.fn(async (_instanceId: string) => [] as string[]),
}));
vi.mock('../../src/main/agent/runtime-registry', () => registryFns);

const agentCrudFns = vi.hoisted(() => ({
  listAgentDefinitions: vi.fn(),
  listMembers: vi.fn(),
}));
vi.mock('../../src/main/agent/crud', () => ({
  ...agentCrudFns,
  saveAgentDefinition: vi.fn(),
  removeMcpRefsFromAgents: vi.fn(),
}));

// host-manager mock：reload 生效链只在「停用方向」经 stopMcp 触池（修复波 M5：
// 按 workspace 逐出，替代跨 ws 全量的 invalidateMcpByName），顺序断言（失效先于
// 重配置）据此观测；mcp-sync 的 register/delete 同 mock 保图谱完整（syncPluginMcps
// 重载期会调 registerMcpDefinition）。
const hostFns = vi.hoisted(() => ({
  stopMcp: vi.fn(async (_workspaceId: string, _mcpName: string) => undefined),
  registerMcpDefinition: vi.fn(),
  deleteMcpDefinitionRow: vi.fn(),
}));
vi.mock('../../src/main/mcp/host-manager', () => hostFns);

import { reloadPlugin, rebuildWorkspaceRuntimes } from '../../src/main/plugin/reload';
import { upsertPlugin, getPlugin, setPluginEnabled } from '../../src/main/plugin/registry';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-preload-'));

function mkDevPlugin(id: string, version: string): string {
  const dir = path.join(tmpRoot, `${id}-plugin`);
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'explore.js'), 'module.exports.createTools = () => ({});');
  fs.writeFileSync(
    path.join(dir, 'momo-plugin.json'),
    JSON.stringify({
      id,
      name: id,
      version,
      description: '',
      components: { tools: './tools' },
    }),
  );
  return dir;
}

function seedWorkspace(id: string): void {
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run(id, 'T', path.join(tmpRoot, id), '@owner:home');
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  registryFns.stopAgentRuntime.mockReset();
  registryFns.startAgentRuntime.mockReset();
  registryFns.reconfigureMemberRuntime.mockReset().mockResolvedValue([]);
  registryFns.suspendAgentRuntime.mockClear(); // 保留替身实现，只清调用记录
  hostFns.stopMcp.mockReset().mockResolvedValue(undefined);
  hostFns.registerMcpDefinition.mockReset();
  hostFns.deleteMcpDefinitionRow.mockReset();
  agentCrudFns.listAgentDefinitions.mockReset().mockReturnValue([]);
  agentCrudFns.listMembers.mockReset().mockReturnValue([]);
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('reloadPlugin', () => {
  it('dev 源：重读源目录 manifest → 版本刷新 → 无启用 workspace 时不重建 runtime', async () => {
    seedWorkspace('ws1');
    const dir = mkDevPlugin('cg', '0.1.0');
    upsertPlugin({
      id: 'cg',
      version: '0.1.0',
      manifestJson: fs.readFileSync(path.join(dir, 'momo-plugin.json'), 'utf-8'),
      state: 'active',
      source: 'dev',
      sourcePath: dir,
      installedAt: 'x',
    });
    setPluginEnabled('cg', 'ws1', true);
    // 禁用状态 → 无受影响 workspace（覆盖前注入的启用行）
    setPluginEnabled('cg', 'ws1', false);
    fs.writeFileSync(
      path.join(dir, 'momo-plugin.json'),
      fs.readFileSync(path.join(dir, 'momo-plugin.json'), 'utf-8').replace('0.1.0', '0.2.0'),
    );
    await reloadPlugin('cg');
    expect(getPlugin('cg')?.version).toBe('0.2.0');
    expect(registryFns.stopAgentRuntime).not.toHaveBeenCalled();
  });

  it('启用 workspace 存在 → 对该 workspace 在线成员池内重配置（不再 stop→start，T4）', async () => {
    seedWorkspace('ws1');
    const dir = mkDevPlugin('cg', '0.1.0');
    upsertPlugin({
      id: 'cg',
      version: '0.1.0',
      manifestJson: fs.readFileSync(path.join(dir, 'momo-plugin.json'), 'utf-8'),
      state: 'active',
      source: 'dev',
      sourcePath: dir,
      installedAt: 'x',
    });
    setPluginEnabled('cg', 'ws1', true);
    agentCrudFns.listMembers.mockReturnValue([
      { instanceId: 'inst-1', agentDefinitionId: 'def-1', agentUserId: '@a:1', lastRunning: true },
    ]);
    await reloadPlugin('cg');
    // 在线成员逐个池内重配置
    expect(registryFns.reconfigureMemberRuntime).toHaveBeenCalledWith('inst-1');
    // 不再停机重建
    expect(registryFns.stopAgentRuntime).not.toHaveBeenCalled();
    expect(registryFns.startAgentRuntime).not.toHaveBeenCalled();
  });

  it('rebuildWorkspaceRuntimes 停用方向：先失效池再重配置（顺序锁）+ stop 未被调（终审 I-2 防复活改由桥侧守卫兜底）', async () => {
    seedWorkspace('ws1');
    agentCrudFns.listMembers.mockReturnValue([
      { instanceId: 'inst-1', agentDefinitionId: 'def-1', agentUserId: '@a:1', lastRunning: true },
      { instanceId: 'inst-2', agentDefinitionId: 'def-1', agentUserId: '@a:2', lastRunning: false },
    ]);
    await rebuildWorkspaceRuntimes('cg', 'ws1', { invalidateMcpNames: ['cgx', 'cgy'] });
    // 池失效逐名调用——按 workspace 逐出（M5：不再跨 ws 误伤别的 workspace 的
    // 活连接）
    expect(hostFns.stopMcp).toHaveBeenCalledWith('ws1', 'cgx');
    expect(hostFns.stopMcp).toHaveBeenCalledWith('ws1', 'cgy');
    // 只重配置在线成员（lastRunning 过滤）
    expect(registryFns.reconfigureMemberRuntime).toHaveBeenCalledTimes(1);
    expect(registryFns.reconfigureMemberRuntime).toHaveBeenCalledWith('inst-1');
    // 顺序：失效池在重配置之前——旧代际手里的活连接先断，此后按需拉起由
    // getOrStartMcp 插件守卫拒绝（不再依赖「stop 之后才失效」的两阶段窗口）
    expect(hostFns.stopMcp.mock.invocationCallOrder[0]!).toBeLessThan(
      registryFns.reconfigureMemberRuntime.mock.invocationCallOrder[0]!,
    );
    // 不停机
    expect(registryFns.stopAgentRuntime).not.toHaveBeenCalled();
    expect(registryFns.startAgentRuntime).not.toHaveBeenCalled();
  });

  it('重配置单个成员失败 → warn 带 pluginId/instanceId，继续其余成员', async () => {
    seedWorkspace('ws1');
    agentCrudFns.listMembers.mockReturnValue([
      { instanceId: 'inst-bad', agentDefinitionId: 'def-1', agentUserId: '@a:1', lastRunning: true },
      { instanceId: 'inst-ok', agentDefinitionId: 'def-1', agentUserId: '@a:2', lastRunning: true },
    ]);
    registryFns.reconfigureMemberRuntime.mockImplementation(async (instanceId: string) =>
      instanceId === 'inst-bad' ? ['inst-bad@t1'] : [],
    );
    const { logger } = await import('../../src/main/logger');
    const warnMock = vi.spyOn(logger, 'warn');
    await rebuildWorkspaceRuntimes('cg', 'ws1');
    expect(warnMock.mock.calls.some(([msg, ctx]) =>
      String(msg).includes('重配置') &&
      (ctx as { pluginId?: string; instanceId?: string })?.pluginId === 'cg' &&
      (ctx as { pluginId?: string; instanceId?: string })?.instanceId === 'inst-bad',
    )).toBe(true);
    // 失败不阻断其余成员
    expect(registryFns.reconfigureMemberRuntime).toHaveBeenCalledWith('inst-ok');
    warnMock.mockRestore();
  });

  it('插件不存在 → 中文错误', async () => {
    await expect(reloadPlugin('nope')).rejects.toThrow(/不存在/);
  });
});
