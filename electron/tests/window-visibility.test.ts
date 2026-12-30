// electron/tests/window-visibility.test.ts
//
// 主窗口显隐唯一实现（spec 2026-12-29-system-tray §5.6）：hideToTray / bringToFront
// 的调用序列。纯逻辑——用记录方法调用序列的假窗口，无任何 mock。
import { describe, it, expect } from 'vitest';
import { hideToTray, bringToFront } from '../src/main/window-visibility';

/** 记录方法调用序列的假窗口（只实现两个函数消费的 Pick 面） */
function makeFakeWindow(opts: { minimized?: boolean } = {}) {
  const calls: string[] = [];
  return {
    calls,
    isMinimized: () => {
      calls.push('isMinimized');
      return opts.minimized ?? false;
    },
    restore: () => {
      calls.push('restore');
    },
    show: () => {
      calls.push('show');
    },
    hide: () => {
      calls.push('hide');
    },
    setSkipTaskbar: (skip: boolean) => {
      calls.push(`setSkipTaskbar(${skip})`);
    },
    focus: () => {
      calls.push('focus');
    },
  };
}

describe('window-visibility', () => {
  it('hideToTray：darwin 只 hide；win32 / linux 为 hide → setSkipTaskbar(true)', () => {
    const mac = makeFakeWindow();
    hideToTray(mac, 'darwin');
    expect(mac.calls).toEqual(['hide']);

    const win = makeFakeWindow();
    hideToTray(win, 'win32');
    expect(win.calls).toEqual(['hide', 'setSkipTaskbar(true)']);

    const linux = makeFakeWindow();
    hideToTray(linux, 'linux');
    expect(linux.calls).toEqual(['hide', 'setSkipTaskbar(true)']);
  });

  it('bringToFront：最小化窗口 restore → show → setSkipTaskbar(false) → focus；darwin 不碰任务栏', () => {
    // win32 最小化：restore 在 show 之前
    const minimizedWin = makeFakeWindow({ minimized: true });
    bringToFront(minimizedWin, 'win32');
    expect(minimizedWin.calls).toEqual([
      'isMinimized',
      'restore',
      'show',
      'setSkipTaskbar(false)',
      'focus',
    ]);

    // win32 未最小化：不 restore
    const visibleWin = makeFakeWindow({ minimized: false });
    bringToFront(visibleWin, 'win32');
    expect(visibleWin.calls).toEqual(['isMinimized', 'show', 'setSkipTaskbar(false)', 'focus']);

    // darwin：不碰任务栏（无 setSkipTaskbar 调用）
    const macMinimized = makeFakeWindow({ minimized: true });
    bringToFront(macMinimized, 'darwin');
    expect(macMinimized.calls).toEqual(['isMinimized', 'restore', 'show', 'focus']);
  });
});
