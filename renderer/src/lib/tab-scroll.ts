// renderer/src/lib/tab-scroll.ts
// 标签页栏溢出状态纯函数（设计 2026-12-25 §5.2 / §5.14）：
// 宽高由调用方传入（DOMRect 度量值），本模块零 DOM 依赖、便于单测。
export interface TabScrollMetrics {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}

export interface TabScrollState {
  /** 内容宽超出可视宽（±1px 容差，规避亚像素取整抖动） */
  overflow: boolean;
  /** 左端还有内容可向左滚 */
  canScrollLeft: boolean;
  /** 右端还有内容可向右滚 */
  canScrollRight: boolean;
}

/** 箭头单次滚动的可视宽度比例（80%） */
export const TAB_SCROLL_STEP_RATIO = 0.8;

export function computeTabScrollState(m: TabScrollMetrics): TabScrollState {
  const overflow = m.scrollWidth > m.clientWidth + 1;
  const canScrollLeft = overflow && m.scrollLeft > 0;
  const canScrollRight = overflow && m.scrollLeft + m.clientWidth < m.scrollWidth - 1;
  return { overflow, canScrollLeft, canScrollRight };
}
