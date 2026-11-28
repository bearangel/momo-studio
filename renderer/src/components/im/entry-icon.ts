// renderer/src/components/im/entry-icon.ts
//
// EntryIcon → lucide 组件的渲染映射（D5 收敛——原在 SubAgentEntry.tsx 与
// ReceiptRow.tsx 各持一份逐字相同的表，先例 components/plugins/panel-icons.ts）。
// 语义单源仍在 lib/sub-agent-entry.ts（entryVisualFor / receiptRowModel 产出
// 图标名），本模块只做「图标名 → 组件」的纯渲染查表，消费方 = 条目行
// （SubAgentEntry）与回执行（ReceiptRow）。
import type { EntryIcon } from '../../lib/sub-agent-entry';
import {
  Clock,
  CircleCheck,
  CircleSlash,
  CircleX,
  Hourglass,
  Loader2,
  PauseCircle,
  Send,
} from 'lucide-react';

/** EntryIcon → lucide 组件（纯渲染映射；语义单源在 lib/sub-agent-entry） */
export const ENTRY_ICON: Record<EntryIcon, typeof Clock> = {
  clock: Clock,
  loader: Loader2,
  hourglass: Hourglass,
  'circle-check': CircleCheck,
  'pause-circle': PauseCircle,
  'circle-slash': CircleSlash,
  'circle-x': CircleX,
  send: Send,
};
