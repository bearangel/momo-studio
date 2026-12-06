// electron/tests/plugin/assembly.test.ts
//
// 插件装配计算锁（spec §4.2）：enabled 过滤（workspace 级）/ zip·dev 根解析 /
// missing 跳过 / config.json 读取与坏 JSON 降级 / skills refs / mcp 贡献与过滤。
// 真实 tmpdir 插件树 + 真实 DB（AP_USER_DATA_DIR + runMigrations）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// 只静音日志（控制台 / 日志文件边界）——迁移链、库、插件树全部真实。不静音的话每条
// 用例打近百行「Applying migration」，淹没真正的失败信息。
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import {
  buildPluginToolRefs,
  buildPluginSkillRefs,
  buildPluginMcpNames,
  filterDisabledPluginMcps,
  listAllPluginSkills,
  resolvePluginRoot,
} from '../../src/main/plugin/assembly';
import { upsertPlugin, setPluginEnabled } from '../../src/main/plugin/registry';
import type { PluginRecord } from '../../src/main/plugin/types';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-pasm-'));
const pluginsDir = path.join(tmpRoot, 'plugins');

function mkPluginTree(id: string, over: { manifest?: Record<string, unknown> } = {}): string {
  const root = path.join(pluginsDir, 'installed', id, '0.1.0');
  fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(root, 'skills', 'usage'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'skills', 'usage', 'SKILL.md'),
    '---\nname: usage\ndescription: 用法\n---\n正文',
  );
  fs.writeFileSync(path.join(root, 'tools', 'main.js'), 'module.exports.createTools = () => ({});');
  fs.writeFileSync(
    path.join(root, 'momo-plugin.json'),
    JSON.stringify({
      id,
      name: id,
      version: '0.1.0',
      description: '',
      components: { tools: './tools', skills: './skills', mcp: './mcp.json' },
      ...over.manifest,
    }),
  );
  return root;
}

function mkRec(id: string, root: string, over: Partial<PluginRecord> = {}): PluginRecord {
  return {
    id,
    version: '0.1.0',
    manifestJson: fs.readFileSync(path.join(root, 'momo-plugin.json'), 'utf-8'),
    state: 'active',
    source: 'zip',
    sourcePath: null,
    installedAt: 'x',
    ...over,
  };
}

function seedWorkspace(id: string): void {
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run(id, 'Test', path.join(tmpRoot, id), '@owner:home');
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seedWorkspace('ws1');
  seedWorkspace('ws2');
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('resolvePluginRoot', () => {
  it('zip → installed 目录；dev → 存在的 sourcePath；missing → null', () => {
    const root = mkPluginTree('cg');
    const devDir = path.join(tmpRoot, 'dev-cg');
    fs.mkdirSync(devDir, { recursive: true });
    expect(resolvePluginRoot(mkRec('cg', root))).toBe(root);
    expect(resolvePluginRoot(mkRec('cg', root, { source: 'dev', sourcePath: devDir }))).toBe(
      devDir,
    );
    expect(resolvePluginRoot(mkRec('cg', root, { state: 'missing' }))).toBeNull();
  });
});

describe('buildPluginToolRefs', () => {
  it('启用插件 → refs 含 rootDir/modulePaths/dataDir/config', () => {
    const root = mkPluginTree('cg');
    upsertPlugin(mkRec('cg', root));
    setPluginEnabled('cg', 'ws1', true);
    setPluginEnabled('cg', 'ws2', true);
    const refs = buildPluginToolRefs('ws1');
    expect(refs).toHaveLength(1);
    expect(refs[0]!.pluginId).toBe('cg');
    expect(refs[0]!.rootDir).toBe(root);
    expect(refs[0]!.modulePaths).toEqual([path.join(root, 'tools', 'main.js')]);
    expect(refs[0]!.dataDir).toBe(path.join(pluginsDir, 'data', 'cg'));
    expect(refs[0]!.config).toEqual({});
  });

  it('workspace 级隔离：ws1 禁用 ws2 启用（Review Focus #3）', () => {
    const root = mkPluginTree('cg');
    upsertPlugin(mkRec('cg', root));
    setPluginEnabled('cg', 'ws1', true);
    setPluginEnabled('cg', 'ws2', true);
    setPluginEnabled('cg', 'ws1', false);
    expect(buildPluginToolRefs('ws1')).toHaveLength(0);
    expect(buildPluginToolRefs('ws2')).toHaveLength(1);
  });

  it('dev 源目录消失 → 跳过不抛', () => {
    const root = mkPluginTree('cg');
    upsertPlugin(
      mkRec('cg', root, { source: 'dev', sourcePath: path.join(tmpRoot, 'gone') }),
    );
    expect(buildPluginToolRefs('ws1')).toHaveLength(0);
  });

  it('config.json 存在 → 读入；坏 JSON → 降级 {}', () => {
    const root = mkPluginTree('cg');
    upsertPlugin(mkRec('cg', root));
    setPluginEnabled('cg', 'ws1', true);
    setPluginEnabled('cg', 'ws2', true);
    const dataDir = path.join(pluginsDir, 'data', 'cg');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'config.json'), '{"a":1}');
    expect(buildPluginToolRefs('ws1')[0]!.config).toEqual({ a: 1 });
    fs.writeFileSync(path.join(dataDir, 'config.json'), 'not json');
    expect(buildPluginToolRefs('ws1')[0]!.config).toEqual({});
  });

  it('manifest 声明 tools 但目录无 .js → modulePaths 空（ref 仍产出，子进程零模块）', () => {
    const root = mkPluginTree('cg');
    fs.rmSync(path.join(root, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tools'));
    upsertPlugin(mkRec('cg', root));
    setPluginEnabled('cg', 'ws1', true);
    setPluginEnabled('cg', 'ws2', true);
    const refs = buildPluginToolRefs('ws1');
    expect(refs).toHaveLength(1);
    expect(refs[0]!.modulePaths).toEqual([]);
  });

  // 插件总闸设计 R7（2026-12-05）：includeDisabled 是给插件详情（展示面）留的口子——
  // 缺省口径（spawn 装配链 / 已知工具名 / 授权过滤）不变，仍只认本工作空间启用的插件。
  it('includeDisabled：停用插件的 ref 照常产出（缺省仍为空）；dev 目录消失 / 坏 manifest 照旧跳过', () => {
    const root = mkPluginTree('cg');
    upsertPlugin(mkRec('cg', root));
    setPluginEnabled('cg', 'ws1', true);
    setPluginEnabled('cg', 'ws2', true);
    setPluginEnabled('cg', 'ws1', false);
    // 缺省口径：ws1 停用 → 空（不传 / 空对象 / 显式 false 三种写法一致）
    expect(buildPluginToolRefs('ws1')).toHaveLength(0);
    expect(buildPluginToolRefs('ws1', {})).toHaveLength(0);
    expect(buildPluginToolRefs('ws1', { includeDisabled: false })).toHaveLength(0);
    // 展示面口径：显式放开
    const refs = buildPluginToolRefs('ws1', { includeDisabled: true });
    expect(refs).toHaveLength(1);
    expect(refs[0]!.pluginId).toBe('cg');
    expect(refs[0]!.rootDir).toBe(root);
    expect(refs[0]!.modulePaths).toEqual([path.join(root, 'tools', 'main.js')]);
    // 启用的工作空间不受选项影响（不多不少）
    expect(buildPluginToolRefs('ws2', { includeDisabled: true })).toHaveLength(1);

    // 放开启停过滤后，装配不了的行由本函数自己挡住——不进 ref
    //（dev 目录消失：listPlugins 读路径标 missing → 根目录解析为 null）
    upsertPlugin(
      mkRec('gone', mkPluginTree('gone'), { source: 'dev', sourcePath: path.join(tmpRoot, 'nope') }),
    );
    upsertPlugin(mkRec('broken', mkPluginTree('broken'), { manifestJson: '{not json' }));
    expect(buildPluginToolRefs('ws1', { includeDisabled: true }).map((r) => r.pluginId)).toEqual(['cg']);
    expect(buildPluginToolRefs('ws1')).toHaveLength(0);
  });

  // 修复轮 1（评审 Important 1，空输入）：工作空间 id 是空串——缺省口径下谁都没有启停行，
  // 恒为空；放开启停后照常产出（getPluginDetail 不带工作空间时走的就是这一条）
  it('空工作空间 id：缺省口径恒为空；includeDisabled 放开后照常产出', () => {
    const root = mkPluginTree('cg');
    upsertPlugin(mkRec('cg', root));
    setPluginEnabled('cg', 'ws1', true);
    expect(buildPluginToolRefs('')).toHaveLength(0);
    const refs = buildPluginToolRefs('', { includeDisabled: true });
    expect(refs.map((r) => r.pluginId)).toEqual(['cg']);
    expect(refs[0]!.modulePaths).toEqual([path.join(root, 'tools', 'main.js')]);
  });

  // 修复轮 1（控制器裁定，装配收窄）：opts.pluginId 给了就只装配这一个插件——启停仍由
  // includeDisabled 决定（收窄本身不放开启停）；不带 pluginId 的缺省口径照旧看全部。
  it('pluginId：只装配这一个插件（启停仍由 includeDisabled 决定）；不带 pluginId 的缺省口径看全部', () => {
    upsertPlugin(mkRec('cg', mkPluginTree('cg')));
    upsertPlugin(mkRec('dg', mkPluginTree('dg')));
    setPluginEnabled('cg', 'ws1', true); // dg 在 ws1 没有启停行 = 停用
    const ids = (refs: ReturnType<typeof buildPluginToolRefs>): string[] => refs.map((r) => r.pluginId);
    expect(ids(buildPluginToolRefs('ws1'))).toEqual(['cg']);
    expect(ids(buildPluginToolRefs('ws1', { pluginId: 'cg' }))).toEqual(['cg']);
    expect(buildPluginToolRefs('ws1', { pluginId: 'dg' })).toEqual([]);
    expect(ids(buildPluginToolRefs('ws1', { includeDisabled: true, pluginId: 'dg' }))).toEqual(['dg']);
    expect(buildPluginToolRefs('ws1', { includeDisabled: true, pluginId: 'nope' })).toEqual([]);
    expect(buildPluginToolRefs('ws1', { includeDisabled: true })).toHaveLength(2);
  });
});

describe('buildPluginSkillRefs', () => {
  it('启用插件的 skills 子目录（含 SKILL.md）产出 slug+cachePath', () => {
    const root = mkPluginTree('cg');
    upsertPlugin(mkRec('cg', root));
    setPluginEnabled('cg', 'ws1', true);
    setPluginEnabled('cg', 'ws2', true);
    const refs = buildPluginSkillRefs('ws1');
    expect(refs).toEqual([
      { slug: 'usage', cachePath: path.join(root, 'skills', 'usage') },
    ]);
    expect(buildPluginSkillRefs('ws1' === 'ws1' ? 'ws2' : 'ws2')).toHaveLength(1);
  });

  it('禁用 workspace → 空', () => {
    const root = mkPluginTree('cg');
    upsertPlugin(mkRec('cg', root));
    setPluginEnabled('cg', 'ws1', true);
    setPluginEnabled('cg', 'ws2', true);
    setPluginEnabled('cg', 'ws1', false);
    expect(buildPluginSkillRefs('ws1')).toHaveLength(0);
  });
});

describe('listAllPluginSkills', () => {
  it('pluginName = manifest 的 name（每个技能行都带）；slug / cachePath / pluginId 不变', () => {
    const root = mkPluginTree('cg', { manifest: { name: 'CodeGraph Pro' } });
    upsertPlugin(mkRec('cg', root));
    expect(listAllPluginSkills()).toEqual([
      {
        slug: 'usage',
        cachePath: path.join(root, 'skills', 'usage'),
        pluginId: 'cg',
        pluginName: 'CodeGraph Pro',
      },
    ]);
  });

  it('manifest 没有 name、name 为空白、name 不是字符串 → pluginName 用插件 id', () => {
    upsertPlugin(mkRec('noname', mkPluginTree('noname', { manifest: { name: undefined } })));
    upsertPlugin(mkRec('blank', mkPluginTree('blank', { manifest: { name: '   ' } })));
    upsertPlugin(mkRec('numeric', mkPluginTree('numeric', { manifest: { name: 42 } })));
    // listPlugins 按插件 id 升序
    expect(listAllPluginSkills().map((s) => [s.pluginId, s.pluginName])).toEqual([
      ['blank', 'blank'],
      ['noname', 'noname'],
      ['numeric', 'numeric'],
    ]);
  });
});

describe('buildPluginMcpNames / filterDisabledPluginMcps', () => {
  it('mcp.json 里的 server 名进入贡献集；禁用插件的贡献被过滤', () => {
    const root = mkPluginTree('cg');
    fs.writeFileSync(
      path.join(root, 'mcp.json'),
      JSON.stringify({ servers: { 'cg-fetch': { command: 'npx', args: ['-y', 'cg-fetch'] } } }),
    );
    upsertPlugin(mkRec('cg', root));
    setPluginEnabled('cg', 'ws1', true);
    setPluginEnabled('cg', 'ws2', true);
    expect(buildPluginMcpNames('ws1')).toEqual(['cg-fetch']);
    setPluginEnabled('cg', 'ws1', false);
    expect(buildPluginMcpNames('ws1')).toEqual([]);
    const filtered = filterDisabledPluginMcps(['builtin-x', 'cg-fetch'], 'ws1');
    expect(filtered).toEqual(['builtin-x']);
  });
});
