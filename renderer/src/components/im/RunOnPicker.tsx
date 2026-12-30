// renderer/src/components/im/RunOnPicker.tsx
//
// 发起器「运行在」选择器（远端会话 · 步 3 直接新建，设计
// docs/specs/2026-12-30-remote-session-step2-step3-design.md §5.1；定值照已批准预览
// .omo/previews/2026-12-30-remote-session-run-on.html 的定值 9 / 11）：
//   - 按钮（定值 9）：过滤条右端；默认无边框 text-secondary 11.5px、Monitor 12 +
//     「运行在：本机」+ ChevronDown 12；选了子节点加 border-subtle + bg-surface-active +
//     强调色 + 字重 500；菜单展开期间 border-focus。
//   - 菜单（定值 11）：宽 280、圆角 6、bg-surface-1、shadow-lg；最大高度 240px 内滚
//     （候选多时不再被面板的 overflow-hidden 裁掉，定值自拟——候选少时外观不变）；
//     每项都是 menuitemradio + aria-checked（「本机」= value === null），当前项右侧
//     Check 13 取强调色；有候选时分组头「子节点 · 已镜像「{工作空间名}」」+ 候选项
//     （在线圆点 + 节点名，px 12 py 8、13px）。候选为空时只有「本机」、无分组头。
//   - 键盘可达（修复轮 1）：展开时聚焦首项、↑↓ 在菜单项间循环、Esc / 选中后焦点
//     回触发按钮；展开态经 onMenuOpenChange 上报，发起器菜单开着时全局键盘让位。
//   - 提示行（定值 10，testid launcher-run-on-hint）是发起器面板布局里的一整行，
//     由 SessionLauncher 渲染，不在本组件。
//
// 菜单关闭的边界：点选即回值并收起（焦点回触发按钮）；点组件外（document mousedown）
// 收起但不抢焦点——用户点哪儿焦点在哪儿，回灌触发按钮会把用户点中的输入框焦点抢走；
// 菜单开着时 Esc 只收菜单（document 级监听 + stopPropagation，先于发起器
// 挂在 window 上的全局 Esc——那边会直接关面板）。
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Check, ChevronDown, Monitor } from 'lucide-react';
import { cn } from '../../lib/cn';
import type { RunOnCandidate } from '../../lib/use-run-on-candidates';

export interface RunOnPickerProps {
  /** 候选节点（useRunOnCandidates 的过滤结果；空 = 只有「本机」一项） */
  candidates: RunOnCandidate[];
  /** 当前工作空间名（分组头文案「子节点 · 已镜像「…」」用） */
  workspaceName: string;
  /** 当前选中：null = 本机 */
  value: RunOnCandidate | null;
  onChange(value: RunOnCandidate | null): void;
  disabled?: boolean;
  /**
   * 菜单展开态变化时上报（发起器据此在菜单开着时让位全局键盘——Tab / ↑↓ 不再被
   * 切分段 / 移列表行拿走）。卸载时按收起上报 false：发起器关闭时本组件随面板卸载，
   * 不上报的话发起器的让位状态残留 true、重开后全局键盘全废。
   */
  onMenuOpenChange?: (open: boolean) => void;
}

export function RunOnPicker({
  candidates,
  workspaceName,
  value,
  onChange,
  disabled = false,
  onMenuOpenChange,
}: RunOnPickerProps): ReactElement {
  const [menuOpen, setMenuOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const firstItemRef = useRef<HTMLButtonElement>(null);

  // 菜单展开态上报（含卸载按收起上报，见 props 注释）
  useEffect(() => {
    if (!onMenuOpenChange) return undefined;
    onMenuOpenChange(menuOpen);
    return () => onMenuOpenChange(false);
  }, [menuOpen, onMenuOpenChange]);

  // 菜单开着时：点组件外收起 + Esc 只收菜单 + ↑↓ 在菜单项间循环移动焦点
  useEffect(() => {
    if (!menuOpen) return undefined;
    /** 菜单内的全部项（本机 + 候选，DOM 序 = 焦点序） */
    const menuItems = (): HTMLButtonElement[] =>
      Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    const onMouseDown = (e: MouseEvent): void => {
      const target = e.target instanceof Node ? e.target : null;
      if (target !== null && rootRef.current !== null && !rootRef.current.contains(target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
        // 收起把焦点还给触发按钮（键盘流：Enter 开菜单 → Esc 收起，焦点不落到 body）
        triggerRef.current?.focus();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const items = menuItems();
        if (items.length === 0) return;
        const cur = items.findIndex((el) => el === document.activeElement);
        // 焦点不在任何项上（理论形态）：↓ 从首项、↑ 从末项进入循环
        const idx = cur === -1 ? (e.key === 'ArrowDown' ? items.length - 1 : 0) : cur;
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        items[(idx + delta + items.length) % items.length]?.focus();
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  // 展开时聚焦首项（「本机」）：键盘流打开即有焦点起点，↑↓ 从它开始循环
  useEffect(() => {
    if (!menuOpen) return;
    firstItemRef.current?.focus();
  }, [menuOpen]);

  const pick = (candidate: RunOnCandidate | null): void => {
    onChange(candidate);
    setMenuOpen(false);
    // 选完焦点回触发按钮（键盘 Enter 选中后继续操作不丢焦点）
    triggerRef.current?.focus();
  };

  return (
    <div ref={rootRef} className="relative inline-flex shrink-0">
      {/* 定值 9 ·「运行在」按钮：默认无边框 text-secondary 11.5px；选中态加边框与强调色；
          菜单展开期间 border-focus（预览 ③ / ⑤ 的 focus 态） */}
      <button
        ref={triggerRef}
        type="button"
        data-testid="launcher-run-on"
        title="选择会话运行在哪个节点"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        disabled={disabled}
        onClick={() => setMenuOpen((prev) => !prev)}
        className={cn(
          'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-[3px] text-[11.5px] leading-4 transition-colors',
          'disabled:cursor-not-allowed disabled:opacity-50',
          value !== null
            ? 'bg-surface-active font-medium text-accent-600 dark:text-accent-300'
            : 'text-secondary',
          menuOpen ? 'border-focus' : value !== null ? 'border-subtle' : 'border-transparent',
        )}
      >
        <Monitor size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
        <span>运行在：{value !== null ? value.nodeName : '本机'}</span>
        <ChevronDown size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
      </button>

      {/* 定值 11 ·「运行在」菜单：宽 280、圆角 6、bg-surface-1、shadow-lg；锚在按钮右下；
          max-h-60 + overflow-y-auto 是修复轮自拟定值——候选多时菜单不再被面板的
          overflow-hidden 裁掉（候选少时内容不超高、外观不变） */}
      {menuOpen && (
        <div
          data-testid="launcher-run-on-menu"
          role="menu"
          aria-label="选择运行节点"
          className="absolute right-0 top-full z-20 mt-1 max-h-60 w-[280px] overflow-y-auto rounded-md border border-subtle bg-surface-1 py-1 shadow-lg"
        >
          <button
            ref={firstItemRef}
            type="button"
            role="menuitemradio"
            aria-checked={value === null}
            onClick={() => pick(null)}
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] leading-5 text-primary transition-colors hover:bg-surface-2"
          >
            <Monitor size={13} strokeWidth={1.75} className="shrink-0 text-secondary" aria-hidden />
            <span>本机</span>
            {value === null && (
              <Check
                size={13}
                strokeWidth={1.75}
                className="ml-auto shrink-0 text-accent-600 dark:text-accent-300"
                aria-hidden
              />
            )}
          </button>

          {candidates.length > 0 && (
            <>
              <div className="px-3 pb-0.5 pt-1.5 text-[11px] leading-4 text-tertiary">
                子节点 · 已镜像「{workspaceName}」
              </div>
              {candidates.map((candidate) => {
                // 当前项 = nodeId 与 groupId 都一致（同一节点可在两个组长组里各列一行，
                // 只认 nodeId 会把两行同时标成当前项）
                const isCurrent =
                  value !== null &&
                  value.nodeId === candidate.nodeId &&
                  value.groupId === candidate.groupId;
                return (
                  <button
                    key={`${candidate.groupId}:${candidate.nodeId}`}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isCurrent}
                    onClick={() => pick(candidate)}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] leading-5 text-primary transition-colors hover:bg-surface-2"
                  >
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-status-success" aria-hidden />
                    <span>{candidate.nodeName}</span>
                    {isCurrent && (
                      <Check
                        size={13}
                        strokeWidth={1.75}
                        className="ml-auto shrink-0 text-accent-600 dark:text-accent-300"
                        aria-hidden
                      />
                    )}
                  </button>
                );
              })}
            </>
          )}
        </div>
      )}
    </div>
  );
}
