// electron/src/main/window-ipc.ts
//
// 窗口控制 IPC——renderer 的自绘 titlebar 控件调用。
// getWin 懒查（注册时窗口可能尚未创建），无窗口时静默降级。
import { ipcMain, BrowserWindow } from 'electron';
import { logger } from './logger';
import { WINDOW_RESOLVE_CLOSE_CHANNEL } from './window-close-protocol';
import { resolveWindowClose } from './close-behavior';

export function registerWindowIpc(getWin: () => BrowserWindow | null): void {
  ipcMain.on('window:minimize', () => getWin()?.minimize());
  ipcMain.on('window:toggle-maximize', () => {
    const win = getWin();
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on('window:close', () => getWin()?.close());
  ipcMain.handle('window:is-maximized', () => getWin()?.isMaximized() ?? false);
  // 系统托盘设计（spec 2026-12-29 §5.6）：渲染层把用户对关闭询问的回答传回；
  // 解析 / 号码核对 / 保存设置 / 执行动作都在 close-behavior 的 resolveWindowClose
  // （格式错误原样抛给渲染层；号码不匹配或窗口为空零副作用拒绝）。
  ipcMain.handle(WINDOW_RESOLVE_CLOSE_CHANNEL, (_evt, input: unknown) => resolveWindowClose(getWin(), input));
  logger.info('Window IPC 已注册');
}
