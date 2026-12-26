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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { insertMessage } from '../../src/main/storage/messages/repo';
import { insertEvent } from '../../src/main/storage/messages/events-repo';
import { createHubDelegationSettingsStore } from '../../src/main/hub/delegation-settings';
import { createHubViewSettingsStore } from '../../src/main/hub/view-settings';
import { sessionServerPorts } from '../../src/main/hub/session-server-ports';
import { SESSION_EVENTS_PAGE_BYTES_MAX } from '../../src/main/hub/session-wire';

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

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-session-ports-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  seedWorkspace('ws-1');
});

afterEach(() => {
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
