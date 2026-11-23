// renderer/src/stores/run-panel.store.test.ts
//
// 运行面板桥契约（C3 T1/T2）：锚点行点击 → focusCycle 写入定位请求并展开
// 面板；seq 递增保证同周期重复点击也能重触发联动 effect。
import { describe, it, expect, beforeEach } from 'vitest';
import { useRunPanelStore } from './run-panel.store';

beforeEach(() => {
  useRunPanelStore.setState({ collapsed: false, focus: null });
});

describe('run-panel store 桥', () => {
  it('focusCycle：写入定位请求 + 强制展开面板', () => {
    useRunPanelStore.setState({ collapsed: true });
    useRunPanelStore.getState().focusCycle(3);
    const st = useRunPanelStore.getState();
    expect(st.focus?.cycleNo).toBe(3);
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
