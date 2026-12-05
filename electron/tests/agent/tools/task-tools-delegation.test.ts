// electron/tests/agent/tools/task-tools-delegation.test.ts
//
// 任务委派信息闭环回归锁（spec 2026-09-08）：
// agent 此前无工具发现可指派目标——create_task 留空指派落 draft 死局。
// 本文件锁 list_delegation_targets 的三类清单 / isSelf·isCurrent 标记 /
// workspace 收窄 / 空类目提示；文末另锁插件总闸的名单排除（计划 2026-12-05-plugin-master-switch-agents
// Task 7；设计 §3.3(c)）——不可用的插件智能体、队长不可用的团队不在「可指派」名单里。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../../src/main/storage/db';
import { TaskTools, type DelegationTargetList } from '../../../src/main/agent/tools/task-tools';
import { __setTodosForTest } from '../../../src/main/agent/tools/todo-tools';
import { saveAgentDefinition, addMember, generateAgentUserId } from '../../../src/main/agent/crud';
import { createTeam, removeTeamMember } from '../../../src/main/agent/team';
import type { AgentDefinition } from '../../../src/main/agent/types';
import type { ToolContext } from '../../../src/main/agent/tools/types';
import { setPluginEnabled } from '../../../src/main/plugin/registry';
import { AV, disablePluginIn, seedPluginAgentDef, seedMember } from '../../agent/availability-fixture';

/** 构造最小可用 AgentDefinition（模式取自 capabilities-rebuild.test.ts makeDef） */
function makeDef(id: string, name: string, description: string): AgentDefinition {
  return {
    id,
    name,
    slug: id,
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: 'p',
    defaultTools: [{ kind: 'builtin', ref: 'read_file' }],
    source: 'custom',
    description,
    iconEmoji: '🤖',
    defaultMcps: [],
    defaultSkills: [],
    workspaceId: null,
    modelProviderId: 'prov-1',
    modelName: 'gpt-4o',
  };
}

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-task-tools-delegation-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let REAL_WORKSPACE_ID = '';

function seedCtx(wsId: string, roomId: string): ToolContext {
  return {
    wsFs: {} as ToolContext['wsFs'],
    workspaceId: wsId,
    workspaceDir: '/tmp/ws',
    skillRegistry: {} as ToolContext['skillRegistry'],
    streamSessionId: 'ss-1',
    roomId,
    sendStreamChunk: () => undefined,
    permissionConfig: { allowedTools: [], deniedTools: [] },
    creatorUserId: '@real-owner:home',
  };
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  // 清空 todoStore——todoStore 是模块级单例，前序测试残留 user 挂靠会污染后续断言（spec §5.3 软门禁）
  __setTodosForTest('ss-1', []);
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  __setTodosForTest('ss-1', []);
});

describe('list_delegation_targets（委派信息闭环）', () => {
  const tools = new TaskTools();

  it('工具已注册且无必填参数（workspaceId 走 ctx 注入）', () => {
    const def = tools.getDefs().find((d) => d.name === 'list_delegation_targets');
    expect(def).toBeDefined();
    expect(def!.inputSchema.required ?? []).toHaveLength(0);
    expect(tools.handles('list_delegation_targets')).toBe(true);
  });

  it('返回三类清单：agents 带 name 与 isSelf、teams 带 leaderName、sessions 带 isCurrent 且按最近活跃排序截 20', async () => {
    const { createWorkspace } = await import('../../../src/main/workspace/crud');
    const { insertSession, addSessionMember } = await import('../../../src/main/storage/sessions/repo');

    const ws = await createWorkspace(
      { name: 'T', directoryPath: '/tmp/ws-delegation', description: '', iconEmoji: '📁' },
      '@real-owner:home',
    );
    REAL_WORKSPACE_ID = ws.id;

    saveAgentDefinition(makeDef('def-exec', '测试执行者', '测试用 agent'));
    saveAgentDefinition(makeDef('def-z-aux', '辅助者', '辅助用 agent'));
    // createTeam 强制 ≥2 唯一成员；断言要求 memberCount=1——加第二成员过校验后 removeTeamMember 踢出，team.members.length 落 1。
    // 命名 def-z-aux 而非 def-aux：listMembers 经 idx_wam_unique(workspace_id, agent_definition_id) 返回按 def id 字典序，
    // 让 def-exec 排在 def-z-aux 前，确保 agents[0] = 测试执行者。
    const member = await addMember(REAL_WORKSPACE_ID, 'def-exec', generateAgentUserId('test-executor'));
    const aux = await addMember(REAL_WORKSPACE_ID, 'def-z-aux', generateAgentUserId('test-aux'));
    const session = insertSession({ workspaceId: REAL_WORKSPACE_ID, title: '当前会话', kind: 'chat' });
    addSessionMember(session.id, member.instanceId);
    const team = createTeam(
      REAL_WORKSPACE_ID,
      '执行团队',
      '👥',
      [member.instanceId, aux.instanceId],
      member.instanceId,
    );
    removeTeamMember(team.id, aux.instanceId);

    const result = JSON.parse(await tools.execute('list_delegation_targets', {}, seedCtx(REAL_WORKSPACE_ID, session.id)));

    expect(result.agents).toHaveLength(2);
    expect(result.agents[0]).toMatchObject({ instanceId: member.instanceId, name: '测试执行者', description: '测试用 agent', isSelf: true });
    expect(result.teams).toHaveLength(1);
    expect(result.teams[0]).toMatchObject({ name: '执行团队', memberCount: 1, leaderName: '测试执行者' });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({ id: session.id, title: '当前会话', kind: 'chat', isCurrent: true });
    expect(result.notes).toHaveLength(0);
  });

  it('workspace 收窄：成员属于本 ws 才出现；空类目带提示', async () => {
    const { createWorkspace } = await import('../../../src/main/workspace/crud');
    const { insertSession } = await import('../../../src/main/storage/sessions/repo');

    const wsA = await createWorkspace(
      { name: 'A', directoryPath: '/tmp/ws-a', description: '', iconEmoji: '📁' },
      '@real-owner:home',
    );
    saveAgentDefinition(makeDef('def-a', 'A 的成员', ''));
    await addMember(wsA.id, 'def-a', generateAgentUserId('ws-a-member'));

    // 在另一个 workspace 视角查询：agents 应为空 + 有提示
    const wsB = await createWorkspace(
      { name: 'B', directoryPath: '/tmp/ws-b', description: '', iconEmoji: '📁' },
      '@real-owner:home',
    );
    const otherSession = insertSession({ workspaceId: wsB.id, title: 'B 会话', kind: 'chat' });

    const result = JSON.parse(await tools.execute('list_delegation_targets', {}, seedCtx(wsB.id, otherSession.id)));
    expect(result.agents).toHaveLength(0);
    expect(result.notes).toContain('本工作空间暂无 agent 成员，无法指派 assigneeAgentId');
    expect(result.notes).toContain('本工作空间暂无团队');
  });
});

describe('create_task 无指派 warning（委派信息闭环）', () => {
  const tools = new TaskTools();

  it('无指派创建 → 返回 TaskRow 字段仍在顶层 + warning 字段说明死局与出路', async () => {
    const { createWorkspace } = await import('../../../src/main/workspace/crud');
    const ws = await createWorkspace(
      { name: 'W', directoryPath: '/tmp/ws-warn', description: '', iconEmoji: '📁' },
      '@real-owner:home',
    );
    const result = JSON.parse(
      await tools.execute('create_task', { title: '无目标任务' }, seedCtx(ws.id, 'room-x')),
    );
    // 形状向后兼容：TaskRow 字段仍在顶层
    expect(result.id).toMatch(/^T-/);
    expect(result.status).toBe('draft');
    // warning 存在且包含关键事实
    expect(result.warning).toContain('没有自动指派机制');
    expect(result.warning).toContain('list_delegation_targets');
    expect(result.warning).toContain('draft');
  });

  it('有指派创建 + 有 user 挂靠 → 无 warning 字段 + 落 assigned（K1 决策表对齐——否则 executor 不消费，死局换形态）', async () => {
    const { createWorkspace } = await import('../../../src/main/workspace/crud');
    const ws = await createWorkspace(
      { name: 'W2', directoryPath: '/tmp/ws-warn2', description: '', iconEmoji: '📁' },
      '@real-owner:home',
    );
    saveAgentDefinition(makeDef('def-warn', '执行者', ''));
    const member = await addMember(ws.id, 'def-warn', generateAgentUserId('warn-executor'));
    // 种 user 挂靠 todo——避免触发软门禁（spec §5.3），单独验证 K1 路径无 warning
    __setTodosForTest('ss-1', [
      { id: 'todo-u1', subject: '用户要求的主任务', status: 'in_progress', source: 'user' },
    ]);
    const result = JSON.parse(
      await tools.execute(
        'create_task',
        { title: '有目标任务', assigneeAgentId: member.instanceId },
        seedCtx(ws.id, 'room-y'),
      ),
    );
    expect(result.id).toMatch(/^T-/);
    expect(result.status).toBe('assigned');
    expect(result.warning).toBeUndefined();
  });

  it('空串 assigneeAgentId="" 归一为无目标 → draft + warning（终审 N1：谓词分叉双重新话回归锁）', async () => {
    const { createWorkspace } = await import('../../../src/main/workspace/crud');
    const ws = await createWorkspace(
      { name: 'W3', directoryPath: '/tmp/ws-empty', description: '', iconEmoji: '📁' },
      '@real-owner:home',
    );
    const result = JSON.parse(
      await tools.execute('create_task', { title: '空串目标任务', assigneeAgentId: '' }, seedCtx(ws.id, 'room-z')),
    );
    expect(result.status).toBe('draft');
    expect(result.warning).toContain('没有自动指派机制');
  });
});

// 插件总闸 · 名单排除（计划 2026-12-05-plugin-master-switch-agents Task 7；设计 §3.3(c)）：所属插件在
// 本工作空间已停用的成员不进「可指派」名单；队长不可用的团队不列。世界：X（inst-pg）是插件 pg 自带
// 的智能体（插件在本工作空间停用 → 不可用）；「可用执行者」是自定义智能体。甲队队长 X、乙队队长
// 「可用执行者」——两队成员相同，只有队长不同。建工作空间 / 建团队成员 / 启停 / 清单全是生产实现。
describe('list_delegation_targets：不可用的插件智能体不在名单里（插件总闸）', () => {
  const tools = new TaskTools();

  /** 建一个插件 pg 在其中停用的工作空间（工作空间里还没有任何成员） */
  async function newDisabledWorkspace(): Promise<string> {
    const { createWorkspace } = await import('../../../src/main/workspace/crud');
    const ws = await createWorkspace(
      { name: '插件总闸', directoryPath: path.join(tmpRoot, 'ws-plugin-gate'), description: '', iconEmoji: '📁' },
      '@real-owner:home',
    );
    disablePluginIn(ws.id);
    seedPluginAgentDef(); // plugin:pg:x，名字 X
    return ws.id;
  }

  /** 种下世界；返回 wsId、可用成员、甲队（队长 X）/ 乙队（队长可用成员） */
  async function seedWorld(): Promise<{
    wsId: string;
    ok: string;
    teamLedByX: string;
    teamLedByOk: string;
  }> {
    const wsId = await newDisabledWorkspace();
    saveAgentDefinition(makeDef('def-ok', '可用执行者', '自定义智能体'));
    const ok = (await addMember(wsId, 'def-ok', generateAgentUserId('ok-executor'))).instanceId;
    seedMember('inst-pg', wsId, AV.pluginDef);
    const teamLedByX = createTeam(wsId, '甲队', '👥', ['inst-pg', ok], 'inst-pg');
    const teamLedByOk = createTeam(wsId, '乙队', '👥', [ok, 'inst-pg'], ok);
    return { wsId, ok, teamLedByX: teamLedByX.id, teamLedByOk: teamLedByOk.id };
  }

  async function list(wsId: string): Promise<DelegationTargetList> {
    return JSON.parse(await tools.execute('list_delegation_targets', {}, seedCtx(wsId, '')));
  }

  it('agents 不列不可用成员；队长不可用的团队不列（队长可用的团队照常列，哪怕成员里有不可用的）', async () => {
    const { wsId, ok, teamLedByOk } = await seedWorld();

    const result = await list(wsId);

    expect(result.agents.map((a) => a.instanceId)).toEqual([ok]);
    expect(result.agents[0]).toMatchObject({ name: '可用执行者', description: '自定义智能体' });
    expect(result.teams.map((t) => t.id)).toEqual([teamLedByOk]);
    expect(result.teams[0]).toMatchObject({ name: '乙队', memberCount: 2, leaderName: '可用执行者' });
    // 两类都还有可指派的目标 → 无空类目提示
    expect(result.notes).toEqual([]);
  });

  it('每次现算：插件启用后，同一个成员与团队回到名单', async () => {
    const { wsId, ok, teamLedByX, teamLedByOk } = await seedWorld();
    setPluginEnabled(AV.pluginId, wsId, true);

    const result = await list(wsId);

    expect(result.agents.map((a) => a.instanceId)).toHaveLength(2);
    expect(result.agents.map((a) => a.instanceId)).toEqual(expect.arrayContaining([ok, 'inst-pg']));
    expect(result.teams.map((t) => t.id)).toEqual(expect.arrayContaining([teamLedByX, teamLedByOk]));
    expect(result.notes).toEqual([]);
  });

  it('队长查不到的团队照旧列（手工构造的行）', async () => {
    const { wsId, teamLedByX, teamLedByOk } = await seedWorld();
    // 「队长的成员行不在、团队还在」在外键下造不出来（teams.leader_instance_id 对成员表是级联删除）
    // ——关掉外键检查手工构造一行
    getDb().pragma('foreign_keys = OFF');
    try {
      getDb().prepare('UPDATE teams SET leader_instance_id = ? WHERE id = ?').run('inst-gone', teamLedByX);
    } finally {
      getDb().pragma('foreign_keys = ON');
    }

    const result = await list(wsId);

    expect(result.teams.map((t) => t.id)).toEqual(expect.arrayContaining([teamLedByX, teamLedByOk]));
    expect(result.teams.find((t) => t.id === teamLedByX)).toMatchObject({ leaderName: '（无 leader）' });
  });

  it('成员全被滤掉（原本有成员、都不可用）→ notes 提示都不可用，不再说「暂无 agent 成员」', async () => {
    // 工作空间里只有 X 这一个成员：原本有成员、过滤后 agents 为空
    const wsId = await newDisabledWorkspace();
    seedMember('inst-pg', wsId, AV.pluginDef);

    const result = await list(wsId);

    expect(result.agents).toEqual([]);
    expect(result.notes).toContain('本工作空间的 agent 成员都不可用（所属插件已停用），无法本机指派 assigneeAgentId');
    expect(result.notes).not.toContain('本工作空间暂无 agent 成员，无法指派 assigneeAgentId');
  });

  it('有团队、但队长都不可用而被滤成空列表 → notes 提示队长都不可用，不再说「暂无团队」', async () => {
    // 工作空间里有两个团队、队长都是 X（不可用）；成员里还有可用的——成员那句提示不该出现
    const wsId = await newDisabledWorkspace();
    seedMember('inst-pg', wsId, AV.pluginDef);
    saveAgentDefinition(makeDef('def-ok', '可用执行者', '自定义智能体'));
    const ok = (await addMember(wsId, 'def-ok', generateAgentUserId('ok-executor'))).instanceId;
    createTeam(wsId, '甲队', '👥', ['inst-pg', ok], 'inst-pg');
    createTeam(wsId, '丙队', '👥', ['inst-pg', ok], 'inst-pg');

    const result = await list(wsId);

    expect(result.teams).toEqual([]);
    expect(result.notes).toContain('本工作空间的团队队长都不可用（所属插件已停用），无法本机指派 targetTeamId');
    expect(result.notes).not.toContain('本工作空间暂无团队');
    expect(result.notes).toHaveLength(1); // 成员里还有可用的 → 只有团队这一句
  });

  it('原本就没有团队 → 仍是既有的「暂无团队」（控制器的裁定：这句只换「有团队而被滤空」的情形）', async () => {
    const wsId = await newDisabledWorkspace();
    seedMember('inst-pg', wsId, AV.pluginDef);
    saveAgentDefinition(makeDef('def-ok', '可用执行者', '自定义智能体'));
    await addMember(wsId, 'def-ok', generateAgentUserId('ok-executor'));

    const result = await list(wsId);

    expect(result.teams).toEqual([]);
    expect(result.notes).toEqual(['本工作空间暂无团队']);
  });
});
