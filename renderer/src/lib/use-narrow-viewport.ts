// renderer/src/lib/use-narrow-viewport.ts
//
// 窄屏判定 hook（<1100px 右侧 Dock 转底部抽屉，spec §8.3 语义沿用）：
// window resize 监听 + state 同步。自 RunPanel 抽出（UX rev2 ④：Dock 与
// 面板内容共用同一判定）。
import { useEffect, useState } from 'react';

/** 窄屏阈值（px） */
export const NARROW_VIEWPORT_PX = 1100;

export function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(() => window.innerWidth < NARROW_VIEWPORT_PX);
  useEffect(() => {
    const onResize = (): void => setNarrow(window.innerWidth < NARROW_VIEWPORT_PX);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
    };
  }, []);
  return narrow;
}
