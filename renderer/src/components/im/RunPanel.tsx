// renderer/src/components/im/RunPanel.tsx
//
// 运行面板内容体（C3 T2 spec §8.3 + UX rev2 ④ rev2）：右侧 Dock 的
// 「运行」tab 内容（Dock 级宽度/折叠/Tab 条归 layout/RightDock）。
//   - 结构：顶部 = 进行中周期分组（锚点行数据链卡片），下方 = 历史周期折叠
//     组（锚点 closed 驱动、汇总变体富化——锚点闭合是终态权威信号，缺卡
//     降级「已闭合」标题，C2 fail-soft 纪律），末尾 = 「未分组」兜底组
//     （本会话未被任何锚点 taskIds 覆盖的 dispatch 链——锚点维护失败链 +
//     无锚点历史链只读兼容；空则不渲染，链卡同款实时）
//   - 链卡片：RunChainCard（agent 名 · 标题 + phase 徽标 + 调用数/耗时 +
//     最新事件一行 + 展开过程事件）；数据源 = lane-status 通道 + 周期锚点
//     payload + task store（live 补行 C1 已建）；展开态受控于本组件的
//     expandedChains（P3-R2：用户手开手合 + 条目点击定位自动展开同一张表）
//   - 锚点联动：run-panel.store 桥 focusCycle/focusChain → reveal run +
//     滚动到周期分组或链卡片 + 1.6s 淡出高亮（run-cycle-hl）；链级定位
//     还自动展开链卡，目标链为终态且「只看运行中」开着时先关过滤（§9.3）
//   - 「只看运行中」过滤：内容头右侧 Switch（开 → 仅非终态链卡、空组隐藏）
import { useEffect, useMemo, useState } from 'react';
import { Activity, ChevronDown, ChevronRight } from 'lucide-react';
import type { ImMessage, LaneStatus, TaskRow } from '../../ipc/types';
import { useSessionStore } from '../../stores/session.store';
import { useTaskStore } from '../../stores/task.store';
import { useLaneStore } from '../../stores/lane.store';
import { useStreamStore } from '../../stores/stream.store';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { useBotNameMap, useAgentNameByInstance } from '../../lib/useBotNames';
import { deriveLanePhase } from '../../lib/task-status';
import { isRunPanelAvailable } from '../../lib/session-type';
import type { CycleIndexEntry } from '../../lib/cycle-rows';
import { isTopLevelMessage, isLaneMilestoneRow } from '../../lib/locate-message';
import { isReceiptRow } from '../../lib/receipt-meta';
import { sessionDerivations, dispatchSegmentByTaskIdCached } from '../../lib/session-derivations';
import { EmptyState } from '../ui/EmptyState';
import { Switch } from '../ui/Switch';
import { RunChainCard } from './RunChainCard';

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
      // P2 停止切片（预览 D 组钉死值）：「用户结束」→「用户停止」——停止语义
      // 改写的展示文案统一，新旧 user_ended 卡同用此标签
      return '用户停止';
    case 'timeout':
      return '超时收尾';
    case 'guard':
      return '守卫升级闭合';
  }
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
  /** 链卡展开态（P3-R2 受控：面板单一持有——用户手开手合 + focus 自动展开同表） */
  expandedChains: ReadonlySet<string>;
  /** 链卡展开/折叠请求（写 expandedChains） */
  onToggleChain: (taskId: string) => void;
  /** taskId → 完整委派任务书（父流 dispatch 段；缺省 = 取不到，RunChainCard 回退标题） */
  delegationTaskByTaskId: ReadonlyMap<string, string>;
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
  expandedChains,
  onToggleChain,
  delegationTaskByTaskId,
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
      title={ungrouped ? '不在任何周期锚点下的链（存量会话链 / 锚点维护失败兜底）' : undefined}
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
                expanded={expandedChains.has(taskId)}
                onToggle={() => onToggleChain(taskId)}
                delegationTask={delegationTaskByTaskId.get(taskId)}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}

export function RunPanelBody({ sessionId }: { sessionId: string; workspaceId?: string | null }) {
  const messages = useSessionStore((s) => s.messagesBySession.get(sessionId));
  const tasks = useTaskStore((s) => s.tasks);
  const laneStatusByTask = useLaneStore((s) => s.laneStatusByTask);
  // 派发段轻量订阅键：dispatchSegmentByTaskIdCached 内部是非响应式 getState
  // 读取（缓存按 streams 引用失效），段晚到（stream store 在首渲染后 hydrate）
  // 时靠这个键触发 useMemo 重算——key 仍是重渲染触发器，与缓存互补。
  const dispatchSegmentsKey = useStreamStore((s) => {
    let key = '';
    for (const m of messages ?? []) {
      for (const d of s.streams.get(m.id)?.dispatches ?? []) {
        key += `${m.id}:${d.subStreamSessionId}:${d.task.length};`;
      }
    }
    return key;
  });
  const delegationTaskByTaskId = useMemo(() => {
    if (dispatchSegmentsKey === '') return new Map<string, string>();
    const map = new Map<string, string>();
    for (const [taskId, d] of dispatchSegmentByTaskIdCached(messages)) {
      if (d.task.length > 0) map.set(taskId, d.task);
    }
    return map;
  }, [messages, dispatchSegmentsKey]);
  const focus = useRunPanelStore((s) => s.focus);
  const clearFocus = useRunPanelStore((s) => s.clearFocus);
  const [runningOnly, setRunningOnly] = useState(false);
  const [expandedHistory, setExpandedHistory] = useState<ReadonlySet<number>>(() => new Set());
  // 链卡展开态（P3-R2 单源）：用户手开/手合（onToggleChain）与条目点击定位
  // 自动展开（§9.3 focus effect）同写此表——仿 expandedHistory 先例
  const [expandedChains, setExpandedChains] = useState<ReadonlySet<string>>(() => new Set());
  const botNameByUserId = useBotNameMap();
  // UX rev2 ③：链卡头 agent 名解析表（instanceId → agentName）
  const agentNameByInstance = useAgentNameByInstance();

  // A1 会话级共享派生：周期索引 O(1) 命中（同 messages 引用全树共享）
  const cycleIndex = useMemo(() => sessionDerivations(messages).cycleIndex, [messages]);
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
   * 未分组兜底组：本会话未被任何锚点 taskIds 覆盖的 dispatch 链——锚点维护
   * 失败链，外加锚点缺失的历史链（周期模型不迁移旧数据，旧会话只读兼容走
   * 同组呈现）；**无锚点会话同样适用**（锚点缺失即兜底，不区分周期/非周期）。
   */
  const ungroupedTaskIds = useMemo(() => {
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
   * 链内过程行收集：taskId 命中面板链集合（周期锚点链 ∪ 未分组兜底链）且
   * 按顶层口径非顶层的行归链卡 body（里程碑保持顶层不折入）。
   * 回执行豁免（autonomous-leader 设计 §7.8）：带合法结构化标记的回执行
   * 顶层口径已改为顶层（进对话流），但仍留链卡 body——对话流与运行面板
   * 双承载；只带前缀没有标记的旧回执行照旧仅在此处可见。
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
        (!isTopLevelMessage(m, isPanelChain) || isReceiptRow(m)) &&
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

  /** 链卡手开/手合（受控 Set；同一 taskId 反复点切换） */
  const toggleChain = (taskId: string): void => {
    setExpandedChains((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  // 锚点/链级联动：focus → 展开目标历史组 + 链卡自动展开（§9.3 ①）+
  // 「只看运行中」先关（§9.3 ②：目标链终态时若过滤开着，卡片根本不在 DOM）
  // + 双 rAF 后滚动（链级=链卡片，组级=周期分组条；cycleNo null = 未分组兜底组）
  // + 1.6s 淡出高亮 + 清请求
  useEffect(() => {
    if (focus === null) return;
    const focusCycleNo = focus.cycleNo;
    if (focusCycleNo !== null) {
      setExpandedHistory((prev) => (prev.has(focusCycleNo) ? prev : new Set(prev).add(focusCycleNo)));
    }
    // 链级定位：条目点击（§9.3）即自动展开该链过程（用户还能就地手合）
    const targetTaskId = focus.targetTaskId;
    if (targetTaskId !== null) {
      setExpandedChains((prev) => (prev.has(targetTaskId) ? prev : new Set(prev).add(targetTaskId)));
      // 过滤与终态判定同源（deriveLanePhase + 面板同一 task/lane 数据）：
      // 目标链已被「只看运行中」过滤掉时先关过滤，再滚动定位
      if (
        runningOnly &&
        deriveLanePhase(tasksById.get(targetTaskId), laneStatusByTask.get(targetTaskId)) === 'terminal'
      ) {
        setRunningOnly(false);
      }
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
        if (el === null) {
          // 目标链卡与分组条皆不在 DOM：el === null 即清 focus 消费请求——
          // 不清则请求永久滞留，此后任意依赖变化（如「只看运行中」开关）
          // 都重跑本 effect，终态目标反复关过滤 = 开关弹回。代价：链已归档 /
          // 其他会话 / 消息尚未就绪（双 rAF 后仍未挂载）与「目标真缺失」
          // 不可区分，表现为一次静默无定位（点了没反应，无提示）。要消解
          // 这一模糊需消费方回报「已定位 / 目标缺失」的第三条信号让 store
          // 决定是否保留请求重试——P4 复核维持现状，不做局部补丁。
          clearFocus();
          return;
        }
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        el.classList.add('run-cycle-hl');
        window.setTimeout(() => el.classList.remove('run-cycle-hl'), HL_FADE_MS);
        clearFocus();
      }),
    );
    return () => {
      cancelled = true;
    };
    // runningOnly/tasksById/laneStatusByTask 供「目标链是否被过滤掉」判定：
    // 关闭过滤后 effect 重跑一次即稳定（expandedChains 已含目标 → 引用不变，
    // 不再产生新状态；rAF 链被 cleanup 取消后按新 DOM 重新调度）
  }, [focus, clearFocus, runningOnly, tasksById, laneStatusByTask]);

  const sharedGroupProps = {
    chainRowsByTask,
    tasksById,
    laneStatusByTask,
    runningOnly,
    botNameByUserId,
    agentNameByInstance,
    expandedChains,
    onToggleChain: toggleChain,
    delegationTaskByTaskId,
  };

  return (
    <div
      data-testid="run-panel"
      // UX rev2 ④：宽度/折叠/Tab 条归 RightDock（Dock 级）——本组件纯内容体
      className="flex min-h-0 flex-1 flex-col"
    >
      <RunPanelHlStyle />
      <div className="flex shrink-0 items-center gap-2 border-b border-subtle px-3 py-2">
        <Activity size={14} strokeWidth={1.75} aria-hidden className="text-secondary" />
        <span className="text-sm font-medium text-primary">运行面板</span>
        <span className="flex-1" />
        <span className="flex items-center gap-1.5 text-xs text-tertiary" title="仅显示非终态链">
          只看运行中
          <Switch checked={runningOnly} onChange={setRunningOnly} aria-label="只看运行中" />
        </span>
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2" data-testid="run-panel-body">
        {groups.length === 0 && ungroupedTaskIds.length === 0 ? (
          <EmptyState
            icon={Activity}
            title="暂无运行链"
            description="派发后此处实时展示各链运行状态"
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
    </div>
  );
}

/**
 * 面板独立入口（兼容门控包装：CycleScenario 等直接挂面板内容的场景）：
 * 仅协作会话与协作型任务执行会话渲染——快速会话 / 单智能体任务执行会话不渲染（spec §8.3；
 * 2026-12-24 起团队任务执行会话也可得，判定单源 lib/session-type 的 isRunPanelAvailable，
 * 与 RightDock 运行 tab 的闸同一份）。
 * 生产装配走 layout/RightDock（运行 tab 内容 = RunPanelBody）。
 */
export function RunPanel() {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const session = useSessionStore((s) =>
    s.sessions.find((x) => x.id === s.activeSessionId),
  );
  if (activeSessionId === null || session === undefined) return null;
  if (!isRunPanelAvailable(session)) return null;
  return <RunPanelBody sessionId={activeSessionId} />;
}
