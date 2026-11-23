// renderer/src/components/im/CycleAnchorRow.tsx
//
// 周期锚点行（C3 T1，spec §8.2）：队长派发后落锚点，渲染为单行卡——
// 周期徽章（周期 #N · 进行中/已闭合）+ 链群迷你点（mdot×taskIds，状态色
// 经 lanePhaseDotClass 三源合成）+「在面板查看」入口；点击发定位事件
// （run-panel.store 桥 → RunPanel 滚动到对应周期分组并高亮）。
// 视觉沿用 LaneBlock 折叠卡范式（rounded border-subtle bg-surface-2），全语义
// token；不折叠不进泳道（isTopLevelMessage 周期行分支已锁）。
import { ChevronRight } from 'lucide-react';
import type { ImMessage, LaneStatus, TaskRow } from '../../ipc/types';
import { deriveLanePhase, lanePhaseDotClass } from '../../lib/task-status';
import type { CycleAnchorBody } from '../../lib/cycle-rows';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { Badge } from '../ui/Badge';

export interface CycleAnchorPhaseSources {
  tasksById: Map<string, TaskRow>;
  laneStatusByTask: Map<string, LaneStatus>;
}

interface CycleAnchorHeaderProps extends CycleAnchorPhaseSources {
  anchorBody: CycleAnchorBody;
}

/**
 * 锚点头内容（单行）：徽章 + 迷你点 + 面板入口提示。独立导出供
 * CycleSummaryCard 合并形态复用（锚点头 + 汇总体同卡）。
 */
export function CycleAnchorHeader({ anchorBody, tasksById, laneStatusByTask }: CycleAnchorHeaderProps) {
  const open = anchorBody.status === 'open';
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Badge tone={open ? 'accent' : 'neutral'}>
        周期 #{anchorBody.cycleNo} · {open ? '进行中' : '已闭合'}
      </Badge>
      <span className="flex items-center gap-1" data-testid="cycle-anchor-dots">
        {anchorBody.taskIds.map((taskId) => {
          const phase = deriveLanePhase(tasksById.get(taskId), laneStatusByTask.get(taskId));
          const task = tasksById.get(taskId);
          return (
            <span
              key={taskId}
              data-testid={`anchor-dot-${taskId}`}
              title={task ? `${task.id} ${task.title}` : taskId}
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${lanePhaseDotClass(phase)}`}
            />
          );
        })}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-0.5 text-xs text-tertiary">
        在面板查看
        <ChevronRight size={12} strokeWidth={1.75} aria-hidden />
      </span>
    </div>
  );
}

interface CycleAnchorRowProps extends CycleAnchorPhaseSources {
  message: ImMessage;
  anchorBody: CycleAnchorBody;
}

/** 锚点行独立形态（进行中周期 / 缺汇总卡的闭合降级态）：整行可点击定位面板 */
export function CycleAnchorRow({ message, anchorBody, tasksById, laneStatusByTask }: CycleAnchorRowProps) {
  const focusCycle = useRunPanelStore((s) => s.focusCycle);
  return (
    <div
      data-testid="cycle-anchor-row"
      data-message-id={message.id}
      role="button"
      tabIndex={0}
      title="在运行面板中查看本周期"
      onClick={() => focusCycle(anchorBody.cycleNo)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') focusCycle(anchorBody.cycleNo);
      }}
      className="my-2 cursor-pointer rounded border border-subtle bg-surface-2 px-2.5 py-2 transition-colors hover:bg-surface-3"
    >
      <CycleAnchorHeader anchorBody={anchorBody} tasksById={tasksById} laneStatusByTask={laneStatusByTask} />
    </div>
  );
}
