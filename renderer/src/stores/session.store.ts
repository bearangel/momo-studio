// renderer/src/stores/session.store.ts
//
// 会话状态管理：会话列表 + 消息流 + 发送（v2.0 P1 Task 9，由 im.store 全量改造）。
// 数据源切换到 session 内核（纯 SQLite，无 Matrix）：
//  1. 主动拉取：selectSession → ipc.session.getMessages（历史消息 + eventsByMessage）
//  2. 被动接收：主进程推送 → session.onMessage / onMessageEventBatch → store action
//
// v2.0 A 子系统：消息唯一真相源是 SQLite。
//   - messages 表是消息正文（id / body / sender / createdAt...）
//   - message_events 表是流式事件溯源（thinking_delta / tool_call_start...）
//   - renderer 通过 stream-aggregator 的折叠重建 StreamState（实时：增量 push + snapshot；重启：aggregateEvents(events) 从头折叠）
//   - 实时显示（增量 events 推送）和重启显示（一次性 loadAll events）共用同一个折叠
//
// 与 im.store 的差异：
//   - IPC 全部走 ipc.session.*（list/get/send/getMessages/loadOlder）
//   - 不再有 im:startSync 启动步骤（无 Matrix /sync）
//   - sendMessage 增加 mentionedInstanceIds（@ 目标为会话成员 instanceId）
//   - 成员来自 session:get 的 SessionMemberInfo（三表 JOIN，仅 agent 成员）
//   - 插件总闸（spec 2026-12-05-plugin-master-switch-agents R10）：只读态按可用性判定
//     （成员全部不可用 → 只读），只读原因与只读态同处算出；session:listChanged 除重拉
//     列表外还重拉当前会话成员与当前工作空间的 agent 成员（成员上的不可用标记随之刷新）
//   - 会话临时模型（spec 2026-12-15-member-session-model-override §7.2）：setModelOverride 调 IPC 后
//     用返回的清单更新 members 与列表行；模型提示行（系统行）到达时重拉当前会话成员（尾部防抖）；
//     membersSessionId 记录手里的成员清单属于哪个会话
import { create } from 'zustand';
import { ipc } from '../ipc/client';
import type {
  CollabTarget,
  ImMessage,
  MessageContext,
  MessageEventRow,
  PendingDispatchState,
  SessionMemberInfo,
  SessionModelRef,
  SessionSummary,
  Team,
  WorkspaceAgentMember,
} from '../ipc/types';
import { useStreamStore } from './stream.store';
import { useAgentStore } from './agent.store';
import { sessionMembersReadOnly, type MemberLike } from '../lib/member-status';
import { presetFromTarget, recordRecentPreset } from '../lib/session-launcher-prefs';
import { deriveCloneTarget } from '../lib/session-launcher-model';
import {
  boundToOutTask,
  isRemoteSession,
  peerProtoVerOf,
  remoteOnline,
  remoteOwnTooOld,
  remoteSendCapable,
  remoteSteerCapable,
  REMOTE_SESSION_CONTEXT_UNSUPPORTED_ERROR,
  REMOTE_SESSION_OFFLINE_ERROR,
  REMOTE_SESSION_OWN_TOO_OLD_ERROR,
  REMOTE_SESSION_TOO_OLD_ERROR,
  type OutTaskBound,
} from '../lib/remote-session';
import { groupListWithTimeout } from '../lib/hub-snapshot';

/**
 * 会话只读的原因——只读提示（MentionInput）据此选文案。与 activeSessionReadOnly 在同一处、按
 * 同一份成员算出（见 readOnlyVariant），**只在 activeSessionReadOnly 为真时有意义**：
 *   - 'empty'：没有成员（既有的「成员全部移出 / 失效」口径）
 *   - 'unavailable'：有成员但全部不可用（所属插件在本工作空间已停用）
 */
export type SessionReadOnlyReason = 'empty' | 'unavailable';

/**
 * 只读原因：空清单 → 'empty'；非空 → 'unavailable'（非空却只读 = 全部不可用，只读本身由
 * sessionMembersReadOnly 对同一份成员判定）。selectSession 的乐观分片与 loadMembers 的权威分片
 * 都调它——两处若各看各的成员，切会话时「成员尚未重拉」的窗口里提示会按上一个会话的成员算错变体。
 * 远端会话的只读**布尔**在四处调用点被豁免为 false（对话由对端承载，本地成员清单不参与
 * 只读判定——远端会话 · 步 1 任务 10，不新增只读原因值）；此时布尔为假，原因字段无消费方。
 */
function readOnlyVariant(members: readonly MemberLike[]): SessionReadOnlyReason {
  return members.length === 0 ? 'empty' : 'unavailable';
}

/**
 * 任意非空对象（远端会话的「引用上下文」判定）：与主进程 session.ipc.handlers.ts 的
 * hasNonEmptyContext 同一表达式（跨进程无共享模块，两端各自成对——改这里要同步那边）。
 * 数组不算（context 是对象形状）、null / undefined / 空对象不算。
 */
function hasNonEmptyContext(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  return Object.keys(raw).length > 0;
}

/**
 * steer 降级通道的发送（远端会话 · 步 1 任务 10；整分支终审修复波 S1 收成一个函数——
 * 「不可直发」与「本机过旧但可 steer」两条降级路共用，不抄两份 steer 调用）。
 * steer 通道只带正文：引用上下文不会到达对端（直发路径由主进程 session:send 拒，steer 路径
 * 主进程不校验）——带引用时人话拒绝、不调 steer；@ 提及同样不随 steer 到达对端（Task 11 的
 * 远端输入框不渲染 @ 按钮）。入参由调用方的判定保证：关联未结束的外派任务。
 */
async function steerRemoteTask(
  summary: OutTaskBound,
  body: string,
  context: MessageContext | undefined,
): Promise<{ readOnly: boolean }> {
  if (hasNonEmptyContext(context)) {
    throw new Error(REMOTE_SESSION_CONTEXT_UNSUPPORTED_ERROR);
  }
  await ipc.task.steer(summary.taskId, body);
  return { readOnly: false };
}

/**
 * 时间线行序键比较：(createdAt, rowId) 复合序（createdAt 升序、同值按 rowId 升序；与主进程
 * 列消息的排序键同口径）。a 在 b 之前 → 负数、相等 → 0、之后 → 正数。
 * loadOlder 的游标推导与 receiveMessage 新行的插入点共用这一把——不另立排序规则
 * （时间线虚拟化 Task 3 的复合游标口径；远端会话终审修复波 F2 起插入点也走它）。
 */
function compareTimelineOrder(
  a: Pick<ImMessage, 'createdAt' | 'rowId'>,
  b: Pick<ImMessage, 'createdAt' | 'rowId'>,
): number {
  return a.createdAt - b.createdAt || a.rowId - b.rowId;
}

/**
 * pendingDispatch 代数守卫（模块级，单调自增）：invoke 回包
 * （session:pendingDispatches 快照拉取）与 event 通道推送
 * （session:pendingDispatch）是两条独立 IPC 通道，Electron 不保证跨通道有序——
 * hydrate 的旧快照回包可能晚于新推送落地，整包应用会把刚推送的占位清掉/复活。
 * 规则：hydrate 发起与每次推送各进新一代；回包落地前代数已变即整包丢弃，
 * 推送数据永远不被旧快照覆盖（两个并发 hydrate 的回包乱序同样被防护）。
 */
let pendingDispatchSeq = 0;

/**
 * 流式事件序号索引（spec 2026-12-25 §4.6）：事件数组 → 该数组里已有的 seq 集合。
 * 以**数组对象**为键而非 messageId：`eventsByMessage` 有五处写点会把数组或整张表换掉
 * （loadSessions 切工作空间、selectSession 首载、loadOlder 翻页、reloadMessages 重载、
 * reset 登出），旧数组被丢弃时 WeakMap 条目随之释放，无需任何清理；若按 messageId 建键，
 * 数组被换成新数组后条目不会失效——序号集合变陈旧、去重会出错，得在五处写点各加清理。
 * `onIncomingEventBatch` 原地追加数组，键保持稳定。
 */
const eventSeqIndex = new WeakMap<MessageEventRow[], Set<number>>();
/** 测试钩子：序号索引按数组内容重建的累计次数（模块级、只增不减，reset() 不归零）。 */
let eventSeqIndexBuilds = 0;
export function __eventSeqIndexBuildsForTest(): number {
  return eventSeqIndexBuilds;
}

interface SessionState {
  sessions: SessionSummary[];
  activeSessionId: string | null;
  /**
   * 流活跃会话集（D10，2026-11-19）：收到 status='streaming' 的消息行即入集、
   * 终态（done/failed/aborted）即出集——会话列表「执行中」脉冲点的数据源。
   */
  streamingSessions: ReadonlySet<string>;
  /**
   * 本地已读位（D10，2026-11-19）：sessionId → 已读到的最后消息时间戳
   *（localStorage 持久化）。会话列表据 lastMessageAt > readAt 渲染未读点；
   * 切换会话与新消息（当前会话）即时写平。
   */
  readSeqMap: Readonly<Record<string, number>>;
  messagesBySession: Map<string, ImMessage[]>;
  /** A 子系统：messageId → events（流式事件溯源，按 seq 升序） */
  eventsByMessage: Map<string, MessageEventRow[]>;
  members: SessionMemberInfo[];
  /**
   * members 这份清单属于哪个会话（2026-12-15 评审跟进）；null = 手里这份不属于任何会话（刚重置 /
   * 加载失败被清空）。读 members 判断「某个成员此刻的状态」之前先核对它——切会话的窗口里 members
   * 还是上一个会话的，而同一实例可以在两个会话里各有各的临时模型，按实例 id 去查会查到上一个
   * 会话的那一行（头部芯片的「临时」闪现）。
   */
  membersSessionId: string | null;
  loading: boolean;
  error: string | null;
  /** 当前 sessions 所属的 workspace ID；切换 workspace 时重置全部状态 */
  currentWorkspaceId: string | null;
  /**
   * createQuickSession 无默认 agent（NO_DEFAULT_AGENT）时置 true——
   * UI 据此弹一次性选择弹窗；下次 createQuickSession 尝试开始时复位，
   * 选择弹窗被取消时也复位（clearNeedsDefaultAgent）——否则重进会话视图会再弹。
   */
  needsDefaultAgent: boolean;
  /**
   * 当前激活会话是否只读（没有可用成员，spec §7「会话只读」：成员全部失效或全部不可用）。
   * 三层判定：selectSession 按列表 summary members 乐观置位（同源三表 JOIN，
   * 防切会话闪烁）→ loadMembers 权威重算 → sendMessage 按 session:send 返回值校正。
   */
  activeSessionReadOnly: boolean;
  /**
   * 当前激活会话只读的原因（SessionReadOnlyReason）——与 activeSessionReadOnly 同处、按同一份
   * 成员算出，只在只读时有意义；只读提示据此选文案（成员全部不可用 vs 成员全部移出）。
   */
  activeSessionReadOnlyReason: SessionReadOnlyReason;
  /** 输入框聚焦请求信号：新建会话成功后 +1，MentionInput 订阅后聚焦（spec §6.2 ⚡ 直达） */
  inputFocusTick: number;
  /**
   * 工具条选择按钮触发信号（2026-11-05 工具条可视化）：bump 时 {kind, tick+1}；
   * MentionInput 订阅后聚焦 + 直开对应菜单（零文本侵入），**消费完即清空**
   * （consumeMentionTrigger）——信号一次性，防面板切换重挂载回放旧菜单。
   */
  mentionTrigger: { kind: MentionTriggerKind; tick: number } | null;
  /**
   * 按钮限定菜单的组（2026-11-05）：bumpMentionTrigger 同步置位；菜单关闭
   * （选中 / Esc / 切会话 / 发送 / 触发符失配）由 MentionInput 经
   * closeMentionScope 清空；InputToolbar 订阅它渲染按钮激活态。
   * null=非限定（手动键入统一菜单，路径不变）。
   */
  mentionScope: MentionTriggerKind | null;
  /** 分页加载状态——sessionId → 是否正在加载更早消息（防抖） */
  loadingOlderBySession: Map<string, boolean>;
  /** 分页是否还有更早历史——sessionId → boolean；undefined 视为 true（初始） */
  hasMoreBySession: Map<string, boolean>;
  /** loadOlder 最近一次失败的中文消息（success/retry 时清空，留给未来 UI 表面） */
  loadOlderError: string | null;
  /** loadMembers 最近一次失败的中文消息（success/retry 时清空，留给未来 UI 表面） */
  membersError: string | null;
  /**
   * 斜杠命令提示文本（spec §5.4）：成功 message 或失败 Error.message；下一次
   * 正常发消息时置 null 自动消失。
   */
  commandHint: string | null;
  /**
   * 斜杠命令执行中——sessionId → 命令名。/compact 的主进程执行含真实 LLM 摘要
   * 调用（秒级），期间 UI 显示「正在压缩…」并禁用发送（防压缩中并发开新回合，
   * 破坏「摘要下轮生效」语义）。按会话键控：A 会话压缩中可切到 B 会话正常操作。
   */
  commandPendingBySession: Map<string, string>;

  /**
   * 启动期消息排队占位态（session:pendingDispatch 推送，spec 2026-11-13）：
   * sessionId → 待派发条数/agent 身份/是否等待超时。count>0 时消息列表底部
   * 渲染「正在启动智能体」占位气泡（MessageList 的 PendingDispatchBubble），
   * 让用户在 RouterService 就绪前就看到 agent 在动；count=0 时移除。
   */
  pendingDispatchBySession: Map<string, PendingDispatchState>;

  /**
   * 拉取会话列表，默认激活第一个会话并加载其消息。
   * workspaceId 缺省时回退到 currentWorkspaceId；两者皆无时不发 IPC
   * （跨仓泄漏封堵——绝不走主进程全仓 listAllSessions）。
   * workspaceId 与当前不同时先重置状态（清空 sessions/messages/active session），
   * 保证切换工作空间后旧 workspace 的会话不会残留显示。
   */
  loadSessions: (workspaceId?: string) => Promise<void>;
  /** 会话列表刷新：立即拉一次（纯 SQLite 首拉即权威，无推送延迟需要兜底） */
  refreshSessionList: (workspaceId?: string) => void;
  /**
   * K10：轻量拉取会话列表（session:listChanged 推送消费）——只更新 sessions
   * 数组，不动 activeSessionId / 不加载消息。loadSessions 在无激活会话时会
   * 自动 selectSession 首条并拉消息，对「停留 IM 视图等新执行会话出现」的
   * 场景是意外的视图跳转。
   */
  pullSessionList: () => void;
  /** 切换激活会话并加载该会话历史消息与成员 */
  selectSession: (sessionId: string) => Promise<void>;
  /** 拉取指定会话成员列表（agent 成员，含运行态与协调标识） */
  loadMembers: (sessionId: string) => Promise<void>;
  /** 接收主进程推送的实时消息（按 SQLite messages.id 去重） */
  receiveMessage: (msg: ImMessage) => void;
  /**
   * 启动期排队占位态推送消费（session:pendingDispatch）：count>0 显示
   * 「正在启动智能体」占位气泡，count=0 移除。
   */
  receivePendingDispatch: (state: PendingDispatchState) => void;
  /**
   * 拉取排队占位态快照（session:pendingDispatches）：推送在窗口 ready 前会丢
   * （启动期首条消息的典型时序），挂载 / 切会话时补齐。
   */
  hydratePendingDispatches: () => Promise<void>;
  /**
   * A 子系统：接收主进程 MessageEventBuffer flush 推送的批量 events。
   * 按 eventsByMessage 累积，同 event id 不重复。
   */
  onIncomingEventBatch: (batch: MessageEventRow[]) => void;
  /**
   * 向当前激活会话发送消息。
   *   - mentionedInstanceIds：@ 目标 = 会话成员 instanceId 列表
   *   - context（v2.11）：输入框上下文 metadata——skill slug / 文件路径；主进程落 messages.context_json，
   *     派发时由 context-expander 展开为正文 <user-context> 块
   * 无激活会话返回 undefined。
   */
  sendMessage: (
    body: string,
    mentionedInstanceIds?: string[],
    context?: MessageContext,
  ) => Promise<{ readOnly: boolean } | undefined>;
  /**
   * 快速会话（spec §4.4）：免弹窗直达 workspace 默认 agent。
   * 成功 → 新会话置顶并激活，返回 true；无默认 agent → needsDefaultAgent=true，
   * 返回 false；其他错误 → error 写入，返回 false。
   * groupId（显式参数或缺省读 pendingCreateGroupId）：建会成功后归入该组
   * （分组右键菜单建会入口；归组失败 error 提示、会话不回滚）。
   */
  createQuickSession: (workspaceId: string, groupId?: string) => Promise<boolean>;
  /**
   * 复位 needsDefaultAgent：选择弹窗被取消时调用。头部组件挂载时也按该标志触发弹窗，
   * 取消后不复位的话，重进会话视图（组件重挂）会再弹一次。
   */
  clearNeedsDefaultAgent: () => void;
  /**
   * 协作会话（spec §4.4）：指定单 agent 或团队（成员快照展开）。
   * title 传 undefined = 动态命名（占位标题起步）。
   * groupId 语义同 createQuickSession（建后归组）。
   */
  createCollabSession: (
    workspaceId: string,
    title: string | undefined,
    target: CollabTarget,
    groupId?: string,
  ) => Promise<boolean>;
  /**
   * 远端会话步 3（设计 2026-12-30 §5.1 / §5.2）：发起器「运行在」——在子节点的同名工作空间
   * 里新建会话（经 hub 的 session.open）。nodeId / groupId 取自「运行在」候选，主进程复核；
   * 复核不通过 / hub 请求失败 reject（人话原话）→ error 写入并返回 false，零落库。
   * 成功路径与 createCollabSession 同形（activateNewSession → selectSession → 归组 →
   * revealSessionId）。本地归组组 id 取 localGroupId ?? pendingCreateGroupId（与
   * createCollabSession 的 groupId ?? pending 同形）：localGroupId 是本地会话分组的 id
   * （分组右键「新建会话…」入口的 targetGroupId），第 5 参 groupId 是 hub 组 id、不参与
   * 本地归组——两套组 id 位置相邻，不要混。
   */
  createRemoteSession: (
    workspaceId: string,
    title: string | undefined,
    target: CollabTarget,
    nodeId: string,
    groupId: string,
    localGroupId?: string,
  ) => Promise<boolean>;
  /**
   * 空会话原地更换目标（spec 2026-12-14 §4.2）：
   * 成功覆写 sessions 对应行、同步刷新激活会话成员与只读态并记录最近使用；失败写入 error 返回 false。
   */
  updateSessionTarget: (sessionId: string, target: CollabTarget) => Promise<boolean>;
  /**
   * 会话临时模型（spec 2026-12-15-member-session-model-override §7.2）：一次调用覆盖单个成员切换、
   * 「同步到全部」（instanceIds 传其余成员）与恢复默认（model 传 null）。
   * 成功 → 用 IPC 返回的成员清单更新 members（仅当它仍是激活会话——在途期间切走会话不串）
   * 与列表行里的成员，只读态与原因按回包同源重算，返回 true；
   * 失败（任务执行会话 / 只读会话 / 非会话成员 / 供应商不存在等，主进程抛中文错误）→ error 写入原话，返回 false。
   * 选了与该成员配置相同的模型 = 主进程自动清除它的临时行；下一轮生效，不触发任何重配置。
   */
  setModelOverride: (
    sessionId: string,
    instanceIds: string[],
    model: SessionModelRef | null,
  ) => Promise<boolean>;
  /**
   * 用相同成员新开会话（spec 2026-12-14 §3.4）：
   * 先经 deriveCloneTarget 校验原班底与 leader 可用性（失败写 error 不调 IPC），
   * 成功委托 createCollabSession 并透传原 groupId。
   */
  cloneSessionWithSameMembers: (
    session: SessionSummary,
    members: WorkspaceAgentMember[],
    teams: Team[],
  ) => Promise<boolean>;
  /**
   * 待归组 id（分组建会入口写入）：createQuick/Collab 缺省 groupId 时消费。
   * NO_DEFAULT_AGENT 等建会失败保留（Picker 重试仍归组）；消费或归组失败即清。
   */
  pendingCreateGroupId: string | null;
  setPendingCreateGroupId: (id: string | null) => void;
  /**
   * 待定位会话信号（建会成功 / 定位按钮写入；RoomList 消费：折叠组展开 +
   * 行滚动居中后置回 null）。会话不在当前列表（已删/过滤未命中）由消费方清理。
   */
  revealSessionId: string | null;
  setRevealSessionId: (id: string | null) => void;
  /** 向前翻页加载更早历史（用户滚到顶部触发；防抖 + 到底短路） */
  loadOlder: (sessionId: string) => Promise<void>;
  /**
   * 无条件重拉会话消息（逐层撤回删除气泡后的刷新——与 selectSession 的
   * 首载分支同语义：覆写 messagesBySession 并清掉已删消息的 events 缓存与
   * stream 聚合态）
   */
  reloadMessages: (sessionId: string) => Promise<void>;
  /**
   * 工具条选择按钮触发（2026-11-05）：递增 mentionTrigger.tick 并同步置位
   * mentionScope（InputToolbar 五按钮消费；触发符映射在 MentionInput）。
   */
  bumpMentionTrigger: (kind: MentionTriggerKind) => void;
  /** 消费触发信号（MentionInput 开菜单后回写清空；一次性语义防重挂载回放） */
  consumeMentionTrigger: () => void;
  /** 直接置位按钮限定菜单的组（不触发 mentionTrigger 复位——供手动 @ 钻入含空格目录平滑切入使用） */
  openMentionScope: (kind: MentionTriggerKind) => void;
  /** 清空按钮限定菜单的组（菜单生命周期结束） */
  closeMentionScope: () => void;
  /** 重置全部状态（登出时调用） */
  reset: () => void;
}

/** 工具条选择按钮的五类触发（2026-11-05 预览合同定序：Agent/技能/文件/会话/任务） */
export type MentionTriggerKind = 'agent' | 'skill' | 'file' | 'session' | 'task';

// ── D10 本地已读位（2026-11-19）：localStorage 持久化，重启不丢 ──
const READ_SEQ_KEY = 'momo.read-seq.v1';

function loadReadSeq(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(READ_SEQ_KEY);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function persistReadSeq(map: Readonly<Record<string, number>>): void {
  try {
    window.localStorage.setItem(READ_SEQ_KEY, JSON.stringify(map));
  } catch {
    // 隐私模式/配额：已读位丢失可接受（仅影响未读点显示）
  }
}

export const useSessionStore = create<SessionState>((set, get) => ({
  sessions: [],
  activeSessionId: null,
  streamingSessions: new Set<string>(),
  readSeqMap: loadReadSeq(),
  messagesBySession: new Map(),
  eventsByMessage: new Map(),
  members: [],
  membersSessionId: null,
  loading: false,
  error: null,
  currentWorkspaceId: null,
  needsDefaultAgent: false,
  activeSessionReadOnly: false,
  activeSessionReadOnlyReason: 'empty',
  inputFocusTick: 0,
  mentionTrigger: null,
  mentionScope: null,
  loadingOlderBySession: new Map(),
  hasMoreBySession: new Map(),
  loadOlderError: null,
  membersError: null,
  commandHint: null,
  commandPendingBySession: new Map(),
  pendingDispatchBySession: new Map(),
  pendingCreateGroupId: null,
  setPendingCreateGroupId: (id) => set({ pendingCreateGroupId: id }),
  revealSessionId: null,
  setRevealSessionId: (id) => set({ revealSessionId: id }),
  thinkingPendingBySession: new Map(),

  loadSessions: async (workspaceId) => {
    // 无参调用回退到当前 workspace（跨仓泄漏封堵）：主进程 session:list 无参
    // 走 listAllSessions()（全部 workspace），最近活跃会话（通常=上次停留 ws）
    // 会置顶覆盖正确范围化加载的结果——无任何 workspace 上下文时绝不拉取。
    const wsId = workspaceId ?? get().currentWorkspaceId;
    if (wsId == null) return;
    // 切换 workspace 时清空旧 workspace 的会话、消息、成员、激活会话
    if (wsId !== get().currentWorkspaceId) {
      set({
        currentWorkspaceId: wsId,
        sessions: [],
        activeSessionId: null,
        messagesBySession: new Map(),
        eventsByMessage: new Map(),
        members: [],
        membersSessionId: null,
      });
    }
    set({ loading: true, error: null });
    try {
      const sessionList = await ipc.session.list(wsId);
      // 保留当前选中会话（若仍存在）；仅初次加载或选中会话消失才回退首条
      const cur = get().activeSessionId;
      const stillThere = cur != null && sessionList.some((s) => s.id === cur);
      const activeId = stillThere ? cur : (sessionList[0]?.id ?? null);
      set({ sessions: sessionList, activeSessionId: activeId, loading: false });
      // 仅选中会话变更时才重载消息流，避免刷新时闪烁
      if (activeId && activeId !== cur) {
        await get().selectSession(activeId);
      }
    } catch (err) {
      set({ loading: false, error: (err as Error).message });
    }
  },

  // 纯 SQLite 读路径：首拉即权威，无 Matrix /sync 推送延迟需要二次兜底
  refreshSessionList: (workspaceId) => {
    void get().loadSessions(workspaceId);
  },

  // K10：只换列表不动激活——失败静默（推送丢失场景下次进视图全量兜底）
  pullSessionList: () => {
    const wsId = get().currentWorkspaceId;
    if (!wsId) return;
    void ipc.session
      .list(wsId)
      .then((sessionList) => {
        set({ sessions: sessionList, loading: false });
      })
      .catch(() => {});
  },

  selectSession: async (sessionId) => {
    // D10 已读位写平：打开会话即视为已读（列表未读点清除；持久化）
    {
      const cur = get().sessions.find((x) => x.id === sessionId);
      if (cur != null && cur.lastMessageAt != null) {
        const rs = get().readSeqMap;
        if ((rs[sessionId] ?? 0) < cur.lastMessageAt) {
          const nextMap = { ...rs, [sessionId]: cur.lastMessageAt };
          persistReadSeq(nextMap);
          set({ readSeqMap: nextMap });
        }
      }
    }
    // 排队占位态补齐：推送可能在窗口 ready 前发出（启动期首条消息），切会话时拉快照
    void get().hydratePendingDispatches();
    // 乐观只读判定：列表 summary 的 members 与详情同源（三表 JOIN 有效成员，带 unavailableReason），
    // 先按它置位避免切会话闪烁；随后 loadMembers 权威重算。只读原因与只读态按同一份 summary
    // 成员算出——members 要等 loadMembers 才换成新会话的，窗口里只读提示靠它才不会算错变体
    const summary = get().sessions.find((s) => s.id === sessionId);
    const summaryMembers: MemberLike[] = summary?.members ?? [];
    set({
      activeSessionId: sessionId,
      loading: true,
      // 远端会话只读豁免（远端会话 · 步 1 任务 10）：对话由对端承载，本地成员清单
      // 不参与只读判定——恒 false；原因字段照既有口径算出（只在只读时有意义）
      activeSessionReadOnly: isRemoteSession(summary) ? false : sessionMembersReadOnly(summaryMembers),
      activeSessionReadOnlyReason: readOnlyVariant(summaryMembers),
    });
    // 仅当 store 内没有该会话消息时才拉取（首次进入）。
    // 切回已访问过的会话时保留之前分页加载的全部消息，避免被 getMessages 的 limit 截断覆盖。
    // 实时新消息由 receiveMessage 主动追加，无需重新拉取。
    const hasMessages = get().messagesBySession.has(sessionId);
    if (hasMessages) {
      set({ loading: false });
    } else {
      try {
        const { messages, eventsByMessage, streamSnapshots } = await ipc.session.getMessages(sessionId);
        // A8 fix：把 events 灌入 stream.store，让重启后能从 events 重建 StreamState。
        // 否则 MessageBubble 查 stream.store.get(message.id) 返回 undefined，所有历史
        // agent 消息都只渲染 message.body，thinking/toolCalls/dispatches 富信息不显示。
        // 事件裁剪（C 方案压缩快照）：历史消息 events 已含全量 thinking/text 游程；
        // 传 body 供零事件防御路径的终态正文回退。
        // 生产端聚合快照（设计 §G.2.13）：巨型消息不进 eventsByMessage，改走 streamSnapshots；
        // 与 eventsByMessage 互斥，evMap 只写 eventsByMessage（快照消息不写事件表）。
        const bodyById = new Map(messages.map((m) => [m.id, m.body]));
        for (const [msgId, evs] of Object.entries(eventsByMessage)) {
          useStreamStore.getState().hydrateFromEvents(msgId, evs, bodyById.get(msgId));
        }
        for (const [msgId, snap] of Object.entries(streamSnapshots ?? {})) {
          useStreamStore.getState().hydrateFromSnapshot(msgId, snap, bodyById.get(msgId));
        }
        set((state) => {
          const msgMap = new Map(state.messagesBySession);
          msgMap.set(sessionId, messages);
          const evMap = new Map(state.eventsByMessage);
          for (const [msgId, evs] of Object.entries(eventsByMessage)) {
            evMap.set(msgId, evs);
          }
          // hasMore 初始保持 undefined（视为 true）——初始加载只取最近
          // INITIAL_MESSAGES_RECENT 条（2026-10-14 P0-1），不能断定无更多历史。
          // 首次 loadOlder 调用会用 IPC 返回的 hasMore 字段（基于本批是否
          // 填满 count）赋权威值。
          return { messagesBySession: msgMap, eventsByMessage: evMap, loading: false };
        });
      } catch (err) {
        set({ loading: false, error: (err as Error).message });
      }
    }
    // 放在 try 外：即使消息拉取失败也刷新成员，避免显示上个会话的陈旧成员
    void get().loadMembers(sessionId);
  },

  loadOlder: async (sessionId) => {
    // 防抖：已在加载中跳过
    if (get().loadingOlderBySession.get(sessionId)) return;
    // 到底短路：服务端明确告知无更多历史时跳过
    if (get().hasMoreBySession.get(sessionId) === false) return;

    const existing = get().messagesBySession.get(sessionId) ?? [];
    if (existing.length === 0) return;
    // 复合游标（时间线虚拟化 Task 3，spec 2026-12-13 §2.3 + 附录 A · C1）：
    // 已载入行的最小 (createdAt, rowId)——同毫秒并列行靠 rowId 分出次序，
    // 严格按 createdAt 翻页会漏掉与边界行同毫秒、rowId 更小的行。
    // 渲染层游标推导单源（Task 6 的游标推导消费同款口径）；wire 只送游标
    // 本体两个字段，不带整行。比较函数与 receiveMessage 的插入点同一把
    // （compareTimelineOrder）。
    const cursorRow = existing.reduce((min, m) => (compareTimelineOrder(m, min) < 0 ? m : min));
    const before = { createdAt: cursorRow.createdAt, rowId: cursorRow.rowId };

    // 触发重试前清空旧错误——避免前一次失败提示在成功后仍然残留
    set({ loadOlderError: null });
    set((s) => ({ loadingOlderBySession: new Map(s.loadingOlderBySession).set(sessionId, true) }));
    try {
      const result = await ipc.session.loadOlder(sessionId, before, 50);
      // A8 fix：翻页拉到更早消息的 events 也要灌入 stream.store（与 selectSession 一致）。
      // hydrateFromEvents 是幂等覆盖式写入，边界重复推送同一 messageId 也安全。
      // 翻页消息走压缩快照（裁剪契约）——thinking/正文全量在场。
      const bodyById = new Map(result.messages.map((m) => [m.id, m.body]));
      for (const [msgId, evs] of Object.entries(result.eventsByMessage)) {
        useStreamStore.getState().hydrateFromEvents(msgId, evs, bodyById.get(msgId));
      }
      // 生产端聚合快照（设计 §G.2.13）：翻页返回的 streamSnapshots 逐个水合（evMap 只写
      // eventsByMessage，快照消息不写事件表）
      for (const [msgId, snap] of Object.entries(result.streamSnapshots ?? {})) {
        useStreamStore.getState().hydrateFromSnapshot(msgId, snap, bodyById.get(msgId));
      }
      set((s) => {
        const map = new Map(s.messagesBySession);
        const cur = map.get(sessionId) ?? [];
        // 前置拼接：新拉到的更早消息排在已有消息之前
        // 去重：服务端偶尔在边界重复推送已有消息，按 SQLite messages.id 过滤
        const existingIds = new Set(cur.map((m) => m.id));
        const dedupedNew = result.messages.filter((m) => !existingIds.has(m.id));
        map.set(sessionId, [...dedupedNew, ...cur]);

        const evMap = new Map(s.eventsByMessage);
        for (const [msgId, evs] of Object.entries(result.eventsByMessage)) {
          evMap.set(msgId, evs);
        }

        const loading = new Map(s.loadingOlderBySession).set(sessionId, false);
        const hasMore = new Map(s.hasMoreBySession).set(sessionId, result.hasMore);
        return {
          messagesBySession: map,
          eventsByMessage: evMap,
          loadingOlderBySession: loading,
          hasMoreBySession: hasMore,
        };
      });
    } catch (err) {
      set((s) => ({
        loadingOlderBySession: new Map(s.loadingOlderBySession).set(sessionId, false),
        // 中文错误文案：暴露给未来 UI 用于「加载失败，点击重试」类提示
        loadOlderError: `加载更早消息失败：${(err as Error).message}`,
      }));
    }
  },

  reloadMessages: async (sessionId) => {
    try {
      const { messages, eventsByMessage, streamSnapshots } = await ipc.session.getMessages(sessionId);
      // 与 selectSession 首载同语义：events 灌入 stream.store 重建聚合态
      const bodyById = new Map(messages.map((m) => [m.id, m.body]));
      for (const [msgId, evs] of Object.entries(eventsByMessage)) {
        useStreamStore.getState().hydrateFromEvents(msgId, evs, bodyById.get(msgId));
      }
      for (const [msgId, snap] of Object.entries(streamSnapshots ?? {})) {
        useStreamStore.getState().hydrateFromSnapshot(msgId, snap, bodyById.get(msgId));
      }
      set((state) => {
        const msgMap = new Map(state.messagesBySession);
        const prevIds = new Set((msgMap.get(sessionId) ?? []).map((m) => m.id));
        const nextIds = new Set(messages.map((m) => m.id));
        const evMap = new Map(state.eventsByMessage);
        // 已删消息的 events 缓存同步清除（防幽灵行供后续消费）
        for (const id of prevIds) if (!nextIds.has(id)) evMap.delete(id);
        // 快照消息不留旧事件表条目（消息从普通事件路径长成巨型后重载）
        for (const msgId of Object.keys(streamSnapshots ?? {})) evMap.delete(msgId);
        msgMap.set(sessionId, messages);
        for (const [msgId, evs] of Object.entries(eventsByMessage)) {
          evMap.set(msgId, evs);
        }
        return { messagesBySession: msgMap, eventsByMessage: evMap };
      });
    } catch (err) {
      set({ error: `重载会话消息失败：${(err as Error).message}` });
    }
  },

  loadMembers: async (sessionId) => {
    // 触发重试前清空旧错误——避免前一次失败提示在成功后仍然残留
    set({ membersError: null });
    try {
      const { members } = await ipc.session.get(sessionId);
      // 没有可用成员 → 会话只读（spec §7）：成员为空（JOIN 过滤后失效），或全部不可用
      // （所属插件在本工作空间已停用——被挂起的成员保留 lastRunning = true，不能按它判）。
      // 只读原因与只读态按同一份成员算出（同 selectSession）；远端会话豁免（同上——
      // 对话由对端承载，本地成员清单不参与只读判定）
      const summary = get().sessions.find((s) => s.id === sessionId);
      set({
        members,
        membersSessionId: sessionId,
        membersError: null,
        activeSessionReadOnly: isRemoteSession(summary) ? false : sessionMembersReadOnly(members),
        activeSessionReadOnlyReason: readOnlyVariant(members),
      });
    } catch (err) {
      set({ members: [], membersSessionId: null, membersError: `加载成员列表失败：${(err as Error).message}` });
    }
  },

  receivePendingDispatch: (state) => {
    // 每次推送进新一代：使在途 hydrate 的旧快照回包落地时代数失配、整包丢弃
    pendingDispatchSeq += 1;
    set((s) => {
      const next = new Map(s.pendingDispatchBySession);
      if (state.count > 0) next.set(state.sessionId, state);
      else next.delete(state.sessionId);
      return { pendingDispatchBySession: next };
    });
  },

  hydratePendingDispatches: async () => {
    // 发起即进新一代并记录：回包落地前若已有新推送/新 hydrate（代数已变），
    // 本快照视为过期，整包丢弃（见模块头 pendingDispatchSeq 注释）
    const seq = ++pendingDispatchSeq;
    try {
      const states = await ipc.session.pendingDispatches();
      if (seq !== pendingDispatchSeq) return; // 旧快照过期——丢弃，不覆盖新推送
      set((s) => {
        const next = new Map(s.pendingDispatchBySession);
        // 服务端快照为准：有则覆盖、无则清（防 flush 后残留占位）
        for (const st of states) next.set(st.sessionId, st);
        const alive = new Set(states.map((st) => st.sessionId));
        for (const key of [...next.keys()]) if (!alive.has(key)) next.delete(key);
        return { pendingDispatchBySession: next };
      });
    } catch {
      // 快照拉取失败不阻塞会话切换：推送通道到达时会自愈
    }
  },

  receiveMessage: (msg) => {
    set((state) => {
      // D10 流活跃边沿：streaming 入集 / 终态出集（列表「执行中」脉冲点）
      let streamingSessions = state.streamingSessions;
      if (msg.status === 'streaming' && !streamingSessions.has(msg.sessionId)) {
        streamingSessions = new Set(streamingSessions).add(msg.sessionId);
      } else if (msg.status !== 'streaming' && streamingSessions.has(msg.sessionId)) {
        const next = new Set(streamingSessions);
        next.delete(msg.sessionId);
        streamingSessions = next;
      }
      // D10 已读位：当前打开会话的新消息即时写平（未打开的留未读点）
      let readSeqMap = state.readSeqMap;
      if (state.activeSessionId === msg.sessionId) {
        const prev = readSeqMap[msg.sessionId] ?? 0;
        if (msg.createdAt > prev) {
          readSeqMap = { ...readSeqMap, [msg.sessionId]: msg.createdAt };
          persistReadSeq(readSeqMap);
        }
      }
      const map = new Map(state.messagesBySession);
      const existing = map.get(msg.sessionId) ?? [];
      // 按 SQLite messages.id 去重，避免初始同步回放与推送重复；同 id 的
      // 更新行（stream-relay 终态回写 body 后重推）原位替换——数据取最新、
      // 位置保持时间序不变（2026-09-06 复制/导出契约：不替换则 renderer
      // 永远停留 body='' 旧行，复制按钮粘贴空串）
      const idx = existing.findIndex((m) => m.id === msg.id);
      if (idx >= 0) {
        const next = [...existing];
        next[idx] = msg;
        map.set(msg.sessionId, next);
        return { messagesBySession: map, streamingSessions, readSeqMap };
      }
      // 新行按 (createdAt, rowId) 就位（远端会话终审修复波 F2）：插在最后一个不大于它的
      // 行之后。store 里的数组由 getMessages / loadOlder / 本地推送维持行序——本地会话的
      // 新行时间最大、插入点恒在末尾，仍走 [...existing, msg]（行为逐字不变）。远端会话的
      // 首同步超过 prepare 上限（3 秒）时，整轮被触碰的行（含比 getMessages 最近 50 行更早
      // 的）在应答之后一次推送：此前无条件追加到末尾，更早的行夹在最近 50 行之后、乱序
      // 位置就此固定（loadOlder 的游标已是 t1，再翻只会得到空页），直到重启才恢复。
      // 从末尾往前找插入点：本地会话第一次比较即停，成本 O(1)。
      let rowInsertAt = existing.length;
      while (rowInsertAt > 0 && compareTimelineOrder(existing[rowInsertAt - 1]!, msg) > 0) {
        rowInsertAt -= 1;
      }
      map.set(
        msg.sessionId,
        rowInsertAt === existing.length
          ? [...existing, msg]
          : [...existing.slice(0, rowInsertAt), msg, ...existing.slice(rowInsertAt)],
      );
      // 列表实时性（2026-09-08 主机 bug）：非当前打开会话来消息（如任务在
      // 其他会话执行）时列表毫无动静——切走切回重拉才更新。顺带同步目标
      // 会话的 lastMessageAt 并上浮置顶。sessionId 不在列表（未加载会话）
      // 时跳过——新会话列表同步由 K10 的 pullSessionList 承担。
      // 2026-09-28：只上浮、禁全量 sort——主进程排序键已是 COALESCE
      // (last_message_at, created_at)（空会话按创建时间居首），且
      // SessionSummary 无 createdAt，全量 sort 必把空会话压底、与主进程
      // 契约打架。收到最新消息的会话有效时间最大，上浮即正确位置。
      // （上段「全局 unshift」语义已由 067 排序契约（spec 2026-10-22 §4.2）
      // 接替——见下方桶内上浮。）
      // 列表实时性（语义演进 spec 2026-10-22 §4.2）：
      //   - 置顶会话：只原地更新 lastMessageAt，不移动（置顶区顺序=置顶时间）
      //   - 非置顶会话：桶内上浮——移至「未置顶且同 groupId」首个位置；不越置顶区、不越组
      //     （主进程全局序保证同桶连续，findIndex 首个命中即桶头）
      const sIdx = state.sessions.findIndex((s) => s.id === msg.sessionId);
      if (sIdx === -1) return { messagesBySession: map, streamingSessions, readSeqMap };
      const target = state.sessions[sIdx]!;
      // 中途插入的行可能比列表已记录的最新时刻更早（时钟偏移校正后「在途回复早于
      // 已落行」是稳态路径）——取较大者，lastMessageAt 不被拨回；更新的行照常推进
      const updated = {
        ...target,
        lastMessageAt: Math.max(target.lastMessageAt ?? msg.createdAt, msg.createdAt),
      };

      if (updated.pinnedAt != null) {
        const next = [...state.sessions];
        next[sIdx] = updated;
        return { messagesBySession: map, sessions: next, streamingSessions, readSeqMap };
      }
      const rest = state.sessions.filter((s) => s.id !== msg.sessionId);
      const bucketHead = rest.findIndex((s) => s.pinnedAt == null && s.groupId === updated.groupId);
      // 组内无他人（自己即桶头）：保持原相对位（过滤前 sIdx 映射到过滤后 = sIdx）
      const insertAt = bucketHead !== -1 ? bucketHead : Math.min(sIdx, rest.length);
      const sessions = [...rest.slice(0, insertAt), updated, ...rest.slice(insertAt)];
      return { messagesBySession: map, sessions, streamingSessions, readSeqMap };
    });
    // A 子系统：流式→持久化由 MessageList 通过 streamSessionId 去重处理，
    // 不在此处读 Matrix content 字段（content 已废弃）。
  },

  onIncomingEventBatch: (batch) => {
    if (batch.length === 0) return;
    set((state) => {
      const evMap = new Map(state.eventsByMessage);
      for (const e of batch) {
        let list = evMap.get(e.messageId);
        if (list == null) {
          list = [];
          evMap.set(e.messageId, list);
        }
        // 同 event 不重复（flush 边界回放保护）。按 seq 判重（桶内唯一）——
        // 按 id 判重在 id 占位/缺失时会误杀后续批次（P0-5，与 stream.store 同因）。
        // 序号集合走 WeakMap 缓存，避免每个事件对整条数组做线性去重；
        // 数组被别的写点换成新数组时缓存未命中，按新数组内容重建一次。
        let seqs = eventSeqIndex.get(list);
        if (seqs === undefined) {
          seqs = new Set(list.map((x) => x.seq));
          eventSeqIndex.set(list, seqs);
          eventSeqIndexBuilds += 1;
        }
        if (seqs.has(e.seq)) continue;
        list.push(e);
        seqs.add(e.seq);
      }
      return { eventsByMessage: evMap };
    });
  },

  sendMessage: async (body, mentionedInstanceIds, context) => {
    const { activeSessionId } = get();
    if (!activeSessionId) return undefined;
    const summary = get().sessions.find((s) => s.id === activeSessionId);
    // 远端会话分支（远端会话 · 步 1 任务 10）：不做 / 命令拦截与 // 转义——正文原样
    // 发给对端（斜杠命令是本机操作；对端的 session.send 应答器也不解释命令，文字照常
    // 落为用户消息）。直发要求自身、hub 与对端 ≥ 1.15（自身 / 对端版本未知不拦，交给
    // RPC）；不可直发时降级走任务 steer（hub ≥ 1.12 且关联非终态 out 任务）——「本机协议
    // 过旧」排最前（复验残留 D6）、但可 steer 时走同一条降级路（设计 A25），送不到才人话
    // 抛错——MentionInput 既有的「失败原话显示在输入框上方」路径呈现。远端会话恒可写：
    // 回包 readOnly 按本地成员口径算出，不写只读布尔（见下方本地路径的对称豁免）。
    if (summary !== undefined && isRemoteSession(summary)) {
      const remote = summary.remote ?? null;
      // 远端分支不读 hub store：nodes / status / groups 只有工作组、设置、看板等视图
      // 挂载时才有人维护（useHubStore.init 的调用方），会话视图不碰——没开过那些页的
      // 运行里 store 恒空，会把在线对端误判离线、steer 降级成死路（先例：DelegatedTaskCard
      // 的「不 init 则 hubProtoVer 恒 null」——生效性 ≠ 可见性）。发送时现取三份快照。
      // groupList 是 hub WS 往返（主进程默认 10 秒超时）：hub 在线但组清单失败 / 超时
      // 不挡本来能直发的消息——2 秒短超时 + 失败兜底（lib/hub-snapshot 的
      // groupListWithTimeout，输入框远端模式与状态胶囊共用同一份语义）。
      // getStatus / getNodes 是本地读，失败照旧原话抛出。
      const status = await ipc.hub.getStatus();
      // 「本机协议过旧」排最前（复验残留 D6）——与主进程引擎预检同一口径（本机可知的定论）：
      // 此前渲染层只看 hub 与对端，自身 1.14 接 hub 1.15 时把「自己过旧」说成「对方节点或
      // hub 版本过旧」。自身版本只在 getStatus 里：拿到状态快照就判，不等任何往返；载荷缺
      // clientProtoVer（旧主进程）→ 未知、不拦，走下面的既有判定。
      // 自身过旧时与「hub 过旧」走同一条降级路（设计 A25，取代 A24 的一半）：session.* 一个
      // 都发不出去——直发与轮询照旧不发、不发组清单往返（对端版本对 steer 无意义）；外派
      // 未结束任务（out 且有 taskId）且 hub ≥ 1.12 且对端在线 → 仍经 task.steer 发补充指令
      //（pin 未升的窗口里用户没有可升的版本，今天能用的能力不能先丢）。不可 steer 的会话
      // 拿到状态就立即抛自身话术；可 steer 但送不到（对端离线 / hub < 1.12）→ 同一句
      //（归因准确——引擎预检也是这句）。
      if (remoteOwnTooOld(status.clientProtoVer)) {
        if (!boundToOutTask(summary)) {
          throw new Error(REMOTE_SESSION_OWN_TOO_OLD_ERROR);
        }
        // 只读节点表（本地读）——判对端在不在线
        const nodes = await ipc.hub.getNodes();
        const online = remoteOnline(summary, {
          online: status.state === 'online',
          nodeIds: new Set(nodes.map((n) => n.nodeId)),
        });
        if (!online || !remoteSteerCapable(summary, status.hubProtoVer)) {
          throw new Error(REMOTE_SESSION_OWN_TOO_OLD_ERROR);
        }
        return steerRemoteTask(summary, body, context);
      }
      const [nodes, groupList] = await Promise.all([ipc.hub.getNodes(), groupListWithTimeout()]);
      // 组清单不可得（失败 / 超时）→ 对端版本未知，不调 peerProtoVerOf（未知不拦直发，
      // 交给 RPC；hub 真离线时下方离线分支兜住）
      const peerProtoVer = groupList === null ? null : peerProtoVerOf(remote, groupList.groups);
      // 能否直发由 lib/remote-session 的单源判：自身、hub 与对端三方过门槛（自身过旧已在
      // 上面早退；这里第三参照传，未知不拦）
      if (remoteSendCapable(status.hubProtoVer, peerProtoVer, status.clientProtoVer)) {
        // 可直发不做离线判定——主进程预检会抛同一句离线文案
        return ipc.session.send(activeSessionId, body, mentionedInstanceIds, context);
      }
      // 不可直发：hub 或对端节点不在线 → 离线文案（真实原因优先——离线时 steer 通道
      // 同样不可达，不再落到版本文案）。online = hub 连接在线 且 对端在 getNodes 应答里
      //（remoteOnline 内含 remote 为空 / nodeId 为 null → 假）
      if (
        !remoteOnline(summary, {
          online: status.state === 'online',
          nodeIds: new Set(nodes.map((n) => n.nodeId)),
        })
      ) {
        throw new Error(REMOTE_SESSION_OFFLINE_ERROR);
      }
      // 降级 steer：关联非终态 out 任务且 hub ≥ 1.12（lib/remote-session 的 remoteSteerCapable
      // ——与 MentionInput 远端模式的 steerPossible 同一判定）
      if (remoteSteerCapable(summary, status.hubProtoVer)) {
        return steerRemoteTask(summary, body, context);
      }
      throw new Error(REMOTE_SESSION_TOO_OLD_ERROR);
    }
    // / 命令拦截（spec §5.4 / 2026-09-17 §3）：仅纯命令形态
    // ^\/[A-Za-z0-9-]+\s*$（整串命令 + 可选尾空白）才拦截，混排体（如
    // '/compact @PM-agent …'）当普通消息发送。命令白名单在主进程 commands.ts
    // 维护（renderer 不存副本）——一律转发 session:command，未知/运行中/无模型
    // 配置由主进程 reject，中文 Error.message 写入 commandHint 给用户看。
    // '//' 转义为原样 '/' 发送。
    if (body.startsWith('//')) {
      body = body.slice(1);
    } else if (/^\/([A-Za-z0-9-]+)\s*$/.test(body)) {
      const command = body.slice(1).trim();
      // pending 先于 await 置位（按会话键控）：命令执行含秒级 LLM 调用，期间
      // MentionInput 显示「正在压缩…」并禁用发送；同时清掉上一条 hint 防残留
      set((s) => ({
        commandPendingBySession: new Map(s.commandPendingBySession).set(activeSessionId, command),
        commandHint: null,
      }));
      try {
        await ipc.session.command(activeSessionId, command);
        // 成功：结果以消息卡片经 session:message 推进消息流（compact →
        // CompactNotice），hint 条不重复展示返回 message
        set((s) => {
          const next = new Map(s.commandPendingBySession);
          next.delete(activeSessionId);
          return { commandPendingBySession: next, commandHint: null };
        });
      } catch (err) {
        set((s) => {
          const next = new Map(s.commandPendingBySession);
          next.delete(activeSessionId);
          return { commandPendingBySession: next, commandHint: err instanceof Error ? err.message : String(err) };
        });
      }
      return undefined;
    }
    set({ commandHint: null });
    // 不做本地乐观插入：主进程落库后经 session:message 推回 receiveMessage。
    // v2.11 Task 7：context 第 4 参透传——主进程落 messages.context_json，
    // 派发时由 context-expander 展开为正文 <user-context> 块。
    const result = await ipc.session.send(activeSessionId, body, mentionedInstanceIds, context);
    // T9 契约：readOnly=true 表示会话全部成员失效——UI 据此禁用输入（spec §7）。
    // 发送在途时用户已切走会话则不置位：旧会话回的只读布尔不该写到新会话上——true 落到可写会话
    // 会让编辑面一直禁用到下一次 loadMembers，false 落到只读会话则反过来放开输入
    if (get().activeSessionId === activeSessionId) {
      // 远端会话不会走到这里（上方远端分支已返回）——远端会话恒可写，回包 readOnly
      // 按本地成员口径算出，不写只读布尔（远端会话 · 步 1 任务 10）
      set({ activeSessionReadOnly: result.readOnly });
      // 上面只翻布尔、不写只读原因，两者在这里会分叉——新增原因字段后唯一的分叉点。只读为真时
      // 重拉一次，让布尔与原因按最新成员一起落定，不另加第二个写原因的地方。
      // 什么时候拿得到 true：主进程只在「按既有规则选得出路由目标、且该目标不可用」时拒绝发送
      //（抛错，走不到这里）；成员为空、或全部不可用但选不出目标（没有队长、也没 @ 到在册成员）
      // 时，消息照常落库不派发并返回 readOnly: true。渲染层知道只读时编辑面是禁用的，所以只有
      // 渲染层的成员陈旧（界面以为可写、主进程按最新成员算出只读）时才会走到这里
      if (result.readOnly) void get().loadMembers(activeSessionId);
    }
    return result;
  },

  createQuickSession: async (workspaceId, groupId) => {
    set({ error: null, needsDefaultAgent: false });
    const targetGroup = groupId ?? get().pendingCreateGroupId;
    try {
      const session = await ipc.session.createQuick(workspaceId);
      activateNewSession(set, session);
      set((s) => ({ inputFocusTick: s.inputFocusTick + 1 }));
      await get().selectSession(session.id);
      await assignToGroup(get, set, session.id, targetGroup, workspaceId);
      // 定位信号最后置位：归组+权威重拉完成后才 reveal——提前发会被 RoomList
      // 按 groupId=null 的临时行消费掉（折叠组展开失效，2026-10-23 主机实测）
      set({ revealSessionId: session.id });
      return true;
    } catch (err) {
      // Electron IPC 错误只保 message——以子串识别结构化错误（types.d.ts 契约）
      if ((err as Error).message.includes('NO_DEFAULT_AGENT')) {
        // 建会未成：pending 保留（引导弹窗选好默认后重试仍归组）
        set({ needsDefaultAgent: true });
      } else {
        set({ error: (err as Error).message });
      }
      return false;
    }
  },

  clearNeedsDefaultAgent: () => set({ needsDefaultAgent: false }),

  createCollabSession: async (workspaceId, title, target, groupId) => {
    set({ error: null });
    const targetGroup = groupId ?? get().pendingCreateGroupId;
    try {
      const session = await ipc.session.createCollab(workspaceId, title, target);
      // spec 2026-12-14 §4.4：通过统一发起器 / 卡片 / 克隆建会写入最近使用（⚡ 快速会话不写）
      recordRecentPreset(workspaceId, presetFromTarget(target));
      activateNewSession(set, session);
      set((s) => ({ inputFocusTick: s.inputFocusTick + 1 }));
      await get().selectSession(session.id);
      await assignToGroup(get, set, session.id, targetGroup, workspaceId);
      set({ revealSessionId: session.id });
      return true;
    } catch (err) {
      set({ error: (err as Error).message });
      return false;
    }
  },

  // 远端会话步 3（设计 2026-12-30 §5.2）：与 createCollabSession 同形的远端新建——
  // IPC 换 session.createRemote（nodeId / groupId 由主进程复核），本地收尾（激活 /
  // selectSession / 归组 / reveal）一致；失败人话写 error 回 false，零落库
  createRemoteSession: async (workspaceId, title, target, nodeId, groupId, localGroupId) => {
    set({ error: null });
    // 归组与 createCollabSession 同形：显式本地组优先，缺省回落 pendingCreateGroupId
    const targetGroup = localGroupId ?? get().pendingCreateGroupId;
    try {
      const session = await ipc.session.createRemote(workspaceId, title, target, nodeId, groupId);
      // 最近使用与 createCollabSession 同口径（统一发起器建会写入；记录的是目标班底，
      // 与运行在哪个节点无关）
      recordRecentPreset(workspaceId, presetFromTarget(target));
      activateNewSession(set, session);
      set((s) => ({ inputFocusTick: s.inputFocusTick + 1 }));
      await get().selectSession(session.id);
      await assignToGroup(get, set, session.id, targetGroup, workspaceId);
      set({ revealSessionId: session.id });
      return true;
    } catch (err) {
      set({ error: (err as Error).message });
      return false;
    }
  },

  updateSessionTarget: async (sessionId, target) => {
    set({ error: null });
    try {
      const updated = await ipc.session.updateTarget(sessionId, target);
      set((state) => {
        // 切工作空间后的过期回包不写入当前工作空间会话列表（I-3）
        if (state.currentWorkspaceId !== null && state.currentWorkspaceId !== updated.workspaceId) {
          return {};
        }
        const exists = state.sessions.some((s) => s.id === updated.id);
        const sessions = exists
          ? state.sessions.map((s) => (s.id === updated.id ? updated : s))
          : [updated, ...state.sessions];
        // 若更新的是当前激活会话，用返回的权威成员同步刷新 members 与只读态（同源算不漂移）
        if (state.activeSessionId === updated.id) {
          return {
            sessions,
            members: updated.members,
            membersSessionId: updated.id,
            // 远端会话只读豁免（远端会话 · 步 1 任务 10，同 selectSession / loadMembers）
            activeSessionReadOnly: isRemoteSession(updated) ? false : sessionMembersReadOnly(updated.members),
            activeSessionReadOnlyReason: readOnlyVariant(updated.members),
          };
        }
        return { sessions };
      });
      recordRecentPreset(updated.workspaceId, presetFromTarget(target));
      return true;
    } catch (err) {
      set({ error: (err as Error).message });
      return false;
    }
  },

  setModelOverride: async (sessionId, instanceIds, model) => {
    set({ error: null });
    try {
      const members = await ipc.session.setModelOverride(sessionId, instanceIds, model);
      set((state) => {
        // 列表行里的成员也换成回包：头部芯片在「详情成员尚未重拉」的窗口里按它显示（切走再切回不闪旧值）
        const sessions = state.sessions.map((s) => (s.id === sessionId ? { ...s, members } : s));
        // 远端会话只读豁免（远端会话 · 步 1 任务 10，同 selectSession / loadMembers）
        const summary = state.sessions.find((s) => s.id === sessionId);
        // 在途期间切走了会话：旧会话的成员不写进当前会话
        if (state.activeSessionId !== sessionId) return { sessions };
        return {
          sessions,
          members,
          membersSessionId: sessionId,
          membersError: null,
          activeSessionReadOnly: isRemoteSession(summary) ? false : sessionMembersReadOnly(members),
          activeSessionReadOnlyReason: readOnlyVariant(members),
        };
      });
      return true;
    } catch (err) {
      set({ error: (err as Error).message });
      return false;
    }
  },

  cloneSessionWithSameMembers: async (session, members, teams) => {
    const derived = deriveCloneTarget(session, members, teams);
    if (!derived.ok) {
      set({ error: derived.error });
      return false;
    }
    // 克隆未分组会话时清掉可能残留的 pendingCreateGroupId，防止误归入旧分组
    if (derived.groupId === null && get().pendingCreateGroupId !== null) {
      set({ pendingCreateGroupId: null });
    }
    return get().createCollabSession(
      session.workspaceId,
      undefined,
      derived.target,
      derived.groupId ?? undefined,
    );
  },

  bumpMentionTrigger: (kind) =>
    set((s) => ({
      mentionTrigger: { kind, tick: (s.mentionTrigger?.tick ?? 0) + 1 },
      mentionScope: kind,
    })),

  consumeMentionTrigger: () => set({ mentionTrigger: null }),

  openMentionScope: (kind) => set({ mentionScope: kind }),

  closeMentionScope: () => set({ mentionScope: null }),

  reset: () => {
    set({
      sessions: [],
      activeSessionId: null,
      messagesBySession: new Map(),
      eventsByMessage: new Map(),
      members: [],
      membersSessionId: null,
      loading: false,
      error: null,
      currentWorkspaceId: null,
      needsDefaultAgent: false,
      activeSessionReadOnly: false,
      activeSessionReadOnlyReason: 'empty',
      inputFocusTick: 0,
      pendingCreateGroupId: null,
      revealSessionId: null,
      mentionTrigger: null,
      mentionScope: null,
      loadingOlderBySession: new Map(),
      hasMoreBySession: new Map(),
      loadOlderError: null,
      membersError: null,
      commandHint: null,
      commandPendingBySession: new Map(),
    });
  },
}));

/**
 * 建会后归组（分组建会入口编排）：moveToGroup + 重拉权威序；pending 用后即清。
 * 归组失败只写 error 提示——会话已建不回滚（返回 true 语义不变）。
 */
async function assignToGroup(
  get: () => SessionState,
  set: (updater: (state: SessionState) => Partial<SessionState>) => void,
  sessionId: string,
  targetGroup: string | null | undefined,
  workspaceId: string,
): Promise<void> {
  if (!targetGroup) return;
  set(() => ({ pendingCreateGroupId: null }));
  try {
    await ipc.session.moveToGroup(sessionId, targetGroup);
    // await 权威重拉（非 void refresh）：调用方在会话 groupId 落定后才发定位信号
    await get().loadSessions(workspaceId);
  } catch (err) {
    set(() => ({ error: `移入分组失败：${(err as Error).message}` }));
  }
}

/** 新建会话置顶加入列表并设为激活（消息/成员由随后 selectSession 拉取） */
function activateNewSession(
  set: (updater: (state: SessionState) => Partial<SessionState>) => void,
  session: SessionSummary,
): void {
  set((state) => ({
    sessions: [session, ...state.sessions.filter((s) => s.id !== session.id)],
    activeSessionId: session.id,
  }));
}

/**
 * 系统行到达后重拉当前会话成员的尾部防抖窗口（评审跟进）：协作会话里一批派发链落定就是一串
 * 系统行（回执 / 里程碑 / 模型提示行）——逐行重拉会连续发 IPC 并让订阅 members 的界面反复重渲染。
 */
export const MEMBERS_REFRESH_DEBOUNCE_MS = 150;

/**
 * 全局会话通道订阅（在 App.tsx 顶层调用一次）。
 * 订阅 session 命名空间两条通道：
 *   - session:message             → 实时消息行（session-service / p2p 发送方统一走此通道）
 *   - session:message_event_batch → 流式 events 批量推送（thinking/tool_call 等增量）
 * 同一份 event batch 同时喂给 session.store（累积到 eventsByMessage，重启还原用）
 * 和 stream.store（聚合到 streams，UI 实时渲染用），保证两条路径数据一致。
 * 返回 unsubscribe 函数。
 */
export function subscribeSessionChannels(): () => void {
  // 模型提示行（spec 2026-12-15 §9.7：切换 / 恢复默认 / 删供应商清会话临时模型时落的系统行，
  // 主进程 insertModelNotice 恒 sender='system'）到达 → 重拉当前会话成员：头部芯片与会话成员面板
  // 读的是 members（sessionModel / configuredModel），不重拉会停在切换前的模型上。
  // 尾部防抖：窗口内再来系统行只往后推，到点只重拉一次，拉的是此刻的激活会话
  let membersRefreshTimer: number | null = null;
  const scheduleMembersRefresh = (): void => {
    if (membersRefreshTimer !== null) window.clearTimeout(membersRefreshTimer);
    membersRefreshTimer = window.setTimeout(() => {
      membersRefreshTimer = null;
      const store = useSessionStore.getState();
      if (store.activeSessionId !== null) void store.loadMembers(store.activeSessionId);
    }, MEMBERS_REFRESH_DEBOUNCE_MS);
  };
  const off1 = ipc.session.onMessage((msg) => {
    const sessionStore = useSessionStore.getState();
    sessionStore.receiveMessage(msg);
    if (msg.sender === 'system' && sessionStore.activeSessionId === msg.sessionId) {
      scheduleMembersRefresh();
    }
  });
  const off2 = ipc.session.onMessageEventBatch((batch) => {
    useSessionStore.getState().onIncomingEventBatch(batch);
    useStreamStore.getState().applyEventBatch(batch);
  });
  // K10：主进程会话列表变化 → 轻量刷新列表（不动激活会话、不加载消息）。
  // 插件总闸（R10 & I-1）：主进程在插件启停两个方向写完后都广播本通道，所以除列表外还重拉
  //   - 当前会话成员（成员侧栏 / @ 菜单 / 只读态上的不可用标记）
  //   - 当前工作空间的 agent 成员与团队（看板执行者、团队面板、右键克隆与发起器均读它）
  // 没有这几步，停在会话 / 看板视图里去资源库启停插件再回来，看到的还是旧标记。
  // loadMembers / loadTeams 内部自捕获错误（失败只写各自的 error 字段），这里不必再包 try。
  const off3 = ipc.session.onListChanged(() => {
    const sessionStore = useSessionStore.getState();
    sessionStore.pullSessionList();
    if (sessionStore.activeSessionId) void sessionStore.loadMembers(sessionStore.activeSessionId);
    const workspaceId = sessionStore.currentWorkspaceId;
    if (workspaceId) {
      const agentStore = useAgentStore.getState();
      void agentStore.loadMembers(workspaceId);
      void agentStore.loadTeams(workspaceId);
    }
  });
  // 启动期消息排队占位态（2026-11-13）：RouterService 未就绪时用户消息入队，
  // 主进程推 count>0 → 列表底部显示「正在启动智能体」占位；补派发后推 count=0 移除。
  const off4 = ipc.session.onPendingDispatch((state) =>
    useSessionStore.getState().receivePendingDispatch(state),
  );
  // 首次挂载补齐一次快照（推送可能早于窗口 ready 丢失）
  void useSessionStore.getState().hydratePendingDispatches();
  return () => {
    if (membersRefreshTimer !== null) window.clearTimeout(membersRefreshTimer);
    off1();
    off2();
    off3();
    off4();
  };
}

/**
 * DevTools 诊断钩子：Console 里运行 __momoDebug() 输出当前会话消息行与流聚合键。
 * 用于排查嵌套展示断链（dispatch chip 查找键 ↔ 子消息行 streamSessionId ↔ streams key）。
 */
if (typeof window !== 'undefined') {
  (globalThis as unknown as Record<string, unknown>).__momoDebug = (): unknown => {
    const s = useSessionStore.getState();
    const st = useStreamStore.getState();
    const active = s.activeSessionId;
    const msgs = (active ? s.messagesBySession.get(active) : [])?.map((m) => ({
      id: m.id.slice(0, 8),
      stream: m.streamSessionId?.slice(0, 8) ?? null,
      parent: m.parentStreamSessionId?.slice(0, 8) ?? null,
      sender: m.sender.slice(0, 16),
      status: m.status,
    }));
    return { activeSession: active?.slice(0, 8) ?? null, messages: msgs, streamKeys: [...st.streams.keys()].map((k) => k.slice(0, 8)) };
  };
}
