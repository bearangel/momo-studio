// electron/src/main/tray/tray-controller.ts
//
// 托盘控制器（设计 2026-12-29 系统托盘 Task 7）：托盘的 Electron 适配层——创建
// 托盘、设图标 / 提示 / 菜单、左键点击唤窗口并确认已看、把六路通知转给闪烁
// 状态机。Tray / Menu / 窗口的真实 API 不在这里碰：全部经 TrayControllerDeps
// 注入端口（本模块不 import electron / logger），测试注入替身、装配任务接真实现。
//
// 销毁安全（Task 3 评审越界观察）：Electron 的 Tray 对已销毁对象调 setImage 等方法
// 会抛，状态机在端口抛错时会留半态——destroy() 之后 notify / showWindow / 再次
// destroy 一律 no-op、不碰 tray。destroy 内部次序固定：先 attention.reset()（此刻
// tray 还活着，setImage('normal') 安全）→ 焦点退订 → tray.destroy() → 置已销毁标记。
import { createTrayAttention } from './tray-attention';
import type { TrayAttention } from './tray-attention';
import type {
  AttentionInfo,
  AttentionScheduler,
  TrayImage,
  TrayPort,
  WindowPort,
} from './tray-types';

export interface TrayControllerDeps {
  platform: NodeJS.Platform;
  createTray(image: unknown): TrayPort; // 不支持时可抛
  images: Record<TrayImage, unknown>;
  buildMenu(onQuit: () => void): unknown;
  getMainWindow(): WindowPort | null;
  onMainWindowFocus(fn: () => void): () => void; // 应用级焦点事件，只认主窗口
  bringToFront(win: WindowPort): void;
  quit(): void;
  scheduler: AttentionScheduler;
  logger: { info(obj: Record<string, unknown>): void; warn(obj: Record<string, unknown>): void };
}

export interface TrayController {
  readonly available: boolean;
  notify(info: AttentionInfo): void;
  showWindow(): void;
  destroy(): void;
}

export function createTrayController(deps: TrayControllerDeps): TrayController {
  let tray: TrayPort | null = null;
  let menu: unknown = null;
  let unsubscribeFocus: (() => void) | null = null;
  let destroyed = false;

  // 闪烁状态机先于托盘创建（纯逻辑、创建时零端口副作用）；setImage 经闭包打到
  // 当前的 tray 上——托盘创建失败时 tray 为 null，`?.` 让端口调用安全落空。
  const attention: TrayAttention = createTrayAttention({
    setImage(state: TrayImage): void {
      tray?.setImage(deps.images[state]);
    },
    scheduler: deps.scheduler,
  });

  /** 「窗口有焦点」= 主窗口存在、未销毁且 isFocused()；无窗口 / 已销毁一律按无焦点（裁定 3） */
  const hasFocusedMainWindow = (): boolean => {
    const win = deps.getMainWindow();
    return win !== null && !win.isDestroyed() && win.isFocused();
  };

  const notify = (info: AttentionInfo): void => {
    if (destroyed) return;
    attention.notify(info, hasFocusedMainWindow());
  };

  const showWindow = (): void => {
    if (destroyed) return;
    const win = deps.getMainWindow();
    if (win !== null && !win.isDestroyed()) {
      deps.bringToFront(win);
    }
    attention.ack();
  };

  const destroy = (): void => {
    if (destroyed) return;
    // 次序固定（裁定 2）：此刻 tray 还活着，reset 的 setImage('normal') 安全
    attention.reset();
    if (unsubscribeFocus !== null) {
      unsubscribeFocus();
      unsubscribeFocus = null;
    }
    tray?.destroy();
    tray = null;
    destroyed = true;
  };

  let available = false;
  try {
    tray = deps.createTray(deps.images.normal);
    tray.setToolTip('Momo Studio');
    tray.setImage(deps.images.normal);
    menu = deps.buildMenu(() => deps.quit());
    if (deps.platform !== 'darwin') {
      tray.setContextMenu(menu);
    }
    tray.on('click', () => showWindow());
    if (deps.platform === 'darwin') {
      // darwin 不常驻菜单：右键时才弹出（弹出动作也守销毁标记）
      tray.on('right-click', () => {
        if (destroyed || tray === null) return;
        tray.popUpContextMenu(menu);
      });
    }
    available = true;
  } catch (error) {
    available = false;
    // 创建失败：丢弃半建成的 tray 与菜单，后续 notify / showWindow / destroy 不抛
    tray = null;
    menu = null;
    deps.logger.warn({
      event: 'tray_create_failed',
      message: error instanceof Error ? error.message : String(error),
    });
  }

  if (available) {
    // 应用级焦点事件（只认主窗口）：窗口聚焦即确认已看、停止闪烁
    unsubscribeFocus = deps.onMainWindowFocus(() => attention.ack());
  }

  return { available, notify, showWindow, destroy };
}
