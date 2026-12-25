// renderer/src/lib/tab-scroll.test.ts
// 标签页栏溢出状态纯函数（设计 2026-12-25 §5.2 / §5.14）：溢出判定与两端可滚判定（±1 阈值）。
import { describe, it, expect } from 'vitest';
import { computeTabScrollState, TAB_SCROLL_STEP_RATIO } from './tab-scroll';

describe('computeTabScrollState', () => {
  it('不溢出（scrollWidth === clientWidth）→ overflow false、两端均不可滚', () => {
    expect(computeTabScrollState({ scrollLeft: 0, scrollWidth: 100, clientWidth: 100 })).toEqual({
      overflow: false,
      canScrollLeft: false,
      canScrollRight: false,
    });
  });

  it('溢出且在左端（{0,600,300}）→ 左不可、右可', () => {
    expect(computeTabScrollState({ scrollLeft: 0, scrollWidth: 600, clientWidth: 300 })).toEqual({
      overflow: true,
      canScrollLeft: false,
      canScrollRight: true,
    });
  });

  it('溢出且在右端（{300,600,300}）→ 左可、右不可', () => {
    expect(computeTabScrollState({ scrollLeft: 300, scrollWidth: 600, clientWidth: 300 })).toEqual({
      overflow: true,
      canScrollLeft: true,
      canScrollRight: false,
    });
  });

  it('溢出且在中间（{100,600,300}）→ 左右皆可（100 + 300 = 400 < 599）', () => {
    expect(computeTabScrollState({ scrollLeft: 100, scrollWidth: 600, clientWidth: 300 })).toEqual({
      overflow: true,
      canScrollLeft: true,
      canScrollRight: true,
    });
  });

  it('±1 阈值边界：overflow = scrollWidth > clientWidth + 1', () => {
    expect(computeTabScrollState({ scrollLeft: 0, scrollWidth: 101, clientWidth: 100 }).overflow).toBe(
      false,
    );
    expect(computeTabScrollState({ scrollLeft: 0, scrollWidth: 102, clientWidth: 100 }).overflow).toBe(
      true,
    );
  });

  it('±1 阈值边界：canScrollRight = scrollLeft + clientWidth < scrollWidth - 1', () => {
    // 299 + 300 = 599，不满足 < 599 → 右不可；298 + 300 = 598 < 599 → 右可
    expect(
      computeTabScrollState({ scrollLeft: 299, scrollWidth: 600, clientWidth: 300 }).canScrollRight,
    ).toBe(false);
    expect(
      computeTabScrollState({ scrollLeft: 298, scrollWidth: 600, clientWidth: 300 }).canScrollRight,
    ).toBe(true);
  });

  it('左端阈值：canScrollLeft = overflow && scrollLeft > 0', () => {
    expect(
      computeTabScrollState({ scrollLeft: 0, scrollWidth: 600, clientWidth: 300 }).canScrollLeft,
    ).toBe(false);
    expect(
      computeTabScrollState({ scrollLeft: 1, scrollWidth: 600, clientWidth: 300 }).canScrollLeft,
    ).toBe(true);
    // 不溢出时即使 scrollLeft > 0 也不可滚
    expect(
      computeTabScrollState({ scrollLeft: 10, scrollWidth: 100, clientWidth: 100 }).canScrollLeft,
    ).toBe(false);
  });

  it('箭头步长比例常量 = 0.8（可视宽 80%）', () => {
    expect(TAB_SCROLL_STEP_RATIO).toBe(0.8);
  });
});
