// renderer/src/components/agent/capability-panel-model.ts
//
// 能力面板纯函数模型（agent 配置界面统一计划 Task 3，规格 §3.2）：工具分组与行模型、
// 搜索、组级三态、快速填充、未识别引用、MCP / 技能候选的来源分组。
// 无 React、无 DOM、无副作用——CapabilityPanel（Task 4 / 5）只负责把模型渲染出来。
// 行为锁迁移：ROW_COMPANIONS / matchesQuery 自 ToolPickerPanel.tsx 原样平移，语义不变
// （旧组件由 Task 10 删除，在此之前两处并存）。
import type { PluginToolInfo, ResourceItem, ResourceSource, ToolCatalogEntry } from '../../ipc/types';
import type { ToolCatalogData } from '../../lib/useToolCatalog';

/**
 * 勾选列表的「合并行」：键工具在列表里代表自己 + 伴随工具，伴随工具不单列一行
 * （派发链摘出任务看板 P2）：「在看板上建任务」必带「可派发成员」——建任务时要能列出
 * 可指派的对象，两者在用户眼里是一件事。组内计数按可见行数计。
 */
export const ROW_COMPANIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ['create_task', ['list_delegation_targets']],
]);
/** 只作伴随、不单列一行的工具 */
const COMPANION_ONLY: ReadonlySet<string> = new Set([...ROW_COMPANIONS.values()].flat());

/** 一行代表的全部工具名（键工具 + 伴随工具） */
export function rowToolNames(tool: string): string[] {
  return [tool, ...(ROW_COMPANIONS.get(tool) ?? [])];
}

/** 该工具是否只作伴随（不单列一行，随宿主行勾 / 取消 / 计数） */
export function isCompanionOnly(tool: string): boolean {
  return COMPANION_ONLY.has(tool);
}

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

/** 搜索命中（不区分大小写；空串全放行） */
export function matchesQuery(query: string, fields: string[]): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((f) => f.toLowerCase().includes(needle));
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
      : group.rows.filter((row) => matchesQuery(query, [row.label, ...row.names, ...row.aliases]));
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
 * 未识别的工具引用：value.tools 里不在目录、不是伴随工具、也不是 plugin: 引用的名字
 * （历史数据 / 已下线工具）——不渲染名牌、保存时原样保留，面板只给一行提示。
 * 目录未就绪 / 加载失败（null）时无从判定 → []（不在加载态误报）。
 */
export function unrecognizedTools(value: string[], catalog: ToolCatalogData | null): string[] {
  if (!catalog) return [];
  const known = new Set(catalog.allTools);
  return value.filter((t) => !t.startsWith('plugin:') && !known.has(t) && !isCompanionOnly(t));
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
