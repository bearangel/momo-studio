// renderer/src/components/im/TimelineEstimateScope.tsx
//
// 时间线估算宽度上下文（2026-12-25 滚动果冻修复配套）：
// MessageList 把滚动容器测量宽度下发到时间线渲染子树，供 LazyMarkdownBody 在
// 未水合的纯文本降级态按同一个折行估算器预留最终高度——降级 → 水合（升级
// MarkdownBody）之间的行高差从 ~50px 收敛到几 px，滚入视口触发水合时 Virtuoso
// 不再因行高跳变做补偿滚动（可见内容抖动）。
//
// 缺省 null = 无上下文（单测 / 非时间线调用点）→ 不预留高度（行为保持原样）。
import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';

const TimelineViewportWidthContext = createContext<number | null>(null);

export function TimelineEstimateScope({
  viewportWidth,
  children,
}: {
  viewportWidth: number | null;
  children: ReactNode;
}): JSX.Element {
  return (
    <TimelineViewportWidthContext.Provider value={viewportWidth}>
      {children}
    </TimelineViewportWidthContext.Provider>
  );
}

/** 当前时间线滚动容器宽度（px）；无 Scope 时返回 null */
export function useTimelineViewportWidth(): number | null {
  return useContext(TimelineViewportWidthContext);
}
