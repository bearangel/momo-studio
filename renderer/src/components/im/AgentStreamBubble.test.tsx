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
  MessageEventRow,
  TaskRow,
  WorkspaceAgentMember,
} from '../../ipc/types';
import type { AggregatedDispatch } from '../../lib/stream-aggregator';
import { aggregateEvents } from '../../lib/stream-aggregator';
import { useStreamStore } from '../../stores/stream.store';
import { useSessionStore } from '../../stores/session.store';
import { useTaskStore } from '../../stores/task.store';
import { useLaneStore } from '../../stores/lane.store';
import { useAgentStore } from '../../stores/agent.store';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { AgentStreamBubble } from './AgentStreamBubble';
import { MessageList } from './MessageList';

const abortStreamMock = vi.fn().mockResolvedValue(undefined);
const journalListMock = vi.fn().mockResolvedValue([]);

// 桩 window.api（保留 jsdom window；journal.list 供 v2.5 ChangesChip 懒查，默认空）
const mockApi = {
  agent: { abortStream: abortStreamMock },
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
  return { ...base, segments };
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
    ...overrides,
  };
}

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

/** 构造 workspace agent 成员（承接块「段缺失」时 assignee 名解析源） */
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

describe('AgentStreamBubble', () => {
  beforeEach(() => {
    abortStreamMock.mockClear();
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

  it('进度指示器显示已完成/总数计数（等待 1/2 子任务完成——回落口径）', () => {
    // 无任务行（空窗）→ 回落段状态：completed 终态 / executing 在途 → 1/2
    render(
      <AgentStreamBubble
        stream={makeStream({
          dispatches: [
            {
              callId: 'd1',
              toolName: 'dispatch:研究员',
              subStreamSessionId: 'c1',
              subAgentName: 'A',
              task: '',
              status: 'completed',
            },
            {
              callId: 'd2',
              toolName: 'dispatch:码农',
              subStreamSessionId: 'c2',
              subAgentName: 'B',
              task: '',
              status: 'executing',
            },
          ],
        })}
        message={makeMessage()}
      />,
    );
    expect(screen.getByText(/等待 1\/2 子任务完成/)).toBeInTheDocument();
  });

  it('全部子任务完成时不显示进度指示器（回落终态：completed + failed）', () => {
    render(
      <AgentStreamBubble
        stream={makeStream({
          dispatches: [
            {
              callId: 'd1',
              toolName: 'dispatch:研究员',
              subStreamSessionId: 'c1',
              subAgentName: 'A',
              task: '',
              status: 'completed',
            },
            {
              callId: 'd2',
              toolName: 'dispatch:码农',
              subStreamSessionId: 'c2',
              subAgentName: 'B',
              task: '',
              status: 'failed',
            },
          ],
        })}
        message={makeMessage()}
      />,
    );
    expect(screen.queryByText(/子任务完成/)).not.toBeInTheDocument();
  });

  it('dispatch aborted（用户停止）计入终态：进度指示器消失 + 条目离开忙态（CircleSlash 图标）', () => {
    // 回归锁（用户报障）：PM 停止后 dispatch 收敛为 aborted——
    // 「等待 N/M 子任务完成」进度行与条目执行中状态都必须终止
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
    expect(screen.queryByText(/子任务完成/)).not.toBeInTheDocument();
    // 流级状态栏「已中断」在场；条目以 CircleSlash 图标 + 中性色呈现已中断
    // （新条目无状态文字徽标——§9.1 行形态五段无状态文字位）
    expect(screen.getByText(/已中断/)).toBeInTheDocument();
    expect(container.querySelector('svg.lucide-circle-slash')).not.toBeNull();
  });

  it('计数换源（§9.1 末条，Review Focus 5）：段 status=completed 但链仍 active → 在途 1、完成 0（被打断的等待不再误判已完成）', () => {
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

    // 段工具结果落 completed（等待被打断的形态），但链实时 active → 在途 = 1
    render(
      <AgentStreamBubble
        stream={makeStream({
          status: 'streaming',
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
        })}
        message={pmMsg}
      />,
    );
    expect(screen.getByText(/等待 0\/1 子任务完成/)).toBeInTheDocument();
    // 同段条目本身也走链实时态（accent 执行中，而非 completed 成功色）
    const entryRow = document.querySelector<HTMLButtonElement>('button.bg-surface-active');
    expect(entryRow).not.toBeNull();
  });

  it('计数换源对照：链终态（completed）+ 段 executing → 在途 0、进度行消失（口径反转的另一半）', () => {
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

    // 段 executing（旧口径会误报在途），但链任务行 completed 终态 → 在途 = 0
    render(
      <AgentStreamBubble
        stream={makeStream({
          status: 'streaming',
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
        })}
        message={pmMsg}
      />,
    );
    // 链已完成（任务行终态）→ 在途 0，进度行不渲染
    expect(screen.queryByText(/子任务完成/)).not.toBeInTheDocument();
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

  it('多周期异常并开时取号最大者（与承接块「未闭合周期」同口径）', () => {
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

describe('AgentStreamBubble — 气泡断开衔接（§9.1 衔接段：rolled 标注 + 承接块）', () => {
  /** 定格断言基准时刻（beforeEach 冻结系统时钟后重取——防墙钟漂移假红） */
  let NOW = Date.now();

  beforeEach(() => {
    // 定格/耗时断言依赖「渲染时刻墙钟」的精确秒值：冻结系统时钟（Task 6 全量
    // 实测——双 ws 并发跑时 collect→run 间隔可达数秒，「12分 34秒」漂成 35 秒，
    // 本组用例在负载下假红）。冻结后 startedAt 差值恒定，断言逐字可复现。
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T08:00:00Z'));
    NOW = Date.now();
    useStreamStore.setState({ streams: new Map() });
    useSessionStore.setState({ messagesBySession: new Map() });
    useTaskStore.setState({ tasks: [] });
    useLaneStore.setState({ laneStatusByTask: new Map() });
    useAgentStore.setState({ members: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
    useStreamStore.setState({ streams: new Map() });
    useSessionStore.setState({ messagesBySession: new Map() });
    useTaskStore.setState({ tasks: [] });
    useLaneStore.setState({ laneStatusByTask: new Map() });
    useAgentStore.setState({ members: [] });
  });

  /** 周期锚点行（cycle_anchor 载荷契约见 lib/cycle-rows.ts） */
  function makeAnchor(
    cycleNo: number,
    taskIds: string[],
    status: 'open' | 'closed' = 'open',
  ): ImMessage {
    return makeMessage({
      id: `an-${cycleNo}`,
      sender: 'system',
      eventType: 'cycle_anchor',
      body: JSON.stringify({ cycleNo, taskIds, status }),
    });
  }

  /** 旧气泡流里的派发段（承接块「taskId→段反查」的段来源） */
  function makeDispatchSeg(
    overrides: Partial<AggregatedDispatch> & { subStreamSessionId: string; subAgentName: string },
  ): AggregatedDispatch {
    return {
      callId: `d-${overrides.subStreamSessionId}`,
      toolName: `dispatch:${overrides.subAgentName}`,
      task: '',
      status: 'completed',
      ...overrides,
    };
  }

  /**
   * 断开场景种子（生产形态）：旧行 pm-1（已 rolled）+ 当前行 pm-1#roll1
   * + 未闭合周期 #2（t-1/t-2）+ 两条链的子消息行（ss-1/ss-2 → taskId 反查）
   * + 旧气泡流里的两条派发段（承接块条目名/摘要来源）。
   */
  function seedRolledSession(): { oldMsg: ImMessage; rollMsg: ImMessage } {
    const oldMsg = makeMessage({ id: 'm-old', streamSessionId: 'pm-1', status: 'done' });
    const rollMsg = makeMessage({ id: 'm-roll', streamSessionId: 'pm-1#roll1', status: 'streaming' });
    const child1 = makeMessage({
      id: 'm-c1',
      sender: '@sub:server',
      streamSessionId: 'ss-1',
      parentStreamSessionId: 'pm-1',
      taskId: 't-1',
    });
    const child2 = makeMessage({
      id: 'm-c2',
      sender: '@sub:server',
      streamSessionId: 'ss-2',
      parentStreamSessionId: 'pm-1',
      taskId: 't-2',
    });
    useSessionStore.setState({
      messagesBySession: new Map([
        [oldMsg.sessionId, [makeAnchor(2, ['t-1', 't-2']), oldMsg, child1, child2, rollMsg]],
      ]),
    });
    useStreamStore.setState({
      streams: new Map([
        [
          'm-old',
          makeStream({
            messageId: 'm-old',
            status: 'done',
            dispatches: [
              makeDispatchSeg({ subStreamSessionId: 'ss-1', subAgentName: 'coder' }),
              makeDispatchSeg({ subStreamSessionId: 'ss-2', subAgentName: 'req-analyst' }),
            ],
          }),
        ],
      ]),
    });
    return { oldMsg, rollMsg };
  }

  /** 两条链的实时态（t-1 执行中 / t-2 等待答复） */
  function seedTwoChains(): void {
    useTaskStore.setState({
      tasks: [
        makeTask({ id: 't-1', status: 'in_progress', title: '为登录页补齐 E2E 断言', startedAt: NOW - 754_000 }),
        makeTask({ id: 't-2', status: 'waiting_human', title: '梳理支付模块需求边界', startedAt: NOW - 492_000 }),
      ],
    });
    useLaneStore.setState({
      laneStatusByTask: new Map([
        ['t-1', makeLane({ taskId: 't-1', phase: 'active', toolCalls: 5 })],
        ['t-2', makeLane({ taskId: 't-2', phase: 'waiting_human' })],
      ]),
    });
  }

  it('rolled 旧气泡状态标签覆盖为「已收到你的补充，回应见下方」+ Hourglass（不再是终结勾选）', () => {
    const { oldMsg } = seedRolledSession();
    const dispatch = makeDispatchSeg({ subStreamSessionId: 'ss-1', subAgentName: 'coder' });
    const { container } = render(
      <AgentStreamBubble
        stream={makeStream({
          messageId: 'm-old',
          status: 'done',
          dispatches: [dispatch],
          segments: [{ kind: 'dispatch', ...dispatch }],
        })}
        message={oldMsg}
      />,
    );
    const chip = screen.getByText('已收到你的补充，回应见下方');
    expect(chip).toBeInTheDocument();
    // 覆盖而非并存：「已结束」不再出现
    expect(screen.queryByText('已结束')).not.toBeInTheDocument();
    // 图标换 Hourglass（预览 D 组 After：回合仍在继续，不是终结态）
    expect(chip.querySelector('svg.lucide-hourglass')).not.toBeNull();
    expect(chip.querySelector('svg.lucide-circle-check')).toBeNull();
    // P3-R14：徽章 tone = 预览 D-After 的 plain（surface-3/text-secondary），
    // 不再沿用 done 的 success 绿——绿底绿沙漏仍在喊「完成」（评审 I-3）
    expect(chip.className).toContain('bg-surface-3');
    expect(chip.className).toContain('text-secondary');
    expect(chip.className).not.toContain('bg-status-success-tint');
    expect(chip.className).not.toContain('text-status-success');
    // 状态行结构不变（圆角徽章容器仍在）
    expect(chip.className).toContain('rounded');
    expect(container.querySelector('button')).not.toBeNull();
  });

  it('对照：无 roll 行的正常结束行仍显示「已结束」（覆盖只作用于 rolled 行）', () => {
    const msg = makeMessage({ id: 'm-pm', streamSessionId: 'pm-1', status: 'done' });
    useSessionStore.setState({ messagesBySession: new Map([[msg.sessionId, [msg]]]) });
    render(<AgentStreamBubble stream={makeStream({ messageId: 'm-pm', status: 'done', text: '完成' })} message={msg} />);
    expect(screen.getByText('已结束')).toBeInTheDocument();
    expect(screen.queryByText('已收到你的补充，回应见下方')).not.toBeInTheDocument();
  });

  it('历史加载已 rolled → 旧气泡条目定格断开时刻：链随后推 completed + 工具 9 次，条目不变', () => {
    const { oldMsg } = seedRolledSession();
    useTaskStore.setState({
      tasks: [makeTask({ id: 't-1', status: 'in_progress', startedAt: NOW - 754_000 })],
    });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-1', makeLane({ taskId: 't-1', phase: 'active', toolCalls: 5 })]]),
    });
    const dispatch = makeDispatchSeg({ subStreamSessionId: 'ss-1', subAgentName: 'coder', status: 'executing' });
    const stream = makeStream({
      messageId: 'm-old',
      status: 'done',
      dispatches: [dispatch],
      segments: [{ kind: 'dispatch', ...dispatch }],
    });
    const { container, rerender } = render(<AgentStreamBubble stream={stream} message={oldMsg} />);
    // 断开时刻：accent 执行中 + 「12分 34秒 · 工具 5 次」
    expect(container.querySelector('button.bg-surface-active')).not.toBeNull();
    expect(screen.getByText('12分 34秒 · 工具 5 次')).toBeInTheDocument();

    // 链继续跑（任务行 completed + lane terminal + 工具 9 次）；
    // 终审 M-2：区间必须物理可能（完成晚于开始）——旧 fixture completedAt 早于
    // startedAt，被 clamp 成「0分 00秒」，下方 `queryByText('18分 40秒')` 负断言
    // 恒真（不校验任何东西）。真实区间 = 18分 40秒，负断言才是有效对照。
    act(() => {
      useTaskStore.setState({
        tasks: [
          makeTask({ id: 't-1', status: 'completed', startedAt: NOW - 1_120_000, completedAt: NOW }),
        ],
      });
      useLaneStore.setState({
        laneStatusByTask: new Map([['t-1', makeLane({ taskId: 't-1', phase: 'terminal', toolCalls: 9 })]]),
      });
    });
    rerender(<AgentStreamBubble stream={stream} message={oldMsg} />);

    // 定格：仍执行中视觉 + 元信息不变（未随链推进改写为「已验收 / 18分 40秒」）
    expect(container.querySelector('button.bg-surface-active')).not.toBeNull();
    expect(container.querySelector('button.bg-status-success-tint')).toBeNull();
    expect(screen.getByText('12分 34秒 · 工具 5 次')).toBeInTheDocument();
    expect(screen.queryByText('18分 40秒')).not.toBeInTheDocument();
  });

  it('capture-on-flip：气泡在断开瞬间翻成 rolled，快照取那一刻的值（此后不更新）', () => {
    const oldMsg = makeMessage({ id: 'm-old', streamSessionId: 'pm-1', status: 'done' });
    const rollMsg = makeMessage({ id: 'm-roll', streamSessionId: 'pm-1#roll1', status: 'streaming' });
    const child = makeMessage({
      id: 'm-c1',
      sender: '@sub:server',
      streamSessionId: 'ss-1',
      parentStreamSessionId: 'pm-1',
      taskId: 't-1',
    });
    // 先回到「尚未断开」：会话里只有旧行 + 子链行（roll 行未到）
    useSessionStore.setState({
      messagesBySession: new Map([[oldMsg.sessionId, [makeAnchor(2, ['t-1']), oldMsg, child]]]),
    });
    useTaskStore.setState({
      tasks: [makeTask({ id: 't-1', status: 'in_progress', startedAt: NOW - 754_000 })],
    });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-1', makeLane({ taskId: 't-1', phase: 'active', toolCalls: 5 })]]),
    });
    const dispatch = makeDispatchSeg({ subStreamSessionId: 'ss-1', subAgentName: 'coder', status: 'executing' });
    const { container, rerender } = render(
      <AgentStreamBubble
        stream={makeStream({
          messageId: 'm-old',
          status: 'streaming',
          dispatches: [dispatch],
          segments: [{ kind: 'dispatch', ...dispatch }],
        })}
        message={oldMsg}
      />,
    );
    expect(container.querySelector('button.bg-surface-active')).not.toBeNull();

    // 断开瞬间：roll 行落库 + 本行终态化为 done → 快照此刻（active / 工具 5 次）
    act(() => {
      useSessionStore.setState({
        messagesBySession: new Map([[oldMsg.sessionId, [makeAnchor(2, ['t-1']), oldMsg, child, rollMsg]]]),
      });
    });
    const doneStream = makeStream({
      messageId: 'm-old',
      status: 'done',
      dispatches: [dispatch],
      segments: [{ kind: 'dispatch', ...dispatch }],
    });
    rerender(<AgentStreamBubble stream={doneStream} message={oldMsg} />);
    expect(screen.getByText('已收到你的补充，回应见下方')).toBeInTheDocument();

    // 翻转后链推进 → 快照不更新
    act(() => {
      useTaskStore.setState({
        tasks: [makeTask({ id: 't-1', status: 'completed', startedAt: NOW - 754_000, completedAt: NOW - 60_000 })],
      });
      useLaneStore.setState({
        laneStatusByTask: new Map([['t-1', makeLane({ taskId: 't-1', phase: 'terminal', toolCalls: 9 })]]),
      });
    });
    rerender(<AgentStreamBubble stream={doneStream} message={oldMsg} />);
    expect(container.querySelector('button.bg-surface-active')).not.toBeNull();
    expect(screen.getByText('12分 34秒 · 工具 5 次')).toBeInTheDocument();
  });

  it('对照：非 rolled（无 roll 行）气泡条目随链推进更新（accent → 已验收 success）', () => {
    const msg = makeMessage({ id: 'm-pm', streamSessionId: 'pm-1', status: 'streaming' });
    const child = makeMessage({
      id: 'm-c1',
      sender: '@sub:server',
      streamSessionId: 'ss-1',
      parentStreamSessionId: 'pm-1',
      taskId: 't-1',
    });
    useSessionStore.setState({ messagesBySession: new Map([[msg.sessionId, [msg, child]]]) });
    useTaskStore.setState({ tasks: [makeTask({ id: 't-1', status: 'in_progress' })] });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-1', makeLane({ taskId: 't-1', phase: 'active' })]]),
    });
    const dispatch = makeDispatchSeg({ subStreamSessionId: 'ss-1', subAgentName: 'coder', status: 'executing' });
    const stream = makeStream({
      messageId: 'm-pm',
      status: 'streaming',
      dispatches: [dispatch],
      segments: [{ kind: 'dispatch', ...dispatch }],
    });
    const { container, rerender } = render(<AgentStreamBubble stream={stream} message={msg} />);
    expect(container.querySelector('button.bg-surface-active')).not.toBeNull();
    act(() => {
      useTaskStore.setState({ tasks: [makeTask({ id: 't-1', status: 'completed' })] });
    });
    rerender(<AgentStreamBubble stream={stream} message={msg} />);
    // 未冻结 → 跟随链推进显示已验收（success）
    expect(container.querySelector('button.bg-status-success-tint')).not.toBeNull();
  });

  it('锁 9：等待被注入打断后条目仍显示执行中与耗时；链提交后（承接块 live）显示等待裁决', () => {
    const { oldMsg, rollMsg } = seedRolledSession();
    seedTwoChains();

    // 旧气泡（已被补充消息断开）：条目定格在断开时刻——执行中 + 耗时 + 工具次数
    const oldDispatch = makeDispatchSeg({ subStreamSessionId: 'ss-1', subAgentName: 'coder', status: 'executing' });
    const oldView = render(
      <AgentStreamBubble
        stream={makeStream({
          messageId: 'm-old',
          status: 'done',
          dispatches: [oldDispatch],
          segments: [{ kind: 'dispatch', ...oldDispatch }],
        })}
        message={oldMsg}
      />,
    );
    // 新气泡（#roll 后缀行）：承接块 live 视图（同一条链的第二个视图）
    const rollView = render(
      <AgentStreamBubble
        stream={makeStream({ messageId: 'm-roll', status: 'streaming', text: '收到，继续等。' })}
        message={rollMsg}
      />,
    );

    // ① 被打断 ≠ 已完成：原派发调用已返回，但链还在跑——条目仍显示执行中与耗时
    expect(within(oldView.container).getByText('已收到你的补充，回应见下方')).toBeInTheDocument();
    expect(oldView.container.querySelector('button.bg-surface-active')).not.toBeNull();
    expect(within(oldView.container).getByText('12分 34秒 · 工具 5 次')).toBeInTheDocument();

    // 承接块 live 同口径：断开时刻那条链仍未收口
    const coderEntry = (): HTMLElement => {
      const block = within(rollView.container).getByTestId('roll-carry-block');
      return within(block).getByText('coder').closest('button')!;
    };
    expect(coderEntry().className).toContain('bg-surface-active');
    expect(coderEntry().textContent).toContain('12分 34秒 · 工具 5 次');

    // ② 链提交（submitted = 已交付待队长裁决）→ 承接块条目翻「等待裁决」
    //    （CircleCheck + warning 色调；§9.2 label 不进 DOM，按图标/色调断）
    act(() => {
      useTaskStore.setState({
        tasks: [
          makeTask({
            id: 't-1',
            status: 'submitted',
            title: '为登录页补齐 E2E 断言',
            startedAt: NOW - 754_000,
            submittedAt: NOW - 60_000,
          }),
          makeTask({ id: 't-2', status: 'waiting_human', title: '梳理支付模块需求边界', startedAt: NOW - 492_000 }),
        ],
      });
      useLaneStore.setState({
        laneStatusByTask: new Map([
          // 终审 M-3：seed 必须带工具计数，否则 `not.toContain('工具')` 在
          // 「等待裁决不显示工具次数」回归时也恒过（恒 null 恒过 = 假锁）
          ['t-1', makeLane({ taskId: 't-1', phase: 'waiting_leader', toolCalls: 9 })],
          ['t-2', makeLane({ taskId: 't-2', phase: 'waiting_human' })],
        ]),
      });
    });
    expect(coderEntry().className).toContain('bg-status-warning-tint');
    expect(coderEntry().querySelector('svg.lucide-circle-check')).not.toBeNull();
    // 等待裁决只给耗时（P3-R11），耗时定格在 submittedAt 界点
    expect(coderEntry().textContent).toContain('11分 34秒');
    expect(coderEntry().textContent).not.toContain('工具');

    // 旧气泡仍定格（断开时刻的执行中），不随链提交改写
    expect(oldView.container.querySelector('button.bg-surface-active')).not.toBeNull();
    expect(within(oldView.container).getByText('12分 34秒 · 工具 5 次')).toBeInTheDocument();
  });

  it('P3-R15（终审 M-1）：rolled 旧气泡不渲染进度行（在途归新气泡承接块），非 rolled 行照常', () => {
    const { oldMsg } = seedRolledSession();
    seedTwoChains();
    const dispatch = makeDispatchSeg({ subStreamSessionId: 'ss-1', subAgentName: 'coder', status: 'executing' });
    const bubbleOf = (messageId: string, ssi: string, status: 'done' | 'streaming') => (
      <AgentStreamBubble
        stream={makeStream({
          messageId,
          status,
          dispatches: [dispatch],
          segments: [{ kind: 'dispatch', ...dispatch }],
        })}
        message={messageId === 'm-old' ? oldMsg : makeMessage({ id: messageId, streamSessionId: ssi, status })}
      />
    );
    // rolled 行：t-1 仍在途（进度行本会显示「等待 0/1 子任务完成」）——已定格的
    // 旧气泡不该再有一行活的在途播报（与新气泡承接块自相矛盾）
    const oldView = render(bubbleOf('m-old', 'pm-1', 'done'));
    expect(within(oldView.container).queryByText(/等待 \d+\/\d+ 子任务完成/)).toBeNull();
    oldView.unmount();

    // 对照：非 rolled 行同种子照常渲染进度行（同一派发段 / 同一在途链）
    const plainView = render(bubbleOf('m-plain', 'pm-9', 'streaming'));
    expect(within(plainView.container).getByText('等待 0/1 子任务完成')).toBeInTheDocument();
  });

  it('新气泡（#roll 后缀行）开头承接块：「继续等待 2 个子 agent」+ 条目重复视图 + live 更新；逐步收口后整块隐藏', () => {
    const { rollMsg } = seedRolledSession();
    seedTwoChains();
    const body = '收到，超时上限我会同步给 coder。';
    render(
      <AgentStreamBubble
        stream={makeStream({ messageId: 'm-roll', status: 'streaming', text: body })}
        message={rollMsg}
      />,
    );

    const block = screen.getByTestId('roll-carry-block');
    const line = screen.getByTestId('roll-carry-line');
    // 文案逐字（预览 D 组定值）+ N = 未闭合周期在途链数
    expect(line.textContent).toBe('继续等待 2 个子 agent');
    // Hourglass 12px + warning 色
    const icon = line.querySelector('svg.lucide-hourglass');
    expect(icon).not.toBeNull();
    expect(icon!.getAttribute('width')).toBe('12');
    expect(icon!.getAttribute('class')).toContain('text-status-warning');
    // 承接块位置：气泡开头（先于正文）
    const bodyEl = screen.getByText(body);
    expect(block.compareDocumentPosition(bodyEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 条目重复视图（live）：名/摘要来自旧气泡派发段反查 + 任务行 title
    expect(within(block).getByText('coder')).toBeInTheDocument();
    expect(within(block).getByText('req-analyst')).toBeInTheDocument();
    expect(within(block).getByText('为登录页补齐 E2E 断言')).toBeInTheDocument();
    expect(within(block).getByText('梳理支付模块需求边界')).toBeInTheDocument();
    // 承接块条目 live：t-1 执行中带工具次数
    expect(within(block).getByText('12分 34秒 · 工具 5 次')).toBeInTheDocument();

    // live 更新：工具数 5 → 6 即时反映（重复视图是 live，不是快照）
    act(() => {
      useLaneStore.setState({
        laneStatusByTask: new Map([
          ['t-1', makeLane({ taskId: 't-1', phase: 'active', toolCalls: 6 })],
          ['t-2', makeLane({ taskId: 't-2', phase: 'waiting_human' })],
        ]),
      });
    });
    expect(within(screen.getByTestId('roll-carry-block')).getByText('12分 34秒 · 工具 6 次')).toBeInTheDocument();

    // t-2 收口 → N=1，其条目离场
    act(() => {
      useTaskStore.setState({
        tasks: [
          makeTask({ id: 't-1', status: 'in_progress', title: '为登录页补齐 E2E 断言', startedAt: NOW - 754_000 }),
          makeTask({ id: 't-2', status: 'completed', title: '梳理支付模块需求边界', startedAt: NOW - 492_000 }),
        ],
      });
    });
    expect(screen.getByTestId('roll-carry-line').textContent).toBe('继续等待 1 个子 agent');
    expect(within(screen.getByTestId('roll-carry-block')).queryByText('req-analyst')).not.toBeInTheDocument();

    // 全部收口（N=0）→ 整块隐藏（P3-R4）
    act(() => {
      useTaskStore.setState({
        tasks: [
          makeTask({ id: 't-1', status: 'completed', title: '为登录页补齐 E2E 断言' }),
          makeTask({ id: 't-2', status: 'completed', title: '梳理支付模块需求边界' }),
        ],
      });
    });
    expect(screen.queryByTestId('roll-carry-block')).not.toBeInTheDocument();
    expect(screen.queryByText(/继续等待/)).not.toBeInTheDocument();
  });

  it('中间代承接行（双 roll）只给断开标注 + 定格条目，不渲染 live 承接块（评审 I-1：P3-R5 不冲突）', () => {
    const oldMsg = makeMessage({ id: 'm-old', streamSessionId: 'pm-1', status: 'done' });
    const midMsg = makeMessage({ id: 'm-mid', streamSessionId: 'pm-1#roll1', status: 'done' });
    const latestMsg = makeMessage({ id: 'm-latest', streamSessionId: 'pm-1#roll1#roll2', status: 'streaming' });
    const child = makeMessage({
      id: 'm-c1',
      sender: '@sub:server',
      streamSessionId: 'ss-1',
      parentStreamSessionId: 'pm-1',
      taskId: 't-1',
    });
    useSessionStore.setState({
      messagesBySession: new Map([
        [oldMsg.sessionId, [makeAnchor(2, ['t-1']), oldMsg, child, midMsg, latestMsg]],
      ]),
    });
    useTaskStore.setState({
      tasks: [makeTask({ id: 't-1', status: 'in_progress', title: '为登录页补齐 E2E 断言' })],
    });
    useLaneStore.setState({
      laneStatusByTask: new Map([['t-1', makeLane({ taskId: 't-1', phase: 'active', toolCalls: 5 })]]),
    });
    const dispatch = makeDispatchSeg({ subStreamSessionId: 'ss-1', subAgentName: 'coder', status: 'executing' });
    const midStream = makeStream({
      messageId: 'm-mid',
      status: 'done',
      dispatches: [dispatch],
      segments: [{ kind: 'dispatch', ...dispatch }],
    });

    // 中间代（a#roll1）：自身已被再滚 → 断开标注 + 定格条目，没有 live 承接块
    const { rerender } = render(<AgentStreamBubble stream={midStream} message={midMsg} />);
    expect(screen.getByText('已收到你的补充，回应见下方')).toBeInTheDocument();
    expect(screen.getByText('coder')).toBeInTheDocument();
    expect(screen.queryByTestId('roll-carry-block')).not.toBeInTheDocument();
    expect(screen.queryByText(/继续等待/)).not.toBeInTheDocument();

    // 最新代（a#roll1#roll2）：承接块在场且 N 不重复计数
    rerender(
      <AgentStreamBubble
        stream={makeStream({ messageId: 'm-latest', status: 'streaming', text: '继续' })}
        message={latestMsg}
      />,
    );
    expect(screen.getByTestId('roll-carry-line').textContent).toBe('继续等待 1 个子 agent');
  });

  it('承接块排除正文已渲染的链（P3-R13）：本行派发段含 t-1 → t-1 只在正文一份且不计入 N', () => {
    const { rollMsg } = seedRolledSession();
    seedTwoChains();
    const ownDispatch = makeDispatchSeg({
      subStreamSessionId: 'ss-1',
      subAgentName: 'coder',
      status: 'executing',
    });
    render(
      <AgentStreamBubble
        stream={makeStream({
          messageId: 'm-roll',
          status: 'streaming',
          dispatches: [ownDispatch],
          segments: [{ kind: 'dispatch', ...ownDispatch }],
        })}
        message={rollMsg}
      />,
    );
    // N = 承接块行数（t-2 一条）；正文已有的 t-1 不重复
    expect(screen.getByTestId('roll-carry-line').textContent).toBe('继续等待 1 个子 agent');
    const block = screen.getByTestId('roll-carry-block');
    expect(within(block).getByText('req-analyst')).toBeInTheDocument();
    expect(within(block).queryByText('coder')).not.toBeInTheDocument();
    // 同一气泡内 coder 只出现一次（正文条目）
    expect(screen.getAllByText('coder')).toHaveLength(1);
  });

  it('承接块位于气泡最开头（先于待办区与正文——brief「气泡开头」字面）', () => {
    const { rollMsg } = seedRolledSession();
    seedTwoChains();
    render(
      <AgentStreamBubble
        stream={makeStream({
          messageId: 'm-roll',
          status: 'streaming',
          text: '继续',
          todos: [{ id: 'td-1', subject: '补齐断言', status: 'in_progress' }],
        })}
        message={rollMsg}
      />,
    );
    const block = screen.getByTestId('roll-carry-block');
    const todoHeader = screen.getByText('任务');
    const bodyEl = screen.getByText('继续');
    expect(block.compareDocumentPosition(todoHeader) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(block.compareDocumentPosition(bodyEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('承接块起始即 N=0（未闭合周期链全收口）→ 整块不渲染（含标题行）', () => {
    const { rollMsg } = seedRolledSession();
    useTaskStore.setState({
      tasks: [
        makeTask({ id: 't-1', status: 'completed' }),
        makeTask({ id: 't-2', status: 'cancelled' }),
      ],
    });
    render(
      <AgentStreamBubble
        stream={makeStream({ messageId: 'm-roll', status: 'streaming', text: '继续' })}
        message={rollMsg}
      />,
    );
    expect(screen.queryByTestId('roll-carry-block')).not.toBeInTheDocument();
    expect(screen.queryByText(/继续等待/)).not.toBeInTheDocument();
  });

  it('段缺失（链无派发段可反查）→ 条目回落 TaskRow.title + assignee 名', () => {
    const { rollMsg } = seedRolledSession();
    const orphan = makeMessage({
      id: 'm-c3',
      sender: '@sub:server',
      streamSessionId: 'ss-3',
      parentStreamSessionId: 'pm-1',
      taskId: 't-3',
    });
    // 会话内加一条未被旧气泡段覆盖的链（t-3），并置入未闭合周期
    useSessionStore.setState({
      messagesBySession: new Map([
        [
          rollMsg.sessionId,
          [makeAnchor(2, ['t-3']), makeMessage({ id: 'm-old', streamSessionId: 'pm-1', status: 'done' }), orphan, rollMsg],
        ],
      ]),
    });
    useAgentStore.setState({ members: [makeMember({ instanceId: 'inst-x', agentName: 'req-analyst' })] });
    useTaskStore.setState({
      tasks: [
        makeTask({
          id: 't-3',
          status: 'waiting_human',
          title: '梳理支付模块需求边界',
          assigneeAgentId: 'inst-x',
          startedAt: NOW - 492_000,
        }),
      ],
    });
    render(
      <AgentStreamBubble
        stream={makeStream({ messageId: 'm-roll', status: 'streaming', text: '继续' })}
        message={rollMsg}
      />,
    );
    const block = screen.getByTestId('roll-carry-block');
    expect(screen.getByTestId('roll-carry-line').textContent).toBe('继续等待 1 个子 agent');
    expect(within(block).getByText('req-analyst')).toBeInTheDocument();
    expect(within(block).getByText('梳理支付模块需求边界')).toBeInTheDocument();
    expect(within(block).getByText('8分 12秒')).toBeInTheDocument();
  });

  it('错误路径：roll 行在场但无未闭合周期（锚点皆 closed / 无锚点）→ 承接块不渲染', () => {
    const { rollMsg } = seedRolledSession();
    useSessionStore.setState({
      messagesBySession: new Map([
        [
          rollMsg.sessionId,
          [
            makeAnchor(2, ['t-1', 't-2'], 'closed'),
            makeMessage({ id: 'm-old', streamSessionId: 'pm-1', status: 'done' }),
            rollMsg,
          ],
        ],
      ]),
    });
    useTaskStore.setState({
      tasks: [makeTask({ id: 't-1', status: 'in_progress' }), makeTask({ id: 't-2', status: 'in_progress' })],
    });
    render(
      <AgentStreamBubble
        stream={makeStream({ messageId: 'm-roll', status: 'streaming', text: '继续' })}
        message={rollMsg}
      />,
    );
    expect(screen.queryByTestId('roll-carry-block')).not.toBeInTheDocument();
  });

  it('二次滚动：a#roll1 行被再滚为 a#roll1#roll2 → 该行同样覆盖标注（两代前缀都在 rolled 集）', () => {
    const gen1 = makeMessage({ id: 'm-g1', streamSessionId: 'pm-1#roll1', status: 'done' });
    const gen2 = makeMessage({ id: 'm-g2', streamSessionId: 'pm-1#roll1#roll2', status: 'streaming' });
    useSessionStore.setState({ messagesBySession: new Map([[gen1.sessionId, [gen1, gen2]]]) });
    render(<AgentStreamBubble stream={makeStream({ messageId: 'm-g1', status: 'done', text: '第一代' })} message={gen1} />);
    expect(screen.getByText('已收到你的补充，回应见下方')).toBeInTheDocument();
    expect(screen.queryByText('已结束')).not.toBeInTheDocument();
  });

  it('无 roll 会话零影响：普通流式气泡无承接块、无覆盖文案', () => {
    const msg = makeMessage({ id: 'm-plain', streamSessionId: 'pm-9', status: 'streaming' });
    useSessionStore.setState({ messagesBySession: new Map([[msg.sessionId, [msg]]]) });
    render(
      <AgentStreamBubble
        stream={makeStream({ messageId: 'm-plain', status: 'streaming', text: '普通正文' })}
        message={msg}
      />,
    );
    expect(screen.queryByTestId('roll-carry-block')).not.toBeInTheDocument();
    expect(screen.queryByText(/继续等待/)).not.toBeInTheDocument();
    expect(screen.queryByText('已收到你的补充，回应见下方')).not.toBeInTheDocument();
    expect(screen.getByText('普通正文')).toBeInTheDocument();
  });
});

describe('AgentStreamBubble — 锁 12 存量会话呈现（§9.5：delegated 段 + 旧系统行）', () => {
  // MessageList 的滚动 effect 依赖 Element.scrollTo（jsdom 未实现）
  const origScrollTo = window.HTMLElement.prototype.scrollTo;

  beforeEach(() => {
    useStreamStore.setState({ streams: new Map() });
    useSessionStore.setState({ activeSessionId: null, messagesBySession: new Map() });
    useTaskStore.setState({ tasks: [] });
    useLaneStore.setState({ laneStatusByTask: new Map() });
    useAgentStore.setState({ members: [] });
    window.HTMLElement.prototype.scrollTo = () => {};
  });

  afterEach(() => {
    window.HTMLElement.prototype.scrollTo = origScrollTo;
    useStreamStore.setState({ streams: new Map() });
    useSessionStore.setState({ activeSessionId: null, messagesBySession: new Map() });
    useTaskStore.setState({ tasks: [] });
    useLaneStore.setState({ laneStatusByTask: new Map() });
    useAgentStore.setState({ members: [] });
  });

  it('含 delegated 段与旧系统行的历史会话（归档：无任务行）渲染不崩溃，旧行原样保留', () => {
    const sessionId = '!history:server';
    const oldMsg = makeMessage({
      id: 'm-hist',
      sessionId,
      sender: '@bot:server',
      body: '旧回合正文',
      status: 'done',
      streamSessionId: 'pm-old',
    });
    // 旧【dispatch 回执自动送达】过程行（P1 生产格式——SystemEventCard 首行结构化解析）
    const receiptRow = makeMessage({
      id: 'm-receipt',
      sessionId,
      sender: 'system',
      taskId: 'T-old',
      body: '【dispatch 回执自动送达】任务链 T-old（第 2 轮）已完成（工具调用 3 次）。\n登录页断言已补齐。',
    });
    // 旧【待验收】里程碑行
    const acceptRow = makeMessage({
      id: 'm-accept',
      sessionId,
      sender: 'system',
      taskId: 'T-old',
      body: '【待验收】任务链 T-old 已提交，等待验收',
    });
    useSessionStore.setState({
      activeSessionId: sessionId,
      messagesBySession: new Map([[sessionId, [oldMsg, receiptRow, acceptRow]]]),
    });

    // 历史流经真实聚合器重建（生产者→消费者契约，momo-test-rules 铁律 4）：
    // 旧 bg 委派（dispatch_bg:*）在流终态仍未收割 → delegated（仅历史数据）
    const events: MessageEventRow[] = [
      {
        id: 'e1',
        messageId: 'm-hist',
        seq: 1,
        eventType: 'tool_call_start',
        payload: {
          callId: 'b1',
          toolName: 'dispatch_bg:coder',
          args: { task: '后台复核登录页断言' },
          isDispatch: true,
          subStreamSessionId: 'ss-old',
          subAgentName: 'coder',
        },
        createdAt: 1,
      },
      { id: 'e2', messageId: 'm-hist', seq: 2, eventType: 'text_delta', payload: { text: '旧回合正文' }, createdAt: 2 },
      { id: 'e3', messageId: 'm-hist', seq: 3, eventType: 'final', payload: { status: 'done' }, createdAt: 3 },
    ];
    const historical = aggregateEvents(events);
    expect(historical.dispatches[0]!.status).toBe('delegated');
    useStreamStore.setState({
      streams: new Map([['m-hist', { ...historical, messageId: 'm-hist', startedAt: 1 }]]),
    });

    // 第一层：历史会话整体渲染不抛错（归档无任务行：反查 miss → 回落段状态）
    render(<MessageList />);

    // delegated → 「已派出」：Send 图标 + 中性行（§9.2 回落表；label 不进 DOM，
    // §9.1 行形态五段无状态文字位——按图标 + toneCls 断言）
    const sendIcon = document.querySelector('svg.lucide-send');
    expect(sendIcon).not.toBeNull();
    const entryRow = sendIcon!.closest('button')!;
    expect(entryRow.className).toContain('bg-surface-3 text-secondary');
    expect(entryRow.textContent).toContain('coder');

    // 旧系统行原样保留：回执行走既有结构化摘要，【待验收】行按正文前缀呈现
    expect(screen.getByText('子任务回执 · 已完成 · 第 2 轮 · 工具调用 3 次')).toBeInTheDocument();
    expect(screen.getByText(/【待验收】任务链 T-old 已提交，等待验收/)).toBeInTheDocument();
    // 回执行 body 数据面完整（展开可见原文——P3 未改写/未吞并旧系统行）
    fireEvent.click(screen.getByText('子任务回执 · 已完成 · 第 2 轮 · 工具调用 3 次'));
    expect(screen.getByText(/【dispatch 回执自动送达】任务链 T-old（第 2 轮）已完成/)).toBeInTheDocument();
  });
});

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
    expect(
      screen.getByText(/处理中 · 已调用工具 95 次（含子链 116）· 2 个子任务在途/),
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
