// electron/src/main/hub/session-server.ts
//
// 子节点远端会话应答器（远端会话 · 步 1，设计 2026-12-25 附录 B2）——纯逻辑，
// 端口注入（不 import electron / agent / im / storage 的运行期模块；类型可用 import type）。
// 四个方法：session.send（发言 / 插话）、session.stop（停止当前回合）、
// session.events（按 seq 向前分页拉原始事件 + 消息头 + 成员快照）、
// session.open（远端会话步 3「直接新建」，设计 2026-12-30 §5.3——在子节点的同名工作空间里
// 建一个真实会话并登记发起方为所有者）。
//
// 写侧校验顺序（send）：登记（session_remote_owners）→ acceptTasks → 正文（校验单点
// validateSessionSendBody 在 hub/session-wire——主节点 session:send 的远端分支发 RPC 之前调同一个函数）；
// 读侧顺序（events）：登记 → allowGroupView → 参数归一 → 读取 → 清洗 → 成头 → 成员快照 →
// 页信封预算（fitEventsPage，hub/session-page-budget——按序列化字节做单条事件 / 正文 / 整页 / 成员清单
// 四层上限并定游标，设计 2026-12-27 §6.1）。
// open 的顺序（设计 2026-12-30 §5.3）：形状校验（fromNodeId fail-closed）→ acceptTasks →
// allowGroupView → 同名工作空间 → 目标解析 → 建会话 → 登记所有者 → 应答；请求方核对跳过
// （此刻还没有登记行，发起方身份由 hub 的组长 → 组员授权兜底）。
import { randomUUID } from 'node:crypto';
import type { RequestEnvelope, RpcErrorPayload } from './protocol';
import type { HubResponderResult } from './client';
import type { MessageRow } from '../storage/messages/repo';
// 类型引用不构成静态导入（CollabTarget 所在的 im/session-ops 在主进程大导入环里——
// 运行期依赖只经 session-server-ports.ts 的 loadRemoteSessionChildDeps 动态预加载）
import type { CollabTarget } from '../im/session-ops';
import type { SessionRow } from '../storage/sessions/repo';
import { fitEventsPage } from './session-page-budget';
// logger 是 util 层（不在「不 import electron / agent / im / storage」的禁列里）：建会收尾
// 两步的兜底留痕要用（复审后小项 ①）——收尾失败只留痕，不把已成功的 open 变成 internal。
import { logger } from '../logger';
import {
  SESSION_EVENTS_PAGE_MAX,
  SESSION_OPEN_MEMBERS_MAX,
  SESSION_OPEN_TITLE_MAX,
  SESSION_OPEN_WORKSPACE_MAX,
  SESSION_RPC,
  SESSION_SEND_BODY_INVALID_TEXT,
  SESSION_SEND_BODY_TOO_LARGE_TEXT,
  validateSessionSendBody,
  type SessionEventWire,
  type SessionMessageHead,
  type SessionOpenTarget,
  type SessionRemoteAgent,
} from './session-wire';

/** 事件读取的原始行（端口返回，未清洗） */
export interface SessionRawEvent {
  seq: number;
  messageId: string;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

/** 消息头读取的原始行（端口返回，未投影） */
export interface SessionRawMessage {
  id: string;
  sender: string;
  source: string;
  status: 'streaming' | 'done' | 'failed' | 'aborted';
  body: string;
  createdAt: number;
}

/** 应答器端口（生产实现在 session-server-ports.ts；测试注入 fake） */
export interface SessionServerPorts {
  acceptTasks(): boolean;
  allowGroupView(): boolean;
  isRemoteOwnedSession(sessionId: string): boolean;
  /**
   * 登记表里该会话的 owner 节点 id（生产 = getRemoteOwner(sessionId)?.ownerNodeId ?? null）——
   * 请求方核对（hub 1.15 任务 6，设计 2026-12-27 §6.2）用；未登记 → null。
   */
  remoteOwnerOf(sessionId: string): string | null;
  /** 生产 = isLaneOccupied（内存活跃流 ∪ DB in_progress 兜底） */
  isTurnInFlight(sessionId: string): boolean;
  agentLabel(sender: string): { slug?: string; name?: string } | null;
  /** 会话成员快照（队长 + 成员） */
  sessionAgents(sessionId: string): SessionRemoteAgent[];
  sendRemoteMessage(input: { sessionId: string; body: string; messageId: string }): Promise<void>;
  stopSession(sessionId: string): void;
  /** 清洗前的读取；会话不存在 → null */
  readEvents(input: { sessionId: string; afterSeq: number; limit: number }): {
    events: SessionRawEvent[];
    messages: SessionRawMessage[];
    hasMore: boolean;
  } | null;
  /**
   * 单条事件超过线上上限、载荷被占位替换时的留痕（设计 §6.1 第 1 条；生产 = logger.warn，
   * 只带标识与字节数、不带载荷内容）。可选端口：不注入时照常出页。
   */
  onEventCapped?(info: {
    sessionId: string;
    seq: number;
    messageId: string;
    eventType: string;
    originalBytes: number;
  }): void;
  /**
   * 请求方不匹配的留痕（设计 2026-12-27 §6.2 的配套；生产 = logger.warn，只带 method /
   * sessionId / fromNodeId、不带正文）：hub 置位的 fromNodeId 是字符串、却不等于登记表里
   * 该会话的 owner 时调用（owner 投影读不到的 fail-closed 分支同样算不匹配）。应答仍是
   * not_found（与「未登记」同码同文，不泄露会话存在性）——这里只留痕。可选端口：不注入时
   * 行为不变。
   */
  onRequesterMismatch?(input: { method: string; sessionId: string; fromNodeId: string }): void;
  // ── session.open 的五个端口（远端会话步 3，设计 2026-12-30 §5.3）────────────────────
  /** 按名字找同名工作空间（生产 = listWorkspaces 现查；没有 → null） */
  workspaceIdByName(name: string): string | null;
  /** 按定义 slug 解析工作空间成员实例 id（解析不到 / 不可用 → null——名单排除与委派进站解析同口径） */
  resolveAgentBySlug(workspaceId: string, agentSlug: string): string | null;
  /** 按成员名（定义名）解析工作空间成员实例 id（解析不到 / 不可用 → null） */
  resolveAgentByName(workspaceId: string, agentName: string): string | null;
  /**
   * 建协作会话（生产 = createCollabSession(kind: 'chat')——写路径红线：会话行只走它）。
   * title null = 占位标题 + title_auto=1（createCollabSession 的留空语义）。
   */
  createChatSession(input: { workspaceId: string; title: string | null; target: CollabTarget }): SessionRow;
  /**
   * 登记远端所有者（生产 = upsertRemoteOwner）：open 路径的 group_id 非空——与步 1 回填
   * 路径写 NULL 不同；session.send 的请求方核对与步 2 的会话键转发都读这张表。
   */
  registerOwner(input: { sessionId: string; ownerNodeId: string; groupId: string }): void;
  /**
   * 建会成功后广播会话列表变化（终审修复 B1 = 验收 D4；生产 = session-service 的
   * broadcastSessionListChanged）：兄弟路径（M5.3 团队外派建会、主节点
   * session:createRemote、M2e 定时任务建执行会话）都广播——缺它则子节点用户停留在
   * 会话视图时看不到本机新建的远端会话（renderer 对不在列表里的会话直接跳过），
   * 切走再切回才出现。可选端口：不注入时行为不变（旧装配 / 只验纯逻辑的测试）。
   * 只在 registerOwner 成功后调用——登记失败的 internal 出口零推送（B1 锁）。
   */
  notifySessionListChanged?(): void;
  /**
   * 建会成功后的无团多成员 leader 基础作用域重配（终审修复 B2 = 验收 D3；生产 =
   * session-service 的 maybeReconfigureBaseLeader，经 RemoteSessionChildDeps 预加载）：
   * leader 池在 open 之前已热起时，其旧 AGENT_CONFIG.subAgents 不含本会话新选入的成员
   * ——不重配则队长整个会话生命周期拿不到派发面（首轮无 dispatch / 不能 request_human）。
   * 可选端口同上；单成员 / 团队会话由实现内部跳过。
   */
  reconfigureBaseLeader?(sessionId: string): void;
}

export const SESSION_ERROR_TEXT = {
  acceptOff: '本节点已关闭任务委派接受，不受理远端会话消息',
  notFound: '会话不存在或不受理远端会话消息',
  viewOff: '本节点已关闭「允许本组查看」，不提供远端会话内容',
  // session.open 的两条开关文案（设计 2026-12-30 §5.3）——与 send / events 的既有文案区分：
  // open 是「会话建不成」，send / events 是「不发 / 不读」
  openAcceptOff: '该节点未开启「接受任务委派」',
  openViewOff: '该节点关闭了「允许本组查看」，无法在其上新建远端会话',
  // 正文两条是校验单点（validateSessionSendBody）的返回值——主节点本机拒绝同文
  bodyInvalid: SESSION_SEND_BODY_INVALID_TEXT,
  bodyTooLarge: SESSION_SEND_BODY_TOO_LARGE_TEXT,
} as const;

const DEFAULT_EVENTS_LIMIT = 200;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 剥掉指定键后加 mirror: true（复制载荷） */
function copyPayloadWithout(
  payload: Record<string, unknown>,
  strip: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!strip.has(k)) out[k] = v;
  }
  out.mirror = true;
  return out;
}

const TOOL_CALL_START_STRIP: ReadonlySet<string> = new Set([
  'isDispatch',
  'subStreamSessionId',
  'subAgentName',
  'subAgentAvatar',
]);
const TOOL_CALL_RESULT_STRIP: ReadonlySet<string> = new Set(['subStatus']);
const STEER_KEEP_KEYS = ['body', 'respond', 'receipt'] as const;

/**
 * 出口清洗（设计附录 B2）：思考事件只留类型与镜像标记；thinking_truncated 整行不发；
 * steer 剥 context；工具事件剥派发嵌套标记；保留下来的事件载荷一律加 mirror: true。
 * 返回新对象，入参不被改动。
 *
 * seq 语义 = 子节点 message_events 的事件全序键（rowid，由 session-server-ports 的
 * readEvents 投影而来）。
 */
export function sanitizeEventForWire(evt: SessionRawEvent): SessionEventWire | null {
  if (evt.eventType === 'thinking_truncated') return null;
  const payload = (evt.payload ?? {}) as Record<string, unknown>;
  let nextPayload: Record<string, unknown>;
  if (evt.eventType === 'thinking_delta' || evt.eventType === 'thinking') {
    // 思考内容永远不出子节点：载荷整体替换，只留镜像标记
    nextPayload = { mirror: true };
  } else if (evt.eventType === 'steer') {
    nextPayload = {};
    for (const key of STEER_KEEP_KEYS) {
      if (Object.prototype.hasOwnProperty.call(payload, key)) nextPayload[key] = payload[key];
    }
    nextPayload.mirror = true;
  } else if (evt.eventType === 'tool_call_start') {
    nextPayload = copyPayloadWithout(payload, TOOL_CALL_START_STRIP);
  } else if (evt.eventType === 'tool_call_result') {
    nextPayload = copyPayloadWithout(payload, TOOL_CALL_RESULT_STRIP);
  } else {
    nextPayload = copyPayloadWithout(payload, new Set());
  }
  return {
    seq: evt.seq,
    messageId: evt.messageId,
    eventType: evt.eventType,
    payload: nextPayload,
    createdAt: evt.createdAt,
  };
}

/** 消息行 → 消息头：agent 发送者经 agentLabel 解析 slug / name（返回 null 则两键都不带） */
export function projectMessageHeads(
  messages: readonly SessionRawMessage[],
  agentLabel: (sender: string) => { slug?: string; name?: string } | null,
): SessionMessageHead[] {
  return messages.map((m) => {
    const source: SessionMessageHead['source'] =
      m.source === 'local' || m.source === 'matrix' || m.source === 'hub' ? m.source : 'local';
    const head: SessionMessageHead = {
      id: m.id,
      sender: m.sender,
      source,
      status: m.status,
      body: m.body,
      createdAt: m.createdAt,
    };
    if (m.sender !== 'owner' && m.sender !== 'system') {
      const label = agentLabel(m.sender);
      if (label !== null) {
        if (typeof label.slug === 'string') head.senderSlug = label.slug;
        if (typeof label.name === 'string') head.senderName = label.name;
      }
    }
    return head;
  });
}

function normalizeAfterSeq(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  const n = Math.floor(raw);
  return n > 0 ? n : 0;
}

function normalizeLimit(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return DEFAULT_EVENTS_LIMIT;
  return Math.min(raw, SESSION_EVENTS_PAGE_MAX);
}

function err(code: RpcErrorPayload['code'], message: string): HubResponderResult {
  return { ok: false, payload: { code, message } satisfies RpcErrorPayload };
}

/**
 * 请求方核对（hub 1.15 任务 6，设计 2026-12-27 §6.2）：hub 转发 session.* 时在载荷里
 * 权威置位 fromNodeId（覆盖客户端携带值，§4.3）——置的是请求方节点 id，而登记表里该
 * 会话的 owner_node_id 正是委派发起方，两者相等才算合法请求方。载荷不带 / 非字符串 →
 * 按「缺失」处理，维持只校验已登记（旧 hub 的转发不带该键）。owner 投影读不到而登记
 * 判据为真（两判据读同一行，生产只在登记行被删的竞态分叉）→ 核对不了请求方，fail-closed
 * 按不匹配处置。返回 false = 按 not_found 拒绝（与「未登记」同码同文，不泄露会话存在性）；
 * 判定不匹配时先经可选端口 onRequesterMismatch 留痕（判定单点：三个方法共用本函数）。
 */
function requesterMatchesOwner(
  payload: Record<string, unknown>,
  sessionId: string,
  ports: SessionServerPorts,
  method: string,
): boolean {
  const fromNodeId = typeof payload.fromNodeId === 'string' ? payload.fromNodeId : null;
  if (fromNodeId === null) return true;
  const owner = ports.remoteOwnerOf(sessionId);
  if (owner !== null && owner === fromNodeId) return true;
  ports.onRequesterMismatch?.({ method, sessionId, fromNodeId });
  return false;
}

/** session.open 形状校验的解析产物（非法时 parseSessionOpenShape 返回人话错误） */
interface SessionOpenShape {
  /** hub 权威置位的发起方节点 id（登记所有者用；形状校验已保证非空字符串） */
  fromNodeId: string;
  groupId: string;
  workspaceName: string;
  /** null = 缺省 / 显式 null（建会走占位标题 + title_auto=1）；字符串 = 原样透传 */
  title: string | null;
  target: SessionOpenTarget;
}

/**
 * session.open 请求形状校验（设计 2026-12-30 §5.3 第 1 条）：hub 侧 parseOpenPayload 之外
 * 子节点自己的自检——不信任 hub 与调用方，hub 校验过一遍这里再校验一遍。合法 → 解析产物；
 * 非法 → 人话错误（bad_request）。子节点侧与 hub 侧三处有意分歧：
 *   - fromNodeId 缺失或不是非空字符串 → bad_request（fail-closed）：hub 恒注入发起方节点 id，
 *     拿不到它就不能登记会话所有者（session.send 的授权与步 2 的会话键转发都读这张表），宁可拒建；
 *   - title 接受 null / 空串（null = 走占位标题）：hub 的 boundedStr 对 null 与空串都返回
 *     null、上游就拒——子节点这里更宽，无实害。
 *   - 终审修复 B7（第三处有意更宽）：agentSlug / members[].name 不查 64 码元上限、
 *     targetNodeId 不校验——hub 的 open 授权与转发按 boundedStr(64) / 精确节点匹配校验
 *     这三处，转发载荷过不了 hub 就到不了子节点；子节点再查一遍对 hub 转发载荷无实害，
 *     故有意不查（双查只多一条错误路径）。
 * 另一处有意对齐：title / workspaceName 的上限与 hub 的 boundedStr 同口径——码元（`length`，
 * 不是 UTF-8 字节）：hub 协议包是线上上限的权威，子节点不得比 hub 更严，否则 hub 放行、
 * 子节点拒建（150 个汉字的标题 / ≥ 86 个汉字的空间名会永远建不成）。
 */
function parseSessionOpenShape(p: Record<string, unknown>): SessionOpenShape | string {
  const fromNodeId = typeof p.fromNodeId === 'string' && p.fromNodeId !== '' ? p.fromNodeId : null;
  if (fromNodeId === null) return 'fromNodeId 缺失（发起方节点 id 必须由 hub 注入）';
  if (typeof p.groupId !== 'string' || p.groupId === '') return 'groupId 缺失';
  const workspaceName =
    typeof p.workspaceName === 'string' &&
    p.workspaceName !== '' &&
    p.workspaceName.length <= SESSION_OPEN_WORKSPACE_MAX
      ? p.workspaceName
      : null;
  if (workspaceName === null) return `workspaceName 缺失或超过 ${SESSION_OPEN_WORKSPACE_MAX} 字符`;
  let title: string | null = null;
  if (p.title !== undefined && p.title !== null) {
    if (typeof p.title !== 'string' || p.title.length > SESSION_OPEN_TITLE_MAX) {
      return `title 非法或超过 ${SESSION_OPEN_TITLE_MAX} 字符`;
    }
    title = p.title;
  }
  const target = p.target;
  if (typeof target !== 'object' || target === null || Array.isArray(target)) {
    return 'target 缺失或不是对象';
  }
  const t = target as Record<string, unknown>;
  const hasAgent = t.agentSlug !== undefined;
  const hasTeam = t.team !== undefined;
  if (hasAgent === hasTeam) return 'target 必须是 { agentSlug } 或 { team: { members } } 二选一';
  if (hasAgent) {
    if (typeof t.agentSlug !== 'string' || t.agentSlug === '') return 'target.agentSlug 缺失或非法';
    return { fromNodeId, groupId: p.groupId, workspaceName, title, target: { agentSlug: t.agentSlug } };
  }
  const team = t.team;
  if (typeof team !== 'object' || team === null || Array.isArray(team)) return 'target.team 必须是对象';
  const members = (team as Record<string, unknown>).members;
  if (!Array.isArray(members)) return 'target.team.members 必须是数组';
  if (members.length < 1 || members.length > SESSION_OPEN_MEMBERS_MAX) {
    return `target.team.members 必须是 1-${SESSION_OPEN_MEMBERS_MAX} 人`;
  }
  let leaders = 0;
  const parsedMembers: Array<{ name: string; isLeader: boolean }> = [];
  for (const m of members) {
    if (typeof m !== 'object' || m === null || Array.isArray(m)) {
      return 'target.team.members 每项必须是对象';
    }
    const item = m as Record<string, unknown>;
    if (typeof item.name !== 'string' || item.name === '') return 'target.team.members[].name 缺失或非法';
    if (typeof item.isLeader !== 'boolean') return 'target.team.members[].isLeader 必须为布尔';
    if (item.isLeader) leaders += 1;
    parsedMembers.push({ name: item.name, isLeader: item.isLeader });
  }
  if (leaders !== 1) return 'target.team.members 必须恰有一个队长（isLeader=true）';
  return { fromNodeId, groupId: p.groupId, workspaceName, title, target: { team: { members: parsedMembers } } };
}

/**
 * session.open 的目标解析（设计 §5.3 第 4 条）：形状已合法的 target → 本地 CollabTarget。
 * agentSlug → resolveAgentBySlug；团队名单 → 逐个 resolveAgentByName（队长按 isLeader 标记取
 * 实例 id——恰一个队长已在形状校验保证）。解析不到一律 not_found（名单排除口径：不可用的
 * 成员当作找不到，与委派进站解析同源端口），零建会话。
 */
function resolveSessionOpenTarget(
  target: SessionOpenTarget,
  workspaceId: string,
  ports: SessionServerPorts,
): { ok: true; target: CollabTarget } | { ok: false; code: 'not_found' | 'bad_request'; message: string } {
  if ('agentSlug' in target) {
    const instanceId = ports.resolveAgentBySlug(workspaceId, target.agentSlug);
    if (instanceId === null) {
      return { ok: false, code: 'not_found', message: `智能体「${target.agentSlug}」不可用` };
    }
    return { ok: true, target: { type: 'agent', instanceId } };
  }
  const instanceIds: string[] = [];
  let leaderInstanceId: string | null = null;
  for (const member of target.team.members) {
    const instanceId = ports.resolveAgentByName(workspaceId, member.name);
    if (instanceId === null) {
      return { ok: false, code: 'not_found', message: `智能体「${member.name}」不存在或不可用` };
    }
    instanceIds.push(instanceId);
    if (member.isLeader) leaderInstanceId = instanceId;
  }
  // 恰一个队长已在形状校验保证——此处非空仅为 TS 收窄（不可达分支按 bad_request 拒）
  if (leaderInstanceId === null) {
    return { ok: false, code: 'bad_request', message: 'target.team.members 必须恰有一个队长（isLeader=true）' };
  }
  return { ok: true, target: { type: 'members', instanceIds, leaderInstanceId } };
}

export function createSessionServer(ports: SessionServerPorts): {
  handleSessionRequest(req: RequestEnvelope): Promise<HubResponderResult>;
} {
  /**
   * 请求方核对（hub 1.15 任务 6，设计 2026-12-27 §6.2）：hub 转发 session.* 时在载荷里
   * 权威置位 fromNodeId（覆盖客户端携带值，§4.3）；子节点读到字符串就核对它等于登记表里
   * 该会话的 owner_node_id，不等按「未登记」同码同文应答（not_found，不泄露会话存在性），
   * 并经可选端口 onRequesterMismatch 留痕（判定单点 requesterMatchesOwner）。
   * 载荷不带（旧 hub）时维持只校验会话已登记——RequestEnvelope 本身仍不带请求方节点 id，
   * 信封层的请求方身份与组长 → 组员权限信任 hub 的授权。
   */
  async function handleSessionRequest(req: RequestEnvelope): Promise<HubResponderResult> {
    const p = (req.payload ?? {}) as Record<string, unknown>;
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
    switch (req.method) {
      case SESSION_RPC.send: {
        if (!ports.isRemoteOwnedSession(sessionId)) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        // 请求方不是登记的 owner → not_found（与「未登记」同码，不泄露；设计 2026-12-27 §6.2）
        if (!requesterMatchesOwner(p, sessionId, ports, req.method)) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        if (!ports.acceptTasks()) {
          return err('forbidden', SESSION_ERROR_TEXT.acceptOff);
        }
        const body = typeof p.body === 'string' ? p.body : '';
        // 正文校验单点（主节点 session:send 的远端分支发 RPC 之前调同一个函数）
        const bodyError = validateSessionSendBody(body);
        if (bodyError !== null) {
          return err('bad_request', bodyError);
        }
        const rawClientId = typeof p.clientMessageId === 'string' ? p.clientMessageId : '';
        const messageId = UUID_PATTERN.test(rawClientId) ? rawClientId : randomUUID();
        // mode 在发送之前算：发送之后车道状态就变了
        const mode: 'turn' | 'steer' = ports.isTurnInFlight(sessionId) ? 'steer' : 'turn';
        try {
          await ports.sendRemoteMessage({ sessionId, body, messageId });
        } catch (e) {
          return err('internal', e instanceof Error ? e.message : String(e));
        }
        return { ok: true, payload: { accepted: true, mode } };
      }
      case SESSION_RPC.stop: {
        if (!ports.isRemoteOwnedSession(sessionId)) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        // 请求方不是登记的 owner → not_found（同上）
        if (!requesterMatchesOwner(p, sessionId, ports, req.method)) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        ports.stopSession(sessionId);
        return { ok: true, payload: { ok: true } };
      }
      case SESSION_RPC.events: {
        if (!ports.isRemoteOwnedSession(sessionId)) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        // 请求方不是登记的 owner → not_found（同上）
        if (!requesterMatchesOwner(p, sessionId, ports, req.method)) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        if (!ports.allowGroupView()) {
          return err('forbidden', SESSION_ERROR_TEXT.viewOff);
        }
        const afterSeq = normalizeAfterSeq(p.afterSeq);
        const limit = normalizeLimit(p.limit);
        const page = ports.readEvents({ sessionId, afterSeq, limit });
        if (page === null) {
          return err('not_found', SESSION_ERROR_TEXT.notFound);
        }
        // rawPageMaxSeq 记原始行的最大序号（清洗掉的行也算）：整页都被清洗掉时游标照常前进；
        // rawSeqs 与清洗后保留的 events 等长——页预算丢了尾部事件时，游标靠它落到最后返回事件上
        //（hub/session-page-budget.ts 的 fitEventsPage）。
        const events: SessionEventWire[] = [];
        const rawSeqs: number[] = [];
        let rawPageMaxSeq = 0;
        for (const raw of page.events) {
          if (raw.seq > rawPageMaxSeq) rawPageMaxSeq = raw.seq;
          const cleaned = sanitizeEventForWire(raw);
          if (cleaned !== null) {
            events.push(cleaned);
            rawSeqs.push(raw.seq);
          }
        }
        const messages = projectMessageHeads(page.messages, (sender) => ports.agentLabel(sender));
        const agents: SessionRemoteAgent[] = ports.sessionAgents(sessionId).map((a) => ({
          slug: a.slug,
          name: a.name,
          isLeader: a.isLeader,
          modelName: a.modelName,
        }));
        const fitted = fitEventsPage({
          events,
          rawSeqs,
          messages,
          agents,
          hasMore: page.hasMore,
          rawPageMaxSeq,
        });
        const onEventCapped = ports.onEventCapped;
        if (onEventCapped !== undefined) {
          // 按引用对账：capEventForWire 对超限事件返回新对象、未超限返回入参本身；丢掉的只在尾部，
          // 返回页的第 i 条对应清洗后 events 的第 i 条
          for (let i = 0; i < fitted.events.length; i++) {
            const fittedEvent = fitted.events[i]!;
            if (fittedEvent === events[i]) continue;
            const { originalBytes } = fittedEvent.payload;
            if (typeof originalBytes !== 'number') continue; // 占位载荷必带字节数（类型收窄）
            onEventCapped({
              sessionId,
              seq: fittedEvent.seq,
              messageId: fittedEvent.messageId,
              eventType: fittedEvent.eventType,
              originalBytes,
            });
          }
        }
        // 时钟偏移校正（计划 docs/plans/2026-12-29-remote-session-clock-skew.md）：成功应答带
        // 装配完这一页后的子节点时钟，发起方按往返中点估出两机偏移。扩对象不改变 fitted.events
        // 的数组引用，上面的按引用对账（fitted.events[i] === events[i]）不受影响；fitEventsPage
        // 本身不改（session-page-budget.test.ts 有元素同一性测试）。
        return { ok: true, payload: { ...fitted, peerNow: Date.now() } };
      }
      case SESSION_RPC.open: {
        // 请求方核对跳过（设计 2026-12-30 §5.3 第 1 条）：此刻还没有登记行——会话正在被创建，
        // 发起方身份由 hub 的组长 → 组员授权兜底；建会成功后才把 fromNodeId 登记为所有者。
        const shape = parseSessionOpenShape(p);
        if (typeof shape === 'string') return err('bad_request', shape);
        if (!ports.acceptTasks()) {
          return err('forbidden', SESSION_ERROR_TEXT.openAcceptOff);
        }
        if (!ports.allowGroupView()) {
          return err('forbidden', SESSION_ERROR_TEXT.openViewOff);
        }
        const workspaceId = ports.workspaceIdByName(shape.workspaceName);
        if (workspaceId === null) {
          return err('not_found', `工作空间「${shape.workspaceName}」不存在`);
        }
        const resolved = resolveSessionOpenTarget(shape.target, workspaceId, ports);
        if (!resolved.ok) return err(resolved.code, resolved.message);
        let row: SessionRow;
        try {
          // 会话行走 createCollabSession（写路径红线）；异常映射 internal——错误原文给调用方
          //（与 sendRemoteMessage 的 catch 同风格）
          row = ports.createChatSession({ workspaceId, title: shape.title, target: resolved.target });
        } catch (e) {
          return err('internal', e instanceof Error ? e.message : String(e));
        }
        try {
          // 所有者登记（group_id 非空）。失败 → internal：会话已建但登记失败，子节点留下一个
          // 普通本机会话（无登记行 → 此后 session.send / events 对它按 not_found 拒）——hub 对
          // 失败应照样常结算并回给调用方、只是不落归属行（session_owners），主节点拿到失败
          // 应答可重试；重试会在对端再建一个会话——open 不做幂等是已知限制（设计 §9）。
          // 不做事务补偿（控制者裁定）：同进程两条同步 SQLite 写，失败窗口只在库级故障。
          ports.registerOwner({ sessionId: row.id, ownerNodeId: shape.fromNodeId, groupId: shape.groupId });
        } catch (e) {
          return err('internal', e instanceof Error ? e.message : String(e));
        }
        // 登记成功后的两步收尾（终审修复 B1 / B2）：广播会话列表 + 无团多成员 leader
        // 基础作用域重配。与兄弟路径同口径——M5.3 团队外派建会（delegation-ports 的
        // createDelegatedSession）与主节点 session:createRemote（remote-session-open）都
        // 广播；重配同形缺步会让 leader 拿不到派发面。两者都只在登记成功后走——
        // 上方 internal 出口零推送、零重配。
        // 复审后小项 ①：两步各自兜底——此刻会话与所有者登记已落库，任一步抛错若上抛
        // 会落到 client.ts 应答器包装的 catch 变成 internal 应答，主节点把「已成功」当
        // 失败重试（open 无幂等是已知限制，对端再建一个会话）。失败只留一条 warn、
        // 应答照常 ok；两步互不牵连（一步抛错另一步照走）。
        try {
          ports.notifySessionListChanged?.();
        } catch (err) {
          logger.warn('建会收尾广播失败（登记已生效，忽略）', {
            sessionId: row.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        try {
          ports.reconfigureBaseLeader?.(row.id);
        } catch (err) {
          logger.warn('建会收尾 leader 重配失败（登记已生效，忽略）', {
            sessionId: row.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return {
          ok: true,
          payload: { session: { sessionId: row.id, title: row.title, agents: ports.sessionAgents(row.id) } },
        };
      }
      default:
        return err('unknown_method', `节点不支持的会话方法: ${req.method}`);
    }
  }
  return { handleSessionRequest };
}

/**
 * 直落行挂钩：登记会话的 owner / system 行落库后追加一条 direct_body 事件
 * （载荷 { body }）。消息行是正本，事件只给它 rowid 位置。
 */
export function createDirectRowSink(deps: {
  isRemoteOwnedSession(sessionId: string): boolean;
  appendEvent(evt: { messageId: string; eventType: 'direct_body'; payload: { body: string } }): void;
}): (msg: MessageRow) => void {
  return (msg: MessageRow) => {
    if (msg.sender !== 'owner' && msg.sender !== 'system') return;
    if (!deps.isRemoteOwnedSession(msg.sessionId)) return;
    deps.appendEvent({
      messageId: msg.id,
      eventType: 'direct_body',
      payload: { body: msg.body },
    });
  };
}

/**
 * 启动回填：把既有委派记录（sessionId 非空）登记为远端归属会话；返回写入条数。
 * 只补缺不覆盖：已登记的会话（isRegistered 为真）直接跳过、不计入返回值——
 * 否则无 groupId 的账本记录会把 live 路径写对的 group_id 覆写成 NULL。
 */
export function backfillRemoteOwnersFromDelegations(
  records: ReadonlyArray<{ sessionId: string; byNode: string; groupId?: string }>,
  upsert: (input: { sessionId: string; ownerNodeId: string; groupId: string | null }) => void,
  isRegistered?: (sessionId: string) => boolean,
): number {
  let count = 0;
  for (const record of records) {
    if (!record.sessionId) continue;
    if (isRegistered?.(record.sessionId)) continue;
    upsert({
      sessionId: record.sessionId,
      ownerNodeId: record.byNode,
      groupId: record.groupId ?? null,
    });
    count += 1;
  }
  return count;
}
