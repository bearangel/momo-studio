// renderer/src/components/im/useSessionRunning.ts
//
// 会话运行态订阅 hook（P2 停止切片，spec 2026-11-24 §8）：
//   - 会话级急停的显隐判定唯一源：输入框停止按钮（Task 5）与 Task 7 集成锁
//     共用本 hook——返回值 = 会话任一流 streaming（sessionHasRunningTurn）或
//     会话存在未闭合周期（hasOpenCycle）
//   - 订阅粒度为布尔（照 usePendingWrapUp 的 selector 写法）：流式事件批次
//     到达时 streams Map 引用虽变，但布尔不变即不重渲染（输入框不被 50ms
//     批次抖醒）；消费方禁止退化为订阅整个 streams Map
//   - messages 按引用订阅（receiveMessage / 锚点闭合原行改写触发重算）；
//     会话消息未加载（messagesBySession 无该会话 / sessionId 空缺）→ 恒 false
import { useMemo } from 'react';
import { useSessionStore } from '../../stores/session.store';
import { useStreamStore } from '../../stores/stream.store';
import { sessionHasRunningTurn } from '../../lib/turn-reconcile';
import { hasOpenCycle } from '../../lib/cycle-rows';

export function useSessionRunning(sessionId: string | null | undefined): boolean {
  const messages = useSessionStore((s) =>
    sessionId != null ? s.messagesBySession.get(sessionId) : undefined,
  );
  const streaming = useStreamStore((s) => sessionHasRunningTurn(messages, s.streams));
  const cycleOpen = useMemo(() => hasOpenCycle(messages ?? []), [messages]);
  return streaming || cycleOpen;
}
