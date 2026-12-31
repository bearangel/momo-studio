// electron/tests/hub/remote-session-engine-wiring.test.ts
//
// hub 上线 → 远端会话引擎未定位绑定行补查 的行为锁（远端会话 · 步 1 任务 8b 修复轮）：
// client 先 setState('online')（触发 onStateChange）再回调 onHelloSnapshot（写入
// presenceSeed）——只有快照到达之后的 onHubOnline() 才能让 nodeOnline(对端) 为真、
// 发出 view.sessions。本文件用真库（AP_USER_DATA_DIR 临时库 + runMigrations）+
// 假 client（只替身网络边界）+ 真实 hub/index 装配驱动 initHub。
// 另锁 session.* 的请求超时经生产装配（引擎 → 端口 → hub/index 的 hubRequest）到达
// client.request（hub 1.15 任务 8，设计 2026-12-27 §6.6）：events 90 秒、send / stop 75 秒。
// 验收缺陷修复（2026-12-27 Task 11a）经同一套生产装配（manager.remoteSessionEngine()）再锁一遍：
//   - D1：进度拍的 taskId 是委派 id（≠ 本地任务 id）→ 生产端口 + 真库仍绑到跟踪会话
//   - D2：打开（onViewed true）即定位、未定位时发言先定位
//   - D6：自身协议包 1.14 时 session.* 一个都不发；生产端口的 ownProtoVer 读协议包的
//     PROTOCOL_VERSION（当前 pin 未升，替身值缺省 1.15.0）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __setElectronApisForTest } from '../../src/main/electron-access';

interface CapturedOpts {
  onStateChange(state: string, err?: string, errCode?: string): void;
  onEvent(evt: unknown): void;
  onHelloSnapshot?: (nodes: Array<{ nodeId: string; nodeName: string }>) => void;
  /** 被动应答器（生产 = handleHubRequest；B1 锁经它驱动 session.open） */
  onRequest?: (req: { v: number; kind: string; id: string; method: string; payload: unknown }) => Promise<{ ok: boolean; payload: unknown }>;
}

interface FakeClientRecord {
  opts: CapturedOpts;
  state: string;
  protoVer: string | null;
  /** 每次经 hub/index 的 hubRequest 到达 client.request 的调用（timeoutMs = 第三参原样） */
  requests: Array<{ method: string; payload: unknown; timeoutMs: number | undefined }>;
}

const m = vi.hoisted(() => ({
  clients: [] as FakeClientRecord[],
  viewSessionsResponse: { sessions: [] as Array<Record<string, unknown>> },
  /** 协议包自报版本（PROTOCOL_VERSION 的替身）；用例改成 1.14.0 验自身版本预检（验收缺陷 D6） */
  ownProtoVer: '1.15.0',
  /** hub 对 session.events 回 forbidden（对端退组——「被拒即停」与复验残留 D5 的夹具开关） */
  rejectEvents: false,
}));

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/main/hub/creds', () => ({
  getDeviceToken: vi.fn(async () => 'tok'),
  setDeviceToken: vi.fn(async () => undefined),
  clearDeviceToken: vi.fn(async () => undefined),
}));

// 协议包版本的替身：当前 pin（v0.7.7 / 协议 1.14.0）下 PROTOCOL_VERSION 是 1.14.0，引擎的
// 自身版本预检会让 session.* 一个都不发——本文件要验的是装配与真库，不是 pin。缺省换成
// 1.15.0（与假 client 的 hub 版本一致）；其余导出原样
vi.mock('../../src/main/hub/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/hub/protocol')>();
  return {
    ...actual,
    get PROTOCOL_VERSION(): string {
      return m.ownProtoVer;
    },
  };
});

// 假 client：只替身网络边界；onHelloSnapshot / view.sessions 应答由用例驱动。
vi.mock('../../src/main/hub/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/hub/client')>();
  return {
    ...actual,
    createHubClient: (opts: CapturedOpts) => {
      const rec: FakeClientRecord = {
        opts,
        state: 'disconnected',
        protoVer: '1.15.0',
        requests: [],
      };
      m.clients.push(rec);
      return {
        start: (): void => {
          rec.state = 'connecting';
        },
        stop: (): void => {
          rec.state = 'disconnected';
        },
        state: (): string => rec.state,
        hubProtoVer: (): string | null => rec.protoVer,
        request: async (method: string, payload: unknown, timeoutMs?: number): Promise<unknown> => {
          rec.requests.push({ method, payload, timeoutMs });
          if (method === 'view.sessions') return m.viewSessionsResponse;
          // session.* 的成功应答（引擎解析器认的最小形状）与空组清单（peerProtoVer 问一次 group.list）
          if (method === SESSION_RPC.events) {
            if (m.rejectEvents) throw new RpcRemoteError('forbidden', '仅该会话所属委派的发起方可访问');
            return { events: [], messages: [], agents: [], hasMore: false, pageMaxSeq: 0 };
          }
          if (method === SESSION_RPC.send) return { accepted: true };
          if (method === RPC.group.list) return { groups: [] };
          return { ok: true };
        },
      };
    },
    enrollOverHttp: vi.fn(async () => ({
      nodeId: 'self-node',
      deviceToken: 'tok',
    })),
  };
});

import * as manager from '../../src/main/hub/index';
import { createRemoteSessionEnginePorts } from '../../src/main/hub/remote-session-engine-ports';
import { RpcRemoteError } from '../../src/main/hub/client';
import { logger } from '../../src/main/logger';
import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { insertSession } from '../../src/main/storage/sessions/repo';
import {
  getRemoteBinding,
  insertRemoteBinding,
} from '../../src/main/storage/sessions/remote-bindings';
import { insertTask, updateTask } from '../../src/main/storage/tasks/repo';
import { setInsertMessageSink } from '../../src/main/storage/messages/repo';
import { createHubConfigStore } from '../../src/main/hub/config-store';
import { EVT, VIEW_RPC, RPC } from '../../src/main/hub/protocol';
import { SESSION_RPC, SESSION_EVENT_NAMES } from '../../src/main/hub/session-wire';
import { insertHumanRequest, getHumanRequest, listPendingBySession } from '../../src/main/storage/tasks/human-requests-repo';
import { requestHuman, setToolGateHandler } from '../../src/main/task/lifecycle-runs';
import { upsertRemoteOwner } from '../../src/main/storage/sessions/remote-owners';
import { requestPermission, resolvePermissionToolGate, __resetPermissionServiceForTest } from '../../src/main/sandbox/permissions/service';
import { handleToolGateAnswer } from '../../src/main/sandbox/write-blocked-emit';
import { listWorkspaceGrants } from '../../src/main/sandbox/permissions/store';
import { getRemoteOwner } from '../../src/main/storage/sessions/remote-owners';

let tmpRoot = '';
let sessionId = '';
/** 外派任务的本地任务 id（T-xxx；与委派 id D-1 不同形——验收缺陷 D1 的夹具前提） */
let localTaskId = '';

/** 对端会话清单里那条「本委派的执行会话」 */
const PEER_SESSION_ROW = {
  sessionId: 'rs-peer-1',
  title: '对端会话',
  lastSeq: 9,
  delegationId: 'D-1',
  updatedAt: 1,
};

/** 等异步链（定位 / 同步轮 / 推送）走完——没有真计时器参与 */
function settle(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-remote-engine-wiring-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  __setElectronApisForTest({ BrowserWindow: { getAllWindows: () => [] } });
  // 复位模块级单例（client / presenceSeed）/ 清配置（DB 已就绪）
  await manager.hubForget();
  m.clients.length = 0;
  m.ownProtoVer = '1.15.0';
  m.rejectEvents = false;
  getDb()
    .prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)')
    .run('ws-1', 'WS', path.join(tmpRoot, 'ws'), '@owner:home');
  sessionId = insertSession({
    workspaceId: 'ws-1',
    title: '跟踪会话',
    kind: 'task_execution',
  }).id;
  // 未定位的绑定行（remote_session_id 为空），nodeId 指向对端
  insertRemoteBinding({
    sessionId,
    origin: 'delegation',
    nodeId: 'node-peer',
    groupId: 'g-1',
    workspaceName: 'WS',
  });
  // 外派任务行（定位补查按 execution_session_id + delegation_role='out' 取）
  const task = insertTask({
    workspaceId: 'ws-1',
    title: '外派任务',
    creatorUserId: '@owner:home',
    delegationId: 'D-1',
    executionSessionId: sessionId,
  });
  updateTask(task.id, { delegationRole: 'out' });
  localTaskId = task.id;
  createHubConfigStore(getDb()).write({
    hubUrl: 'https://h:8787',
    nodeName: '主节点',
    nodeId: 'self-node',
  });
  m.viewSessionsResponse = { sessions: [{ ...PEER_SESSION_ROW }] };
});

afterEach(() => {
  manager.stopHub();
  setInsertMessageSink(null);
  __setElectronApisForTest(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('hub 上线：hello 快照就绪后才补查未定位绑定行', () => {
  it('只触发 onStateChange(online) 不发 view.sessions；onHelloSnapshot([对端]) 后发一次且 targetNodeId 为对端', async () => {
    await manager.initHub();
    expect(m.clients).toHaveLength(1);
    const rec = m.clients[0]!;
    const viewCalls = () => rec.requests.filter((r) => r.method === VIEW_RPC.sessions);

    // 真实 client 的 hello 成功顺序：先 setState('online')（触发 onStateChange），
    // 快照回调 onHelloSnapshot 还没来。
    rec.state = 'online';
    rec.opts.onStateChange('online');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(viewCalls()).toHaveLength(0);
    expect(getRemoteBinding(sessionId)!.remoteSessionId).toBeNull();

    // 快照到达（对端开机时已在线——之后不会再有 node.online 事件）
    rec.opts.onHelloSnapshot!([{ nodeId: 'node-peer', nodeName: '对端' }]);
    await vi.waitFor(() => {
      expect(viewCalls()).toHaveLength(1);
    });
    expect(viewCalls()[0]!.payload).toEqual({
      targetNodeId: 'node-peer',
      workspaceName: 'WS',
      limit: 50,
      groupId: 'g-1',
    });
    await vi.waitFor(() => {
      expect(getRemoteBinding(sessionId)!.remoteSessionId).toBe('rs-peer-1');
    });
  });
});

describe('session.* 的请求超时经生产装配透传（hub 1.15 任务 8，设计 2026-12-27 §6.6）', () => {
  it('引擎 → 生产端口 → hub/index 的 hubRequest → client.request：events 90 秒、send / stop 75 秒（其余方法不带超时）', async () => {
    await manager.initHub();
    expect(m.clients).toHaveLength(1);
    const rec = m.clients[0]!;
    const recOf = (method: string) => rec.requests.filter((r) => r.method === method);
    const located = async (): Promise<void> => {
      rec.state = 'online';
      rec.opts.onStateChange('online');
      rec.opts.onHelloSnapshot!([{ nodeId: 'node-peer', nodeName: '对端' }]);
      await vi.waitFor(() => {
        expect(getRemoteBinding(sessionId)!.remoteSessionId).toBe('rs-peer-1');
      });
    };
    await located();
    // 定位用的 view.sessions 不带超时（既有调用走 client 的缺省 10 秒）
    expect(recOf(VIEW_RPC.sessions).map((r) => r.timeoutMs)).toEqual([undefined]);

    // 被看着 → 同步一轮（session.events）；发言与停止各一次——都经 hub/index 的 remoteSessionEngine()
    // 装配（引擎 → 生产端口 → hubRequest<T>(method, payload, timeoutMs) → client.request）
    const engine = manager.remoteSessionEngine();
    engine.onViewed(sessionId, true);
    await expect(engine.send(sessionId, '你好')).resolves.toEqual({});
    await expect(engine.stop(sessionId)).resolves.toBeUndefined();

    expect(recOf(SESSION_RPC.events).length).toBeGreaterThanOrEqual(1);
    expect(recOf(SESSION_RPC.send)).toHaveLength(1);
    expect(recOf(SESSION_RPC.stop)).toHaveLength(1);
    // 钉字面值（hub 的转发超时 + 60 秒传输余量 = events 90 秒、send / stop 75 秒）——不引用引擎的常量，
    // 免得常量缺失 / 为 undefined 时断言空转；「按协议常量 + 余量推导」由引擎单测的常量用例把守
    expect(new Set(recOf(SESSION_RPC.events).map((r) => r.timeoutMs))).toEqual(new Set([90_000]));
    expect(recOf(SESSION_RPC.send)[0]!.timeoutMs).toBe(75_000);
    expect(recOf(SESSION_RPC.stop)[0]!.timeoutMs).toBe(75_000);
    expect(recOf(RPC.group.list).map((r) => r.timeoutMs)).toEqual([undefined, undefined]);
  });
});

// ── 验收缺陷修复（2026-12-27 Task 11a）：经同一套生产装配（manager.remoteSessionEngine()）再锁一遍 ──

/** 起一个已握手的假 hub（online + 对端在在线快照里），返回它的请求记录 */
async function bringPeerOnline(): Promise<FakeClientRecord> {
  await manager.initHub();
  const rec = m.clients[0]!;
  rec.state = 'online';
  rec.opts.onStateChange('online');
  rec.opts.onHelloSnapshot!([{ nodeId: 'node-peer', nodeName: '对端' }]);
  return rec;
}

function requestsOf(rec: FakeClientRecord, method: string): Array<{ method: string; payload: unknown; timeoutMs: number | undefined }> {
  return rec.requests.filter((r) => r.method === method);
}

describe('D1：进度拍的 taskId 是委派 id——经生产端口与真库仍绑到跟踪会话', () => {
  it('onProgress(委派 id, 对端会话 id)：绑定行写上对端会话；本地任务 id 口径照旧；两个都不是 → 不动', async () => {
    await manager.initHub();
    // 夹具前提：本地任务 id（T-xxx）与委派 id（D-1）是两个不同的值
    expect(localTaskId).toMatch(/^T-\d+$/);
    expect(localTaskId).not.toBe('D-1');
    expect(getRemoteBinding(sessionId)!.remoteSessionId).toBeNull();

    // hub 的 task.progress 事件口径：taskId = 委派 id
    await manager.remoteSessionEngine().onProgress('D-1', 'rs-from-progress');
    expect(getRemoteBinding(sessionId)!.remoteSessionId).toBe('rs-from-progress');

    // 本地任务 id 口径照旧可达同一个跟踪会话
    await manager.remoteSessionEngine().onProgress(localTaskId, 'rs-from-progress-2');
    expect(getRemoteBinding(sessionId)!.remoteSessionId).toBe('rs-from-progress-2');

    // 既不是本地任务 id、也不是委派 id → 什么都不做、不抛
    await manager.remoteSessionEngine().onProgress('00000000-0000-4000-8000-000000000000', 'rs-x');
    expect(getRemoteBinding(sessionId)!.remoteSessionId).toBe('rs-from-progress-2');
  });
});

describe('D2：打开即定位、未定位时发言先定位', () => {
  /**
   * 复现「任务先跑完才打开」：hello 快照那一刻的补查找不到（B 上还没有会话），绑定行留在
   * 未定位——此前只有 hub 重连 / 节点上线 / getMessages 才会再定位。
   */
  async function seedUnlocatedAfterHello(): Promise<FakeClientRecord> {
    m.viewSessionsResponse = { sessions: [] };
    const rec = await bringPeerOnline();
    await vi.waitFor(() => {
      expect(requestsOf(rec, VIEW_RPC.sessions)).toHaveLength(1);
    });
    await settle();
    expect(getRemoteBinding(sessionId)!.remoteSessionId).toBeNull();
    // B 上的执行会话出现了（之后的补查能找到）
    m.viewSessionsResponse = { sessions: [{ ...PEER_SESSION_ROW }] };
    return rec;
  }

  it('没走 getMessages：onViewed(true) 自己定位并同步一轮', async () => {
    const rec = await seedUnlocatedAfterHello();

    manager.remoteSessionEngine().onViewed(sessionId, true);

    await vi.waitFor(() => {
      expect(getRemoteBinding(sessionId)!.remoteSessionId).toBe('rs-peer-1');
    });
    await vi.waitFor(() => {
      expect(requestsOf(rec, SESSION_RPC.events).length).toBeGreaterThanOrEqual(1);
    });
    expect(requestsOf(rec, SESSION_RPC.events)[0]!.payload).toMatchObject({
      sessionId: 'rs-peer-1',
      targetNodeId: 'node-peer',
    });
  });

  it('未定位时发言：预检先定位再发 session.send（不再直接报「还没定位」）', async () => {
    const rec = await seedUnlocatedAfterHello();

    await expect(manager.remoteSessionEngine().send(sessionId, '你好')).resolves.toEqual({});

    expect(getRemoteBinding(sessionId)!.remoteSessionId).toBe('rs-peer-1');
    expect(requestsOf(rec, SESSION_RPC.send)).toHaveLength(1);
    expect(requestsOf(rec, SESSION_RPC.send)[0]!.payload).toMatchObject({
      sessionId: 'rs-peer-1',
      body: '你好',
    });
  });
});

describe('D6：自身协议版本预检经生产装配', () => {
  // Task 11a 评审 E6：文案改成面向用户的「升级应用」，不带版本号与「协议包」字样（钉字面值）
  const OWN_TOO_OLD_TEXT = '当前 Momo Studio 版本过旧，暂不支持远端会话，请升级应用';

  it('生产端口的 ownProtoVer 返回协议包的 PROTOCOL_VERSION（pin 一升预检自动放行，不写死数字）', () => {
    const makePorts = () =>
      createRemoteSessionEnginePorts({
        clientState: () => 'online',
        hubRequest: async () => ({}),
        nodeOnline: () => false,
        hubProtoVer: () => null,
      });
    m.ownProtoVer = '1.16.0';
    expect(makePorts().ownProtoVer()).toBe('1.16.0');
    m.ownProtoVer = '1.14.0';
    expect(makePorts().ownProtoVer()).toBe('1.14.0');
  });

  it('自身协议包 1.14 接 hub 1.15：被看着的已定位会话零 session.events 轮询，send / stop 回版本人话', async () => {
    m.ownProtoVer = '1.14.0';
    const rec = await bringPeerOnline();
    await vi.waitFor(() => {
      expect(getRemoteBinding(sessionId)!.remoteSessionId).toBe('rs-peer-1');
    });

    const engine = manager.remoteSessionEngine();
    engine.onViewed(sessionId, true);
    await settle();
    await expect(engine.send(sessionId, '你好')).rejects.toThrow(OWN_TOO_OLD_TEXT);
    await expect(engine.stop(sessionId)).rejects.toThrow(OWN_TOO_OLD_TEXT);
    await settle();

    // 定位用的 view.sessions（1.13 的查看通道）照发；session.* 一个都没发出去
    expect(requestsOf(rec, VIEW_RPC.sessions).length).toBeGreaterThanOrEqual(1);
    expect(rec.requests.filter((r) => r.method.startsWith('session.'))).toHaveLength(0);
  });
});

// ── 复验残留 D5（hub 1.15 Task 13）：hub 的 group.changed 接到引擎 ──
// 对端退组期间任务跑完、之后才重新入组：没有进度拍，「被拒即停」的轮询此前不自动恢复
//（界面停在过时的「执行中」，直到用户切走再切回）。经真实装配锁：hub/index 的 onEvent →
// remoteSessionEngine().onGroupChanged → 生产端口（setInterval 500ms）→ client.request。
// 对照：没有组变更时，被拒之后一个轮询周期内不再有请求（被拒即停仍在）。
describe('D5 残留：hub 的 group.changed 接到引擎', () => {
  /** 生产端口的轮询周期是 500ms——等一个周期多一点 */
  const POLL_QUIET_MS = 900;

  it('被拒停轮询的已定位会话：收到 group.changed 后重新发 session.events（进度拍不在场）', async () => {
    const rec = await bringPeerOnline();
    await vi.waitFor(() => {
      expect(getRemoteBinding(sessionId)!.remoteSessionId).toBe('rs-peer-1');
    });
    const eventsCalls = (): number => requestsOf(rec, SESSION_RPC.events).length;

    // 对端退组：hub 对 session.events 回 forbidden → 被拒即停
    m.rejectEvents = true;
    manager.remoteSessionEngine().onViewed(sessionId, true);
    await vi.waitFor(() => {
      expect(eventsCalls()).toBe(1);
    });
    // 等「被拒即停」处理完（计时器已摘、留了 warn）再开安静窗口——否则重负载下
    // 500ms 的轮询周期可能先于拒绝处理到点，安静窗口的断言会偶红
    await vi.waitFor(() => {
      expect(
        vi.mocked(logger.warn).mock.calls.some(([msg]) => String(msg).includes('拉取事件被拒')),
      ).toBe(true);
    });
    const sinceQuiet = eventsCalls();
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_QUIET_MS));
    expect(eventsCalls()).toBe(sinceQuiet); // 停了：一个轮询周期内没有新请求

    // 对端重新入组（任务在退组期间已跑完——没有进度拍）：hub 广播 group.changed
    //（整分支终审修复波 S6：夹具字面量对齐协议——GroupChangedEvent.kind 是
    // 'joined' | 'left' | 'leaderChanged' | 'bound'，没有 'memberJoined' 这个值）
    m.rejectEvents = false;
    rec.opts.onEvent({
      v: 1,
      kind: 'evt',
      method: EVT.groupChanged,
      payload: { groupId: 'g-1', kind: 'joined', nodeId: 'node-peer' },
    });

    // 修复前：group.changed 只桥给 renderer、引擎没有入口 → 轮询不恢复 → 3 秒内没有新请求（红）
    await vi.waitFor(
      () => {
        expect(eventsCalls()).toBeGreaterThan(sinceQuiet);
      },
      { timeout: 3000 },
    );
    expect(requestsOf(rec, SESSION_RPC.events)[1]!.payload).toMatchObject({
      sessionId: 'rs-peer-1',
      targetNodeId: 'node-peer',
    });
  });

  // 整分支终审修复波 S5：hub/index 把事件所属的组交给引擎按组过滤（源码形态由
  // remote-session-wiring-lock 把守，这里经真实装配锁行为）。
  it('group.changed 按组过滤：别的组的变更不对未定位绑定发 view.sessions；本组的变更才补查；异形载荷（groupId 非字符串）维持处理全部', async () => {
    m.viewSessionsResponse = { sessions: [] }; // 对端清单里没有匹配 → 绑定保持未定位（夹具绑定在 g-1）
    const rec = await bringPeerOnline();
    await vi.waitFor(() => {
      expect(requestsOf(rec, VIEW_RPC.sessions).length).toBeGreaterThanOrEqual(1);
    });
    // 定位是每会话单飞：上一轮要跑完（不只是请求已发出），下一次补查才会真发请求
    await settle();
    await settle();
    const before = requestsOf(rec, VIEW_RPC.sessions).length;
    expect(getRemoteBinding(sessionId)!.remoteSessionId).toBeNull();
    const groupChanged = (payload: Record<string, unknown>): void => {
      rec.opts.onEvent({ v: 1, kind: 'evt', method: EVT.groupChanged, payload });
    };

    // 别的组的变更：不补查（过滤前：全部未定位绑定各发一次）
    groupChanged({ groupId: 'g-other', kind: 'joined', nodeId: 'node-x' });
    await settle();
    await settle();
    expect(requestsOf(rec, VIEW_RPC.sessions).length).toBe(before);

    // 本组的变更：补查一次
    groupChanged({ groupId: 'g-1', kind: 'joined', nodeId: 'node-peer' });
    await vi.waitFor(() => {
      expect(requestsOf(rec, VIEW_RPC.sessions).length).toBe(before + 1);
    });
    await settle();
    await settle();

    // 异形载荷（groupId 不是字符串）：hub/index 不带组 id → 引擎维持处理全部
    groupChanged({ groupId: 42, kind: 'joined', nodeId: 'node-peer' });
    await vi.waitFor(() => {
      expect(requestsOf(rec, VIEW_RPC.sessions).length).toBe(before + 2);
    });
  });
});

// ── 终审修复 A1 / A2（远端会话步 2 / 3 整分支终审修复波）──

/** 把假 client 置于 online（session 键路径的 hub 在线判据） */
async function bringSelfOnline(): Promise<FakeClientRecord> {
  await manager.initHub();
  const rec = m.clients[0]!;
  rec.state = 'online';
  rec.opts.onStateChange('online');
  return rec;
}

describe('终审 A1：session.interventionAnswered 在执行节点接消费（验收 D2 P1）', () => {
  afterEach(() => {
    setToolGateHandler(null);
    __resetPermissionServiceForTest();
  });

  it('question 行：onEvent 注入 → 行 answered、answered_by_node_id = remote:<答方>、答案原文落 answer_json', async () => {
    const rec = await bringSelfOnline();
    const row = insertHumanRequest({ sessionId, kind: 'question', title: 'q', prompt: 'p' });

    // hub 把 session.answer 的 first-wins 落账事件定向发给执行节点（本机）——
    // 此前 onEvent 分支只调主节点侧防御收敛，执行节点上没有绑定行 → 静默丢弃
    rec.opts.onEvent({
      v: 1,
      kind: 'evt',
      method: SESSION_EVENT_NAMES.interventionAnswered,
      payload: {
        sessionId,
        interventionId: row.id,
        answer: { decision: 'approve', text: '同意', scope: 'workspace' },
        answeredBy: 'owner-node',
      },
    });
    await settle();

    const after = getHumanRequest(row.id);
    expect(after!.status).toBe('answered');
    expect(after!.answeredByNodeId).toBe('remote:owner-node');
    expect(JSON.parse(after!.answerJson!)).toMatchObject({
      decision: 'approve',
      text: '同意',
      scope: 'workspace',
    });
  });

  it('tool_gate 行 + 在途权限申请：workspace 粒度授权随事件落地（permission_grant_workspace_*）', async () => {
    const rec = await bringSelfOnline();
    // 权限服务需要窗口广播与流归属（与 sandbox/permissions/service.test.ts 的夹具同形，
    // 只保留本用例需要的最小面）
    const windows = [{ isDestroyed: () => false, webContents: { send: vi.fn() } }];
    __setElectronApisForTest({ BrowserWindow: { getAllWindows: () => windows } });
    // 流归属：messages 行把 stream-iv 映射到本会话（resolveOwnerSession 读它）
    getDb()
      .prepare(
        'INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('msg-iv-1', sessionId, 'agent-test', 'message', '', 'stream-iv', 'ws-1', Date.now(), Date.now());
    // 生产装配的 tool_gate 答复分派（sandbox/ipc.handlers.ts registerSandboxIpc 的
    // handler 表达式同形——本文件不跑主进程全量装配，只装这一段）
    setToolGateHandler((rowId, answer) => resolvePermissionToolGate(rowId, answer) || handleToolGateAnswer(rowId, answer));
    const target = path.join(tmpRoot, 'outside', 'file');
    const pending = requestPermission({
      requestId: 'req-iv-1',
      streamSessionId: 'stream-iv',
      workspaceId: 'ws-1',
      childKey: 'child-1',
      toolName: 'write_file',
      command: 'write',
      resource: {
        kind: 'file_write',
        targets: [{ display: target, canonical: target, match: 'exact' }] as [
          { display: string; canonical: string; match: 'exact' },
        ],
      },
    });
    // 服务落行的 tool_gate 行（interventionId = 本机 human_requests.id）
    const row = listPendingBySession(sessionId)[0]!;
    expect(row.kind).toBe('tool_gate');

    rec.opts.onEvent({
      v: 1,
      kind: 'evt',
      method: SESSION_EVENT_NAMES.interventionAnswered,
      payload: {
        sessionId,
        interventionId: row.id,
        answer: { decision: 'approve', scope: 'workspace' },
        answeredBy: 'owner-node',
      },
    });
    await settle();

    const after = getHumanRequest(row.id);
    expect(after!.status).toBe('answered');
    expect(after!.answeredByNodeId).toBe('remote:owner-node');
    await expect(pending).resolves.toMatchObject({ kind: 'allow', scope: 'workspace' });
    expect(listWorkspaceGrants('ws-1')).toHaveLength(1);
  });
});

describe('终审 A2：会话键端口装配（wireSessionKeyBridgePorts）经 requestHuman 触达 client.request', () => {
  it('登记所有者 + requestHuman（request_created）→ session.intervene 到达假 client（载荷带组与所有者）', async () => {
    // session.intervene 是协议 1.16 的方法——自身版本预检要放行
    m.ownProtoVer = '1.16.0';
    const rec = await bringSelfOnline();
    // 独立 chat 会话（夹具里的跟踪会话挂着外派任务，非 worker 执行会显式早退——
    // 那是分流另一分支的行为，不在本用例范围内）
    const ownSession = insertSession({ workspaceId: 'ws-1', title: '远端会话', kind: 'chat' }).id;
    upsertRemoteOwner({ sessionId: ownSession, ownerNodeId: 'node-owner', groupId: 'g-1' });

    requestHuman({ sessionId: ownSession, kind: 'question', title: 'q', prompt: 'p' });
    await vi.waitFor(() => {
      expect(requestsOf(rec, SESSION_RPC.intervene)).toHaveLength(1);
    });
    expect(requestsOf(rec, SESSION_RPC.intervene)[0]!.payload).toMatchObject({
      groupId: 'g-1',
      ownerNodeId: 'node-owner',
      sessionId: ownSession,
    });
  });
});

// ── 终审修复 B1（= 验收 D4）：子节点 session.open 建会后广播会话列表 ──
// 此前子节点建出远端会话不广播（M5.3 外派建会与主节点 createRemote 都广播）——
// 渲染层对不在列表里的会话直接跳过，子节点用户看不到本机新建的远端会话。
// 经真实装配锁：session.open 走 handleHubRequest 的 session.* 分发（预加载真依赖），
// 登记成功 → pushToMainWindow 推一次 session:listChanged；失败出口（同名工作空间
// 不存在）零推送。观察面 = 假窗口的 webContents.send。
describe('终审 B1：子节点 session.open 建会后广播会话列表（验收 D4）', () => {
  const MIRROR_WS_NAME = '镜像甲';

  /** 种同名工作空间 + 可解析 slug 的成员（resolveAgentInstanceProduct 走真库） */
  function seedMirrorWorkspace(): void {
    const db = getDb();
    db.prepare('INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_provider_id, model_name, icon_emoji) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('def-mirror', '镜像助手', 'mirrored-agent', '1', 'p', null, 'm', '🤖');
    db.prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)')
      .run('ws-mirror', MIRROR_WS_NAME, path.join(tmpRoot, 'ws-mirror'), '@owner:home');
    db.prepare('INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running) VALUES (?, ?, ?, ?, 1)')
      .run('inst-mirror', 'ws-mirror', 'def-mirror', 'agent-mirror');
  }

  it('session.open 成功 → 假窗口恰收一次 session:listChanged；登记行落库', async () => {
    seedMirrorWorkspace();
    const send = vi.fn();
    __setElectronApisForTest({
      BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send } }] },
    });
    await manager.initHub();
    const rec = m.clients[0]!;

    const res = await rec.opts.onRequest!({
      v: 1,
      kind: 'req',
      id: 'rq-open-1',
      method: SESSION_RPC.open,
      payload: {
        fromNodeId: 'n-master',
        groupId: 'g-1',
        workspaceName: MIRROR_WS_NAME,
        target: { agentSlug: 'mirrored-agent' },
      },
    });
    expect(res.ok).toBe(true);
    const sessionId = (res.payload as { session: { sessionId: string } }).session.sessionId;
    expect(typeof sessionId).toBe('string');

    // 广播恰一次（B1）；登记行落库（group_id 非空——open 路径口径）
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('session:listChanged');
    expect(getRemoteOwner(sessionId)).toEqual({ ownerNodeId: 'n-master', groupId: 'g-1' });
  });

  it('open 失败（同名工作空间不存在）→ 零推送、零登记（B1 的失败出口口径）', async () => {
    const send = vi.fn();
    __setElectronApisForTest({
      BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send } }] },
    });
    await manager.initHub();
    const rec = m.clients[0]!;

    const res = await rec.opts.onRequest!({
      v: 1,
      kind: 'req',
      id: 'rq-open-2',
      method: SESSION_RPC.open,
      payload: {
        fromNodeId: 'n-master',
        groupId: 'g-1',
        workspaceName: '不存在的工作空间',
        target: { agentSlug: 'mirrored-agent' },
      },
    });
    expect(res.ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});

// ── 复验残留 D6（hub 1.15 Task 13）：hub 状态载荷带本机协议版本 ──
// 渲染层的能力判定此前不含自身协议版本：自身 1.14 接 hub 1.15 时把「自己过旧」说成
// 「对方节点或 hub 版本过旧」，任务进行中还经 task.steer 旧通道放行。主进程在 hub 状态
// （hub:getStatus）里带上 clientProtoVer = 协议包的 PROTOCOL_VERSION，渲染层据此把
// 「本机协议过旧」排在最前、不再降级。
describe('D6 残留：hub 状态载荷带本机协议版本（clientProtoVer）', () => {
  it('hubGetStatus().clientProtoVer = 协议包的 PROTOCOL_VERSION——未连接 / 已连接都带；pin 一升自动跟随、不写死数字', async () => {
    m.ownProtoVer = '1.14.0';
    expect(manager.hubGetStatus().clientProtoVer).toBe('1.14.0'); // 未连接

    await bringPeerOnline();
    expect(manager.hubGetStatus().state).toBe('online');
    expect(manager.hubGetStatus().clientProtoVer).toBe('1.14.0');

    m.ownProtoVer = '1.16.0';
    expect(manager.hubGetStatus().clientProtoVer).toBe('1.16.0');
  });
});
