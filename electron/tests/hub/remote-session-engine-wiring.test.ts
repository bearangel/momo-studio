// electron/tests/hub/remote-session-engine-wiring.test.ts
//
// hub 上线 → 远端会话引擎未定位绑定行补查 的行为锁（远端会话 · 步 1 任务 8b 修复轮）：
// client 先 setState('online')（触发 onStateChange）再回调 onHelloSnapshot（写入
// presenceSeed）——只有快照到达之后的 onHubOnline() 才能让 nodeOnline(对端) 为真、
// 发出 view.sessions。本文件用真库（AP_USER_DATA_DIR 临时库 + runMigrations）+
// 假 client（只替身网络边界）+ 真实 hub/index 装配驱动 initHub。
// 另锁 session.* 的请求超时经生产装配（引擎 → 端口 → hub/index 的 hubRequest）到达
// client.request（hub 1.15 任务 8，设计 2026-12-27 §6.6）：events 90 秒、send / stop 75 秒。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  /** 每次经 hub/index 的 hubRequest 到达 client.request 的调用（timeoutMs = 第三参原样） */
  requests: Array<{ method: string; payload: unknown; timeoutMs: number | undefined }>;
}

const m = vi.hoisted(() => ({
  clients: [] as FakeClientRecord[],
  viewSessionsResponse: { sessions: [] as Array<Record<string, unknown>> },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/main/hub/creds', () => ({
  getDeviceToken: vi.fn(async () => 'tok'),
  setDeviceToken: vi.fn(async () => undefined),
  clearDeviceToken: vi.fn(async () => undefined),
}));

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
import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { insertSession } from '../../src/main/storage/sessions/repo';
import {
  getRemoteBinding,
  insertRemoteBinding,
} from '../../src/main/storage/sessions/remote-bindings';
import { insertTask, updateTask } from '../../src/main/storage/tasks/repo';
import { setInsertMessageSink } from '../../src/main/storage/messages/repo';
import { createHubConfigStore } from '../../src/main/hub/config-store';
import { VIEW_RPC, RPC } from '../../src/main/hub/protocol';
import { SESSION_RPC } from '../../src/main/hub/session-wire';

let tmpRoot = '';
let sessionId = '';

beforeEach(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-remote-engine-wiring-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  __setElectronApisForTest({ BrowserWindow: { getAllWindows: () => [] } });
  // 复位模块级单例（client / presenceSeed）/ 清配置（DB 已就绪）
  await manager.hubForget();
  m.clients.length = 0;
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
  createHubConfigStore(getDb()).write({
    hubUrl: 'https://h:8787',
    nodeName: '主节点',
    nodeId: 'self-node',
  });
  m.viewSessionsResponse = {
    sessions: [
      {
        sessionId: 'rs-peer-1',
        title: '对端会话',
        lastSeq: 9,
        delegationId: 'D-1',
        updatedAt: 1,
      },
    ],
  };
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
