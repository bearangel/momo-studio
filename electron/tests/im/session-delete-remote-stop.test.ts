// electron/tests/im/session-delete-remote-stop.test.ts
//
// 删除 direct 会话的「尽力 stop」——生产装配级行为锁（评审 Critical 1 / Important 2，
// 远端会话步 3 设计 §5.4 + 修复轮 1 裁定）。夹具同 tests/hub/remote-session-engine-wiring.test.ts：
// 真库（AP_USER_DATA_DIR 临时库 + runMigrations）+ 假 client（只替身网络边界）+ 真实
// hub/index 装配（manager.initHub → remoteSessionEngine），另加 electron mock 捕获
// session:delete handler、hooks 经 setRemoteSessionHooks 按生产装配形态接引擎。
//
// 锁的事实基础（评审原文）：fire-and-forget 的 stop 在生产里恒为空操作——handler 同 tick
// 同步执行 deleteSessionOp，绑定行被级联删掉；引擎 stop 的预检在首个 await（peerProtoVer
// 的组清单往返）之后重读绑定行读到 null、抛 notReady 被吞，session.stop 一帧都发不出去。
// 有界等待之后：session.stop 发出那一刻绑定行必须还在（请求记录器在处理 session.stop 时
// 抓 getRemoteBinding），删除在 stop 落定之后才完成。
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setElectronApisForTest } from '../../src/main/electron-access';

interface CapturedOpts {
  onStateChange(state: string, err?: string, errCode?: string): void;
  onEvent(evt: unknown): void;
  onHelloSnapshot?: (nodes: Array<{ nodeId: string; nodeName: string }>) => void;
}

interface FakeClientRecord {
  opts: CapturedOpts;
  state: string;
  protoVer: string | null;
  requests: Array<{ method: string; payload: unknown; timeoutMs: number | undefined }>;
}

const m = vi.hoisted(() => ({
  clients: [] as FakeClientRecord[],
  /** session.stop 发出那一刻对端会话 id 还在绑定行上的投影（null = 绑定行已被删） */
  bindingAtStop: null as string | null,
  viewSessionsResponse: { sessions: [] as Array<Record<string, unknown>> },
}));

// vi.hoisted：electron 的 mock 工厂在 import 求值期运行（session.ipc.handlers 静态
// import 'electron'），普通 const 那时还没初始化——捕获表必须随 hoisted 块先建
const { ipcHandlers } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/main/hub/creds', () => ({
  getDeviceToken: vi.fn(async () => 'tok'),
  setDeviceToken: vi.fn(async () => undefined),
  clearDeviceToken: vi.fn(async () => undefined),
}));

// 假 client：只替身网络边界。session.stop 在记录请求的同时抓绑定行——评审锁的关键探针。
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
          if (method === SESSION_RPC.stop) {
            // 发出那一刻抓绑定行（本会话 id 来自外层夹具）：有界等待下引擎预检（首个
            // await 之后重读）读到的是活行；fire-and-forget 写法下 deleteSessionOp 已
            // 同步删行、这里抓到 null（且 RPC 根本发不出）
            m.bindingAtStop = getRemoteBinding(sessionId)?.remoteSessionId ?? null;
            return { ok: true };
          }
          if (method === SESSION_RPC.events) {
            return { events: [], messages: [], agents: [], hasMore: false, pageMaxSeq: 0 };
          }
          if (method === RPC.group.list) {
            // peerProtoVer 的组清单往返（引擎预检的 await 点）：组里有对端、协议 1.16
            return {
              groups: [
                {
                  groupId: 'g-1',
                  groupName: '组',
                  leaderNodeId: 'self-node',
                  members: [{ nodeId: 'node-peer', name: '对端', online: true, protoVer: '1.16.0' }],
                },
              ],
            };
          }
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
import { REMOTE_STOP_WAIT_MS, registerSessionIpcHandlers, setRemoteSessionHooks } from '../../src/main/im/session.ipc.handlers';
import { RPC } from '../../src/main/hub/protocol';
import { SESSION_RPC } from '../../src/main/hub/session-wire';
import { createHubConfigStore } from '../../src/main/hub/config-store';
import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { getSession, insertSession } from '../../src/main/storage/sessions/repo';
import { getRemoteBinding, insertRemoteBinding } from '../../src/main/storage/sessions/remote-bindings';
import { setInsertMessageSink } from '../../src/main/storage/messages/repo';

let tmpRoot = '';
let sessionId = '';

/** 起一个已握手的假 hub（online + 对端在在线快照里） */
async function bringPeerOnline(): Promise<FakeClientRecord> {
  await manager.initHub();
  const rec = m.clients[0]!;
  rec.state = 'online';
  rec.opts.onStateChange('online');
  rec.opts.onHelloSnapshot!([{ nodeId: 'node-peer', nodeName: '对端' }]);
  return rec;
}

beforeEach(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-session-delete-remote-stop-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  __setElectronApisForTest({ BrowserWindow: { getAllWindows: () => [] } });
  // 复位模块级单例（client / presenceSeed）/ 清配置（DB 已就绪）
  await manager.hubForget();
  m.clients.length = 0;
  m.bindingAtStop = null;
  ipcHandlers.clear();
  getDb()
    .prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)')
    .run('ws-1', 'WS', path.join(tmpRoot, 'ws'), '@owner:home');
  sessionId = insertSession({
    workspaceId: 'ws-1',
    title: '远端会话',
    kind: 'chat',
  }).id;
  // 本机节点身份（engine-wiring 同款：initHub 建 client 需要 nodeId 配置在库）
  createHubConfigStore(getDb()).write({
    hubUrl: 'https://h:8787',
    nodeName: '主节点',
    nodeId: 'self-node',
  });
  registerSessionIpcHandlers();
});

afterEach(() => {
  manager.stopHub();
  setRemoteSessionHooks(null);
  setInsertMessageSink(null);
  __setElectronApisForTest(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('删除 direct 会话：有界等待引擎 stop 后再删（生产装配，评审 Critical 1）', () => {
  it('direct 绑定：session.stop 发出且发出那一刻绑定行仍在；删除随后完成', async () => {
    // 已定位的 direct 绑定（真组 id——precheckControl 会为它做 peerProtoVer 的组清单往返，
    // fire-and-forget 写法正是死在这个 await 上）
    insertRemoteBinding({
      sessionId,
      origin: 'direct',
      nodeId: 'node-peer',
      groupId: 'g-1',
      workspaceName: 'WS',
      remoteSessionId: 'rs-peer-1',
    });
    // 生产装配形态：hooks.stop 接引擎（与 ipc/index.ts 的 setRemoteSessionHooks 同款）
    setRemoteSessionHooks({
      prepare: (id) => manager.remoteSessionEngine().prepare(id),
      send: (id, body) => manager.remoteSessionEngine().send(id, body),
      setViewed: (id, viewed) => manager.remoteSessionEngine().onViewed(id, viewed),
      stop: (id) => manager.remoteSessionEngine().stop(id),
    });
    const rec = await bringPeerOnline();

    await ipcHandlers.get('session:delete')!({} as never, sessionId);

    // session.stop 真的发出了（fire-and-forget 写法下这一条为空）
    const stopCalls = rec.requests.filter((r) => r.method === SESSION_RPC.stop);
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]!.payload).toMatchObject({
      sessionId: 'rs-peer-1',
      targetNodeId: 'node-peer',
      groupId: 'g-1',
    });
    // 发出那一刻绑定行还在（有界等待的直接证据）
    expect(m.bindingAtStop).toBe('rs-peer-1');
    // 删除在 stop 落定之后完成：会话行与绑定行（级联）都没了
    expect(getSession(sessionId)).toBeNull();
    expect(getRemoteBinding(sessionId)).toBeNull();
  });

  it('delegation 绑定（跟踪会话）：零 session.stop、会话照删（Important 2——不杀对端回合）', async () => {
    insertRemoteBinding({
      sessionId,
      origin: 'delegation',
      nodeId: 'node-peer',
      groupId: 'g-1',
      workspaceName: 'WS',
      remoteSessionId: 'rs-peer-1',
    });
    setRemoteSessionHooks({
      prepare: (id) => manager.remoteSessionEngine().prepare(id),
      send: (id, body) => manager.remoteSessionEngine().send(id, body),
      setViewed: (id, viewed) => manager.remoteSessionEngine().onViewed(id, viewed),
      stop: (id) => manager.remoteSessionEngine().stop(id),
    });
    const rec = await bringPeerOnline();

    await ipcHandlers.get('session:delete')!({} as never, sessionId);

    // 绑定已定位、对端在线、版本满足——origin 闸是唯一拦住 stop 的东西
    expect(rec.requests.filter((r) => r.method.startsWith('session.'))).toHaveLength(0);
    expect(getSession(sessionId)).toBeNull();
    expect(getRemoteBinding(sessionId)).toBeNull();
  });
});

describe('有界等待吞掉钩子的 executor 级故障（小修 G——错误吞掉、照删）', () => {
  /** direct 绑定 + 钩子照生产装配形态接引擎（stop 由各用例自定） */
  function seedDirectWithHooks(stop: (sessionId: string) => Promise<void>): void {
    insertRemoteBinding({
      sessionId,
      origin: 'direct',
      nodeId: 'node-peer',
      groupId: 'g-1',
      workspaceName: 'WS',
      remoteSessionId: 'rs-peer-1',
    });
    setRemoteSessionHooks({
      prepare: (id) => manager.remoteSessionEngine().prepare(id),
      send: (id, body) => manager.remoteSessionEngine().send(id, body),
      setViewed: (id, viewed) => manager.remoteSessionEngine().onViewed(id, viewed),
      stop,
    });
  }

  it('钩子同步抛错 → 照删、假计时器推进 5 秒无残留回调', async () => {
    seedDirectWithHooks(() => {
      throw new Error('钩子同步抛错');
    });
    await bringPeerOnline();

    vi.useFakeTimers();
    let spyCallbackFired = false;
    let setSpy: MockInstance<typeof setTimeout> | undefined;
    try {
      // fake timers 已接管 setTimeout——透传 spy 在回调体里置位：计时器若未被清，
      // 推进 5 秒会触发回调（spyCallbackFired 置位 = 残留证据）
      const fakeSetTimeout = globalThis.setTimeout;
      setSpy = vi
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation(((fn: () => void, ms?: number) => {
          return fakeSetTimeout(() => {
            spyCallbackFired = true;
            fn();
          }, ms);
        }) as unknown as typeof globalThis.setTimeout);

      const deletePromise = ipcHandlers.get('session:delete')!({} as never, sessionId) as Promise<unknown>;
      // 先排空微任务：修复后有界等待的同步抛错在 onRejected 收敛（清计时器 + 放行），
      // 删除不需要等 5 秒就能完成
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(REMOTE_STOP_WAIT_MS); // 未被清的计时器在这里回调
      await deletePromise;

      // 无残留回调（被清的计时器到点不触发）；有界等待的计时器经 spy 恰装一把（B12）
      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(spyCallbackFired).toBe(false);
      // 经同一 spy 的对照计时器自证（B12）：spy 机制本身有牙——推进后标志翻真，
      // 上面的 false 不是 spy 空转的假阴性（globalThis.setTimeout 此刻就是 spy）
      globalThis.setTimeout(() => undefined, REMOTE_STOP_WAIT_MS);
      await vi.advanceTimersByTimeAsync(REMOTE_STOP_WAIT_MS);
      expect(spyCallbackFired).toBe(true);
      // 照删：会话行与绑定行（级联）都没了——修复前 handler 的 await 抛出、删除不执行
      expect(getSession(sessionId)).toBeNull();
      expect(getRemoteBinding(sessionId)).toBeNull();
    } finally {
      setSpy?.mockRestore();
      vi.useRealTimers();
    }
  });

  it('钩子返回非 Promise（undefined）→ 同类 executor 级故障，同样吞掉照删', async () => {
    seedDirectWithHooks((() => undefined) as unknown as (sessionId: string) => Promise<void>);
    await bringPeerOnline();

    // 修复前：undefined.then → executor 同步 TypeError → handler 的 await 抛出、不删
    // 修复后：Promise.resolve().then 把非 Promise 返回值按已落定收敛，照删
    await expect(ipcHandlers.get('session:delete')!({} as never, sessionId)).resolves.toEqual({
      ok: true,
    });
    expect(getSession(sessionId)).toBeNull();
    expect(getRemoteBinding(sessionId)).toBeNull();
  });
});
