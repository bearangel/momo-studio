// renderer/src/components/im/LazySegment.test.tsx
//
// B 段级懒水合占位组件单测（spec 2026-12-13 §2.4 B；P1 计划 Task 4 测试设计
// 沿用）：未见 → 占位 → IO 首次命中水合 → 已见跨重挂不降级；无 IO 环境退
// 直渲；共享单个 IntersectionObserver。
//
// IO 桩纪律（momo-test-rules）：jsdom 无 IntersectionObserver——桩只记录
// callback / element、暴露 trigger 手动派发，不伪造布局也不自动命中（命中
// 时机是浏览器的事，测试里由 trigger 显式驱动）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { __resetLazyObserveForTest } from '../../lib/lazy-observe';
import { LazySegment, __resetLazySegmentForTest, LAZY_SEGMENT_PLACEHOLDER_HEIGHT } from './LazySegment';

/** IO 桩：记录 callback / options / observed 元素；trigger 手动派发一次回调 */
class IntersectionObserverStub {
  readonly callback: IntersectionObserverCallback;
  readonly options: IntersectionObserverInit | undefined;
  readonly observed = new Set<Element>();
  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.callback = callback;
    this.options = options;
  }
  observe(el: Element): void {
    this.observed.add(el);
  }
  unobserve(el: Element): void {
    this.observed.delete(el);
  }
  disconnect(): void {
    this.observed.clear();
  }
  /** 手动派发一次回调（默认命中——真实语义按 entry.isIntersecting 分发；第二参按线协议回传观察者实例） */
  trigger(el: Element, isIntersecting = true): void {
    this.callback([{ target: el, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

/** 本批次创建的全部桩实例（共享单例 + 复位后重建的实例都在内） */
let ioInstances: IntersectionObserverStub[] = [];

describe('LazySegment', () => {
  beforeEach(() => {
    ioInstances = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class extends IntersectionObserverStub {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          super(callback, options);
          ioInstances.push(this);
        }
      },
    );
    __resetLazySegmentForTest();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetLazySegmentForTest();
  });

  it('未见 → 占位 div（默认 ~30px、无内容），children 不在 DOM', () => {
    render(
      <LazySegment cacheKey="m-1:seg:0">
        <p>真段内容</p>
      </LazySegment>,
    );
    const placeholder = screen.getByTestId('lazy-segment-placeholder');
    expect(placeholder).toBeInTheDocument();
    // 占位高度走默认常量（约一行文本 + 段间距，spec §2.4「折叠段行高近均匀」）
    expect(placeholder.style.height).toBe(`${LAZY_SEGMENT_PLACEHOLDER_HEIGHT}px`);
    expect(placeholder.textContent).toBe('');
    // 真段内容未挂载
    expect(screen.queryByText('真段内容')).not.toBeInTheDocument();
  });

  it('placeholderHeight 覆盖默认高度', () => {
    render(
      <LazySegment cacheKey="m-1:seg:0" placeholderHeight={48}>
        <p>真段内容</p>
      </LazySegment>,
    );
    expect(screen.getByTestId('lazy-segment-placeholder').style.height).toBe('48px');
  });

  it('IO 首次命中 → 水合 children（占位消失），且观察已解除（水合单向）', () => {
    render(
      <LazySegment cacheKey="m-1:seg:0">
        <p>真段内容</p>
      </LazySegment>,
    );
    const placeholder = screen.getByTestId('lazy-segment-placeholder');
    const observer = ioInstances[0]!;
    expect(observer.observed.has(placeholder)).toBe(true);
    // 触发视口命中
    act(() => {
      observer.trigger(placeholder);
    });
    expect(screen.getByText('真段内容')).toBeInTheDocument();
    expect(screen.queryByTestId('lazy-segment-placeholder')).not.toBeInTheDocument();
    // 水合后解除观察（不再占共享 observer 的回调面）
    expect(observer.observed.size).toBe(0);
  });

  it('未命中的 isIntersecting=false 不水合（只有进入视口才算命中）', () => {
    render(
      <LazySegment cacheKey="m-1:seg:0">
        <p>真段内容</p>
      </LazySegment>,
    );
    const placeholder = screen.getByTestId('lazy-segment-placeholder');
    act(() => {
      ioInstances[0]!.trigger(placeholder, false);
    });
    // 未命中：保持占位
    expect(screen.getByTestId('lazy-segment-placeholder')).toBeInTheDocument();
    expect(screen.queryByText('真段内容')).not.toBeInTheDocument();
  });

  it('跨重挂不降级：命中过的键重挂直接渲染真段（无占位阶段，模块级 Set）', () => {
    const { unmount } = render(
      <LazySegment cacheKey="m-1:seg:0">
        <p>真段内容</p>
      </LazySegment>,
    );
    const placeholder = screen.getByTestId('lazy-segment-placeholder');
    act(() => {
      ioInstances[0]!.trigger(placeholder);
    });
    unmount();
    // 重挂（切走再切回的真实形态：组件重新 mount，模块 Set 不清）
    render(
      <LazySegment cacheKey="m-1:seg:0">
        <p>真段内容</p>
      </LazySegment>,
    );
    expect(screen.getByText('真段内容')).toBeInTheDocument();
    // 重挂后从未出现占位——已见键直接水合（不降级闪变）
    expect(screen.queryByTestId('lazy-segment-placeholder')).not.toBeInTheDocument();
  });

  it('无 IntersectionObserver 的环境 → 直接渲染 children（懒水合退直渲，不留空白占位）', () => {
    // 先卸掉桩（jsdom 原生无 IO）再挂载——无 IO 时占位永无触发源，必须直渲
    vi.unstubAllGlobals();
    __resetLazySegmentForTest();
    render(
      <LazySegment cacheKey="m-no-io:seg:0">
        <p>真段内容</p>
      </LazySegment>,
    );
    expect(screen.getByText('真段内容')).toBeInTheDocument();
    expect(screen.queryByTestId('lazy-segment-placeholder')).not.toBeInTheDocument();
    // 不创建观察者
    expect(ioInstances.length).toBe(0);
  });

  it('共享单个 IntersectionObserver：多段同时挂载只 new 一次，rootMargin 200px', () => {
    render(
      <>
        <LazySegment cacheKey="m-1:seg:0">
          <p>段零</p>
        </LazySegment>
        <LazySegment cacheKey="m-1:seg:1">
          <p>段一</p>
        </LazySegment>
        <LazySegment cacheKey="m-1:seg:2">
          <p>段二</p>
        </LazySegment>
      </>,
    );
    // 三个占位都挂上了，但观察者只有一个（模块级共享单例——勿每段一个 observer）
    expect(ioInstances).toHaveLength(1);
    expect(ioInstances[0]!.observed.size).toBe(3);
    expect(ioInstances[0]!.options?.rootMargin).toBe('200px');
  });
});
