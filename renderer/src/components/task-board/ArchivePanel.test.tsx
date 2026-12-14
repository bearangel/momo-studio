// renderer/src/components/task-board/ArchivePanel.test.tsx
//
// 归档面板测试（看板重构 Task 14）：
//   - 数据契约：open 时 task.list({archived:'only', orderBy, limit}) +
//     taskGroup.list(ws, {archived:'all'}) 并行拉取（组名 map）
//   - 渲染：归档行（#短ID·标题 / 组名 / 状态徽标 / 归档时间）+ 空态
//   - 单条恢复：调 task.store.unarchive（真实 store → ipc.task.unarchive）后行消失
//   - 批量恢复：勾选 n → 按列表序逐条 unarchive
//   - 恢复整组：select 选归档组 → 一次 taskGroup.unarchive（组+任务一体恢复）
//     后重拉面板数据并刷新看板任务；失败 toast 行保留
//   - 过滤：搜索框（标题）+ 组 select + 状态 select
//
// mock 边界（momo-test-rules #5）：仅 mock window.api（IPC 边界），task.store 用
// 真实实现——恢复动作链（unarchive → 本地 tasks 追加）在测试里真实走通。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { ArchivePanel } from './ArchivePanel';
import { Toast } from '../ui/Toast';
import { useTaskStore } from '../../stores/task.store';
import { useGroupStore } from '../../stores/group.store';
import type { GroupRow, TaskRow } from '../../ipc/types';

/** 渲染面板 + Toast（M3.4 D1 起 toast 由 App 壳全局挂载，测试内模拟该挂载点） */
function renderPanel(): void {
  render(
    <>
      <ArchivePanel open onClose={() => undefined} workspaceId="ws-1" />
      <Toast />
    </>,
  );
}

/** 归档时间基準（固定值保证断言稳定） */
const T0 = 1_760_000_000_000;

function mkTask(partial: Partial<TaskRow> & Pick<TaskRow, 'id' | 'title' | 'status'>): TaskRow {
  return {
    workspaceId: 'ws-1',
    description: '',
    sourceSessionId: null,
    sourceMessageId: null,
    creatorUserId: 'user-1',
    executionSessionId: null,
    assigneeAgentId: null,
    targetTeamId: null,
    targetSessionId: null,
    recurrenceParentId: null,
    priority: 5,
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
    createdAt: T0,
    updatedAt: T0,
    startedAt: null,
    completedAt: null,
    currentRunId: null,
    submittedAt: null,
    acceptedAt: null,
    delegationRole: null,
    autoAccept: false,
    groupId: null,
    pinnedAt: null,
    archivedAt: T0,
    routing: { mode: 'local' },
    delegationId: null, origin: 'user', parentTaskId: null,
    recurrenceChainRoot: null,
    ...partial,
  };
}

function mkGroup(partial: Partial<GroupRow> & Pick<GroupRow, 'id' | 'name'>): GroupRow {
  return {
    workspaceId: 'ws-1',
    color: null,
    position: 1024,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  };
}

// 归档任务 fixture：G1(已归档组) 两条 + 无组一条 + 一条派发链（P3-M4：不进归档面）
const T_IN_G1_A = mkTask({ id: 'T-0001aa', title: '归档任务甲', status: 'completed', groupId: 'g-1' });
const T_IN_G1_B = mkTask({ id: 'T-0002bb', title: '归档任务乙', status: 'cancelled', groupId: 'g-1' });
const T_NO_GROUP = mkTask({ id: 'T-0003cc', title: '归档任务丙', status: 'failed', archivedAt: T0 + 1000 });
const T_DISPATCH = mkTask({
  id: 'T-0004dd',
  title: '归档派发链',
  status: 'completed',
  archivedAt: T0 + 2000,
  origin: 'dispatch',
});

/**
 * 服务端语义仿真（P3-M4）：archived:'only' 回归档行、否则回活跃行；带 origin 时只回该来源的行。
 * 不带 origin 时**连派发行一并回**——于是「有没有来源过滤」在结果上区分得开（此前 mock 不看
 * origin，过滤前后同结果，参数级断言锁不住行为）。
 */
function listByOrigin(getArchived: () => TaskRow[], getActive: () => TaskRow[] = () => []) {
  return async (opts?: {
    archived?: 'exclude' | 'only' | 'all';
    origin?: string[];
  }): Promise<TaskRow[]> => {
    const rows = opts?.archived === 'only' ? getArchived() : getActive();
    const want = opts?.origin;
    return want === undefined ? rows : rows.filter((t) => want.includes(t.origin));
  };
}

const GROUPS_ALL: GroupRow[] = [
  mkGroup({ id: 'g-1', name: '已归档组', position: 2048, archivedAt: T0 }),
  mkGroup({ id: 'g-2', name: '活跃组', position: 1024 }),
];

const mockApi = {
  task: {
    list: vi.fn(),
    unarchive: vi.fn(),
    listRecurrenceGroups: vi.fn(),
  },
  taskGroup: {
    list: vi.fn(),
    unarchive: vi.fn(),
  },
};

/** 归档行定位：按标题正则找行容器（checkbox 与恢复按钮同行） */
function rowOf(title: string): HTMLElement {
  const el = screen.getByText(new RegExp(title));
  return el.closest('tr, [data-archive-row]') as HTMLElement;
}

describe('ArchivePanel', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    mockApi.task.list.mockReset().mockImplementation(
      listByOrigin(() => [T_IN_G1_A, T_IN_G1_B, T_NO_GROUP, T_DISPATCH]),
    );
    mockApi.taskGroup.list.mockReset().mockResolvedValue(GROUPS_ALL);
    mockApi.task.listRecurrenceGroups.mockReset().mockResolvedValue([]);
    mockApi.taskGroup.unarchive
      .mockReset()
      .mockResolvedValue(mkGroup({ ...GROUPS_ALL[0]!, archivedAt: null }));
    mockApi.task.unarchive.mockReset().mockImplementation(async (id: string) =>
      mkTask({ ...T_IN_G1_A, id, archivedAt: null }),
    );
    useTaskStore.setState({ tasks: [], selectedTaskId: null, loading: false, error: null });
    useGroupStore.setState({ groups: [], loading: false, error: null, currentWorkspaceId: null });
  });

  it('open 时按契约拉取归档任务 + 全量组，渲染归档行（短ID·标题/组名/状态徽标/归档时间）', async () => {
    renderPanel();

    await waitFor(() => {
      expect(mockApi.task.list).toHaveBeenCalledWith({
        workspaceId: 'ws-1',
        archived: 'only',
        orderBy: 'created_at_desc',
        limit: 500,
        origin: ['user', 'peer_draft'],
      });
    });
    expect(mockApi.taskGroup.list).toHaveBeenCalledWith('ws-1', { archived: 'all' });

    // 派发链不在归档面（P3-M4：查询带来源过滤；mock 在来源缺省时会回派发行）
    expect(screen.queryByText(/归档派发链/)).toBeNull();
    expect(screen.getByText(/归档任务甲/)).toBeInTheDocument();
    expect(screen.getByText('#T-0001 · 归档任务甲')).toBeInTheDocument();
    // 组名列：g-1 → 已归档组；无组行 → 未分组（过滤下拉 option 与行内单元格同名，按多数断言）
    expect(screen.getAllByText('已归档组').length).toBeGreaterThan(0);
    expect(screen.getAllByText('未分组').length).toBeGreaterThan(0);
    // 状态徽标（task-status.ts 词表；下拉 option 同名，按行 scope 断言）
    expect(within(rowOf('归档任务甲')).getByText('已完成')).toBeInTheDocument();
    expect(within(rowOf('归档任务乙')).getByText('已取消')).toBeInTheDocument();
    expect(within(rowOf('归档任务丙')).getByText('失败')).toBeInTheDocument();
    // 归档时间（与实现同格式断言，锁「有时间列」）
    expect(screen.getAllByText(new Date(T0).toLocaleString()).length).toBeGreaterThan(0);
  });

  it('空数据渲染空态文案', async () => {
    mockApi.task.list.mockResolvedValue([]);
    renderPanel();
    expect(await screen.findByText('暂无归档任务')).toBeInTheDocument();
  });

  it('单条恢复：调 ipc.task.unarchive → 行消失、其余保留、store.tasks 追加恢复行', async () => {
    renderPanel();
    await screen.findByText(/归档任务甲/);

    fireEvent.click(within(rowOf('归档任务甲')).getByRole('button', { name: '恢复' }));

    await waitFor(() => {
      expect(mockApi.task.unarchive).toHaveBeenCalledWith('T-0001aa');
    });
    await waitFor(() => {
      expect(screen.queryByText(/归档任务甲/)).not.toBeInTheDocument();
    });
    expect(screen.getByText(/归档任务乙/)).toBeInTheDocument();
    // 真实 store 语义：恢复行回到看板任务列表
    expect(useTaskStore.getState().tasks.some((t) => t.id === 'T-0001aa')).toBe(true);
  });

  it('勾选两条 → 批量恢复按列表序逐条 unarchive，已选计数归零', async () => {
    renderPanel();
    await screen.findByText(/归档任务甲/);

    fireEvent.click(within(rowOf('归档任务甲')).getByRole('checkbox'));
    fireEvent.click(within(rowOf('归档任务丙')).getByRole('checkbox'));
    expect(screen.getByText(/已选 2/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '批量恢复' }));

    await waitFor(() => {
      expect(mockApi.task.unarchive).toHaveBeenCalledTimes(2);
    });
    // 按列表序（created_at_desc 输入序）：甲 → 丙
    expect(mockApi.task.unarchive.mock.calls.map((c) => c[0])).toEqual(['T-0001aa', 'T-0003cc']);
    await waitFor(() => {
      expect(screen.queryByText(/归档任务甲/)).not.toBeInTheDocument();
      expect(screen.queryByText(/归档任务丙/)).not.toBeInTheDocument();
    });
    expect(screen.getByText(/已选 0/)).toBeInTheDocument();
  });

  it('恢复整组 select：选已归档组 → 一次 taskGroup.unarchive（组+任务一体），面板重拉且看板任务刷新', async () => {
    // task.list 按参数分派：archived:'only' → 面板归档行；无 archived → task.store.load 全量
    let archivedRows: TaskRow[] = [T_IN_G1_A, T_IN_G1_B, T_NO_GROUP, T_DISPATCH];
    let activeRows: TaskRow[] = [];
    // 服务端语义仿真（P3-M4）：带来源过滤只回非派发行、不带则连派发行一并回
    mockApi.task.list.mockReset().mockImplementation(listByOrigin(() => archivedRows, () => activeRows));
    // 服务端语义仿真：unarchive 落库后，两类 list 查询自然返回恢复后的数据
    mockApi.taskGroup.unarchive.mockReset().mockImplementation(async (gid: string) => {
      if (gid !== 'g-1') throw new Error('未知组');
      archivedRows = [T_NO_GROUP, T_DISPATCH];
      activeRows = [{ ...T_IN_G1_A, archivedAt: null }, { ...T_IN_G1_B, archivedAt: null }];
      return mkGroup({ ...GROUPS_ALL[0]!, archivedAt: null });
    });
    renderPanel();
    await screen.findByText(/归档任务甲/);

    fireEvent.change(screen.getByLabelText('恢复整组'), { target: { value: 'g-1' } });

    await waitFor(() => {
      expect(mockApi.taskGroup.unarchive).toHaveBeenCalledTimes(1);
    });
    expect(mockApi.taskGroup.unarchive).toHaveBeenCalledWith('g-1');
    // 语义修订回归锁：不再逐条 task.unarchive
    expect(mockApi.task.unarchive).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByText(/归档任务甲/)).not.toBeInTheDocument();
      expect(screen.queryByText(/归档任务乙/)).not.toBeInTheDocument();
    });
    expect(screen.getByText(/归档任务丙/)).toBeInTheDocument();
    // 恢复后的归档重拉同样带来源过滤（P3-M4：派发行留在归档里但界面不显示）
    expect(screen.queryByText(/归档派发链/)).toBeNull();
    expect(mockApi.task.list).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      archived: 'only',
      orderBy: 'created_at_desc',
      limit: 500,
      origin: ['user', 'peer_draft'],
    });
    // 看板任务即时刷新（task.store.load 走无 archived 参数的分派）。合并序由 load 定
    // （createdAt 降序、同刻按 id 降序）——本用例锁的是恢复后的任务集合，不比顺序
    await waitFor(() => {
      expect(useTaskStore.getState().tasks.map((t) => t.id).sort()).toEqual(['T-0001aa', 'T-0002bb']);
    });
  });

  it('恢复整组失败：toast 提示且行保留（错误路径）', async () => {
    mockApi.taskGroup.unarchive.mockRejectedValue(new Error('组不存在'));
    renderPanel();
    await screen.findByText(/归档任务甲/);

    fireEvent.change(screen.getByLabelText('恢复整组'), { target: { value: 'g-1' } });

    await waitFor(() => {
      expect(screen.getByRole('status')).toBeInTheDocument();
    });
    expect(screen.getByText(/恢复整组失败/)).toBeInTheDocument();
    expect(screen.getByText(/归档任务甲/)).toBeInTheDocument();
    expect(screen.getByText(/归档任务乙/)).toBeInTheDocument();
  });

  it('恢复整组候选只列「还有归档任务的已归档组」', async () => {
    renderPanel();
    await screen.findByText(/归档任务甲/);

    const select = screen.getByLabelText('恢复整组') as HTMLSelectElement;
    const options = Array.from(select.options).map((o) => o.value);
    expect(options).toEqual(['', 'g-1']); // 占位 + 仅 g-1（活跃组 g-2 不入候选）
  });

  it('过滤：搜索框命中标题、组 select、状态 select 三维 AND 叠加', async () => {
    renderPanel();
    await screen.findByText(/归档任务甲/);

    // 搜索：只留「乙」
    fireEvent.change(screen.getByLabelText('搜索归档任务'), { target: { value: '乙' } });
    expect(screen.getByText(/归档任务乙/)).toBeInTheDocument();
    expect(screen.queryByText(/归档任务甲/)).not.toBeInTheDocument();
    // 清空搜索 → 组过滤 g-1 只留甲乙
    fireEvent.change(screen.getByLabelText('搜索归档任务'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('按组过滤'), { target: { value: 'g-1' } });
    expect(screen.queryByText(/归档任务丙/)).not.toBeInTheDocument();
    // 叠加状态过滤 failed → 空（g-1 内无 failed）
    fireEvent.change(screen.getByLabelText('按状态过滤'), { target: { value: 'failed' } });
    expect(screen.queryByText(/归档任务甲/)).not.toBeInTheDocument();
    expect(screen.queryByText(/归档任务乙/)).not.toBeInTheDocument();
  });

  it('单条恢复失败：toast 提示且行保留', async () => {
    mockApi.task.unarchive.mockRejectedValue(new Error('任务不存在'));
    renderPanel();
    await screen.findByText(/归档任务甲/);

    fireEvent.click(within(rowOf('归档任务甲')).getByRole('button', { name: '恢复' }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toBeInTheDocument();
    });
    expect(screen.getByText(/恢复失败/)).toBeInTheDocument();
    expect(screen.getByText(/归档任务甲/)).toBeInTheDocument();
  });

  it('归档单任务支持标题跳词、无序多词与 ID 模糊匹配，并保持组/状态过滤交集', async () => {
    const tOrder = mkTask({
      id: 'T-0012ab',
      title: '采购订单列表页开发',
      status: 'completed',
      groupId: 'g-1',
    });
    const tOther = mkTask({
      id: 'T-0099zz',
      title: '监控告警巡检',
      status: 'failed',
      groupId: 'g-1',
    });
    mockApi.task.list.mockImplementation(listByOrigin(() => [tOrder, tOther]));
    renderPanel();
    await screen.findByText(/采购订单列表页开发/);

    const searchInput = screen.getByLabelText('搜索归档任务');
    // 跳词
    fireEvent.change(searchInput, { target: { value: '订单开发' } });
    expect(screen.getByText(/采购订单列表页开发/)).toBeInTheDocument();
    expect(screen.queryByText(/监控告警巡检/)).not.toBeInTheDocument();

    // 无序多词
    fireEvent.change(searchInput, { target: { value: '开发 采购' } });
    expect(screen.getByText(/采购订单列表页开发/)).toBeInTheDocument();
    expect(screen.queryByText(/监控告警巡检/)).not.toBeInTheDocument();

    // ID 模糊（T-12 → T-0012ab）
    fireEvent.change(searchInput, { target: { value: 'T-12' } });
    expect(screen.getByText(/采购订单列表页开发/)).toBeInTheDocument();
    expect(screen.queryByText(/监控告警巡检/)).not.toBeInTheDocument();

    // 叠加状态过滤仍取交集（failed 排除 completed）
    fireEvent.change(screen.getByLabelText('按状态过滤'), { target: { value: 'failed' } });
    expect(screen.queryByText(/采购订单列表页开发/)).not.toBeInTheDocument();
  });
});


// ── 循环链聚合（2026-11-19 归档聚合）：循环实例不再平铺堆积，聚合一行可展开 ──
describe('ArchivePanel 循环链聚合', () => {
  const DAILY_ROOT = mkTask({ id: 'T-1000aa', title: '日报', status: 'completed', recurrenceRule: 'daily@09:00', completedAt: T0, archivedAt: T0 });
  const DAILY_MID = mkTask({
    id: 'T-1001bb', title: '日报', status: 'completed',
    recurrenceParentId: 'T-1000aa', recurrenceChainRoot: 'T-1000aa',
    completedAt: T0 + 86_400_000, archivedAt: T0 + 86_400_000,
  });
  const DAILY_LAST = mkTask({
    id: 'T-1002cc', title: '日报', status: 'completed',
    recurrenceParentId: 'T-1001bb', recurrenceChainRoot: 'T-1000aa',
    completedAt: T0 + 2 * 86_400_000, archivedAt: T0 + 2 * 86_400_000,
  });
  const REC_GROUP = {
    chainRoot: 'T-1000aa',
    title: '日报',
    instanceCount: 3,
    latestCompletedAt: T0 + 2 * 86_400_000,
  };

  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    mockApi.task.list.mockReset().mockResolvedValue([DAILY_ROOT, DAILY_MID, DAILY_LAST, T_NO_GROUP]);
    mockApi.taskGroup.list.mockReset().mockResolvedValue(GROUPS_ALL);
    mockApi.task.listRecurrenceGroups.mockReset().mockResolvedValue([REC_GROUP]);
    mockApi.task.unarchive.mockReset().mockImplementation(async (id: string) =>
      mkTask({ ...DAILY_LAST, id, archivedAt: null }),
    );
    useTaskStore.setState({ tasks: [], selectedTaskId: null, loading: false, error: null });
    useGroupStore.setState({ groups: [], loading: false, error: null, currentWorkspaceId: null });
  });

  it('聚合一行（循环 N 次 + 最近完成）+ 平铺区只剩非循环归档行', async () => {
    renderPanel();

    const groupRow = await screen.findByText('日报');
    expect(groupRow).toBeInTheDocument();
    expect(screen.getByText('循环 3 次')).toBeInTheDocument();
    // 平铺区：三实例不单独成行（唯一「日报」文本在聚合行）；丙（非循环）平铺
    expect(screen.getByText(/归档任务丙/)).toBeInTheDocument();
    expect(screen.queryAllByText('日报')).toHaveLength(1);
    // 默认收起：实例行不可见
    expect(screen.queryByText(/#T-1002cc/)).not.toBeInTheDocument();
  });

  it('展开 → 实例行按归档时间倒序出现（勾选/恢复复用平铺交互面）；恢复后聚合次数重拉收敛', async () => {
    renderPanel();
    await screen.findByText('循环 3 次');

    fireEvent.click(screen.getByRole('button', { name: '展开 日报' }));
    // #短id 在行内拆为多个 text node（'#' 静态 + id 表达式）——按行容器 textContent 定位
    const memberRows = await waitFor(() => {
      const rows = [...document.querySelectorAll('[data-archive-row]')].filter((r) =>
        r.textContent?.includes('T-100'),
      );
      expect(rows).toHaveLength(3); // 三实例行（丙 T-0003cc 为平铺非循环行不在此列）
      return rows;
    });
    // 归档时间倒序：最新实例在前
    expect(memberRows[0]!.textContent).toContain('T-1002');
    expect(memberRows[2]!.textContent).toContain('T-1000');

    // 恢复最新实例：行消失 + 聚合重拉（次数 3 → 2）
    mockApi.task.listRecurrenceGroups.mockResolvedValue([{ ...REC_GROUP, instanceCount: 2 }]);
    const restoreBtn = within(memberRows[0] as HTMLElement).getByRole('button', { name: '恢复' });
    fireEvent.click(restoreBtn);
    await waitFor(() => {
      expect(mockApi.task.listRecurrenceGroups).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.getByText('循环 2 次')).toBeInTheDocument();
    });
  });

  it('搜索命中聚合标题；搜索词不匹配时聚合行隐藏', async () => {
    renderPanel();
    await screen.findByText('循环 3 次');

    fireEvent.change(screen.getByLabelText('搜索归档任务'), { target: { value: '日报' } });
    expect(screen.getByText('循环 3 次')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('搜索归档任务'), { target: { value: '不存在的词' } });
    await waitFor(() => {
      expect(screen.queryByText('循环 3 次')).not.toBeInTheDocument();
    });
  });

  it('循环链聚合组支持标题跳词、无序多词与 chainRoot 模糊匹配', async () => {
    const chainRoot = 'T-0900aa';
    const rootTask = mkTask({
      id: chainRoot,
      title: '每周项目进度汇总',
      status: 'completed',
      recurrenceRule: 'cron:0 9 * * 1',
      completedAt: T0,
      archivedAt: T0,
    });
    mockApi.task.list.mockReset().mockResolvedValue([rootTask, T_NO_GROUP]);
    mockApi.task.listRecurrenceGroups.mockReset().mockResolvedValue([
      { chainRoot, title: '每周项目进度汇总', instanceCount: 2, latestCompletedAt: T0 },
    ]);
    renderPanel();
    await screen.findByText('每周项目进度汇总');

    const searchInput = screen.getByLabelText('搜索归档任务');
    // 标题跳词
    fireEvent.change(searchInput, { target: { value: '周报' } });
    expect(screen.queryByText('每周项目进度汇总')).not.toBeInTheDocument();
    fireEvent.change(searchInput, { target: { value: '每周汇总' } });
    expect(screen.getByText('每周项目进度汇总')).toBeInTheDocument();

    // 标题无序多词
    fireEvent.change(searchInput, { target: { value: '汇总 项目' } });
    expect(screen.getByText('每周项目进度汇总')).toBeInTheDocument();

    // chainRoot 模糊（T-90 → T-0900aa）
    fireEvent.change(searchInput, { target: { value: 'T-90' } });
    expect(screen.getByText('每周项目进度汇总')).toBeInTheDocument();
  });
});
