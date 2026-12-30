// electron/tests/hub/session-server-ports.test.ts
//
// 子节点远端会话生产端口（session-server-ports.ts）真库回归锁：
//   - readEvents 的游标是事件全序键（message_events.rowid 投影为 seq），不是单条消息
//     内的 message_events.seq——跨消息分页不重复、不跳过、hasMore 正确
//   - 字节上限：按 payload_json 的 UTF-8 字节数累计（终审修复波 F1——此前按码元，全中文
//     载荷实际上限接近 3 倍），加当前这条超限时在当前这条之前截断；页内一条都没有时
//     不截断（至少前进一条）
//   - 有界读查询（终审修复波 F1）：结果集与改前查询逐行等价（参照实现留在测试里）、
//     查询计划不扫 message_events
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
import { insertEvent, nextSeqForMessage } from '../../src/main/storage/messages/events-repo';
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
import { PLACEHOLDER_TITLE } from '../../src/main/im/session-title';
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

  it('字节上限：按 payload_json 的 UTF-8 字节数累计（本例全是 ASCII，字节 = 码元），超限截在当前这条之前并置 hasMore；单条超限时仍返回该条', () => {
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

// ─── 终审修复波 F1：有界读查询与页字节口径 ──────────────────────────────────
// 改前的读查询（message_events e JOIN messages m … ORDER BY e.rowid）在无统计信息时每次都
// 遍历本会话全部事件的索引条目再排序——主节点在会话「热」时每 500ms 拉一次，是子节点
// （执行方）主进程的同步工作，成本随会话总事件数线性增长。改法是只读「游标之后还有
// 新事件的消息」；下面三把锁钉住：结果集与改前逐行等价、查询计划不扫 message_events、
// 页字节上限按 UTF-8 字节。

/** 参照分页查询——改前的那条（**有意为之的重复，不许改成生产用的那条**：等价锁拿它当黄金参照） */
const REFERENCE_PAGE_SQL = `SELECT e.rowid AS seq, e.message_id AS message_id, e.event_type AS event_type,
               e.payload_json AS payload_json, e.created_at AS created_at
          FROM message_events e JOIN messages m ON m.id = e.message_id
         WHERE m.session_id = ? AND e.rowid > ?
         ORDER BY e.rowid ASC LIMIT ?`;

interface PageSqlRow {
  seq: number;
  message_id: string;
  event_type: string;
  payload_json: string;
  created_at: number;
}

/** 参照分页（同投影、同 limit + 1；等价锁的载荷都很小、不触及字节上限） */
function referencePage(sessionId: string, afterSeq: number, limit: number) {
  const rows = getDb().prepare(REFERENCE_PAGE_SQL).all(sessionId, afterSeq, limit + 1) as PageSqlRow[];
  return {
    events: rows.slice(0, limit).map((r) => ({
      seq: r.seq,
      messageId: r.message_id,
      eventType: r.event_type,
      payload: JSON.parse(r.payload_json) as Record<string, unknown>,
      createdAt: r.created_at,
    })),
    hasMore: rows.length > limit,
  };
}

const rowidOfEvent = (eventId: string): number =>
  (getDb().prepare('SELECT rowid AS rid FROM message_events WHERE id = ?').get(eventId) as { rid: number }).rid;

describe('sessionServerPorts — readEvents 有界读查询（终审修复波 F1）', () => {
  it('结果集等价锁：多会话交错（含无事件消息与单事件消息）下，与参照查询逐行相等、hasMore 相等', () => {
    let seed = 20261227;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const sessions = ['甲', '乙', '丙'].map((tag) =>
      insertSession({ workspaceId: 'ws-1', title: `会话${tag}` }),
    );
    const messages = sessions.map((s) =>
      Array.from({ length: 8 }, (_, i) =>
        insertMessage({ sessionId: s.id, sender: 'owner', eventType: 'm.room.message', body: `${s.id}-${i}` }),
      ),
    );
    // 无事件消息：会话 0 的第 0 条、会话 1 的第 3 条、会话 2 的第 5 条
    const noEvents = new Set([messages[0]![0]!.id, messages[1]![3]!.id, messages[2]![5]!.id]);
    // 单事件消息：会话 0 的第 1 条、会话 2 的第 2 条、会话 1 的第 7 条
    const single = new Set([messages[0]![1]!.id, messages[2]![2]!.id, messages[1]![7]!.id]);
    // 事件交错插入（每轮打乱会话次序，rowid 在会话间交错）
    for (let round = 0; round < 6; round += 1) {
      const order = [0, 1, 2].sort(() => rnd() - 0.5);
      for (const si of order) {
        for (const m of messages[si]!) {
          if (noEvents.has(m.id)) continue;
          if (single.has(m.id)) {
            if (round === 0) {
              insertEvent({ messageId: m.id, seq: nextSeqForMessage(m.id), eventType: 'direct_body', payload: { body: m.body } });
            }
            continue;
          }
          if (rnd() < 0.6) {
            insertEvent({ messageId: m.id, seq: nextSeqForMessage(m.id), eventType: 'text_delta', payload: { delta: `r${round}` } });
          }
        }
      }
    }
    const allRowids = (getDb().prepare('SELECT rowid AS rid FROM message_events ORDER BY rowid').all() as Array<{ rid: number }>).map(
      (r) => r.rid,
    );
    expect(allRowids.length).toBeGreaterThan(20);
    const maxRowid = allRowids[allRowids.length - 1]!;
    const cursors = [0, maxRowid + 1, maxRowid + 999, ...allRowids];
    for (let i = 0; i < 40; i += 1) cursors.push(Math.floor(rnd() * (maxRowid + 5)) - 1);

    const ports = sessionServerPorts();
    let compared = 0;
    for (const sessionId of sessions.map((s) => s.id)) {
      for (const afterSeq of cursors) {
        for (const limit of [1, 2, 3, 5, 200]) {
          const page = ports.readEvents({ sessionId, afterSeq, limit });
          const reference = referencePage(sessionId, afterSeq, limit);
          expect(
            { events: page!.events, hasMore: page!.hasMore },
            `sessionId=${sessionId} afterSeq=${afterSeq} limit=${limit}`,
          ).toEqual(reference);
          compared += 1;
        }
      }
    }
    // 自证比对面：三个会话都确实有事件（不是空对空的等价）
    for (const s of sessions) {
      const full = ports.readEvents({ sessionId: s.id, afterSeq: 0, limit: 200 });
      expect(full!.events.length, `会话 ${s.id}`).toBeGreaterThan(0);
    }
    expect(compared).toBe(3 * cursors.length * 5);
  });

  it('查询计划锁：先按会话取消息、相关子查询走 idx_events_msg_seq 的覆盖索引寻位、外层按 message_id 取事件；不以扫 message_events 作外层循环', () => {
    const session = insertSession({ workspaceId: 'ws-1', title: '计划锁会话' });
    const m = insertMessage({ sessionId: session.id, sender: 'owner', eventType: 'm.room.message', body: 'x' });
    insertEvent({ messageId: m.id, seq: 0, eventType: 'direct_body', payload: { body: 'x' } });

    // 生产函数实际 prepare 的那条分页 SQL（按投影列认出——锁的是生产真跑的语句，不是抄本）。
    // 调用记录要在 restore 之前取（mockRestore 连调用记录一起清）
    const db = getDb();
    const prepareSpy = vi.spyOn(db, 'prepare');
    let pageSql: string | undefined;
    try {
      sessionServerPorts().readEvents({ sessionId: session.id, afterSeq: 0, limit: 200 });
      const calls = prepareSpy.mock.calls.filter((call) => call[0].includes('e.rowid AS seq'));
      expect(calls).toHaveLength(1);
      pageSql = calls[0]![0];
    } finally {
      prepareSpy.mockRestore();
    }
    const sql = pageSql!;
    // 计划不随绑定值变（EXPLAIN QUERY PLAN 不绑定值）：占位符个数按 SQL 数，首参是会话 id、
    // 其余是游标 / limit
    const placeholders = (sql.match(/\?/g) ?? []).length;
    const plan = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all('session', ...Array.from({ length: placeholders - 1 }, () => 0)) as Array<{ detail: string }>
    ).map((r) => r.detail);

    // 只认稳定片段（SQLite 版本间措辞会变，不逐字比对整行）
    expect(plan.some((line) => line.includes('idx_messages_room_created') && line.includes('(session_id=?)')), plan.join('\n')).toBe(true);
    expect(plan.some((line) => /CORRELATED.*SUBQUERY/.test(line)), plan.join('\n')).toBe(true);
    expect(
      plan.some((line) => line.startsWith('SEARCH e2 USING COVERING INDEX idx_events_msg_seq') && line.includes('(message_id=?)')),
      plan.join('\n'),
    ).toBe(true);
    expect(
      plan.some((line) => line.startsWith('SEARCH e USING INDEX idx_events_msg_seq') && line.includes('(message_id=?)')),
      plan.join('\n'),
    ).toBe(true);
    // 不得以扫 message_events 作外层循环（全表扫或按 rowid 范围扫——后者把成本换成
    // 「游标之后所有会话的事件」，被看着的远端会话闲置时每次轮询都全扫此后别家追加的行）
    for (const line of plan) {
      expect(line, `计划行扫了 message_events：${line}`).not.toMatch(/\bSCAN\b/);
      expect(line, `计划行按 rowid 范围扫 message_events：${line}`).not.toMatch(/INTEGER PRIMARY KEY \(rowid>\?\)/);
    }
  });

  it('字节口径：页字节上限按 payload_json 的 UTF-8 字节数累计——全中文载荷比按码元更早截断，页内字节合计 ≤ 上限', () => {
    const session = insertSession({ workspaceId: 'ws-1', title: '全中文载荷会话' });
    const m = insertMessage({ sessionId: session.id, sender: 'agent-coder', eventType: 'text', body: '' });
    // 每条 40 万个汉字：码元 ≈ 40 万、UTF-8 字节 = 120 万。三条合计码元 ≈ 120 万（< 2 MiB，
    // 按码元一页装得下）、字节 = 360 万（> 2 MiB，按字节第一条之后就得截）
    const evs = [0, 1, 2].map((seq) =>
      insertEvent({ messageId: m.id, seq, eventType: 'text_delta', payload: { delta: '汉'.repeat(400_000) } }),
    );
    const payloadJson = (eventId: string): string =>
      (getDb().prepare('SELECT payload_json AS p FROM message_events WHERE id = ?').get(eventId) as { p: string }).p;
    const units = evs.reduce((sum, ev) => sum + payloadJson(ev.id).length, 0);
    const bytes = evs.reduce((sum, ev) => sum + Buffer.byteLength(payloadJson(ev.id), 'utf8'), 0);
    // 自证前提：这组数据按码元不截断、按字节必须截断——否则本用例区分不了两种口径
    expect(units).toBeLessThan(SESSION_EVENTS_PAGE_BYTES_MAX);
    expect(bytes).toBeGreaterThan(SESSION_EVENTS_PAGE_BYTES_MAX);

    const ports = sessionServerPorts();
    const page1 = ports.readEvents({ sessionId: session.id, afterSeq: 0, limit: 50 });
    expect(page1!.events.map((e) => e.seq)).toEqual([rowidOfEvent(evs[0]!.id)]);
    expect(page1!.hasMore).toBe(true);
    expect(
      page1!.events.reduce((sum, e) => sum + Buffer.byteLength(payloadJson(evs.find((ev) => rowidOfEvent(ev.id) === e.seq)!.id), 'utf8'), 0),
    ).toBeLessThanOrEqual(SESSION_EVENTS_PAGE_BYTES_MAX);

    const page2 = ports.readEvents({ sessionId: session.id, afterSeq: rowidOfEvent(evs[0]!.id), limit: 50 });
    expect(page2!.events.map((e) => e.seq)).toEqual([rowidOfEvent(evs[1]!.id)]);
    expect(page2!.hasMore).toBe(true);
    const page3 = ports.readEvents({ sessionId: session.id, afterSeq: rowidOfEvent(evs[1]!.id), limit: 50 });
    expect(page3!.events.map((e) => e.seq)).toEqual([rowidOfEvent(evs[2]!.id)]);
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

describe('sessionServerPorts — remoteOwnerOf（请求方核对的登记投影，hub 1.15 任务 6）', () => {
  it('已登记会话 → 登记行里的 owner_node_id；未登记 → null', () => {
    const s1 = insertSession({ workspaceId: 'ws-1', title: '已登记会话' });
    upsertRemoteOwner({ sessionId: s1.id, ownerNodeId: 'node-master', groupId: null });
    const s2 = insertSession({ workspaceId: 'ws-1', title: '未登记会话' });

    const ports = sessionServerPorts();
    expect(ports.remoteOwnerOf(s1.id)).toBe('node-master');
    expect(ports.remoteOwnerOf(s2.id)).toBeNull();
  });
});

describe('sessionServerPorts — onRequesterMismatch（请求方不匹配的留痕，设计 2026-12-27 §6.2 配套）', () => {
  it('生产实现记一条中文 warn，载荷恰为 method / sessionId / fromNodeId 三键（不带正文、不带会话内容）', () => {
    vi.mocked(logger.warn).mockClear();
    const ports = sessionServerPorts();
    const info = { method: 'session.events', sessionId: 's-1', fromNodeId: 'n-not-the-owner' };

    ports.onRequesterMismatch?.(info);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('远端会话请求方与登记的所有者不一致，已按 not_found 拒绝', {
      method: 'session.events',
      sessionId: 's-1',
      fromNodeId: 'n-not-the-owner',
    });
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

// ─── session.open 生产端口（远端会话步 3「直接新建」的子节点一侧，设计 2026-12-30 §5.3）──
// 同名工作空间解析、目标解析（slug / 成员名，名单排除口径与委派进站解析同源）、
// 建会（写路径红线：会话行走 createCollabSession）、登记所有者（upsertRemoteOwner，
// group_id 在 open 路径非空）。重依赖经 RemoteSessionChildDeps 动态预加载。

function seedWorkspaceNamed(id: string, name: string): void {
  seedWorkspace(id);
  getDb().prepare('UPDATE workspaces SET name = ? WHERE id = ?').run(name, id);
}

describe('sessionServerPorts — session.open 生产端口（远端会话步 3）', () => {
  it('workspaceIdByName：按名字找到同名工作空间 id；找不到 → null', () => {
    seedWorkspaceNamed('ws-2', '项目甲');
    const ports = sessionServerPorts();
    expect(ports.workspaceIdByName('项目甲')).toBe('ws-2');
    expect(ports.workspaceIdByName('ws-1')).toBe('ws-1');
    expect(ports.workspaceIdByName('不存在的空间')).toBeNull();
  });

  it('resolveAgentBySlug / resolveAgentByName：按定义 slug / 定义名解析工作空间成员实例；解析不到 → null', () => {
    seedDef('def-g', '通用助手', 'general-assistant', { providerId: null, name: 'unused' });
    seedAgent('inst-g', 'agent-g-aaaaaa', 'def-g');
    seedDef('def-jia', '甲', 'jia', { providerId: null, name: 'unused' });
    seedAgent('inst-jia', 'agent-jia-aaaaaa', 'def-jia');
    const ports = sessionServerPorts();
    expect(ports.resolveAgentBySlug('ws-1', 'general-assistant')).toBe('inst-g');
    expect(ports.resolveAgentBySlug('ws-1', 'nope')).toBeNull();
    // 按名解析的 agentName 是定义名（镜像成员与快照名同口径）
    expect(ports.resolveAgentByName('ws-1', '甲')).toBe('inst-jia');
    expect(ports.resolveAgentByName('ws-1', '不存在')).toBeNull();
  });

  it('createChatSession：agent 目标建 chat 会话（单成员 quick、给定标题 title_auto=0）；registerOwner 落非空 group_id', () => {
    seedDef('def-g', '通用助手', 'general-assistant', { providerId: null, name: 'unused' });
    seedAgent('inst-g', 'agent-g-aaaaaa', 'def-g');
    const ports = sessionServerPorts();

    const row = ports.createChatSession({
      workspaceId: 'ws-1',
      title: '投标',
      target: { type: 'agent', instanceId: 'inst-g' },
    });
    expect(row.kind).toBe('chat');
    expect(row.title).toBe('投标');
    expect(row.titleAuto).toBe(false);
    expect(row.sessionType).toBe('quick');
    expect(row.workspaceId).toBe('ws-1');
    const members = getDb()
      .prepare('SELECT instance_id, is_leader FROM session_members WHERE session_id = ?')
      .all(row.id) as Array<{ instance_id: string; is_leader: number }>;
    expect(members).toEqual([{ instance_id: 'inst-g', is_leader: 1 }]);

    ports.registerOwner({ sessionId: row.id, ownerNodeId: 'node-master', groupId: 'g-1' });
    expect(getRemoteOwner(row.id)).toEqual({ ownerNodeId: 'node-master', groupId: 'g-1' });
  });

  it('createChatSession：null 标题 → 占位标题 + title_auto=1；members 目标（含队长）→ collab + is_leader 快照', () => {
    seedDef('def-jia', '甲', 'jia', { providerId: null, name: 'unused' });
    seedAgent('inst-jia', 'agent-jia-aaaaaa', 'def-jia');
    seedDef('def-yi', '乙', 'yi', { providerId: null, name: 'unused' });
    seedAgent('inst-yi', 'agent-yi-aaaaaa', 'def-yi');
    const ports = sessionServerPorts();

    const row = ports.createChatSession({
      workspaceId: 'ws-1',
      title: null,
      target: { type: 'members', instanceIds: ['inst-jia', 'inst-yi'], leaderInstanceId: 'inst-jia' },
    });
    expect(row.title).toBe(PLACEHOLDER_TITLE);
    expect(row.titleAuto).toBe(true);
    expect(row.sessionType).toBe('collab');
    const members = getDb()
      .prepare('SELECT instance_id, is_leader FROM session_members WHERE session_id = ? ORDER BY is_leader DESC')
      .all(row.id) as Array<{ instance_id: string; is_leader: number }>;
    expect(members).toEqual([
      { instance_id: 'inst-jia', is_leader: 1 },
      { instance_id: 'inst-yi', is_leader: 0 },
    ]);
  });
});

describe('session.open 生产端口 — 依赖未加载（启动期预加载合同）', () => {
  it('未加载时四个解析 / 建会端口抛「远端会话子节点依赖未加载」；registerOwner 不依赖预加载、照常登记', async () => {
    __resetChildDepsForTest();
    try {
      const ports = sessionServerPorts();
      expect(() => ports.workspaceIdByName('ws-1')).toThrow('远端会话子节点依赖未加载');
      expect(() => ports.resolveAgentBySlug('ws-1', 'x')).toThrow('远端会话子节点依赖未加载');
      expect(() => ports.resolveAgentByName('ws-1', 'x')).toThrow('远端会话子节点依赖未加载');
      expect(() =>
        ports.createChatSession({
          workspaceId: 'ws-1',
          title: null,
          target: { type: 'agent', instanceId: 'inst-g' },
        }),
      ).toThrow('远端会话子节点依赖未加载');

      // registerOwner 用静态 import 的 upsertRemoteOwner，不依赖预加载
      const s = insertSession({ workspaceId: 'ws-1', title: '未加载态登记' });
      expect(() => ports.registerOwner({ sessionId: s.id, ownerNodeId: 'n-1', groupId: 'g-1' })).not.toThrow();
      expect(getRemoteOwner(s.id)).toEqual({ ownerNodeId: 'n-1', groupId: 'g-1' });
    } finally {
      await loadRemoteSessionChildDeps();
    }
  });

  it('重新加载后 session.open 端口恢复可用（幂等预加载）', async () => {
    await expect(loadRemoteSessionChildDeps()).resolves.toBeUndefined();
    seedWorkspaceNamed('ws-2', '项目甲');
    seedDef('def-g', '通用助手', 'general-assistant', { providerId: null, name: 'unused' });
    seedAgent('inst-g', 'agent-g-aaaaaa', 'def-g');
    const ports = sessionServerPorts();
    expect(ports.workspaceIdByName('项目甲')).toBe('ws-2');
    // seedAgent 固定种在 ws-1——按名建会也在 ws-1（这里锁的是「预加载后端口可用」，
    // 不锁跨空间解析）
    expect(ports.resolveAgentBySlug('ws-1', 'general-assistant')).toBe('inst-g');
    const row = ports.createChatSession({
      workspaceId: 'ws-1',
      title: null,
      target: { type: 'agent', instanceId: 'inst-g' },
    });
    expect(row.workspaceId).toBe('ws-1');
    expect(row.kind).toBe('chat');
  });
});

// ─── session.open 依赖的静态导入纪律（源码读取型锁，任务书 C2）──────────────────────
// im/session-ops 与 hub/delegation-ports 在 38 成员的大导入环里（hub/index 在环上——本模块
// 对它们加静态 import 会闭合大环、导入环锁会红，扫描器实测 38 → 39 成员）；workspace/crud
// 不在任何环里，但同样只经预加载（与另两段同一装载时机）。session-server.ts /
// session-server-ports.ts 一律只能经 RemoteSessionChildDeps 动态预加载。
// 口径与导入环锁一致：跳过 `import type` 语句（行尾带注释的也算）与类型位置的
// `import('…')`；抓取面覆盖 import…from / 副作用 import / require('…') 三种静态值
// 导入形态（小修 H——此前只认 from，副作用与 require 形态漏检）。

/** 源码里的静态值导入指定符清单（去掉 import type 语句〔行尾带注释也算〕与类型位置的
 *  动态 import 后按三种形态取：import…from 的 from 指定符、无 from 子句的副作用 import、
 *  CommonJS require('…')）。
 *  行尾注释剥离只做在 import type 的剥离规则里——通用的「整行剥 // 注释」会把字符串
 *  字面量里的 `//`（如 https:// URL）一起吃掉，这里不需要那个口径。 */
function staticValueImportSpecs(source: string): string[] {
  const withoutTypeImports = source.replace(
    /^\s*import\s+type\s+[^;]*?from\s*['"][^'"]+['"];?\s*(?:\/\/[^\n]*)?$/gm,
    '',
  );
  const withoutDynamic = withoutTypeImports.replace(/import\(\s*['"][^'"]+['"]\s*\)/g, '');
  const fromSpecs = [...withoutDynamic.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
  // 副作用 import（无 from 子句）：`import '../im/session-ops';`——与小修前只认 from 的
  // 判法相比，这种形态此前完全漏检
  const sideEffectSpecs = [...withoutDynamic.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)].map(
    (m) => m[1]!,
  );
  // CommonJS require：`require('…')`——编译产物里的静态值导入形态，源码纪律同样适用
  const requireSpecs = [...withoutDynamic.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)].map(
    (m) => m[1]!,
  );
  return [...fromSpecs, ...sideEffectSpecs, ...requireSpecs];
}

/** 指定符清单 → 命中禁入清单的标签（主锁与「锁有牙」用例共用同一判法） */
function bannedSpecLabels(specs: ReadonlyArray<string>): string[] {
  return specs
    .map((spec) => {
      const hit = SESSION_OPEN_BANNED_SPECS.find(({ pattern }) => pattern.test(spec));
      return hit ? hit.label : null;
    })
    .filter((label): label is string => label !== null);
}

const SESSION_OPEN_BANNED_SPECS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /im\/session-ops$/, label: 'im/session-ops' },
  { pattern: /hub\/delegation-ports$/, label: 'hub/delegation-ports' },
  { pattern: /\/workspace\//, label: 'workspace/*' },
];

describe('session.open 依赖的静态导入纪律（源码读取型锁）', () => {
  it('session-server.ts / session-server-ports.ts 不静态 import im/session-ops、hub/delegation-ports、workspace/*（只能动态预加载）', () => {
    for (const rel of [
      '../../src/main/hub/session-server.ts',
      '../../src/main/hub/session-server-ports.ts',
    ]) {
      const source = fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
      const banned = bannedSpecLabels(staticValueImportSpecs(source));
      expect(banned, `${rel} 静态 import 了重依赖（${banned.join(', ')}）——只能经 RemoteSessionChildDeps 动态预加载`).toEqual([]);
    }
  });

  it('锁有牙（正向对照）：同一判法能从源码里读出真实的静态值 import（session-wire）', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../src/main/hub/session-server.ts'),
      'utf8',
    );
    expect(staticValueImportSpecs(source)).toContain('./session-wire');
    // 类型 import 不算：session-server.ts 对 im/session-ops 只允许 import type
    const sessionServerSource = source;
    expect(sessionServerSource).toMatch(/import\s+type\s+\{ CollabTarget \}\s+from\s+'\.\.\/im\/session-ops'/);
    expect(
      staticValueImportSpecs(sessionServerSource).filter((spec) => spec.includes('im/session-ops')),
    ).toEqual([]);
  });

  // 小修 H——此前锁的三个盲区：副作用 import（无 from 子句）、require('…')、
  // 行尾带注释的 import type 误报。以下用例用合成源码核对判法本身（真实源文件
  // 之所以干净，正是靠这些判法把守——变异：把判法退回只认 from 的旧版 → 红）。
  it('副作用 import（无 from 子句）也被抓：import \'<重依赖>\' 同样算静态值导入', () => {
    const specs = staticValueImportSpecs(`import './session-wire';\nimport '../im/session-ops';\n`);
    expect(specs).toContain('./session-wire');
    expect(specs).toContain('../im/session-ops');
    expect(bannedSpecLabels(specs)).toEqual(['im/session-ops']);
  });

  it("require('…') 也被抓：CommonJS 形态的静态值导入同判", () => {
    const specs = staticValueImportSpecs(
      `const x = require('./session-wire');\nconst y = require('../hub/delegation-ports');\n`,
    );
    expect(specs).toContain('./session-wire');
    expect(bannedSpecLabels(specs)).toEqual(['hub/delegation-ports']);
  });

  it("行尾带注释的 import type 不误报：`import type … from '…'; // 注释` 照常剥离", () => {
    const specs = staticValueImportSpecs(
      `import type { CollabTarget } from '../im/session-ops'; // 类型位置——允许\nimport { A } from './session-wire';\n`,
    );
    expect(specs).toEqual(['./session-wire']);
    expect(bannedSpecLabels(specs)).toEqual([]);
  });
});
