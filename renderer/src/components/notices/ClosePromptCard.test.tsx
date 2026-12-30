// renderer/src/components/notices/ClosePromptCard.test.tsx
//
// 关闭询问卡测试（spec 2026-12-29 §5.7 / 附录 B.1）：
//   - requestId=null 不渲染；receive(7) → alertdialog「关闭 Momo Studio」挂载即聚焦
//   - 缩回托盘 / 退出应用 → resolveClose 带最新 requestId 与 remember；随后卡消失
//   - Esc / 点遮罩 = 取消（action "cancel"，窗口不动、不写设置）
//   - 类名契约：遮罩引用 OVERLAY_CLASS（关系锁）；按钮行 justify-center；勾选行在按钮行之后
// store 驱动显隐用 act 同步断言（禁固定 sleep）；ipc 只 mock window.resolveClose
// （先例 BrowserCloseConfirmCard.test.tsx）。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ClosePromptCard } from './ClosePromptCard';
import { useClosePromptStore } from '../../stores/close-prompt.store';
import { ipc } from '../../ipc/client';
import { OVERLAY_CLASS } from '../ui/Dialog';

vi.mock('../../ipc/client', () => ({
  ipc: { window: { resolveClose: vi.fn(async () => ({ ok: true })) } },
}));

const resolveCloseMock = vi.mocked(ipc.window.resolveClose);

function receive(id: number): void {
  act(() => {
    useClosePromptStore.getState().receive(id);
  });
}

beforeEach(() => {
  useClosePromptStore.setState({ requestId: null, remember: false });
  resolveCloseMock.mockReset();
  resolveCloseMock.mockResolvedValue({ ok: true });
});

describe('ClosePromptCard（spec 2026-12-29 §5.7）', () => {
  it('requestId 为 null 不渲染；receive(7) → 渲染 alertdialog「关闭 Momo Studio」且挂载即聚焦', () => {
    render(<ClosePromptCard />);
    expect(screen.queryByTestId('close-prompt-card')).not.toBeInTheDocument();
    receive(7);
    const card = screen.getByTestId('close-prompt-card');
    expect(card).toBeInTheDocument();
    expect(screen.getByRole('alertdialog', { name: '关闭 Momo Studio' })).toBeInTheDocument();
    expect(card).toHaveFocus();
  });

  it('点「缩回托盘」→ resolveClose({ requestId: 7, action: "tray", remember: false })，卡消失', async () => {
    render(<ClosePromptCard />);
    receive(7);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '缩回托盘' }));
    });
    expect(resolveCloseMock).toHaveBeenCalledWith({ requestId: 7, action: 'tray', remember: false });
    expect(screen.queryByTestId('close-prompt-card')).not.toBeInTheDocument();
  });

  it('勾选后点「退出应用」→ resolveClose({ …, action: "quit", remember: true })', async () => {
    render(<ClosePromptCard />);
    receive(7);
    fireEvent.click(screen.getByTestId('close-prompt-remember'));
    expect(useClosePromptStore.getState().remember).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '退出应用' }));
    });
    expect(resolveCloseMock).toHaveBeenCalledWith({ requestId: 7, action: 'quit', remember: true });
    expect(screen.queryByTestId('close-prompt-card')).not.toBeInTheDocument();
  });

  it('Esc → action "cancel"；点遮罩 → action "cancel"', async () => {
    render(<ClosePromptCard />);
    receive(7);
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(resolveCloseMock).toHaveBeenCalledWith({ requestId: 7, action: 'cancel', remember: false });
    expect(screen.queryByTestId('close-prompt-card')).not.toBeInTheDocument();
    // 正对照之后再验遮罩路径：新一轮询问 → 点遮罩同样取消（窗口不动、不写设置）
    receive(8);
    await act(async () => {
      fireEvent.click(screen.getByTestId('close-prompt-overlay'));
    });
    expect(resolveCloseMock).toHaveBeenCalledWith({ requestId: 8, action: 'cancel', remember: false });
    expect(screen.queryByTestId('close-prompt-card')).not.toBeInTheDocument();
  });

  it('类名契约：遮罩引用 OVERLAY_CLASS；卡壳 z-50 与 B.1 定值；按钮行 justify-center；勾选行在按钮行之后', () => {
    render(<ClosePromptCard />);
    receive(7);
    // 遮罩与 ui/Dialog 同源（关系锁，AgentOpConfirmCard.test 同款）
    expect(screen.getByTestId('close-prompt-overlay').className).toBe(OVERLAY_CLASS);
    const card = screen.getByTestId('close-prompt-card');
    // OVERLAY_CLASS 自带 z-50，卡须同级且 DOM 在后才盖在遮罩上——缺 z-50 时
    // 遮罩（z-50）恒压在卡（z-auto）之上，卡内任何点击都被遮罩的取消吃掉
    //（评审 Critical 1；自绘遮罩先例卡壳均带 z-50：Dialog / AgentOpConfirmCard / OpenExternalRequestCard）
    expect(card).toHaveClass('z-50');
    // B.1 卡壳定值锁（jsdom 量不了布局，只锁类名）
    expect(card).toHaveClass(
      'w-[420px]',
      'rounded-lg',
      'border',
      'border-subtle',
      'bg-canvas',
      'p-4',
      'shadow-2xl',
    );
    // B.1 标题定值锁
    expect(screen.getByText('关闭 Momo Studio？')).toHaveClass('text-sm', 'font-semibold', 'text-primary');
    const buttonRow = screen.getByRole('button', { name: '缩回托盘' }).closest('div');
    expect(buttonRow).toHaveClass('mt-4', 'flex', 'justify-center', 'gap-2');
    const checkboxRow = screen.getByTestId('close-prompt-remember').closest('div');
    expect(checkboxRow).toHaveClass('mt-4');
    // 勾选行在按钮行之后（DOM 序）
    const children = Array.from(card.children);
    expect(children.indexOf(checkboxRow!)).toBeGreaterThan(children.indexOf(buttonRow!));
  });
});
