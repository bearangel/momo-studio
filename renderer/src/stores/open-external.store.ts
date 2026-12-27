// renderer/src/stores/open-external.store.ts
// 沙箱「打开外部应用」申请队列（2026-12-24 设计 §5.5，评审修订 R3；2026-12-27 接四粒度）：
// 主进程 open-external:card 推送 → 先进先出队列，一次只显示最早的一张；每张各自计
// 10 分钟过期。答复走 replyOpenExternal——乐观出队（不等 invoke 回包），回执
// skipped=true（他窗已裁决 / 已超时）静默收敛；invoke 明确失败时把原申请放回
// （队列空放队首、队首已变则插在它之后，不覆盖新卡）。
// choice 透传主进程协议取值：deny / once / session / workspace / forever（旧 always 兼容别名）。
// 终审修复波：withdraw（I1，主进程结算广播 → 任意位置撤卡，死卡不再堵队首）；
// settledSeq（I2，reply 成功结算 / withdraw 生效时递增，设置页订阅它重拉）。
import { create } from 'zustand';
import type { OpenExternalCardPayload, OpenExternalChoice } from '../ipc/types';
import { ipc } from '../ipc/client';

interface OpenExternalState {
  queue: OpenExternalCardPayload[];
  /** 结算信号（I2）：reply 成功结算 / withdraw 生效时递增；设置页订阅它重拉最新值 */
  settledSeq: number;
  receive: (payload: OpenExternalCardPayload) => void;
  reply: (choice: OpenExternalChoice) => Promise<void>;
  /** 主进程结算撤回（I1）：从队列任意位置移除该 requestId；不存在则 no-op */
  withdraw: (requestId: string) => void;
  /** TTL 清扫：移除已过 expiresAt 的申请（receive 时与组件 interval 双入口） */
  dismissExpired: () => void;
  __resetForTest: () => void;
}

export const useOpenExternalStore = create<OpenExternalState>((set, get) => ({
  queue: [],
  settledSeq: 0,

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
      // skipped=true（他窗先到 / 已超时）也意味着该申请已结算——静默收敛
      await ipc.sandbox.replyOpenExternal(p.requestId, choice);
      // 结算成功：推进结算信号（已打开的设置页据此重拉，I2）
      set((s) => ({ settledSeq: s.settledSeq + 1 }));
    } catch {
      // 回执确定失败：把原申请放回——队列空则放回队首；队首已是别的申请
      // （队列里已有下一张，或新申请在 invoke 在途时到达）时插在当前队首之后，
      // 不覆盖新卡、仍可重答（M4）。
      set((s) => ({
        queue: s.queue.length === 0 ? [p] : [s.queue[0]!, p, ...s.queue.slice(1)],
      }));
    }
  },

  withdraw: (requestId) => {
    const { queue } = get();
    // 死卡可能不在队首、也可能已不在队列（本窗先到先得 / 已 TTL 清扫）→ no-op
    if (!queue.some((p) => p.requestId === requestId)) return;
    set((s) => ({
      queue: s.queue.filter((p) => p.requestId !== requestId),
      settledSeq: s.settledSeq + 1,
    }));
  },

  dismissExpired: () => {
    const { queue } = get();
    if (queue.length === 0) return;
    const now = Date.now();
    const next = queue.filter((p) => now < p.expiresAt);
    // 全未过期时不动（保持同一数组引用，不触发无谓重渲染）
    if (next.length !== queue.length) set({ queue: next });
  },

  __resetForTest: () => set({ queue: [], settledSeq: 0 }),
}));
