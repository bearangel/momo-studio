// electron/tests/hub/delegation-ports-remote-owner.test.ts
//
// 委派执行器生产端口的 registerRemoteOwner 回归锁（hub 1.15 Task 13，复验缺陷 D8）：
// 平行草稿接管路径的任务书行比会话登记早落库——本机 executor「安排」时先落 owner 行，
// 监督器 380ms 后才 adoptDraftExecution 登记所有者；直落行挂钩只认**已登记**会话 →
// 这一行零事件，主节点 session.events 的第一页拿不到任务书头。
// 修法：登记所有者之后立刻给该会话「登记之前已落库的零事件 owner / system 行」补一条
// direct_body（直写库、不推送）。本文件用真库 + 生产端口 wireDelegationRunnerPorts
// （只 mock 进程边界：electron / session-service / router-bootstrap / logger）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/im/session-service', () => ({
  sendUserMessage: vi.fn(async () => undefined),
  broadcastSessionListChanged: vi.fn(),
  // 终审修复 B2：delegation-ports 静态 import maybeReconfigureBaseLeader（建会收尾
  // 的共享重配）——整模块替身补齐导出（module-eval 期引用即撞「no export defined」，
  // 本文件全组 skip 就是它把收集阶段打挂的）
  maybeReconfigureBaseLeader: vi.fn(),
}));
vi.mock('../../src/main/agent/router-bootstrap', () => ({
  getRouterService: vi.fn(() => null),
}));
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { insertMessage } from '../../src/main/storage/messages/repo';
import { insertEvent } from '../../src/main/storage/messages/events-repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { isRemoteOwnedSession, upsertRemoteOwner } from '../../src/main/storage/sessions/remote-owners';
import { logger } from '../../src/main/logger';
import { __resetEventBufferForTest, getEventBuffer } from '../../src/main/agent/stream-relay';
import {
  loadRemoteSessionChildDeps,
  sessionServerPorts,
  wireDirectRowSink,
} from '../../src/main/hub/session-server-ports';
import {
  lfGroupOfOwnerProduct,
  remoteOwnerOfProduct,
  wireDelegationRunnerPorts,
  wireSessionKeyBridgePorts,
} from '../../src/main/hub/delegation-ports';
import type { DelegationRunPorts } from '../../src/main/hub/delegation-runner';
import { RPC } from '../../src/main/hub/protocol';
import type { HubClient } from '../../src/main/hub/client';

let tmpRoot = '';
let tearDownWireSink: (() => void) | null = null;
const memStore = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) { memStore.set(k, v); },
  async getSecret(k) { return memStore.get(k) ?? null; },
  async deleteSecret(k) { memStore.delete(k); },
};

beforeAll(async () => {
  // 直落行挂钩的 appendEvent 用 getEventBuffer（重依赖，启动期动态预加载）
  await loadRemoteSessionChildDeps();
});

afterAll(async () => {
  await loadRemoteSessionChildDeps();
});

function seedWorkspace(id: string): void {
  getDb()
    .prepare(
      `INSERT INTO workspaces
         (id, name, description, directory_path, git_initialized, owner_id, icon_emoji,
          default_agent_instance_id)
       VALUES (?, ?, '', ?, 0, '@owner:s', '📁', NULL)`,
    )
    .run(id, id, path.join(tmpRoot, id));
}

/** 生产端口（本文件只调 registerRemoteOwner——不触网络与回合） */
function makePorts(): DelegationRunPorts {
  return wireDelegationRunnerPorts({
    clientGetter: () => null,
    selfNodeId: () => null,
    settings: () => ({ acceptTasks: true, maxConcurrent: 2, hitlTimeoutMinutes: 15 }),
  });
}

type EventSqlRow = { event_type: string; seq: number; payload_json: string };

function eventsOf(messageId: string): EventSqlRow[] {
  return getDb()
    .prepare('SELECT event_type, seq, payload_json FROM message_events WHERE message_id = ? ORDER BY seq ASC')
    .all(messageId) as EventSqlRow[];
}

const OWNER_INPUT = { ownerNodeId: 'node-a', groupId: 'g-1' } as const;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-delegation-remote-owner-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  __resetEventBufferForTest();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.error).mockClear();
});

afterEach(() => {
  tearDownWireSink?.();
  tearDownWireSink = null;
  __resetEventBufferForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

describe('registerRemoteOwner 登记后补直落行事件（复验缺陷 D8）', () => {
  it('任务书行先落库、会话后登记 → 登记即补一条 direct_body；session.events 第一页含任务书头', () => {
    seedWorkspace('ws-1');
    const session = insertSession({ workspaceId: 'ws-1', title: '执行会话', kind: 'task_execution' });
    // 平行草稿接管的时序：本机 executor 先落任务书行（此时会话尚未登记——挂钩不认）
    const taskBook = insertMessage({
      sessionId: session.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '【任务启动】#T-017 · 平行草稿',
    });
    const agentRow = insertMessage({
      sessionId: session.id,
      sender: 'agent-momo',
      eventType: 'text_delta',
      body: '执行中',
    });
    expect(isRemoteOwnedSession(session.id)).toBe(false);
    expect(eventsOf(taskBook.id)).toEqual([]);

    makePorts().registerRemoteOwner!({ sessionId: session.id, ...OWNER_INPUT });

    expect(isRemoteOwnedSession(session.id)).toBe(true);
    expect(eventsOf(taskBook.id)).toEqual([
      { event_type: 'direct_body', seq: 0, payload_json: JSON.stringify({ body: '【任务启动】#T-017 · 平行草稿' }) },
    ]);
    // agent 行不是直落行：不补
    expect(eventsOf(agentRow.id)).toEqual([]);
    // 直写库：不经事件缓冲（缓冲里没有待落盘的事件）
    expect(getEventBuffer().pendingCount()).toBe(0);

    // 用户可见结果：主节点从 0 拉第一页就能拿到任务书头（复验报告 D8 建议的回归锁）
    const page = sessionServerPorts().readEvents({ sessionId: session.id, afterSeq: 0, limit: 500 });
    expect(page?.messages).toEqual([
      { id: taskBook.id, sender: 'owner', source: 'local', status: 'done', body: '【任务启动】#T-017 · 平行草稿', createdAt: expect.any(Number) },
    ]);
    expect(page?.events.map((e) => e.eventType)).toEqual(['direct_body']);
    expect(page?.hasMore).toBe(false);
  });

  it('system 行同样补；已有事件的行不动；未登记会话的行不补', () => {
    seedWorkspace('ws-1');
    const session = insertSession({ workspaceId: 'ws-1', title: '执行会话' });
    const unregistered = insertSession({ workspaceId: 'ws-1', title: '未登记会话' });
    const systemRow = insertMessage({
      sessionId: session.id,
      sender: 'system',
      eventType: 'm.room.message',
      body: '【发起方指令】先别动',
    });
    // 已有事件的 owner 行（钩子在登记后追加过、或别的写者写过）不算零事件
    const ownerWithEvent = insertMessage({
      sessionId: session.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '已有事件的行',
    });
    insertEvent({ messageId: ownerWithEvent.id, seq: 0, eventType: 'text_delta', payload: { delta: 'x' } });
    const otherSessionRow = insertMessage({
      sessionId: unregistered.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '未登记会话的行',
    });

    makePorts().registerRemoteOwner!({ sessionId: session.id, ...OWNER_INPUT });

    expect(eventsOf(systemRow.id)).toEqual([
      { event_type: 'direct_body', seq: 0, payload_json: JSON.stringify({ body: '【发起方指令】先别动' }) },
    ]);
    expect(eventsOf(ownerWithEvent.id)).toEqual([
      { event_type: 'text_delta', seq: 0, payload_json: JSON.stringify({ delta: 'x' }) },
    ]);
    expect(eventsOf(otherSessionRow.id)).toEqual([]);
  });

  it('登记本身失败（会话不存在 → 外键）→ 原样抛出、不补任何事件', () => {
    seedWorkspace('ws-1');
    const missingSessionId = '00000000-0000-4000-8000-000000000000';
    expect(() =>
      makePorts().registerRemoteOwner!({ sessionId: missingSessionId, ...OWNER_INPUT }),
    ).toThrow();
    expect(isRemoteOwnedSession(missingSessionId)).toBe(false);
  });

  // 「只在首次登记时补」的守卫：已登记的会话，挂钩从登记起就覆盖它——行一落库、
  // direct_body 已进了事件缓冲（50ms 批落盘）。此时若再按「库里零事件」补一条，会和
  // 缓冲里那条待落盘的挂钩事件重复：同一条消息线上有两份 direct_body（缓冲落盘时才按
  // MAX(seq)+1 算 seq，落成 seq 1——不会撞 UNIQUE）。重启后的再次接管（adoptDraftExecution
  // 续跑）会再登记一次，正是这条路径。本用例锁的是「再次登记不多补一条」；末尾的 flush /
  // error 断言只是顺带证明缓冲照常落盘。
  it('已登记的会话再次登记（重启后的再次接管）→ 不再补：不给缓冲里待落盘的 direct_body 多补一份', () => {
    seedWorkspace('ws-1');
    const session = insertSession({ workspaceId: 'ws-1', title: '执行会话' });
    const ports = makePorts();
    ports.registerRemoteOwner!({ sessionId: session.id, ...OWNER_INPUT }); // 首次登记：会话还是空的
    tearDownWireSink = wireDirectRowSink();

    // 登记之后落的直落行走挂钩 → 进缓冲、还没落盘
    const row = insertMessage({
      sessionId: session.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '发起方插话',
    });
    expect(getEventBuffer().pendingCount()).toBe(1);
    expect(eventsOf(row.id)).toEqual([]);

    ports.registerRemoteOwner!({ sessionId: session.id, ...OWNER_INPUT }); // 再次登记

    // 不多补一条（本用例的锁）：此刻库里仍然零事件——只有缓冲里那一条在等落盘
    //（去掉守卫：这里已有一条补写的 seq 0 → 红）
    expect(eventsOf(row.id)).toEqual([]);
    expect(getEventBuffer().pendingCount()).toBe(1);
    // 顺带证明：缓冲照常落盘，落成该消息的第 0 条（守卫在，没有第二份）、不记 error
    expect(getEventBuffer().flush()).toBe(true);
    expect(eventsOf(row.id)).toEqual([
      { event_type: 'direct_body', seq: 0, payload_json: JSON.stringify({ body: '发起方插话' }) },
    ]);
    expect(vi.mocked(logger.error).mock.calls).toEqual([]);
  });
});

// ── 会话键端口产品实现（远端会话步 2 小修补测）────────────────────────────────
//
// remoteOwnerOfProduct = session_remote_owners 直读；lfGroupOfOwnerProduct =
// 登记行 group_id 为空时的 lf 组回落——「本机是成员 ∧ leaderNodeId === ownerNodeId
// ∧ mode !== 'peer'」的组 id（hub RPC group.list，离线/失败 null 降级不抛）。

const SELF_NODE_ID = 'node-self';

/** fake hub client（mock 边界唯一面）：state 与 group.list 应答可控 */
function mkGroupClient(opts?: {
  online?: boolean;
  groups?: Array<{
    groupId: string;
    groupName: string;
    leaderNodeId: string;
    mode?: 'leader-follower' | 'peer';
    members: Array<{ nodeId: string; name: string; online: boolean }>;
  }>;
  reject?: boolean;
}): HubClient {
  return {
    start: () => undefined,
    stop: () => undefined,
    state: () => (opts?.online === false ? ('disconnected' as const) : ('online' as const)),
    hubProtoVer: () => '1.15.0',
    request: vi.fn(async () => {
      if (opts?.reject) throw new Error('hub 连接已重置');
      return { groups: opts?.groups ?? [] };
    }) as unknown as HubClient['request'],
    sendRes: vi.fn(() => true) as unknown as HubClient['sendRes'],
  } as HubClient;
}

/** lf 组清单一行（可指定组 id / 模式 / 成员名单） */
function lfGroup(input: {
  groupId: string;
  mode?: 'leader-follower' | 'peer';
  members?: string[];
}): {
  groupId: string;
  groupName: string;
  leaderNodeId: string;
  mode?: 'leader-follower' | 'peer';
  members: Array<{ nodeId: string; name: string; online: boolean }>;
} {
  return {
    groupId: input.groupId,
    groupName: 'grp',
    leaderNodeId: 'node-owner',
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    members: (input.members ?? [SELF_NODE_ID, 'node-owner']).map((nodeId) => ({
      nodeId,
      name: nodeId,
      online: true,
    })),
  };
}

describe('会话键端口产品实现（remoteOwnerOf / lfGroupOfOwner）', () => {
  it('remoteOwnerOfProduct：登记行命中返回 { ownerNodeId, groupId }；未登记 → null', () => {
    seedWorkspace('ws-1');
    const session = insertSession({ workspaceId: 'ws-1', title: '执行会话', kind: 'task_execution' });
    expect(remoteOwnerOfProduct(session.id)).toBeNull(); // 未登记
    upsertRemoteOwner({ sessionId: session.id, ownerNodeId: 'node-a', groupId: 'g-1' });
    expect(remoteOwnerOfProduct(session.id)).toEqual({ ownerNodeId: 'node-a', groupId: 'g-1' });
  });

  it('lfGroupOfOwnerProduct 命中：本机是成员 ∧ 所有者是组长 ∧ lf 组 → 组 id', async () => {
    const lf = lfGroupOfOwnerProduct({
      clientGetter: () => mkGroupClient({ groups: [lfGroup({ groupId: 'g-hit' })] }),
      selfNodeId: () => SELF_NODE_ID,
    });
    await expect(lf('node-owner')).resolves.toBe('g-hit');
  });

  it('peer 组 / 非成员 / 离线 / group.list 失败 → null（不抛；离线零 RPC）', async () => {
    // peer 组排除（mode !== 'peer' 的判据）
    const peerPorts = lfGroupOfOwnerProduct({
      clientGetter: () => mkGroupClient({ groups: [lfGroup({ groupId: 'g-peer', mode: 'peer' })] }),
      selfNodeId: () => SELF_NODE_ID,
    });
    await expect(peerPorts('node-owner')).resolves.toBeNull();
    // 非成员排除（本机不在 members 里）
    const nonMemberPorts = lfGroupOfOwnerProduct({
      clientGetter: () =>
        mkGroupClient({ groups: [lfGroup({ groupId: 'g-x', members: ['node-other'] })] }),
      selfNodeId: () => SELF_NODE_ID,
    });
    await expect(nonMemberPorts('node-owner')).resolves.toBeNull();
    // 离线 → null 且零 RPC（半开连接上发 RPC 只会挂到超时）
    const offlineClient = mkGroupClient({ online: false, groups: [lfGroup({ groupId: 'g-hit' })] });
    const offlinePorts = lfGroupOfOwnerProduct({
      clientGetter: () => offlineClient,
      selfNodeId: () => SELF_NODE_ID,
    });
    await expect(offlinePorts('node-owner')).resolves.toBeNull();
    expect(offlineClient.request).not.toHaveBeenCalled();
    // group.list reject → null 不抛（降级为「找不到」，桥侧落降级里程碑）
    const rejectingPorts = lfGroupOfOwnerProduct({
      clientGetter: () => mkGroupClient({ reject: true }),
      selfNodeId: () => SELF_NODE_ID,
    });
    await expect(rejectingPorts('node-owner')).resolves.toBeNull();
  });

  it('wireSessionKeyBridgePorts：装配对里两个端口都可用（remoteOwnerOf 直读 + lfGroupOfOwner 走同一产品）', async () => {
    seedWorkspace('ws-1');
    const session = insertSession({ workspaceId: 'ws-1', title: '执行会话', kind: 'task_execution' });
    upsertRemoteOwner({ sessionId: session.id, ownerNodeId: 'node-owner', groupId: null });
    const pair = wireSessionKeyBridgePorts({
      clientGetter: () => mkGroupClient({ groups: [lfGroup({ groupId: 'g-lf' })] }),
      selfNodeId: () => SELF_NODE_ID,
    });
    expect(pair.remoteOwnerOf(session.id)).toEqual({ ownerNodeId: 'node-owner', groupId: null });
    await expect(pair.lfGroupOfOwner('node-owner')).resolves.toBe('g-lf');
  });

  it('lfGroupOfOwnerProduct 的 RPC 方法名 = RPC.group.list（契约面）', async () => {
    const client = mkGroupClient({ groups: [lfGroup({ groupId: 'g-hit' })] });
    const lf = lfGroupOfOwnerProduct({ clientGetter: () => client, selfNodeId: () => SELF_NODE_ID });
    await lf('node-owner');
    expect(client.request).toHaveBeenCalledWith(RPC.group.list, {});
  });
});
