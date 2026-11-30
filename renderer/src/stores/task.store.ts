// renderer/src/stores/task.store.ts
//
// 任务状态管理（B 子系统）:
//   - tasks：当前 workspace 内的任务列表（# 菜单 / 看板消费）
//   - load：全生命周期拉取（v2.3 P0 修复，spec §8.1）——不按状态过滤，
//     orderBy created_at_desc + limit 500 截断终态历史（保留最新 500 条：
//     ASC + limit 会保留最旧 500 条、隐藏第 501 条之后的新任务）；
//     两查合并（派发链摘出任务看板 P3）：看板查询〔非派发来源〕+ 派发链查询单列，
//     合并进同一个 tasks——看板组件经 selectBoardTasks 只读非派发任务，
//     会话界面（链卡 / 回复组 / 泳道）照常读到派发链；
//     看板 'all' 筛选（TaskSidebarPanel ACTIVE_STATUSES）与 # 菜单
//     （MentionInput 本地 MENU_STATUSES）各自过滤，职责分层
//   - create / update / transition：包装 ipc.task.*，成功后同步更新本地 tasks
//   - move / archive / unarchive / setDragging（看板重构 Task 10）：
//     move 乐观更新 + 行级回滚；pendingMoveCount/dragging 让 load 在
//     在途乐观 / 拖拽手持期间跳过（防 5s 轮询覆盖，Review Focus ④）
//
// zustand 单例 store；workspace 切换时由布局层调 reset() 清空再 load(nextWorkspaceId)。
import { create } from 'zustand';
import { ipc } from '../ipc/client';
import type { BoardColumnKey } from '../ipc/board-columns';
import type { TaskCreateBatchResult, TaskCreateInput, TaskOrigin, TaskRow, TaskStatus } from '../ipc/types';
import { boardOrigins, isBoardOrigin } from '../lib/board';

/**
 * 乐观状态映射（看板重构 Task 10）：目标列 → 列代表状态。
 * backlog 不在表内——backlog 列只做排序/换泳道，不隐含状态转换
 * （draft/pending 已是该列状态；主进程 move 仍是权威裁决）。
 */
const OPTIMISTIC_STATUS: Partial<Record<BoardColumnKey, TaskStatus>> = {
  assigned: 'assigned',
  active: 'in_progress',
  done: 'completed',
  closed: 'cancelled',
};

/** ensureTaskById 在途去重（同 taskId 补行进行中不重复发；模块级——不进响应式 state） */
const ensureInFlight = new Set<string>();

/**
 * 看板查询的来源（派发链摘出任务看板 P3）：入参先剔 'dispatch'、去重；与 boardOrigins() 集合
 * 相等（含为空）→ 取 boardOrigins()；否则保留调用方给的顺序。看板查询的 origin 键**恒带**——
 * 不带键 = 不过滤 = 把派发链查回来。
 */
function resolveBoardOrigin(origin?: readonly TaskOrigin[]): TaskOrigin[] {
  const all = boardOrigins();
  const given: TaskOrigin[] = origin === undefined ? [] : [...new Set(origin.filter(isBoardOrigin))];
  const isFullSet = given.length === 0 || (given.length === all.length && all.every((o) => given.includes(o)));
  return isFullSet ? all : given;
}

/**
 * 看板读的派生选择器（派发链摘出任务看板 P3 §5.5）：store 的 tasks 是两查合并的全集（会话
 * 界面要读派发链），看板组件一律经本选择器取「非派发任务」。按 tasks 的**引用**做模块级缓存——
 * zustand 的 create 不传 equalityFn，不缓存则每次 store 变更（loading / selectedTaskId / dragging）
 * 所有看板组件都重渲。同一引用必然同一内容，缓存不会串状态。
 */
let boardCache: { source: TaskRow[]; result: TaskRow[] } = { source: [], result: [] };
export function selectBoardTasks(state: TaskState): TaskRow[] {
  if (state.tasks !== boardCache.source) {
    boardCache = { source: state.tasks, result: state.tasks.filter((t) => isBoardOrigin(t.origin)) };
  }
  return boardCache.result;
}

export interface TaskState {
  tasks: TaskRow[];
  loading: boolean;
  error: string | null;
  /** 看板选中任务（P2 Task 3 从 TaskBoardView 本地 state 提升：侧边栏写、主区读） */
  selectedTaskId: string | null;
  setSelectedTaskId: (id: string | null) => void;
  /** 当前 tasks 所属的 workspace ID；load 切换 workspace 时据此重置选中态与列表 */
  currentWorkspaceId: string | null;
  /** 在途乐观 move 计数：>0 时 load 跳过（防轮询覆盖在途乐观态） */
  pendingMoveCount: number;
  /** 拖拽手持中：load 跳过（防轮询刷新导致列表跳动打断拖拽） */
  dragging: boolean;
  setDragging: (dragging: boolean) => void;

  /**
   * 全生命周期拉取（v2.3 P0 修复，spec §8.1）——不按状态过滤，
   * orderBy created_at_desc + limit 500 截断终态历史（保留最新 500 条：
   * ASC + limit 会保留最旧 500 条、隐藏第 501 条之后的新任务）。
   * 两查合并（派发链摘出任务看板 P3 §5.5）：① 看板查询——来源恒为非派发全集（或用户筛选
   * 的子集）；② 派发链查询——origin = ['dispatch'] 单列。两个窗口各 500、互不挤占（今天派发行
   * 已多于用户行，共用窗口会把用户较早的任务挤出看板）。合并后进同一个 tasks 数组（会话
   * 消费方零改动），按 createdAt 降序、同刻按 id 降序。
   */
  load: (workspaceId: string, opts?: { origin?: TaskOrigin[] }) => Promise<void>;
  create: (input: Parameters<typeof ipc.task.create>[0]) => Promise<TaskRow>;
  /**
   * M3.3 批量创建（单 IPC task:createBatch，替换 CreateTaskDialog 逐行循环）：
   * 部分成功允许——ok 行按批内顺序 append 本地 tasks，失败项原样返回由调用方
   * 做 per-line 错误展示；整批 rejection（超 50 上限等）rethrow 且本地不动。
   * 批内先行项按序引用语义：主进程逐项**顺序**落库（items 数组序即落库序），
   * 后行可依赖批内前行已落库的任务——renderer 只须保持用户输入顺序原样传递。
   */
  createBatch: (items: TaskCreateInput[]) => Promise<TaskCreateBatchResult>;
  update: (id: string, patch: Partial<Omit<TaskRow, 'id' | 'createdAt'>>) => Promise<void>;
  transition: (
    id: string,
    to: TaskStatus,
    extraPatch?: Partial<Omit<TaskRow, 'id' | 'createdAt'>>,
  ) => Promise<void>;
  /**
   * 拖拽落点单一通道（看板重构 Task 6/10）：本地先乐观变（列代表状态 +
   * groupId），IPC 成功用返回行覆盖，失败回滚目标行并 rethrow（上层 toast）。
   * opts.reason 随打回（submitted→assigned）透传（v2 生命周期 Task 8）。
   */
  move: (
    id: string,
    target: Parameters<typeof ipc.task.move>[1],
    opts?: Parameters<typeof ipc.task.move>[2],
  ) => Promise<void>;
  /**
   * 顶置开关（迁移 050）：乐观置 pinnedAt（本地 Date.now() 即时生效排序），
   * IPC 成功用权威行覆盖，失败回滚目标行并 rethrow（上层 toast）。
   */
  pin: (id: string, pinned: boolean) => Promise<void>;
  /** 归档：成功即本地剔除（load 默认排除归档行，与之对齐）；失败 rethrow 本地不动 */
  archive: (id: string) => Promise<void>;
  /** 解档：成功即把返回行塞回 tasks */
  unarchive: (id: string) => Promise<void>;
  /**
   * 终审 C1 live 增量补行 / 现值刷新：按 taskId 单查 ipc.task.get 后 upsert。
   * 触发点① lane.store receiveLaneStatus 发现链簿记行缺席——task.store 的加载
   * 点只有看板轮询 / MentionInput mount / 归档面板，IM 视图停留期间新派生的
   * 链无任何刷新面，无此补行则运行面板链卡永不挂载；② task:runChanged——
   * accept/reject 等终局翻转后 store 内已有行现值刷新（面板链卡状态不陈旧）。
   * 在途去重（同 taskId 补行进行中不重复发）；失败/缺行静默（后续推送自然
   * 重试，不置 error）；乐观 move / 拖拽手持期间跳过（与 load 同一防覆盖纪律）。
   */
  ensureTaskById: (taskId: string) => Promise<void>;
  reset: () => void;
}

export const useTaskStore = create<TaskState>((set, get) => ({
  tasks: [],
  loading: false,
  error: null,
  selectedTaskId: null,
  currentWorkspaceId: null,
  pendingMoveCount: 0,
  dragging: false,
  setSelectedTaskId: (id) => set({ selectedTaskId: id }),
  setDragging: (dragging) => set({ dragging }),

  load: async (workspaceId, opts) => {
    // 在途乐观 move / 拖拽手持中跳过本轮（Review Focus ④：
    // 5s 轮询会用在途乐观态之前的服务端快照覆盖本地，造成卡片跳回）
    if (get().pendingMoveCount > 0 || get().dragging) return;
    // workspace 切换时重置选中态与列表（看板隔离）：TaskDetailPanel 按 taskId
    // 直查 ipc.task.get，旧 ws 的选中残留会把旧任务详情顶进新 ws 看板
    if (get().currentWorkspaceId !== workspaceId) {
      set({ currentWorkspaceId: workspaceId, selectedTaskId: null, tasks: [] });
    }
    set({ loading: true, error: null });
    try {
      // v2.3：全生命周期拉取（spec §8.1）——单用户桌面端任务量级下
      // 全量 + 本地过滤足够；终态历史靠 limit 500 截断（保留最新 500 条）。
      // 两查并行（派发链摘出任务看板 P3）：看板查询恒带非派发来源，派发链查询单列
      const [boardRows, dispatchRows] = await Promise.all([
        ipc.task.list({
          workspaceId,
          orderBy: 'created_at_desc',
          limit: 500,
          origin: resolveBoardOrigin(opts?.origin),
        }),
        ipc.task.list({ workspaceId, orderBy: 'created_at_desc', limit: 500, origin: ['dispatch'] }),
      ]);
      const tasks = [...boardRows, ...dispatchRows].sort(
        (a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      );
      set({ tasks, loading: false });
    } catch (err) {
      set({ loading: false, error: (err as Error).message });
    }
  },

  create: async (input) => {
    const created = await ipc.task.create(input);
    set((s) => ({ tasks: [...s.tasks, created] }));
    return created;
  },

  createBatch: async (items) => {
    const result = await ipc.task.createBatch({ items });
    // M3.3：TaskRow 新字段（blocked/blockedBy/parentTaskId）随主进程返回行整体
    // 透传进本地 tasks——store 不做字段裁剪，派生态消费方（角标/DAG 分层）直接读
    const okRows = result.results.flatMap((r) => (r.ok ? [r.task] : []));
    if (okRows.length > 0) {
      set((s) => ({ tasks: [...s.tasks, ...okRows] }));
    }
    return result;
  },

  update: async (id, patch) => {
    await ipc.task.update(id, patch);
    set((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)) }));
  },

  transition: async (id, to, extraPatch) => {
    const updated = await ipc.task.transition(id, to, extraPatch);
    set((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? updated : t)) }));
  },

  move: async (id, target, opts) => {
    // 行级快照：失败时只回滚目标行（非整表快照——并发在途的其他 move
    // 成功行不被踩踏；若期间列表已被 reset/切换，id 不匹配自然 no-op）
    const snapshotRow = get().tasks.find((t) => t.id === id) ?? null;
    set((s) => ({
      pendingMoveCount: s.pendingMoveCount + 1,
      tasks: s.tasks.map((t) =>
        t.id === id
          ? { ...t, groupId: target.groupId, status: OPTIMISTIC_STATUS[target.column] ?? t.status }
          : t,
      ),
    }));
    try {
      // opts 透传打回理由（Task 21）；未传时保持两参调用形态（既有 wire 契约不变）
      const updated =
        opts !== undefined ? await ipc.task.move(id, target, opts) : await ipc.task.move(id, target);
      // 权威行覆盖：服务端状态机裁决 + updatedAt 等服务端字段生效
      set((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? updated : t)) }));
    } catch (err) {
      if (snapshotRow) {
        set((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? snapshotRow : t)) }));
      }
      throw err; // 上层 toast
    } finally {
      // Math.max 防 reset 交错产生负计数（reset 清零后本 move 的 finally 再减）
      set((s) => ({ pendingMoveCount: Math.max(0, s.pendingMoveCount - 1) }));
    }
  },

  pin: async (id, pinned) => {
    const snapshotRow = get().tasks.find((t) => t.id === id) ?? null;
    // 乐观值与服务端同源语义（Date.now()）；排序即时生效
    set((s) => ({
      tasks: s.tasks.map((t) => (t.id === id ? { ...t, pinnedAt: pinned ? Date.now() : null } : t)),
    }));
    try {
      const updated = await ipc.task.setPinned(id, pinned);
      set((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? updated : t)) }));
    } catch (err) {
      if (snapshotRow) {
        set((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? snapshotRow : t)) }));
      }
      throw err; // 上层 toast
    }
  },

  archive: async (id) => {
    await ipc.task.archive(id); // 非终态 reject → 本地不动，错误上抛
    set((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) }));
  },

  unarchive: async (id) => {
    const restored = await ipc.task.unarchive(id);
    set((s) => ({ tasks: [...s.tasks, restored] }));
  },

  ensureTaskById: async (taskId) => {
    if (ensureInFlight.has(taskId)) return;
    if (get().pendingMoveCount > 0 || get().dragging) return;
    ensureInFlight.add(taskId);
    try {
      const row = await ipc.task.get(taskId);
      if (row === null) return; // 行不存在（已删除等）——静默，不置 error
      // 跨工作区防线：append 只收当前 store 工作区的行（旧工作空间链的晚到
      // 推送不得污染切换后的看板；replace 的行本就来自 store，无此顾虑）
      const s = get();
      if (!s.tasks.some((t) => t.id === row.id) && s.currentWorkspaceId !== row.workspaceId) {
        return;
      }
      set((cur) => ({
        tasks: cur.tasks.some((t) => t.id === row.id)
          ? cur.tasks.map((t) => (t.id === row.id ? row : t))
          : [...cur.tasks, row],
      }));
    } catch {
      // 静默：后台尽力路径，下条 lane-status / runChanged 重试
    } finally {
      ensureInFlight.delete(taskId);
    }
  },

  reset: () =>
    set({
      tasks: [],
      loading: false,
      error: null,
      selectedTaskId: null,
      currentWorkspaceId: null,
      pendingMoveCount: 0,
      dragging: false,
    }),
}));

/**
 * task:runChanged 订阅（终审 C1 终局陈旧修复；App.tsx 顶层调用一次，范式同
 * lane.store 的 subscribeLaneStatusChannel）。run 状态变化点（新建 / 每次转移
 * ——lifecycle-runs 单点推送，含 accept/reject 两段式验收终局）→ store 内
 * 已有行经 ensureTaskById 现值刷新；不在 store 的 taskId 不拉取（500 窗口
 * 外行由 load 语义负责）。选型说明：lane-status 推送在链终局后不再有值变化，
 * 无法充当 accept/reject 后的刷新触发，故挂 runChanged。
 */
export function subscribeTaskRunChangedRefresh(): () => void {
  return ipc.task.onTaskRunChanged((e) => {
    const s = useTaskStore.getState();
    if (s.tasks.some((t) => t.id === e.taskId)) void s.ensureTaskById(e.taskId);
  });
}
