// electron/src/main/tray/tray-types.ts
//
// 系统托盘的类型叶子（设计 2026-12-29 系统托盘 Task 3）：零依赖——不 import 任何
// Electron API 或主进程模块；后续的托盘控制器、信号汇总、关闭协调器都从这里取类型。

/** 托盘图标形态：常态 / 提醒（高亮） */
export type TrayImage = 'normal' | 'alert';

/** 产生提醒信号的来源 */
export type AttentionSource =
  | 'human-request'
  | 'run-status'
  | 'agent-op-confirm'
  | 'open-external'
  | 'browser-notice'
  | 'session-quiet';

/** 一次提醒信号携带的信息 */
export interface AttentionInfo {
  source: AttentionSource;
  sessionId: string | null;
}

/** 定时器端口：闪烁状态机经它注入调度器；测试用记录调用的手写替身替换 */
export interface AttentionScheduler {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/** 托盘图标端口：托盘控制器用 Electron Tray 实现它 */
export interface TrayPort {
  setToolTip(text: string): void;
  setImage(image: unknown): void;
  setContextMenu(menu: unknown): void;
  popUpContextMenu(menu: unknown): void;
  on(event: 'click' | 'right-click', fn: () => void): void;
  destroy(): void;
}

/** 主窗口端口：托盘控制器对主窗口的全部操作面 */
export interface WindowPort {
  isFocused(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  hide(): void;
  focus(): void;
  setSkipTaskbar(skip: boolean): void;
  isDestroyed(): boolean;
  webContents: {
    send(channel: string, ...args: unknown[]): void;
    isDestroyed(): boolean;
    isCrashed(): boolean;
  };
}
