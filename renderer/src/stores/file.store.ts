// renderer/src/stores/file.store.ts
// 文件树状态管理：按目录路径缓存 DirEntry 列表、记录展开/折叠的目录、当前选中文件
import { create } from 'zustand';
import { ipc } from '../ipc/client';
import type { DirEntry } from '../ipc/types';

interface FileState {
  // 按目录路径缓存其直接子条目，避免重复 IPC 调用
  tree: Map<string, DirEntry[]>;
  // 已展开的目录路径集合（根目录默认展开）
  expandedDirs: Set<string>;
  // 当前选中的文件全路径（相对 workspace 根）
  selectedFile: string | null;
  /** 当前选中目录（新建文件的落点）。'.' 表示根目录。不持久化 */
  selectedDir: string;
  error: string | null;
  // 当前激活的 workspace ID，用于按 workspace 隔离展开态持久化（null=未初始化）
  workspaceId: string | null;

  // 拉取指定目录的条目并写入缓存
  loadDir: (workspaceId: string, dirPath: string) => Promise<void>;
  // 切换激活 workspace：从专属 key 加载展开态；同一 workspace 重复调用不重载
  initWorkspace: (workspaceId: string) => void;
  // 切换目录展开/折叠状态
  toggleDir: (dirPath: string) => void;
  // 记录选中的文件
  selectFile: (filePath: string) => void;
  /** 设为当前选中目录（单击文件夹时调用） */
  selectDir: (dirPath: string) => void;
  // 折叠全部目录，回到仅根目录展开的初始状态
  collapseAll: () => void;
  // 失效指定目录缓存并重新拉取（刷新）
  refreshDir: (workspaceId: string, dirPath: string) => Promise<void>;
  // 新建文件或目录，完成后刷新其父目录缓存
  createPath: (workspaceId: string, filePath: string, type: 'file' | 'dir') => Promise<void>;
  // 删除文件或目录，完成后刷新其父目录缓存
  deletePath: (workspaceId: string, filePath: string) => Promise<void>;
  // 重命名/移动，完成后刷新源与目标父目录缓存
  renamePath: (workspaceId: string, srcPath: string, dstPath: string) => Promise<void>;
  /** 刷新所有已缓存目录（视图切换时同步外部变更） */
  refreshAllCached: (workspaceId: string) => Promise<void>;
  /** 定位到指定目录：先校验存在，再展开全部祖先与自身、按需加载未缓存祖先并设为选中目录 */
  revealDir: (workspaceId: string, dirPath: string) => Promise<void>;
}

// 按 workspace 隔离的展开态持久化 key
const expandedKey = (workspaceId: string): string => `fileTree.expanded.${workspaceId}`;

// revealDir 并发与跨工作空间异步竞态守卫（单调递增序号）
let revealSeq = 0;

// 将展开态写入当前 workspace 的专属 key；无 workspace 或写入失败时静默
const persistExpanded = (workspaceId: string | null, expanded: Set<string>): void => {
  if (!workspaceId) return;
  try {
    localStorage.setItem(expandedKey(workspaceId), JSON.stringify([...expanded]));
  } catch {
    // localStorage 写入失败不影响内存中的展开状态
  }
};

/**
 * 清掉指定工作空间的展开态持久化键（工作空间删除成功后由 `workspace.store.remove` 调用，
 * 设计 docs/specs/2026-12-19-workspace-delete-teardown-design.md §5.7）。
 * 普通导出函数——不进 store 的 state / action，不碰内存里的展开态（那是当前激活空间的）。
 * 尽力而为：键不存在时本就是 no-op；localStorage 不可用时只留痕（console.warn）、不向上抛
 * ——偏好清理发生在删除已经成功之后，不能把它报成一次失败的删除。
 */
export const clearExpandedPrefs = (workspaceId: string): void => {
  const key = expandedKey(workspaceId);
  try {
    localStorage.removeItem(key);
  } catch (error) {
    // localStorage 不可用（隐私模式 / 安全上下文拒绝）：孤儿偏好键无害，不向上抛；
    // 留痕与另两把键的清理函数同一句文案（三把键的清理由 workspace.store.remove 依次调用）
    console.warn('清理工作空间本地偏好失败', { workspaceId, key, error });
  }
};

export const useFileStore = create<FileState>((set, get) => ({
  tree: new Map(),
  expandedDirs: new Set<string>(['.']),
  selectedFile: null,
  selectedDir: '.',
  error: null,
  workspaceId: null,

  loadDir: async (workspaceId, dirPath) => {
    const entries = await ipc.file.list(workspaceId, dirPath);
    set((state) => {
      // 复制原 Map 以触发 React 重渲染（Map 引用变更）
      const tree = new Map(state.tree);
      tree.set(dirPath, entries);
      return { tree };
    });
  },

  initWorkspace: (workspaceId) => {
    // 同一 workspace 重复初始化直接跳过，避免覆盖内存中的展开态
    if (get().workspaceId === workspaceId) return;
    let expanded: Set<string>;
    try {
      const stored = localStorage.getItem(expandedKey(workspaceId));
      expanded = new Set(stored ? (JSON.parse(stored) as string[]) : ['.']);
    } catch {
      expanded = new Set(['.']);
    }
    // 切换 workspace 时重置选中目录为根（selectedDir 不跨 workspace 持久化）
    set({ workspaceId, expandedDirs: expanded, selectedDir: '.' });
  },

  toggleDir: (dirPath) => {
    set((state) => {
      const expanded = new Set(state.expandedDirs);
      if (expanded.has(dirPath)) {
        expanded.delete(dirPath);
      } else {
        expanded.add(dirPath);
      }
      persistExpanded(state.workspaceId, expanded);
      return { expandedDirs: expanded };
    });
  },

  // 选中文件时重置选中目录为根：避免文件与文件夹同时高亮；
  // 且选中文件意味着用户当前焦点在文件内容而非目录创建上下文。
  selectFile: (filePath) => set({ selectedFile: filePath, selectedDir: '.' }),

  // 选中目录时清空文件选中：同一时刻只有一项高亮。
  selectDir: (dirPath) => set({ selectedDir: dirPath, selectedFile: null }),

  collapseAll: () => {
    const expanded = new Set(['.']);
    persistExpanded(get().workspaceId, expanded);
    set({ expandedDirs: expanded });
  },

  refreshDir: async (workspaceId, dirPath) => {
    // 先失效缓存再重新加载，确保触发 UI 重渲染
    set((state) => {
      const tree = new Map(state.tree);
      tree.delete(dirPath);
      return { tree };
    });
    const entries = await ipc.file.list(workspaceId, dirPath);
    set((state) => {
      const tree = new Map(state.tree);
      tree.set(dirPath, entries);
      return { tree };
    });
  },

  createPath: async (workspaceId, filePath, type) => {
    set({ error: null });
    try {
      await ipc.file.create(workspaceId, filePath, type);
      // 取父目录路径：根目录下文件父目录为 '.'；否则截到最后一个 '/'
      const parent = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '.';
      await get().refreshDir(workspaceId, parent);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  deletePath: async (workspaceId, filePath) => {
    set({ error: null });
    try {
      await ipc.file.delete(workspaceId, filePath);
      const parent = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '.';
      await get().refreshDir(workspaceId, parent);
      // 维护 selectedDir 一致性：删除的路径是 selectedDir 本身或其祖先时重置为根
      const sel = get().selectedDir;
      if (sel === filePath || sel.startsWith(filePath + '/')) {
        set({ selectedDir: '.' });
      }
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  renamePath: async (workspaceId, srcPath, dstPath) => {
    set({ error: null });
    try {
      await ipc.file.rename(workspaceId, srcPath, dstPath);
      const srcParent = srcPath.includes('/') ? srcPath.slice(0, srcPath.lastIndexOf('/')) : '.';
      const dstParent = dstPath.includes('/') ? dstPath.slice(0, dstPath.lastIndexOf('/')) : '.';
      await get().refreshDir(workspaceId, srcParent);
      if (srcParent !== dstParent) await get().refreshDir(workspaceId, dstParent);
      // 维护 selectedDir 一致性：重命名的是 selectedDir 本身或其祖先时同步更新
      const sel = get().selectedDir;
      if (sel === srcPath) {
        set({ selectedDir: dstPath });
      } else if (sel.startsWith(srcPath + '/')) {
        set({ selectedDir: dstPath + sel.slice(srcPath.length) });
      }
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  /** 刷新所有已缓存目录（视图切换时同步外部变更） */
  refreshAllCached: async (workspaceId) => {
    const cachedDirs = [...get().tree.keys()];
    // 直接并行拉取并更新缓存，不复用 refreshDir：
    // refreshDir 的 delete-then-set 会让 entries 短暂变为 undefined，触发 FileTreeView
    // 已缓存目录的 useEffect 重复调用 loadDir，导致 list 被调两次（一次直接、一次 loadDir）。
    await Promise.all(
      cachedDirs.map(async (dir) => {
        const entries = await ipc.file.list(workspaceId, dir);
        set((state) => {
          const tree = new Map(state.tree);
          tree.set(dir, entries);
          return { tree };
        });
      }),
    );
  },

  /** 定位到指定目录（spec §4.4.4）：先核验目标存在，再加载未缓存祖先、展开路径链并选中 */
  revealDir: async (workspaceId, dirPath) => {
    const normPath = dirPath.trim().replace(/\/+$/, '');
    if (normPath === '') {
      throw new Error('无效目录路径');
    }
    const seq = ++revealSeq;
    const startWs = get().workspaceId;
    const isStale = (): boolean => {
      if (seq !== revealSeq) return true;
      const curWs = get().workspaceId;
      return curWs !== startWs && curWs !== workspaceId;
    };

    // 校验目标目录存在（失败直接 reject，不拉祖先、不修改展开/选中状态）
    const targetEntries = await ipc.file.list(workspaceId, normPath);
    if (isStale()) return;

    // 收集需要展开的祖先目录（'.' 与逐级父目录）
    const ancestors: string[] = [];
    if (normPath !== '.') {
      ancestors.push('.');
      const parts = normPath.split('/');
      for (let i = 0; i < parts.length - 1; i++) {
        ancestors.push(parts.slice(0, i + 1).join('/'));
      }
    }
    const dirsToExpand = [...ancestors, normPath];

    // 并行拉取未缓存祖先目录（若当前缓存属于别的工作空间则视为未缓存）
    const sameWorkspaceBefore =
      get().workspaceId === null || get().workspaceId === workspaceId;
    const uncachedAncestors = ancestors.filter(
      (anc) => !sameWorkspaceBefore || !get().tree.has(anc),
    );
    const loadedAncestors = await Promise.all(
      uncachedAncestors.map(
        async (anc) => [anc, await ipc.file.list(workspaceId, anc)] as const,
      ),
    );
    if (isStale()) return;

    // 若尚未绑定到该 workspace，先初始化以载入该空间持久化展开态；
    // 这样随后切换到 files 视图时 FileTree 调 initWorkspace(workspaceId) 会命中早返回，
    // 不会把刚写入的 selectedDir / expandedDirs 重置回 '.'。
    const currentWs = get().workspaceId;
    const preserveTree = currentWs === null || currentWs === workspaceId;
    const prevExpanded = currentWs === null ? get().expandedDirs : null;
    if (currentWs !== workspaceId) {
      get().initWorkspace(workspaceId);
    }
    set((state) => {
      const tree = preserveTree ? new Map(state.tree) : new Map<string, DirEntry[]>();
      for (const [anc, entries] of loadedAncestors) {
        tree.set(anc, entries);
      }
      tree.set(normPath, targetEntries);
      const expanded = new Set(state.expandedDirs);
      if (prevExpanded !== null) {
        for (const dir of prevExpanded) expanded.add(dir);
      }
      for (const dir of dirsToExpand) {
        expanded.add(dir);
      }
      persistExpanded(workspaceId, expanded);
      return {
        tree,
        expandedDirs: expanded,
        selectedDir: normPath,
        selectedFile: null,
      };
    });
  },
}));
