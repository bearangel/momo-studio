import type { ImMessage } from '../ipc/types';
import type { AggregatedDispatch } from './stream-aggregator';
import { useStreamStore } from '../stores/stream.store';
import { buildStreamTaskIdMap } from './sub-agent-entry';

/**
 * 会话派发段反查表（回执行名第一来源）：扫会话全部行的流派发段，taskId → 段
 * （同 taskId 取首见段）。streams 非响应式读取（段的名字在派发时已定型，且
 * 回执行落库晚于派发段到达——mount 后段集稳定）；供组内回执行、MessageList
 * 的独立回执行与运行面板的委派任务书共用。
 *
 * 从 AgentReplyGroup 迁出（行为逐字不变），RunPanel 新增消费。
 */
export function buildDispatchSegmentByTaskId(
  messages: readonly ImMessage[],
): Map<string, AggregatedDispatch> {
  const streams = useStreamStore.getState().streams;
  const streamTaskIdMap = buildStreamTaskIdMap([...messages]);
  const map = new Map<string, AggregatedDispatch>();
  for (const m of messages) {
    for (const d of streams.get(m.id)?.dispatches ?? []) {
      const tid = streamTaskIdMap.get(d.subStreamSessionId);
      if (tid !== undefined && !map.has(tid)) map.set(tid, d);
    }
  }
  return map;
}
