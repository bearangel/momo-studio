// renderer/src/lib/lazy-observe.ts
//
// B 段级懒水合 + A3 Markdown 懒渲染共用的视口命中观察（spec 2026-12-13 §2.4）：
// **单个共享 IntersectionObserver**（rootMargin 200px 预载带）服务全部懒挂载
// 元素——勿每段一个 observer（回调按 entry.target 反查登记表分发到各组件的
// 水合动作）。
//
// 状态机契约（两个消费组件一致）：
//   - 初始态 = 已见（seenSet 命中——跨重挂不降级）或无 IO（退直渲）
//   - 未水合 → 渲染占位并把 placeholderRef 挂上去；IO 首次命中 → 登记键 +
//     水合（单向，永不回退）；卸载 / 水合后解除观察
//
// 无 IntersectionObserver 的环境（jsdom / 极旧浏览器）：懒水合退直渲——占位
// 永无触发源，挂着只会让内容空白。判可用在挂载时动态求值（测试经
// vi.stubGlobal 注入桩）。
import { useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';

/** 共享 observer 的待命中登记表：元素 → 首次命中回调 */
const pendingByElement = new Map<Element, () => void>();

/** 共享单例（首次使用时创建；测试复位置 null 重建） */
let observerSingleton: IntersectionObserver | null = null;

/** IO 是否可用（挂载时判——jsdom 无 IO，直接走水合态） */
function hasViewportObserver(): boolean {
  return typeof IntersectionObserver !== 'undefined';
}

/** 取共享 observer（无 IO 环境返回 null——调用方退直渲） */
function sharedObserver(): IntersectionObserver | null {
  if (!hasViewportObserver()) return null;
  if (observerSingleton === null) {
    observerSingleton = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const onHit = pendingByElement.get(entry.target);
          if (onHit !== undefined) onHit();
        }
      },
      { rootMargin: '200px' },
    );
  }
  return observerSingleton;
}

/**
 * 懒水合状态机（LazySegment / LazyMarkdownBody 共用；seenSet 归各组件模块
 * 所有——「已见」语义按消费面分开：段水合与 markdown 升级互不串台）。
 * 返回 hydrated=false 时调用方**必须**渲染带 placeholderRef 的占位元素，
 * 否则永无命中源（该契约由两组件的单测锁死）。
 */
export function useLazyHydration(cacheKey: string, seenSet: Set<string>): {
  hydrated: boolean;
  placeholderRef: MutableRefObject<HTMLDivElement | null>;
} {
  const [hydrated, setHydrated] = useState(
    () => seenSet.has(cacheKey) || !hasViewportObserver(),
  );
  const placeholderRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (hydrated) return;
    const el = placeholderRef.current;
    if (el === null) return;
    const observer = sharedObserver();
    // 兜底：挂载后 IO 不可用（如测试中途 unstub）——直接水合，不留空白占位
    if (observer === null) {
      setHydrated(true);
      return;
    }
    const onHit = (): void => {
      seenSet.add(cacheKey);
      setHydrated(true);
      pendingByElement.delete(el);
      observer.unobserve(el);
    };
    pendingByElement.set(el, onHit);
    observer.observe(el);
    return () => {
      if (pendingByElement.get(el) === onHit) pendingByElement.delete(el);
      observer.unobserve(el);
    };
  }, [hydrated, cacheKey, seenSet]);

  return { hydrated, placeholderRef };
}

/** 测试复位：丢弃共享 observer 与登记表（seenSet 归各组件自己的复位函数清） */
export function __resetLazyObserveForTest(): void {
  observerSingleton = null;
  pendingByElement.clear();
}
