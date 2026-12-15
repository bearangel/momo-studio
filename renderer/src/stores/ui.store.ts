// renderer/src/stores/ui.store.ts
import { create } from 'zustand';

// 工作空间维度 v1.1：'plugin' = 插件主区页面态（具体面板由 plugin-panels.store.activeKey 决定）
// M2.1 T2：'workgroups' = 工作组一等视图（节点级能力，不依赖工作空间）
export type ViewKey =
  | 'im'
  | 'files'
  | 'agents'
  | 'marketplace'
  | 'settings'
  | 'tasks'
  | 'workgroups'
  | 'plugin';

/** 有侧边栏的视图（单一真相源：ViewSidebar / SidebarRestoreButton / ActivityBar 共用） */
export type SidebarViewKey = 'im' | 'files' | 'tasks' | 'workgroups';
export const SIDEBAR_VIEWS: readonly SidebarViewKey[] = ['im', 'files', 'tasks', 'workgroups'];

/** 侧边栏宽度边界（px）：拖拽钳制与持久化值校验共用（spec §5.1） */
export const SIDEBAR_WIDTH_MIN = 200;
export const SIDEBAR_WIDTH_MAX = 480;
export const SIDEBAR_WIDTH_DEFAULT = 260;

/** localStorage 持久化 key（spec D4）：各视图宽度 + 各视图独立收起状态 */
const SIDEBAR_STORAGE_KEY = 'ui.sidebar.v1';

/** 统一会话发起器高度边界与视口预留边距（px，spec 2026-12-14 §3.2 / §4.5） */
export const LAUNCHER_HEIGHT_MIN = 360;
export const LAUNCHER_HEIGHT_DEFAULT = 520;
export const LAUNCHER_HEIGHT_VIEWPORT_MARGIN = 140;

/** 统一会话发起器高度全局持久化 key（跨工作空间共享单值 { height }） */
const LAUNCHER_STORAGE_KEY = 'ui.sessionLauncher.v1';

/** 任务详情抽屉宽度边界（px，spec 2026-12-15 任务看板 UI §5.1）：拖拽钳制与持久化值校验共用 */
export const TASK_DETAIL_WIDTH_MIN = 480;
export const TASK_DETAIL_WIDTH_DEFAULT = 640;
export const TASK_DETAIL_WIDTH_MAX = 1200;
/** 抽屉切双栏（左功能区 / 右描述）的宽度阈值；渲染期视口占比上限（后续任务消费） */
export const TASK_DETAIL_DUAL_THRESHOLD = 900;
export const TASK_DETAIL_VIEWPORT_RATIO = 0.8;

/** 任务详情抽屉宽度全局持久化 key（跨工作空间共享单值 { width }） */
const TASK_DETAIL_STORAGE_KEY = 'ui.taskDetail.v1';

/**
 * 渲染阶段按当前视口实时钳制发起器高度（Review Focus #2）：
 * 绝不覆写 store / localStorage 中的原始偏好高度，保证大屏拖高后切小屏不裁底栏、
 * 回到大屏自动恢复原高度；极小视口下仍保底 LAUNCHER_HEIGHT_MIN（360px）。
 */
export function clampLauncherHeightForViewport(
  storedHeight: number,
  viewportHeight: number,
): number {
  const base =
    typeof storedHeight === 'number' && Number.isFinite(storedHeight)
      ? Math.max(LAUNCHER_HEIGHT_MIN, Math.round(storedHeight))
      : LAUNCHER_HEIGHT_DEFAULT;
  const maxAllowed =
    typeof viewportHeight === 'number' && Number.isFinite(viewportHeight)
      ? Math.max(LAUNCHER_HEIGHT_MIN, Math.round(viewportHeight) - LAUNCHER_HEIGHT_VIEWPORT_MARGIN)
      : base;
  return Math.min(base, maxAllowed);
}

/** 统一会话发起器锚点矩形（用于相对侧边栏按钮定位） */
export interface LauncherAnchorRect {
  left: number;
  top: number;
  bottom: number;
  right: number;
}

/** 统一会话发起器浮层开关态（spec §3.2） */
export interface SessionLauncherState {
  open: boolean;
  targetGroupId: string | null;
  targetGroupName: string | null;
  anchorRect: LauncherAnchorRect | null;
}

interface PersistedSidebarState {
  sidebarWidths: Record<SidebarViewKey, number>;
  sidebarCollapsed: Record<SidebarViewKey, boolean>;
}

interface UiState {
  activeView: ViewKey;
  setActiveView: (view: ViewKey) => void;
  /** 各视图独立收起状态（v2.2 优化：三视图互不影响，随 ui.sidebar.v1 持久化） */
  sidebarCollapsed: Record<SidebarViewKey, boolean>;
  toggleSidebar: (view: SidebarViewKey) => void;
  /** 各视图独立宽度（px）：提交时钳制到 [MIN, MAX] */
  sidebarWidths: Record<SidebarViewKey, number>;
  setSidebarWidth: (view: SidebarViewKey, width: number) => void;
  /** 统一会话发起器偏好高度（px，随 ui.sessionLauncher.v1 全局持久化） */
  launcherHeight: number;
  setLauncherHeight: (height: number) => void;
  resetLauncherHeight: () => void;
  /** 任务详情抽屉宽度（px，随 ui.taskDetail.v1 全局持久化；提交时钳制到 [MIN, MAX]，非有限输入回落默认） */
  taskDetailWidth: number;
  setTaskDetailWidth: (width: number) => void;
  resetTaskDetailWidth: () => void;
  /** 统一会话发起器浮层状态 */
  sessionLauncher: SessionLauncherState;
  openSessionLauncher: (opts?: {
    targetGroupId?: string | null;
    targetGroupName?: string | null;
    anchorRect?: LauncherAnchorRect | null;
  }) => void;
  closeSessionLauncher: () => void;
}

const clampWidth = (w: number): number =>
  Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(w)));

const defaultWidths = (): Record<SidebarViewKey, number> => ({
  im: SIDEBAR_WIDTH_DEFAULT,
  files: SIDEBAR_WIDTH_DEFAULT,
  tasks: SIDEBAR_WIDTH_DEFAULT,
  workgroups: SIDEBAR_WIDTH_DEFAULT,
});

const defaultCollapsed = (): Record<SidebarViewKey, boolean> => ({
  im: false,
  files: false,
  tasks: false,
  workgroups: false,
});

// 收起状态解析：v2.2 优化前为共享 boolean（按同值迁移到三视图，旧数据兼容）；
// 现为 per-view 对象，单项非 true（缺失/类型错）一律回 false
const parseCollapsed = (raw: unknown): Record<SidebarViewKey, boolean> => {
  const collapsed = defaultCollapsed();
  if (typeof raw === 'boolean') {
    for (const key of SIDEBAR_VIEWS) collapsed[key] = raw;
    return collapsed;
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as Partial<Record<SidebarViewKey, unknown>>;
    for (const key of SIDEBAR_VIEWS) {
      collapsed[key] = rec[key] === true;
    }
  }
  return collapsed;
};

// 启动时读一次持久化（spec §5.1）：JSON 坏 → 全默认；宽度单项非有限数值或超
// [MIN, MAX] → 该项回默认 260（非法值不信任、不钳制补救）
const loadPersisted = (): PersistedSidebarState => {
  try {
    const raw = localStorage.getItem(SIDEBAR_STORAGE_KEY);
    if (!raw) return { sidebarWidths: defaultWidths(), sidebarCollapsed: defaultCollapsed() };
    const parsed = JSON.parse(raw) as { sidebarWidths?: unknown; sidebarCollapsed?: unknown };
    const widths = defaultWidths();
    if (parsed.sidebarWidths && typeof parsed.sidebarWidths === 'object') {
      const widthRec = parsed.sidebarWidths as Partial<Record<SidebarViewKey, unknown>>;
      for (const key of SIDEBAR_VIEWS) {
        const v = widthRec[key];
        if (
          typeof v === 'number' &&
          Number.isFinite(v) &&
          v >= SIDEBAR_WIDTH_MIN &&
          v <= SIDEBAR_WIDTH_MAX
        ) {
          widths[key] = Math.round(v);
        }
      }
    }
    return { sidebarWidths: widths, sidebarCollapsed: parseCollapsed(parsed.sidebarCollapsed) };
  } catch {
    return { sidebarWidths: defaultWidths(), sidebarCollapsed: defaultCollapsed() };
  }
};

// 写回持久化（跟随 file.store 手写惯例）；写失败静默，不影响内存状态
const persistSidebar = (state: Pick<UiState, 'sidebarWidths' | 'sidebarCollapsed'>): void => {
  try {
    const payload: PersistedSidebarState = {
      sidebarWidths: state.sidebarWidths,
      sidebarCollapsed: state.sidebarCollapsed,
    };
    localStorage.setItem(SIDEBAR_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // localStorage 不可用（隐私模式/配额）不阻塞交互
  }
};

// 启动时读取发起器持久化高度（spec §4.5）：非有限值或小于 LAUNCHER_HEIGHT_MIN 回落默认 520
const loadPersistedLauncherHeight = (): number => {
  try {
    const raw = localStorage.getItem(LAUNCHER_STORAGE_KEY);
    if (!raw) return LAUNCHER_HEIGHT_DEFAULT;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return LAUNCHER_HEIGHT_DEFAULT;
    const h = (parsed as { height?: unknown }).height;
    if (typeof h === 'number' && Number.isFinite(h) && h >= LAUNCHER_HEIGHT_MIN) {
      return Math.round(h);
    }
    return LAUNCHER_HEIGHT_DEFAULT;
  } catch {
    return LAUNCHER_HEIGHT_DEFAULT;
  }
};

const persistLauncherHeight = (height: number): void => {
  try {
    localStorage.setItem(LAUNCHER_STORAGE_KEY, JSON.stringify({ height }));
  } catch {
    // localStorage 不可用（隐私模式/配额）不阻塞交互
  }
};

// 提交时钳制任务详情抽屉宽度到 [MIN, MAX] 并四舍五入（spec §5.1；sidebarWidths / launcherHeight 同款）
const clampTaskDetailWidth = (w: number): number =>
  Math.min(TASK_DETAIL_WIDTH_MAX, Math.max(TASK_DETAIL_WIDTH_MIN, Math.round(w)));

// 启动时读取任务详情抽屉持久化宽度（spec §5.1）：非有限数值或超 [MIN, MAX] →
// 回落默认 640（非法值不信任、不钳制补救——sidebarWidths 同款纪律）
const loadPersistedTaskDetailWidth = (): number => {
  try {
    const raw = localStorage.getItem(TASK_DETAIL_STORAGE_KEY);
    if (!raw) return TASK_DETAIL_WIDTH_DEFAULT;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return TASK_DETAIL_WIDTH_DEFAULT;
    const w = (parsed as { width?: unknown }).width;
    if (
      typeof w === 'number' &&
      Number.isFinite(w) &&
      w >= TASK_DETAIL_WIDTH_MIN &&
      w <= TASK_DETAIL_WIDTH_MAX
    ) {
      return Math.round(w);
    }
    return TASK_DETAIL_WIDTH_DEFAULT;
  } catch {
    return TASK_DETAIL_WIDTH_DEFAULT;
  }
};

const persistTaskDetailWidth = (width: number): void => {
  try {
    localStorage.setItem(TASK_DETAIL_STORAGE_KEY, JSON.stringify({ width }));
  } catch {
    // localStorage 不可用（隐私模式/配额）不阻塞交互
  }
};

const closedLauncherState = (): SessionLauncherState => ({
  open: false,
  targetGroupId: null,
  targetGroupName: null,
  anchorRect: null,
});

const initial = loadPersisted();
const initialLauncherHeight = loadPersistedLauncherHeight();
const initialTaskDetailWidth = loadPersistedTaskDetailWidth();

export const useUiStore = create<UiState>((set) => ({
  activeView: 'im',
  setActiveView: (view) => set({ activeView: view }),
  sidebarCollapsed: initial.sidebarCollapsed,
  toggleSidebar: (view) =>
    set((s) => {
      const next = {
        sidebarCollapsed: { ...s.sidebarCollapsed, [view]: !s.sidebarCollapsed[view] },
      };
      persistSidebar({ ...s, ...next });
      return next;
    }),
  sidebarWidths: initial.sidebarWidths,
  setSidebarWidth: (view, width) =>
    set((s) => {
      const next = { sidebarWidths: { ...s.sidebarWidths, [view]: clampWidth(width) } };
      persistSidebar({ ...s, ...next });
      return next;
    }),
  launcherHeight: initialLauncherHeight,
  setLauncherHeight: (height) => {
    const next =
      typeof height === 'number' && Number.isFinite(height)
        ? Math.max(LAUNCHER_HEIGHT_MIN, Math.round(height))
        : LAUNCHER_HEIGHT_DEFAULT;
    persistLauncherHeight(next);
    set({ launcherHeight: next });
  },
  resetLauncherHeight: () => {
    persistLauncherHeight(LAUNCHER_HEIGHT_DEFAULT);
    set({ launcherHeight: LAUNCHER_HEIGHT_DEFAULT });
  },
  taskDetailWidth: initialTaskDetailWidth,
  setTaskDetailWidth: (width) => {
    const next =
      typeof width === 'number' && Number.isFinite(width)
        ? clampTaskDetailWidth(width)
        : TASK_DETAIL_WIDTH_DEFAULT;
    persistTaskDetailWidth(next);
    set({ taskDetailWidth: next });
  },
  resetTaskDetailWidth: () => {
    persistTaskDetailWidth(TASK_DETAIL_WIDTH_DEFAULT);
    set({ taskDetailWidth: TASK_DETAIL_WIDTH_DEFAULT });
  },
  sessionLauncher: closedLauncherState(),
  openSessionLauncher: (opts) =>
    set({
      sessionLauncher: {
        open: true,
        targetGroupId: opts?.targetGroupId ?? null,
        targetGroupName: opts?.targetGroupName ?? null,
        anchorRect: opts?.anchorRect ?? null,
      },
    }),
  closeSessionLauncher: () => set({ sessionLauncher: closedLauncherState() }),
}));
