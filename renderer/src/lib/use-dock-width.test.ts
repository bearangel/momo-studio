// renderer/src/lib/use-dock-width.test.ts
//
// 右侧 Dock 宽度域契约（UX rev2 ②）：缺省 350 / 下限 280 / 上限 80% 视口
// （动态，窗口 resize re-clamp）/ 拖拽 + 键盘（←/→ ±16，Home/End 到界）/
// 持久化复用 browser:updateSettings.sidebarWidth / 晚到落库值不覆盖已触摸
// 宽度（BrowserSidebar 同款竞速守卫）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useDockWidth, DOCK_WIDTH_DEFAULT, DOCK_WIDTH_MIN } from './use-dock-width';

const getSettings = vi.fn();
const updateSettings = vi.fn();

vi.mock('../ipc/client', () => ({
  ipc: {
    browser: {
      getSettings: (...args: unknown[]) => getSettings(...(args as [])),
      updateSettings: (...args: unknown[]) => updateSettings(...(args as [])),
    },
  },
}));

function setViewport(px: number): void {
  Object.defineProperty(window, 'innerWidth', { value: px, configurable: true });
}

function fireDocMouseEvent(type: string, x: number): void {
  document.dispatchEvent(new MouseEvent(type, { clientX: x, bubbles: true }));
}

beforeEach(() => {
  vi.clearAllMocks();
  getSettings.mockResolvedValue({ sidebarWidth: DOCK_WIDTH_DEFAULT });
  updateSettings.mockResolvedValue(undefined);
  setViewport(1280);
});

afterEach(() => {
  act(() => {
    window.dispatchEvent(new Event('resize'));
  });
});

describe('useDockWidth 宽度域', () => {
  it('默认宽 350（未落库时）', async () => {
    const { result } = renderHook(() => useDockWidth('ws-1'));
    expect(result.current.width).toBe(DOCK_WIDTH_DEFAULT);
    await act(async () => {});
  });

  it('落库宽度越 80% 视口上限 → 钳制（1280 视口 → 1024）', async () => {
    getSettings.mockResolvedValue({ sidebarWidth: 2000 });
    const { result } = renderHook(() => useDockWidth('ws-1'));
    await act(async () => {});
    expect(result.current.width).toBe(1024);
  });

  it('落库宽度低于下限 → 钳回 280', async () => {
    getSettings.mockResolvedValue({ sidebarWidth: 100 });
    const { result } = renderHook(() => useDockWidth('ws-1'));
    await act(async () => {});
    expect(result.current.width).toBe(DOCK_WIDTH_MIN);
  });

  it('拖拽调宽：mousemove 跟随 + mouseup 提交持久化', async () => {
    const { result } = renderHook(() => useDockWidth('ws-1'));
    await act(async () => {});
    act(() => {
      result.current.handleDragStart(new MouseEvent('mousedown', { clientX: 600 }));
    });
    act(() => {
      fireDocMouseEvent('mousemove', 400);
    });
    expect(result.current.width).toBe(550); // 350 + (600-400)
    act(() => {
      fireDocMouseEvent('mouseup', 400);
    });
    expect(updateSettings).toHaveBeenCalledWith('ws-1', { sidebarWidth: 550 });
  });

  it('拖拽钳制：不越过 80% 视口上限', async () => {
    const { result } = renderHook(() => useDockWidth('ws-1'));
    await act(async () => {});
    act(() => {
      result.current.handleDragStart(new MouseEvent('mousedown', { clientX: 600 }));
    });
    act(() => {
      fireDocMouseEvent('mousemove', -5000);
    });
    expect(result.current.width).toBe(1024);
    act(() => {
      fireDocMouseEvent('mouseup', -5000);
    });
    expect(updateSettings).toHaveBeenCalledWith('ws-1', { sidebarWidth: 1024 });
  });

  it('键盘：ArrowLeft +16 / ArrowRight -16 / Home 下限 / End 上限', async () => {
    const { result } = renderHook(() => useDockWidth('ws-1'));
    await act(async () => {});
    act(() => {
      result.current.handleKeyDown(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    });
    expect(result.current.width).toBe(366);
    act(() => {
      result.current.handleKeyDown(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    });
    expect(result.current.width).toBe(350);
    act(() => {
      result.current.handleKeyDown(new KeyboardEvent('keydown', { key: 'Home' }));
    });
    expect(result.current.width).toBe(DOCK_WIDTH_MIN);
    act(() => {
      result.current.handleKeyDown(new KeyboardEvent('keydown', { key: 'End' }));
    });
    expect(result.current.width).toBe(1024);
    expect(updateSettings).toHaveBeenCalledWith('ws-1', { sidebarWidth: 1024 });
  });

  it('窗口 resize → 超上限宽度 re-clamp', async () => {
    getSettings.mockResolvedValue({ sidebarWidth: 1000 });
    const { result } = renderHook(() => useDockWidth('ws-1'));
    await act(async () => {});
    expect(result.current.width).toBe(1000);
    act(() => {
      setViewport(1000); // 80% = 800
      window.dispatchEvent(new Event('resize'));
    });
    expect(result.current.width).toBe(800);
  });

  it('竞速守卫：用户已拖拽后晚到的落库值不覆盖', async () => {
    let resolveSettings: (v: { sidebarWidth: number }) => void = () => {};
    getSettings.mockReturnValue(
      new Promise<{ sidebarWidth: number }>((res) => {
        resolveSettings = res;
      }),
    );
    const { result } = renderHook(() => useDockWidth('ws-1'));
    // 用户先拖拽（widthUserTouched 置位）
    act(() => {
      result.current.handleDragStart(new MouseEvent('mousedown', { clientX: 600 }));
    });
    act(() => {
      fireDocMouseEvent('mousemove', 500);
      fireDocMouseEvent('mouseup', 500);
    });
    expect(result.current.width).toBe(450);
    // 晚到的落库读取 resolve —— 不得覆盖
    await act(async () => {
      resolveSettings({ sidebarWidth: 700 });
    });
    expect(result.current.width).toBe(450);
  });

  it('拖拽方向：手柄在左缘，鼠标左移 = 增宽', async () => {
    const { result } = renderHook(() => useDockWidth('ws-1'));
    await act(async () => {});
    act(() => {
      result.current.handleDragStart(new MouseEvent('mousedown', { clientX: 300 }));
    });
    act(() => {
      fireDocMouseEvent('mousemove', 100);
    });
    expect(result.current.width).toBe(550);
    act(() => {
      fireDocMouseEvent('mouseup', 100);
    });
  });
});
