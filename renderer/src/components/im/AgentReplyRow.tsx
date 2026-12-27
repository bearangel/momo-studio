// renderer/src/components/im/AgentReplyRow.tsx
//
// 回复组行级渲染（时间线虚拟化 spec 2026-12-13 §2.1「行级展平」，Task 5）：
// flat 序的单条组行——组外框的行级装饰在此拼装。虚拟化粒度 = 单条消息行（组级
// 整块 item 是反目标：几百行的连续回复组会成为单个数万 px 的 item，部分可见
// 即整组挂载）。行位三分（组区间由 FlatRow.group 的 index/total 给出）：
//   - 首行（group.index === 0，恒为 agent 行——分组规则只由 agent 行开组）：
//     组框头——头像 + 名字/时间（§7.2 头部取首行、整组一次）+ 框顶（上边框 +
//     顶部圆角 + 上内边距）
//   - 中间行：左右框（border-x；空行零 DOM——左右框由相邻行无缝衔接）
//   - 末行（group.index === group.total - 1）：框底（下边框 + 底部圆角 + 下内
//     边距）+ 组级状态行（GroupStatusRow 随末行；组态计算 useReplyGroupDerivations
//     只在末行组件跑一次）+ continuedBelow 断开衔接（随末行）
// 单行组（首 = 末）：完整外框 + 头部 + 状态行（与改前单行组视觉等价）。
//
// 行容器契约（供测试断言与 §2.5 DOM 行数锁）：每个顶层行一个容器——
// `data-ml-row` + `id=msg-<id>` 锚（§7.9 定位；锚点自组内行迁到行容器，每行恰
// 一个——改前锚点在 GroupAgentRow / 回执行包装上）；组首/末行带
// `data-group-first` / `data-group-last` 边界锚。
//
// §7.7 空组抑制（等价于改前「整组不渲染」）：组的全部行都 blank → 该组行全部
// 不渲染——首行与组内回执行行经 useGroupHasContent 门（短路布尔 selector），
// 末行经组级派生的 allBlank，中间 agent 行按自身空行判定（空行零 DOM，与改前
// GroupAgentRow 返回 null 等价）。改前「allBlank 连带吞掉组内回执行」的口径
// 由回执行行同款门保留。
//
// 视觉 token 与 MessageFrame 同源（脚手架逐类名复刻；jsdom 量不了布局——等价
// 断言打结构层：消息集不丢、组边界标记在、状态行随末行）。
import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { formatHHmm } from '../../lib/time';
import { isReceiptRow } from '../../lib/receipt-meta';
import type { ImMessage } from '../../ipc/types';
import { useStreamStore } from '../../stores/stream.store';
import { useRemoteSenderAvatar } from '../../lib/useBotNames';
import { avatarEmoji, shortName } from './avatars';
import { ReceiptRow } from './ReceiptRow';
import {
  GroupAgentRow,
  GroupStatusRow,
  hasAgentRowAfter,
  isBlankAgentRow,
  useGroupHasContent,
  useReceiptRowInfo,
  useReplyGroupDerivations,
} from './AgentReplyGroup';
import type { FlatRow } from '../../lib/timeline-items';

/** FlatRow.group 的非空形态（组区间 + 组行原数组引用） */
type GroupInfo = NonNullable<FlatRow['group']>;

export interface AgentReplyRowProps {
  /** flat 行（group 恒非空——独立行不经本组件，由 MessageList 的独立分支渲染） */
  row: FlatRow;
  /** bot 配置名（优先于 shortName 显示——首行头部用） */
  senderName?: string;
  /** 末行是滚动承接基行且下一条目是用户消息（MessageList 只对末行传真值） */
  continuedBelow: boolean;
}

/**
 * 回复组单行渲染（Task 6 的 Virtuoso itemContent 直接复用）。按行位分派到
 * 首/中/末行子组件——各持各的订阅与组态计算（hooks 不跨行位共享）；行位只会
 * 从末行向中间行迁移（组追加新行时），React 按组件类型切换自然卸载重挂，
 * 组态计算随末行迁移、每组件一次与改前同阶。
 */
export function AgentReplyRow({ row, senderName, continuedBelow }: AgentReplyRowProps): JSX.Element | null {
  const group = row.group;
  if (group === null) return null; // 独立行不经本组件（防御——MessageList 分支保证）
  if (group.index === group.total - 1) {
    return (
      <GroupLastRow
        message={row.message}
        group={group}
        senderName={senderName}
        continuedBelow={continuedBelow}
      />
    );
  }
  if (group.index === 0) {
    return <GroupFirstRow message={row.message} group={group} senderName={senderName} />;
  }
  return <GroupMiddleRow message={row.message} group={group} />;
}

/** 组行公共 props */
interface GroupRowProps {
  message: ImMessage;
  group: GroupInfo;
}

/**
 * 行容器 + 组框脚手架（MessageFrame 同款 token 的行级拆分）：外层 flex 行
 * （头像列 + 90% 内容列）；框的上下外边距只落首/末行（改前整组一次 py-1 的
 * 上/下半）；框片段按行位拼接（首行框顶 border-b-0 + rounded-t-lg + pt-2 /
 * 中间行 border-x / 末行框底 border-t-0 + rounded-b-lg + pb-2 / 单行组整框
 * rounded-lg + py-2——改前整框 py-2 的拆分等价物）。首行框片段带
 * `data-testid="reply-group-box"`（组外框的结构锚，整组恰一个）。
 */
function RowFrame({ message, group, senderName, isFirst, isLast, children }: GroupRowProps & {
  senderName?: string;
  /** 组首行（框头 + 框顶；单行组 = 首=末 → 整框） */
  isFirst: boolean;
  /** 组末行（框底；组状态行随行） */
  isLast: boolean;
  children: ReactNode;
}): JSX.Element {
  const single = isFirst && isLast;
  // 镜像行头像（任务 12，设计 §7.7）：远端发送者取本地同 slug 成员的 iconEmoji，
  // 取不到回落 avatarEmoji 的稳定哈希——hook 先于任何条件渲染（rules of hooks）
  const senderAvatar = useRemoteSenderAvatar(group.sender);
  return (
    <div
      data-ml-row
      id={`msg-${message.id}`}
      data-group-first={isFirst || undefined}
      data-group-last={isLast || undefined}
      className={cn('flex flex-row gap-2 px-4', single ? 'py-1' : isFirst ? 'pt-1' : isLast ? 'pb-1' : undefined)}
      style={{ minWidth: 0, overflow: 'hidden' }}
    >
      {isFirst ? (
        <div className="w-8 h-8 shrink-0 rounded-full bg-surface-2 flex items-center justify-center text-base select-none">
          {senderAvatar ?? avatarEmoji(group.sender)}
        </div>
      ) : (
        /* 头像列占位（不设固定高度——行高由内容列决定，组内行自然流动） */
        <div className="w-8 shrink-0" />
      )}
      <div
        className="flex flex-col gap-0.5 items-start"
        style={{ minWidth: 0, width: '90%', overflow: 'hidden' }}
      >
        {isFirst && (
          <span className="px-1 text-xs text-secondary">
            {senderName ?? shortName(group.sender)}
            <span className="ml-2 text-[11px] text-tertiary">{formatHHmm(message.createdAt)}</span>
          </span>
        )}
        <div
          data-testid={isFirst ? 'reply-group-box' : undefined}
          className={cn(
            'group bg-surface-2 text-primary px-3 text-sm break-words',
            single
              ? 'border border-subtle rounded-lg py-2'
              : isFirst
                ? 'border border-subtle border-b-0 rounded-t-lg pt-2'
                : isLast
                  ? 'border border-subtle border-t-0 rounded-b-lg pb-2'
                  : 'border-x border-subtle',
          )}
          style={{ overflow: 'hidden', minWidth: 0, width: '100%', maxWidth: '100%' }}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

/**
 * 组首行（agent 行恒为首行——分组规则只由 agent 行开组）：组框头 + 框顶。
 * §7.7 空组抑制的门在此——整组全空时首行也不渲染（无外框、无头部，等价于
 * 改前「整组不渲染」；首行自身非空即组非全空，短路 O(1)）。
 */
function GroupFirstRow({ message, group, senderName }: GroupRowProps & { senderName?: string }): JSX.Element | null {
  const hasContent = useGroupHasContent(group.messages);
  if (!hasContent) return null;
  return (
    <RowFrame message={message} group={group} senderName={senderName} isFirst isLast={false}>
      <GroupAgentRow message={message} showInlineError={hasAgentRowAfter(group.messages, group.index)} />
    </RowFrame>
  );
}

/** 组中间行分派（agent 行 / 回执行行——两形态订阅面不同，各自成组件） */
function GroupMiddleRow({ message, group }: GroupRowProps): JSX.Element | null {
  if (isReceiptRow(message)) {
    return <GroupMiddleReceiptRow message={message} group={group} />;
  }
  return <GroupMiddleAgentRow message={message} group={group} />;
}

/**
 * 组中间 agent 行：左右框。空行零 DOM（§7.7——与改前 GroupAgentRow 返回 null
 * 等价：不占行容器、无锚点；空行不占框片段，左右框由相邻行无缝衔接——空行
 * 片段高度为 0，相邻片段上下相接边框连续）。
 */
function GroupMiddleAgentRow({ message, group }: GroupRowProps): JSX.Element | null {
  const hasContent = useStreamStore((s) => !isBlankAgentRow(message, s.streams.get(message.id)));
  if (!hasContent) return null;
  return (
    <RowFrame message={message} group={group} isFirst={false} isLast={false}>
      <GroupAgentRow message={message} showInlineError={hasAgentRowAfter(group.messages, group.index)} />
    </RowFrame>
  );
}

/**
 * 组中间回执行行：左右框 + AL-R28 外边距锚点容器。空组抑制门与首行同款——
 * 改前 allBlank 整组不渲染会连带吞掉组内回执行，行级拆分后按同一判定面
 * （agent 行全空）保留该口径。
 */
function GroupMiddleReceiptRow({ message, group }: GroupRowProps): JSX.Element | null {
  const hasContent = useGroupHasContent(group.messages);
  const receiptInfo = useReceiptRowInfo(message);
  if (!hasContent) return null;
  return (
    <RowFrame message={message} group={group} isFirst={false} isLast={false}>
      <div className="mt-3 mb-2">
        <ReceiptRow message={message} name={receiptInfo.name} cycleNo={receiptInfo.cycleNo} />
      </div>
    </RowFrame>
  );
}

/**
 * 组末行：框底（或单行组整框）+ 组级状态行 + continuedBelow 断开衔接。
 * 组态计算（useReplyGroupDerivations——blankKey / 聚合计数 / runState /
 * continuedLabel / allBlank）只在此跑一次；§7.7 空组抑制走 allBlank。
 * 末行 agent 行 = 末 agent 行：错误框归组级状态行（showInlineError=false）。
 */
function GroupLastRow({ message, group, senderName, continuedBelow }: GroupRowProps & {
  senderName?: string;
  continuedBelow: boolean;
}): JSX.Element | null {
  const derivs = useReplyGroupDerivations(group.messages, continuedBelow);
  const receiptInfo = useReceiptRowInfo(message); // 末行为回执行时的名字/周期号（agent 行不消费）
  if (derivs.allBlank) return null;
  const isFirst = group.index === 0;
  return (
    <RowFrame message={message} group={group} senderName={senderName} isFirst={isFirst} isLast>
      {isReceiptRow(message) ? (
        <div className="mt-3 mb-2">
          <ReceiptRow message={message} name={receiptInfo.name} cycleNo={receiptInfo.cycleNo} />
        </div>
      ) : (
        <GroupAgentRow message={message} showInlineError={false} />
      )}
      <GroupStatusRow derivs={derivs} />
    </RowFrame>
  );
}
