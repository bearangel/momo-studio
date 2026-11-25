// renderer/src/components/im/LaneBlock.tsx
//
// 任务泳道块（P3 spec 2026-11-22-dispatch-scheduling-linearization §6.2）：
// 每条 dispatch 链在其首条消息时序位置渲染的内联可折叠块。
// ⚠️ P4 清场状态（2026-11-25）：MessageList 的 LaneBlock 分支已删除——泳道
// 分组谓词蕴含 panelMode（链命中即 panelMode 第二析取支为真），分支对任意
// 数据（含历史会话）结构不可达。组件当前生产零挂载、仅测试自养；文件保留
// 因 RunChainCard 复用 formatAgoLabel（面板链卡耗时同口径单源）。
//   - 头部：展开/折叠 chevron + agent 名 · 标题（UX rev2 ③）+ phase 徽标（lane-status
//     实时值 / task 现值三源合成，见 lib/task-status.deriveLanePhase）+
//     工具调用/文件变更计数 + updatedAt 相对时间
//   - body：折叠式（默认折叠）——链内行（子 agent 行 / 回执行 / followup 行）
//     经 MessageBubble 平铺复用（system 行自动走 SystemEventCard 形态）
// 里程碑行（【需裁决】【待验收】【任务链中断】）不进 body——保持顶层并带
// 链入口 chip（见 MessageList 分组）。TaskChip 不再用于泳道头（UX rev2 ③——
// agent 名 · 标题取代 #UUID + 标题），仅里程碑链入口 chip 保留。头部容器用
// div + chevron 独立按钮（避免 button 嵌套非法 DOM）。
// 视觉沿用 ChangesChip 折叠卡范式（rounded border-subtle bg-surface-2），
// 全语义 token，状态色经 lib/task-status 单源。
import { ChevronDown, ChevronRight, FileDiff, Wrench } from 'lucide-react';
import type { ImMessage, LaneStatus, TaskRow } from '../../ipc/types';
import { cn } from '../../lib/cn';
import { deriveLanePhase, lanePhaseStyle } from '../../lib/task-status';
import { MessageBubble } from './MessageBubble';

interface LaneBlockProps {
  /** 链 id（= origin='dispatch' 簿记行 id，消息行 taskId 同空间） */
  taskId: string;
  /** task store 对账行（链集合判定已保证命中；短标题 + 终态对账源） */
  task: TaskRow;
  /** 链内消息行（里程碑已由调用方剔除，不进 body） */
  messages: ImMessage[];
  /** lane-status 实时推送值（缺省=历史态，按 task 现值推导） */
  status: LaneStatus | undefined;
  expanded: boolean;
  onToggle: () => void;
  botNameByUserId: Map<string, string>;
  /** UX rev2 ③：子 agent 展示名（instanceId → 成员 agentName；缺省「未知成员」） */
  agentName?: string | null;
}

/** updatedAt 相对时间：<60s 秒 / <60m 分 / 其余小时（静态计算，推送驱动刷新）。
 *  C3 T2 导出供 RunChainCard 复用（面板链卡耗时同口径单源）。 */
export function formatAgoLabel(now: number, updatedAt: number): string {
  const seconds = Math.max(0, Math.floor((now - updatedAt) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  return `${Math.floor(seconds / 3600)} 小时前`;
}

export function LaneBlock({
  taskId,
  task,
  messages,
  status,
  expanded,
  onToggle,
  botNameByUserId,
  agentName,
}: LaneBlockProps) {
  const phase = deriveLanePhase(task, status);
  const phaseStyle = lanePhaseStyle(phase);
  return (
    <div
      id={`lane-${taskId}`}
      data-testid={`lane-${taskId}`}
      className="my-2 rounded border border-subtle bg-surface-2"
    >
      {/* UX rev2 ③：头 = agent 名 · 标题（taskId 退役到 tooltip）；展开提示归 chevron */}
      <div
        data-testid="lane-header"
        title={taskId}
        className="flex items-center gap-2 px-2.5 py-2"
      >
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
          title={expanded ? '折叠泳道' : '展开泳道'}
          data-testid="lane-toggle"
          className="flex shrink-0 cursor-pointer items-center rounded p-0.5 text-secondary hover:bg-surface-active hover:text-primary"
        >
          {expanded ? (
            <ChevronDown size={14} strokeWidth={1.75} aria-hidden />
          ) : (
            <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
          )}
        </button>
        <span className="flex min-w-0 shrink items-baseline gap-1.5">
          <span className="shrink-0 font-medium text-primary">{agentName ?? '未知成员'}</span>
          <span className="shrink-0 text-disabled">·</span>
          <span className="min-w-0 truncate text-secondary">{task.title}</span>
        </span>
        <span className={cn('shrink-0', phaseStyle.className)} data-testid="lane-phase">
          {phaseStyle.label}
        </span>
        {status !== undefined && (
          <span className="ml-auto flex shrink-0 items-center gap-2 text-[11px] text-tertiary" data-testid="lane-counts">
            <span className="inline-flex items-center gap-0.5" title="工具调用累计">
              <Wrench size={11} strokeWidth={1.75} aria-hidden />
              {status.toolCalls}
            </span>
            <span className="inline-flex items-center gap-0.5" title="文件变更累计">
              <FileDiff size={11} strokeWidth={1.75} aria-hidden />
              {status.fileChanges}
            </span>
            <span>{formatAgoLabel(Date.now(), status.updatedAt)}</span>
          </span>
        )}
      </div>
      {expanded && (
        <div className="space-y-1 border-t border-subtle px-2.5 py-2" data-testid="lane-body">
          {messages.map((m) => (
            <div key={m.id} id={`msg-${m.id}`}>
              <MessageBubble
                message={m}
                isSelf={false}
                senderName={botNameByUserId.get(m.sender)}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
