// renderer/src/components/agent/CapabilityPanel.tsx
//
// 能力面板（agent 配置界面统一计划，规格 §3.2）：页签 + 快速填充 + 搜索 + 内容区 + 说明条。
// 分两步落地：Task 4 = 工具页签（分组目录 + 名牌 + 说明条，用户裁定 U1「B · 分组目录 + 名牌」）；
// MCP / 技能页签、只读模式、override 例外标记（markers）由 Task 5 接线——在此之前另两个页签不渲染内容。
//
// 工具页签的形态：
//   目录（role=tablist，纵向）= 内置分类（按目录 categories 顺序）+ 每个插件一条；
//     条目名 =「组名 已启用/总数」（按行计：伴随工具不单列）；
//   内容区（role=tabpanel）= 组头（三态全选框 + 分类图标 + 组名 + 计数）+ 该组名牌 + 说明条；
//   搜索态：目录首条「全部结果 N/M」+ 命中的分组；内容区按命中组渲染「分组行」（组头在上、命中名牌在下）；
//     点目录某组 = 只看该组命中；清空搜索 = 回到之前选中的组。
//
// 勾态语义不变（沿用旧 ToolPickerPanel）：内置组 = value.tools 绝对集合；插件组 = 受控 pluginChecked +
// onPluginToggle(changed, on)（changed 为精确名或 plugin:<id>/* 组模式串，denied / 授权换算归调用方）。
// 伴随工具（ROW_COMPANIONS）：宿主行代表自己 + 伴随工具，勾 / 取消 / 计数 / 搜索字段都按一行算。
//
// 滚动契约（Task 1 裁定：壳只保证行高可收缩，右栏滚动区由面板自带）：AgentFormDialog 的右栏容器没有
// overflow、高度被 Dialog 的 max-height 限死——面板根节点 flex: 0 1 628px / min-height 0（高 628 不随内容增高，
// 矮窗口里随可用高度收缩，裁定 R-P15），内层网格（目录 | 内容）的行显式 minmax(0, 1fr) 有界（隐式 auto 行会
// 长到内容高度而溢出面板，裁定 R-P16），目录与名牌区各自 min-h-0 overflow-y-auto，说明条与页脚说明行
// shrink-0 常驻；内容超高时只有所在区域内滚，不会被 Dialog body 的 overflow-hidden 裁掉。
// 名牌滚动区四周留 6px（p-1.5）：「+」徽标外凸 6px、键盘焦点环在名牌外占 4px，滚动容器会把溢出裁掉。
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, Info, Minus, Puzzle, Search, TriangleAlert } from 'lucide-react';
import { cn } from '../../lib/cn';
import type { Capabilities } from '../../lib/capability-helpers';
import { useToolCatalog, type ToolCatalogData } from '../../lib/useToolCatalog';
import type { PluginToolInfo } from '../../ipc/types';
import { Segmented, type SegmentedOption } from '../ui/Segmented';
import { CapabilityChip } from './CapabilityChip';
import { categoryIcon } from './tool-category-icons';
import {
  applyQuickFill,
  buildToolGroups,
  searchToolGroups,
  triState,
  unrecognizedTools,
  type GroupHit,
  type ToolGroupModel,
  type ToolRow,
  type TriState,
} from './capability-panel-model';

export type CapabilityPanelMode = 'edit' | 'override' | 'readonly';

/** override 模式的例外标记（调用方经 deriveOverrideMarkers 算好传入；面板只负责画） */
export interface CapabilityOverrideMarkers {
  added: ReadonlySet<string>;
  removed: ReadonlySet<string>;
}

export interface CapabilityPanelProps {
  mode: CapabilityPanelMode;
  /** 当前选中集合（edit / override / readonly 三模式均为绝对最终值） */
  value: Capabilities;
  /** 勾选变化回调，返回新的完整能力集合 */
  onChange: (next: Capabilities) => void;
  /** 工作空间上下文（MCP / 技能候选池用） */
  workspaceId?: string;
  /** 插件工具候选池（工具页签附加分组）；缺省不渲染插件分组 */
  pluginTools?: PluginToolInfo[];
  /** 插件工具勾选全名集（受控，语义归调用方：定义级 denied 反推 / 成员级授权集） */
  pluginChecked?: string[];
  /** 插件勾选变化：changed 为精确名或 plugin:<id>/* 组模式串 */
  onPluginToggle?: (changed: string, on: boolean) => void;
  /** 快速填充行（新建与编辑传 true） */
  quickFill?: boolean;
  /** override 模式的例外标记 */
  markers?: CapabilityOverrideMarkers;
}

type Tab = 'tools' | 'mcp' | 'skill';

const TAB_LABELS: Record<Tab, string> = { tools: '工具', mcp: 'MCP', skill: '技能' };

/** 搜索态目录首条「全部结果」的伪键：真实分组键是分类名或 plugin:<id>，不会撞上 */
const ALL_RESULTS_KEY = '__all_results__';
const ALL_RESULTS_LABEL = '全部结果';

/** 协作机制工具不进勾选列表（派发链摘出任务看板 P2 §5.3）——页脚说明行文案逐字 */
const FOOTNOTE = '派发、追问、交回结果、提问、报告失败由平台按角色自动提供，无需配置。';

/** 说明条伴随行的说明（规格 §3.2.2 文案）：按宿主工具名取，没有说明的宿主只列伴随工具 */
const COMPANION_NOTES: Readonly<Record<string, string>> = {
  create_task: '——建任务时要能列出可指派的对象',
};

/**
 * 键盘焦点环（裁定 R-P9，同 CapabilityChip）：组头的原生 checkbox 视觉隐藏，焦点落在它里面时
 * （has-[:focus-visible]）把环画在整块可点区域上。Tailwind 3.4 的 outline 只给 outline-style，宽度另给 outline-2。
 */
const FOCUS_RING_CLASSES =
  'has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-focus has-[:focus-visible]:outline-offset-2';

/** 目录条目：group = null 即搜索态首条「全部结果」 */
interface DirectoryEntry {
  key: string;
  label: string;
  group: ToolGroupModel | null;
  checked: number;
  total: number;
}

/** 行的勾选态：内置行 = 该行全部工具名（宿主 + 伴随）都在 value 里；插件行 = 全名在 pluginChecked 里 */
function isRowChecked(
  group: ToolGroupModel,
  row: ToolRow,
  selected: ReadonlySet<string>,
  pluginChecked: ReadonlySet<string>,
): boolean {
  return group.kind === 'builtin' ? row.names.every((name) => selected.has(name)) : pluginChecked.has(row.key);
}

/** 组的已启用行数（按行计：伴随工具不单列） */
function checkedRowCount(
  group: ToolGroupModel,
  selected: ReadonlySet<string>,
  pluginChecked: ReadonlySet<string>,
): number {
  return group.rows.filter((row) => isRowChecked(group, row, selected, pluginChecked)).length;
}

/** 初始选中的分组（裁定 R10）：第一个有已启用工具的分组；都没有则第一组；没有分组 → null */
function initialGroup(
  groups: ToolGroupModel[],
  selected: ReadonlySet<string>,
  pluginChecked: ReadonlySet<string>,
): ToolGroupModel | null {
  return groups.find((g) => checkedRowCount(g, selected, pluginChecked) > 0) ?? groups[0] ?? null;
}

/** 组头三态框的可访问名（沿用旧面板，MemberEditDialog.test.tsx 的查询不破） */
function groupHeadLabel(group: ToolGroupModel): string {
  return group.kind === 'plugin' ? `启用插件 ${group.label} 全部工具` : `启用 ${group.label} 全类工具`;
}

/** 名牌内 checkbox 的可访问名（沿用旧面板）：内置 = 中文名（英文名）；插件 = 启用 全名 */
function rowInputLabel(group: ToolGroupModel, row: ToolRow): string {
  return group.kind === 'plugin' ? `启用 ${row.key}` : `${row.label}（${row.key}）`;
}

/**
 * 名牌的悬停文案（裁定 R-P8）：只拼「中文名（英文名）· 伴随：…」这一段，风险与例外标记说明由
 * CapabilityChip 自己追加——这里不要重复写。无伴随的行返回 undefined（缺省 = inputLabel）。
 */
function rowTitle(group: ToolGroupModel, row: ToolRow, catalog: ToolCatalogData | null): string | undefined {
  if (group.kind !== 'builtin') return `${row.label}（${row.key}）`;
  const companions = row.names.slice(1);
  if (companions.length === 0) return undefined;
  const listed = companions.map((name) => `${catalog?.displayName(name) ?? name}（${name}）`).join('、');
  return `${row.label}（${row.key}） · 伴随：${listed}`;
}

/** 分组图标：内置 = 分类名 → lucide 映射，查不到回退目录自带的 emoji（数据字段）；插件 = Puzzle */
function GroupIcon({ group }: { group: ToolGroupModel }): JSX.Element {
  const className = 'shrink-0 text-tertiary';
  if (group.kind === 'plugin') return <Puzzle size={14} strokeWidth={1.75} aria-hidden className={className} />;
  const Icon = categoryIcon(group.label);
  if (Icon) return <Icon size={14} strokeWidth={1.75} aria-hidden className={className} />;
  return (
    <span aria-hidden className="shrink-0 text-xs leading-none">
      {group.emoji}
    </span>
  );
}

interface GroupHeadProps {
  icon: ReactNode;
  label: string;
  checkboxLabel: string;
  state: TriState;
  onToggle: (next: boolean) => void;
  /** 计数文案：单组头 =「N 个工具 · 已启用 M」；搜索态分组行 =「已启用/总数」 */
  count: string;
}

/**
 * 组头（内容区头与搜索态「分组行」共用，高 28）：三态全选框 + 图标 + 组名 + 计数。
 * 全选框 = <label> 包原生 checkbox（同 CapabilityChip 的做法）：原生 checkbox 只做视觉隐藏、留在无障碍树里，
 * 勾选框盒子与焦点环由 label 上的视觉节点承担。
 */
function GroupHead({ icon, label, checkboxLabel, state, onToggle, count }: GroupHeadProps): JSX.Element {
  return (
    <div className="flex h-7 shrink-0 items-center gap-1.5">
      <label className={cn('relative flex shrink-0 cursor-pointer select-none items-center', FOCUS_RING_CLASSES)}>
        <input
          type="checkbox"
          aria-label={checkboxLabel}
          checked={state === 'all'}
          ref={(el) => {
            if (el) el.indeterminate = state === 'some';
          }}
          onChange={(e) => onToggle(e.target.checked)}
          className="pointer-events-none absolute h-px w-px opacity-0"
        />
        <span
          aria-hidden
          className={cn(
            'flex h-3.5 w-3.5 items-center justify-center rounded-[3px] border',
            state === 'none' ? 'border-strong' : 'border-accent-500 bg-accent-500 text-inverse',
          )}
        >
          {state === 'all' && <Check size={10} strokeWidth={2.5} />}
          {state === 'some' && <Minus size={10} strokeWidth={2.5} />}
        </span>
      </label>
      {icon}
      <span className="text-[13px] font-medium text-primary">{label}</span>
      <span className="text-[11.5px] text-tertiary">{count}</span>
    </div>
  );
}

/** 说明条（内容区底部常驻）：分类图标 + 中文名 + 英文名（等宽右对齐）+ 说明 + 风险行 + 伴随行 */
function DescriptionStrip({
  group,
  row,
  catalog,
}: {
  group: ToolGroupModel;
  row: ToolRow;
  catalog: ToolCatalogData | null;
}): JSX.Element {
  const companions = group.kind === 'builtin' ? row.names.slice(1) : [];
  return (
    <div
      data-testid="capability-strip"
      className="shrink-0 rounded-md border border-subtle bg-surface-1 px-2.5 py-2"
    >
      <div className="flex items-center gap-1.5 text-[12.5px] text-primary">
        <GroupIcon group={group} />
        <b className="font-medium">{row.label}</b>
        <code className="ml-auto font-mono text-[11px] text-tertiary">{row.key}</code>
      </div>
      {row.description && <p className="mt-1 text-xs leading-[1.55] text-secondary">{row.description}</p>}
      {row.riskNote && (
        <div className="mt-1 flex items-center gap-1 text-[11.5px] text-status-warning">
          <TriangleAlert size={12} strokeWidth={1.75} aria-hidden className="shrink-0" />
          风险：{row.riskNote}
        </div>
      )}
      {companions.length > 0 && (
        <div className="mt-1 text-[11.5px] text-tertiary">
          伴随：{companions.map((name) => `${catalog?.displayName(name) ?? name}（${name}）`).join('、')}
          {COMPANION_NOTES[row.key] ?? ''}
        </div>
      )}
    </div>
  );
}

/** 快速填充名牌：虚线边 = 未命中，实线强调 = 命中当前勾选（预览 .chip.fill / .chip.fill.on） */
function QuickFillButton({
  label,
  pressed,
  disabled,
  onClick,
}: {
  label: string;
  pressed: boolean;
  disabled: boolean;
  onClick: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'h-6 rounded border border-strong px-2 text-xs text-accent-600 dark:text-accent-300 disabled:cursor-default disabled:opacity-50',
        pressed ? 'border-solid' : 'border-dashed',
      )}
    >
      {label}
    </button>
  );
}

export function CapabilityPanel(props: CapabilityPanelProps): JSX.Element {
  const { mode, value, onChange, pluginTools, pluginChecked, onPluginToggle, quickFill } = props;
  // props.markers（override 例外标记）与 props.workspaceId（MCP / 技能候选池）由 Task 5 消费
  const { data: catalog, error: catalogError } = useToolCatalog();
  const baseId = useId();

  const [tab, setTab] = useState<Tab>('tools');
  const [query, setQuery] = useState('');
  /** 用户点选的分组（弹窗生命周期内记住）；null = 尚未点选，取初始选中 */
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  /** 搜索态点选的目录条目；null =「全部结果」 */
  const [searchSel, setSearchSel] = useState<string | null>(null);
  /** 说明条当前聚焦的名牌行键；null = 取默认（第一个已启用行，再退第一行） */
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selectedSet = useMemo(() => new Set(value.tools), [value.tools]);
  const pluginCheckedSet = useMemo(() => new Set(pluginChecked ?? []), [pluginChecked]);
  // 目录未就绪 / 失败时没有内置组，但插件分组不依赖目录、照常可建（裁定 R-P14）
  const groups = useMemo(() => buildToolGroups(catalog, pluginTools), [catalog, pluginTools]);
  const searching = query.trim().length > 0;
  const hits = useMemo(() => searchToolGroups(groups, query), [groups, query]);

  // 初始选中的分组在目录就绪（或已失败）时定格：此后 value 变化不再改写用户正在看的分组；
  // 用户已点选的组保留，点选的组消失（如插件候选池变化）时回到初始选中
  const catalogSettled = catalog !== null || catalogError !== null;
  useEffect(() => {
    if (!catalogSettled) return;
    setSelectedKey((prev) =>
      prev !== null && groups.some((g) => g.key === prev) ? prev : initialGroup(groups, selectedSet, pluginCheckedSet)?.key ?? null,
    );
  }, [catalogSettled, groups, selectedSet, pluginCheckedSet]);

  /** 非搜索态选中的分组：用户点选的组在场则用它，否则初始选中 */
  const selectedGroup: ToolGroupModel | null =
    (selectedKey !== null ? groups.find((g) => g.key === selectedKey) : undefined) ??
    initialGroup(groups, selectedSet, pluginCheckedSet);
  /** 搜索态实际选中的目录条目：点选的组已不在命中里（目录 / 候选池变化）时回到「全部结果」 */
  const activeSearchKey: string =
    searchSel !== null && hits.some((h) => h.group.key === searchSel) ? searchSel : ALL_RESULTS_KEY;
  const activeKey: string | null = searching ? activeSearchKey : (selectedGroup?.key ?? null);

  const directoryEntries = useMemo<DirectoryEntry[]>(() => {
    const entry = (group: ToolGroupModel): DirectoryEntry => ({
      key: group.key,
      label: group.label,
      group,
      checked: checkedRowCount(group, selectedSet, pluginCheckedSet),
      total: group.rows.length,
    });
    if (!searching) return groups.map(entry);
    const hitEntries = hits.map((h) => entry(h.group));
    return [
      {
        key: ALL_RESULTS_KEY,
        label: ALL_RESULTS_LABEL,
        group: null,
        checked: hitEntries.reduce((sum, e) => sum + e.checked, 0),
        total: hitEntries.reduce((sum, e) => sum + e.total, 0),
      },
      ...hitEntries,
    ];
  }, [groups, hits, searching, selectedSet, pluginCheckedSet]);

  /** 内容区当前列出的「组 + 行」：非搜索态 = 选中组的全部行；搜索态 = 全部命中或某组的命中 */
  const sections: GroupHit[] = searching
    ? activeSearchKey === ALL_RESULTS_KEY
      ? hits
      : hits.filter((h) => h.group.key === activeSearchKey)
    : selectedGroup
      ? [{ group: selectedGroup, rows: selectedGroup.rows }]
      : [];

  // 说明条显示「当前聚焦的名牌」：悬停 / 聚焦过的行（仍在列出）优先，否则本组第一个已启用行，再退第一行
  const flatRows = sections.flatMap((section) => section.rows.map((row) => ({ group: section.group, row })));
  const stripRow =
    (focusedKey !== null ? flatRows.find((x) => x.row.key === focusedKey) : undefined) ??
    flatRows.find((x) => isRowChecked(x.group, x.row, selectedSet, pluginCheckedSet)) ??
    flatRows[0];

  // 快速填充只作用于目录内的内置工具：命中判据 = 当前勾选里的目录内内置工具与该档集合相等
  const catalogNames = useMemo(() => new Set(catalog?.allTools ?? []), [catalog]);
  const builtinSelected = useMemo(
    () => new Set(value.tools.filter((t) => catalogNames.has(t))),
    [value.tools, catalogNames],
  );
  const matchesPreset = (preset: readonly string[]): boolean =>
    catalog !== null && builtinSelected.size === preset.length && preset.every((t) => builtinSelected.has(t));
  // 目录未就绪 / 失败时无从分辨哪些是内置工具：保留项 = 全部（不丢已有 value），所以「清空」此时是空操作
  const fill = (preset: string[]): void => {
    onChange({ ...value, tools: applyQuickFill(value.tools, preset, catalog?.allTools ?? []) });
  };

  // 页签计数（口径沿用旧 CapabilityTabs）：plugin: 前缀 ref 归插件分组，不计入内置侧
  const tabCounts: Record<Tab, number> = {
    tools: value.tools.filter((t) => !t.startsWith('plugin:')).length + (pluginChecked?.length ?? 0),
    mcp: value.mcps.length,
    skill: value.skills.length,
  };
  const tabOptions: readonly SegmentedOption<Tab>[] = (['tools', 'mcp', 'skill'] as const).map((t) => ({
    value: t,
    label: (
      <>
        {TAB_LABELS[t]}{' '}
        <b className="text-[11.5px] font-normal text-tertiary">{tabCounts[t]}</b>
      </>
    ),
  }));

  const unrecognized = useMemo(() => unrecognizedTools(value.tools, catalog), [value.tools, catalog]);
  const activeTabIndex = directoryEntries.findIndex((entry) => entry.key === activeKey);

  function changeTab(next: Tab): void {
    setTab(next);
    setFocusedKey(null);
  }

  /** 点目录条目：搜索态记在 searchSel（不动之前选中的组，清空搜索要回去），非搜索态改写选中组 */
  function selectEntry(key: string): void {
    setFocusedKey(null);
    if (searching) setSearchSel(key === ALL_RESULTS_KEY ? null : key);
    else setSelectedKey(key);
  }

  function toggleRow(group: ToolGroupModel, row: ToolRow, next: boolean): void {
    if (group.kind === 'plugin') {
      onPluginToggle?.(row.key, next);
      return;
    }
    const names = row.names;
    const tools = next
      ? [...value.tools, ...names.filter((t) => !value.tools.includes(t))]
      : value.tools.filter((t) => !names.includes(t));
    onChange({ ...value, tools });
  }

  function toggleGroup(group: ToolGroupModel, next: boolean): void {
    if (group.kind === 'plugin') {
      onPluginToggle?.(`plugin:${group.pluginId}/*`, next);
      return;
    }
    const names = group.rows.flatMap((r) => r.names);
    const tools = next ? [...new Set([...value.tools, ...names])] : value.tools.filter((t) => !names.includes(t));
    onChange({ ...value, tools });
  }

  /** 目录键盘导航（WAI-ARIA tabs 自动激活）：↓ → 下一组，↑ ← 上一组；首尾不循环 */
  function onDirectoryKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    const delta =
      e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
    if (delta === 0) return;
    e.preventDefault();
    const idx = directoryEntries.findIndex((entry) => entry.key === activeKey);
    const next = directoryEntries[idx + delta];
    if (!next) return;
    selectEntry(next.key);
    tabRefs.current[idx + delta]?.focus();
  }

  const renderChips = (section: GroupHit): ReactNode =>
    section.rows.map((row) => (
      // 包裹层必须是生成盒子的元素：说明条的 pointerenter / focus 挂在它上面，而 display: contents
      // 不生成盒子、不是可靠的悬停目标。它是名牌区的 flex 项、唯一子节点是名牌，所以几何与名牌
      // 本身完全一致（不经行盒，不会被基线对齐 / strut 撑高）
      <span
        key={row.key}
        className="flex"
        onPointerEnter={() => setFocusedKey(row.key)}
        onFocus={() => setFocusedKey(row.key)}
      >
        <CapabilityChip
          label={row.label}
          inputLabel={rowInputLabel(section.group, row)}
          checked={isRowChecked(section.group, row, selectedSet, pluginCheckedSet)}
          onChange={(next) => toggleRow(section.group, row, next)}
          riskNote={row.riskNote}
          title={rowTitle(section.group, row, catalog)}
        />
      </span>
    ));

  const renderHead = (group: ToolGroupModel, count: string): ReactNode => (
    <GroupHead
      icon={<GroupIcon group={group} />}
      label={group.label}
      checkboxLabel={groupHeadLabel(group)}
      state={triState(checkedRowCount(group, selectedSet, pluginCheckedSet), group.rows.length)}
      onToggle={(next) => toggleGroup(group, next)}
      count={count}
    />
  );

  return (
    <div
      data-testid="capability-panel"
      className="flex min-h-0 shrink grow-0 basis-[628px] flex-col gap-2.5 rounded-lg border border-subtle bg-canvas p-3"
    >
      <div className="flex shrink-0 items-center">
        <Segmented aria-label="能力类型" options={tabOptions} value={tab} onChange={changeTab} />
      </div>

      {quickFill && mode !== 'readonly' && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <span className="mr-0.5 text-xs text-tertiary">快速填充</span>
          <QuickFillButton
            label={catalog ? `标准 · ${catalog.safeMinimum.length} 个` : '标准'}
            pressed={matchesPreset(catalog?.safeMinimum ?? [])}
            disabled={!catalog}
            onClick={() => {
              if (catalog) fill(catalog.safeMinimum);
            }}
          />
          <QuickFillButton
            label={catalog ? `全部 · ${catalog.allTools.length} 个` : '全部'}
            pressed={matchesPreset(catalog?.allTools ?? [])}
            disabled={!catalog}
            onClick={() => {
              if (catalog) fill(catalog.allTools);
            }}
          />
          <QuickFillButton label="清空" pressed={matchesPreset([])} disabled={false} onClick={() => fill([])} />
        </div>
      )}

      {tab === 'tools' && (
        <>
          <div className="flex h-[30px] shrink-0 items-center gap-1.5 rounded-md border border-subtle bg-surface-2 px-2">
            <Search size={16} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
            <input
              type="search"
              aria-label="搜索工具"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                // 关键字变了就是新的结果集：回到「全部结果」
                setSearchSel(null);
              }}
              placeholder="搜索工具（中文名 / 英文名）…"
              className="w-full bg-transparent text-xs text-primary placeholder:text-tertiary focus:outline-none"
            />
          </div>

          <div className="grid min-h-0 flex-1 grid-cols-[148px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-3">
            <div className="flex min-h-0 flex-col">
              {/* 负外边距 + 等量内边距把滚动口向外扩 4px：目录项的全局焦点环（2px + 偏移 2px）不被滚动容器裁掉 */}
              <div
                role="tablist"
                aria-label="工具分组"
                aria-orientation="vertical"
                onKeyDown={onDirectoryKeyDown}
                className="-my-1 -ml-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto border-r border-subtle py-1 pl-1 pr-2"
              >
                {directoryEntries.map((entry, i) => {
                  const selected = entry.key === activeKey;
                  return (
                    <button
                      key={entry.key}
                      ref={(el) => {
                        tabRefs.current[i] = el;
                      }}
                      id={`${baseId}-tab-${i}`}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      tabIndex={selected ? 0 : -1}
                      title={entry.label}
                      onClick={() => selectEntry(entry.key)}
                      className={cn(
                        'flex h-7 w-full shrink-0 items-center gap-1.5 rounded-md px-2 text-left text-xs whitespace-nowrap',
                        selected
                          ? 'bg-surface-active text-accent-600 dark:text-accent-300'
                          : entry.group === null
                            ? 'text-accent-600 dark:text-accent-300'
                            : 'text-secondary hover:text-primary',
                      )}
                    >
                      {entry.group ? (
                        <GroupIcon group={entry.group} />
                      ) : (
                        <Search size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
                      )}
                      <span className="min-w-0 truncate">{entry.label}</span>
                      {entry.group?.kind === 'plugin' && (
                        <b
                          aria-hidden
                          className="shrink-0 rounded border border-accent-300 px-[5px] text-[10px] font-medium leading-[14px]"
                        >
                          插件
                        </b>
                      )}
                      {/* 显式空格：真实浏览器里 <b> 是 inline，可访问名不会自动补空白 */}
                      <b className="ml-auto shrink-0 text-[11px] font-normal tabular-nums text-tertiary">
                        {' '}
                        {entry.checked}/{entry.total}
                      </b>
                    </button>
                  );
                })}
              </div>
              {unrecognized.length > 0 && (
                <p
                  data-testid="unrecognized-tools"
                  title={`未识别的工具引用：${unrecognized.join('、')}`}
                  className="shrink-0 px-1 pt-1.5 text-[11.5px] leading-4 text-tertiary"
                >
                  另有 {unrecognized.length} 个未识别的工具引用（保存时保留原样）
                </p>
              )}
            </div>

            <div
              role="tabpanel"
              aria-labelledby={activeTabIndex >= 0 ? `${baseId}-tab-${activeTabIndex}` : undefined}
              className="flex min-h-0 flex-col gap-2.5"
            >
              {catalogError !== null && (
                <p className="shrink-0 text-xs text-status-error">{`工具目录加载失败：${catalogError}`}</p>
              )}
              {catalogError === null && catalog === null && (
                <p className="shrink-0 text-xs text-tertiary">工具目录加载中…</p>
              )}

              {searching ? (
                sections.length === 0 ? (
                  <p className="shrink-0 px-1.5 py-2 text-xs text-tertiary">无匹配工具</p>
                ) : (
                  <>
                    <div className="min-h-0 overflow-y-auto">
                      <div className="flex flex-col gap-3 p-1.5">
                        {sections.map((section) => (
                          <div key={section.group.key} className="flex flex-col gap-1.5">
                            {renderHead(
                              section.group,
                              `${checkedRowCount(section.group, selectedSet, pluginCheckedSet)}/${section.group.rows.length}`,
                            )}
                            <div className="flex flex-wrap gap-1.5">{renderChips(section)}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                    {stripRow && <DescriptionStrip group={stripRow.group} row={stripRow.row} catalog={catalog} />}
                  </>
                )
              ) : selectedGroup ? (
                <>
                  {renderHead(
                    selectedGroup,
                    `${selectedGroup.rows.length} 个工具 · 已启用 ${checkedRowCount(selectedGroup, selectedSet, pluginCheckedSet)}`,
                  )}
                  <div className="min-h-0 overflow-y-auto">
                    <div className="flex flex-wrap gap-1.5 p-1.5">
                      {renderChips({ group: selectedGroup, rows: selectedGroup.rows })}
                    </div>
                  </div>
                  {stripRow && <DescriptionStrip group={stripRow.group} row={stripRow.row} catalog={catalog} />}
                </>
              ) : null}
            </div>
          </div>
        </>
      )}

      <p className="flex shrink-0 items-start gap-1.5 text-[11.5px] leading-4 text-tertiary">
        <Info size={12} strokeWidth={1.75} aria-hidden className="mt-px shrink-0" />
        {FOOTNOTE}
      </p>
    </div>
  );
}
