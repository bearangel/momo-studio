// renderer/src/lib/timeline-scroll.test.ts
//
// 时间线虚拟化滚动语义纯逻辑锁（spec 2026-12-13-timeline-virtualization §2.2）。
// 两层断言：
//   1. 语义锁——followPolicy / nextFirstItemIndex 与未虚拟化现状
//      （MessageList.tsx）逐字对齐：贴底三条件 / agent 追加跟随门槛 /
//      prepend 递减算术。Task 6 滚动模型重写消费这两个函数，本文件就是
//      「换实现不换语义」的合同。
//   2. 契约锁——返回值形状对 react-virtuoso FollowOutput 类型的静态赋值
//      （类型不匹配 tsc --noEmit 即红，锁定 'auto' | false 是
//      FollowOutputScalarType 的合法子集、回调签名与 FollowOutputCallback 相容）。
import { describe, it, expect } from 'vitest';
import type { FollowOutput, FollowOutputCallback, FollowOutputScalarType } from 'react-virtuoso';
import {
  followPolicy,
  nextFirstItemIndex,
  INITIAL_FIRST_ITEM_INDEX,
  type FollowPolicyResult,
} from './timeline-scroll';

describe('followPolicy——followOutput 贴底策略（§2.2 前两行）', () => {
  it('无条件贴底三条件（forceSticky）→ 非 atBottom 也贴底（首渲染 / 会话切换 / 自己发消息）', () => {
    // 现状语义（MessageList）：用户在上方浏览历史时发送 / 切会话 / 首渲染，
    // scrollTo({ top: scrollHeight }) 无条件执行——forceSticky 压过 isAtBottom
    expect(followPolicy(false, true)).toBe('auto');
  });

  it('在底部时 agent 追加跟随（isAtBottom、无强制）→ auto', () => {
    expect(followPolicy(true, false)).toBe('auto');
  });

  it('不在底部时 agent 追加不跟随 → false（不打断浏览历史）', () => {
    expect(followPolicy(false, false)).toBe(false);
  });

  it('在底部且强制 → auto（两条件取并集，不冲突）', () => {
    expect(followPolicy(true, true)).toBe('auto');
  });

  it('回调接线形态：brief 给定的 followOutput 闭包等价于本函数', () => {
    // followOutput={(isAtBottom) => (isAtBottom || forceRef.current ? 'auto' : false)}
    // forceSticky 就是 forceRef.current 的只读快照
    const forceSticky = false;
    const followOutput: FollowOutputCallback = (isAtBottom: boolean) =>
      isAtBottom || forceSticky ? 'auto' : false;
    expect(followOutput(false)).toBe(followPolicy(false, forceSticky));
    expect(followOutput(true)).toBe(followPolicy(true, forceSticky));
  });
});

describe('followPolicy——react-virtuoso 契约静态锁（类型层，tsc 负责执行）', () => {
  it('返回值是 FollowOutputScalarType 合法子集、可直接作 followOutput 回调返回', () => {
    const scalar: FollowOutputScalarType = followPolicy(true, false);
    expect(scalar).toBe('auto');
    // FollowOutput = FollowOutputCallback | FollowOutputScalarType——本函数包一层
    // 闭包即整体合法（类型不匹配时 tsc --noEmit 在这两行赋值上报错）
    const asFollowOutput: FollowOutput = (isAtBottom: boolean) => followPolicy(isAtBottom, false);
    expect(typeof asFollowOutput).toBe('function');
  });
});

describe('nextFirstItemIndex——firstItemIndex 递减算术（§2.2 翻页前置拼接锚定）', () => {
  it('单次 prepend：递减量恒等于新增行数', () => {
    expect(nextFirstItemIndex(100_000, 50)).toBe(99_950);
  });

  it('连续翻页持续递减（基准单调不增，锚定链不重置）', () => {
    let firstItemIndex = INITIAL_FIRST_ITEM_INDEX;
    firstItemIndex = nextFirstItemIndex(firstItemIndex, 50);
    firstItemIndex = nextFirstItemIndex(firstItemIndex, 50);
    firstItemIndex = nextFirstItemIndex(firstItemIndex, 30);
    expect(firstItemIndex).toBe(INITIAL_FIRST_ITEM_INDEX - 130);
  });

  it('空页（0 行）不动基准——不抖动锚定', () => {
    expect(nextFirstItemIndex(99_950, 0)).toBe(99_950);
  });

  it('守恒口径：data 前端拼接 K 行 ↔ firstItemIndex 递减 K（两侧同一次提交一起改）', () => {
    // 模拟 Task 6 的前置拼接：data 前拼 K 行、firstItemIndex −K
    const dataBefore = [11, 12, 13];
    const prepended = [8, 9, 10];
    const firstItemIndexBefore = 90;
    const dataAfter = [...prepended, ...dataBefore];
    const firstItemIndexAfter = nextFirstItemIndex(firstItemIndexBefore, prepended.length);
    // 递减量 = data 增量（virtuoso 靠该 delta 检测 prepend 并锚定）
    expect(firstItemIndexBefore - firstItemIndexAfter).toBe(dataAfter.length - dataBefore.length);
    expect(firstItemIndexAfter).toBe(87);
  });

  it('INITIAL_FIRST_ITEM_INDEX 容量：不越零的翻页余量 ≥ 定位防御上限一个数量级', () => {
    // 有效性域：virtuoso 对 firstItemIndex < 0 报 ERROR 级 diagnostic
    // （dist/index.mjs："firstItemIndex prop should not be set to less than zero"）
    // 初始基准 10 万 ÷ 50 行/页 = 2000 页；定位翻页防御上限 200 批 × 50 行 = 1 万行
    expect(INITIAL_FIRST_ITEM_INDEX).toBe(100_000);
    // 跑满定位防御上限的行数也只消耗基准的 1/10
    const rowsDefensiveCeiling = 200 * 50;
    expect(nextFirstItemIndex(INITIAL_FIRST_ITEM_INDEX, rowsDefensiveCeiling)).toBe(90_000);
    // 越零才非法——90_000 远大于 0
    expect(nextFirstItemIndex(INITIAL_FIRST_ITEM_INDEX, rowsDefensiveCeiling)).toBeGreaterThan(0);
  });
});

// FollowPolicyResult 类型出口自查（防导出面漂移——Task 6 import 的是这个名字）
describe('导出面', () => {
  it('followPolicy / nextFirstItemIndex / INITIAL_FIRST_ITEM_INDEX / FollowPolicyResult 齐备', () => {
    expect(typeof followPolicy).toBe('function');
    expect(typeof nextFirstItemIndex).toBe('function');
    expect(typeof INITIAL_FIRST_ITEM_INDEX).toBe('number');
    // 类型存在性（编译期）；运行期占位断言
    const _typeProbe: FollowPolicyResult = 'auto';
    expect(_typeProbe).toBe('auto');
  });
});
