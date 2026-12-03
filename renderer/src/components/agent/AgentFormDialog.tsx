// renderer/src/components/agent/AgentFormDialog.tsx
//
// agent 配置统一双栏表单壳（1000px——2026-12-03 由 840 调宽：目录 148 放不下插件分组名，
// 弹窗与目录一起加宽，用户裁定）：左栏基本信息、右栏能力面板，
// MemberEditDialog / AgentConfigDialog 在其上填充两栏内容。
//
// 布局契约（滚动防线）：Dialog body 经 bodyClassName 改为 flex-col +
// overflow-hidden + min-h-0；两栏容器 min-h-0，左栏 overflow-y-auto，
// 右栏 min-h-0——壳只保证行高可收缩，右栏滚动区由面板内容自带。
//
// ReadOnlyField（裁定 R-P3）：左栏的只读文本行，成员编辑 / 配置预置两个弹窗共用——不要各写一份。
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

export interface ReadOnlyFieldProps {
  /** 字段名（14px 次级文字），如「名称」「标识符」 */
  label: string;
  /** 只读值（13px 主文字） */
  value: string;
  /** 落在值上的查询锚点（ro-name / ro-slug …）；缺省不渲染 data-testid */
  testId?: string;
}

/**
 * 只读文本行（预览 rev2 的 .ro-text）：字段名在上、值在下，值的上下内边距 9.5px——
 * 与可编辑输入行同一视觉节奏，但没有输入控件（纯展示，不可聚焦、不可改）。
 * 要把它放进行布局（如图标 + 名称同行）时在外面包一层，本组件不收 className。
 */
export function ReadOnlyField({ label, value, testId }: ReadOnlyFieldProps): JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-sm leading-[21px] text-secondary">{label}</span>
      <span data-testid={testId} className="break-words py-[9.5px] text-[13px] leading-[19.5px] text-primary">
        {value}
      </span>
    </div>
  );
}

export function AgentFormDialog({ title, onClose, left, right, footer, ariaLabel }: AgentFormDialogProps): JSX.Element {
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      width={1000}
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
