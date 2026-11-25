// renderer/src/components/im/BudgetRenewalCard.test.tsx
//
// 续期卡三动作契约：
//   1. 继续任务 → sendMessage 收到续作指令（含「不要重做」语义），卡片定格「已发送」
//   2. 本会话无限制 → 先 updateSession(maxToolCalls=-1) 再 sendMessage（顺序保证续作回合即无限）
//   3. 就此停止 → session:stopAll(sessionId) 会话级急停（锁16 §12.1.16，含 sessionId
//      透传断言），成功后定格「已停止」；零发送零写库
//   4. sendMessage / stopAll 失败 → 卡片保留三动作并显示错误（可重试，不定格终态）
//
// mock 边界（momo-test-rules）：store 模块 mock + window.api IPC 边界桩（ipc.client
// 走真实 Proxy 透传，BubbleToolbar.test 同款）；组件真实渲染。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { BudgetRenewalCard, BUDGET_RENEWAL_MESSAGE } from './BudgetRenewalCard';

const sendMock = vi.hoisted(() => vi.fn());
const updateSessionMock = vi.hoisted(() => vi.fn());
const stopAllMock = vi.hoisted(() => vi.fn());

vi.mock('../../stores/session.store', () => ({
  useSessionStore: {
    getState: () => ({ sendMessage: sendMock }),
  },
}));

// window.api 桩（组件经真实 ipc Proxy 直读——mock 收窄到 IPC 进程边界）：
// settings.updateSession（无限制通道）+ session.stopAll（会话级急停，返回形状
// 对齐 types.d.ts stopAll 契约）
const mockApi = {
  settings: { updateSession: updateSessionMock },
  session: { stopAll: stopAllMock },
};
(globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

describe('BudgetRenewalCard 三动作', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendMock.mockResolvedValue(undefined);
    updateSessionMock.mockResolvedValue(undefined);
    stopAllMock.mockResolvedValue({ stoppedStreams: 1, cancelledChains: 0 });
  });

  function card(): ReturnType<typeof render> {
    return render(<BudgetRenewalCard sessionId="s-1" toolCallsUsed={50} />);
  }

  it('初始渲染：标题含已用次数与三按钮', () => {
    card();
    expect(screen.getByText(/本回合 50 次调用/)).toBeDefined();
    expect(screen.getByRole('button', { name: /继续任务/ })).toBeDefined();
    expect(screen.getByRole('button', { name: /本会话无限制/ })).toBeDefined();
    expect(screen.getByRole('button', { name: /就此停止/ })).toBeDefined();
  });

  it('继续任务：发送续作指令并定格已发送', async () => {
    card();
    fireEvent.click(screen.getByRole('button', { name: /继续任务/ }));
    await waitFor(() => {
      expect(screen.getByText(/已发送续作指令/)).toBeDefined();
    });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(BUDGET_RENEWAL_MESSAGE);
    expect(updateSessionMock).not.toHaveBeenCalled();
  });

  it('本会话无限制：先写 -1 再续作（顺序）', async () => {
    card();
    fireEvent.click(screen.getByRole('button', { name: /本会话无限制/ }));
    await waitFor(() => {
      expect(screen.getByText(/已切换为无限制/)).toBeDefined();
    });
    expect(updateSessionMock).toHaveBeenCalledWith('s-1', { maxToolCalls: -1 });
    expect(sendMock).toHaveBeenCalledTimes(1);
    // 顺序锁：写库必须先于发送（否则续作回合仍受旧上限）
    const updateOrder = updateSessionMock.mock.invocationCallOrder[0]!;
    const sendOrder = sendMock.mock.invocationCallOrder[0]!;
    expect(updateOrder).toBeLessThan(sendOrder);
  });

  it('就此停止：调 session:stopAll(sessionId) 后定格已停止（锁16）', async () => {
    card();
    fireEvent.click(screen.getByRole('button', { name: /就此停止/ }));
    await waitFor(() => {
      expect(screen.getByText(/已停止/)).toBeDefined();
    });
    // 会话级急停必须真实打到主进程，且 sessionId 原样透传（不是仅卡片本地定格）
    expect(stopAllMock).toHaveBeenCalledTimes(1);
    expect(stopAllMock).toHaveBeenCalledWith('s-1');
    expect(sendMock).not.toHaveBeenCalled();
    expect(updateSessionMock).not.toHaveBeenCalled();
  });

  it('停止失败：错误可见且卡片保持三动作态（不定格终态）', async () => {
    stopAllMock.mockRejectedValueOnce(new Error('急停超时'));
    card();
    fireEvent.click(screen.getByRole('button', { name: /就此停止/ }));
    await waitFor(() => {
      expect(screen.getByText(/急停超时/)).toBeDefined();
    });
    // 卡片未定格——终态文案不在场，三动作仍在（可重试）
    expect(screen.queryByText(/已停止/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /继续任务/ })).toBeDefined();
    expect(screen.getByRole('button', { name: /本会话无限制/ })).toBeDefined();
    expect(screen.getByRole('button', { name: /就此停止/ })).toBeDefined();
    // 重试成功后定格
    fireEvent.click(screen.getByRole('button', { name: /就此停止/ }));
    await waitFor(() => {
      expect(screen.getByText(/已停止/)).toBeDefined();
    });
    expect(stopAllMock).toHaveBeenCalledTimes(2);
    // 旧 error 已随重试清除：终态卡不在场（若实现保留 error 状态渲染，
    // 「已停止」与旧错误文案并存即误导）
    expect(screen.queryByText(/急停超时/)).not.toBeInTheDocument();
  });

  it('发送失败：错误可见且按钮可重试', async () => {
    sendMock.mockRejectedValueOnce(new Error('会话已失效'));
    card();
    fireEvent.click(screen.getByRole('button', { name: /继续任务/ }));
    await waitFor(() => {
      expect(screen.getByText(/会话已失效/)).toBeDefined();
    });
    // 卡片未定格——重试成功后定格
    sendMock.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole('button', { name: /继续任务/ }));
    await waitFor(() => {
      expect(screen.getByText(/已发送续作指令/)).toBeDefined();
    });
  });
});
