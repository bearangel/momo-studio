// renderer/src/components/im/SessionSidebarHeader.tsx
//
// 会话侧边栏顶栏入口（spec 2026-12-14 §3.1，Task 5）：
//   左主按钮「+ 新建会话（⌘N / Ctrl+N）」：量取按钮锚点矩形，经 ui.store 打开统一发起器
//     （全局唯一 <SessionLauncher> 挂载在 MainLayout 根，不受侧边栏收起影响）。
//   右紧凑 ⚡ 快捷按钮：1 击直达工作空间默认智能体——
//     - 已设且可用 → 动态 title 展示智能体名，免弹窗直达 createQuickSession；
//     - 未设或默认所属插件已停用 → 弹 DefaultAgentPickerDialog（选成员→设默认→onContinue 建会）；
//     - store needsDefaultAgent（NO_DEFAULT_AGENT 错误态，如默认智能体被移出/后端判停用）同样触发 Picker。
//
// T13 移交约定：Picker 在其 try 块内调用 onContinue 且不 await——消费方（本组件）
// 必须自行 catch 自己的错误，否则会成为未处理 rejection / 被 Picker 误显示。
import { useEffect, useMemo, useState, type MouseEvent } from 'react';
import { Bolt, Plus } from 'lucide-react';
import { availableMembers } from '../../lib/member-status';
import { isMac } from '../../lib/platform';
import { useAgentStore } from '../../stores/agent.store';
import { useSessionStore } from '../../stores/session.store';
import { useUiStore } from '../../stores/ui.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { DefaultAgentPickerDialog } from './DefaultAgentPickerDialog';

export function SessionSidebarHeader() {
  const workspace = useWorkspaceStore((s) => s.getActive());
  const members = useAgentStore((s) => s.members);
  const createQuickSession = useSessionStore((s) => s.createQuickSession);
  const needsDefaultAgent = useSessionStore((s) => s.needsDefaultAgent);
  const openSessionLauncher = useUiStore((s) => s.openSessionLauncher);

  const [pickerOpen, setPickerOpen] = useState(false);

  const shortcutLabel = isMac() ? '⌘N' : 'Ctrl+N';
  const defaultAgentId = workspace?.defaultAgentInstanceId ?? null;

  // 插件总闸：只从 availableMembers 中匹配默认智能体，不暴露已停用插件智能体名
  const availMembers = useMemo(() => availableMembers(members), [members]);
  const defaultAvailableMember = useMemo(
    () => (defaultAgentId ? availMembers.find((m) => m.instanceId === defaultAgentId) : undefined),
    [availMembers, defaultAgentId],
  );
  // 成员清单已含该默认智能体但被可用过滤器剔除 → 已知插件停用，点击 ⚡ 直接弹选择弹窗
  const defaultKnownUnavailable = useMemo(
    () =>
      defaultAgentId !== null &&
      members.some((m) => m.instanceId === defaultAgentId) &&
      defaultAvailableMember === undefined,
    [defaultAgentId, members, defaultAvailableMember],
  );

  const quickTitle = defaultAvailableMember
    ? `快速会话：直达「${defaultAvailableMember.agentName}」`
    : '快速会话：直达默认智能体（未设置时先选择）';

  // needsDefaultAgent 错误态触发：effect 按标志翻转触发，挂载时标志为真同样触发；标志在
  // 下次 createQuickSession 开始时、以及选择弹窗被取消时（onClose → clearNeedsDefaultAgent）
  // 复位——只靠前者的话，取消后重进会话视图（本组件重挂）会再弹一次
  useEffect(() => {
    if (needsDefaultAgent) setPickerOpen(true);
  }, [needsDefaultAgent]);

  const handleOpenLauncher = (e: MouseEvent<HTMLButtonElement>): void => {
    const rect = e.currentTarget.getBoundingClientRect();
    openSessionLauncher({
      anchorRect: {
        left: rect.left,
        top: rect.top,
        bottom: rect.bottom,
        right: rect.right,
      },
    });
  };

  const handleQuick = async (): Promise<void> => {
    if (!workspace) return;
    if (workspace.defaultAgentInstanceId && !defaultKnownUnavailable) {
      // 已设默认且未已知停用 → 免弹窗直达（spec §3.1）；错误由 store 内部消化（返回 false）
      await createQuickSession(workspace.id);
    } else {
      setPickerOpen(true);
    }
  };

  const handlePickerContinue = async (): Promise<void> => {
    if (!workspace) return;
    // 先关弹窗再建会：消费方错误不影响 Picker 展示
    setPickerOpen(false);
    try {
      await createQuickSession(workspace.id);
    } catch (err) {
      // 自 catch（T13 移交）：store action 异常不外溢为未处理 rejection
      console.error('快速会话创建失败:', err);
    }
  };

  return (
    <div className="flex gap-1.5 m-2 shrink-0">
      <button
        type="button"
        aria-label="新建会话"
        title={`新建会话 (${shortcutLabel})`}
        onClick={handleOpenLauncher}
        className="flex-1 min-w-0 h-[30px] pl-2.5 pr-2 rounded-md bg-surface-active text-accent-600 dark:text-accent-300 hover:opacity-90 transition-colors inline-flex items-center justify-between gap-1.5 text-xs font-medium"
      >
        <span className="inline-flex items-center gap-[5px] whitespace-nowrap">
          <Plus size={13} strokeWidth={1.75} className="shrink-0" aria-hidden />
          新建会话
        </span>
        <kbd className="shrink-0 whitespace-nowrap rounded border border-accent-500/25 bg-accent-500/15 px-[5px] py-px font-mono text-[10.5px] leading-[1.3] text-accent-600 dark:text-accent-300">
          {shortcutLabel}
        </kbd>
      </button>
      <button
        type="button"
        aria-label="快速会话"
        title={quickTitle}
        onClick={() => void handleQuick()}
        className="w-[30px] h-[30px] shrink-0 rounded-md border border-subtle bg-surface-2 text-secondary hover:bg-surface-3 hover:text-primary transition-colors inline-flex items-center justify-center"
      >
        <Bolt size={13} strokeWidth={1.75} className="shrink-0" aria-hidden />
      </button>

      {pickerOpen && workspace && (
        <DefaultAgentPickerDialog
          workspaceId={workspace.id}
          onContinue={() => void handlePickerContinue()}
          onClose={() => {
            setPickerOpen(false);
            // 取消即复位 store 标志：否则本组件随会话视图重挂时，上面的 effect 会再弹一次
            useSessionStore.getState().clearNeedsDefaultAgent();
          }}
        />
      )}
    </div>
  );
}
