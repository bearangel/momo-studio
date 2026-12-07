// electron/tests/plugin/list-assembled-tools-ipc.test.ts
//
// IPC plugin:listAssembledTools 的行为锁（整分支评审修复波；Task 12 评审点名的覆盖缺口）。
//
// 负责人的硬规则：「已停用插件的工具不得出现在任何选择类界面」。这个 handler 是智能体配置 / 成员
// 编辑里插件工具候选的唯一数据源（preload → renderer），而在本条落地前全仓没有任何用例调用它——
// 缺省口径（只列启用插件）只有 tests/plugin/tool-catalog.test.ts 对函数本体的锁与一道尽力而为的
// 词法锁（只认裸函数名与字面量实参，看不到「把 opts 装进变量再转传」的写法）。
//
// 锁两件事：
//   1) 同一工作空间一启一停两个插件 → handler 只回启用的那个插件的工具
//   2) 调用形状：handler 恰好以 (workspaceId) 调 listAssembledToolDefs——不传 opts（详情专用的
//      includeDisabledPlugins / pluginId 不得从这里进来）
//
// 为什么单开一个文件：tests/plugin/ipc-handlers.test.ts 整体替身了 plugin/registry（isPluginEnabled
// 恒 true、没有真插件），在那里调用 handler 分不出启用 / 停用。本文件 registry、tool-catalog、
// assembly 与工具模块的实例化全是真实实现（momo-test-rules：只替身 electron 边界），只多一个
// 透传 spy 记调用形状。工具目录的函数本体另由 tests/plugin/tool-catalog.test.ts 覆盖。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { ipcHandlers } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (evt: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (evt: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
  app: { getPath: () => os.tmpdir(), getVersion: () => '0.0.0-test' },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { registerPluginHandlers } from '../../src/main/plugin/ipc.handlers';
import * as toolCatalog from '../../src/main/plugin/tool-catalog';
import type { PluginToolInfo } from '../../src/main/plugin/tool-catalog';
import { setPluginEnabled, upsertPlugin } from '../../src/main/plugin/registry';
import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-list-assembled-ipc-'));

/** 取某通道的 handler（ipc-handlers.test.ts 的 handlerOf 同款夹具：按注册记录找） */
function handlerOf(channel: string): (...args: unknown[]) => unknown {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`通道未注册: ${channel}`);
  return handler;
}

/**
 * 种一个带一个工具的插件（zip 源；目录落位与 tests/plugin/tool-catalog.test.ts 的 mkPlugin 同款——
 * resolvePluginRoot 按 <用户数据目录>/plugins/installed/<id>/<version> 解析），在该工作空间启用。
 */
function mkPlugin(id: string, toolName: string, toolDescription: string): void {
  const root = path.join(tmpRoot, 'plugins', 'installed', id, '0.1.0');
  fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'tools', `${toolName}.js`),
    `module.exports.createTools = function () {
  return {
    getDefs() {
      return [{ name: ${JSON.stringify(toolName)}, description: ${JSON.stringify(toolDescription)}, inputSchema: { type: 'object' } }];
    },
    getCatalog() { return []; },
    handles() { return true; },
    async execute() { return ''; },
  };
};
`,
  );
  upsertPlugin({
    id,
    version: '0.1.0',
    manifestJson: JSON.stringify({
      id, name: `插件${id}`, version: '0.1.0', description: '', components: { tools: './tools' },
    }),
    state: 'active',
    source: 'zip',
    sourcePath: null,
    installedAt: 'x',
  });
  setPluginEnabled(id, 'ws1', true);
}

// 透传 spy：只记录调用形状（实参），行为全真——handler 模块经模块对象取这个导出，spy 拦得到
const listSpy = vi.spyOn(toolCatalog, 'listAssembledToolDefs');

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb().prepare(
    "INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws1', 'W', '/tmp/w1', 'u1')",
  ).run();
  ipcHandlers.clear();
  listSpy.mockClear();
  registerPluginHandlers();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('plugin:listAssembledTools（IPC handler，真 registry）', () => {
  it('同一工作空间一启一停两个插件 → handler 只回启用的那个插件的工具', () => {
    mkPlugin('on', 'alpha', '启用插件的工具');
    mkPlugin('off', 'beta', '停用插件的工具');
    setPluginEnabled('off', 'ws1', false);

    const res = handlerOf('plugin:listAssembledTools')(null, 'ws1') as PluginToolInfo[];

    expect(res.map((d) => d.fullName)).toEqual(['plugin:on/alpha']);
    expect(res).toEqual([
      expect.objectContaining({ pluginId: 'on', pluginName: '插件on', toolName: 'alpha', description: '启用插件的工具' }),
    ]);
  });

  it('调用形状：handler 恰好以 (workspaceId) 调 listAssembledToolDefs——不传 opts（详情专用的选项不从这条进）', () => {
    mkPlugin('on', 'alpha', '启用插件的工具');
    mkPlugin('off', 'beta', '停用插件的工具');
    setPluginEnabled('off', 'ws1', false);

    handlerOf('plugin:listAssembledTools')(null, 'ws1');

    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith('ws1');
  });

  it('每次现算：停用的插件重新启用后，同一次 handler 调用即回它的工具（不缓存）', () => {
    mkPlugin('on', 'alpha', '启用插件的工具');
    mkPlugin('off', 'beta', '停用插件的工具');
    setPluginEnabled('off', 'ws1', false);
    const handler = handlerOf('plugin:listAssembledTools');
    expect((handler(null, 'ws1') as PluginToolInfo[]).map((d) => d.fullName)).toEqual(['plugin:on/alpha']);

    setPluginEnabled('off', 'ws1', true);

    expect((handler(null, 'ws1') as PluginToolInfo[]).map((d) => d.fullName).sort())
      .toEqual(['plugin:off/beta', 'plugin:on/alpha']);
  });

  it('空输入：工作空间里一个插件都没有 → 空数组；别的没有启用任何插件的工作空间 → 空数组', () => {
    expect(handlerOf('plugin:listAssembledTools')(null, 'ws1')).toEqual([]);
    mkPlugin('on', 'alpha', '启用插件的工具');
    // 只在 ws1 启用——ws2 一条启停行都没有，按「查不到启停行就是停用」
    expect(handlerOf('plugin:listAssembledTools')(null, 'ws2')).toEqual([]);
  });
});
