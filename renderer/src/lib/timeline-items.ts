// renderer/src/lib/timeline-items.ts
//
// 时间线虚拟化数据模型（spec 2026-12-13-timeline-virtualization §2.1
// 「行级展平虚拟化」关键决策）：把 groupTimelineRows 的分组结果（组 + 独立行）
// 展平成**行级** flat rows——虚拟化粒度 = 单条消息行，组级整块 item 是反目标
// （几百行的连续回复组会成为单个数万 px 的 item，部分可见即整组挂载，
// 虚拟化对主诉案例失效）。组的外框视觉由消费方（Task 5 的 MessageList 重写）
// 改为行级装饰：按 group.index / group.total 判首行 / 中间行 / 末行；组级
// 聚合（组态判定、计数、§7.7 空组抑制）继续按 group.messages 数组计算。
//
// 引用契约（勿破坏，等价锁 timeline-items.test.ts）：
//   - group.messages 是分组结果的**原数组引用**（不复制）——组内每行共用
//     同一引用，P1 session-derivations 的按引用缓存惯例不被击穿；
//   - row.message 同样是原消息对象引用——展平只重组，不碰消息本体。
// 纯函数层：单次扫描、无副作用、不碰组件与 store。
import type { ImMessage } from '../ipc/types';
import type { TimelineItem } from './reply-group';

export interface FlatRow {
  message: ImMessage;
  /** 所属回复组（null = 独立行——owner / system / 里程碑 / 单行回执行） */
  group: {
    sender: string;
    /** 组内序（0 起） */
    index: number;
    total: number;
    /** 组全部行（组态聚合与 §7.7 空组抑制的输入——引用共享，不复制） */
    messages: readonly ImMessage[];
  } | null;
}

/** 分组结果 → 行级 flat rows（单次扫描；独立行 group=null，组行带组区间） */
export function flattenTimeline(items: readonly TimelineItem[]): FlatRow[] {
  const out: FlatRow[] = [];
  for (const item of items) {
    if (item.kind === 'row') {
      out.push({ message: item.message, group: null });
      continue;
    }
    const { sender, messages } = item;
    const total = messages.length;
    // entries() 取序 + 行：noUncheckedIndexedAccess 下无断言、无越界面
    for (const [index, message] of messages.entries()) {
      out.push({
        message,
        // messages 即组原数组引用（不复制）——组内每行共用同一引用
        group: { sender, index, total, messages },
      });
    }
  }
  return out;
}

/**
 * message id → flat 索引（Task 7 定位查表：数据窗口分页后按 id 查 flat
 * 索引再 scrollToIndex）；不在返回 -1。线性扫描——定位是用户触发的单次
 * 调用，不为它常驻索引表。
 */
export function flatIndexOf(rows: readonly FlatRow[], messageId: string): number {
  return rows.findIndex((row) => row.message.id === messageId);
}
