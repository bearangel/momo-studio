// renderer/src/components/OpenExternalRequestCard.test.tsx
//
// 「申请打开外部应用」卡片测试（2026-12-24 设计 §5.5 / 附录 C 预览定值）：
//   - 渲染队首：标题、来源行、想打开、理由、范围说明、请求短码逐字正确；标题行 ExternalLink 16px、
//     来源行 MessageSquare 13px（附录 C 第 3 条）
//   - 没有理由时不渲染理由行；会话标题 null 时来源行只显示 agent 名
//   - 三按钮映射与顺序（拒绝 · 本会话允许 · 永久允许），都不带图标（附录 C 第 10 条）
//   - canSession=false → 本会话允许禁用 + 按钮下方常驻一行小字（附录 C 第 11 条，不是悬停提示）
//   - 队列脚注「后面还有 N 项申请」
//   - 遮罩类名 OVERLAY_CLASS；挂载后焦点在卡内；无申请时什么都不渲染
//   - 长路径 / 长标题折行类名契约（break-words + min-w-0；附录 C 第 7 条）
//   - TTL 到点每秒清扫
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { OpenExternalRequestCard } from './OpenExternalRequestCard';
import { OVERLAY_CLASS } from './ui/Dialog';
import { useOpenExternalStore } from '../stores/open-external.store';
import { ipc } from '../ipc/client';
import type { OpenExternalCardPayload } from '../ipc/types';

vi.mock('../ipc/client', () => ({
  ipc: { sandbox: { replyOpenExternal: vi.fn(async () => ({ skipped: false })) } },
}));

const replyMock = vi.mocked(ipc.sandbox.replyOpenExternal);

function payload(overrides?: Partial<OpenExternalCardPayload>): OpenExternalCardPayload {
  return {
    requestId: 'a1b2c3d4-1111-2222-3333',
    agentName: '通用助手',
    sessionTitle: '重构登录页的表单校验',
    target: '用 VS Code 打开 /Users/me/proj',
    reason: '你让我在 VS Code 里看这个项目的改动',
    canSession: true,
    expiresAt: Date.now() + 10 * 60_000,
    ...overrides,
  };
}

function push(p: OpenExternalCardPayload): void {
  act(() => {
    useOpenExternalStore.getState().receive(p);
  });
}

beforeEach(() => {
  useOpenExternalStore.getState().__resetForTest();
  replyMock.mockReset();
  replyMock.mockResolvedValue({ skipped: false });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('OpenExternalRequestCard 渲染（预览定值）', () => {
  it('渲染队首：标题、来源行、想打开、理由、范围说明、请求短码逐字正确', () => {
    render(<OpenExternalRequestCard />);
    push(payload());
    expect(screen.getByRole('alertdialog', { name: '申请打开外部应用' })).toBeInTheDocument();
    expect(screen.getByText('申请打开外部应用')).toBeInTheDocument();
    expect(screen.getByText('需确认')).toBeInTheDocument();
    expect(screen.getByText('通用助手 · 重构登录页的表单校验')).toBeInTheDocument();
    expect(screen.getByText('想打开')).toBeInTheDocument();
    expect(screen.getByText('用 VS Code 打开 /Users/me/proj')).toBeInTheDocument();
    expect(screen.getByText('理由')).toBeInTheDocument();
    expect(screen.getByText('你让我在 VS Code 里看这个项目的改动')).toBeInTheDocument();
    expect(
      screen.getByText(
        '允许后，agent 的命令可以让系统打开应用、文件和网址——这相当于允许它在沙箱外运行程序。',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('请求 #a1b2c3d4 · 10 分钟内未处置将自动拒绝')).toBeInTheDocument();

    // 图标定值（附录 C 第 3 条）：标题行 ExternalLink 16px、来源行 MessageSquare 13px
    const card = screen.getByTestId('open-external-request-card');
    const titleIcon = card.querySelector('svg.lucide-external-link');
    expect(titleIcon).not.toBeNull();
    expect(titleIcon).toHaveAttribute('width', '16');
    expect(titleIcon).toHaveClass('text-accent-600');
    const sourceIcon = card.querySelector('svg.lucide-message-square');
    expect(sourceIcon).not.toBeNull();
    expect(sourceIcon).toHaveAttribute('width', '13');
    expect(card.querySelector('svg.lucide-shield-check')).not.toBeNull();
    expect(card.querySelector('svg.lucide-triangle-alert')).not.toBeNull();
  });

  it('没有理由时不渲染理由行', () => {
    render(<OpenExternalRequestCard />);
    push(payload({ reason: undefined }));
    expect(screen.getByText('想打开')).toBeInTheDocument();
    expect(screen.queryByText('理由')).not.toBeInTheDocument();
  });

  it('会话标题为 null → 来源行只显示 agent 名（不留分隔点）', () => {
    render(<OpenExternalRequestCard />);
    push(payload({ agentName: '通用助手', sessionTitle: null }));
    expect(screen.getByText('通用助手')).toBeInTheDocument();
    expect(screen.queryByText(/通用助手 ·/)).not.toBeInTheDocument();
  });
});

describe('OpenExternalRequestCard 三按钮', () => {
  it("三个按钮：拒绝 → reply('deny')，本会话允许 → reply('session')，永久允许 → reply('always')", async () => {
    render(<OpenExternalRequestCard />);
    push(payload({ requestId: 'req-deny' }));
    // 顺序：拒绝 · 本会话允许 · 永久允许；三个按钮都不带图标（附录 C 第 1 / 10 条）
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['拒绝', '本会话允许', '永久允许']);
    for (const b of buttons) expect(b.querySelector('svg')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    await waitFor(() => expect(replyMock).toHaveBeenCalledWith('req-deny', 'deny'));
    await waitFor(() =>
      expect(screen.queryByTestId('open-external-request-card')).not.toBeInTheDocument(),
    );

    push(payload({ requestId: 'req-session' }));
    fireEvent.click(screen.getByRole('button', { name: '本会话允许' }));
    await waitFor(() => expect(replyMock).toHaveBeenCalledWith('req-session', 'session'));
    await waitFor(() =>
      expect(screen.queryByTestId('open-external-request-card')).not.toBeInTheDocument(),
    );

    push(payload({ requestId: 'req-always' }));
    fireEvent.click(screen.getByRole('button', { name: '永久允许' }));
    await waitFor(() => expect(replyMock).toHaveBeenCalledWith('req-always', 'always'));
  });

  it('canSession=false → 本会话允许禁用，按钮下方常驻一行说明「无法确定这条命令属于哪个会话」', () => {
    render(<OpenExternalRequestCard />);
    push(payload({ requestId: 'req-nosession', canSession: false }));
    const sessionBtn = screen.getByRole('button', { name: '本会话允许' });
    expect(sessionBtn).toBeDisabled();
    // 常驻小字：不是悬停提示 / 气泡
    const note = screen.getByText('无法确定这条命令属于哪个会话');
    expect(note).toBeInTheDocument();
    expect(note).not.toHaveAttribute('role', 'tooltip');
    expect(sessionBtn).not.toHaveAttribute('title');
    expect(sessionBtn).not.toContainElement(note);
    // 另外两个按钮仍可用
    expect(screen.getByRole('button', { name: '拒绝' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '永久允许' })).toBeEnabled();
    // 禁用按钮点击不触发回执
    fireEvent.click(sessionBtn);
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('canSession=true 时不渲染那行说明', () => {
    render(<OpenExternalRequestCard />);
    push(payload({ canSession: true }));
    expect(screen.getByRole('button', { name: '本会话允许' })).toBeEnabled();
    expect(screen.queryByText('无法确定这条命令属于哪个会话')).not.toBeInTheDocument();
  });
});

describe('OpenExternalRequestCard 队列与提示', () => {
  it('队列里还有别的申请 → 脚注出现「后面还有 N 项申请」；没有则不出现', async () => {
    render(<OpenExternalRequestCard />);
    push(payload({ requestId: 'aaaa1111-1', target: '打开第一项' }));
    expect(screen.queryByText(/后面还有/)).not.toBeInTheDocument();

    push(payload({ requestId: 'bbbb2222-2', target: '打开第二项' }));
    push(payload({ requestId: 'cccc3333-3', target: '打开第三项' }));
    // 一次只显示最早的一张
    expect(screen.getByText('打开第一项')).toBeInTheDocument();
    expect(screen.queryByText('打开第二项')).not.toBeInTheDocument();
    expect(screen.getByText('后面还有 2 项申请')).toBeInTheDocument();

    // 答完第一张 → 显示第二张、剩 1 项
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    await waitFor(() =>
      expect(screen.getByText('请求 #bbbb2222 · 10 分钟内未处置将自动拒绝')).toBeInTheDocument(),
    );
    expect(screen.getByText('打开第二项')).toBeInTheDocument();
    expect(screen.getByText('后面还有 1 项申请')).toBeInTheDocument();
  });

  it('遮罩类名是 OVERLAY_CLASS；挂载后焦点在卡内；无申请时什么都不渲染', () => {
    render(<OpenExternalRequestCard />);
    expect(screen.queryByTestId('open-external-request-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('open-external-card-overlay')).not.toBeInTheDocument();

    push(payload());
    expect(screen.getByTestId('open-external-card-overlay').className).toBe(OVERLAY_CLASS);
    // 关系锁底线：常量仍是全屏遮罩形态
    expect(OVERLAY_CLASS).toContain('fixed');
    expect(OVERLAY_CLASS).toContain('inset-0');

    const card = screen.getByTestId('open-external-request-card');
    expect(card).toHaveAttribute('role', 'alertdialog');
    expect(card).toHaveAttribute('aria-modal', 'true');
    expect(card).toHaveFocus();
    // 定值清单 A-02：卡宽 440 / 视口钳制 / 整卡内滚 / 圆角 8 / 内边距 16 / 阴影
    for (const cls of [
      'pointer-events-auto',
      'absolute',
      'left-0',
      'top-0',
      'z-50',
      'w-[440px]',
      'max-w-[calc(100vw-2rem)]',
      'max-h-[calc(100vh-2rem)]',
      'overflow-y-auto',
      '-translate-x-1/2',
      '-translate-y-1/2',
      'rounded-lg',
      'border',
      'border-subtle',
      'bg-canvas',
      'p-4',
      'shadow-2xl',
      'outline-none',
    ]) {
      expect(card).toHaveClass(cls);
    }
    // 点击遮罩 / Esc 均不消散——裁决必须显式
    fireEvent.click(screen.getByTestId('open-external-card-overlay'));
    expect(screen.getByTestId('open-external-request-card')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('open-external-request-card')).toBeInTheDocument();
  });

  it('长路径与长标题不撑破卡片（类名契约：break-words 与 min-w-0 同时在）', () => {
    const longTarget =
      '用 VS Code 打开 /Users/someone-with-a-long-name/dev/projects/very-long-directory-name/another-long-one/and-more/src/components/LoginPage.tsx';
    const longTitle =
      '重构登录页的表单校验并统一各页面里的报错文案口径同时补上单元测试与端到端回归用例';
    render(<OpenExternalRequestCard />);
    push(payload({ target: longTarget, sessionTitle: longTitle }));
    const target = screen.getByText(longTarget);
    expect(target).toHaveClass('min-w-0');
    expect(target).toHaveClass('break-words');
    const source = screen.getByText(`通用助手 · ${longTitle}`);
    expect(source).toHaveClass('min-w-0');
    expect(source).toHaveClass('break-all');
  });

  it('TTL：expiresAt 到点每秒清扫，卡消散', () => {
    vi.useFakeTimers();
    render(<OpenExternalRequestCard />);
    push(payload({ expiresAt: Date.now() + 1500 }));
    expect(screen.getByTestId('open-external-request-card')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.queryByTestId('open-external-request-card')).not.toBeInTheDocument();
  });
});
