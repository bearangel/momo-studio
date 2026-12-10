import { CornerDownRight } from 'lucide-react';
import type { ImMessage } from '../../ipc/types';
import { MarkdownBody } from './MarkdownBody';

/**
 * 运行面板链卡内的追问行（主 agent 的 dispatch_followup 正文）：
 * 对话形态、无用户头像 / 身份，只留一个轻量「追问」标记；
 * 正文与任务书同策略——限高滚动 + break-words，防长文本撑爆 340px 面板。
 */
export function FollowupQuestionRow({ message }: { message: ImMessage }) {
  return (
    <div className="py-1" data-testid="run-chain-followup">
      <div className="flex items-center gap-1 text-[11px] text-tertiary">
        <CornerDownRight size={11} strokeWidth={1.75} aria-hidden />
        追问
      </div>
      <div
        className="md-body-compact mt-0.5 max-h-[200px] overflow-auto break-words text-xs leading-[1.5] text-secondary"
        data-testid="run-chain-followup-body"
      >
        <MarkdownBody>{message.body}</MarkdownBody>
      </div>
    </div>
  );
}
