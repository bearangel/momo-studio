// renderer/src/components/ui/Tooltip.test.tsx
// Tooltip（2026-12-25 整分支评审修复）：未激活时条件渲染（不污染 DOM / 无障碍树 / 文本查询），
// hover 与键盘 focus 显示，aria-describedby 关联触发元素；side 只影响定位类。
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Tooltip } from './Tooltip';

describe('Tooltip', () => {
  it('初始不渲染 tooltip 节点与文案；hover 显示并关联 aria-describedby，离开后移除', () => {
    render(
      <Tooltip content="删除该成员">
        <button type="button">删除</button>
      </Tooltip>,
    );
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(screen.queryByText('删除该成员')).toBeNull();
    const button = screen.getByRole('button', { name: '删除' });
    expect(button).not.toHaveAttribute('aria-describedby');

    fireEvent.mouseEnter(button.parentElement as HTMLElement);
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('删除该成员');
    expect(tip.id).toBeTruthy();
    expect(button).toHaveAttribute('aria-describedby', tip.id);

    fireEvent.mouseLeave(button.parentElement as HTMLElement);
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(button).not.toHaveAttribute('aria-describedby');
  });

  it('键盘 focus 显示 tooltip，blur 隐藏', () => {
    render(
      <Tooltip content="提示">
        <button type="button">触发</button>
      </Tooltip>,
    );
    const button = screen.getByRole('button', { name: '触发' });
    fireEvent.focus(button);
    expect(screen.getByRole('tooltip')).toHaveTextContent('提示');
    fireEvent.blur(button);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('side=bottom 时定位类切换（top-full），默认上侧 bottom-full', () => {
    render(
      <Tooltip content="下侧提示" side="bottom">
        <span>触发</span>
      </Tooltip>,
    );
    const trigger = screen.getByText('触发');
    fireEvent.mouseEnter(trigger.parentElement as HTMLElement);
    expect(screen.getByRole('tooltip').className).toContain('top-full');
  });
});
