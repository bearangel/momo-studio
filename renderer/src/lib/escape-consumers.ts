// renderer/src/lib/escape-consumers.ts
//
// Esc 消费登记表（技能库界面优化 2026-12-04 任务 14b）：自管 Esc 的弹层控件
// （如 SkillCategoryField 候选下拉）展开期间在这里登记自己的根元素；宿主
// ui/Dialog 的 window capture 监听在关弹窗之前先问 consumeEscape——事件目标
// 落在某个登记根内 → 该消费者处理（只收弹层），弹窗不关；否则照常关弹窗。
//
// 为什么走登记表而不是 EmojiPicker 那套「挂载期 window capture 监听抢先手」：
// 抢先手要求控件与 Dialog 在同一 commit 挂载（React 自底向上执行 effect，子
// 组件先注册故先触发）；晚于 Dialog 挂载的控件（如 Git 导入弹窗 review 阶段
// 才出现的分类字段）抢不到先手。登记表把「谁消费 Esc」变成事件时刻的同步
// 查询，与注册顺序无关。
//
// 零依赖叶子模块：不 import React、不 import 任何组件；ui/Dialog 与控件都
// 从这里 import（不要让本模块反过来依赖它们）。

/** 一条登记：root 之内的事件目标交给 consume 处理 */
interface EscapeConsumerEntry {
  root: Element;
  consume: (e: Event) => void;
}

/** 登记表：先登记的在前；消费时从后往前找（后登记的优先——内层弹层后打开） */
const entries: EscapeConsumerEntry[] = [];

/** 登记一个 Esc 消费者：Esc 的事件目标落在 root 之内时交给 consume 处理。返回取消登记的函数。 */
export function registerEscapeConsumer(root: Element, consume: (e: Event) => void): () => void {
  const entry: EscapeConsumerEntry = { root, consume };
  entries.push(entry);
  return () => {
    // 只摘自己这一条：按条目身份（而非 root）核对——同一个 root 先登记 A、
    // 取消、再登记 B 之后，A 的过期取消函数再调用不会误删 B
    const idx = entries.indexOf(entry);
    if (idx !== -1) entries.splice(idx, 1);
  };
}

/**
 * 事件目标落在某个已登记的 root 内 → 调它的 consume（传入原事件）并返回 true；
 * 否则返回 false，不改动事件。多个登记并存时后登记的优先，只调其中一个。
 * 事件目标不是 Element（例如 keydown 直接派发在 window 上）或为 null → false。
 */
export function consumeEscape(e: Event): boolean {
  const target = e.target;
  if (!(target instanceof Element)) return false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry && entry.root.contains(target)) {
      entry.consume(e);
      return true;
    }
  }
  return false;
}
