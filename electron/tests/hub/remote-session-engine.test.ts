// electron/tests/hub/remote-session-engine.test.ts
//
// 远端会话引擎（远端会话 · 步 1 任务 8）行为锁：纯逻辑端口注入，全部用 fake 端口 +
// 假计时器 + 可控时钟。覆盖定位（进度拍 / 对端清单补查）、向前同步（多页 / 错误分支 /
// 成员快照 / 防死循环 / 不叠加）、轮询（热与会话计时器清理）、prepare（首屏等待与上限）、
// hub 上线 / 对端上线触发与 destroy；请求超时按方法抬高（hub 1.15 任务 8，设计 2026-12-27
// §6.6——真 client 关联器 + 假计时器：超时语义是生产的，不是测试仿写的）。
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from '../../src/main/logger';
import {
  createRemoteSessionEngine,
  REMOTE_EVENTS_LIMIT,
  REMOTE_POLL_MS,
  REMOTE_PREPARE_TIMEOUT_MS,
  REMOTE_REJECT_REARM_MIN_GAP_MS,
  REMOTE_SENT_HOT_MS,
  REMOTE_SESSION_ERROR_TEXT,
  SESSION_CONTROL_RPC_TIMEOUT_MS,
  SESSION_EVENTS_RPC_TIMEOUT_MS,
  SESSION_RPC_TRANSMIT_MARGIN_MS,
  type PeerSessionRow,
  type RemoteSessionEnginePorts,
} from '../../src/main/hub/remote-session-engine';
import { createHubClient, RpcRemoteError, type WebSocketLike } from '../../src/main/hub/client';
import { encodeEnvelope, parseEnvelope, RPC } from '../../src/main/hub/protocol';
import {
  SESSION_CONTROL_FORWARD_TIMEOUT_MS,
  SESSION_EVENTS_FORWARD_TIMEOUT_MS,
  SESSION_EVENTS_PAGE_MAX,
  type SessionEventsRes,
  type SessionEventWire,
  type SessionRemoteAgent,
} from '../../src/main/hub/session-wire';
import type { RequestEnvelope } from '../../src/main/hub/protocol';
import type {
  RemoteBindingPatch,
  RemoteBindingRow,
} from '../../src/main/storage/sessions/remote-bindings';
import type { MessageRow } from '../../src/main/storage/messages/repo';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function makeMessageRow(overrides: Partial<MessageRow> = {}): MessageRow {
  return {
    id: 'm-1',
    sessionId: 's-1',
    sender: 'owner',
    eventType: 'm.room.message',
    body: '你好',
    streamSessionId: null,
    parentStreamSessionId: null,
    segmentOf: null,
    segmentIndex: null,
    status: 'done',
    source: 'local',
    workspaceId: 'ws-1',
    taskId: null,
    contextJson: null,
    createdAt: 1000,
    updatedAt: 1000,
    rowId: 1,
    ...overrides,
  };
}

function makeBinding(overrides: Partial<RemoteBindingRow> = {}): RemoteBindingRow {
  return {
    sessionId: 's-1',
    origin: 'delegation',
    nodeId: 'node-a',
    groupId: 'g-1',
    workspaceName: 'WS',
    remoteSessionId: 'rs-1',
    agentsJson: '[]',
    gone: false,
    lastRemoteSeq: 0,
    historyExhausted: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function wireEvent(seq: number, messageId = `m-${seq}`): SessionEventWire {
  return {
    seq,
    messageId,
    eventType: 'm.room.message',
    payload: { body: `正文-${seq}` },
    createdAt: 1000 + seq,
  };
}

function makePage(
  seqs: number[],
  opts: {
    hasMore?: boolean;
    agents?: SessionRemoteAgent[];
    events?: SessionEventWire[];
    pageMaxSeq?: number;
  } = {},
): SessionEventsRes {
  const events = opts.events ?? seqs.map((seq) => wireEvent(seq));
  let maxSeq = 0;
  for (const evt of events) {
    if (evt.seq > maxSeq) maxSeq = evt.seq;
  }
  return {
    events,
    messages: [],
    agents: opts.agents ?? [],
    hasMore: opts.hasMore ?? false,
    pageMaxSeq: opts.pageMaxSeq ?? maxSeq,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (err: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface TimerEntry {
  fn: () => void;
  ms: number;
  cleared: boolean;
}

async function drain(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

// ─── 真 client 关联器接假 socket（请求超时按方法抬高，hub 1.15 任务 8） ──────────

/** 假 hub socket：只替身网络边界——记录上行帧，应答帧由测试经 RealClientHub.reply 下发 */
class FakeHubSocket extends EventEmitter implements WebSocketLike {
  readonly sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.emit('close', 1000, Buffer.from(''));
  }
  terminate(): void {
    this.emit('close', 1006, Buffer.from(''));
  }
}

interface RealClientHub {
  /** hub/client.ts 的真关联器：timeoutMs 超时 → reject「请求超时：<method>」（缺省 10s） */
  request(method: string, payload: unknown, timeoutMs?: number): Promise<unknown>;
  /** 上行帧数（取请求信封前的游标） */
  sentCount(): number;
  /** 取游标之后的第一帧上行请求信封 */
  requestAfter(sentIndex: number): RequestEnvelope;
  /** hub 应答成功（同 id 的 res 信封） */
  reply(req: RequestEnvelope, payload: unknown): void;
  stop(): void;
}

/**
 * 起一个已握手（hello 成功、online）的真 client：引擎端口的 hubRequest 直接接 client.request，
 * 超时语义是生产的（setTimeout(timeoutMs)），不是测试仿写的。心跳间隔调到远超用例推进的
 * 时长——假计时器下不掺入心跳 / 判死路径。
 */
function createRealClientHub(): RealClientHub {
  const socket = new FakeHubSocket();
  const client = createHubClient({
    url: 'ws://hub.test',
    nodeName: '主节点',
    deviceToken: 'tok',
    onStateChange: () => {},
    onEvent: () => {},
    ws: () => socket,
    heartbeatMs: 3_600_000,
  });
  client.start();
  socket.emit('open');
  const hello = parseEnvelope(socket.sent[0]);
  if (hello === null || hello.kind !== 'req') throw new Error('假 hub 握手失败：没收到 hello 请求');
  socket.emit(
    'message',
    encodeEnvelope({
      v: 1,
      kind: 'res',
      id: hello.id,
      method: RPC.hello,
      ok: true,
      payload: { protoVer: '1.15.0', onlineNodes: [] },
    }),
  );
  if (client.state() !== 'online') throw new Error('假 hub 握手失败：client 未进入 online');
  return {
    request: (method, payload, timeoutMs) => client.request(method, payload, timeoutMs),
    sentCount: () => socket.sent.length,
    requestAfter: (sentIndex) => {
      const env = parseEnvelope(socket.sent[sentIndex] ?? '');
      if (env === null || env.kind !== 'req') throw new Error('该上行帧不是请求信封');
      return env;
    },
    reply: (req, payload) => {
      socket.emit(
        'message',
        encodeEnvelope({ v: 1, kind: 'res', id: req.id, method: req.method, ok: true, payload }),
      );
    },
    stop: () => client.stop(),
  };
}

function createHarness(
  opts: {
    bindings?: RemoteBindingRow[];
    hubState?: string;
    onlineNodes?: string[];
    taskBySession?: Record<string, { delegationId: string | null; title: string }>;
    taskSessions?: Record<string, string>;
    hasStreaming?: boolean;
    hubProtoVer?: string | null;
    peerProtoVer?: string | null;
    /** 本机协议包版本（生产 = 协议包的 PROTOCOL_VERSION）；缺省 1.15.0——自身版本预检（验收缺陷 D6）用 */
    ownProtoVer?: string;
  } = {},
) {
  const bindings = new Map<string, RemoteBindingRow>();
  for (const b of opts.bindings ?? [makeBinding()]) bindings.set(b.sessionId, { ...b });

  const taskBySession = new Map<
    string,
    { delegationId: string | null; title: string }
  >(Object.entries(opts.taskBySession ?? {}));
  const taskSessions = new Map<string, string>(Object.entries(opts.taskSessions ?? {}));
  const onlineNodes = new Set<string>(opts.onlineNodes ?? ['node-a']);
  let hubState = opts.hubState ?? 'online';
  let hubProto = opts.hubProtoVer === undefined ? '1.15.0' : opts.hubProtoVer;
  let peerProto = opts.peerProtoVer === undefined ? '1.15.0' : opts.peerProtoVer;
  let ownProto = opts.ownProtoVer === undefined ? '1.15.0' : opts.ownProtoVer;
  let clock = 0;
  const timers: TimerEntry[] = [];
  const messages = new Map<string, MessageRow>();

  const hubRequest = vi.fn<RemoteSessionEnginePorts['hubRequest']>(
    async () => makePage([]),
  );
  const updateBinding = vi.fn<RemoteSessionEnginePorts['updateBinding']>(
    (sessionId: string, patch: RemoteBindingPatch) => {
      const cur = bindings.get(sessionId);
      if (cur) bindings.set(sessionId, { ...cur, ...patch });
    },
  );
  const getBinding = vi.fn<RemoteSessionEnginePorts['getBinding']>(
    (sessionId: string) => bindings.get(sessionId) ?? null,
  );
  const listBindings = vi.fn<RemoteSessionEnginePorts['listBindings']>(() => [
    ...bindings.values(),
  ]);
  const getTaskSession = vi.fn<RemoteSessionEnginePorts['getTaskSession']>(
    (taskId: string) => taskSessions.get(taskId) ?? null,
  );
  const taskOfSession = vi.fn<RemoteSessionEnginePorts['taskOfSession']>(
    (sessionId: string) => taskBySession.get(sessionId) ?? null,
  );
  const listPeerSessions = vi.fn<RemoteSessionEnginePorts['listPeerSessions']>(
    async () => [] as PeerSessionRow[],
  );
  const replicate = vi.fn<RemoteSessionEnginePorts['replicate']>((_binding, page) => {
    let maxSeq = 0;
    for (const evt of page.events) {
      if (evt.seq > maxSeq) maxSeq = evt.seq;
    }
    const touched = [...new Set(page.events.map((evt) => evt.messageId))];
    return { maxSeq, touchedMessageIds: touched };
  });
  const afterRound = vi.fn<RemoteSessionEnginePorts['afterRound']>();
  let streaming = opts.hasStreaming ?? false;
  const hasStreamingRows = vi.fn<RemoteSessionEnginePorts['hasStreamingRows']>(
    () => streaming,
  );
  const nodeOnline = vi.fn<RemoteSessionEnginePorts['nodeOnline']>((nodeId: string) =>
    onlineNodes.has(nodeId),
  );
  const now = vi.fn<RemoteSessionEnginePorts['now']>(() => clock);
  const setTimer = vi.fn<RemoteSessionEnginePorts['setTimer']>((fn, ms) => {
    const entry: TimerEntry = { fn, ms, cleared: false };
    timers.push(entry);
    return () => {
      entry.cleared = true;
    };
  });
  const hubProtoVer = vi.fn<RemoteSessionEnginePorts['hubProtoVer']>(() => hubProto);
  const peerProtoVer = vi.fn<RemoteSessionEnginePorts['peerProtoVer']>(
    async () => peerProto,
  );
  const ownProtoVer = vi.fn<RemoteSessionEnginePorts['ownProtoVer']>(() => ownProto);
  const getMessage = vi.fn<RemoteSessionEnginePorts['getMessage']>(
    (id: string) => messages.get(id) ?? null,
  );
  const insertOwnMessage = vi.fn<RemoteSessionEnginePorts['insertOwnMessage']>(
    (input) => {
      const row = makeMessageRow({
        id: input.id,
        sessionId: input.sessionId,
        body: input.body,
        sender: 'owner',
        status: 'done',
        source: 'local',
        workspaceId: 'ws-1',
      });
      messages.set(row.id, row);
      return row;
    },
  );
  const pushMessageRow = vi.fn<RemoteSessionEnginePorts['pushMessageRow']>();
  const touchSession = vi.fn<RemoteSessionEnginePorts['touchSession']>();
  const applyTitle = vi.fn<RemoteSessionEnginePorts['applyTitle']>();

  const ports: RemoteSessionEnginePorts = {
    clientState: vi.fn<RemoteSessionEnginePorts['clientState']>(() => hubState),
    hubRequest,
    getBinding,
    listBindings,
    updateBinding,
    getTaskSession,
    taskOfSession,
    listPeerSessions,
    replicate,
    afterRound,
    hasStreamingRows,
    nodeOnline,
    now,
    setTimer,
    hubProtoVer,
    peerProtoVer,
    ownProtoVer,
    getMessage,
    insertOwnMessage,
    pushMessageRow,
    touchSession,
    applyTitle,
  };

  const engine = createRemoteSessionEngine(ports);
  return {
    engine,
    ports,
    bindings,
    onlineNodes,
    timers,
    hubRequest,
    updateBinding,
    getBinding,
    listBindings,
    getTaskSession,
    taskOfSession,
    listPeerSessions,
    replicate,
    afterRound,
    hasStreamingRows,
    nodeOnline,
    setTimer,
    hubProtoVer,
    peerProtoVer,
    getMessage,
    insertOwnMessage,
    pushMessageRow,
    touchSession,
    applyTitle,
    messages,
    setHubState(state: string): void {
      hubState = state;
    },
    setClock(value: number): void {
      clock = value;
    },
    setStreaming(value: boolean): void {
      streaming = value;
    },
    setHubProtoVer(value: string | null): void {
      hubProto = value;
    },
    setPeerProtoVer(value: string | null): void {
      peerProto = value;
    },
    setOwnProtoVer(value: string): void {
      ownProto = value;
    },
  };
}

type Harness = ReturnType<typeof createHarness>;

function lastTimer(h: Harness): TimerEntry {
  return h.timers[h.timers.length - 1]!;
}

beforeEach(() => {
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.debug).mockClear();
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.error).mockClear();
});

describe('常量', () => {
  it('与线协议及任务书定值一致', () => {
    expect(REMOTE_EVENTS_LIMIT).toBe(SESSION_EVENTS_PAGE_MAX);
    expect(REMOTE_EVENTS_LIMIT).toBe(500);
    expect(REMOTE_POLL_MS).toBe(500);
    expect(REMOTE_PREPARE_TIMEOUT_MS).toBe(3000);
    expect(REMOTE_SENT_HOT_MS).toBe(120_000);
  });

  it('被拒后的最小重挂间隔是 10 秒（Task 11b 评审 F1）', () => {
    expect(REMOTE_REJECT_REARM_MIN_GAP_MS).toBe(10_000);
  });

  it('请求超时按 session-wire 镜像里 hub 的转发超时推导：各加 60 秒传输余量、恒高于 hub（不写死数字）', () => {
    expect(SESSION_EVENTS_FORWARD_TIMEOUT_MS).toBe(30_000);
    expect(SESSION_CONTROL_FORWARD_TIMEOUT_MS).toBe(15_000);
    expect(SESSION_RPC_TRANSMIT_MARGIN_MS).toBe(60_000);
    expect(SESSION_EVENTS_RPC_TIMEOUT_MS).toBe(SESSION_EVENTS_FORWARD_TIMEOUT_MS + SESSION_RPC_TRANSMIT_MARGIN_MS);
    expect(SESSION_CONTROL_RPC_TIMEOUT_MS).toBe(SESSION_CONTROL_FORWARD_TIMEOUT_MS + SESSION_RPC_TRANSMIT_MARGIN_MS);
    expect(SESSION_EVENTS_RPC_TIMEOUT_MS).toBe(90_000);
    expect(SESSION_CONTROL_RPC_TIMEOUT_MS).toBe(75_000);
    // 「studio 恒高于 hub」是机械关系：hub 的转发超时一抬，studio 的请求超时跟着抬
    expect(SESSION_EVENTS_RPC_TIMEOUT_MS).toBeGreaterThan(SESSION_EVENTS_FORWARD_TIMEOUT_MS);
    expect(SESSION_CONTROL_RPC_TIMEOUT_MS).toBeGreaterThan(SESSION_CONTROL_FORWARD_TIMEOUT_MS);
  });
});

describe('定位（进度拍）', () => {
  it('未定位 → 把进度拍的对端会话 id 绑到任务的执行会话上', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskSessions: { 'T-1': 's-1' },
    });
    await h.engine.onProgress('T-1', 'rs-9');
    expect(h.updateBinding).toHaveBeenCalledWith('s-1', { remoteSessionId: 'rs-9' });
  });

  it('已是同一对端会话 → 不写绑定', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: 'rs-9' })],
      taskSessions: { 'T-1': 's-1' },
    });
    await h.engine.onProgress('T-1', 'rs-9');
    expect(h.updateBinding).not.toHaveBeenCalled();
  });

  it('对端会话换了 → 归零从头同步并清 gone / historyExhausted', async () => {
    const h = createHarness({
      bindings: [
        makeBinding({
          remoteSessionId: 'rs-1',
          lastRemoteSeq: 12,
          gone: true,
          historyExhausted: true,
        }),
      ],
      taskSessions: { 'T-1': 's-1' },
    });
    await h.engine.onProgress('T-1', 'rs-9');
    expect(h.updateBinding).toHaveBeenCalledWith('s-1', {
      remoteSessionId: 'rs-9',
      lastRemoteSeq: 0,
      gone: false,
      historyExhausted: false,
    });
  });

  it('任务的执行会话没有绑定行、或任务不存在 → 什么都不做、不抛', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskSessions: { 'T-2': 's-other' },
    });
    await expect(h.engine.onProgress('T-2', 'rs-9')).resolves.toBeUndefined();
    await expect(h.engine.onProgress('T-3', 'rs-9')).resolves.toBeUndefined();
    expect(h.updateBinding).not.toHaveBeenCalled();
  });
});

describe('定位（对端清单补查）', () => {
  it('未定位、在线 → 按 delegationId 精确匹配优先于标题匹配', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-title', delegationId: 'other', title: '任务标题', lastSeq: 99 },
      { sessionId: 'rs-deleg', delegationId: 'd-1', title: '别的东西', lastSeq: 5 },
    ]);
    await expect(h.engine.locate('s-1')).resolves.toBe(true);
    expect(h.listPeerSessions).toHaveBeenCalledWith({
      nodeId: 'node-a',
      workspaceName: 'WS',
      groupId: 'g-1',
    });
    expect(h.updateBinding).toHaveBeenCalledWith('s-1', { remoteSessionId: 'rs-deleg' });
  });

  // 验收缺陷 D4（2026-12-27）：被婉拒的委派在 B 上没有会话，按标题兜底会命中 B 上同名的
  // 其它委派会话——这次撞了唯一索引，对方会话尚未被绑定时就错绑到另一个任务上
  it('已知委派 id 但对端清单里没有匹配 → 不绑（即使有多条同名会话，也不再按标题兜底）', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '同名任务' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-a', delegationId: 'd-2', title: '同名任务', lastSeq: 3 },
      { sessionId: 'rs-b', delegationId: 'd-3', title: '同名任务', lastSeq: 9 },
      { sessionId: 'rs-c', delegationId: 'd-2', title: '别的', lastSeq: 100 },
    ]);
    await expect(h.engine.locate('s-1')).resolves.toBe(false);
    expect(h.updateBinding).not.toHaveBeenCalled();
  });

  it('已知委派 id、清单里恰有一条同名但委派 id 不同的会话 → 仍不绑（不跨任务错绑）', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '同名任务' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-other-task', delegationId: 'd-2', title: '同名任务', lastSeq: 9 },
    ]);
    await expect(h.engine.locate('s-1')).resolves.toBe(false);
    expect(h.updateBinding).not.toHaveBeenCalled();
  });

  it('delegationId 精确匹配多条 → 取 lastSeq 最大', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-a', delegationId: 'd-1', title: '甲', lastSeq: 2 },
      { sessionId: 'rs-b', delegationId: 'd-1', title: '乙', lastSeq: 7 },
    ]);
    await expect(h.engine.locate('s-1')).resolves.toBe(true);
    expect(h.updateBinding).toHaveBeenCalledWith('s-1', { remoteSessionId: 'rs-b' });
  });

  it('任务 delegationId 为 null → 跳过精确匹配、按标题匹配', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: null, title: '任务标题' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-a', delegationId: null, title: '别的', lastSeq: 50 },
      { sessionId: 'rs-b', delegationId: null, title: '任务标题', lastSeq: 1 },
    ]);
    await expect(h.engine.locate('s-1')).resolves.toBe(true);
    expect(h.updateBinding).toHaveBeenCalledWith('s-1', { remoteSessionId: 'rs-b' });
  });

  // 验收缺陷 D4：标题兜底只在「没有委派 id 的手工委派」上成立，且恰好一个候选——两条同名分不出
  it('任务 delegationId 为 null、标题相同的有两条 → 分不出是哪条，不绑', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: null, title: '任务标题' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-a', delegationId: null, title: '任务标题', lastSeq: 3 },
      { sessionId: 'rs-b', delegationId: null, title: '任务标题', lastSeq: 9 },
    ]);
    await expect(h.engine.locate('s-1')).resolves.toBe(false);
    expect(h.updateBinding).not.toHaveBeenCalled();
  });

  it('都没有匹配 → 不写绑定、返回 false', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-a', delegationId: 'd-2', title: '别的', lastSeq: 1 },
    ]);
    await expect(h.engine.locate('s-1')).resolves.toBe(false);
    expect(h.updateBinding).not.toHaveBeenCalled();
  });

  // Task 11a 评审 E5：无候选时此前静默返回 false——加一条留痕（清单行数、是否已知委派 id、
  // 对端节点 id），Task 12 在真实拓扑里验「打开即定位」时才有痕迹；不带标题与正文。
  // 整分支终审修复波 S2：留痕从 debug 改成 info 并按会话去重——logger 的 file transport 与
  // production console 恒 info，debug 在打包产物里落不进 main.log，而未定位绑定是 D1 / D2 /
  // 平行草稿那类问题唯一的现场；onHubOnline / onNodeOnline / onGroupChanged 反复触发只记一条。
  const noMatchInfos = (): Array<[string, Record<string, unknown>]> =>
    vi
      .mocked(logger.info)
      .mock.calls.filter(([, meta]) => (meta as { code?: string } | undefined)?.code === 'locate_no_match') as Array<
      [string, Record<string, unknown>]
    >;

  it('已知委派 id、清单里没有匹配 → 记一条 info（code / rows / hasDelegationId / nodeId），不带任务标题与会话标题', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-a', delegationId: 'd-2', title: '别的任务', lastSeq: 1 },
      // 同名但委派 id 对不上——D4 之后不按标题兜底
      { sessionId: 'rs-b', delegationId: null, title: '任务标题', lastSeq: 2 },
    ]);
    await expect(h.engine.locate('s-1')).resolves.toBe(false);

    // 修复前：debug 一条、info 零条 → toHaveLength(1) 红
    expect(noMatchInfos()).toHaveLength(1);
    expect(noMatchInfos()[0]![0]).toContain('没有匹配的会话');
    expect(noMatchInfos()[0]![1]).toEqual({
      sessionId: 's-1',
      code: 'locate_no_match',
      nodeId: 'node-a',
      rows: 2,
      hasDelegationId: true,
    });
    expect(JSON.stringify(noMatchInfos()[0]![1])).not.toContain('任务标题');
    expect(JSON.stringify(noMatchInfos()[0]![1])).not.toContain('别的任务');
    // 不再是 debug（生产日志里落不进 main.log）
    expect(vi.mocked(logger.debug).mock.calls.filter(([msg]) => String(msg).includes('没有匹配'))).toHaveLength(0);
  });

  it('没有委派 id、同名会话不止一条 → 同样记一条 info，hasDelegationId 为 false', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: null, title: '手工委派' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-a', delegationId: null, title: '手工委派', lastSeq: 1 },
      { sessionId: 'rs-b', delegationId: null, title: '手工委派', lastSeq: 2 },
    ]);
    await expect(h.engine.locate('s-1')).resolves.toBe(false);
    expect(noMatchInfos()).toHaveLength(1);
    expect(noMatchInfos()[0]![1]).toEqual({
      sessionId: 's-1',
      code: 'locate_no_match',
      nodeId: 'node-a',
      rows: 2,
      hasDelegationId: false,
    });
  });

  // S2：按会话去重（桶 locate_no_match，与 logFailureOnce 同一套机制）。真实拓扑里 hub 上线 /
  // 节点上线 / 组变更事件会反复触发补查，不去重就是每次事件一条。
  it('同一会话反复定位无候选（直接三次 + hub 上线 / 节点上线 / 组变更触发的补查）→ 恰一条 info；随后成功同步一轮 → 再无候选时能再记一条', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    h.listPeerSessions.mockResolvedValue([
      { sessionId: 'rs-a', delegationId: 'd-2', title: '别的任务', lastSeq: 1 },
    ]);

    for (let attempt = 1; attempt <= 3; attempt++) {
      await expect(h.engine.locate('s-1')).resolves.toBe(false);
    }
    // 修复前（每记一条）：到这里已有 3 条
    expect(noMatchInfos()).toHaveLength(1);

    // 事件触发的自动补查（handleUnlocated → locate）同样不重复留痕
    h.engine.onHubOnline();
    await drain();
    h.engine.onNodeOnline('node-a');
    await drain();
    h.engine.onGroupChanged();
    await drain();
    expect(h.listPeerSessions.mock.calls.length).toBeGreaterThanOrEqual(4); // 补查确实发生了
    expect(noMatchInfos()).toHaveLength(1);

    // 之后定位成功、同步一轮全部成功 → 桶清掉
    h.listPeerSessions.mockResolvedValue([
      { sessionId: 'rs-1', delegationId: 'd-1', title: '任务标题', lastSeq: 1 },
    ]);
    await expect(h.engine.locate('s-1')).resolves.toBe(true);
    h.hubRequest.mockResolvedValue(makePage([5], { hasMore: false }));
    await h.engine.syncForward('s-1');
    expect(noMatchInfos()).toHaveLength(1);

    // 绑定又回到未定位（如打回后换会话前的那一拍——夹具直接把绑定行改回未定位）→ 再无候选 → 再记一条
    h.listPeerSessions.mockResolvedValue([
      { sessionId: 'rs-a', delegationId: 'd-2', title: '别的任务', lastSeq: 1 },
    ]);
    h.bindings.set('s-1', { ...h.bindings.get('s-1')!, remoteSessionId: null });
    await expect(h.engine.locate('s-1')).resolves.toBe(false);
    expect(noMatchInfos()).toHaveLength(2);
  });

  it('换对端会话也清桶（onProgress 的换会话分支）：无候选留痕 → 进度拍绑上 → 再换会话 → 下一次无候选能再记一条', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskSessions: { 'T-1': 's-1' },
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    h.listPeerSessions.mockResolvedValue([]);
    await expect(h.engine.locate('s-1')).resolves.toBe(false);
    expect(noMatchInfos()).toHaveLength(1);

    // 进度拍把对端会话绑上（未定位分支不清桶）……
    await h.engine.onProgress('T-1', 'rs-x');
    expect(h.bindings.get('s-1')?.remoteSessionId).toBe('rs-x');
    // ……之后又换了对端会话（打回后的新一轮执行）：换会话分支清桶
    await h.engine.onProgress('T-1', 'rs-9');
    // 绑定行又回到未定位（夹具直接改）→ 再无候选
    h.bindings.set('s-1', { ...h.bindings.get('s-1')!, remoteSessionId: null });
    await expect(h.engine.locate('s-1')).resolves.toBe(false);
    // 变异（换会话分支不清 lastFailureCode）：桶仍是 locate_no_match → 这一条被吞 → 仍 1 → 红
    expect(noMatchInfos()).toHaveLength(2);
  });

  it('对照：清单里有匹配（绑上了）→ 不记这条 info；离线 / 无任务等更早的返回也不记', async () => {
    const located = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    located.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-a', delegationId: 'd-1', title: '任务标题', lastSeq: 1 },
    ]);
    await expect(located.engine.locate('s-1')).resolves.toBe(true);
    expect(noMatchInfos()).toHaveLength(0);

    vi.mocked(logger.info).mockClear();
    const offline = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    offline.setHubState('disconnected');
    await expect(offline.engine.locate('s-1')).resolves.toBe(false);
    expect(noMatchInfos()).toHaveLength(0);
  });

  it('listPeerSessions 抛错 → 记 warn、不抛、返回 false（日志含会话 id 与节点 id）', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    h.listPeerSessions.mockRejectedValueOnce(new Error('连接被重置'));
    await expect(h.engine.locate('s-1')).resolves.toBe(false);
    expect(h.updateBinding).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('清单'),
      expect.objectContaining({ sessionId: 's-1', nodeId: 'node-a' }),
    );
  });

  it('任务标题为空串 → 不按标题兜底', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-empty-title', delegationId: 'd-other', title: '', lastSeq: 99 },
    ]);
    await expect(h.engine.locate('s-1')).resolves.toBe(false);
    expect(h.updateBinding).not.toHaveBeenCalled();
  });

  it.each([
    ['hub 不在线', (h: Harness) => h.setHubState('disconnected')],
    ['对端离线', (h: Harness) => h.onlineNodes.delete('node-a')],
  ] as Array<[string, (h: Harness) => void]>)(
    '%s → 不发请求、返回 false',
    async (_label, mutate) => {
      const h = createHarness({
        bindings: [makeBinding({ remoteSessionId: null })],
        taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
      });
      mutate(h);
      await expect(h.engine.locate('s-1')).resolves.toBe(false);
      expect(h.listPeerSessions).not.toHaveBeenCalled();
      expect(h.updateBinding).not.toHaveBeenCalled();
    },
  );

  it('任务不存在（taskOfSession 回 null）→ 不补查、返回 false', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null })],
    });
    await expect(h.engine.locate('s-1')).resolves.toBe(false);
    expect(h.listPeerSessions).not.toHaveBeenCalled();
  });

  it('groupId 为空串 → listPeerSessions 传 groupId: null', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null, groupId: '' })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([]);
    await h.engine.locate('s-1');
    expect(h.listPeerSessions).toHaveBeenCalledWith({
      nodeId: 'node-a',
      workspaceName: 'WS',
      groupId: null,
    });
  });

  it('已定位 → 直接返回 true、不补查', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: 'rs-1' })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    await expect(h.engine.locate('s-1')).resolves.toBe(true);
    expect(h.listPeerSessions).not.toHaveBeenCalled();
  });
});

// 验收缺陷 D2（2026-12-27）：任务在 A 首次打开之前就结束 → 里程碑行已进渲染层 store、不再调
// getMessages（prepare 的唯一入口）→ 没人定位；onViewed(true) 对未定位绑定什么都不做，send 的
// 预检直接抛 notReady。修法：打开即定位（每会话单飞）、控制类操作预检先定位（受 3 秒上限）。
describe('打开即定位与控制前定位（验收缺陷 D2）', () => {
  const UNLOCATED = {
    bindings: [makeBinding({ remoteSessionId: null })],
    taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
  };
  const PEER_ROW: PeerSessionRow = {
    sessionId: 'rs-located',
    delegationId: 'd-1',
    title: '任务标题',
    lastSeq: 3,
  };

  it('onViewed(true) 对未定位绑定发起 locate：拉对端清单、写绑定、同步一轮并挂计时器', async () => {
    const h = createHarness(UNLOCATED);
    h.listPeerSessions.mockResolvedValueOnce([PEER_ROW]);
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));

    h.engine.onViewed('s-1', true);
    await drain();

    expect(h.listPeerSessions).toHaveBeenCalledTimes(1);
    expect(h.updateBinding).toHaveBeenCalledWith('s-1', { remoteSessionId: 'rs-located' });
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.hubRequest.mock.calls[0]![0]).toBe('session.events');
    expect((h.hubRequest.mock.calls[0]![1] as { sessionId: string }).sessionId).toBe(
      'rs-located',
    );
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.ms).toBe(REMOTE_POLL_MS);
    expect(h.timers[0]!.cleared).toBe(false);
  });

  it('onViewed(true) 未定位、清单里没有匹配 → 不发 session.events、不挂计时器、不抛', async () => {
    const h = createHarness(UNLOCATED);
    expect(() => h.engine.onViewed('s-1', true)).not.toThrow();
    await drain();
    expect(h.listPeerSessions).toHaveBeenCalledTimes(1);
    expect(h.updateBinding).not.toHaveBeenCalled();
    expect(h.hubRequest).not.toHaveBeenCalled();
    expect(h.timers).toHaveLength(0);
  });

  it.each([
    ['hub 不在线', (h: Harness) => h.setHubState('disconnected')],
    ['对端离线', (h: Harness) => h.onlineNodes.delete('node-a')],
  ] as Array<[string, (h: Harness) => void]>)(
    'onViewed(true) 未定位、%s → 不拉清单（上线事件到达时再补查）',
    async (_label, mutate) => {
      const h = createHarness(UNLOCATED);
      mutate(h);
      h.engine.onViewed('s-1', true);
      await drain();
      expect(h.listPeerSessions).not.toHaveBeenCalled();
      expect(h.timers).toHaveLength(0);
    },
  );

  it('查看中、定位完成前切走 → 定位照常落绑定，但不挂计时器、不同步', async () => {
    const h = createHarness(UNLOCATED);
    const list = deferred<PeerSessionRow[]>();
    h.listPeerSessions.mockReturnValueOnce(list.promise);

    h.engine.onViewed('s-1', true);
    h.engine.onViewed('s-1', false);
    list.resolve([PEER_ROW]);
    await drain();

    expect(h.updateBinding).toHaveBeenCalledWith('s-1', { remoteSessionId: 'rs-located' });
    expect(h.hubRequest).not.toHaveBeenCalled();
    expect(h.timers).toHaveLength(0);
  });

  it('locate 每会话单飞：onViewed(true) 两次 + prepare 同时要定位 → 清单只拉一次、绑定只写一次、只同步一轮', async () => {
    const h = createHarness(UNLOCATED);
    const list = deferred<PeerSessionRow[]>();
    h.listPeerSessions.mockReturnValueOnce(list.promise);
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));

    h.engine.onViewed('s-1', true);
    const prepared = h.engine.prepare('s-1');
    h.engine.onViewed('s-1', true);
    await drain();
    expect(h.listPeerSessions).toHaveBeenCalledTimes(1);

    list.resolve([PEER_ROW]);
    await prepared;
    await drain();

    expect(
      h.updateBinding.mock.calls.filter(([, patch]) => patch.remoteSessionId === 'rs-located'),
    ).toHaveLength(1);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    // 轮询计时器恰一个且在挂；prepare 的 3 秒上限计时器随 prepare 返回已摘
    const pollTimers = h.timers.filter((t) => t.ms === REMOTE_POLL_MS);
    expect(pollTimers).toHaveLength(1);
    expect(pollTimers[0]!.cleared).toBe(false);
    expect(h.timers.filter((t) => t.ms === REMOTE_PREPARE_TIMEOUT_MS).every((t) => t.cleared)).toBe(true);
  });

  it('send 预检：未定位 → 先 locate；定位成功后照常发 session.send（对端会话 id 取定位结果）', async () => {
    const h = createHarness(UNLOCATED);
    h.listPeerSessions.mockResolvedValueOnce([PEER_ROW]);
    h.hubRequest.mockResolvedValueOnce({ accepted: true, mode: 'turn' });

    await expect(h.engine.send('s-1', '你好')).resolves.toEqual({ mode: 'turn' });

    expect(h.listPeerSessions).toHaveBeenCalledTimes(1);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.hubRequest.mock.calls[0]![0]).toBe('session.send');
    expect(h.hubRequest.mock.calls[0]![1]).toMatchObject({
      sessionId: 'rs-located',
      body: '你好',
    });
    expect(h.insertOwnMessage).toHaveBeenCalledTimes(1);
  });

  it('stop 预检：未定位 → 先 locate；成功后照常发 session.stop', async () => {
    const h = createHarness(UNLOCATED);
    h.listPeerSessions.mockResolvedValueOnce([PEER_ROW]);
    h.hubRequest.mockResolvedValueOnce({ ok: true });

    await expect(h.engine.stop('s-1')).resolves.toBeUndefined();

    expect(h.listPeerSessions).toHaveBeenCalledTimes(1);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.hubRequest.mock.calls[0]![0]).toBe('session.stop');
    expect((h.hubRequest.mock.calls[0]![1] as { sessionId: string }).sessionId).toBe(
      'rs-located',
    );
  });

  it('send 预检：未定位且清单悬着 → 到 3 秒上限（prepare 同款）抛 notReady；清单事后到达只完成定位、这次发送不补发', async () => {
    const h = createHarness(UNLOCATED);
    const list = deferred<PeerSessionRow[]>();
    h.listPeerSessions.mockReturnValueOnce(list.promise);

    const sending = h.engine.send('s-1', '你好');
    // 先挂一个兜底的拒绝处理器：下面若在前置断言处先红，这次发送的拒绝不会变成进程级未处理事件
    sending.catch(() => {});
    await drain();
    expect(h.listPeerSessions).toHaveBeenCalledTimes(1);
    const capTimer = h.timers.find((t) => t.ms === REMOTE_PREPARE_TIMEOUT_MS);
    expect(capTimer).toBeDefined();

    capTimer?.fn(); // 3 秒到点
    await expect(sending).rejects.toThrow(REMOTE_SESSION_ERROR_TEXT.notReady);
    expect(h.hubRequest).not.toHaveBeenCalled();
    expect(h.insertOwnMessage).not.toHaveBeenCalled();

    // 定位在后台照常收尾（绑定写上了），但这次发送已经拒绝、不补发
    list.resolve([PEER_ROW]);
    await drain();
    expect(h.updateBinding).toHaveBeenCalledWith('s-1', { remoteSessionId: 'rs-located' });
    expect(h.hubRequest).not.toHaveBeenCalled();
    expect(h.insertOwnMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['hub 不在线', (h: Harness) => h.setHubState('disconnected')],
    ['对端离线', (h: Harness) => h.onlineNodes.delete('node-a')],
  ] as Array<[string, (h: Harness) => void]>)(
    'send 预检：未定位且 %s → 离线文案（定位必失败，先说离线）、不拉清单',
    async (_label, mutate) => {
      const h = createHarness(UNLOCATED);
      mutate(h);
      await expect(h.engine.send('s-1', '你好')).rejects.toThrow(
        REMOTE_SESSION_ERROR_TEXT.offline,
      );
      expect(h.listPeerSessions).not.toHaveBeenCalled();
      expect(h.timers).toHaveLength(0);
    },
  );

  // Task 11a 评审 E1：precheckControl 新增的 `await locate` 没接拒绝——locateInner 写绑定的
  // updateBinding 在 try 之外，对端会话 id 撞 UNIQUE（session_remote_bindings.remote_session_id）
  // 时 rejection 原样穿到 send / stop、落到输入框上方。契约：定位失败回 notReady 人话、
  // 原始报错只进日志（按（会话, code）只记一次）、不发请求、不落库。
  it.each([
    ['send', (h: Harness) => h.engine.send('s-1', '你好')],
    ['stop', (h: Harness) => h.engine.stop('s-1')],
  ] as Array<[string, (h: Harness) => Promise<unknown>]>)(
    '%s 预检：定位写绑定抛错（remote_session_id 撞 UNIQUE）→ 回 notReady 人话、记一条 locate_failed warn；原始报错不外溢、不发请求不落库',
    async (_label, act) => {
      const h = createHarness(UNLOCATED);
      h.listPeerSessions.mockResolvedValueOnce([PEER_ROW]);
      h.updateBinding.mockImplementationOnce(() => {
        throw new Error('UNIQUE constraint failed: session_remote_bindings.remote_session_id');
      });

      const rejection = await act(h).then(
        () => null,
        (err: unknown) => err as Error,
      );

      // 修复前：rejection 的 message 是「UNIQUE constraint failed: …」→ 两条断言都红
      expect(rejection).toBeInstanceOf(Error);
      expect(rejection!.message).toBe(REMOTE_SESSION_ERROR_TEXT.notReady);
      expect(rejection!.message).not.toContain('UNIQUE');
      expect(h.hubRequest).not.toHaveBeenCalled();
      expect(h.insertOwnMessage).not.toHaveBeenCalled();

      const locateWarns = vi
        .mocked(logger.warn)
        .mock.calls.filter(([, meta]) => (meta as { code?: string } | undefined)?.code === 'locate_failed');
      expect(locateWarns).toHaveLength(1);
      expect(locateWarns[0]![1]).toMatchObject({
        sessionId: 's-1',
        code: 'locate_failed',
        nodeId: 'node-a',
        error: 'UNIQUE constraint failed: session_remote_bindings.remote_session_id',
      });
      // 定位的 3 秒上限计时器随手摘掉（没有还挂着的）
      expect(h.timers).toHaveLength(1);
      expect(h.timers[0]!.cleared).toBe(true);
    },
  );

  // Task 11b 评审 F3：控制前补查的 locate 失败与自动补查（handleUnlocated）共用 locate_failed 桶——
  // 未定位的绑定跑不成完整同步轮、桶不会被清，自动补查失败过一次之后，发言前的补查再失败就
  // 不留日志。改法：控制前补查单独一个桶。两次失败各留一条；同一桶内仍只记一次。
  it('自动补查失败一次之后，发言前的补查再失败 → 各留一条 locate_failed 日志（分开的桶）；同一桶内不重复', async () => {
    const h = createHarness(UNLOCATED);
    h.listPeerSessions.mockResolvedValue([PEER_ROW]);
    const uniqueError = new Error('UNIQUE constraint failed: session_remote_bindings.remote_session_id');
    h.updateBinding.mockImplementation(() => {
      throw uniqueError;
    });
    const locateWarns = (): Array<[string, Record<string, unknown>]> =>
      vi
        .mocked(logger.warn)
        .mock.calls.filter(([, meta]) => (meta as { code?: string } | undefined)?.code === 'locate_failed') as Array<
          [string, Record<string, unknown>]
        >;

    // 自动补查：打开未定位的绑定 → handleUnlocated → locate 写绑定抛错
    h.engine.onViewed('s-1', true);
    await drain();
    expect(locateWarns()).toHaveLength(1);
    expect(locateWarns()[0]![0]).toContain('自动补查');

    // 控制前补查失败：修复前与自动补查同桶 → 不留日志 → toHaveLength(2) 红
    await expect(h.engine.send('s-1', '你好')).rejects.toThrow(REMOTE_SESSION_ERROR_TEXT.notReady);
    expect(locateWarns()).toHaveLength(2);
    expect(locateWarns()[1]![0]).toContain('发言 / 停止前的补查');
    expect(locateWarns()[1]![1]).toMatchObject({
      sessionId: 's-1',
      code: 'locate_failed',
      error: 'UNIQUE constraint failed: session_remote_bindings.remote_session_id',
    });

    // 同一桶内仍只记一次：再失败一次不留第三条
    await expect(h.engine.stop('s-1')).rejects.toThrow(REMOTE_SESSION_ERROR_TEXT.notReady);
    expect(locateWarns()).toHaveLength(2);

    // 桶是分开的：自动补查再失败一次（hub 上线事件触发）→ 桶切回自动补查 → 再记一条
    h.engine.onHubOnline();
    await drain();
    expect(locateWarns()).toHaveLength(3);
    expect(locateWarns()[2]![0]).toContain('自动补查');
  });
});

// 验收缺陷 D5（2026-12-27）：B 退组后 hub 对每次 session.events 回 forbidden、每次记一条 warn
//（约 20 秒 107 条），studio 仍每 500ms 重发。修法：拉事件被拒即摘计时器，直到下一次查看 /
// hub 重连 / 节点上线；失败按（会话, code）只记一次。
describe('被拒即停（验收缺陷 D5）', () => {
  const FORBIDDEN_MESSAGE = '仅该会话所属委派的发起方可访问';
  const forbiddenWarns = (): unknown[][] =>
    vi
      .mocked(logger.warn)
      .mock.calls.filter(([msg]) => String(msg).includes('forbidden'));

  it('session.events 回 forbidden → 摘掉轮询计时器、只记一条 warn；绑定不动（不标 gone）、不复制', async () => {
    const h = createHarness();
    h.hubRequest.mockRejectedValue(new RpcRemoteError('forbidden', FORBIDDEN_MESSAGE));

    h.engine.onViewed('s-1', true);
    await drain();

    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.cleared).toBe(true);
    expect(h.bindings.get('s-1')).toMatchObject({ gone: false, remoteSessionId: 'rs-1' });
    expect(h.replicate).not.toHaveBeenCalled();
    expect(forbiddenWarns()).toHaveLength(1);
    expect(forbiddenWarns()[0]![1]).toMatchObject({ sessionId: 's-1', code: 'forbidden' });
  });

  it.each([
    ['再次查看（onViewed true）', (h: Harness) => h.engine.onViewed('s-1', true)],
    ['hub 重连（onHubOnline）', (h: Harness) => h.engine.onHubOnline()],
    ['节点上线（onNodeOnline）', (h: Harness) => h.engine.onNodeOnline('node-a')],
  ] as Array<[string, (h: Harness) => void]>)(
    '%s → 恢复轮询：重发一次并重挂计时器；仍被拒就再摘、且不再记第二条 warn',
    async (_label, resume) => {
      const h = createHarness();
      h.hubRequest.mockRejectedValue(new RpcRemoteError('forbidden', FORBIDDEN_MESSAGE));
      h.engine.onViewed('s-1', true);
      await drain();
      expect(h.timers[0]!.cleared).toBe(true);

      resume(h);
      await drain();

      expect(h.hubRequest).toHaveBeenCalledTimes(2);
      expect(h.timers).toHaveLength(2);
      expect(h.timers[1]!.ms).toBe(REMOTE_POLL_MS);
      expect(h.timers[1]!.cleared).toBe(true);
      expect(forbiddenWarns()).toHaveLength(1);
    },
  );

  it('摘计时器不动热状态：被拒之后发言成功 → 照常重挂轮询', async () => {
    const h = createHarness();
    h.hubRequest.mockRejectedValueOnce(new RpcRemoteError('forbidden', FORBIDDEN_MESSAGE));
    h.engine.onViewed('s-1', true);
    await drain();
    expect(h.timers[0]!.cleared).toBe(true);

    h.hubRequest.mockResolvedValueOnce({ accepted: true, mode: 'turn' });
    await expect(h.engine.send('s-1', '你好')).resolves.toEqual({ mode: 'turn' });
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1]!.cleared).toBe(false);
  });

  // Task 11a 评审 E2（D5 的恢复触发缺口）：hub 的 group.changed 只桥给 renderer——对端退组后
  // 再入组、用户一直看着时，不触发 onViewed / hub 重连 / 节点上线，也没有发言；此时只有进度拍
  // 能把它叫醒。同会话 id 的进度拍此前直接早退，会话冻住直到切走再切回。
  //
  // Task 11b 评审 F1（最小间隔）：E2 让每一拍进度都能重挂，而 D5 的典型场景——对端退组但任务
  // 还在产出——进度拍是目标侧 500ms 合并，于是「重挂 → 500ms 后发 → 被拒 → 摘 → 下一拍再重挂」，
  // 约每秒 1–2 次被拒请求、hub 每次记一条 warn。改法：被拒即停的那几个码拒绝时记下被拒时刻；
  // 进度拍触发的重挂只在「距上次被拒 ≥ 10 秒」时才重挂；用户动作（onViewed 切换 / send 预检 /
  // prepare）与 hub / 节点上线事件不受限；成功同步一轮后清掉被拒时刻。
  const REJECT_REARM_GAP_MS = 10_000; // 与导出的 REMOTE_REJECT_REARM_MIN_GAP_MS 同值（「常量」里锁住）

  /** 被拒停轮询的起点：onViewed(true) 的第一轮被 forbidden、计时器已摘（此时请求恰 1 次） */
  async function rejectedAndViewed(h: Harness): Promise<void> {
    h.hubRequest.mockRejectedValueOnce(new RpcRemoteError('forbidden', FORBIDDEN_MESSAGE));
    h.engine.onViewed('s-1', true);
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.cleared).toBe(true);
  }

  it('被拒停轮询后，满 10 秒的同会话 id 进度拍到达 → 重挂轮询计时器（不写绑定、不再记 warn）', async () => {
    const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
    await rejectedAndViewed(h);

    // 对端重新入组后 hub 恢复放行；被拒满 10 秒后的进度拍带着同一个对端会话 id（缺省夹具即 rs-1）到达
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));
    h.setClock(REJECT_REARM_GAP_MS);
    await h.engine.onProgress('T-1', 'rs-1');

    // E2 修复前：同会话 id 直接早退、计时器不重挂 → toHaveLength(2) 红
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1]!.ms).toBe(REMOTE_POLL_MS);
    expect(h.timers[1]!.cleared).toBe(false);
    expect(h.updateBinding).not.toHaveBeenCalled();
    expect(forbiddenWarns()).toHaveLength(1);

    // 重挂之后到点照常拉事件（hub 已放行 → 不再摘）
    h.timers[1]!.fn();
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    expect(h.hubRequest.mock.calls[1]![0]).toBe('session.events');
  });

  it('F1：被拒后 10 秒内的 5 拍进度（每拍后到点）→ 不再发被拒请求（只留被拒那一次）、不重挂、不再记 warn', async () => {
    const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
    await rejectedAndViewed(h);
    h.hubRequest.mockRejectedValue(new RpcRemoteError('forbidden', FORBIDDEN_MESSAGE)); // 之后仍被拒

    for (let second = 1; second <= 5; second++) {
      h.setClock(second * 1000); // 距被拒 1–5 秒
      await h.engine.onProgress('T-1', 'rs-1');
      // 到点：若这一拍重挂了，最新的计时器是活的 → 触发它
      h.timers.find((t) => !t.cleared)?.fn();
      await drain();
    }

    // F1 修复前：每拍「重挂 → 到点 → 被拒 → 摘」→ 6 条计时器、6 次请求
    expect(h.timers).toHaveLength(1);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(forbiddenWarns()).toHaveLength(1);
  });

  it('F1：满 10 秒的下一拍才再发——差 1 毫秒的那拍不重挂；满 10 秒的那拍重挂 → 到点再发一次，仍被拒就再摘并刷新被拒时刻', async () => {
    const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
    await rejectedAndViewed(h);
    h.hubRequest.mockRejectedValue(new RpcRemoteError('forbidden', FORBIDDEN_MESSAGE));

    h.setClock(REJECT_REARM_GAP_MS - 1);
    await h.engine.onProgress('T-1', 'rs-1');
    expect(h.timers).toHaveLength(1);

    h.setClock(REJECT_REARM_GAP_MS);
    await h.engine.onProgress('T-1', 'rs-1');
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1]!.cleared).toBe(false);
    h.timers[1]!.fn();
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    expect(h.timers[1]!.cleared).toBe(true);

    // 被拒时刻刷新到这一次（第 10 秒）：其后 10 秒内的进度拍又不重挂，要到第 20 秒
    h.setClock(REJECT_REARM_GAP_MS + 9_999);
    await h.engine.onProgress('T-1', 'rs-1');
    expect(h.timers).toHaveLength(2);
    h.setClock(REJECT_REARM_GAP_MS * 2);
    await h.engine.onProgress('T-1', 'rs-1');
    expect(h.timers).toHaveLength(3);
    expect(h.timers[2]!.cleared).toBe(false);
  });

  it('F1：用户切走再切回 → 立即重挂、不受间隔限制（切回即刻同步一轮并重挂计时器；仍被拒就再摘）', async () => {
    const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
    await rejectedAndViewed(h);
    h.hubRequest.mockRejectedValue(new RpcRemoteError('forbidden', FORBIDDEN_MESSAGE));

    h.setClock(1000); // 距被拒 1 秒
    h.engine.onViewed('s-1', false);
    h.engine.onViewed('s-1', true);
    await drain();

    // 变异（用户动作也走间隔判断）：切回时不重挂 → toHaveLength(2) 红
    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1]!.cleared).toBe(true);
  });

  it('F1：同步成功一轮后清掉被拒时刻——其后 10 秒内的进度拍照常重挂（恢复原有节奏）', async () => {
    const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
    await rejectedAndViewed(h);
    const pollTimers = (): TimerEntry[] => h.timers.filter((t) => t.ms === REMOTE_POLL_MS);

    // 成功之前：被拒 0.5 秒后的进度拍不重挂（间隔生效）
    h.setClock(500);
    await h.engine.onProgress('T-1', 'rs-1');
    expect(pollTimers()).toHaveLength(1);

    // 用户动作（首屏 prepare）发起一次同步、不挂轮询计时器（只有随 prepare 返回即摘的 3 秒上限）；
    // hub 已放行 → 同步成功
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));
    h.setClock(1000);
    await h.engine.prepare('s-1');
    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    expect(h.timers.filter((t) => t.ms === REMOTE_PREPARE_TIMEOUT_MS).every((t) => t.cleared)).toBe(true);

    h.setClock(3000);
    await h.engine.onProgress('T-1', 'rs-1');
    // 变异（成功后不清被拒时刻）：距被拒 3 秒 < 10 秒 → 不重挂 → toHaveLength(2) 红
    expect(pollTimers()).toHaveLength(2);
    expect(pollTimers()[1]!.cleared).toBe(false);
  });

  // 整分支终审修复波 S4：换对端会话的分支此前只清 lastRoundSeq / lastFailureCode，没清被拒时刻
  // ——新对端会话从零同步，旧会话的被拒退避没有理由带过去。
  it('S4：被拒后 10 秒内换对端会话 → 被拒时刻已清（换会话后的重挂恰好没挂上时，其后 10 秒内的进度拍照常重挂）', async () => {
    const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
    await rejectedAndViewed(h); // 第 0 毫秒被拒、计时器已摘
    h.setClock(1000);
    // 换对端会话这一次的重挂恰好没挂上（挂计时器抛错——armPollingIfHot 内部兜住、只记 warn）
    h.setTimer.mockImplementationOnce(() => {
      throw new Error('setTimer 失败');
    });
    await h.engine.onProgress('T-1', 'rs-9');
    expect(h.updateBinding).toHaveBeenCalledWith('s-1', expect.objectContaining({ remoteSessionId: 'rs-9' }));
    expect(h.timers).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith('挂轮询失败（忽略）', expect.objectContaining({ sessionId: 's-1' }));

    h.setClock(2000); // 距原被拒 2 秒（< 10 秒最小间隔）
    await h.engine.onProgress('T-1', 'rs-9'); // 同会话 id 的进度拍 → 走被拒间隔判定
    // 变异（换会话分支不补 rejectedAt.delete）：距被拒 2 秒被最小间隔挡住 → 仍 1 条 → 红
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1]!.cleared).toBe(false);
  });

  it('对照：对端会话 id 换了的进度拍是换目标后的首挂——不受间隔限制（被拒 1 秒后也立即重挂）', async () => {
    const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
    await rejectedAndViewed(h);

    h.setClock(1000);
    await h.engine.onProgress('T-1', 'rs-9'); // 打回后的新一轮执行：换了对端会话
    expect(h.updateBinding).toHaveBeenCalledWith(
      's-1',
      expect.objectContaining({ remoteSessionId: 'rs-9', lastRemoteSeq: 0 }),
    );
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1]!.cleared).toBe(false);
  });

  it('对照：轮询仍在挂时同会话 id 的进度拍到达 → 幂等（不重复挂）；没被看着也没发过消息 → 不挂', async () => {
    const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));
    h.engine.onViewed('s-1', true);
    await drain();
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.cleared).toBe(false);

    await h.engine.onProgress('T-1', 'rs-1');
    expect(h.timers).toHaveLength(1);

    const cold = createHarness({ taskSessions: { 'T-1': 's-1' } });
    await cold.engine.onProgress('T-1', 'rs-1');
    expect(cold.timers).toHaveLength(0);
  });

  it('边界：session.send 回 forbidden（子节点不受理发言，与拉事件的授权无关）→ 不摘轮询计时器', async () => {
    const h = createHarness();
    h.hubRequest.mockResolvedValueOnce(makePage([], { hasMore: false }));
    h.engine.onViewed('s-1', true);
    await drain();
    expect(h.timers).toHaveLength(1);

    h.hubRequest.mockRejectedValueOnce(
      new RpcRemoteError('forbidden', '本节点已关闭任务委派接受，不受理远端会话消息'),
    );
    await expect(h.engine.send('s-1', '你好')).rejects.toThrow('不受理远端会话消息');
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.cleared).toBe(false);
  });

  it('对照：其它失败码（node_offline）照旧——计时器保留，下一拍继续', async () => {
    const h = createHarness();
    h.hubRequest.mockRejectedValueOnce(
      new RpcRemoteError('node_offline', '对端节点不在线'),
    );
    h.engine.onViewed('s-1', true);
    await drain();
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.cleared).toBe(false);
  });

  // Task 11a 评审 E3（D6 的兄弟情形）：自身 1.15、hub 或对端过旧时 session.events 必被拒——
  //   node_unsupported：hub 的目标版本门（对端协议 < 1.15，不转发）
  //   unknown_method：hub 不认识 session.*（hub 自身 < 1.15——分发层对未注册方法的默认回应）
  //   unsupported_method：hub 判调用方协议过旧（自身 1.15 时到不了，一并认下）
  // D5 分支此前只认 forbidden → 仍每 500ms 发一次、hub 每次记一条 warn。
  it.each(['node_unsupported', 'unknown_method', 'unsupported_method'])(
    'session.events 回 %s（hub / 对端版本过旧）→ 同 forbidden：摘掉轮询计时器、只记一条 warn；绑定不动',
    async (code) => {
      const h = createHarness();
      h.hubRequest.mockRejectedValue(new RpcRemoteError(code, '协议过旧'));
      h.engine.onViewed('s-1', true);
      await drain();

      // 修复前：分支只认 forbidden → 落进普通失败分支，计时器不清（cleared 断言红）
      expect(h.hubRequest).toHaveBeenCalledTimes(1);
      expect(h.timers).toHaveLength(1);
      expect(h.timers[0]!.cleared).toBe(true);
      expect(h.bindings.get('s-1')).toMatchObject({ gone: false, remoteSessionId: 'rs-1' });
      expect(h.replicate).not.toHaveBeenCalled();
      const codeWarns = (): unknown[][] =>
        vi.mocked(logger.warn).mock.calls.filter(
          ([, meta]) => (meta as { code?: string } | undefined)?.code === code,
        );
      expect(codeWarns()).toHaveLength(1);
      expect(codeWarns()[0]![1]).toMatchObject({ sessionId: 's-1', nodeId: 'node-a', remoteSessionId: 'rs-1' });

      // 恢复入口照旧（再次查看）：重发一次并重挂计时器；仍被拒就再摘、不再记第二条 warn
      h.engine.onViewed('s-1', true);
      await drain();
      expect(h.hubRequest).toHaveBeenCalledTimes(2);
      expect(h.timers).toHaveLength(2);
      expect(h.timers[1]!.cleared).toBe(true);
      expect(codeWarns()).toHaveLength(1);
    },
  );
});

// 复验残留 D5（hub 1.15 Task 13）：「被拒即停」之后的重挂此前只靠进度拍 / 再次查看 / hub
// 重连 / 节点上线 / 发言成功。对端退组期间任务跑完、之后才重新入组时没有进度拍——轮询不
// 自动恢复，界面停在过时的「执行中」，直到用户切走再切回。hub 的 group.changed 此前只桥给
// renderer；现在接到引擎（onGroupChanged）：被拒退避中的绑定立即重挂（与 hub / 节点上线
// 事件同口径，不受进度拍的 10 秒最小间隔限制），未定位的绑定补查一次。
describe('onGroupChanged（复验残留 D5：组变更接到引擎）', () => {
  const FORBIDDEN_MESSAGE = '仅该会话所属委派的发起方可访问';

  /** 被拒停轮询的起点：onViewed(true) 的第一轮被 forbidden、计时器已摘（此时请求恰 1 次） */
  async function startRejected(h: Harness): Promise<void> {
    h.hubRequest.mockRejectedValueOnce(new RpcRemoteError('forbidden', FORBIDDEN_MESSAGE));
    h.engine.onViewed('s-1', true);
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.cleared).toBe(true);
  }

  it('被拒退避中收到组变更 → 立即重挂轮询计时器（被拒 1 秒内也重挂——同刻的进度拍不重挂）；不写绑定、不再记 warn；到点后照常同步', async () => {
    const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
    await startRejected(h);
    // 对端重新入组后 hub 恢复放行
    h.hubRequest.mockResolvedValue(makePage([5], { hasMore: false }));
    const warnsAfterRejection = vi.mocked(logger.warn).mock.calls.length;

    // 对照（F1）：距被拒 1 秒的进度拍不重挂
    h.setClock(1000);
    await h.engine.onProgress('T-1', 'rs-1');
    expect(h.timers).toHaveLength(1);

    h.engine.onGroupChanged();

    // 修复前：引擎没有这个入口（组变更只桥给 renderer）→ 计时器不重挂 → toHaveLength(2) 红
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1]!.ms).toBe(REMOTE_POLL_MS);
    expect(h.timers[1]!.cleared).toBe(false);
    expect(h.updateBinding).not.toHaveBeenCalled();
    expect(h.bindings.get('s-1')).toMatchObject({ gone: false, remoteSessionId: 'rs-1' });
    expect(vi.mocked(logger.warn).mock.calls.length).toBe(warnsAfterRejection);

    // 到点：hub 已放行 → 同步成功、游标推进、计时器保留
    h.timers[1]!.fn();
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    expect(h.hubRequest.mock.calls[1]![0]).toBe('session.events');
    expect(h.timers[1]!.cleared).toBe(false);
    expect(h.bindings.get('s-1')!.lastRemoteSeq).toBe(5);
  });

  it('到点仍被拒（组变更与这个绑定无关）→ 再摘计时器并刷新被拒时刻——不比进度拍路径多发请求', async () => {
    const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
    await startRejected(h);
    h.hubRequest.mockRejectedValue(new RpcRemoteError('forbidden', FORBIDDEN_MESSAGE));

    h.setClock(1000);
    h.engine.onGroupChanged();
    h.timers[1]!.fn();
    await drain();

    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    expect(h.timers[1]!.cleared).toBe(true);
    // 被拒时刻刷新到这一次：其后 10 秒内的进度拍不重挂
    h.setClock(9_999);
    await h.engine.onProgress('T-1', 'rs-1');
    expect(h.timers).toHaveLength(2);
  });

  it('组变更清掉被拒时刻：重挂恰好没挂上（读绑定行抛错）时，其后 10 秒内的进度拍照常重挂', async () => {
    const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
    await startRejected(h);

    h.setClock(1000);
    // 组变更这一下挂计时器失败（armPollingIfHot 内部兜住、只记 warn）——计时器不在，
    // 被拒时刻若没清掉，下面 10 秒内的进度拍仍会被最小间隔挡住
    h.getBinding.mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    h.engine.onGroupChanged();
    expect(h.timers).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith('挂轮询失败（忽略）', expect.objectContaining({ sessionId: 's-1' }));

    await h.engine.onProgress('T-1', 'rs-1');

    // 变异（onGroupChanged 不清被拒时刻）：距被拒 1 秒 < 10 秒 → 不重挂 → toHaveLength(2) 红
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1]!.cleared).toBe(false);
  });

  it('未定位且未 gone 的绑定：补查一次对端清单 → 绑上；gone 的绑定不动；没被看着的不同步', async () => {
    const h = createHarness({
      bindings: [
        makeBinding({ sessionId: 's-u', remoteSessionId: null }),
        // gone 且未定位：引擎自己走不出这个状态（gone 只在已定位的轮里置、换对端会话时清）——
        // 这里是防御态，接口承诺「未定位**且未 gone**的绑定才补查」
        makeBinding({ sessionId: 's-g', remoteSessionId: null, gone: true }),
      ],
      taskBySession: {
        's-u': { delegationId: 'd-u', title: '未定位' },
        's-g': { delegationId: 'd-g', title: 'gone 的绑定' },
      },
    });
    h.listPeerSessions.mockResolvedValue([
      { sessionId: 'rs-u', delegationId: 'd-u', title: '未定位', lastSeq: 3 },
    ]);

    h.engine.onGroupChanged();
    await drain();

    expect(h.listPeerSessions).toHaveBeenCalledTimes(1);
    expect(h.listPeerSessions).toHaveBeenCalledWith({ nodeId: 'node-a', workspaceName: 'WS', groupId: 'g-1' });
    expect(h.updateBinding).toHaveBeenCalledTimes(1);
    expect(h.updateBinding).toHaveBeenCalledWith('s-u', { remoteSessionId: 'rs-u' });
    // gone 的绑定：不补查、不改
    expect(h.bindings.get('s-g')).toMatchObject({ remoteSessionId: null, gone: true });
    // 没被看着、也没发过消息 → 不挂计时器、不发 session.events
    expect(h.timers).toHaveLength(0);
    expect(h.hubRequest).not.toHaveBeenCalled();
  });

  it('对照：没被拒、计时器在挂的绑定 → 幂等（不重复挂、不发请求）；对端离线的未定位绑定不补查', async () => {
    const h = createHarness({
      bindings: [makeBinding(), makeBinding({ sessionId: 's-u2', remoteSessionId: null, nodeId: 'node-b' })],
      onlineNodes: ['node-a'],
      taskBySession: { 's-u2': { delegationId: 'd-2', title: '离线对端' } },
    });
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));
    h.engine.onViewed('s-1', true);
    await drain();
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.cleared).toBe(false);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);

    h.engine.onGroupChanged();
    await drain();

    expect(h.timers).toHaveLength(1);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.listPeerSessions).not.toHaveBeenCalled();
  });

  it('被拒时刻还在、计时器已重挂的绑定也走到被拒分支 → 幂等：不重复挂、不摘在挂的、不多发请求', async () => {
    // 被拒时刻要到一轮同步全部成功才清：再次查看已经重挂计时器，而这一轮以非「被拒即停」
    // 的码失败（node_offline——计时器保留）→ 计时器在挂、rejectedAt 仍在。onGroupChanged
    // 会进它的被拒分支，行为靠 armPollingIfHot 的「计时器在挂」幂等兜住（不是「这种绑定
    // 不会走到这里」）
    const h = createHarness();
    await startRejected(h);
    h.hubRequest.mockRejectedValueOnce(new RpcRemoteError('node_offline', '对端节点不在线'));
    h.engine.onViewed('s-1', true); // 再次查看：重挂计时器 + 同步一轮（以 node_offline 失败）
    await drain();
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1]!.cleared).toBe(false);
    expect(h.hubRequest).toHaveBeenCalledTimes(2);

    h.hubRequest.mockResolvedValue(makePage([3], { hasMore: false })); // 之后 hub 恢复
    h.engine.onGroupChanged();

    expect(h.timers).toHaveLength(2); // 没有第三条计时器
    expect(h.timers[1]!.cleared).toBe(false); // 在挂的没被摘掉
    expect(h.hubRequest).toHaveBeenCalledTimes(2); // 没有多发请求——到点由在挂的计时器发

    h.timers[1]!.fn();
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(3);
    expect(h.bindings.get('s-1')!.lastRemoteSeq).toBe(3);
  });

  it('入口形状与 onHubOnline / onNodeOnline 同形：同步返回 undefined（hub 事件分发里的同步钩子，不产生需要接住的 rejection）', () => {
    const h = createHarness();
    expect(h.engine.onGroupChanged()).toBeUndefined();
  });

  // 整分支终审修复波 S5：按组过滤。group.changed 带着组 id——此前对全部未定位绑定各发一次
  // view.sessions（别的组的成员变动与这个绑定无关），被拒退避中的绑定也是来一次组变更就重挂一次。
  // 事件带 groupId → 只处理绑定行 groupId 相同的绑定；不带（异形载荷 / 旧调用方）→ 维持处理全部。
  describe('S5：按组过滤', () => {
    /** 两个未定位绑定分属不同组、对端各自在线 */
    function twoGroups(): Harness {
      const h = createHarness({
        bindings: [
          makeBinding({ sessionId: 's-a', remoteSessionId: null, groupId: 'g-a', nodeId: 'node-a' }),
          makeBinding({ sessionId: 's-b', remoteSessionId: null, groupId: 'g-b', nodeId: 'node-b' }),
        ],
        onlineNodes: ['node-a', 'node-b'],
        taskBySession: {
          's-a': { delegationId: 'd-a', title: '任务甲' },
          's-b': { delegationId: 'd-b', title: '任务乙' },
        },
      });
      h.listPeerSessions.mockResolvedValue([]);
      return h;
    }
    const queriedGroups = (h: Harness): string[] =>
      h.listPeerSessions.mock.calls.map(([input]) => input.groupId ?? '').sort();

    it('组 A 变更 → 只有 A 的绑定发 view.sessions；事件不带 groupId → 两个都发', async () => {
      const grouped = twoGroups();
      grouped.engine.onGroupChanged('g-a');
      await drain();
      // 修复前：全部未定位绑定各发一次 → 2 次
      expect(grouped.listPeerSessions).toHaveBeenCalledTimes(1);
      expect(queriedGroups(grouped)).toEqual(['g-a']);
      expect(grouped.bindings.get('s-b')?.remoteSessionId).toBeNull();

      const ungrouped = twoGroups();
      ungrouped.engine.onGroupChanged();
      await drain();
      expect(ungrouped.listPeerSessions).toHaveBeenCalledTimes(2);
      expect(queriedGroups(ungrouped)).toEqual(['g-a', 'g-b']);
    });

    it('已定位且被拒退避中的绑定同样按组过滤：别的组的变更不重挂；本组的变更才重挂', async () => {
      const h = createHarness({ taskSessions: { 'T-1': 's-1' } }); // 缺省绑定在 g-1
      await startRejected(h);

      h.engine.onGroupChanged('g-other');
      expect(h.timers).toHaveLength(1); // 别的组的变更：不重挂

      h.engine.onGroupChanged('g-1');
      expect(h.timers).toHaveLength(2); // 本组的变更：立即重挂
      expect(h.timers[1]!.cleared).toBe(false);
    });

    it('事件不带 groupId（异形载荷）→ 被拒退避中的绑定照旧重挂（维持处理全部）', async () => {
      const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
      await startRejected(h);
      h.engine.onGroupChanged(undefined);
      expect(h.timers).toHaveLength(2);
    });
  });
});

// 验收缺陷 D6（2026-12-27）：协议包 pin 在 1.14 的 studio 接 hub 1.15 时，引擎仍每 500ms 发一次
// 必被拒的 session.events。修法：session.* 发出前按自身协议版本预检——同步轮直接跳过、
// 不挂计时器，send / stop 回人话。文案钉字面值（不引用实现，免得常量缺失时断言空转）。
// Task 11a 评审 E6：文案改成面向用户的「升级应用」——对最终用户来说「协议包版本」等价于
// 「应用版本」，不带版本号与技术字样。
describe('自身协议版本预检（验收缺陷 D6）', () => {
  const OWN_TOO_OLD_TEXT = '当前 Momo Studio 版本过旧，暂不支持远端会话，请升级应用';
  const OWN_OLD = {
    ownProtoVer: '1.14.0',
    // 夹具里 hub 与对端都是 1.15（缺省）——只有自身旧
  };

  it('自身 1.14：onViewed(true) 的同步轮直接跳过——零 hubRequest、不挂计时器', async () => {
    const h = createHarness(OWN_OLD);
    h.engine.onViewed('s-1', true);
    await drain();
    expect(h.hubRequest).not.toHaveBeenCalled();
    expect(h.timers).toHaveLength(0);
  });

  it('自身 1.14：prepare / markSent / onProgress / hub 与节点上线事件 / 组变更都零 session.*、零轮询计时器', async () => {
    const h = createHarness({ ...OWN_OLD, taskSessions: { 'T-1': 's-1' } });
    await h.engine.prepare('s-1');
    h.engine.markSent('s-1');
    await h.engine.onProgress('T-1', 'rs-9');
    h.engine.onHubOnline();
    h.engine.onNodeOnline('node-a');
    h.engine.onGroupChanged();
    await drain();
    expect(h.hubRequest).not.toHaveBeenCalled();
    expect(h.timers.filter((t) => t.ms === REMOTE_POLL_MS)).toHaveLength(0);
    // prepare 的 3 秒上限计时器随 prepare 返回即摘
    expect(h.timers.every((t) => t.cleared)).toBe(true);
  });

  it('自身 1.14：send / stop 回人话「当前 Momo Studio 版本过旧，暂不支持远端会话，请升级应用」（逐字；不带版本号与「协议包」）、零 hubRequest 零落库', async () => {
    const h = createHarness(OWN_OLD);
    const rejectionOf = (p: Promise<unknown>): Promise<Error> => p.then(
      () => {
        throw new Error('应当拒绝');
      },
      (err: unknown) => err as Error,
    );
    const sendErr = await rejectionOf(h.engine.send('s-1', '你好'));
    const stopErr = await rejectionOf(h.engine.stop('s-1'));
    // 修复前：message 是「客户端协议包版本过旧（1.14.0），需升级到 1.15 及以上」→ 逐字断言红
    expect(sendErr.message).toBe(OWN_TOO_OLD_TEXT);
    expect(stopErr.message).toBe(OWN_TOO_OLD_TEXT);
    expect(sendErr.message).not.toMatch(/\d+\.\d+/);
    expect(sendErr.message).not.toContain('协议包');
    expect(h.hubRequest).not.toHaveBeenCalled();
    expect(h.insertOwnMessage).not.toHaveBeenCalled();
    expect(h.timers).toHaveLength(0);
  });

  it('自身 1.14、未定位：send 仍先回版本人话（版本是本地可知的定论，不白跑一次定位）', async () => {
    const h = createHarness({
      ...OWN_OLD,
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    await expect(h.engine.send('s-1', '你好')).rejects.toThrow(OWN_TOO_OLD_TEXT);
    expect(h.listPeerSessions).not.toHaveBeenCalled();
  });

  it('自身 1.14：定位照常（view.sessions 是 1.13 的查看通道，不属于 session.*）', async () => {
    const h = createHarness({
      ...OWN_OLD,
      bindings: [makeBinding({ remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-1', delegationId: 'd-1', title: '任务标题', lastSeq: 3 },
    ]);
    await expect(h.engine.locate('s-1')).resolves.toBe(true);
    expect(h.listPeerSessions).toHaveBeenCalledTimes(1);
    expect(h.updateBinding).toHaveBeenCalledWith('s-1', { remoteSessionId: 'rs-1' });
  });

  it('对照：自身 1.15 → 照常发 session.events 并挂计时器；hub 或对端旧才回「对方…版本过旧」', async () => {
    const h = createHarness();
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));
    h.engine.onViewed('s-1', true);
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.timers).toHaveLength(1);

    const oldHub = createHarness({ hubProtoVer: '1.14.0' });
    await expect(oldHub.engine.send('s-1', '你好')).rejects.toThrow(
      REMOTE_SESSION_ERROR_TEXT.oldVersion,
    );
  });
});

describe('syncForward 基本形状', () => {
  it('拉一页：请求形状、replicate 参数、推进序号、首轮追平置 historyExhausted', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 4, historyExhausted: false })],
    });
    const page = makePage([5, 7], { hasMore: false });
    h.hubRequest.mockResolvedValueOnce(page);

    const result = await h.engine.syncForward('s-1');
    expect(result).toBe(7);
    // 第三参 = session.events 的请求超时（恒高于 hub 转发超时，设计 2026-12-27 §6.6）
    expect(h.hubRequest).toHaveBeenCalledWith(
      'session.events',
      {
        groupId: 'g-1',
        targetNodeId: 'node-a',
        sessionId: 'rs-1',
        afterSeq: 4,
        limit: 500,
      },
      SESSION_EVENTS_RPC_TIMEOUT_MS,
    );
    expect(h.replicate).toHaveBeenCalledTimes(1);
    const [bindingArg, pageArg, optsArg] = h.replicate.mock.calls[0]!;
    expect(bindingArg.sessionId).toBe('s-1');
    expect(pageArg).toEqual(page);
    expect(optsArg).toEqual({ firstSync: true });

    const patches = h.updateBinding.mock.calls
      .filter(([id]) => id === 's-1')
      .map(([, patch]) => patch);
    expect(patches.some((p) => p.lastRemoteSeq === 7)).toBe(true);
    expect(patches.some((p) => p.historyExhausted === true)).toBe(true);
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(7);
    expect(h.bindings.get('s-1')?.historyExhausted).toBe(true);
  });

  it('groupId 为空串 → 请求不带 groupId 键', async () => {
    const h = createHarness({ bindings: [makeBinding({ groupId: '' })] });
    h.hubRequest.mockResolvedValueOnce(makePage([], { hasMore: false }));
    await h.engine.syncForward('s-1');
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    const payload = h.hubRequest.mock.calls[0]![1] as Record<string, unknown>;
    expect('groupId' in payload).toBe(false);
    expect(payload).toMatchObject({
      targetNodeId: 'node-a',
      sessionId: 'rs-1',
      afterSeq: 0,
      limit: 500,
    });
  });

  it('已追平过的绑定（historyExhausted 真）→ firstSync false，且不写 historyExhausted', async () => {
    const h = createHarness({
      bindings: [makeBinding({ historyExhausted: true, lastRemoteSeq: 2 })],
    });
    h.hubRequest.mockResolvedValueOnce(makePage([3], { hasMore: false }));
    const result = await h.engine.syncForward('s-1');
    expect(result).toBe(3);
    expect(h.replicate.mock.calls[0]![2]).toEqual({ firstSync: false });
    for (const [, patch] of h.updateBinding.mock.calls) {
      expect('historyExhausted' in patch).toBe(false);
    }
    expect(h.bindings.get('s-1')?.historyExhausted).toBe(true);
  });

  it('hasMore:false 但本轮不是首次同步 → 不写 historyExhausted', async () => {
    const h = createHarness({
      bindings: [makeBinding({ historyExhausted: true, lastRemoteSeq: 0 })],
    });
    h.hubRequest.mockResolvedValueOnce(makePage([1], { hasMore: false }));
    await h.engine.syncForward('s-1');
    const patches = h.updateBinding.mock.calls.map(([, patch]) => patch);
    expect(patches.some((p) => p.historyExhausted === true)).toBe(false);
  });
});

describe('对端时钟偏移（peerNow − 往返中点，时钟偏移校正）', () => {
  it('replicate 收到的 peerOffsetMs 恰等于 peerNow − 往返中点', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 0, historyExhausted: false })],
    });
    // 空页（无进展）：本轮 now() 只被请求路径调用两次，回合末不再读时钟
    h.hubRequest.mockResolvedValueOnce({ ...makePage([], { hasMore: false }), peerNow: 82_707 });
    // 脚本两次：t0 = 5_000（请求前）、t1 = 5_400（应答成功且绑定核对通过后）
    // 中点 = round((5_000 + 5_400) / 2) = 5_200 → 82_707 − 5_200 = 77_507
    const nowSpy = vi.mocked(h.ports.now);
    nowSpy.mockImplementationOnce(() => 5_000).mockImplementationOnce(() => 5_400);

    await h.engine.syncForward('s-1');

    expect(h.replicate).toHaveBeenCalledTimes(1);
    expect(h.replicate.mock.calls[0]![2]).toEqual({ firstSync: true, peerOffsetMs: 77_507 });
    expect(nowSpy).toHaveBeenCalledTimes(2);
  });

  it('应答不带 peerNow（旧子节点）→ peerOffsetMs 为 undefined', async () => {
    const h = createHarness();
    h.hubRequest.mockResolvedValueOnce(makePage([], { hasMore: false }));

    await h.engine.syncForward('s-1');

    expect(h.replicate).toHaveBeenCalledTimes(1);
    const optsArg = h.replicate.mock.calls[0]![2];
    expect(optsArg).toEqual({ firstSync: true });
    expect(optsArg.peerOffsetMs).toBeUndefined();
  });

  it('应答 peerNow 畸形（1.5）→ 经解析器丢弃 → replicate 收到的 peerOffsetMs 为 undefined', async () => {
    const h = createHarness();
    // 合法页 + 畸形 peerNow：走真实解析器——非负安全整数才带出，1.5 被静默丢弃、页不判畸形
    h.hubRequest.mockResolvedValueOnce({ ...makePage([], { hasMore: false }), peerNow: 1.5 });

    await h.engine.syncForward('s-1');

    expect(h.replicate).toHaveBeenCalledTimes(1);
    const [, pageArg, optsArg] = h.replicate.mock.calls[0]!;
    // 解析器丢弃：复制器收到的页上没有 peerNow 键
    expect('peerNow' in pageArg).toBe(false);
    // 引擎对不带 peerNow 的页不下传偏移
    expect(optsArg).toEqual({ firstSync: true });
    expect(optsArg.peerOffsetMs).toBeUndefined();
  });

  it('t0 / t1 只包住 hubRequest：成功轮 now() 恰两次，失败轮（hubRequest 抛）不调第二次', async () => {
    // 成功轮：请求前、成功后各一次（空页无进展，回合末不读时钟）
    const success = createHarness();
    success.hubRequest.mockResolvedValueOnce(makePage([], { hasMore: false }));
    await success.engine.syncForward('s-1');
    expect(vi.mocked(success.ports.now)).toHaveBeenCalledTimes(2);
    // 调用顺序锁：第一次 now()（t0）在 hubRequest 之前、第二次（t1）在其之后——
    // 往返中点只包住请求本身（invocationCallOrder 是跨 mock 的全局调用序号）
    const nowOrders = vi.mocked(success.ports.now).mock.invocationCallOrder;
    const hubRequestOrders = success.hubRequest.mock.invocationCallOrder;
    expect(nowOrders).toHaveLength(2);
    expect(hubRequestOrders).toHaveLength(1);
    expect(nowOrders[0]!).toBeLessThan(hubRequestOrders[0]!);
    expect(hubRequestOrders[0]!).toBeLessThan(nowOrders[1]!);

    // 失败轮：只有请求前的一次 t0，应答没成功不取 t1
    const failed = createHarness();
    failed.hubRequest.mockRejectedValueOnce(new Error('连接被重置'));
    await failed.engine.syncForward('s-1');
    expect(vi.mocked(failed.ports.now)).toHaveBeenCalledTimes(1);
  });
});

describe('syncForward 多页', () => {
  it('hasMore:true 连续拉直到 false：afterSeq 逐页推进、firstSync 整轮一致、afterRound 并集一次', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 0, historyExhausted: false })],
    });
    h.hubRequest
      .mockResolvedValueOnce(makePage([1, 2], { hasMore: true }))
      .mockResolvedValueOnce(makePage([3], { hasMore: true }))
      .mockResolvedValueOnce(makePage([4, 5], { hasMore: false }));

    const result = await h.engine.syncForward('s-1');
    expect(result).toBe(5);
    expect(h.hubRequest).toHaveBeenCalledTimes(3);
    expect(
      h.hubRequest.mock.calls.map(
        (call) => (call[1] as { afterSeq: number }).afterSeq,
      ),
    ).toEqual([0, 2, 3]);
    expect(h.replicate).toHaveBeenCalledTimes(3);
    for (const call of h.replicate.mock.calls) {
      expect(call[2]).toEqual({ firstSync: true });
    }
    expect(h.afterRound).toHaveBeenCalledTimes(1);
    expect(h.afterRound).toHaveBeenCalledWith('s-1', [
      'm-1',
      'm-2',
      'm-3',
      'm-4',
      'm-5',
    ]);
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(5);
    expect(h.bindings.get('s-1')?.historyExhausted).toBe(true);
  });

  it('首轮已追平时多页 firstSync 恒 false', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 0, historyExhausted: true })],
    });
    h.hubRequest
      .mockResolvedValueOnce(makePage([1], { hasMore: true }))
      .mockResolvedValueOnce(makePage([2], { hasMore: false }));
    await h.engine.syncForward('s-1');
    expect(h.replicate).toHaveBeenCalledTimes(2);
    for (const call of h.replicate.mock.calls) {
      expect(call[2]).toEqual({ firstSync: false });
    }
  });
});

describe('syncForward 失败不推进', () => {
  it('replicate 抛错 → 不写绑定、不外抛、返回 0', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 4, historyExhausted: false })],
    });
    h.hubRequest.mockResolvedValueOnce(makePage([5], { hasMore: false }));
    h.replicate.mockImplementationOnce(() => {
      throw new Error('写库失败');
    });
    await expect(h.engine.syncForward('s-1')).resolves.toBe(0);
    expect(h.updateBinding).not.toHaveBeenCalled();
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(4);
    expect(h.afterRound).toHaveBeenCalledTimes(1);
    expect(h.afterRound).toHaveBeenCalledWith('s-1', []);
  });

  it('三页：第二页 replicate 抛错 → 第一页推进保留、第二页不推进、返回值是第一页推进到的序号', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 0, historyExhausted: false })],
    });
    h.hubRequest
      .mockResolvedValueOnce(makePage([1], { hasMore: true }))
      .mockResolvedValueOnce(makePage([2], { hasMore: true }))
      .mockResolvedValueOnce(makePage([3], { hasMore: false }));
    h.replicate
      .mockImplementationOnce((_binding, page) => ({
        maxSeq: 1,
        touchedMessageIds: page.events.map((evt) => evt.messageId),
      }))
      .mockImplementationOnce(() => {
        throw new Error('第二页写库失败');
      });

    await expect(h.engine.syncForward('s-1')).resolves.toBe(1);
    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    expect(h.replicate).toHaveBeenCalledTimes(2);
    expect(h.updateBinding).toHaveBeenCalledTimes(1);
    expect(h.updateBinding).toHaveBeenCalledWith('s-1', { lastRemoteSeq: 1 });
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(1);
    expect(h.afterRound).toHaveBeenCalledTimes(1);
    expect(h.afterRound).toHaveBeenCalledWith('s-1', ['m-1']);
  });
});

describe('syncForward 在途轮次核对绑定身份', () => {
  it('请求悬着期间对端会话 id 换了 → 旧会话的一页兑现后不复制、不写绑定（归零补丁保留）', async () => {
    const h = createHarness({
      bindings: [
        makeBinding({
          remoteSessionId: 'rs-1',
          lastRemoteSeq: 5,
          historyExhausted: true,
        }),
      ],
      taskSessions: { 'T-1': 's-1' },
    });
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);
    const round = h.engine.syncForward('s-1');
    expect(h.hubRequest).toHaveBeenCalledTimes(1);

    await h.engine.onProgress('T-1', 'rs-9');
    h.updateBinding.mockClear();

    request.resolve(makePage([6], { hasMore: false }));
    await expect(round).resolves.toBe(0);
    expect(h.replicate).not.toHaveBeenCalled();
    expect(h.updateBinding).not.toHaveBeenCalled();
    expect(h.bindings.get('s-1')?.remoteSessionId).toBe('rs-9');
    expect(h.bindings.get('s-1')?.gone).toBe(false);
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(0);
    expect(h.bindings.get('s-1')?.historyExhausted).toBe(false);
    expect(h.afterRound).toHaveBeenCalledTimes(1);
  });

  it('请求悬着期间对端会话 id 换了 → 旧会话回 not_found 不把新会话标 gone', async () => {
    const h = createHarness({
      bindings: [
        makeBinding({
          remoteSessionId: 'rs-1',
          lastRemoteSeq: 5,
          historyExhausted: true,
        }),
      ],
      taskSessions: { 'T-1': 's-1' },
    });
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);
    const round = h.engine.syncForward('s-1');
    await h.engine.onProgress('T-1', 'rs-9');
    h.updateBinding.mockClear();

    request.reject(new RpcRemoteError('not_found', '会话不存在'));
    await expect(round).resolves.toBe(0);
    expect(h.updateBinding).not.toHaveBeenCalled();
    expect(h.bindings.get('s-1')?.remoteSessionId).toBe('rs-9');
    expect(h.bindings.get('s-1')?.gone).toBe(false);
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(0);
    expect(h.afterRound).toHaveBeenCalledTimes(1);
  });

  it('多页中途对端会话 id 换了 → 已落库的第一页保留、afterRound 照常、不写第二页', async () => {
    const h = createHarness({
      bindings: [
        makeBinding({
          remoteSessionId: 'rs-1',
          lastRemoteSeq: 0,
          historyExhausted: true,
        }),
      ],
      taskSessions: { 'T-1': 's-1' },
    });
    const second = deferred<unknown>();
    h.hubRequest
      .mockResolvedValueOnce(makePage([1], { hasMore: true }))
      .mockReturnValueOnce(second.promise);
    const round = h.engine.syncForward('s-1');
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(2);

    await h.engine.onProgress('T-1', 'rs-9');
    h.updateBinding.mockClear();

    second.resolve(makePage([2], { hasMore: false }));
    await expect(round).resolves.toBe(1);
    expect(h.replicate).toHaveBeenCalledTimes(1);
    expect(h.updateBinding).not.toHaveBeenCalled();
    expect(h.bindings.get('s-1')?.remoteSessionId).toBe('rs-9');
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(0);
    expect(h.afterRound).toHaveBeenCalledTimes(1);
    expect(h.afterRound).toHaveBeenCalledWith('s-1', ['m-1']);
  });
});

describe('syncForward 错误应答', () => {
  it('not_found → 标记 gone、返回 0、不复制', async () => {
    const h = createHarness();
    h.hubRequest.mockRejectedValueOnce(new RpcRemoteError('not_found', '会话不存在'));
    await expect(h.engine.syncForward('s-1')).resolves.toBe(0);
    expect(h.updateBinding).toHaveBeenCalledWith('s-1', { gone: true });
    expect(h.replicate).not.toHaveBeenCalled();
    expect(h.bindings.get('s-1')?.gone).toBe(true);
  });

  it.each(['forbidden', 'node_offline', 'internal'])(
    'RpcRemoteError(%s) → 不改绑定、不外抛、返回 0',
    async (code) => {
      const h = createHarness();
      h.hubRequest.mockRejectedValueOnce(new RpcRemoteError(code, '对端拒绝'));
      await expect(h.engine.syncForward('s-1')).resolves.toBe(0);
      expect(h.updateBinding).not.toHaveBeenCalled();
      expect(h.replicate).not.toHaveBeenCalled();
      expect(h.bindings.get('s-1')?.gone).toBe(false);
    },
  );

  it('普通 Error（超时 / 连接重置）→ 不改绑定、不外抛、返回 0', async () => {
    const h = createHarness();
    h.hubRequest.mockRejectedValueOnce(new Error('连接被重置'));
    await expect(h.engine.syncForward('s-1')).resolves.toBe(0);
    expect(h.updateBinding).not.toHaveBeenCalled();
    expect(h.replicate).not.toHaveBeenCalled();
  });

  it('应答形状不成形 → 不推进、不复制、返回 0', async () => {
    const h = createHarness();
    h.hubRequest.mockResolvedValueOnce({ nope: true });
    await expect(h.engine.syncForward('s-1')).resolves.toBe(0);
    expect(h.updateBinding).not.toHaveBeenCalled();
    expect(h.replicate).not.toHaveBeenCalled();
  });
});

describe('syncForward 不发请求的情形', () => {
  it.each([
    ['hub 不在线', (h: Harness) => h.setHubState('disconnected')],
    ['对端不在线', (h: Harness) => h.onlineNodes.delete('node-a')],
    ['绑定行 gone', (h: Harness) => h.bindings.set('s-1', makeBinding({ gone: true }))],
    [
      '未定位（remoteSessionId 为空）',
      (h: Harness) => h.bindings.set('s-1', makeBinding({ remoteSessionId: null })),
    ],
    ['没有绑定行', (h: Harness) => h.bindings.clear()],
    [
      'nodeId 为空',
      (h: Harness) => h.bindings.set('s-1', makeBinding({ nodeId: null })),
    ],
  ] as Array<[string, (h: Harness) => void]>)(
    '%s → hubRequest 不被调、返回 0',
    async (_label, mutate) => {
      const h = createHarness();
      mutate(h);
      await expect(h.engine.syncForward('s-1')).resolves.toBe(0);
      expect(h.hubRequest).not.toHaveBeenCalled();
      expect(h.replicate).not.toHaveBeenCalled();
    },
  );
});

describe('syncForward 成员快照', () => {
  const agents: SessionRemoteAgent[] = [
    { slug: 'a', name: '甲', isLeader: true, modelName: 'm-1' },
  ];

  it('应答 agents 序列化后与绑定行不同 → updateBinding 带 agentsJson', async () => {
    const h = createHarness({
      bindings: [makeBinding({ agentsJson: null })],
    });
    h.hubRequest.mockResolvedValueOnce(makePage([1], { agents }));
    await h.engine.syncForward('s-1');
    const patch = h.updateBinding.mock.calls[0]![1];
    expect(patch.lastRemoteSeq).toBe(1);
    expect(patch.agentsJson).toBe(JSON.stringify(agents));
    expect(h.bindings.get('s-1')?.agentsJson).toBe(JSON.stringify(agents));
  });

  it('应答 agents 序列化后与绑定行相同 → 不带 agentsJson', async () => {
    const h = createHarness({
      bindings: [makeBinding({ agentsJson: JSON.stringify(agents) })],
    });
    h.hubRequest.mockResolvedValueOnce(makePage([1], { agents }));
    await h.engine.syncForward('s-1');
    const patch = h.updateBinding.mock.calls[0]![1];
    expect('agentsJson' in patch).toBe(false);
  });
});

describe('syncForward 防死循环与不叠加', () => {
  it('线上页为空但 pageMaxSeq 推进 → 游标推进并继续拉下一页', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 0, historyExhausted: false })],
    });
    h.hubRequest
      .mockResolvedValueOnce(makePage([], { hasMore: true, pageMaxSeq: 5 }))
      .mockResolvedValueOnce(makePage([6], { hasMore: false }));
    const result = await h.engine.syncForward('s-1');
    expect(result).toBe(6);
    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    expect(
      h.hubRequest.mock.calls.map(
        (call) => (call[1] as { afterSeq: number }).afterSeq,
      ),
    ).toEqual([0, 5]);
    expect(h.replicate).toHaveBeenCalledTimes(2);
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(6);
    expect(h.bindings.get('s-1')?.historyExhausted).toBe(true);
  });

  it('pageMaxSeq 不推进（=== afterSeq）→ 停、不再发请求、不写绑定', async () => {
    const h = createHarness({
      bindings: [
        makeBinding({ lastRemoteSeq: 3, historyExhausted: true, agentsJson: '[]' }),
      ],
    });
    h.hubRequest.mockResolvedValueOnce(makePage([], { hasMore: true, pageMaxSeq: 3 }));
    const result = await h.engine.syncForward('s-1');
    expect(result).toBe(0);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.replicate).toHaveBeenCalledTimes(1);
    expect(h.updateBinding).not.toHaveBeenCalled();
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(3);
  });

  it('空闲轮询（pageMaxSeq === afterSeq 且无可选键变化）→ 跳过 updateBinding', async () => {
    const h = createHarness({
      bindings: [
        makeBinding({ lastRemoteSeq: 5, historyExhausted: true, agentsJson: '[]' }),
      ],
    });
    h.hubRequest.mockResolvedValueOnce(makePage([], { hasMore: false, pageMaxSeq: 5 }));
    await expect(h.engine.syncForward('s-1')).resolves.toBe(0);
    expect(h.replicate).toHaveBeenCalledTimes(1);
    expect(h.updateBinding).not.toHaveBeenCalled();
  });

  it('失败日志去重：同（会话, code）只记一次，code 变了才再记', async () => {
    const h = createHarness({ bindings: [makeBinding()] });
    h.hubRequest
      .mockRejectedValueOnce(new RpcRemoteError('node_offline', '对端离线'))
      .mockRejectedValueOnce(new RpcRemoteError('node_offline', '对端离线'))
      .mockRejectedValueOnce(new RpcRemoteError('forbidden', '对端拒绝'))
      .mockRejectedValueOnce(new RpcRemoteError('forbidden', '对端拒绝'));
    await h.engine.syncForward('s-1');
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(2);
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('同一会话上一轮 hubRequest 悬着时再调 → 第二次立即返回 0，整轮只有一个请求序列', async () => {
    const h = createHarness();
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);

    const first = h.engine.syncForward('s-1');
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    const second = await h.engine.syncForward('s-1');
    expect(second).toBe(0);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);

    request.resolve(makePage([3], { hasMore: false }));
    await expect(first).resolves.toBe(3);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);

    h.hubRequest.mockResolvedValueOnce(makePage([4], { hasMore: false }));
    await expect(h.engine.syncForward('s-1')).resolves.toBe(4);
  });
});

describe('修复复审回归锁：日志去重、pageMaxSeq 下限与 gone 计时器', () => {
  it('失败 → 成功落库一页 → 同类失败：第二次失败仍记一次', async () => {
    const h = createHarness({ bindings: [makeBinding()] });
    h.hubRequest
      .mockRejectedValueOnce(new RpcRemoteError('node_offline', '对端离线'))
      .mockResolvedValueOnce(makePage([1], { hasMore: false }))
      .mockRejectedValueOnce(new RpcRemoteError('node_offline', '对端离线'));

    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('非 RPC 错误按错误摘要分桶：不同摘要各记一次，同摘要不重复', async () => {
    const h = createHarness({ bindings: [makeBinding()] });
    h.hubRequest
      .mockRejectedValueOnce(new Error('请求超时'))
      .mockRejectedValueOnce(new Error('连接被重置'))
      .mockRejectedValueOnce(new Error('连接被重置'));

    await h.engine.syncForward('s-1');
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(2);
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('onProgress 换对端会话 → 清掉失败去重状态（同类失败再记一次）', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: 'rs-1' })],
      taskSessions: { 'T-1': 's-1' },
    });
    h.hubRequest.mockRejectedValue(new RpcRemoteError('forbidden', '对端拒绝'));
    await h.engine.syncForward('s-1');
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(1);

    await h.engine.onProgress('T-1', 'rs-9');
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('pageMaxSeq 小于页内事件最大 seq（0 与 12）→ 游标推进到 12 并按 hasMore 续拉', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 0, historyExhausted: false })],
    });
    h.hubRequest
      .mockResolvedValueOnce(makePage([12], { hasMore: true, pageMaxSeq: 0 }))
      .mockResolvedValueOnce(makePage([13], { hasMore: false, pageMaxSeq: 13 }));

    const result = await h.engine.syncForward('s-1');
    expect(result).toBe(13);
    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    expect(
      (h.hubRequest.mock.calls[1]![1] as { afterSeq: number }).afterSeq,
    ).toBe(12);
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(13);
    expect(h.bindings.get('s-1')?.historyExhausted).toBe(true);
  });

  it('轮内置 gone → 摘掉已挂的计时器；onProgress 清掉 gone 后重挂', async () => {
    const h = createHarness({ taskSessions: { 'T-1': 's-1' } });
    h.hubRequest.mockRejectedValueOnce(new RpcRemoteError('not_found', '会话不存在'));
    h.engine.onViewed('s-1', true);
    await drain();
    expect(h.bindings.get('s-1')?.gone).toBe(true);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.cleared).toBe(true);

    await h.engine.onProgress('T-1', 'rs-9');
    expect(h.bindings.get('s-1')?.gone).toBe(false);
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1]!.cleared).toBe(false);
  });
});

describe('轮询', () => {
  it('onViewed(true)：立刻同步一轮并按 REMOTE_POLL_MS 挂计时器；每触发一次同步一轮', async () => {
    const h = createHarness();
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));

    h.engine.onViewed('s-1', true);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.ms).toBe(REMOTE_POLL_MS);
    await drain();

    lastTimer(h).fn();
    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    await drain();
  });

  it('被看着的会话计时器回调里端口同步抛错 → 不抛、记「同步轮异常」warn', async () => {
    const h = createHarness();
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));
    h.engine.onViewed('s-1', true);
    await drain();
    const timer = lastTimer(h);

    h.getBinding.mockImplementation(() => {
      throw new Error('库读失败');
    });
    expect(() => timer.fn()).not.toThrow();
    await drain();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('同步轮异常'),
      expect.objectContaining({ sessionId: 's-1', error: '库读失败' }),
    );
  });

  it('上一轮未完成时计时器到点 → 不再发请求', async () => {
    const h = createHarness();
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);

    h.engine.onViewed('s-1', true);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    lastTimer(h).fn();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);

    request.resolve(makePage([2], { hasMore: false }));
    await drain();
    h.hubRequest.mockResolvedValueOnce(makePage([3], { hasMore: false }));
    lastTimer(h).fn();
    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    await drain();
  });

  it('onViewed(true) 时绑定行 gone → 不挂计时器、不发请求', async () => {
    const h = createHarness({ bindings: [makeBinding({ gone: true })] });
    h.engine.onViewed('s-1', true);
    await drain();
    expect(h.hubRequest).not.toHaveBeenCalled();
    expect(h.timers).toHaveLength(0);
  });

  it('onViewed(false) 且没发过消息 → 计时器被清（有流式行也清）', async () => {
    const h = createHarness({ hasStreaming: true });
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));

    h.engine.onViewed('s-1', true);
    await drain();
    const timer = lastTimer(h);
    expect(timer.cleared).toBe(false);

    h.engine.onViewed('s-1', false);
    expect(timer.cleared).toBe(true);
  });

  it('markSent 后没被看着也挂计时器；连续 2 分钟没有新事件且无流式行 → 计时器被清', async () => {
    const h = createHarness({ bindings: [makeBinding({ lastRemoteSeq: 5 })] });
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));

    h.engine.markSent('s-1');
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.ms).toBe(REMOTE_POLL_MS);

    h.setClock(500);
    lastTimer(h).fn();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    await drain();

    h.setClock(REMOTE_SENT_HOT_MS);
    lastTimer(h).fn();
    await drain();
    expect(lastTimer(h).cleared).toBe(true);
  });

  it('期间某一轮返回值增大 → 从那一轮起重新计时', async () => {
    const h = createHarness({ bindings: [makeBinding({ lastRemoteSeq: 0 })] });
    h.hubRequest
      .mockResolvedValueOnce(makePage([8], { hasMore: false }))
      .mockResolvedValue(makePage([], { hasMore: false }));

    h.engine.markSent('s-1');
    h.setClock(1000);
    lastTimer(h).fn();
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);

    // 距 markSent 已超 2 分钟，但距那一轮的新事件 500ms 前才满窗内
    h.setClock(REMOTE_SENT_HOT_MS + 500);
    lastTimer(h).fn();
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    expect(lastTimer(h).cleared).toBe(false);

    // 距最后新事件满 2 分钟 → 清计时器
    h.setClock(1000 + REMOTE_SENT_HOT_MS);
    lastTimer(h).fn();
    await drain();
    expect(lastTimer(h).cleared).toBe(true);
  });

  it('返回值不增大（即使绑定行没动）→ 不刷新计时，满 2 分钟清计时器', async () => {
    const h = createHarness({ bindings: [makeBinding({ lastRemoteSeq: 0 })] });
    h.updateBinding.mockImplementation(() => {});
    h.hubRequest.mockResolvedValue(makePage([8], { hasMore: false }));

    h.engine.markSent('s-1');
    h.setClock(1000);
    lastTimer(h).fn();
    await drain();
    // 第一轮返回值 8（从 0 增大）→ 从这一轮起重新计时
    h.setClock(REMOTE_SENT_HOT_MS + 500);
    lastTimer(h).fn();
    await drain();
    expect(lastTimer(h).cleared).toBe(false);
    // 这一轮返回值仍是 8（没有增大）→ 不在 120500 刷新；到 121000 满窗被清
    h.setClock(1000 + REMOTE_SENT_HOT_MS);
    lastTimer(h).fn();
    await drain();
    expect(lastTimer(h).cleared).toBe(true);
  });

  it('hasStreamingRows 为真 → 过了 2 分钟仍保持；流式结束后下一次到点被清', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 3 })],
      hasStreaming: true,
    });
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));

    h.engine.markSent('s-1');
    h.setClock(REMOTE_SENT_HOT_MS + 10_000);
    lastTimer(h).fn();
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(lastTimer(h).cleared).toBe(false);

    h.setStreaming(false);
    lastTimer(h).fn();
    await drain();
    expect(lastTimer(h).cleared).toBe(true);
  });

  it('onViewed(false) 但刚发过消息仍在热窗内 → 计时器保持', async () => {
    const h = createHarness();
    h.engine.markSent('s-1');
    const timer = lastTimer(h);
    h.engine.onViewed('s-1', false);
    expect(timer.cleared).toBe(false);
  });
});

describe('prepare', () => {
  it('未定位 → 先 locate；首轮未追平 → 等同步，超过 3 秒按时返回（后台照常收尾并推进序号）', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null, historyExhausted: false })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    h.listPeerSessions.mockResolvedValueOnce([
      { sessionId: 'rs-9', delegationId: 'd-1', title: '任务标题', lastSeq: 0 },
    ]);
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);

    const p = h.engine.prepare('s-1');
    await drain();
    expect(h.listPeerSessions).toHaveBeenCalledTimes(1);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.hubRequest.mock.calls[0]![1]).toMatchObject({
      sessionId: 'rs-9',
      afterSeq: 0,
    });
    const timeoutTimer = h.timers.find(
      (t) => t.ms === REMOTE_PREPARE_TIMEOUT_MS,
    );
    expect(timeoutTimer).toBeDefined();
    timeoutTimer?.fn();
    await expect(p).resolves.toBeUndefined();

    request.resolve(makePage([1, 2], { hasMore: false }));
    await drain();
    expect(h.replicate).toHaveBeenCalledTimes(1);
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(2);
    expect(h.bindings.get('s-1')?.historyExhausted).toBe(true);
  });

  it('已定位、首轮未追平 → 等同步结束才返回', async () => {
    const h = createHarness({
      bindings: [makeBinding({ historyExhausted: false })],
    });
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);

    let finished = false;
    const p = h.engine.prepare('s-1').then(() => {
      finished = true;
    });
    await drain();
    expect(finished).toBe(false);

    request.resolve(makePage([4], { hasMore: false }));
    await p;
    expect(finished).toBe(true);
    expect(h.bindings.get('s-1')?.historyExhausted).toBe(true);
  });

  it('已有轮次在途（先 onViewed 再 prepare）→ prepare 等在途那一轮，不在兑现前返回', async () => {
    const h = createHarness({
      bindings: [makeBinding({ historyExhausted: false })],
    });
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);

    h.engine.onViewed('s-1', true);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    let prepared = false;
    const p = h.engine.prepare('s-1').then(() => {
      prepared = true;
    });
    await drain();
    expect(prepared).toBe(false);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);

    request.resolve(makePage([2], { hasMore: false }));
    await p;
    expect(prepared).toBe(true);
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(2);
    expect(h.bindings.get('s-1')?.historyExhausted).toBe(true);
  });

  it('等在途轮次那一路受 3 秒上限', async () => {
    const h = createHarness({
      bindings: [makeBinding({ historyExhausted: false })],
    });
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);
    h.engine.onViewed('s-1', true);
    let prepared = false;
    const p = h.engine.prepare('s-1').then(() => {
      prepared = true;
    });
    await drain();
    expect(prepared).toBe(false);
    const timeoutTimer = h.timers.find(
      (t) => t.ms === REMOTE_PREPARE_TIMEOUT_MS,
    );
    expect(timeoutTimer).toBeDefined();
    timeoutTimer?.fn();
    await p;
    expect(prepared).toBe(true);

    request.resolve(makePage([2], { hasMore: false }));
    await drain();
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(2);
  });

  it('等在途轮次时对端会话换了 → 旧轮中止后为新会话再同步一轮', async () => {
    const h = createHarness({
      bindings: [
        makeBinding({
          remoteSessionId: 'rs-1',
          lastRemoteSeq: 5,
          historyExhausted: false,
        }),
      ],
      taskSessions: { 'T-1': 's-1' },
    });
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    h.hubRequest
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const oldRound = h.engine.syncForward('s-1');
    let prepared = false;
    const p = h.engine.prepare('s-1').then(() => {
      prepared = true;
    });
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(prepared).toBe(false);

    await h.engine.onProgress('T-1', 'rs-9');
    first.resolve(makePage([6], { hasMore: false }));
    await oldRound;
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(2);
    expect(h.hubRequest.mock.calls[1]![1]).toMatchObject({
      sessionId: 'rs-9',
      afterSeq: 0,
    });
    expect(prepared).toBe(false);

    second.resolve(makePage([1], { hasMore: false }));
    await p;
    expect(prepared).toBe(true);
    expect(h.bindings.get('s-1')?.remoteSessionId).toBe('rs-9');
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(1);
    expect(h.bindings.get('s-1')?.historyExhausted).toBe(true);
  });

  it('预备内部抛错（getBinding 抛）→ prepare 不拒绝、记 prepare_rejected warn', async () => {
    const h = createHarness({
      bindings: [makeBinding({ historyExhausted: false })],
    });
    h.getBinding.mockImplementation(() => {
      throw new Error('库读失败');
    });
    await expect(h.engine.prepare('s-1')).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        sessionId: 's-1',
        code: 'prepare_rejected',
        error: '库读失败',
      }),
    );
  });

  it('hubRequest 以普通 Error 拒绝 → prepare 正常 resolve', async () => {
    const h = createHarness({
      bindings: [makeBinding({ historyExhausted: false })],
    });
    h.hubRequest.mockRejectedValueOnce(new Error('连接被重置'));
    await expect(h.engine.prepare('s-1')).resolves.toBeUndefined();
  });

  it('超时之后底层才拒绝 → prepare 不上抛也不重复处理', async () => {
    const h = createHarness({
      bindings: [makeBinding({ historyExhausted: false })],
    });
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);
    const p = h.engine.prepare('s-1');
    await drain();
    const timeoutTimer = h.timers.find(
      (t) => t.ms === REMOTE_PREPARE_TIMEOUT_MS,
    );
    timeoutTimer?.fn();
    await expect(p).resolves.toBeUndefined();

    h.updateBinding.mockImplementation(() => {
      throw new Error('写绑定失败');
    });
    request.resolve(makePage([1], { hasMore: false }));
    await drain();
    await drain();
    const prepareRejected = vi
      .mocked(logger.warn)
      .mock.calls.filter(
        (call) => (call[1] as { code?: string } | undefined)?.code === 'prepare_rejected',
      );
    expect(prepareRejected).toHaveLength(0);
  });

  it('prepare 悬着时 destroy 放走等待者并清 3 秒计时器', async () => {
    const h = createHarness({
      bindings: [makeBinding({ historyExhausted: false })],
    });
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);
    let prepared = false;
    const p = h.engine.prepare('s-1').then(() => {
      prepared = true;
    });
    await drain();
    const timeoutTimer = h.timers.find(
      (t) => t.ms === REMOTE_PREPARE_TIMEOUT_MS,
    );
    expect(timeoutTimer).toBeDefined();
    expect(timeoutTimer?.cleared).toBe(false);

    h.engine.destroy();
    await p;
    expect(prepared).toBe(true);
    expect(timeoutTimer?.cleared).toBe(true);

    request.resolve(makePage([1], { hasMore: false }));
    await drain();
    expect(h.updateBinding).not.toHaveBeenCalled();
  });

  it('3 秒上限盖住 locate：listPeerSessions 悬着时按时返回', async () => {
    const h = createHarness({
      bindings: [makeBinding({ remoteSessionId: null, historyExhausted: false })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    h.listPeerSessions.mockReturnValueOnce(new Promise<PeerSessionRow[]>(() => {}));
    let prepared = false;
    const p = h.engine.prepare('s-1').then(() => {
      prepared = true;
    });
    await drain();
    expect(h.listPeerSessions).toHaveBeenCalledTimes(1);
    expect(prepared).toBe(false);
    const timeoutTimer = h.timers.find(
      (t) => t.ms === REMOTE_PREPARE_TIMEOUT_MS,
    );
    expect(timeoutTimer).toBeDefined();
    timeoutTimer?.fn();
    await p;
    expect(prepared).toBe(true);
  });

  it('已定位、historyExhausted 真 → 发起一次同步不等待', async () => {
    const h = createHarness({
      bindings: [makeBinding({ historyExhausted: true })],
    });
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);

    await expect(h.engine.prepare('s-1')).resolves.toBeUndefined();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);

    request.resolve(makePage([3], { hasMore: false }));
    await drain();
    expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(3);
  });

  it.each([
    ['hub 不在线', (h: Harness) => h.setHubState('disconnected')],
    ['绑定行 gone', (h: Harness) => h.bindings.set('s-1', makeBinding({ gone: true }))],
    [
      '未定位且对端离线',
      (h: Harness) => {
        h.bindings.set('s-1', makeBinding({ remoteSessionId: null }));
        h.onlineNodes.delete('node-a');
      },
    ],
    ['没有绑定行', (h: Harness) => h.bindings.clear()],
  ] as Array<[string, (h: Harness) => void]>)(
    '%s → 立即返回、不发 session.events / listPeerSessions',
    async (_label, mutate) => {
      const h = createHarness({
        taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
      });
      mutate(h);
      await expect(h.engine.prepare('s-1')).resolves.toBeUndefined();
      expect(h.hubRequest).not.toHaveBeenCalled();
      expect(h.listPeerSessions).not.toHaveBeenCalled();
    },
  );
});

describe('onHubOnline / onNodeOnline', () => {
  it('onHubOnline：未定位且对端在线的补查；被看着的同步一次；没被看着的不发 session.events', async () => {
    const h = createHarness({
      hubState: 'disconnected',
      onlineNodes: ['node-a'],
      bindings: [
        makeBinding({ sessionId: 's-u', remoteSessionId: null, nodeId: 'node-a' }),
        makeBinding({ sessionId: 's-v', remoteSessionId: 'rs-v', nodeId: 'node-a' }),
        makeBinding({ sessionId: 's-i', remoteSessionId: 'rs-i', nodeId: 'node-a' }),
        makeBinding({
          sessionId: 's-u2',
          remoteSessionId: null,
          nodeId: 'node-b',
        }),
      ],
      taskBySession: { 's-u': { delegationId: 'd-u', title: '未定位' } },
    });
    h.engine.onViewed('s-v', true);
    await drain();
    h.setHubState('online');
    h.hubRequest.mockClear();
    h.listPeerSessions.mockClear();

    h.engine.onHubOnline();
    await drain();
    expect(h.listPeerSessions).toHaveBeenCalledTimes(1);
    expect(h.listPeerSessions).toHaveBeenCalledWith({
      nodeId: 'node-a',
      workspaceName: 'WS',
      groupId: 'g-1',
    });
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    const payload = h.hubRequest.mock.calls[0]![1] as { sessionId: string };
    expect(payload.sessionId).toBe('rs-v');
  });

  it('handleUnlocated 的拒绝分支记 warn，不再静默吞掉', async () => {
    const h = createHarness({
      bindings: [makeBinding({ sessionId: 's-1', remoteSessionId: null })],
      taskBySession: { 's-1': { delegationId: 'd-1', title: '任务标题' } },
    });
    h.taskOfSession.mockImplementation(() => {
      throw new Error('任务表损坏');
    });
    h.engine.onHubOnline();
    await drain();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('定位'),
      expect.objectContaining({ sessionId: 's-1', nodeId: 'node-a' }),
    );
  });

  it('onNodeOnline：只处理 nodeId 名下的（被看着的同步、未定位的补查）', async () => {
    const h = createHarness({
      hubState: 'disconnected',
      onlineNodes: ['node-a', 'node-b'],
      bindings: [
        makeBinding({ sessionId: 's-a', remoteSessionId: 'rs-a', nodeId: 'node-a' }),
        makeBinding({ sessionId: 's-b', remoteSessionId: 'rs-b', nodeId: 'node-b' }),
        makeBinding({ sessionId: 's-u', remoteSessionId: null, nodeId: 'node-a' }),
      ],
      taskBySession: { 's-u': { delegationId: 'd-u', title: '未定位' } },
    });
    h.engine.onViewed('s-a', true);
    h.engine.onViewed('s-b', true);
    await drain();
    h.setHubState('online');
    h.hubRequest.mockClear();
    h.listPeerSessions.mockClear();

    h.engine.onNodeOnline('node-a');
    await drain();
    expect(h.listPeerSessions).toHaveBeenCalledTimes(1);
    expect(h.listPeerSessions).toHaveBeenCalledWith({
      nodeId: 'node-a',
      workspaceName: 'WS',
      groupId: 'g-1',
    });
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    const payload = h.hubRequest.mock.calls[0]![1] as {
      sessionId: string;
      targetNodeId: string;
    };
    expect(payload.sessionId).toBe('rs-a');
    expect(payload.targetNodeId).toBe('node-a');
  });
});

describe('收尾回归锁：去重清桶、gone 只摘计时器、prepare 负向分支、同步调用兜底', () => {
  it('afterRound 每轮都抛：同类失败只记一次，直到 afterRound 恢复成功才清桶', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 0, historyExhausted: true })],
    });
    h.hubRequest.mockResolvedValue(makePage([1], { hasMore: false }));
    h.afterRound.mockImplementation(() => {
      throw new Error('推送失败');
    });

    await h.engine.syncForward('s-1');
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // afterRound 恢复成功 → 清桶；之后再次抛错 → 再记一次
    h.afterRound.mockImplementation(() => {});
    await h.engine.syncForward('s-1');
    h.afterRound.mockImplementation(() => {
      throw new Error('推送失败');
    });
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('markSent 后计时器回调遇 not_found 只摘计时器（热状态保留）；onProgress 换会话后重挂', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 0 })],
      taskSessions: { 'T-1': 's-1' },
    });
    h.hubRequest
      .mockResolvedValueOnce(makePage([], { hasMore: false }))
      .mockRejectedValueOnce(new RpcRemoteError('not_found', '会话不存在'));

    h.engine.markSent('s-1');
    expect(h.timers).toHaveLength(1);
    const first = lastTimer(h);

    first.fn(); // 第一拍：页成功，计时器保留
    await drain();
    expect(first.cleared).toBe(false);

    first.fn(); // 第二拍：not_found → gone，只摘计时器
    await drain();
    expect(h.bindings.get('s-1')?.gone).toBe(true);
    expect(first.cleared).toBe(true);

    await h.engine.onProgress('T-1', 'rs-9');
    expect(h.bindings.get('s-1')?.gone).toBe(false);
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1]!.cleared).toBe(false);
  });

  it('gone 只摘计时器反向锁：时钟已过 2 分钟热窗且非 viewed → onProgress 换会话后不重挂', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 0 })],
      taskSessions: { 'T-1': 's-1' },
    });
    h.hubRequest
      .mockResolvedValueOnce(makePage([], { hasMore: false }))
      .mockRejectedValueOnce(new RpcRemoteError('not_found', '会话不存在'));

    h.engine.markSent('s-1');
    const first = lastTimer(h);
    first.fn(); // 第一拍：页成功
    await drain();
    first.fn(); // 第二拍：not_found → gone
    await drain();
    expect(h.bindings.get('s-1')?.gone).toBe(true);
    expect(first.cleared).toBe(true);

    // 拨到热窗之外：非 viewed 的「发过消息」不再算热 → 换会话也不重挂
    h.setClock(REMOTE_SENT_HOT_MS);
    await h.engine.onProgress('T-1', 'rs-9');
    expect(h.bindings.get('s-1')?.gone).toBe(false);
    expect(h.timers).toHaveLength(1);
    expect(first.cleared).toBe(true);
  });

  it('同轮页 1 成功、页 2 失败 → 连跑两轮只记一条该 code 的 warn，直到某轮全成功', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 0, historyExhausted: true })],
    });
    h.hubRequest
      .mockResolvedValueOnce(makePage([1], { hasMore: true }))
      .mockRejectedValueOnce(new RpcRemoteError('node_offline', '对端离线'))
      .mockResolvedValueOnce(makePage([2], { hasMore: true }))
      .mockRejectedValueOnce(new RpcRemoteError('node_offline', '对端离线'))
      .mockResolvedValueOnce(makePage([3], { hasMore: true }))
      .mockResolvedValueOnce(makePage([4], { hasMore: false }))
      .mockRejectedValueOnce(new RpcRemoteError('node_offline', '对端离线'));

    await h.engine.syncForward('s-1');
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // 某轮全部成功 → 清桶；之后再失败才再记一次
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    await h.engine.syncForward('s-1');
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('hasStreamingRows 持续抛错 → 计时器回调多次只记一条 warn（去重）', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 5 })],
    });
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));
    h.engine.markSent('s-1');
    const timer = lastTimer(h);

    h.hasStreamingRows.mockImplementation(() => {
      throw new Error('库读失败');
    });
    expect(() => timer.fn()).not.toThrow();
    expect(() => timer.fn()).not.toThrow();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('等在途轮次已追平 → prepare 不发第二个请求（hubRequest 恰一次）', async () => {
    const h = createHarness({
      bindings: [makeBinding({ historyExhausted: false })],
    });
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);

    h.engine.onViewed('s-1', true);
    let prepared = false;
    const p = h.engine.prepare('s-1').then(() => {
      prepared = true;
    });
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(prepared).toBe(false);

    request.resolve(makePage([2], { hasMore: false }));
    await p;
    expect(prepared).toBe(true);
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
  });

  it('await existing 路径上 destroy 之后不再发请求', async () => {
    const h = createHarness({
      bindings: [makeBinding({ historyExhausted: false })],
    });
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);

    h.engine.onViewed('s-1', true);
    const p = h.engine.prepare('s-1');
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);

    h.engine.destroy();
    await p;
    request.resolve(makePage([2], { hasMore: true }));
    await drain();
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
  });

  it('hasStreamingRows 抛错 → 计时器回调不抛、记 warn', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 5 })],
    });
    h.hubRequest.mockResolvedValue(makePage([], { hasMore: false }));
    h.engine.markSent('s-1');
    const timer = lastTimer(h);

    h.hasStreamingRows.mockImplementation(() => {
      throw new Error('库读失败');
    });
    expect(() => timer.fn()).not.toThrow();
    await drain();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ sessionId: 's-1', error: '库读失败' }),
    );
  });
});

describe('destroy', () => {
  it('清掉所有计时器；之后各入口都是 no-op（旧计时器回调也不发请求）', async () => {
    const h = createHarness({
      bindings: [
        makeBinding({ sessionId: 's-1', remoteSessionId: 'rs-1' }),
        makeBinding({ sessionId: 's-2', remoteSessionId: 'rs-2' }),
      ],
      taskSessions: { 'T-1': 's-1' },
    });
    h.engine.onViewed('s-1', true);
    await drain();
    h.engine.markSent('s-2');
    expect(h.timers.filter((t) => !t.cleared)).toHaveLength(2);
    const [t1, t2] = h.timers;

    h.engine.destroy();
    expect(t1!.cleared).toBe(true);
    expect(t2!.cleared).toBe(true);

    h.hubRequest.mockClear();
    h.listPeerSessions.mockClear();
    h.updateBinding.mockClear();
    h.setTimer.mockClear();

    h.engine.onViewed('s-1', true);
    h.engine.onViewed('s-1', false);
    h.engine.markSent('s-1');
    h.engine.onHubOnline();
    h.engine.onNodeOnline('node-a');
    h.engine.onGroupChanged();
    await h.engine.onProgress('T-1', 'rs-9');
    await expect(h.engine.locate('s-1')).resolves.toBe(false);
    await expect(h.engine.syncForward('s-1')).resolves.toBe(0);
    await expect(h.engine.prepare('s-1')).resolves.toBeUndefined();
    t1!.fn();
    await drain();

    expect(h.hubRequest).not.toHaveBeenCalled();
    expect(h.listPeerSessions).not.toHaveBeenCalled();
    expect(h.updateBinding).not.toHaveBeenCalled();
    expect(h.setTimer).not.toHaveBeenCalled();
  });
});

describe('send / stop（远端会话发言与停止）', () => {
  // 第四元 = 预检结束后 timers 的条数。除「未定位」外的用例一处计时器都不该建（从没建过）；
  // 「未定位」会先定位一次（验收缺陷 D2：清单里没有匹配才落到这里）——定位经 waitWithTimeout
  // 建一个 3 秒上限计时器、随定位返回即摘，所以那一例恰有一条且已摘
  const PRECHECK_CASES: Array<[string, (h: Harness) => void, string, number]> = [
    ['没有绑定行', (h) => h.bindings.clear(), REMOTE_SESSION_ERROR_TEXT.notReady, 0],
    [
      '未定位（remoteSessionId 为空、清单里也没有匹配）',
      (h) => h.bindings.set('s-1', makeBinding({ remoteSessionId: null })),
      REMOTE_SESSION_ERROR_TEXT.notReady,
      1,
    ],
    ['hub 不在线', (h) => h.setHubState('disconnected'), REMOTE_SESSION_ERROR_TEXT.offline, 0],
    ['对端不在线', (h) => h.onlineNodes.delete('node-a'), REMOTE_SESSION_ERROR_TEXT.offline, 0],
    [
      'gone',
      (h) => h.bindings.set('s-1', makeBinding({ gone: true })),
      REMOTE_SESSION_ERROR_TEXT.gone,
      0,
    ],
    ['hub 协议 1.14', (h) => h.setHubProtoVer('1.14.0'), REMOTE_SESSION_ERROR_TEXT.oldVersion, 0],
    ['hub 协议 null', (h) => h.setHubProtoVer(null), REMOTE_SESSION_ERROR_TEXT.oldVersion, 0],
    [
      '对端协议已知且 < 1.15',
      (h) => h.setPeerProtoVer('1.14.0'),
      REMOTE_SESSION_ERROR_TEXT.oldVersion,
      0,
    ],
  ];

  it.each(PRECHECK_CASES)(
    'send 预检：%s → 抛人话、hubRequest 未被调、无落库、计时器条数如约',
    async (_label, mutate, text, expectedTimers) => {
      const h = createHarness();
      mutate(h);
      await expect(h.engine.send('s-1', '你好')).rejects.toThrow(text);
      expect(h.hubRequest).not.toHaveBeenCalled();
      expect(h.insertOwnMessage).not.toHaveBeenCalled();
      expect(h.pushMessageRow).not.toHaveBeenCalled();
      expect(h.touchSession).not.toHaveBeenCalled();
      expect(h.applyTitle).not.toHaveBeenCalled();
      expect(h.timers).toHaveLength(expectedTimers);
      expect(h.timers.every((t) => t.cleared)).toBe(true);
    },
  );

  it('对端协议未知（null）→ 不拦、照常发 RPC（hub 拒绝时原话抛出）', async () => {
    const h = createHarness({ peerProtoVer: null });
    h.hubRequest.mockRejectedValueOnce(new RpcRemoteError('forbidden', '不允许对该会话发言'));
    await expect(h.engine.send('s-1', '你好')).rejects.toThrow('不允许对该会话发言');
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.hubRequest.mock.calls[0]![0]).toBe('session.send');
  });

  it.each([
    ['对端会话换了', { remoteSessionId: 'rs-9' }],
    ['节点换了', { nodeId: 'node-b' }],
  ] as Array<[string, Partial<ReturnType<typeof makeBinding>>]>)(
    '%s（await peerProtoVer 期间）→ 重读绑定行后抛 notReady、不发请求不落库',
    async (_label, patch) => {
      const h = createHarness();
      const peer = deferred<string | null>();
      h.peerProtoVer.mockReturnValueOnce(peer.promise);

      const sending = h.engine.send('s-1', '你好');
      await drain();
      expect(h.hubRequest).not.toHaveBeenCalled();

      h.bindings.set('s-1', makeBinding(patch));
      peer.resolve('1.15.0');

      await expect(sending).rejects.toThrow(REMOTE_SESSION_ERROR_TEXT.notReady);
      expect(h.hubRequest).not.toHaveBeenCalled();
      expect(h.insertOwnMessage).not.toHaveBeenCalled();
      expect(h.pushMessageRow).not.toHaveBeenCalled();
      expect(h.touchSession).not.toHaveBeenCalled();
      expect(h.applyTitle).not.toHaveBeenCalled();
      expect(h.timers).toHaveLength(0);
    },
  );

  it('预检通过：发 session.send、返回 mode、落 owner 行并推/touch/命名、挂轮询', async () => {
    const h = createHarness();
    h.hubRequest.mockResolvedValueOnce({ accepted: true, mode: 'steer' });

    await expect(h.engine.send('s-1', '你好')).resolves.toEqual({ mode: 'steer' });

    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    const [method, rawPayload, timeoutMs] = h.hubRequest.mock.calls[0]!;
    expect(method).toBe('session.send');
    expect(timeoutMs).toBe(SESSION_CONTROL_RPC_TIMEOUT_MS);
    const payload = rawPayload as Record<string, unknown>;
    expect(payload).toMatchObject({
      groupId: 'g-1',
      targetNodeId: 'node-a',
      sessionId: 'rs-1',
      body: '你好',
    });
    expect(payload.clientMessageId).toMatch(UUID_RE);
    const clientMessageId = payload.clientMessageId as string;

    expect(h.insertOwnMessage).toHaveBeenCalledTimes(1);
    expect(h.insertOwnMessage).toHaveBeenCalledWith({
      sessionId: 's-1',
      id: clientMessageId,
      body: '你好',
    });
    const row = h.messages.get(clientMessageId);
    expect(row).toMatchObject({
      id: clientMessageId,
      sessionId: 's-1',
      sender: 'owner',
      body: '你好',
    });
    expect(h.pushMessageRow).toHaveBeenCalledTimes(1);
    expect(h.pushMessageRow.mock.calls[0]![0]).toEqual(row);
    expect(h.touchSession).toHaveBeenCalledTimes(1);
    expect(h.touchSession).toHaveBeenCalledWith('s-1');
    expect(h.applyTitle).toHaveBeenCalledTimes(1);
    expect(h.applyTitle).toHaveBeenCalledWith('s-1', '你好');

    // 发送成功后即使没被看着也挂上了轮询计时器
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.ms).toBe(REMOTE_POLL_MS);
    expect(h.timers[0]!.cleared).toBe(false);
  });

  it('应答兼容 { ok:true, payload } 包装；mode 缺省 → 返回 {}', async () => {
    const h = createHarness();
    h.hubRequest.mockResolvedValueOnce({ ok: true, payload: { accepted: true } });
    await expect(h.engine.send('s-1', '嗨')).resolves.toEqual({});
    expect(h.insertOwnMessage).toHaveBeenCalledTimes(1);
  });

  it('绑定行 groupId 为空串 → 载荷不带 groupId 键（对端版本未知，不询问）', async () => {
    const h = createHarness({ bindings: [makeBinding({ groupId: '' })] });
    h.hubRequest.mockResolvedValueOnce({ accepted: true });
    await h.engine.send('s-1', '你好');
    const payload = h.hubRequest.mock.calls[0]![1] as Record<string, unknown>;
    expect('groupId' in payload).toBe(false);
    expect(h.peerProtoVer).not.toHaveBeenCalled();
  });

  it('不重复落行：RPC 悬停期间同步已复制消息头 → 收尾不再插入、不推送、不 touch/命名', async () => {
    const h = createHarness();
    const request = deferred<unknown>();
    h.hubRequest.mockReturnValueOnce(request.promise);

    const sending = h.engine.send('s-1', '你好');
    await drain();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    const clientMessageId = (h.hubRequest.mock.calls[0]![1] as { clientMessageId: string })
      .clientMessageId;
    h.messages.set(
      clientMessageId,
      makeMessageRow({ id: clientMessageId, sessionId: 's-1', body: '你好', sender: 'owner' }),
    );

    request.resolve({ accepted: true, mode: 'turn' });
    await expect(sending).resolves.toEqual({ mode: 'turn' });
    expect(h.insertOwnMessage).not.toHaveBeenCalled();
    expect(h.pushMessageRow).not.toHaveBeenCalled();
    expect(h.touchSession).not.toHaveBeenCalled();
    expect(h.applyTitle).not.toHaveBeenCalled();
    expect(h.messages.size).toBe(1);
    expect(h.timers).toHaveLength(1);
  });

  it('hubRequest 以 RpcRemoteError 拒绝 → 抛其 message，不落行不 touch/命名', async () => {
    const h = createHarness();
    h.hubRequest.mockRejectedValueOnce(new RpcRemoteError('node_offline', '对端节点不在线'));
    await expect(h.engine.send('s-1', '你好')).rejects.toThrow('对端节点不在线');
    expect(h.insertOwnMessage).not.toHaveBeenCalled();
    expect(h.pushMessageRow).not.toHaveBeenCalled();
    expect(h.touchSession).not.toHaveBeenCalled();
    expect(h.applyTitle).not.toHaveBeenCalled();
    expect(h.timers).toHaveLength(0);
  });

  it('应答不成形 → 抛错，不落行', async () => {
    const h = createHarness();
    h.hubRequest.mockResolvedValueOnce({ accepted: false });
    await expect(h.engine.send('s-1', '你好')).rejects.toThrow('session.send');
    expect(h.insertOwnMessage).not.toHaveBeenCalled();
    expect(h.pushMessageRow).not.toHaveBeenCalled();
    expect(h.touchSession).not.toHaveBeenCalled();
    expect(h.applyTitle).not.toHaveBeenCalled();
  });

  it.each(PRECHECK_CASES)(
    'stop 预检：%s → 抛人话、hubRequest 未被调、计时器条数如约',
    async (_label, mutate, text, expectedTimers) => {
      const h = createHarness();
      mutate(h);
      await expect(h.engine.stop('s-1')).rejects.toThrow(text);
      expect(h.hubRequest).not.toHaveBeenCalled();
      expect(h.timers).toHaveLength(expectedTimers);
      expect(h.timers.every((t) => t.cleared)).toBe(true);
    },
  );

  it('stop：发 session.stop（带 groupId），应答 ok → resolve；请求超时 = SESSION_CONTROL_RPC_TIMEOUT_MS', async () => {
    const h = createHarness();
    h.hubRequest.mockResolvedValueOnce({ ok: true });
    await expect(h.engine.stop('s-1')).resolves.toBeUndefined();
    expect(h.hubRequest).toHaveBeenCalledTimes(1);
    expect(h.hubRequest).toHaveBeenCalledWith(
      'session.stop',
      {
        groupId: 'g-1',
        targetNodeId: 'node-a',
        sessionId: 'rs-1',
      },
      SESSION_CONTROL_RPC_TIMEOUT_MS,
    );
  });

  it('stop：groupId 为空串 → 载荷不带该键', async () => {
    const h = createHarness({ bindings: [makeBinding({ groupId: '' })] });
    h.hubRequest.mockResolvedValueOnce({ ok: true });
    await h.engine.stop('s-1');
    const payload = h.hubRequest.mock.calls[0]![1] as Record<string, unknown>;
    expect('groupId' in payload).toBe(false);
    expect(payload).toEqual({ targetNodeId: 'node-a', sessionId: 'rs-1' });
  });

  it('stop：RpcRemoteError 拒绝 → 抛出其 message', async () => {
    const h = createHarness();
    h.hubRequest.mockRejectedValueOnce(
      new RpcRemoteError('peer_version_unsupported', '对方节点版本不支持'),
    );
    await expect(h.engine.stop('s-1')).rejects.toThrow('对方节点版本不支持');
  });

  it('stop：应答不成形 → 抛错', async () => {
    const h = createHarness();
    h.hubRequest.mockResolvedValueOnce({ ok: false });
    await expect(h.engine.stop('s-1')).rejects.toThrow('session.stop');
  });
});

// 请求超时按方法抬高（hub 1.15 任务 8，设计 2026-12-27 §6.6）：hub 转发 session.events 的缺省
// 超时 30 秒、send / stop 15 秒；studio 引擎此前用 hubRequest 的缺省 10 秒——慢链路上一页最多
// 2.5 MiB 的 session.events 每次都在 studio 侧先超时，同一页反复重试、永远追不平。引擎按方法把
// 请求超时抬到恒高于 hub 的转发超时（events 90 秒 / send·stop 75 秒，按 session-wire 镜像里的
// 协议常量 + 60 秒传输余量推导——余量盖的是应答回传的时间，hub 的转发超时仍是不应答时的实际上限），
// hub 的明确错误先到。prepare 的 3 秒上限（REMOTE_PREPARE_TIMEOUT_MS）与
// 「每会话至多一轮在途」不变——由上面 prepare / 防叠加两组既有用例把守。
describe('请求超时按方法抬高（hub 1.15 任务 8，设计 2026-12-27 §6.6）', () => {
  it('session.events：每次调用的第三参都是 SESSION_EVENTS_RPC_TIMEOUT_MS（多页逐页都带）', async () => {
    const h = createHarness({
      bindings: [makeBinding({ lastRemoteSeq: 0, historyExhausted: false })],
    });
    h.hubRequest
      .mockResolvedValueOnce(makePage([1], { hasMore: true }))
      .mockResolvedValueOnce(makePage([2], { hasMore: true }))
      .mockResolvedValueOnce(makePage([3], { hasMore: false }));
    await expect(h.engine.syncForward('s-1')).resolves.toBe(3);
    expect(h.hubRequest).toHaveBeenCalledTimes(3);
    expect(h.hubRequest.mock.calls.map((call) => [call[0], call[2]])).toEqual([
      ['session.events', SESSION_EVENTS_RPC_TIMEOUT_MS],
      ['session.events', SESSION_EVENTS_RPC_TIMEOUT_MS],
      ['session.events', SESSION_EVENTS_RPC_TIMEOUT_MS],
    ]);
  });

  describe('真 client 关联器 + 假计时器（超时语义是生产的，不是测试仿写的）', () => {
    let hub: RealClientHub | null = null;

    beforeEach(() => {
      // 只伪造 setTimeout / setInterval：drain() 靠真 setImmediate 让微任务走完
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      hub = createRealClientHub();
    });

    afterEach(() => {
      hub?.stop();
      hub = null;
      vi.useRealTimers();
    });

    function realHub(): RealClientHub {
      if (hub === null) throw new Error('真 client 夹具未就绪');
      return hub;
    }

    /** 引擎端口的 hubRequest 直接接到真 client.request 上 */
    function harnessOnRealClient(): Harness {
      const real = realHub();
      const h = createHarness();
      h.hubRequest.mockImplementation((method, payload, timeoutMs) =>
        real.request(method, payload, timeoutMs),
      );
      return h;
    }

    /** 发一次 session.events：返回在途的那一轮与请求信封（调用返回时帧已上行） */
    function requestEventsPage(h: Harness): { round: Promise<number>; req: RequestEnvelope } {
      const real = realHub();
      const sentBefore = real.sentCount();
      const round = h.engine.syncForward('s-1');
      return { round, req: real.requestAfter(sentBefore) };
    }

    it('session.events：89 秒才返回的页不算超时——游标推进、零 warn（缺省 10 秒在这里早已超时）', async () => {
      const h = harnessOnRealClient();
      const { round, req } = requestEventsPage(h);
      expect(req.method).toBe('session.events');

      // 慢链路上的大页：89 秒内 hub 没有应答
      vi.advanceTimersByTime(89_000);
      realHub().reply(req, makePage([1, 2], { hasMore: false }));

      await expect(round).resolves.toBe(2);
      expect(h.replicate).toHaveBeenCalledTimes(1);
      expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(2);
      expect(h.bindings.get('s-1')?.historyExhausted).toBe(true);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(h.hubRequest).toHaveBeenCalledWith(
        'session.events',
        expect.anything(),
        SESSION_EVENTS_RPC_TIMEOUT_MS,
      );
    });

    it('session.events：89.999 秒返回仍不算超时；到 90 秒无应答才按「请求超时」失败（游标不推进、不标 gone）', async () => {
      // 上界：89.999 秒时请求还活着
      {
        const h = harnessOnRealClient();
        const { round, req } = requestEventsPage(h);
        vi.advanceTimersByTime(SESSION_EVENTS_RPC_TIMEOUT_MS - 1);
        realHub().reply(req, makePage([5], { hasMore: false }));
        await expect(round).resolves.toBe(5);
        expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(5);
      }

      // 下界：到点仍无应答 → 超时（是抬高，不是取消）；引擎按普通错误收尾、不标 gone
      const h = harnessOnRealClient();
      const { round } = requestEventsPage(h);
      vi.advanceTimersByTime(SESSION_EVENTS_RPC_TIMEOUT_MS);
      await expect(round).resolves.toBe(0);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        '拉取事件失败',
        expect.objectContaining({
          sessionId: 's-1',
          code: 'error',
          error: '请求超时：session.events',
        }),
      );
      expect(h.replicate).not.toHaveBeenCalled();
      expect(h.bindings.get('s-1')?.lastRemoteSeq).toBe(0);
      expect(h.bindings.get('s-1')?.gone).toBe(false);
    });

    it('session.send / session.stop：74 秒返回不算超时；到 75 秒无应答才拒绝「请求超时」（超时的 send 不落行）', async () => {
      const h = harnessOnRealClient();
      const real = realHub();

      // send：74 秒后 hub 才应答 → 照常落 owner 行
      let sentBefore = real.sentCount();
      const sending = h.engine.send('s-1', '你好');
      await drain();
      const sendReq = real.requestAfter(sentBefore);
      expect(sendReq.method).toBe('session.send');
      vi.advanceTimersByTime(74_000);
      real.reply(sendReq, { accepted: true, mode: 'turn' });
      await expect(sending).resolves.toEqual({ mode: 'turn' });
      expect(h.insertOwnMessage).toHaveBeenCalledTimes(1);

      // stop：74 秒后 hub 才应答 → resolve
      sentBefore = real.sentCount();
      const stopping = h.engine.stop('s-1');
      await drain();
      const stopReq = real.requestAfter(sentBefore);
      expect(stopReq.method).toBe('session.stop');
      vi.advanceTimersByTime(74_000);
      real.reply(stopReq, { ok: true });
      await expect(stopping).resolves.toBeUndefined();

      // 到 75 秒仍无应答 → 按超时拒绝（send / stop 各一条）；超时的 send 不落行
      const hangingSend = h.engine.send('s-1', '还在吗');
      await drain();
      vi.advanceTimersByTime(SESSION_CONTROL_RPC_TIMEOUT_MS);
      await expect(hangingSend).rejects.toThrow('请求超时：session.send');
      const hangingStop = h.engine.stop('s-1');
      await drain();
      vi.advanceTimersByTime(SESSION_CONTROL_RPC_TIMEOUT_MS);
      await expect(hangingStop).rejects.toThrow('请求超时：session.stop');
      expect(h.insertOwnMessage).toHaveBeenCalledTimes(1);
    });
  });
});
