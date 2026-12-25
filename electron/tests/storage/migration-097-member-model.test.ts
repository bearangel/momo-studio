// electron/tests/storage/migration-097-member-model.test.ts
//
// 迁移 097 专项（成员级模型配置与会话临时模型，spec
// docs/specs/2026-12-15-member-session-model-override-design.md §4 / §5.4）。锁什么：
//   - 097 已注册进 MIGRATIONS：链升序且无重复（末位哨兵已随迁移 099 移交）
//   - workspace_agent_members 加四列：model_provider_id / model_name / thinking_json
//     （成员级配置，NULL = 跟随定义）+ api_key_override_provider_id（覆盖密钥所属供应商）；
//     存量成员四列读出 NULL
//   - 存量回填只做一件事：有覆盖密钥（api_key_override = 1）的成员绑定到其定义当前的
//     供应商；定义没有模型、或成员没有覆盖密钥的保持 NULL；成员的三列配置不因此被填；
//     子查询按表限定取列——agent_definitions 日后多出同名列也不改义
//   - session_model_overrides 新表（一行 = 「这个会话里，这个成员用这个模型」）：
//     主键 (session_id, instance_id)、两个外键 ON DELETE CASCADE（删成员 / 删会话都清行）
// 夹具：内存库 applyUpTo 96（096 终态结构）后用裸 SQL 种存量形态行，再手动执行 097
// 断言升级结果（范式同 migration-089 / 094 / 096）。foreign_keys=ON（与 db.ts 一致）
// ——先种 workspaces 父行。
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import type { Database as DB } from 'better-sqlite3';
import { loadMigrations } from '../../src/main/storage/migrations';

/** 097 给 workspace_agent_members 加的四列 */
const NEW_MEMBER_COLUMNS = [
  'model_provider_id',
  'model_name',
  'thinking_json',
  'api_key_override_provider_id',
] as const;

interface MemberModelRow {
  model_provider_id: string | null;
  model_name: string | null;
  thinking_json: string | null;
  api_key_override_provider_id: string | null;
  api_key_override: number;
}

function applyUpTo(db: DB, version: number): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  const mark = db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)');
  for (const mig of loadMigrations()) {
    if (mig.version > version) break;
    db.exec(mig.sql);
    mark.run(mig.version);
  }
}

/** 097 的迁移 SQL：经 runner 同一份清单取（未注册即红，报错指名） */
function migration97Sql(): string {
  const mig = loadMigrations().find((x) => x.version === 97);
  if (!mig) throw new Error('migration 097 未注册进 MIGRATIONS 数组');
  return mig.sql;
}

function columnsOf(db: DB, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

/** 096 终态库（未跑 097）：内存库 + FK 父行种子（workspaces 'ws1'），返回原始句柄供手动 exec */
function openDbAt096(): DB {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyUpTo(db, 96);
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws1', 'WS', '', '/tmp/ws1', 0, '@owner:s', '📁')`,
  ).run();
  return db;
}

/** 种一个定义；modelProviderId 传 null = 定义没有模型（agent_definitions.model_provider_id 可空） */
function seedDefinition(db: DB, defId: string, modelProviderId: string | null): void {
  db.prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_provider_id, model_name)
     VALUES (?, ?, ?, '1', 'p', ?, 'm')`,
  ).run(defId, defId.toUpperCase(), defId, modelProviderId);
}

/** 种一个成员；apiKeyOverride = 迁移前「有没有覆盖密钥」的那一位 */
function seedMember(db: DB, instanceId: string, defId: string, apiKeyOverride: boolean): void {
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, api_key_override)
     VALUES (?, 'ws1', ?, ?, ?)`,
  ).run(instanceId, defId, `agent-${instanceId}`, apiKeyOverride ? 1 : 0);
}

function readMember(db: DB, instanceId: string): MemberModelRow {
  const row = db
    .prepare(
      `SELECT model_provider_id, model_name, thinking_json, api_key_override_provider_id, api_key_override
       FROM workspace_agent_members WHERE instance_id = ?`,
    )
    .get(instanceId);
  if (!row) throw new Error(`成员行不存在: ${instanceId}`);
  return row as MemberModelRow;
}

function seedSession(db: DB, sessionId: string): void {
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at, session_type)
     VALUES (?, 'ws1', '测试会话', 0, 'chat', 1, 1, 'quick')`,
  ).run(sessionId);
}

function insertOverride(db: DB, sessionId: string, instanceId: string): void {
  db.prepare(
    `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name, thinking_json)
     VALUES (?, ?, 'prov-b', 'model-b', NULL)`,
  ).run(sessionId, instanceId);
}

function countOverrides(db: DB): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM session_model_overrides').get() as { n: number }).n;
}

describe('migration 097 —— 成员模型配置列、密钥归属列与会话临时模型表', () => {
  it('097 注册在 MIGRATIONS，链升序且无重复（末位哨兵随 099 落地移交）', () => {
    const versions = loadMigrations().map((m) => m.version);
    expect(versions.at(-1)).toBe(99); // 末位哨兵随迁移 099（Momo 看板任务修改 / 取消工具回填）落地移交
    // 版本唯一性（重复注册会让 runner 静默跳过第二条，属契约破坏）
    expect(new Set(versions).size).toBe(versions.length);
    // 版本有序（runner 依赖升序执行）
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
  });

  it('三列存在且存量行为 NULL（含密钥归属列共四列）', () => {
    const db = openDbAt096();
    try {
      seedDefinition(db, 'def-a', 'prov-a');
      seedMember(db, 'm-a', 'def-a', false);
      // 鉴别力前置：096 终态确实没有这四列——「跑 097 后才有」不是空转
      const before = columnsOf(db, 'workspace_agent_members');
      for (const col of NEW_MEMBER_COLUMNS) expect(before).not.toContain(col);

      db.exec(migration97Sql()); // 097 up

      const after = columnsOf(db, 'workspace_agent_members');
      for (const col of NEW_MEMBER_COLUMNS) expect(after).toContain(col);
      // 存量成员：升级后跟随定义（四列全 NULL），行为与迁移前一致
      expect(readMember(db, 'm-a')).toEqual({
        model_provider_id: null,
        model_name: null,
        thinking_json: null,
        api_key_override_provider_id: null,
        api_key_override: 0,
      });
    } finally {
      db.close();
    }
  });

  it('有覆盖密钥的存量成员回填到定义的供应商', () => {
    const db = openDbAt096();
    try {
      seedDefinition(db, 'def-a', 'prov-a');
      seedMember(db, 'm-a', 'def-a', true);

      db.exec(migration97Sql());

      // 只回填密钥归属列：覆盖位不动，成员的模型三列仍是 NULL（继续跟随定义，
      // 不把定义当前的供应商 / 模型抄成成员配置）
      expect(readMember(db, 'm-a')).toEqual({
        model_provider_id: null,
        model_name: null,
        thinking_json: null,
        api_key_override_provider_id: 'prov-a',
        api_key_override: 1,
      });
    } finally {
      db.close();
    }
  });

  it('定义没有模型的存量成员保持 NULL', () => {
    const db = openDbAt096();
    try {
      seedDefinition(db, 'def-none', null);
      seedMember(db, 'm-none', 'def-none', true);

      db.exec(migration97Sql());

      // 回填不到供应商：按「不生效」处理（§5.4），不是空串也不是占位值
      expect(readMember(db, 'm-none').api_key_override_provider_id).toBeNull();
    } finally {
      db.close();
    }
  });

  it('没有覆盖密钥的成员不回填（定义有供应商也不绑定）', () => {
    const db = openDbAt096();
    try {
      seedDefinition(db, 'def-a', 'prov-a');
      seedMember(db, 'm-nokey', 'def-a', false);

      db.exec(migration97Sql());

      expect(readMember(db, 'm-nokey').api_key_override_provider_id).toBeNull();
    } finally {
      db.close();
    }
  });

  it('回填按表限定取列：agent_definitions 将来多出同名列 agent_definition_id 也不改义', () => {
    const db = openDbAt096();
    try {
      seedDefinition(db, 'def-a', 'prov-a');
      seedDefinition(db, 'def-other', 'prov-b');
      seedMember(db, 'm-a', 'def-a', true);
      // 模拟日后某条迁移给 agent_definitions 也加了一列 agent_definition_id（值指向另一个定义）：
      // 回填子查询若不带表限定，agent_definition_id 会被解析成内层表的这一列
      db.prepare(`ALTER TABLE agent_definitions ADD COLUMN agent_definition_id TEXT`).run();
      db.prepare(`UPDATE agent_definitions SET agent_definition_id = 'def-other'`).run();

      db.exec(migration97Sql());

      // 仍按成员行的 agent_definition_id 找定义：绑定到 def-a 的供应商，不是 def-other 的
      expect(readMember(db, 'm-a').api_key_override_provider_id).toBe('prov-a');
    } finally {
      db.close();
    }
  });

  it('新表结构：主键 (session_id, instance_id) 与两个级联外键；外键拒未知会话 / 成员', () => {
    const db = openDbAt096();
    try {
      seedDefinition(db, 'def-a', 'prov-a');
      seedMember(db, 'm-a', 'def-a', false);
      db.exec(migration97Sql());
      seedSession(db, 's-a');

      const cols = db.prepare('PRAGMA table_info(session_model_overrides)').all() as Array<{
        name: string;
        pk: number;
      }>;
      expect(cols.map((c) => c.name)).toEqual([
        'session_id',
        'instance_id',
        'model_provider_id',
        'model_name',
        'thinking_json',
        'updated_at',
      ]);
      expect(cols.filter((c) => c.pk > 0).map((c) => c.name)).toEqual(['session_id', 'instance_id']);

      const fks = (
        db.prepare('PRAGMA foreign_key_list(session_model_overrides)').all() as Array<{
          table: string;
          from: string;
          on_delete: string;
        }>
      )
        .map((f) => `${f.from} → ${f.table} ON DELETE ${f.on_delete}`)
        .sort();
      expect(fks).toEqual([
        'instance_id → workspace_agent_members ON DELETE CASCADE',
        'session_id → sessions ON DELETE CASCADE',
      ]);

      expect(() => insertOverride(db, 's-nope', 'm-a')).toThrow();
      expect(() => insertOverride(db, 's-a', 'm-nope')).toThrow();
      expect(countOverrides(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('新表存在且级联清理', () => {
    const db = openDbAt096();
    try {
      seedDefinition(db, 'def-a', 'prov-a');
      seedMember(db, 'm-a', 'def-a', false);
      db.exec(migration97Sql());
      seedSession(db, 's-a');
      insertOverride(db, 's-a', 'm-a');
      expect(countOverrides(db)).toBe(1);

      // 删成员行 → 该行消失
      db.prepare("DELETE FROM workspace_agent_members WHERE instance_id = 'm-a'").run();
      expect(countOverrides(db)).toBe(0);

      // 删会话行 → 该行消失
      seedMember(db, 'm-a', 'def-a', false);
      insertOverride(db, 's-a', 'm-a');
      expect(countOverrides(db)).toBe(1);
      db.prepare("DELETE FROM sessions WHERE id = 's-a'").run();
      expect(countOverrides(db)).toBe(0);
    } finally {
      db.close();
    }
  });
});
