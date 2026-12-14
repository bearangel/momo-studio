// electron/tests/storage/team-capabilities-migration.test.ts
//
// 迁移 094 专项（团队附加能力 + 会话团队归属，2026-12-01 团队作用域设计 §6）：
//   - 094 已注册进 MIGRATIONS（version=94；末位哨兵随迁移 096 model_providers.stream_idle_timeout_sec 落地移交）
//   - 新表 team_capabilities 与 sessions.team_id 列存在
//   - FK 兜底：未知 team 的 capability 写入被拒
//   - CHECK 兜底：capability_type 只接受 skill / mcp
//   - ON DELETE CASCADE：删团队连能力一起清
//   - ON DELETE SET NULL：删团队后会话回落基础作用域（team_id = NULL）
//
// 夹具用裸 SQL 造（不依赖 team.ts / repo 的服务层），被测对象就是迁移产出的 schema。
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import type { Database as DB } from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMigrations } from '../../src/main/storage/migrations';

function migration94(): { version: number; sql: string } {
  const mig = loadMigrations().find((x) => x.version === 94);
  if (!mig) throw new Error('migration 094 未注册进 MIGRATIONS 数组');
  return { version: mig.version, sql: mig.sql };
}

function openTempDb(): { db: DB; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-mig094-'));
  const db = new Database(path.join(dir, 't.db'));
  db.pragma('foreign_keys = ON');
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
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

/** 最小 FK 链夹具：workspace → 定义 ×2 → 成员 ×2 → 团队（leader=成员1） */
function seedTeam(db: DB): void {
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws1', 'WS一', '', '/tmp', 0, '@owner:s', '📁')`,
  ).run();
  for (const [defId, slug] of [['def1', 'a'], ['def2', 'b']] as const) {
    db.prepare(
      `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name)
       VALUES (?, ?, ?, '1', 'p', 'm')`,
    ).run(defId, defId.toUpperCase(), slug);
    db.prepare(
      `INSERT INTO workspace_agent_members
         (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
       VALUES (?, 'ws1', ?, ?, 1)`,
    ).run(`m-${defId}`, defId, `agent-${defId}`);
  }
  db.prepare(
    `INSERT INTO teams (id, workspace_id, name, icon_emoji, leader_instance_id)
     VALUES ('team-1', 'ws1', '山海小队', '⛰️', 'm-def1')`,
  ).run();
  db.prepare(
    `INSERT INTO team_members (team_id, instance_id, added_at) VALUES ('team-1', 'm-def1', 1), ('team-1', 'm-def2', 2)`,
  ).run();
}

function seedSession(db: DB, teamId: string | null): void {
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, settings_json, created_at, updated_at, session_type, team_id)
     VALUES ('s1', 'ws1', '测试会话', 0, 'chat', NULL, 1, 1, 'collab', ?)`,
  ).run(teamId);
}

describe('迁移 094 — 团队附加能力与会话团队归属', () => {
  it('已注册（末位哨兵随迁移 096 移交）', () => {
    const all = loadMigrations().map((m) => m.version);
    expect(all[all.length - 1]).toBe(96); // 末位哨兵随迁移 096（model_providers.stream_idle_timeout_sec）落地移交
    expect(migration94().sql).toContain('team_capabilities');
  });

  it('建出 team_capabilities 表与 sessions.team_id 列', () => {
    const { db, cleanup } = openTempDb();
    try {
      applyUpTo(db, 94);
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='team_capabilities'")
        .get() as { name: string } | undefined;
      expect(table?.name).toBe('team_capabilities');
      const cols = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'team_id')).toBe(true);
      const capCols = db.prepare('PRAGMA table_info(team_capabilities)').all() as Array<{ name: string }>;
      expect(capCols.map((c) => c.name)).toEqual([
        'team_id',
        'capability_type',
        'capability_ref',
        'added_at',
      ]);
    } finally {
      cleanup();
    }
  });

  it('未知团队写入被 FK 拒绝', () => {
    const { db, cleanup } = openTempDb();
    try {
      applyUpTo(db, 94);
      seedTeam(db);
      expect(() =>
        db
          .prepare(
            `INSERT INTO team_capabilities (team_id, capability_type, capability_ref, added_at)
             VALUES ('team-nope', 'skill', 'code-review', 1)`,
          )
          .run(),
      ).toThrow();
    } finally {
      cleanup();
    }
  });

  it('capability_type 只接受 skill / mcp', () => {
    const { db, cleanup } = openTempDb();
    try {
      applyUpTo(db, 94);
      seedTeam(db);
      expect(() =>
        db
          .prepare(
            `INSERT INTO team_capabilities (team_id, capability_type, capability_ref, added_at)
             VALUES ('team-1', 'tool', 'read_file', 1)`,
          )
          .run(),
      ).toThrow();
    } finally {
      cleanup();
    }
  });

  it('删团队：能力级联清空、会话 team_id 置 NULL', () => {
    const { db, cleanup } = openTempDb();
    try {
      applyUpTo(db, 94);
      seedTeam(db);
      seedSession(db, 'team-1');
      db.prepare(
        `INSERT INTO team_capabilities (team_id, capability_type, capability_ref, added_at)
         VALUES ('team-1', 'skill', 'code-review', 1), ('team-1', 'mcp', 'github', 2)`,
      ).run();

      db.prepare("DELETE FROM teams WHERE id = 'team-1'").run();

      const caps = db.prepare('SELECT COUNT(*) AS n FROM team_capabilities').get() as { n: number };
      expect(caps.n).toBe(0);
      const session = db.prepare("SELECT team_id FROM sessions WHERE id = 's1'").get() as {
        team_id: string | null;
      };
      expect(session.team_id).toBeNull();
    } finally {
      cleanup();
    }
  });
});
