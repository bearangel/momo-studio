// electron/tests/agent/runtime-scope.test.ts
//
// 运行时作用域（2026-12-01 团队作用域设计 §4.1 / §5.2）：
//   - runtimeKey / parseRuntimeKey：键形状单点派生与反解（基础作用域键 = instanceId 本身，
//     团队作用域键 = `${instanceId}@${teamId}`）
//   - isTeamRuntimeKey / sameScope：键形状判定与作用域相等
//   - scopeForSession / teamIdForSession：作用域唯一来源是会话（sessions.team_id）；
//     会话不存在 / 空串 → null（调用方 warn 放弃，不得回落 base）
//
// DB 夹具沿用仓库模式（参考 tests/storage/team-capabilities-migration.test.ts）：
// 真实迁移链 + 裸 SQL 插 workspace / 定义 / 成员 / 团队 / 会话（挂团 + 无团各一）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  baseScope,
  isTeamRuntimeKey,
  parseRuntimeKey,
  runtimeKey,
  sameScope,
  scopeForSession,
  teamIdForSession,
} from '../../src/main/agent/runtime-scope';

const tmpRoot = path.join(os.tmpdir(), `ap-runtime-scope-${Date.now()}-${process.pid}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();

  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws1', 'WS一', '', '/tmp', 0, '@owner:s', '📁')`,
  ).run();
  db.prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name)
     VALUES ('def1', 'A', 'a', '1', 'p', 'm')`,
  ).run();
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES ('m1', 'ws1', 'def1', 'agent-m1', 0)`,
  ).run();
  db.prepare(
    `INSERT INTO teams (id, workspace_id, name, icon_emoji, leader_instance_id)
     VALUES ('team-1', 'ws1', '山海小队', '⛰️', 'm1')`,
  ).run();
  db.prepare(
    `INSERT INTO team_members (team_id, instance_id, added_at) VALUES ('team-1', 'm1', 1)`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, settings_json, created_at, updated_at, session_type, team_id)
     VALUES ('s-team', 'ws1', '挂团会话', 0, 'chat', NULL, 1, 1, 'collab', 'team-1')`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, settings_json, created_at, updated_at, session_type, team_id)
     VALUES ('s-base', 'ws1', '无团会话', 0, 'chat', NULL, 1, 1, 'collab', NULL)`,
  ).run();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('runtimeKey / parseRuntimeKey（键形状单点派生）', () => {
  it('基础作用域键 = instanceId 本身；团队作用域键 = instanceId@teamId', () => {
    expect(runtimeKey(baseScope('m1'))).toBe('m1');
    expect(runtimeKey({ instanceId: 'm1', teamId: 't1' })).toBe('m1@t1');
  });

  it('parseRuntimeKey 正反解；空串 / @ 开头 / @ 结尾 → null', () => {
    expect(parseRuntimeKey('m1')).toEqual({ instanceId: 'm1', teamId: null });
    expect(parseRuntimeKey('m1@t1')).toEqual({ instanceId: 'm1', teamId: 't1' });
    expect(parseRuntimeKey('')).toBeNull();
    expect(parseRuntimeKey('@t1')).toBeNull();
    expect(parseRuntimeKey('m1@')).toBeNull();
    // 反解 → 键 → 反解 往返稳定
    expect(parseRuntimeKey(runtimeKey({ instanceId: 'm9', teamId: 't9' }))).toEqual({
      instanceId: 'm9',
      teamId: 't9',
    });
  });

  it('isTeamRuntimeKey：含 @ 即团队作用域键', () => {
    expect(isTeamRuntimeKey('m1@t1')).toBe(true);
    expect(isTeamRuntimeKey('m1')).toBe(false);
  });

  it('sameScope：instanceId 与 teamId 都相等才相等', () => {
    expect(sameScope(baseScope('m1'), { instanceId: 'm1', teamId: null })).toBe(true);
    expect(sameScope(baseScope('m1'), { instanceId: 'm1', teamId: 't1' })).toBe(false);
    expect(sameScope({ instanceId: 'm1', teamId: 't1' }, { instanceId: 'm2', teamId: 't1' })).toBe(false);
  });
});

describe('scopeForSession（作用域唯一来源是会话）', () => {
  it('挂团会话 → 团队作用域；无团会话 → 基础作用域', () => {
    expect(scopeForSession('s-team', 'm1')).toEqual({ instanceId: 'm1', teamId: 'team-1' });
    expect(scopeForSession('s-base', 'm1')).toEqual({ instanceId: 'm1', teamId: null });
  });

  it('会话不存在 / 空串 → null（不得回落 base）', () => {
    expect(scopeForSession('s-nope', 'm1')).toBeNull();
    expect(scopeForSession('', 'm1')).toBeNull();
  });

  it('teamIdForSession：挂团 → 团队 id；无团 / 不存在 / 空串 → null', () => {
    expect(teamIdForSession('s-team')).toBe('team-1');
    expect(teamIdForSession('s-base')).toBeNull();
    expect(teamIdForSession('s-nope')).toBeNull();
    expect(teamIdForSession('')).toBeNull();
  });
});

describe('sessions 表缺失守卫（库未初始化的静默，先例 runtime-roles.ts）', () => {
  it('sessions 表不存在 → scopeForSession 视为基础作用域（静默，不炸 no such table）', () => {
    // 另开一个没跑迁移的库（只有 getDb()，无 sessions 表）——一批 router / 工具
    // 测试不跑迁移，首次解析作用域不得炸「no such table: sessions」
    closeDb();
    const bareRoot = path.join(os.tmpdir(), `ap-runtime-scope-bare-${Date.now()}-${process.pid}`);
    fs.mkdirSync(bareRoot, { recursive: true });
    process.env.AP_USER_DATA_DIR = bareRoot;
    try {
      expect(scopeForSession('any', 'm1')).toEqual({ instanceId: 'm1', teamId: null });
      expect(teamIdForSession('any')).toBeNull();
    } finally {
      closeDb();
      fs.rmSync(bareRoot, { recursive: true, force: true });
      // 恢复环境（评审 Minor 5）：AP_USER_DATA_DIR 还指着已删的裸库目录，
      // 不清掉的话后续追加的用例会在裸库上静默跑
      delete process.env.AP_USER_DATA_DIR;
    }
  });

  it('表在但无 team_id 列（真实读库故障）→ scopeForSession 为 null 且 stderr 恰留痕一次（含 sessionId）', () => {
    // 守卫的两条分支必须分开锁：表不存在 = 没跑迁移的测试库 → 静默基础作用域；
    // 表在但 schema 不符（SELECT 报 no such column）= 真实读库故障 → stderr 单行
    // 留痕（含 sessionId 与错误消息）后按「会话不存在」处理（null，调用方放弃、
    // 不静默回落 base）——先例 tests/agent/runtime-roles-db-fault.test.ts
    closeDb();
    const faultRoot = path.join(os.tmpdir(), `ap-runtime-scope-fault-${Date.now()}-${process.pid}`);
    fs.mkdirSync(faultRoot, { recursive: true });
    process.env.AP_USER_DATA_DIR = faultRoot;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      getDb().prepare('CREATE TABLE sessions (id TEXT PRIMARY KEY)').run();
      expect(scopeForSession('any', 'm1')).toBeNull();
      expect(stderrSpy).toHaveBeenCalledTimes(1);
      const line = String(stderrSpy.mock.calls[0]![0]);
      expect(line).toContain('any'); // sessionId 在留痕行里
      expect(line).toContain('no such column');
    } finally {
      stderrSpy.mockRestore();
      closeDb();
      fs.rmSync(faultRoot, { recursive: true, force: true });
      delete process.env.AP_USER_DATA_DIR;
    }
  });
});
