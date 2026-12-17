// renderer/src/components/agent/MembersPanel.tsx
// AgentsView Tab 1「智能体成员」（spec §6.1）：当前 workspace 的 agent 成员列表，
// 拆自 WorkspaceAgentsPanel（v25 去编排退役）。成员行 = icon emoji + 名称 + 生效模型
// （成员配置 ?? 定义，2026-12-15 成员级模型配置 §9.2；成员单独设置了模型时带「单独设置」中性徽标）
// + Star 默认会话标记 + 在线状态 + 行内操作（启动/停止、设为默认会话、编辑、
// 移出工作空间）。移出被 leader 守卫拦截时 alert blockedTeams 团队名。
// 底行（2026-12-17 界面 bug 修复）：允许换行 + 模型名保底 80px——窄卡片里 hover 操作行换到下一行、模型名
// 独占一行（此前操作行常驻占位把模型名压成残笔）；宽卡片仍单行、逐像素不变。详见底行处的注释。
// 「编辑」→ MemberEditDialog（模型配置 + 能力覆盖统一弹窗；关闭时刷新成员列表，
// 因 setMemberDeltas 不像 updateMemberApiKey 那样内部刷新）。
// 「+ 新建智能体」→ AgentConfigDialog（mode='create' / source='agentView'）——创建成功
// 自动加入当前 ws，可选设默认（2026-12-03 统一弹窗取代 4 步向导 AgentCreateWizard）。
// 「+ 添加智能体」→ AddAgentDialog（Bug 3：移出后可重新加入）。
// v2.1 P3：token 全量语义化；🤖/⭐/▶/⏸ → Bot/Star/Play/Pause lucide（iconEmoji 用户数据豁免）。
// 2026-10-22 卡片化流式布局（P1 预览 .omo/previews/agent-members-cards.html 已批准）：
//   行列表 → grid auto-fill(minmax 240px) 卡片网格；卡片直出 def.description
//   （2 行截断 + 整卡 title 全文，空说明 →「暂无说明」占位）。
//   定值合同：卡片 surface-1 底 / rounded-lg / p-3 / hover surface-2+border-strong；
//   说明 12px / 1.55 / min-h 37px；状态徽标 11px 胶囊；操作行 hover 浮现（语义与集合不变）。
// 插件总闸（2026-12-05 设计 R6；预览定值 §1）：成员卡片是管理面——所属插件在本工作空间停用
// 的成员保留并标「插件已停用」：状态胶囊第三态（warning 档）、不渲染启动 / 停止、「设为默认」
// 禁用；编辑 / 移出照常，卡片本体不加降级样式。在线与否一律经 lib/member-status 判——被挂起的
// 成员仍保留 lastRunning = true（在线意图），裸读会把它显示成「运行中」。
import { useEffect, useMemo, useState } from 'react';
import { Ban, Bot, MessageSquare, Pause, Play, Star } from 'lucide-react';
import { useAgentStore } from '../../stores/agent.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useSessionStore } from '../../stores/session.store';
import { useUiStore } from '../../stores/ui.store';
import { UNAVAILABLE_LABEL, memberStatus } from '../../lib/member-status';
import { modelLabelOf } from '../../lib/session-model-label';
import { MemberEditDialog } from './MemberEditDialog';
import { AgentConfigDialog } from './AgentConfigDialog';
import { AddAgentDialog } from './AddAgentDialog';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { BADGE_TONE_CLASSES, Badge } from '../ui/Badge';
import { cn } from '../../lib/cn';
import type { AgentDefinition, WorkspaceAgentMember } from '../../ipc/types';

export function MembersPanel() {
  const workspace = useWorkspaceStore((s) => s.getActive());
  const setDefaultAgent = useWorkspaceStore((s) => s.setDefaultAgent);
  const createCollabSession = useSessionStore((s) => s.createCollabSession);
  const setActiveView = useUiStore((s) => s.setActiveView);
  const { members, definitions, loadMembers, startMember, stopMember, removeMember } =
    useAgentStore();

  // 当前正在编辑（模型配置 + 能力覆盖）的成员；非 null 时渲染弹窗
  const [editingMember, setEditingMember] = useState<WorkspaceAgentMember | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);

  useEffect(() => {
    if (workspace) void loadMembers(workspace.id);
  }, [workspace, loadMembers]);

  const defMap = useMemo(() => new Map(definitions.map((d) => [d.id, d])), [definitions]);

  const handleStartSession = async (member: WorkspaceAgentMember): Promise<void> => {
    if (!workspace) return;
    const ok = await createCollabSession(workspace.id, undefined, {
      type: 'agent',
      instanceId: member.instanceId,
    });
    if (ok) {
      setActiveView('im');
    } else {
      const err = useSessionStore.getState().error;
      if (err) alert(err);
    }
  };

  const handleStart = (member: WorkspaceAgentMember): void => {
    if (!workspace) return;
    void startMember(member, workspace.id);
  };

  const handleStop = (member: WorkspaceAgentMember): void => {
    void stopMember(member.instanceId);
  };

  const handleRemove = async (member: WorkspaceAgentMember): Promise<void> => {
    const name = member.agentName;
    if (!confirm(`确定将「${name}」移出本工作空间？`)) return;
    const result = await removeMember(member.instanceId);
    if (!result.ok) {
      alert(
        `「${name}」是以下团队的 leader，请先转移 leader 或解散团队：\n${result.blockedTeams.join('、')}`,
      );
      return;
    }
    // 成员移出后刷新会话成员快照（会话成员面板不自动跟随 workspace 成员变化）
    const { activeSessionId, loadMembers: loadSessionMembers } = useSessionStore.getState();
    if (activeSessionId) await loadSessionMembers(activeSessionId);
  };

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 flex items-center gap-2 border-b border-subtle shrink-0">
        <span className="inline-flex items-center gap-1.5 text-lg font-semibold">
          <Bot size={16} strokeWidth={1.75} aria-hidden />
          智能体成员
        </span>
        <div className="ml-auto flex gap-2">
          <Button type="button" variant="secondary" onClick={() => setAddOpen(true)}>
            + 添加智能体
          </Button>
          <Button type="button" onClick={() => setCreateOpen(true)}>
            + 新建智能体
          </Button>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-4">
        <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
          {members.map((m) => (
            <MemberCard
              key={m.instanceId}
              member={m}
              def={defMap.get(m.agentDefinitionId)}
              workspace={workspace}
              setDefaultAgent={setDefaultAgent}
              onStartSession={handleStartSession}
              onEdit={setEditingMember}
              onStart={handleStart}
              onStop={handleStop}
              onRemove={handleRemove}
            />
          ))}
        </div>

        {members.length === 0 && (
          <EmptyState
            icon={Bot}
            title="本工作空间暂无智能体成员"
            description="点击右上角「+ 新建智能体」添加成员"
          />
        )}
      </div>

      {createOpen && (
        <AgentConfigDialog mode="create" source="agentView" onClose={() => setCreateOpen(false)} />
      )}
      {addOpen && <AddAgentDialog onClose={() => setAddOpen(false)} />}
      {editingMember && (
        <MemberEditDialog
          member={editingMember}
          def={definitions.find((d) => d.id === editingMember.agentDefinitionId)!}
          onClose={() => {
            setEditingMember(null);
            // setMemberDeltas 不像 updateMemberApiKey 那样内部刷新列表，需显式刷新
            if (workspace) void loadMembers(workspace.id);
          }}
        />
      )}
    </div>
  );
}

interface CardProps {
  member: WorkspaceAgentMember;
  def?: AgentDefinition;
  workspace: { id: string; defaultAgentInstanceId: string | null } | null;
  setDefaultAgent: (workspaceId: string, instanceId: string | null) => Promise<void>;
  onStartSession: (member: WorkspaceAgentMember) => Promise<void>;
  onStart: (member: WorkspaceAgentMember) => void;
  onStop: (member: WorkspaceAgentMember) => void;
  onEdit: (member: WorkspaceAgentMember) => void;
  onRemove: (member: WorkspaceAgentMember) => Promise<void>;
}

/** 卡片操作钮共用态（预览定值合同：12px 文字钮，hover 底 surface-3）；移出变体改 error 色 */
const CARD_OP_BTN = 'rounded px-[5px] py-0.5 text-xs text-secondary transition-colors hover:bg-surface-3 hover:text-primary';

/** 「设为默认」不可点时的样式（定值清单 §1）：接在 CARD_OP_BTN 后面，只在不可用成员的卡片上加 */
const CARD_OP_BTN_DISABLED =
  'disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-secondary';

function MemberCard({
  member,
  def,
  workspace,
  setDefaultAgent,
  onStartSession,
  onStart,
  onStop,
  onEdit,
  onRemove,
}: CardProps) {
  const isDefault = workspace?.defaultAgentInstanceId === member.instanceId;
  // 三态（lib/member-status）：不可用优先于在线意图——被挂起的成员仍保留 lastRunning = true
  const status = memberStatus(member);
  const isRunning = status === 'online';
  const isUnavailable = status === 'unavailable';
  const desc = def?.description?.trim();

  return (
    <div
      data-member-card={member.instanceId}
      title={desc || undefined}
      className="group rounded-lg border border-subtle bg-surface-1 p-3 transition-colors hover:border-strong hover:bg-surface-2"
    >
      <div className="flex items-center gap-2">
        <span className="text-[20px] leading-none">
          {def?.iconEmoji ?? <Bot size={20} strokeWidth={1.75} aria-hidden />}
        </span>
        <span className="truncate text-[13.5px] font-semibold">{def?.name ?? '未知'}</span>
        {isDefault && (
          <span className="inline-flex shrink-0 text-accent-500" title="默认会话智能体">
            <Star size={13} strokeWidth={1.75} aria-hidden fill="currentColor" />
          </span>
        )}
        <span className="flex-1" />
        {/* 状态胶囊三态：不可用 →「插件已停用」（定值清单 §1 形状 A，warning 档——状态色引徽章同源常量
            BADGE_TONE_CLASSES.warning，不在组件里重造）；其余两支类名不变 */}
        <span
          data-testid={isUnavailable ? 'member-unavailable-pill' : undefined}
          className={cn(
            'inline-flex shrink-0 items-center gap-1 rounded-full px-[7px] py-px text-[11px]',
            isUnavailable
              ? BADGE_TONE_CLASSES.warning
              : isRunning
                ? 'bg-status-success-tint text-status-success'
                : 'bg-surface-3 text-disabled',
          )}
        >
          {isUnavailable ? (
            <Ban size={10} strokeWidth={2} aria-hidden />
          ) : isRunning ? (
            <Play size={10} strokeWidth={2} aria-hidden />
          ) : (
            <Pause size={10} strokeWidth={2} aria-hidden />
          )}
          {isUnavailable ? UNAVAILABLE_LABEL : isRunning ? '运行中' : '已停止'}
        </span>
      </div>

      <p className="mt-2 line-clamp-2 min-h-[37px] text-xs leading-[1.55] text-secondary">
        {desc ? desc : <span className="italic text-tertiary">暂无说明</span>}
      </p>

      {/* 底行（界面 bug 修复，控制者 2026-12-17 裁定）：允许换行 + 模型名保底 80px。此前 hover 操作行常驻占位
          （五个按钮 243px），窄卡片里模型名分不到宽度、被压成残笔。现在「模型名 + 操作行」放不下时操作行换到
          下一行（静息为空行、悬停浮出按钮，卡片高度不随悬停变化），模型名独占一行；放得下的宽卡片仍单行，
          模型名盒子宽度与修复前相同（内容宽 − 列间距 − 操作行宽），逐像素不变。列间距 8px 不变，行间距 4px */}
      <div className="relative mt-2.5 flex min-h-[22px] flex-wrap items-center gap-x-2 gap-y-1">
        {/* 模型名格：flex-basis 与 min-width 同为 80px——换行判断按 basis 算，单行时占满操作行以外的宽度。
            里面的文字盒子不撑满：宽度 = 文字自然宽度、超长才截断——与修复前的盒子逐像素相同。
            内容 = 生效模型（成员配置 ?? 定义，2026-12-15 成员级模型配置 §9.2；electron 读清单时现算），
            空串 / null / 缺键都显示「未配置」（session-model-label 的 modelLabelOf，单一口径） */}
        <span className="flex min-h-[22px] min-w-[80px] grow basis-[80px] items-center">
          <span className="min-w-0 truncate text-[11px] text-tertiary">{modelLabelOf(member.effectiveModel)}</span>
        </span>
        {/* 徽标的定位壳：贴底、右缘、22px 高——单行时徽标位置与修复前相同；换行后落在操作行那一行的右端。
            不进文档流，不参与「模型名 + 操作行」的宽度分配；悬停让位（操作行浮现时隐藏） */}
        {member.modelOverride && (
          <span className="absolute bottom-0 right-0 flex h-[22px] items-center">
            <Badge tone="neutral" className="group-hover:hidden" title="已为此成员单独设置模型，不跟随定义">
              单独设置
            </Badge>
          </span>
        )}
        {/* 操作行：按钮的数量、文案与顺序是 10-22 预览合同的定值，不动。容器加了 min-h + items-center（20px 高的
            按钮在 22px 行里居中，单行时位置与修复前相同）与 max-w-full + flex-wrap + justify-end（独占一行仍
            放不下时——卡片宽不到约 267px——按钮在自己内部折行、右对齐，不再画出卡片；单行的宽卡片不触发） */}
        <div className="ml-auto flex min-h-[22px] max-w-full flex-wrap items-center justify-end gap-0.5 whitespace-nowrap opacity-0 transition-opacity group-hover:opacity-100">
          {/* 就近发起会话（spec 2026-12-14 §3.4）：仅可用成员渲染，不可用成员不出现 */}
          {!isUnavailable && workspace && (
            <button
              type="button"
              onClick={() => void onStartSession(member)}
              className="inline-flex items-center gap-1 rounded bg-surface-active px-1.5 py-0.5 text-xs font-medium text-accent-600 transition-opacity hover:opacity-90 dark:text-accent-300"
            >
              <MessageSquare size={11} strokeWidth={1.75} className="shrink-0" aria-hidden />
              发起会话
            </button>
          )}
          {/* 不可用成员被挂起：不渲染启动 / 停止（DOM 里没有，不是禁用） */}
          {isUnavailable ? null : isRunning ? (
            <button type="button" onClick={() => onStop(member)} className={CARD_OP_BTN}>
              停止
            </button>
          ) : (
            <button type="button" onClick={() => onStart(member)} className={CARD_OP_BTN}>
              启动
            </button>
          )}
          {workspace && !isDefault && (
            <button
              type="button"
              onClick={() => void setDefaultAgent(workspace.id, member.instanceId)}
              disabled={isUnavailable}
              className={cn(CARD_OP_BTN, isUnavailable && CARD_OP_BTN_DISABLED)}
            >
              设为默认
            </button>
          )}
          <button type="button" onClick={() => onEdit(member)} className={CARD_OP_BTN}>
            编辑
          </button>
          <button
            type="button"
            onClick={() => void onRemove(member)}
            className="rounded px-[5px] py-0.5 text-xs text-secondary transition-colors hover:bg-surface-3 hover:text-status-error"
          >
            移出
          </button>
        </div>
      </div>
    </div>
  );
}
