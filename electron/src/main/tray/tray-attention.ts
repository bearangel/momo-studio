// electron/src/main/tray/tray-attention.ts
//
// 托盘图标闪烁状态机（设计 2026-12-29 系统托盘 Task 3）：纯逻辑，不 import Electron。
// - notify(info, windowFocused)：窗口有焦点时直接返回（不打扰）；无焦点时立即高亮并
//   每 BLINK_INTERVAL_MS 在常态 / 高亮间交替；闪烁中再 notify 不新建定时器
// - ack / reset：清定时器、回常态；未闪烁时零副作用（不调 clearInterval / setImage）
// 状态只有 unseen / blinking / phase 三个量；定时器经 AttentionScheduler 端口注入。
import type { AttentionInfo, AttentionScheduler, TrayImage } from './tray-types';

/** 闪烁交替间隔（毫秒） */
export const BLINK_INTERVAL_MS = 600;

/** 闪烁状态机对外面 */
export interface TrayAttention {
  notify(info: AttentionInfo, windowFocused: boolean): void;
  ack(): void;
  reset(): void;
  readonly blinking: boolean;
  readonly unseen: boolean;
}

/** 创建闪烁状态机 */
export function createTrayAttention(ports: {
  setImage(state: TrayImage): void;
  scheduler: AttentionScheduler;
}): TrayAttention {
  let unseen = false;
  let blinking = false;
  let phase: TrayImage = 'normal';
  let handle: unknown = null;

  const stopTimer = (): void => {
    if (handle !== null) {
      ports.scheduler.clearInterval(handle);
      handle = null;
    }
  };

  // ack 与 reset 同一行为：清定时器；仅在闪烁态才回写常态（未闪烁时零副作用）
  const settle = (): void => {
    stopTimer();
    if (!blinking) return;
    blinking = false;
    phase = 'normal';
    ports.setImage('normal');
  };

  return {
    notify(info, windowFocused) {
      // source / sessionId 目前不参与闪烁节奏（后续信号汇总任务按来源决定是否调
      // notify）；本状态机只消费「有无提醒」这一事实。
      void info;
      if (windowFocused) return;
      unseen = true;
      if (blinking) return;
      blinking = true;
      phase = 'alert';
      ports.setImage('alert');
      handle = ports.scheduler.setInterval(() => {
        phase = phase === 'alert' ? 'normal' : 'alert';
        ports.setImage(phase);
      }, BLINK_INTERVAL_MS);
    },
    ack: settle,
    reset: settle,
    get blinking() {
      return blinking;
    },
    get unseen() {
      return unseen;
    },
  };
}
