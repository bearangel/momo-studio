// renderer/src/stores/run-panel.store.test.ts
//
// 运行面板桥契约（C3 T1/T2）：focusCycle 写入定位请求；seq 递增保证同周期
// 重复点击也能重触发联动 effect。
// C4 链级定位：focusChain 写 targetTaskId + cycleNo（null=未分组兜底组）。
// UX rev2 ④（2026-11-23）：collapsed 域上提 right-dock.store——focus 动作
// 联动语义 = reveal('run')（展开 Dock + 切运行 tab），断言落到 right-dock。
import { describe, it, expect, beforeEach } from 'vitest';
import { useRunPanelStore } from './run-panel.store';
import { useRightDockStore } from './right-dock.store';

beforeEach(() => {
  useRunPanelStore.setState({ focus: null });
  useRightDockStore.setState({ activeTab: 'browser', touchedSession: null, collapsed: false });
});

describe('run-panel store 桥', () => {
  it('focusCycle：写入组级定位请求 + reveal run（展开 Dock + 切运行 tab）', () => {
    useRightDockStore.setState({ collapsed: true, activeTab: 'browser' });
    useRunPanelStore.getState().focusCycle(3);
    const st = useRunPanelStore.getState();
    expect(st.focus?.cycleNo).toBe(3);
    expect(st.focus?.targetTaskId).toBeNull();
    const dock = useRightDockStore.getState();
    expect(dock.collapsed).toBe(false);
    expect(dock.activeTab).toBe('run');
  });

  it('同周期重复点击：seq 递增产生新引用（联动 effect 重触发）', () => {
    useRunPanelStore.getState().focusCycle(3);
    const first = useRunPanelStore.getState().focus;
    useRunPanelStore.getState().focusCycle(3);
    const second = useRunPanelStore.getState().focus;
    expect(second).not.toBe(first);
    expect(second!.seq).toBe(first!.seq + 1);
  });

  it('focusChain（C4）：链级定位请求（targetTaskId + cycleNo）+ reveal run', () => {
    useRightDockStore.setState({ collapsed: true, activeTab: 'browser' });
    useRunPanelStore.getState().focusChain('T-9', 2);
    const st = useRunPanelStore.getState();
    expect(st.focus).toEqual({ cycleNo: 2, targetTaskId: 'T-9', seq: expect.any(Number) });
    expect(useRightDockStore.getState().activeTab).toBe('run');
  });

  it('focusChain 未分组：cycleNo=null（链不在任何锚点下 → 兜底组）', () => {
    useRunPanelStore.getState().focusChain('T-bg', null);
    expect(useRunPanelStore.getState().focus?.cycleNo).toBeNull();
    expect(useRunPanelStore.getState().focus?.targetTaskId).toBe('T-bg');
  });

  it('focusCycle → focusChain 交替：seq 单调递增（消费方 effect 恒重触发）', () => {
    useRunPanelStore.getState().focusCycle(1);
    const seqA = useRunPanelStore.getState().focus!.seq;
    useRunPanelStore.getState().focusChain('T-9', null);
    const seqB = useRunPanelStore.getState().focus!.seq;
    expect(seqB).toBe(seqA + 1);
  });

  it('clearFocus 基本面（不触碰 Dock 态）', () => {
    useRightDockStore.setState({ collapsed: true });
    useRunPanelStore.getState().focusCycle(1);
    useRunPanelStore.getState().clearFocus();
    expect(useRunPanelStore.getState().focus).toBeNull();
    // clearFocus 只清定位请求——Dock 折叠态归 right-dock.store 管
    expect(useRightDockStore.getState().collapsed).toBe(false);
  });
});
