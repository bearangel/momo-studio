// renderer/src/lib/dispatch-segment.test.ts
//
// 派发段反查 helper（从 AgentReplyGroup 迁出）的行为锁：
// 通过子链行的 streamSessionId 把父流 dispatch 段映射到 taskId；
// 没有链行映射的派发段不出现。
import { describe, it, expect, beforeEach } from 'vitest';
import type { ImMessage } from '../ipc/types';
import { aggregateEvents } from './stream-aggregator';
import { useStreamStore } from '../stores/stream.store';
import { buildDispatchSegmentByTaskId } from './dispatch-segment';

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-1', sender: 'agent-pm', body: '', eventType: 'm.room.message',
    streamSessionId: null, parentStreamSessionId: null, segmentOf: null, segmentIndex: null,
    status: 'done', source: 'local', workspaceId: null, taskId: null, contextJson: null,
    createdAt: 0, updatedAt: 0, rowId: 1, ...overrides,
  };
}

function seedDispatch(messageId: string, task: string, subStreamSessionId: string): void {
  const events = [{
    id: 'e1', messageId, seq: 1, eventType: 'tool_call_start' as const,
    payload: {
      callId: 'c1',
      toolName: 'dispatch:coder',
      isDispatch: true,
      subStreamSessionId,
      subAgentName: 'coder',
      args: { task },
    },
    createdAt: 1,
  }];
  useStreamStore.setState({
    streams: new Map([[messageId, { ...aggregateEvents(events), messageId, startedAt: 1 }]]),
  });
}

beforeEach(() => useStreamStore.setState({ streams: new Map() }));

describe('buildDispatchSegmentByTaskId', () => {
  it('通过子链行的 streamSessionId 把父流派发段映射到 taskId', () => {
    seedDispatch('pm-1', '完整任务书正文', 'ss-1');
    const map = buildDispatchSegmentByTaskId([
      makeMsg({ id: 'pm-1' }),
      makeMsg({ id: 'sub-1', sender: 'agent-sub', streamSessionId: 'ss-1', taskId: 'T-1' }),
    ]);
    expect(map.get('T-1')?.task).toBe('完整任务书正文');
  });

  it('没有链行映射的派发段不出现', () => {
    seedDispatch('pm-1', '孤立派发', 'ss-miss');
    const map = buildDispatchSegmentByTaskId([makeMsg({ id: 'pm-1' })]);
    expect(map.size).toBe(0);
  });
});
