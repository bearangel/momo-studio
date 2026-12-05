// electron/tests/agent/resource-ops-availability.test.ts
//
// agent 工具的 addMember / createTeam（resource-ops）对不可用的插件智能体提前拒绝——回归锁
//（计划 2026-12-05-plugin-master-switch-agents Task 4；设计
// docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3.3(b)）。
//
// 锁：经 executeResourceOp 调这两个 op，所属插件在本工作空间已停用的插件智能体——
//   - addMember：抛 `所属插件在本工作空间已停用，无法加入：「X」`，成员行零写入。闸在幂等返回
//     （「已是成员 → 返回既有成员」）**之前**：夹具里的 X 本来就是 ws-off 的成员，不拦的话这条
//     调用会静默返回既有成员。按 id 与按 slug 解析出的定义都判。
//   - createTeam：抛 `「X」所属插件在本工作空间已停用，不能加入团队或设为队长`，团队与成员关系
//     零写入；队长也算成员（只有队长不可用时同样拒绝）。
//   - 反向对照：自定义的 / 插件启用的照常加入、建团（防「判定恒不可用」式误伤）。
//
// 真库 + 夹具（availability-fixture）；resource-ops / crud / team / 判定函数都是生产实现，零业务
// mock——这两个 op 不碰运行时，只需要 logger 打桩（不刷屏）。写法同 tests/agent/resource-ops.test.ts。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { executeResourceOp } from '../../src/main/agent/resource-ops';
import { listMembers } from '../../src/main/agent/agent-queries';
import { listTeams } from '../../src/main/agent/team';
import { AgentUnavailableError } from '../../src/main/agent/definition-availability';
import {
  AV,
  seedPluginAgentDef,
  seedCustomDef,
  seedMember,
  setupAvailabilityWorld,
  teardownAvailabilityWorld,
} from './availability-fixture';

let tmpRoot = '';

beforeEach(() => {
  tmpRoot = setupAvailabilityWorld();
});

afterEach(() => {
  teardownAvailabilityWorld(tmpRoot);
});

describe('addMember / createTeam（agent 工具）', () => {
  it('addMember / createTeam（agent 工具）：不可用 → 拒绝且零副作用', async () => {
    const before = listMembers(AV.wsOff).length;
    await expect(executeResourceOp('addMember', { definitionIdOrSlug: AV.pluginDef }, AV.wsOff))
      .rejects.toThrow('所属插件在本工作空间已停用，无法加入：「X」');
    expect(listMembers(AV.wsOff).some((m) => m.agentDefinitionId === AV.pluginDef && m.agentName === 'X')).toBe(true); // 仍只有夹具那一个
    expect(listMembers(AV.wsOff)).toHaveLength(before);
    await expect(executeResourceOp('createTeam', { name: 'T', memberInstanceIds: [AV.instCust, AV.instOff], leaderInstanceId: AV.instCust }, AV.wsOff))
      .rejects.toThrow('「X」所属插件在本工作空间已停用，不能加入团队或设为队长');
    expect(listTeams(AV.wsOff)).toHaveLength(0);
  });

  it('addMember：尚未加入的插件智能体拒绝——文案全等、抛的是 AgentUnavailableError，成员行零写入；按 slug 解析同样被拒', async () => {
    seedPluginAgentDef('plugin:pg:z', 'Z');
    const err = await executeResourceOp('addMember', { definitionIdOrSlug: 'plugin:pg:z' }, AV.wsOff).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AgentUnavailableError);
    // toThrow(字符串) 只做子串匹配——前后多出字也过，文案在这里做全等
    expect((err as Error).message).toBe('所属插件在本工作空间已停用，无法加入：「Z」');
    expect(listMembers(AV.wsOff)).toHaveLength(2);   // 只有夹具的 inst-off / inst-cust

    await expect(executeResourceOp('addMember', { definitionIdOrSlug: 'z' }, AV.wsOff))
      .rejects.toThrow('所属插件在本工作空间已停用，无法加入：「Z」');
    expect(listMembers(AV.wsOff)).toHaveLength(2);
  });

  it('createTeam：只有队长不可用 → 同样拒绝（队长也算成员）', async () => {
    seedCustomDef('cust-b', 'B');
    seedMember('inst-cust-b', AV.wsOff, 'cust-b');
    await expect(
      executeResourceOp(
        'createTeam',
        { name: 'T', memberInstanceIds: [AV.instCust, 'inst-cust-b'], leaderInstanceId: AV.instOff },
        AV.wsOff,
      ),
    ).rejects.toThrow('「X」所属插件在本工作空间已停用，不能加入团队或设为队长');
    expect(listTeams(AV.wsOff)).toHaveLength(0);
  });

  it('反向对照：自定义的 / 插件启用的照常加入、建团', async () => {
    seedCustomDef('cust-w', 'W');
    const added = (await executeResourceOp('addMember', { definitionIdOrSlug: 'cust-w' }, AV.wsOff)) as {
      instanceId: string;
      agentName: string;
    };
    expect(added.agentName).toBe('W');
    expect(listMembers(AV.wsOff)).toHaveLength(3);
    const team = (await executeResourceOp(
      'createTeam',
      { name: 'T', memberInstanceIds: [AV.instCust, added.instanceId], leaderInstanceId: AV.instCust },
      AV.wsOff,
    )) as { teamId: string; memberCount: number };
    expect(team.memberCount).toBe(2);
    expect(listTeams(AV.wsOff)).toHaveLength(1);

    // 插件启用的工作空间里，同一个插件智能体照常加入
    seedPluginAgentDef('plugin:pg:z', 'Z');
    const z = (await executeResourceOp('addMember', { definitionIdOrSlug: 'plugin:pg:z' }, AV.wsOn)) as { agentName: string };
    expect(z.agentName).toBe('Z');
    expect(listMembers(AV.wsOn)).toHaveLength(2);
  });

  it('定义不存在：照旧报「未找到 agent 定义」（闸在定义解析之后）', async () => {
    await expect(executeResourceOp('addMember', { definitionIdOrSlug: 'plugin:pg:nope' }, AV.wsOff))
      .rejects.toThrow('未找到 agent 定义');
    expect(listMembers(AV.wsOff)).toHaveLength(2);
  });
});
