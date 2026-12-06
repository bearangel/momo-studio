// electron/tests/plugin/tool-catalog.test.ts
//
// 工作空间维度 v1.1（spec §7.3）：插件工具目录（agent 配置 UI 数据源）。
// 主进程实例化启用插件的工具模块取静态 name/description——装了即信模型下
// 与 service 同权限级；禁用插件不列出；坏模块跳过不拖垮（P1 resources 同款降级）。
// 2026-12-05 插件总闸设计 R7：listAssembledToolDefs 加 includeDisabledPlugins 选项，只有
// 插件详情（getDetail 的只读清单）传它——缺省口径不变，选择类界面的数据源不得放开停用
// 插件（文末的调用点允许清单锁）。
// 修复轮 1（2026-12-06）：再加 pluginId（装配收窄到被查看的那一个插件），同样只有插件详情传。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { listAssembledToolDefs } from '../../src/main/plugin/tool-catalog';
import { upsertPlugin, setPluginEnabled } from '../../src/main/plugin/registry';
import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-ptc-'));

function mkPlugin(id: string, toolsSrc: Record<string, string>): void {
  const root = path.join(tmpRoot, 'plugins', 'installed', id, '0.1.0');
  fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
  for (const [name, src] of Object.entries(toolsSrc)) {
    fs.writeFileSync(path.join(root, 'tools', name), src);
  }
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

const GOOD_TOOLS = `
module.exports.createTools = function () {
  return {
    getDefs() {
      return [
        { name: 'explore', description: '查询图谱', inputSchema: { type: 'object' } },
        { name: 'status', description: '索引状态', inputSchema: { type: 'object' } },
      ];
    },
    getCatalog() { return []; },
    handles() { return true; },
    async execute() { return ''; },
  };
};
`;

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb().prepare(
    "INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws1', 'W', '/tmp/w1', 'u1')",
  ).run();
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('listAssembledToolDefs（插件工具目录）', () => {
  it('列出启用插件的工具（fullName=plugin:<id>/<短名>，含插件显示名与描述）', () => {
    mkPlugin('cg', { 'explore.js': GOOD_TOOLS });
    const defs = listAssembledToolDefs('ws1');
    const explore = defs.find((d) => d.toolName === 'explore');
    expect(explore).toMatchObject({
      pluginId: 'cg',
      pluginName: '插件cg',
      toolName: 'explore',
      fullName: 'plugin:cg/explore',
      description: '查询图谱',
    });
    expect(defs.find((d) => d.toolName === 'status')).toBeDefined();
  });

  it('禁用插件不列出（§8.6 装配面过滤）', () => {
    mkPlugin('cg2', { 'explore.js': GOOD_TOOLS });
    setPluginEnabled('cg2', 'ws1', false);
    expect(listAssembledToolDefs('ws1')).toHaveLength(0);
  });

  it('坏模块（无 createTools / 抛错）进跳过不拖垮整批', () => {
    mkPlugin('bad', {
      'a.js': 'module.exports = {};',
      'b.js': 'throw new Error("bad module");',
    });
    expect(listAssembledToolDefs('ws1')).toHaveLength(0);
  });

  // 插件总闸设计 R7（2026-12-05）：同一工作空间里一启一停两个插件——缺省口径（IPC
  // plugin:listAssembledTools / 已知工具名 / resource_list 的数据源）只含启用的；显式
  // 传 includeDisabledPlugins: true（仅 getDetail 用）才带上停用插件的工具。
  it('停用插件的工具：缺省不列出，传 includeDisabledPlugins: true 才列出（启用的插件两种口径都在）', () => {
    mkPlugin('on', { 'explore.js': GOOD_TOOLS });
    mkPlugin('off', { 'explore.js': GOOD_TOOLS });
    setPluginEnabled('off', 'ws1', false);
    const ids = (plugins: Array<{ pluginId: string }>): string[] => plugins.map((d) => d.pluginId);
    expect(ids(listAssembledToolDefs('ws1'))).toEqual(['on', 'on']);
    expect(ids(listAssembledToolDefs('ws1', {}))).toEqual(['on', 'on']);
    expect(ids(listAssembledToolDefs('ws1', { includeDisabledPlugins: false }))).toEqual(['on', 'on']);
    const all = listAssembledToolDefs('ws1', { includeDisabledPlugins: true });
    expect(ids(all)).toEqual(['off', 'off', 'on', 'on']);
    expect(all.find((d) => d.pluginId === 'off' && d.toolName === 'explore')).toMatchObject({
      fullName: 'plugin:off/explore',
      pluginName: '插件off',
      description: '查询图谱',
    });
  });

  it('includeDisabledPlugins 下坏模块同样跳过不拖垮整批（停用插件里的坏模块不炸详情，别的插件照列）', () => {
    mkPlugin('zbad', {
      'a.js': 'module.exports = {};',
      'b.js': 'throw new Error("bad module");',
    });
    mkPlugin('zoff', { 'explore.js': GOOD_TOOLS });
    mkPlugin('zon', {
      'a.js': 'module.exports = {};',
      'b.js': 'throw new Error("bad module");',
    });
    setPluginEnabled('zbad', 'ws1', false);
    setPluginEnabled('zoff', 'ws1', false);
    // 停用的坏模块插件（zbad）与启用的坏模块插件（zon）都跳过；停用的好模块插件（zoff）照列
    expect(
      listAssembledToolDefs('ws1', { includeDisabledPlugins: true }).map((d) => d.fullName),
    ).toEqual(['plugin:zoff/explore', 'plugin:zoff/status']);
  });

  // 修复轮 1（控制器裁定，装配收窄）：pluginId 透传给 buildPluginToolRefs——只装配这一个插件
  //（查看 A 的详情不去加载 B 的工具模块）；启停仍由 includeDisabledPlugins 决定。
  it('pluginId 透传：只列这一个插件的工具（启停仍按 includeDisabledPlugins）', () => {
    mkPlugin('on', { 'explore.js': GOOD_TOOLS });
    mkPlugin('off', { 'explore.js': GOOD_TOOLS });
    setPluginEnabled('off', 'ws1', false);
    const ids = (plugins: Array<{ pluginId: string }>): string[] => plugins.map((d) => d.pluginId);
    expect(ids(listAssembledToolDefs('ws1', { includeDisabledPlugins: true, pluginId: 'off' }))).toEqual(['off', 'off']);
    expect(ids(listAssembledToolDefs('ws1', { includeDisabledPlugins: true, pluginId: 'on' }))).toEqual(['on', 'on']);
    expect(ids(listAssembledToolDefs('ws1', { pluginId: 'on' }))).toEqual(['on', 'on']);
    // 只给 pluginId 不放开停用：停用的插件在缺省启停口径下仍然取不到
    expect(listAssembledToolDefs('ws1', { pluginId: 'off' })).toEqual([]);
    expect(listAssembledToolDefs('ws1', { includeDisabledPlugins: true, pluginId: 'nope' })).toEqual([]);
  });
});

// ── 调用点允许清单（源码读取型回归锁；先例 tests/agent/runner-lookup-lock.test.ts）──
// 负责人的规则：选择类界面（智能体配置 / 成员编辑的插件工具候选）一律不出现已停用插件的
// 工具。IPC plugin:listAssembledTools、spawn 装配链、已知工具名、resource_list 都走
// buildPluginToolRefs / listAssembledToolDefs 的缺省口径——这两个函数带 opts
//（includeDisabled / pluginId）的调用只允许两处：getDetail（详情，两个选项都传）与
// listAssembledToolDefs 内部的那次透传。
describe('插件工具清单的调用点口径（带 opts 的调用允许清单）', () => {
  const SRC_MAIN = path.resolve(__dirname, '../../src/main');
  const CALLEES = ['buildPluginToolRefs', 'listAssembledToolDefs'] as const;

  interface CallHit {
    file: string;
    callee: string;
    args: string;
  }

  /** 允许清单：文件（相对 src/main）+ 被调函数 + 实参里必须出现的片段 */
  const ALLOWED: Array<{ file: string; callee: string; argsInclude: string[] }> = [
    {
      file: 'plugin/inventory.ts',
      callee: 'listAssembledToolDefs',
      argsInclude: ['includeDisabledPlugins: true', 'pluginId }'],
    },
    {
      file: 'plugin/tool-catalog.ts',
      callee: 'buildPluginToolRefs',
      argsInclude: ['opts?.includeDisabledPlugins', 'pluginId: opts.pluginId'],
    },
  ];

  /** 递归收集 src/main 下全部 .ts 源文件（绝对路径） */
  function collectSourceFiles(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) collectSourceFiles(abs, out);
      else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(abs);
    }
    return out;
  }

  /** 去掉块注释与行注释——文档注释里举例的调用形状不算调用点 */
  function stripComments(src: string): string {
    return src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, ''))
      .join('\n');
  }

  /** openIdx 是调用左括号的位置；按括号配对取实参全文（可跨行） */
  function argsOf(src: string, openIdx: number): string {
    let depth = 0;
    for (let i = openIdx; i < src.length; i += 1) {
      const ch = src[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) return src.slice(openIdx + 1, i);
      }
    }
    return src.slice(openIdx + 1);
  }

  it('src/main 下带 opts（includeDisabled / pluginId）的调用恰好是允许清单里的两处（IPC / 装配链 / 重载链的调用一律不带）', () => {
    const files = collectSourceFiles(SRC_MAIN).sort();
    // 扫描面健全性：src/main 全树确实被覆盖
    expect(files.length).toBeGreaterThan(50);

    const hits: CallHit[] = [];
    for (const abs of files) {
      const file = path.relative(SRC_MAIN, abs).split(path.sep).join('/');
      const src = stripComments(fs.readFileSync(abs, 'utf8'));
      for (const callee of CALLEES) {
        // 前面不是标识符字符 / 属性访问——只认裸函数调用；定义行（function X(）另跳过
        const re = new RegExp(`(?<![\\w$.])${callee}\\s*\\(`, 'g');
        for (const m of src.matchAll(re)) {
          if (/function\s*$/.test(src.slice(0, m.index))) continue;
          const args = argsOf(src, m.index + m[0].length - 1);
          if (!/includeDisabled|pluginId/.test(args)) continue;
          hits.push({ file, callee, args: args.replace(/\s+/g, ' ').trim() });
        }
      }
    }

    const violations: string[] = [];
    for (const h of hits) {
      const rule = ALLOWED.find((r) => r.file === h.file && r.callee === h.callee);
      if (!rule) {
        violations.push(`${h.file}: ${h.callee} 的调用带了 opts（includeDisabled / pluginId）→ ${h.callee}(${h.args})`);
      }
      for (const frag of rule?.argsInclude ?? []) {
        if (!h.args.includes(frag)) {
          violations.push(`${h.file}: ${h.callee} 的实参缺片段「${frag}」→ ${h.callee}(${h.args})`);
        }
      }
    }
    for (const r of ALLOWED) {
      if (!hits.some((h) => h.file === r.file && h.callee === r.callee)) {
        violations.push(`${r.file}: 期望有一处带 opts 的 ${r.callee} 调用，实际没有`);
      }
    }
    expect(violations).toEqual([]);
  });
});
