// renderer/src/components/task-board/TaskBoardView.tsx
//
// 任务看板主区（看板重构 Task 12 改造）：
//   - 顶部标题栏：SidebarRestoreButton + 标题（并发徽标在 BoardToolbar）
//   - BoardToolbar：搜索/指派人筛选（filterBoardTasks 生效）/ 泳道模式开关
//     （Task 12 接线；localStorage 持久化）/ 并发徽标 / 归档入口（Task 14 接线
//     ArchivePanel）/ 新建任务（CreateTaskDialog）
//   - BoardCanvas：DndContext 拖拽画板（泳道 splitLanes / 平铺单道；拖拽三分支
//     语义与 DragOverlay 见 BoardCanvas 头注）
//   - 归档视图分支（selectedArchivedGroupId 非 null）：ArchivedBoardSection 只读
//     泳道替换 BoardCanvas（数据本组件拉取；组行点击入口在侧边栏
//     ArchivedGroupSection，选中互斥契约单点在 group.store）
//   - selectedTaskId → TaskDetailDrawer 右侧滑入抽屉叠加（主区互斥渲染退役，
//     Task 12 起画板常驻；进入归档视图时清空防可编辑抽屉叠在只读视图上）
//
// 数据流（保持不变）：
//   - mount 时 task.store.load(workspaceId) 全生命周期拉取 + 每 5s 轮询
//     （拖拽手持/在途乐观 move 期间 store 内部自守卫跳过）
//   - group.store.load 与任务并行拉取一次（spec §6；组变更走 store 动作本地同步）
//   - 并发从本地 tasks 派生（active=in_progress / queued=assigned）；max 接
//     settings:getGlobal 的 maxConcurrentTasks，失败/缺字段 fallback 3
//   - selectedTaskId 持有在 task.store——点卡片写入，抽屉读
//
// 泳道模式默认值（spec §5.3）：无持久化偏好时有活跃组→lanes、无组→flat；
// 用户手动切换写 localStorage（纯 UI 偏好不入库），key 见 LANE_MODE_STORAGE_KEY。
// workspace 切换由父层（MiddlePanel）控制，本组件按 workspaceId prop 重 load。
// M3.3：第三值 dag（依赖图视图，spec §2.2）——只由用户手动选择持久化，
// 派生默认逻辑不变（不产 dag）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ipc } from '../../ipc/client';
import type { GlobalSettings, GroupRow, TaskOrigin, TaskRow } from '../../ipc/types';
import { boardOrigins, filterBoardTasks, TASK_ORIGINS } from '../../lib/board';
import { availableMembers } from '../../lib/member-status';
import { selectBoardTasks, useTaskStore } from '../../stores/task.store';
import { useGroupStore } from '../../stores/group.store';
import { useAgentStore } from '../../stores/agent.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { SidebarRestoreButton } from '../layout/SidebarRestoreButton';
import { CreateTaskDialog } from '../im/CreateTaskDialog';
import { DelegationBoardProvider } from '../workgroup/DelegatedTaskCard';
import { BoardToolbar, type BoardConcurrency } from './BoardToolbar';
import { BoardCanvas } from './BoardCanvas';
import { ArchivedBoardSection } from './ArchivedBoardSection';
import { TaskDetailDrawer } from './TaskDetailDrawer';
import { ArchivePanel } from './ArchivePanel';

/** 泳道模式持久化 key（spec §5.3 纯 UI 偏好） */
const LANE_MODE_STORAGE_KEY = 'kanban-lane-mode';
/** 来源多选持久化 key（2026-11-12 看板治理：纯 UI 偏好） */
const ORIGIN_FILTER_STORAGE_KEY = 'kanban-origin-filter';
/** 并发上限缺省值（后端 GlobalSettings 缺 maxConcurrentTasks 字段时的 UI 兜底） */
const MAX_CONCURRENCY_FALLBACK = 3;
/** 列表轮询间隔（毫秒） */
const REFRESH_INTERVAL_MS = 5000;
/** originFilter 变更重拉防抖（毫秒）：连续勾选不打爆 IPC（每次变更即一次全量 task.list） */
const ORIGIN_FILTER_DEBOUNCE_MS = 250;

type LaneMode = 'flat' | 'lanes' | 'dag';

/**
 * 归档视图数据（selectedArchivedGroupId 非 null 时拉取）：
 *   - loading：拉取中（不闪「不可用」空态）
 *   - ok：组行 + 该组归档任务行
 *   - missing：组不在归档组列表（选中悬空）或拉取失败 → 静默空态提示
 */
type ArchivedViewData =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'missing' }
  | { phase: 'ok'; group: GroupRow; rows: TaskRow[] };

/** 读持久化泳道偏好；非法值/存储不可用 → null（走派生默认） */
function readStoredLaneMode(): LaneMode | null {
  try {
    const v = window.localStorage.getItem(LANE_MODE_STORAGE_KEY);
    return v === 'lanes' || v === 'flat' || v === 'dag' ? v : null;
  } catch {
    return null;
  }
}

/**
 * 读持久化来源多选偏好（readStoredLaneMode 同款韧性）：JSON 数组须为合法来源、
 * 非空、去重后子集——任一不满足回退全选（空看板永不因脏存储出现）。
 */
function readStoredOriginFilter(): TaskOrigin[] {
  try {
    const raw = window.localStorage.getItem(ORIGIN_FILTER_STORAGE_KEY);
    if (raw === null) return [...TASK_ORIGINS];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [...TASK_ORIGINS];
    // 已删除的选项（如旧偏好里的 'dispatch'）不在 TASK_ORIGINS 里 → 读时剔除（派发链摘出任务看板 P3）
    const valid = [...new Set(parsed)].filter((v): v is TaskOrigin =>
      TASK_ORIGINS.includes(v as (typeof TASK_ORIGINS)[number]),
    );
    return valid.length > 0 ? valid : [...TASK_ORIGINS];
  } catch {
    return [...TASK_ORIGINS];
  }
}

interface TaskBoardViewProps {
  workspaceId: string;
}

export function TaskBoardView({ workspaceId }: TaskBoardViewProps) {
  // 看板只读非派发任务（派发链摘出任务看板 P3 §5.5）：派发行仍在 store 里供会话界面消费
  const tasks = useTaskStore(selectBoardTasks);
  const load = useTaskStore((s) => s.load);
  const selectedTaskId = useTaskStore((s) => s.selectedTaskId);
  const setSelectedTaskId = useTaskStore((s) => s.setSelectedTaskId);
  const groups = useGroupStore((s) => s.groups);
  const selectedGroupId = useGroupStore((s) => s.selectedGroupId);
  const selectedArchivedGroupId = useGroupStore((s) => s.selectedArchivedGroupId);
  const loadGroups = useGroupStore((s) => s.load);
  const members = useAgentStore((s) => s.members);
  // M2.1 T8：执行位置守门 + 外派载荷需要工作空间名（镜像按名对账）
  const workspaceName = useWorkspaceStore((s) => s.workspaces.find((w) => w.id === workspaceId)?.name);

  const [maxConcurrency, setMaxConcurrency] = useState<number>(MAX_CONCURRENCY_FALLBACK);
  const [text, setText] = useState('');
  const [assignee, setAssignee] = useState<string>('all');
  /** 用户手动切换的持久化偏好；null=未表态 → 按组存在性派生默认（spec §5.3） */
  const [laneModePref, setLaneModePref] = useState<LaneMode | null>(() => readStoredLaneMode());
  const [createOpen, setCreateOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archivedView, setArchivedView] = useState<ArchivedViewData>({ phase: 'idle' });
  /** 来源多选（2026-11-12 看板治理）：持久化偏好，驱动 load 查询参数 */
  const [originFilter, setOriginFilter] = useState<TaskOrigin[]>(() => readStoredOriginFilter());
  // 过滤即时 ref：主 effect / 5s 轮询读它——ws 切换时立即带最新过滤拉取，
  // 不经防抖镜像（旧实现切 ws 先按滞后镜像拉一次、防抖到期再拉一次，双拉）
  const originFilterRef = useRef(originFilter);
  originFilterRef.current = originFilter;

  const laneMode: LaneMode = laneModePref ?? (groups.length > 0 ? 'lanes' : 'flat');

  const handleLaneMode = useCallback((mode: LaneMode): void => {
    setLaneModePref(mode);
    try {
      window.localStorage.setItem(LANE_MODE_STORAGE_KEY, mode);
    } catch {
      // localStorage 不可用（极端环境）只丢偏好，不阻塞切换
    }
  }, []);

  const handleOriginFilter = useCallback((next: TaskOrigin[]): void => {
    setOriginFilter(next);
    try {
      window.localStorage.setItem(ORIGIN_FILTER_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 同上：只丢偏好，不阻塞过滤
    }
  }, []);

  // 过滤变更 → 250ms 防抖重拉（连续勾选不打爆 IPC——每次变更即一次全量
  // task.list）；localStorage 持久化不防抖（偏好即时存，见 handleOriginFilter）。
  // ws 切换不入防抖：主 effect 已按最新过滤即时拉取，本 effect 借 cleanup 清掉
  // 在途定时器（闭包携带旧 ws 的补拉不再发生）后直接返回。
  const firstFilterRun = useRef(true);
  const prevWsRef = useRef(workspaceId);
  useEffect(() => {
    if (prevWsRef.current !== workspaceId) {
      prevWsRef.current = workspaceId;
      return;
    }
    if (firstFilterRun.current) {
      firstFilterRun.current = false;
      return;
    }
    const t = setTimeout(() => {
      void load(workspaceId, { origin: originFilter });
    }, ORIGIN_FILTER_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [originFilter, workspaceId, load]);

  // mount + workspaceId 变化 → 任务 load（5s 轮询，读过滤 ref 最新值）+ 组并行拉取；
  // originFilter 经防抖 effect 生效（查询级过滤在 load 参数生效——不是视图遮盖）
  useEffect(() => {
    void load(workspaceId, { origin: originFilterRef.current });
    void loadGroups(workspaceId).catch(() => {
      // 组拉取失败不阻塞画板渲染——组 chip 回退不显示
    });
    const refresh = (): void => {
      void load(workspaceId, { origin: originFilterRef.current });
    };
    const interval = setInterval(refresh, REFRESH_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [workspaceId, load, loadGroups]);

  // 切 workspace 清空筛选（spec §6 与 TaskSidebarPanel 同款语义）
  useEffect(() => {
    setText('');
    setAssignee('all');
  }, [workspaceId]);

  // 归档视图数据（selectedArchivedGroupId 非 null 时）：并行拉归档任务 + 归档组列表
  // （ArchivePanel 同款参数）；进入清旧详情抽屉选中（防可编辑抽屉叠在只读视图上），
  // 退出清本地数据。拉取失败 / 组不在归档组列表 → missing 空态（不炸不回退）
  useEffect(() => {
    if (selectedArchivedGroupId === null) {
      setArchivedView({ phase: 'idle' });
      return;
    }
    setSelectedTaskId(null);
    setArchivedView({ phase: 'loading' });
    let cancelled = false;
    void (async () => {
      try {
        const [rows, archivedGroups] = await Promise.all([
          // 归档行带来源过滤：归档的派发链不进归档分组视图
          ipc.task.list({
            workspaceId,
            archived: 'only',
            orderBy: 'created_at_desc',
            limit: 500,
            origin: boardOrigins(),
          }),
          ipc.taskGroup.list(workspaceId, { archived: 'only' }),
        ]);
        if (cancelled) return;
        const group = archivedGroups.find((g) => g.id === selectedArchivedGroupId);
        if (group === undefined) {
          setArchivedView({ phase: 'missing' });
          return;
        }
        setArchivedView({ phase: 'ok', group, rows });
      } catch {
        if (!cancelled) setArchivedView({ phase: 'missing' }); // 静默空态（错误路径）
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedArchivedGroupId, workspaceId, setSelectedTaskId]);

  // mount 拉一次全局并发上限——失败/字段缺失都走兜底，用户改设置下次 mount 生效
  useEffect(() => {
    let cancelled = false;
    ipc.settings
      .getGlobal()
      .then((g: GlobalSettings) => {
        if (cancelled) return;
        if (g && typeof g.maxConcurrentTasks === 'number' && g.maxConcurrentTasks > 0) {
          setMaxConcurrency(g.maxConcurrentTasks);
        }
      })
      .catch(() => {
        // 静默兜底：工具栏 max 错误不阻塞任何用户操作
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 并发状态从本地 tasks 派生（active=in_progress / queued=assigned）。tasks 已是
  // selectBoardTasks 的非派发行（D4：dispatch 簿记行不占任务板并发槽——派发链摘出任务看板 P3
  // 后派发行根本不上板，不再需要在这里排除）
  const concurrency = useMemo<BoardConcurrency>(
    () => ({
      active: tasks.filter((t) => t.status === 'in_progress').length,
      queued: tasks.filter((t) => t.status === 'assigned').length,
      max: maxConcurrency,
    }),
    [tasks, maxConcurrency],
  );

  // 工具栏「按指派人筛选」的下拉选项：当前 workspace 的**可用**成员派生（BoardToolbar 消费）。
  // 所属插件在本工作空间停用的成员不列——选择类界面不出现不可用的插件智能体（插件总闸 R6）
  const assigneeOptions = useMemo(
    () =>
      availableMembers(members)
        .filter((a) => a.workspaceId === workspaceId)
        .map((a) => ({ value: a.instanceId, label: a.agentName })),
    [members, workspaceId],
  );

  // 选中的筛选成员已不在选项里（变成不可用 / 被移出——成员清单会在看板挂载期间经
  // session:listChanged 刷新）→ 按「全部 agent」生效。生效值在渲染期派生：每一次渲染
  // 「下拉显示的 = 实际过滤的」（只靠 effect 复位会有一帧显示「全部 agent」、列表仍按旧 id 过滤）；
  // state 里的受控值随后复位——否则它会一直留着，等那个成员重新可用时筛选悄悄恢复
  const assigneeSelected = assignee !== 'all' && assigneeOptions.some((o) => o.value === assignee);
  const effectiveAssignee = assigneeSelected ? assignee : 'all';
  useEffect(() => {
    if (!assigneeSelected) setAssignee('all');
  }, [assigneeSelected]);

  // 生效的组过滤：选中组已不在活跃组集合（被归档等）→ 视为未选中，防死过滤
  const activeGroupId = useMemo(
    () =>
      selectedGroupId !== null && groups.some((g) => g.id === selectedGroupId)
        ? selectedGroupId
        : null,
    [selectedGroupId, groups],
  );

  // 搜索 + 指派人过滤（Task 9 纯函数）+ 组过滤（UX 修复）→ BoardCanvas 可见任务
  const visibleTasks = useMemo(() => {
    const base = filterBoardTasks(tasks, {
      text,
      assigneeId: effectiveAssignee === 'all' ? null : effectiveAssignee,
    });
    return activeGroupId === null ? base : base.filter((t) => t.groupId === activeGroupId);
  }, [tasks, text, effectiveAssignee, activeGroupId]);

  // 选中组时泳道只留该组（view 层先过滤，BoardCanvas 零改动；未分组道因任务
  // 已按组过滤自然为空，splitLanes 不产出空未分组道）
  const visibleGroups = useMemo(
    () => (activeGroupId === null ? groups : groups.filter((g) => g.id === activeGroupId)),
    [groups, activeGroupId],
  );

  // 归档视图可见任务：rows 按 groupId 客户端过滤 + 工具栏搜索/指派人过滤
  // （filterBoardTasks 同款——工具栏过滤对归档行同样生效）
  const archivedVisibleTasks = useMemo(() => {
    if (archivedView.phase !== 'ok' || selectedArchivedGroupId === null) return [];
    const groupRows = archivedView.rows.filter((t) => t.groupId === selectedArchivedGroupId);
    return filterBoardTasks(groupRows, {
      text,
      assigneeId: effectiveAssignee === 'all' ? null : effectiveAssignee,
    });
  }, [archivedView, selectedArchivedGroupId, text, effectiveAssignee]);

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* 顶部标题栏（收起时首位停靠恢复按钮） */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-subtle p-3">
        <SidebarRestoreButton />
        <h2 className="text-lg font-medium">任务看板</h2>
      </div>
      <BoardToolbar
        text={text}
        onText={setText}
        assignee={effectiveAssignee}
        onAssignee={setAssignee}
        assigneeOptions={assigneeOptions}
        originFilter={originFilter}
        onOriginFilter={handleOriginFilter}
        laneMode={laneMode}
        onLaneMode={handleLaneMode}
        onOpenArchive={() => setArchiveOpen(true)}
        concurrency={concurrency}
        onCreateTask={() => setCreateOpen(true)}
      />
      {/* 主区：归档视图（selectedArchivedGroupId 非 null）替换 BoardCanvas；
          BoardToolbar/抽屉/弹窗等兄弟不动。组 id 不匹配（选中刚切换、effect 未跑）
          一律按 loading 渲染——防首帧闪错误文案/旧组数据 */}
      {selectedArchivedGroupId !== null ? (
        archivedView.phase === 'ok' && archivedView.group.id === selectedArchivedGroupId ? (
          <ArchivedBoardSection
            group={archivedView.group}
            tasks={archivedVisibleTasks}
            selectedId={selectedTaskId}
            onSelect={setSelectedTaskId}
          />
        ) : archivedView.phase === 'missing' ? (
          <div
            role="status"
            aria-label="归档分组不可用"
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 p-6 text-center text-xs text-tertiary"
          >
            无法加载该归档分组——分组可能已被取消归档或加载失败，请在侧边栏重新选择
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center text-xs text-tertiary">
            正在加载归档任务…
          </div>
        )
      ) : (
        // M2.1 T9：外派投影数据 Provider（delegationBoard/taskList/groupList 引导 +
        // progress/终态推送；终态即时刷新任务行）——BoardCanvas 内 DelegatedTaskCard 消费
        <DelegationBoardProvider refreshTasks={() => void load(workspaceId)}>
          <BoardCanvas
            tasks={visibleTasks}
            groups={visibleGroups}
            laneMode={laneMode}
            selectedId={selectedTaskId}
            onSelect={setSelectedTaskId}
            workspaceId={workspaceId}
          />
        </DelegationBoardProvider>
      )}
      {/* 详情抽屉叠加层：画板常驻，selectedTaskId 驱动滑入 */}
      {selectedTaskId !== null && (
        <TaskDetailDrawer taskId={selectedTaskId} onClose={() => setSelectedTaskId(null)} />
      )}
      {/* 归档面板（Task 14）：工具栏归档入口打开，恢复走 task.store.unarchive */}
      <ArchivePanel
        open={archiveOpen}
        onClose={() => setArchiveOpen(false)}
        workspaceId={workspaceId}
      />
      <CreateTaskDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(taskId) => setSelectedTaskId(taskId)}
        workspaceId={workspaceId}
        workspaceName={workspaceName}
        defaultGroupId={activeGroupId}
      />
    </div>
  );
}
