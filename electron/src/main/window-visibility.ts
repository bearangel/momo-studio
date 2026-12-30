// electron/src/main/window-visibility.ts
//
// 主窗口显隐的唯一实现（spec 2026-12-29-system-tray §5.6）：托盘缩回与唤到前台。
// 零依赖——只吃 WindowPort 的 Pick 面（类型 import，编译后无运行时依赖），不 import
// electron / logger；托盘控制器与关闭协调器都从这里走，不得再手写第二份显隐逻辑。

import type { WindowPort } from './tray/tray-types';

/** 缩回托盘：隐藏窗口；非 macOS 再从任务栏隐藏（macOS 无任务栏意义上的常驻项） */
export function hideToTray(
  win: Pick<WindowPort, 'hide' | 'setSkipTaskbar'>,
  platform: NodeJS.Platform,
): void {
  win.hide();
  if (platform !== 'darwin') {
    win.setSkipTaskbar(true);
  }
}

/** 唤到前台：最小化先还原，再显示、（非 macOS）恢复任务栏项并聚焦 */
export function bringToFront(
  win: Pick<WindowPort, 'isMinimized' | 'restore' | 'show' | 'setSkipTaskbar' | 'focus'>,
  platform: NodeJS.Platform,
): void {
  if (win.isMinimized()) {
    win.restore();
  }
  win.show();
  if (platform !== 'darwin') {
    win.setSkipTaskbar(false);
  }
  win.focus();
}
