// renderer/src/lib/timeline-scroll.ts
//
// 时间线虚拟化滚动语义纯逻辑（spec 2026-12-13-timeline-virtualization §2.2——
// 滚动行为映射表的逻辑层沉淀；Task 1 spike 交付，Task 6 滚动模型重写复用）。
//
// 设计取舍一句话：把 §2.2 表里可纯逻辑化的两件事（followOutput 贴底策略、
// firstItemIndex prepend 算术）从组件里抽出来，语义与既有 MessageList
// （未虚拟化现状）逐字对齐——虚拟化重写「换实现不换语义」的合同就在这两个函数。
//
// 语义来源（MessageList.tsx 现行实现，Task 2 的 pre-c 基线必须量到未虚拟化现状）：
//   - 无条件贴底三条件 = isFirstRender / isRoomChange / isNewOwnMessage
//     （isTurnAnchor 口径：owner 或 system 行——回执唤醒回合也贴底）
//   - agent 追加只在「近底」时跟随（不打断用户浏览历史）
//   - 上滑翻页前置拼接靠 pendingScrollRestore 高度差锚定 → 虚拟化后换
//     firstItemIndex 递减（锚定由 virtuoso 内建）
//
// 与 react-virtuoso 的契约（4.18.26 dist/index.d.ts）：
//   - FollowOutputScalarType = 'auto' | 'smooth' | boolean——本文件返回
//     'auto' | false（语义子集，与现状 behavior: 'auto' 一致，不用 smooth）
//   - firstItemIndex「inverse infinite scrolling」：prepend 时按新增行数递减；
//     源码（dist/index.mjs）对 < 0 会报 ERROR 级 diagnostic
//     （"firstItemIndex prop should not be set to less than zero. If you don't
//     know the total count, just use a very high value"）——初始基准须留足容量
//
// 注意（Task 6 接线时勿漏）：virtuoso 的 atBottomThreshold 默认 4px，而现状
// MessageList 的近底判定是「距底 < 120px」（isNearBottomRef）。agent 追加跟随
// 的门槛要逐字保语义，须显式设 atBottomThreshold: 120——否则 4~119px 区间的
// 跟随行为会静默收窄。

/** followOutput 回调的返回类型——react-virtuoso FollowOutputScalarType 的语义子集 */
export type FollowPolicyResult = 'auto' | false;

/**
 * followOutput 贴底策略（virtuoso followOutput 回调契约的纯函数化）。
 *
 * 虚拟化接线形态（brief 给定的形态即此函数的调用点）：
 *   followOutput={(isAtBottom) => followPolicy(isAtBottom, forceStickyRef.current)}
 *
 * 语义映射（spec §2.2 前两行 → 现状 MessageList 逐字对齐）：
 *   - forceSticky = 无条件贴底三条件之一（首渲染 / 会话切换 / 自己发消息
 *     ——含回执唤醒回合的 system 行）→ 'auto'，无论 isAtBottom（现状：
 *     用户在上方浏览历史时发送，新消息仍贴底）
 *   - isAtBottom = 本就在底部 → agent 追加跟随（'auto'）
 *   - 两者皆否 → false：不跟随，不打断用户浏览历史
 *
 * 'auto' = 立即滚动贴底（无平滑动画），对应现状 scrollTo({ behavior: 'auto' })。
 */
export function followPolicy(isAtBottom: boolean, forceSticky: boolean): FollowPolicyResult {
  return isAtBottom || forceSticky ? 'auto' : false;
}

/**
 * firstItemIndex 的初始基准——须「足够高」：持续 prepend 递减后不越零
 * （virtuoso 对 < 0 报 ERROR 级 diagnostic，见文件头契约注）。
 *
 * 容量核算：10 万 ÷ 50 行/页 = 2000 页前置拼接 = 10 万顶层行；定位链路的
 * 翻页防御上限是 200 批 × 50 行 = 1 万行（spec §2.3 C3）——一个数量级的余量。
 */
export const INITIAL_FIRST_ITEM_INDEX = 100_000;

/**
 * prepend 算术：前置拼接 K 行后 firstItemIndex 的下一值（virtuoso
 * 「inverse infinite scrolling」契约——递减量恒等于新增行数，升序 data +
 * 递减基准索引，滚动锚定由 virtuoso 内建）。
 *
 * 不变量（调用方守恒义务，非本函数职责）：
 *   - data 前端恰好拼接 K 行（递减量与 data 增量一一对应，锚定靠 delta 检测）
 *   - 连续翻页持续递减、基准单调不增（空页 K=0 不动，不抖动锚定）
 *   - 返回值恒 ≥ 0（容量见 INITIAL_FIRST_ITEM_INDEX）
 */
export function nextFirstItemIndex(currentFirstItemIndex: number, prependedCount: number): number {
  return currentFirstItemIndex - prependedCount;
}
