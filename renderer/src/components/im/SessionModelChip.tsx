// renderer/src/components/im/SessionModelChip.tsx
//
// 会话头部的模型芯片（spec 2026-12-15-member-session-model-override §9.3；定值见 §10）。
// 取舍一句话：「位置在对象胶囊右侧——单人会话选择即生效；多成员会话先只切主智能体，再问要不要同步」。
//
//   - 芯片显示的是**主智能体**的模型（带 isLeader 的成员，没有则取第一个）：未切换显示配置模型名；
//     临时显示模型名 +「临时」+ ✕；成员未配置模型显示「未配置」（旧载荷缺键同）——临时指定正是它的出路
//   - 只在非只读的会话渲染：普通会话与本地任务执行会话都渲染（2026-12-24 负责人反馈起开放任务执行会话；
//     委派跟踪只读会话不出），没有成员就没有可切换的对象。渲染位置的闸在 MiddlePanel，这里再守一道
//   - 远端绑定会话（任务 11，设计 §9 第 3 项）：只读芯片——文案 = remote.agents 里 isLeader
//     那位的 modelName（对端成员不在本地账本，三层取值链够不到）；无按钮无下拉箭头；
//     agents 为空或主智能体模型名缺省不渲染
//   - 点芯片主体开两级联动浮层（portal；锚是整块芯片，落点 = 芯片左缘、芯片底 + 4px）；✕ 与浮层里的
//     「恢复默认」= [主智能体] + null
//   - 浮层里选了模型 → 先以 [主智能体] 调用；还有可同步的其余成员（可用、非主智能体）再弹
//     「同步到其他成员？」（方案甲，§9.5）。不可用的成员（插件已停用）不列入、不计入、不参与
//   - 数据：主智能体的身份以会话列表行的成员为准（永远属于当前会话）；模型数据只有当 store 里的
//     成员清单确实属于本会话（membersSessionId）时才读它——切会话的窗口里它还是上一个会话的，
//     同一实例在两个会话里各有各的临时模型
//   - 刷新：切换 / 恢复 / 同步后 store.setModelOverride 用 IPC 返回的清单更新 members；
//     浮层打开时无条件后台重拉当前会话成员（空会话上删供应商会清掉临时行但不落提示行——主进程另有一次
//     会话列表广播，这次重拉兜住广播之后的再次变化）
//   - 收缩（控制者裁定，评审跟进第五轮）：标题先让位、芯片后收缩，下限由各状态的固定项自动得出——芯片根
//     max-w-[220px] shrink-[0.01]、不写 min-w-*；模型名外套一条最小 16px 的网格轨道（下限由各状态的固定项自动得出，
//     约 70px / 104px——不取 40px，那会把短名芯片撑宽）；末尾一个隐形垫片吸收芯片的
//     前 4px 收缩（见 JSX 处注释）；真正让位的是模型名（min-w-0 truncate），「临时」标记与 ✕ 保持可见
//   - 失败：主进程的中文原话经 toast 显示（useModelOverride，与成员面板同一份），不弹同步窗
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { Cpu, ChevronDown, X } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import { useUiStore } from '../../stores/ui.store';
import { cn } from '../../lib/cn';
import { isRemoteSession } from '../../lib/remote-session';
import {
  effectiveModelRef,
  leaderOf,
  modelLineState,
  NO_MODEL_LABEL,
  resetLabelOf,
  resetTitleOf,
  type ModelRefLike,
} from '../../lib/session-model-label';
import { availableMembers } from '../../lib/member-status';
import type { SessionMemberInfo, SessionSummary } from '../../ipc/types';
import { ModelCascadePopover } from './ModelCascadePopover';
import { SyncModelDialog, type SyncMember } from './SyncModelDialog';
import { useModelOverride } from './useModelOverride';

export interface SessionModelChipProps {
  session: SessionSummary;
}

/** 「临时」标记的定值（设计 §10）——头部芯片与会话成员面板共用这一份，不各写一份 */
export const TEMP_TAG_CLASS =
  'inline-flex h-4 shrink-0 items-center rounded border border-accent-500/35 bg-canvas px-1 text-[10px] leading-none font-medium';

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
  const membersSessionId = useSessionStore((s) => s.membersSessionId);
  const loadMembers = useSessionStore((s) => s.loadMembers);
  const globalLauncherOpen = useUiStore((s) => s.sessionLauncher.open);
  const { apply: applyOverride, pending } = useModelOverride();

  const [open, setOpen] = useState(false);
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const [sync, setSync] = useState<PendingSync | null>(null);
  const [syncing, setSyncing] = useState(false);
  const chipRef = useRef<HTMLSpanElement>(null);

  // 主智能体：身份取会话列表行的成员；模型数据只有 store 里的清单确实属于本会话时才取它，
  // 否则（尚未重拉 / 还是上一个会话的）用列表行的
  const leader = leaderOf(session.members ?? []);
  const storeMember =
    leader !== null && membersSessionId === session.id
      ? storeMembers.find((m) => m.instanceId === leader.instanceId)
      : undefined;
  const member = leader === null ? null : (storeMember ?? leader);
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

  const handleOpen = (): void => {
    if (open) {
      setOpen(false);
      return;
    }
    setAnchorEl(chipRef.current);
    setOpen(true);
    // 无条件后台重拉当前会话成员（先渲染缓存、异步对齐）：空会话上删供应商会清掉临时行却不落提示行
    void loadMembers(session.id);
  };

  const handleSelect = async (model: ModelRefLike): Promise<void> => {
    if (leader === null) return;
    const leaderId = leader.instanceId;
    if (!(await applyOverride(session.id, [leaderId], model))) return;
    // 回包时已切走会话：store.members 是别的会话的，不弹同步窗（setModelOverride 成功时已把清单
    // 与它的归属一起换成回包，这里只需要核对「它仍是激活会话」）
    const store = useSessionStore.getState();
    if (store.activeSessionId !== session.id) return;
    // 其余成员里只有可用的才算「受影响成员」（控制者裁定：插件已停用的不能运行，不列入、不计入、不参与）；
    // 一个都没有（单人会话 / 其余全不可用）就不弹（§9.5）
    const others = availableMembers(store.members.filter((m) => m.instanceId !== leaderId)).map(toSyncMember);
    if (others.length === 0) return;
    setSync({ model, others });
  };

  const handleSyncAll = async (): Promise<void> => {
    if (sync === null) return;
    setSyncing(true);
    try {
      await applyOverride(
        session.id,
        sync.others.map((m) => m.instanceId),
        sync.model,
      );
    } finally {
      setSyncing(false);
      setSync(null);
    }
  };

  const handleReset = (): void => {
    if (leader !== null) void applyOverride(session.id, [leader.instanceId], null);
  };

  // 远端绑定会话（远端会话 · 步 1 任务 11，设计 §9 第 3 项）：只读芯片——显示对端
  // 主智能体实际生效的模型名（remote.agents 里 isLeader 那位的 modelName）。对端成员
  // 不在本地成员账本，本地的三层取值链够不到它；无主体按钮、无下拉箭头（不可切换）。
  // agents 为空或主智能体模型名缺省 → 不渲染。必须渲染在既有 readOnly / leader 早退
  // 之前——远端会话 members 是本地镜像（通常为空），leaderOf 落空。
  if (isRemoteSession(session)) {
    const leaderAgent = (session.remote?.agents ?? []).find((a) => a.isLeader) ?? null;
    // 模型名空串按「没有」（本分支既定口径，评审小项 ⑧）——不渲染而不是显示空芯片
    if (leaderAgent === null || leaderAgent.modelName === null || leaderAgent.modelName === '') {
      return null;
    }
    return (
      <span
        data-testid="session-model-chip"
        data-state="remote"
        title={`对端模型：${leaderAgent.modelName}（子节点上实际生效，只读）`}
        className="inline-flex h-6 max-w-[220px] shrink-[0.01] items-center gap-1.5 whitespace-nowrap rounded-md border border-subtle bg-surface-2 px-2 text-xs text-secondary"
      >
        <Cpu size={12} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
        {/* 模型名网格轨道与隐形垫片与本地芯片同构（同源注释见下方本地分支）——只读芯片
            同样参与头部收缩，下限由固定项自动得出 */}
        <span className="grid grid-cols-[minmax(16px,auto)]">
          <span data-testid="session-model-chip-name" className="min-w-0 truncate">
            {leaderAgent.modelName}
          </span>
        </span>
        <span
          data-testid="session-model-chip-slack"
          aria-hidden="true"
          className="w-1 min-w-0 shrink-[10000] -ml-2.5"
        />
      </span>
    );
  }

  // 只读（委派跟踪）会话不渲染；没有成员就没有可切换的对象（普通会话与本地任务执行会话都渲染）
  if (session.readOnly || leader === null || member === null || state === null) {
    return null;
  }

  const isTemp = state.kind === 'temp';
  const label = state.kind === 'unconfigured' ? NO_MODEL_LABEL : state.modelName;
  const modeText = state.kind === 'temp' ? '（临时）' : state.kind === 'follow' ? '（跟随配置）' : '';
  const title = `本会话模型：${label}${modeText}，点击切换`;
  const resetLabel = resetLabelOf(member.configuredModel);

  return (
    <>
      <span
        ref={chipRef}
        data-testid="session-model-chip"
        data-state={state.kind}
        title={title}
        className={cn(
          'inline-flex h-6 max-w-[220px] shrink-[0.01] items-center gap-1.5 whitespace-nowrap rounded-md border px-2 text-xs',
          isTemp
            ? 'border-accent-500/40 bg-surface-active font-medium text-accent-600 dark:text-accent-300'
            : 'border-subtle bg-surface-2 text-secondary hover:bg-surface-3 hover:text-primary',
        )}
      >
        <button
          type="button"
          data-testid="session-model-chip-main"
          aria-haspopup="dialog"
          aria-expanded={open}
          // 可访问名落在按钮自己身上：根上的 title 只是悬停提示，不进按钮的可访问名
          aria-label={title}
          onClick={handleOpen}
          className="inline-flex min-w-0 items-center gap-1.5 rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-focus"
        >
          <Cpu size={12} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
          {/* 模型名网格轨道（控制者裁定，第五轮；下限 16px 为 Ruling 41）：不换行文字的最小宽度就是全文宽度——模型名
              直接放在按钮里时，芯片根（上面不写 min-w-*，下限取内容最小宽度）的下限等于芯片的自然宽，一行都让不动。
              套上这条轨道后模型名元素的最小宽度是 16px、最大宽度仍是全文，芯片的下限于是由各状态的固定项自动得出
              （未切换约 70px、临时态约 104px），改图标或间距不用人工同步。下限不取 40px：那样会把模型名窄于 40px 的
              芯片撑宽（「未配置」「gpt-5」「o3」都变成 94px）；16px 下只有极短的名字（如「o3」，文字宽 14.6px）还会被
              撑宽约 1.4px，其余模型名的自然宽与 shrink-0 基线逐值相同。
              包裹层不加 aria-hidden——里面是可读文字。 */}
          <span className="grid grid-cols-[minmax(16px,auto)]">
            <span data-testid="session-model-chip-name" className="min-w-0 truncate">
              {label}
            </span>
          </span>
          {!isTemp && (
            <ChevronDown size={12} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />
          )}
        </button>
        {isTemp && (
          <>
            <span className={TEMP_TAG_CLASS}>临时</span>
            <button
              type="button"
              aria-label="恢复默认模型"
              title={resetTitleOf(member.configuredModel)}
              disabled={pending}
              onClick={handleReset}
              className="-ml-0.5 -mr-1 shrink-0 rounded p-0.5 text-tertiary hover:bg-surface-3 hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
            >
              <X size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
            </button>
          </>
        )}
        {/* 隐形垫片（控制者裁定 D‴）——必须是芯片的最后一个子元素。
            ① 弹性布局的负空间按「收缩系数 × 基准尺寸」分摊、没有阈值：芯片根的 shrink-[0.01] 只是把它的份额
               压到约 0.3%，不是 0——没有垫片时头部哪怕只超约束 0.1px，模型名就会被截成省略号
               （真 Chromium 实测，task-11-12-evidence/task12-round2-measure.md）。
            ② 垫片吸收芯片的前 4px 收缩（shrink-[10000]：份额 99.8%），所以标题先让位（标题本来就在截断），
               标题到 0 之后芯片才开始收缩。-ml-2.5（−10px）抵消它与前一项的 6px 间距和自身 4px 宽度，
               净占位 0、外观不变。
            ③ 已知偏差（控制者裁定维持现状）：垫片被压到 0 宽时负外边距仍在——芯片被 220px 上限截住、
               或被行挤掉 ≥ 4px 时，右侧内容比 shrink-0 基线靠右 4px、模型名多显示 1 个字符
               （task-11-12-evidence/task12-round4-measure.md「垫片负外边距的放法」）。 */}
        <span
          data-testid="session-model-chip-slack"
          aria-hidden="true"
          className="w-1 min-w-0 shrink-[10000] -ml-2.5"
        />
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
