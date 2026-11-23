// renderer/src/components/im/RunPanel.tsx
//
// 运行面板 Dock（C3 T2，spec §8.3「UI 方案 1」）：MiddlePanel BrowserSidebar
// 同级插入的右侧可折叠面板（默认协作会话展开、快速/任务执行会话不渲染）。
//   - 结构：顶部 = 进行中周期分组（锚点行数据链卡片），下方 = 历史周期折叠
//     组（锚点 closed 驱动、汇总变体富化——锚点闭合是终态权威信号，缺卡
//     降级「已闭合」标题，C2 fail-soft 纪律），末尾 = 「未分组」兜底组
//     （C4：周期会话中未被任何锚点 taskIds 覆盖的 dispatch 链——bg 链 /
//     锚点维护失败链，此前既无泳道也无分组不可见；空则不渲染，链卡同款实时）
//   - 链卡片：RunChainCard（TaskChip + phase 徽标 + 调用数/耗时 + 最新事件
//     一行 + 展开过程事件）；数据源 = lane-status 通道 + 周期锚点 payload +
//     task store（live 补行 C1 已建）
//   - 锚点联动：run-panel.store 桥 focusCycle/focusChain → 展开面板 + 滚动
//     到周期分组或链卡片 + 1.6s 淡出高亮（run-cycle-hl）
//   - 「只看运行中」过滤：面板头右侧 Switch（开 → 仅非终态链卡、空组隐藏）
//   - 窄屏 <1100px：面板转底部抽屉（resize 监听——最小面，先例
//     browser-sidebar-rect.store useSafeArea；无容器查询依赖）
import { useEffect, useMemo, useState } from 'react';
import { Activity, ChevronDown, ChevronRight, PanelBottomClose, PanelBottomOpen, PanelRightClose, PanelRightOpen } from 'lucide-react';
import type { ImMessage, LaneStatus, TaskRow } from '../../ipc/types';
import { useSessionStore } from '../../stores/session.store';
import { useTaskStore } from '../../stores/task.store';
import { useLaneStore } from '../../stores/lane.store';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { useBotNameMap, useAgentNameByInstance } from '../../lib/useBotNames';
import { useDockWidth, DOCK_WIDTH_MIN, dockWidthMax } from '../../lib/use-dock-width';
import { deriveLanePhase } from '../../lib/task-status';
import { deriveSessionType } from '../../lib/session-type';
import { buildCycleIndex, type CycleIndexEntry } from '../../lib/cycle-rows';
import { isTopLevelMessage, isLaneMilestoneRow } from '../../lib/locate-message';
import { cn } from '../../lib/cn';
import { EmptyState } from '../ui/EmptyState';
import { IconButton } from '../ui/IconButton';
import { Switch } from '../ui/Switch';
import { RunChainCard } from './RunChainCard';

/** 窄屏阈值（spec §8.3：<1100px 面板转底部抽屉） */
const NARROW_VIEWPORT_PX = 1100;

/** 联动高亮淡出时长（ms）——锚点点击 → 周期分组高亮 1.6s 淡出 */
const HL_FADE_MS = 1600;

/** 未分组兜底组 DOM id（链级定位 cycleNo=null 时的滚动目标） */
const UNGROUPED_SECTION_ID = 'run-cycle-ungrouped';

function RunPanelHlStyle() {
  return (
    <style>{`
@keyframes momo-run-cycle-hl{0%{background:rgb(var(--accent-500) / 0.18)}100%{background:transparent}}
.run-cycle-hl{animation:momo-run-cycle-hl 1.6s ease-out 1}
    `}</style>
  );
}

/** 周期分组条目视图（锚点 + 汇总富化） */
interface CycleGroupView {
  cycleNo: number;
  open: boolean;
  taskIds: string[];
  /** 汇总变体在场时富化历史组标题；缺卡（fail-soft）→ null 降级「已闭合」 */
  variantLabel: string | null;
}

function variantLabelOf(entry: CycleIndexEntry): string | null {
  if (entry.summaryBody === null) return null;
  switch (entry.summaryBody.variant) {
    case 'normal':
      return '正常收尾';
    case 'user_ended':
      return '用户结束';
    case 'timeout':
      return '超时收尾';
    case 'guard':
      return '守卫升级闭合';
  }
}

/** 窄屏判定（resize 监听——先例 useSafeArea；选最小面：无容器查询/断点依赖） */
function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(() => window.innerWidth < NARROW_VIEWPORT_PX);
  useEffect(() => {
    const onResize = (): void => setNarrow(window.innerWidth < NARROW_VIEWPORT_PX);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return narrow;
}

interface CycleGroupProps {
  group: CycleGroupView;
  /** 历史组可折叠（默认折叠为组标题行）；进行中组恒展开 */
  collapsible: boolean;
  expanded: boolean;
  onToggle: () => void;
  chainRowsByTask: Map<string, ImMessage[]>;
  tasksById: Map<string, TaskRow>;
  laneStatusByTask: Map<string, LaneStatus>;
  runningOnly: boolean;
  botNameByUserId: Map<string, string>;
  /** UX rev2 ③：instanceId → agentName（链卡头名称源） */
  agentNameByInstance: Map<string, string>;
  /** 未分组兜底组形态：组标题「未分组」、无进行中徽章、恒展开（id=UNGROUPED_SECTION_ID） */
  ungrouped?: boolean;
}

function CycleGroup({
  group,
  collapsible,
  expanded,
  onToggle,
  chainRowsByTask,
  tasksById,
  laneStatusByTask,
  runningOnly,
  botNameByUserId,
  agentNameByInstance,
  ungrouped = false,
}: CycleGroupProps) {
  const visibleChains = group.taskIds.filter((taskId) => {
    if (!runningOnly) return true;
    return deriveLanePhase(tasksById.get(taskId), laneStatusByTask.get(taskId)) !== 'terminal';
  });
  if (runningOnly && visibleChains.length === 0) return null;
  return (
    <section
      id={ungrouped ? UNGROUPED_SECTION_ID : `run-cycle-${group.cycleNo}`}
      data-testid={ungrouped ? UNGROUPED_SECTION_ID : `run-cycle-${group.cycleNo}`}
      title={ungrouped ? '不在任何周期锚点下的链（后台派发 / 锚点维护失败）' : undefined}
      className="rounded border border-subtle"
    >
      {collapsible ? (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          className="flex w-full cursor-pointer items-center gap-1.5 px-2 py-1.5 text-left text-xs text-secondary hover:bg-surface-3"
        >
          {expanded ? (
            <ChevronDown size={12} strokeWidth={1.75} aria-hidden />
          ) : (
            <ChevronRight size={12} strokeWidth={1.75} aria-hidden />
          )}
          <span className="font-medium">周期 #{group.cycleNo}</span>
          <span className="text-tertiary">{group.variantLabel ?? '已闭合'}</span>
          <span className="ml-auto text-tertiary">{group.taskIds.length} 链</span>
        </button>
      ) : (
        <div className="flex items-center gap-1.5 px-2 py-1.5 text-xs">
          {ungrouped ? (
            <span className="font-medium text-primary">未分组</span>
          ) : (
            <>
              <span className="font-medium text-primary">周期 #{group.cycleNo}</span>
              <span className="inline-flex h-5 items-center rounded bg-surface-active px-2 text-xs font-medium text-accent-600 dark:text-accent-300">
                进行中
              </span>
            </>
          )}
          <span className="ml-auto text-tertiary">{group.taskIds.length} 链</span>
        </div>
      )}
      {(!collapsible || expanded) && (
        <div className="space-y-1.5 border-t border-subtle p-2">
          {visibleChains.map((taskId) => {
            const task = tasksById.get(taskId);
            return (
              <RunChainCard
                key={taskId}
                taskId={taskId}
                task={task}
                messages={chainRowsByTask.get(taskId) ?? []}
                status={laneStatusByTask.get(taskId)}
                agentName={task !== undefined ? (agentNameByInstance.get(task.assigneeAgentId ?? '') ?? null) : null}
                botNameByUserId={botNameByUserId}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}

function RunPanelBody({ sessionId, workspaceId }: { sessionId: string; workspaceId: string | null }) {
  const messages = useSessionStore((s) => s.messagesBySession.get(sessionId));
  const tasks = useTaskStore((s) => s.tasks);
  const laneStatusByTask = useLaneStore((s) => s.laneStatusByTask);
  const collapsed = useRunPanelStore((s) => s.collapsed);
  const setCollapsed = useRunPanelStore((s) => s.setCollapsed);
  const focus = useRunPanelStore((s) => s.focus);
  const clearFocus = useRunPanelStore((s) => s.clearFocus);
  const [runningOnly, setRunningOnly] = useState(false);
  const [expandedHistory, setExpandedHistory] = useState<ReadonlySet<number>>(() => new Set());
  const narrow = useNarrowViewport();
  const botNameByUserId = useBotNameMap();
  // UX rev2 ③：链卡头 agent 名解析表（instanceId → agentName）
  const agentNameByInstance = useAgentNameByInstance();
  // UX rev2 ②：宽度域（350 缺省 / 280 下限 / 80% 视口上限 / 拖拽 + 键盘 / 持久化）
  const { width, handleDragStart, handleKeyDown } = useDockWidth(workspaceId);

  const cycleIndex = useMemo(() => buildCycleIndex(messages ?? []), [messages]);
  /** 周期分组视图（cycleNo 升序）：最新 open 锚点 = 进行中组，其余 = 历史组 */
  const groups = useMemo<CycleGroupView[]>(() => {
    const list: CycleGroupView[] = [];
    const cycleNos = [...cycleIndex.keys()].sort((a, b) => a - b);
    for (const cycleNo of cycleNos) {
      const entry = cycleIndex.get(cycleNo)!;
      if (entry.anchor === null) continue;
      list.push({
        cycleNo,
        open: entry.anchorBody?.status === 'open',
        taskIds: entry.anchorBody?.taskIds ?? [],
        variantLabel: variantLabelOf(entry),
      });
    }
    return list;
  }, [cycleIndex]);

  /**
   * 未分组兜底组（C4）：周期会话（存在合法锚点）中未被任何锚点 taskIds
   * 覆盖的 dispatch 链——C4 起 bg 链不进锚点集（spec §5.1），外加锚点维护
   * 失败链；此前这些链在周期会话既无泳道也无分组（不可见）。非周期会话
   * 不设兜底组（泳道留对话流，spec §10 零迁移裁定）。
   */
  const ungroupedTaskIds = useMemo(() => {
    if (groups.length === 0) return [];
    const covered = new Set<string>();
    for (const g of groups) {
      for (const id of g.taskIds) covered.add(id);
    }
    // 会话归属过滤：task.store 是 workspace 级；dispatch 链 sourceSessionId=
    // 派发会话（dispatch-task-ledger 落值），空态兜底 executionSessionId
    //（同 ledger sessionId 解析口径）——其他会话的链不漏进本会话面板。
    return tasks
      .filter(
        (t) =>
          t.origin === 'dispatch' &&
          !covered.has(t.id) &&
          (t.sourceSessionId ?? t.executionSessionId) === sessionId,
      )
      .map((t) => t.id);
  }, [groups, tasks, sessionId]);

  const tasksById = useMemo(() => {
    const map = new Map<string, TaskRow>();
    for (const t of tasks) map.set(t.id, t);
    return map;
  }, [tasks]);

  /**
   * 链内过程行收集（LaneBlock body 同口径单源）：taskId 命中面板链集合
   * （周期锚点链 ∪ 未分组兜底链）且按顶层口径非顶层的行归链卡 body（里程
   * 碑保持顶层不折入）。
   */
  const chainRowsByTask = useMemo(() => {
    const panelChains = new Set<string>();
    for (const g of groups) {
      for (const id of g.taskIds) panelChains.add(id);
    }
    for (const id of ungroupedTaskIds) panelChains.add(id);
    const isPanelChain = (id: string) => panelChains.has(id);
    const out = new Map<string, ImMessage[]>();
    for (const m of messages ?? []) {
      if (
        m.taskId !== null &&
        isPanelChain(m.taskId) &&
        !isTopLevelMessage(m, isPanelChain) &&
        !isLaneMilestoneRow(m)
      ) {
        const list = out.get(m.taskId);
        if (list !== undefined) list.push(m);
        else out.set(m.taskId, [m]);
      }
    }
    return out;
  }, [messages, groups, ungroupedTaskIds]);

  const openGroup = groups.find((g) => g.open) ?? null;
  const historyGroups = groups.filter((g) => !g.open);

  // 锚点/链级联动：focus → 展开目标历史组 + 双 rAF 后滚动（链级=链卡片，
  // 组级=周期分组条；cycleNo null = 未分组兜底组）+ 1.6s 淡出高亮 + 清请求
  useEffect(() => {
    if (focus === null) return;
    const focusCycleNo = focus.cycleNo;
    if (focusCycleNo !== null) {
      setExpandedHistory((prev) => (prev.has(focusCycleNo) ? prev : new Set(prev).add(focusCycleNo)));
    }
    let cancelled = false;
    const target = focus;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (cancelled) return;
        const sectionEl =
          target.cycleNo !== null
            ? document.getElementById(`run-cycle-${target.cycleNo}`)
            : document.getElementById(UNGROUPED_SECTION_ID);
        // 链级定位优先链卡片（链卡不在 DOM 时回退分组条——链已归档等边缘）
        const el =
          target.targetTaskId !== null
            ? (document.getElementById(`run-chain-card-${target.targetTaskId}`) ?? sectionEl)
            : sectionEl;
        if (el === null) return;
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        el.classList.add('run-cycle-hl');
        window.setTimeout(() => el.classList.remove('run-cycle-hl'), HL_FADE_MS);
        clearFocus();
      }),
    );
    return () => {
      cancelled = true;
    };
  }, [focus, clearFocus]);

  const sharedGroupProps = {
    chainRowsByTask,
    tasksById,
    laneStatusByTask,
    runningOnly,
    botNameByUserId,
    agentNameByInstance,
  };

  if (collapsed) {
    return narrow ? (
      <IconButton
        aria-label="展开运行面板"
        data-testid="run-panel-collapsed"
        title="展开运行面板"
        onClick={() => setCollapsed(false)}
        className="absolute bottom-3 right-3 z-30 border border-subtle bg-surface-1 shadow-sm"
      >
        <PanelBottomOpen size={16} strokeWidth={1.75} aria-hidden />
      </IconButton>
    ) : (
      <div
        data-testid="run-panel-collapsed"
        className="flex w-9 shrink-0 flex-col items-center border-l border-subtle bg-surface-1 py-2"
      >
        <IconButton
          aria-label="展开运行面板"
          title="展开运行面板"
          onClick={() => setCollapsed(false)}
        >
          <PanelRightOpen size={16} strokeWidth={1.75} aria-hidden />
        </IconButton>
      </div>
    );
  }

  return (
    <aside
      data-testid="run-panel"
      data-mode={narrow ? 'drawer' : 'dock'}
      className={cn(
        'relative flex flex-col border-subtle bg-surface-1',
        narrow
          ? 'absolute inset-x-0 bottom-0 z-30 h-[45%] border-t'
          : 'shrink-0 border-l',
      )}
      style={narrow ? undefined : { width: `${width}px` }}
    >
      {/* UX rev2 ②：左缘拖拽/键盘调宽手柄（BrowserSidebar resizer 同范式——
          触摸态静态近似：hover/focus 显 accent；宽度是动态数值走 inline style，
          设计系统许可的动态宽度模式） */}
      {!narrow && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整运行面板宽度"
          aria-valuemin={DOCK_WIDTH_MIN}
          aria-valuemax={dockWidthMax()}
          aria-valuenow={width}
          tabIndex={0}
          data-testid="run-panel-resize"
          onMouseDown={handleDragStart}
          onKeyDown={handleKeyDown}
          className="absolute inset-y-0 -left-1 z-10 flex w-2 cursor-col-resize touch-none items-center justify-center"
        >
          <span className="w-0.5 self-stretch rounded bg-subtle transition-colors hover:bg-accent-500 focus-visible:bg-accent-500" />
        </div>
      )}
      <RunPanelHlStyle />
      <div className="flex shrink-0 items-center gap-2 border-b border-subtle px-3 py-2">
        <Activity size={14} strokeWidth={1.75} aria-hidden className="text-secondary" />
        <span className="text-sm font-medium text-primary">运行面板</span>
        <span className="flex-1" />
        <span className="flex items-center gap-1.5 text-xs text-tertiary" title="仅显示非终态链">
          只看运行中
          <Switch checked={runningOnly} onChange={setRunningOnly} aria-label="只看运行中" />
        </span>
        <IconButton
          aria-label="折叠运行面板"
          title="折叠运行面板"
          onClick={() => setCollapsed(true)}
        >
          {narrow ? (
            <PanelBottomClose size={16} strokeWidth={1.75} aria-hidden />
          ) : (
            <PanelRightClose size={16} strokeWidth={1.75} aria-hidden />
          )}
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2" data-testid="run-panel-body">
        {groups.length === 0 ? (
          <EmptyState
            icon={Activity}
            title="暂无周期"
            description="队长派发后此处实时展示各链运行状态"
          />
        ) : (
          <>
            {openGroup !== null && (
              <CycleGroup group={openGroup} collapsible={false} expanded {...sharedGroupProps} onToggle={() => {}} />
            )}
            {historyGroups
              .slice()
              .reverse()
              .map((g) => (
                <CycleGroup
                  key={g.cycleNo}
                  group={g}
                  collapsible
                  expanded={expandedHistory.has(g.cycleNo)}
                  onToggle={() =>
                    setExpandedHistory((prev) => {
                      const next = new Set(prev);
                      if (next.has(g.cycleNo)) next.delete(g.cycleNo);
                      else next.add(g.cycleNo);
                      return next;
                    })
                  }
                  {...sharedGroupProps}
                />
              ))}
            {/* 未分组兜底组（C4）：置于历史组后；空不渲染；恒展开（兜底可见性优先） */}
            {ungroupedTaskIds.length > 0 && (
              <CycleGroup
                group={{ cycleNo: -1, open: false, taskIds: ungroupedTaskIds, variantLabel: null }}
                ungrouped
                collapsible={false}
                expanded
                onToggle={() => {}}
                {...sharedGroupProps}
              />
            )}
          </>
        )}
      </div>
    </aside>
  );
}

/**
 * 面板入口（MiddlePanel L271 BrowserSidebar 同级插入）：仅协作会话渲染——
 * 快速会话/任务执行会话隐藏（spec §8.3）；会话类型判定走 lib/session-type
 * 单源（kind 优先 → sessionType → 成员数兜底）。
 */
export function RunPanel() {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const session = useSessionStore((s) =>
    s.sessions.find((x) => x.id === s.activeSessionId),
  );
  if (activeSessionId === null || session === undefined) return null;
  if (deriveSessionType(session) !== 'collab') return null;
  return <RunPanelBody sessionId={activeSessionId} workspaceId={session.workspaceId ?? null} />;
}
