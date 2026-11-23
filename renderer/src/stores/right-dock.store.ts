// renderer/src/stores/right-dock.store.ts
//
// 右侧 Dock 桥（UX rev2 ④，spec 预览方案 1）：浏览器 + 运行共用一条右侧
// Dock，activeTab 切换内容、collapsed 控制整条 Dock 折叠。选型 = zustand
// store 字段（与 run-panel.store / browser-visibility.store 同范式）——
// 组件生命周期外可断言（契约测试直读）、无订阅泄漏面。
//
// touched 语义（会话级记忆）：用户手动 switchTab 后，本会话内「会话切换
// 自动选 tab」逻辑不再覆盖（防止用户刚选浏览器又被自动掰回运行）；
// reveal（focusChain/expandHint 外部联动）不标记 touched——换会话时
// 自动逻辑仍可接管。
import { create } from 'zustand';

export type RightDockTab = 'browser' | 'run';

interface RightDockState {
  /** 当前激活 tab（运行 tab 仅协作会话可得——渲染层门控，store 不设限） */
  activeTab: RightDockTab;
  /** 用户手动切过 tab 的会话 id（该会话内自动选 tab 不覆盖；null=从未手动） */
  touchedSession: string | null;
  /** Dock 整体折叠态（折叠 = 细条 + 展开钮；内容状态不丢） */
  collapsed: boolean;
  /** 用户手动切 tab（标记 touchedSession） */
  switchTab: (tab: RightDockTab, sessionId: string) => void;
  /** 自动选 tab（会话切换默认逻辑专用——静默，不动 touched） */
  autoTab: (tab: RightDockTab) => void;
  /** 外部联动 reveal：展开 Dock + 切目标 tab（不标记 touched） */
  reveal: (tab: RightDockTab) => void;
  setCollapsed: (collapsed: boolean) => void;
  toggleCollapsed: () => void;
}

export const useRightDockStore = create<RightDockState>((set) => ({
  activeTab: 'browser',
  touchedSession: null,
  collapsed: false,
  switchTab: (tab, sessionId) =>
    set((s) => (s.activeTab === tab && s.touchedSession === sessionId ? s : { activeTab: tab, touchedSession: sessionId })),
  autoTab: (tab) => set((s) => (s.activeTab === tab ? s : { activeTab: tab })),
  reveal: (tab) => set((s) => (s.activeTab === tab && !s.collapsed ? s : { activeTab: tab, collapsed: false })),
  setCollapsed: (collapsed) => set((s) => (s.collapsed === collapsed ? s : { collapsed })),
  toggleCollapsed: () => set((s) => ({ collapsed: !s.collapsed })),
}));
