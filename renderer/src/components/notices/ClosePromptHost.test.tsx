// renderer/src/components/notices/ClosePromptHost.test.tsx
//
// 根层宿主测试（spec 2026-12-29 §5.7 / 附录 B.1）：
//   - 不经 App 单独渲染宿主：onCloseRequested 推送 → 卡出现（任何界面状态都能应答）
//   - 宿主定位层 testid 唯一为 close-prompt-host——不得复制 CenterPromptLayer 的
//     center-prompt-layer / center-prompt-anchor（App.test.tsx 用 getByTestId 取唯一元素）
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { ClosePromptHost } from './ClosePromptHost';
import { useClosePromptStore } from '../../stores/close-prompt.store';
import { ipc } from '../../ipc/client';

let closeRequestedCb: ((e: { requestId: number }) => void) | null = null;
/** onCloseRequested 替身返回的退订函数——锁定宿主卸载时真的退订（Minor 4） */
const unsubSpy = vi.fn();

vi.mock('../../ipc/client', () => ({
  ipc: {
    window: {
      onCloseRequested: vi.fn((cb: (e: { requestId: number }) => void) => {
        closeRequestedCb = cb;
        return unsubSpy;
      }),
      resolveClose: vi.fn(async () => ({ ok: true })),
    },
  },
}));

beforeEach(() => {
  useClosePromptStore.setState({ requestId: null, remember: false });
  vi.clearAllMocks();
  closeRequestedCb = null;
});

describe('ClosePromptHost（spec 2026-12-29 §5.7）', () => {
  it('单独渲染宿主（不经 App）：onCloseRequested 回调触发后卡出现', () => {
    render(<ClosePromptHost />);
    expect(ipc.window.onCloseRequested).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('close-prompt-card')).not.toBeInTheDocument();
    act(() => {
      closeRequestedCb!({ requestId: 42 });
    });
    expect(screen.getByTestId('close-prompt-card')).toBeInTheDocument();
    expect(screen.getByRole('alertdialog', { name: '关闭 Momo Studio' })).toBeInTheDocument();
  });

  it('宿主的定位层 data-testid="close-prompt-host"，页面中不存在 center-prompt-layer', () => {
    render(<ClosePromptHost />);
    expect(screen.getByTestId('close-prompt-host')).toBeInTheDocument();
    expect(screen.queryByTestId('center-prompt-layer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('center-prompt-anchor')).not.toBeInTheDocument();
  });

  it('卸载后退订：unmount() 后 onCloseRequested 返回的退订函数被调一次', () => {
    const { unmount } = render(<ClosePromptHost />);
    expect(unsubSpy).not.toHaveBeenCalled();
    unmount();
    expect(unsubSpy).toHaveBeenCalledTimes(1);
  });
});
