// renderer/src/components/im/ThinkingSection.test.tsx
// ThinkingSection 折叠/展开行为：默认折叠（内容不可见）→ 点击展开（可见）→ 再点收起。
// content 为空时整块不渲染。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ThinkingSection } from './ThinkingSection';
import { useStreamStore, isSnapshotHydrated } from '../../stores/stream.store';
import { THINKING_TRUNCATED_SEQ } from '../../lib/stream-aggregator';
import type { MessageEventRow, StreamSnapshot } from '../../ipc/types';

describe('ThinkingSection', () => {
  it('默认折叠——不显示 thinking 内容', () => {
    render(<ThinkingSection content="深度思考中..." />);
    // 内容默认折叠
    expect(screen.queryByText('深度思考中...')).not.toBeInTheDocument();
    // toggle 按钮存在
    expect(screen.getByText(/思考过程/)).toBeInTheDocument();
  });

  it('点击展开——显示 thinking 内容', () => {
    render(<ThinkingSection content="深度思考中..." />);
    fireEvent.click(screen.getByText(/思考过程/));
    expect(screen.getByText('深度思考中...')).toBeInTheDocument();
  });

  it('再次点击收起', () => {
    render(<ThinkingSection content="深度思考中..." />);
    const toggle = screen.getByText(/思考过程/);
    fireEvent.click(toggle); // 展开
    fireEvent.click(toggle); // 收起
    expect(screen.queryByText('深度思考中...')).not.toBeInTheDocument();
  });

  it('content 为空时不渲染', () => {
    const { container } = render(<ThinkingSection content="" />);
    expect(container.firstChild).toBeNull();
  });

  it('渲染 markdown 内容', () => {
    render(<ThinkingSection content="**重点**说明" />);
    fireEvent.click(screen.getByText(/思考过程/));
    // 加粗文本「重点」会被渲染为 strong
    expect(screen.getByText('重点')).toBeInTheDocument();
    expect(screen.getByText('说明')).toBeInTheDocument();
  });

  it('isStreaming=true → 标签「思考中…」+ Brain 图标呼吸微光；false 回落「思考过程」', () => {
    // v2.1：isStreaming 不再是占位 prop——流式态标签与图标动画均切换
    const { container, rerender } = render(<ThinkingSection content="思考" isStreaming={true} />);
    expect(screen.getByText('思考中…')).toBeInTheDocument();
    expect(container.querySelector('svg.lucide-brain')?.classList.contains('animate-pulse')).toBe(true);
    // 切到非 streaming：标签回落为「思考过程」，图标动画消失
    rerender(<ThinkingSection content="思考" isStreaming={false} />);
    expect(screen.getByText('思考过程')).toBeInTheDocument();
    expect(container.querySelector('svg.lucide-brain')?.classList.contains('animate-pulse')).toBe(false);
  });
});

// === 远端占位思考段（远端会话 · 步 1 任务 10，spec §7.7）===
// placeholder 置位（远端镜像思考事件，正文不出子节点）：空占位是纯标记（无可展开
// 正文）——渲染成 div（无 button 语义、无展开箭头），流式中「思考中…」、结束后
// 「思考过程」+ 右侧「远端未传输」；正文被本地思考事件并入后回到 button 形态，
// 展开箭头照常（可展开），远端未传输标记保留。
describe('ThinkingSection：远端占位段（placeholder）', () => {
  it('空占位 + isStreaming → 「思考中…」：div 形态（无 button 语义）、无展开箭头、无右侧占位文案', () => {
    const { container } = render(<ThinkingSection content="" placeholder isStreaming />);
    expect(screen.getByText('思考中…')).toBeInTheDocument();
    expect(screen.queryByText('远端未传输')).not.toBeInTheDocument();
    expect(container.querySelector('svg.lucide-chevron-right')).toBeNull();
    expect(container.querySelector('svg.lucide-chevron-down')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('[aria-expanded]')).toBeNull();
  });

  it('空占位 + 非 streaming → 「思考过程」+ 右侧「远端未传输」：div 形态、无展开箭头', () => {
    const { container } = render(<ThinkingSection content="" placeholder />);
    expect(screen.getByText('思考过程')).toBeInTheDocument();
    expect(screen.getByText('远端未传输')).toBeInTheDocument();
    expect(container.querySelector('svg.lucide-chevron-right')).toBeNull();
    expect(container.querySelector('svg.lucide-chevron-down')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
  });

  it('placeholder + 空正文 → 整块仍渲染（不再因空 content 提前返回 null）', () => {
    const { container } = render(<ThinkingSection content="" placeholder />);
    expect(container.firstChild).not.toBeNull();
  });

  it('placeholder 为假（缺省）→ 现有行为不变：展开箭头在场、无占位文案', () => {
    const { container } = render(<ThinkingSection content="本地思考" />);
    expect(container.querySelector('svg.lucide-chevron-right')).not.toBeNull();
    expect(screen.queryByText('远端未传输')).not.toBeInTheDocument();
  });

  it('非空占位（本地思考并入）→ 回到 button 形态：展开箭头照常、远端未传输标记保留、点击可展开', () => {
    const { container } = render(<ThinkingSection content="本地思考" placeholder />);
    expect(container.querySelector('button')).not.toBeNull();
    expect(container.querySelector('svg.lucide-chevron-right')).not.toBeNull();
    expect(screen.getByText('远端未传输')).toBeInTheDocument();
    expect(container.querySelector('button')!.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByText(/思考过程/));
    expect(screen.getByText('本地思考')).toBeInTheDocument();
    expect(container.querySelector('button')!.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('svg.lucide-chevron-down')).not.toBeNull();
  });
});

// === wire 截断展开（2026-10-14 P0-2）===
// truncated + messageId 置位时展开区提供「展开完整思考」：经 ipc.session.
// getMessageThinking 拉全量 → store.expandThinking 归并（真实 store 验证）。
describe('ThinkingSection：thinking wire 截断展开', () => {
  const getMessageThinkingMock = vi.fn();

  beforeEach(() => {
    getMessageThinkingMock.mockReset();
    (globalThis as unknown as { window: { api: unknown } }).window.api = {
      session: { getMessageThinking: getMessageThinkingMock },
    };
    useStreamStore.getState().reset();
  });

  function hydrateTruncated(): void {
    useStreamStore.getState().hydrateFromEvents('m-sec', [
      { id: 'w0', messageId: 'm-sec', seq: 0, eventType: 'thinking_delta', payload: { delta: '预览文本' }, createdAt: 1 },
      { id: 'w1', messageId: 'm-sec', seq: 1, eventType: 'final', payload: { status: 'done' }, createdAt: 2 },
      { id: 'wm', messageId: 'm-sec', seq: 1_000_000_000, eventType: 'thinking_truncated', payload: { fullChars: 5000 }, createdAt: 3 },
    ]);
  }

  it('truncated 置位 → 展开后出现「展开完整思考」；点击拉全量并归并入 store', async () => {
    hydrateTruncated();
    getMessageThinkingMock.mockResolvedValueOnce({ runs: [{ seq: 0, delta: '全'.repeat(5000) }] });
    render(<ThinkingSection content="预览文本" truncated messageId="m-sec" />);
    fireEvent.click(screen.getByText(/思考过程/));
    fireEvent.click(screen.getByText('展开完整思考'));
    await waitFor(() => {
      expect(getMessageThinkingMock).toHaveBeenCalledWith('m-sec');
    });
    await waitFor(() => {
      const s = useStreamStore.getState().streams.get('m-sec');
      expect(s?.thinking).toHaveLength(5000);
      expect(s?.thinkingTruncated).toBeUndefined();
    });
  });

  it('拉取失败 → 显示重试提示，预览保留（不吞错不崩）', async () => {
    hydrateTruncated();
    getMessageThinkingMock.mockRejectedValueOnce(new Error('IPC down'));
    render(<ThinkingSection content="预览文本" truncated messageId="m-sec" />);
    fireEvent.click(screen.getByText(/思考过程/));
    fireEvent.click(screen.getByText('展开完整思考'));
    expect(await screen.findByText('加载失败，点击重试')).toBeInTheDocument();
    expect(useStreamStore.getState().streams.get('m-sec')?.thinking).toBe('预览文本');
  });

  it('未置 truncated（普通历史/实时）→ 无展开按钮，不触发拉取', () => {
    render(<ThinkingSection content="完整思考内容" />);
    fireEvent.click(screen.getByText(/思考过程/));
    expect(screen.queryByText('展开完整思考')).not.toBeInTheDocument();
    expect(getMessageThinkingMock).not.toHaveBeenCalled();
  });
});

// === 快照水合懒拉（2026-12-27 第五批 Task 7，设计 §G.2.13）===
// 巨型消息在 getMessages / loadOlder 改走生产端聚合快照后没有折叠事件日志；用户点
// 「展开完整思考」时先经 session:getMessageEvents 懒拉该消息的 wire 事件、hydrateFromEvents
// 重建完整折叠，再走既有 expandThinking 归并。
describe('ThinkingSection：快照水合懒拉（生产端聚合快照）', () => {
  const getMessageThinkingMock = vi.fn();
  const getMessageEventsMock = vi.fn();

  beforeEach(() => {
    getMessageThinkingMock.mockReset();
    getMessageEventsMock.mockReset();
    (globalThis as unknown as { window: { api: unknown } }).window.api = {
      session: {
        getMessageThinking: getMessageThinkingMock,
        getMessageEvents: getMessageEventsMock,
      },
    };
    useStreamStore.getState().reset();
  });

  function snapTruncated(): StreamSnapshot {
    return {
      coveredThroughSeq: 1,
      firstCreatedAt: 10,
      state: {
        thinking: '预览文本',
        text: '',
        status: 'done',
        thinkingTruncated: true,
        thinkingFullChars: 5000,
        todos: [],
        thinkingPlaceholder: false,
        toolStarts: [],
        toolResults: [],
        dispatchStarts: [],
        dispatchStatuses: [],
        segs: [{ kind: 'thinking', text: '预览文本' }],
        timeline: [
          { seq: 0, type: 'thinking_delta' },
          { seq: 1, type: 'final' },
        ],
        markers: [{ seq: THINKING_TRUNCATED_SEQ, type: 'thinking_truncated' }],
        realMonotonic: true,
        markersMonotonic: true,
        processedCount: 3,
      },
    };
  }

  function wireEvents(): MessageEventRow[] {
    return [
      { id: 'w0', messageId: 'm-snap', seq: 0, eventType: 'thinking_delta', payload: { delta: '预览文本' }, createdAt: 1 },
      { id: 'w1', messageId: 'm-snap', seq: 1, eventType: 'final', payload: { status: 'done' }, createdAt: 2 },
      { id: 'wm', messageId: 'm-snap', seq: THINKING_TRUNCATED_SEQ, eventType: 'thinking_truncated', payload: { fullChars: 5000 }, createdAt: 3 },
    ];
  }

  it('快照水合：点展开先懒拉事件再展开，getMessageEvents 调一次、thinking 全量、截断标志清除', async () => {
    useStreamStore.getState().hydrateFromSnapshot('m-snap', snapTruncated(), '正文');
    expect(isSnapshotHydrated('m-snap')).toBe(true);
    const full = '全'.repeat(5000);
    getMessageThinkingMock.mockResolvedValueOnce({ runs: [{ seq: 0, delta: full }] });
    getMessageEventsMock.mockResolvedValueOnce({ events: wireEvents() });
    render(<ThinkingSection content="预览文本" truncated messageId="m-snap" fallbackBody="正文" />);
    fireEvent.click(screen.getByText(/思考过程/));
    fireEvent.click(screen.getByText('展开完整思考'));

    await waitFor(() => expect(getMessageThinkingMock).toHaveBeenCalledWith('m-snap'));
    await waitFor(() => expect(getMessageEventsMock).toHaveBeenCalledWith('m-snap'));
    await waitFor(() => {
      const s = useStreamStore.getState().streams.get('m-snap')!;
      expect(s.thinking).toBe(full);
      expect(s.thinkingTruncated).toBeUndefined();
      expect(s.text).toBe('正文');
    });
    expect(getMessageEventsMock).toHaveBeenCalledTimes(1);
    expect(isSnapshotHydrated('m-snap')).toBe(false);
  });

  it('懒拉事件失败 → 落「加载失败，点击重试」，预览保留且可重试成功', async () => {
    useStreamStore.getState().hydrateFromSnapshot('m-snap', snapTruncated(), '正文');
    getMessageThinkingMock.mockResolvedValueOnce({ runs: [{ seq: 0, delta: '全'.repeat(5000) }] });
    getMessageEventsMock.mockRejectedValueOnce(new Error('IPC down'));
    render(<ThinkingSection content="预览文本" truncated messageId="m-snap" fallbackBody="正文" />);
    fireEvent.click(screen.getByText(/思考过程/));
    fireEvent.click(screen.getByText('展开完整思考'));

    expect(await screen.findByText('加载失败，点击重试')).toBeInTheDocument();
    expect(getMessageEventsMock).toHaveBeenCalledTimes(1);
    expect(isSnapshotHydrated('m-snap')).toBe(true);
    expect(useStreamStore.getState().streams.get('m-snap')?.thinking).toBe('预览文本');

    getMessageThinkingMock.mockResolvedValueOnce({ runs: [{ seq: 0, delta: '全'.repeat(5000) }] });
    getMessageEventsMock.mockResolvedValueOnce({ events: wireEvents() });
    fireEvent.click(screen.getByText('加载失败，点击重试'));
    await waitFor(() => {
      expect(useStreamStore.getState().streams.get('m-snap')?.thinking).toHaveLength(5000);
    });
    expect(getMessageEventsMock).toHaveBeenCalledTimes(2);
  });

  it('非快照水合（普通事件路径）：展开不调 getMessageEvents', async () => {
    useStreamStore.getState().hydrateFromEvents('m-sec', wireEvents());
    getMessageThinkingMock.mockResolvedValueOnce({ runs: [{ seq: 0, delta: '全'.repeat(5000) }] });
    render(<ThinkingSection content="预览文本" truncated messageId="m-sec" />);
    fireEvent.click(screen.getByText(/思考过程/));
    fireEvent.click(screen.getByText('展开完整思考'));
    await waitFor(() => {
      expect(useStreamStore.getState().streams.get('m-sec')?.thinking).toHaveLength(5000);
    });
    expect(getMessageEventsMock).not.toHaveBeenCalled();
  });
});
