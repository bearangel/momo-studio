// renderer/src/stores/workspace.store.ts
// Workspace 状态管理：列表加载、创建、切换激活 workspace。
// v2.7 T10：激活变化（load 默认项 / create 新建 / select 用户切换）经
// workspace:switch 通知 main（浏览器子系统视图生命周期收口）；通知失败静默——
// 通知是异步旁路，不阻塞本地激活状态。
// 重启恢复：上次活跃 id 持久化到 localStorage['momo.activeWorkspace']——
// 激活的单一真相源在 renderer 侧收敛于此键 + activeWorkspaceId，load 优先恢复。
// D6 走查修复（关标签 ≠ 删除）：closedIds 记录已关闭标签的 workspace id，
// 会话级状态刻意不持久化——重启后全部工作空间标签恢复显示；删除仍走 remove
// （ipc.workspace.delete，毁灭性）；删除成功后顺带清掉该空间的三把本地偏好键
// （会话发起器常用 / 最近、文件树展开态、会话分组折叠态——设计
// 2026-12-19-workspace-delete-teardown §5.7 / 附录 C9）。
import { create } from 'zustand';
import { ipc } from '../ipc/client';
import type { Workspace, CreateWorkspaceInput } from '../ipc/types';
import { clearLauncherPrefs } from '../lib/session-launcher-prefs';
import { clearSessionGroupCollapsedPrefs } from '../lib/session-group-prefs';
import { clearExpandedPrefs } from './file.store';

/** 上次活跃 workspace 的持久化键 */
const ACTIVE_WS_KEY = 'momo.activeWorkspace';

/** 通知 main 激活切换（fire-and-forget；IPC 故障不影响本地状态） */
function notifySwitch(id: string | null): void {
  if (!id) return;
  void ipc.workspace.switch(id).catch(() => {});
}

/** 读取持久化的上次活跃 id；读取失败（隐私模式等）按无持久值处理 */
function readPersistedActive(): string | null {
  try {
    return localStorage.getItem(ACTIVE_WS_KEY);
  } catch {
    return null;
  }
}

/** 持久化激活 id；写入失败静默——不影响内存中的激活状态 */
function persistActive(id: string | null): void {
  if (!id) return;
  try {
    localStorage.setItem(ACTIVE_WS_KEY, id);
  } catch {
    // localStorage 写入失败不影响激活语义（下次启动回退列表首项）
  }
}

interface WorkspaceState {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  loading: boolean;
  error: string | null;
  /**
   * 已关闭标签的 workspace id（D6：关闭 ≠ 删除）。会话级状态，刻意不持久化——
   * 重启后全部工作空间标签恢复显示；可见标签 = workspaces 排除本列表。
   */
  closedIds: string[];

  // 拉取 workspace 列表，默认激活第一个
  load: () => Promise<void>;
  // 创建 workspace 并自动激活
  create: (input: CreateWorkspaceInput) => Promise<Workspace>;
  // 切换激活的 workspace
  select: (id: string) => void;
  // 关闭标签（非删除）：加入 closedIds；关闭激活项时切到剩余可见首个（无则置 null）
  closeTab: (id: string) => void;
  // 重新打开已关闭的标签：移出 closedIds 并激活（select 语义）
  reopenTab: (id: string) => void;
  // 获取当前激活的 workspace（无则 null）
  getActive: () => Workspace | null;
  // 设为/取消默认会话 agent（instanceId=null 表示取消），完成后刷新 workspaces
  setDefaultAgent: (workspaceId: string, instanceId: string | null) => Promise<void>;
  // 删除 workspace 并刷新列表（删除激活项时由 load 回退到首个）；成功后清掉该空间的
  // 三把本地偏好键，失败抛错给调用方提示（失败路径偏好键不动）
  remove: (id: string) => Promise<void>;
  // 重命名 workspace，成功后本地同步名称；失败抛错且本地名称不变
  rename: (id: string, name: string) => Promise<void>;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  workspaces: [],
  activeWorkspaceId: null,
  loading: false,
  error: null,
  closedIds: [],

  load: async () => {
    set({ loading: true, error: null });
    try {
      const list = await ipc.workspace.list();
      // 保 active 守卫（M2.3 T5 件7，T4 排查 P-A/P-C 两缺陷修复）：
      //   ① 内存激活值仍在列表 → 保内存值且不重放 persist/notify——消除
      //      listChanged 重拉对 main 激活单点的 notifySwitch 重放（多页面污染窗口），
      //      persisted 失效回退 list[0] 也不再夺走内存值；
      //   ② 内存 null 且此前已有列表（全关态）→ 不从 persisted 复活已关闭空间
      //      （P-A 复活路径：closedIds 残留 + tab 不可见的视觉撕裂）；
      //   ③ boot / 0-ws 翻转 / 内存值已失效（被删）→ 原恢复语义：persisted 命中
      //      列表则恢复，否则回退列表首项（noUncheckedIndexedAccess 下需非空断言）
      const prev = get();
      const memory = prev.activeWorkspaceId;
      let activeId: string | null = null;
      let replaySideEffects = true;
      if (list.length > 0) {
        if (memory !== null && list.some((w) => w.id === memory)) {
          activeId = memory;
          replaySideEffects = false;
        } else if (memory === null && prev.workspaces.length > 0) {
          activeId = null;
          replaySideEffects = false;
        } else {
          const persisted = readPersistedActive();
          activeId = list.some((w) => w.id === persisted) ? persisted : list[0]!.id;
        }
      }
      set({ workspaces: list, activeWorkspaceId: activeId, loading: false });
      if (replaySideEffects) {
        persistActive(activeId); // 回退/恢复结果落盘，保证持久键与激活一致
        notifySwitch(activeId); // 初始激活通知 main（boot 初始激活的 renderer 侧来源）
      }
    } catch (err) {
      set({ loading: false, error: (err as Error).message });
    }
  },

  create: async (input) => {
    const ws = await ipc.workspace.create(input);
    // 新建的 workspace 插入到列表头部并设为激活
    set((state) => ({
      workspaces: [ws, ...state.workspaces],
      activeWorkspaceId: ws.id,
    }));
    persistActive(ws.id); // 新建即激活——持久化供下次启动恢复
    notifySwitch(ws.id); // 新建即激活——通知 main 收口浏览器钩子
    return ws; // D7：调用方读 gitInitialized（git 失败 toast）
  },

  select: (id) => {
    set({ activeWorkspaceId: id });
    persistActive(id); // 用户切换 tab——持久化供下次启动恢复
    notifySwitch(id); // 用户切换 tab——main 侧切走旧 ws / 激活新 ws
  },

  closeTab: (id) => {
    const state = get();
    // 未知 id / 已关闭 id：幂等 no-op
    if (!state.workspaces.some((w) => w.id === id) || state.closedIds.includes(id)) return;
    const closedIds = [...state.closedIds, id];
    let activeWorkspaceId = state.activeWorkspaceId;
    if (activeWorkspaceId === id) {
      // 关闭激活标签 → 切到剩余可见首个；全部关闭 → null（App 渲染重开面板）
      const next = state.workspaces.find((w) => !closedIds.includes(w.id));
      activeWorkspaceId = next ? next.id : null;
    }
    set({ closedIds, activeWorkspaceId });
    // 切换旁路与 select 对齐（持久化 + 通知 main）；置 null 无旁路——
    // 持久键保留原值，下次启动 load 据此恢复该 workspace（重启恢复语义的一部分）
    if (activeWorkspaceId !== null && activeWorkspaceId !== state.activeWorkspaceId) {
      persistActive(activeWorkspaceId);
      notifySwitch(activeWorkspaceId);
    }
  },

  reopenTab: (id) => {
    set((state) => ({ closedIds: state.closedIds.filter((cid) => cid !== id) }));
    get().select(id);
  },

  getActive: () => {
    const { workspaces, activeWorkspaceId } = get();
    return workspaces.find((w) => w.id === activeWorkspaceId) ?? null;
  },

  setDefaultAgent: async (workspaceId, instanceId) => {
    set({ error: null });
    try {
      await ipc.workspace.setDefaultAgent(workspaceId, instanceId);
      // 刷新 workspace 列表以拿到新的 defaultAgentInstanceId
      const list = await ipc.workspace.list();
      set({ workspaces: list });
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  remove: async (id) => {
    set({ error: null });
    try {
      await ipc.workspace.delete(id);
      // 删除已成功：清掉该空间在 renderer 侧的三把本地偏好键（会话发起器常用 / 最近、
      // 文件树展开态、会话分组折叠态——键函数住在各自的模块里）。放在 IPC 成功之后：
      // 失败路径走 catch，工作空间原样保留时它的偏好也原样保留。三个清理函数自己吞
      // localStorage 异常、逐个留痕
      clearLauncherPrefs(id);
      clearExpandedPrefs(id);
      clearSessionGroupCollapsedPrefs(id);
      // 同步清掉该 id 的关闭标记，防 closedIds 残留死 id
      set((state) => ({ closedIds: state.closedIds.filter((cid) => cid !== id) }));
      await get().load();
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  rename: async (id, name) => {
    set({ error: null });
    try {
      await ipc.workspace.rename(id, name);
      set((state) => ({
        workspaces: state.workspaces.map((w) => (w.id === id ? { ...w, name } : w)),
      }));
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },
}));

/**
 * 订阅主进程 workspace:listChanged（M2.1 D3：镜像应用等 renderer 无感知的落库
 * 路径）→ 重拉列表。App 顶层挂载一次（subscribeSessionChannels 同款纪律）。
 * load 按持久键恢复激活——镜像落地的新空间不夺当前激活；0-ws 态收到镜像即
 * 翻转入主壳（冷启动链）。
 */
export function subscribeWorkspaceListChanged(): () => void {
  return ipc.workspace.onListChanged(() => {
    void useWorkspaceStore.getState().load();
  });
}
