// renderer/src/stores/task.store.test.ts
//
// task.store 用例：
//   - selectedTaskId（P2 Task 3）：选中态从 TaskBoardView 本地 state
//     提升到 store——侧边栏（TaskSidebarPanel）写、主区（TaskBoardView）读
//   - load（v2.3 P0 修复）：全生命周期拉取——不按状态过滤 + orderBy created_at
//     + limit 500 截断终态历史（「启动即消失」bug 家族的数据层根因：
//     旧 load 只拉 draft/pending/assigned，in_progress/paused 任务进不了看板）
//   - move/archive/unarchive（看板重构 Task 10）：乐观更新 + 行级回滚 +
//     pendingMoveCount/dragging 轮询守卫（Review Focus ④）
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useTaskStore, subscribeTaskRunChangedRefresh, selectBoardTasks } from './task.store';
import { boardOrigins } from '../lib/board';
import type { TaskOrigin, TaskRow } from '../ipc/types';

const mockApi = {
  task: {
    list: vi.fn().mockResolvedValue([]),
    move: vi.fn(),
    setPinned: vi.fn(),
    archive: vi.fn(),
    unarchive: vi.fn(),
    createBatch: vi.fn(),
    // 终审 C1：ensureTaskById 单查 + runChanged 订阅面
    get: vi.fn(),
    onTaskRunChanged: vi.fn().mockReturnValue(() => {}),
  },
};

/** 构造完整 TaskRow fixture（momo-test-rules：断言生产消费的字段，不用占位符） */
function mkTask(partial: Partial<TaskRow> & Pick<TaskRow, 'id' | 'title' | 'status'>): TaskRow {
  return {
    workspaceId: 'ws1',
    description: '',
    sourceSessionId: null,
    sourceMessageId: null,
    creatorUserId: 'user-1',
    executionSessionId: null,
    assigneeAgentId: null,
    targetTeamId: null,
    targetSessionId: null,
    recurrenceParentId: null,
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
    ...partial,
  };
}

describe('task.store selectedTaskId（P2 Task 3）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    useTaskStore.setState({
      tasks: [],
      selectedTaskId: null,
      loading: false,
      error: null,
      currentWorkspaceId: null,
    });
    mockApi.task.list.mockClear().mockResolvedValue([]);
  });

  it('setSelectedTaskId 设置选中任务', () => {
    useTaskStore.getState().setSelectedTaskId('t-1');
    expect(useTaskStore.getState().selectedTaskId).toBe('t-1');
  });

  it('setSelectedTaskId(null) 清除选中', () => {
    useTaskStore.getState().setSelectedTaskId('t-1');
    useTaskStore.getState().setSelectedTaskId(null);
    expect(useTaskStore.getState().selectedTaskId).toBeNull();
  });

  it('reset 清空任务列表同时清除选中态', () => {
    useTaskStore.getState().setSelectedTaskId('t-1');
    useTaskStore.getState().reset();
    expect(useTaskStore.getState().selectedTaskId).toBeNull();
    expect(useTaskStore.getState().tasks).toEqual([]);
  });
});

/** 两查分流（P3：load = 看板查询 + 派发链查询）：origin 含 'dispatch' 的查询回派发夹具，其余回看板夹具 */
function listByOrigin(board: TaskRow[], dispatch: TaskRow[] = []) {
  return async (opts?: { origin?: string[] }): Promise<TaskRow[]> =>
    opts?.origin?.includes('dispatch') ? dispatch : board;
}

describe('task.store load（两查合并——派发链摘出任务看板 P3）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    useTaskStore.setState({
      tasks: [],
      selectedTaskId: null,
      loading: false,
      error: null,
      currentWorkspaceId: null,
    });
    mockApi.task.list.mockReset();
    mockApi.task.list.mockImplementation(listByOrigin([]));
  });

  it('看板查询恒带非派发全集、派发链查询单列（两查并行，各 limit 500）', async () => {
    await useTaskStore.getState().load('ws1');
    expect(mockApi.task.list).toHaveBeenCalledTimes(2);
    expect(mockApi.task.list).toHaveBeenCalledWith({
      workspaceId: 'ws1',
      orderBy: 'created_at_desc',
      limit: 500,
      origin: [...boardOrigins()],
    });
    expect(mockApi.task.list).toHaveBeenCalledWith({
      workspaceId: 'ws1',
      orderBy: 'created_at_desc',
      limit: 500,
      origin: ['dispatch'],
    });
  });

  it('合并后 tasks 仍含派发链（回归锁 4），按 createdAt 降序、同刻按 id 降序', async () => {
    mockApi.task.list.mockImplementation(
      listByOrigin(
        [
          mkTask({ id: 't-b1', title: 'b1', status: 'in_progress', createdAt: 300 }),
          mkTask({ id: 't-b2', title: 'b2', status: 'draft', createdAt: 100 }),
        ],
        [
          mkTask({ id: 't-d1', title: 'd1', status: 'in_progress', createdAt: 200, origin: 'dispatch' }),
          mkTask({ id: 't-d2', title: 'd2', status: 'in_progress', createdAt: 300, origin: 'dispatch' }),
        ],
      ),
    );
    await useTaskStore.getState().load('ws1');
    // t-d2 与 t-b1 同刻：'t-d2' > 't-b1'
    expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(['t-d2', 't-b1', 't-d1', 't-b2']);
    expect(useTaskStore.getState().loading).toBe(false);
    expect(useTaskStore.getState().error).toBeNull();
  });

  it('只看平行草稿：看板查询 origin: [peer_draft]，派发链查询不变，合并后仍含派发链（Review Focus 1）', async () => {
    mockApi.task.list.mockImplementation(
      listByOrigin(
        [mkTask({ id: 't-p', title: 'p', status: 'draft', origin: 'peer_draft' })],
        [mkTask({ id: 't-d', title: 'd', status: 'in_progress', origin: 'dispatch' })],
      ),
    );
    await useTaskStore.getState().load('ws1', { origin: ['peer_draft'] });
    expect(mockApi.task.list).toHaveBeenCalledWith({
      workspaceId: 'ws1',
      orderBy: 'created_at_desc',
      limit: 500,
      origin: ['peer_draft'],
    });
    expect(mockApi.task.list).toHaveBeenCalledWith({
      workspaceId: 'ws1',
      orderBy: 'created_at_desc',
      limit: 500,
      origin: ['dispatch'],
    });
    expect(useTaskStore.getState().tasks.map((t) => t.id).sort()).toEqual(['t-d', 't-p']);
  });

  it('传入全集的另一种顺序（TaskOriginFilter.toggle 是追加）→ 归一为 boardOrigins() 的顺序', async () => {
    await useTaskStore.getState().load('ws1', { origin: ['peer_draft', 'user'] });
    const boardCalls = mockApi.task.list.mock.calls.map((c) => c[0]).filter((o) => !o.origin?.includes('dispatch'));
    expect(boardCalls).toEqual([
      { workspaceId: 'ws1', orderBy: 'created_at_desc', limit: 500, origin: [...boardOrigins()] },
    ]);
  });

  it('看板查询的 origin 在任何入参下都不含 dispatch 且非空（含旧偏好里的 dispatch）', async () => {
    const inputs: Array<TaskOrigin[]> = [
      [],
      ['user'],
      ['peer_draft'],
      ['dispatch'],
      ['user', 'dispatch'],
      ['dispatch', 'peer_draft', 'user'],
      ['dispatch', 'dispatch'],
    ];
    for (const origin of inputs) {
      mockApi.task.list.mockClear();
      await useTaskStore.getState().load('ws1', { origin });
      const boardCalls = mockApi.task.list.mock.calls.map((c) => c[0]).filter((o) => !o.origin?.includes('dispatch'));
      expect(boardCalls, JSON.stringify(origin)).toHaveLength(1);
      expect(boardCalls[0]!.origin, JSON.stringify(origin)).not.toContain('dispatch');
      expect(boardCalls[0]!.origin!.length, JSON.stringify(origin)).toBeGreaterThan(0);
    }
    mockApi.task.list.mockClear();
    await useTaskStore.getState().load('ws1');
    expect(
      mockApi.task.list.mock.calls.map((c) => c[0]).filter((o) => !o.origin?.includes('dispatch'))[0]!.origin,
    ).toEqual([...boardOrigins()]);
  });

  it('任一查询失败：error 置位、tasks 不变（错误路径专项）', async () => {
    // store 已在 ws1（否则 load 的工作区切换重置会清掉保留行——那不是本用例要测的路径）
    useTaskStore.setState({
      currentWorkspaceId: 'ws1',
      tasks: [mkTask({ id: 'T-keep', title: '保留', status: 'draft' })],
    });
    mockApi.task.list.mockImplementation(async (opts?: { origin?: string[] }) => {
      if (opts?.origin?.includes('dispatch')) throw new Error('派发链查询 IPC 异常');
      return [];
    });
    await useTaskStore.getState().load('ws1');
    expect(useTaskStore.getState().error).toBe('派发链查询 IPC 异常');
    expect(useTaskStore.getState().loading).toBe(false);
    expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(['T-keep']);
  });

  it('load 失败 → error 记录且 loading 复位（两查都失败）', async () => {
    mockApi.task.list.mockRejectedValue(new Error('IPC 异常'));
    await useTaskStore.getState().load('ws1');
    expect(useTaskStore.getState().error).toBe('IPC 异常');
    expect(useTaskStore.getState().loading).toBe(false);
    expect(useTaskStore.getState().tasks).toEqual([]);
  });
});

describe('selectBoardTasks（看板派生选择器——派发链摘出任务看板 P3）', () => {
  it('任意数据下不含 origin = dispatch', () => {
    const user = mkTask({ id: 'u', title: 'u', status: 'draft' });
    const peer = mkTask({ id: 'p', title: 'p', status: 'draft', origin: 'peer_draft' });
    const chain = mkTask({ id: 'd', title: 'd', status: 'in_progress', origin: 'dispatch' });
    const stateWith = (tasks: TaskRow[]): Parameters<typeof selectBoardTasks>[0] => ({
      ...useTaskStore.getState(),
      tasks,
    });
    expect(selectBoardTasks(stateWith([user, chain, peer, chain])).map((t) => t.id)).toEqual(['u', 'p']);
    expect(selectBoardTasks(stateWith([]))).toEqual([]);
  });

  it('tasks 引用不变 → 同一结果引用；引用变了 → 新引用', () => {
    const tasks = [mkTask({ id: 'u', title: 'u', status: 'draft' })];
    const stateWith = (rows: TaskRow[]): Parameters<typeof selectBoardTasks>[0] => ({
      ...useTaskStore.getState(),
      tasks: rows,
    });
    const state = stateWith(tasks);
    expect(selectBoardTasks(state)).toBe(selectBoardTasks(state));
    const next = stateWith([...tasks]);
    expect(selectBoardTasks(next)).not.toBe(selectBoardTasks(state));
  });
});

// 看板 workspace 隔离回归锁（重启激活分歧缺陷4实例）：TaskBoardView 的 effect
// 已按 workspaceId prop 重 load（列表响应式 ✓），但 selectedTaskId 残留旧 ws——
// TaskDetailPanel 按 taskId 直查 ipc.task.get，旧 ws 任务详情会顶进新 ws 看板。
// store 侧按 currentWorkspaceId 判变重置（对齐 session.store 先例），
// 覆盖「切 ws 时看板未挂载 → 之后挂载 load(newWs)」的时序洞。
describe('task.store — workspace 切换重置（看板隔离回归锁）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    useTaskStore.setState({
      tasks: [],
      selectedTaskId: null,
      loading: false,
      error: null,
      currentWorkspaceId: null,
    });
    mockApi.task.list.mockClear().mockResolvedValue([]);
  });

  it('load 不同 workspace 时清空旧任务并重置 selectedTaskId', async () => {
    const ws1Rows = [mkTask({ id: 'T-1', title: 'ws1 任务', status: 'in_progress' })];
    mockApi.task.list.mockImplementation(listByOrigin(ws1Rows));
    await useTaskStore.getState().load('ws1');
    useTaskStore.getState().setSelectedTaskId('T-1');

    const ws2Rows = [mkTask({ id: 'T-9', title: 'ws2 任务', status: 'pending', workspaceId: 'ws2' })];
    mockApi.task.list.mockImplementation(listByOrigin(ws2Rows));
    await useTaskStore.getState().load('ws2');

    expect(useTaskStore.getState().selectedTaskId).toBeNull();
    expect(useTaskStore.getState().tasks).toEqual(ws2Rows);
  });

  it('load 同一 workspace 重复调用保留 selectedTaskId（刷新不清选中）', async () => {
    mockApi.task.list.mockImplementation(listByOrigin([mkTask({ id: 'T-1', title: '任务', status: 'draft' })]));
    await useTaskStore.getState().load('ws1');
    useTaskStore.getState().setSelectedTaskId('T-1');

    await useTaskStore.getState().load('ws1');

    expect(useTaskStore.getState().selectedTaskId).toBe('T-1');
  });
});

// ── 看板重构 Task 10：乐观 move / 回滚 / 轮询守卫（Review Focus ④）─────────────
//
// 核心语义四条：
//   1. move 乐观更新：本地先变（列代表状态 + groupId 同步），IPC 成功用返回行覆盖
//   2. move 失败：回滚目标行 + rethrow（上层 toast）；不踩踏并发在途的成功行
//   3. pendingMoveCount 守卫：move 在途时 load 直接返回（防 5s 轮询覆盖在途乐观态）
//   4. dragging 守卫：拖拽手持中 load 跳过（松手后恢复轮询生效）
// 另覆盖 archive 本地剔除 / unarchive 塞回（Task 10 增量动作）及各自错误路径。
describe('task.store pin（顶置乐观更新 + 回滚，迁移 050）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    useTaskStore.setState({
      tasks: [],
      selectedTaskId: null,
      loading: false,
      error: null,
      currentWorkspaceId: null,
      pendingMoveCount: 0,
      dragging: false,
    });
    mockApi.task.setPinned.mockReset();
  });

  it('pin 乐观更新：本地 pinnedAt 先置，IPC 成功后用权威行覆盖', async () => {
    const t = mkTask({ id: 'T-001', title: '任务', status: 'draft', pinnedAt: null });
    let resolvePin!: (v: TaskRow) => void;
    mockApi.task.setPinned.mockReturnValue(
      new Promise<TaskRow>((r) => {
        resolvePin = r;
      }),
    );
    useTaskStore.setState({ tasks: [t] });

    const p = useTaskStore.getState().pin('T-001', true);
    // 乐观阶段：pinnedAt 已非空（排序即时生效），未等 IPC
    expect(useTaskStore.getState().tasks[0]!.pinnedAt).not.toBeNull();
    resolvePin({ ...t, pinnedAt: 424242 });
    await p;
    expect(useTaskStore.getState().tasks[0]!.pinnedAt).toBe(424242);
    expect(mockApi.task.setPinned).toHaveBeenCalledWith('T-001', true);
  });

  it('unpin → pinnedAt 置空透传 false', async () => {
    const t = mkTask({ id: 'T-001', title: '任务', status: 'draft', pinnedAt: 999 });
    mockApi.task.setPinned.mockResolvedValue({ ...t, pinnedAt: null });
    useTaskStore.setState({ tasks: [t] });
    await useTaskStore.getState().pin('T-001', false);
    expect(useTaskStore.getState().tasks[0]!.pinnedAt).toBeNull();
  });

  it('pin 失败：回滚目标行 + rethrow（错误路径）', async () => {
    const t = mkTask({ id: 'T-001', title: '任务', status: 'draft', pinnedAt: null });
    const other = mkTask({ id: 'T-002', title: '任务二', status: 'draft', pinnedAt: 1 });
    mockApi.task.setPinned.mockRejectedValue(new Error('任务不存在'));
    useTaskStore.setState({ tasks: [t, other] });
    await expect(useTaskStore.getState().pin('T-001', true)).rejects.toThrow('任务不存在');
    // 行级回滚：T-001 恢复 null，T-002 不受影响
    expect(useTaskStore.getState().tasks[0]!.pinnedAt).toBeNull();
    expect(useTaskStore.getState().tasks[1]!.pinnedAt).toBe(1);
  });
});

describe('task.store move（乐观更新 + 回滚 + 轮询守卫，Task 10）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    useTaskStore.setState({
      tasks: [],
      selectedTaskId: null,
      loading: false,
      error: null,
      currentWorkspaceId: null,
      pendingMoveCount: 0,
      dragging: false,
    });
    mockApi.task.list.mockClear().mockResolvedValue([]);
    // move/archive/unarchive 每例自行配置返回值（mockReset 撤掉默认实现，
    // 忘配则测试响亮失败而非静默通过）
    mockApi.task.move.mockReset();
    mockApi.task.setPinned.mockReset();
    mockApi.task.archive.mockReset();
    mockApi.task.unarchive.mockReset();
  });

  it('move 乐观更新：本地先变（列代表状态 + groupId），IPC 成功后用返回行覆盖', async () => {
    const t = mkTask({ id: 'T-001', title: '任务', status: 'draft', groupId: null });
    let resolveMove!: (v: TaskRow) => void;
    mockApi.task.move.mockReturnValue(
      new Promise<TaskRow>((r) => {
        resolveMove = r;
      }),
    );
    useTaskStore.setState({ tasks: [t] });

    const p = useTaskStore.getState().move('T-001', { column: 'assigned', groupId: 'G-001' });

    // 乐观阶段：IPC 未返回，本地已是目标列代表状态 + 目标组
    expect(useTaskStore.getState().tasks[0]?.status).toBe('assigned');
    expect(useTaskStore.getState().tasks[0]?.groupId).toBe('G-001');
    expect(useTaskStore.getState().pendingMoveCount).toBe(1);
    expect(mockApi.task.move).toHaveBeenCalledWith('T-001', { column: 'assigned', groupId: 'G-001' });

    resolveMove({ ...t, status: 'assigned', groupId: 'G-001', updatedAt: 2000 });
    await p;

    // 权威行覆盖：服务端字段（updatedAt 等）生效，计数复位
    expect(useTaskStore.getState().tasks[0]?.updatedAt).toBe(2000);
    expect(useTaskStore.getState().pendingMoveCount).toBe(0);
  });

  it('move 到 backlog 列：乐观阶段保持原状态（仅换组/排序，无状态映射）', async () => {
    const t = mkTask({ id: 'T-002', title: '任务', status: 'draft', groupId: 'G-001' });
    let resolveMove!: (v: TaskRow) => void;
    mockApi.task.move.mockReturnValue(
      new Promise<TaskRow>((r) => {
        resolveMove = r;
      }),
    );
    useTaskStore.setState({ tasks: [t] });

    const p = useTaskStore.getState().move('T-002', { column: 'backlog', groupId: null });

    // backlog 不在乐观状态映射表内：状态不变，仅 groupId 乐观切换
    expect(useTaskStore.getState().tasks[0]?.status).toBe('draft');
    expect(useTaskStore.getState().tasks[0]?.groupId).toBeNull();

    resolveMove({ ...t, groupId: null, updatedAt: 2000 });
    await p;
    expect(useTaskStore.getState().tasks[0]?.status).toBe('draft');
  });

  it('move 失败：回滚目标行 + rethrow（Review Focus ④）', async () => {
    const t = mkTask({ id: 'T-003', title: '任务', status: 'draft', groupId: null });
    mockApi.task.move.mockRejectedValue(new Error('状态机不允许'));
    useTaskStore.setState({ tasks: [t] });

    await expect(
      useTaskStore.getState().move('T-003', { column: 'done', groupId: null }),
    ).rejects.toThrow('状态机不允许');

    // 乐观行回滚到快照（状态 + groupId），计数在 finally 复位
    expect(useTaskStore.getState().tasks[0]?.status).toBe('draft');
    expect(useTaskStore.getState().tasks[0]?.groupId).toBeNull();
    expect(useTaskStore.getState().pendingMoveCount).toBe(0);
  });

  it('move 失败回滚不踩踏并发在途的成功行（行级回滚，非整表快照）', async () => {
    const a = mkTask({ id: 'T-A', title: 'A', status: 'draft' });
    const b = mkTask({ id: 'T-B', title: 'B', status: 'draft' });
    useTaskStore.setState({ tasks: [a, b] });
    let resolveB!: (v: TaskRow) => void;
    let rejectA!: (e: Error) => void;
    mockApi.task.move.mockImplementation((id: string) =>
      id === 'T-A'
        ? new Promise<TaskRow>((_res, rej) => {
            rejectA = rej;
          })
        : new Promise<TaskRow>((res) => {
            resolveB = res;
          }),
    );

    const pa = useTaskStore.getState().move('T-A', { column: 'assigned', groupId: null });
    const pb = useTaskStore.getState().move('T-B', { column: 'active', groupId: null });
    // B 先成功落定，A 之后失败——A 的回滚不得把 B 拖回快照
    resolveB({ ...b, status: 'in_progress' });
    await pb;
    rejectA(new Error('A 不允许'));
    await expect(pa).rejects.toThrow('A 不允许');

    const rows = useTaskStore.getState().tasks;
    expect(rows.find((row) => row.id === 'T-A')?.status).toBe('draft');
    expect(rows.find((row) => row.id === 'T-B')?.status).toBe('in_progress');
    expect(useTaskStore.getState().pendingMoveCount).toBe(0);
  });

  it('move 在途时 load 不覆盖乐观态（pendingMoveCount 守卫）', async () => {
    const t = mkTask({ id: 'T-004', title: '任务', status: 'draft' });
    let resolveMove!: (v: TaskRow) => void;
    mockApi.task.move.mockReturnValue(
      new Promise<TaskRow>((r) => {
        resolveMove = r;
      }),
    );
    useTaskStore.setState({ tasks: [t], currentWorkspaceId: 'ws1' });

    const p = useTaskStore.getState().move('T-004', { column: 'assigned', groupId: null });
    mockApi.task.list.mockResolvedValue([]); // 轮询返回空列表（模拟服务端旧快照）

    await useTaskStore.getState().load('ws1');

    // 未被空列表覆盖，乐观态保持
    expect(useTaskStore.getState().tasks).toHaveLength(1);
    expect(useTaskStore.getState().tasks[0]?.status).toBe('assigned');

    resolveMove({ ...t, status: 'assigned' });
    await p;
    expect(useTaskStore.getState().pendingMoveCount).toBe(0);
  });

  it('dragging 时 load 跳过，松手后恢复（dragging 守卫）', async () => {
    const t = mkTask({ id: 'T-005', title: '任务', status: 'draft' });
    useTaskStore.setState({ tasks: [t], currentWorkspaceId: 'ws1' });

    useTaskStore.getState().setDragging(true);
    mockApi.task.list.mockResolvedValue([]);
    await useTaskStore.getState().load('ws1');
    expect(useTaskStore.getState().tasks).toHaveLength(1);

    useTaskStore.getState().setDragging(false);
    await useTaskStore.getState().load('ws1');
    expect(useTaskStore.getState().tasks).toHaveLength(0); // 松手后轮询恢复生效
  });

  it('archive 成功后本地 tasks 剔除该行', async () => {
    const a = mkTask({ id: 'T-A', title: 'A', status: 'completed' });
    const b = mkTask({ id: 'T-B', title: 'B', status: 'draft' });
    mockApi.task.archive.mockResolvedValue({ ...a, archivedAt: 9000 });
    useTaskStore.setState({ tasks: [a, b] });

    await useTaskStore.getState().archive('T-A');

    expect(mockApi.task.archive).toHaveBeenCalledWith('T-A');
    expect(useTaskStore.getState().tasks.map((row) => row.id)).toEqual(['T-B']);
  });

  it('archive 失败 rethrow 且本地不动（错误路径：非终态不可归档）', async () => {
    const a = mkTask({ id: 'T-A', title: 'A', status: 'in_progress' });
    useTaskStore.setState({ tasks: [a] });
    mockApi.task.archive.mockRejectedValue(new Error('非终态任务不可归档'));

    await expect(useTaskStore.getState().archive('T-A')).rejects.toThrow('非终态任务不可归档');
    expect(useTaskStore.getState().tasks.map((row) => row.id)).toEqual(['T-A']);
  });

  it('unarchive 成功后把返回行塞回 tasks', async () => {
    const restored = mkTask({ id: 'T-U', title: '复活', status: 'completed' });
    mockApi.task.unarchive.mockResolvedValue({ ...restored, archivedAt: null });
    useTaskStore.setState({ tasks: [] });

    await useTaskStore.getState().unarchive('T-U');

    expect(mockApi.task.unarchive).toHaveBeenCalledWith('T-U');
    expect(useTaskStore.getState().tasks).toHaveLength(1);
    expect(useTaskStore.getState().tasks[0]?.id).toBe('T-U');
    expect(useTaskStore.getState().tasks[0]?.archivedAt).toBeNull(); // 塞回的是解档后的返回行
  });

  it('unarchive 失败 rethrow 且本地不动（错误路径）', async () => {
    mockApi.task.unarchive.mockRejectedValue(new Error('任务不存在'));
    useTaskStore.setState({ tasks: [] });

    await expect(useTaskStore.getState().unarchive('T-X')).rejects.toThrow('任务不存在');
    expect(useTaskStore.getState().tasks).toHaveLength(0);
  });
});

// ── M3.3 批量创建：单 IPC task:createBatch，per-item union 语义（§2.2）────────
//   - 全成功：ok 行按批内顺序 append（含 blocked/blockedBy/parentTaskId 透传）
//   - 部分成功：仅 ok 行 append，失败项原样返回（调用方 per-line 展示）
//   - 整批 rejection：rethrow 且本地零改动
describe('task.store createBatch（M3.3 批量创建）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    useTaskStore.setState({
      tasks: [],
      selectedTaskId: null,
      loading: false,
      error: null,
      currentWorkspaceId: null,
      pendingMoveCount: 0,
      dragging: false,
    });
    mockApi.task.createBatch.mockReset();
  });

  it('全成功：单次 IPC 携带原序 items，ok 行按批内顺序 append 本地 tasks', async () => {
    const a = mkTask({ id: 'T-1', title: '甲', status: 'draft' });
    const b = mkTask({ id: 'T-2', title: '乙', status: 'draft', blockedBy: ['T-1'] });
    mockApi.task.createBatch.mockResolvedValue({ results: [{ ok: true, task: a }, { ok: true, task: b }] });

    const result = await useTaskStore.getState().createBatch([
      { workspaceId: 'ws1', title: '甲' },
      { workspaceId: 'ws1', title: '乙 :: T-1', dependsOn: ['T-1'] },
    ]);

    expect(mockApi.task.createBatch).toHaveBeenCalledTimes(1);
    expect(mockApi.task.createBatch).toHaveBeenCalledWith({
      items: [
        { workspaceId: 'ws1', title: '甲' },
        { workspaceId: 'ws1', title: '乙 :: T-1', dependsOn: ['T-1'] },
      ],
    });
    expect(result.results).toHaveLength(2);
    // append 保序 + M3.3 新字段整体透传（store 不裁剪行字段）
    expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(['T-1', 'T-2']);
    expect(useTaskStore.getState().tasks[1]!.blockedBy).toEqual(['T-1']);
  });

  it('部分成功：仅 ok 行 append，失败项（ok:false + index/error）原样返回', async () => {
    const a = mkTask({ id: 'T-1', title: '甲', status: 'draft' });
    mockApi.task.createBatch.mockResolvedValue({
      results: [
        { ok: true, task: a },
        { ok: false, index: 1, error: '依赖任务 T-999 不存在' },
      ],
    });

    const result = await useTaskStore.getState().createBatch([
      { workspaceId: 'ws1', title: '正常' },
      { workspaceId: 'ws1', title: '坏依赖', dependsOn: ['T-999'] },
    ]);

    expect(result.results[1]).toEqual({ ok: false, index: 1, error: '依赖任务 T-999 不存在' });
    expect(useTaskStore.getState().tasks.map((t) => t.id)).toEqual(['T-1']);
  });

  it('全失败（per-item）→ 零 append，结果原样返回（不关窗语义由调用方承接）', async () => {
    mockApi.task.createBatch.mockResolvedValue({
      results: [
        { ok: false, index: 0, error: '数据库已锁' },
        { ok: false, index: 1, error: '数据库已锁' },
      ],
    });

    const result = await useTaskStore.getState().createBatch([
      { workspaceId: 'ws1', title: '甲行' },
      { workspaceId: 'ws1', title: '乙行' },
    ]);

    expect(result.results.every((r) => !r.ok)).toBe(true);
    expect(useTaskStore.getState().tasks).toHaveLength(0);
  });

  it('整批 rejection（超 50 上限）→ rethrow 且本地零改动（错误路径）', async () => {
    mockApi.task.createBatch.mockRejectedValue(new Error('批量创建一次最多 50 条（收到 51 条）'));
    await expect(
      useTaskStore.getState().createBatch(Array.from({ length: 51 }, (_, i) => ({ workspaceId: 'ws1', title: `t${i}` }))),
    ).rejects.toThrow('批量创建一次最多 50 条');
    expect(useTaskStore.getState().tasks).toHaveLength(0);
  });
});

// ── 终审 C1：ensureTaskById live 增量补行 / 现值刷新 + runChanged 订阅 ─────────
//
// 场景：task.store 加载点只有看板轮询 / MentionInput mount / 归档面板——IM
// 视图停留期间 PM 派新链，lane.store 收到推送但 store 无该簿记行 → 运行面板
// 链卡永不挂载（泳道已随 P4 清场退役，链呈现单点在 RunPanel）。
// ensureTaskById 承接两路：缺席补行（lane-status 触发）与已有行现值
// 刷新（task:runChanged 触发，accept/reject 终局翻转不陈旧）。
describe('task.store ensureTaskById（终审 C1 live 补行）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    useTaskStore.setState({
      tasks: [],
      selectedTaskId: null,
      loading: false,
      error: null,
      currentWorkspaceId: 'ws1',
      pendingMoveCount: 0,
      dragging: false,
    });
    mockApi.task.get.mockReset();
  });

  it('store 无该行 → 单查补行 append（面板链卡必现前置）', async () => {
    const row = mkTask({ id: 'T-chain-1', title: '实现登录页', status: 'in_progress', origin: 'dispatch' });
    mockApi.task.get.mockResolvedValue(row);

    await useTaskStore.getState().ensureTaskById('T-chain-1');

    expect(mockApi.task.get).toHaveBeenCalledWith('T-chain-1');
    expect(useTaskStore.getState().tasks).toEqual([row]);
  });

  it('store 已有该行 → 单查现值刷新（replace，不重复 append）', async () => {
    const stale = mkTask({ id: 'T-chain-1', title: '实现登录页', status: 'submitted', origin: 'dispatch' });
    useTaskStore.setState({ tasks: [stale] });
    const accepted = { ...stale, status: 'completed' as const, acceptedAt: 9000 };
    mockApi.task.get.mockResolvedValue(accepted);

    await useTaskStore.getState().ensureTaskById('T-chain-1');

    expect(useTaskStore.getState().tasks).toEqual([accepted]);
  });

  it('同 taskId 补行进行中 → 不重复发（在途去重）', async () => {
    let resolveGet!: (v: TaskRow) => void;
    mockApi.task.get.mockReturnValue(
      new Promise<TaskRow>((r) => {
        resolveGet = r;
      }),
    );
    const first = useTaskStore.getState().ensureTaskById('T-chain-1');
    const second = useTaskStore.getState().ensureTaskById('T-chain-1');

    resolveGet(mkTask({ id: 'T-chain-1', title: '链', status: 'in_progress', origin: 'dispatch' }));
    await Promise.all([first, second]);

    expect(mockApi.task.get).toHaveBeenCalledTimes(1);
    expect(useTaskStore.getState().tasks).toHaveLength(1);
  });

  it('补行失败静默（不置 error）→ 再次调用自然重试（错误路径）', async () => {
    mockApi.task.get.mockRejectedValueOnce(new Error('IPC 异常'));
    await useTaskStore.getState().ensureTaskById('T-chain-1');

    expect(useTaskStore.getState().error).toBeNull();
    expect(useTaskStore.getState().tasks).toHaveLength(0);

    const row = mkTask({ id: 'T-chain-1', title: '链', status: 'in_progress', origin: 'dispatch' });
    mockApi.task.get.mockResolvedValue(row);
    await useTaskStore.getState().ensureTaskById('T-chain-1');
    expect(useTaskStore.getState().tasks).toEqual([row]);
  });

  it('单查返回 null（行已删除）→ 静默不动（错误路径）', async () => {
    mockApi.task.get.mockResolvedValue(null);
    await useTaskStore.getState().ensureTaskById('T-gone');
    expect(useTaskStore.getState().tasks).toHaveLength(0);
    expect(useTaskStore.getState().error).toBeNull();
  });

  it('跨工作区行不 append（旧空间链的晚到推送不污染当前看板）', async () => {
    mockApi.task.get.mockResolvedValue(
      mkTask({ id: 'T-old', title: '旧空间链', status: 'in_progress', workspaceId: 'ws9', origin: 'dispatch' }),
    );
    await useTaskStore.getState().ensureTaskById('T-old');
    expect(useTaskStore.getState().tasks).toHaveLength(0);
  });

  it('乐观 move 在途时跳过（与 load 同一防覆盖纪律）', async () => {
    useTaskStore.setState({ pendingMoveCount: 1 });
    await useTaskStore.getState().ensureTaskById('T-chain-1');
    expect(mockApi.task.get).not.toHaveBeenCalled();
  });
});

describe('task.store subscribeTaskRunChangedRefresh（终审 C1 终局陈旧修复）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    useTaskStore.setState({
      tasks: [],
      selectedTaskId: null,
      loading: false,
      error: null,
      currentWorkspaceId: 'ws1',
      pendingMoveCount: 0,
      dragging: false,
    });
    mockApi.task.get.mockReset();
    mockApi.task.onTaskRunChanged.mockClear().mockReturnValue(() => {});
  });

  it('runChanged 推送 store 内已有行 → 现值刷新（accept 终局翻转不陈旧）', async () => {
    const stale = mkTask({ id: 'T-chain-1', title: '实现登录页', status: 'submitted', origin: 'dispatch' });
    useTaskStore.setState({ tasks: [stale] });
    const off = subscribeTaskRunChangedRefresh();
    const cb = mockApi.task.onTaskRunChanged.mock.calls[0]![0] as (e: {
      taskId: string;
      runId: string;
      status: string;
    }) => void;
    const accepted = { ...stale, status: 'completed' as const, acceptedAt: 9000 };
    mockApi.task.get.mockResolvedValue(accepted);

    // accept 后 lifecycle-runs 推 run accepted（载荷只带 id 三元组，行现值单查）
    cb({ taskId: 'T-chain-1', runId: 'run-1', status: 'accepted' });
    await new Promise((r) => setTimeout(r, 0));

    expect(mockApi.task.get).toHaveBeenCalledWith('T-chain-1');
    expect(useTaskStore.getState().tasks).toEqual([accepted]);
    off();
  });

  it('runChanged 推送不在 store 的 taskId → 不拉取（500 窗口外行归 load 语义）', async () => {
    const off = subscribeTaskRunChangedRefresh();
    const cb = mockApi.task.onTaskRunChanged.mock.calls[0]![0] as (e: {
      taskId: string;
      runId: string;
      status: string;
    }) => void;

    cb({ taskId: 'T-unknown', runId: 'run-9', status: 'failed' });
    await new Promise((r) => setTimeout(r, 0));

    expect(mockApi.task.get).not.toHaveBeenCalled();
    off();
  });
});
