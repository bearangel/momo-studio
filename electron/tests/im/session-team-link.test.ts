// electron/tests/im/session-team-link.test.ts
//
// 会话团队归属（2026-12-01 团队作用域设计 §6.2）：锁四个建会话路径与一个任务继承路径：
//   - createCollabSession(team)   → team_id = 团队
//   - createCollabSession(agent)  → NULL
//   - createCollabSession(members)→ NULL（临时组队不挂团队）
//   - createQuick                 → NULL
//   - startTask(targetTeamId)     → 执行会话 team_id = 团队
//   - create_task 在挂团会话里建任务 → 任务行继承 source_session_id；普通会话不继承
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import { addMember } from '../../src/main/agent/crud';
import { createTeam } from '../../src/main/agent/team';
import {
  createCollabSession,
  createQuickSession,
  getSessionsForWorkspace,
} from '../../src/main/im/session-ops';
import { deleteTeam } from '../../src/main/agent/team';
import { getSession, listSessionsWithGroup } from '../../src/main/storage/sessions/repo';
import { insertTaskWithRelations } from '../../src/main/task/relations';
import { startTask } from '../../src/main/task/starter';
import { createTask } from '../../src/main/agent/tools/task-tools';
import { setDefaultAgent } from '../../src/main/workspace/crud';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const tmpRoot = path.join(os.tmpdir(), `ap-session-team-${Date.now()}`);

let leaderId = '';
let memberId = '';
let teamId = '';

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();

  const { getDb } = await import('../../src/main/storage/db');
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws1', 'WS一', '', ?, 0, '@owner:s', '📁')`,
  ).run(tmpRoot);
  for (const [defId, slug] of [['def1', 'a'], ['def2', 'b']] as const) {
    db.prepare(
      `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name)
       VALUES (?, ?, ?, '1', 'p', 'm')`,
    ).run(defId, defId.toUpperCase(), slug);
  }
  leaderId = (await addMember('ws1', 'def1', 'agent-leader-x')).instanceId;
  memberId = (await addMember('ws1', 'def2', 'agent-member-x')).instanceId;
  teamId = createTeam('ws1', '山海小队', '⛰️', [leaderId, memberId], leaderId).id;
  setDefaultAgent('ws1', leaderId);
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('会话团队归属', () => {
  it('从团队建协作会话 → team_id = 团队', () => {
    const s = createCollabSession('ws1', '项目A', { type: 'team', teamId });
    expect(getSession(s.id)!.teamId).toBe(teamId);
  });

  it('单 agent 协作会话 → team_id 为 NULL', () => {
    const s = createCollabSession('ws1', '单人', { type: 'agent', instanceId: leaderId });
    expect(getSession(s.id)!.teamId).toBeNull();
  });

  it('临时组队会话 → team_id 为 NULL', () => {
    const s = createCollabSession('ws1', '临时', {
      type: 'members',
      instanceIds: [leaderId, memberId],
      leaderInstanceId: leaderId,
    });
    expect(getSession(s.id)!.teamId).toBeNull();
  });

  it('快速会话 → team_id 为 NULL', () => {
    const s = createQuickSession('ws1');
    expect(getSession(s.id)!.teamId).toBeNull();
  });

  it('团队目标的任务 → 执行会话 team_id = 团队', async () => {
    const task = insertTaskWithRelations(
      {
        workspaceId: 'ws1',
        title: '项目A 首页',
        creatorUserId: 'owner',
        status: 'assigned',
        targetTeamId: teamId,
      },
      {},
    );
    const started = await startTask(task.id);
    expect(getSession(started.executionSessionId)!.teamId).toBe(teamId);
  });

  it('挂团会话里建的任务 + createNewRoom 启动 → fork 的新执行会话继承团队（M-6）', async () => {
    // createNewRoom 分支（冲突 fork）此前不带 teamId——fork 出的执行会话丢团队
    // 作用域，能力面与来源会话不一致。锁：来源会话挂团 → 新执行会话挂同一团队。
    const teamSession = createCollabSession('ws1', '项目A', { type: 'team', teamId });
    const task = await createTask({
      workspaceId: 'ws1',
      title: 'Fork 的活',
      creatorUserId: 'owner',
      sourceSessionId: teamSession.id,
      assigneeAgentId: leaderId,
    });
    expect(task.status).toBe('assigned');

    const started = await startTask(task.id, { createNewRoom: true });
    expect(started.createdNewRoom).toBe(true);
    expect(started.executionSessionId).not.toBe(teamSession.id);
    expect(getSession(started.executionSessionId)!.teamId).toBe(teamId);
  });

  it('挂团会话里建的任务继承 source_session_id；普通会话不继承', async () => {
    const teamSession = createCollabSession('ws1', '项目A', { type: 'team', teamId });
    const fromTeam = await createTask({
      workspaceId: 'ws1',
      title: '团队里的活',
      creatorUserId: 'owner',
      sourceSessionId: teamSession.id,
    });
    expect(fromTeam.sourceSessionId).toBe(teamSession.id);

    const soloSession = createCollabSession('ws1', '单人', { type: 'agent', instanceId: leaderId });
    const fromSolo = await createTask({
      workspaceId: 'ws1',
      title: '普通会话里的活',
      creatorUserId: 'owner',
      sourceSessionId: soloSession.id,
    });
    expect(fromSolo.sourceSessionId).toBeNull();
  });

  it('摘要透传：挂团会话 teamId / teamName 正确；无团会话两者为 null', () => {
    // 2026-12-01 团队作用域设计 §8：协作会话头部显示所属团队——摘要带团队字段
    const teamSession = createCollabSession('ws1', '项目A', { type: 'team', teamId });
    const soloSession = createCollabSession('ws1', '单人', { type: 'agent', instanceId: leaderId });
    const summaries = getSessionsForWorkspace('ws1');
    const teamRow = summaries.find((s) => s.id === teamSession.id)!;
    expect(teamRow.teamId).toBe(teamId);
    expect(teamRow.teamName).toBe('山海小队');
    const soloRow = summaries.find((s) => s.id === soloSession.id)!;
    expect(soloRow.teamId).toBeNull();
    expect(soloRow.teamName).toBeNull();
  });

  it('列表摘要 teamName 来自 JOIN（T5 / M-11）：挂团 = 团队名；团队解散后 = null', async () => {
    // 锁数据面：teamName 一次 JOIN 随行返回，不再逐会话点查 teams。
    const teamSession = createCollabSession('ws1', '项目A', { type: 'team', teamId });

    // repo 层断言（评审 Minor 3，给 JOIN 改动以区分度）：teamName 由
    // listSessionsWithGroup 产出——改前该属性不存在，此断言红
    expect(
      listSessionsWithGroup('ws1').find((s) => s.id === teamSession.id)!.teamName,
    ).toBe('山海小队');
    expect(
      getSessionsForWorkspace('ws1').find((s) => s.id === teamSession.id)!.teamName,
    ).toBe('山海小队');

    // 列表路径不再逐会话点查 teams：spy db.prepare——负向（零点查 SQL）+ 正向
    //（T6 评审补充：确实看到了 JOIN teams 的那条 SQL，防「查询被改成不取团队名
    // 而负向断言照样绿」的空洞）
    const { getDb } = await import('../../src/main/storage/db');
    const prepareSpy = vi.spyOn(getDb(), 'prepare');
    getSessionsForWorkspace('ws1');
    const pointLookups = prepareSpy.mock.calls.filter(
      ([sql]) => typeof sql === 'string' && sql.includes('FROM teams WHERE id = ?'),
    );
    expect(pointLookups).toHaveLength(0);
    const joinLookups = prepareSpy.mock.calls.filter(
      ([sql]) => typeof sql === 'string' && sql.includes('JOIN teams'),
    );
    expect(joinLookups.length).toBeGreaterThanOrEqual(1);
    prepareSpy.mockRestore();

    // 团队解散：sessions.team_id FK SET NULL → 摘要里 teamId / teamName 一同回落 null
    deleteTeam(teamId);
    const row = getSessionsForWorkspace('ws1').find((s) => s.id === teamSession.id)!;
    expect(row.teamId).toBeNull();
    expect(row.teamName).toBeNull();
  });
});
