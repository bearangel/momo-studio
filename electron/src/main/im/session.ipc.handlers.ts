// electron/src/main/im/session.ipc.handlers.ts
//
// session: 命名空间 IPC handler（2.0.0 P1 Task 8；v25 Task 6 双会话通道面）。
// 会话内核的 renderer 入口：生命周期（list/get/createQuick/createCollab/rename/delete）、
// 消息写入（send）、历史读取（getMessages/loadOlder）与导出（exportMessages）。
// 全部转调 session-ops / session-service / team 服务——本层不含业务逻辑。
//
// v25 Task 7：createQuick / createCollab 接入 session-ops 真双流程
// （默认 agent 直达 / 团队快照 + is_leader + title_auto，spec §4.4）；
// 通道契约（名称/入参/错误码）与 Task 6 锁定版保持不变。
//
// 推送通道（Task 12 起 im:message 反向桥已移除，全部发送方统一新通道）：
//   - session:message             ← 用户/agent 消息行推送（session-service）
//   - session:message_event_batch ← 流式 events 批量推送（stream-relay onFlush）

import { ipcMain } from 'electron';
import { logger } from '../logger';
import {
  getSessionsForWorkspace,
  createQuickSession,
  createCollabSession,
  updateEmptySessionTarget,
  renameSession,
  deleteSessionOp,
  getSessionMembersInfo,
  setSessionModelOverride,
  lookupTeamName,
  lookupGroupName,
  type SessionSummary,
  type CollabTarget,
  type SessionModelRef,
} from './session-ops';
import { reconfigureScopeRuntime } from '../agent/runtime-registry';
import {
  sendUserMessage,
  handleSessionCommand,
  listPendingDispatchStates } from './session-service';
import { SESSION_COMMANDS } from './commands';
import { getSession, type SessionRow } from '../storage/sessions/repo';
import { assertSessionDeletable } from '../storage/tasks/repo';
// 远端会话 · 步 1 任务 6：摘要 remote 投影 + 远端绑定会话的本机闸（换对象 / 斜杠命令）
import { getRemoteBinding, isRemoteBoundSession } from '../storage/sessions/remote-bindings';
import { remoteInfoOf } from './remote-session-summary';
// 远端会话发言正文校验单点（终审修复波 F6）：session:send 的远端分支与子节点应答器共用
import { validateSessionSendBody } from '../hub/session-wire';
// 远端会话步 3：只取类型（入口回调的入参形状）——运行时实现在 hub/remote-session-open.ts，
// 经 opts.createRemote 由装配处（ipc/index.ts）注入生产端口，im/ 不 import hub/index
import type { CreateRemoteSessionInput } from '../hub/remote-session-open';
import {
  listRecentMessagesBySession,
  listMessagesBySession,
  listOlderMessages,
  countOwnerMessages,
  listMessagesByStreamSessionId,
  deleteMessages,
  getMessage,
  type MessageRow,
} from '../storage/messages/repo';
import {
  listEventsByMessage,
  type MessageEventRow,
} from '../storage/messages/events-repo';
import { backfillCompactSnapshots } from '../storage/messages/event-compaction';
import {
  buildEventsByMessage,
  buildWireEventsAndSnapshots,
  INITIAL_MESSAGES_RECENT,
} from './events-pruning';
import type { StreamSnapshot } from './stream-snapshot';
import { exportAggregateEvents } from './export-aggregator';
import { formatRoomToMarkdown, renderSubMessage, type ExportMessage } from './markdown-exporter';
import { listMembers, getAgentDefinition } from '../agent/crud';
import { listWorkspaces } from '../workspace/crud';
import { scheduleExtraction, TRIGGER_TURN_INTERVAL } from '../memory/extraction';
import type {
  MessageContext,
  SkillContextItem,
  FileContextItem,
  FolderContextItem,
  ImageContextItem,
  SessionContextItem,
} from '../../../../renderer/src/ipc/types';

/** 单条消息图片上限（spec 2026-09-26 §6：renderer 拦截 + sanitize 双层防线） */
const MAX_CONTEXT_IMAGES = 6;
/** 单条消息文件夹引用上限（spec 2026-12-13 §4.4.2，与 context-expander.ts 对齐） */
const MAX_CONTEXT_FOLDERS = 10;

/**
 * IPC 载荷清洗（v2.11；I5 升级为元素级）：session:send 第 4 参 context 在
 * skills/files 均为数组时透传，畸形**元素**剔除保合法元素——expander 内
 * s.slug.includes / path.isAbsolute 对非字符串元素会 TypeError，一旦穿透
 * 「永不抛错」契约即被 routeUserChat 顶层 catch 吃掉（消息落库不派发无反馈）。
 * 外层形状非法（非对象 / 缺字段 / 非数组）整体降级 undefined（无上下文发送），
 * 不拒整条消息。
 *
 * folders（文件夹引用 spec 2026-12-13 §4.4.2，可选字段）：元素级过滤 + 剥除
 * 首尾空白与尾 `/`（过滤空串与 `.`）+ 上限 10；非数组 → 字段剔除为缺省。
 *
 * images（多模态 Task 5，可选字段）：元素级过滤（path 非空 string + w/h 正整数）
 * + 数组上限 6；非数组 → 字段剔除为缺省（旧客户端形状零变化）。
 *
 * 已 export 以便契约测试直接断言（协议面变更必须有单测锁——外层三态 +
 * 元素级剔除双关）。
 */
export function sanitizeMessageContext(v: unknown): MessageContext | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const c = v as {
    skills?: unknown;
    files?: unknown;
    folders?: unknown;
    images?: unknown;
    sessions?: unknown;
  };
  if (!Array.isArray(c.skills) || !Array.isArray(c.files)) return undefined;
  const skills = c.skills.filter(
    (s): s is SkillContextItem =>
      typeof s === 'object' &&
      s !== null &&
      typeof (s as SkillContextItem).slug === 'string' &&
      typeof (s as SkillContextItem).name === 'string',
  );
  const files = c.files.filter(
    (f): f is FileContextItem =>
      typeof f === 'object' && f !== null && typeof (f as FileContextItem).path === 'string',
  );
  const folders: FolderContextItem[] | undefined = Array.isArray(c.folders)
    ? (() => {
        const sanitized: FolderContextItem[] = [];
        for (const item of c.folders) {
          if (typeof item !== 'object' || item === null) continue;
          const rawPath = (item as { path?: unknown }).path;
          if (typeof rawPath !== 'string') continue;
          const normalized = rawPath.trim().replace(/\/+$/, '');
          if (normalized === '' || normalized === '.') continue;
          sanitized.push({ path: normalized });
          if (sanitized.length >= MAX_CONTEXT_FOLDERS) break;
        }
        return sanitized;
      })()
    : undefined;
  const images = Array.isArray(c.images)
    ? c.images
        .filter(
          (i): i is ImageContextItem =>
            typeof i === 'object' &&
            i !== null &&
            typeof (i as ImageContextItem).path === 'string' &&
            (i as ImageContextItem).path !== '' &&
            Number.isInteger((i as ImageContextItem).w) &&
            (i as ImageContextItem).w > 0 &&
            Number.isInteger((i as ImageContextItem).h) &&
            (i as ImageContextItem).h > 0,
        )
        .slice(0, MAX_CONTEXT_IMAGES)
    : undefined;
  // sessions（跨会话引用 spec 2026-09-30 §6，可选字段）：元素级过滤
  // （sessionId 非空 string + title string）；非数组 → 字段剔除为缺省。
  const sessions = Array.isArray(c.sessions)
    ? c.sessions.filter(
        (s): s is SessionContextItem =>
          typeof s === 'object' &&
          s !== null &&
          typeof (s as SessionContextItem).sessionId === 'string' &&
          (s as SessionContextItem).sessionId !== '' &&
          typeof (s as SessionContextItem).title === 'string',
      )
    : undefined;
  // spread 保留外层未知字段（透传宽容：未来扩展字段不因清洗被剥掉）；
  // folders / images / sessions 单独处理——非数组时剔除字段（spread 会把垃圾形状原样透传）
  const { folders: _rawFolders, images: _rawImages, sessions: _rawSessions, ...rest } = c;
  return {
    ...rest,
    skills,
    files,
    ...(folders !== undefined ? { folders } : {}),
    ...(images !== undefined ? { images } : {}),
    ...(sessions !== undefined ? { sessions } : {}),
  };
}

/** SessionRow → SessionSummary（createQuick/createCollab 返回形状；members 现查） */
function toSummary(row: SessionRow): SessionSummary {
  // 远端会话 · 步 1 §7.3：与 getSessionsForWorkspace 同口径的 remote 投影；
  // 只读推导 `delegationRole === 'out' && remote == null` 在建会路径恒 false
  // （新会话不可能已有活跃任务），远端会话同样 false。
  const remote = remoteInfoOf(row.id);
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    title: row.title,
    titleAuto: row.titleAuto,
    kind: row.kind,
    lastMessageAt: row.lastMessageAt,
    // 建会时刻未置顶、未分组；updateTarget 场景下可能已归组，groupId 非空时点查 groupName 保留
    pinnedAt: row.pinnedAt,
    groupId: row.groupId,
    groupName: row.groupId ? lookupGroupName(row.groupId) : null,
    sessionType: row.sessionType,
    // 建会时刻无活跃任务关联（execution_session_id 刚生成的会话 id 不可能被
    // 既有任务引用）→ 生命周期三字段恒中性；后续绑定经 session:list 重新派生
    // （spec 2026-11-13-task-human-loop-lifecycle §5.4）
    delegationRole: null,
    readOnly: false,
    taskId: null,
    // 团队归属：建会路径已定型（挂团会话 row.teamId 非空；lookupTeamName 点查名）
    teamId: row.teamId,
    teamName: lookupTeamName(row.teamId),
    remote,
    members: getSessionMembersInfo(row.id),
  };
}

/**
 * 显示对齐（MessageList.tsx 2026-09-08 现行语义）：
 *   - dispatch/task_reply 回执剔除（子内容由 dispatch 段嵌套承载）
 *   - topLevel=true（主循环）：子流顶层条目（parentStreamSessionId 非空）剔除；
 *     topLevel=false（子展开）：保留（它们就是子内容）
 *   - 分段快照行（segmentOf 非空）一律剔除——v2.0 契约下 events 全挂父
 *     messageId，父行是唯一主体（end 时 body=全部 text_delta 聚合）。
 *     旧「分段替换父」语义（2026-09-06）会让长流压缩后的导出只剩摘要快照、
 *     全文与富信息全部丢失（2026-09-08 主机实测 P0）。
 */
function alignVisibleEntries(rows: MessageRow[], topLevel: boolean): MessageRow[] {
  const entries = rows.filter((m) => {
    if (m.eventType === 'io.momo.studio.dispatch') return false;
    if (m.eventType === 'io.momo.studio.task_reply') return false;
    if (topLevel && m.parentStreamSessionId) return false;
    if (m.segmentOf !== null) return false;
    return true;
  });
  entries.sort((a, b) => a.createdAt - b.createdAt);
  return entries;
}

/**
 * 无团多成员会话建会/换目标后的基础作用域 leader 重配（spec 2026-12-14 §4.3）：
 * 若 leader 的基础作用域（teamId: null）常驻池已热起，其旧 AGENT_CONFIG.subAgents 可能不含
 * 刚选入的新子成员；fire-and-forget 触发配置代际刷新，不停机、不阻塞 IPC、失败仅 warn。
 * 团队会话（teamId !== null）走独立团队作用域懒拉起，单人会话无派发需求，均跳过。
 */
function maybeReconfigureBaseLeader(summary: SessionSummary): void {
  if (summary.teamId !== null || summary.members.length <= 1) return;
  const leader = summary.members.find((m) => m.isLeader);
  if (!leader) return;
  void reconfigureScopeRuntime({ instanceId: leader.instanceId, teamId: null }).catch((err) => {
    logger.warn('无团多人会话 leader 基础作用域重配失败（不影响建会/换目标）', {
      sessionId: summary.id,
      leaderInstanceId: leader.instanceId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * 远端会话钩子（远端会话 · 步 1 任务 9）：会话 IPC 的远端分支交给引擎，
 * 装配处（ipc/index.ts）绑到 remoteSessionEngine() 的方法。im/ 不 import hub/index。
 */
export interface RemoteSessionHooks {
  prepare(sessionId: string): Promise<void>;
  send(sessionId: string, body: string): Promise<{ mode?: 'turn' | 'steer' }>;
  setViewed(sessionId: string, viewed: boolean): void;
  /**
   * 停止对端当前回合（session.stop；步 3 设计 §5.4）：删除 **direct** 会话的「尽力 stop」
   * 用——调用方有界等待它落定（上限 REMOTE_STOP_WAIT_MS，到点照删）再删本地数据，只对
   * origin='direct' 的绑定调（delegation 跟踪会话不发）。可选（装配处可缺省）；实现方的
   * 拒绝由调用方吞掉，不中断删除、不删对端会话。
   */
  stop?(sessionId: string): Promise<void>;
}

let remoteSessionHooks: RemoteSessionHooks | null = null;

/** 装配 / 清除远端会话钩子（传 null 清除） */
export function setRemoteSessionHooks(hooks: RemoteSessionHooks | null): void {
  remoteSessionHooks = hooks;
}

/** 任意非空对象（远端会话暂不支持引用上下文） */
function hasNonEmptyContext(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  return Object.keys(raw).length > 0;
}

/** `registerSessionIpcHandlers` 的注入依赖（装配处：`ipc/index.ts`） */
export interface SessionIpcOpts {
  /**
   * 解散会话前停该会话的活跃流与在途链（设计 2026-12-19-workspace-delete-teardown §5.4）：
   * 装配处注入 `getRouterService()?.stopAll(sessionId)`——`im/` 不依赖 `agent/router-bootstrap`
   * （附录 C2）。缺省 = 没有停流入口（RouterService 未启动的装配 / 测试）。抛错原样传播、
   * 不删会话（停不住就不删）。
   */
  stopSessionStreams?: (sessionId: string) => void;
  /**
   * 远端会话步 3（设计 docs/specs/2026-12-30-remote-session-step2-step3-design.md §5.2）：
   * 在子节点新建会话——发起器「运行在」的主进程入口。装配处绑到
   * `createRemoteSession(input, createRemoteSessionOpenPorts(hub 能力))`（hub/ 层，
   * im/ 不 import hub/index）。缺省 = 未装配（调用报「远端会话通道未装配」）。
   * 复核 / 翻译 / hub 失败的错误原话上抛给 renderer，零落库。
   */
  createRemote?: (input: CreateRemoteSessionInput) => Promise<SessionRow>;
}

/**
 * 删除 direct 会话时等待引擎 stop 落定的上限（毫秒）。评审裁定：有界等待——设计 §5.4
 * 是「先尽力发 session.stop，再走既有删除流程」，fire-and-forget 在生产里恒为空操作
 * （deleteSessionOp 同步删掉绑定行，引擎 stop 的预检在首个 await——peerProtoVer 的
 * 组清单往返——之后重读绑定行读到 null、抛 notReady 被 .catch 吞掉，session.stop 一帧
 * 都发不出去）。到点仍未落定照删（尽力而为的边界）；错误吞掉：对端离线 / 版本过旧 /
 * 未定位都不该挡删除。
 */
export const REMOTE_STOP_WAIT_MS = 5_000;

/**
 * 有界等待远端 stop 落定：stop 赢则提前返回（清掉计时器），到点未落定由计时器放行
 * （调用方随后照删）；stop 的拒绝在这里吞掉，不冒到删除流程。
 */
function awaitRemoteStopBounded(sessionId: string): Promise<void> {
  const stop = remoteSessionHooks?.stop;
  if (stop === undefined) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), REMOTE_STOP_WAIT_MS);
    // stop() 的故障必须在受控面收敛（小修 G）：executor 里裸调 stop——钩子同步抛错或
    // 返回非 Promise 时外层 Promise 直接 reject、下方 .then(_, onRejected) 根本没挂上
    // → handler 的 await 抛出、deleteSessionOp 不执行（与「错误吞掉、照删」的注释相反），
    // 且留下一个 5 秒的空转计时器。经 Promise.resolve().then 触发，同步抛错转成
    // onRejected 收敛的 rejection（照删、清计时器），非 Promise 返回值同样按已落定收敛。
    Promise.resolve()
      .then(() => stop(sessionId))
      .then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        () => {
          clearTimeout(timer);
          resolve();
        },
      );
  });
}

/** 注册全部 session: 命名空间的 IPC handler。在 app ready 后由 registerIpcHandlers 统一调用。 */
export function registerSessionIpcHandlers(opts: SessionIpcOpts = {}): void {
  // 会话列表（含成员）。workspaceId 缺省 → 全部 workspace（仅迁移/调试用）。
  ipcMain.handle('session:list', async (_evt, workspaceId?: string) => {
    return getSessionsForWorkspace(workspaceId);
  });

  // 启动期排队占位态快照（session:pendingDispatches，2026-11-13）：
  // 推送通道 session:pendingDispatch 只在入队/flush 时发；renderer 首次挂载或
  // 推送时窗口尚未 ready（常见：启动期第一条消息）会收不到——按需拉取补齐。
  ipcMain.handle('session:pendingDispatches', async () => {
    return listPendingDispatchStates();
  });

  // 单会话详情：session 行 + 成员信息。会话不存在抛错（renderer 转错误提示）。
  ipcMain.handle('session:get', async (_evt, sessionId: string) => {
    const session = getSession(sessionId);
    if (!session) throw new Error(`会话不存在: ${sessionId}`);
    return { session, members: getSessionMembersInfo(sessionId) };
  });

  // 快速会话（spec §4.4）：session-ops 读 workspace 默认 agent 直达；
  // 无默认 reject NoDefaultAgentError（message 含 NO_DEFAULT_AGENT，
  // renderer 识别后弹一次性选择/引导）。
  ipcMain.handle('session:createQuick', async (_evt, workspaceId: string) => {
    const row = createQuickSession(workspaceId);
    logger.info('快速会话已创建', { sessionId: row.id, workspaceId });
    return toSummary(row);
  });

  // 协作会话（spec §4.4；2026-12-14 §4.1/§4.3）：单 agent 落 quick；团队与 ≥2 人落 collab；
  // 落成无团多人会话时 fire-and-forget 重配 leader 基础作用域以刷新 subAgents 快照。
  ipcMain.handle(
    'session:createCollab',
    async (_evt, workspaceId: string, title: string | undefined, target: CollabTarget) => {
      const row = createCollabSession(workspaceId, title ?? null, target);
      logger.info('协作会话已创建', { sessionId: row.id, workspaceId, targetType: target.type });
      const summary = toSummary(row);
      maybeReconfigureBaseLeader(summary);
      return summary;
    },
  );

  // 远端会话步 3（设计 docs/specs/2026-12-30-remote-session-step2-step3-design.md §5.2）：
  // 在子节点新建会话——发起器「运行在」的主进程入口。复核（工作空间 / hub / 组长 /
  // 节点在线·版本·查看开关 / 镜像登记）→ 目标翻译 → session.open（经 hub）→ 本地建
  // chat 会话 + direct 绑定行，全部在 hub/remote-session-open.ts（纯逻辑 + 端口注入），
  // 入口经 opts.createRemote 注入——im/ 不 import hub/index（与 RemoteSessionHooks 同纪律）。
  // 复核不通过 / hub 失败 → 错误原话上抛（renderer 原样展示）、零落库。
  ipcMain.handle(
    'session:createRemote',
    async (
      _evt,
      workspaceId: string,
      title: string | undefined,
      target: CollabTarget,
      nodeId: string,
      groupId: string,
    ) => {
      if (opts.createRemote === undefined) throw new Error('远端会话通道未装配');
      const row = await opts.createRemote({ workspaceId, title, target, nodeId, groupId });
      logger.info('远端会话已创建', {
        sessionId: row.id,
        workspaceId,
        nodeId,
        targetType: target.type,
      });
      return toSummary(row);
    },
  );

  // 空会话原地换目标（spec 2026-12-14 §4.2/§4.3）：单事务五道守卫校验 + 原子替换成员与类型，
  // 落成无团多人会话时触发 leader 基础作用域重配。
  ipcMain.handle(
    'session:updateTarget',
    async (_evt, sessionId: string, target: CollabTarget) => {
      // 远端会话 · 步 1 §7.3：对端会话的对象不能在主节点更换
      if (isRemoteBoundSession(sessionId)) throw new Error('远端会话不能更换对象');
      const row = updateEmptySessionTarget(sessionId, target);
      logger.info('空会话目标已更新', { sessionId: row.id, targetType: target.type });
      const summary = toSummary(row);
      maybeReconfigureBaseLeader(summary);
      return summary;
    },
  );

  // 会话临时模型（spec 2026-12-15-member-session-model-override §7.2）：一次调用覆盖单个成员
  // 切换、「同步到全部」、恢复默认（model 为 null）。单事务——校验、写临时行、落提示行同成同败，
  // 提交后推送提示行；不触发任何重配置（下一轮自然生效）。返回更新后的会话成员清单。
  ipcMain.handle(
    'session:setModelOverride',
    async (_evt, sessionId: string, instanceIds: string[], model: SessionModelRef | null) => {
      return setSessionModelOverride({ sessionId, instanceIds, model });
    },
  );

  // 重命名。空串/空白校验由调用方（renderer UI）负责。
  ipcMain.handle('session:rename', async (_evt, sessionId: string, title: string) => {
    renameSession(sessionId, title);
    return { ok: true } as const;
  });

  // 解散会话（设计 2026-12-19-workspace-delete-teardown §5.4）：守卫（spec 2026-11-13-task-human-loop-
  // lifecycle §5.4，不变）→ 停该会话的活跃流与在途链（经装配注入，缺省跳过）→ 真删会话族与数据
  //（`session-ops.deleteSessionOp`：打墓碑 → 排空 → 单事务删行）。
  // 有活跃任务（in_progress/waiting_human/submitted）关联 → 人话错误拦截，不停流、不删；
  // 错误原样传播给 renderer
  ipcMain.handle('session:delete', async (_evt, sessionId: string) => {
    assertSessionDeletable(sessionId);
    // 远端会话先退订（尽力而为：失败只 warn，不能挡删除）
    if (isRemoteBoundSession(sessionId)) {
      try {
        remoteSessionHooks?.setViewed(sessionId, false);
      } catch (err) {
        logger.warn('远端会话退订失败（忽略，不挡删除）', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    opts.stopSessionStreams?.(sessionId);
    // 远端会话步 3（设计 §5.4）：删除 direct 会话先尽力停止对端当前回合——**有界等待**
    // 引擎 stop 落定（上限 REMOTE_STOP_WAIT_MS，到点未落定照删）再走删除流程。只对
    // origin='direct' 的绑定做：delegation 跟踪会话是本地镜像，删镜像不得杀对端在跑的
    // 回合（assertSessionDeletable 只挡 in_progress/waiting_human/submitted，终态或
    // paused 任务的跟踪会话都能删）。失败吞掉：对端离线 / 版本过旧 / 未定位都不该挡
    // 删除；不删对端会话（已知限制）。hooks 未装配（测试 / 未接引擎的装配）跳过。
    const remoteBinding = getRemoteBinding(sessionId);
    if (remoteBinding !== null && remoteBinding.origin === 'direct' && !remoteBinding.gone) {
      await awaitRemoteStopBounded(sessionId);
    }
    deleteSessionOp(sessionId);
    return { ok: true } as const;
  });

  // 用户消息写入：INSERT → touch → 推 session:message → P2P 广播 → 冲突检测 → 路由。
  ipcMain.handle(
    'session:send',
    async (
      _evt,
      sessionId: string,
      body: string,
      mentionedInstanceIds?: string[],
      rawContext?: unknown,
    ) => {
      // 远端会话：走 session.send（先于 sendUserMessage 的本机闸）；不支持引用上下文
      if (isRemoteBoundSession(sessionId)) {
        if (hasNonEmptyContext(rawContext)) {
          throw new Error('远端会话暂不支持引用，请只发文字');
        }
        // 正文校验单点（与子节点应答器同一个函数，拒绝文案同文）：在发 RPC 之前本机拒绝
        // ——此前不校验，空白 / 超限的正文要白跑一次 RPC 才被对端拒掉
        const bodyError = validateSessionSendBody(body);
        if (bodyError !== null) throw new Error(bodyError);
        const hooks = remoteSessionHooks;
        if (hooks === null) throw new Error('远端会话通道未装配');
        await hooks.send(sessionId, body);
        return { readOnly: false };
      }
      // I5：元素级清洗——畸形元素剔除保合法元素，外层非法降级 undefined
      const context = sanitizeMessageContext(rawContext);
      const result = await sendUserMessage({
        sessionId,
        body,
        mentionedInstanceIds,
        ...(context ? { context } : {}),
      });
      // v2.2 记忆 P2（spec §6.4 触发点）：用户消息落库成功后按轮次间隔触发自动提取。
      // owner 消息数（含本条）% TRIGGER_TURN_INTERVAL === 0 时触发；fire-and-forget。
      // 计数失败仅告警——消息已落库并路由，绝不能因提取触发拖垮 send 返回（spec §8）。
      try {
        const ownerCount = countOwnerMessages(sessionId);
        if (ownerCount > 0 && ownerCount % TRIGGER_TURN_INTERVAL === 0) {
          scheduleExtraction(sessionId);
        }
      } catch (err) {
        logger.warn('记忆提取轮次计数失败（不影响消息发送）', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return result;
    },
  );

  // 历史读取：messages + 每条 message 的 events（renderer 用 stream-aggregator 重建）。
  // P0-1（2026-10-14 会话切换延迟）：首拉只取最近 INITIAL_MESSAGES_RECENT 条，
  // 更早历史走既有 loadOlder 翻页（压缩快照）——此前 ASC+LIMIT 1000 全量拉取
  // 是大会话切换延迟主因，且 >1000 条会话实际取到「最早 1000 条」（潜伏 bug）。
  // 周期行窗口补齐（验收 P0 修复）：锚点/汇总行是会话级元数据（有界：每周期
  // 2 行），不进 50 窗口裁剪——繁忙派发期早期锚点行会被新消息挤出窗口，首拉
  // 必须在窗口外补查，否则重开会话也看不到锚点 → renderer cycleSession=false
  // 退回泳道模式、运行面板空。eventTypes 过滤保证补查有界，不复活 P0-1 全量拉取。
  ipcMain.handle('session:getMessages', async (_evt, sessionId: string) => {
    if (isRemoteBoundSession(sessionId)) {
      const hooks = remoteSessionHooks;
      if (hooks === null) throw new Error('远端会话通道未装配');
      // prepare 契约永不拒绝（内部有锁）；首同步等待后再读本地行
      await hooks.prepare(sessionId);
    }
    const recent = listRecentMessagesBySession(sessionId, INITIAL_MESSAGES_RECENT);
    const cycleRows = listMessagesBySession(sessionId, {
      eventTypes: ['cycle_anchor', 'cycle_summary'],
    });
    return withEvents(mergeCycleRows(recent, cycleRows));
  });

  // thinking 全量按需拉取（P0-2 wire 截断配套）：历史加载时终态消息的 thinking
  // 只送预览（THINKING_WIRE_BUDGET），用户展开折叠区时经本通道取全量游程。
  // 快照优先（游程已合并，量小）；无快照回退原始 events。runs 按 seq 升序，
  // renderer expandThinking 按 seq 归并替换截断版。
  ipcMain.handle(
    'session:getMessageThinking',
    (_evt, messageId: string): { runs: Array<{ seq: number; delta: string }> } => {
      if (typeof messageId !== 'string') {
        throw new Error('session:getMessageThinking 参数非法：需要 (messageId: string)');
      }
      const events = backfillCompactSnapshots([messageId]).get(messageId) ?? listEventsByMessage(messageId);
      const runs: Array<{ seq: number; delta: string }> = [];
      for (const ev of events) {
        if (ev.eventType === 'thinking_delta' && typeof ev.payload.delta === 'string') {
          runs.push({ seq: ev.seq, delta: ev.payload.delta });
        }
      }
      return { runs };
    },
  );

  // 工具结果全量按需拉取（wire 截断第二刀配套）：终态消息的 tool_call_result
  // 在 wire 上每条只送 800 字符预览，用户展开 chip 详情时经本通道按消息批量取
  // 全量（一次 IPC 补齐该消息全部结果，避免逐 chip N+1）。dispatch 回执事件
  // （subStatus 形态）不带 result 字符串，自然被过滤。
  ipcMain.handle(
    'session:getMessageToolResults',
    (_evt, messageId: string): { results: Array<{ seq: number; callId: string; result: string }> } => {
      if (typeof messageId !== 'string') {
        throw new Error('session:getMessageToolResults 参数非法：需要 (messageId: string)');
      }
      const events = backfillCompactSnapshots([messageId]).get(messageId) ?? listEventsByMessage(messageId);
      const results: Array<{ seq: number; callId: string; result: string }> = [];
      for (const ev of events) {
        if (
          ev.eventType === 'tool_call_result' &&
          typeof ev.payload.callId === 'string' &&
          typeof ev.payload.result === 'string'
        ) {
          results.push({ seq: ev.seq, callId: ev.payload.callId, result: ev.payload.result });
        }
      }
      return { results };
    },
  );

  // 单消息 wire 事件懒拉（2026-12-27 第五批 Task 6，设计 §G.2.13）：巨型消息在
  // getMessages / loadOlder 改走生产端聚合快照（eventLogByMessage 为空），用户展开
  // thinking / 工具结果时先经本通道按旧事件路径取回 wire 事件重建完整折叠（终态巨型
  // 仍走压缩快照 + 截断；非巨型照旧全量）。参数非法 / 消息不存在抛中文错误。
  ipcMain.handle(
    'session:getMessageEvents',
    async (_evt, messageId: string): Promise<{ events: MessageEventRow[] }> => {
      if (typeof messageId !== 'string' || messageId === '') {
        throw new Error('session:getMessageEvents 参数非法：需要 (messageId: string)');
      }
      const message = getMessage(messageId);
      if (!message) throw new Error(`消息不存在：${messageId}`);
      const eventsByMessage = await buildEventsByMessage([message], { fullRecentCount: 1 });
      return { events: eventsByMessage[messageId] ?? [] };
    },
  );

  // 逐层撤回（turn undo）的消息删除面：按会话归属过滤物理删除（事件级联 +
  // 压缩快照清理 + last_message_at 重算在 repo 内）。返回实际删除的 id——
  // renderer 据此判断删除是否生效（部分 id 不属于本会话时静默跳过）。
  ipcMain.handle(
    'session:deleteMessages',
    async (_evt, sessionId: string, ids: string[]): Promise<{ deletedIds: string[] }> => {
      if (typeof sessionId !== 'string' || !Array.isArray(ids) || ids.some((i) => typeof i !== 'string')) {
        throw new Error('session:deleteMessages 参数非法：需要 (sessionId: string, ids: string[])');
      }
      const { deletedIds } = deleteMessages(ids, { sessionId });
      return { deletedIds };
    },
  );

  // 向前翻页（时间线虚拟化 Task 3，spec 2026-12-13 §2.3 + 附录 A · C1）：复合游标
  // (createdAt, rowId) 严格小于 → 窗口上方紧邻 count 条；满批 hasMore=true（口径
  // 不变：本批填满 count）。翻页消息天然比已加载的更早 → 全部走压缩快照
  // （fullRecentCount=0）。before 由 renderer 从已载入行的最小 (createdAt, rowId)
  // 推导（同毫秒并列行靠 rowId 分出次序——严格 created_at < 会漏同毫秒行）。
  ipcMain.handle(
    'session:loadOlder',
    async (
      _evt,
      sessionId: string,
      before: { createdAt: number; rowId: number },
      count = 50,
    ) => {
      if (
        typeof sessionId !== 'string' ||
        typeof before !== 'object' ||
        before === null ||
        typeof before.createdAt !== 'number' ||
        typeof before.rowId !== 'number'
      ) {
        throw new Error(
          'session:loadOlder 参数非法：需要 (sessionId: string, before: { createdAt: number; rowId: number }, count?: number)',
        );
      }
      const messages = listOlderMessages(sessionId, before, count);
      return { ...(await withEvents(messages, { fullRecentCount: 0 })), hasMore: messages.length >= count };
    },
  );

  // 导出会话最近 limit 条消息为 Markdown（从 im:exportRoomMessages 迁移核心逻辑）。
  // 返回 { filename, content }，renderer 用 Blob + 触发下载，无需主进程访问磁盘。
  // 2026-09-06 导出/显示对齐：取数改「最近 N 条」（原 ASC+LIMIT 实为最早 N 条）；
  // 过滤与分段归组对齐 renderer MessageList.tsx / group-segments.ts 显示语义。
  ipcMain.handle(
    'session:exportMessages',
    async (_evt, sessionId: string, limit: number): Promise<{ filename: string; content: string }> => {
      // 1. 从 SQLite 拉最近 limit 条（升序输出）
      const rows = listRecentMessagesBySession(sessionId, limit);

      // 2. 显示对齐（提取为 alignVisibleEntries，语义与原内联代码一致）
      const entries = alignVisibleEntries(rows, true);

      // 3. 反查 agent 名字：botNameMap 同时按 assignmentId（session 语义）与
      //    agentUserId（当前 agent 消息 sender 仍为 bot 的 Matrix userId）建立索引，
      //    两套 sender 标识都能命中。
      const botNameMap = new Map<string, string>();
      for (const ws of listWorkspaces()) {
        for (const a of listMembers(ws.id)) {
          const def = getAgentDefinition(a.agentDefinitionId);
          if (def) {
            botNameMap.set(a.instanceId, def.name);
            botNameMap.set(a.agentUserId, def.name);
          }
        }
      }

      // 3.5 富信息（v2.3.2）：events → 段序列；dispatch 段递归嵌套子回复（深度上限 3）
      // F11：events 只查一次——endedAt（末条事件时刻，回合结束近似）与 rich 共用。
      const MAX_DISPATCH_DEPTH = 3;
      /**
       * endedAt 的来源——最后一条「参与导出」的事件（Task 11b 评审 F5）：direct_body 不算。
       * 它是步 1 给登记会话的 owner / system 直落行追加的那一条事件（只为远端通道服务），经事件
       * 缓冲落盘、比行晚若干毫秒；算进去的话导出的用户行会多出「~ HH:MM:SS（跨 0 秒）」。
       * 只有它的行回到「用户消息无 events → 缺省不注水」的原契约。
       */
      const lastExportEvent = (events: ReturnType<typeof listEventsByMessage>): MessageEventRow | undefined => {
        for (let i = events.length - 1; i >= 0; i--) {
          const ev = events[i]!;
          if (ev.eventType !== 'direct_body') return ev;
        }
        return undefined;
      };
      // botNameOverride：dispatch 段展开子回复时传 seg.subAgentName——子 agent 的
      // userId 不在 botNameMap 反查索引里也能正确落名（子 agent 名在 start payload 已知）
      const toExport = (m: MessageRow, depth: number, botNameOverride?: string): ExportMessage => {
        const events = listEventsByMessage(m.id);
        const last = lastExportEvent(events);
        return {
          eventId: m.id,
          roomId: m.sessionId,
          sender: m.sender,
          body: m.body,
          eventType: m.eventType,
          content: {},
          timestamp: m.createdAt,
          botName: botNameOverride ?? botNameMap.get(m.sender) ?? null,
          // F11：回合结束时刻 = events 末条 createdAt（用户消息无 events → 缺省不注水）
          ...(last !== undefined ? { endedAt: last.createdAt } : {}),
          // rich 不过滤 direct_body：导出聚合器对它没有分支、段为空即无富信息
          rich: buildRich(events, depth),
        };
      };
      const buildRich = (events: ReturnType<typeof listEventsByMessage>, depth: number): ExportMessage['rich'] => {
        if (events.length === 0) return undefined; // 无事件（user/legacy）→ 纯 body 路径
        const agg = exportAggregateEvents(events);
        if (agg.segments.length === 0) return undefined;
        for (const seg of agg.segments) {
          if (seg.kind !== 'dispatch') continue;
          if (depth >= MAX_DISPATCH_DEPTH) {
            seg.subOmitted = true;
            continue;
          }
          const subRows = alignVisibleEntries(listMessagesByStreamSessionId(seg.subStreamSessionId), false);
          const subRendered = subRows.map((s) => renderSubMessage(toExport(s, depth + 1, seg.subAgentName || undefined)));
          if (subRendered.length > 0) seg.subMarkdown = subRendered.join('\n');
        }
        return { segments: agg.segments, status: agg.status, ...(agg.error !== undefined ? { error: agg.error } : {}) };
      };
      const exportMessages = entries.map((m) => toExport(m, 0));

      // 4. 取会话标题（找不到用 sessionId 兜底，因导出头需要非空 roomName）
      const roomName = getSession(sessionId)?.title ?? sessionId;

      // 5. 格式化 Markdown
      // F10：actualCount 口径 = 实际渲染的顶层条目数（entries 已剔除子 agent 嵌套行
      // 与分段行）。此前用 rows.length（含嵌套子行），导出头宣称「实际 12 条」却只
      // 渲染 6 个顶层条目——计数与内容不符，误导审计（2026-09-18 实测）。
      const content = formatRoomToMarkdown(exportMessages, {
        roomName: roomName || sessionId,
        roomId: sessionId,
        exportedAt: new Date(),
        requestedLimit: limit,
        actualCount: exportMessages.length,
      });

      // 6. 生成 filename：momo-session-<safeTitle>-<YYYYMMDD-HHmm>.md
      const pad = (n: number): string => n.toString().padStart(2, '0');
      const d = new Date();
      const dateStr = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
      const sanitized =
        roomName
          .replace(/[^\w-]/g, '_')
          .replace(/_+/g, '_')
          .replace(/^_|_$/g, '')
          .slice(0, 30) || sessionId;
      const filename = `momo-session-${sanitized}-${dateStr}.md`;

      return { filename, content };
    },
  );

  // 斜杠命令通道（spec §5.4）：/compact 等确定性命令，不经 agent 回合。
  ipcMain.handle(
    'session:command',
    async (_evt, sessionId: string, command: string) => {
      // 远端会话 · 步 1 §7.3：斜杠命令是本机操作（/compact 等），不能落在远端会话上
      if (isRemoteBoundSession(sessionId)) throw new Error('远端会话不支持斜杠命令');
      return handleSessionCommand({ sessionId, command });
    },
  );

  // 命令注册表（v2.11，spec §6.1）—— / 菜单命令组数据源：renderer 启动拉一次，
  // 后续命令输入拦截按此判定（命令白名单单一真相源在主进程 commands.ts）。
  ipcMain.handle('session:listCommands', () => SESSION_COMMANDS);

  // 远端会话观看登记（远端会话 · 步 1 任务 9）：界面上正看着这个远端会话 → 引擎知道它是热的
  ipcMain.handle('session:setRemoteViewed', async (_evt, sessionId: string, viewed: boolean) => {
    if (typeof sessionId !== 'string' || sessionId === '' || typeof viewed !== 'boolean') {
      throw new Error(
        'session:setRemoteViewed 参数非法：需要 (sessionId: string, viewed: boolean)',
      );
    }
    const hooks = remoteSessionHooks;
    if (hooks === null) throw new Error('远端会话通道未装配');
    hooks.setViewed(sessionId, viewed);
  });

  logger.info('Session IPC handlers 已注册');
}

/** messages 批 → { messages, eventsByMessage, streamSnapshots? }（事件裁剪：最近窗口
 *  全量 / 更早消息走压缩快照；巨型消息（> perMessageCap，流式与终态一视同仁）改走
 *  生产端聚合快照，见 events-pruning.ts 契约注释）。I2 egress 投影（steer 剥离 context）
 *  在 events-pruning 内统一执行。streamSnapshots 仅在有快照时携带——空表省略该 key，
 *  旧消费者与既有 toEqual 契约零变动。async：快照回填按片让出事件循环。 */
async function withEvents(
  messages: MessageRow[],
  opts?: { fullRecentCount?: number },
): Promise<{
  messages: MessageRow[];
  eventsByMessage: Record<string, MessageEventRow[]>;
  streamSnapshots?: Record<string, StreamSnapshot>;
}> {
  const { eventsByMessage, streamSnapshots } = await buildWireEventsAndSnapshots(messages, opts);
  return {
    messages,
    eventsByMessage,
    ...(Object.keys(streamSnapshots).length > 0 ? { streamSnapshots } : {}),
  };
}

/**
 * 周期行并入首拉窗口（export 供契约测试直接断言）：窗口外周期行按 created_at
 * 归并进时间线，id 去重（已在窗口内的周期行不重复）。两侧输入均已按
 * created_at 升序（repo 保证）；同毫秒并列靠 Array.sort 稳定性（ES2019 规范）
 * 保持窗口序优先——真实运行时 50 条不可能挤进同一毫秒，跨数组并列仅在
 * 病理批量下出现。无窗口外周期行时原样返回（形状零变化）。
 */
export function mergeCycleRows(recent: MessageRow[], cycleRows: MessageRow[]): MessageRow[] {
  const windowIds = new Set(recent.map((r) => r.id));
  const outside = cycleRows.filter((r) => !windowIds.has(r.id));
  if (outside.length === 0) return recent;
  return [...recent, ...outside].sort((a, b) => a.createdAt - b.createdAt);
}
