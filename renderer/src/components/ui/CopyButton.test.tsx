// renderer/src/components/ui/CopyButton.test.tsx
//
// CopyButton 单测：复制源文 + 2s 已复制反馈 + onMouseDown 保护选区。
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { CopyButton } from './CopyButton';

describe('CopyButton', () => {
  it('点击调用 clipboard.writeText', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<CopyButton text="源文" />);
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect(writeText).toHaveBeenCalledWith('源文');
  });

  it('点击后显示「已复制」', () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<CopyButton text="x" />);
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect(screen.getByText('已复制')).toBeInTheDocument();
    // act 包住 advanceTimersByTime：setTimeout 回调内 setCopied(false) 的 React 更新需要同步 flush，
    // 否则 expect 拿到的是 setCopied(true) 时的 DOM
    act(() => {
      vi.advanceTimersByTime(2100);
    });
    expect(screen.getByText('复制')).toBeInTheDocument();
    vi.useRealTimers();
  });

  it('onMouseDown preventDefault（保护文本选区）', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<CopyButton text="x" />);
    // MouseEvent 默认可取消；调用 preventDefault() 后 fireEvent 返回 false（dispatchEvent 行为）。
    // 断言 false 即证明 preventDefault 生效——用户文本选区因此被保护，不会因按钮 mousedown 失焦。
    const down = fireEvent.mouseDown(screen.getByRole('button', { name: '复制' }));
    expect(down).toBe(false);
  });

  // 回退路径真实行为锁：writeText 拒绝时必须走 execCommand 选中复制 + finally 清理临时节点。
  // jsdom 默认无 document.execCommand（lib.dom 类型存在 / 运行时 undefined），需挂 mock 并恢复。
  it('writeText 失败时回退 execCommand（离屏 textarea 选中）且清理临时节点', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.assign(navigator, { clipboard: { writeText } });
    const origExec = document.execCommand;
    document.execCommand = vi.fn(() => true);
    try {
      render(<CopyButton text="回退内容" />);
      fireEvent.click(screen.getByRole('button', { name: '复制' }));
      await waitFor(() => {
        expect(document.execCommand).toHaveBeenCalledWith('copy');
      });
      // 临时 textarea 已在 finally 中清理（防止 DOM 泄漏）
      expect(document.querySelector('textarea')).toBeNull();
      // 点击即反馈（setCopied 先于剪贴板调用）—— 即便走回退路径，用户感知也是「已复制」
      expect(screen.getByText('已复制')).toBeInTheDocument();
    } finally {
      document.execCommand = origExec;
    }
  });

  // iconOnly（技能详情「复制路径」，预览 C5 定值）：只渲染 14px 图标、无文字底
  it('iconOnly：无文字、图标 14px、可访问名走 label（aria-label + title）', () => {
    render(<CopyButton text="x" label="复制路径" iconOnly />);
    const btn = screen.getByRole('button', { name: '复制路径' });
    expect(btn.textContent).toBe('');
    expect(btn.getAttribute('title')).toBe('复制路径');
    const svg = btn.querySelector('svg');
    expect(svg).toBeTruthy();
    expect(svg!.getAttribute('width')).toBe('14');
    expect(svg!.getAttribute('stroke-width')).toBe('1.75');
    expect(btn.className).toContain('border-0');
    // 普通态不受影响：默认仍带文字「复制」、图标 11px
    render(<CopyButton text="x" />);
    const normal = screen.getByRole('button', { name: '复制' });
    expect(normal.textContent).toContain('复制');
    expect(normal.querySelector('svg')!.getAttribute('width')).toBe('11');
  });

  it('iconOnly：点击复制、反馈只翻图标（Copy → Check），不出现文字', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<CopyButton text="x" label="复制路径" iconOnly />);
    const btn = screen.getByRole('button', { name: '复制路径' });
    fireEvent.click(btn);
    expect(writeText).toHaveBeenCalledWith('x');
    expect(btn.querySelector('svg')!.classList.contains('lucide-check')).toBe(true);
    expect(screen.queryByText('已复制')).toBeNull();
  });
});
