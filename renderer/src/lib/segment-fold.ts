// renderer/src/lib/segment-fold.ts
//
// A2 巨型回复折叠（spec 2026-12-13 §2.4）：终态巨型消息的渲染段超过阈值时
// 只挂尾部 FOLD_TAIL 段 + 折叠条（SegmentFoldBar）。
//
// 纯函数 + 模块级内存态，不落库、不触碰聚合与 store——折叠是纯渲染层切片
// （红线：折叠前后 stream 数据零改动）。展开单向：点了展开就保持到进程重启
// （模块 Set 跨组件重挂保持；重启回折叠，spec 已知限制 5）。
//
// 流中恒不折：streaming 期间段数可能来回跨阈值（配对中的 tool_call 段随批次
// 增长），折叠态翻转会造成视图抖动——isStreaming 判定优先于阈值。

/** 折叠阈值：渲染段数超过该值（> 严格大于）的终态消息折叠 */
export const FOLD_THRESHOLD = 150;

/** 折叠后保留的尾部段数 */
export const FOLD_TAIL = 100;

/** 折叠决策：AgentStreamSegments 消费（输入 = groupToolSegments 之后的渲染段数） */
export interface FoldPlan {
  /** 是否折叠（false = 全量渲染，hiddenCount / renderFrom 无意义为 0） */
  folded: boolean;
  /** 被折叠隐藏的更早段数（折叠条文案的 N） */
  hiddenCount: number;
  /** 可见切片在全量 renderSegments 中的起始下标（= hiddenCount） */
  renderFrom: number;
}

/** 展开态登记（messageId 键；模块级 Set——跨重挂保持、不跨进程重启） */
const expandedMessageIds = new Set<string>();

/** 未折叠缺省计划（三路共用：流中 / 未超阈值 / 已展开；冻结防共享单例被改写） */
const NOT_FOLDED: FoldPlan = Object.freeze({ folded: false, hiddenCount: 0, renderFrom: 0 });

/**
 * 折叠决策纯函数：
 * 1. 流中恒不折（阈值翻转抖动防护）
 * 2. 渲染段数 ≤ FOLD_THRESHOLD 不折（150 不折、151 折）
 * 3. 已展开（模块 Set 命中）不折——展开单向
 * 4. 其余折叠：只挂尾部 FOLD_TAIL 段（hiddenCount = renderFrom = 段数 − 尾长）
 */
export function foldPlan(
  segmentCount: number,
  isStreaming: boolean,
  messageId: string,
): FoldPlan {
  if (isStreaming) return NOT_FOLDED;
  if (segmentCount <= FOLD_THRESHOLD) return NOT_FOLDED;
  if (expandedMessageIds.has(messageId)) return NOT_FOLDED;
  const renderFrom = Math.max(0, segmentCount - FOLD_TAIL);
  return { folded: true, hiddenCount: renderFrom, renderFrom };
}

/** 该消息的折叠是否已展开（跨重挂保持的查询口） */
export function isSegmentFoldExpanded(messageId: string): boolean {
  return expandedMessageIds.has(messageId);
}

/** 展开该消息的折叠（单向：无对应折叠回去的入口——折条即消失） */
export function expandSegmentFold(messageId: string): void {
  expandedMessageIds.add(messageId);
}

/** 测试复位：清空全部展开态（生产零调用） */
export function __resetSegmentFoldForTest(): void {
  expandedMessageIds.clear();
}
