// renderer/src/components/task-board/BoardCard.test.tsx
//
// 看板卡片静态渲染测试（看板重构 Task 11；UX 波 2 #1/#7）：
//   - 基础行：[高] 优先级前缀 + #短ID · 标题 + 状态徽标（task-status.ts 单源）
//   - 中间态徽标：session_queued →「排队中」、paused →「已暂停」（spec §5.2，
//     状态徽标天然按底层状态词表渲染，不占列）
//   - 平铺模式 groupChip：组色低透明底+组色文字/边框（fg/bg 由父层解析传入，
//     UX 波 2 #7）；未知/无色 → 中性回退；null / 不传 → 不渲染
//   - 点击回调 + selected 的 aria-pressed 语义
//   - 右键菜单全状态（UX 波 2 #1）：终态出「归档」（spec §5.2，调 task.store.archive
//     成功即本地剔除 / 失败 toast）；可编辑态（draft/pending，isEditableStatus
//     单源）出「编辑」打开内嵌 EditTaskDialog；执行管线中间态无编辑无归档；
//     全状态首位「顶置/取消顶置」（迁移 050，调 task.store.pin 乐观更新）
//   - 插件总闸（spec 2026-12-05 R6）+ 2026-12-07 方案 C：执行者所属插件在本工作空间停用 → 名字单行截断，
//     名字后带「插件已停用」行内标记（管理 / 展示面：保留并标；标记排不下才换到名字下方）
//   - 循环规则摘要（cron 化 Task 13，设计 R9/R10 · V48/V49）：cron / 旧编码 / 坏规则
//     都由 describeRecurrence 给同一句；卡片单行 truncate + title 全文
// mock 边界对齐 TaskCard.test：仅 mock IPC（window.api），store 用真实实现。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { BoardCard } from './BoardCard';
import type { ImMessage, TaskRow, WorkspaceAgentMember } from '../../ipc/types';
import type { StreamState } from '../../stores/stream.store';
import { useAgentStore } from '../../stores/agent.store';
import { useSessionStore } from '../../stores/session.store';
import { useStreamStore } from '../../stores/stream.store';
import { useTaskStore } from '../../stores/task.store';
import { Toast, dismissToast } from '../ui/Toast';

const mockApi = {
  agent: { listMembers: vi.fn().mockRejectedValue(new Error('no ipc')) },
  team: { list: vi.fn().mockRejectedValue(new Error('no ipc')) },
  session: { list: vi.fn().mockRejectedValue(new Error('no ipc')) },
  // ipc 代理命名空间缓存按首次访问拷贝——transition 键必须先于首个用例存在
  task: { archive: vi.fn(), setPinned: vi.fn(), transition: vi.fn() },
};

const base: TaskRow = {
  id: 'T-001', workspaceId: 'ws1', title: '任务A', description: '', status: 'assigned',
  sourceSessionId: null, sourceMessageId: null, creatorUserId: 'owner', executionSessionId: null,
  assigneeAgentId: null, targetTeamId: null, targetSessionId: null, recurrenceParentId: null,
  priority: 0, scheduledAt: null, recurrenceRule: null, deadlineAt: null, queuePosition: null,
  runtimeInstanceId: null, estimatedTokens: null, actualTokens: null, toolCallsUsed: 0,
  errorMessage: null, sourceNodeId: null, createdAt: 0, updatedAt: 0, startedAt: null, completedAt: null,
  currentRunId: null, submittedAt: null, acceptedAt: null, delegationRole: null, autoAccept: false,
  groupId: null, pinnedAt: null, archivedAt: null, routing: { mode: 'local' }, delegationId: null, origin: 'user', parentTaskId: null,
    recurrenceChainRoot: null,
};

beforeEach(() => {
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
  mockApi.agent.listMembers.mockClear();
  mockApi.task.archive.mockReset().mockResolvedValue(undefined);
  mockApi.task.setPinned.mockReset().mockImplementation(async (_id: string, pinned: boolean) =>
    ({ ...base, pinnedAt: pinned ? 12345 : null }),
  );
  useAgentStore.setState({ members: [], teams: [] });
  useTaskStore.setState({ tasks: [], selectedTaskId: null, loading: false, error: null });
  dismissToast(); // toast 单例复位，防跨用例串扰
});

describe('BoardCard 基础渲染', () => {
  it('渲染 #短ID · 标题 + 状态徽标；点击回调 onClick', () => {
    const onClick = vi.fn();
    render(<BoardCard task={base} selected={false} onClick={onClick} />);
    expect(screen.getByText(/#T-001 · 任务A/)).toBeInTheDocument();
    expect(screen.getByText('排队中')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /任务A/ }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('优先级 10 → 标题前缀 [高]', () => {
    render(<BoardCard task={{ ...base, priority: 10 }} selected={false} onClick={() => {}} />);
    expect(screen.getByText('[高]')).toBeInTheDocument();
  });

  it('优先级 0 → 无优先级前缀', () => {
    render(<BoardCard task={base} selected={false} onClick={() => {}} />);
    expect(screen.queryByText('[高]')).not.toBeInTheDocument();
    expect(screen.queryByText('[中]')).not.toBeInTheDocument();
    expect(screen.queryByText('[低]')).not.toBeInTheDocument();
  });

  it('selected=true → aria-pressed=true（选中语义）', () => {
    render(<BoardCard task={base} selected={true} onClick={() => {}} />);
    expect(screen.getByRole('button', { name: /任务A/ }).getAttribute('aria-pressed')).toBe('true');
  });
});

// 2026-12-09 修复 F1（真机验收 D5）：184px 泳道里，进行中的任务标题被「进行中」+
// 「待收尾」两枚不收缩的芯片挤成竖排。修法：头部可换行、标题回到 basis 0 但带保底
// 宽度（`flex-1 min-w-[88px]`）——单枚三字状态徽标（实测 52）时 88+6+52=146 ≤ 内容宽
// 146，仍在同一行、标题长满剩余宽度（与改前的 flex-1 一致）；两枚芯片（实测 108）时
// 88+6+108=202 > 146（232px 列 202 > 192），芯片换到第二行。
// jsdom 量不了布局——这里锁类名契约，真实像素由静态复现 + 真机验收量。
describe('BoardCard 头部换行（F1：徽标组放不下时换到标题下方）', () => {
  it('头部 flex-wrap + gap-y-1；标题 flex-1 + min-w-[88px]（不是 flex-auto）；徽标组 shrink-0 + ml-auto', () => {
    render(
      <BoardCard
        task={{ ...base, status: 'in_progress', executionSessionId: 'sess-exec' }}
        selected={false}
        onClick={() => {}}
      />,
    );
    const title = screen.getByText(/#T-001 · 任务A/);
    expect(title).toHaveClass('flex-1', 'min-w-[88px]');
    // 真机验收 D1：flex-auto 的 basis 取 max-content，两字标题就会把单枚徽标挤到第二行
    expect(title).not.toHaveClass('flex-auto');
    // 头部容器：放得下不换行、放不下换行（行间距 gap-y-1，列间距 gap-x-1.5 不变）
    const head = title.parentElement!;
    expect(head).toHaveClass('flex', 'flex-wrap', 'items-start', 'justify-between', 'gap-x-1.5', 'gap-y-1');
    // 徽标组：不参与收缩；换行后靠右
    const badges = title.nextElementSibling!;
    expect(badges).toHaveClass('flex', 'shrink-0', 'ml-auto');
    // 「进行中」+「待收尾」两枚芯片确实同在这个徽标组里（本缺陷的触发形态）
    expect(within(badges as HTMLElement).getByText('进行中')).toBeInTheDocument();
    expect(within(badges as HTMLElement).getByText('待收尾')).toBeInTheDocument();
  });
});

describe('BoardCard 中间态徽标（spec §5.2：不占列，徽标表达）', () => {
  it('session_queued → 显示「排队中」', () => {
    render(
      <BoardCard task={{ ...base, status: 'session_queued' }} selected={false} onClick={() => {}} />,
    );
    expect(screen.getByText('排队中')).toBeInTheDocument();
  });

  it('paused → 显示「已暂停」', () => {
    render(<BoardCard task={{ ...base, status: 'paused' }} selected={false} onClick={() => {}} />);
    expect(screen.getByText('已暂停')).toBeInTheDocument();
  });
});

describe('BoardCard 平铺模式组 chip', () => {
  it('groupChip 传入（未解析色）→ 中性回退仍显示组名', () => {
    render(
      <BoardCard
        task={base}
        selected={false}
        onClick={() => {}}
        groupChip={{ name: 'v2.1.0 看板重构', color: 'accent', fg: null, bg: null }}
      />,
    );
    expect(screen.getByText('v2.1.0 看板重构')).toBeInTheDocument();
  });

  it('groupChip=null → 不渲染组名（泳道模式省略 chip）', () => {
    render(<BoardCard task={base} selected={false} onClick={() => {}} groupChip={null} />);
    expect(screen.queryByText('v2.1.0 看板重构')).not.toBeInTheDocument();
  });

  it('不传 groupChip → 不渲染', () => {
    render(<BoardCard task={base} selected={false} onClick={() => {}} />);
    // 元信息行不因缺 chip 崩溃，标题行仍在
    expect(screen.getByText(/任务A/)).toBeInTheDocument();
  });

  it('fg/bg 解析传入 → 组色渲染：低透明底 + 组色文字/边框（UX 波 2 #7）', () => {
    render(
      <BoardCard
        task={base}
        selected={false}
        onClick={() => {}}
        groupChip={{
          name: '前端组',
          color: 'accent',
          fg: 'rgb(var(--accent-500))',
          bg: 'color-mix(in srgb, rgb(var(--accent-500)) 14%, transparent)',
        }}
      />,
    );
    const chip = screen.getByText('前端组');
    expect(chip.style.backgroundColor).toBe(
      'color-mix(in srgb, rgb(var(--accent-500)) 14%, transparent)',
    );
    expect(chip.style.color).toBe('rgb(var(--accent-500))');
    expect(chip.style.borderColor).toBe('rgb(var(--accent-500))');
  });

  it('自定义 hex 组色 → 原值前景 + 原值22 底色（UX 波 2 #5/#7）', () => {
    render(
      <BoardCard
        task={base}
        selected={false}
        onClick={() => {}}
        groupChip={{ name: '自定义组', color: '#ff8800', fg: '#ff8800', bg: '#ff880022' }}
      />,
    );
    const chip = screen.getByText('自定义组');
    // jsdom CSSOM 把 #rrggbbaa 规范化为 rgba（0x22/255 ≈ 0.133）
    expect(chip.style.backgroundColor).toBe('rgba(255, 136, 0, 0.133)');
    expect(chip.style.color).toBe('rgb(255, 136, 0)');
    expect(chip.style.borderColor).toBe('rgb(255, 136, 0)');
  });

  it('fg/bg 为 null（未知/无色）→ 中性样式回退（bg-surface-2，无 inline 色）', () => {
    render(
      <BoardCard
        task={base}
        selected={false}
        onClick={() => {}}
        groupChip={{ name: '无色组', color: null, fg: null, bg: null }}
      />,
    );
    const chip = screen.getByText('无色组');
    expect(chip.className).toContain('bg-surface-2');
    expect(chip.style.backgroundColor).toBe('');
  });
});

describe('BoardCard 终态卡右键归档（spec §5.2）', () => {
  it.each(['completed', 'failed', 'cancelled'] as const)('终态 %s 右键 → 出「归档」菜单', (status) => {
    render(<BoardCard task={{ ...base, status }} selected={false} onClick={() => {}} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }));
    expect(screen.getByRole('button', { name: /归档/ })).toBeInTheDocument();
    // 终态不出编辑项（编辑入口仅非终态）
    expect(screen.queryByRole('button', { name: /^编辑$/ })).not.toBeInTheDocument();
  });

  it('点归档 → 调 ipc.task.archive(id) 且 store 本地剔除该行（卡片消失）', async () => {
    useTaskStore.setState({
      tasks: [base, { ...base, id: 'T-002', title: '任务B' }],
      selectedTaskId: null,
      loading: false,
      error: null,
    });
    const { unmount } = render(
      <BoardCard task={{ ...base, status: 'completed' }} selected={false} onClick={() => {}} />,
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }));
    fireEvent.click(screen.getByRole('button', { name: /归档/ }));

    await waitFor(() => {
      expect(mockApi.task.archive).toHaveBeenCalledWith('T-001');
    });
    // 真实 store 语义：归档成功即本地剔除（仅剩 T-002）
    await waitFor(() => {
      expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(['T-002']);
    });
    unmount();
  });

  it('归档失败（IPC reject）→ toast 显示错误，store 本地不动（错误路径）', async () => {
    mockApi.task.archive.mockRejectedValue(new Error('归档冲突'));
    useTaskStore.setState({
      tasks: [base],
      selectedTaskId: null,
      loading: false,
      error: null,
    });
    render(
      <>
        <BoardCard task={{ ...base, status: 'completed' }} selected={false} onClick={() => {}} />
        <Toast />
      </>,
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }));
    fireEvent.click(screen.getByRole('button', { name: /归档/ }));

    expect(await screen.findByTestId('ui-toast')).toHaveTextContent('归档失败: 归档冲突');
    // store.archive 失败 rethrow 且本地不动
    expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(['T-001']);
  });
});

describe('BoardCard 右键菜单编辑资格（isEditableStatus 单源，2026-09-30 收敛）', () => {
  it('可编辑态（draft）右键 → 出「编辑」菜单（不放行原生菜单）', () => {
    render(<BoardCard task={{ ...base, status: 'draft' }} selected={false} onClick={() => {}} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }));
    expect(screen.getByRole('button', { name: /^编辑$/ })).toBeInTheDocument();
    // 可编辑态非终态，不出归档项（主进程同样 reject）
    expect(screen.queryByRole('button', { name: /^归档$/ })).not.toBeInTheDocument();
  });

  it.each(['draft', 'pending'] as const)('可编辑态 %s 右键 → 出「编辑」菜单', (status) => {
    render(<BoardCard task={{ ...base, status }} selected={false} onClick={() => {}} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }));
    expect(screen.getByRole('button', { name: /^编辑$/ })).toBeInTheDocument();
  });

  it.each(['assigned', 'session_queued', 'in_progress', 'paused'] as const)(
    '执行管线 %s 右键 → 无「编辑」（顶置入口保留，归档仍不出）',
    (status) => {
      render(<BoardCard task={{ ...base, status }} selected={false} onClick={() => {}} />);
      fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }));
      expect(screen.queryByRole('button', { name: /^编辑$/ })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^顶置$/ })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^归档$/ })).not.toBeInTheDocument();
    },
  );

  it('点「编辑」→ 打开 EditTaskDialog（workspaceId 取 task.workspaceId）', async () => {
    // EditTaskDialog 打开即拉三类目标列表——mock 为空列表防未处理 rejection
    mockApi.agent.listMembers.mockResolvedValue([]);
    mockApi.team.list.mockResolvedValue([]);
    mockApi.session.list.mockResolvedValue([]);
    render(<BoardCard task={{ ...base, status: 'draft' }} selected={false} onClick={() => {}} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }));
    fireEvent.click(screen.getByRole('button', { name: /^编辑$/ }));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAttribute('aria-label', '编辑任务 #T-001');
    // 菜单点编辑后关闭
    expect(screen.queryByRole('button', { name: /^编辑$/ })).not.toBeInTheDocument();
  });

  it('可编辑卡不挂 EditTaskDialog 于关闭态（open=false 渲染 null，无对话框副作用）', () => {
    render(<BoardCard task={{ ...base, status: 'draft' }} selected={false} onClick={() => {}} />);
    // EditTaskDialog open=false 不渲染（卡片自身的 useTaskEntityNames 兜底拉取不计入）
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

// === 派生徽标「待收尾」（turn reconciliation spec §3.5）===
// 真实 store 语义：session.messagesBySession + stream.streams 联合推导。

const wrapUpMsg = (id: string): ImMessage => ({
  id,
  sessionId: 'sess-exec',
  sender: '@bot:x',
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
});

const wrapUpStream = (status: StreamState['status']): StreamState => ({
  thinking: '',
  text: '',
  toolCalls: [],
  todos: [],
  dispatches: [],
  status,
  events: [],
  segments: [],
  messageId: 'm-exec',
  startedAt: 0,
});

describe('BoardCard 派生徽标「待收尾」（spec §3.5）', () => {
  beforeEach(() => {
    useSessionStore.setState({ messagesBySession: new Map() });
    useStreamStore.setState({ streams: new Map() });
  });

  it('in_progress + 宿主会话无运行回合 → 与状态徽标并列显示「待收尾」（不替换进行中真相）', () => {
    render(
      <BoardCard
        task={{ ...base, status: 'in_progress', executionSessionId: 'sess-exec' }}
        selected={false}
        onClick={() => {}}
      />,
    );
    expect(screen.getByText('待收尾')).toBeInTheDocument();
    expect(screen.getByText('进行中')).toBeInTheDocument();
  });

  it('会话正在流式输出 → 不显示（运行回合在场）', () => {
    useSessionStore.setState({
      messagesBySession: new Map([['sess-exec', [wrapUpMsg('m-exec')]]]),
    });
    useStreamStore.setState({
      streams: new Map([['m-exec', wrapUpStream('streaming')]]),
    });
    render(
      <BoardCard
        task={{ ...base, status: 'in_progress', executionSessionId: 'sess-exec' }}
        selected={false}
        onClick={() => {}}
      />,
    );
    expect(screen.queryByText('待收尾')).not.toBeInTheDocument();
    expect(screen.getByText('进行中')).toBeInTheDocument();
  });

  it('completed → 不显示（终态）', () => {
    render(
      <BoardCard
        task={{ ...base, status: 'completed', executionSessionId: 'sess-exec' }}
        selected={false}
        onClick={() => {}}
      />,
    );
    expect(screen.queryByText('待收尾')).not.toBeInTheDocument();
  });

  it('无 executionSessionId 的 in_progress → 不显示（语义边界）', () => {
    render(
      <BoardCard task={{ ...base, status: 'in_progress' }} selected={false} onClick={() => {}} />,
    );
    expect(screen.queryByText('待收尾')).not.toBeInTheDocument();
  });
});

// ── 顶置（迁移 050）：图钉标识 + 右键菜单开关 ──────────────────────────────
describe('BoardCard 顶置', () => {  it('pinnedAt 非 null → 状态徽标左侧渲染图钉（aria-label 已顶置）', () => {
    render(<BoardCard task={{ ...base, pinnedAt: 999 }} selected={false} onClick={() => {}} />);
    expect(screen.getByLabelText('已顶置')).toBeInTheDocument();
  });

  it('pinnedAt null → 无图钉', () => {
    render(<BoardCard task={base} selected={false} onClick={() => {}} />);
    expect(screen.queryByLabelText('已顶置')).not.toBeInTheDocument();
  });

  it('未顶置右键 → 首位「顶置」项，点击调 store.pin(id, true)', async () => {
    useTaskStore.setState({ tasks: [base], selectedTaskId: null, loading: false, error: null });
    render(<BoardCard task={base} selected={false} onClick={() => {}} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }));
    fireEvent.click(screen.getByRole('button', { name: /^顶置$/ }));

    await waitFor(() => {
      expect(mockApi.task.setPinned).toHaveBeenCalledWith('T-001', true);
    });
    // 真实 store.pin：成功后权威行覆盖（mock 返回 pinnedAt=12345）
    await waitFor(() => {
      expect(useTaskStore.getState().tasks[0]!.pinnedAt).toBe(12345);
    });
  });

  it('已顶置右键 → 「取消顶置」项，点击调 store.pin(id, false)；终态卡同样可用', async () => {
    const done = { ...base, status: 'completed' as const, pinnedAt: 999 };
    useTaskStore.setState({ tasks: [done], selectedTaskId: null, loading: false, error: null });
    render(<BoardCard task={done} selected={false} onClick={() => {}} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }));
    // 终态卡菜单同时含「取消顶置」与「归档」
    fireEvent.click(screen.getByRole('button', { name: /取消顶置/ }));

    await waitFor(() => {
      expect(mockApi.task.setPinned).toHaveBeenCalledWith('T-001', false);
    });
    await waitFor(() => {
      expect(useTaskStore.getState().tasks[0]!.pinnedAt).toBeNull();
    });
  });

  it('pin 失败（IPC reject）→ toast 显示错误，store 回滚乐观值（错误路径）', async () => {
    mockApi.task.setPinned.mockRejectedValue(new Error('任务不存在'));
    useTaskStore.setState({ tasks: [base], selectedTaskId: null, loading: false, error: null });
    render(
      <>
        <BoardCard task={base} selected={false} onClick={() => {}} />
        <Toast />
      </>,
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }));
    fireEvent.click(screen.getByRole('button', { name: /^顶置$/ }));

    expect(await screen.findByTestId('ui-toast')).toHaveTextContent('顶置失败: 任务不存在');
    await waitFor(() => {
      expect(useTaskStore.getState().tasks[0]!.pinnedAt).toBeNull();
    });
  });
});

// ── M3.3 阻塞派生角标（blocked 非状态，与状态徽标并列；blockedBy 悬停摘要）────
describe('BoardCard 阻塞角标（M3.3 §2.2）', () => {
  it('blocked=true + blockedBy 在场 → 「阻塞」角标与状态徽标并列，title 含依赖 id', () => {
    render(
      <BoardCard
        task={{ ...base, blocked: true, blockedBy: ['T-7', 'T-8'] }}
        selected={false}
        onClick={() => {}}
      />,
    );
    const badge = screen.getByText('阻塞', { exact: true });
    expect(badge).toBeInTheDocument();
    // 并列不替换：状态徽标（排队中）仍在
    expect(screen.getByText('排队中')).toBeInTheDocument();
    expect(badge.closest('[title]')).toHaveAttribute('title', '等待依赖完成：T-7、T-8');
  });

  it('blockedBy 未填充（派生字段缺失）→ 角标在场，title 走兜底文案', () => {
    render(<BoardCard task={{ ...base, blocked: true }} selected={false} onClick={() => {}} />);
    const badge = screen.getByText('阻塞', { exact: true });
    expect(badge.closest('[title]')).toHaveAttribute('title', '等待未完成依赖');
  });

  it('blocked=false / undefined → 无阻塞角标（显隐门控）', () => {
    const { rerender } = render(<BoardCard task={{ ...base }} selected={false} onClick={() => {}} />);
    expect(screen.queryByText('阻塞', { exact: true })).not.toBeInTheDocument();
    rerender(<BoardCard task={{ ...base, blocked: false, blockedBy: [] }} selected={false} onClick={() => {}} />);
    expect(screen.queryByText('阻塞', { exact: true })).not.toBeInTheDocument();
    // blockedBy 在场但 blocked=false（数据不一致）→ 同样不渲染
    rerender(
      <BoardCard task={{ ...base, blocked: false, blockedBy: ['T-7'] }} selected={false} onClick={() => {}} />,
    );
    expect(screen.queryByText('阻塞', { exact: true })).not.toBeInTheDocument();
  });
});

// ── 派发链摘出任务看板 P3：看板卡片不再有派发分支（「编排」徽标、在途只读菜单、
// 顶置项按来源隐藏一并删除——派发行不上板，这些分支成了不可达代码）──────────
describe('BoardCard 不再有派发分支（派发链摘出任务看板 P3）', () => {

  // 非终态卡片右键一律弹出任务菜单（不再按来源区分——派发行不上板）
  it.each(['draft', 'in_progress'] as const)('%s 行右键 → 弹出任务菜单（含顶置项）', (status) => {
    render(<BoardCard task={{ ...base, status }} selected={false} onClick={() => {}} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }));
    expect(screen.getByLabelText(`任务菜单 ${base.title}`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^顶置$/ })).toBeInTheDocument();
  });

  it('卡片短 ID 沿用 UUID 前 6 位（不特判来源）', () => {
    render(
      <BoardCard
        task={{ ...base, id: 'a3f2c1d9-0000-0000-0000-000000000000', origin: 'peer_draft' }}
        selected={false}
        onClick={() => {}}
      />,
    );
    expect(screen.getByText(/#a3f2c1 · 任务A/)).toBeInTheDocument();
  });

});

// ── 1.10.0 平行草稿接收方行：来源徽标 + 拒收（BoardCanvas 分发到本卡）──────────

describe('BoardCard — 平行草稿行（1.10.0）', () => {
  beforeEach(() => {
    mockApi.task.transition.mockReset().mockResolvedValue({ ...base, status: 'cancelled' });
    mockApi.task.archive.mockClear();
  });

  const draft: TaskRow = {
    ...base,
    id: 'T-201',
    title: '外来草稿：排查登录超时',
    status: 'draft',
    origin: 'peer_draft',
    routing: { mode: 'node', groupId: 'g-peer', targetNodeId: 'node-self' },
    delegationId: 'T-hub01',
  };

  it('BD-1. origin=peer_draft → violet「平行草稿」徽标', () => {
    render(<BoardCard task={draft} selected={false} onClick={() => {}} />);
    expect(screen.getByText('平行草稿')).toBeInTheDocument();
  });

  it('BD-2. draft 态右键菜单：「拒收」+「编辑」并存（安排=编辑入口不被禁用）', () => {
    render(<BoardCard task={draft} selected={false} onClick={() => {}} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /外来草稿/ }));
    expect(screen.getByRole('button', { name: '拒收' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '编辑' })).toBeInTheDocument();
  });

  it('BD-3. 拒收两步确认：确认 → 行取消（transition cancelled）+ 归档（行消失）；取消则不动', async () => {
    const transition = mockApi.task.transition;
    render(<BoardCard task={draft} selected={false} onClick={() => {}} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /外来草稿/ }));
    fireEvent.click(screen.getByRole('button', { name: '拒收' }));
    // 确认弹窗在场（菜单已关——同名按钮仅确认钮一枚）；先走取消路径
    expect(await screen.findByRole('dialog', { name: '拒收平行草稿' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(transition).not.toHaveBeenCalled();
    // 再走确认路径
    fireEvent.contextMenu(screen.getByRole('button', { name: /外来草稿/ }));
    fireEvent.click(screen.getByRole('button', { name: '拒收' }));
    fireEvent.click(screen.getByRole('button', { name: '拒收' }));
    await waitFor(() => {
      // store.transition 透传第三参 extraPatch=undefined
      expect(transition).toHaveBeenCalledWith('T-201', 'cancelled', undefined);
      expect(mockApi.task.archive).toHaveBeenCalledWith('T-201');
    });
  });

  it('BD-4. 非 draft 态 peer_draft 行：无拒收项（已安排/执行中不可拒收）', () => {
    render(<BoardCard task={{ ...draft, status: 'in_progress' }} selected={false} onClick={() => {}} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /外来草稿/ }));
    expect(screen.queryByRole('button', { name: '拒收' })).not.toBeInTheDocument();
  });
});

// 2026-11-11 溢出修复回归锁：看板右击（如屏幕最底部卡片）菜单不得溢出视口。
describe('BoardCard 右键菜单视口钳制（溢出屏幕修复）', () => {
  const MENU_WIDTH = 140;
  const MENU_HEIGHT = 160;

  // 只还原本组 spy：restoreAllMocks 会连带清掉共享 mockApi 的 mockRejectedValue 实现
  const sizeSpies: Array<{ mockRestore: () => void }> = [];

  function mockMenuSize(width: number, height: number): void {
    sizeSpies.push(vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(width));
    sizeSpies.push(vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(height));
  }

  afterEach(() => {
    for (const spy of sizeSpies.splice(0)) spy.mockRestore();
  });

  it('视口内坐标不位移', () => {
    mockMenuSize(MENU_WIDTH, MENU_HEIGHT);
    render(<BoardCard task={base} selected={false} onClick={() => {}} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }), { clientX: 10, clientY: 20 });
    const menu = screen.getByLabelText('任务菜单 任务A');
    expect(parseFloat(menu.style.left)).toBe(10);
    expect(parseFloat(menu.style.top)).toBe(20);
  });

  it('右下角双溢出 → 菜单回移到视口内', () => {
    mockMenuSize(MENU_WIDTH, MENU_HEIGHT);
    render(<BoardCard task={base} selected={false} onClick={() => {}} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: /任务A/ }), { clientX: 2000, clientY: 2000 });
    const menu = screen.getByLabelText('任务菜单 任务A');
    expect(parseFloat(menu.style.left)).toBe(window.innerWidth - MENU_WIDTH - 8);
    expect(parseFloat(menu.style.top)).toBe(window.innerHeight - MENU_HEIGHT - 8);
  });
});

// v2 生命周期（Task 21，预览定值清单 #6/#10）：失败卡 errorMessage 一行
describe('BoardCard 失败 errorMessage 行（v2 生命周期）', () => {
  it('failed + errorMessage → 失败徽标 + error 字一行（truncate + title 全文）', () => {
    render(
      <BoardCard
        task={{ ...base, status: 'failed', errorMessage: 'Error: kubectl context expired: unable to connect to cluster' }}
        selected={false}
        onClick={() => {}}
      />,
    );
    expect(screen.getByText('失败', { selector: 'span.bg-status-error-tint' })).toBeInTheDocument();
    const line = screen.getByText(/kubectl context expired/);
    expect(line.className).toContain('truncate');
    expect(line.parentElement).toHaveAttribute('title', 'Error: kubectl context expired: unable to connect to cluster');
  });

  it('failed + errorMessage=null → 无错误行；errorMessage 残留但非 failed → 不显示', () => {
    const { unmount } = render(
      <BoardCard task={{ ...base, status: 'failed', errorMessage: null }} selected={false} onClick={() => {}} />,
    );
    expect(screen.queryByText(/Error:/)).not.toBeInTheDocument();
    unmount();
    render(
      <BoardCard
        task={{ ...base, status: 'in_progress', errorMessage: '旧残留错误' }}
        selected={false}
        onClick={() => {}}
      />,
    );
    expect(screen.queryByText(/旧残留错误/)).not.toBeInTheDocument();
  });

  it('waiting_human / submitted → 状态徽标终值色（warning / accent 投影）', () => {
    const { unmount } = render(
      <BoardCard task={{ ...base, status: 'waiting_human' }} selected={false} onClick={() => {}} />,
    );
    expect(screen.getByText('等待中', { selector: 'span.bg-status-warning-tint' })).toBeInTheDocument();
    unmount();
    render(<BoardCard task={{ ...base, status: 'submitted' }} selected={false} onClick={() => {}} />);
    expect(screen.getByText('待验收', { selector: 'span.bg-surface-active' })).toBeInTheDocument();
  });
});

// ═══ 插件总闸（spec 2026-12-05-plugin-master-switch-agents R6）+ 2026-12-07 跟进（方案 C）：执行者一项 ═══
// 执行者所属插件在本工作空间停用 → 名字后带「插件已停用」行内标记（UnavailableMemberTag，形状 C）。
// 2026-12-07 方案 C：名字单行截断（truncate + title 全名）；标记排在名字右边，排不下才换到名字下方
// （靠外层的 flex-wrap）——有没有标记都是同一串类名。jsdom 量不了布局：这里锁的是类名结构，
// 真实尺寸由预览的测量脚本与真机验收对（设计 2026-12-07-plugin-unavailable-followup §4.2）。
describe('BoardCard 执行者一项：名字单行截断，「插件已停用」标记排不下才换行（2026-12-07 方案 C）', () => {
  /**
   * 外层：排不下才换行。没有 self-start——分组标签与两行的执行者永远上不了同一行（flex 换行按各项的
   * 最大内容宽度收行），而可达的「标签 + 单行执行者」同行配置里 self-start 反而让执行者文字高出
   * 约一像素（整分支评审 Important 2，设计 R4 已撤销）
   */
  const EXEC_WRAP = 'inline-flex min-w-0 max-w-full flex-wrap items-center gap-1';
  /** 内层一行：图标 + 名字 */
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

  /** 名字那一格（带 title 全名）→ 内层一行 → 外层 */
  function executor(name: string): { name: HTMLElement; row: HTMLElement; wrap: HTMLElement } {
    const nameEl = screen.getByTitle(name);
    const row = nameEl.parentElement as HTMLElement;
    return { name: nameEl, row, wrap: row.parentElement as HTMLElement };
  }

  const renderCard = (assigneeAgentId: string): void => {
    render(<BoardCard task={{ ...base, assigneeAgentId }} selected={false} onClick={() => {}} />);
  };

  afterEach(() => {
    useAgentStore.setState({ members: [], teams: [] });
  });

  it('执行者不可用（lastRunning 仍为 true）→ 名字单行截断（truncate + title 全名）；标记是外层的直接子元素、排在「图标 + 名字」一行之后；类名逐字', () => {
    useAgentStore.setState({ members: [mkMember('inst-nav', '导航员', true)] });
    renderCard('inst-nav');

    const { name, row, wrap } = executor('导航员');
    expect(name.className).toBe('truncate');
    expect(name.textContent).toBe('导航员');
    expect(row.className).toBe(NAME_ROW);
    // 图标不参与收缩：名字再长，图标也是 11 × 11（整分支评审 Important 1——没写 shrink-0 时
    // 图标和名字按比例分摊收缩，长名下被压成 3.6px 宽的细屑）
    const icon = row.querySelector('svg');
    expect(icon).toHaveAttribute('width', '11');
    expect(icon).toHaveClass('shrink-0');
    expect(wrap.className).toBe(EXEC_WRAP);
    // 整行字号不变
    expect(wrap.parentElement?.className).toContain('text-[11px] text-tertiary');
    // 外层只有两个元素：那一行在前，标记紧随其后（排不下时标记换到下一行——靠外层的 flex-wrap）
    const tag = within(wrap).getByText('插件已停用');
    expect(wrap.children).toHaveLength(2);
    expect(wrap.firstElementChild).toBe(row);
    expect(wrap.lastElementChild).toBe(tag);
    expect(tag.className).toBe(SHAPE_C_CLASS);
    // 标记自身不带图标
    expect(tag.querySelector('svg')).toBeNull();
  });

  it('执行者可用 → 同一串类名（有没有标记不分支），没有标记', () => {
    useAgentStore.setState({ members: [mkMember('inst-nav', '导航员')] });
    renderCard('inst-nav');
    const { name, row, wrap } = executor('导航员');
    expect(wrap.className).toBe(EXEC_WRAP);
    expect(row.className).toBe(NAME_ROW);
    expect(name.className).toBe('truncate');
    expect(wrap.children).toHaveLength(1);
    expect(screen.queryByText('插件已停用')).not.toBeInTheDocument();
  });

  it('名字含空白 → 仍单行截断，title 给原样全名', () => {
    const odd = '代码 图谱\n分析助手';
    useAgentStore.setState({ members: [mkMember('inst-odd', odd)] });
    // 含换行的 title 用 getByTitle 查不到（testing-library 只规范化元素一侧的空白、匹配串原样比较），直接读属性
    const { container } = render(
      <BoardCard task={{ ...base, assigneeAgentId: 'inst-odd' }} selected={false} onClick={() => {}} />,
    );
    const name = container.querySelector('span.truncate[title]') as HTMLElement;
    expect(name.getAttribute('title')).toBe(odd);
    expect(name.textContent).toBe(odd);
  });

  it('执行者已不在成员清单里（已移出）→ 名字回退 ID 片段，仍带 title、同一结构、没有标记', () => {
    useAgentStore.setState({ members: [] });
    renderCard('inst-gone-9999');
    const { name, wrap } = executor('inst-gon');
    expect(name.textContent).toBe('inst-gon');
    expect(wrap.className).toBe(EXEC_WRAP);
    expect(screen.queryByText('插件已停用')).not.toBeInTheDocument();
  });
});

// ═══ 循环规则一项（cron 化 Task 13，设计 R9/R10 · 预览定值 V48/V49）═══
// 摘要与设置界面摘要块同一句（describeRecurrence 单源，规则模块镜像）；卡片单行
// 截断、title 悬停全文；存量 every: 规则的文字不变。
describe('BoardCard 循环规则一项：人话摘要单行截断（cron 化 · 设计 R10）', () => {
  it('cron 规则 → 显示人话摘要（与摘要块同一句），文字 truncate + title 全文；外层与图标类名逐字（V48）', () => {
    const text = '周一到周五 08:15、08:45、12:15、12:45';
    render(
      <BoardCard task={{ ...base, recurrenceRule: 'cron:15,45 8,12 * * 1-5' }} selected={false} onClick={() => {}} />,
    );
    const textEl = screen.getByText(text).closest('.truncate') as HTMLElement;
    expect(textEl).toHaveAttribute('title', text);
    // 外层结构照预览定值 V48（与同一行执行者名字的截断写法一致）
    expect(textEl.parentElement?.className).toBe('inline-flex min-w-0 max-w-full items-center gap-1');
    // 图标不参与收缩（shrink-0）：文字再长，图标也是 11 × 11（不写时图标和文字按比例
    // 分摊收缩，长文本下图标被压成细屑——仓库实录）
    const icon = textEl.parentElement?.querySelector('svg');
    expect(icon).toHaveAttribute('width', '11');
    expect(icon).toHaveClass('shrink-0');
  });

  it.each<[string, string]>([
    ['daily@09:00', '每天 09:00'],
    ['weekly@1,09:00', '每周一 09:00'],
    ['every:30m', '每 30 分钟'],
    ['???', '???'],
  ])('旧编码 / 坏规则 %s → 卡片文字 %s（V49，与摘要块同一句）', (rule, text) => {
    render(<BoardCard task={{ ...base, recurrenceRule: rule }} selected={false} onClick={() => {}} />);
    expect(screen.getByText(text)).toBeInTheDocument();
  });
});
