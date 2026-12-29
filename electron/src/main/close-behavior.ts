// electron/src/main/close-behavior.ts
//
// 关闭协调器（spec 2026-12-29-system-tray §5.6）：拦到主窗口 close 事件后按设置
// 决定缩回托盘 / 退出 / 弹询问，并处理渲染层回来的回答。纯逻辑层——electron 依赖经
// WindowPort 端口注入（装配任务传真窗口），退出放行由 markAppQuitting 置位后不可逆。
import { logger } from './logger';
import {
  WINDOW_CLOSE_REQUESTED_CHANNEL,
  parseCloseAnswer,
} from './window-close-protocol';
import { bringToFront, hideToTray } from './window-visibility';
import type { WindowPort } from './tray/tray-types';
import type { CloseBehavior } from './settings/crud';

/** 关闭决策：缩回托盘 / 直接退出 / 弹询问 */
export type CloseAction = 'hide' | 'quit' | 'prompt';

/** 关闭协调器的环境依赖（装配任务注入；测试用 vi.fn() 替身） */
export interface CloseBehaviorDeps {
  platform: NodeJS.Platform;
  isTrayAvailable(): boolean;
  getBehavior(): CloseBehavior;
  saveBehavior(b: CloseBehavior): void;
  quit(): void;
}

let installed: CloseBehaviorDeps | null = null;
/** 退出放行闩：markAppQuitting 置位后永远为真，放行一切关闭 */
let allowClose = false;
/** 当前待答复的询问号；null = 没有待答复项 */
let pendingRequestId: number | null = null;
/** 询问号单调递增，不复用 */
let seq = 0;

/** 收敛存储里的原始值：缺省 / null / 非法值一律回落 'ask'（读侧透传、不写回默认值） */
export function resolveCloseBehavior(value: unknown): CloseBehavior {
  if (value === 'ask' || value === 'tray' || value === 'quit') return value;
  return 'ask';
}

/**
 * 决策表（纯函数，spec §5.6）：darwin 恒缩回（macOS 无关闭到任务栏的语义）；
 * 托盘不可用时一律退出；其余按设置——tray → hide、quit → quit、ask → prompt。
 */
export function resolveCloseAction(input: {
  platform: NodeJS.Platform;
  behavior: CloseBehavior;
  trayAvailable: boolean;
}): CloseAction {
  if (input.platform === 'darwin') return 'hide';
  if (!input.trayAvailable) return 'quit';
  if (input.behavior === 'tray') return 'hide';
  if (input.behavior === 'quit') return 'quit';
  return 'prompt';
}

/**
 * 幂等安装（重装覆盖）：装配任务在主进程启动时调用一次；测试可反复重装。
 */
export function installCloseBehavior(deps: CloseBehaviorDeps): void {
  installed = deps;
}

/**
 * before-quit / query-session-end 时置位：之后 handleWindowClose 放行一切关闭
 * （置位不可逆——退出流程一旦开始就不应再被拦）。
 */
export function markAppQuitting(): void {
  allowClose = true;
}

/**
 * 主窗口 close 事件的处理器：退出中 / 未安装 → 放行（不 preventDefault）；
 * 否则拦下并按决策表执行——hide 缩回、quit 退出、prompt 唤到前台后向渲染层发询问。
 * 每次现取设置与托盘可用性（设置改了立刻生效）；已有待答复项时再来 close 照样发新号。
 */
export function handleWindowClose(win: WindowPort, ev: { preventDefault(): void }): void {
  if (allowClose) return;
  if (!installed) return;
  ev.preventDefault();
  const deps = installed;
  const action = resolveCloseAction({
    platform: deps.platform,
    behavior: resolveCloseBehavior(deps.getBehavior()),
    trayAvailable: deps.isTrayAvailable(),
  });
  if (action === 'hide') {
    hideToTray(win, deps.platform);
    return;
  }
  if (action === 'quit') {
    deps.quit();
    return;
  }
  // prompt：渲染层不在（窗口 / webContents 已毁 / 渲染进程崩溃）→ 降级缩回，不询问
  if (win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed()) {
    hideToTray(win, deps.platform);
    logger.warn('渲染层不可用，关闭询问降级为缩回托盘');
    return;
  }
  bringToFront(win, deps.platform);
  const requestId = ++seq;
  pendingRequestId = requestId;
  win.webContents.send(WINDOW_CLOSE_REQUESTED_CHANNEL, { requestId });
}

/**
 * 渲染层对关闭询问的回答（WINDOW_RESOLVE_CLOSE_CHANNEL 的处理器主体）：
 * 格式错误原样抛（IPC handler 传回渲染层）；号码不匹配或窗口为空 → 零副作用拒绝；
 * 匹配 → 清待答复项，勾了记住且不是取消就保存设置，再执行所选动作。
 */
export function resolveWindowClose(win: WindowPort | null, input: unknown): { ok: boolean } {
  const answer = parseCloseAnswer(input);
  if (!installed) return { ok: false };
  if (win === null || pendingRequestId === null || answer.requestId !== pendingRequestId) {
    return { ok: false };
  }
  pendingRequestId = null;
  const deps = installed;
  if (answer.remember && answer.action !== 'cancel') {
    deps.saveBehavior(answer.action);
  }
  if (answer.action === 'tray') {
    hideToTray(win, deps.platform);
  } else if (answer.action === 'quit') {
    deps.quit();
  }
  return { ok: true };
}

/** 测试后门：复位安装态 / 退出放行闩 / 待答复项与询问号（仅测试引用） */
export function __resetCloseBehaviorForTest(): void {
  installed = null;
  allowClose = false;
  pendingRequestId = null;
  seq = 0;
}
