// electron/src/main/tray/tray-electron.ts
//
// 系统托盘的 Electron 装配层（spec 2026-12-29-system-tray Task 11）：把 Tray /
// Menu / nativeImage / app 的真实 API 适配成托盘控制器的端口。本文件是全仓唯一
// new Tray / buildFromTemplate 的地方，也是全仓唯一调 app.focus 的地方
//（bringToFrontActivated 的 darwin 激活，R-22）；托盘控制器（tray-controller.ts）不碰
// Electron，测试经 electron-access 的 __setElectronApisForTest 注入假件
//（先例 tray-icons.ts / agent-op-confirm.ts）。
//
// 失败安全（brief 契约）：创建过程整体 try/catch——loadTrayImages 抛（缺图标）或
// new Tray 抛（托盘不可用，控制器内部已捕获并经适配 logger 记 warn）→ 返回 null。
// 对外统一以「没有托盘」（null）表达不可用，调用方零可用性判断。
import type { BrowserWindow, NativeImage } from 'electron';
import { loadElectronApis } from '../electron-access';
import { logger } from '../logger';
import { bringToFront } from '../window-visibility';
import { createTrayController } from './tray-controller';
import type { TrayController, TrayControllerDeps } from './tray-controller';
import type { WindowPort } from './tray-types';
import { loadTrayImages, resolveTrayIconDir } from './tray-icons';

/** 系统托盘装配依赖：主窗口解析与退出（由 main/index.ts 注入） */
export interface SystemTrayDeps {
  getMainWindow(): BrowserWindow | null;
  quit(): void;
}

/**
 * 把窗口带到前台；darwin 上再显式激活应用——托盘点击 / second-instance /
 * activate 都不自动激活，BrowserWindow.show()/focus() 只管窗口不管应用
 * （设计 §5.6；验收缺陷 D1：托盘左键恢复后窗口可见但应用不在前台）。
 * 三条「带回前台」路径统一走这里；electron API 未就绪时降级为只带回窗口。
 * 参数取 tray-types 的端口面（与 window-visibility 同口径）。
 */
export function bringToFrontActivated(win: WindowPort): void {
  bringToFront(win, process.platform);
  if (process.platform !== 'darwin') return;
  loadElectronApis().app?.focus({ steal: true });
}

/**
 * 创建系统托盘；不可用（electron API 未就绪 / 缺图标 / new Tray 抛错）返回 null。
 * 返回的控制器 available 恒为 true（false 已收敛为 null）。
 */
export function createSystemTray(deps: SystemTrayDeps): TrayController | null {
  try {
    const { app, Tray, Menu } = loadElectronApis();
    if (!app || !Tray || !Menu) {
      logger.warn('electron API 未就绪，系统托盘不可用');
      return null;
    }
    const images = loadTrayImages(
      process.platform,
      resolveTrayIconDir(app.isPackaged, process.resourcesPath),
    );
    const controllerDeps: TrayControllerDeps = {
      platform: process.platform,
      createTray: (image: NativeImage) => new Tray(image),
      images,
      buildMenu: (onQuit) =>
        Menu.buildFromTemplate([
          process.platform === 'darwin'
            ? { role: 'quit' as const }
            : { label: '退出 Momo Studio', click: () => onQuit() },
        ]),
      getMainWindow: () => {
        const w = deps.getMainWindow();
        return w && !w.isDestroyed() ? w : null;
      },
      onMainWindowFocus: (fn) => {
        // 应用级焦点事件：主窗口聚焦即确认已看（窗口比对在闭包里做——
        // browser-window-focus 对每个窗口都发，控制器只认主窗口）
        const handler = (_e: unknown, w: BrowserWindow) => {
          if (w === deps.getMainWindow()) fn();
        };
        app.on('browser-window-focus', handler);
        return () => {
          app.off('browser-window-focus', handler);
        };
      },
      // Ruling R-2：控制器的 bringToFront 是单参端口——闭包里走 darwin 显式激活
      // 的统一实现（R-22，验收缺陷 D1）
      bringToFront: (win) => bringToFrontActivated(win),
      quit: () => deps.quit(),
      // 真实定时器；必须 unref（仓库纪律：定时器不得单独保活进程）
      scheduler: {
        setInterval: (fn, ms) => {
          const t = setInterval(fn, ms);
          t.unref?.();
          return t;
        },
        clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
      },
      // 仓库 logger 是 (message, meta) 形态；控制器传单对象（如
      // { event: 'tray_create_failed', message }）——event 作消息头、原对象作 meta
      logger: {
        info: (obj) => logger.info(typeof obj.event === 'string' ? obj.event : 'tray', obj),
        warn: (obj) => logger.warn(typeof obj.event === 'string' ? obj.event : 'tray', obj),
      },
    };
    const controller = createTrayController(controllerDeps);
    if (!controller.available) {
      // new Tray 抛错等创建失败：控制器内部已记 warn（tray_create_failed）——
      // 这里收敛成 null，与「缺图标」同口径对外表达
      return null;
    }
    return controller;
  } catch (error) {
    logger.warn('系统托盘创建失败（本次会话没有托盘）', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
