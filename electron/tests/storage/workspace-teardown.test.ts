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
//   - 启动清扫（sweepOrphanRows，设计 §5.5）：每类历史孤儿各种一行 → 全部清零、合法行逐列不动；
//     记忆索引无条件**按应用层分词**重建（附录 C10：FTS5 'rebuild' 按原文重分词、中文检索落空；
//     被 rowid 复用掩盖的漂移也靠这次重建清掉——影子表对照与 integrity-check 都查不出）；影子表对照
//     两个方向只记日志；影子表不可读 / 索引重建失败只 warn、其余照常、不抛错；index.ts 启动接线
//     源码锁（清扫的 setImmediate 先于压缩快照回填注册；info 只在真删了行时记，索引的重建只记 debug）
//
// 夹具说明：记忆一律经生产 insertMemory 落库（主表与索引同步写，「按词 MATCH」的断言才有牙——
// 直接写主表不写索引，词不命中是假绿）；记忆的断言带中文词——索引里存的是 jieba 分词后的词，
// 按原文重分词的缺陷只有中文词看得见（附录 C10）；会话 / 分组 / 消息 / 事件 / 压缩快照 / 任务走
// 各自的仓库函数；没有轻量仓库函数的表（工作空间行、成员、团队、变更账……）按 schema 的
// NOT NULL / CHECK 列写最小行。对照空间用同一个夹具函数再种一份，「别的空间不受影响」
// 因此是逐表锁住的，而不是只看一条消息。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  DERIVED_INDEXES,
  OWNED_ROWS,
  listSessionMessageIds,
  listWorkspaceMessageIds,
  purgeSessionRows,
  sweepOrphanRows,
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
import {
  backfillAllCompactSnapshotsInBackground,
  writeCompactSnapshot,
} from '../../src/main/storage/messages/event-compaction';
import { getMemory, insertMemory } from '../../src/main/storage/memories/repo';
import { searchMemories } from '../../src/main/storage/memories/search';
import { tokenizeForIndex } from '../../src/main/storage/memories/tokenize';
import { installConcurrentWriter } from './concurrent-writer-fixture';
import { insertTask } from '../../src/main/storage/tasks/repo';
import { deleteWorkspace } from '../../src/main/workspace/crud';
import { getGrantedDirs, grantWriteDirs } from '../../src/main/sandbox/write-grant';
import { grantSessionOpen, isSessionOpenGranted, listSessionOpenGrants } from '../../src/main/sandbox/open-grant';
import { logger } from '../../src/main/logger';

/** 记忆索引的删除命令（记忆仓库私有助手发出的那条语句；带分词值） */
const FTS_DELETE_COMMAND =
  /INSERT\s+INTO\s+memories_fts\s*\(\s*memories_fts\s*,\s*rowid\s*,\s*content\s*,\s*tags\s*\)\s*VALUES\s*\(\s*'delete'/i;

/** 中文记忆夹具：内容与按词断言用的词（索引里存 jieba 分词后的词，`蓝绿` 是其中一个） */
const CJK_MEMORY = { content: '甲会话纪要：部署采用蓝绿发布流程', word: '蓝绿' } as const;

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
  /** 可选的中文会话记忆（挂在会话甲名下、最后插入——行号是该空间五条记忆里最大的）：`null` = 没种 */
  cjkMemory: { id: string; rowid: number; word: string } | null;
  /** 该空间的全部 id（扫描器的 needles）：工作空间 / 会话 / 任务 / 消息，加上分组、团队、成员、run 的 id */
  allIds: string[];
}

/**
 * 种一个「满载」的工作空间：OWNED_ROWS 的 13 张表各至少一行 + 级联链代表行，全部归属它。
 * `prefix` 是各行 id 的前缀，也是记忆词的词根（`${prefix}ws` / `${prefix}ses1` / `${prefix}ses2`）——
 * 取纯字母，分词后是单个 token。`opts.cjkSessionMemory` 另种一条中文会话记忆（挂在会话甲名下，
 * 最后插入——行号是该空间五条记忆里最大的；索引里存的是 jieba 分词后的词，按原文重分词的缺陷
 * 只有中文词看得见，附录 C10）。
 */
function seedOwnedWorkspace(
  db: Db,
  prefix: string,
  opts: { cjkSessionMemory?: boolean } = {},
): SeededWorkspace {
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
  const cjkMemory =
    opts.cjkSessionMemory === true
      ? insertMemory({
          scope: 'session',
          workspaceId,
          sessionId: s1.id,
          kind: 'summary',
          content: CJK_MEMORY.content,
          source: 'auto',
        })
      : null;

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
    cjkMemory:
      cjkMemory === null
        ? null
        : {
            id: cjkMemory.id,
            rowid: cjkMemory.rowid,
            word: CJK_MEMORY.word,
          },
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
    // 对照空间的会话留一条打开外部应用授权（先于 baseline 种，拆完必须还在）
    grantSessionOpen(control.sessions[0]);
    const globalMemory = insertMemory({ scope: 'global', kind: 'rule', content: '全局规则 zzzglobal', source: 'user' });
    const baseline = tableCounts(db);
    // 被删的空间多带一条中文会话记忆（行号是该空间五条记忆里最大的，拆完再插五条会被复用）
    const target = seedOwnedWorkspace(db, 'alpha', { cjkSessionMemory: true });
    // 被删空间的两个会话各授一条打开外部应用授权（拆除后必须全部消失）
    for (const sid of target.sessions) grantSessionOpen(sid);
    expect(listSessionOpenGrants().map((g) => g.sessionId).sort()).toEqual(
      [...target.sessions, control.sessions[0]].sort(),
    );
    // 夹具自检：中文词是 jieba 切出的单个 token、索引里按词命中
    expect(tokenizeForIndex(CJK_MEMORY.content).split(' ')).toContain(CJK_MEMORY.word);
    expect(target.cjkMemory).not.toBeNull();
    expect(matchWord(db, target.cjkMemory!.word)).toEqual([{ rowid: target.cjkMemory!.rowid }]);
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
      memories: 5,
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

    // 记忆按词断言：被删空间的词不再命中（工作空间级两条 + 两个会话各一条 + 中文那条——
    // 普通 DELETE 按原文重分词拿不掉 jieba 词项，中文词在这里才看得出来）
    expect(matchWord(db, target.words.workspace)).toEqual([]);
    expect(matchWord(db, target.words.session1)).toEqual([]);
    expect(matchWord(db, target.words.session2)).toEqual([]);
    expect(matchWord(db, target.cjkMemory!.word)).toEqual([]);
    // 对照空间的词与全局词仍命中
    expect(matchWord(db, control.words.workspace)).toHaveLength(2);
    expect(matchWord(db, control.words.session1)).toHaveLength(1);
    expect(matchWord(db, control.words.session2)).toHaveLength(1);
    expect(matchWord(db, 'zzzglobal')).toEqual([{ rowid: globalMemory.rowid }]);
    expect(indexDrift(db)).toBe(0);

    // 打开外部应用授权键：该空间各会话的全部消失，对照空间的保留
    for (const sid of target.sessions) {
      expect(isSessionOpenGranted(sid), sid).toBe(false);
    }
    expect(isSessionOpenGranted(control.sessions[0])).toBe(true);
    expect(listSessionOpenGrants().map((g) => g.sessionId)).toEqual([control.sessions[0]]);

    // 别的空间不受影响：全库逐表行数回到只种对照空间时的样子（多删一行、少删一行都红）
    expect(tableCounts(db)).toEqual(baseline);
    // 对照空间逐表的键控行数：只有跨空间的那条依赖边随被删任务走了
    expect(residueByTable(db, control.allIds)).toEqual({
      ...controlBefore,
      task_dependencies: (controlBefore.task_dependencies ?? 0) - 1,
    });
    expect(db.inTransaction).toBe(false);

    // 行号复用：库里只剩对照空间的四条 + 全局一条，依次再插五条——第五条拿回中文记忆的行号。
    // 旧词不许命中复用该行号的新记忆（词项残留时正好命中它）
    const fresh = Array.from({ length: 5 }, (_, i) =>
      insertMemory({ scope: 'global', kind: 'knowledge', content: `全局知识${i}：今天天气不错适合散步`, source: 'user' }),
    );
    expect(fresh.map((m) => m.rowid)).toEqual([6, 7, 8, 9, 10]);
    expect(fresh[4]!.rowid).toBe(target.cjkMemory!.rowid);
    expect(matchWord(db, target.cjkMemory!.word)).toEqual([]);
    expect(matchWord(db, '散步')).toHaveLength(5);
    expect(searchMemories(target.cjkMemory!.word, { workspaceId: control.workspaceId, sessionId: null })).toEqual([]);
    expect(indexDrift(db)).toBe(0);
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
    // 事务靠后的语句（第 10 步）已经发出；记忆索引的删除在此之前已经执行——是 FTS5 'delete' 命令
    // （带分词值；裸 DELETE 按原文重分词拿不掉中文词项，见 fts-write-discipline 锁），不再有裸 DELETE
    expect(issued.some((sql) => FTS_DELETE_COMMAND.test(sql))).toBe(true);
    expect(issued.some((sql) => /^\s*DELETE\s+FROM\s+memories_fts\b/i.test(sql))).toBe(false);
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
    // 会话的打开外部应用授权键也在同一个事务里清、随事务一起回滚
    grantSessionOpen(s1);
    expect(isSessionOpenGranted(s1)).toBe(true);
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
      // 事务里 kv_store 的 DELETE 依次是：每个会话两句授权键（写授权 + 打开外部应用授权）
      // + 工作空间一句写授权键
      { name: '工作空间授权键的删除语句', match: (_sql, kvDeletes) => kvDeletes === ws.sessions.length * 2 + 1 },
    ];
    for (const { name, match } of injections) {
      injectFailure(match);
      expect(() => deleteWorkspace(ws.workspaceId), name).toThrow('注入失败');
      vi.restoreAllMocks();

      // 两把授权键与拆除前相同（会话目录、工作空间目录都在）；kv_store 行数不变
      expect(getGrantedDirs(s1, ws.workspaceId), name).toEqual(grantedBefore);
      expect(getGrantedDirs(s1, null), name).toHaveLength(1);
      expect(getGrantedDirs(null, ws.workspaceId), name).toHaveLength(1);
      expect(isSessionOpenGranted(s1), name).toBe(true);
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
    expect(isSessionOpenGranted(s1)).toBe(false);
  });

  it('purgeSessionRows：会话族清空，调用方随后删会话行不报错；中文记忆的旧词不再命中、行号复用也不命中', () => {
    const db = getDb();
    const ws = seedOwnedWorkspace(db, 'delta', { cjkSessionMemory: true });
    const [s1, s2] = ws.sessions;
    const s1Messages = ws.messagesBySession[s1] ?? [];
    const cjk = ws.cjkMemory!;
    // 夹具自检：中文记忆挂在会话甲名下、行号是该空间记忆里最大的；清之前按词命中
    expect(tokenizeForIndex(CJK_MEMORY.content).split(' ')).toContain(cjk.word);
    expect(getMemory(cjk.id)?.sessionId).toBe(s1);
    expect(cjk.rowid).toBe(5);
    expect(matchWord(db, cjk.word)).toEqual([{ rowid: cjk.rowid }]);

    purgeSessionRows([s1]);
    // 调用方随后删会话行：不报错，也不靠级联带走记忆（索引由 purgeSessionRows 先清）
    expect(() => db.prepare('DELETE FROM sessions WHERE id = ?').run(s1)).not.toThrow();

    // 该会话的记忆索引按词不再命中（ASCII 词与中文词都看）；会话族的四张表该会话行为 0
    expect(matchWord(db, ws.words.session1)).toEqual([]);
    expect(matchWord(db, cjk.word)).toEqual([]);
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

    // 行号复用：库里剩三条记忆（1、2、4），下一条拿回 5 = 中文记忆的行号——旧词不许命中它
    const fresh = insertMemory({ scope: 'global', kind: 'knowledge', content: '全局知识：今天天气不错适合散步', source: 'user' });
    expect(fresh.rowid).toBe(cjk.rowid);
    expect(matchWord(db, cjk.word)).toEqual([]);
    expect(matchWord(db, '散步')).toEqual([{ rowid: fresh.rowid }]);
    expect(searchMemories(cjk.word, { workspaceId: ws.workspaceId, sessionId: s2 })).toEqual([]);
    expect(searchMemories('散步', { workspaceId: ws.workspaceId, sessionId: s2 }).map((e) => e.id)).toEqual([fresh.id]);
    expect(indexDrift(db)).toBe(0);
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

// ─── 历史孤儿清扫（sweepOrphanRows，设计 §5.5）────────────────────────────────
//
// 夹具自己造、不借上面的满载夹具（那份是「归属都在」的形态）。孤儿行直接 SQL 造「归属已不存在」；
// 断言不抄谓词——「全部清零」由残留扫描器 `residueByTable` 判（全库任何归属键列上命中已不存在的 id
// 的行为 0，不依赖「这张表该按哪列删」的先验），「合法行一行不动」由清单各表的整行快照逐列比。

// ─── 事务模式：写锁在事务一开始就拿（定点回归验收 D1 的同类窗口，2026-12-20）────────────
//
// teardownWorkspaceRows 的事务此前是 deferred：第一条语句是读（会话 id），随后逐行分词，第一条写语句才发出；
// 别的空间的 runtime 子进程恰在此刻提交，「删除工作空间」就报 database is locked（SQLITE_BUSY_SNAPSHOT——
// 读快照过期，忙等处理器不介入；而且这发生在已经停完成员之后）。修复：BEGIN IMMEDIATE。
// 夹具说明：窗口最大的形态是「没有会话、只有工作空间级记忆」——有会话时第 0 步 clearSessionGrants 的 DELETE
// 本身就是写语句（无条件执行，会话有没有沙箱授权都一样），会先把写锁拿住，后面的分词期间别的进程写不进来。
describe('teardownWorkspaceRows 的事务一开始就拿写锁（定点回归验收 D1 的同类窗口）', () => {
  it('没有会话、只有工作空间级记忆的空间：别的连接在分词时提交——不报 database is locked、照常拆完，那笔写入没有被吞', () => {
    const db = getDb();
    const victim = 'ws-lock-probe';
    const keeper = 'ws-lock-keep';
    for (const ws of [victim, keeper]) {
      db.prepare(
        `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
         VALUES (?, ?, '', '/tmp/none', 0, '@owner', '📁')`,
      ).run(ws, ws);
    }
    const memory = insertMemory({ scope: 'workspace', workspaceId: victim, kind: 'knowledge', content: CJK_MEMORY.content, source: 'user' });
    const keep = insertMemory({ scope: 'workspace', workspaceId: keeper, kind: 'knowledge', content: CJK_MEMORY.content, source: 'user' });
    expect(matchWord(db, CJK_MEMORY.word)).toEqual([{ rowid: memory.rowid }, { rowid: keep.rowid }]);
    const writer = installConcurrentWriter();

    let error: unknown;
    let counts: Readonly<Record<string, number>> | undefined;
    try {
      counts = teardownWorkspaceRows(victim);
    } catch (err) {
      error = err;
    }
    writer.retry();
    const outcomes = [...writer.outcomes];
    const probe = writer.probeCount();
    writer.close();

    // 修复前这里是 SqliteError: database is locked
    expect(error).toBeUndefined();
    // 实际发生的：写锁在 BEGIN IMMEDIATE 时就被拆除事务拿住 → 第二个连接的写入被挡到事务结束，之后重试成功
    expect(outcomes).toEqual(['blocked']);
    expect(counts?.memories).toBe(1);
    expect(db.prepare('SELECT id FROM workspaces WHERE id = ?').get(victim)).toBeUndefined();
    expect(getMemory(memory.id)).toBeNull();
    expect(matchWord(db, CJK_MEMORY.word)).toEqual([{ rowid: keep.rowid }]);
    expect(getMemory(keep.id)?.id).toBe(keep.id);
    expect(indexDrift(db)).toBe(0);
    expect(db.inTransaction).toBe(false);
    expect(probe).toBe(1);
  });
});

/** 表的归属键列（与残留扫描器同一口径） */
function ownershipKeyColumnsOf(db: Db, table: string): string[] {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return columns.map(({ name }) => name).filter((name) => (OWNERSHIP_KEY_COLUMNS as readonly string[]).includes(name));
}

/** 清单各表的整行快照（按 rowid；`ids` 给定时只取任何归属键列都不命中它们的行 = 合法行） */
function snapshotOwnedTables(db: Db, excludeIds: readonly string[] = []): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  if (excludeIds.length === 0) {
    for (const { table } of OWNED_ROWS) out[table] = db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
    return out;
  }
  const placeholders = excludeIds.map(() => '?').join(',');
  for (const { table } of OWNED_ROWS) {
    const keyColumns = ownershipKeyColumnsOf(db, table);
    // 逐列取反（NULL 安全）：`NOT (a IN … OR b IN …)` 在 b 为 NULL 时整行得 NULL，可空键的合法行会被漏掉
    const where = keyColumns
      .map((column) => `("${column}" IS NULL OR "${column}" NOT IN (${placeholders}))`)
      .join(' AND ');
    out[table] = db.prepare(`SELECT * FROM "${table}" WHERE ${where} ORDER BY rowid`).all(...keyColumns.flatMap(() => excludeIds));
  }
  return out;
}

interface OrphanFixture {
  /** 已不存在的归属 id（扫描器的 needles）：工作空间 / 会话 / 两个任务 + 会话或空间已不存在的三条消息
   *  + 从未存在过的消息 id（压缩事件「消息不存在」的独立样本） */
  goneIds: string[];
  /** 记忆按词断言：幽灵空间一条、活空间一条、全局一条 */
  words: { ghost: string; alive: string; global: string };
}

/**
 * 造「历史孤儿」：清单 13 张表每张至少一行归属已不存在，另造合法行每张至少一行（含归属标注悬空的账）。
 * `session_groups` / `memories` 对 workspaces 是 NO ACTION 外键，外键开着时悬空行根本写不进去——
 * 历史库里有这种行只可能是外键没开时写的：夹具关掉外键造、马上恢复。
 */
function seedOrphans(db: Db): OrphanFixture {
  const ws = 'ws-alive';
  const ghostWs = 'ws-ghost';
  const ghostSession = 's-ghost';
  const ghostTaskA = 't-ghost-a';
  const ghostTaskB = 't-ghost-b';
  // 归属标注悬空的 id：不进扫描器的 needles——账归工作空间，任务 / 会话没了账还在
  const vanishedTask = 't-vanished';
  const vanishedSession = 's-vanished';
  const words = { ghost: 'zzzghostws', alive: 'zzzalivews', global: 'zzzaliveglobal' };

  // ── 合法侧：活空间 + 活会话 + 两个活任务 ──
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, ?, '', '/tmp/none', 0, '@owner', '📁')`,
  ).run(ws, '活空间');
  const session = insertSession({ workspaceId: ws, title: '活会话' });
  insertSessionGroup(ws, '活分组');
  const t1 = insertTask({ workspaceId: ws, title: '活任务一', creatorUserId: '@owner' });
  const t2 = insertTask({ workspaceId: ws, title: '活任务二', creatorUserId: '@owner' });
  // 存量形态：workspace_id 为 NULL（可空的归属列只在非空时判——NULL 不是孤儿）
  const alive1 = insertMessage({ sessionId: session.id, sender: 'user', eventType: 'message', body: '活一' });
  const alive2 = insertMessage({
    sessionId: session.id,
    sender: 'assistant',
    eventType: 'message',
    body: '活二',
    workspaceId: ws,
    taskId: t1.id,
  });
  insertEventBatch([
    { messageId: alive1.id, seq: 0, eventType: 'text_delta', payload: { delta: 'a' } },
    { messageId: alive1.id, seq: 1, eventType: 'final', payload: {} },
    { messageId: alive2.id, seq: 0, eventType: 'final', payload: {} },
  ]);
  writeCompactSnapshot(alive1.id);
  writeCompactSnapshot(alive2.id);
  db.prepare('INSERT INTO session_file_reads (session_id, path, content_hash, read_at) VALUES (?, ?, ?, 1)').run(
    session.id,
    'alive-read',
    'h',
  );
  db.prepare('INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, 1)').run(t1.id, t2.id);
  // 归属标注悬空的账（任务已删、会话已散）：工作空间还在，账就还在——清扫不动它们
  db.prepare(
    `INSERT INTO journal_entries (id, workspace_id, task_id, session_id, stream_session_id, tool_name, path, op, created_at)
     VALUES ('je-alive', ?, ?, ?, 'stream-alive', 'edit_file', 'alive-path', 'modify', 1)`,
  ).run(ws, vanishedTask, vanishedSession);
  db.prepare(
    'INSERT INTO tool_calls (id, workspace_id, agent_bot_user_id, task_id, tool_name) VALUES (?, ?, ?, ?, ?)',
  ).run('tc-alive', ws, 'agent-alive', vanishedTask, 'read_file');
  db.prepare('INSERT INTO task_scan_baseline (workspace_id, task_id, captured_at, degraded) VALUES (?, ?, 1, 0)').run(ws, t1.id);
  db.prepare('INSERT INTO task_scan_baseline_path (workspace_id, task_id, path, content_hash) VALUES (?, ?, ?, ?)').run(
    ws,
    t1.id,
    'alive-baseline-path',
    'h',
  );
  db.prepare('INSERT INTO task_groups (id, workspace_id, name, position, created_at, updated_at) VALUES (?, ?, ?, 1024, 1, 1)').run(
    'tg-alive',
    ws,
    '活任务分组',
  );
  db.prepare('INSERT INTO git_policies (workspace_id, config_json) VALUES (?, ?)').run(ws, '{}');
  db.prepare('INSERT INTO hub_group_bindings (group_id, workspace_id, updated_at) VALUES (?, ?, 1)').run('hub-alive', ws);
  insertMemory({ scope: 'workspace', workspaceId: ws, kind: 'rule', content: `活空间规则 ${words.alive}`, source: 'user' });
  insertMemory({ scope: 'global', kind: 'rule', content: `全局规则 ${words.global}`, source: 'user' });

  // ── 孤儿侧 ──
  // 会话不存在的消息三种形态：存量（workspace_id 为 NULL）、空间还在会话没了、会话还在但行上标的空间没了
  //（多个所属键取「或」——任一把悬空即孤儿）
  const orphan1 = insertMessage({ sessionId: ghostSession, sender: 'user', eventType: 'message', body: '孤一' });
  const orphan2 = insertMessage({
    sessionId: ghostSession,
    sender: 'assistant',
    eventType: 'message',
    body: '孤二',
    workspaceId: ws,
  });
  const orphan3 = insertMessage({ sessionId: session.id, sender: 'user', eventType: 'message', body: '孤三', workspaceId: ghostWs });
  insertEventBatch([
    { messageId: orphan1.id, seq: 0, eventType: 'text_delta', payload: { delta: 'x' } },
    { messageId: orphan1.id, seq: 1, eventType: 'final', payload: {} },
    { messageId: orphan2.id, seq: 0, eventType: 'final', payload: {} },
    { messageId: orphan3.id, seq: 0, eventType: 'final', payload: {} },
  ]);
  // 孤儿消息的压缩事件（要靠清扫顺序「先消息后压缩事件」才一遍清得掉）+ 消息从未存在的压缩事件
  writeCompactSnapshot(orphan1.id);
  writeCompactSnapshot(orphan2.id);
  const neverMessage = 'm-never';
  writeCompactSnapshot(neverMessage);
  db.prepare('INSERT INTO session_file_reads (session_id, path, content_hash, read_at) VALUES (?, ?, ?, 1)').run(
    ghostSession,
    'ghost-read',
    'h',
  );
  // 依赖边任一端任务不存在：两种各一条
  db.prepare('INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, 1)').run(ghostTaskA, t1.id);
  db.prepare('INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, 1)').run(t1.id, ghostTaskB);
  db.prepare(
    `INSERT INTO journal_entries (id, workspace_id, stream_session_id, tool_name, path, op, created_at)
     VALUES ('je-ghost', ?, 'stream-ghost', 'edit_file', 'ghost-path', 'modify', 1)`,
  ).run(ghostWs);
  db.prepare('INSERT INTO tool_calls (id, workspace_id, agent_bot_user_id, tool_name) VALUES (?, ?, ?, ?)').run(
    'tc-ghost',
    ghostWs,
    'agent-ghost',
    'read_file',
  );
  // 扫描基线两种：空间不存在、任务不存在（空间仍在）
  db.prepare('INSERT INTO task_scan_baseline (workspace_id, task_id, captured_at, degraded) VALUES (?, ?, 1, 0)').run(ghostWs, t1.id);
  db.prepare('INSERT INTO task_scan_baseline (workspace_id, task_id, captured_at, degraded) VALUES (?, ?, 1, 0)').run(ws, ghostTaskA);
  db.prepare('INSERT INTO task_scan_baseline_path (workspace_id, task_id, path, content_hash) VALUES (?, ?, ?, ?)').run(
    ghostWs,
    t1.id,
    'ghost-baseline-path-1',
    'h',
  );
  db.prepare('INSERT INTO task_scan_baseline_path (workspace_id, task_id, path, content_hash) VALUES (?, ?, ?, ?)').run(
    ws,
    ghostTaskA,
    'ghost-baseline-path-2',
    'h',
  );
  db.prepare('INSERT INTO task_groups (id, workspace_id, name, position, created_at, updated_at) VALUES (?, ?, ?, 1024, 1, 1)').run(
    'tg-ghost',
    ghostWs,
    '幽灵任务分组',
  );
  db.prepare('INSERT INTO git_policies (workspace_id, config_json) VALUES (?, ?)').run(ghostWs, '{}');
  db.prepare('INSERT INTO hub_group_bindings (group_id, workspace_id, updated_at) VALUES (?, ?, 1)').run('hub-ghost', ghostWs);
  // 外键关着才写得进去的两张表：分组与记忆指向不存在的工作空间
  db.pragma('foreign_keys = OFF');
  try {
    db.prepare(
      'INSERT INTO session_groups (id, workspace_id, name, position, color, created_at) VALUES (?, ?, ?, 1024, ?, 1)',
    ).run('sg-ghost', ghostWs, '幽灵会话分组', '#888888');
    insertMemory({
      scope: 'workspace',
      workspaceId: ghostWs,
      kind: 'knowledge',
      content: `幽灵空间知识 ${words.ghost}`,
      source: 'agent',
    });
  } finally {
    db.pragma('foreign_keys = ON');
  }

  return {
    goneIds: [ghostWs, ghostSession, ghostTaskA, ghostTaskB, orphan1.id, orphan2.id, orphan3.id, neverMessage],
    words,
  };
}

describe('sweepOrphanRows（历史孤儿清扫）', () => {
  it('sweepOrphanRows：每类孤儿各种一行 → 全部清零；再跑一遍全为 0；合法行一行不动', () => {
    const db = getDb();
    const fx = seedOrphans(db);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);

    // 夹具自检：清单每张表至少一行命中已不存在的 id、至少一行合法（合法侧含归属标注悬空的账）；
    // 清单加了表而夹具没跟上，这里先红。两张带 NO ACTION 外键的表的悬空行，外键检查清扫前看得见
    const orphansBefore = residueByTable(db, fx.goneIds);
    for (const { table } of OWNED_ROWS) {
      expect(orphansBefore[table] ?? 0, `${table} 夹具缺孤儿行`).toBeGreaterThan(0);
    }
    expect(countWhere(db, 'message_events', 'message_id', fx.goneIds)).toBe(4);
    expect(countWhere(db, 'message_compact_events', 'message_id', fx.goneIds)).toBe(3);
    expect(matchWord(db, fx.words.ghost)).toHaveLength(1);
    expect(db.pragma('foreign_key_check')).toHaveLength(2);
    const legalBefore = snapshotOwnedTables(db, fx.goneIds);
    for (const { table } of OWNED_ROWS) {
      expect(legalBefore[table]?.length ?? 0, `${table} 夹具缺合法行`).toBeGreaterThan(0);
    }
    // 归属标注悬空的账在合法侧（任务 / 会话已不在、工作空间还在）
    expect((legalBefore.journal_entries ?? []).map((row) => (row as { id: string }).id)).toEqual(['je-alive']);
    expect((legalBefore.tool_calls ?? []).map((row) => (row as { id: string }).id)).toEqual(['tc-alive']);

    const report = sweepOrphanRows();

    // 返回值：13 张表各一句删除、逐表真实行数；级联带走的事件不计（与拆除口径相同）
    expect(report).toEqual({
      deleted: 20,
      ftsRebuilt: true,
      byTable: {
        memories: 1,
        session_groups: 1,
        messages: 3,
        message_compact_events: 3,
        session_file_reads: 1,
        journal_entries: 1,
        tool_calls: 1,
        task_scan_baseline: 2,
        task_scan_baseline_path: 2,
        task_dependencies: 2,
        task_groups: 1,
        git_policies: 1,
        hub_group_bindings: 1,
      },
    });

    // 全部清零：全库任何归属键列上都不再命中这些 id（孤儿消息的事件随级联一并没了）；外键检查为空
    expect(residueByTable(db, fx.goneIds)).toEqual({});
    expect(db.pragma('foreign_key_check')).toEqual([]);
    // 合法行一行不动：清单各表现在的全部行 = 清扫前的合法行快照（逐列）；记忆按词仍命中
    expect(snapshotOwnedTables(db)).toEqual(legalBefore);
    expect(matchWord(db, fx.words.ghost)).toEqual([]);
    expect(matchWord(db, fx.words.alive)).toHaveLength(1);
    expect(matchWord(db, fx.words.global)).toHaveLength(1);
    expect(indexDrift(db)).toBe(0);
    expect(db.inTransaction).toBe(false);

    // 再跑一遍：全为 0（幂等），索引照常重建，合法行照旧
    const again = sweepOrphanRows();
    expect(again.deleted).toBe(0);
    expect(again.ftsRebuilt).toBe(true);
    expect(Object.keys(again.byTable).sort()).toEqual(Object.keys(report.byTable).sort());
    expect(Object.values(again.byTable).every((n) => n === 0)).toBe(true);
    expect(snapshotOwnedTables(db)).toEqual(legalBefore);
  });

  it('sweepOrphanRows：记忆索引无条件重建——被 rowid 复用掩盖的漂移也清掉，活着的记忆仍命中', () => {
    const db = getDb();
    // 库里先只有一条记忆：只删主表行（历史库里级联先带走主表行就是这个形态），留下缺主表行的孤儿索引项
    const ghost = insertMemory({ scope: 'global', kind: 'rule', content: '旧规则 zzzghostold', source: 'user' });
    db.prepare('DELETE FROM memories WHERE id = ?').run(ghost.id);
    expect(matchWord(db, 'zzzghostold')).toEqual([{ rowid: ghost.rowid }]);
    expect(indexDrift(db)).toBe(1);
    // 再插一条：SQLite 取 max(rowid)+1，新行复用被删掉的 rowid → 影子表对照归零，而旧词仍被命中
    const live = insertMemory({ scope: 'global', kind: 'rule', content: '新规则 zzzlivenew', source: 'user' });
    expect(live.rowid).toBe(ghost.rowid);
    expect(indexDrift(db)).toBe(0);
    expect(matchWord(db, 'zzzghostold')).toEqual([{ rowid: ghost.rowid }]);
    expect(matchWord(db, 'zzzlivenew')).toEqual([{ rowid: live.rowid }]);

    const report = sweepOrphanRows();

    expect(report.deleted).toBe(0);
    expect(report.ftsRebuilt).toBe(true);
    // 旧词不再命中（「有漂移才重建」在这里会漏掉），新词仍命中，rowid 保持
    expect(matchWord(db, 'zzzghostold')).toEqual([]);
    expect(matchWord(db, 'zzzlivenew')).toEqual([{ rowid: live.rowid }]);
    expect(getMemory(live.id)?.rowid).toBe(ghost.rowid);
    expect(db.prepare('SELECT COUNT(*) AS n FROM memories').get()).toEqual({ n: 1 });
    expect(indexDrift(db)).toBe(0);
    expect(db.inTransaction).toBe(false);
  });

  // C1（整分支评审 2026-12-20，Critical）：清扫曾用 FTS5 'rebuild' 重建索引——它按原文用 unicode61
  // 重新分词，中文整句成一个词，之后按词检索全部落空；英文不受影响，所以上面用 ASCII 词的锁全绿。
  it('sweepOrphanRows：中文记忆检索在清扫后仍按词命中（索引按应用层分词重建，不是 FTS5 rebuild）', () => {
    const db = getDb();
    const ws = 'ws-alive';
    db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, '活空间', '/tmp/none', '@owner')`).run(ws);
    const cjk = insertMemory({
      scope: 'workspace', workspaceId: ws, kind: 'rule', content: '部署采用蓝绿发布流程', tags: ['发布策略'], source: 'user',
    });
    const cjkGlobal = insertMemory({ scope: 'global', kind: 'knowledge', content: '会话摘要：灰度回滚方案已定', source: 'agent' });
    expect(matchWord(db, '蓝绿')).toEqual([{ rowid: cjk.rowid }]);
    expect(matchWord(db, '灰度')).toEqual([{ rowid: cjkGlobal.rowid }]);

    const report = sweepOrphanRows();

    expect(report.ftsRebuilt).toBe(true);
    expect(report.deleted).toBe(0);
    // 内容词、标签词都按词命中——FTS5 'rebuild' 之后这三个词全部落空
    expect(matchWord(db, '蓝绿')).toEqual([{ rowid: cjk.rowid }]);
    expect(matchWord(db, '发布策略')).toEqual([{ rowid: cjk.rowid }]);
    expect(matchWord(db, '灰度')).toEqual([{ rowid: cjkGlobal.rowid }]);
    expect(matchWord(db, '回滚')).toEqual([{ rowid: cjkGlobal.rowid }]);
    expect(searchMemories('蓝绿', { workspaceId: ws, sessionId: null }).map((e) => e.id)).toEqual([cjk.id]);
    expect(searchMemories('灰度', { workspaceId: ws, sessionId: null }).map((e) => e.id)).toEqual([cjkGlobal.id]);
    expect(getMemory(cjk.id)?.rowid).toBe(cjk.rowid);
    expect(indexDrift(db)).toBe(0);
    // 每次启动都重建：再跑一遍照旧
    expect(sweepOrphanRows().ftsRebuilt).toBe(true);
    expect(matchWord(db, '蓝绿')).toEqual([{ rowid: cjk.rowid }]);
  });

  it('sweepOrphanRows：漂移修复——只删主表行留下的中文索引项在清扫后不再命中，行号被新记忆复用也不命中', () => {
    const db = getDb();
    const ghost = insertMemory({ scope: 'global', kind: 'rule', content: '部署采用蓝绿发布流程', source: 'user' });
    db.prepare('DELETE FROM memories WHERE id = ?').run(ghost.id);
    expect(matchWord(db, '蓝绿')).toEqual([{ rowid: ghost.rowid }]);
    expect(indexDrift(db)).toBe(1);
    // 新插入复用被删的 rowid：影子表对照归零，而旧词仍被命中（任何检测都查不出）——且命中新记忆
    const live = insertMemory({ scope: 'global', kind: 'rule', content: '今天天气不错适合散步', source: 'user' });
    expect(live.rowid).toBe(ghost.rowid);
    expect(indexDrift(db)).toBe(0);
    expect(matchWord(db, '蓝绿')).toEqual([{ rowid: ghost.rowid }]);
    expect(searchMemories('蓝绿', { workspaceId: 'ws-none', sessionId: null }).map((e) => e.id)).toEqual([live.id]);

    const report = sweepOrphanRows();

    expect(report.deleted).toBe(0);
    expect(report.ftsRebuilt).toBe(true);
    // 旧词不再命中；活着的记忆仍按词命中（行号不变）
    expect(matchWord(db, '蓝绿')).toEqual([]);
    expect(searchMemories('蓝绿', { workspaceId: 'ws-none', sessionId: null })).toEqual([]);
    expect(matchWord(db, '散步')).toEqual([{ rowid: live.rowid }]);
    expect(searchMemories('散步', { workspaceId: 'ws-none', sessionId: null }).map((e) => e.id)).toEqual([live.id]);
    expect(getMemory(live.id)?.rowid).toBe(ghost.rowid);
    expect(indexDrift(db)).toBe(0);
  });

  // 整分支评审观察 ①：启动时压缩快照后台回填先于孤儿清扫跑，给孤儿消息白写一份快照再清掉
  // （验收实录：清扫报表里 message_compact_events 是 3、夹具种的是 2）。main/index.ts 把清扫的
  // setImmediate 挂在回填之前（源码锁在最后一个用例）；回填自己的第一片也不能在调用点同步执行
  // （async 函数体在第一个 await 之前是同步的），否则它仍抢在清扫之前。这里锁后者 + 两者的配合。
  it('清扫先于压缩快照回填：孤儿消息在回填读库之前已被清掉，回填不给它白写快照', async () => {
    const db = getDb();
    const ws = 'ws-alive';
    db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, '活空间', '/tmp/none', '@owner')`).run(ws);
    const session = insertSession({ workspaceId: ws, title: '活会话' });
    const alive = insertMessage({ sessionId: session.id, sender: 'user', eventType: 'message', body: '活' });
    insertEventBatch([{ messageId: alive.id, seq: 0, eventType: 'text_delta', payload: { delta: 'a' } }]);
    // 会话已不存在的孤儿消息（无快照）——回填若先跑，会给它写一份快照、随即被清扫删掉
    const orphan = insertMessage({ sessionId: 's-gone', sender: 'user', eventType: 'message', body: '孤', workspaceId: ws });
    insertEventBatch([{ messageId: orphan.id, seq: 0, eventType: 'text_delta', payload: { delta: 'x' } }]);
    const compactCount = (id: string): number => countWhere(db, 'message_compact_events', 'message_id', [id]);
    expect([compactCount(alive.id), compactCount(orphan.id)]).toEqual([0, 0]);

    // 照 main/index.ts 的注册顺序：先挂清扫（setImmediate），再启动回填
    let report: ReturnType<typeof sweepOrphanRows> | undefined;
    setImmediate(() => {
      report = sweepOrphanRows();
    });
    backfillAllCompactSnapshotsInBackground();
    // 回填的第一片不在调用点同步执行（读库与写入都在让出一次 immediate 之后）
    const snapshotsRightAfterCall = [compactCount(alive.id), compactCount(orphan.id)];
    // 先让两段 immediate 都跑完再断言——用例在这里红了，也不许把清扫留在 afterEach 关库之后开火
    for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));

    expect(snapshotsRightAfterCall).toEqual([0, 0]);

    // 清扫先跑：孤儿消息在回填读库时已经不在，清扫报表里压缩事件是 0（回填先跑会是 1）
    expect(report?.byTable.message_compact_events).toBe(0);
    expect(countWhere(db, 'messages', 'id', [orphan.id])).toBe(0);
    expect(compactCount(orphan.id)).toBe(0);
    // 回填照常工作：活消息拿到快照
    expect(compactCount(alive.id)).toBe(1);
  });

  it('sweepOrphanRows：影子表对照只用于日志——两个方向的差值各记一次，重建后两个方向都对上', () => {
    const db = getDb();
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    // 索引有、主表没有：只删主表行，留下两条孤儿索引项（两个方向的差值故意不相等——方向写反了这里看得见）。
    // 先造「主表有、索引没有」的那条再删——删了再插，新行会复用被删的 rowid，对照就又被掩盖了
    const ghost1 = insertMemory({ scope: 'global', kind: 'knowledge', content: '只剩索引一 zzzidxone', source: 'agent' });
    const ghost2 = insertMemory({ scope: 'global', kind: 'knowledge', content: '只剩索引二 zzzidxtwo', source: 'agent' });
    db.prepare(
      `INSERT INTO memories (id, scope, kind, content, tags, source, created_at, updated_at)
       VALUES ('mem-raw', 'global', 'knowledge', '只剩主表 zzzcontentonly', '[]', 'user', 1, 1)`,
    ).run();
    db.prepare('DELETE FROM memories WHERE id IN (?, ?)').run(ghost1.id, ghost2.id);
    const rawRowid = (db.prepare("SELECT rowid FROM memories WHERE id = 'mem-raw'").get() as { rowid: number }).rowid;
    expect(rawRowid).not.toBe(ghost1.rowid);
    // 孤儿索引项的词仍命中；没进索引的词搜不到
    expect(matchWord(db, 'zzzidxone')).toEqual([{ rowid: ghost1.rowid }]);
    expect(matchWord(db, 'zzzidxtwo')).toEqual([{ rowid: ghost2.rowid }]);
    expect(matchWord(db, 'zzzcontentonly')).toEqual([]);

    const report = sweepOrphanRows();

    expect(report.deleted).toBe(0);
    expect(report.ftsRebuilt).toBe(true);
    // 对照：索引多 2、主表多 1，记一条日志；重建后孤儿索引项的词不再命中、没进索引的词搜得到
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy.mock.calls[0]).toEqual([
      expect.stringMatching(/rowid 对照有差/),
      { table: 'memories_fts', indexOnly: 2, contentOnly: 1 },
    ]);
    expect(matchWord(db, 'zzzidxone')).toEqual([]);
    expect(matchWord(db, 'zzzidxtwo')).toEqual([]);
    expect(matchWord(db, 'zzzcontentonly')).toEqual([{ rowid: rawRowid }]);
    expect(indexDrift(db)).toBe(0);
    // 没有差值就不记对照日志：每次启动都跑这一段，零漂移是常态
    sweepOrphanRows();
    expect(infoSpy).toHaveBeenCalledTimes(1);
  });

  it('sweepOrphanRows：影子表对照读不到 → 跳过对照日志、照常重建，其余照常、不抛错', () => {
    const db = getDb();
    const fx = seedOrphans(db);
    const legalBefore = snapshotOwnedTables(db, fx.goneIds);
    // 对照用的两个读（「索引有、主表没有」「主表有、索引没有」）「不可读」在语句层造：SQLite 3.53 不许
    // 对 FTS5 影子表 DROP / ALTER / 改写（报 may not be dropped），库文件坏到读不出这张表的状态造不出来
    // ——按本文件注入失败的先例，在 prepare 上抛，错误文案取 SQLite 对「表不在」的原话。
    // 只打对照的两个读：记忆仓库删索引行前对 docsize 的按行号核对也是读影子表，但那是另一条路
    // （读不到 = 删不掉 = 硬失败），不是本用例要造的「对照读不到」
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const originalPrepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      if (/memories_fts_docsize[^\n]*NOT\s+IN|NOT\s+IN\s*\(\s*SELECT\s+rowid\s+FROM\s+memories_fts_docsize/.test(sql)) {
        throw new Error('no such table: memories_fts_docsize');
      }
      return originalPrepare(sql);
    });

    // 抛了本用例直接红（Review Focus 3：不抛错）。注入只作用于清扫这一下——收手后再量，
    // 否则量尺自己读影子表（PRAGMA table_info）也会撞上注入
    const report = sweepOrphanRows();
    const warnCalls = [...warnSpy.mock.calls];
    vi.restoreAllMocks();

    // 对照读不到：跳过并 warn 一次（错误原话随行）；重建照常；孤儿行照常清、合法行照旧
    expect(report.ftsRebuilt).toBe(true);
    expect(report.deleted).toBe(20);
    expect(warnCalls).toHaveLength(1);
    expect(String(warnCalls[0]?.[0])).toMatch(/影子表不可读/);
    expect(String((warnCalls[0]?.[1] as { error?: unknown } | undefined)?.error)).toBe(
      'no such table: memories_fts_docsize',
    );
    expect(residueByTable(db, fx.goneIds)).toEqual({});
    expect(snapshotOwnedTables(db)).toEqual(legalBefore);
    expect(matchWord(db, fx.words.alive)).toHaveLength(1);
    expect(matchWord(db, fx.words.global)).toHaveLength(1);
    expect(db.inTransaction).toBe(false);
  });

  it('sweepOrphanRows：索引重建失败 → 只 warn、ftsRebuilt = false，已删的孤儿行照常提交、不抛错', () => {
    const db = getDb();
    const fx = seedOrphans(db);
    const legalBefore = snapshotOwnedTables(db, fx.goneIds);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    // 重建 = 读建表语句 → DROP 索引表 → 原样重建 → 逐行写回（记忆仓库 rebuildMemoryIndex）。
    // 在 DROP **之后**的那一步（重新执行建表语句）注入失败：索引表此刻已经删掉了——
    // 重建所在的 SAVEPOINT 必须把它连同影子表一起回滚回来，否则索引就没了
    const seen: string[] = [];
    const originalPrepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      seen.push(sql);
      if (/^\s*CREATE\s+VIRTUAL\s+TABLE\s+memories_fts\b/i.test(sql)) {
        throw new Error('no such module: fts5');
      }
      return originalPrepare(sql);
    });

    // 抛了本用例直接红——重建失败不许带走已删的孤儿行，也不许阻塞启动
    const report = sweepOrphanRows();

    expect(report.ftsRebuilt).toBe(false);
    expect(report.deleted).toBe(20);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0])).toMatch(/重建失败/);
    // 确实是走到 DROP 之后才失败的
    expect(seen.some((sql) => /^\s*DROP\s+TABLE\s+memories_fts\b/i.test(sql))).toBe(true);
    // 清扫事务照常提交：孤儿行没了、合法行照旧、事务没悬着；索引回滚到重建之前（表与影子表都在、
    // 建表语句没变、按词照旧命中）
    expect(residueByTable(db, fx.goneIds)).toEqual({});
    expect(snapshotOwnedTables(db)).toEqual(legalBefore);
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'memories_fts%' ORDER BY name")
        .all(),
    ).toEqual([
      { name: 'memories_fts' },
      { name: 'memories_fts_config' },
      { name: 'memories_fts_data' },
      { name: 'memories_fts_docsize' },
      { name: 'memories_fts_idx' },
    ]);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'memories_fts'").get()).toMatchObject({
      sql: expect.stringContaining("tokenize='unicode61'"),
    });
    expect(matchWord(db, fx.words.alive)).toHaveLength(1);
    expect(matchWord(db, fx.words.global)).toHaveLength(1);
    expect(matchWord(db, fx.words.ghost)).toEqual([]);
    expect(indexDrift(db)).toBe(0);
    expect(db.inTransaction).toBe(false);
    // 撤掉注入再跑一遍：重建成功，索引按应用层分词重来一遍
    vi.restoreAllMocks();
    expect(sweepOrphanRows().ftsRebuilt).toBe(true);
    expect(matchWord(db, fx.words.alive)).toHaveLength(1);
  });

  it('启动接线（源码锁）：index.ts 把 sweepOrphanRows 的 setImmediate 挂在压缩快照回填之前；setImmediate + try/catch；info 只在真删了行时记', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../src/main/index.ts'), 'utf8');
    // 锚点先锁住：锚点文本变了（indexOf 为 -1）后面的大小比较会恒真，锁就退化成「存在即可」
    const backfill = src.indexOf('backfillAllCompactSnapshotsInBackground();');
    expect(backfill).toBeGreaterThan(-1);
    const call = src.indexOf('sweepOrphanRows();');
    expect(call).toBeGreaterThan(-1);
    expect(src.match(/sweepOrphanRows\(\)/g)).toHaveLength(1);
    // 清扫先于回填注册（整分支评审观察 ①）：两者都排在 setImmediate 里，同一轮里先注册的先跑——
    // 孤儿消息先清掉，压缩快照回填就不会给它们白写一份（回填自己的第一片另由 event-compaction
    // 让出一次 immediate，行为锁见「清扫先于压缩快照回填」用例）
    const open = src.lastIndexOf('setImmediate(() => {', call);
    expect(open).toBeGreaterThan(-1);
    expect(open).toBeLessThan(backfill);
    expect(call).toBeLessThan(backfill);
    // 调用点包在 setImmediate(() => { try { … } catch (err) { logger.warn( … 里：
    // 从调用点往前找最近的 setImmediate，中间不许出现 }（不许先关掉 try 或回调再调用）
    expect(src.slice(open + 'setImmediate(() => {'.length, call)).not.toContain('}');
    expect(src.slice(open, call)).toContain('try {');
    // 从调用点到 catch 里 warn 调用收尾的那个 `});` 之间 = try 体 + catch 的开头
    const close = src.indexOf('});', call);
    const block = src.slice(call, close);
    expect(block).toMatch(/\} catch \(err\) \{\s*logger\.warn\(/);
    expect(block).toContain('不阻塞启动');

    // 日志级别（设计 §5.5「全部 > 0 才记一条 info」）：info 只在真删了行时记，条件里不许带别的——
    // 记忆索引的无条件重建（附录 C10）每次启动都做、不是事件；没删到行只记 debug。
    // 正则里的 \s* 容忍换行与缩进
    const body = block.slice(0, block.indexOf('} catch'));
    expect(body).toMatch(/if \(r\.deleted > 0\)\s*logger\.info\(\s*'boot 历史孤儿清扫完成',\s*r\s*\)/);
    expect(body).not.toMatch(/deleted > 0\s*\|\|/);
    expect(body.match(/logger\.info\(/g)).toHaveLength(1);
    expect(body).toMatch(/else\s+logger\.debug\(\s*'boot 历史孤儿清扫完成（无孤儿行[^']*'/);
  });

  it('派生索引的重建入口按索引登记：DERIVED_INDEXES 里每张索引都有应用层重建函数（否则清扫时它永远重建不了）', () => {
    // 派生索引的重建必须知道应用层是怎么写索引的（memories_fts 存的是 jieba 分词后的空格串），
    // FTS5 自己的 'rebuild' 做不到（附录 C10）——所以重建入口按索引逐个登记在拆除模块里
    const src = fs.readFileSync(path.resolve(__dirname, '../../src/main/storage/workspace-teardown.ts'), 'utf8');
    const registryAt = src.indexOf('const INDEX_REBUILDERS');
    expect(registryAt).toBeGreaterThan(-1);
    const registry = src.slice(registryAt, src.indexOf('};', registryAt));
    for (const { table } of DERIVED_INDEXES) {
      expect(registry, `派生索引 ${table} 没有登记重建入口`).toContain(`${table}:`);
    }
    // 登记的重建函数来自记忆仓库（单一实现：读 DDL → DROP → 原样重建 → 按分词逐行写回）
    expect(registry).toContain('memories_fts: rebuildMemoryIndex');
    expect(src).toMatch(/import \{[^}]*\brebuildMemoryIndex\b[^}]*\} from '\.\/memories\/repo'/);
  });
});
