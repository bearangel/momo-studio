// renderer/src/components/im/RunPanel.test.tsx
//
// 运行面板 Dock 契约（C3 T2，spec §8.3）：协作会话专属挂载、周期分组
// （顶部进行中 + 历史折叠组）、链卡实时（lane-status live 值）、锚点联动
// 定位（run-panel.store 桥 → 滚动 + 1.6s 淡出高亮）、「只看运行中」过滤、
// 窄屏底部抽屉、快速会话隐藏。
// MessageBubble 桩化（链卡展开体另有 LaneBlock 套件锁同构路径）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { ImMessage, LaneStatus, TaskRow } from '../../ipc/types';
import { useRunPanelStore } from '../../stores/run-panel.store';

const { sessionState, taskState, laneState } = vi.hoisted(() => ({
  sessionState: {
    activeSessionId: 'ses-collab' as string | null,
    sessions: [] as Array<{ id: string; title: string; kind: string; sessionType: string | null; members: unknown[] }>,
    messagesBySession: new Map<string, ImMessage[]>(),
  },
  taskState: { tasks: [] as TaskRow[] },
  laneState: { laneStatusByTask: new Map<string, LaneStatus>() },
}));

vi.mock('../../stores/session.store', () => ({
  useSessionStore: (selector: (s: typeof sessionState) => unknown) => selector(sessionState),
}));
vi.mock('../../stores/task.store', () => ({
  useTaskStore: (selector: (s: typeof taskState) => unknown) => selector(taskState),
}));
vi.mock('../../stores/lane.store', () => ({
  useLaneStore: (selector: (s: typeof laneState) => unknown) => selector(laneState),
}));
vi.mock('../../lib/useBotNames', () => ({
  useBotNameMap: () => new Map(),
}));
vi.mock('./MessageBubble', () => ({
  MessageBubble: ({ message }: { message: ImMessage }) => (
    <div data-testid="bubble" data-msg-id={message.id}>{message.body}</div>
  ),
}));

import { RunPanel } from './RunPanel';

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-collab',
    sender: 'system',
    body: '',
    eventType: 'm.room.message',
    streamSessionId: null,
    parentStreamSessionId: null,
    segmentOf: null,
    segmentIndex: null,
    status: 'done',
    source: 'local',
    workspaceId: null,
    taskId: null,
    contextJson: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function makeTask(id: string, status: TaskRow['status'], title = '实现登录页'): TaskRow {
  return {
    id,
    workspaceId: 'ws-1',
    title,
    description: '',
    status,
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
  };
}

function anchorMsg(id: string, cycleNo: number, taskIds: string[], status: 'open' | 'closed'): ImMessage {
  return makeMsg({ id, eventType: 'cycle_anchor', body: JSON.stringify({ cycleNo, taskIds, status }) });
}

function summaryMsg(id: string, cycleNo: number): ImMessage {
  return makeMsg({
    id,
    eventType: 'cycle_summary',
    body: JSON.stringify({
      cycleNo,
      variant: 'normal',
      verdicts: [{ taskId: 'T-h1', outcome: 'accepted', note: '验收通过' }],
      conclusion: `周期 #${cycleNo} 正常收尾`,
    }),
  });
}

function setCollabSession(messages: ImMessage[]): void {
  sessionState.activeSessionId = 'ses-collab';
  sessionState.sessions = [
    { id: 'ses-collab', title: '协作会话', kind: 'chat', sessionType: 'collab', members: [{}] },
  ];
  sessionState.messagesBySession = new Map([['ses-collab', messages]]);
}

beforeEach(() => {
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.HTMLElement.prototype.scrollTo = () => {};
  // jsdom 默认 innerWidth=1024（< 1100 阈值）——宽屏用例统一抬到 1280；
  // 窄屏用例自行覆写（configurable: true 保证可覆写）
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
  useRunPanelStore.setState({ collapsed: false, focus: null });
  taskState.tasks = [];
  laneState.laneStatusByTask = new Map();
});

describe('RunPanel 挂载门控', () => {
  it('协作会话（sessionType=collab）→ 渲染面板', () => {
    setCollabSession([anchorMsg('an-1', 1, ['T-a'], 'open')]);
    render(<RunPanel />);
    expect(screen.getByTestId('run-panel')).toBeInTheDocument();
  });

  it('快速会话不渲染面板（spec §8.3）', () => {
    sessionState.activeSessionId = 'ses-quick';
    sessionState.sessions = [
      { id: 'ses-quick', title: '快速会话', kind: 'chat', sessionType: 'quick', members: [{}] },
    ];
    sessionState.messagesBySession = new Map([['ses-quick', []]]);
    const { container } = render(<RunPanel />);
    expect(container.querySelector('[data-testid="run-panel"]')).toBeNull();
    expect(screen.queryByTestId('run-panel-collapsed')).toBeNull();
  });

  it('任务执行会话 / 未选会话 → 不渲染', () => {
    sessionState.activeSessionId = 'ses-task';
    sessionState.sessions = [
      { id: 'ses-task', title: '执行会话', kind: 'task_execution', sessionType: null, members: [{}] },
    ];
    sessionState.messagesBySession = new Map([['ses-task', []]]);
    const { container, rerender } = render(<RunPanel />);
    expect(container.querySelector('[data-testid="run-panel"]')).toBeNull();
    sessionState.activeSessionId = null;
    rerender(<RunPanel />);
    expect(container.querySelector('[data-testid="run-panel"]')).toBeNull();
  });
});

describe('RunPanel 周期分组与链卡', () => {
  it('顶部=进行中周期分组（锚点行数据链卡片）；历史周期折叠组标题（cycle_summary 驱动）', () => {
    setCollabSession([
      summaryMsg('sm-1', 1),
      anchorMsg('an-1', 1, ['T-h1'], 'closed'),
      anchorMsg('an-2', 2, ['T-run', 'T-done'], 'open'),
    ]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲'), makeTask('T-done', 'completed', '链乙')];
    render(<RunPanel />);
    // 进行中分组
    const open = screen.getByTestId('run-cycle-2');
    expect(open).toBeInTheDocument();
    expect(open.textContent).toContain('进行中');
    // 进行中分组的链卡（TaskChip 短标题在场）
    expect(screen.getByText('链甲')).toBeInTheDocument();
    expect(screen.getByText('链乙')).toBeInTheDocument();
    // 历史分组标题在场（默认折叠——链过程不可见但组标题可见）
    const hist = screen.getByTestId('run-cycle-1');
    expect(hist).toBeInTheDocument();
    expect(hist.textContent).toContain('周期 #1');
  });

  it('链卡实时：lane-status live 值渲染 phase 徽标 + 调用数 + 最新事件一行', () => {
    const chainRows = [
      makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-run', parentStreamSessionId: 's-pm', body: '子 agent 首条流' }),
      makeMsg({ id: 'sub-2', sender: 'agent-sub', taskId: 'T-run', parentStreamSessionId: 's-pm', body: '正在写测试用例' }),
    ];
    setCollabSession([anchorMsg('an-1', 1, ['T-run'], 'open'), ...chainRows]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲')];
    laneState.laneStatusByTask = new Map<string, LaneStatus>([
      ['T-run', { sessionId: 'ses-collab', taskId: 'T-run', toolCalls: 9, fileChanges: 4, phase: 'active', updatedAt: Date.now() - 90_000 }],
    ]);
    render(<RunPanel />);
    expect(screen.getByTestId('lane-phase').textContent).toBe('执行中');
    const counts = screen.getByTestId('lane-counts');
    expect(counts.textContent).toContain('9');
    expect(counts.textContent).toContain('4');
    // 最新事件一行 = 链内最新一条（sub-2）
    expect(screen.getByTestId('run-chain-latest').textContent).toContain('正在写测试用例');
  });

  it('链卡点击展开过程事件（LaneBlock body 逻辑迁移——MessageBubble 平铺）', () => {
    const chainRows = [
      makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-run', parentStreamSessionId: 's-pm', body: '子 agent 中间产出' }),
    ];
    setCollabSession([anchorMsg('an-1', 1, ['T-run'], 'open'), ...chainRows]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲')];
    render(<RunPanel />);
    expect(screen.queryByTestId('run-chain-body')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('run-chain-header'));
    expect(screen.getByTestId('run-chain-body')).toBeInTheDocument();
    expect(screen.getByText('子 agent 中间产出')).toBeInTheDocument();
  });

  it('「只看运行中」过滤：开 → 终态链卡隐藏、空分组隐藏', () => {
    setCollabSession([
      anchorMsg('an-2', 2, ['T-run', 'T-done'], 'open'),
    ]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲'), makeTask('T-done', 'completed', '链乙')];
    render(<RunPanel />);
    expect(screen.getByText('链乙')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch'));
    expect(screen.queryByText('链乙')).not.toBeInTheDocument();
    expect(screen.getByText('链甲')).toBeInTheDocument();
    // 再关 → 恢复
    fireEvent.click(screen.getByRole('switch'));
    expect(screen.getByText('链乙')).toBeInTheDocument();
  });

  it('锚点联动：focusCycle → 面板滚动到对应周期分组并高亮（1.6s 淡出）', () => {
    // 先装假时钟再覆写 rAF（vi.useFakeTimers 会替换 window.requestAnimationFrame，
    // 顺序颠倒会把覆写冲掉）；rAF 即时化让双 rAF 确定性触发，setTimeout 交假时钟
    vi.useFakeTimers();
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      cb(0);
      return 0;
    }) as typeof window.requestAnimationFrame;
    try {
      setCollabSession([
        anchorMsg('an-1', 1, ['T-h1'], 'closed'),
        summaryMsg('sm-1', 1),
        anchorMsg('an-2', 2, ['T-run'], 'open'),
      ]);
      taskState.tasks = [makeTask('T-run', 'in_progress', '链甲')];
      render(<RunPanel />);
      act(() => {
        useRunPanelStore.getState().focusCycle(1);
      });
      const group = screen.getByTestId('run-cycle-1');
      expect(group.className).toContain('run-cycle-hl');
      // 1.6s 后淡出移除
      act(() => {
        vi.advanceTimersByTime(1700);
      });
      expect(screen.getByTestId('run-cycle-1').className).not.toContain('run-cycle-hl');
      // 定位请求已清（防重复消费）
      expect(useRunPanelStore.getState().focus).toBeNull();
    } finally {
      vi.useRealTimers();
      window.requestAnimationFrame = origRaf;
    }
  });

  it('折叠态：collapsed → 细条 + 展开按钮；锚点点击自动展开', () => {
    setCollabSession([anchorMsg('an-1', 1, ['T-a'], 'open')]);
    useRunPanelStore.setState({ collapsed: true });
    render(<RunPanel />);
    const strip = screen.getByTestId('run-panel-collapsed');
    expect(strip).toBeInTheDocument();
    expect(screen.queryByTestId('run-cycle-1')).not.toBeInTheDocument();
    // 桥定位强制展开（focusCycle 语义）
    act(() => {
      useRunPanelStore.getState().focusCycle(1);
    });
    expect(screen.getByTestId('run-cycle-1')).toBeInTheDocument();
  });
});

describe('RunPanel 窄屏抽屉', () => {
  afterEach(() => {
    // 还原宽屏基准（beforeEach 会重设 1280，此处显式复位防后续套件读到 900）
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
  });

  it('窄屏 <1100px → 底部抽屉形态（data-mode=drawer）', () => {
    Object.defineProperty(window, 'innerWidth', { value: 900, configurable: true });
    window.dispatchEvent(new Event('resize'));
    setCollabSession([anchorMsg('an-1', 1, ['T-a'], 'open')]);
    render(<RunPanel />);
    expect(screen.getByTestId('run-panel').dataset.mode).toBe('drawer');
  });

  it('宽屏 → 右侧 Dock 形态（data-mode=dock）', () => {
    setCollabSession([anchorMsg('an-1', 1, ['T-a'], 'open')]);
    render(<RunPanel />);
    expect(screen.getByTestId('run-panel').dataset.mode).toBe('dock');
  });

  it('resize 跨阈值 → 形态切换（resize 监听）', () => {
    setCollabSession([anchorMsg('an-1', 1, ['T-a'], 'open')]);
    render(<RunPanel />);
    expect(screen.getByTestId('run-panel').dataset.mode).toBe('dock');
    // 原生 resize 事件外的 setState 走微任务批处理——act 内派发并冲刷
    act(() => {
      Object.defineProperty(window, 'innerWidth', { value: 800, configurable: true });
      window.dispatchEvent(new Event('resize'));
    });
    expect(screen.getByTestId('run-panel').dataset.mode).toBe('drawer');
  });
});
