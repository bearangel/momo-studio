// renderer/src/components/task-board/EditTaskDialog.test.tsx
//
// K5 回归锁：任务编辑对话框——此前任务创建后无任何编辑入口。
//   - 打开时按现有 TaskRow 预填（标题/优先级/委派目标；循环规则交 RecurrenceField 归一回填）
//   - 提交走 task.store.update（经真实 store → ipc.task.update），互斥三列
//     按目标类型只写一列
//   - 目标类型选了但未选对象 → 保存禁用
//   - 插件总闸（spec 2026-12-05-plugin-master-switch-agents R6）：委派目标候选不列
//     不可用的插件智能体；当前指派不可用时下拉以中性占位选项选中态占位（value = 当前指派 id）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { EditTaskDialog } from './EditTaskDialog';
import type { TaskRow } from '../../ipc/types';
import { useTaskStore } from '../../stores/task.store';
import { useWorkspaceStore } from '../../stores/workspace.store';

const mockApi = {
  hub: undefined as unknown,
  task: {
    update: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue([]),
    // 循环规则预览（RecurrenceField 挂载合法规则后 250ms 防抖调用）；定义处备好再装桩
    previewRecurrence: vi.fn().mockResolvedValue({ valid: true, error: null, summary: '每天 09:00', expression: '0 9 * * *', nextRuns: [] }),
  },
  agent: {
    listMembers: vi.fn().mockResolvedValue([
      { instanceId: 'inst-1', agentName: 'coder' },
      { instanceId: 'inst-2', agentName: 'pm-agent' },
    ]),
  },
  team: {
    list: vi.fn().mockResolvedValue([{ id: 'team-1', name: '研发一组' }]),
  },
  session: {
    list: vi.fn().mockResolvedValue([{ id: 'sess-1', title: '架构评审' }]),
  },
};

function makeTask(overrides: Partial<TaskRow>): TaskRow {
  return {
    id: 'T-001',
    workspaceId: 'ws-1',
    title: '原始标题',
    description: '原始描述',
    status: 'assigned',
    priority: 5,
    sourceSessionId: null,
    sourceMessageId: null,
    creatorUserId: 'owner',
    executionSessionId: null,
    assigneeAgentId: 'inst-1',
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
  mockApi.task.update.mockClear().mockResolvedValue(undefined);
  useTaskStore.setState({ tasks: [] });
});

function renderDialog(task: TaskRow, onSaved = vi.fn()): void {
  render(
    <EditTaskDialog
      open
      onClose={() => {}}
      onSaved={onSaved}
      task={task}
      workspaceId="ws-1"
    />,
  );
}

/** 弹窗里的表单元素。F4（2026-12-09）：按钮行移进 Dialog footer 后不再在 form 里，
 *  程序化提交从 dialog 取 form（断言本身不放宽） */
function getForm(): HTMLFormElement {
  return screen.getByRole('dialog').querySelector('form')!;
}

describe('EditTaskDialog 预填', () => {
  it('打开时预填标题/描述/优先级/指派', async () => {
    renderDialog(makeTask({}));
    const titleInput = (await screen.findByDisplayValue('原始标题')) as HTMLInputElement;
    expect(titleInput).toBeInTheDocument();
    expect(screen.getByDisplayValue('原始描述')).toBeInTheDocument();
    expect(screen.getByDisplayValue('coder')).toBeInTheDocument(); // 指派下拉选中 inst-1
    expect(screen.getByText('编辑任务 #T-001')).toBeInTheDocument();
  });

  it('团队目标预填 targetKind=team', async () => {
    renderDialog(
      makeTask({ assigneeAgentId: null, targetTeamId: 'team-1' }),
    );
    const kindSelect = await screen.findByLabelText('委派目标类型');
    expect((kindSelect as HTMLSelectElement).value).toBe('team');
    await waitFor(() => {
      expect((screen.getByLabelText('委派目标') as HTMLSelectElement).value).toBe('team-1');
    });
  });
});

// ═══ 循环规则 cron 化（Task 12）：编辑弹窗接入 RecurrenceField ═══
// value 传打开瞬间的规则快照、recurrence 只由组件 onChange 写入——组件与弹窗在同一次
// 提交里挂载，子组件的挂载回调先于弹窗的重置 effect 执行，归一规则 / 错误不会被覆盖。
// 锁四件事：
//   - 旧编码原样保存即归一入库（daily@09:00 → cron:0 9 * * *），其他字段不动
//   - 库里的坏规则 → 报错在场、保存禁用（先改成合法或选回不重复才能保存）
//   - 带 cron 规则的任务不改规则直接保存，补丁规则串原样（Task 6 评审——旧弹窗每次
//     保存都发 recurrenceRule: null，会把规则清空）
//   - 不带规则的任务保存，补丁规则是 null
describe('EditTaskDialog 循环规则（RecurrenceField 接入，Task 12）', () => {
  it('旧编码任务回填成「每天 09:00」；原样保存后规则换成 cron，计划开始时间等其他字段不动', async () => {
    renderDialog(makeTask({ status: 'draft', recurrenceRule: 'daily@09:00', scheduledAt: 1735689600000 }));
    await screen.findByText('编辑任务 #T-001');
    expect(screen.getByRole('radio', { name: '每天' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: '9 点' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.submit(getForm());
    await waitFor(() => expect(mockApi.task.update).toHaveBeenCalled());
    const patch = mockApi.task.update.mock.calls[0]![1] as { recurrenceRule: string | null; scheduledAt: number | null };
    expect(patch.recurrenceRule).toBe('cron:0 9 * * *');
    expect(patch.scheduledAt).toBe(1735689600000);
  });

  it('循环规则报错时保存被禁用', async () => {
    renderDialog(makeTask({ status: 'draft', recurrenceRule: '???' }));
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  });

  it('带 cron 规则的任务打开后不改规则直接保存 → 补丁里的规则串原样', async () => {
    renderDialog(makeTask({ status: 'draft', recurrenceRule: 'cron:0 8-18/2 * * 1-5' }));
    await screen.findByText('编辑任务 #T-001');
    fireEvent.submit(getForm());
    await waitFor(() => expect(mockApi.task.update).toHaveBeenCalled());
    const patch = mockApi.task.update.mock.calls[0]![1] as { recurrenceRule: string | null };
    expect(patch.recurrenceRule).toBe('cron:0 8-18/2 * * 1-5');
  });

  it('不带规则的任务保存 → 补丁里的规则是 null', async () => {
    renderDialog(makeTask({ status: 'draft' }));
    await screen.findByText('编辑任务 #T-001');
    fireEvent.submit(getForm());
    await waitFor(() => expect(mockApi.task.update).toHaveBeenCalled());
    const patch = mockApi.task.update.mock.calls[0]![1] as { recurrenceRule: string | null };
    expect(patch.recurrenceRule).toBeNull();
  });

  // V44 / V45（编辑侧）：带 cron 规则打开即显示；选回不重复（rule 为 null）后消失
  it('计划开始说明行：带 cron 规则打开即显示，选回不重复后消失', async () => {
    renderDialog(makeTask({ status: 'draft', recurrenceRule: 'cron:0 9 * * *' }));
    await screen.findByText('编辑任务 #T-001');
    expect(screen.getByText('留空：带时间点规则的任务，启动后等到下一个时间点再跑')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: '不重复' }));
    expect(screen.queryByText('留空：带时间点规则的任务，启动后等到下一个时间点再跑')).not.toBeInTheDocument();
  });

  // 重新打开另一条任务按新快照回填：value 传打开瞬间的 task.recurrenceRule（组件只在
  // 挂载时读），关闭即卸载、换任务重开即按 B 的规则重建模型
  // ── 复审后存量修复（2026-12-08 复审点名）：验收方式只在首次挂载求值 task.autoAccept，──
  // ── 而两个父组件（详情面板 / 看板卡片）常驻挂载、只翻转 open——不重置会把上一个任务 ──
  // ── 的验收方式带进下一个（补丁恒带 autoAccept，直接保存就写错数据）─────────────────

  it('验收方式随打开瞬间的任务重置：A（自动）关闭后换 B（人工）打开，显示人工、保存写 false', async () => {
    const taskA = makeTask({ status: 'draft', autoAccept: true });
    const { rerender } = render(
      <EditTaskDialog open onClose={() => {}} onSaved={() => {}} task={taskA} workspaceId="ws-1" />,
    );
    await screen.findByText('编辑任务 #T-001');
    expect(screen.getByRole('radio', { name: /^自动验收/ })).toBeChecked();
    rerender(<EditTaskDialog open={false} onClose={() => {}} onSaved={() => {}} task={taskA} workspaceId="ws-1" />);
    rerender(
      <EditTaskDialog
        open
        onClose={() => {}}
        onSaved={() => {}}
        task={makeTask({ status: 'draft', autoAccept: false })}
        workspaceId="ws-1"
      />,
    );
    expect(screen.getByRole('radio', { name: /^人工验收/ })).toBeChecked();
    fireEvent.submit(getForm());
    await waitFor(() => expect(mockApi.task.update).toHaveBeenCalled());
    const patch = mockApi.task.update.mock.calls[0]![1] as { autoAccept: boolean };
    expect(patch.autoAccept).toBe(false);
  });

  it('改了验收方式不保存就关闭 → 重开显示任务库里存的值', async () => {
    const taskA = makeTask({ status: 'draft', autoAccept: true });
    const { rerender } = render(
      <EditTaskDialog open onClose={() => {}} onSaved={() => {}} task={taskA} workspaceId="ws-1" />,
    );
    await screen.findByText('编辑任务 #T-001');
    expect(screen.getByRole('radio', { name: /^自动验收/ })).toBeChecked();
    // 显式改人工（不保存，直接关）
    fireEvent.click(screen.getByRole('radio', { name: /^人工验收/ }));
    expect(screen.getByRole('radio', { name: /^人工验收/ })).toBeChecked();
    rerender(<EditTaskDialog open={false} onClose={() => {}} onSaved={() => {}} task={taskA} workspaceId="ws-1" />);
    rerender(<EditTaskDialog open onClose={() => {}} onSaved={() => {}} task={taskA} workspaceId="ws-1" />);
    // 任务存的还是 autoAccept: true → 重开显示自动（未保存的改动不跨开合泄漏）
    expect(screen.getByRole('radio', { name: /^自动验收/ })).toBeChecked();
  });

  it('重新打开另一条任务按新快照回填：规则 A 关闭后换规则 B 打开，界面是 B 的回填', async () => {
    const taskA = makeTask({ status: 'draft', recurrenceRule: 'cron:0 9 * * *' });
    const { rerender } = render(
      <EditTaskDialog open onClose={() => {}} onSaved={() => {}} task={taskA} workspaceId="ws-1" />,
    );
    await screen.findByText('编辑任务 #T-001');
    expect(screen.getByRole('radio', { name: '每天' })).toHaveAttribute('aria-checked', 'true');
    rerender(<EditTaskDialog open={false} onClose={() => {}} onSaved={() => {}} task={taskA} workspaceId="ws-1" />);
    rerender(
      <EditTaskDialog
        open
        onClose={() => {}}
        onSaved={() => {}}
        task={makeTask({ status: 'draft', recurrenceRule: 'cron:0 8-18/2 * * 1-5' })}
        workspaceId="ws-1"
      />,
    );
    expect(screen.getByRole('radio', { name: '每周' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText('在时间段内重复')).toBeChecked();
    expect((screen.getByLabelText('起始时间') as HTMLInputElement).value).toBe('08:00');
    expect((screen.getByLabelText('结束时间') as HTMLInputElement).value).toBe('18:00');
  });

  // handleSubmit 的报错守卫是按钮禁用之外的另一道：程序化提交（fireEvent.submit）绕过
  // 按钮也不能把报错状态下的任务规则清空
  it('规则报错时程序化提交（fireEvent.submit）不发 task.update（按钮禁用之外的守卫）', async () => {
    renderDialog(makeTask({ status: 'draft', recurrenceRule: '???' }));
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.submit(getForm());
    expect(mockApi.task.update).not.toHaveBeenCalled();
  });
});

// K8 回归锁：预填是打开瞬间的快照语义——父组件（TaskDetailPanel）5s 轮询
// 会用新对象引用刷新 task prop，若预填 effect 依赖 task 引用，用户填写中的
// 表单会被外部快照静默重置（委派目标选型被打回「不指派」——用户主机报告）
describe('EditTaskDialog 快照语义（K8）', () => {
  it('K8: 打开后 task prop 引用变化（详情轮询刷新）不重置表单选择', async () => {
    const base = makeTask({ status: 'draft', assigneeAgentId: null, targetTeamId: null, targetSessionId: null });
    const { rerender } = render(
      <EditTaskDialog
        open
        onClose={() => {}}
        onSaved={() => {}}
        task={base}
        workspaceId="ws-1"
      />,
    );

    const kindSelect = (await screen.findByLabelText(
      '委派目标类型',
    )) as HTMLSelectElement;
    fireEvent.change(kindSelect, { target: { value: 'agent' } });
    expect(kindSelect.value).toBe('agent');

    // 模拟详情面板 5s 轮询：同一任务数据、新对象引用
    rerender(
      <EditTaskDialog
        open
        onClose={() => {}}
        onSaved={() => {}}
        task={makeTask({ ...base })}
        workspaceId="ws-1"
      />,
    );

    expect((screen.getByLabelText('委派目标类型') as HTMLSelectElement).value).toBe('agent');
  });

  it('K8: 打开 A（自动验收）后点人工，换 task 引用重渲染 → 人工仍选中（验收方式无独立 effect）', async () => {
    const taskA = makeTask({ status: 'draft', autoAccept: true });
    const { rerender } = render(
      <EditTaskDialog open onClose={() => {}} onSaved={() => {}} task={taskA} workspaceId="ws-1" />,
    );
    await screen.findByText('编辑任务 #T-001');
    expect(screen.getByRole('radio', { name: /^自动验收/ })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /^人工验收/ }));
    expect(screen.getByRole('radio', { name: /^人工验收/ })).toBeChecked();
    // 详情面板 5s 轮询：同一任务数据、新对象引用（仍带 autoAccept: true）
    rerender(
      <EditTaskDialog
        open
        onClose={() => {}}
        onSaved={() => {}}
        task={makeTask({ ...taskA })}
        workspaceId="ws-1"
      />,
    );
    expect(screen.getByRole('radio', { name: /^人工验收/ })).toBeChecked();
  });

  it('K8: 重新打开（open false→true）时按最新 task 快照重新预填', async () => {
    const base = makeTask({ status: 'draft', assigneeAgentId: null, targetTeamId: null, targetSessionId: null });
    const { rerender } = render(
      <EditTaskDialog
        open={false}
        onClose={() => {}}
        onSaved={() => {}}
        task={base}
        workspaceId="ws-1"
      />,
    );

    // 保存后任务已指派 agent（新数据）→ 重新打开应预填 agent
    rerender(
      <EditTaskDialog
        open
        onClose={() => {}}
        onSaved={() => {}}
        task={makeTask({ ...base, assigneeAgentId: 'inst-2' })}
        workspaceId="ws-1"
      />,
    );
    const kindSelect = (await screen.findByLabelText(
      '委派目标类型',
    )) as HTMLSelectElement;
    expect(kindSelect.value).toBe('agent');
  });
});

describe('EditTaskDialog 提交', () => {
  it('不含截止时间字段；提交 patch 无 deadlineAt（2026-09-30 §4.4）', async () => {
    renderDialog(makeTask({}), vi.fn());
    expect(screen.queryByLabelText('截止时间')).not.toBeInTheDocument();
    const titleInput = (await screen.findByDisplayValue('原始标题')) as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: '新标题' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(mockApi.task.update).toHaveBeenCalled());
    const [, patch] = mockApi.task.update.mock.calls[0] as [string, Record<string, unknown>];
    expect('deadlineAt' in patch).toBe(false);
  });

  it('修改标题+优先级 → task.update 收到对应 patch（三互斥列按类型清空）', async () => {
    const onSaved = vi.fn();
    renderDialog(makeTask({}), onSaved);

    const titleInput = (await screen.findByDisplayValue('原始标题')) as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: '新标题' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(mockApi.task.update).toHaveBeenCalled());
    const [id, patch] = mockApi.task.update.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(id).toBe('T-001');
    expect(patch.title).toBe('新标题');
    expect(patch.priority).toBe(5);
    expect(patch.assigneeAgentId).toBe('inst-1');
    expect(patch.targetTeamId).toBeNull();
    expect(patch.targetSessionId).toBeNull();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('切换目标类型到团队并选择 → update 写 targetTeamId、清 assignee', async () => {
    renderDialog(makeTask({}));

    const kindSelect = (await screen.findByLabelText(
      '委派目标类型',
    )) as HTMLSelectElement;
    fireEvent.change(kindSelect, { target: { value: 'team' } });
    const teamSelect = (await screen.findByLabelText('委派目标')) as HTMLSelectElement;
    await waitFor(() => {
      expect(teamSelect.options.length).toBeGreaterThan(1);
    });
    fireEvent.change(teamSelect, { target: { value: 'team-1' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(mockApi.task.update).toHaveBeenCalled());
    const [, patch] = mockApi.task.update.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(patch.targetTeamId).toBe('team-1');
    expect(patch.assigneeAgentId).toBeNull();
  });

  it('目标类型选 team 但未选对象 → 保存按钮禁用', async () => {
    renderDialog(makeTask({}));
    const kindSelect = (await screen.findByLabelText(
      '委派目标类型',
    )) as HTMLSelectElement;
    fireEvent.change(kindSelect, { target: { value: 'team' } });
    const saveBtn = screen.getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
  });

  it('update 失败 → 显示错误信息且不关闭回调', async () => {
    const onSaved = vi.fn();
    mockApi.task.update.mockRejectedValue(new Error('任务不存在'));
    renderDialog(makeTask({}), onSaved);

    await screen.findByDisplayValue('原始标题');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText(/任务不存在/)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });
});

// ── 1.10.0 编辑对齐：执行位置（与新建任务同款 RunRoutingField）──────────────

const peerPrecheck = {
  mirrored: false,
  groups: [
    {
      groupId: 'g-peer', groupName: '平行组', mode: 'peer' as const,
      onlineCount: 1, mirroredCount: 0,
      members: [
        { nodeId: 'node-peer-1', name: '研发工位', online: true, mirrored: false, bound: true, boundWorkspaceName: '研发空间' },
      ],
    },
    {
      groupId: 'g-lf', groupName: '主从组',
      onlineCount: 1, mirroredCount: 1,
      members: [{ nodeId: 'node-lf-1', name: '设备1', online: true, mirrored: true }],
    },
  ],
};

describe('EditTaskDialog 执行位置（编辑对齐）', () => {
  function seedRoutingEnv(): void {
    useWorkspaceStore.setState({ workspaces: [{ id: 'ws-1', name: 'dev-ws' } as never] });
    mockApi.hub = {
      routingPrecheck: vi.fn().mockResolvedValue(peerPrecheck),
      retryDispatch: vi.fn().mockResolvedValue({ dispatched: true, nodeId: 'node-peer-1', delegationId: 'hub-x' }),
    } as never;
  }

  it('未派发行渲染执行位置；在账行（已派发 pending）不渲染', async () => {
    seedRoutingEnv();
    const first = render(
      <EditTaskDialog open onClose={() => {}} onSaved={vi.fn()} task={makeTask({ delegationId: null })} workspaceId="ws-1" />,
    );
    expect(await screen.findByText('指定节点')).toBeInTheDocument();
    first.unmount();

    renderDialog(makeTask({ delegationId: 'hub-1', status: 'pending' }));
    await waitFor(() => expect(screen.getByLabelText('标题*')).toBeInTheDocument());
    expect(screen.queryByText('指定节点')).not.toBeInTheDocument();
  });

  it('peer 节点路由：委派目标区退场 + 提交带 routing/draft 语义（三目标置空）+ retryDispatch 触发', async () => {
    seedRoutingEnv();
    renderDialog(makeTask({
      status: 'draft',
      assigneeAgentId: null,
      routing: { mode: 'node', groupId: 'g-peer', targetNodeId: 'node-peer-1' },
    }));
    await screen.findByText('指定节点');
    // peer 草稿：委派目标类型退场
    expect(screen.queryByLabelText('委派目标类型')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(mockApi.task.update).toHaveBeenCalled());
    const patch = mockApi.task.update.mock.calls[0]![1] as Record<string, unknown>;
    expect(patch.routing).toEqual({ mode: 'node', groupId: 'g-peer', targetNodeId: 'node-peer-1' });
    expect(patch.assigneeAgentId).toBeNull();
    expect(patch.targetTeamId).toBeNull();
    expect(patch.targetSessionId).toBeNull();
    await waitFor(() => expect((mockApi.hub as never as { retryDispatch: ReturnType<typeof vi.fn> }).retryDispatch).toHaveBeenCalledWith({ taskId: 'T-001' }));
  });

  it('本机路由：提交不带 retryDispatch（routing 透传 local）', async () => {
    seedRoutingEnv();
    renderDialog(makeTask({}));
    await screen.findByText('指定节点');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(mockApi.task.update).toHaveBeenCalled());
    const patch = mockApi.task.update.mock.calls[0]![1] as Record<string, unknown>;
    expect(patch.routing).toEqual({ mode: 'local' });
    expect((mockApi.hub as never as { retryDispatch: ReturnType<typeof vi.fn> }).retryDispatch).not.toHaveBeenCalled();
  });
});

// ═══ 插件总闸（spec 2026-12-05-plugin-master-switch-agents R6）：委派目标候选 ═══
// 选择类界面不列不可用的插件智能体；当前指派不可用时下拉以中性占位选项选中态占位——
// 占位的 value 就是当前指派的实例 id（受控 <select> 才选得中它、表单值不会被悄悄改掉）。
describe('EditTaskDialog 委派目标候选（插件总闸 R6）', () => {
  const PLACEHOLDER = '请选择 agent（当前指派的智能体所属插件已停用）';
  /** 不可用成员：所属插件在本工作空间停用——被挂起但保留 lastRunning = true */
  const unavailableNav = {
    instanceId: 'inst-nav',
    agentName: '导航员',
    lastRunning: true,
    unavailableReason: 'plugin_disabled',
  };

  /** 成员清单：两个可用成员 + 不可用的导航员（lastRunning 仍是 true） */
  function seedMembers(): void {
    mockApi.agent.listMembers.mockResolvedValue([
      { instanceId: 'inst-1', agentName: 'coder' },
      { instanceId: 'inst-2', agentName: 'pm-agent' },
      unavailableNav,
    ]);
  }

  /** 等成员清单落地（下拉选项数达到 expected）后取「委派目标」下拉 */
  async function targetSelect(expectedOptions: number): Promise<HTMLSelectElement> {
    const sel = (await screen.findByLabelText('委派目标')) as HTMLSelectElement;
    await waitFor(() => expect(sel.options.length).toBe(expectedOptions));
    return sel;
  }

  /** option 的文案清单（断言候选用） */
  function labels(sel: HTMLSelectElement): string[] {
    return [...sel.options].map((o) => o.textContent);
  }

  beforeEach(() => {
    // 不走执行位置预检（上面路由用例留下的工作空间夹具会打开那条分支）
    useWorkspaceStore.setState({ workspaces: [] });
    mockApi.agent.listMembers.mockReset();
  });

  it('当前指派不可用 → 下拉里没有该成员；有占位选项（value = 当前指派 id、disabled、文案逐字）；提交载荷的 assigneeAgentId 不变', async () => {
    seedMembers();
    renderDialog(makeTask({ status: 'draft', assigneeAgentId: 'inst-nav' }));
    const sel = await targetSelect(4);

    const [placeholder, ...rest] = [...sel.options];
    expect(placeholder?.value).toBe('inst-nav');
    expect(placeholder?.disabled).toBe(true);
    expect(placeholder?.textContent).toBe(PLACEHOLDER);
    // 其后：既有的「请选择 agent」，再往后是可用成员——不可用的导航员不在下拉里
    expect(rest.map((o) => o.textContent)).toEqual(['请选择 agent', 'coder', 'pm-agent']);
    // 不带智能体的名字、不带插件名
    expect(placeholder?.textContent).not.toContain('导航员');
    // 受控 select 选得中占位——表单值没有被悄悄改掉
    expect(sel.value).toBe('inst-nav');
    expect(sel.selectedOptions[0]).toBe(placeholder);

    // 保存行为 ①：保持占位不动直接保存 → 指派保持不变
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(mockApi.task.update).toHaveBeenCalled());
    const [id, patch] = mockApi.task.update.mock.calls[0] as [string, Record<string, unknown>];
    expect(id).toBe('T-001');
    expect(patch.assigneeAgentId).toBe('inst-nav');
    expect(patch.targetTeamId).toBeNull();
    expect(patch.targetSessionId).toBeNull();
  });

  it('当前指派不可用：选了别的成员 → 改指派', async () => {
    seedMembers();
    renderDialog(makeTask({ status: 'draft', assigneeAgentId: 'inst-nav' }));
    const sel = await targetSelect(4);
    expect(labels(sel)).toEqual([PLACEHOLDER, '请选择 agent', 'coder', 'pm-agent']);
    fireEvent.change(sel, { target: { value: 'inst-2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(mockApi.task.update).toHaveBeenCalled());
    const patch = mockApi.task.update.mock.calls[0]![1] as Record<string, unknown>;
    expect(patch.assigneeAgentId).toBe('inst-2');
  });

  it('当前指派不可用：选「请选择 agent」→ 保存被既有表单校验拦下（按钮禁用、不发 update）', async () => {
    seedMembers();
    renderDialog(makeTask({ status: 'draft', assigneeAgentId: 'inst-nav' }));
    const sel = await targetSelect(4);
    expect(labels(sel)).toEqual([PLACEHOLDER, '请选择 agent', 'coder', 'pm-agent']);
    fireEvent.change(sel, { target: { value: '' } });
    const saveBtn = screen.getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    fireEvent.click(saveBtn);
    expect(mockApi.task.update).not.toHaveBeenCalled();
  });

  it('当前指派可用 → 无占位；下拉里是「请选择 agent」和可用成员（候选不含不可用成员）', async () => {
    seedMembers();
    renderDialog(makeTask({ status: 'draft', assigneeAgentId: 'inst-1' }));
    const sel = await targetSelect(3);
    expect(labels(sel)).toEqual(['请选择 agent', 'coder', 'pm-agent']);
    expect([...sel.options].some((o) => o.disabled)).toBe(false);
    expect(sel.value).toBe('inst-1');
  });

  it('当前指派是已不存在的成员（不在清单里）→ 无占位（保持既有行为）', async () => {
    seedMembers();
    renderDialog(makeTask({ status: 'draft', assigneeAgentId: 'inst-gone' }));
    const sel = await targetSelect(3);
    expect(labels(sel)).toEqual(['请选择 agent', 'coder', 'pm-agent']);
    expect([...sel.options].some((o) => o.disabled)).toBe(false);
  });
});

// ═══ F4（2026-12-09 修复）：按钮不再被顶到折叠线下 ═══
// 编辑任务弹窗自然高度超过窗口上限，按钮行曾放在可滚动的内容区末尾——「不重复」之外
// 都要滚到底才看得到「保存」。修法：按钮行移进 Dialog 的 footer（不随内容滚动），
// 提交按钮用 form 属性关联表单。jsdom 量不了布局，这里锁结构与关联契约。
describe('EditTaskDialog 按钮行（F4：footer 常驻可见 + form 属性关联）', () => {
  it('取消 / 保存都在 Dialog 的 footer 里，提交按钮经 form 属性关联表单', async () => {
    renderDialog(makeTask({ status: 'draft' }));
    await screen.findByText('编辑任务 #T-001');
    const cancel = screen.getByRole('button', { name: '取消' });
    const save = screen.getByRole('button', { name: '保存' });
    const footer = cancel.closest('footer');
    expect(footer).not.toBeNull();
    expect(save.closest('footer')).toBe(footer);
    // footer 是弹窗的直接子元素、在滚动内容区之外（内容区 = 表单的父级）
    expect(footer!.parentElement).toBe(screen.getByRole('dialog'));
    const form = getForm();
    expect(form.parentElement!.contains(save)).toBe(false);
    // 提交按钮经 form 属性关联到表单（按钮自身不在 form 里）
    expect(form.id).not.toBe('');
    expect(save).toHaveAttribute('form', form.id);
    expect(form.contains(save)).toBe(false);
    expect(cancel.closest('form')).toBeNull();
  });

  it('按钮的禁用条件不变：标题为空时保存仍禁用（footer 里的提交按钮）', async () => {
    renderDialog(makeTask({ status: 'draft', title: '   ' }));
    await screen.findByText('编辑任务 #T-001');
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  });
});

// ═══ F4 修复环（2026-12-09 评审）：保存失败的提示必须常驻可见 ═══
// 按钮行移进 Dialog footer 后，用户不滚动就能点「保存」；但错误条此前仍是可滚动
// form 的最后一个子元素——表单自然高度 816–1304、弹窗上限 831 时它在视口之外，
// 用户点完保存只看到按钮恢复可点、看不到失败原因（本组件没有 toast 兜底）。
// 修法：错误提示跟按钮一起进 footer 同行——左边错误、右边按钮。
describe('EditTaskDialog 保存失败提示（F4 修复环）', () => {
  it('保存失败 → role=alert 文案正确，且错误条在 Dialog 的 footer 里（不随内容滚动）', async () => {
    mockApi.task.update.mockRejectedValue(new Error('标题被并发改过，请重试'));
    renderDialog(makeTask({ status: 'draft' }));
    await screen.findByText('编辑任务 #T-001');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('标题被并发改过，请重试');
    // 与「保存」按钮同在一个 footer 里（常驻可见），不在滚动表单内
    expect(alert.closest('footer')).not.toBeNull();
    const form = getForm();
    expect(form.contains(alert)).toBe(false);
    expect(form.parentElement!.contains(alert)).toBe(false);
    // 错误在场时按钮仍可再次提交（原行为不变：按钮不禁用）
    expect(screen.getByRole('button', { name: '保存' })).toBeEnabled();
  });
});

// D2（2026-12-09 真机验收修订）：滚动条槽只在任务弹窗这一层传，Dialog 原子件不全局加
// （1000px 双栏壳右侧会多出 8px 槽）。任务看板 UI 优化（spec 2026-12-15 §4.6，Task 7）：
// 编辑弹窗套双栏壳后滚动条槽随滚动容器迁移——内容区壳改 overflow-hidden（壳带槽 = 右侧
// 多出 8px 空槽，正是 D2 当初要堵的形态），栏内滚动的只有左栏，槽落左栏容器。
describe('EditTaskDialog 滚动条槽（D2：落在左栏滚动容器，不落在 Dialog 原子件与内容区壳）', () => {
  it('左栏容器（双栏的滚动容器）带 [scrollbar-gutter:stable]；内容区壳不带', async () => {
    renderDialog(makeTask({ status: 'draft' }));
    await screen.findByText('编辑任务 #T-001');
    expect(screen.getByTestId('edit-task-left-col')).toHaveClass('[scrollbar-gutter:stable]');
    // 内容区壳（表单的父级）自己不滚、也不带槽
    const body = screen.getByRole('dialog').querySelector('form')!.parentElement!;
    expect(body).not.toHaveClass('[scrollbar-gutter:stable]');
  });
});

// ═══ 任务看板 UI 优化（spec 2026-12-15 §4.5）：编辑任务弹窗套新建同款双栏壳 ═══
// 左栏承载表单字段（栏内滚动），右栏 = 描述撑满整高（label 与新建同款，评审 R3 同壳原则）。
// jsdom 量不了布局——这里锁结构契约（壳类 / 两栏 testid / 字段落栏与 DOM 序 / 描述 textarea
// 是右栏的直属 flex 子项）；「定高 600 / 右栏整高 / 左栏可滚」由真 Chromium 测量坐实。
// 字段状态机零改动：F4 的 footer form 关联与错误位、K8 快照语义由各自既有 describe 守
//（任务书用例 4 / 5 = 那两个 describe 零改动跑绿），本 describe 不重复它们的断言，只加布局锁。
describe('EditTaskDialog 双栏布局（spec §4.5）', () => {
  beforeEach(() => {
    // 默认不走执行位置预检（工作空间夹具是模块级状态，别的 describe 会留下）；路由场景在用例内自己种
    useWorkspaceStore.setState({ workspaces: [] });
  });
  afterEach(() => {
    useWorkspaceStore.setState({ workspaces: [] });
  });

  /** 把 [名称, 节点] 列表按文档序排好后回名称序列——断言它等于传入序即「按该序出现」；
   *  失败信息直接给出实际序（compareDocumentPosition 对 portal 进 body 的节点同样可用） */
  function documentOrder(entries: ReadonlyArray<readonly [string, Element]>): string[] {
    return entries
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => {
        if (a.entry[1] === b.entry[1]) return a.index - b.index;
        const pos = a.entry[1].compareDocumentPosition(b.entry[1]);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
        if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
        return a.index - b.index;
      })
      .map(({ entry }) => entry[0]);
  }

  /** 直接渲染（要 unmount 句柄：一个用例内先后渲染多个任务） */
  function mount(task: TaskRow): ReturnType<typeof render> {
    return render(
      <EditTaskDialog open onClose={() => {}} onSaved={vi.fn()} task={task} workspaceId="ws-1" />,
    );
  }

  /** 路由环境（与「执行位置（编辑对齐）」describe 同款夹具）：工作空间有名 → 弹窗拉执行位置预检 */
  function seedRoutingEnv(): void {
    useWorkspaceStore.setState({ workspaces: [{ id: 'ws-1', name: 'dev-ws' } as never] });
    mockApi.hub = {
      routingPrecheck: vi.fn().mockResolvedValue(peerPrecheck),
      retryDispatch: vi.fn().mockResolvedValue({ dispatched: true, nodeId: 'node-peer-1', delegationId: 'hub-x' }),
    } as never;
  }

  /** 左栏字段锚点，按 spec §4.5 的序排好；withRouting = 「执行位置」在场（标题之后、
   *  委派目标类型之前）。夹具的委派目标是 agent（assigneeAgentId: inst-1），「委派目标」下拉在场 */
  function leftAnchors(left: HTMLElement, withRouting: boolean): ReadonlyArray<readonly [string, Element]> {
    const anchors: Array<readonly [string, Element]> = [['标题*', within(left).getByLabelText('标题*')]];
    if (withRouting) {
      anchors.push(['执行位置', within(left).getByRole('radiogroup', { name: '执行位置' })]);
    }
    anchors.push(
      ['委派目标类型', within(left).getByLabelText('委派目标类型')],
      ['委派目标', within(left).getByLabelText('委派目标')],
      ['优先级', within(left).getByLabelText('优先级')],
      ['循环规则', within(left).getByRole('radiogroup', { name: '循环规则' })],
      ['计划开始', within(left).getByLabelText('计划开始')],
      ['验收方式', within(left).getByText('验收方式')],
    );
    return anchors;
  }

  const names = (anchors: ReadonlyArray<readonly [string, Element]>): string[] =>
    anchors.map(([name]) => name);

  it('Dialog width=840 + 定高 600 壳，左右两列', async () => {
    renderDialog(makeTask({ status: 'draft' }));
    await screen.findByText('编辑任务 #T-001');
    const dialog = screen.getByRole('dialog');
    expect(dialog.style.width).toBe('840px');
    const form = getForm();
    const body = form.parentElement!;
    // 壳：定高 600、自己不滚（overflow-hidden 盖掉 Dialog 默认的 overflow-auto），滚动下沉到左栏
    expect(body).toHaveClass('flex-initial', 'h-[600px]', 'overflow-hidden', 'min-h-0', 'flex', 'flex-col');
    expect(body).not.toHaveClass('overflow-auto');
    // Dialog 默认的 flex-1 必须被覆盖成 flex-initial（0 1 auto）：留 flex-1 则栅格的 h-full 无处解析
    //（左栏不滚）；换 flex-none 则矮窗口下 footer 被顶出视口（真 Chromium 实测，与新建弹窗同款裁定）
    expect(body).not.toHaveClass('flex-1');
    // 栅格：两栏等分、h-full 吃满定高壳
    expect(form).toHaveClass('grid', 'h-full', 'grid-cols-[minmax(0,1fr)_minmax(0,1fr)]', 'gap-5');
    // 左右两列 = 栅格的恰好两个直属子项，先左后右
    const left = screen.getByTestId('edit-task-left-col');
    const right = screen.getByTestId('edit-task-desc-col');
    expect(Array.from(form.children)).toEqual([left, right]);
    // 左栏自己滚（栏内滚动）；右栏是 flex 列（label → 框 4px，描述框吃满其余整高）
    expect(left).toHaveClass('flex', 'min-h-0', 'flex-col', 'gap-3', 'overflow-y-auto', 'pr-1');
    expect(right).toHaveClass('flex', 'min-h-0', 'flex-col', 'gap-1');
  });

  it('左栏字段序：标题→（执行位置 canRoute 时）→委派目标类型→委派目标→优先级→循环规则→计划开始→验收方式；右栏描述整高（预填 task.description）', async () => {
    // ── 无路由预检（本机场景）：执行位置不在场 ──
    const first = mount(makeTask({ status: 'draft' }));
    await screen.findByText('编辑任务 #T-001');
    let left = screen.getByTestId('edit-task-left-col');
    const anchors = leftAnchors(left, false);
    expect(documentOrder(anchors)).toEqual(names(anchors));
    expect(within(left).queryByRole('radiogroup', { name: '执行位置' })).not.toBeInTheDocument();
    // 描述不在左栏；右栏 = label + 描述框（预填 task.description）+ 提示行，描述框是右栏的直属子项
    expect(within(left).queryByLabelText(/描述/)).not.toBeInTheDocument();
    const right = screen.getByTestId('edit-task-desc-col');
    const desc = within(right).getByLabelText('描述 · 任务书全文，会原样发给执行 agent');
    expect((desc as HTMLTextAreaElement).value).toBe('原始描述');
    // 整高 = textarea 是右栏（flex 列容器）的直属子项，flex-1 + min-h-0 吃满 label 与提示行之间的整高；
    // resize-none：框已吃满整高，纵向拉伸手柄拉不动它（与新建弹窗描述框同款）
    expect(desc).toHaveClass('w-full', 'flex-1', 'min-h-0', 'resize-none', 'leading-relaxed');
    expect(desc).toHaveAttribute('id', 'edit-task-desc');
    expect(desc.parentElement).toBe(right);
    // 右栏底部提示行（文案定值，spec §4.2——与新建同款）
    expect(right.lastElementChild).toHaveTextContent('支持长任务书直接粘贴；右栏随弹窗高度自适应。');
    first.unmount();

    // ── 可改道（canRoute）且预检到场：执行位置插在标题之后、委派目标类型之前 ──
    seedRoutingEnv();
    const second = mount(makeTask({ status: 'draft', delegationId: null }));
    left = await screen.findByTestId('edit-task-left-col');
    await within(left).findByRole('radiogroup', { name: '执行位置' });
    const routingAnchors = leftAnchors(left, true);
    expect(documentOrder(routingAnchors)).toEqual(names(routingAnchors));
    second.unmount();

    // ── 在账行（已派发，不可改道）：同一路由环境下执行位置不渲染，序回到无执行位置的那一条 ──
    mount(makeTask({ status: 'pending', delegationId: 'hub-1' }));
    left = await screen.findByTestId('edit-task-left-col');
    await within(left).findByLabelText('标题*');
    const ledgerAnchors = leftAnchors(left, false);
    expect(documentOrder(ledgerAnchors)).toEqual(names(ledgerAnchors));
    expect(within(left).queryByRole('radiogroup', { name: '执行位置' })).not.toBeInTheDocument();
  });

  it('右栏 label 与新建同款（R3 同壳原则）', async () => {
    renderDialog(makeTask({ status: 'draft' }));
    await screen.findByText('编辑任务 #T-001');
    const right = screen.getByTestId('edit-task-desc-col');
    // getByLabelText 走 label[for] → textarea[id]：htmlFor="edit-task-desc" 保留，不靠包裹 / aria-label
    const desc = within(right).getByLabelText('描述 · 任务书全文，会原样发给执行 agent');
    expect(desc.tagName).toBe('TEXTAREA');
    expect(desc).toHaveAttribute('id', 'edit-task-desc');
    // 文案逐字（与新建任务弹窗同一段 JSX 形状）：主体「描述」是 label 自己的文本（吃 label 的
    // text-sm text-secondary），后缀在 span 里（text-xs text-tertiary）
    const label = within(right).getByText('描述');
    expect(label.tagName).toBe('LABEL');
    expect(label).toHaveAttribute('for', 'edit-task-desc');
    expect(label).toHaveClass('text-sm', 'text-secondary');
    expect(label.textContent).toBe('描述 · 任务书全文，会原样发给执行 agent');
    const suffix = within(right).getByText('· 任务书全文，会原样发给执行 agent');
    expect(suffix.tagName).toBe('SPAN');
    expect(suffix.parentElement).toBe(label);
    expect(suffix).toHaveClass('text-xs', 'text-tertiary');
    // label → 框 4px：间距只由右栏容器的 gap-1 给，textarea 不带旧的 mt-1（否则叠加成 8px，
    // 也与新建弹窗的描述框不一致）
    expect(right).toHaveClass('gap-1');
    expect(desc).not.toHaveClass('mt-1');
    // label 是右栏首子项、紧接描述框
    expect(right.firstElementChild).toBe(label);
    expect(label.nextElementSibling).toBe(desc);
  });
});
