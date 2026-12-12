// renderer/src/components/im/MessageList.autoscroll.test.tsx
//
// v2.2 bug 修复回归锁：agent 生成过程中流式内容增长发生在 stream.store
// （applyEventBatch 聚合），messages 引用不变——旧滚动 effect 只依赖
// [messages, activeSessionId]，流式期间永不触发，滚动条不贴底。
// 本文件用真实 session.store + 真实 stream.store 驱动（mock 收窄：仅
// useBotNames 与 MessageBubble 桩——桩只覆盖独立行；回复组行由真实
// AgentReplyGroup 渲染，不经 MessageBubble），jsdom 无布局——scrollHeight/
// clientHeight 经 defineProperty 手工模拟内容增长。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, act, waitFor } from '@testing-library/react';
import type { ImMessage, MessageEventRow } from '../../ipc/types';
import { useSessionStore } from '../../stores/session.store';
import { useStreamStore } from '../../stores/stream.store';

vi.mock('../../lib/useBotNames', () => ({
  useBotNameMap: () => new Map(),
  useAgentNameByInstance: () => new Map(),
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

let scrollHeightValue = 1000;
const scrollToCalls: Array<{ top: number }> = [];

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

/** 渲染并接管滚动容器的布局属性，返回容器元素 */
function renderAndStubLayout(): HTMLElement {
  const { container } = render(<MessageList />);
  const el = container.querySelector<HTMLElement>('.overflow-y-auto');
  if (!el) throw new Error('滚动容器未找到');
  Object.defineProperty(el, 'scrollHeight', {
    get: () => scrollHeightValue,
    configurable: true,
  });
  Object.defineProperty(el, 'clientHeight', { get: () => 400, configurable: true });
  return el;
}

beforeEach(() => {
  scrollHeightValue = 1000;
  scrollToCalls.length = 0;
  useStreamStore.getState().reset();
  // 兼容 Element.scrollTo 双重载（options 对象 / x,y 数值）；MessageList 只用前者
  window.HTMLElement.prototype.scrollTo = function (
    this: HTMLElement,
    x?: number | ScrollToOptions,
    y?: number,
  ) {
    const top = typeof x === 'number' ? x : (x?.top ?? y ?? 0);
    scrollToCalls.push({ top });
    this.scrollTop = top;
  };
});

describe('MessageList 流式生成自动贴底（v2.2 修复）', () => {
  it('流式 events 到达（messages 引用不变）→ 贴底跟随滚动到新底部', async () => {
    seedSession([makeMsg({ id: 'm1', streamSessionId: 'ss-1' })]);
    renderAndStubLayout();
    scrollToCalls.length = 0;

    act(() => {
      scrollHeightValue = 1600;
      useStreamStore.getState().applyEventBatch([textDelta('m1', 1, '内容增长')]);
    });

    await waitFor(() => {
      expect(scrollToCalls.some((c) => c.top === 1600)).toBe(true);
    });

    // L22（Task 13，可选补锁）：贴底断言之外，直接观察组内行的真实渲染——
    // 本文件的 MessageBubble 桩只覆盖独立行，agent 行走真实 AgentReplyGroup；
    // 其组级状态行由真实流聚合驱动（text_delta 到达 → streaming → 「处理中」）。
    // 「组内行渲染 / 分组本身」回归（行被桩接管、不再成组）时贴底断言照旧绿，
    // 本断言红
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="reply-group-status"]')?.textContent ?? '',
      ).toContain('处理中');
      // F53（13-C3b 评审）：「处理中」不是流式分支独有文案——组级状态行之外，
      // 加对组内行正文的断言（容器文本里有 text_delta 的内容），才算真正
      // 观察「组内行」而不只是组级状态行
      expect(document.body.textContent).toContain('内容增长');
    });
  });

  it('用户滚离底部（> 120px）→ 流式增长不强制拉回底部', async () => {
    seedSession([makeMsg({ id: 'm1', streamSessionId: 'ss-1' })]);
    const el = renderAndStubLayout();
    scrollToCalls.length = 0;

    el.scrollTop = 0;
    fireEvent.scroll(el);

    act(() => {
      scrollHeightValue = 1600;
      useStreamStore.getState().applyEventBatch([textDelta('m1', 1, '内容增长')]);
    });

    await new Promise((r) => setTimeout(r, 120));
    expect(scrollToCalls.some((c) => c.top === 1600)).toBe(false);
  });

  it('新消息行到达（messages 变化）→ 贴底滚动（既有行为不回归）', async () => {
    seedSession([makeMsg({ id: 'm1', streamSessionId: 'ss-1' })]);
    renderAndStubLayout();
    scrollToCalls.length = 0;
    scrollHeightValue = 1600;

    act(() => {
      const cur = useSessionStore.getState().messagesBySession.get('sess-room') ?? [];
      useSessionStore.setState({
        messagesBySession: new Map([['sess-room', [...cur, makeMsg({ id: 'm2' })]]]),
      });
    });

    await waitFor(() => {
      expect(scrollToCalls.some((c) => c.top === 1600)).toBe(true);
    });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// system/owner 行贴底契约（spec §5.3 锚点 = 回执唤醒回合）。
// 2026-11-22 P3：【进度分段】贴底豁免随生产端退役删除——存量分段行无实时
// 追加面，system 行统一保留贴底语义。
describe('MessageList system/owner 行贴底（P3 后无豁免）', () => {
  /** 公共前置：渲染 [m1] 后滚离底部（scrollTop=0 → 距底 600 > 120），清空初始贴底记录 */
  function setupScrolledAway(): HTMLElement {
    seedSession([makeMsg({ id: 'm1', streamSessionId: 'ss-1' })]);
    const el = renderAndStubLayout();
    scrollToCalls.length = 0;
    el.scrollTop = 0;
    fireEvent.scroll(el);
    return el;
  }

  /** 向 store 追加一行（模拟主进程新消息到达） */
  function appendRow(msg: ImMessage): void {
    act(() => {
      const cur = useSessionStore.getState().messagesBySession.get('sess-room') ?? [];
      useSessionStore.setState({
        messagesBySession: new Map([['sess-room', [...cur, msg]]]),
      });
    });
  }

  it('滚离底部时 dispatch 回执行到达 → 仍贴底（回执唤醒回合语义保留）', async () => {
    setupScrolledAway();
    scrollHeightValue = 1600;
    appendRow(
      makeMsg({
        id: 'r1',
        sender: 'system',
        body: '【dispatch 回执自动送达】任务链 ch-1（第 1 轮）已完成（工具调用 5 次）。',
      }),
    );
    await waitFor(() => {
      expect(scrollToCalls.some((c) => c.top === 1600)).toBe(true);
    });
  });

  it('滚离底部时 owner 行到达 → 仍贴底（自己消息无条件贴底不回归）', async () => {
    setupScrolledAway();
    scrollHeightValue = 1600;
    appendRow(makeMsg({ id: 'o1', sender: 'owner', body: '我刚发送的' }));
    await waitFor(() => {
      expect(scrollToCalls.some((c) => c.top === 1600)).toBe(true);
    });
  });
});
