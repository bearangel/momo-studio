// renderer/src/components/ui/Dialog.test.tsx
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Dialog } from './Dialog';
import { registerEscapeConsumer } from '../../lib/escape-consumers';

describe('Dialog', () => {
  it('open=false 不渲染', () => {
    render(<Dialog open={false} onClose={() => {}} title="确认" />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('open 渲染 role=dialog + aria-modal + 标题', () => {
    render(
      <Dialog open onClose={() => {}} title="删除成员">
        <p>确定要删除吗？</p>
      </Dialog>,
    );
    const dlg = screen.getByRole('dialog', { name: '删除成员' });
    expect(dlg.getAttribute('aria-modal')).toBe('true');
    // portal 到 document.body
    expect(dlg.parentElement).toBe(document.body);
  });

  it('容器有视口上限：高度与宽度都不超过视口减 2rem（宽弹窗在窄窗口里不被裁切）', () => {
    render(<Dialog open onClose={() => {}} title="宽弹窗" width={1000} />);
    expect(screen.getByRole('dialog', { name: '宽弹窗' })).toHaveClass(
      'max-h-[calc(100vh-2rem)]',
      'max-w-[calc(100vw-2rem)]',
    );
  });

  it('Esc 触发 onClose', () => {
    const onClose = vi.fn();
    render(<Dialog open onClose={onClose} title="T" />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('Esc 只关弹窗：阻断同窗口其他 Esc 监听（capture 阶段）', () => {
    const sibling = vi.fn();
    window.addEventListener('keydown', sibling);
    const onClose = vi.fn();
    render(<Dialog open onClose={onClose} title="T" />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    expect(sibling).not.toHaveBeenCalled();
    window.removeEventListener('keydown', sibling);
  });

  it('已登记 Esc 消费者且事件目标在其根元素内 → 消费函数收到原事件、不调 onClose，同窗口其余 Esc 监听仍被阻断', () => {
    const onClose = vi.fn();
    const consume = vi.fn();
    const sibling = vi.fn();
    // probe 先于 Dialog 注册（capture 同序按注册先后），只记录派发的原事件对象，
    // 供「consume 收到的是原事件」同一性断言——不是仿真宿主，Dialog 仍是真实监听方
    const seen: Event[] = [];
    const probe = (e: Event): void => {
      seen.push(e);
    };
    window.addEventListener('keydown', probe, { capture: true });
    window.addEventListener('keydown', sibling);
    render(
      <Dialog open onClose={onClose} title="T">
        <div data-testid="inner">内容</div>
      </Dialog>,
    );
    const inner = screen.getByTestId('inner');
    const unregister = registerEscapeConsumer(inner, consume);
    fireEvent.keyDown(inner, { key: 'Escape' });
    expect(consume).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
    expect(consume.mock.calls[0]?.[0]).toBe(seen[0]); // 原事件同一对象
    expect(onClose).not.toHaveBeenCalled();
    expect(sibling).not.toHaveBeenCalled(); // stopImmediatePropagation 原位保留
    unregister();
    window.removeEventListener('keydown', probe, { capture: true });
    window.removeEventListener('keydown', sibling);
  });

  it('已登记 Esc 消费者但事件目标不在其根元素内 → 照常 onClose', () => {
    const onClose = vi.fn();
    const consume = vi.fn();
    render(<Dialog open onClose={onClose} title="T" />);
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    const unregister = registerEscapeConsumer(outside, consume);
    // 目标是弹窗容器（在登记根之外）
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(consume).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
    unregister();
    outside.remove();
  });

  it('点击遮罩触发 onClose；点击内容区不触发', () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="T">
        <p data-testid="body">内容</p>
      </Dialog>,
    );
    fireEvent.click(screen.getByTestId('body'));
    expect(onClose).not.toHaveBeenCalled();
    // 遮罩是内容区的兄弟绝对定位元素
    const backdrop = screen.getByRole('dialog').previousElementSibling;
    expect(backdrop).not.toBeNull();
    fireEvent.click(backdrop!);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('footer 渲染在尾部', () => {
    render(
      <Dialog open onClose={() => {}} title="T" footer={<button type="button">确定</button>}>
        <p>正文</p>
      </Dialog>,
    );
    expect(screen.getByRole('button', { name: '确定' })).toBeInTheDocument();
  });

  // 2026-12-09 修复 F4：新建 / 编辑任务弹窗的按钮曾放在可滚动的内容区末尾，表单一长
  // 就被顶到折叠线下；内容区没有 scrollbar-gutter，切换模式时滚动条出现 / 消失把整张
  // 表单挤动 8px。真机验收修订（D2）：滚动条槽只属于那两个弹窗，Dialog 原子件恢复原样
  // ——加回全局会让两个 1000px 双栏壳（内容区 overflow-hidden）右侧多出 8px 槽。
  // 现状口径：Dialog 原子件的 body 默认带 overflow-auto、不全局加滚动条槽；需要防横移的弹窗
  // （新建 / 编辑任务）由自己的左栏滚动容器带 [scrollbar-gutter:stable]——2026-12-15 任务看板
  // UI 分支起 bodyClassName 传的是内容区壳类名（壳 overflow-hidden、不带槽），不再经它传槽
  it('原子件 body 默认 overflow-auto、不带 [scrollbar-gutter:stable]（槽由需要防横移的弹窗自己的滚动容器带）', () => {
    render(
      <Dialog open onClose={() => {}} title="T">
        <p data-testid="body-copy">正文</p>
      </Dialog>,
    );
    const body = screen.getByTestId('body-copy').parentElement!;
    expect(body).not.toHaveClass('[scrollbar-gutter:stable]');
    expect(body).toHaveClass('overflow-auto');
  });

  it('footer 在内容区之外（内容区的兄弟，不随内容滚动）', () => {
    render(
      <Dialog open onClose={() => {}} title="T" footer={<button type="button">确定</button>}>
        <p data-testid="body-copy">正文</p>
      </Dialog>,
    );
    const dialog = screen.getByRole('dialog');
    const body = screen.getByTestId('body-copy').parentElement!;
    const footer = screen.getByRole('button', { name: '确定' }).closest('footer');
    expect(footer).not.toBeNull();
    expect(body.contains(footer)).toBe(false);
    expect(body.nextElementSibling).toBe(footer);
    expect(footer!.parentElement).toBe(dialog);
  });

  it('内部 autoFocus 元素已持焦时不抢焦', () => {
    render(
      <Dialog open onClose={() => {}} title="T">
        <input data-testid="inner" autoFocus />
      </Dialog>,
    );
    expect(document.activeElement).toBe(screen.getByTestId('inner'));
  });

  it('bodyClassName：合并进 body 容器，冲突类以后者为准、其余保留', () => {
    render(<Dialog open onClose={vi.fn()} title="T" bodyClassName="flex flex-col overflow-hidden min-h-0">x</Dialog>);
    // children 是裸字符串：getByText('x') 命中的就是 body 容器本身，.parentElement 会爬到 role=dialog 外层容器
    const body = screen.getByText('x');
    expect(body.className).toContain('overflow-hidden');
    expect(body.className).not.toContain('overflow-auto');
    expect(body.className).toContain('min-h-0');
    expect(body.className).toContain('px-5');
  });
});
