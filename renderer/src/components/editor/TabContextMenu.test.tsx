// renderer/src/components/editor/TabContextMenu.test.tsx
// TabContextMenu 标签页右键菜单（设计 2026-12-25 §5.3 / §5.14）：
// 两项「关闭」「关闭所有」+ 外壳关闭通道（遮罩点击 / 右键 / Escape）+ 定值类名契约。
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { TabContextMenu } from './TabContextMenu';

function renderMenu(overrides?: {
  onClose?: () => void;
  onCloseTab?: () => void;
  onCloseAll?: () => void;
}) {
  const props = {
    x: 10,
    y: 20,
    onClose: vi.fn(),
    onCloseTab: vi.fn(),
    onCloseAll: vi.fn(),
    ...overrides,
  };
  render(<TabContextMenu {...props} />);
  return props;
}

describe('TabContextMenu', () => {
  it('渲染「关闭」「关闭所有」两项，容器与条目类名符合 §5.14 定值', () => {
    renderMenu();
    const close = screen.getByText('关闭');
    const closeAll = screen.getByText('关闭所有');
    expect(close).toBeInTheDocument();
    expect(closeAll).toBeInTheDocument();

    const menu = close.closest('ul');
    expect(menu).not.toBeNull();
    for (const cls of [
      'fixed',
      'z-50',
      'border',
      'border-subtle',
      'bg-surface-1',
      'rounded',
      'shadow-lg',
      'py-1',
      'text-sm',
      'text-secondary',
      'min-w-[120px]',
    ]) {
      expect(menu).toHaveClass(cls);
    }

    for (const item of [close, closeAll]) {
      expect(item.tagName).toBe('BUTTON');
      for (const cls of [
        'w-full',
        'text-left',
        'px-3',
        'py-1',
        'hover:bg-surface-active',
        'hover:text-primary',
      ]) {
        expect(item).toHaveClass(cls);
      }
    }
  });

  it('点击「关闭」→ 先 onCloseTab 后 onClose', () => {
    const calls: string[] = [];
    const props = renderMenu({
      onCloseTab: vi.fn(() => calls.push('onCloseTab')),
      onClose: vi.fn(() => calls.push('onClose')),
    });
    fireEvent.click(screen.getByText('关闭'));
    expect(props.onCloseTab).toHaveBeenCalledOnce();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(calls).toEqual(['onCloseTab', 'onClose']);
    expect(props.onCloseAll).not.toHaveBeenCalled();
  });

  it('点击「关闭所有」→ 先 onCloseAll 后 onClose', () => {
    const calls: string[] = [];
    const props = renderMenu({
      onCloseAll: vi.fn(() => calls.push('onCloseAll')),
      onClose: vi.fn(() => calls.push('onClose')),
    });
    fireEvent.click(screen.getByText('关闭所有'));
    expect(props.onCloseAll).toHaveBeenCalledOnce();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(calls).toEqual(['onCloseAll', 'onClose']);
    expect(props.onCloseTab).not.toHaveBeenCalled();
  });

  it('按 Escape 调 onClose（其余按键不关）', () => {
    const props = renderMenu();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it('遮罩点击 / 右键关闭菜单', () => {
    const props = renderMenu();
    const overlay = screen.getByTestId('context-menu-overlay');
    fireEvent.click(overlay);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    const notCancelled = fireEvent.contextMenu(overlay);
    expect(notCancelled).toBe(false);
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });

  it('视口溢出钳制（jsdom 1024×768）：右下角坐标被收回视口内', () => {
    renderMenu({});
    // renderMenu 固定 x/y，这里单独渲染极值坐标
    render(<TabContextMenu x={2000} y={2000} onClose={vi.fn()} onCloseTab={vi.fn()} onCloseAll={vi.fn()} />);
    const menus = screen.getAllByText('关闭');
    const menu = menus[menus.length - 1]!.closest('ul') as HTMLElement;
    const left = parseFloat(menu.style.left);
    const top = parseFloat(menu.style.top);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(left).toBeLessThanOrEqual(window.innerWidth - 8);
    expect(top).toBeLessThanOrEqual(window.innerHeight - 8);
  });
});
