// electron/tests/plugin/ipc-handlers.test.ts
//
// IPC 边界锁：通道注册 / 参数透传 / Uint8Array→Buffer / 中文异常透传。
// 真实安装链由 installer.test.ts / install-dev-dir.test.ts 覆盖，本文件
// mock 安装函数只锁 handler 调用形状（仓库既有分工惯例，同 resource/ipc-handlers.test.ts）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { appGetVersion } = vi.hoisted(() => ({ appGetVersion: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  app: { getVersion: appGetVersion },
}));

const installFns = vi.hoisted(() => ({
  installPluginZip: vi.fn(),
  installPluginDevDir: vi.fn(),
  uninstallPlugin: vi.fn(),
}));
vi.mock('../../src/main/plugin/installer', () => installFns);

const registryFns = vi.hoisted(() => ({
  setPluginEnabled: vi.fn(),
}));
vi.mock('../../src/main/plugin/registry', () => ({
  ...registryFns,
  getPlugin: vi.fn().mockReturnValue(null),
  isPluginEnabled: vi.fn().mockReturnValue(true),
}));

// 整分支评审修复波：整体替身要给全导出——installer.ts 从 plugin/reload 取 releasePluginAgents
//（启用方向放行等待任务），缺了它时一旦被触发的路径走到就是「导出未定义」的 TypeError
const reloadFns = vi.hoisted(() => ({
  reloadPlugin: vi.fn(),
  rebuildWorkspaceRuntimes: vi.fn(async () => undefined),
  releasePluginAgents: vi.fn((_pluginId: string, _workspaceId: string) => undefined),
}));
vi.mock('../../src/main/plugin/reload', () => reloadFns);
// 真库隔离（momo-test-rules：forks 池文件串行共享 getDb 单例——本文件无 env 隔离，
// setEnabled 的 invalidateMcpByName 真实现会打开 ~/.momo-studio 真库并污染缓存单例，
// 导致后续 env 隔离文件写入真库。mock 收窄到 IPC 边界）
vi.mock('../../src/main/mcp/host-manager', () => ({
  invalidateMcpByName: vi.fn(),
}));

import { ipcMain } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeDb, runMigrations } from '../../src/main/storage/db';
import { registerPluginHandlers } from '../../src/main/plugin/ipc.handlers';

function handlerOf(channel: string): (...args: unknown[]) => unknown {
  const call = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.find(
    (c: unknown[]) => c[0] === channel,
  );
  if (!call) throw new Error(`通道未注册: ${channel}`);
  return call[1] as (...args: unknown[]) => unknown;
}

describe('registerPluginHandlers', () => {
  // 真库隔离（R2 全局隔离补漏）：setEnabled handler 直查 plugin_enablements 表
  // （源码 ipc.handlers.ts:110）——全局隔离缺省落地前该查询打的是生产 state.db
  const tmpRoot = path.join(os.tmpdir(), `plugin-ipc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

  beforeEach(() => {
    process.env.AP_USER_DATA_DIR = tmpRoot;
    runMigrations();
    vi.clearAllMocks();
    appGetVersion.mockReturnValue('2.1.0');
    registerPluginHandlers();
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('注册 4 个 plugin 通道', () => {
    const channels = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0],
    );
    expect(channels).toEqual(
      expect.arrayContaining([
        'plugin:installZip',
        'plugin:installDevDir',
        'plugin:setEnabled',
        'plugin:uninstall',
      ]),
    );
  });

  it('installZip：Uint8Array 转 Buffer 后透传 + 传当前版本 + 摘要形状', async () => {
    installFns.installPluginZip.mockResolvedValueOnce({
      id: 'cg',
      version: '0.1.0',
      manifestJson: JSON.stringify({
        id: 'cg',
        name: 'Codegraph',
        version: '0.1.0',
        description: '图谱',
        components: { tools: './tools' },
      }),
      state: 'active',
      source: 'zip',
      sourcePath: null,
      installedAt: 'x',
    });
    const summary = (await handlerOf('plugin:installZip')({}, new Uint8Array([1, 2, 3]), 'cg.zip')) as {
      id: string;
      components: string[];
    };
    const [buf, version] = installFns.installPluginZip.mock.calls[0] as [Buffer, string];
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(version).toBe('2.1.0');
    expect(summary.id).toBe('cg');
    expect(summary.components).toEqual(['tools']);
  });

  it('installZip 安装函数抛错 → handler reject（中文透传）', async () => {
    installFns.installPluginZip.mockRejectedValueOnce(new Error('解压总量超限'));
    await expect(handlerOf('plugin:installZip')({}, new Uint8Array(), 'x.zip')).rejects.toThrow(
      /解压总量超限/,
    );
  });

  it('installDevDir 路径与版本透传', async () => {
    installFns.installPluginDevDir.mockReturnValueOnce({
      id: 'cg',
      version: '0.1.0',
      manifestJson: '{}',
      state: 'active',
      source: 'dev',
      sourcePath: '/x',
      installedAt: 'x',
    });
    const summary = (await handlerOf('plugin:installDevDir')({}, '/dev/cg', 'ws-act')) as { source: string };
    expect(installFns.installPluginDevDir).toHaveBeenCalledWith('/dev/cg', '2.1.0', 'ws-act');
    expect(summary.source).toBe('dev');
  });

  it('setEnabled 三参透传', async () => {
    await handlerOf('plugin:setEnabled')({}, 'cg', 'ws1', false);
    expect(registryFns.setPluginEnabled).toHaveBeenCalledWith('cg', 'ws1', false);
  });

  // 启停时对其智能体成员的运行时处置方向（Task 9，设计 2026-12-05-plugin-master-switch-agents
  // §3.3(f)）：停用 = 先挂起该插件的智能体成员；启用 = 放行原地等待的看板任务并广播。两个方向
  // 都经 rebuildWorkspaceRuntimes 的第三参声明——这里锁调用形状（真实生效链由
  // disable-suspends-plugin-agents.test.ts 覆盖）。
  it('setEnabled 停用 → rebuildWorkspaceRuntimes 带 pluginAgents: "suspend"（挂起该插件的智能体成员）', async () => {
    await handlerOf('plugin:setEnabled')({}, 'cg', 'ws1', false);
    expect(reloadFns.rebuildWorkspaceRuntimes).toHaveBeenCalledTimes(1);
    expect(reloadFns.rebuildWorkspaceRuntimes).toHaveBeenCalledWith('cg', 'ws1', {
      invalidateMcpNames: [], // 该插件名下没有 MCP 定义 → 空名单（停用方向恒带失效名单）
      pluginAgents: 'suspend',
    });
  });

  it('setEnabled 启用 → 带 pluginAgents: "release"（放行原地等待的任务并广播）、不失效池', async () => {
    await handlerOf('plugin:setEnabled')({}, 'cg', 'ws1', true);
    expect(reloadFns.rebuildWorkspaceRuntimes).toHaveBeenCalledTimes(1);
    expect(reloadFns.rebuildWorkspaceRuntimes).toHaveBeenCalledWith('cg', 'ws1', {
      invalidateMcpNames: undefined,
      pluginAgents: 'release',
    });
  });

  it('uninstall 两参透传', async () => {
    await handlerOf('plugin:uninstall')({}, 'cg', true);
    expect(installFns.uninstallPlugin).toHaveBeenCalledWith('cg', true);
  });

  it('uninstall 抛错 → reject（中文透传）', async () => {
    installFns.uninstallPlugin.mockImplementationOnce(() => {
      throw new Error('插件不存在: nope');
    });
    await expect(handlerOf('plugin:uninstall')({}, 'nope', true)).rejects.toThrow(/不存在/);
  });
});


describe('registerPluginHandlers - reload 通道（P2）', () => {
  it('reload 透传 id 并返回摘要', async () => {
    reloadFns.reloadPlugin.mockResolvedValueOnce({
      id: 'cg', version: '0.2.0', manifestJson: JSON.stringify({
        id: 'cg', name: 'Codegraph', version: '0.2.0', description: '', components: {},
      }), state: 'active', source: 'dev', sourcePath: '/x', installedAt: 'x',
    });
    const summary = (await handlerOf('plugin:reload')({}, 'cg')) as { version: string };
    expect(reloadFns.reloadPlugin).toHaveBeenCalledWith('cg');
    expect(summary.version).toBe('0.2.0');
  });
});
