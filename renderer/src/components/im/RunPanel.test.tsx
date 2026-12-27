// renderer/src/components/im/RunPanel.test.tsx
//
// 运行面板 Dock 契约（C3 T2，spec §8.3）：协作会话专属挂载、周期分组
// （顶部进行中 + 历史折叠组）、链卡实时（lane-status live 值）、锚点联动
// 定位（run-panel.store 桥 → 滚动 + 1.6s 淡出高亮）、「只看运行中」过滤、
// 窄屏底部抽屉、快速会话隐藏。
// MessageBubble 桩化（链卡展开体另有 RunChainCard 套件锁同构路径）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import type { ImMessage, LaneStatus, TaskRow } from '../../ipc/types';
import type { MessageEventRow } from '../../ipc/types';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { useStreamStore, type StreamState } from '../../stores/stream.store';
import { aggregateEvents } from '../../lib/stream-aggregator';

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
const nameMapHolder: { map: Map<string, string> } = vi.hoisted(() => ({ map: new Map<string, string>() }));
vi.mock('../../lib/useBotNames', () => ({
  useBotNameMap: () => new Map(),
  // UX rev2 ③：链卡头 agent 名解析（instanceId → agentName）
  useAgentNameByInstance: () => nameMapHolder.map,
  // MessageFrame 的镜像头像解析（RunPanel 链卡展开体触达——桩恒 null 走哈希回落）
  useRemoteSenderAvatar: () => null,
}));
// UX rev2 ②：宽度域持久化走 browser settings（hook 内消费，桩化 IPC）
vi.mock('../../ipc/client', () => ({
  ipc: {
    browser: {
      getSettings: vi.fn().mockResolvedValue({ sidebarWidth: 350 }),
      updateSettings: vi.fn().mockResolvedValue(undefined),
    },
  },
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
    rowId: 1,
    ...overrides,
  };
}

function makeTask(
  id: string,
  status: TaskRow['status'],
  title = '实现登录页',
  overrides: Partial<TaskRow> = {},
): TaskRow {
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
    ...overrides,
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
  useRunPanelStore.setState({ focus: null });
  taskState.tasks = [];
  laneState.laneStatusByTask = new Map();
  useStreamStore.setState({ streams: new Map() });
});

describe('RunPanel 挂载门控', () => {
  it('协作会话（sessionType=collab）→ 渲染面板', () => {
    setCollabSession([anchorMsg('an-1', 1, ['T-a'], 'open')]);
    render(<RunPanel />);
    expect(screen.getByTestId('run-panel')).toBeInTheDocument();
  });

  // UX rev2 ④：宽度/折叠/窄屏抽屉语义上提 layout/RightDock（Dock 级）——
  // 本套件只锁内容体契约（门控/分组/链卡/联动）；宽度域见 use-dock-width.test，
  // Tab/折叠/抽屉形态见 RightDock.test

  it('UX rev2 ③：链卡头 = agent 名 · 标题（instanceId 经成员表解析）', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    taskState.tasks = [makeTask('T-a', 'in_progress', '审查 IAM 策略', { assigneeAgentId: 'inst-coder' })];
    nameMapHolder.map = new Map([['inst-coder', 'coder']]);
    setCollabSession([anchorMsg('an-1', 1, ['T-a'], 'open')]);
    render(<RunPanel />);
    const header = screen.getByTestId('run-chain-header');
    expect(header.textContent).toContain('coder');
    expect(header.textContent).toContain('审查 IAM 策略');
    expect(header.textContent).not.toContain('T-a');
  });

  it('UX rev2 bg 裁定修订：无锚点 + 本会话 dispatch 链（bg 派发）→ 未分组兜底组直出，「暂无周期」空态退场', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    taskState.tasks = [makeTask('T-bg1', 'in_progress', 'PSIS-A：Controller+DT'), makeTask('T-bg2', 'cancelled', 'PSIS-B：application DTO')];
    setCollabSession([makeMsg({ id: 'u1', sender: 'owner', body: '做检查' })]);
    render(<RunPanel />);
    const ungrouped = screen.getByTestId('run-cycle-ungrouped');
    expect(ungrouped.textContent).toContain('PSIS-A');
    expect(ungrouped.textContent).toContain('PSIS-B');
    expect(screen.queryByText('暂无周期')).not.toBeInTheDocument();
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

  it('单智能体任务执行会话 / 未选会话 → 不渲染', () => {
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

  it('团队任务执行会话（kind=task_execution、多成员，session_type=NULL）→ 渲染面板（2026-12-24 负责人反馈）', () => {
    sessionState.activeSessionId = 'ses-task-team';
    sessionState.sessions = [
      {
        id: 'ses-task-team',
        title: '任务 #T-077: 团队任务测试',
        kind: 'task_execution',
        sessionType: null,
        members: [{}, {}, {}, {}],
      },
    ];
    sessionState.messagesBySession = new Map([['ses-task-team', [anchorMsg('an-1', 1, ['T-a'], 'open')]]]);
    render(<RunPanel />);
    expect(screen.getByTestId('run-panel')).toBeInTheDocument();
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
    // 相对时间接线（formatAgoLabel 单源）：种 90s 前的 updatedAt → 「1 分钟前」
    //（格式分档细则由 relative-time.test.ts 锁；此处锁消费方真实接线）
    expect(counts.textContent).toContain('1 分钟前');
    // 最新事件一行 = 链内最新一条（sub-2）
    expect(screen.getByTestId('run-chain-latest').textContent).toContain('正在写测试用例');
  });

  it('链卡点击展开过程事件（RunChainCard 展开体渲染——MessageBubble 平铺）', () => {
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
    // msg-<id> 锚点在场（RunChainCard 为展开体每条事件行提供 `msg-<id>`——
    // TaskProgressButton「定位到消息」的 getElementById 查找键）
    expect(document.getElementById('msg-sub-1')).not.toBeNull();
  });

  it('受控展开（P3-R2）：用户手开手合同写 expandedChains——再点头行折叠回收拢态', () => {
    const chainRows = [
      makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-run', parentStreamSessionId: 's-pm', body: '子 agent 中间产出' }),
      makeMsg({ id: 'sub-2', sender: 'agent-sub', taskId: 'T-run2', parentStreamSessionId: 's-pm', body: '第二条链产出' }),
    ];
    setCollabSession([anchorMsg('an-1', 1, ['T-run', 'T-run2'], 'open'), ...chainRows]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲'), makeTask('T-run2', 'in_progress', '链乙')];
    render(<RunPanel />);
    const cardA = screen.getByTestId('run-chain-T-run');
    const cardB = screen.getByTestId('run-chain-T-run2');
    // 手开
    fireEvent.click(within(cardA).getByTestId('run-chain-header'));
    expect(within(cardA).getByTestId('run-chain-toggle')).toHaveAttribute('aria-expanded', 'true');
    expect(within(cardA).getByTestId('run-chain-body')).toBeInTheDocument();
    // 手合（同一 Set：删掉该 taskId）
    fireEvent.click(within(cardA).getByTestId('run-chain-header'));
    expect(within(cardA).getByTestId('run-chain-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(within(cardA).queryByTestId('run-chain-body')).not.toBeInTheDocument();
    // 多链互不影响（Task 5 顺带项：原注释如此但只种单链——补第二条链实证）
    fireEvent.click(within(cardA).getByTestId('run-chain-header'));
    fireEvent.click(within(cardB).getByTestId('run-chain-header'));
    expect(within(cardA).getByTestId('run-chain-body')).toBeInTheDocument();
    expect(within(cardB).getByTestId('run-chain-body')).toBeInTheDocument();
    // 收拢 A 只影响自身：B 保持展开
    fireEvent.click(within(cardA).getByTestId('run-chain-header'));
    expect(within(cardA).queryByTestId('run-chain-body')).not.toBeInTheDocument();
    expect(within(cardB).getByTestId('run-chain-body')).toBeInTheDocument();
  });

  it('定位目标不在 DOM（链卡与分组条皆缺）→ focus 即刻消费掉；「只看运行中」开关不再弹回（Task 5 顺带项）', () => {
    vi.useFakeTimers();
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      cb(0);
      return 0;
    }) as typeof window.requestAnimationFrame;
    try {
      // T-foreign 属其他会话（sourceSessionId 不匹配）→ 本面板永不渲染其链卡；
      // 且未分组组为空 → 链卡与分组条双缺（定位目标不在 DOM）
      setCollabSession([anchorMsg('an-2', 2, ['T-run'], 'open')]);
      taskState.tasks = [
        makeTask('T-run', 'in_progress', '链甲'),
        makeTask('T-foreign', 'completed', '其他会话的终态链', { sourceSessionId: 'ses-other' }),
      ];
      render(<RunPanel />);
      act(() => {
        useRunPanelStore.getState().focusChain('T-foreign', null);
      });
      // 旧实现早退不清 focus → 定位请求永久卡住；此处必须已消费
      expect(useRunPanelStore.getState().focus).toBeNull();
      // 卡住的 focus 会在任意依赖变化时重跑 effect：终态目标反复关掉过滤 → 开关弹回
      fireEvent.click(screen.getByRole('switch'));
      expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    } finally {
      vi.useRealTimers();
      window.requestAnimationFrame = origRaf;
    }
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

});

// ── C4：未分组链兜底组（周期会话中未被锚点覆盖的 dispatch 链）──────────────
describe('RunPanel 未分组兜底组', () => {
  it('周期会话：锚点外 dispatch 链（bg 链 / 锚点维护失败）→ 未分组组（历史组后）+ 链卡实时', () => {
    setCollabSession([
      anchorMsg('an-1', 1, ['T-h1'], 'closed'),
      summaryMsg('sm-1', 1),
      anchorMsg('an-2', 2, ['T-run'], 'open'),
      makeMsg({ id: 'bg-1', sender: 'agent-sub', taskId: 'T-bg', parentStreamSessionId: 's-pm', body: 'bg 链过程行' }),
    ]);
    taskState.tasks = [
      makeTask('T-h1', 'completed', '历史链'),
      makeTask('T-run', 'in_progress', '链甲'),
      makeTask('T-bg', 'in_progress', 'bg 链'),
    ];
    laneState.laneStatusByTask = new Map<string, LaneStatus>([
      ['T-bg', { sessionId: 'ses-collab', taskId: 'T-bg', toolCalls: 3, fileChanges: 1, phase: 'active', updatedAt: Date.now() }],
    ]);
    render(<RunPanel />);
    const ungrouped = screen.getByTestId('run-cycle-ungrouped');
    expect(ungrouped.textContent).toContain('未分组');
    expect(ungrouped.textContent).toContain('1 链');
    // 链卡实时：lane-status live 值照常推送（复用既有通道）
    expect(within(ungrouped).getByTestId('lane-phase').textContent).toBe('执行中');
    // 未分组组渲染在历史组之后（DOM 顺序）
    const body = screen.getByTestId('run-panel-body');
    const sections = within(body).getAllByTestId(/^run-cycle-/);
    expect(sections.map((s) => s.dataset.testid)).toEqual(['run-cycle-2', 'run-cycle-1', 'run-cycle-ungrouped']);
    // 未分组链过程行归链卡（展开体）
    fireEvent.click(within(ungrouped).getByTestId('run-chain-header'));
    expect(within(ungrouped).getByTestId('run-chain-body').textContent).toContain('bg 链过程行');
  });

  it('空不渲染：全部链被锚点覆盖 → 无未分组组', () => {
    setCollabSession([anchorMsg('an-1', 1, ['T-run'], 'open')]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲')];
    render(<RunPanel />);
    expect(screen.queryByTestId('run-cycle-ungrouped')).toBeNull();
  });

  it('跨会话隔离：同 workspace 其他会话的 dispatch 链不进本会话未分组组（sourceSessionId 过滤，空态兜底 executionSessionId）', () => {
    setCollabSession([
      anchorMsg('an-1', 1, ['T-run'], 'open'),
      makeMsg({ id: 'bg-a', sender: 'agent-sub', taskId: 'T-bg-a', parentStreamSessionId: 's-pm', body: 'A 会话 bg 链过程行' }),
    ]);
    taskState.tasks = [
      makeTask('T-run', 'in_progress', '链甲'),
      makeTask('T-bg-a', 'in_progress', 'A 会话 bg 链'),
      // 其他协作会话的派发链（sourceSessionId 指向他session）——workspace 级 store 泄漏源
      makeTask('T-bg-b', 'in_progress', 'B 会话 bg 链', { sourceSessionId: 'ses-other' }),
      // sourceSessionId 空态：兜底对照 executionSessionId 命中本会话 → 照常进兜底组
      makeTask('T-bg-c', 'in_progress', '空源会话 bg 链', { sourceSessionId: null, executionSessionId: 'ses-collab' }),
    ];
    render(<RunPanel />);
    const ungrouped = screen.getByTestId('run-cycle-ungrouped');
    expect(ungrouped.textContent).toContain('2 链');
    expect(within(ungrouped).getByText('A 会话 bg 链')).toBeInTheDocument();
    expect(within(ungrouped).getByText('空源会话 bg 链')).toBeInTheDocument();
    expect(within(ungrouped).queryByText('B 会话 bg 链')).not.toBeInTheDocument();
  });

  it('UX rev2 bg 裁定修订：无锚点会话的链进兜底组（原「非周期不设兜底组、暂无周期空态」的 spec §10 零迁移裁定经 1-3 实录推翻）；无链时才空态', () => {
    setCollabSession([
      makeMsg({ id: 'rc-1', sender: 'system', taskId: 'T-old', body: '【dispatch 回执自动送达】任务链 T-old（第 1 轮）已完成（工具调用 3 次）。' }),
    ]);
    taskState.tasks = [makeTask('T-old', 'completed', '旧泳道链')];
    render(<RunPanel />);
    // 无锚点但本会话有 dispatch 链 → 未分组兜底组（终态链照常入组）
    expect(screen.getByTestId('run-cycle-ungrouped').textContent).toContain('旧泳道链');
    expect(screen.queryByText('暂无周期')).not.toBeInTheDocument();
    expect(screen.queryByText('暂无运行链')).not.toBeInTheDocument();
  });

  it('空态口径：无锚点且无本会话链 → 「暂无运行链」', () => {
    setCollabSession([makeMsg({ id: 'u1', sender: 'owner', body: 'hello' })]);
    taskState.tasks = [];
    render(<RunPanel />);
    expect(screen.getByText('暂无运行链')).toBeInTheDocument();
  });

  it('B 软收口标记已退役（P4 清场）：兜底组全部链终态也不再显示「全部完成」', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    setCollabSession([makeMsg({ id: 'rc-1', sender: 'system', taskId: 'T-a', body: '【dispatch 回执自动送达】任务链 T-a（第 1 轮）已完成。' })]);
    // 原触发条件（全部终态的兜底组）下标记恒不存在——bg 链退役后失去触发
    // 场景，标记随评估备忘 §四 删除（历史会话不再有此状态标记，见 Task 2 报告）
    taskState.tasks = [makeTask('T-a', 'completed', 'A 包审查'), makeTask('T-b', 'cancelled', 'B 包审查')];
    render(<RunPanel />);
    // 前提自证：兜底组真实在场（两条终态链都入组）——否则下面的「不存在」
    // 断言在空面板上恒真，锁不出任何东西
    expect(screen.getByTestId('run-cycle-ungrouped')).toBeInTheDocument();
    // 不存在锁双口径：旧 testid 挂件 + 可见文案「全部完成」（防以新形态回潮）
    expect(screen.queryByTestId('ungrouped-all-done')).not.toBeInTheDocument();
    expect(screen.queryByText('全部完成')).not.toBeInTheDocument();
  });

  it('链级定位（C4）：focusChain → 面板滚动到链卡片并高亮（周期分组内链）', () => {
    vi.useFakeTimers();
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      cb(0);
      return 0;
    }) as typeof window.requestAnimationFrame;
    try {
      setCollabSession([anchorMsg('an-1', 1, ['T-h1', 'T-run2'], 'open')]);
      taskState.tasks = [makeTask('T-h1', 'in_progress', '链甲'), makeTask('T-run2', 'in_progress', '链乙')];
      render(<RunPanel />);
      act(() => {
        useRunPanelStore.getState().focusChain('T-run2', 1);
      });
      const card = screen.getByTestId('run-chain-T-run2');
      expect(card.className).toContain('run-cycle-hl');
      // 锁 9「定位后链卡展开」（§9.3）：定位同时自动展开链过程（expandedChains 写入）
      expect(within(card).getByTestId('run-chain-body')).toBeInTheDocument();
      // 邻链不展开也不高亮（定位目标唯一）
      const neighbor = screen.getByTestId('run-chain-T-h1');
      expect(neighbor.className).not.toContain('run-cycle-hl');
      expect(within(neighbor).queryByTestId('run-chain-body')).not.toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(1700);
      });
      expect(screen.getByTestId('run-chain-T-run2').className).not.toContain('run-cycle-hl');
      // 高亮淡出不影响展开态（展开是用户区状态，不是短时高亮）
      expect(within(screen.getByTestId('run-chain-T-run2')).getByTestId('run-chain-body')).toBeInTheDocument();
      expect(useRunPanelStore.getState().focus).toBeNull();
    } finally {
      vi.useRealTimers();
      window.requestAnimationFrame = origRaf;
    }
  });

  it('链级定位历史组链：先展开所属历史组，再定位链卡（同步 rAF 时序下回退分组条）', () => {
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
      ]);
      taskState.tasks = [makeTask('T-h1', 'completed', '历史链')];
      render(<RunPanel />);
      // 历史组默认折叠——链级定位 effect 先展开所属组
      act(() => {
        useRunPanelStore.getState().focusChain('T-h1', 1);
      });
      // 展开已生效（链卡进入 DOM）
      expect(screen.getByTestId('run-chain-T-h1')).toBeInTheDocument();
      expect(useRunPanelStore.getState().focus).toBeNull();
      // 链卡不在 DOM 的边缘（链已归档/簿记行外）：回退滚动到分组条
      act(() => {
        useRunPanelStore.getState().focusChain('T-missing', 1);
      });
      expect(screen.getByTestId('run-cycle-1').className).toContain('run-cycle-hl');
      expect(useRunPanelStore.getState().focus).toBeNull();
      // 展开后的历史组链卡：直接定位高亮（无展开竞态）
      act(() => {
        useRunPanelStore.getState().focusChain('T-h1', 1);
      });
      expect(screen.getByTestId('run-chain-T-h1').className).toContain('run-cycle-hl');
      expect(useRunPanelStore.getState().focus).toBeNull();
    } finally {
      vi.useRealTimers();
      window.requestAnimationFrame = origRaf;
    }
  });

  it('链级定位未分组兜底链（cycleNo=null）：自动展开 + 卡片高亮（§9.3）', () => {
    vi.useFakeTimers();
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      cb(0);
      return 0;
    }) as typeof window.requestAnimationFrame;
    try {
      setCollabSession([makeMsg({ id: 'rc-1', sender: 'system', taskId: 'T-bg', body: '回执' })]);
      taskState.tasks = [makeTask('T-bg', 'in_progress', 'bg 链')];
      render(<RunPanel />);
      act(() => {
        useRunPanelStore.getState().focusChain('T-bg', null);
      });
      const card = screen.getByTestId('run-chain-T-bg');
      expect(card.className).toContain('run-cycle-hl');
      expect(within(card).getByTestId('run-chain-body')).toBeInTheDocument();
      expect(useRunPanelStore.getState().focus).toBeNull();
    } finally {
      vi.useRealTimers();
      window.requestAnimationFrame = origRaf;
    }
  });

  it('「只看运行中」开着 + 终态目标链：定位前自动关过滤并展开链卡（§9.3 先关）', () => {
    vi.useFakeTimers();
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      cb(0);
      return 0;
    }) as typeof window.requestAnimationFrame;
    try {
      setCollabSession([anchorMsg('an-1', 1, ['T-run', 'T-done'], 'open')]);
      taskState.tasks = [makeTask('T-run', 'in_progress', '链甲'), makeTask('T-done', 'completed', '链乙')];
      render(<RunPanel />);
      // 开过滤：终态链隐藏
      fireEvent.click(screen.getByRole('switch'));
      expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
      expect(screen.queryByText('链乙')).not.toBeInTheDocument();
      act(() => {
        useRunPanelStore.getState().focusChain('T-done', 1);
      });
      // 定位前先关「只看运行中」：终态链重新可见（否则定位目标不在 DOM）
      expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
      expect(screen.getByText('链乙')).toBeInTheDocument();
      // 且链卡自动展开（同步 rAF 桩下 DOM 查找先于状态提交——本用例锁可见 + 展开，
      // 高亮目标查找由上方非过滤用例锁）
      expect(within(screen.getByTestId('run-chain-T-done')).getByTestId('run-chain-body')).toBeInTheDocument();
      expect(useRunPanelStore.getState().focus).toBeNull();
    } finally {
      vi.useRealTimers();
      window.requestAnimationFrame = origRaf;
    }
  });

  it('「只看运行中」开着 + 非终态目标链：过滤保持不动（只对终态目标先关）', () => {
    vi.useFakeTimers();
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      cb(0);
      return 0;
    }) as typeof window.requestAnimationFrame;
    try {
      setCollabSession([anchorMsg('an-1', 1, ['T-run', 'T-done'], 'open')]);
      taskState.tasks = [makeTask('T-run', 'in_progress', '链甲'), makeTask('T-done', 'completed', '链乙')];
      render(<RunPanel />);
      fireEvent.click(screen.getByRole('switch'));
      act(() => {
        useRunPanelStore.getState().focusChain('T-run', 1);
      });
      expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
      expect(screen.queryByText('链乙')).not.toBeInTheDocument();
      expect(screen.getByTestId('run-chain-body')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      window.requestAnimationFrame = origRaf;
    }
  });
});

// ── 回执行进对话流（spec 2026-11-26-autonomous-leader-continuous-reply §7.8）：
// 带合法结构化标记的回执行从此是顶层行（进对话流）——本用例锁它**仍留在链卡
// body**（顶层口径变化后链卡收集条件同步豁免回执行，运行面板承载不回退）。
describe('RunPanel 回执行标记口径', () => {
  it('回执行进对话流后仍留在链卡 body', () => {
    setCollabSession([
      makeMsg({
        id: 'rc-meta',
        sender: 'system',
        taskId: 'T-meta',
        body: '【dispatch 回执自动送达】任务链 T-meta（第 1 轮）已完成。',
        contextJson: '{"kind":"receipt","taskId":"T-meta","round":1,"status":"completed"}',
      }),
    ]);
    taskState.tasks = [makeTask('T-meta', 'completed', '带标记链')];
    render(<RunPanel />);
    const ungrouped = screen.getByTestId('run-cycle-ungrouped');
    // 展开链卡（既有链卡用例的查询方式：fireEvent 点头行 → run-chain-body 在场）
    fireEvent.click(within(ungrouped).getByTestId('run-chain-header'));
    expect(within(ungrouped).getByTestId('run-chain-body').textContent).toContain(
      '任务链 T-meta（第 1 轮）已完成',
    );
  });
});

// ── P2 停止切片 Task 2：user_ended 变体标签（预览 D 组钉死值）──────────────
describe('RunPanel 汇总变体标签（P2 停止切片 Task 2）', () => {
  it('user_ended 历史组标签「用户停止」（旧「用户结束」退役）；interrupted verdict 卡照常配对渲染', () => {
    setCollabSession([
      anchorMsg('an-1', 1, ['T-h1'], 'closed'),
      makeMsg({
        id: 'sm-stop',
        eventType: 'cycle_summary',
        body: JSON.stringify({
          cycleNo: 1,
          variant: 'user_ended',
          verdicts: [{ taskId: 'T-h1', outcome: 'interrupted', note: '已中断（用户停止）' }],
          conclusion: '周期 #1 由用户停止——1 条链：0 验收 / 0 驳回 / 0 升级人工 / 1 已中断。',
        }),
      }),
    ]);
    taskState.tasks = [makeTask('T-h1', 'cancelled', '被停链')];
    render(<RunPanel />);
    const hist = screen.getByTestId('run-cycle-1');
    expect(hist.textContent).toContain('周期 #1');
    expect(hist.textContent).toContain('用户停止');
    expect(hist.textContent).not.toContain('用户结束');
  });

  it('normal 变体标签不受影响（「正常收尾」照旧——文案统一只动 user_ended）', () => {
    setCollabSession([
      anchorMsg('an-1', 1, ['T-h1'], 'closed'),
      summaryMsg('sm-1', 1),
    ]);
    taskState.tasks = [makeTask('T-h1', 'completed', '历史链')];
    render(<RunPanel />);
    expect(screen.getByTestId('run-cycle-1').textContent).toContain('正常收尾');
  });
});

// === 运行面板链卡：委派任务书与追问行（2026-12-10） ===
function seedDispatchSegments(
  entries: Array<{ messageId: string; task: string; subStreamSessionId: string }>,
): void {
  const streams = new Map<string, StreamState>();
  for (const e of entries) {
    const events: MessageEventRow[] = [{
      id: `e-${e.messageId}`,
      messageId: e.messageId,
      seq: 1,
      eventType: 'tool_call_start',
      payload: {
        callId: `c-${e.messageId}`,
        toolName: 'dispatch:coder',
        isDispatch: true,
        subStreamSessionId: e.subStreamSessionId,
        subAgentName: 'coder',
        args: { task: e.task },
      },
      createdAt: 1,
    }];
    streams.set(e.messageId, { ...aggregateEvents(events), messageId: e.messageId, startedAt: 1 });
  }
  useStreamStore.setState({ streams });
}

describe('RunPanel 链卡任务书与追问行', () => {
  it('展开链卡显示父流派发段的任务书原文', () => {
    setCollabSession([
      anchorMsg('an-1', 1, ['T-run'], 'open'),
      makeMsg({ id: 'pm-1', sender: 'agent-pm', body: '' }),
      makeMsg({
        id: 'sub-1', sender: 'agent-sub', taskId: 'T-run', streamSessionId: 'ss-1',
        parentStreamSessionId: 's-pm', body: '子 agent 首条',
      }),
    ]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲')];
    seedDispatchSegments([{ messageId: 'pm-1', task: '完整任务书正文\n第二段细节。', subStreamSessionId: 'ss-1' }]);
    render(<RunPanel />);
    fireEvent.click(screen.getByTestId('run-chain-toggle'));
    expect(screen.getByTestId('run-chain-brief-body').textContent).toContain('完整任务书正文');
    expect(screen.getByTestId('run-chain-brief-body').textContent).toContain('第二段细节');
  });

  it('取不到任务书 → 回退标题并提示', () => {
    setCollabSession([anchorMsg('an-1', 1, ['T-run'], 'open')]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲')];
    render(<RunPanel />);
    fireEvent.click(screen.getByTestId('run-chain-toggle'));
    expect(screen.getByTestId('run-chain-brief-missing').textContent).toContain('完整任务书不可用');
    expect(screen.getByTestId('run-chain-brief-missing').textContent).toContain('链甲');
  });

  it('派发段晚到（先渲染后 hydrate）→ 不重开面板也出现任务书', () => {
    setCollabSession([
      anchorMsg('an-1', 1, ['T-run'], 'open'),
      makeMsg({ id: 'pm-1', sender: 'agent-pm', body: '' }),
      makeMsg({
        id: 'sub-1', sender: 'agent-sub', taskId: 'T-run', streamSessionId: 'ss-1',
        parentStreamSessionId: 's-pm', body: '子 agent 首条',
      }),
    ]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲')];
    render(<RunPanel />);
    fireEvent.click(screen.getByTestId('run-chain-toggle'));
    expect(screen.getByTestId('run-chain-brief-missing')).toBeInTheDocument();
    act(() => seedDispatchSegments([{ messageId: 'pm-1', task: '迟到的任务书', subStreamSessionId: 'ss-1' }]));
    expect(screen.getByTestId('run-chain-brief-body').textContent).toContain('迟到的任务书');
  });

  it('追问行按时间顺序夹在过程行之间', () => {
    const followup = makeMsg({
      id: 'f1', sender: 'system', taskId: 'T-run', parentStreamSessionId: 's-pm', body: '追加要求：补测试',
    });
    setCollabSession([
      anchorMsg('an-1', 1, ['T-run'], 'open'),
      makeMsg({
        id: 'sub-1', sender: 'agent-sub', taskId: 'T-run', parentStreamSessionId: 's-pm', body: '第一轮输出',
      }),
      followup,
      makeMsg({
        id: 'sub-2', sender: 'agent-sub', taskId: 'T-run', parentStreamSessionId: 's-pm', body: '第二轮输出',
      }),
    ]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲')];
    render(<RunPanel />);
    fireEvent.click(screen.getByTestId('run-chain-toggle'));
    const body = screen.getByTestId('run-chain-body').textContent ?? '';
    expect(body.indexOf('第一轮输出')).toBeLessThan(body.indexOf('追加要求：补测试'));
    expect(body.indexOf('追加要求：补测试')).toBeLessThan(body.indexOf('第二轮输出'));
    expect(screen.getByTestId('run-chain-followup-body').textContent).toContain('追加要求：补测试');
  });

  it('两条链各自显示自己的任务书，不串用', () => {
    setCollabSession([
      anchorMsg('an-1', 1, ['T-a', 'T-b'], 'open'),
      makeMsg({ id: 'pm-a', sender: 'agent-pm' }),
      makeMsg({ id: 'pm-b', sender: 'agent-pm' }),
      makeMsg({
        id: 'sub-a', sender: 'agent-sub', taskId: 'T-a', streamSessionId: 'ss-a', parentStreamSessionId: 's-pm',
      }),
      makeMsg({
        id: 'sub-b', sender: 'agent-sub', taskId: 'T-b', streamSessionId: 'ss-b', parentStreamSessionId: 's-pm',
      }),
    ]);
    taskState.tasks = [makeTask('T-a', 'in_progress', '链甲'), makeTask('T-b', 'in_progress', '链乙')];
    seedDispatchSegments([
      { messageId: 'pm-a', task: '任务书 A', subStreamSessionId: 'ss-a' },
      { messageId: 'pm-b', task: '任务书 B', subStreamSessionId: 'ss-b' },
    ]);
    render(<RunPanel />);
    const cardA = screen.getByTestId('run-chain-T-a');
    const cardB = screen.getByTestId('run-chain-T-b');
    fireEvent.click(within(cardA).getByTestId('run-chain-toggle'));
    fireEvent.click(within(cardB).getByTestId('run-chain-toggle'));
    expect(within(cardA).getByTestId('run-chain-brief-body').textContent).toContain('任务书 A');
    expect(within(cardB).getByTestId('run-chain-brief-body').textContent).toContain('任务书 B');
  });
});

