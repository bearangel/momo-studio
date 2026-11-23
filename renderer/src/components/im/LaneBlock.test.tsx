// renderer/src/components/im/LaneBlock.test.tsx
//
// 泳道块渲染契约（P3 spec §6.2）：头部（短标题/phase 徽标/计数/相对时间）、
// 折叠交互（默认折叠、chevron 展开）、链内行经 MessageBubble 渲染。
// MessageBubble 桩化（本测试只锁 LaneBlock 分组契约，气泡内部另有套件）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ImMessage, LaneStatus, TaskRow } from '../../ipc/types';

vi.mock('./MessageBubble', () => ({
  MessageBubble: ({ message }: { message: ImMessage }) => (
    <div data-testid="bubble" data-msg-id={message.id}>
      {message.body}
    </div>
  ),
}));

import { LaneBlock } from './LaneBlock';

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-collab',
    sender: 'agent-sub',
    body: '',
    eventType: 'm.room.message',
    streamSessionId: 's-sub',
    parentStreamSessionId: 's-pm',
    segmentOf: null,
    segmentIndex: null,
    status: 'done',
    source: 'local',
    workspaceId: null,
    taskId: 'T-chain-1',
    contextJson: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: 'T-chain-1',
    workspaceId: 'ws-1',
    title: '实现登录页',
    description: '',
    status: 'in_progress',
    sourceSessionId: 'ses-collab',
    sourceMessageId: null,
    creatorUserId: 'agent:pm',
    executionSessionId: null,
    assigneeAgentId: null,
    targetTeamId: null,
    targetSessionId: null,
    recurrenceParentId: null,
    recurrenceChainRoot: null,
    priority: 0,
    scheduledAt: null,
    recurrenceRule: null,
    deadlineAt: null,
    queuePosition: null,
    runtimeInstanceId: null,
    estimatedTokens: null,
    actualTokens: null,
    toolCallsUsed: 0,
    errorMessage: null,
    sourceNodeId: null,
    createdAt: 0,
    updatedAt: 0,
    startedAt: null,
    completedAt: null,
    currentRunId: null,
    submittedAt: null,
    acceptedAt: null,
    delegationRole: null,
    autoAccept: false,
    groupId: null,
    pinnedAt: null,
    archivedAt: null,
    routing: { mode: 'local' },
    delegationId: null,
    origin: 'dispatch',
    parentTaskId: null,
    ...overrides,
  };
}

function makeStatus(overrides: Partial<LaneStatus> = {}): LaneStatus {
  return {
    sessionId: 'ses-collab',
    taskId: 'T-chain-1',
    toolCalls: 5,
    fileChanges: 2,
    phase: 'active',
    updatedAt: Date.now() - 90_000, // 90s 前 → 「1 分钟前」
    ...overrides,
  };
}

const noop = () => {};
const emptyNames = new Map<string, string>();

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('LaneBlock 头部', () => {
  it('UX rev2 ③：头 = agent 名 · 标题（taskId 不在正文，tooltip 保留）', () => {
    render(
      <LaneBlock
        taskId="T-chain-1"
        task={makeTask()}
        messages={[]}
        status={makeStatus()}
        expanded={false}
        onToggle={noop}
        botNameByUserId={emptyNames}
        agentName="coder"
      />,
    );
    expect(screen.getByText('实现登录页')).toBeInTheDocument();
    expect(screen.getByText('coder')).toBeInTheDocument();
    const header = screen.getByTestId('lane-header');
    expect(header.textContent).not.toContain('T-chain-1');
    expect(header.title).toContain('T-chain-1');
    expect(screen.getByTestId('lane-phase').textContent).toBe('执行中');
  });

  it('UX rev2 ③：agentName 缺省 → 「未知成员」降级', () => {
    render(
      <LaneBlock
        taskId="T-chain-1"
        task={makeTask()}
        messages={[]}
        status={makeStatus()}
        expanded={false}
        onToggle={noop}
        botNameByUserId={emptyNames}
      />,
    );
    expect(screen.getByText('未知成员')).toBeInTheDocument();
    expect(screen.getByText('实现登录页')).toBeInTheDocument();
  });

  it('渲染标题 + phase 徽标（live 推送值；agentName 缺省兼容）', () => {
    render(
      <LaneBlock
        taskId="T-chain-1"
        task={makeTask()}
        messages={[]}
        status={makeStatus()}
        expanded={false}
        onToggle={noop}
        botNameByUserId={emptyNames}
        agentName={null}
      />,
    );
    expect(screen.getByText('实现登录页')).toBeInTheDocument();
    expect(screen.getByTestId('lane-phase').textContent).toBe('执行中');
  });

  it('无 live 推送 → 按 task 现值推导 phase（历史态）', () => {
    render(
      <LaneBlock
        taskId="T-chain-1"
        task={makeTask({ status: 'submitted' })}
        messages={[]}
        status={undefined}
        expanded={false}
        onToggle={noop}
        botNameByUserId={emptyNames}
      />,
    );
    expect(screen.getByTestId('lane-phase').textContent).toBe('等待裁决');
  });

  it('task 现值终态压过 live 陈旧值（终局翻转无推送挂点）', () => {
    render(
      <LaneBlock
        taskId="T-chain-1"
        task={makeTask({ status: 'completed' })}
        messages={[]}
        status={makeStatus({ phase: 'waiting_leader' })}
        expanded={false}
        onToggle={noop}
        botNameByUserId={emptyNames}
      />,
    );
    expect(screen.getByTestId('lane-phase').textContent).toBe('终态');
  });

  it('live 推送时渲染计数 + 相对时间；缺省不渲染计数区', () => {
    const { rerender } = render(
      <LaneBlock
        taskId="T-chain-1"
        task={makeTask()}
        messages={[]}
        status={makeStatus()}
        expanded={false}
        onToggle={noop}
        botNameByUserId={emptyNames}
      />,
    );
    const counts = screen.getByTestId('lane-counts');
    expect(counts.textContent).toContain('5');
    expect(counts.textContent).toContain('2');
    expect(counts.textContent).toContain('1 分钟前');

    rerender(
      <LaneBlock
        taskId="T-chain-1"
        task={makeTask()}
        messages={[]}
        status={undefined}
        expanded={false}
        onToggle={noop}
        botNameByUserId={emptyNames}
      />,
    );
    expect(screen.queryByTestId('lane-counts')).not.toBeInTheDocument();
  });
});

describe('LaneBlock 折叠交互', () => {
  const chainRows = [
    makeMsg({ id: 'sub-1', body: '子 agent 首条流' }),
    makeMsg({ id: 'receipt-1', sender: 'system', body: '【dispatch 回执自动送达】任务链 T-chain-1（第 1 轮）已完成（工具调用 5 次）。' }),
  ];

  it('默认折叠：body 不渲染；chevron 点击展开后渲染链内行（MessageBubble 复用）', () => {
    const { rerender } = render(
      <LaneBlock taskId="T-chain-1" task={makeTask()} messages={chainRows} status={undefined} expanded={false} onToggle={noop} botNameByUserId={emptyNames} />,
    );
    expect(screen.queryByTestId('lane-body')).not.toBeInTheDocument();
    expect(screen.queryByText('子 agent 首条流')).not.toBeInTheDocument();

    rerender(
      <LaneBlock taskId="T-chain-1" task={makeTask()} messages={chainRows} status={undefined} expanded onToggle={noop} botNameByUserId={emptyNames} />,
    );
    expect(screen.getByTestId('lane-body')).toBeInTheDocument();
    expect(screen.getByText('子 agent 首条流')).toBeInTheDocument();
    expect(screen.getByText(/【dispatch 回执自动送达】/)).toBeInTheDocument();
    // 链内行保留 msg-<id> 锚点（展开态定位可用）
    expect(document.getElementById('msg-receipt-1')).not.toBeNull();
  });

  it('chevron 点击 → onToggle 回调（展开态翻转由父持有）', () => {
    const onToggle = vi.fn();
    render(
      <LaneBlock taskId="T-chain-1" task={makeTask()} messages={chainRows} status={undefined} expanded={false} onToggle={onToggle} botNameByUserId={emptyNames} />,
    );
    fireEvent.click(screen.getByTestId('lane-toggle'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('lane-toggle').getAttribute('aria-expanded')).toBe('false');
  });
});
