// renderer/src/components/im/MentionInput.tsx
//
// 现役消息输入框（v3 Task 3：以 RichComposer 内联 pill 富输入块替换 textarea，
// 退役底部 chip 行与 pendingMentions/pendingFiles/pendingSkills 三数组——
// spec 2026-09-17-rich-composer-inline-pills-design）。
//   - 编辑面是 RichComposer（contentEditable）：五类引用（agent/文件/任务/
//     技能/命令）是文字流中的原子 pill，DOM 由 imperative handle 操纵，
//     React 不传 children
//   - @ 统一菜单（v2.11.1 F2；2026-12-13 统一模糊跳词与文件夹引用演进）：
//     agent 组 + 文件/文件夹组 + 会话组同浮层渲染，同 query 多源；
//     成员数据源 session.store.members（仅在线且可用的成员——经 lib/member-status 判定，
//     所属插件在本工作空间停用的成员不列，经 fuzzyFilterRecords 跳词打分），文件数据源
//     双形态（空 @ → ipc.file.searchNames('', { limit: 8, channel: 'mention', rootOnly: true })
//     忽略过滤根一层、保留文件夹与文件；非空 / 按钮模式 → ipc.file.searchNames 后台索引；
//     indexing=true 时监听 file:indexReady 同空间自动补刷）；目录行主体选中插 folder pill，
//     行尾「进入 →」或光标在末按 ArrowRight 钻入目录（含空格目录在手动 @ 下平滑切入 file 限定浏览器）
//   - #T 任务菜单：数据源改为直查 SQLite 的 ipc.task.search（绕过 task.store 500 条窗口，
//     恒带 statuses=['draft','pending','assigned'] / origins=boardOrigins() / archived='exclude'）；
//     挂载时保留 loadTasks(workspace.id) 供 MessageList / RoomList 水合 task.store
//   - / 命令+技能菜单（spec §7.1；v3.1 句中触发）：空白前缀锚定
//     (?:^|\s)\/([^\s/]*)$（与 @/# 对称）；命令组与技能组统一经 fuzzyFilterRecords 跳词打分，
//     技能组保留 installed && !pluginDisabled 过滤
//   - 发送：serializeSegments(getSegments()) 一次性提取
//     sendMessage(body, mentions, context) 三参；失败恢复 setSegments 快照
//     （pill 原位）；空 body + 仅技能/文件 pill 是合法消息（v2.11 §7.1）
//   - 会话草稿：模块级仓 composer-drafts 存 segments JSON（draftToSegments 恢复），
//     切回 pill 与正文原样恢复（旧版「chips 不重建」MVP 取舍随三数组退役）
//   - 手动键入 @ 文本（不经菜单选择）不注册 mention——与历代一致
//   - 空态 parity：无激活会话禁用 + placeholder 提示；IME/Enter/Escape 守卫
//     在 RichComposer 内
//   - 菜单键盘导航（2026-09-26 可用性 P0）：三类菜单统一为跨组扁平条目，
//     ↑/↓ 循环移动高亮、Enter/Tab 选中、Esc 关闭（RichComposer onNavigate
//     裁决 + onEnter 让位）；菜单有条目时 Enter 不发送
//   - 悬浮输入框（2026-12-25 预览 .omo/previews/2026-12-25-session-input-floating-v3.html）：
//     底部不再有通栏灰底 / 分隔线；外层透明 pb-4，内层列 w-[72%] mx-auto 居中
//     悬浮卡片（rounded-xl border bg-surface-2 shadow-lg），内含 RichComposer、
//     底行仅图标工具按钮组（InputToolbar，16px 图标 / 28×28 点击区 / Tooltip
//     悬停名称）与右侧停止按钮；无成员按钮（标题胶囊开成员浮层）、无回形针
//   - 工具按钮（2026-11-05 定案：零文本侵入 + 菜单内搜索）：InputToolbar
//     五按钮经 session.store mentionTrigger 触发——直开对应菜单类型
//     （agent/file/session→@ 统一菜单型、task→#、skill→/ 仅技能组），不向
//     输入框插入任何触发符（放弃选择零残留）；限定菜单顶部有独立搜索框
//     （scopeQuery，输入即过滤 + 键盘闭环），手动键入 @/#// 仍在会话框过滤
//     （query 路径不变）；scope 随菜单生命周期清空（选中/Esc/发送/切会话/
//     触发符失配），信号一次性消费防重挂载回放
//   - 文件导入（2026-12-25 起无回形针按钮）：文件限定菜单底部固定
//     「从电脑导入…」条目 + 拖拽泛化（onDropFiles 全文件路由）——同一管线：
//     图片扩展名走 image pill（降采样 + saveImage），其余 asset:importFile
//     复制进 imports/ 后插 file pill（id=相对路径进序列化、label=文件名显示）
//   - 发送失败提示（插件总闸 spec 2026-12-05-plugin-master-switch-agents R10）：发送失败时把
//     主进程返回的原因逐字显示在输入框正上方（如队长所属插件停用被拒）；下一次发送时清掉、
//     切换会话时也清掉。只读提示按 store 的只读原因换文案（成员全部不可用 vs 全部移出）
//   - 远端模式（远端会话 · 步 1 任务 11，spec 2026-12-25-remote-session-parity §7.6）：
//     远端绑定会话渲染本地同款输入框——不挂 InputToolbar 与文件导入（引用上下文到不了
//     对端）、不解析菜单触发符（/ @ # 作为正文原样发送）；占位按 gone → 本机过旧 → 离线
//     → 旧版 优先级禁用渲染（lib/remote-session 文案常量单源）；停止按钮加「对端在线」条件；
//     挂载登记观看（session:setRemoteViewed），切换 / 卸载解除
import { Fragment, useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import {
  Bot,
  EyeOff,
  FileText,
  Folder,
  Image as ImageIcon,
  Loader2,
  Lock,
  MessagesSquare,
  Pin,
  Square,
  Terminal,
  TriangleAlert,
  Upload,
  Zap,
} from 'lucide-react';
import { useSessionStore, type MentionTriggerKind } from '../../stores/session.store';
import { useTaskStore } from '../../stores/task.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { ipc } from '../../ipc/client';
import { boardOrigins } from '../../lib/board';
import { fuzzyFilterRecords, type SearchField } from '../../lib/fuzzy-match';
import { ipcErrorMessage } from '../../lib/ipc-error';
import { isMemberOnline } from '../../lib/member-status';
import {
  REMOTE_SESSION_GONE_ERROR,
  REMOTE_SESSION_OFFLINE_ERROR,
  REMOTE_SESSION_OWN_TOO_OLD_ERROR,
  REMOTE_SESSION_OWN_TOO_OLD_STEER_HINT,
  REMOTE_SESSION_TOO_OLD_ERROR,
  remoteOwnTooOld,
  remoteSteerCapable,
} from '../../lib/remote-session';
import { useRemoteSessionHub, type RemoteSessionHubState } from '../../lib/use-remote-session-hub';
import { IconButton } from '../ui/IconButton';
import { InputToolbar } from './InputToolbar';
import { RichComposer, type RichComposerHandle } from './RichComposer';
import {
  draftToSegments,
  normalizeFolderPath,
  serializeSegments,
  type ComposerSegment,
  type PillSeg,
} from './composer-segments';
import { clearChatDraft, loadChatDraft, saveChatDraft } from './composer-drafts';
import { useSessionRunning } from './useSessionRunning';
import {
  downscaleImage,
  makeImagePill,
  IMAGE_MAX_EDGE,
  IMAGE_PER_MESSAGE_CAP,
} from '../../lib/image-downscale';
import type {
  FileSearchOptions,
  SearchHit,
  SessionMemberInfo,
  SessionRemoteInfo,
  SessionSummary,
  TaskSearchHit,
  TaskStatus,
} from '../../ipc/types';

type MenuKind = 'agent' | 'task' | 'command';

/** 菜单条目分组（@ 菜单 agent+file+session 三组、/ 菜单 command+skill 双组、# 单组） */
type MenuGroup = 'agent' | 'file' | 'task' | 'command' | 'skill' | 'session';

/** 扁平菜单条目：键盘高亮索引在跨组单序列上移动（组头仅渲染分隔） */
interface MenuEntry {
  key: string;
  group: MenuGroup;
  primary: string;
  /** 命令描述等次级文本（truncate 三级色） */
  secondary?: string;
  /** agent 自定义 emoji（无则回落 lucide 组图标） */
  iconEmoji?: string;
  /** 图片扩展名文件条目（spec §5：lucide-image 图标 + 选中进 images 通道） */
  image?: boolean;
  /** 目录条目（spec 2026-12-13 §4.5.1）：主体选中插 folder pill，行尾「进入 →」或 ArrowRight 钻入 */
  isDirectory?: boolean;
  select: () => void;
  /** 目录钻入动作（仅 isDirectory=true 提供） */
  drill?: () => void;
}

const GROUP_LABEL: Record<MenuGroup, string> = {
  agent: '选择要 @ 的 agent',
  file: '引用文件 / 文件夹',
  task: '选择要引用的任务',
  command: '命令',
  skill: '技能',
  // 跨会话引用（spec 2026-09-30 §5）——@ 菜单第三组「引用会话」，
  // 已加载会话列表排除当前会话后供选
  session: '引用会话',
};

/** 全组统一模糊匹配字段配置（spec 2026-12-13 §4.5.1） */
const AGENT_SEARCH_FIELDS = (m: SessionMemberInfo): SearchField[] => [
  { text: m.agentName, weight: 1, mode: 'fuzzy' },
];
const SESSION_SEARCH_FIELDS = (s: SessionSummary): SearchField[] => [
  { text: s.title, weight: 1, mode: 'fuzzy' },
];
const COMMAND_SEARCH_FIELDS = (c: { name: string; description: string }): SearchField[] => [
  { text: c.name, weight: 2, mode: 'fuzzy' },
  { text: c.description, weight: 1, mode: 'substring' },
];
const SKILL_SEARCH_FIELDS = (s: { slug: string; name: string }): SearchField[] => [
  { text: s.name, weight: 2, mode: 'fuzzy' },
  { text: s.slug, weight: 1.5, mode: 'fuzzy' },
];

/** 组图标（emoji 缺席时）；16px 语义 token 体系外的 12px 行内图标与旧三块菜单一致 */
function GroupIcon({ group, emoji }: { group: MenuGroup; emoji?: string }) {
  if (emoji) return <span>{emoji}</span>;
  switch (group) {
    case 'agent':
      return <Bot size={12} strokeWidth={1.75} aria-hidden />;
    case 'file':
      return <FileText size={12} strokeWidth={1.75} aria-hidden />;
    case 'task':
      return <Pin size={12} strokeWidth={1.75} aria-hidden />;
    case 'command':
      return <Terminal size={12} strokeWidth={1.75} aria-hidden />;
    case 'skill':
      return <Zap size={12} strokeWidth={1.75} aria-hidden />;
    case 'session':
      return <MessagesSquare size={12} strokeWidth={1.75} aria-hidden />;
  }
}

/** # 菜单仅展示可激活态（随 task:search 入参下发到主进程过滤，spec 2026-12-13 §4.3.2） */
const MENU_STATUSES: ReadonlyArray<TaskStatus> = ['draft', 'pending', 'assigned'];
/** 菜单最多展示条目数（pending 任务可能较多） */
const MENU_LIMIT = 10;
/** @ 统一菜单文件组最多展示条目数（searchNames 命中经主进程按 limit 截取，renderer 端再保险截取） */
const FILE_MENU_LIMIT = 8;
/** @ 菜单会话组最多展示条目数（会话列表通常较长，与文件组限额同量级；spec 2026-09-30 §5） */
const SESSION_MENU_LIMIT = 8;

/**
 * 按钮限定菜单的数据上限（2026-11-05 实测修订）：手动过滤菜单是「打字快速
 * 选择」，短列表合理；按钮限定菜单是小白的主浏览器——只受此防御性上限
 * （菜单本体 max-h-48 滚动承载），不受手动路径的 8/10 条截断。
 */
const SCOPED_MENU_LIMIT = 100;
/** / 菜单命令组 / 技能组各自最多展示条目数（与 @ 菜单分组限额对齐） */
const COMMAND_MENU_LIMIT = 8;
/** 文件搜索防抖间隔（毫秒），与 FileTree 的 SEARCH_DEBOUNCE_MS 对齐 */
const FILE_SEARCH_DEBOUNCE_MS = 200;
/** 任务直查防抖间隔（毫秒，spec 2026-12-13 §4.3.2） */
const TASK_SEARCH_DEBOUNCE_MS = 100;
/**
 * @ 菜单图片分流判定（spec §5）：命中扩展名的文件条目走 image 通道
 * （lucide-image 图标 + 选中插 image pill），其余照旧 file 通道。
 */
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;
/** 内联图片提示自动消失间隔（毫秒） */
const IMAGE_HINT_TIMEOUT_MS = 4000;
/**
 * 停止中态兜底解除间隔（毫秒，P2 停止切片）：点击停止后若运行态迟迟不归零
 * （stopAll 生效慢 / 失败），5 秒后解除禁用允许重试——防死锁窗口。
 */
const STOP_FALLBACK_MS = 5000;

/**
 * scope 对应菜单类型（按钮直开 + detectTrigger 失配判定共用：键入的触发符
 * 与 scope 不符即结束限定）
 */
const SCOPE_MENU_TYPE: Record<MentionTriggerKind, MenuKind> = {
  agent: 'agent',
  file: 'agent',
  session: 'agent',
  task: 'task',
  skill: 'command',
};

/** scope 限定菜单的空态文案（预览合同 ② 卡2：按钮点击必须有可感知反馈） */
const SCOPE_EMPTY: Record<MentionTriggerKind, { p1: string; p2: string }> = {
  agent: { p1: '暂无在线 agent', p2: '在「成员」面板启动 agent 后即可引用' },
  skill: { p1: '暂未安装技能', p2: '可在资源库安装技能后引用' },
  file: { p1: '工作空间暂无文件', p2: '可从电脑导入' },
  session: { p1: '暂无其他会话', p2: '切换或新建会话后即可引用' },
  task: { p1: '暂无可引用的任务', p2: '仅 draft / pending / assigned 状态可引用' },
};

/** 按钮限定菜单内搜索框的占位文案 */
const SCOPE_SEARCH_PLACEHOLDER: Record<MentionTriggerKind, string> = {
  agent: '搜索 agent',
  skill: '搜索技能',
  file: '搜索文件',
  session: '搜索会话',
  task: '搜索任务',
};

/** 菜单内搜索无命中的空态（与组空态区分——有数据但关键词不中） */
const noMatchHint = (q: string): { p1: string; p2: string } => ({
  p1: `无匹配「${q}」`,
  p2: '换个关键词试试',
});

/** 导入单文件上限：与主进程 asset-ipc.ts MAX_IMPORT_BYTES 同值（注释互指，改必两处） */
const IMPORT_MAX_BYTES = 64 * 1024 * 1024;

/** pending 已耗时（秒）：active 上升沿复位归零，1s tick 给「仍在执行」信号 */
function useElapsedSeconds(active: boolean): number {
  const [sec, setSec] = useState(0);
  useEffect(() => {
    if (!active) return;
    setSec(0);
    const start = Date.now();
    const timer = setInterval(() => {
      setSec(Math.floor((Date.now() - start) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [active]);
  return sec;
}

/** 远端占位（编辑面位置的远端态说明）的形状：testid 挂在悬浮卡上，文案走 data-placeholder；
 *  blocking 为真 = 编辑面禁用，为假 = 可写、只换占位文案（本机过旧但仍可经 steer 送达） */
interface RemotePlaceholder {
  testid: string;
  text: string;
  blocking: boolean;
}

/**
 * 远端占位判定（远端会话 · 步 1 任务 11，设计 §9 第 7 项；文案常量单源 lib/remote-session）：
 * 优先级 gone → 本机过旧 → 离线 → 旧版；null = 可写、正常占位。「旧版」= 不可直发且 steer
 * 降级通道也不可达（steer 可达时输入框保持可写——消息走降级通道，与 session.store 远端
 * 分支同口径）。「本机过旧」（复验残留 D6）= 自身协议 < 1.15，排在离线之前——本机可知的
 * 定论，与 store / 引擎预检同一口径。它按「能不能经 steer 送达」分叉（设计 A25，取代
 * A24 的一半：pin 未升的窗口里用户没有可升的版本，今天能用的能力不丢）：
 *   - 不可 steer（无关联非终态 out 任务 / hub < 1.12）→ 禁用占位、自身话术
 *   - 可 steer 但对端离线 → 同样禁用占位（steer 送不到）
 *   - 可 steer 且对端在线 → **可写**，占位换成 steer 提示（store 的远端分支走同一条降级路）
 * gone 是摘要本地字段，不依赖 hub 快照、立即可判；本机过旧 / 离线 / 旧版需要快照——首份
 * 本地读（getStatus / getNodes）到达前状态未知，不按离线禁用（评审 Important 1：不把
 * 「还不知道」渲染成「节点离线」——本地读毫秒级，期间可写，真离线时发送由 store 的人话兜住）。
 */
function resolveRemotePlaceholder(
  remote: SessionRemoteInfo,
  hub: RemoteSessionHubState,
  steerPossible: boolean,
): RemotePlaceholder | null {
  if (remote.state === 'gone') {
    return { testid: 'composer-remote-gone', text: REMOTE_SESSION_GONE_ERROR, blocking: true };
  }
  if (!hub.loaded) {
    return null;
  }
  if (remoteOwnTooOld(hub.clientProtoVer)) {
    if (steerPossible && hub.online) {
      // 仍可经 steer 发补充指令：编辑面可写，占位如实说明「直接对话暂不可用」
      return {
        testid: 'composer-remote-ownoldsteer',
        text: REMOTE_SESSION_OWN_TOO_OLD_STEER_HINT,
        blocking: false,
      };
    }
    return { testid: 'composer-remote-ownoldversion', text: REMOTE_SESSION_OWN_TOO_OLD_ERROR, blocking: true };
  }
  if (!hub.online) {
    return { testid: 'composer-remote-offline', text: REMOTE_SESSION_OFFLINE_ERROR, blocking: true };
  }
  if (!hub.sendCapable && !steerPossible) {
    return { testid: 'composer-remote-oldversion', text: REMOTE_SESSION_TOO_OLD_ERROR, blocking: true };
  }
  return null;
}

export function MentionInput() {
  const [menuType, setMenuType] = useState<MenuKind | null>(null);
  const [query, setQuery] = useState('');
  // 按钮限定菜单的菜单内搜索词（2026-11-05 用户定案）：手动路径在会话框键入
  // 过滤（query，不变）；按钮菜单顶部有独立搜索框（scopeQuery），输入即过滤
  const [scopeQuery, setScopeQuery] = useState('');
  // 菜单键盘导航高亮索引（跨组扁平序列；query/菜单类型变化回顶，条目缩水渲染期 clamp）
  const [activeIndex, setActiveIndex] = useState(0);
  const menuListRef = useRef<HTMLDivElement>(null);
  const scopeSearchRef = useRef<HTMLInputElement>(null);
  // 文件组命中与元数据（spec 2026-12-13 §4.5.1）：空 @ 走忽略过滤根一层（rootOnly: true），
  // 非空 / 按钮模式走后台索引 searchNames；indexing=true 时监听 file:indexReady 同空间补刷
  const [fileHits, setFileHits] = useState<SearchHit[]>([]);
  const [fileTotalMatched, setFileTotalMatched] = useState(0);
  // 主进程遍历预算提前结束（2026-11-11 方案 C）：结果可能不完整，菜单底部示警。
  // 与「结果数达上限」区分——后者经 totalMatched 展示「还有 N 条匹配」。
  const [fileTruncated, setFileTruncated] = useState(false);
  const [fileIndexing, setFileIndexing] = useState(false);
  // 按钮限定「文件」模式下钻入的目录前缀（不含尾斜杠，R4）；用户退格删掉 `${drilledDir}/` 时自动清空
  const [drilledDir, setDrilledDir] = useState<string | null>(null);
  // 收到同空间 file:indexReady 时递增，触发打开中的文件菜单静默重查
  const [indexReadyTick, setIndexReadyTick] = useState(0);
  const prevIndexReadyTickRef = useRef(0);
  // 文件搜索竞态守卫：响应返回时序号不匹配则丢弃（与 FileTree 一致）
  const fileSearchSeqRef = useRef(0);
  // 与急切订阅 file:indexReady 配对：同步跟踪在途搜索与索引态，封堵冷启动竞态窗口
  const fileSearchInFlightRef = useRef(false);
  const fileIndexingRef = useRef(false);
  // 任务直查状态（spec 2026-12-13 §4.3.2：# 与「任务」按钮走 ipc.task.search，不受 500 条窗口限制）
  const [taskHits, setTaskHits] = useState<TaskSearchHit[]>([]);
  const [taskTotalMatched, setTaskTotalMatched] = useState(0);
  const [taskLoading, setTaskLoading] = useState(false);
  const taskSearchSeqRef = useRef(0);
  // / 菜单两组数据缓存：命令注册表 + 已安装技能（挂载时拉取一次，均为全局
  // 数据不随会话切换；失败静默——菜单数据缺失不阻塞输入）
  const [commands, setCommands] = useState<Array<{ name: string; description: string }>>([]);
  const [skillItems, setSkillItems] = useState<Array<{ slug: string; name: string }>>([]);
  const composerRef = useRef<RichComposerHandle>(null);
  // 图片管线内联提示（上限拦截 / downscale·saveImage 失败）与能力提示行的
  // pill 存在标记（spec §8 场景 1）。imageHint 定时自动消失（transient）
  const [imageHint, setImageHint] = useState<{ kind: 'warn' | 'error'; msg: string } | null>(null);
  const imageHintTimerRef = useRef<number | null>(null);
  const [hasImagePill, setHasImagePill] = useState(false);
  // 发送失败提示（插件总闸 R10）：发送失败时把主进程返回的原因逐字显示在输入框正上方——此前
  // 失败只恢复草稿，原因到不了用户眼前。不自动定时消失；下一次发送时清掉、切换会话时清掉。
  // 记下所属会话：发送在途时切走会话、失败回包晚到，提示不能落进新会话（渲染期按会话判）
  const [sendError, setSendError] = useState<{ sessionId: string; message: string } | null>(null);

  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const members = useSessionStore((s) => s.members);
  // 已加载会话列表（@ 菜单会话组数据源；store 加载 = 切会话 / 启动时拉取一次，
  // 跨会话引用无需新 IPC——切到任意会话时 sessions 已在内存）
  const sessions = useSessionStore((s) => s.sessions);
  const sendMessage = useSessionStore((s) => s.sendMessage);
  const loadSessions = useSessionStore((s) => s.loadSessions);
  // 只读态（没有可用成员，spec §7）与聚焦信号（新建会话后聚焦，spec §6.2）
  const readOnly = useSessionStore((s) => s.activeSessionReadOnly);
  // 只读原因（插件总闸 R10）：'unavailable' = 有成员但全部不可用（所属插件在本工作空间已停用），
  // 其余（'empty'）= 成员全部移出。取自 store——与只读态在同一处、按同一份成员算出；这里若按
  // members 自己算，切会话时「成员尚未重拉」的窗口会按上一个会话的成员算错变体
  const readOnlyReason = useSessionStore((s) => s.activeSessionReadOnlyReason);
  // 委派跟踪只读态（T23）：活动会话 summary.readOnly（= delegationRole 'out'，
  // P1 唯一只读源）——输入区整体替换为只读占位，用户操作收敛到请求面板/验收流
  const trackingReadOnly = useSessionStore((s) =>
    s.activeSessionId == null
      ? false
      : (s.sessions.find((x) => x.id === s.activeSessionId)?.readOnly ?? false),
  );
  // sessions 未水合守卫（T24，T23 minor#2）：冷启动 activeSessionId 已恢复而
  // sessions 列表仍在拉取时 find 落空 → trackingReadOnly 误判 false，编辑面
  // 闪一帧可写窗口；loading 且列表为空期间渲染「加载中」占位，水合后按真实
  // readOnly 分支
  const sessionsHydrating =
    useSessionStore((s) => s.loading) && sessions.length === 0 && activeSessionId !== null;
  const inputFocusTick = useSessionStore((s) => s.inputFocusTick);

  // ── 远端模式（远端会话 · 步 1 任务 11，spec §7.6 / 预览定值 §9 第 5-7 项）──
  // 远端绑定会话渲染本地同款输入框：无工具按钮与文件导入（引用上下文到不了对端）、
  // 不解析菜单触发符（/ @ # 作为正文原样发送——store 与主进程已处理斜杠与引用）、
  // 占位按 gone → 本机过旧 → 离线 → 旧版 优先级判定（本机过旧且可 steer 时例外：可写）。
  // 判定数据 = 活动会话摘要 + hub 实时快照（useRemoteSessionHub 专用 hook：现取 + 订阅推送
  // + 聚焦刷新——不读 useHubStore，会话视图下不新鲜，Task 10 评审查出）。
  const activeSession = useSessionStore((s) =>
    s.activeSessionId !== null ? (s.sessions.find((x) => x.id === s.activeSessionId) ?? null) : null,
  );
  const remoteInfo = activeSession?.remote ?? null;
  const remoteMode = remoteInfo !== null;
  const remoteHub = useRemoteSessionHub(remoteInfo);
  // steer 降级通道可达（lib/remote-session 的 remoteSteerCapable——与 session.store 远端分支
  // 同一判定：关联非终态 out 任务且 hub ≥ 1.12）：不可直发也保持可写，消息走降级通道。
  // 不看自身协议版本（设计 A25）：本机过旧时同样可 steer——直发发不出去，补充指令仍送得到
  const steerPossible = remoteSteerCapable(activeSession, remoteHub.hubProtoVer);
  const remotePlaceholder = remoteInfo !== null ? resolveRemotePlaceholder(remoteInfo, remoteHub, steerPossible) : null;
  // 禁用只认 blocking 的那几种占位（steer 提示占位不禁用）
  const remoteBlocked = remotePlaceholder !== null && remotePlaceholder.blocking;

  // 观看登记（通道 session:setRemoteViewed，spec §7.5）：远端会话挂载即登记「正看着」
  // （主进程开 500ms 拉取同步），切换 / 卸载由 cleanup 解除；同一会话绑定补齐（remote
  // 从无到有）也触发。失败只 warn——登记是尽力而为的同步信号，不阻塞输入
  useEffect(() => {
    if (activeSessionId === null || !remoteMode) return undefined;
    const id = activeSessionId;
    void ipc.session.setRemoteViewed(id, true).catch((err: unknown) => {
      console.warn('[MentionInput] 远端会话观看登记失败', err);
    });
    return () => {
      void ipc.session.setRemoteViewed(id, false).catch((err: unknown) => {
        console.warn('[MentionInput] 远端会话观看登记解除失败', err);
      });
    };
  }, [activeSessionId, remoteMode]);

  // 工具条选择按钮触发信号（2026-11-05）：InputToolbar 五按钮 bump
  const mentionTrigger = useSessionStore((s) => s.mentionTrigger);
  // 按钮限定菜单的组：null=手动键入统一菜单（路径不变）
  const mentionScope = useSessionStore((s) => s.mentionScope);
  const openMentionScope = useSessionStore((s) => s.openMentionScope);
  const closeMentionScope = useSessionStore((s) => s.closeMentionScope);
  // 斜杠命令提示（spec §5.4）：成功 message 或失败 Error.message；下一次正常
  // 发消息时 store 自动置 null
  const commandHint = useSessionStore((s) => s.commandHint);
  // 命令执行中（按会话键控）：pending 期间显示进度提示并禁用发送（防压缩中
  // 并发开新回合破坏「摘要下轮生效」语义）
  const commandPending = useSessionStore((s) =>
    s.activeSessionId ? s.commandPendingBySession.get(s.activeSessionId) : undefined,
  );
  const pendingElapsed = useElapsedSeconds(commandPending !== undefined);
  const workspace = useWorkspaceStore((s) => s.getActive());
  const loadTasks = useTaskStore((s) => s.load);

  // ── 停止按钮（P2 停止切片，spec 2026-11-24 §8——会话级急停唯一入口）──
  // 显隐 = activeSessionId 在场 && 非只读 && useSessionRunning（任一流 streaming
  // 或周期未闭合）；只读跟踪会话输入区整体替换（上方分支）自然不在场。
  // 远端会话（任务 11）再加「对端在线」：对端回合一侧由对端停，主节点离线时
  // stopAll 到不了对端——主进程对远端绑定会话走 session.stop（Task 9）。
  // 本机协议过旧时不出（整分支终审修复波 S12）：session.stop 发不出去（引擎预检回
  // 「版本过旧」人话）——输入框为它留了 steer 降级路（设计 A25），按钮不该露出来让人
  // 点一个必败的操作。
  // Enter 仍是发送（不动现有按键处理）——停止不占用键盘路径。
  const [stopping, setStopping] = useState(false);
  const stopTimerRef = useRef<number | null>(null);
  const sessionRunning = useSessionRunning(activeSessionId);
  const stopVisible =
    activeSessionId !== null &&
    !readOnly &&
    sessionRunning &&
    (!remoteMode || (remoteHub.online && !remoteOwnTooOld(remoteHub.clientProtoVer)));

  const handleStop = (): void => {
    if (activeSessionId === null || stopping) return;
    setStopping(true);
    // 失败处理照旧 endCycle 退役前的 InputToolbar 样式：alert 透出已剥净的
    // message；停止中态不立即解除——归零复位或 5s 兜底二路其一
    ipc.session
      .stopAll(activeSessionId)
      .catch((err: unknown) =>
        alert(`停止失败：${err instanceof Error ? err.message : String(err)}`),
      );
    stopTimerRef.current = window.setTimeout(() => setStopping(false), STOP_FALLBACK_MS);
  };

  // 运行态归零（流终态 + 周期闭合 = 停止已生效的权威信号）→ 按钮隐藏并
  // 复位停止中态；兜底定时器一并清（不等 5s，也不留悬挂句柄）
  useEffect(() => {
    if (sessionRunning) return;
    setStopping(false);
    if (stopTimerRef.current !== null) {
      window.clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
    }
  }, [sessionRunning]);

  // 卸载清理兜底定时器（视图切换 / 组件卸载不留悬挂句柄）
  useEffect(() => {
    return () => {
      if (stopTimerRef.current !== null) {
        window.clearTimeout(stopTimerRef.current);
      }
    };
  }, []);

  // 新建会话成功（inputFocusTick 递增）→ 聚焦编辑面，⚡ 免弹窗直达后立即可输入
  useEffect(() => {
    if (inputFocusTick > 0) composerRef.current?.focus();
  }, [inputFocusTick]);

  // 会话级草稿（segments JSON 往返）：切换会话时保存当前 segments、恢复目标
  // 会话草稿（无则清空）——pill 与文字同权保留，v2「chips 不重建」取舍随
  // 三数组退役。草稿仓在模块级（composer-drafts）：视图切换卸载（MiddlePanel
  // 条件渲染）后重挂载仍能恢复（2026-11-19：切文件面板再回来草稿不丢）；
  // prevSessionRef 初始 null → 首挂载也走恢复分支（重挂载场景的唯一入口）。
  const prevSessionRef = useRef<string | null>(null);
  // segments 写穿镜像（RichComposer onSegmentsChange）：卸载存稿时 composerRef
  // 已被 React 置 null、getSegments 读不到 DOM——存稿一律读镜像
  const segsRef = useRef<ComposerSegment[]>([]);
  useEffect(() => {
    if (prevSessionRef.current === activeSessionId) return;
    // 菜单态复位仅会话切换需要（清陈旧 query/fileHits）；首挂载（含视图切换
    // 重挂载）跳过——同批挂载的 mentionTrigger 开菜单 effect 在其后运行，
    // 复位会把待开菜单一并关掉（2026-11-19 实测回归）
    if (prevSessionRef.current !== null) {
      saveChatDraft(prevSessionRef.current, segsRef.current);
      setMenuType(null);
      setQuery('');
      setScopeQuery('');
      setDrilledDir(null);
      closeMentionScope();
      // 跨 workspace 陈旧命中防闪现（终审 M1）：menuType 同步置 null 后文件 effect
      // 会跳过分支不清 fileHits；切会话时显式清空，下一次 @ 触发前菜单条件
      // (filteredMembers.length > 0 || fileHits.length > 0) 不会拿旧 ws 数据渲染
      fileSearchInFlightRef.current = false;
      fileIndexingRef.current = false;
      setFileHits([]);
      setFileTotalMatched(0);
      setFileTruncated(false);
      setFileIndexing(false);
      setTaskHits([]);
      setTaskTotalMatched(0);
      setTaskLoading(false);
      syncImageHint();
      // 发送失败提示说的是上一个会话的队长，不带到别的会话
      setSendError(null);
    }
    const next =
      activeSessionId !== null ? loadChatDraft(activeSessionId) : undefined;
    composerRef.current?.setSegments(draftToSegments(next));
    prevSessionRef.current = activeSessionId;
    // closeMentionScope 是 zustand store 初始化器里一次性创建的 action（引用
    // 恒定），列入依赖不改变本 effect 的触发次数
  }, [activeSessionId, closeMentionScope]);

  // 卸载存稿：视图切换（im → files 等）卸载 composer 前把当前会话内容落
  // 模块仓——cleanup 捕获卸载时刻的 activeSessionId；与上方切换 effect 在
  // 会话切换时对旧会话各存一次（同内容幂等，无竞争）。
  useEffect(() => {
    return () => {
      if (activeSessionId !== null) {
        saveChatDraft(activeSessionId, segsRef.current);
      }
    };
  }, [activeSessionId]);

  // @ 统一菜单与「文件」按钮限定菜单的文件检索（spec 2026-12-13 §4.5.1 + R2/R4）：
  //   - 手动 @ 空 query → searchNames(wsId, '', { limit: 8, channel: 'mention', rootOnly: true })
  //   - 手动 @ 非空 → debounce 200ms searchNames(wsId, trimmed, { limit: 8, channel: 'mention' })
  //   - 按钮「文件」模式 → 空立即发 / 非空 debounce 200ms；钻入目录时拆分为 dirPrefix + 相对查询
  //   - 仅在文件组实际激活时发起请求（点击「Agent」/「会话」按钮不误触发文件搜索）
  const workspaceId = workspace?.id;
  const activeDrilledDir =
    mentionScope === 'file' && drilledDir !== null && scopeQuery.startsWith(`${drilledDir}/`)
      ? drilledDir
      : null;
  const fileGroupActive =
    menuType === 'agent' && (mentionScope === null || mentionScope === 'file');

  useEffect(() => {
    const isIndexRefresh = indexReadyTick !== prevIndexReadyTickRef.current;
    prevIndexReadyTickRef.current = indexReadyTick;
    if (!fileGroupActive) {
      fileSearchSeqRef.current++;
      fileSearchInFlightRef.current = false;
      fileIndexingRef.current = false;
      setFileHits((prev) => (prev.length > 0 ? [] : prev));
      setFileTotalMatched(0);
      setFileTruncated(false);
      setFileIndexing(false);
      return;
    }
    if (!workspaceId) {
      fileSearchSeqRef.current++;
      fileSearchInFlightRef.current = false;
      fileIndexingRef.current = false;
      setFileIndexing(false);
      return;
    }
    const scoped = mentionScope === 'file';
    const fileLimit = scoped ? SCOPED_MENU_LIMIT : FILE_MENU_LIMIT;
    const searchQuery = scoped
      ? (activeDrilledDir !== null
          ? scopeQuery.slice(activeDrilledDir.length + 1)
          : scopeQuery
        ).trim()
      : query.trim();

    const opts: FileSearchOptions = {
      limit: fileLimit,
      channel: 'mention',
    };
    if (scoped && activeDrilledDir !== null) {
      opts.dirPrefix = activeDrilledDir;
    } else if (!scoped && searchQuery === '') {
      opts.rootOnly = true;
    }

    const runSearch = (): void => {
      const seq = ++fileSearchSeqRef.current;
      fileSearchInFlightRef.current = true;
      void ipc.file
        .searchNames(workspaceId, searchQuery, opts)
        .then((res) => {
          if (fileSearchSeqRef.current !== seq) return;
          fileSearchInFlightRef.current = false;
          const nextIndexing = res.indexing === true;
          fileIndexingRef.current = nextIndexing;
          const hits = res.hits.slice(0, fileLimit);
          setFileHits(hits);
          setFileTotalMatched(res.totalMatched ?? res.hits.length);
          setFileTruncated(res.truncated);
          setFileIndexing(nextIndexing);
        })
        .catch(() => {
          if (fileSearchSeqRef.current !== seq) return;
          fileSearchInFlightRef.current = false;
          fileIndexingRef.current = false;
          setFileHits((prev) => (prev.length > 0 ? [] : prev));
          setFileTotalMatched(0);
          setFileTruncated(false);
          setFileIndexing(false);
        });
    };

    if (searchQuery === '' || searchQuery.endsWith('/') || isIndexRefresh) {
      runSearch();
      return;
    }
    // 进入防抖窗即作废更早在途请求，防旧响应（如空 @ rootOnly）在防抖期间返回覆写结果
    fileSearchSeqRef.current++;
    fileSearchInFlightRef.current = false;
    const timer = setTimeout(runSearch, FILE_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [fileGroupActive, query, scopeQuery, workspaceId, mentionScope, activeDrilledDir, indexReadyTick]);

  // 文件索引冷启动自动补刷（spec §4.2.4 / Review Focus #3）：
  // 文件组激活且工作空间有效即急切订阅 file:indexReady，借助同步 ref 覆盖请求在途与 commit 前窗口；
  // 严格校验 e.workspaceId === workspaceId，忽略其他空间的就绪事件。
  useEffect(() => {
    if (!fileGroupActive || !workspaceId) return;
    const unsubscribe = ipc.file.onIndexReady?.((e) => {
      if (e.workspaceId !== workspaceId) return;
      if (fileSearchInFlightRef.current || fileIndexingRef.current) {
        setIndexReadyTick((n) => n + 1);
      }
    });
    return () => {
      unsubscribe?.();
      fileSearchInFlightRef.current = false;
      fileIndexingRef.current = false;
    };
  }, [fileGroupActive, workspaceId]);

  // 任务直查库（spec 2026-12-13 §4.3.2）：# 与「任务」按钮统一走 ipc.task.search，
  // 恒带可激活三态 + 看板来源（排除 dispatch 派发链）+ 排除归档；空查询立即发，非空 100ms 防抖。
  useEffect(() => {
    if (menuType !== 'task') {
      taskSearchSeqRef.current++;
      setTaskHits((prev) => (prev.length > 0 ? [] : prev));
      setTaskTotalMatched(0);
      setTaskLoading(false);
      return;
    }
    if (!workspaceId) {
      taskSearchSeqRef.current++;
      setTaskLoading(false);
      return;
    }
    const taskLimit = mentionScope === 'task' ? SCOPED_MENU_LIMIT : MENU_LIMIT;
    const trimmed = (mentionScope === 'task' ? scopeQuery : query).trim();
    const runSearch = (): void => {
      const seq = ++taskSearchSeqRef.current;
      setTaskLoading(true);
      void ipc.task
        .search({
          workspaceId,
          query: trimmed,
          statuses: [...MENU_STATUSES],
          origins: boardOrigins(),
          archived: 'exclude',
          limit: taskLimit,
        })
        .then((res) => {
          if (taskSearchSeqRef.current !== seq) return;
          setTaskHits(res.items);
          setTaskTotalMatched(res.totalMatched);
          setTaskLoading(false);
        })
        .catch(() => {
          if (taskSearchSeqRef.current !== seq) return;
          setTaskHits((prev) => (prev.length > 0 ? [] : prev));
          setTaskTotalMatched(0);
          setTaskLoading(false);
        });
    };
    if (trimmed === '') {
      runSearch();
      return;
    }
    // 进入防抖窗即作废更早在途请求，防旧响应在 100ms 防抖期间返回覆写 taskHits 或提前结束 loading
    taskSearchSeqRef.current++;
    setTaskLoading(true);
    const timer = setTimeout(runSearch, TASK_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [menuType, query, scopeQuery, workspaceId, mentionScope]);

  // 钻入目录后将焦点与光标落到搜索框末尾（含手动 @ 含空格目录平滑切入场景）
  useEffect(() => {
    if (mentionScope !== 'file' || drilledDir === null) return;
    const el = scopeSearchRef.current;
    if (!el) return;
    el.focus();
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, [mentionScope, drilledDir]);

  // IM 视图挂载水合 task.store：MessageList 的 dispatchTaskById 与 RoomList 的
  // taskRunningSessionIds 在首屏落 IM 视图时依赖此加载，保留不删
  useEffect(() => {
    if (workspace) void loadTasks(workspace.id);
  }, [workspace, loadTasks]);

  // 技能组清单的取数（带序号闸：旧响应不覆写新响应）。按活动 ws 拉取并滤停用插件行（矩阵 C4：
  // / 引用入口 = 全熄语义——停用插件的 skill 不进菜单；无 ws 语境退化为不标注不过滤）。
  // 挂载 / 切工作空间照旧拉一次（下面第一个 effect）；选择类菜单打开时（menuType === 'command'——
  // / 菜单与「技能」按钮限定菜单共用这个类型）再后台重拉一次、先渲染缓存、结果到了再对齐（研发
  // 红线 ③「打开时无条件后台刷新」，SessionLauncher 的先例）——此前只在挂载时拉一次，会话里经
  // install_skill 装好并挂载的新技能同一个会话里 / 不到（验收缺陷 D1；终审修复波 2026-12-23）。
  // 只替换 skillItems 这一个列表状态，不碰编辑器 DOM、焦点、光标与输入法组字状态。
  const skillListSeqRef = useRef(0);
  const loadSkillItems = useCallback((wsId: string | undefined): void => {
    const seq = ++skillListSeqRef.current;
    void ipc.resource
      .list({ type: 'skill', workspaceId: wsId })
      .then((items) => {
        if (skillListSeqRef.current !== seq) return;
        setSkillItems(
          items
            .filter((i) => i.installed && !i.pluginDisabled)
            .map((i) => ({ slug: i.slug, name: i.name })),
        );
      })
      .catch(() => {});
  }, []);

  // / 菜单数据接线：命令组 + 技能组并行拉取缓存（不走 store——store 的
  // typeFilter 是资源库页面的 tab 全局态，此处需要固定 { type: 'skill' } 视图）
  useEffect(() => {
    void ipc.session.listCommands().then(setCommands).catch(() => {});
    loadSkillItems(workspace?.id);
  }, [workspace?.id, loadSkillItems]);

  // 选择类菜单打开时无条件后台重拉（研发红线 ③）。detectTrigger 每次输入都 setMenuType('command')，
  // 同值时 React 不重渲染——菜单开着继续键入不会重复触发；关掉再开才触发下一次
  useEffect(() => {
    if (menuType !== 'command') return;
    loadSkillItems(workspace?.id);
  }, [menuType, workspace?.id, loadSkillItems]);

  // 生效过滤词（2026-11-05 双路定案）：手动路径消费编辑器 query（键入即过滤）；
  // 按钮限定菜单消费菜单内搜索框的 scopeQuery
  const effQuery = mentionScope === null ? query : scopeQuery;

  // 成员在线判定与 MembersPanel 同源，一律经 lib/member-status：lastRunning 是用户的最近运行意图，
  // 但所属插件在本工作空间停用的成员被挂起后仍保留 lastRunning = true——它们不可用，不进 @ 菜单
  // （选择类界面不列不可用的插件智能体，插件总闸 R6）。
  // 全组统一经 fuzzyFilterRecords 做跳字/多词打分并输出精确 totalMatched。
  const agentResult =
    menuType === 'agent'
      ? fuzzyFilterRecords(
          members.filter((m) => isMemberOnline(m)),
          effQuery,
          AGENT_SEARCH_FIELDS,
          { limit: mentionScope === 'agent' ? SCOPED_MENU_LIMIT : MENU_LIMIT },
        )
      : { items: [] as SessionMemberInfo[], totalMatched: 0 };

  const commandResult =
    menuType === 'command'
      ? fuzzyFilterRecords(commands, effQuery, COMMAND_SEARCH_FIELDS, {
          limit: COMMAND_MENU_LIMIT,
        })
      : { items: [] as Array<{ name: string; description: string }>, totalMatched: 0 };

  const skillResult =
    menuType === 'command'
      ? fuzzyFilterRecords(skillItems, effQuery, SKILL_SEARCH_FIELDS, {
          limit: mentionScope === 'skill' ? SCOPED_MENU_LIMIT : COMMAND_MENU_LIMIT,
        })
      : { items: [] as Array<{ slug: string; name: string }>, totalMatched: 0 };

  // @ 菜单会话组（跨会话引用 spec 2026-09-30 §5；2026-12-13 修复按钮模式误用 query 导致过滤失效）：
  //   - 排除当前会话（读自己无意义）
  //   - 消费 effQuery，经 fuzzyFilterRecords 支持跳词与多词无序（平手保持 sessions 原序）
  const sessionResult =
    menuType === 'agent'
      ? fuzzyFilterRecords(
          sessions.filter((s) => s.id !== activeSessionId),
          effQuery,
          SESSION_SEARCH_FIELDS,
          { limit: mentionScope === 'session' ? SCOPED_MENU_LIMIT : SESSION_MENU_LIMIT },
        )
      : { items: [] as SessionSummary[], totalMatched: 0 };

  /**
   * 光标前缀触发检测（RichComposer onInputText 的 beforeCaret——pill 已折叠
   * 为单空格、剥 ZWSP）：/ 接命令与技能局部 / @ 接 slug 与文件路径局部
   * （统一菜单）/ # 接 T-数字局部。三触发同用空白前缀锚定 `(?:^|\s)`
   * （v3.1：句中 / 与 @/# 对称触发，主机反馈）——pill 折叠空格天然充当
   * 前导空白，pill 之后同样可触发。
   */
  const detectTrigger = (before: string): void => {
    // 命令分支在最前并短路返回（Task 8 教训：新分支不短路会落入后续 else
    // 清空 menuType）。空白前缀锚定：仅行首或空白后的 / 触发——无空白前导
    // 的 /（路径 src/文件、24/7、and/or、URL）不命中；'//' 转义（第二个 /
    // 不在 [^\s/] 字符集）不命中，strip 语义在 session.store.sendMessage，
    // 菜单不越权。字符集 [^\s/]——支持中文命令/技能名过滤。命令整串拦截
    // 语义不受影响：store 侧只拦纯命令 body（/^\/([A-Za-z0-9-]+)\s*$/），
    // 句中选命令 pill 序列化为混排正文按普通消息发送（spec §3）。
    const cmdMatch = before.match(/(?:^|\s)\/([^\s/]*)$/);
    // 字符集 [^\s#]（非空白且非 #）——支持中文 agent 名过滤，含 '/' 是
    // 统一菜单的前置条件（selectFile 复插 @路径 局部）
    const atMatch = before.match(/(?:^|\s)@([^\s#]*)$/);
    // 字符集 [^\s@]（非空白且非 @）——支持中文任务标题过滤
    const taskMatch = before.match(/(?:^|\s)#([^\s@]*)$/);
    // 优先级 cmd > at > task（cmd 命中即短路——Task 8 教训：新分支不短路会
    // 落入后续 else 清空 menuType）
    let next: MenuKind | null = null;
    let q = '';
    if (cmdMatch) {
      next = 'command';
      q = cmdMatch[1] ?? '';
    } else if (atMatch) {
      next = 'agent';
      q = atMatch[1] ?? '';
    } else if (taskMatch) {
      next = 'task';
      q = taskMatch[1] ?? '';
    }
    setMenuType(next);
    setQuery(q);
    // scope 生命周期（2026-11-05）：触发符消失或菜单类型失配（scope=agent 却
    // 键入 #）→ 结束限定；同菜单类型（含 scope=skill 的 /）保留——按钮限定
    // 期间的键入过滤不误杀。工具条触发路径：bump 已置 scope，insertTextAtEnd
    // 派发本函数走同类型分支，scope 保留到菜单自然关闭。
    if (mentionScope !== null && (next === null || SCOPE_MENU_TYPE[mentionScope] !== next)) {
      closeMentionScope();
      setDrilledDir(null);
    }
    // 能力提示行随 pill 增删刷新：input 事件 + RichComposer removePill 的补发
    // onInputText 都汇入此处（pill 删除无原生 input 事件——RichComposer 侧补发）
    syncImageHint();
  };

  /**
   * 能力提示行数据源：编辑器内是否存在 image pill。仅在值变化时 setState
   * （同值 bail out——不给每次键入加渲染）。pill 变更点（粘贴插入 / @ 选择 /
   * 发送清空 / 失败恢复 / 草稿切换 / input 补发）统一调本函数。
   */
  const syncImageHint = (): void => {
    const has = (composerRef.current?.getSegments() ?? []).some(
      (s) => s.type === 'pill' && s.kind === 'image',
    );
    setHasImagePill((prev) => (prev === has ? prev : has));
  };

  /** 内联图片提示（transient：超时自动消失；新提示覆盖旧计时器） */
  const showImageHint = (kind: 'warn' | 'error', msg: string): void => {
    setImageHint({ kind, msg });
    if (imageHintTimerRef.current !== null) window.clearTimeout(imageHintTimerRef.current);
    imageHintTimerRef.current = window.setTimeout(() => setImageHint(null), IMAGE_HINT_TIMEOUT_MS);
  };

  useEffect(
    () => () => {
      if (imageHintTimerRef.current !== null) window.clearTimeout(imageHintTimerRef.current);
    },
    [],
  );

  /** 当前编辑器内 image pill 数（上限拦截判定） */
  const countImagePills = (): number =>
    (composerRef.current?.getSegments() ?? []).filter(
      (s) => s.type === 'pill' && s.kind === 'image',
    ).length;

  /**
   * 粘贴/拖入图片管线（spec §5/§10）：上限拦截（编辑器内 image pill 现值 +
   * 新增 ≤6）→ 逐张 downscale → asset:saveImage → insertPill（粘贴无触发
   * 局部，replaceLen 0）。任一张失败：内联 error 提示 + 不插 pill，其余张
   * 继续（spec §11：输入不受影响）。逐张 await 串行保插入顺序与粘贴一致。
   * 上限判定每轮迭代两查（Task 9 fold-in b）——downscale 前快查（已满即拒，
   * 零无谓开销）+ insertPill 前权威复查：两批并发粘贴在途时快查各见余量，
   * 唯有插入点现值判定能拦住跨批的第 7 张（输家浪费一次 downscale，可接受）。
   */
  const handlePasteImages = async (files: File[]): Promise<void> => {
    if (countImagePills() >= IMAGE_PER_MESSAGE_CAP) {
      showImageHint('warn', `最多 ${IMAGE_PER_MESSAGE_CAP} 张图片`);
      return;
    }
    for (const file of files) {
      if (countImagePills() >= IMAGE_PER_MESSAGE_CAP) {
        showImageHint('warn', `最多 ${IMAGE_PER_MESSAGE_CAP} 张图片`);
        break;
      }
      try {
        const img = await downscaleImage(file);
        if (!workspaceId) return;
        const { path } = await ipc.asset.saveImage(workspaceId, img.data, img.ext);
        // 权威复查：await 让出期间并发批次可能已把 pill 数推到上限
        if (countImagePills() >= IMAGE_PER_MESSAGE_CAP) {
          showImageHint('warn', `最多 ${IMAGE_PER_MESSAGE_CAP} 张图片`);
          break;
        }
        composerRef.current?.insertPill(makeImagePill(path, img.w, img.h, file.name), 0);
        syncImageHint();
      } catch (err) {
        showImageHint('error', err instanceof Error ? err.message : String(err));
      }
    }
  };

  /**
   * 外部文件导入管线（2026-11-05 预览方案 A/C；📎 按钮 / 文件菜单固定条目 /
   * 拖拽三入口共用）：图片扩展名分流进 handlePasteImages（降采样 + saveImage
   * 的 image pill 通道），其余 asset:importFile 复制进 imports/ 后插 file pill
   * （id=相对路径进 body `@路径` 与 context.files；label=文件名仅显示——序列
   * 化契约见 composer-segments）。逐张 await 串行保插入顺序；单张失败内联
   * 提示不中断其余（与图片管线 spec §11 同语义）。
   */
  const importExternalFiles = async (files: File[]): Promise<void> => {
    const images = files.filter((f) => IMAGE_EXT_RE.test(f.name));
    const others = files.filter((f) => !IMAGE_EXT_RE.test(f.name));
    if (images.length > 0) await handlePasteImages(images);
    for (const f of others) {
      try {
        if (f.size > IMPORT_MAX_BYTES) {
          showImageHint('warn', `「${f.name}」超过 64MB 上限，未导入`);
          continue;
        }
        if (!workspaceId) return;
        const data = new Uint8Array(await f.arrayBuffer());
        const { path } = await ipc.asset.importFile(workspaceId, data, f.name);
        resetIfDirtyEmpty();
        composerRef.current?.insertPill({ type: 'pill', kind: 'file', id: path, label: f.name }, 0);
        composerRef.current?.focus();
        syncImageHint();
      } catch (err) {
        showImageHint('error', `「${f.name}」导入失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  // 系统文件选择器入口（hidden input，多选；change 后复位 value 允许重选同文件）
  const fileInputRef = useRef<HTMLInputElement>(null);
  const openImportPicker = (): void => {
    if (!activeSessionId || readOnly) return;
    fileInputRef.current?.click();
  };
  const handleImportChange = (e: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    void importExternalFiles(files);
  };

  // 拖拽悬停态（2026-11-05 预览 ③ 卡B）：dragenter/leave 计数法防子元素抖动；
  // drop/dragend 复位。overlay 置 pointer-events-none——drop 事件仍落在编辑器
  // （RichComposer onDropFiles 管线），此处只管视觉
  const [dragOver, setDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const hasFiles = (dt: DataTransfer | null): boolean =>
    dt !== null && Array.from(dt.types).includes('Files');
  const endDragVisual = (): void => {
    dragDepthRef.current = 0;
    setDragOver(false);
  };

  // 工具条选择按钮触发（2026-11-05；零文本侵入 + 一次性信号 + 菜单内搜索）：
  // mentionTrigger 变更 → 复位搜索词 + 直接置对应菜单类型（mentionScope 已由
  // bump 同步置位），消费完立即 consumeMentionTrigger 清空——否则面板切走时
  // 组件卸载、信号滞留 store，切回会话重挂载时 effect 在 mount 再消费同一
  // 信号 → 菜单自动弹出（实测 bug 3）。焦点不抢编辑器：菜单内搜索框
  // （autoFocus）承接，输入即过滤；键盘闭环在搜索框 onKeyDown。旧菜单让位
  // 语义保留：跨类型 bump 直接覆盖 menuType。
  useEffect(() => {
    if (mentionTrigger === null) return;
    setScopeQuery('');
    setDrilledDir(null);
    setMenuType(SCOPE_MENU_TYPE[mentionTrigger.kind]);
    useSessionStore.getState().consumeMentionTrigger();
  }, [mentionTrigger]);

  // 卸载（面板切走）时菜单随之消亡：清 scope，防工具条高亮与重挂载后限定态
  // 残留（触发信号已被上面的消费语义清空，无需此处处理）
  useEffect(() => {
    return () => {
      useSessionStore.getState().closeMentionScope();
    };
  }, []);

  /**
   * 菜单选择统一形：把光标前的触发局部（sigil + 查询词，共
   * `1 + query.length` 字符）替换为原子 pill。insertPill 是静默的（不触发
   * onInputText）——必须显式关菜单清 query，并同步能力提示行。
   */
  /**
   * 程序化插入前的脏 DOM 守门（实测 bug 4）：输入过再清空后 Chromium 常残留
   * <br>/空节点，末尾追加型插入（按钮选中/导入）会落在残留节点后 = 跳行。
   * segments 为空（无 pill 无正文）时先复位纯净再追加。输入路径的自愈在
   * RichComposer handleInput（placeholder 回归同源问题）。
   */
  const resetIfDirtyEmpty = (): void => {
    const segs = composerRef.current?.getSegments() ?? [];
    const hasContent = segs.some((s) => s.type === 'pill' || (s.type === 'text' && s.text.trim() !== ''));
    if (!hasContent) composerRef.current?.clear();
  };

  const selectWithPill = (pill: Omit<PillSeg, 'type'>): void => {
    if (mentionScope !== null) {
      // 按钮限定菜单：输入框无触发符局部可替换——pill 追加到末尾（按钮流无
      // 用户光标上下文，末尾追加最可预期；replaceLen 0 = 不吞任何正文）
      resetIfDirtyEmpty();
      composerRef.current?.moveCaretToEnd();
      composerRef.current?.insertPill({ type: 'pill', ...pill }, 0);
    } else {
      composerRef.current?.insertPill({ type: 'pill', ...pill }, 1 + query.length);
    }
    // 菜单 button 的 mousedown 偷走焦点（v2.11.1 insertMention 同款问题）——
    // 选择后显式恢复，否则键盘输入落空。insertPill 已设好 selection，focus
    // 保留元素内既有选区；手动路径勿用 moveCaretToEnd——中段插入场景会错跳末尾
    composerRef.current?.focus();
    setMenuType(null);
    setQuery('');
    setScopeQuery('');
    setDrilledDir(null);
    closeMentionScope();
    syncImageHint();
  };

  const selectMember = (m: SessionMemberInfo): void => {
    selectWithPill({ kind: 'agent', id: m.instanceId, label: m.agentName });
  };

  const selectTask = (t: Pick<TaskSearchHit, 'id' | 'title'>): void => {
    selectWithPill({ kind: 'task', id: t.id, label: t.title });
  };

  const selectCommand = (name: string): void => {
    selectWithPill({ kind: 'command', id: name, label: name });
  };

  /** 技能选择：skill pill 不进正文（展开块由主进程 context-expander 注入） */
  const selectSkill = (s: { slug: string; name: string }): void => {
    selectWithPill({ kind: 'skill', id: s.slug, label: s.name });
  };

  /**
   * 文件夹选择（spec 2026-12-13 §4.4.1 / §4.5.1）：
   * 点击目录行主体或 Enter / Tab 直接插入 folder pill（归一化去尾斜杠）。
   */
  const selectFolder = (f: SearchHit): void => {
    const clean = normalizeFolderPath(f.path);
    if (clean === '') return;
    selectWithPill({ kind: 'folder', id: clean, label: clean });
  };

  /**
   * 文件选择：与 agent 同形（id = 文件路径）；图片扩展名分流进 image 通道
   * （spec §5）。选择时只有路径没有 File——renderer 无法解码取真实尺寸，
   * 落 2048×2048 上界哨兵：sanitize 要求正整数 w/h，2048 是降采样上限，
   * token 估算（⌈2048²/750⌉ = 5593）只会高估不会漏算，LLM 侧拿到的是真图。
   * 已知取舍：@ 图片估算偏保守，Task 9/final review 可评估主进程 expand 时
   * 重读真实尺寸的方案。
   */
  const selectFile = (f: SearchHit): void => {
    if (IMAGE_EXT_RE.test(f.path)) {
      if (countImagePills() >= IMAGE_PER_MESSAGE_CAP) {
        showImageHint('warn', `最多 ${IMAGE_PER_MESSAGE_CAP} 张图片`);
        setMenuType(null);
        setQuery('');
        setScopeQuery('');
        setDrilledDir(null);
        closeMentionScope();
        return;
      }
      selectWithPill(makeImagePill(f.path, IMAGE_MAX_EDGE, IMAGE_MAX_EDGE, f.path));
      return;
    }
    selectWithPill({ kind: 'file', id: f.path, label: f.path });
  };

  /**
   * 目录钻入（spec 2026-12-13 §4.5.1 + R1 / R4）：
   *   - 按钮「文件」模式：记录 drilledDir 并设 scopeQuery=`${dir}/`，后续输入自动拆分 dirPrefix；
   *   - 手动 @ 模式（路径含空白或 `#`，如「需求文档/ERP 二期」「docs/c#」）：静默删掉光标前 `@query`
   *     局部文本并平滑切入 mentionScope='file' + drilledDir，防止空白或 `#` 破坏行内触发正则（R1）；
   *   - 手动 @ 模式（无空白且无 `#`）：就地替换为 `@dir/`，菜单保持打开。
   */
  const drillIntoDir = (rawPath: string): void => {
    const clean = normalizeFolderPath(rawPath);
    if (clean === '') return;
    const next = `${clean}/`;
    if (mentionScope === 'file') {
      setDrilledDir(clean);
      setScopeQuery(next);
      scopeSearchRef.current?.focus();
      return;
    }
    if (/[\s#]/.test(clean)) {
      composerRef.current?.deleteBeforeCaret(1 + query.length);
      setQuery('');
      setDrilledDir(clean);
      setScopeQuery(next);
      setMenuType('agent');
      openMentionScope('file');
      return;
    }
    composerRef.current?.replaceBeforeCaret(1 + query.length, `@${next}`);
    composerRef.current?.focus();
  };

  /** 按菜单类型聚合的原始条目（scope 过滤前；三分支就地填充） */
  const rawEntries: MenuEntry[] = [];
  if (menuType === 'agent') {
    for (const m of agentResult.items) {
      rawEntries.push({
        key: `agent:${m.instanceId}`,
        group: 'agent',
        primary: m.agentName,
        iconEmoji: m.iconEmoji ?? undefined,
        select: () => selectMember(m),
      });
    }
    for (const f of fileHits) {
      rawEntries.push({
        key: `file:${f.path}`,
        group: 'file',
        primary: f.path,
        image: !f.isDirectory && IMAGE_EXT_RE.test(f.path),
        isDirectory: f.isDirectory,
        select: () => (f.isDirectory ? selectFolder(f) : selectFile(f)),
        drill: f.isDirectory ? () => drillIntoDir(f.path) : undefined,
      });
    }
    // 会话组追加在 file 之后（spec agent → file → session 顺序）——
    // 选 session pill 走 selectWithPill，复用 replaceLen 局部替换 + focus 恢复
    for (const s of sessionResult.items) {
      rawEntries.push({
        key: `session:${s.id}`,
        group: 'session',
        primary: s.title,
        select: () => selectWithPill({ kind: 'session', id: s.id, label: s.title }),
      });
    }
  } else if (menuType === 'task') {
    for (const t of taskHits) {
      rawEntries.push({
        key: `task:${t.id}`,
        group: 'task',
        primary: `#${t.id} · ${t.title}`,
        select: () => selectTask(t),
      });
    }
  } else if (menuType === 'command') {
    for (const c of commandResult.items) {
      rawEntries.push({
        key: `command:${c.name}`,
        group: 'command',
        primary: `/${c.name}`,
        secondary: c.description,
        select: () => selectCommand(c.name),
      });
    }
    for (const s of skillResult.items) {
      rawEntries.push({ key: `skill:${s.slug}`, group: 'skill', primary: s.name, select: () => selectSkill(s) });
    }
  }
  // 工具条按钮限定（2026-11-05 预览合同「一个按钮一件事」）：scope 非空 →
  // 过滤至单组；手动键入（scope=null）统一菜单不变。渲染与键盘导航消费过滤后序列
  const menuEntries: MenuEntry[] =
    mentionScope === null ? rawEntries : rawEntries.filter((e) => e.group === mentionScope);

  /** 当前菜单截断未展示条数（非 truncated 正常超限时底部给出中性提示，spec §4.5.1） */
  const remainingCount = (() => {
    const groupRemaining = (group: MenuGroup): number => {
      switch (group) {
        case 'agent':
          return Math.max(0, agentResult.totalMatched - agentResult.items.length);
        case 'file':
          return fileTruncated || fileHits.length === 0
            ? 0
            : Math.max(0, fileTotalMatched - fileHits.length);
        case 'session':
          return Math.max(0, sessionResult.totalMatched - sessionResult.items.length);
        case 'task':
          return taskLoading || taskHits.length === 0
            ? 0
            : Math.max(0, taskTotalMatched - taskHits.length);
        case 'command':
          return Math.max(0, commandResult.totalMatched - commandResult.items.length);
        case 'skill':
          return Math.max(0, skillResult.totalMatched - skillResult.items.length);
      }
    };
    if (mentionScope !== null) return groupRemaining(mentionScope);
    if (menuType === 'agent') {
      return groupRemaining('agent') + groupRemaining('file') + groupRemaining('session');
    }
    if (menuType === 'task') return groupRemaining('task');
    if (menuType === 'command') return groupRemaining('command') + groupRemaining('skill');
    return 0;
  })();

  const showFileIndexing = fileGroupActive && fileIndexing;
  const showTaskLoading = menuType === 'task' && taskLoading;
  const showFileTruncatedWarn = fileGroupActive && fileTruncated && menuEntries.length > 0;

  // 文件限定菜单底部固定「从电脑导入…」条目（预览 ② 卡3：不随 query 过滤隐藏，
  // 分隔线隔开）。刻意不进 menuEntries：键盘导航圈保持纯数据条目，导入是动作
  // 入口（该按钮自身可 Tab 聚焦，鼠标为主路径）
  const pinnedImportVisible = mentionScope === 'file' && menuType === 'agent';
  // 空态行分路（预览 ② 卡2 + 菜单内搜索）：搜索词非空且零命中 → 「无匹配」
  // （有数据但关键词不中）；搜索词空 → 组空态（真的没有数据）。
  // 异步在途（fileIndexing / taskLoading）期间抑制空态，展示加载提示不误报。
  const scopedEmptyHint = (() => {
    if (mentionScope === null) return null;
    if (mentionScope === 'file') {
      if (fileHits.length > 0 || fileIndexing) return null;
      const q = (activeDrilledDir !== null
        ? scopeQuery.slice(activeDrilledDir.length + 1)
        : scopeQuery
      ).trim();
      // 遍历预算耗尽时「无匹配」是未扫描完的结论，必须换措辞（2026-11-11 方案 C）
      if (fileTruncated) {
        return {
          p1: q === '' ? '文件过多，本次仅扫描了部分目录' : `未在已扫描范围内找到「${q}」`,
          p2: '扫描已达上限，请输入更具体的关键词',
        };
      }
      if (q === '') {
        return activeDrilledDir !== null
          ? { p1: '该目录下暂无文件', p2: '退格可返回全部文件' }
          : SCOPE_EMPTY.file;
      }
      return noMatchHint(q);
    }
    if (mentionScope === 'task' && taskLoading) return null;
    if (menuEntries.length > 0) return null;
    const q = scopeQuery.trim();
    return q === '' ? SCOPE_EMPTY[mentionScope] : noMatchHint(q);
  })();
  const menuOpen =
    menuEntries.length > 0 ||
    scopedEmptyHint !== null ||
    pinnedImportVisible ||
    showFileIndexing ||
    showTaskLoading;
  // 文件命中异步到达会缩列表：clamp 防越界（高亮粘到末条）
  const activeIdx = menuEntries.length === 0 ? 0 : Math.min(activeIndex, menuEntries.length - 1);

  /** 菜单组头文案（预览定值：文件/文件夹组钻入态为 `${drilledDir} 内`，默认「引用文件 / 文件夹」） */
  const groupHeaderLabel = (group: MenuGroup): string =>
    group === 'file' && activeDrilledDir !== null ? `${activeDrilledDir} 内` : GROUP_LABEL[group];

  // 过滤词/菜单类型/钻入目录变化 → 高亮回顶（新序列语义上已是另一份列表）
  useEffect(() => {
    setActiveIndex(0);
  }, [menuType, query, scopeQuery, drilledDir]);

  // 高亮项滚入视野（jsdom 无 scrollIntoView——optional call 守卫）
  useEffect(() => {
    menuListRef.current
      ?.querySelector<HTMLElement>('[data-active="1"]')
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIdx, menuOpen]);

  const selectActive = (): void => {
    menuEntries[activeIdx]?.select();
  };

  /** RichComposer onNavigate 裁决：菜单开且有条目 = ↑↓ 移动 / Tab 选中 / ArrowRight 钻入目录，否则放行编辑器默认 */
  const handleNavigate = (key: 'ArrowUp' | 'ArrowDown' | 'Tab' | 'ArrowRight'): boolean => {
    if (!menuOpen || menuEntries.length === 0) return false;
    if (key === 'ArrowRight') {
      const active = menuEntries[activeIdx];
      if (active?.isDirectory && active.drill) {
        active.drill();
        return true;
      }
      return false;
    }
    if (key === 'Tab') {
      selectActive();
      return true;
    }
    const len = menuEntries.length;
    setActiveIndex(key === 'ArrowDown' ? (activeIdx + 1) % len : (activeIdx - 1 + len) % len);
    return true;
  };

  /**
   * 菜单内搜索框键盘闭环（2026-11-05 用户定案；2026-12-13 Task 11 补充 ArrowRight 钻入）：
   * ↑↓ 循环高亮 / 光标在末 ArrowRight 钻入目录 / Enter·Tab 选中 / Esc 关闭并焦点交还编辑器。
   * IME 组字期不误触发（isComposing 守卫）。
   */
  const handleScopeSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const len = menuEntries.length;
      if (len === 0) return;
      setActiveIndex(e.key === 'ArrowDown' ? (activeIdx + 1) % len : (activeIdx - 1 + len) % len);
      return;
    }
    if (
      e.key === 'ArrowRight' &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      e.currentTarget.selectionStart === e.currentTarget.value.length &&
      e.currentTarget.selectionEnd === e.currentTarget.value.length
    ) {
      const active = menuEntries[activeIdx];
      if (active?.isDirectory && active.drill) {
        e.preventDefault();
        active.drill();
        return;
      }
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      selectActive();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      setMenuType(null);
      setQuery('');
      setScopeQuery('');
      setDrilledDir(null);
      closeMentionScope();
      composerRef.current?.focus();
    }
  };

  const handleSend = async (): Promise<void> => {
    // 发送前快照（失败恢复用）+ 序列化三参（body/mentions/context——
    // IPC 形状与 v2.11 完全一致，主进程零感知）
    const segs = composerRef.current?.getSegments() ?? [];
    const payload = serializeSegments(segs);
    const trimmed = payload.body.trim();
    // 空 body + context 是合法消息（spec §7.1：skill 正文即 prompt）
    const hasContext = !!payload.context;
    if ((!trimmed && !hasContext) || !activeSessionId) return;
    // 命令执行中（如 /compact 的 LLM 摘要调用）禁发——并发开新回合会破坏
    // 「摘要下轮生效」语义；pending 提示条已向用户说明原因
    if (commandPending !== undefined) return;
    // 发送失败提示随这一次发送清掉（与 commandHint 同一清理点：真正发出的那次发送——空正文 /
    // 命令执行中的 Enter 不是发送，不清）；这一次若再失败，下方 catch 换成新的原因
    setSendError(null);
    composerRef.current?.clear();
    syncImageHint();
    setMenuType(null);
    setQuery('');
    setScopeQuery('');
    setDrilledDir(null);
    closeMentionScope();
    try {
      await sendMessage(trimmed, payload.mentions, payload.context);
      await loadSessions();
      // 发送成功 → 草稿随之失效（不删则重挂载会回潮已发出的内容）
      clearChatDraft(activeSessionId);
    } catch (err) {
      // 发送失败恢复：pill 原位 + 正文保留（setSegments 快照），用户可修改后重发。
      // 原因逐字显示在输入框正上方（任何发送失败——含主进程因队长 / 被 @ 的成员所属插件
      // 在本工作空间已停用而拒绝；ipcErrorMessage 对已剥过前缀的文案幂等）
      composerRef.current?.setSegments(segs);
      syncImageHint();
      setSendError({ sessionId: activeSessionId, message: ipcErrorMessage(err) });
    }
  };

  return (
    <div className="pointer-events-none relative shrink-0 bg-gradient-to-b from-canvas/70 to-canvas/90 pt-4 pb-4">
      <div data-testid="composer-column" className="pointer-events-auto relative mx-auto w-[72%]">
      {/* 统一菜单（@ = agent+文件 / # = 任务 / = 命令+技能）：跨组扁平序列，
          组头分隔；键盘高亮 data-active，hover 同步索引 */}
      {menuOpen && (
        <div
          ref={menuListRef}
          className="absolute bottom-full left-0 right-0 mb-2 border border-subtle bg-surface-1 rounded-lg shadow-lg py-1 max-h-48 overflow-auto z-50"
        >
          {mentionScope !== null && (
            <div className="px-2.5 py-1.5 border-b border-subtle sticky top-0 bg-surface-1">
              <input
                ref={scopeSearchRef}
                autoFocus
                data-testid="scope-search"
                type="text"
                value={scopeQuery}
                onChange={(e) => {
                  const val = e.target.value;
                  setScopeQuery(val);
                  if (drilledDir !== null && !val.startsWith(`${drilledDir}/`)) {
                    setDrilledDir(null);
                  }
                }}
                onKeyDown={handleScopeSearchKeyDown}
                placeholder={SCOPE_SEARCH_PLACEHOLDER[mentionScope]}
                aria-label={SCOPE_SEARCH_PLACEHOLDER[mentionScope]}
                className="w-full text-sm bg-surface-2 border border-subtle rounded px-2 py-1.5 text-primary placeholder:text-tertiary focus:outline-none focus:border-focus"
              />
            </div>
          )}
          {scopedEmptyHint !== null && mentionScope !== null && (
            <Fragment>
              <div className="px-3 py-1 text-xs text-tertiary">{groupHeaderLabel(mentionScope)}</div>
              <div className="px-3 py-1.5 text-sm text-secondary">{scopedEmptyHint.p1}</div>
              <div className="px-3 pb-2 pl-10 -mt-1 text-xs text-tertiary">{scopedEmptyHint.p2}</div>
            </Fragment>
          )}
          {menuEntries.map((entry, i) => {
            const isActive = i === activeIdx;
            return (
              <Fragment key={entry.key}>
                {(i === 0 || menuEntries[i - 1]?.group !== entry.group) && (
                  <div className="px-3 py-1 text-xs text-tertiary">
                    {groupHeaderLabel(entry.group)}
                  </div>
                )}
                {entry.isDirectory ? (
                  // 目录行双动作（Task 9 已批准预览定值）：外层容器承载行级底色与 hover，
                  // 内部两个兄弟 <button> 分别负责「选中插入 folder pill」与「进入 → 钻入目录」，
                  // 避免 button 嵌套 button 的非法 HTML 与无障碍缺陷
                  <div
                    data-active={isActive ? '1' : undefined}
                    onClick={entry.select}
                    onMouseEnter={() => setActiveIndex(i)}
                    className={`w-full text-left px-3 py-2 text-sm hover:bg-surface-3 flex items-center gap-2 cursor-pointer${
                      isActive ? ' bg-surface-active' : ''
                    }`}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        entry.select();
                      }}
                      className="flex-1 min-w-0 flex items-center gap-2 text-left"
                    >
                      <Folder
                        size={12}
                        strokeWidth={1.75}
                        aria-hidden
                        className="shrink-0 text-icon-folder"
                      />
                      <span className="flex-1 min-w-0 truncate text-icon-folder font-medium">
                        {entry.primary}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        entry.drill?.();
                      }}
                      aria-label={`进入目录 ${entry.primary}`}
                      title="展开目录内容"
                      className={`h-5 px-1.5 rounded text-xs leading-[18px] shrink-0 whitespace-nowrap inline-flex items-center gap-0.5 border border-transparent ${
                        isActive ? 'text-accent-600 dark:text-accent-300' : 'text-tertiary'
                      } hover:bg-surface-1 hover:border-subtle hover:text-primary`}
                    >
                      进入 →
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    data-active={isActive ? '1' : undefined}
                    onClick={entry.select}
                    onMouseEnter={() => setActiveIndex(i)}
                    className={`w-full text-left px-3 py-2 text-sm hover:bg-surface-3 flex items-center gap-2${
                      isActive ? ' bg-surface-active' : ''
                    }`}
                  >
                    <span className="shrink-0">
                      {entry.image ? (
                        <ImageIcon size={12} strokeWidth={1.75} aria-hidden />
                      ) : (
                        <GroupIcon group={entry.group} emoji={entry.iconEmoji} />
                      )}
                    </span>
                    <span className="truncate">{entry.primary}</span>
                    {entry.secondary !== undefined && (
                      <span className="truncate text-tertiary">{entry.secondary}</span>
                    )}
                  </button>
                )}
              </Fragment>
            );
          })}
          {/* 正常超限截断提示（Task 9 已批准预览定值）：仅在非 truncated 且 totalMatched > displayed 时展示 */}
          {remainingCount > 0 && (
            <div className="px-3 py-1 text-xs text-tertiary border-t border-subtle">
              还有 {remainingCount} 条匹配，继续输入可缩小范围
            </div>
          )}
          {/* 遍历预算耗尽（方案 C）：结果不完整必须可见，否则又是「搜不到 = 没有」误解 */}
          {showFileTruncatedWarn && (
            <div className="px-3 py-1 text-xs text-status-warning border-t border-subtle">
              扫描已达上限，结果可能不完整——输入更具体的关键词
            </div>
          )}
          {/* 首次文件索引构建中提示（Task 9 已批准预览定值；首行紧接搜索框时省略 border-t） */}
          {showFileIndexing && (
            <div
              className={`px-3 py-1 text-xs text-tertiary flex items-center gap-1.5${
                menuEntries.length > 0 ||
                scopedEmptyHint !== null ||
                remainingCount > 0 ||
                showFileTruncatedWarn
                  ? ' border-t border-subtle'
                  : ''
              }`}
            >
              <Loader2 size={12} strokeWidth={1.75} className="shrink-0 animate-spin" aria-hidden />
              <span>正在建立文件索引…</span>
            </div>
          )}
          {/* 任务直查加载中提示（Task 9 已批准预览定值；首行紧接搜索框时省略 border-t） */}
          {showTaskLoading && (
            <div
              className={`px-3 py-1 text-xs text-tertiary flex items-center gap-1.5${
                menuEntries.length > 0 || scopedEmptyHint !== null
                  ? ' border-t border-subtle'
                  : ''
              }`}
            >
              <Loader2 size={12} strokeWidth={1.75} className="shrink-0 animate-spin" aria-hidden />
              <span>正在搜索任务…</span>
            </div>
          )}
          {pinnedImportVisible && (
            <div className="border-t border-subtle mt-1">
              <button
                type="button"
                onClick={openImportPicker}
                className="w-full text-left px-3 py-2 text-sm hover:bg-surface-3 flex items-center gap-2 text-secondary"
              >
                <Upload size={12} strokeWidth={1.75} aria-hidden />
                <span>从电脑导入…</span>
                <span className="text-xs text-tertiary">复制进 imports/ 后引用</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* 只读提示：样式不变，文案按 store 的只读原因分两个变体（成员全部不可用 / 全部移出） */}
      {readOnly && (
        <div className="mb-2 text-xs text-tertiary inline-flex items-center gap-1">
          <Lock size={12} strokeWidth={1.75} aria-hidden className="inline-block align-[-1px]" />
          <span>
            {readOnlyReason === 'unavailable'
              ? '会话的智能体所属插件已停用，会话只读（历史可查看）'
              : '会话成员已全部移出，会话只读（历史可查看）'}
          </span>
        </div>
      )}

      {commandPending !== undefined && (
        <div className="mb-2 flex justify-center" data-testid="command-pending-hint">
          {/* 与 CompactNotice 结果卡同族的居中进度卡（pending ↔ result 对称）：
              主行 + 已耗时计时器给「还活着」信号，副行说明耗时预期与发送暂停 */}
          <div className="inline-flex flex-col gap-0.5 rounded-lg border border-subtle bg-surface-2 px-3 py-2">
            <div className="flex items-center gap-2 text-sm text-primary">
              <Loader2 size={14} strokeWidth={1.75} aria-hidden className="animate-spin" />
              <span>
                {commandPending === 'compact'
                  ? '正在压缩会话历史…'
                  : `正在执行 /${commandPending}…`}
              </span>
              <span className="text-xs tabular-nums text-tertiary">已进行 {pendingElapsed}s</span>
            </div>
            <div className="text-xs text-tertiary">
              模型正在生成会话摘要，通常需要数秒到几十秒；期间发送已暂停
            </div>
          </div>
        </div>
      )}

      {commandHint && (
        <div className="px-1.5 pb-1.5 text-xs text-secondary">{commandHint}</div>
      )}

      {/* 图片管线内联提示（上限拦截 / 落盘失败，transient 自动消失，spec §11） */}
      {imageHint && (
        <div
          className={`mb-2 px-1 text-xs inline-flex items-center gap-1 ${
            imageHint.kind === 'error' ? 'text-status-error' : 'text-status-warning'
          }`}
        >
          <span>{imageHint.msg}</span>
        </div>
      )}

      {/* 能力提示行（spec §8 场景 1）：有 image pill 且全员无 vision 时提示——
          不阻止发送（历史留缩略图，换模型后近 2 轮可追问） */}
      {hasImagePill && members.length > 0 && members.every((m) => !(m.vision ?? false)) && (
        <div className="mb-2 px-1 text-xs text-secondary inline-flex items-center gap-1">
          <EyeOff size={12} strokeWidth={1.75} aria-hidden className="inline-block align-[-1px]" />
          <span>当前 agent 的模型不支持图片，发送时图片将省略</span>
        </div>
      )}

      {/* F-5：混合团队提示（spec §8 场景 2）——leader 非 vision 且团队存在 vision
          成员时列出可视觉成员名，引导用户 @ 直答或等 leader dispatch 附图 */}
      {hasImagePill && members.some((m) => m.isLeader && !(m.vision ?? false)) &&
        members.some((m) => !m.isLeader && (m.vision ?? false)) && (() => {
          const visionNames = members
            .filter((m) => !m.isLeader && (m.vision ?? false))
            .map((m) => `「${m.agentName}」`)
            .join('、');
          return (
            <div className="mb-2 px-1 text-xs text-secondary inline-flex items-center gap-1">
              <ImageIcon size={12} strokeWidth={1.75} aria-hidden className="inline-block align-[-1px]" />
              <span>团队成员 {visionNames} 可识别图片，@ 直答或让 leader 派发</span>
            </div>
          );
        })()}

      {/* 发送失败提示（插件总闸 R10）：主进程返回的原因逐字（如队长所属插件在本工作空间已停用）。
          位置在命令提示条之后、紧贴输入框（无下间距）；不自动消失——下一次发送 / 切换会话时清掉。
          只在它所属的会话里显示（发送在途时切走会话、失败回包晚到也不带进新会话） */}
      {sendError !== null && sendError.sessionId === activeSessionId && (
        <div
          data-testid="send-error-hint"
          className="px-1.5 pb-1.5 text-xs text-status-warning"
        >
          <span className="inline-flex items-center gap-1">
            <TriangleAlert size={12} strokeWidth={1.75} aria-hidden className="inline-block align-[-1px]" />
            {sendError.message}
          </span>
        </div>
      )}

      {/* 委派跟踪只读态（T23，预览合同 #18）：输入区整体禁用占位——Lock 14px +
          文案 13px text-disabled，min-height 42px / opacity .5 / 底透明。
          HumanRequestPanel 独立挂载于 composer 上方（T22），不受影响 */}
      {sessionsHydrating ? (
        <div
          data-testid="composer-hydrating"
          className="flex min-h-[42px] items-center rounded-xl border border-subtle bg-surface-2 px-3 text-[13px] text-disabled opacity-50"
        >
          加载中…
        </div>
      ) : trackingReadOnly ? (
        <div
          data-testid="composer-readonly"
          className="flex min-h-[42px] items-center gap-2 rounded-xl border border-subtle bg-surface-2 px-3 text-[13px] text-disabled opacity-50"
        >
          <Lock size={14} strokeWidth={1.75} aria-hidden />
          只读跟踪会话 · 操作经请求面板
        </div>
      ) : (
      <div
        data-testid={remotePlaceholder?.testid}
        className={`relative rounded-xl border bg-surface-2 shadow-lg dark:shadow-[0_12px_24px_-6px_rgba(0,0,0,0.55),0_4px_8px_-4px_rgba(0,0,0,0.45)] focus-within:border-focus transition-colors ${
          dragOver ? 'border-dashed border-focus' : 'border-subtle'
        }`}
        onDragEnter={(e) => {
          // 远端模式无文件入口（评审小项 ⑤，设计 §7.5 第一道）：拖入不出强调框——
          // 导入管线把文件复制进本机工作空间 imports/ 并插 pill，发送时才被拒
          if (remoteMode) return;
          if (!hasFiles(e.dataTransfer)) return;
          dragDepthRef.current += 1;
          setDragOver(true);
        }}
        onDragLeave={(e) => {
          if (!hasFiles(e.dataTransfer)) return;
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) setDragOver(false);
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          // 卡片级 drop 的放行面收窄到「非文件 + 落点在编辑面内」（任务 13a 修复波
          // Important 2——上一轮只看 files 的收窄把 text/uri-list 重新放行了：从
          // VS Code 资源管理器拖入本地文件链接时 files 为空、路径在 uri-list 里，
          // 落在底行按钮 / 内边距上 Chromium 的默认行为是导航，而主进程 will-navigate
          // 对 file: 放行，正是要堵的那条）：
          //   - 文件落在任何位置（含编辑面——RichComposer 自己的管线已 preventDefault +
          //     导入，冒泡到这里再拦一次幂等）→ preventDefault；
          //   - 非文件（文字 / URL）落在编辑面内 → 放行：编辑面的原生插入靠浏览器默认
          //     行为（RichComposer 对非文件 drop 不 preventDefault，main 既有可用行为）；
          //   - 非文件落在非编辑面 → preventDefault：文字在非编辑面本就没有默认行为，
          //     拦了无损；URL 的默认行为是导航，拦掉。
          // 早退（放行）分支也要复位拖拽视觉：dragEnter 按 types 含 Files 点亮虚线框，
          // 而某些来源的 drop files 为空——不复位会留到下一次 onDragEnd。
          const hasFiles = e.dataTransfer.files.length > 0;
          const target = e.target as HTMLElement | null;
          const inEditor = target !== null && target.closest('[role="textbox"]') !== null;
          if (!hasFiles && inEditor) {
            endDragVisual();
            return;
          }
          e.preventDefault();
          endDragVisual();
        }}
        onDragEnd={endDragVisual}
      >
        {/* Kimi 式单一容器（v3）：RichComposer 编辑面无边框置顶，pill 内联取代
            chips；框内底行仅剩 📎 左下角；focus 态上移容器边框；拖入文件时
            切换预览 ③ 卡B 悬停态（虚线强调框 + 居中提示，overlay 不挡事件） */}
        {dragOver && (
          <div
            data-testid="drop-hint"
            className="absolute inset-0 z-10 rounded-xl bg-surface-active flex items-center justify-center gap-2 text-sm text-primary pointer-events-none"
          >
            <Upload
              size={16}
              strokeWidth={1.75}
              aria-hidden
              className="text-accent-500 dark:text-accent-300"
            />
            松开鼠标 · 文件将复制到工作空间 imports/
          </div>
        )}
        <RichComposer
          ref={composerRef}
          disabled={!activeSessionId || readOnly || remoteBlocked}
          placeholder={
            remotePlaceholder !== null
              ? remotePlaceholder.text
              : readOnly
                ? '会话只读'
                : activeSessionId
                  ? '有什么可以帮你的？Enter 发送，Shift+Enter 换行'
                  : '请先选择房间'
          }
          ariaLabel="消息输入框"
          onInputText={(before) => {
            // 远端模式不解析菜单触发符（/ @ # 一律不触发）——触发符作为正文原样发给
            // 对端（store 与主进程已处理斜杠与引用）；占位行的镜像 pill 路径仍需刷新
            if (remoteMode) {
              syncImageHint();
              return;
            }
            detectTrigger(before);
          }}
          onSegmentsChange={(segs) => {
            segsRef.current = segs;
          }}
          onNavigate={handleNavigate}
          // 远端模式无文件入口（评审小项 ⑤ + 修复 N-1，设计 §7.5 第一道）：传空函数
          // 而不是 undefined——RichComposer 对缺省 prop 直接放行（不 preventDefault），
          // drop 会落到浏览器默认动作（主窗口导航到 file://…）、粘贴图片会落默认粘贴
          // 在编辑面插 <img>。空函数让 handlePaste / handleDrop 走 preventDefault 分支
          // 再交给 no-op——事件被取消、管线不跑
          onPasteImage={
            remoteMode
              ? () => {}
              : (files) => {
                  void handlePasteImages(files);
                }
          }
          onDropFiles={
            remoteMode
              ? () => {}
              : (files) => {
                  void importExternalFiles(files);
                }
          }
          onEnter={() => {
            // 菜单有可选条目：Enter = 选中高亮项（不发送）；无条目/未开：正常发送。
            // IME/Shift+Enter 守卫在 RichComposer 内
            if (menuOpen && menuEntries.length > 0) {
              selectActive();
              return;
            }
            void handleSend();
          }}
          onEscape={() => {
            setMenuType(null);
            setQuery('');
            setScopeQuery('');
            setDrilledDir(null);
            closeMentionScope();
          }}
        />
        <div className="flex items-end gap-1 px-2.5 pb-2.5">
          {/* 工具按钮组（2026-12-25）：五个仅图标选择按钮 + Tooltip 悬停名称；
              无成员按钮（标题胶囊开成员浮层）、无回形针（文件菜单底部「从电脑导入…」）。
              远端会话不挂（任务 11，spec §11：引用上下文到不了对端——文件路径、任务编号、
              会话记录都是主节点本地的） */}
          {!remoteMode && <InputToolbar disabled={!activeSessionId} />}
          {!remoteMode && (
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              data-testid="import-file-input"
              onChange={handleImportChange}
            />
          )}
          {/* 停止按钮（P2 停止切片）：底行最右端 ml-auto
              IconButton（ghost / 28px）+ Square 16/1.75，不带文字；hover 经
              className 覆盖 ghost 的 hover:text-primary 转状态红（预览合同
              .omo/previews/2026-11-25-stop-button.html A 组）；禁用态悬停不显
              hover 色（P4 微差：disabled:hover 回落 ghost 底色 + secondary 文字） */}
          {stopVisible && (
            <IconButton
              aria-label="停止"
              title={stopping ? '停止中…' : '停止本会话全部 agent'}
              disabled={stopping}
              onClick={handleStop}
              className="ml-auto hover:text-status-error disabled:hover:bg-transparent disabled:hover:text-secondary"
            >
              <Square size={16} strokeWidth={1.75} aria-hidden />
            </IconButton>
          )}
        </div>
      </div>
      )}
      </div>
    </div>
  );
}
