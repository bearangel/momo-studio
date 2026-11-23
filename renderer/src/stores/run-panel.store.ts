// renderer/src/stores/run-panel.store.ts
//
// 运行面板桥（C3 T1/T2 跨组件联动，spec §8.2/§8.3）：锚点行点击 → 面板
// 定位 + 周期分组高亮。选型 = zustand store 字段（与 browser-visibility.store
// 同范式）而非 event emitter——组件生命周期外可断言（契约测试直读）、
// 无订阅泄漏面、seq 递增保证同周期重复点击重触发联动 effect。
// C4 链级定位扩展（最小面裁定）：focus 形状加 targetTaskId 字段 + cycleNo
// 可 null（未分组兜底组）——不另起 focusChain store/事件，消费方（RunPanel
// effect）单一 focus 流不变；focusCycle 签名零变化（存量调用方不动）。
// UX rev2 ④（2026-11-23）：collapsed 域上提 right-dock.store（Dock 级折叠）；
// focus 动作联动语义 = reveal('run')（展开 Dock + 切运行 tab）。
import { create } from 'zustand';
import { useRightDockStore } from './right-dock.store';

/**
 * 定位请求（seq 递增产生新引用——同号重复点击也能重触发消费方 effect）。
 * - cycleNo=null：未分组兜底组（链不在任何锚点下时的链级定位目标）
 * - targetTaskId≠null：链级定位（面板链卡片滚动+高亮）；null=组级定位
 */
export interface RunPanelFocus {
  cycleNo: number | null;
  targetTaskId: string | null;
  seq: number;
}

interface RunPanelState {
  focus: RunPanelFocus | null;
  /** 锚点行点击入口：Dock reveal run + 写组级定位请求 */
  focusCycle: (cycleNo: number) => void;
  /**
   * 链级定位入口（C4 里程碑 chip「在面板查看」）：Dock reveal run + 写链级
   * 定位请求；cycleNo = 链所属周期分组号，null = 未分组兜底组。
   */
  focusChain: (taskId: string, cycleNo: number | null) => void;
  /** 联动消费方完成定位后清请求（防重复消费） */
  clearFocus: () => void;
}

export const useRunPanelStore = create<RunPanelState>((set) => ({
  focus: null,
  // UX rev2 ④：面板折叠/展开语义上提 Dock 级（right-dock.store.collapsed）；
  // focus 动作经 reveal('run') 展开 Dock + 切运行 tab（跨 store 单向引用，
  // right-dock.store 不反向依赖本 store——无环）
  focusCycle: (cycleNo) => {
    useRightDockStore.getState().reveal('run');
    set((s) => ({ focus: { cycleNo, targetTaskId: null, seq: (s.focus?.seq ?? 0) + 1 } }));
  },
  focusChain: (taskId, cycleNo) => {
    useRightDockStore.getState().reveal('run');
    set((s) => ({ focus: { cycleNo, targetTaskId: taskId, seq: (s.focus?.seq ?? 0) + 1 } }));
  },
  clearFocus: () => set({ focus: null }),
}));
