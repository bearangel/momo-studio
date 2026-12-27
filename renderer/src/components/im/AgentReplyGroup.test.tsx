// renderer/src/components/im/AgentReplyGroup.test.tsx
//
// 回复组组级逻辑 + 行级渲染（spec 2026-11-26-autonomous-leader-continuous-reply
// §7.1-§7.4、§7.7；时间线虚拟化 2026-12-13 §2.1 行级展平）：
//   - deriveGroupRunState（§7.4 组运行态判定表：streaming / waiting / ended）
//   - AgentStreamSegments / StreamStatusRow（自 AgentStreamBubble 提出的两个展示
//     组件——第一个提交的重构冒烟）
//   - AgentReplyRow（行级渲染重组后的组行：§7.2 外框定值按行位拆分的等价物、
//     §7.7 空回合与空组抑制、§7.4 组级状态行三态随末行、AL-R28 回执行外边距、
//     AL-R29 之外的组内呈现、continuedBelow 断开衔接文案）
// mock 纪律：store 边界真实 zustand store（setState 种入）——同 AgentStreamBubble.test。
// MarkdownBody 计数包装（I3 探针）：透传真实组件只计数，渲染行为零改变——
// 组内已结束行的正文重解析次数由此观测（memo 生效 → 流式增量批次不再计数）。
const { mdBodyCalls } = vi.hoisted(() => ({ mdBodyCalls: [] as string[] }));
vi.mock('./MarkdownBody', async () => {
  const actual = await vi.importActual<typeof import('./MarkdownBody')>('./MarkdownBody');
  const Counting = (props: ComponentProps<typeof actual.MarkdownBody>) => {
    mdBodyCalls.push(typeof props.children === 'string' ? props.children : '');
    return <actual.MarkdownBody {...props} />;
  };
  return { MarkdownBody: Counting };
});
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';
import type { ComponentProps } from 'react';
import type { StreamState, StreamSegment } from '../../stores/stream.store';
import type { ImMessage, JournalEntryView, LaneStatus, MessageEventRow, TaskRow, WorkspaceAgentMember } from '../../ipc/types';
import { groupTimelineRows } from '../../lib/reply-group';
import { flattenTimeline } from '../../lib/timeline-items';
import { aggregateEvents } from '../../lib/stream-aggregator';
import { deriveGroupRunState } from './AgentReplyGroup';
import { AgentReplyRow } from './AgentReplyRow';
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
    createdAt: 0, updatedAt: 0, rowId: 1, ...overrides,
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

/** 以「架构助手」为名渲染一个组的行级序列（任务书 helper 约定——行级重组后
 *  组不再是整块组件，按 MessageList 的 flat 序渲染组内各行；continuedBelow
 *  只对末行传值，与 MessageList 的传法一致） */
function renderGroup(rows: ImMessage[], continuedBelow = false): RenderResult {
  const flatRows = flattenTimeline([{ kind: 'group', sender: 'agent-x', messages: rows }]);
  return render(
    <>
      {flatRows.map((row) => (
        <AgentReplyRow
          key={row.message.id}
          row={row}
          senderName="架构助手"
          continuedBelow={
            row.group !== null && row.group.index === row.group.total - 1 ? continuedBelow : false
          }
        />
      ))}
    </>,
  );
}

/** 渲染 groupTimelineRows 的条目序列（行级展平后）：组行经 AgentReplyRow，
 *  独立行走文本桩 */
function renderItems(items: ReturnType<typeof groupTimelineRows>): RenderResult {
  const flatRows = flattenTimeline(items);
  return render(
    <>
      {flatRows.map((row) =>
        row.group !== null ? (
          <AgentReplyRow
            key={row.message.id}
            row={row}
            senderName="架构助手"
            continuedBelow={false}
          />
        ) : (
          <div key={row.message.id} data-testid="standalone-row">
            {row.message.body}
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
  mdBodyCalls.length = 0;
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
  it('外框定值（行级拆分的等价物）、单次头部、单份动作簇', () => {
    useTaskStore.setState({ tasks: [makeTask({ id: 't-coder-fix' })] });
    useAgentStore.setState({ members: [makeMember({ instanceId: 'inst-coder', agentName: 'coder-fix' })] });
    const { container, getAllByText } = renderGroup([
      agentRow('a1', '第一段'), receiptRow('r1', 'coder-fix'), agentRow('a2', '第二段'),
    ]);
    // 行级拆分后的外框等价物：首行框顶片段（border-subtle / 顶部圆角 / surface-2 底 /
    // px-3 左右 + pt-2 上内边距——改前整框 py-2 的上半）
    const box = container.querySelector('[data-testid="reply-group-box"]');
    expect(box).toHaveClass('border-subtle', 'rounded-t-lg', 'bg-surface-2', 'px-3', 'pt-2');
    // 末行框底片段（底部圆角 + pb-2 下内边距——改前整框 py-2 的下半）
    const lastRow = container.querySelector('[data-group-last]');
    expect(lastRow).not.toBeNull();
    const boxBottom = lastRow!.querySelector('.rounded-b-lg');
    expect(boxBottom).not.toBeNull();
    expect(boxBottom!).toHaveClass('border-subtle', 'rounded-b-lg', 'bg-surface-2', 'px-3', 'pb-2');
    // 行容器 + 组边界锚：3 行、首行 data-group-first、末行 data-group-last、中间行两者皆无
    const rowEls = container.querySelectorAll('[data-ml-row]');
    expect(rowEls).toHaveLength(3);
    expect(rowEls[0]!.hasAttribute('data-group-first')).toBe(true);
    expect(rowEls[0]!.hasAttribute('data-group-last')).toBe(false);
    expect(rowEls[1]!.hasAttribute('data-group-first')).toBe(false);
    expect(rowEls[1]!.hasAttribute('data-group-last')).toBe(false);
    expect(rowEls[2]!.hasAttribute('data-group-first')).toBe(false);
    expect(rowEls[2]!.hasAttribute('data-group-last')).toBe(true);
    // 状态行随末行（组级状态行在末行容器内）
    expect(rowEls[2]!.contains(container.querySelector('[data-testid="reply-group-status"]')!)).toBe(true);
    expect(getAllByText('架构助手')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="bubble-toolbar"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="reply-group-separator"]')).toBeNull(); // 框内不画分隔线
  });

  it('单行组：完整外框（首=末行同容器带双边界锚），与改前单行组视觉等价', () => {
    const message = makeMsg({ id: 'm-solo', body: '单行正文' });
    const { container } = renderGroup([message]);
    // 单行组不拆框：整框类名与改前逐字一致（border / rounded-lg / py-2）
    const box = container.querySelector('[data-testid="reply-group-box"]');
    expect(box).toHaveClass('border-subtle', 'rounded-lg', 'bg-surface-2', 'px-3', 'py-2');
    // 唯一行容器同时是首行与末行（双边界锚），状态行随行
    const rowEl = container.querySelector('[data-ml-row]');
    expect(rowEl).not.toBeNull();
    expect(rowEl!.hasAttribute('data-group-first')).toBe(true);
    expect(rowEl!.hasAttribute('data-group-last')).toBe(true);
    expect(rowEl!.contains(container.querySelector('[data-testid="reply-group-status"]')!)).toBe(true);
    expect(document.getElementById('msg-m-solo')).toBe(rowEl);
  });

  it('回执行按原序夹在两段之间', () => {
    useTaskStore.setState({ tasks: [makeTask({ id: 't-coder-fix' })] });
    useAgentStore.setState({ members: [makeMember({ instanceId: 'inst-coder', agentName: 'coder-fix' })] });
    const { container } = renderGroup([
      agentRow('a1', '第一段'), receiptRow('r1', 'coder-fix'), agentRow('a2', '第二段'),
    ]);
    // 行级渲染后组框拆为片段：保原序断言移到行容器序（flat 序 = 原组内序）
    const text = container.textContent!;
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
    // 行级化后 msg-<id> 锚点在行容器上——边距容器是行容器内的回执行包装
    const receiptWrap = container.querySelector('#msg-r1 .mt-3.mb-2');
    expect(receiptWrap).not.toBeNull();
    expect(receiptWrap!.className).toContain('mt-3');
    expect(receiptWrap!.className).toContain('mb-2');
  });

  it('回执行名解析：成员表缺失回落「未知成员」（fallbackCarrySegment 同款取法）', () => {
    useTaskStore.setState({ tasks: [makeTask({ id: 't-coder-fix' })] });
    const { container } = renderGroup([agentRow('a1', '正文'), receiptRow('r1', 'coder-fix')]);
    expect(container.textContent).toContain('未知成员');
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
    expect(container.querySelectorAll('[data-ml-row]')).toHaveLength(0);
  });

  it('整组只有空行 → 整组不渲染（无外框、无头像名字行；组行全部不渲染）', () => {
    const { container } = renderGroup([agentRow('a1', '', { noTools: true }), agentRow('a2', ' ')]);
    expect(container.querySelector('[data-testid="reply-group-box"]')).toBeNull();
    expect(container.textContent).toBe('');
    expect(container.querySelectorAll('[data-ml-row]')).toHaveLength(0);
  });

  it('混合组：空行不渲染占位、有正文行照常（组不为空行付外框内容）', () => {
    const { container, getByText } = renderGroup([agentRow('a1', '', { noTools: true }), agentRow('a2', '实在的话')]);
    expect(container.querySelector('[data-testid="reply-group-box"]')).not.toBeNull();
    expect(getByText('实在的话')).toBeInTheDocument();
    expect(container.textContent).not.toContain('undefined');
    // 首行（空行位）承载组头照常渲染——组非全空；两行容器都在
    expect(container.querySelectorAll('[data-ml-row]')).toHaveLength(2);
  });

  it('混合组中间空行零 DOM（不占行容器、无锚点——与改前 GroupAgentRow 返回 null 等价）', () => {
    const { container } = renderGroup([
      agentRow('a1', '开段'), agentRow('a2', '', { noTools: true }), agentRow('a3', '收段'),
    ]);
    expect(container.querySelectorAll('[data-ml-row]')).toHaveLength(2);
    expect(document.getElementById('msg-a2')).toBeNull();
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

  /** 有富内容的终态行（走 AgentStreamSegments 分支——chip 的挂载语境，条件与气泡同源）；
   *  source 覆盖（默认 local）供镜像行用例构造 source='hub' 的行 */
  function richRow(id: string, ssi: string, status: 'done' | 'streaming' | 'aborted', text: string, source: ImMessage['source'] = 'local'): ImMessage {
    const row = makeMsg({ id, body: '', streamSessionId: ssi, workspaceId: 'ws-1', source });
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

  it('镜像行（source=hub）终态 → 不渲染 chip、journal.list 零调用（镜像行恒空账，省一次懒查；任务 12）', async () => {
    journalListMock.mockResolvedValue([makeJournalEntry()]);
    const mirror = richRow('m-hub', 'ss-hub', 'done', '镜像正文', 'hub');
    renderGroup([mirror]);
    // 让微任务队列走完——若挂载了 chip，懒查会在这窗口里发出
    await waitFor(() => expect(screen.getByText('镜像正文')).toBeInTheDocument());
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

describe('AgentReplyGroup — 修复环第 1 轮（C1 / I1 / I3 / I4）', () => {
  /** 工具调用一条（流富内容的低成本构造） */
  const oneTool = { callId: 'c1', toolName: 'read_file', args: {}, result: 'ok', success: true };

  /**
   * C1 主场景种子（设计附录 A 第 2 步）：open 周期（t-1/t-2）+ 主 agent 行
   * （派发段两段、终态 done——派出后收工）+ 两条子消息行（taskId 反查命中）
   * + 两链在途。夹具必须真的构造出出问题的路径：派发段在场（否则组内派发
   * 段命中不了当前周期的链）、子消息行在场（否则 taskId 反查 miss，派发段
   * 命中判定同样失效）。
   */
  function seedDispatchedAndWait(): ImMessage {
    const pmRow = makeMsg({ id: 'm-pm', streamSessionId: 'pm-1', body: '派出后收工' });
    const child1 = makeMsg({
      id: 'm-c1', sender: '@sub:server', streamSessionId: 'ss-1',
      parentStreamSessionId: 'pm-1', taskId: 't-1',
    });
    const child2 = makeMsg({
      id: 'm-c2', sender: '@sub:server', streamSessionId: 'ss-2',
      parentStreamSessionId: 'pm-1', taskId: 't-2',
    });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [anchorRow('an-1', ['t-1', 't-2']), pmRow, child1, child2]]]),
    });
    useStreamStore.setState({
      streams: new Map([
        [
          pmRow.id,
          makeStream({
            messageId: pmRow.id,
            status: 'done',
            text: '两个子 agent 还在跑，我收工等结果。',
            dispatches: [
              // 段状态取生产值 'dispatched'（派发不等待——派出确认即非终态）；
              // 组内在途判定走链口径（任务行在场），段状态不参与
              { callId: 'd1', toolName: 'dispatch:研究员', subStreamSessionId: 'ss-1', subAgentName: '研究员', task: '', status: 'dispatched' },
              { callId: 'd2', toolName: 'dispatch:码农', subStreamSessionId: 'ss-2', subAgentName: '码农', task: '', status: 'dispatched' },
            ],
          }),
        ],
      ]),
    });
    useTaskStore.setState({
      tasks: [makeTask({ id: 't-1', status: 'in_progress' }), makeTask({ id: 't-2', status: 'in_progress' })],
    });
    useLaneStore.setState({
      laneStatusByTask: new Map([
        ['t-1', makeLane({ taskId: 't-1', phase: 'active' })],
        ['t-2', makeLane({ taskId: 't-2', phase: 'active' })],
      ]),
    });
    return pmRow;
  }

  it('等待态计数含本组派出的链：派发段在场 + 子消息行在场 + 两链在途 → 等待 2（C1）', () => {
    const pmRow = seedDispatchedAndWait();
    const { getByTestId } = renderGroup([pmRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('等待 2 个子 agent 返回');
    expect(getByTestId('reply-group-status').textContent).not.toContain('已结束');
  });

  it('链收口后等待态退场：两链终态 → 已结束（C1 的对照）', () => {
    const pmRow = seedDispatchedAndWait();
    useTaskStore.setState({
      tasks: [makeTask({ id: 't-1', status: 'completed' }), makeTask({ id: 't-2', status: 'completed' })],
    });
    useLaneStore.setState({
      laneStatusByTask: new Map([
        ['t-1', makeLane({ taskId: 't-1', phase: 'terminal' })],
        ['t-2', makeLane({ taskId: 't-2', phase: 'terminal' })],
      ]),
    });
    const { getByTestId } = renderGroup([pmRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('已结束');
    expect(getByTestId('reply-group-status').textContent).not.toContain('等待');
  });

  it('非末行的失败回合：错误框在该行内可见（I1）', () => {
    const failedRow = makeMsg({ id: 'm-f', streamSessionId: 'ss-f' });
    useStreamStore.setState({
      streams: new Map([
        [failedRow.id, makeStream({ messageId: failedRow.id, status: 'failed', error: '派发后回合失败：模型服务不可用', toolCalls: [oneTool] })],
      ]),
    });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-r1' })] });
    useAgentStore.setState({ members: [makeMember({ instanceId: 'inst-coder', agentName: 'coder-fix' })] });
    const okRow = makeMsg({ id: 'm-ok', body: '后续完成' });
    const { container } = renderGroup([failedRow, receiptRow('r1', 'coder-fix'), okRow]);
    // 错误文案在该行的锚点容器内（行级挂载——非末行），而不是组级状态行
    const wrap = document.getElementById('msg-m-f');
    expect(wrap).not.toBeNull();
    expect(wrap!.textContent).toContain('派发后回合失败：模型服务不可用');
    expect(container.querySelector('[data-testid="reply-group-status"]')!.textContent).not.toContain(
      '派发后回合失败：模型服务不可用',
    );
  });

  it('末行失败且周期内有在途链：错误框与「出错」优先于等待态（I1）', () => {
    const pmRow = makeMsg({ id: 'm-pm2', streamSessionId: 'pm-2' });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [anchorRow('an-1', ['t-1']), pmRow]]]),
    });
    useStreamStore.setState({
      streams: new Map([
        [pmRow.id, makeStream({ messageId: pmRow.id, status: 'failed', error: '派发后回合失败', toolCalls: [oneTool] })],
      ]),
    });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-1', status: 'in_progress' })] });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-1', makeLane({ taskId: 't-1', phase: 'active' })]]),
    });
    const { getByTestId } = renderGroup([pmRow]);
    const status = getByTestId('reply-group-status');
    expect(status).toHaveTextContent('出错');
    expect(status).toHaveTextContent('派发后回合失败');
    expect(status.textContent).not.toContain('等待');
  });

  it('末行待续期且周期内有在途链：续期卡不被等待态压掉（I1）', () => {
    const pmRow = makeMsg({ id: 'm-pm3', streamSessionId: 'pm-3' });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [anchorRow('an-1', ['t-1']), pmRow]]]),
    });
    useStreamStore.setState({
      streams: new Map([
        [pmRow.id, makeStream({ messageId: pmRow.id, status: 'awaiting_renewal', toolCalls: [oneTool] })],
      ]),
    });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-1', status: 'in_progress' })] });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-1', makeLane({ taskId: 't-1', phase: 'active' })]]),
    });
    const { getByTestId } = renderGroup([pmRow]);
    expect(getByTestId('reply-group-status').textContent).not.toContain('等待');
    expect(getByTestId('reply-group-status')).toHaveTextContent('待续期');
    // 续期卡入口在场（用户能继续任务的入口——任何时候不被等待态压掉）
    expect(screen.getByRole('button', { name: '继续任务' })).toBeInTheDocument();
  });

  it('流式增量到来时，已结束行的正文不再重解析（I3：行组件 memo）', () => {
    const DONE_TEXT = '已结束行的唯一正文';
    const doneRow = makeMsg({ id: 'm-done', streamSessionId: 'ss-done' });
    const streamingRow = makeMsg({ id: 'm-live', streamSessionId: 'ss-live' });
    useStreamStore.setState({
      streams: new Map([
        [doneRow.id, makeStream({ messageId: doneRow.id, status: 'done', text: DONE_TEXT, toolCalls: [oneTool] })],
        [streamingRow.id, makeStream({ messageId: streamingRow.id, status: 'streaming', thinking: '' })],
      ]),
    });
    renderGroup([doneRow, streamingRow]);
    const doneCallsOf = (): number => mdBodyCalls.filter((c) => c.includes(DONE_TEXT)).length;
    expect(doneCallsOf()).toBe(1);
    // 流式行的 thinking 增量批次 ×5：组重渲染，但已结束行（memo）不跟随——
    // 其正文不再被重解析（修复前：每批 1 次，5 批 5 次）
    act(() => {
      for (let i = 0; i < 5; i++) {
        useStreamStore.getState().applyEventBatch([
          { id: `x${i}`, messageId: streamingRow.id, seq: i, eventType: 'thinking_delta', payload: { delta: '想' }, createdAt: i + 1 },
        ]);
      }
    });
    expect(doneCallsOf()).toBe(1);
    // 对照：流式行自己的正文段（无 text 段 → 不产生计数）不误证——断言只盯 DONE_TEXT。
    // 计数面说明：本探针只观测 MarkdownBody 调用——修复前（无 memo）每批重跑 1 次
    // （行组件与其内 MarkdownBody 各跑一次，行级合计 2 次/批），5 批 5 次
  });

  it('组级聚合计数实时跟随子链工具数（I4：key 覆盖流族各行）', () => {
    const pmRow = makeMsg({ id: 'm-pm4', streamSessionId: 'pm-4' });
    const child = makeMsg({
      id: 'm-sub4', sender: '@sub:server', streamSessionId: 'ss-4',
      parentStreamSessionId: 'pm-4', taskId: 't-4',
    });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [pmRow, child]]]),
    });
    useStreamStore.setState({
      streams: new Map([
        [
          pmRow.id,
          makeStream({
            messageId: pmRow.id,
            status: 'streaming',
            toolCalls: [oneTool],
            dispatches: [
              { callId: 'd1', toolName: 'dispatch:研究员', subStreamSessionId: 'ss-4', subAgentName: '研究员', task: '', status: 'dispatched' },
            ],
          }),
        ],
        // 子流初始零工具（后续工具数经 applyEventBatch 的真实重聚合路径加入——
        // 直种的流会被批次按 events 重聚合替换，不能混用两种来源）
        [child.id, makeStream({ messageId: child.id, status: 'streaming' })],
      ]),
    });
    const { getByTestId } = renderGroup([pmRow]);
    // 初始：own 1 + 子链 0 → 「已调用工具 1 次」（sub=0 不拼「含子链」段）
    expect(getByTestId('reply-group-status')).toHaveTextContent('已调用工具 1 次');
    expect(getByTestId('reply-group-status').textContent).not.toContain('含子链');
    // 子链流新增 3 次工具调用（applyEventBatch 重聚合——与生产同路径）→ 含子链 3
    act(() => {
      const batch: MessageEventRow[] = [0, 1, 2].flatMap((i): MessageEventRow[] => [
        { id: `s${i}a`, messageId: child.id, seq: i * 2, eventType: 'tool_call_start', payload: { callId: `nc${i}`, toolName: 'bash', args: {} }, createdAt: i + 1 },
        { id: `s${i}b`, messageId: child.id, seq: i * 2 + 1, eventType: 'tool_call_result', payload: { callId: `nc${i}`, result: 'ok', success: true }, createdAt: i + 2 },
      ]);
      useStreamStore.getState().applyEventBatch(batch);
    });
    expect(getByTestId('reply-group-status')).toHaveTextContent('已调用工具 1 次（含子链 3）');
  });
});

describe('AgentReplyGroup — 修复环第 2 轮（R-1 / R-2 / R-3 / R-4 / R-6）', () => {
  /** 工具调用一条（流富内容的低成本构造） */
  const oneTool = { callId: 'c1', toolName: 'read_file', args: {}, result: 'ok', success: true };

  /**
   * 双链主场景种子（R-1 可参数化链相位）：open 周期（t-1/t-2）+ 主 agent 行
   * （派发段两段、终态 done）+ 两条子消息行；链相位由调用方给——
   *   - active：任务行 in_progress + live active（仍在执行）
   *   - submitted：任务行 submitted + live waiting_leader（已提交待验收）
   */
  function seedTwoChains(phase1: 'active' | 'submitted', phase2: 'active' | 'submitted'): ImMessage {
    const pmRow = makeMsg({ id: 'm-pm', streamSessionId: 'pm-1', body: '派出后收工' });
    const child1 = makeMsg({
      id: 'm-c1', sender: '@sub:server', streamSessionId: 'ss-1',
      parentStreamSessionId: 'pm-1', taskId: 't-1',
    });
    const child2 = makeMsg({
      id: 'm-c2', sender: '@sub:server', streamSessionId: 'ss-2',
      parentStreamSessionId: 'pm-1', taskId: 't-2',
    });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [anchorRow('an-1', ['t-1', 't-2']), pmRow, child1, child2]]]),
    });
    useStreamStore.setState({
      streams: new Map([
        [
          pmRow.id,
          makeStream({
            messageId: pmRow.id,
            status: 'done',
            text: '两个子 agent 派出去了，我收工等结果。',
            dispatches: [
              { callId: 'd1', toolName: 'dispatch:研究员', subStreamSessionId: 'ss-1', subAgentName: '研究员', task: '', status: 'dispatched' },
              { callId: 'd2', toolName: 'dispatch:码农', subStreamSessionId: 'ss-2', subAgentName: '码农', task: '', status: 'dispatched' },
            ],
          }),
        ],
      ]),
    });
    useTaskStore.setState({
      tasks: [
        phase1 === 'active'
          ? makeTask({ id: 't-1', status: 'in_progress' })
          : makeTask({ id: 't-1', status: 'submitted' }),
        phase2 === 'active'
          ? makeTask({ id: 't-2', status: 'in_progress' })
          : makeTask({ id: 't-2', status: 'submitted' }),
      ],
    });
    useLaneStore.setState({
      laneStatusByTask: new Map([
        ['t-1', makeLane({ taskId: 't-1', phase: phase1 === 'active' ? 'active' : 'waiting_leader' })],
        ['t-2', makeLane({ taskId: 't-2', phase: phase2 === 'active' ? 'active' : 'waiting_leader' })],
      ]),
    });
    return pmRow;
  }

  it('附录 A 第 3 步：一条已提交待验收、一条在跑 → 等待 1（R-1：只数仍在执行的链）', () => {
    const pmRow = seedTwoChains('submitted', 'active');
    const { getByTestId } = renderGroup([pmRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('等待 1 个子 agent 返回');
    expect(getByTestId('reply-group-status').textContent).not.toContain('等待 2');
  });

  it('两条都已提交待验收 → 已结束（R-1：等裁决不算在途）', () => {
    const pmRow = seedTwoChains('submitted', 'submitted');
    const { getByTestId } = renderGroup([pmRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('已结束');
    expect(getByTestId('reply-group-status').textContent).not.toContain('等待');
  });

  it('周期之前的老组（末行早于锚点）保持已结束，不挂等待（R-2 / AL-R32）', () => {
    // 老组在 1000 说话；open 锚点 2000 才落库——老组与当前周期无交集
    const oldRow = makeMsg({ id: 'm-old', streamSessionId: 'pm-0', body: '一小时前的回答', createdAt: 1000 });
    const anchor = anchorRow('an-1', ['t-1']);
    anchor.createdAt = 2000;
    const pmRow = makeMsg({ id: 'm-pm', streamSessionId: 'pm-1', body: '本轮派出后收工', createdAt: 2500 });
    const child = makeMsg({
      id: 'm-c1', sender: '@sub:server', streamSessionId: 'ss-1',
      parentStreamSessionId: 'pm-1', taskId: 't-1', createdAt: 2600,
    });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [oldRow, anchor, pmRow, child]]]),
    });
    useStreamStore.setState({
      streams: new Map([
        [
          pmRow.id,
          makeStream({
            messageId: pmRow.id,
            status: 'done',
            text: '本轮派出后收工。',
            dispatches: [
              { callId: 'd1', toolName: 'dispatch:研究员', subStreamSessionId: 'ss-1', subAgentName: '研究员', task: '', status: 'dispatched' },
            ],
          }),
        ],
      ]),
    });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-1', status: 'in_progress' })] });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-1', makeLane({ taskId: 't-1', phase: 'active' })]]),
    });
    const { getByTestId } = renderGroup([oldRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('已结束');
    expect(getByTestId('reply-group-status').textContent).not.toContain('等待');
  });

  it('插话之后的新组（末行晚于锚点，链是前一组派的）→ 等待（R-2 回归锁：不误伤周期内的新组）', () => {
    // 锚点 2000；前一组 2500 派出 t-1；用户插话后新组 3000（末行晚于锚点 → 与周期有交集）
    const anchor = anchorRow('an-1', ['t-1']);
    anchor.createdAt = 2000;
    const firstGroupRow = makeMsg({ id: 'm-first', streamSessionId: 'pm-1', body: '派出 t-1', createdAt: 2500 });
    const child = makeMsg({
      id: 'm-c1', sender: '@sub:server', streamSessionId: 'ss-1',
      parentStreamSessionId: 'pm-1', taskId: 't-1', createdAt: 2600,
    });
    const newGroupRow = makeMsg({ id: 'm-new', streamSessionId: 'pm-2', body: '收到插话，继续等结果', createdAt: 3000 });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [anchor, firstGroupRow, child, newGroupRow]]]),
    });
    useStreamStore.setState({
      streams: new Map([
        [
          firstGroupRow.id,
          makeStream({
            messageId: firstGroupRow.id,
            status: 'done',
            text: '派出 t-1。',
            dispatches: [
              { callId: 'd1', toolName: 'dispatch:研究员', subStreamSessionId: 'ss-1', subAgentName: '研究员', task: '', status: 'dispatched' },
            ],
          }),
        ],
      ]),
    });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-1', status: 'in_progress' })] });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-1', makeLane({ taskId: 't-1', phase: 'active' })]]),
    });
    const { getByTestId } = renderGroup([newGroupRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('等待 1 个子 agent 返回');
  });

  it('同组的基行与 #roll 承接行：工具数按流族去重（R-3）', () => {
    // 基行 2 次 + 承接行 1 次 → 族计数恰一次 = 工具 3 次（修复前逐行累加 = 6）
    const baseRow = makeMsg({ id: 'm-base', streamSessionId: 'pm-1', body: '前半段' });
    const rollRow = makeMsg({ id: 'm-roll', streamSessionId: 'pm-1#roll1', body: '后半段' });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [baseRow, rollRow]]]),
    });
    useStreamStore.setState({
      streams: new Map([
        [baseRow.id, makeStream({ messageId: baseRow.id, status: 'done', text: '前半段', toolCalls: [oneTool, { ...oneTool, callId: 'c2' }] })],
        [rollRow.id, makeStream({ messageId: rollRow.id, status: 'done', text: '后半段', toolCalls: [oneTool] })],
      ]),
    });
    const { getByTestId } = renderGroup([baseRow, rollRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('工具 3 次');
    expect(getByTestId('reply-group-status').textContent).not.toContain('工具 6 次');
  });

  it('链不在锚点里：链完成后「在途」即时退场（R-4：门控 key 覆盖组内派发段命中的链）', () => {
    // 无锚点会话（派发不进任何锚点 taskIds）：组内行 streaming，派发段经已
    // 落库的子消息行反查命中 t-bg（反查命中是 R-4 的场景前提——空窗回落段
    // 状态的路径另在 I4/等待态用例覆盖）
    const pmRow = makeMsg({ id: 'm-bg', streamSessionId: 'pm-bg' });
    const child = makeMsg({
      id: 'm-bgsub', sender: '@sub:server', streamSessionId: 'ss-bg',
      parentStreamSessionId: 'pm-bg', taskId: 't-bg',
    });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [pmRow, child]]]),
    });
    useStreamStore.setState({
      streams: new Map([
        [
          pmRow.id,
          makeStream({
            messageId: pmRow.id,
            status: 'streaming',
            // 1 次工具：流式文案的计数段要求族计数 > 0（既有文案规则），否则
            // 降级纯「处理中」、在途段不出现
            text: '派出后台链后继续干活',
            toolCalls: [oneTool],
            dispatches: [
              { callId: 'd1', toolName: 'dispatch:研究员', subStreamSessionId: 'ss-bg', subAgentName: '研究员', task: '', status: 'dispatched' },
            ],
          }),
        ],
      ]),
    });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-bg', status: 'in_progress' })] });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-bg', makeLane({ taskId: 't-bg', phase: 'active' })]]),
    });
    const { getByTestId } = renderGroup([pmRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('1 个子任务在途');
    // 链完成（任务行翻终态 + lane 相位落 terminal，两个 store 同时动）→ 在途
    // 数退场。会话消息、流族工具数都不变，刷新只能来自覆盖了组内派发段命中
    // 链的门控 key（R-4）
    act(() => {
      useTaskStore.setState({ tasks: [makeTask({ id: 't-bg', status: 'completed' })] });
      useLaneStore.setState({
        laneStatusByTask: new Map([['t-bg', makeLane({ taskId: 't-bg', phase: 'terminal' })]]),
      });
    });
    expect(getByTestId('reply-group-status').textContent).not.toContain('个子任务在途');
  });

  it('末行中断且有在途链 → 已中断（R-6：终态优先的 aborted 分支回归锁）', () => {
    const pmRow = makeMsg({ id: 'm-ab', streamSessionId: 'pm-ab' });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [anchorRow('an-1', ['t-1']), pmRow]]]),
    });
    useStreamStore.setState({
      streams: new Map([
        [pmRow.id, makeStream({ messageId: pmRow.id, status: 'aborted', toolCalls: [oneTool] })],
      ]),
    });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-1', status: 'in_progress' })] });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-1', makeLane({ taskId: 't-1', phase: 'active' })]]),
    });
    const { getByTestId } = renderGroup([pmRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('已中断');
    expect(getByTestId('reply-group-status').textContent).not.toContain('等待');
  });
});

describe('AgentReplyGroup — 修复环第 3 轮（C-1 / R-8 / M-1 / M-2 / M-3）', () => {
  /** 工具调用一条（流富内容的低成本构造） */
  const oneTool = { callId: 'c1', toolName: 'read_file', args: {}, result: 'ok', success: true };

  /**
   * 生产时序种子（C-1 主场景，时间戳按生产真实顺序——复审核实）：
   * 主 agent 行 = 流 start 落库（1000，早）；周期锚点 = 第一次派发落库（2000）；
   * 子消息行 = 子流 start 落库（3000，晚于派发）。**派出本周期链的组，其主
   * agent 行必然早于锚点**——上一轮夹具把派发行放在锚点之后（2500 > 2000），
   * 生产里不会出现。
   */
  function seedCycleWithDispatch(phase1: 'active' | 'submitted', phase2: 'active' | 'submitted'): ImMessage {
    const pmRow = makeMsg({ id: 'm-pm', streamSessionId: 'pm-1', body: '派出两个子 agent 后收工', createdAt: 1000 });
    const anchor = anchorRow('an-1', ['t-1', 't-2']);
    anchor.createdAt = 2000;
    const child1 = makeMsg({
      id: 'm-c1', sender: '@sub:server', streamSessionId: 'ss-1',
      parentStreamSessionId: 'pm-1', taskId: 't-1', createdAt: 3000,
    });
    const child2 = makeMsg({
      id: 'm-c2', sender: '@sub:server', streamSessionId: 'ss-2',
      parentStreamSessionId: 'pm-1', taskId: 't-2', createdAt: 3000,
    });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [pmRow, anchor, child1, child2]]]),
    });
    useTaskStore.setState({
      tasks: [
        phase1 === 'active' ? makeTask({ id: 't-1', status: 'in_progress' }) : makeTask({ id: 't-1', status: 'submitted' }),
        phase2 === 'active' ? makeTask({ id: 't-2', status: 'in_progress' }) : makeTask({ id: 't-2', status: 'submitted' }),
      ],
    });
    useLaneStore.setState({
      laneStatusByTask: new Map([
        ['t-1', makeLane({ taskId: 't-1', phase: phase1 === 'active' ? 'active' : 'waiting_leader' })],
        ['t-2', makeLane({ taskId: 't-2', phase: phase2 === 'active' ? 'active' : 'waiting_leader' })],
      ]),
    });
    return pmRow;
  }

  /** 给种子追加主行流（status 由调用方定——done = 已收工 / streaming = 仍在输出）。
   *  1 次工具：流式文案的计数段要求族计数 > 0（既有文案规则），否则降级纯
   *  「处理中」、在途段不出现。chainSsis = 两条链的子流 ssi（派发段反查键，
   *  必须与子消息行的 streamSessionId 一致） */
  function seedPmStream(pmRow: ImMessage, status: 'done' | 'streaming', chainSsis: readonly [string, string] = ['ss-1', 'ss-2']): void {
    useStreamStore.setState({
      streams: new Map([
        [
          pmRow.id,
          makeStream({
            messageId: pmRow.id,
            status,
            text: status === 'done' ? '派出去了，我收工等结果。' : '派出去了，我继续干活。',
            toolCalls: [{ callId: 'c1', toolName: 'read_file', args: {}, result: 'ok', success: true }],
            dispatches: [
              { callId: 'd1', toolName: 'dispatch:研究员', subStreamSessionId: chainSsis[0], subAgentName: '研究员', task: '', status: 'dispatched' },
              { callId: 'd2', toolName: 'dispatch:码农', subStreamSessionId: chainSsis[1], subAgentName: '码农', task: '', status: 'dispatched' },
            ],
          }),
        ],
      ]),
    });
  }

  it('C-1 用例 1：主 agent 行早于锚点、已收工、组内派发段命中两链 → 等待 2（生产时序）', () => {
    const pmRow = seedCycleWithDispatch('active', 'active');
    seedPmStream(pmRow, 'done');
    const { getByTestId } = renderGroup([pmRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('等待 2 个子 agent 返回');
    expect(getByTestId('reply-group-status').textContent).not.toContain('已结束');
  });

  it('C-1 用例 2：同一组、主 agent 仍在输出 → 流式文案含 2 个子任务在途（组在周期内——派发段命中周期链，非周期外形态）', () => {
    const pmRow = seedCycleWithDispatch('active', 'active');
    seedPmStream(pmRow, 'streaming');
    const { getByTestId } = renderGroup([pmRow]);
    const status = getByTestId('reply-group-status');
    expect(status).toHaveTextContent('处理中');
    expect(status).toHaveTextContent('2 个子任务在途');
    expect(status.textContent).not.toContain('已结束');
  });

  it('L21：真周期外（末行早于锚点且派发段不命中周期链）且仍有行在输出 → 流式分支独有文案「已调用工具 1 次」', () => {
    // AL-R32 修订（§7.4 末）：「不在周期内」只压等待、不压流式。这个行为
    // 此前没有独立回归锁——门控改回「无条件落已结束」的变异下，既有用例
    // 全绿（C-1 用例 2 的组靠派发段命中周期链，走不到「周期外」分支）。
    // 本格的组两条交集判定都不满足：末行 1000 早于锚点 2000（生产时序：
    // 主 agent 行流 start 落库、锚点第一次派发才落库，本组早于本周期开周期），
    // 组内无任何派发段（更谈不上命中周期链 t-c1）。断言流式分支独有的
    // 「已调用工具 1 次」——不能用「含处理中 / 不含已结束」：变异（门控
    // 无条件落已结束）下末行流状态仍是 streaming，ended 分支的徽章文案恰是
    // STATUS_TEXT.streaming = '处理中'、摘要行「工具 1 次」（无「已调用」
    // 前缀），照样不含「已结束」——只有「已调用工具 N 次」能分辨两分支
    // 夹具两处抽象在生产里的形态（F52）：streamSessionId=null + 零派发段
    // = 派发后子流首行尚未落库的反查空窗（组按锚点/派发段反查链时链不在
    // 场，此刻组内行仍在输出）；或团队会话里非队长成员仍在输出的组——
    // 队长已开周期，但该组不携带派发段
    const oldRow = makeMsg({ id: 'm-old-l21', streamSessionId: null, body: '', createdAt: 1000 });
    useStreamStore.setState({
      streams: new Map([
        [oldRow.id, makeStream({ messageId: oldRow.id, status: 'streaming', toolCalls: [oneTool] })],
      ]),
    });
    const anchor = anchorRow('an-l21', ['t-c1']);
    anchor.createdAt = 2000;
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [oldRow, anchor]]]),
    });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-c1', status: 'in_progress' })] });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-c1', makeLane({ taskId: 't-c1', phase: 'active' })]]),
    });
    const { getByTestId } = renderGroup([oldRow]);
    // F52：toContain 收成整行精确断言——「已调用工具 1 次」必须以完整的
    // 「处理中 · 已调用工具 1 次」状态行呈现（ended 分支变异的「处理中
    // 工具 1 次」（无 · 分隔、无「已调用」）在此同样红）
    expect(getByTestId('reply-group-status')).toHaveTextContent(/^处理中 · 已调用工具 1 次$/);
  });

  it('R-8：一条 standby（用户暂停）、一条在跑 → 等待 1（被暂停的链不算在途）', () => {
    const pmRow = makeMsg({ id: 'm-pm9', streamSessionId: 'pm-9', body: '派出后收工', createdAt: 1000 });
    const anchor = anchorRow('an-9', ['t-9a', 't-9b']);
    anchor.createdAt = 2000;
    const childA = makeMsg({
      id: 'm-c9a', sender: '@sub:server', streamSessionId: 'ss-9a',
      parentStreamSessionId: 'pm-9', taskId: 't-9a', createdAt: 3000,
    });
    const childB = makeMsg({
      id: 'm-c9b', sender: '@sub:server', streamSessionId: 'ss-9b',
      parentStreamSessionId: 'pm-9', taskId: 't-9b', createdAt: 3000,
    });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [pmRow, anchor, childA, childB]]]),
    });
    seedPmStream(pmRow, 'done', ['ss-9a', 'ss-9b']);
    useTaskStore.setState({
      tasks: [makeTask({ id: 't-9a', status: 'paused' }), makeTask({ id: 't-9b', status: 'in_progress' })],
    });
    useLaneStore.setState({
      laneStatusByTask: new Map([
        ['t-9a', makeLane({ taskId: 't-9a', phase: 'standby' })],
        ['t-9b', makeLane({ taskId: 't-9b', phase: 'active' })],
      ]),
    });
    const { getByTestId } = renderGroup([pmRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('等待 1 个子 agent 返回');
    expect(getByTestId('reply-group-status').textContent).not.toContain('等待 2');
  });

  it('M-2：一提交一在跑 → 流式文案显示 · 1 个子任务在途（流式口径与等待态一致）', () => {
    const pmRow = seedCycleWithDispatch('submitted', 'active');
    seedPmStream(pmRow, 'streaming');
    const { getByTestId } = renderGroup([pmRow]);
    const status = getByTestId('reply-group-status');
    expect(status).toHaveTextContent('1 个子任务在途');
    expect(status.textContent).not.toContain('2 个子任务在途');
    // B14（13-D1b）：在途段与计数段之间的间隔点逐字锁——此前第二个 `·` 前缺
    // 空格（「已调用工具 1 次· 1 个子任务在途」）。整行正则锁定「次 · 1 个」
    // 的空格分隔（变异「去掉补的空格」红在本断言）；上方两条既有子串断言保留
    expect(status).toHaveTextContent(/^处理中 · 已调用工具 1 次 · 1 个子任务在途$/);
  });

  it('L40②：含子链形态的分隔逐字锁——「已调用工具 1 次（含子链 2） · 1 个子任务在途」', () => {
    // L40②（13-D1c）：B14 的逐字锁只覆盖 sub=0 形态——「（含子链 N）」段与
    // 「K 个子任务在途」段之间的分隔点没有锁。补 sub>0 且在途>0 的整行锁；
    // 子链流直接种（本用例不走 applyEventBatch，无批次重聚合替换问题）
    const pmRow = seedCycleWithDispatch('submitted', 'active');
    seedPmStream(pmRow, 'streaming');
    // 子链流带 2 次工具（messageId = seedCycleWithDispatch 内 child1 的行 id）
    useStreamStore.setState((prev) => ({
      streams: new Map([
        ...prev.streams,
        [
          'm-c1',
          makeStream({
            messageId: 'm-c1',
            status: 'streaming',
            toolCalls: [
              { ...oneTool, callId: 'c1' },
              { ...oneTool, callId: 'c2' },
            ],
          }),
        ],
      ]),
    }));
    const { getByTestId } = renderGroup([pmRow]);
    const status = getByTestId('reply-group-status');
    // 整行逐字：含子链段与在途段之间的 ` · `（变异「去掉补的空格」红在本断言）
    expect(status).toHaveTextContent(/^处理中 · 已调用工具 1 次（含子链 2） · 1 个子任务在途$/);
  });

  /** M-1 共用种子：无锚点会话（R-4 场景），派发段经已落库子行反查命中 t-m1 */
  function seedOrphanChainDispatch(): ImMessage {
    const pmRow = makeMsg({ id: 'm-m1', streamSessionId: 'pm-m1' });
    const child = makeMsg({
      id: 'm-m1sub', sender: '@sub:server', streamSessionId: 'ss-m1',
      parentStreamSessionId: 'pm-m1', taskId: 't-m1',
    });
    useSessionStore.setState({
      messagesBySession: new Map([['ses-1', [pmRow, child]]]),
    });
    useStreamStore.setState({
      streams: new Map([
        [
          pmRow.id,
          makeStream({
            messageId: pmRow.id,
            status: 'streaming',
            text: '派出后台链后继续干活',
            toolCalls: [oneTool],
            dispatches: [
              { callId: 'd1', toolName: 'dispatch:研究员', subStreamSessionId: 'ss-m1', subAgentName: '研究员', task: '', status: 'dispatched' },
            ],
          }),
        ],
      ]),
    });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-m1', status: 'in_progress' })] });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-m1', makeLane({ taskId: 't-m1', phase: 'active' })]]),
    });
    return pmRow;
  }

  it('M-1a：只动任务行（completed，live 仍 active）→ 在途即时退场（task key 单源锁）', () => {
    const pmRow = seedOrphanChainDispatch();
    const { getByTestId } = renderGroup([pmRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('1 个子任务在途');
    act(() => {
      // 只动 task store：live 保持 active——在途退场只能来自任务行终态权威
      // （deriveLanePhase 的任务行优先），刷新只能来自覆盖组内派发段命中链的
      // task key
      useTaskStore.setState({ tasks: [makeTask({ id: 't-m1', status: 'completed' })] });
    });
    expect(getByTestId('reply-group-status').textContent).not.toContain('个子任务在途');
  });

  it('M-1b：只动 live（terminal，任务行仍 in_progress）→ 在途即时退场（lane key 单源锁）', () => {
    const pmRow = seedOrphanChainDispatch();
    const { getByTestId } = renderGroup([pmRow]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('1 个子任务在途');
    act(() => {
      // 只动 lane store：任务行保持 in_progress——在途退场只能来自 live 相位
      // 推送，刷新只能来自覆盖组内派发段命中链的 lane key
      useLaneStore.setState({
        laneStatusByTask: new Map([['t-m1', makeLane({ taskId: 't-m1', phase: 'terminal' })]]),
      });
    });
    expect(getByTestId('reply-group-status').textContent).not.toContain('个子任务在途');
  });

  it('M-3：无 streamSessionId 的行加一次工具后，状态行计数即时更新（R-5 锁）', () => {
    const row = makeMsg({ id: 'm-nossi', streamSessionId: null, body: '' });
    // 流经 applyEventBatch 的真实重聚合路径种入（直种流会被批次按 events 替换）
    useStreamStore.getState().applyEventBatch([
      { id: 'e0', messageId: row.id, seq: 0, eventType: 'tool_call_start', payload: { callId: 'c1', toolName: 'read_file', args: {} }, createdAt: 1 },
      { id: 'e1', messageId: row.id, seq: 1, eventType: 'tool_call_result', payload: { callId: 'c1', result: 'ok', success: true }, createdAt: 2 },
    ]);
    const { getByTestId } = renderGroup([row]);
    expect(getByTestId('reply-group-status')).toHaveTextContent('已调用工具 1 次');
    act(() => {
      useStreamStore.getState().applyEventBatch([
        { id: 'e2', messageId: row.id, seq: 2, eventType: 'tool_call_start', payload: { callId: 'c2', toolName: 'read_file', args: {} }, createdAt: 3 },
        { id: 'e3', messageId: row.id, seq: 3, eventType: 'tool_call_result', payload: { callId: 'c2', result: 'ok', success: true }, createdAt: 4 },
      ]);
    });
    expect(getByTestId('reply-group-status')).toHaveTextContent('已调用工具 2 次');
  });
});

// ── 远端镜像思考占位（远端会话 · 步 1 任务 10 修复波）──
// 占位段不写 stream.thinking——回复组的 hasStreamContent 门控若只看平铺字段，
// done 后行切到静态正文，「思考过程 · 远端未传输」整行消失。门控并入门控后，
// 远端回合 done 后占位行仍挂 ThinkingSection。流按真实 aggregateEvents 产出。
describe('回复组远端镜像思考占位（done 后占位仍可见）', () => {
  function aggStream(messageId: string, events: MessageEventRow[]): StreamState {
    return { ...aggregateEvents(events), messageId, startedAt: 1 };
  }

  it('远端回合（mirror thinking_delta + text_delta + final done）→ done 后行内渲染「远端未传输」', () => {
    const row = agentRow('m-remote', '远端正文');
    useStreamStore.setState({
      streams: new Map([
        ['m-remote', aggStream('m-remote', [
          { id: 'e1', messageId: 'm-remote', seq: 1, eventType: 'thinking_delta', payload: { mirror: true, remoteSeq: 1 }, createdAt: 1 },
          { id: 'e2', messageId: 'm-remote', seq: 2, eventType: 'text_delta', payload: { delta: '远端正文', mirror: true, remoteSeq: 2 }, createdAt: 2 },
          { id: 'e3', messageId: 'm-remote', seq: 3, eventType: 'final', payload: { status: 'done' }, createdAt: 3 },
        ])],
      ]),
    });
    renderGroup([row]);
    expect(screen.getByText('远端未传输')).toBeInTheDocument();
    expect(screen.getByText('远端正文')).toBeInTheDocument();
  });

  it('反向锁：本地纯文本回合（无占位段）done → 正文走静态行、不挂 ThinkingSection（改前相同）', () => {
    const row = agentRow('m-local', '本地正文');
    useStreamStore.setState({
      streams: new Map([
        ['m-local', aggStream('m-local', [
          { id: 'e1', messageId: 'm-local', seq: 1, eventType: 'text_delta', payload: { delta: '本地正文' }, createdAt: 1 },
          { id: 'e2', messageId: 'm-local', seq: 2, eventType: 'final', payload: { status: 'done' }, createdAt: 2 },
        ])],
      ]),
    });
    renderGroup([row]);
    expect(screen.getByText('本地正文')).toBeInTheDocument();
    expect(screen.queryByText('远端未传输')).not.toBeInTheDocument();
    expect(screen.queryByText(/思考过程/)).not.toBeInTheDocument();
  });
});
