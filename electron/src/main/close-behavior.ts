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

/**
 * 关闭协调器的环境依赖（装配任务注入；测试用 vi.fn() 替身）。
 * decisionPlatform（Ruling R-9）：仅验收用的「关闭决策平台」覆盖——macOS 上关闭
 * 恒隐藏、询问卡永不出现，没有它整套询问 / 缩回 / 退出决策流在交给 Windows
 * 负责人之前零真机验证。只作为 resolveCloseAction 的 platform 输入，缺省等于
 * platform；hideToTray / bringToFront 的平台分支仍用真实 platform（行为面不随
 * 验收覆盖漂移）。
 */
export interface CloseBehaviorDeps {
  platform: NodeJS.Platform;
  decisionPlatform?: NodeJS.Platform;
  isTrayAvailable(): boolean;
  getBehavior(): CloseBehavior;
  saveBehavior(b: CloseBehavior): void;
  quit(): void;
}

let installed: CloseBehaviorDeps | null = null;
/** 退出放行闩：markAppQuitting 置位后永远为真，放行一切关闭（生产路径不可逆，仅 __resetCloseBehaviorForTest 复位） */
let allowClose = false;
/**
 * 当前待答复的询问号；null = 没有待答复项。
 * 有待答复项期间走 hide / quit 分支时旧询问号**保留不清**——hide（如 darwin）缩回
 * 后窗口还在，被带回前台时用户仍能看到那张询问卡，他若亲自点「退出应用」，那是
 * 他当时的明确意图（Ruling R-15）；quit（托盘不可用）分支应用已退出，不存在
 * 「带回前台再看卡」。
 * 另：installCloseBehavior 重装只换 deps，不重置 allowClose / 待答复号 / seq（生产只装一次）。
 */
let pendingRequestId: number | null = null;
/** 询问号单调递增，不复用 */
let seq = 0;

/** 收敛存储里的原始值：缺省 / null / 非法值一律回落 'ask'（读侧透传、不写回默认值） */
export function resolveCloseBehavior(value: unknown): CloseBehavior {
  if (value === 'ask' || value === 'tray' || value === 'quit') return value;
  return 'ask';
}

/**
 * 决策平台解析（Ruling R-9）：环境变量 MOMO_CLOSE_DECISION_PLATFORM 显式给出
 * 'win32' | 'linux' | 'darwin' 之一时返回它，否则（缺省 / 非法值 / 大小写不符）
 * 回落 fallback。仅装配（index.ts boot）调用——决策平台在启动时定型一次。
 */
export function resolveCloseDecisionPlatform(
  value: string | undefined,
  fallback: NodeJS.Platform,
): NodeJS.Platform {
  if (value === 'win32' || value === 'linux' || value === 'darwin') return value;
  return fallback;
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
 * 重装只替换 deps，不重置 allowClose / 待答复号 / seq（生产只装一次）。
 */
export function installCloseBehavior(deps: CloseBehaviorDeps): void {
  installed = deps;
}

/**
 * before-quit / query-session-end 时置位：之后 handleWindowClose 放行一切关闭
 * （置位不可逆——退出流程一旦开始就不应再被拦；生产路径不可逆，仅
 * __resetCloseBehaviorForTest 复位）。
 */
export function markAppQuitting(): void {
  allowClose = true;
}

/**
 * 主窗口 close 事件的处理器：退出中 / 未安装 → 放行（不 preventDefault）；
 * 否则**先算决策、再拦下**（preventDefault）并按决策表执行——hide 缩回、quit 退出、
 * prompt 唤到前台后向渲染层发询问。非 darwin 每次现取设置与托盘可用性（设置改了
 * 立刻生效）；darwin 决策恒 hide、不读设置（B1）；已有待答复项时再来 close 照样发新号。
 */
export function handleWindowClose(win: WindowPort, ev: { preventDefault(): void }): void {
  if (allowClose) return;
  if (!installed) return;
  const deps = installed;
  // 先算决策再拦截：决策计算依赖读设置（getGlobalSettings 对坏 JSON 会抛），若先
  // preventDefault 再抛错，窗口会留在原地且无提示。抛错时记 warn 并按系统默认关闭
  // 处理（不 preventDefault）——与「未安装 → 放行」同口径（Ruling R-14）。
  let action: CloseAction;
  const decisionPlatform = deps.decisionPlatform ?? deps.platform;
  try {
    // darwin 决策恒 hide 且不读设置（B1）：getGlobalSettings 对坏 JSON 会抛——
    // 若 darwin 也走 getBehavior / isTrayAvailable，抛错会落进下面的 catch
    // 「按关闭处理」，把 mac 的窗口真关掉。决策仍经 resolveCloseAction 单点
    // （behavior='ask' + trayAvailable=true 时决策表第一行归 hide）。
    action = resolveCloseAction({
      platform: decisionPlatform,
      behavior: decisionPlatform === 'darwin' ? 'ask' : resolveCloseBehavior(deps.getBehavior()),
      trayAvailable: decisionPlatform === 'darwin' ? true : deps.isTrayAvailable(),
    });
  } catch (error) {
    logger.warn('关闭决策计算失败，按关闭处理', { error });
    return;
  }
  ev.preventDefault();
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
