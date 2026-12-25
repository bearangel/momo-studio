// electron/tests/task/targets.test.ts
//
// task/targets.ts 的 taskTargetError 单测（2026-12-24 agent 修改与取消看板任务 Task 2）。
// 判据按序：assignee 须是本空间成员 → 团队存在 → 会话存在且属本工作空间 → 三目标全空。
// 隔离模式与 target-columns.test.ts 相同：tmp 目录 + AP_USER_DATA_DIR + closeDb。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { taskTargetError, type TaskTargetColumns } from '../../src/main/task/targets';
import { createTeam } from '../../src/main/agent/team';
import { insertSession } from '../../src/main/storage/sessions/repo';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-task-targets-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

function seedAgentDef(id: string): void {
  getDb()
    .prepare(
      `INSERT INTO agent_definitions (id, slug, name, version, system_prompt, model_name)
       VALUES (?, ?, ?, '1', 'p', 'm')`,
    )
    .run(id, id, id);
}

function seedMember(instanceId: string, workspaceId: string, defId: string): void {
  getDb()
    .prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, ?, ?, ?)`,
    )
    .run(instanceId, workspaceId, defId, `@${instanceId}:s`);
}

function base(over: Partial<TaskTargetColumns> = {}): TaskTargetColumns {
  return {
    workspaceId: 'ws1',
    assigneeAgentId: null,
    targetTeamId: null,
    targetSessionId: null,
    ...over,
  };
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`).run(
    'ws1',
    'Test1',
    '/tmp',
    '@owner:home',
  );
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`).run(
    'ws2',
    'Test2',
    '/tmp',
    '@owner:home',
  );
  seedAgentDef('def1');
  seedAgentDef('def2');
  // 同 ws 同 def 唯一（idx_wam_unique）→ 同空间两名成员各用一份定义
  seedMember('inst1', 'ws1', 'def1');
  seedMember('inst1b', 'ws1', 'def2');
  // 别的空间成员（同 def1 允许：唯一键是 workspace_id + agent_definition_id）
  seedMember('inst2', 'ws2', 'def1');
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('taskTargetError（executor 与 agent 入口共用）', () => {
  it('本空间成员 / 存在的团队 / 本空间会话 → null', () => {
    // 本空间成员（assignee 分支命中即返回 null）
    expect(taskTargetError(base({ assigneeAgentId: 'inst1' }))).toBeNull();
    // 存在的团队
    const team = createTeam('ws1', '测试团队', '', ['inst1', 'inst1b'], 'inst1');
    expect(taskTargetError(base({ targetTeamId: team.id }))).toBeNull();
    // 本空间会话
    const session = insertSession({ workspaceId: 'ws1', title: '本空间会话' });
    expect(taskTargetError(base({ targetSessionId: session.id }))).toBeNull();
  });

  it('agent 不在本空间 → 文案以「指派 agent 已不在工作空间: 」开头', () => {
    // 别的空间的成员：不在 ws1
    const otherWs = taskTargetError(base({ assigneeAgentId: 'inst2' }));
    expect(otherWs).not.toBeNull();
    expect(otherWs!.startsWith('指派 agent 已不在工作空间: ')).toBe(true);
    // 完全不存在 + 截断（id.slice(0, 12) 照旧）
    const missingId = 'missing-agent-instance-xxxx';
    expect(taskTargetError(base({ assigneeAgentId: missingId }))).toBe(
      `指派 agent 已不在工作空间: ${missingId.slice(0, 12)}`,
    );
  });

  it('团队不存在 → 文案以「目标团队已解散: 」开头', () => {
    const msg = taskTargetError(base({ targetTeamId: 'no-such-team-123456' }));
    expect(msg).not.toBeNull();
    expect(msg!.startsWith('目标团队已解散: ')).toBe(true);
    // 截断照旧
    expect(msg).toBe('目标团队已解散: no-such-team');
  });

  it('团队存在但属于别的空间 → 文案以「目标团队不属于本工作空间: 」开头（assigned 通过也不提前返回）', () => {
    const foreignTeamId = 'foreign-team-1234567890';
    getDb()
      .prepare(
        `INSERT INTO teams (id, workspace_id, name, leader_instance_id) VALUES (?, 'ws2', ?, 'inst2')`,
      )
      .run(foreignTeamId, '别的空间团队');
    const msg = taskTargetError(base({ targetTeamId: foreignTeamId }));
    expect(msg).not.toBeNull();
    expect(msg!.startsWith('目标团队不属于本工作空间: ')).toBe(true);
    expect(msg).toBe(`目标团队不属于本工作空间: ${foreignTeamId.slice(0, 12)}`);
    // assignee 合法时仍继续校验其余目标列（不提前 return null）
    expect(taskTargetError(base({ assigneeAgentId: 'inst1', targetTeamId: foreignTeamId }))).toBe(
      `目标团队不属于本工作空间: ${foreignTeamId.slice(0, 12)}`,
    );
  });

  it('会话不存在 → 文案以「目标会话不存在: 」开头', () => {
    const msg = taskTargetError(base({ targetSessionId: 'no-such-session-abcdef' }));
    expect(msg).not.toBeNull();
    expect(msg!.startsWith('目标会话不存在: ')).toBe(true);
    expect(msg).toBe('目标会话不存在: no-such-sess');
  });

  it('会话在别的空间 → 文案以「目标会话不属于本工作空间: 」开头（新增判据）', () => {
    const foreign = insertSession({ workspaceId: 'ws2', title: '别的空间会话' });
    const msg = taskTargetError(base({ targetSessionId: foreign.id }));
    expect(msg).not.toBeNull();
    expect(msg!.startsWith('目标会话不属于本工作空间: ')).toBe(true);
    expect(msg).toBe(`目标会话不属于本工作空间: ${foreign.id.slice(0, 12)}`);
  });

  it('三目标全空 → 「任务无委派目标，无法自动执行」', () => {
    expect(taskTargetError(base())).toBe('任务无委派目标，无法自动执行');
  });
});
