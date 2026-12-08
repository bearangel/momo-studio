// renderer/src/components/agent/CapabilityPanel.tsx
//
// 能力面板（agent 配置界面统一计划，规格 §3.2）：页签 + 快速填充 + 搜索 + 内容区 + 说明条。
// 三个页签、三种模式：
//   - 工具页签（Task 4，用户裁定 U1「B · 分组目录 + 名牌」）= 目录 + 内容区 + 说明条；
//   - MCP / 技能页签（Task 5，设计者裁定 R1）= 条目少，不设目录——内容区直接列「来源分组行」+ 说明条；
//   - edit = 勾选 + 快速填充（调用方传 quickFill 时）；override = 勾选 + 例外标记 + 图例；
//     readonly = 只列已启用、不带勾选框。
//
// 文件内的分工：CapabilityPanel 只做编排（页签头 / 快速填充 / 搜索框 / 图例 / 页脚说明行，并持有切页签
// 也要记住的状态）；页签主体在 ToolsTab / ResourceTab；两者共用的展示件在中间（GroupHead / GroupRow /
// ChipSlot / Strip …）。导出面只有 CapabilityPanel 与三个类型。
//
// 工具页签的形态：
//   目录（role=tablist，纵向）= 内置分类（按目录 categories 顺序）+ 每个插件一条；
//     条目名 =「组名 已启用/总数」（按行计：伴随工具不单列）；
//   内容区（role=tabpanel）= 组头（三态全选框 + 分类图标 + 组名 + 计数）+ 该组名牌 + 说明条；
//   搜索态：目录首条「全部结果 N/M」+ 命中的分组；内容区按命中组渲染「分组行」（组头在上、命中名牌在下）；
//     点目录某组 = 只看该组命中；清空搜索 = 回到之前选中的组。
//
// MCP / 技能页签的形态（规格 §3.2.3；技能分组依据自 2026-12-04 起为分类，规格 2026-12-04 §6.4 / C9）：
//   候选池 = ipc.resource.list({ type, workspaceId }) 过滤 installed && !pluginDisabled；两类候选在挂载时
//     都拉好（与旧 CapabilityTabs 一致——切到页签时列表已就绪）。拉取失败 → 行内一行错误（不重试、不阻塞；
//     错误 ≠ 空态）；加载中内容区留空（不拿空态文案顶替）。
//   分组行（与工具页签搜索态同一个组件）= 组头（三态全选框 + 图标 + 中文组名 +「已启用/总数」）+ 名牌在下；
//     MCP 按来源分组：顺序 自定义 → 系统预置 → 插件 → 网络资源（marketplace / smithery / hub 合并，裁定 R-P11）、
//     图标按来源；技能按分类分组（在 agent 中一次过选择某个分类下所有技能）：组序 系统预置 → 其余按名称 →
//     未分类、组头图标统一文件夹（不按来源区分），勾整组 = 当下这批 slug 一次性并入 / 移出（无按分类绑定）；
//     名牌 = name、title =「名称（slug）」；组头计数与全选按整组算，搜索只决定哪些名牌露出。
//   搜索：按 name / slug 过滤（技能组：分类名命中 = 整组露出，与工具页签「组名命中 = 整组」同规则），
//     命中为空的组整组隐藏；无命中 →「无匹配 MCP / 技能」，只读下一个都没启用 →
//     「未启用任何 MCP / 技能」——空态文案按页签区分，不借用工具页签的措辞（裁定 R-P19）；
//     已选 slug 有值但都不在候选池时另给「未在候选中找到（N 个引用）」（修复波 N2）。
//   说明条 = 名称 · slug · description · 脚注（MCP =「来源：X」；技能 =「分类：X · 来源：Y」，Y 取 sourceLabel）；
//     图标 MCP = 来源图标、技能 = 技能类型图标 Package（已批准预览第 2 节；文件夹只出现在组头）。
//
// 勾态语义不变（沿用旧 ToolPickerPanel）：内置组 = value.tools 绝对集合；插件组 = 受控 pluginChecked +
// onPluginToggle(changed, on)（changed 为精确名或 plugin:<id>/* 组模式串，denied / 授权换算归调用方）；
// MCP / 技能 = value.mcps / value.skills 绝对集合（沿用旧 CapabilityTabs 的 toggleItem）。
// 伴随工具（ROW_COMPANIONS）：宿主行代表自己 + 伴随工具，勾 / 取消 / 计数 / 搜索字段都按一行算。
//
// 滚动契约（Task 1 裁定：壳只保证行高可收缩，右栏滚动区由面板自带）：AgentFormDialog 的右栏容器没有
// overflow、高度被 Dialog 的 max-height 限死——面板根节点 flex: 1 1 628px / min-height 0：基准高 628，
// 两栏网格的行高更高时随行高生长（grow——2026-12-03 用户反馈：grow-0 让面板停在 628，左栏被长描述撑高后
// 两栏底边不齐，实测差 115px），矮窗口里随可用高度收缩（裁定 R-P15）。工具页签的内层网格（目录 | 内容）另把行显式写成 minmax(0, 1fr)
// （裁定 R-P16）——这是冗余保险：两个网格项都带 min-h-0 时，隐式 auto 行在 Chromium 里同样被钳在容器高度
// （2026-12-03 真机探针实测，两种写法读数相同）；显式写上是为了日后哪个网格项丢了 min-h-0 时，行不会按
// 内容撑高、溢出被 Dialog body 的 overflow-hidden 裁掉。两个滚动区不同款：目录 min-h-0 flex-1 overflow-y-auto
// ——没有 max-h-max，填满列高让分隔线通到列底；名牌区 min-h-10 max-h-max flex-1 overflow-y-auto（min-h-10 =
// 40px = 名牌 28 + 上下内边距 6 + 6：放不下时保底一行名牌可见——名牌是可操作的主内容，不让给说明〔2026-12-08
// 修订一；修复前名牌区就被不收缩的说明条压塌到 0〕；max-h-max + flex-1：放得下时高度贴内容、说明条紧随其后
// 不被推离，放不下时让位；只读态组内 0 启用的提示行〔高 32px〕仍 min-h-0，保「放得下时逐像素不变」）。
// 说明条与页脚说明行常驻，但说明条也是可收缩的纵向 flex 容器（flex min-h-0 flex-col）——比可用高度还高时收进
// 可用高度、只有说明正文内滚（标题 / 风险 / 附加行 shrink-0；不整条内滚是保住「⚠ 风险」行常驻），不再溢出压住
// 页脚；说明正文 key = slug，换名牌即重挂、滚动位置不带到下一条说明。（2026-12-08 修复：bash 说明加长后在常见
// 窗口尺寸暴露。真 Chromium 最小复现九情形 + 面板 760/420 两档探针量定，「放得下时逐像素不变」由随后的真机
// 验收复核。）MCP / 技能页签没有网格：内容区（role=tabpanel）自己 min-h-0 flex-1，名牌区同样内滚（同为
// min-h-10 max-h-max flex-1）——切页签时面板高度不变。
// 名牌滚动区四周留 6px（p-1.5）：「+」徽标外凸 6px、键盘焦点环在名牌外占 4px，滚动容器会把溢出裁掉。
// 说明条的悬停目标：名牌外包一层 <span class="flex">（ChipSlot），悬停 / 聚焦监听挂在生成盒子的元素上
// （Task 4 修复轮的写法，回归锁在案）。注意这是稳健性约定、不是缺陷修复：真机探针实测 display: contents
// 的包裹层在 Chromium 里同样收得到 pointerenter。它是名牌区的 flex 项、唯一子节点是名牌，几何与名牌一致。
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  Check,
  ExternalLink,
  Folder,
  Info,
  Minus,
  Package,
  Puzzle,
  Search,
  TriangleAlert,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { ipc } from '../../ipc/client';
import { cn } from '../../lib/cn';
import type { Capabilities } from '../../lib/capability-helpers';
import { errorMessage } from '../../lib/error-message';
import { sourceLabel } from '../../lib/resource-helpers';
import { useToolCatalog, type ToolCatalogData } from '../../lib/useToolCatalog';
import type { PluginToolInfo, ResourceItem } from '../../ipc/types';
import { Segmented, type SegmentedOption } from '../ui/Segmented';
import { CapabilityChip, FOCUS_RING_CLASSES } from './CapabilityChip';
import { categoryIcon } from './tool-category-icons';
import {
  applyQuickFill,
  buildToolGroups,
  groupResourcesBySource,
  groupSkillsByCategory,
  matchesQuery,
  searchToolGroups,
  triState,
  unrecognizedTools,
  type GroupHit,
  type ResourceGroupModel,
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
  /** 快速填充行（新建与编辑传 true；只在 edit 模式出现） */
  quickFill?: boolean;
  /** override 模式的例外标记（其它模式忽略） */
  markers?: CapabilityOverrideMarkers;
}

type Tab = 'tools' | 'mcp' | 'skill';
type ResourceKind = 'mcp' | 'skill';

const TAB_LABELS: Record<Tab, string> = { tools: '工具', mcp: 'MCP', skill: '技能' };

/** 搜索框的可访问名 / 占位（查询锚点：「搜索工具」/「搜索 MCP」/「搜索技能」） */
const SEARCH_LABELS: Record<Tab, string> = { tools: '搜索工具', mcp: '搜索 MCP', skill: '搜索技能' };
const SEARCH_PLACEHOLDERS: Record<Tab, string> = {
  tools: '搜索工具（中文名 / 英文名）…',
  mcp: '搜索 MCP…',
  skill: '搜索技能…',
};

/** 搜索态目录首条「全部结果」的伪键：真实分组键是分类名或 plugin:<id>，不会撞上 */
const ALL_RESULTS_KEY = '__all_results__';
const ALL_RESULTS_LABEL = '全部结果';

/** 协作机制工具不进勾选列表（派发链摘出任务看板 P2 §5.3）——页脚说明行文案逐字 */
const FOOTNOTE = '派发、追问、交回结果、提问、报告失败由平台按角色自动提供，无需配置。';

/**
 * 空态文案按页签区分（裁定 R-P19）：搜索无命中 / 只读模式下一个都没启用。
 * 工具页签的两句是计划「文案（逐字）」；MCP / 技能页签把「工具」换成页签名，不借用工具页签的措辞。
 * （候选本来就没有的页签空态文案另见 RESOURCE_TABS.empty。）
 */
const TAB_EMPTY_COPY: Record<Tab, { noMatch: string; noneEnabled: string }> = {
  tools: { noMatch: '无匹配工具', noneEnabled: '未启用任何工具' },
  mcp: { noMatch: '无匹配 MCP', noneEnabled: '未启用任何 MCP' },
  skill: { noMatch: '无匹配技能', noneEnabled: '未启用任何技能' },
};

/** override 模式的图例行（规格 §3.5，文案逐字） */
const OVERRIDE_LEGEND_TEXT =
  '无标记 = 跟随默认（定义 + 工作空间）；虚线 = 默认启用但已在此移除；右上 + = 本成员追加';

/** 说明条伴随行的说明（规格 §3.2.2 文案）：按宿主工具名取，没有说明的宿主只列伴随工具 */
const COMPANION_NOTES: Readonly<Record<string, string>> = {
  create_task: '——建任务时要能列出可指派的对象',
};

/**
 * MCP / 技能页签的页签级常量：落在 Capabilities 的哪一桶、组头全选框与错误行里的措辞、空态文案（逐字）。
 * 中文与拉丁缩写之间的空格按各短语写死（「全部 MCP」/「全部技能」），不要靠拼接收尾。
 */
interface ResourceTabSpec {
  bucket: 'mcps' | 'skills';
  /** 组头全选框可访问名的尾段：「启用 {组名} {all}」 */
  all: string;
  /** 候选拉取失败行的前缀，后面接「：{错误信息}」 */
  loadFailure: string;
  empty: string;
}

const RESOURCE_TABS: Record<ResourceKind, ResourceTabSpec> = {
  mcp: {
    bucket: 'mcps',
    all: '全部 MCP',
    loadFailure: 'MCP 候选加载失败',
    empty: '尚未注册任何 MCP（去 Marketplace → + 添加 MCP）',
  },
  skill: { bucket: 'skills', all: '全部技能', loadFailure: '技能候选加载失败', empty: '尚未安装任何技能' },
};

/**
 * 例外标记（R-P10：只在 override 模式画）。rowKey = 内置工具名 / 插件工具全名 / MCP slug / 技能 slug，
 * 与 deriveOverrideMarkers 返回的键同域；调用方传入的 markers 已经过模式过滤（见 CapabilityPanel）。
 */
function markerOf(markers: CapabilityOverrideMarkers | undefined, rowKey: string): 'added' | 'removed' | undefined {
  if (markers?.added.has(rowKey)) return 'added';
  if (markers?.removed.has(rowKey)) return 'removed';
  return undefined;
}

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

/** MCP / 技能名牌的可访问名与悬停文案：「名称（slug）」（预览 title 同款） */
function resourceLabel(item: ResourceItem): string {
  return `${item.name}（${item.slug}）`;
}

/**
 * MCP / 技能页签的空态文案：搜索无命中 → 本页签的「无匹配 …」；候选本来就没有 → 页签空态；
 * 否则是只读模式一个都没启用 → 本页签的「未启用任何 …」（按页签区分，裁定 R-P19）。
 */
function resolveEmptyText(kind: ResourceKind, candidateCount: number, searching: boolean): string {
  if (searching) return TAB_EMPTY_COPY[kind].noMatch;
  return candidateCount === 0 ? RESOURCE_TABS[kind].empty : TAB_EMPTY_COPY[kind].noneEnabled;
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

/** 来源组图标（规格 §3.2.3）：自定义 Wrench / 系统预置 Package / 插件 Puzzle / 网络资源 ExternalLink */
const RESOURCE_GROUP_ICONS: Record<ResourceGroupModel['kind'], LucideIcon> = {
  custom: Wrench,
  builtin: Package,
  plugin: Puzzle,
  network: ExternalLink,
};

function ResourceIcon({ kind }: { kind: ResourceGroupModel['kind'] }): JSX.Element {
  const Icon = RESOURCE_GROUP_ICONS[kind];
  return <Icon size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />;
}

/**
 * MCP / 技能页签的图标按组分两处选：来源组（MCP）= 来源图标；分类组（技能）的**组头** = 统一文件夹
 * （C9：14px、三级文字色，不按来源区分）。
 */
function SectionIcon({ section }: { section: ResourceSection }): JSX.Element {
  if (section.sourceKind) return <ResourceIcon kind={section.sourceKind} />;
  return <Folder size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />;
}

/**
 * **说明条**的图标（同一分法，回落不同）：分类组（技能）= 技能类型图标 Package——已批准预览第 2 节
 * 「改后（按分类分组）」里说明条左侧是技能图标，文件夹只出现在组头；MCP 仍来源图标。
 */
function StripIcon({ section }: { section: ResourceSection }): JSX.Element {
  if (section.sourceKind) return <ResourceIcon kind={section.sourceKind} />;
  return <Package size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />;
}

/** 组头的三态全选框；不传 = 不渲染（只读模式「不渲染全选框」） */
interface GroupHeadCheckbox {
  label: string;
  state: TriState;
  onToggle: (next: boolean) => void;
}

interface GroupHeadProps {
  icon: ReactNode;
  label: string;
  /** 计数文案：单组头 =「N 个工具 · 已启用 M」；分组行 =「已启用/总数」 */
  count: string;
  checkbox?: GroupHeadCheckbox;
}

/**
 * 组头（内容区头与「分组行」共用，高 28）：[三态全选框] + 图标 + 组名 + 计数。
 * 全选框 = <label> 包原生 checkbox（同 CapabilityChip 的做法）：原生 checkbox 只做视觉隐藏、留在无障碍树里，
 * 勾选框盒子与焦点环由 label 上的视觉节点承担。
 */
function GroupHead({ icon, label, count, checkbox }: GroupHeadProps): JSX.Element {
  return (
    <div className="flex h-7 shrink-0 items-center gap-1.5">
      {checkbox && (
        <label className={cn('relative flex shrink-0 cursor-pointer select-none items-center', FOCUS_RING_CLASSES)}>
          <input
            type="checkbox"
            aria-label={checkbox.label}
            checked={checkbox.state === 'all'}
            ref={(el) => {
              if (el) el.indeterminate = checkbox.state === 'some';
            }}
            onChange={(e) => checkbox.onToggle(e.target.checked)}
            className="pointer-events-none absolute h-px w-px opacity-0"
          />
          <span
            aria-hidden
            className={cn(
              'flex h-3.5 w-3.5 items-center justify-center rounded-[3px] border',
              checkbox.state === 'none' ? 'border-strong' : 'border-accent-500 bg-accent-500 text-inverse',
            )}
          >
            {checkbox.state === 'all' && <Check size={10} strokeWidth={2.5} />}
            {checkbox.state === 'some' && <Minus size={10} strokeWidth={2.5} />}
          </span>
        </label>
      )}
      {icon}
      {/* D3 修复轮：组名单行截断（省略号 + title 全名），计数 shrink-0 恒在、行高不变 */}
      <span className="min-w-0 truncate text-[13px] font-medium text-primary" title={label}>{label}</span>
      <span className="shrink-0 text-[11.5px] text-tertiary">{count}</span>
    </div>
  );
}

/** 名牌区：换行排布、间隔 6px */
function ChipArea({ children }: { children: ReactNode }): JSX.Element {
  return <div className="flex flex-wrap gap-1.5">{children}</div>;
}

/**
 * 名牌的包裹层：说明条的 pointerenter / focus 监听挂在它上面。悬停目标取生成盒子的元素（见文件头）——
 * 它是名牌区的 flex 项、唯一子节点是名牌，所以几何与名牌本身完全一致（不经行盒，不会被基线对齐 / strut 撑高）。
 */
function ChipSlot({
  rowKey,
  onFocus,
  children,
}: {
  rowKey: string;
  onFocus: (rowKey: string) => void;
  children: ReactNode;
}): JSX.Element {
  return (
    <span className="flex" onPointerEnter={() => onFocus(rowKey)} onFocus={() => onFocus(rowKey)}>
      {children}
    </span>
  );
}

/**
 * 「分组行」（规格 §3.2.3 / §3.2.4 是同一个组件；工具页签搜索态与 MCP / 技能页签共用）：组头在上、名牌在下。
 * 间距按预览 rev2 定值（裁定 R-P20 更正：预览是合同）：组头到名牌 12px、组间 12px（外层组列表，同为 gap-3）；
 * 名牌之间的 6px 在 ChipArea 里。
 */
function GroupRow({ head, children }: { head: ReactNode; children: ReactNode }): JSX.Element {
  return (
    <div className="flex flex-col gap-3">
      {head}
      <ChipArea>{children}</ChipArea>
    </div>
  );
}

/**
 * 说明条（内容区底部常驻，2026-12-08 起可收缩）：图标 + 名称 + 标识（等宽右对齐）+ 说明 + 风险行 + 附加行（伴随 / 来源）。
 * 放不下时整条收进可用高度、只有说明正文内滚（标题 / 风险 / 附加行 shrink-0 常驻——整条内滚会把「⚠ 风险」卷出可视区）；
 * 说明正文 key = slug，换名牌即重挂、滚动位置不带到下一条说明。
 */
interface StripProps {
  icon: ReactNode;
  label: string;
  code: string;
  description: string;
  riskNote?: string;
  foot?: ReactNode;
}

function Strip({ icon, label, code, description, riskNote, foot }: StripProps): JSX.Element {
  return (
    <div
      data-testid="capability-strip"
      className="flex min-h-0 flex-col rounded-md border border-subtle bg-surface-1 px-2.5 py-2"
    >
      <div className="flex shrink-0 items-center gap-1.5 text-[12.5px] text-primary">
        {icon}
        <b className="font-medium">{label}</b>
        <code className="ml-auto font-mono text-[11px] text-tertiary">{code}</code>
      </div>
      {/* key = slug：换说明即重挂，滚动位置不带到下一条说明（评审 Minor-5） */}
      {description && (
        <p key={code} className="mt-1 min-h-0 overflow-y-auto text-xs leading-[1.55] text-secondary">
          {description}
        </p>
      )}
      {riskNote && (
        <div className="mt-1 flex shrink-0 items-center gap-1 text-[11.5px] text-status-warning">
          <TriangleAlert size={12} strokeWidth={1.75} aria-hidden className="shrink-0" />
          风险：{riskNote}
        </div>
      )}
      {foot && <div className="mt-1 shrink-0 text-[11.5px] text-tertiary">{foot}</div>}
    </div>
  );
}

/** 搜索框（高 30；三个页签同一个位置） */
function SearchBox({
  ariaLabel,
  placeholder,
  value,
  onChange,
}: {
  ariaLabel: string;
  placeholder: string;
  value: string;
  onChange: (next: string) => void;
}): JSX.Element {
  return (
    // 焦点环画在外框上（FOCUS_RING_CLASSES，与名牌同一规格）：input 自己 focus:outline-none，
    // 否则键盘 Tab 到这里看不出焦点在哪
    <div
      className={cn(
        'flex h-[30px] shrink-0 items-center gap-1.5 rounded-md border border-subtle bg-surface-2 px-2',
        FOCUS_RING_CLASSES,
      )}
    >
      <Search size={16} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
      <input
        type="search"
        aria-label={ariaLabel}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full bg-transparent text-xs text-primary placeholder:text-tertiary focus:outline-none"
      />
    </div>
  );
}

/** override 模式的图例行（规格 §3.5）：三个页签都出——例外标记在 MCP / 技能页签同样会出现 */
function OverrideLegend(): JSX.Element {
  return (
    <p className="flex shrink-0 items-center gap-1.5 text-[11px] text-tertiary">
      <Info size={12} strokeWidth={1.75} aria-hidden className="shrink-0" />
      {OVERRIDE_LEGEND_TEXT}
    </p>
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

/** 快速填充行（规格 §3.2.5）：只替换 value 里目录内的内置工具，未识别引用与 plugin: 引用原样保留 */
function QuickFillRow({
  catalog,
  value,
  onChange,
}: {
  catalog: ToolCatalogData | null;
  value: Capabilities;
  onChange: (next: Capabilities) => void;
}): JSX.Element {
  // 命中判据 = 当前勾选里的目录内内置工具与该档集合相等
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

  return (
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
  );
}

// ---------------------------------------------------------------------------
// 候选池与目录选中态（跨页签要记住的状态住在编排层）
// ---------------------------------------------------------------------------

/** 候选池状态：loading = 还没有结果（内容区留空）；ready = 成功（items 已过滤）；error = 拉取失败 */
interface ResourceCandidates {
  status: 'loading' | 'ready' | 'error';
  items: ResourceItem[];
  error: string | null;
}

const CANDIDATES_LOADING: ResourceCandidates = { status: 'loading', items: [], error: null };

/** 候选池口径（规格 §3.2.3，沿用旧 CapabilityTabs）：installed && !pluginDisabled（停用插件的能力不列） */
function isCandidate(item: ResourceItem): boolean {
  return item.installed && !item.pluginDisabled;
}

/**
 * MCP / 技能候选池：按 type 与 workspaceId 拉取。失败落 error 不抛（规格 §3.2.7：行内一行错误，不重试不阻塞）。
 * workspaceId 变化时重新拉取，新结果到达前列表保持原样；卸载或依赖变化后晚到的结果丢弃。
 */
function useResourceCandidates(type: ResourceKind, workspaceId: string | undefined): ResourceCandidates {
  const [state, setState] = useState<ResourceCandidates>(CANDIDATES_LOADING);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const items = await ipc.resource.list({ type, workspaceId });
        if (!cancelled) setState({ status: 'ready', items: items.filter(isCandidate), error: null });
      } catch (e) {
        if (!cancelled) setState({ status: 'error', items: [], error: errorMessage(e) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [type, workspaceId]);

  return state;
}

/** 工具目录的选中态：切到 MCP / 技能再回来仍停在之前选中的组（规格 §3.2.2「弹窗生命周期内记住」） */
interface DirectorySelection {
  /** 用户点选的分组（非搜索态）；null = 尚未点选，取初始选中 */
  selectedKey: string | null;
  selectKey: (key: string) => void;
  /** 搜索态点选的目录条目；null =「全部结果」 */
  searchSel: string | null;
  selectSearchKey: (key: string | null) => void;
}

function useDirectorySelection(
  groups: ToolGroupModel[],
  selected: ReadonlySet<string>,
  pluginChecked: ReadonlySet<string>,
  /** 目录已就绪或已失败：此后才能定格初始选中 */
  settled: boolean,
): DirectorySelection {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [searchSel, setSearchSel] = useState<string | null>(null);

  // 初始选中的分组在目录就绪（或已失败）时定格：此后 value 变化不再改写用户正在看的分组；
  // 用户已点选的组保留，点选的组消失（如插件候选池变化）时回到初始选中
  useEffect(() => {
    if (!settled) return;
    setSelectedKey((prev) =>
      prev !== null && groups.some((g) => g.key === prev)
        ? prev
        : (initialGroup(groups, selected, pluginChecked)?.key ?? null),
    );
  }, [settled, groups, selected, pluginChecked]);

  return { selectedKey, selectKey: setSelectedKey, searchSel, selectSearchKey: setSearchSel };
}

// ---------------------------------------------------------------------------
// 页签主体
// ---------------------------------------------------------------------------

/** 各页签都要的面板 props（markers 已是「仅 override 模式生效」的那一份） */
type TabPanelProps = Pick<CapabilityPanelProps, 'mode' | 'value' | 'onChange' | 'markers'>;

interface ToolsTabProps {
  panel: TabPanelProps & Pick<CapabilityPanelProps, 'onPluginToggle'>;
  /** 编排层派生好的工具模型 */
  model: {
    catalog: ToolCatalogData | null;
    catalogError: string | null;
    groups: ToolGroupModel[];
    selectedSet: ReadonlySet<string>;
    pluginCheckedSet: ReadonlySet<string>;
  };
  directory: DirectorySelection & { query: string };
  baseId: string;
}

/** 工具页签主体：目录 + 内容区 + 说明条（搜索框由编排层画） */
function ToolsTab({ panel, model, directory, baseId }: ToolsTabProps): JSX.Element {
  const { mode, value, onChange, onPluginToggle, markers } = panel;
  const { catalog, catalogError, groups, selectedSet, pluginCheckedSet } = model;
  const { selectedKey, selectKey, searchSel, selectSearchKey, query } = directory;
  const readonly = mode === 'readonly';
  /** 说明条当前聚焦的名牌行键；null = 取默认（第一个已启用行，再退第一行） */
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const searching = query.trim().length > 0;
  /**
   * 搜索命中。只读模式只列已启用的行（规格 §3.2.2「只列已启用的名牌」）——命中组里没有已启用的命中行时，
   * 该组在搜索态不出现。编辑 / override 模式下与 searchToolGroups 的结果相同。
   */
  const hitSections = useMemo<GroupHit[]>(() => {
    const hits = searchToolGroups(groups, query);
    if (!readonly) return hits;
    return hits
      .map(({ group, rows }) => ({
        group,
        rows: rows.filter((row) => isRowChecked(group, row, selectedSet, pluginCheckedSet)),
      }))
      .filter((section) => section.rows.length > 0);
  }, [groups, query, readonly, selectedSet, pluginCheckedSet]);

  /** 非搜索态选中的分组：用户点选的组在场则用它，否则初始选中 */
  const selectedGroup: ToolGroupModel | null =
    (selectedKey !== null ? groups.find((g) => g.key === selectedKey) : undefined) ??
    initialGroup(groups, selectedSet, pluginCheckedSet);
  /** 搜索态实际选中的目录条目：点选的组已不在命中里（目录 / 候选池变化）时回到「全部结果」 */
  const activeSearchKey: string =
    searchSel !== null && hitSections.some((h) => h.group.key === searchSel) ? searchSel : ALL_RESULTS_KEY;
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
    const hitEntries = hitSections.map((h) => entry(h.group));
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
  }, [groups, hitSections, searching, selectedSet, pluginCheckedSet]);

  /** 非搜索态列出的行：选中组的全部行；只读模式只留已启用的（「只列已启用的名牌」） */
  const singleRows: ToolRow[] = selectedGroup
    ? readonly
      ? selectedGroup.rows.filter((row) => isRowChecked(selectedGroup, row, selectedSet, pluginCheckedSet))
      : selectedGroup.rows
    : [];
  /** 内容区当前列出的「组 + 行」：非搜索态 = 选中组；搜索态 = 全部命中或某组的命中（只读模式行已过滤） */
  const sections: GroupHit[] = searching
    ? activeSearchKey === ALL_RESULTS_KEY
      ? hitSections
      : hitSections.filter((h) => h.group.key === activeSearchKey)
    : selectedGroup
      ? [{ group: selectedGroup, rows: singleRows }]
      : [];

  // 说明条显示「当前聚焦的名牌」：悬停 / 聚焦过的行（仍在列出）优先，否则本组第一个已启用行，再退第一行
  const flatRows = sections.flatMap((section) => section.rows.map((row) => ({ group: section.group, row })));
  const stripRow =
    (focusedKey !== null ? flatRows.find((x) => x.row.key === focusedKey) : undefined) ??
    flatRows.find((x) => isRowChecked(x.group, x.row, selectedSet, pluginCheckedSet)) ??
    flatRows[0];

  const unrecognized = useMemo(() => unrecognizedTools(value.tools, catalog), [value.tools, catalog]);
  const activeTabIndex = directoryEntries.findIndex((entry) => entry.key === activeKey);

  /** 点目录条目：搜索态记在 searchSel（不动之前选中的组，清空搜索要回去），非搜索态改写选中组 */
  function selectEntry(key: string): void {
    setFocusedKey(null);
    if (searching) selectSearchKey(key === ALL_RESULTS_KEY ? null : key);
    else selectKey(key);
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
      <ChipSlot key={row.key} rowKey={row.key} onFocus={setFocusedKey}>
        <CapabilityChip
          label={row.label}
          inputLabel={rowInputLabel(section.group, row)}
          checked={isRowChecked(section.group, row, selectedSet, pluginCheckedSet)}
          onChange={readonly ? undefined : (next) => toggleRow(section.group, row, next)}
          riskNote={row.riskNote}
          marker={markerOf(markers, row.key)}
          title={rowTitle(section.group, row, catalog)}
        />
      </ChipSlot>
    ));

  const renderHead = (group: ToolGroupModel, count: string): ReactNode => (
    <GroupHead
      icon={<GroupIcon group={group} />}
      label={group.label}
      checkbox={
        readonly
          ? undefined
          : {
              label: groupHeadLabel(group),
              state: triState(checkedRowCount(group, selectedSet, pluginCheckedSet), group.rows.length),
              onToggle: (next) => toggleGroup(group, next),
            }
      }
      count={count}
    />
  );

  const renderStrip = (row: { group: ToolGroupModel; row: ToolRow }): ReactNode => {
    const companions = row.group.kind === 'builtin' ? row.row.names.slice(1) : [];
    return (
      <Strip
        icon={<GroupIcon group={row.group} />}
        label={row.row.label}
        code={row.row.key}
        description={row.row.description}
        riskNote={row.row.riskNote}
        foot={
          companions.length > 0 ? (
            <>
              伴随：{companions.map((name) => `${catalog?.displayName(name) ?? name}（${name}）`).join('、')}
              {COMPANION_NOTES[row.row.key] ?? ''}
            </>
          ) : undefined
        }
      />
    );
  };

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[280px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-3">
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
            <p className="shrink-0 px-1.5 py-2 text-xs text-tertiary">{TAB_EMPTY_COPY.tools.noMatch}</p>
          ) : (
            <>
              <div className="min-h-10 max-h-max flex-1 overflow-y-auto">
                <div className="flex flex-col gap-3 p-1.5">
                  {sections.map((section) => (
                    <GroupRow
                      key={section.group.key}
                      head={renderHead(
                        section.group,
                        `${checkedRowCount(section.group, selectedSet, pluginCheckedSet)}/${section.group.rows.length}`,
                      )}
                    >
                      {renderChips(section)}
                    </GroupRow>
                  ))}
                </div>
              </div>
              {stripRow && renderStrip(stripRow)}
            </>
          )
        ) : selectedGroup ? (
          <>
            {renderHead(
              selectedGroup,
              `${selectedGroup.rows.length} 个工具 · 已启用 ${checkedRowCount(selectedGroup, selectedSet, pluginCheckedSet)}`,
            )}
            {/* 有名牌保底一行（min-h-10 = 40px：名牌 28 + 上下内边距 6 + 6）；只读态 0 启用的提示行（高 32px）
                仍 min-h-0，保「放得下时逐像素不变」——min-h-0 与 min-h-10 都设 min-height，不并存 */}
            <div className={cn('max-h-max flex-1 overflow-y-auto', singleRows.length > 0 ? 'min-h-10' : 'min-h-0')}>
              {singleRows.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 p-1.5">
                  {renderChips({ group: selectedGroup, rows: singleRows })}
                </div>
              ) : (
                // 只读模式、组内 0 个启用：组头照常（看得出这组有几个、开了几个），名牌位换一行提示
                <p className="px-1.5 py-2 text-xs text-tertiary">{TAB_EMPTY_COPY.tools.noneEnabled}</p>
              )}
            </div>
            {stripRow && renderStrip(stripRow)}
          </>
        ) : null}
      </div>
    </div>
  );
}

/**
 * ResourceTab 的一个分组（MCP / 技能两种组的最小公共结构）：MCP = 来源组（key = 来源 kind、
 * 带 sourceKind → 图标按来源选）；技能 = 分类组（key = 分类名、无 sourceKind → 图标统一文件夹，C9）。
 * key 用作 GroupRow 的 React key。
 */
interface ResourceSection {
  key: string;
  label: string;
  items: ResourceItem[];
  /** 仅来源组（MCP）有：组头 / 说明条图标按它选；分类组（技能）不带此字段 */
  sourceKind?: ResourceGroupModel['kind'];
}

/** 一行候选：group = 所属分组（整组——计数与全选按整组算）；item = 露出的候选 */
interface ResourceRow {
  group: ResourceSection;
  item: ResourceItem;
}

interface ResourceTabProps {
  panel: TabPanelProps;
  kind: ResourceKind;
  candidates: ResourceCandidates;
  query: string;
}

/** MCP / 技能页签主体：MCP 按来源分组、技能按分类分组（C9）+ 说明条（无目录；搜索框由编排层画） */
function ResourceTab({ panel, kind, candidates, query }: ResourceTabProps): JSX.Element {
  const { mode, value, onChange, markers } = panel;
  const spec = RESOURCE_TABS[kind];
  const readonly = mode === 'readonly';
  const bucket = value[spec.bucket];
  const selected = useMemo(() => new Set(bucket), [bucket]);
  /** 说明条当前聚焦的名牌键（slug）；null = 取第一行 */
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const searching = query.trim().length > 0;

  /**
   * 列出的分组行：MCP 候选按来源分组、技能候选按分类分组（2026-12-04 技能库界面优化，C9），
   * 只留命中搜索的候选；只读模式再只留已启用的，空组隐藏。group 保留整组条目——组头的「已启用/总数」
   * 与全选按整组算，搜索只决定哪些名牌露出（技能组：分类名命中 = 整组露出，与工具页签「组名命中 = 整组」同规则）。
   */
  const sections = useMemo<Array<{ group: ResourceSection; rows: ResourceRow[] }>>(() => {
    if (candidates.status !== 'ready') return [];
    const groups: ResourceSection[] =
      kind === 'skill'
        ? groupSkillsByCategory(candidates.items)
        : groupResourcesBySource(candidates.items).map((group) => ({
            key: group.kind,
            label: group.label,
            items: group.items,
            sourceKind: group.kind,
          }));
    return groups
      .map((group) => {
        // 技能组的搜索谓词加一档「分类名命中 = 整组」；MCP 组保持只按 name / slug（一行不改）
        const wholeGroup = kind === 'skill' && matchesQuery(query, [group.label]);
        return {
          group,
          rows: group.items
            .filter((item) => !searching || wholeGroup || matchesQuery(query, [item.name, item.slug]))
            .filter((item) => !readonly || selected.has(item.slug))
            .map((item) => ({ group, item })),
        };
      })
      .filter((section) => section.rows.length > 0);
  }, [candidates, searching, query, readonly, selected, kind]);

  // 说明条显示「当前聚焦的名牌」：悬停 / 聚焦过的行（仍在列出）优先，否则第一行
  const flatRows = sections.flatMap((section) => section.rows);
  const stripRow =
    (focusedKey !== null ? flatRows.find((x) => x.item.slug === focusedKey) : undefined) ?? flatRows[0];

  /**
   * 空态文案：候选本来就没有 → 页签空态；否则是搜索无命中，或只读模式一个都没启用
   * （措辞按页签区分，R-P19）。已选 slug 有值、但都不在候选池里（R-P35 修复波 N2）：
   * 页签计数显示 N、正文却写「未启用任何 …」会自相矛盾——单独给「未在候选中找到（N 个引用）」。
   */
  const missingFromPool =
    !searching &&
    candidates.status === 'ready' &&
    sections.length === 0 &&
    candidates.items.length > 0 &&
    bucket.length > 0;
  const emptyText =
    candidates.status === 'ready' && sections.length === 0
      ? missingFromPool
        ? `未在候选中找到（${bucket.length} 个引用）`
        : resolveEmptyText(kind, candidates.items.length, searching)
      : null;

  const enabledCount = (group: ResourceSection): number =>
    group.items.filter((item) => selected.has(item.slug)).length;

  function toggleItem(item: ResourceItem, next: boolean): void {
    let list: string[];
    if (!next) list = bucket.filter((slug) => slug !== item.slug);
    else list = bucket.includes(item.slug) ? bucket : [...bucket, item.slug];
    onChange({ ...value, [spec.bucket]: list });
  }

  function toggleGroup(group: ResourceSection, next: boolean): void {
    const slugs = group.items.map((item) => item.slug);
    const list = next ? [...new Set([...bucket, ...slugs])] : bucket.filter((slug) => !slugs.includes(slug));
    onChange({ ...value, [spec.bucket]: list });
  }

  return (
    <div
      role="tabpanel"
      aria-label={TAB_LABELS[kind]}
      className="flex min-h-0 flex-1 flex-col gap-2.5"
    >
      {candidates.status === 'error' && (
        <p className="shrink-0 text-xs text-status-error">{`${spec.loadFailure}：${candidates.error}`}</p>
      )}
      {emptyText !== null && <p className="shrink-0 px-1.5 py-2 text-xs text-tertiary">{emptyText}</p>}
      {sections.length > 0 && (
        <>
          <div className="min-h-10 max-h-max flex-1 overflow-y-auto">
            <div className="flex flex-col gap-3 p-1.5">
              {sections.map(({ group, rows }) => (
                <GroupRow
                  key={group.key}
                  head={
                    <GroupHead
                      icon={<SectionIcon section={group} />}
                      label={group.label}
                      checkbox={
                        readonly
                          ? undefined
                          : {
                              label: `启用 ${group.label} ${spec.all}`,
                              state: triState(enabledCount(group), group.items.length),
                              onToggle: (next) => toggleGroup(group, next),
                            }
                      }
                      count={`${enabledCount(group)}/${group.items.length}`}
                    />
                  }
                >
                  {rows.map(({ item }) => (
                    <ChipSlot key={item.slug} rowKey={item.slug} onFocus={setFocusedKey}>
                      <CapabilityChip
                        label={item.name}
                        inputLabel={resourceLabel(item)}
                        checked={selected.has(item.slug)}
                        onChange={readonly ? undefined : (next) => toggleItem(item, next)}
                        marker={markerOf(markers, item.slug)}
                      />
                    </ChipSlot>
                  ))}
                </GroupRow>
              ))}
            </div>
          </div>
          {stripRow && (
            <Strip
              icon={<StripIcon section={stripRow.group} />}
              label={stripRow.item.name}
              code={stripRow.item.slug}
              description={stripRow.item.description}
              foot={
                kind === 'skill'
                  ? `分类：${stripRow.group.label} · 来源：${sourceLabel(stripRow.item.source)}`
                  : `来源：${stripRow.group.label}`
              }
            />
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 编排
// ---------------------------------------------------------------------------

export function CapabilityPanel(props: CapabilityPanelProps): JSX.Element {
  const { mode, value, onChange, workspaceId, pluginTools, pluginChecked, onPluginToggle, quickFill } = props;
  const { data: catalog, error: catalogError } = useToolCatalog();
  const baseId = useId();

  const [tab, setTab] = useState<Tab>('tools');
  /** 各页签的搜索关键字：互不串扰，切走再回来仍在 */
  const [queries, setQueries] = useState<Record<Tab, string>>({ tools: '', mcp: '', skill: '' });

  const selectedSet = useMemo(() => new Set(value.tools), [value.tools]);
  const pluginCheckedSet = useMemo(() => new Set(pluginChecked ?? []), [pluginChecked]);
  // 目录未就绪 / 失败时没有内置组，但插件分组不依赖目录、照常可建（裁定 R-P14）
  const groups = useMemo(() => buildToolGroups(catalog, pluginTools), [catalog, pluginTools]);
  const directory = useDirectorySelection(
    groups,
    selectedSet,
    pluginCheckedSet,
    catalog !== null || catalogError !== null,
  );

  // MCP / 技能候选池在挂载时就拉（与旧面板一致）：切到页签时列表已就绪，不闪空态
  const mcpCandidates = useResourceCandidates('mcp', workspaceId);
  const skillCandidates = useResourceCandidates('skill', workspaceId);

  /** 例外标记只在 override 模式画（R-P10：只读 = 只列已启用、不带标记；edit 没有「默认」可比） */
  const tabPanelProps: TabPanelProps = {
    mode,
    value,
    onChange,
    markers: mode === 'override' ? props.markers : undefined,
  };

  // 页签计数（口径沿用旧 CapabilityTabs）：plugin: 前缀 ref 归插件分组，不计入内置侧；
  // 协作机制工具不提供勾选、面板里也不渲染——旧定义里残留的机制工具名不计入工具页签计数
  // （R-P33；目录未就绪时名单未知，先按原值计，就绪后收敛）
  const tabCounts: Record<Tab, number> = {
    tools:
      value.tools.filter(
        (t) => !t.startsWith('plugin:') && !(catalog?.mechanismTools.has(t) ?? false),
      ).length + (pluginChecked?.length ?? 0),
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

  function changeQuery(next: string): void {
    setQueries((prev) => ({ ...prev, [tab]: next }));
    // 工具页签：关键字变了就是新的结果集——搜索态点选回到「全部结果」
    if (tab === 'tools') directory.selectSearchKey(null);
  }

  return (
    <div
      data-testid="capability-panel"
      className="flex min-h-0 shrink grow basis-[628px] flex-col gap-2.5 rounded-lg border border-subtle bg-canvas p-3"
    >
      <div className="flex shrink-0 items-center">
        <Segmented aria-label="能力类型" options={tabOptions} value={tab} onChange={setTab} />
      </div>

      {quickFill && mode === 'edit' && <QuickFillRow catalog={catalog} value={value} onChange={onChange} />}

      <div className="flex min-h-0 flex-1 flex-col gap-2.5">
        <SearchBox
          ariaLabel={SEARCH_LABELS[tab]}
          placeholder={SEARCH_PLACEHOLDERS[tab]}
          value={queries[tab]}
          onChange={changeQuery}
        />
        {mode === 'override' && <OverrideLegend />}
        {tab === 'tools' ? (
          <ToolsTab
            panel={{ ...tabPanelProps, onPluginToggle }}
            model={{ catalog, catalogError, groups, selectedSet, pluginCheckedSet }}
            directory={{ ...directory, query: queries.tools }}
            baseId={baseId}
          />
        ) : (
          <ResourceTab
            key={tab}
            panel={tabPanelProps}
            kind={tab}
            candidates={tab === 'mcp' ? mcpCandidates : skillCandidates}
            query={queries[tab]}
          />
        )}
      </div>

      <p className="flex shrink-0 items-start gap-1.5 text-[11.5px] leading-4 text-tertiary">
        <Info size={12} strokeWidth={1.75} aria-hidden className="mt-px shrink-0" />
        {FOOTNOTE}
      </p>
    </div>
  );
}
