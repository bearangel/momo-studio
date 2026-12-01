// electron/tests/agent/spawn-helpers-team-scope.test.ts
//
// 团队作用域装配（2026-12-01 团队作用域设计 §5.1 / §5.2）：
//   - buildSpawnOpts 带 teamId：叠加团队附加能力层——团队层是最后的并集，成员
//     removed 不否决团队层（D1）；opts.teamId 随 AGENT_CONFIG 定型
//   - buildSpawnOpts 不带 teamId：基础作用域行为与既有完全一致（零增量）
//   - buildDispatchSnapshot 按会话团队归属过滤：teamId=null 只看无团会话，
//     否则只看挂该团的会话——派发注入条件与 subAgents 随作用域收窄
//
// 夹具参照 tests/agent/spawn-helpers-skills.test.ts（provider / 模型窗口解析 /
// 技能目录的依赖已解决）+ tests/agent/team-capabilities.test.ts（skill_definitions /
// mcp_definitions 行让团队 ref 可解析）。团队能力走真实 createTeam + addTeamCapability
// （momo-test-rules：业务链路用真实实现，不 mock DB）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { addMember, saveAgentDefinition } from '../../src/main/agent/crud';
import { createTeam } from '../../src/main/agent/team';
import { addTeamCapability } from '../../src/main/agent/team-capabilities';
import { setAssignmentDeltas } from '../../src/main/agent/assignment-capabilities';
import { buildSpawnOpts, buildDispatchSnapshot } from '../../src/main/agent/spawn-helpers';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import type { AgentDefinition } from '../../src/main/agent/types';

const tmpRoot = path.join(os.tmpdir(), `ap-spawn-team-scope-${Date.now()}-${process.pid}`);

let leaderId = '';
let memberBId = '';
let memberCId = '';
let teamId = '';

function makeDef(defId: string, slug: string): AgentDefinition {
  return {
    id: defId,
    name: slug,
    slug,
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: 'p',
    defaultTools: [],
    defaultMcps: [],
    defaultSkills: [],
    source: 'custom',
    description: 'd',
    iconEmoji: '🤖',
    workspaceId: null,
    modelProviderId: 'pid',
    modelName: 'm',
  };
}

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();

  const db = getDb();
  db.prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default)
     VALUES ('pid', 'Test', 'https://api.test.com', 'provider.pid.api_key', null, 0)`,
  ).run();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws1', 'WS一', '', '/tmp', 0, '@owner:s', '📁')`,
  ).run();
  for (const [defId, slug] of [['def1', 'a'], ['def2', 'b'], ['def3', 'c']] as const) {
    saveAgentDefinition(makeDef(defId, slug));
  }
  leaderId = (await addMember('ws1', 'def1', 'agent-lead-x')).instanceId;
  memberBId = (await addMember('ws1', 'def2', 'agent-b-x')).instanceId;
  memberCId = (await addMember('ws1', 'def3', 'agent-c-x')).instanceId;
  teamId = createTeam('ws1', '山海小队', '⛰️', [leaderId, memberBId], leaderId).id;

  // 让团队 ref 可解析（addTeamCapability 的校验读源）：
  // 技能已安装（listInstalled 读 skill_definitions）、MCP 已注册（listRegistered 读 mcp_definitions）
  db.prepare(
    `INSERT INTO skill_definitions (id, name, slug, version, description, cache_path)
     VALUES ('sk1', 'Code Review', 'code-review', '1.0.0', '代码审查', '/tmp/skills/code-review')`,
  ).run();
  db.prepare(
    `INSERT INTO mcp_definitions (id, name, version, transport, command)
     VALUES ('mcp1', 'github', '1.0.0', 'stdio', 'npx')`,
  ).run();
  addTeamCapability(teamId, 'mcp', 'github');
  addTeamCapability(teamId, 'skill', 'code-review');
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 被测成员 = 队长实例；teamId 传 undefined = 不带该字段（基础作用域调用形态） */
function buildOpts(
  input?: { teamId?: string | null; withRemovedMcpDelta?: boolean; withRemovedSkillDelta?: boolean },
) {
  if (input?.withRemovedMcpDelta) {
    // 成员 delta：removedMcps 含 github（Layer 3 全量替换写入）
    setAssignmentDeltas(leaderId, {
      addedTools: [],
      removedTools: [],
      addedMcps: [],
      removedMcps: ['github'],
      addedSkills: [],
      removedSkills: [],
      addedPluginTools: [],
      removedPluginTools: [],
    });
  }
  if (input?.withRemovedSkillDelta) {
    // 成员 delta：removedSkills 含 code-review（Layer 3 全量替换写入）
    setAssignmentDeltas(leaderId, {
      addedTools: [],
      removedTools: [],
      addedMcps: [],
      removedMcps: [],
      addedSkills: [],
      removedSkills: ['code-review'],
      addedPluginTools: [],
      removedPluginTools: [],
    });
  }
  return buildSpawnOpts({
    instanceId: leaderId,
    agentUserId: 'agent-lead-x',
    workspaceId: 'ws1',
    workspaceDir: '/tmp',
    def: makeDef('def1', 'a'),
    role: 'standalone',
    llmApiKey: 'k',
    ...(input && 'teamId' in input ? { teamId: input.teamId } : {}),
  });
}

describe('buildSpawnOpts × 团队能力层（§5.1 / D1）', () => {
  it('带 teamId：团队 MCP 与技能进入工具面，opts.teamId 定型', async () => {
    const opts = await buildOpts({ teamId });
    expect(opts.mcpNames).toContain('github');
    expect(opts.skills?.map((s) => s.slug)).toContain('code-review');
    expect(opts.teamId).toBe(teamId);
  });

  it('不传 teamId：基础作用域零变化（无团队 MCP / 技能，teamId=null）', async () => {
    const opts = await buildOpts();
    expect(opts.mcpNames).not.toContain('github');
    expect(opts.skills?.map((s) => s.slug)).not.toContain('code-review');
    expect(opts.teamId).toBeNull();
  });

  it('D1：成员 removedMcps 不否决团队层——带 teamId 仍含 github，不带则剔除', async () => {
    const withTeam = await buildOpts({ teamId, withRemovedMcpDelta: true });
    expect(withTeam.mcpNames).toContain('github');
    expect(withTeam.skills?.map((s) => s.slug)).toContain('code-review');

    const withoutTeam = await buildOpts({ withRemovedMcpDelta: true });
    expect(withoutTeam.mcpNames).not.toContain('github');
  });

  it('D1 正向锁（skills 同款）：成员 removedSkills 不否决团队层——带 teamId 仍含 code-review，不带则剔除', async () => {
    const withTeam = await buildOpts({ teamId, withRemovedSkillDelta: true });
    expect(withTeam.skills?.map((s) => s.slug)).toContain('code-review');
    expect(withTeam.mcpNames).toContain('github');

    const withoutTeam = await buildOpts({ withRemovedSkillDelta: true });
    expect(withoutTeam.skills?.map((s) => s.slug)).not.toContain('code-review');
  });
});

describe('buildDispatchSnapshot 按作用域过滤（§5.2）', () => {
  it('teamId=null 只看无团会话；teamId=团队 只看挂团会话；isLeader 两边都为 true', () => {
    // 两个会话的第二成员不同（无团 = B，挂团 = C），使「subAgents 只含对应
    // 会话的成员」成为有区分度的断言——同员两会话会因按实例去重而恒等
    const sBase = insertSession({ workspaceId: 'ws1', title: '无团会话' });
    addSessionMember(sBase.id, leaderId, true);
    addSessionMember(sBase.id, memberBId, false);
    const sTeam = insertSession({ workspaceId: 'ws1', title: '挂团会话', teamId });
    addSessionMember(sTeam.id, leaderId, true);
    addSessionMember(sTeam.id, memberCId, false);

    const base = buildDispatchSnapshot('ws1', leaderId, null);
    expect(base.isLeader).toBe(true);
    expect(base.subAgents.map((s) => s.assignmentId)).toEqual([memberBId]);

    const team = buildDispatchSnapshot('ws1', leaderId, teamId);
    expect(team.isLeader).toBe(true);
    expect(team.subAgents.map((s) => s.assignmentId)).toEqual([memberCId]);
  });

  it('只存在挂团会话时，teamId=null 的 isLeader 为 false（过滤不回落全量）', () => {
    const sTeam = insertSession({ workspaceId: 'ws1', title: '挂团会话', teamId });
    addSessionMember(sTeam.id, leaderId, true);
    addSessionMember(sTeam.id, memberCId, false);

    const base = buildDispatchSnapshot('ws1', leaderId, null);
    expect(base.isLeader).toBe(false);
    expect(base.subAgents).toEqual([]);

    const team = buildDispatchSnapshot('ws1', leaderId, teamId);
    expect(team.isLeader).toBe(true);
    expect(team.subAgents.map((s) => s.assignmentId)).toEqual([memberCId]);
  });
});
