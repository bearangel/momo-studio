// renderer/src/components/im/CreateTaskDialog.test.tsx
//
// CreateTaskDialog 行为测试（B 子系统 B7 + v29 目标三选/循环预设 + M2.1 T8 单/批量与执行位置）：
//   1. open=false 时不渲染任何 DOM
//   2. open=true 时渲染表单核心字段（标题 / 描述 / 优先级）
//   3. preset 字段预填到表单（标题 / 描述）
//   4. 标题为空时禁用创建按钮
//   5. 提交成功后调 onCreated(taskId) + onClose（none 默认路径回归锁）
//   6. 选团队目标 → create 携带 targetTeamId（v29）
//   7. 选循环每天 09:00 → create 携带归一 cron 规则（Task 12 接入 RecurrenceField）
//   8. 团队目标未选时禁用创建按钮，选中后恢复（v29 校验路径）
//   9. M2.1 T8：单/批量 seg；批量 N 行→N 任务（空行跳过）统一路由；**本机批量走
//      单 IPC task.createBatch（M3.3 替换逐行循环，store 真实实现承接）**；group/node
//      走 hub.submitRoutedTask 逐行（hub 无批量通道）；routing≠local 隐藏本地委派字段
//  10. M3.3 `::` 依赖语法：parseTaskLine 纯函数（无依赖行零变化锁）+ 批量/单任务
//      提交链 dependsOn 透传 + 整批 rejection / per-item 失败展示
//
// Mock 策略：mock ../../ipc/client（IPC 进程边界，业务逻辑 task.store 走真实实现；
// 循环规则经 RecurrenceField 本地归一，previewRecurrence 在定义处备好），agent.listMembers /
// team.list / session.list / task.create / task.createBatch / hub.routingPrecheck /
// hub.submitRoutedTask 均为 vi.fn()，返回形状与 types.d.ts 契约对齐。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { CreateTaskDialog, parseTaskLine, TASK_HITL_REQUIRED_MINOR, TEAM_DELEGATION_REQUIRED_MINOR } from './CreateTaskDialog';
import { useGroupStore } from '../../stores/group.store';
import { useTaskStore } from '../../stores/task.store';
import type { GroupRow, HubStatus, RoutingPrecheckResult, Team, Workspace, WorkspaceAgentMember } from '../../ipc/types';

// vi.hoisted 保证 mock fn 在 vi.mock 工厂（会被提升到文件顶部）执行时已存在，
// 同时能在每个 test 内通过 mockResolvedValueOnce 精确控制返回值。
const {
  mockTaskCreate, mockTaskCreateBatch, mockListAssignments, mockTeamList, mockSessionList, mockTaskGroupList,
  mockRoutingPrecheck, mockSubmitRoutedTask, mockGetDelegationSettings, mockWorkspaceList, showToastMock,
  mockHubGetStatus, mockHubGetNodes, mockHubOnStateChanged, mockHubOnNodePresence, mockPreviewRecurrence,
} = vi.hoisted(() => ({
  mockTaskCreate: vi.fn(),
  mockTaskCreateBatch: vi.fn(),
  mockListAssignments: vi.fn(),
  mockTeamList: vi.fn(),
  mockSessionList: vi.fn(),
  mockTaskGroupList: vi.fn(),
  mockRoutingPrecheck: vi.fn(),
  mockSubmitRoutedTask: vi.fn(),
  mockGetDelegationSettings: vi.fn().mockResolvedValue({ acceptTasks: true, maxConcurrent: 2, hitlTimeoutMinutes: 15 }),
  mockWorkspaceList: vi.fn(),
  showToastMock: vi.fn(),
  // S9（B3）hub 侧预检黄字：hub.store init 接线面（默认未连接——hubProtoVer null）
  mockHubGetStatus: vi.fn().mockResolvedValue(null),
  mockHubGetNodes: vi.fn().mockResolvedValue([]),
  mockHubOnStateChanged: vi.fn(() => () => {}),
  mockHubOnNodePresence: vi.fn(() => () => {}),
  // 循环规则预览（RecurrenceField 挂载合法规则后 250ms 防抖调用）
  mockPreviewRecurrence: vi.fn().mockResolvedValue({ valid: true, error: null, summary: '每天 09:00', expression: '0 9 * * *', nextRuns: [] }),
}));

vi.mock('../../ipc/client', () => ({
  ipc: {
    task: { create: mockTaskCreate, createBatch: mockTaskCreateBatch, previewRecurrence: mockPreviewRecurrence },
    agent: { listMembers: mockListAssignments },
    team: { list: mockTeamList },
    session: { list: mockSessionList },
    taskGroup: { list: mockTaskGroupList },
    workspace: { list: mockWorkspaceList },
    hub: {
      routingPrecheck: mockRoutingPrecheck,
      submitRoutedTask: mockSubmitRoutedTask,
      getDelegationSettings: mockGetDelegationSettings,
      getStatus: mockHubGetStatus,
      getNodes: mockHubGetNodes,
      onStateChanged: mockHubOnStateChanged,
      onNodePresence: mockHubOnNodePresence,
    },
  },
}));

vi.mock('../ui/Toast', () => ({ showToast: showToastMock }));

/** T8 预检夹具：已镜像 + 单组 g1（node-a/node-b 在线已镜像） */
function precheckFixture(overrides: Partial<RoutingPrecheckResult> = {}): RoutingPrecheckResult {
  return {
    mirrored: true,
    groups: [
      {
        groupId: 'g1',
        groupName: 'dev-team',
        onlineCount: 2,
        mirroredCount: 2,
        members: [
          { nodeId: 'node-a', name: 'office-mac', online: true, mirrored: true },
          { nodeId: 'node-b', name: 'lab-node', online: true, mirrored: true },
        ],
      },
    ],
    ...overrides,
  };
}

describe('CreateTaskDialog 截止时间退役（2026-09-30 §4.4）', () => {
  beforeEach(() => {
    mockTaskCreate.mockReset().mockResolvedValue({ id: 'T-100' });
    mockListAssignments.mockReset().mockResolvedValue([]);
    mockTeamList.mockReset().mockResolvedValue([]);
    mockSessionList.mockReset().mockResolvedValue([]);
    mockTaskGroupList.mockReset().mockResolvedValue([]);
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: 'ws1',
      selectedGroupId: null,
    });
    mockRoutingPrecheck.mockReset().mockResolvedValue(precheckFixture());
    mockSubmitRoutedTask.mockReset().mockResolvedValue({ task: { id: 'T-rem' }, dispatched: true, nodeId: 'node-a' });
  });

  it('不含截止时间字段；提交 payload 无 deadlineAt', async () => {
    render(<CreateTaskDialog open={true} onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    expect(screen.queryByLabelText('截止时间')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '无截止任务' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockTaskCreate).toHaveBeenCalled());
    const call = mockTaskCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect('deadlineAt' in call).toBe(false);
  });
});

describe('CreateTaskDialog 分组默认值（看板选中分组透传，2026-09-30）', () => {
  const groups: GroupRow[] = [
    { id: 'G-001', workspaceId: 'ws1', name: '需求组', color: null, position: 1024, archivedAt: null, createdAt: 1, updatedAt: 1 },
    { id: 'G-002', workspaceId: 'ws1', name: '缺陷组', color: null, position: 2048, archivedAt: null, createdAt: 2, updatedAt: 2 },
  ];

  beforeEach(() => {
    mockTaskCreate.mockReset().mockResolvedValue({ id: 'T-100' });
    mockListAssignments.mockReset().mockResolvedValue([]);
    mockTeamList.mockReset().mockResolvedValue([]);
    mockSessionList.mockReset().mockResolvedValue([]);
    mockTaskGroupList.mockReset().mockResolvedValue(groups);
    // currentWorkspaceId 对齐 ws1：防 effect 里 loadGroups 因 ws 切换判定同步清空
    // groups（受控 select 无匹配 option → value 显示 ''，同步断言误判）
    useGroupStore.setState({
      groups,
      loading: false,
      error: null,
      currentWorkspaceId: 'ws1',
      selectedGroupId: null,
    });
    mockRoutingPrecheck.mockReset().mockResolvedValue(precheckFixture());
    mockSubmitRoutedTask.mockReset().mockResolvedValue({ task: { id: 'T-rem' }, dispatched: true, nodeId: 'node-a' });
  });

  it('defaultGroupId 传入 → 打开即默认选中该分组', () => {
    render(
      <CreateTaskDialog
        open={true}
        onClose={() => {}}
        onCreated={() => {}}
        workspaceId="ws1"
        defaultGroupId="G-002"
      />,
    );
    const sel = screen.getByLabelText('分组') as HTMLSelectElement;
    expect(sel.value).toBe('G-002');
    expect(sel.selectedOptions[0]?.textContent).toBe('缺陷组');
  });

  it('未传 defaultGroupId → 默认「不分组」', () => {
    render(<CreateTaskDialog open={true} onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    const sel = screen.getByLabelText('分组') as HTMLSelectElement;
    expect(sel.value).toBe('');
    expect(sel.selectedOptions[0]?.textContent).toBe('不分组');
  });

  it('默认分组随表单提交落库（create 携带 groupId）', async () => {
    render(
      <CreateTaskDialog
        open={true}
        onClose={() => {}}
        onCreated={() => {}}
        workspaceId="ws1"
        defaultGroupId="G-001"
      />,
    );
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '组内新任务' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => {
      expect(mockTaskCreate).toHaveBeenCalledWith(
        expect.objectContaining({ title: '组内新任务', groupId: 'G-001' }),
      );
    });
  });
});

describe('CreateTaskDialog', () => {
  beforeEach(() => {
    mockTaskCreate.mockReset();
    mockListAssignments.mockReset();
    mockTeamList.mockReset();
    mockSessionList.mockReset();
    mockTaskGroupList.mockReset();
    // 默认：创建成功返回 { id: 'T-100' }；指派/团队/会话列表
    // （形状与 Team / SessionSummary 契约的字段子集对齐，map 只消费 id/name/title）
    mockTaskCreate.mockResolvedValue({ id: 'T-100' });
    mockListAssignments.mockResolvedValue([]);
    mockTeamList.mockResolvedValue([{ id: 'team1', name: '写码组', members: [] }]);
    mockSessionList.mockResolvedValue([{ id: 'sess1', title: '既有会话' }]);
    mockTaskGroupList.mockResolvedValue([]);
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: null,
      selectedGroupId: null,
    });
    mockRoutingPrecheck.mockReset().mockResolvedValue(precheckFixture());
    mockSubmitRoutedTask.mockReset().mockResolvedValue({ task: { id: 'T-rem' }, dispatched: true, nodeId: 'node-a' });
  });

  it('open=false 时不渲染', () => {
    const { container } = render(
      <CreateTaskDialog open={false} onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('open=true 时渲染表单（标题/描述/优先级）', () => {
    render(<CreateTaskDialog open={true} onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    expect(screen.getByLabelText(/标题/)).toBeInTheDocument();
    expect(screen.getByLabelText(/描述/)).toBeInTheDocument();
    expect(screen.getByText(/优先级/)).toBeInTheDocument();
  });

  it('preset 预填字段', () => {
    render(
      <CreateTaskDialog
        open={true}
        onClose={() => {}}
        onCreated={() => {}}
        workspaceId="ws1"
        preset={{ title: 'T1', description: 'desc' }}
      />,
    );
    expect((screen.getByLabelText(/标题/) as HTMLInputElement).value).toBe('T1');
    expect((screen.getByLabelText(/描述/) as HTMLTextAreaElement).value).toBe('desc');
  });

  it('preset.assigneeAgentId 预填 → 目标类型初值 agent 且提交透传', async () => {
    mockListAssignments.mockResolvedValueOnce([{ instanceId: 'inst-1', agentName: 'Coder' }]);
    const onCreated = vi.fn();
    render(
      <CreateTaskDialog
        open
        onClose={() => {}}
        onCreated={onCreated}
        workspaceId="ws1"
        preset={{ assigneeAgentId: 'inst-1' }}
      />,
    );
    // 目标类型自动进 agent 分支（v29 预填语义，不回归旧指派体验）
    expect((screen.getByLabelText('委派目标类型') as HTMLSelectElement).value).toBe('agent');
    // 成员列表异步加载后委派目标预选 inst-1
    const targetSelect = (await screen.findByLabelText('委派目标')) as HTMLSelectElement;
    await waitFor(() => expect(targetSelect.value).toBe('inst-1'));
    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '预填活' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    // 互斥三列：agent 目标透传 assigneeAgentId，team/session 保持 null
    expect(mockTaskCreate).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeAgentId: 'inst-1', targetTeamId: null, targetSessionId: null }),
    );
  });

  // 插件总闸（spec 2026-12-05 R6 选择类界面不列）：「委派目标」下拉不列不可用的插件智能体。
  // 夹具的不可用成员 lastRunning 仍是 true（被挂起的成员保留在线意图）——带着这个 true，
  // 「改按 lastRunning 判」的变异才会红。
  it('「委派目标」下拉不列不可用成员（lastRunning 仍为 true 也不列），可用成员照列', async () => {
    mockListAssignments.mockResolvedValue([
      { instanceId: 'inst-1', agentName: 'Coder', lastRunning: true },
      { instanceId: 'inst-nav', agentName: '导航员', lastRunning: true, unavailableReason: 'plugin_disabled' },
    ]);
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    fireEvent.change(screen.getByLabelText('委派目标类型'), { target: { value: 'agent' } });
    const targetSelect = (await screen.findByLabelText('委派目标')) as HTMLSelectElement;
    await waitFor(() => expect([...targetSelect.options].map((o) => o.value)).toContain('inst-1'));
    expect([...targetSelect.options].map((o) => o.textContent)).toEqual(['未指派', 'Coder']);
  });

  // ── 评审后跟进 A：预填的指派对象不可用（或已不存在）时回落为「不指派」──
  // 候选只列可用成员后，preset.assigneeAgentId 指向不可用成员时下拉里没有对应选项：收起态显示
  // 「未指派」而表单值仍是那个 id，提交被主进程拒绝。回落只针对「来自预填、用户还没动过」的值，
  // 且发生在候选到货之后。
  /** 成员清单行（agent.listMembers 的载荷）；不可用成员保留 lastRunning = true（被挂起的成员保留在线意图） */
  function mkMemberRow(instanceId: string, agentName: string, unavailable = false): WorkspaceAgentMember {
    return {
      instanceId,
      workspaceId: 'ws1',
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

  it('A① 预填的指派对象不可用 → 候选到货后回落：类型下拉为「不指派（存为草稿）」，提交载荷 assigneeAgentId 为 null', async () => {
    mockListAssignments.mockResolvedValue([mkMemberRow('inst-1', 'Coder'), mkMemberRow('inst-nav', '导航员', true)]);
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" preset={{ assigneeAgentId: 'inst-nav' }} />);
    // 候选到货前：按预填进 agent 分支（既有预填体验；此刻下拉里还没有成员选项）
    const kindSelect = screen.getByLabelText('委派目标类型') as HTMLSelectElement;
    expect(kindSelect.value).toBe('agent');
    expect(screen.getByLabelText('委派目标')).toBeInTheDocument();

    // 候选到货后：预填的导航员不在可用候选里 → 回落为不指派（显示与表单值一致）
    await waitFor(() => expect(kindSelect.value).toBe('none'));
    expect(kindSelect.selectedOptions[0]?.textContent).toBe('不指派（存为草稿）');
    expect(screen.queryByLabelText('委派目标')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '预填对象不可用' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockTaskCreate).toHaveBeenCalled());
    expect(mockTaskCreate).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeAgentId: null, targetTeamId: null, targetSessionId: null }),
    );
  });

  it('A② 预填的指派对象可用 → 照旧选中（即使另有不可用成员），提交载荷是该 id', async () => {
    mockListAssignments.mockResolvedValue([mkMemberRow('inst-1', 'Coder'), mkMemberRow('inst-nav', '导航员', true)]);
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" preset={{ assigneeAgentId: 'inst-1' }} />);
    const targetSelect = (await screen.findByLabelText('委派目标')) as HTMLSelectElement;
    await waitFor(() => expect(targetSelect.value).toBe('inst-1'));
    expect((screen.getByLabelText('委派目标类型') as HTMLSelectElement).value).toBe('agent');

    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '预填对象可用' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockTaskCreate).toHaveBeenCalled());
    expect(mockTaskCreate).toHaveBeenCalledWith(expect.objectContaining({ assigneeAgentId: 'inst-1' }));
  });

  it('A③ 预填的指派对象已不存在（不在成员清单里）→ 同样回落为不指派', async () => {
    mockListAssignments.mockResolvedValue([mkMemberRow('inst-1', 'Coder'), mkMemberRow('inst-2', 'pm-agent')]);
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" preset={{ assigneeAgentId: 'inst-gone' }} />);
    const kindSelect = screen.getByLabelText('委派目标类型') as HTMLSelectElement;
    expect(kindSelect.value).toBe('agent');

    await waitFor(() => expect(kindSelect.value).toBe('none'));
    expect(screen.queryByLabelText('委派目标')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '预填对象已移出' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockTaskCreate).toHaveBeenCalled());
    expect(mockTaskCreate).toHaveBeenCalledWith(expect.objectContaining({ assigneeAgentId: null }));
  });

  // 候选每次 effect 运行只加载一次。preset 是内联对象时，父组件一重渲染弹窗就重跑加载——这是**潜在**
  // 路径，不是今天走得到的：会这么传的只有 InlineTaskSuggestion，而该组件在本检出里没有挂载点（全仓
  // 只有它自己和 task/create-status.ts 的注释提到它）；另一个调用方 TaskBoardView 不传 preset。
  // 「用户已另选」只能摆成两次加载来锁：第一次到货后用户另选，第二次到货时预填成员已不可用
  it('A④ 用户在候选（再次）到货前已另选一名可用成员 → 不被回落清掉', async () => {
    mockListAssignments.mockResolvedValueOnce([mkMemberRow('inst-nav', '导航员'), mkMemberRow('inst-1', 'Coder')]);
    const { rerender } = render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" preset={{ assigneeAgentId: 'inst-nav' }} />,
    );
    // 第一次候选到货：预填的导航员此时可用，照旧选中
    await waitFor(() => expect((screen.getByLabelText('委派目标') as HTMLSelectElement).value).toBe('inst-nav'));

    // 父组件重渲染（preset 内联对象身份变了）→ 弹窗重跑加载，第二次候选挂在途
    let resolveSecond: (list: WorkspaceAgentMember[]) => void = () => {};
    mockListAssignments.mockReturnValueOnce(
      new Promise<WorkspaceAgentMember[]>((resolve) => {
        resolveSecond = resolve;
      }),
    );
    rerender(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" preset={{ assigneeAgentId: 'inst-nav' }} />,
    );
    await waitFor(() => expect(mockListAssignments).toHaveBeenCalledTimes(2));

    // 用户另选一名可用成员
    fireEvent.change(screen.getByLabelText('委派目标'), { target: { value: 'inst-1' } });
    expect((screen.getByLabelText('委派目标') as HTMLSelectElement).value).toBe('inst-1');

    // 第二次候选到货：预填的导航员已不可用——用户的选择不能被回落清掉
    await act(async () => {
      resolveSecond([mkMemberRow('inst-1', 'Coder'), mkMemberRow('inst-nav', '导航员', true)]);
    });
    expect((screen.getByLabelText('委派目标类型') as HTMLSelectElement).value).toBe('agent');
    expect((screen.getByLabelText('委派目标') as HTMLSelectElement).value).toBe('inst-1');
  });

  it('A④′ 第一次候选到货前用户已改选目标类型 → 回落不动用户的选择', async () => {
    let resolveFirst: (list: WorkspaceAgentMember[]) => void = () => {};
    mockListAssignments.mockReturnValueOnce(
      new Promise<WorkspaceAgentMember[]>((resolve) => {
        resolveFirst = resolve;
      }),
    );
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" preset={{ assigneeAgentId: 'inst-nav' }} />);
    // 候选到货前：用户把目标类型改成团队
    fireEvent.change(screen.getByLabelText('委派目标类型'), { target: { value: 'team' } });

    // 候选到货：预填的导航员不可用，但用户已经动过 → 不回落
    await act(async () => {
      resolveFirst([mkMemberRow('inst-1', 'Coder'), mkMemberRow('inst-nav', '导航员', true)]);
    });
    expect((screen.getByLabelText('委派目标类型') as HTMLSelectElement).value).toBe('team');
  });

  it('标题为空时禁用创建按钮', () => {
    render(<CreateTaskDialog open={true} onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    expect(screen.getByRole('button', { name: /创建/ })).toBeDisabled();
  });

  it('提交后调 onCreated + onClose', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(
      <CreateTaskDialog
        open={true}
        onClose={onClose}
        onCreated={onCreated}
        workspaceId="ws1"
      />,
    );
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: 'New Task' } });
    fireEvent.click(screen.getByRole('button', { name: /创建/ }));
    // 等待 IPC resolve + 回调链触发
    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith('T-100');
      expect(onClose).toHaveBeenCalled();
    });
  });

  it('选团队目标 → create 携带 targetTeamId', async () => {
    mockTaskCreate.mockResolvedValueOnce({ id: 'T-001' });
    const onCreated = vi.fn();
    render(<CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" />);
    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '团队活' } });
    fireEvent.change(screen.getByLabelText('委派目标类型'), { target: { value: 'team' } });
    // 团队列表经 effect 异步加载，findBy 等待选项就绪后再选
    fireEvent.change(await screen.findByLabelText('委派目标'), { target: { value: 'team1' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('T-001'));
    // 断言生产消费的字段：targetTeamId 透传 + 三列互斥（session 为 null）
    expect(mockTaskCreate).toHaveBeenCalledWith(
      expect.objectContaining({ targetTeamId: 'team1', targetSessionId: null }),
    );
  });

  // Task 12：循环规则换 RecurrenceField——每天 09:00 归一成 cron 入库
  it('选循环每天 09:00 → create 携带归一 cron 规则（cron:0 9 * * *）', async () => {
    const onCreated = vi.fn();
    render(<CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" />);
    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '日报' } });
    fireEvent.click(screen.getByRole('radio', { name: '每天' }));
    fireEvent.click(screen.getByRole('button', { name: '9 点' }));
    fireEvent.click(screen.getByRole('button', { name: '0 分' }));
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(mockTaskCreate).toHaveBeenCalledWith(
      expect.objectContaining({ recurrenceRule: 'cron:0 9 * * *' }),
    );
  });

  // M-e 回归锁改写（Task 12 接线后）：负数/零不再有「序列化前钳制」——RecurrenceField 的
  // builderToRule 对间隔 < 1 直接报错，规则回传 null、提交按钮禁用，非法间隔进不了载荷
  //（主进程 validateRecurrenceRule 是最后一道）。handleSubmit 的报错守卫是双保险（绕过
  // 按钮的程序化提交也拦下——Dialog 经 portal 渲染到 body，从 document 取 form 直发 submit）
  it('固定间隔输入负数 → 规则报错、创建按钮禁用，程序化提交也不发 create', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '轮询' } });
    fireEvent.click(screen.getByRole('radio', { name: '间隔' }));
    fireEvent.change(screen.getByLabelText('间隔数值'), { target: { value: '-5' } });
    expect(screen.getByRole('alert')).toHaveTextContent('间隔需为大于 0 的整数');
    expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled();
    fireEvent.submit(document.querySelector('form')!);
    expect(mockTaskCreate).not.toHaveBeenCalled();
  });

  it('固定间隔输入合法值 → 原样透传（every:30m 不受下限影响）', async () => {
    const onCreated = vi.fn();
    render(<CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" />);
    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '轮询' } });
    fireEvent.click(screen.getByRole('radio', { name: '间隔' }));
    fireEvent.change(screen.getByLabelText('间隔数值'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(mockTaskCreate).toHaveBeenCalledWith(
      expect.objectContaining({ recurrenceRule: 'every:30m' }),
    );
  });

  // D8 验收联动（Task 12 接线）：联动挂到 RecurrenceField 的 onChange 上——用户没显式
  // 选过验收方式时，规则非空 → 自动验收；选回不重复（规则为空）→ 人工验收。
  // 单选的可访问名 = label 全文（标题 + 说明两段 span 拼接），按前缀正则取
  it('选了带循环的规则且用户没动过验收方式 → 自动验收被选中；选回不重复 → 人工验收', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    expect(screen.getByRole('radio', { name: /^人工验收（交付型任务）/ })).toBeChecked(); // 缺省人工
    fireEvent.click(screen.getByRole('radio', { name: '每天' }));
    fireEvent.click(screen.getByRole('button', { name: '9 点' }));
    fireEvent.click(screen.getByRole('button', { name: '0 分' }));
    expect(screen.getByRole('radio', { name: /^自动验收（循环 \/ 巡检任务推荐）/ })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: '不重复' }));
    expect(screen.getByRole('radio', { name: /^人工验收（交付型任务）/ })).toBeChecked();
  });

  // ── 2026-12-08 控制会话裁定 1 / 2（评审反馈修复）────────────────────────────

  // 裁定 1：报错只拦「载荷带 recurrenceRule」的提交路径（单任务 × 本机 → submitSingleLocal）；
  // 批量 / 外派不带该字段，字段卸载后的报错残值不波及它们
  it('单任务下循环规则报错 → 切批量后创建按钮可用（批量不带 recurrenceRule）', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '轮询' } });
    fireEvent.click(screen.getByRole('radio', { name: '间隔' }));
    // 间隔数值缺省 0 → 规则报错，载荷带 recurrenceRule 的本机单任务创建按钮禁用
    expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), { target: { value: '行一' } });
    expect(screen.getByRole('button', { name: '创建 1 个任务' })).toBeEnabled();
  });

  // 裁定 2：value 传 recurrence.rule——切模式回来字段重挂，把用户上一次回传的规则传回去，
  // 合法的选择原样恢复（旧实现在这个往返里也保留选择）
  it('单任务点出合法规则 → 切批量再切回：每天仍选中、9 点仍是按下态，载荷规则不变', async () => {
    const onCreated = vi.fn();
    render(<CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '每天' }));
    fireEvent.click(screen.getByRole('button', { name: '9 点' }));
    fireEvent.click(screen.getByRole('button', { name: '0 分' }));
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    fireEvent.click(screen.getByRole('radio', { name: '单任务' }));
    expect(screen.getByRole('radio', { name: '每天' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: '9 点' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '恢复选择' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(mockTaskCreate).toHaveBeenCalledWith(
      expect.objectContaining({ recurrenceRule: 'cron:0 9 * * *' }),
    );
  });

  // ── 评审后补锁（2026-12-08 评审结论）────────────────────────────

  // 关闭清零回归锁：value={recurrence.rule} 之后，关闭清零 effect 是唯一防止上一次会话的
  // 规则漏进下一次「新建任务」的闸——漏进去的规则还会经联动把验收方式带成自动
  it('关闭清零：点出合法规则后关闭重开 → 不重复 + 人工验收，载荷规则为 null', async () => {
    const onCreated = vi.fn();
    const { rerender } = render(
      <CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" />,
    );
    fireEvent.click(screen.getByRole('radio', { name: '每天' }));
    fireEvent.click(screen.getByRole('button', { name: '9 点' }));
    fireEvent.click(screen.getByRole('button', { name: '0 分' }));
    // 联动随之选中自动验收（泄漏路径的放大器）
    expect(screen.getByRole('radio', { name: /^自动验收（循环 \/ 巡检任务推荐）/ })).toBeChecked();
    // 关闭（open false → 关闭清零）→ 重新打开（字段重挂载、按新值回调）
    rerender(<CreateTaskDialog open={false} onClose={() => {}} onCreated={onCreated} workspaceId="ws1" />);
    rerender(<CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" />);
    expect(screen.getByRole('radio', { name: '不重复' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: /^人工验收（交付型任务）/ })).toBeChecked();
    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '重开后的任务' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(mockTaskCreate).toHaveBeenCalledWith(
      expect.objectContaining({ recurrenceRule: null }),
    );
  });

  // 存量问题修复锁：acceptancePolicy / policyTouched 原本从不重置——用户显式选过一次后
  // 「动过」标记跨开合常驻，下一次打开联动永久失效（本弹窗的验收联动正建在它上面）
  it('验收方式随关闭清零：显式选人工 → 关闭重开 → 选带时间的规则 → 联动回自动', async () => {
    const { rerender } = render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />,
    );
    // 显式选「人工验收」→ 动过标记；此刻点出规则联动不覆盖，仍是人工。
    // 点击已选中的单选不触发 onChange（值没变）——先点自动制造一次真实选择事件，
    // 再落回人工，标记才算立起来
    fireEvent.click(screen.getByRole('radio', { name: /^自动验收（循环 \/ 巡检任务推荐）/ }));
    fireEvent.click(screen.getByRole('radio', { name: /^人工验收（交付型任务）/ }));
    fireEvent.click(screen.getByRole('radio', { name: '每天' }));
    fireEvent.click(screen.getByRole('button', { name: '9 点' }));
    fireEvent.click(screen.getByRole('button', { name: '0 分' }));
    expect(screen.getByRole('radio', { name: /^人工验收（交付型任务）/ })).toBeChecked();
    // 关闭 → 重开：动过标记随关闭清掉，联动恢复工作
    rerender(<CreateTaskDialog open={false} onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    rerender(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '每天' }));
    fireEvent.click(screen.getByRole('button', { name: '9 点' }));
    fireEvent.click(screen.getByRole('button', { name: '0 分' }));
    expect(screen.getByRole('radio', { name: /^自动验收（循环 \/ 巡检任务推荐）/ })).toBeChecked();
  });

  // V44 / V45 说明行显示条件：当前规则是 cron: 时间点规则才显示——不重复（null）、
  // 间隔（every: 前缀）、报错（rule 为 null）都不显示
  it('计划开始说明行：不重复时不显示', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    expect(screen.queryByText('留空：带时间点规则的任务，启动后等到下一个时间点再跑')).not.toBeInTheDocument();
  });

  it('计划开始说明行：间隔模式（每 30 分钟）不显示', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '间隔' }));
    fireEvent.change(screen.getByLabelText('间隔数值'), { target: { value: '30' } });
    expect(screen.queryByText('留空：带时间点规则的任务，启动后等到下一个时间点再跑')).not.toBeInTheDocument();
  });

  it('计划开始说明行：每天选完时间后显示，规则改成报错后消失', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '每天' }));
    fireEvent.click(screen.getByRole('button', { name: '9 点' }));
    fireEvent.click(screen.getByRole('button', { name: '0 分' }));
    expect(screen.getByText('留空：带时间点规则的任务，启动后等到下一个时间点再跑')).toBeInTheDocument();
    // 改成非法自定义（小时 25 越界）→ 规则回传 null → 说明行消失
    fireEvent.click(screen.getByRole('radio', { name: '自定义' }));
    fireEvent.change(screen.getByLabelText('Cron 表达式'), { target: { value: '0 25 * * *' } });
    expect(screen.queryByText('留空：带时间点规则的任务，启动后等到下一个时间点再跑')).not.toBeInTheDocument();
  });

  // 裁定 1 的另一半：外派路径（submitSingleRemote 不带 recurrenceRule）同样不被残值报错禁用
  //（已有的那条只覆盖切批量）
  it('单任务下循环规则报错 → 切外派（组内调度）后创建按钮可用', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '外派轮询' } });
    // 本机（缺省路由）：间隔缺省 0 → 规则报错 → 载荷带 recurrenceRule 的本机单任务禁用
    fireEvent.click(screen.getByRole('radio', { name: '间隔' }));
    expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled();
    // 切外派组内调度 → 该提交路径不带 recurrenceRule → 按钮恢复可用
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    expect(screen.getByRole('button', { name: '创建任务' })).toBeEnabled();
  });

  it('团队目标未选时禁用创建按钮，选中后恢复', async () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '等团队' } });
    // none 默认路径：标题已填 → 按钮可用
    expect(screen.getByRole('button', { name: '创建任务' })).toBeEnabled();
    // 切到团队但未选具体团队 → 禁用
    fireEvent.change(screen.getByLabelText('委派目标类型'), { target: { value: 'team' } });
    expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled();
    // 选中团队后恢复可用
    fireEvent.change(await screen.findByLabelText('委派目标'), { target: { value: 'team1' } });
    expect(screen.getByRole('button', { name: '创建任务' })).toBeEnabled();
  });

  // UX 修复：新建任务可选分组落组——选项=不分组(默认)+活跃组（group.store），
  // 选中随 create 透传 groupId；主进程三重校验（存在/同 ws/未归档）
  describe('分组选择（UX 修复）', () => {
    function mkGroup(partial: Partial<GroupRow> & Pick<GroupRow, 'id' | 'name'>): GroupRow {
      return {
        workspaceId: 'ws1',
        color: null,
        position: 1024,
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
        ...partial,
      };
    }

    it('分组下拉列「不分组」+ 活跃组名；默认不分组提交不带 groupId', async () => {
      mockTaskGroupList.mockResolvedValue([mkGroup({ id: 'g-1', name: '需求组' })]);
      render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);

      const groupSelect = (await screen.findByLabelText('分组')) as HTMLSelectElement;
      expect(groupSelect.value).toBe('');
      expect(screen.getByRole('option', { name: '不分组' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: '需求组' })).toBeInTheDocument();

      fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '无组' } });
      fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
      await waitFor(() => expect(mockTaskCreate).toHaveBeenCalled());
      const input = mockTaskCreate.mock.calls[0]![0] as { groupId?: string };
      expect(input.groupId).toBeUndefined();
    });

    it('选组后提交 → create 调用参数含该组 groupId', async () => {
      mockTaskGroupList.mockResolvedValue([mkGroup({ id: 'g-1', name: '需求组' })]);
      const onCreated = vi.fn();
      render(<CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" />);

      fireEvent.change(screen.getByLabelText('标题*'), { target: { value: '落组' } });
      fireEvent.change(await screen.findByLabelText('分组'), { target: { value: 'g-1' } });
      fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockTaskCreate).toHaveBeenCalledWith(
        expect.objectContaining({ groupId: 'g-1' }),
      );
    });
  });
});

// M2.1 T8：单/批量模式切换 + 执行位置三选提交链。
// 提交分流契约：local → 既有 ipc.task.create（零变化回归）；group/node →
// ipc.hub.submitRoutedTask（三模式统一落点在主进程，renderer 不重复调度）。
describe('CreateTaskDialog — 单/批量与执行位置（M2.1 T8）', () => {
  beforeEach(() => {
    mockTaskCreate.mockReset().mockResolvedValue({ id: 'T-100' });
    mockTaskCreateBatch.mockReset().mockResolvedValue({ results: [{ ok: true, task: { id: 'T-100' } }] });
    mockListAssignments.mockReset().mockResolvedValue([]);
    mockTeamList.mockReset().mockResolvedValue([]);
    mockSessionList.mockReset().mockResolvedValue([]);
    mockTaskGroupList.mockReset().mockResolvedValue([]);
    mockRoutingPrecheck.mockReset().mockResolvedValue(precheckFixture());
    mockSubmitRoutedTask.mockReset().mockResolvedValue({ task: { id: 'T-rem' }, dispatched: true, nodeId: 'node-a' });
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: null,
      selectedGroupId: null,
    });
    // store 真实实现承接批量（M3.3）：tasks 跨用例残留会污染 append 断言
    useTaskStore.setState({ tasks: [], selectedTaskId: null, loading: false, error: null, currentWorkspaceId: null, pendingMoveCount: 0, dragging: false });
  });

  it('T8-1. 默认单任务：seg 在场且单任务选中；标题/描述在场，无批量 textarea', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    expect(screen.getByRole('radio', { name: '单任务' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: '批量' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByLabelText(/标题/)).toBeInTheDocument();
    expect(screen.getByLabelText(/描述/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/批量任务书/)).not.toBeInTheDocument();
    // 未传 workspaceName → 不渲染执行位置区（弹窗行为与 T8 前完全一致）
    expect(screen.queryByText('执行位置')).not.toBeInTheDocument();
    expect(mockRoutingPrecheck).not.toHaveBeenCalled();
  });

  it('T8-2. 切批量 → 标题/描述退场，批量任务书 textarea 在场；提交钮文案随行数', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    expect(screen.queryByLabelText(/标题/)).not.toBeInTheDocument();
    const area = screen.getByLabelText(/批量任务书/) as HTMLTextAreaElement;
    expect(area).toBeInTheDocument();
    // 空内容 → 按钮禁用
    expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled();
    fireEvent.change(area, { target: { value: '任务一\n\n任务二\n任务三' } });
    expect(screen.getByRole('button', { name: '创建 3 个任务' })).toBeEnabled();
  });

  it('T8-3. 批量 local（未传 workspaceName）：N 行→单次 task.createBatch（M3.3），空行跳过，items 保输入序', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    mockTaskCreateBatch.mockResolvedValue({
      results: [
        { ok: true, task: { id: 'T-101' } },
        { ok: true, task: { id: 'T-102' } },
        { ok: true, task: { id: 'T-103' } },
      ],
    });
    render(<CreateTaskDialog open onClose={onClose} onCreated={onCreated} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), {
      target: { value: '升级 electron 到 44.x\n\n修复暗黑对比度\n补齐单测' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建 3 个任务' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    // 单 IPC 批量（替换逐行循环）：一次调用携带 3 项，行序保持用户输入序
    expect(mockTaskCreateBatch).toHaveBeenCalledTimes(1);
    expect(mockTaskCreateBatch).toHaveBeenCalledWith({
      items: [
        { workspaceId: 'ws1', title: '升级 electron 到 44.x' },
        { workspaceId: 'ws1', title: '修复暗黑对比度' },
        { workspaceId: 'ws1', title: '补齐单测' },
      ],
    });
    expect(mockSubmitRoutedTask).not.toHaveBeenCalled();
    // onCreated 只回调一次（末次成功任务 id），不逐任务开详情抽屉
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledWith('T-103');
  });

  it('T8-4. 传 workspaceName → 预检拉取 + 执行位置区渲染；local 提交仍走 task.create（routing 不透传）', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    expect(mockRoutingPrecheck).toHaveBeenCalledWith({ workspaceName: 'dev-ws' });
    const localRadio = await screen.findByRole('radio', { name: '本机执行' });
    expect(localRadio).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '本机活' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockTaskCreate).toHaveBeenCalled());
    const call = mockTaskCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect('routing' in call).toBe(false);
    expect(mockSubmitRoutedTask).not.toHaveBeenCalled();
  });

  it('T8-5. 选组内调度 → 提交走 hub.submitRoutedTask（title/description/routing 透传）；本地委派字段退场', async () => {
    const onCreated = vi.fn();
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    await screen.findByRole('radio', { name: '组内调度' });
    // 外派模式：本地委派目标/优先级/循环/计划开始退场（S2 单任务合同只留 标题/任务书/执行位置）
    fireEvent.click(screen.getByRole('radio', { name: '组内调度' }));
    expect(screen.queryByLabelText('委派目标类型')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('优先级')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('循环规则')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('计划开始')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '排查断连' } });
    fireEvent.change(screen.getByLabelText(/描述/), { target: { value: '分析 gateway 日志' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalled());
    expect(mockSubmitRoutedTask).toHaveBeenCalledWith({
      workspaceId: 'ws1',
      workspaceName: 'dev-ws',
      title: '排查断连',
      description: '分析 gateway 日志',
      routing: { mode: 'group', groupId: 'g1' },
      permissionTier: 'confirm',
    });
    expect(mockTaskCreate).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith('T-rem');
  });

  it('T8-6. 批量 + 组内调度：N 行统一路由依次提交（每次重跑调度），onCreated 单次回调', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(
      <CreateTaskDialog open onClose={onClose} onCreated={onCreated} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    await screen.findByRole('radio', { name: '批量' });
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    await screen.findByRole('radio', { name: '组内调度' });
    fireEvent.click(screen.getByRole('radio', { name: '组内调度' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), {
      target: { value: '任务A\n任务B\n\n任务C' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建 3 个任务' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(3);
    for (const [i, title] of ['任务A', '任务B', '任务C'].entries()) {
      expect(mockSubmitRoutedTask).toHaveBeenNthCalledWith(i + 1, {
        workspaceId: 'ws1',
        workspaceName: 'dev-ws',
        title,
        routing: { mode: 'group', groupId: 'g1' },
        permissionTier: 'confirm',
      });
    }
    expect(mockTaskCreate).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it('T8-7. 批量指定节点：统一锁定目标成员提交', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    await screen.findByRole('radio', { name: '批量' });
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    await screen.findByRole('radio', { name: '指定节点' });
    fireEvent.click(screen.getByRole('radio', { name: '指定节点' }));
    const member = await screen.findByLabelText('目标成员');
    fireEvent.change(member, { target: { value: 'node-b' } });
    fireEvent.change(screen.getByLabelText(/批量任务书/), { target: { value: '只发一条' } });
    fireEvent.click(screen.getByRole('button', { name: '创建 1 个任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalled());
    expect(mockSubmitRoutedTask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '只发一条',
        routing: { mode: 'node', groupId: 'g1', targetNodeId: 'node-b' },
      }),
    );
  });

  it('T8-8. 预检失败（IPC rejection）→ 守门仅本机，提交不受阻', async () => {
    mockRoutingPrecheck.mockRejectedValue(new Error('ipc broken'));
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: '本机执行' })).toBeInTheDocument(),
    );
    expect(screen.queryByRole('radio', { name: '组内调度' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '降级本机' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockTaskCreate).toHaveBeenCalled());
  });

  // M2.1 T9（T8 Low-1 顺修）：批量提交 per-line catch——单行失败不中断余行
  it('T9-1. 批量 2 行第 1 行拒 → 第 2 行仍提交成功；失败摘要 toast；onCreated 收成功行', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    mockSubmitRoutedTask
      .mockRejectedValueOnce(new Error('工作组不存在或已退出，无法外派任务'))
      .mockResolvedValueOnce({ task: { id: 'T-ok' }, dispatched: true, nodeId: 'node-a' });
    render(
      <CreateTaskDialog open onClose={onClose} onCreated={onCreated} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    await screen.findByRole('radio', { name: '批量' });
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    await screen.findByRole('radio', { name: '组内调度' });
    fireEvent.click(screen.getByRole('radio', { name: '组内调度' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), {
      target: { value: '会失败的一行\n正常的一行' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建 2 个任务' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('T-ok'));
    expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalled();
    expect(showToastMock).toHaveBeenCalledWith(expect.stringContaining('1 个任务创建失败'));
    expect(showToastMock).toHaveBeenCalledWith(expect.stringContaining('会失败的一行'));
  });

  it('T9-2. 批量全失败 → 不关窗 + 弹窗内错误行呈现失败摘要（可改后重试）', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    // M3.3：全失败经 per-item union 表达（不再是逐行 IPC rejection）
    mockTaskCreateBatch.mockResolvedValue({
      results: [
        { ok: false, index: 0, error: '数据库已锁' },
        { ok: false, index: 1, error: '数据库已锁' },
      ],
    });
    render(<CreateTaskDialog open onClose={onClose} onCreated={onCreated} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), {
      target: { value: '甲行\n乙行' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建 2 个任务' }));
    await waitFor(() => expect(mockTaskCreateBatch).toHaveBeenCalledTimes(1));
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    const errorLine = await screen.findByText(/2 个任务创建失败/);
    expect(errorLine).toBeInTheDocument();
    // F4 修复环（2026-12-09 评审）：错误摘要常驻 Dialog 的 footer（与按钮同行可见、
    // 不随内容滚动），与编辑弹窗同款
    expect(errorLine.closest('footer')).not.toBeNull();
    // per-line 错误展示沿用现有 UI：原始行 + 主进程人话错误
    expect(screen.getByText(/「甲行」数据库已锁/)).toBeInTheDocument();
    expect(screen.getByText(/「乙行」数据库已锁/)).toBeInTheDocument();
  });

  // M2.1 T10：权限档位三选——外派模式档位行 + 提交链随载荷
  it('T10-1. 选组内调度 + 档位「只读」→ submitRoutedTask 载荷带 permissionTier:"readonly"', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    await screen.findByRole('radio', { name: '组内调度' });
    fireEvent.click(screen.getByRole('radio', { name: '组内调度' }));
    // 外派模式 → 档位行在场（默认执行端确认）；切「只读」
    fireEvent.click(screen.getByRole('radio', { name: '只读' }));
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '只读巡检' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalled());
    expect(mockSubmitRoutedTask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '只读巡检',
        routing: { mode: 'group', groupId: 'g1' },
        permissionTier: 'readonly',
      }),
    );
  });

  it('T10-2. 批量 + 档位「沙箱全权」→ 逐行载荷统一带 permissionTier:"sandbox"', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    await screen.findByRole('radio', { name: '批量' });
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    await screen.findByRole('radio', { name: '组内调度' });
    fireEvent.click(screen.getByRole('radio', { name: '组内调度' }));
    fireEvent.click(screen.getByRole('radio', { name: '沙箱全权' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), { target: { value: '行甲\n行乙' } });
    fireEvent.click(screen.getByRole('button', { name: '创建 2 个任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(2));
    expect(mockSubmitRoutedTask).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ title: '行甲', permissionTier: 'sandbox' }),
    );
    expect(mockSubmitRoutedTask).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ title: '行乙', permissionTier: 'sandbox' }),
    );
  });

  it('T10-3. 本机模式无档位行（local 提交不涉权限档位）；local→外派切换档位行进场', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    await screen.findByRole('radio', { name: '本机执行' });
    expect(screen.queryByRole('radiogroup', { name: '权限策略' })).not.toBeInTheDocument();
    // 切外派 → 档位行进场且默认 confirm
    fireEvent.click(screen.getByRole('radio', { name: '组内调度' }));
    expect(screen.getByRole('radio', { name: '执行端确认' })).toHaveAttribute('aria-checked', 'true');
    // 回本机 → 档位行退场（值保留但不随 local 提交透传）
    fireEvent.click(screen.getByRole('radio', { name: '本机执行' }));
    expect(screen.queryByRole('radiogroup', { name: '权限策略' })).not.toBeInTheDocument();
  });
});

// ═══ M2.2 P2-2：批量超限预检提示行（不拦提交——declined 语义保持 UC4 口径）═══
describe('CreateTaskDialog — 批量并发预检（M2.2 P2-2）', () => {
  beforeEach(() => {
    mockTaskCreate.mockReset().mockResolvedValue({ id: 'T-100' });
    mockTaskCreateBatch.mockReset().mockResolvedValue({ results: [{ ok: true, task: { id: 'T-100' } }] });
    mockRoutingPrecheck.mockReset().mockResolvedValue(precheckFixture());
    mockSubmitRoutedTask.mockReset().mockResolvedValue({ task: { id: 'T-rem' }, dispatched: true, nodeId: 'node-a' });
    mockGetDelegationSettings.mockReset().mockResolvedValue({ acceptTasks: true, maxConcurrent: 2, hitlTimeoutMinutes: 15 });
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: null,
      selectedGroupId: null,
    });
    useTaskStore.setState({ tasks: [], selectedTaskId: null, loading: false, error: null, currentWorkspaceId: null, pendingMoveCount: 0, dragging: false });
  });

  it('P2-2a. 批量行数 > 目标并发上限（外派路由）→ 提示行在场且可提交（不拦提交）', async () => {
    const onCreated = vi.fn();
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '批量' }));
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), {
      target: { value: '任务A\n任务B\n任务C' },
    });

    const hint = screen.getByTestId('batch-concurrency-hint');
    expect(hint.textContent).toContain('3');
    expect(hint.textContent).toContain('2');
    expect(hint.textContent).toContain('declined');

    const submit = screen.getByRole('button', { name: '创建 3 个任务' });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(3));
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it('P2-2b. 未超限（行数 ≤ 上限）→ 无提示行', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '批量' }));
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), {
      target: { value: '任务A\n任务B' },
    });
    expect(screen.queryByTestId('batch-concurrency-hint')).not.toBeInTheDocument();
  });

  it('P2-2c. 本机路由不预检并发（local 行落看板排队，无 declined 面）+ 设置拉取失败静默降级', async () => {
    mockGetDelegationSettings.mockReset().mockRejectedValue(new Error('ipc down'));
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '批量' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), {
      target: { value: '任务A\n任务B\n任务C' },
    });
    // 本机执行（缺省路由）→ 即使行数超上限也无提示
    expect(screen.queryByTestId('batch-concurrency-hint')).not.toBeInTheDocument();
    // 设置读取失败不阻塞弹窗（缺省上限 2，切换外派路由后提示仍按缺省口径在场）
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    await waitFor(() =>
      expect(screen.getByTestId('batch-concurrency-hint').textContent).toContain('2'),
    );
  });
});

// ═══ M3.3 `::` 依赖行语法：解析纯函数（无依赖行零变化锁）+ 批量/单任务提交链 ═══
describe('parseTaskLine 纯函数（M3.3 §2.2 行语法）', () => {
  it('无 `::` 后缀 → 整行 trim 为标题、dependsOn 空（零变化）', () => {
    expect(parseTaskLine('普通任务标题')).toEqual({ title: '普通任务标题', dependsOn: [] });
    expect(parseTaskLine('  带空白行  ')).toEqual({ title: '带空白行', dependsOn: [] });
  });

  it('标题含单个冒号（时间/URL）→ 不误切（零变化）', () => {
    expect(parseTaskLine('09:00 站会')).toEqual({ title: '09:00 站会', dependsOn: [] });
    expect(parseTaskLine('https://example.com')).toEqual({ title: 'https://example.com', dependsOn: [] });
  });

  it('`标题 :: T-1,T-2` → 拆标题 + 依赖列表', () => {
    expect(parseTaskLine('联调后端 :: T-1,T-2')).toEqual({ title: '联调后端', dependsOn: ['T-1', 'T-2'] });
  });

  it('分隔符两侧空格可省略；依赖列表空白容忍 + 尾逗号容忍', () => {
    expect(parseTaskLine('联调后端::T-1')).toEqual({ title: '联调后端', dependsOn: ['T-1'] });
    expect(parseTaskLine('联调后端 :: T-1, T-2 ,')).toEqual({ title: '联调后端', dependsOn: ['T-1', 'T-2'] });
  });

  it('标题内含 `::`（C++ 风格）→ 取末次分隔符，标题保完整', () => {
    expect(parseTaskLine('迁移 std::vector 用法 :: T-9')).toEqual({
      title: '迁移 std::vector 用法',
      dependsOn: ['T-9'],
    });
  });

  it('后缀非 T-id 形状 / 后缀为空 / 标题段为空 → 整行按无依赖处理（零变化）', () => {
    expect(parseTaskLine('备注 :: 张三负责')).toEqual({ title: '备注 :: 张三负责', dependsOn: [] });
    expect(parseTaskLine('备注 ::')).toEqual({ title: '备注 ::', dependsOn: [] });
    expect(parseTaskLine(':: T-1')).toEqual({ title: ':: T-1', dependsOn: [] });
  });
});

describe('CreateTaskDialog — `::` 依赖提交链（M3.3）', () => {
  beforeEach(() => {
    mockTaskCreate.mockReset().mockResolvedValue({ id: 'T-100' });
    mockTaskCreateBatch.mockReset();
    mockListAssignments.mockReset().mockResolvedValue([]);
    mockTeamList.mockReset().mockResolvedValue([]);
    mockSessionList.mockReset().mockResolvedValue([]);
    mockTaskGroupList.mockReset().mockResolvedValue([]);
    mockRoutingPrecheck.mockReset().mockResolvedValue(precheckFixture());
    mockSubmitRoutedTask.mockReset().mockResolvedValue({ task: { id: 'T-rem' }, dispatched: true, nodeId: 'node-a' });
    showToastMock.mockReset();
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: null,
      selectedGroupId: null,
    });
    useTaskStore.setState({ tasks: [], selectedTaskId: null, loading: false, error: null, currentWorkspaceId: null, pendingMoveCount: 0, dragging: false });
  });

  it('批量带依赖行 → 单次 createBatch：依赖行带 dependsOn，无依赖行不带该键（payload 零变化）', async () => {
    mockTaskCreateBatch.mockResolvedValue({
      results: [
        { ok: true, task: { id: 'T-1' } },
        { ok: true, task: { id: 'T-2' } },
        { ok: true, task: { id: 'T-3' } },
      ],
    });
    const onCreated = vi.fn();
    render(<CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), {
      target: { value: '采购物料\n组装零件 :: T-1\n质检出货 :: T-1,T-2' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建 3 个任务' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(mockTaskCreateBatch).toHaveBeenCalledWith({
      items: [
        { workspaceId: 'ws1', title: '采购物料' },
        { workspaceId: 'ws1', title: '组装零件', dependsOn: ['T-1'] },
        { workspaceId: 'ws1', title: '质检出货', dependsOn: ['T-1', 'T-2'] },
      ],
    });
  });

  it('批量部分失败（per-item）→ 成功行照常关窗回调 + 失败摘要 toast 含原始行文本', async () => {
    mockTaskCreateBatch.mockResolvedValue({
      results: [
        { ok: true, task: { id: 'T-1' } },
        { ok: false, index: 1, error: '依赖任务 T-999 不存在' },
        { ok: true, task: { id: 'T-3' } },
      ],
    });
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(<CreateTaskDialog open onClose={onClose} onCreated={onCreated} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), {
      target: { value: '采购物料\n坏依赖行 :: T-999\n质检出货 :: T-1' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建 3 个任务' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    // 部分成功：回调末次成功行；失败摘要沿用 toast（原始行含 :: 后缀原样展示）
    expect(onCreated).toHaveBeenCalledWith('T-3');
    expect(showToastMock).toHaveBeenCalledWith(expect.stringContaining('1 个任务创建失败'));
    expect(showToastMock).toHaveBeenCalledWith(expect.stringContaining('「坏依赖行 :: T-999」依赖任务 T-999 不存在'));
    // store 真实实现：仅 ok 行 append
    expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(['T-1', 'T-3']);
  });

  it('整批 rejection（超 50 上限）→ 弹窗内错误呈现、不关窗不回调（错误路径）', async () => {
    mockTaskCreateBatch.mockRejectedValue(new Error('批量创建一次最多 50 条（收到 51 条）'));
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(<CreateTaskDialog open onClose={onClose} onCreated={onCreated} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), {
      target: { value: Array.from({ length: 51 }, (_, i) => `行${i + 1}`).join('\n') },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建 51 个任务' }));
    expect(await screen.findByText(/批量创建一次最多 50 条/)).toBeInTheDocument();
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(useTaskStore.getState().tasks).toHaveLength(0);
  });

  it('单任务标题带 `::` 后缀 → create 携带拆分标题 + dependsOn', async () => {
    const onCreated = vi.fn();
    render(<CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" />);
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '部署上线 :: T-7,T-8' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(mockTaskCreate).toHaveBeenCalledWith(
      expect.objectContaining({ title: '部署上线', dependsOn: ['T-7', 'T-8'] }),
    );
  });

  it('单任务标题无后缀 → create payload 不含 dependsOn 键（零变化锁）', async () => {
    const onCreated = vi.fn();
    render(<CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" />);
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '普通单任务' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const call = mockTaskCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(call.title).toBe('普通单任务');
    expect('dependsOn' in call).toBe(false);
  });

  // M3.3 锁死断言按 M4.3 语义升级（spec 2026-10-29 §2.3.2）：外派路径解析 `::`
  // （建链后 blocked 派生，dispatch 受主进程闸管制）——断言改动两处：
  //   ① 用例名「不解析」→「解析」；② title 期望 '远端行 :: T-1' → '远端行'
  //   + 新增 dependsOn 期望 ['T-1']（本地路径断言零变化——上方 local 用例不动）
  it('外派路径解析 `::`：批量 remote 行拆标题 + dependsOn 逐行提交（M4.3 语义升级）', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '批量' }));
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), {
      target: { value: '远端行 :: T-1' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建 1 个任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(1));
    expect(mockSubmitRoutedTask).toHaveBeenCalledWith(
      expect.objectContaining({ title: '远端行', dependsOn: ['T-1'] }),
    );
    expect(mockTaskCreateBatch).not.toHaveBeenCalled();
  });

  it('外派批量行无 `::` 后缀 → submitRoutedTask payload 不含 dependsOn 键（零变化锁）', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '批量' }));
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), {
      target: { value: '普通远端行' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建 1 个任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(1));
    const call = mockSubmitRoutedTask.mock.calls[0]![0] as Record<string, unknown>;
    expect(call.title).toBe('普通远端行');
    expect('dependsOn' in call).toBe(false);
  });

  it('外派单任务标题带 `::` 后缀 → submitRoutedTask 携带拆分标题 + dependsOn（M4.3）', async () => {
    const onCreated = vi.fn();
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.change(screen.getByLabelText(/标题\*/), { target: { value: '外派部署 :: T-7,T-8' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(1));
    expect(mockSubmitRoutedTask).toHaveBeenCalledWith(
      expect.objectContaining({ title: '外派部署', dependsOn: ['T-7', 'T-8'] }),
    );
    expect(mockTaskCreate).not.toHaveBeenCalled();
  });

  it('外派单任务提交被拒（派发闸 blocked）→ rejection 不上抛，toast 人话回显（M4.3）', async () => {
    const onCreated = vi.fn();
    mockSubmitRoutedTask.mockReset().mockRejectedValueOnce(
      new Error('任务存在未完成依赖（T-7），依赖完成前不可派发'),
    ).mockResolvedValue({ task: { id: 'T-rem' }, dispatched: true, nodeId: 'node-a' });
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.change(screen.getByLabelText(/标题\*/), { target: { value: '外派受阻 :: T-7' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledTimes(1));
    expect(showToastMock).toHaveBeenCalledWith(
      expect.stringContaining('任务存在未完成依赖（T-7），依赖完成前不可派发'),
    );
    // 弹窗不关（行已建链保留待处理，用户可改行重试或去待派发卡重试）
    expect(onCreated).not.toHaveBeenCalled();
  });
});

// ═══ M5.3 X3：外派「执行方式」——团队协作 + 预检（spec §5.4/§5.5，预览定值清单为合同）═══
// Mock 口径：workspace.list / agent.listMembers 仿真真实 IPC 形状（Team / Workspace /
// WorkspaceAgentMember 全字段），listMembers 按 wsId 分流当前 ws 与镜像 ws。

// 常量机械锁（对齐 electron/tests/hub/protocol-pin.test.ts 做法）：renderer 双写的
// 协议门槛 minor 必须与协议包单源一致——漂移即红（黄字预检与提交闸口径不漂移的前提）
it('TEAM_DELEGATION_REQUIRED_MINOR 双写锚定协议包单源（momo-hub-protocol v0.5.0 = 9）', () => {
  expect(TEAM_DELEGATION_REQUIRED_MINOR).toBe(9);
});

it('TASK_HITL_REQUIRED_MINOR 双写锚定协议包单源（momo-hub-protocol 0.7.0 协议 1.11.0 = 11）', () => {
  expect(TASK_HITL_REQUIRED_MINOR).toBe(11);
});

function mkMember(instanceId: string, agentName: string, workspaceId = 'ws1'): WorkspaceAgentMember {
  return {
    instanceId,
    workspaceId,
    agentDefinitionId: `def-${agentName}`,
    agentUserId: `user-${agentName}`,
    agentName,
    iconEmoji: '',
    hasApiKeyOverride: false,
    lastRunning: false,
    createdAt: '2026-10-01T00:00:00.000Z',
  };
}

function mkTeam(): Team {
  return {
    id: 'team-t1',
    workspaceId: 'ws1',
    name: '研发突击队',
    iconEmoji: '',
    leaderInstanceId: 'inst-coder',
    members: [
      mkMember('inst-coder', 'coder'),
      mkMember('inst-tester', 'tester'),
      mkMember('inst-docs', 'docs-writer'),
    ],
    createdAt: '2026-10-30T00:00:00.000Z',
  };
}

function mkWorkspace(partial: Partial<Workspace> & Pick<Workspace, 'id' | 'name'>): Workspace {
  return {
    description: '',
    directoryPath: '/tmp/mirror',
    gitInitialized: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    ownerId: 'owner',
    iconEmoji: '',
    defaultAgentInstanceId: null,
    ...partial,
  };
}

describe('CreateTaskDialog — 外派团队执行（M5.3 X3）', () => {
  beforeEach(() => {
    mockTaskCreate.mockReset().mockResolvedValue({ id: 'T-100' });
    mockTaskCreateBatch.mockReset().mockResolvedValue({ results: [{ ok: true, task: { id: 'T-100' } }] });
    mockListAssignments.mockReset().mockResolvedValue([]);
    mockTeamList.mockReset().mockResolvedValue([mkTeam()]);
    mockSessionList.mockReset().mockResolvedValue([]);
    mockTaskGroupList.mockReset().mockResolvedValue([]);
    mockRoutingPrecheck.mockReset().mockResolvedValue(precheckFixture());
    mockSubmitRoutedTask.mockReset().mockResolvedValue({ task: { id: 'T-rem' }, dispatched: true, nodeId: 'node-a' });
    // 默认无本地镜像（覆盖未知态）；用例按需覆写
    mockWorkspaceList.mockReset().mockResolvedValue([]);
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: null,
      selectedGroupId: null,
    });
    useTaskStore.setState({ tasks: [], selectedTaskId: null, loading: false, error: null, currentWorkspaceId: null, pendingMoveCount: 0, dragging: false });
  });

  /** 进入外派单任务 + 团队协作 + 选中夹具团队（组内调度口径） */
  async function openTeamGroupDialog(): Promise<void> {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.click(screen.getByRole('radio', { name: '团队协作' }));
    fireEvent.change(await screen.findByLabelText('团队'), { target: { value: 'team-t1' } });
  }

  /** 进入外派单任务 + 指定节点（node-a）+ 团队协作 + 选中夹具团队 */
  async function openTeamNodeDialog(): Promise<void> {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '指定节点' }));
    fireEvent.change(await screen.findByLabelText('目标成员'), { target: { value: 'node-a' } });
    fireEvent.click(screen.getByRole('radio', { name: '团队协作' }));
    fireEvent.change(await screen.findByLabelText('团队'), { target: { value: 'team-t1' } });
  }

  it('X3-1. 外派默认单 agent：执行方式 seg 在场（单 agent 选中）+ hint；无团队下拉无预检注', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    expect(screen.getByRole('radiogroup', { name: '执行方式' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '单 agent' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: '团队协作' })).toHaveAttribute('aria-checked', 'false');
    expect(
      screen.getByText('任务落到目标节点后由单个 agent 处理（默认 agent，或按 agent 指定）'),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('团队')).not.toBeInTheDocument();
    expect(screen.queryByText(/镜像/)).not.toBeInTheDocument();
  });

  it('X3-2a. 切团队协作：团队下拉在场 + leader chip 文案（leader 名经 leaderInstanceId 匹配）', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.click(screen.getByRole('radio', { name: '团队协作' }));
    const sel = await screen.findByLabelText('团队');
    expect((sel as HTMLSelectElement).value).toBe('');
    await screen.findByRole('option', { name: '研发突击队' });
    fireEvent.change(sel, { target: { value: 'team-t1' } });
    expect(await screen.findByText('leader：coder · 提交时展开为成员名单快照')).toBeInTheDocument();
  });

  it('X3-2b. 团队列表为空 → option 暂无团队话术 + 标题已填仍不可提交', async () => {
    mockTeamList.mockResolvedValue([]);
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.click(screen.getByRole('radio', { name: '团队协作' }));
    const sel = (await screen.findByLabelText('团队')) as HTMLSelectElement;
    expect(sel.selectedOptions[0]?.textContent).toBe('暂无团队（≥2 成员的团队才可协作）');
    fireEvent.change(screen.getByLabelText(/标题\*/), { target: { value: '想协作' } });
    expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled();
  });

  it('X3-3a. 指定节点 × 镜像全覆盖 → 绿字 N 名成员；不拦提交', async () => {
    mockWorkspaceList.mockResolvedValue([mkWorkspace({ id: 'mirror-ws', name: 'dev-ws' })]);
    // 真实 IPC 恒返回 Promise（裸数组 .then 即崩——保真度口径）
    mockListAssignments.mockImplementation((wsId: string) =>
      Promise.resolve(
        wsId === 'mirror-ws'
          ? [
              mkMember('inst-coder', 'coder', 'mirror-ws'),
              mkMember('inst-tester', 'tester', 'mirror-ws'),
              mkMember('inst-docs', 'docs-writer', 'mirror-ws'),
            ]
          : [],
      ),
    );
    await openTeamNodeDialog();
    expect(await screen.findByText('✓ 3 名成员在目标节点镜像中全部可解析')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/标题\*/), { target: { value: '团队外派' } });
    expect(screen.getByRole('button', { name: '创建任务' })).toBeEnabled();
  });

  it('X3-3b. 指定节点 × 镜像缺 2 名成员 → 黄字含名单（不拦提交）', async () => {
    mockWorkspaceList.mockResolvedValue([mkWorkspace({ id: 'mirror-ws', name: 'dev-ws' })]);
    mockListAssignments.mockImplementation((wsId: string) =>
      Promise.resolve(wsId === 'mirror-ws' ? [mkMember('inst-coder', 'coder', 'mirror-ws')] : []),
    );
    await openTeamNodeDialog();
    expect(
      await screen.findByText(
        '目标节点镜像缺 2 名成员：tester、docs-writer——若对方本地也无这些 agent，任务将被拒收（保留待处理可重试）',
      ),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/标题\*/), { target: { value: '缺员外派' } });
    expect(screen.getByRole('button', { name: '创建任务' })).toBeEnabled();
  });

  it('X3-3c. 指定节点 × 本地无同名镜像 → 黄字含空间名（覆盖未知态）', async () => {
    await openTeamNodeDialog();
    expect(
      await screen.findByText('本地无 dev-ws 镜像，无法预检成员覆盖——目标节点若未镜像将被拒收'),
    ).toBeInTheDocument();
  });

  it('X3-4a. 组内调度 × 落后节点 → 黄字含节点名与协议版本', async () => {
    mockRoutingPrecheck.mockResolvedValue(
      precheckFixture({
        nodeCaps: [
          { nodeId: 'node-a', name: 'office-mac', protoVer: '1.9.0' },
          { nodeId: 'node-b', name: 'lab-node', protoVer: '1.8.0' },
        ],
      }),
    );
    await openTeamGroupDialog();
    expect(
      await screen.findByText(
        '组内 1 个节点版本过旧（lab-node·协议 1.8.0），团队任务不会派给它；全员落后时提交将被拒',
      ),
    ).toBeInTheDocument();
  });

  it('X3-4b. nodeCaps 整体缺席（旧 hub/离线）→ 兜底黄字', async () => {
    await openTeamGroupDialog();
    expect(await screen.findByText('无法获取组内节点版本，若含旧节点任务将被拒')).toBeInTheDocument();
  });

  it('X3-4c. 组内全员达标 → 无黄字；绿字仅指定节点口径（组内不出绿字）', async () => {
    mockRoutingPrecheck.mockResolvedValue(
      precheckFixture({
        nodeCaps: [
          { nodeId: 'node-a', name: 'office-mac', protoVer: '1.9.0' },
          { nodeId: 'node-b', name: 'lab-node', protoVer: '1.9.1' },
        ],
      }),
    );
    await openTeamGroupDialog();
    // chip 在场 = 团队已选（预检计算已跑）后断言无注
    await screen.findByText('leader：coder · 提交时展开为成员名单快照');
    expect(screen.queryByText(/版本过旧/)).not.toBeInTheDocument();
    expect(screen.queryByText(/全部可解析/)).not.toBeInTheDocument();
  });

  it('X3-5a. 团队协作 + 已选团队 → submitRoutedTask 载荷带 teamId（routing/档位不变）', async () => {
    const onCreated = vi.fn();
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.click(screen.getByRole('radio', { name: '团队协作' }));
    fireEvent.change(await screen.findByLabelText('团队'), { target: { value: 'team-t1' } });
    fireEvent.change(screen.getByLabelText(/标题\*/), { target: { value: '突击任务' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(1));
    expect(mockSubmitRoutedTask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '突击任务',
        teamId: 'team-t1',
        routing: { mode: 'group', groupId: 'g1' },
        permissionTier: 'confirm',
      }),
    );
    expect(onCreated).toHaveBeenCalledWith('T-rem');
  });

  it('X3-5b. 单 agent 默认 → submitRoutedTask payload 不含 teamId 键（零变化回归）', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.change(screen.getByLabelText(/标题\*/), { target: { value: '单干任务' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(1));
    const call = mockSubmitRoutedTask.mock.calls[0]![0] as Record<string, unknown>;
    expect('teamId' in call).toBe(false);
  });

  it('X3-5c. 团队协作未选团队 → 按钮禁用，选中后恢复（targetMissing 口径并入）', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.click(screen.getByRole('radio', { name: '团队协作' }));
    fireEvent.change(screen.getByLabelText(/标题\*/), { target: { value: '等选团队' } });
    expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled();
    fireEvent.change(await screen.findByLabelText('团队'), { target: { value: 'team-t1' } });
    expect(screen.getByRole('button', { name: '创建任务' })).toBeEnabled();
  });

  it('X3-5d. 团队态切回单 agent → 团队下拉/预检区消失 + payload 不带 teamId', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.click(screen.getByRole('radio', { name: '团队协作' }));
    fireEvent.change(await screen.findByLabelText('团队'), { target: { value: 'team-t1' } });
    await screen.findByText('leader：coder · 提交时展开为成员名单快照');
    fireEvent.click(screen.getByRole('radio', { name: '单 agent' }));
    expect(screen.queryByLabelText('团队')).not.toBeInTheDocument();
    expect(screen.queryByText(/leader：/)).not.toBeInTheDocument();
    expect(screen.queryByText(/版本过旧/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/标题\*/), { target: { value: '切回单干' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(1));
    const call = mockSubmitRoutedTask.mock.calls[0]![0] as Record<string, unknown>;
    expect('teamId' in call).toBe(false);
  });

  it('X3-6. routing 指定↔组内切换 → 预检实时重算（覆盖绿字 ↔ 落后黄字）', async () => {
    mockRoutingPrecheck.mockResolvedValue(
      precheckFixture({
        nodeCaps: [
          { nodeId: 'node-a', name: 'office-mac', protoVer: '1.9.0' },
          { nodeId: 'node-b', name: 'lab-node', protoVer: '1.8.0' },
        ],
      }),
    );
    mockWorkspaceList.mockResolvedValue([mkWorkspace({ id: 'mirror-ws', name: 'dev-ws' })]);
    mockListAssignments.mockImplementation((wsId: string) =>
      Promise.resolve(
        wsId === 'mirror-ws'
          ? [
              mkMember('inst-coder', 'coder', 'mirror-ws'),
              mkMember('inst-tester', 'tester', 'mirror-ws'),
              mkMember('inst-docs', 'docs-writer', 'mirror-ws'),
            ]
          : [],
      ),
    );
    await openTeamNodeDialog();
    expect(await screen.findByText('✓ 3 名成员在目标节点镜像中全部可解析')).toBeInTheDocument();
    // 切组内调度：同一团队态换版本口径预检（绿字退场，落后黄字进场）
    fireEvent.click(screen.getByRole('radio', { name: '组内调度' }));
    expect(
      await screen.findByText(
        '组内 1 个节点版本过旧（lab-node·协议 1.8.0），团队任务不会派给它；全员落后时提交将被拒',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/全部可解析/)).not.toBeInTheDocument();
  });

  it('X3-7. 批量模式渲染执行方式区（2026-10-31 裁定翻转：整批统一团队）；本机路由不出场', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '批量' }));
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    expect(screen.getByRole('radiogroup', { name: '执行方式' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '单 agent' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '团队协作' })).toBeInTheDocument();
    // 本机路由（remoteRouting=false）批量不出场——执行方式只随外派有意义
    fireEvent.click(screen.getByRole('radio', { name: /本机/ }));
    expect(screen.queryByRole('radiogroup', { name: '执行方式' })).not.toBeInTheDocument();
  });

  it('X3-8. 批量团队协作 → 逐行 submitRoutedTask 均带 teamId（整批统一团队）；单 agent 批量零变化', async () => {
    const onCreated = vi.fn();
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={onCreated} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '批量' }));
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.click(screen.getByRole('radio', { name: '团队协作' }));
    fireEvent.change(await screen.findByLabelText('团队'), { target: { value: 'team-t1' } });
    fireEvent.change(screen.getByLabelText(/批量任务书/), { target: { value: '行一\n行二\n行三' } });
    fireEvent.click(screen.getByRole('button', { name: '创建 3 个任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(3));
    for (const call of mockSubmitRoutedTask.mock.calls) {
      const payload = call[0] as Record<string, unknown>;
      expect(payload['teamId']).toBe('team-t1');
      expect(payload['routing']).toEqual({ mode: 'group', groupId: 'g1' });
    }
    expect(onCreated).toHaveBeenCalled();

    // 对照：单 agent 批量（切回）不带 teamId 键
    mockSubmitRoutedTask.mockClear();
    fireEvent.click(await screen.findByRole('radio', { name: '单 agent' }));
    fireEvent.click(screen.getByRole('button', { name: '创建 3 个任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(3));
    for (const call of mockSubmitRoutedTask.mock.calls) {
      const payload = call[0] as Record<string, unknown>;
      expect('teamId' in payload).toBe(false);
    }
  });

  it('X3-9. 批量团队协作未选团队 → 按钮禁用（delegationTeamMissing 并入批量口径）', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '批量' }));
    fireEvent.click(await screen.findByRole('radio', { name: '组内调度' }));
    fireEvent.click(screen.getByRole('radio', { name: '团队协作' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), { target: { value: '行一' } });
    expect(screen.getByRole('button', { name: '创建 1 个任务' })).toBeDisabled();
  });

  // ── S8 版本门预检黄字（spec 2026-11-13 §8.5）：单 agent 指定节点 × 目标
  //    <1.11/未知 → 旧语义完成提示；黄字不拦提交 ──

  it('HITL-1. 指定节点单 agent × 目标协议 1.10 → 黄字旧语义完成提示（含节点名与版本）', async () => {
    mockRoutingPrecheck.mockReset().mockResolvedValue(
      precheckFixture({
        nodeCaps: [
          { nodeId: 'node-a', name: 'office-mac', protoVer: '1.10.0' },
          { nodeId: 'node-b', name: 'lab-node', protoVer: '1.11.0' },
        ],
      }),
    );
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '指定节点' }));
    fireEvent.change(await screen.findByLabelText('目标成员'), { target: { value: 'node-a' } });
    expect(
      await screen.findByText(
        '目标节点 office-mac 协议 1.10.0 低于 1.11——任务将按旧语义完成（对方完成即验收，无两段式提交）',
      ),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/标题\*/), { target: { value: '旧链路外派' } });
    expect(screen.getByRole('button', { name: '创建任务' })).toBeEnabled(); // 黄字不拦提交
  });

  it('HITL-2. 指定节点单 agent × 目标协议 1.11 → 无黄字（两段式链路）', async () => {
    mockRoutingPrecheck.mockReset().mockResolvedValue(
      precheckFixture({
        nodeCaps: [
          { nodeId: 'node-a', name: 'office-mac', protoVer: '1.11.0' },
          { nodeId: 'node-b', name: 'lab-node', protoVer: '1.11.1' },
        ],
      }),
    );
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '指定节点' }));
    fireEvent.change(await screen.findByLabelText('目标成员'), { target: { value: 'node-a' } });
    // chip 不在（单 agent 分支）——等待目标选择落定后断言无黄字
    await waitFor(() =>
      expect((screen.getByLabelText('目标成员') as HTMLSelectElement).value).toBe('node-a'),
    );
    expect(screen.queryByText(/旧语义完成/)).not.toBeInTheDocument();
  });

  // ── S9（B3）「任一侧」检查：hub 版本可见面（hub.store hubProtoVer——弹窗内
  //    init 接线）≥/＜1.11 二分支 ──

  /** 在线 hub 状态夹具（hubProtoVer 注入——hub.store 快照直供） */
  function hubStatusWith(ver: string | null): HubStatus {
    return {
      configured: true, state: 'online', hubUrl: 'https://hub.example.com:8787',
      nodeName: '办公机', nodeId: 'node-self', lastError: null, lastErrorCode: null, hubProtoVer: ver,
    };
  }

  it('HITL-3. 目标 1.11 但 hub 1.10 → hub 侧黄字旧语义完成提示（任一侧门）', async () => {
    mockRoutingPrecheck.mockReset().mockResolvedValue(
      precheckFixture({
        nodeCaps: [
          { nodeId: 'node-a', name: 'office-mac', protoVer: '1.11.0' },
          { nodeId: 'node-b', name: 'lab-node', protoVer: '1.11.1' },
        ],
      }),
    );
    mockHubGetStatus.mockReset().mockResolvedValue(hubStatusWith('1.10.0'));
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '指定节点' }));
    fireEvent.change(await screen.findByLabelText('目标成员'), { target: { value: 'node-a' } });
    expect(
      await screen.findByText('hub 协议 1.10.0 低于 1.11——任务将按旧语义完成（对方完成即验收，无两段式提交）'),
    ).toBeInTheDocument();
    mockHubGetStatus.mockReset().mockResolvedValue(null);
  });

  it('HITL-4. hub 版本未知（未协商 null）→ 不提示（宁缺勿误——主进程派发门权威）', async () => {
    mockRoutingPrecheck.mockReset().mockResolvedValue(
      precheckFixture({
        nodeCaps: [{ nodeId: 'node-a', name: 'office-mac', protoVer: '1.11.0' }],
      }),
    );
    mockHubGetStatus.mockReset().mockResolvedValue(hubStatusWith(null));
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '指定节点' }));
    fireEvent.change(await screen.findByLabelText('目标成员'), { target: { value: 'node-a' } });
    await waitFor(() =>
      expect((screen.getByLabelText('目标成员') as HTMLSelectElement).value).toBe('node-a'),
    );
    expect(screen.queryByText(/旧语义完成/)).not.toBeInTheDocument();
    mockHubGetStatus.mockReset().mockResolvedValue(null);
  });
});

// ── 1.10.0 平行草稿分流（spec 2026-11-05 §5.1：peer 组执行位置草稿形态）────────

function peerPrecheckFixture(): RoutingPrecheckResult {
  return {
    mirrored: true,
    groups: [
      {
        groupId: 'g-peer',
        groupName: '产品三人组',
        mode: 'peer',
        onlineCount: 2,
        mirroredCount: 2,
        members: [
          { nodeId: 'node-a', name: 'office-mac', online: true, mirrored: true, bound: true, boundWorkspaceName: 'dev-ws' },
          { nodeId: 'node-b', name: 'lab-node', online: true, mirrored: true, bound: false },
        ],
      },
    ],
  };
}

describe('CreateTaskDialog — 平行草稿分流（1.10.0）', () => {
  beforeEach(() => {
    mockTaskCreate.mockReset().mockResolvedValue({ id: 'T-100' });
    mockListAssignments.mockReset().mockResolvedValue([]);
    mockTeamList.mockReset().mockResolvedValue([]);
    mockSessionList.mockReset().mockResolvedValue([]);
    mockTaskGroupList.mockReset().mockResolvedValue([]);
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: 'ws1',
      selectedGroupId: null,
    });
    mockRoutingPrecheck.mockReset().mockResolvedValue(peerPrecheckFixture());
    mockSubmitRoutedTask.mockReset().mockResolvedValue({ task: { id: 'T-rem' }, dispatched: true, nodeId: 'node-a' });
  });

  it('PD-1. peer 组指定节点：执行方式区退场 + 优先级下拉在场；提交带 draft/priority，无 permissionTier/teamId', async () => {
    render(
      <CreateTaskDialog open={true} onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '交接需求 PRD' } });
    fireEvent.click(await screen.findByRole('radio', { name: '指定节点' }));
    expect(screen.queryByRole('radiogroup', { name: '执行方式' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('优先级')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('优先级'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalled());
    const call = mockSubmitRoutedTask.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.draft).toBe(true);
    expect(call.priority).toBe(10);
    expect('permissionTier' in call).toBe(false);
    expect('teamId' in call).toBe(false);
    expect('dependsOn' in call).toBe(false);
  });

  it('PD-2. 优先级映射沿用现有换算：low=1 / 缺省 medium=5', async () => {
    render(
      <CreateTaskDialog open={true} onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '低优先草稿' } });
    fireEvent.click(await screen.findByRole('radio', { name: '指定节点' }));
    fireEvent.change(screen.getByLabelText('优先级'), { target: { value: 'low' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalled());
    expect((mockSubmitRoutedTask.mock.calls[0]?.[0] as Record<string, unknown>).priority).toBe(1);
  });

  it('PD-3. 全员未绑定 → 指定节点无合法目标，创建按钮禁用', async () => {
    const precheck = peerPrecheckFixture();
    precheck.groups[0]!.members = precheck.groups[0]!.members.map((m) => ({ ...m, bound: false, boundWorkspaceName: undefined }));
    mockRoutingPrecheck.mockResolvedValue(precheck);
    render(
      <CreateTaskDialog open={true} onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '无处可交' } });
    fireEvent.click(await screen.findByRole('radio', { name: '指定节点' }));
    expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled();
  });

  it('PD-4. 批量 peer：逐行提交 draft 载荷（整批统一优先级）', async () => {
    render(
      <CreateTaskDialog open={true} onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), { target: { value: '任务一\n任务二' } });
    fireEvent.click(await screen.findByRole('radio', { name: '指定节点' }));
    fireEvent.click(screen.getByRole('button', { name: '创建 2 个任务' }));
    await waitFor(() => expect(mockSubmitRoutedTask).toHaveBeenCalledTimes(2));
    for (const c of mockSubmitRoutedTask.mock.calls) {
      const call = c[0] as Record<string, unknown>;
      expect(call.draft).toBe(true);
      expect(call.priority).toBe(5);
      expect('permissionTier' in call).toBe(false);
    }
  });
});

// ═══ F4（2026-12-09 修复）：按钮不再被顶到折叠线下 ═══
// 新建任务弹窗三个状态的自然高度（904 / 1296 / 1408）都超过窗口上限，按钮行曾放在
// 可滚动的内容区末尾——连「不重复」都要滚约 65px 才看得到「创建任务」。修法：按钮行
// 移进 Dialog 的 footer（不随内容滚动），提交按钮用 form 属性关联表单。
// jsdom 量不了布局，这里锁结构与关联契约；真机量「不滚动即可见」。
describe('CreateTaskDialog 按钮行（F4：footer 常驻可见 + form 属性关联）', () => {
  beforeEach(() => {
    mockTaskCreate.mockReset().mockResolvedValue({ id: 'T-100' });
    mockListAssignments.mockReset().mockResolvedValue([]);
    mockTeamList.mockReset().mockResolvedValue([]);
    mockSessionList.mockReset().mockResolvedValue([]);
    mockTaskGroupList.mockReset().mockResolvedValue([]);
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: 'ws1',
      selectedGroupId: null,
    });
  });

  it('取消 / 创建任务都在 Dialog 的 footer 里，提交按钮经 form 属性关联表单', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    const cancel = screen.getByRole('button', { name: '取消' });
    const submit = screen.getByRole('button', { name: '创建任务' });
    const footer = cancel.closest('footer');
    expect(footer).not.toBeNull();
    expect(submit.closest('footer')).toBe(footer);
    // footer 是弹窗的直接子元素、在滚动内容区之外（内容区 = 表单的父级）
    expect(footer!.parentElement).toBe(screen.getByRole('dialog'));
    const form = screen.getByRole('dialog').querySelector('form')!;
    expect(form.parentElement!.contains(submit)).toBe(false);
    // 提交按钮经 form 属性关联到表单（按钮自身不在 form 里）
    expect(form.id).not.toBe('');
    expect(submit).toHaveAttribute('form', form.id);
    expect(form.contains(submit)).toBe(false);
    expect(cancel.closest('form')).toBeNull();
  });

  it('批量模式：动态文案「创建 N 个任务」不变，按钮仍在 footer 且关联同一表单', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    fireEvent.change(screen.getByLabelText(/批量任务书/), { target: { value: '行一\n行二' } });
    const submit = screen.getByRole('button', { name: '创建 2 个任务' });
    expect(submit.closest('footer')).not.toBeNull();
    expect(submit).toHaveAttribute('form', screen.getByRole('dialog').querySelector('form')!.id);
  });
});

// ═══ F4 修复环第 2 轮（2026-12-09 复审）：本机单任务创建失败没有任何反馈 ═══
// submitSingleLocal 没有 catch、handleSubmit 只有 try/finally——本机单任务创建失败就是
// 一个未处理的 rejection：批量全失败有错误条、部分失败与外派失败走 toast，唯独这条
// 路径界面什么都不显示。修法沿用 footer 的错误位（与 batchError 同形）。
describe('CreateTaskDialog 本机单任务提交失败（F4 修复环第 2 轮）', () => {
  beforeEach(() => {
    mockTaskCreate.mockReset();
    mockListAssignments.mockReset().mockResolvedValue([]);
    mockTeamList.mockReset().mockResolvedValue([]);
    mockSessionList.mockReset().mockResolvedValue([]);
    mockTaskGroupList.mockReset().mockResolvedValue([]);
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: 'ws1',
      selectedGroupId: null,
    });
  });

  it('create reject → 错误在 footer 里（常驻可见）、弹窗不关、按钮恢复可用', async () => {
    const onClose = vi.fn();
    const onCreated = vi.fn();
    mockTaskCreate.mockRejectedValue(new Error('工作空间目录不可写'));
    render(<CreateTaskDialog open onClose={onClose} onCreated={onCreated} workspaceId="ws1" />);
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '会失败的任务' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('工作空间目录不可写');
    // 与按钮同在一个 footer（常驻可见），不在滚动表单内
    expect(alert.closest('footer')).not.toBeNull();
    expect(screen.getByRole('dialog', { name: '新建任务' })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    // submitting 已复位：按钮恢复可用（可改后重试）
    expect(screen.getByRole('button', { name: '创建任务' })).toBeEnabled();
  });

  it('错误在切换模式时清除（切到批量再切回单任务 → 旧错误不露出）', async () => {
    mockTaskCreate.mockRejectedValue(new Error('工作空间目录不可写'));
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '会失败的任务' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('工作空间目录不可写');
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    fireEvent.click(screen.getByRole('radio', { name: '单任务' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

// D2（2026-12-09 真机验收修订）：滚动条槽只在本弹窗传入，Dialog 原子件不再全局携带
// （1000px 双栏壳右侧会多出 8px 槽）。任务看板 UI 优化（spec 2026-12-15 §4.6，Task 5）：
// 单任务双栏后滚动条槽随滚动容器迁移——内容区壳改 overflow-hidden（壳带槽 = 右侧多出
// 8px 空槽，正是 D2 当初要堵的形态），栏内滚动的只有左栏，槽落左栏容器。
describe('CreateTaskDialog 滚动条槽（D2：落在左栏滚动容器，不落在 Dialog 原子件与内容区壳）', () => {
  beforeEach(() => {
    mockListAssignments.mockReset().mockResolvedValue([]);
    mockTeamList.mockReset().mockResolvedValue([]);
    mockSessionList.mockReset().mockResolvedValue([]);
    mockTaskGroupList.mockReset().mockResolvedValue([]);
  });

  it('左栏容器（单任务双栏的滚动容器）带 [scrollbar-gutter:stable]；内容区壳不带', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    expect(screen.getByTestId('create-task-left-col')).toHaveClass('[scrollbar-gutter:stable]');
    // 内容区壳（表单的父级）自己不滚、也不带槽
    const body = screen.getByRole('dialog').querySelector('form')!.parentElement!;
    expect(body).not.toHaveClass('[scrollbar-gutter:stable]');
  });
});

// ═══ 任务看板 UI 优化（spec 2026-12-15 §4.1–§4.2 / §4.4）：单任务双栏 ═══
// 新建任务弹窗的单任务分支改 840px 双栏：左栏承载全部表单字段（栏内滚动），右栏 = 描述
// 撑满整高。jsdom 量不了布局——这里锁结构契约（壳类 / 两栏 testid / 字段落栏与 DOM 序 /
// 描述 textarea 是右栏的直属 flex 子项）；「定高 600 / 右栏整高 / 左栏可滚」由真 Chromium
// 测量坐实（证据 .superpowers/sdd/2026-12-15-task-board-ui/task-5-evidence/）。
// 字段状态机零改动：label / htmlFor / 提交链由既有用例守，本 describe 只加布局锁。
// 批量分支不在此射程内——见文末 describe「批量模式与 520 回落（spec §4.3 / R5）」。
describe('CreateTaskDialog 双栏布局（spec §4.1–§4.2 / §4.4）', () => {
  beforeEach(() => {
    mockTaskCreate.mockReset().mockResolvedValue({ id: 'T-100' });
    mockListAssignments.mockReset().mockResolvedValue([]);
    mockTeamList.mockReset().mockResolvedValue([]);
    mockSessionList.mockReset().mockResolvedValue([]);
    mockTaskGroupList.mockReset().mockResolvedValue([]);
    mockRoutingPrecheck.mockReset().mockResolvedValue(precheckFixture());
    mockSubmitRoutedTask.mockReset().mockResolvedValue({ task: { id: 'T-rem' }, dispatched: true, nodeId: 'node-a' });
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: 'ws1',
      selectedGroupId: null,
    });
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

  it('Dialog width=840，内容区定高 600 壳类', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.style.width).toBe('840px');
    const body = dialog.querySelector('form')!.parentElement!;
    expect(body).toHaveClass('h-[600px]', 'overflow-hidden', 'flex', 'flex-col', 'min-h-0');
    // 壳自己不滚（滚动下沉到左栏）：Dialog 默认的 overflow-auto 必须被覆盖掉
    expect(body).not.toHaveClass('overflow-auto');
    // Dialog 默认的 flex-1 必须被覆盖成 flex-initial（0 1 auto）——jsdom 量不了，锁类名契约：
    // 留 flex-1 则栅格的 h-full 无处解析（左栏不滚）；换 flex-none 则矮窗口下 footer 被顶出视口
    //（真 Chromium 实测，证据见 task-5-evidence/measure.json 的 variants 矩阵）
    expect(body).toHaveClass('flex-initial');
    expect(body).not.toHaveClass('flex-1');
  });

  it('左栏承载表单字段、右栏描述整高', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    const left = screen.getByTestId('create-task-left-col');
    const right = screen.getByTestId('create-task-desc-col');
    expect(within(left).getByLabelText('标题*')).toBeInTheDocument();
    expect(within(left).queryByLabelText(/描述/)).not.toBeInTheDocument();
    const desc = within(right).getByLabelText('描述 · 任务书全文，会原样发给执行 agent');
    expect(desc).toHaveClass('flex-1', 'min-h-0', 'resize-none', 'leading-relaxed');
    // 既有契约：label 的 htmlFor 指向 textarea（既有 getByLabelText(/描述/) 用例靠它）
    expect(desc).toHaveAttribute('id', 'create-task-desc');
    // 整高 = textarea 是右栏（flex 列容器）的直属子项，flex-1 才作用在栏内主轴上
    expect(right).toHaveClass('flex', 'flex-col', 'min-h-0');
    expect(desc.parentElement).toBe(right);
    // 右栏底部提示行（文案定值，spec §4.2）
    expect(right.lastElementChild).toHaveTextContent('支持长任务书直接粘贴；右栏随弹窗高度自适应。');
    // 两栏是栅格的直属子项，栅格 h-full 吃满定高壳（spec §4.1 栅格定值；真 Chromium：丢 h-full
    // 则栅格回落内容高、左栏不滚——task-5-evidence 反向对照 N4）；左栏自己滚（栏内滚动）
    const grid = screen.getByRole('dialog').querySelector('form')!;
    expect(grid).toHaveClass('grid', 'h-full', 'grid-cols-[minmax(0,1fr)_minmax(0,1fr)]', 'gap-5');
    expect(left.parentElement).toBe(grid);
    expect(right.parentElement).toBe(grid);
    expect(left).toHaveClass('flex', 'flex-col', 'gap-3', 'overflow-y-auto', 'pr-1');
  });

  it('左栏字段序：标题→委派目标类型→委派目标→分组→优先级→循环规则→计划开始→验收方式', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    const left = screen.getByTestId('create-task-left-col');
    // 「委派目标」随类型联动条件渲染：切到 agent 让它进场，才锁得到它在序里的位置
    fireEvent.change(screen.getByLabelText('委派目标类型'), { target: { value: 'agent' } });
    const anchors = [
      ['标题*', within(left).getByLabelText('标题*')],
      ['委派目标类型', within(left).getByLabelText('委派目标类型')],
      ['委派目标', within(left).getByLabelText('委派目标')],
      ['分组', within(left).getByLabelText('分组')],
      ['优先级', within(left).getByLabelText('优先级')],
      ['循环规则', within(left).getByRole('radiogroup', { name: '循环规则' })],
      ['计划开始', within(left).getByLabelText('计划开始')],
      ['验收方式', within(left).getByText('验收方式')],
    ] as const;
    expect(documentOrder(anchors)).toEqual(anchors.map(([name]) => name));
  });

  it('remote 场景：执行位置与执行方式进左栏（标题之后）', async () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />);
    const left = screen.getByTestId('create-task-left-col');
    // 等预检到货（执行位置三选齐）；本机路由：执行位置插在标题之后、委派目标类型之前（§4.4）
    await within(left).findByRole('radio', { name: '组内调度' });
    expect(
      documentOrder([
        ['标题*', within(left).getByLabelText('标题*')],
        ['执行位置', within(left).getByRole('radiogroup', { name: '执行位置' })],
        ['委派目标类型', within(left).getByLabelText('委派目标类型')],
      ]),
    ).toEqual(['标题*', '执行位置', '委派目标类型']);
    // 切组内调度：执行方式区进场、仍紧跟执行位置；左栏此时只有这三个字段
    fireEvent.click(within(left).getByRole('radio', { name: '组内调度' }));
    expect(
      documentOrder([
        ['标题*', within(left).getByLabelText('标题*')],
        ['执行位置', within(left).getByRole('radiogroup', { name: '执行位置' })],
        ['执行方式', within(left).getByRole('radiogroup', { name: '执行方式' })],
      ]),
    ).toEqual(['标题*', '执行位置', '执行方式']);
    expect(left.children).toHaveLength(3);
    // 委派目标三选在 remote 分支本就不渲染（现状语义不动）
    expect(within(left).queryByLabelText('委派目标类型')).not.toBeInTheDocument();
  });

  it('peer 草稿：左栏 = 标题→执行位置→优先级', async () => {
    mockRoutingPrecheck.mockResolvedValue(peerPrecheckFixture());
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />);
    const left = screen.getByTestId('create-task-left-col');
    fireEvent.click(await within(left).findByRole('radio', { name: '指定节点' }));
    expect(
      documentOrder([
        ['标题*', within(left).getByLabelText('标题*')],
        ['执行位置', within(left).getByRole('radiogroup', { name: '执行位置' })],
        ['优先级', within(left).getByLabelText('优先级')],
      ]),
    ).toEqual(['标题*', '执行位置', '优先级']);
    // 「=」：左栏恰好这三个字段；执行方式区在 peer 草稿退场（现状语义不动）
    expect(left.children).toHaveLength(3);
    expect(within(left).queryByRole('radiogroup', { name: '执行方式' })).not.toBeInTheDocument();
  });

  it('preset 预填：title 进左栏、description 进右栏', () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" preset={{ title: 'T1', description: 'desc' }} />,
    );
    const left = screen.getByTestId('create-task-left-col');
    const right = screen.getByTestId('create-task-desc-col');
    expect((within(left).getByLabelText('标题*') as HTMLInputElement).value).toBe('T1');
    expect(
      (within(right).getByLabelText('描述 · 任务书全文，会原样发给执行 agent') as HTMLTextAreaElement).value,
    ).toBe('desc');
  });
});

// ═══ 任务看板 UI 优化（spec 2026-12-15 §4.3 / R5）：批量模式双栏 + 无路由入口的 520 回落 ═══
// 批量分支套 Task 5 的同一双栏壳：左栏 = 执行位置（批量并发超限提示行随其之下）→ peer 优先级 / 执行方式区，
// 右栏 = 批量任务书整高。无路由入口（会话内入口不传 workspaceName → routingAvailable=false）切批量时左栏
// 渲染项为空——弹窗回落 width=520 + 内容区单列，批量任务书全宽整高。判定单源
// mode === 'batch' && !routingAvailable：Dialog 的 width 与表单的栅格 / 单列同吃这一个值（Review Focus #3，
// 回落 / 不回落两侧各有用例）。
// jsdom 量不了布局——这里锁结构契约（弹窗宽度 / 两栏 testid / 字段落栏 / textarea 整高类 / 表单容器类）；
// 「回落全宽整高 / 右栏整高 / 两形态不裁内容」由真 Chromium 测量坐实（1280×800：回落形态弹窗 520、
// 任务书 478×568 = 壳内容高 592 − label 20 − 间距 4；双栏两栏各 389、任务书 389×568，label→框同为 4px；
// 批量最高形态〔外派 + 团队协作 + 超并发提示行〕左栏内容 478 高——1280×800 不滚，更矮的窗口栏内滚动、
// 全部够得到）。
// 字段状态机零改动：提交链、按钮文案、批量错误位由既有用例守（T8 / T9 / P2-2 / X3 / PD 各 describe）。
describe('批量模式与 520 回落（spec §4.3 / R5）', () => {
  beforeEach(() => {
    mockTaskCreate.mockReset().mockResolvedValue({ id: 'T-100' });
    mockTaskCreateBatch.mockReset().mockResolvedValue({ results: [{ ok: true, task: { id: 'T-100' } }] });
    mockListAssignments.mockReset().mockResolvedValue([]);
    mockTeamList.mockReset().mockResolvedValue([]);
    mockSessionList.mockReset().mockResolvedValue([]);
    mockTaskGroupList.mockReset().mockResolvedValue([]);
    mockRoutingPrecheck.mockReset().mockResolvedValue(precheckFixture());
    mockSubmitRoutedTask.mockReset().mockResolvedValue({ task: { id: 'T-rem' }, dispatched: true, nodeId: 'node-a' });
    // 目标并发上限缺省口径（超限提示行的出现条件：外派路由 + 行数 > maxConcurrent）
    mockGetDelegationSettings.mockReset().mockResolvedValue({ acceptTasks: true, maxConcurrent: 2, hitlTimeoutMinutes: 15 });
    useGroupStore.setState({
      groups: [],
      loading: false,
      error: null,
      currentWorkspaceId: 'ws1',
      selectedGroupId: null,
    });
  });

  /** 节点序列是否按传入序先后出现（compareDocumentPosition 对 portal 进 body 的节点同样可用） */
  function inDocumentOrder(nodes: readonly Element[]): boolean {
    return nodes.every(
      (node, i) => i === 0 || Boolean(nodes[i - 1]!.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
  }

  it('批量 + 有路由：左栏 = 执行位置（+并发提示），右栏 = 批量任务书整高', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '批量' }));
    const left = screen.getByTestId('create-task-left-col');
    const right = screen.getByTestId('create-task-desc-col');
    // 左栏首个字段 = 执行位置 radio 组（等预检到货，三选齐）；左栏复用单任务左栏同款类名（栏内滚动 + 槽）
    const routingGroup = await within(left).findByRole('radiogroup', { name: '执行位置' });
    expect(left).toHaveClass('flex', 'min-h-0', 'flex-col', 'gap-3', 'overflow-y-auto', 'pr-1', '[scrollbar-gutter:stable]');
    // 切组内调度 + 3 行（超缺省目标并发上限 2）→ 超限提示行进场：落左栏、随执行位置之下
    fireEvent.click(within(left).getByRole('radio', { name: '组内调度' }));
    fireEvent.change(within(right).getByLabelText('批量任务书 · 每行一个任务'), {
      target: { value: '任务A\n任务B\n任务C' },
    });
    const hint = within(left).getByTestId('batch-concurrency-hint');
    expect(hint).toHaveTextContent('批量 3 行已超过目标并发上限（2）');
    // 外派执行方式区同在左栏、在提示行之后（左栏 = 执行位置 → 并发提示 → 执行方式）
    expect(
      inDocumentOrder([routingGroup, hint, within(left).getByRole('radiogroup', { name: '执行方式' })]),
    ).toBe(true);
    // 任务书不在左栏
    expect(within(left).queryByLabelText(/批量任务书/)).not.toBeInTheDocument();
    // 右栏 = label + 批量任务书：textarea 是右栏（flex 列容器）的直属子项，flex-1 吃满 label 之下的整高。
    // resize-none：框已吃满整高，Preflight 给 textarea 的纵向拉伸手柄拉不动它（flex 主轴不听 inline height，
    // 真 Chromium 实测），留着是个死控件——与单任务右栏的描述框同款。
    // label→框间距 4px 与单任务右栏同款（预览 .field 的 gap 是两个右栏的共同合同）：间距只由容器的 gap-1
    // 给，textarea 不带旧的 mt-1——否则叠加成 8px，切「单任务 ↔ 批量」时框顶边跳 4px
    const area = within(right).getByLabelText('批量任务书 · 每行一个任务');
    expect(area).toHaveClass('flex-1', 'min-h-0', 'resize-none');
    expect(area).not.toHaveClass('mt-1');
    expect(right).toHaveClass('flex', 'flex-col', 'min-h-0', 'gap-1');
    expect(area.parentElement).toBe(right);
    // 弹窗宽仍 840；两栏是栅格表单的直属子项（单任务同款栅格）
    const dialog = screen.getByRole('dialog');
    const form = dialog.querySelector('form')!;
    expect(dialog.style.width).toBe('840px');
    expect(form).toHaveClass('grid', 'h-full', 'grid-cols-[minmax(0,1fr)_minmax(0,1fr)]', 'gap-5');
    expect(left.parentElement).toBe(form);
    expect(right.parentElement).toBe(form);
  });

  // Review Focus #3：回落一侧
  it('批量 + 无路由（会话内入口）：回落 width=520 单列，任务书全宽整高', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.style.width).toBe('520px');
    expect(screen.queryByTestId('create-task-left-col')).toBeNull();
    expect(screen.queryByTestId('create-task-desc-col')).toBeNull();
    // 单列回落：表单不再是栅格，改作吃满定高壳的 flex 列（flex-1）——任务书才撑得起整高；
    // label→框 4px 同上，这里由表单自己的 gap-1 给
    const form = dialog.querySelector('form')!;
    expect(form).toHaveClass('flex', 'flex-col', 'flex-1', 'min-h-0', 'gap-1');
    expect(form).not.toHaveClass('grid');
    const area = screen.getByLabelText('批量任务书 · 每行一个任务');
    expect(area).toHaveClass('flex-1', 'min-h-0');
    expect(area).not.toHaveClass('mt-1');
    // 全宽 = label 与 textarea 是表单的直属子项，中间没有栏容器
    expect(area.parentElement).toBe(form);
  });

  it('切回单任务恢复 840 双栏', () => {
    render(<CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" />);
    fireEvent.click(screen.getByRole('radio', { name: '批量' }));
    expect(screen.getByRole('dialog').style.width).toBe('520px');
    // 同一 render 内切回单任务：宽度回 840、两栏回归、批量任务书退场
    fireEvent.click(screen.getByRole('radio', { name: '单任务' }));
    expect(screen.getByRole('dialog').style.width).toBe('840px');
    expect(screen.getByTestId('create-task-left-col')).toBeInTheDocument();
    expect(screen.getByTestId('create-task-desc-col')).toBeInTheDocument();
    expect(screen.queryByLabelText(/批量任务书/)).not.toBeInTheDocument();
  });

  // Review Focus #3：不回落一侧——回落只看 routingAvailable，不看路由选项
  it('批量 + 有路由但选本机执行：不回落（左栏有执行位置）', async () => {
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '批量' }));
    const left = screen.getByTestId('create-task-left-col');
    // 路由保持缺省本机（remoteRouting=false）；等预检到货（组内调度可选）再断言宽度
    await within(left).findByRole('radio', { name: '组内调度' });
    expect(within(left).getByRole('radio', { name: '本机执行' })).toBeInTheDocument();
    expect(screen.getByRole('dialog').style.width).toBe('840px');
    expect(screen.getByTestId('create-task-desc-col')).toBeInTheDocument();
  });

  it('批量 + peer 草稿：左栏 = 执行位置→优先级（整批草稿统一），执行方式区退场', async () => {
    mockRoutingPrecheck.mockResolvedValue(peerPrecheckFixture());
    render(
      <CreateTaskDialog open onClose={() => {}} onCreated={() => {}} workspaceId="ws1" workspaceName="dev-ws" />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: '批量' }));
    const left = screen.getByTestId('create-task-left-col');
    fireEvent.click(await within(left).findByRole('radio', { name: '指定节点' }));
    expect(
      inDocumentOrder([
        within(left).getByRole('radiogroup', { name: '执行位置' }),
        within(left).getByLabelText('优先级（整批草稿统一）'),
      ]),
    ).toBe(true);
    // peer 草稿退场语义不变：批量分支没有执行方式区（接收方自行安排）
    expect(within(left).queryByRole('radiogroup', { name: '执行方式' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: '执行方式' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog').style.width).toBe('840px');
  });
});
