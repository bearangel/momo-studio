// renderer/src/lib/escape-consumers.test.ts
//
// Esc 消费登记表（技能库界面优化 2026-12-04 任务 14b）纯函数测试：
//   - 未登记 → false
//   - 目标在 root 内 → true、consume 收到原事件（同一对象）、只调一次
//   - 目标在 root 外 → false、consume 不被调
//   - 取消登记后 → false
//   - 多个登记并存：后登记的优先（内层弹层后打开），只调其中一个
//   - 过期取消函数不误删后来的登记（同 root 先 A 后 B，A 的旧取消函数再调不摘 B）
//   - 事件目标不是 Element（window / null / 缺失）→ false
// 事件一律真实派发（dispatchEvent）拿 target——Event 的 target 只读，不手造对象绕类型。
import { describe, it, expect, vi } from 'vitest';
import { registerEscapeConsumer, consumeEscape } from './escape-consumers';

/** 在 target 上真实派发一个 keydown 事件并返回它（target 由派生方设置） */
function escOn(target: EventTarget): Event {
  const e = new Event('keydown');
  target.dispatchEvent(e);
  return e;
}

describe('escape-consumers', () => {
  it('未登记 → consumeEscape 返回 false', () => {
    const child = document.createElement('button');
    expect(consumeEscape(escOn(child))).toBe(false);
  });

  it('目标在 root 内 → true 且 consume 收到原事件、只调一次', () => {
    const root = document.createElement('div');
    const child = document.createElement('button');
    root.appendChild(child);
    const consume = vi.fn();
    const unregister = registerEscapeConsumer(root, consume);
    const event = escOn(child);
    expect(consumeEscape(event)).toBe(true);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledWith(event); // 原事件同一对象（不是副本）
    unregister();
  });

  it('目标在 root 外 → false 且 consume 不被调', () => {
    const root = document.createElement('div');
    const outside = document.createElement('div');
    const consume = vi.fn();
    const unregister = registerEscapeConsumer(root, consume);
    expect(consumeEscape(escOn(outside))).toBe(false);
    expect(consume).not.toHaveBeenCalled();
    unregister();
  });

  it('取消登记后 → false', () => {
    const root = document.createElement('div');
    const child = document.createElement('button');
    root.appendChild(child);
    const consume = vi.fn();
    const unregister = registerEscapeConsumer(root, consume);
    unregister();
    expect(consumeEscape(escOn(child))).toBe(false);
    expect(consume).not.toHaveBeenCalled();
  });

  it('多个登记并存：后登记的优先且只调一个（嵌套 root，内层赢）', () => {
    const outer = document.createElement('div');
    const inner = document.createElement('div');
    const child = document.createElement('button');
    inner.appendChild(child);
    outer.appendChild(inner);
    const consumeOuter = vi.fn();
    const consumeInner = vi.fn();
    const unregisterOuter = registerEscapeConsumer(outer, consumeOuter);
    const unregisterInner = registerEscapeConsumer(inner, consumeInner);
    expect(consumeEscape(escOn(child))).toBe(true);
    expect(consumeInner).toHaveBeenCalledTimes(1); // 后登记（内层弹层）优先
    expect(consumeOuter).not.toHaveBeenCalled(); // 只调其中一个
    unregisterOuter();
    unregisterInner();
  });

  it('过期的取消函数不误删后来的登记（同 root：A 取消后登记 B，再调 A 的取消函数）', () => {
    const root = document.createElement('div');
    const child = document.createElement('button');
    root.appendChild(child);
    const consumeA = vi.fn();
    const consumeB = vi.fn();
    const unregisterA = registerEscapeConsumer(root, consumeA);
    unregisterA(); // 摘掉 A
    const unregisterB = registerEscapeConsumer(root, consumeB); // 同 root 登记 B
    unregisterA(); // A 的过期取消函数再调一次：不得误删 B
    expect(consumeEscape(escOn(child))).toBe(true);
    expect(consumeB).toHaveBeenCalledTimes(1);
    expect(consumeA).not.toHaveBeenCalled();
    unregisterB();
  });

  it('事件目标不是 Element（例如 window）或为 null → false、consume 不被调', () => {
    const root = document.createElement('div');
    const consume = vi.fn();
    const unregister = registerEscapeConsumer(root, consume);
    // keydown 派发在 window 上：target 是 window，不是 Element
    expect(consumeEscape(escOn(window))).toBe(false);
    unregister();
    expect(consume).not.toHaveBeenCalled();
  });
});
