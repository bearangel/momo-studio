// electron/src/main/storage/workspace-teardown.ts
//
// 工作空间 / 会话「成批删行」的唯一写者（设计 docs/specs/2026-12-19-workspace-delete-teardown-design.md
// §5.1 模块职责 / §5.3 删除顺序 / §5.6 归属审计锁）。
//
// 职责边界：
//   - 本模块是工作空间 / 会话「成批删行」的唯一写者，含沙箱授权两把 KV 键
//     （`sandbox_write_grant_session_<会话 id>` / `sandbox_write_grant_ws_<工作空间 id>`）：它们也是
//     `kv_store` 里的行，随拆除事务一起删、一起回滚——设计 §5.8：删除失败 = 整体回滚、工作空间原样保留，
//     授权键若在事务外先清，删除失败时会话就丢了写授权。
//   - 除此之外只删库里的行。不发事件、不碰运行时、不清钥匙串 / 磁盘 / 进程——那些归三段编排
//     （先停 → 再删 → 后收尾，`workspace/delete-workspace.ts`）。
//   - 依赖额度：`storage/db`、`storage/memories/repo`（记忆主表只经记忆仓库写——项目惯例）、
//     `sandbox/write-grant`（两把授权键的键名与清理语句只在那里）、`logger`（额度内，本文件未用——
//     日志归调用方）。`workspace/crud.ts` 会被几十个测试文件引入，这里不拖别的依赖、也不反向
//     import `workspace/`。
//   - 删除工作空间（`workspace/crud.ts` 的 `deleteWorkspace`）与解散会话（`im/session-ops.ts`）
//     都从这里删行。归属表登记在 `OWNED_ROWS` 一处：拆除按它写语句、启动清扫按它推谓词、
//     审计锁按它核对全库的归属键列——新增归属表只改清单一处。
//
// 为什么需要它：`DELETE FROM workspaces` 指望外键级联，但迁移后的真实 schema 里指向
// `workspaces(id)` 的外键有两条没有 `ON DELETE CASCADE`（`session_groups.workspace_id`、
// `memories.workspace_id`）——建过会话分组 / 有过工作空间级记忆的工作空间删不掉，报
// `FOREIGN KEY constraint failed`；另有一批表根本没有外键，级联够不着，留下孤儿
// （`messages` 与它的十几万条 `message_events`、`tool_calls`、`journal_entries`、`task_groups`……）。
import { getDb } from './db';
import { deleteMemoriesBySessions, deleteMemoriesByWorkspace } from './memories/repo';
import { clearSessionGrants, clearWorkspaceGrants } from '../sandbox/write-grant';

type Db = ReturnType<typeof getDb>;

// ─── 归属清单（审计锁的唯一真相源）────────────────────────────────────────

/** 归属主体：工作空间 / 会话 / 任务 / 消息 */
export type OwnerKind = 'workspace' | 'session' | 'task' | 'message';

export interface OwnedTable {
  /** 表名 */
  table: string;
  /**
   * 所属键：行归它管。拆除按它写谓词、清扫按它推「归属不存在」的判据（设计 §5.6）。
   * 一张表可以有多把（`messages` 按会话也按工作空间；`task_dependencies` 两端都认）。
   */
  ownerColumns: ReadonlyArray<{ column: string; owner: OwnerKind }>;
  /**
   * 归属标注：只是「这条账属于谁」的标记，随行存亡、不单独清扫，必须写理由（设计 §5.6）。
   * 没有级联外键的归属键列必须被显式认领，否则归属审计锁会红——这一类列登记在这里。
   */
  attribution?: ReadonlyArray<{ column: string; reason: string }>;
  /**
   * 附加孤儿判据：行归别人（见 ownerColumns），但这一列指向的东西没了它也就没意义——
   * 清扫时在所属键仍在的情况下按这一列再判一次（`task_scan_baseline*.task_id`）。
   */
  extraOrphan?: ReadonlyArray<{ column: string; owner: 'task' }>;
}

/** `journal_entries` / `tool_calls` 上的任务 / 会话标注共用的理由 */
const LEDGER_ATTRIBUTION_REASON =
  '归属标注：变更账 / 调用审计归工作空间，单删任务、解散会话后保留';

/**
 * 没有挂在级联链上、需要显式处理的 13 张表（设计 §3.1 表格逐行）。
 * 级联可达的表（`sessions`、`tasks`、`teams`、`message_events`、`session_*`……）不在这里——
 * 它们随父行消失；新增带归属键列的表而不登记，`workspace-teardown-audit` 测试会红。
 */
export const OWNED_ROWS: readonly OwnedTable[] = [
  {
    // FK 无级联（`memories.workspace_id → workspaces`），所以归这里；主表只经记忆仓库写
    table: 'memories',
    ownerColumns: [{ column: 'workspace_id', owner: 'workspace' }],
    attribution: [
      {
        column: 'session_id',
        reason:
          '归属标注：随会话级联，索引由本模块先清——memories.session_id → sessions 是 ON DELETE CASCADE，' +
          '会话行先没了，级联带走主表行、索引里的词就删不掉，所以成批删一律先于删会话行',
      },
    ],
  },
  {
    // FK 无级联；是 sessions.group_id 的父表（无级联）——拆除时必须晚于会话
    table: 'session_groups',
    ownerColumns: [{ column: 'workspace_id', owner: 'workspace' }],
  },
  {
    // 无外键；message_events 随它级联。存量行的 workspace_id 可能为 NULL，孤儿行的会话可能已不在——
    // 两把所属键缺一不可
    table: 'messages',
    ownerColumns: [
      { column: 'session_id', owner: 'session' },
      { column: 'workspace_id', owner: 'workspace' },
    ],
    attribution: [
      {
        column: 'task_id',
        reason:
          '归属标注：消息属于哪次任务；任务删除时由触发器置 NULL（messages_task_id_null_on_delete），' +
          '消息本身随会话 / 工作空间存亡',
      },
    ],
  },
  {
    // 无外键；必须早于消息（消息行没了就没人认领它）
    table: 'message_compact_events',
    ownerColumns: [{ column: 'message_id', owner: 'message' }],
  },
  {
    // 无外键
    table: 'session_file_reads',
    ownerColumns: [{ column: 'session_id', owner: 'session' }],
  },
  {
    // 无外键
    table: 'journal_entries',
    ownerColumns: [{ column: 'workspace_id', owner: 'workspace' }],
    attribution: [
      { column: 'task_id', reason: LEDGER_ATTRIBUTION_REASON },
      { column: 'session_id', reason: LEDGER_ATTRIBUTION_REASON },
    ],
  },
  {
    // 无外键
    table: 'tool_calls',
    ownerColumns: [{ column: 'workspace_id', owner: 'workspace' }],
    attribution: [{ column: 'task_id', reason: LEDGER_ATTRIBUTION_REASON }],
  },
  {
    // 无外键；以 (workspace_id, task_id) 为主键——单删任务也会留行
    table: 'task_scan_baseline',
    ownerColumns: [{ column: 'workspace_id', owner: 'workspace' }],
    extraOrphan: [{ column: 'task_id', owner: 'task' }],
  },
  {
    table: 'task_scan_baseline_path',
    ownerColumns: [{ column: 'workspace_id', owner: 'workspace' }],
    extraOrphan: [{ column: 'task_id', owner: 'task' }],
  },
  {
    // 无外键；两端都认——别的空间的任务依赖本空间的任务时，这条边随被依赖的任务一起走
    table: 'task_dependencies',
    ownerColumns: [
      { column: 'task_id', owner: 'task' },
      { column: 'depends_on_task_id', owner: 'task' },
    ],
  },
  {
    // 无外键；是 tasks.group_id 的父表（无级联）——拆除时必须晚于任务（任务随工作空间行级联）
    table: 'task_groups',
    ownerColumns: [{ column: 'workspace_id', owner: 'workspace' }],
  },
  {
    // 无外键；hub 侧另有按名登记
    table: 'git_policies',
    ownerColumns: [{ column: 'workspace_id', owner: 'workspace' }],
  },
  {
    // 无外键；hub 侧另有按名登记
    table: 'hub_group_bindings',
    ownerColumns: [{ column: 'workspace_id', owner: 'workspace' }],
  },
];

/**
 * 派生索引：没有归属键列、内容来自主表的表（FTS5 external content）。
 * 审计锁断言它们在 schema 里存在、主表在 `OWNED_ROWS` 里；漂移由启动清扫重建。
 */
export const DERIVED_INDEXES: ReadonlyArray<{ table: string; contentTable: string }> = [
  { table: 'memories_fts', contentTable: 'memories' },
];

// ─── 删行 ─────────────────────────────────────────────────────────────────

/** IN 查询分块上限（同 `messages/events-repo.ts` 的 `IN_CHUNK` 先例：SQLite 变量数安全边界，远低于 32766 上限） */
const IN_CHUNK = 500;

/**
 * 归属某工作空间的消息：会话在该空间，**或**消息行自带 workspace_id。
 * 两支缺一不可——存量消息的 `workspace_id` 是 NULL，只认第二支会漏；解散会话留下的历史消息
 * 会话行已不在，只认第一支会漏。列消息 id 与删行共用这一份谓词，免得两处漂移。
 */
const WORKSPACE_MESSAGE_PREDICATE =
  'session_id IN (SELECT id FROM sessions WHERE workspace_id = ?) OR workspace_id = ?';

/** 该工作空间的会话 id 子查询（设计 §5.3：全部用子查询按键取数，不把 id 列表展开成参数） */
const WORKSPACE_SESSION_IDS = 'SELECT id FROM sessions WHERE workspace_id = ?';

/** 该工作空间的任务 id 子查询 */
const WORKSPACE_TASK_IDS = 'SELECT id FROM tasks WHERE workspace_id = ?';

/** 执行一条 DELETE，返回删掉的行数（级联带走的不计：SQLite 的 changes 只数语句直接删的行） */
function deleteRows(db: Db, sql: string, ...params: string[]): number {
  return db.prepare(sql).run(...params).changes;
}

/**
 * 删掉归属某个工作空间的全部行——一个事务，任一步失败整体回滚、工作空间原样保留。
 *
 * 事务内的顺序：先清该空间各会话的沙箱授权键 → 下面的 12 步 → 清工作空间的沙箱授权键。
 * 两把授权键都是 `kv_store` 里的行（`sandbox/write-grant`），必须在删行之前读会话 id（会话行一删
 * 就不知道该清哪些键了），也必须留在事务里（设计 §5.8：删除失败时整体回滚——在事务外先清，
 * 失败后会话就丢了写授权，不是「原样保留」）。
 *
 * 删行的顺序是硬约束，错一步又是外键报错或留下删不掉的索引项（编号同设计 §5.3，理由见 §3.1）：
 *
 *  1  `memories_fts` 索引行 ─┐ 经记忆仓库（`deleteMemoriesByWorkspace`）：external content 表的
 *  2  `memories` 主表行     ─┘ DELETE 要回读主表正文算出要移除的词，主表行先没了索引里的词就删不掉
 *                              （DELETE 不报错但 MATCH 仍命中，只能 rebuild）。**必须早于第 8 步**：
 *                              `memories.session_id` 对 `sessions` 是 ON DELETE CASCADE
 *  3  `message_compact_events`  无外键；必须早于消息——消息行没了就没人认领它
 *  4  `messages`                无外键；`message_events` 随它级联
 *  5  `session_file_reads`      无外键；必须早于会话（按会话取数）
 *  6  `task_dependencies`       无外键；必须早于任务（按任务取数）
 *  7  `journal_entries` / `tool_calls` / `task_scan_baseline` / `task_scan_baseline_path`
 *                              无外键，按工作空间取数
 *  8  `sessions`                会话级数据随之级联；**必须早于 9**——`session_groups` 是
 *                              `sessions.group_id` 的父表且无级联
 *  9  `session_groups`          FK 无级联；晚于 8 才删得掉
 * 10  `workspaces`              任务 / 团队 / 成员 / 分配 / 设置 / 插件启停随之级联
 * 11  `task_groups`             无外键；**必须晚于 10**——`task_groups` 是 `tasks.group_id`
 *                              的父表且无级联，任务随工作空间行级联
 * 12  `git_policies` / `hub_group_bindings`   无外键
 *
 * 返回「表名 → 该语句直接删掉的行数」（上面 15 张表各一项，没删到也是 0；级联带走的不计）。
 * 不存在的工作空间：各表 0、不抛错——调用方幂等。
 */
export function teardownWorkspaceRows(workspaceId: string): Readonly<Record<string, number>> {
  const db = getDb();
  const counts: Record<string, number> = {};
  const tx = db.transaction(() => {
    // 0  会话授权键（会话 id 在事务里读：第 8 步会删掉会话行）
    const sessionIds = db.prepare(WORKSPACE_SESSION_IDS).all(workspaceId) as Array<{ id: string }>;
    for (const row of sessionIds) clearSessionGrants(row.id);
    // 1 + 2
    counts.memories = deleteMemoriesByWorkspace(workspaceId);
    // 3
    counts.message_compact_events = deleteRows(
      db,
      `DELETE FROM message_compact_events WHERE message_id IN (SELECT id FROM messages WHERE ${WORKSPACE_MESSAGE_PREDICATE})`,
      workspaceId,
      workspaceId,
    );
    // 4
    counts.messages = deleteRows(
      db,
      `DELETE FROM messages WHERE ${WORKSPACE_MESSAGE_PREDICATE}`,
      workspaceId,
      workspaceId,
    );
    // 5
    counts.session_file_reads = deleteRows(
      db,
      `DELETE FROM session_file_reads WHERE session_id IN (${WORKSPACE_SESSION_IDS})`,
      workspaceId,
    );
    // 6
    counts.task_dependencies = deleteRows(
      db,
      `DELETE FROM task_dependencies WHERE task_id IN (${WORKSPACE_TASK_IDS}) OR depends_on_task_id IN (${WORKSPACE_TASK_IDS})`,
      workspaceId,
      workspaceId,
    );
    // 7
    counts.journal_entries = deleteRows(db, 'DELETE FROM journal_entries WHERE workspace_id = ?', workspaceId);
    counts.tool_calls = deleteRows(db, 'DELETE FROM tool_calls WHERE workspace_id = ?', workspaceId);
    counts.task_scan_baseline = deleteRows(db, 'DELETE FROM task_scan_baseline WHERE workspace_id = ?', workspaceId);
    counts.task_scan_baseline_path = deleteRows(
      db,
      'DELETE FROM task_scan_baseline_path WHERE workspace_id = ?',
      workspaceId,
    );
    // 8
    counts.sessions = deleteRows(db, 'DELETE FROM sessions WHERE workspace_id = ?', workspaceId);
    // 9
    counts.session_groups = deleteRows(db, 'DELETE FROM session_groups WHERE workspace_id = ?', workspaceId);
    // 10
    counts.workspaces = deleteRows(db, 'DELETE FROM workspaces WHERE id = ?', workspaceId);
    // 11
    counts.task_groups = deleteRows(db, 'DELETE FROM task_groups WHERE workspace_id = ?', workspaceId);
    // 12
    counts.git_policies = deleteRows(db, 'DELETE FROM git_policies WHERE workspace_id = ?', workspaceId);
    counts.hub_group_bindings = deleteRows(db, 'DELETE FROM hub_group_bindings WHERE workspace_id = ?', workspaceId);
    // 13 工作空间授权键（最后一行删掉之后再清，仍在同一个事务里）
    clearWorkspaceGrants(workspaceId);
  });
  tx();
  return counts;
}

/**
 * 删掉给定会话的「会话族」：会话级记忆（索引行 → 主表行）→ 压缩事件 → 消息 → 文件读记录。
 * 解散会话用；**必须先于删会话行**——`memories.session_id` 对 `sessions` 是 ON DELETE CASCADE，
 * 会话行先没了，级联带走记忆主表行、索引里的词就删不掉（理由同 `deleteMemoriesByWorkspace`）。
 * 会话级数据（`session_members` / `session_summaries` / `human_requests`……）随会话行级联，这里不动。
 *
 * **不开事务**：由调用方放进事务（解散会话 = 两个挂起清理 + 本函数 + 删会话行 + 清会话授权，同一次提交）。
 * 空数组直接返回；会话 id 按 `IN_CHUNK` 一批拼 `IN (?, …)`。
 */
export function purgeSessionRows(sessionIds: readonly string[]): void {
  if (sessionIds.length === 0) return;
  const db = getDb();
  deleteMemoriesBySessions(sessionIds);
  for (let i = 0; i < sessionIds.length; i += IN_CHUNK) {
    const chunk = sessionIds.slice(i, i + IN_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    // 压缩事件必须早于消息
    deleteRows(
      db,
      `DELETE FROM message_compact_events WHERE message_id IN (SELECT id FROM messages WHERE session_id IN (${placeholders}))`,
      ...chunk,
    );
    deleteRows(db, `DELETE FROM messages WHERE session_id IN (${placeholders})`, ...chunk);
    deleteRows(db, `DELETE FROM session_file_reads WHERE session_id IN (${placeholders})`, ...chunk);
  }
}

// ─── 列消息 id（整理步骤用）────────────────────────────────────────────────

/**
 * 归属某工作空间的全部消息 id——与 `teardownWorkspaceRows` 第 4 步删的是同一批行（谓词共用）。
 * 供编排的整理步骤用：必须在删行**之前**读出来，事务提交后拿它丢弃缓冲区里这些消息的残留事件。
 */
export function listWorkspaceMessageIds(workspaceId: string): string[] {
  const rows = getDb()
    .prepare(`SELECT id FROM messages WHERE ${WORKSPACE_MESSAGE_PREDICATE}`)
    .all(workspaceId, workspaceId) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/**
 * 归属给定会话的全部消息 id——与 `purgeSessionRows` 删的是同一批行。空数组返回空；
 * 会话 id 按 `IN_CHUNK` 一批拼 `IN (?, …)`。
 */
export function listSessionMessageIds(sessionIds: readonly string[]): string[] {
  if (sessionIds.length === 0) return [];
  const db = getDb();
  const out: string[] = [];
  for (let i = 0; i < sessionIds.length; i += IN_CHUNK) {
    const chunk = sessionIds.slice(i, i + IN_CHUNK);
    const rows = db
      .prepare(`SELECT id FROM messages WHERE session_id IN (${chunk.map(() => '?').join(',')})`)
      .all(...chunk) as Array<{ id: string }>;
    for (const r of rows) out.push(r.id);
  }
  return out;
}
