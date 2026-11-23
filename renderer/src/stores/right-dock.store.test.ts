// renderer/src/stores/right-dock.store.test.ts
//
// 右侧 Dock 桥契约（UX rev2 ④）：activeTab（浏览器/运行）+ collapsed +
// 会话级 touched 记忆（用户手动切 tab 后，本会话内自动切 tab 不再覆盖）。
// reveal：外部联动入口（focusChain/focusCycle/expandHint）——展开 Dock +
// 切到目标 tab（不标记 touched：换会话自动逻辑仍可接管）。
import { describe, it, expect, beforeEach } from 'vitest';
import { useRightDockStore } from './right-dock.store';
import { useRunPanelStore } from './run-panel.store';

beforeEach(() => {
  useRightDockStore.setState({
    activeTab: 'browser',
    touchedSession: null,
    collapsed: false,
  });
  useRunPanelStore.setState({ focus: null });
});

describe('right-dock store', () => {
  it('switchTab：切 tab + 标记当前会话 touched', () => {
    useRightDockStore.getState().switchTab('run', 'ses-1');
    const st = useRightDockStore.getState();
    expect(st.activeTab).toBe('run');
    expect(st.touchedSession).toBe('ses-1');
  });

  it('autoTab：静默切 tab（不动 touched——会话切换自动逻辑专用）', () => {
    useRightDockStore.getState().switchTab('run', 'ses-1');
    useRightDockStore.getState().autoTab('browser');
    const st = useRightDockStore.getState();
    expect(st.activeTab).toBe('browser');
    expect(st.touchedSession).toBe('ses-1'); // 保持
  });

  it('reveal：展开 + 切目标 tab（focusChain 联动语义），不标记 touched', () => {
    useRightDockStore.setState({ collapsed: true, activeTab: 'browser' });
    useRightDockStore.getState().reveal('run');
    const st = useRightDockStore.getState();
    expect(st.collapsed).toBe(false);
    expect(st.activeTab).toBe('run');
    expect(st.touchedSession).toBeNull();
  });

  it('run-panel.store 联动：focusCycle/focusChain → reveal run（展开 + 切 tab）', () => {
    useRightDockStore.setState({ collapsed: true, activeTab: 'browser' });
    useRunPanelStore.getState().focusChain('T-9', 2);
    const st = useRightDockStore.getState();
    expect(st.collapsed).toBe(false);
    expect(st.activeTab).toBe('run');
    expect(useRunPanelStore.getState().focus?.targetTaskId).toBe('T-9');
  });

  it('collapsed / setCollapsed / toggleCollapsed 基本面', () => {
    useRightDockStore.getState().toggleCollapsed();
    expect(useRightDockStore.getState().collapsed).toBe(true);
    useRightDockStore.getState().setCollapsed(false);
    expect(useRightDockStore.getState().collapsed).toBe(false);
  });
});
