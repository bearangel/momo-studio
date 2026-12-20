// electron/src/main/storage/memories/repo.ts
// memories 表 CRUD + FTS5 应用层双写（spec §5.3 决策 1）：
// insert/update/delete 在同一事务内同步维护 memories_fts（external content 表），
// 主表与索引永不漂移；分词经 tokenize.ts（jieba 同源）。
// 注意：memories 表只经本 repo 写（项目惯例），绕过 repo 的裸 SQL 不保证索引同步。
// 成批删（按工作空间 / 按会话，见文件末尾）自己不开事务、由调用方放进事务，
// 但同样先删索引行、后删主表行。
//
// 索引行的删除与重建（设计 2026-12-19-workspace-delete-teardown 附录 C10）：
// `memories_fts` 是 external content 表——索引里存的是 jieba 分词后的空格串，主表存原文。FTS5 对它的
// 普通 DELETE 与 'rebuild' 命令都按**原文**用 unicode61 重新分词（中文整句成一个词）：前者删不掉 jieba
// 词项（主表行没了旧词仍命中；行号被新记忆复用后旧词命中新记忆），后者让中文按词检索全部落空。
// 所以索引行只经这里的 'delete' 命令（显式给出分词值）删除，只经 insertIndexRow / rebuildMemoryIndex
// 按应用层分词写入——写法由 tests/storage/memories/fts-write-discipline.test.ts 锁住。
//
// 写事务一律 BEGIN IMMEDIATE（定点回归验收 D1，2026-12-20）：insertMemory / updateMemory / deleteMemory 的事务
// 一开始就拿写锁。此前是 deferred——update / delete 事务里第一条语句是读（索引条目核对），SQLite 由此定下
// 读快照；读与第一条写语句之间夹着 jieba 分词（新孵的 runtime 子进程里是词典冷加载，约 70ms）；主进程按
// 50ms 节奏批落盘本回合的流式事件、在这期间提交了 → 读快照过期，升级写锁被 SQLite 立刻拒绝
// （SQLITE_BUSY_SNAPSHOT，报 database is locked，忙等处理器不介入）——memory_forget 作为回合内第一个
// 记忆工具调用时必现。BEGIN IMMEDIATE 把「等别的写者」挪到事务开头：那是普通的锁等待，忙等处理器
// （连接默认 5 秒）介入；锁一到手，事务里的慢操作不会再被别的进程的提交挤掉。insertMemory 的首条语句
// 本来就是写（没有这个窗口），为口径一致同样改。成批删（deleteMemoriesWhere）自己不开事务，由调用方的
// 事务决定——拆除 / 解散的事务同样 BEGIN IMMEDIATE；清扫的事务没动：它的首条语句其实是读（memories 排在最前），
// 但只在启动时跑、早于 runtime 初始化，此刻没有别的写入者。
// 回归锁：tests/storage/memories/repo.test.ts「写锁在事务一开始就拿」（第二个真实连接在分词时提交）。
import { randomUUID } from 'node:crypto';
import { getDb } from '../db';
import { tokenizeForIndex } from './tokenize';
import { logger } from '../../logger';

type Db = ReturnType<typeof getDb>;

export interface MemoryEntry {
  id: string;
  rowid: number;              // FTS external content 表关联键
  scope: 'global' | 'workspace' | 'session';
  workspaceId: string | null;
  sessionId: string | null;
  kind: 'rule' | 'preference' | 'knowledge' | 'summary';
  pinned: boolean;
  content: string;
  tags: string[];
  source: 'user' | 'agent' | 'auto';
  sourceDetail: string | null;
  confidence: number;
  useCount: number;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type MemoryListScope =
  | { kind: 'global' }
  | { kind: 'workspace'; workspaceId: string }
  | { kind: 'session'; sessionId: string };

export interface MemoryListFilter {
  kind?: MemoryEntry['kind'];
  source?: MemoryEntry['source'];
  pinned?: boolean;
}

export interface SaveMemoryInput {
  scope: 'global' | 'workspace' | 'session';
  workspaceId?: string | null;
  sessionId?: string | null;
  kind: 'rule' | 'preference' | 'knowledge' | 'summary';
  content: string;
  tags?: string[];
  pinned?: boolean;           // 缺省按 kind 推导：rule/preference=常驻
  source: 'user' | 'agent' | 'auto';
  sourceDetail?: string | null;
  confidence?: number;
}

export interface MemoryPatch {
  content?: string;
  tags?: string[];
  pinned?: boolean;
}

export type SqlRow = {
  id: string; rowid: number; scope: string; workspace_id: string | null; session_id: string | null;
  kind: string; pinned: number; content: string; tags: string; source: string;
  source_detail: string | null; confidence: number; use_count: number;
  last_used_at: number | null; created_at: number; updated_at: number;
};

/** `memories.tags` 列是 JSON 数组字符串；主表只经本仓库写，解析失败即抛（与检索面的 rowToEntry 同一行为） */
function parseTags(raw: string): string[] {
  return JSON.parse(raw) as string[];
}

export function rowToEntry(r: SqlRow): MemoryEntry {
  return {
    id: r.id, rowid: r.rowid,
    scope: r.scope as MemoryEntry['scope'],
    workspaceId: r.workspace_id, sessionId: r.session_id,
    kind: r.kind as MemoryEntry['kind'],
    pinned: r.pinned === 1,
    content: r.content,
    tags: parseTags(r.tags),
    source: r.source as MemoryEntry['source'],
    sourceDetail: r.source_detail, confidence: r.confidence,
    useCount: r.use_count, lastUsedAt: r.last_used_at,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/** FTS tags 列：标签本身就是 token，空格连接即可（无需分词） */
function ftsTags(tags: readonly string[]): string {
  return tags.join(' ');
}

/** 索引行写入的唯一语句：content 与 tags 两个值都在应用层算好（见 insertIndexRow） */
const INDEX_INSERT_SQL = 'INSERT INTO memories_fts (rowid, content, tags) VALUES (?, ?, ?)';

/** FTS5 'delete' 命令：显式给出这一行写入索引时的两个值（见 deleteIndexRow） */
const INDEX_DELETE_SQL = "INSERT INTO memories_fts (memories_fts, rowid, content, tags) VALUES ('delete', ?, ?, ?)";

/**
 * 写一行索引项——插入 / 更新 / 整份重建共用的唯一写入形态：content 经 jieba 分词、tags 空格连接。
 * `memories_fts` 的 tokenizer 是 unicode61，它把连续的中文当成一个词；应用层先分词再写入，索引里
 * 才有按词可检索的中文词项。写入形状只在这里，别处不要再手写这条 INSERT。
 */
function insertIndexRow(db: Db, rowid: number, content: string, tags: readonly string[]): void {
  db.prepare(INDEX_INSERT_SQL).run(rowid, tokenizeForIndex(content), ftsTags(tags));
}

/** 这一行在索引里有没有条目：FTS5 默认 columnsize=1，索引过的每个 rowid 在 docsize 影子表里一行 */
function hasIndexEntry(db: Db, rowid: number): boolean {
  return db.prepare('SELECT 1 FROM memories_fts_docsize WHERE rowid = ?').get(rowid) !== undefined;
}

/** better-sqlite3 的错误带字符串 `code`（如 SQLITE_CORRUPT_VTAB）；别的错误没有 */
function sqliteErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  const { code } = err as { code?: unknown };
  return typeof code === 'string' ? code : undefined;
}

/** 分词器不可用时被跳过的索引删除——`deleteIndexRow` 只记账，warn 由调用方在主表行真的删掉之后发 */
interface SkippedIndexDeletes {
  /** 这一次调用里跳过的行数 */
  rows: number;
  /** 第一次分词失败的错误——留痕用 */
  error?: unknown;
}

/** 分词器不可用、索引项没删的留痕：单条删带 rowid，成批删带行数（同一次调用合并成一条，不逐行刷屏） */
function warnSkippedIndexDeletes(skipped: SkippedIndexDeletes, rowid?: number): void {
  if (skipped.rows === 0) return;
  const scope = rowid === undefined ? `成批删除的 ${skipped.rows} 行` : '这一行';
  logger.warn(`记忆索引：分词器不可用，${scope}的索引项没有删（启动清扫会按主表重建索引）`, {
    rows: skipped.rows,
    rowid,
    error: skipped.error instanceof Error ? skipped.error.message : String(skipped.error),
  });
}

/**
 * 删掉一行索引项——FTS5 'delete' 命令，显式给出这一行写入索引时的分词值。
 *
 * 为什么不用普通 `DELETE FROM memories_fts`：external content 表的普通 DELETE 按 rowid 回读主表**原文**、
 * 用 unicode61 重新分词来算要移除的词，而索引里存的是 jieba 分词后的词——中文词项删不掉：主表行没了
 * 旧词仍命中，行号被新记忆复用后旧词命中新记忆（FTS5 的 'rebuild' 同理，会让中文检索全部落空，
 * 见 rebuildMemoryIndex）。英文词看不出这个缺陷，所以回归锁一律用中文词。
 *
 * 'delete' 命令的两个前提（不满足时 FTS5 **可能**抛 SQLITE_CORRUPT_VTAB——2026-12-20 在迁移后的真实库上实测；
 * 只在特定条件下抛，见下一条）：
 * 给出的值要与索引里写入时一致；只对索引里确有此行的 rowid 有效。索引是派生物，漂移不该挡住用户
 * 删 / 改记忆，更不该挡住删工作空间 / 解散会话 / 启动清扫：
 *   - 索引里没有这一行（绕过仓库写进主表的行）→ 无可删，直接返回；
 *   - 值对不上（按原文重建过的旧索引）→ 报错时 warn 一条、照常继续；拿不掉的词项是缺主表行的索引项或多出来
 *     的词，由启动清扫的无条件重建（rebuildMemoryIndex）清掉。「对不上」不一定报错——库里还有别的记忆时命令
 *     不抛、不留 warn、原文词项静默留下（设计附录 C10 第 2 轮补记）；别拿有没有 warn 当残留的判据。
 * 其余错误（索引表不在等）原样抛出，由调用方的事务回滚。
 *
 * 分词器不可用（`tokenizeForIndex` 抛错——`main/index.ts` 的启动冒烟设计成「jieba 失败、应用继续降级运行」；
 * 定点复审 Minor 1）：修复前删除记忆不需要分词器，所以这里同样按漂移处理——跳过这一行的索引删除、只记账，
 * 主表行照常由调用方删掉，warn 由调用方在主表行真的删掉之后发（成批删同一次调用合并成一条）。残留的索引项
 * 由下一次成功启动的无条件重建（rebuildMemoryIndex）清掉。更新路径不受影响：随后写新索引项一样要分词，
 * 事务整体回滚（既有行为）。
 */
function deleteIndexRow(
  db: Db,
  rowid: number,
  content: string,
  tags: readonly string[],
  skipped: SkippedIndexDeletes,
): void {
  if (!hasIndexEntry(db, rowid)) return;
  let tokenized: string;
  try {
    tokenized = tokenizeForIndex(content);
  } catch (err) {
    skipped.rows += 1;
    if (skipped.error === undefined) skipped.error = err;
    return;
  }
  try {
    db.prepare(INDEX_DELETE_SQL).run(rowid, tokenized, ftsTags(tags));
  } catch (err) {
    if (sqliteErrorCode(err) !== 'SQLITE_CORRUPT_VTAB') throw err;
    logger.warn('记忆索引与主表不一致：这一行的旧词项拿不掉（启动清扫会按主表重建索引）', {
      rowid,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// content 长度上限（spec §6.6）：普通 kind 2000 字、rule 4000 字（规则是常驻注入源，放宽一档）。
// 校验在 repo 层（而非仅 UI）——LLM 提取 / 导入等所有写入方统一受限。
export const CONTENT_LIMIT = 2000;
export const RULE_CONTENT_LIMIT = 4000;

/** 校验 content 长度：超限抛错（错误信息含上限，UI 直接呈现） */
function validateContentLength(kind: SaveMemoryInput['kind'], content: string): void {
  const limit = kind === 'rule' ? RULE_CONTENT_LIMIT : CONTENT_LIMIT;
  if (content.length > limit) {
    throw new Error(`记忆内容长度不能超过 ${limit} 字${kind === 'rule' ? '（规则类）' : ''}，当前 ${content.length} 字`);
  }
}

export function insertMemory(input: SaveMemoryInput): MemoryEntry {
  validateContentLength(input.kind, input.content);
  const db = getDb();
  const id = randomUUID();
  const now = Date.now();
  const pinned = input.pinned ?? (input.kind === 'rule' || input.kind === 'preference');
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO memories (id, scope, workspace_id, session_id, kind, pinned, content, tags,
         source, source_detail, confidence, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, input.scope, input.workspaceId ?? null, input.sessionId ?? null,
      input.kind, pinned ? 1 : 0, input.content, JSON.stringify(input.tags ?? []),
      input.source, input.sourceDetail ?? null, input.confidence ?? 1.0, now, now,
    );
    const rowid = (db.prepare('SELECT rowid FROM memories WHERE id = ?').get(id) as { rowid: number }).rowid;
    insertIndexRow(db, rowid, input.content, input.tags ?? []);
  });
  tx.immediate();
  return getMemory(id)!;
}

export function updateMemory(id: string, patch: MemoryPatch): MemoryEntry {
  const db = getDb();
  const existing = getMemory(id);
  if (!existing) throw new Error(`记忆不存在: ${id}`);
  // kind 不可 patch——上限沿用既有条目的 kind（rule 4000 / 其他 2000）
  validateContentLength(existing.kind, patch.content ?? existing.content);
  const tx = db.transaction(() => {
    // 顺序固定：删旧索引项 → UPDATE 主表 → 写新索引项，同一事务，FTS 永不在中间态被读。
    // 删旧项必须给「写入时的旧值」（分词值，见 deleteIndexRow）——FTS5 的 'delete' 命令不读主表，
    // 所以这个顺序不再是 FTS5 的硬约束，保持它只是让索引与主表同事务、同步演进。
    // 分词器不可用时随后的 insertIndexRow 一样会抛、事务整体回滚——这里只记账，不留「索引项没有删」的误导性 warn
    deleteIndexRow(db, existing.rowid, existing.content, existing.tags, { rows: 0 });
    db.prepare(
      `UPDATE memories SET content = ?, tags = ?, pinned = ?, updated_at = ? WHERE id = ?`,
    ).run(
      patch.content ?? existing.content,
      JSON.stringify(patch.tags ?? existing.tags),
      (patch.pinned ?? existing.pinned) ? 1 : 0,
      Date.now(), id,
    );
    insertIndexRow(db, existing.rowid, patch.content ?? existing.content, patch.tags ?? existing.tags);
  });
  tx.immediate();
  return getMemory(id)!;
}

export function deleteMemory(id: string): void {
  const db = getDb();
  const existing = getMemory(id);
  if (!existing) throw new Error(`记忆不存在: ${id}`);
  const tx = db.transaction(() => {
    const skipped: SkippedIndexDeletes = { rows: 0 };
    deleteIndexRow(db, existing.rowid, existing.content, existing.tags, skipped);
    db.prepare('DELETE FROM memories WHERE id = ?').run(id);
    // 分词器不可用时索引项没删（见 deleteIndexRow）——主表行删掉之后留痕；残留由下一次成功启动的重建清掉
    warnSkippedIndexDeletes(skipped, existing.rowid);
  });
  tx.immediate();
}

export function getMemory(id: string): MemoryEntry | null {
  const row = getDb()
    .prepare('SELECT memories.rowid AS rowid, memories.* FROM memories WHERE id = ?')
    .get(id) as SqlRow | undefined;
  return row ? rowToEntry(row) : null;
}

/** 列出记忆（updated_at DESC）；limit=SQL LIMIT，供 catalog 等调用方封顶拉取量、免全量拉取后内存截断 */
export function listMemories(scope: MemoryListScope, filter?: MemoryListFilter, limit?: number): MemoryEntry[] {
  const db = getDb();
  const where: string[] = [];
  const params: unknown[] = [];
  if (scope.kind === 'global') where.push(`scope = 'global'`);
  if (scope.kind === 'workspace') { where.push(`scope = 'workspace' AND workspace_id = ?`); params.push(scope.workspaceId); }
  if (scope.kind === 'session') { where.push(`scope = 'session' AND session_id = ?`); params.push(scope.sessionId); }
  if (filter?.kind) { where.push('kind = ?'); params.push(filter.kind); }
  if (filter?.source) { where.push('source = ?'); params.push(filter.source); }
  if (filter?.pinned !== undefined) { where.push('pinned = ?'); params.push(filter.pinned ? 1 : 0); }
  if (limit !== undefined) params.push(limit);
  const rows = db.prepare(
    `SELECT memories.rowid AS rowid, memories.* FROM memories
     WHERE ${where.join(' AND ')} ORDER BY updated_at DESC${limit !== undefined ? ' LIMIT ?' : ''}`,
  ).all(...params) as SqlRow[];
  return rows.map(rowToEntry);
}

/** 检索命中计数（spec §5.1 use_count/last_used_at 维护） */
export function touchMemoryUsed(ids: string[]): void {
  if (ids.length === 0) return;
  const db = getDb();
  const now = Date.now();
  const tx = db.transaction(() => {
    const stmt = db.prepare('UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?');
    for (const id of ids) stmt.run(now, id);
  });
  tx();
}

/** IN 查询分块上限（同 `messages/events-repo.ts` 的 `IN_CHUNK` 先例：SQLite 变量数安全边界，远低于 32766 上限） */
const IN_CHUNK = 500;

/**
 * 成批删记忆的内部单点——先删 `memories_fts` 索引行、后删 `memories` 主表行，顺序保持。
 * 索引行经 FTS5 'delete' 命令带分词值删除（`deleteIndexRow`），而分词值要从主表行读出来——所以
 * 成批删必须早于删会话行 / 删工作空间行（级联会带走主表行；设计 §5.3 第 1–2 步）。
 * 这里此前发的是裸 `DELETE FROM memories_fts`：按原文重分词，删不掉中文词项（附录 C10）。
 * `where` 只接收本文件内的常量谓词片段，值一律走占位符。返回删掉的主表行数。
 * 分词器不可用时索引项留给启动重建，同一次调用的跳过合并成一条 warn（见 `deleteIndexRow`）。
 * **不开事务**：由调用方放进事务。
 */
function deleteMemoriesWhere(where: string, params: readonly string[]): number {
  const db = getDb();
  // 先按谓词读出要删的行（索引命令要每行的分词值），逐行删索引项，最后删主表行
  const rows = db
    .prepare(`SELECT rowid, content, tags FROM memories WHERE ${where}`)
    .all(...params) as Array<{ rowid: number; content: string; tags: string }>;
  const skipped: SkippedIndexDeletes = { rows: 0 };
  for (const row of rows) deleteIndexRow(db, row.rowid, row.content, parseTags(row.tags), skipped);
  const changes = db.prepare(`DELETE FROM memories WHERE ${where}`).run(...params).changes;
  // 分词器不可用时跳过的索引删除合并成一条 warn——主表行真的删掉之后才留痕
  warnSkippedIndexDeletes(skipped);
  return changes;
}

/**
 * 删掉归属某个工作空间的全部记忆（工作空间级 + 该空间下的会话级），连同 FTS 索引行。
 * **不开事务**——由调用方放进事务（工作空间拆除模块）。顺序理由见 `deleteMemoriesWhere`。返回删掉的主表行数。
 */
export function deleteMemoriesByWorkspace(workspaceId: string): number {
  return deleteMemoriesWhere('workspace_id = ?', [workspaceId]);
}

/**
 * 删掉归属给定会话的记忆（会话级），连同 FTS 索引行。
 * **不开事务**——由调用方放进事务；且必须先于删会话行：`memories.session_id` 对 `sessions`
 * 是 ON DELETE CASCADE，会话行先没了，级联带走主表行——索引命令要的分词值就再也读不到，
 * 索引里的词清不掉（顺序理由见 `deleteMemoriesWhere`）。
 * 空数组直接返回 0；会话 id 按 `IN_CHUNK` 一批拼 `IN (?, …)`。返回删掉的主表行数。
 */
export function deleteMemoriesBySessions(sessionIds: readonly string[]): number {
  if (sessionIds.length === 0) return 0;
  let deleted = 0;
  for (let i = 0; i < sessionIds.length; i += IN_CHUNK) {
    const chunk = sessionIds.slice(i, i + IN_CHUNK);
    deleted += deleteMemoriesWhere(`session_id IN (${chunk.map(() => '?').join(',')})`, chunk);
  }
  return deleted;
}

/**
 * 按应用层分词整份重建记忆索引——启动清扫每次启动无条件调用（设计
 * docs/specs/2026-12-19-workspace-delete-teardown-design.md 附录 C10；`storage/workspace-teardown.ts`
 * 是它的调用方）。清掉任何检测都查不出的漂移：缺主表行的索引项被 rowid 复用掩盖之后，影子表对照
 * 与 FTS5 的 integrity-check 都显示正常，只有按主表重建才可靠。
 *
 * 不用 FTS5 的 'rebuild' 命令——它按主表原文用 unicode61 重新分词，索引里的中文词变成整句，此后按词
 * 检索全部落空（英文不受影响）。这里读出 `sqlite_master` 保存的建表语句、`DROP` 索引表（连同影子表）、
 * 原样重新执行建表语句（schema 逐字不变、自动跟随将来的迁移），再把每一行经 `insertIndexRow`
 * 写回去——与 insertMemory 同一个写入助手，分词与标签串不会漂移；rowid 保持。
 *
 * **不开事务**：由调用方提供（放进调用方的事务里，失败随调用方回滚——DROP / CREATE 也是可回滚的）。
 * 失败向外抛（索引表不在 / jieba 不可用 / 某行 tags 不是合法 JSON），调用方降级为 warn。
 */
export function rebuildMemoryIndex(): void {
  const db = getDb();
  const table = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'")
    .get() as { sql: string } | undefined;
  if (table === undefined) {
    throw new Error('记忆索引表 memories_fts 不存在，无法重建');
  }
  db.prepare('DROP TABLE memories_fts').run();
  db.prepare(table.sql).run();
  const rows = db
    .prepare('SELECT rowid, content, tags FROM memories ORDER BY rowid')
    .all() as Array<{ rowid: number; content: string; tags: string }>;
  for (const row of rows) insertIndexRow(db, row.rowid, row.content, parseTags(row.tags));
}
