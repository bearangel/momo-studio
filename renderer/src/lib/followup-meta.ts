import type { ImMessage } from '../ipc/types';

/**
 * 链内追问行判定（写侧单源：electron/src/main/agent/chain-writer.ts
 * appendFollowupQuestionRow）。
 *
 * 既有落库形状已足够区分：回执行与交接行的 parent_stream_session_id 恒空
 * （repo.hasReceiptRow 的查询正以 parent IS NULL 排除追问行，
 * electron/src/main/storage/messages/repo.ts:287-291），里程碑行为顶层；
 * 带 parent 的 system 链行只有追问行。无需新增标记。
 */
export function isFollowupQuestionRow(msg: ImMessage): boolean {
  return (
    msg.sender === 'system' &&
    msg.taskId !== null &&
    msg.taskId.length > 0 &&
    msg.parentStreamSessionId !== null
  );
}
