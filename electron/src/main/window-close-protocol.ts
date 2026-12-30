// electron/src/main/window-close-protocol.ts
//
// 关闭询问的线协议叶子（spec 2026-12-29-system-tray §5.6）：通道名常量 + 渲染层回答
// 的解析。零依赖——不 import 任何模块；主进程的关闭协调器、IPC handler 与
// （Task 10 的）preload 类型镜像都从这里取，不另写第二份通道名。

/** 主进程 → 渲染层：主窗口被点关闭、进入询问 */
export const WINDOW_CLOSE_REQUESTED_CHANNEL = 'window:closeRequested';
/** 渲染层 → 主进程：用户对关闭询问的回答 */
export const WINDOW_RESOLVE_CLOSE_CHANNEL = 'window:resolveClose';

/** 用户对关闭询问的三种回答：缩回托盘 / 退出 / 取消 */
export type CloseAnswerAction = 'tray' | 'quit' | 'cancel';

/** 渲染层对一次关闭询问的回答载荷 */
export interface CloseAnswer {
  requestId: number;
  action: CloseAnswerAction;
  remember: boolean;
}

/**
 * 解析渲染层对关闭询问的回答；非法输入按「非对象 → action → requestId → remember」
 * 的顺序逐字段抛中文错误——IPC handler 不吞错，原样传回渲染层。
 */
export function parseCloseAnswer(input: unknown): CloseAnswer {
  if (typeof input !== 'object' || input === null) {
    throw new Error('关闭询问的回答格式不正确');
  }
  const rec = input as Record<string, unknown>;
  if (rec.action !== 'tray' && rec.action !== 'quit' && rec.action !== 'cancel') {
    throw new Error('action 只支持 tray / quit / cancel');
  }
  if (typeof rec.requestId !== 'number' || !Number.isFinite(rec.requestId)) {
    throw new Error('requestId 非法');
  }
  if (typeof rec.remember !== 'boolean') {
    throw new Error('remember 非法');
  }
  return { requestId: rec.requestId, action: rec.action, remember: rec.remember };
}
