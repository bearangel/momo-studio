// renderer/src/components/im/MessageFrame.tsx
//
// 消息通用外壳：头像 + 名字 + 左右对齐气泡列。
// 三类消息（普通文本 / dispatch / task_reply）复用，保证视觉一致、归属统一。
// isSelf 决定左右对齐与自己消息隐藏名字（与原 MessageBubble 普通气泡行为一致）。
import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { formatHHmm } from '../../lib/time';
import { useRemoteSenderAvatar } from '../../lib/useBotNames';
import { avatarEmoji, shortName } from './avatars';

// 兼容 re-export（2026-11-13 实现下沉 lib/time）：既有 import 方不破——
// 新代码请直接 import lib/time
export { formatHHmm } from '../../lib/time';

interface Props {
  /** 发送者 Matrix userId（@xxx:server）；用于头像 emoji 与回退短名 */
  sender: string;
  isSelf: boolean;
  /** 根元素锚点 id（透传给 DOM）——头部任务进度按钮「定位到消息」用（如 `msg-{messageId}`） */
  id?: string;
  /** 内层气泡 data-testid（透传给 DOM）——回复组外框等定值断言面用 */
  testId?: string;
  /** bot 配置名（优先于 shortName）；自己消息不显示名字 */
  senderName?: string;
  /** 消息时间戳（epoch ms）——agent 消息显示在名字行旁，自己消息显示在气泡下方 */
  timestamp?: number;
  /** 内层气泡 className（边框/背景/文字色由调用方按消息类型决定） */
  bubbleClassName?: string;
  /**
   * v1.5.7: 气泡最大宽度百分比（默认 70%，agent 流式气泡传 90% 加宽）。
   * v1.5.8: 仅当 fillWidth=false 时是上限（内容短时气泡收缩）。
   */
  maxWidthPct?: number;
  /**
   * v1.5.8: true 时气泡列强制占 maxWidthPct% 宽度（不再随内容收缩）。
   * agent 气泡内容丰富（thinking + 多 tool_call + markdown），用 maxWidth 模式
   * 会被内容 natural width 限制导致视觉上比期望窄。fillWidth=true 让气泡列固定宽度，
   * 内层气泡撑满，视觉一致。
   */
  fillWidth?: boolean;
  /**
   * 紧凑形态（运行面板链卡展开体，2026-11-30）：链卡头已显示 agent 名与任务标题，
   * 展开体里的每条过程再画头像 + 名字 + 时间就是重复；改为无头像、无身份行、
   * 12px 正文、无气泡底色（纯文本行，行间由容器分隔线区分）。
   */
  compact?: boolean;
  children: ReactNode;
}

/**
 * 消息通用外壳：头像 + 名字 + 左右对齐气泡列。
 * 三类消息（普通文本 / dispatch / task_reply / 流式）复用，保证视觉一致、归属统一。
 * 只依赖 sender（Matrix userId），不绑定完整 ImMessage —— 流式气泡只有 botUserId 也能复用。
 * isSelf 决定左右对齐与自己消息隐藏名字。
 */
export function MessageFrame({
  sender,
  isSelf,
  id,
  testId,
  senderName,
  timestamp,
  bubbleClassName,
  maxWidthPct = 70,
  fillWidth = false,
  compact = false,
  children,
}: Props) {
  // 镜像行头像（任务 12，设计 §7.7）：远端发送者取本地同 slug 成员的 iconEmoji，
  // 取不到回落 avatarEmoji 的稳定哈希——hook 先于 compact 早退（rules of hooks）
  const senderAvatar = useRemoteSenderAvatar(sender);
  if (compact) {
    // 紧凑形态：无头像、无名字/时间行、无气泡底色与内边距（容器负责分隔与留白）
    return (
      <div id={id} data-testid={testId} className="min-w-0 px-1 py-0.5 text-xs text-primary">
        {children}
      </div>
    );
  }
  return (
    <div
      id={id}
      className={cn('flex gap-2 px-4 py-1', isSelf ? 'flex-row-reverse' : 'flex-row')}
      style={{ minWidth: 0, overflow: 'hidden' }}
    >
      <div className="w-8 h-8 shrink-0 rounded-full bg-surface-2 flex items-center justify-center text-base select-none">
        {senderAvatar ?? avatarEmoji(sender)}
      </div>
      <div
        className={cn('flex flex-col gap-0.5', isSelf ? 'items-end' : 'items-start')}
        style={{
          minWidth: 0,
          // v1.5.8: fillWidth=true 强制占满（agent 气泡），否则为上限（普通消息随内容收缩）
          [fillWidth ? 'width' : 'maxWidth']: `${maxWidthPct}%`,
          overflow: 'hidden',
        }}
      >
        {!isSelf && (
          <span className="px-1 text-xs text-secondary">
            {senderName ?? shortName(sender)}
            {timestamp !== undefined && (
              <span className="ml-2 text-[11px] text-tertiary">{formatHHmm(timestamp)}</span>
            )}
          </span>
        )}
        <div
          data-testid={testId}
          className={cn('rounded-lg px-3 py-2 text-sm break-words', bubbleClassName)}
          style={{ overflow: 'hidden', minWidth: 0, width: fillWidth ? '100%' : undefined, maxWidth: '100%' }}
        >
          {children}
        </div>
        {isSelf && timestamp !== undefined && (
          <span className="self-end px-1 text-[11px] text-tertiary">{formatHHmm(timestamp)}</span>
        )}
      </div>
    </div>
  );
}
