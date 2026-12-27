// renderer/src/components/im/AgentStreamBubble.test.tsx
//
// AgentStreamBubble 渲染行为测试（v2.0 A 子系统重写后）：
//   - 各状态（streaming/done/failed/aborted）的状态文案
//   - thinking / toolCalls / dispatches / text 渲染分支
//   - streaming 无停止按钮（P2 停止切片退役锁——停止收敛输入框会话级急停）
//
// v2.0 A 子系统变化：
//   - StreamState extends AggregatedStream（按字段渲染，不再按 events 时间线）
//   - 加 message props（roomId/sender 从 message 取）
//   - status 枚举改为 streaming/done/failed/aborted
//   - dispatches 替代旧 dispatchChildren（AggregatedDispatch 结构）
//   - subStream 查找留给 A9（本 task 不测嵌套子 agent 正文）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { Profiler } from 'react';
import type { StreamState, StreamSegment } from '../../stores/stream.store';
import type {
  ImMessage,
  JournalEntryView,
  LaneStatus,
  SessionSummary,
  TaskRow,
} from '../../ipc/types';
import { useStreamStore } from '../../stores/stream.store';
import { useSessionStore } from '../../stores/session.store';
import { useTaskStore } from '../../stores/task.store';
import { useLaneStore } from '../../stores/lane.store';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { __resetSegmentFoldForTest } from '../../lib/segment-fold';
import { __resetLazySegmentForTest } from './LazySegment';
import { __resetLazyMarkdownForTest } from './LazyMarkdownBody';
import { AgentStreamBubble, __resetStreamInvariantDiagForTest } from './AgentStreamBubble';

const journalListMock = vi.fn().mockResolvedValue([]);

// 桩 window.api（保留 jsdom window；journal.list 供 v2.5 ChangesChip 懒查，默认空）
const mockApi = {
  journal: {
    list: journalListMock,
    revert: vi.fn(),
    scan: vi.fn(),
    rollbackFileBefore: vi.fn(),
  },
};
(globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

/**
 * 构造新接口 StreamState。
 * 未显式提供 segments 时按旧渲染顺序（thinking → tools → dispatches → text）从
 * 平铺字段推导——多数用例只关心单一字段分支，显式提供 segments 的用例测时序。
 */
function makeStream(overrides: Partial<StreamState> = {}): StreamState {
  const base = {
    thinking: '',
    text: '',
    toolCalls: [],
    todos: [],
    dispatches: [],
    status: 'streaming' as const,
    events: [],
    messageId: 'm-stream',
    startedAt: Date.now(),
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
  // 聚合不变量（stream-aggregator「平铺字段（toolCalls / dispatches）与 segments
  // 保持一致」）：显式提供 segments 时平铺 dispatches 也从其中派生——生产两条
  // dispatch 落段路径（tool_call_start(isDispatch) / dispatch_start）都同时写
  // segments 与 dispatchStarts，手搓夹具不得造出「segments 有派发段、dispatches
  // 为空」的分叉形状（A1 短路按平铺字段判，分叉形状生产不可达）
  const dispatches =
    overrides.dispatches ?? segments.flatMap((s) => (s.kind === 'dispatch' ? [s] : []));
  return { ...base, dispatches, segments };
}

/** 构造 ImMessage（AgentStreamBubble 的 message props） */
function makeMessage(overrides: Partial<ImMessage> = {}): ImMessage {
  return {
    id: 'm-stream',
    sessionId: '!room:server',
    sender: '@bot:server',
    body: '',
    eventType: 'm.room.message',
    streamSessionId: null,
    parentStreamSessionId: null,
    segmentOf: null,
    segmentIndex: null,
    status: 'streaming',
    source: 'local',
    workspaceId: null,
    taskId: null,
    contextJson: null,
    createdAt: 0,
    updatedAt: 0,
    rowId: 1,
    ...overrides,
  };
}

/** 远端绑定会话摘要（撤回闸用例的 store 种子——remote 投影在场） */
const remoteSessionSummary = {
  id: 'ses-remote',
  workspaceId: 'ws-1',
  title: 'r',
  kind: 'chat',
  members: [],
  remote: {
    origin: 'delegation',
    groupId: 'g-1',
    nodeId: 'n1',
    nodeName: '办公机',
    workspaceName: '投标项目部',
    state: 'live',
    agents: [],
  },
} as unknown as SessionSummary;

/** 构造链簿记行（P3 条目的链状态数据源——origin='dispatch'，id 即链 id） */
function makeTask(overrides: Partial<TaskRow> & { id: string }): TaskRow {
  return {
    workspaceId: 'ws-1',
    title: '链任务标题',
    description: '',
    status: 'in_progress',
    sourceSessionId: '!room:server',
    sourceMessageId: null,
    creatorUserId: 'u-pm',
    executionSessionId: '!room:server',
    assigneeAgentId: 'inst-sub',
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

/** 构造 lane-status live 推送（条目链状态的第二数据源） */
function makeLane(overrides: Partial<LaneStatus> & { taskId: string }): LaneStatus {
  return {
    sessionId: '!room:server',
    toolCalls: 0,
    fileChanges: 0,
    phase: 'active',
    updatedAt: 0,
    ...overrides,
  };
}

describe('AgentStreamBubble', () => {
  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
  });

  it('streaming 状态显示「处理中」；无停止按钮（P2 停止切片退役锁）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream()}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText(/处理中/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /停止/ })).not.toBeInTheDocument();
  });

  // CFO 走查 D6：流式态带工具调用时状态行披露计数（长任务进度线索）
  it('streaming 且已有工具调用 → 状态行显示「处理中 · 已调用工具 N 次」', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({
          toolCalls: [
            { callId: 'c1', toolName: 'office_read', args: {}, result: null, success: null },
            { callId: 'c2', toolName: 'office_write_excel', args: {}, result: 'ok', success: true },
          ],
        })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText('处理中 · 已调用工具 2 次')).toBeInTheDocument();
  });

  it('done 状态不显示停止按钮', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', text: '完成' })}
        message={makeMessage()}
      />,
    );
    // spec §3.7 词汇专用:流式 done 渲染「已结束」而非「已完成」
    expect(screen.getByText(/已结束/)).toBeInTheDocument();
    expect(screen.queryByText(/已完成/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /停止/ })).not.toBeInTheDocument();
  });

  it('aborted 状态显示「已中断」', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'aborted' })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText(/已中断/)).toBeInTheDocument();
  });

  it('failed 状态显示「出错」', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'failed' })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText(/出错/)).toBeInTheDocument();
  });

  // CFO 走查 D1：主进程双层错误（人话主文案 ||details|| 技术段）分段呈现
  it('stream.error 含 ||details|| 分隔 → 主文案直显 + 技术段折叠于「技术详情」', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({
          status: 'failed',
          error: '模型服务连接失败：模型服务暂时不可用（已自动重试 5 次）。发送「继续」可从断点恢复\n||details||\nHTTP 500 upstream boom',
        })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText(/模型服务暂时不可用/)).toBeInTheDocument();
    expect(screen.getByText(/发送「继续」可从断点恢复/)).toBeInTheDocument();
    // 技术段折叠于 <details>（jsdom 折叠内容仍在 DOM，断 open 属性语义）
    const detailsEl = screen.getByText(/技术详情/).closest('details');
    expect(detailsEl).not.toBeNull();
    expect(detailsEl).toHaveProperty('open', false);
    expect(screen.getByText(/HTTP 500 upstream boom/)).toBeInTheDocument();
  });

  it('stream.error 无分隔符（旧格式/其他来源错误）→ 原样完整呈现，无「技术详情」摘要', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'failed', error: '旧的纯文本错误' })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText(/旧的纯文本错误/)).toBeInTheDocument();
    expect(screen.queryByText(/技术详情/)).not.toBeInTheDocument();
  });

  it('有 thinking 内容时渲染思考折叠区（streaming 默认标签「思考中…」，默认折叠仅显 toggle）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ thinking: '深度推理' })}
        message={makeMessage()}
      />,
    );
    // v2.1：streaming + 末段为 thinking → 折叠区标签为流式态「思考中…」
    expect(screen.getByText('思考中…')).toBeInTheDocument();
    expect(screen.queryByText('深度推理')).not.toBeInTheDocument();
  });

  it('有 toolCalls 时渲染工具卡片', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({
          toolCalls: [
            {
              callId: 'c1',
              toolName: 'read_file',
              args: { path: 'a.ts' },
              result: null,
              success: null,
            },
          ],
        })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText('read_file')).toBeInTheDocument();
  });

  it('退役锁：streaming 气泡状态行无停止 / 复制 / 撤回按钮（P2 停止切片——停止入口只在输入框，预览 C 组 After）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream()}
        message={makeMessage({ streamSessionId: 'ss-stop-1' })}
      />,
    );
    expect(screen.queryByRole('button', { name: /停止/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /复制/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId('turn-undo-button')).not.toBeInTheDocument();
  });

  it('streaming 时渲染流式光标', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ text: '文字' })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByLabelText('流式光标')).toBeInTheDocument();
  });

  it('senderName 传入 MessageFrame（非自己消息显示名字）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream()}
        message={makeMessage()}
        senderName="助手-bot"
      />,
    );
    expect(screen.getByText('助手-bot')).toBeInTheDocument();
  });

  it('text 为空且 streaming 时不报错（状态栏仍存在）', () => {
    const { container } = render(
      <AgentStreamBubble
        stream={makeStream({ text: '' })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText(/处理中/)).toBeInTheDocument();
    expect(container.firstChild).not.toBeNull();
  });

  it('stream 带 todos 渲染气泡内联 TodoSection（v3 恢复）', () => {
    useStreamStore.setState({ streams: new Map() });
    render(
      <AgentStreamBubble
        stream={makeStream({
          todos: [
            { id: 't1', subject: '条目1', status: 'completed' },
            { id: 't2', subject: '条目2', status: 'in_progress' },
          ],
          text: '正文',
        })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText('任务')).toBeInTheDocument();
    expect(screen.getByText('1/2（50%）')).toBeInTheDocument();
    expect(screen.getByText('正文')).toBeInTheDocument();
  });
});

describe('AgentStreamBubble — dispatch 段条目渲染（P3 SubAgentEntry 接入）', () => {
  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
    useSessionStore.setState({ messagesBySession: new Map() });
    useTaskStore.setState({ tasks: [] });
    useLaneStore.setState({ laneStatusByTask: new Map() });
  });

  afterEach(() => {
    useTaskStore.setState({ tasks: [] });
    useLaneStore.setState({ laneStatusByTask: new Map() });
  });

  it('有 dispatches 时渲染对应的条目（子 agent 名 + 执行中 Loader2 图标——空窗回落态）', () => {
    const { container } = render(
      <AgentStreamBubble
        stream={makeStream({
          dispatches: [
            {
              callId: 'd1',
              toolName: 'dispatch:研究员',
              subStreamSessionId: 'child-1',
              subAgentName: '研究员',
              task: '',
              status: 'executing',
            },
          ],
        })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText('研究员')).toBeInTheDocument();
    // 新条目形态：状态图标在行内（12px——executing 回落 → Loader2 旋转；
    // 状态栏 Loader 是 11px，按尺寸区分；旧 chip 的 Send 前缀图标 + 紫底可展开形态已退役）
    expect(container.querySelector('svg.lucide-loader-circle[width="12"]')).not.toBeNull();
    expect(container.querySelector('button.bg-status-violet-tint')).toBeNull();
  });

  it('多个 dispatches 时全部渲染', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({
          dispatches: [
            {
              callId: 'd1',
              toolName: 'dispatch:研究员',
              subStreamSessionId: 'c1',
              subAgentName: '研究员',
              task: '',
              status: 'executing',
            },
            {
              callId: 'd2',
              toolName: 'dispatch:码农',
              subStreamSessionId: 'c2',
              subAgentName: '码农',
              task: '',
              status: 'queued',
            },
          ],
        })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText('研究员')).toBeInTheDocument();
    expect(screen.getByText('码农')).toBeInTheDocument();
  });

  it('无 dispatches 时不渲染条目', () => {
    const { container } = render(
      <AgentStreamBubble
        stream={makeStream({ dispatches: [] })}
        message={makeMessage()}
      />,
    );
    // 条目状态图标 = 12px（状态栏 Loader 是 11px——按尺寸区分条目在场性）
    expect(container.querySelector('svg.lucide-loader-circle[width="12"]')).toBeNull();
    expect(container.querySelector('svg.lucide-send')).toBeNull();
  });

  it('dispatch aborted（用户停止）计入终态：条目离开忙态（CircleSlash 图标）+ 状态栏「已中断」', () => {
    // 回归锁（用户报障）：PM 停止后 dispatch 收敛为 aborted——条目执行中状态与
    // 流级状态栏都必须终止。「等待 N/M 子任务完成」进度行已随 Task 11 退役
    // （等待态由回复组组级状态行承载，spec §7.6 退役清单）
    const { container } = render(
      <AgentStreamBubble
        stream={makeStream({
          status: 'aborted',
          dispatches: [
            {
              callId: 'd1',
              toolName: 'dispatch:研究员',
              subStreamSessionId: 'c1',
              subAgentName: 'A',
              task: '',
              status: 'aborted',
            },
          ],
        })}
        message={makeMessage()}
      />,
    );
    // 流级状态栏「已中断」在场；条目以 CircleSlash 图标 + 中性色呈现已中断
    // （新条目无状态文字徽标——§9.1 行形态五段无状态文字位）
    expect(screen.getByText(/已中断/)).toBeInTheDocument();
    expect(container.querySelector('svg.lucide-circle-slash')).not.toBeNull();
  });

  it('计数换源（§9.1 末条，Review Focus 5）：段 status=completed 但链仍 active → 流式文案报 1 个子任务在途（被打断的等待不再误判已完成）', () => {
    // 种子：子 agent 消息行带 taskId（反查命中）+ 任务行 in_progress + live active
    const pmMsg = makeMessage({ id: 'm-pm', streamSessionId: 'pm-1' });
    const childMsg: ImMessage = {
      ...makeMessage({ id: 'm-child', sender: '@sub:server' }),
      streamSessionId: 'sub-1',
      parentStreamSessionId: 'pm-1',
      taskId: 't-live-1',
    };
    useSessionStore.setState({
      messagesBySession: new Map([[pmMsg.sessionId, [pmMsg, childMsg]]]),
    });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-live-1', status: 'in_progress' })] });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-live-1', makeLane({ taskId: 't-live-1', phase: 'active' })]]),
    });

    // 段工具结果落 completed（等待被打断的形态），但链实时 active → 在途 = 1。
    // 「等待 0/1 子任务完成」进度行已随 Task 11 退役——在途计数改由流式状态文案
    // 承载（§7.4「沿用今天的流式文案」）；文案的计数段要求族计数 > 0（既有文案
    // 规则，非本任务改动），种一个工具调用让载体可见，断言意图不变：链实时口径
    // 在途 = 1，而非按段 completed 误判 0。流种入 store（族计数从流表读，与
    // 生产一致）
    const pmStream = makeStream({
      messageId: pmMsg.id,
      status: 'streaming',
      toolCalls: [{ callId: 'c1', toolName: 'read_file', args: {}, result: 'ok', success: true }],
      dispatches: [
        {
          callId: 'd1',
          toolName: 'dispatch:研究员',
          subStreamSessionId: 'sub-1',
          subAgentName: '研究员',
          task: '',
          status: 'completed',
        },
      ],
    });
    useStreamStore.setState({ streams: new Map([[pmMsg.id, pmStream]]) });
    render(<AgentStreamBubble stream={pmStream} message={pmMsg} />);
    expect(screen.getByText(/1 个子任务在途/)).toBeInTheDocument();
    // 同段条目本身也走链实时态（accent 执行中，而非 completed 成功色）
    const entryRow = document.querySelector<HTMLButtonElement>('button.bg-surface-active');
    expect(entryRow).not.toBeNull();
  });

  it('计数换源对照：链终态（completed）+ 段 executing → 在途 0、流式文案无「子任务在途」段（口径反转的另一半）', () => {
    const pmMsg = makeMessage({ id: 'm-pm2', streamSessionId: 'pm-2' });
    const childMsg: ImMessage = {
      ...makeMessage({ id: 'm-child-2', sender: '@sub:server' }),
      streamSessionId: 'sub-2',
      parentStreamSessionId: 'pm-2',
      taskId: 't-done-1',
    };
    useSessionStore.setState({
      messagesBySession: new Map([[pmMsg.sessionId, [pmMsg, childMsg]]]),
    });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-done-1', status: 'completed' })] });

    // 段 executing（旧口径会误报在途），但链任务行 completed 终态 → 在途 = 0。
    // 载体同上：流式文案计数从流表读，种流 + 一个工具调用让计数段在场
    const pmStream = makeStream({
      messageId: pmMsg.id,
      status: 'streaming',
      toolCalls: [{ callId: 'c1', toolName: 'read_file', args: {}, result: 'ok', success: true }],
      dispatches: [
        {
          callId: 'd1',
          toolName: 'dispatch:研究员',
          subStreamSessionId: 'sub-2',
          subAgentName: '研究员',
          task: '',
          status: 'executing',
        },
      ],
    });
    useStreamStore.setState({ streams: new Map([[pmMsg.id, pmStream]]) });
    render(<AgentStreamBubble stream={pmStream} message={pmMsg} />);
    // 链已完成（任务行终态）→ 在途 0，流式文案无在途段
    expect(screen.queryByText(/个子任务在途/)).not.toBeInTheDocument();
  });
});

describe('AgentStreamBubble — segments 时间线渲染', () => {
  it('思考 → 工具 → 正文 → 再思考 → 再正文按 DOM 顺序交错（而非分块堆叠）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({
          status: 'done',
          segments: [
            { kind: 'thinking', text: '第一段思考' },
            { kind: 'tool_call', callId: 'c1', toolName: 'list_files', args: {}, result: 'ok', success: true },
            { kind: 'text', text: '第一段正文' },
            { kind: 'thinking', text: '第二段思考' },
            { kind: 'text', text: '第二段正文' },
          ],
        })}
        message={makeMessage()}
      />,
    );

    // 两个思考折叠 toggle 按出现顺序索引（第一个思考在工具之前）
    const toggles = screen.getAllByText('思考过程');
    const tool = screen.getByText('list_files');
    const text1 = screen.getByText('第一段正文');
    const text2 = screen.getByText('第二段正文');

    expect(toggles[0]!.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tool.compareDocumentPosition(text1) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(text1.compareDocumentPosition(toggles[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toggles[1]!.compareDocumentPosition(text2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('流式光标只出现在最后一个 text 段之后（中间 text 段无光标）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({
          status: 'streaming',
          segments: [
            { kind: 'text', text: '前段' },
            { kind: 'thinking', text: '正在想' },
          ],
        })}
        message={makeMessage()}
      />,
    );
    // 最后一段是 thinking：无 text 光标，thinking 区处于流式态
    expect(screen.queryByLabelText('流式光标')).not.toBeInTheDocument();
  });
});

describe('AgentStreamBubble — dispatch 段链状态接线（P3：taskId 反查 + task/lane store）', () => {
  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
    useSessionStore.setState({ messagesBySession: new Map() });
    useTaskStore.setState({ tasks: [] });
    useLaneStore.setState({ laneStatusByTask: new Map() });
    useRunPanelStore.setState({ focus: null });
  });

  afterEach(() => {
    useStreamStore.setState({ streams: new Map() });
    useSessionStore.setState({ messagesBySession: new Map() });
    useTaskStore.setState({ tasks: [] });
    useLaneStore.setState({ laneStatusByTask: new Map() });
    useRunPanelStore.setState({ focus: null });
  });

  it('子 agent 消息行在场（streamSessionId → taskId 反查命中）→ 条目走链实时状态（accent 执行中），不可展开', () => {
    // 种入：父消息（本气泡）+ 子 agent 消息行（streamSessionId=ss-sub，taskId=链 id）
    const parentMsg = makeMessage({ id: 'm-parent', streamSessionId: 'ss-parent' });
    const childMsg: ImMessage = {
      ...makeMessage({ id: 'm-child', sender: '@sub:server' }),
      streamSessionId: 'ss-sub',
      parentStreamSessionId: 'ss-parent',
      taskId: 't-live-sub',
    };
    useSessionStore.setState({
      messagesBySession: new Map([[parentMsg.sessionId, [parentMsg, childMsg]]]),
    });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-live-sub', status: 'in_progress' })] });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-live-sub', makeLane({ taskId: 't-live-sub', phase: 'active' })]]),
    });
    // 子流正文留在 stream store（链状态接线后条目不消费子流——过程看运行面板）
    useStreamStore.setState({
      streams: new Map([
        ['m-child', makeStream({ messageId: 'm-child', status: 'streaming', segments: [{ kind: 'text', text: '子 agent 正在工作' }] })],
      ]),
    });

    render(
      <AgentStreamBubble
        stream={makeStream({
          messageId: 'm-parent',
          status: 'streaming',
          segments: [
            { kind: 'text', text: '派出任务' },
            { kind: 'dispatch', callId: 'd1', toolName: 'dispatch:码农', subStreamSessionId: 'ss-sub', subAgentName: '码农', task: '写代码', status: 'executing' },
          ],
        })}
        message={parentMsg}
      />,
    );

    // 反查命中 + 任务行 in_progress + live active → 链实时态（accent），
    // 而非回落 executing 的 warning——链状态接线（§9.1 条目代表链）不破
    const entryRow = document.querySelector<HTMLButtonElement>('button.bg-surface-active');
    expect(entryRow).not.toBeNull();
    expect(screen.getByText('码农')).toBeInTheDocument();
    // 不可展开（§9.4 内联展开退役）：点击整行无子 agent 正文呈现
    fireEvent.click(entryRow!);
    expect(screen.queryByText('子 agent 正在工作')).not.toBeInTheDocument();
  });

  it('子 agent 消息未到达（空窗）→ 条目回落段状态（warning 执行中）不崩溃', () => {
    const parentMsg = makeMessage({ id: 'm-p2', streamSessionId: 'ss-p2', sessionId: '!empty:server' });
    const { container } = render(
      <AgentStreamBubble
        stream={makeStream({
          messageId: 'm-p2',
          segments: [
            { kind: 'dispatch', callId: 'd2', toolName: 'dispatch:码农', subStreamSessionId: 'ss-none', subAgentName: '码农', task: '', status: 'executing' },
          ],
        })}
        message={parentMsg}
      />,
    );
    // 空窗：taskId 反查 miss → 回落工具结果段状态（executing → warning + Loader2 12px）
    const entryRow = container.querySelector<HTMLButtonElement>('button.bg-status-warning-tint');
    expect(entryRow).not.toBeNull();
    expect(container.querySelector('svg.lucide-loader-circle[width="12"]')).not.toBeNull();
    // 旧 chip 的「等待启动」活动提示已随组件退役（§9.4）
    expect(screen.queryByText(/等待启动/)).not.toBeInTheDocument();
  });

  /** 周期锚点行（§9.3 组织级定位键来源；载荷契约见 lib/cycle-rows.ts） */
  function makeAnchorFor(cycleNo: number, status: 'open' | 'closed'): ImMessage {
    return makeMessage({
      id: `an-${cycleNo}`,
      sessionId: '!gap:server',
      sender: 'system',
      eventType: 'cycle_anchor',
      body: JSON.stringify({ cycleNo, taskIds: ['t-orphan'], status }),
    });
  }

  /** 空窗气泡（锚点行已落库、子 agent 首行未到 → 条目 tid 反查 miss） */
  function renderGapBubble(anchor: ImMessage): HTMLElement {
    const parentMsg = makeMessage({ id: 'm-gap', streamSessionId: 'ss-gap', sessionId: '!gap:server' });
    useSessionStore.setState({ messagesBySession: new Map([['!gap:server', [anchor, parentMsg]]]) });
    const { container } = render(
      <AgentStreamBubble
        stream={makeStream({
          messageId: 'm-gap',
          status: 'streaming',
          segments: [
            { kind: 'dispatch', callId: 'd3', toolName: 'dispatch:码农', subStreamSessionId: 'ss-none', subAgentName: '码农', task: '', status: 'executing' },
          ],
        })}
        message={parentMsg}
      />,
    );
    return container;
  }

  it('派单空窗 + 会话有 open 周期 → 点击定位到该周期分组（终审 I-1：生产接线可达）', () => {
    // 生产形态：appendCycleTask 派发时即写 taskIds、锚点先于子行到达——空窗里
    // 会话必有 open 周期，但 chainCycleNoMap 的键（taskId）此时不存在。旧接线
    // 此处写死 cycleNo=null → SubAgentEntry 的 focusCycle 分支永不成立（组件级
    // 用例是假成立）；修复后回落到最大 open 周期号，点击落到组级定位。
    const container = renderGapBubble(makeAnchorFor(3, 'open'));
    fireEvent.click(within(container).getByRole('button', { name: /码农/ }));
    expect(useRunPanelStore.getState().focus).toEqual({
      cycleNo: 3,
      targetTaskId: null,
      seq: expect.any(Number),
    });
  });

  it('多周期异常并开时取号最大者（回落取最大 open 周期号）', () => {
    const anchor2 = makeAnchorFor(2, 'open');
    const anchor5 = makeAnchorFor(5, 'open');
    const parentMsg = makeMessage({ id: 'm-gap', streamSessionId: 'ss-gap', sessionId: '!gap:server' });
    useSessionStore.setState({ messagesBySession: new Map([['!gap:server', [anchor2, anchor5, parentMsg]]]) });
    const { container } = render(
      <AgentStreamBubble
        stream={makeStream({
          messageId: 'm-gap',
          status: 'streaming',
          segments: [
            { kind: 'dispatch', callId: 'd3', toolName: 'dispatch:码农', subStreamSessionId: 'ss-none', subAgentName: '码农', task: '', status: 'executing' },
          ],
        })}
        message={parentMsg}
      />,
    );
    fireEvent.click(within(container).getByRole('button', { name: /码农/ }));
    expect(useRunPanelStore.getState().focus?.cycleNo).toBe(5);
  });

  it('派单空窗 + 无 open 周期（周期已闭合 / 后台派发）→ 点击 no-op，行降级不可点', () => {
    const container = renderGapBubble(makeAnchorFor(4, 'closed'));
    const row = within(container).getByRole('button', { name: /码农/ });
    fireEvent.click(row);
    // 无定位目标：不写请求（不误把已闭合周期当目标）
    expect(useRunPanelStore.getState().focus).toBeNull();
    expect(row).toHaveAttribute('aria-disabled', 'true');
    expect(row.className).toContain('cursor-default');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 【退役说明】Task 11（spec 2026-11-26-autonomous-leader-continuous-reply §7.6）：
// 原「气泡断开衔接（§9.1 衔接段：rolled 标注 + 承接块）」describe（18 条用例）
// 随本提交退役——承接块（「继续等待 N 个子 agent」+ 条目重复视图）、断开定格
// （frozen / capture-on-flip）与 rolled 状态标签覆盖在 AgentStreamBubble 上的
// 呈现全部移除；等待态改由回复组组级状态行表达（AgentReplyGroup.test 锁
// 「等待 N 个子 agent 返回」与 continuedBelow 断开衔接文案）。
// 断言意图迁移：
//   - 「非 rolled 条目随链推进 live 更新（accent → success）」→ SubAgentEntry.test
//     改写版纯 live 用例（去掉 frozen 对照语境，断言不变）
//   - 「段缺失回落 TaskRow.title + assignee 名」→ AgentReplyGroup.test
//     「回执行名解析：成员表缺失回落未知成员」（同款取法在组级回执行沿用）
//   - 「rolled 旧气泡不渲染进度行 / 二次滚动 / 承接块排除正文链 / N=0 隐藏」等
//     → 锁的行为（承接块与定格）本身随设计退役，无对应物
// ────────────────────────────────────────────────────────────────────────────


describe('AgentStreamBubble — 只读工具分组（v2.1）', () => {
  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
  });

  it('连续 read_file×2 + grep 渲染单个「收集上下文」chip', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({
          status: 'done',
          segments: [
            { kind: 'tool_call', callId: 'c1', toolName: 'read_file', args: { path: 'a.ts' }, result: 'r1', success: true },
            { kind: 'tool_call', callId: 'c2', toolName: 'read_file', args: { path: 'b.ts' }, result: 'r2', success: true },
            { kind: 'tool_call', callId: 'c3', toolName: 'grep', args: { pattern: 'x' }, result: 'r3', success: true },
          ],
        })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText('收集上下文')).toBeInTheDocument();
    expect(screen.getByText(/2 次读取 · 1 次搜索/)).toBeInTheDocument();
  });

  it('单个 read_file 不合并为分组', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({
          status: 'done',
          segments: [
            { kind: 'tool_call', callId: 'c1', toolName: 'read_file', args: { path: 'a.ts' }, result: 'r1', success: true },
          ],
        })}
        message={makeMessage()}
      />,
    );
    expect(screen.queryByText('收集上下文')).not.toBeInTheDocument();
    expect(screen.getByText('read_file')).toBeInTheDocument();
  });

  it('done 状态渲染消息级复制按钮（复制 message.body）', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', text: '完成' })}
        message={makeMessage({ body: '最终回复' })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect(writeText).toHaveBeenCalledWith('最终回复');
  });

  it('streaming 状态不渲染复制按钮', () => {
    render(
      <AgentStreamBubble stream={makeStream({ text: '生成中' })} message={makeMessage()} />,
    );
    expect(screen.queryByRole('button', { name: '复制' })).not.toBeInTheDocument();
  });
});

describe('AgentStreamBubble — 变更 chip 挂载门控（v2.5）', () => {
  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
    journalListMock.mockReset().mockResolvedValue([]);
  });

  /** 完整 JournalEntryView 形状（与 ChangesChip.test 同构，仅保最少字段差异） */
  function makeJournalEntry(): JournalEntryView {
    return {
      id: 'je-1',
      workspaceId: 'ws-1',
      taskId: null,
      sessionId: 'ses-1',
      streamSessionId: 'ss-journal',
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

  it('done + 有变更 → 挂载 ChangesChip（懒查 list 后显示「1 处变更」）', async () => {
    journalListMock.mockResolvedValue([makeJournalEntry()]);
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', text: '完成' })}
        message={makeMessage({ streamSessionId: 'ss-journal', workspaceId: 'ws-1' })}
      />,
    );
    expect(await screen.findByRole('button', { name: /1 处变更/ })).toBeInTheDocument();
    expect(journalListMock).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      streamSessionId: 'ss-journal',
    });
  });

  it('streaming → 不挂载（list 不被调用）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ text: '生成中' })}
        message={makeMessage({ streamSessionId: 'ss-journal', workspaceId: 'ws-1' })}
      />,
    );
    expect(journalListMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/处变更/)).not.toBeInTheDocument();
  });

  it('aborted → 不挂载（list 不被调用）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'aborted' })}
        message={makeMessage({ streamSessionId: 'ss-journal', workspaceId: 'ws-1' })}
      />,
    );
    expect(journalListMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/处变更/)).not.toBeInTheDocument();
  });

  it('done 但 message.streamSessionId=null → 挂载组件但不查询（无身份不查）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', text: '完成' })}
        message={makeMessage({ workspaceId: 'ws-1' })}
      />,
    );
    expect(journalListMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/处变更/)).not.toBeInTheDocument();
  });

  it('done + list 返回空 → chip 不渲染（气泡本体正常）', async () => {
    journalListMock.mockResolvedValue([]);
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', text: '完成' })}
        message={makeMessage({ streamSessionId: 'ss-journal', workspaceId: 'ws-1' })}
      />,
    );
    await waitFor(() => expect(journalListMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/处变更/)).not.toBeInTheDocument();
    expect(screen.getByText(/已结束/)).toBeInTheDocument();
  });

  it('镜像行（source=hub）终态 → 不挂载 chip、journal.list 零调用（镜像行恒空账，省一次懒查；任务 12）', async () => {
    journalListMock.mockResolvedValue([makeJournalEntry()]);
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', text: '完成' })}
        message={makeMessage({ streamSessionId: 'ss-journal', workspaceId: 'ws-1', source: 'hub' })}
      />,
    );
    // 让微任务队列走完——若挂载了 chip，懒查会在这窗口里发出
    await waitFor(() => expect(screen.getByText(/已结束/)).toBeInTheDocument());
    expect(journalListMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/处变更/)).not.toBeInTheDocument();
  });
});

// ── 远端会话撤回闸（任务 12，设计 §7.7）────────────────────────────────────
describe('AgentStreamBubble — 远端会话撤回闸（任务 12）', () => {
  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
    useSessionStore.setState({
      activeSessionId: 'ses-remote',
      messagesBySession: new Map([['ses-remote', [makeMessage({ sessionId: 'ses-remote' })]]]),
      sessions: [remoteSessionSummary],
      eventsByMessage: new Map(),
    });
  });

  afterEach(() => {
    useSessionStore.setState({ sessions: [], activeSessionId: null, messagesBySession: new Map() });
  });

  it('远端会话终态流（done）→ 气泡工具条无撤回按钮、复制照常', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', text: '完成' })}
        message={makeMessage({ sessionId: 'ses-remote', workspaceId: 'ws-1' })}
      />,
    );
    expect(screen.getByTestId('bubble-toolbar')).toBeInTheDocument();
    expect(screen.queryByTestId('turn-undo-button')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /复制/ })).toBeInTheDocument();
  });

  it('非远端会话终态流 → 撤回按钮照常（对照）', () => {
    useSessionStore.setState({
      activeSessionId: 'ses-1',
      messagesBySession: new Map([['ses-1', [makeMessage({ workspaceId: 'ws-1' })]]]),
      sessions: [],
      eventsByMessage: new Map(),
    });
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', text: '完成' })}
        message={makeMessage({ workspaceId: 'ws-1' })}
      />,
    );
    expect(screen.getByTestId('turn-undo-button')).toBeInTheDocument();
  });
});

describe('AgentStreamBubble — 流族计数接线（spec §8.2 D4）', () => {
  // 动态导入同既有 subStream 接线 describe：session.store 模块链引用 window.api，
  // 需在本文件模块求值（window.api 桩第 35 行就位）之后加载
  let useSessionStore: typeof import('../../stores/session.store').useSessionStore;

  beforeEach(async () => {
    useSessionStore = (await import('../../stores/session.store')).useSessionStore;
    useStreamStore.setState({ streams: new Map() });
    useSessionStore.setState({ messagesBySession: new Map() });
  });

  afterEach(() => {
    useStreamStore.setState({ streams: new Map() });
    useSessionStore.setState({ messagesBySession: new Map() });
  });

  /** 批量工具调用（只喂计数源 toolCalls，卡片渲染由显式 segments 控制） */
  const mkTools = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      callId: `c-${i}`,
      toolName: 'read_file',
      args: {},
      result: 'ok',
      success: true,
    }));

  /**
   * 种入真实 store（无新增 mock）：PM 流行（95 工具）+ 3 条直接子行（32/30/54，
   * 其中 0 号终态），streams 按 messageId 键入——与生产数据面同构。
   * 返回 { pmStream, pmMsg } 供 render。
   */
  function seedFamily(
    pmStatus: StreamState['status'],
    dispatchStatuses: Array<'completed' | 'executing'>,
  ): { pmStream: StreamState; pmMsg: ImMessage } {
    const pmMsg = makeMessage({ id: 'm-pm', streamSessionId: 'pm-1' });
    const dispatches = dispatchStatuses.map((status, i) => ({
      callId: `d-${i}`,
      toolName: `dispatch:子agent${i}`,
      subStreamSessionId: `sub-${i}`,
      subAgentName: `子agent${i}`,
      task: '',
      status,
    }));
    const pmStream = makeStream({
      messageId: 'm-pm',
      status: pmStatus,
      toolCalls: mkTools(95),
      dispatches,
      // 只渲染派单段：95 工具不铺卡片（计数断言不受渲染面干扰）
      segments: dispatches.map((d) => ({ kind: 'dispatch' as const, ...d })),
    });
    const subToolCounts = [32, 30, 54];
    const subMsgs = subToolCounts.map((_, i) =>
      makeMessage({
        id: `m-sub-${i}`,
        sender: '@sub:server',
        streamSessionId: `sub-${i}`,
        parentStreamSessionId: 'pm-1',
      }),
    );
    const subStreams = subToolCounts.map((n, i) =>
      makeStream({
        messageId: `m-sub-${i}`,
        status: i === 0 ? 'done' : 'streaming',
        toolCalls: mkTools(n),
        segments: [{ kind: 'text' as const, text: `子链 ${i} 工作中` }],
      }),
    );
    useSessionStore.setState({
      messagesBySession: new Map([[pmMsg.sessionId, [pmMsg, ...subMsgs]]]),
    });
    useStreamStore.setState({
      streams: new Map([
        ['m-pm', pmStream],
        ...subStreams.map((s) => [s.messageId, s] as const),
      ]),
    });
    return { pmStream, pmMsg };
  }

  it('流式态计数含子链与在途数（spec §8.2）：own 95 + sub 116 + 2 在途', () => {
    // 3 派单 1 终态（completed）→ 在途 = 3-1 = 2；子链 32+30+54 = 116
    const { pmStream, pmMsg } = seedFamily('streaming', ['completed', 'executing', 'executing']);
    render(<AgentStreamBubble stream={pmStream} message={pmMsg} />);
    // B16（13-D1b）：在途段与计数段之间的间隔点逐字锁（与 B14 / 9a6a82b3 同形）
    // ——此前第二个 `·` 前缺空格（「已调用工具 95 次（含子链 116）· 2 个子任务
    // 在途」）。^…$ 全行锚定（变异「去掉补的空格」红在本断言）
    expect(
      screen.getByText(/^处理中 · 已调用工具 95 次（含子链 116） · 2 个子任务在途$/),
    ).toBeInTheDocument();
  });

  it('终态保留计数摘要：完成后仍显示 工具 N 次（含子链 M）', () => {
    const { pmStream, pmMsg } = seedFamily('done', ['completed', 'completed', 'completed']);
    render(<AgentStreamBubble stream={pmStream} message={pmMsg} />);
    // 状态徽标照常（词汇专用：「已结束」），计数摘要留在状态行区域不随流式结束消失
    expect(screen.getByText('已结束')).toBeInTheDocument();
    expect(screen.getByText(/工具 \d+ 次（含子链 \d+）/)).toBeInTheDocument();
    expect(screen.getByText('工具 95 次（含子链 116）')).toBeInTheDocument();
    // 终态无「在途」段
    expect(screen.queryByText(/个子任务在途/)).not.toBeInTheDocument();
  });
});

// === P1-1（2026-10-14 流式期 O(n²) 修复）：族计数键收窄 ===
// rawStreams 整表订阅时代：任何无关流的 applyEventBatch（50ms flush）都换 Map
// 引用 → 全部已挂载气泡重渲染 + countFamilyToolCalls 全量重扫。修复后 selector
// 返回原始值字符串——族内工具数不变 → Object.is 命中零重渲染。Profiler 计数验证。
describe('AgentStreamBubble：无关流事件不触发重渲染（P1-1）', () => {
  /** 批量工具调用（只喂计数源 toolCalls，卡片渲染由显式 segments 控制） */
  const mkTools = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      callId: `c-${i}`,
      toolName: 'read_file',
      args: {},
      result: 'ok',
      success: true,
    }));

  /** 自包含族种子：PM 流（95 工具 + 3 派单）+ 3 子流（32/30/54 工具，1 终态 2 流式） */
  function seedPmFamily(): { pmStream: StreamState; pmMsg: ImMessage } {
    const pmMsg = makeMessage({ id: 'm-pm', streamSessionId: 'pm-1' });
    const dispatches = ['completed', 'executing', 'executing'].map((status, i) => ({
      callId: `d-${i}`, toolName: `dispatch:子agent${i}`, subStreamSessionId: `sub-${i}`,
      subAgentName: `子agent${i}`, task: '', status: status as 'completed' | 'executing',
    }));
    const pmStream = makeStream({
      messageId: 'm-pm', status: 'streaming', toolCalls: mkTools(95),
      dispatches, segments: dispatches.map((d) => ({ kind: 'dispatch' as const, ...d })),
    });
    const subMsgs = [32, 30, 54].map((_, i) =>
      makeMessage({ id: `m-sub-${i}`, sender: '@sub:server', streamSessionId: `sub-${i}`, parentStreamSessionId: 'pm-1' }),
    );
    const subStreams = [32, 30, 54].map((n, i) =>
      makeStream({ messageId: `m-sub-${i}`, status: i === 0 ? 'done' : 'streaming', toolCalls: mkTools(n), segments: [{ kind: 'text' as const, text: `子链 ${i}` }] }),
    );
    useSessionStore.setState({ messagesBySession: new Map([[pmMsg.sessionId, [pmMsg, ...subMsgs]]]) });
    // m-sub-1 经真实 hydrate 路径种（30 个工具对事件）——后续 applyEventBatch
    // 追加事件时从 eventLog 重聚合，与生产语义一致（setState 直种会被批次替换）
    const sub1Pairs = Array.from({ length: 30 }, (_, i) => [
      { id: `h1a-${i}`, messageId: 'm-sub-1', seq: i * 2, eventType: 'tool_call_start' as const, payload: { callId: `hc-${i}`, toolName: 'read_file', args: {} }, createdAt: i },
      { id: `h1b-${i}`, messageId: 'm-sub-1', seq: i * 2 + 1, eventType: 'tool_call_result' as const, payload: { callId: `hc-${i}`, result: 'ok', success: true }, createdAt: i },
    ]).flat();
    useStreamStore.getState().hydrateFromEvents('m-sub-1', sub1Pairs);
    const cur = useStreamStore.getState().streams;
    useStreamStore.setState({ streams: new Map([['m-pm', pmStream], ...subStreams.filter((st) => st.messageId !== 'm-sub-1').map((st) => [st.messageId, st] as const), ['m-sub-1', cur.get('m-sub-1')!]]) });
    return { pmStream, pmMsg };
  }

  it('无关 messageId 的事件批次 → 气泡零重渲染；族内工具数变化 → 恰好重渲染', () => {
    const { pmStream, pmMsg } = seedPmFamily();
    let commits = 0;
    render(
      <Profiler id="pm-bubble" onRender={() => { commits += 1; }}>
        <AgentStreamBubble stream={pmStream} message={pmMsg} />
      </Profiler>,
    );
    const baseline = commits;

    // 1) 无关流的 thinking 增量批次（另一会话/另一链）——族计数键不变
    act(() => {
      useStreamStore.getState().applyEventBatch([
        { id: 'x0', messageId: 'm-unrelated', seq: 0, eventType: 'thinking_delta', payload: { delta: '无关流思考' }, createdAt: 1 },
        { id: 'x1', messageId: 'm-unrelated', seq: 1, eventType: 'text_delta', payload: { delta: '无关流正文' }, createdAt: 2 },
      ]);
    });
    expect(commits).toBe(baseline); // 零重渲染（修复前：+1，每 50ms 一次全气泡）

    // 2) 族内子流工具数 +1（tool_call_start 配对完成）——恰好重渲染一次
    act(() => {
      useStreamStore.getState().applyEventBatch([
        { id: 's0', messageId: 'm-sub-1', seq: 60, eventType: 'tool_call_start', payload: { callId: 'new-c', toolName: 'bash', args: {} }, createdAt: 3 },
        { id: 's1', messageId: 'm-sub-1', seq: 61, eventType: 'tool_call_result', payload: { callId: 'new-c', result: 'ok', success: true }, createdAt: 4 },
      ]);
    });
    // Profiler 计子树提交：父气泡（族计数键变化）+ 受影响 DispatchSegment（子流
    // 自身订阅）——均为本批合法更新；不变量是「无关流零提交」而非精确次数
    expect(commits).toBeGreaterThan(baseline);
    // 计数确实更新（116 → 117）
    expect(screen.getByText(/含子链 117/)).toBeInTheDocument();
  });
});

// === A2 巨型回复折叠（spec 2026-12-13 §2.4；P1 计划 Task 3 测试设计沿用）===
// 折叠点在 AgentStreamSegments（组内行与独立气泡两路共用，单点覆盖）。
// 夹具用 bash 工具段（非只读工具——不进 context-group 合并，段数即渲染段数）。

/** 造 n 个独立 tool 段（bash；command 携带序号供「尾部切片」断言——A2/B 两个 describe 共用） */
const mkToolSegs = (n: number): StreamSegment[] =>
  Array.from({ length: n }, (_, i) => ({
    kind: 'tool_call' as const,
    callId: `fc-${i}`,
    toolName: 'bash',
    args: { command: `echo ${i}` },
    result: 'ok',
    success: true as const,
  }));

describe('AgentStreamBubble — A2 巨型回复折叠', () => {
  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
    __resetSegmentFoldForTest();
  });

  afterEach(() => {
    __resetSegmentFoldForTest();
  });

  it('终态 200 段 → 折叠为尾部 100 段 + 折叠条（头部段不在 DOM、尾部段在场）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', segments: mkToolSegs(200) })}
        message={makeMessage()}
      />,
    );
    // 折叠条在场，文案报隐藏 100 段
    expect(
      screen.getByRole('button', { name: '已折叠更早 100 段 · 点击展开' }),
    ).toBeInTheDocument();
    // 只挂尾部 100 段（每段一个 bash chip）
    expect(screen.getAllByText('bash')).toHaveLength(100);
    // 尾部切片锁：头部（0/99）被折、尾部（100/199）在场
    expect(screen.queryByText('echo 0')).not.toBeInTheDocument();
    expect(screen.queryByText('echo 99')).not.toBeInTheDocument();
    expect(screen.getByText('echo 100')).toBeInTheDocument();
    expect(screen.getByText('echo 199')).toBeInTheDocument();
  });

  it('阈值边界接线：150 段不折、151 段折且隐藏 51 段（foldPlan 吃 renderSegments.length）', () => {
    const { rerender } = render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', segments: mkToolSegs(150) })}
        message={makeMessage()}
      />,
    );
    expect(screen.queryByRole('button', { name: /已折叠更早/ })).not.toBeInTheDocument();
    expect(screen.getAllByText('bash')).toHaveLength(150);

    rerender(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', segments: mkToolSegs(151) })}
        message={makeMessage()}
      />,
    );
    expect(
      screen.getByRole('button', { name: '已折叠更早 51 段 · 点击展开' }),
    ).toBeInTheDocument();
    expect(screen.getAllByText('bash')).toHaveLength(100);
  });

  it('isStreaming 恒不折：200 段全渲染、无折叠条（阈值翻转抖动防护）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'streaming', segments: mkToolSegs(200) })}
        message={makeMessage()}
      />,
    );
    expect(screen.getAllByText('bash')).toHaveLength(200);
    expect(screen.queryByRole('button', { name: /已折叠更早/ })).not.toBeInTheDocument();
  });

  it('点击折叠条展开 → 200 段全渲染、条消失（展开单向）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', segments: mkToolSegs(200) })}
        message={makeMessage()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '已折叠更早 100 段 · 点击展开' }));
    expect(screen.getAllByText('bash')).toHaveLength(200);
    expect(screen.queryByRole('button', { name: /已折叠更早/ })).not.toBeInTheDocument();
    // 头部段回到 DOM（全量渲染）
    expect(screen.getByText('echo 0')).toBeInTheDocument();
  });

  it('卸载重挂仍展开（模块级 Set 跨重挂保持——重启才回折叠）', () => {
    const stream = makeStream({ status: 'done', segments: mkToolSegs(200) });
    const message = makeMessage();
    const { unmount } = render(<AgentStreamBubble stream={stream} message={message} />);
    fireEvent.click(screen.getByRole('button', { name: '已折叠更早 100 段 · 点击展开' }));
    unmount();
    // 重挂（切走再切回的真实形态：组件重新 mount，模块 Set 不清）
    render(<AgentStreamBubble stream={stream} message={message} />);
    expect(screen.getAllByText('bash')).toHaveLength(200);
    expect(screen.queryByRole('button', { name: /已折叠更早/ })).not.toBeInTheDocument();
  });

  it('折叠与展开不触碰 stream store（纯渲染层锁——streams 引用与内容不变）', () => {
    const stream = makeStream({ status: 'done', segments: mkToolSegs(200) });
    useStreamStore.setState({ streams: new Map([['m-stream', stream]]) });
    const before = useStreamStore.getState().streams;
    const beforeJson = JSON.stringify(stream);

    render(<AgentStreamBubble stream={stream} message={makeMessage()} />);
    // 折叠态：引用不变（零 setState / 零 mutation）
    expect(screen.getAllByText('bash')).toHaveLength(100);
    expect(useStreamStore.getState().streams).toBe(before);

    // 展开后：引用与内容仍不变
    fireEvent.click(screen.getByRole('button', { name: '已折叠更早 100 段 · 点击展开' }));
    expect(screen.getAllByText('bash')).toHaveLength(200);
    expect(useStreamStore.getState().streams).toBe(before);
    expect(JSON.stringify(useStreamStore.getState().streams.get('m-stream'))).toBe(beforeJson);
  });

  it('流式光标在可见末段（streaming 不折——末段 text 的光标在场且在末个工具 chip 之后）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({
          status: 'streaming',
          segments: [...mkToolSegs(200), { kind: 'text', text: '收尾正文' }],
        })}
        message={makeMessage()}
      />,
    );
    const cursor = screen.getByLabelText('流式光标');
    // 光标挂在可见末段（最后一个 text 段）之后——末个工具 chip 在它之前
    const lastChip = screen.getByText('echo 199');
    expect(cursor.compareDocumentPosition(lastChip) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(screen.getByText('收尾正文')).toBeInTheDocument();
  });

  it('折→展 DOM 身份锁：尾部 chip 节点跨展开保持同一节点（Task 8 baseIndex 稳定 key 的复用语义，Task 9 传导）', () => {
    // 抓折叠态尾部段的 chip DOM 引用 → 展开后断言同一节点仍在文档中。要保住
    // 该身份，尾部 FOLD_TAIL 段在展开态必须继续直渲（包 LazySegment = 换组件
    // 类型 = 旧节点卸载——身份即断）；头部揭出段经 LazySegment 不在此锁范围。
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', segments: mkToolSegs(200) })}
        message={makeMessage()}
      />,
    );
    const tailChip = screen.getByText('echo 150');
    fireEvent.click(screen.getByRole('button', { name: '已折叠更早 100 段 · 点击展开' }));
    // 同一 DOM 节点仍在文档中（React 按 key 复用，未卸载重挂）
    expect(document.contains(tailChip)).toBe(true);
    expect(screen.getByText('echo 150')).toBe(tailChip);
    // 对照：头部揭出段是全新挂载（折起时不在 DOM）
    expect(screen.getByText('echo 0')).not.toBe(tailChip);
  });
});

// === B 段级懒水合 + A3 接线（spec 2026-12-13 §2.4 B/A3，Task 9）===
// 折叠→展开后的行为锁：头部揭出段占位（未命中不水合）、尾部 FOLD_TAIL 段
// 直渲；text 段换 LazyMarkdownBody（终态纯文本降级、命中升级不降级、流式
// 活跃段仍 MarkdownBody）。IO 桩纪律（momo-test-rules）：只记录 callback /
// element、trigger 手动派发——命中时机不由测试伪造为「自动」。
describe('AgentStreamBubble — B 段级懒水合 + A3 接线', () => {
  /** IO 桩：记录 callback / options / observed；trigger 手动派发一次回调 */
  class IntersectionObserverStub {
    readonly callback: IntersectionObserverCallback;
    readonly options: IntersectionObserverInit | undefined;
    readonly observed = new Set<Element>();
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.callback = callback;
      this.options = options;
    }
    observe(el: Element): void {
      this.observed.add(el);
    }
    unobserve(el: Element): void {
      this.observed.delete(el);
    }
    disconnect(): void {
      this.observed.clear();
    }
    trigger(el: Element, isIntersecting = true): void {
      this.callback(
        [{ target: el, isIntersecting } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      );
    }
  }

  /** 本批次创建的全部桩实例（共享单例 + 复位后重建的实例都在内） */
  let ioInstances: IntersectionObserverStub[] = [];

  beforeEach(() => {
    ioInstances = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class extends IntersectionObserverStub {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          super(callback, options);
          ioInstances.push(this);
        }
      },
    );
    useStreamStore.setState({ streams: new Map() });
    __resetSegmentFoldForTest();
    __resetLazySegmentForTest();
    __resetLazyMarkdownForTest();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetSegmentFoldForTest();
    __resetLazySegmentForTest();
    __resetLazyMarkdownForTest();
  });

  /** 触发全部已观察元素的视口命中（展开后的批量水合驱动） */
  const triggerAll = (): void => {
    for (const inst of ioInstances) {
      for (const el of [...inst.observed]) {
        act(() => {
          inst.trigger(el);
        });
      }
    }
  };

  it('展开后头部揭出段挂占位（未命中不水合）、尾部 FOLD_TAIL 段照旧直渲；命中后全量水合', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', segments: [...mkToolSegs(200), { kind: 'text', text: '**收尾**' }] })}
        message={makeMessage()}
      />,
    );
    // 折叠态：尾部 100 段直渲（99 工具 + 1 text——Task 8 行为不变）
    expect(screen.getAllByText('bash')).toHaveLength(99);
    // 尾部 text 段（终态非活跃）已换 LazyMarkdownBody：纯文本降级在场
    expect(screen.getByTestId('lazy-md-plain').textContent).toBe('**收尾**');
    fireEvent.click(screen.getByRole('button', { name: '已折叠更早 101 段 · 点击展开' }));
    // 展开后：头部 101 段（0..100）经 LazySegment 占位（未命中不水合），
    // bash 计数不变——展开那一下只多挂 101 个占位 div（卡点 1 的行为面）
    expect(screen.getAllByTestId('lazy-segment-placeholder')).toHaveLength(101);
    expect(screen.getAllByText('bash')).toHaveLength(99);
    expect(screen.queryByText('echo 0')).not.toBeInTheDocument();
    // 视口命中 → 头部段水合（卡点 1 的完成面）
    triggerAll();
    expect(screen.queryAllByTestId('lazy-segment-placeholder')).toHaveLength(0);
    expect(screen.getAllByText('bash')).toHaveLength(200);
    expect(screen.getByText('echo 0')).toBeInTheDocument();
  });

  it('text 段 A3 接线：终态纯文本降级 → 命中升级 markdown 不降级（尾部段同路径）', () => {
    const { container } = render(
      <AgentStreamBubble
        stream={makeStream({ status: 'done', segments: [...mkToolSegs(200), { kind: 'text', text: '**收尾**' }] })}
        message={makeMessage()}
      />,
    );
    // 降级：原文照排、无 markdown 结构
    expect(container.querySelector('strong')).toBeNull();
    expect(screen.getByTestId('lazy-md-plain').textContent).toBe('**收尾**');
    triggerAll();
    // 升级：markdown 结构在场、纯文本 div 消失
    expect(container.querySelector('strong')?.textContent).toBe('收尾');
    expect(screen.queryByTestId('lazy-md-plain')).not.toBeInTheDocument();
  });

  it('流式活跃段不懒渲染：末段 text 直接 MarkdownBody（markdown 结构即时在场、无纯文本阶段）', () => {
    const { container } = render(
      <AgentStreamBubble
        stream={makeStream({
          status: 'streaming',
          segments: [
            { kind: 'text', text: '**旧段**' },
            { kind: 'thinking', text: '正在想' },
            { kind: 'text', text: '**活跃**' },
          ],
        })}
        message={makeMessage()}
      />,
    );
    // 活跃段（streaming + 末段）不经懒路径：markdown 即时在场
    expect(container.querySelector('strong')?.textContent).toBe('活跃');
    // 非活跃的早段 text 走 LazyMarkdownBody：纯文本降级（未触发命中）
    expect(screen.getByTestId('lazy-md-plain').textContent).toBe('**旧段**');
    // 未触发任何命中前，活跃段与降级段并存——两路径互不串台
    expect(container.querySelectorAll('strong')).toHaveLength(1);
  });
});

describe('AgentStreamBubble — 流状态不变量告警（诊断）', () => {
  afterEach(() => {
    __resetStreamInvariantDiagForTest();
    vi.restoreAllMocks();
  });

  it('有工具调用但 segments 为空 → console.error 一条诊断（同一消息只报一次）', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    __resetStreamInvariantDiagForTest();
    const bad = makeStream({
      messageId: 'm-bad',
      status: 'failed',
      error: 'ENOTFOUND',
      toolCalls: [{ callId: 'c1', toolName: 'bash', args: {}, result: 'ok', success: true }],
      segments: [],
    });
    const msg = makeMessage({ id: 'm-bad' });
    const { rerender } = render(<AgentStreamBubble stream={bad} message={msg} />);
    rerender(<AgentStreamBubble stream={{ ...bad }} message={msg} />);

    const hits = spy.mock.calls.filter((c) => String(c[0]).includes('[diag] 流状态不变量违例'));
    expect(hits).toHaveLength(1);
    expect(String(hits[0]![0])).toContain('有工具/思考内容但 segments 为空');
    expect(hits[0]![1]).toMatchObject({
      messageId: 'm-bad',
      status: 'failed',
      isStreaming: false,
      toolCalls: 1,
      hasError: true,
    });
  });

  it('正常流（有 toolCalls 且有 segments）与纯错误空流不告警', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    __resetStreamInvariantDiagForTest();
    const tc = { callId: 'c1', toolName: 'bash', args: {}, result: 'ok', success: true };
    render(
      <AgentStreamBubble
        stream={makeStream({ thinking: '想', toolCalls: [tc] })}
        message={makeMessage()}
      />,
    );
    // 零内容失败气泡（启动失败等：无工具无思考、segments 空）是合法形态
    render(
      <AgentStreamBubble
        stream={makeStream({ status: 'failed', error: 'x' })}
        message={makeMessage({ id: 'm-empty' })}
      />,
    );
    expect(spy.mock.calls.filter((c) => String(c[0]).includes('[diag]'))).toHaveLength(0);
  });
});

// ── 远端镜像思考占位透传（远端会话 · 步 1 任务 10 修复波）──
// renderSeg 必须把 seg.placeholder 透传给 ThinkingSection——删掉透传，空占位段
// 因 content='' 被提前返回吞掉，以下两例都会红（透传回归锁）。
describe('AgentStreamBubble：占位思考段透传', () => {
  it('done 流的占位思考段 → 渲染「思考过程」+「远端未传输」', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({
          status: 'done',
          text: '远端正文',
          segments: [
            { kind: 'thinking', text: '', placeholder: true },
            { kind: 'text', text: '远端正文' },
          ],
        })}
        message={makeMessage({ status: 'done', body: '远端正文' })}
        senderName="子节点甲"
      />,
    );
    expect(screen.getByText('思考过程')).toBeInTheDocument();
    expect(screen.getByText('远端未传输')).toBeInTheDocument();
  });

  it('流式中的占位思考段（末段）→ 渲染「思考中…」', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({
          status: 'streaming',
          segments: [{ kind: 'thinking', text: '', placeholder: true }],
        })}
        message={makeMessage()}
        senderName="子节点甲"
      />,
    );
    expect(screen.getByText('思考中…')).toBeInTheDocument();
  });
});
