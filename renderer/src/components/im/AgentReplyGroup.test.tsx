// renderer/src/components/im/AgentReplyGroup.test.tsx
//
// 回复组容器（spec 2026-11-26-autonomous-leader-continuous-reply §7.1-§7.4、§7.7）：
//   - deriveGroupRunState（§7.4 组运行态判定表：streaming / waiting / ended）
//   - AgentStreamSegments / StreamStatusRow（自 AgentStreamBubble 提出的两个展示
//     组件——第一个提交的重构冒烟）
//   - AgentReplyGroup（§7.2 外框定值逐项、§7.7 空回合、§7.4 组级状态行三态、
//     AL-R28 回执行外边距、AL-R29 之外的组内呈现、continuedBelow 断开衔接文案）
// mock 纪律：store 边界真实 zustand store（setState 种入）——同 AgentStreamBubble.test。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';
import type { StreamState, StreamSegment } from '../../stores/stream.store';
import type { ImMessage, JournalEntryView, LaneStatus, TaskRow, WorkspaceAgentMember } from '../../ipc/types';
import { groupTimelineRows } from '../../lib/reply-group';
import { deriveGroupRunState, AgentReplyGroup } from './AgentReplyGroup';
import { AgentStreamSegments, StreamStatusRow } from './AgentStreamBubble';
import { useStreamStore } from '../../stores/stream.store';
import { useSessionStore } from '../../stores/session.store';
import { useTaskStore } from '../../stores/task.store';
import { useLaneStore } from '../../stores/lane.store';
import { useAgentStore } from '../../stores/agent.store';

/** journal.list 桩（ChangesChip 挂载即懒查——AL-R30 用例的账本数据源） */
const journalListMock = vi.fn().mockResolvedValue([]);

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

/** 造 ImMessage（组内行 / 两个展示组件的 message props） */
function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-1', sender: 'agent-x', body: '', eventType: 'm.room.message',
    streamSessionId: null, parentStreamSessionId: null, segmentOf: null, segmentIndex: null,
    status: 'done', source: 'local', workspaceId: null, taskId: null, contextJson: null,
    createdAt: 0, updatedAt: 0, ...overrides,
  };
}

/** agent 回应行（noTools=true 显式声明该行无派发段流——空回合用例的声明式标注） */
const agentRow = (id: string, body: string, opts?: { noTools?: boolean }): ImMessage =>
  makeMsg({ id, body, ...(opts?.noTools ? { streamSessionId: null } : {}) });

/** 用户插话行（打断分组） */
const user = (id: string): ImMessage => makeMsg({ id, sender: 'owner', body: '用户插话' });

/** 回执行的结构化标记（与主进程 buildReceiptMeta 同一键序） */
const receiptMeta = (taskId: string): string =>
  JSON.stringify({ kind: 'receipt', taskId, round: 1, status: 'completed' });

/** 回执行（带结构化标记——分组规则里归入当前组；name = 组内回执行显示的子 agent 名） */
const receiptRow = (id: string, taskLabel: string): ImMessage =>
  makeMsg({
    id,
    sender: 'system',
    taskId: `t-${taskLabel}`,
    body: `【dispatch 回执自动送达】任务链 t-${taskLabel}（第 1 轮）已完成。`,
    contextJson: receiptMeta(`t-${taskLabel}`),
  });

/** 链簿记行（origin='dispatch'——回执行名字解析与在途判定的任务行数据源） */
function makeTask(overrides: Partial<TaskRow> & { id: string }): TaskRow {
  return {
    workspaceId: 'ws-1',
    title: '链任务标题',
    description: '',
    status: 'in_progress',
    sourceSessionId: 'ses-1',
    sourceMessageId: null,
    creatorUserId: 'u-pm',
    executionSessionId: 'ses-sub',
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

/** lane-status live 推送（在途链判定的第二数据源） */
function makeLane(overrides: Partial<LaneStatus> & { taskId: string }): LaneStatus {
  return {
    sessionId: 'ses-1',
    toolCalls: 0,
    fileChanges: 0,
    phase: 'active',
    updatedAt: 0,
    ...overrides,
  };
}

/** workspace agent 成员（回执行名的成员表兜底来源） */
function makeMember(overrides: Partial<WorkspaceAgentMember> & { instanceId: string }): WorkspaceAgentMember {
  return {
    workspaceId: 'ws-1',
    agentDefinitionId: 'def-1',
    agentUserId: '@member:server',
    agentName: '成员',
    iconEmoji: '',
    hasApiKeyOverride: false,
    lastRunning: false,
    createdAt: '',
    ...overrides,
  };
}

/** 周期锚点行（open 周期——seedOpenCycleInFlight 的游标行） */
const anchorRow = (id: string, taskIds: string[], status: 'open' | 'closed' = 'open'): ImMessage =>
  makeMsg({
    id,
    sender: 'system',
    eventType: 'cycle_anchor',
    body: JSON.stringify({ cycleNo: 1, taskIds, status }),
  });

/** 回执唤醒回合的 roll 行（末行已断开的判定数据源） */
const rollRow = (id: string, baseSsi: string): ImMessage =>
  makeMsg({ id, streamSessionId: `${baseSsi}#roll1`, status: 'streaming' });

/** 种子：未闭合周期 + 在途链（种子方式同 AgentStreamBubble.test 的承接块用例） */
function seedOpenCycleInFlight(taskIds: string[]): void {
  useSessionStore.setState({
    messagesBySession: new Map([['ses-1', [anchorRow('an-1', taskIds)]]]),
  });
  useTaskStore.setState({ tasks: taskIds.map((id) => makeTask({ id, status: 'in_progress' })) });
  useLaneStore.setState({
    laneStatusByTask: new Map(taskIds.map((id) => [id, makeLane({ taskId: id, phase: 'active' })])),
  });
}

/** 以「架构助手」为名渲染一个组（任务书 helper 约定） */
function renderGroup(rows: ImMessage[], continuedBelow = false): RenderResult {
  return render(
    <AgentReplyGroup sender="agent-x" senderName="架构助手" messages={rows} continuedBelow={continuedBelow} />,
  );
}

/** 渲染 groupTimelineRows 的条目序列：组条目走 AgentReplyGroup，独立行走文本桩 */
function renderItems(items: ReturnType<typeof groupTimelineRows>): RenderResult {
  return render(
    <>
      {items.map((item) =>
        item.kind === 'group' ? (
          <AgentReplyGroup
            key={`grp-${item.messages[0]!.id}`}
            sender={item.sender}
            senderName="架构助手"
            messages={item.messages}
            continuedBelow={false}
          />
        ) : (
          <div key={item.message.id} data-testid="standalone-row">
            {item.message.body}
          </div>
        ),
      )}
    </>,
  );
}

beforeEach(() => {
  useStreamStore.setState({ streams: new Map() });
  useSessionStore.setState({ messagesBySession: new Map(), activeSessionId: 'ses-1' });
  useTaskStore.setState({ tasks: [] });
  useLaneStore.setState({ laneStatusByTask: new Map() });
  useAgentStore.setState({ members: [] });
  journalListMock.mockReset().mockResolvedValue([]);
  // ChangesChip 挂载即懒查 journal（ipc 链路 → window.api.journal.list）
  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    journal: { list: journalListMock },
  };
});

afterEach(() => {
  delete (globalThis as unknown as { window: { api?: unknown } }).window.api;
});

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
  it('thinking / text 段按 DOM 顺序渲染，todos 内联在场', () => {
    const message = makeMsg({ id: 'm-seg' });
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
  it('done → 「已结束」徽章；labelOverride 覆盖为断开衔接文案（Hourglass + 中性 tone）', () => {
    const message = makeMsg({ id: 'm-status', streamSessionId: 'ss-1' });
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

describe('AgentReplyGroup — 外框与组内呈现（§7.2 / §7.1 / AL-R28）', () => {
  it('外框定值、单次头部、单份动作簇', () => {
    useTaskStore.setState({ tasks: [makeTask({ id: 't-coder-fix' })] });
    useAgentStore.setState({ members: [makeMember({ instanceId: 'inst-coder', agentName: 'coder-fix' })] });
    const { container, getAllByText } = renderGroup([
      agentRow('a1', '第一段'), receiptRow('r1', 'coder-fix'), agentRow('a2', '第二段'),
    ]);
    const box = container.querySelector('[data-testid="reply-group-box"]');
    expect(box).toHaveClass('border-subtle', 'rounded-lg', 'bg-surface-2', 'px-3', 'py-2');
    expect(getAllByText('架构助手')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="bubble-toolbar"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="reply-group-separator"]')).toBeNull(); // 框内不画分隔线
  });

  it('回执行按原序夹在两段之间', () => {
    useTaskStore.setState({ tasks: [makeTask({ id: 't-coder-fix' })] });
    useAgentStore.setState({ members: [makeMember({ instanceId: 'inst-coder', agentName: 'coder-fix' })] });
    const { container } = renderGroup([
      agentRow('a1', '第一段'), receiptRow('r1', 'coder-fix'), agentRow('a2', '第二段'),
    ]);
    const text = container.querySelector('[data-testid="reply-group-box"]')!.textContent!;
    expect(text.indexOf('第一段')).toBeLessThan(text.indexOf('coder-fix'));
    expect(text.indexOf('coder-fix')).toBeLessThan(text.indexOf('第二段'));
    expect(text).toContain('已返回');
  });

  it('回执行外边距：上 12px 下 8px（AL-R28——容器落实，锚点容器带边距类）', () => {
    useTaskStore.setState({ tasks: [makeTask({ id: 't-coder-fix' })] });
    useAgentStore.setState({ members: [makeMember({ instanceId: 'inst-coder', agentName: 'coder-fix' })] });
    const { container } = renderGroup([
      agentRow('a1', '第一段'), receiptRow('r1', 'coder-fix'), agentRow('a2', '第二段'),
    ]);
    const receiptWrap = container.querySelector('#msg-r1');
    expect(receiptWrap).not.toBeNull();
    expect(receiptWrap!.className).toContain('mt-3');
    expect(receiptWrap!.className).toContain('mb-2');
  });

  it('回执行名解析：成员表缺失回落「未知成员」（fallbackCarrySegment 同款取法）', () => {
    useTaskStore.setState({ tasks: [makeTask({ id: 't-coder-fix' })] });
    const { container } = renderGroup([agentRow('a1', '正文'), receiptRow('r1', 'coder-fix')]);
    expect(container.querySelector('[data-testid="reply-group-box"]')!.textContent).toContain('未知成员');
  });

  it('锚点逐行保留：组内每行都有 msg-<id> 锚点（§7.9 定位）', () => {
    useTaskStore.setState({ tasks: [makeTask({ id: 't-coder-fix' })] });
    useAgentStore.setState({ members: [makeMember({ instanceId: 'inst-coder', agentName: 'coder-fix' })] });
    renderGroup([agentRow('a1', '第一段'), receiptRow('r1', 'coder-fix'), agentRow('a2', '第二段')]);
    expect(document.getElementById('msg-a1')).not.toBeNull();
    expect(document.getElementById('msg-r1')).not.toBeNull();
    expect(document.getElementById('msg-a2')).not.toBeNull();
  });

  it('用户消息断开外框', () => {
    const items = groupTimelineRows([agentRow('a1', '第一段'), user('u1'), agentRow('a2', '第二段')]);
    expect(items.map((i) => i.kind)).toEqual(['group', 'row', 'group']);
    const { getAllByText } = renderItems(items);
    expect(getAllByText('架构助手')).toHaveLength(2);
  });

  it('continuedBelow 且末行已断开 → 状态行用断开衔接文案（§7.4 既有文案）', () => {
    // roll 行在场 → collectRolledStreamIds 命中末行 ssi（末行「已断开」）
    const oldRow = makeMsg({ id: 'm-old', streamSessionId: 'pm-1', body: '被断开的那段' });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [oldRow, rollRow('m-roll', 'pm-1')]]]),
    });
    const { getByTestId } = renderGroup([oldRow], true);
    expect(getByTestId('reply-group-status')).toHaveTextContent('已收到你的补充，回应见下方');
  });

  it('continuedBelow 但末行未断开（无 roll 行）→ 状态行不用断开衔接文案', () => {
    const { getByTestId } = renderGroup([agentRow('a1', '正文')], true);
    expect(getByTestId('reply-group-status').textContent).not.toContain('已收到你的补充');
  });
});

describe('AgentReplyGroup — 组级状态行三态（§7.4）', () => {
  it('等待态：显示在途子 agent 数', () => {
    seedOpenCycleInFlight(['t-1', 't-2']); // 周期未闭合、两条链在途
    const { getByTestId } = renderGroup([agentRow('a1', '先做着')]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('等待 2 个子 agent 返回');
    expect(getByTestId('reply-group-status')).toHaveTextContent('结果到了主 agent 会自动接着回复');
  });

  it('结束态：沿用「已结束」（末行流终态）', () => {
    const message = makeMsg({ id: 'm-1', body: '正文' });
    useStreamStore.setState({
      streams: new Map([[message.id, makeStream({ messageId: message.id, status: 'done', text: '正文' })]]),
    });
    const { getByTestId } = renderGroup([message]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('已结束');
  });

  it('输出中：沿用「处理中」流式文案', () => {
    const message = makeMsg({ id: 'm-2', body: '' });
    useStreamStore.setState({
      streams: new Map([[message.id, makeStream({ messageId: message.id, status: 'streaming', text: '正在写' })]]),
    });
    const { getByTestId } = renderGroup([message]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('处理中');
  });
});

describe('AgentReplyGroup — 空回合与空组（§7.7）', () => {
  it('空回合行不渲染占位', () => {
    const { container } = renderGroup([agentRow('a2', '', { noTools: true })]);
    expect(container.querySelector('[data-testid="reply-group-box"]')).toBeNull();
  });

  it('整组只有空行 → 整组不渲染（无外框、无头像名字行）', () => {
    const { container } = renderGroup([agentRow('a1', '', { noTools: true }), agentRow('a2', ' ')]);
    expect(container.querySelector('[data-testid="reply-group-box"]')).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('混合组：空行不渲染占位、有正文行照常（组不为空行付外框内容）', () => {
    const { container, getByText } = renderGroup([agentRow('a1', '', { noTools: true }), agentRow('a2', '实在的话')]);
    expect(container.querySelector('[data-testid="reply-group-box"]')).not.toBeNull();
    expect(getByText('实在的话')).toBeInTheDocument();
    expect(container.textContent).not.toContain('undefined');
  });
});

describe('AgentReplyGroup — 变更 chip 与撤回入口（AL-R30）', () => {
  /** 完整 JournalEntryView 形状（同 AgentStreamBubble.test 的账本条目，仅保最少字段差异） */
  function makeJournalEntry(): JournalEntryView {
    return {
      id: 'je-1',
      workspaceId: 'ws-1',
      taskId: null,
      sessionId: 'ses-1',
      streamSessionId: 'ss-1',
      toolName: 'write_file',
      path: 'src/app.ts',
      op: 'modify',
      beforeHash: 'h-before',
      afterHash: 'h-after',
      oldPath: null,
      createdAt: 1757000001000,
      beforeText: 'old',
      afterText: 'new',
    };
  }

  /** 有富内容的终态行（走 AgentStreamSegments 分支——chip 的挂载语境，条件与气泡同源） */
  function richRow(id: string, ssi: string, status: 'done' | 'streaming' | 'aborted', text: string): ImMessage {
    const row = makeMsg({ id, body: '', streamSessionId: ssi, workspaceId: 'ws-1' });
    useStreamStore.setState({
      streams: new Map([
        ...Array.from(useStreamStore.getState().streams.entries()),
        [
          id,
          makeStream({ messageId: id, status, text, toolCalls: [{ callId: 'c1', toolName: 'read_file', args: {}, result: 'ok', success: true }] }),
        ],
      ]),
    });
    return row;
  }

  it('第一段有变更、第二段没有 → chip 恰一次，位置在第一段之后、第二段正文之前（AL-R30 内联）', async () => {
    journalListMock.mockResolvedValue([makeJournalEntry()]);
    const first = richRow('m-1', 'ss-1', 'done', '第一段正文');
    const second = makeMsg({ id: 'm-2', body: '第二段正文' });
    const { container } = renderGroup([first, second]);
    const chips = await screen.findAllByRole('button', { name: /1 处变更/ });
    expect(chips).toHaveLength(1);
    // 位置：chip 在第一段正文之后、第二段正文之前（行级内联，不是框底汇总）
    const box = container.querySelector('[data-testid="reply-group-box"]')!;
    expect(box.contains(chips[0]!)).toBe(true);
    const firstText = screen.getByText('第一段正文');
    const secondText = screen.getByText('第二段正文');
    expect(firstText.compareDocumentPosition(chips[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(chips[0]!.compareDocumentPosition(secondText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('各段都没有变更 → 没有 chip（空账不渲染）', async () => {
    journalListMock.mockResolvedValue([]);
    const first = richRow('m-1', 'ss-1', 'done', '第一段正文');
    const second = makeMsg({ id: 'm-2', body: '第二段正文' });
    renderGroup([first, second]);
    await waitFor(() => expect(journalListMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: /处变更/ })).not.toBeInTheDocument();
  });

  it('输出中的行、aborted 的行不渲染 chip（条件与气泡一致：不在输出中且非 aborted）', async () => {
    journalListMock.mockResolvedValue([makeJournalEntry()]);
    const streaming = richRow('m-s', 'ss-s', 'streaming', '正在输出');
    const aborted = richRow('m-a', 'ss-a', 'aborted', '被中断');
    renderGroup([streaming, aborted]);
    await new Promise((r) => setTimeout(r, 0));
    expect(journalListMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /处变更/ })).not.toBeInTheDocument();
  });

  it('组是会话最新内容（末行是会话最后一条消息）→ 撤回入口照常渲染（TurnUndoButton 在新结构下保留）', () => {
    const last = makeMsg({ id: 'm-last', body: '最后一段', workspaceId: 'ws-1' });
    useSessionStore.setState({
      activeSessionId: 'ses-1',
      messagesBySession: new Map([['ses-1', [makeMsg({ id: 'm-0', body: '前一段' }), last]]]),
    });
    const { getByTestId } = renderGroup([makeMsg({ id: 'm-0', body: '前一段' }), last]);
    expect(getByTestId('turn-undo-button')).toBeInTheDocument();
  });

  it('组的末行不是会话最后一条消息 → 撤回入口不渲染（isLastOfSession 门控照旧）', () => {
    const last = makeMsg({ id: 'm-notlast', body: '不是最新', workspaceId: 'ws-1' });
    useSessionStore.setState({
      activeSessionId: 'ses-1',
      messagesBySession: new Map([['ses-1', [last, makeMsg({ id: 'm-newer', sender: 'owner', body: '更新的用户消息' })]]]),
    });
    const { queryByTestId } = renderGroup([last]);
    expect(queryByTestId('turn-undo-button')).not.toBeInTheDocument();
  });
});
