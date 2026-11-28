// renderer/src/components/im/InFlightPanel.test.tsx
//
// InFlightPanel（P2-D Task D2，spec 2026-10-13 §9）行为测试——Review Focus 五项：
//   1. 空在途：按钮无徽标；打开卡片显示空态文案「当前没有运行中的子任务」
//   2. 打开期间 2s 轮询：链转终态后下一帧从列表消失（真值驱动）
//   3. 取消：点击停止 → ipc.dispatch.cancelChain({ taskId })；不本地移除行
//      （乐观态不锁死）——轮询下一拍以主进程真值覆盖
//   4. subAgentName null → 降级渲染短 taskId（slice(0,8)），不出现空白名
//   5. 卸载清理 interval：clearInterval 被调 + 卸载后轮询不再发起
//
// mock 收窄在 IPC 边界（范式同 BubbleToolbar：换 window.api，接真实 ipc Proxy
// 走 wrapNamespace/wrapFunction——不 vi.mock client 模块，保真客户端包装层）；
// 列表数据用真实形状 InFlightChainView。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import type { InFlightChainView, ImMessage } from '../../ipc/types';
import { InFlightPanel } from './InFlightPanel';
import { useWriteGrantStore } from '../../stores/write-grant.store';
import { useSessionStore } from '../../stores/session.store';
import { useStreamStore, type StreamState } from '../../stores/stream.store';

// IPC 边界 mock：window.api.dispatch 只含被测面（listInFlight / cancelChain）
const listInFlightMock = vi.fn();
const cancelChainMock = vi.fn();
const mockApi = { dispatch: { listInFlight: listInFlightMock, cancelChain: cancelChainMock } };
(globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

/** 构造真实形状 InFlightChainView（默认有名子 agent，1 分钟前启动） */
function makeChain(overrides: Partial<InFlightChainView> = {}): InFlightChainView {
  return {
    taskId: 'task-000000000001',
    round: 2,
    sessionId: 'sess-1',
    pmAssignmentId: 'pm-inst-1',
    subAssignmentId: 'sub-inst-1',
    subStreamSessionId: 's-sub-1',
    pmStreamSessionId: 's-pm-1',
    startedAt: Date.now() - 60_000,
    subAgentName: '码农',
    ...overrides,
  };
}

/** 面板入口按钮（唯一 aria-expanded button；打开后行内另有停止按钮） */
function getToggleButton(): HTMLElement {
  const btn = document.querySelector<HTMLElement>('button[aria-expanded]');
  if (!btn) throw new Error('在途面板入口按钮未渲染');
  return btn;
}

/** 打开面板并冲刷首轮拉取的 promise 链（setChains 落地） */
async function openPanel(): Promise<void> {
  await act(async () => {
    fireEvent.click(getToggleButton());
  });
}

beforeEach(() => {
  listInFlightMock.mockReset().mockResolvedValue([]);
  cancelChainMock.mockReset().mockResolvedValue({ status: 'cancelled' });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('InFlightPanel — 空在途（focus 1）', () => {
  it('空在途 → 打开卡片空态文案「当前没有运行中的子任务」；按钮无徽标', async () => {
    listInFlightMock.mockResolvedValue([]);
    const { container } = render(<InFlightPanel sessionId="sess-1" />);

    await openPanel();

    // 空态文案 + 标题计数 0
    expect(screen.getByText('当前没有运行中的子任务')).toBeInTheDocument();
    expect(screen.getByText('在途子任务（0）')).toBeInTheDocument();

    // 收起后徽标不渲染（空在途 chains.length === 0）
    await act(async () => {
      fireEvent.click(getToggleButton());
    });
    const badge = getToggleButton().querySelector('span');
    expect(badge).toBeNull();
    expect(container.textContent).not.toMatch(/在途子任务/);
  });
});

describe('InFlightPanel — 2s 轮询（focus 2）', () => {
  it('打开 → 立即拉取 + 2s 周期轮询；链转终态后下一帧从列表消失', async () => {
    vi.useFakeTimers();
    const running = makeChain();
    // 帧序（P1-2 挂载即拉改造）：挂载①空 → 打开②[running] → +2s③[]（终态消失）
    listInFlightMock.mockResolvedValueOnce([]).mockResolvedValueOnce([running]).mockResolvedValue([]);

    render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();

    // 挂载即拉 + 打开即拉 = 2 次（P1-2 关闭态刷新改造后基线；按会话过滤——preload 位置参数契约）
    expect(listInFlightMock).toHaveBeenCalledTimes(2);
    expect(listInFlightMock).toHaveBeenCalledWith('sess-1');
    expect(screen.getByText('码农')).toBeInTheDocument();

    // +2s 下一帧：终态链消失，空态文案接管
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(listInFlightMock).toHaveBeenCalledTimes(3);
    expect(screen.queryByText('码农')).not.toBeInTheDocument();
    expect(screen.getByText('当前没有运行中的子任务')).toBeInTheDocument();
  });
});

describe('InFlightPanel — 单链取消（focus 3）', () => {
  it('停止按钮 → cancelChain({ taskId })；行不本地移除，轮询下一帧以真值覆盖', async () => {
    vi.useFakeTimers();
    const chain = makeChain({ taskId: 'task-cancel-me-1' });
    // 取消后首帧仍返回该链（主进程摘除有延迟）→ 再下一帧才消失：
    // 证明 UI 不乐观锁死（不本地删行），一切以轮询真值为准
    // 挂载①吃掉首个 Once（P1-2 挂载即拉）——前置空帧保打开②见 [chain]
    listInFlightMock.mockResolvedValueOnce([]).mockResolvedValueOnce([chain]).mockResolvedValueOnce([chain]).mockResolvedValue([]);

    render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();
    expect(screen.getByText('码农')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '停止 码农 的任务' }));
    });
    expect(cancelChainMock).toHaveBeenCalledTimes(1);
    expect(cancelChainMock).toHaveBeenCalledWith({ taskId: 'task-cancel-me-1' });

    // 点击取消后行仍在（未本地移除）——乐观态不锁死的反面：真值未消失就不消失
    expect(screen.getByText('码农')).toBeInTheDocument();

    // +2s 真值仍含该链 → 行保持；再 +2s 真值消失 → 行移除
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByText('码农')).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.queryByText('码农')).not.toBeInTheDocument();
  });
});

describe('InFlightPanel — 链行渲染与 null 降级（focus 4）', () => {
  it('链行：名 + 短 taskId 降级 + 轮次 + 运行时长 + 停止按钮；徽标计数', async () => {
    const named = makeChain({ taskId: 'task-named-00001', round: 3 });
    const unnamed = makeChain({
      taskId: 'abcdefgh12345678',
      round: 1,
      subAssignmentId: 'sub-inst-2',
      subAgentName: null, // D1 解析失败（成员已删）→ null 降级
    });
    listInFlightMock.mockResolvedValue([named, unnamed]);

    render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();

    // 有名链：名字 + 轮次 + 运行时长（60s 前 → 1m）+ 停止 aria-label
    expect(screen.getByText('码农')).toBeInTheDocument();
    expect(screen.getByText('第 3 轮')).toBeInTheDocument();
    // 两条链均 60s 前启动 → 各渲染一个 1m 运行时长
    expect(screen.getAllByText('1m')).toHaveLength(2);
    expect(screen.getByRole('button', { name: '停止 码农 的任务' })).toBeInTheDocument();

    // null 链：降级短 taskId（前 8 位），不渲染空白名
    expect(screen.getByText('abcdefgh')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '停止 abcdefgh 的任务' })).toBeInTheDocument();
    expect(screen.getByText('在途子任务（2）')).toBeInTheDocument();

    // 收起 → 徽标显示在途数 2（open === false && chains.length > 0）
    await act(async () => {
      fireEvent.click(getToggleButton());
    });
    expect(within(getToggleButton()).getByText('2')).toBeInTheDocument();
  });
});

describe('InFlightPanel — 卸载清理（focus 5）', () => {
  it('卸载 → clearInterval 被调；卸载后轮询不再发起', async () => {
    vi.useFakeTimers();
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    listInFlightMock.mockResolvedValue([makeChain()]);

    const { unmount } = render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();
    expect(listInFlightMock).toHaveBeenCalledTimes(2);

    // 轮询窗口内一次正常刷新，随后卸载（挂载①+打开②+2s 帧③）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(listInFlightMock).toHaveBeenCalledTimes(3);

    unmount();
    expect(clearIntervalSpy).toHaveBeenCalled();

    // 卸载后推进 3 个周期：不再有任何拉取（interval 已清）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    // spy 必须还原：fakeTimers + spyOn 组合下残留会让后续用例的组件卸载
    // 调 clearInterval 时抛 ReferenceError（2026-10-14 F3 用例暴露）
    clearIntervalSpy.mockRestore();
    // 相对断言（P1-2 改造后基线漂移防脆）：卸载推进后调用数不再增长
    const afterUnmount = listInFlightMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(listInFlightMock).toHaveBeenCalledTimes(afterUnmount);
  });
});

// === F3（2026-10-14 后台链授权卡死配套）：等待授权态 + 行内处置 ===
describe('InFlightPanel 等待授权（F3）', () => {
  const grantWriteMock = vi.fn();
  const denyWriteMock = vi.fn();

  beforeEach(() => {
    (globalThis as unknown as { window: { api: unknown } }).window.api = {
      dispatch: { listInFlight: listInFlightMock, cancelChain: cancelChainMock },
      sandbox: { grantWrite: grantWriteMock, denyWrite: denyWriteMock },
    };
    grantWriteMock.mockReset().mockResolvedValue(undefined);
    denyWriteMock.mockReset().mockResolvedValue(undefined);
    useWriteGrantStore.getState().__resetForTest();
  });

  function seedWaiting(): void {
    useWriteGrantStore.getState().receiveWriteBlocked({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      dirs: ['/ws/out'],
      command: 'mkdir -p out',
      streamSessionId: 's-sub-1',
      sourceAgentName: 'coder',
      sessionTitle: '团队功能与分工介绍',
    });
  }

  it('等待中的链：显示「等待授权」替代「第 N 轮」，出现授权/拒绝按钮、无停止按钮', async () => {
    listInFlightMock.mockResolvedValue([makeChain()]);
    render(<InFlightPanel sessionId="sess-1" />);
    seedWaiting();
    await openPanel();
    expect(screen.getByText('等待授权')).toBeInTheDocument();
    expect(screen.getByText('授权')).toBeInTheDocument();
    expect(screen.getByText('拒绝')).toBeInTheDocument();
    expect(screen.queryByLabelText(/停止 .+ 的任务/)).not.toBeInTheDocument();
  });

  it('点击授权 → sandbox.grantWrite(session 作用域) + 等待条目清除', async () => {
    listInFlightMock.mockResolvedValue([makeChain()]);
    render(<InFlightPanel sessionId="sess-1" />);
    seedWaiting();
    await openPanel();
    await act(async () => {
      fireEvent.click(screen.getByText('授权'));
    });
    expect(grantWriteMock).toHaveBeenCalledWith({ scope: 'session', key: 'sess-1', dirs: ['/ws/out'] });
    await act(async () => {});
    expect(useWriteGrantStore.getState().waitingByStream.has('s-sub-1')).toBe(false);
  });

  it('点击拒绝 → sandbox.denyWrite 广播 + 等待条目清除', async () => {
    listInFlightMock.mockResolvedValue([makeChain()]);
    render(<InFlightPanel sessionId="sess-1" />);
    seedWaiting();
    await openPanel();
    await act(async () => {
      fireEvent.click(screen.getByText('拒绝'));
    });
    expect(denyWriteMock).toHaveBeenCalledWith({ sessionId: 'sess-1', dirs: ['/ws/out'] });
    expect(useWriteGrantStore.getState().waitingByStream.has('s-sub-1')).toBe(false);
  });

  it('空 dirs 等待事件：授权禁用（提取失败防误授根目录），拒绝可用', async () => {
    listInFlightMock.mockResolvedValue([makeChain()]);
    render(<InFlightPanel sessionId="sess-1" />);
    useWriteGrantStore.getState().receiveWriteBlocked({
      sessionId: null, workspaceId: 'ws-1', dirs: [], command: 'x',
      streamSessionId: 's-sub-1', sourceAgentName: null, sessionTitle: null,
    });
    await openPanel();
    expect(screen.getByText('授权')).toBeDisabled();
    expect(screen.getByText('拒绝')).toBeEnabled();
  });
});

// === P1-2（2026-10-15 会话验收）：关闭态徽标刷新 ===
// 旧行为：chains 仅在 open 时轮询 → 面板关闭徽标恒 0，后台 dispatch 进行中
// 用户毫无感知。新行为：挂载即拉 + 关闭态 10s 低频轮询（打开态 2s 不变）。
describe('InFlightPanel — 关闭态徽标刷新（P1-2）', () => {
  it('面板未打开：挂载即拉一次 + 10s 周期轮询（徽标随真值更新）', async () => {
    vi.useFakeTimers();
    const running = makeChain();
    listInFlightMock.mockResolvedValueOnce([]).mockResolvedValueOnce([running]);

    const { container } = render(<InFlightPanel sessionId="sess-1" />);

    // 挂载即拉（不开面板）
    expect(listInFlightMock).toHaveBeenCalledTimes(1);

    // +10s 关闭态轮询拉到在途链 → 徽标 1（面板未开，无列表内容）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(listInFlightMock).toHaveBeenCalledTimes(2);
    const badge = getToggleButton().querySelector('span');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe('1');
    expect(container.textContent).not.toMatch(/在途子任务（/);
  });

  it('打开态维持 2s 节拍（不退化为 10s）', async () => {
    vi.useFakeTimers();
    listInFlightMock.mockResolvedValue([]);

    render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    // 挂载 1 次 + 打开即拉 1 次 + 2s 帧 1 次 = 3（10s 节拍下此处只会是 2）
    expect(listInFlightMock.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});

// === D8（2026-10-31 dispatch 卡透明化）：行内「活动 Ns 前」最后活动指示 ===
// 契约（预览 execution-trust-dispatch-card.html 定值清单）：行内「第 N 轮」后渲染
// 同款两态指示（tertiary 常态 / >STALL_WARN_MS warning 呼吸闪烁）；数据源
// stream.store.lastEventAt（subStreamSessionId → messageId 反查）；「等待授权」
// 行不叠加（已 warning 态）；子流无活动数据（消息未到/纯历史）不渲染。
describe('InFlightPanel — 最后活动指示（D8）', () => {
  /** 子 agent 消息行（streamSessionId 与 makeChain 默认 s-sub-1 对齐） */
  function makeSubMessage(overrides: Partial<ImMessage> = {}): ImMessage {
    return {
      id: 'm-sub-1',
      sessionId: 'sess-1',
      sender: '@sub:server',
      body: '',
      eventType: 'm.room.message',
      streamSessionId: 's-sub-1',
      parentStreamSessionId: 's-pm-1',
      segmentOf: null,
      segmentIndex: null,
      status: 'streaming',
      source: 'local',
      workspaceId: null,
      taskId: null,
      contextJson: null,
      createdAt: 0,
      updatedAt: 0,
      ...overrides,
    };
  }

  /** 子流 StreamState（仅 lastEventAt 相关面，其余字段与真实聚合输出同形） */
  function makeSubStream(lastEventAt: number | undefined): StreamState {
    return {
      thinking: '',
      text: '',
      toolCalls: [],
      todos: [],
      dispatches: [],
      status: 'streaming',
      events: [],
      segments: [],
      messageId: 'm-sub-1',
      startedAt: 0,
      ...(lastEventAt !== undefined ? { lastEventAt } : {}),
    };
  }

  /** 种入反查链：会话消息行 + streams 条目（缺省只种消息、无流） */
  function seedSubStream(lastEventAt?: number, withMessage = true): void {
    useSessionStore.setState({
      messagesBySession: new Map(
        withMessage ? [['sess-1', [makeSubMessage()]]] : [],
      ),
    });
    useStreamStore.setState({
      streams: new Map(lastEventAt !== undefined ? [['m-sub-1', makeSubStream(lastEventAt)]] : []),
    });
  }

  beforeEach(() => {
    useSessionStore.setState({ messagesBySession: new Map() });
    useStreamStore.setState({ streams: new Map() });
    useWriteGrantStore.getState().__resetForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('活跃链（4s 前活动）→ 「第 N 轮」后渲染「活动 4s 前」tertiary 常态', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    seedSubStream(1_000_000 - 4_000);
    listInFlightMock.mockResolvedValue([makeChain()]);

    render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();

    const round = screen.getByText('第 2 轮');
    const el = screen.getByTestId('last-activity');
    expect(el).toHaveTextContent('活动 4s 前');
    expect(el).toHaveClass('text-tertiary');
    // DOM 序：「第 N 轮」之后
    expect(
      round.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('停滞链（47s 无事件）→ warning 色 + font-medium + 图标呼吸闪烁', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    seedSubStream(1_000_000 - 47_000);
    listInFlightMock.mockResolvedValue([makeChain()]);

    render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();

    const el = screen.getByTestId('last-activity');
    expect(el).toHaveTextContent('活动 47s 前');
    expect(el).toHaveClass('text-status-warning');
    expect(el).toHaveClass('font-medium');
    expect(el.querySelector('svg')).toHaveClass('momo-activity-blink');
  });

  it('等待授权行不叠加指示（已 warning 态，按契约排除）', async () => {
    seedSubStream(1_000_000 - 4_000);
    listInFlightMock.mockResolvedValue([makeChain()]);

    render(<InFlightPanel sessionId="sess-1" />);
    useWriteGrantStore.getState().receiveWriteBlocked({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      dirs: ['/ws/out'],
      command: 'mkdir -p out',
      streamSessionId: 's-sub-1',
      sourceAgentName: 'coder',
      sessionTitle: '团队功能与分工介绍',
    });
    await openPanel();

    expect(screen.getByText('等待授权')).toBeInTheDocument();
    expect(screen.queryByTestId('last-activity')).not.toBeInTheDocument();
  });

  it('子流无活动数据（纯历史水合 lastEventAt 缺失）→ 不渲染指示', async () => {
    seedSubStream(undefined);
    listInFlightMock.mockResolvedValue([makeChain()]);

    render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();

    expect(screen.getByText('第 2 轮')).toBeInTheDocument();
    expect(screen.queryByTestId('last-activity')).not.toBeInTheDocument();
  });

  it('子消息未到（反查链断裂）→ 不渲染指示也不报错', async () => {
    seedSubStream(1_000_000 - 4_000, false);
    listInFlightMock.mockResolvedValue([makeChain()]);

    render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();

    expect(screen.getByText('码农')).toBeInTheDocument();
    expect(screen.queryByTestId('last-activity')).not.toBeInTheDocument();
  });

  it('实时事件批刷新 lastEventAt → 指示随 store 更新（key selector 反查链生效）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    seedSubStream(1_000_000 - 4_000);
    listInFlightMock.mockResolvedValue([makeChain()]);

    render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();
    expect(screen.getByTestId('last-activity')).toHaveTextContent('活动 4s 前');

    // 新事件批到达（生产语义：applyEventBatch 重聚合 + 刷 lastEventAt）
    vi.setSystemTime(1_020_000);
    useStreamStore
      .getState()
      .applyEventBatch([
        {
          id: 'e-live-1',
          messageId: 'm-sub-1',
          seq: 1,
          eventType: 'text_delta',
          payload: { delta: '进展' },
          createdAt: 1_020_000,
        },
      ]);
    await act(async () => {});
    expect(screen.getByTestId('last-activity')).toHaveTextContent('活动 0s 前');
  });
});

// === Task 11（并发上限 spec §5.9）：排队链的行内呈现——位次文案、不转圈、保留时长与停止 ===
describe('InFlightPanel — 排队链（并发上限 spec §5.9）', () => {
  beforeEach(() => {
    // 隔离前序 describe 的 store 残留（会话消息 / 流 / 等待授权位图）
    useSessionStore.setState({ messagesBySession: new Map() });
    useStreamStore.setState({ streams: new Map() });
    useWriteGrantStore.getState().__resetForTest();
  });

  it('queued 的链显示「排队」与位次', async () => {
    listInFlightMock.mockResolvedValue([
      makeChain({ taskId: 'task-a', queued: true, queuePosition: 2, subStreamSessionId: undefined }),
      makeChain({ taskId: 'task-b', queued: true, queuePosition: 0, subStreamSessionId: undefined }),
    ]);
    const { container } = render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();

    // D3：位次文案与链卡同一句（间隔点 U+00B7，前后各一个半角空格）
    expect(screen.getByText('排队 \u00b7 前面 2 个')).toBeInTheDocument();
    expect(screen.getByText('排队 \u00b7 下一个开始')).toBeInTheDocument();
    // D4：位次顶替「第 N 轮」（两条链 round 均为 2）
    expect(screen.queryByText('第 2 轮')).not.toBeInTheDocument();
    // D5：每行仍有停止按钮（排队链取消的唯一入口）
    expect(screen.getAllByRole('button', { name: /停止/ })).toHaveLength(2);
    // D2：排队行图标不转圈
    expect(container.querySelector('svg.animate-spin')).toBeNull();
    // 右侧时长保留（两条链均 60s 前启动 → 各一个 1m）
    expect(screen.getAllByText('1m')).toHaveLength(2);
  });

  it('在跑的链不显示排队标签', async () => {
    listInFlightMock.mockResolvedValue([makeChain()]);
    render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();
    expect(screen.getByText('第 2 轮')).toBeInTheDocument();
    expect(screen.queryByText(/排队/)).not.toBeInTheDocument();
  });

  it('queued 但位次缺失：只显示「排队」', async () => {
    // 夹具显式带值为 undefined 的 queuePosition 键——在途视图拼载荷时键总在（真实形态），
    // 锁「位次只认数字」：`in` 判断对这种夹具会误判成有位次
    listInFlightMock.mockResolvedValue([
      makeChain({ queued: true, queuePosition: undefined, subStreamSessionId: undefined }),
    ]);
    render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();
    expect(screen.getByText('排队')).toBeInTheDocument();
    expect(screen.queryByText(/前面/)).not.toBeInTheDocument();
    expect(screen.queryByText(/下一个开始/)).not.toBeInTheDocument();
    expect(screen.queryByText('第 2 轮')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '停止 码农 的任务' })).toBeInTheDocument();
  });

  /** 照 D8 组 seedSubStream 的写法：给 s-sub-1 种消息行 + 带 lastEventAt 的流，
   *  使该行 lastEventAt 反查链有数据（排队的流 id 挂在默认 subStreamSessionId 上） */
  function seedStreamForQueuedRow(): void {
    const message: ImMessage = {
      id: 'm-sub-1',
      sessionId: 'sess-1',
      sender: '@sub:server',
      body: '',
      eventType: 'm.room.message',
      streamSessionId: 's-sub-1',
      parentStreamSessionId: 's-pm-1',
      segmentOf: null,
      segmentIndex: null,
      status: 'streaming',
      source: 'local',
      workspaceId: null,
      taskId: null,
      contextJson: null,
      createdAt: 0,
      updatedAt: 0,
    };
    const stream: StreamState = {
      thinking: '',
      text: '',
      toolCalls: [],
      todos: [],
      dispatches: [],
      status: 'streaming',
      events: [],
      segments: [],
      messageId: 'm-sub-1',
      startedAt: 0,
      lastEventAt: 1_000_000 - 4_000,
    };
    useSessionStore.setState({ messagesBySession: new Map([['sess-1', [message]]]) });
    useStreamStore.setState({ streams: new Map([['m-sub-1', stream]]) });
  }

  it('queued 优先于等待授权：显示位次，不出现授权/拒绝，也不显示活动时间', async () => {
    // 照 F3 用例（第 217 行起）的写法：sandbox mock + 给 s-sub-1 种入等待授权条目
    (globalThis as unknown as { window: { api: unknown } }).window.api = {
      dispatch: { listInFlight: listInFlightMock, cancelChain: cancelChainMock },
      sandbox: {
        grantWrite: vi.fn().mockResolvedValue(undefined),
        denyWrite: vi.fn().mockResolvedValue(undefined),
      },
    };
    useWriteGrantStore.getState().receiveWriteBlocked({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      dirs: ['/ws/out'],
      command: 'mkdir -p out',
      streamSessionId: 's-sub-1',
      sourceAgentName: 'coder',
      sessionTitle: '团队功能与分工介绍',
    });
    // D4 锁的前置：给 s-sub-1 种上消息 + lastEventAt，使「活动 N 前」若被渲染必现身
    // （排队链没有流本来算不出，这里特意把数据种满，防止该锁空转）
    seedStreamForQueuedRow();
    // queued 行保留默认的 subStreamSessionId='s-sub-1'（等待条目就挂在它上面）
    listInFlightMock.mockResolvedValue([makeChain({ queued: true, queuePosition: 1 })]);
    render(<InFlightPanel sessionId="sess-1" />);
    await openPanel();

    expect(screen.getByText('排队 \u00b7 前面 1 个')).toBeInTheDocument();
    expect(screen.queryByText('等待授权')).not.toBeInTheDocument();
    expect(screen.queryByText('授权')).not.toBeInTheDocument();
    expect(screen.queryByText('拒绝')).not.toBeInTheDocument();
    // D4：排队行不渲染最后活动指示（位次顶替「第 N 轮」与「活动 N 前」同口径）
    expect(screen.queryByTestId('last-activity')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '停止 码农 的任务' })).toBeInTheDocument();
  });
});
