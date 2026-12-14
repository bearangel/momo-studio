// renderer/src/components/layout/MainLayout.tsx
// 顶层布局：活动栏 + 统一侧边栏 + 中间面板。
// v2.0 P1 Task 9：会话内核纯 SQLite 无 /sync 启动步骤，这里只触发首屏拉取；
// 实时消息订阅在 App.tsx 的 subscribeSessionChannels。
// v2.0 P2 Task 2：整窗布局（h-screen w-screen + TitleBar + ConflictDialogMount）
// 上移到 MainShell，这里改为 flex-1 min-h-0 填充剩余空间。
// v2.0 P2 Task 3：LeftRail → ActivityBar + ViewSidebar；全局 Ctrl/Cmd+B 折叠侧边栏。
// 2026-12-14 Task 5：全局 Ctrl/Cmd+N 打开统一会话发起器；唯一 <SessionLauncher> 挂在
// 本组件根部，保证非 im 视图及侧边栏收起态（ViewSidebar 返回 null）下快捷键均可用。
import { useEffect } from 'react';
import { ActivityBar } from './ActivityBar';
import { ViewSidebar } from './ViewSidebar';
import { MiddlePanel } from './MiddlePanel';
import { SessionLauncher } from '../im/SessionLauncher';
import { ipc } from '../../ipc/client';
import { useUiStore, SIDEBAR_VIEWS, type SidebarViewKey } from '../../stores/ui.store';
import { useSessionStore } from '../../stores/session.store';
import { useAgentStore } from '../../stores/agent.store';
import { useWorkspaceStore } from '../../stores/workspace.store';

export function MainLayout() {
  const loadSessions = useSessionStore((s) => s.loadSessions);
  const loadMembers = useAgentStore((s) => s.loadMembers);
  const loadDefinitions = useAgentStore((s) => s.loadDefinitions);
  const loadTeams = useAgentStore((s) => s.loadTeams);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const sessionLauncher = useUiStore((s) => s.sessionLauncher);
  const closeSessionLauncher = useUiStore((s) => s.closeSessionLauncher);

  // 会话首屏预载（范围化）：workspace 就绪后带 id 拉取，ws 切换时自然重载；
  // 无 workspace 时短路（无参调用会走主进程 listAllSessions 跨全仓，
  // 最近活跃会话置顶覆盖正确加载——重启激活分歧缺陷2回归锁）。
  // RoomList 挂载时同源重复拉取由 loadSessions 的保留选中语义幂等收敛。
  useEffect(() => {
    if (activeWorkspaceId) void loadSessions(activeWorkspaceId);
  }, [activeWorkspaceId, loadSessions]);

  // 冷启动主动加载 members：RoomList 新建房间的邀请候选消费它——
  // 此前仅在 onRuntimeChanged 推送时加载，重启后直接新建房间会看到空邀请列表，
  // 切到 Agent 视图（MembersPanel 挂载加载）再切回才恢复。
  // definitions 必须同载：useBotNameMap 需 members ∧ definitions 双源才能映射
  // 配置名，此前仅 AddAgentDialog 打开才加载 → 作者位退化为内部 ID（CFO 走查 D3）。
  // loadDefinitions 带 activeWorkspaceId（插件总闸，2026-12-05 设计 R6）：清单仍是全量定义，
  // 工作空间只决定每条定义的 unavailableReason 标注——选择类界面（候选列表）据它剔除
  // 所属插件在本工作空间停用的智能体；不带工作空间时主进程不附这个键。
  // loadTeams 同载（2026-12-14 Task 7）：保证冷启动直接在会话列表右键克隆团队会话时团队清单已就绪，
  // 且切换工作空间时同步刷新团队列表，不残留上一工作空间数据。
  useEffect(() => {
    if (activeWorkspaceId) {
      void loadMembers(activeWorkspaceId);
      void loadDefinitions(activeWorkspaceId);
      void loadTeams(activeWorkspaceId);
    }
  }, [activeWorkspaceId, loadMembers, loadDefinitions, loadTeams]);

  // 主进程在 agent 运行态变化（自动恢复完成/启停）时通知，重新加载 assignments，
  // 让 assignment.lastRunning 反映最新状态
  useEffect(() => {
    const cleanup = ipc.agent.onRuntimeChanged(() => {
      const ws = useWorkspaceStore.getState().getActive();
      if (ws) void loadMembers(ws.id);
    });
    return cleanup;
  }, [loadMembers]);

  // 资源创建六工具 Task 8：资源域写操作推送（resource:changed）→ 成员 + 团队
  // 重拉（agent 经工具创建/安装后各消费面即时刷新；幂等订阅，MainLayout 常驻
  // ——库页挂载点只在 ResourceLibraryView，成员/团队消费面是全局的）
  useEffect(() => {
    useAgentStore.getState().initResourceChanged();
  }, []);

  // 全局快捷键（preventDefault 阻止浏览器默认行为）：
  //   - Ctrl/Cmd+B：折叠/展开当前视图侧边栏（v2.2 按视图独立，无侧边栏视图 no-op）；
  //   - Ctrl/Cmd+N：切回 im 视图并以居中偏上方式打开统一会话发起器（spec 2026-12-14 §3.1）。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'b' || e.key === 'B')) {
        e.preventDefault();
        const { activeView, toggleSidebar } = useUiStore.getState();
        if ((SIDEBAR_VIEWS as readonly string[]).includes(activeView)) {
          toggleSidebar(activeView as SidebarViewKey);
        }
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        (e.key === 'n' || e.key === 'N') &&
        !e.shiftKey &&
        !e.altKey
      ) {
        if (e.isComposing) return;
        // 模态弹窗打开时不切视图、不劫持快捷键（I-2）
        if (document.querySelector('[role="dialog"][aria-modal="true"]') !== null) {
          return;
        }
        e.preventDefault();
        const { sessionLauncher: currentLauncher, setActiveView, openSessionLauncher } =
          useUiStore.getState();
        // 发起器已打开时保留既有锚点与分组上下文，不覆盖为居中空上下文（I-2）
        if (currentLauncher.open) {
          const searchInput = document.querySelector<HTMLInputElement>(
            '[data-testid="session-launcher"] input[type="text"]',
          );
          searchInput?.focus();
          return;
        }
        setActiveView('im');
        openSessionLauncher({ anchorRect: null });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className="flex flex-1 min-h-0 overflow-hidden bg-canvas">
      <ActivityBar />
      <ViewSidebar />
      <MiddlePanel />
      <SessionLauncher
        open={sessionLauncher.open}
        anchorRect={sessionLauncher.anchorRect}
        targetGroupId={sessionLauncher.targetGroupId}
        targetGroupName={sessionLauncher.targetGroupName}
        onClose={closeSessionLauncher}
      />
    </div>
  );
}
