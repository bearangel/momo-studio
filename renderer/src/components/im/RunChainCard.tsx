// renderer/src/components/im/RunChainCard.tsx
//
// 运行面板链卡片（C3 T2，spec §8.3）：面板内单链过程呈现——链卡头
// （UX rev2 ③：agent 名 · 标题——UUID 从头部退役，tooltip 保留完整 taskId
// 供排查；agent 名由消费方经 assigneeAgentId=instanceId → 成员表解析传入，
// 缺失降级「未知成员」）+ phase 徽标（lanePhaseStyle 三源合成）+ 调用数/耗时
// （lane-status）+ 可选最新事件一行（链内最新 system/子 agent 摘要，数据从
// messages 按 task_id 取）；点击展开过程事件（原泳道块 body 逻辑迁移复用
// ——MessageBubble 平铺，对话流内泳道已随 P4 清场退役，过程全进面板）。
//
// P3-R2（Task 4）：展开态**全受控**——expanded/onToggle 由 RunPanel 单一持有
// （expandedChains），组件不再持有内部 useState：条目点击定位自动展开（§9.3）
// 与用户手开/手合同写一张表，避免「受控值 vs 内部态」双源分叉。
import { ChevronDown, ChevronRight, Clock, FileDiff, FileText, Wrench } from 'lucide-react';
import type { ImMessage, LaneStatus, TaskRow } from '../../ipc/types';
import { cn } from '../../lib/cn';
import { formatAgoLabel } from '../../lib/relative-time';
import {
  deriveLanePhase,
  formatQueuePosition,
  lanePhaseStyle,
  taskStatusStyle,
} from '../../lib/task-status';
import { isFollowupQuestionRow } from '../../lib/followup-meta';
import { FollowupQuestionRow } from './FollowupQuestionRow';
import { MarkdownBody } from './MarkdownBody';
import { MessageBubble } from './MessageBubble';

interface RunChainCardProps {
  taskId: string;
  /** task store 簿记行（归档/500 窗口外缺席 → 降级纯「未知成员」chip） */
  task: TaskRow | undefined;
  /** 链内过程行（原泳道块 body 同口径：链命中且非顶层的行） */
  messages: ImMessage[];
  /** lane-status 实时推送值（缺省=历史态推导） */
  status: LaneStatus | undefined;
  /** 子 agent 展示名（instanceId → 成员 agentName；缺失 → 「未知成员」降级） */
  agentName: string | null;
  botNameByUserId: Map<string, string>;
  /** 展开态（P3-R2 全受控：面板 expandedChains 单一持有） */
  expanded: boolean;
  /** 展开/折叠请求（头行与 chevron 双入口都只发此回调，不自切换） */
  onToggle: () => void;
  /**
   * 完整委派任务书（父流 dispatch 段原文）；undefined = 取不到
   * （旧链超出消息窗口 / 排队链首条子消息行未落库）——回退 task.title 并提示。
   */
  delegationTask?: string;
}

/** 链卡头主标题：agent 名 · 任务标题（单行 truncate；tooltip = 完整 taskId） */
function ChainTitle({ taskId, task, agentName }: { taskId: string; task: TaskRow | undefined; agentName: string | null }) {
  const name = agentName ?? '未知成员';
  if (task === undefined) {
    return (
      <span
        className="min-w-0 shrink truncate font-medium text-primary"
        title={taskId}
        data-testid="run-chain-title"
      >
        {name}
      </span>
    );
  }
  return (
    <span className="flex min-w-0 shrink items-baseline gap-1.5" title={taskId} data-testid="run-chain-title">
      <span className="shrink-0 font-medium text-primary">{name}</span>
      <span className="shrink-0 text-disabled">·</span>
      <span className="min-w-0 truncate text-secondary">{task.title}</span>
    </span>
  );
}

export function RunChainCard({
  taskId,
  task,
  messages,
  status,
  agentName,
  botNameByUserId,
  expanded,
  onToggle,
  delegationTask,
}: RunChainCardProps) {
  const phase = deriveLanePhase(task, status);
  // 终态徽标按任务真实结果细分（2026-11-30 验收：统一叫「终态」看不出完成还是失败）。
  // 任务行缺失或与 live 瞬态错配（task 非终态但相位已 terminal）→ 「已结束」泛化，不猜结果。
  const phaseStyle =
    phase !== 'terminal'
      ? lanePhaseStyle(phase)
      : task !== undefined &&
          (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled')
        ? taskStatusStyle(task.status)
        : { ...lanePhaseStyle('terminal'), label: '已结束' };
  // 并发上限 spec §5.9：queuePosition 只在闸门排队时出现。位次只认数字——防御性判定：
  // lane-status 载荷没有位次时不带该键（补位启动已出队、冷启动拉起子 agent 的那几秒；
  // 在途视图同口径，DPC-R18），`typeof === 'number'` 对「键不存在」与「键在、值不是数字」
  // 一律回落成「排队」，不用 `in`（`in` 会把后者当成有位次）
  const queuePosition = status?.queuePosition;
  const latest = messages.length > 0 ? messages[messages.length - 1]! : null;
  return (
    <div
      id={`run-chain-card-${taskId}`}
      data-testid={`run-chain-${taskId}`}
      className="rounded border border-subtle bg-surface-2"
    >
      <div
        data-testid="run-chain-header"
        className="flex cursor-pointer items-center gap-2 px-2.5 py-2"
        onClick={onToggle}
        // UX rev2 ③：tooltip = 完整 taskId（排查用）；展开/折叠提示在 chevron 按钮
        title={taskId}
      >
        <button
          type="button"
          aria-expanded={expanded}
          onClick={(e) => {
            // 冒泡到头行会二次触发 onToggle——双入口收敛为一次切换
            e.stopPropagation();
            onToggle();
          }}
          title={expanded ? '折叠链过程' : '展开链过程'}
          data-testid="run-chain-toggle"
          className="flex shrink-0 cursor-pointer items-center rounded p-0.5 text-secondary hover:bg-surface-active hover:text-primary"
        >
          {expanded ? (
            <ChevronDown size={14} strokeWidth={1.75} aria-hidden />
          ) : (
            <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
          )}
        </button>
        <ChainTitle taskId={taskId} task={task} agentName={agentName} />
        {phase === 'queued' && typeof queuePosition === 'number' ? (
          // C2–C5：带位次徽标——色调类仍来自 lanePhaseStyle('queued') 单源，只拼 gap-1
          <span className={cn('shrink-0', phaseStyle.className, 'gap-1')} data-testid="lane-phase">
            <Clock size={12} strokeWidth={1.75} aria-hidden />
            {formatQueuePosition(queuePosition)}
          </span>
        ) : (
          <span className={cn('shrink-0', phaseStyle.className)} data-testid="lane-phase">
            {phaseStyle.label}
          </span>
        )}
        {/* C7：排队链（无论有没有位次）不渲染计数块——排队期间计数恒为 0 没有信息量 */}
        {status !== undefined && phase !== 'queued' && (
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
      {latest !== null && !expanded && (
        <div
          data-testid="run-chain-latest"
          title={latest.body}
          className="truncate border-t border-subtle px-2.5 py-1 text-xs text-tertiary"
        >
          {latest.body}
        </div>
      )}
      {expanded && (
        <div className="border-t border-subtle px-2.5 py-1.5" data-testid="run-chain-brief">
          <div className="flex items-center gap-1 text-[11px] text-tertiary">
            <FileText size={11} strokeWidth={1.75} aria-hidden />
            委派任务
          </div>
          {delegationTask !== undefined ? (
            <div
              className="md-body-compact mt-1 max-h-[200px] overflow-auto break-words text-xs leading-[1.5] text-secondary"
              data-testid="run-chain-brief-body"
            >
              <MarkdownBody>{delegationTask}</MarkdownBody>
            </div>
          ) : (
            <div className="mt-1 text-xs text-tertiary" data-testid="run-chain-brief-missing">
              完整任务书不可用{task !== undefined ? `，仅显示任务标题：${task.title}` : ''}
            </div>
          )}
        </div>
      )}
      {expanded && (
        <div
          className="divide-y divide-dashed divide-subtle border-t border-subtle px-2.5 py-1.5"
          data-testid="run-chain-body"
        >
          {messages.length === 0 && <div className="px-1 text-xs text-tertiary">暂无过程记录</div>}
          {messages.map((m) => (
            <div key={m.id} id={`msg-${m.id}`} className="py-0.5">
              {isFollowupQuestionRow(m) ? (
                <FollowupQuestionRow message={m} />
              ) : (
                /* compact：链卡头已有 agent 名/任务标题，展开体不再重复头像 + 名字 + 时间，
                    正文 12px（2026-11-30 验收反馈：原 14px 聊天布局在 340px 面板里过高过大） */
                <MessageBubble
                  message={m}
                  isSelf={false}
                  senderName={botNameByUserId.get(m.sender)}
                  compact
                />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
