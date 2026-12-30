// renderer/src/components/layout/MiddlePanel.tsx
// 中间面板：根据 activeView 渲染主区内容。
// P2 Task 3：im/files 的内嵌 ResizableSidebar 移除——RoomList/FileTree 由
// ViewSidebar 统一承载，本组件只负责各视图的主区。
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Folder, Plus } from 'lucide-react';
import { useUiStore } from '../../stores/ui.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useSessionStore } from '../../stores/session.store';
import { Button } from '../ui/Button';
import { CodeEditor } from '../editor/CodeEditor';
import { MessageList } from '../im/MessageList';
import { MentionInput } from '../im/MentionInput';
import { HumanRequestPanel } from '../im/HumanRequestPanel';
import { MembersPanel } from '../im/MembersPanel';
import { RoomToolBudgetBadge } from '../im/RoomToolBudgetBadge';
import { ExportChatButton } from '../im/ExportChatButton';
import { TaskProgressButton } from '../im/TaskProgressButton';
import { InFlightPanel } from '../im/InFlightPanel';
import { SessionTargetCapsule } from '../im/SessionTargetCapsule';
import { SessionModelChip } from '../im/SessionModelChip';
import { RemoteSessionPill } from '../im/RemoteSessionPill';
import { RightDock } from './RightDock';
import { boardOrigins } from '../../lib/board';
import { isLocalExecution } from '../../lib/is-local-execution';
import { isRemoteSession } from '../../lib/remote-session';
import { useHubStore } from '../../stores/hub.store';
import { useHumanStore } from '../../stores/human.store';
import { useTaskStore } from '../../stores/task.store';
import { ipc } from '../../ipc/client';
import type { TaskRow } from '../../ipc/types';
import { AgentsView } from '../agent/AgentsView';
import { SettingsView } from '../settings/SettingsView';
import { ResourceLibraryView } from '../resource-library/ResourceLibraryView';
import { TaskBoardView } from '../task-board/TaskBoardView';
import { WorkgroupView } from '../workgroup/WorkgroupView';
import { CreateWorkspaceDialog } from '../workspace/CreateWorkspaceDialog';
import { EmptyState } from '../ui/EmptyState';
import { SidebarRestoreButton } from './SidebarRestoreButton';
// v2.7 Task 8：浏览器侧栏 chrome（占位区由主进程 WebContentsView 叠加渲染）
import { PanelPageView } from '../plugins/PanelPageView';

/**
 * 本机执行待验收轻提示（D1-C / D4-B，2026-11-19）：本机 manual 任务提交后
 * 会话不弹跨节点验收卡（excludeKinds 排除），但「待验收」必须有可发现入口——
 * 一条系统级 notice，点击直达看板任务详情（验收通过 / 打回）。auto 任务
 * （巡检）提交即收口，不产生 pending acceptance，自然不显示。
 */
function LocalAcceptanceNotice({ sessionId, taskId }: { sessionId: string; taskId: string }): React.JSX.Element | null {
  const rows = useHumanStore((s) => s.pendingBySession.get(sessionId));
  const pendingAcceptance = (rows ?? []).some((r) => r.kind === 'acceptance' && r.status === 'pending');
  if (!pendingAcceptance) return null;
  return (
    <div
      className="shrink-0 border-t border-subtle bg-surface-1 px-4 py-2"
      data-testid="local-acceptance-notice"
    >
      <div className="flex items-center gap-2 rounded-[10px] border border-subtle border-l-2 border-l-status-warning bg-surface-1 px-3 py-2 text-xs text-secondary">
        <span className="text-primary">已提交验收</span>
        <span>交付等待裁决（本机任务不在会话内裁决）</span>
        <button
          type="button"
          className="ml-auto shrink-0 rounded-md border border-subtle px-2.5 py-1 text-xs text-accent-300 hover:bg-surface-3"
          onClick={() => {
            useUiStore.getState().setActiveView('tasks');
            useTaskStore.getState().setSelectedTaskId(taskId);
          }}
        >
          前往看板裁决 →
        </button>
      </div>
    </div>
  );
}

/** 本机任务执行会话的人工请求排除面（2026-11-19）：验收卡不出现——裁决归看板 */
const LOCAL_TASK_EXCLUDED_KINDS = ['acceptance'] as const;

/**
 * 底部悬浮层（2026-12-29 底部整宽渐变）：承载人工请求面板 + 输入面，绝对定位在会话
 * 主体底部；自身不拦截指针（透明区域可点穿到消息列表），子内容各自 pointer-events-auto。
 * 高度变化经 ResizeObserver 写进父级 CSS 变量 --composer-overlay-height，供消息列表
 * 底部占位使用（最后一条消息滚到底时停在输入卡片上方）。jsdom 无布局时回落 106px
 * （输入卡片 90 + 上下各 16px 留白）。
 */
function ComposerOverlay({ children }: { children: ReactNode }) {
  const overlayRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    const host = overlay?.parentElement;
    if (overlay === null || host == null) return;
    const apply = (): void => {
      const height = overlay.getBoundingClientRect().height || overlay.offsetHeight || 122;
      host.style.setProperty('--composer-overlay-height', `${Math.ceil(height)}px`);
    };
    apply();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(apply);
    observer.observe(overlay);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      ref={overlayRef}
      data-testid="composer-overlay"
      className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-col"
    >
      {children}
    </div>
  );
}

export function MiddlePanel() {
  const activeView = useUiStore((s) => s.activeView);
  const workspace = useWorkspaceStore((s) => s.getActive());
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sessions = useSessionStore((s) => s.sessions);
  // 当前会话已加载消息数（undefined 表示消息尚未拉取完成，防空会话胶囊误闪可切态）
  const loadedMessageCount = useSessionStore((s) =>
    s.activeSessionId ? s.messagesBySession.get(s.activeSessionId)?.length : undefined,
  );
  const [showMembers, setShowMembers] = useState(false);
  // 0-ws 兜底引导的新建对话框开关（T2：Dialog 形态取代嵌入表单）
  const [wsDialogOpen, setWsDialogOpen] = useState(false);
  // 2026-11-19 任务会话形态分流 + 2026-12-26 远端会话统一（任务 11）：远端绑定会话
  //（remote 投影在场）与普通会话同构（MessageList + 输入框）；未绑定的 out 会话
  //（hub 离线补不了绑定、或绑定回填之前建的）渲染居中过渡提示——旧远端面板
  // 已随旧帧面板下线。判定键 = remote 投影（不再看委派路由）。
  // 判定 needs 本节点 id（localExecution）→ hub status 快照缺时兜底拉一次
  const hubStatus = useHubStore((s) => s.status);
  const activeSessionKind = useSessionStore((s) => s.sessions.find((x) => x.id === s.activeSessionId)?.kind ?? null);
  // 任务行按 executionSessionId 精确直查（archived:'all'）——不依赖 task.store
  // 看板数据源（含来源过滤/归档排除；循环实例验收即归档，看板 store 里没有，
  // 2026-11-19 实测：依赖它会让归档实例会话全部误走远端面板）。
  // undefined = 反查未返回（评审小项 ⑦）：判定落定前不判「未绑定」——
  // MessageList 照常渲染、只压住未绑定提示（评审修复 N-5：中性占位形态已删，
  // 防本机任务会话互切把列表卸载重挂）
  const [executionTask, setExecutionTask] = useState<TaskRow | null | undefined>(undefined);
  useEffect(() => {
    // 不以会话 kind 为前提（2026-11-19 实机）：任务可绑「指定会话」执行，会话
    // kind 是 chat——以 kind 设闸会让这类执行会话查不到任务、验收卡漏排除。
    // 每次切会话一次轻量反查（无关联任务返回空数组）。
    if (!activeSessionId) {
      setExecutionTask(null);
      return;
    }
    let cancelled = false;
    setExecutionTask(undefined);
    // 关联任务只认非派发任务（派发链摘出任务看板 P3）：派发链的执行会话就是本会话，而本查询
    // 取最旧一行——不过滤会把派发链当关联任务，「前往看板裁决」就把派发 id 送进详情抽屉
    void ipc.task
      .list({ executionSessionId: activeSessionId, archived: 'all', origin: boardOrigins() })
      .then((rows) => {
        if (!cancelled) setExecutionTask(rows[0] ?? null);
      })
      .catch(() => {
        if (!cancelled) setExecutionTask(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId]);
  // 反查未返回，或返回的行还是上一个会话的（切换瞬间 render 先于 effect 的陈旧行）
  // → 判定未落定
  const executionLookupPending =
    activeSessionId !== null &&
    (executionTask === undefined ||
      (executionTask !== null && executionTask.executionSessionId !== activeSessionId));
  const localExecution = executionTask != null && isLocalExecution(executionTask, hubStatus?.nodeId ?? null);
  useEffect(() => {
    if (activeSessionKind !== 'task_execution' || hubStatus !== null) return;
    // hub 面板未挂载过（status 快照缺）时的兜底拉取——判定需要本节点 id
    void ipc.hub
      .getStatus()
      .then((st) => useHubStore.setState({ status: st }))
      .catch(() => undefined);
  }, [activeSessionKind, hubStatus]);

  // 切换会话时关闭成员浮层，避免新会话显示旧成员
  useEffect(() => {
    setShowMembers(false);
  }, [activeSessionId]);

  // 成员浮层键盘关闭路径（2026-12-25 删除输入框「成员」按钮后）：Escape 关闭；
  // 鼠标路径仍由透明遮罩点击关闭
  useEffect(() => {
    if (!showMembers) return undefined;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setShowMembers(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showMembers]);

  // 资源库视图（v1.7：原 marketplace 视图统一为资源库，三源合并）：浏览/搜索/安装 agent/mcp/skill，不需要 workspace 上下文
  if (activeView === 'marketplace') {
    return <ResourceLibraryView />;
  }

  // workgroups 视图（M2.1 T2）：工作组是节点级能力，不依赖工作空间——
  // 必须在 workspace 守卫之前分发（D2 治愈：新设备未建工作空间也能接入 hub）
  if (activeView === 'workgroups') {
    return <WorkgroupView />;
  }

  // settings 视图（M2.2 P2-8）：设置页不依赖工作空间（11 分类中 8 个为全局：
  // 模型服务/默认模型/会话设置/插件/外观/安全沙箱/momo-hub/关于）——分发必须
  // 先于 workspace 守卫，0-ws 态可进设置；workspace 级分类（记忆/浏览器/
  // 审计日志）由 SettingsView 内部占位提示（Git 策略 2026-11-09 下线）
  if (activeView === 'settings') {
    return <SettingsView />;
  }

  // 0-ws 主区引导（T2 改造，spec 2026-11-13 §4.3：嵌入表单退役——正常入口是
  // App 级 WorkspaceGate，此处仅防御性兜底；按钮 + Dialog 形态，取消语义成立）
  if (!workspace) {
    return (
      <div className="flex flex-1 items-center justify-center bg-canvas p-6">
        <div className="flex w-full max-w-md flex-col items-center gap-5">
          <EmptyState
            icon={Folder}
            title="创建或选择一个工作空间开始"
            description="工作空间是 agent 协作与文件沙箱的根目录；也可先在左侧活动栏进入「工作组」接入节点网络"
          />
          <Button
            type="button"
            onClick={() => setWsDialogOpen(true)}
          >
            <Plus size={14} strokeWidth={1.75} aria-hidden /> 新建工作空间
          </Button>
          {wsDialogOpen && (
            <CreateWorkspaceDialog
              onClose={() => {
                setWsDialogOpen(false);
                void useWorkspaceStore.getState().load();
              }}
            />
          )}
        </div>
      </div>
    );
  }

  // files 视图：文件树在 ViewSidebar，主区仅编辑器
  // min-w-0：CodeEditor 滚动容器的 flex 祖先——缺它时 tab 行 min-content 宽撑破布局（验收 D1）
  if (activeView === 'files') {
    return (
      <div className="flex-1 flex min-w-0">
        <CodeEditor />
      </div>
    );
  }

  // im 视图：会话列表在 ViewSidebar，主区 = 消息流 + 工具条 + 输入框 + 成员浮层（按需）
  if (activeView === 'im') {
    const activeSession = sessions.find((s) => s.id === activeSessionId);
    // 未绑定的委派跟踪会话（out 但 remote 投影缺——hub 离线补不了绑定等）：旧面板
    // 下线后仍要有东西可看——居中过渡提示 + 只读输入框（MentionInput 的
    // trackingReadOnly 分支按 summary.readOnly 承担）。
    // 关联反查落定前不判「未绑定」（评审小项 ⑦）——反查窗口内 MessageList
    // 照常渲染，只压住提示（评审修复 N-5：不再有中性占位形态）
    const legacyTracking =
      activeSession !== undefined &&
      activeSession.kind === 'task_execution' &&
      !executionLookupPending &&
      !localExecution &&
      !isRemoteSession(activeSession);
    // 会话请求面板（任务生命周期 v2 T22）：composer 上方唯一人工行动入口，未决时出现。
    // 普通会话、本地任务执行会话、远端绑定会话与未绑定跟踪会话一律挂载（旧远端面板的
    // footerSlot 承载已随面板下线）
    const humanRequestPanel = activeSessionId ? (
      <HumanRequestPanel
        sessionId={activeSessionId}
        // 本机执行会话（2026-11-19）：验收卡不出现——本地执行无跨节点交付
        // 审查语义，裁决在看板任务详情（TaskDetailPanel #21 accept/reject）；
        // 判定键 = 关联任务本机执行（而非 activeSession.kind——「指定会话」
        // 模式的任务跑在你手工建的 chat 会话里，kind 是 chat）；执行中的
        // tool_gate/question/manual_action 照常保留（执行交互）
        excludeKinds={localExecution ? LOCAL_TASK_EXCLUDED_KINDS : undefined}
      />
    ) : null;
    return (
      // relative：RunPanel 窄屏底部抽屉（absolute inset-x-0 bottom-0）的定位祖先
      <div className="relative flex-1 flex min-w-0">
        <div className="flex-1 flex flex-col min-w-0 relative">
          {/* 会话头部：会话名 + 对象胶囊/团队徽标 + 状态胶囊 + 模型芯片 + 工具上限徽标（收起时首位停靠恢复按钮） */}
          <div className="flex items-center gap-2 px-4 py-2 border-b border-subtle bg-surface-1">
            <SidebarRestoreButton />
            <span className="min-w-0 max-w-[46%] truncate text-sm text-primary">
              {activeSession ? activeSession.title : '未选择房间'}
            </span>
            {/* 空会话对象快切 / 有消息只读胶囊（spec 2026-12-14 §3.3；2026-12-24 起任务执行会话也由胶囊
                承载对象与所属团队——恒只读态，点击打开成员浮层：委派生成的执行会话里标题旁的标签可点）。
                只读跟踪等无成员无团队的会话由胶囊自身返回 null，不占位；远端绑定会话由胶囊渲染
                只读「节点 · 工作空间」形态（任务 11，设计 §9 第 1 项） */}
            {activeSession && (
              <SessionTargetCapsule
                session={activeSession}
                loadedMessageCount={loadedMessageCount}
                // != null：反查未返回（undefined）不算已关联——空会话的可切判定
                // 不因反查在途误锁（评审小项 ⑦ 的同窗口口径）
                hasLinkedTask={executionTask != null || activeSession.taskId !== null}
                onOpenMembers={() => setShowMembers(true)}
              />
            )}
            {/* 远端连接状态胶囊（任务 11，设计 §9 第 2 项；前身旧状态内联已下线）：
                仅远端绑定会话渲染——在线「实时」/ 离线「已断开 · 重连后恢复」 */}
            {activeSession && isRemoteSession(activeSession) && <RemoteSessionPill session={activeSession} />}
            {/* 会话临时模型入口（spec 2026-12-15 §9.3；2026-12-24 负责人反馈起本地任务执行会话同样渲染）：
                对象胶囊右侧的带边框芯片——普通会话与本地任务执行会话都出；远端绑定会话出只读芯片
                （显示对端主智能体的模型，SessionModelChip 自身的远端分支，任务 11）；
                没有成员时芯片自身返回 null。胶囊在空会话才能换对象（仅普通会话），芯片任何时候可用 */}
            {activeSession && !activeSession.readOnly && (
              <SessionModelChip session={activeSession} />
            )}
            <span className="flex-1" />
            {/* 本机车道 / 预算数据（任务 12，设计 §7.7）：远端绑定会话不渲染——
                预算徽标与在途面板读的都是本机运行时的车道与配额，远端会话没有
                这些数据；导出按钮与任务进度入口照常 */}
            {activeSessionId && !isRemoteSession(activeSession) && (
              <RoomToolBudgetBadge sessionId={activeSessionId} />
            )}
            {activeSessionId && <ExportChatButton sessionId={activeSessionId} />}
            {activeSessionId && <TaskProgressButton sessionId={activeSessionId} />}
            {/* P2-D：在途子任务面板入口（2s 轮询 + 单链取消，spec 2026-10-13 §9）——远端会话不渲染 */}
            {activeSessionId && !isRemoteSession(activeSession) && <InFlightPanel sessionId={activeSessionId} />}
          </div>
          {localExecution && executionTask !== null && activeSessionId ? (
            <LocalAcceptanceNotice sessionId={activeSessionId} taskId={executionTask.id} />
          ) : null}
          {/* 未绑定的 out 会话（remote 投影缺）：过渡提示——绑定自动补齐后即转本地同款。
              关联反查窗口（含切换瞬间的陈旧行）照常渲染 MessageList——只压住未绑定提示，
              不让任务会话互切把列表卸载重挂（评审修复 N-5；中性占位形态已不存在，
              「确实既没有列表可显示也不是远端」的形态不存在） */}
          {legacyTracking && activeSession ? (
            <>
              <div
                data-testid="remote-session-unbound"
                className="flex min-h-0 flex-1 items-center justify-center px-6"
              >
                <p className="max-w-md text-center text-sm text-tertiary">
                  此委派会话尚未关联到执行节点，连接 momo-hub 后自动关联
                </p>
              </div>
              {humanRequestPanel}
              {/* 输入面：未绑定跟踪会话走 trackingReadOnly 只读占位 */}
              <MentionInput />
            </>
          ) : (
            <>
              {/* 会话主体：消息列表铺满整列，输入面与请求面板悬浮在底部（2026-12-29 底部
                  整宽渐变）；列表底部占位跟随 --composer-overlay-height，最后一条消息滚到底
                  时停在输入卡片上方，滚动过程中消息可进入底部渐变区域 */}
              <div data-testid="chat-body" className="relative flex-1 min-h-0">
                <div className="absolute inset-0 flex flex-col">
                  <MessageList />
                </div>
                <ComposerOverlay>
                  {humanRequestPanel !== null && (
                    <div className="pointer-events-auto">{humanRequestPanel}</div>
                  )}
                  <MentionInput />
                </ComposerOverlay>
              </div>
            </>
          )}
          {showMembers && activeSessionId && (
            <>
              {/* 透明 backdrop：点击关闭浮层（仅覆盖 chat 列，不影响 RoomList） */}
              <div
                className="absolute inset-0 z-20"
                onClick={() => setShowMembers(false)}
                data-testid="members-backdrop"
              />
              <MembersPanel />
            </>
          )}
        </div>
        {/* UX rev2 ④：右侧单一 Dock（浏览器 + 运行共用——Tab 条切换，宽度/
            折叠 Dock 级；原 RunPanel + BrowserSidebar 同级兄弟装配退役） */}
        <RightDock workspaceId={workspace.id} />
      </div>
    );
  }

  // agents 视图：Tab 容器（本工作空间 / Agent 库）
  if (activeView === 'agents') {
    return <AgentsView />;
  }

  // tasks 视图：任务看板（D 子系统 D7）——筛选/列表在 ViewSidebar，主区 = 状态栏 + 详情
  if (activeView === 'tasks') {
    return (
      <div className="flex-1 flex flex-col overflow-hidden">
        <TaskBoardView workspaceId={workspace.id} />
      </div>
    );
  }

  // plugin 视图（工作空间维度 v1.1）：插件 page 面板的主区独立页面
  if (activeView === 'plugin') {
    return <PanelPageView />;
  }

  // 兜底（所有 ViewKey 已在上方分支处理，理论上不可达）
  return (
    <div className="flex flex-1 items-center justify-center bg-canvas">
      <p className="text-sm text-tertiary">未知视图</p>
    </div>
  );
}
