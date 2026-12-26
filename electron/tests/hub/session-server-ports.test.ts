// electron/tests/hub/session-server-ports.test.ts
//
// 子节点远端会话生产端口（session-server-ports.ts）真库回归锁：
//   - readEvents 的游标是事件全序键（message_events.rowid 投影为 seq），不是单条消息
//     内的 message_events.seq——跨消息分页不重复、不跳过、hasMore 正确
//   - 字节上限：按 payload_json 长度累计，加当前这条超限时在当前这条之前截断；页内
//     一条都没有时不截断（至少前进一条）
//   - 会话不存在 → null；messages 只返回本页事件所属消息
//   - agentLabel / sessionAgents 的成员解析与模型名（成员配置 ?? 定义）
//   - acceptTasks / allowGroupView 现读设置存储
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { getRemoteOwner, upsertRemoteOwner } from '../../src/main/storage/sessions/remote-owners';
import { insertMessage, setInsertMessageSink } from '../../src/main/storage/messages/repo';
import { insertEvent } from '../../src/main/storage/messages/events-repo';
import { createHubDelegationSettingsStore } from '../../src/main/hub/delegation-settings';
import { createHubViewSettingsStore } from '../../src/main/hub/view-settings';
import { createHubDelegationStore } from '../../src/main/hub/delegation-store';
import {
  __resetChildDepsForTest,
  backfillRemoteOwners,
  bootRemoteSessionChildSide,
  loadRemoteSessionChildDeps,
  sessionServerPorts,
  wireDirectRowSink,
} from '../../src/main/hub/session-server-ports';
import { SESSION_EVENTS_PAGE_BYTES_MAX } from '../../src/main/hub/session-wire';
import { logger } from '../../src/main/logger';

let tmpRoot = '';
const memStore = new Map<string, string>();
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

function seedAgent(instanceId: string, agentUserId: string, defId: string): void {
  getDb()
    .prepare(
      `INSERT INTO workspace_agent_members
         (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
       VALUES (?, 'ws-1', ?, ?, 1)`,
    )
    .run(instanceId, defId, agentUserId);
}

function seedDef(id: string, name: string, slug: string, model: { providerId: string | null; name: string }): void {
  getDb()
    .prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, system_prompt, model_provider_id, model_name, icon_emoji)
       VALUES (?, ?, ?, '1', 'p', ?, ?, '🤖')`,
    )
    .run(id, name, slug, model.providerId, model.name);
}

beforeAll(async () => {
  // 生产端口的重依赖（agent/* 与 im/session-service）启动期动态预加载：
  // 未加载时用它们的端口实现抛「远端会话子节点依赖未加载」——本文件的真库
  // 回归锁全部走已加载态，先统一预载。
  await loadRemoteSessionChildDeps();
});

afterAll(async () => {
  // 未加载态锁测完恢复已加载态（模块级变量跨用例存活）
  await loadRemoteSessionChildDeps();
});

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-session-ports-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  seedWorkspace('ws-1');
});

afterEach(() => {
  setInsertMessageSink(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

describe('sessionServerPorts — readEvents', () => {
  it('游标是跨消息事件全序键（rowid）：两消息各自 seq 从 1 起仍按写入序分页，hasMore 正确', () => {
    const session = insertSession({ workspaceId: 'ws-1', title: '会话' });
    const m1 = insertMessage({ sessionId: session.id, sender: 'owner', eventType: 'm.room.message', body: '第一行' });
    const m2 = insertMessage({ sessionId: session.id, sender: 'agent-coder', eventType: 'text', body: '第二行' });

    const e1 = insertEvent({ messageId: m1.id, seq: 1, eventType: 'direct_body', payload: { body: '第一行' } });
    const e2 = insertEvent({ messageId: m1.id, seq: 2, eventType: 'text_delta', payload: { delta: '甲' } });
    const e3 = insertEvent({ messageId: m2.id, seq: 1, eventType: 'text_delta', payload: { delta: '乙' } });
    const e4 = insertEvent({ messageId: m2.id, seq: 2, eventType: 'final', payload: { body: '乙' } });
    const rowidOf = (eventId: string) =>
      (getDb().prepare('SELECT rowid AS rid FROM message_events WHERE id = ?').get(eventId) as { rid: number }).rid;
    const expectedSeqs = [rowidOf(e1.id), rowidOf(e2.id), rowidOf(e3.id), rowidOf(e4.id)];
    expect(new Set(expectedSeqs).size).toBe(4);
    expect([...expectedSeqs].sort((a, b) => a - b)).toEqual(expectedSeqs);

    const ports = sessionServerPorts();
    const page = ports.readEvents({ sessionId: session.id, afterSeq: 0, limit: 200 });
    expect(page).not.toBeNull();
    expect(page!.events.map((e) => e.seq)).toEqual(expectedSeqs);
    expect(page!.events.map((e) => e.eventType)).toEqual([
      'direct_body',
      'text_delta',
      'text_delta',
      'final',
    ]);
    expect(page!.hasMore).toBe(false);
    expect(page!.messages.map((m) => m.id)).toEqual([m1.id, m2.id]);
    expect(page!.messages[1]).toMatchObject({
      id: m2.id,
      sender: 'agent-coder',
      source: 'local',
      status: 'done',
      body: '第二行',
    });

    // 从第二条之后继续：拿到的正是第三、四条，hasMore 由 limit 决定
    const p2 = ports.readEvents({ sessionId: session.id, afterSeq: expectedSeqs[1]!, limit: 1 });
    expect(p2!.events.map((e) => e.seq)).toEqual([expectedSeqs[2]]);
    expect(p2!.hasMore).toBe(true);
    expect(p2!.messages.map((m) => m.id)).toEqual([m2.id]);

    const p3 = ports.readEvents({ sessionId: session.id, afterSeq: expectedSeqs[1]!, limit: 10 });
    expect(p3!.events.map((e) => e.seq)).toEqual([expectedSeqs[2], expectedSeqs[3]]);
    expect(p3!.hasMore).toBe(false);
  });

  it('会话不存在 → null', () => {
    const ports = sessionServerPorts();
    expect(ports.readEvents({ sessionId: 'ghost', afterSeq: 0, limit: 200 })).toBeNull();
  });

  it('字节上限：按 payload_json 长度累计，超限截在当前这条之前并置 hasMore；单条超限时仍返回该条', () => {
    const session = insertSession({ workspaceId: 'ws-1', title: '大会话' });
    const m = insertMessage({ sessionId: session.id, sender: 'agent-coder', eventType: 'text', body: '' });
    // JSON.stringify({ delta }) 的长度：两条合计 > 2 MiB，单条均 < 2 MiB
    const delta1 = 'a'.repeat(1_200_000);
    const delta2 = 'b'.repeat(1_000_000);
    const ev1 = insertEvent({ messageId: m.id, seq: 1, eventType: 'text_delta', payload: { delta: delta1 } });
    const ev2 = insertEvent({ messageId: m.id, seq: 2, eventType: 'text_delta', payload: { delta: delta2 } });
    const rowidOf = (eventId: string) =>
      (getDb().prepare('SELECT rowid AS rid FROM message_events WHERE id = ?').get(eventId) as { rid: number }).rid;

    const ports = sessionServerPorts();
    const page1 = ports.readEvents({ sessionId: session.id, afterSeq: 0, limit: 50 });
    expect(page1!.events.map((e) => e.seq)).toEqual([rowidOf(ev1.id)]);
    expect(page1!.hasMore).toBe(true);

    const page2 = ports.readEvents({ sessionId: session.id, afterSeq: rowidOf(ev1.id), limit: 50 });
    expect(page2!.events.map((e) => e.seq)).toEqual([rowidOf(ev2.id)]);
    expect(page2!.hasMore).toBe(false);

    // 单条自身就超过上限：页内一条都没有时不截断，保证每次至少前进一条
    const huge = insertEvent({
      messageId: m.id,
      seq: 3,
      eventType: 'text_delta',
      payload: { delta: 'c'.repeat(SESSION_EVENTS_PAGE_BYTES_MAX + 10) },
    });
    const page3 = ports.readEvents({ sessionId: session.id, afterSeq: rowidOf(ev2.id), limit: 50 });
    expect(page3!.events.map((e) => e.seq)).toEqual([rowidOf(huge.id)]);
    expect(page3!.hasMore).toBe(false);
  });
});

describe('sessionServerPorts — 成员解析与设置', () => {
  it('agentLabel 按 agent_user_id 解析 slug / name（解析不出 → null）；sessionAgents 带 isLeader 与模型名', () => {
    seedDef('def-leader', '队长', 'leader', { providerId: 'prov-a', name: 'gpt-5' });
    seedDef('def-coder', 'Coder', 'coder', { providerId: null, name: 'unused' });
    seedAgent('inst-leader', 'agent-leader-aaaaaa', 'def-leader');
    seedAgent('inst-coder', 'agent-coder-bbbbbb', 'def-coder');
    const session = insertSession({ workspaceId: 'ws-1', title: '团队会话' });
    addSessionMember(session.id, 'inst-leader', true);
    addSessionMember(session.id, 'inst-coder', false);

    const ports = sessionServerPorts();
    expect(ports.agentLabel('agent-leader-aaaaaa')).toEqual({ slug: 'leader', name: '队长' });
    expect(ports.agentLabel('agent-ghost')).toBeNull();
    // 成员次序按 listSessionMembers（added_at 同毫秒时不稳定）——按 slug 排序比形状
    expect([...ports.sessionAgents(session.id)].sort((a, b) => a.slug.localeCompare(b.slug))).toEqual([
      { slug: 'coder', name: 'Coder', isLeader: false, modelName: null },
      { slug: 'leader', name: '队长', isLeader: true, modelName: 'gpt-5' },
    ]);
  });

  it('acceptTasks / allowGroupView 每次现读设置存储（开关即时生效）', () => {
    const ports = sessionServerPorts();
    expect(ports.acceptTasks()).toBe(true);
    expect(ports.allowGroupView()).toBe(true);

    createHubDelegationSettingsStore(getDb()).write({
      acceptTasks: false,
      maxConcurrent: 2,
      hitlTimeoutMinutes: 15,
    });
    createHubViewSettingsStore(getDb()).write({ allowGroupView: false });
    expect(ports.acceptTasks()).toBe(false);
    expect(ports.allowGroupView()).toBe(false);
  });
});

function upsertDelegationRecord(
  taskId: string,
  sessionId: string,
  byNode = 'node-a',
): void {
  createHubDelegationStore(getDb()).upsert({
    taskId,
    sessionId,
    workspaceId: 'ws-1',
    workspaceName: 'w',
    title: 'x',
    byNode,
    state: 'done',
    createdAt: 1,
    updatedAt: 1,
  });
}

describe('backfillRemoteOwners（启动回填容错与只补缺）', () => {
  it('委派记录指向已删会话 → 不抛、返回 0（外键错不再打断启动）', () => {
    const s = insertSession({ workspaceId: 'ws-1', title: '将被删会话' });
    upsertDelegationRecord('t1', s.id, 'node-a');
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(s.id);

    let count = -1;
    expect(() => {
      count = backfillRemoteOwners();
    }).not.toThrow();
    expect(count).toBe(0);
    expect(getRemoteOwner(s.id)).toBeNull();
  });

  it('三条记录里中间那条的会话已删 → 另两条照常登记', () => {
    const s1 = insertSession({ workspaceId: 'ws-1', title: 'S1' });
    const s2 = insertSession({ workspaceId: 'ws-1', title: 'S2' });
    const s3 = insertSession({ workspaceId: 'ws-1', title: 'S3' });
    upsertDelegationRecord('t1', s1.id, 'node-a');
    upsertDelegationRecord('t2', s2.id, 'node-b');
    upsertDelegationRecord('t3', s3.id, 'node-c');
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(s2.id);

    const count = backfillRemoteOwners();
    expect(count).toBe(2);
    expect(getRemoteOwner(s1.id)).toEqual({ ownerNodeId: 'node-a', groupId: null });
    expect(getRemoteOwner(s2.id)).toBeNull();
    expect(getRemoteOwner(s3.id)).toEqual({ ownerNodeId: 'node-c', groupId: null });
  });

  it('只补缺不覆盖：已登记行的 group_id 不被无 groupId 的委派记录覆写成 NULL', () => {
    const s = insertSession({ workspaceId: 'ws-1', title: '已登记会话' });
    upsertRemoteOwner({ sessionId: s.id, ownerNodeId: 'node-live', groupId: 'g1' });
    // 账本记录不带 groupId（parseAll 对非草稿记录也会剥掉 groupId）
    upsertDelegationRecord('t1', s.id, 'node-a');

    const count = backfillRemoteOwners();
    expect(count).toBe(0);
    expect(getRemoteOwner(s.id)).toEqual({ ownerNodeId: 'node-live', groupId: 'g1' });
  });
});

describe('bootRemoteSessionChildSide（启动子节点远端会话侧）', () => {
  it('回填会抛错的库上调用不抛，失败被吞成 warn', async () => {
    vi.mocked(logger.warn).mockClear();
    // 删掉 kv_store：backfillRemoteOwners 读委派账本必抛
    getDb().exec('DROP TABLE kv_store');

    await expect(bootRemoteSessionChildSide()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('远端归属回填'),
      expect.anything(),
    );
  });
});

describe('端口依赖未加载（启动期预加载合同）', () => {
  it('未加载时用重依赖的端口实现抛「远端会话子节点依赖未加载」，不静默', async () => {
    __resetChildDepsForTest();
    try {
      // 种一个带成员的会话：sessionAgents 即使有成员要解析，未加载也是整个端口抛错
      seedDef('def-x', 'X', 'x', { providerId: null, name: 'unused' });
      seedAgent('inst-x', 'agent-x-aaaaaa', 'def-x');
      const session = insertSession({ workspaceId: 'ws-1', title: '未加载态会话' });
      addSessionMember(session.id, 'inst-x', true);

      const ports = sessionServerPorts();
      expect(() => ports.isTurnInFlight('s-1')).toThrow('远端会话子节点依赖未加载');
      expect(() => ports.sessionAgents(session.id)).toThrow('远端会话子节点依赖未加载');
      expect(() => ports.stopSession('s-1')).toThrow('远端会话子节点依赖未加载');
      await expect(
        ports.sendRemoteMessage({ sessionId: 's-1', body: '你好', messageId: 'm-1' }),
      ).rejects.toThrow('远端会话子节点依赖未加载');

      // 直落行挂钩的 appendEvent 同样不静默：抛错被 DB 层接住记 warn（消息行照常落库）。
      // sink 只对已登记的远端归属会话生效——把上面那个会话登记为远端归属
      upsertRemoteOwner({ sessionId: session.id, ownerNodeId: 'node-1', groupId: null });
      vi.mocked(logger.warn).mockClear();
      const tearDown = wireDirectRowSink();
      try {
        insertMessage({
          sessionId: session.id,
          sender: 'owner',
          eventType: 'm.room.message',
          body: '未加载态的直落行',
        });
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('插入后挂钩抛错'),
          expect.objectContaining({ error: expect.stringContaining('远端会话子节点依赖未加载') }),
        );
      } finally {
        tearDown();
      }
    } finally {
      await loadRemoteSessionChildDeps();
    }
  });

  it('重新加载后端口恢复可用（幂等预加载）', async () => {
    await expect(loadRemoteSessionChildDeps()).resolves.toBeUndefined();
    const ports = sessionServerPorts();
    expect(ports.isTurnInFlight('s-1')).toBe(false);
    expect(ports.sessionAgents('s-1')).toEqual([]);
    expect(ports.stopSession('s-1')).toBeUndefined(); // 测试环境无 RouterService → no-op
  });
});

describe('sessionServerPorts — 脏载荷', () => {
  it('payload_json 损坏 → 记 warn（带 messageId 与 seq）并回落空对象', () => {
    const session = insertSession({ workspaceId: 'ws-1', title: '会话' });
    const m = insertMessage({ sessionId: session.id, sender: 'agent-coder', eventType: 'text', body: '' });
    const evt = insertEvent({ messageId: m.id, seq: 1, eventType: 'text_delta', payload: { delta: 'x' } });
    const rowid = (
      getDb().prepare('SELECT rowid AS rid FROM message_events WHERE id = ?').get(evt.id) as { rid: number }
    ).rid;
    getDb().prepare('UPDATE message_events SET payload_json = ? WHERE id = ?').run('{bad json', evt.id);
    vi.mocked(logger.warn).mockClear();

    const page = sessionServerPorts().readEvents({ sessionId: session.id, afterSeq: 0, limit: 200 });
    expect(page).not.toBeNull();
    expect(page!.events).toHaveLength(1);
    expect(page!.events[0]!.payload).toEqual({});
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('载荷'),
      expect.objectContaining({ messageId: m.id, seq: rowid }),
    );
  });
});
