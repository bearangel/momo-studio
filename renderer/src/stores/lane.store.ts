// renderer/src/stores/lane.store.ts
//
// 任务泳道实时状态（P3 spec 2026-11-22-dispatch-scheduling-linearization §6.3）：
// session:onLaneStatus 推送（主进程按链聚合节流，≥5s/链且值变化、phase 翻转 /
// 排队位次变化即时）的 renderer 侧落点。不落库、不回填——切会话/重启后的历史态由运行面板链卡按
// task store 现值推导（deriveLanePhase），live 推送只覆盖在途链。
import { create } from 'zustand';
import { ipc } from '../ipc/client';
import type { LaneStatus } from '../ipc/types';
import { useTaskStore } from './task.store';

interface LaneState {
  /** taskId（= 链 id，与 origin='dispatch' 簿记行同空间）→ 最近一次推送 */
  laneStatusByTask: Map<string, LaneStatus>;
  receiveLaneStatus: (status: LaneStatus) => void;
}

export const useLaneStore = create<LaneState>((set) => ({
  laneStatusByTask: new Map(),
  receiveLaneStatus: (status) => {
    set((s) => {
      const prev = s.laneStatusByTask.get(status.taskId);
      // 幂等去重：同值重复推送（终态后清节流位的晚到重发）不产生新引用，
      // 避免无意义重渲染；同 taskId 恒为单进程顺序推送，无乱序问题
      if (
        prev !== undefined &&
        prev.phase === status.phase &&
        prev.toolCalls === status.toolCalls &&
        prev.fileChanges === status.fileChanges &&
        prev.queuePosition === status.queuePosition
      ) {
        return {};
      }
      const next = new Map(s.laneStatusByTask);
      next.set(status.taskId, status);
      return { laneStatusByTask: next };
    });
    // 终审 C1：链簿记行缺席 → 一次性增量补行。task.store 的加载点只有看板
    // 轮询 / MentionInput mount / 归档面板——IM 视图停留期间 PM 新派生的链
    // 不在任何刷新面上，无此补行则运行面板链卡永不挂载、推送被静默丢弃。
    // 去重防抖与失败静默（下条推送重试）收敛在 task.store.ensureTaskById；
    // set 幂等去重不影响此处——同值重发仍会重试补行。
    const taskState = useTaskStore.getState();
    if (!taskState.tasks.some((t) => t.id === status.taskId)) {
      void taskState.ensureTaskById(status.taskId);
    }
  },
}));

/**
 * lane-status 通道订阅（App.tsx 顶层调用一次，范式同 subscribeSessionChannels）。
 * 载荷带 sessionId 但只按 taskId 归组：泳道渲染以当前会话消息流的链集合为准，
 * 非活跃会话的推送留在 Map 中，切回会话时头部状态即时可用。
 */
export function subscribeLaneStatusChannel(): () => void {
  return ipc.session.onLaneStatus((status) => useLaneStore.getState().receiveLaneStatus(status));
}
