// renderer/src/components/im/MentionInput.test.tsx
//
// MentionInput 现役化测试（v3 Task 3：RichComposer 内联 pill 集成）：
//   1. 空态 parity：无激活会话 / 只读 → contenteditable=false + data-placeholder 提示
//   2. 挂载接线：workspace 存在时拉取 task.store（# 菜单数据源）
//   3. 菜单触发（@ 双源 / #T 任务 / / 命令+技能）：输入经 typeInEditor 模拟
//      contentEditable 输入（设 textContent + 光标 + input 事件），断言对象是
//      菜单渲染与过滤（含中文过滤、默认列表、错误路径）——textarea 时代语义保持
//   4. 选择类：五类 selectX → 编辑器内原子 pill（span[data-kind][data-id] 是
//      getSegments 反向提取契约）；底部 chip 行退役（无「移除 xxx」按钮）
//   5. 发送载荷：sendMessage(body, mentions, context) 三参由 serializeSegments
//      产生——命令 pill 单独恰为 '/name'（整串拦截形态保持）、命令 pill 混排按
//      普通消息发送、重复 pill 结构化数组去重、空 body + 仅技能 pill 合法发送
//   6. 失败恢复：发送失败 → setSegments 快照，pill 原位恢复
//   7. 会话草稿：segments JSON 往返（切走清空、切回 pill 与正文不丢）
//   8. IME 组字期 Enter 不发送（守卫在 RichComposer 内，此处锁集成层不误发）
//   9. 工具条触发（2026-11-05 mentionTrigger；当日实测修订为零文本侵入）：
//      聚焦 + 直开限定菜单，输入框不插入任何触发符（放弃零残留 / 不跳行）；
//      mentionScope 锁单组 / 空态行 / scope 生命周期；📎 直接导入按钮 + importFile
//  10. F3 容器：pill 在编辑器内（pills-in-editor）、📎 仍在 .rounded-lg 容器框内
//  11. 菜单键盘导航（2026-09-26 可用性 P0）：↑↓ 循环高亮 / Enter·Tab 选中 /
//      Esc 关闭 / 零命中 Enter 照发 / IME compositionend 提交补偿（过滤立即生效）
//  12. 图片输入（2026-09-26 多模态 spec §5/§10）：粘贴/拖入 → downscale →
//      asset:saveImage → image pill → context.images 序列化；@ 菜单图片扩展名
//      分流（lucide-image 图标 + 选中进 images 通道，2048 哨兵尺寸）；
//      上限 6 拦截 + 失败不插 pill；全员 vision=false 时能力提示行
//  13. 插件总闸（spec 2026-12-05-plugin-master-switch-agents R10）：
//      @ 菜单不列不可用成员（所属插件停用、lastRunning 仍为 true）/ 只读提示按原因换两个变体
//      （含切会话时「成员尚未重拉」的窗口边界）/ 发送被拒提示（主进程原因逐字、下一次发送与
//      切换会话时清掉）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import type {
  ImMessage,
  ResourceItem,
  SessionMemberInfo,
  SessionSummary,
  TaskRow,
  TaskSearchHit,
  TaskSearchResponse,
} from '../../ipc/types';
import { resetComposerDrafts } from './composer-drafts';

// 图片管线 canvas 边界 mock（jsdom 无 createImageBitmap/canvas.toBlob）：
// 仅替换 downscaleImage——纯函数与常量经 importOriginal 保真（momo-test-rules：mock 收窄到边界）
const { downscaleMock } = vi.hoisted(() => ({ downscaleMock: vi.fn() }));
vi.mock('../../lib/image-downscale', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/image-downscale')>();
  return { ...actual, downscaleImage: downscaleMock };
});

// vi.hoisted：mock store 状态在 vi.mock 工厂注册前完成初始化
const { sessionState, taskState, workspaceState, streamState } = vi.hoisted(() => ({
  sessionState: {
    activeSessionId: 'sess-1' as string | null,
    members: [] as SessionMemberInfo[],
    // 跨会话引用（spec 2026-09-30 §5）：@ 菜单会话组数据源——已加载会话列表
    // （含当前会话），MentionInput 侧过滤排除 activeSessionId。组件消费
    // s.sessions 字段，注入同 store 既有 setter 形态（直接赋值）。
    sessions: [] as SessionSummary[],
    // sessions 水合进行中标记（T24 水合守卫消费；对齐真实 store loading 字段）
    loading: false,
    // 会话消息（C3 T3 周期 hint 判定源；仿真真实 store Map 形状）
    messagesBySession: new Map<string, ImMessage[]>(),
    sendMessage: vi.fn(),
    loadSessions: vi.fn(),
    activeSessionReadOnly: false,
    // 只读原因（插件总闸 Task 14；仿真真实 store 字段形状）：'empty' = 成员全部移出 /
    // 'unavailable' = 有成员但全部不可用——与 activeSessionReadOnly 在 store 里同一处算出
    activeSessionReadOnlyReason: 'empty' as 'empty' | 'unavailable',
    inputFocusTick: 0,
    // 工具条选择按钮触发信号 + 限定组（2026-11-05；仿真真实 store 语义：
    // bump 同步置位 scope，close 置 null）
    mentionTrigger: null as { kind: 'agent' | 'skill' | 'file' | 'session' | 'task'; tick: number } | null,
    mentionScope: null as string | null,
    // 斜杠命令提示 + 命令执行中键控 Map（仿真真实 store 字段形状）
    commandHint: null as string | null,
    commandPendingBySession: new Map<string, string>(),
    // 箭头体在调用时才执行，sessionState 届时已初始化
    bumpMentionTrigger: vi.fn((kind: 'agent' | 'skill' | 'file' | 'session' | 'task') => {
      sessionState.mentionTrigger = {
        kind,
        tick: (sessionState.mentionTrigger?.tick ?? 0) + 1,
      };
      sessionState.mentionScope = kind;
    }),
    closeMentionScope: vi.fn(() => {
      sessionState.mentionScope = null;
    }),
    openMentionScope: vi.fn((kind: 'agent' | 'skill' | 'file' | 'session' | 'task') => {
      sessionState.mentionScope = kind;
    }),
    consumeMentionTrigger: vi.fn(() => {
      sessionState.mentionTrigger = null;
    }),
  },
  taskState: {
    tasks: [] as TaskRow[],
    load: vi.fn(),
  },
  workspaceState: {
    getActive: () => ({ id: 'ws-1', name: 'ws' }),
  },
  // stream.store mock（P2 停止切片：useSessionRunning 消费）——消费面仅
  // streams Map 的 status（sessionHasRunningTurn 只读 status），仿真真实
  // store 形状的最小子集；聚合函数不在此 mock（纯函数走真实实现）
  streamState: {
    streams: new Map<string, { status: 'streaming' | 'done' | 'failed' | 'aborted' | 'awaiting_renewal' }>(),
  },
}));

vi.mock('../../stores/session.store', () => ({
  // 📎 onClick 经 useSessionStore.getState().bumpFileTrigger() 触发——真实
  // zustand store 的 getState 挂在 hook 函数自身，mock 同形（Object.assign
  // 保留函数可调用性并追加属性，不改模块导出形状）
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
// stream.store 同形 mock（照 session.store 的 hoisted 状态 + selector 直通）：
// useSessionRunning 的布尔 selector（sessionHasRunningTurn）真实执行，
// 仅 store 边界被替换
vi.mock('../../stores/stream.store', () => ({
  useStreamStore: Object.assign(
    (selector: (s: typeof streamState) => unknown) => selector(streamState),
    { getState: () => streamState },
  ),
}));

// window.api mock：@ 菜单文件分组数据源 + / 菜单两组数据源。组件经 ipc Proxy
// 直读 window.api（直调形态不经 store）——不设置时组件内对应 ipc 命名空间
// 访问即抛错。
const mockApi = {
  file: {
    searchNames: vi.fn().mockResolvedValue({ hits: [], truncated: false, totalMatched: 0, indexing: false }),
    onIndexReady: vi.fn().mockReturnValue(() => {}),
    // 保留 list 供回归断言「空 @ 不再调用 file.list」
    list: vi.fn().mockResolvedValue([]),
  },
  task: {
    search: vi.fn().mockResolvedValue({ items: [], totalMatched: 0 } as TaskSearchResponse),
  },
  session: {
    // 默认值仿真主进程 commands.ts SESSION_COMMANDS 真实注册表（单一真相源）
    listCommands: vi.fn().mockResolvedValue([{ name: 'compact', description: '压缩会话历史，释放上下文窗口' }]),
    // P2 停止切片：会话级急停唯一 IPC 入口（返回形状对齐 types.d.ts stopAll 契约）
    stopAll: vi.fn(),
  },
  resource: {
    // 默认值仿真 resource:list({ type: 'skill' }) 真实形状：builtin skill
    // + 一个未安装项（锁 installed 过滤）
    list: vi.fn().mockResolvedValue([] as ResourceItem[]),
  },
  asset: {
    // Task 4 契约：saveImage(workspaceId, data, ext) → { path }
    saveImage: vi.fn(),
    // 2026-11-05 导入管线契约：importFile(workspaceId, data, name) → { path }
    importFile: vi.fn(),
  },
};

import { MentionInput } from './MentionInput';

/** 构造会话成员（默认在线） */
function makeMember(overrides: Partial<SessionMemberInfo>): SessionMemberInfo {
  return {
    instanceId: 'inst-1',
    agentName: 'PM-agent',
    iconEmoji: '🤖',
    lastRunning: true,
    isLeader: false,
    ...overrides,
  };
}

/** 构造任务检索命中项（默认 pending 态，对齐 task:search 返回契约） */
function makeTaskHit(overrides: Partial<TaskSearchHit> & { id: string }): TaskSearchHit {
  return {
    title: '任务',
    status: 'pending',
    createdAt: 0,
    groupId: null,
    ...overrides,
  };
}

/** 构造技能资源项（默认 builtin + 已安装，形状对齐 catalog.json 的 code-review-workflow） */
function makeSkillResource(overrides: Partial<ResourceItem> & { slug: string }): ResourceItem {
  return {
    id: `builtin-skill-${overrides.slug}`,
    type: 'skill',
    source: 'builtin',
    name: overrides.slug,
    description: '',
    installed: true,
    installable: false,
    removable: false,
    ...overrides,
  };
}

/** 定位 RichComposer 编辑面（aria-label「消息输入框」——contentEditable div） */
function editor(): HTMLElement {
  return screen.getByRole('textbox', { name: '消息输入框' }) as HTMLElement;
}

/**
 * 捕获原生 drop 事件，派发后读 defaultPrevented（React 合成 preventDefault
 * 在根容器派发时才落回原生——须延迟读取；先例 MentionInput.remote.test.tsx captureNative）
 */
function captureNativeDrop(el: HTMLElement): () => boolean {
  let evt: Event | null = null;
  el.addEventListener('drop', (e) => {
    evt = e;
  });
  return () => evt?.defaultPrevented ?? false;
}

/** 设光标到指定节点 offset（jsdom 手动建 Range——与 RichComposer.test 既有辅助同法） */
function setCaret(node: Node, offset: number): void {
  const sel = window.getSelection();
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  sel?.removeAllRanges();
  sel?.addRange(range);
}

/**
 * 整串输入（textarea 时代 fireEvent.change 的 contentEditable 对等）：
 * 设 textContent + 光标移末 + 派发 input 事件（onInputText 依赖光标位置，
 * setCaret 必须在 fireEvent.input 之前）。适用从零输入 / 纯文本重输场景——
 * 会清掉已有 pill；pill 就位后继续输入用 typeAtEnd。
 */
function typeInEditor(el: HTMLElement, text: string): void {
  el.textContent = text;
  const last = el.lastChild;
  if (last !== null) {
    setCaret(
      last,
      last.nodeType === Node.TEXT_NODE ? (last as Text).length : last.childNodes.length,
    );
  }
  fireEvent.input(el);
}

/**
 * 末尾追加输入（pill 就位后继续敲的保真模拟）：append 到末文本节点
 * （协议下 pill 后必有 ZWSP 文本节点即 lastChild），不重置编辑器、
 * 不破坏已有 pill——与真实浏览器在光标处打字等价。
 */
function typeAtEnd(el: HTMLElement, text: string): void {
  let last = el.lastChild;
  if (last === null || last.nodeType !== Node.TEXT_NODE) {
    const node = document.createTextNode('');
    el.appendChild(node);
    last = node;
  }
  const t = last as Text;
  t.appendData(text);
  setCaret(t, t.length);
  fireEvent.input(el);
}

/** 编辑器可见文本（textContent 剥 ZWSP——含 pill 显示文本，断言输入形态用） */
function visibleText(el: HTMLElement): string {
  return (el.textContent ?? '').replaceAll('\u200b', '');
}

/** 编辑器内是否存在指定 pill（data-kind + data-id 是 getSegments 反向提取契约） */
function hasPill(el: HTMLElement, kind: string, id: string): boolean {
  return el.querySelector(`span[data-kind="${kind}"][data-id="${id}"]`) !== null;
}

function resetState(): void {
  // 仅设置 api，不替换整个 window（保留 jsdom Window 的其它属性与方法，避免破坏 react-dom）
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
  mockApi.file.searchNames.mockReset();
  mockApi.file.searchNames.mockResolvedValue({ hits: [], truncated: false, totalMatched: 0, indexing: false });
  mockApi.file.onIndexReady.mockReset();
  mockApi.file.onIndexReady.mockReturnValue(() => {});
  mockApi.file.list.mockReset();
  mockApi.file.list.mockResolvedValue([]);
  mockApi.task.search.mockReset();
  mockApi.task.search.mockResolvedValue({ items: [], totalMatched: 0 });
  mockApi.session.listCommands.mockClear();
  mockApi.session.listCommands.mockResolvedValue([
    { name: 'compact', description: '压缩会话历史，释放上下文窗口' },
  ]);
  mockApi.session.stopAll.mockReset();
  mockApi.session.stopAll.mockResolvedValue({ stoppedStreams: 1, cancelledChains: 0 });
  mockApi.resource.list.mockClear();
  mockApi.resource.list.mockResolvedValue([
    makeSkillResource({ slug: 'code-review-workflow', name: '代码审查工作流' }),
    makeSkillResource({ slug: 'not-installed-flow', name: '未安装技能', installed: false }),
  ]);
  mockApi.asset.saveImage.mockReset();
  mockApi.asset.saveImage.mockResolvedValue({ path: '.momo/assets/abc123def456.png' });
  mockApi.asset.importFile.mockReset();
  mockApi.asset.importFile.mockImplementation(
    async (_ws: string, _data: Uint8Array, name: string) => ({ path: `imports/${name}` }),
  );
  // downscale 真实产物形状：降采样后字节 + 目标尺寸 + 扩展名
  downscaleMock.mockReset();
  downscaleMock.mockResolvedValue({ data: new Uint8Array([1, 2, 3]), w: 800, h: 600, ext: 'png' as const });
  // 跨用例残留归位：终审 M1 用例会把 getActive 改成 ws-2、Once 队列若不
  // mockReset 会压过后续 mockRejectedValue——两处不还原会让后置用例拿到
  // 错误 workspace / 假 resolve（mockClear 保留 Once 实现，这里必须 Reset）
  workspaceState.getActive = () => ({ id: 'ws-1', name: 'ws' });
  sessionState.activeSessionId = 'sess-1';
  sessionState.members = [];
  sessionState.sessions = [];
  sessionState.loading = false;
  sessionState.messagesBySession = new Map();
  sessionState.sendMessage = vi.fn().mockResolvedValue(undefined);
  sessionState.loadSessions = vi.fn().mockResolvedValue(undefined);
  sessionState.activeSessionReadOnly = false;
  sessionState.activeSessionReadOnlyReason = 'empty';
  sessionState.inputFocusTick = 0;
  sessionState.mentionTrigger = null;
  sessionState.mentionScope = null;
  sessionState.commandHint = null;
  sessionState.commandPendingBySession = new Map();
  // stream.store mock 状态归位（停止按钮显隐测试的流式种子每用例重铺）
  streamState.streams = new Map();
  // 每用例还原 bump/close 实现——防上个用例替换实现或跨用例残留影响递增语义
  sessionState.bumpMentionTrigger = vi.fn((kind: 'agent' | 'skill' | 'file' | 'session' | 'task') => {
    sessionState.mentionTrigger = {
      kind,
      tick: (sessionState.mentionTrigger?.tick ?? 0) + 1,
    };
    sessionState.mentionScope = kind;
  });
  sessionState.closeMentionScope = vi.fn(() => {
    sessionState.mentionScope = null;
  });
  sessionState.openMentionScope = vi.fn((kind: 'agent' | 'skill' | 'file' | 'session' | 'task') => {
    sessionState.mentionScope = kind;
  });
  sessionState.consumeMentionTrigger = vi.fn(() => {
    sessionState.mentionTrigger = null;
  });
  taskState.tasks = [];
  taskState.load = vi.fn().mockResolvedValue(undefined);
}

beforeEach(() => {
  resetState();
  // 模块级草稿仓跨用例存续（组件卸载保存语义）——每用例清空防串扰
  resetComposerDrafts();
});

describe('MentionInput 空态与挂载接线', () => {
  it('无激活会话时编辑面禁用（contenteditable=false）+ 提示先选房间', () => {
    sessionState.activeSessionId = null;
    render(<MentionInput />);
    const el = editor();
    expect(el).toHaveAttribute('data-placeholder', '请先选择房间');
    expect(el).toHaveAttribute('contenteditable', 'false');
  });

  it('有激活会话时编辑面可用（contenteditable=true）', () => {
    render(<MentionInput />);
    const el = editor();
    expect(el).toHaveAttribute('contenteditable', 'true');
    expect(el).toHaveAttribute('data-placeholder', '有什么可以帮你的？Enter 发送，Shift+Enter 换行');
  });

  it('挂载时拉取当前 workspace 的任务列表（# 菜单数据源）', () => {
    render(<MentionInput />);
    expect(taskState.load).toHaveBeenCalledWith('ws-1');
  });
});

describe('MentionInput 只读态（v25 spec §7「会话只读」）', () => {
  it('activeSessionReadOnly=true → 编辑面禁用 + 只读提示可见', () => {
    sessionState.activeSessionReadOnly = true;
    render(<MentionInput />);
    const el = editor();
    expect(el).toHaveAttribute('contenteditable', 'false');
    expect(el).toHaveAttribute('data-placeholder', '会话只读');
    expect(screen.getByText(/会话只读/)).toBeInTheDocument();
  });

  it('activeSessionReadOnly=false → 编辑面可用、无只读提示', () => {
    render(<MentionInput />);
    expect(editor()).toHaveAttribute('contenteditable', 'true');
    expect(screen.queryByText(/会话只读/)).not.toBeInTheDocument();
  });
});

// ═══ 插件总闸（spec 2026-12-05-plugin-master-switch-agents R10）：会话只读提示按原因换文案 ═══
// 成员非空却只读 = 全部不可用（所属插件在本工作空间已停用）→ 插件那句；成员为空 → 既有文案。
// 变体取自 store 的 activeSessionReadOnlyReason（与只读态同处、按同一份成员算出），组件不看 members。
describe('MentionInput 只读提示的两个变体（插件总闸 R10）', () => {
  /** 不可用成员夹具：被挂起但保留在线意图（lastRunning = true）——按 lastRunning 判会当成可用 */
  const unavailableMember = (overrides: Partial<SessionMemberInfo> = {}): SessionMemberInfo =>
    makeMember({
      instanceId: 'inst-nav',
      agentName: '导航员',
      lastRunning: true,
      unavailableReason: 'plugin_disabled',
      ...overrides,
    });
  const PLUGIN_HINT = '会话的智能体所属插件已停用，会话只读（历史可查看）';
  const EMPTY_HINT = '会话成员已全部移出，会话只读（历史可查看）';

  it('成员全部不可用 → 编辑面禁用，提示「会话的智能体所属插件已停用，会话只读（历史可查看）」', () => {
    sessionState.activeSessionReadOnly = true;
    sessionState.activeSessionReadOnlyReason = 'unavailable';
    sessionState.members = [
      unavailableMember(),
      unavailableMember({ instanceId: 'inst-mate', agentName: '通用助手', isLeader: false }),
    ];
    render(<MentionInput />);

    expect(screen.getByText(PLUGIN_HINT)).toBeInTheDocument();
    expect(screen.queryByText(EMPTY_HINT)).not.toBeInTheDocument();
    // 样式完全不变（定值清单 §3）：容器类名 + Lock 12px
    const hint = screen.getByText(PLUGIN_HINT).parentElement as HTMLElement;
    expect(hint.className).toBe('mb-2 text-xs text-tertiary inline-flex items-center gap-1');
    const lock = hint.querySelector('svg');
    expect(lock).not.toBeNull();
    expect(lock).toHaveAttribute('width', '12');
    expect(lock).toHaveAttribute('aria-hidden', 'true');
    // 连带（既有行为）：输入框禁用 + 占位「会话只读」+ 五个工具按钮禁用；回形针已删除
    const el = editor();
    expect(el).toHaveAttribute('contenteditable', 'false');
    expect(el).toHaveAttribute('data-placeholder', '会话只读');
    expect(screen.queryByLabelText('从电脑导入')).toBeNull();
    for (const name of ['Agent', '技能', '文件', '会话', '任务']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
  });

  it('成员全部移出 → 仍显示既有提示「会话成员已全部移出，会话只读（历史可查看）」', () => {
    sessionState.activeSessionReadOnly = true;
    sessionState.activeSessionReadOnlyReason = 'empty';
    sessionState.members = [];
    render(<MentionInput />);

    expect(screen.getByText(EMPTY_HINT)).toBeInTheDocument();
    expect(screen.queryByText(PLUGIN_HINT)).not.toBeInTheDocument();
    expect(editor()).toHaveAttribute('contenteditable', 'false');
  });

  // 切换边界（task-14-addendum §3.2(b)）：selectSession 先用会话列表 summary 的成员乐观置只读，
  // members 要等 loadMembers 回包才换成新会话的——窗口里若按 members 算变体，从可用会话切到
  // 「全部不可用」的会话会闪一句「成员已全部移出」。这里摆的就是窗口里的 store 快照。
  it('切换边界：可用会话 → 全部不可用的会话，成员尚未重拉的窗口里不闪「成员已全部移出」', () => {
    // 会话 A：有可用成员，可写
    sessionState.members = [makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent' })];
    const { rerender } = render(<MentionInput />);
    expect(screen.queryByText(PLUGIN_HINT)).not.toBeInTheDocument();
    expect(screen.queryByText(EMPTY_HINT)).not.toBeInTheDocument();

    // 切到会话 B：store 的乐观分片已落（只读 + 原因 = 全部不可用），members 仍是 A 的（未回包）
    sessionState.activeSessionId = 'sess-b';
    sessionState.activeSessionReadOnly = true;
    sessionState.activeSessionReadOnlyReason = 'unavailable';
    rerender(<MentionInput />);

    // 窗口里：不显示「成员已全部移出」，直接是插件那句
    expect(screen.queryByText(EMPTY_HINT)).not.toBeInTheDocument();
    expect(screen.getByText(PLUGIN_HINT)).toBeInTheDocument();

    // 成员重拉回包（全部不可用）后仍是插件那句
    sessionState.members = [unavailableMember()];
    rerender(<MentionInput />);
    expect(screen.getByText(PLUGIN_HINT)).toBeInTheDocument();
    expect(screen.queryByText(EMPTY_HINT)).not.toBeInTheDocument();
  });

  it('切换边界（反向）：全部不可用的会话 → 空成员会话，窗口里不闪插件那句', () => {
    sessionState.activeSessionReadOnly = true;
    sessionState.activeSessionReadOnlyReason = 'unavailable';
    sessionState.members = [unavailableMember()];
    const { rerender } = render(<MentionInput />);
    expect(screen.getByText(PLUGIN_HINT)).toBeInTheDocument();

    // 切到空成员会话：members 仍是上一个会话的不可用成员（未回包）
    sessionState.activeSessionId = 'sess-empty';
    sessionState.activeSessionReadOnlyReason = 'empty';
    rerender(<MentionInput />);
    expect(screen.getByText(EMPTY_HINT)).toBeInTheDocument();
    expect(screen.queryByText(PLUGIN_HINT)).not.toBeInTheDocument();

    // 回包（空）后仍是既有文案
    sessionState.members = [];
    rerender(<MentionInput />);
    expect(screen.getByText(EMPTY_HINT)).toBeInTheDocument();
  });
});

// 委派跟踪只读态（T23，预览合同 #18）：session.readOnly（= delegationRole 'out'）
// 与成员失效只读（上方 suite）是两个不同只读源——跟踪态输入区整体替换为占位
describe('MentionInput 委派跟踪只读态（T23）', () => {
  /** 构造活动会话 summary（默认可写；仅 T23 消费 sessions 字段的 readOnly） */
  function makeSummary(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
      workspaceId: 'ws-1',
      title: '跟踪会话',
      titleAuto: false,
      kind: 'chat',
      lastMessageAt: null,
      pinnedAt: null,
      groupId: null,
      groupName: null,
      sessionType: null,
      delegationRole: null,
      readOnly: false,
      taskId: null,
      teamId: null,
      teamName: null,
      members: [],
      ...overrides,
    };
  }

  it('session.readOnly → 输入区整体替换为只读占位；编辑面与导入入口不渲染', () => {
    sessionState.sessions = [makeSummary({ id: 'sess-1', readOnly: true, delegationRole: 'out' })];
    render(<MentionInput />);
    const locked = screen.getByTestId('composer-readonly');
    expect(locked).toHaveTextContent('只读跟踪会话 · 操作经请求面板');
    expect(locked.querySelector('svg')).toBeInTheDocument();
    // 占位框仍在 72% 输入列内
    expect(locked.closest('[data-testid="composer-column"]')).toBeTruthy();
    // 整体替换：无编辑面、无工具按钮、无回形针（HumanRequestPanel 独立挂载不受影响）
    expect(screen.queryByRole('textbox', { name: '消息输入框' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('从电脑导入')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Agent' })).not.toBeInTheDocument();
  });

  it('非跟踪会话（readOnly=false）→ 编辑面正常、无占位', () => {
    sessionState.sessions = [makeSummary({ id: 'sess-1' })];
    render(<MentionInput />);
    expect(screen.queryByTestId('composer-readonly')).not.toBeInTheDocument();
    expect(editor()).toHaveAttribute('contenteditable', 'true');
  });

  // T24（T23 minor#2 顺手项）：冷启动 activeSessionId 已恢复而 sessions 未水合
  //（空列表 + loading）——find 落空会让 trackingReadOnly 误判 false，编辑面闪
  // 一帧可写窗口；守卫渲染「加载中」占位，水合后按真实 readOnly 分支
  it('sessions 未水合（空列表 + loading）→ 「加载中」占位，编辑面/只读占位均不渲染', () => {
    sessionState.sessions = [];
    sessionState.loading = true;
    render(<MentionInput />);
    const hydrating = screen.getByTestId('composer-hydrating');
    expect(hydrating).toHaveTextContent('加载中');
    expect(hydrating.closest('[data-testid="composer-column"]')).toBeTruthy();
    expect(screen.queryByTestId('composer-readonly')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: '消息输入框' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('从电脑导入')).not.toBeInTheDocument();
  });

  it('水合完成（loading=false）→ 占位消失，按真实 readOnly 分支（跟踪只读）', () => {
    const { rerender } = render(<MentionInput />);
    sessionState.loading = false;
    sessionState.sessions = [makeSummary({ id: 'sess-1', readOnly: true, delegationRole: 'out' })];
    rerender(<MentionInput />);
    expect(screen.queryByTestId('composer-hydrating')).not.toBeInTheDocument();
    expect(screen.getByTestId('composer-readonly')).toHaveTextContent('只读跟踪会话 · 操作经请求面板');
  });
});

describe('MentionInput 聚焦信号（新建会话后聚焦输入框，spec §6.2 ⚡ 免弹窗直达）', () => {
  it('inputFocusTick 递增 → 编辑面获得焦点', () => {
    const { rerender } = render(<MentionInput />);
    const el = editor();
    expect(document.activeElement).not.toBe(el);

    sessionState.inputFocusTick = 1;
    rerender(<MentionInput />);
    expect(document.activeElement).toBe(el);
  });

  it('tick 为 0（初始）不抢焦点', () => {
    render(<MentionInput />);
    expect(document.activeElement).not.toBe(editor());
  });
});

// ═══ 周期 hint（C3 T3，spec §8.5 文案锁）═══

/** 构造周期锚点行（载荷契约对齐主进程 cycle-state.ts insertCycleAnchor） */
function makeAnchor(id: string, status: 'open' | 'closed'): ImMessage {
  return {
    sessionId: 'sess-1',
    sender: 'system',
    body: JSON.stringify({ cycleNo: 1, taskIds: ['T-1'], status }),
    eventType: 'cycle_anchor',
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
    id,
  };
}

describe('MentionInput @ 菜单（在线成员）', () => {
  it('输入 @ 弹出在线成员菜单，离线成员不显示', () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
      makeMember({ instanceId: 'inst-qa', agentName: 'QA-agent', lastRunning: false }),
    ];
    render(<MentionInput />);
    typeInEditor(editor(), '@');
    expect(screen.getByText('选择要 @ 的 agent')).toBeInTheDocument();
    expect(screen.getByText('PM-agent')).toBeInTheDocument();
    expect(screen.queryByText('QA-agent')).not.toBeInTheDocument();
  });

  // 插件总闸（R6 选择类界面不列）：被挂起的成员保留 lastRunning = true——只读 lastRunning 会把它列出来
  it('@ 菜单不列不可用成员（所属插件停用、lastRunning 仍为 true），可用成员照列', () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
      makeMember({
        instanceId: 'inst-nav',
        agentName: '导航员',
        lastRunning: true,
        unavailableReason: 'plugin_disabled',
      }),
    ];
    render(<MentionInput />);
    typeInEditor(editor(), '@');
    expect(screen.getByText('选择要 @ 的 agent')).toBeInTheDocument();
    expect(screen.getByText('PM-agent')).toBeInTheDocument();
    expect(screen.queryByText('导航员')).not.toBeInTheDocument();
    // 按名字搜也搜不到（不是被截断，是不在候选里）
    typeInEditor(editor(), '@导航');
    expect(screen.queryByText('选择要 @ 的 agent')).not.toBeInTheDocument();
  });

  it('按钮限定的 agent 菜单（完整浏览器语义）同样不列不可用成员', async () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
      makeMember({
        instanceId: 'inst-nav',
        agentName: '导航员',
        lastRunning: true,
        unavailableReason: 'plugin_disabled',
      }),
    ];
    sessionState.mentionTrigger = { kind: 'agent', tick: 1 };
    sessionState.mentionScope = 'agent';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    expect(await screen.findByText('PM-agent')).toBeInTheDocument();
    expect(screen.queryByText('导航员')).not.toBeInTheDocument();
  });

  it('输入 @qa 时离线成员被过滤，菜单不渲染', () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-qa', agentName: 'QA-agent', lastRunning: false }),
    ];
    render(<MentionInput />);
    typeInEditor(editor(), '@qa');
    expect(screen.queryByText('选择要 @ 的 agent')).not.toBeInTheDocument();
  });

  it('点击成员菜单项 → 编辑器内 agent pill（data-id=instanceId）；菜单关闭；chip 行退役', () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
    ];
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@');
    fireEvent.click(screen.getByText('PM-agent'));
    expect(hasPill(el, 'agent', 'inst-pm')).toBe(true);
    const pill = el.querySelector('span[data-kind="agent"]') as HTMLSpanElement;
    expect(pill.textContent).toBe('@PM-agent');
    // 菜单关闭
    expect(screen.queryByText('选择要 @ 的 agent')).not.toBeInTheDocument();
    // chip 行已退役——不再有「移除 @xxx」按钮（回归锁）
    expect(screen.queryByLabelText(/移除/)).toBeNull();
  });

  it('重复选择同一 agent → 两个 pill 并存（body 保留全部出现），mentions 序列化去重', async () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
    ];
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@');
    fireEvent.click(screen.getByText('PM-agent'));
    // pill 后继续敲 @ 再选同一成员（pill 折叠空格使 (?:^|\s)@ 局部仍可触发）
    typeAtEnd(el, ' @');
    fireEvent.click(screen.getByText('PM-agent'));
    expect(el.querySelectorAll('span[data-kind="agent"]')).toHaveLength(2);
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(sessionState.sendMessage).toHaveBeenCalledWith('@PM-agent @PM-agent', ['inst-pm'], undefined);
  });
});

describe('MentionInput #T 菜单（task:search 直查库）', () => {
  it('输入 #T 调用 ipc.task.search（限定可激活三态 + 看板来源 + 排除归档 + limit=10）', async () => {
    mockApi.task.search.mockResolvedValue({
      items: [
        makeTaskHit({ id: 'T-001', title: '修复登录', status: 'pending' }),
        makeTaskHit({ id: 'T-005', title: '草稿任务', status: 'draft' }),
      ],
      totalMatched: 2,
    });
    render(<MentionInput />);
    typeInEditor(editor(), '#T');
    expect(await screen.findByText('#T-001 · 修复登录')).toBeInTheDocument();
    expect(screen.getByText('选择要引用的任务')).toBeInTheDocument();
    expect(screen.getByText('#T-005 · 草稿任务')).toBeInTheDocument();
    expect(mockApi.task.search).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      query: 'T',
      statuses: ['draft', 'pending', 'assigned'],
      origins: ['user', 'peer_draft'],
      archived: 'exclude',
      limit: 10,
    });
  });

  // 派发链摘出任务看板 P3（Ruling P3-R1）：直查库时恒传 origins=['user','peer_draft'] 排除 dispatch
  it('# 菜单直查库恒带 origins=["user","peer_draft"] 排除派发链', async () => {
    mockApi.task.search.mockResolvedValue({
      items: [makeTaskHit({ id: 'T-010', title: '用户排队任务', status: 'assigned' })],
      totalMatched: 1,
    });
    render(<MentionInput />);
    typeInEditor(editor(), '#T');
    expect(await screen.findByText('#T-010 · 用户排队任务')).toBeInTheDocument();
    expect(mockApi.task.search).toHaveBeenCalledWith(
      expect.objectContaining({
        origins: ['user', 'peer_draft'],
        statuses: ['draft', 'pending', 'assigned'],
        archived: 'exclude',
      }),
    );
  });

  it('点击任务菜单项 → 编辑器内 task pill（data-id=任务 id）', async () => {
    mockApi.task.search.mockResolvedValue({
      items: [makeTaskHit({ id: 'T-001', title: '修复登录' })],
      totalMatched: 1,
    });
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '#T');
    fireEvent.click(await screen.findByText('#T-001 · 修复登录'));
    expect(hasPill(el, 'task', 'T-001')).toBe(true);
  });
});

describe('MentionInput 发送（serializeSegments 三参契约）', () => {
  it('Enter 发送：agent pill + 任务 pill + 正文 → 载荷 = (body, mentions, undefined)，#T 标记只进正文', async () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
    ];
    mockApi.task.search.mockResolvedValue({
      items: [makeTaskHit({ id: 'T-001', title: '修复登录' })],
      totalMatched: 1,
    });
    render(<MentionInput />);
    const el = editor();
    // 选 agent + 选任务 + 补正文（pill 后继续输入——typeAtEnd 模拟光标处打字）
    typeInEditor(el, '@');
    fireEvent.click(screen.getByText('PM-agent'));
    typeAtEnd(el, ' #T');
    fireEvent.click(await screen.findByText('#T-001 · 修复登录'));
    typeAtEnd(el, ' 请跟进');
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(sessionState.sendMessage).toHaveBeenCalledWith('@PM-agent #T-001 请跟进', ['inst-pm'], undefined);
    // 发送后编辑器清空 + 刷新会话列表
    expect(visibleText(el)).toBe('');
    expect(sessionState.loadSessions).toHaveBeenCalled();
  });

  it('无 mention 时第二参为 undefined', async () => {
    render(<MentionInput />);
    typeInEditor(editor(), '普通消息');
    fireEvent.keyDown(editor(), { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(sessionState.sendMessage).toHaveBeenCalledWith('普通消息', undefined, undefined);
  });

  it('空正文 Enter 不发送', () => {
    render(<MentionInput />);
    typeInEditor(editor(), '   ');
    fireEvent.keyDown(editor(), { key: 'Enter' });
    expect(sessionState.sendMessage).not.toHaveBeenCalled();
  });

  it('菜单激活时 Enter 不发送，Escape 关菜单后可发送', () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
    ];
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@');
    fireEvent.keyDown(el, { key: 'Enter' });
    expect(sessionState.sendMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(el, { key: 'Escape' });
    expect(screen.queryByText('选择要 @ 的 agent')).not.toBeInTheDocument();
    typeInEditor(el, '你好');
    fireEvent.keyDown(el, { key: 'Enter' });
    expect(sessionState.sendMessage).toHaveBeenCalledWith('你好', undefined, undefined);
  });

  it('发送失败恢复：pill 原位 + 正文保留（setSegments 快照恢复）', async () => {
    sessionState.sendMessage = vi.fn().mockRejectedValue(new Error('send failed'));
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
    ];
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@');
    fireEvent.click(screen.getByText('PM-agent'));
    typeAtEnd(el, ' 请处理');
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(hasPill(el, 'agent', 'inst-pm')).toBe(true);
    expect(visibleText(el)).toContain('请处理');
  });

  it('命令 pill 单独存在 → sendMessage body 恰为 /compact（整串拦截语义形态保持）', async () => {
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/');
    fireEvent.click(await screen.findByText('/compact'));
    expect(hasPill(el, 'command', 'compact')).toBe(true);
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(sessionState.sendMessage).toHaveBeenCalledWith('/compact', undefined, undefined);
  });

  it('命令 pill 领头混排（命令+agent+任务+文件+正文）→ 序列化对齐 spec §3：命令按普通消息发送', async () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
    ];
    mockApi.task.search.mockResolvedValue({
      items: [makeTaskHit({ id: 'T-001', title: '修复登录' })],
      totalMatched: 1,
    });
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'package.json', isDirectory: false }],
      truncated: false,
    });
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/com');
    fireEvent.click(await screen.findByText('/compact'));
    typeAtEnd(el, ' @');
    fireEvent.click(screen.getByText('PM-agent'));
    typeAtEnd(el, ' #');
    fireEvent.click(await screen.findByText('#T-001 · 修复登录'));
    typeAtEnd(el, ' @pack');
    fireEvent.click(await screen.findByText('package.json'));
    typeAtEnd(el, ' 请跟进');
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    // store 侧语义：纯命令形态 /^\/([A-Za-z0-9-]+)\s*$/ 才拦截，混排体按普通
    // 消息发送（spec §3 命令行「混排则当普通消息发送」）。本测试 mock 了
    // store.sendMessage，此处只断言三参调用形状
    expect(sessionState.sendMessage).toHaveBeenCalledWith(
      '/compact @PM-agent #T-001 @package.json 请跟进',
      ['inst-pm'],
      { skills: [], files: [{ path: 'package.json' }] },
    );
  });

  it('技能 pill 领头混排（技能+agent+任务+文件+正文）→ 技能不进正文，context 三参对齐 spec §3 表', async () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
    ];
    mockApi.task.search.mockResolvedValue({
      items: [makeTaskHit({ id: 'T-001', title: '修复登录' })],
      totalMatched: 1,
    });
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'package.json', isDirectory: false }],
      truncated: false,
    });
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/code');
    fireEvent.click(await screen.findByText('代码审查工作流'));
    typeAtEnd(el, ' @');
    fireEvent.click(screen.getByText('PM-agent'));
    typeAtEnd(el, ' #');
    fireEvent.click(await screen.findByText('#T-001 · 修复登录'));
    typeAtEnd(el, ' @pack');
    fireEvent.click(await screen.findByText('package.json'));
    typeAtEnd(el, ' 请跟进');
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    // 技能 pill 不进正文（展开块由主进程 <user-context> 注入）；trimmed 去掉
    // 技能 pill 后残留的引导空格
    expect(sessionState.sendMessage).toHaveBeenCalledWith(
      '@PM-agent #T-001 @package.json 请跟进',
      ['inst-pm'],
      {
        skills: [{ slug: 'code-review-workflow', name: '代码审查工作流' }],
        files: [{ path: 'package.json' }],
      },
    );
  });
});

// ═══ 发送被拒提示（插件总闸 R10）═══
// 此前发送失败只把草稿放回输入框，主进程的拒绝文案到不了用户眼前（如「主 agent「X」所属插件在
// 本工作空间已停用——启用插件后再发送，或 @ 一位可用成员」）。现在任何发送失败都在输入框正上方
// 显示主进程返回的原因（逐字）；下一次发送时清掉、切换会话时也清掉。
describe('MentionInput 发送被拒提示（插件总闸 R10）', () => {
  /** 主进程 AgentUnavailableError.message（session-service.ts 发消息文案：目标是队长带「主 agent 」前缀） */
  const REJECTED = '主 agent「导航员」所属插件在本工作空间已停用——启用插件后再发送，或 @ 一位可用成员';

  /** 让 store 的 sendMessage 以给定原因拒绝 */
  function rejectWith(reason: unknown): void {
    sessionState.sendMessage = vi.fn().mockRejectedValue(reason);
  }

  /** 输入正文并回车，等到发送被调用 */
  async function sendText(text: string): Promise<void> {
    typeInEditor(editor(), text);
    fireEvent.keyDown(editor(), { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
  }

  /** 输入框容器（RichComposer 外层的圆角边框容器；2026-12-25 悬浮卡片 rounded-xl） */
  function composerBox(): HTMLElement {
    return editor().closest('.rounded-xl') as HTMLElement;
  }

  it('发送失败 → 输入框正上方出现提示行，文案 = 主进程返回的错误逐字；草稿恢复不变', async () => {
    rejectWith(new Error(REJECTED));
    render(<MentionInput />);
    const body = '帮我把销售看板的周环比口径统一成 ISO 周';
    await sendText(body);

    const hint = await screen.findByTestId('send-error-hint');
    // 文案逐字（图标 aria-hidden，不贡献文字）
    expect(hint.textContent).toBe(REJECTED);
    // 样式（2026-12-25 悬浮输入框定值）：输入列内、无 border-t；内层图标 + 文字
    expect(hint.className).toBe('px-1.5 pb-1.5 text-xs text-status-warning');
    const inner = hint.firstElementChild as HTMLElement;
    expect(inner.className).toBe('inline-flex items-center gap-1');
    const icon = inner.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon).toHaveAttribute('width', '12');
    expect(icon).toHaveAttribute('stroke-width', '1.75');
    expect(icon).toHaveAttribute('aria-hidden', 'true');
    expect(icon?.getAttribute('class')).toContain('inline-block');
    expect(icon?.getAttribute('class')).toContain('align-[-1px]');
    // 位置：紧贴输入框容器（无下间距）
    expect(hint.nextElementSibling).toBe(composerBox());
    // 草稿恢复不变：正文原样回到输入框里，输入框仍可用
    expect(visibleText(editor())).toBe(body);
    expect(editor()).toHaveAttribute('contenteditable', 'true');
  });

  it('与命令提示条同处：commandHint 在上、发送被拒提示在下，两者都在输入框容器之前', async () => {
    rejectWith(new Error(REJECTED));
    const { rerender } = render(<MentionInput />);
    await sendText('你好');
    await screen.findByTestId('send-error-hint');

    sessionState.commandHint = '上一条命令留下的提示';
    rerender(<MentionInput />);

    // DOM 顺序：commandHint → 发送被拒提示 → 输入框容器
    // （A.compareDocumentPosition(B) 的 FOLLOWING 位 =「B 排在 A 之后」）
    const hint = screen.getByTestId('send-error-hint');
    const commandHint = screen.getByText('上一条命令留下的提示');
    const following = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(commandHint.compareDocumentPosition(hint) & following).toBeTruthy();
    expect(hint.compareDocumentPosition(composerBox()) & following).toBeTruthy();
  });

  it('不自动消失：失败之后把时间拨过一小时，提示还在', async () => {
    // 假定时器接管 setTimeout（window.setTimeout 与裸 setTimeout 两种写法都算）——组件若给提示
    // 挂了「N 秒后自动消失」的定时器，拨过之后提示就不在了。
    // 不能改成断言「没挂过定时器」：jsdom 的 Selection.addRange 自己会挂 setTimeout(…, 0)
    // （输入辅助 setCaret 与草稿恢复的光标操作都会经过它），分不清是谁挂的
    vi.useFakeTimers();
    try {
      rejectWith(new Error(REJECTED));
      render(<MentionInput />);
      typeInEditor(editor(), '你好');
      fireEvent.keyDown(editor(), { key: 'Enter' });
      // 手动冲刷 handleSend 的 await 链（不用 waitFor / findBy——假定时器下它们不会自己醒）
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByTestId('send-error-hint').textContent).toBe(REJECTED);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      });
      expect(screen.getByTestId('send-error-hint').textContent).toBe(REJECTED);
    } finally {
      vi.useRealTimers();
    }
  });

  // 换一条主进程的错误文案（会话只读跟踪闸的拒绝语），验证「任何发送失败都显示」不只是插件那一种；
  // 这里没有摆跟踪会话——该态输入区整体被替换，发不出消息
  it('其它发送失败同样显示（不再静默吞掉）：换一条主进程的错误文案也逐字显示', async () => {
    rejectWith(new Error('只读跟踪会话：操作经请求面板进行'));
    render(<MentionInput />);
    await sendText('你好');
    expect((await screen.findByTestId('send-error-hint')).textContent).toBe(
      '只读跟踪会话：操作经请求面板进行',
    );
  });

  it('rejection 不是 Error（字符串）→ 按 String() 显示', async () => {
    rejectWith('字符串形态的失败原因');
    render(<MentionInput />);
    await sendText('你好');
    expect((await screen.findByTestId('send-error-hint')).textContent).toBe('字符串形态的失败原因');
  });

  it('带 Electron 包装前缀的 rejection → 剥净后显示（经 ipcErrorMessage，对已剥净的文案幂等）', async () => {
    rejectWith(new Error(`Error invoking remote method 'session:send': Error: ${REJECTED}`));
    render(<MentionInput />);
    await sendText('你好');
    expect((await screen.findByTestId('send-error-hint')).textContent).toBe(REJECTED);
  });

  it('下一次发送时清掉：发送一发出提示就消失（不等回包）', async () => {
    rejectWith(new Error(REJECTED));
    const { rerender } = render(<MentionInput />);
    await sendText('你好');
    await screen.findByTestId('send-error-hint');

    // 第二次发送在途（永不回包）。假 store 没有订阅机制：换掉 sendMessage 之后要重渲染，
    // 组件才拿得到新的实现
    const pendingSend = vi.fn(() => new Promise(() => {}));
    sessionState.sendMessage = pendingSend;
    rerender(<MentionInput />);
    // 只重渲染不清——提示等的是「发送」
    expect(screen.getByTestId('send-error-hint')).toBeInTheDocument();

    fireEvent.keyDown(editor(), { key: 'Enter' });
    expect(pendingSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('send-error-hint')).toBeNull();
  });

  it('下一次发送仍失败 → 提示换成这一次的原因', async () => {
    rejectWith(new Error(REJECTED));
    const { rerender } = render(<MentionInput />);
    await sendText('你好');
    await screen.findByTestId('send-error-hint');

    // 同上：换掉 sendMessage 后重渲染
    const secondReject = vi.fn().mockRejectedValue(new Error('这一次是别的原因'));
    sessionState.sendMessage = secondReject;
    rerender(<MentionInput />);
    fireEvent.keyDown(editor(), { key: 'Enter' });
    await waitFor(() =>
      expect(screen.getByTestId('send-error-hint').textContent).toBe('这一次是别的原因'),
    );
    expect(secondReject).toHaveBeenCalledTimes(1);
  });

  it('空正文 Enter 不是发送：提示保留', async () => {
    rejectWith(new Error(REJECTED));
    render(<MentionInput />);
    await sendText('你好');
    await screen.findByTestId('send-error-hint');

    // 清空正文后按 Enter（空正文不发送）
    typeInEditor(editor(), '   ');
    fireEvent.keyDown(editor(), { key: 'Enter' });
    expect(sessionState.sendMessage).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('send-error-hint')).toBeInTheDocument();
  });

  it('切换会话时清掉——提示说的是当前会话的队长，不带到别的会话；切回也不再出现', async () => {
    rejectWith(new Error(REJECTED));
    const { rerender } = render(<MentionInput />);
    await sendText('你好');
    await screen.findByTestId('send-error-hint');

    sessionState.activeSessionId = 'sess-2';
    rerender(<MentionInput />);
    expect(screen.queryByTestId('send-error-hint')).toBeNull();

    sessionState.activeSessionId = 'sess-1';
    rerender(<MentionInput />);
    expect(screen.queryByTestId('send-error-hint')).toBeNull();
  });

  it('发送在途时切走会话、失败回包晚到：提示不落进新会话', async () => {
    let rejectSend: (reason: unknown) => void = () => {};
    sessionState.sendMessage = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    const { rerender } = render(<MentionInput />);
    typeInEditor(editor(), '你好');
    fireEvent.keyDown(editor(), { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());

    // 切到会话 2 之后，会话 1 的发送才失败回包
    sessionState.activeSessionId = 'sess-2';
    rerender(<MentionInput />);
    await act(async () => {
      rejectSend(new Error(REJECTED));
    });
    expect(screen.queryByTestId('send-error-hint')).toBeNull();
  });
});

describe('MentionInput 输入法组合期 Enter（中文拼音选字不误发——守卫在 RichComposer）', () => {
  it('isComposing=true 的 Enter 不发送（拼音选字确认）', () => {
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '你好');
    fireEvent.keyDown(el, { key: 'Enter', shiftKey: false, isComposing: true } as unknown as Parameters<typeof fireEvent.keyDown>[1]);
    expect(sessionState.sendMessage).not.toHaveBeenCalled();
    expect(visibleText(el)).toBe('你好');
  });

  it('keyCode 229（IME 事件）的 Enter 不发送', () => {
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, 'nihao');
    fireEvent.keyDown(el, { key: 'Enter', keyCode: 229 } as unknown as Parameters<typeof fireEvent.keyDown>[1]);
    expect(sessionState.sendMessage).not.toHaveBeenCalled();
  });

  it('非组合期 Enter 正常发送（回归保护）', () => {
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, 'hello');
    fireEvent.keyDown(el, { key: 'Enter', shiftKey: false, isComposing: false } as unknown as Parameters<typeof fireEvent.keyDown>[1]);
    expect(sessionState.sendMessage).toHaveBeenCalledWith('hello', undefined, undefined);
  });
});

describe('MentionInput 会话草稿（segments JSON 往返，pill 不丢）', () => {
  it('纯文本草稿：切走清空、切回恢复', () => {
    const { rerender } = render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '会话A的草稿');

    sessionState.activeSessionId = 'sess-2';
    rerender(<MentionInput />);
    expect(visibleText(editor())).toBe('');

    sessionState.activeSessionId = 'sess-1';
    rerender(<MentionInput />);
    expect(visibleText(editor())).toBe('会话A的草稿');
  });

  it('pill 草稿：切走清空、切回 pill 与正文原样恢复', () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
    ];
    const { rerender } = render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@');
    fireEvent.click(screen.getByText('PM-agent'));
    typeAtEnd(el, ' 请跟进');

    sessionState.activeSessionId = 'sess-2';
    rerender(<MentionInput />);
    expect(visibleText(editor())).toBe('');
    expect(editor().querySelector('span[data-kind="agent"]')).toBeNull();

    sessionState.activeSessionId = 'sess-1';
    rerender(<MentionInput />);
    expect(hasPill(editor(), 'agent', 'inst-pm')).toBe(true);
    expect(visibleText(editor())).toContain('请跟进');
  });

  // 2026-11-19 用户反馈：切到文件面板查资料再回会话，半截输入全丢——
  // 根因是草稿存组件 ref，视图切换（MiddlePanel 条件渲染）卸载即销毁。
  // 锁：卸载 → 重挂载（同会话）草稿原样恢复。
  it('视图切换卸载重挂载：纯文本草稿原样恢复', () => {
    const { unmount } = render(<MentionInput />);
    typeInEditor(editor(), '去文件面板查资料前的半句话');
    unmount();

    render(<MentionInput />);
    expect(visibleText(editor())).toBe('去文件面板查资料前的半句话');
  });

  it('视图切换卸载重挂载：pill 草稿原样恢复（pill 与正文同权）', () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
    ];
    const { unmount } = render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@');
    fireEvent.click(screen.getByText('PM-agent'));
    typeAtEnd(el, ' 请跟进');
    unmount();

    render(<MentionInput />);
    expect(hasPill(editor(), 'agent', 'inst-pm')).toBe(true);
    expect(visibleText(editor())).toContain('请跟进');
  });

  it('发送成功后卸载重挂载：不回潮已发送内容（草稿随发送失效）', async () => {
    const { unmount } = render(<MentionInput />);
    typeInEditor(editor(), 'hello');
    fireEvent.keyDown(editor(), { key: 'Enter', shiftKey: false, isComposing: false } as unknown as Parameters<typeof fireEvent.keyDown>[1]);
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    // 冲刷 handleSend 的 await 链（sendMessage → loadSessions → 草稿失效）
    await act(async () => {});
    unmount();

    render(<MentionInput />);
    expect(visibleText(editor())).toBe('');
  });
});

// === @ 统一菜单（v2.11.1 F2，opencode 式）——契约不变，输入方式改 typeInEditor ===
// 契约：@ 触发同一浮层 agent 组 + 文件组，同 query 双源；选文件插 file pill（与
// agent 同形）；空 query 文件组显示根目录默认列表（file.list，不发 searchNames）；
// 📎 直开菜单。
describe('MentionInput @ 统一菜单（v2.11.1 F2）', () => {
  it('输入 @ → agent 组与文件组同浮层渲染（双源同 query）', async () => {
    sessionState.members = [makeMember({ instanceId: 'i-1', agentName: 'coder' })];
    mockApi.file.searchNames.mockResolvedValue({
      hits: [
        { path: 'coder-notes.md', isDirectory: false },
        { path: 'src/', isDirectory: true },
      ],
      truncated: false,
    });
    render(<MentionInput />);
    typeInEditor(editor(), '@coder');
    await waitFor(() => expect(screen.getByText('选择要 @ 的 agent')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('coder-notes.md')).toBeTruthy());
    // 目录命中保留（2026-11-11 B 方案：可钻入；旧实现整类过滤导致输入目录名空列表）
    expect(screen.getByText('src/')).toBeInTheDocument();
  });

  it('选择文件 → 编辑器内 file pill（data-id=路径）；不再有「移除文件」chip', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'package.json', isDirectory: false }],
      truncated: false,
    });
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@pack');
    fireEvent.click(await screen.findByText('package.json'));
    expect(el.querySelector('[data-kind="file"][data-id="package.json"]')).not.toBeNull();
    expect(screen.queryByLabelText('移除文件 package.json')).toBeNull();
  });

  it('空 query → 走忽略过滤根一层 searchNames(rootOnly: true)，保留根目录文件夹与文件且不调 file.list（R2）', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [
        { path: 'backend', isDirectory: true },
        { path: 'frontend', isDirectory: true },
        ...Array.from({ length: 8 }, (_, i) => ({ path: `f${i}.ts`, isDirectory: false })),
      ],
      truncated: false,
      totalMatched: 10,
      indexing: false,
    });
    render(<MentionInput />);
    typeInEditor(editor(), '@');
    await waitFor(() =>
      expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-1', '', {
        limit: 8,
        channel: 'mention',
        rootOnly: true,
      }),
    );
    expect(mockApi.file.list).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('backend')).toBeTruthy());
    expect(screen.getByText('frontend')).toBeInTheDocument();
    expect(screen.getByText('f5.ts')).toBeInTheDocument();
    expect(screen.queryByText('f6.ts')).toBeNull(); // 截 8（FILE_MENU_LIMIT）
  });

  it('工具条 file 触发 → 直开文件限定菜单：全量递归列表 + 固定导入条目，编辑器零侵入', async () => {
    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'README.md', isDirectory: false }],
      truncated: false,
    });
    render(<MentionInput />);
    await waitFor(() =>
      expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-1', '', {
        limit: 100,
        channel: 'mention',
      }),
    );
    await waitFor(() => expect(screen.getByText('README.md')).toBeTruthy());
    expect(screen.getByText('从电脑导入…')).toBeTruthy();
    // 零文本侵入（2026-11-05 实测 bug 1/2 回归锁）：不插 @、不产生换行
    expect(visibleText(editor())).toBe('');
  });

  it('searchNames 失败 → 文件组静默不渲染且不崩（错误路径）', async () => {
    mockApi.file.searchNames.mockRejectedValue(new Error('boom'));
    render(<MentionInput />);
    typeInEditor(editor(), '@zzz');
    await waitFor(() => expect(mockApi.file.searchNames).toHaveBeenCalled());
    // 无菜单渲染（agent 组也空）、编辑面仍在
    expect(screen.queryByText('引用文件 / 文件夹')).toBeNull();
    expect(screen.getByRole('textbox')).toBeTruthy();
  });

  // 终审 M1：会话切换清空陈旧 fileHits——跨 workspace 切会话后再敲 @ 不闪现
  // 旧文件命中。会话切换 effect 显式 setFileHits([])；新 ws 的 searchNames 挂起
  // （pending Promise）期间断言同步完成。
  it('会话切换清空陈旧 fileHits——跨 workspace 切会话后再敲 @ 不闪现旧文件', async () => {
    mockApi.file.searchNames.mockResolvedValueOnce({
      hits: [{ path: 'old-ws.md', isDirectory: false }],
      truncated: false,
    });
    const { rerender } = render(<MentionInput />);
    // 敲 @ 触发 ws-1 根一层列表：fileHits 填入 old-ws.md，文件组渲染
    typeInEditor(editor(), '@');
    await waitFor(() => expect(screen.getByText('old-ws.md')).toBeTruthy());

    // 切到 ws-2 + sess-2：会话切换 effect 应清空 fileHits（终审 M1 行为补丁）
    sessionState.activeSessionId = 'sess-2';
    workspaceState.getActive = () => ({ id: 'ws-2', name: 'ws-2' });
    // 新 workspace searchNames 永不 resolve——模拟 IPC 未返回期间
    mockApi.file.searchNames.mockReturnValueOnce(new Promise(() => {}));
    rerender(<MentionInput />);

    // 再敲 @：触发 ws-2 根一层请求（menuType='agent' + workspaceId='ws-2'），
    // 但 mock 挂起——若无会话切换清理，fileHits 残留 old-ws.md 导致菜单闪现
    typeInEditor(editor(), '@');

    // 断言：陈旧 fileHits 已清，菜单文件组不渲染（agent 组也空），旧文件不在
    expect(screen.queryByText('old-ws.md')).toBeNull();
    expect(screen.queryByText('引用文件 / 文件夹')).toBeNull();
    // 新 ws 的 searchNames(rootOnly) 必须已被发起——证明 effect 链路正确，只是 await 未返回
    expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-2', '', {
      limit: 8,
      channel: 'mention',
      rootOnly: true,
    });
  });

  it('发送失败恢复文件 pill 原位（@路径 pill 形态）', async () => {
    sessionState.sendMessage.mockRejectedValue(new Error('net'));
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'a.ts', isDirectory: false }],
      truncated: false,
    });
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@a');
    fireEvent.click(await screen.findByText('a.ts'));
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(hasPill(el, 'file', 'a.ts')).toBe(true);
  });
});

// === @ 菜单会话组（跨会话引用 spec 2026-09-30 §5）：
//   第三组「引用会话」——已加载会话列表排除当前会话，标题子串过滤，
//   选中走 selectWithPill({ kind:'session', id, label })，context.sessions 透传。
//   数据源 store.sessions（与 IPC 解耦——切会话已 loadSessions 拉过即可）。
//   GROUP_LABEL '引用会话'，菜单图标 lucide-messages-square 12px / stroke 1.75。
//   键盘导航跨组扁平序列：会话条目追加在 file 组之后（spec agent → file → session 顺序）。
describe('MentionInput @ 菜单会话组（跨会话引用）', () => {
  beforeEach(() => {
    // 当前激活会话 sess-2 必须出现在 sessions 中（真实 store 行为）但渲染侧
    // 排除——选择自身无意义（spec §5）；会话标题含「设计讨论」/「当前会话标题」
    sessionState.sessions = [
      { id: 'sess-1', title: '设计讨论' } as unknown as SessionSummary,
      { id: 'sess-2', title: '当前会话标题' } as unknown as SessionSummary,
      { id: 'sess-3', title: '实现笔记' } as unknown as SessionSummary,
    ];
    sessionState.activeSessionId = 'sess-2';
  });

  it('打 @ 出现「引用会话」组；当前会话不在列表；标题子串过滤', () => {
    render(<MentionInput />);
    typeInEditor(editor(), '@');
    // 组标签（className 含 .text-tertiary 是渲染契约：<div className="px-3 py-1 text-xs text-tertiary">）
    expect(screen.getByText('引用会话', { selector: '.text-tertiary' })).toBeInTheDocument();
    // 会话条目（排除 sess-2 当前会话）
    expect(screen.getByText('设计讨论')).toBeInTheDocument();
    expect(screen.getByText('实现笔记')).toBeInTheDocument();
    expect(screen.queryByText('当前会话标题')).not.toBeInTheDocument();

    // 标题子串过滤：@设计 → 仅「设计讨论」命中
    typeInEditor(editor(), '@设计');
    expect(screen.getByText('设计讨论')).toBeInTheDocument();
    expect(screen.queryByText('实现笔记')).not.toBeInTheDocument();
  });

  it('会话组在 agent + file 组之后渲染（spec agent → file → session 顺序）', async () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-1', agentName: 'PM-agent', lastRunning: true }),
    ];
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'a.ts', isDirectory: false }],
      truncated: false,
    });
    render(<MentionInput />);
    typeInEditor(editor(), '@');
    // 文件组需 searchNames 异步返回——waitFor 等渲染
    await waitFor(() => expect(screen.getByText('a.ts')).toBeInTheDocument());
    // 三组标签按出现顺序断言：group label 在渲染序列的相对位置即文档顺序
    const labels = Array.from(document.querySelectorAll('.text-tertiary'))
      .map((n) => n.textContent)
      .filter((t): t is string => t !== null);
    const agentIdx = labels.indexOf('选择要 @ 的 agent');
    const fileIdx = labels.indexOf('引用文件 / 文件夹');
    const sessionIdx = labels.indexOf('引用会话');
    expect(agentIdx).toBeGreaterThanOrEqual(0);
    expect(fileIdx).toBeGreaterThan(agentIdx);
    expect(sessionIdx).toBeGreaterThan(fileIdx);
  });

  it('选中会话 → session pill（data-id=会话 id）+ 发送载荷 context.sessions', async () => {
    render(<MentionInput />);
    const el = editor();
    // 跨会话引用常见形态：先有正文，再 @ 引用会话（spec §6 真实使用）。
    // @ 触发需空白前缀锚定（spec `(?:^|\s)@`）——先整段建「参考」，再 append「 @设计」
    typeInEditor(el, '参考');
    typeAtEnd(el, ' @设计');
    fireEvent.click(screen.getByText('设计讨论'));
    expect(hasPill(el, 'session', 'sess-1')).toBe(true);
    // 菜单关闭 + 显示文本含会话标题（pill 显示语义对齐其他五类）
    expect(screen.queryByText('引用会话')).not.toBeInTheDocument();
    expect(visibleText(el)).toContain('参考');
    expect(visibleText(el)).toContain('设计讨论');

    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    // composer-segments serializeSessions 收口：body 内 @label，context.sessions 含去重 sessionId + title
    expect(sessionState.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('参考'),
      undefined,
      expect.objectContaining({
        sessions: [{ sessionId: 'sess-1', title: '设计讨论' }],
      }),
    );
  });

  it('无其他会话时（仅当前会话）→ 会话组不渲染、不报错', () => {
    sessionState.sessions = [
      { id: 'sess-2', title: '当前会话标题' } as unknown as SessionSummary,
    ];
    sessionState.activeSessionId = 'sess-2';
    // 菜单开需要至少一个非空组——seed 一名在线成员让 @ 菜单可渲染
    sessionState.members = [
      makeMember({ instanceId: 'inst-1', agentName: 'PM-agent', lastRunning: true }),
    ];
    render(<MentionInput />);
    typeInEditor(editor(), '@');
    // agent 组仍渲染（双源契约不变），会话组因排除后为空不出现
    expect(screen.getByText('选择要 @ 的 agent')).toBeInTheDocument();
    expect(screen.queryByText('引用会话')).not.toBeInTheDocument();
  });

  it('sessions 列表为空 → 会话组不渲染；其它组不受影响', async () => {
    sessionState.sessions = [];
    // seed 文件列表让文件组可渲染——验证会话组缺席不污染其它组
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'a.ts', isDirectory: false }],
      truncated: false,
    });
    render(<MentionInput />);
    typeInEditor(editor(), '@');
    await waitFor(() => expect(screen.getByText('a.ts')).toBeInTheDocument());
    // 等待文件组实际渲染后再断言——避免异步未到前假阴性
    expect(screen.queryByText('引用会话')).not.toBeInTheDocument();
    expect(screen.getByText('引用文件 / 文件夹')).toBeInTheDocument();
  });
});

describe('MentionInput / 菜单（命令 + 技能两组）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const advanceDebounce = async (): Promise<void> => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
  };

  it('空 body 输入 / 触发命令+技能两组菜单；未安装技能不出现', async () => {
    render(<MentionInput />);
    typeInEditor(editor(), '/');
    expect(await screen.findByText('命令')).toBeInTheDocument();
    expect(screen.getByText('技能')).toBeInTheDocument();
    expect(screen.getByText('/compact')).toBeInTheDocument();
    expect(screen.getByText(/压缩会话历史/)).toBeInTheDocument();
    expect(screen.getByText('代码审查工作流')).toBeInTheDocument();
    expect(screen.queryByText('未安装技能')).not.toBeInTheDocument();
  });

  it('选择命令 → 编辑器内 command pill（data-id=命令名）；菜单关闭', async () => {
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/com');
    fireEvent.click(await screen.findByText('/compact'));
    expect(hasPill(el, 'command', 'compact')).toBe(true);
    expect(screen.queryByText('命令')).not.toBeInTheDocument();
  });

  it('选择技能 → 编辑器内 skill pill（data-id=slug），触发局部被替换清除', async () => {
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/code');
    fireEvent.click(await screen.findByText('代码审查工作流'));
    expect(hasPill(el, 'skill', 'code-review-workflow')).toBe(true);
    // 编辑器可见文本恰为 pill 显示文本——'/code' 触发局部已被 insertPill 替换
    expect(visibleText(el)).toBe('代码审查工作流');
    expect(screen.queryByText('技能')).not.toBeInTheDocument();
  });

  it('query 过滤：/comp 仅命中命令组，/zzz 无匹配整菜单收起', async () => {
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/');
    await screen.findByText('命令');
    typeInEditor(el, '/comp');
    expect(screen.getByText('命令')).toBeInTheDocument();
    expect(screen.queryByText('技能')).not.toBeInTheDocument();
    typeInEditor(el, '/zzz');
    expect(screen.queryByText('命令')).not.toBeInTheDocument();
    expect(screen.queryByText('技能')).not.toBeInTheDocument();
  });

  it('菜单激活时 Enter 不发送（命令菜单）', async () => {
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/');
    await screen.findByText('命令');
    fireEvent.keyDown(el, { key: 'Enter' });
    expect(sessionState.sendMessage).not.toHaveBeenCalled();
  });

  it('Escape 关命令菜单', async () => {
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/');
    await screen.findByText('命令');
    fireEvent.keyDown(el, { key: 'Escape' });
    expect(screen.queryByText('命令')).not.toBeInTheDocument();
  });

  it('空 body + 仅技能 pill 可发送（v2.11 §7.1——context 透传，技能正文即 prompt）', async () => {
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/code');
    fireEvent.click(await screen.findByText('代码审查工作流'));
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(sessionState.sendMessage).toHaveBeenCalledWith(
      '',
      undefined,
      { skills: [{ slug: 'code-review-workflow', name: '代码审查工作流' }], files: [] },
    );
    // 发送后编辑器清空（pill 随 clear 整体移除）
    expect(visibleText(el)).toBe('');
    expect(sessionState.loadSessions).toHaveBeenCalled();
  });

  it('技能 pill + 文件 pill 组装完整 context 发送', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'src/a.ts', isDirectory: false }],
      truncated: false,
    });
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/code');
    await advanceDebounce();
    fireEvent.click(screen.getByText('代码审查工作流'));
    typeAtEnd(el, '@/a');
    await advanceDebounce();
    fireEvent.click(screen.getByText('src/a.ts'));
    typeAtEnd(el, ' 帮我看看');
    fireEvent.keyDown(el, { key: 'Enter' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    // 文件 pill 序列化 = '@' + path（searchNames 的 path 无前导 /——与 v2.11
    // 菜单选择的 insertMention(`@${f.path}`) 同形；旧用例的 '@/src/a.ts'
    // 是 textarea 手敲整串的产物，菜单选择路径从不产生）
    expect(sessionState.sendMessage).toHaveBeenCalledWith(
      '@src/a.ts 帮我看看',
      undefined,
      {
        skills: [{ slug: 'code-review-workflow', name: '代码审查工作流' }],
        files: [{ path: 'src/a.ts' }],
      },
    );
  });

  it('body 非空时不触发 / 菜单（回归锁——句中 / 不属于命令命名空间）', async () => {
    render(<MentionInput />);
    const el = editor();
    // 等挂载数据就绪并确认菜单可开，排除「数据未到」假阴性
    typeInEditor(el, '/');
    await screen.findByText('命令');
    typeInEditor(el, '看下');
    typeInEditor(el, '看下/');
    expect(screen.queryByText('命令')).not.toBeInTheDocument();
    expect(screen.queryByText('技能')).not.toBeInTheDocument();
  });

  it('// 转义路径：第二个 / 即关菜单，Enter 原样发送 //（strip 在 session.store）', async () => {
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/');
    await screen.findByText('命令');
    // 第二个 / 不在命令字符集 [^\s/] 内：命令正则不命中，菜单关闭
    typeInEditor(el, '//');
    expect(screen.queryByText('命令')).not.toBeInTheDocument();
    typeInEditor(el, '//not-a-command');
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(sessionState.sendMessage).toHaveBeenCalledWith('//not-a-command', undefined, undefined);
  });

  it('发送失败恢复技能 pill 原位与正文', async () => {
    sessionState.sendMessage = vi.fn().mockRejectedValue(new Error('boom'));
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/code');
    fireEvent.click(await screen.findByText('代码审查工作流'));
    typeAtEnd(el, '帮我审查这段逻辑');
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(hasPill(el, 'skill', 'code-review-workflow')).toBe(true);
    expect(visibleText(el)).toContain('帮我审查这段逻辑');
  });

  it('会话切换：技能 pill 随草稿保留，切回原样恢复（「切走清空 chips」语义随三数组退役）', async () => {
    const { rerender } = render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/code');
    fireEvent.click(await screen.findByText('代码审查工作流'));
    sessionState.activeSessionId = 'sess-2';
    rerender(<MentionInput />);
    expect(visibleText(el)).toBe('');
    sessionState.activeSessionId = 'sess-1';
    rerender(<MentionInput />);
    expect(hasPill(el, 'skill', 'code-review-workflow')).toBe(true);
  });

  it('listCommands 失败 → 菜单不渲染且不崩（错误路径静默）', async () => {
    mockApi.session.listCommands.mockRejectedValue(new Error('boom'));
    render(<MentionInput />);
    typeInEditor(editor(), '/');
    await act(async () => {});
    expect(screen.queryByText('命令')).not.toBeInTheDocument();
    expect(editor()).toHaveAttribute('contenteditable', 'true');
  });

  it('resource.list 失败 → 技能组缺席，命令组不受影响（错误路径静默）', async () => {
    mockApi.resource.list.mockRejectedValue(new Error('boom'));
    render(<MentionInput />);
    typeInEditor(editor(), '/');
    expect(await screen.findByText('命令')).toBeInTheDocument();
    expect(screen.queryByText('代码审查工作流')).not.toBeInTheDocument();
  });
});

describe('MentionInput 工具条触发（mentionTrigger，2026-11-05 零文本侵入）', () => {
  it('mentionTrigger 变更 → 聚焦 + 直开菜单；输入框零文本侵入（残留/跳行回归锁）', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [
        { path: 'README.md', isDirectory: false },
        { path: 'src/a.ts', isDirectory: false },
      ],
      truncated: false,
    });
    const { rerender } = render(<MentionInput />);
    const el = editor();
    expect(document.activeElement).not.toBe(el);

    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    rerender(<MentionInput />);
    // 焦点落菜单内搜索框（编辑器不抢焦）；零文本侵入：不插 @、不产生换行——
    // 实测 bug 1/2 回归锁
    expect(document.activeElement).not.toBe(el);
    expect(visibleText(el)).toBe('');
    expect(el.querySelector('br')).toBeNull();
    await waitFor(() => expect(screen.getByText('引用文件 / 文件夹')).toBeInTheDocument());
    expect(screen.getByText('README.md')).toBeInTheDocument();
  });

  it('skill 触发 → 直开技能组菜单（命令组隐藏，预览 ② 卡6），编辑器零侵入', async () => {
    sessionState.mentionTrigger = { kind: 'skill', tick: 1 };
    sessionState.mentionScope = 'skill';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    expect(visibleText(editor())).toBe('');
    // waitFor 内重查（findByText 的元素引用会被数据到达后的重渲染替换成陈旧节点）
    await waitFor(() => expect(screen.getByText('技能')).toBeInTheDocument());
    expect(screen.getByText('代码审查工作流')).toBeInTheDocument();
    expect(screen.queryByText('命令')).not.toBeInTheDocument();
    expect(screen.queryByText('compact')).not.toBeInTheDocument();
  });

  it('命令菜单打开时点 Agent 按钮 → 跨类型 bump 直接覆盖 menuType，旧菜单让位', async () => {
    const { rerender } = render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/');
    expect(await screen.findByText('命令')).toBeInTheDocument();

    sessionState.mentionTrigger = { kind: 'agent', tick: 1 };
    sessionState.mentionScope = 'agent';
    rerender(<MentionInput />);
    expect(screen.queryByText('命令')).not.toBeInTheDocument();
    // agent 组空（无在线成员）→ 空态行可感知（手输的 '/' 是用户自己的正文，保留）
    expect(await screen.findByText('暂无在线 agent')).toBeInTheDocument();
    expect(visibleText(el)).toBe('/');
  });

  it('限定菜单打开时键入任意字符 → 菜单关闭、字符留作正文（无触发符残留）', async () => {
    sessionState.mentionTrigger = { kind: 'skill', tick: 1 };
    sessionState.mentionScope = 'skill';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    await waitFor(() => expect(screen.getByText('技能')).toBeInTheDocument());

    typeInEditor(editor(), '好');
    await waitFor(() => expect(screen.queryByText('技能')).toBeNull());
    expect(sessionState.mentionScope).toBeNull();
    expect(visibleText(editor())).toBe('好');
  });

  it('mentionTrigger=null（初始）不开菜单也不抢焦点', () => {
    render(<MentionInput />);
    expect(visibleText(editor())).toBe('');
    expect(document.activeElement).not.toBe(editor());
  });

  it('面板切换重挂载不回放旧菜单（实测 bug 3 回归锁）：信号一次性 + 卸载清 scope', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'README.md', isDirectory: false }],
      truncated: false,
    });
    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { unmount } = render(<MentionInput />);
    await waitFor(() => expect(screen.getByText('README.md')).toBeTruthy());
    // 触发信号已消费（一次性语义——滞留即重挂载回放）
    expect(sessionState.mentionTrigger).toBeNull();
    // 面板切走（组件卸载，菜单未选择未关闭）→ scope 随卸载清空（工具条高亮不残留）
    unmount();
    expect(sessionState.mentionScope).toBeNull();
    // 切回会话（重挂载）→ 菜单不自动弹出、不抢焦点、输入框干净
    render(<MentionInput />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.queryByText('引用文件 / 文件夹')).toBeNull();
    expect(visibleText(editor())).toBe('');
    expect(document.activeElement).not.toBe(editor());
  });
});

// === 按钮限定菜单（mentionScope）生命周期与空态（2026-11-05 预览 ② 卡2/卡3）===
describe('MentionInput 按钮限定菜单（mentionScope）', () => {
  it('agent 限定 + 无在线成员 → 空态行（主行 + 引导副行），菜单可感知', async () => {
    sessionState.members = [];
    sessionState.mentionTrigger = { kind: 'agent', tick: 1 };
    sessionState.mentionScope = 'agent';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    expect(await screen.findByText('暂无在线 agent')).toBeInTheDocument();
    expect(screen.getByText('在「成员」面板启动 agent 后即可引用')).toBeInTheDocument();
    // 空态期间限定不显示文件组（统一菜单被锁到 agent 单组）
    expect(screen.queryByText('引用文件 / 文件夹')).not.toBeInTheDocument();
  });

  it('file 限定 + 空工作空间 → 空态行 + 固定导入条目仍可见', async () => {
    mockApi.file.searchNames.mockResolvedValue({ hits: [], truncated: false, totalMatched: 0 });
    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    expect(await screen.findByText('工作空间暂无文件')).toBeInTheDocument();
    expect(screen.getByText('从电脑导入…')).toBeInTheDocument();
  });

  it('选中条目 → closeMentionScope；pill 追加到末尾且无触发符残留', async () => {
    sessionState.members = [makeMember({ instanceId: 'inst-1', agentName: '程序员' })];
    sessionState.mentionTrigger = { kind: 'agent', tick: 1 };
    sessionState.mentionScope = 'agent';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    fireEvent.click(await screen.findByText('程序员'));
    expect(sessionState.closeMentionScope).toHaveBeenCalled();
    expect(editor().querySelector('[data-kind="agent"][data-id="inst-1"]')).not.toBeNull();
    // 零残留：编辑器内容恰为 pill 显示文本（@程序员），无游离触发符
    expect(visibleText(editor())).toBe('@程序员');
  });

  it('触发符失配（scope=agent 却键入 #）→ scope 清空、回统一任务菜单', async () => {
    mockApi.task.search.mockResolvedValue({
      items: [makeTaskHit({ id: 'T-9', title: '修复登录' })],
      totalMatched: 1,
    });
    sessionState.mentionTrigger = { kind: 'agent', tick: 1 };
    sessionState.mentionScope = 'agent';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    // 键入 #（scope 生命周期：菜单类型与 scope 失配即结束限定）
    typeInEditor(editor(), '#');
    await waitFor(() => expect(sessionState.closeMentionScope).toHaveBeenCalled());
    expect(sessionState.mentionScope).toBeNull();
    // scope 已清空 → 手动 # 的统一任务菜单（非 agent 空态）
    await waitFor(() => expect(screen.getByText('选择要引用的任务')).toBeInTheDocument());
  });

  it('Esc → 菜单关闭且 scope 清空；输入框零残留（实测 bug 1 回归锁）', async () => {
    sessionState.mentionTrigger = { kind: 'skill', tick: 1 };
    sessionState.mentionScope = 'skill';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    await waitFor(() => expect(screen.getByText('技能')).toBeInTheDocument());
    fireEvent.keyDown(editor(), { key: 'Escape' });
    expect(sessionState.closeMentionScope).toHaveBeenCalled();
    expect(sessionState.mentionScope).toBeNull();
    expect(visibleText(editor())).toBe('');
  });

  it('手动键入（scope=null）@ 仍出统一菜单：agent+文件+会话三组（回归锁）', async () => {
    sessionState.members = [makeMember({ instanceId: 'inst-1', agentName: '程序员' })];
    sessionState.sessions = [
      { id: 'sess-2', title: '别的会话' } as SessionSummary,
    ];
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'a.md', isDirectory: false }],
      truncated: false,
    });
    render(<MentionInput />);
    typeInEditor(editor(), '@');
    expect(await screen.findByText('选择要 @ 的 agent')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('a.md')).toBeTruthy());
    expect(screen.getByText('引用会话')).toBeInTheDocument();
  });
});

// === 按钮限定菜单数据完整性（2026-11-05 实测修订）：按钮流 = 完整浏览器，
//     不受手动过滤菜单的 8/10 条截断；文件限定空 query 走全量递归 ===
describe('MentionInput 按钮限定菜单数据完整性', () => {
  /** 按钮触发并等待菜单打开的公共前奏 */
  async function openScoped(kind: 'agent' | 'skill' | 'file' | 'session' | 'task'): Promise<void> {
    sessionState.mentionTrigger = { kind, tick: 1 };
    sessionState.mentionScope = kind;
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }

  it('file 限定空 query → searchNames("", { limit: 100, channel: "mention" }) 全量递归，>8 条全显', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: Array.from({ length: 12 }, (_, i) => ({ path: `src/deep/f${i}.ts`, isDirectory: false })),
      truncated: false,
      totalMatched: 12,
    });
    await openScoped('file');
    await waitFor(() =>
      expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-1', '', {
        limit: 100,
        channel: 'mention',
      }),
    );
    expect(mockApi.file.list).not.toHaveBeenCalled();
    // 第 12 条可见 = 不受 FILE_MENU_LIMIT=8 截断
    await waitFor(() => expect(screen.getByText('src/deep/f11.ts')).toBeInTheDocument());
  });

  it('agent 限定：12 个在线成员全显（不受 MENU_LIMIT=10 截断）', async () => {
    sessionState.members = Array.from({ length: 12 }, (_, i) =>
      makeMember({ instanceId: `inst-${i}`, agentName: `成员${i}` }),
    );
    await openScoped('agent');
    await waitFor(() => expect(screen.getByText('成员0')).toBeInTheDocument());
    expect(screen.getByText('成员11')).toBeInTheDocument();
  });

  it('skill 限定：10 个已装技能全显（不受 COMMAND_MENU_LIMIT=8 截断）', async () => {
    mockApi.resource.list.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => makeSkillResource({ slug: `skill-${i}`, name: `技能${i}` })),
    );
    await openScoped('skill');
    await waitFor(() => expect(screen.getByText('技能0')).toBeInTheDocument());
    expect(screen.getByText('技能9')).toBeInTheDocument();
  });

  it('session 限定：10 个其他会话全显（不受 SESSION_MENU_LIMIT=8 截断）', async () => {
    sessionState.sessions = Array.from({ length: 10 }, (_, i) =>
      ({ id: `sess-x${i}`, title: `历史会话${i}` }) as SessionSummary,
    );
    await openScoped('session');
    await waitFor(() => expect(screen.getByText('历史会话0')).toBeInTheDocument());
    expect(screen.getByText('历史会话9')).toBeInTheDocument();
  });

  it('task 限定：12 条可激活任务经 task:search(limit: 100) 全显（不受 MENU_LIMIT=10 截断）', async () => {
    mockApi.task.search.mockResolvedValue({
      items: Array.from({ length: 12 }, (_, i) =>
        makeTaskHit({ id: `T-${100 + i}`, title: `任务${i}`, status: 'pending' }),
      ),
      totalMatched: 12,
    });
    await openScoped('task');
    await waitFor(() =>
      expect(mockApi.task.search).toHaveBeenCalledWith({
        workspaceId: 'ws-1',
        query: '',
        statuses: ['draft', 'pending', 'assigned'],
        origins: ['user', 'peer_draft'],
        archived: 'exclude',
        limit: 100,
      }),
    );
    await waitFor(() => expect(screen.getByText(/任务0/)).toBeInTheDocument());
    expect(screen.getByText(/任务11/)).toBeInTheDocument();
  });
});

// === 菜单内搜索框（2026-11-05 用户定案）：按钮限定菜单顶部独立搜索框——
//     输入即过滤（不经会话框）、键盘闭环（↑↓/Enter/Tab/Esc）、无匹配空态 ===
describe('MentionInput 限定菜单内搜索框', () => {
  /** 打开 agent 限定菜单（两个成员）并等列表就绪 */
  async function openAgentMenuWithMembers(): Promise<HTMLInputElement> {
    sessionState.members = [
      makeMember({ instanceId: 'inst-甲', agentName: '成员甲' }),
      makeMember({ instanceId: 'inst-乙', agentName: '成员乙' }),
    ];
    sessionState.mentionTrigger = { kind: 'agent', tick: 1 };
    sessionState.mentionScope = 'agent';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    const input = (await screen.findByTestId('scope-search')) as HTMLInputElement;
    await waitFor(() => expect(screen.getByText('成员甲')).toBeInTheDocument());
    return input;
  }

  it('菜单打开即有搜索框并承接焦点（编辑器不被抢焦）', async () => {
    const input = await openAgentMenuWithMembers();
    expect(input.placeholder).toBe('搜索 agent');
    expect(document.activeElement).toBe(input);
    expect(document.activeElement).not.toBe(editor());
  });

  it('搜索框输入即过滤列表（不经会话框——编辑器零残留）', async () => {
    const input = await openAgentMenuWithMembers();
    fireEvent.change(input, { target: { value: '甲' } });
    await waitFor(() => expect(screen.queryByText('成员乙')).toBeNull());
    expect(screen.getByText('成员甲')).toBeInTheDocument();
    expect(visibleText(editor())).toBe('');
  });

  it('Enter 选中当前高亮条目 → pill 插入、菜单关闭、焦点交还编辑器', async () => {
    const input = await openAgentMenuWithMembers();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    // 高亮第 2 条（成员乙）被选中
    await waitFor(() =>
      expect(editor().querySelector('[data-kind="agent"][data-id="inst-乙"]')).not.toBeNull(),
    );
    expect(screen.queryByTestId('scope-search')).toBeNull();
    expect(document.activeElement).toBe(editor());
  });

  it('Esc 关闭菜单 + 输入框零残留 + 焦点交还编辑器', async () => {
    const input = await openAgentMenuWithMembers();
    fireEvent.change(input, { target: { value: '甲' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('scope-search')).toBeNull();
    expect(visibleText(editor())).toBe('');
    expect(document.activeElement).toBe(editor());
    expect(sessionState.mentionScope).toBeNull();
  });

  it('清空残留 <br> 的脏编辑器上选中 → 复位纯净再插 pill，不跳行（实测 bug 4 回归锁）', async () => {
    sessionState.members = [makeMember({ instanceId: 'inst-1', agentName: '程序员' })];
    sessionState.mentionTrigger = { kind: 'agent', tick: 1 };
    sessionState.mentionScope = 'agent';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    // 仿真 Chromium「输入过再全选删除」残留 <br> 的脏 DOM（jsdom 不自然产生）
    const el = editor();
    el.appendChild(document.createElement('br'));
    fireEvent.click(await screen.findByText('程序员'));
    const pill = el.querySelector('[data-kind="agent"][data-id="inst-1"]');
    expect(pill).not.toBeNull();
    // 残留 <br> 已被复位清除——pill 为首个子节点，无跳行
    expect(el.querySelector('br')).toBeNull();
    expect(el.firstChild).toBe(pill);
  });

  it('搜索无命中 → 「无匹配」空态（与组空态区分）', async () => {
    const input = await openAgentMenuWithMembers();
    fireEvent.change(input, { target: { value: '不存在的名字' } });
    await waitFor(() => expect(screen.getByText(/无匹配「不存在的名字」/)).toBeInTheDocument());
    expect(screen.queryByText('成员甲')).toBeNull();
  });

  it('文件限定：搜索框输入走 debounce searchNames（会话框 query 不参与）', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'src/a.ts', isDirectory: false }],
      truncated: false,
    });
    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    await waitFor(() =>
      expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-1', '', {
        limit: 100,
        channel: 'mention',
      }),
    );
    const input = (await screen.findByTestId('scope-search')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'a.t' } });
    // debounce 200ms（真实时钟等待——fake timers 会冻结 waitFor 轮询导致挂起）
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(mockApi.file.searchNames).toHaveBeenLastCalledWith('ws-1', 'a.t', {
      limit: 100,
      channel: 'mention',
    });
    expect(screen.getByText('src/a.ts')).toBeInTheDocument();
  });

  it('文件限定：truncated=true → 结果列表底部示警「扫描已达上限」（方案 C）', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'src/a.ts', isDirectory: false }],
      truncated: true,
    });
    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    await waitFor(() => expect(screen.getByText('src/a.ts')).toBeInTheDocument());
    expect(screen.getByText(/扫描已达上限/)).toBeInTheDocument();
  });

  it('文件限定：truncated=false → 不显示扫描上限示警', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'src/a.ts', isDirectory: false }],
      truncated: false,
    });
    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    await waitFor(() => expect(screen.getByText('src/a.ts')).toBeInTheDocument());
    expect(screen.queryByText(/扫描已达上限/)).toBeNull();
  });

  it('文件限定：零命中 + truncated=true → 空态改口「未在已扫描范围内找到」（不宣称没有）', async () => {
    mockApi.file.searchNames.mockResolvedValue({ hits: [], truncated: true });
    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    const input = (await screen.findByTestId('scope-search')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'zzz' } });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(screen.getByText('未在已扫描范围内找到「zzz」')).toBeInTheDocument();
    expect(screen.queryByText('无匹配「zzz」')).toBeNull();
  });

  it('手动路径无搜索框（@ 统一菜单保持原形态）', async () => {
    sessionState.members = [makeMember({ instanceId: 'inst-1', agentName: '成员甲' })];
    render(<MentionInput />);
    typeInEditor(editor(), '@');
    expect(await screen.findByText('成员甲')).toBeInTheDocument();
    expect(screen.queryByTestId('scope-search')).toBeNull();
  });
});

// === 触发正则放宽（v2.11.1 F1：中文过滤）——旧字符集 [A-Za-z0-9-] 不含中文，
// 敲中文名菜单即关（预置技能名恰是中文）===
describe('MentionInput 触发正则放宽（中文过滤）', () => {
  it('/代码 → 命令菜单技能组按中文名过滤（含中文名技能命中、其它排除）', async () => {
    mockApi.resource.list.mockResolvedValue([
      makeSkillResource({ slug: 'code-review', name: '代码审查' }),
      makeSkillResource({ slug: 'write-tests', name: '写测试' }),
    ]);
    render(<MentionInput />);
    typeInEditor(editor(), '/代码');
    await waitFor(() => expect(screen.getByText('代码审查')).toBeTruthy());
    expect(screen.queryByText('写测试')).toBeNull();
    // 命令组不被中文 query 误杀：compact 不含「代码」，整组不渲染即可（断言其不存在）
    expect(screen.queryByText('/compact')).toBeNull();
  });

  it('@中文名 → agent 菜单按中文 agentName 过滤', async () => {
    sessionState.members = [
      makeMember({ instanceId: 'i-1', agentName: '代码助手' }),
      makeMember({ instanceId: 'i-2', agentName: 'writer' }),
    ];
    render(<MentionInput />);
    typeInEditor(editor(), '@代码');
    await waitFor(() => expect(screen.getByText('代码助手')).toBeTruthy());
    expect(screen.queryByText('writer')).toBeNull();
  });

  it('#中文 → 任务菜单按中文关键词调 task:search 过滤', async () => {
    mockApi.task.search.mockImplementation(async (opts: { query: string }) => {
      const all = [
        makeTaskHit({ id: 'T-1', title: '修复登录' }),
        makeTaskHit({ id: 'T-2', title: '写文档' }),
      ];
      const items = all.filter((t) => t.title.includes(opts.query));
      return { items, totalMatched: items.length };
    });
    render(<MentionInput />);
    typeInEditor(editor(), '#登录');
    await waitFor(() => expect(screen.getByText(/修复登录/)).toBeTruthy());
    expect(screen.queryByText(/写文档/)).toBeNull();
  });

  it('语义保持：无空白前导的 / 不触发（路径/分数）、// 转义不触发、正文后 @ 不弹成员菜单', () => {
    render(<MentionInput />);
    typeInEditor(editor(), '看下 src/文件');
    expect(screen.queryByText('命令')).toBeNull();
    typeInEditor(editor(), '//');
    expect(screen.queryByText('命令')).toBeNull();
    typeInEditor(editor(), '邮箱a@b.com不发菜单');
    expect(screen.queryByText('选择要 @ 的 agent')).toBeNull();
  });
});

// === v3.1 主机反馈：句中 /（空白前导）触发命令+技能菜单——与 @/# 对称 ===
// 语义变更：v2.11 整串锚定（仅空 body 以 / 开头）→ 空白前缀锚定
// `(?:^|\s)\/`。噪声守卫：无空白前导的 /（路径 src/文件、24/7、and/or、
// URL）仍不触发；'//' 转义仍不触发（第二个 / 不在字符集）。
describe('MentionInput 句中 / 触发（v3.1：与 @/# 对称）', () => {
  it('句中空格后的 / 触发命令+技能两组菜单（帮我执行 /）', async () => {
    render(<MentionInput />);
    typeInEditor(editor(), '帮我执行 /');
    await waitFor(() => expect(screen.getByText('命令')).toBeTruthy());
    expect(screen.getByText('技能')).toBeTruthy();
  });

  it('句中 /xxx 过滤命令组（query 接管）', async () => {
    render(<MentionInput />);
    typeInEditor(editor(), '帮我执行 /compact');
    await waitFor(() => expect(screen.getByText('/compact')).toBeTruthy());
  });

  it('pill 之后的 / 同样触发（pill 折叠空格作空白前导）', async () => {
    sessionState.members = [makeMember({ instanceId: 'i-1', agentName: 'coder' })];
    render(<MentionInput />);
    typeInEditor(editor(), '@');
    fireEvent.click(await screen.findByText('coder'));
    // pill 就位（ZWSP 末节点），追加 ' /' —— beforeCaret 为 ' @coder折叠空格/'
    typeAtEnd(editor(), ' /');
    await waitFor(() => expect(screen.getByText('命令')).toBeTruthy());
  });

  it('噪声守卫：24/7、and/or、https://x 的 / 不触发', () => {
    render(<MentionInput />);
    typeInEditor(editor(), '24/7 天假');
    expect(screen.queryByText('命令')).toBeNull();
    typeInEditor(editor(), 'and/or 与 https://x/y');
    expect(screen.queryByText('命令')).toBeNull();
  });

  it('句中选择技能 pill：replaceLen 只吞 /局部，正文保留、context 照常下发', async () => {
    render(<MentionInput />);
    typeInEditor(editor(), '帮我执行 /');
    const skillItem = await screen.findByText('代码审查工作流');
    fireEvent.click(skillItem);
    // 菜单关闭 + Enter 发送：body='帮我执行'（skill 不进正文 + /局部被吞），context 透传
    fireEvent.keyDown(editor(), { key: 'Enter' });
    await waitFor(() =>
      expect(sessionState.sendMessage).toHaveBeenCalledWith(
        '帮我执行',
        undefined,
        expect.objectContaining({
          skills: [expect.objectContaining({ slug: 'code-review-workflow' })],
        }),
      ),
    );
  });
});

// === 悬浮输入框形态（2026-12-25）：pills-in-editor + 卡片底行仅图标工具（无回形针 / 无成员）===
describe('MentionInput 悬浮输入框形态', () => {
  it('外层透明 pb-4、输入列 w-[72%] mx-auto、卡片 rounded-xl + shadow；工具按钮在卡片内', () => {
    render(<MentionInput />);
    const card = editor().closest('.rounded-xl') as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.className).toContain('bg-surface-2');
    expect(card.className).toContain('shadow-lg');
    // 编辑面至少容纳 2 行输入（14px / line-height 20px：2 行 40px + pt-2.5 10px = 50px = 3.125rem）
    expect(editor().className).toContain('min-h-[3.125rem]');
    const col = screen.getByTestId('composer-column');
    expect(col.className).toContain('w-[72%]');
    expect(col.className).toContain('mx-auto');
    expect(col.className).toContain('relative');
    expect(col.parentElement?.className).toContain('pb-4');
    // 输入卡片与整宽渐变区域上下各留 16px（pt-4 / pb-4）
    expect(col.parentElement?.className).toContain('pt-4');
    expect(col.parentElement?.className).not.toContain('border-t');
    expect(col.parentElement?.className).not.toContain('bg-surface-1');
    // 底部整宽区域渐变透明（70%→90% 不透明度，上虚下实）；输入列可交互、根不拦截穿透
    expect(col.parentElement?.className).toContain('bg-gradient-to-b');
    expect(col.parentElement?.className).toContain('from-canvas/70');
    expect(col.parentElement?.className).toContain('to-canvas/90');
    expect(col.parentElement?.className).toContain('pointer-events-none');
    expect(col.className).toContain('pointer-events-auto');
    for (const name of ['Agent', '技能', '文件', '会话', '任务']) {
      const btn = screen.getByRole('button', { name });
      expect(card.contains(btn)).toBe(true);
    }
    expect(screen.queryByRole('button', { name: '成员' })).toBeNull();
    expect(screen.queryByLabelText('从电脑导入')).toBeNull();
    expect(screen.getByTestId('import-file-input')).toBeInTheDocument();
  });

  it('选文件后 pill 渲染在编辑器内（pills-in-editor）；工具按钮在悬浮卡片内', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'a.ts', isDirectory: false }],
      truncated: false,
    });
    render(<MentionInput />);
    typeInEditor(editor(), '@a');
    fireEvent.click(await screen.findByText('a.ts'));
    expect(editor().querySelector('[data-kind="file"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: '文件' }).closest('.rounded-xl')).toBeTruthy();
  });

  it('文件菜单「从电脑导入…」点击 → hidden input click，不 bump 菜单触发', async () => {
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    mockApi.file.searchNames.mockResolvedValue({ hits: [], truncated: false, totalMatched: 0 });
    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    expect(await screen.findByText('工作空间暂无文件')).toBeInTheDocument();
    fireEvent.click(screen.getByText('从电脑导入…'));
    expect(clickSpy).toHaveBeenCalledOnce();
    expect(sessionState.bumpMentionTrigger).not.toHaveBeenCalled();
    clickSpy.mockRestore();
  });

  it('readOnly → 五个工具按钮禁用；无回形针、无移除 chip', () => {
    sessionState.activeSessionReadOnly = true;
    render(<MentionInput />);
    for (const name of ['Agent', '技能', '文件', '会话', '任务']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
    expect(screen.queryByLabelText('从电脑导入')).toBeNull();
    expect(screen.queryByLabelText(/移除/)).toBeNull();
  });
});

// === 外部文件导入管线（2026-11-05 预览方案 A/C）：📎 / 文件菜单固定条目 / 拖拽
//     三入口同管线——图片扩展名走 image pill 通道，其余 importFile 复制进
//     imports/ 后插 file pill（id=路径进序列化、label=文件名显示）===
describe('MentionInput 文件导入（importFile 管线）', () => {
  /**
   * 模拟文件选择：jsdom 的 input.files 是只读 getter——fireEvent 的
   * target 普通赋值静默失败（handler 拿到空 FileList），必须 defineProperty。
   */
  function pickFiles(input: HTMLInputElement, files: File[]): void {
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    fireEvent.change(input);
  }

  /**
   * jsdom 的 Blob 无 arrayBuffer（生产为真浏览器 API）——实例级 polyfill：
   * bytes.slice() 取独占 buffer，与真实 arrayBuffer 字节语义一致。
   */
  function makeFile(bytes: Uint8Array<ArrayBuffer>, name: string, type?: string): File {
    const f = new File([bytes], name, type !== undefined ? { type } : undefined);
    if (typeof f.arrayBuffer !== 'function') {
      Object.defineProperty(f, 'arrayBuffer', {
        value: async (): Promise<ArrayBuffer> => bytes.slice().buffer as ArrayBuffer,
        configurable: true,
      });
    }
    return f;
  }

  it('选择非图片文件 → importFile(ws, data, name) → file pill（id=imports 路径、label=文件名）', async () => {
    render(<MentionInput />);
    const input = screen.getByTestId('import-file-input') as HTMLInputElement;
    pickFiles(input, [makeFile(new Uint8Array([1, 2, 3]), '需求文档 v2.docx')]);
    await waitFor(() => {
      expect(mockApi.asset.importFile).toHaveBeenCalledWith(
        'ws-1',
        expect.any(Uint8Array),
        '需求文档 v2.docx',
      );
    });
    await waitFor(() => {
      const pill = editor().querySelector('[data-kind="file"]');
      expect(pill).not.toBeNull();
      expect(pill?.getAttribute('data-id')).toBe('imports/需求文档 v2.docx');
      expect(pill?.getAttribute('data-label')).toBe('需求文档 v2.docx');
    });
  });

  it('图片扩展名分流：走降采样 + saveImage 的 image pill 通道，不经 importFile', async () => {
    render(<MentionInput />);
    const input = screen.getByTestId('import-file-input') as HTMLInputElement;
    const file = new File([new Uint8Array([1])], '截图.png', { type: 'image/png' });
    pickFiles(input, [file]);
    await waitFor(() => {
      expect(mockApi.asset.saveImage).toHaveBeenCalledWith('ws-1', expect.any(Uint8Array), 'png');
    });
    await waitFor(() => {
      expect(editor().querySelector('[data-kind="image"]')).not.toBeNull();
    });
    expect(mockApi.asset.importFile).not.toHaveBeenCalled();
  });

  it('卡片级拖放（落在卡片非编辑面）→ drop 事件被取消，不落浏览器默认导航（will-navigate 对 file: 放行的第一道闸）', () => {
    render(<MentionInput />);
    // 目标是卡片本身（编辑面的父容器）——编辑面自己的 onDropFiles 管线不经手
    const card = editor().closest('.rounded-xl') as HTMLElement;
    const defaultPrevented = captureNativeDrop(card);
    fireEvent.drop(card, {
      dataTransfer: { files: [new File([new Uint8Array([9])], '报表.xlsx', { type: 'application/octet-stream' })] },
    });
    expect(defaultPrevented()).toBe(true);
    // 导入管线零调用——落在卡片上的 drop 不触发导入
    expect(mockApi.asset.importFile).not.toHaveBeenCalled();
  });

  it('非文件 drop 打到编辑面（往编辑面拖文字 / URL 的原生插入）→ 不取消默认行为（任务 13a 修复波 Important 2）', () => {
    render(<MentionInput />);
    // 目标是编辑面本身——RichComposer 对非文件 drop 不 preventDefault，冒泡到卡片的
    // 卡片级 onDrop 也不拦，编辑面的原生插入行为保留
    const editorEl = editor();
    const defaultPrevented = captureNativeDrop(editorEl);
    fireEvent.drop(editorEl, { dataTransfer: { files: [], types: ['text/plain'] } });
    expect(defaultPrevented()).toBe(false);
    expect(mockApi.asset.importFile).not.toHaveBeenCalled();
  });

  it('非文件 drop 打到卡片非编辑面（如 text/uri-list 落在底行 / 内边距）→ 取消默认导航（任务 13a 修复波 Important 2）', () => {
    render(<MentionInput />);
    const card = editor().closest('.rounded-xl') as HTMLElement;
    const defaultPrevented = captureNativeDrop(card);
    // VS Code 拖入本地文件链接的真实形态：files 为空、路径在 text/uri-list——
    // 落在非编辑面上 Chromium 的默认行为是导航，必须拦掉
    fireEvent.drop(card, { dataTransfer: { files: [], types: ['text/uri-list', 'text/plain'] } });
    expect(defaultPrevented()).toBe(true);
    expect(mockApi.asset.importFile).not.toHaveBeenCalled();
  });

  it('拖入悬停 → 容器虚线强调框 + 居中提示（预览 ③ 卡B）；离开/放下复位', async () => {
    render(<MentionInput />);
    const wrap = editor().parentElement as HTMLElement;
    expect(wrap.className).toContain('border-subtle');
    fireEvent.dragEnter(wrap, { dataTransfer: { types: ['Files'] } });
    expect(wrap.className).toContain('border-dashed');
    const hint = screen.getByTestId('drop-hint');
    expect(hint.textContent).toContain('松开鼠标 · 文件将复制到工作空间 imports/');
    // overlay 不挡事件（drop 仍落在编辑器）
    expect(hint.className).toContain('pointer-events-none');
    fireEvent.dragLeave(wrap, { dataTransfer: { types: ['Files'] } });
    await waitFor(() => expect(screen.queryByTestId('drop-hint')).toBeNull());
    expect(wrap.className).toContain('border-subtle');
  });

  it('拖拽非图片文件到编辑器（方案 C）→ 同管线导入并插 file pill', async () => {
    render(<MentionInput />);
    const file = makeFile(new Uint8Array([9]), '报表.xlsx');
    fireEvent.drop(editor(), { dataTransfer: { files: [file] } });
    await waitFor(() => {
      expect(mockApi.asset.importFile).toHaveBeenCalledWith('ws-1', expect.any(Uint8Array), '报表.xlsx');
    });
    await waitFor(() => {
      expect(editor().querySelector('[data-kind="file"][data-id="imports/报表.xlsx"]')).not.toBeNull();
    });
  });

  it('importFile 失败 → 内联错误提示 + 不插 pill，输入不受影响（错误路径）', async () => {
    mockApi.asset.importFile.mockRejectedValueOnce(new Error('磁盘已满'));
    render(<MentionInput />);
    const input = screen.getByTestId('import-file-input') as HTMLInputElement;
    pickFiles(input, [makeFile(new Uint8Array([1]), 'a.pdf')]);
    await waitFor(() => expect(screen.getByText(/导入失败：磁盘已满/)).toBeTruthy());
    expect(editor().querySelector('[data-kind="file"]')).toBeNull();
    expect(visibleText(editor())).toBe('');
  });

  it('超过 64MB → 拦截提示且不调 importFile（守门前置）', async () => {
    render(<MentionInput />);
    const input = screen.getByTestId('import-file-input') as HTMLInputElement;
    const file = new File([new Uint8Array([1])], '大视频.mov');
    Object.defineProperty(file, 'size', { value: 64 * 1024 * 1024 + 1 });
    pickFiles(input, [file]);
    await waitFor(() => expect(screen.getByText(/超过 64MB 上限/)).toBeTruthy());
    expect(mockApi.asset.importFile).not.toHaveBeenCalled();
  });

  it('空文件列表（取消选择）→ 无 IPC 无 pill（空输入路径）', () => {
    render(<MentionInput />);
    const input = screen.getByTestId('import-file-input') as HTMLInputElement;
    pickFiles(input, []);
    expect(mockApi.asset.importFile).not.toHaveBeenCalled();
    expect(mockApi.asset.saveImage).not.toHaveBeenCalled();
  });
});

// === 终审修复回归锁（I1 焦点恢复 / I2 点编辑器=放弃菜单）===
// I1：菜单 button 的 mousedown 在真实浏览器中偷走焦点（选完 pill 焦点落
// body → 键盘输入落空）；v2.11.1 insertMention 有显式 focus 恢复，v3
// selectWithPill 迁移时遗失。jsdom 的 fireEvent.click 不仿真 mousedown
// 焦点转移——手动 focus 菜单按钮仿真「偷焦点后」状态，断言选择后编辑器
// 重新持有焦点（spy + activeElement 双断言）。
// I2：菜单激活时点击编辑器文字区 = 放弃菜单（RichComposer.handleMouseDown
// 文字区分支同步 onEscape，与「点文字区清除选中态」对称）。防御：菜单开着
// 移动光标（点击 / 方向键均无 input 事件，menuType/query 不变）后再点菜单
// 项，insertPill 的 replaceLen 与光标实况失联，会无条件删新光标前字符——
// 正常文字被静默吞掉；菜单在点击编辑器时即关闭，「移动光标后选择」无从发生。
describe('MentionInput 终审修复（I1 焦点恢复 / I2 点编辑器关菜单）', () => {
  it('I1：菜单选择后编辑器获得焦点（selectWithPill 显式恢复——菜单按钮偷焦点后键盘不落空）', () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
    ];
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@');
    // jsdom 的 click 不做焦点转移——手动 focus 菜单按钮，仿真真实浏览器
    // 「菜单 button 的 mousedown 偷走焦点」后的状态
    const menuBtn = screen.getByText('PM-agent').closest('button') as HTMLElement;
    menuBtn.focus();
    expect(document.activeElement).not.toBe(el);
    const focusSpy = vi.spyOn(el, 'focus');
    fireEvent.click(menuBtn);
    expect(hasPill(el, 'agent', 'inst-pm')).toBe(true);
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(el);
  });

  it('I2：菜单激活时点击编辑器文字区 → 菜单关闭（移动光标即放弃，无从吞字）', () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
    ];
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@');
    expect(screen.getByText('选择要 @ 的 agent')).toBeInTheDocument();
    fireEvent.mouseDown(el);
    expect(screen.queryByText('选择要 @ 的 agent')).not.toBeInTheDocument();
  });

  it('I2 反向锁：菜单激活时点击 pill → pill 选中且菜单保持（pill 路径不触发放弃语义）', () => {
    sessionState.members = [
      makeMember({ instanceId: 'inst-pm', agentName: 'PM-agent', lastRunning: true }),
    ];
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@');
    fireEvent.click(screen.getByText('PM-agent'));
    // pill 后继续敲 @ 再开菜单（折叠空格仍可触发）
    typeAtEnd(el, ' @');
    expect(screen.getByText('选择要 @ 的 agent')).toBeInTheDocument();
    const pill = el.querySelector('span[data-kind="agent"]') as HTMLSpanElement;
    fireEvent.mouseDown(pill);
    expect(pill.dataset.selected).toBe('1');
    // 菜单保持——点 pill 是选中操作，不是放弃菜单
    expect(screen.getByText('选择要 @ 的 agent')).toBeInTheDocument();
  });
});

describe('MentionInput 菜单键盘导航（2026-09-26 可用性 P0：↑↓/Enter/Tab/Esc）', () => {
  /** 当前高亮菜单按钮（data-active="1" 是渲染契约） */
  function activeButton(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>('button[data-active="1"]');
  }

  it('↑↓ 循环移动高亮；Enter 选中高亮项落 pill 且不发送消息', () => {
    // given：两名在线成员，@ 菜单开
    sessionState.members = [
      makeMember({ instanceId: 'inst-a', agentName: 'Alpha' }),
      makeMember({ instanceId: 'inst-b', agentName: 'Beta' }),
    ];
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@');
    expect(activeButton()?.textContent).toContain('Alpha');
    // when：ArrowDown → 高亮第二条
    fireEvent.keyDown(el, { key: 'ArrowDown' });
    expect(activeButton()?.textContent).toContain('Beta');
    // when：再 ArrowDown → 两条循环回顶
    fireEvent.keyDown(el, { key: 'ArrowDown' });
    expect(activeButton()?.textContent).toContain('Alpha');
    // when：ArrowUp → 逆向循环到底
    fireEvent.keyDown(el, { key: 'ArrowUp' });
    expect(activeButton()?.textContent).toContain('Beta');
    // then：Enter 选中 Beta——agent pill 就位、菜单关闭、消息不发送
    fireEvent.keyDown(el, { key: 'Enter' });
    expect(hasPill(el, 'agent', 'inst-b')).toBe(true);
    expect(activeButton()).toBeNull();
    expect(sessionState.sendMessage).not.toHaveBeenCalled();
  });

  it('Tab 选中高亮条目（/ 菜单命令组，异步数据源 waitFor 后）', async () => {
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '/');
    await waitFor(() => expect(screen.getByText('/compact')).toBeInTheDocument());
    expect(activeButton()?.textContent).toContain('/compact');
    fireEvent.keyDown(el, { key: 'Tab' });
    expect(hasPill(el, 'command', 'compact')).toBe(true);
    expect(sessionState.sendMessage).not.toHaveBeenCalled();
  });

  it('Esc 关闭菜单（正文保留，后续 Enter 恢复发送语义）', async () => {
    sessionState.members = [makeMember({ instanceId: 'inst-a', agentName: 'Alpha' })];
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@');
    expect(screen.getByText('选择要 @ 的 agent')).toBeInTheDocument();
    fireEvent.keyDown(el, { key: 'Escape' });
    expect(screen.queryByText('选择要 @ 的 agent')).not.toBeInTheDocument();
    expect(visibleText(el)).toBe('@');
    // 菜单关后 Enter = 正常发送
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalledWith('@', undefined, undefined));
  });

  it('@ 零命中（菜单无条目）时 Enter 照常发送——不再静默吞 Enter', async () => {
    sessionState.members = [];
    mockApi.file.searchNames.mockResolvedValue({ hits: [], truncated: false });
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@zzz');
    expect(activeButton()).toBeNull();
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalledWith('@zzz', undefined, undefined));
  });

  it('IME 提交补偿（P0 回归锁）：compositionend 后过滤立即生效，无需再敲一个字符', () => {
    // given：Alpha/Beta 两成员，@ 菜单已开（query 空，双条目可见）
    sessionState.members = [
      makeMember({ instanceId: 'inst-a', agentName: 'Alpha' }),
      makeMember({ instanceId: 'inst-b', agentName: 'Beta' }),
    ];
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@');
    expect(screen.getByText('Beta')).toBeInTheDocument();
    // when：中文 IME 组合输入 Al——组合期 input 被守卫跳过（Beta 仍在 = 检测未跑）
    fireEvent.compositionStart(el);
    el.textContent = '@Al';
    setCaret(el.lastChild!, 3);
    fireEvent.input(el);
    expect(screen.getByText('Beta')).toBeInTheDocument();
    // then：compositionend 提交 → 补发检测 → query='Al' 过滤掉 Beta
    fireEvent.compositionEnd(el);
    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    expect(activeButton()?.textContent).toContain('Alpha');
  });
});

// === 图片输入管线（2026-09-26 多模态 spec §5/§10）===
describe('MentionInput 粘贴/拖入图片管线', () => {
  /** 模拟一次单图粘贴事件（RichComposer onPaste 已拦截上抛，此处从事件起全链路） */
  function pasteImage(el: HTMLElement, name = 'shot.png'): void {
    fireEvent.paste(el, {
      clipboardData: { files: [new File([new Uint8Array([1])], name, { type: 'image/png' })] },
    });
  }

  it('粘贴图片 → downscale → saveImage → image pill；Enter 发送 context.images 透传', async () => {
    render(<MentionInput />);
    const el = editor();
    pasteImage(el);
    await waitFor(() =>
      expect(el.querySelector('span[data-kind="image"][data-id=".momo/assets/abc123def456.png"]')).not.toBeNull(),
    );
    expect(downscaleMock).toHaveBeenCalledTimes(1);
    expect(mockApi.asset.saveImage).toHaveBeenCalledWith('ws-1', expect.any(Uint8Array), 'png');
    // pill 显示文件名（label）+ 图标 svg
    const pill = el.querySelector('span[data-kind="image"]') as HTMLElement;
    expect(pill.dataset.label).toBe('shot.png');
    expect(pill.querySelector('svg')).not.toBeNull();
    typeAtEnd(el, '看下这张');
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(sessionState.sendMessage).toHaveBeenCalledWith('[图片: shot.png] 看下这张', undefined, {
      skills: [],
      files: [],
      images: [{ path: '.momo/assets/abc123def456.png', w: 800, h: 600 }],
    });
  });

  it('拖入图片走同一管线（drop 事件 → image pill）', async () => {
    render(<MentionInput />);
    const el = editor();
    fireEvent.drop(el, {
      dataTransfer: { files: [new File([new Uint8Array([1])], 'drop.png', { type: 'image/png' })] },
    });
    await waitFor(() => expect(el.querySelector('span[data-kind="image"]')).not.toBeNull());
    expect(mockApi.asset.saveImage).toHaveBeenCalledWith('ws-1', expect.any(Uint8Array), 'png');
  });

  it('第 7 张被拒：仅 6 pill + 「最多 6 张图片」提示（拒绝发生在 downscale 之前）', async () => {
    render(<MentionInput />);
    const el = editor();
    for (let i = 0; i < 7; i++) {
      mockApi.asset.saveImage.mockResolvedValueOnce({ path: `.momo/assets/p${i}.png` });
      pasteImage(el, `s${i}.png`);
      await waitFor(() =>
        expect(el.querySelectorAll('span[data-kind="image"]')).toHaveLength(Math.min(i + 1, 6)),
      );
    }
    expect(el.querySelectorAll('span[data-kind="image"]')).toHaveLength(6);
    expect(downscaleMock).toHaveBeenCalledTimes(6);
    expect(mockApi.asset.saveImage).toHaveBeenCalledTimes(6);
    expect(screen.getByText('最多 6 张图片')).toBeInTheDocument();
  });

  it('saveImage 失败 → 不插 pill + 内联错误提示（spec §11：输入不受影响）', async () => {
    mockApi.asset.saveImage.mockRejectedValue(new Error('磁盘空间不足'));
    render(<MentionInput />);
    const el = editor();
    pasteImage(el);
    await waitFor(() => expect(screen.getByText(/磁盘空间不足/)).toBeInTheDocument());
    expect(el.querySelector('span[data-kind="image"]')).toBeNull();
    // 编辑器仍可正常输入
    typeInEditor(el, '正常输入');
    expect(visibleText(el)).toBe('正常输入');
  });

  it('downscale 失败（>20MB）→ 不调 saveImage + 中文错误提示', async () => {
    downscaleMock.mockRejectedValue(new Error('图片超过 20MB 上限，已忽略：huge.png'));
    render(<MentionInput />);
    const el = editor();
    pasteImage(el, 'huge.png');
    await waitFor(() => expect(screen.getByText(/图片超过 20MB/)).toBeInTheDocument());
    expect(mockApi.asset.saveImage).not.toHaveBeenCalled();
    expect(el.querySelector('span[data-kind="image"]')).toBeNull();
  });

  it('多张同批粘贴超限：批次内截断（已有 4 张 + 一次贴 3 张 → 只收 2 张 + 提示）', async () => {
    render(<MentionInput />);
    const el = editor();
    for (let i = 0; i < 4; i++) {
      mockApi.asset.saveImage.mockResolvedValueOnce({ path: `.momo/assets/p${i}.png` });
      pasteImage(el, `s${i}.png`);
      await waitFor(() => expect(el.querySelectorAll('span[data-kind="image"]')).toHaveLength(i + 1));
    }
    const three = ['a.png', 'b.png', 'c.png'].map(
      (n) => new File([new Uint8Array([1])], n, { type: 'image/png' }),
    );
    mockApi.asset.saveImage
      .mockResolvedValueOnce({ path: '.momo/assets/x1.png' })
      .mockResolvedValueOnce({ path: '.momo/assets/x2.png' });
    fireEvent.paste(el, { clipboardData: { files: three } });
    await waitFor(() => expect(el.querySelectorAll('span[data-kind="image"]')).toHaveLength(6));
    expect(mockApi.asset.saveImage).toHaveBeenCalledTimes(6);
    expect(screen.getByText('最多 6 张图片')).toBeInTheDocument();
  });

  it('并发双批次上限（Task 9 fold-in b）：已有 5 张 + 两批 2 张在途 → 第 7 张跨批被拒', async () => {
    render(<MentionInput />);
    const el = editor();
    for (let i = 0; i < 5; i++) {
      mockApi.asset.saveImage.mockResolvedValueOnce({ path: `.momo/assets/p${i}.png` });
      pasteImage(el, `s${i}.png`);
      await waitFor(() => expect(el.querySelectorAll('span[data-kind="image"]')).toHaveLength(i + 1));
    }
    // 两批并发在途：旧实现 room 在批次开始时快照（各算 1）→ 5+1+1=7 超限；
    // 修复后 insertPill 前权威现值复查 → 跨批第 7 张被拒（输家已付出的
    // downscale/saveImage 不回收——pill 不落编辑器即用户可见语义正确）
    const batch = (prefix: string): File[] =>
      [`${prefix}1.png`, `${prefix}2.png`].map(
        (n) => new File([new Uint8Array([1])], n, { type: 'image/png' }),
      );
    mockApi.asset.saveImage.mockResolvedValue({ path: '.momo/assets/x.png' });
    fireEvent.paste(el, { clipboardData: { files: batch('a') } });
    fireEvent.paste(el, { clipboardData: { files: batch('b') } });
    await waitFor(() => expect(screen.getByText('最多 6 张图片')).toBeInTheDocument());
    expect(el.querySelectorAll('span[data-kind="image"]')).toHaveLength(6);
    // 两个批次的首张都完成 downscale/saveImage（6 种子 + 输家 1 次），
    // 但只有先到者落 pill
    expect(downscaleMock).toHaveBeenCalledTimes(7);
    expect(mockApi.asset.saveImage).toHaveBeenCalledTimes(7);
  });
});

describe('MentionInput @ 菜单图片分流（spec §5）', () => {
  it('图片扩展名条目 lucide-image 图标差异；选中插 image pill（2048 哨兵尺寸）+ images 通道', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [
        { path: 'docs/diagram.png', isDirectory: false },
        { path: 'docs/readme.md', isDirectory: false },
      ],
      truncated: false,
    });
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@diagram');
    const imgBtn = (await screen.findByText('docs/diagram.png')).closest('button') as HTMLElement;
    // 图标分流：图片条目 lucide-image，普通文件条目 lucide-file-text
    expect(imgBtn.querySelector('svg.lucide-image')).not.toBeNull();
    const mdBtn = screen.getByText('docs/readme.md').closest('button') as HTMLElement;
    expect(mdBtn.querySelector('svg.lucide-file-text')).not.toBeNull();
    fireEvent.click(imgBtn);
    expect(hasPill(el, 'image', 'docs/diagram.png')).toBe(true);
    // 哨兵尺寸（@ 选择时无 File 可解码——主进程 expand 拿真图，token 估算按上界）
    const pill = el.querySelector('span[data-kind="image"]') as HTMLElement;
    expect(pill.dataset.w).toBe('2048');
    expect(pill.dataset.h).toBe('2048');
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(sessionState.sendMessage).toHaveBeenCalledWith('[图片: docs/diagram.png]', undefined, {
      skills: [],
      files: [],
      images: [{ path: 'docs/diagram.png', w: 2048, h: 2048 }],
    });
  });

  it('非图片扩展名条目照旧进 file 通道（回归锁——分流不误伤普通文件）', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'docs/readme.md', isDirectory: false }],
      truncated: false,
    });
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@readme');
    fireEvent.click(await screen.findByText('docs/readme.md'));
    expect(hasPill(el, 'file', 'docs/readme.md')).toBe(true);
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(sessionState.sendMessage).toHaveBeenCalledWith('@docs/readme.md', undefined, {
      skills: [],
      files: [{ path: 'docs/readme.md' }],
    });
  });

  it('@ 图片选择同样受上限 6 拦截（第 7 个图片条目点击 → 无 pill + 提示）', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'docs/d7.png', isDirectory: false }],
      truncated: false,
    });
    render(<MentionInput />);
    const el = editor();
    // 先经粘贴灌满 6 张
    for (let i = 0; i < 6; i++) {
      mockApi.asset.saveImage.mockResolvedValueOnce({ path: `.momo/assets/p${i}.png` });
      fireEvent.paste(el, {
        clipboardData: {
          files: [new File([new Uint8Array([1])], `s${i}.png`, { type: 'image/png' })],
        },
      });
      await waitFor(() => expect(el.querySelectorAll('span[data-kind="image"]')).toHaveLength(i + 1));
    }
    typeAtEnd(el, ' @d7');
    fireEvent.click(await screen.findByText('docs/d7.png'));
    expect(el.querySelectorAll('span[data-kind="image"]')).toHaveLength(6);
    expect(hasPill(el, 'image', 'docs/d7.png')).toBe(false);
    expect(screen.getByText('最多 6 张图片')).toBeInTheDocument();
    // 菜单已关（放弃语义与选择一致）
    expect(screen.queryByText('引用文件 / 文件夹')).not.toBeInTheDocument();
  });
});

describe('MentionInput 能力提示行（spec §8 场景 1）', () => {
  function pasteOne(el: HTMLElement): void {
    fireEvent.paste(el, {
      clipboardData: {
        files: [new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' })],
      },
    });
  }

  it('全员 vision=false（含缺省）+ image pill → 提示行出现；删 pill → 消失', async () => {
    sessionState.members = [
      makeMember({ instanceId: 'i-1', agentName: 'coder', vision: false }),
      makeMember({ instanceId: 'i-2', agentName: 'writer' }), // 旧载荷缺省 → 按 false 消费
    ];
    render(<MentionInput />);
    const el = editor();
    // 无 image pill 时不显示
    expect(screen.queryByText(/不支持图片/)).toBeNull();
    pasteOne(el);
    await waitFor(() => expect(el.querySelector('span[data-kind="image"]')).not.toBeNull());
    expect(
      screen.getByText('当前 agent 的模型不支持图片，发送时图片将省略'),
    ).toBeInTheDocument();
    // Backspace 两段删除 pill → removePill 补发 onInputText → 提示即时消失
    const pill = el.querySelector('span[data-kind="image"]') as HTMLSpanElement;
    setCaret(pill.nextSibling as Text, 0);
    fireEvent.keyDown(el, { key: 'Backspace' });
    fireEvent.keyDown(el, { key: 'Backspace' });
    await waitFor(() => expect(screen.queryByText(/不支持图片/)).toBeNull());
  });

  it('任一成员 vision=true → 不显示提示', async () => {
    sessionState.members = [
      makeMember({ instanceId: 'i-1', agentName: 'coder', vision: true }),
    ];
    render(<MentionInput />);
    const el = editor();
    pasteOne(el);
    await waitFor(() => expect(el.querySelector('span[data-kind="image"]')).not.toBeNull());
    expect(screen.queryByText(/不支持图片/)).toBeNull();
  });

it('发送后提示随 pill 清空消失', async () => {
    sessionState.members = [makeMember({ instanceId: 'i-1', agentName: 'coder' })];
    render(<MentionInput />);
    const el = editor();
    pasteOne(el);
    await waitFor(() => expect(el.querySelector('span[data-kind="image"]')).not.toBeNull());
    expect(screen.getByText(/不支持图片/)).toBeInTheDocument();
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText(/不支持图片/)).toBeNull());
  });

  // F-5：混合团队提示（spec §8 场景 2）——与场景 1 全员非 vision 分支互斥
  it('混合团队：leader 非 vision + 存在 vision 成员 + image pill → 列出 vision 成员名（场景 1 提示不出现）', async () => {
    sessionState.members = [
      makeMember({ instanceId: 'i-pm', agentName: 'pm-agent', isLeader: true, vision: false }),
      makeMember({ instanceId: 'i-vision', agentName: 'vision-bot', isLeader: false, vision: true }),
    ];
    render(<MentionInput />);
    const el = editor();
    pasteOne(el);
    await waitFor(() => expect(el.querySelector('span[data-kind="image"]')).not.toBeNull());
    // 场景 1 文案「发送时图片将省略」必须缺席（互斥分支）
    expect(screen.queryByText(/发送时图片将省略/)).toBeNull();
    // 混合提示行：含 vision 成员名「vision-bot」+ 团队措辞（精确匹配提示 span 文本）
    expect(
      screen.getByText(/团队成员.+vision-bot.+可识别图片/),
    ).toBeInTheDocument();
  });

  it('全员 vision=true（leader 也 vision）→ 混合提示与场景 1 提示均不出现', async () => {
    sessionState.members = [
      makeMember({ instanceId: 'i-pm', agentName: 'pm-agent', isLeader: true, vision: true }),
      makeMember({ instanceId: 'i-coder', agentName: 'coder', isLeader: false, vision: true }),
    ];
    render(<MentionInput />);
    const el = editor();
    pasteOne(el);
    await waitFor(() => expect(el.querySelector('span[data-kind="image"]')).not.toBeNull());
    // 场景 1 文案缺席
    expect(screen.queryByText(/不支持图片/)).toBeNull();
    expect(screen.queryByText(/发送时图片将省略/)).toBeNull();
    // 混合提示行缺席（无「团队成员」措辞）
    expect(screen.queryByText(/团队成员/)).toBeNull();
  });
});

// 13. 命令执行中（/compact B+C 档反馈）：pending 提示条渲染 + 键控隔离 + 禁发
describe('MentionInput 命令执行中（pending 反馈 + 禁发）', () => {
  it('pending 时渲染进度提示条（正在压缩文案）', () => {
    sessionState.commandPendingBySession = new Map([['sess-1', 'compact']]);
    render(<MentionInput />);
    const hint = screen.getByTestId('command-pending-hint');
    expect(hint).toHaveTextContent('正在压缩会话历史…');
  });

  it('pending 卡片含说明副行与耗时计时器（fake timers 推进后递增）', () => {
    vi.useFakeTimers();
    try {
      sessionState.commandPendingBySession = new Map([['sess-1', 'compact']]);
      render(<MentionInput />);
      const hint = screen.getByTestId('command-pending-hint');
      // 副行：耗时预期 + 发送暂停说明（用户曾反馈 pending 不易察觉——明细度回归锁）
      expect(hint).toHaveTextContent('通常需要数秒到几十秒');
      expect(hint).toHaveTextContent('期间发送已暂停');
      expect(hint).toHaveTextContent('已进行 0s');
      act(() => {
        vi.advanceTimersByTime(2300);
      });
      expect(hint).toHaveTextContent('已进行 2s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('其他会话 pending 不影响当前会话（按会话键控隔离）', () => {
    sessionState.commandPendingBySession = new Map([['sess-other', 'compact']]);
    render(<MentionInput />);
    expect(screen.queryByTestId('command-pending-hint')).toBeNull();
  });

  it('pending 时 Enter 不触发 sendMessage（禁发——防压缩中并发开新回合）', () => {
    sessionState.commandPendingBySession = new Map([['sess-1', 'compact']]);
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '压缩中补充一句');
    fireEvent.keyDown(el, { key: 'Enter' });
    expect(sessionState.sendMessage).not.toHaveBeenCalled();
  });

  it('pending 结束（Map 清空）后 Enter 恢复发送', async () => {
    const { rerender } = render(<MentionInput />);
    sessionState.commandPendingBySession = new Map([['sess-1', 'compact']]);
    rerender(<MentionInput />);
    const el = editor();
    typeInEditor(el, 'hello');
    fireEvent.keyDown(el, { key: 'Enter' });
    expect(sessionState.sendMessage).not.toHaveBeenCalled();
    // 压缩完成：pending 清除 → 重渲染后 Enter 恢复发送
    sessionState.commandPendingBySession = new Map();
    rerender(<MentionInput />);
    typeInEditor(el, 'hello');
    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
  });
});

describe('MentionInput / 菜单技能组 — 停用插件行过滤（矩阵 C4）', () => {
  it('pluginDisabled skill 不进 / 菜单；list 调用带 workspaceId', async () => {
    mockApi.resource.list.mockClear();
    mockApi.resource.list.mockResolvedValue([
      makeSkillResource({ slug: 'code-review-workflow', name: '代码审查工作流' }),
      makeSkillResource({ slug: 'cg-usage', name: 'cg-usage', source: 'plugin', pluginDisabled: true } as Partial<ResourceItem> & { slug: string }),
    ]);
    render(<MentionInput />);
    typeInEditor(editor(), '/');
    // 可用技能在（异步拉取——waitFor）；停用插件的 skill 不进菜单
    await waitFor(() => expect(screen.getByText('代码审查工作流')).toBeTruthy());
    expect(screen.queryByText('cg-usage')).toBeNull();
    // ws 上下文透传（ws-1 = mock store 默认）
    expect(mockApi.resource.list).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'skill', workspaceId: 'ws-1' }),
    );
  });
});

// === 技能清单打开时后台重拉（终审修复波，2026-12-23——I4 / 验收缺陷 D1 / R38 / R43）===
// 此前清单只在挂载或切工作空间时拉一次（main 既有）：会话里经 install_skill 装好并挂载的新技能，
// 同一个会话里 / 不到，切视图回来才有。按研发红线 ③「选择类界面打开时无条件后台刷新、先渲染缓存、
// 结果到了再对齐」：菜单打开（menuType === 'command'——/ 菜单与「技能」按钮限定菜单共用这个类型，
// SCOPE_MENU_TYPE.skill）时后台重拉一次；取数带序号闸，旧响应不覆写新响应。
describe('MentionInput / 菜单技能组 — 打开时后台重拉（终审 I4 / 验收缺陷 D1）', () => {
  /** 等挂载那一次拉取落定（清单进状态），再开始用例的动作 */
  async function settleMountFetch(): Promise<void> {
    await waitFor(() => expect(mockApi.resource.list).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
  }

  it('复现 D1：挂载时清单是 [甲]，打开 / 菜单时后台重拉、拿到 [甲, 乙] → 菜单里出现乙', async () => {
    mockApi.resource.list.mockReset();
    mockApi.resource.list.mockResolvedValueOnce([makeSkillResource({ slug: 'jia', name: '技能甲' })]);
    mockApi.resource.list.mockResolvedValueOnce([
      makeSkillResource({ slug: 'jia', name: '技能甲' }),
      makeSkillResource({ slug: 'yi', name: '技能乙', source: 'custom' }),
    ]);
    render(<MentionInput />);
    await settleMountFetch();
    typeInEditor(editor(), '/');
    // 打开菜单 → 再拉一次（带当前 ws），结果到了菜单对齐——同一个会话里刚装好并挂载的技能乙出现
    expect(await screen.findByText('技能乙')).toBeInTheDocument();
    expect(screen.getByText('技能甲')).toBeInTheDocument();
    expect(mockApi.resource.list).toHaveBeenCalledTimes(2);
    expect(mockApi.resource.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'skill', workspaceId: 'ws-1' }),
    );
  });

  it('菜单开着继续键入不重复调用（menuType 同值不重触发）；关掉再开才再拉', async () => {
    mockApi.resource.list.mockClear();
    render(<MentionInput />);
    await settleMountFetch();
    const el = editor();
    typeInEditor(el, '/');
    await screen.findByText('命令');
    await waitFor(() => expect(mockApi.resource.list).toHaveBeenCalledTimes(2));
    typeInEditor(el, '/com');
    typeInEditor(el, '/comp');
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('/compact')).toBeInTheDocument();
    expect(mockApi.resource.list).toHaveBeenCalledTimes(2);
    // Esc 关菜单，再输入 / 打开 → 又拉一次
    fireEvent.keyDown(el, { key: 'Escape' });
    expect(screen.queryByText('命令')).not.toBeInTheDocument();
    typeInEditor(el, '/');
    await screen.findByText('命令');
    await waitFor(() => expect(mockApi.resource.list).toHaveBeenCalledTimes(3));
  });

  it('第一次的响应晚于第二次回来时不覆写（序号闸）：挂载那次迟迟不回，打开菜单那次先到', async () => {
    let resolveFirst: (items: ResourceItem[]) => void = () => {};
    mockApi.resource.list.mockReset();
    mockApi.resource.list.mockImplementationOnce(
      () =>
        new Promise<ResourceItem[]>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    mockApi.resource.list.mockResolvedValueOnce([makeSkillResource({ slug: 'fresh', name: '新清单里的技能' })]);
    render(<MentionInput />);
    typeInEditor(editor(), '/');
    expect(await screen.findByText('新清单里的技能')).toBeInTheDocument();
    // 挂载那一次（第一次）的响应这时才回来，带的是旧清单——不许覆写第二次的结果
    await act(async () => {
      resolveFirst([makeSkillResource({ slug: 'stale', name: '旧清单里的技能' })]);
    });
    expect(screen.getByText('新清单里的技能')).toBeInTheDocument();
    expect(screen.queryByText('旧清单里的技能')).not.toBeInTheDocument();
  });

  it('重拉结果照旧过滤：未安装的与已停用插件的技能不进菜单', async () => {
    mockApi.resource.list.mockReset();
    mockApi.resource.list.mockResolvedValueOnce([makeSkillResource({ slug: 'jia', name: '技能甲' })]);
    mockApi.resource.list.mockResolvedValueOnce([
      makeSkillResource({ slug: 'jia', name: '技能甲' }),
      makeSkillResource({ slug: 'off', name: '停用插件的技能', source: 'plugin', pluginDisabled: true } as Partial<ResourceItem> & { slug: string }),
      makeSkillResource({ slug: 'nope', name: '没安装的技能', installed: false }),
    ]);
    render(<MentionInput />);
    await settleMountFetch();
    typeInEditor(editor(), '/');
    await waitFor(() => expect(mockApi.resource.list).toHaveBeenCalledTimes(2));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('技能甲')).toBeInTheDocument();
    expect(screen.queryByText('停用插件的技能')).not.toBeInTheDocument();
    expect(screen.queryByText('没安装的技能')).not.toBeInTheDocument();
  });
});

// === 文件夹选中与目录钻入（spec 2026-12-13 §4.5.1 + R1/R4 + Task 9 预览定值）===
// 契约：
//   - 点击目录行主体 / Enter / Tab → 直接选中并插入 folder pill，菜单关闭
//   - 点击行尾「进入 →」按钮（e.stopPropagation）或高亮目录行且光标在末按 ArrowRight → 钻入目录
//   - 按钮限定「文件」模式钻入 → 维护 drilledDir 并向 searchNames 传 { dirPrefix, limit: 100, channel: 'mention' }
//     支持继续输入空格多词；退格删掉 `/` 自动清空 drilledDir 回归全局搜索
//   - 手动 `@` 钻入无空白目录 → `@dir/` 保持打开；钻入含空白目录 → 删除 `@query` 并平滑切入
//     mentionScope='file' + drilledDir，不关菜单
describe('MentionInput 文件夹选中与目录钻入（R1 / R4 / 预览定值）', () => {
  function mockDirThenChild(): void {
    mockApi.file.searchNames.mockImplementation(
      (_ws: string, q: string, opts?: { dirPrefix?: string }) => {
        if (q === 'src/' || opts?.dirPrefix === 'src') {
          return Promise.resolve({
            hits: [{ path: 'src/a.ts', isDirectory: false }],
            truncated: false,
            totalMatched: 1,
          });
        }
        return Promise.resolve({
          hits: [
            { path: 'src', isDirectory: true },
            { path: 'src/a.ts', isDirectory: false },
          ],
          truncated: false,
          totalMatched: 2,
        });
      },
    );
  }

  it('点击目录行主体 → 插入 folder pill、关闭菜单；Enter 发送携带 context.folders', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'backend/erp-order', isDirectory: true }],
      truncated: false,
      totalMatched: 1,
    });
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@erp');
    fireEvent.click(await screen.findByText('backend/erp-order'));

    expect(hasPill(el, 'folder', 'backend/erp-order')).toBe(true);
    expect(screen.queryByText('引用文件 / 文件夹')).toBeNull();

    fireEvent.keyDown(el, { key: 'Enter' });
    await waitFor(() => expect(sessionState.sendMessage).toHaveBeenCalled());
    expect(sessionState.sendMessage).toHaveBeenCalledWith(
      '@backend/erp-order/',
      undefined,
      {
        skills: [],
        files: [],
        folders: [{ path: 'backend/erp-order' }],
      },
    );
  });

  it('高亮目录行按 Enter / Tab → 插入 folder pill 并关闭菜单', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'backend/erp-order', isDirectory: true }],
      truncated: false,
      totalMatched: 1,
    });
    render(<MentionInput />);
    const el = editor();

    // Enter
    typeInEditor(el, '@erp');
    await screen.findByText('backend/erp-order');
    fireEvent.keyDown(el, { key: 'Enter' });
    expect(hasPill(el, 'folder', 'backend/erp-order')).toBe(true);
    expect(screen.queryByText('引用文件 / 文件夹')).toBeNull();
    expect(sessionState.sendMessage).not.toHaveBeenCalled();

    // Tab
    typeInEditor(el, '@erp');
    await screen.findByText('backend/erp-order');
    fireEvent.keyDown(el, { key: 'Tab' });
    expect(hasPill(el, 'folder', 'backend/erp-order')).toBe(true);
    expect(screen.queryByText('引用文件 / 文件夹')).toBeNull();
  });

  it('手动 @：点击行尾「进入 →」（stopPropagation）→ 不插 pill，改写 @dir/、重搜、菜单保持打开', async () => {
    mockDirThenChild();
    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '@src');
    const enterBtn = await screen.findByRole('button', { name: '进入目录 src' });
    expect(enterBtn).toHaveAttribute('title', '展开目录内容');
    expect(enterBtn.textContent).toBe('进入 →');

    fireEvent.click(enterBtn);
    expect(hasPill(el, 'folder', 'src')).toBe(false);
    await waitFor(() => expect(visibleText(el)).toBe('@src/'));
    await waitFor(() =>
      expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-1', 'src/', {
        limit: 8,
        channel: 'mention',
      }),
    );
    await waitFor(() => expect(screen.getByText('src/a.ts')).toBeInTheDocument());

    // 继续点文件 → 正常插 file pill
    fireEvent.click(screen.getByText('src/a.ts'));
    expect(hasPill(el, 'file', 'src/a.ts')).toBe(true);
  });

  it('手动 @：高亮目录行且光标在末按 ArrowRight → 钻入目录；句中光标按 ArrowRight 不拦截', async () => {
    mockDirThenChild();
    render(<MentionInput />);
    const el = editor();

    // 句中光标：'@src 后文'，光标在 '@src' 后（offset 4，非末尾）
    el.textContent = '@src 后文';
    setCaret(el.firstChild as Text, 4);
    fireEvent.input(el);
    await screen.findByRole('button', { name: '进入目录 src' });
    fireEvent.keyDown(el, { key: 'ArrowRight' });
    // 不钻入、不改写文本
    expect(visibleText(el)).toBe('@src 后文');

    // 光标在末尾：'@src' → ArrowRight 钻入为 '@src/'
    typeInEditor(el, '@src');
    await screen.findByRole('button', { name: '进入目录 src' });
    fireEvent.keyDown(el, { key: 'ArrowRight' });
    await waitFor(() => expect(visibleText(el)).toBe('@src/'));
    expect(hasPill(el, 'folder', 'src')).toBe(false);
  });

  it('按钮「文件」模式：点「进入 →」钻入 backend/erp-order → 组头变「backend/erp-order 内」；续输「采购 审批」透传 dirPrefix；退格删 `/` 清空 dirPrefix（R4）', async () => {
    mockApi.file.searchNames.mockImplementation(
      (_ws: string, q: string, opts?: { dirPrefix?: string }) => {
        if (opts?.dirPrefix === 'backend/erp-order') {
          if (q === '采购 审批') {
            return Promise.resolve({
              hits: [
                { path: 'backend/erp-order/docs/采购审批流程说明.md', isDirectory: false },
              ],
              truncated: false,
              totalMatched: 1,
            });
          }
          return Promise.resolve({
            hits: [
              { path: 'backend/erp-order/OrderService.java', isDirectory: false },
            ],
            truncated: false,
            totalMatched: 1,
          });
        }
        return Promise.resolve({
          hits: [{ path: 'backend/erp-order', isDirectory: true }],
          truncated: false,
          totalMatched: 1,
        });
      },
    );

    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);

    const input = (await screen.findByTestId('scope-search')) as HTMLInputElement;
    const enterBtn = await screen.findByRole('button', { name: '进入目录 backend/erp-order' });
    fireEvent.click(enterBtn);

    expect(hasPill(editor(), 'folder', 'backend/erp-order')).toBe(false);
    expect(input.value).toBe('backend/erp-order/');
    expect(screen.getByText('backend/erp-order 内')).toBeInTheDocument();
    await waitFor(() =>
      expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-1', '', {
        dirPrefix: 'backend/erp-order',
        limit: 100,
        channel: 'mention',
      }),
    );

    // 钻入后继续输入空格多词「采购 审批」
    fireEvent.change(input, { target: { value: 'backend/erp-order/采购 审批' } });
    await waitFor(() =>
      expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-1', '采购 审批', {
        dirPrefix: 'backend/erp-order',
        limit: 100,
        channel: 'mention',
      }),
    );
    expect(await screen.findByText('backend/erp-order/docs/采购审批流程说明.md')).toBeInTheDocument();

    // 退格删掉 `/` → 清空 drilledDir，回到全局搜索（不再带 dirPrefix，组头恢复）
    mockApi.file.searchNames.mockClear();
    fireEvent.change(input, { target: { value: 'backend/erp-order' } });
    expect(screen.getByText('引用文件 / 文件夹')).toBeInTheDocument();
    expect(screen.queryByText('backend/erp-order 内')).toBeNull();
    await waitFor(() =>
      expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-1', 'backend/erp-order', {
        limit: 100,
        channel: 'mention',
      }),
    );
  });

  it('按钮「文件」模式：scope-search 光标在末按 ArrowRight 钻入，光标在中段不钻入', async () => {
    mockDirThenChild();
    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);

    const input = (await screen.findByTestId('scope-search')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'sr' } });
    await screen.findByRole('button', { name: '进入目录 src' });

    // 光标在中段（index 1 != length 2）→ 不钻入
    input.setSelectionRange(1, 1);
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(input.value).toBe('sr');

    // 光标在末尾但带修饰键（Meta/Ctrl/Alt/Shift）→ 不钻入
    input.setSelectionRange(2, 2);
    for (const mods of [
      { metaKey: true },
      { ctrlKey: true },
      { altKey: true },
      { shiftKey: true },
    ]) {
      fireEvent.keyDown(input, { key: 'ArrowRight', ...mods });
      expect(input.value).toBe('sr');
    }

    // 光标在末尾且无修饰键（index 2 === length 2）→ 钻入 src/
    input.setSelectionRange(2, 2);
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(input.value).toBe('src/');
    expect(screen.getByText('src 内')).toBeInTheDocument();
  });

  it('手动 @ 钻入含 # 目录「docs/c#」→ 清除 @query 并平滑切入 file 限定浏览器，不触发 # 任务菜单', async () => {
    mockApi.file.searchNames.mockImplementation(
      (_ws: string, _q: string, opts?: { dirPrefix?: string }) => {
        if (opts?.dirPrefix === 'docs/c#') {
          return Promise.resolve({
            hits: [{ path: 'docs/c#/guide.md', isDirectory: false }],
            truncated: false,
            totalMatched: 1,
          });
        }
        return Promise.resolve({
          hits: [{ path: 'docs/c#', isDirectory: true }],
          truncated: false,
          totalMatched: 1,
        });
      },
    );

    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '请看 @docs');
    const enterBtn = await screen.findByRole('button', { name: '进入目录 docs/c#' });
    fireEvent.click(enterBtn);

    expect(visibleText(el)).toBe('请看 ');
    expect(hasPill(el, 'folder', 'docs/c#')).toBe(false);
    expect(sessionState.openMentionScope).toHaveBeenCalledWith('file');
    expect(sessionState.mentionScope).toBe('file');
    const input = (await screen.findByTestId('scope-search')) as HTMLInputElement;
    expect(input.value).toBe('docs/c#/');
    expect(screen.getByText('docs/c# 内')).toBeInTheDocument();
    await waitFor(() =>
      expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-1', '', {
        dirPrefix: 'docs/c#',
        limit: 100,
        channel: 'mention',
      }),
    );

    fireEvent.click(await screen.findByText('docs/c#/guide.md'));
    expect(hasPill(el, 'file', 'docs/c#/guide.md')).toBe(true);
    expect(visibleText(el)).toContain('请看');
  });

  it('按钮「文件」模式钻入空目录：显示「该目录下暂无文件 / 退格可返回全部文件」而非工作空间空态', async () => {
    mockApi.file.searchNames.mockImplementation(
      (_ws: string, _q: string, opts?: { dirPrefix?: string }) => {
        if (opts?.dirPrefix === 'empty-dir') {
          return Promise.resolve({
            hits: [],
            truncated: false,
            totalMatched: 0,
            indexing: false,
          });
        }
        return Promise.resolve({
          hits: [{ path: 'empty-dir', isDirectory: true }],
          truncated: false,
          totalMatched: 1,
          indexing: false,
        });
      },
    );

    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);

    const enterBtn = await screen.findByRole('button', { name: '进入目录 empty-dir' });
    fireEvent.click(enterBtn);

    expect(await screen.findByText('该目录下暂无文件')).toBeInTheDocument();
    expect(screen.getByText('退格可返回全部文件')).toBeInTheDocument();
    expect(screen.queryByText('工作空间暂无文件')).toBeNull();
  });

  it('手动 @ 钻入含空格目录「需求文档/ERP 二期」→ 清除 @query 并平滑切入 file 限定浏览器，不关菜单（R1）', async () => {
    mockApi.file.searchNames.mockImplementation(
      (_ws: string, q: string, opts?: { dirPrefix?: string }) => {
        if (opts?.dirPrefix === '需求文档/ERP 二期') {
          return Promise.resolve({
            hits: [{ path: '需求文档/ERP 二期/采购单审批接口.md', isDirectory: false }],
            truncated: false,
            totalMatched: 1,
          });
        }
        return Promise.resolve({
          hits: [{ path: '需求文档/ERP 二期', isDirectory: true }],
          truncated: false,
          totalMatched: 1,
        });
      },
    );

    render(<MentionInput />);
    const el = editor();
    typeInEditor(el, '请看 @需求');
    const enterBtn = await screen.findByRole('button', { name: '进入目录 需求文档/ERP 二期' });
    fireEvent.click(enterBtn);

    // 1. 编辑器内 '@需求' 被清除，保留前文 '请看 '，不插 folder pill
    expect(visibleText(el)).toBe('请看 ');
    expect(hasPill(el, 'folder', '需求文档/ERP 二期')).toBe(false);
    // 2. 平滑切入 mentionScope='file' + drilledDir='需求文档/ERP 二期' + scopeQuery='需求文档/ERP 二期/'
    expect(sessionState.openMentionScope).toHaveBeenCalledWith('file');
    expect(sessionState.mentionScope).toBe('file');
    const input = (await screen.findByTestId('scope-search')) as HTMLInputElement;
    expect(input.value).toBe('需求文档/ERP 二期/');
    expect(screen.getByText('需求文档/ERP 二期 内')).toBeInTheDocument();
    await waitFor(() =>
      expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-1', '', {
        dirPrefix: '需求文档/ERP 二期',
        limit: 100,
        channel: 'mention',
      }),
    );

    // 3. 在钻入后的结果中点击子文件 → 正常插入 file pill 且不丢失前文
    fireEvent.click(await screen.findByText('需求文档/ERP 二期/采购单审批接口.md'));
    expect(hasPill(el, 'file', '需求文档/ERP 二期/采购单审批接口.md')).toBe(true);
    expect(visibleText(el)).toContain('请看');
  });

  it('目录行视觉与 DOM 契约（preview-values.md）：无嵌套 button、Folder text-icon-folder、进入按钮激活变色', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [
        { path: 'backend/erp-order', isDirectory: true },
        { path: 'frontend', isDirectory: true },
      ],
      truncated: false,
      totalMatched: 2,
    });
    render(<MentionInput />);
    typeInEditor(editor(), '@');

    const firstLabel = await screen.findByText('backend/erp-order');
    const firstMainBtn = firstLabel.closest('button') as HTMLButtonElement;
    const firstEnterBtn = screen.getByRole('button', { name: '进入目录 backend/erp-order' });
    const firstRow = firstMainBtn.parentElement as HTMLElement;

    // 绝不嵌套 button inside button
    expect(firstMainBtn.contains(firstEnterBtn)).toBe(false);
    expect(firstEnterBtn.closest('button')).toBe(firstEnterBtn);
    expect(firstRow.tagName).toBe('DIV');
    expect(firstRow.dataset.active).toBe('1');
    expect(firstRow.className).toContain('bg-surface-active');
    expect(firstRow.className).toContain('hover:bg-surface-3');

    // Folder 图标带 text-icon-folder 与 shrink-0
    const icon = firstMainBtn.querySelector('svg.lucide-folder');
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute('class')).toContain('text-icon-folder');
    expect(icon?.getAttribute('class')).toContain('shrink-0');

    // 路径文字类
    expect(firstLabel.className).toContain('text-icon-folder');
    expect(firstLabel.className).toContain('font-medium');
    expect(firstLabel.className).toContain('truncate');

    // 激活行「进入 →」按钮为 accent 色，非激活行为 text-tertiary
    expect(firstEnterBtn.className).toContain('text-accent-600');
    expect(firstEnterBtn.className).toContain('dark:text-accent-300');
    const secondEnterBtn = screen.getByRole('button', { name: '进入目录 frontend' });
    expect(secondEnterBtn.className).toContain('text-tertiary');
    expect(secondEnterBtn.className).not.toContain('text-accent-600');
  });
});

// === 文件索引态与 file:indexReady 跨空间守卫（Review Focus #3）===
describe('MentionInput 文件索引态与跨空间守卫（Review Focus #3）', () => {
  it('indexing=true 展示「正在建立文件索引…」，忽略异空间 indexReady，同空间 indexReady 自动重查并收敛', async () => {
    let indexReadyCb: ((e: { workspaceId: string }) => void) | null = null;
    const unsub = vi.fn(() => {
      indexReadyCb = null;
    });
    mockApi.file.onIndexReady.mockImplementation((cb: (e: { workspaceId: string }) => void) => {
      indexReadyCb = cb;
      return unsub;
    });
    mockApi.file.searchNames
      .mockResolvedValueOnce({
        hits: [{ path: 'backend', isDirectory: true }],
        truncated: false,
        totalMatched: 1,
        indexing: true,
      })
      .mockResolvedValueOnce({
        hits: [
          { path: 'backend', isDirectory: true },
          { path: 'backend/erp-order/OrderService.java', isDirectory: false },
        ],
        truncated: false,
        totalMatched: 2,
        indexing: false,
      });

    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);

    const hint = await screen.findByText('正在建立文件索引…');
    expect(hint).toBeInTheDocument();
    expect(hint.parentElement?.querySelector('svg.animate-spin')).not.toBeNull();
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(1);
    expect(indexReadyCb).not.toBeNull();

    // 收到其他 workspace 的 file:indexReady → 忽略不重查
    act(() => {
      indexReadyCb?.({ workspaceId: 'ws-other' });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(1);
    expect(screen.getByText('正在建立文件索引…')).toBeInTheDocument();

    // 收到同 workspaceId 的 file:indexReady → 自动重查一次并更新列表
    act(() => {
      indexReadyCb?.({ workspaceId: 'ws-1' });
    });
    await waitFor(() => expect(mockApi.file.searchNames).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('backend/erp-order/OrderService.java')).toBeInTheDocument();
    expect(screen.queryByText('正在建立文件索引…')).toBeNull();

    // 索引已收敛（inFlight=false && indexing=false）：再次收到 indexReady 不得重复触发重查
    act(() => {
      indexReadyCb?.({ workspaceId: 'ws-1' });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(2);

    // 关闭菜单时清理急切订阅
    const scopeInput = screen.getByTestId('scope-search');
    fireEvent.keyDown(scopeInput, { key: 'Escape' });
    await waitFor(() => expect(unsub).toHaveBeenCalled());
  });

  it('冷启动竞态回归锁：searchNames 仍在落定（React 尚未 commit indexing=true）时收到 file:indexReady 仍自动补刷', async () => {
    let indexReadyCb: ((e: { workspaceId: string }) => void) | null = null;
    mockApi.file.onIndexReady.mockImplementation((cb: (e: { workspaceId: string }) => void) => {
      indexReadyCb = cb;
      return () => {
        indexReadyCb = null;
      };
    });

    let resolveFirst!: (res: {
      hits: Array<{ path: string; isDirectory: boolean }>;
      truncated: boolean;
      totalMatched: number;
      indexing: boolean;
    }) => void;
    mockApi.file.searchNames
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        hits: [{ path: 'backend/erp-order/OrderService.java', isDirectory: false }],
        truncated: false,
        totalMatched: 1,
        indexing: false,
      });

    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);

    await waitFor(() => expect(mockApi.file.searchNames).toHaveBeenCalledTimes(1));
    // 文件组开启即急切订阅，尚未等到第一次响应 commit indexing=true
    expect(indexReadyCb).not.toBeNull();

    // 在首个 indexing=true 响应微任务刚落定、React 尚未 commit 前（以及在途态）触发 file:indexReady
    await act(async () => {
      resolveFirst({
        hits: [],
        truncated: false,
        totalMatched: 0,
        indexing: true,
      });
      await Promise.resolve();
      indexReadyCb?.({ workspaceId: 'ws-1' });
    });

    await waitFor(() => expect(mockApi.file.searchNames).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('backend/erp-order/OrderService.java')).toBeInTheDocument();
    expect(screen.queryByText('正在建立文件索引…')).toBeNull();
  });

  it('冷启动在途竞态：首个 searchNames 尚未 resolve 时收到 file:indexReady 立即重查并丢弃迟到的旧响应', async () => {
    let indexReadyCb: ((e: { workspaceId: string }) => void) | null = null;
    mockApi.file.onIndexReady.mockImplementation((cb: (e: { workspaceId: string }) => void) => {
      indexReadyCb = cb;
      return () => {
        indexReadyCb = null;
      };
    });

    let resolveFirst!: (res: {
      hits: Array<{ path: string; isDirectory: boolean }>;
      truncated: boolean;
      totalMatched: number;
      indexing: boolean;
    }) => void;
    mockApi.file.searchNames
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        hits: [{ path: 'backend/erp-order/ReadyFile.java', isDirectory: false }],
        truncated: false,
        totalMatched: 1,
        indexing: false,
      });

    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);

    await waitFor(() => expect(mockApi.file.searchNames).toHaveBeenCalledTimes(1));
    expect(indexReadyCb).not.toBeNull();

    // 首个 Promise 仍处于 pending，尚未 resolve → inFlightRef 命中立即补刷
    act(() => {
      indexReadyCb?.({ workspaceId: 'ws-1' });
    });
    await waitFor(() => expect(mockApi.file.searchNames).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('backend/erp-order/ReadyFile.java')).toBeInTheDocument();

    // 迟到的旧响应 resolve（indexing=true）→ 必须被 seq 丢弃，不覆写新结果也不回退为索引中
    await act(async () => {
      resolveFirst({
        hits: [],
        truncated: false,
        totalMatched: 0,
        indexing: true,
      });
      await Promise.resolve();
    });
    expect(screen.getByText('backend/erp-order/ReadyFile.java')).toBeInTheDocument();
    expect(screen.queryByText('正在建立文件索引…')).toBeNull();
  });

  it('文件限定：indexing=true 且 hits 为空时仅显示「正在建立文件索引…」（无 border-t），不误报「工作空间暂无文件」', async () => {
    mockApi.file.searchNames.mockResolvedValue({
      hits: [],
      truncated: false,
      totalMatched: 0,
      indexing: true,
    });
    sessionState.mentionTrigger = { kind: 'file', tick: 1 };
    sessionState.mentionScope = 'file';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);

    const hint = await screen.findByText('正在建立文件索引…');
    expect(hint.parentElement?.className).not.toContain('border-t');
    expect(screen.queryByText('工作空间暂无文件')).toBeNull();
  });
});

// === 任务直查库（task:search 加载态、截断提示、竞态守卫与错误路径）===
describe('MentionInput 任务直查（ipc.task.search 加载态 / 截断提示 / 竞态守卫）', () => {
  it('「任务」按钮请求在途展示「正在搜索任务…」（无 border-t）不误报空态；命中超出 limit 展示「还有 N 条匹配」', async () => {
    let resolveSearch!: (res: TaskSearchResponse) => void;
    mockApi.task.search.mockImplementation(
      () =>
        new Promise<TaskSearchResponse>((resolve) => {
          resolveSearch = resolve;
        }),
    );

    sessionState.mentionTrigger = { kind: 'task', tick: 1 };
    sessionState.mentionScope = 'task';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);

    // 在途期间：显示「正在搜索任务…」（首行省略 border-t），不误报「暂无可引用的任务」
    const loadingText = await screen.findByText('正在搜索任务…');
    expect(loadingText).toBeInTheDocument();
    expect(loadingText.parentElement?.querySelector('svg.animate-spin')).not.toBeNull();
    expect(loadingText.parentElement?.className).not.toContain('border-t');
    expect(screen.queryByText('暂无可引用的任务')).toBeNull();

    // 响应返回：2 条展示 + totalMatched=15 → 展示「还有 13 条匹配，继续输入可缩小范围」
    await act(async () => {
      resolveSearch({
        items: [
          makeTaskHit({ id: 'T-0012', title: '采购订单列表页开发' }),
          makeTaskHit({ id: 'T-0058', title: '订单导入工具开发' }),
        ],
        totalMatched: 15,
      });
    });

    expect(screen.queryByText('正在搜索任务…')).toBeNull();
    expect(screen.getByText('#T-0012 · 采购订单列表页开发')).toBeInTheDocument();
    const moreHint = screen.getByText('还有 13 条匹配，继续输入可缩小范围');
    expect(moreHint).toBeInTheDocument();
    expect(moreHint.className).toBe('px-3 py-1 text-xs text-tertiary border-t border-subtle');
  });

  it('taskSearchSeqRef 竞态守卫：早发晚到的旧响应不覆盖新查询结果；错误路径静默不崩', async () => {
    let resolveFirst!: (res: TaskSearchResponse) => void;
    let resolveSecond!: (res: TaskSearchResponse) => void;
    mockApi.task.search
      .mockImplementationOnce(
        () =>
          new Promise<TaskSearchResponse>((r) => {
            resolveFirst = r;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<TaskSearchResponse>((r) => {
            resolveSecond = r;
          }),
      );

    sessionState.mentionTrigger = { kind: 'task', tick: 1 };
    sessionState.mentionScope = 'task';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);

    const input = (await screen.findByTestId('scope-search')) as HTMLInputElement;
    // 第一次空查询已发出（挂起），此时用户输入「订单」
    fireEvent.change(input, { target: { value: '订单' } });
    await waitFor(() => expect(mockApi.task.search).toHaveBeenCalledTimes(2));

    // 第二次查询先返回
    await act(async () => {
      resolveSecond({
        items: [makeTaskHit({ id: 'T-200', title: '新查询命中' })],
        totalMatched: 1,
      });
    });
    expect(screen.getByText('#T-200 · 新查询命中')).toBeInTheDocument();

    // 第一次旧查询晚到 → 必须被 seq 丢弃
    await act(async () => {
      resolveFirst({
        items: [makeTaskHit({ id: 'T-100', title: '旧查询残留' })],
        totalMatched: 1,
      });
    });
    expect(screen.queryByText('#T-100 · 旧查询残留')).toBeNull();
    expect(screen.getByText('#T-200 · 新查询命中')).toBeInTheDocument();
  });

  // 评审 Important 修复回归锁：序号只在 runSearch 内递增时，旧查询响应若在新查询的
  // 防抖等待窗内返回，会穿过 seq 守卫覆写结果并提前结束加载态（空响应误闪「无匹配」、
  // 非空响应闪现旧列表）。防抖分支与 !workspaceId 分支必须先行递增序号作废旧响应。
  it('防抖窗竞态（任务）：首查在新词的 100ms 防抖窗内返回空 → 被丢弃，加载态保持且不误报「无匹配」', async () => {
    let resolveFirst!: (res: TaskSearchResponse) => void;
    mockApi.task.search.mockImplementationOnce(
      () =>
        new Promise<TaskSearchResponse>((r) => {
          resolveFirst = r;
        }),
    );

    sessionState.mentionTrigger = { kind: 'task', tick: 1 };
    sessionState.mentionScope = 'task';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    const input = (await screen.findByTestId('scope-search')) as HTMLInputElement;
    await waitFor(() => expect(mockApi.task.search).toHaveBeenCalledTimes(1));

    // 立即输入新词 → 进入 100ms 防抖窗（新请求尚未发出）
    fireEvent.change(input, { target: { value: '订单' } });
    expect(mockApi.task.search).toHaveBeenCalledTimes(1);
    expect(screen.getByText('正在搜索任务…')).toBeInTheDocument();

    // 旧查询（空查询）在防抖窗内先返回空 → 必须被丢弃
    await act(async () => {
      resolveFirst({ items: [], totalMatched: 0 });
    });
    expect(mockApi.task.search).toHaveBeenCalledTimes(1);
    expect(screen.getByText('正在搜索任务…')).toBeInTheDocument();
    expect(screen.queryByText('无匹配「订单」')).toBeNull();
    expect(screen.queryByText('暂无可引用的任务')).toBeNull();

    // 新查询发出并返回 → 加载态结束、结果呈现
    await waitFor(() => expect(mockApi.task.search).toHaveBeenCalledTimes(2));
    expect(mockApi.task.search).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: '订单' }),
    );
    await waitFor(() => expect(screen.queryByText('正在搜索任务…')).toBeNull());
    expect(screen.getByText(/任务/)).toBeInTheDocument();
  });

  it('防抖窗竞态（任务）：首查在防抖窗内返回旧项 → 被丢弃，不闪现旧列表、加载态保持', async () => {
    let resolveFirst!: (res: TaskSearchResponse) => void;
    mockApi.task.search.mockImplementationOnce(
      () =>
        new Promise<TaskSearchResponse>((r) => {
          resolveFirst = r;
        }),
    );

    sessionState.mentionTrigger = { kind: 'task', tick: 1 };
    sessionState.mentionScope = 'task';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);
    const input = (await screen.findByTestId('scope-search')) as HTMLInputElement;
    await waitFor(() => expect(mockApi.task.search).toHaveBeenCalledTimes(1));

    fireEvent.change(input, { target: { value: '订单' } });
    await act(async () => {
      resolveFirst({
        items: [makeTaskHit({ id: 'T-100', title: '旧查询残留' })],
        totalMatched: 1,
      });
    });

    // 旧列表不闪现、加载提示不提前消失
    expect(screen.queryByText('#T-100 · 旧查询残留')).toBeNull();
    expect(screen.getByText('正在搜索任务…')).toBeInTheDocument();
  });

  it('防抖窗竞态（文件）：空 @ 的 rootOnly 响应在 @e 的 200ms 防抖窗内返回 → 被丢弃，不覆写新查询结果', async () => {
    let resolveFirst!: (res: {
      hits: Array<{ path: string; isDirectory: boolean }>;
      truncated: boolean;
      totalMatched?: number;
      indexing?: boolean;
    }) => void;
    mockApi.file.searchNames.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveFirst = r;
        }),
    );

    render(<MentionInput />);
    const el = editor();
    // 空 @ → rootOnly 请求立即发出并挂起
    typeInEditor(el, '@');
    await waitFor(() => expect(mockApi.file.searchNames).toHaveBeenCalledTimes(1));
    expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-1', '', {
      limit: 8,
      channel: 'mention',
      rootOnly: true,
    });

    // 立即输入 @e → 进入 200ms 防抖窗
    typeInEditor(el, '@e');
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(1);

    // 旧 rootOnly 响应在防抖窗内返回（根目录条目 + indexing=true）→ 必须被丢弃
    await act(async () => {
      resolveFirst({
        hits: [{ path: 'backend', isDirectory: true }],
        truncated: false,
        totalMatched: 1,
        indexing: true,
      });
    });
    expect(screen.queryByText('backend')).toBeNull();
    expect(screen.queryByText('正在建立文件索引…')).toBeNull();

    // 新查询发出：非空查询不再带 rootOnly
    await waitFor(() => expect(mockApi.file.searchNames).toHaveBeenCalledTimes(2));
    expect(mockApi.file.searchNames).toHaveBeenLastCalledWith('ws-1', 'e', {
      limit: 8,
      channel: 'mention',
    });
  });

  it('防抖窗竞态（任务）：手动 # 模式首查在防抖窗内返回 → 被丢弃（手动路径同样受 seq 守卫保护）', async () => {
    let resolveFirst!: (res: TaskSearchResponse) => void;
    mockApi.task.search.mockImplementationOnce(
      () =>
        new Promise<TaskSearchResponse>((r) => {
          resolveFirst = r;
        }),
    );

    render(<MentionInput />);
    const el = editor();
    // 手动 # 空查询 → 立即发出并挂起
    typeInEditor(el, '#');
    await waitFor(() => expect(mockApi.task.search).toHaveBeenCalledTimes(1));

    // 立即续敲关键字 → 进入 100ms 防抖窗
    typeInEditor(el, '#登');
    expect(mockApi.task.search).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst({ items: [makeTaskHit({ id: 'T-100', title: '旧查询残留' })], totalMatched: 1 });
    });
    expect(screen.queryByText('#T-100 · 旧查询残留')).toBeNull();
    expect(screen.getByText('正在搜索任务…')).toBeInTheDocument();

    await waitFor(() => expect(mockApi.task.search).toHaveBeenCalledTimes(2));
    expect(mockApi.task.search).toHaveBeenLastCalledWith(expect.objectContaining({ query: '登' }));
  });

  it('无活动工作空间守卫：请求在途时 workspace 置空，迟到响应被 seq 丢弃（任务与文件）', async () => {
    let resolveTask!: (res: TaskSearchResponse) => void;
    mockApi.task.search.mockImplementationOnce(
      () =>
        new Promise<TaskSearchResponse>((r) => {
          resolveTask = r;
        }),
    );

    const { rerender, unmount } = render(<MentionInput />);
    typeInEditor(editor(), '#');
    await waitFor(() => expect(mockApi.task.search).toHaveBeenCalledTimes(1));

    // workspace 置空（触发 !workspaceId 分支）
    workspaceState.getActive = () => undefined as unknown as { id: string; name: string };
    rerender(<MentionInput />);

    await act(async () => {
      resolveTask({
        items: [makeTaskHit({ id: 'T-999', title: '空空间幽灵任务' })],
        totalMatched: 1,
      });
    });
    expect(screen.queryByText('#T-999 · 空空间幽灵任务')).toBeNull();
    unmount();

    // 文件搜索同类守卫：空 @ 在途时 workspace 置空 → 迟到响应丢弃
    workspaceState.getActive = () => ({ id: 'ws-1', name: 'ws' });
    let resolveFile!: (res: {
      hits: Array<{ path: string; isDirectory: boolean }>;
      truncated: boolean;
      indexing?: boolean;
    }) => void;
    mockApi.file.searchNames.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveFile = r;
        }),
    );
    const view2 = render(<MentionInput />);
    typeInEditor(editor(), '@');
    await waitFor(() => expect(mockApi.file.searchNames).toHaveBeenCalledTimes(1));

    workspaceState.getActive = () => undefined as unknown as { id: string; name: string };
    view2.rerender(<MentionInput />);

    await act(async () => {
      resolveFile({
        hits: [{ path: 'ghost-dir', isDirectory: true }],
        truncated: false,
        indexing: true,
      });
    });
    expect(screen.queryByText('ghost-dir')).toBeNull();
    expect(screen.queryByText('正在建立文件索引…')).toBeNull();
  });

  it('ipc.task.search 失败 → 加载态收敛且编辑器不崩', async () => {
    mockApi.task.search.mockRejectedValueOnce(new Error('sqlite busy'));
    sessionState.mentionTrigger = { kind: 'task', tick: 1 };
    sessionState.mentionScope = 'task';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);

    await waitFor(() => expect(screen.queryByText('正在搜索任务…')).toBeNull());
    expect(screen.getByText('暂无可引用的任务')).toBeInTheDocument();
    expect(editor()).toHaveAttribute('contenteditable', 'true');
  });
});

// === 会话按钮 Bug 修复 + 全组统一模糊跳词与截断提示（spec §4.5.1）===
describe('MentionInput 会话按钮过滤修复与全组模糊跳词', () => {
  it('会话按钮 Bug 修复：scope-search 支持跳词与无序多词过滤（原误用 query 导致完全失效）', async () => {
    sessionState.activeSessionId = 'sess-cur';
    sessionState.sessions = [
      { id: 'sess-cur', title: '当前采购订单会话' } as SessionSummary,
      { id: 'sess-1', title: 'ERP 采购订单列表页开发' } as SessionSummary,
      { id: 'sess-2', title: '销售报表导出讨论' } as SessionSummary,
      { id: 'sess-3', title: '订单模块开发规范梳理' } as SessionSummary,
    ];
    sessionState.mentionTrigger = { kind: 'session', tick: 1 };
    sessionState.mentionScope = 'session';
    const { rerender } = render(<MentionInput />);
    rerender(<MentionInput />);

    const input = (await screen.findByTestId('scope-search')) as HTMLInputElement;
    // 无序多词：「开发 订单」命中两条并排除当前会话与销售报表
    fireEvent.change(input, { target: { value: '开发 订单' } });
    expect(screen.getByText('ERP 采购订单列表页开发')).toBeInTheDocument();
    expect(screen.getByText('订单模块开发规范梳理')).toBeInTheDocument();
    expect(screen.queryByText('销售报表导出讨论')).toBeNull();
    expect(screen.queryByText('当前采购订单会话')).toBeNull();

    // 跳词：「采单发」命中「ERP 采购订单列表页开发」
    fireEvent.change(input, { target: { value: '采单发' } });
    expect(screen.getByText('ERP 采购订单列表页开发')).toBeInTheDocument();
    expect(screen.queryByText('订单模块开发规范梳理')).toBeNull();
  });

  it('Agent 组：跳词模糊 + 截断提示 + 保持插件停用成员不出现', () => {
    sessionState.members = [
      ...Array.from({ length: 12 }, (_, i) =>
        makeMember({ instanceId: `inst-${i}`, agentName: `后端订单助手${i}`, lastRunning: true }),
      ),
      makeMember({
        instanceId: 'inst-disabled',
        agentName: '后端订单停用助手',
        lastRunning: true,
        unavailableReason: 'plugin_disabled',
      }),
    ];
    render(<MentionInput />);
    // 手动 @ 跳词「后单助」命中全部 12 个可用成员，手动截 10 条 → 底部提示还有 2 条
    typeInEditor(editor(), '@后单助');
    expect(screen.getByText('后端订单助手0')).toBeInTheDocument();
    expect(screen.queryByText('后端订单停用助手')).toBeNull();
    expect(screen.getByText('还有 2 条匹配，继续输入可缩小范围')).toBeInTheDocument();
  });

  it('技能组（/ 与技能按钮）：builtin 与自定义技能跳词/多词命中 + 截断提示 + 停用插件技能不出现', async () => {
    mockApi.resource.list.mockResolvedValue([
      makeSkillResource({ slug: 'skill-creator', name: '技能编写助手', source: 'builtin' }),
      makeSkillResource({ slug: 'erp-order-check', name: 'ERP 订单审批规范', source: 'custom' }),
      makeSkillResource({
        slug: 'disabled-skill',
        name: '技能编写停用版',
        source: 'plugin',
        pluginDisabled: true,
      } as Partial<ResourceItem> & { slug: string }),
      ...Array.from({ length: 9 }, (_, i) =>
        makeSkillResource({ slug: `extra-skill-${i}`, name: `技能模板${i}`, source: 'custom' }),
      ),
    ]);
    render(<MentionInput />);
    const el = editor();

    // 手动 / 跳词「技能写」命中 builtin 技能「技能编写助手」，不显示停用插件技能
    typeInEditor(el, '/技能写');
    expect(await screen.findByText('技能编写助手')).toBeInTheDocument();
    expect(screen.queryByText('技能编写停用版')).toBeNull();
    expect(screen.queryByText('ERP 订单审批规范')).toBeNull();

    // 手动 / 命中 10 条「技能*」，截 8 条 → 展示「还有 2 条匹配，继续输入可缩小范围」
    typeInEditor(el, '/技能');
    expect(await screen.findByText('还有 2 条匹配，继续输入可缩小范围')).toBeInTheDocument();
  });

  it('命令组（/）：跳词命中命令名，子串命中描述', async () => {
    mockApi.session.listCommands.mockResolvedValue([
      { name: 'compact', description: '压缩会话历史，释放上下文窗口' },
      { name: 'clear', description: '清空当前上下文' },
    ]);
    render(<MentionInput />);
    const el = editor();

    // 跳词 'cmpt' → 命中 compact
    typeInEditor(el, '/cmpt');
    expect(await screen.findByText('/compact')).toBeInTheDocument();
    expect(screen.queryByText('/clear')).toBeNull();

    // 描述子串 '窗口' → 命中 compact
    typeInEditor(el, '/窗口');
    expect(screen.getByText('/compact')).toBeInTheDocument();
    expect(screen.queryByText('/clear')).toBeNull();
  });

  it('文件组截断提示：!truncated 且 totalMatched > displayed 展示「还有 N 条匹配」；truncated=true 仅显上限警告', async () => {
    mockApi.file.searchNames.mockResolvedValueOnce({
      hits: [
        { path: 'backend/erp-order/OrderService.java', isDirectory: false },
        { path: 'backend/erp-order/OrderServiceTest.java', isDirectory: false },
      ],
      truncated: false,
      totalMatched: 7,
    });
    render(<MentionInput />);
    typeInEditor(editor(), '@be/ordsvc');
    expect(await screen.findByText('backend/erp-order/OrderService.java')).toBeInTheDocument();
    expect(screen.getByText('还有 5 条匹配，继续输入可缩小范围')).toBeInTheDocument();
    expect(screen.queryByText(/扫描已达上限/)).toBeNull();

    // truncated=true 时只展示警告行，不重复展示「还有 N 条匹配」
    mockApi.file.searchNames.mockResolvedValueOnce({
      hits: [{ path: 'backend/erp-order/OrderService.java', isDirectory: false }],
      truncated: true,
      totalMatched: 99,
    });
    typeInEditor(editor(), '@ord');
    await waitFor(() => expect(screen.getByText(/扫描已达上限/)).toBeInTheDocument());
    expect(screen.queryByText(/还有 \d+ 条匹配/)).toBeNull();
  });
});

// ═══ 停止按钮（P2 停止切片，spec 2026-11-24 §8——会话级急停唯一入口）═══
// 锁 8 七景：显隐三态（流式 / 仅周期 open / 无运行）+ 只读隐藏 + 点击 IPC 契约
// （window.api 边界 mock）+ 停止中 5s 兜底 + 运行归零复位 + 失败路径。
// 预览合同 .omo/previews/2026-11-25-stop-button.html A 组四态。
describe('MentionInput 停止按钮（会话级急停唯一入口）', () => {
  /** 构造普通消息行（队长流式中的最小形状——sessionId 固定 sess-1） */
  function makeChatMessage(id: string): ImMessage {
    return {
      id,
      sessionId: 'sess-1',
      sender: 'agent-leader',
      body: '队长回复中',
      eventType: 'm.room.message',
      streamSessionId: 'ss-1',
      parentStreamSessionId: null,
      segmentOf: null,
      segmentIndex: null,
      status: 'done',
      source: 'local',
      workspaceId: 'ws-1',
      taskId: null,
      contextJson: null,
      createdAt: 0,
      updatedAt: 0,
      rowId: 1,
    };
  }

  /** 铺流式运行态：一条队长消息 + streams 聚合 status=streaming */
  function seedStreaming(): void {
    sessionState.messagesBySession = new Map([['sess-1', [makeChatMessage('m1')]]]);
    streamState.streams = new Map([['m1', { status: 'streaming' }]]);
  }

  it('① 队长流式中（会话任一 stream status=streaming）→ 停止按钮显示（title 合同）', () => {
    seedStreaming();
    render(<MentionInput />);
    const btn = screen.getByRole('button', { name: '停止' });
    expect(btn).toBeInTheDocument();
    // 可访问名称 + tooltip 定值（预览合同）
    expect(btn).toHaveAttribute('title', '停止本会话全部 agent');
    // 底行最右端（ml-auto——与左侧回形针对称）
    expect(btn.className).toContain('ml-auto');
    // hover 色调合同：覆盖 ghost 的 hover:text-primary 转状态红
    expect(btn.className).toContain('hover:text-status-error');
    // 禁用态悬停不显 hover 色（P4 微差：回落 ghost 底色 + secondary 文字）
    expect(btn.className).toContain('disabled:hover:bg-transparent');
    expect(btn.className).toContain('disabled:hover:text-secondary');
    // 不带文字：图标按钮（Square 16/1.75）
    expect(btn.querySelector('svg.lucide-square')).not.toBeNull();
    expect(btn.textContent).toBe('');
  });

  it('② 仅周期 open（无任何流式）→ 停止按钮显示（hasOpenCycle 分支）', () => {
    sessionState.messagesBySession = new Map([['sess-1', [makeAnchor('a1', 'open')]]]);
    render(<MentionInput />);
    expect(screen.getByRole('button', { name: '停止' })).toBeInTheDocument();
  });

  it('③ 无流式且周期闭合 / 会话消息未加载 → 停止按钮隐藏（不占位）', () => {
    sessionState.messagesBySession = new Map([['sess-1', [makeAnchor('a1', 'closed')]]]);
    const { rerender } = render(<MentionInput />);
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();

    // 流终态（done）同样隐藏
    sessionState.messagesBySession = new Map([['sess-1', [makeChatMessage('m1')]]]);
    streamState.streams = new Map([['m1', { status: 'done' }]]);
    rerender(<MentionInput />);
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();

    // 会话消息未加载（messagesBySession 空）
    sessionState.messagesBySession = new Map();
    rerender(<MentionInput />);
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
  });

  it('④ 只读会话（activeSessionReadOnly）恒隐藏；跟踪只读会话输入区整体替换', () => {
    sessionState.activeSessionReadOnly = true;
    sessionState.messagesBySession = new Map([['sess-1', [makeAnchor('a1', 'open')]]]);
    render(<MentionInput />);
    // 只读（有效成员全失效，spec §7）：显隐条件含非 readOnly
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
    cleanup();

    // 委派跟踪只读（T23）：输入区整体替换为只读占位——停止入口不在场
    sessionState.activeSessionReadOnly = false;
    sessionState.sessions = [
      {
        workspaceId: 'ws-1',
        title: '跟踪会话',
        titleAuto: false,
        kind: 'chat',
        lastMessageAt: null,
        pinnedAt: null,
        groupId: null,
        groupName: null,
        sessionType: null,
        delegationRole: 'out',
        readOnly: true,
        taskId: null,
        teamId: null,
        teamName: null,
        members: [],
        id: 'sess-1',
      },
    ];
    render(<MentionInput />);
    expect(screen.getByTestId('composer-readonly')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
  });

  it('⑤ 点击停止 → 经 ipc 边界调 session:stopAll(sessionId)', async () => {
    seedStreaming();
    render(<MentionInput />);
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    await waitFor(() => expect(mockApi.session.stopAll).toHaveBeenCalledWith('sess-1'));
  });

  it('⑥ 点击后进入停止中（disabled + title 停止中…），5 秒兜底解除允许重试', () => {
    vi.useFakeTimers();
    try {
      seedStreaming();
      render(<MentionInput />);
      fireEvent.click(screen.getByRole('button', { name: '停止' }));
      const stopping = screen.getByRole('button', { name: '停止' });
      expect(stopping).toBeDisabled();
      expect(stopping).toHaveAttribute('title', '停止中…');

      // 5 秒内保持禁用（兜底窗口未到）
      act(() => {
        vi.advanceTimersByTime(4999);
      });
      expect(screen.getByRole('button', { name: '停止' })).toBeDisabled();

      // 5 秒兜底解除：title 复位 + 可重试（运行态归零前的防死锁路径）
      act(() => {
        vi.advanceTimersByTime(1);
      });
      const released = screen.getByRole('button', { name: '停止' });
      expect(released).toBeEnabled();
      expect(released).toHaveAttribute('title', '停止本会话全部 agent');
      fireEvent.click(released);
      expect(mockApi.session.stopAll).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('⑦ 停止生效（运行态归零）→ 按钮隐藏并复位；兜底定时器不残留', () => {
    vi.useFakeTimers();
    try {
      seedStreaming();
      const { rerender } = render(<MentionInput />);
      fireEvent.click(screen.getByRole('button', { name: '停止' }));
      expect(screen.getByRole('button', { name: '停止' })).toBeDisabled();

      // 运行态归零：流 aborted + 周期闭合（停止已生效的权威信号）
      streamState.streams = new Map([['m1', { status: 'aborted' }]]);
      rerender(<MentionInput />);
      expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
      // 句柄面锁：归零复位路径必须已 clearTimeout——定时器计数归零（行为面
      // 断言「推进 10s 不误翻转」只覆盖症状；实现若漏 clear（悬挂句柄）此锁先红）
      expect(vi.getTimerCount()).toBe(0);

      // 再次运行 → 按钮回到默认态（非停止中、可点击——复位语义）
      streamState.streams = new Map([['m1', { status: 'streaming' }]]);
      rerender(<MentionInput />);
      const btn = screen.getByRole('button', { name: '停止' });
      expect(btn).toBeEnabled();
      expect(btn).toHaveAttribute('title', '停止本会话全部 agent');

      // 归零时兜底定时器已清：推进 10 秒不误翻转（无悬挂句柄副作用）
      act(() => {
        vi.advanceTimersByTime(10000);
      });
      expect(screen.getByRole('button', { name: '停止' })).toBeEnabled();
      expect(mockApi.session.stopAll).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('⑧ stopAll 失败 → alert 透出错误（错误路径不吞状态，照旧 endCycle 样式）', async () => {
    seedStreaming();
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    mockApi.session.stopAll.mockRejectedValueOnce(new Error('会话不存在'));
    render(<MentionInput />);
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    await waitFor(() =>
      expect(alertSpy).toHaveBeenCalledWith(expect.stringMatching(/停止失败[：:]会话不存在/)),
    );
    // 失败后按钮仍在场（运行态未归零）且保持停止中禁用——直到 5s 兜底或归零
    // 复位；若实现把失败当终态提前解除禁用，用户会误点出重复 stopAll
    const failedBtn = screen.getByRole('button', { name: '停止' });
    expect(failedBtn).toBeInTheDocument();
    expect(failedBtn).toBeDisabled();
    alertSpy.mockRestore();
  });
});
