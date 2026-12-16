// renderer/src/components/im/SessionModelChip.tsx
//
// 会话头部的模型芯片（spec 2026-12-15-member-session-model-override §9.3；定值见 §10）。
// 取舍一句话：「位置在对象胶囊右侧——单人会话选择即生效；多成员会话先只切主智能体，再问要不要同步」。
//
//   - 芯片显示的是**主智能体**的模型（带 isLeader 的成员，没有则取第一个）：未切换显示配置模型名；
//     临时显示模型名 +「临时」+ ✕；成员未配置模型显示「未配置」（旧载荷缺键同）——临时指定正是它的出路
//   - 只在 kind === 'chat' 且非只读（委派跟踪）的会话渲染（渲染位置的闸在 MiddlePanel，这里再守一道）
//   - 点芯片主体开两级联动浮层（portal，左缘对齐）；✕ 与浮层里的「恢复默认」= [主智能体] + null
//   - 浮层里选了模型 → 先以 [主智能体] 调用；会话成员数 > 1 再弹「同步到其他成员？」（方案甲，§9.5）
//   - 数据：主智能体的身份以会话列表行的成员为准（永远属于当前会话——store.members 在切会话的窗口里
//     还是上一个会话的），模型数据优先取 store.members 里同一成员的（切换 / 提示行到达后它是新的）
//   - 刷新：切换 / 恢复 / 同步后 store.setModelOverride 用 IPC 返回的清单更新 members；
//     浮层打开时无条件后台重拉当前会话成员（空会话上删供应商会清掉临时行但没有任何推送）
//   - 失败：主进程的中文原话经 toast 显示，不弹同步窗
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { Cpu, ChevronDown, X } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import { useUiStore } from '../../stores/ui.store';
import { cn } from '../../lib/cn';
import {
  effectiveModelRef,
  leaderOf,
  modelLineState,
  NO_MODEL_LABEL,
  resetLabelOf,
  type ModelRefLike,
} from '../../lib/session-model-label';
import { showToast } from '../ui/Toast';
import type { SessionMemberInfo, SessionSummary } from '../../ipc/types';
import { ModelCascadePopover } from './ModelCascadePopover';
import { SyncModelDialog, type SyncMember } from './SyncModelDialog';

export interface SessionModelChipProps {
  session: SessionSummary;
}

/** 主智能体切换成功后待同步的其余成员 */
interface PendingSync {
  model: ModelRefLike;
  others: SyncMember[];
}

function toSyncMember(m: SessionMemberInfo): SyncMember {
  return { instanceId: m.instanceId, agentName: m.agentName, sessionModel: m.sessionModel ?? null };
}

export function SessionModelChip({ session }: SessionModelChipProps): ReactElement | null {
  const storeMembers = useSessionStore((s) => s.members);
  const loadMembers = useSessionStore((s) => s.loadMembers);
  const setModelOverride = useSessionStore((s) => s.setModelOverride);
  const globalLauncherOpen = useUiStore((s) => s.sessionLauncher.open);

  const [open, setOpen] = useState(false);
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const [pending, setPending] = useState(false);
  const [sync, setSync] = useState<PendingSync | null>(null);
  const [syncing, setSyncing] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  // 主智能体：身份取会话列表行的成员；模型数据取 store.members 里同一成员的，没有（尚未重拉）才用列表行的
  const leader = leaderOf(session.members);
  const member = leader === null ? null : (storeMembers.find((m) => m.instanceId === leader.instanceId) ?? leader);
  const state = member === null ? null : modelLineState(member.sessionModel, member.configuredModel);

  const handleClose = useCallback(() => setOpen(false), []);

  // 切会话：浮层与同步窗都收起，不对已过期的会话提交
  useEffect(() => {
    setOpen(false);
    setSync(null);
  }, [session.id]);

  // 全局新建会话发起器打开时收起模型浮层，避免双浮层叠加抢 Enter / Esc（同对象胶囊 I-2）
  useEffect(() => {
    if (globalLauncherOpen) setOpen(false);
  }, [globalLauncherOpen]);

  /** 写入 + 失败提示：成功返回 true；失败弹 toast 显示主进程原话 */
  const applyOverride = useCallback(
    async (instanceIds: string[], model: ModelRefLike | null): Promise<boolean> => {
      setPending(true);
      let ok = false;
      try {
        ok = await setModelOverride(session.id, instanceIds, model);
      } finally {
        setPending(false);
      }
      if (!ok) {
        const error = useSessionStore.getState().error;
        showToast(`${model === null ? '恢复默认' : '切换模型'}失败：${error ?? '未知错误'}`);
      }
      return ok;
    },
    [session.id, setModelOverride],
  );

  const handleOpen = (): void => {
    if (open) {
      setOpen(false);
      return;
    }
    setAnchorEl(buttonRef.current);
    setOpen(true);
    // 无条件后台重拉当前会话成员（先渲染缓存、异步对齐）：空会话上删供应商会清掉临时行却不落提示行
    void loadMembers(session.id);
  };

  const handleSelect = async (model: ModelRefLike): Promise<void> => {
    if (leader === null) return;
    const leaderId = leader.instanceId;
    if (!(await applyOverride([leaderId], model))) return;
    // 回包时已切走会话：store.members 是别的会话的，不弹同步窗
    const store = useSessionStore.getState();
    if (store.activeSessionId !== session.id) return;
    const members = store.members;
    // 只有会话成员数 > 1 才弹（§9.5）
    if (members.length <= 1) return;
    setSync({ model, others: members.filter((m) => m.instanceId !== leaderId).map(toSyncMember) });
  };

  const handleSyncAll = async (): Promise<void> => {
    if (sync === null) return;
    setSyncing(true);
    try {
      await applyOverride(
        sync.others.map((m) => m.instanceId),
        sync.model,
      );
    } finally {
      setSyncing(false);
      setSync(null);
    }
  };

  const handleReset = (): void => {
    if (leader !== null) void applyOverride([leader.instanceId], null);
  };

  // 任务执行会话 / 只读（委派跟踪）会话不渲染；没有成员就没有可切换的对象
  if (session.kind !== 'chat' || session.readOnly || leader === null || member === null || state === null) {
    return null;
  }

  const isTemp = state.kind === 'temp';
  const label = state.kind === 'unconfigured' ? NO_MODEL_LABEL : state.modelName;
  const modeText = state.kind === 'temp' ? '（临时）' : state.kind === 'follow' ? '（跟随配置）' : '';
  const title = `本会话模型：${label}${modeText}，点击切换`;
  const resetLabel = resetLabelOf(member.configuredModel);
  const resetTitle = resetLabel.replace('跟随配置 ', '');

  return (
    <>
      <span
        data-testid="session-model-chip"
        data-state={state.kind}
        title={title}
        className={cn(
          'inline-flex h-6 max-w-[220px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 text-xs',
          isTemp
            ? 'border-accent-500/40 bg-surface-active font-medium text-accent-600 dark:text-accent-300'
            : 'border-subtle bg-surface-2 text-secondary hover:bg-surface-3 hover:text-primary',
        )}
      >
        <button
          ref={buttonRef}
          type="button"
          data-testid="session-model-chip-main"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={handleOpen}
          className="inline-flex min-w-0 items-center gap-1.5 rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-focus"
        >
          <Cpu size={12} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
          <span data-testid="session-model-chip-name" className="min-w-0 truncate">
            {label}
          </span>
          {!isTemp && (
            <ChevronDown size={12} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
          )}
        </button>
        {isTemp && (
          <>
            <span className="inline-flex h-4 shrink-0 items-center rounded border border-accent-500/35 bg-canvas px-1 text-[10px] leading-none font-medium">
              临时
            </span>
            <button
              type="button"
              aria-label="恢复默认模型"
              title={resetTitle}
              disabled={pending}
              onClick={handleReset}
              className="-ml-0.5 -mr-1 shrink-0 rounded p-0.5 text-tertiary hover:bg-surface-3 hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
            >
              <X size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
            </button>
          </>
        )}
      </span>

      {open && anchorEl !== null && (
        <ModelCascadePopover
          anchorEl={anchorEl}
          align="left"
          current={effectiveModelRef(member.sessionModel, member.configuredModel)}
          resetLabel={resetLabel}
          resetDisabled={!isTemp}
          onSelect={(model) => void handleSelect(model)}
          onReset={handleReset}
          onClose={handleClose}
        />
      )}

      <SyncModelDialog
        open={sync !== null}
        leaderName={member.agentName}
        modelName={sync?.model.modelName ?? ''}
        members={sync?.others ?? []}
        onSyncAll={() => void handleSyncAll()}
        onClose={() => setSync(null)}
        syncing={syncing}
      />
    </>
  );
}
