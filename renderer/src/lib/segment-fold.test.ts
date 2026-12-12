// renderer/src/lib/segment-fold.test.ts
//
// A2 巨型回复折叠的纯函数与内存态测试（spec 2026-12-13 §2.4）：
//   - 阈值边界：150 不折（> 才折）、151 折、hiddenCount=51
//   - 流中恒不折（阈值翻转抖动防护——段数跨阈值不产生折叠/展开抖动）
//   - 展开单向：展开后 foldPlan 恒不折；isSegmentFoldExpanded 反映展开态
//   - 模块级 Set 按 messageId 键（跨重挂保持）；__resetSegmentFoldForTest 复位
import { describe, it, expect, beforeEach } from 'vitest';
import {
  FOLD_THRESHOLD,
  FOLD_TAIL,
  foldPlan,
  foldTailFrom,
  isSegmentFoldExpanded,
  expandSegmentFold,
  __resetSegmentFoldForTest,
} from './segment-fold';

describe('segment-fold（A2 巨型回复折叠）', () => {
  beforeEach(() => {
    __resetSegmentFoldForTest();
  });

  it('常量钉死：FOLD_THRESHOLD=150 / FOLD_TAIL=100', () => {
    expect(FOLD_THRESHOLD).toBe(150);
    expect(FOLD_TAIL).toBe(100);
  });

  it('foldTailFrom（尾部起点单源）：段数 − 尾长、下限 0——折叠 renderFrom 与懒水合 lazyBoundary 同式', () => {
    expect(foldTailFrom(1200)).toBe(1100);
    expect(foldTailFrom(151)).toBe(51);
    expect(foldTailFrom(100)).toBe(0);
    expect(foldTailFrom(0)).toBe(0);
  });

  it('段数 = 阈值（150）不折——超过才折', () => {
    expect(foldPlan(150, false, 'm-150')).toEqual({
      folded: false,
      hiddenCount: 0,
      renderFrom: 0,
    });
  });

  it('段数 151 折为尾部 100 段：hiddenCount=51、renderFrom=51', () => {
    expect(foldPlan(151, false, 'm-151')).toEqual({
      folded: true,
      hiddenCount: 51,
      renderFrom: 51,
    });
  });

  it('巨型量级（1200 段）：隐藏 1100、从 1100 起渲染尾部 100', () => {
    expect(foldPlan(1200, false, 'm-1200')).toEqual({
      folded: true,
      hiddenCount: 1100,
      renderFrom: 1100,
    });
  });

  it('isStreaming 恒不折（段数远超阈值也不折——阈值翻转抖动防护）', () => {
    expect(foldPlan(200, true, 'm-streaming')).toEqual({
      folded: false,
      hiddenCount: 0,
      renderFrom: 0,
    });
    // 展开过的消息在流中同样不折（streaming 判定优先）
    expandSegmentFold('m-streaming');
    expect(foldPlan(200, true, 'm-streaming').folded).toBe(false);
  });

  it('展开单向：expandSegmentFold 后 foldPlan 不折，isSegmentFoldExpanded 为真', () => {
    expect(isSegmentFoldExpanded('m-open')).toBe(false);
    expect(foldPlan(200, false, 'm-open').folded).toBe(true);
    expandSegmentFold('m-open');
    expect(isSegmentFoldExpanded('m-open')).toBe(true);
    expect(foldPlan(200, false, 'm-open')).toEqual({
      folded: false,
      hiddenCount: 0,
      renderFrom: 0,
    });
  });

  it('展开态按 messageId 键：不同消息互不影响', () => {
    expandSegmentFold('m-a');
    expect(foldPlan(200, false, 'm-b').folded).toBe(true);
    expect(foldPlan(200, false, 'm-a').folded).toBe(false);
  });

  it('__resetSegmentFoldForTest 复位全部展开态', () => {
    expandSegmentFold('m-reset');
    expect(isSegmentFoldExpanded('m-reset')).toBe(true);
    __resetSegmentFoldForTest();
    expect(isSegmentFoldExpanded('m-reset')).toBe(false);
    expect(foldPlan(200, false, 'm-reset').folded).toBe(true);
  });
});
