// renderer/src/components/im/SegmentFoldBar.test.tsx
//
// A2 折叠条组件测试（spec 2026-12-13 §2.4 内联定值合同——逐字锁）：
//   - 文案「已折叠更早 N 段 · 点击展开」（N 纯数字无千分位）
//   - 点击触发 onExpand（展开单向：展开后折条消失，由上层控制）
//   - 定值合同：根容器 mb-2 / 按钮类名全文 / type=button / 无 aria-expanded /
//     ChevronsDown 图标（16 / 1.75 / aria-hidden）尾随右端（外层 ml-auto shrink-0）
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SegmentFoldBar } from './SegmentFoldBar';

describe('SegmentFoldBar（A2 折叠条——spec §2.4 定值合同）', () => {
  it('渲染「已折叠更早 N 段 · 点击展开」按钮（N 纯数字、无千分位）', () => {
    render(<SegmentFoldBar hiddenCount={1234} onExpand={() => {}} />);
    expect(
      screen.getByRole('button', { name: '已折叠更早 1234 段 · 点击展开' }),
    ).toBeInTheDocument();
    // 千分位锁：不是「1,234」
    expect(screen.queryByRole('button', { name: /1,234/ })).not.toBeInTheDocument();
  });

  it('点击触发 onExpand（恰一次）', () => {
    const onExpand = vi.fn();
    render(<SegmentFoldBar hiddenCount={51} onExpand={onExpand} />);
    fireEvent.click(screen.getByRole('button', { name: /已折叠更早 51 段/ }));
    expect(onExpand).toHaveBeenCalledTimes(1);
  });

  it('定值合同逐字锁：根容器 mb-2 + 按钮类名全文 + type=button + 无 aria-expanded', () => {
    const { container } = render(<SegmentFoldBar hiddenCount={100} onExpand={() => {}} />);
    const root = container.firstElementChild as HTMLElement;
    expect(root).not.toBeNull();
    expect(root.tagName).toBe('DIV');
    expect(root.className).toBe('mb-2'); // 容器间距照抄 ThinkingSection
    const btn = root.querySelector('button');
    expect(btn).not.toBeNull();
    expect(btn!.getAttribute('type')).toBe('button');
    // 展开单向、折条即消失——不设 aria-expanded（spec §2.4 明文）
    expect(btn!.getAttribute('aria-expanded')).toBeNull();
    // focus-visible 零样式：类名里不出现 focus-visible 修饰（吃全局焦点环）
    expect(btn!.className).not.toMatch(/focus-visible/);
    expect(btn!.className).toBe(
      'flex w-full items-center gap-1.5 rounded-md border border-subtle bg-surface-2 px-2 py-1.5 text-xs text-secondary cursor-pointer transition-colors hover:bg-surface-3 hover:text-primary',
    );
  });

  it('图标合同：ChevronsDown（size 16 / strokeWidth 1.75 / aria-hidden）尾随右端，外层 ml-auto shrink-0', () => {
    const { container } = render(<SegmentFoldBar hiddenCount={10} onExpand={() => {}} />);
    const btn = container.querySelector('button')!;
    const iconWrap = btn.querySelector('span.ml-auto.shrink-0');
    expect(iconWrap).not.toBeNull();
    const icon = iconWrap!.querySelector('svg.lucide-chevrons-down');
    expect(icon).not.toBeNull();
    expect(icon!.getAttribute('width')).toBe('16');
    expect(icon!.getAttribute('stroke-width')).toBe('1.75');
    expect(icon!.getAttribute('aria-hidden')).toBe('true');
    // 尾随右端：图标包裹是按钮最后一个子元素（在文案之后）
    expect(btn.lastElementChild).toBe(iconWrap);
  });
});
