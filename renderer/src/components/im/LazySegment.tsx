// renderer/src/components/im/LazySegment.tsx
//
// B 段级懒水合占位组件（spec 2026-12-13 §2.4 B）：未见 → ~30px 轻量占位行
// （折叠段行高近均匀——跳动风险低）；共享 IntersectionObserver（lib/lazy-observe
// 的模块级单例，rootMargin 200px）首次命中视口 → 水合 children；「已见」键
// 模块级 Set 跨重挂不降级（重启回占位——内存态，与 A2 折叠的展开态同款取舍）。
//
// 接线边界（AgentStreamSegments）：折叠态尾部 FOLD_TAIL 段与流中/从未折叠的
// 消息**不经本组件**（尾部段量已钉死 + 折→展按 key 复用保 DOM 身份）；只有
// 展开后展开揭出的头部段落包裹。
import type { ReactNode } from 'react';
import { useLazyHydration, __resetLazyObserveForTest } from '../../lib/lazy-observe';

/** 默认占位高度（约一行文本 + 段间距；spec §2.4「约 30px」） */
export const LAZY_SEGMENT_PLACEHOLDER_HEIGHT = 30;

/** 已见键登记（cacheKey = `${message.id}:seg:${全量稳定段索引}`；跨重挂保持） */
const seenSegmentKeys = new Set<string>();

interface Props {
  /** 水合身份键（baseIndex + i 全量稳定索引派生——Task 8 的索引语义） */
  cacheKey: string;
  /** 真段内容（水合后原样渲染） */
  children: ReactNode;
  /** 占位高度（px；默认 30） */
  placeholderHeight?: number;
}

/**
 * 段级懒水合占位：占位 → 视口命中水合 → 单向不回退。水合后 children 原样
 * 渲染（本组件零样式介入——占位期间才占位）。
 */
export function LazySegment({ cacheKey, children, placeholderHeight }: Props): JSX.Element {
  const { hydrated, placeholderRef } = useLazyHydration(cacheKey, seenSegmentKeys);
  if (hydrated) return <>{children}</>;
  return (
    <div
      ref={placeholderRef}
      data-testid="lazy-segment-placeholder"
      style={{ height: placeholderHeight ?? LAZY_SEGMENT_PLACEHOLDER_HEIGHT }}
    />
  );
}

/** 测试复位：清空已见键 + 丢弃共享观察（生产零调用） */
export function __resetLazySegmentForTest(): void {
  seenSegmentKeys.clear();
  __resetLazyObserveForTest();
}
