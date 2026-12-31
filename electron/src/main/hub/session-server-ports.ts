// electron/src/main/hub/session-server-ports.ts
//
// 子节点远端会话应答器生产端口装配（hub/session-server.ts 的 ports 实现）：
//   - 设置读取：acceptTasks / allowGroupView（与委派、view.* 同一份 kv 存储）
//   - 登记 / 发言 / 停止 / 事件读取（readEvents 读 message_events JOIN messages 的有界写法，
//     见 readEventsFromDb 注释）
//   - 发言者标签与成员快照（模型名只经 member-model 解析链，不直读定义的模型列）
//   - 直落行事件化挂钩与启动回填
//
// 纪律：本模块不 import hub/index（避免成环）；hub 层能力一律由 hub/index 在调用点用。
// 重依赖（agent/stream-relay、agent/session-lane、agent/member-model、
// agent/router-bootstrap、im/session-service，以及 session.open 的三段——
// im/session-ops、hub/delegation-ports、workspace/crud）只经
// loadRemoteSessionChildDeps() 的动态 import 预加载（initHub fire-and-forget、
// handleHubRequest 的 session.* 分发前 await），未加载时用它们的端口实现抛明确错误，
// 不静默。环归属（扫描器实测）：im/session-ops 与 hub/delegation-ports 在 38 成员的大环里
//（hub/index 就在环上），本模块对它们加静态 import 会闭合大环——导入环锁
//（tests/scripts/import-cycle-lock.test.ts）会红；workspace/crud 不在任何环里，
// 但同样走预加载（与另两段同一装载时机，避免未加载态行为分叉）。
import { getDb } from '../storage/db';
import { logger } from '../logger';
import {
  getRemoteOwner,
  isRemoteOwnedSession,
  upsertRemoteOwner,
} from '../storage/sessions/remote-owners';
import { listSessionMembers } from '../storage/sessions/repo';
import { identityOfInstance } from '../storage/sessions/member-identity';
import { setInsertMessageSink } from '../storage/messages/repo';
import { backfillDirectBodyEvents as runDirectBodyBackfill } from '../storage/messages/direct-body-backfill';
import { createHubDelegationSettingsStore } from './delegation-settings';
import { createHubViewSettingsStore } from './view-settings';
import { createHubDelegationStore } from './delegation-store';
import {
  backfillRemoteOwnersFromDelegations,
  createDirectRowSink,
  type SessionRawEvent,
  type SessionRawMessage,
  type SessionServerPorts,
} from './session-server';
import { SESSION_EVENTS_PAGE_BYTES_MAX, type SessionRemoteAgent } from './session-wire';

interface EventSqlRow {
  seq: number;
  message_id: string;
  event_type: string;
  payload_json: string;
  created_at: number;
}

interface MessageSqlRow {
  id: string;
  sender: string;
  source: string | null;
  status: string;
  body: string;
  created_at: number;
}

/** 子节点远端会话的重依赖（启动期动态 import 预加载后填入；类型查询不构成静态导入） */
interface RemoteSessionChildDeps {
  getEventBuffer: typeof import('../agent/stream-relay')['getEventBuffer'];
  isLaneOccupied: typeof import('../agent/session-lane')['isLaneOccupied'];
  resolveMemberModel: typeof import('../agent/member-model')['resolveMemberModel'];
  getRouterService: typeof import('../agent/router-bootstrap')['getRouterService'];
  sendUserMessage: typeof import('../im/session-service')['sendUserMessage'];
  // ── session.open（远端会话步 3）的三段重依赖：只经这里的动态 import 预加载——
  // im/session-ops 与 hub/delegation-ports 在 38 成员的大环里（hub/index 在环上），本模块
  // 对它们静态 import 会闭合大环、导入环锁会红；workspace/crud 不在任何环里，但同样走
  // 预加载。本模块与 session-server.ts 都不得静态 import（源码读取型锁在
  // session-server-ports.test.ts）
  createCollabSession: typeof import('../im/session-ops')['createCollabSession'];
  resolveAgentInstanceProduct: typeof import('./delegation-ports')['resolveAgentInstanceProduct'];
  resolveAgentInstanceByNameProduct: typeof import('./delegation-ports')['resolveAgentInstanceByNameProduct'];
  listWorkspaces: typeof import('../workspace/crud')['listWorkspaces'];
  // ── session.open 建会收尾两步（终审修复 B1 / B2）：广播会话列表与无团多成员
  // leader 基础作用域重配，都住 im/session-service（已在上面预加载的同一模块——
  // sendUserMessage 同源，不加新的 import 段）
  broadcastSessionListChanged: typeof import('../im/session-service')['broadcastSessionListChanged'];
  maybeReconfigureBaseLeader: typeof import('../im/session-service')['maybeReconfigureBaseLeader'];
}

let childDeps: RemoteSessionChildDeps | null = null;
let childDepsLoading: Promise<void> | null = null;

/** 未加载时端口实现抛这个（调用方要能看出预加载时序问题，不静默退化） */
function requireChildDeps(): RemoteSessionChildDeps {
  if (childDeps === null) throw new Error('远端会话子节点依赖未加载');
  return childDeps;
}

/**
 * 启动期预加载子节点远端会话的重依赖（幂等：已加载直接返回）。
 * 八个模块一律只经预加载动态 import（终审修复 B11 的准确口径）——其中四个经静态
 * import 会闭合主进程大环（hub/index → 本模块 → agent/im 层 → 回 hub/index 的既有环，
 * 见文件头的环归属注记），另四个不在任何环的可达路径上、同批预加载只为统一装载时机
 * （哪一个归属哪半边由 import-cycle-lock 的基线把守，不在此点名——点名会随环基线漂移过期）。
 * 失败时清掉在途 Promise 允许下一次调用重试；失败本身由调用方
 *（bootRemoteSessionChildSide / handleHubRequest）按各自纪律处置。
 *
 * 八个 import 必须串行：vite ESM runner（electron 测试套件）下对共享大循环静态图的
 * 多个模块并行 Promise.all 动态 import 会死锁（探针实测并行 30s 不返回、串行全部
 * <1s）；生产主进程是 CJS require 不受影响，串行在这两边语义一致（只是预加载完成
 * 时刻略晚，幂等保护下无调用方可见差异）。
 */
export function loadRemoteSessionChildDeps(): Promise<void> {
  if (childDeps !== null) return Promise.resolve();
  if (childDepsLoading === null) {
    childDepsLoading = (async () => {
      const streamRelay = await import('../agent/stream-relay');
      const sessionLane = await import('../agent/session-lane');
      const memberModel = await import('../agent/member-model');
      const routerBootstrap = await import('../agent/router-bootstrap');
      const sessionService = await import('../im/session-service');
      // session.open（步 3）的三段重依赖——保持串行（头注的死锁结论对它们同样成立；
      // delegation-ports / session-ops 彼此重叠拉起的模块大都在前面已经加载，追加在尾部
      // 只补各自缺的那段）
      const sessionOps = await import('../im/session-ops');
      const delegationPorts = await import('./delegation-ports');
      const workspaceCrud = await import('../workspace/crud');
      childDeps = {
        getEventBuffer: streamRelay.getEventBuffer,
        isLaneOccupied: sessionLane.isLaneOccupied,
        resolveMemberModel: memberModel.resolveMemberModel,
        getRouterService: routerBootstrap.getRouterService,
        sendUserMessage: sessionService.sendUserMessage,
        createCollabSession: sessionOps.createCollabSession,
        resolveAgentInstanceProduct: delegationPorts.resolveAgentInstanceProduct,
        resolveAgentInstanceByNameProduct: delegationPorts.resolveAgentInstanceByNameProduct,
        listWorkspaces: workspaceCrud.listWorkspaces,
        // session.open 建会收尾两步（终审修复 B1 / B2）——与 sendUserMessage 同模块
        broadcastSessionListChanged: sessionService.broadcastSessionListChanged,
        maybeReconfigureBaseLeader: sessionService.maybeReconfigureBaseLeader,
      };
    })().catch((err: unknown) => {
      childDepsLoading = null; // 允许重试
      throw err;
    });
  }
  return childDepsLoading;
}

/** 测试专用：清空已加载的重依赖（未加载态锁用；用完必须重新 load） */
export function __resetChildDepsForTest(): void {
  childDeps = null;
  childDepsLoading = null;
}

/** 消息发送者（agent_user_id）→ 成员的 slug / name（解析不出 → null） */
function agentLabelOfSender(sender: string): { slug?: string; name?: string } | null {
  try {
    const row = getDb()
      .prepare(
        `SELECT d.slug AS slug, d.name AS name
           FROM workspace_agent_members m
           JOIN agent_definitions d ON d.id = m.agent_definition_id
          WHERE m.agent_user_id = ?
          LIMIT 1`,
      )
      .get(sender) as { slug: string; name: string } | undefined;
    if (!row) return null;
    const label: { slug?: string; name?: string } = {};
    if (typeof row.slug === 'string') label.slug = row.slug;
    if (typeof row.name === 'string') label.name = row.name;
    return label;
  } catch (err) {
    logger.warn('远端会话发言者标签解析失败（按无标签处理）', {
      sender,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** 会话成员快照（队长 + 成员；解析不出的成员跳过；模型名只经 resolveMemberModel） */
function sessionAgentsOf(sessionId: string): SessionRemoteAgent[] {
  // 重依赖在入口取：未加载时整个端口抛明确错误——不落进逐成员的
  // 「模型解析失败（modelName 置空）」兜底（那是给真实解析异常的，吞掉未加载
  // 会静默退化成空模型名）
  const { resolveMemberModel } = requireChildDeps();
  const out: SessionRemoteAgent[] = [];
  for (const member of listSessionMembers(sessionId)) {
    let identity: { slug: string; name: string } | null;
    try {
      identity = identityOfInstance(member.instanceId);
    } catch (err) {
      logger.warn('远端会话成员身份解析失败（跳过该成员）', {
        sessionId,
        instanceId: member.instanceId,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!identity) continue;
    let modelName: string | null = null;
    try {
      modelName = resolveMemberModel(member.instanceId)?.modelName ?? null;
    } catch (err) {
      logger.warn('远端会话成员模型解析失败（modelName 置空）', {
        sessionId,
        instanceId: member.instanceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    out.push({
      slug: identity.slug,
      name: identity.name,
      isLeader: member.isLeader,
      modelName,
    });
  }
  return out;
}

/**
 * 事件读取（清洗前）：
 *   - 会话不在 sessions 表 → null
 *   - 事件按 message_events 的事件全序键（rowid 投影为 seq——message_events.seq
 *     是单条消息内的序号、不是跨消息全序，不能当分页游标）向前读 limit + 1 行判 hasMore
 *   - 页字节上限按 payload_json 的 UTF-8 字节数累计（Buffer.byteLength——不是字符串
 *     长度：那是 UTF-16 码元数，全中文载荷按它算实际上限接近 3 倍）；加当前这条将超过
 *     上限时在当前这条之前截断（当前这条留到下一页，hasMore 为真）；页内一条都没有时
 *     不截断（每次至少前进一条）
 *   - messages = 返回事件所属消息的全部行（按 created_at 升序）
 *
 * 读查询是有界写法（终审修复波 F1）：先按「该消息的末事件 rowid > 游标」筛出还有新事件的
 * 消息（每条消息一次 idx_events_msg_seq 寻位），再只在这些消息里取游标之后的事件。稳态成本 =
 * 候选消息的事件总数（每条候选消息按 message_id 走一次索引范围）：会话闲置时没有候选消息、
 * 不碰事件索引；单条巨型消息在流式时与改前同级（20 万事件约 6ms 一页——没有改善，也不是
 * 回退）。改前的 `message_events e JOIN messages m … ORDER BY e.rowid` 在无统计信息下每次都
 * 遍历本会话全部事件的索引条目再排序（主节点在会话「热」时每 500ms 拉一次，是子节点主进程的
 * 同步工作，成本随会话总事件数线性增长——闲置也一样）。
 * 依赖的不变量：**同一消息内 seq 与 rowid 同向**（三处写者——事件缓冲落盘、
 * agent/runtime-spawner 的直写、storage/messages/direct-body-backfill.ts 的补事件——都是
 * nextSeqForMessage 现算 MAX(seq)+1 后追加；rowid 由 SQLite 取表内最大值 + 1）——「末事件
 * （最大 seq）的 rowid」即该消息事件的最大 rowid，所以「有事件在游标之后」⟺「末事件在游标之后」。结果集与改前查询逐行等价（参照
 * 实现留在 tests/hub/session-server-ports.test.ts 的等价锁里——它的数据是按序写出来的，守不住
 * 「将来出现乱序写者」：新增写者必须同样经 nextSeqForMessage 追加）；查询计划由同文件的计划锁
 * 钉住。
 * 不用 `CROSS JOIN message_events`（强制按 rowid 顺序扫）：那把成本换成「游标之后所有会话
 * 的事件」——被看着的远端会话闲置、子节点在忙别的会话时，每次轮询都全扫此后别家追加的行。
 */
function readEventsFromDb(input: {
  sessionId: string;
  afterSeq: number;
  limit: number;
}): { events: SessionRawEvent[]; messages: SessionRawMessage[]; hasMore: boolean } | null {
  const db = getDb();
  const sessionRow = db
    .prepare('SELECT id FROM sessions WHERE id = ?')
    .get(input.sessionId) as { id: string } | undefined;
  if (!sessionRow) return null;

  const rows = db
    .prepare(
      `WITH cand AS (
         SELECT m.id AS message_id
           FROM messages m
          WHERE m.session_id = ?
            AND (SELECT e2.rowid FROM message_events e2
                  WHERE e2.message_id = m.id
                  ORDER BY e2.seq DESC LIMIT 1) > ?
       )
       SELECT e.rowid AS seq, e.message_id AS message_id, e.event_type AS event_type,
              e.payload_json AS payload_json, e.created_at AS created_at
         FROM cand
         CROSS JOIN message_events e ON e.message_id = cand.message_id
        WHERE e.rowid > ?
        ORDER BY e.rowid ASC LIMIT ?`,
    )
    .all(input.sessionId, input.afterSeq, input.afterSeq, input.limit + 1) as EventSqlRow[];

  let hasMore = rows.length > input.limit;
  const considered = rows.slice(0, input.limit);
  const page: EventSqlRow[] = [];
  let bytes = 0;
  for (const row of considered) {
    const rowBytes = Buffer.byteLength(row.payload_json, 'utf8');
    if (page.length > 0 && bytes + rowBytes > SESSION_EVENTS_PAGE_BYTES_MAX) {
      hasMore = true;
      break;
    }
    page.push(row);
    bytes += rowBytes;
  }

  const events: SessionRawEvent[] = page.map((row) => {
    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.payload_json);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      // 脏载荷按空对象回落（故障数据不炸分页），留 warn 痕
      logger.warn('远端会话事件载荷解析失败（按空对象回落）', {
        messageId: row.message_id,
        seq: row.seq,
      });
    }
    return {
      seq: row.seq,
      messageId: row.message_id,
      eventType: row.event_type,
      payload,
      createdAt: row.created_at,
    };
  });

  const messageIds = [...new Set(page.map((row) => row.message_id))];
  let messages: SessionRawMessage[] = [];
  if (messageIds.length > 0) {
    const placeholders = messageIds.map(() => '?').join(',');
    const msgRows = db
      .prepare(
        `SELECT id, sender, source, status, body, created_at
           FROM messages WHERE id IN (${placeholders})
          ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...messageIds) as MessageSqlRow[];
    messages = msgRows.map((r) => ({
      id: r.id,
      sender: r.sender,
      source: r.source ?? 'local',
      status: r.status as SessionRawMessage['status'],
      body: r.body,
      createdAt: r.created_at,
    }));
  }

  return { events, messages, hasMore };
}

/** 生产端口装配（每次取用现读设置——开关即时生效） */
export function sessionServerPorts(): SessionServerPorts {
  return {
    acceptTasks: () => createHubDelegationSettingsStore(getDb()).read().acceptTasks,
    allowGroupView: () => createHubViewSettingsStore(getDb()).read().allowGroupView,
    isRemoteOwnedSession,
    // 登记表里的 owner 节点 id（请求方核对用，hub 1.15 任务 6）——与 isRemoteOwnedSession 同一行
    remoteOwnerOf: (sessionId) => getRemoteOwner(sessionId)?.ownerNodeId ?? null,
    isTurnInFlight: (sessionId) => requireChildDeps().isLaneOccupied(sessionId),
    agentLabel: agentLabelOfSender,
    sessionAgents: sessionAgentsOf,
    sendRemoteMessage: async ({ sessionId, body, messageId }) => {
      await requireChildDeps().sendUserMessage({ sessionId, body, messageId, remoteOrigin: true });
    },
    stopSession: (sessionId) => {
      requireChildDeps().getRouterService()?.stopAll(sessionId);
    },
    readEvents: readEventsFromDb,
    // ── session.open 的五个端口（远端会话步 3，设计 2026-12-30 §5.3）──────────────────────
    // 同名工作空间 / 目标解析 / 建会三段走预加载的重依赖（未加载抛明确错误）；登记所有者
    // 用静态 import 的 upsertRemoteOwner——不依赖预加载。
    workspaceIdByName: (name) =>
      requireChildDeps()
        .listWorkspaces()
        .find((w) => w.name === name)?.id ?? null,
    // slug / 成员名解析与委派进站解析同源（delegation-ports 的名单排除口径——不可用的成员
    // 当作找不到，由应答器的 not_found 分支接管）
    resolveAgentBySlug: (workspaceId, agentSlug) =>
      requireChildDeps().resolveAgentInstanceProduct(workspaceId, agentSlug),
    resolveAgentByName: (workspaceId, agentName) =>
      requireChildDeps().resolveAgentInstanceByNameProduct(workspaceId, agentName),
    // 写路径红线：会话行只走 createCollabSession（kind 恒 'chat'）；title null = 占位标题
    createChatSession: (input) =>
      requireChildDeps().createCollabSession(input.workspaceId, input.title, input.target, { kind: 'chat' }),
    // open 路径的 group_id 非空（与步 1 回填路径写 NULL 不同）
    registerOwner: (input) => upsertRemoteOwner(input),
    // session.open 建会收尾两步（终审修复 B1 / B2）：广播会话列表 + 无团多成员
    // leader 基础作用域重配——与 M5.3 外派建会 / 主节点 createRemote 同口径
    notifySessionListChanged: () => requireChildDeps().broadcastSessionListChanged(),
    reconfigureBaseLeader: (sessionId) => requireChildDeps().maybeReconfigureBaseLeader(sessionId),
    // 线上有损处置的留痕：只带会话 / 事件标识与原字节数，不带载荷内容（设计 2026-12-27 §6.1 第 1 条）
    onEventCapped: (info) => logger.warn('远端会话事件超过线上上限，载荷以占位替换', info),
    // 请求方不匹配的留痕（设计 2026-12-27 §6.2 的配套）：应答仍是 not_found（同码同文、不泄露），
    // 这里只记 method / sessionId / fromNodeId——不带正文、不带会话内容
    onRequesterMismatch: (info) =>
      logger.warn('远端会话请求方与登记的所有者不一致，已按 not_found 拒绝', info),
  };
}

/**
 * 装直落行挂钩（登记会话的 owner / system 行落库后追加 direct_body 事件，
 * 经全局事件缓冲落盘）。返回拆卸函数（测试用；生产随进程生命周期）。
 */
export function wireDirectRowSink(): () => void {
  const sink = createDirectRowSink({
    isRemoteOwnedSession,
    appendEvent: (evt) => {
      requireChildDeps().getEventBuffer().append(evt);
    },
  });
  setInsertMessageSink(sink);
  return () => setInsertMessageSink(null);
}

/**
 * 启动回填：既有委派记录里 sessionId 非空的登记为远端归属会话
 * （ownerNodeId = byNode，groupId = 记录上的组归属 ?? null）。返回写入条数。
 *
 * 只补缺不覆盖、逐条容错：已登记的跳过（不覆写 live 路径写对的 group_id）；
 * 会话已删的记录跳过（否则外键失败会打断启动）；单条失败 warn 后继续。
 */
export function backfillRemoteOwners(): number {
  const db = getDb();
  const records = createHubDelegationStore(db).list();
  const sessionExists = db.prepare('SELECT 1 AS hit FROM sessions WHERE id = ?');
  const liveRecords = records.filter((record) => {
    if (!record.sessionId) return true;
    if (isRemoteOwnedSession(record.sessionId)) return true; // 纯函数按已登记跳过
    if (sessionExists.get(record.sessionId) !== undefined) return true;
    logger.warn('远端归属回填跳过已删会话', {
      taskId: record.taskId,
      sessionId: record.sessionId,
    });
    return false;
  });
  let written = 0;
  backfillRemoteOwnersFromDelegations(
    liveRecords,
    (input) => {
      try {
        upsertRemoteOwner(input);
        written += 1;
      } catch (err) {
        logger.warn('远端归属回填失败（跳过该条继续）', {
          sessionId: input.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    isRemoteOwnedSession,
  );
  return written;
}

/**
 * 存量直落行补事件（启动回填）：已登记会话里没有任何事件的 owner / system 行各补一条
 * direct_body（payload.body = 行正文，seq 按该消息算 = 0）。幂等：只处理零事件的行。
 * 实现是 storage/messages/direct-body-backfill.ts 的叶子（hub 1.15 Task 13，复验缺陷 D8
 * 抽出——委派执行器端口登记所有者后按会话调同一叶子）；这里只负责失败留痕与返回条数。
 */
export function backfillDirectBodyEvents(): number {
  const result = runDirectBodyBackfill();
  for (const failure of result.failures) {
    logger.warn('存量直落行补 direct_body 失败（跳过该行继续）', {
      messageId: failure.messageId,
      error: failure.error instanceof Error ? failure.error.message : String(failure.error),
    });
  }
  return result.inserted;
}

/**
 * 启动子节点远端会话侧（initHub 调用的单点，fire-and-forget）：预加载重依赖 →
 * 装直落行挂钩 → 登记回填 → 存量直落行补 direct_body。各自 try/catch + warn，
 * 任何失败都不挡 hub 连接启动。
 *
 * 预加载失败只落它自己那一条 warn：后三步不依赖那八个重依赖，照常执行、不落 warn
 * （直落行挂钩照装——它真要追加事件时才在 insertMessage 的挂钩兜底里落一条 warn，
 * 消息行照常落库、只少一条 direct_body 事件）。session.* 请求进来时 hub/index 会再试
 * 一次预加载（loadRemoteSessionChildDeps 失败后允许重试）。
 */
export async function bootRemoteSessionChildSide(): Promise<void> {
  try {
    await loadRemoteSessionChildDeps();
  } catch (err) {
    logger.warn('远端会话子节点依赖预加载失败（不阻塞启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    wireDirectRowSink();
  } catch (err) {
    logger.warn('远端会话直落行挂钩安装失败（不阻塞启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    backfillRemoteOwners();
  } catch (err) {
    logger.warn('远端归属回填失败（不阻塞启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    backfillDirectBodyEvents();
  } catch (err) {
    logger.warn('存量直落行补 direct_body 失败（不阻塞启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
