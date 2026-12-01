// electron/tests/agent/preset-team.test.ts
//
// 预置团队组建编排层（spec 2026-11-30-builtin-shanhai-team §7.2 状态表；2026-12-01 阵容
// 数据化泛化——assemblePresetTeam(ws, roster, bindings)，山海小队只是 SHANHAI_ROSTER 一份阵容）：
//   1. 全新建队：四成员 def 未启用 → enablePresetWithJoin；团队名 / icon / leader /
//      默认 agent 落库一致，joinedInstanceIds = 四名新加入者
//   2. 绑定不被覆盖：def 已启用、成员不在 ws → 仅加入，既有 provider / model 原样保留
//      （入参绑定对该成员不消费、不校验——enablePresetDef 的 UPDATE 换绑语义未被旁路）
//   3. 重复点击幂等：同名团队已存在 → created=false + warning，teamId 与成员集不变
//   4. 外来同名团队不动：手工建的同名团队原样返回，成员集未被增删，预置 def 未被启用
//   5. 墨墨只补成员：def 已启用 + 成员已在 ws → 复用，绑定保持，joinedInstanceIds 不含墨墨
//   6. 缺绑定源头拒绝：未启用成员缺绑定 → throw（文案含 slug），零写入
//
// 补充（同一状态表 / 流程步骤的另一半，任务书六用例之外）：
//   7. 墨墨 def 已启用、成员不在 ws → 只补成员且绑定保持；新补的墨墨成为默认 agent
//   8. 工作空间已有默认 agent → 不被墨墨覆盖；既有别的成员不被拉进团队
//   9. 绑定指向不存在的供应商 → 预检源头拒绝、零写入（排在末位的成员也一样）
//   10. workspace 不存在 → throw
//
// 泛化（阵容数据化）：
//  11. 自定义阵容：团队名 / icon / 成员集 / leader / 同名 warning 全部取自 roster 入参
//  12. 阵容形状校验先于写库：队长不在名单 / 名单为空 / 名单不足两人 / 名字为空 →
//      throw 且零写入（否则成员逐个启用加入后才在建团前失败，留下半启用态）
//
// `preset.ts` 既有换绑语义零改动：依赖 preset.test.ts 原样通过作回归锁（本文件不 mock
// 任何依赖——真 DB + 真 YAML，momo-test-rules：业务逻辑用真实实现）。
//
// setUp 镜像 team-crud.test.ts（AP_USER_DATA_DIR → tmp + runMigrations + closeDb 先于
// rmSync）+ preset.test.ts（provider 行裸 SQL / suggestions Map 清理）；内置 YAML 目录指向
// 仓库 resources/agents（builtin-shanhai.test.ts 同源），启用链解析真 YAML。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { addMember, getAgentDefinition, listMembers } from '../../src/main/agent/crud';
import {
  setBuiltinAgentsDir,
  clearBuiltinSuggestionsForTest,
} from '../../src/main/agent/builtin';
import { enablePresetDef, enablePresetWithJoin } from '../../src/main/agent/preset';
import { createTeam, listTeams } from '../../src/main/agent/team';
import { getWorkspace, setDefaultAgent } from '../../src/main/workspace/crud';
import {
  assemblePresetTeam,
  SHANHAI_ROSTER,
  type PresetTeamBinding,
  type TeamRoster,
} from '../../src/main/agent/preset-team';

// 真身仓库资源目录（builtin-shanhai.test.ts 同源）——启用链解析真 YAML
const AGENTS_DIR = path.resolve(__dirname, '../../resources/agents');
const WS_ID = 'ws-shanhai';
const tmpRoot = path.join(os.tmpdir(), `ap-preset-team-${Date.now()}`);

// 名单 / 队长 / 团队名 / icon 的期望值以字面量再钉一遍——阵容常量漂移时本文件先红
const SHANHAI_TEAM_NAME = '山海小队';
const SHANHAI_TEAM_ICON = '⛰️';
const SHANHAI_MEMBER_SLUGS: readonly string[] = ['general-assistant', 'zouwu', 'yinglong', 'kaiming'];
const SHANHAI_LEADER_SLUG = 'general-assistant';

/** 四名成员的确定性 def id（preset.ts 规约 builtin-<slug>） */
const MEMBER_DEF_IDS: readonly string[] = SHANHAI_MEMBER_SLUGS.map((slug) => `builtin-${slug}`);
const LEADER_DEF_ID = `builtin-${SHANHAI_LEADER_SLUG}`;

/** 插入测试供应商行（model_providers）——enablePresetDef / 预检的 getProvider 校验依赖 */
function seedProvider(id: string): void {
  getDb().prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default, created_at, platform, preset_key)
     VALUES (?, '测试供应商', 'https://api.test/v1', ?, NULL, 0, datetime('now'), 'openai', NULL)`,
  ).run(id, `provider.${id}.api_key`);
}

/** 裸 SQL 插入一条 custom def（team-crud.test.ts 夹具形状）——「别的成员」用 */
function seedCustomDef(defId: string, slug: string): void {
  getDb().prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name)
     VALUES (?, ?, ?, '1', 'p', 'm')`,
  ).run(defId, defId.toUpperCase(), slug);
}

/** 四名成员的全量绑定（默认全部指向 prov-a / test-model） */
function allBindings(providerId = 'prov-a', modelName = 'test-model'): PresetTeamBinding[] {
  return SHANHAI_MEMBER_SLUGS.map((slug) => ({ slug, modelProviderId: providerId, modelName }));
}

function sortedIds(ids: readonly string[]): string[] {
  return [...ids].sort();
}

function sortedMemberDefIds(members: ReadonlyArray<{ agentDefinitionId: string }>): string[] {
  return members.map((m) => m.agentDefinitionId).sort();
}

function sortedMemberIds(members: ReadonlyArray<{ instanceId: string }>): string[] {
  return members.map((m) => m.instanceId).sort();
}

/** 零写入断言：名单内预置 def 未启用、ws 无成员、无团队 */
function expectZeroWrites(memberDefIds: readonly string[] = MEMBER_DEF_IDS): void {
  for (const defId of memberDefIds) {
    expect(getAgentDefinition(defId), `${defId} 不应被启用`).toBeNull();
  }
  expect(listMembers(WS_ID)).toHaveLength(0);
  expect(listTeams(WS_ID)).toEqual([]);
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  clearBuiltinSuggestionsForTest();
  setBuiltinAgentsDir(AGENTS_DIR);
  seedProvider('prov-a');

  // 外键依赖链：workspaces → agent_definitions → workspace_agent_members（team-crud 夹具）
  getDb().prepare(
    `INSERT INTO workspaces
       (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, ?, '', '/tmp', 0, '@owner:s', '📁')`,
  ).run(WS_ID, '山海测试空间');
});

afterEach(() => {
  closeDb();
  setBuiltinAgentsDir(null);
  clearBuiltinSuggestionsForTest();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('assemblePresetTeam — 全新建队', () => {
  it('四成员 def 未启用：created=true、warnings 空、名「山海小队」icon ⛰️、成员恰 4、leader 墨墨、joinedInstanceIds 4', async () => {
    const result = await assemblePresetTeam(WS_ID, SHANHAI_ROSTER, allBindings());

    expect(result.created).toBe(true);
    expect(result.warnings).toEqual([]);

    // 团队身份取自阵容入参（SHANHAI_ROSTER）；期望值以字面量钉死——阵容常量漂移时本条先红
    expect(result.team.name).toBe(SHANHAI_TEAM_NAME);
    expect(result.team.name).toBe('山海小队');
    expect(result.team.iconEmoji).toBe(SHANHAI_TEAM_ICON);
    expect(result.team.iconEmoji).toBe('⛰️');
    expect(result.team.workspaceId).toBe(WS_ID);
    expect(SHANHAI_ROSTER).toEqual({
      name: SHANHAI_TEAM_NAME,
      iconEmoji: SHANHAI_TEAM_ICON,
      memberSlugs: [...SHANHAI_MEMBER_SLUGS],
      leaderSlug: SHANHAI_LEADER_SLUG,
    });

    // 成员恰 4：四名预置 def 各一
    expect(result.team.members).toHaveLength(4);
    expect(sortedMemberDefIds(result.team.members)).toEqual(sortedIds(MEMBER_DEF_IDS));

    // leader 是墨墨成员实例（不是 def id、不是别的成员）
    const leader = result.team.members.find((m) => m.agentDefinitionId === LEADER_DEF_ID);
    expect(leader, '团队里应有墨墨成员').toBeDefined();
    expect(result.team.leaderInstanceId).toBe(leader!.instanceId);

    // joinedInstanceIds：本次新加入者 = 全部四名（编排层不启动 runtime，但成员按 addMember
    // 在线语义落库——在线只是可见性标记，不改变「本次新落 ws」的回报口径；字段如实回报，供
    // 调用方按需消费）
    expect(result.joinedInstanceIds).toHaveLength(4);
    expect(sortedIds(result.joinedInstanceIds)).toEqual(sortedMemberIds(result.team.members));

    // 落库一致（不只看返回值）：团队恰一支、ws 成员恰 4、默认 agent = 墨墨
    const teams = listTeams(WS_ID);
    expect(teams).toHaveLength(1);
    expect(teams[0]!.id).toBe(result.team.id);
    expect(listMembers(WS_ID)).toHaveLength(4);
    expect(getWorkspace(WS_ID)?.defaultAgentInstanceId).toBe(leader!.instanceId);

    // 状态表第一行：def 已启用、source=builtin、绑定取入参
    for (const defId of MEMBER_DEF_IDS) {
      const def = getAgentDefinition(defId);
      expect(def, `${defId} 应已落库`).not.toBeNull();
      expect(def!.source).toBe('builtin');
      expect(def!.modelProviderId).toBe('prov-a');
      expect(def!.modelName).toBe('test-model');
    }
  });
});

describe('assemblePresetTeam — 绑定不被覆盖（状态表第二行）', () => {
  it('def 已启用、成员不在 ws：仅加入，既有 provider / model 原样保留', async () => {
    // 资源库预启用驺吾（不经加入），绑定 A/X
    enablePresetDef({ slug: 'zouwu', modelProviderId: 'prov-a', modelName: 'model-x' });

    // 入参给驺吾一个「换了绑」的绑定——B 是不存在的供应商：编排层若拿它去走
    // enablePresetDef，既有 def 要么被 UPDATE 覆盖成 B/Y（换绑语义），要么因供应商
    // 不存在而报错；两者都不该发生（绑定对已启用的 def 不消费、不校验）
    const result = await assemblePresetTeam(
      WS_ID,
      SHANHAI_ROSTER,
      allBindings().map((b) =>
        b.slug === 'zouwu' ? { slug: 'zouwu', modelProviderId: 'prov-b-ghost', modelName: 'model-y' } : b,
      ),
    );

    // 驺吾成员在团队里（本次新加入 → agentUserId 为本地身份规约）
    const zouwu = result.team.members.find((m) => m.agentDefinitionId === 'builtin-zouwu');
    expect(zouwu, '驺吾成员应在团队里').toBeDefined();
    expect(result.created).toBe(true);
    expect(result.team.members).toHaveLength(4);
    expect(zouwu!.agentUserId).toMatch(/^agent-zouwu-/);

    // DB 行为准：绑定仍 A/X（agent:enablePreset 换绑语义未被旁路）
    const def = getAgentDefinition('builtin-zouwu');
    expect(def).not.toBeNull();
    expect(def!.modelProviderId).toBe('prov-a');
    expect(def!.modelName).toBe('model-x');

    // 成员是本次新加入的 → 计入 joinedInstanceIds（IPC 要给它启动 runtime）
    expect(result.joinedInstanceIds).toContain(zouwu!.instanceId);
    expect(result.joinedInstanceIds).toHaveLength(4);
  });
});

describe('assemblePresetTeam — 同名团队幂等', () => {
  it('重复点击：第二次 created=false、teamId 与成员集不变、warnings 含「已存在」、joinedInstanceIds 空', async () => {
    const first = await assemblePresetTeam(WS_ID, SHANHAI_ROSTER, allBindings());
    const memberIdsBefore = sortedMemberIds(first.team.members);

    const second = await assemblePresetTeam(WS_ID, SHANHAI_ROSTER, allBindings());

    expect(second.created).toBe(false);
    expect(second.team.id).toBe(first.team.id);
    expect(sortedMemberIds(second.team.members)).toEqual(memberIdsBefore);
    expect(second.warnings).toEqual([`${SHANHAI_TEAM_NAME}已存在，未重复创建`]);
    expect(second.warnings.join()).toContain('已存在');
    expect(second.joinedInstanceIds).toEqual([]);

    // 不产生第二支队伍、成员不重复落行
    expect(listTeams(WS_ID)).toHaveLength(1);
    expect(listMembers(WS_ID)).toHaveLength(4);
  });

  it('外来同名团队不动：手工建的同名团队原样返回 created=false，成员集未被增删', async () => {
    // 两名「别的成员」+ 手工同名团队（🚀）
    seedCustomDef('def-other-1', 'other-1');
    seedCustomDef('def-other-2', 'other-2');
    const other1 = (await addMember(WS_ID, 'def-other-1', 'agent-other-1-x')).instanceId;
    const other2 = (await addMember(WS_ID, 'def-other-2', 'agent-other-2-x')).instanceId;
    const foreign = createTeam(WS_ID, SHANHAI_TEAM_NAME, '🚀', [other1, other2], other1);

    const result = await assemblePresetTeam(WS_ID, SHANHAI_ROSTER, allBindings());

    // 返回的就是那支团队，原样未重建（icon / leader / 成员集全是用户手工值）
    expect(result.created).toBe(false);
    expect(result.team.id).toBe(foreign.id);
    expect(result.team.iconEmoji).toBe('🚀');
    expect(result.team.leaderInstanceId).toBe(other1);
    expect(sortedMemberIds(result.team.members)).toEqual(sortedIds([other1, other2]));
    expect(result.warnings).toEqual([`${SHANHAI_TEAM_NAME}已存在，未重复创建`]);
    expect(result.joinedInstanceIds).toEqual([]);

    // 不静默改用户团队 / 不动 ws：成员集仍是那两名别的成员，预置 def 一个都没被启用
    expect(listMembers(WS_ID)).toHaveLength(2);
    expect(listTeams(WS_ID)).toHaveLength(1);
    for (const defId of MEMBER_DEF_IDS) {
      expect(getAgentDefinition(defId), `${defId} 不应被启用`).toBeNull();
    }
    expect(getWorkspace(WS_ID)?.defaultAgentInstanceId).toBeNull();
  });
});

describe('assemblePresetTeam — 墨墨适用同一规则', () => {
  it('def 已启用 + 成员已在 ws：复用（状态表第三行），绑定仍 A/X，joinedInstanceIds 不含墨墨', async () => {
    // 真实用户路径：资源库启用墨墨并加入工作空间（顺带设为默认）
    const seeded = await enablePresetWithJoin({
      slug: SHANHAI_LEADER_SLUG,
      modelProviderId: 'prov-a',
      modelName: 'model-x',
      joinWorkspaceId: WS_ID,
      setAsDefault: true,
    });
    const momoInstanceId = seeded.member!.instanceId;

    // 入参给墨墨另一个模型名——不得覆盖
    const result = await assemblePresetTeam(WS_ID, SHANHAI_ROSTER, allBindings('prov-a', 'model-y'));

    // 墨墨成员复用（instanceId 不变、ws 里墨墨只有一行）且仍是 leader
    const momo = result.team.members.find((m) => m.agentDefinitionId === LEADER_DEF_ID);
    expect(momo, '团队里应有墨墨成员').toBeDefined();
    expect(momo!.instanceId).toBe(momoInstanceId);
    expect(listMembers(WS_ID).filter((m) => m.agentDefinitionId === LEADER_DEF_ID)).toHaveLength(1);
    expect(result.team.leaderInstanceId).toBe(momoInstanceId);

    // 绑定仍 A/X（入参 model-y 未覆盖）
    const def = getAgentDefinition(LEADER_DEF_ID);
    expect(def).not.toBeNull();
    expect(def!.modelProviderId).toBe('prov-a');
    expect(def!.modelName).toBe('model-x');

    // joinedInstanceIds 只含本次新加的三名队员
    expect(result.created).toBe(true);
    expect(result.team.members).toHaveLength(4);
    expect(result.joinedInstanceIds).toHaveLength(3);
    expect(result.joinedInstanceIds).not.toContain(momoInstanceId);
  });

  it('def 已启用、成员不在 ws：只补成员（绑定保持），新补的墨墨成为默认 agent', async () => {
    enablePresetDef({ slug: SHANHAI_LEADER_SLUG, modelProviderId: 'prov-a', modelName: 'model-x' });

    const result = await assemblePresetTeam(WS_ID, SHANHAI_ROSTER, allBindings('prov-a', 'model-y'));

    const momo = result.team.members.find((m) => m.agentDefinitionId === LEADER_DEF_ID);
    expect(momo, '团队里应有墨墨成员').toBeDefined();
    expect(momo!.agentUserId).toMatch(/^agent-general-assistant-/);
    expect(result.joinedInstanceIds).toContain(momo!.instanceId);
    expect(result.joinedInstanceIds).toHaveLength(4);

    // 绑定保持既有（入参 model-y 未覆盖）
    const def = getAgentDefinition(LEADER_DEF_ID);
    expect(def!.modelProviderId).toBe('prov-a');
    expect(def!.modelName).toBe('model-x');

    // 工作空间原无默认 → 新补的墨墨成员实例设默认
    expect(getWorkspace(WS_ID)?.defaultAgentInstanceId).toBe(momo!.instanceId);
  });
});

describe('assemblePresetTeam — 默认 agent 不覆盖', () => {
  it('工作空间已有默认 agent：不被墨墨覆盖；既有别的成员不被拉进团队', async () => {
    seedCustomDef('def-user-pick', 'user-pick');
    const picked = (await addMember(WS_ID, 'def-user-pick', 'agent-user-pick-x')).instanceId;
    setDefaultAgent(WS_ID, picked);

    const result = await assemblePresetTeam(WS_ID, SHANHAI_ROSTER, allBindings());

    expect(getWorkspace(WS_ID)?.defaultAgentInstanceId).toBe(picked);
    // 团队只含四名预置成员；ws 多出的那名既有成员仍在 ws、不在团队
    expect(result.team.members).toHaveLength(4);
    expect(sortedMemberDefIds(result.team.members)).toEqual(sortedIds(MEMBER_DEF_IDS));
    expect(listMembers(WS_ID)).toHaveLength(5);
    expect(result.joinedInstanceIds).toHaveLength(4);
    expect(result.joinedInstanceIds).not.toContain(picked);
  });
});

describe('assemblePresetTeam — 源头拒绝（校验先于写库，不留半启用态）', () => {
  it('缺绑定：未启用的 yinglong 没有绑定 → throw（文案含 yinglong），零写入', async () => {
    const partial = allBindings().filter((b) => b.slug !== 'yinglong');
    expect(partial).toHaveLength(3);

    await expect(assemblePresetTeam(WS_ID, SHANHAI_ROSTER, partial)).rejects.toThrow(/yinglong/);

    // yinglong 排第三位——逐个边写边校验会先启用墨墨与驺吾；预检必须先于任何写入
    for (const defId of MEMBER_DEF_IDS) {
      expect(getAgentDefinition(defId), `${defId} 不应被启用`).toBeNull();
    }
    expect(listMembers(WS_ID)).toHaveLength(0);
    expect(listTeams(WS_ID)).toEqual([]);
  });

  it('绑定指向不存在的供应商：throw（文案含供应商不存在），排在末位的成员也一样零写入', async () => {
    const ghost = allBindings().map((b) =>
      b.slug === 'kaiming' ? { slug: 'kaiming', modelProviderId: 'prov-ghost', modelName: 'm' } : b,
    );

    await expect(assemblePresetTeam(WS_ID, SHANHAI_ROSTER, ghost)).rejects.toThrow(/供应商不存在/);

    for (const defId of MEMBER_DEF_IDS) {
      expect(getAgentDefinition(defId), `${defId} 不应被启用`).toBeNull();
    }
    expect(listMembers(WS_ID)).toHaveLength(0);
    expect(listTeams(WS_ID)).toEqual([]);
  });

  it('workspace 不存在：throw', async () => {
    await expect(assemblePresetTeam('no-such-ws', SHANHAI_ROSTER, allBindings())).rejects.toThrow(/未找到 workspace/);
  });
});

// ── 阵容数据化（2026-12-01 泛化）：山海之外的 roster 走同一原语，团队身份全取自入参 ──
describe('assemblePresetTeam — 阵容数据化', () => {
  /** 两名有真 YAML 的预置组成的自定义阵容（队长刻意不是名单首位） */
  const SCOUT_ROSTER: TeamRoster = {
    name: '侦查组',
    iconEmoji: '🔍',
    memberSlugs: ['zouwu', 'kaiming'],
    leaderSlug: 'kaiming',
  };
  const scoutBindings: PresetTeamBinding[] = SCOUT_ROSTER.memberSlugs.map((slug) => ({
    slug, modelProviderId: 'prov-a', modelName: 'test-model',
  }));

  it('11a. 自定义阵容：团队名 / icon / 成员集 / leader 全取自 roster；名单外成员零启用', async () => {
    const result = await assemblePresetTeam(WS_ID, SCOUT_ROSTER, scoutBindings);

    expect(result.created).toBe(true);
    expect(result.team.name).toBe('侦查组');
    expect(result.team.iconEmoji).toBe('🔍');
    expect(sortedMemberDefIds(result.team.members)).toEqual(sortedIds(['builtin-kaiming', 'builtin-zouwu']));
    const kaiming = result.team.members.find((m) => m.agentDefinitionId === 'builtin-kaiming');
    expect(kaiming, '团队里应有开明成员').toBeDefined();
    expect(result.team.leaderInstanceId).toBe(kaiming!.instanceId);
    expect(sortedIds(result.joinedInstanceIds)).toEqual(sortedMemberIds(result.team.members));

    // 名单外的墨墨 / 应龙不被启用、不被拉进团队；默认 agent 落队长（开明）
    expect(getAgentDefinition('builtin-general-assistant')).toBeNull();
    expect(getAgentDefinition('builtin-yinglong')).toBeNull();
    expect(listMembers(WS_ID)).toHaveLength(2);
    expect(getWorkspace(WS_ID)?.defaultAgentInstanceId).toBe(kaiming!.instanceId);
  });

  it('11b. 自定义阵容的同名 warning 取 roster.name，团队成员集不动', async () => {
    const first = await assemblePresetTeam(WS_ID, SCOUT_ROSTER, scoutBindings);

    const second = await assemblePresetTeam(WS_ID, SCOUT_ROSTER, scoutBindings);

    expect(second.created).toBe(false);
    expect(second.team.id).toBe(first.team.id);
    expect(second.warnings).toEqual(['侦查组已存在，未重复创建']);
    expect(second.joinedInstanceIds).toEqual([]);
    expect(listTeams(WS_ID)).toHaveLength(1);
  });

  it('12a. 队长不在名单内 → 写库前 throw，零写入（不留半启用态）', async () => {
    const badLeader: TeamRoster = { ...SCOUT_ROSTER, leaderSlug: 'yinglong' };

    await expect(assemblePresetTeam(WS_ID, badLeader, scoutBindings)).rejects.toThrow(/队长.*yinglong/);

    expectZeroWrites();
  });

  it('12b. 名单为空 → 写库前 throw，零写入', async () => {
    const empty: TeamRoster = { ...SCOUT_ROSTER, memberSlugs: [], leaderSlug: 'kaiming' };

    await expect(assemblePresetTeam(WS_ID, empty, [])).rejects.toThrow(/阵容|名单/);

    expectZeroWrites();
  });

  it('12c. 名单不足两人（建团下限）→ 写库前 throw，零写入', async () => {
    const solo: TeamRoster = { ...SCOUT_ROSTER, memberSlugs: ['kaiming'] };

    await expect(assemblePresetTeam(WS_ID, solo, scoutBindings)).rejects.toThrow(/至少 2|不足/);

    expectZeroWrites();
  });

  it('12d. 团队名为空白 → 写库前 throw，零写入', async () => {
    const unnamed: TeamRoster = { ...SCOUT_ROSTER, name: '   ' };

    await expect(assemblePresetTeam(WS_ID, unnamed, scoutBindings)).rejects.toThrow(/名称/);

    expectZeroWrites();
  });
});
