// electron/tests/agent/ipc-handlers.test.ts
//
// agent: / team: 命名空间 IPC handler 契约测试（v25 Task 6，spec §5）。
//
// 锁三件事：
//   1. 新通道注册齐全 + 退役通道零注册（agent:addToWorkspace / assignMain /
//      updateAssignmentRole / listAssignments / removeAssignment /
//      updateAssignmentApiKey / getAssignmentDeltas / setAssignmentDeltas）
//   2. handler 显式映射委托到 crud / team 服务（参数逐字段透传，杜绝整传 input）
//   3. 编排副作用契约：removeMember blocked 零副作用（不停 runtime）；
//      addMember 成功后启动 runtime；team 服务错误原样传播
//
// 保真度（momo-test-rules）：mock 只覆盖 DB/keychain/runtime 进程边界；
// mock 产出的 instanceId / agentUserId 用自增序号保证唯一（消费方去重语义不误杀）。
//
// 插件总闸的入口闸在本文件走**真实库**（整分支评审修复波）：团队三个入口的闸
// （availability-gates.assertTeamEntrantsAvailable → definition-availability.memberUnavailableReason）
// 不经 crud，直接读成员表——crud 替身拦不住它。此前本文件既没跑迁移也没关库，闸靠「成员表不存在
// → null」的静默分支保持绿（那条分支只该服务没跑迁移的测试库）。现在每个用例一个跑完迁移的临时库、
// 用完关库：团队用例里的成员行不存在 → 走的是生产的「成员行不存在 → null」；文末另有一条正例锁住
// 「成员在且不可用 → 真的被闸拒」，删掉迁移那条就红。
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// vi.hoisted：vi.mock 工厂提升到 import 之前，可变桩需在此声明
const {
  ipcHandlers,
  crudMocks,
  teamMocks,
  workspaceCrudMocks,
  keychainMocks,
  runtimeRegistryMocks,
  runtimeStatusMocks,
  spawnMocks,
  builtinMocks,
  capsMocks,
} = vi.hoisted(() => {
  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
  // 自增序号：mock 产出的 ID 必须真实唯一（randomUUID 语义的最小仿真）
  let idSeq = 0;
  const nextId = (prefix: string): string => {
    idSeq += 1;
    return `${prefix}-${idSeq}`;
  };
  return {
    ipcHandlers,
    crudMocks: {
      saveAgentDefinition: vi.fn(),
      listAgentDefinitions: vi.fn<() => unknown[]>(() => []),
      getAgentDefinition: vi.fn<() => unknown>(() => null),
      addMember: vi.fn(async () => ({
        instanceId: nextId('inst'),
        workspaceId: 'ws-1',
        agentDefinitionId: 'def-1',
        agentUserId: `@bot-${idSeq}:local`,
        hasApiKeyOverride: false,
        lastRunning: true,
        createdAt: '2026-09-01T00:00:00.000Z',
      })),
      generateAgentUserId: vi.fn((slug: string) => `@${slug}-${nextId('u')}:local`),
      listMembers: vi.fn<() => unknown[]>(() => []),
      removeMember: vi.fn<() => unknown>(() => ({ ok: true })),
      updateAssignmentApiKey: vi.fn(async () => undefined),
      deleteDefinition: vi.fn(async () => ({ stoppedInstanceIds: [] })),
      updateAgentDefinition: vi.fn<() => unknown>(() => ({})),
      createCustomDef: vi.fn<() => unknown>(() => ({})),
      // fire-and-forget 拆分（D18）：先取候选清单、再后台重配置
      listReconfigurableInstanceIdsByDefinition: vi.fn<() => string[]>(() => []),
      // 返回形状对齐生产（T2：attempted 与失败作用域键清单）
      reconfigureInstanceRuntimes: vi.fn(async () => ({ attempted: [], failedScopes: [] })),
    },
    teamMocks: {
      listTeams: vi.fn<() => unknown[]>(() => []),
      createTeam: vi.fn(() => ({
        id: 'team-1',
        workspaceId: 'ws-1',
        name: '攻坚组',
        iconEmoji: '👥',
        leaderInstanceId: 'inst-leader',
        members: [],
        createdAt: '2026-09-01T00:00:00.000Z',
      })),
      renameTeam: vi.fn(),
      setLeader: vi.fn(),
      addTeamMember: vi.fn(),
      removeTeamMember: vi.fn(),
      deleteTeam: vi.fn(),
    },
    workspaceCrudMocks: {
      getWorkspace: vi.fn<() => unknown>(() => null),
    },
    keychainMocks: {
      deleteSecret: vi.fn(async () => undefined),
      setSecret: vi.fn(async () => undefined),
    },
    runtimeRegistryMocks: {
      startAgentRuntime: vi.fn(async () => undefined),
      stopAgentRuntime: vi.fn(async () => undefined),
      liveScopesOfTeam: vi.fn(() => []),
      // 返回形状对齐生产（T2：失败的作用域键清单）
      reconfigureTeamRuntime: vi.fn(async () => [] as string[]),
      // T3 触发源补全：setMemberApiKeyOverride 写成功后的单成员重配置边界替身
      //（本文件不测生效面；返回形状对齐生产——失败的作用域键清单）
      reconfigureMemberRuntime: vi.fn(async () => [] as string[]),
    },
    runtimeStatusMocks: {
      isAgentRunning: vi.fn(() => false),
    },
    spawnMocks: {
      buildSpawnOpts: vi.fn(() => ({ instanceId: 'spawn-opts-stub' })),
      resolveApiKey: vi.fn(async () => 'sk-test'),
    },
    builtinMocks: {
      getBuiltinSuggestionsMap: vi.fn(() => ({})),
    },
    capsMocks: {
      getAssignmentDeltas: vi.fn(() => ({
        addedTools: [], removedTools: [], addedMcps: [],
        removedMcps: [], addedSkills: [], removedSkills: [],
      })),
      setAssignmentDeltas: vi.fn(),
    },
  };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../src/main/agent/crud', () => crudMocks);
vi.mock('../../src/main/agent/team', () => teamMocks);
vi.mock('../../src/main/workspace/crud', () => workspaceCrudMocks);
vi.mock('../../src/main/storage/keychain', () => keychainMocks);
vi.mock('../../src/main/agent/runtime-registry', () => runtimeRegistryMocks);
vi.mock('../../src/main/agent/runtime-status', () => runtimeStatusMocks);
vi.mock('../../src/main/agent/spawn-helpers', () => spawnMocks);
vi.mock('../../src/main/agent/builtin', () => builtinMocks);
vi.mock('../../src/main/agent/assignment-capabilities', () => capsMocks);
// addMember defaultChatModel 兜底段的真实模块隔离（防真库副作用）：
// 默认「无默认模型」——兜底不可用走拒绝路径；需要兜底成功的用例单独覆写
vi.mock('../../src/main/settings/crud', () => ({
  getGlobalSettings: vi.fn(() => ({ defaultChatModel: null })),
}));
vi.mock('../../src/main/agent/provider-crud', () => ({
  getProvider: vi.fn(() => null),
}));
vi.mock('../../src/main/agent/manifest-parser', () => ({
  parseAgentManifest: vi.fn(),
}));

import { registerAgentHandlers } from '../../src/main/agent/ipc.handlers';
import * as sessionServiceMod from '../../src/main/im/session-service';
import { closeDb, runMigrations, tableExists } from '../../src/main/storage/db';
import { AgentUnavailableError } from '../../src/main/agent/definition-availability';
import {
  AV,
  disablePluginIn,
  seedMember,
  seedPluginAgentDef,
  seedWorkspaces,
} from './availability-fixture';

/** 最小可用 def fixture（modelProviderId 已配置） */
const DEF = {
  id: 'def-1',
  name: '小助手',
  slug: 'helper',
  modelProviderId: 'prov-1',
} as const;

const WORKSPACE = {
  id: 'ws-1',
  directoryPath: '/tmp/ws-1',
  defaultAgentInstanceId: null,
} as const;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ipc-handlers-'));

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  ipcHandlers.clear();
  Object.values(crudMocks).forEach((m) => m.mockClear());
  Object.values(teamMocks).forEach((m) => m.mockClear());
  Object.values(workspaceCrudMocks).forEach((m) => m.mockClear());
  Object.values(keychainMocks).forEach((m) => m.mockClear());
  Object.values(runtimeRegistryMocks).forEach((m) => m.mockClear());
  Object.values(runtimeStatusMocks).forEach((m) => m.mockClear());
  Object.values(spawnMocks).forEach((m) => m.mockClear());
  Object.values(builtinMocks).forEach((m) => m.mockClear());
  Object.values(capsMocks).forEach((m) => m.mockClear());
  registerAgentHandlers();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('通道注册面（spec §5）', () => {
  it('注册全部 agent: 存留通道 + team: 新通道', () => {
    const expected = [
      'agent:addMember',
      'agent:createFromYaml',
      'agent:createCustom',
      'agent:updateDefinition',
      'agent:deleteDefinition',
      'agent:list',
      'agent:assign',
      'agent:listMembers',
      'agent:stop',
      'agent:removeMember',
      'agent:isRunning',
      'agent:setMemberApiKeyOverride',
      'agent:getBuiltinSuggestions',
      'agent:getMemberDeltas',
      'agent:setMemberDeltas',
      'agent:getEffectiveCapabilities',
      'agent:start',
      'team:list',
      'team:create',
      'team:rename',
      'team:delete',
      'team:setLeader',
      'team:addMember',
      'team:removeMember',
    ];
    for (const ch of expected) expect(ipcHandlers.has(ch), ch).toBe(true);
  });

  it('退役通道零注册（零残留锁）', () => {
    const retired = [
      'agent:addToWorkspace',
      'agent:assignMain',
      'agent:updateAssignmentRole',
      'agent:listAssignments',
      'agent:removeAssignment',
      'agent:updateAssignmentApiKey',
      'agent:getAssignmentDeltas',
      'agent:setAssignmentDeltas',
      // 山海小队一键组建入口随「启动自动预置」改道退役（spec 2026-11-30 §7.2 修订 2026-12-01）：
      // 团队由 preset-team-bootstrap 在启动序列预置，renderer 团队面零改动、无 IPC 调用方
      'agent:enablePresetTeam',
    ];
    for (const ch of retired) expect(ipcHandlers.has(ch), ch).toBe(false);
  });
});

describe('agent:addMember handler', () => {
  it('显式映射入参 → addMember → resolveApiKey → 启动 runtime → 返回成员', async () => {
    crudMocks.getAgentDefinition.mockReturnValueOnce({ ...DEF });
    workspaceCrudMocks.getWorkspace.mockReturnValueOnce({ ...WORKSPACE });

    const res = await ipcHandlers.get('agent:addMember')!({} as never, {
      workspaceId: 'ws-1',
      agentDefinitionId: 'def-1',
      apiKeyOverride: 'sk-override',
    });

    // def / workspace 守卫
    expect(crudMocks.getAgentDefinition).toHaveBeenCalledWith('def-1');
    expect(workspaceCrudMocks.getWorkspace).toHaveBeenCalledWith('ws-1');
    // 本地身份生成 + apiKeyOverride 透传（显式映射，不整传 input）
    expect(crudMocks.addMember).toHaveBeenCalledWith(
      'ws-1', 'def-1', expect.any(String), 'sk-override',
    );
    expect(spawnMocks.resolveApiKey).toHaveBeenCalled();
    expect(runtimeRegistryMocks.startAgentRuntime).toHaveBeenCalledTimes(1);
    // 返回带真实唯一 instanceId 的成员
    expect(res).toMatchObject({ workspaceId: 'ws-1', agentDefinitionId: 'def-1' });
    expect((res as { instanceId: string }).instanceId).toMatch(/^inst-\d+$/);
  });

  it('def 未配置模型且默认模型不可用 → 拒绝且零写入', async () => {
    crudMocks.getAgentDefinition.mockReturnValueOnce({ ...DEF, modelProviderId: null });
    await expect(
      ipcHandlers.get('agent:addMember')!({} as never, {
        workspaceId: 'ws-1',
        agentDefinitionId: 'def-1',
      }),
    ).rejects.toThrow('未配置模型');
    expect(crudMocks.addMember).not.toHaveBeenCalled();
  });

  it('workspace 不存在 → 拒绝', async () => {
    crudMocks.getAgentDefinition.mockReturnValueOnce({ ...DEF });
    workspaceCrudMocks.getWorkspace.mockReturnValueOnce(null);
    await expect(
      ipcHandlers.get('agent:addMember')!({} as never, {
        workspaceId: 'ws-404',
        agentDefinitionId: 'def-1',
      }),
    ).rejects.toThrow('workspace');
  });
});

describe('agent:removeMember handler', () => {
  it('成功：事务删除 + 销毁 runtime + 清 keychain override', async () => {
    crudMocks.removeMember.mockReturnValueOnce({ ok: true });
    const res = await ipcHandlers.get('agent:removeMember')!({} as never, 'inst-9');
    expect(res).toEqual({ ok: true });
    expect(runtimeRegistryMocks.stopAgentRuntime).toHaveBeenCalledWith(
      { kind: 'member', instanceId: 'inst-9' },
      { by: 'user', cause: '成员移除' },
    );
    expect(keychainMocks.deleteSecret).toHaveBeenCalledWith('agent.inst-9.api_key_override');
  });

  it('leader 守卫 blocked：返回 blockedTeams，零副作用（不停 runtime / 不清 keychain）', async () => {
    crudMocks.removeMember.mockReturnValueOnce({ ok: false, blockedTeams: ['攻坚组', '值班组'] });
    const res = await ipcHandlers.get('agent:removeMember')!({} as never, 'inst-leader');
    expect(res).toEqual({ ok: false, blockedTeams: ['攻坚组', '值班组'] });
    expect(runtimeRegistryMocks.stopAgentRuntime).not.toHaveBeenCalled();
    expect(keychainMocks.deleteSecret).not.toHaveBeenCalled();
  });
});

describe('agent:stop handler', () => {
  it('AL-R21 归因锁（L17）：停止按钮的触发源 = { by: "user", cause: "用户停止" }——止损回执正文的归因输入', async () => {
    // agent:stop 是 settleChainsOnAgentStop 的上游调用点之一：trigger.by 决定
    // 在途链止损回执写「用户已主动停止」还是「已被系统重启」。handler 的
    // 触发源此前没有归因断言（removeMember 有）——漂移成 system 即把用户
    // 停止误写成系统重启，回执正文归因失真。变异改 handler 的 trigger 字面量
    // → 本条红。
    const res = await ipcHandlers.get('agent:stop')!({} as never, 'inst-stop-1');
    expect(res).toEqual({ ok: true });
    expect(runtimeRegistryMocks.stopAgentRuntime).toHaveBeenCalledWith(
      { kind: 'member', instanceId: 'inst-stop-1' },
      {
        by: 'user',
        cause: '用户停止',
      },
    );
  });
});

describe('agent 成员读写平移通道', () => {
  it('agent:listMembers 委托 listMembers(workspaceId)', async () => {
    crudMocks.listMembers.mockReturnValueOnce([{ instanceId: 'inst-1' }]);
    const res = await ipcHandlers.get('agent:listMembers')!({} as never, 'ws-1');
    expect(crudMocks.listMembers).toHaveBeenCalledWith('ws-1');
    expect(res).toEqual([{ instanceId: 'inst-1' }]);
  });

  it('agent:setMemberApiKeyOverride 委托 updateAssignmentApiKey(instanceId, apiKey, providerId)', async () => {
    const res = await ipcHandlers.get('agent:setMemberApiKeyOverride')!({} as never, 'inst-1', 'sk-new', 'prov-1');
    expect(crudMocks.updateAssignmentApiKey).toHaveBeenCalledWith('inst-1', 'sk-new', 'prov-1');
    expect(res).toEqual({ ok: true });
  });

  it('agent:setMemberApiKeyOverride(null) 清除语义透传：providerId 恒传 null（渲染层带了值也不透传）', async () => {
    await ipcHandlers.get('agent:setMemberApiKeyOverride')!({} as never, 'inst-1', null, 'prov-1');
    expect(crudMocks.updateAssignmentApiKey).toHaveBeenCalledWith('inst-1', null, null);
  });

  it('agent:getMemberDeltas 委托 getAssignmentDeltas(instanceId)', async () => {
    const res = await ipcHandlers.get('agent:getMemberDeltas')!({} as never, 'inst-1');
    expect(capsMocks.getAssignmentDeltas).toHaveBeenCalledWith('inst-1');
    expect(res).toMatchObject({
      addedTools: [], removedTools: [], addedMcps: [],
      removedMcps: [], addedSkills: [], removedSkills: [],
    });
  });

  it('agent:setMemberDeltas 委托 setAssignmentDeltas(instanceId, deltas)', async () => {
    const deltas = {
      addedTools: ['bash'], removedTools: [], addedMcps: [],
      removedMcps: [], addedSkills: [], removedSkills: [],
    };
    await ipcHandlers.get('agent:setMemberDeltas')!({} as never, 'inst-1', deltas);
    expect(capsMocks.setAssignmentDeltas).toHaveBeenCalledWith('inst-1', deltas);
  });
});

describe('team: 通道（spec §4.2 委托）', () => {
  it('team:list 委托 listTeams(workspaceId)', async () => {
    teamMocks.listTeams.mockReturnValueOnce([{ id: 'team-1' }]);
    const res = await ipcHandlers.get('team:list')!({} as never, 'ws-1');
    expect(teamMocks.listTeams).toHaveBeenCalledWith('ws-1');
    expect(res).toEqual([{ id: 'team-1' }]);
  });

  it('team:create 显式映射入参委托 createTeam（iconEmoji 缺省 👥）', async () => {
    const res = await ipcHandlers.get('team:create')!({} as never, 'ws-1', {
      name: '攻坚组',
      memberInstanceIds: ['inst-leader', 'inst-a'],
      leaderInstanceId: 'inst-leader',
    });
    expect(teamMocks.createTeam).toHaveBeenCalledWith(
      'ws-1', '攻坚组', '👥', ['inst-leader', 'inst-a'], 'inst-leader',
    );
    expect(res).toMatchObject({ id: 'team-1', name: '攻坚组' });
  });

  it('team:create 成员数不足时 createTeam 错误原样传播', async () => {
    teamMocks.createTeam.mockImplementationOnce(() => {
      throw new Error('团队成员数至少 2（leader + 至少 1 名成员），去重后为 1');
    });
    await expect(
      ipcHandlers.get('team:create')!({} as never, 'ws-1', {
        name: '独行侠',
        memberInstanceIds: ['inst-solo'],
        leaderInstanceId: 'inst-solo',
      }),
    ).rejects.toThrow('团队成员数至少 2');
  });

  it('team:rename 委托 renameTeam(teamId, name, iconEmoji?)', async () => {
    await ipcHandlers.get('team:rename')!({} as never, 'team-1', '新名字', '🚀');
    expect(teamMocks.renameTeam).toHaveBeenCalledWith('team-1', '新名字', '🚀');
  });

  it('team:setLeader 委托 setLeader(teamId, leaderInstanceId)', async () => {
    await ipcHandlers.get('team:setLeader')!({} as never, 'team-1', 'inst-b');
    expect(teamMocks.setLeader).toHaveBeenCalledWith('team-1', 'inst-b');
  });

  it('team:setLeader 新 leader 不在团队内时错误传播', async () => {
    teamMocks.setLeader.mockImplementationOnce(() => {
      throw new Error('新 leader 必须是团队成员: inst-x');
    });
    await expect(
      ipcHandlers.get('team:setLeader')!({} as never, 'team-1', 'inst-x'),
    ).rejects.toThrow('新 leader 必须是团队成员');
  });

  it('team:addMember 委托 addTeamMember(teamId, instanceId)', async () => {
    await ipcHandlers.get('team:addMember')!({} as never, 'team-1', 'inst-c');
    expect(teamMocks.addTeamMember).toHaveBeenCalledWith('team-1', 'inst-c');
  });

  // 插件总闸的入口闸在本文件走真实库（见文件头）：成员行在、所属插件在本工作空间已停用 → 闸真的拒。
  // 这条同时是「本文件不再依赖『成员表不存在 → null』静默分支」的锁——没有迁移时成员表不存在、
  // memberUnavailableReason 静默返回 null，handler 会放行到 teamMocks.addTeamMember，这里就红
  it('team:addMember 的成员所属插件在本工作空间已停用（成员行在、表也在）→ 入口闸拒绝（文案逐字），addTeamMember 未被调', async () => {
    // 前提自检：成员表在（跑过迁移），不是靠「表不存在 → null」的静默分支
    expect(tableExists('workspace_agent_members')).toBe(true);
    seedWorkspaces([WORKSPACE.id]);
    disablePluginIn(WORKSPACE.id);
    seedPluginAgentDef(); // plugin:pg:x，名字 X
    seedMember('inst-pg', WORKSPACE.id, AV.pluginDef);

    const call = ipcHandlers.get('team:addMember')!({} as never, 'team-1', 'inst-pg');
    await expect(call).rejects.toBeInstanceOf(AgentUnavailableError);
    // toHaveProperty 做全等比较（toThrow(字符串) 只做子串匹配）
    await expect(call).rejects.toHaveProperty(
      'message',
      '「X」所属插件在本工作空间已停用，不能加入团队或设为队长',
    );
    expect(teamMocks.addTeamMember).not.toHaveBeenCalled();
  });

  it('team:removeMember 委托 removeTeamMember；leader 守卫错误传播', async () => {
    await ipcHandlers.get('team:removeMember')!({} as never, 'team-1', 'inst-b');
    expect(teamMocks.removeTeamMember).toHaveBeenCalledWith('team-1', 'inst-b');

    teamMocks.removeTeamMember.mockImplementationOnce(() => {
      throw new Error('不能移除团队 leader，请先转移 leader 或解散团队');
    });
    await expect(
      ipcHandlers.get('team:removeMember')!({} as never, 'team-1', 'inst-leader'),
    ).rejects.toThrow('不能移除团队 leader');
  });

  it('team:delete 委托 deleteTeam(teamId) 并回传 { ok: true }', async () => {
    const res = await ipcHandlers.get('team:delete')!({} as never, 'team-1');
    expect(teamMocks.deleteTeam).toHaveBeenCalledWith('team-1');
    expect(res).toEqual({ ok: true });
  });
});

// ── 工作空间维度 v1.1 终审 C1 回归锁：updateDefinition IPC 透传 deniedTools ──
describe('agent:updateDefinition deniedTools 透传（终审 C1）', () => {
  it('输入含 deniedTools → 原样到达 updateAgentDefinition（编辑路径不断链）', async () => {
    const h = ipcHandlers.get('agent:updateDefinition');
    expect(h).toBeTypeOf('function');
    await (h as (evt: unknown, input: unknown) => Promise<unknown>)({} as never, {
      id: 'def-1',
      deniedTools: ['plugin:codegraph/*'],
    });
    expect(crudMocks.updateAgentDefinition).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'def-1', deniedTools: ['plugin:codegraph/*'] }),
    );
  });
});

// ── 验收缺陷修复波（2026-12-18）同机制：定义模型被改 → 广播会话列表 ──
// 智能体配置弹窗 / 资源库的定义编辑保存走 agent:updateDefinition。跟随定义的成员在激活会话里
// 的生效模型随之改变——会话头部的模型芯片与成员面板读的是会话成员清单，主进程写后广播既有的
// session:listChanged，渲染层既有的处理器据此重拉（与 agent:setMemberModel / 删供应商同一条通道）。
describe('agent:updateDefinition 改了模型 → 写后广播会话列表（验收缺陷 D3 同机制）', () => {
  const handler = (): ((evt: unknown, input: unknown) => Promise<unknown>) =>
    ipcHandlers.get('agent:updateDefinition') as (evt: unknown, input: unknown) => Promise<unknown>;
  let spy: MockInstance<typeof sessionServiceMod.broadcastSessionListChanged>;

  beforeEach(() => {
    spy = vi.spyOn(sessionServiceMod, 'broadcastSessionListChanged').mockImplementation(() => {});
  });

  afterEach(() => {
    spy.mockRestore();
  });

  it('入参带模型三字段任一（供应商 / 模型名 / 思维配置）→ 写后恰好广播一次', async () => {
    await handler()({} as never, { id: 'def-1', modelProviderId: 'prov-1', modelName: 'm' });
    expect(crudMocks.updateAgentDefinition).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockClear();
    await handler()({} as never, { id: 'def-1', thinkingJson: null });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('三个子句各自有鉴别力：只带 modelName → 广播一次；只带 modelProviderId → 广播一次（评审 Minor 3）', async () => {
    await handler()({} as never, { id: 'def-1', modelName: 'm-only' });
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockClear();
    await handler()({} as never, { id: 'def-1', modelProviderId: 'prov-only' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('不带模型字段（只改名称 / 能力）→ 不广播；写入抛错 → 不广播', async () => {
    await handler()({} as never, { id: 'def-1', name: '新名字', deniedTools: [] });
    expect(crudMocks.updateAgentDefinition).toHaveBeenCalledTimes(1);
    expect(spy).not.toHaveBeenCalled();

    crudMocks.updateAgentDefinition.mockImplementationOnce(() => {
      throw new Error('Agent 定义不存在: def-gone');
    });
    await expect(
      handler()({} as never, { id: 'def-gone', modelProviderId: 'prov-1', modelName: 'm' }),
    ).rejects.toThrow('Agent 定义不存在: def-gone');
    expect(spy).not.toHaveBeenCalled();
  });

  it('广播发生在写入之后：广播被调用的那一刻 updateAgentDefinition 已经被调过', async () => {
    const writesAtBroadcast: number[] = [];
    spy.mockImplementation(() => {
      writesAtBroadcast.push(crudMocks.updateAgentDefinition.mock.calls.length);
    });

    await handler()({} as never, { id: 'def-1', modelProviderId: 'prov-1', modelName: 'm' });

    expect(writesAtBroadcast).toEqual([1]);
  });
});
