// renderer/src/stores/editor.store.ts
// 编辑器多 tab 状态管理：打开/关闭 tab、内容更新、保存标记、激活切换。
// 工作空间分片（2026-10-23 隔离修复）：tabs/activeTab 按 workspaceId 隔离存储，
// 顶层 tabs/activeTab 镜像「当前分片」——既有消费者（CodeEditor/FileTreeView/
// ViewSidebar/MessageBubble）读顶层字段的代码零改动。绑定由 App 顶层 effect
// 调 setWorkspace（任何 openFile 前完成，真实时序见 editor.store.test.ts）。
import { create } from 'zustand';
import type { PreviewKind } from '../lib/preview-kind';

export type { PreviewKind };

/** 预览 tab 的视图切换（仅 previewKind 为 markdown/html/svg 时有意义；image 恒预览） */
export type TabView = 'source' | 'preview';

export interface EditorTab {
  filePath: string;
  content: string;
  dirty: boolean;
  /** 无预览能力的普通文本为 undefined；md/html/svg 为对应类型；图片为 'image' */
  previewKind?: PreviewKind;
  /** 仅 previewKind 为 markdown/html/svg 时有意义；'image' 恒按预览渲染，不用此字段 */
  view?: TabView;
}

/** 可在源码 / 预览之间切换的预览类型（image 恒预览、不可切） */
const SWITCHABLE_PREVIEW_KINDS: ReadonlySet<PreviewKind> = new Set(['markdown', 'html', 'svg']);

/** 编辑器占位（VS Code 式）：无法在 Monaco 中预览的文件。
 *  binary=非 utf-8；tooLarge=超过主进程预览上限（未读取内容） */
export type PendingFileNotice =
  | { kind: 'binary'; filePath: string }
  | { kind: 'tooLarge'; filePath: string; size: number };

/** 单个 workspace 的编辑器状态分片 */
interface WorkspaceSlice {
  tabs: EditorTab[];
  activeTab: string | null;
  /** 不可预览占位；瞬态——打开任一文本文件 / 激活任一 tab / 切换工作空间即清空 */
  pendingFileNotice: PendingFileNotice | null;
}

const EMPTY_SLICE: WorkspaceSlice = { tabs: [], activeTab: null, pendingFileNotice: null };

interface EditorState {
  /** 当前分片镜像（消费者直接读，勿单独写） */
  tabs: EditorTab[];
  activeTab: string | null;
  /** 当前分片镜像：不可预览占位（null = 无占位） */
  pendingFileNotice: PendingFileNotice | null;
  byWorkspace: Record<string, WorkspaceSlice>;
  currentWorkspaceId: string | null;

  /** 切换当前分片（App 顶层 effect 随 activeWorkspaceId 调用；null = 无工作空间） */
  setWorkspace: (workspaceId: string | null) => void;
  /** 不可预览文件被点击：当前分片写入占位（编辑区渲染占位卡，不建 tab） */
  showFileNotice: (notice: PendingFileNotice) => void;
  // 打开文件（已存在则仅激活，否则新建 tab 并激活）；workspaceId 缺省 = 当前
  // 空间，显式传入用于跨空间打开（消息 chip 的 workspaceId 取自消息本身）；
  // opts 仅用于新建 tab（已存在时只激活，不改 view / content）
  openFile: (
    filePath: string,
    content: string,
    workspaceId?: string,
    opts?: { previewKind?: PreviewKind; view?: TabView },
  ) => void;
  // 关闭 tab，关闭的是激活 tab 时回退到最后一个
  closeTab: (filePath: string) => void;
  // 关闭当前分片全部 tab（清空 tabs / activeTab / pendingFileNotice）；别空间分片不动
  closeAllTabs: () => void;
  // 切换预览 tab 的视图；仅 previewKind ∈ markdown/html/svg 生效，其余 no-op
  setTabView: (filePath: string, view: TabView) => void;
  // 更新某 tab 内容并标记为 dirty
  updateContent: (filePath: string, content: string) => void;
  // 标记某 tab 已保存（dirty 置 false）
  markSaved: (filePath: string) => void;
  // 切换激活 tab
  setActive: (filePath: string) => void;
  // 文件被删除时关闭对应 tab（active 关了则回退到最后一个）
  closeTabIfPath: (filePath: string) => void;
  // 文件被重命名/移动时更新对应 tab 的 filePath（保持 content/dirty）
  renameTab: (oldPath: string, newPath: string) => void;
}

/** 写入指定分片；该分片为当前分片时同步镜像顶层字段 */
function writeSlice(
  state: EditorState,
  workspaceId: string,
  slice: WorkspaceSlice,
): Partial<EditorState> {
  const mirrorsCurrent = workspaceId === state.currentWorkspaceId;
  return {
    byWorkspace: { ...state.byWorkspace, [workspaceId]: slice },
    ...(mirrorsCurrent
      ? {
          tabs: slice.tabs,
          activeTab: slice.activeTab,
          pendingFileNotice: slice.pendingFileNotice,
        }
      : {}),
  };
}

export const useEditorStore = create<EditorState>((set, get) => ({
  tabs: [],
  activeTab: null,
  pendingFileNotice: null,
  byWorkspace: {},
  currentWorkspaceId: null,

  setWorkspace: (workspaceId) => {
    const state = get();
    if (workspaceId === state.currentWorkspaceId) return;
    const slice =
      workspaceId === null ? EMPTY_SLICE : (state.byWorkspace[workspaceId] ?? EMPTY_SLICE);
    set({
      currentWorkspaceId: workspaceId,
      tabs: slice.tabs,
      activeTab: slice.activeTab,
      pendingFileNotice: slice.pendingFileNotice,
    });
  },

  showFileNotice: (notice) => {
    const state = get();
    const wsId = state.currentWorkspaceId;
    if (wsId === null) return;
    const slice = state.byWorkspace[wsId] ?? EMPTY_SLICE;
    const prev = slice.pendingFileNotice;
    if (prev !== null && prev.kind === notice.kind && prev.filePath === notice.filePath) return;
    set(writeSlice(state, wsId, { ...slice, pendingFileNotice: notice }));
  },

  openFile: (filePath, content, workspaceId, opts) => {
    const state = get();
    const target = workspaceId ?? state.currentWorkspaceId;
    if (target === null) return;
    const slice = state.byWorkspace[target] ?? EMPTY_SLICE;
    // 打开文本文件即清占位（占位是「未打开任何替代内容」时的编辑区主体）
    const cleared =
      slice.pendingFileNotice === null ? slice : { ...slice, pendingFileNotice: null };
    if (cleared.tabs.some((t) => t.filePath === filePath)) {
      // 已存在：只激活，不改其 view / content（保留用户在此 tab 上选过的视图）
      set(writeSlice(state, target, { ...cleared, activeTab: filePath }));
      return;
    }
    // 新 tab：仅当 opts.previewKind 存在才写入 previewKind；view 一并写入、缺省不写
    const tab: EditorTab = { filePath, content, dirty: false };
    if (opts?.previewKind !== undefined) tab.previewKind = opts.previewKind;
    if (opts?.view !== undefined) tab.view = opts.view;
    set(
      writeSlice(state, target, {
        ...cleared,
        tabs: [...cleared.tabs, tab],
        activeTab: filePath,
      }),
    );
  },

  closeAllTabs: () => {
    const state = get();
    const wsId = state.currentWorkspaceId;
    if (wsId === null) return;
    const slice = state.byWorkspace[wsId] ?? EMPTY_SLICE;
    if (
      slice.tabs.length === 0 &&
      slice.activeTab === null &&
      slice.pendingFileNotice === null
    ) {
      return;
    }
    set(writeSlice(state, wsId, EMPTY_SLICE));
  },

  setTabView: (filePath, view) => {
    const state = get();
    const wsId = state.currentWorkspaceId;
    if (wsId === null) return;
    const slice = state.byWorkspace[wsId] ?? EMPTY_SLICE;
    const target = slice.tabs.find((t) => t.filePath === filePath);
    if (
      target === undefined ||
      target.previewKind === undefined ||
      !SWITCHABLE_PREVIEW_KINDS.has(target.previewKind) ||
      target.view === view
    ) {
      return;
    }
    const tabs = slice.tabs.map((t) => (t.filePath === filePath ? { ...t, view } : t));
    set(writeSlice(state, wsId, { ...slice, tabs }));
  },

  closeTab: (filePath) => {
    const state = get();
    const wsId = state.currentWorkspaceId;
    if (wsId === null) return;
    const slice = state.byWorkspace[wsId] ?? EMPTY_SLICE;
    const tabs = slice.tabs.filter((t) => t.filePath !== filePath);
    if (tabs.length === slice.tabs.length) return;
    // 关闭的是激活 tab 时回退到最后一个，否则保持不变
    const activeTab =
      slice.activeTab === filePath
        ? tabs.length > 0
          ? tabs[tabs.length - 1]!.filePath
          : null
        : slice.activeTab;
    set(writeSlice(state, wsId, { ...slice, tabs, activeTab }));
  },

  updateContent: (filePath, content) => {
    const state = get();
    const wsId = state.currentWorkspaceId;
    if (wsId === null) return;
    const slice = state.byWorkspace[wsId] ?? EMPTY_SLICE;
    const tabs = slice.tabs.map((t) =>
      t.filePath === filePath ? { ...t, content, dirty: true } : t,
    );
    set(writeSlice(state, wsId, { ...slice, tabs }));
  },

  markSaved: (filePath) => {
    const state = get();
    const wsId = state.currentWorkspaceId;
    if (wsId === null) return;
    const slice = state.byWorkspace[wsId] ?? EMPTY_SLICE;
    const tabs = slice.tabs.map((t) => (t.filePath === filePath ? { ...t, dirty: false } : t));
    set(writeSlice(state, wsId, { ...slice, tabs }));
  },

  setActive: (filePath) => {
    const state = get();
    const wsId = state.currentWorkspaceId;
    if (wsId === null) return;
    const slice = state.byWorkspace[wsId] ?? EMPTY_SLICE;
    if (slice.activeTab === filePath && slice.pendingFileNotice === null) return;
    // 激活任一 tab 即清占位（预览定值：点 tab 返回编辑器）
    set(writeSlice(state, wsId, { ...slice, activeTab: filePath, pendingFileNotice: null }));
  },

  closeTabIfPath: (filePath) => {
    const state = get();
    const wsId = state.currentWorkspaceId;
    if (wsId === null) return;
    const slice = state.byWorkspace[wsId] ?? EMPTY_SLICE;
    if (!slice.tabs.some((t) => t.filePath === filePath)) return;
    get().closeTab(filePath);
  },

  renameTab: (oldPath, newPath) => {
    const state = get();
    const wsId = state.currentWorkspaceId;
    if (wsId === null) return;
    const slice = state.byWorkspace[wsId] ?? EMPTY_SLICE;
    const tabs = slice.tabs.map((t) => (t.filePath === oldPath ? { ...t, filePath: newPath } : t));
    const activeTab = slice.activeTab === oldPath ? newPath : slice.activeTab;
    set(writeSlice(state, wsId, { ...slice, tabs, activeTab }));
  },
}));
