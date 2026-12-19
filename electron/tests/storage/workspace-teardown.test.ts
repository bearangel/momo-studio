// electron/tests/storage/workspace-teardown.test.ts
//
// 工作空间拆除模块的行为锁（设计 docs/specs/2026-12-19-workspace-delete-teardown-design.md
// §5.3 删除顺序 / §5.6 满载夹具）：
//   - 满载夹具：OWNED_ROWS 的每张表各种一行归属被删工作空间的数据 + 级联链上的代表行 →
//     拆除 → 扫描全库每个归属键列，命中该空间任何 id 的行数必须为 0（顺序错了这条先红）；
//     同时全库逐表行数回到「只种对照空间时」的样子——多删一行、少删一行都红
//   - 事务原子性：事务靠后的语句注入失败 → 连已执行的记忆索引删除一起回滚
//   - 授权回滚：删除事务失败 → 会话授权与工作空间授权两把 KV 键随事务一起回来（设计 §5.8「整体回滚，
//     工作空间原样保留」；经生产 deleteWorkspace + 真实 write-grant，不 mock）
//   - 会话族：purgeSessionRows 先于删会话行，调用方随后删会话行不报错
//
// 夹具说明：记忆一律经生产 insertMemory 落库（主表与索引同步写，「按词 MATCH」的断言才有牙——
// 直接写主表不写索引，词不命中是假绿）；会话 / 分组 / 消息 / 事件 / 压缩快照 / 任务走各自的
// 仓库函数；没有轻量仓库函数的表（工作空间行、成员、团队、变更账……）按 schema 的
// NOT NULL / CHECK 列写最小行。对照空间用同一个夹具函数再种一份，「别的空间不受影响」
// 因此是逐表锁住的，而不是只看一条消息。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  OWNED_ROWS,
  listSessionMessageIds,
  listWorkspaceMessageIds,
  purgeSessionRows,
  teardownWorkspaceRows,
} from '../../src/main/storage/workspace-teardown';
import {
  addSessionMember,
  insertSession,
  insertSessionGroup,
  setSessionGroup,
} from '../../src/main/storage/sessions/repo';
import { insertMessage } from '../../src/main/storage/messages/repo';
import { insertEventBatch } from '../../src/main/storage/messages/events-repo';
import { writeCompactSnapshot } from '../../src/main/storage/messages/event-compaction';
import { insertMemory } from '../../src/main/storage/memories/repo';
import { insertTask } from '../../src/main/storage/tasks/repo';
import { deleteWorkspace } from '../../src/main/workspace/crud';
import { getGrantedDirs, grantWriteDirs } from '../../src/main/sandbox/write-grant';

type Db = ReturnType<typeof getDb>;

/** 归属键列（与归属审计锁同一口径：设计 §5.6） */
const OWNERSHIP_KEY_COLUMNS = [
  'workspace_id',
  'session_id',
  'task_id',
  'message_id',
  'depends_on_task_id',
] as const;

/**
 * 级联链上的代表表（不在 OWNED_ROWS 里、随会话 / 任务 / 团队 / 工作空间行级联消失）。
 * 夹具自检用：每张表在拆除前至少要有一行归属被删空间，否则「零残留」在这些表上是空转。
 */
const CASCADE_CHAIN_TABLES = [
  'message_events',
  'session_members',
  'session_compactions',
  'session_model_overrides',
  'session_summaries',
  'human_requests',
  'task_runs',
  'tasks',
  'teams',
  'workspace_agent_members',
  'workspace_allocations',
  'workspace_members',
  'workspace_settings',
] as const;

/**
 * FTS5 的结构影子表：删索引项之后段会合并，行数不保证——逐表行数对照时跳过。
 * 记忆索引另有三把锁：按词 MATCH、`memories_fts_docsize` 对照主表的漂移数、`memories_fts` 本身的行数。
 */
const FTS_SEGMENT_SHADOW_TABLES: ReadonlySet<string> = new Set([
  'memories_fts_config',
  'memories_fts_data',
  'memories_fts_idx',
]);

const tmpRoot = path.join(os.tmpdir(), `ap-ws-teardown-${Date.now()}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ─── 夹具 ──────────────────────────────────────────────────────────────────

interface SeededWorkspace {
  workspaceId: string;
  /** 两个会话：甲在分组里、挂团队、带会话级数据，乙只有消息族；各有一条会话级记忆 */
  sessions: [string, string];
  /** 两个任务：任务二挂在任务分组上（tasks.group_id 对它是无级联外键） */
  taskIds: [string, string];
  /** 该空间的全部消息：甲两条（其一带 workspace_id、其二留 NULL = 存量形态）、乙一条、
   *  会话行已不存在的孤儿一条（只靠 workspace_id 认领） */
  messageIds: string[];
  /** 会话 id → 该会话的消息 id（孤儿消息没有会话行，不在此表） */
  messagesBySession: Record<string, string[]>;
  /** 记忆按词断言用的词：工作空间级两条同词、两个会话各一个会话级词 */
  words: { workspace: string; session1: string; session2: string };
  /** 该空间的全部 id（扫描器的 needles）：工作空间 / 会话 / 任务 / 消息，加上分组、团队、成员、run 的 id */
  allIds: string[];
}

/**
 * 种一个「满载」的工作空间：OWNED_ROWS 的 13 张表各至少一行 + 级联链代表行，全部归属它。
 * `prefix` 是各行 id 的前缀，也是记忆词的词根（`${prefix}ws` / `${prefix}ses1` / `${prefix}ses2`）——
 * 取纯字母，分词后是单个 token。
 */
function seedOwnedWorkspace(db: Db, prefix: string): SeededWorkspace {
  const id = (suffix: string) => `${prefix}-${suffix}`;
  const workspaceId = id('ws');
  const leaderId = id('leader');
  const teamId = id('team');
  const taskGroupId = id('task-group');

  // ── 工作空间行与它的级联族（随第 10 步 DELETE FROM workspaces 消失）──
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, ?, '', '/tmp/none', 0, '@owner', '📁')`,
  ).run(workspaceId, prefix);
  db.prepare(
    `INSERT INTO workspace_members (workspace_id, matrix_user_id, role) VALUES (?, '@owner', 'owner')`,
  ).run(workspaceId);
  db.prepare('INSERT INTO workspace_settings (workspace_id) VALUES (?)').run(workspaceId);
  db.prepare(
    `INSERT INTO workspace_allocations (workspace_id, capability_type, capability_ref) VALUES (?, 'mcp', ?)`,
  ).run(workspaceId, id('mcp'));
  // 智能体定义是全局的（v25 去编排）：各空间共用一个，不随空间删除
  db.prepare(
    `INSERT OR IGNORE INTO agent_definitions (id, name, slug, version, system_prompt, model_name)
     VALUES ('def-shared', '夹具定义', 'fixture-def', '1', 'p', 'm')`,
  ).run();
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES (?, ?, ?, ?)`,
  ).run(leaderId, workspaceId, 'def-shared', id('agent'));
  // 默认会话 agent 指向成员：workspaces 自己也是 workspace_agent_members 的子表（无级联外键）
  db.prepare('UPDATE workspaces SET default_agent_instance_id = ? WHERE id = ?').run(leaderId, workspaceId);
  db.prepare(
    `INSERT INTO agent_assignment_capabilities (assignment_id, capability_type, mode, ref)
     VALUES (?, 'tool', 'add', ?)`,
  ).run(leaderId, id('tool'));
  db.prepare('INSERT INTO teams (id, workspace_id, name, leader_instance_id) VALUES (?, ?, ?, ?)').run(
    teamId,
    workspaceId,
    prefix,
    leaderId,
  );
  db.prepare('INSERT INTO team_members (team_id, instance_id, added_at) VALUES (?, ?, 1)').run(teamId, leaderId);
  db.prepare(
    `INSERT INTO team_capabilities (team_id, capability_type, capability_ref, added_at) VALUES (?, 'skill', ?, 1)`,
  ).run(teamId, id('skill'));

  // ── 会话族（第 8 步 DELETE FROM sessions，会话级数据随之级联）──
  const group = insertSessionGroup(workspaceId, `${prefix} 分组`);
  const s1 = insertSession({ workspaceId, title: `${prefix} 甲`, teamId });
  const s2 = insertSession({ workspaceId, title: `${prefix} 乙` });
  setSessionGroup(s1.id, group.id);
  addSessionMember(s1.id, leaderId, true);
  db.prepare(
    'INSERT INTO session_summaries (session_id, summary, covered_until, updated_at) VALUES (?, ?, 1, 1)',
  ).run(s1.id, '摘要');
  db.prepare(
    'INSERT INTO session_compactions (session_id, summary, covered_until, updated_at) VALUES (?, ?, 1, 1)',
  ).run(s1.id, '压缩');
  db.prepare(
    `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name)
     VALUES (?, ?, 'prov', 'model')`,
  ).run(s1.id, leaderId);

  // ── 任务族（随第 10 步级联）──
  db.prepare(
    'INSERT INTO task_groups (id, workspace_id, name, position, created_at, updated_at) VALUES (?, ?, ?, 1024, 1, 1)',
  ).run(taskGroupId, workspaceId, prefix);
  const t1 = insertTask({ workspaceId, title: `${prefix} 任务一`, creatorUserId: '@owner' });
  const t2 = insertTask({ workspaceId, title: `${prefix} 任务二`, creatorUserId: '@owner', groupId: taskGroupId });
  db.prepare(
    `INSERT INTO task_runs (id, task_id, run_no, status, trigger, started_at, created_at, updated_at)
     VALUES (?, ?, 1, 'running', 'initial', 1, 1, 1)`,
  ).run(id('run'), t1.id);
  db.prepare('INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, 1)').run(
    t1.id,
    t2.id,
  );
  db.prepare(
    `INSERT INTO human_requests (id, session_id, task_id, kind, status, title, timeout_policy, created_at, updated_at)
     VALUES (?, ?, ?, 'question', 'pending', ?, 'keep_waiting', 1, 1)`,
  ).run(id('req'), s1.id, t1.id, prefix);

  // ── OWNED_ROWS：以任务 / 会话标注的账 ──
  db.prepare(
    'INSERT INTO task_scan_baseline (workspace_id, task_id, captured_at, degraded) VALUES (?, ?, 1, 0)',
  ).run(workspaceId, t1.id);
  db.prepare(
    'INSERT INTO task_scan_baseline_path (workspace_id, task_id, path, content_hash) VALUES (?, ?, ?, ?)',
  ).run(workspaceId, t1.id, id('baseline-path'), 'h');
  db.prepare(
    `INSERT INTO journal_entries (id, workspace_id, task_id, session_id, stream_session_id, tool_name, path, op, created_at)
     VALUES (?, ?, ?, ?, ?, 'edit_file', ?, 'modify', 1)`,
  ).run(id('je'), workspaceId, t1.id, s1.id, id('stream'), id('journal-path'));
  db.prepare(
    'INSERT INTO tool_calls (id, workspace_id, agent_bot_user_id, task_id, tool_name) VALUES (?, ?, ?, ?, ?)',
  ).run(id('tc'), workspaceId, id('agent'), t1.id, 'read_file');

  // ── OWNED_ROWS：以工作空间为键的其余表 ──
  db.prepare('INSERT INTO git_policies (workspace_id, config_json) VALUES (?, ?)').run(workspaceId, '{}');
  db.prepare('INSERT INTO hub_group_bindings (group_id, workspace_id, updated_at) VALUES (?, ?, 1)').run(
    id('hub-group'),
    workspaceId,
  );

  // ── 记忆（经仓库写入：主表 + FTS 索引）──
  const words = { workspace: `${prefix}ws`, session1: `${prefix}ses1`, session2: `${prefix}ses2` };
  insertMemory({
    scope: 'workspace',
    workspaceId,
    kind: 'rule',
    content: `空间规则 ${words.workspace}`,
    source: 'user',
  });
  insertMemory({
    scope: 'workspace',
    workspaceId,
    kind: 'knowledge',
    content: `空间知识 ${words.workspace}`,
    source: 'agent',
  });
  insertMemory({
    scope: 'session',
    workspaceId,
    sessionId: s1.id,
    kind: 'summary',
    content: `甲会话摘要 ${words.session1}`,
    source: 'auto',
  });
  insertMemory({
    scope: 'session',
    workspaceId,
    sessionId: s2.id,
    kind: 'summary',
    content: `乙会话摘要 ${words.session2}`,
    source: 'auto',
  });

  // ── 消息族 ──
  const m1 = insertMessage({
    sessionId: s1.id,
    sender: 'user',
    eventType: 'message',
    body: '一',
    workspaceId,
    taskId: t1.id,
  });
  // 存量形态：workspace_id 为 NULL，只靠 session_id 认领
  const m2 = insertMessage({ sessionId: s1.id, sender: 'assistant', eventType: 'message', body: '二' });
  const m3 = insertMessage({
    sessionId: s2.id,
    sender: 'user',
    eventType: 'message',
    body: '三',
    workspaceId,
  });
  // 孤儿形态：会话行早已不存在（解散会话留下的历史消息），只靠 workspace_id 认领
  const mOrphan = insertMessage({
    sessionId: id('ghost-session'),
    sender: 'user',
    eventType: 'message',
    body: '孤儿',
    workspaceId,
  });
  insertEventBatch([
    { messageId: m1.id, seq: 0, eventType: 'text_delta', payload: { delta: 'a' } },
    { messageId: m1.id, seq: 1, eventType: 'final', payload: {} },
    { messageId: m2.id, seq: 0, eventType: 'text_delta', payload: { delta: 'b' } },
    { messageId: m3.id, seq: 0, eventType: 'text_delta', payload: { delta: 'c' } },
  ]);
  for (const m of [m1, m2, m3, mOrphan]) writeCompactSnapshot(m.id);
  const fileRead = db.prepare(
    'INSERT INTO session_file_reads (session_id, path, content_hash, read_at) VALUES (?, ?, ?, 1)',
  );
  fileRead.run(s1.id, id('read-1'), 'h1');
  fileRead.run(s2.id, id('read-2'), 'h2');

  const messagesBySession: Record<string, string[]> = { [s1.id]: [m1.id, m2.id], [s2.id]: [m3.id] };
  return {
    workspaceId,
    sessions: [s1.id, s2.id],
    taskIds: [t1.id, t2.id],
    messageIds: [m1.id, m2.id, m3.id, mOrphan.id],
    messagesBySession,
    words,
    allIds: [
      workspaceId,
      group.id,
      taskGroupId,
      teamId,
      leaderId,
      id('run'),
      s1.id,
      s2.id,
      t1.id,
      t2.id,
      m1.id,
      m2.id,
      m3.id,
      mOrphan.id,
    ],
  };
}

// ─── 扫描器与量尺 ──────────────────────────────────────────────────────────

function allTables(db: Db): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

/** 全库逐表行数（FTS5 结构影子表除外，见 FTS_SEGMENT_SHADOW_TABLES） */
function tableCounts(db: Db): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of allTables(db)) {
    if (FTS_SEGMENT_SHADOW_TABLES.has(name)) continue;
    out[name] = (db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n;
  }
  return out;
}

/**
 * 全库每张表的每个归属键列上，命中 ids 的行数（表名 → 行数之和；只列非零的表）。
 * 行的任何一把归属键指向给定 id 就算命中——不依赖「这张表该按哪列删」的先验。
 */
function residueByTable(db: Db, ids: readonly string[]): Record<string, number> {
  if (ids.length === 0) return {};
  const placeholders = ids.map(() => '?').join(',');
  const out: Record<string, number> = {};
  for (const table of allTables(db)) {
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
    let n = 0;
    for (const { name } of columns) {
      if (!(OWNERSHIP_KEY_COLUMNS as readonly string[]).includes(name)) continue;
      const row = db
        .prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE "${name}" IN (${placeholders})`)
        .get(...ids) as { n: number };
      n += row.n;
    }
    if (n > 0) out[table] = n;
  }
  return out;
}

/** residueByTable 的总和：全库归属键列上命中 ids 的行数 */
function residueFor(db: Db, ids: readonly string[]): number {
  return Object.values(residueByTable(db, ids)).reduce((sum, n) => sum + n, 0);
}

/** 按词检索记忆索引，返回命中的 rowid（升序） */
function matchWord(db: Db, word: string): Array<{ rowid: number }> {
  return db
    .prepare('SELECT rowid FROM memories_fts WHERE memories_fts MATCH ? ORDER BY rowid')
    .all(word) as Array<{ rowid: number }>;
}

/** 索引漂移：影子表里有、主表里没有的 rowid 数（缺主表行的索引项用行查询看不见） */
function indexDrift(db: Db): number {
  return (
    db
      .prepare('SELECT COUNT(*) AS n FROM memories_fts_docsize WHERE rowid NOT IN (SELECT rowid FROM memories)')
      .get() as { n: number }
  ).n;
}

function countWhere(db: Db, table: string, column: string, values: readonly string[]): number {
  if (values.length === 0) return 0;
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE "${column}" IN (${values.map(() => '?').join(',')})`)
      .get(...values) as { n: number }
  ).n;
}

// ─── 用例 ──────────────────────────────────────────────────────────────────

describe('storage/workspace-teardown', () => {
  it('teardownWorkspaceRows：满载工作空间拆完全库零残留，别的空间与全局记忆不受影响，foreign_key_check 为空', () => {
    const db = getDb();
    // 对照空间先种、全局记忆先种：拆完之后全库逐表行数应当正好回到这时
    const control = seedOwnedWorkspace(db, 'bravo');
    const globalMemory = insertMemory({ scope: 'global', kind: 'rule', content: '全局规则 zzzglobal', source: 'user' });
    const baseline = tableCounts(db);
    const target = seedOwnedWorkspace(db, 'alpha');
    // 对照空间的任务依赖被删空间的任务：这条边随被依赖的任务一起走（留着就是「任一端任务不存在」的孤儿）
    db.prepare('INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, 1)').run(
      control.taskIds[0],
      target.taskIds[0],
    );

    // 夹具自检：清单每张表、级联链代表表各至少一行归属被删空间——清单加了表而夹具没跟上，这里先红
    const before = residueByTable(db, target.allIds);
    for (const { table } of OWNED_ROWS) {
      expect(before[table] ?? 0, `${table} 夹具缺行`).toBeGreaterThan(0);
    }
    for (const table of CASCADE_CHAIN_TABLES) {
      expect(before[table] ?? 0, `${table} 夹具缺行`).toBeGreaterThan(0);
    }
    const controlBefore = residueByTable(db, control.allIds);
    expect(residueFor(db, target.allIds)).toBeGreaterThan(0);

    // 列消息 id 的两个入口（给整理步骤用）：只认归属该空间的消息——存量 NULL 行与孤儿行都在内，
    // 对照空间的消息不在内
    expect(listWorkspaceMessageIds(target.workspaceId).sort()).toEqual([...target.messageIds].sort());
    const [s1] = target.sessions;
    expect(listSessionMessageIds([s1]).sort()).toEqual([...(target.messagesBySession[s1] ?? [])].sort());
    expect(listSessionMessageIds([])).toEqual([]);
    expect(listSessionMessageIds(['no-such-session'])).toEqual([]);

    const tables = teardownWorkspaceRows(target.workspaceId);

    // 返回值 = 各语句真实删掉的行数（级联带走的不计——与夹具逐表对得上）
    expect(tables).toEqual({
      memories: 4,
      message_compact_events: 4,
      messages: 4,
      session_file_reads: 2,
      task_dependencies: 2,
      journal_entries: 1,
      tool_calls: 1,
      task_scan_baseline: 1,
      task_scan_baseline_path: 1,
      sessions: 2,
      session_groups: 1,
      workspaces: 1,
      task_groups: 1,
      git_policies: 1,
      hub_group_bindings: 1,
    });

    // 全库零残留：每个归属键列上都不再命中该空间的任何 id
    expect(residueFor(db, target.allIds)).toBe(0);
    expect(residueByTable(db, target.allIds)).toEqual({});
    expect(db.pragma('foreign_key_check')).toEqual([]);

    // 记忆按词断言：被删空间的词不再命中（工作空间级两条 + 两个会话各一条）
    expect(matchWord(db, target.words.workspace)).toEqual([]);
    expect(matchWord(db, target.words.session1)).toEqual([]);
    expect(matchWord(db, target.words.session2)).toEqual([]);
    // 对照空间的词与全局词仍命中
    expect(matchWord(db, control.words.workspace)).toHaveLength(2);
    expect(matchWord(db, control.words.session1)).toHaveLength(1);
    expect(matchWord(db, control.words.session2)).toHaveLength(1);
    expect(matchWord(db, 'zzzglobal')).toEqual([{ rowid: globalMemory.rowid }]);
    expect(indexDrift(db)).toBe(0);

    // 别的空间不受影响：全库逐表行数回到只种对照空间时的样子（多删一行、少删一行都红）
    expect(tableCounts(db)).toEqual(baseline);
    // 对照空间逐表的键控行数：只有跨空间的那条依赖边随被删任务走了
    expect(residueByTable(db, control.allIds)).toEqual({
      ...controlBefore,
      task_dependencies: (controlBefore.task_dependencies ?? 0) - 1,
    });
    expect(db.inTransaction).toBe(false);
  });

  it('teardownWorkspaceRows：中途失败整体回滚（含已执行的记忆索引删除）', () => {
    const db = getDb();
    const target = seedOwnedWorkspace(db, 'romeo');
    const residueBefore = residueByTable(db, target.allIds);
    const countsBefore = tableCounts(db);
    const words = [target.words.workspace, target.words.session1, target.words.session2];
    const hitsBefore = words.map((word) => matchWord(db, word));
    expect(hitsBefore.map((rows) => rows.length)).toEqual([2, 1, 1]);

    // 事务靠后的语句（第 10 步 DELETE FROM workspaces）注入失败；记忆索引删除（第 1 步）在此之前已经执行
    const issued: string[] = [];
    const originalPrepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      issued.push(sql);
      if (/^\s*DELETE\s+FROM\s+workspaces\b/i.test(sql)) throw new Error('注入失败');
      return originalPrepare(sql);
    });
    expect(() => teardownWorkspaceRows(target.workspaceId)).toThrow('注入失败');
    vi.restoreAllMocks();
    expect(issued.some((sql) => /^\s*DELETE\s+FROM\s+memories_fts\b/i.test(sql))).toBe(true);
    expect(issued.at(-1)).toMatch(/DELETE FROM workspaces/);

    // 整体回滚：归属行、逐表行数、记忆索引的词命中、索引漂移全部与拆除前相同，事务没有悬着
    expect(db.inTransaction).toBe(false);
    expect(residueByTable(db, target.allIds)).toEqual(residueBefore);
    expect(tableCounts(db)).toEqual(countsBefore);
    expect(words.map((word) => matchWord(db, word))).toEqual(hitsBefore);
    expect(indexDrift(db)).toBe(0);

    // 注入撤掉之后同一份夹具照常拆得掉（失败不是夹具本身拆不动）
    teardownWorkspaceRows(target.workspaceId);
    expect(residueFor(db, target.allIds)).toBe(0);
  });

  it('deleteWorkspace：拆除事务失败 → 会话授权与工作空间授权一并回滚（与拆除前相同）', () => {
    const db = getDb();
    const ws = seedOwnedWorkspace(db, 'golf');
    const [s1] = ws.sessions;
    // 真实 write-grant（不 mock）：会话级、工作空间级各授权一个目录，都是 kv_store 里的行
    grantWriteDirs('session', s1, ['/tmp/golf-session']);
    grantWriteDirs('workspace', ws.workspaceId, ['/tmp/golf-workspace']);
    const grantedBefore = getGrantedDirs(s1, ws.workspaceId);
    expect(grantedBefore).toHaveLength(2);
    const kvRowsBefore = tableCounts(db).kv_store;
    const countWorkspace = () =>
      db.prepare('SELECT COUNT(*) AS n FROM workspaces WHERE id = ?').get(ws.workspaceId);

    // 两个注入点，各自从同一份拆除前状态出发（每轮注入后撤掉）：
    //  a. 第 10 步 DELETE FROM workspaces（与原子性用例同一处）——走到这里时，会话授权键已经在
    //     同一个事务里清过了：事务回滚，它必须回来
    //  b. 工作空间授权键的删除语句——12 步都已执行完、只差这最后一句：它在事务里，这一句抛错
    //     前面 12 步必须一起回滚（若被挪到事务之外，这里抛错时工作空间已经被删掉了）
    const injectFailure = (match: (sql: string, kvDeletesSoFar: number) => boolean): void => {
      const originalPrepare = db.prepare.bind(db);
      let kvDeletes = 0;
      vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
        if (/^\s*DELETE\s+FROM\s+kv_store\b/i.test(sql)) kvDeletes += 1;
        if (match(sql, kvDeletes)) throw new Error('注入失败');
        return originalPrepare(sql);
      });
    };
    const injections: Array<{ name: string; match: (sql: string, kvDeletesSoFar: number) => boolean }> = [
      { name: '第 10 步 DELETE FROM workspaces', match: (sql) => /^\s*DELETE\s+FROM\s+workspaces\b/i.test(sql) },
      // 事务里 kv_store 的 DELETE 依次是：每个会话一句授权键 + 工作空间一句授权键
      { name: '工作空间授权键的删除语句', match: (_sql, kvDeletes) => kvDeletes === ws.sessions.length + 1 },
    ];
    for (const { name, match } of injections) {
      injectFailure(match);
      expect(() => deleteWorkspace(ws.workspaceId), name).toThrow('注入失败');
      vi.restoreAllMocks();

      // 两把授权键与拆除前相同（会话目录、工作空间目录都在）；kv_store 行数不变
      expect(getGrantedDirs(s1, ws.workspaceId), name).toEqual(grantedBefore);
      expect(getGrantedDirs(s1, null), name).toHaveLength(1);
      expect(getGrantedDirs(null, ws.workspaceId), name).toHaveLength(1);
      expect(tableCounts(db).kv_store, name).toBe(kvRowsBefore);
      // 工作空间与它的归属行都还在，没有事务悬着
      expect(countWorkspace(), name).toEqual({ n: 1 });
      expect(residueFor(db, ws.allIds), name).toBeGreaterThan(0);
      expect(db.inTransaction, name).toBe(false);
    }

    // 注入撤掉之后同一份夹具照常删得掉，两把授权键随之消失（成功路径）
    deleteWorkspace(ws.workspaceId);
    expect(countWorkspace()).toEqual({ n: 0 });
    expect(getGrantedDirs(s1, null)).toEqual([]);
    expect(getGrantedDirs(null, ws.workspaceId)).toEqual([]);
  });

  it('purgeSessionRows：会话族清空，调用方随后删会话行不报错', () => {
    const db = getDb();
    const ws = seedOwnedWorkspace(db, 'delta');
    const [s1, s2] = ws.sessions;
    const s1Messages = ws.messagesBySession[s1] ?? [];

    purgeSessionRows([s1]);
    // 调用方随后删会话行：不报错，也不靠级联带走记忆（索引由 purgeSessionRows 先清）
    expect(() => db.prepare('DELETE FROM sessions WHERE id = ?').run(s1)).not.toThrow();

    // 该会话的记忆索引按词不再命中；会话族的四张表该会话行为 0
    expect(matchWord(db, ws.words.session1)).toEqual([]);
    expect(indexDrift(db)).toBe(0);
    expect(countWhere(db, 'messages', 'session_id', [s1])).toBe(0);
    expect(countWhere(db, 'message_events', 'message_id', s1Messages)).toBe(0);
    expect(countWhere(db, 'message_compact_events', 'message_id', s1Messages)).toBe(0);
    expect(countWhere(db, 'session_file_reads', 'session_id', [s1])).toBe(0);

    // 同空间的另一个会话与工作空间级记忆不受影响
    expect(matchWord(db, ws.words.session2)).toHaveLength(1);
    expect(matchWord(db, ws.words.workspace)).toHaveLength(2);
    expect(countWhere(db, 'messages', 'session_id', [s2])).toBe(1);
    expect(countWhere(db, 'session_file_reads', 'session_id', [s2])).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('purgeSessionRows：不开事务——放进调用方事务时随调用方回滚；空名单不动任何行', () => {
    const db = getDb();
    const ws = seedOwnedWorkspace(db, 'kilo');
    const [s1, s2] = ws.sessions;

    // 放进调用方的事务：调用方回滚它会话族跟着回来
    const tx = db.transaction(() => {
      purgeSessionRows([s1]);
      throw new Error('调用方回滚');
    });
    expect(() => tx()).toThrow('调用方回滚');
    expect(db.inTransaction).toBe(false);
    expect(matchWord(db, ws.words.session1)).toHaveLength(1);
    expect(countWhere(db, 'messages', 'session_id', [s1])).toBe(2);
    expect(indexDrift(db)).toBe(0);

    // 空名单：不动任何行
    const before = tableCounts(db);
    expect(() => purgeSessionRows([])).not.toThrow();
    expect(tableCounts(db)).toEqual(before);

    // 不在事务里调用：自己不开、也不留事务
    purgeSessionRows([s2]);
    expect(db.inTransaction).toBe(false);
    expect(matchWord(db, ws.words.session2)).toEqual([]);
    expect(countWhere(db, 'messages', 'session_id', [s2])).toBe(0);
    expect(countWhere(db, 'session_file_reads', 'session_id', [s2])).toBe(0);
  });

  it('teardownWorkspaceRows：不存在的工作空间 → 各表删 0 行、不抛错、不动别的行', () => {
    const db = getDb();
    const control = seedOwnedWorkspace(db, 'bravo');
    const before = tableCounts(db);
    const controlBefore = residueByTable(db, control.allIds);

    const tables = teardownWorkspaceRows('ws-no-such-workspace');

    // 返回的键 = 拆除语句直接删行的 15 张表（清单 13 张 + sessions + workspaces），值全为 0
    expect(tables).toEqual({
      memories: 0,
      message_compact_events: 0,
      messages: 0,
      session_file_reads: 0,
      task_dependencies: 0,
      journal_entries: 0,
      tool_calls: 0,
      task_scan_baseline: 0,
      task_scan_baseline_path: 0,
      sessions: 0,
      session_groups: 0,
      workspaces: 0,
      task_groups: 0,
      git_policies: 0,
      hub_group_bindings: 0,
    });
    expect(tableCounts(db)).toEqual(before);
    expect(residueByTable(db, control.allIds)).toEqual(controlBefore);
    expect(db.inTransaction).toBe(false);
  });
});
