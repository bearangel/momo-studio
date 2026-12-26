// 会话成员侧栏：显示当前选中会话的成员（agent 成员，SessionMemberInfo 三表 JOIN 产物）。
// v2.0 P1 Task 9：成员语义从 Matrix RoomMember 切换到 session_members——仅 agent 成员，
// leader 标识读 isLeader（建会快照）（不再查 assignments 反查）。
//
// v2.1 P2 Task 13：token 化——border-l/border-subtle + bg-surface-1 + shadow-lg；
// leader 徽标 👑 → lucide-react Crown（accent token 配色）。
//
// 插件总闸（spec 2026-12-05-plugin-master-switch-agents R6）：本面板是**管理面**——所属插件在
// 本工作空间停用的成员被挂起但仍保留在侧栏，徽标换成「插件已停用」（不是在线 / 离线）。
// 被挂起的成员保留 lastRunning = true（用户的在线意图），所以三态一律经 lib/member-status 判。
//
// 单成员换模型（spec 2026-12-15-member-session-model-override §9.6，定值见 §10）：宽 224 → 288px，
// 每个成员第二行是模型控件（有临时显示模型名 +「临时」；否则「跟随配置 + 模型名」；未配置显示「未配置」；
// 文案的唯一判定点在 lib/session-model-label），点击展开两级联动浮层——浮层经 portal 挂载、右缘对齐
// 该行第二行容器、整体向左展开（面板贴近窗口右缘；与确认过的预览截图一致）；底部固定一条
// 「N 个成员临时切换」+「全部恢复默认」（没有成员时禁用——空数组会被主进程拒）。
// 徽标文案「Leader」→「主智能体」（保留 Crown）。本面板是管理面：不可用成员的模型控件照常可点。
//
// 远端会话（任务 12，设计 §7.7）：只读列出对端智能体（remote.agents，队长在前）——
// 名字与头像与时间线同口径（任务 13a 前置小项 ②）：名字经 lib/remote-names 的
// remoteDisplayName（本机同 slug 成员的名字优先于对端给的 name），头像取本机同 slug
// 成员的 iconEmoji、取不到回落 Bot 图标；对端给的模型名照旧显示，没有模型控件、
// 没有「全部恢复默认」底条、没有空态；本机成员表对远端会话恒空，启动 / 停止 /
// 移除类控件不适用（本面板也不提供）。
import { useRef, useState, type ReactElement } from 'react';
import { Bot, ChevronDown, Cpu, Crown, RotateCcw } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import { useAgentStore } from '../../stores/agent.store';
import { cn } from '../../lib/cn';
import { remoteAvatarEmoji, remoteDisplayName, type LocalMemberInfo } from '../../lib/remote-names';
import { BADGE_TONE_CLASSES } from '../ui/Badge';
import { memberStatus, UNAVAILABLE_LABEL } from '../../lib/member-status';
import {
  effectiveModelRef,
  modelLineState,
  NO_MODEL_LABEL,
  resetLabelOf,
  type ModelRefLike,
} from '../../lib/session-model-label';
import { ModelCascadePopover } from './ModelCascadePopover';
import { TEMP_TAG_CLASS } from './SessionModelChip';
import { useModelOverride } from './useModelOverride';

export function MembersPanel(): ReactElement {
  const members = useSessionStore((s) => s.members);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const loadMembers = useSessionStore((s) => s.loadMembers);
  // 激活会话的 remote 投影（本地会话恒 null）——远端只读分支的判定键。
  // sessions 未载入的轻量语境按本地会话处理（?. 兜底）
  const remote = useSessionStore((s) =>
    s.activeSessionId === null ? null : s.sessions?.find((x) => x.id === s.activeSessionId)?.remote ?? null,
  );
  // 本机成员与定义（远端行的名字 / 头像解析数据源，lib/remote-names 同一份口径）；
  // 本地分支不消费这两个值——hooks 必须无条件调用，取值放在远端分支里
  const agentMembers = useAgentStore((s) => s.members);
  const definitions = useAgentStore((s) => s.definitions);
  const { apply: applyOverride, pending } = useModelOverride();
  const [openInstanceId, setOpenInstanceId] = useState<string | null>(null);
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  /** 各成员第二行容器（浮层的定位锚：右缘对齐它） */
  const lineRefs = useRef(new Map<string, HTMLDivElement>());

  const tempCount = members.filter((m) => modelLineState(m.sessionModel, m.configuredModel).kind === 'temp').length;

  /** 写入：没有激活会话就什么都不做（面板只在有激活会话时渲染，这里只是兜底） */
  const applyForMember = async (instanceIds: string[], model: ModelRefLike | null): Promise<boolean> =>
    activeSessionId === null ? false : applyOverride(activeSessionId, instanceIds, model);

  const toggleRow = (instanceId: string): void => {
    if (openInstanceId === instanceId) {
      setOpenInstanceId(null);
      return;
    }
    setAnchorEl(lineRefs.current.get(instanceId) ?? null);
    setOpenInstanceId(instanceId);
    // 无条件后台重拉当前会话成员（先渲染缓存、异步对齐）：空会话上删供应商会清掉临时行却不落提示行
    if (activeSessionId !== null) void loadMembers(activeSessionId);
  };

  // ── 远端会话：只读列出对端智能体（队长在前；面板壳与本地同款定值）─────────
  // 放在全部 hook 之后（rules of hooks）：远端分支不调任何写面 hook
  if (remote !== null) {
    const leadersFirst = [...remote.agents].sort((a, b) => Number(b.isLeader) - Number(a.isLeader));
    // 本机同 slug 成员的展示信息（名字与头像的「本机认识优先」半边）——解析口径
    // 与 lib/useBotNames 的 localOfSlug 同源：定义按 slug 命中后取成员的 emoji
    const localOfSlug = (slug: string): LocalMemberInfo | null => {
      const def = definitions.find((d) => d.slug === slug);
      if (def === undefined) return null;
      const member = agentMembers.find((m) => m.agentDefinitionId === def.id);
      if (member === undefined) return null;
      return { name: def.name, iconEmoji: member.iconEmoji };
    };
    return (
      <aside className="absolute right-0 top-0 bottom-0 z-30 flex w-72 flex-col border-l border-subtle bg-surface-1 shadow-lg">
        <div className="shrink-0 border-b border-subtle px-3 py-2 text-xs text-tertiary">
          成员（{remote.agents.length}）
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto" data-testid="members-panel-body">
          {leadersFirst.map((a) => {
            const displayName = remoteDisplayName(`remote-agent:${a.slug}`, remote, localOfSlug) ?? a.name;
            const emoji = remoteAvatarEmoji(`remote-agent:${a.slug}`, remote, localOfSlug);
            return (
              <div key={a.slug} data-testid="member-row" className="px-3 py-2 text-sm text-secondary">
                <div className="flex items-center gap-2">
                  <span className="shrink-0">
                    {emoji !== null ? (
                      emoji
                    ) : (
                      <Bot size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
                    )}
                  </span>
                  <span className="truncate flex-1">{displayName}</span>
                  {a.isLeader && (
                    <span
                      data-testid="leader-badge"
                      className="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-accent-600 dark:text-accent-300"
                    >
                      <Crown size={10} strokeWidth={1.75} className="shrink-0" aria-hidden />
                      主智能体
                    </span>
                  )}
                </div>
                {/* 第二行：对端给的模型名（只读——没有控件、没有浮层；对端未配置 → 「未配置」，
                    与本地行的 NO_MODEL_LABEL 同一份文案） */}
                <div className="mt-1 flex pl-5">
                  <span className="inline-flex items-center gap-1 text-xs text-tertiary">
                    <Cpu size={12} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
                    <span className="min-w-0 truncate">{a.modelName ?? NO_MODEL_LABEL}</span>
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </aside>
    );
  }

  return (
    <aside className="absolute right-0 top-0 bottom-0 z-30 flex w-72 flex-col border-l border-subtle bg-surface-1 shadow-lg">
      <div className="shrink-0 border-b border-subtle px-3 py-2 text-xs text-tertiary">成员（{members.length}）</div>
      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="members-panel-body">
        {members.map((m) => {
          const status = memberStatus(m);
          const state = modelLineState(m.sessionModel, m.configuredModel);
          const isOpen = openInstanceId === m.instanceId;
          const label = state.kind === 'unconfigured' ? NO_MODEL_LABEL : state.modelName;
          return (
            <div key={m.instanceId} data-testid="member-row" className="px-3 py-2 text-sm text-secondary">
              <div className="flex items-center gap-2">
                <span className="shrink-0">{m.iconEmoji ?? <Bot size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />}</span>
                <span className="truncate flex-1">{m.agentName}</span>
                {m.isLeader && (
                  <span
                    data-testid="leader-badge"
                    className="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-accent-600 dark:text-accent-300"
                  >
                    <Crown size={10} strokeWidth={1.75} className="shrink-0" aria-hidden />
                    主智能体
                  </span>
                )}
                {/* 徽标三态：不可用 →「插件已停用」（warning 档取 Badge 的同一定值，无图标）；
                    在线 / 离线两支的类名与文案不变 */}
                <span
                  className={cn(
                    'text-[10px] px-1.5 py-0.5 rounded shrink-0',
                    status === 'unavailable'
                      ? BADGE_TONE_CLASSES.warning
                      : status === 'online'
                        ? 'bg-status-success/20 text-status-success'
                        : 'bg-surface-3 text-tertiary',
                  )}
                >
                  {status === 'unavailable' ? UNAVAILABLE_LABEL : status === 'online' ? '在线' : '离线'}
                </span>
              </div>
              {/* 第二行：模型控件（左缘对齐名字）。容器是 flex（预览 .mrow-2 同构），浮层锚在它上面——
                  右缘对齐这一整行（与确认过的预览截图一致），不是对齐左边的控件 */}
              <div
                ref={(el) => {
                  if (el) lineRefs.current.set(m.instanceId, el);
                  else lineRefs.current.delete(m.instanceId);
                }}
                data-testid="member-model-line"
                className="mt-1 flex pl-5"
              >
                <button
                  type="button"
                  data-testid="member-model-control"
                  data-state={state.kind}
                  aria-haspopup="dialog"
                  aria-expanded={isOpen}
                  title={
                    state.kind === 'temp'
                      ? `本会话模型：${label}（临时），点击切换`
                      : state.kind === 'follow'
                        ? `本会话模型：${label}（跟随配置），点击切换`
                        : '本会话模型：未配置，点击切换'
                  }
                  onClick={() => toggleRow(m.instanceId)}
                  className={cn(
                    'inline-flex max-w-full items-center gap-1 -ml-1.5 rounded px-1.5 py-0.5 text-xs text-secondary hover:bg-surface-2 outline-none focus-visible:ring-1 focus-visible:ring-focus',
                    // 临时态文字用主色（设计 §10「成员面板」）
                    state.kind === 'temp' && 'text-primary',
                  )}
                >
                  <Cpu size={12} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
                  {state.kind === 'temp' ? (
                    <>
                      <span data-testid="member-model-name" className="min-w-0 truncate">
                        {label}
                      </span>
                      <span className={TEMP_TAG_CLASS}>临时</span>
                    </>
                  ) : state.kind === 'follow' ? (
                    <>
                      <span className="shrink-0 text-tertiary">跟随配置</span>
                      <span data-testid="member-model-name" className="min-w-0 truncate">
                        {label}
                      </span>
                    </>
                  ) : (
                    <span className="text-tertiary">{NO_MODEL_LABEL}</span>
                  )}
                  <ChevronDown size={12} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
                </button>
                {isOpen && anchorEl !== null && (
                  <ModelCascadePopover
                    anchorEl={anchorEl}
                    align="right"
                    current={effectiveModelRef(m.sessionModel, m.configuredModel)}
                    resetLabel={resetLabelOf(m.configuredModel)}
                    resetDisabled={state.kind !== 'temp'}
                    onSelect={(model) => void applyForMember([m.instanceId], model)}
                    onReset={() => void applyForMember([m.instanceId], null)}
                    onClose={() => setOpenInstanceId(null)}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div
        data-testid="members-panel-footer"
        className="flex shrink-0 items-center justify-between gap-2 border-t border-subtle px-3 py-2"
      >
        <span className="min-w-0 truncate text-xs text-tertiary">{tempCount} 个成员临时切换</span>
        <button
          type="button"
          disabled={pending || members.length === 0}
          onClick={() => void applyForMember(members.map((m) => m.instanceId), null)}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-3 text-[13px] font-medium text-secondary hover:bg-surface-3 hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RotateCcw size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
          全部恢复默认
        </button>
      </div>
    </aside>
  );
}
