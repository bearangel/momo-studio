// renderer/src/components/layout/ActivityBar.tsx
//
// 活动栏：主区左侧固定图标列。5 个主项（会话/文件/看板/Agent/资源库）+ 底部设置项；
// 激活项左侧 3px accent 指示条 + surface-active 选中底。宽度用 inline style。
// v2.1 P1：emoji 图标全部 lucide 化，样式全 token 化。
import { useEffect } from 'react';
import type { LucideIcon } from 'lucide-react';
import { MessageSquare, Folder, SquareKanban, Bot, Library, Users, Settings } from 'lucide-react';
import { cn } from '../../lib/cn';
import { useUiStore, SIDEBAR_VIEWS, type SidebarViewKey, type ViewKey } from '../../stores/ui.store';
import { usePluginPanelsStore, panelKeyOf } from '../../stores/plugin-panels.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { ipc } from '../../ipc/client';
import { panelIconOf } from '../plugins/panel-icons';

interface ActivityItem {
  key: ViewKey;
  icon: LucideIcon;
  label: string;
}

const MAIN_ITEMS: ActivityItem[] = [
  { key: 'im', icon: MessageSquare, label: '会话' },
  { key: 'files', icon: Folder, label: '文件' },
  { key: 'tasks', icon: SquareKanban, label: '看板' },
  { key: 'agents', icon: Bot, label: '智能体' },
  { key: 'marketplace', icon: Library, label: '资源库' },
  // M2.1 T2：工作组第 6 主项（资源库与设置之间，预览 §活动栏 定值）
  { key: 'workgroups', icon: Users, label: '工作组' },
];

const SETTINGS_ITEM: ActivityItem = { key: 'settings', icon: Settings, label: '设置' };

export function ActivityBar() {
  const activeView = useUiStore((s) => s.activeView);
  const setActiveView = useUiStore((s) => s.setActiveView);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const panels = usePluginPanelsStore((s) => s.panels);
  const activePanelKey = usePluginPanelsStore((s) => s.activeKey);
  const activatePanel = usePluginPanelsStore((s) => s.activate);
  const deactivatePanel = usePluginPanelsStore((s) => s.deactivate);
  const refreshPanels = usePluginPanelsStore((s) => s.refresh);
  const workspace = useWorkspaceStore((s) => s.getActive());
  // workspaceId 提为渲染作用域：依赖数组引用它（与原 workspace?.id 等值，
  // 触发次数不变），effect 闭包不再读整个 workspace 对象
  const workspaceId = workspace?.id;

  // 面板清单驱动：初始拉取 + plugin:panelsChanged 推送刷新（安装/卸载/重载/启停）
  useEffect(() => {
    if (!workspaceId) return;
    void refreshPanels(workspaceId);
    return ipc.plugin.onPanelsChanged(() => {
      void refreshPanels(workspaceId);
    });
  }, [workspaceId, refreshPanels]);

  // 收起状态下点击「当前侧边栏视图」图标 → 恢复该视图侧边栏（v2.2 恢复入口之三；
  // 收起状态按视图独立，v2.2 优化）；其余情况正常切换视图
  const handleSelect = (view: ViewKey): void => {
    // 切走插件视图 → 面板模式整体退出（2026-10-20 修复：activeKey 残留致按钮
    // 高亮不灭 + 再入需两次点击；sidebar 面板跨视图霸占侧栏槽同修）
    if (view !== 'plugin') deactivatePanel();
    if (
      view === activeView &&
      (SIDEBAR_VIEWS as readonly string[]).includes(view) &&
      useUiStore.getState().sidebarCollapsed[view as SidebarViewKey]
    ) {
      toggleSidebar(view as SidebarViewKey);
      return;
    }
    setActiveView(view);
  };

  return (
    <nav
      className="shrink-0 border-r border-subtle bg-surface-1 flex flex-col items-center py-2.5 gap-1"
      style={{ width: 48 }}
      aria-label="活动栏"
    >
      {MAIN_ITEMS.map((item) => (
        <ActivityButton
          key={item.key}
          item={item}
          active={activeView === item.key}
          onSelect={handleSelect}
        />
      ))}
      {panels.length > 0 && <div className="my-1.5 h-px w-5 bg-subtle" role="separator" />}
      {panels.map((p) => {
        const key = panelKeyOf(p);
        const PanelIcon = panelIconOf(p.icon);
        const active = key === activePanelKey;
        return (
          <button
            key={key}
            type="button"
            aria-label={p.title}
            aria-pressed={active}
            title={p.title}
            onClick={() => {
              // 工作空间维度 v1.1：page 面板走主区视图，sidebar 面板维持侧栏槽现状
              if (active) {
                deactivatePanel();
                if (p.placement === 'page') setActiveView('im');
                return;
              }
              activatePanel(key);
              if (p.placement === 'page') setActiveView('plugin');
            }}
            className={cn(
              'relative flex h-[34px] w-full items-center justify-center rounded-lg transition-colors',
              active
                ? 'bg-surface-active text-accent-600 dark:text-accent-300'
                : 'text-tertiary hover:bg-surface-3 hover:text-primary',
            )}
          >
            {active && (
              <span
                data-testid="panel-indicator"
                className="absolute bg-accent-500"
                style={{ left: 0, top: 8, bottom: 8, width: 3, borderRadius: 2 }}
              />
            )}
            <PanelIcon size={17} strokeWidth={1.75} aria-hidden />
          </button>
        );
      })}
      <div className="flex-1" />
      <ActivityButton
        item={SETTINGS_ITEM}
        active={activeView === SETTINGS_ITEM.key}
        onSelect={handleSelect}
      />
    </nav>
  );
}

interface ActivityButtonProps {
  item: ActivityItem;
  active: boolean;
  onSelect: (view: ViewKey) => void;
}

function ActivityButton({ item, active, onSelect }: ActivityButtonProps) {
  const Icon = item.icon;
  return (
    <button
      type="button"
      aria-label={item.label}
      aria-current={active ? 'page' : undefined}
      title={item.label}
      onClick={() => onSelect(item.key)}
      className={cn(
        'relative flex w-full flex-col items-center rounded-lg transition-colors',
        active
          ? 'bg-surface-active text-accent-600 dark:text-accent-300'
          : 'text-tertiary hover:bg-surface-3 hover:text-primary',
      )}
      style={{ padding: '6px 0 5px', gap: 3 }}
    >
      {active && (
        <span
          data-testid="activity-indicator"
          className="absolute bg-accent-500"
          style={{ left: 0, top: 8, bottom: 8, width: 3, borderRadius: 2 }}
        />
      )}
      <Icon size={17} strokeWidth={1.75} aria-hidden />
      <span style={{ fontSize: 9.5, lineHeight: 1 }}>{item.label}</span>
    </button>
  );
}
