// electron/src/main/tray/tray-attention.ts
//
// 托盘图标闪烁状态机（设计 2026-12-29 系统托盘 Task 3）：纯逻辑，不 import Electron。
// - notify(info, windowFocused)：窗口有焦点时直接返回（不打扰）；无焦点时立即高亮并
//   每 BLINK_INTERVAL_MS 在常态 / 高亮间交替；闪烁中再 notify 不新建定时器
// - ack / reset：清定时器、回常态、复位 unseen；未闪烁时零副作用（不调
//   clearInterval / setImage，但 unseen 仍无条件复位）
// 状态只有 unseen / blinking / phase 三个量（handle 是定时器句柄、不是行为状态）；
// 定时器经 AttentionScheduler 端口注入。
import type { AttentionInfo, AttentionScheduler, TrayImage } from './tray-types';

/** 闪烁交替间隔（毫秒） */
export const BLINK_INTERVAL_MS = 600;

/** 托盘闪烁状态机的对外接口 */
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

  // ack 与 reset 同一行为：无条件复位 unseen（设计 §5.3）；仅在闪烁态才清定时器并
  // 回写常态——未闪烁时零端口副作用。闪烁中必有句柄，blinking 是定时器在不在的
  // 唯一真相（setInterval 返回 unknown，不以句柄判存在性）。
  const settle = (): void => {
    unseen = false;
    if (!blinking) return;
    blinking = false;
    phase = 'normal';
    ports.scheduler.clearInterval(handle);
    handle = null;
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
      phase = 'alert';
      ports.setImage('alert');
      // handle 先存、blinking 后置（B1 波及评审）：端口抛错时不得留下
      // 「blinking=true 但句柄为空」的半态——blinking 是「定时器在不在」的唯一真相
      handle = ports.scheduler.setInterval(() => {
        phase = phase === 'alert' ? 'normal' : 'alert';
        ports.setImage(phase);
      }, BLINK_INTERVAL_MS);
      blinking = true;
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
