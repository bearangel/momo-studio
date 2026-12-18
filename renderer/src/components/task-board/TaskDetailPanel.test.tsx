// renderer/src/components/task-board/TaskDetailPanel.test.tsx
//
// 会话任务联动 G2：双锚点入口接线（来源消息定位 + 执行会话全状态回看）。
// 定位链路语义（selectSession 顺序 / 翻页 / 降级）已移入 locate-message.test，
// 此处只锁「UI 入口 → lib 调用」接线。
// K4/K6 重写回归锁：
//   - 状态徽标中文（不裸显 draft/in_progress 枚举）+ 优先级中文
//   - 指派 agent 显示名称（useTaskEntityNames 解析，非 ID 片段）
//   - failed 任务展示 errorMessage
//   - 操作矩阵：draft 无目标无启动按钮+引导文案；draft 有目标可启动；
//     paused 可恢复（transition in_progress）；终态无任何操作按钮
//   - 启动失败显示错误条（不再静默吞 unhandled rejection）
//   - 插件总闸（spec 2026-12-05 R6）：指派 agent 所属插件在本工作空间停用 → 名字旁带
//     「插件已停用」行内标记（展示面：保留并标；2026-12-07 方案 C：名字单行截断，标记排不下才换到名字下方）
//   - 单列分区重排（spec 2026-12-15 任务看板 UI §5.4）：头部两行 / 描述卡（空态常驻）/ 基本信息分区 /
//     操作栏分组 / 警示块落位 / 分区顺序（任务描述 → … → 进入执行会话）/ 滚动区为面板滚动容器——
//     testid / 类名 / 结构契约锁（jsdom 量不了布局）
//   - 双栏布局（spec 2026-12-15 任务看板 UI §5.5）：width ≥ 900 切「左功能区 / 右任务描述」——阈值两侧
//     （899 / 900）、栅格类、列内归属与左列分区序、警示块置顶、描述卡整高内滚、头部通栏 / 操作栏整宽——
//     同为 testid / 类名 / 结构契约锁
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// vi.hoisted：mock store 状态在 vi.mock 工厂注册前完成初始化。
// session.store / ui.store mock 为「可调用 hook（selector）+ getState」双形态——
// useTaskEntityNames 以 hook 形式订阅 sessions，跳转按钮以 getState 调 selectSession，
// 派生「待收尾」hook 以 selector 读 messagesBySession。
// stream.store 不 mock——真实实现（zustand），用例按需 setState 流聚合。
const { sessionState, uiState } = vi.hoisted(() => ({
  sessionState: {
    sessions: [],
    selectSession: vi.fn(),
    messagesBySession: new Map(),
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
// （momo-test-rules #5 mock 收窄）——面板 width 的缺省值取 TASK_DETAIL_WIDTH_DEFAULT，
// 整模块替换时 vitest 访问未定义导出会直接抛错（spec 2026-12-15 §5.3）
vi.mock('../../stores/ui.store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/ui.store')>()),
  useUiStore: Object.assign(
    (sel: (s: typeof uiState) => unknown) => sel(uiState),
    { getState: () => uiState },
  ),
}));

const { locateMessageMock, locateTaskExecutionMock } = vi.hoisted(() => ({
  locateMessageMock: vi.fn().mockResolvedValue('located'),
  locateTaskExecutionMock: vi.fn().mockResolvedValue('located'),
}));
vi.mock('../../lib/locate-message', () => ({
  locateMessage: locateMessageMock,
  locateTaskExecution: locateTaskExecutionMock,
}));

import { TaskDetailPanel } from './TaskDetailPanel';
import { useAgentStore } from '../../stores/agent.store';
import { useTaskStore } from '../../stores/task.store';
import type { HumanRequestRow, ImMessage, JournalEntryView, SessionSummary, TaskRow, TaskRunRow, WorkspaceAgentMember } from '../../ipc/types';
import type { StreamState } from '../../stores/stream.store';
import { useStreamStore } from '../../stores/stream.store';
import { TURN_RECONCILE_NOTICE_PREFIX } from '../../lib/turn-reconcile';
import { Toast, dismissToast } from '../ui/Toast';

const mockApi = {
  task: {
    get: vi.fn(),
    start: vi.fn(),
    move: vi.fn(),
    cancel: vi.fn(),
    transition: vi.fn(),
    resume: vi.fn(),
    update: vi.fn(),
    // Task 24：run 时间线 / 验收打回 / runChanged 订阅
    listRuns: vi.fn(),
    accept: vi.fn(),
    reject: vi.fn(),
    onTaskRunChanged: vi.fn().mockReturnValue(() => {}),
  },
  human: {
    // Task 24：未决请求聚合（list 缺省 pending）+ 变更推送
    list: vi.fn(),
    onChanged: vi.fn().mockReturnValue(() => {}),
  },
  agent: {
    listMembers: vi.fn().mockRejectedValue(new Error('no ipc in test')),
  },
  team: {
    list: vi.fn().mockRejectedValue(new Error('no ipc in test')),
  },
  session: {
    list: vi.fn().mockRejectedValue(new Error('no ipc in test')),
    send: vi.fn(),
  },
  journal: {
    list: vi.fn().mockResolvedValue([]),
    revert: vi.fn(),
    rollbackFileBefore: vi.fn(),
    preview: vi.fn(),
  },
  // CONTRACT #25 副标数据源（仅 out 行消费；本地任务两口零调用）
  hub: {
    taskList: vi.fn().mockResolvedValue({ tasks: [] }),
    getNodes: vi.fn().mockResolvedValue([]),
  },
};

function makeTask(overrides: Partial<TaskRow>): TaskRow {
  return {
    id: 'task-1',
    workspaceId: 'ws-1',
    title: '示例任务',
    description: '',
    status: 'in_progress',
    priority: 5,
    sourceSessionId: null,
    sourceMessageId: null,
    creatorUserId: 'user-1',
    executionSessionId: 'sess-exec',
    assigneeAgentId: 'inst-pm',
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

beforeEach(() => {
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
  sessionState.selectSession = vi.fn().mockResolvedValue(undefined);
  sessionState.messagesBySession = new Map();
  uiState.setActiveView = vi.fn();
  mockApi.task.get.mockReset();
  mockApi.task.start.mockReset().mockResolvedValue(undefined);
  mockApi.task.move.mockReset().mockResolvedValue(makeTask({ status: 'assigned' }));
  mockApi.task.cancel.mockReset().mockResolvedValue(undefined);
  mockApi.task.transition.mockReset().mockResolvedValue(makeTask({}));
  mockApi.task.resume.mockReset().mockResolvedValue(makeTask({ status: 'in_progress' }));
  mockApi.task.update.mockReset().mockResolvedValue(undefined);
  mockApi.task.listRuns.mockReset().mockResolvedValue([]);
  mockApi.task.accept.mockReset().mockResolvedValue(undefined);
  mockApi.task.reject.mockReset().mockResolvedValue(undefined);
  mockApi.task.onTaskRunChanged.mockClear();
  mockApi.human.list.mockReset().mockResolvedValue([]);
  mockApi.human.onChanged.mockClear();
  mockApi.session.send.mockReset().mockResolvedValue({ readOnly: false });
  mockApi.session.list.mockReset().mockRejectedValue(new Error('no ipc in test'));
  mockApi.journal.list.mockReset().mockResolvedValue([]);
  mockApi.hub.taskList.mockReset().mockResolvedValue({ tasks: [] });
  mockApi.hub.getNodes.mockReset().mockResolvedValue([]);
  useStreamStore.setState({ streams: new Map() });
  locateMessageMock.mockClear();
  locateTaskExecutionMock.mockClear();
  dismissToast(); // toast 单例复位，防跨用例串扰
});

describe('TaskDetailPanel 进入执行会话（全状态 + 定位接线）', () => {
  it('executionSessionId 存在时渲染跳转按钮（含终态 completed）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'completed' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText('进入执行会话 →')).toBeInTheDocument();
  });

  it('executionSessionId 缺失时不渲染跳转按钮', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'pending', executionSessionId: null }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText('#task-1')).toBeInTheDocument();
    expect(screen.queryByText('进入执行会话 →')).not.toBeInTheDocument();
  });

  it('点击按钮 → locateTaskExecution(taskId, executionSessionId)', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ executionSessionId: 'sess-abc' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    fireEvent.click(await screen.findByText('进入执行会话 →'));
    await waitFor(() =>
      expect(locateTaskExecutionMock).toHaveBeenCalledWith('task-1', 'sess-abc'),
    );
  });
});

// === 执行会话删除态（useTaskEntityNames.sessionExists 判定）===

function makeSessionSummary(id: string): SessionSummary {
  return {
    id,
    workspaceId: 'ws-1',
    title: `会话 ${id}`,
    titleAuto: false,
    kind: 'chat',
    lastMessageAt: null,
    pinnedAt: null,
    groupId: null,
    groupName: null,
    sessionType: null,
    delegationRole: null,
    readOnly: false,
    taskId: null,
    teamId: null,
    teamName: null,
    members: [],
  };
}

describe('TaskDetailPanel 执行会话已删除态', () => {
  it('会话列表不含 executionSessionId → 按钮置灰「执行会话已删除」且不触发定位', async () => {
    mockApi.session.list.mockResolvedValue([makeSessionSummary('ses-other')]);
    mockApi.task.get.mockResolvedValue(makeTask({ executionSessionId: 'sess-exec' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    const btn = await screen.findByRole('button', { name: '执行会话已删除' });
    expect(btn).toBeDisabled();
    expect(screen.queryByText('进入执行会话 →')).not.toBeInTheDocument();
    fireEvent.click(btn);
    expect(locateTaskExecutionMock).not.toHaveBeenCalled();
  });

  it('会话列表含 executionSessionId → 按钮可点并定位', async () => {
    mockApi.session.list.mockResolvedValue([makeSessionSummary('sess-exec')]);
    mockApi.task.get.mockResolvedValue(makeTask({ executionSessionId: 'sess-exec' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    fireEvent.click(await screen.findByText('进入执行会话 →'));
    await waitFor(() =>
      expect(locateTaskExecutionMock).toHaveBeenCalledWith('task-1', 'sess-exec'),
    );
  });
});

describe('TaskDetailPanel 变更查看分区（TaskChangesView 挂载）', () => {
  it('面板挂载即按 taskId 查账本，有账显示「N 处变更 · M 个文件」', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    mockApi.journal.list.mockResolvedValue([
      {
        id: 'je-1',
        workspaceId: 'ws-1',
        taskId: 'task-1',
        sessionId: 'ses-1',
        streamSessionId: 'ss-1',
        toolName: 'write_file',
        path: 'src/app.ts',
        op: 'modify',
        beforeHash: 'hb',
        afterHash: 'ha',
        oldPath: null,
        createdAt: 1757000001000,
        beforeText: 'a',
        afterText: 'a\nb',
      },
    ]);
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByTestId('task-changes-view')).toBeInTheDocument();
    expect(mockApi.journal.list).toHaveBeenCalledWith({ workspaceId: 'ws-1', taskId: 'task-1' });
    expect(screen.getByText('1 处变更 · 1 个文件')).toBeInTheDocument();
  });

  it('空账 → 分区不渲染（面板其余部分正常）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('进行中');
    expect(screen.queryByTestId('task-changes-view')).not.toBeInTheDocument();
  });
});

describe('TaskDetailPanel 来源消息入口', () => {
  it('sourceSessionId 存在 → 信息网格渲染「来源消息」行；点击 → locateMessage(来源会话, 消息 id)', async () => {
    mockApi.task.get.mockResolvedValue(
      makeTask({ sourceSessionId: 'ses-src', sourceMessageId: 'm-origin' }),
    );
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    fireEvent.click(await screen.findByText('来源消息定位'));
    await waitFor(() => expect(locateMessageMock).toHaveBeenCalledWith('ses-src', 'm-origin'));
  });

  it('sourceSessionId null（手建任务）→ 不渲染来源行', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ sourceSessionId: null }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('#task-1');
    expect(screen.queryByText('来源消息定位')).not.toBeInTheDocument();
  });
});

describe('TaskDetailPanel 人性化展示（K4）', () => {
  it('状态显示中文徽标，不裸显英文枚举', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText('进行中')).toBeInTheDocument();
    expect(screen.queryByText('in_progress')).not.toBeInTheDocument();
  });

  it('优先级显示中文（5 → 中）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ priority: 5 }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText('中')).toBeInTheDocument();
  });

  it('循环规则显示人话摘要全文（describeRecurrence 单源，cron 化 Task 13）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ recurrenceRule: 'cron:0 8-18/2 * * 1-5' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    const summary = await screen.findByText('周一到周五 08:00–18:00，每 2 小时运行');
    // 详情这一层不截断：全文直接显示，不带 truncate / title（与卡片的单行截断相反）
    expect(summary).not.toHaveClass('truncate');
    expect(summary).not.toHaveAttribute('title');
  });

  it.each<[string, string]>([
    ['daily@09:00', '每天 09:00'],
    ['weekly@1,09:00', '每周一 09:00'],
    ['every:30m', '每 30 分钟'],
    ['???', '???'],
  ])('旧编码 / 坏规则 %s → 详情文字 %s（与卡片同一句）', async (rule, text) => {
    mockApi.task.get.mockResolvedValue(makeTask({ recurrenceRule: rule }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('failed 任务展示 errorMessage', async () => {
    mockApi.task.get.mockResolvedValue(
      makeTask({ status: 'failed', errorMessage: '指派 agent 已不在工作空间' }),
    );
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText(/指派 agent 已不在工作空间/)).toBeInTheDocument();
  });

  it('assigned 状态显示等待调度提示', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'assigned', executionSessionId: null }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText('排队中')).toBeInTheDocument();
    expect(screen.getByText('等待调度放行')).toBeInTheDocument();
  });
});

describe('TaskDetailPanel 操作矩阵（K6）', () => {
  it('draft 无目标 → 无启动按钮 + 引导指派提示 + 有编辑/取消', async () => {
    mockApi.task.get.mockResolvedValue(
      makeTask({ status: 'draft', assigneeAgentId: null, executionSessionId: null }),
    );
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText('草稿')).toBeInTheDocument();
    expect(screen.getByText(/尚未指派委派目标/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '启动' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '编辑任务' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消任务' })).toBeInTheDocument();
  });

  it('draft 有目标 → 启动按钮改道 move 入队（spec §4.2：不再直调 start）', async () => {
    mockApi.task.get.mockResolvedValue(
      makeTask({ status: 'draft', groupId: 'G-009', assigneeAgentId: 'inst-pm' }),
    );
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '启动' }));
    await waitFor(() =>
      expect(mockApi.task.move).toHaveBeenCalledWith('task-1', { column: 'assigned', groupId: 'G-009' }),
    );
    expect(mockApi.task.start).not.toHaveBeenCalled();
  });

  it('assigned 已在队列 → 无启动按钮（放行由 executor 管，spec §4.2）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'assigned', assigneeAgentId: 'inst-pm' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('排队中');
    expect(screen.queryByRole('button', { name: '启动' })).not.toBeInTheDocument();
  });

  it('paused → 恢复按钮调 task:resume（K7-5：转 in_progress + kickoff 重注入）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'paused' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '恢复' }));
    await waitFor(() => expect(mockApi.task.resume).toHaveBeenCalledWith('task-1'));
    expect(mockApi.task.transition).not.toHaveBeenCalled();
  });

  it('in_progress → 暂停按钮调 transition(paused)（K7-4：后端联动中断 agent 流）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '暂停' }));
    await waitFor(() => expect(mockApi.task.transition).toHaveBeenCalledWith('task-1', 'paused'));
  });

  it('in_progress → 无启动/恢复，有取消', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('进行中');
    expect(screen.queryByRole('button', { name: '启动' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '恢复' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消任务' })).toBeInTheDocument();
  });

  it('终态（completed）→ 无取消/编辑按钮', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'completed' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('已完成');
    expect(screen.queryByRole('button', { name: '取消任务' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑任务' })).not.toBeInTheDocument();
  });

  it('启动失败 → 显示错误条（不静默吞异常）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'draft', executionSessionId: null }));
    mockApi.task.move.mockRejectedValue(new Error('任务已被并发调度'));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '启动' }));
    const actionError = await screen.findByText(/任务已被并发调度/);
    expect(actionError).toBeInTheDocument();
    // 终审修复波 M3：「操作失败」错误条（警示块里的第三个 tint 块）同样带 break-words
    expect(actionError).toHaveClass('break-words');
  });

  it('点击取消 → task.cancel + onClose', async () => {
    const onClose = vi.fn();
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'assigned', executionSessionId: null }));
    render(<TaskDetailPanel taskId="task-1" onClose={onClose} />);
    fireEvent.click(await screen.findByRole('button', { name: '取消任务' }));
    await waitFor(() => expect(mockApi.task.cancel).toHaveBeenCalledWith('task-1'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});

// === 派生徽标「待收尾」+ 一键催（turn reconciliation spec §3.5/§3.6）===
// session.store 为 mock（messagesBySession 可控）；stream.store 为真实实现。

const hostMsg = (id: string): ImMessage => ({
  id,
  sessionId: 'sess-exec',
  sender: '@bot:x',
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
});

const hostStream = (overrides: Partial<StreamState>): StreamState => ({
  thinking: '',
  text: '',
  toolCalls: [],
  todos: [],
  dispatches: [],
  status: 'done',
  events: [],
  segments: [],
  messageId: 'm-exec',
  startedAt: 0,
  ...overrides,
});

describe('TaskDetailPanel 待收尾徽标与催收尾按钮（spec §3.5/§3.6）', () => {
  it('in_progress + 宿主会话无运行回合 → 徽标与「催收尾」按钮并列出现', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText('待收尾')).toBeInTheDocument();
    expect(screen.getByText('进行中')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '催收尾' })).toBeInTheDocument();
  });

  it('会话正在流式输出 → 徽标与按钮均不显示', async () => {
    sessionState.messagesBySession = new Map([['sess-exec', [hostMsg('m-exec')]]]);
    useStreamStore.setState({
      streams: new Map([['m-exec', hostStream({ status: 'streaming' })]]),
    });
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('进行中');
    expect(screen.queryByText('待收尾')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '催收尾' })).not.toBeInTheDocument();
  });

  it('completed（终态）→ 徽标与按钮均不显示', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'completed' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('已完成');
    expect(screen.queryByText('待收尾')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '催收尾' })).not.toBeInTheDocument();
  });

  it('无 executionSessionId 的 in_progress → 徽标与按钮均不显示', async () => {
    mockApi.task.get.mockResolvedValue(
      makeTask({ status: 'in_progress', executionSessionId: null }),
    );
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('进行中');
    expect(screen.queryByText('待收尾')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '催收尾' })).not.toBeInTheDocument();
  });

  it('点击催收尾 → session.send 发送含任务 id 与模板前缀的镜像文本（todo 源可见时含未清项）', async () => {
    sessionState.messagesBySession = new Map([
      ['sess-exec', [hostMsg('m-old'), hostMsg('m-exec')]],
    ]);
    useStreamStore.setState({
      streams: new Map([
        [
          'm-exec',
          hostStream({
            todos: [
              { id: 't1', subject: '修复登录', status: 'in_progress' },
              { id: 't2', subject: '已做完的', status: 'completed' },
            ],
          }),
        ],
      ]),
    });
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '催收尾' }));
    await waitFor(() => expect(mockApi.session.send).toHaveBeenCalledTimes(1));
    const [sessionId, body] = mockApi.session.send.mock.calls[0]!;
    expect(sessionId).toBe('sess-exec');
    expect(body.startsWith(`${TURN_RECONCILE_NOTICE_PREFIX}（非新任务请求）：任务 task-1 `)).toBe(
      true,
    );
    expect(body).toContain('  - 修复登录（进行中）');
    expect(body).not.toContain('已做完的');
    expect(body).toContain('本提醒一次性，不会再触发。');
  });

  it('拿不到待办数据 → 退化为不含列表项的占位版本（错误路径）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '催收尾' }));
    await waitFor(() => expect(mockApi.session.send).toHaveBeenCalledTimes(1));
    const [, body] = mockApi.session.send.mock.calls[0]!;
    expect(body).toContain('（无未清待办——但任务尚未调用 submit_task / fail_task / request_human 收尾）');
  });

  it('发送失败 → toast 显示错误（不静默吞异常）', async () => {
    mockApi.session.send.mockRejectedValue(new Error('会话已只读'));
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(
      <>
        <TaskDetailPanel taskId="task-1" onClose={() => {}} />
        <Toast />
      </>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '催收尾' }));
    expect(await screen.findByTestId('ui-toast')).toHaveTextContent('催收尾发送失败: 会话已只读');
  });

  describe('归档任务只读（archivedAt 非 null → 操作栏/编辑入口整体隐藏）', () => {
    it('归档的 in_progress 任务：无启动/暂停/编辑/取消按钮，显示只读标识与归档时间', async () => {
      // 归档+非终态（数据异常形态）：只读不受状态机按钮资格影响，一律隐藏
      mockApi.task.get.mockResolvedValue(
        makeTask({ status: 'in_progress', archivedAt: 1700000000000 }),
      );
      render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
      // 头部两行（spec 2026-12-15 §5.4）：#id 与任务名分属两个元素
      await screen.findByText('#task-1');
      expect(screen.getByText('示例任务')).toBeInTheDocument();

      expect(screen.getByText('已归档 · 只读')).toBeInTheDocument();
      expect(screen.getByText('归档时间')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '暂停' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '编辑任务' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '取消任务' })).not.toBeInTheDocument();
    });

    it('非归档任务不受影响：in_progress 仍有暂停/取消，但编辑已锁定（执行管线）', async () => {
      mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress', archivedAt: null }));
      render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
      await screen.findByText('进行中');

      expect(screen.getByRole('button', { name: '暂停' })).toBeInTheDocument();
      // 编辑资格收敛（2026-09-30）：in_progress 进入执行管线，编辑入口隐藏
      expect(screen.queryByRole('button', { name: '编辑任务' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '取消任务' })).toBeInTheDocument();
      expect(screen.queryByText('已归档 · 只读')).not.toBeInTheDocument();
    });
  });

  describe('首帧初值：task.store 命中行防空白（2026-09-30 切视图回看板修复）', () => {
    afterEach(() => {
      // 真实 store（本文件不 mock task.store）——用例喂入的行必须清空，防串扰
      useTaskStore.setState({ tasks: [] });
    });

    it('store 已有该行 → fetch 未返回前首帧即渲染行内容（不出现「加载中...」）', () => {
      useTaskStore.setState({ tasks: [makeTask({ status: 'in_progress' })] });
      // get 永不 resolve：证明首帧内容完全来自 store 命中行，而非 IPC 返回
      mockApi.task.get.mockReturnValue(new Promise(() => {}) as ReturnType<typeof mockApi.task.get>);
      render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
      expect(screen.getByText('#task-1')).toBeInTheDocument();
      expect(screen.getByText('示例任务')).toBeInTheDocument();
      expect(screen.queryByText('加载中...')).not.toBeInTheDocument();
    });

    it('store 无该行（冷启动直开）→ 「加载中...」，fetch 返回后渲染（回退路径）', async () => {
      let resolveGet!: (t: TaskRow) => void;
      mockApi.task.get.mockReturnValue(
        new Promise<TaskRow>((res) => {
          resolveGet = res;
        }),
      );
      render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
      expect(screen.getByText('加载中...')).toBeInTheDocument();
      resolveGet(makeTask({ status: 'draft' }));
      expect(await screen.findByText('#task-1')).toBeInTheDocument();
      expect(screen.getByText('示例任务')).toBeInTheDocument();
    });
  });
});

// === 任务生命周期 v2 Task 24：run 时间线 / 未决请求聚合 / 验收操作区 ===

/** 构造 run 行（默认 run#1 initial running） */
function makeRun(overrides: Partial<TaskRunRow> & { runNo: number }): TaskRunRow {
  const now = Date.now();
  return {
    id: `run-${overrides.runNo}`,
    taskId: 'task-1',
    status: 'running',
    executionSessionId: 'sess-exec',
    trigger: 'initial',
    startedAt: now - 60_000,
    endedAt: null,
    deliverableJson: null,
    rejectReason: null,
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
    ...overrides,
  };
}

/** 构造未决请求行（默认 question pending，2 分钟前创建） */
function makeHumanRequest(overrides: Partial<HumanRequestRow> = {}): HumanRequestRow {
  const now = Date.now();
  return {
    id: 'req-1',
    taskId: 'task-1',
    runId: null,
    sessionId: 'sess-exec',
    delegationId: null,
    originNodeId: null,
    remoteId: null,
    kind: 'question',
    status: 'pending',
    title: '旧版 token 是否继续兼容？',
    prompt: '旧版 token 是否继续兼容？',
    payloadJson: null,
    optionsJson: null,
    assigneeNodeId: null,
    authorityJson: null,
    deadlineAt: null,
    timeoutPolicy: 'keep_waiting',
    lastRemindedAt: null,
    answerJson: null,
    answeredByNodeId: null,
    answeredAt: null,
    createdAt: now - 2 * 60_000,
    updatedAt: now - 2 * 60_000,
    ...overrides,
  };
}

/** 账本行（TaskChangesView 的数据面；默认一条 write_file 修改，「变更查看分区」用例同形） */
function makeJournalEntry(overrides: Partial<JournalEntryView> = {}): JournalEntryView {
  return {
    id: 'je-1',
    workspaceId: 'ws-1',
    taskId: 'task-1',
    sessionId: 'ses-1',
    streamSessionId: 'ss-1',
    toolName: 'write_file',
    path: 'src/app.ts',
    op: 'modify',
    beforeHash: 'hb',
    afterHash: 'ha',
    oldPath: null,
    createdAt: 1757000001000,
    beforeText: 'a',
    afterText: 'a\nb',
    ...overrides,
  };
}

/** DOM 序：b 是否排在 a 之后 */
function follows(a: Element, b: Element): boolean {
  return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

describe('TaskDetailPanel run 时间线（Task 24，预览 #19）', () => {
  it('多 run 渲染：状态词 / 触发徽标 / rejected 显打回理由 / accepted 显交付摘要', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    mockApi.task.listRuns.mockResolvedValue([
      makeRun({ runNo: 1, status: 'rejected', trigger: 'rework', endedAt: 2000, rejectReason: '迁移脚本缺回滚语句，补上再提交' }),
      makeRun({ runNo: 2, status: 'running', trigger: 'initial' }),
      makeRun({
        runNo: 3,
        status: 'accepted',
        endedAt: 3000,
        deliverableJson: JSON.stringify({
          summary: '评估报告 1 份 · 准确率 91.2%',
          files: ['report.md'],
          artifacts: [],
        }),
      }),
    ]);
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByTestId('task-run-timeline')).toBeInTheDocument();
    expect(mockApi.task.listRuns).toHaveBeenCalledWith('task-1');
    // run #1 rejected：状态词 + rework 触发徽标 + 理由引用
    expect(screen.getByTestId('task-run-row-1')).toHaveTextContent('run #1 被打回');
    expect(screen.getByTestId('task-run-row-1')).toHaveTextContent('返工');
    expect(screen.getByTestId('task-run-row-1')).toHaveTextContent('迁移脚本缺回滚语句，补上再提交');
    // 终审修复波 M3：打回理由块带 break-words——理由里常含无空格的长路径，不折行会把滚动区撑出横向滚动
    expect(screen.getByText('迁移脚本缺回滚语句，补上再提交')).toHaveClass('break-words');
    // run #2 running：状态词 + 结束占位「至今」
    expect(screen.getByTestId('task-run-row-2')).toHaveTextContent('run #2 执行中');
    expect(screen.getByTestId('task-run-row-2')).toHaveTextContent('至今');
    // run #3 accepted：交付摘要一行（含文件数）
    expect(screen.getByTestId('task-run-row-3')).toHaveTextContent('交付：评估报告 1 份 · 准确率 91.2% · 1 文件');
  });

  it('无 run → 时间线整节不渲染', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'draft' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('#task-1');
    expect(screen.queryByTestId('task-run-timeline')).not.toBeInTheDocument();
  });

  it('runChanged 推送（本任务）→ 重拉 runs / 未决请求 / 任务行', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('#task-1');
    expect(mockApi.task.listRuns).toHaveBeenCalledTimes(1);
    const cb = mockApi.task.onTaskRunChanged.mock.calls[0]![0] as (e: {
      taskId: string;
      runId: string;
      status: string;
    }) => void;
    cb({ taskId: 'task-1', runId: 'run-1', status: 'waiting_human' });
    await waitFor(() => expect(mockApi.task.listRuns).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mockApi.human.list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mockApi.task.get).toHaveBeenCalledTimes(2));
  });

  it('runChanged 推送（他任务）→ 不刷新', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('#task-1');
    const cb = mockApi.task.onTaskRunChanged.mock.calls[0]![0] as (e: {
      taskId: string;
      runId: string;
      status: string;
    }) => void;
    cb({ taskId: 'task-other', runId: 'run-x', status: 'running' });
    // 轮询间隔外无第二次拉取（get 首载 1 次 + listRuns/human 各 1 次保持不变）
    expect(mockApi.task.listRuns).toHaveBeenCalledTimes(1);
    expect(mockApi.human.list).toHaveBeenCalledTimes(1);
  });
});

describe('TaskDetailPanel 未决请求聚合（Task 24，预览 #20）', () => {
  it('pending 行渲染：计数标题 + kind 徽标 + 标题截断行 + 「到会话处理」按钮；点击跳会话', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'waiting_human' }));
    mockApi.human.list.mockResolvedValue([
      makeHumanRequest({ id: 'req-1', kind: 'tool_gate', title: '写授权：psql -f migrations/0042.sql' }),
      makeHumanRequest({ id: 'req-2', kind: 'question' }),
    ]);
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByTestId('task-pending-requests')).toBeInTheDocument();
    expect(mockApi.human.list).toHaveBeenCalledWith({ taskId: 'task-1' });
    expect(screen.getByText('未决请求（2）')).toBeInTheDocument();
    expect(screen.getByTestId('task-pending-row-req-1')).toHaveTextContent('工具门');
    expect(screen.getByTestId('task-pending-row-req-1')).toHaveTextContent('写授权：psql -f migrations/0042.sql');
    expect(screen.getByTestId('task-pending-row-req-2')).toHaveTextContent('提问');
    // 跳转：selectSession + 切 im 视图
    fireEvent.click(within(screen.getByTestId('task-pending-row-req-2')).getByRole('button', { name: '到会话处理' }));
    await waitFor(() => expect(sessionState.selectSession).toHaveBeenCalledWith('sess-exec'));
    expect(uiState.setActiveView).toHaveBeenCalledWith('im');
  });

  it('最早超时预警：有 deadline 的行显示剩余分钟提示', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'waiting_human' }));
    mockApi.human.list.mockResolvedValue([
      makeHumanRequest({ id: 'req-d', deadlineAt: Date.now() + 3 * 60_000 }),
    ]);
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByTestId('task-pending-requests');
    expect(screen.getByText(/1 项等待 · 最早 3 分钟后超时预警/)).toBeInTheDocument();
  });

  it('无未决请求 → 聚合区不渲染', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('#task-1');
    expect(screen.queryByTestId('task-pending-requests')).not.toBeInTheDocument();
  });
});

describe('TaskDetailPanel 验收操作区（Task 24，预览 #21）', () => {
  it('submitted → 显示验收操作区；「验收通过」→ task.accept', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'submitted' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '验收通过' }));
    await waitFor(() => expect(mockApi.task.accept).toHaveBeenCalledWith('task-1'));
  });

  it('打回流：弹 RejectReasonDialog → 空理由禁用确认 → 填理由确认 → task.reject(taskId, reason)', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'submitted' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '打回返工' }));
    // 复用 #17 弹框：空理由禁用（弹框自身契约，此处锁集成路径）
    const reason = screen.getByRole('textbox', { name: '打回理由' });
    const confirm = screen.getByRole('button', { name: '确认打回' });
    expect(confirm).toBeDisabled();
    fireEvent.change(reason, { target: { value: '未覆盖待支付库存锁定场景' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(mockApi.task.reject).toHaveBeenCalledWith('task-1', '未覆盖待支付库存锁定场景'));
    expect(screen.queryByRole('dialog', { name: '打回返工' })).not.toBeInTheDocument();
  });

  it('非 submitted（in_progress / waiting_human）→ 验收操作区不渲染', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('进行中');
    expect(screen.queryByTestId('task-acceptance')).not.toBeInTheDocument();
  });

  it('验收失败 → 错误条可见（不静默吞）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'submitted' }));
    mockApi.task.accept.mockRejectedValue(new Error('任务已被并发打回'));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '验收通过' }));
    expect(await screen.findByText(/任务已被并发打回/)).toBeInTheDocument();
  });
});

describe('TaskDetailPanel 头部形态与委派副标（S5，CONTRACT #24/#25）', () => {
  it('头部两行形态：#id 行与任务名行分离（CONTRACT #25 标题；2026-12-15 §5.4 由合并主行改两行）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText('#task-1')).toBeInTheDocument();
    expect(screen.getByText('示例任务')).toBeInTheDocument();
  });

  // 2026-12-09 修复 F2：主行模板曾写死 `#T-{id}` 前缀，而任务 id 本身已是 `T-001`，
  // 面板顶栏与看板卡片又都是 `#{id}`——于是详情标题显示成「#T-T-001」。
  it('#id 行不重复前缀：id 已是 T-001 → 只显示一次（修复前是 #T-T-001）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ id: 'T-001', status: 'in_progress' }));
    render(<TaskDetailPanel taskId="T-001" onClose={() => {}} />);
    expect(await screen.findByText('#T-001')).toBeInTheDocument();
    expect(screen.getByText('示例任务')).toBeInTheDocument();
    expect(screen.queryByText(/#T-T-/)).not.toBeInTheDocument();
  });

  it('out 行 → 副标「→ 节点名 · 工作站」（routing 目标 getNodes 解析 + 账本 workspaceName）', async () => {
    mockApi.task.get.mockResolvedValue(
      makeTask({
        status: 'submitted',
        delegationRole: 'out',
        delegationId: 'dele-1',
        routing: { mode: 'node', groupId: 'grp-1', targetNodeId: 'node-b' },
      }),
    );
    mockApi.hub.taskList.mockResolvedValue({
      tasks: [
        { taskId: 'dele-1', targetNodeId: 'node-b', workspaceName: 'dev-ws', status: 'running', title: 'x', createdAt: 1, updatedAt: 2 },
      ],
    });
    mockApi.hub.getNodes.mockResolvedValue([{ nodeId: 'node-b', nodeName: '节点B' }]);
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByTestId('task-route-line')).toHaveTextContent('→ 节点B · dev-ws');
  });

  it('getNodes 失败 → 节点段降级短码（工作站段仍在，不整行丢弃）', async () => {
    mockApi.task.get.mockResolvedValue(
      makeTask({
        status: 'in_progress',
        delegationRole: 'out',
        delegationId: 'dele-1',
        routing: { mode: 'node', groupId: 'grp-1', targetNodeId: 'node-b-12345678' },
      }),
    );
    mockApi.hub.taskList.mockResolvedValue({
      tasks: [
        { taskId: 'dele-1', targetNodeId: 'node-b-12345678', workspaceName: 'dev-ws', status: 'running', title: 'x', createdAt: 1, updatedAt: 2 },
      ],
    });
    mockApi.hub.getNodes.mockRejectedValue(new Error('hub 离线'));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByTestId('task-route-line')).toHaveTextContent('→ node…5678 · dev-ws');
  });

  it('本地任务（delegationRole=null）→ 副标整行不渲染，hub 两口零调用', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    await screen.findByText('#task-1');
    expect(screen.getByText('示例任务')).toBeInTheDocument();
    expect(screen.queryByTestId('task-route-line')).not.toBeInTheDocument();
    expect(mockApi.hub.taskList).not.toHaveBeenCalled();
    expect(mockApi.hub.getNodes).not.toHaveBeenCalled();
  });

  it('run 时间线 submitted 状态词走短版「待验收」（CONTRACT #24 长版废除）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'submitted' }));
    mockApi.task.listRuns.mockResolvedValue([
      makeRun({ runNo: 1, status: 'submitted', endedAt: 2000 }),
    ]);
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByTestId('task-run-timeline')).toBeInTheDocument();
    expect(screen.getByTestId('task-run-row-1')).toHaveTextContent('run #1 待验收');
    expect(screen.getByTestId('task-run-row-1')).not.toHaveTextContent('已提交待验收');
  });
});

// ═══ 插件总闸（spec 2026-12-05-plugin-master-switch-agents R6）+ 2026-12-07 跟进（方案 C）：指派 agent 一格 ═══
// 指派的 agent 所属插件在本工作空间停用 → 「指派 agent」一格的名字后带「插件已停用」行内标记。
// 2026-12-07 方案 C：名字单行截断（truncate + title 全名）；标记排不下才换到名字下方——有没有标记
// 都是同一串类名。jsdom 量不了布局：这里锁的是类名结构（设计 2026-12-07-plugin-unavailable-followup §4.2）。
describe('TaskDetailPanel 指派 agent 一格：名字单行截断，「插件已停用」标记排不下才换行（2026-12-07 方案 C）', () => {
  const VALUE_WRAP = 'inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 text-secondary';
  const NAME_ROW = 'flex min-w-0 max-w-full items-center gap-1';
  const SHAPE_C_CLASS =
    'inline-flex items-center whitespace-nowrap shrink-0 rounded px-1 py-[3px] text-[11px] leading-none bg-status-warning-tint text-status-warning';

  /** 成员清单行；unavailable = 所属插件在本工作空间停用（被挂起但保留 lastRunning = true） */
  function mkMember(instanceId: string, agentName: string, unavailable = false): WorkspaceAgentMember {
    return {
      instanceId,
      workspaceId: 'ws-1',
      agentDefinitionId: `def-${instanceId}`,
      agentUserId: `agent:${instanceId}`,
      agentName,
      iconEmoji: '',
      hasApiKeyOverride: false,
      lastRunning: true,
      createdAt: '2026-12-05T00:00:00.000Z',
      unavailableReason: unavailable ? 'plugin_disabled' : null,
    };
  }

  /** 「指派 agent」那一格的值行（外层）：标签行的下一个兄弟 */
  async function assigneeValue(): Promise<HTMLElement> {
    await screen.findByText('指派 agent');
    return screen.getByText('指派 agent').nextElementSibling as HTMLElement;
  }

  afterEach(() => {
    useAgentStore.setState({ members: [] });
  });

  it('指派的 agent 不可用（lastRunning 仍为 true）→ 名字单行截断（truncate + title 全名）；标记排在外层、那一行之后；类名逐字', async () => {
    useAgentStore.setState({ members: [mkMember('inst-nav', '导航员', true)] });
    mockApi.task.get.mockResolvedValue(
      makeTask({ status: 'draft', executionSessionId: null, assigneeAgentId: 'inst-nav' }),
    );
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);

    const value = await assigneeValue();
    expect(value.className).toBe(VALUE_WRAP);
    const row = value.firstElementChild as HTMLElement;
    expect(row.className).toBe(NAME_ROW);
    // 图标不参与收缩：名字再长，图标也是 11 × 11（整分支评审 Important 1）
    const icon = row.querySelector('svg');
    expect(icon).toHaveAttribute('width', '11');
    expect(icon).toHaveClass('shrink-0');
    const name = within(row).getByTitle('导航员');
    expect(name.className).toBe('truncate');
    expect(name.textContent).toBe('导航员');
    // 外层只有两个元素：那一行在前，标记紧随其后（排不下时标记换到下一行——靠外层的 flex-wrap）
    const tag = within(value).getByText('插件已停用');
    expect(value.children).toHaveLength(2);
    expect(value.lastElementChild).toBe(tag);
    expect(tag.className).toBe(SHAPE_C_CLASS);
    expect(tag.querySelector('svg')).toBeNull();
  });

  it('指派的 agent 可用 → 同一串类名，没有标记', async () => {
    useAgentStore.setState({ members: [mkMember('inst-nav', '导航员')] });
    mockApi.task.get.mockResolvedValue(
      makeTask({ status: 'draft', executionSessionId: null, assigneeAgentId: 'inst-nav' }),
    );
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);

    const value = await assigneeValue();
    expect(value.className).toBe(VALUE_WRAP);
    expect(value.firstElementChild?.className).toBe(NAME_ROW);
    expect(within(value).getByTitle('导航员').className).toBe('truncate');
    expect(value.children).toHaveLength(1);
    expect(within(value).queryByText('插件已停用')).toBeNull();
  });
});

// ═══ F6（2026-12-09 修复，评审的范围外观察）：切换任务时关闭已打开的弹窗 ═══
// editOpen / rejectOpen 是组件内状态，[taskId] 的 effect 只重置了 task 与 actionError——
// 选中任务从 A 变成 B 后弹窗不关：编辑弹窗标题跟着变「编辑任务 #B」，表单里还是 A 的
// 预填值，保存会把 A 的字段写进 B。鼠标路径被遮罩挡住，键盘 Tab 能摸到面板里的「母任务」
// 链接触发切换——所以修复要把两个弹窗一起关掉。
describe('TaskDetailPanel 切换任务时关闭弹窗（F6）', () => {
  afterEach(() => {
    mockApi.agent.listMembers.mockReset().mockRejectedValue(new Error('no ipc in test'));
    mockApi.team.list.mockReset().mockRejectedValue(new Error('no ipc in test'));
    mockApi.session.list.mockReset().mockRejectedValue(new Error('no ipc in test'));
  });

  it('打开任务 A 的编辑弹窗后选中任务 B → 编辑弹窗关闭（不把 A 的表单带进 B）', async () => {
    const taskA = makeTask({ id: 'T-A', title: '任务 A', status: 'draft' });
    const taskB = makeTask({ id: 'T-B', title: '任务 B', status: 'draft' });
    mockApi.task.get.mockImplementation(async (id: string) => (id === 'T-B' ? taskB : taskA));
    // 编辑弹窗打开时会拉成员 / 团队 / 会话候选（弹窗自身的数据面）
    mockApi.agent.listMembers.mockResolvedValue([]);
    mockApi.team.list.mockResolvedValue([]);
    mockApi.session.list.mockResolvedValue([]);

    const { rerender } = render(<TaskDetailPanel taskId="T-A" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '编辑任务' }));
    expect(await screen.findByRole('dialog', { name: '编辑任务 #T-A' })).toBeInTheDocument();

    rerender(<TaskDetailPanel taskId="T-B" onClose={() => {}} />);
    // 面板标题跟着换成 B（#id 行 + 标题行），且旧的编辑弹窗不残留
    expect(await screen.findByText('#T-B')).toBeInTheDocument();
    expect(screen.getByText('任务 B')).toBeInTheDocument();
    // 按「编辑任务」查（不按 #T-A）：F6 缺陷的形态正是弹窗不关、标题跟着 B 变成
    // 「编辑任务 #T-B」——按 #T-A 查会在修复前也为 null，丢掉鉴别力（2026-12-09 复审）
    expect(screen.queryByRole('dialog', { name: /编辑任务/ })).not.toBeInTheDocument();
  });

  it('打开任务 A 的打回弹窗后选中任务 B → 打回弹窗关闭', async () => {
    const taskA = makeTask({ id: 'T-A', title: '任务 A', status: 'submitted' });
    const taskB = makeTask({ id: 'T-B', title: '任务 B', status: 'submitted' });
    mockApi.task.get.mockImplementation(async (id: string) => (id === 'T-B' ? taskB : taskA));

    const { rerender } = render(<TaskDetailPanel taskId="T-A" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '打回返工' }));
    expect(screen.getByRole('dialog', { name: '打回返工' })).toBeInTheDocument();

    rerender(<TaskDetailPanel taskId="T-B" onClose={() => {}} />);
    expect(await screen.findByText('#T-B')).toBeInTheDocument();
    expect(screen.getByText('任务 B')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '打回返工' })).not.toBeInTheDocument();
  });
});

// ═══ 单列分区重排（spec 2026-12-15-task-board-ui-design §5.4；落位表 §5.6）═══
// jsdom 量不了布局：这里锁的是 testid / 类名 / 结构契约（DOM 序、容器归属）。
// 用例一律不传 width（缺省 = TASK_DETAIL_WIDTH_DEFAULT 640 → 单列）；双栏分支的锁见文末「双栏布局」describe。
describe('单列分区重排（spec 2026-12-15 §5.4）', () => {
  /** 多行描述：锁「纯文本 pre-wrap 维持」——换行与空行逐字保留，不被截断或归一 */
  const DESC = '修复导出 PDF 中文乱码。\n\n现象：\n1. 简体中文全部显示为方块';
  /** getByText 的字符串匹配不归一查询串（只归一节点文本）——多行文本查询用压平后的形态 */
  const DESC_FLAT = DESC.replace(/\s+/g, ' ');

  /** 描述卡所在的滚动区列容器（卡 → section 分区 → 滚动区） */
  const scrollAreaOfCard = (card: HTMLElement): HTMLElement =>
    card.parentElement?.parentElement as HTMLElement;

  it('头部两行：#id+徽标行与标题行分离，标题 14px/600 类名', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    // #id 与任务名分属两个元素（getByText 各自命中）；合并标题「#id 任务名」不再存在
    const idEl = await screen.findByText('#task-1');
    const titleEl = screen.getByText('示例任务');
    expect(screen.queryByText('#task-1 示例任务')).not.toBeInTheDocument();
    expect(titleEl).toHaveClass('text-[14px]', 'font-semibold');
    // 终审修复波 M3：无空格的长标题在头部内折行，不把根容器撑出横向滚动（jsdom 量不了布局，只锁类名在位）
    expect(titleEl).toHaveClass('break-words');
    // 行 1 = #id + 状态徽标 + 派生徽标（待收尾）+ 关闭 X；行 2 = 标题——头部容器的一对相邻子元素
    const row1 = idEl.parentElement as HTMLElement;
    expect(row1).toContainElement(screen.getByText('进行中'));
    expect(row1).toContainElement(screen.getByText('待收尾'));
    expect(row1).toContainElement(screen.getByRole('button', { name: '关闭' }));
    expect(row1).not.toContainElement(titleEl);
    expect(row1.nextElementSibling).toContainElement(titleEl);
  });

  it('描述进任务描述分区卡（surface-2 卡 + max-h-220 内滚类）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress', description: DESC }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText('任务描述')).toBeInTheDocument();
    const card = screen.getByTestId('task-detail-desc-card');
    expect(card).toHaveClass('bg-surface-2', 'max-h-[220px]', 'overflow-y-auto');
    // §5.4 描述卡定值：border-subtle + rounded-md + p-3，纯文本 whitespace-pre-wrap 维持
    expect(card).toHaveClass('border', 'border-subtle', 'rounded-md', 'p-3', 'whitespace-pre-wrap');
    // 终审修复波 M1：无空格的长路径 / URL 在卡内折行（jsdom 量不了布局，这里只锁类名在位）
    expect(card).toHaveClass('break-words');
    // 描述文本在卡内（逐字保留换行；查询串用压平形态，见 DESC_FLAT）
    const descEl = within(card).getByText(DESC_FLAT);
    expect(descEl).toHaveClass('whitespace-pre-wrap');
    expect(card.textContent).toBe(DESC);
    // 分区标题在前、卡紧随其后（同一分区的相邻子元素）
    expect(screen.getByText('任务描述').nextElementSibling).toBe(card);
  });

  it('描述为空 → 分区常驻 + 「暂无描述」空态（R6）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress', description: '' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText('任务描述')).toBeInTheDocument();
    expect(screen.getByText('暂无描述')).toBeInTheDocument();
    // 空态文案在卡内——分区与卡都不随描述为空而消失（旧实现是 `task.description &&` 条件渲染）
    const card = screen.getByTestId('task-detail-desc-card');
    expect(within(card).getByText('暂无描述')).toBeInTheDocument();
    expect(card).toHaveClass('bg-surface-2', 'max-h-[220px]', 'overflow-y-auto');
  });

  it('描述只含空白（空格 / 换行）→ 也显示「暂无描述」，不渲染空白正文（终审修复波 M4）', async () => {
    // 只含空格与换行的描述对真值判断为「有内容」——改前会渲染成一张空白卡
    const BLANK = '  \n ';
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress', description: BLANK }));
    const { unmount } = render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    expect(await screen.findByText('任务描述')).toBeInTheDocument();
    let card = screen.getByTestId('task-detail-desc-card');
    expect(within(card).getByText('暂无描述')).toBeInTheDocument();
    // 卡里只有空态 span：没有落一个只含空白的正文文本节点
    expect(card.textContent).toBe('暂无描述');
    expect(card.children).toHaveLength(1);
    expect(card.firstElementChild).toHaveClass('text-tertiary');
    unmount();

    // 有非空白内容就渲染正文，且渲染原文——判断用 trim()，首尾空白与换行逐字保留（不被 trim 掉）
    const PADDED = '  正文首尾的空白要保留\n第二行  ';
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress', description: PADDED }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    card = await screen.findByTestId('task-detail-desc-card');
    expect(card.textContent).toBe(PADDED);
    expect(within(card).queryByText('暂无描述')).toBeNull();
  });

  it('基本信息分区：meta 网格类名（grid-cols-2 gap-x-4 gap-y-2）', async () => {
    // startedAt 置位：让条件字段「执行进度」也进网格（字段集与条件渲染不变）
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress', startedAt: 1000 }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    const title = await screen.findByText('基本信息');
    // 分区标题之后紧跟 meta 网格容器
    const grid = title.nextElementSibling as HTMLElement;
    expect(grid).toHaveClass('grid', 'grid-cols-2', 'gap-x-4', 'gap-y-2', 'text-xs');
    // 字段集不变：常驻字段与条件字段的标签都在网格内
    expect(within(grid).getByText('优先级')).toBeInTheDocument();
    expect(within(grid).getByText('创建时间')).toBeInTheDocument();
    expect(within(grid).getByText('执行进度')).toBeInTheDocument();
  });

  it('操作栏分组：主操作组 + 取消任务 danger-outline 分离', async () => {
    // in_progress：主操作组 = 暂停 + 催收尾；取消任务在组外右侧
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    const { unmount } = render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    const pause = await screen.findByRole('button', { name: '暂停' });
    const actions = screen.getByTestId('task-detail-actions');
    const primaryGroup = pause.parentElement as HTMLElement;
    expect(primaryGroup.parentElement).toBe(actions);
    expect(primaryGroup).toHaveClass('flex-1');
    expect(pause).toHaveClass('flex-1');
    expect(within(primaryGroup).getByRole('button', { name: '催收尾' })).toHaveClass('flex-1');
    const cancel = within(actions).getByRole('button', { name: '取消任务' });
    expect(cancel).toHaveClass('border-status-error', 'text-status-error');
    // 危险操作与主操作分离：不在主操作组内、不参与 flex-1 平铺
    expect(primaryGroup).not.toContainElement(cancel);
    expect(cancel.parentElement).toBe(actions);
    expect(cancel).not.toHaveClass('flex-1');
    unmount();

    // draft（可编辑）：编辑同在主操作组内，组内 flex-1
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'draft', executionSessionId: null }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    const edit = await screen.findByRole('button', { name: '编辑任务' });
    expect(edit).toHaveClass('flex-1');
    const actionsDraft = screen.getByTestId('task-detail-actions');
    expect(within(actionsDraft).getByRole('button', { name: '编辑任务' })).toBe(edit);
    expect(within(actionsDraft).getByRole('button', { name: '取消任务' })).toHaveClass(
      'border-status-error',
      'text-status-error',
    );
  });

  it('readOnly（归档）→ 操作栏整栏不渲染', async () => {
    mockApi.task.get.mockResolvedValue(
      makeTask({ status: 'in_progress', archivedAt: 1700000000000 }),
    );
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    // 先等任务行渲染出来（只读标识只在渲染后出现）再断言——「加载中」态下 testid 缺席是假绿
    expect(await screen.findByText('已归档 · 只读')).toBeInTheDocument();
    expect(screen.queryByTestId('task-detail-actions')).toBeNull();
  });

  it('警示块（draft 未指派 / errorMessage）在徽标行与描述分区之间', async () => {
    mockApi.task.get.mockResolvedValue(
      makeTask({
        status: 'draft',
        assigneeAgentId: null,
        executionSessionId: null,
        errorMessage: '指派 agent 已不在工作空间',
      }),
    );
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    const draftWarn = await screen.findByText(/尚未指派委派目标/);
    const errorBlock = screen.getByText('指派 agent 已不在工作空间');
    // 终审修复波 M3：两个警示块（draft 未指派提示 / errorMessage）都带 break-words——errorMessage
    // 常含无空格的长路径，不折行会把滚动区撑出横向滚动（同族第三个「操作失败」错误条的锁见操作矩阵用例）
    expect(draftWarn).toHaveClass('break-words');
    expect(errorBlock).toHaveClass('break-words');
    const card = screen.getByTestId('task-detail-desc-card');
    // DOM 序：头部徽标（行 1）→ draft 警示 → errorMessage → 描述卡
    const statusBadge = screen.getByText('草稿');
    expect(follows(statusBadge, draftWarn)).toBe(true);
    expect(follows(draftWarn, errorBlock)).toBe(true);
    expect(follows(errorBlock, card)).toBe(true);
    // 警示块与描述分区同在滚动区列容器里（徽标在头部，不在滚动区）
    const scrollArea = scrollAreaOfCard(card);
    expect(scrollArea).toContainElement(screen.getByText('任务描述'));
    expect(draftWarn.parentElement).toBe(scrollArea);
    expect(errorBlock.parentElement).toBe(scrollArea);
    expect(statusBadge.parentElement).not.toBe(scrollArea);
    expect(scrollArea).toHaveClass('p-4', 'flex', 'flex-col', 'gap-4');
  });

  it('滚动区是面板的滚动容器（min-h-0 + overflow-y-auto：头部与操作栏不随内容滚走）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
    const card = await screen.findByTestId('task-detail-desc-card');
    const scrollArea = scrollAreaOfCard(card);
    // flex 子项默认 min-height:auto 收不下去：不加 min-h-0 时内容一长，整个面板连头部 /
    // 操作栏一起滚。§5.4「滚动区」/ §5.5「操作栏固定底部」/ 预览都是只有滚动区内滚
    expect(scrollArea).toHaveClass('flex-1', 'min-h-0', 'overflow-y-auto');
    // 头部 → 滚动区 → 操作栏：面板根容器的三个直接子元素
    const row1 = screen.getByText('#task-1').parentElement as HTMLElement;
    const header = row1.parentElement as HTMLElement;
    expect(header.parentElement).toBe(scrollArea.parentElement);
    expect(header.nextElementSibling).toBe(scrollArea);
    expect(scrollArea.nextElementSibling).toBe(screen.getByTestId('task-detail-actions'));
    // 滚动区的直接子项一律是块级容器（section / div）：行内元素或按钮直接做 flex 子项会被默认的
    // align-items:stretch 拉到整列宽——「进入执行会话 →」右侧的空白就成了可点 / 可悬停区
    const enterSession = screen.getByRole('button', { name: '进入执行会话 →' });
    expect(enterSession.parentElement).not.toBe(scrollArea);
    expect(enterSession.parentElement?.tagName).toBe('DIV');
    for (const child of Array.from(scrollArea.children)) {
      expect(['SECTION', 'DIV']).toContain(child.tagName);
    }
  });

  /** 滚动区直接子项的身份：有 testid 用 testid；两个新分区按分区标题；进入执行会话按链接文案 */
  function sectionLabel(el: Element): string {
    const testid = el.getAttribute('data-testid');
    if (testid !== null) return testid;
    const node = el as HTMLElement;
    if (within(node).queryByText('任务描述') !== null) return '分区:任务描述';
    if (within(node).queryByText('基本信息') !== null) return '分区:基本信息';
    if (within(node).queryByRole('button', { name: '进入执行会话 →' }) !== null) {
      return '进入执行会话';
    }
    return `其它:<${el.tagName.toLowerCase()}>`;
  }

  it('分区顺序：任务描述 → 基本信息 → run 时间线 → 未决请求 → 验收操作 → 变更查看 → 进入执行会话', async () => {
    // 七个分区全部到齐的夹具：submitted（验收操作区）+ 有 run + 有未决请求 + 账本有变更
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'submitted' }));
    mockApi.task.listRuns.mockResolvedValue([
      makeRun({ runNo: 1, status: 'submitted', endedAt: 2000 }),
    ]);
    mockApi.human.list.mockResolvedValue([makeHumanRequest({ id: 'req-1', kind: 'question' })]);
    mockApi.journal.list.mockResolvedValue([makeJournalEntry()]);
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);

    // 各分区按自己的查询定位（不靠位置），等七个全部渲染出来
    const descSection = (await screen.findByText('任务描述')).parentElement as HTMLElement;
    const basicSection = (await screen.findByText('基本信息')).parentElement as HTMLElement;
    const runTimeline = await screen.findByTestId('task-run-timeline');
    const pendingRequests = await screen.findByTestId('task-pending-requests');
    const acceptance = await screen.findByTestId('task-acceptance');
    const changesView = await screen.findByTestId('task-changes-view');
    const enterSession = (await screen.findByRole('button', { name: '进入执行会话 →' }))
      .parentElement as HTMLElement;

    // 整体钉死（失败时直接打印滚动区子项的实际顺序）：七个分区都是滚动区的直接子项，且滚动区里
    // 除它们之外没有别的——对调 / 挪位 / 中间插一项都红（下一个任务把分区拆进两列时，单列这一侧的序不许变）
    const scrollArea = scrollAreaOfCard(screen.getByTestId('task-detail-desc-card'));
    for (const section of [
      descSection,
      basicSection,
      runTimeline,
      pendingRequests,
      acceptance,
      changesView,
      enterSession,
    ]) {
      expect(section.parentElement).toBe(scrollArea);
    }
    expect(Array.from(scrollArea.children).map(sectionLabel)).toEqual([
      '分区:任务描述',
      '分区:基本信息',
      'task-run-timeline',
      'task-pending-requests',
      'task-acceptance',
      'task-changes-view',
      '进入执行会话',
    ]);
    // DOM 序（compareDocumentPosition）：§5.4 分区序逐对相邻
    expect(follows(descSection, basicSection)).toBe(true);
    expect(follows(basicSection, runTimeline)).toBe(true);
    expect(follows(runTimeline, pendingRequests)).toBe(true);
    expect(follows(pendingRequests, acceptance)).toBe(true);
    expect(follows(acceptance, changesView)).toBe(true);
    expect(follows(changesView, enterSession)).toBe(true);
  });
});

// ═══ 双栏布局（spec 2026-12-15-task-board-ui-design §5.5；落位表 §5.6）═══
// width ≥ TASK_DETAIL_DUAL_THRESHOLD（900）时体区切成「左功能区 / 右任务描述」两列：头部通栏、操作栏整宽。
// jsdom 量不了布局：这里锁的是 testid / 类名 / 结构契约（容器归属、DOM 序、阈值两侧）。
// 阈值两侧的宽度写字面量 899 / 900（不取常量）：锁的就是「899 单列、900 双栏」这两个点本身。
describe('双栏布局（spec §5.5，阈值 900）', () => {
  /** 头部容器：#id 所在的行 1 的父节点 */
  const headerOf = (): HTMLElement =>
    (screen.getByText('#task-1').parentElement as HTMLElement).parentElement as HTMLElement;

  it('width=900 → 双栏：左功能区列 + 右描述列，栅格类 1.2fr/1fr', async () => {
    mockApi.task.get.mockResolvedValue(
      makeTask({ status: 'in_progress', description: '修复导出 PDF 中文乱码' }),
    );
    mockApi.task.listRuns.mockResolvedValue([makeRun({ runNo: 1 })]);
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} width={900} />);

    const colFunctional = await screen.findByTestId('task-detail-col-functional');
    const colDesc = screen.getByTestId('task-detail-col-desc');
    // 体区栅格容器 = 两列的共同父节点：§5.5 定值 1.2fr / 1fr + gap-5 + p-4 + min-h-0；
    // flex-1 = 占满头部与操作栏之间的剩余高度（操作栏因此固定在底部）
    const grid = colFunctional.parentElement as HTMLElement;
    expect(colDesc.parentElement).toBe(grid);
    expect(grid).toHaveClass(
      'grid',
      'grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]',
      'gap-5',
      'p-4',
      'min-h-0',
      'flex-1',
    );
    // 两列次序 = 栅格列序：左功能区在前、右描述在后；体区里除这两列没有别的
    expect(Array.from(grid.children)).toEqual([colFunctional, colDesc]);

    // 左列（功能区）：独立滚动，分区沿用单列的纵向流间距（flex 列 + gap-4）；基本信息 / run 时间线在列内
    expect(colFunctional).toHaveClass('flex', 'flex-col', 'gap-4', 'min-h-0', 'overflow-y-auto');
    expect(within(colFunctional).getByText('基本信息')).toBeInTheDocument();
    expect(within(colFunctional).getByTestId('task-run-timeline')).toBeInTheDocument();
    expect(within(colFunctional).queryByText('任务描述')).toBeNull();

    // 右列 = 任务描述分区：描述卡在列内，撑满列整高、卡内独立滚动（flex-1 min-h-0 overflow-y-auto）；
    // 不再带单列的 max-h-[220px]（那是「卡内滚 220px」，会把右列压成一条）。
    // 卡的 flex-1 靠右列这一侧成立：右列得是 flex 列容器，且作为栅格项带 min-h-0（默认 min-height:auto
    // 会让长描述把栅格行撑高）——只给卡加 flex-1 不够
    expect(within(colDesc).getByText('任务描述')).toBeInTheDocument();
    expect(colDesc).toHaveClass('flex', 'flex-col', 'min-h-0');
    const card = within(colDesc).getByTestId('task-detail-desc-card');
    expect(card).toHaveClass('flex-1', 'min-h-0', 'overflow-y-auto');
    expect(card).not.toHaveClass('max-h-[220px]');
    // 终审修复波 M1：双栏描述卡与单列同款——无空格的长路径 / URL 在卡内折行
    expect(card).toHaveClass('whitespace-pre-wrap', 'break-words');
    expect(card).toHaveTextContent('修复导出 PDF 中文乱码');

    // 头部通栏：头部是体区的前一个兄弟（面板根的直接子节点），不落在任一列内
    const header = headerOf();
    expect(grid.previousElementSibling).toBe(header);
    expect(header).not.toContainElement(colFunctional);
    expect(header).not.toContainElement(colDesc);
  });

  it('width=899 → 仍单列（边界）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} width={899} />);
    // 先等任务行渲染出来再断言——「加载中」态下列 testid 缺席是假绿
    await screen.findByText('#task-1');
    expect(screen.queryByTestId('task-detail-col-functional')).toBeNull();
    expect(screen.queryByTestId('task-detail-col-desc')).toBeNull();
    // 仍是单列形态：描述卡在滚动区里、卡内滚 220px（不是整高内滚）
    const card = screen.getByTestId('task-detail-desc-card');
    expect(card).toHaveClass('max-h-[220px]');
    expect(card).not.toHaveClass('flex-1');
  });

  it('双栏描述为空 → 右列常驻「暂无描述」', async () => {
    mockApi.task.get.mockResolvedValue(
      makeTask({ status: 'in_progress', description: '' }),
    );
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} width={900} />);
    const colDesc = await screen.findByTestId('task-detail-col-desc');
    // 分区与卡都不随描述为空而消失（右列不塌陷），空态文案在右列的卡内——与单列同款（R6 两布局一致）
    expect(within(colDesc).getByText('任务描述')).toBeInTheDocument();
    const card = within(colDesc).getByTestId('task-detail-desc-card');
    expect(within(card).getByText('暂无描述')).toBeInTheDocument();
    expect(card).toHaveClass('flex-1', 'min-h-0', 'overflow-y-auto');
  });

  it('双栏下操作栏整宽固定底部（不在任一列内）', async () => {
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'in_progress' }));
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} width={900} />);
    const colFunctional = await screen.findByTestId('task-detail-col-functional');
    const colDesc = screen.getByTestId('task-detail-col-desc');
    const actions = screen.getByTestId('task-detail-actions');
    const grid = colFunctional.parentElement as HTMLElement;
    // 操作栏是两列 grid 的兄弟节点：同一个父节点（面板根：头部 → 体区 → 操作栏）、紧跟在体区之后
    expect(actions.parentElement).toBe(grid.parentElement);
    expect(grid.nextElementSibling).toBe(actions);
    expect(colFunctional).not.toContainElement(actions);
    expect(colDesc).not.toContainElement(actions);
    // 「固定底部」的前提：体区占满头部与操作栏之间的剩余高度且可收缩（flex-1 + min-h-0）——
    // 不收缩的话内容一长，整个面板连操作栏一起滚（单列滚动区同一教训）
    expect(grid).toHaveClass('flex-1', 'min-h-0');
    expect(headerOf().nextElementSibling).toBe(grid);
  });

  it('双栏下警示块置功能区顶部', async () => {
    mockApi.task.get.mockResolvedValue(
      makeTask({
        status: 'draft',
        assigneeAgentId: null,
        executionSessionId: null,
        errorMessage: '指派 agent 已不在工作空间',
      }),
    );
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} width={1000} />);
    const colFunctional = await screen.findByTestId('task-detail-col-functional');
    const draftWarn = screen.getByText(/尚未指派委派目标/);
    const errorBlock = screen.getByText('指派 agent 已不在工作空间');
    const basicSection = screen.getByText('基本信息').parentElement as HTMLElement;
    // 警示块在左列内、排在基本信息分区之前（置顶）：draft 警示是左列第一项 → errorMessage → 基本信息
    expect(colFunctional.firstElementChild).toBe(draftWarn);
    expect(draftWarn.parentElement).toBe(colFunctional);
    expect(errorBlock.parentElement).toBe(colFunctional);
    expect(basicSection.parentElement).toBe(colFunctional);
    expect(follows(draftWarn, errorBlock)).toBe(true);
    expect(follows(errorBlock, basicSection)).toBe(true);
    // 警示块只落在功能区：右列（任务描述）里没有——单列是「徽标行与描述分区之间」，双栏挪进功能区顶部
    const colDesc = screen.getByTestId('task-detail-col-desc');
    expect(within(colDesc).queryByText(/尚未指派委派目标/)).toBeNull();
    expect(within(colDesc).queryByText('指派 agent 已不在工作空间')).toBeNull();
  });

  it('双栏左列分区顺序：基本信息 → run 时间线 → 未决请求 → 验收操作 → 变更查看 → 进入执行会话', async () => {
    // 六个分区全部到齐的夹具（与单列「分区顺序」用例同形）：submitted（验收操作区）+ 有 run + 有未决请求 + 账本有变更
    mockApi.task.get.mockResolvedValue(makeTask({ status: 'submitted' }));
    mockApi.task.listRuns.mockResolvedValue([
      makeRun({ runNo: 1, status: 'submitted', endedAt: 2000 }),
    ]);
    mockApi.human.list.mockResolvedValue([makeHumanRequest({ id: 'req-1', kind: 'question' })]);
    mockApi.journal.list.mockResolvedValue([makeJournalEntry()]);
    render(<TaskDetailPanel taskId="task-1" onClose={() => {}} width={1000} />);

    // 各分区按自己的查询定位（不靠位置），等六个全部渲染出来
    const basicSection = (await screen.findByText('基本信息')).parentElement as HTMLElement;
    const runTimeline = await screen.findByTestId('task-run-timeline');
    const pendingRequests = await screen.findByTestId('task-pending-requests');
    const acceptance = await screen.findByTestId('task-acceptance');
    const changesView = await screen.findByTestId('task-changes-view');
    const enterSession = (await screen.findByRole('button', { name: '进入执行会话 →' }))
      .parentElement as HTMLElement;
    const colFunctional = screen.getByTestId('task-detail-col-functional');

    // 整体钉死（失败时直接打印左列子项的实际顺序）：六个分区都是左列的直接子项，且左列里除它们之外
    // 没有别的——本夹具无警示块；对调 / 挪位 / 中间插一项都红。单列「分区顺序」用例锁的是另一侧
    expect(Array.from(colFunctional.children)).toEqual([
      basicSection,
      runTimeline,
      pendingRequests,
      acceptance,
      changesView,
      enterSession,
    ]);
  });
});
