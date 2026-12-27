// renderer/src/components/im/BubbleToolbar.tsx
//
// 气泡工具条（2026-09-28 回滚 UI 演进约定）：agent 气泡底部状态行右侧的
// 动作簇——气泡级动作的统一扩展点，后续新动作一律加在这里。
// 现有动作：
//   - 撤回（仅会话最新一组对话的气泡且终态非 aborted——整组事务入口）
//   - 复制（与撤回同排常显；hover 提亮为中性 primary——与撤回的
//     destructive 红色 hover 构成语义区分）
// P2 停止切片（spec 2026-11-24 §8）：streaming 分支的停止按钮退役——
// 停止收敛输入框会话级急停，工具条只在终态渲染（AgentStreamBubble 调用点
// 以 !isStreaming 条件挂载，预览 C 组 After）。
// Task 11（2026-11-26-autonomous-leader-continuous-reply §7.4）：动作簇整组
// 一份时，复制文本取整组正文——copyText 可选参数缺省 message.body（既有
// 调用点零变化）。
// 远端会话（任务 12，设计 §7.7）：撤回是本机的整组事务——镜像行撤的是对端
// 的数据，远端会话整组不渲染撤回入口（复制照常）。canUndo 的全部计算点
// （AgentReplyGroup 等待 / 已结束两个挂载点、AgentStreamBubble 终态挂载点）
// 都经本组件出闸，判定单源 lib/remote-session。
import { useSessionStore } from '../../stores/session.store';
import type { ImMessage } from '../../ipc/types';
import { isRemoteSession } from '../../lib/remote-session';
import { CopyButton } from '../ui/CopyButton';
import { TurnUndoButton } from './TurnUndoButton';

interface Props {
  message: ImMessage;
  /** 终态且非 aborted（撤回入口的挂载条件） */
  canUndo: boolean;
  /** 复制文本覆盖（回复组取整组正文；缺省 message.body） */
  copyText?: string;
}

export function BubbleToolbar({ message, canUndo, copyText }: Props) {
  // 远端闸：消息所属会话带 remote 投影 → 撤回入口不渲染（布尔 selector，翻转才重渲染；
  // sessions 未载入的轻量语境按非远端处理——?. 兜底）
  const remoteSession = useSessionStore((s) =>
    isRemoteSession(s.sessions?.find((x) => x.id === message.sessionId)),
  );
  return (
    <div className="ml-auto flex items-center gap-1.5" data-testid="bubble-toolbar">
      {canUndo && !remoteSession && <TurnUndoButton message={message} />}
      <CopyButton text={copyText ?? message.body} className="hover:border-strong hover:text-primary" />
    </div>
  );
}
