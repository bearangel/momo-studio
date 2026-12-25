// electron/tests/agent/preset-team-bootstrap.test.ts
//
// 预置团队启动自动预置（spec 2026-11-30-builtin-shanhai-team §7.2 修订版，2026-12-01）：
//   1. flag 已置跳过：预置 shanhaiPreset:<wsId> flag → 跑 bootstrap → assemblePresetTeam 零调用
//   2. 无绑定来源跳过且不置 flag：工作空间无默认 agent、无全局默认 → 零调用、flag 未置（下次可重试）
//   3. 默认 agent 绑定组建 + 置 flag：ws 默认 agent 有 provider/model → 团队就位、flag 置位；再跑 → 零调用
//   4. 同名命中只置 flag：预建同名团队 → 不建第二支、成员集不动、flag 置位
//   5. DB 失败不置位：组装抛错（YAML 缺失）→ flag 未置、错误记 warn 不上抛
//
// 补充（绑定来源回退链的另一半 + 容错边界，任务书五用例之外）：
//   6. ws 无默认 agent、全局默认聊天模型可用 → 取全局绑定组建 + 置 flag
//   7. 全局默认指向已删供应商 → 视为无来源：零调用、flag 未置
//   8. ws 默认 agent 的绑定悬空（provider 已删 / modelName 空）→ 回退全局默认
//   9. 多工作空间：一个组装失败不拖累其余（失败者 flag 未置、其余照常就位）
//  10. flag 畸形值按未置处理（容错读，重跑经同名幂等收敛）
//  11. 结构锁：bootstrap 不预启动 runtime、不改写 last_running；index.ts 在 syncBuiltinPresetVersions 之后接线
//  12. 成员运行意图不被 bootstrap 改写：新成员保持 addMember 平台默认在线意图（控制器裁定
//      2026-12-01：与用户自建团队同待遇；在线标记是可见性语义，不是本步骤的运行时承诺），
//      既有成员在线 / 离线原样
//
// 单工作空间入口 ensureShanhaiTeamForWorkspace（Task 10，spec §7.2 触发面②，2026-12-01）：
//  13. 新装首会话就位：该 ws 就位 + 置 flag；只动该 ws（别的 ws 零调用）
//  14. 一次性语义同启动路径：flag 已置 → 零调用；无绑定来源 → 跳过不置位
//  15. 工作空间不存在 → 不上抛、零调用、返回 null（引导落库后 ws 被删的竞态）
//  16. 组装失败 → 不上抛、返回 failed、flag 未置、warn 带错误（应答路径不受影响的前提）
//  16b. 工作空间读取本身抛 DB 错 → 同样不上抛（评审 Minor #1：「永不上抛」对读取失败也成立）
//  17. 结构锁：启动循环改调单工作空间入口（两触发面共用同一套 flag / 回退链 / 容错）
//
// 保真度（momo-test-rules）：真 DB + 真 YAML + 真编排层——assemblePresetTeam 经
// vi.mock(importOriginal) 包成透传 vi.fn（行为不变），只用于调用计数与失败注入；
// flag 读写走真 kv_store（置位断言以裸 SQL 读回的存储形状为准）。
// setUp 镜像 preset-team.test.ts（AP_USER_DATA_DIR → tmp + runMigrations + closeDb 先于 rmSync）。
// applyPlan 处理器侧的接线（ensure 被调 / 失败不调 / 抛错不影响应答）见
// tests/onboarding/ipc-handlers.test.ts。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { addMember, getAgentDefinition, listMembers } from '../../src/main/agent/crud';
import {
  setBuiltinAgentsDir,
  clearBuiltinSuggestionsForTest,
} from '../../src/main/agent/builtin';
import { createTeam, listTeams } from '../../src/main/agent/team';
import { enablePresetWithJoin } from '../../src/main/agent/preset';
import { getWorkspace, setDefaultAgent } from '../../src/main/workspace/crud';
import { updateGlobalSettings } from '../../src/main/settings/crud';
import { logger } from '../../src/main/logger';
import type { PresetTeamBinding } from '../../src/main/agent/preset-team';

// 编排层透传 spy：行为不变（真 DB / 真 YAML），供调用计数与失败注入（oauth/service.test.ts 同款）
vi.mock('../../src/main/agent/preset-team', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/preset-team')>();
  return { ...actual, assemblePresetTeam: vi.fn(actual.assemblePresetTeam) };
});

vi.mock('../../src/main/resource/changed-emit', () => ({ broadcastResourceChanged: vi.fn() }));

import { assemblePresetTeam, SHANHAI_ROSTER } from '../../src/main/agent/preset-team';
import { broadcastResourceChanged } from '../../src/main/resource/changed-emit';
import { markOnboardingDone } from '../../src/main/onboarding/status';
import {
  ensureShanhaiTeamForWorkspace,
  ensureShanhaiTeamsBootstrapped,
  ensureShanhaiTeamWhenReady,
  ensureShanhaiTeamsForReadyWorkspaces,
  isShanhaiPresetDone,
  SHANHAI_PRESET_FLAG_PREFIX,
} from '../../src/main/agent/preset-team-bootstrap';

// 真身仓库资源目录（preset-team.test.ts 同源）——启用链解析真 YAML
const AGENTS_DIR = path.resolve(__dirname, '../../resources/agents');
const WS_ID = 'ws-boot';
const tmpRoot = path.join(os.tmpdir(), `ap-preset-team-bootstrap-${Date.now()}`);

const assembleSpy = vi.mocked(assemblePresetTeam);

/** 四名成员的确定性 def id（preset.ts 规约 builtin-<slug>） */
function memberDefId(slug: string): string {
  return `builtin-${slug}`;
}

/** 四名成员全员取同一来源绑定——bootstrap 传给编排层的形状 */
function expectedBindings(modelProviderId: string, modelName: string): PresetTeamBinding[] {
  return SHANHAI_ROSTER.memberSlugs.map((slug) => ({ slug, modelProviderId, modelName }));
}

function flagKey(wsId: string): string {
  return `${SHANHAI_PRESET_FLAG_PREFIX}${wsId}`;
}

/** 裸 SQL 读回 flag 原始存储值（锁存储形状；无行 = null） */
function readFlagRaw(wsId: string): string | null {
  const row = getDb()
    .prepare('SELECT value FROM kv_store WHERE key = ?')
    .get(flagKey(wsId)) as { value: string } | undefined;
  return row?.value ?? null;
}

/** 以 onboarding.status 同款 upsert 形状预置 flag（缺省值 = 生产写入形状 JSON.stringify('done')） */
function seedFlag(wsId: string, value: string = JSON.stringify('done')): void {
  getDb()
    .prepare(
      `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(flagKey(wsId), value);
}

/** 插入测试供应商行（model_providers）——preset-team.test.ts 同款夹具 */
function seedProvider(id: string): void {
  getDb().prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default, created_at, platform, preset_key)
     VALUES (?, '测试供应商', 'https://api.test/v1', ?, NULL, 0, datetime('now'), 'openai', NULL)`,
  ).run(id, `provider.${id}.api_key`);
}

function seedWorkspace(wsId: string, name: string): void {
  // 外键依赖链：workspaces → agent_definitions → workspace_agent_members（team-crud 夹具）
  getDb().prepare(
    `INSERT INTO workspaces
       (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, ?, '', '/tmp', 0, '@owner:s', '📁')`,
  ).run(wsId, name);
}

/** 裸 SQL 插入一条 custom def；model 缺省无 provider（「别的成员」用） */
function seedCustomDef(
  defId: string,
  slug: string,
  model: { providerId: string | null; modelName: string } = { providerId: null, modelName: 'm' },
): void {
  getDb().prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, model_provider_id)
     VALUES (?, ?, ?, '1', 'p', ?, ?)`,
  ).run(defId, defId.toUpperCase(), slug, model.modelName, model.providerId);
}

/** 造一名「工作空间默认 agent」：custom def 加入 ws 并设默认；返回 instanceId */
async function seedDefaultAgent(
  wsId: string,
  defId: string,
  slug: string,
  model?: { providerId: string | null; modelName: string },
): Promise<string> {
  seedCustomDef(defId, slug, model);
  const member = await addMember(wsId, defId, `agent-${slug}-x`);
  setDefaultAgent(wsId, member.instanceId);
  return member.instanceId;
}

function sortedIds(ids: readonly string[]): string[] {
  return [...ids].sort();
}

function sortedMemberIds(members: ReadonlyArray<{ instanceId: string }>): string[] {
  return members.map((m) => m.instanceId).sort();
}

/** 全空汇总形状（各用例按差集断言，这里锁字段全集防摘要漂移） */
function emptySummary() {
  return { created: [], existing: [], alreadyDone: [], noBinding: [], failed: [] };
}

let warnSpy: ReturnType<typeof vi.spyOn> | null = null;
let infoSpy: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  // 真模块的 info / warn 走真 logger；两者都静音（不把日志刷进测试输出——runMigrations 自身
  // 就打「SQLite opened」，须在它之前挂）。warn 的调用记录仍可断言（失败路径用例读调用
  // 记录），info 不在任何断言面内
  infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
  warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  runMigrations();
  clearBuiltinSuggestionsForTest();
  setBuiltinAgentsDir(AGENTS_DIR);
  seedProvider('prov-a');
  seedWorkspace(WS_ID, '预置测试空间');
  assembleSpy.mockClear();
  vi.mocked(broadcastResourceChanged).mockClear();
});

afterEach(() => {
  warnSpy?.mockRestore();
  warnSpy = null;
  infoSpy?.mockRestore();
  infoSpy = null;
  closeDb();
  setBuiltinAgentsDir(null);
  clearBuiltinSuggestionsForTest();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('ensureShanhaiTeamsBootstrapped — 一次性 flag', () => {
  it('1. flag 已置跳过：assemblePresetTeam 零调用，ws 团队 / 成员零变化', async () => {
    // 即便绑定来源齐全（有默认 agent）也不得再跑——一次性语义
    await seedDefaultAgent(WS_ID, 'def-user-pick', 'user-pick', { providerId: 'prov-a', modelName: 'user-model' });
    seedFlag(WS_ID);

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(assembleSpy).not.toHaveBeenCalled();
    expect(summary).toEqual({ ...emptySummary(), alreadyDone: [WS_ID] });
    // 「用户删团队 / 改名是他对工作空间的处置，系统不复活」——此处 ws 本无团队，不得凭空建
    expect(listTeams(WS_ID)).toEqual([]);
    expect(listMembers(WS_ID)).toHaveLength(1);
  });

  it('10. flag 畸形值按未置处理：照常预置，并以合法值覆盖收敛', async () => {
    seedFlag(WS_ID, 'not-json{');
    expect(isShanhaiPresetDone(WS_ID)).toBe(false);

    // 无绑定来源 → 跳过但不碰坏值（下次再判）
    const skipped = await ensureShanhaiTeamsBootstrapped();
    expect(skipped.noBinding).toEqual([WS_ID]);
    expect(readFlagRaw(WS_ID)).toBe('not-json{');

    // 补上来源后重跑：就位 + flag 被合法值覆盖
    await seedDefaultAgent(WS_ID, 'def-user-pick', 'user-pick', { providerId: 'prov-a', modelName: 'user-model' });
    const summary = await ensureShanhaiTeamsBootstrapped();
    expect(summary.created).toEqual([WS_ID]);
    expect(readFlagRaw(WS_ID)).toBe(JSON.stringify('done'));
  });
});

describe('ensureShanhaiTeamsBootstrapped — 绑定来源回退链', () => {
  it('2. 无绑定来源跳过且不置 flag：零调用、flag 未置；补上来源后重跑即就位（下次可重试）', async () => {
    // ws 无默认 agent、全局无 defaultChatModel（新库缺省）
    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(assembleSpy).not.toHaveBeenCalled();
    expect(summary).toEqual({ ...emptySummary(), noBinding: [WS_ID] });
    expect(readFlagRaw(WS_ID)).toBeNull();
    expect(isShanhaiPresetDone(WS_ID)).toBe(false);
    expect(listTeams(WS_ID)).toEqual([]);
    for (const slug of SHANHAI_ROSTER.memberSlugs) {
      expect(getAgentDefinition(memberDefId(slug)), `${slug} 不应被启用`).toBeNull();
    }

    // 「不置 flag = 下次启动重试」：用户配好默认 agent 后再跑 → 就位
    await seedDefaultAgent(WS_ID, 'def-user-pick', 'user-pick', { providerId: 'prov-a', modelName: 'user-model' });
    const retry = await ensureShanhaiTeamsBootstrapped();
    expect(retry.created).toEqual([WS_ID]);
    expect(isShanhaiPresetDone(WS_ID)).toBe(true);
  });

  it('3. 默认 agent 绑定组建 + 置 flag：全员取默认 agent 的 provider/model；再跑零调用', async () => {
    const picked = await seedDefaultAgent(WS_ID, 'def-user-pick', 'user-pick', {
      providerId: 'prov-a', modelName: 'user-model',
    });

    const summary = await ensureShanhaiTeamsBootstrapped();

    // 透传形状：ws + 山海阵容 + 全员同绑（来源 = 默认 agent 的 def 绑定）
    expect(assembleSpy).toHaveBeenCalledTimes(1);
    expect(assembleSpy).toHaveBeenCalledWith(WS_ID, SHANHAI_ROSTER, expectedBindings('prov-a', 'user-model'));
    expect(summary).toEqual({ ...emptySummary(), created: [WS_ID] });

    // 团队就位以 DB 为准：名「山海小队」icon ⛰️、四名预置成员、leader 墨墨
    const teams = listTeams(WS_ID);
    expect(teams).toHaveLength(1);
    expect(teams[0]!.name).toBe('山海小队');
    expect(teams[0]!.iconEmoji).toBe('⛰️');
    expect(teams[0]!.members).toHaveLength(4);
    const momo = teams[0]!.members.find((m) => m.agentDefinitionId === memberDefId(SHANHAI_ROSTER.leaderSlug));
    expect(momo, '团队里应有墨墨成员').toBeDefined();
    expect(teams[0]!.leaderInstanceId).toBe(momo!.instanceId);
    expect(listMembers(WS_ID)).toHaveLength(5); // 既有默认 agent + 四名预置成员

    // 四名未启用 def 取来源绑定（状态表第一行）
    for (const slug of SHANHAI_ROSTER.memberSlugs) {
      const def = getAgentDefinition(memberDefId(slug));
      expect(def, `${slug} 应已落库`).not.toBeNull();
      expect(def!.modelProviderId).toBe('prov-a');
      expect(def!.modelName).toBe('user-model');
    }

    // 既有默认 agent 不被墨墨覆盖
    expect(getWorkspace(WS_ID)?.defaultAgentInstanceId).toBe(picked);

    // 平台标准在线语义（控制器裁定 2026-12-01）：本次新加入的四名成员保持 addMember 的列默认
    //（last_running=1），与用户自建团队的成员同待遇——bootstrap 不写 last_running；既有默认
    // agent 的运行意图同样不碰
    const membersAfter = listMembers(WS_ID);
    const presetMembers = membersAfter.filter((m) =>
      SHANHAI_ROSTER.memberSlugs.some((slug) => memberDefId(slug) === m.agentDefinitionId),
    );
    expect(presetMembers).toHaveLength(4);
    for (const m of presetMembers) {
      expect(m.lastRunning, `${m.agentDefinitionId} 应为平台默认在线意图`).toBe(true);
    }
    expect(membersAfter.find((m) => m.instanceId === picked)?.lastRunning).toBe(true);

    // flag 置位——存储形状与 onboarding.status 同款（JSON 字符串）
    expect(readFlagRaw(WS_ID)).toBe(JSON.stringify('done'));
    expect(isShanhaiPresetDone(WS_ID)).toBe(true);

    // 再跑 → 零调用（一次性）
    assembleSpy.mockClear();
    const second = await ensureShanhaiTeamsBootstrapped();
    expect(assembleSpy).not.toHaveBeenCalled();
    expect(second).toEqual({ ...emptySummary(), alreadyDone: [WS_ID] });
    expect(listTeams(WS_ID)).toHaveLength(1);
  });

  it('6. ws 无默认 agent、全局默认聊天模型可用 → 取全局绑定组建 + 置 flag', async () => {
    updateGlobalSettings({ defaultChatModel: { providerId: 'prov-a', modelId: 'global-model' } });

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(assembleSpy).toHaveBeenCalledWith(WS_ID, SHANHAI_ROSTER, expectedBindings('prov-a', 'global-model'));
    expect(summary).toEqual({ ...emptySummary(), created: [WS_ID] });
    expect(listTeams(WS_ID)).toHaveLength(1);
    for (const slug of SHANHAI_ROSTER.memberSlugs) {
      const def = getAgentDefinition(memberDefId(slug));
      expect(def!.modelProviderId).toBe('prov-a');
      expect(def!.modelName).toBe('global-model');
    }
    expect(isShanhaiPresetDone(WS_ID)).toBe(true);
  });

  it('7. 全局默认指向已删供应商 → 视为无来源：零调用、flag 未置（不落悬空引用）', async () => {
    // provider 行不存在（ghost）——若照绑，编排层预检会以「供应商不存在」抛错、每次启动告警
    updateGlobalSettings({ defaultChatModel: { providerId: 'prov-ghost', modelId: 'm' } });

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(assembleSpy).not.toHaveBeenCalled();
    expect(summary).toEqual({ ...emptySummary(), noBinding: [WS_ID] });
    expect(readFlagRaw(WS_ID)).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('8a. ws 默认 agent 的 provider 已删 → 该档不可用，回退全局默认', async () => {
    await seedDefaultAgent(WS_ID, 'def-ghost', 'ghost', { providerId: 'prov-ghost', modelName: 'm' });
    updateGlobalSettings({ defaultChatModel: { providerId: 'prov-a', modelId: 'global-model' } });

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(assembleSpy).toHaveBeenCalledWith(WS_ID, SHANHAI_ROSTER, expectedBindings('prov-a', 'global-model'));
    expect(summary.created).toEqual([WS_ID]);
    expect(isShanhaiPresetDone(WS_ID)).toBe(true);
  });

  it('8b. ws 默认 agent 的 def modelName 为空 → 该档不可用，回退全局默认', async () => {
    await seedDefaultAgent(WS_ID, 'def-empty-model', 'empty-model', { providerId: 'prov-a', modelName: '' });
    updateGlobalSettings({ defaultChatModel: { providerId: 'prov-a', modelId: 'global-model' } });

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(assembleSpy).toHaveBeenCalledWith(WS_ID, SHANHAI_ROSTER, expectedBindings('prov-a', 'global-model'));
    expect(summary.created).toEqual([WS_ID]);
  });

  it('8c. ws 默认 agent 与全局默认都不可用 → 无来源：零调用、flag 未置', async () => {
    await seedDefaultAgent(WS_ID, 'def-ghost', 'ghost', { providerId: 'prov-ghost', modelName: 'm' });
    updateGlobalSettings({ defaultChatModel: { providerId: 'prov-ghost-2', modelId: 'm' } });

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(assembleSpy).not.toHaveBeenCalled();
    expect(summary.noBinding).toEqual([WS_ID]);
    expect(readFlagRaw(WS_ID)).toBeNull();
  });
});

describe('ensureShanhaiTeamsBootstrapped — 同名命中与失败', () => {
  it('4. 同名命中只置 flag：不建第二支、成员集不动、预置 def 零启用', async () => {
    await seedDefaultAgent(WS_ID, 'def-user-pick', 'user-pick', { providerId: 'prov-a', modelName: 'user-model' });
    // 预建同名团队（两名「别的成员」+ 🚀——引导模板路径 / 用户手工建的形状）
    seedCustomDef('def-other-1', 'other-1');
    seedCustomDef('def-other-2', 'other-2');
    const other1 = (await addMember(WS_ID, 'def-other-1', 'agent-other-1-x')).instanceId;
    const other2 = (await addMember(WS_ID, 'def-other-2', 'agent-other-2-x')).instanceId;
    const foreign = createTeam(WS_ID, '山海小队', '🚀', [other1, other2], other1);

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(assembleSpy).toHaveBeenCalledTimes(1);
    expect(summary).toEqual({ ...emptySummary(), existing: [WS_ID] });

    const teams = listTeams(WS_ID);
    expect(teams).toHaveLength(1);
    expect(teams[0]!.id).toBe(foreign.id);
    expect(teams[0]!.iconEmoji).toBe('🚀');
    expect(sortedMemberIds(teams[0]!.members)).toEqual(sortedIds([other1, other2]));
    // 成员集不动：ws 里仍是那两名别的成员，预置 def 一个都没被启用
    expect(listMembers(WS_ID)).toHaveLength(3); // 默认 agent + 两名别的成员
    for (const slug of SHANHAI_ROSTER.memberSlugs) {
      expect(getAgentDefinition(memberDefId(slug)), `${slug} 不应被启用`).toBeNull();
    }
    // 无新加入者 → 不碰任何成员的运行意图（既有成员仍是 addMember 列默认的在线）
    expect(listMembers(WS_ID).every((m) => m.lastRunning)).toBe(true);
    expect(isShanhaiPresetDone(WS_ID)).toBe(true);
  });

  it('5. DB 失败不置位：组装抛错（YAML 缺失）→ flag 未置、warn 带错误、不上抛；恢复后重跑就位', async () => {
    await seedDefaultAgent(WS_ID, 'def-user-pick', 'user-pick', { providerId: 'prov-a', modelName: 'user-model' });
    // 真实失败路径：启用链 readBuiltinManifestBySlug 对缺失 YAML 抛「预设 agent 文件不存在」
    //（发生在任何写入之前——编排层「校验先于写库」）
    setBuiltinAgentsDir(path.join(tmpRoot, 'agents-missing'));

    await expect(ensureShanhaiTeamsBootstrapped()).resolves.toMatchObject({ failed: [WS_ID] });

    // 失败发生在编排层内部（bootstrap 确实调到了它）
    expect(assembleSpy).toHaveBeenCalledTimes(1);
    expect(readFlagRaw(WS_ID)).toBeNull();
    expect(isShanhaiPresetDone(WS_ID)).toBe(false);
    expect(listTeams(WS_ID)).toEqual([]);
    expect(listMembers(WS_ID)).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('预置团队'),
      expect.objectContaining({
        workspaceId: WS_ID,
        error: expect.stringContaining('预设 agent 文件不存在'),
      }),
    );

    // 下次启动重试：YAML 恢复 → 就位 + 置位
    setBuiltinAgentsDir(AGENTS_DIR);
    const retry = await ensureShanhaiTeamsBootstrapped();
    expect(retry.created).toEqual([WS_ID]);
    expect(listTeams(WS_ID)).toHaveLength(1);
    expect(isShanhaiPresetDone(WS_ID)).toBe(true);
  });

  it('9. 多工作空间：一个组装失败不拖累其余——失败者 flag 未置零写入，其余照常就位', async () => {
    await seedDefaultAgent(WS_ID, 'def-user-pick', 'user-pick', { providerId: 'prov-a', modelName: 'user-model' });
    const WS_B = 'ws-boot-b';
    seedWorkspace(WS_B, '预置测试空间 B');
    await seedDefaultAgent(WS_B, 'def-user-pick-b', 'user-pick-b', { providerId: 'prov-a', modelName: 'user-model' });

    // 首个被处理的工作空间在编排层入口即抛（模拟 DB 错误）；第二个调用回落透传
    assembleSpy.mockImplementationOnce(async () => {
      throw new Error('database is locked');
    });

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(assembleSpy).toHaveBeenCalledTimes(2);
    expect(summary.failed).toHaveLength(1);
    expect(summary.created).toHaveLength(1);
    const [failedId] = summary.failed;
    const [createdId] = summary.created;
    expect(failedId).not.toBe(createdId);
    expect(sortedIds([failedId!, createdId!])).toEqual(sortedIds([WS_ID, WS_B]));
    // 失败者：零写入、flag 未置；成功者：就位、flag 置位
    expect(listTeams(failedId!)).toEqual([]);
    expect(listMembers(failedId!)).toHaveLength(1);
    expect(isShanhaiPresetDone(failedId!)).toBe(false);
    expect(listTeams(createdId!)).toHaveLength(1);
    expect(isShanhaiPresetDone(createdId!)).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('预置团队'),
      expect.objectContaining({ workspaceId: failedId, error: expect.stringContaining('database is locked') }),
    );
  });
});

// ── 平台标准在线语义（控制器裁定 2026-12-01）：bootstrap 完全不写 last_running，新成员保持 addMember 列默认 ──
describe('ensureShanhaiTeamsBootstrapped — 成员运行意图不被 bootstrap 改写', () => {
  it('本次新加入的成员保持 addMember 默认在线意图；既有成员（状态表第三行，墨墨已在 ws）原样', async () => {
    // 真实用户路径：墨墨已启用并加入工作空间（列默认 last_running=1）、设为默认
    const seeded = await enablePresetWithJoin({
      slug: SHANHAI_ROSTER.leaderSlug,
      modelProviderId: 'prov-a',
      modelName: 'momo-model',
      joinWorkspaceId: WS_ID,
      setAsDefault: true,
    });
    expect(seeded.member!.lastRunning).toBe(true);

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(summary.created).toEqual([WS_ID]);
    const members = listMembers(WS_ID);
    expect(members).toHaveLength(4);
    const momo = members.find((m) => m.agentDefinitionId === memberDefId(SHANHAI_ROSTER.leaderSlug));
    expect(momo?.instanceId).toBe(seeded.member!.instanceId);
    expect(momo?.lastRunning).toBe(true);
    const joinedNow = members.filter((m) => m.agentDefinitionId !== memberDefId(SHANHAI_ROSTER.leaderSlug));
    expect(joinedNow).toHaveLength(3);
    // 与用户自建团队同待遇：addMember 默认即在线意图，bootstrap 不另置离线（在线标记是可见性
    // 语义——@ 提及菜单 / 在线徽标只列在线成员；恢复预热归 initTaskDrivenRuntime 的既有机制）
    for (const m of joinedNow) {
      expect(m.lastRunning, `${m.agentDefinitionId} 本次新加入应为平台默认在线意图`).toBe(true);
    }
    // 墨墨绑定保持既有（momo-model），不被来源绑定覆盖
    expect(getAgentDefinition(memberDefId(SHANHAI_ROSTER.leaderSlug))?.modelName).toBe('momo-model');
  });

  it('既有成员被用户停成离线 → bootstrap 不把它改回在线（运行意图是用户的处置）', async () => {
    const seeded = await enablePresetWithJoin({
      slug: SHANHAI_ROSTER.leaderSlug,
      modelProviderId: 'prov-a',
      modelName: 'momo-model',
      joinWorkspaceId: WS_ID,
      setAsDefault: true,
    });
    // 用户曾手动停止墨墨（stopAgentRuntime 的同款语句）
    getDb().prepare('UPDATE workspace_agent_members SET last_running = 0 WHERE instance_id = ?').run(seeded.member!.instanceId);

    const summary = await ensureShanhaiTeamsBootstrapped();

    expect(summary.created).toEqual([WS_ID]);
    const momo = listMembers(WS_ID).find((m) => m.instanceId === seeded.member!.instanceId);
    expect(momo?.lastRunning, '既有离线成员的运行意图不碰').toBe(false);
  });

  it('失败重试路径同样不碰运行意图：首次 YAML 缺失失败 → 恢复后就位的四名成员均为平台默认', async () => {
    await seedDefaultAgent(WS_ID, 'def-user-pick', 'user-pick', { providerId: 'prov-a', modelName: 'user-model' });
    setBuiltinAgentsDir(path.join(tmpRoot, 'agents-missing'));
    await expect(ensureShanhaiTeamsBootstrapped()).resolves.toMatchObject({ failed: [WS_ID] });

    setBuiltinAgentsDir(AGENTS_DIR);
    await ensureShanhaiTeamsBootstrapped();

    const presetMembers = listMembers(WS_ID).filter((m) =>
      SHANHAI_ROSTER.memberSlugs.some((slug) => memberDefId(slug) === m.agentDefinitionId),
    );
    expect(presetMembers).toHaveLength(4);
    expect(presetMembers.every((m) => m.lastRunning)).toBe(true);
  });
});

// ── 单工作空间入口（Task 10，spec §7.2 触发面②：applyPlan 落库后补跑，新装首会话就位）──
describe('ensureShanhaiTeamForWorkspace — 引导落库后补跑', () => {
  it('13. 新装首会话就位：该 ws 团队就位 + 置 flag；只动该 ws（别的 ws 零调用）', async () => {
    // 新装首启的真实形状：首启 bootstrap 因无绑定来源跳过（flag 未置），随后用户完成引导——
    // applyPlan 把选中的 agent 设为该 ws 默认（绑定来源①就位）
    const WS_OTHER = 'ws-boot-other';
    seedWorkspace(WS_OTHER, '别的空间');
    await expect(ensureShanhaiTeamsBootstrapped()).resolves.toMatchObject({
      noBinding: expect.arrayContaining([WS_ID, WS_OTHER]),
    });
    assembleSpy.mockClear();
    await seedDefaultAgent(WS_ID, 'def-user-pick', 'user-pick', { providerId: 'prov-a', modelName: 'user-model' });

    // 返回处置结果供调用方分类（启动循环按它汇总；应答前 await 的 handler 忽略返回值即可）
    await expect(ensureShanhaiTeamForWorkspace(WS_ID, 'onboarding')).resolves.toBe('created');

    expect(assembleSpy).toHaveBeenCalledTimes(1);
    expect(assembleSpy).toHaveBeenCalledWith(WS_ID, SHANHAI_ROSTER, expectedBindings('prov-a', 'user-model'));
    expect(listTeams(WS_ID)).toHaveLength(1);
    expect(listTeams(WS_ID)[0]!.name).toBe('山海小队');
    expect(isShanhaiPresetDone(WS_ID)).toBe(true);
    // 只动该 ws：引导没碰的别的空间仍无团队、flag 未置（下次启动照常判定）
    expect(listTeams(WS_OTHER)).toEqual([]);
    expect(isShanhaiPresetDone(WS_OTHER)).toBe(false);

    // 启动路径再跑：该 ws 已置位跳过（两触发面共用同一 flag，不重复建队）
    assembleSpy.mockClear();
    await ensureShanhaiTeamsBootstrapped();
    expect(assembleSpy).not.toHaveBeenCalledWith(WS_ID, expect.anything(), expect.anything());
    expect(listTeams(WS_ID)).toHaveLength(1);
  });

  it('14. 一次性语义同启动路径：flag 已置 → alreadyDone 零调用；无绑定来源 → noBinding 不置位', async () => {
    // 无绑定来源（ws 无默认 agent、无全局默认）：跳过、不置位、不上抛
    await expect(ensureShanhaiTeamForWorkspace(WS_ID, 'onboarding')).resolves.toBe('noBinding');
    expect(assembleSpy).not.toHaveBeenCalled();
    expect(readFlagRaw(WS_ID)).toBeNull();

    // flag 已置：即便来源齐全也不再跑
    await seedDefaultAgent(WS_ID, 'def-user-pick', 'user-pick', { providerId: 'prov-a', modelName: 'user-model' });
    seedFlag(WS_ID);
    await expect(ensureShanhaiTeamForWorkspace(WS_ID, 'onboarding')).resolves.toBe('alreadyDone');
    expect(assembleSpy).not.toHaveBeenCalled();
    expect(listTeams(WS_ID)).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('15. 工作空间不存在 → 不上抛、零调用、返回 null（引导落库后 ws 被删的竞态）', async () => {
    await expect(ensureShanhaiTeamForWorkspace('ws-ghost', 'onboarding')).resolves.toBeNull();
    expect(assembleSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('16. 组装失败 → 不上抛、返回 failed、flag 未置、warn 带错误（应答路径不受影响的前提）', async () => {
    await seedDefaultAgent(WS_ID, 'def-user-pick', 'user-pick', { providerId: 'prov-a', modelName: 'user-model' });
    setBuiltinAgentsDir(path.join(tmpRoot, 'agents-missing'));

    await expect(ensureShanhaiTeamForWorkspace(WS_ID, 'onboarding')).resolves.toBe('failed');

    expect(assembleSpy).toHaveBeenCalledTimes(1);
    expect(readFlagRaw(WS_ID)).toBeNull();
    expect(listTeams(WS_ID)).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('预置团队'),
      expect.objectContaining({ workspaceId: WS_ID, error: expect.stringContaining('预设 agent 文件不存在') }),
    );
  });

  it('16b. 工作空间读取本身抛 DB 错 → 同样不上抛、返回 failed、warn 带错误（「永不上抛」对读取失败也成立）', async () => {
    // 评审 Minor #1（随 await 版顺带修）：getWorkspace 若在 try 之外，DB 级错误（如库已关闭 /
    // busy）会穿透入口——应答前 await 版本里这会把引导应答一起拖崩。本用例在修复前为红
    const wsCrud = await import('../../src/main/workspace/crud');
    const getWsSpy = vi.spyOn(wsCrud, 'getWorkspace').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });

    await expect(ensureShanhaiTeamForWorkspace(WS_ID, 'onboarding')).resolves.toBe('failed');

    getWsSpy.mockRestore();
    expect(assembleSpy).not.toHaveBeenCalled();
    expect(readFlagRaw(WS_ID)).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('预置团队'),
      expect.objectContaining({ workspaceId: WS_ID, error: expect.stringContaining('database is locked') }),
    );
  });
});

// ── 结构锁（index.ts 依赖 electron app 不可单测；bootstrap「不预启动 runtime」是设计红线）──
describe('结构锁', () => {
  const SRC_MAIN = path.resolve(__dirname, '../../src/main');

  it('11a. bootstrap 不预启动 runtime、不改写运行意图：源码（去注释后）零 runtime 启动链引用、零 last_running 写（纯 DB 组装）', () => {
    const raw = fs.readFileSync(path.join(SRC_MAIN, 'agent/preset-team-bootstrap.ts'), 'utf8');
    // 只查代码不查注释：头注要解释「为什么不启动 / 不写 last_running」（会点名符号），锁的是真引用
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const token of ['runtime-registry', 'startAgentRuntime', 'buildSpawnOpts', 'resolveApiKey', 'ensureMemberRuntime', 'last_running']) {
      expect(src, `bootstrap 代码不得引用 ${token}`).not.toContain(token);
    }
    // 对照：去注释确有生效（原始文本含头注点名的符号），防 strip 正则失效把锁变成空锁
    expect(raw).toContain('last_running');
  });

  it('11b. index.ts 在 syncBuiltinPresetVersions 之后接线启动预置，且调用点带 try/catch', () => {
    const src = fs.readFileSync(path.join(SRC_MAIN, 'index.ts'), 'utf8');
    const syncAt = src.indexOf('syncBuiltinPresetVersions();');
    const bootAt = src.indexOf('await ensureShanhaiTeamsBootstrapped();');
    expect(syncAt).toBeGreaterThan(-1);
    expect(bootAt).toBeGreaterThan(syncAt);
    // 不阻塞启动失败路径：调用点前有 try {、后有 catch 记 warn
    const before = src.slice(Math.max(0, bootAt - 80), bootAt);
    const after = src.slice(bootAt, bootAt + 400);
    expect(before).toMatch(/try \{\s*$/);
    expect(after).toMatch(/catch \(err\) \{[\s\S]*?logger\.warn\(/);
  });

  it('17. 启动循环改调单工作空间入口：ensureShanhaiTeamsBootstrapped 内 await ensureShanhaiTeamForWorkspace(workspace.id)', () => {
    const src = fs.readFileSync(path.join(SRC_MAIN, 'agent/preset-team-bootstrap.ts'), 'utf8');
    // 两个触发面（启动循环 / applyPlan 后置）共用同一套 flag / 绑定回退链 / 容错——启动循环
    // 不得另留一份步骤副本（bootstrapWorkspace 只被单 ws 入口调用一次）
    const ensureAt = src.indexOf('export async function ensureShanhaiTeamForWorkspace(');
    const bootAt = src.indexOf('export async function ensureShanhaiTeamsBootstrapped(');
    expect(ensureAt).toBeGreaterThan(-1);
    expect(bootAt).toBeGreaterThan(ensureAt);
    const bootBody = src.slice(bootAt);
    expect(bootBody).toMatch(/for \(const workspace of workspaces\) \{[\s\S]*?await ensureShanhaiTeamForWorkspace\(workspace\.id, 'startup'\)/);
    expect(bootBody).not.toContain('bootstrapWorkspace(');
    // bootstrapWorkspace 只被单 ws 入口调用（定义之外恰一次调用）
    const calls = src.match(/await bootstrapWorkspace\(/g) ?? [];
    expect(calls).toHaveLength(1);
    const single = src.slice(ensureAt, bootAt);
    expect(single).toContain('await bootstrapWorkspace(');
  });
});

describe('ensureShanhaiTeamWhenReady — 运行期触发', () => {
  it('门禁：onboarding pending（无 status 行 / 畸形值）→ 跳过、零调用、不置 flag、不广播', async () => {
    await seedDefaultAgent(WS_ID, 'def-gate', 'gate', { providerId: 'prov-a', modelName: 'm' });
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'workspace-created')).resolves.toBeNull();
    expect(assembleSpy).not.toHaveBeenCalled();
    expect(readFlagRaw(WS_ID)).toBeNull();
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
    // 畸形值同样按 pending（readOnboardingStatus 容错口径）→ 仍然跳过
    getDb().prepare(
      `INSERT INTO kv_store (key, value, updated_at) VALUES ('onboarding.status', 'not-json{', datetime('now'))`,
    ).run();
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'workspace-created')).resolves.toBeNull();
    expect(assembleSpy).not.toHaveBeenCalled();
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
  });

  it('就绪 + 有绑定来源 → 就位、置 flag、广播一次；再触发 alreadyDone 不广播', async () => {
    markOnboardingDone(true);
    await seedDefaultAgent(WS_ID, 'def-ready', 'ready', { providerId: 'prov-a', modelName: 'm' });
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'workspace-created')).resolves.toBe('created');
    expect(listTeams(WS_ID)).toHaveLength(1);
    expect(listMembers(WS_ID)).toHaveLength(5);
    expect(isShanhaiPresetDone(WS_ID)).toBe(true);
    expect(broadcastResourceChanged).toHaveBeenCalledTimes(1);
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'model-ready')).resolves.toBe('alreadyDone');
    expect(broadcastResourceChanged).toHaveBeenCalledTimes(1);
  });

  it('无绑定来源 → noBinding、不置 flag、不广播', async () => {
    markOnboardingDone(true);
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'model-ready')).resolves.toBe('noBinding');
    expect(assembleSpy).not.toHaveBeenCalled();
    expect(readFlagRaw(WS_ID)).toBeNull();
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
  });

  it('同名团队已存在（existing）→ 只置 flag、不广播', async () => {
    markOnboardingDone(true);
    const picked = await seedDefaultAgent(WS_ID, 'def-exist', 'exist', { providerId: 'prov-a', modelName: 'm' });
    seedCustomDef('def-other', 'other');
    const other = await addMember(WS_ID, 'def-other', 'agent-other-x');
    createTeam(WS_ID, '山海小队', '🚀', [picked, other.instanceId], picked);
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'workspace-created')).resolves.toBe('existing');
    expect(isShanhaiPresetDone(WS_ID)).toBe(true);
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
  });

  it('同 ws 并发两次 → 单飞合并：assemble 恰一次、一支团队、广播一次', async () => {
    markOnboardingDone(true);
    await seedDefaultAgent(WS_ID, 'def-sf', 'sf', { providerId: 'prov-a', modelName: 'm' });
    const [a, b] = await Promise.all([
      ensureShanhaiTeamWhenReady(WS_ID, 'workspace-created'),
      ensureShanhaiTeamWhenReady(WS_ID, 'model-ready'),
    ]);
    expect([a, b]).toEqual(['created', 'created']);
    expect(assembleSpy).toHaveBeenCalledTimes(1);
    expect(listTeams(WS_ID)).toHaveLength(1);
    expect(broadcastResourceChanged).toHaveBeenCalledTimes(1);
  });

  it('跨 ws 全局串行：第二个工作空间必须等第一个补位任务结束才开始', async () => {
    markOnboardingDone(true);
    await seedDefaultAgent(WS_ID, 'def-s1', 's1', { providerId: 'prov-a', modelName: 'm' });
    seedWorkspace('ws-boot-2', '预置测试空间2');
    await seedDefaultAgent('ws-boot-2', 'def-s2', 's2', { providerId: 'prov-a', modelName: 'm' });
    const original = assembleSpy.getMockImplementation()!;
    let active = 0;
    let maxActive = 0;
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    try {
      assembleSpy.mockImplementation(async (...args) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        started += 1;
        try {
          if (started === 1) await gate;
          return await original(...args);
        } finally {
          active -= 1;
        }
      });
      const p1 = ensureShanhaiTeamWhenReady(WS_ID, 'workspace-created');
      const p2 = ensureShanhaiTeamWhenReady('ws-boot-2', 'workspace-created');
      await new Promise((r) => setTimeout(r, 10));
      expect(started).toBe(1);
      release();
      await Promise.all([p1, p2]);
      expect(maxActive).toBe(1);
      expect(listTeams(WS_ID)).toHaveLength(1);
      expect(listTeams('ws-boot-2')).toHaveLength(1);
    } finally {
      // 兜底释放闸门（Promise resolver 幂等）：release 前的断言失败时不得把全局 readyQueue
      // 永久挂起、拖死本文件后续用例（整分支终审 Minor）
      release();
      assembleSpy.mockImplementation(original);
    }
  });

  it('补位失败 → 返回 failed、不置 flag、不广播、不上抛', async () => {
    markOnboardingDone(true);
    await seedDefaultAgent(WS_ID, 'def-fail', 'fail', { providerId: 'prov-a', modelName: 'm' });
    assembleSpy.mockImplementationOnce(async () => {
      throw new Error('boom');
    });
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'preset-enabled')).resolves.toBe('failed');
    expect(readFlagRaw(WS_ID)).toBeNull();
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
  });
});

describe('ensureShanhaiTeamsForReadyWorkspaces — 全量补位', () => {
  it('引导已结束 + 全局默认模型 → 所有未预置工作空间逐个就位；pending 时零调用', async () => {
    updateGlobalSettings({ defaultChatModel: { providerId: 'prov-a', modelId: 'm' } });
    seedWorkspace('ws-boot-2', '预置测试空间2');
    await ensureShanhaiTeamsForReadyWorkspaces('model-ready');
    expect(assembleSpy).not.toHaveBeenCalled(); // 默认 status 仍是 pending

    markOnboardingDone(true);
    await ensureShanhaiTeamsForReadyWorkspaces('model-ready');
    expect(listTeams(WS_ID)).toHaveLength(1);
    expect(listTeams('ws-boot-2')).toHaveLength(1);
    expect(broadcastResourceChanged).toHaveBeenCalledTimes(2);
  });
});
