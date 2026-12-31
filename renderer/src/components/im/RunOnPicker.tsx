// renderer/src/components/im/RunOnPicker.tsx
//
// 发起器「运行在」选择器（远端会话 · 步 3 直接新建，设计
// docs/specs/2026-12-30-remote-session-step2-step3-design.md §5.1；定值照已批准预览
// .omo/previews/2026-12-30-remote-session-run-on.html 的定值 9 / 11）：
//   - 按钮（定值 9）：过滤条右端；默认无边框 text-secondary 11.5px、Monitor 12 +
//     「运行在：本机」+ ChevronDown 12；选了子节点加 border-subtle + bg-surface-active +
//     强调色 + 字重 500；菜单展开期间 border-focus。
//   - 菜单（定值 11）：宽 280、圆角 6、bg-surface-1、shadow-lg；最大高度 240px 内滚
//     （候选多时内滚，定值自拟——候选少时外观不变）；经 createPortal 挂 body、
//     fixed 定位（C2——absolute 形态被面板 overflow-hidden 裁掉的修复）；
//     每项都是 menuitemradio + aria-checked（「本机」= value === null），当前项右侧
//     Check 13 取强调色；有候选时 role="group" 分组（aria-label「子节点 · 已镜像
//     「{工作空间名}」」，终审修复 C7）+ 候选项（在线圆点 + 节点名，px 12 py 8、13px、
//     长名 min-w-0 truncate〔C6〕）。候选为空时只有「本机」、无分组。
//   - 键盘可达（修复轮 1）：展开时聚焦首项、↑↓ 在菜单项间循环、Esc / 选中后焦点
//     回触发按钮；展开态经 onMenuOpenChange 上报，发起器菜单开着时全局键盘让位。
//   - 菜单经 createPortal 挂 body（终审修复 C2 = 验收里「菜单被裁掉」的形态修复）：
//     发起器面板是 overflow-hidden 的内容高度面板，absolute 菜单底部仍被裁掉（
//     max-h-60 只兜候选多的高度、兜不住面板本身装不下）——照
//     ModelCascadePopover.tsx 的先例按 triggerRef.getBoundingClientRect() 换算
//     fixed 坐标（右缘对齐），z-50 盖过面板；点外判定把菜单节点算内部；滚动 /
//     resize 跟随重算（照先例）。落点（横向钳制 + 纵向钳制）抽成纯函数
//     computeMenuPosition 并有单测（复审后小项 ④——补「下方放不下上翻、都放不下
//     贴底」，照 computeCascadePosition）；形态锁（portal 存在 / 菜单不在组件根子树
//     里 / 类名契约）之外的真实裁切，jsdom 量不了、归隔离实例目视。
//   - 触发按钮给确定宽度上限 max-w-[240px]（复审后小项 ③ / C6 的落点修正）：组件根
//     与 SessionLauncher 的包装层都 shrink-0、根宽由内容决定，原先的 max-w-full 失去
//     约束——名字 span 的 min-w-0 truncate 永远不出省略号。类名契约锁在测试里。
//   - 焦点离开即收起（终审修复 C3）：focusin 监听——activeElement 不在菜单 /
//     触发按钮内即收起（Tab 走出菜单、点到别处输入框都算）。
//   - 提示行（定值 10，testid launcher-run-on-hint）是发起器面板布局里的一整行，
//     由 SessionLauncher 渲染，不在本组件。
//
// 菜单关闭的边界：点选即回值并收起（焦点回触发按钮）；点组件外（document mousedown）
// 收起但不抢焦点——用户点哪儿焦点在哪儿，回灌触发按钮会把用户点中的输入框焦点抢走；
// 菜单开着时 Esc 只收菜单（document 级监听 + stopPropagation，先于发起器
// 挂在 window 上的全局 Esc——那边会直接关面板）。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Monitor } from 'lucide-react';
import { cn } from '../../lib/cn';
import type { RunOnCandidate } from '../../lib/use-run-on-candidates';

/**
 * 菜单宽度（定值 11）：落点钳制（computeMenuPosition）与菜单节点的 style.width 同一
 * 常量（终审修复 C2 的同值收口）。宽度不走 `w-[280px]` 任意值类名——Tailwind 3.4 的
 * 扫描器只认源码字面量，模板串拼出的类名不会被生成（下一次构建会丢宽度）。
 */
export const MENU_WIDTH = 280;
/** 与视口边缘的最小间距（照 ModelCascadePopover 的 VIEWPORT_MARGIN） */
const VIEWPORT_MARGIN = 8;
/** 菜单与触发按钮的垂直间距（ModelCascadePopover 的 ANCHOR_GAP 同款） */
const ANCHOR_GAP = 4;
/** 菜单最大高度（className 的 max-h-60 = 15rem；高度量不到时的兜底） */
const MENU_MAX_HEIGHT = 240;
/** 触发按钮的确定宽度上限（复审后小项 ③ / 终审修复 C6 的落点修正）：组件根与
 *  SessionLauncher 的包装层都 shrink-0、根宽由内容决定，max-w-full 失去约束——名字
 *  再长也压不出省略号。240 与菜单宽 280 协调（按钮名上限 < 菜单宽）。
 *  字面量类名——Tailwind 扫描器认字面量，不受上一条限制 */
const TRIGGER_MAX_WIDTH_CLASS = 'max-w-[240px]';

/** 落点入参（触发按钮 rect 的投影，照 ModelCascadePopover 的 AnchorBox） */
interface AnchorBox {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * 菜单落点（复审后小项 ④，照 ModelCascadePopover 的 computeCascadePosition）：
 * 横向右缘对齐触发按钮并钳进视口；纵向默认在按钮下方（锚底 + 4px），下方放不下且
 * 上方放得下 → 上翻到按钮上方，上下都放不下 → 贴视口底。
 */
export function computeMenuPosition(
  anchor: AnchorBox,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): { left: number; top: number } {
  const rawLeft = anchor.right - MENU_WIDTH;
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - MENU_WIDTH - VIEWPORT_MARGIN);
  const left = Math.min(Math.max(VIEWPORT_MARGIN, rawLeft), maxLeft);
  const below = anchor.bottom + ANCHOR_GAP;
  let top = below;
  if (menuHeight > viewportHeight - VIEWPORT_MARGIN - below) {
    const above = anchor.top - ANCHOR_GAP - menuHeight;
    top =
      above >= VIEWPORT_MARGIN
        ? above
        : Math.max(VIEWPORT_MARGIN, viewportHeight - VIEWPORT_MARGIN - menuHeight);
  }
  return { left, top };
}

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
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const firstItemRef = useRef<HTMLButtonElement>(null);

  // 菜单展开态上报（含卸载按收起上报，见 props 注释）
  useEffect(() => {
    if (!onMenuOpenChange) return undefined;
    onMenuOpenChange(menuOpen);
    return () => onMenuOpenChange(false);
  }, [menuOpen, onMenuOpenChange]);

  // 菜单开着时：点组件外收起 + Esc 只收菜单 + ↑↓ 循环 + 焦点离开即收起
  useEffect(() => {
    if (!menuOpen) return undefined;
    /** 菜单内的全部项（本机 + 候选，DOM 序 = 焦点序）——菜单经 portal 挂 body（C2），
     *  查 menuRef 而不是组件根 */
    const menuItems = (): HTMLButtonElement[] =>
      Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    /** 目标是否在菜单或触发按钮内（点外 / 焦点离开判定的「内部」口径——portal 后
     *  菜单不在 rootRef 子树里，判定面 = rootRef ∪ menuRef） */
    const inside = (target: Node): boolean =>
      (rootRef.current !== null && rootRef.current.contains(target)) ||
      (menuRef.current !== null && menuRef.current.contains(target));
    const onMouseDown = (e: MouseEvent): void => {
      const target = e.target instanceof Node ? e.target : null;
      if (target !== null && !inside(target)) {
        setMenuOpen(false);
      }
    };
    // 终审修复 C3：焦点离开即收起——activeElement 不在菜单 / 触发按钮内即收起
    //（Tab 走出菜单、点别处输入框都算）。键盘流开菜单首项聚焦在菜单内，不受影响。
    const onFocusIn = (): void => {
      const active = document.activeElement;
      if (active === null || !(active instanceof Node)) return;
      if (!inside(active)) setMenuOpen(false);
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
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [menuOpen]);

  // 定位（终审修复 C2，照 ModelCascadePopover 先例）：挂载时、窗口缩放 / 任意容器
  // 滚动时按触发按钮的当前 rect 重算——fixed 菜单不再随面板滚动错位；横向钳制与
  // 纵向钳制（复审后小项 ④：下方放不上翻、都放不下贴底）都收在 computeMenuPosition
  const reposition = useCallback(() => {
    const trigger = triggerRef.current;
    if (trigger === null) return;
    const rect = trigger.getBoundingClientRect();
    // 菜单高度现量（max-h-60 内滚——候选少时是实际内容高）；量不到按上限兜底。
    // jsdom 的 offsetHeight 恒 0 → 恒走「下方放得下」分支（与纯函数单测无关）
    const menuHeight = menuRef.current?.offsetHeight ?? MENU_MAX_HEIGHT;
    const { left, top } = computeMenuPosition(rect, menuHeight, window.innerWidth, window.innerHeight);
    setPos((prev) => (prev.left === left && prev.top === top ? prev : { left, top }));
  }, []);
  useLayoutEffect(() => {
    if (!menuOpen) return undefined;
    reposition();
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [menuOpen, reposition]);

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
          'inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-[3px] text-[11.5px] leading-4 transition-colors',
          // 复审后小项 ③：确定宽度上限——根与包装层都 shrink-0，max-w-full 失去约束；
          // min-w-0 链路从按钮通到名字 span，超宽出省略号（类名契约锁在测试里）
          TRIGGER_MAX_WIDTH_CLASS,
          'disabled:cursor-not-allowed disabled:opacity-50',
          value !== null
            ? 'bg-surface-active font-medium text-accent-600 dark:text-accent-300'
            : 'text-secondary',
          menuOpen ? 'border-focus' : value !== null ? 'border-subtle' : 'border-transparent',
        )}
      >
        <Monitor size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
        {/* 长节点名截断（终审修复 C6 + 复审后小项 ③）：按钮有确定上限后，名字超宽出省略号 */}
        <span className="min-w-0 truncate">运行在：{value !== null ? value.nodeName : '本机'}</span>
        <ChevronDown size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
      </button>

      {/* 定值 11 ·「运行在」菜单：宽 280、圆角 6、bg-surface-1、shadow-lg；经
          createPortal 挂 body + fixed 定位（终审修复 C2）——面板是 overflow-hidden
          的内容高度面板，absolute 菜单底部被裁掉，max-h-60 只兜候选多的高度、兜不住
          面板本身装不下；锚在按钮右下、按 rect 换算坐标（C2 的 reposition）。
          宽度由 style.width 给（MENU_WIDTH，与落点钳制同一常量）——Tailwind 任意值
          类名不能用模板串拼（扫描器只认源码字面量，拼出的类下一次构建不会生成） */}
      {menuOpen &&
        createPortal(
          <div
            ref={menuRef}
            data-testid="launcher-run-on-menu"
            role="menu"
            aria-label="选择运行节点"
            style={{ left: pos.left, top: pos.top, width: MENU_WIDTH }}
            className="fixed z-50 max-h-60 overflow-y-auto rounded-md border border-subtle bg-surface-1 py-1 shadow-lg"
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
              // 终审修复 C7：候选项包进 role="group"，分组说明进 aria-label（屏幕阅读
              // 器念得出组归属；可视分组头保留）
              <div role="group" aria-label={`子节点 · 已镜像「${workspaceName}」`}>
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
                      {/* 长节点名截断（终审修复 C6） */}
                      <span className="min-w-0 truncate">{candidate.nodeName}</span>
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
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
