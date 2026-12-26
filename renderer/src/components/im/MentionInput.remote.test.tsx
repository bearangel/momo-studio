// renderer/src/components/im/MentionInput.remote.test.tsx
//
// MentionInput 远端模式（远端会话 · 步 1 任务 11，spec 2026-12-25-remote-session-parity
// §7.6 / 预览定值 §9 第 5-7 项）——远端会话渲染本地同款输入框，进入「远端模式」：
//   1. 不挂 InputToolbar 五按钮与 hidden file input；占位与本地相同；
//      键入 / 与 @ 不出菜单（正文原样发送——store 与主进程已处理斜杠与引用）；
//      输入文字按 Enter → 调 sendMessage(body)
//   2. 观看登记（通道 session:setRemoteViewed，spec §7.5）：远端会话挂载 (id, true)、
//      卸载 (id, false)——主进程对被看着的会话开 500ms 拉取同步
//   3. 三种远端占位按优先级 gone → 离线 → 旧版渲染在编辑面位置且禁用；
//      停止按钮显隐加「对端在线」条件（本会话有 streaming 行且对端在线才出现），
//      点击调 ipc.session.stopAll（主进程对远端绑定会话走 session.stop）
//
// Mock 策略（momo-test-rules）：store 与 IPC 边界全 mock（照 MentionInput.test.tsx
// 同款 hoisted 状态 + selector 直通），hub 快照经 window.api.hub 三读 + 两订阅桩。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ImMessage, SessionMemberInfo, SessionSummary } from '../../ipc/types';
import { resetComposerDrafts } from './composer-drafts';

// vi.hoisted：mock store 状态在 vi.mock 工厂注册前完成初始化
const { sessionState, taskState, workspaceState, streamState } = vi.hoisted(() => ({
  sessionState: {
    activeSessionId: 'sess-remote' as string | null,
    members: [] as SessionMemberInfo[],
    sessions: [] as SessionSummary[],
    loading: false,
    messagesBySession: new Map<string, ImMessage[]>(),
    sendMessage: vi.fn(),
    loadSessions: vi.fn(),
    activeSessionReadOnly: false,
    activeSessionReadOnlyReason: 'empty' as 'empty' | 'unavailable',
    inputFocusTick: 0,
    mentionTrigger: null as { kind: 'agent' | 'skill' | 'file' | 'session' | 'task'; tick: number } | null,
    mentionScope: null as string | null,
    commandHint: null as string | null,
    commandPendingBySession: new Map<string, string>(),
    bumpMentionTrigger: vi.fn(),
    closeMentionScope: vi.fn(),
    openMentionScope: vi.fn(),
    consumeMentionTrigger: vi.fn(),
  },
  taskState: {
    tasks: [],
    load: vi.fn(),
  },
  workspaceState: {
    getActive: () => ({ id: 'ws-1', name: 'ws' }),
  },
  streamState: {
    streams: new Map<string, { status: 'streaming' | 'done' | 'failed' | 'aborted' | 'awaiting_renewal' }>(),
  },
}));

vi.mock('../../stores/session.store', () => ({
  useSessionStore: Object.assign(
    (selector: (s: typeof sessionState) => unknown) => selector(sessionState),
    { getState: () => sessionState },
  ),
}));
vi.mock('../../stores/task.store', () => ({
  useTaskStore: (selector?: (s: typeof taskState) => unknown) =>
    selector ? selector(taskState) : taskState,
}));
vi.mock('../../stores/workspace.store', () => ({
  useWorkspaceStore: (selector: (s: typeof workspaceState) => unknown) => selector(workspaceState),
}));
vi.mock('../../stores/stream.store', () => ({
  useStreamStore: Object.assign(
    (selector: (s: typeof streamState) => unknown) => selector(streamState),
    { getState: () => streamState },
  ),
}));

// window.api mock：远端模式触到的 IPC 面——hub 快照三读 + 两订阅（lib/use-remote-session-hub）
const mockApi = {
  file: {
    searchNames: vi.fn().mockResolvedValue({ hits: [], truncated: false, totalMatched: 0, indexing: false }),
    onIndexReady: vi.fn().mockReturnValue(() => {}),
  },
  task: {
    search: vi.fn().mockResolvedValue({ items: [], totalMatched: 0 }),
  },
  session: {
    listCommands: vi.fn().mockResolvedValue([]),
    stopAll: vi.fn(),
    setRemoteViewed: vi.fn(),
  },
  resource: {
    list: vi.fn().mockResolvedValue([]),
  },
  hub: {
    getStatus: vi.fn(),
    getNodes: vi.fn(),
    groupList: vi.fn(),
    onStateChanged: vi.fn().mockReturnValue(() => {}),
    onNodePresence: vi.fn().mockReturnValue(() => {}),
  },
};

import { MentionInput } from './MentionInput';

const REMOTE_NODE_ID = 'node-abcd1234';

/** 远端绑定会话摘要（默认 live 态、关联非终态 out 任务） */
function makeRemoteSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-remote',
    workspaceId: 'ws-1',
    title: '#T-009 · → 办公机',
    titleAuto: false,
    kind: 'task_execution',
    lastMessageAt: null,
    pinnedAt: null,
    groupId: null,
    groupName: null,
    sessionType: null,
    teamId: null,
    teamName: null,
    delegationRole: 'out',
    readOnly: false,
    taskId: 'T-9',
    members: [],
    remote: {
      origin: 'delegation',
      groupId: 'g-1',
      nodeId: REMOTE_NODE_ID,
      nodeName: '办公机',
      workspaceName: '投标项目部',
      state: 'live',
      agents: [],
    },
    ...overrides,
  };
}

/** hub 快照桩：在线 + 对端在线 + hub 1.15（组清单空 = 对端版本未知，不拦直发） */
function armHubOnline(opts: { hubProtoVer?: string; onlineNodeIds?: string[] } = {}): void {
  mockApi.hub.getStatus.mockResolvedValue({
    configured: true,
    state: 'online',
    hubUrl: 'http://x',
    nodeName: '主节点',
    nodeId: 'node-self',
    lastError: null,
    lastErrorCode: null,
    hubProtoVer: opts.hubProtoVer ?? '1.15.0',
  });
  mockApi.hub.getNodes.mockResolvedValue(
    (opts.onlineNodeIds ?? [REMOTE_NODE_ID]).map((nodeId) => ({ nodeId, nodeName: nodeId })),
  );
  mockApi.hub.groupList.mockResolvedValue({ groups: [] });
}

/** hub 快照桩：断连（离线占位路径） */
function armHubDisconnected(): void {
  mockApi.hub.getStatus.mockResolvedValue({
    configured: true,
    state: 'disconnected',
    hubUrl: null,
    nodeName: '主节点',
    nodeId: 'node-self',
    lastError: null,
    lastErrorCode: null,
    hubProtoVer: null,
  });
  mockApi.hub.getNodes.mockResolvedValue([]);
  mockApi.hub.groupList.mockRejectedValue(new Error('hub 未连接，请先在设置中接入 momo-hub'));
}

/** 定位 RichComposer 编辑面（aria-label「消息输入框」） */
function editor(): HTMLElement {
  return screen.getByRole('textbox', { name: '消息输入框' }) as HTMLElement;
}

/** 整串输入（contentEditable 对等）：textContent + 光标移末 + input 事件 */
function typeInEditor(el: HTMLElement, text: string): void {
  el.textContent = text;
  const last = el.lastChild;
  if (last !== null) {
    const sel = window.getSelection();
    const range = document.createRange();
    range.setStart(last, last.nodeType === Node.TEXT_NODE ? (last as Text).length : last.childNodes.length);
    range.collapse(true);
    sel?.removeAllRanges();
    sel?.addRange(range);
  }
  fireEvent.input(el);
}

function seedSession(summary: SessionSummary): void {
  sessionState.sessions = [summary];
  sessionState.activeSessionId = summary.id;
  sessionState.activeSessionReadOnly = false;
}

beforeEach(() => {
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
  resetComposerDrafts();
  sessionState.sessions = [];
  sessionState.activeSessionId = 'sess-remote';
  sessionState.members = [];
  sessionState.messagesBySession = new Map();
  sessionState.loading = false;
  sessionState.activeSessionReadOnly = false;
  sessionState.activeSessionReadOnlyReason = 'empty';
  sessionState.mentionTrigger = null;
  sessionState.mentionScope = null;
  sessionState.commandHint = null;
  sessionState.commandPendingBySession = new Map();
  sessionState.sendMessage.mockReset();
  sessionState.sendMessage.mockResolvedValue(undefined);
  sessionState.loadSessions.mockReset();
  sessionState.loadSessions.mockResolvedValue(undefined);
  streamState.streams = new Map();
  mockApi.session.listCommands.mockClear();
  mockApi.session.listCommands.mockResolvedValue([]);
  mockApi.session.stopAll.mockReset();
  mockApi.session.stopAll.mockResolvedValue({ stoppedStreams: 1, cancelledChains: 0 });
  mockApi.session.setRemoteViewed.mockReset();
  mockApi.session.setRemoteViewed.mockResolvedValue(undefined);
  mockApi.hub.getStatus.mockReset();
  mockApi.hub.getNodes.mockReset();
  mockApi.hub.groupList.mockReset();
  mockApi.hub.onStateChanged.mockClear();
  mockApi.hub.onStateChanged.mockReturnValue(() => {});
  mockApi.hub.onNodePresence.mockClear();
  mockApi.hub.onNodePresence.mockReturnValue(() => {});
});

afterEach(() => {
  vi.useRealTimers();
});

describe('MentionInput 远端模式：本地同款输入框（任务 11）', () => {
  it('远端会话：五个工具按钮与 hidden file input 不渲染，占位与本地相同，/ 与 @ 不出菜单', async () => {
    seedSession(makeRemoteSummary());
    armHubOnline();
    render(<MentionInput />);

    // hub 快照到达后进入可写态（正常占位）——快照前按离线占位收敛
    await waitFor(() => {
      expect(editor()).toHaveAttribute('data-placeholder', '有什么可以帮你的？Enter 发送，Shift+Enter 换行');
    });
    // 五个工具按钮（aria-label 与 InputToolbar 的 SELECTORS 同源）不渲染
    for (const name of ['Agent', '技能', '文件', '会话', '任务']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
    // hidden file input 不渲染
    expect(screen.queryByTestId('import-file-input')).not.toBeInTheDocument();

    // 键入 / → 不出命令菜单（正文原样发送）
    typeInEditor(editor(), '/');
    expect(screen.queryByText('命令')).not.toBeInTheDocument();
    // 键入 @ → 不出提及菜单
    typeInEditor(editor(), '@');
    expect(screen.queryByText('选择要 @ 的 agent')).not.toBeInTheDocument();
  });

  it('输入文字按 Enter → 调 sendMessage(body)（远端直发路径照常）', async () => {
    seedSession(makeRemoteSummary());
    armHubOnline();
    render(<MentionInput />);
    await waitFor(() => {
      expect(editor()).toHaveAttribute('contenteditable', 'true');
    });
    typeInEditor(editor(), '继续推进第 2 章');
    fireEvent.keyDown(editor(), { key: 'Enter' });
    await waitFor(() => {
      expect(sessionState.sendMessage).toHaveBeenCalledWith('继续推进第 2 章', undefined, undefined);
    });
  });

  it('观看登记：挂载调 setRemoteViewed(id, true)，卸载调 setRemoteViewed(id, false)', async () => {
    seedSession(makeRemoteSummary());
    armHubOnline();
    const { unmount } = render(<MentionInput />);
    await waitFor(() => {
      expect(mockApi.session.setRemoteViewed).toHaveBeenCalledWith('sess-remote', true);
    });
    unmount();
    expect(mockApi.session.setRemoteViewed).toHaveBeenCalledWith('sess-remote', false);
  });
});

describe('MentionInput 远端占位（优先级 gone → 离线 → 旧版）', () => {
  it('remote.state === "gone" → 占位「对端会话已不存在」，编辑面禁用', async () => {
    seedSession(makeRemoteSummary({ remote: { ...makeRemoteSummary().remote!, state: 'gone' } }));
    armHubOnline();
    render(<MentionInput />);
    await screen.findByTestId('composer-remote-gone');
    expect(editor()).toHaveAttribute('data-placeholder', '对端会话已不存在');
    expect(editor()).toHaveAttribute('contenteditable', 'false');
  });

  it('hub 不在线 → composer-remote-offline「节点离线，恢复后可继续发送」，编辑面禁用', async () => {
    seedSession(makeRemoteSummary());
    armHubDisconnected();
    render(<MentionInput />);
    await screen.findByTestId('composer-remote-offline');
    expect(editor()).toHaveAttribute('data-placeholder', '节点离线，恢复后可继续发送');
    expect(editor()).toHaveAttribute('contenteditable', 'false');
  });

  it('hub 在线但对端离线 → 同样离线占位（对端不在主进程权威在线集合）', async () => {
    seedSession(makeRemoteSummary());
    armHubOnline({ onlineNodeIds: ['node-other'] });
    render(<MentionInput />);
    await screen.findByTestId('composer-remote-offline');
    expect(editor()).toHaveAttribute('data-placeholder', '节点离线，恢复后可继续发送');
    expect(editor()).toHaveAttribute('contenteditable', 'false');
  });

  it('对端版本过低且任务已终态（taskId null）→ composer-remote-oldversion「对方节点或 hub 版本过旧，升级后可对话」', async () => {
    // hub 1.12（< 1.15，不可直发）+ 对端在线（不落离线占位）+ 无关联非终态任务
    //（steer 降级通道不可达）→ 旧版占位
    seedSession(makeRemoteSummary({ taskId: null }));
    armHubOnline({ hubProtoVer: '1.12.0' });
    render(<MentionInput />);
    await screen.findByTestId('composer-remote-oldversion');
    expect(editor()).toHaveAttribute('data-placeholder', '对方节点或 hub 版本过旧，升级后可对话');
    expect(editor()).toHaveAttribute('contenteditable', 'false');
  });

  it('对端版本过低但关联非终态 out 任务（steer 降级通道可达）→ 不出旧版占位，输入框保持可写', async () => {
    seedSession(makeRemoteSummary());
    armHubOnline({ hubProtoVer: '1.12.0' });
    render(<MentionInput />);
    await waitFor(() => {
      expect(editor()).toHaveAttribute('data-placeholder', '有什么可以帮你的？Enter 发送，Shift+Enter 换行');
    });
    expect(screen.queryByTestId('composer-remote-oldversion')).not.toBeInTheDocument();
    expect(screen.queryByTestId('composer-remote-offline')).not.toBeInTheDocument();
  });
});

describe('MentionInput 远端模式的停止按钮（对端在线才出现）', () => {
  function seedStreaming(): void {
    sessionState.messagesBySession = new Map([
      ['sess-remote', [{ id: 'm1' } as ImMessage]],
    ]);
    streamState.streams = new Map([['m1', { status: 'streaming' }]]);
  }

  it('有 streaming 行且对端在线 → 出现停止按钮，点击调 ipc.session.stopAll(sessionId)', async () => {
    seedSession(makeRemoteSummary());
    seedStreaming();
    armHubOnline();
    render(<MentionInput />);
    const stop = await screen.findByRole('button', { name: '停止' });
    fireEvent.click(stop);
    await waitFor(() => {
      expect(mockApi.session.stopAll).toHaveBeenCalledWith('sess-remote');
    });
  });

  it('同一数据下对端离线 → 没有停止按钮（远端回合一侧停不了）', async () => {
    seedSession(makeRemoteSummary());
    seedStreaming();
    armHubOnline({ onlineNodeIds: ['node-other'] });
    render(<MentionInput />);
    // 快照到达（离线判定稳定）后按钮仍不在场
    await screen.findByTestId('composer-remote-offline');
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
  });
});
