// renderer/src/components/im/AgentReplyGroup.test.tsx
//
// 回复组容器（spec 2026-11-26-autonomous-leader-continuous-reply §7.1-§7.4）。
// Task 11 第一个提交（行为不变的重构）先锁三件事——
//   - deriveGroupRunState（§7.4 组运行态判定表：streaming / waiting / ended）
//   - AgentStreamSegments（自 AgentStreamBubble 提出的段落渲染——重构冒烟）
//   - StreamStatusRow（自 AgentStreamBubble 提出的状态行——重构冒烟）
// 组容器的外框渲染用例随第二个提交（外框接线）落在本文件。
// mock 纪律：store 边界真实 zustand store（setState 种入）——同 AgentStreamBubble.test。
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { StreamState, StreamSegment } from '../../stores/stream.store';
import type { ImMessage } from '../../ipc/types';
import { deriveGroupRunState } from './AgentReplyGroup';
import { AgentStreamSegments, StreamStatusRow } from './AgentStreamBubble';
import { useStreamStore } from '../../stores/stream.store';
import { useSessionStore } from '../../stores/session.store';

/**
 * 造 StreamState（简化自 AgentStreamBubble.test）：未显式提供 segments 时按
 * 旧渲染顺序（thinking → tools → dispatches → text）从平铺字段推导。
 */
function makeStream(overrides: Partial<StreamState> = {}): StreamState {
  const base = {
    thinking: '',
    text: '',
    toolCalls: [],
    todos: [],
    dispatches: [],
    status: 'done' as const,
    events: [],
    messageId: 'm-1',
    startedAt: 0,
    ...overrides,
  };
  const segments: StreamSegment[] =
    overrides.segments ??
    [
      ...(base.thinking ? [{ kind: 'thinking' as const, text: base.thinking }] : []),
      ...base.toolCalls.map((tc) => ({ kind: 'tool_call' as const, ...tc })),
      ...base.dispatches.map((d) => ({ kind: 'dispatch' as const, ...d })),
      ...(base.text ? [{ kind: 'text' as const, text: base.text }] : []),
    ];
  return { ...base, segments };
}

/** 组运行态判定表的行（任务书用例逐字形态：stream(kind)） */
const stream = (status: StreamState['status']): StreamState | undefined => makeStream({ status });

/** 造 ImMessage（AgentStreamSegments / StreamStatusRow 的 message props） */
function makeMessage(overrides: Partial<ImMessage> = {}): ImMessage {
  return {
    id: 'm-1', sessionId: 'ses-1', sender: '@bot:server', body: '', eventType: 'm.room.message',
    streamSessionId: null, parentStreamSessionId: null, segmentOf: null, segmentIndex: null,
    status: 'done', source: 'local', workspaceId: null, taskId: null, contextJson: null,
    createdAt: 0, updatedAt: 0, ...overrides,
  };
}

describe('deriveGroupRunState（§7.4 组运行态判定表）', () => {
  it('deriveGroupRunState 表', () => {
    expect(deriveGroupRunState([stream('streaming')], 0)).toEqual({ kind: 'streaming' });
    expect(deriveGroupRunState([stream('done')], 2)).toEqual({ kind: 'waiting', inFlight: 2 });
    expect(deriveGroupRunState([stream('done')], 0)).toEqual({ kind: 'ended' });
  });

  it('undefined 行（无流静态行）不构成 streaming；无行时在途链仍构成 waiting', () => {
    expect(deriveGroupRunState([undefined, stream('done')], 0)).toEqual({ kind: 'ended' });
    expect(deriveGroupRunState([], 3)).toEqual({ kind: 'waiting', inFlight: 3 });
  });
});

describe('AgentStreamSegments（自气泡提出的段落渲染——重构冒烟）', () => {
  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
    useSessionStore.setState({ messagesBySession: new Map() });
  });

  it('thinking / text 段按 DOM 顺序渲染，todos 内联在场', () => {
    const message = makeMessage({ id: 'm-seg' });
    render(
      <AgentStreamSegments
        stream={makeStream({
          status: 'done',
          todos: [{ id: 't1', subject: '条目1', status: 'completed' }],
          segments: [
            { kind: 'thinking', text: '先想想' },
            { kind: 'text', text: '正文内容' },
          ],
        })}
        message={message}
        isStreaming={false}
      />,
    );
    const thinking = screen.getByText('思考过程');
    const body = screen.getByText('正文内容');
    expect(thinking.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('任务')).toBeInTheDocument();
  });
});

describe('StreamStatusRow（自气泡提出的状态行——重构冒烟）', () => {
  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
    useSessionStore.setState({ messagesBySession: new Map() });
  });

  it('done → 「已结束」徽章；labelOverride 覆盖为断开衔接文案（Hourglass + 中性 tone）', () => {
    const message = makeMessage({ id: 'm-status', streamSessionId: 'ss-1' });
    const { rerender } = render(
      <StreamStatusRow stream={makeStream({ status: 'done', text: '完' })} message={message} />,
    );
    expect(screen.getByText('已结束')).toBeInTheDocument();

    rerender(
      <StreamStatusRow
        stream={makeStream({ status: 'done', text: '完' })}
        message={message}
        labelOverride="已收到你的补充，回应见下方"
      />,
    );
    expect(screen.getByText('已收到你的补充，回应见下方')).toBeInTheDocument();
    expect(screen.queryByText('已结束')).not.toBeInTheDocument();
    const badge = screen.getByText('已收到你的补充，回应见下方').closest('span')!;
    expect(badge.querySelector('svg.lucide-hourglass')).not.toBeNull();
    expect(badge.className).toContain('bg-surface-3');
  });
});
