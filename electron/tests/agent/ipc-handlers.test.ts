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
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
  presetTeamMocks,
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
      stopRunningInstancesByDefinition: vi.fn(async () => []),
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
    // 无默认实现：每个用例显式喂编排层返回值，漏喂即 undefined → handler 读
    // joinedInstanceIds 抛 TypeError，不会伪装成「组建成功」
    presetTeamMocks: {
      enablePresetTeam:
        vi.fn<(workspaceId: string, bindings: PresetTeamBinding[]) => Promise<EnablePresetTeamResult>>(),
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
// 山海小队编排层：enablePresetTeam 整体 mock（DB 语义由 preset-team.test.ts 锁死），
// SHANHAI_MEMBER_SLUGS 等常量保持真实——handler 的名单守卫要在真名单上验证
vi.mock('../../src/main/agent/preset-team', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/agent/preset-team')>()),
  enablePresetTeam: presetTeamMocks.enablePresetTeam,
}));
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
import {
  SHANHAI_MEMBER_SLUGS,
  type EnablePresetTeamResult,
  type PresetTeamBinding,
} from '../../src/main/agent/preset-team';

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

beforeEach(() => {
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
  Object.values(presetTeamMocks).forEach((m) => m.mockClear());
  registerAgentHandlers();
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
      'agent:enablePresetTeam',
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

// ── agent:enablePresetTeam（山海小队一键组建，spec 2026-11-30-builtin-shanhai-team §7.2）──
// 编排层 enablePresetTeam 整体 mock（DB 语义由 preset-team.test.ts 锁死）；SHANHAI_MEMBER_SLUGS
// 取真实常量。本组锁 IPC 层三件事：
//   1. 两道校验先于任何写入：越名单 / workspace 不存在 → reject 且编排层零调用
//   2. 已落库 ⇒ 必 resolve：落库之后的任何失败——成员行读失败（无一可启动）、单名成员的
//      def 读失败（rowToDef 坏 JSON 等成员级故障）、def 缺模型绑定、启动链抛错——只进
//      warnings，不拒绝 IPC、不影响其余成员。拒绝的后果：用户拿到「报错但团队已建成」，
//      且重试时编排层幂等返回 joinedInstanceIds=[]，未启动者永远不会被启动、也无提示
//   3. 正常路径按 joinedInstanceIds 顺序逐个走 agent:addMember 同款启动调用
describe('agent:enablePresetTeam handler', () => {
  /** 名单 slug 联合类型（取自真实常量）；def fixture 的 id 规约 builtin-<slug>（preset.ts 确定性命名） */
  type ShanhaiSlug = (typeof SHANHAI_MEMBER_SLUGS)[number];
  const makeDef = (slug: ShanhaiSlug, i: number) => ({
    ...DEF,
    id: `builtin-${slug}`,
    slug,
    name: `成员-${i + 1}-${slug}`,
    // 显式放宽为 string | null：「def 缺 modelProviderId」用例要造空 provider
    modelProviderId: 'prov-1' as string | null,
    modelName: 'm-1',
  });
  type ShanhaiDef = ReturnType<typeof makeDef>;
  const shanhaiDefs: ShanhaiDef[] = SHANHAI_MEMBER_SLUGS.map(makeDef);
  /** 按 slug 取 def；名单内必有，缺失即 fixture 漂移（noUncheckedIndexedAccess 下不用数组下标） */
  const defOf = (slug: ShanhaiSlug): ShanhaiDef => {
    const def = shanhaiDefs.find((d) => d.slug === slug);
    if (!def) throw new Error(`fixture 缺少成员 ${slug}`);
    return def;
  };
  /** 成员行：instanceId / agentUserId 逐成员唯一（与 joinedInstanceIds 一一对应） */
  const shanhaiMembers = shanhaiDefs.map((def, i) => ({
    instanceId: `inst-${def.slug}`,
    workspaceId: 'ws-1',
    agentDefinitionId: def.id,
    agentUserId: `@${def.slug}-${i + 1}:local`,
    agentName: def.name,
    iconEmoji: '',
    hasApiKeyOverride: false,
    lastRunning: false,
    createdAt: '2026-09-01T00:00:00.000Z',
  }));
  const shanhaiTeam = {
    id: 'team-shanhai',
    workspaceId: 'ws-1',
    name: '山海小队',
    iconEmoji: '⛰️',
    leaderInstanceId: `inst-${SHANHAI_MEMBER_SLUGS[0]}`,
    members: [],
    createdAt: '2026-09-01T00:00:00.000Z',
  };
  /** 四名成员全部带绑定（真名单上构造，阵容常量变更不需改这里） */
  const shanhaiBindings: PresetTeamBinding[] = SHANHAI_MEMBER_SLUGS.map((slug) => ({
    slug, modelProviderId: 'prov-1', modelName: 'm-1',
  }));
  const instanceIdOf = (def: { slug: string }): string => `inst-${def.slug}`;
  const call = (bindings: PresetTeamBinding[] = shanhaiBindings) =>
    ipcHandlers.get('agent:enablePresetTeam')!({} as never, 'ws-1', bindings) as Promise<EnablePresetTeamResult>;

  /**
   * 就位四组 mock：workspace / 编排层返回 / 成员行 / def。def 按 joined 顺序经
   * mockReturnValueOnce 喂入——handler 按 joinedInstanceIds 顺序逐个取 def，顺序漂移会
   * 让「哪个成员缺绑定」错位而被下方用例抓到。options 可注入读侧故障。
   * joined 为空时不排队成员行（handler 对幂等重跑不读成员，排了反而残留）。
   */
  interface ArrangeOptions {
    /** 替换单个成员的 def（缺省 = 名单内全部正常） */
    defsById?: Map<string, unknown>;
    /** def id → getAgentDefinition 读取时抛出的错误（模拟 rowToDef 坏 JSON 等成员级读失败） */
    defReadErrors?: Map<string, Error>;
    /** listMembers 整体抛出的错误（模拟 DB 读失败，无一可启动） */
    membersReadError?: Error;
  }
  function arrange(
    joined: string[],
    orchestration: Partial<EnablePresetTeamResult> = {},
    {
      defsById = new Map(shanhaiDefs.map((d) => [d.id, d] as const)),
      defReadErrors = new Map<string, Error>(),
      membersReadError,
    }: ArrangeOptions = {},
  ): void {
    workspaceCrudMocks.getWorkspace.mockReturnValueOnce({ ...WORKSPACE });
    presetTeamMocks.enablePresetTeam.mockResolvedValueOnce({
      team: shanhaiTeam, created: true, warnings: [], joinedInstanceIds: joined, ...orchestration,
    });
    if (joined.length === 0) return;
    if (membersReadError) {
      crudMocks.listMembers.mockImplementationOnce(() => { throw membersReadError; });
    } else {
      crudMocks.listMembers.mockReturnValueOnce(shanhaiMembers);
    }
    for (const instanceId of joined) {
      const member = shanhaiMembers.find((m) => m.instanceId === instanceId)!;
      const readError = defReadErrors.get(member.agentDefinitionId);
      if (readError) crudMocks.getAgentDefinition.mockImplementationOnce(() => { throw readError; });
      else crudMocks.getAgentDefinition.mockReturnValueOnce(defsById.get(member.agentDefinitionId));
    }
  }

  // 本组经 once 队列喂 mock；handler 中途抛错（回归态）会留下未消费的 once 值，而
  // beforeEach 的 mockClear 只清调用记录、不排空 once 队列——泄漏会让真凶之后的首个
  // 用例连带变红、归因错位。每条用例结束后恢复 vi.hoisted 里的默认实现（须逐字一致）。
  afterEach(() => {
    crudMocks.getAgentDefinition.mockReset();
    crudMocks.getAgentDefinition.mockImplementation(() => null);
    crudMocks.listMembers.mockReset();
    crudMocks.listMembers.mockImplementation(() => []);
    workspaceCrudMocks.getWorkspace.mockReset();
    workspaceCrudMocks.getWorkspace.mockImplementation(() => null);
    spawnMocks.resolveApiKey.mockReset();
    spawnMocks.resolveApiKey.mockImplementation(async () => 'sk-test');
    presetTeamMocks.enablePresetTeam.mockReset();
  });

  it('越名单 slug → 拒绝且编排层零调用、零启动（名单守卫先于任何写入）', async () => {
    const bindings: PresetTeamBinding[] = [
      { slug: SHANHAI_MEMBER_SLUGS[0], modelProviderId: 'prov-1', modelName: 'm-1' },
      { slug: 'not-in-roster', modelProviderId: 'prov-1', modelName: 'm-1' },
    ];
    await expect(call(bindings)).rejects.toThrow('名单外 slug: not-in-roster');
    expect(presetTeamMocks.enablePresetTeam).not.toHaveBeenCalled();
    expect(runtimeRegistryMocks.startAgentRuntime).not.toHaveBeenCalled();
  });

  it('一名成员 def 缺 modelProviderId → 跳过该成员、其余各启动一次、warning 披露且 IPC 不拒绝', async () => {
    const momo = defOf(SHANHAI_MEMBER_SLUGS[0]);
    const zouwu = defOf(SHANHAI_MEMBER_SLUGS[1]);
    const yinglong = defOf(SHANHAI_MEMBER_SLUGS[2]);
    const joined = [momo, zouwu, yinglong].map(instanceIdOf);
    arrange(joined, {}, { defsById: new Map<string, ShanhaiDef>([
      [momo.id, momo],
      [zouwu.id, { ...zouwu, modelProviderId: null }],
      [yinglong.id, yinglong],
    ]) });
    const res = await call();

    // 驺吾：不取 key（resolveApiKey 恰两次、各为其余两名——不用 expect.anything()，
    // 它不匹配 null，守卫失效时以 null provider 调用会被放行）、不建 spawn opts、不启动
    expect(spawnMocks.resolveApiKey).toHaveBeenCalledTimes(2);
    expect(spawnMocks.resolveApiKey).toHaveBeenCalledWith(instanceIdOf(momo), 'prov-1');
    expect(spawnMocks.resolveApiKey).toHaveBeenCalledWith(instanceIdOf(yinglong), 'prov-1');
    expect(spawnMocks.buildSpawnOpts).not.toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: instanceIdOf(zouwu) }),
    );
    // 其余两名各启动一次
    expect(runtimeRegistryMocks.startAgentRuntime).toHaveBeenCalledTimes(2);
    expect(spawnMocks.buildSpawnOpts).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: instanceIdOf(momo) }),
    );
    expect(spawnMocks.buildSpawnOpts).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: instanceIdOf(yinglong) }),
    );
    // warning 披露（成员展示名 + 原因）；编排层其余返回原样
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain(zouwu.name);
    expect(res.warnings[0]).toContain('modelProviderId');
    expect(res).toMatchObject({ created: true, joinedInstanceIds: joined });
  });

  it('启动链抛错（keychain）→ 该成员进 warnings、其后成员照常启动、IPC 不拒绝（已落库 ⇒ 必 resolve）', async () => {
    const first = defOf(SHANHAI_MEMBER_SLUGS[0]);
    const rest = shanhaiDefs.filter((d) => d.slug !== first.slug);
    const joined = shanhaiDefs.map(instanceIdOf);
    arrange(joined, { warnings: ['编排层既有 warning'] });
    // 真实错误形状：resolveApiKey 以 Error 拒绝（keychain 故障），只影响第一次调用（队长墨墨）
    spawnMocks.resolveApiKey.mockRejectedValueOnce(new Error('keychain 不可用'));
    const res = await call();

    expect(spawnMocks.buildSpawnOpts).not.toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: instanceIdOf(first) }),
    );
    // 其后成员全部照常启动——后段成员不因前段失败而漏启动
    expect(runtimeRegistryMocks.startAgentRuntime).toHaveBeenCalledTimes(rest.length);
    for (const def of rest) {
      expect(spawnMocks.buildSpawnOpts).toHaveBeenCalledWith(
        expect.objectContaining({ instanceId: instanceIdOf(def) }),
      );
    }
    // 编排层 warning 在前，runtime warning 追加在后（含成员展示名 + 错误原因）
    expect(res.warnings).toHaveLength(2);
    expect(res.warnings[0]).toBe('编排层既有 warning');
    expect(res.warnings[1]).toContain(first.name);
    expect(res.warnings[1]).toContain('启动失败：keychain 不可用');
    expect(res.created).toBe(true);
  });

  it('读取一名成员的 def 抛错（rowToDef 坏 JSON 等成员级读失败）→ 该成员进 warnings、其余照常启动、IPC 不拒绝', async () => {
    const broken = defOf(SHANHAI_MEMBER_SLUGS[1]);
    const others = shanhaiDefs.filter((d) => d.slug !== broken.slug);
    const joined = shanhaiDefs.map(instanceIdOf);
    // 真实错误形状：Error（rowToDef 的 JSON.parse 抛 SyntaxError 的同形）
    arrange(joined, {}, { defReadErrors: new Map([[broken.id, new Error('default_tools 非法 JSON')]]) });
    const res = await call();

    expect(spawnMocks.buildSpawnOpts).not.toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: instanceIdOf(broken) }),
    );
    // 失败点之前与之后的成员都照常启动（前一名 + 后两名）
    expect(runtimeRegistryMocks.startAgentRuntime).toHaveBeenCalledTimes(others.length);
    for (const def of others) {
      expect(spawnMocks.buildSpawnOpts).toHaveBeenCalledWith(
        expect.objectContaining({ instanceId: instanceIdOf(def) }),
      );
    }
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain(broken.name);
    expect(res.warnings[0]).toContain('读取 agent 定义失败：default_tools 非法 JSON');
    expect(res.created).toBe(true);
  });

  it('读取成员行整体抛错 → 无一可启动：全部新成员各进一条 warning、IPC 不拒绝', async () => {
    const joined = shanhaiDefs.map(instanceIdOf);
    arrange(joined, { warnings: ['编排层既有 warning'] }, { membersReadError: new Error('database is locked') });
    const res = await call();

    // 成员行都没读到：不再读 def、不取 key、不启动
    expect(crudMocks.getAgentDefinition).not.toHaveBeenCalled();
    expect(spawnMocks.resolveApiKey).not.toHaveBeenCalled();
    expect(runtimeRegistryMocks.startAgentRuntime).not.toHaveBeenCalled();
    // 每名新成员各一条；拿不到展示名，退化为 instanceId；编排层 warning 在前
    expect(res.warnings).toEqual([
      '编排层既有 warning',
      ...joined.map((id) => expect.stringContaining(
        `成员「${id}」未启动（读取成员行失败：database is locked）`,
      )),
    ]);
    expect(res.created).toBe(true);
  });

  it('workspace 不存在 → 拒绝且编排层零调用、零启动（workspace 校验先于写入）', async () => {
    workspaceCrudMocks.getWorkspace.mockReturnValueOnce(null);
    await expect(call()).rejects.toThrow('未找到 workspace: ws-1');
    expect(presetTeamMocks.enablePresetTeam).not.toHaveBeenCalled();
    expect(runtimeRegistryMocks.startAgentRuntime).not.toHaveBeenCalled();
  });

  it('全部正常 → 按 joinedInstanceIds 逐个走 agent:addMember 同款启动调用，编排层结果原样返回', async () => {
    const joined = shanhaiDefs.map(instanceIdOf);
    arrange(joined);
    const res = await call();

    // 参数透传：workspaceId + 同一 bindings 引用
    expect(presetTeamMocks.enablePresetTeam).toHaveBeenCalledWith('ws-1', shanhaiBindings);
    expect(crudMocks.listMembers).toHaveBeenCalledWith('ws-1');
    // 每名成员：取 key（def 的 provider）→ 建 spawn opts（agent:addMember 同字段集）→ 启动
    expect(runtimeRegistryMocks.startAgentRuntime).toHaveBeenCalledTimes(joined.length);
    for (const def of shanhaiDefs) {
      const member = shanhaiMembers.find((m) => m.agentDefinitionId === def.id)!;
      expect(crudMocks.getAgentDefinition).toHaveBeenCalledWith(def.id);
      expect(spawnMocks.resolveApiKey).toHaveBeenCalledWith(member.instanceId, 'prov-1');
      expect(spawnMocks.buildSpawnOpts).toHaveBeenCalledWith({
        instanceId: member.instanceId,
        agentUserId: member.agentUserId,
        workspaceId: 'ws-1',
        workspaceDir: WORKSPACE.directoryPath,
        def,
        llmApiKey: 'sk-test',
      });
    }
    // 无 runtime 跳过：warnings 保持编排层原样
    expect(res).toEqual({ team: shanhaiTeam, created: true, warnings: [], joinedInstanceIds: joined });
  });

  it('joinedInstanceIds 为空（同名团队已存在的幂等重跑）→ 不读成员、不启动、编排层结果原样返回', async () => {
    const orchestration: Partial<EnablePresetTeamResult> = {
      created: false,
      warnings: ['山海小队已存在，未重复创建'],
    };
    arrange([], orchestration);
    const res = await call();

    expect(crudMocks.listMembers).not.toHaveBeenCalled();
    expect(spawnMocks.resolveApiKey).not.toHaveBeenCalled();
    expect(runtimeRegistryMocks.startAgentRuntime).not.toHaveBeenCalled();
    expect(res).toEqual({ team: shanhaiTeam, ...orchestration, joinedInstanceIds: [] });
  });
});

describe('agent:removeMember handler', () => {
  it('成功：事务删除 + 销毁 runtime + 清 keychain override', async () => {
    crudMocks.removeMember.mockReturnValueOnce({ ok: true });
    const res = await ipcHandlers.get('agent:removeMember')!({} as never, 'inst-9');
    expect(res).toEqual({ ok: true });
    expect(runtimeRegistryMocks.stopAgentRuntime).toHaveBeenCalledWith('inst-9', { by: 'user', cause: '成员移除' });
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
    expect(runtimeRegistryMocks.stopAgentRuntime).toHaveBeenCalledWith('inst-stop-1', {
      by: 'user',
      cause: '用户停止',
    });
  });
});

describe('agent 成员读写平移通道', () => {
  it('agent:listMembers 委托 listMembers(workspaceId)', async () => {
    crudMocks.listMembers.mockReturnValueOnce([{ instanceId: 'inst-1' }]);
    const res = await ipcHandlers.get('agent:listMembers')!({} as never, 'ws-1');
    expect(crudMocks.listMembers).toHaveBeenCalledWith('ws-1');
    expect(res).toEqual([{ instanceId: 'inst-1' }]);
  });

  it('agent:setMemberApiKeyOverride 委托 updateAssignmentApiKey(instanceId, apiKey)', async () => {
    const res = await ipcHandlers.get('agent:setMemberApiKeyOverride')!({} as never, 'inst-1', 'sk-new');
    expect(crudMocks.updateAssignmentApiKey).toHaveBeenCalledWith('inst-1', 'sk-new');
    expect(res).toEqual({ ok: true });
  });

  it('agent:setMemberApiKeyOverride(null) 清除语义透传', async () => {
    await ipcHandlers.get('agent:setMemberApiKeyOverride')!({} as never, 'inst-1', null);
    expect(crudMocks.updateAssignmentApiKey).toHaveBeenCalledWith('inst-1', null);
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
