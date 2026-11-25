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
//   - 不可展开（锁 9 / §9.4）：点击整行走运行面板定位（focusChain），子 agent
//     实时过程只在运行面板链卡看；单链停止入口收敛「在途任务」面板（P3-R8）
//   - 旧 chip 的活动提示 / 最后活动指示 / 每秒跳动计时器 / 自动展开 / 展开
//     箭头均随 §9.4 退役——耗时显示随重渲染刷新（lane 推送 ≥5s/链 + 任务行
//     事件驱动），不再本地武装 timer
import type { KeyboardEvent } from 'react';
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
import { cn } from '../../lib/cn';
import type { AggregatedDispatch } from '../../lib/stream-aggregator';
import {
  deriveEntryState,
  entryElapsedMs,
  entryToolCount,
  entryVisualFor,
  type EntryIcon,
  type EntryTone,
} from '../../lib/sub-agent-entry';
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
  /** 断开定格快照（Task 5 气泡衔接消费——接口预留，本任务未消费） */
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
 * neutral/warning/success/error 取 ToolCallChip 现成四档；accent 取
 * BADGE_TONE_CLASSES.accent 同对 token（P3-R6）；violet 沿用旧 chip 既有对。
 * 容器 text 色作用于状态图标；名/摘要/元信息各段显式设色（预览同构）。
 */
const ENTRY_TONE_CLS: Record<EntryTone, string> = {
  neutral: 'bg-surface-2 text-secondary',
  accent: 'bg-surface-active text-accent-600 dark:text-accent-300',
  warning: 'bg-status-warning-tint text-status-warning',
  violet: 'bg-status-violet-tint text-status-violet',
  success: 'bg-status-success-tint text-status-success',
  error: 'bg-status-error-tint text-status-error',
};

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

export function SubAgentEntry({ segment, taskId, cycleNo }: SubAgentEntryProps) {
  // store 订阅粒度（接口冻结）：taskId 缺 → undefined 不订阅具体行
  const task = useTaskStore((s) => (taskId !== undefined ? s.tasks.find((t) => t.id === taskId) : undefined));
  const live = useLaneStore((s) => (taskId !== undefined ? s.laneStatusByTask.get(taskId) : undefined));
  const focusChain = useRunPanelStore((s) => s.focusChain);

  const state = deriveEntryState(task, live, segment.status);
  const visual = entryVisualFor(state);
  const StatusIcon = ENTRY_ICON[visual.icon];
  const isExecutingVisual = visual.icon === 'loader';

  // 在途判定（与 AgentStreamBubble 计数换源同口径 P3-R7：chain 非终态 /
  // fallback executing|queued）——元信息「进行中/已结束」两态的分界
  const inFlight =
    state.kind === 'chain'
      ? state.phase !== 'terminal'
      : state.status === 'executing' || state.status === 'queued';

  // 摘要（§9.1：title ?? task 首行；失败格原因首行占摘要位——TaskRow.errorMessage
  // 直读，无值回落普通摘要，不硬造文案；段无原因载荷时如实省略）
  const failedWithReason = state.kind === 'chain' && state.taskStatus === 'failed' && task?.errorMessage !== null;
  const summary = failedWithReason
    ? firstLine(task!.errorMessage!)
    : (firstLine(task?.title ?? '') ?? firstLine(segment.task));

  // 右侧元信息：进行中「X分 Y秒 · 工具 N 次」/ 已结束「X分 Y秒」/ 缺数据不显示
  // （entryElapsedMs P3-R10：终态三界点全缺 → null 不渲染——「越等越久」退役）
  const elapsed = entryElapsedMs(task, Date.now());
  const toolCount = inFlight ? entryToolCount(live, task) : null;
  const metaText =
    elapsed !== null || toolCount !== null
      ? [
          ...(elapsed !== null ? [formatElapsed(elapsed)] : []),
          ...(toolCount !== null ? [`工具 ${toolCount} 次`] : []),
        ].join(' · ')
      : null;

  // 点击整行 → 运行面板定位该链（§9.3；focusChain 内置 reveal('run')）。
  // 空窗（taskId 缺）本任务 no-op——Task 4 扩展 focusCycle(cycleNo) 分组定位
  const handleClick = (): void => {
    if (taskId === undefined) return;
    focusChain(taskId, cycleNo);
  };
  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
    // button 元素 Enter/Space 原生触发 click；空格滚动拦截保持输入区不打字触发
    if (e.key === ' ') e.preventDefault();
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      className={cn(
        'flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs cursor-pointer transition-colors',
        ENTRY_TONE_CLS[visual.tone],
      )}
    >
      <StatusIcon
        size={12}
        strokeWidth={1.75}
        aria-hidden
        className={isExecutingVisual ? 'animate-spin' : undefined}
      />
      {/* 子 agent 名占工具名位（text-primary 同位同色，非等宽——§9.1） */}
      <span className="shrink-0 text-primary">{segment.subAgentName}</span>
      {summary !== null && (
        <span
          className={cn(
            'min-w-0 truncate text-[11px]',
            failedWithReason ? 'text-status-error' : 'text-secondary',
          )}
          title={summary}
        >
          {summary}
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
