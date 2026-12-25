// renderer/src/components/im/LazyMarkdownBody.test.tsx
//
// A3 Markdown 视口懒渲染单测（spec 2026-12-13 §2.4 A3；原 P1 设计 §3.3 逐字
// 沿用）：未见 → 纯文本降级（whitespace-pre-wrap、无 markdown 结构）→ IO
// 首次命中 → 升级 MarkdownBody 且不降级 → 已见键跨重挂直接 markdown。
// deferHighlight 透传、无 IO 环境退直渲、共享 observer 一并锁。
//
// IO 桩纪律（momo-test-rules）：只记录 callback / element、trigger 手动派发。
// CodeBlock 按仓库惯例 mock 掉（契约分层，同 MarkdownBody.test）——deferHighlight
// 透传断言读桩的 data 属性。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { __resetLazyObserveForTest } from '../../lib/lazy-observe';
import { LazyMarkdownBody, __resetLazyMarkdownForTest } from './LazyMarkdownBody';
import { TimelineEstimateScope } from './TimelineEstimateScope';
import { estimateMarkdownHeight } from '../../lib/timeline-height-estimate';

vi.mock('./CodeBlock', () => ({
  CodeBlock: (props: { code: string; lang: string; deferHighlight?: boolean }) => (
    <div data-testid="codeblock" data-lang={props.lang} data-defer={String(props.deferHighlight)}>
      {props.code}
    </div>
  ),
}));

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
  /** 手动派发一次回调（默认命中；第二参按线协议回传观察者实例） */
  trigger(el: Element, isIntersecting = true): void {
    this.callback([{ target: el, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

/** 本批次创建的全部桩实例 */
let ioInstances: IntersectionObserverStub[] = [];

describe('LazyMarkdownBody', () => {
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
    __resetLazyMarkdownForTest();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetLazyMarkdownForTest();
  });

  it('未见 → 纯文本降级：whitespace-pre-wrap 呈现原文，无 markdown 结构（粗体无 <strong>）', () => {
    const { container } = render(<LazyMarkdownBody cacheKey="m-1">{'**粗体**'}</LazyMarkdownBody>);
    const plain = screen.getByTestId('lazy-md-plain');
    expect(plain).toBeInTheDocument();
    expect(plain.className).toContain('whitespace-pre-wrap');
    expect(plain.className).toContain('break-words');
    // 纯文本降级：原文照排（星号保留），markdown 不解析
    expect(plain.textContent).toBe('**粗体**');
    expect(container.querySelector('strong')).toBeNull();
    expect(container.querySelector('.md-body')).toBeNull();
  });

  it('时间线宽度上下文在场 → 纯文本降级占位按折行估算器预留 markdown 高度（水合不跳高）', () => {
    const text = '1. **阶段性汇报**：\n\n- 修改了文件 A 的接口\n- 补齐自动化用例\n\n```bash\nnpm test -- --run\n```\n\n风险点：外部依赖版本约束待确认。';
    const { rerender } = render(
      <TimelineEstimateScope viewportWidth={804}>
        <LazyMarkdownBody cacheKey="m-h">{text}</LazyMarkdownBody>
      </TimelineEstimateScope>,
    );
    const expected = estimateMarkdownHeight(text, 804 * 0.9 - 32 * 0.9 - 24 - 2);
    expect(screen.getByTestId('lazy-md-plain').style.height).toBe(`${expected}px`);
    // 无 Scope（非时间线调用点）→ 不预留（行为保持原样）
    rerender(<LazyMarkdownBody cacheKey="m-h2">{text}</LazyMarkdownBody>);
    expect(screen.getByTestId('lazy-md-plain').style.height).toBe('');
  });

  it('IO 首次命中 → 升级 MarkdownBody（markdown 结构在场、纯文本 div 消失），观察解除', () => {
    const { container } = render(<LazyMarkdownBody cacheKey="m-1">{'**粗体**'}</LazyMarkdownBody>);
    const plain = screen.getByTestId('lazy-md-plain');
    const observer = ioInstances[0]!;
    expect(observer.observed.has(plain)).toBe(true);
    act(() => {
      observer.trigger(plain);
    });
    // 升级：markdown 结构在场（升级不降级）
    expect(container.querySelector('strong')?.textContent).toBe('粗体');
    expect(screen.queryByTestId('lazy-md-plain')).not.toBeInTheDocument();
    // 水合后解除观察
    expect(observer.observed.size).toBe(0);
  });

  it('跨重挂不降级：命中过的键重挂直接 markdown（无纯文本阶段）', () => {
    const { unmount } = render(<LazyMarkdownBody cacheKey="m-1">{'**粗体**'}</LazyMarkdownBody>);
    const plain = screen.getByTestId('lazy-md-plain');
    act(() => {
      ioInstances[0]!.trigger(plain);
    });
    unmount();
    // 重挂：已见键直接 markdown（模块级 Set，不闪变回纯文本）
    const { container } = render(<LazyMarkdownBody cacheKey="m-1">{'**粗体**'}</LazyMarkdownBody>);
    expect(container.querySelector('strong')).not.toBeNull();
    expect(screen.queryByTestId('lazy-md-plain')).not.toBeInTheDocument();
  });

  it('deferHighlight 透传给升级后的 MarkdownBody（CodeBlock 收到 true）', () => {
    render(
      <LazyMarkdownBody cacheKey="m-code" deferHighlight>
        {'```ts\nconst a = 1\n```'}
      </LazyMarkdownBody>,
    );
    const plain = screen.getByTestId('lazy-md-plain');
    act(() => {
      ioInstances[0]!.trigger(plain);
    });
    const codeblock = screen.getByTestId('codeblock');
    expect(codeblock.dataset.lang).toBe('ts');
    expect(codeblock.dataset.defer).toBe('true');
  });

  it('无 IntersectionObserver 的环境 → 直接 MarkdownBody（无纯文本降级阶段）', () => {
    // 先卸掉桩（jsdom 原生无 IO）再挂载
    vi.unstubAllGlobals();
    __resetLazyMarkdownForTest();
    const { container } = render(<LazyMarkdownBody cacheKey="m-no-io">{'**粗体**'}</LazyMarkdownBody>);
    expect(container.querySelector('strong')).not.toBeNull();
    expect(screen.queryByTestId('lazy-md-plain')).not.toBeInTheDocument();
    expect(ioInstances.length).toBe(0);
  });

  it('共享单个 IntersectionObserver：多个正文同时挂载只 new 一次，rootMargin 200px', () => {
    render(
      <>
        <LazyMarkdownBody cacheKey="m-a">{'甲'}</LazyMarkdownBody>
        <LazyMarkdownBody cacheKey="m-b">{'乙'}</LazyMarkdownBody>
        <LazyMarkdownBody cacheKey="m-c">{'丙'}</LazyMarkdownBody>
      </>,
    );
    expect(ioInstances).toHaveLength(1);
    expect(ioInstances[0]!.observed.size).toBe(3);
    expect(ioInstances[0]!.options?.rootMargin).toBe('200px');
  });
});
