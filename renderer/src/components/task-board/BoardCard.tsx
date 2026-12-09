// renderer/src/components/task-board/BoardCard.tsx
//
// 看板卡片（看板重构 Task 11，spec §5.2）——从 TaskCard 派生：
//   - 独立圆角卡：bg-canvas + border-subtle，hover 边框加深（border-strong）
//   - 标题行：[优先级] 前缀 + #短ID · 标题 + 状态徽标（task-status.ts 单源，
//     中间态 session_queued→「排队中」/ paused→「已暂停」由徽标天然表达，不占列）
//   - 元信息行复用 TaskCard 内容：日程/截止/指派 agent/循环/委派目标
//   - 平铺模式补显 groupChip（组色低透明底 + 组色文字，UX 波 2 #7；fg/bg 由
//     BoardCanvas 用 lib/board.groupChipColor 解析传入）；泳道模式组即道省略
//   - 右键菜单全状态（UX 波 2 #1：原入口太隐蔽）：可编辑态（draft/pending，
//     isEditableStatus 单源）出「编辑」（内嵌 EditTaskDialog，props 照
//     TaskDetailPanel 先例）；执行管线中间态（assigned/session_queued/
//     in_progress/paused）无编辑无归档——仅顶置；终态保留「归档」（spec
//     §5.2）：调 task.store.archive（成功即本地剔除，卡片消失）；失败 toast
//   - 1.10.0 平行草稿接收方行（origin='peer_draft'——BoardCanvas 分发到本卡）：
//     violet「平行草稿」来源徽标；draft 态追加「拒收」（确认即删——取消 +
//     归档两级既有动作承载行消失，主进程监督器上报 declined 给发送方）；
//     「安排」= 现有编辑入口（EditTaskDialog 指派 agent/团队，无新代码）
//   - 插件总闸（spec 2026-12-05-plugin-master-switch-agents R6）：执行者所属插件在本工作
//     空间停用时，名字后带「插件已停用」行内标记（UnavailableMemberTag；展示面保留并标）；
//     2026-12-07 方案 C：名字单行截断，标记排不下才换到名字下方
import { Archive, Bot, Calendar, CircleSlash, Clock, Inbox, Lock, MessagesSquare, Pencil, Pin, PinOff, Repeat, TriangleAlert, Users } from 'lucide-react';
import { useState, type CSSProperties } from 'react';
import type { TaskRow } from '../../ipc/types';
import { BLOCKED_STYLE, PENDING_WRAP_UP_STYLE, taskStatusStyle } from '../../lib/task-status';
import { isEditableStatus, isTerminalStatus } from '../../lib/board';
import { describeRecurrence } from '../../lib/recurrence-rule';
import { useClampedMenuPosition } from '../../lib/use-clamped-menu-position';
import { useTaskStore } from '../../stores/task.store';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { showToast } from '../ui/Toast';
import { UnavailableMemberTag } from '../agent/UnavailableMemberTag';
import { EditTaskDialog } from './EditTaskDialog';
import { useTaskEntityNames } from './useTaskEntityNames';
import { usePendingWrapUp } from './usePendingWrapUp';

/** 优先级标签（0=无 / 1=低 / 5=中 / 10=高）——与 TaskCard 同源词表 */
const PRIORITY_LABEL: Record<number, string> = { 0: '', 1: '低', 5: '中', 10: '高' };

/**
 * 平铺模式组 chip 数据（由父层从 group.store 组装；UX 波 2 #7：fg/bg 为
 * groupChipColor 解析后的配色串，null=未知/无色 → 中性样式回退）
 */
export interface BoardGroupChip {
  name: string;
  color: string | null;
  /** 前景（文字/边框）色串；null=未解析出组色 */
  fg: string | null;
  /** 低透明底色串；null=未解析出组色 */
  bg: string | null;
}

interface BoardCardProps {
  task: TaskRow;
  selected: boolean;
  onClick: () => void;
  /** 平铺模式所属组 chip；null / 不传 = 不渲染（泳道模式） */
  groupChip?: BoardGroupChip | null;
}

/** 组色 chip 的 inline 配色（用户内容色豁免设计系统禁 inline 色——UI chrome 才受限） */
function chipStyle(fg: string, bg: string): CSSProperties {
  return { backgroundColor: bg, color: fg, borderColor: fg };
}

export function BoardCard({ task, selected, onClick, groupChip }: BoardCardProps) {
  const status = taskStatusStyle(task.status);
  // 派生「待收尾」（spec §3.5）：与状态徽标并列的提示，不替换 in_progress 真相
  const pendingWrapUp = usePendingWrapUp(task);
  const priorityLabel = PRIORITY_LABEL[task.priority];
  // 循环规则的人话摘要（设计 R9：与设置摘要块同一句；规则模块 describeRecurrence 单源）
  const recurrenceSummary = task.recurrenceRule ? describeRecurrence(task.recurrenceRule) : null;
  const names = useTaskEntityNames(task.workspaceId);
  // 右键菜单定位（null=关）；全状态可开——可编辑态出「编辑」/ 终态出「归档」（UX 波 2 #1）
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const { ref: menuRef, left: menuLeft, top: menuTop } = useClampedMenuPosition<HTMLUListElement>(
    menu?.x ?? 0,
    menu?.y ?? 0,
  );
  // 可编辑态卡的内嵌编辑对话框开关（打开瞬间的 task 快照喂给 EditTaskDialog）
  const [editOpen, setEditOpen] = useState(false);
  // 1.10.0 平行草稿拒收确认弹窗开关
  const [rejectOpen, setRejectOpen] = useState(false);
  const canArchive = isTerminalStatus(task.status);
  const canEdit = isEditableStatus(task.status);
  const canReject = task.origin === 'peer_draft' && task.status === 'draft';

  const handleReject = async (): Promise<void> => {
    try {
      // 拒收 = 行离场 + 发送方 declined 上报：transition cancelled 触发主进程监督器
      // 上报 declined:本地任务已取消；archive 使行从看板消失（既有两级动作承载
      // 「删除该行」——renderer 无独立删除 IPC，见实施报告契约缺口）
      await useTaskStore.getState().transition(task.id, 'cancelled');
      await useTaskStore.getState().archive(task.id);
    } catch (err) {
      showToast(`拒收失败: ${(err as Error).message}`);
    }
  };

  const handleArchive = async (): Promise<void> => {
    try {
      // store.archive：IPC 成功即本地剔除 tasks 行（卡片随之消失）
      await useTaskStore.getState().archive(task.id);
    } catch (err) {
      showToast(`归档失败: ${(err as Error).message}`);
    }
  };

  const handlePin = async (pinned: boolean): Promise<void> => {
    try {
      // store.pin：乐观置 pinnedAt（排序即时生效），失败回滚 + toast
      await useTaskStore.getState().pin(task.id, pinned);
    } catch (err) {
      showToast(`顶置失败: ${(err as Error).message}`);
    }
  };

  return (
    <>
      <button
        type="button"
        aria-pressed={selected}
        onClick={onClick}
        onContextMenu={(e) => {
          // 全状态拦截原生菜单（UX 波 2 #1）。派发链摘出任务看板 P3 后派发行不上板，
          // 原「在途派发行只读不弹」分支随之删除
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
        className={`w-full cursor-pointer rounded-md border bg-canvas px-2.5 py-2 text-left transition-colors hover:border-strong hover:bg-surface-1 ${
          selected ? 'border-focus' : 'border-subtle'
        }`}
      >
      {/* 头部可换行（F1，2026-12-09）：标题 basis 0（flex-1）但带 88px 保底宽度——
          flex 换行判断用「basis 被 min/max 夹过之后的尺寸」。保底值由真机验收量到的
          卡片内容宽 146（184px 泳道）反推：单枚三字状态徽标（进行中 / 待验收，实测 52）
          要留在同一行 → 保底 ≤ 146 − 6 − 52 = 88；两枚芯片（进行中 + 待收尾，实测 108）
          在 232px 列（内容宽 192）也必须换行 → 保底 > 192 − 6 − 108 = 78。取交集最大
          88：一手徽标时 88 + 6 + 52 = 146 ≤ 146（标题长满剩余 100px，与改前的
          flex-1 完全一致）；两枚芯片时 88 + 6 + 108 = 202 > 146（232 列 202 > 192），
          芯片换到第二行并靠右（ml-auto）。旧实现 flex-auto 的 basis 取整行内容宽
          （两字标题就 146），几乎任何标题都会先把徽标推到第二行（真机验收 D1）。
          行间距 gap-y-1；列间距保持改前的 gap-x-1.5 */}
      <div className="flex flex-wrap items-start justify-between gap-x-1.5 gap-y-1">
        <span className="min-w-[88px] flex-1 text-xs font-medium leading-relaxed text-primary">
          {priorityLabel && <span className="mr-0.5 text-status-warning">[{priorityLabel}]</span>}
          #{task.id.slice(0, 6)} · {task.title}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {task.pinnedAt !== null && (
            <Pin
              size={12}
              strokeWidth={1.75}
              fill="currentColor"
              fillOpacity={0.25}
              aria-label="已顶置"
              className="shrink-0 text-accent-500"
            />
          )}
          {task.origin === 'peer_draft' && (
            /* 1.10.0 平行草稿来源徽标（violet tint——对齐 hub 外来任务徽标样式） */
            <span className="inline-flex items-center gap-0.5 text-[11px] leading-none px-1 py-[3px] rounded text-status-violet bg-status-violet-tint whitespace-nowrap shrink-0">
              <Inbox size={11} strokeWidth={1.75} aria-hidden />
              平行草稿
            </span>
          )}
          <span className={status.className}>{status.label}</span>
          {task.blocked && (
            /* M3.3 阻塞派生角标（spec §2.2）：与状态徽标并列，blockedBy 悬停摘要 */
            <span
              className={BLOCKED_STYLE.className}
              title={
                task.blockedBy && task.blockedBy.length > 0
                  ? `等待依赖完成：${task.blockedBy.join('、')}`
                  : '等待未完成依赖'
              }
            >
              <Lock size={16} strokeWidth={1.75} aria-hidden />
              {BLOCKED_STYLE.label}
            </span>
          )}
          {pendingWrapUp && (
            <span className={PENDING_WRAP_UP_STYLE.className} title="任务仍在进行，但宿主会话当前没有运行回合">
              {PENDING_WRAP_UP_STYLE.label}
            </span>
          )}
        </span>
      </div>
      {(groupChip ||
        task.scheduledAt ||
        task.deadlineAt ||
        task.assigneeAgentId ||
        task.recurrenceRule ||
        task.targetTeamId ||
        task.targetSessionId) && (
        <div className="mt-1.5 flex flex-wrap gap-x-2 gap-y-1 text-[11px] text-tertiary">
          {groupChip && (
            groupChip.fg !== null && groupChip.bg !== null ? (
              <span
                className="inline-flex items-center rounded-sm border px-1.5 py-px font-medium"
                style={chipStyle(groupChip.fg, groupChip.bg)}
              >
                {groupChip.name}
              </span>
            ) : (
              <span className="inline-flex items-center rounded-sm bg-surface-2 px-1.5 py-px">
                {groupChip.name}
              </span>
            )
          )}
          {task.scheduledAt && (
            <span className="inline-flex items-center gap-1">
              <Calendar size={11} strokeWidth={1.75} aria-hidden />
              {new Date(task.scheduledAt).toLocaleDateString()}
            </span>
          )}
          {task.deadlineAt && (
            <span className="inline-flex items-center gap-1">
              <Clock size={11} strokeWidth={1.75} aria-hidden />
              {new Date(task.deadlineAt).toLocaleDateString()}
            </span>
          )}
          {/* 执行者（管理 / 展示面：保留并标）：所属插件在本工作空间停用时名字后带「插件已停用」。
              2026-12-07 方案 C：名字单行截断（title 给全名）；标记排在名字右边，排不下才换到名字下方——
              靠外层的 flex-wrap，所以有没有标记都是同一串类名。内层的 min-w-0 / max-w-full 是截断落在
              名字上的前提（嵌套 flex 里不写，名字会撑破卡片）；图标 shrink-0——名字再长也不参与收缩
              （不写时图标和名字按比例分摊收缩，长名下被压成细屑）。外层不加 self-start：分组标签与两行的
              执行者永远上不了同一行（flex 换行按各项的最大内容宽度收行），加了反而让「标签 + 单行执行者」
              的同行配置错位 */}
          {task.assigneeAgentId && (
            <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1">
              <span className="flex min-w-0 max-w-full items-center gap-1">
                <Bot size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />
                <span className="truncate" title={names.agentName(task.assigneeAgentId)}>
                  {names.agentName(task.assigneeAgentId)}
                </span>
              </span>
              {names.agentUnavailable(task.assigneeAgentId) && <UnavailableMemberTag />}
            </span>
          )}
          {/* 循环规则（设计 R10 / 预览 V48）：人话摘要单行截断，title 悬停全文——写法与
              同一行执行者名字的截断一致；图标 shrink-0，文字再长也不参与收缩（不写时
              图标和文字按比例分摊收缩，长文本下被压成细屑） */}
          {recurrenceSummary !== null && (
            <span className="inline-flex min-w-0 max-w-full items-center gap-1">
              <Repeat size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />
              <span className="truncate" title={recurrenceSummary}>
                {recurrenceSummary}
              </span>
            </span>
          )}
          {task.targetTeamId && (
            <span className="inline-flex items-center gap-1">
              <Users size={11} strokeWidth={1.75} aria-hidden />
              {names.teamName(task.targetTeamId)}
            </span>
          )}
          {task.targetSessionId && (
            <span className="inline-flex items-center gap-1">
              <MessagesSquare size={11} strokeWidth={1.75} aria-hidden />
              {names.sessionTitle(task.targetSessionId)}
            </span>
          )}
        </div>
      )}
      {task.status === 'in_progress' && task.startedAt && (
        <div className="mt-1 text-[11px] text-tertiary">
          已用 {Math.round((Date.now() - task.startedAt) / 60000)} min · {task.toolCallsUsed} 工具调用
        </div>
      )}
      {task.status === 'failed' && task.errorMessage && (
        /* 失败 errorMessage 一行（预览定值清单 #10）：TriangleAlert 11px + error 字
           11px 一行截断，title 悬停全文；详情面板（T24）见完整上下文 */
        <div className="mt-1 flex min-w-0 items-center gap-1 text-[11px] text-status-error" title={task.errorMessage}>
          <TriangleAlert size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />
          <span className="truncate">{task.errorMessage}</span>
        </div>
      )}
      </button>
      {menu && (
        <>
          {/* 全屏遮罩：点击或右键关闭菜单（照 FileContextMenu 先例） */}
          <div
            className="fixed inset-0 z-40"
            onClick={() => setMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu(null);
            }}
          />
          <ul
            ref={menuRef}
            aria-label={`任务菜单 ${task.title}`}
            className="fixed z-50 min-w-[120px] rounded border border-subtle bg-surface-1 py-1 text-sm text-secondary shadow-lg"
            style={{ left: menuLeft, top: menuTop }}
          >
            {/* 顶置开关（迁移 050）：全状态可用；重复 pin 刷新时间戳=重新压顶 */}
            <li>
              <button
                type="button"
                onClick={() => {
                  setMenu(null);
                  void handlePin(task.pinnedAt === null);
                }}
                className="flex w-full items-center gap-1.5 px-3 py-1 text-left hover:bg-surface-3"
              >
                {task.pinnedAt === null ? (
                  <Pin size={12} strokeWidth={1.75} aria-hidden />
                ) : (
                  <PinOff size={12} strokeWidth={1.75} aria-hidden />
                )}
                {task.pinnedAt === null ? '顶置' : '取消顶置'}
              </button>
            </li>
            {canReject && (
              <li>
                <button
                  type="button"
                  onClick={() => {
                    setMenu(null);
                    setRejectOpen(true);
                  }}
                  className="flex w-full items-center gap-1.5 px-3 py-1 text-left text-status-error hover:bg-surface-3"
                >
                  <CircleSlash size={12} strokeWidth={1.75} aria-hidden />
                  拒收
                </button>
              </li>
            )}
            {canArchive ? (
              <li>
                <button
                  type="button"
                  onClick={() => {
                    setMenu(null);
                    void handleArchive();
                  }}
                  className="flex w-full items-center gap-1.5 px-3 py-1 text-left hover:bg-surface-3"
                >
                  <Archive size={12} strokeWidth={1.75} aria-hidden />
                  归档
                </button>
              </li>
            ) : canEdit ? (
              <li>
                <button
                  type="button"
                  onClick={() => {
                    setMenu(null);
                    setEditOpen(true);
                  }}
                  className="flex w-full items-center gap-1.5 px-3 py-1 text-left hover:bg-surface-3"
                >
                  <Pencil size={12} strokeWidth={1.75} aria-hidden />
                  编辑
                </button>
              </li>
            ) : null}
          </ul>
        </>
      )}
      {canEdit && (
        <EditTaskDialog
          open={editOpen}
          onClose={() => setEditOpen(false)}
          onSaved={() => {
            // store.update 已本地更新 tasks 行，卡片随父层 store 订阅重渲染，无需额外刷新
          }}
          task={task}
          workspaceId={task.workspaceId}
        />
      )}
      {rejectOpen && (
        <ConfirmDialog
          title="拒收平行草稿"
          message={`拒收后该草稿将从看板移除，发送方将收到拒收通知。「${task.title}」`}
          confirmLabel="拒收"
          onConfirm={() => void handleReject()}
          onClose={() => setRejectOpen(false)}
        />
      )}
    </>
  );
}
