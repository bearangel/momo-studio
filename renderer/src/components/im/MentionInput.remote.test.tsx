// renderer/src/components/im/MentionInput.remote.test.tsx
//
// MentionInput 远端模式（远端会话 · 步 1 任务 11，spec 2026-12-25-remote-session-parity
// §7.6 / 预览定值 §9 第 5-7 项）——远端会话渲染本地同款输入框，进入「远端模式」：
//   1. 不挂 InputToolbar 五按钮与 hidden file input；占位与本地相同；
//      键入 / 与 @ 不出菜单（正文原样发送——store 与主进程已处理斜杠与引用）；
//      输入文字按 Enter → 调 sendMessage(body)
//   2. 观看登记（通道 session:setRemoteViewed，spec §7.5）：远端会话挂载 (id, true)、
//      卸载 (id, false)——主进程对被看着的会话开 500ms 拉取同步
//   3. 远端占位按优先级 gone → 本机过旧 → 离线 → 旧版渲染在编辑面位置且禁用（本机过旧且
//      仍可经 steer 送达时例外：可写、占位换 steer 提示——设计 A25）；
//      停止按钮显隐加「对端在线」条件（本会话有 streaming 行且对端在线才出现；本机过旧时
//      session.stop 发不出去、不出现），点击调 ipc.session.stopAll（主进程对远端绑定会话走 session.stop）
//
// Mock 策略（momo-test-rules）：store 与 IPC 边界全 mock（照 MentionInput.test.tsx
// 同款 hoisted 状态 + selector 直通），hub 快照经 window.api.hub 三读 + 两订阅桩。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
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
  asset: {
    saveImage: vi.fn(),
    importFile: vi.fn(),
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

/**
 * hub 快照桩：在线 + 对端在线 + hub 1.15（组清单空 = 对端版本未知，不拦直发）。
 * clientProtoVer 缺省 1.15.0（复验残留 D6：能力用例显式给自身协议版本——当前 pin 下主进程
 * 报的是 1.14.0，「自身过旧」是生产的常态）；传 null = 模拟旧主进程的载荷缺字段（不能用
 * undefined——那会落到「缺省 1.15.0」上，字段照样带出来）
 */
function armHubOnline(
  opts: { hubProtoVer?: string; onlineNodeIds?: string[]; clientProtoVer?: string | null } = {},
): void {
  const clientProtoVer = opts.clientProtoVer === undefined ? '1.15.0' : opts.clientProtoVer;
  mockApi.hub.getStatus.mockResolvedValue({
    configured: true,
    state: 'online',
    hubUrl: 'http://x',
    nodeName: '主节点',
    nodeId: 'node-self',
    lastError: null,
    lastErrorCode: null,
    hubProtoVer: opts.hubProtoVer ?? '1.15.0',
    ...(clientProtoVer !== null ? { clientProtoVer } : {}),
  });
  mockApi.hub.getNodes.mockResolvedValue(
    (opts.onlineNodeIds ?? [REMOTE_NODE_ID]).map((nodeId) => ({ nodeId, nodeName: nodeId })),
  );
  mockApi.hub.groupList.mockResolvedValue({ groups: [] });
}

/** hub 快照桩：断连（离线占位路径） */
function armHubDisconnected(clientProtoVer: string | null = '1.15.0'): void {
  mockApi.hub.getStatus.mockResolvedValue({
    configured: true,
    state: 'disconnected',
    hubUrl: null,
    nodeName: '主节点',
    nodeId: 'node-self',
    lastError: null,
    lastErrorCode: null,
    hubProtoVer: null,
    ...(clientProtoVer !== null ? { clientProtoVer } : {}),
  });
  mockApi.hub.getNodes.mockResolvedValue([]);
  mockApi.hub.groupList.mockRejectedValue(new Error('hub 未连接，请先在设置中接入 momo-hub'));
}

/** 非远端对照摘要（正向对照用：同一夹具数据、无 remote 投影） */
function makeLocalSummary(): SessionSummary {
  return {
    id: 'sess-local',
    workspaceId: 'ws-1',
    title: '本机会话',
    titleAuto: false,
    kind: 'task_execution',
    lastMessageAt: null,
    pinnedAt: null,
    groupId: null,
    groupName: null,
    sessionType: null,
    teamId: null,
    teamName: null,
    delegationRole: null,
    readOnly: false,
    taskId: null,
    members: [],
  };
}

/** 定位 RichComposer 编辑面（aria-label「消息输入框」） */
function editor(): HTMLElement {
  return screen.getByRole('textbox', { name: '消息输入框' }) as HTMLElement;
}

/**
 * 捕获原生 paste/drop 事件，派发后读 defaultPrevented（React 合成 preventDefault
 * 在根容器派发时才落回原生——须延迟读取；先例 RichComposer.test.tsx captureNative）
 */
function captureNative(el: HTMLElement, type: 'paste' | 'drop'): () => boolean {
  let evt: Event | null = null;
  el.addEventListener(type, (e) => {
    evt = e;
  });
  return () => evt?.defaultPrevented ?? false;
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
  // 菜单回归锁的夹具（评审 Important 2）：给一条命令——组头只在有条目时渲染，
  // 空清单会让「不出菜单」的否定断言恒绿（没有牙）
  mockApi.session.listCommands.mockResolvedValue([
    { name: 'compact', description: '压缩会话历史，释放上下文窗口' },
  ]);
  mockApi.session.stopAll.mockReset();
  mockApi.session.stopAll.mockResolvedValue({ stoppedStreams: 1, cancelledChains: 0 });
  mockApi.session.setRemoteViewed.mockReset();
  mockApi.session.setRemoteViewed.mockResolvedValue(undefined);
  // @ / # 菜单回归锁的夹具：一个可用成员（lastRunning 且插件可用）+ 一条可引用任务
  sessionState.members = [
    { instanceId: 'inst-pm', agentName: 'PM-agent', iconEmoji: '🤖', lastRunning: true, isLeader: false },
  ];
  mockApi.task.search.mockReset();
  mockApi.task.search.mockResolvedValue({
    items: [{ id: 'T-9', title: '委派任务甲', status: 'pending', createdAt: 0, groupId: null }],
    totalMatched: 1,
  });
  mockApi.asset.saveImage.mockReset();
  mockApi.asset.saveImage.mockResolvedValue({ path: '.momo/assets/abc.png' });
  mockApi.asset.importFile.mockReset();
  mockApi.asset.importFile.mockResolvedValue({ path: 'imports/报表.xlsx' });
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
  it('远端会话：五个工具按钮与 hidden file input 不渲染，占位与本地相同', async () => {
    seedSession(makeRemoteSummary());
    armHubOnline();
    render(<MentionInput />);

    // hub 快照到达后进入可写态（正常占位）——快照前状态未知、不按离线禁用
    await waitFor(() => {
      expect(editor()).toHaveAttribute('data-placeholder', '有什么可以帮你的？Enter 发送，Shift+Enter 换行');
    });
    // 五个工具按钮（aria-label 与 InputToolbar 的 SELECTORS 同源）不渲染
    for (const name of ['Agent', '技能', '文件', '会话', '任务']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
    // hidden file input 不渲染
    expect(screen.queryByTestId('import-file-input')).not.toBeInTheDocument();
  });

  it('键入 / / @ / # 不出任何菜单（菜单有数据也开不出来——回归锁有牙，评审 Important 2）', async () => {
    seedSession(makeRemoteSummary());
    armHubOnline();
    render(<MentionInput />);
    await waitFor(() => {
      expect(editor()).toHaveAttribute('contenteditable', 'true');
    });

    // / → 命令菜单（组头「命令」+ compact 条目）不开
    typeInEditor(editor(), '/');
    expect(screen.queryByText('命令')).not.toBeInTheDocument();
    expect(screen.queryByText('压缩会话历史，释放上下文窗口')).not.toBeInTheDocument();
    // @ → 提及菜单（组头 + 可用成员条目）不开
    typeInEditor(editor(), '@');
    expect(screen.queryByText('选择要 @ 的 agent')).not.toBeInTheDocument();
    expect(screen.queryByText('PM-agent')).not.toBeInTheDocument();
    // # → 任务菜单（组头 + #T 条目）不开——task.search 异步返回、有条目后组头才渲染，
    // 必须先冲刷微任务再断言（评审修复：改按完整条目文案 `#T-9 · 委派任务甲` 断言，
    // 精确匹配 queryByText('委派任务甲') 恒绿没有牙）
    typeInEditor(editor(), '#');
    await act(async () => {});
    expect(screen.queryByText('选择要引用的任务')).not.toBeInTheDocument();
    expect(screen.queryByText('#T-9 · 委派任务甲')).not.toBeInTheDocument();
  });

  it('正向对照：非远端会话同一夹具下 / @ # 三个菜单都会出现（证明夹具条目为真，评审修复）', async () => {
    // 同一份夹具（命令 / 成员 / 任务命中都真实存在），只是会话不是远端——三个菜单照常开。
    // 这条是上方否定锁的对照组：夹具数据失真时它先红。
    seedSession(makeLocalSummary());
    render(<MentionInput />);
    await waitFor(() => {
      expect(editor()).toHaveAttribute('contenteditable', 'true');
    });

    typeInEditor(editor(), '/');
    await act(async () => {});
    expect(screen.getByText('命令')).toBeInTheDocument();
    expect(screen.getByText('压缩会话历史，释放上下文窗口')).toBeInTheDocument();
    typeInEditor(editor(), '@');
    await act(async () => {});
    expect(screen.getByText('选择要 @ 的 agent')).toBeInTheDocument();
    expect(screen.getByText('PM-agent')).toBeInTheDocument();
    typeInEditor(editor(), '#');
    await act(async () => {});
    expect(screen.getByText('选择要引用的任务')).toBeInTheDocument();
    expect(screen.getByText('#T-9 · 委派任务甲')).toBeInTheDocument();
  });

  it('远端模式拖放文件：drop 事件被取消，不落到浏览器默认导航（评审修复 N-1）', async () => {
    seedSession(makeRemoteSummary());
    armHubOnline();
    render(<MentionInput />);
    await waitFor(() => {
      expect(editor()).toHaveAttribute('contenteditable', 'true');
    });
    // React 合成 preventDefault 在根容器派发时才落回原生事件——先捕获、派发后读
    //（先例 RichComposer.test.tsx captureNative）
    const defaultPrevented = captureNative(editor(), 'drop');
    fireEvent.drop(editor(), {
      dataTransfer: { files: [new File([new Uint8Array([9])], '报表.xlsx', { type: 'application/octet-stream' })] },
    });
    expect(defaultPrevented()).toBe(true);
    // 导入管线零调用
    expect(mockApi.asset.importFile).not.toHaveBeenCalled();
  });

  it('卡片级拖放（落在卡片非编辑面）→ drop 事件被取消，不落浏览器默认导航（远端与非远端同闸；will-navigate 对 file: 放行的第一道闸）', async () => {
    seedSession(makeRemoteSummary());
    armHubOnline();
    render(<MentionInput />);
    await waitFor(() => {
      expect(editor()).toHaveAttribute('contenteditable', 'true');
    });
    // 目标是卡片本身（编辑面的父容器）——编辑面自己的 onDropFiles 管线不经手
    const card = editor().parentElement as HTMLElement;
    const defaultPrevented = captureNative(card, 'drop');
    fireEvent.drop(card, {
      dataTransfer: { files: [new File([new Uint8Array([9])], '报表.xlsx', { type: 'application/octet-stream' })] },
    });
    expect(defaultPrevented()).toBe(true);
    expect(mockApi.asset.importFile).not.toHaveBeenCalled();
  });

  it('远端模式粘贴图片：paste 事件被取消，saveImage 管线零调用（评审修复 N-1）', async () => {
    seedSession(makeRemoteSummary());
    armHubOnline();
    render(<MentionInput />);
    await waitFor(() => {
      expect(editor()).toHaveAttribute('contenteditable', 'true');
    });
    const defaultPrevented = captureNative(editor(), 'paste');
    fireEvent.paste(editor(), {
      clipboardData: { files: [new File([new Uint8Array([1])], '图.png', { type: 'image/png' })] },
    });
    expect(defaultPrevented()).toBe(true);
    expect(mockApi.asset.saveImage).not.toHaveBeenCalled();
  });

  it('远端模式无文件入口：粘贴图片 / 拖入文件不进导入管线，拖拽不出虚线强调框（评审小项 ⑤）', async () => {
    seedSession(makeRemoteSummary());
    armHubOnline();
    render(<MentionInput />);
    await waitFor(() => {
      expect(editor()).toHaveAttribute('contenteditable', 'true');
    });

    // 粘贴图片：不进降采样 / saveImage 管线
    fireEvent.paste(editor(), {
      clipboardData: { files: [new File([new Uint8Array([1])], '图.png', { type: 'image/png' })] },
    });
    // 拖入文件：不进 importFile 管线
    fireEvent.drop(editor(), {
      dataTransfer: { files: [new File([new Uint8Array([9])], '报表.xlsx', { type: 'application/octet-stream' })] },
    });
    // 拖拽悬停：不出虚线强调框与提示
    const wrap = editor().parentElement as HTMLElement;
    fireEvent.dragEnter(wrap, { dataTransfer: { types: ['Files'] } });
    expect(screen.queryByTestId('drop-hint')).not.toBeInTheDocument();
    expect(wrap.className).not.toContain('border-dashed');
    // 管线零调用（导入的本机产物对端读不到——设计 §7.5 把「不提供入口」当第一道）
    expect(mockApi.asset.saveImage).not.toHaveBeenCalled();
    expect(mockApi.asset.importFile).not.toHaveBeenCalled();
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

describe('MentionInput 远端占位（优先级 gone → 本机过旧 → 离线 → 旧版）', () => {
  it('首份本地快照未到（getStatus 悬停）→ 编辑面可写、无离线占位（评审修复 N-4）', () => {
    seedSession(makeRemoteSummary());
    // 三份快照全部悬停：状态未知
    mockApi.hub.getStatus.mockImplementation(() => new Promise<never>(() => {}));
    mockApi.hub.getNodes.mockImplementation(() => new Promise<never>(() => {}));
    mockApi.hub.groupList.mockImplementation(() => new Promise<never>(() => {}));
    render(<MentionInput />);
    // 同步断言（不等任何快照）：状态未知不渲染成「节点离线」、不按离线禁用——
    // 删掉 MentionInput 的 !loaded 分支时本条红
    expect(screen.queryByTestId('composer-remote-offline')).not.toBeInTheDocument();
    expect(editor()).toHaveAttribute('contenteditable', 'true');
    expect(editor()).toHaveAttribute('data-placeholder', '有什么可以帮你的？Enter 发送，Shift+Enter 换行');
  });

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

  // ── 自身协议版本（复验残留 D6，hub 1.15 Task 13；降级路按设计 A25——整分支终审修复波 S1）──
  // hub 状态载荷带 clientProtoVer（协议包的 PROTOCOL_VERSION）；自身 < 1.15 时输入框按「能不能经
  // steer 送达」分叉（与 session.store 远端分支同一口径：关联非终态 out 任务且 hub ≥ 1.12）：
  // 可 steer 且对端在线 → 可写、占位换成 steer 提示（A25：pin 未升的窗口里今天能用的能力不丢）；
  // 不可 steer / 对端离线 → 禁用占位、文案用引擎的同文「当前 Momo Studio 版本过旧…」——归因
  // 准确，不再把「自己过旧」说成「对方节点或 hub 版本过旧」。
  describe('自身协议版本过旧（复验残留 D6；降级路按设计 A25）', () => {
    const OWN_TOO_OLD_TEXT = '当前 Momo Studio 版本过旧，暂不支持远端会话，请升级应用';
    const OWN_TOO_OLD_STEER_HINT =
      '当前 Momo Studio 版本过旧，暂不支持直接对话；可继续给任务发送补充指令，升级应用后可对话';

    it('自身 1.14 + hub 1.15 + 关联非终态 out 任务 + 对端在线 → 可写：占位为 steer 提示（composer-remote-ownoldsteer）、编辑面可用、Enter 照常调 sendMessage', async () => {
      seedSession(makeRemoteSummary());
      armHubOnline({ clientProtoVer: '1.14.0' });
      render(<MentionInput />);
      await screen.findByTestId('composer-remote-ownoldsteer');
      expect(editor()).toHaveAttribute('data-placeholder', OWN_TOO_OLD_STEER_HINT);
      expect(editor()).toHaveAttribute('contenteditable', 'true');
      // 不出任何禁用占位（修复前 A24：自身过旧一律 composer-remote-ownoldversion + 禁用）
      expect(screen.queryByTestId('composer-remote-ownoldversion')).not.toBeInTheDocument();
      expect(screen.queryByTestId('composer-remote-oldversion')).not.toBeInTheDocument();
      // 发送可用：输入框没有发送按钮（Enter 发送）——按 Enter 照常走 sendMessage
      typeInEditor(editor(), '补充一句');
      fireEvent.keyDown(editor(), { key: 'Enter' });
      await waitFor(() => {
        expect(sessionState.sendMessage).toHaveBeenCalledWith('补充一句', undefined, undefined);
      });
    });

    it('自身 1.14 + hub 1.12 + 关联非终态 out 任务（steer 通道只要求 hub ≥ 1.12）→ 同样可写、steer 提示', async () => {
      seedSession(makeRemoteSummary());
      armHubOnline({ clientProtoVer: '1.14.0', hubProtoVer: '1.12.0' });
      render(<MentionInput />);
      await screen.findByTestId('composer-remote-ownoldsteer');
      expect(editor()).toHaveAttribute('data-placeholder', OWN_TOO_OLD_STEER_HINT);
      expect(editor()).toHaveAttribute('contenteditable', 'true');
    });

    it('任务已终态（taskId null，不可 steer）→ 禁用、占位为自身话术（composer-remote-ownoldversion）——与 hub / 对端过旧时的旧版占位区分开', async () => {
      seedSession(makeRemoteSummary({ taskId: null }));
      armHubOnline({ clientProtoVer: '1.14.0' });
      render(<MentionInput />);
      await screen.findByTestId('composer-remote-ownoldversion');
      expect(editor()).toHaveAttribute('data-placeholder', OWN_TOO_OLD_TEXT);
      expect(editor()).toHaveAttribute('contenteditable', 'false');
      expect(screen.queryByTestId('composer-remote-oldversion')).not.toBeInTheDocument();
      expect(screen.queryByTestId('composer-remote-ownoldsteer')).not.toBeInTheDocument();
    });

    it('自身 1.14 + 可 steer 但对端离线 → 同样禁用、占位为自身话术（自身话术优先于离线文案）', async () => {
      seedSession(makeRemoteSummary());
      armHubOnline({ clientProtoVer: '1.14.0', onlineNodeIds: ['node-other'] });
      render(<MentionInput />);
      await screen.findByTestId('composer-remote-ownoldversion');
      expect(editor()).toHaveAttribute('data-placeholder', OWN_TOO_OLD_TEXT);
      expect(editor()).toHaveAttribute('contenteditable', 'false');
      expect(screen.queryByTestId('composer-remote-offline')).not.toBeInTheDocument();
      expect(screen.queryByTestId('composer-remote-ownoldsteer')).not.toBeInTheDocument();
    });

    it('自身 1.14 + 可 steer 但 hub 1.11（steer 通道不可用）→ 禁用、占位为自身话术', async () => {
      seedSession(makeRemoteSummary());
      armHubOnline({ clientProtoVer: '1.14.0', hubProtoVer: '1.11.0' });
      render(<MentionInput />);
      await screen.findByTestId('composer-remote-ownoldversion');
      expect(editor()).toHaveAttribute('data-placeholder', OWN_TOO_OLD_TEXT);
      expect(editor()).toHaveAttribute('contenteditable', 'false');
    });

    it('hub 断连 + 自身 1.14 → 自身话术优先于离线文案（本机可知的定论排最前，与 store / 引擎同一口径）', async () => {
      seedSession(makeRemoteSummary());
      armHubDisconnected('1.14.0');
      render(<MentionInput />);
      await screen.findByTestId('composer-remote-ownoldversion');
      expect(editor()).toHaveAttribute('data-placeholder', OWN_TOO_OLD_TEXT);
      expect(editor()).toHaveAttribute('contenteditable', 'false');
      expect(screen.queryByTestId('composer-remote-offline')).not.toBeInTheDocument();
    });

    it('自身 1.14 + 对端版本过旧（都旧）→ 仍是自身话术（不因对端旧改说「对方…过旧」）', async () => {
      seedSession(makeRemoteSummary({ taskId: null }));
      armHubOnline({ clientProtoVer: '1.14.0' });
      mockApi.hub.groupList.mockResolvedValue({
        groups: [
          {
            groupId: 'g-1',
            groupName: '工作组',
            leaderNodeId: 'n0',
            members: [{ nodeId: REMOTE_NODE_ID, name: '办公机', online: true, protoVer: '1.14.0' }],
          },
        ],
      });
      render(<MentionInput />);
      await screen.findByTestId('composer-remote-ownoldversion');
      expect(editor()).toHaveAttribute('data-placeholder', OWN_TOO_OLD_TEXT);
      expect(screen.queryByTestId('composer-remote-oldversion')).not.toBeInTheDocument();
    });

    it('旧主进程的载荷缺 clientProtoVer 字段 → 视为未知、不拦：可直发时输入框保持可写', async () => {
      seedSession(makeRemoteSummary());
      armHubOnline({ clientProtoVer: null });
      // 夹具前提：载荷真的缺这个字段（helper 的 null = 不带键）
      await expect(mockApi.hub.getStatus()).resolves.not.toHaveProperty('clientProtoVer');
      render(<MentionInput />);
      await waitFor(() => {
        expect(editor()).toHaveAttribute('data-placeholder', '有什么可以帮你的？Enter 发送，Shift+Enter 换行');
      });
      expect(screen.queryByTestId('composer-remote-ownoldversion')).not.toBeInTheDocument();
      expect(editor()).toHaveAttribute('contenteditable', 'true');
    });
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

  // 整分支终审修复波 S12：本机协议过旧时 session.stop 发不出去（引擎预检回「版本过旧」人话）——
  // 输入框已经为它留了 steer 降级路（设计 A25），停止按钮不该露出来让人点一个必败的操作
  it('自身 1.14 + 流在跑 + 对端在线 → 没有停止按钮（session.stop 发不出去； steer 提示占位照常在）', async () => {
    seedSession(makeRemoteSummary());
    seedStreaming();
    armHubOnline({ clientProtoVer: '1.14.0' });
    render(<MentionInput />);
    await screen.findByTestId('composer-remote-ownoldsteer'); // 快照已到达（判定稳定）
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
  });

  it('对照：同一数据下自身 1.15 → 停止按钮在场（S12 只拦本机过旧那一种）', async () => {
    seedSession(makeRemoteSummary());
    seedStreaming();
    armHubOnline({ clientProtoVer: '1.15.0' });
    render(<MentionInput />);
    expect(await screen.findByRole('button', { name: '停止' })).toBeInTheDocument();
  });
});
