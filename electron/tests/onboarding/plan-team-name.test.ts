// electron/tests/onboarding/plan-team-name.test.ts
//
// OnboardingPlan.teamName / teamIcon（spec 2026-11-30 §7.1，山海小队 Task 6）：
//   1. sanitizePlan 会**重建** plan 对象——两字段必须显式透传，否则静默丢弃（评审点名，由本文件锁死）
//   2. isOnboardingPlan 对新旧形状都放行；字段存在则必须是 string
//   3. applyOnboardingPlan 建团取 plan 字段；无字段回退既有缺省语义（`${ws名}团队` / '🚀'）
// 错误路径（momo-test-rules 铁律 3）：非串 / null / 空白串各有专项用例。
// 纯函数用例不起库；applyOnboardingPlan 用例的 DB setUp 镜像 plan-applier.test.ts
// （隔离 tmp 目录经 AP_USER_DATA_DIR 注入，不碰用户真实库）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setBuiltinAgentsDir } from '../../src/main/agent/builtin';
import { isOnboardingPlan, sanitizePlan } from '../../src/main/onboarding/plan-types';
import { applyOnboardingPlan } from '../../src/main/onboarding/plan-applier';
import type { OnboardingPlan } from '../../src/main/onboarding/plan-types';
import { listMembers } from '../../src/main/agent/agent-queries';
import { createWorkspace } from '../../src/main/workspace/crud';

// ---------------------------------------------------------------------------
// 纯函数面：sanitizePlan / isOnboardingPlan
// ---------------------------------------------------------------------------

const CTX = { presetSlugs: ['coder'], mcpNames: [], skillSlugs: [] };

const PRESET = { kind: 'preset', slug: 'coder', reason: 'r', mcps: [], skills: [] } as const;

/** 旧形状：没有 teamName / teamIcon（LLM 生成的 plan、历史 plan 都是这一形状） */
const OLD_SHAPE = { agents: [PRESET], defaultAgentIndex: 0 };

describe('isOnboardingPlan × teamName / teamIcon', () => {
  it('用例 3：带 / 不带两字段的形状都放行（只带其一也放行）', () => {
    expect(isOnboardingPlan(OLD_SHAPE)).toBe(true);
    expect(isOnboardingPlan({ ...OLD_SHAPE, teamName: '山海小队', teamIcon: '⛰️' })).toBe(true);
    expect(isOnboardingPlan({ ...OLD_SHAPE, teamName: '山海小队' })).toBe(true);
    expect(isOnboardingPlan({ ...OLD_SHAPE, teamIcon: '⛰️' })).toBe(true);
  });

  it('字段存在则必须是 string：非串一律拒绝（两个分量各验一次）', () => {
    expect(isOnboardingPlan({ ...OLD_SHAPE, teamName: 123 })).toBe(false);
    expect(isOnboardingPlan({ ...OLD_SHAPE, teamIcon: ['⛰️'] })).toBe(false);
    expect(isOnboardingPlan({ ...OLD_SHAPE, teamName: { name: '山海小队' } })).toBe(false);
  });

  it('null 不是「未提供」：拒绝——只有 undefined 等价于缺省，类型谓词 string | undefined 才可靠', () => {
    expect(isOnboardingPlan({ ...OLD_SHAPE, teamName: null })).toBe(false);
    expect(isOnboardingPlan({ ...OLD_SHAPE, teamIcon: null })).toBe(false);
    // 显式 undefined 等价于缺省：IPC 结构化克隆会保留值为 undefined 的键
    expect(isOnboardingPlan({ ...OLD_SHAPE, teamName: undefined, teamIcon: undefined })).toBe(true);
  });
});

describe('sanitizePlan × teamName / teamIcon', () => {
  it('用例 1：带两字段的方案 → 透传不丢（sanitizePlan 重建对象，必须显式带上）', () => {
    const { plan, warnings } = sanitizePlan(
      { ...OLD_SHAPE, teamName: '山海小队', teamIcon: '⛰️' },
      CTX,
    );
    expect(plan?.teamName).toBe('山海小队');
    expect(plan?.teamIcon).toBe('⛰️');
    expect(warnings).toEqual([]);
  });

  it('用例 2：无两字段的旧形状 → plan 无这两字段（向后兼容；「存在才带」不产出空键）', () => {
    const { plan, warnings } = sanitizePlan(OLD_SHAPE, CTX);
    expect(plan).toEqual(OLD_SHAPE);
    expect(plan).not.toHaveProperty('teamName');
    expect(plan).not.toHaveProperty('teamIcon');
    expect(warnings).toEqual([]);
  });

  it('只带 teamName → 只透传 teamName（两字段各自独立，不互相补位）', () => {
    const { plan } = sanitizePlan({ ...OLD_SHAPE, teamName: '山海小队' }, CTX);
    expect(plan?.teamName).toBe('山海小队');
    expect(plan).not.toHaveProperty('teamIcon');
  });

  it('显式 undefined 等价于缺省：不透传、无 warning', () => {
    const { plan, warnings } = sanitizePlan(
      { ...OLD_SHAPE, teamName: undefined, teamIcon: undefined },
      CTX,
    );
    expect(plan).not.toHaveProperty('teamName');
    expect(plan).not.toHaveProperty('teamIcon');
    expect(warnings).toEqual([]);
  });

  it('非串 → guard 不过：plan=null + 格式无效 warning', () => {
    const { plan, warnings } = sanitizePlan({ ...OLD_SHAPE, teamName: 123 }, CTX);
    expect(plan).toBeNull();
    expect(warnings).toContain('配置方案格式无效');
  });

  it('空白 teamName / teamIcon → 视为未提供：剔除并出 warning（不静默）', () => {
    const { plan, warnings } = sanitizePlan(
      { ...OLD_SHAPE, teamName: '   ', teamIcon: '' },
      CTX,
    );
    expect(plan).not.toBeNull();
    expect(plan).not.toHaveProperty('teamName');
    expect(plan).not.toHaveProperty('teamIcon');
    expect(warnings.some((w) => w.includes('团队名称'))).toBe(true);
    expect(warnings.some((w) => w.includes('团队图标'))).toBe(true);
    // agents 面不受影响
    expect(plan?.agents).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 应用面：applyOnboardingPlan → 真 sanitizePlan → 真 createTeam（契约测试，不经手构造的中间数据）
// ---------------------------------------------------------------------------

describe('applyOnboardingPlan × teamName / teamIcon', () => {
  const tmpRoot = path.join(os.tmpdir(), `onboarding-team-name-${Date.now()}`);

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

  function seedProvider(): void {
    getDb().prepare(
      `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default, created_at, platform, preset_key)
       VALUES ('prov-1', '测试供应商', 'https://api.test/v1', 'provider.prov-1.api_key', NULL, 1, datetime('now'), 'openai', NULL)`,
    ).run();
  }

  let wsId = '';

  beforeEach(async () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    process.env.AP_USER_DATA_DIR = tmpRoot;
    runMigrations();
    const agentDir = path.join(tmpRoot, 'agents');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'requirement-analyst.yaml'), VALID_YAML, 'utf-8');
    setBuiltinAgentsDir(agentDir);
    seedProvider();
    const ws = await createWorkspace(
      { name: '引导测试', directoryPath: path.join(tmpRoot, 'ws') },
      '@tester:localhost',
    );
    wsId = ws.id;
  });

  afterEach(() => {
    closeDb();
    setBuiltinAgentsDir(null);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  const PRESET_AGENT = {
    kind: 'preset' as const,
    slug: 'requirement-analyst',
    reason: 'r',
    mcps: [] as string[],
    skills: [] as string[],
  };
  const CUSTOM_AGENT = {
    kind: 'custom' as const,
    name: '测试工程师',
    iconEmoji: '🧪',
    systemPrompt: '你是测试工程师',
    toolPreset: 'standard' as const,
    reason: 'r',
    mcps: [] as string[],
    skills: [] as string[],
  };

  function input(plan: OnboardingPlan) {
    return { plan, workspaceId: wsId, providerId: 'prov-1', modelId: 'glm-test' };
  }

  interface TeamRow {
    name: string;
    icon_emoji: string;
    leader_instance_id: string;
  }

  function teamRows(): TeamRow[] {
    return getDb()
      .prepare('SELECT name, icon_emoji, leader_instance_id FROM teams WHERE workspace_id = ?')
      .all(wsId) as TeamRow[];
  }

  it('用例 4：plan 带 teamName 山海小队 + teamIcon ⛰️ → 建团同名同标，leader = 默认 agent', async () => {
    const result = await applyOnboardingPlan(
      input({
        agents: [PRESET_AGENT, CUSTOM_AGENT],
        defaultAgentIndex: 0,
        teamName: '山海小队',
        teamIcon: '⛰️',
      }),
    );
    expect(result.team?.name).toBe('山海小队');
    expect(result.team?.leaderName).toBe('需求讨论师');
    // 合法字段不产生 warning
    expect(result.warnings).toEqual([]);
    const rows = teamRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: '山海小队', icon_emoji: '⛰️' });
    // leader = defaultAgentIndex=0 的成员（需求讨论师）
    const leader = listMembers(wsId).find((m) => m.agentName === '需求讨论师');
    expect(rows[0]!.leader_instance_id).toBe(leader!.instanceId);
  });

  it('用例 5：plan 不带两字段 → 团队名 `${ws名}团队`、icon 🚀（既有缺省语义不变）', async () => {
    const result = await applyOnboardingPlan(
      input({ agents: [PRESET_AGENT, CUSTOM_AGENT], defaultAgentIndex: 0 }),
    );
    expect(result.team?.name).toBe('引导测试团队');
    expect(result.warnings).toEqual([]);
    const rows = teamRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: '引导测试团队', icon_emoji: '🚀' });
  });

  it('只带 teamName 不带 teamIcon → 名取 plan、icon 回退 🚀（两字段各自独立缺省）', async () => {
    const result = await applyOnboardingPlan(
      input({ agents: [PRESET_AGENT, CUSTOM_AGENT], defaultAgentIndex: 0, teamName: '山海小队' }),
    );
    expect(result.team?.name).toBe('山海小队');
    expect(teamRows()[0]).toMatchObject({ name: '山海小队', icon_emoji: '🚀' });
  });

  it('空白 teamName → sanitize 剔除后回退缺省命名，apply 不抛、agents 照常应用', async () => {
    // 回归锁：空白名若透传到 createTeam，会在 agents 已全部落库**之后**才抛
    // 「团队名称不能为空」——整包重试永远卡死（引导用户无法在预览页改团队名）
    const result = await applyOnboardingPlan(
      input({
        agents: [PRESET_AGENT, CUSTOM_AGENT],
        defaultAgentIndex: 0,
        teamName: '   ',
        teamIcon: '',
      }),
    );
    expect(result.applied).toHaveLength(2);
    expect(result.team?.name).toBe('引导测试团队');
    expect(teamRows()[0]).toMatchObject({ name: '引导测试团队', icon_emoji: '🚀' });
    expect(result.warnings.some((w) => w.includes('团队名称'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('团队图标'))).toBe(true);
  });

  it('整包重试幂等：带 teamName 的方案二次应用复用同一团队，不改名不重建', async () => {
    const plan: OnboardingPlan = {
      agents: [PRESET_AGENT, CUSTOM_AGENT],
      defaultAgentIndex: 0,
      teamName: '山海小队',
      teamIcon: '⛰️',
    };
    const first = await applyOnboardingPlan(input(plan));
    const second = await applyOnboardingPlan(input(plan));
    expect(teamRows()).toHaveLength(1);
    expect(second.team?.id).toBe(first.team?.id);
    expect(second.team?.name).toBe('山海小队');
  });
});
