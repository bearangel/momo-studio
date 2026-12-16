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
// 被点的控件、整体向左展开（面板贴近窗口右缘）；底部固定一条「N 个成员临时切换」+「全部恢复默认」。
// 徽标文案「Leader」→「主智能体」（保留 Crown）。本面板是管理面：不可用成员的模型控件照常可点。
import { useRef, useState, type ReactElement } from 'react';
import { Bot, ChevronDown, Cpu, Crown, RotateCcw } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import { cn } from '../../lib/cn';
import { BADGE_TONE_CLASSES } from '../ui/Badge';
import { memberStatus, UNAVAILABLE_LABEL } from '../../lib/member-status';
import {
  effectiveModelRef,
  modelLineState,
  NO_MODEL_LABEL,
  resetLabelOf,
  type ModelRefLike,
} from '../../lib/session-model-label';
import { showToast } from '../ui/Toast';
import { ModelCascadePopover } from './ModelCascadePopover';

/** 「临时」标记（与头部芯片同一定值，设计 §10） */
const TEMP_TAG_CLASS =
  'inline-flex h-4 shrink-0 items-center rounded border border-accent-500/35 bg-canvas px-1 text-[10px] leading-none font-medium';

export function MembersPanel(): ReactElement {
  const members = useSessionStore((s) => s.members);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const loadMembers = useSessionStore((s) => s.loadMembers);
  const setModelOverride = useSessionStore((s) => s.setModelOverride);
  const [openInstanceId, setOpenInstanceId] = useState<string | null>(null);
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const [pending, setPending] = useState(false);
  const controlRefs = useRef(new Map<string, HTMLButtonElement>());

  const tempCount = members.filter((m) => modelLineState(m.sessionModel, m.configuredModel).kind === 'temp').length;

  /** 写入 + 失败提示：成功返回 true；失败弹 toast 显示主进程原话 */
  const applyOverride = async (instanceIds: string[], model: ModelRefLike | null): Promise<boolean> => {
    if (activeSessionId === null) return false;
    setPending(true);
    let ok = false;
    try {
      ok = await setModelOverride(activeSessionId, instanceIds, model);
    } finally {
      setPending(false);
    }
    if (!ok) {
      const error = useSessionStore.getState().error;
      showToast(`${model === null ? '恢复默认' : '切换模型'}失败：${error ?? '未知错误'}`);
    }
    return ok;
  };

  const toggleRow = (instanceId: string): void => {
    if (openInstanceId === instanceId) {
      setOpenInstanceId(null);
      return;
    }
    setAnchorEl(controlRefs.current.get(instanceId) ?? null);
    setOpenInstanceId(instanceId);
    // 无条件后台重拉当前会话成员（先渲染缓存、异步对齐）：空会话上删供应商会清掉临时行却不落提示行
    if (activeSessionId !== null) void loadMembers(activeSessionId);
  };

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
              {/* 第二行：模型控件（左缘对齐名字）；浮层锚在这个控件上 */}
              <div className="mt-1 pl-5">
                <button
                  ref={(el) => {
                    if (el) controlRefs.current.set(m.instanceId, el);
                    else controlRefs.current.delete(m.instanceId);
                  }}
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
                    onSelect={(model) => void applyOverride([m.instanceId], model)}
                    onReset={() => void applyOverride([m.instanceId], null)}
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
          disabled={pending}
          onClick={() => void applyOverride(members.map((m) => m.instanceId), null)}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-3 text-[13px] font-medium text-secondary hover:bg-surface-3 hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RotateCcw size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
          全部恢复默认
        </button>
      </div>
    </aside>
  );
}
