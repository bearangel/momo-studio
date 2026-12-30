// renderer/src/components/im/MessageList.scroll-contract.test.tsx
//
// Task 6（时间线虚拟化 §2.2 滚动语义映射表）：MessageList → Virtuoso 接线的
// 组件级合同锁。jsdom 量不了真滚动（设计已知限制 4：滚动语义回归锁以数据层
// 断言为主）——本文件 mock react-virtuoso 的 Virtuoso 组件为「记录 props +
// 全量渲染 itemContent + 记录 scrollToIndex」的替身，从 props 面直接锁合同：
//
//   - 贴底：首挂载 initialTopMostItemIndex 落末行（data 空间）+ 首数据不置
//     forceSticky（挂载贴底归 initialTopMostItemIndex，防残留位把上滑浏览的
//     用户拽回底部）；自己发消息 / system 回执行 → forceSticky 置位、
//     followOutput 消费一次后清；agent 追加不置位（isAtBottom 分支）
//   - 翻页：startReached → loadOlder(sessionId)（防抖在 store，不在此锁）
//   - prepend 锚定：前置拼接 K 行 → firstItemIndex 递减 K；尾部追加不动；
//     会话切换重置满容量基准
//   - 定位桥：挂载注册 / 卸载注销；scrollToMessage = flatIndexOf（data 空间）
//     → scrollToIndex({ align: 'center' }) → 双 rAF → 锚点闪烁；查表 miss false
//
// 真滚动行为（锚定补偿）不在 jsdom 断言——Task 1 真机 spike 实证范围有限
// （其 SIZE_INCREASED 贴底判定测的是数据装载后 ~100ms 武装窗内的单次增长，
// 不覆盖持续流式——见文末 M2 兜底 describe 注释与 spec 附录 B6）；流式贴底
// 兜底（stream 订阅 + atBottom 门控）在本文件 props 面直接锁合同。DOM 行集
// 断言（真 Virtuoso + VirtuosoMockContext）见 MessageList.test.tsx /
// MessageList.autoscroll.test.tsx。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ImMessage, TaskRow, PendingDispatchState } from '../../ipc/types';
import { unregisterTimelineScroll, getTimelineScroll } from '../../lib/timeline-scroll-bridge';
import { INITIAL_FIRST_ITEM_INDEX } from '../../lib/timeline-scroll';

// ── react-virtuoso 替身：记录最近 props / scrollToIndex 调用，全量渲染行 ────
// vi.hoisted：工厂在模块加载期执行，捕获表必须先于 vi.mock 注册存在。
const captured = vi.hoisted(() => ({
  /** 最近一次渲染收到的 Virtuoso props（data / firstItemIndex / followOutput 等） */
  lastProps: null as Record<string, unknown> | null,
  /** scrollToIndex 调用记录（桥定位断言） */
  scrollToIndexCalls: [] as Array<{ index: number | 'LAST'; align?: string }>,
  /** 实例挂载次数（key 变化重挂的观测面——前置拼接重挂断言用） */
  mountCount: 0,
}));

vi.mock('react-virtuoso', async () => {
  const React = await vi.importActual<typeof import('react')>('react');
  const FakeVirtuoso = React.forwardRef<unknown, Record<string, unknown>>((props, ref) => {
    // hooks 先行（零参短路返回在前会违反 rules-of-hooks）
    React.useEffect(() => {
      captured.mountCount += 1;
    }, []);
    React.useImperativeHandle(
      ref,
      () => ({
        scrollToIndex: (loc: { index: number | 'LAST'; align?: string }) => {
          captured.scrollToIndexCalls.push(loc);
        },
      }),
      [],
    );
    // React DEV 的组件栈采样会用**零参**重调函数组件（react-dom 18.3
    // describeNativeComponentFrame 对 construct=false 走 `fn()`——打印任何 DEV
    // 告警时触发）。零参调用必须短路返回：不短路会把捕获表写成 undefined
    // （真实 Virtuoso 的行有 key，不触发 key 告警；替身的行必须带 key，见下）
    if (props === undefined) return null;
    captured.lastProps = props;
    // 全量渲染（替身不做虚拟化——行集 DOM 断言由真 Virtuoso 文件负责，这里
    // 只为定位桥的「行在 DOM」前置）；itemContent 收绝对空间 index（fii + dataIdx）
    // ——对齐真 Virtuoso 契约（Task 1 判定①），顺带锻炼被测组件的索引换算；
    // 行必须带 key（真 Virtuoso 的 computeItemKey 由其内部包装承担——替身自己给）
    const data = props.data as readonly unknown[] | undefined;
    const itemContent = props.itemContent as
      | ((index: number, item: unknown) => ReactNode)
      | undefined;
    const fii = props.firstItemIndex as number;
    const components = props.components as
      | { Header?: React.ComponentType<unknown>; Footer?: React.ComponentType<unknown> }
      | undefined;
    const { Header, Footer } = components ?? {};
    const computeItemKey = props.computeItemKey as
      | ((index: number, item: unknown) => React.Key)
      | undefined;
    return (
      <div className={props.className as string | undefined} data-virtuoso-scroller="">
        {Header ? <Header /> : null}
        {(data ?? []).map((row, i) => (
          <React.Fragment key={computeItemKey?.(fii + i, row) ?? i}>
            {itemContent?.(fii + i, row)}
          </React.Fragment>
        ))}
        {Footer ? <Footer /> : null}
      </div>
    );
  });
  return {
    Virtuoso: FakeVirtuoso,
    // 契约文件不消费 MockContext（替身不做测量）——保形导出防 import 崩
    VirtuosoMockContext: {
      Provider: ({ children }: { children: ReactNode }) => <>{children}</>,
    },
  };
});

// ── store mock（收窄：selector 透传 + subscribe/getState，同 MessageList.test）──
const { sessionState, taskState, streamState } = vi.hoisted(() => ({
  sessionState: {
    activeSessionId: 'sess-room' as string | null,
    messagesBySession: new Map<string, ImMessage[]>(),
    loading: false,
    loadingOlderBySession: new Map<string, boolean>(),
    hasMoreBySession: new Map<string, boolean>(),
    loadOlder: vi.fn(),
    pendingDispatchBySession: new Map<string, unknown>(),
  },
  taskState: { tasks: [] as TaskRow[] },
  streamState: { streams: new Map<string, unknown>(), listeners: new Set<() => void>() },
}));

vi.mock('../../stores/session.store', () => ({
  useSessionStore: Object.assign(
    (selector: (s: typeof sessionState) => unknown) => selector(sessionState),
    { getState: () => sessionState },
  ),
}));
vi.mock('../../stores/task.store', () => ({
  useTaskStore: Object.assign((selector: (s: typeof taskState) => unknown) => selector(taskState), {
    getState: () => taskState,
  }),
}));
vi.mock('../../stores/stream.store', () => ({
  useStreamStore: Object.assign(
    (selector: (s: { streams: Map<string, unknown> }) => unknown) =>
      selector({ streams: streamState.streams }),
    {
      // 真订阅语义（M2 兜底回接的测试面）：注册监听、退订移除——既有用例不触发
      subscribe: (cb: () => void) => {
        streamState.listeners.add(cb);
        return () => {
          streamState.listeners.delete(cb);
        };
      },
      getState: () => ({ streams: streamState.streams }),
    },
  ),
}));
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
    sender: 'owner',
    body: '',
    eventType: 'm.room.message',
    streamSessionId: null,
    parentStreamSessionId: null,
    segmentOf: null,
    segmentIndex: null,
    status: 'done',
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

/** 基础场景：owner 问 + agent 答（两条独立行 / 一组，行容器由被测组件提供） */
function baseScene(): ImMessage[] {
  return [
    makeMsg({ id: 'u1', sender: 'owner', body: '第一条' }),
    makeMsg({ id: 'a1', sender: '@bot:server', body: '回答一' }),
    makeMsg({ id: 'a2', sender: '@bot:server', body: '回答二' }),
  ];
}

function setMessages(messages: ImMessage[]): void {
  sessionState.messagesBySession = new Map([['sess-room', messages]]);
}

/** 取最近渲染的 Virtuoso props（替身记录） */
function props(): Record<string, unknown> {
  if (captured.lastProps === null) throw new Error('Virtuoso 未渲染');
  return captured.lastProps;
}

/** 调用被测组件的 followOutput（读 / 清 forceSticky 的真实行为面） */
function followOutput(isAtBottom: boolean): 'auto' | false {
  const cb = props().followOutput as (isAtBottom: boolean) => 'auto' | false;
  return cb(isAtBottom);
}

beforeEach(() => {
  captured.lastProps = null;
  captured.scrollToIndexCalls.length = 0;
  captured.mountCount = 0;
  sessionState.activeSessionId = 'sess-room';
  sessionState.loading = false;
  setMessages(baseScene());
  sessionState.loadingOlderBySession = new Map();
  sessionState.hasMoreBySession = new Map();
  sessionState.loadOlder = vi.fn().mockResolvedValue(undefined);
  taskState.tasks = [];
  streamState.streams = new Map();
  streamState.listeners.clear();
});

afterEach(() => {
  // 桥残留清理（用例失败未走 unmount 时防泄漏到下一用例）
  const api = getTimelineScroll();
  if (api !== null) unregisterTimelineScroll(api);
});

describe('贴底合同（§2.2 第 1 行：首渲染 / 会话切换 / 自己发消息）', () => {
  it('首挂载：initialTopMostItemIndex 落末行（data 空间索引，align end）', () => {
    render(<MessageList />);
    expect(props().initialTopMostItemIndex).toEqual({ index: 2, align: 'end' });
    // data 升序（旧→新）交虚拟列表
    expect(props().data).toHaveLength(3);
  });

  it('首数据渲染不置 forceSticky（挂载贴底归 initialTopMostItemIndex，防残留位拽回）', () => {
    // 末行是 owner（turn anchor）——首个数据渲染只同步游标不置位
    render(<MessageList />);
    expect(followOutput(false)).toBe(false);
    expect(followOutput(true)).toBe('auto'); // 在底部 → isAtBottom 分支正常跟随
  });

  it('自己发消息（owner 末行追加）→ forceSticky 置位，followOutput 消费一次后清', () => {
    const { rerender } = render(<MessageList />);
    expect(followOutput(false)).toBe(false); // 前置：无残留位
    setMessages([...baseScene(), makeMsg({ id: 'own-1', sender: 'owner', body: '我刚发送的' })]);
    rerender(<MessageList />);
    // 用户在上方浏览历史（isAtBottom=false）也贴底（2026-09-06 修复语义）
    expect(followOutput(false)).toBe('auto');
    // 消费一次后清——下一次 agent 追加回到 isAtBottom 分支
    expect(followOutput(false)).toBe(false);
  });

  it('system 回执行到达 → 仍贴底（回执唤醒回合，§5.3 isTurnAnchor 口径）', () => {
    const { rerender } = render(<MessageList />);
    setMessages([
      ...baseScene(),
      makeMsg({
        id: 'r1',
        sender: 'system',
        body: '【dispatch 回执自动送达】任务链 ch-1（第 1 轮）已完成（工具调用 5 次）。',
        contextJson: JSON.stringify({ kind: 'receipt', taskId: 'ch-1', round: 1, status: 'completed' }),
      }),
    ]);
    rerender(<MessageList />);
    expect(followOutput(false)).toBe('auto');
    expect(followOutput(false)).toBe(false);
  });

  it('agent 追加 → 不置位：非底部不跟随（不打断浏览历史）、底部跟随', () => {
    const { rerender } = render(<MessageList />);
    setMessages([...baseScene(), makeMsg({ id: 'a3', sender: '@bot:server', body: '新回复' })]);
    rerender(<MessageList />);
    expect(followOutput(false)).toBe(false);
    expect(followOutput(true)).toBe('auto');
  });

  it('会话切换：基准重置 + 首数据不置位（贴底由 key 重挂接管）', () => {
    const { rerender } = render(<MessageList />);
    setMessages([...baseScene(), makeMsg({ id: 'own-1', sender: 'owner', body: '刚发的' })]);
    rerender(<MessageList />);
    expect(followOutput(false)).toBe('auto'); // 前置：置位已被消费

    // 切到另一会话（行数恰好相同——覆盖「行数相等时 followOutput 不触发」的
    // 等行数切换边角：贴底不依赖 totalCount 变化）
    const otherScene = [
      makeMsg({ id: 'v1', sessionId: 'sess-other', sender: 'owner', body: '另一会话一' }),
      makeMsg({ id: 'v2', sessionId: 'sess-other', sender: '@bot:server', body: '另一会话二' }),
      makeMsg({ id: 'v3', sessionId: 'sess-other', sender: 'owner', body: '另一会话三' }),
    ];
    sessionState.activeSessionId = 'sess-other';
    sessionState.messagesBySession = new Map([
      ['sess-room', baseScene()],
      ['sess-other', otherScene],
    ]);
    rerender(<MessageList />);
    // 末行是 turn anchor 的另一会话——切换渲染不置位（(a) 段重置，贴底归
    // key 重挂 + initialTopMostItemIndex）
    expect(followOutput(false)).toBe(false);
    // data 已换成新会话的行（升序）
    expect((props().data as { message: { id: string } }[]).map((r) => r.message.id)).toEqual([
      'v1',
      'v2',
      'v3',
    ]);
  });
});

describe('翻页与 prepend 锚定合同（§2.2 第 4 / 5 行）', () => {
  it('startReached → loadOlder(activeSessionId)', () => {
    render(<MessageList />);
    const startReached = props().startReached as (index: number) => void;
    startReached(0);
    expect(sessionState.loadOlder).toHaveBeenCalledWith('sess-room');
  });

  it('前置拼接 K 行 → firstItemIndex 递减 K（净增行数，去重后）', () => {
    const { rerender } = render(<MessageList />);
    expect(props().firstItemIndex).toBe(INITIAL_FIRST_ITEM_INDEX);
    // 翻页前置拼接 2 行（旧首行 u1 平移到下标 2）
    setMessages([
      makeMsg({ id: 'old-1', sender: 'owner', body: '更早一' }),
      makeMsg({ id: 'old-2', sender: 'owner', body: '更早二' }),
      ...baseScene(),
    ]);
    rerender(<MessageList />);
    expect(props().firstItemIndex).toBe(INITIAL_FIRST_ITEM_INDEX - 2);
    // 尾部追加不动基准（data 增长 ≠ prepend）
    setMessages([
      makeMsg({ id: 'old-1', sender: 'owner', body: '更早一' }),
      makeMsg({ id: 'old-2', sender: 'owner', body: '更早二' }),
      ...baseScene(),
      makeMsg({ id: 'a3', sender: '@bot:server', body: '新回复' }),
    ]);
    rerender(<MessageList />);
    expect(props().firstItemIndex).toBe(INITIAL_FIRST_ITEM_INDEX - 2);
  });

  it('会话切换 → firstItemIndex 重置满容量基准', () => {
    const { rerender } = render(<MessageList />);
    setMessages([makeMsg({ id: 'old-1', sender: 'owner', body: '更早一' }), ...baseScene()]);
    rerender(<MessageList />);
    expect(props().firstItemIndex).toBe(INITIAL_FIRST_ITEM_INDEX - 1);
    sessionState.activeSessionId = 'sess-other';
    sessionState.messagesBySession = new Map([
      ['sess-room', baseScene()],
      ['sess-other', [makeMsg({ id: 'v1', sender: 'owner', body: '另一会话' })]],
    ]);
    rerender(<MessageList />);
    expect(props().firstItemIndex).toBe(INITIAL_FIRST_ITEM_INDEX);
  });
});

describe('定位桥合同（§2.2 第 6 行；Task 7 的两锚点消费）', () => {
  it('挂载注册 / 卸载注销', () => {
    expect(getTimelineScroll()).toBeNull();
    const { unmount } = render(<MessageList />);
    expect(getTimelineScroll()).not.toBeNull();
    unmount();
    expect(getTimelineScroll()).toBeNull();
  });

  it('scrollToMessage：flatIndexOf 查表 → scrollToIndex 居中（data 空间索引）→ 锚点闪烁', async () => {
    render(<MessageList />);
    const ok = await getTimelineScroll()!.scrollToMessage('a1');
    expect(ok).toBe(true);
    // data 空间索引（u1=0, a1=1, a2=2）——Task 1 判定①：scrollToIndex 收 data 空间
    expect(captured.scrollToIndexCalls).toEqual([{ index: 1, align: 'center' }]);
    // 双 rAF 后行在 DOM（替身全量渲染）且闪烁类已挂
    const el = document.getElementById('msg-a1');
    expect(el).not.toBeNull();
    expect(el!.classList.contains('msg-flash')).toBe(true);
    // 行内容按绝对空间 index 换算后仍落在正确行（替身以 fii + dataIdx 调用——
    // a1/a2 是组行（AgentReplyRow 的行容器锚点），u1 是独立行（气泡桩））
    const anchorIds = ['u1', 'a1', 'a2'].map((id) => document.getElementById(`msg-${id}`)?.id);
    expect(anchorIds).toEqual(['msg-u1', 'msg-a1', 'msg-a2']);
    expect(screen.getAllByTestId('bubble').map((b) => b.dataset.msgId)).toEqual(['u1']);
  });

  it('查表 miss（消息不在数据窗口）→ false 且不触发滚动', async () => {
    render(<MessageList />);
    const ok = await getTimelineScroll()!.scrollToMessage('ghost');
    expect(ok).toBe(false);
    expect(captured.scrollToIndexCalls).toHaveLength(0);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 头脚组件接线（Task 6 传导 Minor #1）：旧滚动容器的顶部两态提示（加载历史中 /
// 已到顶部）与底部排队占位随虚拟化迁入 components.Header/Footer——替身渲染
// Header/Footer 的路径上锁三态接线（组件自订阅 store，状态改 sessionState
// 后 rerender 生效）。
describe('头脚组件三态接线（components.Header/Footer）', () => {
  it('TimelineHeader：翻页中（loadingOlder）→「加载历史中…」；非加载中不放到底提示', () => {
    sessionState.loadingOlderBySession = new Map([['sess-room', true]]);
    render(<MessageList />);
    expect(screen.getByText('加载历史中…')).toBeInTheDocument();
    // 加载中优先于到底提示（hasMore 缺席 = true 本也不触发到底行）
    expect(screen.queryByText('— 已到顶部 —')).not.toBeInTheDocument();
  });

  it('TimelineHeader：到底（hasMore=false 且非加载中且有消息）→「— 已到顶部 —」；默认态两提示皆不渲染', () => {
    // 默认态：loadingOlder 缺席（false）、hasMore 缺席（true）→ 两提示皆不在
    const { rerender } = render(<MessageList />);
    expect(screen.queryByText('加载历史中…')).not.toBeInTheDocument();
    expect(screen.queryByText('— 已到顶部 —')).not.toBeInTheDocument();
    sessionState.hasMoreBySession = new Map([['sess-room', false]]);
    rerender(<MessageList />);
    expect(screen.getByText('— 已到顶部 —')).toBeInTheDocument();
  });

  it('TimelineFooter：启动期排队占位（pendingDispatch）→ 占位气泡渲染；无占位不渲染', () => {
    const { rerender } = render(<MessageList />);
    expect(screen.queryByTestId('pending-dispatch-bubble')).not.toBeInTheDocument();
    // 底部悬浮输入区占位：高度跟随主体的 --composer-overlay-height（默认 122px = 上留白 16 + 卡片 90 + 下留白 16）
    const spacer = screen.getByTestId('composer-overlay-spacer');
    expect(spacer.style.height).toBe('var(--composer-overlay-height, 122px)');
    const pending: PendingDispatchState = {
      sessionId: 'sess-room',
      count: 2,
      timedOut: false,
      agentName: '小助手',
      iconEmoji: '',
    };
    sessionState.pendingDispatchBySession = new Map([['sess-room', pending]]);
    rerender(<MessageList />);
    expect(screen.getByTestId('pending-dispatch-bubble')).toBeInTheDocument();
  });
});

// ── 流式增长贴底（M2 兜底回接）──────────────────────────────────────────────
// spec 已知限制 3 的兜底锚点：Virtuoso 的 SIZE_INCREASED realign 只在数据/prop
// 变化后的 ~100ms 武装窗内生效（dist 源码实证：h 订阅 setTimeout 100ms 自毁、
// 武装事件仅 totalCount / followOutput / autoscrollToBottom prop）——持续流式
// 期间（无新行、无 prop 变化）无武装事件，realign 永远不触发（真机探针实证：
// 15 批增长漂移 21→481px 无一次回贴）。兜底 = stream store 订阅 + rAF 逐批
// scrollToIndex('LAST')，门控 atBottomStateChange（120px 窗——旧 isNearBottomRef
// 语义，上滑即停、不打断浏览历史）。
/** 等待 rAF 提交（jsdom rAF 实帧；兜底在 rAF 后才发 scrollToIndex） */
async function waitRAF(): Promise<void> {
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
}

/** 模拟一条流 store 批次（zustand 订阅回调逐个触发） */
function fireStreamBatch(): void {
  for (const cb of [...streamState.listeners]) cb();
}

describe('流式增长贴底（M2 兜底回接——stream 订阅 + atBottom 门控）', () => {
  it('atBottom 时流批次到达 → rAF 后 scrollToIndex 末行 end', async () => {
    render(<MessageList />);
    captured.scrollToIndexCalls.length = 0;
    // Virtuoso 通知「在底部」（120px 窗内）
    (props().atBottomStateChange as (b: boolean) => void)(true);
    fireStreamBatch();
    await waitRAF();
    expect(captured.scrollToIndexCalls).toContainEqual({ index: 'LAST', align: 'end' });
  });

  it('非底部（用户上滑 >120px）→ 流批次不跟（不打断浏览历史）', async () => {
    render(<MessageList />);
    captured.scrollToIndexCalls.length = 0;
    (props().atBottomStateChange as (b: boolean) => void)(false);
    fireStreamBatch();
    await waitRAF();
    expect(captured.scrollToIndexCalls).toHaveLength(0);
  });

  it('批次后、rAF 前用户上滑翻假 → 该帧不滚（rAF 内二次门控）', async () => {
    render(<MessageList />);
    captured.scrollToIndexCalls.length = 0;
    (props().atBottomStateChange as (b: boolean) => void)(true);
    fireStreamBatch();
    // 批次已到、rAF 未跑——用户在帧间上滑翻假
    (props().atBottomStateChange as (b: boolean) => void)(false);
    await waitRAF();
    expect(captured.scrollToIndexCalls).toHaveLength(0);
  });

  it('卸载后流批次不滚（订阅退订，防孤儿回调）', async () => {
    const { unmount } = render(<MessageList />);
    captured.scrollToIndexCalls.length = 0;
    (props().atBottomStateChange as (b: boolean) => void)(true);
    unmount();
    fireStreamBatch();
    await waitRAF();
    expect(captured.scrollToIndexCalls).toHaveLength(0);
  });
});

describe('heightEstimates 合同（行高估算 → 修大型会话底部弹跳）', () => {
  it('向 Virtuoso 传入与 flatRows 等长同序的逐行高度估算（非负有限数）', () => {
    render(<MessageList />);
    const est = props().heightEstimates as number[];
    expect(Array.isArray(est)).toBe(true);
    expect(est).toHaveLength(3);
    for (const h of est) {
      expect(Number.isFinite(h)).toBe(true);
      expect(h).toBeGreaterThan(0);
    }
    // owner 行按气泡估算：至少包含行内边距 + 文本行（> 32）
    expect(est[0]).toBeGreaterThan(32);
    // agent 组末行含组级状态行，估得比同组首行高
    expect(est[2]).toBeGreaterThan(est[1] ?? 0);
  });

  it('行集变化（追加消息）→ 估算数组随 flatRows 重算并保持等长', () => {
    const { rerender } = render(<MessageList />);
    const before = props().heightEstimates as number[];
    setMessages([...baseScene(), makeMsg({ id: 'own-2', sender: 'owner', body: '追加的新消息' })]);
    rerender(<MessageList />);
    const after = props().heightEstimates as number[];
    expect(after).toHaveLength(4);
    expect(after[0]).toBe(before[0]);
  });
});

describe('前置拼接重挂（loadOlder 翻页 / 大数据量替换）', () => {
  /** 给元素装几何桩（jsdom 无布局——锚点捕获只读 rect.top / rect.bottom） */
  function setRect(el: Element, top: number, height: number): void {
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () =>
        ({
          top,
          bottom: top + height,
          left: 0,
          right: 400,
          width: 400,
          height,
          x: 0,
          y: top,
          toJSON: () => ({}),
        }) as unknown as DOMRect,
    });
  }

  it('前置拼接时重挂 Virtuoso（key 代数变化 → 新实例带全量估算，initial 落点 0 由 scrollToIndex 回锚）', () => {
    const { rerender } = render(<MessageList />);
    const scroller = document.querySelector('[data-virtuoso-scroller]');
    expect(scroller).not.toBeNull();
    setRect(scroller!, 0, 500);
    const rowEls = [...document.querySelectorAll('[data-ml-row]')];
    expect(rowEls).toHaveLength(3);
    // 视口顶 = 0：u1 顶部 −20（部分滚出视口），a1 顶部 80，a2 顶部 160
    setRect(rowEls[0]!, -20, 100);
    setRect(rowEls[1]!, 80, 80);
    setRect(rowEls[2]!, 160, 80);
    expect(captured.mountCount).toBe(1);

    setMessages([makeMsg({ id: 'old-0', sender: 'owner', body: '更早的一条' }), ...baseScene()]);
    rerender(<MessageList />);

    // key 代数变化 → 重挂（新实例）：initialTopMostItemIndex 走 0（Ke 短路跳过 4 帧
    // 隐藏态），锚点定位与旧画面遮罩由 layout effect 的 rAF 循环接管
    expect(captured.mountCount).toBe(2);
    expect(props().initialTopMostItemIndex).toBe(0);
    expect(props().heightEstimates).toHaveLength(4);
    expect(props().firstItemIndex).toBe(INITIAL_FIRST_ITEM_INDEX - 1);
  });

  it('无可见行锚点（如 jsdom 几何全 0）→ 不重挂，保留原 firstItemIndex 前置拼接语义', () => {
    const { rerender } = render(<MessageList />);
    expect(captured.mountCount).toBe(1);
    setMessages([makeMsg({ id: 'old-0', sender: 'owner', body: '更早的一条' }), ...baseScene()]);
    rerender(<MessageList />);
    expect(captured.mountCount).toBe(1);
    expect(props().firstItemIndex).toBe(INITIAL_FIRST_ITEM_INDEX - 1);
    expect(props().initialTopMostItemIndex).toEqual({ index: 3, align: 'end' });
  });
});
