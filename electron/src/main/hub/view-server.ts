// electron/src/main/hub/view-server.ts
//
// 远程查看服务端（momo-hub M2e T14，目标节点侧，spec §3.1 view.* 六方法 /
// §5.4 leader 四视图 / §8.4 只读红线 / MC3 拉取+尾部订阅）。
//
// 职责：
//   1) view.workspace / view.sessions / view.messages / view.tasks 四组装器
//      ——查询面全部复用既有域入口（sessions/tasks 域 DAO + snapshot-builder
//      同款配置域查询），零旁路 SQL 写路径
//   2) view.subscribe / view.unsubscribe 尾部订阅登记——复用 message_events
//      缓冲面（与 delegation-ports.sessionTailProduct 同款 rowid 单调游标）；
//      订阅后 500ms 轮询新事件、批 ≤200 条经 VIEW_WIRE.tail 上行（同委派
//      进度拍节流纪律）；consent 关闭时停发（T13 交接：hub 不杀既有订阅，
//      目标侧停上行；重开后游标未推进——关窗期事件在恢复后首批补投，无缺口）
//   3) 只读红线（§8.4）：八方法零写路径——组装器只含 SELECT；subscribe/
//      unsubscribe 仅动内存订阅表（连接管理语义，非业务写）。测试对源码静态
//      断言无 INSERT/UPDATE/DELETE。
//   4) M3.2 远端可见性（协议 1.4.0）：view.workspaces 空间清单（白名单投影）+
//      view.files 只读文件树（list 500 截断 / read 256KB 截断 base64）——全程
//      WorkspaceFS 只读面，零写调用。
//
// ViewMessage 投影（协议 §3.1：seq 天然全序单调，富形态由目标节点序列化进
// content）：seq=message_events.rowid（与 sessionTailProduct 游标同键）、
// role=user/assistant（messages.sender 推导）、content=事件载荷文本投影
// （text_delta/final/tool_call_start/thinking/…）；工具事件以「调用工具 X」
// 前缀序列化——与 DelegationTail excerpt 同约定，leader 端复用同一渲染。
import { getDb } from '../storage/db';
import { logger } from '../logger';
import { listWorkspaces } from '../workspace/crud';
import { listSessionsByWorkspace } from '../storage/sessions/repo';
import { listTasks } from '../storage/tasks/repo';
import { listAvailableMembers, getAgentDefinition, listAgentDefinitions } from '../agent/agent-queries';
import { listTeams } from '../agent/team';
import { listRegistered } from '../mcp/host-manager';
import { listInstalled } from '../skill/zip-uploader';
import { listPlugins, isPluginEnabled } from '../plugin/registry';
import { WorkspaceFS } from '../files/workspace-fs';
import {
  VIEW_RPC,
  VIEW_FILES_ENTRIES_MAX,
  VIEW_FILES_PATH_MAX,
  VIEW_FILES_READ_MAX,
  VIEW_FRAME_REQUIRED_MINOR,
  protocolSupports,
  type RequestEnvelope,
  type RpcErrorPayload,
  type ViewMessage,
  type ViewOverview,
  type ViewSessionSummary,
} from './protocol';
import { VIEW_WIRE } from './view-wire';
import { VIEW_FRAME_EXT_REQUIRED_MINOR, type RemoteViewFrame } from './session-wire';
import {
  aggregateFramesDetailed,
  aggregateTail,
  type AgentLabel,
  type AggregatedFrame,
  type FrameEventRow,
} from './view-frames';
import type { HubViewSettings } from './view-settings';
import type { HubClient, HubResponderResult } from './client';

/** 尾部轮询周期与单批上限（与委派进度拍同节流纪律：500ms 合并 / ≤200 条）。 */
const TAIL_TICK_MS = 500;
const TAIL_BATCH_MAX = 200;
/** 帧页单次请求最多扫描的行窗数：每窗 rowWindowRows 行（防深层无帧区把一次请求拖成全表扫描）。 */
const FRAME_PAGE_SCAN_WINDOWS = 8;
/** 单事件 content 投影封顶（对齐 hub 侧 TAIL_CONTENT_MAX）。 */
const CONTENT_MAX = 256 * 1024;
/** sessions/messages 列表页尺寸上限（DoS 下限）。 */
const SESSIONS_LIMIT_MAX = 100;
const MESSAGES_LIMIT_MAX = 200;
const TASKS_LIMIT = 200;
/** view.files 限额（协议包单源常量——与 hub 侧限额表同值）：单目录条目上限 / 单文件读取字节上限。 */
const FILES_ENTRIES_MAX = VIEW_FILES_ENTRIES_MAX;
const FILES_READ_MAX = VIEW_FILES_READ_MAX;

export interface ViewServerOpts {
  /** 当前连接惰性取用（tail 上行经当前在线连接；连接重建不持过期引用） */
  clientGetter: () => HubClient | null;
  /** 查看同意设置实时读取（关闭 → 停发 tail） */
  settings: () => HubViewSettings;
  /** 轮询周期注入（测试用；默认 500ms） */
  tailTickMs?: number;
  /** 帧页发言者标签解析（ext 打开时给 agent 帧带 senderSlug / senderName）；缺省按本库成员表解析 */
  agentLabel?: (sender: string) => AgentLabel | null;
  /** 帧页单窗读取行数 / 尾部守卫窗口（测试可注入调小；默认 FRAME_ROWS_CAP = 2000） */
  rowWindowRows?: number;
}

interface TailWatch {
  sessionId: string;
  /** 上行成功才推进的单调游标（断线/consent 关窗期不推进——恢复后无缺口） */
  cursor: number;
  /** 帧形态订阅（wire v2）：仅订阅声明 wire:2 且 hub ≥1.13 时置位 */
  wire?: 2;
  /** 未终态帧 frameId → 帧首 rowid（tick 重读下限——游标可越过未终态帧，
   *  每拍从 min(cursor+1, 最小帧首) 重读并整帧重发，终态后自然停发；
   *  观察语义等价「游标只推过已终态帧」〔spec §4.1〕） */
  openStarts: Map<string, number>;
}

function err(code: RpcErrorPayload['code'], message: string): HubResponderResult {
  return { ok: false, payload: { code, message } satisfies RpcErrorPayload };
}

function boundedInt(raw: unknown, fallback: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) return fallback;
  return Math.min(raw, max);
}

function clampContent(text: string): string {
  return text.length > CONTENT_MAX ? text.slice(0, CONTENT_MAX) : text;
}

/** 事件载荷 → content 文本投影（「调用工具 X」前缀与 DelegationTail 同约定）。 */
function projectEventContent(eventType: string, payload: Record<string, unknown>): string {
  if (eventType === 'text_delta' && typeof payload.delta === 'string') return payload.delta;
  if (eventType === 'final' && typeof payload.body === 'string') return payload.body;
  if (eventType === 'tool_call_start' && typeof payload.toolName === 'string') return `调用工具 ${payload.toolName}`;
  if (eventType === 'tool_call_end' && typeof payload.toolName === 'string') {
    return typeof payload.result === 'string'
      ? `工具 ${payload.toolName} 完成: ${payload.result.slice(0, 2000)}`
      : `工具 ${payload.toolName} 完成`;
  }
  if (eventType === 'thinking' && typeof payload.delta === 'string') return `（思考）${payload.delta}`;
  if (typeof payload.body === 'string') return payload.body;
  return `（事件 ${eventType}）`;
}

interface EventRow {
  seq: number;
  at: number;
  message_id: string;
  sender: string;
  source: string | null;
  event_type: string;
  payload_json: string;
}

/** 会话事件投影列（只读面单点；source 供 ext 帧定 owner 的 origin）。 */
const EVENT_SELECT_COLUMNS =
  'e.rowid AS seq, e.created_at AS at, e.message_id AS message_id, m.sender AS sender, m.source AS source, e.event_type AS event_type, e.payload_json AS payload_json';

/** 会话事件读取（只读面单点）：rowid 全序 + 会话归属 JOIN messages。 */
function sessionEvents(sessionId: string, afterSeq: number, direction: '>' | '>=', limit: number): EventRow[] {
  return getDb()
    .prepare(
      `SELECT ${EVENT_SELECT_COLUMNS}
       FROM message_events e JOIN messages m ON m.id = e.message_id
       WHERE m.session_id = ? AND e.rowid ${direction} ?
       ORDER BY e.rowid ASC LIMIT ?`,
    )
    .all(sessionId, afterSeq, limit) as EventRow[];
}

/** 会话事件向后读取：取 rowid <= / < bound（null = 末尾）的最近 limit 行，返回升序。 */
function sessionEventsBefore(
  sessionId: string,
  bound: number | null,
  inclusive: boolean,
  limit: number,
): EventRow[] {
  const db = getDb();
  if (bound === null) {
    const rows = db
      .prepare(
        `SELECT ${EVENT_SELECT_COLUMNS}
         FROM message_events e JOIN messages m ON m.id = e.message_id
         WHERE m.session_id = ?
         ORDER BY e.rowid DESC LIMIT ?`,
      )
      .all(sessionId, limit) as EventRow[];
    return rows.reverse();
  }
  const op = inclusive ? '<=' : '<';
  const rows = db
    .prepare(
      `SELECT ${EVENT_SELECT_COLUMNS}
       FROM message_events e JOIN messages m ON m.id = e.message_id
       WHERE m.session_id = ? AND e.rowid ${op} ?
       ORDER BY e.rowid DESC LIMIT ?`,
    )
    .all(sessionId, bound, limit) as EventRow[];
  return rows.reverse();
}

/** 多条消息在指定序号之前的事件条数（向前开窗补齐所有跨边界消息的预算判定，一条分组查询）。 */
function countSessionMessageEventsBefore(
  sessionId: string,
  messageIds: string[],
  beforeSeq: number,
): Map<string, number> {
  if (messageIds.length === 0) return new Map();
  const placeholders = messageIds.map(() => '?').join(',');
  const rows = getDb()
    .prepare(
      `SELECT e.message_id AS message_id, COUNT(*) AS cnt
       FROM message_events e JOIN messages m ON m.id = e.message_id
       WHERE m.session_id = ? AND e.message_id IN (${placeholders}) AND e.rowid < ?
       GROUP BY e.message_id`,
    )
    .all(sessionId, ...messageIds, beforeSeq) as Array<{ message_id: string; cnt: number }>;
  return new Map(rows.map((r) => [r.message_id, Number(r.cnt)]));
}

/** 多条消息在指定序号之前的事件（升序；向前开窗补齐整帧用，调用方按条数预算择优）。 */
function sessionMessagesEventsBefore(
  sessionId: string,
  messageIds: string[],
  beforeSeq: number,
  limit: number,
): EventRow[] {
  if (messageIds.length === 0) return [];
  const placeholders = messageIds.map(() => '?').join(',');
  return getDb()
    .prepare(
      `SELECT ${EVENT_SELECT_COLUMNS}
       FROM message_events e JOIN messages m ON m.id = e.message_id
       WHERE m.session_id = ? AND e.message_id IN (${placeholders}) AND e.rowid < ?
       ORDER BY e.rowid ASC LIMIT ?`,
    )
    .all(sessionId, ...messageIds, beforeSeq, limit) as EventRow[];
}

/** 按消息分组取「这些消息在 beforeSeq 之前的最后一个事件类型」（SQLite GROUP BY + MAX(rowid) 裸列）。 */
function lastMessageEventTypesBefore(
  sessionId: string,
  messageIds: string[],
  beforeSeq: number,
): Map<string, string> {
  if (messageIds.length === 0) return new Map();
  const placeholders = messageIds.map(() => '?').join(',');
  const rows = getDb()
    .prepare(
      `SELECT e.message_id AS message_id, e.event_type AS event_type, MAX(e.rowid) AS max_rowid
       FROM message_events e JOIN messages m ON m.id = e.message_id
       WHERE m.session_id = ? AND e.message_id IN (${placeholders}) AND e.rowid < ?
       GROUP BY e.message_id`,
    )
    .all(sessionId, ...messageIds, beforeSeq) as Array<{
    message_id: string;
    event_type: string;
    max_rowid: number;
  }>;
  return new Map(rows.map((r) => [r.message_id, r.event_type]));
}

/** 会话当前最大事件 rowid（无事件 = 0）。 */
function sessionMaxSeq(sessionId: string): number {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(MAX(e.rowid), 0) AS m FROM message_events e
       JOIN messages m ON m.id = e.message_id WHERE m.session_id = ?`,
    )
    .get(sessionId) as { m: number };
  return row.m;
}

/** 该会话是否还有早于 / 晚于给定 rowid 的事件（窗口边界与 hasMore 判定） */
function hasSessionEventBefore(sessionId: string, seq: number): boolean {
  return (
    getDb()
      .prepare(
        `SELECT 1 AS hit FROM message_events e JOIN messages m ON m.id = e.message_id
         WHERE m.session_id = ? AND e.rowid < ? LIMIT 1`,
      )
      .get(sessionId, seq) !== undefined
  );
}

function hasSessionEventAfter(sessionId: string, seq: number): boolean {
  return (
    getDb()
      .prepare(
        `SELECT 1 AS hit FROM message_events e JOIN messages m ON m.id = e.message_id
         WHERE m.session_id = ? AND e.rowid > ? LIMIT 1`,
      )
      .get(sessionId, seq) !== undefined
  );
}

/**
 * 帧聚合行读取（尾部窗口，2026-11-20 T-066 实测修复）：会话事件超 CAP 时取
 * 最新 CAP 行。此前升序 LIMIT 头窗（seq>=0 LIMIT 2000）把超限会话的尾部事件
 * 永久排除在帧流外——拉页/订阅种子/增量全读不到（二轮交付正文不上行，
 * 「二次回复数据没实时传」的根因）。帧页语义=最新 limit 帧尾窗，读取面同义。
 */
function sessionEventsTail(sessionId: string, cap: number): EventRow[] {
  const maxSeq = sessionMaxSeq(sessionId);
  return sessionEvents(sessionId, Math.max(0, maxSeq - cap), '>', cap);
}

/** DB 行 → 聚合输入行（payload 解包；损坏载荷置 null 由聚合层跳过；source 透传给 ext 判定 owner origin）。 */
function toFrameEventRow(r: EventRow): FrameEventRow {
  const source = r.source ?? undefined;
  try {
    return { seq: r.seq, at: r.at, messageId: r.message_id, sender: r.sender, source, eventType: r.event_type, payload: JSON.parse(r.payload_json) as Record<string, unknown> };
  } catch {
    return { seq: r.seq, at: r.at, messageId: r.message_id, sender: r.sender, source, eventType: r.event_type, payload: null };
  }
}

/** 缺省发言者标签解析：sender = messages.sender（成员 agent_user_id）→ 定义的 slug 与 name。 */
function resolveDefaultAgentLabel(sender: string): AgentLabel | null {
  const row = getDb()
    .prepare(
      `SELECT d.slug AS slug, d.name AS name
       FROM workspace_agent_members a
       JOIN agent_definitions d ON d.id = a.agent_definition_id
       WHERE a.agent_user_id = ?
       LIMIT 1`,
    )
    .get(sender) as { slug: string; name: string } | undefined;
  if (!row) return null;
  return { slug: row.slug, name: row.name };
}

/** 内部帧剥掉开窗旁路 firstRowid（上线帧不带） */
function stripFirstRowid(frame: AggregatedFrame): RemoteViewFrame {
  const { firstRowid: _firstRowid, ...wire } = frame;
  return wire;
}

function toViewMessage(r: EventRow): ViewMessage {
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(r.payload_json) as Record<string, unknown>;
  } catch {
    // 脏载荷退化为事件名占位（显示侧不炸）
  }
  return {
    seq: r.seq,
    at: r.at,
    role: r.sender === 'owner' ? 'user' : 'assistant',
    content: clampContent(projectEventContent(r.event_type, payload)),
  };
}

function findWorkspaceIdByName(workspaceName: string): string | null {
  return listWorkspaces().find((w) => w.name === workspaceName)?.id ?? null;
}

export class ViewServer {
  private readonly watchers = new Map<string, TailWatch>();
  private timer: NodeJS.Timeout | null = null;
  private readonly tailTickMs: number;
  private readonly rowWindowRows: number;
  private readonly labelResolver: (sender: string) => AgentLabel | null;

  constructor(private readonly opts: ViewServerOpts) {
    this.tailTickMs = opts.tailTickMs ?? TAIL_TICK_MS;
    // 至少 2 行：尾部守卫窗口 = maxSeq - rowWindowRows + 2 才恒包含最新一行（rowWindowRows=1 时窗口起点落在 maxSeq 之后）
    this.rowWindowRows = Math.max(2, opts.rowWindowRows ?? ViewServer.FRAME_ROWS_CAP);
    this.labelResolver = opts.agentLabel ?? resolveDefaultAgentLabel;
  }

  /** ext 版本门单点：新帧种 / 新字段只在 hub 协议 ≥ 1.15 且连接已知时发（旧 hub 会对未知 kind 整批拒收）。 */
  private frameExtEnabled(client: HubClient | null): boolean {
    return client !== null && protocolSupports(client.hubProtoVer() ?? '', VIEW_FRAME_EXT_REQUIRED_MINOR);
  }

  /** 单拍 / 单页一次性的标签解析器：按 sender 记忆化，解析抛错按 null 处理并 warn（不拖垮 tick / 帧页）。 */
  private makeAgentLabeler(): (sender: string) => AgentLabel | null {
    const cache = new Map<string, AgentLabel | null>();
    return (sender: string) => {
      if (cache.has(sender)) return cache.get(sender) ?? null;
      let label: AgentLabel | null = null;
      try {
        label = this.labelResolver(sender);
      } catch (err) {
        logger.warn('查看帧发言者标签解析失败', {
          sender,
          error: err instanceof Error ? err.message : String(err),
        });
        label = null;
      }
      cache.set(sender, label);
      return label;
    };
  }

  /** view.* 八方法 responder 入口（hub 定向 req → 组装/登记 → res）。 */
  async handleViewRequest(req: RequestEnvelope): Promise<HubResponderResult> {
    const p = (req.payload ?? {}) as Record<string, unknown>;
    switch (req.method) {
      case VIEW_RPC.workspace: {
        const name = typeof p.workspaceName === 'string' ? p.workspaceName : '';
        const wsId = findWorkspaceIdByName(name);
        if (!wsId) return err('not_found', `工作空间不存在: ${name || '（未指定）'}`);
        return { ok: true, payload: this.assembleWorkspace(wsId, name) };
      }
      case VIEW_RPC.sessions: {
        const name = typeof p.workspaceName === 'string' ? p.workspaceName : '';
        const wsId = findWorkspaceIdByName(name);
        if (!wsId) return err('not_found', `工作空间不存在: ${name || '（未指定）'}`);
        const limit = boundedInt(p.limit, 50, SESSIONS_LIMIT_MAX);
        const beforeSeq = typeof p.beforeSeq === 'number' && Number.isInteger(p.beforeSeq) && p.beforeSeq > 0
          ? p.beforeSeq
          : null;
        return { ok: true, payload: { sessions: this.assembleSessions(wsId, beforeSeq, limit) } };
      }
      case VIEW_RPC.messages: {
        const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
        if (!sessionId) return err('bad_request', 'sessionId 缺失');
        const row = getDb()
          .prepare('SELECT id, workspace_id FROM sessions WHERE id = ?')
          .get(sessionId) as { id: string; workspace_id: string } | undefined;
        if (!row) return err('not_found', `会话不存在: ${sessionId}`);
        // workspaceName 为面板上下文附加键（协议 ViewMessagesReq 未含）：携带时
        // 校验会话归属，跨空间会话 id 探测一律 not_found（§3.3 防探测不细分）
        if (typeof p.workspaceName === 'string' && findWorkspaceIdByName(p.workspaceName) !== row.workspace_id) {
          return err('not_found', `会话不存在: ${sessionId}`);
        }
        const fromSeq = typeof p.fromSeq === 'number' && Number.isInteger(p.fromSeq) && p.fromSeq >= 0
          ? p.fromSeq
          : 0;
        const limit = boundedInt(p.limit, 50, MESSAGES_LIMIT_MAX);
        // wire:2 帧页——已知旧 hub（<1.13）降级 legacy 投影（终审 Important#4：订阅
        // 协商不成立时渲染面恒 legacy，帧页会把历史变「空白」）；client 未知（离线
        // 测试态）不拦——帧页响应本身对旧 hub 无害，协商成立与否由订阅回显裁定
        const hubClient = this.opts.clientGetter();
        const wireCapable = p.wire === 2
          && (hubClient === null || protocolSupports(hubClient.hubProtoVer() ?? '', VIEW_FRAME_REQUIRED_MINOR));
        if (wireCapable) {
          const afterSeq = typeof p.afterSeq === 'number' && Number.isInteger(p.afterSeq) && p.afterSeq >= 0
            ? p.afterSeq
            : null;
          return {
            ok: true,
            payload: this.assembleFramePage(sessionId, fromSeq, limit, afterSeq, this.frameExtEnabled(hubClient)),
          };
        }
        return { ok: true, payload: this.assembleMessages(sessionId, fromSeq, limit) };
      }
      case VIEW_RPC.tasks: {
        const name = typeof p.workspaceName === 'string' ? p.workspaceName : '';
        const wsId = findWorkspaceIdByName(name);
        if (!wsId) return err('not_found', `工作空间不存在: ${name || '（未指定）'}`);
        return { ok: true, payload: { tasks: this.assembleTasks(wsId) } };
      }
      case VIEW_RPC.subscribe: {
        const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
        if (!sessionId) return err('bad_request', 'sessionId 缺失');
        const exists = getDb().prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId) as
          | { id: string }
          | undefined;
        if (!exists) return err('not_found', `会话不存在: ${sessionId}`);
        // wire v2 协商：请求声明 + hub ≥1.13 双成立才回显（旧 hub 会把帧形态 tail
        // 整包拒——hubProtoVer 门防 tail 永久失败重试；离线/未知版本保守降级）
        const client = this.opts.clientGetter();
        const wireOk = p.wire === 2
          && client !== null
          && protocolSupports(client.hubProtoVer() ?? '', VIEW_FRAME_REQUIRED_MINOR);
        this.subscribe(sessionId, wireOk ? 2 : undefined, wireOk && this.frameExtEnabled(client));
        return { ok: true, payload: wireOk ? { ok: true, wire: 2 } : { ok: true } };
      }
      case VIEW_RPC.unsubscribe: {
        const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
        if (!sessionId) return err('bad_request', 'sessionId 缺失');
        this.unsubscribe(sessionId);
        return { ok: true, payload: { ok: true } };
      }
      case VIEW_RPC.workspaces: {
        // M3.2 远端空间清单：投影白名单 {id,name,description}——刻意不暴露
        // directoryPath/ownerId（本机路径泄漏面，spec §2.3 风险表末行）
        const workspaces = listWorkspaces().map((w) => ({
          id: w.id,
          name: w.name,
          description: w.description,
        }));
        return { ok: true, payload: { workspaces } };
      }
      case VIEW_RPC.files: {
        const name = typeof p.workspaceName === 'string' ? p.workspaceName : '';
        const ws = listWorkspaces().find((w) => w.name === name);
        if (!ws) return err('not_found', `工作空间不存在: ${name || '（未指定）'}`);
        if (p.op !== 'list' && p.op !== 'read') return err('bad_request', 'op 缺失或非法（仅 list/read）');
        const relPath = typeof p.path === 'string' && p.path !== '' ? p.path : '.';
        if (relPath.length > VIEW_FILES_PATH_MAX) return err('bad_request', `path 过长（上限 ${VIEW_FILES_PATH_MAX} 字符）`);
        // 每工作空间独立 WorkspaceFS 实例且不带 extraRoots——只读域 = 工作空间根
        // （assertInWorkspace 拒 .. 越界 / 符号链接逃逸 / .git 保护，listDir 再滤 .git* 前缀）。
        // 越界/逃逸/不存在一律 not_found 不细分（沿 messages anti-probe 口径 :167-171）
        const wsFs = new WorkspaceFS(ws.directoryPath);
        if (p.op === 'list') {
          try {
            const all = await wsFs.listDir(relPath);
            const truncated = all.length > FILES_ENTRIES_MAX;
            return {
              ok: true,
              payload: {
                entries: truncated ? all.slice(0, FILES_ENTRIES_MAX) : all,
                truncated,
              },
            };
          } catch {
            return err('not_found', `目录不存在或不可访问: ${relPath}`);
          }
        }
        try {
          const buf = await wsFs.readFile(relPath);
          const truncated = buf.length > FILES_READ_MAX;
          const content = (truncated ? buf.subarray(0, FILES_READ_MAX) : buf).toString('base64');
          return { ok: true, payload: { content, size: buf.length, truncated } };
        } catch {
          return err('not_found', `文件不存在或不可访问: ${relPath}`);
        }
      }
      default:
        return err('unknown_method', `节点不支持的查看方法: ${req.method}`);
    }
  }

  /**
   * view.workspace 组装（七字段——配置面与 snapshot-builder 查询域对齐）。
   * 名单排除（2026-12-05 插件总闸设计 §3.3(c)，R9）：所属插件在本工作空间已停用的插件智能体
   * 是「不可用的成员」——agentMembers 不列它；队长不可用的团队整队不列；其余团队的
   * memberNames 只列可用成员的名字。判定不在这里另写：可用成员清单取 agent-queries 的
   * listAvailableMembers（过滤表达式只此一份；成员行上的 unavailableReason 由 rowToMember 现算）。
   * 节点快照（snapshot-builder）不走这条——它是配置面的忠实描述，照常列出。
   */
  private assembleWorkspace(workspaceId: string, workspaceName: string): ViewOverview {
    const members = listAvailableMembers(workspaceId);
    const nameByInstance = new Map(members.map((m) => [m.instanceId, m.agentName]));
    const agentMembers = members.map((m) => {
      const def = getAgentDefinition(m.agentDefinitionId);
      return { name: m.agentName, ...(def?.slug ? { agentSlug: def.slug } : {}) };
    });
    const teams = listTeams(workspaceId)
      // 队长不在可用名单里 → 整队不列
      .filter((t) => nameByInstance.has(t.leaderInstanceId))
      .map((t) => ({
        name: t.name,
        leaderName: nameByInstance.get(t.leaderInstanceId) ?? '',
        // 成员名只取可用名单里的（不可用的成员没有名字可列）
        memberNames: t.members.flatMap((mm) => {
          const memberName = nameByInstance.get(mm.instanceId);
          return memberName === undefined ? [] : [memberName];
        }),
      }));
    const mcpEnabled = listRegistered()
      .filter((m) => m.enabled && m.transport === 'stdio' && !m.url && m.source !== 'plugin')
      .map((m) => m.name);
    const skills = listInstalled().map((s) => s.slug);
    const pluginsEnabled = listPlugins().filter((p) => isPluginEnabled(p.id, workspaceId)).map((p) => p.id);
    logger.info('查看组装：工作空间概览', { workspaceId, workspaceName, members: members.length });
    return {
      overview: {
        name: workspaceName,
        description: listWorkspaces().find((w) => w.id === workspaceId)?.description ?? '',
        sessionCount: listSessionsByWorkspace(workspaceId).length,
      },
      agentMembers,
      teams,
      mcpEnabled,
      skills,
      pluginsEnabled,
      resourcesSummary: {
        agent: listAgentDefinitions().length,
        mcp: listRegistered().length,
        skill: listInstalled().length,
        plugin: listPlugins().length,
      },
    };
  }

  /** view.sessions 组装：lastSeq = 会话事件最大 rowid（≈消息数）；lastSeq 降序分页。
   *  delegationId（1.13.0）：tasks.execution_session_id 反查联表——发起方定位链精确匹配。 */
  private assembleSessions(workspaceId: string, beforeSeq: number | null, limit: number): ViewSessionSummary[] {
    const sessions = listSessionsByWorkspace(workspaceId);
    const lastSeqBySession = new Map<string, number>();
    const delegationBySession = new Map<string, string>();
    if (sessions.length > 0) {
      const placeholders = sessions.map(() => '?').join(',');
      const rows = getDb()
        .prepare(
          `SELECT m.session_id AS sid, MAX(e.rowid) AS last_seq FROM message_events e
           JOIN messages m ON m.id = e.message_id
           WHERE m.session_id IN (${placeholders}) GROUP BY m.session_id`,
        )
        .all(...sessions.map((s) => s.id)) as Array<{ sid: string; last_seq: number }>;
      for (const r of rows) lastSeqBySession.set(r.sid, r.last_seq);
      const delRows = getDb()
        .prepare(
          `SELECT execution_session_id AS esid, MAX(delegation_id) AS did FROM tasks
           WHERE delegation_id IS NOT NULL AND execution_session_id IN (${placeholders})
           GROUP BY execution_session_id`,
        )
        .all(...sessions.map((s) => s.id)) as Array<{ esid: string; did: string }>;
      for (const r of delRows) delegationBySession.set(r.esid, r.did);
    }
    return sessions
      .map((s) => ({
        sessionId: s.id,
        title: s.title,
        lastSeq: lastSeqBySession.get(s.id) ?? 0,
        updatedAt: s.lastMessageAt ?? s.createdAt,
        ...(delegationBySession.has(s.id) ? { delegationId: delegationBySession.get(s.id)! } : {}),
      }))
      .filter((s) => (beforeSeq === null ? true : s.lastSeq < beforeSeq))
      .sort((a, b) => b.lastSeq - a.lastSeq)
      .slice(0, limit);
  }

  /** view.messages 组装：seq 升序一页 + hasMore（更早事件是否还在）。 */
  private assembleMessages(sessionId: string, fromSeq: number, limit: number): { messages: ViewMessage[]; hasMore: boolean } {
    const rows = sessionEvents(sessionId, fromSeq, '>=', limit);
    const earlier = fromSeq > 0
      ? getDb()
        .prepare(
          `SELECT e.rowid AS seq FROM message_events e JOIN messages m ON m.id = e.message_id
           WHERE m.session_id = ? AND e.rowid < ? LIMIT 1`,
        )
        .get(sessionId, fromSeq) as { seq: number } | undefined
      : undefined;
    return { messages: rows.map(toViewMessage), hasMore: earlier !== undefined };
  }

  /** 帧页行预算（wire v2）：帧完整性需整帧事件，会话全量行读取上限（DoS 下界——
   *  委派执行会话常态远低于此；超限截断只影响回放深度不影响 tail 实时性）。 */
  private static readonly FRAME_ROWS_CAP = 2000;

  /**
   * view.messages 帧页组装（wire:2）：按序号开窗，两个方向都只返回整帧（设计 2026-12-25 §7.1.2）。
   * afterSeq>0 走向前开窗（断线补拉，优先于 fromSeq 判定）；否则向后开窗
   * （fromSeq>0 = loadEarlier；fromSeq=0 = 最新一页）。
   * 帧从 aggregateFramesDetailed 取得（带窗口相对 firstRowid）——上线前剥掉 firstRowid。
   * 已知局限：单条消息的事件数超过单次请求总预算（rowWindowRows × FRAME_PAGE_SCAN_WINDOWS）
   * 时，该消息及其之前的更早历史按到头处理（该页返回空帧且 hasMore: false，调用方收口）。
   */
  private assembleFramePage(
    sessionId: string,
    fromSeq: number,
    limit: number,
    afterSeq: number | null = null,
    ext = false,
  ): { frames: RemoteViewFrame[]; hasMore: boolean } {
    if (afterSeq !== null && afterSeq > 0) {
      return this.assembleFramePageForward(sessionId, afterSeq, limit, ext);
    }
    return this.assembleFramePageBackward(sessionId, fromSeq, limit, ext);
  }

  /**
   * 向前开窗（afterSeq）：读 rowid ≥ afterSeq 的行窗累加聚合，按 seq > afterSeq 过滤。
   * 窗口上界取含头（≥ afterSeq）：光标落在帧首时该帧整帧可取；首窗（及后续新出现的消息）
   * 对所有「窗口内有行、且在 afterSeq 之前也有行」的消息补齐它们 afterSeq 之前的事件
   * （穿插流式下一条消息的首事件可能在 afterSeq 之前、窗口内只出现尾部）。补齐行计入
   * 总预算；预算内补不齐的消息整条帧不返回（调用方已有其头部，等终态的 final.body 权威
   * 全文兜底）。窗口右边界可能截断的帧丢掉；不足 limit 帧就续读下一窗，每窗至多
   * rowWindowRows 行、单次请求至多扫 FRAME_PAGE_SCAN_WINDOWS 窗。到上界仍不足时：有整帧
   * 返回已有整帧 + hasMore: true；连整帧都凑不出（预算用尽）返回空帧 + hasMore: false
   * （如实表示到不了，调用方按「空页 = 到头」收口，不把无法满足的应答留给调用方）。
   */
  private assembleFramePageForward(
    sessionId: string,
    afterSeq: number,
    limit: number,
    ext: boolean,
  ): { frames: RemoteViewFrame[]; hasMore: boolean } {
    const agentLabel = this.makeAgentLabeler();
    const budget = this.rowWindowRows * FRAME_PAGE_SCAN_WINDOWS;
    let rows: EventRow[] = [];
    let lastSeq = afterSeq;
    let firstChunk = true;
    let reachedEnd = false;
    let safe: AggregatedFrame[] = [];
    const seenMessages = new Set<string>();
    const incompleteMessages = new Set<string>();

    while (true) {
      const cap = Math.min(this.rowWindowRows, budget - rows.length);
      if (cap <= 0) break;
      const chunk = firstChunk
        ? sessionEvents(sessionId, afterSeq, '>=', cap)
        : sessionEvents(sessionId, lastSeq, '>', cap);
      if (chunk.length === 0) {
        reachedEnd = true;
        break;
      }
      firstChunk = false;
      lastSeq = chunk[chunk.length - 1]!.seq;
      reachedEnd = chunk.length < cap || !hasSessionEventAfter(sessionId, lastSeq);

      // 补齐所有在 afterSeq 之前有事件的新消息（不只首行消息）：穿插消息在窗口内只露
      // 尾部时只补首行会把其余消息聚成既非前缀也非后缀的中段。补齐读取计入总预算；
      // 预算内补不齐整条消息的消息记入 incompleteMessages，其帧整条不返回。
      const newMessageIds = [...new Set(chunk.map((r) => r.message_id))].filter((id) => !seenMessages.has(id));
      for (const id of newMessageIds) seenMessages.add(id);
      const counts = countSessionMessageEventsBefore(sessionId, newMessageIds, afterSeq);
      const candidates = newMessageIds
        .map((id) => ({ id, count: counts.get(id) ?? 0 }))
        .filter((c) => c.count > 0);
      if (candidates.length > 0) {
        let remaining = budget - rows.length - chunk.length;
        const selected: Array<{ id: string; count: number }> = [];
        let selectedTotal = 0;
        for (const c of candidates) {
          if (c.count <= remaining) {
            selected.push(c);
            selectedTotal += c.count;
            remaining -= c.count;
          } else {
            incompleteMessages.add(c.id);
          }
        }
        if (selected.length > 0) {
          const earlier = sessionMessagesEventsBefore(sessionId, selected.map((c) => c.id), afterSeq, selectedTotal);
          const earlierCounts = new Map<string, number>();
          for (const r of earlier) earlierCounts.set(r.message_id, (earlierCounts.get(r.message_id) ?? 0) + 1);
          for (const c of selected) {
            if ((earlierCounts.get(c.id) ?? 0) !== c.count) incompleteMessages.add(c.id);
          }
          // 多轮补齐的多条消息更早行要按 rowid 重排（穿插消息各自 earlier 段可能互相交错）
          rows = earlier.concat(rows, chunk).sort((a, b) => a.seq - b.seq);
        } else {
          rows = rows.concat(chunk);
        }
      } else {
        rows = rows.concat(chunk);
      }

      const detailed = aggregateFramesDetailed(rows.map(toFrameEventRow), { ext, agentLabel });
      let candidatesFrames = detailed.filter((f) => f.seq > afterSeq);
      if (incompleteMessages.size > 0) {
        const msgByRowid = new Map(rows.map((r) => [r.seq, r.message_id]));
        candidatesFrames = candidatesFrames.filter((f) => {
          const owner = msgByRowid.get(f.firstRowid);
          return owner === undefined || !incompleteMessages.has(owner);
        });
      }
      if (!reachedEnd && rows.length > 0) {
        const windowLast = rows[rows.length - 1]!.seq;
        candidatesFrames = candidatesFrames.filter((f) => f.seq < windowLast);
      }
      safe = candidatesFrames;
      if (safe.length >= limit || reachedEnd || rows.length >= budget) break;
    }

    const page = safe.length > limit ? safe.slice(0, limit) : safe;
    const frames = page.map(stripFirstRowid);
    const budgetExhausted = !reachedEnd && rows.length >= budget;
    const hasMore =
      frames.length === 0 && budgetExhausted ? false : safe.length > frames.length || !reachedEnd;
    return { frames, hasMore };
  }

  /**
   * 向后开窗（fromSeq / 最新页）：读 rowid ≤ fromSeq（含头——恰以 fromSeq 为末行的帧
   * 必须带齐末行，否则 computed seq < fromSeq 会以半帧混入下一页）的最近行窗，降序取数
   * 后升序聚合。窗口首行不在会话开头时，丢 firstRowid ≤ 窗口首行 rowid 的帧
   * （firstRowid 是窗口相对的——恰在窗口首行开始的帧分不清整帧还是被截了头）；续读更早
   * 窗口（累加聚合）直到窗口首行所在帧的帧首落在窗口之内或读到会话开头为止；不足 limit
   * 帧继续续读。每窗至多 rowWindowRows 行、单次请求至多扫 FRAME_PAGE_SCAN_WINDOWS 窗，
   * 到上界仍不足则返回已有整帧并 hasMore: true。
   *
   * 向后页的前探（fromSeq > 0）：聚合窗口在上沿向后再多读一段（至少 TAIL_BATCH_MAX 行，
   * 取 max(rowWindowRows, TAIL_BATCH_MAX)）——挡的是「横跨 fromSeq 的帧」：一条帧在
   * fromSeq 之前有事件、之后还在继续（消息事件穿插时，前一页已拿到它的整帧），只读
   * ≤ fromSeq 的窗口只能聚到它的前半段，而窗口内末事件 rowid 仍 < fromSeq、滤不掉，
   * 会以半帧混入下一页并覆盖调用方手里的完整版。带上前探后它被聚到 [fromSeq, fromSeq + 前探)
   * 里的事件、seq ≥ fromSeq，自然被 seq < fromSeq 滤掉；完全早于 fromSeq 的帧不受影响。
   * 生命周期帧的 seq 恒等于首事件 rowid（不随后探变化），仍按 seq < fromSeq 这一道滤：
   * 横跨 fromSeq 的生命周期帧会随前探聚成终态返回——重复的生命周期帧无害（调用方按行
   * id 幂等、status 只朝终态走），不额外剔除（否则页边界拆开同消息帧组时会误删调用方
   * 从未拿到过的生命周期帧）。
   * 底边第二道判定（穿插消息）：正文 / 用户帧归属的消息若在窗口首行之前还有事件、且其中
   * 最后一个事件类型是 text_delta，说明这段正文是从窗口之前续过来的——新帧在窗口内的
   * firstRowid 可能仍大于窗口首行（首行属别的消息）、第一道边界判定认不出它，按此判定
   * 丢弃并续读；读到会话开头它自然整帧。frameId 取 # 之前为归属消息 id（msg: / think:
   * 生命周期与思考帧不带正文不丢；工具帧只有 start 在窗口里才成帧、天然整帧不丢）。
   * 残余情形：一条帧静默超过前探长度之后才继续（它的 seq 仍 < fromSeq）还会以半帧返回，
   * 由调用方投影器的守卫兜底（不为它做更复杂的查询）。
   */
  private assembleFramePageBackward(
    sessionId: string,
    fromSeq: number,
    limit: number,
    ext: boolean,
  ): { frames: RemoteViewFrame[]; hasMore: boolean } {
    const agentLabel = this.makeAgentLabeler();
    const budget = this.rowWindowRows * FRAME_PAGE_SCAN_WINDOWS;
    let rows: EventRow[] = [];
    let bound: number | null = fromSeq > 0 ? fromSeq : null;
    let inclusive = true;
    let windowAtStart = false;
    let detailed: AggregatedFrame[] = [];
    // 前探段（仅向后页）：只看 rowid > fromSeq 的第一批事件，参与聚合但不进「更早行」计数
    const lookahead: EventRow[] =
      fromSeq > 0
        ? sessionEvents(sessionId, fromSeq, '>', Math.max(this.rowWindowRows, TAIL_BATCH_MAX))
        : [];

    while (true) {
      const cap = Math.min(this.rowWindowRows, budget - rows.length);
      if (cap <= 0) break;
      const chunk = sessionEventsBefore(sessionId, bound, inclusive, cap);
      if (chunk.length === 0) {
        windowAtStart = rows.length === 0 || !hasSessionEventBefore(sessionId, rows[0]!.seq);
        break;
      }
      rows = chunk.concat(rows);
      bound = rows[0]!.seq;
      inclusive = false;
      const windowFirst = rows[0]!.seq;
      windowAtStart = !hasSessionEventBefore(sessionId, windowFirst);

      const aggregateRows = lookahead.length > 0 ? rows.concat(lookahead) : rows;
      detailed = aggregateFramesDetailed(aggregateRows.map(toFrameEventRow), { ext, agentLabel });
      if (fromSeq > 0) detailed = detailed.filter((f) => f.seq < fromSeq);
      if (!windowAtStart) {
        detailed = detailed.filter((f) => f.firstRowid > windowFirst);
        // 底边第二道：窗口首行之前最近事件是 text_delta 的归属消息，其正文帧是从窗口前续过来的半帧
        const owningMessages = new Set<string>();
        for (const f of detailed) {
          if (f.kind !== 'text' && f.kind !== 'user') continue;
          if (f.frameId.startsWith('msg:') || f.frameId.startsWith('think:')) continue;
          const owner = f.frameId.split('#')[0];
          if (owner) owningMessages.add(owner);
        }
        if (owningMessages.size > 0) {
          const lastTypes = lastMessageEventTypesBefore(sessionId, [...owningMessages], windowFirst);
          const continued = new Set<string>();
          for (const owner of owningMessages) {
            if (lastTypes.get(owner) === 'text_delta') continued.add(owner);
          }
          if (continued.size > 0) {
            detailed = detailed.filter((f) => {
              if (f.kind !== 'text' && f.kind !== 'user') return true;
              if (f.frameId.startsWith('msg:') || f.frameId.startsWith('think:')) return true;
              const owner = f.frameId.split('#')[0];
              return owner === undefined || !continued.has(owner);
            });
          }
        }
      }

      if (detailed.length >= limit || windowAtStart || rows.length >= budget) break;
    }

    const page = detailed.length > limit ? detailed.slice(detailed.length - limit) : detailed;
    const frames = page.map(stripFirstRowid);
    const budgetExhausted = !windowAtStart && rows.length >= budget;
    const hasMore =
      frames.length === 0 && budgetExhausted ? false : detailed.length > frames.length || !windowAtStart;
    return { frames, hasMore };
  }

  /** view.tasks 组装：目标节点本地 #T 任务（最新在前）。 */
  private assembleTasks(workspaceId: string): Array<{ taskId: string; title: string; status: string; updatedAt: number }> {
    return listTasks({ workspaceId, orderBy: 'created_at_desc', limit: TASKS_LIMIT }).map((t) => ({
      taskId: t.id,
      title: t.title,
      status: t.status,
      updatedAt: t.updatedAt,
    }));
  }

  /** 订阅登记：游标锚定当前最大事件 rowid（订阅后新事件才上行）。幂等重订不降级——
   *  已帧形态订阅后 legacy 重订保持帧形态（tail 分流一致性优先于请求序）。
   *  帧形态订阅同时种子 openStarts（终审 C3c）：全量聚合一次找出「订阅锚点之前
   *  已开始、尚未终态」的帧——否则首个 tick 只读到锚点后的增量，流式帧快照缺前缀。 */
  private subscribe(sessionId: string, wire?: 2, ext = false): void {
    const existing = this.watchers.get(sessionId);
    if (existing) {
      if (wire === 2) existing.wire = 2;
      return;
    }
    const maxSeq = sessionMaxSeq(sessionId);
    let openStarts = new Map<string, number>();
    if (wire === 2 && maxSeq > 0) {
      // openStarts 种子仍读尾窗（不回退成全量聚合）：ext 打开时把未终态 message / thinking 帧一并种上
      const rows = sessionEventsTail(sessionId, ViewServer.FRAME_ROWS_CAP).map(toFrameEventRow);
      openStarts = new Map(aggregateTail(rows, { ext }).openStarts);
    }
    this.watchers.set(sessionId, { sessionId, cursor: maxSeq, ...(wire === 2 ? { wire } : {}), openStarts });
    this.ensureTimer();
    logger.info('查看尾部订阅已登记', { sessionId, cursor: maxSeq, wire, openSeeds: openStarts.size });
  }

  private unsubscribe(sessionId: string): void {
    if (this.watchers.delete(sessionId)) logger.info('查看尾部订阅已注销', { sessionId });
    if (this.watchers.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.tailTickMs);
    this.timer.unref?.();
  }

  /** 尾部轮询：读增量 → consent 关则跳过（游标不推进）→ 上行成功才推进游标。 */
  private tick(): void {
    if (this.watchers.size === 0) return;
    const allowed = this.opts.settings().allowGroupView;
    const client = this.opts.clientGetter();
    for (const w of [...this.watchers.values()]) {
      if (w.wire === 2) {
        this.tickFrames(w, client, allowed);
        continue;
      }
      const rows = sessionEvents(w.sessionId, w.cursor, '>', TAIL_BATCH_MAX);
      if (rows.length === 0) continue;
      if (!allowed) continue; // 关窗：不读游标推进——重开后首批补投关窗期事件
      if (!client || client.state() !== 'online') continue; // 离线：游标不推进，重连后续传
      const events = rows.map(toViewMessage);
      void client
        .request(VIEW_WIRE.tail, { sessionId: w.sessionId, events })
        .then(() => {
          w.cursor = rows[rows.length - 1]!.seq;
        })
        .catch((err) => {
          logger.warn('查看尾部上行失败（游标不推进，下轮重试）', {
            sessionId: w.sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  }

  /** 帧形态 tick：从 min(cursor+1, 未终态帧首) 重读整帧 → 聚合上行 → 游标只朝前推进。 */
  private tickFrames(w: TailWatch, client: HubClient | null, allowed: boolean): void {
    let readFrom: number;
    let batch: number;
    if (w.openStarts.size > 0) {
      const maxSeq = sessionMaxSeq(w.sessionId);
      const rawReadFrom = Math.min(w.cursor + 1, ...w.openStarts.values());
      // 尾流不冻结守卫（只在有在途帧时生效）：未终态帧首距游标超过单窗行数时，原实现读取窗恒被截在
      // readFrom + rowWindowRows - 1、成功回调又把 cursor 钉回该处，下一拍读到同一批行——
      // 该订阅的实时尾流从此冻结。窗口起点抬到 maxSeq - rowWindowRows + 2，保证窗口
      // 永远包含最新一行；被裁掉头部的帧是截断视图（Task 7 的尾缀规则负责跳过、本处不管落库）。
      readFrom = Math.max(rawReadFrom, maxSeq - this.rowWindowRows + 2);
      // 深帧重读窗（2026-11-20 T-069 实测修复）：未终态帧首距游标超单拍上限时，
      // 读取窗放大到「帧首 → 游标 + 单拍余量」——否则 LIMIT 恒截在帧尾 final
      // 事件之前，帧永不闭合。单拍上限 rowWindowRows（DoS 下界），并确保覆盖到 maxSeq。
      const rowsToLatest = Math.max(0, maxSeq - readFrom + 1);
      const marginSpan = Math.max(0, w.cursor + 1 - readFrom);
      const span = Math.max(rowsToLatest, marginSpan);
      const rawBatch =
        span >= TAIL_BATCH_MAX
          ? Math.min(span + TAIL_BATCH_MAX, this.rowWindowRows)
          : TAIL_BATCH_MAX;
      batch = Math.min(rawBatch, this.rowWindowRows);
    } else {
      // 无在途帧：沿旧公式每拍从 cursor + 1 读至多 TAIL_BATCH_MAX 行，不查 MAX(rowid)、不抬窗。
      // 冻结只在 openStarts 把读窗钉在 cursor + 1 之前时发生；无条件抬窗会在 consent 关窗 /
      // 离线积压超过一窗行数时跳过 (cursor, readFrom) 之间的整帧，也省掉空闲订阅每拍的扫描。
      readFrom = w.cursor + 1;
      batch = TAIL_BATCH_MAX;
    }
    const rows = sessionEvents(w.sessionId, readFrom - 1, '>', batch);
    if (rows.length === 0) return;
    if (!allowed) return;
    if (!client || client.state() !== 'online') return;
    const ext = this.frameExtEnabled(client);
    const agg = aggregateTail(rows.map(toFrameEventRow), { ext, agentLabel: this.makeAgentLabeler() });
    const lastSeq = rows[rows.length - 1]!.seq;
    // 全部行被裁剪（如纯 thinking 批 ext 关闭）——无帧可发但仍可安全推游标（只朝前）
    if (agg.frames.length === 0) {
      w.cursor = Math.max(w.cursor, lastSeq);
      w.openStarts = new Map();
      return;
    }
    void client
      .request(VIEW_WIRE.tail, { sessionId: w.sessionId, frames: agg.frames })
      .then(() => {
        w.cursor = Math.max(w.cursor, lastSeq);
        w.openStarts = new Map(agg.openStarts);
      })
      .catch((err) => {
        logger.warn('查看尾部帧上行失败（游标不推进，下轮重试）', {
          sessionId: w.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  destroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.watchers.clear();
  }
}
