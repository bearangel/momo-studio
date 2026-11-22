// renderer/src/stores/lane.store.test.ts
//
// 泳道实时状态 store（P3 spec §6.3）：onLaneStatus 推送落 Map（按 taskId 归组）、
// 同值幂等去重、订阅接线。mock 形状对齐 ApiSurface（momo-test-rules 铁律 1）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LaneStatus } from '../ipc/types';
import { useLaneStore, subscribeLaneStatusChannel } from './lane.store';

const mockApi = {
  session: {
    onLaneStatus: vi.fn().mockReturnValue(() => {}),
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

beforeEach(() => {
  (globalThis.window as unknown as Record<string, unknown>).api = mockApi;
  useLaneStore.setState({ laneStatusByTask: new Map() });
  mockApi.session.onLaneStatus.mockClear();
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
