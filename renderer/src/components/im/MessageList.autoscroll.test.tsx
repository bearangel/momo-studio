// renderer/src/components/im/MessageList.autoscroll.test.tsx
//
// Task 6 迁移（时间线虚拟化）：滚动容器换 react-virtuoso 后，jsdom 量不了
// 真滚动（设计已知限制 4）——本文件从「scrollTo 调用断言」迁移为两层：
//   1. 数据层：流式 events 到达（stream.store 聚合，messages 引用不变）→ 组内
//      行正文 / 组级状态行真实更新（贴底语义本身由 Virtuoso 内建路径承担：
//      followOutput 机器的 SIZE_INCREASED 自动贴底，Task 1 判定②真机实证；
//      纯逻辑层锁见 timeline-scroll.test.ts 的 followPolicy 三语义）
//   2. 组件接线层：见 MessageList.scroll-contract.test.tsx（替身锁
//      forceSticky / followOutput 消费 / startReached / firstItemIndex）
//
// 旧「用户滚离底部 → 不拉回」/「新消息行到达 → 贴底 scrollTo」两条断言依赖
// scrollHeight 模拟与 scrollTo 侦听——虚拟化后滚动条归 Virtuoso 内部管理，
// 改由上述两层覆盖（改法记录进 Task 6 报告）。真机手感走 Task 10 终验清单。
//
// 渲染策略（Task 1 判定③）：凡断言行在 DOM 的用例包 VirtuosoMockContext
// （官方测试逃生口——裸渲染 0 行，jsdom 的 getBoundingClientRect 恒 0）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { VirtuosoMockContext } from 'react-virtuoso';
import type { ImMessage, MessageEventRow } from '../../ipc/types';
import { useSessionStore } from '../../stores/session.store';
import { useStreamStore } from '../../stores/stream.store';

vi.mock('../../lib/useBotNames', () => ({
  useBotNameMap: () => new Map(),
  useAgentNameByInstance: () => new Map(),
  // MessageFrame / AgentReplyRow 的镜像头像解析（真实渲染链才触达——桩恒 null 走哈希回落）
  useRemoteSenderAvatar: () => null,
}));

vi.mock('./MessageBubble', () => ({
  MessageBubble: ({ message }: { message: ImMessage }) => (
    <div data-testid="bubble" data-msg-id={message.id}>
      {message.body}
    </div>
  ),
}));

import { MessageList } from './MessageList';

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'sess-room',
    sender: '@bot:server',
    body: '',
    eventType: 'm.room.message',
    streamSessionId: null,
    parentStreamSessionId: null,
    segmentOf: null,
    segmentIndex: null,
    status: 'streaming',
    source: 'local',
    workspaceId: null,
    taskId: null,
    contextJson: null,
    createdAt: 0,
    updatedAt: 0,
    rowId: 1,
    ...overrides,
  };
}

function textDelta(messageId: string, seq: number, delta: string): MessageEventRow {
  return {
    id: `ev-${messageId}-${seq}`,
    messageId,
    seq,
    eventType: 'text_delta',
    payload: { delta },
    createdAt: Date.now(),
  };
}

/** 渲染行数有界的 MockContext 口径：视口 300px × 30px/行 = 10 行可见，
 *  外加 increaseViewportBy 上下 600px——断言挂载行数远小于总行数（§2.5
 *  DOM 行数锁 ≤ 60 的 jsdom 侧回归）。 */
const MOCK_VIEWPORT = { viewportHeight: 300, itemHeight: 30 };

function seedSession(messages: ImMessage[]): void {
  useSessionStore.setState({
    activeSessionId: 'sess-room',
    messagesBySession: new Map([['sess-room', messages]]),
    loading: false,
    loadingOlderBySession: new Map(),
    hasMoreBySession: new Map(),
    loadOlder: () => Promise.resolve(),
  });
}

/** 渲染（MockContext 包裹——判定③） */
function renderList(): ReturnType<typeof render> {
  return render(
    <VirtuosoMockContext.Provider value={MOCK_VIEWPORT}>
      <MessageList />
    </VirtuosoMockContext.Provider>,
  );
}

beforeEach(() => {
  useStreamStore.getState().reset();
});

describe('MessageList 流式内容增长（v2.2 → Task 6 数据层迁移）', () => {
  it('流式 events 到达（messages 引用不变）→ 组内行正文与组级状态行真实更新', async () => {
    seedSession([makeMsg({ id: 'm1', streamSessionId: 'ss-1' })]);
    renderList();

    act(() => {
      useStreamStore.getState().applyEventBatch([textDelta('m1', 1, '内容增长')]);
    });

    // L22（Task 13，可选补锁）：组内行的真实渲染——MessageBubble 桩只覆盖
    // 独立行，agent 行走真实 AgentReplyRow；组级状态行由真实流聚合驱动
    // （text_delta 到达 → streaming → 「处理中」）。「组内行渲染 / 分组本身」
    // 回归（行被桩接管、不再成组）时本断言红
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="reply-group-status"]')?.textContent ?? '',
      ).toContain('处理中');
      // F53（13-C3b 评审）：组级状态行之外加对组内行正文的断言（容器文本里
      // 有 text_delta 的内容），才算真正观察「组内行」而不只是组级状态行
      expect(document.body.textContent).toContain('内容增长');
    });
  });

  it('流式增长期间组件不整列表重挂：已有行保持挂载（引用稳定）', async () => {
    seedSession([
      makeMsg({ id: 'u1', sender: 'owner', body: '问题' }),
      makeMsg({ id: 'm1', streamSessionId: 'ss-1' }),
    ]);
    renderList();
    // Virtuoso 内部状态机首挂载异步落行——先等行挂载再取引用
    await waitFor(() => {
      expect(document.getElementById('msg-u1')).not.toBeNull();
    });
    const rowBefore = document.getElementById('msg-u1');

    act(() => {
      useStreamStore.getState().applyEventBatch([textDelta('m1', 1, '第二段内容')]);
    });

    // 同一 DOM 节点仍挂载（Virtuoso 行级渲染不因流式增长整列表重挂——
    // Task 5 传导：组追加新行时原末行重挂属设计固有，本场景无新行）
    expect(document.getElementById('msg-u1')).toBe(rowBefore);
    await waitFor(() => {
      expect(document.body.textContent).toContain('第二段内容');
    });
  });
});

describe('MessageList 虚拟化行集有界（§2.1 行级展平 / §2.5 DOM 行数锁）', () => {
  it('120 行数据只挂载视口附近的行（≤ 60，远小于总行数）', async () => {
    // 120 行 owner 独立行（虚拟化粒度 = 单条消息行）
    const messages = Array.from({ length: 120 }, (_, i) =>
      makeMsg({ id: `r-${i}`, sender: 'owner', body: `第 ${i} 条` }),
    );
    seedSession(messages);
    renderList();

    await waitFor(() => {
      expect(document.querySelectorAll('[data-ml-row]').length).toBeGreaterThan(0);
    });
    const mounted = document.querySelectorAll('[data-ml-row]').length;
    // §2.5 DOM 行数锁：视口 ~20 行 × 3 的整常数（jsdom Mock 口径下可见 10 行
    // + overscan，量级相同）；挂载行集远小于数据总行数 = O(视口) 的直接证明
    expect(mounted).toBeLessThanOrEqual(60);
    expect(mounted).toBeLessThan(120);
  });

  it('行容器锚点逐行在场（data-ml-row + id=msg-<id>，挂载范围内）', async () => {
    const messages = Array.from({ length: 40 }, (_, i) =>
      makeMsg({ id: `r-${i}`, sender: 'owner', body: `第 ${i} 条` }),
    );
    seedSession(messages);
    renderList();
    await waitFor(() => {
      expect(document.querySelectorAll('[data-ml-row]').length).toBeGreaterThan(0);
    });
    // 每个挂载行容器都带锚点（§2.2 第 6 行定位链路的 DOM 面）
    const rows = document.querySelectorAll<HTMLElement>('[data-ml-row]');
    for (const row of rows) {
      expect(row.id).toMatch(/^msg-r-\d+$/);
    }
  });
});
