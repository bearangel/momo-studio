// electron/tests/mcp/plugin-mcp-guard.test.ts
//
// T4（2026-12-02 池内换芯附录 A「停用插件的桥侧守卫未做」收口）：getOrStartMcp
// 插件守卫——插件来源（source='plugin'）的 MCP 在目标工作空间已停用（含启用行
// 缺失的 scoped 语义）→ 拒绝拉起。守卫位于「仓库里 MCP 按需启动的唯一入口」，
// 覆盖 mcp:start / spawner 桥 / callMcpTool 池 miss 三条路径：
//   - 停用插件来源 → 中文错误拒绝（守卫先于 spawn，不产生进程）
//   - 启用插件来源 → 放行（McpClient 替身，connect 即成功）
//   - 非插件来源（custom）→ 守卫不介入，照常放行
//   - callMcpTool 池 miss 路径同样被守卫切断（正在跑的旧代际 agent 也拉不活）
// 修复波 M5：守卫抽成 assertMcpStartAllowed，callMcpTool / listMcpTools 的池
// hit 分支也过一遍——停用/禁用后的池内残活连接不再绕过启停态（清池是尽力回收，
// 守卫兜底竞态窗口）；rebuildWorkspaceRuntimes 的失效改按 workspace 走 stopMcp，
// 消掉 invalidateMcpByName 时代的跨 ws 误伤。
//
// DB 隔离沿用 mcp-enabled.test.ts 既定模式（AP_USER_DATA_DIR 临时目录 + 真实
// runMigrations + closeDb 复位单例）；isPluginEnabled 走真实 DB（setPluginEnabled
// 造停用态，比假实现保真）。McpClient 类替身让「放行」用例不 spawn 真子进程
// （momo-test-rules：只替身进程边界，守卫与池逻辑全真）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  registerMcpDefinition,
  getMcpConfig,
  getOrStartMcp,
  callMcpTool,
  listMcpTools,
  setMcpEnabledDefinition,
} from '../../src/main/mcp/host-manager';
import { rebuildWorkspaceRuntimes } from '../../src/main/plugin/reload';
import { upsertPlugin, setPluginEnabled } from '../../src/main/plugin/registry';
import type { McpServerConfig } from '../../src/main/mcp/types';

// McpClient 替身：connect 即成功（守卫放行用例不真 spawn 子进程、不做握手）。
// constructed 计数守卫「拒绝路径不构造客户端」断言用。
const { constructed } = vi.hoisted(() => ({ constructed: [] as string[] }));
vi.mock('../../src/main/mcp/client', () => ({
  McpClient: class {
    constructor(config: { name: string }) {
      constructed.push(config.name);
    }
    isConnected = true;
    async connect(): Promise<void> {}
    async listTools(): Promise<unknown[]> {
      return [];
    }
    async callTool(): Promise<unknown> {
      return { content: [], isError: false };
    }
    async disconnect(): Promise<void> {}
  },
}));

/** 插件来源的 stdio 配置（command 指向不存在路径——放行用例也只在替身处落地） */
function mkPluginConfig(name: string, pluginId: string): McpServerConfig {
  return {
    id: `id-${name}`,
    name,
    version: '1.0.0',
    command: '/nonexistent/noop',
    args: [],
    source: 'plugin',
    pluginId,
  };
}

let dataDir: string;

/** 插件行 + workspace 行先行（plugin_enablements 两列各带外键——plugins.id 与
 *  workspaces.id 都必须存在，setPluginEnabled 才写得进） */
function seedPluginRow(): void {
  upsertPlugin({
    id: 'pg',
    version: '1.0.0',
    manifestJson: JSON.stringify({ id: 'pg', name: 'pg', version: '1.0.0', description: '', components: {} }),
    state: 'active',
    source: 'dev',
    sourcePath: dataDir,
    installedAt: 'x',
  });
  const db = getDb();
  for (const ws of ['ws-1', 'ws-on', 'ws-off', 'ws-2']) {
    db.prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, 'W', ?, '@o')`,
    ).run(ws, path.join(dataDir, ws));
  }
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-plugin-guard-test-'));
  process.env.AP_USER_DATA_DIR = dataDir;
  runMigrations();
  seedPluginRow();
  // 用例顺序无关：替身构造记录不跨用例残留
  constructed.length = 0;
});

afterEach(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('getOrStartMcp 插件守卫（T4 桥侧防线）', () => {
  it('停用插件来源的 MCP → 拒绝拉起（中文错误，守卫先于 spawn）', async () => {
    registerMcpDefinition(mkPluginConfig('pgx', 'pg'));
    setPluginEnabled('pg', 'ws-1', false);
    const config = getMcpConfig('pgx');
    expect(config).not.toBeNull();
    await expect(getOrStartMcp('ws-1', config!)).rejects.toThrow(
      'MCP pgx 所属插件在本工作空间已停用，请到插件页启用',
    );
    // 守卫先于 spawn：拒绝路径不构造任何客户端
    expect(constructed).toStrictEqual([]);
  });

  it('启用行缺失 = 停用（scoped 语义）→ 同样拒绝', async () => {
    registerMcpDefinition(mkPluginConfig('pgy', 'pg'));
    // 不写 plugin_enablements 行——registry 约定行缺失即停用
    const config = getMcpConfig('pgy');
    expect(config).not.toBeNull();
    await expect(getOrStartMcp('ws-1', config!)).rejects.toThrow('所属插件在本工作空间已停用');
  });

  it('启用插件来源 → 守卫放行（McpClient 替身 connect 即成功）', async () => {
    registerMcpDefinition(mkPluginConfig('pgz', 'pg'));
    setPluginEnabled('pg', 'ws-1', true);
    const config = getMcpConfig('pgz');
    expect(config).not.toBeNull();
    const client = await getOrStartMcp('ws-1', config!);
    expect(client.isConnected).toBe(true);
  });

  it('非插件来源（custom）→ 守卫不介入，照常放行', async () => {
    registerMcpDefinition({
      id: 'id-c1',
      name: 'custom-mcp',
      version: '1.0.0',
      command: '/nonexistent/noop',
      args: [],
      source: 'custom',
    });
    const config = getMcpConfig('custom-mcp');
    expect(config).not.toBeNull();
    const client = await getOrStartMcp('ws-1', config!);
    expect(client.isConnected).toBe(true);
  });

  it('source=plugin 但 pluginId 缺失（历史脏数据）→ 守卫跳过，不误伤', async () => {
    registerMcpDefinition({
      id: 'id-c2',
      name: 'plugin-no-id',
      version: '1.0.0',
      command: '/nonexistent/noop',
      args: [],
      source: 'plugin',
    });
    const config = getMcpConfig('plugin-no-id');
    expect(config).not.toBeNull();
    const client = await getOrStartMcp('ws-1', config!);
    expect(client.isConnected).toBe(true);
  });

  it('callMcpTool 池 miss 路径：停用插件条目拒绝（旧代际在跑也拉不活）', async () => {
    registerMcpDefinition(mkPluginConfig('pgw', 'pg'));
    setPluginEnabled('pg', 'ws-2', false);
    await expect(callMcpTool('ws-2', 'pgw', 'any_tool', {})).rejects.toThrow(
      'MCP pgw 所属插件在本工作空间已停用',
    );
  });

  it('workspace 隔离：同插件在另一工作空间启用 → 该空间放行、停用空间仍拒绝', async () => {
    registerMcpDefinition(mkPluginConfig('pgv', 'pg'));
    setPluginEnabled('pg', 'ws-on', true);
    setPluginEnabled('pg', 'ws-off', false);
    const config = getMcpConfig('pgv');
    expect(config).not.toBeNull();
    await expect(getOrStartMcp('ws-off', config!)).rejects.toThrow('所属插件在本工作空间已停用');
    const client = await getOrStartMcp('ws-on', config!);
    expect(client.isConnected).toBe(true);
  });
});

describe('M5 池 hit 守卫（修复波：callMcpTool / listMcpTools 池命中也过启动守卫）', () => {
  it('callMcpTool 池 hit：停用插件后池内残活连接也调不动（守卫兜底清池竞态窗口）', async () => {
    registerMcpDefinition(mkPluginConfig('pgh', 'pg'));
    setPluginEnabled('pg', 'ws-1', true);
    const config = getMcpConfig('pgh')!;
    // 建立池条目（替身客户端 connect 即成功），池 hit 照常可调
    await getOrStartMcp('ws-1', config);
    await expect(callMcpTool('ws-1', 'pgh', 'any_tool', {})).resolves.toStrictEqual({
      text: '',
      isError: false,
    });

    // 停用但不逐出：改前池内活连接照常可调（这正是停用必须携带 invalidateMcpNames
    // 的原因）；M5 起池 hit 也过守卫——清池是尽力回收，守卫兜底「停用后、清池前」
    // 的竞态窗口，残活连接同样调不动
    setPluginEnabled('pg', 'ws-1', false);
    await expect(callMcpTool('ws-1', 'pgh', 'any_tool', {})).rejects.toThrow(
      'MCP pgh 所属插件在本工作空间已停用',
    );
  });

  it('listMcpTools 池 hit：停用插件后残活连接的工具面同样拒绝', async () => {
    registerMcpDefinition(mkPluginConfig('pgl', 'pg'));
    setPluginEnabled('pg', 'ws-1', true);
    const config = getMcpConfig('pgl')!;
    await getOrStartMcp('ws-1', config);
    setPluginEnabled('pg', 'ws-1', false);
    await expect(listMcpTools('ws-1', 'pgl')).rejects.toThrow('所属插件在本工作空间已停用');
  });

  it('组⑤启停的池 hit 面：条目禁用后残活连接同样拒绝（与 getOrStartMcp 同口径）', async () => {
    registerMcpDefinition({ id: 'id-dis', name: 'dis-mcp', version: '1.0.0', command: '/nonexistent/noop', args: [], source: 'custom' });
    const config = getMcpConfig('dis-mcp')!;
    await getOrStartMcp('ws-1', config);
    setMcpEnabledDefinition('dis-mcp', false);
    await expect(callMcpTool('ws-1', 'dis-mcp', 'any_tool', {})).rejects.toThrow('MCP dis-mcp 已禁用');
    await expect(listMcpTools('ws-1', 'dis-mcp')).rejects.toThrow('MCP dis-mcp 已禁用');
  });

  it('池行已删（无从判起）→ 池 hit 不误伤照常可调（守卫只兜启停竞态，删除路径自有池驱逐）', async () => {
    registerMcpDefinition({ id: 'id-del', name: 'del-mcp', version: '1.0.0', command: '/nonexistent/noop', args: [], source: 'custom' });
    const config = getMcpConfig('del-mcp')!;
    await getOrStartMcp('ws-1', config);
    // 直接删行（不经删除链的池驱逐——仿真「删后未清池」的窗口）
    getDb().prepare('DELETE FROM mcp_definitions WHERE name = ?').run('del-mcp');
    await expect(callMcpTool('ws-1', 'del-mcp', 'any_tool', {})).resolves.toStrictEqual({
      text: '',
      isError: false,
    });
  });
});

describe('停用逐出真实闭环（T4 评审补充：真 host-manager 池生命周期，不走 mock 顺序）', () => {
  it('池有条目 → 停用 → rebuildWorkspaceRuntimes 逐出 → callMcpTool 被守卫拒绝（池 miss 不复活）', async () => {
    registerMcpDefinition(mkPluginConfig('pge', 'pg'));
    setPluginEnabled('pg', 'ws-1', true);
    const config = getMcpConfig('pge');
    expect(config).not.toBeNull();
    // 建立池条目（替身客户端 connect 即成功）
    const client = await getOrStartMcp('ws-1', config!);
    expect(client.isConnected).toBe(true);
    // 逐出前：池 hit 正常调用
    await expect(callMcpTool('ws-1', 'pge', 'any_tool', {})).resolves.toStrictEqual({
      text: '',
      isError: false,
    });

    setPluginEnabled('pg', 'ws-1', false);
    // 与 setEnabled 生产路径同一生效函数（真逐出——M5 起按 workspace 走 stopMcp，
    // 非 mock 顺序断言）
    await rebuildWorkspaceRuntimes('pg', 'ws-1', { invalidateMcpNames: ['pge'] });

    // 逐出后：callMcpTool 走池 miss → 惰性重启 → 插件守卫拒绝——旧代际在跑的
    // agent 手里的 mcpNames 快照拉不活已停用插件的 MCP
    await expect(callMcpTool('ws-1', 'pge', 'any_tool', {})).rejects.toThrow(
      'MCP pge 所属插件在本工作空间已停用',
    );
  });

  it('M5 跨 ws 不误伤：停用 ws-1 只逐出 ws-1 的池条目，ws-2（仍启用）的活连接照常可调', async () => {
    registerMcpDefinition(mkPluginConfig('pgx2', 'pg'));
    setPluginEnabled('pg', 'ws-1', true);
    setPluginEnabled('pg', 'ws-2', true);
    const config = getMcpConfig('pgx2')!;
    await getOrStartMcp('ws-1', config);
    await getOrStartMcp('ws-2', config);

    setPluginEnabled('pg', 'ws-1', false);
    await rebuildWorkspaceRuntimes('pg', 'ws-1', { invalidateMcpNames: ['pgx2'] });

    // ws-1：池已逐出 → 池 miss → 守卫拒绝
    await expect(callMcpTool('ws-1', 'pgx2', 'any_tool', {})).rejects.toThrow(
      'MCP pgx2 所属插件在本工作空间已停用',
    );
    // ws-2：仍启用，池条目未被动过（跨 ws 误伤是 invalidateMcpByName 时代的问题）
    await expect(callMcpTool('ws-2', 'pgx2', 'any_tool', {})).resolves.toStrictEqual({
      text: '',
      isError: false,
    });
  });
});
