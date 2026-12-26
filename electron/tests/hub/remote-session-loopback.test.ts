// electron/tests/hub/remote-session-loopback.test.ts
//
// 远端会话回环集成测试（步 1 任务 13a）：主节点引擎 → 子节点应答器 → 主节点复制器
// 在同一个测试进程里端到端对接——两侧组件此前都只有单测、从未对接过（hub 1.15 未
// 上线前的链路验证）。
//
// 库结构裁定（2026-12-27，控制者）：**子节点一侧真库、主节点一侧内存仓库**。
//   - 为什么不是「两侧都在同一个测试库」：messages.id 是全局 TEXT PRIMARY KEY
//     （migration 001），子节点的行占住 id 后复制器的 getMessage 恒命中、主节点的
//     副本一行都建不出来（实测探针：绑定行游标正确推进但 s-master 零行）；
//   - 为什么不是「进程内两个库连接相位切换」：仓库模块的模块级预编译语句缓存与
//     事件缓冲这类单例在第一次 getDb() 后就绑定连接，本仓测试套件从来一个文件
//     一个库，切换连接这条路径没人走过；
//   - 所以：子节点（sessionServerPorts + createSessionServer + wireDirectRowSink +
//     真的 sendUserMessage）照用生产实现、读写真库；主节点用真引擎（createRemoteSessionEngine）
//     + 真解析 + 真复制器（replicateEvents），只把「主节点写消息 / 事件」的端口换成
//     内存仓库（ReplicatorPorts 八成员逐一如实实现，重复 id 按主键约束抛错）；
//     绑定行 / 登记 / 会话行相关端口（getBinding / updateBinding / listBindings /
//     taskOfSession / hasStreamingRows / touchSession / applyTitle）照用生产实现（真库）。
//   - 开机清扫用例取消：主节点行不在库里，sweepStaleStreaming 测不到；
//     「跳过 source='hub'」已由 Task 2 的变异自证锁住。
//
// 假 hub 传输层：hubRequest 把 session.* 请求就地转给本进程应答器
// handleSessionRequest，并照 client.request 的语义兑现 / 拒绝（ok → 兑现 result.payload；
// 否则 → new RpcRemoteError(result.payload.code, result.payload.message)）。
// 绑定行 groupId 空串（节点直连路由）、hub 协议能力回 '1.15.0'、clientState / nodeOnline
// 回在线；sendUserMessage 的路由派发 mock 成 no-op spy（照 tests/im/session-service.test.ts
// 的 setSessionRouter 注入方式）。
//
// 子节点侧夹具：agent 轮的流式事件走 insertEvent 直插（回环测的是同步链，不是
// stream-relay 的缓冲语义）；直落行（owner / system）经生产挂钩 → 全局事件缓冲
// （断言前显式 flush）。模块级状态（直落行挂钩、全局 / 镜像事件缓冲、引擎计时器、
// 路由 spy）在 afterEach 全部复位，不外漏到别的测试文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { addSessionMember, getSession, insertSession, touchSessionLastMessage } from '../../src/main/storage/sessions/repo';
import {
  getRemoteBinding,
  insertRemoteBinding,
} from '../../src/main/storage/sessions/remote-bindings';
import { upsertRemoteOwner } from '../../src/main/storage/sessions/remote-owners';
import {
  getMessage,
  insertMessage,
  updateMessageStatus,
  type MessageRow,
} from '../../src/main/storage/messages/repo';
import {
  insertEvent,
  nextSeqForMessage,
  type MessageEventRow,
} from '../../src/main/storage/messages/events-repo';
import {
  loadRemoteSessionChildDeps,
  sessionServerPorts,
  wireDirectRowSink,
} from '../../src/main/hub/session-server-ports';
import { createSessionServer, type SessionServerPorts } from '../../src/main/hub/session-server';
import {
  createRemoteSessionEngine,
  REMOTE_PREPARE_TIMEOUT_MS,
  type RemoteSessionEngine,
} from '../../src/main/hub/remote-session-engine';
import {
  __resetMirrorBufferForTest,
  createRemoteSessionEnginePorts,
} from '../../src/main/hub/remote-session-engine-ports';
import { replicateEvents, type ReplicatorPorts } from '../../src/main/hub/remote-session-replicator';
import { RpcRemoteError } from '../../src/main/hub/client';
import { SESSION_EVENTS_PAGE_MAX, SESSION_RPC, type SessionEventsRes } from '../../src/main/hub/session-wire';
import { createHubDelegationSettingsStore } from '../../src/main/hub/delegation-settings';
import { createHubViewSettingsStore } from '../../src/main/hub/view-settings';
import {
  __flushEventBufferForTest,
  __resetEventBufferForTest,
} from '../../src/main/agent/stream-relay';
import {
  __resetPendingDispatchesForTest,
  setSessionRouter,
} from '../../src/main/im/session-service';

let tmpRoot = '';
let wsId = '';
let masterId = '';
let childId = '';
const CHILD_NODE_ID = 'n-child';
const CHILD_AGENT_USER_ID = '@architect:s';

const memStore = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) { memStore.set(k, v); },
  async getSecret(k) { return memStore.get(k) ?? null; },
  async deleteSecret(k) { memStore.delete(k); },
};

let disposeSink: (() => void) | null = null;
const activeEngines: RemoteSessionEngine[] = [];
/** 各用例关键步骤的实测耗时（afterAll 一行输出，供报告取数） */
const timings: Array<{ name: string; ms: number }> = [];

async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    return await fn();
  } finally {
    timings.push({ name, ms: Date.now() - t0 });
  }
}

afterAll(() => {
  if (timings.length > 0) {
    console.info(`[loopback-timing] ${timings.map((t) => `${t.name}=${t.ms}ms`).join(', ')}`);
  }
});

beforeAll(async () => {
  // 生产端口的重依赖（agent/* 与 im/session-service）启动期动态预加载——
  // 未加载时子节点端口抛「远端会话子节点依赖未加载」，回环必须走已加载态
  await loadRemoteSessionChildDeps();
});

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-remote-loopback-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji, default_agent_instance_id)
     VALUES ('ws-1', 'WS', '', ?, 0, '@owner:s', '📁', NULL)`,
  ).run(path.join(tmpRoot, 'ws-1'));
  wsId = 'ws-1';
  // 主节点：只有会话行（绑定行的外键需要它），消息 / 事件全在内存仓库
  masterId = insertSession({ workspaceId: wsId, title: '远端会话' }).id;
  childId = insertSession({ workspaceId: wsId, title: '子节点会话' }).id;
  // 子节点成员（队长）——成员快照与 sendUserMessage 的路由目标都要它
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, system_prompt, model_provider_id, model_name, icon_emoji)
     VALUES ('def-child', '架构师', 'architect', '1', 'p', 'p1', 'glm-4.7', '🤖')`,
  ).run();
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES ('inst-child', 'ws-1', 'def-child', '${CHILD_AGENT_USER_ID}', 1)`,
  ).run();
  addSessionMember(childId, 'inst-child', true);
  // 子节点登记为远端归属会话（ownerNodeId = 主节点 id；groupId 空 = 节点直连）
  upsertRemoteOwner({ sessionId: childId, ownerNodeId: CHILD_NODE_ID, groupId: null });
  // 主节点绑定行：已定位（回环不做定位）、groupId 空串（节点直连路由）
  insertRemoteBinding({
    sessionId: masterId,
    origin: 'delegation',
    nodeId: CHILD_NODE_ID,
    groupId: '',
    workspaceName: 'WS',
    remoteSessionId: childId,
  });
  // 子节点两道开关显式置真（缺省即真，防缺省漂移）
  createHubDelegationSettingsStore(getDb()).write({ acceptTasks: true, maxConcurrent: 2, hitlTimeoutMinutes: 15 });
  createHubViewSettingsStore(getDb()).write({ allowGroupView: true });
  // 直落行事件化挂钩（生产启动路径 bootRemoteSessionChildSide 里 wireDirectRowSink 的等价）
  disposeSink = wireDirectRowSink();
  // 路由派发 mock 成 no-op spy（sendUserMessage 会走到这里；照 session-service.test 的注入方式）
  const routeUserChat = vi.fn().mockResolvedValue(undefined);
  setSessionRouter({ routeUserChat } as unknown as Parameters<typeof setSessionRouter>[0]);
});

afterEach(() => {
  for (const engine of activeEngines) engine.destroy();
  activeEngines.length = 0;
  disposeSink?.();
  disposeSink = null;
  setSessionRouter(null);
  __resetPendingDispatchesForTest();
  __resetEventBufferForTest();
  __resetMirrorBufferForTest();
  vi.restoreAllMocks();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  memStore.clear();
});

// ─── 子节点夹具（真库） ──────────────────────────────────────────────────────

/** 子节点 owner 直落行（source 'hub' = 经 session.send 发来的形态；sink 追加 direct_body 事件） */
function seedChildOwnerRow(body: string, createdAt: number): MessageRow {
  return insertMessage({
    sessionId: childId,
    sender: 'owner',
    eventType: 'm.room.message',
    body,
    status: 'done',
    source: 'hub',
    workspaceId: wsId,
    createdAt,
  });
}

/** 子节点 system 直落行（里程碑） */
function seedChildSystemRow(body: string, createdAt: number): MessageRow {
  return insertMessage({
    sessionId: childId,
    sender: 'system',
    eventType: 'm.room.message',
    body,
    status: 'done',
    source: 'local',
    workspaceId: wsId,
    createdAt,
  });
}

/**
 * 子节点 agent 一轮回复（行 + 流式事件 + 终态回写）。streaming=true 时停在流式中。
 * 第二个工具调用故意带派发嵌套标记（isDispatch / sub* / subStatus）——
 * 断言子节点出口清洗把它们剥掉。
 */
function seedChildAgentTurn(input: {
  body: string;
  createdAt: number;
  streaming?: boolean;
  streamSessionId?: string;
}): MessageRow {
  const msg = insertMessage({
    sessionId: childId,
    sender: CHILD_AGENT_USER_ID,
    eventType: 'text',
    body: '',
    status: 'streaming',
    streamSessionId: input.streamSessionId ?? `ss-${randomUUID()}`,
    workspaceId: wsId,
    createdAt: input.createdAt,
  });
  const callId = `call-${msg.id.slice(0, 8)}`;
  const dispatchCallId = `${callId}-2`;
  const events: Array<[MessageEventRow['eventType'], Record<string, unknown>]> = [
    ['thinking_delta', { delta: '内部推理草稿，不应出节点' }],
    ['text_delta', { delta: input.body.slice(0, 3) }],
    ['text_delta', { delta: input.body.slice(3) }],
    ['tool_call_start', { callId, toolName: 'read_file', args: { path: 'docs/x.md' } }],
    ['tool_call_result', { callId, result: '文件内容', success: true }],
    [
      'tool_call_start',
      {
        callId: dispatchCallId,
        toolName: 'dispatch',
        isDispatch: true,
        subStreamSessionId: 'ss-sub-child',
        subAgentName: '子甲',
        subAgentAvatar: '🤖',
      },
    ],
    ['tool_call_result', { callId: dispatchCallId, result: '子结果', success: true, subStatus: 'completed' }],
  ];
  for (const [eventType, payload] of events) {
    insertEvent({ messageId: msg.id, seq: nextSeqForMessage(msg.id), eventType, payload });
  }
  if (input.streaming !== true) {
    insertEvent({ messageId: msg.id, seq: nextSeqForMessage(msg.id), eventType: 'final', payload: { status: 'done' } });
    updateMessageStatus(msg.id, 'done', input.body);
  }
  return msg;
}

/** 直落行挂钩走全局事件缓冲——断言子节点侧事件前显式落盘 */
function flushChildBuffer(): void {
  __flushEventBufferForTest();
}

// ─── 主节点内存仓库（ReplicatorPorts 八成员逐一如实实现） ────────────────────

interface MemEvent {
  seq: number;
  eventType: MessageEventRow['eventType'];
  payload: Record<string, unknown>;
  createdAt: number;
}

/**
 * 主节点内存仓库：messages / message_events 的内存对等物。忠实点：
 *   - insertMessage 的行字段与生产 rowToCamel 的产出同形（缺省值同 repo.ts），
 *     **重复 id 抛错**（对齐 messages.id 的 PRIMARY KEY 约束——「只落一次」类断言
 *     靠它获得鉴别力，静默覆盖会把双写 bug 藏起来）；
 *   - appendEvent 按消息存事件、seq 逐条递增（对齐落盘路径的 nextSeqForMessage）；
 *   - lastRemoteSeqOf = 该消息事件里 payload.remoteSeq 的最大值（没有 → null），
 *     与 events-repo 的 SQL 口径一致。
 */
function makeMemoryRepo(): ReplicatorPorts & {
  rows(): MessageRow[];
  rowsOfSession(sessionId: string): MessageRow[];
  eventsOf(messageId: string): MemEvent[];
  totalEventCount(): number;
  eventCountOfSession(sessionId: string): number;
} {
  const messages = new Map<string, MessageRow>();
  const events = new Map<string, MemEvent[]>();
  const seqCounters = new Map<string, number>();
  let nextRowId = 1;

  const repo: ReplicatorPorts & {
    rows(): MessageRow[];
    rowsOfSession(sessionId: string): MessageRow[];
    eventsOf(messageId: string): MemEvent[];
    totalEventCount(): number;
    eventCountOfSession(sessionId: string): number;
  } = {
    getMessage: (id) => messages.get(id) ?? null,
    insertMessage: (input) => {
      if (input.id !== undefined && messages.has(input.id)) {
        throw new Error(`内存仓库主键冲突: ${input.id}（messages.id PRIMARY KEY 的内存对等约束）`);
      }
      const now = Date.now();
      const createdAt = input.createdAt ?? now;
      const row: MessageRow = {
        id: input.id ?? randomUUID(),
        sessionId: input.sessionId,
        sender: input.sender,
        eventType: input.eventType,
        body: input.body,
        streamSessionId: input.streamSessionId ?? null,
        parentStreamSessionId: input.parentStreamSessionId ?? null,
        segmentOf: input.segmentOf ?? null,
        segmentIndex: input.segmentIndex ?? null,
        status: input.status ?? 'done',
        source: input.source ?? 'local',
        workspaceId: input.workspaceId ?? null,
        taskId: input.taskId ?? null,
        contextJson: input.contextJson ?? null,
        createdAt,
        updatedAt: createdAt,
        rowId: input.rowId ?? nextRowId++,
      };
      messages.set(row.id, row);
      return row;
    },
    updateMessageStatus: (id, status, body) => {
      const row = messages.get(id);
      if (row === undefined) return;
      row.status = status;
      if (body !== undefined) row.body = body;
      row.updatedAt = Date.now();
    },
    appendEvent: (evt) => {
      const seq = (seqCounters.get(evt.messageId) ?? 0) + 1;
      seqCounters.set(evt.messageId, seq);
      const list = events.get(evt.messageId) ?? [];
      list.push({ seq, eventType: evt.eventType, payload: evt.payload, createdAt: Date.now() });
      events.set(evt.messageId, list);
    },
    lastRemoteSeqOf: (messageId) => {
      const list = events.get(messageId) ?? [];
      let max: number | null = null;
      for (const e of list) {
        const remote = e.payload.remoteSeq;
        if (typeof remote === 'number' && (max === null || remote > max)) max = remote;
      }
      return max;
    },
    maxMessageCreatedAt: (sessionId) => {
      let max: number | null = null;
      for (const row of messages.values()) {
        if (row.sessionId !== sessionId) continue;
        if (max === null || row.createdAt > max) max = row.createdAt;
      }
      return max;
    },
    hasSystemRowEndingWith: (sessionId, suffix) => {
      for (const row of messages.values()) {
        if (row.sessionId === sessionId && row.sender === 'system' && row.body.endsWith(suffix)) return true;
      }
      return false;
    },
    workspaceIdOfSession: (sessionId) => getSession(sessionId)?.workspaceId ?? null,
    rows: () => [...messages.values()],
    rowsOfSession: (sessionId) => [...messages.values()].filter((r) => r.sessionId === sessionId),
    eventsOf: (messageId) => events.get(messageId) ?? [],
    totalEventCount: () => {
      let n = 0;
      for (const list of events.values()) n += list.length;
      return n;
    },
    eventCountOfSession: (sessionId) => {
      const ids = new Set([...messages.values()].filter((r) => r.sessionId === sessionId).map((r) => r.id));
      let n = 0;
      for (const [messageId, list] of events.entries()) {
        if (ids.has(messageId)) n += list.length;
      }
      return n;
    },
  };
  return repo;
}

// ─── 回环装配 ────────────────────────────────────────────────────────────────

interface EventsCall {
  sessionId: string;
  afterSeq: number;
  limit: number;
}

interface Loopback {
  engine: RemoteSessionEngine;
  mem: ReturnType<typeof makeMemoryRepo>;
  childPorts: SessionServerPorts;
  eventsCalls: EventsCall[];
  /** afterRound / send 收尾推送过的行（内存行——renderer 推送在测试里没有窗口，这里记录） */
  pushedRows: MessageRow[];
}

/**
 * 装一回环：子节点 = 生产应答器（sessionServerPorts 真库）+ 生产 createSessionServer；
 * 主节点 = 生产引擎端口打底，replicate / getMessage / insertOwnMessage / pushMessageRow /
 * afterRound 换成内存仓库版，其余端口（绑定行 / 会话行 / touchSession / applyTitle /
 * hasStreamingRows / taskOfSession 等）照用生产实现（真库）。
 */
function makeLoopback(): Loopback {
  const mem = makeMemoryRepo();
  const childPorts = sessionServerPorts();
  const responder = createSessionServer(childPorts);
  const eventsCalls: EventsCall[] = [];
  const pushedRows: MessageRow[] = [];
  const hub = {
    clientState: () => 'online',
    nodeOnline: () => true,
    hubProtoVer: () => '1.15.0',
    hubRequest: async (method: string, payload: unknown): Promise<unknown> => {
      const p = (payload ?? {}) as Record<string, unknown>;
      if (method === SESSION_RPC.events) {
        eventsCalls.push({
          sessionId: typeof p.sessionId === 'string' ? p.sessionId : '',
          afterSeq: typeof p.afterSeq === 'number' ? p.afterSeq : 0,
          limit: typeof p.limit === 'number' ? p.limit : 0,
        });
      }
      const result = await responder.handleSessionRequest({
        v: 1,
        kind: 'req',
        id: randomUUID(),
        method,
        payload,
      });
      if (result.ok) return result.payload;
      throw new RpcRemoteError(result.payload.code, result.payload.message);
    },
  };
  const ports = {
    ...createRemoteSessionEnginePorts(hub),
    // 主节点写面换内存仓库：真复制器 + 内存端口（ReplicatorPorts 八成员）
    replicate: (binding: Parameters<typeof replicateEvents>[0], page: SessionEventsRes, opts: { firstSync: boolean }) =>
      replicateEvents(binding, page, opts, {
        getMessage: mem.getMessage,
        insertMessage: mem.insertMessage,
        updateMessageStatus: mem.updateMessageStatus,
        appendEvent: mem.appendEvent,
        lastRemoteSeqOf: mem.lastRemoteSeqOf,
        maxMessageCreatedAt: mem.maxMessageCreatedAt,
        hasSystemRowEndingWith: mem.hasSystemRowEndingWith,
        workspaceIdOfSession: mem.workspaceIdOfSession,
      }),
    getMessage: (id: string) => mem.getMessage(id),
    insertOwnMessage: (input: { sessionId: string; id: string; body: string }) => {
      // 与生产 insertOwnMessage 同语义（会话行在真库校验、owner 行 source='local'），
      // 只是落点换成内存仓库——id = clientMessageId 与子节点同库必撞主键
      const session = getSession(input.sessionId);
      if (session === null) throw new Error(`会话不存在: ${input.sessionId}`);
      return mem.insertMessage({
        id: input.id,
        sessionId: input.sessionId,
        sender: 'owner',
        eventType: 'm.room.message',
        body: input.body,
        status: 'done',
        source: 'local',
        workspaceId: session.workspaceId,
      });
    },
    pushMessageRow: (msg: MessageRow) => {
      pushedRows.push(msg);
    },
    afterRound: (sessionId: string, touchedMessageIds: readonly string[]) => {
      // 与生产 afterRound 同语义（去重逐行推送 + 非空刷会话活跃时间），行读内存仓库
      const seen = new Set<string>();
      for (const id of touchedMessageIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const msg = mem.getMessage(id);
        if (msg !== null) pushedRows.push(msg);
      }
      if (seen.size > 0) touchSessionLastMessage(sessionId);
    },
  };
  const engine = createRemoteSessionEngine(ports);
  activeEngines.push(engine);
  return { engine, mem, childPorts, eventsCalls, pushedRows };
}

// ─── 查询辅助（子节点真库） ──────────────────────────────────────────────────

/** 子节点会话的事件行数 / 最大 rowid / direct_body 条数（SQL 直查；「事件序号」= message_events.rowid） */
function childEventStats(): { count: number; maxRowid: number; directBodyCount: number } {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(MAX(e.rowid), 0) AS mx,
              SUM(CASE WHEN e.event_type = 'direct_body' THEN 1 ELSE 0 END) AS direct
         FROM message_events e JOIN messages m ON m.id = e.message_id
        WHERE m.session_id = ?`,
    )
    .get(childId) as { n: number; mx: number; direct: number | null };
  return { count: row.n, maxRowid: row.mx, directBodyCount: row.direct ?? 0 };
}

function countChildRows(): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(childId) as { n: number };
  return row.n;
}

// ─── 用例 ────────────────────────────────────────────────────────────────────

describe('远端会话回环（主节点引擎 → 子节点应答器 → 主节点复制器）', () => {
  it('prepare 首次同步：内存仓库按序落三类行、镜像事件带 mirror、思考正文不出子节点、绑定行对齐子节点', async () => {
    // 子节点三条消息：owner 直落行（source 'hub'——主节点没有这条 id 的存量形态，
    // 复制器照头建 owner 行）、agent 一轮完整回复、system 直落行
    const owner = seedChildOwnerRow('你好', 1000);
    const agent = seedChildAgentTurn({ body: '第一段第二段', createdAt: 2000 });
    const system = seedChildSystemRow('里程碑正文', 3000);
    flushChildBuffer();

    const { engine, mem, childPorts } = makeLoopback();
    await timed('prepare-首次同步', () => engine.prepare(masterId));

    // 三类行按序（对端真实时间——首次同步例外不钳制）、发送者映射与正文/状态正确
    const rows = mem.rowsOfSession(masterId).sort((a, b) => a.rowId - b.rowId);
    expect(rows.map((r) => [r.sender, r.body, r.status, r.createdAt])).toEqual([
      ['owner', '你好', 'done', 1000],
      ['remote-agent:architect', '第一段第二段', 'done', 2000],
      ['system', '里程碑正文', 'done', 3000],
    ]);
    // 镜像行标记：source='hub'、流 id 前缀、不嵌套
    const agentRow = mem.getMessage(agent.id)!;
    expect(agentRow.source).toBe('hub');
    expect(agentRow.streamSessionId).toBe(`s-remote-${agent.id}`);
    expect(agentRow.parentStreamSessionId).toBeNull();
    // 直落行只由消息头建行——主节点不落 direct_body 事件（owner / system 行零事件）
    expect(mem.eventsOf(owner.id).length).toBe(0);
    expect(mem.eventsOf(system.id).length).toBe(0);
    // agent 行镜像事件：四类各至少一条且全带 mirror；思考载荷恰为 { mirror, remoteSeq }——
    // 没有思考正文；派发嵌套标记被剥掉
    const evts = mem.eventsOf(agent.id);
    const byType = (t: MessageEventRow['eventType']) => evts.filter((e) => e.eventType === t);
    for (const t of ['text_delta', 'tool_call_start', 'tool_call_result', 'final'] as const) {
      expect(byType(t).length).toBeGreaterThan(0);
    }
    expect(evts.every((e) => e.payload.mirror === true)).toBe(true);
    const thinking = byType('thinking_delta');
    expect(thinking.length).toBe(1);
    expect(thinking[0]!.payload).toEqual({ mirror: true, remoteSeq: expect.any(Number) });
    const dispatchCallId = `call-${agent.id.slice(0, 8)}-2`;
    const dispatchStart = evts.find((e) => e.payload.callId === dispatchCallId);
    expect(dispatchStart).toBeDefined();
    expect(dispatchStart!.payload.isDispatch).toBeUndefined();
    expect(dispatchStart!.payload.subStreamSessionId).toBeUndefined();
    expect(dispatchStart!.payload.subAgentName).toBeUndefined();
    const dispatchResult = evts.find((e) => e.payload.callId === dispatchCallId && e.eventType === 'tool_call_result');
    expect(dispatchResult).toBeDefined();
    expect(dispatchResult!.payload.subStatus).toBeUndefined();
    // 绑定行：lastRemoteSeq = 子节点该会话事件的最大 rowid（不是表内单消息 seq 列）、
    // 首轮追平、成员快照 = 子节点 sessionAgents 的返回
    const binding = getRemoteBinding(masterId)!;
    expect(binding.lastRemoteSeq).toBe(childEventStats().maxRowid);
    expect(binding.historyExhausted).toBe(true);
    expect(JSON.parse(binding.agentsJson ?? 'null')).toEqual(childPorts.sessionAgents(childId));
  });

  it('send：子节点落 source=hub 的 owner 行（id = 内存仓库那条 owner 行）；同步后内存仓库该 id 只有一行、正文是发出的原文', async () => {
    const { engine, mem } = makeLoopback();
    const res = await timed('send-发言', () => engine.send(masterId, '接着说'));
    expect(res).toEqual({ mode: 'turn' });

    // 主节点内存仓库落了自己的 owner 行（id = clientMessageId，insertOwnMessage 语义）
    const memOwner = mem.rows().find((r) => r.sender === 'owner' && r.body === '接着说');
    expect(memOwner).toBeDefined();
    expect(memOwner!.source).toBe('local');
    // 子节点库里多了同一 id 的行：sender 'owner'、source 'hub'、正文 = 主节点发出的原文
    const childRow = getMessage(memOwner!.id);
    expect(childRow).not.toBeNull();
    expect(childRow).toMatchObject({ sessionId: childId, sender: 'owner', source: 'hub', body: '接着说' });

    // 子节点的 direct_body 事件经生产事件缓冲落库，再同步：回流头按 id 幂等——
    // 内存仓库该 id 只有原本那一条（复制器「主节点自己写的 owner 行不被头改写」分支）、
    // 正文仍是发出的原文、零镜像事件（direct_body 不落）
    flushChildBuffer();
    await timed('syncForward-send回流', () => engine.syncForward(masterId));
    const sameId = mem.rows().filter((r) => r.id === memOwner!.id);
    expect(sameId.length).toBe(1);
    expect(sameId[0]!.body).toBe('接着说');
    expect(sameId[0]!.source).toBe('local');
    expect(mem.eventsOf(memOwner!.id).length).toBe(0);
  });

  it('子节点新一轮回复后 syncForward：内存仓库新行出现、旧行事件数不变', async () => {
    const agent1 = seedChildAgentTurn({ body: '第一轮回复', createdAt: 2000 });
    flushChildBuffer();
    const { engine, mem } = makeLoopback();
    await engine.prepare(masterId);

    const countsBefore = new Map(mem.rowsOfSession(masterId).map((r) => [r.id, mem.eventsOf(r.id).length]));
    // 子节点再跑一轮新回复（时间晚于已有行——非首次同步不触发钳制）
    const agent2 = seedChildAgentTurn({ body: '第二轮回复', createdAt: 9000, streamSessionId: 'ss-round-2' });
    await timed('syncForward-第二轮', () => engine.syncForward(masterId));

    const rows = mem.rowsOfSession(masterId).sort((a, b) => a.rowId - b.rowId);
    const newRow = rows.find((r) => r.id === agent2.id);
    expect(newRow).toBeDefined();
    expect(newRow!.sender).toBe('remote-agent:architect');
    expect(newRow!.body).toBe('第二轮回复');
    // 旧行事件数一条不少（游标幂等、不重放）
    for (const [id, count] of countsBefore) {
      expect(mem.eventsOf(id).length).toBe(count);
    }
    // 新行事件带 mirror、绑定行游标推进到子节点新的最大 rowid
    const newEvents = mem.eventsOf(agent2.id);
    expect(newEvents.length).toBeGreaterThan(0);
    expect(newEvents.every((e) => e.payload.mirror === true)).toBe(true);
    expect(getRemoteBinding(masterId)!.lastRemoteSeq).toBe(childEventStats().maxRowid);
    expect(getMessage(agent1.id)).not.toBeNull(); // 子节点正本未被动过（对照）
  });

  it('对端会话被删后 syncForward：绑定行 gone = true', async () => {
    seedChildAgentTurn({ body: '将被删的回复', createdAt: 2000 });
    flushChildBuffer();
    const { engine, mem } = makeLoopback();
    await engine.prepare(masterId);
    expect(getRemoteBinding(masterId)!.gone).toBe(false);
    expect(mem.rowsOfSession(masterId).length).toBeGreaterThan(0);

    // 子节点会话行删除（messages / message_events / 登记行随外键级联）——
    // 应答器按「会话不存在」回 not_found，引擎落 gone
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(childId);
    await timed('syncForward-gone', () => engine.syncForward(masterId));
    expect(getRemoteBinding(masterId)!.gone).toBe(true);
    // 内存副本照常可读（副本只增不删）
    expect(mem.rowsOfSession(masterId).length).toBeGreaterThan(0);
  });

  it('长会话（子节点事件数超过 2500）：prepare 首轮按页推进（每次推进量 = 上一页事件数），行数 / 事件数对齐，3 秒内返回', async () => {
    // 本用例的库在 beforeEach 全新——子节点事件即首批事件行，rowid 从 1 连续递增，
    // 「afterSeq 每次推进量 = 上一页事件数」据此成立
    seedChildOwnerRow('会话开头', 1000);
    const AGENT_MESSAGES = 5;
    const EVENTS_PER_AGENT = 520; // 文本增量 520 + final 1 → 每轮 521 条
    for (let i = 0; i < AGENT_MESSAGES; i++) {
      const msg = insertMessage({
        sessionId: childId,
        sender: CHILD_AGENT_USER_ID,
        eventType: 'text',
        body: '',
        status: 'streaming',
        streamSessionId: `ss-long-${i}`,
        workspaceId: wsId,
        createdAt: 2000 + i,
      });
      for (let j = 0; j < EVENTS_PER_AGENT; j++) {
        insertEvent({
          messageId: msg.id,
          seq: nextSeqForMessage(msg.id),
          eventType: 'text_delta',
          payload: { delta: `字${j}` },
        });
      }
      insertEvent({ messageId: msg.id, seq: nextSeqForMessage(msg.id), eventType: 'final', payload: { status: 'done' } });
      updateMessageStatus(msg.id, 'done', `第${i}轮正文`);
    }
    flushChildBuffer();
    const child = childEventStats();
    const childMessages = countChildRows();
    expect(child.count).toBeGreaterThan(2500);
    expect(childMessages).toBe(1 + AGENT_MESSAGES);

    const { engine, mem, eventsCalls } = makeLoopback();
    await timed('prepare-长会话', () => engine.prepare(masterId));

    // 按页推进：6 页（5 × 500 + 尾页）、afterSeq 逐页递增且每次推进量 = 上一页事件数（500）
    expect(eventsCalls.length).toBe(6);
    expect(eventsCalls[0]!.afterSeq).toBe(0);
    expect(eventsCalls[0]!.limit).toBe(SESSION_EVENTS_PAGE_MAX);
    for (let i = 1; i < eventsCalls.length; i++) {
      expect(eventsCalls[i]!.afterSeq - eventsCalls[i - 1]!.afterSeq).toBe(SESSION_EVENTS_PAGE_MAX);
      expect(eventsCalls[i]!.sessionId).toBe(childId);
    }
    // 内存仓库行数 = 子节点消息数；事件数 = 子节点事件数 − direct_body 条数（主节点不落 direct_body）
    expect(mem.rowsOfSession(masterId).length).toBe(childMessages);
    expect(mem.eventCountOfSession(masterId)).toBe(child.count - child.directBodyCount);
    // 首轮追平 + 游标 = 子节点最大 rowid
    const binding = getRemoteBinding(masterId)!;
    expect(binding.historyExhausted).toBe(true);
    expect(binding.lastRemoteSeq).toBe(child.maxRowid);
    // prepare 在上限内返回（真计时——实测耗时打在 afterAll 的 [loopback-timing] 行）
    const prepareMs = timings.find((t) => t.name === 'prepare-长会话')?.ms ?? Number.MAX_SAFE_INTEGER;
    expect(prepareMs).toBeLessThan(REMOTE_PREPARE_TIMEOUT_MS);
  });
});
