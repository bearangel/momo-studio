// renderer/src/lib/capability-helpers.test.ts
// 插件工具授权模型纯函数（spec 2026-10-21 §6：勾=授权，默认关——翻转旧 denied 模型）
// + 成员编辑的例外标记换算 deriveOverrideMarkers（agent 配置界面统一 spec 2026-12-03 §3.5）
// + 跨 workspace 契约：本文件被 electron 测试在非 DOM 程序里导入，import 图必须停在叶子上
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  computeDeniedTools,
  deriveOverrideMarkers,
  effectivePluginGranted,
  computePluginToolGrants,
  type Capabilities,
} from './capability-helpers';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('capability-helpers 的 import 图（跨 workspace 契约）', () => {
  it('只依赖 ../ipc/types（纯类型）与零依赖叶子 ./tool-companions——electron 测试在非 DOM 程序里导入本文件', () => {
    // electron/tests/agent/resource-ops-delta-parity.test.ts 直接导入本文件：多牵进任何
    // React / hook / ipc 模块，electron 的 typecheck（tsc -p tsconfig.test.json）就会报错。
    // 新增 import 须同步改这份允许清单，并确认 npx pnpm@9.0.0 typecheck 两个 workspace 都过。
    // 取路径走 fileURLToPath(import.meta.url)（同 styles/tokens.test.ts）：jsdom 环境下的全局 URL
    // 不是 Node 的，readFileSync(new URL(...)) 会报「The URL must be of scheme file」。
    const src = readFileSync(path.join(here, 'capability-helpers.ts'), 'utf-8');
    // import … from / export … from 都要算，裸副作用 import（import './x'）也不能漏
    const fromSpecifiers = [...src.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+'([^']+)';/gm)].map(
      (m) => m[1]!,
    );
    const bareSpecifiers = [...src.matchAll(/^\s*import\s+'([^']+)';/gm)].map((m) => m[1]!);
    const specifiers = [...fromSpecifiers, ...bareSpecifiers].sort();
    expect(specifiers).toEqual(['../ipc/types', './tool-companions']);
  });
});


describe('插件工具授权模型（spec 2026-10-21 §6：勾=授权，默认关）', () => {
  it('effectivePluginGranted：(ws授权 ∪ added) − (removed ∪ def禁)；组模式串命中', () => {
    const out = effectivePluginGranted(
      ['plugin:p/x'],
      { addedPluginTools: ['plugin:p/y', 'plugin:q/*'], removedPluginTools: ['plugin:q/a'] },
      ['plugin:p/z', 'plugin:p/x'],
      ['plugin:p/x', 'plugin:p/y', 'plugin:p/z', 'plugin:q/a', 'plugin:q/b'],
    );
    // p/x def禁剔；p/y added 留；p/z ws授权留；q/a 精确removed剔；q/b 组授权added留
    expect(new Set(out)).toEqual(new Set(['plugin:p/z', 'plugin:p/y', 'plugin:q/b']));
  });

  it('computePluginToolGrants：勾 → added 授权行（并清 removed）；取消 → removed 行（并清 added）', () => {
    const on = computePluginToolGrants(
      [],
      { addedPluginTools: [], removedPluginTools: ['plugin:p/a'] },
      'plugin:p/a',
      true,
    );
    expect(on).toEqual({ addedPluginTools: ['plugin:p/a'], removedPluginTools: [] });
    const off = computePluginToolGrants(
      [],
      { addedPluginTools: ['plugin:p/a'], removedPluginTools: [] },
      'plugin:p/a',
      false,
    );
    expect(off).toEqual({ addedPluginTools: [], removedPluginTools: ['plugin:p/a'] });
  });

  it('组模式授权串可入 added 行（electron toolRefMatches 命中本插件全部）', () => {
    const g = computePluginToolGrants([], { addedPluginTools: [], removedPluginTools: [] }, 'plugin:p/*', true);
    expect(g.addedPluginTools).toEqual(['plugin:p/*']);
  });
});

describe('deriveOverrideMarkers（成员编辑的例外标记：按 default / 插件授权基线反推，spec 2026-12-03 §3.5）', () => {
  /** 三桶能力集合的速写（多数用例只关心工具桶） */
  const caps = (tools: string[], mcps: string[] = [], skills: string[] = []): Capabilities => ({ tools, mcps, skills });
  const NO_PLUGIN = { pluginChecked: [], pluginBaseline: [] };
  const sorted = (set: Set<string>): string[] => [...set].sort();

  it('内置工具 / MCP / 技能：在 value 不在 default → added；在 default 不在 value → removed', () => {
    const out = deriveOverrideMarkers({
      value: caps(['read_file', 'bash'], ['mcp-b'], ['skill-x']),
      defaultValue: caps(['read_file', 'grep'], ['mcp-a'], ['skill-y']),
      ...NO_PLUGIN,
    });
    expect(out.added).toBeInstanceOf(Set);
    expect(out.removed).toBeInstanceOf(Set);
    expect(sorted(out.added)).toEqual(['bash', 'mcp-b', 'skill-x']);
    expect(sorted(out.removed)).toEqual(['grep', 'mcp-a', 'skill-y']);
  });

  it('与默认完全一致时无标记（两个集合都为空）', () => {
    const out = deriveOverrideMarkers({
      value: caps(['read_file', 'plugin:cg/explore'], ['mcp-a'], ['skill-x']),
      defaultValue: caps(['read_file', 'plugin:cg/explore'], ['mcp-a'], ['skill-x']),
      pluginChecked: ['plugin:cg/explore'],
      pluginBaseline: ['plugin:cg/explore'],
    });
    expect(out.added.size).toBe(0);
    expect(out.removed.size).toBe(0);
  });

  it('伴随行按宿主名算：default 含 create_task + list_delegation_targets、value 两者都缺 → removed = { create_task }', () => {
    const out = deriveOverrideMarkers({
      value: caps([]),
      defaultValue: caps(['create_task', 'list_delegation_targets']),
      ...NO_PLUGIN,
    });
    // 只作伴随的工具不单列一行：标记键是宿主名，list_delegation_targets 不出现在结果里
    expect([...out.removed]).toEqual(['create_task']);
    expect(out.added.size).toBe(0);
    // 反向：两者都在 value、不在 default → 追加标记同样只落宿主名
    const added = deriveOverrideMarkers({
      value: caps(['create_task', 'list_delegation_targets']),
      defaultValue: caps([]),
      ...NO_PLUGIN,
    });
    expect([...added.added]).toEqual(['create_task']);
    expect(added.removed.size).toBe(0);
  });

  it('value.tools 里的 plugin: 引用不参与标记', () => {
    // value 有、default 无 → 不进 added；default 有、value 无 → 不进 removed
    // （插件一侧的标记只认 pluginChecked / pluginBaseline 的全名差集）
    const plus = deriveOverrideMarkers({
      value: caps(['read_file', 'plugin:cg/explore']),
      defaultValue: caps(['read_file']),
      ...NO_PLUGIN,
    });
    expect(plus.added.size).toBe(0);
    expect(plus.removed.size).toBe(0);
    const minus = deriveOverrideMarkers({
      value: caps(['read_file']),
      defaultValue: caps(['read_file', 'plugin:cg/explore']),
      ...NO_PLUGIN,
    });
    expect(minus.added.size).toBe(0);
    expect(minus.removed.size).toBe(0);
  });

  it('插件：baseline 含、checked 不含 → removed；checked 含、baseline 不含 → added', () => {
    const out = deriveOverrideMarkers({
      value: caps([]),
      defaultValue: caps([]),
      pluginChecked: ['plugin:cg/status'],
      pluginBaseline: ['plugin:cg/explore'],
    });
    expect([...out.added]).toEqual(['plugin:cg/status']);
    expect([...out.removed]).toEqual(['plugin:cg/explore']);
  });

  it('baseline 已扣除定义级 denied，所以 removed 永不含被禁名（构造 def 禁某名 → 该名不在 baseline → 不进 removed）', () => {
    const fullNames = ['plugin:cg/explore', 'plugin:cg/status'];
    const granted = ['plugin:cg/*'];
    const denied = ['plugin:cg/status'];
    const none = { addedPluginTools: [], removedPluginTools: [] };
    const pluginBaseline = effectivePluginGranted(denied, none, granted, fullNames);
    // 前提：ws 授权整组，但 status 被定义级禁掉——不在基线里
    expect(pluginBaseline).toEqual(['plugin:cg/explore']);
    // 成员级取消 explore：checked 里 status 也不在（被定义级禁），但它不是「已在此移除」
    const pluginChecked = effectivePluginGranted(denied, { ...none, removedPluginTools: ['plugin:cg/explore'] }, granted, fullNames);
    expect(pluginChecked).toEqual([]);
    const out = deriveOverrideMarkers({ value: caps([]), defaultValue: caps([]), pluginChecked, pluginBaseline });
    expect([...out.removed]).toEqual(['plugin:cg/explore']);
    expect(out.removed.has('plugin:cg/status')).toBe(false);
    expect(out.added.size).toBe(0);
  });
});

// 2026-12-03：DefinitionEditor 退场时自其测试迁入（原用例逐字保留）——
// 定义级 deniedTools 换算的组模式展开 / 收起语义。
describe('computeDeniedTools：组模式展开 / 收起语义', () => {
  it('关单个工具 / 开单个摘组模式 / 关整组 / 开整组清该插件全部模式', () => {
    const names = ['plugin:cg/explore', 'plugin:cg/status'];
    // 关单个工具（组开态）
    expect(computeDeniedTools([], 'cg', names, 'plugin:cg/explore', false)).toEqual(['plugin:cg/explore']);
    // 组模式下开单个 → 摘组模式并展开其余精确名
    expect(computeDeniedTools(['plugin:cg/*'], 'cg', names, 'plugin:cg/explore', true)).toEqual([
      'plugin:cg/status',
    ]);
    // 关整组
    expect(computeDeniedTools([], 'cg', names, 'plugin:cg/*', false)).toEqual(['plugin:cg/*']);
    // 开整组 → 清该插件全部相关模式
    expect(computeDeniedTools(['plugin:cg/*', 'plugin:cg/explore'], 'cg', names, 'plugin:cg/*', true)).toEqual([]);
  });
});
