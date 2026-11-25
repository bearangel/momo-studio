// renderer/src/components/im/RunChainCard.test.tsx
//
// UX rev2 ③：链卡头契约——agent 名 · 标题（UUID 从头部退役，tooltip 保留
// 完整 taskId 供排查）；agentName 缺失 / 簿记行缺席的降级形态。
// Task 4（P3-R2）：展开态**全受控**——expanded/onToggle 由 RunPanel 单一持有，
// 组件内部无 useState；头行与 chevron 双入口都只发 onToggle（不自切换）。
// MessageBubble 桩化（展开体另有 RunPanel 套件锁）。
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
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

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-collab',
    sender: 'agent-sub',
    body: '',
    eventType: 'm.room.message',
    streamSessionId: null,
    parentStreamSessionId: null,
    segmentOf: null,
    segmentIndex: null,
    status: 'done',
    source: 'local',
    workspaceId: null,
    taskId: TASK_ID,
    contextJson: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

/** 受控壳：expanded/onToggle 由调用方持有（生产由 RunPanel expandedChains 持有） */
function renderCard(overrides: { expanded?: boolean; messages?: ImMessage[] } = {}) {
  const onToggle = vi.fn();
  const view = render(
    <RunChainCard
      taskId={TASK_ID}
      task={makeTask()}
      messages={overrides.messages ?? []}
      status={undefined}
      agentName="coder"
      botNameByUserId={new Map()}
      expanded={overrides.expanded ?? false}
      onToggle={onToggle}
    />,
  );
  return { ...view, onToggle };
}

describe('RunChainCard 链卡头（UX rev2 ③）', () => {
  it('头 = agent 名 · 标题；完整 taskId 不出现在正文，tooltip 保留', () => {
    renderCard();
    const header = screen.getByTestId('run-chain-header');
    expect(header.textContent).toContain('coder');
    expect(header.textContent).toContain('审查 IAM 策略与密钥管理');
    expect(header.textContent).not.toContain(TASK_ID);
    expect(header.title).toContain(TASK_ID);
  });

  it('agentName 为 null → 降级「未知成员」', () => {
    render(
      <RunChainCard
        taskId={TASK_ID}
        task={makeTask()}
        messages={[]}
        status={undefined}
        agentName={null}
        botNameByUserId={new Map()}
        expanded={false}
        onToggle={() => {}}
      />,
    );
    const header = screen.getByTestId('run-chain-header');
    expect(header.textContent).toContain('未知成员');
    expect(header.textContent).toContain('审查 IAM 策略与密钥管理');
  });

  it('簿记行缺席（task=undefined）→ 纯「未知成员」chip，tooltip 含 taskId', () => {
    render(
      <RunChainCard
        taskId={TASK_ID}
        task={undefined}
        messages={[]}
        status={undefined}
        agentName={null}
        botNameByUserId={new Map()}
        expanded={false}
        onToggle={() => {}}
      />,
    );
    const header = screen.getByTestId('run-chain-header');
    expect(header.textContent).toContain('未知成员');
    expect(header.textContent).not.toContain('审查');
    expect(header.title).toContain(TASK_ID);
  });
});

describe('RunChainCard 受控展开（Task 4 / P3-R2：内部 useState 删除）', () => {
  const messages = [
    makeMsg({ id: 'sub-1', body: '子 agent 中间产出' }),
    makeMsg({ id: 'sub-2', body: '正在写测试' }),
  ];

  it('expanded=false → 无展开体，保留最新事件一行（收拢形态）', () => {
    renderCard({ expanded: false, messages });
    expect(screen.queryByTestId('run-chain-body')).not.toBeInTheDocument();
    expect(screen.getByTestId('run-chain-latest').textContent).toContain('正在写测试');
    expect(screen.getByTestId('run-chain-toggle')).toHaveAttribute('aria-expanded', 'false');
  });

  it('expanded=true → 展开体平铺过程事件，最新事件一行退场（props 驱动）', () => {
    renderCard({ expanded: true, messages });
    const body = screen.getByTestId('run-chain-body');
    expect(body.textContent).toContain('子 agent 中间产出');
    expect(body.textContent).toContain('正在写测试');
    expect(screen.queryByTestId('run-chain-latest')).not.toBeInTheDocument();
    expect(screen.getByTestId('run-chain-toggle')).toHaveAttribute('aria-expanded', 'true');
  });

  it('头行点击只发 onToggle（不自切换——expanded 恒由外部持有）', () => {
    const { onToggle } = renderCard({ expanded: false, messages });
    fireEvent.click(screen.getByTestId('run-chain-header'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    // 未受控改写：外部未更新 expanded → 展开体仍不在（内部无 state 自开）
    expect(screen.queryByTestId('run-chain-body')).not.toBeInTheDocument();
  });

  it('chevron 按钮点击只发一次 onToggle（stopPropagation 不与头行双触发）', () => {
    const { onToggle } = renderCard({ expanded: false, messages });
    fireEvent.click(screen.getByTestId('run-chain-toggle'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('run-chain-body')).not.toBeInTheDocument();
  });

  it('props 驱动切换：外部把 expanded 翻成 true → 展开体出现（同一实例）', () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <RunChainCard
        taskId={TASK_ID}
        task={makeTask()}
        messages={messages}
        status={undefined}
        agentName="coder"
        botNameByUserId={new Map()}
        expanded={false}
        onToggle={onToggle}
      />,
    );
    expect(screen.queryByTestId('run-chain-body')).not.toBeInTheDocument();
    rerender(
      <RunChainCard
        taskId={TASK_ID}
        task={makeTask()}
        messages={messages}
        status={undefined}
        agentName="coder"
        botNameByUserId={new Map()}
        expanded
        onToggle={onToggle}
      />,
    );
    expect(screen.getByTestId('run-chain-body')).toBeInTheDocument();
  });
});
