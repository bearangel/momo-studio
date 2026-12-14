// renderer/src/components/agent/capability-panel-model.ts
//
// 能力面板纯函数模型（agent 配置界面统一计划 Task 3，规格 §3.2）：工具分组与行模型、
// 搜索、组级三态、快速填充、未识别引用、MCP / 技能候选的来源分组。
// 无 React、无 DOM、无副作用——CapabilityPanel（Task 4 / 5）只负责把模型渲染出来。
// 行为锁迁移：ROW_COMPANIONS / matchesQuery 自 ToolPickerPanel.tsx 原样平移，语义不变
// （旧组件由 Task 10 删除，在此之前两处并存）。
// 伴随工具（ROW_COMPANIONS / rowToolNames / isCompanionOnly）的事实源是零依赖叶子
// lib/tool-companions.ts——lib/capability-helpers 的例外标记换算也要用它，而那份 lib 被
// electron 测试跨 workspace 导入，import 图不能经这里牵进 hook 模块（见叶子文件头）。
// 这里原样再导出：本模块的接口（Task 3 的三个导出）不变。
import type { PluginToolInfo, ResourceItem, ResourceSource, ToolCatalogEntry } from '../../ipc/types';
import type { ToolCatalogData } from '../../lib/useToolCatalog';
import { scoreRecordMatch, type SearchField } from '../../lib/fuzzy-match';
import {
  SKILL_CATEGORY_BUILTIN,
  SKILL_CATEGORY_UNCATEGORIZED,
  compareCategoryNames,
} from '../../lib/resource-helpers';
import { isCompanionOnly, rowToolNames, ROW_COMPANIONS } from '../../lib/tool-companions';

export { ROW_COMPANIONS, isCompanionOnly, rowToolNames };

/** 组级三态：全选 / 部分 / 未选 */
export type TriState = 'all' | 'some' | 'none';

/**
 * 组头勾选框的三态。没有已勾的行 → none（空组 total = 0 也落在这里，不会被 0 === 0
 * 误判成全选）；勾选数达到总数 → all（超出总数的不该出现，出现也按全选计）。
 */
export function triState(checkedCount: number, total: number): TriState {
  if (checkedCount <= 0) return 'none';
  return checkedCount >= total ? 'all' : 'some';
}

/**
 * 搜索命中（spec 2026-12-13 §4.5.2）：空串/纯空白全放行；
 * `fields` 为名称/展示名/标识字段（走 `fuzzy` 跳词与无序多词），
 * 可选 `descriptionFields` 为长描述字段（走 `substring` 连续子串多词，防跳字误报）。
 */
export function matchesQuery(
  query: string,
  fields: readonly string[],
  descriptionFields: readonly string[] = [],
): boolean {
  if (!query.trim()) return true;
  const searchFields: SearchField[] = [
    ...fields.map((text): SearchField => ({ text, weight: 2, mode: 'fuzzy' })),
    ...descriptionFields.map((text): SearchField => ({ text, weight: 1, mode: 'substring' })),
  ];
  return scoreRecordMatch(query, searchFields) !== null;
}

/**
 * 工具行模型。key = 内置工具名或插件工具全名（plugin:<id>/<短名>）；label = 中文名（内置）
 * 或插件短名；names = 该行代表的全部英文名（内置 = 宿主 + 伴随；插件 = 全名）；
 * aliases = 仅用于搜索的额外字段（裁定 R-P12 / R-P13：内置宿主行放伴随工具的中英文名，插件行放
 * [插件名, 插件 id, 描述]——旧面板按插件描述可搜，是既有行为锁）。行的搜索字段 = label + names +
 * aliases；内置行的 description 不参与搜索（旧面板也不搜）。
 */
export interface ToolRow {
  key: string;
  names: string[];
  label: string;
  description: string;
  riskNote?: string;
  aliases: string[];
}

/** 内置分组（来自目录 categories；key = 分类名） */
export interface BuiltinGroupModel {
  kind: 'builtin';
  key: string;
  label: string;
  emoji: string;
  rows: ToolRow[];
}

/** 插件分组（key = plugin:<pluginId>；组名 = 插件名） */
export interface PluginGroupModel {
  kind: 'plugin';
  key: string;
  label: string;
  pluginId: string;
  rows: ToolRow[];
}

export type ToolGroupModel = BuiltinGroupModel | PluginGroupModel;

/** 内置行：说明 / 风险取目录条目；aliases = 伴随工具的中英文名（无伴随 → []） */
function builtinRow(
  catalog: ToolCatalogData,
  entries: ReadonlyMap<string, ToolCatalogEntry>,
  name: string,
): ToolRow {
  const entry = entries.get(name);
  const names = rowToolNames(name);
  const row: ToolRow = {
    key: name,
    names,
    label: catalog.displayName(name),
    description: entry?.description ?? '',
    // 伴随工具的中英文名并入本行的搜索字段（搜「可派发成员」命中「在看板上建任务」行）
    aliases: names.slice(1).flatMap((companion) => [catalog.displayName(companion), companion]),
  };
  // 只在有值时落键：无风险说明的行不带 riskNote 键
  if (entry?.riskNote) row.riskNote = entry.riskNote;
  return row;
}

/** 插件行：label = 短名，names = 全名，aliases = [插件名, 插件 id, 描述] */
function pluginRow(tool: PluginToolInfo): ToolRow {
  return {
    key: tool.fullName,
    names: [tool.fullName],
    label: tool.toolName,
    description: tool.description,
    aliases: [tool.pluginName, tool.pluginId, tool.description],
  };
}

/** 内置组：按目录 categories 顺序；每组的可见行 = 组内工具去掉只作伴随的工具 */
function builtinGroups(catalog: ToolCatalogData): BuiltinGroupModel[] {
  const entries = new Map(catalog.entries.map((e) => [e.name, e]));
  return catalog.categories.map(
    (c): BuiltinGroupModel => ({
      kind: 'builtin',
      key: c.label,
      label: c.label,
      emoji: c.emoji,
      rows: c.tools.filter((t) => !isCompanionOnly(t)).map((name) => builtinRow(catalog, entries, name)),
    }),
  );
}

/** 插件组：按 pluginId 分组；Map 保持键的首次插入顺序 = 插件首次出现顺序 */
function pluginGroups(pluginTools: readonly PluginToolInfo[]): PluginGroupModel[] {
  const byPlugin = new Map<string, PluginToolInfo[]>();
  for (const t of pluginTools) {
    const list = byPlugin.get(t.pluginId) ?? [];
    list.push(t);
    byPlugin.set(t.pluginId, list);
  }
  return [...byPlugin.entries()].map(
    ([pluginId, list]): PluginGroupModel => ({
      kind: 'plugin',
      key: `plugin:${pluginId}`,
      label: list[0]?.pluginName ?? pluginId,
      pluginId,
      rows: list.map(pluginRow),
    }),
  );
}

/**
 * 工具分组模型：内置组按目录 categories 顺序，插件组按 pluginId 分组、排在内置之后。
 * 目录未就绪（null）时没有内置组，但插件分组不依赖目录、照常可建——沿用旧面板
 * （目录加载中 / 失败时插件分组仍可见）。
 */
export function buildToolGroups(
  catalog: ToolCatalogData | null,
  pluginTools: PluginToolInfo[] | null | undefined,
): ToolGroupModel[] {
  return [...(catalog ? builtinGroups(catalog) : []), ...pluginGroups(pluginTools ?? [])];
}

/** 搜索命中：group = 命中的组，rows = 该组命中的行（组名命中 = 整组全部行） */
export interface GroupHit {
  group: ToolGroupModel;
  rows: ToolRow[];
}

/**
 * 按组搜索工具行。空查询 / 纯空格 = 未搜索 → 所有组、全部行。否则逐组：组名命中 → 整组；
 * 否则只留搜索字段（label + names + aliases）命中的行。没有命中的组不出现，命中组保持原序。
 * 插件 id 在插件组每一行的 aliases 里，所以按插件 id 搜同样是整组，不必另按组判。
 */
export function searchToolGroups(groups: ToolGroupModel[], query: string): GroupHit[] {
  if (!query.trim()) return groups.map((group) => ({ group, rows: group.rows }));
  const hits: GroupHit[] = [];
  for (const group of groups) {
    const rows = matchesQuery(query, [group.label])
      ? group.rows
      : group.rows.filter((row) => {
          if (group.kind === 'plugin') {
            // 插件行 aliases 为 [pluginName, pluginId, description]：将末尾 description
            // 归类为 substring 描述字段防长文跳字误报，其余标识仍走 fuzzy 跳词
            const hasTrailingDesc =
              row.aliases.length > 0 && row.aliases[row.aliases.length - 1] === row.description;
            const nameAliases = hasTrailingDesc ? row.aliases.slice(0, -1) : row.aliases;
            const descFields = hasTrailingDesc ? [row.description] : [];
            return matchesQuery(query, [row.label, ...row.names, ...nameAliases], descFields);
          }
          return matchesQuery(query, [row.label, ...row.names, ...row.aliases]);
        });
    if (rows.length > 0) hits.push({ group, rows });
  }
  return hits;
}

/**
 * 快速填充（标准 / 全部 / 清空）：只替换 value 里目录内的内置工具；未识别名与
 * plugin: 引用原样保留——保留项在前（保持原序），后面接 preset。
 * catalogBuiltinNames = 目录内的内置工具名（catalog.allTools，不含 plugin: 引用）：
 * 凡不在其中的引用都不是「目录内内置工具」，自然落进保留项。
 */
export function applyQuickFill(value: string[], preset: string[], catalogBuiltinNames: string[]): string[] {
  const builtin = new Set(catalogBuiltinNames);
  const kept = value.filter((t) => !builtin.has(t));
  return [...kept, ...preset];
}

/**
 * 未识别的工具引用：value.tools 里不在目录、不是伴随工具、不是协作机制工具、也不是
 * plugin: 引用的名字（历史数据 / 已下线工具）——不渲染名牌、保存时原样保留，面板只给一行提示。
 * 机制工具由平台按角色注入（catalog.mechanismTools 只读名单）——它们出现在旧定义里不算未识别。
 * 目录未就绪 / 加载失败（null）时无从判定 → []（不在加载态误报）。
 */
export function unrecognizedTools(value: string[], catalog: ToolCatalogData | null): string[] {
  if (!catalog) return [];
  const known = new Set(catalog.allTools);
  return value.filter(
    (t) =>
      !t.startsWith('plugin:') && !known.has(t) && !isCompanionOnly(t) && !catalog.mechanismTools.has(t),
  );
}

/** MCP / 技能候选的来源分组（裁定 R-P11：network = marketplace / smithery / hub 合并组） */
export interface ResourceGroupModel {
  kind: 'custom' | 'builtin' | 'plugin' | 'network';
  label: string;
  items: ResourceItem[];
}

/** 资源来源 → 分组（Record：新增来源时编译期报错，不会悄悄落空） */
const GROUP_KIND_BY_SOURCE: Record<ResourceSource, ResourceGroupModel['kind']> = {
  custom: 'custom',
  builtin: 'builtin',
  plugin: 'plugin',
  marketplace: 'network',
  smithery: 'network',
  hub: 'network',
};

/**
 * 分组的展示顺序与中文组名（规格 §3.2.3）。文案与 lib/resource-helpers 的 SOURCE_LABELS
 * 一致：前三个同名，合并组「网络资源」取 marketplace 的展示名。合并组没有单一 source，
 * 所以不直接调 sourceLabel()。
 */
const RESOURCE_GROUPS: ReadonlyArray<{ kind: ResourceGroupModel['kind']; label: string }> = [
  { kind: 'custom', label: '自定义' },
  { kind: 'builtin', label: '系统预置' },
  { kind: 'plugin', label: '插件' },
  { kind: 'network', label: '网络资源' },
];

/**
 * 按来源分组：顺序 自定义 → 系统预置 → 插件 → 网络资源；组内保持输入顺序；空组不出现。
 */
export function groupResourcesBySource(items: ResourceItem[]): ResourceGroupModel[] {
  const byKind = new Map<ResourceGroupModel['kind'], ResourceItem[]>();
  for (const item of items) {
    const kind = GROUP_KIND_BY_SOURCE[item.source];
    const list = byKind.get(kind) ?? [];
    list.push(item);
    byKind.set(kind, list);
  }
  return RESOURCE_GROUPS.flatMap(({ kind, label }) => {
    const list = byKind.get(kind);
    return list ? [{ kind, label, items: list }] : [];
  });
}

// ===== 技能分类分组（技能库界面优化 2026-12-04）=====

/** 按分类分组的技能组：key 与 label 同为分类名（同名合并为一组，排序见 groupSkillsByCategory） */
export interface SkillCategoryGroup {
  key: string;
  label: string;
  items: ResourceItem[];
}

/**
 * 一个技能行的分类名。`skillCategory` trim 后非空则原样返回——不去内部空白、不改
 * 大小写（主进程侧归类键就是 trim 后的精确匹配）；缺字段 / 纯空白回落「未分类」，
 * 这是渲染层拿到不带 skillCategory 的旧数据（主进程填充失败）时的防线。
 */
export function skillCategoryOf(item: Pick<ResourceItem, 'skillCategory'>): string {
  const value = item.skillCategory?.trim();
  return value !== undefined && value !== '' ? value : SKILL_CATEGORY_UNCATEGORIZED;
}

/**
 * 技能行按分类分组：组序 = 「系统预置」置首（存在时）→ 其余按名称升序
 * （compareCategoryNames：拉丁开头在前，CJK 之间按拼音——zh-Hans 直排会把汉字
 * 脚本整体排到拉丁前，与任务书锁定的组序断言相反）→ 「未分类」置尾；组内保持
 * 输入顺序；同名（trim 后）合并为一组，key = label = 分类名——缺省分类与用户起的
 * 同名分类自然并在一起；空组不出现，空输入返回 []。
 */
export function groupSkillsByCategory(items: ResourceItem[]): SkillCategoryGroup[] {
  const byLabel = new Map<string, ResourceItem[]>();
  for (const item of items) {
    const label = skillCategoryOf(item);
    const list = byLabel.get(label) ?? [];
    list.push(item);
    byLabel.set(label, list);
  }
  const middle: string[] = [];
  let head: string | null = null;
  let tail: string | null = null;
  for (const label of byLabel.keys()) {
    if (label === SKILL_CATEGORY_BUILTIN) head = label;
    else if (label === SKILL_CATEGORY_UNCATEGORIZED) tail = label;
    else middle.push(label);
  }
  middle.sort(compareCategoryNames);
  const groups: SkillCategoryGroup[] = [];
  for (const label of [head, ...middle, tail]) {
    if (label === null) continue;
    // label 全部来自 byLabel 的键，get 必命中（G7：恒真 if 守卫清掉）
    const groupItems = byLabel.get(label)!;
    groups.push({ key: label, label, items: groupItems });
  }
  return groups;
}
