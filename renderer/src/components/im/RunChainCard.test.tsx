// renderer/src/components/im/RunChainCard.test.tsx
//
// UX rev2 ③：链卡头契约——agent 名 · 标题（UUID 从头部退役，tooltip 保留
// 完整 taskId 供排查）；agentName 缺失 / 簿记行缺席的降级形态。
// MessageBubble 桩化（展开体另有 RunPanel 套件锁）。
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ImMessage, TaskRow } from '../../ipc/types';
import { RunChainCard } from './RunChainCard';

vi.mock('./MessageBubble', () => ({
  MessageBubble: ({ message }: { message: ImMessage }) => (
    <div data-testid="bubble" data-msg-id={message.id}>{message.body}</div>
  ),
}));

const TASK_ID = 'ea6c3a42-80e3-43e4-8032-7ac350c61e6f';

function makeTask(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: TASK_ID,
    workspaceId: 'ws-1',
    title: '审查 IAM 策略与密钥管理',
    description: '',
    status: 'in_progress',
    sourceSessionId: 'ses-collab',
    sourceMessageId: null,
    creatorUserId: 'agent:pm',
    executionSessionId: null,
    assigneeAgentId: 'inst-coder',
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

describe('RunChainCard 链卡头（UX rev2 ③）', () => {
  it('头 = agent 名 · 标题；完整 taskId 不出现在正文，tooltip 保留', () => {
    render(
      <RunChainCard taskId={TASK_ID} task={makeTask()} messages={[]} status={undefined} agentName="coder" botNameByUserId={new Map()} />,
    );
    const header = screen.getByTestId('run-chain-header');
    expect(header.textContent).toContain('coder');
    expect(header.textContent).toContain('审查 IAM 策略与密钥管理');
    expect(header.textContent).not.toContain(TASK_ID);
    expect(header.title).toContain(TASK_ID);
  });

  it('agentName 为 null → 降级「未知成员」', () => {
    render(
      <RunChainCard taskId={TASK_ID} task={makeTask()} messages={[]} status={undefined} agentName={null} botNameByUserId={new Map()} />,
    );
    const header = screen.getByTestId('run-chain-header');
    expect(header.textContent).toContain('未知成员');
    expect(header.textContent).toContain('审查 IAM 策略与密钥管理');
  });

  it('簿记行缺席（task=undefined）→ 纯「未知成员」chip，tooltip 含 taskId', () => {
    render(
      <RunChainCard taskId={TASK_ID} task={undefined} messages={[]} status={undefined} agentName={null} botNameByUserId={new Map()} />,
    );
    const header = screen.getByTestId('run-chain-header');
    expect(header.textContent).toContain('未知成员');
    expect(header.textContent).not.toContain('审查');
    expect(header.title).toContain(TASK_ID);
  });
});
