// electron/tests/agent/agent-availability-entries.test.ts
//
// 成员类入口对不可用的插件智能体提前拒绝——回归锁（计划 2026-12-05-plugin-master-switch-agents
// Task 4；设计 docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3.3(b)）。
//
// 锁的入口与文案（逐字，X = 智能体显示名）：
//   agent:addMember / agent:assign       所属插件在本工作空间已停用，无法加入：「X」
//   agent:start                          无法启动「X」：所属插件在本工作空间已停用（总闸那句，提前到 handler）
//   workspace:setDefaultAgent            「X」所属插件在本工作空间已停用，不能设为默认智能体（传 null 照常清除）
//   team:create / addMember / setLeader  「X」所属插件在本工作空间已停用，不能加入团队或设为队长（队长也算成员）
// 每个入口锁三件事：文案全等、抛的是 AgentUnavailableError、零副作用（成员行 / 模型绑定 / 团队与
// 成员关系 / 默认智能体一个都没写，运行时没被拉起）。
//   - agent:addMember 与 agent:start 另锁「闸在模型兜底之前」——这两个 handler 走到拉起之前会先
//     改写定义的模型绑定，只靠拉起总闸做不到零副作用。agent:start 的拒绝文案本身由总闸兜底：
//     去掉入口闸文案不变，红在模型绑定。
//   - 反向对照：插件启用的 / 自定义的照常加入、启动、设默认、进团队（防「判定恒不可用」式误伤）。
//   - 另锁 R3：服务层原语 addMember / createTeam / addTeamMember / setLeader 不加闸。
//
// 真库 + 夹具（availability-fixture）；crud / team / workspace crud / 判定函数 / buildSpawnOpts /
// 注册表都是生产实现，handler 经 ipcMain.handle 捕获后直接调用。只替身进程 / OS 边界：
// spawnForAgent 与假钥匙串取自 availability-runtime-stubs，RouterService 懒启动打桩。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain } from 'electron';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// mock runtime-spawner（避免真实 fork 子进程）与 router-bootstrap（避免启动 RouterService 单例）
vi.mock('../../src/main/agent/runtime-spawner', () => ({ spawnForAgent: vi.fn() }));
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureRouterService: vi.fn(async () => undefined),
}));

import { getDb } from '../../src/main/storage/db';
import { setKeychainImpl, __resetKeychainImplForTest } from '../../src/main/storage/keychain';
import { getGlobalSettings, updateGlobalSettings } from '../../src/main/settings/crud';
import { getWorkspace } from '../../src/main/workspace/crud';
import { registerAgentHandlers } from '../../src/main/agent/ipc.handlers';
import { registerWorkspaceHandlers } from '../../src/main/workspace/ipc.handlers';
import { addMember } from '../../src/main/agent/crud';
import { getProvider } from '../../src/main/agent/provider-crud';
import { getAgentDefinition, getMemberByInstanceId } from '../../src/main/agent/agent-queries';
import { createTeam, addTeamMember, setLeader, listTeams } from '../../src/main/agent/team';
import { AgentUnavailableError } from '../../src/main/agent/definition-availability';
import {
  agentRunners,
  agentWarmPools,
  __clearRuntimeRegistryForTest,
} from '../../src/main/agent/runtime-registry';
import { spawnForAgent } from '../../src/main/agent/runtime-spawner';
import {
  AV,
  seedPluginAgentDef,
  seedCustomDef,
  seedMember,
  setupAvailabilityWorld,
  teardownAvailabilityWorld,
} from './availability-fixture';
import { fakeKeychain, armSpawnStub } from './availability-runtime-stubs';

function handlerOf(channel: string): (...args: unknown[]) => unknown {
  const call = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.find(
    (c: unknown[]) => c[0] === channel,
  );
  if (!call) throw new Error(`通道未注册: ${channel}`);
  return call[1] as (...args: unknown[]) => unknown;
}

/** 调 handler 并取它抛出的错误（没抛返回 undefined）——断言文案全等与错误类型用 */
async function errorOf(call: unknown): Promise<unknown> {
  return Promise.resolve(call).then(
    () => undefined,
    (err: unknown) => err,
  );
}

const memberCount = (ws: string) => (getDb().prepare('SELECT COUNT(*) AS n FROM workspace_agent_members WHERE workspace_id = ?').get(ws) as { n: number }).n;
const teamCount = (ws: string) => listTeams(ws).length;
const teamMemberCount = (teamId: string) => (getDb().prepare('SELECT COUNT(*) AS n FROM team_members WHERE team_id = ?').get(teamId) as { n: number }).n;
const allTeamMemberCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM team_members').get() as { n: number }).n;
const leaderOf = (teamId: string) => (getDb().prepare('SELECT leader_instance_id FROM teams WHERE id = ?').get(teamId) as { leader_instance_id: string }).leader_instance_id;
const defaultAgentOf = (ws: string) => getWorkspace(ws)?.defaultAgentInstanceId ?? null;

/** 运行时没被拉起的可观测面：注册表空、没 spawn */
function expectNothingStarted(): void {
  expect(agentRunners.size).toBe(0);
  expect(agentWarmPools.size).toBe(0);
  expect(spawnForAgent).not.toHaveBeenCalled();
}

/** 夹具之外再种一个自定义成员（ws-off，可用） */
function seedCustomMember(defId: string, name: string, instanceId: string): string {
  seedCustomDef(defId, name);
  seedMember(instanceId, AV.wsOff, defId);
  return instanceId;
}

/** 种一个没配模型的插件智能体（停用插件 pg 自带），并把「设置 → 默认模型」配到夹具供应商 pid 上
 *  ——模型兜底的条件齐备：入口闸没拦住的话，handler 会把绑定写上去 */
function seedPluginDefWithoutModel(defId: string, name: string): void {
  seedPluginAgentDef(defId, name);
  getDb().prepare('UPDATE agent_definitions SET model_provider_id = NULL WHERE id = ?').run(defId);
  updateGlobalSettings({ defaultChatModel: { providerId: 'pid', modelId: 'm' } });
  // 前提自检：这两条不成立时兜底不会写库，「绑定没被改写」的断言就空转了
  expect(getGlobalSettings().defaultChatModel).toEqual({ providerId: 'pid', modelId: 'm' });
  expect(getProvider('pid')).not.toBeNull();
}

let tmpRoot = '';

beforeEach(() => {
  tmpRoot = setupAvailabilityWorld();
  __clearRuntimeRegistryForTest();
  setKeychainImpl(fakeKeychain);
  armSpawnStub();
  (ipcMain.handle as ReturnType<typeof vi.fn>).mockClear();
  registerAgentHandlers();
  registerWorkspaceHandlers();
});

afterEach(() => {
  __clearRuntimeRegistryForTest();
  __resetKeychainImplForTest();
  teardownAvailabilityWorld(tmpRoot);
});

describe('agent:addMember（加入工作空间）', () => {
  it('agent:addMember：不可用 → 拒绝且零副作用（不写成员行、不写模型绑定、不启动）', async () => {
    const before = memberCount(AV.wsOff);
    await expect(handlerOf('agent:addMember')(null, { workspaceId: AV.wsOff, agentDefinitionId: AV.pluginDef, apiKeyOverride: undefined }))
      .rejects.toThrow('所属插件在本工作空间已停用，无法加入：「X」');
    expect(memberCount(AV.wsOff)).toBe(before);
    expect(getAgentDefinition(AV.pluginDef)!.modelProviderId).toBe('pid');   // 没被兜底逻辑改写
  });

  it('尚未加入的插件智能体同样拒绝：文案全等、抛的是 AgentUnavailableError，成员行零写入、不启动', async () => {
    // 任务书那条用的是夹具里已是成员的 X——不拦的话撞的是「不可重复添加」。这条换成还没加入的 Z：
    // 不拦就是真写进去一行，锁的是「零副作用」本身
    seedPluginAgentDef('plugin:pg:z', 'Z');
    const err = await errorOf(handlerOf('agent:addMember')(null, { workspaceId: AV.wsOff, agentDefinitionId: 'plugin:pg:z' }));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    // toThrow(字符串) 只做子串匹配——前后多出字也过，文案在这里做全等
    expect((err as Error).message).toBe('所属插件在本工作空间已停用，无法加入：「Z」');
    expect((err as AgentUnavailableError).reason).toBe('plugin_disabled');
    expect(memberCount(AV.wsOff)).toBe(2);   // 只有夹具的 inst-off / inst-cust
    expectNothingStarted();
  });

  it('闸在模型兜底之前：被拒的插件智能体，定义的模型绑定没有被兜底改写', async () => {
    // 兜底条件齐备（见 seedPluginDefWithoutModel 末尾两条断言）：闸要是挪到兜底之后，
    // 这里读到的就是 pid 而不是 null
    seedPluginDefWithoutModel('plugin:pg:noprov', 'N');
    await expect(handlerOf('agent:addMember')(null, { workspaceId: AV.wsOff, agentDefinitionId: 'plugin:pg:noprov' }))
      .rejects.toThrow('所属插件在本工作空间已停用，无法加入：「N」');
    expect(getAgentDefinition('plugin:pg:noprov')!.modelProviderId).toBeNull();
    expect(memberCount(AV.wsOff)).toBe(2);
  });

  it('agent:assign：不可用 → 拒绝且零写入', async () => {
    seedPluginAgentDef('plugin:pg:z', 'Z');
    const err = await errorOf(handlerOf('agent:assign')(null, AV.wsOff, 'plugin:pg:z', '@z:local'));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('所属插件在本工作空间已停用，无法加入：「Z」');
    expect(memberCount(AV.wsOff)).toBe(2);
  });

  it('反向对照：插件启用的照常经 agent:addMember 加入并启动，自定义的照常经 agent:assign 加入', async () => {
    seedPluginAgentDef('plugin:pg:ok', 'OK');
    const added = (await handlerOf('agent:addMember')(null, { workspaceId: AV.wsOn, agentDefinitionId: 'plugin:pg:ok' })) as { instanceId: string };
    expect(memberCount(AV.wsOn)).toBe(2);
    expect(agentRunners.has(added.instanceId)).toBe(true);
    expect(spawnForAgent).toHaveBeenCalledWith(expect.objectContaining({ assignmentId: added.instanceId }));

    seedCustomDef('cust-w', 'W');
    await handlerOf('agent:assign')(null, AV.wsOff, 'cust-w', '@w:local');
    expect(memberCount(AV.wsOff)).toBe(3);
  });

  it('定义不存在：agent:addMember 报「未找到 agent 定义」（闸在存在性守卫之后）；agent:assign 照旧被外键拦下——都不是「插件已停用」', async () => {
    await expect(handlerOf('agent:addMember')(null, { workspaceId: AV.wsOff, agentDefinitionId: 'plugin:pg:nope' }))
      .rejects.toThrow('未找到 agent 定义');

    // agent:assign 不查定义存在性：形似插件、行却不存在的定义 id 交给 addMember 的外键报错
    //（与改动前一致）——闸只管「存在但不可用」的定义，不替外键说话
    const err = await errorOf(handlerOf('agent:assign')(null, AV.wsOff, 'plugin:pg:nope', '@nope:local'));
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(AgentUnavailableError);
    expect(memberCount(AV.wsOff)).toBe(2);
  });
});

describe('agent:start（启动）', () => {
  it('agent:start：不可用 → 拒绝（总闸那句），运行时没被拉起', async () => {
    const member = getMemberByInstanceId(AV.instOff)!;
    const err = await errorOf(handlerOf('agent:start')(null, { member, workspaceId: AV.wsOff }));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('无法启动「X」：所属插件在本工作空间已停用');
    expectNothingStarted();
  });

  it('闸在模型兜底之前：被拒的成员，其定义的模型绑定没有被兜底改写', async () => {
    // 兜底条件齐备（见 seedPluginDefWithoutModel 末尾两条断言）：闸要是挪到兜底之后，
    // 这里读到的就是 pid 而不是 null
    seedPluginDefWithoutModel('plugin:pg:noprov', 'N');
    seedMember('inst-noprov', AV.wsOff, 'plugin:pg:noprov');
    await expect(handlerOf('agent:start')(null, { member: getMemberByInstanceId('inst-noprov'), workspaceId: AV.wsOff }))
      .rejects.toThrow('无法启动「N」：所属插件在本工作空间已停用');
    expect(getAgentDefinition('plugin:pg:noprov')!.modelProviderId).toBeNull();
    expectNothingStarted();
  });

  it('反向对照：插件启用的成员照常启动', async () => {
    const res = await handlerOf('agent:start')(null, { member: getMemberByInstanceId(AV.instOn)!, workspaceId: AV.wsOn });
    expect(res).toEqual({ instanceId: AV.instOn });
    expect(agentRunners.has(AV.instOn)).toBe(true);
  });

  it('定义不存在 → 报「未找到 agent 定义」（既有守卫在闸之前）', async () => {
    await expect(handlerOf('agent:start')(null, { member: { agentDefinitionId: 'def-nope' }, workspaceId: AV.wsOff }))
      .rejects.toThrow('未找到 agent 定义');
    expectNothingStarted();
  });
});

describe('workspace:setDefaultAgent（设为默认智能体）', () => {
  it('不可用 → 拒绝（设默认那句），默认智能体零写入', async () => {
    const err = await errorOf(handlerOf('workspace:setDefaultAgent')(null, AV.wsOff, AV.instOff));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('「X」所属插件在本工作空间已停用，不能设为默认智能体');
    expect(defaultAgentOf(AV.wsOff)).toBeNull();
  });

  it('传 null 照常清除', async () => {
    await handlerOf('workspace:setDefaultAgent')(null, AV.wsOff, AV.instCust);
    expect(defaultAgentOf(AV.wsOff)).toBe(AV.instCust);

    await expect(handlerOf('workspace:setDefaultAgent')(null, AV.wsOff, null)).resolves.toEqual({ ok: true });
    expect(defaultAgentOf(AV.wsOff)).toBeNull();
  });

  it('反向对照：自定义成员、插件启用的成员照常设为默认', async () => {
    await expect(handlerOf('workspace:setDefaultAgent')(null, AV.wsOff, AV.instCust)).resolves.toEqual({ ok: true });
    expect(defaultAgentOf(AV.wsOff)).toBe(AV.instCust);
    await expect(handlerOf('workspace:setDefaultAgent')(null, AV.wsOn, AV.instOn)).resolves.toEqual({ ok: true });
    expect(defaultAgentOf(AV.wsOn)).toBe(AV.instOn);
  });
});

describe('team:create / team:addMember / team:setLeader（团队）', () => {
  /** 用真实 createTeam 建团队「T」= [inst-cust, 自定义成员 B]，队长 inst-cust */
  function seedTeamT(): string {
    const b = seedCustomMember('cust-b', 'B', 'inst-cust-b');
    return createTeam(AV.wsOff, 'T', '', [AV.instCust, b], AV.instCust).id;
  }

  it('team:create：成员里有不可用成员 → 拒绝，团队与成员关系零写入', async () => {
    const err = await errorOf(handlerOf('team:create')(null, AV.wsOff, {
      name: '新队', memberInstanceIds: [AV.instCust, AV.instOff], leaderInstanceId: AV.instCust,
    }));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('「X」所属插件在本工作空间已停用，不能加入团队或设为队长');
    expect(teamCount(AV.wsOff)).toBe(0);
    expect(allTeamMemberCount()).toBe(0);
  });

  it('team:create：只有队长不可用 → 同样拒绝（队长也算成员）', async () => {
    const b = seedCustomMember('cust-b', 'B', 'inst-cust-b');
    // 队长不在成员清单里：只判成员清单会漏掉它（随后 createTeam 报的是「leader 必须在团队成员集内」）
    const err = await errorOf(handlerOf('team:create')(null, AV.wsOff, {
      name: '新队', memberInstanceIds: [AV.instCust, b], leaderInstanceId: AV.instOff,
    }));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('「X」所属插件在本工作空间已停用，不能加入团队或设为队长');
    expect(teamCount(AV.wsOff)).toBe(0);
  });

  it('team:addMember / team:setLeader：不可用 → 拒绝，团队与成员关系零写入', async () => {
    const teamId = seedTeamT();

    const addErr = await errorOf(handlerOf('team:addMember')(null, teamId, AV.instOff));
    expect(addErr).toBeInstanceOf(AgentUnavailableError);
    expect((addErr as Error).message).toBe('「X」所属插件在本工作空间已停用，不能加入团队或设为队长');
    expect(teamMemberCount(teamId)).toBe(2);

    const leaderErr = await errorOf(handlerOf('team:setLeader')(null, teamId, AV.instOff));
    expect(leaderErr).toBeInstanceOf(AgentUnavailableError);
    expect((leaderErr as Error).message).toBe('「X」所属插件在本工作空间已停用，不能加入团队或设为队长');
    expect(leaderOf(teamId)).toBe(AV.instCust);
  });

  it('反向对照：可用成员照常建团 / 加成员 / 换队长', async () => {
    const teamId = seedTeamT();
    const c = seedCustomMember('cust-c', 'C', 'inst-cust-c');

    await expect(handlerOf('team:addMember')(null, teamId, c)).resolves.toEqual({ ok: true });
    expect(teamMemberCount(teamId)).toBe(3);
    await expect(handlerOf('team:setLeader')(null, teamId, 'inst-cust-b')).resolves.toEqual({ ok: true });
    expect(leaderOf(teamId)).toBe('inst-cust-b');

    // 建团入口：可用成员经 team:create 照常建团（队长同时在成员清单里——判两次也无妨）
    const created = (await handlerOf('team:create')(null, AV.wsOff, {
      name: '第二队', memberInstanceIds: [AV.instCust, c], leaderInstanceId: c,
    })) as { members: unknown[] };
    expect(created.members).toHaveLength(2);
    expect(listTeams(AV.wsOff)).toHaveLength(2);
  });
});

describe('服务层原语不加闸（R3）', () => {
  it('服务层原语不加闸（R3）：addMember / createTeam 对不可用的插件智能体照常成功', async () => {
    seedPluginAgentDef('plugin:pg:z', 'Z');
    const added = await addMember(AV.wsOff, 'plugin:pg:z', '@z:local');
    expect(added.unavailableReason).toBe('plugin_disabled');      // 加得进来，按判定不可用
    expect(createTeam(AV.wsOff, '原语', '', [AV.instCust, AV.instOff], AV.instCust).members).toHaveLength(2);
  });

  it('团队原语同理：addTeamMember / setLeader 对不可用的插件智能体照常成功（镜像落位 / 引导 / 预置团队直接调它们）', () => {
    const teamId = createTeam(AV.wsOff, '原语', '', [AV.instCust, AV.instOff], AV.instCust).id;
    seedPluginAgentDef('plugin:pg:z', 'Z');
    seedMember('inst-z', AV.wsOff, 'plugin:pg:z');   // 另一个不可用的插件智能体成员，还不在队里

    expect(() => addTeamMember(teamId, 'inst-z')).not.toThrow();
    expect(teamMemberCount(teamId)).toBe(3);
    expect(() => setLeader(teamId, AV.instOff)).not.toThrow();
    expect(leaderOf(teamId)).toBe(AV.instOff);
  });
});
