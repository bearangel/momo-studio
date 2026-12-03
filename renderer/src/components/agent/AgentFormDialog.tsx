// renderer/src/components/agent/AgentFormDialog.tsx
//
// agent 配置统一双栏表单壳（840px）：左栏基本信息、右栏能力面板，
// 后续 MemberEditDialog / AgentConfigDialog 在其上填充两栏内容。
//
// 布局契约（滚动防线）：Dialog body 经 bodyClassName 改为 flex-col +
// overflow-hidden + min-h-0；两栏容器 min-h-0，左栏 overflow-y-auto，
// 右栏 min-h-0——壳只保证行高可收缩，右栏滚动区由面板内容自带。
import type { ReactNode } from 'react';
import { Dialog } from '../ui/Dialog';

export interface AgentFormDialogProps {
  title: string;
  onClose: () => void;
  /** 左栏：基本信息 */
  left: ReactNode;
  /** 右栏：能力面板 */
  right: ReactNode;
  footer?: ReactNode;
  ariaLabel?: string;
}

export function AgentFormDialog({ title, onClose, left, right, footer, ariaLabel }: AgentFormDialogProps): JSX.Element {
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      width={840}
      bodyClassName="flex flex-col overflow-hidden min-h-0"
      footer={footer}
      ariaLabel={ariaLabel}
    >
      <div data-testid="agent-form-columns" className="flex-1 min-h-0 grid grid-cols-[264px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-5">
        <div data-testid="agent-form-left" className="flex min-h-0 flex-col gap-3 overflow-y-auto">{left}</div>
        <div data-testid="agent-form-right" className="flex min-h-0 flex-col">{right}</div>
      </div>
    </Dialog>
  );
}
