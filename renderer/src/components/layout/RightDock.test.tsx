// renderer/src/components/layout/RightDock.test.tsx
//
// 右侧 Dock 契约（UX rev2 ④，预览方案 1）：浏览器 + 运行共用一条右侧
// Dock——Tab 条（运行 tab 只在协作会话与协作型任务执行会话出现——多成员/团队执行会话；有进行中周期显示活跃点）、
// 会话切换自动选 tab（协作 + open 周期 → 运行；否则浏览器）、用户手动
// 切 tab 的会话级 touched 记忆、focusChain 联动切运行 tab、expandHint
// 联动切浏览器 tab、collapsed 细条、宽度域接线。
// BrowserSidebar / RunPanelBody 桩化（各自另有套件）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { ImMessage } from '../../ipc/types';
import { useRightDockStore } from '../../stores/right-dock.store';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { useBrowserVisibilityStore } from '../../stores/browser-visibility.store';

const { sessionState, taskState } = vi.hoisted(() => ({
  sessionState: {
    activeSessionId: 'ses-collab' as string | null,
    sessions: [] as Array<{
      id: string;
      workspaceId: string;
      title: string;
      kind: string;
      sessionType: string | null;
      members: unknown[];
    }>,
    messagesBySession: new Map<string, ImMessage[]>(),
  },
  taskState: { tasks: [] as import('../../ipc/types').TaskRow[] },
}));

vi.mock('../../stores/session.store', () => ({
  useSessionStore: (selector: (s: typeof sessionState) => unknown) => selector(sessionState),
}));
vi.mock('../../stores/task.store', () => ({
  useTaskStore: (selector: (s: typeof taskState) => unknown) => selector(taskState),
}));
vi.mock('../workspace/BrowserSidebar', () => ({
  BrowserSidebar: ({ onReveal }: { onReveal?: () => void }) => (
    <div data-testid="mock-browser" data-reveal={onReveal !== undefined ? 'on' : 'off'} />
  ),
}));
vi.mock('../im/RunPanel', () => ({
  RunPanelBody: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="mock-run-panel" data-session={sessionId} />
  ),
}));
vi.mock('../../lib/use-dock-width', () => ({
  useDockWidth: () => ({
    width: 350,
    handleDragStart: vi.fn(),
    handleKeyDown: vi.fn(),
  }),
  DOCK_WIDTH_MIN: 280,
  dockWidthMax: () => 1024,
}));

import { RightDock } from './RightDock';
import type { TaskRow } from '../../ipc/types';

/** 最小 dispatch 任务行（bg 兜底/自动切 tab 用例） */
function minimalDispatchTask(id: string): TaskRow {
  return {
    id,
    workspaceId: 'ws-1',
    title: 'PSIS 审查',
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
  };
}

function anchorMsg(id: string, cycleNo: number, status: 'open' | 'closed'): ImMessage {
  return {
    id,
    sessionId: 'ses-collab',
    sender: 'system',
    body: JSON.stringify({ cycleNo, status, taskIds: [] }),
    eventType: 'cycle_anchor',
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
  };
}

function setScene(
  session: 'collab' | 'quick' | 'task_team' | 'task_single',
  messages: ImMessage[] = [],
  sessionId = `ses-${session}`,
): void {
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
  sessionState.activeSessionId = sessionId;
  const kind = session === 'collab' || session === 'quick' ? 'chat' : 'task_execution';
  const sessionType =
    session === 'collab' ? 'collab' : session === 'quick' ? 'quick' : null; // 团队任务执行会话 DB 里 session_type 就是 NULL
  const memberCount = session === 'task_single' ? 1 : session === 'quick' ? 1 : session === 'task_team' ? 4 : 2;
  sessionState.sessions = [
    {
      id: sessionId,
      workspaceId: 'ws-1',
      title: '会话',
      kind,
      sessionType,
      members: Array.from({ length: memberCount }, () => ({})),
    },
  ];
  sessionState.messagesBySession = new Map([[sessionId, messages]]);
}

beforeEach(() => {
  useRightDockStore.setState({ activeTab: 'browser', touchedSession: null, collapsed: false });
  useRunPanelStore.setState({ focus: null });
  taskState.tasks = [];
});

describe('RightDock Tab 条与会话门控', () => {
  it('UX rev2 bg 裁定修订：无锚点但有本会话非终态 dispatch 链（bg 派发）→ 自动切运行 tab（派发即有运行反馈）', () => {
    setScene('collab', []);
    taskState.tasks = [
      {
        ...minimalDispatchTask('T-bg1'),
        status: 'in_progress',
        sourceSessionId: 'ses-collab',
      },
    ];
    render(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('mock-run-panel')).toBeInTheDocument();
  });
  it('协作会话 + open 周期 → 自动切运行 tab，渲染运行内容', () => {
    setScene('collab', [anchorMsg('an-1', 1, 'open')]);
    render(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('mock-run-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-browser')).not.toBeInTheDocument();
    expect(screen.getByTestId('dock-tab-run')).toHaveAttribute('aria-selected', 'true');
  });

  it('协作会话无 open 周期 → 默认浏览器 tab', () => {
    setScene('collab', [anchorMsg('an-1', 1, 'closed')]);
    render(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('mock-browser')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-run-panel')).not.toBeInTheDocument();
  });

  it('快速会话 → 无运行 tab；遗留 run 激活态回落浏览器内容', () => {
    setScene('collab', [anchorMsg('an-1', 1, 'open')]);
    const view = render(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('dock-tab-run')).toBeInTheDocument();
    // 切到快速会话（遗留 activeTab='run'）
    setScene('quick', [], 'ses-quick');
    view.rerender(<RightDock workspaceId="ws-1" />);
    expect(screen.queryByTestId('dock-tab-run')).not.toBeInTheDocument();
    expect(screen.getByTestId('mock-browser')).toBeInTheDocument();
  });

  it('团队任务执行会话（kind=task_execution、多成员、session_type=NULL）→ 有运行 tab；open 周期自动切运行并渲染运行内容', () => {
    setScene('task_team', [anchorMsg('an-1', 1, 'open')]);
    render(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('dock-tab-run')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('mock-run-panel')).toHaveAttribute('data-session', 'ses-task_team');
    expect(screen.getByTestId('dock-tab-run-live')).toBeInTheDocument();
  });

  it('团队任务执行会话无 open 周期 → 运行 tab 在、默认浏览器 tab', () => {
    setScene('task_team', []);
    render(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('dock-tab-run')).toBeInTheDocument();
    expect(screen.getByTestId('mock-browser')).toBeInTheDocument();
  });

  it('单智能体任务执行会话（kind=task_execution、单成员）→ 无运行 tab', () => {
    setScene('task_single', []);
    render(<RightDock workspaceId="ws-1" />);
    expect(screen.queryByTestId('dock-tab-run')).not.toBeInTheDocument();
    expect(screen.getByTestId('mock-browser')).toBeInTheDocument();
  });

  it('运行 tab：open 周期显示活跃点；闭合不显示', () => {
    setScene('collab', [anchorMsg('an-1', 1, 'open')]);
    const { rerender } = render(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('dock-tab-run-live')).toBeInTheDocument();
    // 周期闭合（数据相位翻转）→ 活跃点退场
    sessionState.messagesBySession = new Map([['ses-collab', [anchorMsg('an-1', 1, 'closed')]]]);
    rerender(<RightDock workspaceId="ws-1" />);
    expect(screen.queryByTestId('dock-tab-run-live')).not.toBeInTheDocument();
  });

  it('终审 I1：未 touched 会话内周期闭合（runLive 下降沿）→ 不自动切走运行 tab（方案 B 后运行 tab 是周期汇总唯一入口）；再开新周期（上升沿）→ 切回', () => {
    setScene('collab', [anchorMsg('an-1', 1, 'open')]);
    const { rerender } = render(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('mock-run-panel')).toBeInTheDocument();
    // 用户全程没碰 tab 条（未 touched）——周期闭合瞬间不得切走
    sessionState.messagesBySession = new Map([['ses-collab', [anchorMsg('an-1', 1, 'closed')]]]);
    rerender(<RightDock workspaceId="ws-1" />);
    expect(useRightDockStore.getState().touchedSession).toBeNull();
    expect(screen.getByTestId('mock-run-panel')).toBeInTheDocument();
    // 下一周期开（false→true 上升沿）→ 自动切运行
    sessionState.messagesBySession = new Map([
      ['ses-collab', [anchorMsg('an-1', 1, 'closed'), anchorMsg('an-2', 2, 'open')]],
    ]);
    rerender(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('mock-run-panel')).toBeInTheDocument();
    expect(screen.getByTestId('dock-tab-run-live')).toBeInTheDocument();
  });
});

describe('RightDock tab 交互与联动', () => {
  it('手动切 tab → 标记 touched（会话内 open 周期出现不自动掰回）', () => {
    setScene('collab', []);
    const { rerender } = render(<RightDock workspaceId="ws-1" />);
    fireEvent.click(screen.getByTestId('dock-tab-run'));
    expect(screen.getByTestId('mock-run-panel')).toBeInTheDocument();
    // 用户已手动选择运行 tab（touched）——之后周期闭合，不自动切回浏览器
    sessionState.messagesBySession = new Map([['ses-collab', []]]);
    rerender(<RightDock workspaceId="ws-1" />);
    expect(useRightDockStore.getState().touchedSession).toBe('ses-collab');
    expect(screen.getByTestId('mock-run-panel')).toBeInTheDocument();
  });

  it('切到浏览器 tab → 渲染 BrowserSidebar；未 visible 的会话补置 visible', () => {
    setScene('collab', [anchorMsg('an-1', 1, 'open')]);
    useBrowserVisibilityStore.getState().setVisible('ses-collab', false);
    render(<RightDock workspaceId="ws-1" />);
    fireEvent.click(screen.getByTestId('dock-tab-browser'));
    expect(screen.getByTestId('mock-browser')).toBeInTheDocument();
    expect(useBrowserVisibilityStore.getState().isVisible('ses-collab')).toBe(true);
  });

  it('验收实录 P0：非点击路径进浏览器 tab（dock 展开恢复默认 tab / 自动选 tab）→ 同样自动补置 visible——内层「缺省收起」竖条成为不可达路径（无二次点击）', () => {
    // 无 open 周期 → autoTab browser；初始 activeTab 即 browser（dock 展开恢复形态）
    setScene('collab', []);
    useBrowserVisibilityStore.getState().setVisible('ses-collab', false);
    render(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('mock-browser')).toBeInTheDocument();
    expect(useBrowserVisibilityStore.getState().isVisible('ses-collab')).toBe(true);
  });

  it('UX rev2 ④续：visible 被外部置 false（残留路径/异常态）→ Dock 订阅拉回 true（内层折叠不可达，竖条零停留）', () => {
    setScene('collab', []);
    useBrowserVisibilityStore.getState().setVisible('ses-collab', true);
    render(<RightDock workspaceId="ws-1" />);
    expect(useBrowserVisibilityStore.getState().isVisible('ses-collab')).toBe(true);
    // 外部直写 false（如遗留代码路径）——Dock 自动补回，无竖条停留
    act(() => {
      useBrowserVisibilityStore.getState().setVisible('ses-collab', false);
    });
    expect(useBrowserVisibilityStore.getState().isVisible('ses-collab')).toBe(true);
  });

  it('运行 tab 激活时不触碰浏览器 per-session visible（负断言）', () => {
    setScene('collab', [anchorMsg('an-1', 1, 'open')]);
    useBrowserVisibilityStore.getState().setVisible('ses-collab', false);
    render(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('mock-run-panel')).toBeInTheDocument();
    expect(useBrowserVisibilityStore.getState().isVisible('ses-collab')).toBe(false);
  });

  it('focusChain 联动（run-panel.store）→ Dock 切运行 tab + 展开', () => {
    useRightDockStore.setState({ collapsed: true, activeTab: 'browser' });
    setScene('collab', []);
    render(<RightDock workspaceId="ws-1" />);
    act(() => {
      useRunPanelStore.getState().focusChain('T-9', 1);
    });
    expect(useRightDockStore.getState().activeTab).toBe('run');
    expect(useRightDockStore.getState().collapsed).toBe(false);
  });

  it('expandHint 联动（BrowserSidebar onReveal 回调）→ 切浏览器 tab', () => {
    setScene('collab', [anchorMsg('an-1', 1, 'open')]);
    render(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('mock-run-panel')).toBeInTheDocument();
    // 模拟 agent 导航 expandHint → BrowserSidebar 调 onReveal
    fireEvent.click(screen.getByTestId('dock-tab-browser'));
    expect(screen.getByTestId('mock-browser').dataset.reveal).toBe('on');
    fireEvent.click(screen.getByTestId('dock-tab-run'));
    act(() => {
      // onReveal 由 dock 提供；这里直接经 store 侧验证联动通道（reveal）
      useRightDockStore.getState().reveal('browser');
    });
    expect(screen.getByTestId('mock-browser')).toBeInTheDocument();
  });
});

describe('RightDock 折叠与宽度', () => {
  it('collapsed → 细条 + 展开钮；点击恢复', () => {
    setScene('collab', []);
    useRightDockStore.setState({ collapsed: true });
    render(<RightDock workspaceId="ws-1" />);
    expect(screen.queryByTestId('mock-browser')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('right-dock-expand'));
    expect(useRightDockStore.getState().collapsed).toBe(false);
    expect(screen.getByTestId('mock-browser')).toBeInTheDocument();
  });

  it('宽度接线：dock 模式 inline width + 左缘手柄在位（focus-visible 在可聚焦手柄 div 上——键盘焦点视觉反馈有效位）', () => {
    setScene('collab', []);
    render(<RightDock workspaceId="ws-1" />);
    expect(screen.getByTestId('right-dock').style.width).toBe('350px');
    const handle = screen.getByTestId('right-dock-resize');
    expect(handle.className).toContain('focus-visible:bg-accent-500');
    // 内层视觉条不再承担焦点态（span 不可聚焦——:focus-visible 不匹配）
    expect(handle.querySelector('span')!.className).not.toContain('focus-visible');
  });

  it('窄屏 <1100px → 底部抽屉形态（data-mode=drawer，无宽度/手柄）', () => {
    setScene('collab', []);
    Object.defineProperty(window, 'innerWidth', { value: 900, configurable: true });
    window.dispatchEvent(new Event('resize'));
    render(<RightDock workspaceId="ws-1" />);
    const dock = screen.getByTestId('right-dock');
    expect(dock.dataset.mode).toBe('drawer');
    expect(dock.style.width).toBe('');
    expect(screen.queryByTestId('right-dock-resize')).not.toBeInTheDocument();
    // 抽屉内 tab 条与内容照常
    expect(screen.getByTestId('dock-tab-browser')).toBeInTheDocument();
    expect(screen.getByTestId('mock-browser')).toBeInTheDocument();
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    window.dispatchEvent(new Event('resize'));
  });
});
