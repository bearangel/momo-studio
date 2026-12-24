// renderer/src/components/layout/RightDock.tsx
//
// 右侧 Dock（UX rev2 ④，预览方案 1）：浏览器 + 运行共用一条右侧侧栏——
// MiddlePanel 原同级兄弟 RunPanel + BrowserSidebar 合并为本组件。
// 结构：Tab 条「浏览器 | 运行」（运行 tab 仅协作会话出现；有进行中周期
// 显示 5px accent 活跃点）+ 内容区（tab=browser → BrowserSidebar，卸载/
// 重挂即浏览器叠加层显隐——其 bounds 语义已备；tab=run → RunPanelBody）。
// 宽度/折叠/键盘为 Dock 级（use-dock-width / right-dock.store.collapsed）；
// 窄屏（<1100px）转底部抽屉（tab 条 + 当前 tab 内容）。
// tab 选择语义：会话切换时未 touched → 自动（协作 + open 周期 → 运行，
// 否则浏览器）；用户手动切 tab → 会话级 touched 记忆；focusChain 联动经
// run-panel.store reveal('run')；agent 导航 expandHint 经 onReveal → browser。
import { useEffect, useMemo, useRef } from 'react';
import { Activity, Globe, PanelBottomClose, PanelRightClose, PanelRightOpen } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import { useTaskStore } from '../../stores/task.store';
import { useRightDockStore, type RightDockTab } from '../../stores/right-dock.store';
import { useBrowserVisibilityStore } from '../../stores/browser-visibility.store';
import { useDockWidth, DOCK_WIDTH_MIN, dockWidthMax } from '../../lib/use-dock-width';
import { useNarrowViewport } from '../../lib/use-narrow-viewport';
import { isRunPanelAvailable } from '../../lib/session-type';
import { hasOpenCycle } from '../../lib/cycle-rows';
import { deriveLanePhase } from '../../lib/task-status';
import { cn } from '../../lib/cn';
import { IconButton } from '../ui/IconButton';
import { BrowserSidebar } from '../workspace/BrowserSidebar';
import { RunPanelBody } from '../im/RunPanel';

export function RightDock({ workspaceId }: { workspaceId: string }) {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const session = useSessionStore((s) => s.sessions.find((x) => x.id === s.activeSessionId));
  const messages = useSessionStore((s) =>
    s.activeSessionId ? s.messagesBySession.get(s.activeSessionId) : undefined,
  );
  const activeTab = useRightDockStore((s) => s.activeTab);
  const collapsed = useRightDockStore((s) => s.collapsed);
  const narrow = useNarrowViewport();
  const { width, handleDragStart, handleKeyDown } = useDockWidth(workspaceId);

  // 运行 tab 可得性单源 lib/session-type 的 isRunPanelAvailable：协作会话 + 协作型任务执行会话
  // （2026-12-24 起团队任务执行会话也有派发链与周期，运行面板照常给出）
  const runAvailable = session !== undefined && isRunPanelAvailable(session);
  // 运行活跃信号（tab 活跃点 + 自动切 tab 依据）：open 周期（锚点）**或** 本会话
  // 存在非终态 dispatch 链（UX rev2 bg 裁定修订——bg 派发不落锚点，但派发即
  // 应有运行反馈；会话归属口径与 RunPanel 兜底组一致：sourceSessionId 缺省
  // 兜底 executionSessionId）
  const tasks = useTaskStore((s) => s.tasks);
  const runLive = useMemo(
    () =>
      (runAvailable && messages !== undefined && hasOpenCycle(messages)) ||
      tasks.some(
        (t) =>
          t.origin === 'dispatch' &&
          activeSessionId !== null &&
          (t.sourceSessionId ?? t.executionSessionId) === activeSessionId &&
          deriveLanePhase(t, undefined) !== 'terminal',
      ),
    [runAvailable, messages, tasks, activeSessionId],
  );

  // 会话切换自动选 tab（UX rev2 ④ 预览定值：有进行中周期 → 运行，否则浏览器）。
  // 终审 I1 修正（2026-11-23）：runLive 只取上升沿——同会话内周期闭合（下降沿）
  // 不自动切走（方案 B 后运行 tab 是周期汇总唯一呈现入口，用户盯着等闭合时不
  // 得被抢走；残留 run 态由 effectiveTab 兜底）；activeSessionId 变化仍按全语义
  // 选（未 touched 才动——用户手动选过的会话内不掰回）。上升沿覆盖协作会话内
  // 首锚点落库（派发后看到运行反馈）。
  const prevKeyRef = useRef<string>('');
  useEffect(() => {
    if (activeSessionId === null) return;
    if (useRightDockStore.getState().touchedSession === activeSessionId) return;
    const key = `${activeSessionId}:${runLive ? 1 : 0}`;
    const sessionChanged = !prevKeyRef.current.startsWith(`${activeSessionId}:`);
    const runLiveRising = !prevKeyRef.current.endsWith(':1') && runLive;
    prevKeyRef.current = key;
    if (!sessionChanged && !runLiveRising) return;
    const next: RightDockTab = runLive ? 'run' : 'browser';
    useRightDockStore.getState().autoTab(next);
  }, [activeSessionId, runLive]);

  /** 运行 tab 不可得（快速会话 / 单智能体任务执行会话）时回落浏览器——遗留激活态兜底 */
  const effectiveTab: RightDockTab = activeTab === 'run' && !runAvailable ? 'browser' : activeTab;

  /** 用户手动切 tab（标记 touchedSession）；浏览器 tab 的 visible 补置由下方
   *  effect 统一承担（订阅式拉回，此处不重复置位） */
  const switchTab = (tab: RightDockTab): void => {
    if (activeSessionId === null) return;
    useRightDockStore.getState().switchTab(tab, activeSessionId);
  };

  /** agent 导航 expandHint 联动入口（BrowserSidebar 订阅到信号时回调 → 切浏览器
   *  tab）。回调随父组件重渲染而变化（BrowserSidebar 侧已改 latest-ref 持有），
   *  仍一律经 getState 读 store 取活跃会话，不得读渲染期 state——纪律与本函数
   *  内多处 getState 一致（P0-7 同构陷阱的防线上移到「读 store 现值」本身）。 */
  const handleBrowserReveal = (): void => {
    const sid = useSessionStore.getState().activeSessionId;
    if (sid !== null) {
      useBrowserVisibilityStore.getState().setVisible(sid, true);
    }
    useRightDockStore.getState().reveal('browser');
  };

  // 验收实录 P0（2026-11-23）：进入浏览器 tab 的所有路径统一保证 per-session
  // visible——BrowserSidebar 的「新会话缺省收起」竖条形态（spec §9.1 归属制）
  // 是独立侧栏时代的语义，Dock 合并后 tab=browser 即用户想看浏览器，二次点击
  // 属残留。UX rev2 ④续：effect 订阅 visible 本身（browserTabVisible 入依赖）
  // ——外部把 visible 置 false（残留路径/异常态）时立即拉回，竖条零停留；
  // 运行 tab 激活时不触碰（负断言在案）。读 store 现值判 tab：autoTab effect
  // 同 commit 先跑，闭包里的 effectiveTab 可能是切换前的瞬态值。
  const browserTabVisible = useBrowserVisibilityStore((s) => s.isVisible(activeSessionId));
  useEffect(() => {
    if (activeSessionId === null || browserTabVisible) return;
    const raw = useRightDockStore.getState().activeTab;
    const tab: RightDockTab = raw === 'run' && !runAvailable ? 'browser' : raw;
    if (tab !== 'browser') return;
    useBrowserVisibilityStore.getState().setVisible(activeSessionId, true);
  }, [effectiveTab, activeSessionId, runAvailable, browserTabVisible]);

  if (collapsed) {
    return (
      <div
        data-testid="right-dock-collapsed"
        className="flex w-10 shrink-0 flex-col items-center border-l border-subtle bg-surface-1 py-2"
      >
        <IconButton
          aria-label="展开右侧栏"
          title="展开右侧栏"
          data-testid="right-dock-expand"
          onClick={() => useRightDockStore.getState().setCollapsed(false)}
        >
          <PanelRightOpen size={16} strokeWidth={1.75} aria-hidden />
        </IconButton>
      </div>
    );
  }

  return (
    <aside
      data-testid="right-dock"
      data-mode={narrow ? 'drawer' : 'dock'}
      className={cn(
        'relative flex flex-col border-subtle bg-surface-1',
        narrow
          ? 'absolute inset-x-0 bottom-0 z-30 h-[45%] border-t'
          : 'shrink-0 border-l',
      )}
      style={narrow ? undefined : { width: `${width}px` }}
    >
      {/* 左缘拖拽/键盘调宽手柄（use-dock-width 同范式）。命中区全外置
          （-left-1 + w-1 = 停靠边界左侧 4px）：浏览器 tab 下 WebContentsView
          叠加层按占位区 rect（Dock 内容左缘起算）覆盖一切 renderer 内容——
          手柄若内探即被页面盖住（BrowserSidebar bug-1 语义迁移）。 */}
      {!narrow && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整右侧栏宽度"
          aria-valuemin={DOCK_WIDTH_MIN}
          aria-valuemax={dockWidthMax()}
          aria-valuenow={width}
          tabIndex={0}
          data-testid="right-dock-resize"
          onMouseDown={handleDragStart}
          onKeyDown={handleKeyDown}
          className="absolute inset-y-0 -left-1 z-10 flex w-1 cursor-col-resize touch-none items-center justify-center bg-subtle transition-colors hover:bg-accent-500 focus-visible:bg-accent-500"
        >
          <span className="w-0.5 self-stretch rounded bg-subtle" />
        </div>
      )}
      {/* Tab 条 */}
      <div className="flex shrink-0 items-center gap-1 border-b border-subtle px-2" role="tablist" aria-label="右侧栏视图">
        <button
          type="button"
          role="tab"
          aria-selected={effectiveTab === 'browser'}
          data-testid="dock-tab-browser"
          onClick={() => switchTab('browser')}
          className={cn(
            'flex h-8 items-center gap-1.5 border-b-2 px-2.5 text-xs',
            effectiveTab === 'browser'
              ? 'border-accent-500 font-medium text-primary'
              : 'border-transparent text-secondary hover:text-primary',
          )}
        >
          <Globe size={14} strokeWidth={1.75} aria-hidden />
          浏览器
        </button>
        {runAvailable && (
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === 'run'}
            data-testid="dock-tab-run"
            onClick={() => switchTab('run')}
            className={cn(
              'flex h-8 items-center gap-1.5 border-b-2 px-2.5 text-xs',
              effectiveTab === 'run'
                ? 'border-accent-500 font-medium text-primary'
                : 'border-transparent text-secondary hover:text-primary',
            )}
          >
            <Activity size={14} strokeWidth={1.75} aria-hidden />
            运行
            {runLive && (
              <span
                data-testid="dock-tab-run-live"
                aria-label="周期进行中"
                className="h-[5px] w-[5px] rounded-full bg-accent-500"
              />
            )}
          </button>
        )}
        <span className="flex-1" />
        <IconButton
          aria-label="折叠右侧栏"
          title="折叠右侧栏"
          onClick={() => useRightDockStore.getState().setCollapsed(true)}
          data-testid="right-dock-collapse"
        >
          {narrow ? (
            <PanelBottomClose size={16} strokeWidth={1.75} aria-hidden />
          ) : (
            <PanelRightClose size={16} strokeWidth={1.75} aria-hidden />
          )}
        </IconButton>
      </div>
      {/* 内容区：tab=browser → BrowserSidebar（卸载/重挂 = 叠加层显隐语义）；
          tab=run → RunPanelBody（周期分组/链卡/联动定位） */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {effectiveTab === 'browser' ? (
          <BrowserSidebar workspaceId={workspaceId} onReveal={handleBrowserReveal} />
        ) : (
          <RunPanelBody sessionId={activeSessionId ?? ''} workspaceId={workspaceId} />
        )}
      </div>
    </aside>
  );
}
