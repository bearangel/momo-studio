// electron/tests/plugin/mcp-sync.test.ts
//
// 插件 MCP 激活锁（spec §10 P2）：合法 npx 条目注册 source='plugin' + plugin_id
// 归属 / 非法 command 跳过 / 幂等 / removePluginMcps 只删本插件条目并清 agent 引用。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import {
  getMcpConfig,
  registerMcpDefinition,
  setMcpEnabledDefinition,
  setMcpOAuthBinding,
} from '../../src/main/mcp/host-manager';
import { syncPluginMcps, removePluginMcps } from '../../src/main/plugin/mcp-sync';
import { upsertPlugin } from '../../src/main/plugin/registry';
import type { PluginRecord } from '../../src/main/plugin/types';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-pmsync-'));

function mkPlugin(id: string, mcpJson: string): PluginRecord {
  const root = path.join(tmpRoot, 'plugins', 'installed', id, '0.1.0');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'mcp.json'), mcpJson);
  fs.writeFileSync(
    path.join(root, 'momo-plugin.json'),
    JSON.stringify({
      id,
      name: id,
      version: '0.1.0',
      description: '',
      components: { mcp: './mcp.json' },
    }),
  );
  return {
    id,
    version: '0.1.0',
    manifestJson: fs.readFileSync(path.join(root, 'momo-plugin.json'), 'utf-8'),
    state: 'active',
    source: 'zip',
    sourcePath: null,
    installedAt: 'x',
  };
}

function mcpRow(name: string): { source: string; plugin_id: string | null } | undefined {
  return getDb()
    .prepare(`SELECT source, plugin_id FROM mcp_definitions WHERE name = ?`)
    .get(name) as { source: string; plugin_id: string | null } | undefined;
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('syncPluginMcps', () => {
  it('合法 npx 条目注册 source=plugin + plugin_id；非法 command 跳过', () => {
    const rec = mkPlugin(
      'cg',
      JSON.stringify({
        servers: {
          'cg-fetch': { command: 'npx', args: ['-y', 'cg-fetch@1'] },
          'cg-bad': { command: 'rm -rf /', args: [] },
        },
      }),
    );
    upsertPlugin(rec);
    const registered = syncPluginMcps(rec);
    expect(registered).toEqual(['cg-fetch']);
    const row = mcpRow('cg-fetch');
    expect(row).toBeTruthy();
    expect(row!.source).toBe('plugin');
    expect(row!.plugin_id).toBe('cg');
    expect(mcpRow('cg-bad')).toBeUndefined();
  });

  it('重复 sync 幂等（不重复行）', () => {
    const rec = mkPlugin(
      'cg',
      JSON.stringify({ servers: { 'cg-fetch': { command: 'npx', args: ['-y', 'cg-fetch@1'] } } }),
    );
    upsertPlugin(rec);
    syncPluginMcps(rec);
    syncPluginMcps(rec);
    const rows = getDb()
      .prepare(`SELECT id FROM mcp_definitions WHERE name = 'cg-fetch'`)
      .all();
    expect(rows).toHaveLength(1);
  });

  it('manifest 无 mcp 组件 / 坏 JSON → 空列表不抛', () => {
    const plain = path.join(tmpRoot, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    fs.writeFileSync(
      path.join(plain, 'momo-plugin.json'),
      JSON.stringify({ id: 'plain', name: 'p', version: '0.1.0', description: '', components: {} }),
    );
    const rec: PluginRecord = {
      id: 'plain',
      version: '0.1.0',
      manifestJson: fs.readFileSync(path.join(plain, 'momo-plugin.json'), 'utf-8'),
      state: 'active',
      source: 'zip',
      sourcePath: null,
      installedAt: 'x',
    };
    upsertPlugin(rec);
    expect(syncPluginMcps(rec)).toEqual([]);
    const broken = mkPlugin('broken', 'not json');
    upsertPlugin(broken);
    expect(syncPluginMcps(broken)).toEqual([]);
  });
});

describe('removePluginMcps', () => {
  it('只删本插件条目（他插件条目保留）并清 agent 引用', () => {
    const a = mkPlugin(
      'a',
      JSON.stringify({ servers: { 'a-srv': { command: 'npx', args: ['-y', 'a-srv'] } } }),
    );
    const b = mkPlugin(
      'b',
      JSON.stringify({ servers: { 'b-srv': { command: 'npx', args: ['-y', 'b-srv'] } } }),
    );
    upsertPlugin(a);
    upsertPlugin(b);
    syncPluginMcps(a);
    syncPluginMcps(b);
    removePluginMcps('a');
    expect(mcpRow('a-srv')).toBeUndefined();
    expect(mcpRow('b-srv')).toBeTruthy();
    expect(mcpRow('b-srv')!.plugin_id).toBe('b');
  });
});

describe('重新同步保留用户级状态', () => {
  it('远程插件 MCP：OAuth 绑定 + 禁用 → 重新同步后保留', () => {
    const rec = mkPlugin(
      'p-keep-remote',
      JSON.stringify({
        servers: { 'keep-remote': { transport: 'streamable_http', url: 'http://127.0.0.1:9/mcp' } },
      }),
    );
    syncPluginMcps(rec);
    setMcpOAuthBinding('keep-remote', 'conn-remote', null);
    setMcpEnabledDefinition('keep-remote', false);

    syncPluginMcps(rec); // 等价于：保存插件配置 / 重载插件 / 更新插件后的重新同步

    const row = getMcpConfig('keep-remote');
    expect(row?.oauthConnectionId).toBe('conn-remote');
    expect(row?.enabled).toBe(false);
  });

  it('本地插件 MCP：OAuth 绑定 + 注入的环境变量名 → 重新同步后保留', () => {
    const rec = mkPlugin(
      'p-keep-local',
      JSON.stringify({
        servers: { 'keep-local': { command: 'npx', args: ['-y', '@scope/some-mcp'] } },
      }),
    );
    syncPluginMcps(rec);
    setMcpOAuthBinding('keep-local', 'conn-local', 'MY_TOKEN');

    syncPluginMcps(rec);

    const row = getMcpConfig('keep-local');
    expect(row?.oauthConnectionId).toBe('conn-local');
    expect(row?.oauthEnvVar).toBe('MY_TOKEN');
  });

  it('非插件来源的覆盖安装仍按「重装即新装」：绑定与启停不保留', () => {
    const cfg = {
      id: 'id-custom-keep',
      name: 'custom-keep',
      version: '1.0.0',
      command: '',
      args: [],
      transport: 'streamable_http' as const,
      url: 'http://127.0.0.1:9/mcp',
      source: 'custom' as const,
    };
    registerMcpDefinition(cfg);
    setMcpOAuthBinding('custom-keep', 'conn-x', null);
    setMcpEnabledDefinition('custom-keep', false);

    registerMcpDefinition(cfg); // 覆盖安装

    const row = getMcpConfig('custom-keep');
    expect(row?.oauthConnectionId).toBeUndefined();
    expect(row?.enabled).toBe(true);
  });
});
