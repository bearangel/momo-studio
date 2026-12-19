// electron/tests/storage/workspace-teardown-audit.test.ts
//
// 归属审计锁（设计 docs/specs/2026-12-19-workspace-delete-teardown-design.md §5.6，目标 G8）。
//
// 为什么需要它：这次「工作空间删不掉」的成因，是迁移后的真实 schema 里两条指向 workspaces 的外键
// 没有 ON DELETE CASCADE、另有一批表根本没有外键——新表漏挂级联、删除又不知道。本锁在跑完迁移的
// 真实 schema 上逐列核对（PRAGMA table_info + foreign_key_list）：凡是带归属键的表，要么级联可达，
// 要么登记在拆除清单（storage/workspace-teardown.ts 的 OWNED_ROWS）里并认领它每个无级联的归属键列，
// 否则变红。
//
// ─── 判定规则（设计 §5.6 字面；Task 3 评审后控制者裁定按字面加固）────────────────
//
//   归属键列 = 名为 workspace_id / session_id / task_id / message_id / depends_on_task_id 的列。
//   表「级联可达」= 每个归属键列都有 ON DELETE CASCADE 外键，且父表〔级联可达 / 在清单里 /
//     是 workspaces、sessions、tasks〕。workspaces、sessions、tasks 是根（作父表时不再往上追）；
//     父表也可以是 OWNED_ROWS 里的表（message_events.message_id → messages）。
//     实现成最小不动点，不给任何表打底：没有归属键列的表不问，也不算「已定的父表」——归属键列
//     级联到一张全局表上，行不会随工作空间 / 会话的删除消失，不算级联可达；环上的表同理。
//   无归属键列的表（全局表）不问。
//   其余（不可达）的表必须登记在 OWNED_ROWS（表级违规），且它的每个无级联归属键列都要被显式
//     认领（列级违规）——出现在该表 OWNED_ROWS 条目的 ownerColumns（所属键）/ attribution
//     （归属标注）/ extraOrphan（附加孤儿判据）之一。
//   反向（防清单过期）：清单里的表与列在 schema 里必须仍然存在；ownerColumns 与 extraOrphan 的列
//     必须仍然无级联（加了级联之后没移除清单也红；不限于归属键名——登记的是什么列就查什么列）；
//     attribution 列只查存在（执行期修订 R-3——memories.session_id 登记为归属标注而它带
//     ON DELETE CASCADE 外键：登记它是为了写明「索引必须先于删会话行清掉」，不是因为它无级联）。
//   派生索引：DERIVED_INDEXES 里的表在 schema 里存在、主表在 OWNED_ROWS 里。
//
// 表级与列级违规的报错都写明两条出路：给归属键列加 ON DELETE CASCADE 外键 / 登记进 OWNED_ROWS
// 并补拆除语句（表已经登记、只差某一列时，出路二说的是「补登记这一列」）。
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
  /** 带 ON DELETE CASCADE 外键的归属键列 → 父表（级联可达与列级认领判定用） */
  cascadeParents: Map<string, string>;
  /** 表里所有带 ON DELETE CASCADE 外键的列 → 父表，不限列名（反向检查用：登记的列不限于归属键名） */
  cascadeForeignKeys: Map<string, string>;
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
    const cascadeForeignKeys = new Map<string, string>();
    for (const fk of foreignKeys) {
      if (fk.on_delete.toUpperCase() !== 'CASCADE') continue;
      cascadeForeignKeys.set(fk.from, fk.table);
      if (OWNERSHIP_KEY_COLUMNS.has(fk.from)) cascadeParents.set(fk.from, fk.table);
    }
    schema.set(name, {
      columns,
      keyColumns: columns.filter((column) => OWNERSHIP_KEY_COLUMNS.has(column)),
      cascadeParents,
      cascadeForeignKeys,
    });
  }
  return schema;
}

/** 这一列（不限列名）是否带 ON DELETE CASCADE 外键（「无级联」= 没有） */
function hasCascadeForeignKey(schema: Schema, table: string, column: string): boolean {
  return schema.get(table)?.cascadeForeignKeys.has(column) ?? false;
}

/** 清单条目登记的全部列（三类登记都在内） */
function registeredColumns(entry: OwnedTable): Array<{ column: string; kind: ClaimKind }> {
  return [
    ...entry.ownerColumns.map(({ column }) => ({ column, kind: 'ownerColumns' as const })),
    ...(entry.attribution ?? []).map(({ column }) => ({ column, kind: 'attribution' as const })),
    ...(entry.extraOrphan ?? []).map(({ column }) => ({ column, kind: 'extraOrphan' as const })),
  ];
}

/** 清单里的表名集合 */
function listedTables(registry: readonly OwnedTable[] = OWNED_ROWS): Set<string> {
  return new Set(registry.map((entry) => entry.table));
}

// ─── 判定：三个方向的收集函数（返回违规，空数组 = 通过）─────────────────────────

/**
 * 级联可达的表（最小不动点，不给任何表打底）。没有归属键列的表不问，也不算已定的父表——
 * 它们作父表时只有根（workspaces）那一款算数。
 */
function cascadeReachableTables(schema: Schema, listed: ReadonlySet<string> = listedTables()): Set<string> {
  const reachable = new Set<string>();
  const parentSettled = (parent: string): boolean =>
    reachable.has(parent) || listed.has(parent) || ROOT_PARENT_TABLES.has(parent);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [table, info] of schema) {
      // 没有归属键列的表不问，也不进可达集合：空集合上的 every 是恒真的，不能让它把全局表带进来
      if (reachable.has(table) || info.keyColumns.length === 0) continue;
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

/** 正向·表级：有归属键列、不可达、又没登记在 OWNED_ROWS 的表（设计 §5.6「其余的表必须登记」） */
function unregisteredUnreachableTables(schema: Schema): string[] {
  const listed = listedTables();
  const reachable = cascadeReachableTables(schema, listed);
  const unregistered: string[] = [];
  for (const [table, info] of schema) {
    if (info.keyColumns.length > 0 && !reachable.has(table) && !listed.has(table)) unregistered.push(table);
  }
  return unregistered;
}

/** 正向·列级：不可达的表里，没被清单认领的无级联归属键列 */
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

/** 两条出路（表级与列级违规共用；第 4 条用例按「出路一 / 出路二」逐条上锁） */
function twoWaysOut(cascadeOn: string, register: string): string {
  return `出路一：给${cascadeOn}加 ON DELETE CASCADE 外键，让它随父行级联消失；出路二：${register}`;
}

/** 表级违规的说明 */
function describeUnregistered(table: string): string {
  return (
    `${table}：有归属键列却不级联可达，也没登记在 OWNED_ROWS——` +
    twoWaysOut(
      '它的每个归属键列',
      '在 storage/workspace-teardown.ts 的 OWNED_ROWS 里给这张表登记并补上拆除语句' +
        '（无级联的归属键列列进 ownerColumns / attribution / extraOrphan 三者之一）',
    )
  );
}

/** 列级违规的说明：表已经登记、只差这一列时，出路二说的是「补登记这一列」 */
function describeUnclaimed({ table, column }: UnclaimedColumn): string {
  const register = listedTables().has(table)
    ? '在 storage/workspace-teardown.ts 的 OWNED_ROWS 里给这张表补登记这一列' +
      '（列进 ownerColumns / attribution / extraOrphan 三者之一）；新增的是所属键就同步补拆除语句'
    : '在 storage/workspace-teardown.ts 的 OWNED_ROWS 里给这张表登记，把这一列列进 ' +
      'ownerColumns / attribution / extraOrphan 三者之一，并补上拆除语句';
  return `${table}.${column}：带归属键却没有 ON DELETE CASCADE 外键，也没被拆除清单认领——${twoWaysOut('这一列', register)}`;
}

/** 反向：清单过期——登记的表 / 列已不在，或所属键 / 附加判据列已经有了级联外键（不限列名） */
function staleRegistryEntries(schema: Schema, registry: readonly OwnedTable[] = OWNED_ROWS): string[] {
  const violations: string[] = [];
  for (const entry of registry) {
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
      if (kind !== 'attribution' && info.cascadeForeignKeys.has(column)) {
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
  const listed = listedTables();
  const violations: string[] = [];
  for (const { table, contentTable } of DERIVED_INDEXES) {
    if (!schema.has(table)) {
      violations.push(`${table}：登记在 DERIVED_INDEXES 里，但 schema 里已经没有这张表`);
    }
    if (!listed.has(contentTable)) {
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
    ...unregisteredUnreachableTables(schema).map(describeUnregistered),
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
    expect(reachable.has('workspaces'), '没有归属键列的表不问，也不进可达集合（作父表靠根那一款）').toBe(false);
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

    // 表级：不可达的表都登记了；列级：无级联的归属键列都被认领了
    expect(unregisteredUnreachableTables(schema)).toEqual([]);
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

    // 已登记的表新增一把无级联归属键列：只报列级，出路二说的是「补登记这一列」（表早就登记过了）
    db.exec(`DROP TABLE ${table}`);
    db.exec(
      `CREATE TABLE ${table} (group_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, updated_at INTEGER NOT NULL, ` +
        'task_id TEXT)',
    );
    const withExtraKey = readSchema(db);
    expect(unregisteredUnreachableTables(withExtraKey).includes(table), '表已登记：不报表级').toBe(false);
    expect(unclaimedKeyColumns(withExtraKey)).toContainEqual({ table, column: 'task_id' });
    expect(() => auditOwnedRows(db)).toThrow(/hub_group_bindings\.task_id：[^\n]*出路二：[^\n]*补登记这一列/);
    db.exec(`DROP TABLE ${table}`);
    db.exec(originalDdl);

    // 登记的列不限于归属键名（extraOrphan 的类型允许任意列名）——非归属键名的登记列有了级联外键，
    // 反向检查同样要看得见。表和外键用真实 DDL 造；登记条目造不出来（真实清单里登记的都是归属键列，
    // auditOwnedRows 只认真实清单），所以把一条临时登记显式传给收集函数
    db.exec(
      'CREATE TABLE future_reg (id TEXT PRIMARY KEY, ' +
        'ws_ref TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, ' +
        'task_ref TEXT REFERENCES tasks(id) ON DELETE CASCADE)',
    );
    expect(
      staleRegistryEntries(readSchema(db), [
        {
          table: 'future_reg',
          ownerColumns: [{ column: 'ws_ref', owner: 'workspace' }],
          extraOrphan: [{ column: 'task_ref', owner: 'task' }],
        },
      ]),
    ).toEqual([
      expect.stringMatching(/^future_reg\.ws_ref：登记为所属键，但它已经有 ON DELETE CASCADE 外键/),
      expect.stringMatching(/^future_reg\.task_ref：登记为附加判据，但它已经有 ON DELETE CASCADE 外键/),
    ]);
  });

  it('派生索引 memories_fts 存在，主表在清单里', () => {
    const db = getDb();
    const schema = readSchema(db);
    const listed = listedTables();

    expect(schema.has('memories_fts'), '派生索引 memories_fts 应当在 schema 里').toBe(true);
    for (const { table, contentTable } of DERIVED_INDEXES) {
      expect(schema.has(table), `派生索引 ${table} 应当在 schema 里`).toBe(true);
      expect(listed.has(contentTable), `派生索引 ${table} 的主表 ${contentTable} 应当在 OWNED_ROWS 里`).toBe(
        true,
      );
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

    // 两条出路逐条上锁：问题陈述里本来就有 ON DELETE CASCADE、报错头里就有 OWNED_ROWS，
    // 只认这两个词等于哪条出路都没锁——所以要求「出路一」之后还有 ON DELETE CASCADE、
    // 「出路二」之后还有 OWNED_ROWS 与拆除语句，并且都落在点名的那一条违规里（不跨行）
    const bothWaysOutOn = (subject: string): RegExp =>
      new RegExp(`${subject}：[^\\n]*出路一[^\\n]*ON DELETE CASCADE[^\\n]*出路二[^\\n]*OWNED_ROWS[^\\n]*拆除语句`);

    getDb().exec('CREATE TABLE future_table (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)');
    expect(() => auditOwnedRows(getDb())).toThrow(bothWaysOutOn('future_table\\.workspace_id'));
    expect(() => auditOwnedRows(getDb())).toThrow(bothWaysOutOn('future_table'));
    // 变红的只有这一张表：表级（没登记）一条 + 列级（workspace_id 没认领）一条，另两个方向没有新增违规
    expect(unregisteredUnreachableTables(readSchema(db))).toEqual(['future_table']);
    expect(unclaimedKeyColumns(readSchema(db))).toEqual([{ table: 'future_table', column: 'workspace_id' }]);
    expect(staleRegistryEntries(readSchema(db))).toEqual([]);
    expect(staleDerivedIndexes(readSchema(db))).toEqual([]);

    // 对照一：没有归属键列的全局表不问
    db.exec('DROP TABLE future_table');
    db.exec('CREATE TABLE future_global (id TEXT PRIMARY KEY, note TEXT NOT NULL)');
    expect(() => auditOwnedRows(db)).not.toThrow();

    // 对照二（形态一）：级联要落到「有人管」的父表上才算数——级联到没有归属键列的全局表，
    // future_table 的行不会随工作空间删除消失：照样不可达、照样必须登记；workspace_id 自己有级联
    // 外键，不报列级
    db.exec(
      'CREATE TABLE future_table (id TEXT PRIMARY KEY, ' +
        'workspace_id TEXT NOT NULL REFERENCES future_global(id) ON DELETE CASCADE)',
    );
    expect(unregisteredUnreachableTables(readSchema(db))).toEqual(['future_table']);
    expect(unclaimedKeyColumns(readSchema(db))).toEqual([]);
    expect(() => auditOwnedRows(db)).toThrow(bothWaysOutOn('future_table'));

    // 对照二（形态二）：级联到的父表自己不可达（没登记、不是根）——子表跟着不可达，两张表都要登记；
    // 父表补上级联之后整条链随之可达
    db.exec('DROP TABLE future_table');
    db.exec('CREATE TABLE future_parent (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)');
    const childDdl =
      'CREATE TABLE future_child (id TEXT PRIMARY KEY, ' +
      'session_id TEXT NOT NULL REFERENCES future_parent(id) ON DELETE CASCADE)';
    db.exec(childDdl);
    expect(unregisteredUnreachableTables(readSchema(db))).toEqual(['future_child', 'future_parent']);
    expect(unclaimedKeyColumns(readSchema(db))).toEqual([{ table: 'future_parent', column: 'workspace_id' }]);
    // future_child 的归属键列带级联外键、列级无从报起——只有表级这一条违规点名它
    expect(() => auditOwnedRows(db)).toThrow(bothWaysOutOn('future_child'));
    db.exec('DROP TABLE future_child');
    db.exec('DROP TABLE future_parent');
    db.exec(
      'CREATE TABLE future_parent (id TEXT PRIMARY KEY, ' +
        'workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE)',
    );
    db.exec(childDdl);
    expect(unregisteredUnreachableTables(readSchema(db)), '父表可达之后子表随之可达').toEqual([]);

    // 对照三（出路一走得通）：级联到根 workspaces 之后级联可达，不必登记
    db.exec('DROP TABLE future_child');
    db.exec('DROP TABLE future_parent');
    db.exec('DROP TABLE future_global');
    db.exec(
      'CREATE TABLE future_table (id TEXT PRIMARY KEY, ' +
        'workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE)',
    );
    expect(() => auditOwnedRows(db)).not.toThrow();
    expect(unregisteredUnreachableTables(readSchema(db))).toEqual([]);
  });
});
