// electron/src/main/tray/tray-controller.ts
//
// 托盘控制器（设计 2026-12-29 系统托盘 Task 7）：托盘的 Electron 适配层——创建
// 托盘、设图标 / 提示 / 菜单、左键点击唤窗口并确认已看、把六路通知转给闪烁
// 状态机。Tray / Menu / 窗口的真实 API 不在这里碰：全部经 TrayControllerDeps
// 注入端口（本模块不 import electron / logger），测试注入替身、装配任务接真实现。
//
// 销毁安全与失败安全（Task 3 评审越界观察 + Ruling R-16/R-17）：Electron 的 Tray
// 对已销毁对象调 setImage 等方法会抛，状态机在端口抛错时会留半态——destroy() 之后、
// 以及托盘创建失败（available=false）之后，notify / showWindow / 再次 destroy 一律
// no-op、不碰 tray。destroy 内部次序固定：先 attention.reset()（此刻 tray 还活着，
// setImage('normal') 安全）→ 焦点退订 → tray.destroy() → 置已销毁标记。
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
  // available 先于创建逻辑声明：三公开方法的早退谓词要消费它（Ruling R-17）
  let available = false;
  let destroyed = false;

  // 闪烁状态机先于托盘创建（纯逻辑、创建时零端口副作用）；setImage 经闭包打到
  // 当前的 tray 上。失败路径下三公开方法整体 no-op（R-17，见下），闭包里的 `?.`
  // 只是深度防御——不靠它承担「失败后不碰端口」的职责。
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

  // R-17：三公开方法共用同一早退谓词——托盘已销毁、或创建失败（available=false，
  // 失败路径下没有托盘，三件事都无事可做），一律 no-op。
  const notify = (info: AttentionInfo): void => {
    if (destroyed || !available) return;
    attention.notify(info, hasFocusedMainWindow());
  };

  const showWindow = (): void => {
    if (destroyed || !available) return;
    const win = deps.getMainWindow();
    if (win !== null && !win.isDestroyed()) {
      deps.bringToFront(win);
    }
    attention.ack();
  };

  const destroy = (): void => {
    if (destroyed || !available) return;
    try {
      // 次序固定（裁定 2）：此刻 tray 还活着，reset 的 setImage('normal') 安全
      attention.reset();
      if (unsubscribeFocus !== null) {
        unsubscribeFocus();
        unsubscribeFocus = null;
      }
      tray?.destroy();
    } finally {
      // 终态标记放 finally：退订或 tray.destroy 中途抛错也不留半态
      tray = null;
      destroyed = true;
    }
  };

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
        if (destroyed || !available || tray === null) return;
        tray.popUpContextMenu(menu);
      });
    }
    available = true;
    // 应用级焦点事件（只认主窗口）：窗口聚焦即确认已看、停止闪烁。
    // 订阅放在 try 内最后一步（B1 波及评审）：订阅抛错同样走下面的 catch
    // 清理——托盘已建成却无人退订、无人回收的半态不允许存在。
    unsubscribeFocus = deps.onMainWindowFocus(() => attention.ack());
  } catch (error) {
    available = false;
    // 创建失败（R-16 / R-17）：available=false 后 notify / showWindow / destroy
    // 整体 no-op——失败路径下没有托盘，三件事都无事可做。这里只清理半建成的
    // tray 与菜单引用：Electron 里留着托盘会是一个可见但无响应的图标；清理自身
    // 失败只吞掉，不让它顶替创建阶段的原始错误。
    try {
      tray?.destroy();
    } catch (cleanupError) {
      void cleanupError;
    }
    tray = null;
    menu = null;
    deps.logger.warn({
      event: 'tray_create_failed',
      message: error instanceof Error ? error.message : String(error),
    });
  }

  return { available, notify, showWindow, destroy };
}
