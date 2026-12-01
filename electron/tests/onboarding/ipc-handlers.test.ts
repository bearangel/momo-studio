// electron/tests/onboarding/ipc-handlers.test.ts
//
// onboarding:applyPlan 处理器的后置预置接线（spec 2026-11-30-builtin-shanhai-team §7.2 触发面②，
// Task 10，2026-12-01）：applyPlan 落库成功后对该工作空间补跑一次 ensureShanhaiTeamForWorkspace
// ——新装用户首会话内山海小队即就位（首启 bootstrap 因引导未完成、无绑定来源跳过，团队原本要
// 到第二次启动才就位）。
//
// 应答前 await（评审 Important #1 升格裁定，spec 修订 commit ac486525）：不用 fire-and-forget
// ——assemblePresetTeam 逐成员 await 让出事件循环、createTeam 在其后，renderer 收到应答后立刻
// listTeams 会看不到团队（恰是本任务要消灭的症状）。纯本地 SQLite 几十毫秒、与 applyPlan 同一
// DB，边际延迟≈零；确定性消灭竞态且零 renderer 改动。
//
// 铁律：applyPlan 的应答（OnboardingApplyResult）与失败语义一个字不变——ensure 对它是纯附加：
//   1. 落库成功 → ensure 被调一次、入参 = 该 workspaceId；应答形状与未接线时逐字段相同
//   2. applyPlan 失败（抛错）→ ensure 零调用；错误原样透出给 IPC 调用方
//   3. ensure 内部抛错 → 不影响应答：应答照常、unhandled rejection 零个、记 warn
//   4. ensure 挂起（慢）→ 应答等它：ensure resolve 后应答才到（应答前 await 的直接推论）
//   5. 竞态回归锁：applyPlan 应答 resolve 的那一刻 listTeams 已能查到山海小队（应答 = 团队已就位）
//   6. 失败语义不变：既有的「未找到 workspace」「供应商不存在」错误文案原样上抛（接线零改动）
//
// mock 边界（momo-test-rules）：只 mock electron 边界（ipcMain.handle 注册，hoisted Map 捕获，
// 照 groups-ipc.test.ts 先例）+ 预置入口（vi.mock(importOriginal) 透传 vi.fn，行为不变——只用于
// 调用断言与抛错 / 挂起注入）；applyOnboardingPlan / sanitizePlan / 真 DB 全部真身。
// setUp 镜像 plan-applier.test.ts（AP_USER_DATA_DIR → tmp + runMigrations + 真 YAML + closeDb 先于 rmSync）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

interface IpcHandler {
  (event: unknown, ...args: unknown[]): Promise<unknown> | unknown;
}

/** 用 hoisted 状态捕获 ipcMain.handle 注册的 handler 集合 */
const handlers = vi.hoisted(() => new Map<string, IpcHandler>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: IpcHandler): void => {
      handlers.set(channel, fn);
    },
  },
}));

/** hoisted 槽：vi.mock 工厂把预置入口的真身存进来，供 spy 的默认透传实现使用（类型引实现） */
const actuals = vi.hoisted(() => ({
  ensureShanhaiTeamForWorkspace:
    null as null | ((workspaceId: string, trigger?: 'startup' | 'onboarding') => Promise<unknown>),
}));

type EnsureImpl = typeof import('../../src/main/agent/preset-team-bootstrap').ensureShanhaiTeamForWorkspace;

// 预置入口透传 spy：行为不变（真 flag / 回退链 / 真 DB），供调用断言与抛错 / 挂起注入
vi.mock('../../src/main/agent/preset-team-bootstrap', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/main/agent/preset-team-bootstrap')>();
  actuals.ensureShanhaiTeamForWorkspace = actual.ensureShanhaiTeamForWorkspace;
  return { ...actual, ensureShanhaiTeamForWorkspace: vi.fn(actual.ensureShanhaiTeamForWorkspace) };
});

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setBuiltinAgentsDir, clearBuiltinSuggestionsForTest } from '../../src/main/agent/builtin';
import { listTeams } from '../../src/main/agent/team';
import { registerOnboardingHandlers } from '../../src/main/onboarding/ipc.handlers';
import type { OnboardingApplyResult } from '../../src/main/onboarding/plan-applier';
import { ensureShanhaiTeamForWorkspace } from '../../src/main/agent/preset-team-bootstrap';
import { logger } from '../../src/main/logger';

const tmpRoot = path.join(os.tmpdir(), `onboarding-ipc-${Date.now()}-${Math.random().toString(36).slice(2)}`);

const VALID_YAML = `
apiVersion: v1
kind: AgentDefinition
metadata:
  name: 需求讨论师
  slug: requirement-analyst
  version: 1.0.0
  description: 帮用户梳理需求
spec:
  type: standalone
  runtime: declarative
  declarative:
    systemPrompt: "你是需求分析师"
    model:
      provider: anthropic
      model: claude-3-5-sonnet
  defaultTools:
    - kind: builtin
      ref: read_file
`;

const ensureSpy = vi.mocked(ensureShanhaiTeamForWorkspace);

const PRESET_AGENT = {
  kind: 'preset' as const,
  slug: 'requirement-analyst',
  reason: 'r',
  mcps: [] as string[],
  skills: [] as string[],
};

let wsId = '';
let warnSpy: ReturnType<typeof vi.spyOn> | null = null;
let infoSpy: ReturnType<typeof vi.spyOn> | null = null;

/** 捕获进程级 unhandled rejection——「ensure 失败不漏未处理拒绝」的断言面 */
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  // 真 logger 的 info / warn 静音（registerOnboardingHandlers 自身就打 info）；warn 调用记录可断言
  infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
  warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  runMigrations();
  clearBuiltinSuggestionsForTest();
  const agentDir = path.join(tmpRoot, 'agents');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'requirement-analyst.yaml'), VALID_YAML, 'utf-8');
  setBuiltinAgentsDir(agentDir);
  getDb().prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default, created_at, platform, preset_key)
     VALUES ('prov-1', '测试供应商', 'https://api.test/v1', 'provider.prov-1.api_key', NULL, 1, datetime('now'), 'openai', NULL)`,
  ).run();
  // 裸 SQL 直插工作空间（preset-team-bootstrap.test.ts 夹具形状；不经 createWorkspace 的目录副作用）
  getDb().prepare(
    `INSERT INTO workspaces
       (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws-onboard', '引导测试', '', '/tmp', 0, '@owner:s', '📁')`,
  ).run();
  wsId = 'ws-onboard';
  handlers.clear();
  registerOnboardingHandlers();
  // 透传 spy 的默认实现即真身；用例按需 mockImplementationOnce 覆盖一次后自动回落
  const actualEnsure = actuals.ensureShanhaiTeamForWorkspace as EnsureImpl;
  ensureSpy.mockReset();
  ensureSpy.mockImplementation(actualEnsure);
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});

afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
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

function applyPlanHandler(): (evt: unknown, input: unknown) => Promise<OnboardingApplyResult> {
  const handler = handlers.get('onboarding:applyPlan');
  expect(handler, 'onboarding:applyPlan 应已注册').toBeDefined();
  return handler as (evt: unknown, input: unknown) => Promise<OnboardingApplyResult>;
}

/** 等微任务队列排空——让可能残留的异步落定（unhandled rejection 断言前统一排空） */
async function flushMicrotasks(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

describe('onboarding:applyPlan × 后置预置（spec §7.2 触发面②）', () => {
  it('1. 落库成功 → ensure 被调一次、入参 = 该 workspaceId；应答与未接线时逐字段相同', async () => {
    const result = await applyPlanHandler()(null, {
      plan: { agents: [PRESET_AGENT], defaultAgentIndex: 0 },
      workspaceId: wsId,
      providerId: 'prov-1',
      modelId: 'glm-test',
    });

    // 应答形状：单 agent 方案无 team（plan-applier 既有语义），字段集恰为三个
    expect(result).toEqual({
      applied: [{ name: '需求讨论师', kind: 'preset', instanceId: expect.any(String) }],
      warnings: [],
      defaultAgentName: '需求讨论师',
    });
    expect(Object.keys(result).sort()).toEqual(['applied', 'defaultAgentName', 'warnings']);

    // 应答到达时 ensure 已跑完（应答前 await）：恰调一次、入参 = (该 ws, 'onboarding')
    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(ensureSpy).toHaveBeenCalledWith(wsId, 'onboarding');

    expect(unhandled).toEqual([]);
  });

  it('1b. 新装首会话就位（端到端，真 ensure）：applyPlan 把选中的 agent 设为默认 → 补跑后山海小队在库、flag 置位', async () => {
    // 生产里引导方案的 preset 与山海阵容读同一内置 YAML 目录；本文件 setUp 为镜像
    // plan-applier.test.ts 只放了夹具 requirement-analyst.yaml（非内置清单成员，切回真身目录
    // 后会被 sanitizePlan 剔除）。端到端用例用真实内置 preset「墨墨」（general-assistant）
    // 作引导方案——恰是山海队长，顺带锁住「引导选中的 agent 本身就是山海成员」这条分支：
    // applyPlan 启用它并设默认 → ensure 补跑只补另三名、墨墨成员复用、绑定保持引导所选
    setBuiltinAgentsDir(path.resolve(__dirname, '../../resources/agents'));

    const result = await applyPlanHandler()(null, {
      plan: {
        agents: [{ ...PRESET_AGENT, slug: 'general-assistant' }],
        defaultAgentIndex: 0,
      },
      workspaceId: wsId,
      providerId: 'prov-1',
      modelId: 'glm-test',
    });
    expect(result.applied).toHaveLength(1);

    // 应答前 await：handler 已 resolve 即 ensure 已跑完，不必再等（mock.results 那行已删——
    // 留着会掩盖「应答先于 ensure 完成」的回归，竞态锁由用例 5 单独把守）
    await flushMicrotasks();

    const teams = getDb().prepare('SELECT name, icon_emoji FROM teams WHERE workspace_id = ?').all(wsId) as Array<{
      name: string;
      icon_emoji: string;
    }>;
    expect(teams).toEqual([{ name: '山海小队', icon_emoji: '⛰️' }]);
    // 团队成员 = 四名山海成员；成员总数恰 4（引导建的墨墨成员被复用，不重复加入）
    const teamMembers = getDb()
      .prepare(
        `SELECT d.slug FROM team_members tm
         JOIN workspace_agent_members m ON m.instance_id = tm.instance_id
         JOIN agent_definitions d ON d.id = m.agent_definition_id`,
      )
      .all() as Array<{ slug: string }>;
    expect(teamMembers.map((r) => r.slug).sort()).toEqual(
      ['general-assistant', 'zouwu', 'yinglong', 'kaiming'].sort(),
    );
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM workspace_agent_members WHERE workspace_id = ?').get(wsId)).toEqual({ n: 4 });
    // 墨墨绑定保持引导所选（glm-test），不被来源绑定覆盖；另三名取来源 = 默认 agent 的 def 绑定
    const momo = getDb()
      .prepare(`SELECT model_name FROM agent_definitions WHERE id = 'builtin-general-assistant'`)
      .get() as { model_name: string };
    expect(momo.model_name).toBe('glm-test');
    const others = getDb()
      .prepare(
        `SELECT model_name FROM agent_definitions
         WHERE id IN ('builtin-zouwu', 'builtin-yinglong', 'builtin-kaiming')`,
      )
      .all() as Array<{ model_name: string }>;
    expect(others.map((r) => r.model_name)).toEqual(['glm-test', 'glm-test', 'glm-test']);
    const flag = getDb()
      .prepare('SELECT value FROM kv_store WHERE key = ?')
      .get(`shanhaiPreset:${wsId}`) as { value: string } | undefined;
    expect(flag?.value).toBe(JSON.stringify('done'));
    // 既有默认 agent 不被覆盖（引导选中的墨墨仍是默认）
    const ws = getDb().prepare('SELECT default_agent_instance_id FROM workspaces WHERE id = ?').get(wsId) as {
      default_agent_instance_id: string;
    };
    expect(ws.default_agent_instance_id).toBe(result.applied[0]!.instanceId);
    expect(unhandled).toEqual([]);
  });

  it('2. applyPlan 失败（抛错）→ ensure 零调用；错误原样透出', async () => {
    // 两条既有失败路径各锁一遍：workspace 不存在 / 供应商不存在
    await expect(
      applyPlanHandler()(null, {
        plan: { agents: [PRESET_AGENT], defaultAgentIndex: 0 },
        workspaceId: 'ghost-ws',
        providerId: 'prov-1',
        modelId: 'glm-test',
      }),
    ).rejects.toThrow('未找到 workspace: ghost-ws');
    await expect(
      applyPlanHandler()(null, {
        plan: { agents: [PRESET_AGENT], defaultAgentIndex: 0 },
        workspaceId: wsId,
        providerId: 'prov-ghost',
        modelId: 'glm-test',
      }),
    ).rejects.toThrow('供应商不存在: prov-ghost');

    await flushMicrotasks();
    expect(ensureSpy).not.toHaveBeenCalled();
    expect(unhandled).toEqual([]);
  });

  it('3. ensure 内部抛错 → 不影响应答：应答照常、零 unhandled rejection、记 warn 带 workspaceId', async () => {
    ensureSpy.mockImplementationOnce(async () => {
      throw new Error('database is locked');
    });

    const result = await applyPlanHandler()(null, {
      plan: { agents: [PRESET_AGENT], defaultAgentIndex: 0 },
      workspaceId: wsId,
      providerId: 'prov-1',
      modelId: 'glm-test',
    });

    // 应答照常（与用例 1 逐字段相同）
    expect(result.defaultAgentName).toBe('需求讨论师');
    expect(result.applied).toHaveLength(1);
    expect(ensureSpy).toHaveBeenCalledTimes(1);

    await flushMicrotasks();
    expect(unhandled).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('预置团队'),
      expect.objectContaining({ workspaceId: wsId, error: expect.stringContaining('database is locked') }),
    );
  });

  it('3b. ensure 同步抛错（调用瞬间抛、不返回 promise 的抛法）→ 同样不影响应答', async () => {
    // 不以 async 包裹：调用即抛（handler 侧若直接 `ensure(id).catch(...)` 而无 try 包裹，
    // 这种抛法会穿透进 applyPlan 应答路径——本用例锁住它）
    const syncThrow: EnsureImpl = (() => {
      throw new Error('sync boom');
    }) as unknown as EnsureImpl;
    ensureSpy.mockImplementationOnce(syncThrow);

    const result = await applyPlanHandler()(null, {
      plan: { agents: [PRESET_AGENT], defaultAgentIndex: 0 },
      workspaceId: wsId,
      providerId: 'prov-1',
      modelId: 'glm-test',
    });

    expect(result.defaultAgentName).toBe('需求讨论师');
    await flushMicrotasks();
    expect(unhandled).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('预置团队'),
      expect.objectContaining({ workspaceId: wsId, error: 'sync boom' }),
    );
  });

  it('4. ensure 挂起（慢）→ 应答等它：ensure resolve 后应答才到（应答前 await，裁定 2026-12-01）', async () => {
    let release!: () => void;
    let ensureFinished = false;
    ensureSpy.mockImplementationOnce(
      () =>
        new Promise<null>((resolve) => {
          release = () => {
            ensureFinished = true;
            resolve(null);
          };
        }),
    );

    let responded = false;
    const pending = applyPlanHandler()(null, {
      plan: { agents: [PRESET_AGENT], defaultAgentIndex: 0 },
      workspaceId: wsId,
      providerId: 'prov-1',
      modelId: 'glm-test',
    }).then((r) => {
      responded = true;
      return r;
    });

    // ensure 挂起 → 应答尚未到（应答前 await；fire-and-forget 版本此处会立即 resolve）
    await flushMicrotasks(20);
    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(ensureFinished).toBe(false);
    expect(responded).toBe(false);

    release();
    const result = await pending;
    expect(ensureFinished).toBe(true);
    expect(result.defaultAgentName).toBe('需求讨论师');
    expect(unhandled).toEqual([]);
  });

  it('5. 竞态回归锁：applyPlan 应答 resolve 的那一刻 listTeams 已能查到山海小队（应答 = 团队已就位）', async () => {
    // 评审 Important #1（升格裁定）：fire-and-forget 下 assemblePresetTeam 逐成员 await 让出
    // 事件循环、createTeam 在其后——renderer 收到应答后立刻 listTeams 看不到团队，恰是本任务
    // 要消灭的「首会话没就位」症状。本用例不经 spy 等 ensure：handler 一 resolve 立刻查库。
    // 生产里引导方案的 preset 与山海阵容读同一内置 YAML 目录；setUp 只放了夹具
    // requirement-analyst.yaml（非内置清单成员），端到端用例须切回仓库真身。引导方案用真实
    // 内置 preset「墨墨」（恰是山海队长）——顺带锁住「引导选中的 agent 本身就是山海成员」：
    // applyPlan 启用它并设默认 → ensure 只补另三名、墨墨成员复用、绑定保持引导所选
    setBuiltinAgentsDir(path.resolve(__dirname, '../../resources/agents'));

    const result = await applyPlanHandler()(null, {
      plan: {
        agents: [{ ...PRESET_AGENT, slug: 'general-assistant' }],
        defaultAgentIndex: 0,
      },
      workspaceId: wsId,
      providerId: 'prov-1',
      modelId: 'glm-test',
    });

    // ↓ 这一行就是竞态锁：应答已到，团队必须已在库（没有任何「等一等」）
    const teams = listTeams(wsId);
    expect(teams.map((t) => ({ name: t.name, icon: t.iconEmoji }))).toEqual([
      { name: '山海小队', icon: '⛰️' },
    ]);
    // 应答形状不受影响（单 agent 方案无 team——plan-applier 既有语义）
    expect(Object.keys(result).sort()).toEqual(['applied', 'defaultAgentName', 'warnings']);
    expect(unhandled).toEqual([]);
  });
});
