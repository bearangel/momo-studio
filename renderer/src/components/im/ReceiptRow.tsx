// renderer/src/components/im/ReceiptRow.tsx
//
// 回执行组件（spec 2026-11-26-autonomous-leader-continuous-reply §7.3）：
// 子 agent 结果落定时写入对话流的紧凑状态行——淡底 + 左侧同色相细条 + 图标
// + 名字加状态词 + 摘要 + 右侧耗时，点击整行走运行面板链定位。
//
// 数据纪律：
//   - 展示信息只取两处：结构化标记（parseReceiptMeta——状态/链号）与任务行
//     （task store——摘要首行/耗时）。**不解析 message.body 的标题行**（标题
//     措辞属主进程且可变；SystemEventCard 的旧标题渲染是另一套渲染，与本组件
//     无关）——状态词/色调/图标语义单源 = lib/sub-agent-entry.ts 的
//     receiptRowModel（§7.3 定值表），本组件零状态映射。
//   - 何时被渲染进对话流、子 agent 名（props.name）与周期号（props.cycleNo）
//     从哪来 = 回复组容器（下一任务）的事；本组件只按 props 与 store 工作。
//   - 状态词是回执落定时刻的快照（标记携带），不随链实时态改写——回执行的
//     语义是「那次结果如何」，与条目（链实时态）分工不同。
// 设计纪律：样式取值与 SubAgentEntry 同一套（BADGE_TONE_CLASSES 同对 token、
//   12px 行基字号、11px 摘要/耗时、PanelRightOpen 12px、真原生 button 的
//   Enter/Space 激活链）；淡底取 status-*-tint，左条 border-l-2 + 同色相实色
//   （neutral 无状态色相——沿用徽章 neutral 口径 surface-3/secondary，左条取
//   中性 border-strong）。
import {
  CircleCheck,
  CircleSlash,
  CircleX,
  Hourglass,
  Loader2,
  PanelRightOpen,
  PauseCircle,
  Clock,
  Send,
} from 'lucide-react';
import { cn } from '../../lib/cn';
import { parseReceiptMeta } from '../../lib/receipt-meta';
import { formatHHmm } from '../../lib/time';
import {
  formatElapsed,
  receiptRowModel,
  type EntryIcon,
  type EntryTone,
} from '../../lib/sub-agent-entry';
import type { ImMessage } from '../../ipc/types';
import { useTaskStore } from '../../stores/task.store';
import { useRunPanelStore } from '../../stores/run-panel.store';

export interface ReceiptRowProps {
  /** 回执行消息行（context_json 须带合法回执结构化标记，否则整行不渲染） */
  message: ImMessage;
  /** 子 agent 名（回复组容器从派发段/成员表解析后透传——本组件不反查） */
  name: string;
  /** 链所属周期号（点击定位键；未分组 / 空窗 = null） */
  cycleNo: number | null;
}

/** EntryIcon → lucide 组件（纯渲染映射；语义单源在 receiptRowModel——与 SubAgentEntry 同形查表） */
const ENTRY_ICON: Record<EntryIcon, typeof Clock> = {
  clock: Clock,
  loader: Loader2,
  hourglass: Hourglass,
  'circle-check': CircleCheck,
  'pause-circle': PauseCircle,
  'circle-slash': CircleSlash,
  'circle-x': CircleX,
  send: Send,
};

/**
 * 回执行容器 tone → 类名（§7.3：状态色调淡底 + 状态色文字 + 2px 同色相实色
 * 左条）。底色/文字六格与 `BADGE_TONE_CLASSES` 逐字相同（同源不另造色对），
 * 每格附加左条 border 色：success/warning/error/violet 取同色相状态实色
 * （语义 token border-status-*，border-l-2 写法同 HumanRequestPanel 引用块）；
 * neutral 无状态色相（徽章 neutral 口径 = surface-3/secondary），左条取中性
 * border-strong。回执行四态只落在 success/error/neutral/warning 四格，全六键
 * 是 Record<EntryTone, string> 的类型完整性要求。
 */
const RECEIPT_TONE_CLS: Record<EntryTone, string> = {
  neutral: 'bg-surface-3 text-secondary border-strong',
  accent: 'bg-surface-active text-accent-600 dark:text-accent-300 border-accent-500',
  success: 'bg-status-success-tint text-status-success border-status-success',
  warning: 'bg-status-warning-tint text-status-warning border-status-warning',
  error: 'bg-status-error-tint text-status-error border-status-error',
  violet: 'bg-status-violet-tint text-status-violet border-status-violet',
};

export function ReceiptRow({ message, name, cycleNo }: ReceiptRowProps): JSX.Element | null {
  // 结构化标记门（§8）：形状不合按无标记处理，整行不渲染（维持旧口径）。
  // 纯函数在 hooks 前调用；taskId 缺省让下方 store selector 不订阅具体行。
  const meta = parseReceiptMeta(message.contextJson);
  const taskId = meta === null ? undefined : meta.taskId;

  // store 订阅粒度（与 SubAgentEntry 同形）：taskId 缺 → undefined 不订阅具体行
  const task = useTaskStore((s) => (taskId !== undefined ? s.tasks.find((t) => t.id === taskId) : undefined));
  const focusChain = useRunPanelStore((s) => s.focusChain);

  if (meta === null) return null;

  const model = receiptRowModel(meta.status, task, Date.now());
  const StatusIcon = ENTRY_ICON[model.icon];
  // 摘要已在模型里压成首行（无任务行 → null）；耗时口径同条目
  const elapsedText = model.elapsedMs !== null ? formatElapsed(model.elapsedMs) : null;
  // 落库时刻（AL-R27：预览定值「耗时 · 时刻」——时刻 = 回执行这一行落库的时间，
  // 来自消息行自身 createdAt，恒在场；格式复用消息时间单源 formatHHmm，与
  // MessageFrame 头部时间同款）
  const timeText = formatHHmm(message.createdAt);

  // 点击整行 → 运行面板链级定位（§7.3「同条目」）：taskId 来自结构化标记
  // （parse 已验证非空），恒有链级目标——focusChain(taskId, cycleNo)，cycleNo
  // null 透传为未分组兜底组（run-panel.store 口径）。真原生 button 的
  // Enter/Space 激活即 click——无自定义 onKeyDown。
  const handleClick = (): void => {
    focusChain(meta.taskId, cycleNo);
  };

  // 耗时 · 时刻（AL-R27 预览定值，分隔符「 · 」）：耗时缺省（无任务行/缺界点）
  // 时只显示时刻——时刻来自消息行本身，恒在场，右侧段恒渲染
  const metaText = elapsedText !== null ? `${elapsedText} · ${timeText}` : timeText;

  /**
   * 整行可达名（§7.3「同条目的可达名纪律」+ AL-R27）：名字，状态词，摘要，耗时，
   * 时刻，打开运行面板；摘要/耗时缺省时该段整段省略（时刻恒在），Label in
   * Name——可达名含全部可见文本。
   */
  const ariaLabel = [
    name,
    model.statusWord,
    ...(model.summary !== null ? [model.summary] : []),
    ...(elapsedText !== null ? [elapsedText] : []),
    timeText,
    '打开运行面板',
  ].join('，');

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-label={ariaLabel}
      // 行基字号 12px（§7.3「文本 12px」）；padding/圆角与条目行同款
      // （py-1 px-2 rounded）；左条 border-l-2 由 tone 表提供色（占位 2px 与
      // 预览的 inset 2px 条视觉同构）
      className={cn(
        'flex w-full cursor-pointer items-center gap-1.5 rounded border-l-2 px-2 py-1 text-left text-xs transition-colors',
        RECEIPT_TONE_CLS[model.tone],
      )}
    >
      <StatusIcon size={12} strokeWidth={1.75} aria-hidden />
      {/* 子 agent 名（§7.3：text-primary、500） */}
      <span className="shrink-0 font-medium text-primary">{name}</span>
      {/* 状态词（§7.3：同状态色——继承容器的 text-status-*，不另设色） */}
      <span className="shrink-0 whitespace-nowrap">{model.statusWord}</span>
      {model.summary !== null && (
        <span className="min-w-0 truncate text-[11px] text-secondary" title={model.summary}>
          {model.summary}
        </span>
      )}
      {/* 右侧一段（§7.3 + AL-R27）：「耗时 · 时刻」同款 11px text-tertiary +「打开运行面板」图标 */}
      <span className="ml-auto shrink-0 whitespace-nowrap text-[11px] text-tertiary">{metaText}</span>
      <PanelRightOpen size={12} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
    </button>
  );
}
