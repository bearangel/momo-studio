// electron/tests/storage/workspace-teardown-audit.test.ts
//
// 归属审计锁（设计 docs/specs/2026-12-19-workspace-delete-teardown-design.md §5.6，目标 G8）。
//
// 为什么需要它：这次「工作空间删不掉」的成因，是迁移后的真实 schema 里两条指向 workspaces 的外键
// 没有 ON DELETE CASCADE、另有一批表根本没有外键——新表漏挂级联、删除又不知道。本锁在跑完迁移的
// 真实 schema 上逐列核对（PRAGMA table_info + foreign_key_list）：凡是带归属键却没有级联外键的列，
// 都必须被拆除清单（storage/workspace-teardown.ts 的 OWNED_ROWS / DERIVED_INDEXES）显式认领，否则变红。
//
// ─── 判定规则（任务书原文 + 控制者裁定 R-3）────────────────────────────────────
//
//   归属键列 = 名为 workspace_id / session_id / task_id / message_id / depends_on_task_id 的列。
//   表「级联可达」= 每个归属键列都有 ON DELETE CASCADE 外键，且父表〔级联可达 / 在清单里 /
//     是 workspaces、sessions、tasks〕。workspaces、sessions、tasks 是根（作父表时不再往上追）；
//     父表也可以是 OWNED_ROWS 里的表（message_events.message_id → messages）。
//     实现成最小不动点：从「没有归属键列的表」出发反复扩张——这样的表不归任何人管，作父表时
//     视为可达；环上的表证明不了可达，按不可达处理（它不带级联外键的归属键列必须被认领）。
//   无归属键列的表（全局表）不问。
//   其余（不可达）的表：每个无级联归属键列必须出现在该表 OWNED_ROWS 条目的
//     ownerColumns（所属键）/ attribution（归属标注）/ extraOrphan（附加孤儿判据）之一。
//   反向（防清单过期）：清单里的表与列在 schema 里必须仍然存在；ownerColumns 与 extraOrphan 的列
//     必须仍然无级联（加了级联之后没移除清单也红）；attribution 列只查存在（执行期修订 R-3——
//     memories.session_id 登记为归属标注而它带 ON DELETE CASCADE 外键：登记它是为了写明「索引
//     必须先于删会话行清掉」，不是因为它无级联）。
//   派生索引：DERIVED_INDEXES 里的表在 schema 里存在、主表在 OWNED_ROWS 里。
//
// 实现注记：按上面的字面，「级联可达」只决定一张表问不问；不可达的表里要认领的恰好是它所有不带级联
// 外键的归属键列——所以可达性不改变判定结果（全部归属键列都带级联外键的表，无论可达与否都没有要
// 认领的列）。保留它是任务书规则的原样实现；第 1 条用例另用真实表钉住级联谓词与可达性的口径：
// memories / session_groups 的外键是 NO ACTION（正是这次 bug 的形态），把它们误判成「有级联」，
// 未认领检查就会漏掉这两张表。
//
// 判定函数 auditOwnedRows(db): void 写在本文件内、不导出（Vitest 不允许测试文件有导出），红时抛 Error。
// 前三条用例各查一个方向——正向断言直接调该方向的收集函数（红就是那个方向的事）；反向演示与第四条
// 走 auditOwnedRows 本身，核对「抛错且点名」。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { OWNED_ROWS, DERIVED_INDEXES, type OwnedTable } from '../../src/main/storage/workspace-teardown';

type Db = ReturnType<typeof getDb>;

/** 归属键列的名单（设计 §5.6；与 workspace-teardown.test.ts 的残留扫描器同一份） */
const OWNERSHIP_KEY_COLUMNS: ReadonlySet<string> = new Set([
  'workspace_id',
  'session_id',
  'task_id',
  'message_id',
  'depends_on_task_id',
]);

/** 「级联可达」判定里的根：作为父表时不必再往上追 */
const ROOT_PARENT_TABLES: ReadonlySet<string> = new Set(['workspaces', 'sessions', 'tasks']);

/** 清单的三类登记（反向规则的差别只在这里：归属标注列只查存在） */
type ClaimKind = 'ownerColumns' | 'attribution' | 'extraOrphan';

const CLAIM_KIND_LABEL: Readonly<Record<ClaimKind, string>> = {
  ownerColumns: '所属键',
  attribution: '归属标注',
  extraOrphan: '附加判据',
};

interface TableSchema {
  /** PRAGMA table_info 的列名 */
  columns: string[];
  /** 其中名为归属键的列（按表内顺序） */
  keyColumns: string[];
  /** 带 ON DELETE CASCADE 外键的归属键列 → 父表 */
  cascadeParents: Map<string, string>;
}

/** 表名 → 表结构（按表名升序，报错顺序稳定） */
type Schema = Map<string, TableSchema>;

interface UnclaimedColumn {
  table: string;
  column: string;
}

const tmpRoot = path.join(os.tmpdir(), `ap-ws-teardown-audit-${Date.now()}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ─── 读 schema ───────────────────────────────────────────────────────────────

function readSchema(db: Db): Schema {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>;
  const schema: Schema = new Map();
  for (const { name } of tables) {
    const columns = (db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    const foreignKeys = db.prepare(`PRAGMA foreign_key_list("${name}")`).all() as Array<{
      table: string;
      from: string;
      on_delete: string;
    }>;
    const cascadeParents = new Map<string, string>();
    for (const fk of foreignKeys) {
      if (OWNERSHIP_KEY_COLUMNS.has(fk.from) && fk.on_delete.toUpperCase() === 'CASCADE') {
        cascadeParents.set(fk.from, fk.table);
      }
    }
    schema.set(name, {
      columns,
      keyColumns: columns.filter((column) => OWNERSHIP_KEY_COLUMNS.has(column)),
      cascadeParents,
    });
  }
  return schema;
}

/** 这一列是否带 ON DELETE CASCADE 外键（「无级联」= 没有） */
function hasCascadeForeignKey(schema: Schema, table: string, column: string): boolean {
  return schema.get(table)?.cascadeParents.has(column) ?? false;
}

/** 清单条目登记的全部列（三类登记都在内） */
function registeredColumns(entry: OwnedTable): Array<{ column: string; kind: ClaimKind }> {
  return [
    ...entry.ownerColumns.map(({ column }) => ({ column, kind: 'ownerColumns' as const })),
    ...(entry.attribution ?? []).map(({ column }) => ({ column, kind: 'attribution' as const })),
    ...(entry.extraOrphan ?? []).map(({ column }) => ({ column, kind: 'extraOrphan' as const })),
  ];
}

// ─── 判定：三个方向各一个收集函数（返回违规，空数组 = 通过）─────────────────────

/**
 * 级联可达的表（最小不动点）。没有归属键列的表一开始就在集合里——它们不问，作父表时视为可达。
 */
function cascadeReachableTables(schema: Schema): Set<string> {
  const listedTables = new Set(OWNED_ROWS.map((entry) => entry.table));
  const reachable = new Set<string>();
  for (const [table, info] of schema) {
    if (info.keyColumns.length === 0) reachable.add(table);
  }
  const parentSettled = (parent: string): boolean =>
    reachable.has(parent) || listedTables.has(parent) || ROOT_PARENT_TABLES.has(parent);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [table, info] of schema) {
      if (reachable.has(table)) continue;
      const settled = info.keyColumns.every((column) => {
        const parent = info.cascadeParents.get(column);
        return parent !== undefined && parentSettled(parent);
      });
      if (settled) {
        reachable.add(table);
        grew = true;
      }
    }
  }
  return reachable;
}

/** 正向：不可达的表里，没被清单认领的无级联归属键列 */
function unclaimedKeyColumns(schema: Schema): UnclaimedColumn[] {
  const reachable = cascadeReachableTables(schema);
  const claims = new Map<string, Set<string>>();
  for (const entry of OWNED_ROWS) {
    const columns = claims.get(entry.table) ?? new Set<string>();
    for (const { column } of registeredColumns(entry)) columns.add(column);
    claims.set(entry.table, columns);
  }
  const unclaimed: UnclaimedColumn[] = [];
  for (const [table, info] of schema) {
    if (info.keyColumns.length === 0 || reachable.has(table)) continue;
    const claimed = claims.get(table) ?? new Set<string>();
    for (const column of info.keyColumns) {
      if (!info.cascadeParents.has(column) && !claimed.has(column)) unclaimed.push({ table, column });
    }
  }
  return unclaimed;
}

/** 未认领的归属键列的说明：两条出路都写明（设计 Review Focus 5） */
function describeUnclaimed({ table, column }: UnclaimedColumn): string {
  return (
    `${table}.${column}：带归属键却没有 ON DELETE CASCADE 外键，也没被拆除清单认领——` +
    '出路一：给这一列加 ON DELETE CASCADE 外键，让它随父行级联消失；' +
    '出路二：在 storage/workspace-teardown.ts 的 OWNED_ROWS 里给这张表登记，把这一列列进 ' +
    'ownerColumns / attribution / extraOrphan 三者之一，并补上拆除语句'
  );
}

/** 反向：清单过期——登记的表 / 列已不在，或所属键 / 附加判据列已经有了级联外键 */
function staleRegistryEntries(schema: Schema): string[] {
  const violations: string[] = [];
  for (const entry of OWNED_ROWS) {
    const info = schema.get(entry.table);
    if (!info) {
      violations.push(`${entry.table}：登记在 OWNED_ROWS 里，但 schema 里已经没有这张表（清单过期——删掉这一条登记）`);
      continue;
    }
    for (const { column, kind } of registeredColumns(entry)) {
      const label = CLAIM_KIND_LABEL[kind];
      if (!info.columns.includes(column)) {
        violations.push(
          `${entry.table}.${column}：登记为${label}，但表里已经没有这一列（清单过期——删掉这一列的登记，或跟着改名）`,
        );
        continue;
      }
      // 归属标注列只查存在（R-3）；所属键与附加判据列必须仍然无级联
      if (kind !== 'attribution' && info.cascadeParents.has(column)) {
        violations.push(
          `${entry.table}.${column}：登记为${label}，但它已经有 ON DELETE CASCADE 外键` +
            '（清单过期——从 OWNED_ROWS 里删掉这一列的登记；若只是「这条账属于谁」的标注，改登记到 attribution）',
        );
      }
    }
  }
  return violations;
}

/** 派生索引：登记的索引表要在 schema 里，主表要在清单里 */
function staleDerivedIndexes(schema: Schema): string[] {
  const listedTables = new Set(OWNED_ROWS.map((entry) => entry.table));
  const violations: string[] = [];
  for (const { table, contentTable } of DERIVED_INDEXES) {
    if (!schema.has(table)) {
      violations.push(`${table}：登记在 DERIVED_INDEXES 里，但 schema 里已经没有这张表`);
    }
    if (!listedTables.has(contentTable)) {
      violations.push(`${table}：登记在 DERIVED_INDEXES 里，主表 ${contentTable} 却不在 OWNED_ROWS 里`);
    }
  }
  return violations;
}

/** 判定函数：三个方向都过才通过；有违规就抛 Error，逐条列出 */
function auditOwnedRows(db: Db): void {
  const schema = readSchema(db);
  // 库没跑迁移时 schema 里连 workspaces 都没有——不拦的话，反向检查会报出一串「清单过期——删掉这一条
  // 登记」，把人引向删清单；这里直接点明真实原因
  if (!schema.has('workspaces')) {
    throw new Error('归属审计：schema 里没有 workspaces 表——库没有跑迁移？');
  }
  const violations = [
    ...unclaimedKeyColumns(schema).map(describeUnclaimed),
    ...staleRegistryEntries(schema),
    ...staleDerivedIndexes(schema),
  ];
  if (violations.length > 0) {
    throw new Error(
      [
        `归属审计未通过，共 ${violations.length} 处（设计 §5.6；拆除清单在 storage/workspace-teardown.ts）：`,
        ...violations.map((violation) => `  - ${violation}`),
      ].join('\n'),
    );
  }
}

// ─── 用例 ──────────────────────────────────────────────────────────────────

describe('storage/workspace-teardown-audit', () => {
  it('无级联的归属键列全部被显式认领（所属键 / 归属标注 / 附加孤儿判据）', () => {
    // 判定不是空转（一）：库没跑迁移时审计直接点明原因，不报成一串误导人的「清单过期」
    const empty = new Database(':memory:');
    expect(() => auditOwnedRows(empty)).toThrow(/没有 workspaces 表/);
    empty.close();

    const schema = readSchema(getDb());

    // 判定不是空转（二）：用真实表钉住「级联可达」的每一种依据，以及 NO ACTION（有外键、无级联）与
    // CASCADE 的判别——级联谓词或 PRAGMA 读错时这里先红，不会悄悄漏掉 memories / session_groups
    // 这两张 bug 本尊，也不会变成「一张表都问不到」的假绿
    const reachable = cascadeReachableTables(schema);
    expect(reachable.has('workspaces'), '没有归属键列的表不问，作父表时视为可达').toBe(true);
    expect(reachable.has('sessions'), '父表是根 workspaces：sessions.workspace_id → workspaces').toBe(true);
    expect(reachable.has('task_runs'), '父表自己级联可达（传递）：task_runs.task_id → tasks → workspaces').toBe(true);
    expect(
      reachable.has('message_events'),
      '父表在清单里：message_events.message_id → messages（messages 自己不可达，靠显式拆除）',
    ).toBe(true);
    expect(
      reachable.has('human_requests'),
      '多把归属键列都带级联才算可达：human_requests 的 session_id 与 task_id',
    ).toBe(true);
    expect(reachable.has('memories'), '只有一部分归属键列带级联 = 不可达（memories.workspace_id 是 NO ACTION）').toBe(
      false,
    );
    expect(
      reachable.has('session_groups'),
      '有外键但无级联 = 不可达（session_groups.workspace_id 是 NO ACTION）',
    ).toBe(false);
    expect(reachable.has('messages'), '没有外键 = 不可达（messages）').toBe(false);

    expect(unclaimedKeyColumns(schema)).toEqual([]);
  });

  it('清单里的表与列在 schema 里仍然存在；所属键与附加判据列仍然无级联（防清单过期）', () => {
    const db = getDb();
    const schema = readSchema(db);

    // 逐项断言：每张登记的表在、每个登记的列在；所属键与附加判据列无级联，归属标注列只查存在（R-3）
    for (const entry of OWNED_ROWS) {
      const info = schema.get(entry.table);
      expect(info, `OWNED_ROWS 登记的表 ${entry.table} 应当还在 schema 里`).toBeDefined();
      if (!info) continue;
      for (const { column, kind } of registeredColumns(entry)) {
        const label = `OWNED_ROWS 的 ${entry.table}.${column}（${CLAIM_KIND_LABEL[kind]}）`;
        expect(info.columns, `${label} 应当还在表里`).toContain(column);
        if (kind === 'attribution') continue;
        expect(hasCascadeForeignKey(schema, entry.table, column), `${label} 必须仍然无级联`).toBe(false);
      }
    }
    // 执行期修订 R-3 的真实样本：memories.session_id 带 ON DELETE CASCADE 外键，登记为归属标注是对的——
    // 「必须仍然无级联」只查所属键与附加判据，归属标注列只查存在
    expect(hasCascadeForeignKey(schema, 'memories', 'session_id')).toBe(true);
    expect(staleRegistryEntries(schema)).toEqual([]);

    // 清单过期的三种形态：只动 schema、不动清单，各自让审计抛错并点名；还原后不再红。
    // 样本取 hub_group_bindings——没有表引用它，也没有索引与触发器，DROP / CREATE 不牵连别的表
    const table = 'hub_group_bindings';
    const originalDdl = (
      db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string }
    ).sql;
    const staleShapes = [
      {
        shape: '表已不在',
        ddl: null,
        violation: /hub_group_bindings：登记在 OWNED_ROWS 里，但 schema 里已经没有这张表/,
      },
      {
        shape: '登记的列已不在',
        ddl:
          'CREATE TABLE hub_group_bindings (group_id TEXT PRIMARY KEY, ws TEXT NOT NULL, updated_at INTEGER NOT NULL)',
        violation: /hub_group_bindings\.workspace_id：登记为所属键，但表里已经没有这一列/,
      },
      {
        shape: '所属键有了级联外键',
        ddl:
          'CREATE TABLE hub_group_bindings (group_id TEXT PRIMARY KEY, ' +
          'workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, updated_at INTEGER NOT NULL)',
        violation: /hub_group_bindings\.workspace_id：登记为所属键，但它已经有 ON DELETE CASCADE 外键/,
      },
    ];
    for (const { shape, ddl, violation } of staleShapes) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
      if (ddl) db.exec(ddl);
      expect(() => auditOwnedRows(db), shape).toThrow(violation);
      db.exec(`DROP TABLE IF EXISTS ${table}`);
      db.exec(originalDdl);
      expect(staleRegistryEntries(readSchema(db)), `${shape}：还原之后`).toEqual([]);
    }
  });

  it('派生索引 memories_fts 存在，主表在清单里', () => {
    const db = getDb();
    const schema = readSchema(db);
    const listedTables = new Set(OWNED_ROWS.map((entry) => entry.table));

    expect(schema.has('memories_fts'), '派生索引 memories_fts 应当在 schema 里').toBe(true);
    for (const { table, contentTable } of DERIVED_INDEXES) {
      expect(schema.has(table), `派生索引 ${table} 应当在 schema 里`).toBe(true);
      expect(
        listedTables.has(contentTable),
        `派生索引 ${table} 的主表 ${contentTable} 应当在 OWNED_ROWS 里`,
      ).toBe(true);
    }
    expect(staleDerivedIndexes(schema)).toEqual([]);

    // 派生索引从 schema 里消失 → 审计抛错并点名
    db.exec('DROP TABLE memories_fts');
    expect(() => auditOwnedRows(db)).toThrow(
      /memories_fts：登记在 DERIVED_INDEXES 里，但 schema 里已经没有这张表/,
    );
  });

  it('新增带 workspace_id 却无级联的表 → 变红，报错给出两条出路', () => {
    const db = getDb();
    // 前提：真实 schema 过得了完整审计——下面变红只可能是因为新表
    expect(() => auditOwnedRows(db)).not.toThrow();

    getDb().exec('CREATE TABLE future_table (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)');
    expect(() => auditOwnedRows(getDb())).toThrow(/future_table\.workspace_id[\s\S]*ON DELETE CASCADE[\s\S]*OWNED_ROWS/);
    // 变红的只有这一处：未认领清单里恰好是它，另外两个方向没有新增违规
    expect(unclaimedKeyColumns(readSchema(db))).toEqual([{ table: 'future_table', column: 'workspace_id' }]);
    expect(staleRegistryEntries(readSchema(db))).toEqual([]);
    expect(staleDerivedIndexes(readSchema(db))).toEqual([]);

    // 对照一：没有归属键列的全局表不问
    db.exec('DROP TABLE future_table');
    db.exec('CREATE TABLE future_global (id TEXT PRIMARY KEY, note TEXT NOT NULL)');
    expect(() => auditOwnedRows(db)).not.toThrow();

    // 对照二（出路一走得通）：同一张表带上 ON DELETE CASCADE 外键之后级联可达，不必登记
    db.exec('DROP TABLE future_global');
    db.exec(
      'CREATE TABLE future_table (id TEXT PRIMARY KEY, ' +
        'workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE)',
    );
    expect(() => auditOwnedRows(db)).not.toThrow();
    expect(unclaimedKeyColumns(readSchema(db))).toEqual([]);
  });
});
