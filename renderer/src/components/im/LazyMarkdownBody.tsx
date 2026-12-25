// renderer/src/components/im/LazyMarkdownBody.tsx
//
// A3 Markdown 视口懒渲染（spec 2026-12-13 §2.4 A3；原 P1 设计 §3.3 逐字
// 沿用）：未见 → 纯文本降级（whitespace-pre-wrap，无链接/加粗等富格式——
// 滚入视口自愈）；共享 IntersectionObserver（lib/lazy-observe 模块级单例）
// 首次命中 → 升级 MarkdownBody 且不降级；「已见」键模块级 Set 跨重挂不降级
// （切回场景视口内的段落直接 markdown，视口外纯文本滚入自愈）。
//
// 接线面：AgentStreamSegments 的终态 text 段 + GroupAgentRow 静态正文
// （MessageBubble owner 正文与 ThinkingSection 展开内容不经本组件——任务书
// 边界）；流式活跃段不经懒渲染（本就 deferHighlight）。
import { useLazyHydration, __resetLazyObserveForTest } from '../../lib/lazy-observe';
import { estimateMarkdownHeight } from '../../lib/timeline-height-estimate';
import { MarkdownBody } from './MarkdownBody';
import { useTimelineViewportWidth } from './TimelineEstimateScope';

/** 已见键登记（AgentStreamSegments 段级 `${message.id}:seg:${idx}` / 组静态正文 message.id） */
const seenMarkdownKeys = new Set<string>();

interface Props {
  /** 水合身份键（跨重挂不降级的「已见」键） */
  cacheKey: string;
  /** markdown 正文（纯文本降级期间按原文呈现） */
  children: string;
  /** 透传 MarkdownBody（升级后生效——流式保护语义不变） */
  deferHighlight?: boolean;
}

/**
 * Markdown 懒渲染：纯文本 → 视口命中升级 MarkdownBody → 单向不回退。
 * 纯文本降级是 markdown 解析成本的转嫁（挂载期只付文本排版），代价是降级
 * 期间无富格式（spec 已知取舍：滚入自愈）。
 */
export function LazyMarkdownBody({ cacheKey, children, deferHighlight }: Props): JSX.Element {
  const { hydrated, placeholderRef } = useLazyHydration(cacheKey, seenMarkdownKeys);
  const viewportWidth = useTimelineViewportWidth();
  if (hydrated) {
    return <MarkdownBody deferHighlight={deferHighlight}>{children}</MarkdownBody>;
  }
  // 未水合降级态的占位高度 = 折行估算器算出的 markdown 高度（与 heightEstimates
  // 共用同一个估算器）：纯文本降级 → 升级 MarkdownBody 的行高差从 ~50px 收到
  // 几 px，水合触发的 Virtuoso 重测不再产生补偿性滚动抖动（见 TimelineEstimateScope）。
  // 时间线场景下 LazyMarkdownBody 只用于 agent 气泡内容列（90% 宽 − px-3 24 −
  // 水平边框 2），与估算器内宽公式同源。
  const reservedHeight =
    viewportWidth === null
      ? undefined
      : estimateMarkdownHeight(children, Math.max(80, 0.9 * (viewportWidth - 32) - 24 - 2));
  return (
    <div
      ref={placeholderRef}
      data-testid="lazy-md-plain"
      // overflow-hidden + min-w-0 与升级后 md-body 的裁剪类对齐（Task 9 评审
      // 传导 → Task 10 落）：长不可断行内容（超宽代码 / 长串）在降级期与升级
      // 后宽度行为一致，消除升级那一帧的宽度差闪动
      className="overflow-hidden min-w-0 whitespace-pre-wrap break-words text-primary"
      style={reservedHeight === undefined ? undefined : { height: reservedHeight }}
    >
      {children}
    </div>
  );
}

/** 测试复位：清空已见键 + 丢弃共享观察（生产零调用） */
export function __resetLazyMarkdownForTest(): void {
  seenMarkdownKeys.clear();
  __resetLazyObserveForTest();
}
