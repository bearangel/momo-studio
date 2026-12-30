// electron/tests/tray/tray-attention.test.ts
//
// 托盘闪烁状态机（设计 2026-12-29 系统托盘 Task 3）：纯逻辑单测——
// 定时器经 AttentionScheduler 端口注入手写调度器（记录 setInterval 调用、
// tick(ms) 触发仍活跃的回调、记录 clearInterval），不用 fake timers。
// 调度器替身忠实模拟真实 setInterval / clearInterval 语义：clear 之后的
// 回调不再触发——这样「ack 之后 tick 不再翻转」断言的是状态机行为而非 mock。
import { describe, it, expect } from 'vitest';
import {
  BLINK_INTERVAL_MS,
  createTrayAttention,
} from '../../src/main/tray/tray-attention';
import type { AttentionScheduler, TrayImage } from '../../src/main/tray/tray-types';

/** 手写调度器替身：记录 setInterval / clearInterval 调用；clear 后的回调不再触发 */
class FakeScheduler implements AttentionScheduler {
  /** setInterval 调用记录（按注册顺序，含请求的间隔毫秒） */
  readonly intervals: Array<{ ms: number }> = [];
  /** clearInterval 调用记录（按调用顺序，含传入的句柄） */
  readonly clearedHandles: unknown[] = [];

  private readonly active = new Map<unknown, { fn: () => void; ms: number }>();

  setInterval(fn: () => void, ms: number): unknown {
    const handle = { fakeIntervalId: this.intervals.length + 1 };
    this.intervals.push({ ms });
    this.active.set(handle, { fn, ms });
    return handle;
  }

  clearInterval(handle: unknown): void {
    this.clearedHandles.push(handle);
    this.active.delete(handle);
  }

  /** 推进时间：触发所有「以 ms 注册且未被 clear」的回调 */
  tick(ms: number): void {
    for (const entry of this.active.values()) {
      if (entry.ms === ms) entry.fn();
    }
  }

  /** setInterval 被调用的次数（断言「不新建定时器」用） */
  get setIntervalCallCount(): number {
    return this.intervals.length;
  }
}

/** 组装被测状态机 + 替身；images 记录 setImage 收到的完整序列 */
function makeAttention() {
  const scheduler = new FakeScheduler();
  const images: TrayImage[] = [];
  const attention = createTrayAttention({
    setImage(state) {
      images.push(state);
    },
    scheduler,
  });
  return { attention, scheduler, images };
}

describe('createTrayAttention', () => {
  it('无焦点时 notify → 立即高亮并每 600ms 在常态 / 高亮间交替', () => {
    const { attention, scheduler, images } = makeAttention();

    attention.notify({ source: 'human-request', sessionId: 's1' }, false);

    // 立即高亮 + 恰好建一个 600ms 定时器
    expect(images).toEqual(['alert']);
    expect(scheduler.setIntervalCallCount).toBe(1);
    expect(scheduler.intervals[0]?.ms).toBe(BLINK_INTERVAL_MS);

    // 每 600ms 在常态 / 高亮间交替
    scheduler.tick(BLINK_INTERVAL_MS);
    expect(images).toEqual(['alert', 'normal']);
    scheduler.tick(BLINK_INTERVAL_MS);
    expect(images).toEqual(['alert', 'normal', 'alert']);

    expect(attention.blinking).toBe(true);
    expect(attention.unseen).toBe(true);
  });

  it('窗口有焦点时 notify → 不闪、不建定时器、unseen 保持 false', () => {
    const { attention, scheduler, images } = makeAttention();

    attention.notify({ source: 'run-status', sessionId: null }, true);

    expect(images).toEqual([]);
    expect(scheduler.setIntervalCallCount).toBe(0);
    expect(attention.blinking).toBe(false);
    expect(attention.unseen).toBe(false);
  });

  it('ack → 清定时器、回常态；之后 tick 不再翻转', () => {
    const { attention, scheduler, images } = makeAttention();

    attention.notify({ source: 'human-request', sessionId: 's1' }, false);
    expect(images).toEqual(['alert']);

    attention.ack();

    // 清了定时器 + 回常态 + 复位 unseen（设计 §5.3：ack 无条件置 unseen = false）
    expect(scheduler.clearedHandles).toHaveLength(1);
    expect(images).toEqual(['alert', 'normal']);
    expect(attention.blinking).toBe(false);
    expect(attention.unseen).toBe(false);

    // 之后 tick 不再翻转
    const settledCount = images.length;
    scheduler.tick(BLINK_INTERVAL_MS);
    scheduler.tick(BLINK_INTERVAL_MS);
    expect(images).toHaveLength(settledCount);
    expect(images).toEqual(['alert', 'normal']);
  });

  it('闪烁中再 notify → 不新建定时器、不补一次高亮、不打断相位', () => {
    const { attention, scheduler, images } = makeAttention();

    attention.notify({ source: 'human-request', sessionId: 's1' }, false);
    expect(scheduler.setIntervalCallCount).toBe(1);
    scheduler.tick(BLINK_INTERVAL_MS); // 相位翻到常态
    expect(images).toEqual(['alert', 'normal']);

    attention.notify({ source: 'agent-op-confirm', sessionId: 's2' }, false);

    // 不新建定时器；不补一次 alert（相位停在常态，下一次 tick 照常翻回高亮）
    expect(scheduler.setIntervalCallCount).toBe(1);
    expect(images).toEqual(['alert', 'normal']);
    expect(attention.blinking).toBe(true);
    expect(attention.unseen).toBe(true);
    scheduler.tick(BLINK_INTERVAL_MS);
    expect(images).toEqual(['alert', 'normal', 'alert']);
  });

  it('闪烁中 reset → 停闪、回常态、unseen 为 false', () => {
    const { attention, scheduler, images } = makeAttention();

    attention.notify({ source: 'human-request', sessionId: 's1' }, false);
    expect(attention.blinking).toBe(true);
    expect(attention.unseen).toBe(true);

    attention.reset();

    expect(scheduler.clearedHandles).toHaveLength(1);
    expect(images).toEqual(['alert', 'normal']);
    expect(attention.blinking).toBe(false);
    expect(attention.unseen).toBe(false);
    // 停闪后 tick 不再翻转
    scheduler.tick(BLINK_INTERVAL_MS);
    expect(images).toEqual(['alert', 'normal']);
  });

  it('notify → ack → 再 reset：第二次收敛零端口调用', () => {
    const { attention, scheduler, images } = makeAttention();

    attention.notify({ source: 'human-request', sessionId: 's1' }, false);
    attention.ack();
    expect(scheduler.clearedHandles).toHaveLength(1);
    expect(images).toEqual(['alert', 'normal']);

    // 已不闪烁时再 reset：不重复 clearInterval、不重复 setImage，unseen 保持 false
    attention.reset();
    expect(scheduler.clearedHandles).toHaveLength(1);
    expect(images).toEqual(['alert', 'normal']);
    expect(attention.blinking).toBe(false);
    expect(attention.unseen).toBe(false);
  });

  it('reset 在未闪烁时也安全（不调 clearInterval）', () => {
    const { attention, scheduler, images } = makeAttention();

    // 未曾 notify，直接 reset：零副作用
    attention.reset();

    expect(scheduler.clearedHandles).toHaveLength(0);
    expect(images).toEqual([]);
    expect(attention.blinking).toBe(false);
    expect(attention.unseen).toBe(false);
  });

  it('间隔常量恰为 600', () => {
    expect(BLINK_INTERVAL_MS).toBe(600);
  });
});
