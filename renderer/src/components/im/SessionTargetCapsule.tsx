// renderer/src/components/im/SessionTargetCapsule.tsx
//
// 空会话顶栏对象胶囊快切（spec 2026-12-14 §3.3，Task 6）：
//   - 普通会话与任务执行会话都展示（2026-12-24 负责人反馈：任务委派生成的会话标题旁的标签要能点开
//     成员列表）。任务执行会话恒为只读态（canSwitch 要求 kind === 'chat'），点击调 onOpenMembers；
//     远端绑定会话渲染只读「节点 · 工作空间」胶囊（任务 11，设计 §9 第 1 项，在无成员早退之前）；
//     其余无成员无团队的会话仍返回 null；
//   - 可切换态：kind === 'chat' && !readOnly && lastMessageAt === null && loadedMessageCount === 0
//     （以已加载消息数与 lastMessageAt 双重判定，防消息拉取中误闪切换态）；
//     末尾带 ChevronDown，点击按按钮锚点展开单选版 SessionLauncher(mode="switch")，
//     选中任意可用智能体 / 团队 / 临时组合后调 session.store.updateSessionTarget 原地替换目标；
//   - 只读态：去掉 ChevronDown，保留轻量只读展示（挂团保留团队名与所属团队 title，单成员显示
//     emoji + 名称，无团多人显示叠放头像 + leaderName 等 N 人），点击打开右侧成员浮层。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Bot, ChevronDown, Monitor, Users } from 'lucide-react';
import type { CollabTarget, SessionMemberInfo, SessionSummary } from '../../ipc/types';
import { cn } from '../../lib/cn';
import { isRemoteSession, shortNodeId } from '../../lib/remote-session';
import { targetKeyOf } from '../../lib/session-launcher-prefs';
import { useSessionStore } from '../../stores/session.store';
import { useUiStore } from '../../stores/ui.store';
import { SessionLauncher } from './SessionLauncher';

export interface SessionTargetCapsuleProps {
  session: SessionSummary;
  /** 当前会话已加载消息数（undefined 表示消息尚未拉取完成，保守视为不可切） */
  loadedMessageCount: number | undefined;
  /** 是否已关联看板任务（如「指定会话」执行任务），关联后禁止更换成员（Minor #1） */
  hasLinkedTask?: boolean;
  /** 只读态点击打开右侧成员浮层 */
  onOpenMembers: () => void;
}

interface AnchorRect {
  left: number;
  top: number;
  bottom: number;
  right: number;
}

/** 推导当前会话对应的规范化 TargetKey，供 switch 发起器高亮勾选当前项 */
function deriveCurrentTargetKey(session: SessionSummary): string | null {
  if (session.teamId) {
    return targetKeyOf({ kind: 'team', teamId: session.teamId });
  }
  const members = session.members ?? [];
  if (members.length === 0) return null;
  if (members.length === 1) {
    return targetKeyOf({ kind: 'agent', instanceId: members[0]!.instanceId });
  }
  const leader = members.find((m) => m.isLeader) ?? members[0]!;
  return targetKeyOf({
    kind: 'members',
    instanceIds: members.map((m) => m.instanceId),
    leaderInstanceId: leader.instanceId,
  });
}

/** 选取无团多人胶囊的前 2 枚叠放头像成员（leader 排首位） */
function pickStackedMembers(
  members: readonly SessionMemberInfo[],
  leader: SessionMemberInfo,
): SessionMemberInfo[] {
  const rest = members.filter((m) => m.instanceId !== leader.instanceId);
  return [leader, ...rest].slice(0, 2);
}

export function SessionTargetCapsule({
  session,
  loadedMessageCount,
  hasLinkedTask = false,
  onOpenMembers,
}: SessionTargetCapsuleProps): ReactElement | null {
  const updateSessionTarget = useSessionStore((s) => s.updateSessionTarget);
  const globalLauncherOpen = useUiStore((s) => s.sessionLauncher.open);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [anchorRect, setAnchorRect] = useState<AnchorRect | null>(null);

  // spec §3.3 精确双判定：消息未拉取（undefined）、已有消息、lastMessageAt 非空、委派只读或已关联任务均不可切换
  const canSwitch =
    session.kind === 'chat' &&
    !session.readOnly &&
    !hasLinkedTask &&
    session.lastMessageAt === null &&
    loadedMessageCount === 0;

  // 会话切换或从空态转为有消息时自动收起浮层，避免对已过期目标提交替换
  useEffect(() => {
    if (!canSwitch) {
      setOpen(false);
    }
  }, [canSwitch]);

  useEffect(() => {
    setOpen(false);
  }, [session.id]);

  // 全局新建会话发起器打开时收起局部快切浮层，避免双浮层叠加抢夺 Enter/Esc（I-2）
  useEffect(() => {
    if (globalLauncherOpen) {
      setOpen(false);
    }
  }, [globalLauncherOpen]);

  const currentTargetKey = useMemo(() => deriveCurrentTargetKey(session), [session]);

  const handleClose = useCallback(() => {
    setOpen(false);
  }, []);

  const handlePickTarget = useCallback(
    async (target: CollabTarget): Promise<boolean> => {
      const ok = await updateSessionTarget(session.id, target);
      if (ok) {
        // 仅当目标会话仍为当前激活会话时把焦点交回输入框（Minor #4）
        useSessionStore.setState((s) =>
          s.activeSessionId === session.id ? { inputFocusTick: s.inputFocusTick + 1 } : {},
        );
      }
      return ok;
    },
    [session.id, updateSessionTarget],
  );

  const members = session.members ?? [];
  const hasTeam = Boolean(session.teamName);

  // 远端绑定会话（远端会话 · 步 1 任务 11，设计 §9 第 1 项）：只读胶囊「{节点名} · {工作空间名}」——
  // 对端成员不在本地账本（members 是本地镜像、通常为空），不参与可切判定、不走下方的
  // 团队 / 成员形态。定值：Monitor 12、border-subtle、bg-surface-2、text-secondary、12px、
  // 高 24（h-6）、圆角 6（rounded-md）、gap 6（gap-1.5）、px 8（px-2）；无下拉箭头；
  // 点击打开成员浮层，不调 updateSessionTarget（对端成员不可换）。
  // 必须渲染在「无团队且无成员」的早退之前——远端会话正是这个形态。
  if (isRemoteSession(session)) {
    const remote = session.remote ?? null;
    const nodeLabel =
      remote?.nodeName ??
      (remote?.nodeId !== null && remote?.nodeId !== undefined ? shortNodeId(remote.nodeId) : '未知节点');
    return (
      <button
        type="button"
        data-testid="session-target-capsule"
        data-switchable="false"
        title={`运行在节点「${nodeLabel}」的工作空间「${remote?.workspaceName ?? ''}」（点击查看会话成员）`}
        onClick={onOpenMembers}
        className="inline-flex h-6 max-w-[240px] shrink-0 items-center gap-1.5 rounded-md border border-subtle bg-surface-2 px-2 text-xs whitespace-nowrap text-secondary transition-colors hover:bg-surface-3 hover:text-primary"
      >
        <Monitor size={12} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
        <span className="min-w-0 truncate">
          {nodeLabel} · {remote?.workspaceName ?? ''}
        </span>
      </button>
    );
  }

  // 无团队且无成员的不可切换会话不渲染空胶囊（避免存量空成员会话出现占位标签）
  if (!hasTeam && members.length === 0 && !canSwitch) {
    return null;
  }

  const leader = members.length > 0 ? (members.find((m) => m.isLeader) ?? members[0]!) : null;
  const stackedMembers = leader && members.length > 1 ? pickStackedMembers(members, leader) : [];

  const tooltip = hasTeam
    ? `所属团队：${session.teamName}（本会话内的 agent 可使用团队附加能力）`
    : members.length === 1
      ? `${members[0]!.agentName}（${canSwitch ? '点击切换会话对象' : '点击查看会话成员'}）`
      : leader
        ? `${leader.agentName} 等 ${members.length} 人（${canSwitch ? '点击切换会话对象' : '点击查看会话成员'}）`
        : '点击切换会话对象';

  const handleClick = (): void => {
    if (!canSwitch) {
      onOpenMembers();
      return;
    }
    if (open) {
      setOpen(false);
      return;
    }
    const rect = buttonRef.current?.getBoundingClientRect();
    setAnchorRect(
      rect
        ? { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right }
        : null,
    );
    setOpen(true);
  };

  const isExpanded = open && canSwitch;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid="session-target-capsule"
        data-switchable={canSwitch ? 'true' : 'false'}
        title={tooltip}
        aria-haspopup={canSwitch ? 'dialog' : undefined}
        aria-expanded={canSwitch ? isExpanded : undefined}
        onClick={handleClick}
        className={cn(
          'inline-flex h-6 max-w-[240px] shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs whitespace-nowrap transition-colors',
          isExpanded
            ? 'border-focus bg-surface-1 text-primary'
            : hasTeam
              ? 'border-accent-500/40 bg-surface-2 font-medium text-accent-600 hover:bg-surface-3 dark:text-accent-300'
              : 'border-subtle bg-surface-2 text-secondary hover:bg-surface-3 hover:text-primary',
        )}
      >
        {hasTeam ? (
          <>
            <Users
              size={12}
              strokeWidth={1.75}
              className="shrink-0 text-accent-600 dark:text-accent-300"
              aria-hidden
            />
            <span className="min-w-0 truncate">{session.teamName}</span>
          </>
        ) : members.length === 1 ? (
          <>
            {members[0]!.iconEmoji ? (
              <span className="shrink-0 text-[13px] leading-none" aria-hidden>
                {members[0]!.iconEmoji}
              </span>
            ) : (
              <Bot
                size={12}
                strokeWidth={1.75}
                className="shrink-0 text-accent-600 dark:text-accent-300"
                aria-hidden
              />
            )}
            <span className="min-w-0 truncate">{members[0]!.agentName}</span>
          </>
        ) : leader ? (
          <>
            <span className="inline-flex shrink-0 items-center" aria-hidden>
              {stackedMembers.map((m, idx) => (
                <span
                  key={m.instanceId}
                  className={cn(
                    'inline-flex h-4 w-4 items-center justify-center rounded-full border border-subtle bg-surface-1 text-[10px] leading-none',
                    idx > 0 && '-ml-1.5',
                  )}
                >
                  {m.iconEmoji ? (
                    m.iconEmoji
                  ) : (
                    <Bot
                      size={10}
                      strokeWidth={1.75}
                      className="shrink-0 text-accent-600 dark:text-accent-300"
                    />
                  )}
                </span>
              ))}
            </span>
            <span className="min-w-0 truncate">
              {leader.agentName} 等 {members.length} 人
            </span>
          </>
        ) : (
          <>
            <Bot size={12} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
            <span className="min-w-0 truncate">选择会话对象</span>
          </>
        )}

        {canSwitch && (
          <ChevronDown
            size={12}
            strokeWidth={1.75}
            data-testid="capsule-chevron"
            className="shrink-0 text-tertiary"
            aria-hidden
          />
        )}
      </button>

      {isExpanded && (
        <SessionLauncher
          open
          mode="switch"
          anchorRect={anchorRect}
          currentTargetKey={currentTargetKey}
          onPickTarget={handlePickTarget}
          onClose={handleClose}
        />
      )}
    </>
  );
}
