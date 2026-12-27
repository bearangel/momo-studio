// renderer/src/lib/session-launcher-model.test.ts
//
// 发起器纯视图模型与克隆目标推导单测（spec 2026-12-14 §3.2 / §3.4 / §4.4，Task 2）：
//   - Review Focus #3：插件停用时已置顶单 Agent 与含它的临时组合在全部分段与搜索池隐藏，重新启用自动恢复
//   - 团队队长不可用隐藏团队，非队长成员不可用团队仍可用
//   - 推荐页补齐规则：< 7 补齐不重复团队（至多 2 条）+ 智能体到 7；>= 7 补齐为空
//   - recent 自动去重已在 pinned 中的同键条目
//   - searchLauncherItems（裁定 D3）：搜索池并集无重复、模糊/子串高亮区间、超 10 条截断
//   - deriveCloneTarget（Review Focus #5）：挂团 / 队长不可用 / 无团原 leader 不可用或已移出绝不静默换人 / 多成员带 groupId
import { describe, it, expect } from 'vitest';
import type {
  AgentDefinition,
  SessionMemberInfo,
  SessionSummary,
  Team,
  WorkspaceAgentMember,
} from '../ipc/types';
import type { LauncherPrefs } from './session-launcher-prefs';
import {
  resolveLauncherCollections,
  searchLauncherItems,
  deriveCloneTarget,
} from './session-launcher-model';

function mkMember(
  instanceId: string,
  agentName: string,
  opts?: {
    defId?: string;
    iconEmoji?: string;
    lastRunning?: boolean;
    unavailableReason?: 'plugin_disabled' | null;
  },
): WorkspaceAgentMember {
  return {
    instanceId,
    workspaceId: 'ws-1',
    agentDefinitionId: opts?.defId ?? `def-${instanceId}`,
    agentUserId: `agent:${instanceId}`,
    agentName,
    iconEmoji: opts?.iconEmoji ?? '🤖',
    hasApiKeyOverride: false,
    lastRunning: opts?.lastRunning ?? true,
    createdAt: '2026-12-14T00:00:00.000Z',
    unavailableReason: opts?.unavailableReason ?? null,
  };
}

function mkDef(
  id: string,
  name: string,
  opts?: { description?: string; iconEmoji?: string; unavailableReason?: 'plugin_disabled' | null },
): AgentDefinition {
  return {
    id,
    name,
    slug: id,
    version: '1.0.0',
    runtime: 'builtin',
    systemPrompt: '',
    defaultTools: [],
    source: 'custom',
    description: opts?.description ?? '',
    iconEmoji: opts?.iconEmoji ?? '🤖',
    workspaceId: null,
    modelProviderId: 'p1',
    modelName: 'gpt',
    unavailableReason: opts?.unavailableReason ?? null,
  };
}

function mkTeam(
  id: string,
  name: string,
  leader: WorkspaceAgentMember,
  others: WorkspaceAgentMember[] = [],
  iconEmoji = '🚀',
): Team {
  return {
    id,
    workspaceId: 'ws-1',
    name,
    iconEmoji,
    leaderInstanceId: leader.instanceId,
    members: [leader, ...others],
    createdAt: '2026-12-14T00:00:00.000Z',
  };
}

function mkSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    id: 'sess-1',
    workspaceId: 'ws-1',
    title: '测试会话',
    titleAuto: false,
    kind: 'chat',
    lastMessageAt: 1000,
    pinnedAt: null,
    groupId: null,
    groupName: null,
    sessionType: 'collab',
    teamId: null,
    teamName: null,
    delegationRole: null,
    readOnly: false,
    taskId: null,
    members: [],
    ...overrides,
  };
}

function mkSessionMember(
  instanceId: string,
  agentName: string,
  opts?: { isLeader?: boolean; unavailableReason?: 'plugin_disabled' | null },
): SessionMemberInfo {
  return {
    instanceId,
    agentName,
    iconEmoji: '🤖',
    lastRunning: true,
    isLeader: opts?.isLeader ?? false,
    unavailableReason: opts?.unavailableReason ?? null,
  };
}

describe('resolveLauncherCollections', () => {
  // Review Focus #3：插件总闸硬规则——读时隐藏 + 启用自动恢复，绝不泄露禁用插件智能体
  it('插件停用时，已置顶单 Agent 与含它的临时组合在 pinned/recent/agents/searchablePool 全部隐藏；重新启用后原样恢复', () => {
    const a1 = mkMember('a1', '通用助手');
    const aPluginOff = mkMember('a-plug', '插件专家', { unavailableReason: 'plugin_disabled' });
    const a2 = mkMember('a2', '架构师');

    const prefs: LauncherPrefs = {
      pinned: [
        { key: 'agent:a-plug', preset: { kind: 'agent', instanceId: 'a-plug' }, pinnedAt: 100 },
        {
          key: 'members:a1:a-plug',
          preset: { kind: 'members', instanceIds: ['a1', 'a-plug'], leaderInstanceId: 'a1' },
          pinnedAt: 200,
        },
        { key: 'agent:a1', preset: { kind: 'agent', instanceId: 'a1' }, pinnedAt: 300 },
      ],
      recent: [
        { key: 'agent:a-plug', preset: { kind: 'agent', instanceId: 'a-plug' }, usedAt: 400 },
        {
          key: 'members:a2:a-plug',
          preset: { kind: 'members', instanceIds: ['a2', 'a-plug'], leaderInstanceId: 'a2' },
          usedAt: 500,
        },
      ],
    };

    // 插件停用态：a-plug 及其所在组合全部隐藏
    const disabledRes = resolveLauncherCollections({
      members: [a1, aPluginOff, a2],
      teams: [],
      definitions: [
        mkDef('def-a1', '通用助手'),
        mkDef('def-a-plug', '插件专家', { unavailableReason: 'plugin_disabled' }),
        mkDef('def-a2', '架构师'),
        mkDef('def-not-joined-off', '未加入插件智体', { unavailableReason: 'plugin_disabled' }),
        mkDef('def-not-joined-on', '未加入普通智体'),
      ],
      defaultAgentInstanceId: 'a1',
      prefs,
    });

    expect(disabledRes.pinned.map((x) => x.key)).toEqual(['agent:a1']);
    expect(disabledRes.recent).toEqual([]);
    expect(disabledRes.agents.map((x) => x.key)).toEqual(['agent:a1', 'agent:a2']);
    expect(disabledRes.searchablePool.map((x) => x.key)).toEqual(['agent:a1', 'agent:a2']);
    expect(disabledRes.notJoinedDefs.map((d) => d.id)).toEqual(['def-not-joined-on']);

    // 插件重新启用态（prefs 未变，仅 unavailableReason 变 null）：全部原样恢复
    const aPluginOn = mkMember('a-plug', '插件专家', { unavailableReason: null });
    const enabledRes = resolveLauncherCollections({
      members: [a1, aPluginOn, a2],
      teams: [],
      definitions: [
        mkDef('def-a1', '通用助手'),
        mkDef('def-a-plug', '插件专家', { unavailableReason: null }),
        mkDef('def-a2', '架构师'),
      ],
      defaultAgentInstanceId: 'a1',
      prefs,
    });

    expect(enabledRes.pinned.map((x) => x.key)).toEqual([
      'agent:a-plug',
      'members:a1:a-plug',
      'agent:a1',
    ]);
    expect(enabledRes.recent.map((x) => x.key)).toEqual(['members:a2:a-plug']);
    expect(enabledRes.agents.map((x) => x.key)).toEqual(['agent:a1', 'agent:a-plug', 'agent:a2']);
    expect(enabledRes.searchablePool.map((x) => x.key)).toEqual([
      'agent:a1',
      'agent:a-plug',
      'agent:a2',
      'members:a1:a-plug',
      'members:a2:a-plug',
    ]);
  });

  it('团队队长不可用时从全部列表隐藏；非队长成员不可用时团队仍可用', () => {
    const okLeader = mkMember('l-ok', '可用队长');
    const badLeader = mkMember('l-bad', '停用队长', { unavailableReason: 'plugin_disabled' });
    const badMember = mkMember('m-bad', '停用队员', { unavailableReason: 'plugin_disabled' });
    const okMember = mkMember('m-ok', '可用队员');

    const teamHidden = mkTeam('t-hidden', '队长停用团', badLeader, [okMember]);
    const teamAlive = mkTeam('t-alive', '队员停用团', okLeader, [badMember, okMember]);

    const res = resolveLauncherCollections({
      members: [okLeader, badLeader, badMember, okMember],
      teams: [teamHidden, teamAlive],
      definitions: [],
      defaultAgentInstanceId: null,
      prefs: {
        pinned: [
          { key: 'team:t-hidden', preset: { kind: 'team', teamId: 't-hidden' }, pinnedAt: 10 },
          { key: 'team:t-alive', preset: { kind: 'team', teamId: 't-alive' }, pinnedAt: 20 },
        ],
        recent: [],
      },
    });

    expect(res.teams.map((t) => t.key)).toEqual(['team:t-alive']);
    expect(res.pinned.map((t) => t.key)).toEqual(['team:t-alive']);
    expect(res.searchablePool.some((x) => x.key === 'team:t-hidden')).toBe(false);
    // 非队长停用成员不泄露进团队描述与人数统计
    const alive = res.teams[0]!;
    expect(alive.memberCount).toBe(2);
    expect(alive.description).not.toContain('停用队员');
  });

  it('推荐页补齐：pinned + recent < 7 时顺延补齐不重复团队（至多 2 条）与智能体到总计 7 条；>= 7 时补齐为空', () => {
    const agents = Array.from({ length: 8 }, (_, i) => mkMember(`a${i + 1}`, `智体${i + 1}`));
    const t1 = mkTeam('t1', '团队1', agents[0]!);
    const t2 = mkTeam('t2', '团队2', agents[1]!);
    const t3 = mkTeam('t3', '团队3', agents[2]!);

    // 场景 1：pinned=1(t1), recent=1(a1) → 已有 2 条，需补 5 条：先补至多 2 条不重复团队(t2, t3)，再补 3 条不重复智体(a2, a3, a4)
    const fillRes = resolveLauncherCollections({
      members: agents,
      teams: [t1, t2, t3],
      definitions: [],
      defaultAgentInstanceId: 'a1',
      prefs: {
        pinned: [{ key: 'team:t1', preset: { kind: 'team', teamId: 't1' }, pinnedAt: 1 }],
        recent: [{ key: 'agent:a1', preset: { kind: 'agent', instanceId: 'a1' }, usedAt: 2 }],
      },
    });
    expect(fillRes.pinned).toHaveLength(1);
    expect(fillRes.recent).toHaveLength(1);
    expect(fillRes.recommendedFillTeams.map((x) => x.key)).toEqual(['team:t2', 'team:t3']);
    expect(fillRes.recommendedFillAgents.map((x) => x.key)).toEqual([
      'agent:a2',
      'agent:a3',
      'agent:a4',
    ]);
    expect(
      fillRes.pinned.length +
        fillRes.recent.length +
        fillRes.recommendedFillTeams.length +
        fillRes.recommendedFillAgents.length,
    ).toBe(7);

    // 场景 2：pinned=4, recent=3 → 总计 7 条，补齐数组均为空
    const fullRes = resolveLauncherCollections({
      members: agents,
      teams: [t1, t2, t3],
      definitions: [],
      defaultAgentInstanceId: null,
      prefs: {
        pinned: [
          { key: 'agent:a1', preset: { kind: 'agent', instanceId: 'a1' }, pinnedAt: 1 },
          { key: 'agent:a2', preset: { kind: 'agent', instanceId: 'a2' }, pinnedAt: 2 },
          { key: 'agent:a3', preset: { kind: 'agent', instanceId: 'a3' }, pinnedAt: 3 },
          { key: 'agent:a4', preset: { kind: 'agent', instanceId: 'a4' }, pinnedAt: 4 },
        ],
        recent: [
          { key: 'agent:a5', preset: { kind: 'agent', instanceId: 'a5' }, usedAt: 5 },
          { key: 'agent:a6', preset: { kind: 'agent', instanceId: 'a6' }, usedAt: 6 },
          { key: 'agent:a7', preset: { kind: 'agent', instanceId: 'a7' }, usedAt: 7 },
        ],
      },
    });
    expect(fullRes.recommendedFillTeams).toEqual([]);
    expect(fullRes.recommendedFillAgents).toEqual([]);
  });

  it('recent 自动去重已在 pinned 中的同键条目；默认智能体排在 agents 首位', () => {
    const a1 = mkMember('a1', '甲');
    const a2 = mkMember('a2', '乙');
    const res = resolveLauncherCollections({
      members: [a1, a2],
      teams: [],
      definitions: [],
      defaultAgentInstanceId: 'a2',
      prefs: {
        pinned: [{ key: 'agent:a1', preset: { kind: 'agent', instanceId: 'a1' }, pinnedAt: 10 }],
        recent: [
          { key: 'agent:a1', preset: { kind: 'agent', instanceId: 'a1' }, usedAt: 50 },
          { key: 'agent:a2', preset: { kind: 'agent', instanceId: 'a2' }, usedAt: 40 },
        ],
      },
    });

    expect(res.pinned.map((x) => x.key)).toEqual(['agent:a1']);
    expect(res.recent.map((x) => x.key)).toEqual(['agent:a2']);
    expect(res.agents.map((x) => x.key)).toEqual(['agent:a2', 'agent:a1']);
    expect(res.agents[0]!.isDefault).toBe(true);
    expect(res.agents[1]!.isDefault).toBe(false);
  });
});

describe('searchLauncherItems（裁定 D3）', () => {
  it('跨团队/智能体/临时组合搜索且无重复，输出名称与描述高亮区间', () => {
    const a1 = mkMember('a1', '架构设计专家');
    const a2 = mkMember('a2', '前端开发');
    const t1 = mkTeam('t1', '核心研发团队', a1, [a2]);

    const { searchablePool } = resolveLauncherCollections({
      members: [a1, a2],
      teams: [t1],
      definitions: [
        mkDef('def-a1', '架构设计专家', { description: '擅长系统拆解与高可用设计' }),
        mkDef('def-a2', '前端开发', { description: '负责 React 界面实现' }),
      ],
      defaultAgentInstanceId: null,
      prefs: {
        pinned: [
          { key: 'agent:a1', preset: { kind: 'agent', instanceId: 'a1' }, pinnedAt: 1 },
          {
            key: 'members:a1:a2',
            preset: { kind: 'members', instanceIds: ['a1', 'a2'], leaderInstanceId: 'a1' },
            pinnedAt: 2,
          },
        ],
        recent: [{ key: 'team:t1', preset: { kind: 'team', teamId: 't1' }, usedAt: 3 }],
      },
    });

    // 无重复键：team:t1 + agent:a1 + agent:a2 + members:a1:a2 共 4 条
    expect(searchablePool.map((x) => x.key)).toEqual([
      'team:t1',
      'agent:a1',
      'agent:a2',
      'members:a1:a2',
    ]);

    // 跳字搜「架专」命中 a1 与 members 组合名称，nameRanges 精确标出跳字区间
    const fuzzyRes = searchLauncherItems(searchablePool, '架专');
    expect(fuzzyRes.truncated).toBe(false);
    expect(fuzzyRes.items.some((r) => r.item.key === 'agent:a1')).toBe(true);
    expect(fuzzyRes.items.some((r) => r.item.key === 'members:a1:a2')).toBe(true);
    const a1Hit = fuzzyRes.items.find((r) => r.item.key === 'agent:a1')!;
    expect(a1Hit.nameRanges).toEqual([
      [0, 1],
      [4, 5],
    ]);

    // 描述子串搜「React」命中 a2，descRanges 精确标出子串区间
    const descRes = searchLauncherItems(searchablePool, 'React');
    expect(descRes.items).toHaveLength(1);
    expect(descRes.items[0]!.item.key).toBe('agent:a2');
    expect(descRes.items[0]!.descRanges).toEqual([[3, 8]]);
  });

  it('超过 10 条命中时截断为 10 条并标记 truncated=true 与完整 totalMatched', () => {
    const members = Array.from({ length: 14 }, (_, i) => mkMember(`dev-${i}`, `研发助手${i + 1}`));
    const { searchablePool } = resolveLauncherCollections({
      members,
      teams: [],
      definitions: [],
      defaultAgentInstanceId: null,
      prefs: { pinned: [], recent: [] },
    });

    const res = searchLauncherItems(searchablePool, '研发');
    expect(res.items).toHaveLength(10);
    expect(res.totalMatched).toBe(14);
    expect(res.truncated).toBe(true);
  });
});

describe('deriveCloneTarget（Review Focus #5）', () => {
  it('挂团会话且队长可用 → 返回 team 目标与原 groupId', () => {
    const l = mkMember('l1', '队长');
    const m = mkMember('m1', '队员');
    const team = mkTeam('team-1', '研发团', l, [m]);
    const session = mkSession({ teamId: 'team-1', teamName: '研发团', groupId: 'grp-1' });

    const res = deriveCloneTarget(session, [l, m], [team]);
    expect(res).toEqual({
      ok: true,
      target: { type: 'team', teamId: 'team-1' },
      groupId: 'grp-1',
    });
  });

  it('挂团会话队长不可用或团队已解散 → 返回 ok: false', () => {
    const badLeader = mkMember('l1', '停用队长', { unavailableReason: 'plugin_disabled' });
    const okMember = mkMember('m1', '队员');
    const team = mkTeam('team-1', '研发团', badLeader, [okMember]);

    const resDisabled = deriveCloneTarget(
      mkSession({ teamId: 'team-1' }),
      [badLeader, okMember],
      [team],
    );
    expect(resDisabled.ok).toBe(false);

    const resDeleted = deriveCloneTarget(mkSession({ teamId: 'team-gone' }), [okMember], [team]);
    expect(resDeleted.ok).toBe(false);
  });

  it('无团会话原 leader 不可用或已移出 → 返回 ok: false，绝不静默换人', () => {
    const badLeader = mkMember('l1', '原队长', { unavailableReason: 'plugin_disabled' });
    const okMember = mkMember('m2', '队员');

    // 情形 A：原 leader 插件已停用
    const sDisabled = mkSession({
      members: [
        mkSessionMember('l1', '原队长', { isLeader: true, unavailableReason: 'plugin_disabled' }),
        mkSessionMember('m2', '队员', { isLeader: false }),
      ],
    });
    expect(deriveCloneTarget(sDisabled, [badLeader, okMember], []).ok).toBe(false);

    // 情形 B：原 leader 已移出工作空间（不在 members 列表中）
    const sRemovedFromWs = mkSession({
      members: [
        mkSessionMember('l-gone', '已删队长', { isLeader: true }),
        mkSessionMember('m2', '队员', { isLeader: false }),
      ],
    });
    expect(deriveCloneTarget(sRemovedFromWs, [okMember], []).ok).toBe(false);

    // 情形 C：原 leader 已移出导致 SQLite JOIN 后 session.members 里只剩非 leader
    const sLeaderMissingFromJoin = mkSession({
      members: [mkSessionMember('m2', '队员', { isLeader: false })],
    });
    expect(deriveCloneTarget(sLeaderMissingFromJoin, [okMember], []).ok).toBe(false);
  });

  it('正常无团多成员会话 → 返回 members 目标并保留原 groupId；单成员返回 agent 目标', () => {
    const a = mkMember('a', '队长');
    const b = mkMember('b', '队员');

    const multi = mkSession({
      groupId: 'g-42',
      members: [
        mkSessionMember('a', '队长', { isLeader: true }),
        mkSessionMember('b', '队员', { isLeader: false }),
      ],
    });
    expect(deriveCloneTarget(multi, [a, b], [])).toEqual({
      ok: true,
      target: { type: 'members', instanceIds: ['a', 'b'], leaderInstanceId: 'a' },
      groupId: 'g-42',
    });

    const single = mkSession({
      groupId: null,
      members: [mkSessionMember('a', '队长', { isLeader: true })],
    });
    expect(deriveCloneTarget(single, [a, b], [])).toEqual({
      ok: true,
      target: { type: 'agent', instanceId: 'a' },
      groupId: null,
    });
  });

  it('task_execution 会话返回 ok: false', () => {
    const a = mkMember('a', '队长');
    const taskSession = mkSession({
      kind: 'task_execution',
      members: [mkSessionMember('a', '队长', { isLeader: true })],
    });
    expect(deriveCloneTarget(taskSession, [a], []).ok).toBe(false);
  });

  it('远端绑定会话（remote 投影在场）→ ok: false 且带明确错误文案（菜单项已隐藏，这是兜底；任务 12）', () => {
    const remoteSession = mkSession({
      members: [],
      remote: {
        origin: 'delegation',
        groupId: 'g-1',
        nodeId: 'n1',
        nodeName: '办公机',
        workspaceName: '投标项目部',
        state: 'live',
        agents: [],
      },
    } as Partial<SessionSummary>);
    const res = deriveCloneTarget(remoteSession, [], []);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe('远端会话不支持用相同成员新开会话');
  });
});
