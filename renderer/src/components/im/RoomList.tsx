// renderer/src/components/im/RoomList.tsx
//
// 2026-10-22 Task 7（spec 2026-10-22 §4，预览 A 三轮批准定值）：
// - 分桶渲染：置顶区（无组头）→ 分组区（组头 + 组内项，组序 = groups position）→
//   未分组项；sessions 数组即主进程全局序，桶内顺序原样保持（不本地 sort）
// - 行内类型图标（deriveSessionType：Zap/Users/ListTodo）；成员身份图标仍全线
//   不渲染（v2.2 语义不变——身份信息在会话面板成员区查看）
// - 置顶行右侧恒显 Pin（10px）；hover 工具条四裸钮（置顶/移动到分组/重命名/解散）
// - 组头：整行组色 tint（rgba .13 浅 / .20 暗，hover 不加深仅浮现操作钮）+
//   ChevronDown/Right 折叠（localStorage 按工作空间持久化）+ Palette·Pencil·Trash2
// - Palette 面板（原地展开，零文字）：6 色板 swatch + 恢复默认（色板[组序 % 6]）
//   + ＋自定义（hex 输入，trim 后 setColor——堵 regex $ 尾换行洞）
// - 搜索拍平态：无组头无置顶区结构，平铺行保留类型图标 + Pin + 组色圆点 + 组名后缀
//
// 既有语义保留：标题搜索过滤 / 重命名 PromptDialog / 解散 ConfirmDialog /
// 空态 EmptyState / 切 workspace 清过滤。写面一律直调 ipc + refreshSessionList
// （不新增 store action，与 rename/delete 先例一致）。
//
// 任务生命周期 v2 Task 23（预览合同 2026-11-13-task-lifecycle-session §2）：
// - 行尾注意力徽标（Badge 同源，#11/#12）：优先级 等待中 N > 运行中（open 周期，
//   C3 徽标修正）> 待验收 > 已提交（executor 侧）> 失败，一行仅显最高一枚；数据源
//   human.store.attentionBySession。（原「验收中」徽标——dispatch 链周期内态、
//   中性——已随「交回即完成」退役：链不再停在 submitted，dispatchSubmitted 删除）
// - 置顶区上方「待处理 N」可折叠分区（#14/#15）：默认展开、折叠经 collapsedIds
//   哨兵 id 持久化；行 = 徽标 + 标题 + 类型图标（裁定：attention 无时间戳，
//   不显示等待时长）；点击走既有 selectSession；空时不渲染、不改下方分桶排序
// - 挂载/切工作区 refreshAttention(workspaceId) + 订阅幂等兜底
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DragEvent as ReactDragEvent } from 'react';
import { useMemo } from 'react';
import { useSessionStore } from '../../stores/session.store';
import { useAgentStore } from '../../stores/agent.store';
import { useTaskStore } from '../../stores/task.store';
import { useHumanStore } from '../../stores/human.store';
import { useUiStore } from '../../stores/ui.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useThemeStore } from '../../stores/theme.store';
import { ipc } from '../../ipc/client';
import { isRemoteSession, remoteOnline } from '../../lib/remote-session';
import { useHubPresence } from '../../lib/use-remote-session-hub';
import { PromptDialog } from '../common/PromptDialog';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { EmptyState } from '../ui/EmptyState';
import { Badge, type BadgeTone } from '../ui/Badge';
import { cn } from '../../lib/cn';
import { fuzzyFilterRecords, type SearchField } from '../../lib/fuzzy-match';
import { deriveSessionType, type SessionType } from '../../lib/session-type';
import { sessionGroupsCollapsedKey } from '../../lib/session-group-prefs';
import {
  groupBorderColor,
  groupDotColor,
  groupTintColor,
  type GroupColorTheme,
} from '../../lib/group-colors';
import { MoveToGroupDialog } from './MoveToGroupDialog';
import { SessionGroupColorPopover } from './SessionGroupColorPopover';
import { BatchSessionContextMenu, GroupContextMenu, SessionContextMenu } from './SessionContextMenu';
import { DefaultAgentPickerDialog } from './DefaultAgentPickerDialog';
import type { SessionAttention, SessionGroupRow, SessionSummary } from '../../ipc/types';
import {
  ChevronDown,
  ChevronRight,
  Crosshair,
  FolderPlus,
  ListTodo,
  MessageSquare,
  Pin,
  Search,
  Users,
  X,
  Zap,
} from 'lucide-react';

const TYPE_ICON: Record<SessionType, { Icon: typeof Zap; label: string }> = {
  quick: { Icon: Zap, label: '快速会话' },
  collab: { Icon: Users, label: '协作会话' },
  task_execution: { Icon: ListTodo, label: '任务执行会话' },
};

/** 「待处理」分区在 collapsedIds 集合中的哨兵 id（复用分组折叠存储键与机制；
 *  组 id 为 G-<seq> 命名空间，双下划线前缀无碰撞） */
const PENDING_SECTION_ID = '__attention__';

/** 会话标题模糊搜索字段配置（spec 2026-12-13 §4.5.2） */
const SESSION_SEARCH_FIELDS = (s: SessionSummary): SearchField[] => [
  { text: s.title, weight: 1, mode: 'fuzzy' },
];

/** 会话注意力徽标（纯派生，预览合同 #11/#12）：一行仅显最高优先一枚 */
interface AttentionBadge {
  tone: BadgeTone;
  text: string;
  /**
   * 优先级序：等待中 0 > 运行中（open 周期）1 > 待验收 2 > 已提交（executor
   * 侧）3 > 失败 4——「待处理」分区内排序键。派发链徽标已随「交回即完成」
   * 退役（dispatchSubmitted 删除）——链不再停在 submitted。
   */
  rank: number;
}

function deriveAttentionBadge(att: SessionAttention): AttentionBadge | null {
  if (att.waiting > 0) return { tone: 'warning', text: `等待中 ${att.waiting}`, rank: 0 };
  if (att.cycleOpen) return { tone: 'success', text: '运行中', rank: 1 };
  if (att.submitted) return { tone: 'accent', text: '待验收', rank: 2 };
  if (att.executorSubmitted) return { tone: 'neutral', text: '已提交', rank: 3 };
  if (att.failed) return { tone: 'error', text: '失败', rank: 4 };
  return null;
}

/** 折叠持久化键：按工作空间隔离（JSON 数组 = 折叠中的组 id 集）；键的单点在 lib/session-group-prefs */
function writeCollapsedIds(workspaceId: string | null, ids: ReadonlySet<string>): void {
  if (!workspaceId) return;
  localStorage.setItem(sessionGroupsCollapsedKey(workspaceId), JSON.stringify([...ids]));
}

function readCollapsed(workspaceId: string | null): Set<string> {
  if (!workspaceId) return new Set();
  try {
    const raw = localStorage.getItem(sessionGroupsCollapsedKey(workspaceId));
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((x): x is string => typeof x === 'string'));
  } catch {
    // localStorage 不可用 / 存量值损坏：按无折叠处理
    return new Set();
  }
}

/** 错误 IPC message 归一（与 handleDissolve 的 alert 文案格式一致） */
function ipcErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// 批量拖影定值（drag-ghost-stack 预览批准）：克隆真实行卡层叠错落
const GHOST_WIDTH_PX = 204;
const GHOST_LAYER_OFFSET_PX = 6;
const GHOST_MAX_LAYERS = 3;

/**
 * 构造批量拖影节点：最多 3 层克隆的真实会话行卡（每层 +6px,+6px 错落、
 * 深层透明 0.8/0.6），N>3 时顶层右上 ×N 徽标。源行不在 DOM（如折叠组内）
 * 的层跳过。节点挂 body 外（setDragImage 栅格化后 dragEnd 移除）。
 */
function buildDragGhost(
  layerSessions: SessionSummary[],
  total: number,
  theme: GroupColorTheme,
): HTMLDivElement {
  const ghost = document.createElement('div');
  ghost.style.cssText = `position:fixed;top:-1000px;left:-1000px;width:${GHOST_WIDTH_PX}px;z-index:9999`;
  layerSessions.slice(-GHOST_MAX_LAYERS).forEach((s, i) => {
    const src = document.querySelector<HTMLElement>(`[data-session-id="${s.id}"]`);
    if (!src) return;
    const wrap = document.createElement('div');
    wrap.style.cssText =
      `position:absolute;left:${GHOST_LAYER_OFFSET_PX * i}px;top:${GHOST_LAYER_OFFSET_PX * i}px;` +
      `width:${GHOST_WIDTH_PX}px;height:36px;border-radius:6px;overflow:hidden;` +
      'background:rgb(var(--surface-1));border:1px solid rgb(var(--border-subtle));' +
      'box-shadow:0 4px 14px rgba(0,0,0,.18);' +
      (i > 0 ? `opacity:${i === 1 ? '0.8' : '0.6'};` : '');
    const clone = src.cloneNode(true) as HTMLElement;
    clone.style.cssText = 'width:100%;height:100%;';
    wrap.appendChild(clone);
    ghost.appendChild(wrap);
  });
  if (total > GHOST_MAX_LAYERS) {
    const badge = document.createElement('div');
    badge.textContent = `×${total}`;
    badge.style.cssText =
      'position:absolute;right:-9px;top:-9px;padding:2px 6px;border-radius:9px;' +
      'background:rgb(var(--border-focus));font:600 10px/-1 system-ui;' +
      `color:${theme === 'dark' ? 'rgb(var(--bg-canvas))' : '#fff'};` +
      'box-shadow:0 2px 6px rgba(0,0,0,.3);';
    ghost.appendChild(badge);
  }
  document.body.appendChild(ghost);
  return ghost;
}

// ─── 会话行 ───────────────────────────────────────────────────────────────────

interface SessionItemProps {
  session: SessionSummary;
  active: boolean;
  theme: GroupColorTheme;
  /** 是否展示组身份（圆点 + 组名后缀）——置顶区行与搜索拍平行为 true（组身份随行走） */
  showGroupBadge: boolean;
  /** 所属组色（查 groups 表；组不可见时 undefined → 不渲染圆点） */
  groupColor: string | undefined;
  /** 组内行（整体卡片内）水平边距 4px；独立行（置顶/未分组/搜索）6px（预览定值） */
  inGroupCard: boolean;
  /** 多选选中态（方案 A：surface-active 底 + 左 2px accent 竖条） */
  selected: boolean;
  /** 会话注意力聚合（human.store.attentionBySession 行；undefined=无信号无徽标） */
  attention: SessionAttention | undefined;
  /** 行点击（含修饰键）：RoomList 内判定 激活/范围选/追加 */
  onRowClick: (mods: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => void;
  /** 右键 → RoomList 开会话菜单（坐标取弹出点） */
  onContextMenu: (e: { clientX: number; clientY: number }) => void;
  onRowDragStart: (e: { dataTransfer: DataTransfer | null }) => void;
  onRowDragEnd: () => void;
  /** D10：执行中（流活跃或关联任务 in_progress/waiting_human）——绿色脉冲点 */
  streaming?: boolean;
  /** D10：有未读消息（lastMessageAt > 本地已读位）——蓝色圆点 */
  unread?: boolean;
}

/** 会话行（2026-10-22 右键菜单改造 · 预览批准定值）：36px 卡片行
 *  （h-9 · mx-1.5/my-0.5 · rounded-md），hover/active 整行圆角底色高亮；
 *  无 hover 工具条——全部操作走右键菜单；类型图标 14px + Pin 10px 徽标 +
 *  圆点 6px 保留（v2.2 图标极简约束）。多选改造：selected 态 + 可拖拽。 */
/** D10 会话行状态信号（2026-11-19）派生：执行中（流/任务）与未读。
 *  远端会话（任务 12，设计 §7.7）：执行中指示只在对端在线时生效——streaming
 *  镜像行在对端离线时照旧存在，脉冲不闪谎报；本机行不受 hub 状态影响
 *  （remoteOnline 对本地会话恒假，先判 isRemote 才不会把本地执行中压掉）。 */
function deriveRowSignals(input: {
  session: SessionSummary;
  streamingSessions: ReadonlySet<string>;
  taskRunningSessionIds: ReadonlySet<string>;
  readAtMap: Readonly<Record<string, number>>;
  /** 列表层的 hub 侧快照（useHubPresence 单次挂载，逐行判定共用） */
  hub: { online: boolean; nodeIds: ReadonlySet<string> };
}): { streaming: boolean; unread: boolean } {
  const { session, streamingSessions, taskRunningSessionIds, readAtMap, hub } = input;
  const running = streamingSessions.has(session.id) || taskRunningSessionIds.has(session.id);
  const streaming =
    running && (!isRemoteSession(session) || remoteOnline(session, hub));
  const unread =
    session.lastMessageAt != null && session.lastMessageAt > (readAtMap[session.id] ?? 0);
  return { streaming, unread };
}

function SessionItem({
  session,
  active,
  theme,
  showGroupBadge,
  groupColor,
  inGroupCard,
  selected,
  attention,
  streaming,
  unread,
  onRowClick,
  onContextMenu,
  onRowDragStart,
  onRowDragEnd,
}: SessionItemProps) {
  const { Icon, label } = TYPE_ICON[deriveSessionType(session)];
  const pinned = session.pinnedAt != null;
  // 徽标恒居行尾（预览合同 #13）；一行仅显最高优先一枚（#12）
  const badge = attention != null ? deriveAttentionBadge(attention) : null;
  // Q7（2026-11-20 拍板）：状态点三层互斥——等待人（琥珀）> 执行中（绿脉冲）>
  // 未读（蓝点）。等待人时执行确已停滞，脉冲让位更真；waiting 计数徽标照常。
  const waitingHuman = attention != null && attention.waiting > 0;
  return (
    <div className={cn('my-0.5', inGroupCard ? 'mx-1' : 'mx-1.5')}>
      <button
        type="button"
        draggable
        onDragStart={onRowDragStart}
        onDragEnd={onRowDragEnd}
        data-session-id={session.id}
        data-selected={selected || undefined}
        onClick={(e) =>
          onRowClick({ shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey })
        }
        onContextMenu={(e) => {
          e.preventDefault();
          onContextMenu(e);
        }}
        className={cn(
          'relative w-full h-9 rounded-md text-left px-2.5 text-[13px] transition-colors flex items-center gap-2',
          active
            ? 'bg-surface-active text-accent-600 dark:text-accent-300'
            : cn('text-secondary hover:bg-surface-3', selected && 'bg-surface-active'),
        )}
      >
        {selected && (
          <span
            data-testid="sel-bar"
            aria-hidden
            className="absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-full bg-accent-500"
          />
        )}
        <span
          role="img"
          aria-label={label}
          title={label}
          className="shrink-0 inline-flex text-tertiary"
        >
          <Icon size={14} strokeWidth={1.75} aria-hidden />
        </span>
        {waitingHuman && (
          <span
            data-testid="row-waiting-dot"
            aria-label="等待你回答"
            title="等待你回答（有未决人工请求）"
            className="h-[7px] w-[7px] shrink-0 rounded-full bg-status-warning"
          />
        )}
        {!waitingHuman && streaming === true && (
          <span
            data-testid="row-streaming-dot"
            aria-label="执行中"
            title="执行中"
            className="h-[7px] w-[7px] shrink-0 rounded-full bg-status-success animate-pulse"
          />
        )}
        {!waitingHuman && streaming !== true && unread === true && (
          <span
            data-testid="row-unread-dot"
            aria-label="有未读消息"
            title="有未读消息"
            className="h-[7px] w-[7px] shrink-0 rounded-full bg-accent-500"
          />
        )}
        <span className="truncate flex-1">{session.title}</span>
        {showGroupBadge && session.groupName && (
          <span className="flex items-center gap-1 shrink-0">
            {groupColor != null && (
              <span
                data-testid="group-dot"
                aria-hidden
                className="h-1.5 w-1.5 rounded-full shrink-0"
                style={{ backgroundColor: groupDotColor(groupColor, theme) }}
              />
            )}
            <span className="text-xs text-tertiary">{session.groupName}</span>
          </span>
        )}
        {pinned && (
          <span
            role="img"
            aria-label="已置顶"
            title={session.groupName ? `已置顶（属于 ${session.groupName}）` : '已置顶'}
            className="shrink-0 inline-flex text-tertiary"
          >
            <Pin size={10} strokeWidth={1.75} aria-hidden />
          </span>
        )}
        {badge != null && (
          <Badge tone={badge.tone} className="shrink-0">
            {badge.text}
          </Badge>
        )}
      </button>
    </div>
  );
}

// ─── 组头 + 色板面板 ──────────────────────────────────────────────────────────

interface GroupHeaderProps {
  group: SessionGroupRow;
  count: number;
  collapsed: boolean;
  theme: GroupColorTheme;
  /** 展开态组头在整体卡片内（tint 顶到卡片内缘，无独立边距/圆角）；折叠态为独立 tint 圆角条 */
  inCard: boolean;
  onToggleCollapsed: () => void;
  /** 右键 → RoomList 开组头菜单 */
  onContextMenu: (e: { clientX: number; clientY: number }) => void;
  /** 折叠态作拖拽放置目标（展开态目标为外层组卡） */
  dropHandlers?: {
    onDragOver: (e: ReactDragEvent<HTMLElement>) => void;
    onDragLeave: (e: ReactDragEvent<HTMLElement>) => void;
    onDrop: (e: ReactDragEvent<HTMLElement>) => void;
  };
  dropHot?: boolean;
}

/** 组头：tint 底色 + 折叠 chevron + 名称 + 计数；hover 操作钮已移除——操作走右键菜单 */
function GroupHeader({
  group,
  count,
  collapsed,
  theme,
  inCard,
  onToggleCollapsed,
  onContextMenu,
  dropHandlers,
  dropHot = false,
}: GroupHeaderProps) {
  return (
    <div
      data-testid="session-group-header"
      role="button"
      tabIndex={0}
      aria-expanded={!collapsed}
      onClick={onToggleCollapsed}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onToggleCollapsed();
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onContextMenu(e);
      }}
      {...(dropHandlers ?? {})}
      className={cn(
        'flex items-center gap-1.5 h-7 px-2.5 cursor-pointer select-none',
        !inCard && 'mx-1.5 my-0.5 rounded-md',
      )}
      style={{
        backgroundColor: groupTintColor(group.color, theme),
        ...(dropHot
          ? { outline: `2px solid ${groupDotColor(group.color, theme)}`, outlineOffset: '-2px' }
          : {}),
      }}
    >
      {collapsed ? (
        <ChevronRight size={12} strokeWidth={1.75} className="text-tertiary shrink-0" aria-hidden />
      ) : (
        <ChevronDown size={12} strokeWidth={1.75} className="text-tertiary shrink-0" aria-hidden />
      )}
      <span className="text-xs font-medium text-secondary truncate">{group.name}</span>
      <span className="text-xs text-tertiary shrink-0">({count})</span>
    </div>
  );
}

// ─── 「待处理」折叠分区（预览合同 #14/#15）──────────────────────────────────

interface PendingSectionProps {
  entries: Array<{ session: SessionSummary; badge: AttentionBadge }>;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onSelect: (sessionId: string) => void;
}

/** 置顶区上方的注意力聚合分区：attention 有信号的会话按徽标优先级序排列，
 *  默认展开、折叠态经 collapsedIds 哨兵 id 持久化；行 = 徽标 + 标题 + 类型
 *  图标收尾（裁定：attention 无时间戳，不显示等待时长）；点击走既有
 *  selectSession。仅顶部附加——不改下方置顶/分组/未分组既有排序。 */
function PendingSection({ entries, collapsed, onToggleCollapsed, onSelect }: PendingSectionProps) {
  return (
    <div
      data-testid="pending-section"
      className="m-1.5 overflow-hidden rounded-lg border border-subtle bg-canvas"
    >
      <button
        type="button"
        data-testid="pending-section-head"
        aria-expanded={!collapsed}
        onClick={onToggleCollapsed}
        className={cn(
          'flex h-7 w-full items-center gap-1.5 bg-surface-1 px-2.5 text-left',
          !collapsed && 'border-b border-subtle',
        )}
      >
        {collapsed ? (
          <ChevronRight size={14} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
        ) : (
          <ChevronDown size={14} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
        )}
        <span className="text-xs font-semibold text-secondary">待处理</span>
        <span className="text-[11px] font-normal text-tertiary">{entries.length}</span>
      </button>
      {!collapsed &&
        entries.map(({ session, badge }) => {
          const { Icon: TypeIcon } = TYPE_ICON[deriveSessionType(session)];
          return (
            <button
              key={session.id}
              type="button"
              data-testid="pending-section-row"
              onClick={() => onSelect(session.id)}
              className="flex h-8 w-full items-center gap-2 px-2.5 text-left hover:bg-surface-3"
            >
              <Badge tone={badge.tone} className="shrink-0">
                {badge.text}
              </Badge>
              <span className="flex-1 truncate text-[12.5px] text-secondary">{session.title}</span>
              <span className="inline-flex shrink-0 text-tertiary">
                <TypeIcon size={14} strokeWidth={1.75} aria-hidden />
              </span>
            </button>
          );
        })}
    </div>
  );
}

// ─── RoomList 主体 ────────────────────────────────────────────────────────────

export function RoomList() {
  const sessions = useSessionStore((s) => s.sessions);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const selectSession = useSessionStore((s) => s.selectSession);
  const loadSessions = useSessionStore((s) => s.loadSessions);
  const refreshSessionList = useSessionStore((s) => s.refreshSessionList);
  const loading = useSessionStore((s) => s.loading);
  const createQuickSession = useSessionStore((s) => s.createQuickSession);
  const cloneSessionWithSameMembers = useSessionStore((s) => s.cloneSessionWithSameMembers);
  const setPendingCreateGroupId = useSessionStore((s) => s.setPendingCreateGroupId);
  const revealSessionId = useSessionStore((s) => s.revealSessionId);
  const setRevealSessionId = useSessionStore((s) => s.setRevealSessionId);
  const workspace = useWorkspaceStore((s) => s.getActive());
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const theme = useThemeStore((s) => s.resolved);
  // D10（2026-11-19）：执行中 = 流活跃 ∪ 关联任务执行态（in_progress /
  // waiting_human——跨本机/远端统一）；未读 = lastMessageAt > 本地已读位。
  // hooks 恒序（rules-of-hooks）：置于组件顶部，任何 early return 之前
  const streamingSessions = useSessionStore((st) => st.streamingSessions);
  const readAtMap = useSessionStore((st) => st.readSeqMap);
  const tasks = useTaskStore((st) => st.tasks);
  const taskRunningSessionIds = useMemo(() => {
    const set = new Set<string>();
    for (const t of tasks) {
      if (t.executionSessionId == null) continue;
      if (t.status === 'in_progress' || t.status === 'waiting_human') set.add(t.executionSessionId);
    }
    return set;
  }, [tasks]);
  // 注意力聚合（徽标 + 待处理分区数据源，T23）
  const attentionBySession = useHumanStore((s) => s.attentionBySession);
  const refreshAttention = useHumanStore((s) => s.refreshAttention);
  const initHumanSubscriptions = useHumanStore((s) => s.initSubscriptions);
  // 远端会话行「执行中」脉冲的 hub 侧快照（任务 12）：列表层挂载一次、逐行判定共用，
  // 不每行一个 hook（lib/use-remote-session-hub 的 useHubPresence）
  const hubPresence = useHubPresence();

  const [renaming, setRenaming] = useState<{ sessionId: string; oldTitle: string } | null>(null);
  // 等待 ConfirmDialog 二次确认的解散目标（null = 对话框未开）
  const [dissolving, setDissolving] = useState<{ sessionId: string; title: string } | null>(null);

  // 标题搜索过滤（spec §3 + 2026-12-13 §4.5.2）：瞬态本地态；空输入保留原序，非空按模糊相关度排序
  const [filter, setFilter] = useState('');
  const q = filter.trim();
  const visibleSessions = useMemo(
    () => (q === '' ? sessions : fuzzyFilterRecords(sessions, q, SESSION_SEARCH_FIELDS).items),
    [sessions, q],
  );

  // 分组 / 折叠 / 弹窗态（Task 7）
  const [groups, setGroups] = useState<SessionGroupRow[]>([]);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const [moving, setMoving] = useState<SessionSummary[] | null>(null);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [renamingGroup, setRenamingGroup] = useState<SessionGroupRow | null>(null);
  const [deletingGroup, setDeletingGroup] = useState<{ group: SessionGroupRow; count: number } | null>(
    null,
  );
  // 换色浮层态（取代旧 paletteFor 行内色板）：目标组 + 弹出坐标
  const [colorPopover, setColorPopover] = useState<{
    group: SessionGroupRow;
    x: number;
    y: number;
  } | null>(null);
  // 分组菜单建会（建后归组）：快速会话走 pendingCreateGroupId + 无默认先弹 Picker；
  // 统一发起器经 ui.store 透传 targetGroupId / targetGroupName，建完自动归组。
  const [quickPickerOpen, setQuickPickerOpen] = useState(false);

  const handleGroupQuickCreate = (group: SessionGroupRow): void => {
    setPendingCreateGroupId(group.id);
    if (workspace?.defaultAgentInstanceId) {
      void createQuickSession(workspace.id);
    } else {
      setQuickPickerOpen(true);
    }
  };

  const handleGroupCollabCreate = (group: SessionGroupRow): void => {
    useUiStore.getState().openSessionLauncher({
      targetGroupId: group.id,
      targetGroupName: group.name,
      anchorRect: null,
    });
  };

  /** 用相同成员新开会话（spec 2026-12-14 §3.4）：挂团会话在冷启动未载入团队时先按需补拉，校验或建会失败弹窗提示原因 */
  const handleCloneSession = async (session: SessionSummary): Promise<void> => {
    const initialAgentState = useAgentStore.getState();
    const needsLoadTeams =
      session.teamId !== null &&
      ((initialAgentState.teamsWorkspaceId !== undefined &&
        initialAgentState.teamsWorkspaceId !== session.workspaceId) ||
        (initialAgentState.teamsWorkspaceId === undefined && initialAgentState.teams.length === 0));
    if (needsLoadTeams) {
      await initialAgentState.loadTeams(session.workspaceId);
    }
    const { members, teams } = useAgentStore.getState();
    const ok = await cloneSessionWithSameMembers(session, members, teams);
    if (!ok) {
      const err = useSessionStore.getState().error;
      if (err) alert(err);
    }
  };
  // 右键菜单态：会话行/组头两类目标 + 弹出坐标（动作复用既有 handler）
  const [menu, setMenu] = useState<
    | { kind: 'session'; session: SessionSummary; x: number; y: number }
    | { kind: 'group'; group: SessionGroupRow; x: number; y: number }
    | { kind: 'batch'; sessions: SessionSummary[]; x: number; y: number }
    | null
  >(null);
  // 多选（2026-10-22 多选+拖拽改造）：selectedIds + 范围选锚点；瞬态不落库
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const [dissolvingBatch, setDissolvingBatch] = useState<SessionSummary[] | null>(null);
  // DnD：拖拽中标记（控制移出条浮现/目标高亮）+ 当前拖拽 id 集（drop 可靠源）
  const [dragging, setDragging] = useState(false);
  const [draggingIds, setDraggingIds] = useState<string[]>([]);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const dragGhostRef = useRef<HTMLDivElement | null>(null);

  const clearSelection = useCallback((): void => {
    setSelectedIds(new Set());
    setAnchorId(null);
  }, []);

  const [groupsLoaded, setGroupsLoaded] = useState(false);
  const loadGroups = useCallback(async (workspaceId: string | null): Promise<void> => {
    if (!workspaceId) return;
    try {
      setGroups(await ipc.sessionGroup.list(workspaceId));
    } catch {
      // 拉组失败降级：全部会话按未分组平铺渲染（有回归锁），不阻塞列表
      setGroups([]);
    } finally {
      setGroupsLoaded(true);
    }
  }, []);

  useEffect(() => {
    // 切 workspace：重拉分组 + 恢复该工作空间的折叠态；过滤与多选清空（spec §6）
    setFilter('');
    clearSelection();
    setGroupsLoaded(false);
    setCollapsedIds(readCollapsed(activeWorkspaceId));
    void loadGroups(activeWorkspaceId);
  }, [activeWorkspaceId, loadGroups, clearSelection]);

  useEffect(() => {
    // 切换 workspace 时按当前 workspace 过滤会话；workspace 尚未就绪时
    // store 守卫拦截无参拉取（绝不跨仓——主进程无参走 listAllSessions 全仓）
    void loadSessions(activeWorkspaceId ?? undefined);
  }, [loadSessions, activeWorkspaceId]);

  useEffect(() => {
    // T23：挂载/切工作区刷新注意力聚合；订阅幂等兜底——IM 面板未挂载
    // （HumanRequestPanel 未建订阅）时徽标也随 human/run 事件更新
    initHumanSubscriptions();
    if (activeWorkspaceId != null) void refreshAttention(activeWorkspaceId);
  }, [activeWorkspaceId, refreshAttention, initHumanSubscriptions]);

  const toggleCollapsed = (groupId: string): void => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      if (activeWorkspaceId) {
        try {
          localStorage.setItem(
            sessionGroupsCollapsedKey(activeWorkspaceId),
            JSON.stringify([...next]),
          );
        } catch {
          // localStorage 不可用：会话内折叠仍生效，仅不持久化
        }
      }
      return next;
    });
  };

  const submitRename = async (name: string) => {
    const target = renaming;
    setRenaming(null);
    if (target && name.trim() && name !== target.oldTitle) {
      await ipc.session.rename(target.sessionId, name.trim());
      refreshSessionList();
    }
  };

  /** ConfirmDialog 确认后的实际解散：删会话 + 刷新列表；失败 alert（语义与替换前一致） */
  const handleDissolve = async (sessionId: string) => {
    try {
      await ipc.session.delete(sessionId);
      refreshSessionList();
    } catch (err) {
      alert(`解散失败：${ipcErrorMessage(err)}`);
    }
  };

  const handleTogglePin = (session: SessionSummary): void => {
    void ipc.session
      .setPinned(session.id, session.pinnedAt == null)
      .then(() => refreshSessionList())
      .catch((err: unknown) => alert(`置顶失败：${ipcErrorMessage(err)}`));
  };

  const submitCreateGroup = (name: string): void => {
    setCreatingGroup(false);
    const trimmed = name.trim();
    if (!trimmed || !activeWorkspaceId) return;
    void ipc.sessionGroup
      .create(activeWorkspaceId, trimmed)
      .then(() => loadGroups(activeWorkspaceId))
      .catch((err: unknown) => alert(`新建分组失败：${ipcErrorMessage(err)}`));
  };

  const submitRenameGroup = (name: string): void => {
    const target = renamingGroup;
    setRenamingGroup(null);
    const trimmed = name.trim();
    if (!target || !trimmed || trimmed === target.name) return;
    void ipc.sessionGroup
      .rename(target.id, trimmed)
      .then(() => {
        void loadGroups(activeWorkspaceId);
        // 组名后缀数据源在会话行（groupName）：双刷新
        refreshSessionList();
      })
      .catch((err: unknown) => alert(`重命名分组失败：${ipcErrorMessage(err)}`));
  };

  const handleDeleteGroup = async (groupId: string): Promise<void> => {
    try {
      await ipc.sessionGroup.delete(groupId);
      await loadGroups(activeWorkspaceId);
      refreshSessionList();
    } catch (err) {
      alert(`删除分组失败：${ipcErrorMessage(err)}`);
    }
  };

  const applyGroupColor = (groupId: string, color: string): void => {
    void ipc.sessionGroup
      .setColor(groupId, color)
      .then(() => loadGroups(activeWorkspaceId))
      .catch((err: unknown) => alert(`设置组色失败：${ipcErrorMessage(err)}`));
  };

  // 定位会话信号消费：目标组折叠 → 先展开（持久化，行渲染后下轮再滚）；
  // 行在 DOM → scrollIntoView 居中 + 清信号；目标不在列表（已删/过滤未命中）→ 清信号防悬挂。
  // groupsLoaded 门控：组列表未就绪时 groupId 折叠判定不可靠（会话被临时按未分组
  // 渲染，提前消费会漏展开——挂载竞态回归锁在 test）；revealedRef 去重防无关
  // 状态扰动触发二次滚动（mock store 不回写时同样成立）
  const revealedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!revealSessionId) {
      revealedRef.current = null;
      return;
    }
    if (revealedRef.current === revealSessionId) return;
    const target = sessions.find((s) => s.id === revealSessionId);
    if (!target) {
      setRevealSessionId(null);
      revealedRef.current = revealSessionId;
      return;
    }
    if (!groupsLoaded && target.groupId != null) return;
    if (target.groupId != null && collapsedIds.has(target.groupId)) {
      // 展开轮不记 ref：下一轮（行已渲染）继续执行滚动终态
      setCollapsedIds((prev) => {
        const next = new Set(prev);
        next.delete(target.groupId!);
        writeCollapsedIds(activeWorkspaceId, next);
        return next;
      });
      return;
    }
    const el = document.querySelector(`[data-session-id="${revealSessionId}"]`);
    if (el) el.scrollIntoView({ block: 'center' });
    setRevealSessionId(null);
    revealedRef.current = revealSessionId;
  }, [revealSessionId, sessions, collapsedIds, groupsLoaded, activeWorkspaceId, setRevealSessionId]);

  // Escape 清空多选（菜单开着时让位给菜单自身的 Escape）
  useEffect(() => {
    if (selectedIds.size === 0) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && menu == null) clearSelection();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedIds.size, menu, clearSelection]);

  /** 批量解散：逐个 delete，首个失败 alert 并中断；收尾刷新 + 清选择 */
  const handleBatchDissolve = async (): Promise<void> => {
    const batch = dissolvingBatch;
    setDissolvingBatch(null);
    if (!batch) return;
    for (const s of batch) {
      try {
        await ipc.session.delete(s.id);
      } catch (err) {
        alert(`解散失败：${ipcErrorMessage(err)}`);
        break;
      }
    }
    refreshSessionList();
    clearSelection();
  };

  const handleRowDragStart = (session: SessionSummary, e: { dataTransfer: DataTransfer | null }): void => {
    // 拖选中行=拖整批；拖非选中行=只拖该行（选择重置）
    const ids = selectedIds.has(session.id) ? [...selectedIds] : [session.id];
    if (!selectedIds.has(session.id)) clearSelection();
    setDraggingIds(ids);
    setDragging(true);
    const dt = e.dataTransfer;
    if (dt) {
      try {
        dt.setData('text/plain', JSON.stringify(ids));
        dt.effectAllowed = 'move';
        if (ids.length > 1) {
          dragGhostRef.current = buildDragGhost(
            sessions.filter((s) => selectedIds.has(s.id) || s.id === session.id),
            ids.length,
            theme,
          );
          dt.setDragImage(dragGhostRef.current, 100, 18);
        }
      } catch {
        // dataTransfer 不可用（异常环境）：拖拽降级——内部状态仍可完成 drop
      }
    }
  };

  const handleRowDragEnd = (): void => {
    setDragging(false);
    setDraggingIds([]);
    setDropTarget(null);
    if (dragGhostRef.current) {
      dragGhostRef.current.remove();
      dragGhostRef.current = null;
    }
  };

  /** drop 统一入口：目标组 id（null=移出分组）；draggingIds 优先，dataTransfer 兜底 */
  const handleDrop = async (
    e: { preventDefault: () => void; dataTransfer: DataTransfer | null },
    targetGroupId: string | null,
  ): Promise<void> => {
    e.preventDefault();
    let ids = draggingIds;
    if (ids.length === 0) {
      const raw = e.dataTransfer?.getData('text/plain') ?? '';
      try {
        const parsed: unknown = JSON.parse(raw);
        ids = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
      } catch {
        ids = [];
      }
    }
    handleRowDragEnd();
    for (const id of ids) {
      try {
        await ipc.session.moveToGroup(id, targetGroupId);
      } catch (err) {
        alert(`移动失败：${ipcErrorMessage(err)}`);
        break;
      }
    }
    refreshSessionList();
    clearSelection();
  };

  const dropHandlers = (key: string, targetGroupId: string | null) => ({
    onDragOver: (e: ReactDragEvent<HTMLElement>): void => {
      e.preventDefault();
      setDropTarget(key);
    },
    onDragLeave: (e: ReactDragEvent<HTMLElement>): void => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null);
    },
    onDrop: (e: ReactDragEvent<HTMLElement>): void => {
      void handleDrop(e, targetGroupId);
    },
  });

  if (loading && sessions.length === 0) {
    return (
      <div className="w-full flex-1 min-h-0 bg-surface-1 flex items-center justify-center">
        <p className="text-sm text-tertiary">加载中…</p>
      </div>
    );
  }

  if (sessions.length === 0) {
    return (
      <div className="w-full flex-1 min-h-0 bg-surface-1 flex items-center justify-center">
        <EmptyState
          icon={MessageSquare}
          title="暂无会话"
          description="用上方「快速会话」或「协作会话」按钮开始对话"
          action={
            <button
              type="button"
              onClick={() => void loadSessions()}
              className="text-xs text-accent-600 dark:text-accent-300 hover:underline mt-1"
            >
              刷新
            </button>
          }
        />
      </div>
    );
  }

  // 非过滤态分桶（sessions 已是主进程全局序；组序 = groups position，空组也渲染组头）
  const pinned = visibleSessions.filter((s) => s.pinnedAt != null);
  const unpinned = visibleSessions.filter((s) => s.pinnedAt == null);
  const byGroup = new Map<string, SessionSummary[]>();
  for (const g of groups) byGroup.set(g.id, []);
  const ungrouped: SessionSummary[] = [];
  for (const s of unpinned) {
    if (s.groupId && byGroup.has(s.groupId)) byGroup.get(s.groupId)!.push(s);
    else ungrouped.push(s);
  }
  const colorByGroupId = new Map(groups.map((g) => [g.id, g.color] as const));

  // 「待处理」分区行（预览合同 #14）：attention 有信号的会话按徽标优先级序；
  // 仅为顶部附加聚合区，下方分桶原样保留（#15 不改排序）。搜索过滤态不渲染
  // （与置顶/分组结构同为非过滤态专属结构）
  const pendingEntries =
    q === ''
      ? visibleSessions
          .map((session) => {
            const att = attentionBySession[session.id];
            const badge = att != null ? deriveAttentionBadge(att) : null;
            return badge != null ? { session, badge } : null;
          })
          .filter((e): e is { session: SessionSummary; badge: AttentionBadge } => e !== null)
          .sort((a, b) => a.badge.rank - b.badge.rank)
      : [];

  // 多选范围序：非过滤态 = 置顶区 → 各组（组序）→ 未分组（DOM 顺序）；过滤态 = 拍平序
  const flatOrder =
    q === ''
      ? [...pinned, ...groups.flatMap((g) => byGroup.get(g.id) ?? []), ...ungrouped].map((s) => s.id)
      : visibleSessions.map((s) => s.id);

  const handleRowClick = (
    session: SessionSummary,
    mods: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean },
  ): void => {
    if (mods.shiftKey) {
      const indexById = new Map(flatOrder.map((id, i) => [id, i] as const));
      const targetIdx = indexById.get(session.id);
      if (targetIdx == null) return;
      const anchorIdx = anchorId != null ? indexById.get(anchorId) : undefined;
      const from = anchorIdx ?? targetIdx;
      const [lo, hi] = from <= targetIdx ? [from, targetIdx] : [targetIdx, from];
      setSelectedIds(new Set(flatOrder.slice(lo, hi + 1)));
      if (anchorIdx == null) setAnchorId(session.id);
      return;
    }
    if (mods.metaKey || mods.ctrlKey) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(session.id)) next.delete(session.id);
        else next.add(session.id);
        return next;
      });
      setAnchorId(session.id);
      return;
    }
    clearSelection();
    // 普通点击同时立锚点（后续 Shift 范围选的起点）
    setAnchorId(session.id);
    void selectSession(session.id);
  };

  const renderSessionItem = (session: SessionSummary, showGroupBadge: boolean, inGroupCard = false) => {
    const signals = deriveRowSignals({
      session,
      streamingSessions,
      taskRunningSessionIds,
      readAtMap,
      hub: { online: hubPresence.hubOnline, nodeIds: hubPresence.nodeIds },
    });
    return (
    <SessionItem
      key={session.id}
      session={session}
      streaming={signals.streaming}
      unread={signals.unread}
      active={session.id === activeSessionId}
      theme={theme}
      showGroupBadge={showGroupBadge}
      groupColor={session.groupId != null ? colorByGroupId.get(session.groupId) : undefined}
      inGroupCard={inGroupCard}
      selected={selectedIds.has(session.id)}
      attention={attentionBySession[session.id]}
      onRowClick={(mods) => handleRowClick(session, mods)}
      onContextMenu={(e) => {
        // 集内>1 → 批量菜单；集外 → 清空选择开单行菜单（桌面惯例）
        if (selectedIds.has(session.id) && selectedIds.size > 1) {
          setMenu({
            kind: 'batch',
            sessions: sessions.filter((s) => selectedIds.has(s.id)),
            x: e.clientX,
            y: e.clientY,
          });
          return;
        }
        if (selectedIds.size > 0) clearSelection();
        setMenu({ kind: 'session', session, x: e.clientX, y: e.clientY });
      }}
      onRowDragStart={(e) => handleRowDragStart(session, e)}
      onRowDragEnd={handleRowDragEnd}
    />
    );
  };

  return (
    <div className="w-full flex-1 min-h-0 bg-surface-1 flex flex-col">
      <div className="flex items-center gap-1.5 px-3 py-2 border-b border-subtle shrink-0">
        <Search size={14} strokeWidth={1.75} className="text-tertiary shrink-0" aria-hidden />
        <input
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
            clearSelection();
          }}
          placeholder="搜索会话"
          aria-label="搜索会话"
          className="flex-1 min-w-0 bg-transparent text-sm text-primary placeholder:text-tertiary outline-none"
        />
        {filter !== '' && (
          <button
            type="button"
            aria-label="清除搜索"
            title="清除搜索"
            onClick={() => setFilter('')}
            className="text-tertiary hover:text-primary shrink-0"
          >
            <X size={14} strokeWidth={1.75} aria-hidden />
          </button>
        )}
        <button
          type="button"
          aria-label="定位当前会话"
          title="定位当前会话：滚动到当前会话并展开所在分组"
          disabled={activeSessionId == null}
          onClick={() => {
            if (activeSessionId != null) setRevealSessionId(activeSessionId);
          }}
          className={cn(
            'text-tertiary hover:text-primary shrink-0',
            activeSessionId == null && 'opacity-40 cursor-not-allowed',
          )}
        >
          <Crosshair size={14} strokeWidth={1.75} aria-hidden />
        </button>
        <button
          type="button"
          aria-label="新建分组"
          title="新建分组"
          onClick={() => setCreatingGroup(true)}
          className="text-tertiary hover:text-primary shrink-0"
        >
          <FolderPlus size={14} strokeWidth={1.75} aria-hidden />
        </button>
      </div>
      {visibleSessions.length === 0 ? (
        <div className="flex-1 flex items-center justify-center text-sm text-tertiary">
          无匹配会话
        </div>
      ) : q !== '' ? (
        // 搜索拍平态：无组头无置顶区结构，平铺保留类型图标 + Pin + 圆点 + 组名后缀
        <div
          className="flex-1 overflow-auto"
          onClick={(e) => {
            if (e.target === e.currentTarget) clearSelection();
          }}
        >
          {visibleSessions.map((session) => renderSessionItem(session, true))}
        </div>
      ) : (
        <div
          className="flex-1 overflow-auto"
          onClick={(e) => {
            if (e.target === e.currentTarget) clearSelection();
          }}
        >
          {pendingEntries.length > 0 && (
            <PendingSection
              entries={pendingEntries}
              collapsed={collapsedIds.has(PENDING_SECTION_ID)}
              onToggleCollapsed={() => toggleCollapsed(PENDING_SECTION_ID)}
              onSelect={(id) => void selectSession(id)}
            />
          )}
          {pinned.map((session) => renderSessionItem(session, true))}
          {groups.map((group) => {
            const items = byGroup.get(group.id) ?? [];
            const collapsed = collapsedIds.has(group.id);
            const openGroupMenu = (e: { clientX: number; clientY: number }): void =>
              setMenu({ kind: 'group', group, x: e.clientX, y: e.clientY });
            if (collapsed) {
              // 折叠态：组头为独立 tint 圆角条（无边框包裹——无内容可包），兼作拖拽放置目标
              return (
                <GroupHeader
                  key={group.id}
                  group={group}
                  count={items.length}
                  collapsed={collapsed}
                  theme={theme}
                  inCard={false}
                  onToggleCollapsed={() => toggleCollapsed(group.id)}
                  onContextMenu={openGroupMenu}
                  dropHandlers={dropHandlers(`group:${group.id}`, group.id)}
                  dropHot={dropTarget === `group:${group.id}`}
                />
              );
            }            // 展开态（预览批准定值）：组头 + 组内会话包在同一组色 1px 边框整体卡片
            // （rounded-lg 单圆角 · overflow-hidden 让 tint 顶到卡片内缘）
            return (
              <div
                key={group.id}
                data-testid="session-group-card"
                {...dropHandlers(`group:${group.id}`, group.id)}
                className="mx-1.5 my-0.5 rounded-lg border overflow-hidden"
                style={{
                  borderColor: groupBorderColor(group.color, theme),
                  ...(dropTarget === `group:${group.id}`
                    ? {
                        outline: `2px solid ${groupDotColor(group.color, theme)}`,
                        outlineOffset: '-2px',
                      }
                    : {}),
                }}
              >
                <GroupHeader
                  group={group}
                  count={items.length}
                  collapsed={collapsed}
                  theme={theme}
                  inCard={true}
                  onToggleCollapsed={() => toggleCollapsed(group.id)}
                  onContextMenu={openGroupMenu}
                />
                {items.map((session) => renderSessionItem(session, false, true))}
              </div>
            );
          })}
          {ungrouped.map((session) => renderSessionItem(session, false))}
          {/* 移出分组放置条：仅拖拽期间浮现（防误放，预览批准定值） */}
          {dragging && q === '' && (
            <div
              data-testid="ungroup-drop-zone"
              {...dropHandlers('ungroup', null)}
              className={cn(
                'flex items-center justify-center h-9 mx-1.5 mt-1.5 rounded-md border-[1.5px] border-dashed text-xs select-none',
                dropTarget === 'ungroup'
                  ? 'border-focus border-solid bg-surface-active text-accent-600 dark:text-accent-300'
                  : 'border-strong text-tertiary',
              )}
            >
              拖到此处移出分组
            </div>
          )}
        </div>
      )}
      {renaming && (
        <PromptDialog
          title="重命名会话"
          defaultValue={renaming.oldTitle}
          onSubmit={submitRename}
          onClose={() => setRenaming(null)}
        />
      )}
      {dissolving && (
        <ConfirmDialog
          title="解散会话"
          message={`确定解散会话「${dissolving.title}」？\n它的全部消息将被删除，不可恢复。`}
          confirmLabel="解散"
          onConfirm={() => void handleDissolve(dissolving.sessionId)}
          onClose={() => setDissolving(null)}
        />
      )}
      {moving && activeWorkspaceId != null && (
        <MoveToGroupDialog
          sessions={moving}
          workspaceId={activeWorkspaceId}
          onClose={() => {
            setMoving(null);
            // 内联建组路径会变更组集合：不重拉则新组头不出现、被移会话落孤儿
            // 路径渲染进未分组（移动到既有组/移出分组多一次 list 调用无害）
            void loadGroups(activeWorkspaceId);
          }}
        />
      )}
      {creatingGroup && (
        <PromptDialog
          title="新建分组"
          label="分组名"
          placeholder="分组名"
          onSubmit={submitCreateGroup}
          onClose={() => setCreatingGroup(false)}
        />
      )}
      {renamingGroup && (
        <PromptDialog
          title="重命名分组"
          defaultValue={renamingGroup.name}
          onSubmit={submitRenameGroup}
          onClose={() => setRenamingGroup(null)}
        />
      )}
      {deletingGroup && (
        <ConfirmDialog
          title="删除分组"
          message={`只删除分组，组内 ${deletingGroup.count} 个会话将回到未分组`}
          confirmLabel="删除"
          onConfirm={() => void handleDeleteGroup(deletingGroup.group.id)}
          onClose={() => setDeletingGroup(null)}
        />
      )}
      {menu?.kind === 'session' && (
        <SessionContextMenu
          x={menu.x}
          y={menu.y}
          pinned={menu.session.pinnedAt != null}
          onTogglePin={() => handleTogglePin(menu.session)}
          onMove={() => setMoving([menu.session])}
          onRename={() => setRenaming({ sessionId: menu.session.id, oldTitle: menu.session.title })}
          onClone={
            // 用相同成员新开会话（spec 2026-12-14 §3.4）：仅普通 chat 会话；远端绑定
            // 会话（任务 12，设计 §7.7）不出现——成员在对端节点，本机没有可复制的班底
            menu.session.kind === 'chat' && !isRemoteSession(menu.session)
              ? () => void handleCloneSession(menu.session)
              : undefined
          }
          onDissolve={() => setDissolving({ sessionId: menu.session.id, title: menu.session.title })}
          onClose={() => setMenu(null)}
        />
      )}
      {menu?.kind === 'group' && (
        <GroupContextMenu
          x={menu.x}
          y={menu.y}
          onQuickCreate={() => handleGroupQuickCreate(menu.group)}
          onCollabCreate={() => handleGroupCollabCreate(menu.group)}
          onPalette={() => setColorPopover({ group: menu.group, x: menu.x, y: menu.y })}
          onRename={() => setRenamingGroup(menu.group)}
          onDelete={() =>
            setDeletingGroup({
              group: menu.group,
              count: byGroup.get(menu.group.id)?.length ?? 0,
            })
          }
          onClose={() => setMenu(null)}
        />
      )}
      {menu?.kind === 'batch' && (
        <BatchSessionContextMenu
          x={menu.x}
          y={menu.y}
          count={menu.sessions.length}
          onMove={() => setMoving(menu.sessions)}
          onDissolve={() => setDissolvingBatch(menu.sessions)}
          onClose={() => setMenu(null)}
        />
      )}
      {dissolvingBatch && (
        <ConfirmDialog
          title="解散会话"
          message={`确定解散 ${dissolvingBatch.length} 个会话？\n它们的全部消息将被删除，不可恢复。`}
          confirmLabel="解散"
          onConfirm={() => void handleBatchDissolve()}
          onClose={() => setDissolvingBatch(null)}
        />
      )}
      {colorPopover && (
        <SessionGroupColorPopover
          x={colorPopover.x}
          y={colorPopover.y}
          group={colorPopover.group}
          theme={theme}
          onPick={(color) => applyGroupColor(colorPopover.group.id, color)}
          onClose={() => setColorPopover(null)}
        />
      )}
      {quickPickerOpen && workspace && (
        <DefaultAgentPickerDialog
          workspaceId={workspace.id}
          onContinue={() => {
            setQuickPickerOpen(false);
            void createQuickSession(workspace.id);
          }}
          onClose={() => {
            setQuickPickerOpen(false);
            setPendingCreateGroupId(null);
          }}
        />
      )}
    </div>
  );
}
