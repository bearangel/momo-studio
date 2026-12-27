// electron/tests/hub/direct-row-events.test.ts
//
// 直落行事件化（设计 2026-12-25 §7.1.2）：登记会话的 owner / system 行落库后
// 追加一条 direct_body 事件（载荷 { body }）；未登记会话与 agent 行零事件；
// 事件追加失败不影响消息行落库。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { insertMessage, getMessage, setInsertMessageSink } from '../../src/main/storage/messages/repo';
import { insertEvent } from '../../src/main/storage/messages/events-repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { upsertRemoteOwner } from '../../src/main/storage/sessions/remote-owners';
import { __resetEventBufferForTest, getEventBuffer } from '../../src/main/agent/stream-relay';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { createDirectRowSink } from '../../src/main/hub/session-server';
import {
  backfillDirectBodyEvents,
  loadRemoteSessionChildDeps,
  wireDirectRowSink,
} from '../../src/main/hub/session-server-ports';

let tmpRoot = '';
let tearDownWireSink: (() => void) | null = null;
const memStore = new Map<string, string>();

beforeAll(async () => {
  // 直落行挂钩的 appendEvent 用 getEventBuffer（重依赖，启动期动态预加载）
  await loadRemoteSessionChildDeps();
});

afterAll(async () => {
  await loadRemoteSessionChildDeps();
});
const memKeychain: KeychainImpl = {
  async setSecret(k, v) { memStore.set(k, v); },
  async getSecret(k) { return memStore.get(k) ?? null; },
  async deleteSecret(k) { memStore.delete(k); },
};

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

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-direct-row-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  __resetEventBufferForTest();
});

afterEach(() => {
  tearDownWireSink?.();
  tearDownWireSink = null;
  setInsertMessageSink(null);
  __setElectronApisForTest(null); // 实时出口用例注入的假窗口不外溢到后面的用例
  __resetEventBufferForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

describe('直落行事件化', () => {
  it('登记会话里 owner / system 行各有一条 direct_body 事件（payload.body 等于正文）；未登记会话与 agent 行零事件', () => {
    seedWorkspace('ws-1');
    const registered = insertSession({ workspaceId: 'ws-1', title: '登记会话' });
    const unregistered = insertSession({ workspaceId: 'ws-1', title: '未登记会话' });
    upsertRemoteOwner({ sessionId: registered.id, ownerNodeId: 'node-1', groupId: null });

    tearDownWireSink = wireDirectRowSink();

    const ownerMsg = insertMessage({
      sessionId: registered.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '用户直落行正文',
    });
    const systemMsg = insertMessage({
      sessionId: registered.id,
      sender: 'system',
      eventType: 'm.room.message',
      body: '系统直落行正文',
    });
    const unregisteredMsg = insertMessage({
      sessionId: unregistered.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '未登记会话正文',
    });
    const agentMsg = insertMessage({
      sessionId: registered.id,
      sender: 'agent-coder',
      eventType: 'text_delta',
      body: 'agent 正文',
    });

    expect(getEventBuffer().flush()).toBe(true);

    const eventsOf = (messageId: string) =>
      getDb()
        .prepare('SELECT event_type, payload_json FROM message_events WHERE message_id = ? ORDER BY seq ASC')
        .all(messageId) as Array<{ event_type: string; payload_json: string }>;

    const ownerEvents = eventsOf(ownerMsg.id);
    expect(ownerEvents).toHaveLength(1);
    expect(ownerEvents[0]!.event_type).toBe('direct_body');
    expect(JSON.parse(ownerEvents[0]!.payload_json)).toEqual({ body: '用户直落行正文' });

    const systemEvents = eventsOf(systemMsg.id);
    expect(systemEvents).toHaveLength(1);
    expect(systemEvents[0]!.event_type).toBe('direct_body');
    expect(JSON.parse(systemEvents[0]!.payload_json)).toEqual({ body: '系统直落行正文' });

    expect(eventsOf(unregisteredMsg.id)).toEqual([]);
    expect(eventsOf(agentMsg.id)).toEqual([]);
  });

  it('appendEvent 抛错 → 消息行照常存在、不抛', () => {
    seedWorkspace('ws-1');
    const session = insertSession({ workspaceId: 'ws-1', title: '会话' });
    setInsertMessageSink(
      createDirectRowSink({
        isRemoteOwnedSession: () => true,
        appendEvent: () => {
          throw new Error('事件写入失败');
        },
      }),
    );

    const msg = insertMessage({
      sessionId: session.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '照常落库',
    });
    expect(msg.id).toBeTruthy();
    expect(getMessage(msg.id)?.body).toBe('照常落库');
  });
});

describe('存量直落行补 direct_body', () => {
  it('只补已登记会话里零事件的 owner / system 行；agent 行与未登记会话不碰；跑两次不重复', () => {
    seedWorkspace('ws-1');
    const registered = insertSession({ workspaceId: 'ws-1', title: '登记会话' });
    const unregistered = insertSession({ workspaceId: 'ws-1', title: '未登记会话' });
    upsertRemoteOwner({ sessionId: registered.id, ownerNodeId: 'node-1', groupId: null });

    const ownerMsg = insertMessage({
      sessionId: registered.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '存量用户直落行',
    });
    const systemMsg = insertMessage({
      sessionId: registered.id,
      sender: 'system',
      eventType: 'm.room.message',
      body: '存量系统直落行',
    });
    const agentMsg = insertMessage({
      sessionId: registered.id,
      sender: 'agent-coder',
      eventType: 'text_delta',
      body: '存量 agent 行',
    });
    const unregisteredOwner = insertMessage({
      sessionId: unregistered.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '未登记会话存量行',
    });
    // 已有事件的 owner 行不算「零事件」，不补
    const ownerWithEvent = insertMessage({
      sessionId: registered.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '已有事件的行',
    });
    insertEvent({ messageId: ownerWithEvent.id, seq: 0, eventType: 'text_delta', payload: { delta: 'x' } });

    const eventsOf = (messageId: string) =>
      getDb()
        .prepare('SELECT event_type, seq, payload_json FROM message_events WHERE message_id = ? ORDER BY seq ASC')
        .all(messageId) as Array<{ event_type: string; seq: number; payload_json: string }>;

    expect(backfillDirectBodyEvents()).toBe(2);

    const ownerEvents = eventsOf(ownerMsg.id);
    expect(ownerEvents).toEqual([
      { event_type: 'direct_body', seq: 0, payload_json: JSON.stringify({ body: '存量用户直落行' }) },
    ]);
    const systemEvents = eventsOf(systemMsg.id);
    expect(systemEvents).toEqual([
      { event_type: 'direct_body', seq: 0, payload_json: JSON.stringify({ body: '存量系统直落行' }) },
    ]);
    expect(eventsOf(agentMsg.id)).toEqual([]);
    expect(eventsOf(unregisteredOwner.id)).toEqual([]);
    expect(eventsOf(ownerWithEvent.id).map((e) => e.event_type)).toEqual(['text_delta']);

    // 幂等：再跑一次不新增
    expect(backfillDirectBodyEvents()).toBe(0);
    expect(eventsOf(ownerMsg.id)).toHaveLength(1);
    expect(eventsOf(systemMsg.id)).toHaveLength(1);
    expect(eventsOf(agentMsg.id)).toEqual([]);
    expect(eventsOf(unregisteredOwner.id)).toEqual([]);
    expect(eventsOf(ownerWithEvent.id)).toHaveLength(1);
  });
});

// === 本机渲染层的实时出口不推 direct_body（验收缺陷 D3，2026-12-27，步 1 回归）===
// 直落行挂钩追加的 direct_body 经全局事件缓冲落盘，flush 时随 session:message_event_batch
// 推给了本机 renderer——聚合器对它没有分支，MessageBubble 见该消息有流就走
// AgentStreamBubble：子节点本机看自己的执行会话，任务书 / 发起方插话成了空气泡 +「处理中」。
// 契约：wire（session:message_event_batch）不带 direct_body；DB 行照旧（session.events 的出口
// 清洗不经这里，读它取行正文与序号位置）；同一批里 agent 行的流式事件照推。整条链路用生产件：
// 真挂钩（wireDirectRowSink）→ 真缓冲 → stream-relay 的 onFlush 投影 → 假窗口收 IPC。
describe('本机渲染层的实时出口不推 direct_body（验收缺陷 D3）', () => {
  it('登记会话的 owner / system 行：direct_body 落库但不推给 renderer；同批 agent 行的 text_delta 照推', () => {
    const mockSend = vi.fn();
    __setElectronApisForTest({
      BrowserWindow: {
        getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
      },
    });
    let ownerMsgId = '';
    let systemMsgId = '';
    let agentMsgId = '';
    try {
      seedWorkspace('ws-1');
      const session = insertSession({ workspaceId: 'ws-1', title: '执行会话' });
      upsertRemoteOwner({ sessionId: session.id, ownerNodeId: 'node-1', groupId: null });
      tearDownWireSink = wireDirectRowSink();

      const ownerMsg = insertMessage({
        sessionId: session.id,
        sender: 'owner',
        eventType: 'm.room.message',
        body: '任务书正文',
      });
      const systemMsg = insertMessage({
        sessionId: session.id,
        sender: 'system',
        eventType: 'm.room.message',
        body: '【发起方指令】先别动',
      });
      const agentMsg = insertMessage({
        sessionId: session.id,
        sender: 'agent-coder',
        eventType: 'text_delta',
        body: 'agent 正文',
      });
      ownerMsgId = ownerMsg.id;
      systemMsgId = systemMsg.id;
      agentMsgId = agentMsg.id;
      // agent 行的流式事件走同一个全局缓冲（生产里由 routeChunkToBuffer 追加；这里直接 append）
      getEventBuffer().append({ messageId: agentMsg.id, eventType: 'text_delta', payload: { delta: 'agent 正文' } });
      expect(getEventBuffer().flush()).toBe(true);
    } finally {
      __setElectronApisForTest(null);
    }

    const wireEvents = mockSend.mock.calls
      .filter((c) => c[0] === 'session:message_event_batch')
      .flatMap((c) => c[1] as Array<{ messageId: string; eventType: string; payload: Record<string, unknown> }>);
    // 修复前：wire 上有两条 direct_body → toEqual 红
    expect(wireEvents.map((e) => `${e.messageId}:${e.eventType}`)).toEqual([`${agentMsgId}:text_delta`]);
    expect(wireEvents.filter((e) => e.eventType === 'direct_body')).toEqual([]);

    // DB 行照旧（两条 direct_body 都在——远端通道照常读得到）
    const dbRows = getDb()
      .prepare('SELECT message_id, event_type, payload_json FROM message_events ORDER BY rowid ASC')
      .all() as Array<{ message_id: string; event_type: string; payload_json: string }>;
    expect(dbRows).toEqual([
      { message_id: ownerMsgId, event_type: 'direct_body', payload_json: JSON.stringify({ body: '任务书正文' }) },
      { message_id: systemMsgId, event_type: 'direct_body', payload_json: JSON.stringify({ body: '【发起方指令】先别动' }) },
      { message_id: agentMsgId, event_type: 'text_delta', payload_json: JSON.stringify({ delta: 'agent 正文' }) },
    ]);
  });
});
