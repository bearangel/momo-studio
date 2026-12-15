// renderer/src/components/task-board/TaskDetailDrawer.test.tsx
//
// 任务详情抽屉测试(看板重构 Task 12):
//   - 渲染:内部复用 TaskDetailPanel(props 不变)——taskId 内容出现
//   - 关闭三通道:ESC 键 / 点遮罩 / 面板内 X 按钮 → onClose 回调
// mock 边界对齐 TaskDetailPanel.test:session/ui store mock 为可调用 hook +
// getState 双形态(ui store 的常量经 importOriginal 保真);IPC 走 window.api mock;task.store 用真实实现。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const { sessionState, uiState } = vi.hoisted(() => ({
  sessionState: {
    sessions: [],
    selectSession: vi.fn(),
  },
  uiState: {
    setActiveView: vi.fn(),
  },
}));

vi.mock('../../stores/session.store', () => ({
  useSessionStore: Object.assign(
    (sel: (s: typeof sessionState) => unknown) => sel(sessionState),
    { getState: () => sessionState },
  ),
}));
// ui.store 只替换 useUiStore（可调用 hook + getState 双形态）；常量经 importOriginal 保真
// （momo-test-rules #5 mock 收窄）——抽屉内 TaskDetailPanel 的 width 缺省值取
// TASK_DETAIL_WIDTH_DEFAULT，整模块替换时 vitest 访问未定义导出会直接抛错（spec 2026-12-15 §5.3）
vi.mock('../../stores/ui.store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/ui.store')>()),
  useUiStore: Object.assign(
    (sel: (s: typeof uiState) => unknown) => sel(uiState),
    { getState: () => uiState },
  ),
}));

import { TaskDetailDrawer } from './TaskDetailDrawer';
import { Dialog } from '../ui/Dialog';
import type { TaskRow } from '../../ipc/types';

const mockApi = {
  task: {
    get: vi.fn(),
    start: vi.fn(),
    cancel: vi.fn(),
    transition: vi.fn(),
    resume: vi.fn(),
    update: vi.fn(),
    // Task 24：TaskDetailPanel 挂载即拉 runs / 订阅 runChanged
    listRuns: vi.fn().mockResolvedValue([]),
    onTaskRunChanged: vi.fn().mockReturnValue(() => {}),
  },
  // Task 24：未决请求聚合 + human:changed 订阅
  human: {
    list: vi.fn().mockResolvedValue([]),
    onChanged: vi.fn().mockReturnValue(() => {}),
  },
  agent: { listMembers: vi.fn().mockRejectedValue(new Error('no ipc in test')) },
  team: { list: vi.fn().mockRejectedValue(new Error('no ipc in test')) },
  session: { list: vi.fn().mockRejectedValue(new Error('no ipc in test')) },
  journal: {
    list: vi.fn().mockResolvedValue([]),
    revert: vi.fn(),
    rollbackFileBefore: vi.fn(),
    preview: vi.fn(),
  },
};

function makeTask(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: 'task-1',
    workspaceId: 'ws-1',
    title: '抽屉示例任务',
    description: '',
    status: 'pending',
    priority: 5,
    sourceSessionId: null,
    sourceMessageId: null,
    creatorUserId: 'user-1',
    executionSessionId: null,
    assigneeAgentId: null,
    targetTeamId: null,
    targetSessionId: null,
    recurrenceParentId: null,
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
    createdAt: 1000,
    updatedAt: 1000,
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
    routing: { mode: 'local' }, delegationId: null, origin: 'user', parentTaskId: null,
    recurrenceChainRoot: null,
    ...overrides,
  };
}

describe('TaskDetailDrawer 详情抽屉', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    mockApi.task.get.mockReset().mockResolvedValue(makeTask());
  });

  it('渲染 taskId 对应内容(内部复用 TaskDetailPanel)', async () => {
    render(<TaskDetailDrawer taskId="task-1" onClose={() => {}} />);
    // TaskDetailPanel 异步拉取 task.get 后渲染标题（头部两行：#id 行 + 标题行，spec 2026-12-15 §5.4）
    expect(await screen.findByText('#task-1')).toBeInTheDocument();
    expect(screen.getByText('抽屉示例任务')).toBeInTheDocument();
    expect(mockApi.task.get).toHaveBeenCalledWith('task-1');
  });

  it('ESC 键 → onClose 回调', async () => {
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="task-1" onClose={onClose} />);
    await screen.findByText('#task-1');
    expect(screen.getByText('抽屉示例任务')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('点击遮罩 → onClose 回调', async () => {
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="task-1" onClose={onClose} />);
    await screen.findByText('#task-1');
    expect(screen.getByText('抽屉示例任务')).toBeInTheDocument();
    // 遮罩:role=dialog 之前的 fixed 全屏层(aria-hidden)
    fireEvent.click(screen.getByTestId('drawer-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('面板内 X 按钮 → onClose 回调(TaskDetailPanel 既有通道透传)', async () => {
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="task-1" onClose={onClose} />);
    await screen.findByText('#task-1');
    expect(screen.getByText('抽屉示例任务')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ESC 让位:抽屉内有 Dialog 打开(EditTaskDialog 场景)→ ESC 只关弹窗,抽屉 onClose 不触发', async () => {
    const drawerOnClose = vi.fn();
    const dialogOnClose = vi.fn();
    // 渲染顺序复刻生产:抽屉先挂(先注册 capture 监听),弹窗后开(注册晚)——
    // 抽屉让位逻辑必须在这种情况下放行,否则 ESC 连抽屉一起关
    render(
      <>
        <TaskDetailDrawer taskId="task-1" onClose={drawerOnClose} />
        <Dialog open onClose={dialogOnClose} title="编辑任务">
          表单内容
        </Dialog>
      </>,
    );
    await screen.findByText('#task-1');
    expect(screen.getByText('抽屉示例任务')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(dialogOnClose).toHaveBeenCalledTimes(1);
    expect(drawerOnClose).not.toHaveBeenCalled();
  });
});
