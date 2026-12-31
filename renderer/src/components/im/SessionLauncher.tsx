// renderer/src/components/im/SessionLauncher.tsx
//
// 统一会话发起器核心组件（spec 2026-12-14 §3.2 & 附录 A 裁定 D1–D3，Task 4）：
//   - 双模式：
//       create（默认）：宽 540px、默认高 520px（底缘拖拽调高 + 全局持久化 + 小视口钳制）、
//                       支持「推荐 / 团队 / 智能体」分段、跨类型模糊搜索、常用置顶（上限 6）、
//                       多选协作 + 固定已选胶囊带 + 自定义标题（D2）+ 原地「存为团队…」（D1）+
//                       未加入定义底行折叠就近「+ 加入」；
//       switch：空会话顶栏快切单选版（宽 340px、高上限 420px、无勾选框/标题/拖拽手柄、当前项打勾）。
//   - 插件总闸硬规则：成员/团队/搜索池/未加入定义全经 resolveLauncherCollections 现算过滤，
//     渲染层绝不裸读 .lastRunning，空态首句复用 NO_AVAILABLE_MEMBERS_LEAD。
//   - 键盘流优先：自动聚焦搜索框；↑↓ 漫游；Tab 空搜切换分段；Space 勾选组队；
//     Enter 立即发起或提交多选；Esc 两级退出（先清搜索再关面板，TeamDialog 打开时完全让位）。
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Crown,
  FolderPlus,
  Monitor,
  Pin,
  Plus,
  Search,
  X,
} from 'lucide-react';
import type { CollabTarget } from '../../ipc/types';
import { cn } from '../../lib/cn';
import { allMembersUnavailable, NO_AVAILABLE_MEMBERS_LEAD } from '../../lib/member-status';
import {
  loadLauncherPrefs,
  targetFromPreset,
  togglePinnedPreset,
  type LauncherPrefs,
} from '../../lib/session-launcher-prefs';
import {
  resolveLauncherCollections,
  searchLauncherItems,
  type ResolvedLauncherItem,
} from '../../lib/session-launcher-model';
import { useRunOnCandidates, type RunOnCandidate } from '../../lib/use-run-on-candidates';
import { useAgentStore } from '../../stores/agent.store';
import { useSessionStore } from '../../stores/session.store';
import {
  clampLauncherHeightForViewport,
  LAUNCHER_HEIGHT_MIN,
  LAUNCHER_HEIGHT_VIEWPORT_MARGIN,
  useUiStore,
} from '../../stores/ui.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { RunOnPicker } from './RunOnPicker';
import { TeamDialog } from '../agent/TeamDialog';
import { Button } from '../ui/Button';
import { Segmented, type SegmentedOption } from '../ui/Segmented';

export interface SessionLauncherProps {
  open: boolean;
  /** create = 完整新建发起器（宽 540，支持多选/标题/存为团队/拖拽调高）；switch = 空会话快切单选版（宽 340，高上限 420） */
  mode?: 'create' | 'switch';
  /** 锚点矩形；缺省居中偏上定位 */
  anchorRect?: { left: number; top: number; bottom: number; right: number } | null;
  /** 分组右键建会透传，建完自动归组并在顶部展示归组提示 */
  targetGroupId?: string | null;
  targetGroupName?: string | null;
  /** switch 模式当前命中的 TargetKey（显示勾选标记） */
  currentTargetKey?: string | null;
  /** switch 模式提交回调；create 模式内部调 createCollabSession */
  onPickTarget?: (target: CollabTarget) => Promise<boolean>;
  onClose: () => void;
}

type LauncherTab = 'recommended' | 'team' | 'agent';

const TAB_ORDER: readonly LauncherTab[] = ['recommended', 'team', 'agent'];
const CREATE_PANEL_WIDTH = 540;
const SWITCH_PANEL_WIDTH = 340;
const SWITCH_PANEL_MAX_HEIGHT = 420;
const VIEWPORT_PADDING = 12;
const CENTERED_TOP_OFFSET = 88;

/** 实测面板高度离上限不到这个像素数时视为「内容已撑满上限」（缩放下布局按设备像素取整，读数可能略小于上限） */
const CAP_FILL_TOLERANCE_PX = 1;

/**
 * 底缘拖拽的起拖快照。
 * - `height`：起拖基线 = 起拖时决定面板高度的那条约束——内容撑满上限时是上限，否则是内容自然高度；
 * - `cap` / `fillsCap`：起拖时的有效上限与内容是否撑满，用来判定一次位移看不看得见（见 handleResizePointerDown）。
 */
interface LauncherDragStart {
  y: number;
  height: number;
  cap: number;
  fillsCap: boolean;
}

interface DisplayRowEntry {
  item: ResolvedLauncherItem;
  nameRanges?: Array<[number, number]>;
  descRanges?: Array<[number, number]>;
  showDesc: boolean;
  showTime: boolean;
}

/** 将命中半开区间 `[start, end)` 渲染为语义强调片段 */
function renderHighlightedText(
  text: string,
  ranges?: ReadonlyArray<[number, number]>,
): ReactNode {
  if (!ranges || ranges.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < ranges.length; i++) {
    const [start, end] = ranges[i]!;
    if (start > cursor) {
      parts.push(text.slice(cursor, start));
    }
    if (end > start) {
      parts.push(
        <mark
          key={`${start}-${end}`}
          className="rounded-sm bg-surface-active px-px font-semibold text-accent-600 dark:text-accent-300"
        >
          {text.slice(start, end)}
        </mark>,
      );
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts;
}

/** 最近使用条目的轻量相对时间文案 */
function formatRelativeTime(usedAt: number, now: number): string {
  const diff = Math.max(0, now - usedAt);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const days = Math.floor(diff / 86_400_000);
  if (days === 1) return '昨天';
  return `${days} 天前`;
}

/** 发起器列表单行组件（统一 36px 单行紧凑密度） */
function LauncherRow({
  entry,
  isSwitch,
  isSearching,
  isActive,
  isMultiSelect,
  isSelected,
  isCurrentSwitchTarget,
  now,
  onSelectRef,
  onMouseEnter,
  onClick,
  onToggleSelect,
  onTogglePin,
}: {
  entry: DisplayRowEntry;
  isSwitch: boolean;
  isSearching: boolean;
  isActive: boolean;
  isMultiSelect: boolean;
  isSelected: boolean;
  isCurrentSwitchTarget: boolean;
  now: number;
  onSelectRef: (el: HTMLDivElement | null) => void;
  onMouseEnter: () => void;
  onClick: () => void;
  onToggleSelect: (instanceId: string) => void;
  onTogglePin: (item: ResolvedLauncherItem) => void;
}): ReactElement {
  const { item, nameRanges, descRanges, showDesc, showTime } = entry;

  // 非搜索态团队页显示「队长 · 人数」以对齐预览定值；搜索态直接用 item.description 以保证高亮索引精确对齐
  const teamSummary =
    item.kind === 'team' && item.leaderName && item.memberCount
      ? `队长 ${item.leaderName} · ${item.memberCount} 成员`
      : item.description;
  const descText = !showDesc ? '' : isSearching ? item.description : teamSummary;

  const agentInstanceId = item.preset.kind === 'agent' ? item.preset.instanceId : null;

  return (
    <div
      ref={onSelectRef}
      role="option"
      aria-selected={isActive}
      data-testid={`launcher-row-${item.key}`}
      data-active={isActive ? 'true' : 'false'}
      onMouseEnter={onMouseEnter}
      onClick={onClick}
      className={cn(
        'group relative flex min-h-[36px] cursor-pointer items-center gap-2 rounded-md border px-2 py-[7px] transition-colors',
        isSelected
          ? 'border-accent-500/30 bg-surface-active'
          : isActive
            ? 'border-transparent bg-surface-2'
            : 'border-transparent hover:bg-surface-2',
      )}
    >
      {/* 头像位：临时组合为叠放双头像，其余为 22x22 圆角容器 */}
      {item.kind === 'members' ? (
        <span className="inline-flex shrink-0 items-center" aria-hidden>
          {(item.emojis.length > 0 ? item.emojis.slice(0, 2) : ['', '']).map((emoji, idx) => (
            <span
              key={idx}
              className={cn(
                'inline-flex h-[18px] w-[18px] items-center justify-center rounded-full border border-subtle bg-surface-1 text-[10px]',
                idx > 0 && '-ml-1.5',
              )}
            >
              {emoji || <Bot size={10} strokeWidth={1.75} className="shrink-0 text-accent-600 dark:text-accent-300" />}
            </span>
          ))}
        </span>
      ) : (
        <span
          className={cn(
            'inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md border border-subtle text-[13px]',
            isActive ? 'bg-surface-3' : 'bg-surface-2',
          )}
          aria-hidden
        >
          {item.emojis[0] ? (
            item.emojis[0]
          ) : (
            <Bot size={13} strokeWidth={1.75} className="shrink-0 text-accent-600 dark:text-accent-300" />
          )}
        </span>
      )}

      {/* 名称 */}
      <span
        className={cn(
          'truncate text-[13px] font-medium text-primary',
          descText ? 'max-w-[150px] shrink' : 'min-w-0 flex-1',
        )}
        title={item.name}
      >
        {renderHighlightedText(item.name, nameRanges)}
      </span>

      {/* 类型 / 默认胶囊 */}
      {item.kind === 'team' && (
        <span className="shrink-0 whitespace-nowrap rounded bg-status-violet-tint px-1.5 text-[10.5px] leading-[1.6] text-status-violet">
          团队
        </span>
      )}
      {item.kind === 'members' && (
        <span className="shrink-0 whitespace-nowrap rounded bg-surface-3 px-1.5 text-[10.5px] leading-[1.6] text-secondary">
          组合
        </span>
      )}
      {item.isDefault && (
        <span className="shrink-0 whitespace-nowrap rounded bg-surface-active px-1.5 text-[10.5px] leading-[1.6] text-accent-600 dark:text-accent-300">
          默认
        </span>
      )}

      {/* 同行截断描述 */}
      {descText && (
        <span
          className="min-w-[48px] flex-1 truncate text-[11.5px] text-tertiary"
          title={item.description || descText}
        >
          {renderHighlightedText(descText, descRanges)}
        </span>
      )}

      {/* 行尾元信息与操作区 */}
      <span className="ml-auto inline-flex shrink-0 items-center gap-1.5">
        {item.kind === 'agent' && (
          <span
            className={cn(
              'h-1.5 w-1.5 shrink-0 rounded-full',
              item.online ? 'bg-status-success' : 'bg-disabled',
            )}
            title={item.online ? '在线' : '离线'}
          />
        )}

        {showTime && item.usedAt !== undefined && (
          <span className="whitespace-nowrap text-[11px] text-tertiary">
            {formatRelativeTime(item.usedAt, now)}
          </span>
        )}

        {isActive && !isMultiSelect && !isSwitch && (
          <span className="inline-flex items-center gap-1 whitespace-nowrap text-[11px] font-medium text-accent-600 dark:text-accent-300">
            发起
            <kbd className="rounded border border-subtle bg-surface-2 px-1 text-[10px] text-tertiary">
              ↵
            </kbd>
          </span>
        )}

        {/* 置顶图钉按钮（已置顶常显；未置顶悬停/高亮显现，阻止鼠标点击抢走搜索框焦点） */}
        <button
          type="button"
          aria-label={item.isPinned ? `取消置顶 ${item.name}` : `置顶 ${item.name}`}
          title={item.isPinned ? '取消常用置顶' : '置顶到常用'}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin(item);
          }}
          className={cn(
            'inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded transition-opacity hover:bg-surface-3',
            item.isPinned
              ? 'text-accent-500 opacity-100'
              : isActive
                ? 'text-secondary opacity-100 hover:text-primary'
                : 'text-tertiary opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-primary',
          )}
        >
          <Pin
            size={12}
            strokeWidth={1.75}
            className={cn('shrink-0', item.isPinned && 'fill-current')}
            aria-hidden
          />
        </button>

        {/* create 模式智能体行尾勾选框（多选组队入口，阻止鼠标点击抢走搜索框焦点） */}
        {!isSwitch && agentInstanceId !== null && (
          <button
            type="button"
            role="checkbox"
            aria-checked={isSelected}
            aria-label={`勾选 ${item.name}`}
            title={isSelected ? '取消勾选' : '勾选加入多选协作'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect(agentInstanceId);
            }}
            className={cn(
              'inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded border-[1.5px] transition-colors',
              isSelected
                ? 'border-accent-500 bg-accent-500 text-inverse'
                : 'border-strong bg-canvas hover:border-accent-500',
            )}
          >
            {isSelected && <Check size={10} strokeWidth={3} className="shrink-0" aria-hidden />}
          </button>
        )}

        {/* switch 模式当前命中对勾 */}
        {isSwitch && isCurrentSwitchTarget && (
          <Check
            size={13}
            strokeWidth={2.25}
            data-testid="switch-current-check"
            aria-label="当前会话对象"
            className="shrink-0 text-accent-600 dark:text-accent-300"
          />
        )}
      </span>
    </div>
  );
}

export function SessionLauncher({
  open,
  mode = 'create',
  anchorRect = null,
  targetGroupId = null,
  targetGroupName = null,
  currentTargetKey = null,
  onPickTarget,
  onClose,
}: SessionLauncherProps): ReactElement | null {
  const isSwitch = mode === 'switch';
  const workspace = useWorkspaceStore((s) => s.getActive());
  const workspaceId = workspace?.id ?? '';
  const defaultAgentInstanceId = workspace?.defaultAgentInstanceId ?? null;

  const {
    members,
    teams,
    definitions,
    loadMembers,
    loadTeams,
    loadDefinitions,
    addMember,
  } = useAgentStore();
  const createCollabSession = useSessionStore((s) => s.createCollabSession);
  // 远端会话步 3（设计 2026-12-30 §5.1）：选了「运行在」节点 → 提交走 createRemoteSession
  const createRemoteSession = useSessionStore((s) => s.createRemoteSession);

  const launcherHeight = useUiStore((s) => s.launcherHeight);
  const setLauncherHeight = useUiStore((s) => s.setLauncherHeight);
  const resetLauncherHeight = useUiStore((s) => s.resetLauncherHeight);

  // 本地交互态（多选成员与 leader 合为单一原子态，避免 updater 内嵌套 setState，I-4）
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<LauncherTab>('recommended');
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [selection, setSelection] = useState<{ ids: string[]; leaderId: string | null }>({
    ids: [],
    leaderId: null,
  });
  const selectedIds = selection.ids;
  const leaderId = selection.leaderId;
  const [titleOpen, setTitleOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [notJoinedExpanded, setNotJoinedExpanded] = useState(false);
  const [joiningDefId, setJoiningDefId] = useState<string | null>(null);
  const [teamDialogOpen, setTeamDialogOpen] = useState(false);
  const [teamDialogFromSelection, setTeamDialogFromSelection] = useState(false);
  const [pinHint, setPinHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [prefs, setPrefs] = useState<LauncherPrefs>(() => loadLauncherPrefs(workspaceId));
  // 远端会话步 3：「运行在」选中节点（null = 本机）。默认「本机」、每次打开都重置（§5.1）——
  // 重置在 open 由 false 变 true 的 effect 里做（不在渲染期）
  const [runOn, setRunOn] = useState<RunOnCandidate | null>(null);
  // 「运行在」菜单开着（RunOnPicker 上报）：开着时发起器的全局键盘完全让位——Tab / ↑↓
  // 不再被切分段 / 移列表行拿走，键盘用户才能进菜单项（修复轮 1）
  const [runOnMenuOpen, setRunOnMenuOpen] = useState(false);

  // 「运行在」候选：仅在发起器打开且 create 模式时现取（关闭 / switch 传 null = 不发请求、
  // 状态回到空）——发起器是常驻挂载组件，不给它挂着常开的后台轮询
  const { candidates: runOnCandidates } = useRunOnCandidates(
    open && !isSwitch && workspaceId !== '' ? workspaceId : null,
    open && !isSwitch ? (workspace?.name ?? null) : null,
  );

  // 视口尺寸与拖拽预览高度（Review Focus #2：实时钳制不写回 store）
  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 900,
  }));
  const [previewHeight, setPreviewHeight] = useState<number | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const dragStartRef = useRef<LauncherDragStart | null>(null);
  const lastYRef = useRef(0);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const prevOpenRef = useRef(false);
  const prevWorkspaceIdRef = useRef(workspaceId);

  // 视口 resize 监听（保证小视口实时钳制与回到大屏自动恢复）
  useEffect(() => {
    if (!open) return;
    const syncViewport = (): void => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    };
    syncViewport();
    window.addEventListener('resize', syncViewport);
    return () => window.removeEventListener('resize', syncViewport);
  }, [open]);

  // 组件卸载时兜底清理可能存在的拖拽监听
  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  // 打开生命周期：重置临时状态、加载偏好、自动聚焦、后台无条件刷新 store 数据（I-1）与关面板清拖拽（I-5）
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    const prevWorkspaceId = prevWorkspaceIdRef.current;
    prevOpenRef.current = open;
    prevWorkspaceIdRef.current = workspaceId;
    if (!open) {
      // 常驻挂载的发起器在拖拽中途关闭时主动解绑 window 监听，防止泄漏（I-5）
      dragCleanupRef.current?.();
      dragStartRef.current = null;
      setPreviewHeight(null);
      return;
    }

    if (!wasOpen) {
      setQuery('');
      setTab('recommended');
      setActiveKey(null);
      setSelection({ ids: [], leaderId: null });
      setTitleOpen(false);
      setTitle('');
      setNotJoinedExpanded(false);
      setJoiningDefId(null);
      setTeamDialogOpen(false);
      setTeamDialogFromSelection(false);
      setPinHint(null);
      setError(null);
      setSubmitting(false);
      setPreviewHeight(null);
      // 「运行在」每次打开都重置为「本机」（远端运行花的是另一台机器的资源，每次都要显式选）
      setRunOn(null);
    }

    setPrefs(loadLauncherPrefs(workspaceId));

    if (workspaceId && (!wasOpen || prevWorkspaceId !== workspaceId)) {
      // 每次打开或切换工作空间均无条件后台静默刷新：先渲染缓存列表，同时同步插件启停后的最新可用性（I-1）
      void loadMembers(workspaceId);
      void loadTeams(workspaceId);
      void loadDefinitions(workspaceId);
    }

    searchInputRef.current?.focus();
  }, [open, workspaceId, loadMembers, loadTeams, loadDefinitions]);

  // 现算全部展示集合（含插件总闸读时过滤）
  const collections = useMemo(
    () =>
      resolveLauncherCollections({
        members,
        teams,
        definitions,
        defaultAgentInstanceId,
        prefs,
      }),
    [members, teams, definitions, defaultAgentInstanceId, prefs],
  );

  // 可用智能体名称索引（供已选胶囊带与底栏使用，确保不可用成员自动剔除）
  const availAgentMap = useMemo(() => {
    const map = new Map<string, ResolvedLauncherItem>();
    for (const a of collections.agents) {
      if (a.preset.kind === 'agent') {
        map.set(a.preset.instanceId, a);
      }
    }
    return map;
  }, [collections.agents]);

  // 有效已选列表与有效主 Agent（不变量：leader 必落在有效已选列表内）
  const effectiveSelectedIds = useMemo(
    () => (isSwitch ? [] : selectedIds.filter((id) => availAgentMap.has(id))),
    [isSwitch, selectedIds, availAgentMap],
  );
  const selectedIdSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds]);
  const effectiveLeaderId =
    leaderId && selectedIdSet.has(leaderId) ? leaderId : (effectiveSelectedIds[0] ?? null);
  const effectiveLeaderName = effectiveLeaderId
    ? (availAgentMap.get(effectiveLeaderId)?.name ?? '')
    : '';
  const isMultiSelect = !isSwitch && effectiveSelectedIds.length > 0;
  const isSearching = query.trim().length > 0;

  // 搜索结果（裁定 D3：包含可用团队 + 可用智能体 + 常用/最近中的有效临时组合）
  const searchResult = useMemo(
    () => (isSearching ? searchLauncherItems(collections.searchablePool, query) : null),
    [isSearching, collections.searchablePool, query],
  );

  // 当前视图按视觉顺序列出的全部可键盘导航行
  const visibleRows = useMemo<DisplayRowEntry[]>(() => {
    if (isSearching && searchResult) {
      return searchResult.items.map((hit) => ({
        item: hit.item,
        nameRanges: hit.nameRanges,
        descRanges: hit.descRanges,
        showDesc: true,
        showTime: false,
      }));
    }
    if (tab === 'recommended') {
      return [
        ...collections.pinned.map((item) => ({ item, showDesc: false, showTime: false })),
        ...collections.recent.map((item) => ({ item, showDesc: false, showTime: true })),
        ...collections.recommendedFillTeams.map((item) => ({
          item,
          showDesc: false,
          showTime: false,
        })),
        ...collections.recommendedFillAgents.map((item) => ({
          item,
          showDesc: false,
          showTime: false,
        })),
      ];
    }
    if (tab === 'team') {
      return collections.teams.map((item) => ({ item, showDesc: true, showTime: false }));
    }
    return collections.agents.map((item) => ({ item, showDesc: true, showTime: false }));
  }, [isSearching, searchResult, tab, collections]);

  // 有效高亮行（若 activeKey 不在当前可见列表中，回落首项）
  const effectiveActiveKey = useMemo(() => {
    if (activeKey && visibleRows.some((r) => r.item.key === activeKey)) {
      return activeKey;
    }
    return visibleRows[0]?.item.key ?? null;
  }, [activeKey, visibleRows]);

  const activeEntry = useMemo(
    () => visibleRows.find((r) => r.item.key === effectiveActiveKey) ?? null,
    [visibleRows, effectiveActiveKey],
  );

  // 切换分段（将焦点交回搜索框，确保后续 ArrowDown / Enter 始终作用于列表而非 Segmented）
  const handleTabChange = useCallback((nextTab: LauncherTab): void => {
    setTab(nextTab);
    setQuery('');
    setActiveKey(null);
    searchInputRef.current?.focus();
  }, []);

  // 切换多选成员（单一原子态维护 leader 不变量，I-4）
  const toggleSelectMember = useCallback(
    (instanceId: string): void => {
      if (isSwitch) return;
      setSelection((prev) => {
        const exists = prev.ids.includes(instanceId);
        if (exists) {
          const nextIds = prev.ids.filter((id) => id !== instanceId);
          const nextLeader =
            prev.leaderId === instanceId ? (nextIds[0] ?? null) : prev.leaderId;
          return { ids: nextIds, leaderId: nextLeader };
        }
        return {
          ids: [...prev.ids, instanceId],
          leaderId: prev.leaderId ?? instanceId,
        };
      });
    },
    [isSwitch],
  );

  // 切换常用置顶（传入含停用插件成员/团队的全量现存 id，仅清理彻底删除的孤立置顶，I-7）
  const handleTogglePin = useCallback(
    (item: ResolvedLauncherItem): void => {
      if (!workspaceId) return;
      const liveIds = {
        memberIds: new Set(members.map((m) => m.instanceId)),
        teamIds: new Set(teams.map((t) => t.id)),
      };
      const res = togglePinnedPreset(workspaceId, item.preset, Date.now(), liveIds);
      if (res.limitReached) {
        setPinHint('常用最多置顶 6 项，请先取消一项');
        return;
      }
      setPinHint(null);
      setPrefs(res.prefs);
    },
    [workspaceId, members, teams],
  );

  // 提交单目标（create 或 switch 模式共用）
  const handleSubmitTarget = useCallback(
    async (target: CollabTarget): Promise<void> => {
      if (submitting) return;
      setSubmitting(true);
      setError(null);
      try {
        if (isSwitch) {
          if (!onPickTarget) return;
          const ok = await onPickTarget(target);
          if (ok) {
            onClose();
          } else {
            setError(useSessionStore.getState().error ?? '切换会话对象失败');
          }
          return;
        }
        if (!workspaceId) {
          setError('无激活工作空间');
          return;
        }
        const trimmedTitle = title.trim() || undefined;
        // 远端会话步 3（设计 §5.1）：选了「运行在」节点 → 提交走 session.createRemote
        //（nodeId / groupId 取自候选，主进程复核）；失败原话显示在错误行、面板不关
        let ok: boolean;
        if (runOn !== null) {
          // 第 6 参 = 本地归组（分组右键入口的 targetGroupId；第 5 参是 hub 组 id，两套不同）。
          // 缺它时分组右键建会 + 选远端节点的组合下，面板显示「将归入分组：X」而会话不进组
          ok = await createRemoteSession(
            workspaceId,
            trimmedTitle,
            target,
            runOn.nodeId,
            runOn.groupId,
            // 终审修复 C4：|| 归一——targetGroupId 为空串时按未归组发（?? 会把空串原样传）
            targetGroupId || undefined,
          );
        } else if (targetGroupId) {
          ok = await createCollabSession(workspaceId, trimmedTitle, target, targetGroupId);
        } else {
          ok = await createCollabSession(workspaceId, trimmedTitle, target);
        }
        if (ok) {
          onClose();
        } else {
          setError(useSessionStore.getState().error ?? '创建会话失败');
        }
      } catch (err) {
        const fallback = isSwitch ? '切换会话对象失败' : '创建会话失败';
        setError(err instanceof Error && err.message ? err.message : fallback);
      } finally {
        setSubmitting(false);
      }
    },
    [
      submitting,
      isSwitch,
      onPickTarget,
      onClose,
      workspaceId,
      title,
      targetGroupId,
      createCollabSession,
      runOn,
      createRemoteSession,
    ],
  );

  // 提交多选协作班底
  const handleSubmitMultiSelect = useCallback(async (): Promise<void> => {
    if (effectiveSelectedIds.length === 0 || !effectiveLeaderId) return;
    const target: CollabTarget =
      effectiveSelectedIds.length === 1
        ? { type: 'agent', instanceId: effectiveSelectedIds[0]! }
        : {
            type: 'members',
            instanceIds: [...effectiveSelectedIds],
            leaderInstanceId: effectiveLeaderId,
          };
    await handleSubmitTarget(target);
  }, [effectiveSelectedIds, effectiveLeaderId, handleSubmitTarget]);

  // 行点击语义（spec §3.2 & 裁定 D3）
  const handleRowClick = useCallback(
    (item: ResolvedLauncherItem): void => {
      if (isSwitch) {
        void handleSubmitTarget(targetFromPreset(item.preset));
        return;
      }
      if (isMultiSelect && item.kind === 'agent' && item.preset.kind === 'agent') {
        toggleSelectMember(item.preset.instanceId);
        return;
      }
      // 单选态任意行，或多选态下的团队/组合行（裁定 D3）：直接发起并关闭
      void handleSubmitTarget(targetFromPreset(item.preset));
    },
    [isSwitch, isMultiSelect, toggleSelectMember, handleSubmitTarget],
  );

  // 展开/收起自定义标题框
  const handleToggleTitle = useCallback((): void => {
    setTitleOpen((prev) => {
      const next = !prev;
      if (next) {
        queueMicrotask(() => titleInputRef.current?.focus());
      }
      return next;
    });
  }, []);

  // 未加入定义就近加入工作空间
  const handleJoinDefinition = useCallback(
    async (defId: string): Promise<void> => {
      if (!workspaceId || joiningDefId !== null) return;
      setJoiningDefId(defId);
      setError(null);
      try {
        await addMember(workspaceId, defId);
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setJoiningDefId(null);
      }
    },
    [workspaceId, joiningDefId, addMember],
  );

  // 原地新建团队完成回调（裁定 D1：清空多选 → 刷新团队 → 切到团队页 → 高亮新团）
  const handleTeamCreated = useCallback(
    (newTeamId: string): void => {
      if (workspaceId) {
        void loadTeams(workspaceId);
      }
      setSelection({ ids: [], leaderId: null });
      setQuery('');
      setTab('team');
      setActiveKey(`team:${newTeamId}`);
      queueMicrotask(() => searchInputRef.current?.focus());
    },
    [workspaceId, loadTeams],
  );

  // 键盘导航与快捷键（TeamDialog 打开时完全让位，确保 Esc 层级正确；「运行在」菜单开着时
  // 同样完全让位——Tab / ↑↓ 归菜单的焦点移动，键盘用户才能进菜单项）
  useEffect(() => {
    if (!open || teamDialogOpen || runOnMenuOpen) return;

    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (isSearching) {
          setQuery('');
          searchInputRef.current?.focus();
        } else {
          onClose();
        }
        return;
      }

      const targetEl = e.target instanceof Element ? e.target : null;
      const inTitleInput = targetEl === titleInputRef.current;
      const closestButton = targetEl?.closest('button') ?? null;
      const closestRole = closestButton?.getAttribute('role');
      // 仅对动作按钮（存为团队… / 清空 / 自定义标题 / 图钉 / 加入等）保留原生 Space / Enter 激活；
      // 豁免 role="checkbox" / role="radio" 防止聚焦在勾选框或分段按钮上时按 Enter 误反选或失灵
      const isActionButton =
        closestButton !== null && closestRole !== 'checkbox' && closestRole !== 'radio';

      if (e.key === 'Tab' && !isSearching && !inTitleInput) {
        e.preventDefault();
        const idx = TAB_ORDER.indexOf(tab);
        const delta = e.shiftKey ? -1 : 1;
        const nextTab = TAB_ORDER[(idx + delta + TAB_ORDER.length) % TAB_ORDER.length]!;
        handleTabChange(nextTab);
        return;
      }

      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !inTitleInput) {
        if (e.defaultPrevented || visibleRows.length === 0) return;
        e.preventDefault();
        const curIdx = visibleRows.findIndex((r) => r.item.key === effectiveActiveKey);
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        const nextIdx =
          curIdx === -1
            ? 0
            : (curIdx + delta + visibleRows.length) % visibleRows.length;
        const nextKey = visibleRows[nextIdx]!.item.key;
        setActiveKey(nextKey);
        rowRefs.current.get(nextKey)?.scrollIntoView?.({ block: 'nearest' });
        return;
      }

      if (e.key === ' ' && !isSwitch && !inTitleInput) {
        if (isActionButton) return;
        const inNonEmptySearch = targetEl === searchInputRef.current && isSearching;
        if (!inNonEmptySearch && activeEntry?.item.preset.kind === 'agent') {
          e.preventDefault();
          toggleSelectMember(activeEntry.item.preset.instanceId);
        }
        return;
      }

      if (e.key === 'Enter') {
        if (submitting) return;
        if ((e.metaKey || e.ctrlKey) && isMultiSelect) {
          e.preventDefault();
          void handleSubmitMultiSelect();
          return;
        }
        if (isActionButton) return;

        if (isMultiSelect) {
          e.preventDefault();
          void handleSubmitMultiSelect();
          return;
        }
        if (activeEntry) {
          e.preventDefault();
          void handleSubmitTarget(targetFromPreset(activeEntry.item.preset));
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    open,
    teamDialogOpen,
    runOnMenuOpen,
    onClose,
    isSearching,
    tab,
    handleTabChange,
    visibleRows,
    effectiveActiveKey,
    isSwitch,
    activeEntry,
    toggleSelectMember,
    submitting,
    isMultiSelect,
    handleSubmitMultiSelect,
    handleSubmitTarget,
  ]);

  // 底缘拖拽调高（对齐 Sidebar.tsx 的 pointer-drag 契约 + try/catch jsdom 守卫）
  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (isSwitch) return;
    // 起拖时的有效上限（= 渲染阶段给面板的 maxHeight：存储值按当前视口钳制）
    const startCap = clampLauncherHeightForViewport(launcherHeight, window.innerHeight);
    // 量取实测渲染高度；jsdom 不做布局读数为 0，量不到按「撑满上限」处理、基线回落到上限（I-6）
    const measured = panelRef.current?.getBoundingClientRect().height ?? 0;
    // 面板只设 maxHeight 不设固定 height：内容撑满上限时高度 = 上限，拖动上限上下都看得见；
    // 内容更矮时高度 = 内容自然高度，只有把上限压到内容高度以下才看得见（N-1）。
    const fillsCap = !(measured > 0) || measured >= startCap - CAP_FILL_TOLERANCE_PX;
    const startHeight = fillsCap ? startCap : measured;
    dragStartRef.current = { y: e.clientY, height: startHeight, cap: startCap, fillsCap };
    lastYRef.current = e.clientY;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* jsdom: setPointerCapture 未实现 */
    }

    const clampDrag = (h: number): number => {
      const maxH = Math.max(
        LAUNCHER_HEIGHT_MIN,
        Math.round(window.innerHeight) - LAUNCHER_HEIGHT_VIEWPORT_MARGIN,
      );
      return Math.min(maxH, Math.max(LAUNCHER_HEIGHT_MIN, Math.round(h)));
    };

    // 位移 delta 若落库会得到的上限。内容没撑满且上限没被压到内容高度以下时面板看不出变化，
    // 预览停在起拖时的上限（与未拖拽时逐像素一致），不跟着手走
    const targetFor = (start: LauncherDragStart, delta: number): number => {
      const target = clampDrag(start.height + delta);
      return start.fillsCap || target < start.height ? target : start.cap;
    };

    let moved = false;

    const onMove = (ev: PointerEvent): void => {
      const start = dragStartRef.current;
      if (!start) return;
      if (ev.clientY !== start.y) {
        moved = true;
      }
      if (!moved) return;
      lastYRef.current = ev.clientY;
      setPreviewHeight(targetFor(start, ev.clientY - start.y));
    };

    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      dragCleanupRef.current = null;
    };

    const finish = (): void => {
      cleanup();
      const start = dragStartRef.current;
      dragStartRef.current = null;
      setPreviewHeight(null);
      if (!start || !moved) return;
      const target = clampDrag(start.height + lastYRef.current - start.y);
      // 只有看得见的位移才落库（N-1，反目标「轻点拖拽手柄就覆写持久化高度」同族）：
      // 内容撑满上限 → 上限变了面板就变；内容更矮 → 只有上限被压到内容高度以下才看得见，
      // 向下拖放大不了面板，持久化高度原样保留
      const visibleChange = start.fillsCap ? target !== start.height : target < start.height;
      if (visibleChange) {
        setLauncherHeight(target);
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  // 分段选项（复用到 Segmented 原子件）
  const segmentedOptions = useMemo<readonly SegmentedOption<LauncherTab>[]>(
    () => [
      { value: 'recommended', label: '推荐' },
      {
        value: 'team',
        label: (
          <>
            团队{' '}
            <span className="text-[12px] font-normal opacity-75">{collections.teams.length}</span>
          </>
        ),
      },
      {
        value: 'agent',
        label: (
          <>
            智能体{' '}
            <span className="text-[12px] font-normal opacity-75">{collections.agents.length}</span>
          </>
        ),
      },
    ],
    [collections.teams.length, collections.agents.length],
  );

  if (!open) return null;

  // 尺寸与视口钳制定位计算
  const targetWidth = isSwitch ? SWITCH_PANEL_WIDTH : CREATE_PANEL_WIDTH;
  const panelWidth = Math.min(targetWidth, Math.max(240, viewport.width - VIEWPORT_PADDING * 2));
  const clampedMaxHeight = isSwitch
    ? Math.min(SWITCH_PANEL_MAX_HEIGHT, Math.max(240, viewport.height - 32))
    : previewHeight ?? clampLauncherHeightForViewport(launcherHeight, viewport.height);

  const panelLeft = anchorRect
    ? Math.min(
        Math.max(VIEWPORT_PADDING, anchorRect.left),
        Math.max(VIEWPORT_PADDING, viewport.width - panelWidth - VIEWPORT_PADDING),
      )
    : Math.max(VIEWPORT_PADDING, Math.round((viewport.width - panelWidth) / 2));

  const rawTop = anchorRect ? anchorRect.bottom + 4 : CENTERED_TOP_OFFSET;
  const panelTop = Math.max(
    VIEWPORT_PADDING,
    Math.min(rawTop, Math.max(VIEWPORT_PADDING, viewport.height - clampedMaxHeight - VIEWPORT_PADDING)),
  );

  const now = Date.now();

  const renderRow = (entry: DisplayRowEntry): ReactElement => {
    const item = entry.item;
    const isSelected =
      !isSwitch && item.preset.kind === 'agent' && selectedIdSet.has(item.preset.instanceId);
    return (
      <LauncherRow
        key={item.key}
        entry={entry}
        isSwitch={isSwitch}
        isSearching={isSearching}
        isActive={item.key === effectiveActiveKey}
        isMultiSelect={isMultiSelect}
        isSelected={isSelected}
        isCurrentSwitchTarget={isSwitch && currentTargetKey === item.key}
        now={now}
        onSelectRef={(el) => {
          if (el) rowRefs.current.set(item.key, el);
          else rowRefs.current.delete(item.key);
        }}
        onMouseEnter={() => setActiveKey(item.key)}
        onClick={() => handleRowClick(item)}
        onToggleSelect={toggleSelectMember}
        onTogglePin={handleTogglePin}
      />
    );
  };

  const renderSectionHeader = (label: string, hint?: string): ReactElement => (
    <div className="flex items-center justify-between gap-2 px-2 pb-0.5 pt-1.5 text-[11px] font-semibold leading-4 text-tertiary">
      <span>{label}</span>
      {hint && <span className="font-normal">{hint}</span>}
    </div>
  );

  const emptyMembersMessage = allMembersUnavailable(members)
    ? `${NO_AVAILABLE_MEMBERS_LEAD}，请先到「智能体」页添加`
    : '当前工作空间暂无智能体成员，请先到「智能体」页添加';

  const content = (
    <>
      {/* 透明点击外部遮罩（z-40，不盖暗色背景） */}
      <div
        data-testid="session-launcher-backdrop"
        className="fixed inset-0 z-40"
        onClick={onClose}
        aria-hidden
      />

      {/* 发起器浮层面板（z-50） */}
      <div
        ref={panelRef}
        role="dialog"
        aria-label={isSwitch ? '切换会话对象' : '新建会话'}
        data-testid="session-launcher"
        className={cn(
          'fixed z-50 flex flex-col overflow-hidden rounded-[10px] border border-strong bg-surface-1 text-primary shadow-xl',
          previewHeight !== null && 'select-none',
        )}
        style={{
          left: panelLeft,
          top: panelTop,
          width: panelWidth,
          maxHeight: clampedMaxHeight,
        }}
      >
        {/* 分组右键建会顶部提示 */}
        {!isSwitch && targetGroupName && (
          <div className="flex shrink-0 items-center gap-1.5 border-b border-subtle bg-surface-2 px-3 py-1 text-[11px] text-secondary">
            <FolderPlus
              size={12}
              strokeWidth={1.75}
              className="shrink-0 text-accent-600 dark:text-accent-300"
              aria-hidden
            />
            <span className="truncate">将归入分组：{targetGroupName}</span>
          </div>
        )}

        {/* 1. 顶部搜索框（固定，min-h 43px；容器 focus-within 描边替代裸 input 外轮廓，QA-2） */}
        <div className="flex min-h-[43px] shrink-0 items-center gap-2 border-b border-subtle px-3 py-2.5 transition-colors focus-within:border-focus">
          <Search size={15} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveKey(null);
            }}
            placeholder={
              isSwitch ? '搜索要切换到的智能体或团队…' : '搜索智能体、团队或最近使用的组合…'
            }
            aria-label={isSwitch ? '搜索要切换到的智能体或团队' : '搜索智能体、团队或最近使用的组合'}
            className="min-w-0 flex-1 bg-transparent text-[13.5px] text-primary placeholder:text-tertiary outline-none focus-visible:outline-none"
          />
          {query.length > 0 && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => {
                setQuery('');
                searchInputRef.current?.focus();
              }}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-tertiary transition-colors hover:bg-surface-3 hover:text-primary"
            >
              <X size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
            </button>
          )}
          <kbd className="shrink-0 whitespace-nowrap rounded border border-subtle bg-surface-2 px-1.5 py-px font-mono text-[10.5px] leading-[1.3] text-tertiary">
            Esc
          </kbd>
        </div>

        {/* 可选自定义标题输入行（仅 create 模式、点击「自定义标题 ▸」后展开，切多选时保持展开） */}
        {!isSwitch && titleOpen && (
          <div className="flex shrink-0 items-center gap-2 border-b border-subtle bg-surface-2 px-3 py-1.5">
            <label
              htmlFor="session-launcher-title-input"
              className="shrink-0 text-[11.5px] font-medium text-secondary"
            >
              会话标题
            </label>
            <input
              id="session-launcher-title-input"
              ref={titleInputRef}
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="留空则动态命名（按首条消息自动命名）"
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-primary placeholder:text-tertiary outline-none"
            />
          </div>
        )}

        {/* 2. 分段过滤条（固定）。定值 9：原右侧三态元素改左对齐、紧跟 Segmented（不再
            justify-between），「运行在」ml-auto 贴右——仅 create 模式渲染（switch 只快切、
            不建会话） */}
        <div
          data-testid="launcher-filter-bar"
          className={cn(
            'flex shrink-0 items-center gap-2 border-b border-subtle px-2.5 py-1.5',
            isSwitch && 'justify-between',
          )}
        >
          <Segmented
            aria-label="发起器分类"
            options={segmentedOptions}
            value={tab}
            onChange={handleTabChange}
            className={cn('transition-opacity', isSearching && 'opacity-45')}
          />

          {isSearching ? (
            <span className="shrink-0 whitespace-nowrap text-[11px] text-tertiary">
              在全部 {collections.searchablePool.length} 项里搜
            </span>
          ) : isMultiSelect ? (
            <button
              type="button"
              aria-expanded={titleOpen}
              onClick={handleToggleTitle}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11.5px] text-secondary transition-colors hover:text-primary"
            >
              <span>自定义标题</span>
              <span aria-hidden>{titleOpen ? '▾' : '▸'}</span>
            </button>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] text-tertiary">
              <kbd className="rounded border border-subtle bg-surface-2 px-1.5 py-px font-mono text-[10.5px] leading-[1.3]">
                Tab
              </kbd>
              <span>切换</span>
            </span>
          )}

          {!isSwitch && (
            <div className="ml-auto shrink-0">
              <RunOnPicker
                candidates={runOnCandidates}
                workspaceName={workspace?.name ?? ''}
                value={runOn}
                onChange={setRunOn}
                onMenuOpenChange={setRunOnMenuOpen}
              />
            </div>
          )}
        </div>

        {/* 2b. 「运行在」提示行（定值 10，选了子节点才出现）：px 12 py 4、11px、
            bg-surface-2、下边框；Monitor 12 取强调色 */}
        {!isSwitch && runOn !== null && (
          <div
            data-testid="launcher-run-on-hint"
            className="flex shrink-0 items-center gap-1.5 border-b border-subtle bg-surface-2 px-3 py-1 text-[11px] leading-4 text-secondary"
          >
            <Monitor
              size={12}
              strokeWidth={1.75}
              className="shrink-0 text-accent-600 dark:text-accent-300"
              aria-hidden
            />
            <span className="truncate">
              将在 {runOn.nodeName} 的「{workspace?.name ?? ''}」上运行 · 使用该节点的模型与文件
            </span>
          </div>
        )}

        {/* 3. 多选已选胶囊带（条件固定显示） */}
        {isMultiSelect && (
          <div
            data-testid="launcher-selected-band"
            className="flex min-h-[36px] shrink-0 flex-wrap items-center gap-1.5 border-b border-subtle bg-surface-1 px-2.5 py-1.5"
          >
            {effectiveSelectedIds.map((id) => {
              const agent = availAgentMap.get(id);
              if (!agent) return null;
              const isLeader = effectiveLeaderId === id;
              return (
                <span
                  key={id}
                  className={cn(
                    'inline-flex h-6 items-center gap-1 rounded-full border pl-2 pr-1 text-[11.5px] whitespace-nowrap',
                    isLeader
                      ? 'border-accent-500/35 bg-surface-active font-medium text-accent-600 dark:text-accent-300'
                      : 'border-subtle bg-surface-2 text-secondary',
                  )}
                >
                  <button
                    type="button"
                    aria-label={`设 ${agent.name} 为主 Agent`}
                    title={isLeader ? '当前主 Agent' : '点击设为主 Agent'}
                    onClick={() => setSelection((prev) => ({ ...prev, leaderId: id }))}
                    className="inline-flex items-center gap-1 transition-opacity hover:opacity-80"
                  >
                    {isLeader && (
                      <Crown size={11} strokeWidth={1.75} className="shrink-0" aria-hidden />
                    )}
                    <span>{agent.name}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`移出 ${agent.name}`}
                    title={`移出 ${agent.name}`}
                    onClick={() => toggleSelectMember(id)}
                    className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-tertiary transition-colors hover:bg-surface-3 hover:text-primary"
                  >
                    <X size={11} strokeWidth={1.75} className="shrink-0" aria-hidden />
                  </button>
                </span>
              );
            })}
            {effectiveSelectedIds.length >= 2 && (
              <span className="ml-auto whitespace-nowrap pl-2 text-[11px] text-tertiary">
                点胶囊设为主 Agent
              </span>
            )}
          </div>
        )}

        {/* 4. 唯一可滚动列表区 */}
        <div
          role="listbox"
          data-testid="launcher-list"
          className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5"
        >
          {isSearching && searchResult ? (
            <div className="flex flex-col gap-0.5">
              {searchResult.items.length === 0 ? (
                <div className="px-3 py-8 text-center text-xs text-tertiary">
                  未找到匹配的智能体、团队或组合
                </div>
              ) : (
                <>
                  {visibleRows.map(renderRow)}
                  {searchResult.truncated && (
                    <div className="px-2 py-1.5 text-center text-[11px] text-tertiary">
                      显示前 10 条，继续输入以缩小范围
                    </div>
                  )}
                </>
              )}
            </div>
          ) : tab === 'recommended' ? (
            <div className="flex flex-col gap-1">
              {collections.pinned.length > 0 && (
                <div className="flex flex-col gap-0.5">
                  {renderSectionHeader('常用', '点行尾图钉置顶 / 取消')}
                  {collections.pinned.map((item) =>
                    renderRow({ item, showDesc: false, showTime: false }),
                  )}
                </div>
              )}

              {collections.recent.length > 0 && (
                <div className="flex flex-col gap-0.5">
                  {renderSectionHeader('最近使用', '自动记录 · 最多 5 个')}
                  {collections.recent.map((item) =>
                    renderRow({ item, showDesc: false, showTime: true }),
                  )}
                </div>
              )}

              {collections.recommendedFillTeams.length > 0 && (
                <div className="flex flex-col gap-0.5">
                  {renderSectionHeader('团队')}
                  {collections.recommendedFillTeams.map((item) =>
                    renderRow({ item, showDesc: false, showTime: false }),
                  )}
                </div>
              )}

              {collections.recommendedFillAgents.length > 0 && (
                <div className="flex flex-col gap-0.5">
                  {renderSectionHeader('智能体')}
                  {collections.recommendedFillAgents.map((item) =>
                    renderRow({ item, showDesc: false, showTime: false }),
                  )}
                </div>
              )}

              {visibleRows.length === 0 && (
                <div className="px-3 py-8 text-center text-xs text-tertiary">
                  {emptyMembersMessage}
                </div>
              )}
            </div>
          ) : tab === 'team' ? (
            <div className="flex flex-col gap-0.5">
              {visibleRows.length > 0 ? (
                visibleRows.map(renderRow)
              ) : (
                <div className="flex flex-col items-center gap-2.5 px-3 py-8 text-center">
                  <div className="text-xs text-tertiary">当前工作空间暂无可用团队</div>
                  {!isSwitch && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setTeamDialogFromSelection(false);
                        setTeamDialogOpen(true);
                      }}
                    >
                      <Plus size={13} strokeWidth={1.75} className="shrink-0" aria-hidden />
                      新建团队
                    </Button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {visibleRows.map(renderRow)}

              {visibleRows.length === 0 && collections.notJoinedDefs.length === 0 && (
                <div className="px-3 py-8 text-center text-xs text-tertiary">
                  {emptyMembersMessage}
                </div>
              )}

              {/* 已启用、未加入本工作空间的智能体折叠底行（仅 create 模式） */}
              {!isSwitch && collections.notJoinedDefs.length > 0 && (
                <div className="mt-1 border-t border-subtle pt-1">
                  <button
                    type="button"
                    aria-expanded={notJoinedExpanded}
                    onClick={() => setNotJoinedExpanded((prev) => !prev)}
                    className="flex min-h-[36px] w-full items-center gap-1.5 rounded-md px-2 py-[7px] text-left text-xs text-tertiary transition-colors hover:bg-surface-2 hover:text-secondary"
                  >
                    <Plus size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
                    <span className="truncate">
                      另有 {collections.notJoinedDefs.length} 个已启用、未加入本工作空间的智能体
                    </span>
                    {notJoinedExpanded ? (
                      <ChevronDown
                        size={13}
                        strokeWidth={1.75}
                        className="ml-auto shrink-0"
                        aria-hidden
                      />
                    ) : (
                      <ChevronRight
                        size={13}
                        strokeWidth={1.75}
                        className="ml-auto shrink-0"
                        aria-hidden
                      />
                    )}
                  </button>

                  {notJoinedExpanded && (
                    <div className="mt-0.5 flex flex-col gap-0.5 pl-1">
                      {collections.notJoinedDefs.map((def) => (
                        <div
                          key={def.id}
                          className="flex min-h-[36px] items-center gap-2 rounded-md px-2 py-1.5 hover:bg-surface-2"
                        >
                          <span
                            className="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md border border-subtle bg-surface-2 text-[13px]"
                            aria-hidden
                          >
                            {def.iconEmoji || (
                              <Bot
                                size={13}
                                strokeWidth={1.75}
                                className="shrink-0 text-accent-600 dark:text-accent-300"
                                aria-hidden
                              />
                            )}
                          </span>
                          <span className="max-w-[150px] shrink truncate text-[13px] font-medium text-primary">
                            {def.name}
                          </span>
                          {def.description && (
                            <span
                              className="min-w-0 flex-1 truncate text-[11.5px] text-tertiary"
                              title={def.description}
                            >
                              {def.description}
                            </span>
                          )}
                          <button
                            type="button"
                            aria-label={`加入 ${def.name}`}
                            disabled={joiningDefId !== null}
                            onClick={() => void handleJoinDefinition(def.id)}
                            className="ml-auto shrink-0 rounded px-2 py-0.5 text-xs font-medium text-accent-600 transition-colors hover:bg-surface-active disabled:opacity-50 dark:text-accent-300"
                          >
                            {joiningDefId === def.id ? '加入中…' : '+ 加入'}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 置顶上限或错误轻量提示条（固定在底栏上方） */}
        {pinHint && (
          <div className="shrink-0 border-t border-subtle bg-status-warning-tint px-3.5 py-1.5 text-xs text-status-warning">
            {pinHint}
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="shrink-0 border-t border-subtle bg-status-error-tint px-3.5 py-1.5 text-xs text-status-error"
          >
            {error}
          </div>
        )}

        {/* 5. 底部操作栏（固定，min-h 45px，bg-surface-2） */}
        <div className="flex min-h-[45px] shrink-0 items-center justify-between gap-2 border-t border-subtle bg-surface-2 px-3.5 py-2 text-[11.5px] text-tertiary">
          {isSwitch ? (
            <>
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-subtle bg-surface-1 px-1 text-[10px]">↑↓</kbd>
                  选择
                </span>
                <span className="text-disabled">·</span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-subtle bg-surface-1 px-1 text-[10px]">↵</kbd>
                  切换
                </span>
              </span>
              <span className="truncate">仅发出第一条消息前可更换</span>
            </>
          ) : isMultiSelect ? (
            <>
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="truncate text-secondary">
                  已选 {effectiveSelectedIds.length} 人
                  {effectiveSelectedIds.length >= 2 && effectiveLeaderName
                    ? ` · 主 Agent ${effectiveLeaderName}`
                    : ''}
                </span>
                {effectiveSelectedIds.length >= 2 && (
                  <button
                    type="button"
                    onClick={() => {
                      setTeamDialogFromSelection(true);
                      setTeamDialogOpen(true);
                    }}
                    className="shrink-0 whitespace-nowrap text-accent-600 transition-opacity hover:underline dark:text-accent-300"
                  >
                    存为团队…
                  </button>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSelection({ ids: [], leaderId: null });
                  }}
                >
                  清空
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={submitting}
                  onClick={() => void handleSubmitMultiSelect()}
                >
                  <span>
                    {effectiveSelectedIds.length === 1
                      ? '发起会话 (1)'
                      : `发起协作 (${effectiveSelectedIds.length})`}
                  </span>
                  <kbd className="rounded bg-canvas/15 px-1 font-mono text-[10px] text-inverse">
                    ↵
                  </kbd>
                </Button>
              </div>
            </>
          ) : (
            <>
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 whitespace-nowrap">
                  <kbd className="rounded border border-subtle bg-surface-1 px-1 text-[10px]">↑↓</kbd>
                  选择
                </span>
                <span className="text-disabled">·</span>
                <span className="inline-flex items-center gap-1 whitespace-nowrap">
                  <kbd className="rounded border border-subtle bg-surface-1 px-1 text-[10px]">↵</kbd>
                  立即发起
                </span>
                <span className="text-disabled">·</span>
                <span className="inline-flex items-center gap-1 whitespace-nowrap">
                  <kbd className="rounded border border-subtle bg-surface-1 px-1 text-[10px]">
                    Space
                  </kbd>
                  勾选组队
                </span>
              </span>
              <button
                type="button"
                aria-expanded={titleOpen}
                onClick={handleToggleTitle}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-secondary transition-colors hover:text-primary"
              >
                <span>自定义标题</span>
                <span aria-hidden>{titleOpen ? '▾' : '▸'}</span>
              </button>
            </>
          )}
        </div>

        {/* 底缘 4px 拖拽调高手柄（仅 create 模式；对齐 Sidebar.tsx） */}
        {!isSwitch && (
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="调整新建会话面板高度（双击重置默认高度）"
            data-testid="launcher-height-resizer"
            onPointerDown={handleResizePointerDown}
            onDoubleClick={() => resetLauncherHeight()}
            className={cn(
              'h-1 w-full shrink-0 cursor-ns-resize touch-none transition-colors',
              previewHeight !== null ? 'bg-accent-500' : 'bg-transparent hover:bg-accent-500',
            )}
          />
        )}
      </div>

      {/* 原地挂载新建团队弹窗（裁定 D1 & 团队空态新建入口） */}
      {!isSwitch && teamDialogOpen && (
        <TeamDialog
          initialMemberIds={teamDialogFromSelection ? effectiveSelectedIds : undefined}
          initialLeaderId={
            teamDialogFromSelection ? (effectiveLeaderId ?? undefined) : undefined
          }
          onCreated={handleTeamCreated}
          onClose={() => setTeamDialogOpen(false)}
        />
      )}
    </>
  );

  return createPortal(content, document.body);
}
