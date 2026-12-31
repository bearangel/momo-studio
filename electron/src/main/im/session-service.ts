// electron/src/main/im/session-service.ts
//
// SessionService（v2.0.0 P1 Task 7）——用户消息写入 + 目标解析 + 进程内路由。
// 取代原 im/ipc.handlers.ts 内联的 sendUserMessage + decide-response 的 Matrix 语义，
// 全链纯 SQLite + 进程内路由，无 Matrix 依赖。
//
// 消息写路径（spec）：
//   INSERT messages（source='local'）→ touch sessions.last_message_at
//   → push session:message 到 renderer → P2P 广播（fire-and-forget）
//   → 冲突检测（失败不阻塞）→ resolveTarget → router.routeUserChat
//
// 依赖注入（与 router-bootstrap 的 setBridgeRouter 同法）：
//   - setSessionRouter：RouterService 由 router-bootstrap lazy 启动后注入；null 表示未就绪
//
// 推送目标窗口动态解析（BrowserWindow.getAllWindows()[0]，与 stream-relay.pushSessionMessage
// 同法）——不持模块级窗口引用。对 electron 的访问经 loadElectronApis 惰性取用，
// 模块在测试进程（无 Electron 运行时）可安全加载。

import {
  insertMessage,
  listRecentMessagesBySession,
  type MessageRow,
} from '../storage/messages/repo';
import { getSession, touchSessionLastMessage } from '../storage/sessions/repo';
// /compact 运行中拒绝判定（spec §5.4）：只读 runner 注册表。与文件头 SessionRouter
// 「避免直接依赖 agent 模块」不冲突——runtime-registry 对本模块的反向引用仅经
// router-bootstrap 动态 import，无静态回边。
// 终审修复 B2：reconfigureScopeRuntime 与 isSessionRunning 同源同边（本模块对
// runtime-registry 的静态边既有，此处只扩导入名、不新增环内边）。
import { isSessionRunning, reconfigureScopeRuntime } from '../agent/runtime-registry';
// /compact 压缩（spec §4.5）：主进程 CompactionService 生成结构化摘要并写
// session_compactions（covered_until 驱动历史收缩）；序列化复用 T2 纯函数
import {
  generateCompaction,
  upsertSessionCompaction,
  appendCompactedSkillRefs,
} from '../compaction/service';
import { serializeMessages } from '../compaction/serialize';
// messages 行 → LLMMessage 形状的映射单点（sender→role 启发式唯一 owner）
import { messageToContext } from '../memory/context-map';
import type { LLMMessage } from '../agent/llm-provider';
import { detectConflict } from '../task/conflict-detector';
import { activateMentionedTasks } from '../task/activation';
import { listTasks, getTask, hasActiveOutboundTask } from '../storage/tasks/repo';
// 远端会话 · 步 1 任务 6：远端绑定会话的发送闸（主节点副本不能在本机发消息）
import { isRemoteBoundSession } from '../storage/sessions/remote-bindings';
import { applyFirstMessageTitle } from './session-naming';
import {
  getSessionMembersInfo,
  sessionMembersReadOnly,
  type SessionMemberInfo,
} from './session-ops';
import { SESSION_COMMANDS, isKnownSessionCommand, COMPACT_ACK_EVENT_TYPE } from './commands';
import type { MessageContext } from '../../../../renderer/src/ipc/types';
import { loadElectronApis } from '../electron-access';
import { logger } from '../logger';
// 插件总闸的拒绝错误：取自叶子模块 definition-availability（只依赖 plugin/registry 与 storage/db，
// 无静态回边——与上方 isSessionRunning 的引入同理，不构成 im → agent → im 环）
import { AgentUnavailableError } from '../agent/definition-availability';

/** 进程内路由器最小契约（RouterService 的结构子集；避免直接依赖 agent 模块防循环引用） */
interface SessionRouter {
  routeUserChat(input: {
    sessionId: string;
    assignmentId: string;
    body: string;
    streamSessionId?: string;
    /** v2.3：系统 kickoff 消息（车道无条件派发 + 注册覆盖语义） */
    systemKickoff?: boolean;
    /** v2.3：kickoff 来源任务 id（车道注册；手输消息为 null） */
    sourceTaskId?: string | null;
    /** v2.11：输入框上下文（RouterService 展开后随 task-config / steer 下发） */
    context?: MessageContext;
  }): Promise<void>;
}

/** 模块级注入：router-bootstrap ensureRouterService 注入 / destroyRouterService 置空 */
let router: SessionRouter | null = null;

export function setSessionRouter(svc: SessionRouter | null): void {
  router = svc;
}

// ─── 启动期待派发队列（2026-11-13 实机 P0 补强）─────────────────────────────
//
// 背景：RouterService 由首个 runner 注册时 lazy 启动，而 runner 注册要等各
// agent 预热池 boot 完成——真机实测启动期约 50s。该窗口内用户发的消息此前
// **只落库不派发**（仅一条 warn 日志），UI 无任何反馈 → 用户体感「agent 不回复」。
//
// 现在：入队 + 推 renderer 占位态（agent 侧「正在启动智能体」气泡，让用户看到
// agent 在动）；RouterService 就绪后由 router-bootstrap 调
// flushPendingDispatches() 按入队顺序补派发，占位消失、真实流式回复接管。

/** 一条待派发的用户消息（字段与 routeUserChat 入参一一对应 + UI 展示用身份） */
interface PendingDispatch {
  sessionId: string;
  assignmentId: string;
  body: string;
  systemKickoff: boolean;
  sourceTaskId: string | null;
  context?: MessageContext;
  /** 占位气泡展示用（路由目标成员的名字 / emoji，入队时快照） */
  agentName: string;
  iconEmoji: string;
  enqueuedAt: number;
}

/** 推送 renderer 的占位态载荷（session:pendingDispatch 通道） */
export interface PendingDispatchState {
  sessionId: string;
  /** 该会话待派发条数；0 = 队列已清空（renderer 据此移除占位气泡） */
  count: number;
  /** 超过等待阈值仍未就绪 → UI 转红提示可重发（消息不丢，就绪后仍会派发） */
  timedOut: boolean;
  /** 最近一条的 agent 名字/emoji（占位气泡头部展示） */
  agentName: string;
  iconEmoji: string;
}

/** 队列上限：启动期用户手速上限远低于此；超限丢最旧并留痕（防异常堆积） */
const PENDING_DISPATCH_LIMIT = 50;
/** 占位超时提示阈值（只影响 UI 提示，不丢消息） */
const PENDING_DISPATCH_TIMEOUT_MS = 60_000;

const pendingDispatches: PendingDispatch[] = [];
/** sessionId → 占位超时提示定时器（每会话一个，新入队重置） */
const pendingTimers = new Map<string, NodeJS.Timeout>();
/** 已提示超时的会话（快照拉取时带上 timedOut，供 renderer 首挂载还原红态） */
const pendingTimedOut = new Set<string>();

function pendingCountOf(sessionId: string): number {
  let n = 0;
  for (const p of pendingDispatches) if (p.sessionId === sessionId) n += 1;
  return n;
}

/** 推送该会话的最新占位态（count=0 即「已清空」信号） */
function notifyPendingDispatch(sessionId: string, timedOut: boolean): void {
  const mine = pendingDispatches.filter((p) => p.sessionId === sessionId);
  const last = mine[mine.length - 1];
  const state: PendingDispatchState = {
    sessionId,
    count: mine.length,
    timedOut: mine.length > 0 ? timedOut : false,
    agentName: last?.agentName ?? '',
    iconEmoji: last?.iconEmoji ?? '',
  };
  pushToMainWindow('session:pendingDispatch', state);
}

function enqueuePendingDispatch(p: PendingDispatch): void {
  // 顺序承诺（2026-11-13 审查核实）：调用点（sendUserMessage）在 insertMessage
  // 落库之后才入队——超限丢最旧丢的只是「派发」，消息本体已在 message_events
  //（时间线可见，仅不派发回复），与「超时不丢消息」语义一致。
  pendingDispatches.push(p);
  pendingTimedOut.delete(p.sessionId);
  if (pendingDispatches.length > PENDING_DISPATCH_LIMIT) {
    const dropped = pendingDispatches.shift();
    logger.warn('启动期派发队列超限，丢弃最旧一条', { sessionId: dropped?.sessionId });
    if (dropped) notifyPendingDispatch(dropped.sessionId, false);
  }
  notifyPendingDispatch(p.sessionId, false);

  const existing = pendingTimers.get(p.sessionId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    pendingTimers.delete(p.sessionId);
    // 仍未就绪 → 只提示可重发，消息留在队列里等 flush
    if (pendingCountOf(p.sessionId) > 0) {
      pendingTimedOut.add(p.sessionId);
      notifyPendingDispatch(p.sessionId, true);
    }
  }, PENDING_DISPATCH_TIMEOUT_MS);
  timer.unref?.();
  pendingTimers.set(p.sessionId, timer);
}

// ─── 启动期待派发队列（session-service，spec 2026-11-13）─────────────────
//
// 队列态既推送（session:pendingDispatch）也可拉取（session:pendingDispatches）：
// 推送在窗口 ready 之前发出会丢失（启动期首条消息的典型时序），renderer 挂载/
// 切会话时拉一次快照补齐。
export function listPendingDispatchStates(): PendingDispatchState[] {
  const bySession = new Map<string, PendingDispatch[]>();
  for (const p of pendingDispatches) {
    const arr = bySession.get(p.sessionId);
    if (arr) arr.push(p);
    else bySession.set(p.sessionId, [p]);
  }
  return [...bySession.entries()].map(([sessionId, list]) => {
    const last = list[list.length - 1];
    return {
      sessionId,
      count: list.length,
      timedOut: pendingTimedOut.has(sessionId),
      agentName: last?.agentName ?? '',
      iconEmoji: last?.iconEmoji ?? '',
    };
  });
}

/**
 * 按入队顺序补派发全部待发消息（router-bootstrap 在 RouterService 就绪后调用）。
 * 无 router 时 no-op（幂等：多次调用安全）。单条失败只 warn，不阻断后续。
 *
 * drain 串行化（2026-11-13 审查跟进）：flush 进行中 sendUserMessage 不再走
 * 直路由（见 sendUserMessage 的 router && !flushing 判定）而继续入队——否则
 * drain 的逐条 await 期间，后发的新消息可经直路由超越队内更早消息，同会话
 * 启动窗口内出现处理序倒挂。drain 用 while 循环消化期间新入队消息，收尾才
 * 放行直路由。重入（drain 中再调 flush）直接返回，由在途循环接管。
 */
let flushingPendingDispatches = false;

export async function flushPendingDispatches(): Promise<void> {
  if (!router) return;
  if (flushingPendingDispatches) return;
  flushingPendingDispatches = true;
  try {
    while (pendingDispatches.length > 0) {
      const batch = pendingDispatches.splice(0, pendingDispatches.length);
      const touched = new Set(batch.map((p) => p.sessionId));
      const active = router;
      for (const p of batch) {
        try {
          await active.routeUserChat({
            sessionId: p.sessionId,
            assignmentId: p.assignmentId,
            body: p.body,
            systemKickoff: p.systemKickoff,
            sourceTaskId: p.sourceTaskId,
            ...(p.context ? { context: p.context } : {}),
          });
        } catch (err) {
          logger.warn('补派发失败（消息已落库，不重试）', {
            sessionId: p.sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      for (const sessionId of touched) {
        const t = pendingTimers.get(sessionId);
        if (t) clearTimeout(t);
        pendingTimers.delete(sessionId);
        pendingTimedOut.delete(sessionId);
        notifyPendingDispatch(sessionId, false);
      }
      logger.info('启动期消息补派发完成', { count: batch.length, sessions: touched.size });
    }
  } finally {
    flushingPendingDispatches = false;
  }
}

/** 测试用：清空队列与定时器 */
export function __resetPendingDispatchesForTest(): void {
  for (const t of pendingTimers.values()) clearTimeout(t);
  pendingTimers.clear();
  pendingTimedOut.clear();
  pendingDispatches.length = 0;
  flushingPendingDispatches = false;
}

/** 测试用：当前队列快照（只读） */
export function __pendingDispatchesForTest(): ReadonlyArray<Readonly<PendingDispatch>> {
  return pendingDispatches.map((p) => ({ ...p }));
}

/**
 * 推送到当前主窗口 renderer（动态解析）。
 *
 * 2026-11-04 主机 P0：此前经 setSessionMainWindow 注入的模块级引用，在 macOS
 * 关窗 → dock 重新激活重建窗口后仍指向已销毁旧窗口——pushMessageRow 判
 * isDestroyed 即静默丢弃，用户消息落库但 renderer 永不显示（同期 agent 行走
 * stream-relay 动态解析正常显示）。同一通道（session:message）两种窗口解析
 * 即契约漂移；本模块全部推送统一按推送时点解析当前窗口，与
 * stream-relay.pushSessionMessage / write-blocked-emit 同法。非 Electron 环境
 * （测试 / headless / runtime 子进程）静默跳过。
 */
function pushToMainWindow(channel: string, ...args: unknown[]): void {
  const { BrowserWindow } = loadElectronApis();
  if (!BrowserWindow) return;
  const win = BrowserWindow.getAllWindows()[0];
  if (!win || win.isDestroyed()) return;
  win.webContents.send(channel, ...args);
}

/**
 * 通知 renderer：agent 运行态变化（启动/停止/自动恢复完成），让其重新同步 running 状态。
 * v2.0 P1 Task 12：原属 matrix/sync-manager（随 Matrix 全家删除迁此）——推送通道
 * 名 'agent:runtimeChanged' 保持不变，renderer 订阅方无感知。
 */
export function broadcastRuntimeChanged(): void {
  pushToMainWindow('agent:runtimeChanged');
}

/**
 * K10：通知 renderer 会话列表已变化（主进程主动新建执行会话——定时任务到点
 * 自动放行/手动启动走 createdNewRoom 路径）。sessions 列表原本只在进 IM 视图
 * 时拉取，停留 IM 视图的用户看不到新执行会话（切走再切回才出现）。
 * renderer 收到后轻量重拉列表（不动激活会话）。
 */
export function broadcastSessionListChanged(): void {
  pushToMainWindow('session:listChanged');
}

/**
 * 无团多成员会话建会/换目标后的基础作用域 leader 重配（spec 2026-12-14 §4.3）：
 * 若 leader 的基础作用域（teamId: null）常驻池已热起，其旧 AGENT_CONFIG.subAgents 可能不含
 * 刚选入的新子成员；fire-and-forget 触发配置代际刷新，不停机、不阻塞调用方、失败仅 warn。
 * 团队会话（teamId !== null）走独立团队作用域懒拉起，单人会话无派发需求，均跳过。
 *
 * 终审修复 B2（= 验收 D3）：从 session.ipc.handlers 抽成共享导出（此前只有两个 IPC
 * handler 走这里——子节点 session.open 建出的无团多成员会话与 M5.3 团队外派建会都
 * 缺这一步，leader 池在会话建立前已热起时队长整个会话生命周期拿不到派发面）。
 * 四路共用：session:createCollab / session:updateTarget 两个 IPC handler、子节点
 * session.open 应答器（经 RemoteSessionChildDeps 预加载动态 import——hub/index 在大环上，
 * 本模块对它的静态 import 不经此函数直达子进程侧）、hub/delegation-ports 的 M5.3
 * 团队外派建会。入参改会话 id：成员数 / leader / teamId 现读（getSessionMembersInfo +
 * getSession），与 toSummary 的投影同源；四路调用点不再各自备一份 summary。
 */
export function maybeReconfigureBaseLeader(sessionId: string): void {
  if (getSession(sessionId)?.teamId != null) return;
  const members = getSessionMembersInfo(sessionId);
  if (members.length <= 1) return;
  const leader = members.find((m) => m.isLeader);
  if (!leader) return;
  void reconfigureScopeRuntime({ instanceId: leader.instanceId, teamId: null }).catch((err) => {
    logger.warn('无团多人会话 leader 基础作用域重配失败（不影响建会/换目标）', {
      sessionId,
      leaderInstanceId: leader.instanceId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * 目标解析（v25 Task 9，spec §4.6 / D5——leader 接待语义）：
 *   1. 显式 mention → 第一个被 @ 且有效（仍在 ws）的成员直答，leader 不插嘴
 *   2. 非 @ 消息 → 会话内 is_leader=1 且有效成员接待（建会时快照，spec §3.3）
 *   3. 无 leader（历史会话 / leader 已失效）→ null（不派发任何 agent）
 *
 * 失效过滤：getSessionMembersInfo 的 JOIN（session_members × workspace_agent_members）
 * 天然剔除已被移出 workspace 的成员——快照行残留但成员表无行的「失效成员」不参与
 * 接待判定，也不算作会话的有效成员（readOnly 判定同源）。
 *
 * 注：sendUserMessage 只处理本地用户消息（单用户应用，所有消息 sender='owner'），
 * v1.x decide-response 的 isOwnerMessage 守卫在结构上已满足。
 */
export function resolveTarget(sessionId: string, mentionedInstanceIds: string[]): string | null {
  return pickRoutingTarget(getSessionMembersInfo(sessionId), mentionedInstanceIds);
}

/** 路由选目标纯函数：mention 优先 → leader 接待；无 leader → null */
function pickRoutingTarget(
  members: SessionMemberInfo[],
  mentionedInstanceIds: string[],
): string | null {
  const mentioned = mentionedInstanceIds.find((id) =>
    members.some((m) => m.instanceId === id),
  );
  if (mentioned) return mentioned;
  return members.find((m) => m.isLeader)?.instanceId ?? null;
}

/**
 * sendUserMessage 返回：readOnly=true 表示会话没有可用成员——成员全部失效（被移出 ws）或
 * 全部不可用（所属插件在本工作空间已停用，spec 2026-12-05-plugin-master-switch-agents §3.3(d)），
 * renderer 据此禁用输入。判定单点 sessionMembersReadOnly。
 */
export interface SendUserMessageResult {
  readOnly: boolean;
}

/**
 * 用户消息写入路径：INSERT → touch → 推 renderer → P2P 广播 → 冲突检测 → 路由到目标 agent。
 *
 * - 会话不存在直接抛错（调用方 IPC 层转 renderer 错误提示）
 * - P2P 广播与冲突检测均为非阻塞路径：失败不影响消息落库与路由
 * - 无 router（RouterService 未启动）或无目标（无 leader / 全失效）时跳过路由，消息仍落库
 * - 目标不可用（所属插件在本工作空间已停用，spec 2026-12-05-plugin-master-switch-agents
 *   §3.3(d)）：目标按既有规则在全成员里选（mention 优先 → leader）——
 *     用户消息：不落库，在 insertMessage 之前抛 AgentUnavailableError；
 *     系统 kickoff：不派发、不抛（记 warn），消息照常落库——只是兜底，启动 / 恢复在入口拒绝；
 *     目标本来就选不出（无 leader）：行为不变，落库、不派发
 * - 首条用户消息落库后接线 applyFirstMessageTitle 截断占位（T8 命名服务，内部守卫
 *   仅占位态生效，重复调用不覆盖）
 * - 返回 readOnly：会话内没有可用成员（全部被移出 ws，或全部不可用）时为 true（spec §7「会话只读」）
 */
export async function sendUserMessage(input: {
  sessionId: string;
  body: string;
  mentionedInstanceIds?: string[];
  /**
   * 系统 kickoff 消息（executor 放行时经 runtime-init 注入）：跳过冲突检测
   * 与 #T 激活两个用户语义钩子。kickoff 正文天然含 #T 任务 id（【任务启动】
   * #T-xxx），不跳过会误触发「切换任务」冲突弹窗，并把描述里提及的其他任务
   * 激活到执行会话。消息落库 / P2P 广播 / 路由派发不受影响。
   */
  systemKickoff?: boolean;
  /**
   * v2.3 会话车道：系统 kickoff 消息携带来源任务 id，经路由层注册车道；
   * 用户手输消息不传（注册时 taskId 记 null）。
   */
  sourceTaskId?: string | null;
  /**
   * v2.11：输入框上下文（metadata 级 MessageContext）。落库 messages.context_json、
   * 随 P2P 广播与 routeUserChat 透传（RouterService 展开后下发子进程）。
   */
  context?: MessageContext;
  /** 指定落库消息 id（远端会话 session.send 用对端 clientMessageId；缺省随机 UUID） */
  messageId?: string;
  /**
   * 远端来源（session.send 经 hub 发来）：消息行 source='hub'；跳过冲突检测与
   * #T 激活两个用户语义钩子（与 systemKickoff 同款跳过），路由照常发生。
   */
  remoteOrigin?: boolean;
}): Promise<SendUserMessageResult> {
  // 远端会话 · 步 1 §7.3：闸的判据是「远端绑定会话（任意状态）」——主节点副本
  // 不能本机路由（没有本地成员），消息经远端会话引擎的 session.send 走。
  // 登记会话不在绑定表里，子节点应答器路径（remoteOrigin:true）不受此闸影响。
  if (isRemoteBoundSession(input.sessionId)) {
    throw new Error('远端会话不能在本机发送');
  }
  const session = getSession(input.sessionId);
  if (!session) throw new Error(`会话不存在: ${input.sessionId}`);

  // 只读跟踪会话服务端闸（P2 S6，终审 Finding #4 清偿）：delegation_role='out'
  // 任务的执行会话拒绝一切用户消息——P1 renderer 已隐藏 composer（SessionSummary
  // readOnly，T17），本闸兜底直连 IPC / 异常路径（判定与 SessionSummary 派生
  // 同源：非终态 out 行才拦，任务完结后随 UI 一并解锁）。闸查询失败放行
  // （warn 留痕）——DB 异常时不得拖垮全部会话的消息主链，退化为 UI 层 readOnly 面。
  let gated = false;
  try {
    gated = hasActiveOutboundTask(input.sessionId);
  } catch (err) {
    logger.warn('只读跟踪会话闸查询失败（放行，退化 UI readOnly 面）', {
      sessionId: input.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (gated) {
    throw new Error('只读跟踪会话：操作经请求面板进行');
  }

  // 选目标（mention 优先 → leader 接待，pickRoutingTarget）——提前到落库之前，只为做到零副作用：
  // 目标不可用（所属插件在本工作空间已停用，spec 2026-12-05-plugin-master-switch-agents §3.3(d)）
  // 的用户消息在这里拒绝，消息行一行不写。派发仍在落库之后（见下方派发段），落库后各钩子的顺序不变。
  const members = getSessionMembersInfo(input.sessionId);
  const target = pickRoutingTarget(members, input.mentionedInstanceIds ?? []);
  const targetMember = target === null ? undefined : members.find((m) => m.instanceId === target);
  if (targetMember?.unavailableReason != null && !input.systemKickoff) {
    // 文案表「发消息」：目标是队长带「主 agent 」前缀，@ 到的非队长成员不带
    const subject = targetMember.isLeader ? `主 agent「${targetMember.agentName}」` : `「${targetMember.agentName}」`;
    throw new AgentUnavailableError(`${subject}所属插件在本工作空间已停用——启用插件后再发送，或 @ 一位可用成员`);
  }
  const targetUnavailable = targetMember?.unavailableReason != null;

  const msg = insertMessage({
    ...(input.messageId !== undefined ? { id: input.messageId } : {}),
    sessionId: input.sessionId,
    sender: 'owner', // 单用户应用：本地用户消息统一 sender='owner'（取代 Matrix user id；
    // 该字面量与 session-naming 的 firstUser 过滤条件构成契约，测试锁死）
    eventType: 'm.room.message', // 事件类型字符串保留（renderer 渲染分支依赖；P2 收敛命名）
    body: input.body,
    ...(input.remoteOrigin ? { source: 'hub' as const } : {}),
    workspaceId: session.workspaceId,
    // kickoff 行携带来源任务 id（renderer locateTaskExecution 锚点）；用户手输
    // 消息 sourceTaskId 恒缺省 → null，行为不变。与 agent 回复行的 chainTaskId
    // 分属两个 ID 空间（boundary-rules），本列只落任务板任务 id。
    taskId: input.sourceTaskId ?? null,
    ...(input.context ? { contextJson: JSON.stringify(input.context) } : {}),
  });
  touchSessionLastMessage(input.sessionId);
  pushMessageRow(msg);

  // v2.11：空正文 + context 非空时，首条消息命名回退到 skill 名 / 文件 basename / 文件夹末段名
  const titleSource =
    input.body !== '' || !input.context
      ? input.body
      : input.context.skills[0]?.name ??
        input.context.files[0]?.path.split('/').pop() ??
        input.context.folders?.[0]?.path.replace(/\/+$/, '').split('/').pop() ??
        '';
  applyFirstMessageTitle(input.sessionId, titleSource);

  // 冲突检测（沿用 im:send 的保护语义：失败不阻塞消息发送）。
  // systemKickoff：executor 注入的系统消息不做冲突检测——kickoff 正文自带
  // #T 任务 id，检测必然命中「会话内 in_progress + mention 其他任务」误报
  // remoteOrigin：对端经 session.send 发来的消息同样跳过（用户语义钩子只认本机输入）
  if (!input.systemKickoff && !input.remoteOrigin) {
    try {
      const conflict = detectConflict(input.sessionId, input.body, {
        findInProgressTaskByRoom: (sessionId) =>
          // D4（Oracle MUST FIX 1）：dispatch 簿记行 executionSessionId=协作会话
          // roomId——不过滤则跑链会话里提及任意 #T 任务即误报冲突，preempt 策略
          // 下还会 repo 级改态把簿记行卡死在 paused
          listTasks({
            executionSessionId: sessionId,
            status: 'in_progress',
            excludeOrigin: 'dispatch',
            limit: 1,
          })[0] ?? null,
        getTask,
      });
      if (conflict) {
        pushToMainWindow('im:conflict', conflict);
      }
    } catch (err) {
      logger.warn('冲突检测失败（不阻塞消息发送）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // #T mention 激活（v2.3）：可激活任务拉到本会话执行（spec §6）。
  // systemKickoff：同上跳过——kickoff 描述里的 #T 引用是上下文不是用户意图。
  // remoteOrigin：同上跳过（远端消息里的 #T 不激活本机看板任务）。
  // activateMentionedTasks 内部逐任务 try/catch——此处再包一层防御。
  if (!input.systemKickoff && !input.remoteOrigin) {
    try {
      activateMentionedTasks(input.sessionId, input.body);
    } catch (err) {
      logger.warn('#T 激活钩子异常（不阻塞消息发送）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 派发：目标与成员是落库前选好的（见上方选目标段）。能带着不可用目标走到这里的只有系统
  // kickoff——用户消息已在落库前拒绝
  if (target && !targetUnavailable) {
    if (router && !flushingPendingDispatches) {
      // routeUserChat.assignmentId：RouterService 现行契约字段（值即 instance_id），
      // 随 Task 9 路由改造一并更名。drain 进行中不入直路由（见
      // flushPendingDispatches 头注——防新消息超越队内更早消息）。
      await router.routeUserChat({
        sessionId: input.sessionId,
        assignmentId: target,
        body: input.body,
        systemKickoff: input.systemKickoff === true,
        sourceTaskId: input.sourceTaskId ?? null,
        ...(input.context ? { context: input.context } : {}),
      });
    } else {
      // router 缺席（RouterService 尚未 lazily 启动）或 drain 进行中——入队
      // 而非丢弃/直路由：推 renderer 占位气泡（agent「正在启动智能体」），
      // RouterService 就绪后由 router-bootstrap flush 补派发；drain 场景由
      // 在途循环按序消化。
      enqueuePendingDispatch({
        sessionId: input.sessionId,
        assignmentId: target,
        body: input.body,
        systemKickoff: input.systemKickoff === true,
        sourceTaskId: input.sourceTaskId ?? null,
        ...(input.context ? { context: input.context } : {}),
        agentName: targetMember?.agentName ?? '',
        iconEmoji: targetMember?.iconEmoji ?? '',
        enqueuedAt: Date.now(),
      });
      logger.info('RouterService 未就绪，消息入队等待补派发', {
        sessionId: input.sessionId,
        target,
        queued: pendingCountOf(input.sessionId),
      });
    }
  } else if (target) {
    // 系统 kickoff 的目标不可用：消息照常落库，但不派发、不抛（记 warn 留痕）。这只是兜底——
    // 启动 / 恢复两条路径在入口拒绝（设计 2026-12-05-plugin-master-switch-agents R20），执行器也跳过
    logger.warn('系统 kickoff 的路由目标不可用（所属插件在本工作空间已停用），跳过派发', {
      sessionId: input.sessionId,
      target,
      unavailableReason: targetMember?.unavailableReason,
      sourceTaskId: input.sourceTaskId ?? null,
    });
  }
  return { readOnly: sessionMembersReadOnly(members) };
}

/** 推送 SQLite MessageRow 到 renderer（与 im:message 载荷形状对齐，跨 IPC 一致） */
function pushMessageRow(msg: MessageRow): void {
  pushToMainWindow('session:message', msg);
}

// ─── 会话命令（/compact，spec §5.4） ─────────────────────────────────────────

/** /compact 命令的消息拉取上限（listRecentMessagesBySession DESC 直取最近 N 条——ASC+LIMIT 是最早 N 条，勿换） */
const COMPACT_WINDOW = 200;

/**
 * 会话命令入口（v2.0 spec §5.4；compact 分支按压缩改造 spec §4.5 迁移至
 * CompactionService）。v1 仅支持 compact。
 * 与 extraction 的差异：显式命令显式反馈——失败 throw，不静默。
 */
export async function handleSessionCommand(input: {
  sessionId: string;
  command: string;
}): Promise<{ ok: true; message: string }> {
  const supported = SESSION_COMMANDS.map((c) => `/${c.name}`).join('、');
  if (!isKnownSessionCommand(input.command)) {
    throw new Error(`未知命令: /${input.command}（当前支持 ${supported}）`);
  }
  const session = getSession(input.sessionId);
  if (!session) throw new Error(`会话不存在: ${input.sessionId}`);
  if (isSessionRunning(input.sessionId)) {
    throw new Error('会话正在执行中，请先停止或等待完成后再压缩');
  }
  // compact ack（本命令/历史命令的确认通知，sender='owner'）是 UI 呈现物，不是
  // 对话内容：不进序列化、不进计数、不参与「最近一轮」尾部锚定——ack 会被
  // lastUserIdx 误当最后一条 user 消息（锚点漂移），且其 body 携带的旧摘要
  // 全文会二次进入本次压缩输入
  const history = listRecentMessagesBySession(input.sessionId, COMPACT_WINDOW).filter(
    (m) => m.eventType !== COMPACT_ACK_EVENT_TYPE,
  );
  if (history.length === 0) throw new Error('会话暂无消息，无内容可压缩');

  // 尾部保留（spec §4.5）：最近一轮（最后一条 user 消息起）verbatim 排除在序列化
  // 外——压缩只覆盖头部；无 user 消息的历史全部视为头部
  let lastUserIdx = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m && m.sender === 'owner') {
      lastUserIdx = i;
      break;
    }
  }
  const head = lastUserIdx === -1 ? history : history.slice(0, lastUserIdx);
  if (head.length === 0) throw new Error('会话只有最近一轮对话，无更早历史可压缩');

  // 映射只产 user/assistant 形态（messageToContext 启发式；T2 审查注记：serialize
  // 对 system 会输出 [系统]: 行——DB 历史映射不引入 system 角色）
  const conversation = serializeMessages(
    head.map((m): LLMMessage => {
      const cm = messageToContext(m);
      return { role: cm.role, content: cm.content };
    }),
  );

  // /compact 命令没有发起回合：摘要按会话接待成员（主智能体）在本会话的实际模型生成
  // （spec 2026-12-15-member-session-model-override §5.3 #11）；没有接待成员时传空串——
  // 解析不出模型，由 generateCompaction 报「未配置可用模型服务」
  const { summary } = await generateCompaction({
    sessionId: input.sessionId,
    conversation,
    instanceId: getSessionMembersInfo(input.sessionId).find((m) => m.isLeader)?.instanceId ?? '',
  });

  // covered_until = 最后一条被覆盖消息（头部末条）的 createdAt（spec §4.5；
  // head 非空已由上方 throw 保证）
  const coveredUntil = head[head.length - 1]!.createdAt;
  // 压缩写入点接入技能引用清单（spec 2026-12-24 §5.2）：追加后的摘要同时落库与写进
  // ack 行（renderer CompactNotice 展示的也是它）
  const finalSummary = appendCompactedSkillRefs(summary, input.sessionId, coveredUntil);
  upsertSessionCompaction(input.sessionId, finalSummary, coveredUntil);

  // ack 落库：eventType 文本协议见 commands.ts COMPACT_ACK_EVENT_TYPE——统计行 +
  // 空行 + 摘要正文，renderer CompactNotice 按首个空行切分（统计行常显、摘要折叠）
  const statsLine = `已压缩 ${history.length} 条历史消息（摘要自下轮生效）`;
  const ack = insertMessage({
    sessionId: input.sessionId,
    sender: 'owner',
    eventType: COMPACT_ACK_EVENT_TYPE,
    body: `${statsLine}\n\n${finalSummary}`,
    workspaceId: session.workspaceId,
  });
  touchSessionLastMessage(input.sessionId);
  pushMessageRow(ack);
  return { ok: true, message: statsLine };
}
