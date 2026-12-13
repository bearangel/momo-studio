// renderer/src/lib/timeline-scroll-bridge.ts
//
// 时间线滚动桥（spec 2026-12-13-timeline-virtualization §2.2 末行：定位链路
// 「getElementById + scrollIntoView」改「flat index 查表 + scrollToIndex + 闪烁」，
// Task 6 交付、Task 7 的两个锚点消费——locate-message.revealMessage 与
// TaskProgressButton 的「定位到消息」）。
//
// 为什么需要桥：虚拟化后 DOM 里只有视口附近的行，`getElementById('msg-<id>')`
// 对未挂载行返回 null——直接 DOM 定位对视口外的消息**静默失效**（本仓红线
// 「生效性 ≠ 可见性」）。虚拟滚动的持有者（MessageList）与定位发起方是两条
// 独立模块链，React 树外以模块级注册表解耦：MessageList 挂载注册、卸载注销；
// 消费方经 getTimelineScroll() 取当前接口，未注册（im 视图未挂载 / 测试环境）
// 返回 null——由消费方按各自降级路径处理（Task 7 落地）。
//
// 生命周期口径：同一时刻至多一个注册者（单会话时间线单实例）；注销只认
// 自己——防止先卸载的旧实例把后来注册的新实例顶掉（im 视图 ↔ 远端任务面板
// 切换时 MessageList 卸载重挂，竞态窗口真实存在）。
// 纯模块状态零依赖（叶子模块）——不 import React / store / timeline-items，
// 消费方（lib 层定位链路）拉它不会拖进组件树。

/** 时间线滚动对外接口（虚拟化定位流的唯一入口） */
export interface TimelineScrollApi {
  /**
   * 滚动到指定消息行并闪烁（内部 = flatIndexOf 查表 → scrollToIndex 对齐
   * 视口中央 → 双 rAF 等 React 提交 → DOM 锚点闪一次）。
   * 返回 false：消息不在当前数据窗口（查表 miss，调用方应先翻页）或滚动
   * 后行仍未挂载（极端跳转未及渲染）——调用方按「不可定位」降级。
   */
  scrollToMessage(messageId: string): Promise<boolean>;
}

let registered: TimelineScrollApi | null = null;

/** MessageList 挂载时注册（后注册者覆盖前者——单实例时间线的最新持有者胜出） */
export function registerTimelineScroll(api: TimelineScrollApi): void {
  registered = api;
}

/** MessageList 卸载时注销（只注销自己——防卸载竞态顶掉新注册者） */
export function unregisterTimelineScroll(api: TimelineScrollApi): void {
  if (registered === api) {
    registered = null;
  }
}

/** 取当前注册的滚动接口；未注册返回 null（消费方自行降级） */
export function getTimelineScroll(): TimelineScrollApi | null {
  return registered;
}
