// renderer/src/stores/lane.store.test.ts
//
// 泳道实时状态 store（P3 spec §6.3）：onLaneStatus 推送落 Map（按 taskId 归组）、
// 同值幂等去重、订阅接线。mock 形状对齐 ApiSurface（momo-test-rules 铁律 1）。
// 终审 C1：receiveLaneStatus 发现 task store 无该 taskId → 触发一次性增量
// 补行（ipc.task.get）——IM 视图停留期间新派生的链靠此挂载泳道。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LaneStatus, TaskRow } from '../ipc/types';
import { useLaneStore, subscribeLaneStatusChannel } from './lane.store';
import { useTaskStore } from './task.store';

const mockApi = {
  session: {
    onLaneStatus: vi.fn().mockReturnValue(() => {}),
  },
  task: {
    get: vi.fn(),
  },
};

function mkStatus(overrides: Partial<LaneStatus> = {}): LaneStatus {
  return {
    sessionId: 'ses-collab',
    taskId: 'T-chain-1',
    toolCalls: 3,
    fileChanges: 1,
    phase: 'active',
    updatedAt: 1_000,
    ...overrides,
  };
}

/** origin='dispatch' 簿记行 fixture（补行断言生产消费字段：id/origin/workspaceId） */
function mkChainTask(id: string): TaskRow {
  return {
    id,
    workspaceId: 'ws-1',
    title: `链 ${id}`,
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

/** 等 receiveLaneStatus 内 fire-and-forget 的补行 promise 落定（拿到 get 返回值 await；rejection 吞掉——与 store 侧静默语义一致） */
async function flushBackfill(): Promise<void> {
  const result = mockApi.task.get.mock.results[mockApi.task.get.mock.results.length - 1];
  if (result !== undefined) await result.value.catch(() => {});
  await Promise.resolve();
}

beforeEach(() => {
  (globalThis.window as unknown as Record<string, unknown>).api = mockApi;
  useLaneStore.setState({ laneStatusByTask: new Map() });
  useTaskStore.setState({
    tasks: [],
    currentWorkspaceId: 'ws-1',
    pendingMoveCount: 0,
    dragging: false,
  });
  mockApi.session.onLaneStatus.mockClear();
  mockApi.task.get.mockReset();
});

describe('lane.store', () => {
  it('receiveLaneStatus 按 taskId 归组（多链并存，后到覆盖同链）', () => {
    useLaneStore.getState().receiveLaneStatus(mkStatus());
    useLaneStore.getState().receiveLaneStatus(mkStatus({ taskId: 'T-chain-2', toolCalls: 7 }));
    useLaneStore.getState().receiveLaneStatus(
      mkStatus({ toolCalls: 9, phase: 'waiting_leader', updatedAt: 2_000 }),
    );
    const map = useLaneStore.getState().laneStatusByTask;
    expect(map.size).toBe(2);
    expect(map.get('T-chain-1')).toMatchObject({ toolCalls: 9, phase: 'waiting_leader' });
    expect(map.get('T-chain-2')).toMatchObject({ toolCalls: 7 });
  });

  it('同值重复推送（终态后晚到重发）→ Map 引用不变（防无意义重渲染）', () => {
    useLaneStore.getState().receiveLaneStatus(mkStatus());
    const before = useLaneStore.getState().laneStatusByTask;
    // 仅 updatedAt 变化（主进程清节流位后的同值重发形态）
    useLaneStore.getState().receiveLaneStatus(mkStatus({ updatedAt: 9_999 }));
    expect(useLaneStore.getState().laneStatusByTask).toBe(before);
  });

  it('phase 翻转即时入 store（不受去重拦截）', () => {
    useLaneStore.getState().receiveLaneStatus(mkStatus());
    useLaneStore.getState().receiveLaneStatus(mkStatus({ phase: 'terminal' }));
    expect(useLaneStore.getState().laneStatusByTask.get('T-chain-1')?.phase).toBe('terminal');
  });

  it('subscribeLaneStatusChannel 接线 ipc.session.onLaneStatus → receiveLaneStatus', () => {
    const off = subscribeLaneStatusChannel();
    expect(mockApi.session.onLaneStatus).toHaveBeenCalledTimes(1);
    const cb = mockApi.session.onLaneStatus.mock.calls[0]![0] as (s: LaneStatus) => void;
    cb(mkStatus({ taskId: 'T-chain-9' }));
    expect(useLaneStore.getState().laneStatusByTask.get('T-chain-9')).toBeDefined();
    off();
  });
});

// ── 终审 C1：receiveLaneStatus → task.store 缺行补行（链卡必现的真实路径）────
//
// 既有 T2 泳道测试全部预注入 taskState，恰漏「store 从空开始 + live 推送」
// 这条真实路径——IM 视图停留期间 task.store 无刷新点，无补行则运行面板链卡
// 永不挂载、lane-status 被静默丢弃。
describe('lane.store × task.store 补行接线（终审 C1）', () => {
  it('从空 task store 开始 → receiveLaneStatus(新 taskId) → 单查补行 → 行落 store', async () => {
    mockApi.task.get.mockResolvedValue(mkChainTask('T-chain-1'));

    useLaneStore.getState().receiveLaneStatus(mkStatus({ taskId: 'T-chain-1' }));
    await flushBackfill();

    expect(mockApi.task.get).toHaveBeenCalledWith('T-chain-1');
    // 链卡出现前置：链簿记行已入 store（运行面板链卡据此挂载——
    // 「tasks 就位 → 链卡必现」的渲染面由 RunPanel.test 同链锁定）
    expect(useTaskStore.getState().tasks.some((t) => t.id === 'T-chain-1' && t.origin === 'dispatch')).toBe(true);
    // 推送本身照常入 lane store（补行与状态落 Map 互不阻塞）
    expect(useLaneStore.getState().laneStatusByTask.get('T-chain-1')).toBeDefined();
  });

  it('同值重复推送（set 幂等去重路径）→ 补行失败后仍重试（下条 lane-status 兜底）', async () => {
    mockApi.task.get.mockRejectedValueOnce(new Error('IPC 异常'));
    useLaneStore.getState().receiveLaneStatus(mkStatus({ taskId: 'T-chain-1' }));
    await flushBackfill();
    expect(useTaskStore.getState().tasks).toHaveLength(0);

    // 同值重发：set 侧被幂等去重（Map 引用不变），补行侧仍要重试
    const before = useLaneStore.getState().laneStatusByTask;
    mockApi.task.get.mockResolvedValue(mkChainTask('T-chain-1'));
    useLaneStore.getState().receiveLaneStatus(mkStatus({ taskId: 'T-chain-1', updatedAt: 9_999 }));
    expect(useLaneStore.getState().laneStatusByTask).toBe(before);
    await flushBackfill();

    expect(mockApi.task.get).toHaveBeenCalledTimes(2);
    expect(useTaskStore.getState().tasks.some((t) => t.id === 'T-chain-1')).toBe(true);
  });

  it('补行进行中（同 taskId）→ 不重复发', async () => {
    let resolveGet!: (v: TaskRow) => void;
    mockApi.task.get.mockReturnValue(
      new Promise<TaskRow>((r) => {
        resolveGet = r;
      }),
    );
    useLaneStore.getState().receiveLaneStatus(mkStatus({ taskId: 'T-chain-1', toolCalls: 3 }));
    useLaneStore.getState().receiveLaneStatus(mkStatus({ taskId: 'T-chain-1', toolCalls: 4 }));
    expect(mockApi.task.get).toHaveBeenCalledTimes(1);

    resolveGet(mkChainTask('T-chain-1'));
    await flushBackfill();
    expect(useTaskStore.getState().tasks).toHaveLength(1);
  });

  it('taskId 已在 store → 不触发补行', () => {
    useTaskStore.setState({ tasks: [mkChainTask('T-chain-1')] });
    useLaneStore.getState().receiveLaneStatus(mkStatus({ taskId: 'T-chain-1' }));
    expect(mockApi.task.get).not.toHaveBeenCalled();
  });
});

// ── Task 7：queuePosition 进四值去重（位次更新不被当成同值吞掉）──────────────
describe('lane.store × queuePosition 去重（Task 7）', () => {
  it('仅 queuePosition 变化（2 → 1）→ 产生新引用且新值入 store', () => {
    useTaskStore.setState({ tasks: [mkChainTask('T-chain-1')] }); // 不牵扯补行
    useLaneStore.getState().receiveLaneStatus(mkStatus({ phase: 'queued', queuePosition: 2 }));
    const prev = useLaneStore.getState().laneStatusByTask;
    useLaneStore.getState().receiveLaneStatus(mkStatus({ phase: 'queued', queuePosition: 1 }));
    const next = useLaneStore.getState().laneStatusByTask;
    expect(next).not.toBe(prev);
    expect(next.get('T-chain-1')?.queuePosition).toBe(1);
  });

  it('四值全同（含 queuePosition）的重复推送 → 引用不变', () => {
    useTaskStore.setState({ tasks: [mkChainTask('T-chain-1')] });
    useLaneStore.getState().receiveLaneStatus(mkStatus({ phase: 'queued', queuePosition: 1 }));
    const prev = useLaneStore.getState().laneStatusByTask;
    useLaneStore
      .getState()
      .receiveLaneStatus(mkStatus({ phase: 'queued', queuePosition: 1, updatedAt: 9_999 }));
    expect(useLaneStore.getState().laneStatusByTask).toBe(prev);
  });
});
