// electron/tests/hub/remote-session-loopback.test.ts
//
// 远端会话回环集成测试（步 1 任务 13a）：主节点引擎 → 子节点应答器 → 主节点复制器
// 在同一个测试进程里端到端对接——两侧组件此前都只有单测、从未对接过（hub 1.15 未
// 上线前的链路验证）。
//
// 库结构裁定（控制者 2026-12-27，修复波修订措辞）：**子节点一侧真库、主节点一侧
// 内存仓库**。这不是「甲案」（进程内两个库连接相位切换）——那是控制者否掉的选项，
// 真实原因是：`messages.id` 是全局 `TEXT PRIMARY KEY`（migration 001），而副本行 id
// 按设计就等于子节点消息 id、主节点自己发的 owner 行 id 又等于 clientMessageId——
// 同库必撞主键（实测探针：绑定行游标正确推进但 s-master 零行、镜像事件混进子节点
// 自己的行）。内存仓库而不是「子节点也造假」是保住回环的独有价值：主节点行与事件
// 的端到端断言。
//
// 两侧组件：
//   - 子节点 = 生产 sessionServerPorts()（readEvents / 成员解析 / sendRemoteMessage 走
//     真库与真的 sendUserMessage）+ 生产 createSessionServer + wireDirectRowSink()
//     （登记会话的 owner / system 直落行事件化）；sendUserMessage 的路由派发 mock 成
//     no-op spy（照 tests/im/session-service.test.ts 的 setSessionRouter 注入方式）。
//   - 主节点 = 生产引擎（createRemoteSessionEngine）+ 生产解析 + 生产复制器
//     （replicateEvents），端口按两类分：
//       · 内存仓库版：replicate / getMessage / insertOwnMessage / pushMessageRow /
//         afterRound（整体覆盖——生产实现直引模块级 getMessage，不消费 ports 上的
//         覆盖）/ hasStreamingRows（生产查 messages 表，主节点行在内存——引擎 isHot
//         的 streaming 探测必须走内存，「子节点回合在途 → 主节点热轮询」才可达）；
//       · 生产实现（真库）：getBinding / updateBinding / listBindings / taskOfSession /
//         touchSession / applyTitle / setTimer / hubProtoVer / peerProtoVer /
//         nodeOnline / clientState / listPeerSessions（now 在 makeLoopback 里换成用例可控
//         的时钟，不走生产实现）。
//   - 假 hub 传输层：hubRequest 把 session.* 请求就地转给本进程应答器
//     handleSessionRequest，并照 client.request 的语义兑现 / 拒绝（ok → 兑现
//     result.payload；否则 → new RpcRemoteError(result.payload.code, result.payload.message)）；
//     转发时照 hub 1.15（设计 2026-12-27 §4.3）把请求方节点 id 权威置位进载荷
//     （payload.fromNodeId = 主节点 = 登记表里的 owner）。
//     绑定行 groupId 空串（节点直连路由）、hub 协议能力回 '1.15.0'、clientState /
//     nodeOnline 回在线。
//
// 其它口径：
//   - prepare 的 3 秒上限不在回环里断言（毫秒级操作对 3000ms 阈值的冒烟只会在慢机器
//     上朝错的方向红）——超时分支由引擎单测锁住（remote-session-engine.test.ts）；
//     各用例实测耗时记录在任务报告里，测试输出保持干净（无常驻打印）。
//   - 开机清扫用例取消：主节点行不在库里，sweepStaleStreaming 测不到；
//     「跳过 source='hub'」已由既有变异自证锁把守。
//   - 引擎吞掉的失败在回环里必须可见：afterEach 断言 logger.warn 零调用
//     （beforeEach 清零；「对端会话被删后」与「假 hub 填错 fromNodeId」两例的 not_found
//     标记 warn——后者另有子节点侧的请求方不匹配留痕——是各自用例断言过的预期行为，
//     用例内先断言再清零）。
//   - 子节点 agent 轮的流式事件走 insertEvent 直插（回环测的是同步链，不是
//     stream-relay 的缓冲语义）；直落行（owner / system）经生产挂钩 → 全局事件缓冲
//     （断言前显式 flush）。模块级状态（直落行挂钩、全局 / 镜像事件缓冲、引擎计时器、
//     路由 spy）在 afterEach 全部复位，不外漏到别的测试文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from '../../src/main/logger';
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
  REMOTE_SENT_HOT_MS,
  type RemoteSessionEngine,
} from '../../src/main/hub/remote-session-engine';
import {
  __resetMirrorBufferForTest,
  createRemoteSessionEnginePorts,
} from '../../src/main/hub/remote-session-engine-ports';
import { replicateEvents, type ReplicateOptions, type ReplicatorPorts } from '../../src/main/hub/remote-session-replicator';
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
/** 主节点（请求方）节点 id——委派发起方，登记表里该会话的 owner */
const MASTER_NODE_ID = 'n-master';
const CHILD_AGENT_USER_ID = '@architect:s';

const memStore = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) { memStore.set(k, v); },
  async getSecret(k) { return memStore.get(k) ?? null; },
  async deleteSecret(k) { memStore.delete(k); },
};

let disposeSink: (() => void) | null = null;
const activeEngines: RemoteSessionEngine[] = [];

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
  // 子节点登记为远端归属会话（ownerNodeId = 派单节点 = 主节点 id——请求方核对的对照值；
  // groupId 空 = 节点直连）
  upsertRemoteOwner({ sessionId: childId, ownerNodeId: MASTER_NODE_ID, groupId: null });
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
  // 回环时钟钉死（只 mock Date，不开假定时器）：子节点的 peerNow 与主节点 t0/t1 都
  // 确定到毫秒，首同步的精确时间断言不再随往返跨毫秒偶红；afterEach 还原
  vi.setSystemTime(LOOPBACK_T);
  // afterEach 的「零 warn」不变量：mock 是模块级 vi.fn，调用记录跨用例累积——每用例清零
  vi.mocked(logger.warn).mockClear();
});

afterEach(() => {
  // 清理放在 finally：零 warn 断言一抛也要把句柄、tmp 目录与模块级状态收干净——
  // 否则同文件其后的用例在 beforeEach 里级联红（AP_USER_DATA_DIR 已指向不存在的目录）
  try {
    // 引擎吞掉的失败（replicate 抛错 / 拉取失败等走 logFailureOnce → warn）在这里现形：
    // 零 warn 是本文件所有用例的公共不变量（「对端会话被删后」「假 hub 填错 fromNodeId」
    // 两例的预期 not_found 标记 warn〔后者另含子节点侧的请求方不匹配留痕〕已在各自用例内
    // 断言并清零）
    expect(logger.warn).not.toHaveBeenCalled();
  } finally {
    // 时钟还原在最先：哪怕零 warn 断言抛了也要把 Date 交还给真实时钟（forks 池按文件
    // 隔离，但同文件其后的用例不应在冻结的 Date 上跑）
    vi.useRealTimers();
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
  }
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
 * 子节点 agent 一轮回复（行 + 流式事件 + 终态回写）。streaming=true 时停在流式中
 * （无 final、不回写正文）。第二个工具调用故意带派发嵌套标记（isDispatch / sub* /
 * subStatus）——断言子节点出口清洗把它们剥掉。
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

// ─── 主节点内存仓库（ReplicatorPorts 九成员逐一如实实现） ────────────────────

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
 *   - appendEvent 按消息存事件、seq 从 0 递增（对齐落盘路径 nextSeqForMessage 的
 *     `COALESCE(MAX(seq), -1) + 1`——首条 seq 是 0）；
 *   - lastRemoteSeqOf = 该消息事件里 payload.remoteSeq 的最大值（没有 → null），
 *     与 events-repo 的 SQL 口径一致；
 *   - maxReplicatedCreatedAt 与生产 repo 实现同口径：只看 source='hub' 的行——
 *     镜像行游标不得混入本机行（另一个时间帧）；
 *   - hasSystemRowEndingWith 与生产 repo 实现同口径：空后缀短路 false（endsWith
 *     与生产的 substr 比较一样按字面、不解释通配符）。
 */
function makeMemoryRepo(): ReplicatorPorts & {
  rows(): MessageRow[];
  rowsOfSession(sessionId: string): MessageRow[];
  eventsOf(messageId: string): MemEvent[];
  eventCountOfSession(sessionId: string): number;
  hasStreamingRowsOf(sessionId: string): boolean;
} {
  const messages = new Map<string, MessageRow>();
  const events = new Map<string, MemEvent[]>();
  const seqCounters = new Map<string, number>();
  let nextRowId = 1;

  const repo: ReplicatorPorts & {
    rows(): MessageRow[];
    rowsOfSession(sessionId: string): MessageRow[];
    eventsOf(messageId: string): MemEvent[];
    eventCountOfSession(sessionId: string): number;
    hasStreamingRowsOf(sessionId: string): boolean;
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
      const seq = (seqCounters.get(evt.messageId) ?? -1) + 1;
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
    // 与生产 repo 同口径：镜像行游标只看 source='hub' 的行（本机行是另一个时间帧）
    maxReplicatedCreatedAt: (sessionId) => {
      let max: number | null = null;
      for (const row of messages.values()) {
        if (row.sessionId !== sessionId || row.source !== 'hub') continue;
        if (max === null || row.createdAt > max) max = row.createdAt;
      }
      return max;
    },
    hasSystemRowEndingWith: (sessionId, suffix) => {
      if (suffix === '') return false;
      for (const row of messages.values()) {
        if (row.sessionId === sessionId && row.sender === 'system' && row.body.endsWith(suffix)) return true;
      }
      return false;
    },
    workspaceIdOfSession: (sessionId) => getSession(sessionId)?.workspaceId ?? null,
    rows: () => [...messages.values()],
    rowsOfSession: (sessionId) => [...messages.values()].filter((r) => r.sessionId === sessionId),
    eventsOf: (messageId) => events.get(messageId) ?? [],
    eventCountOfSession: (sessionId) => {
      const ids = new Set([...messages.values()].filter((r) => r.sessionId === sessionId).map((r) => r.id));
      let n = 0;
      for (const [messageId, list] of events.entries()) {
        if (ids.has(messageId)) n += list.length;
      }
      return n;
    },
    hasStreamingRowsOf: (sessionId) => {
      for (const row of messages.values()) {
        if (row.sessionId === sessionId && row.status === 'streaming') return true;
      }
      return false;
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
  /** 假 hub 转发的 session.stop 请求（方法名） */
  stopRequests: string[];
  /** 应答器 stopSession 端口（生产实现的 spy 包装）被调的会话 id */
  stopSessionCalls: string[];
  /** afterRound / send 收尾推送过的行（内存行——renderer 推送在测试里没有窗口，这里记录） */
  pushedRows: MessageRow[];
}

/**
 * 回环的时钟锚点：beforeEach 用 vi.setSystemTime 钉死（只 mock Date、不开假定时器——
 * 热轮询用例的 vi.waitFor 与生产 setTimer 都走真实计时器，不能被打架）。子节点的
 * peerNow（session-server 装配结束时取 Date.now()）与主节点引擎的 t0/t1 都由此确定——
 * 不钉死的话一次往返跨毫秒，peerOffsetMs 会抖出 ±1，首同步的精确时间断言偶红。
 */
const LOOPBACK_T = 1_700_000_000_000;

/**
 * 装一回环：子节点 = 生产应答器（sessionServerPorts 真库，stopSession 用生产实现的
 * spy 包装供观察）；主节点 = 生产引擎端口打底，写面与 hasStreamingRows 换内存仓库版，
 * 绑定行 / 会话行相关端口照用生产实现。
 * opts.clock：主节点引擎的时钟偏移量（毫秒，可变对象，now() = LOOPBACK_T + clock.ms）。
 *   clock.ms 自时钟偏移校正（设计附录 C）起同时驱动两件事：isHot 的热窗口判断与偏移
 *   换算（t0/t1 取自 now、peerOffsetMs = peerNow − 往返中点）——不只是热窗口跳时；
 *   非零偏移用例把它设成负值即可表达「主节点慢」。
 * opts.hubFromNodeId：假 hub 转发 session.* 时写进载荷的请求方节点 id（hub 权威置位，
 * 设计 2026-12-27 §4.3）——缺省 = MASTER_NODE_ID（登记表里的 owner，正例）；填错的值
 * 供「请求方核对」负例用例注入。
 * opts.ownProtoVer：主节点的自身协议版本（自身版本预检，验收缺陷 D6）——缺省 1.15.0：当前
 * pin（协议 1.14.0）下生产端口会报 1.14.0、session.* 一个都不发，回环要验的是链路。
 */
function makeLoopback(
  opts: { clock?: { ms: number }; hubFromNodeId?: string; ownProtoVer?: string } = {},
): Loopback {
  const mem = makeMemoryRepo();
  const childPorts = sessionServerPorts();
  const stopSessionCalls: string[] = [];
  const responderPorts: SessionServerPorts = {
    ...childPorts,
    stopSession: (sessionId: string) => {
      stopSessionCalls.push(sessionId);
      childPorts.stopSession(sessionId); // 生产实现（测试里 getRouterService() 为 null，null 安全）
    },
  };
  const responder = createSessionServer(responderPorts);
  const eventsCalls: EventsCall[] = [];
  const stopRequests: string[] = [];
  const pushedRows: MessageRow[] = [];
  const clock = opts.clock ?? { ms: 0 };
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
      if (method === SESSION_RPC.stop) stopRequests.push(method);
      // hub 权威置位（设计 2026-12-27 §4.3）：转发 session.* 时把请求方节点 id 写进载荷，
      // 覆盖客户端携带的同名键——请求方 = 主节点 = 登记表里该会话的 owner（正例照常通过；
      // 负例由 opts.hubFromNodeId 注入填错的值）
      const isSessionMethod =
        method === SESSION_RPC.send || method === SESSION_RPC.stop || method === SESSION_RPC.events;
      const forwardPayload = isSessionMethod
        ? { ...p, fromNodeId: opts.hubFromNodeId ?? MASTER_NODE_ID }
        : payload;
      const result = await responder.handleSessionRequest({
        v: 1,
        kind: 'req',
        id: randomUUID(),
        method,
        payload: forwardPayload,
      });
      if (result.ok) return result.payload;
      throw new RpcRemoteError(result.payload.code, result.payload.message);
    },
  };
  const ports = {
    ...createRemoteSessionEnginePorts(hub),
    // 自身协议版本（验收缺陷 D6）：生产端口读协议包的 PROTOCOL_VERSION（当前 pin = 1.14.0，
    // session.* 会被预检拦下）；回环缺省按 1.15.0 走通链路，负例显式传 1.14.0
    ownProtoVer: () => opts.ownProtoVer ?? '1.15.0',
    // 引擎时钟 = 锚点 + clock.ms（不读 Date）：t0/t1 与热窗口共用，确定到毫秒——
    // 偏移换算（peerOffsetMs = peerNow − 往返中点）不再掺入真实墙钟的毫秒抖动
    now: () => LOOPBACK_T + clock.ms,
    // 主节点写面换内存仓库：真复制器 + 内存端口（ReplicatorPorts 九成员）
    replicate: (
      binding: Parameters<typeof replicateEvents>[0],
      page: SessionEventsRes,
      opts: ReplicateOptions,
    ) =>
      replicateEvents(binding, page, opts, {
        getMessage: mem.getMessage,
        insertMessage: mem.insertMessage,
        updateMessageStatus: mem.updateMessageStatus,
        appendEvent: mem.appendEvent,
        lastRemoteSeqOf: mem.lastRemoteSeqOf,
        maxMessageCreatedAt: mem.maxMessageCreatedAt,
        maxReplicatedCreatedAt: mem.maxReplicatedCreatedAt,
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
    // 生产实现查 messages 表——主节点行在内存仓库，isHot 的 streaming 探测必须走内存
    hasStreamingRows: (sessionId: string) => mem.hasStreamingRowsOf(sessionId),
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
  return { engine, mem, childPorts, eventsCalls, stopRequests, stopSessionCalls, pushedRows };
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
    // 复制器照头建 owner 行）、agent 一轮完整回复、system 直落行。
    // 种子行在锚点 LOOPBACK_T 附近（诚实子节点的形状：头的落库时刻 ≤ 装配时刻 peerNow，
    // 一致性闸放行）；时钟钉死后偏移恰为 0，首次同步按对端时刻原样落库、确定到毫秒
    const owner = seedChildOwnerRow('你好', LOOPBACK_T - 3000);
    const agent = seedChildAgentTurn({ body: '第一段第二段', createdAt: LOOPBACK_T - 2000 });
    const system = seedChildSystemRow('里程碑正文', LOOPBACK_T - 1000);
    flushChildBuffer();

    const { engine, mem, childPorts, pushedRows } = makeLoopback();
    await engine.prepare(masterId);

    // 三类行按序（对端真实时间——首次同步例外不钳制）、发送者映射与正文/状态正确
    const rows = mem.rowsOfSession(masterId).sort((a, b) => a.rowId - b.rowId);
    expect(rows.map((r) => [r.sender, r.body, r.status, r.createdAt])).toEqual([
      ['owner', '你好', 'done', LOOPBACK_T - 3000],
      ['remote-agent:architect', '第一段第二段', 'done', LOOPBACK_T - 2000],
      ['system', '里程碑正文', 'done', LOOPBACK_T - 1000],
    ]);
    // afterRound 推送的 id 集合 = 本轮被触碰的消息 id 集合（三类行各推一次、去重）
    expect(pushedRows.length).toBe(3);
    expect(new Set(pushedRows.map((r) => r.id))).toEqual(new Set([owner.id, agent.id, system.id]));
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

  it('非零偏移端到端：主节点慢 77.3 秒——子节点回复镜像行的落库时间落在两条直发之间（时钟偏移校正）', async () => {
    // 时钟故事（与一致性闸自洽）：T 是子节点帧的锚点、主节点慢 77_307ms（对端快为正）。
    // 两边时钟同步走过 2000ms——子节点在它的 T+2000 产生回复（装配时刻 peerNow 同为
    // T+2000，头不晚于装配时钟，一致性闸放行）；主节点此刻在 T−75_307，测得的偏移
    // 恰为 77_307（对端快为正）。
    const clock = { ms: 0 };
    const { engine, mem } = makeLoopback({ clock });
    // 主节点帧的两条本机直发行：主节点此刻（T−77_307）+1 秒与 +50 秒发出
    const first = mem.insertMessage({
      id: 'own-first',
      sessionId: masterId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '第一条',
      status: 'done',
      source: 'local',
      workspaceId: wsId,
      createdAt: LOOPBACK_T - 77_307 + 1000,
    });
    const second = mem.insertMessage({
      id: 'own-second',
      sessionId: masterId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '第二条',
      status: 'done',
      source: 'local',
      workspaceId: wsId,
      createdAt: LOOPBACK_T - 77_307 + 50_000,
    });
    // 子节点时钟走到 T+2000 并产生回复（行值 = 此刻的对端时钟）
    vi.setSystemTime(LOOPBACK_T + 2000);
    const reply = seedChildAgentTurn({ body: '对端回复', createdAt: LOOPBACK_T + 2000 });
    flushChildBuffer();
    // 主节点时钟同步走过 2000ms：now = T − 77_307 + 2000（clock.ms 表达「慢 77.3 秒」）
    clock.ms = 2000 - 77_307;

    await engine.syncForward(masterId);

    // 偏移 = peerNow(T+2000) − 往返中点(T−75_307) = 77_307；回复的对端时刻换算到
    // 主节点帧 = (T+2000) − 77_307 = T−75_307——落在两条直发之间
    const mirrored = mem.getMessage(reply.id)!;
    expect(mirrored).toBeDefined();
    expect(mirrored.sender).toBe('remote-agent:architect');
    expect(mirrored.createdAt).toBe(LOOPBACK_T - 75_307);
    expect(mirrored.createdAt).toBeGreaterThan(first.createdAt);
    expect(mirrored.createdAt).toBeLessThan(second.createdAt);
    // 本机直发行原样不动（换算只作用于镜像行）
    expect(mem.getMessage(first.id)!.createdAt).toBe(LOOPBACK_T - 77_307 + 1000);
    expect(mem.getMessage(second.id)!.createdAt).toBe(LOOPBACK_T - 77_307 + 50_000);
  });

  it('send：子节点落 source=hub 的 owner 行（id = 内存仓库那条 owner 行）；回流后该 id 只有一行、正文与时间都不被头改写', async () => {
    const { engine, mem } = makeLoopback();
    const res = await engine.send(masterId, '接着说');
    expect(res).toEqual({ mode: 'turn' });

    // 主节点内存仓库落了自己的 owner 行（id = clientMessageId，insertOwnMessage 语义）
    const memOwner = mem.rows().find((r) => r.sender === 'owner' && r.body === '接着说');
    expect(memOwner).toBeDefined();
    expect(memOwner!.source).toBe('local');
    // 子节点库里多了同一 id 的行：sender 'owner'、source 'hub'、正文 = 主节点发出的原文
    const childRow = getMessage(memOwner!.id);
    expect(childRow).not.toBeNull();
    expect(childRow).toMatchObject({ sessionId: childId, sender: 'owner', source: 'hub', body: '接着说' });

    // 断言补牙（审查 Important 1）：三条断言让「不被头改写」与「复制失败可见」咬得住——
    // (a) 同步前改写子节点那条的正文：头若覆盖主节点行，「正文不变」才咬得住
    //     （子节点存的原文与主节点相同，不改写就看不出覆盖）；
    // (b) 同步前记下内存行的时间戳；
    // (c) 回流轮的游标推进断言——复制一页失败（含内存主键冲突被引擎吞掉）时游标不推进，
    //     syncForward 照常 resolve，没有这条断言失败完全不可见。
    getDb().prepare('UPDATE messages SET body = ? WHERE id = ?').run('子节点侧已改写', memOwner!.id);
    const beforeCreatedAt = memOwner!.createdAt;
    const beforeUpdatedAt = memOwner!.updatedAt;
    flushChildBuffer();
    // 游标断言的鉴别力：子节点此刻确有事件行（否则 lastRemoteSeq 与 maxRowid 同为 0 也能相等）
    expect(childEventStats().maxRowid).toBeGreaterThan(0);
    await engine.syncForward(masterId);
    expect(getRemoteBinding(masterId)!.lastRemoteSeq).toBe(childEventStats().maxRowid);
    const sameId = mem.rows().filter((r) => r.id === memOwner!.id);
    expect(sameId.length).toBe(1);
    expect(sameId[0]!.body).toBe('接着说');
    expect(sameId[0]!.createdAt).toBe(beforeCreatedAt);
    expect(sameId[0]!.updatedAt).toBe(beforeUpdatedAt);
    // 主节点不产生该行的镜像事件（direct_body 不落；已有行不重放）
    expect(mem.eventsOf(memOwner!.id).length).toBe(0);
  });

  it('跨接缝：子节点行从 streaming 到 done 跨两次同步——终态、正文与 final 事件在第二次同步补齐', async () => {
    const agent = seedChildAgentTurn({ body: '', createdAt: 2000, streaming: true, streamSessionId: 'ss-live-2' });
    const { engine, mem } = makeLoopback();
    await engine.syncForward(masterId);
    // 首同步时该行还在流式中：无 final 事件、正文空
    const row1 = mem.getMessage(agent.id)!;
    expect(row1.status).toBe('streaming');
    expect(row1.body).toBe('');
    expect(mem.eventsOf(agent.id).some((e) => e.eventType === 'final')).toBe(false);

    // 子节点补 final 与终态（生产里 stream-relay end 分支的落库语义），再同步
    insertEvent({ messageId: agent.id, seq: nextSeqForMessage(agent.id), eventType: 'final', payload: { status: 'done' } });
    updateMessageStatus(agent.id, 'done', '补完的正文');
    await engine.syncForward(masterId);

    // 主节点行：状态只朝终态走、正文写上、final 事件恰一条、游标推进
    const row2 = mem.getMessage(agent.id)!;
    expect(row2.status).toBe('done');
    expect(row2.body).toBe('补完的正文');
    expect(mem.eventsOf(agent.id).filter((e) => e.eventType === 'final').length).toBe(1);
    expect(getRemoteBinding(masterId)!.lastRemoteSeq).toBe(childEventStats().maxRowid);
  });

  it('跨接缝：engine.stop → session.stop 到子节点应答器，stopSession 端口被调', async () => {
    const { engine, stopRequests, stopSessionCalls } = makeLoopback();
    // 应答成功（{ ok: true }）→ 引擎不抛；请求经假 hub 到子节点、stopSession 被调
    await expect(engine.stop(masterId)).resolves.toBeUndefined();
    expect(stopRequests).toEqual([SESSION_RPC.stop]);
    expect(stopSessionCalls).toEqual([childId]);
  });

  it('子节点回合在途（内存仓库有 streaming 行）→ 热窗口过后轮询仍继续（hasStreamingRows 走内存仓库）', async () => {
    const clock = { ms: 0 };
    const agent = seedChildAgentTurn({ body: '', createdAt: 2000, streaming: true, streamSessionId: 'ss-live-poll' });
    const { engine, mem, eventsCalls } = makeLoopback({ clock });
    await engine.syncForward(masterId);
    expect(mem.rowsOfSession(masterId).some((r) => r.id === agent.id && r.status === 'streaming')).toBe(true);

    // 发送过消息（sentAt 记录）+ 把时钟跳过热窗口：isHot 只剩 hasStreamingRows 一条路——
    // 内存 streaming 行让会话仍热，500ms 轮询计时器触发 tick 再拉一页；
    // 生产端口查的是 messages 表（主节点行不在库里）恒 false，这条路径走不到（修复前此用例红）
    engine.markSent(masterId);
    clock.ms = REMOTE_SENT_HOT_MS + 1000;
    await vi.waitFor(
      () => expect(eventsCalls.length).toBeGreaterThan(1),
      { timeout: 5000, interval: 50 },
    );
  });

  it('子节点新一轮回复后 syncForward：内存仓库新行出现、旧行事件数不变', async () => {
    const agent1 = seedChildAgentTurn({ body: '第一轮回复', createdAt: 2000 });
    flushChildBuffer();
    const { engine, mem } = makeLoopback();
    await engine.prepare(masterId);

    const countsBefore = new Map(mem.rowsOfSession(masterId).map((r) => [r.id, mem.eventsOf(r.id).length]));
    // 子节点再跑一轮新回复（时间晚于已有行——非首次同步不触发钳制）
    const agent2 = seedChildAgentTurn({ body: '第二轮回复', createdAt: 9000, streamSessionId: 'ss-round-2' });
    await engine.syncForward(masterId);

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
    await engine.syncForward(masterId);
    expect(getRemoteBinding(masterId)!.gone).toBe(true);
    // 内存副本照常可读（副本只增不删）
    expect(mem.rowsOfSession(masterId).length).toBeGreaterThan(0);
    // 本用例的「对端会话不存在（not_found），标记 gone」warn 是预期行为——先断言它确实记了
    // （只带标识、不带正文；不然清零会让 afterEach 的「零 warn」不变量空转），再清零
    expect(logger.warn).toHaveBeenCalledWith('对端会话不存在（not_found），标记 gone', {
      sessionId: masterId,
      code: 'not_found',
      nodeId: CHILD_NODE_ID,
      remoteSessionId: childId,
    });
    vi.mocked(logger.warn).mockClear();
  });

  it('长会话（子节点事件数超过 2500）：prepare 首轮按页推进（每次推进量 = 上一页事件数），行数 / 事件数对齐', async () => {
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
    await engine.prepare(masterId);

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
  });

  it('假 hub 填错 fromNodeId（不是登记的 owner）→ 请求方核对拒绝，那一轮同步失败、游标不推进', async () => {
    seedChildAgentTurn({ body: '同步不到的回复', createdAt: 2000 });
    flushChildBuffer();
    // 游标断言的鉴别力：子节点此刻确有事件行（lastRemoteSeq 停在 0 不是「没东西可同步」）
    expect(childEventStats().maxRowid).toBeGreaterThan(0);

    const { engine, mem } = makeLoopback({ hubFromNodeId: 'n-not-the-owner' });
    // syncForward 照常 resolve（引擎把一轮失败吞成日志），返回本轮推进量 0
    await expect(engine.syncForward(masterId)).resolves.toBe(0);
    const binding = getRemoteBinding(masterId)!;
    expect(binding.lastRemoteSeq).toBe(0); // 游标不推进
    expect(mem.rowsOfSession(masterId)).toHaveLength(0); // 什么都没复制

    // not_found 与「对端会话不存在」同码（不泄露）→ 引擎按既有 not_found 分支标记 gone
    expect(binding.gone).toBe(true);
    // 该用例的两条 warn 都是预期行为——先断言它们确实记了（不然清零会让 afterEach 的
    // 「零 warn」不变量空转），再清零：
    // ① 子节点侧的留痕（设计 2026-12-27 §6.2 配套）：生产端口 onRequesterMismatch 记一条，
    //    只带 method / sessionId / fromNodeId
    expect(logger.warn).toHaveBeenCalledWith('远端会话请求方与登记的所有者不一致，已按 not_found 拒绝', {
      method: SESSION_RPC.events,
      sessionId: childId,
      fromNodeId: 'n-not-the-owner',
    });
    // ② 主节点引擎按 not_found 分支标记 gone 的 warn（只带标识、不带正文）
    expect(logger.warn).toHaveBeenCalledWith('对端会话不存在（not_found），标记 gone', {
      sessionId: masterId,
      code: 'not_found',
      nodeId: CHILD_NODE_ID,
      remoteSessionId: childId,
    });
    vi.mocked(logger.warn).mockClear();
  });

  it('自身协议版本预检（验收缺陷 D6）：主节点自身 1.14 时 session.* 一个都不发——子节点零请求、内存仓库零行、send 回版本人话', async () => {
    const owner = seedChildOwnerRow('你好', 1000);
    const agent = seedChildAgentTurn({ body: '同步不到的回复', createdAt: 2000 });
    flushChildBuffer();
    // 鉴别力：子节点此刻确有事件行，链路本身是通的（同夹具在自身 1.15 下能追平——上面的首同步用例）
    expect(childEventStats().maxRowid).toBeGreaterThan(0);

    const { engine, mem, eventsCalls, stopRequests } = makeLoopback({ ownProtoVer: '1.14.0' });
    await engine.prepare(masterId);
    engine.onViewed(masterId, true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(engine.send(masterId, '发言')).rejects.toThrow(
      '当前 Momo Studio 版本过旧，暂不支持远端会话，请升级应用',
    );
    await expect(engine.stop(masterId)).rejects.toThrow('当前 Momo Studio 版本过旧');
    await expect(engine.syncForward(masterId)).resolves.toBe(0);

    expect(eventsCalls).toHaveLength(0);
    expect(stopRequests).toHaveLength(0);
    expect(mem.getMessage(owner.id)).toBeNull();
    expect(mem.getMessage(agent.id)).toBeNull();
    expect(getRemoteBinding(masterId)!.lastRemoteSeq).toBe(0);
    expect(getRemoteBinding(masterId)!.historyExhausted).toBe(false);
  });
});
