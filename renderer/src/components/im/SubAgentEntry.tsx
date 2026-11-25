// renderer/src/components/im/SubAgentEntry.tsx
//
// 子 agent 条目（P3 spec 2026-11-24-single-turn-response §9.1-§9.3）：
// 队长气泡派发段的呈现单元——与工具调用（ToolCallChip）同样式的不可展开行。
//
// 为什么「条目代表链，不是那次工具调用」（spec §9.1，详见 lib/sub-agent-entry.ts
// 文件头）：状态经 deriveEntryState 取链实时态（task.store 任务行 + lane.store
// lane-status，与运行面板链卡同源）；取不到任务行（派单空窗、归档历史会话）
// 才回落工具结果段状态（§9.2 回落表）。
//
// 设计纪律：
//   - icon/label/tone 语义单源 = lib/sub-agent-entry.ts 的 entryVisualFor——
//     本组件零映射表，只做 EntryIcon → lucide 组件的渲染映射
//   - toneCls 六档与 ToolCallChip / 徽章 tone 同源（§9.2 不新造色，P3-R6：
//     accent 取 BADGE_TONE_CLASSES.accent 同对 token、violet 沿用旧 chip 对）
//   - 不可展开（锁 9 / §9.4）：点击整行走运行面板定位（focusChain，面板自动
//     展开该链过程 §9.3）；派单空窗（无 taskId）回落 focusCycle 定位周期分组；
//     子 agent 实时过程只在运行面板链卡看；单链停止入口收敛「在途任务」面板（P3-R8）
//   - 旧 chip 的活动提示 / 最后活动指示 / 每秒跳动计时器 / 自动展开 / 展开
//     箭头均随 §9.4 退役——耗时显示随重渲染刷新（lane 推送 ≥5s/链 + 任务行
//     事件驱动），不再本地武装 timer
import {
  Clock,
  CircleCheck,
  CircleSlash,
  CircleX,
  Hourglass,
  Loader2,
  PanelRightOpen,
  PauseCircle,
  Send,
} from 'lucide-react';
import { useRef } from 'react';
import { cn } from '../../lib/cn';
import type { AggregatedDispatch } from '../../lib/stream-aggregator';
import {
  deriveEntryState,
  entryElapsedMs,
  entryToolCount,
  entryVisualFor,
  type EntryIcon,
  type EntryTone,
  type EntryVisual,
} from '../../lib/sub-agent-entry';
import { BADGE_TONE_CLASSES } from '../ui/Badge';
import { useTaskStore } from '../../stores/task.store';
import { useLaneStore } from '../../stores/lane.store';
import { useRunPanelStore } from '../../stores/run-panel.store';

export interface SubAgentEntryProps {
  /** 派发段（聚合器平铺：subStreamSessionId / subAgentName / task / status） */
  segment: AggregatedDispatch;
  /** 链 id（子 agent 消息行 streamSessionId 反查；派单空窗 = undefined → 回落段状态） */
  taskId: string | undefined;
  /** 链所属周期号（点击定位键；未分组 / 空窗 = null） */
  cycleNo: number | null;
  /**
   * 断开定格（Task 5 气泡衔接）：rolled 行的条目定格为断开瞬间的呈现——
   * 首次收到 frozen=true 的那一帧快照 visual / 摘要 / 元信息（capture-on-flip），
   * 此后链继续推进不再改写；历史加载时已 rolled 的行即 mount 帧快照
   * （spec §9.1「同一条链在两个气泡里各有一个视图，旧气泡里的定格为断开时刻
   * 的状态」）。live 条目（新气泡承接块）frozen 缺省 false。
   */
  frozen?: boolean;
}

/** EntryIcon → lucide 组件（纯渲染映射；语义单源在 entryVisualFor） */
const ENTRY_ICON: Record<EntryIcon, typeof Clock> = {
  clock: Clock,
  loader: Loader2,
  hourglass: Hourglass,
  'circle-check': CircleCheck,
  'pause-circle': PauseCircle,
  'circle-slash': CircleSlash,
  'circle-x': CircleX,
  send: Send,
};

/**
 * toneCls 六档（预览 A/B 组定值——§9.2 与 ToolCallChip、徽章 tone 同源）：
 * P3 Task 5 顺带项：本表六格与 `BADGE_TONE_CLASSES` 逐字相同，直接引用同源
 * 常量（先例 lib/task-status.ts），杜绝「两处各写一份 class 串再漂移」。
 * 容器 text 色作用于状态图标；名/摘要/元信息各段显式设色（预览同构）。
 *
 * ⚠️ P3-R12 约束（改 BADGE_TONE_CLASSES.neutral 前必读）：neutral 必须是
 * `bg-surface-3`——生产气泡（AgentStreamBubble）底色是 surface-2，条目若取
 * surface-2 则行面与气泡同色「消失」（排队/已中断/已派出/终态未知四格）。
 * 徽章与条目共用同源表，故 neutral 只能维持 surface-3（已获用户确认的补丁
 * 预览方案 B）。
 */
const ENTRY_TONE_CLS: Record<EntryTone, string> = BADGE_TONE_CLASSES;

/** 摘要/原因取首个非空行（超宽由 CSS truncate 收口——与旧 chip 结果摘要同纪律） */
function firstLine(text: string): string | null {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line ?? null;
}

/** 耗时格式（预览 A/B 组定值：「X分 Y秒」，秒补零） */
function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}分 ${String(sec).padStart(2, '0')}秒`;
}

/** 一帧的呈现快照（断开定格的最小面：状态视觉 + 摘要 + 右侧元信息） */
interface EntrySnapshot {
  visual: EntryVisual;
  summary: string | null;
  /** 摘要是否走「失败原因」位（error 色——与摘要同帧冻结，否则色与文案错配） */
  summaryIsReason: boolean;
  elapsedMs: number | null;
  toolCount: number | null;
}

export function SubAgentEntry({ segment, taskId, cycleNo, frozen = false }: SubAgentEntryProps) {
  // store 订阅粒度（接口冻结）：taskId 缺 → undefined 不订阅具体行
  const task = useTaskStore((s) => (taskId !== undefined ? s.tasks.find((t) => t.id === taskId) : undefined));
  const live = useLaneStore((s) => (taskId !== undefined ? s.laneStatusByTask.get(taskId) : undefined));
  const focusChain = useRunPanelStore((s) => s.focusChain);
  const focusCycle = useRunPanelStore((s) => s.focusCycle);

  const state = deriveEntryState(task, live, segment.status);

  // 摘要（§9.1：title ?? task 首行；失败格原因首行占摘要位——TaskRow.errorMessage
  // 直读；无值/仅空白视为无原因，回落普通摘要，不硬造文案；段无原因载荷时如实省略）
  const reason =
    state.kind === 'chain' && state.taskStatus === 'failed' ? firstLine(task?.errorMessage ?? '') : null;
  const summary = reason ?? firstLine(task?.title ?? '') ?? firstLine(segment.task);

  // 右侧元信息（P3-R11 对齐预览 B 组）：耗时按 entryElapsedMs 非 null 显示
  // （P3-R10：终态三界点全缺 → null 不渲染——「越等越久」退役）；工具次数
  // **仅执行中**显示——排队/等待答复/暂停/等待裁决/已结束只给耗时。
  // 业务门直接看链相位（Task 5 顺带项：视觉 tone 当业务门会在回落表换调时
  // 静默改变信息面；tone 只留渲染）
  const isExecuting = state.kind === 'chain' && state.phase === 'active';
  const elapsed = entryElapsedMs(task, Date.now());
  const toolCount = isExecuting ? entryToolCount(live, task) : null;

  const current: EntrySnapshot = {
    visual: entryVisualFor(state),
    summary,
    summaryIsReason: reason !== null,
    elapsedMs: elapsed,
    toolCount,
  };

  // 断开定格（capture-on-flip，Task 5）：首次收到 frozen 的那一帧存快照，之后
  // 一律按快照渲染——旧气泡条目不再随链推进改写（store 订阅照旧，只是不消费）。
  // 历史会话加载时该行为已 rolled → mount 帧即快照（等价「断开时刻的最优值」）。
  const frozenSnapshot = useRef<EntrySnapshot | null>(null);
  if (frozen && frozenSnapshot.current === null) frozenSnapshot.current = current;
  const shown = frozen ? frozenSnapshot.current ?? current : current;

  const StatusIcon = ENTRY_ICON[shown.visual.icon];
  const isExecutingVisual = shown.visual.icon === 'loader';
  const metaText =
    shown.elapsedMs !== null || shown.toolCount !== null
      ? [
          ...(shown.elapsedMs !== null ? [formatElapsed(shown.elapsedMs)] : []),
          ...(shown.toolCount !== null ? [`工具 ${shown.toolCount} 次`] : []),
        ].join(' · ')
      : null;

  // 点击整行 → 运行面板定位（§9.3；focusChain/focusCycle 均内置 reveal('run')）。
  // taskId 在场 → 链级定位（面板自动展开链卡）；派单空窗（子消息行未到）→
  // 组级定位所属周期分组；两者皆无（空窗且会话无 open 周期——后台派发/存量）→
  // 无目标可写，no-op。键盘：真原生 <button> 的 Enter/Space 激活即 click——
  // 无自定义 onKeyDown（旧实现对 Space preventDefault 会掐掉这条原生激活链）
  const hasTarget = taskId !== undefined || cycleNo !== null;
  const handleClick = (): void => {
    if (taskId !== undefined) {
      focusChain(taskId, cycleNo);
      return;
    }
    if (cycleNo !== null) focusCycle(cycleNo);
  };

  /**
   * 整行可达名（终审 M-6）：行内可见文本只有 名 + 摘要（截断）+ 元信息，
   * 读屏用户听不到这是什么动作，也不知道状态——状态文字（§9.2「文字」列）
   * 只在这里落地（行形态五段无文字位，见 §9.1）。label 直接取
   * entryVisualFor 的产出（lib 单源，组件不另写字表）；可见元信息（耗时 /
   * 工具次数）同序并入（WCAG 2.5.3 Label in Name——可达名含全部可见文本）。
   */
  const ariaLabel = [
    segment.subAgentName,
    shown.visual.label,
    ...(shown.summary !== null ? [shown.summary] : []),
    ...(metaText !== null ? [metaText] : []),
    '打开运行面板',
  ].join('，');

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-label={ariaLabel}
      // 无定位目标（空窗且无 open 周期）→ 降级为不可点形态：整行保留（位置/
      // 视觉与其他条目一致，不因空窗瞬间跳动），但不宣称可点——鼠标指针
      // 不换手形，aria-disabled 告知辅助技术本行无动作。
      aria-disabled={hasTarget ? undefined : true}
      className={cn(
        'flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs transition-colors',
        hasTarget ? 'cursor-pointer' : 'cursor-default',
        ENTRY_TONE_CLS[shown.visual.tone],
      )}
    >
      <StatusIcon
        size={12}
        strokeWidth={1.75}
        aria-hidden
        // 定格条目不再转（Task 5 评审 Minor ⑥）：已断开的旧气泡若还在转，等于
        // 视觉上宣称「这条链此刻仍活着」，与定格语义相反
        className={isExecutingVisual && !frozen ? 'animate-spin' : undefined}
      />
      {/* 子 agent 名占工具名位（text-primary 同位同色，非等宽——§9.1） */}
      <span className="shrink-0 text-primary">{segment.subAgentName}</span>
      {shown.summary !== null && (
        <span
          className={cn(
            'min-w-0 truncate text-[11px]',
            shown.summaryIsReason ? 'text-status-error' : 'text-secondary',
          )}
          title={shown.summary}
        >
          {shown.summary}
        </span>
      )}
      {metaText !== null && (
        <span className="ml-auto shrink-0 whitespace-nowrap text-[11px] text-tertiary">{metaText}</span>
      )}
      {/* 「打开面板」图标（代替展开箭头——§9.1 最右定值） */}
      <PanelRightOpen size={12} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
    </button>
  );
}
