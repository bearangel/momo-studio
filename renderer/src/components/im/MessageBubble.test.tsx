// renderer/src/components/im/MessageBubble.test.tsx
//
// MessageBubble 路由行为：按 eventType 分发到 DispatchCard/TaskReplyCard，
// 并正确透传 isSelf + senderName。用 vi.mock 把卡片替换为可控桩，隔离 store 依赖。
//
// v2.0 A 子系统重写：
//   - 按 message.id 查 stream.store，streaming 时渲染 AgentStreamBubble
//   - 删除旧版从 content 提取 io.momo-studio.* 富字段的测试（逻辑已移除）
//   - 新增 streaming/静态分支测试
//
// v2.11 Task 11：
//   - owner 消息 context chip 渲染（技能纯展示 / 文件点击经统一入口 openFileAtPath 打开：
//     文本源码、md/html/svg 预览、图片预览；2026-12-25 §5.12 改走 readForEditor）
//   - 错误路径：读取失败 / 跨空间占位降级 disabled、损坏 JSON 不崩、非法项过滤、workspaceId 缺失
//
// 2026-09-26 多模态 Task 10：
//   - context_json.images 缩略图行（ipc.asset.readDataUrl mock → data URL img）
//   - 读失败 / workspaceId 缺失 → ImageOff「图片不可用」降级
//   - 无图消息零变化（回归锁）+ 模块级缓存去重（同 path 只发一次 IPC）
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ImMessage, MessageEventRow } from '../../ipc/types';
import type { StreamState } from '../../stores/stream.store';
import { aggregateEvents } from '../../lib/stream-aggregator';
import { __resetAssetDataUrlCacheForTests } from '../../lib/asset-data-url';

// 可控 mock streams（测试注入 streaming entry）
const mockStreams = new Map<string, StreamState>();

vi.mock('../../stores/stream.store', () => ({
  useStreamStore: (selector: (s: { streams: Map<string, StreamState> }) => unknown) =>
    selector({ streams: mockStreams }),
}));

vi.mock('./DispatchCard', () => ({
  DispatchCard: (props: { senderName?: string; isSelf: boolean }) => (
    <div data-testid="dispatch" data-self={String(props.isSelf)} data-name={props.senderName ?? ''} />
  ),
}));
vi.mock('./TaskReplyCard', () => ({
  TaskReplyCard: (props: { senderName?: string; isSelf: boolean }) => (
    <div data-testid="task-reply" data-self={String(props.isSelf)} data-name={props.senderName ?? ''} />
  ),
}));
vi.mock('./AgentStreamBubble', () => ({
  AgentStreamBubble: (props: { message: ImMessage; senderName?: string }) => (
    <div data-testid="agent-stream" data-msg-id={props.message.id} data-name={props.senderName ?? ''} />
  ),
}));

// window.api mock：文件 chip 点击经统一打开入口 openFileAtPath 调 readForEditor
// （真实契约：readForEditor(workspaceId, filePath) → Promise<EditorFileContent>）。
// 旧链路 ipc.file.read 不再被调用——保留桩用于回归断言「未调用」。
const mockApi = {
  file: {
    read: vi.fn(),
    readForEditor: vi.fn(),
    list: vi.fn(),
  },
  asset: {
    readDataUrl: vi.fn(),
  },
};

import { MessageBubble } from './MessageBubble';
import { useEditorStore } from '../../stores/editor.store';
import { useFileStore } from '../../stores/file.store';
import { useUiStore } from '../../stores/ui.store';
import { useWorkspaceStore } from '../../stores/workspace.store';

function makeMsg(id: string, overrides: Partial<ImMessage> = {}): ImMessage {
  return {
    id,
    sessionId: '!r',
    sender: '@bot:local',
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

function makeStream(overrides: Partial<StreamState> = {}): StreamState {
  return {
    thinking: '',
    text: '',
    toolCalls: [],
    todos: [],
    dispatches: [],
    status: 'streaming',
    events: [],
    segments: [],
    messageId: 'm1',
    startedAt: Date.now(),
    ...overrides,
  };
}

describe('MessageBubble 路由', () => {
  it('io.momo-studio.dispatch → DispatchCard', () => {
    const msg = makeMsg('m1', { eventType: 'io.momo-studio.dispatch' });
    render(<MessageBubble message={msg} isSelf={false} senderName="协调员" />);
    expect(screen.getByTestId('dispatch')).toBeInTheDocument();
    expect(screen.queryByTestId('task-reply')).not.toBeInTheDocument();
  });

  it('dispatch 透传 isSelf + senderName', () => {
    const msg = makeMsg('m1', { eventType: 'io.momo-studio.dispatch' });
    render(<MessageBubble message={msg} isSelf={true} senderName="协调员" />);
    const card = screen.getByTestId('dispatch');
    expect(card).toHaveAttribute('data-self', 'true');
    expect(card).toHaveAttribute('data-name', '协调员');
  });

  it('io.momo-studio.task_reply → TaskReplyCard', () => {
    const msg = makeMsg('m1', { eventType: 'io.momo-studio.task_reply' });
    render(<MessageBubble message={msg} isSelf={false} senderName="码农" />);
    expect(screen.getByTestId('task-reply')).toBeInTheDocument();
    expect(screen.queryByTestId('dispatch')).not.toBeInTheDocument();
  });

  it('task_reply 透传 isSelf + senderName', () => {
    const msg = makeMsg('m1', { eventType: 'io.momo-studio.task_reply' });
    render(<MessageBubble message={msg} isSelf={false} senderName="码农" />);
    const card = screen.getByTestId('task-reply');
    expect(card).toHaveAttribute('data-self', 'false');
    expect(card).toHaveAttribute('data-name', '码农');
  });

  it('m.room.message 无 stream → 普通气泡（显示 body）', () => {
    mockStreams.clear();
    const msg = makeMsg('m1', { body: '你好' });
    render(<MessageBubble message={msg} isSelf={false} senderName="码农" />);
    expect(screen.getByText('你好')).toBeInTheDocument();
    expect(screen.getByText('码农')).toBeInTheDocument();
    expect(screen.queryByTestId('dispatch')).not.toBeInTheDocument();
    expect(screen.queryByTestId('task-reply')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-stream')).not.toBeInTheDocument();
  });
});

describe('MessageBubble streaming 分支（A 子系统）', () => {
  it('stream.status=streaming → AgentStreamBubble', () => {
    mockStreams.clear();
    mockStreams.set('m1', makeStream({ messageId: 'm1', status: 'streaming' }));
    const msg = makeMsg('m1', { body: '流式中正文' });
    render(<MessageBubble message={msg} isSelf={false} senderName="协调员" />);
    expect(screen.getByTestId('agent-stream')).toBeInTheDocument();
    expect(screen.getByTestId('agent-stream')).toHaveAttribute('data-msg-id', 'm1');
    expect(screen.getByTestId('agent-stream')).toHaveAttribute('data-name', '协调员');
  });

  it('stream.status=done → 静态气泡（不渲染 AgentStreamBubble）', () => {
    mockStreams.clear();
    mockStreams.set('m1', makeStream({ messageId: 'm1', status: 'done' }));
    const msg = makeMsg('m1', { body: '已完成正文' });
    render(<MessageBubble message={msg} isSelf={false} senderName="协调员" />);
    expect(screen.queryByTestId('agent-stream')).not.toBeInTheDocument();
    expect(screen.getByText('已完成正文')).toBeInTheDocument();
  });

  it('stream.status=failed → AgentStreamBubble（错误文本可见，避免静态气泡吞掉错误）', () => {
    mockStreams.clear();
    mockStreams.set('m1', makeStream({
      messageId: 'm1',
      status: 'failed',
      error: 'LLM 请求无法连接 https://x/v1：ECONNREFUSED',
    }));
    const msg = makeMsg('m1', { body: '失败前的正文' });
    render(<MessageBubble message={msg} isSelf={false} senderName="协调员" />);
    expect(screen.getByTestId('agent-stream')).toBeInTheDocument();
  });
});

describe('MessageBubble 已完成带富信息分支（A9：done 显示富信息）', () => {
  it('stream.status=done 且有 thinking → AgentStreamBubble', () => {
    mockStreams.clear();
    mockStreams.set('m1', makeStream({ messageId: 'm1', status: 'done', thinking: '我在思考' }));
    const msg = makeMsg('m1', { body: '已完成正文' });
    render(<MessageBubble message={msg} isSelf={false} senderName="协调员" />);
    expect(screen.getByTestId('agent-stream')).toBeInTheDocument();
  });

  it('stream.status=done 且有 toolCalls → AgentStreamBubble', () => {
    mockStreams.clear();
    mockStreams.set('m1', makeStream({
      messageId: 'm1',
      status: 'done',
      toolCalls: [{ callId: 'c1', toolName: 'read_file', args: {}, result: 'ok', success: true }],
    }));
    const msg = makeMsg('m1', { body: '已完成正文' });
    render(<MessageBubble message={msg} isSelf={false} senderName="协调员" />);
    expect(screen.getByTestId('agent-stream')).toBeInTheDocument();
  });

  it('stream.status=done 且有 dispatches → AgentStreamBubble', () => {
    mockStreams.clear();
    mockStreams.set('m1', makeStream({
      messageId: 'm1',
      status: 'done',
      dispatches: [{ callId: 'd1', toolName: 'dispatch:coder', subStreamSessionId: 's1', subAgentName: 'coder', task: 't', status: 'completed' }],
    }));
    const msg = makeMsg('m1', { body: '已完成正文' });
    render(<MessageBubble message={msg} isSelf={false} senderName="协调员" />);
    expect(screen.getByTestId('agent-stream')).toBeInTheDocument();
  });
});

// ── 远端镜像思考占位（远端会话 · 步 1 任务 10 修复波）──
// 占位段不写 stream.thinking（mirror 思考事件无 delta 载荷）——done 后若只按
// 平铺字段门控，气泡切到静态正文、ThinkingSection 整个不挂（「远端未传输」只在
// 流式期间可见）。hasThinkingPlaceholder 并入门控：有占位段的远端回合在 done 后
// 仍走 AgentStreamBubble。流按真实 aggregateEvents 产出（不用手搓形状）。
describe('MessageBubble 远端镜像思考占位（done 后占位仍可见）', () => {
  function mkAggEvent(seq: number, eventType: MessageEventRow['eventType'], payload: Record<string, unknown>): MessageEventRow {
    return { id: `ev-${seq}`, messageId: 'm1', seq, eventType, payload, createdAt: seq };
  }
  function streamFromEvents(events: MessageEventRow[]): StreamState {
    return { ...aggregateEvents(events), messageId: 'm1', startedAt: 1 };
  }

  it('远端回合（mirror thinking_delta + text_delta + final done）→ done 后仍走 AgentStreamBubble', () => {
    mockStreams.clear();
    mockStreams.set('m1', streamFromEvents([
      mkAggEvent(1, 'thinking_delta', { mirror: true, remoteSeq: 1 }),
      mkAggEvent(2, 'text_delta', { delta: '远端正文', mirror: true, remoteSeq: 2 }),
      mkAggEvent(3, 'final', { status: 'done' }),
    ]));
    const msg = makeMsg('m1', { body: '远端正文', status: 'done' });
    render(<MessageBubble message={msg} isSelf={false} senderName="子节点甲" />);
    expect(screen.getByTestId('agent-stream')).toBeInTheDocument();
  });

  it('反向锁：本地纯文本回合（无占位段）done → 走静态正文（改前相同）', () => {
    mockStreams.clear();
    mockStreams.set('m1', streamFromEvents([
      mkAggEvent(1, 'text_delta', { delta: '本地正文' }),
      mkAggEvent(2, 'final', { status: 'done' }),
    ]));
    const msg = makeMsg('m1', { body: '本地正文', status: 'done' });
    render(<MessageBubble message={msg} isSelf={false} senderName="协调员" />);
    expect(screen.queryByTestId('agent-stream')).not.toBeInTheDocument();
    expect(screen.getByText('本地正文')).toBeInTheDocument();
  });
});

// ── 防御锁（验收缺陷 D3，2026-12-27，步 1 回归）：owner 行不走 AgentStreamBubble ──
// 子节点本机看自己的执行会话：owner 行（任务书 / 发起方插话）带一条 direct_body 事件，聚合器
// 对它没有分支——stream store 里于是有一个 status 恒 streaming、零富信息的流，
// MessageBubble 的路由条件只看「有流且 streaming」→ AgentStreamBubble → 空气泡 +「处理中」。
// 根因修在主进程出口（projectEventsForWire 不推 direct_body）；这里锁第二道：owner 行的正文
// 恒在 message.body 上、从不产生思考 / 工具 / 派发，即使 stream store 里有流也走静态气泡。
// 流按真实 aggregateEvents 从 direct_body 事件产出（不用手搓形状）。
describe('MessageBubble 防御锁：owner 行即使 stream store 里有流也走静态气泡（验收缺陷 D3）', () => {
  it('owner 行 + direct_body 聚合出的空流（status 恒 streaming）→ 渲染静态气泡正文、不渲染 AgentStreamBubble', () => {
    mockStreams.clear();
    const directBody: MessageEventRow = {
      id: 'ev-direct',
      messageId: 'm-owner',
      seq: 0,
      eventType: 'direct_body',
      payload: { body: '任务书正文' },
      createdAt: 1,
    };
    const stream = aggregateEvents([directBody]);
    // 鉴别力自证：这确实是 D3 的那个流——聚合器无分支，status 停在 streaming、零富信息
    expect(stream.status).toBe('streaming');
    expect(stream.text).toBe('');
    expect(stream.thinking).toBe('');
    expect(stream.toolCalls).toEqual([]);
    mockStreams.set('m-owner', { ...stream, messageId: 'm-owner', startedAt: 1 });

    const msg = makeMsg('m-owner', { sender: 'owner', body: '任务书正文', status: 'done', source: 'hub' });
    render(<MessageBubble message={msg} isSelf={true} />);
    // 修复前：stream.status === 'streaming' → 走 AgentStreamBubble → 两条都红
    expect(screen.queryByTestId('agent-stream')).not.toBeInTheDocument();
    expect(screen.getByText('任务书正文')).toBeInTheDocument();
  });

  it('owner 行 + 终态带富信息的流（failed / thinking）同样走静态气泡——守卫不看流的状态与内容', () => {
    mockStreams.clear();
    mockStreams.set('m-owner', makeStream({
      messageId: 'm-owner',
      status: 'failed',
      error: '不可能出现在 owner 行上的错误',
      thinking: '不可能出现在 owner 行上的思考',
    }));
    const msg = makeMsg('m-owner', { sender: 'owner', body: '发起方插话', status: 'done' });
    render(<MessageBubble message={msg} isSelf={true} />);
    expect(screen.queryByTestId('agent-stream')).not.toBeInTheDocument();
    expect(screen.getByText('发起方插话')).toBeInTheDocument();
  });

  it('对照：同样的 direct_body 空流挂在 agent 行上 → 照旧走 AgentStreamBubble（守卫只认 owner）', () => {
    mockStreams.clear();
    const directBody: MessageEventRow = {
      id: 'ev-direct',
      messageId: 'm-agent',
      seq: 0,
      eventType: 'direct_body',
      payload: { body: 'x' },
      createdAt: 1,
    };
    mockStreams.set('m-agent', { ...aggregateEvents([directBody]), messageId: 'm-agent', startedAt: 1 });
    const msg = makeMsg('m-agent', { sender: '@bot:local', body: 'x' });
    render(<MessageBubble message={msg} isSelf={false} senderName="协调员" />);
    expect(screen.getByTestId('agent-stream')).toBeInTheDocument();
  });

  // 整分支终审修复波 S11：防御锁补 system 半边。登记会话的 system 行（发起方指令等）与 owner 行
  // 一样带 direct_body；守卫在 MessageBubble 出口的首行（isSystemSender 早退，先于 stream 查询——
  // 拆出 MessageBubbleBody 就是为了不在 early return 之后调 hook）。去掉那行早退时 Body 的流式
  // 分支对 system 行成立（sender !== 'owner' 且 status streaming）→ 空气泡 +「处理中」。
  it('system 行 + direct_body 聚合出的空流 → 不出 AgentStreamBubble（首行的 system 早退先于 stream 判定），仍渲染系统事件卡', () => {
    mockStreams.clear();
    const directBody: MessageEventRow = {
      id: 'ev-direct-sys',
      messageId: 'm-sys',
      seq: 0,
      eventType: 'direct_body',
      payload: { body: '【发起方指令】先别动' },
      createdAt: 1,
    };
    const stream = aggregateEvents([directBody]);
    // 鉴别力自证：确实是 D3 的那个流——聚合器无分支，status 停在 streaming、零富信息
    expect(stream.status).toBe('streaming');
    expect(stream.text).toBe('');
    expect(stream.toolCalls).toEqual([]);
    mockStreams.set('m-sys', { ...stream, messageId: 'm-sys', startedAt: 1 });

    const msg = makeMsg('m-sys', { sender: 'system', body: '【发起方指令】先别动', status: 'done', source: 'hub' });
    render(<MessageBubble message={msg} isSelf={false} />);
    // 变异（去掉首行的 system 早退）：流式分支成立 → agent-stream 在场 → 红
    expect(screen.queryByTestId('agent-stream')).not.toBeInTheDocument();
    // 走的是系统事件卡：摘要 = 正文前 80 字符
    expect(screen.getByText('【发起方指令】先别动')).toBeInTheDocument();
  });
});

describe('MessageBubble system 行分支（spec §5.3 系统事件卡接线）', () => {
  const receiptBody = '【dispatch 回执自动送达】任务链 t-1（第 1 轮）已完成（工具调用 1 次）。';

  it("sender='system' → SystemEventCard 摘要，不渲染气泡/流式/其它卡片", () => {
    mockStreams.clear();
    const msg = makeMsg('m1', { sender: 'system', body: receiptBody });
    render(<MessageBubble message={msg} isSelf={false} />);
    expect(screen.getByRole('button', { name: /子任务回执/ })).toBeInTheDocument();
    expect(screen.queryByTestId('dispatch')).not.toBeInTheDocument();
    expect(screen.queryByTestId('task-reply')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-stream')).not.toBeInTheDocument();
    // 不走静态气泡：正文原文不直接渲染（只有展开后的 pre 才含全文）
    expect(screen.queryByText(receiptBody)).not.toBeInTheDocument();
  });

  it('system 行即便 stream store 有同名 entry 也不进流式路径（分支先于 stream 判定）', () => {
    mockStreams.clear();
    mockStreams.set('m1', makeStream({ messageId: 'm1', status: 'streaming' }));
    const msg = makeMsg('m1', { sender: 'system', body: receiptBody });
    render(<MessageBubble message={msg} isSelf={false} />);
    expect(screen.queryByTestId('agent-stream')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /子任务回执/ })).toBeInTheDocument();
  });
});

describe('MessageBubble 链接拦截（S2 导航劫持防护）', () => {
  let openSpy: MockInstance<typeof window.open>;
  beforeEach(() => {
    openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  });
  afterEach(() => {
    openSpy.mockRestore();
  });

  it('markdown 链接渲染为 target=_blank rel=noopener noreferrer', () => {
    mockStreams.clear();
    const msg = makeMsg('m1', { body: '[evil](https://evil.example/x)' });
    render(<MessageBubble message={msg} isSelf={false} />);
    const link = screen.getByRole('link', { name: 'evil' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.getAttribute('rel')).toContain('noreferrer');
    expect(link).toHaveAttribute('href', 'https://evil.example/x');
  });

  it('点击链接：preventDefault + 委托 window.open（最终走主进程 setWindowOpenHandler）', () => {
    mockStreams.clear();
    const msg = makeMsg('m1', { body: '[evil](https://evil.example/x)' });
    render(<MessageBubble message={msg} isSelf={false} />);
    const link = screen.getByRole('link', { name: 'evil' });
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(openSpy).toHaveBeenCalledOnce();
    expect(openSpy.mock.calls[0]![0]).toBe('https://evil.example/x');
  });

  it('javascript: 伪协议链接 → preventDefault 仍生效（但不调 window.open）', () => {
    mockStreams.clear();
    const msg = makeMsg('m1', { body: '[click](javascript:alert(1))' });
    render(<MessageBubble message={msg} isSelf={false} />);
    // react-markdown 解析 javascript: URL；某些版本会过滤。无论如何点击拦截器不执行。
    const link = screen.queryByRole('link', { name: 'click' });
    if (link) {
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
      expect(openSpy).not.toHaveBeenCalled();
    }
  });
});

describe('MessageBubble context chip 渲染（v2.11 Task 11）', () => {
  beforeEach(() => {
    mockStreams.clear();
    // 仅设置 api，不替换整个 window（保留 jsdom Window 的其它属性，避免破坏 react-dom）
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    mockApi.file.read.mockReset();
    mockApi.file.readForEditor.mockReset();
    // 编辑器是真实 zustand store：逐用例重置（分片化后含 byWorkspace 与绑定，
    // 仿真 App 顶层 effect 先于任何 openFile 的时序）；消息 chip 用例的 ws-1 即活跃空间
    useEditorStore.setState({
      tabs: [],
      activeTab: null,
      pendingFileNotice: null,
      byWorkspace: {},
      currentWorkspaceId: 'ws-1',
    });
  });

  it('owner 消息渲染技能与文件 chip', () => {
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: '检查这个',
      contextJson: JSON.stringify({
        skills: [{ slug: 'code-review', name: '代码审查' }],
        files: [{ path: 'src/a.ts' }],
      }),
    })} isSelf={true} />);
    expect(screen.getByTestId('message-context-chips')).toBeInTheDocument();
    expect(screen.getByText('代码审查')).toBeInTheDocument();
    expect(screen.getByText('a.ts')).toBeInTheDocument();
    expect(screen.getByText('检查这个')).toBeInTheDocument();
  });

  it('文件 chip 点击走统一入口 readForEditor，ts 打开源码 tab（workspaceId 取自消息）', async () => {
    mockApi.file.readForEditor.mockResolvedValue({ kind: 'text', content: 'const a = 1;' });
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x', workspaceId: 'ws-1',
      contextJson: JSON.stringify({ skills: [], files: [{ path: 'src/a.ts' }] }),
    })} isSelf={true} />);
    fireEvent.click(screen.getByRole('button', { name: 'src/a.ts' }));
    await waitFor(() => {
      expect(useEditorStore.getState().activeTab).toBe('src/a.ts');
    });
    expect(mockApi.file.readForEditor).toHaveBeenCalledWith('ws-1', 'src/a.ts');
    expect(mockApi.file.read).not.toHaveBeenCalled();
    const tab = useEditorStore.getState().tabs[0]!;
    expect(tab.content).toBe('const a = 1;');
    expect(tab.previewKind).toBeUndefined();
  });

  it('md chip 点击 → 预览 tab（previewKind markdown、view preview）', async () => {
    mockApi.file.readForEditor.mockResolvedValue({ kind: 'text', content: '# 标题' });
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x', workspaceId: 'ws-1',
      contextJson: JSON.stringify({ skills: [], files: [{ path: 'docs/a.md' }] }),
    })} isSelf={true} />);
    fireEvent.click(screen.getByRole('button', { name: 'docs/a.md' }));
    await waitFor(() => {
      expect(useEditorStore.getState().activeTab).toBe('docs/a.md');
    });
    expect(useEditorStore.getState().tabs).toEqual([
      {
        filePath: 'docs/a.md',
        content: '# 标题',
        dirty: false,
        previewKind: 'markdown',
        view: 'preview',
      },
    ]);
    expect(mockApi.file.read).not.toHaveBeenCalled();
  });

  it('图片 chip 点击 → 图片预览 tab，且旧链路 window.api.file.read 未被调用', async () => {
    mockApi.file.readForEditor.mockResolvedValue({ kind: 'image', size: 1 });
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x', workspaceId: 'ws-1',
      contextJson: JSON.stringify({ skills: [], files: [{ path: 'assets/b.png' }] }),
    })} isSelf={true} />);
    fireEvent.click(screen.getByRole('button', { name: 'assets/b.png' }));
    await waitFor(() => {
      expect(useEditorStore.getState().activeTab).toBe('assets/b.png');
    });
    expect(mockApi.file.readForEditor).toHaveBeenCalledWith('ws-1', 'assets/b.png');
    expect(mockApi.file.read).not.toHaveBeenCalled();
    expect(useEditorStore.getState().tabs).toEqual([
      { filePath: 'assets/b.png', content: '', dirty: false, previewKind: 'image' },
    ]);
    expect(useEditorStore.getState().pendingFileNotice).toBeNull();
  });

  it('消息属于非活跃空间 → tab 落入该空间分片，不污染当前空间（隔离回归锁）', async () => {
    mockApi.file.readForEditor.mockResolvedValue({ kind: 'text', content: 'ws-2 的内容' });
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x', workspaceId: 'ws-2',
      contextJson: JSON.stringify({ skills: [], files: [{ path: 'report.md' }] }),
    })} isSelf={true} />);
    fireEvent.click(screen.getByRole('button', { name: 'report.md' }));
    await waitFor(() => {
      // 落 ws-2 分片：当前 ws-1 镜像不出现该 tab
      expect(useEditorStore.getState().tabs).toEqual([]);
      expect(useEditorStore.getState().byWorkspace['ws-2']!.tabs).toEqual([
        {
          filePath: 'report.md',
          content: 'ws-2 的内容',
          dirty: false,
          previewKind: 'markdown',
          view: 'preview',
        },
      ]);
    });
  });

  it('agent 消息不渲染 context chip（回归锁）', () => {
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'agent-x', body: '回复',
      contextJson: JSON.stringify({ skills: [{ slug: 's', name: '技能' }], files: [] }),
    })} isSelf={false} />);
    expect(screen.queryByTestId('message-context-chips')).not.toBeInTheDocument();
    expect(screen.queryByText('技能')).not.toBeInTheDocument();
  });

  it('读取失败 chip 降级不可点（错误路径用例）', async () => {
    mockApi.file.readForEditor.mockRejectedValue(new Error('不存在'));
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x', workspaceId: 'ws-1',
      contextJson: JSON.stringify({ skills: [], files: [{ path: 'gone.ts' }] }),
    })} isSelf={true} />);
    fireEvent.click(screen.getByRole('button', { name: 'gone.ts' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'gone.ts' })).toBeDisabled();
    });
    expect(useEditorStore.getState().activeTab).toBeNull();
  });

  it('同空间 binary → 占位卡已写入当前分片，chip 保持可点', async () => {
    mockApi.file.readForEditor.mockResolvedValue({ kind: 'binary' });
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x', workspaceId: 'ws-1',
      contextJson: JSON.stringify({ skills: [], files: [{ path: 'bin/a.pdf' }] }),
    })} isSelf={true} />);
    fireEvent.click(screen.getByRole('button', { name: 'bin/a.pdf' }));
    await waitFor(() => {
      expect(useEditorStore.getState().pendingFileNotice).toEqual({
        kind: 'binary',
        filePath: 'bin/a.pdf',
      });
    });
    expect(screen.getByRole('button', { name: 'bin/a.pdf' })).not.toBeDisabled();
    expect(useEditorStore.getState().tabs).toEqual([]);
  });

  it('跨空间 binary → helper 未写当前分片，chip 置灰不可点', async () => {
    mockApi.file.readForEditor.mockResolvedValue({ kind: 'binary' });
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x', workspaceId: 'ws-2',
      contextJson: JSON.stringify({ skills: [], files: [{ path: 'bin/a.pdf' }] }),
    })} isSelf={true} />);
    fireEvent.click(screen.getByRole('button', { name: 'bin/a.pdf' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'bin/a.pdf' })).toBeDisabled();
    });
    expect(useEditorStore.getState().pendingFileNotice).toBeNull();
    expect(useEditorStore.getState().byWorkspace['ws-2']).toBeUndefined();
    expect(useEditorStore.getState().tabs).toEqual([]);
  });

  it('损坏 contextJson 不崩、无 chip 行（解析失败按无上下文兜底）', () => {
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: '正文还在',
      contextJson: '{"skills": [ truncated',
    })} isSelf={true} />);
    expect(screen.queryByTestId('message-context-chips')).not.toBeInTheDocument();
    expect(screen.getByText('正文还在')).toBeInTheDocument();
  });

  it('contextJson 非数组形状（parseMessageContext 判非法）→ 无 chip 行', () => {
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x',
      contextJson: JSON.stringify({ skills: 'nope', files: [] }),
    })} isSelf={true} />);
    expect(screen.queryByTestId('message-context-chips')).not.toBeInTheDocument();
  });

  it('非法项（缺 name / 缺 path）过滤不崩，合法项照常渲染（信任边界防御）', () => {
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x',
      contextJson: JSON.stringify({
        skills: [{ slug: 'ok', name: '好技能' }, { slug: 'bad' }],
        files: [{ path: 'src/a.ts' }, {}],
      }),
    })} isSelf={true} />);
    expect(screen.getByText('好技能')).toBeInTheDocument();
    expect(screen.getByText('a.ts')).toBeInTheDocument();
    expect(screen.queryByText('bad')).not.toBeInTheDocument();
  });

  it('owner 消息空 context（skills/files 均空数组）→ 不渲染 chip 行', () => {
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x',
      contextJson: JSON.stringify({ skills: [], files: [] }),
    })} isSelf={true} />);
    expect(screen.queryByTestId('message-context-chips')).not.toBeInTheDocument();
  });


  it('workspaceId 缺失（异常数据）：不发 IPC，chip 直接降级不可点', async () => {
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x', workspaceId: null,
      contextJson: JSON.stringify({ skills: [], files: [{ path: 'a.ts' }] }),
    })} isSelf={true} />);
    fireEvent.click(screen.getByRole('button', { name: 'a.ts' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'a.ts' })).toBeDisabled();
    });
    expect(mockApi.file.read).not.toHaveBeenCalled();
    expect(mockApi.file.readForEditor).not.toHaveBeenCalled();
    expect(useEditorStore.getState().activeTab).toBeNull();
  });
});

describe('MessageBubble context 缩略图（2026-09-26 多模态 Task 10）', () => {
  const IMG = { path: '.momo/assets/0123456789ab.png', w: 512, h: 384 };

  function imgMsg(overrides: Partial<ImMessage> = {}): ImMessage {
    return makeMsg('m1', {
      sender: 'owner',
      body: '看这张图',
      workspaceId: 'ws-1',
      contextJson: JSON.stringify({ skills: [], files: [], images: [IMG] }),
      ...overrides,
    });
  }

  beforeEach(() => {
    mockStreams.clear();
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    mockApi.file.read.mockReset();
    mockApi.asset.readDataUrl.mockReset();
    __resetAssetDataUrlCacheForTests();
  });

  it('images 在 context_json → 渲染缩略图 img，src 为 data URL，alt 为 path', async () => {
    mockApi.asset.readDataUrl.mockResolvedValue('data:image/png;base64,aGVsbG8=');
    render(<MessageBubble message={imgMsg()} isSelf={true} />);

    const img = await waitFor(() => {
      const el = screen.getByAltText(IMG.path);
      expect(el).toBeInTheDocument();
      return el;
    });
    expect(img).toHaveAttribute('src', 'data:image/png;base64,aGVsbG8=');
    expect(screen.getByTestId('message-context-images')).toBeInTheDocument();
    expect(screen.getByText('看这张图')).toBeInTheDocument();
    expect(mockApi.asset.readDataUrl).toHaveBeenCalledWith('ws-1', IMG.path);
  });

  it('读取 reject → ImageOff「图片不可用」降级（spec §11 删图场景）', async () => {
    mockApi.asset.readDataUrl.mockRejectedValue(new Error('文件不存在'));
    render(<MessageBubble message={imgMsg()} isSelf={true} />);

    await waitFor(() => {
      expect(screen.getByText('图片不可用')).toBeInTheDocument();
    });
    expect(screen.queryByAltText(IMG.path)).not.toBeInTheDocument();
  });

  it('workspaceId 缺失 → 不发 IPC 直接降级「图片不可用」', async () => {
    render(<MessageBubble message={imgMsg({ workspaceId: null })} isSelf={true} />);

    await waitFor(() => {
      expect(screen.getByText('图片不可用')).toBeInTheDocument();
    });
    expect(mockApi.asset.readDataUrl).not.toHaveBeenCalled();
  });

  it('无 images 字段（旧消息）→ 不渲染缩略图行，chips/body 照旧（零变化回归锁）', () => {
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x', workspaceId: 'ws-1',
      contextJson: JSON.stringify({
        skills: [{ slug: 'code-review', name: '代码审查' }],
        files: [{ path: 'src/a.ts' }],
      }),
    })} isSelf={true} />);
    expect(screen.queryByTestId('message-context-images')).not.toBeInTheDocument();
    expect(screen.getByTestId('message-context-chips')).toBeInTheDocument();
    expect(mockApi.asset.readDataUrl).not.toHaveBeenCalled();
  });

  it('images 非法形状（缺 w/h）→ parseMessageContext 判无图，不渲染缩略图行', () => {
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner', body: 'x', workspaceId: 'ws-1',
      contextJson: JSON.stringify({ skills: [], files: [], images: [{ path: 'a.png' }] }),
    })} isSelf={true} />);
    expect(screen.queryByTestId('message-context-images')).not.toBeInTheDocument();
    expect(mockApi.asset.readDataUrl).not.toHaveBeenCalled();
  });

  it('模块级缓存：同 path 的两个气泡只发一次 IPC（防 stream 重渲染风暴）', async () => {
    mockApi.asset.readDataUrl.mockResolvedValue('data:image/png;base64,aGVsbG8=');
    const { rerender } = render(
      <>
        <MessageBubble message={imgMsg({ id: 'm1' })} isSelf={true} />
        <MessageBubble message={imgMsg({ id: 'm2' })} isSelf={true} />
      </>,
    );
    await waitFor(() => {
      expect(screen.getAllByAltText(IMG.path)).toHaveLength(2);
    });

    // 触发一轮重渲染（缓存命中路径：不再新增 IPC 调用）
    rerender(
      <>
        <MessageBubble message={imgMsg({ id: 'm1' })} isSelf={true} />
        <MessageBubble message={imgMsg({ id: 'm2' })} isSelf={true} />
      </>,
    );
    expect(mockApi.asset.readDataUrl).toHaveBeenCalledTimes(1);
  });

  it('多图：每张独立渲染缩略图', async () => {
    const images = [
      { path: '.momo/assets/aaaaaaaaaaaa.png', w: 100, h: 100 },
      { path: '.momo/assets/bbbbbbbbbbbb.jpg', w: 200, h: 100 },
    ];
    mockApi.asset.readDataUrl.mockImplementation(async (_ws: string, p: string) =>
      `data:image/*;base64,${p}`,
    );
    render(<MessageBubble message={imgMsg({
      contextJson: JSON.stringify({ skills: [], files: [], images }),
    })} isSelf={true} />);

    await waitFor(() => {
      expect(screen.getByAltText(images[0]!.path)).toBeInTheDocument();
      expect(screen.getByAltText(images[1]!.path)).toBeInTheDocument();
    });
  });
});

describe('MessageBubble 会话引用 chip（2026-09-30 跨会话引用 Task 10）', () => {
  beforeEach(() => {
    mockStreams.clear();
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    mockApi.file.read.mockReset();
    useEditorStore.setState({ tabs: [], activeTab: null, byWorkspace: {}, currentWorkspaceId: 'ws-1' });
  });

  it('owner 消息带 sessions → 渲染「引用会话」chip（标题）', () => {
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner',
      body: '参考这个',
      contextJson: JSON.stringify({
        skills: [],
        files: [],
        sessions: [{ sessionId: 's1', title: '设计讨论' }],
      }),
    })} isSelf={true} />);
    expect(screen.getByTestId('message-context-chips')).toBeInTheDocument();
    expect(screen.getByText('设计讨论')).toBeInTheDocument();
    expect(screen.getByText('参考这个')).toBeInTheDocument();
  });

  it('sessions 畸形（parse 剔除）→ 无 chip 行，正文照常', () => {
    render(<MessageBubble message={makeMsg('m1', {
      sender: 'owner',
      body: '正文还在',
      contextJson: JSON.stringify({
        skills: [],
        files: [],
        sessions: [{ sessionId: 1 }],
      }),
    })} isSelf={true} />);
    expect(screen.queryByTestId('message-context-chips')).not.toBeInTheDocument();
    expect(screen.getByText('正文还在')).toBeInTheDocument();
  });
});

// ═══ C3 T3：周期内送达标记（spec §5.3 UI 反馈——样式参照 P2 steer「送达」小行）═══

describe('MessageBubble 周期内送达标记（C3 T3）', () => {
  it('用户消息 + cycleDelivered → 气泡内「已送达队长 · 周期进行中」小标记', () => {
    render(
      <MessageBubble
        message={makeMsg('m1', { sender: 'owner', body: '补充：用 shadcn 风格' })}
        isSelf={true}
        cycleDelivered={true}
      />,
    );
    const marker = screen.getByTestId('cycle-delivered-marker');
    expect(marker).toHaveTextContent('已送达队长 · 周期进行中');
  });

  it('cycleDelivered 缺省 / agent 消息（isSelf=false）→ 无标记', () => {
    const { rerender } = render(
      <MessageBubble message={makeMsg('m1', { sender: 'owner', body: '常规消息' })} isSelf={true} />,
    );
    expect(screen.queryByTestId('cycle-delivered-marker')).not.toBeInTheDocument();

    rerender(
      <MessageBubble
        message={makeMsg('m2', { sender: 'agent-coder', body: '收到' })}
        isSelf={false}
        cycleDelivered={true}
      />,
    );
    expect(screen.queryByTestId('cycle-delivered-marker')).not.toBeInTheDocument();
  });
});

// ═══ 文件夹引用芯片（2026-12-13 spec §4.4.4 & Task 9 已批准预览定值）═══

describe('MessageBubble 文件夹引用 chip', () => {
  beforeEach(() => {
    mockStreams.clear();
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    mockApi.file.read.mockReset();
    mockApi.file.list.mockReset();
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-1' });
    useUiStore.setState({ activeView: 'im' });
    useFileStore.setState({
      tree: new Map(),
      expandedDirs: new Set(['.']),
      selectedDir: '.',
      selectedFile: null,
      error: null,
      workspaceId: null,
    });
  });

  it('owner 消息带 folders → 渲染文件夹芯片（Folder 图标 + erp-order/ + title/aria-label 完整路径 + 预览定值类）', () => {
    render(
      <MessageBubble
        message={makeMsg('m1', {
          sender: 'owner',
          body: '分析这个模块',
          workspaceId: 'ws-1',
          contextJson: JSON.stringify({
            skills: [],
            files: [],
            folders: [{ path: 'backend/erp-order' }],
          }),
        })}
        isSelf={true}
      />,
    );
    expect(screen.getByTestId('message-context-chips')).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: 'backend/erp-order' });
    expect(btn).toHaveAttribute('title', 'backend/erp-order');
    expect(btn).toHaveTextContent('erp-order/');
    expect(btn).not.toBeDisabled();
    expect(btn.className).toContain('bg-surface-active');
    expect(btn.className).toContain('text-secondary');
    expect(btn.className).toContain('max-w-[240px]');
    expect(btn.className).toContain('disabled:opacity-50');
    const icon = btn.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon!.getAttribute('class')).toContain('shrink-0');
    expect(icon!.getAttribute('class')).toContain('text-icon-folder');
    const labelSpan = btn.querySelector('span');
    expect(labelSpan).not.toBeNull();
    expect(labelSpan!.className).toContain('truncate');
    expect(labelSpan!.textContent).toBe('erp-order/');
  });

  it('agent 消息带 folders 不渲染 chip（回归锁）', () => {
    render(
      <MessageBubble
        message={makeMsg('m1', {
          sender: 'agent-x',
          body: '好的',
          workspaceId: 'ws-1',
          contextJson: JSON.stringify({
            skills: [],
            files: [],
            folders: [{ path: 'backend/erp-order' }],
          }),
        })}
        isSelf={false}
      />,
    );
    expect(screen.queryByTestId('message-context-chips')).not.toBeInTheDocument();
  });

  it('同 workspace 点击：调用 revealDir 并切换 activeView 为 files', async () => {
    const revealSpy = vi
      .spyOn(useFileStore.getState(), 'revealDir')
      .mockResolvedValue(undefined);
    try {
      render(
        <MessageBubble
          message={makeMsg('m1', {
            sender: 'owner',
            body: '查看目录',
            workspaceId: 'ws-1',
            contextJson: JSON.stringify({
              skills: [],
              files: [],
              folders: [{ path: 'backend/erp-order' }],
            }),
          })}
          isSelf={true}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: 'backend/erp-order' }));
      await waitFor(() => {
        expect(useUiStore.getState().activeView).toBe('files');
      });
      expect(revealSpy).toHaveBeenCalledWith('ws-1', 'backend/erp-order');
    } finally {
      revealSpy.mockRestore();
    }
  });

  it('跨 workspace 时按钮置 disabled，点击不调 revealDir、不切视图、不崩溃', () => {
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-2' });
    const revealSpy = vi
      .spyOn(useFileStore.getState(), 'revealDir')
      .mockResolvedValue(undefined);
    try {
      render(
        <MessageBubble
          message={makeMsg('m1', {
            sender: 'owner',
            body: '查看目录',
            workspaceId: 'ws-1',
            contextJson: JSON.stringify({
              skills: [],
              files: [],
              folders: [{ path: 'backend/erp-order' }],
            }),
          })}
          isSelf={true}
        />,
      );
      const btn = screen.getByRole('button', { name: 'backend/erp-order' });
      expect(btn).toBeDisabled();
      fireEvent.click(btn);
      expect(revealSpy).not.toHaveBeenCalled();
      expect(useUiStore.getState().activeView).toBe('im');
    } finally {
      revealSpy.mockRestore();
    }
  });

  it('workspaceId 缺失时按钮置 disabled，不调 revealDir、不切视图', () => {
    const revealSpy = vi
      .spyOn(useFileStore.getState(), 'revealDir')
      .mockResolvedValue(undefined);
    try {
      render(
        <MessageBubble
          message={makeMsg('m1', {
            sender: 'owner',
            body: '查看目录',
            workspaceId: null,
            contextJson: JSON.stringify({
              skills: [],
              files: [],
              folders: [{ path: 'backend/erp-order' }],
            }),
          })}
          isSelf={true}
        />,
      );
      const btn = screen.getByRole('button', { name: 'backend/erp-order' });
      expect(btn).toBeDisabled();
      fireEvent.click(btn);
      expect(revealSpy).not.toHaveBeenCalled();
      expect(useUiStore.getState().activeView).toBe('im');
    } finally {
      revealSpy.mockRestore();
    }
  });

  it('revealDir 失败（目录不存在）时按钮置 disabled、不切视图、不崩溃', async () => {
    const revealSpy = vi
      .spyOn(useFileStore.getState(), 'revealDir')
      .mockRejectedValue(new Error('ENOENT'));
    try {
      render(
        <MessageBubble
          message={makeMsg('m1', {
            sender: 'owner',
            body: '查看目录',
            workspaceId: 'ws-1',
            contextJson: JSON.stringify({
              skills: [],
              files: [],
              folders: [{ path: 'backend/deleted' }],
            }),
          })}
          isSelf={true}
        />,
      );
      const btn = screen.getByRole('button', { name: 'backend/deleted' });
      expect(btn).not.toBeDisabled();
      fireEvent.click(btn);
      await waitFor(() => {
        expect(btn).toBeDisabled();
      });
      expect(revealSpy).toHaveBeenCalledWith('ws-1', 'backend/deleted');
      expect(useUiStore.getState().activeView).toBe('im');
    } finally {
      revealSpy.mockRestore();
    }
  });

  it('跨 workspace 竞态点击不永久置灰芯片：切回原 workspace 后芯片保持可点并正常跳转', async () => {
    const revealSpy = vi
      .spyOn(useFileStore.getState(), 'revealDir')
      .mockResolvedValue(undefined);
    try {
      render(
        <MessageBubble
          message={makeMsg('m1', {
            sender: 'owner',
            body: '查看目录',
            workspaceId: 'ws-1',
            contextJson: JSON.stringify({
              skills: [],
              files: [],
              folders: [{ path: 'backend/erp-order' }],
            }),
          })}
          isSelf={true}
        />,
      );
      const btn = screen.getByRole('button', { name: 'backend/erp-order' });
      expect(btn).not.toBeDisabled();

      // 模拟按钮禁用尚未 commit 前 store 已切到 ws-2 的竞态点击
      useWorkspaceStore.setState({ activeWorkspaceId: 'ws-2' });
      fireEvent.click(btn);
      expect(revealSpy).not.toHaveBeenCalled();
      expect(useUiStore.getState().activeView).toBe('im');

      // 切回 ws-1 后按钮必须恢复可点（不得因跨空间点击被写入 failedFolderPaths）
      useWorkspaceStore.setState({ activeWorkspaceId: 'ws-1' });
      await waitFor(() => {
        expect(btn).not.toBeDisabled();
      });

      fireEvent.click(btn);
      await waitFor(() => {
        expect(useUiStore.getState().activeView).toBe('files');
      });
      expect(revealSpy).toHaveBeenCalledWith('ws-1', 'backend/erp-order');
    } finally {
      revealSpy.mockRestore();
    }
  });
});
