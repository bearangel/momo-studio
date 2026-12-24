// renderer/src/stores/open-external.store.ts
// 沙箱「打开外部应用」申请队列（2026-12-24 设计 §5.5，评审修订 R3）：主进程
// open-external:card 推送 → 先进先出队列，一次只显示最早的一张；每张各自计
// 10 分钟过期。答复走 replyOpenExternal——乐观出队（不等 invoke 回包），回执
// skipped=true（他窗已裁决 / 已超时）静默收敛；invoke 明确失败时把原申请放回
// 队首——除非队首已是别的申请（防覆盖新申请）。
import { create } from 'zustand';
import type { OpenExternalCardPayload, OpenExternalChoice } from '../ipc/types';
import { ipc } from '../ipc/client';

interface OpenExternalState {
  queue: OpenExternalCardPayload[];
  receive: (payload: OpenExternalCardPayload) => void;
  reply: (choice: OpenExternalChoice) => Promise<void>;
  /** TTL 清扫：移除已过 expiresAt 的申请（receive 时与组件 interval 双入口） */
  dismissExpired: () => void;
  __resetForTest: () => void;
}

export const useOpenExternalStore = create<OpenExternalState>((set, get) => ({
  queue: [],

  receive: (payload) => {
    // 到达即过期（推送延迟等）——不弹卡，主进程侧超时兜底拒绝
    if (Date.now() >= payload.expiresAt) return;
    const { queue } = get();
    // 同一个 requestId 已在队列里（重复推送）→ 丢弃，不顶替先到的那张
    if (queue.some((p) => p.requestId === payload.requestId)) return;
    set({ queue: [...queue, payload] });
  },

  reply: async (choice) => {
    const p = get().queue[0];
    if (!p) return;
    // 乐观出队：先到先得，消卡不等 invoke 回包（照扩权确认卡的 D1 纪律）——
    // 先消队首，下一张立刻可见；IPC 明确 reject 时再恢复。
    set({ queue: get().queue.slice(1) });
    try {
      // skipped=true（他窗先到 / 已超时）无需处理——静默收敛
      await ipc.sandbox.replyOpenExternal(p.requestId, choice);
    } catch {
      // 回执确定失败：放回队首供重试。若期间队首已是别的申请（队列里
      // 已有下一张，或新申请在 invoke 在途时到达）则不覆盖新申请——旧申请
      // 由主进程超时兜底拒绝，不静默吞状态。
      const cur = get().queue;
      if (cur.length === 0) set({ queue: [p] });
    }
  },

  dismissExpired: () => {
    const { queue } = get();
    if (queue.length === 0) return;
    const now = Date.now();
    const next = queue.filter((p) => now < p.expiresAt);
    // 全未过期时不动（保持同一数组引用，不触发无谓重渲染）
    if (next.length !== queue.length) set({ queue: next });
  },

  __resetForTest: () => set({ queue: [] }),
}));
