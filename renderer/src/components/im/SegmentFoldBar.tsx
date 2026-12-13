// renderer/src/components/im/SegmentFoldBar.tsx
//
// A2 巨型回复折叠条（spec 2026-12-13 §2.4 内联定值合同——逐字落码，预览门禁
// 已过、负责人按推荐确认；源记录在 P1 预览定值表，以 spec 内联为准）：
//   - 根元素 <div className="mb-2">（容器间距照抄 ThinkingSection）
//   - 按钮类名全文见下（token-only，禁标准色阶）
//   - 图标 lucide-react ChevronsDown（16 / 1.75 / aria-hidden）尾随右端，
//     外层 ml-auto shrink-0
//   - 文案「已折叠更早 {N} 段 · 点击展开」（N 纯数字无千分位）
//   - focus-visible 零样式（吃全局焦点环）；无 aria-expanded（展开单向——
//     展开后折条即消失，按钮不存在「收起」态）
import { ChevronsDown } from 'lucide-react';

interface Props {
  /**
   * 被折叠的更早段数（foldPlan().hiddenCount；纯数字渲染，无千分位）；
   * 调用方保证 ≥ FOLD_THRESHOLD − FOLD_TAIL + 1（foldPlan 折叠态恒成立）。
   */
  hiddenCount: number;
  /**
   * 展开动作：上层调 expandSegmentFold(messageId)（模块级 Set 登记，跨重挂
   * 保持）+ 本地 state bump 驱动重渲染（Set 非响应式）。
   */
  onExpand: () => void;
}

export function SegmentFoldBar({ hiddenCount, onExpand }: Props): JSX.Element {
  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={onExpand}
        className="flex w-full items-center gap-1.5 rounded-md border border-subtle bg-surface-2 px-2 py-1.5 text-xs text-secondary cursor-pointer transition-colors hover:bg-surface-3 hover:text-primary"
      >
        已折叠更早 {hiddenCount} 段 · 点击展开
        <span className="ml-auto shrink-0">
          <ChevronsDown size={16} strokeWidth={1.75} aria-hidden />
        </span>
      </button>
    </div>
  );
}
