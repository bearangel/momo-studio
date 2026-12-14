// renderer/src/components/agent/capability-panel-model.test.ts
//
// 能力面板纯函数模型测试（agent 配置界面统一计划 Task 3，规格 §3.2）：
//   - triState / rowToolNames / isCompanionOnly / matchesQuery：组级三态、伴随行、搜索匹配
//   - buildToolGroups / searchToolGroups：工具分组与搜索（行搜索字段 = label + names + aliases；
//     内置行 description 不参与，插件行的描述经 aliases 参与——裁定 R-P12 / R-P13）
//   - applyQuickFill / unrecognizedTools：快速填充只替换目录内内置工具、未识别引用的判定
//   - groupResourcesBySource：MCP / 技能候选的来源分组（裁定 R-P11：network 合并组）
// 行为锁迁移：ROW_COMPANIONS / matchesQuery 自 ToolPickerPanel 平移，这里锁住平移后的语义。
import { describe, expect, it } from 'vitest';
import type { PluginToolInfo, ResourceItem, ToolCatalogEntry } from '../../ipc/types';
import type { ToolCatalogData, ToolCatalogGroup } from '../../lib/useToolCatalog';
import { sourceLabel, SKILL_CATEGORY_UNCATEGORIZED } from '../../lib/resource-helpers';
import {
  ROW_COMPANIONS,
  applyQuickFill,
  buildToolGroups,
  groupResourcesBySource,
  groupSkillsByCategory,
  isCompanionOnly,
  matchesQuery,
  rowToolNames,
  searchToolGroups,
  skillCategoryOf,
  triState,
  unrecognizedTools,
  type BuiltinGroupModel,
  type GroupHit,
  type PluginGroupModel,
  type ToolGroupModel,
} from './capability-panel-model';

/**
 * mock 目录条目：ToolPickerPanel.test 的小目录 + 任务组（create_task 宿主行带伴随工具
 * list_delegation_targets；真实目录见 electron task-tools.ts 的 TASK_CATALOG_META）。
 */
const CATALOG_ENTRIES: ToolCatalogEntry[] = [
  { name: 'read_file', displayName: '读取文件', description: '读文件', category: '文件', categoryEmoji: '📁', defaultOn: true },
  { name: 'write_file', displayName: '写入文件', description: '写文件', category: '文件', categoryEmoji: '📁', defaultOn: true },
  { name: 'grep', displayName: '内容搜索', description: '搜索', category: '搜索', categoryEmoji: '🔍', defaultOn: true },
  { name: 'bash', displayName: '终端命令', description: '执行命令', category: 'Shell', categoryEmoji: '💻', defaultOn: false },
  { name: 'create_task', displayName: '在看板上建任务', description: '建任务', category: '任务', categoryEmoji: '🗃️', defaultOn: false, riskNote: '任务板状态变更' },
  { name: 'list_delegation_targets', displayName: '可派发成员', description: '列成员', category: '任务', categoryEmoji: '🗃️', defaultOn: false },
  { name: 'read_task', displayName: '读取任务', description: '读任务', category: '任务', categoryEmoji: '🗃️', defaultOn: true },
];

// 插件短名取有辨识度的词：单字母短名（a / b / c）会撞上内置行的英文名（create_task 含 c），
// 搜索用例就没法逐个字段验证
const PLUGIN_TOOLS: PluginToolInfo[] = [
  { pluginId: 'p', pluginName: '插件P', toolName: 'alpha', fullName: 'plugin:p/alpha', description: '工具A' },
  { pluginId: 'p', pluginName: '插件P', toolName: 'beta', fullName: 'plugin:p/beta', description: '工具B' },
  { pluginId: 'q', pluginName: '插件Q', toolName: 'gamma', fullName: 'plugin:q/gamma', description: '工具C' },
];

/**
 * 目录派生——与 useToolCatalog.ts 的 derive 同语义（生产路径的 ToolCatalogData 只由它产生）：
 * 分类按首次出现顺序、displayName 查不到的名字回退英文名。
 */
function buildCatalog(entries: ToolCatalogEntry[], mechanismTools: string[] = []): ToolCatalogData {
  const categories: ToolCatalogGroup[] = [];
  const byCat = new Map<string, ToolCatalogGroup>();
  const displayByTool = new Map(entries.map((e) => [e.name, e.displayName]));
  for (const e of entries) {
    let g = byCat.get(e.category);
    if (!g) {
      g = { label: e.category, emoji: e.categoryEmoji, tools: [] };
      byCat.set(e.category, g);
      categories.push(g);
    }
    g.tools.push(e.name);
  }
  return {
    entries,
    categories,
    safeMinimum: entries.filter((e) => e.defaultOn).map((e) => e.name),
    allTools: entries.map((e) => e.name),
    mechanismTools: new Set(mechanismTools),
    displayName: (name) => displayByTool.get(name) ?? name,
  };
}

/** 取下标元素；越界即失败（noUncheckedIndexedAccess 下直接下标取到的是 T | undefined） */
function itemAt<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) throw new Error(`下标 ${index} 越界（长度 ${list.length}）`);
  return item;
}

/** 按组 key 取模型；取不到即失败 */
function groupOf(groups: ToolGroupModel[], key: string): ToolGroupModel {
  const group = groups.find((g) => g.key === key);
  if (!group) throw new Error(`未找到分组 ${key}`);
  return group;
}

function builtinOf(groups: ToolGroupModel[], key: string): BuiltinGroupModel {
  const group = groupOf(groups, key);
  if (group.kind !== 'builtin') throw new Error(`分组 ${key} 应为内置组`);
  return group;
}

function pluginOf(groups: ToolGroupModel[], key: string): PluginGroupModel {
  const group = groupOf(groups, key);
  if (group.kind !== 'plugin') throw new Error(`分组 ${key} 应为插件组`);
  return group;
}

/** 搜索结果的紧凑形态：[组 key, [行 key…]] */
function outline(hits: GroupHit[]): Array<[string, string[]]> {
  return hits.map((h) => [h.group.key, h.rows.map((r) => r.key)]);
}

describe('triState', () => {
  it('triState：0 → none；全部 → all；部分 → some；total=0 → none', () => {
    expect(triState(0, 3)).toBe('none');
    expect(triState(3, 3)).toBe('all');
    expect(triState(1, 3)).toBe('some');
    expect(triState(2, 3)).toBe('some');
    // 空组没有可勾的行 → none（不因 0 === 0 误判成全选）
    expect(triState(0, 0)).toBe('none');
    // 勾选数超出总数不该出现；出现也按全选计，不落成「部分」
    expect(triState(3, 2)).toBe('all');
  });
});

describe('伴随行（ROW_COMPANIONS 自 ToolPickerPanel 平移）', () => {
  it("rowToolNames('create_task') = ['create_task','list_delegation_targets']；isCompanionOnly('list_delegation_targets') = true", () => {
    // 平移锁：映射表不多不少
    expect([...ROW_COMPANIONS]).toEqual([['create_task', ['list_delegation_targets']]]);
    expect(rowToolNames('create_task')).toEqual(['create_task', 'list_delegation_targets']);
    expect(isCompanionOnly('list_delegation_targets')).toBe(true);
    // 宿主行自己照常单列；无关工具不是伴随
    expect(isCompanionOnly('create_task')).toBe(false);
    expect(isCompanionOnly('read_file')).toBe(false);
    expect(rowToolNames('read_file')).toEqual(['read_file']);
  });
});

describe('matchesQuery', () => {
  it('大小写不敏感；空串与纯空格 → true；无命中 → false', () => {
    expect(matchesQuery('read', ['读取文件', 'read_file'])).toBe(true);
    expect(matchesQuery('READ_FILE', ['read_file'])).toBe(true);
    expect(matchesQuery('', ['读取文件'])).toBe(true);
    expect(matchesQuery('   ', ['读取文件'])).toBe(true);
    expect(matchesQuery(' read ', ['read_file'])).toBe(true);
    expect(matchesQuery('zzz', ['读取文件', 'read_file'])).toBe(false);
    expect(matchesQuery('zzz', [])).toBe(false);
  });

  it('名称/标识字段支持跳词与无序多词；可选描述字段走连续子串多词防跳字误报', () => {
    expect(matchesQuery('读文件', ['读取文件', 'read_file'])).toBe(true);
    expect(matchesQuery('rf', ['读取文件', 'read_file'])).toBe(true);
    expect(matchesQuery('文件 读取', ['读取文件', 'read_file'])).toBe(true);
    expect(matchesQuery('read 文件', ['读取文件', 'read_file'])).toBe(true);
    // 可选第 3 参为描述字段（substring 模式）：支持无序多词、拒绝跳字噪音
    expect(matchesQuery('符号 检索', ['alpha'], ['检索代码图谱中的符号调用关系'])).toBe(true);
    expect(matchesQuery('检关', ['alpha'], ['检索代码图谱中的符号调用关系'])).toBe(false);
  });
});

describe('buildToolGroups', () => {
  const catalog = buildCatalog(CATALOG_ENTRIES);

  it('内置组按目录 categories 顺序；rows 去掉只作伴随的工具', () => {
    const groups = buildToolGroups(catalog, null);
    expect(groups.map((g) => g.key)).toEqual(['文件', '搜索', 'Shell', '任务']);

    expect(builtinOf(groups, '文件')).toEqual({
      kind: 'builtin',
      key: '文件',
      label: '文件',
      emoji: '📁',
      rows: [
        { key: 'read_file', names: ['read_file'], label: '读取文件', description: '读文件', aliases: [] },
        { key: 'write_file', names: ['write_file'], label: '写入文件', description: '写文件', aliases: [] },
      ],
    });

    // 任务组：list_delegation_targets 只作伴随，不单列一行
    const task = builtinOf(groups, '任务');
    expect(task.rows.map((r) => r.key)).toEqual(['create_task', 'read_task']);
    // 宿主行：names = 宿主 + 伴随；aliases = 伴随工具的中英文名（R-P12）；riskNote 取目录条目
    expect(itemAt(task.rows, 0)).toEqual({
      key: 'create_task',
      names: ['create_task', 'list_delegation_targets'],
      label: '在看板上建任务',
      description: '建任务',
      riskNote: '任务板状态变更',
      aliases: ['可派发成员', 'list_delegation_targets'],
    });
    // 无风险说明的行不带 riskNote 键
    expect(itemAt(task.rows, 1)).not.toHaveProperty('riskNote');
  });

  it('插件按 pluginId 分组、排在内置之后；组序 = 首次出现顺序', () => {
    const groups = buildToolGroups(catalog, PLUGIN_TOOLS);
    expect(groups.map((g) => g.key)).toEqual(['文件', '搜索', 'Shell', '任务', 'plugin:p', 'plugin:q']);
    expect(pluginOf(groups, 'plugin:p')).toEqual({
      kind: 'plugin',
      key: 'plugin:p',
      label: '插件P',
      pluginId: 'p',
      rows: [
        { key: 'plugin:p/alpha', names: ['plugin:p/alpha'], label: 'alpha', description: '工具A', aliases: ['插件P', 'p', '工具A'] },
        { key: 'plugin:p/beta', names: ['plugin:p/beta'], label: 'beta', description: '工具B', aliases: ['插件P', 'p', '工具B'] },
      ],
    });
    // q 的工具排到最前 → plugin:q 在前
    const reordered = [itemAt(PLUGIN_TOOLS, 2), itemAt(PLUGIN_TOOLS, 0), itemAt(PLUGIN_TOOLS, 1)];
    expect(buildToolGroups(catalog, reordered).map((g) => g.key)).toEqual([
      '文件',
      '搜索',
      'Shell',
      '任务',
      'plugin:q',
      'plugin:p',
    ]);
  });

  it('catalog 为 null 且无插件工具 → []（插件分组不依赖目录，见下条，裁定 R-P14）', () => {
    expect(buildToolGroups(null, null)).toEqual([]);
    expect(buildToolGroups(null, undefined)).toEqual([]);
    expect(buildToolGroups(null, [])).toEqual([]);
  });

  it('目录未就绪时插件分组照常可建（插件分组不依赖目录，沿用旧面板）', () => {
    expect(buildToolGroups(null, PLUGIN_TOOLS).map((g) => g.key)).toEqual(['plugin:p', 'plugin:q']);
  });
});

describe('searchToolGroups', () => {
  const groups = buildToolGroups(buildCatalog(CATALOG_ENTRIES), PLUGIN_TOOLS);

  it('空查询 → 所有组（全部行）；纯空格等同未搜索', () => {
    const hits = searchToolGroups(groups, '');
    expect(hits).toHaveLength(groups.length);
    for (const [i, hit] of hits.entries()) {
      expect(hit.group).toEqual(itemAt(groups, i));
      expect(hit.rows).toEqual(itemAt(groups, i).rows);
    }
    expect(searchToolGroups(groups, '   ')).toEqual(hits);
  });

  it('组名命中 → 整组（大小写不敏感；插件组按插件名 / 插件 id 判）', () => {
    // 「shell」不是任何行的字段，只因组名 Shell 命中 → 整组
    expect(outline(searchToolGroups(groups, 'shell'))).toEqual([['Shell', ['bash']]]);
    expect(outline(searchToolGroups(groups, '插件Q'))).toEqual([['plugin:q', ['plugin:q/gamma']]]);
    expect(outline(searchToolGroups(groups, 'q'))).toEqual([['plugin:q', ['plugin:q/gamma']]]);
    // 「插件」同时命中两个插件组
    expect(outline(searchToolGroups(groups, '插件'))).toEqual([
      ['plugin:p', ['plugin:p/alpha', 'plugin:p/beta']],
      ['plugin:q', ['plugin:q/gamma']],
    ]);
  });

  it('中文名（label）/ 英文名（names）命中 → 该行', () => {
    expect(outline(searchToolGroups(groups, '写入'))).toEqual([['文件', ['write_file']]]);
    expect(outline(searchToolGroups(groups, 'bash'))).toEqual([['Shell', ['bash']]]);
    expect(outline(searchToolGroups(groups, 'READ_TASK'))).toEqual([['任务', ['read_task']]]);
  });

  it('伴随工具中英文名（aliases）命中 → 宿主行', () => {
    // 搜「可派发成员」命中「在看板上建任务」行（伴随工具不单列）
    expect(outline(searchToolGroups(groups, '可派发'))).toEqual([['任务', ['create_task']]]);
    expect(outline(searchToolGroups(groups, 'list_delegation_targets'))).toEqual([['任务', ['create_task']]]);
  });

  it('插件按 toolName（label）/ fullName（names）/ 插件名与插件 id（aliases）命中', () => {
    // toolName：短名 gamma 同时是 label 与全名的片段 → 该行
    expect(outline(searchToolGroups(groups, 'GAMMA'))).toEqual([['plugin:q', ['plugin:q/gamma']]]);
    // 只在全名里出现的片段（分隔符 /）
    expect(outline(searchToolGroups(groups, 'p/al'))).toEqual([['plugin:p', ['plugin:p/alpha']]]);
    expect(outline(searchToolGroups(groups, 'p/be'))).toEqual([['plugin:p', ['plugin:p/beta']]]);
  });

  it('内置行的 description 不参与搜索（旧面板也不搜）：搜内置说明独有词无命中', () => {
    expect(searchToolGroups(groups, '执行命令')).toEqual([]);
    // 「列成员」仅在伴随工具 description，不出现在任何展示名/标识里
    expect(searchToolGroups(groups, '列成员')).toEqual([]);
  });

  it('插件行的描述可搜（R-P13，保留旧锁「搜索命中插件工具短名与描述」）：描述独有片段命中该行', () => {
    // 「工具C」只出现在 plugin:q/gamma 的 description 里（旧 ToolPickerPanel.test:182 同款针）
    expect(outline(searchToolGroups(groups, '工具C'))).toEqual([['plugin:q', ['plugin:q/gamma']]]);
    // 组内按行命中：工具B 只命中 beta，不是整组
    expect(outline(searchToolGroups(groups, '工具B'))).toEqual([['plugin:p', ['plugin:p/beta']]]);
  });

  it('支持展示名/标识跳词与无序多词；插件长描述走 substring 多词防跳字误报', () => {
    // 中文展示名跳词：「读文件」命中「读取文件」；「建任务」命中「在看板上建任务」
    expect(outline(searchToolGroups(groups, '读文件'))).toEqual([['文件', ['read_file']]]);
    expect(outline(searchToolGroups(groups, '看板 任务'))).toEqual([['任务', ['create_task']]]);
    // 伴随工具别名无序多词
    expect(outline(searchToolGroups(groups, '成员 派发'))).toEqual([['任务', ['create_task']]]);
    // 插件描述 substring 语义：多词命中、跳字噪音拒绝
    const richPluginGroups = buildToolGroups(null, [
      {
        pluginId: 'cg',
        pluginName: '代码图谱',
        toolName: 'explore',
        fullName: 'plugin:cg/explore',
        description: '检索仓库符号与跨文件调用链',
      },
    ]);
    expect(outline(searchToolGroups(richPluginGroups, '调用 符号'))).toEqual([
      ['plugin:cg', ['plugin:cg/explore']],
    ]);
    expect(searchToolGroups(richPluginGroups, '检链')).toEqual([]);
  });

  it('无命中 → []；未命中的组不出现，命中组保持原序', () => {
    expect(searchToolGroups(groups, 'zzz')).toEqual([]);
    expect(outline(searchToolGroups(groups, 'read'))).toEqual([
      ['文件', ['read_file']],
      ['任务', ['read_task']],
    ]);
  });
});

describe('applyQuickFill', () => {
  it('只替换目录内内置工具，未识别名与 plugin: 引用原样保留（保留项在前）', () => {
    expect(
      applyQuickFill(['legacy_x', 'plugin:p/a', 'read_file', 'bash'], ['read_file'], ['read_file', 'write_file', 'bash']),
    ).toEqual(['legacy_x', 'plugin:p/a', 'read_file']);
  });

  it('「清空」= 空 preset：只剩保留项；伴随对随宿主一起被替换；无保留项时结果即 preset', () => {
    const all = ['read_file', 'write_file', 'bash', 'create_task', 'list_delegation_targets'];
    expect(applyQuickFill(['legacy_x', 'plugin:p/a', 'bash'], [], all)).toEqual(['legacy_x', 'plugin:p/a']);
    expect(applyQuickFill(['create_task', 'list_delegation_targets', 'read_file'], ['bash'], all)).toEqual(['bash']);
    expect(applyQuickFill(['read_file'], ['read_file', 'write_file'], all)).toEqual(['read_file', 'write_file']);
  });
});

describe('unrecognizedTools', () => {
  it('排除 plugin: 前缀、目录内名字、伴随工具、机制工具；catalog 为 null → []', () => {
    const catalog = buildCatalog(CATALOG_ENTRIES);
    expect(
      unrecognizedTools(['legacy_x', 'plugin:p/a', 'read_file', 'create_task', 'list_delegation_targets', 'zzz'], catalog),
    ).toEqual(['legacy_x', 'zzz']);
    // 伴随工具即使目录里没列也不算未识别（它随宿主行走）
    const withoutCompanion = buildCatalog(CATALOG_ENTRIES.filter((e) => e.name !== 'list_delegation_targets'));
    expect(unrecognizedTools(['list_delegation_targets', 'legacy_x'], withoutCompanion)).toEqual(['legacy_x']);
    // 目录未就绪 / 加载失败：无从判定，不误报
    expect(unrecognizedTools(['legacy_x'], null)).toEqual([]);
  });

  it('协作机制工具不算未识别（catalog.mechanismTools 只读名单，R-P33）', () => {
    const catalog = buildCatalog(
      CATALOG_ENTRIES,
      ['submit_task', 'fail_task', 'request_human', 'complete_task', 'request_adjudication'],
    );
    // 旧定义里残留的机制工具名不进「未识别」提示；真正的下线工具仍然进
    expect(
      unrecognizedTools(
        ['submit_task', 'fail_task', 'request_human', 'complete_task', 'request_adjudication', 'legacy_x'],
        catalog,
      ),
    ).toEqual(['legacy_x']);
    // 名单为空时（如目录未声明）行为回到旧口径：机制工具名照旧算未识别
    expect(unrecognizedTools(['submit_task'], buildCatalog(CATALOG_ENTRIES))).toEqual(['submit_task']);
  });
});

describe('groupResourcesBySource', () => {
  function mcp(id: string, source: ResourceItem['source'], name: string): ResourceItem {
    return { id, type: 'mcp', source, slug: id, name, description: '', installed: true, installable: false, removable: source === 'custom' };
  }

  it('顺序 自定义 → 系统预置 → 插件 → 网络资源（marketplace / smithery / hub 同组）；空组不出现；label 为中文', () => {
    const hub = mcp('hub-mcp-x', 'hub', '节点X');
    const custom = mcp('custom-mcp-mine', 'custom', '我的MCP');
    const marketplace = mcp('marketplace-mcp-remote', 'marketplace', '远程MCP');
    const plugin = mcp('plugin-mcp-cg', 'plugin', 'cgx');
    const builtin = mcp('builtin-mcp-fs', 'builtin', '文件系统');
    const smithery = mcp('smithery-mcp-s', 'smithery', 'Smithery MCP');
    // 输入乱序：组序固定、组内保持输入顺序
    const groups = groupResourcesBySource([hub, custom, marketplace, plugin, builtin, smithery]);
    expect(groups.map((g) => [g.kind, g.label])).toEqual([
      ['custom', '自定义'],
      ['builtin', '系统预置'],
      ['plugin', '插件'],
      ['network', '网络资源'],
    ]);
    expect(itemAt(groups, 0).items).toEqual([custom]);
    expect(itemAt(groups, 1).items).toEqual([builtin]);
    expect(itemAt(groups, 2).items).toEqual([plugin]);
    // 三个来源并成一组，组内按输入顺序（hub → marketplace → smithery），不按来源再排
    expect(itemAt(groups, 3).items).toEqual([hub, marketplace, smithery]);
    // 空组不出现
    expect(groupResourcesBySource([plugin]).map((g) => g.kind)).toEqual(['plugin']);
    expect(groupResourcesBySource([])).toEqual([]);
    // 文案契约：前三个组与 resource-helpers 的来源展示名同名；合并组取 marketplace 的展示名
    // （那一侧改名时这里必须跟着红）
    expect(itemAt(groups, 0).label).toBe(sourceLabel('custom'));
    expect(itemAt(groups, 1).label).toBe(sourceLabel('builtin'));
    expect(itemAt(groups, 2).label).toBe(sourceLabel('plugin'));
    expect(itemAt(groups, 3).label).toBe(sourceLabel('marketplace'));
  });
});

describe('skillCategoryOf / groupSkillsByCategory（技能库界面优化 2026-12-04）', () => {
  let mkSeq = 0;
  /** 技能行夹具：带可选 skillCategory（undefined = 行上不带该字段，模拟旧数据 / 填充失败） */
  function mk(category?: string): ResourceItem {
    mkSeq += 1;
    const item: ResourceItem = {
      id: `custom-skill-${mkSeq}`,
      type: 'skill',
      source: 'custom',
      slug: `skill-${mkSeq}`,
      name: `技能${mkSeq}`,
      description: '',
      installed: true,
      installable: false,
      removable: true,
    };
    if (category !== undefined) item.skillCategory = category;
    return item;
  }

  it('缺 skillCategory 字段回落未分类；与缺省同名的分类合并为一组', () => {
    // 回落语义：缺字段 / 纯空白（trim 后非空才算有值）都落「未分类」
    expect(skillCategoryOf({})).toBe(SKILL_CATEGORY_UNCATEGORIZED);
    expect(skillCategoryOf({ skillCategory: '' })).toBe(SKILL_CATEGORY_UNCATEGORIZED);
    expect(skillCategoryOf({ skillCategory: '   ' })).toBe(SKILL_CATEGORY_UNCATEGORIZED);
    // 有值则原样返回：trim 首尾、不去内部空白、不改大小写（分类按精确名匹配）
    expect(skillCategoryOf({ skillCategory: '  Data Base  ' })).toBe('Data Base');

    // 分组：显式「未分类」+ 缺字段 + 纯空白 → 合并为一组，组内保持输入顺序
    const explicit = mk('未分类');
    const missing = mk();
    const blank = mk('   ');
    const groups = groupSkillsByCategory([explicit, missing, blank]);
    expect(groups).toHaveLength(1);
    expect(itemAt(groups, 0).key).toBe('未分类');
    expect(itemAt(groups, 0).label).toBe('未分类');
    expect(itemAt(groups, 0).items).toEqual([explicit, missing, blank]);
  });

  it('组顺序：系统预置 → 其余按名称 → 未分类', () => {
    const groups = groupSkillsByCategory([mk('未分类'), mk('数据库'), mk('superpowers'), mk('系统预置')]);
    expect(groups.map((g) => g.label)).toEqual(['系统预置', 'superpowers', '数据库', '未分类']);
    // 每组 key = label = 分类名
    for (const g of groups) expect(g.key).toBe(g.label);
  });

  it('同名分类（trim 后）合并为一组，组内保持输入顺序；空组不出现；空输入返回 []', () => {
    const a = mk('数据库');
    const b = mk(' 数据库 ');
    const c = mk('数据库');
    const groups = groupSkillsByCategory([a, b, c]);
    expect(groups).toHaveLength(1);
    expect(itemAt(groups, 0).key).toBe('数据库');
    expect(itemAt(groups, 0).items).toEqual([a, b, c]);
    // 没有技能的分类不出组；没有分类的输入返回空
    expect(groupSkillsByCategory([mk('superpowers')]).map((g) => g.label)).toEqual(['superpowers']);
    expect(groupSkillsByCategory([])).toEqual([]);
  });
});
