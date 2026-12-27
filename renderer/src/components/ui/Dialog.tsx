// renderer/src/components/ui/Dialog.tsx
// 模态弹窗原子件：portal 到 body + 遮罩 + Esc/点遮罩关闭。
// Esc 在 capture 阶段拦截并阻断同窗口其余 Esc 监听——弹窗内 Esc 只关弹窗，
// 不再同时触发宿主视图（如 SettingsView 全局返回）的双触发问题。
// 扩展点（任务 14b）：自管 Esc 的弹层控件（如 SkillCategoryField 候选下拉）
// 展开期间经 lib/escape-consumers 登记根元素，这里在关弹窗之前先问登记表——
// 事件目标落在登记根内则只消费（收弹层）、不关弹窗；没有任何登记时行为逐字不变。
import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../../lib/cn';
import { consumeEscape } from '../../lib/escape-consumers';

/** 全屏遮罩 class（单一真相源，F3 关系化）：ui/Dialog 与 Tier A 阻断卡
 *  （AgentOpConfirmCard 等自绘遮罩卡）共同消费——改遮罩视觉一处定义两处
 *  生效，测试锁「引用同源」而非比对硬编码字面量 */
export const OVERLAY_CLASS = 'fixed inset-0 z-50 bg-backdrop';

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  children?: ReactNode;
  footer?: ReactNode;
  /** 内容区宽度 px，默认 480 */
  width?: number;
  /** 容器可访问名覆盖（默认取 title）——弹窗内控件 aria-label 与标题撞名时用它区分 */
  ariaLabel?: string;
  /** 标题前置图标（16px lucide 语义位；缺省不渲染——存量调用方零变化） */
  icon?: ReactNode;
  /** 标题行右侧扩展位（ml-auto——如新建任务弹窗的单/批量 seg + 关闭钮） */
  headerExtra?: ReactNode;
  /** 追加进 body 容器的类（经 cn() 合并，冲突类以后者为准——如双栏壳改 flex-col + overflow-hidden + min-h-0） */
  bodyClassName?: string;
  /** 紧凑内距（16px）：确认弹窗预览定值（2026-12-27 沙箱权限模型）；缺省保持既有 20px */
  compact?: boolean;
}

export function Dialog({ open, onClose, title, children, footer, width = 480, ariaLabel, icon, headerExtra, bodyClassName, compact = false }: Props) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        // capture 阶段最先执行，阻断同窗口其余 Esc 监听（如 SettingsView 全局返回）——弹窗内 Esc 只关弹窗
        e.stopImmediatePropagation();
        // 自管 Esc 的控件（如分类候选下拉）展开期间先消费：只收起弹层、不关弹窗
        if (consumeEscape(e)) return;
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    // 仅当内部无元素持焦时聚焦容器（autoFocus 输入框优先）；tabIndex=-1 使容器可编程聚焦
    if (dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
      dialogRef.current.focus();
    }
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [open, onClose]);

  if (!open) return null;

  const padX = compact ? 'px-4' : 'px-5';

  return createPortal(
    <>
      <div className={OVERLAY_CLASS} onClick={onClose} aria-hidden />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel ?? title}
        tabIndex={-1}
        className={cn(
          'fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100vh-2rem)] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg border border-strong bg-surface-1 shadow-2xl outline-none',
        )}
        style={{ width }}
      >
        <header className={cn('flex items-center gap-2 pb-3 pt-4', padX)}>
          {icon}
          <h2 className="text-sm font-semibold text-primary">{title}</h2>
          {headerExtra !== undefined && (
            <div className="ml-auto flex items-center gap-1.5">{headerExtra}</div>
          )}
        </header>
        {/* 内容区可滚动（滚动条槽不在这里全局加——2026-12-09 真机验收 D2：那会让
            双栏壳的 overflow-hidden 内容区右侧也多出 8px。需要防横移的弹窗〔新建 / 编辑任务〕
            让槽落在弹窗自己的左栏滚动容器上，不经 bodyClassName 传给内容区壳） */}
        <div className={cn('flex-1 overflow-auto text-[13px] text-secondary', padX, compact ? 'pb-4' : 'pb-2', bodyClassName)}>
          {children}
        </div>
        {footer ? <footer className={cn('flex justify-end gap-2 py-4', padX)}>{footer}</footer> : null}
      </div>
    </>,
    document.body,
  );
}
