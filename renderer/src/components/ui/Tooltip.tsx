// renderer/src/components/ui/Tooltip.tsx
// 轻量悬浮提示：hover 与键盘 focus 均可触发。
// 2026-12-25 整分支评审修复：未激活时不渲染节点（旧版常驻 DOM 仅 opacity-0——隐藏文案会
// 污染文本查询 / 无障碍树，曾与 @ 菜单组头撞名导致 e2e strict mode 多命中）；显示时
// 通过 id + aria-describedby 关联触发元素。
import { cloneElement, isValidElement, useId, useState, type ReactNode } from 'react';
import { cn } from '../../lib/cn';

interface Props {
  content: string;
  side?: 'top' | 'bottom';
  children: ReactNode;
}

export function Tooltip({ content, side = 'top', children }: Props) {
  const [open, setOpen] = useState(false);
  const tipId = useId();
  const trigger = isValidElement<{ 'aria-describedby'?: string }>(children)
    ? cloneElement(children, {
        'aria-describedby': open ? tipId : children.props['aria-describedby'],
      })
    : children;

  return (
    <span
      className="relative inline-flex"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocusCapture={() => setOpen(true)}
      onBlurCapture={() => setOpen(false)}
    >
      {trigger}
      {open && (
        <span
          id={tipId}
          role="tooltip"
          className={cn(
            'pointer-events-none absolute left-1/2 z-50 -translate-x-1/2 whitespace-nowrap rounded px-2 py-1 text-xs',
            'border border-subtle bg-surface-3 text-primary shadow-lg',
            side === 'top' ? 'bottom-full mb-1.5' : 'top-full mt-1.5',
          )}
        >
          {content}
        </span>
      )}
    </span>
  );
}
