// renderer/src/stores/run-panel.store.test.ts
//
// 运行面板桥契约（C3 T1/T2）：锚点行点击 → focusCycle 写入定位请求并展开
// 面板；seq 递增保证同周期重复点击也能重触发联动 effect。
// C4 链级定位：focusChain 写 targetTaskId + cycleNo（null=未分组兜底组）。
import { describe, it, expect, beforeEach } from 'vitest';
import { useRunPanelStore } from './run-panel.store';

beforeEach(() => {
  useRunPanelStore.setState({ collapsed: false, focus: null });
});

describe('run-panel store 桥', () => {
  it('focusCycle：写入组级定位请求 + 强制展开面板', () => {
    useRunPanelStore.setState({ collapsed: true });
    useRunPanelStore.getState().focusCycle(3);
    const st = useRunPanelStore.getState();
    expect(st.focus?.cycleNo).toBe(3);
    expect(st.focus?.targetTaskId).toBeNull();
    expect(st.collapsed).toBe(false);
  });

  it('同周期重复点击：seq 递增产生新引用（联动 effect 重触发）', () => {
    useRunPanelStore.getState().focusCycle(3);
    const first = useRunPanelStore.getState().focus;
    useRunPanelStore.getState().focusCycle(3);
    const second = useRunPanelStore.getState().focus;
    expect(second).not.toBe(first);
    expect(second!.seq).toBe(first!.seq + 1);
  });

  it('focusChain（C4）：链级定位请求（targetTaskId + cycleNo）+ 强制展开面板', () => {
    useRunPanelStore.setState({ collapsed: true });
    useRunPanelStore.getState().focusChain('T-9', 2);
    const st = useRunPanelStore.getState();
    expect(st.focus).toEqual({ cycleNo: 2, targetTaskId: 'T-9', seq: expect.any(Number) });
    expect(st.collapsed).toBe(false);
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

  it('clearFocus / toggleCollapsed / setCollapsed 基本面', () => {
    useRunPanelStore.getState().focusCycle(1);
    useRunPanelStore.getState().clearFocus();
    expect(useRunPanelStore.getState().focus).toBeNull();
    useRunPanelStore.getState().toggleCollapsed();
    expect(useRunPanelStore.getState().collapsed).toBe(true);
    useRunPanelStore.getState().setCollapsed(false);
    expect(useRunPanelStore.getState().collapsed).toBe(false);
  });
});
