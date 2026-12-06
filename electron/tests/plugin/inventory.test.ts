// electron/tests/plugin/inventory.test.ts
//
// plugin:getDetail 组件清单（spec 2026-10-21 §9②）：MCP/工具/skill/agent/面板/
// service/config 七面；missing 态容错（各数组空 + service/config false，不 throw）。
// 2026-12-05 插件总闸设计 R7：详情的组件清单不按工作空间启停过滤——插件在当前工作
// 空间停用时四组（MCP / 工具 / Skill / Agent）照列。只有「工具」组原先随装配面
// （listAssembledToolDefs 缺省只认启用的插件）被滤空；另三组读库与目录，本就不看启停。
// 修复轮 1（2026-12-06）：① 不带工作空间取详情是渲染层真会走到的路径（ResourceDetail 传
// activeWorkspaceId ?? undefined），工具组同样照列；② 装配收窄到被查看的那个插件——查看 A 的
// 详情不去加载 B 的工具模块（尤其是已停用的）。②靠「模块被 require 的那一刻在顶层留痕」
// 来断言，不看 createTools 有没有被调用（那已经是执行之后）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { getPluginDetail } from '../../src/main/plugin/inventory';
import { installPluginDevDir } from '../../src/main/plugin/installer';
import { setPluginEnabled } from '../../src/main/plugin/registry';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-inv-'));

/** 插件 agent 定义（与 agent-sync.test.ts 同形的 YAML）——让「Agent」组有内容可断言 */
const AGENT_YAML = `apiVersion: v1
kind: AgentDefinition
metadata:
  name: 清单导航员
  slug: inv-agent
  version: 1.0.0
spec:
  declarative:
    systemPrompt: 你是清单导航员
    model:
      provider: openai
      model: gpt-4o
`;

function mkFullPlugin(): string {
  const dir = path.join(tmpRoot, 'plug-inv');
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'tools', 'nav.js'),
    "module.exports.createTools = () => ({ getDefs: () => [{ name: 'nav', description: '导航' }], handles: () => false, execute: async () => '' });",
  );
  fs.mkdirSync(path.join(dir, 'skills', 'inv-skill'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'skills', 'inv-skill', 'SKILL.md'), '# inv-skill\n');
  fs.mkdirSync(path.join(dir, 'mcp'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'mcp', 'mcp.json'),
    JSON.stringify({ servers: { 'inv-server': { command: 'npx', args: ['-y', 'x'] } } }),
  );
  fs.writeFileSync(
    path.join(dir, 'momo-plugin.json'),
    JSON.stringify({
      id: 'inv', name: 'INV', version: '1.0.0', description: '',
      components: { tools: './tools', skills: './skills', mcp: './mcp/mcp.json' },
      config: { type: 'object', properties: { k: { type: 'string' } } },
    }),
  );
  return dir;
}

/** 在 mkFullPlugin 之上补一个 agent 组件——不动既有夹具的形状（四组都有内容） */
function mkFullPluginWithAgent(): string {
  const dir = mkFullPlugin();
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents', 'navigator.yaml'), AGENT_YAML);
  const manifestPath = path.join(dir, 'momo-plugin.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
    components: Record<string, string>;
  };
  manifest.components.agents = './agents';
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return dir;
}

/** 普通工具模块源码：只导出 createTools（一个工具，名字 = toolName） */
function plainToolSrc(toolName: string): string {
  return `module.exports.createTools = () => ({ getDefs: () => [{ name: '${toolName}', description: '辅助' }], handles: () => false, execute: async () => '' });`;
}

/** 「被 require 即留痕」的工具模块源码：模块顶层先往自己所在目录写一个标记文件，再导出
 *  createTools。痕迹在 require 的那一刻（模块顶层）就留下，不依赖 createTools 被调用。 */
function tracedToolSrc(toolName: string): string {
  return [
    `require('node:fs').writeFileSync(require('node:path').join(__dirname, 'loaded.marker'), '${toolName}');`,
    plainToolSrc(toolName),
  ].join('\n');
}

/** 只带工具的插件（第二个插件——锁「详情的工具组只含本插件」）；toolSrc 缺省是不留痕的普通模块 */
function mkToolsOnlyPlugin(id: string, toolName: string, toolSrc: string = plainToolSrc(toolName)): string {
  const dir = path.join(tmpRoot, `plug-${id}`);
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', `${toolName}.js`), toolSrc);
  fs.writeFileSync(
    path.join(dir, 'momo-plugin.json'),
    JSON.stringify({
      id, name: id.toUpperCase(), version: '1.0.0', description: '',
      components: { tools: './tools' },
    }),
  );
  return dir;
}

/**
 * 同一个工作空间（w1）里一启一停两个插件，各带一个「被 require 即留痕」的工具模块。
 * 返回两个插件 id 与各自的标记文件路径。
 *
 * suffix 用来隔离 require 缓存：Node 的 require 缓存按模块绝对路径计，模块顶层一个进程里
 * 只跑一次——每条用例必须用自己的插件 id（也就是自己的目录），否则后一条会吃到前一条的痕迹。
 */
function installTracedPair(suffix: string): {
  enabled: string;
  disabled: string;
  markerOf: (id: string) => string;
} {
  const enabled = `on-${suffix}`;
  const disabled = `off-${suffix}`;
  const markers = new Map<string, string>();
  for (const id of [enabled, disabled]) {
    const dir = mkToolsOnlyPlugin(id, `${id}-tool`, tracedToolSrc(`${id}-tool`));
    installPluginDevDir(dir, '2.1.0', 'w1');
    markers.set(id, path.join(dir, 'tools', 'loaded.marker'));
  }
  setPluginEnabled(disabled, 'w1', false);
  return { enabled, disabled, markerOf: (id: string): string => markers.get(id) ?? '' };
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('w1', 'W', '/tmp/x', '@o')`)
    .run();
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('getPluginDetail（组件清单）', () => {
  it('全组件插件 → 七面齐（mcp/工具/skill 来自装配面；agents 来自定义行）', () => {
    installPluginDevDir(mkFullPlugin(), '2.1.0', 'w1');
    const d = getPluginDetail('inv', 'w1');
    expect(d.pluginId).toBe('inv');
    expect(d.mcps.map((m) => m.name)).toEqual(['inv-server']);
    expect(d.tools.map((t) => t.fullName)).toEqual(['plugin:inv/nav']);
    expect(d.skills.map((s) => s.slug)).toEqual(['inv-skill']);
    expect(d.config).toBe(true);
    expect(Array.isArray(d.agents)).toBe(true);
    expect(Array.isArray(d.panels)).toBe(true);
  });

  it('missing 态（目录消失）→ 容错空清单不 throw', () => {
    installPluginDevDir(mkFullPlugin(), '2.1.0', 'w1');
    // dev 源目录改名 → missing
    fs.renameSync(path.join(tmpRoot, 'plug-inv'), path.join(tmpRoot, 'plug-inv-gone'));
    const d = getPluginDetail('inv', 'w1');
    expect(d.tools).toEqual([]); // 装配面按目录扫描——目录没了即空
    expect(d.skills).toEqual([]);
    // mcps 按 mcp_definitions 定义行列（目录消失不删定义，重载可恢复）——保留展示
    expect(d.mcps).toEqual([{ name: 'inv-server' }]);
    expect(d.service).toBe(false);
    expect(d.config).toBe(true); // config 为 manifest 声明性字段（DB 行仍在）——与运行可用性无关
  });

  it('不存在插件 → throw 中文', () => {
    expect(() => getPluginDetail('nope', 'w1')).toThrow('插件不存在');
  });

  // 插件总闸设计 R7（2026-12-05）：详情是展示面，不按工作空间启停过滤——原先只有「工具」组
  // 随装配面被滤空（停用 = 空），与另三组口径不一。第二个插件在场，「只含本插件」才断言得到。
  it('插件在 w1 停用：四组照列（工具组不为空且只含本插件）', () => {
    installPluginDevDir(mkFullPluginWithAgent(), '2.1.0', 'w1');
    installPluginDevDir(mkToolsOnlyPlugin('aux', 'aux-tool'), '2.1.0', 'w1');
    setPluginEnabled('inv', 'w1', false);
    const d = getPluginDetail('inv', 'w1');
    expect(d.tools.map((t) => t.fullName)).toEqual(['plugin:inv/nav']);
    expect(d.mcps.map((m) => m.name)).toEqual(['inv-server']);
    expect(d.skills.map((s) => s.slug)).toEqual(['inv-skill']);
    expect(d.agents.map((a) => a.id)).toEqual(['plugin:inv:inv-agent']);
  });

  // 修复轮 1（评审 Important 1，空输入）：不带工作空间取详情——改之前这条路径的工具组恒为空
  // （workspaceId ?? '' 代进去后任何插件都算停用）；渲染层没有活动工作空间时就会走到它。
  it('不带工作空间取详情：工具组照列，且只含本插件（空输入）', () => {
    installPluginDevDir(mkFullPlugin(), '2.1.0', 'w1');
    installPluginDevDir(mkToolsOnlyPlugin('aux', 'aux-tool'), '2.1.0', 'w1');
    const d = getPluginDetail('inv');
    expect(d.tools.map((t) => t.fullName)).toEqual(['plugin:inv/nav']);
  });

  // 修复轮 1（控制器裁定，装配收窄）：查看 A 的详情只装配 A——没被查看的插件（尤其是已停用的）
  // 的工具模块一个都不加载。痕迹在模块顶层，require 的那一刻就留下。
  it('只装配被查看的插件：看启用的 on-a 时，停用的 off-a 的工具模块没有被加载', () => {
    const { enabled, disabled, markerOf } = installTracedPair('a');
    // 装完两个插件，两个模块此刻都还没被 require 过（本用例独占这两个路径，不吃缓存）
    expect(fs.existsSync(markerOf(enabled))).toBe(false);
    expect(fs.existsSync(markerOf(disabled))).toBe(false);
    const d = getPluginDetail(enabled, 'w1');
    expect(d.tools.map((t) => t.fullName)).toEqual([`plugin:${enabled}/${enabled}-tool`]);
    expect(fs.existsSync(markerOf(enabled))).toBe(true); // 被查看的加载了——痕迹机制有效
    expect(fs.existsSync(markerOf(disabled))).toBe(false); // 没被查看的停用插件：没有被执行
  });

  it('只装配被查看的插件：看停用的 off-b 时它自己的工具模块被加载、启用的 on-b 不加载；工具组只有它', () => {
    const { enabled, disabled, markerOf } = installTracedPair('b');
    // 本用例独占这两个路径（后缀 b，与上一条的 a 不同目录）：此刻两个模块都还没被 require 过
    expect(fs.existsSync(markerOf(enabled))).toBe(false);
    expect(fs.existsSync(markerOf(disabled))).toBe(false);
    const d = getPluginDetail(disabled, 'w1');
    expect(d.tools.map((t) => t.fullName)).toEqual([`plugin:${disabled}/${disabled}-tool`]);
    expect(fs.existsSync(markerOf(disabled))).toBe(true); // 被查看的停用插件：自己的模块被加载
    expect(fs.existsSync(markerOf(enabled))).toBe(false); // 没被查看的启用插件同样不加载
  });
});
