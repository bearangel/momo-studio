// electron/tests/hub/remote-session-engine-ports.test.ts
//
// 远端会话引擎生产端口（远端会话 · 步 1 任务 8b）真库回归锁：
//   - replicate 走镜像专用事件缓冲：生产 getEventBuffer() 不被触发、镜像批推
//     session:message_event_batch（mirror / remoteSeq）、落库事件行与推送一致
//   - afterRound：被触碰消息行去重各推一次 session:message，非空时刷新会话活跃时间
//   - hasStreamingRows / taskOfSession 查询
//   - listPeerSessions：参数映射成一次 view.sessions 请求（groupId 为 null 不带键）
//     并把应答行映射成 PeerSessionRow
//   - 推送逐窗口 try/catch（坏窗口不妨碍其它窗口）
//   - 镜像缓冲落盘失败（flush 返回 false）→ replicate 抛错（先冲积压 / 页后各一次）
//   - 镜像 thinking_delta 经镜像缓冲不被相邻合并吞掉 mirror / remoteSeq
// 环境注：真实 DB（AP_USER_DATA_DIR 临时库 + runMigrations）；electron API 用
// __setElectronApisForTest 注入假窗口（进程边界 DI）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { getSession, insertSession } from '../../src/main/storage/sessions/repo';
import {
  getMessage,
  hasStreamingRows,
  insertMessage,
} from '../../src/main/storage/messages/repo';
import { listEventsByMessage } from '../../src/main/storage/messages/events-repo';
import { insertRemoteBinding } from '../../src/main/storage/sessions/remote-bindings';
import { insertTask, taskOfSession, updateTask } from '../../src/main/storage/tasks/repo';
import {
  __resetMirrorBufferForTest,
  createRemoteSessionEnginePorts,
} from '../../src/main/hub/remote-session-engine-ports';
import { MessageEventBuffer } from '../../src/main/storage/messages/event-buffer';
import { __resetEventBufferForTest, getEventBuffer } from '../../src/main/agent/stream-relay';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { RPC, VIEW_RPC } from '../../src/main/hub/protocol';
import { SESSION_RPC } from '../../src/main/hub/session-wire';
import type { MessageEventRow } from '../../src/main/storage/messages/events-repo';
import type { RemoteBindingRow } from '../../src/main/storage/sessions/remote-bindings';
import type {
  SessionEventWire,
  SessionEventsRes,
  SessionMessageHead,
} from '../../src/main/hub/session-wire';

interface SentFrame {
  channel: string;
  payload: unknown;
}

let tmpRoot = '';
let sessionId = '';
let binding: RemoteBindingRow;
let sent: SentFrame[] = [];

function setWindows(
  windows: Array<{
    destroyed?: boolean;
    send: (channel: string, payload: unknown) => void;
  }>,
): void {
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () =>
        windows.map((w) => ({
          isDestroyed: () => w.destroyed === true,
          webContents: {
            send: (channel: string, ...args: unknown[]) => w.send(channel, args[0]),
          },
        })),
    },
  });
}

function makePorts(
  overrides: Partial<{
    clientState: () => string;
    hubRequest: (method: string, payload: unknown, timeoutMs?: number) => Promise<unknown>;
    nodeOnline: (nodeId: string) => boolean;
    hubProtoVer: () => string | null;
  }> = {},
) {
  return createRemoteSessionEnginePorts({
    clientState: overrides.clientState ?? (() => 'online'),
    hubRequest:
      overrides.hubRequest ??
      (async () => {
        throw new Error('本用例不应发起 hub 请求');
      }),
    nodeOnline: overrides.nodeOnline ?? (() => true),
    hubProtoVer: overrides.hubProtoVer ?? (() => '1.15.0'),
  });
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-remote-engine-ports-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)')
    .run('ws-1', 'WS', path.join(tmpRoot, 'ws'), '@owner:home');
  sessionId = insertSession({ workspaceId: 'ws-1', title: '远端会话' }).id;
  binding = insertRemoteBinding({
    sessionId,
    origin: 'delegation',
    nodeId: 'node-a',
    groupId: 'g-1',
    workspaceName: 'WS',
    remoteSessionId: 'rs-1',
  });
  sent = [];
  setWindows([
    {
      send: (channel, payload) => {
        sent.push({ channel, payload });
      },
    },
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
  __setElectronApisForTest(null);
  __resetEventBufferForTest();
  __resetMirrorBufferForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

function agentHead(extra: Partial<SessionMessageHead> = {}): SessionMessageHead {
  return {
    id: 'm-agent',
    sender: 'agent-1',
    senderSlug: 'coder',
    senderName: 'Coder',
    source: 'local',
    status: 'streaming',
    body: '',
    createdAt: 1000,
    ...extra,
  };
}

function wireEvent(
  seq: number,
  messageId: string,
  eventType: string,
  payload: Record<string, unknown>,
): SessionEventWire {
  return { seq, messageId, eventType, payload, createdAt: 1000 + seq };
}

describe('replicate：镜像专用缓冲与推送', () => {
  it('一页含 tool_call_result 的事件：不触发生产缓冲；镜像批推送 mirror / remoteSeq 且与落库一致', () => {
    const prodBuffer = getEventBuffer();
    const prodAppend = vi.spyOn(prodBuffer, 'append');
    const ports = makePorts();

    const page: SessionEventsRes = {
      messages: [agentHead()],
      events: [
        wireEvent(5, 'm-agent', 'tool_call_start', { callId: 'c1', toolName: 'bash' }),
        wireEvent(6, 'm-agent', 'tool_call_result', {
          callId: 'c1',
          toolName: 'bash',
          result: '输出',
          success: true,
        }),
      ],
      agents: [],
      hasMore: false,
      pageMaxSeq: 6,
    };
    const result = ports.replicate(binding, page, { firstSync: false });

    expect(result.maxSeq).toBe(6);
    expect(result.touchedMessageIds).toContain('m-agent');
    // 生产事件缓冲（写拦截检测所在）完全未被使用
    expect(prodAppend).not.toHaveBeenCalled();

    // 消息行走复制器真实落库（工作空间归属经真实会话解析）
    const msg = getMessage('m-agent');
    expect(msg).not.toBeNull();
    expect(msg!.sessionId).toBe(sessionId);
    expect(msg!.sender).toBe('remote-agent:coder');
    expect(msg!.source).toBe('hub');
    expect(msg!.workspaceId).toBe('ws-1');

    // 镜像缓冲推送 session:message_event_batch
    const batches = sent.filter((f) => f.channel === 'session:message_event_batch');
    expect(batches).toHaveLength(1);
    const pushed = batches[0]!.payload as MessageEventRow[];
    expect(pushed.map((e) => e.eventType)).toEqual(['tool_call_start', 'tool_call_result']);
    expect(pushed.map((e) => e.payload.mirror)).toEqual([true, true]);
    expect(pushed.map((e) => e.payload.remoteSeq)).toEqual([5, 6]);
    expect(pushed[0]!.payload.toolName).toBe('bash');
    expect(pushed[1]!.payload.result).toBe('输出');
    expect(pushed[1]!.payload.success).toBe(true);

    // 落库事件行与推送一致
    const rows = listEventsByMessage('m-agent');
    expect(rows.map((r) => r.eventType)).toEqual(['tool_call_start', 'tool_call_result']);
    expect(rows).toEqual(pushed);
  });

  it('推送逐窗口 try/catch：一个窗口发送抛错不影响其它窗口收到', () => {
    const received: SentFrame[] = [];
    setWindows([
      {
        send: () => {
          throw new Error('窗口已毁');
        },
      },
      {
        send: (channel, payload) => {
          received.push({ channel, payload });
        },
      },
    ]);
    const ports = makePorts();
    const page: SessionEventsRes = {
      messages: [agentHead()],
      events: [
        wireEvent(5, 'm-agent', 'tool_call_result', {
          callId: 'c1',
          toolName: 'bash',
          result: 'ok',
          success: true,
        }),
      ],
      agents: [],
      hasMore: false,
      pageMaxSeq: 5,
    };
    ports.replicate(binding, page, { firstSync: false });
    expect(received).toHaveLength(1);
    expect(received[0]!.channel).toBe('session:message_event_batch');
  });

  it('生产端口 maxReplicatedCreatedAt 只看 hub 行：带偏移时游标不混入本地行', () => {
    const ports = makePorts();
    // 本机行更晚（9_000）但不算游标；镜像行（source:'hub'，5_000）才是带偏移时的游标
    insertMessage({
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '本机行',
      createdAt: 9_000,
    });
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '镜像行',
      createdAt: 5_000,
      source: 'hub',
    });
    const page: SessionEventsRes = {
      messages: [agentHead({ id: 'm-cursor', status: 'done', body: '新镜像', createdAt: 6_000 })],
      events: [],
      agents: [],
      hasMore: false,
      pageMaxSeq: 0,
    };
    // 引擎端口的 opts 形参仍是 { firstSync }（引擎尚未产出偏移，后续任务接线）；
    // 局部变量携带可选 peerOffsetMs——端口把 opts 原样传给 replicateEvents，带偏移时
    // 才走「游标只看镜像行」的分支（对象字面量直传会触发多余属性检查）
    const withOffset: { firstSync: boolean; peerOffsetMs?: number } = {
      firstSync: false,
      peerOffsetMs: 0,
    };
    ports.replicate(binding, page, withOffset);
    // 6_000 > 镜像游标 5_000 → 原样落库；若游标混入本地行（9_000）会被钳成 9_001
    expect(getMessage('m-cursor')!.createdAt).toBe(6_000);
  });
});

describe('afterRound：消息行推送与会话活跃时间', () => {
  it('被触碰的消息行去重各推一次 session:message，并刷新会话 last_message_at', () => {
    const m1 = insertMessage({
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '一',
      source: 'hub',
    });
    const m2 = insertMessage({
      sessionId,
      sender: 'remote-agent:coder',
      eventType: 'm.room.message',
      body: '二',
      source: 'hub',
    });
    getDb().prepare('UPDATE sessions SET last_message_at = ? WHERE id = ?').run(123, sessionId);
    expect(getSession(sessionId)!.lastMessageAt).toBe(123);

    makePorts().afterRound(sessionId, [m1.id, m2.id, m1.id]);

    expect(sent.map((f) => f.channel)).toEqual(['session:message', 'session:message']);
    expect(sent.map((f) => f.payload)).toEqual([getMessage(m1.id), getMessage(m2.id)]);
    expect(getSession(sessionId)!.lastMessageAt!).toBeGreaterThan(123);
  });

  it('空触碰列表：不推送、不刷新会话活跃时间', () => {
    getDb().prepare('UPDATE sessions SET last_message_at = ? WHERE id = ?').run(123, sessionId);
    makePorts().afterRound(sessionId, []);
    expect(sent).toEqual([]);
    expect(getSession(sessionId)!.lastMessageAt).toBe(123);
  });
});

describe('hasStreamingRows', () => {
  it('有 streaming 行 → true；无 streaming 行（含其它会话的 streaming 行）→ false', () => {
    expect(hasStreamingRows(sessionId)).toBe(false);

    insertMessage({
      sessionId,
      sender: 'remote-agent:coder',
      eventType: 'm.room.message',
      body: '',
      status: 'done',
      source: 'hub',
    });
    expect(hasStreamingRows(sessionId)).toBe(false);

    // 其它会话的 streaming 行不影响本会话
    const other = insertSession({ workspaceId: 'ws-1', title: '别的会话' }).id;
    insertMessage({
      sessionId: other,
      sender: 'remote-agent:coder',
      eventType: 'm.room.message',
      body: '',
      status: 'streaming',
      source: 'hub',
    });
    expect(hasStreamingRows(sessionId)).toBe(false);

    insertMessage({
      sessionId,
      sender: 'remote-agent:coder',
      eventType: 'm.room.message',
      body: '',
      status: 'streaming',
      source: 'hub',
    });
    expect(hasStreamingRows(sessionId)).toBe(true);
  });
});

describe('taskOfSession', () => {
  it('execution_session_id 命中的外派任务返回 { delegationId, title }；取最近一条；无命中 → null', () => {
    expect(taskOfSession(sessionId)).toBeNull();

    // 非 out 方向（'in'）同会话不命中
    const inbound = insertTask({
      workspaceId: 'ws-1',
      title: '承接任务',
      creatorUserId: '@owner:home',
      delegationId: 'D-in',
      executionSessionId: sessionId,
    });
    updateTask(inbound.id, { delegationRole: 'in' });
    expect(taskOfSession(sessionId)).toBeNull();

    const older = insertTask({
      workspaceId: 'ws-1',
      title: '旧外派',
      creatorUserId: '@owner:home',
      delegationId: 'D-old',
      executionSessionId: sessionId,
    });
    updateTask(older.id, { delegationRole: 'out' });
    const newer = insertTask({
      workspaceId: 'ws-1',
      title: '新外派',
      creatorUserId: '@owner:home',
      delegationId: 'D-new',
      executionSessionId: sessionId,
    });
    updateTask(newer.id, { delegationRole: 'out' });
    getDb().prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(100, older.id);
    getDb().prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(200, newer.id);
    // 更晚的非 out 行仍不参与
    getDb().prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(999, inbound.id);

    expect(taskOfSession(sessionId)).toEqual({ delegationId: 'D-new', title: '新外派' });

    const otherSession = insertSession({ workspaceId: 'ws-1', title: '别的会话' }).id;
    expect(taskOfSession(otherSession)).toBeNull();
  });
});

// 验收缺陷 D1（2026-12-27）：hub 的 task.progress 事件里 taskId 是委派 id（UUID），不是本地
// 任务 id（T-001）；端口此前只按本地任务 id 查 → 恒 null → 进度拍定位在生产拓扑里走不通。
// 进程内的假端口两边用同一个 id 建键，测不出——这里用真库让两个 id 不同。
describe('getTaskSession（进度拍定位：本地任务 id 与委派 id 两种口径；验收缺陷 D1）', () => {
  /** 生产形态的委派 id（hub 事件口径——与本地任务 id T-xxx 不同形） */
  const DELEGATION_ID = '7845328e-af23-4258-bf99-25e2ffc28a6f';

  function seedOutboundTask(opts: {
    delegationId: string | null;
    executionSessionId: string | null;
    title?: string;
    delegationRole?: 'out' | 'in' | null;
    createdAt?: number;
  }): string {
    const task = insertTask({
      workspaceId: 'ws-1',
      title: opts.title ?? '外派任务',
      creatorUserId: '@owner:home',
      delegationId: opts.delegationId,
      executionSessionId: opts.executionSessionId,
    });
    updateTask(task.id, { delegationRole: opts.delegationRole ?? 'out' });
    if (opts.createdAt !== undefined) {
      getDb().prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(opts.createdAt, task.id);
    }
    return task.id;
  }

  it('本地任务 id → 该任务的 execution_session_id；没有这个任务 → null', () => {
    expect(makePorts().getTaskSession('T-404')).toBeNull();
    const taskId = seedOutboundTask({ delegationId: DELEGATION_ID, executionSessionId: sessionId });
    expect(makePorts().getTaskSession(taskId)).toBe(sessionId);
  });

  it('委派 id（≠ 本地任务 id）→ 同一个跟踪会话；两个口径查到同一个会话', () => {
    const taskId = seedOutboundTask({ delegationId: DELEGATION_ID, executionSessionId: sessionId });
    // 夹具前提：本地任务 id 与委派 id 确实是两个不同的值（假端口此前两边同值，测不出）
    expect(taskId).toMatch(/^T-\d+$/);
    expect(taskId).not.toBe(DELEGATION_ID);

    const ports = makePorts();
    expect(ports.getTaskSession(DELEGATION_ID)).toBe(sessionId);
    expect(ports.getTaskSession(taskId)).toBe(sessionId);
    // 不是任何任务、也不是任何委派的 id → null
    expect(ports.getTaskSession('00000000-0000-4000-8000-000000000000')).toBeNull();
  });

  it('委派 id 只认外派行（delegation_role=out）：同一委派 id 的承接行不算', () => {
    // 同库里的承接行（worker 侧形态：role='in'、有自己的执行会话、同一个委派 id）——
    // 执行会话非空，只有判向过滤能把它挡在外面
    const childSession = insertSession({ workspaceId: 'ws-1', title: '执行会话' }).id;
    seedOutboundTask({
      delegationId: DELEGATION_ID,
      executionSessionId: childSession,
      delegationRole: 'in',
    });
    expect(makePorts().getTaskSession(DELEGATION_ID)).toBeNull();

    // 外派行出现 → 才是它的跟踪会话（不是承接行的执行会话）
    seedOutboundTask({ delegationId: DELEGATION_ID, executionSessionId: sessionId });
    expect(makePorts().getTaskSession(DELEGATION_ID)).toBe(sessionId);
  });

  it('同一委派 id 有多条外派行 → 取最近一条已建跟踪会话的；执行会话为空的行跳过', () => {
    const older = insertSession({ workspaceId: 'ws-1', title: '旧跟踪会话' }).id;
    seedOutboundTask({ delegationId: DELEGATION_ID, executionSessionId: older, createdAt: 100 });
    seedOutboundTask({ delegationId: DELEGATION_ID, executionSessionId: sessionId, createdAt: 200 });
    expect(makePorts().getTaskSession(DELEGATION_ID)).toBe(sessionId);

    // 更近的一条还没建跟踪会话（execution_session_id 为空）→ 跳过它，仍是 200 那条的
    seedOutboundTask({ delegationId: DELEGATION_ID, executionSessionId: null, createdAt: 300 });
    expect(makePorts().getTaskSession(DELEGATION_ID)).toBe(sessionId);
  });

  it('外派行的执行会话为空（跟踪会话尚未建）→ null', () => {
    seedOutboundTask({ delegationId: DELEGATION_ID, executionSessionId: null });
    expect(makePorts().getTaskSession(DELEGATION_ID)).toBeNull();
  });
});

describe('listPeerSessions', () => {
  it('参数映射成一次 view.sessions 请求并映射应答行；groupId 为 null 时不带该键', async () => {
    const hubRequest = vi.fn<(method: string, payload: unknown) => Promise<unknown>>(
      async () => ({
        sessions: [
          {
            sessionId: 'rs-1',
            title: '对端一',
            lastSeq: 42,
            delegationId: 'D-1',
            updatedAt: 111,
          },
          { sessionId: 'rs-2', title: '对端二', lastSeq: 7, updatedAt: 222 },
        ],
      }),
    );
    const ports = makePorts({ hubRequest });

    const rows = await ports.listPeerSessions({
      nodeId: 'node-a',
      workspaceName: 'WS',
      groupId: null,
    });

    expect(hubRequest).toHaveBeenCalledTimes(1);
    expect(hubRequest).toHaveBeenCalledWith(VIEW_RPC.sessions, {
      targetNodeId: 'node-a',
      workspaceName: 'WS',
      limit: 50,
    });
    const payload = hubRequest.mock.calls[0]![1] as Record<string, unknown>;
    expect('groupId' in payload).toBe(false);
    expect(rows).toEqual([
      { sessionId: 'rs-1', delegationId: 'D-1', title: '对端一', lastSeq: 42 },
      { sessionId: 'rs-2', delegationId: null, title: '对端二', lastSeq: 7 },
    ]);
  });

  it('groupId 非 null 时带该键；应答不成形时抛错（由引擎捕获记日志）', async () => {
    const hubRequest = vi.fn<(method: string, payload: unknown) => Promise<unknown>>(
      async () => ({ sessions: [] }),
    );
    const ports = makePorts({ hubRequest });
    await ports.listPeerSessions({
      nodeId: 'node-a',
      workspaceName: 'WS',
      groupId: 'g-1',
    });
    expect(hubRequest).toHaveBeenCalledWith(VIEW_RPC.sessions, {
      targetNodeId: 'node-a',
      workspaceName: 'WS',
      limit: 50,
      groupId: 'g-1',
    });

    const broken = makePorts({ hubRequest: async () => ({ notSessions: [] }) });
    await expect(
      broken.listPeerSessions({ nodeId: 'node-a', workspaceName: 'WS', groupId: null }),
    ).rejects.toThrow('sessions');
  });
});

describe('replicate：镜像缓冲落盘失败不推进', () => {
  function toolPage(): SessionEventsRes {
    return {
      messages: [agentHead()],
      events: [
        wireEvent(5, 'm-agent', 'tool_call_result', {
          callId: 'c1',
          toolName: 'bash',
          result: '输出',
          success: true,
        }),
      ],
      agents: [],
      hasMore: false,
      pageMaxSeq: 5,
    };
  }

  it('先冲积压的 flush 返回 false → 抛错且不执行复制（消息行未落库、无推送）', () => {
    const flushSpy = vi.spyOn(MessageEventBuffer.prototype, 'flush').mockReturnValue(false);
    const ports = makePorts();

    expect(() => ports.replicate(binding, toolPage(), { firstSync: false })).toThrow(
      '镜像事件缓冲落盘失败，本轮不推进',
    );
    expect(flushSpy).toHaveBeenCalledTimes(1);
    // replicateEvents 未被调用：消息头没建行
    expect(getMessage('m-agent')).toBeNull();
    expect(sent).toEqual([]);
  });

  it('复制后 flush 返回 false → 抛错（引擎按复制失败不推进游标）；消息行已建、事件留在缓冲未推送', () => {
    const flushSpy = vi
      .spyOn(MessageEventBuffer.prototype, 'flush')
      .mockImplementationOnce(() => true)
      .mockReturnValueOnce(false);
    const ports = makePorts();

    expect(() => ports.replicate(binding, toolPage(), { firstSync: false })).toThrow(
      '镜像事件缓冲落盘失败，本轮不推进',
    );
    expect(flushSpy).toHaveBeenCalledTimes(2);
    // replicateEvents 已跑：消息行落了；事件只在缓冲 pending（未落库、未推送）
    expect(getMessage('m-agent')).not.toBeNull();
    expect(listEventsByMessage('m-agent')).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe('insertOwnMessage / pushMessageRow / touchSession / applyTitle', () => {
  it('insertOwnMessage 落 owner 本地行（id 等于入参、createdAt 当前时刻），不经过镜像缓冲', () => {
    const before = Date.now();
    const ports = makePorts();
    const appendSpy = vi.spyOn(MessageEventBuffer.prototype, 'append');

    const row = ports.insertOwnMessage({ sessionId, id: 'cmid-1', body: '你好' });
    const after = Date.now();

    expect(row.id).toBe('cmid-1');
    expect(row.sessionId).toBe(sessionId);
    expect(row.sender).toBe('owner');
    expect(row.eventType).toBe('m.room.message');
    expect(row.status).toBe('done');
    expect(row.source).toBe('local');
    expect(row.body).toBe('你好');
    expect(row.workspaceId).toBe('ws-1');
    expect(row.createdAt).toBeGreaterThanOrEqual(before);
    expect(row.createdAt).toBeLessThanOrEqual(after);
    expect(getMessage('cmid-1')).toEqual(row);
    // 不经过镜像缓冲、不推事件批
    expect(appendSpy).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it('pushMessageRow 推 session:message，载荷是落库读回的行', () => {
    const ports = makePorts();
    const row = ports.insertOwnMessage({ sessionId, id: 'cmid-2', body: '好' });
    sent = [];

    ports.pushMessageRow(row);

    expect(sent).toEqual([{ channel: 'session:message', payload: getMessage('cmid-2') }]);
  });

  it('touchSession 刷新会话活跃时间；applyTitle 只改仍是占位标题的会话', () => {
    getDb().prepare('UPDATE sessions SET last_message_at = ? WHERE id = ?').run(123, sessionId);
    const ports = makePorts();
    ports.touchSession(sessionId);
    expect(getSession(sessionId)!.lastMessageAt!).toBeGreaterThan(123);

    // 占位标题（insertSession 默认 title_auto）→ 首条消息截断命名
    const fresh = insertSession({ workspaceId: 'ws-1', title: '新会话' }).id;
    getDb()
      .prepare('UPDATE sessions SET title_auto = 1 WHERE id = ?')
      .run(fresh);
    ports.applyTitle(fresh, '第一条消息正文');
    expect(getSession(fresh)!.title).toBe('第一条消息正文');

    // 已命名（title_auto=0）→ 不受影响
    const named = insertSession({ workspaceId: 'ws-1', title: '既有名' }).id;
    getDb().prepare('UPDATE sessions SET title_auto = 0 WHERE id = ?').run(named);
    ports.applyTitle(named, '另一条消息');
    expect(getSession(named)!.title).toBe('既有名');
  });
});

describe('hubRequest 透传（请求超时按方法抬高，hub 1.15 任务 8）', () => {
  it('引擎给的第三参 timeoutMs 原样透传给装配点传入的 hub.hubRequest；不带时第三参是 undefined（client 用缺省超时）', async () => {
    const hubRequest = vi.fn<(method: string, payload: unknown, timeoutMs?: number) => Promise<unknown>>(
      async () => ({ ok: true }),
    );
    const ports = makePorts({ hubRequest });

    await expect(ports.hubRequest(SESSION_RPC.events, { sessionId: 'rs-1' }, 90_000)).resolves.toEqual({
      ok: true,
    });
    expect(hubRequest).toHaveBeenLastCalledWith(SESSION_RPC.events, { sessionId: 'rs-1' }, 90_000);
    expect(hubRequest.mock.calls[0]).toHaveLength(3);

    // 不带超时（listPeerSessions / 组清单等既有调用）→ 第三参 undefined 原样透传
    await ports.hubRequest(VIEW_RPC.sessions, { sessionId: 'rs-1' });
    expect(hubRequest.mock.calls[1]![0]).toBe(VIEW_RPC.sessions);
    expect(hubRequest.mock.calls[1]![1]).toEqual({ sessionId: 'rs-1' });
    expect(hubRequest.mock.calls[1]![2]).toBeUndefined();
  });
});

describe('hubProtoVer / peerProtoVer', () => {
  it('hubProtoVer 透传装配点传入的 hub 协议版本', () => {
    expect(makePorts({ hubProtoVer: () => '1.15.0' }).hubProtoVer()).toBe('1.15.0');
    expect(makePorts({ hubProtoVer: () => null }).hubProtoVer()).toBeNull();
  });

  it('peerProtoVer 问一次组清单（group.list），取成员的 protoVer', async () => {
    const hubRequest = vi
      .fn<(method: string, payload: unknown) => Promise<unknown>>()
      .mockResolvedValue({
        groups: [
          {
            groupId: 'g-1',
            groupName: '组',
            leaderNodeId: 'node-a',
            members: [
              { nodeId: 'node-a', name: 'A', online: true, protoVer: '1.15.0' },
              { nodeId: 'node-b', name: 'B', online: true, protoVer: '1.14.0' },
            ],
          },
        ],
      });
    const ports = makePorts({ hubRequest });

    await expect(ports.peerProtoVer('node-a')).resolves.toBe('1.15.0');
    await expect(ports.peerProtoVer('node-b')).resolves.toBe('1.14.0');
    expect(hubRequest).toHaveBeenCalledWith(RPC.group.list, {});
    expect(hubRequest).toHaveBeenCalledTimes(2);
  });

  it('peerProtoVer：不在任何组 / 成员无 protoVer / 组清单不可达 → null', async () => {
    const notInAnyGroup = vi.fn<(method: string, payload: unknown) => Promise<unknown>>(
      async () => ({
        groups: [
          {
            groupId: 'g-1',
            groupName: '组',
            leaderNodeId: 'node-a',
            members: [{ nodeId: 'node-b', name: 'B', online: true, protoVer: '1.15.0' }],
          },
        ],
      }),
    );
    await expect(makePorts({ hubRequest: notInAnyGroup }).peerProtoVer('node-a')).resolves.toBeNull();

    const noProtoVer = vi.fn<(method: string, payload: unknown) => Promise<unknown>>(
      async () => ({
        groups: [
          {
            groupId: 'g-1',
            groupName: '组',
            leaderNodeId: 'node-a',
            members: [{ nodeId: 'node-a', name: 'A', online: true }],
          },
        ],
      }),
    );
    await expect(makePorts({ hubRequest: noProtoVer }).peerProtoVer('node-a')).resolves.toBeNull();

    const unreachable = vi.fn<(method: string, payload: unknown) => Promise<unknown>>(
      async () => {
        throw new Error('hub 未连接');
      },
    );
    await expect(makePorts({ hubRequest: unreachable }).peerProtoVer('node-a')).resolves.toBeNull();
  });
});

describe('镜像 thinking_delta 经镜像缓冲不被相邻合并吞掉镜像标记', () => {
  function thinkingPage(payloads: Array<Record<string, unknown>>): SessionEventsRes {
    return {
      messages: [agentHead()],
      events: payloads.map((payload, i) =>
        wireEvent(10 + i, 'm-agent', 'thinking_delta', payload),
      ),
      agents: [],
      hasMore: false,
      pageMaxSeq: 10 + payloads.length - 1,
    };
  }

  function expectTwoMirrorThinking(): void {
    const rows = listEventsByMessage('m-agent');
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.eventType)).toEqual(['thinking_delta', 'thinking_delta']);
    const batches = sent.filter((f) => f.channel === 'session:message_event_batch');
    expect(batches).toHaveLength(1);
    const pushed = batches[0]!.payload as MessageEventRow[];
    expect(pushed).toHaveLength(2);
    expect(pushed.map((e) => e.payload)).toEqual(rows.map((r) => r.payload));
  }

  it('两条镜像 thinking_delta（载荷无 delta）→ 落库与推送各两条，载荷都完整带 mirror / remoteSeq', () => {
    makePorts().replicate(binding, thinkingPage([{}, {}]), { firstSync: false });
    expectTwoMirrorThinking();
    expect(listEventsByMessage('m-agent').map((r) => r.payload)).toEqual([
      { mirror: true, remoteSeq: 10 },
      { mirror: true, remoteSeq: 11 },
    ]);
  });

  it('两条镜像 thinking_delta 带 delta（线上旧形态）→ 不参与相邻合并，各自保留 mirror / remoteSeq', () => {
    makePorts().replicate(binding, thinkingPage([{ delta: '想' }, { delta: '再想' }]), {
      firstSync: false,
    });
    expectTwoMirrorThinking();
    expect(listEventsByMessage('m-agent').map((r) => r.payload)).toEqual([
      { delta: '想', mirror: true, remoteSeq: 10 },
      { delta: '再想', mirror: true, remoteSeq: 11 },
    ]);
  });
});
