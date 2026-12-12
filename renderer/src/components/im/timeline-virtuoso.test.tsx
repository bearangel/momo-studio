// renderer/src/components/im/timeline-virtuoso.test.tsx
//
// Task 1 spike 判定③：react-virtuoso 在 jsdom 下的可渲染性（决定测试迁移
// 策略的断言层次，spec 2026-12-13-timeline-virtualization §5 已知限制 4）。
//
// 结论形态：**带 VirtuosoMockContext 可渲染**——官方测试逃生口
// （react-virtuoso 4.18.26 dist/index.d.ts：`viewportHeight` / `itemHeight`
// 定值绕过 DOM 测量）。jsdom 的 getBoundingClientRect 恒为 0，裸渲染时
// virtuoso 拿不到视口高度、一条行都不挂载；测试迁移（Task 9）凡要断言
// 「行在 DOM」的用例，一律包 MockContext Provider 走数据层断言，或改断言
// store / 派生数据（设计已知限制 4 的既定口径）。真滚动行为（贴底 / 锚定）
// 不在 jsdom 断言——由 spike 真机核验与 Task 6 的接线层回归锁覆盖。
//
// 贴底策略与 prepend 算术的语义锁不在本文件（jsdom 量不了滚动）——见
// renderer/src/lib/timeline-scroll.test.ts 纯函数锁。
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { Virtuoso, VirtuosoMockContext } from 'react-virtuoso';

/** 冒烟用最小行数据：3 行（brief Step 2 ① 的口径） */
const SMOKE_DATA = [
  { id: 'm-1', body: '第一条' },
  { id: 'm-2', body: '第二条' },
  { id: 'm-3', body: '第三条' },
];

/** itemContent 调用记录（断言「被调 / 行内容在 DOM」） */
const itemContentCalls: Array<{ index: number; id: string }> = [];

function renderSmoke() {
  // 每次渲染重置调用记录——两条用例各自独立断言，不依赖执行顺序
  itemContentCalls.length = 0;
  return render(
    <VirtuosoMockContext.Provider value={{ viewportHeight: 300, itemHeight: 30 }}>
      <Virtuoso
        data={SMOKE_DATA}
        style={{ height: 300 }}
        computeItemKey={(_, item) => item.id}
        itemContent={(index, item) => {
          itemContentCalls.push({ index, id: item.id });
          return <div data-testid={`row-${item.id}`}>{item.body}</div>;
        }}
      />
    </VirtuosoMockContext.Provider>,
  );
}

describe('Virtuoso jsdom 渲染冒烟（Task 1 spike 判定③）', () => {
  it('带 VirtuosoMockContext：3 行 itemContent 全部调用、行内容进 DOM', async () => {
    renderSmoke();

    // 行内容在 DOM（waitFor：virtuoso 内部异步状态机首次挂载后落行）
    await waitFor(() => {
      expect(screen.getByTestId('row-m-1')).toHaveTextContent('第一条');
      expect(screen.getByTestId('row-m-2')).toHaveTextContent('第二条');
      expect(screen.getByTestId('row-m-3')).toHaveTextContent('第三条');
    });

    // itemContent 被调——3 行数据在 300px 视口（30px/行）内全部挂载
    expect(itemContentCalls.map((c) => c.id)).toEqual(['m-1', 'm-2', 'm-3']);
    expect(itemContentCalls.map((c) => c.index)).toEqual([0, 1, 2]);
  });

  it('升序 data（旧→新）逐行渲染顺序 = data 顺序（行级展平虚拟化的数据形态冒烟）', async () => {
    renderSmoke();
    await waitFor(() => {
      expect(itemContentCalls.length).toBe(3);
    });
    // 时间线语义：data 升序（最旧在前、最新在后），行序与 data 序一致
    const first = screen.getByTestId('row-m-1');
    const second = screen.getByTestId('row-m-2');
    const third = screen.getByTestId('row-m-3');
    // compareDocumentPosition 位掩码含 FOLLOWING(4) = 参数元素在参考元素之后
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(second.compareDocumentPosition(third) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });
});
