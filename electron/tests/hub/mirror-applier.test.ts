// electron/tests/hub/mirror-applier.test.ts
//
// 镜像应用器矩阵（momo-hub M2 spec §5.2 第 4 步 / T8b，目标节点侧）：
//   1. 新建直落：工作空间不存在 → 创建 + 七子段整体替换（含先装后落顺序观测）
//   2. confirm 分流：存在且未 confirm → conflict + 差异摘要；confirm=true → 替换
//   3. 差异摘要计数：七子段逐域 added/removed/changed 精确断言
//   4. 补装顺序与跳过：hub 记账命中跳过 / 本地点位在位跳过 / 缺失补装；
//      补装时工作空间已创建但配置未落（先装后落）
//   5. 补装失败中止：配置不落、目标保持原状；在途释放后重试成功（幂等）
//   6. 并发对账：同 workspaceName 在途 → conflict mirror_in_progress
//   7. unresolved 语义：目标无法解析的引用（mcp/agent/skill/plugin/provider）
//      软失败入回执、不阻断镜像
//   8. 入参闸：strategy 非 replace / workspaceName 越界 → bad_request
//   9. 校验失败：checksum 不符 → 快照取包失败（not_found 语义）
//  10. 契约测试：T7 构建器真实产出（buildWorkspaceSnapshot 归档）→ 应用器直接消费
//
// 环境注：真实 DB + 真实 fs + 真实 tar（AP_USER_DATA_DIR 注入）；mock 只收窄在
// 网络边界（快照下载字节 / hub 资源安装链），与 snapshot-builder.test.ts 同款。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { createGroupBindingStore } from '../../src/main/hub/group-binding-store';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { saveAgentDefinition, addMember, updateAgentDefinition } from '../../src/main/agent/crud';
import * as agentCrud from '../../src/main/agent/crud';
import { writeMemberModelOverride } from '../../src/main/agent/member-model-store';
import { resolveMemberModel } from '../../src/main/agent/member-model';
import { setBuiltinAgentsDir } from '../../src/main/agent/builtin';
import { createTeam } from '../../src/main/agent/team';
import { createProvider, listProviders, providerApiKeyRef, upsertProviderModel } from '../../src/main/agent/provider-crud';
import { registerMcpDefinition, setMcpEnabledDefinition, listRegistered } from '../../src/main/mcp/host-manager';
import { upsertPlugin, setPluginEnabled, isPluginEnabled } from '../../src/main/plugin/registry';
import { createWorkspace, listWorkspaces, getWorkspace, setDefaultAgent } from '../../src/main/workspace/crud';
import { getGlobalSettings, updateGlobalSettings } from '../../src/main/settings/crud';
import { listInstalled } from '../../src/main/skill/zip-uploader';
import { listMembers, getAgentDefinition, listAgentDefinitions, parseThinkingJsonColumn } from '../../src/main/agent/agent-queries';
import { listTeams } from '../../src/main/agent/team';
import type { SnapshotModelBinding, SnapshotMemberModelBinding } from '../../src/main/hub/snapshot-model-binding';

// 进程边界替身（snapshot-builder.test.ts 同款——applier → hub-install → momo-hub 链）
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
}));

// 窗口广播假件走显式注入（hub/index.ts 现经 electron-access 惰性取用，
// vi.mock 拦不到其内部 raw require——2026-11-13）
__setElectronApisForTest({ BrowserWindow: { getAllWindows: () => [] } });
vi.mock('../../src/main/hub/client', () => ({
  createHubClient: vi.fn(() => ({ start: vi.fn(), stop: vi.fn(), state: (): string => 'disconnected', hubProtoVer: (): string | null => null })),
  enrollOverHttp: vi.fn(async () => ({ nodeId: 'node-1', deviceToken: 'tok-1' })),
}));
// 修复波 M6：镜像插件启停改走 rebuildWorkspaceRuntimes（与 plugin:setEnabled 同
// 生效链）。本文件替身之——真实生效链由 tests/plugin/* 与 tests/mcp/* 覆盖，
// 这里只记录调用事实供「两个方向都触发、参数正确」断言。
const reloadFns = vi.hoisted(() => ({
  rebuildWorkspaceRuntimes: vi.fn(async (_pluginId: string, _workspaceId: string, _opts?: { invalidateMcpNames?: string[]; pluginAgents?: 'suspend' | 'release' }) => undefined),
  // 整分支评审修复波：整体替身要给全导出——installer.ts 从 plugin/reload 取 releasePluginAgents
  //（启用方向放行等待任务），缺了它时一旦被触发的路径走到就是「导出未定义」的 TypeError
  releasePluginAgents: vi.fn((_pluginId: string, _workspaceId: string) => undefined),
}));
vi.mock('../../src/main/plugin/reload', () => reloadFns);
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { applyMirrorSnapshot } from '../../src/main/hub/mirror-applier';
import { HubCatalogStaleError, HubPinnedVersionUnavailableError, HubSlugConflictError } from '../../src/main/resource/hub-install';
import { buildWorkspaceSnapshot } from '../../src/main/hub/snapshot-builder';
import { agentManifestYaml } from '../../src/main/hub/publish';
import type { MirrorApplierDeps } from '../../src/main/hub/mirror-applier';
import type { SnapshotManifest } from '../../src/main/hub/protocol';
import type { AgentDefinition } from '../../src/main/agent/types';

const execFileAsync = promisify(execFile);

// ── 环境脚手架 ────────────────────────────────────────────────────────────
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-mirror-'));
const memStore = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) { memStore.set(k, v); },
  async getSecret(k) { return memStore.get(k) ?? null; },
  async deleteSecret(k) { memStore.delete(k); },
};

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  reloadFns.rebuildWorkspaceRuntimes.mockClear();
  reloadFns.releasePluginAgents.mockClear();
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

// ── 快照归档构造（真实 tar——生产解包路径的同款输入）───────────────────────

interface ArchiveFixture { bytes: Buffer; checksum: string; manifest: SnapshotManifest | ManifestWithOptionalSegments }

/** manifest + 可选附加文件（relPath → content）→ tar.gz 字节 + sha256。
 *  入参放宽：可携带 modelBinding / defaultAgent / 成员级 modelBinding 可选段
 *  （pin 类型尚未含段——补位纪律同源）。 */
type ManifestWithOptionalSegments = Omit<SnapshotManifest, 'config'> & {
  config: Omit<SnapshotManifest['config'], 'agentMembers'> & {
    agentMembers?: Array<SnapshotManifest['config']['agentMembers'][number] & {
      modelBinding?: SnapshotMemberModelBinding;
    }>;
    modelBinding?: SnapshotModelBinding;
    defaultAgent?: string;
  };
};

async function makeArchive(
  manifest: SnapshotManifest | ManifestWithOptionalSegments,
  extraFiles: Record<string, string> = {},
): Promise<ArchiveFixture> {
  const stage = fs.mkdtempSync(path.join(tmpRoot, 'fixture-'));
  try {
    fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2));
    for (const [rel, content] of Object.entries(extraFiles)) {
      const target = path.join(stage, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    const archive = path.join(stage, 'fixture.tar.gz');
    const entries = ['manifest.json', ...Object.keys(extraFiles)];
    await execFileAsync('tar', ['czf', archive, '-C', stage, ...entries]);
    const bytes = fs.readFileSync(archive);
    return { bytes, checksum: crypto.createHash('sha256').update(bytes).digest('hex'), manifest };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** 基础合法 manifest（七子段空——各用例按需覆写）。 */
function baseManifest(overrides?: {
  workspaceName?: string;
  resources?: SnapshotManifest['resources'];
  /** modelBinding / defaultAgent / 成员级 modelBinding 可选段——pin 类型补位（snapshot-model-binding.ts 同源） */
  config?: Partial<Omit<SnapshotManifest['config'], 'agentMembers'>> & {
    agentMembers?: Array<SnapshotManifest['config']['agentMembers'][number] & {
      modelBinding?: SnapshotMemberModelBinding;
    }>;
    modelBinding?: SnapshotModelBinding;
    defaultAgent?: string;
  };
}): SnapshotManifest {
  return {
    workspaceName: overrides?.workspaceName ?? 'prod-dev',
    version: '20261025.010203.abcd',
    resources: overrides?.resources ?? [],
    config: {
      agentMembers: [],
      teams: [],
      mcpEnabled: [],
      skills: [],
      pluginsEnabled: [],
      providerRefs: [],
      prefs: {},
      ...overrides?.config,
    },
  };
}

/** 构造内嵌 custom 定义 YAML（与构建器同函数——可逆契约）。 */
function customYaml(name: string, slug: string, prompt = `你是 ${name}`): string {
  const def: AgentDefinition = {
    id: `def-${slug}`,
    name,
    slug,
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: prompt,
    defaultTools: [],
    source: 'custom',
    description: '',
    iconEmoji: '🤖',
    defaultMcps: [],
    defaultSkills: [],
    workspaceId: null,
    modelProviderId: null,
    modelName: 'glm-5.3',
  };
  return agentManifestYaml(def);
}

// ── 数据种子 ──────────────────────────────────────────────────────────────

async function mkWorkspace(name: string): Promise<string> {
  const ws = await createWorkspace(
    { name, directoryPath: path.join(tmpRoot, `wsdir-${randomUUID().slice(0, 8)}`) },
    'owner',
  );
  return ws.id;
}

async function seedCustomMember(wsId: string, name: string, slug: string): Promise<string> {
  saveAgentDefinition({
    id: `def-${slug}`,
    name,
    slug,
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: `你是 ${name}`,
    defaultTools: [],
    source: 'custom',
    description: '',
    iconEmoji: '🤖',
    defaultMcps: [],
    defaultSkills: [],
    workspaceId: null,
    modelProviderId: null,
    modelName: 'glm-5.3',
  });
  const m = await addMember(wsId, `def-${slug}`, `@${slug}:momo.local`);
  return m.instanceId;
}

function seedHubAccounting(itemType: 'agent' | 'skill' | 'mcp' | 'plugin', slug: string): void {
  getDb()
    .prepare(
      `INSERT INTO installed_packages (id, item_id, item_type, slug, version, cache_path, checksum)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(randomUUID(), `hub:${slug}`, itemType, slug, '1.0.0', path.join(tmpRoot, 'cache', slug), '');
}

function registerStdioMcp(name: string, opts: { enabled?: boolean } = {}): void {
  registerMcpDefinition({
    id: randomUUID(), name, version: '1.0.0',
    command: 'npx', args: [`${name}-pkg`], source: 'custom',
  });
  if (opts.enabled === false) setMcpEnabledDefinition(name, false);
}

function seedPluginRow(id: string): void {
  upsertPlugin({
    id,
    version: '0.1.0',
    manifestJson: JSON.stringify({ id, version: '0.1.0' }),
    state: 'active',
    source: 'zip',
    sourcePath: null,
    installedAt: new Date().toISOString(),
  });
}

/** 网络边界替身：快照字节固定供应；安装链记录调用序并仿真真实副作用
 *  （agent 安装会落定义——member 解析依赖该语义，mock 简化即失真）。 */
interface RecordedDeps extends MirrorApplierDeps {
  installLog: string[];
  installedSlugs: string[];
}

function makeDeps(archive: ArchiveFixture, opts: { failOn?: string } = {}): RecordedDeps {
  const installLog: string[] = [];
  const installedSlugs: string[] = [];
  const deps: RecordedDeps = {
    installLog,
    installedSlugs,
    fetchSnapshotArchive: async () => ({ bytes: archive.bytes, checksum: archive.checksum }),
    installResource: async (type, slug) => {
      // 先装后落观测点：补装发生时（a）工作空间已创建（b）成员尚未落
      installLog.push(`${type}/${slug}`);
      if (opts.failOn === `${type}/${slug}`) throw new Error(`hub 资源仓中不存在 ${type} 资源 ${type}/${slug}`);
      installedSlugs.push(slug);
      if (type === 'agent') {
        saveAgentDefinition({
          id: `def-${slug}`,
          name: slug,
          slug,
          version: '1.0.0',
          runtime: 'declarative',
          systemPrompt: `你是 ${slug}`,
          defaultTools: [],
          source: 'marketplace',
          description: '',
          iconEmoji: '🤖',
          defaultMcps: [],
          defaultSkills: [],
          workspaceId: null,
          modelProviderId: null,
          modelName: 'glm-5.3',
        });
      }
    },
  };
  return deps;
}

function applyPayload(partial: Partial<{ mirrorId: string; snapshotId: string; workspaceName: string; strategy: string; confirm: boolean }>) {
  return {
    mirrorId: partial.mirrorId ?? randomUUID(),
    snapshotId: partial.snapshotId ?? randomUUID(),
    workspaceName: partial.workspaceName ?? 'prod-dev',
    strategy: (partial.strategy ?? 'replace') as 'replace',
    ...(partial.confirm !== undefined ? { confirm: partial.confirm } : {}),
  };
}

// ── 成员级模型断言的取数口径（spec 2026-12-15 §11：镜像写的是成员覆盖） ──────────

/** 某工作空间里按 agent 名找成员，经解析链取它实际使用的模型；成员不在 → undefined（断言失败且可辨） */
function memberModelOf(agentName: string, wsName = 'prod-dev'): ReturnType<typeof resolveMemberModel> | undefined {
  const ws = listWorkspaces().find((w) => w.name === wsName);
  const member = ws && listMembers(ws.id).find((m) => m.agentName === agentName);
  return member ? resolveMemberModel(member.instanceId) : undefined;
}

/** 全部定义的模型配置（供应商 + 模型名 + 思维配置）：id → 三字段。定义零写入的对账对象
 *  （思维配置列经 agent-queries.parseThinkingJsonColumn 解析——与 getAgentDefinition 读出口径一致） */
function defModelBindings(): Record<
  string,
  { modelProviderId: string | null; modelName: string; thinkingJson: ReturnType<typeof parseThinkingJsonColumn> }
> {
  const rows = getDb()
    .prepare('SELECT id, model_provider_id, model_name, thinking_json FROM agent_definitions ORDER BY id')
    .all() as Array<{ id: string; model_provider_id: string | null; model_name: string; thinking_json: string | null }>;
  return Object.fromEntries(
    rows.map((r) => [
      r.id,
      {
        modelProviderId: r.model_provider_id,
        modelName: r.model_name,
        thinkingJson: parseThinkingJsonColumn(r.thinking_json),
      },
    ]),
  );
}

// ── 1+4. 新建直落 + 七子段 + 先装后落 ────────────────────────────────────

describe('applyMirrorSnapshot 新建直落', () => {
  it('工作空间不存在 → 创建 + 七子段整体替换 + 补装顺序（先装后落）+ unresolved 软失败', async () => {
    registerStdioMcp('my-tools');               // 目标已有同名 MCP → 启用对齐
    registerStdioMcp('ghost-mcp');              // 目标可解析（在场）→ 名单启用
    seedPluginRow('hub-plugin');                // 插件在场 → 启用面打开
    await createProvider({ name: '主供', baseUrl: 'https://api.example.com', apiKey: 'sk-target-key-000000', platform: 'openai' });

    const manifest = baseManifest({
      resources: [
        { type: 'agent', slug: 'market-agent' },   // 无记账无本地 → 补装
        { type: 'skill', slug: 'accounted-skill' }, // 有记账 → 跳过
        { type: 'mcp', slug: 'present-mcp' },       // 本地点位在位（注册名命中）→ 跳过
      ],
      config: {
        agentMembers: [
          { name: '镜像甲', customDefinition: customYaml('镜像甲', 'mirror-a') },
          { name: '市场乙', slug: 'market-agent' },
          { name: '幽灵丙', slug: 'ghost-agent' }, // 无从解析 → unresolved
        ],
        teams: [
          { name: '镜像组', leader: '镜像甲', members: ['镜像甲', '市场乙'] },
        ],
        mcpEnabled: ['my-tools', 'ghost-mcp', 'ghost-mcp-2'], // ghost-mcp-2 未注册 → unresolved
        skills: ['my-skill', 'ghost-skill'],                  // my-skill 内嵌包 → 落位；ghost → unresolved
        pluginsEnabled: [{ pluginId: 'hub-plugin', slug: 'hub-plugin' }, { pluginId: 'ghost-plugin', slug: 'ghost-plugin' }],
        providerRefs: [{ provider: 'openai', model: 'glm-5.3' }, { provider: 'anthropic' }], // anthropic 本机无 → unresolved
        prefs: { maxToolCalls: 33, memoryEnabled: true },
      },
    });
    const archive = await makeArchive(manifest, {
      'skills/my-skill/SKILL.md': '---\nname: my-skill 名\ndescription: 内嵌\nversion: 0.3.0\n---\n\n正文',
      'skills/my-skill/notes.txt': '附加资源',
    });

    seedHubAccounting('skill', 'accounted-skill');
    registerStdioMcp('present-mcp');
    const deps = makeDeps(archive);

    const outcome = await applyMirrorSnapshot(applyPayload({}), deps);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.appliedResources).toEqual(['agent/market-agent']); // 记账命中/本地点位在位均跳过
    expect(outcome.unresolvedRefs).toEqual([
      'agent:ghost-agent',
      'mcp:ghost-mcp-2',
      'skill:ghost-skill',
      'plugin:ghost-plugin',
      'provider:anthropic',
    ]);

    // 先装后落：补装时工作空间已创建（ensureWorkspace 先行）且成员为零
    expect(deps.installLog).toEqual(['agent/market-agent']);

    // 工作空间按名创建
    const ws = listWorkspaces().find((w) => w.name === 'prod-dev');
    expect(ws).toBeDefined();

    // 成员：镜像甲（custom 内嵌重建）+ 市场乙（补装后定义解析，定义名=slug——
    // mock 安装链副作用形态）；幽灵丙软失败不入
    const members = listMembers(ws!.id);
    expect(members.map((m) => m.agentName).sort()).toEqual(['market-agent', '镜像甲']);

    // 团队按名重建（leader=镜像甲；成员以 manifest 名对齐）
    const teams = listTeams(ws!.id);
    expect(teams).toHaveLength(1);
    expect(teams[0]!.name).toBe('镜像组');
    expect(teams[0]!.members.map((m) => m.agentName).sort()).toEqual(['market-agent', '镜像甲']);

    // MCP：名单内启用；名单外（present-mcp 同为 stdio custom）整体替换 → 禁用
    const byName = new Map(listRegistered().map((m) => [m.name, m.enabled]));
    expect(byName.get('my-tools')).toBe(true);
    expect(byName.get('ghost-mcp')).toBe(true);
    expect(byName.get('present-mcp')).toBe(false);

    // skill：内嵌 custom 落位（.sha256 标记 = listInstalled custom 判定源）
    const skill = listInstalled().find((s) => s.slug === 'my-skill');
    expect(skill?.source).toBe('custom');

    // 插件：本工作空间启用面打开
    expect(isPluginEnabled('hub-plugin', ws!.id)).toBe(true);

    // provider 引用对齐：本机 key 不动（keychain 实值仍在）、defaultModel 对齐
    const provider = listProviders().find((p) => p.platform === 'openai');
    expect(provider?.defaultModel).toBe('glm-5.3');
    expect(memStore.get(provider ? providerApiKeyRef(provider.id) : '')).toBe('sk-target-key-000000');

    // prefs 白名单键覆盖
    expect(getGlobalSettings().maxToolCalls).toBe(33);
  });
});

// ── 2. confirm 分流 ───────────────────────────────────────────────────────

describe('applyMirrorSnapshot confirm 分流', () => {
  it('存在且未 confirm → conflict + 差异摘要；confirm=true → 整体替换', async () => {
    const wsId = await mkWorkspace('prod-dev');
    await seedCustomMember(wsId, '旧成员', 'old-member');
    registerStdioMcp('my-tools');

    const manifest = baseManifest({
      config: {
        agentMembers: [{ name: '新成员', customDefinition: customYaml('新成员', 'new-member') }],
        mcpEnabled: ['my-tools'],
        prefs: { maxToolCalls: 33 },
      },
    });
    const archive = await makeArchive(manifest);
    const deps = makeDeps(archive);

    const conflict = await applyMirrorSnapshot(applyPayload({}), deps);
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.code).toBe('conflict');
    expect(conflict.diffSummary).toEqual({ added: 1, removed: 1, changed: 1 }); // 成员±1 + prefs 变更 1
    // conflict 早退：配置未动
    expect(listMembers(wsId)).toHaveLength(1);
    expect(getGlobalSettings().maxToolCalls).toBe(-1);

    const confirmed = await applyMirrorSnapshot(applyPayload({ confirm: true }), deps);
    expect(confirmed.ok).toBe(true);
    const members = listMembers(wsId);
    expect(members.map((m) => m.agentName)).toEqual(['新成员']);
    expect(getGlobalSettings().maxToolCalls).toBe(33);
  });
});

// ── 3. 差异摘要计数专项 ───────────────────────────────────────────────────

describe('computeDiffSummary 七子段计数（经 conflict 路径断言）', () => {
  it('成员/团队/MCP/skill/插件/provider/prefs 各域精确计数', async () => {
    const wsId = await mkWorkspace('prod-dev');
    await seedCustomMember(wsId, '保留甲', 'keep-a');
    await seedCustomMember(wsId, '多余乙', 'extra-b');
    const mateA = await seedCustomMember(wsId, '队友甲', 'mate-a');
    const mateB = await seedCustomMember(wsId, '队友乙', 'mate-b');
    createTeam(wsId, '变更组', '👥', [mateA, mateB], mateA);

    registerStdioMcp('kept-mcp');
    registerStdioMcp('dropped-mcp');
    seedPluginRow('kept-plugin');
    seedPluginRow('dropped-plugin');
    setPluginEnabled('kept-plugin', wsId, true);
    setPluginEnabled('dropped-plugin', wsId, true);
    await createProvider({ name: 'P1', baseUrl: 'https://a.example.com', apiKey: 'sk-a-000000000000', platform: 'openai' });
    // 归档 prefs maxToolCalls=50 视为「同值」——本地默认已 -1（2026-11-09 起），显式对齐保持该前提
    updateGlobalSettings({ maxToolCalls: 50 });

    const manifest = baseManifest({
      config: {
        // 成员：保留甲（同名同 custom 键 → 无差异）+ 新成员（added）
        agentMembers: [
          { name: '保留甲', customDefinition: customYaml('保留甲', 'keep-a') },
          { name: '新成员', customDefinition: customYaml('新成员', 'brand-new') },
        ],
        // 团队：变更组成员集变化（changed）；旧组/队友们不在快照（removed 计旧组 1——多余乙组的成员行也是 removed）
        teams: [{ name: '变更组', leader: '队友乙', members: ['队友甲', '队友乙', '新成员'] }],
        mcpEnabled: ['kept-mcp', 'added-mcp'],
        skills: ['builtin-skill-ghost'], // 目标无 → added
        pluginsEnabled: [{ pluginId: 'kept-plugin', slug: 'kept-plugin' }],
        providerRefs: [{ provider: 'openai' }, { provider: 'anthropic' }], // anthropic 缺 → added
        prefs: { maxToolCalls: 50, maxConcurrentTasks: 9 }, // maxToolCalls 同值；并发数变更 → changed 1
      },
    });
    const outcome = await applyMirrorSnapshot(applyPayload({}), makeDeps(await makeArchive(manifest)));
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    // 成员：新成员 added 1；多余乙/队友甲/队友乙 removed 3（保留甲同键无差异）
    // 团队：变更组 leader+成员集变化 changed 1（无整队增删）
    // MCP：added-mcp added 1；dropped-mcp removed 1
    // skill：builtin-skill-ghost added 1；插件：dropped-plugin removed 1
    // provider：anthropic 缺席 added 1；prefs：maxConcurrentTasks 3→9 changed 1
    expect(outcome.diffSummary).toEqual({ added: 4, removed: 5, changed: 2 });
  });
});

// ── 修复波 M6：镜像插件启停走 rebuildWorkspaceRuntimes ────────────────────
// 改前镜像直接 setPluginEnabled（启停不触达在线成员的运行时——启用方向在线成员
// 拿不到新插件工具 / MCP，停用方向能力摘除要等下一轮 spawn）。改后与插件页
// plugin:setEnabled 同一生效链；fire-and-forget，镜像主流程不因重配置失败而失败。

describe('镜像插件启停接 rebuildWorkspaceRuntimes（修复波 M6）', () => {
  it('启用方向：镜像打开的插件 → rebuild(pluginId, ws)（不失效池——无旧连接可断；pluginAgents: release 放行等待任务并广播）', async () => {
    const wsId = await mkWorkspace('prod-dev');
    seedPluginRow('fresh-plugin');
    const manifest = baseManifest({
      config: { pluginsEnabled: [{ pluginId: 'fresh-plugin', slug: 'fresh-plugin' }] },
    });
    const outcome = await applyMirrorSnapshot(
      applyPayload({ confirm: true }),
      makeDeps(await makeArchive(manifest)),
    );
    expect(outcome.ok).toBe(true);
    // fire-and-forget：等异步链落定再断言
    await vi.waitFor(() =>
      expect(reloadFns.rebuildWorkspaceRuntimes).toHaveBeenCalledWith(
        'fresh-plugin', wsId, { invalidateMcpNames: undefined, pluginAgents: 'release' },
      ),
    );
  });

  it('停用方向：镜像关掉的插件 → rebuild 带 invalidateMcpNames（该插件 MCP 名单）与 pluginAgents: suspend（挂起其智能体成员）', async () => {
    const wsId = await mkWorkspace('prod-dev');
    seedPluginRow('gone-plugin');
    // 该插件名下一条 MCP——停用方向应携带它的名字失效池（先断旧代际的活连接）
    registerMcpDefinition({
      id: randomUUID(), name: 'gone-mcp', version: '1.0.0',
      command: 'npx', args: [], source: 'plugin', pluginId: 'gone-plugin',
    });
    setPluginEnabled('gone-plugin', wsId, true);
    const manifest = baseManifest({ config: { pluginsEnabled: [] } });
    const outcome = await applyMirrorSnapshot(
      applyPayload({ confirm: true }),
      makeDeps(await makeArchive(manifest)),
    );
    expect(outcome.ok).toBe(true);
    await vi.waitFor(() =>
      expect(reloadFns.rebuildWorkspaceRuntimes).toHaveBeenCalledWith(
        'gone-plugin', wsId, { invalidateMcpNames: ['gone-mcp'], pluginAgents: 'suspend' },
      ),
    );
    // 镜像面本身照旧：启停对齐已落库
    expect(isPluginEnabled('gone-plugin', wsId)).toBe(false);
  });

  it('无启停变化（快照与本地同向）→ 不触发 rebuild（无变化零扰动）', async () => {
    const wsId = await mkWorkspace('prod-dev');
    seedPluginRow('kept-plugin');
    setPluginEnabled('kept-plugin', wsId, true);
    const manifest = baseManifest({
      config: { pluginsEnabled: [{ pluginId: 'kept-plugin', slug: 'kept-plugin' }] },
    });
    const outcome = await applyMirrorSnapshot(
      applyPayload({ confirm: true }),
      makeDeps(await makeArchive(manifest)),
    );
    expect(outcome.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(reloadFns.rebuildWorkspaceRuntimes).not.toHaveBeenCalled();
  });
});

// ── 5. 补装失败中止 + 幂等重试 ────────────────────────────────────────────

describe('applyMirrorSnapshot 补装失败中止', () => {
  it('任一资源失败 → 配置不落、目标保持原状；重试成功（已装资源保留幂等）', async () => {
    const wsId = await mkWorkspace('prod-dev');
    await seedCustomMember(wsId, '旧成员', 'old-member');
    updateGlobalSettings({ maxToolCalls: 50 });

    const manifest = baseManifest({
      resources: [
        { type: 'agent', slug: 'ok-agent' },
        { type: 'skill', slug: 'bad-skill' },
      ],
      config: {
        agentMembers: [{ name: '新成员', customDefinition: customYaml('新成员', 'new-member') }],
        prefs: { maxToolCalls: 33 },
      },
    });
    const archive = await makeArchive(manifest);
    const failDeps = makeDeps(archive, { failOn: 'skill/bad-skill' });

    const failed = await applyMirrorSnapshot(applyPayload({ confirm: true }), failDeps);
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.code).toBe('internal');
    expect(failed.message).toContain('资源补装失败');
    expect(failed.message).toContain('配置未落库');
    // 中止语义：配置零写入
    expect(listMembers(wsId).map((m) => m.agentName)).toEqual(['旧成员']);
    expect(getGlobalSettings().maxToolCalls).toBe(50);
    // 已装资源保留（ok-agent 已落定义——幂等重试的跳过基础）
    expect(failDeps.installedSlugs).toEqual(['ok-agent']);

    // 重试：ok-agent 本地点位在位 → 跳过；bad-skill 成功 → 整体落库
    const retryDeps = makeDeps(archive);
    const retried = await applyMirrorSnapshot(applyPayload({ confirm: true }), retryDeps);
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.appliedResources).toEqual(['skill/bad-skill']); // ok-agent 不重复装
    expect(listMembers(wsId).map((m) => m.agentName)).toEqual(['新成员']);
    expect(getGlobalSettings().maxToolCalls).toBe(33);
  });
});

// ── 5b. 补装遇 stale 目录：跳过并记 unresolvedRefs（其余资源继续）──────────

describe('applyMirrorSnapshot 补装 stale 目录（M2.4 T1）', () => {
  /** stale 抛错的可控安装链：staleOn 资源抛 HubCatalogStaleError，其余照常落装 */
  function makeStaleDeps(
    archive: ArchiveFixture,
    opts: { staleOn?: string; failOn?: string } = {},
  ): RecordedDeps {
    const deps = makeDeps(archive, opts.failOn ? { failOn: opts.failOn } : {});
    const base = deps.installResource!;
    deps.installResource = async (type, slug, workspaceId) => {
      if (opts.staleOn === `${type}/${slug}`) {
        deps.installLog.push(`${type}/${slug}`); // 尝试序观测（抛出前记录）
        throw new HubCatalogStaleError('无法连接到 momo-hub 获取最新目录（已装版本保持不变），请稍后重试');
      }
      await base(type, slug, workspaceId);
    };
    return deps;
  }

  it('stale 抛错 → 该资源跳过 + unresolvedRefs 记原因，其余资源仍装成功（整体 ok）', async () => {
    const wsId = await mkWorkspace('prod-dev');
    const manifest = baseManifest({
      resources: [
        { type: 'agent', slug: 'ok-first' },
        { type: 'skill', slug: 'stale-skill' },
        { type: 'agent', slug: 'ok-second' },
      ],
    });
    const archive = await makeArchive(manifest);
    const deps = makeStaleDeps(archive, { staleOn: 'skill/stale-skill' });

    const outcome = await applyMirrorSnapshot(applyPayload({ confirm: true }), deps);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // stale 资源跳过、不中止：其余资源照常补装
    expect(outcome.appliedResources).toEqual(['agent/ok-first', 'agent/ok-second']);
    expect(deps.installLog).toEqual(['agent/ok-first', 'skill/stale-skill', 'agent/ok-second']);
    // 跳过原因压入既有 unresolvedRefs（不新增回执字段）
    expect(outcome.unresolvedRefs).toEqual([
      'skill:stale-skill（无法获取 hub 最新目录，已跳过）',
    ]);
    expect(listAgentDefinitions().some((d) => d.slug === 'ok-first')).toBe(true);
    expect(listAgentDefinitions().some((d) => d.slug === 'ok-second')).toBe(true);
    // 配置落库未被 stale 跳过阻断（工作空间已是目标态）
    expect(listWorkspaces().some((w) => w.id === wsId)).toBe(true);
  });

  it('本地 slug 冲突（HubSlugConflictError）→ 同款软失败：跳过入 unresolvedRefs，其余资源继续（M5.0 §7.5）', async () => {
    const wsId = await mkWorkspace('prod-dev');
    const manifest = baseManifest({
      resources: [
        { type: 'agent', slug: 'ok-first' },
        { type: 'skill', slug: 'clash-skill' },
        { type: 'agent', slug: 'ok-second' },
      ],
    });
    const archive = await makeArchive(manifest);
    const deps = makeDeps(archive);
    const base = deps.installResource!;
    deps.installResource = async (type, slug, workspaceId) => {
      if (`${type}/${slug}` === 'skill/clash-skill') {
        deps.installLog.push(`${type}/${slug}`);
        throw new HubSlugConflictError(
          '本地已有同名自定义资源（skill「clash-skill」）；如需安装请先删除或改名本地版本',
        );
      }
      await base(type, slug, workspaceId);
    };

    const outcome = await applyMirrorSnapshot(applyPayload({ confirm: true }), deps);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.appliedResources).toEqual(['agent/ok-first', 'agent/ok-second']);
    expect(outcome.unresolvedRefs).toEqual([
      'skill:clash-skill（本地已有同名自定义资源，保留本地版本，已跳过）',
    ]);
    expect(listWorkspaces().some((w) => w.id === wsId)).toBe(true);
  });

  it('非 stale 错误仍整体中止（即使前一项 stale 已跳过）', async () => {
    const wsId = await mkWorkspace('prod-dev');
    await seedCustomMember(wsId, '旧成员', 'old-member');
    updateGlobalSettings({ maxToolCalls: 50 });
    const manifest = baseManifest({
      resources: [
        { type: 'skill', slug: 'stale-skill' },
        { type: 'agent', slug: 'bad-agent' },
      ],
      config: { prefs: { maxToolCalls: 33 } },
    });
    const archive = await makeArchive(manifest);
    const deps = makeStaleDeps(archive, { staleOn: 'skill/stale-skill', failOn: 'agent/bad-agent' });

    const outcome = await applyMirrorSnapshot(applyPayload({ confirm: true }), deps);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('internal');
    expect(outcome.message).toContain('资源补装失败');
    expect(outcome.message).toContain('配置未落库');
    // 中止语义：配置零写入（prefs 保持原值），stale 的软失败不掩盖真失败
    expect(getGlobalSettings().maxToolCalls).toBe(50);
    expect(listMembers(wsId).map((m) => m.agentName)).toEqual(['旧成员']);
  });
});

// ── 5c. B13 钉死版本补装（M3.4 §2.3——resources[].version 镜像升级语义）───

describe('applyMirrorSnapshot 钉死版本补装（B13）', () => {
  /** 记录 pinned 参数的安装链替身（调用序 + 收到的钉死版本一并入账） */
  function makePinnedDeps(archive: ArchiveFixture, opts: { unavailableOn?: string } = {}): MirrorApplierDeps & {
    installLog: string[];
  } {
    const installLog: string[] = [];
    const deps: MirrorApplierDeps & { installLog: string[] } = {
      installLog,
      fetchSnapshotArchive: async () => ({ bytes: archive.bytes, checksum: archive.checksum }),
      installResource: async (type, slug, _workspaceId, pinnedVersion) => {
        installLog.push(pinnedVersion === undefined ? `${type}/${slug}` : `${type}/${slug}@${pinnedVersion}`);
        if (opts.unavailableOn === `${type}/${slug}`) {
          throw new HubPinnedVersionUnavailableError(
            `momo-hub 目录中 ${type}「${slug}」无版本 ${pinnedVersion}（版本行不存在或已撤回）`,
          );
        }
        if (type === 'agent') {
          saveAgentDefinition({
            id: `def-${slug}`,
            name: slug,
            slug,
            version: pinnedVersion ?? '1.0.0',
            runtime: 'declarative',
            systemPrompt: `你是 ${slug}`,
            defaultTools: [],
            source: 'marketplace',
            description: '',
            iconEmoji: '🤖',
            defaultMcps: [],
            defaultSkills: [],
            workspaceId: null,
            modelProviderId: null,
            modelName: 'glm-5.3',
          });
        }
      },
    };
    return deps;
  }

  function seedAccounting(itemType: 'agent' | 'skill' | 'mcp' | 'plugin', slug: string, version: string): void {
    getDb()
      .prepare(
        `INSERT INTO installed_packages (id, item_id, item_type, slug, version, cache_path, checksum)
         VALUES (?, ?, ?, ?, ?, '', '')`,
      )
      .run(randomUUID(), `hub:${slug}`, itemType, slug, version);
  }

  it('fresh（未装）+ version 在场 → installResource 收到 pinnedVersion，按钉死版安装', async () => {
    const manifest = baseManifest({
      resources: [{ type: 'agent', slug: 'pinned-agent', version: '1.5.0' }],
    });
    const archive = await makeArchive(manifest);
    const deps = makePinnedDeps(archive);

    const outcome = await applyMirrorSnapshot(applyPayload({ confirm: true }), deps);
    expect(outcome.ok).toBe(true);
    expect(deps.installLog).toEqual(['agent/pinned-agent@1.5.0']);
    expect(outcome.ok && outcome.appliedResources).toEqual(['agent/pinned-agent']);
  });

  it('钉死版本不可得（HubPinnedVersionUnavailableError）→ 跳过入 unresolvedRefs，不中止其余资源', async () => {
    const manifest = baseManifest({
      resources: [
        { type: 'agent', slug: 'ok-agent' },
        { type: 'skill', slug: 'gone-skill', version: '0.9.0' },
      ],
    });
    const archive = await makeArchive(manifest);
    const deps = makePinnedDeps(archive, { unavailableOn: 'skill/gone-skill' });

    const outcome = await applyMirrorSnapshot(applyPayload({ confirm: true }), deps);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(deps.installLog).toEqual(['agent/ok-agent', 'skill/gone-skill@0.9.0']);
    expect(outcome.appliedResources).toEqual(['agent/ok-agent']);
    // 沿 stale 跳过模式：软失败原因进 unresolvedRefs（含钉死版本定位）
    expect(outcome.unresolvedRefs).toEqual([
      'skill:gone-skill（钉死版本 0.9.0 不存在或已撤回，已跳过）',
    ]);
  });

  it('记账 1.0.0 < pinned 1.5.0 → 升级调用（M2.3「不升级旧版」边界打开——仅带 version 的 manifest 触发）', async () => {
    seedAccounting('skill', 'up-skill', '1.0.0');
    const manifest = baseManifest({
      resources: [{ type: 'skill', slug: 'up-skill', version: '1.5.0' }],
    });
    const archive = await makeArchive(manifest);
    const deps = makePinnedDeps(archive);

    const outcome = await applyMirrorSnapshot(applyPayload({ confirm: true }), deps);
    expect(outcome.ok).toBe(true);
    expect(deps.installLog).toEqual(['skill/up-skill@1.5.0']);
  });

  it('记账 2.0.0 ≥ pinned 1.5.0 → 跳过（alreadyLatest 语义——installResource 零调用）', async () => {
    seedAccounting('skill', 'ahead-skill', '2.0.0');
    const manifest = baseManifest({
      resources: [{ type: 'skill', slug: 'ahead-skill', version: '1.5.0' }],
    });
    const archive = await makeArchive(manifest);
    const deps = makePinnedDeps(archive);

    const outcome = await applyMirrorSnapshot(applyPayload({ confirm: true }), deps);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(deps.installLog).toEqual([]);
    expect(outcome.appliedResources).toEqual([]);
  });

  it('记账在场但 manifest 无 version → 旧跳过语义零变化（回归锁）', async () => {
    seedAccounting('skill', 'legacy-skill', '1.0.0');
    const manifest = baseManifest({
      resources: [{ type: 'skill', slug: 'legacy-skill' }],
    });
    const archive = await makeArchive(manifest);
    const deps = makePinnedDeps(archive);

    const outcome = await applyMirrorSnapshot(applyPayload({ confirm: true }), deps);
    expect(outcome.ok).toBe(true);
    expect(deps.installLog).toEqual([]);
  });
});

// ── 6. 并发对账 ───────────────────────────────────────────────────────────

describe('applyMirrorSnapshot 并发对账', () => {
  it('同 workspaceName 在途 → 第二发 conflict mirror_in_progress', async () => {
    const archive = await makeArchive(baseManifest());
    let releaseFirst: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const deps: MirrorApplierDeps = {
      fetchSnapshotArchive: async () => {
        await gate; // 第一发挂在取包阶段（在途窗口）
        return { bytes: archive.bytes, checksum: archive.checksum };
      },
      installResource: async () => undefined,
    };
    const first = applyMirrorSnapshot(applyPayload({ confirm: true }), deps);
    await new Promise<void>((resolve) => setImmediate(resolve)); // 第一发已进入在途

    const second = await applyMirrorSnapshot(applyPayload({ confirm: true }), makeDeps(archive));
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.code).toBe('conflict');
    expect(second.message).toContain('mirror_in_progress');

    releaseFirst!(); // Promise executor 内赋值——TS 流分析不可达，非空断言直呼
    const firstOutcome = await first;
    expect(firstOutcome.ok).toBe(true);
  });
});

// ── 8+9. 入参闸与校验失败 ─────────────────────────────────────────────────

describe('applyMirrorSnapshot 入参闸与校验', () => {
  it('strategy 非 replace → bad_request；workspaceName 空 → bad_request', async () => {
    const archive = await makeArchive(baseManifest());
    const deps = makeDeps(archive);
    const badStrategy = await applyMirrorSnapshot(
      applyPayload({ strategy: 'merge' as unknown as 'replace' }), deps,
    );
    expect(badStrategy).toMatchObject({ ok: false, code: 'bad_request' });
    const badName = await applyMirrorSnapshot(applyPayload({ workspaceName: '' }), deps);
    expect(badName).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it('checksum 不符 → 快照取包失败（目标零写入）', async () => {
    const archive = await makeArchive(baseManifest());
    const deps: MirrorApplierDeps = {
      fetchSnapshotArchive: async () => ({ bytes: archive.bytes, checksum: '0'.repeat(64) }),
      installResource: async () => undefined,
    };
    const outcome = await applyMirrorSnapshot(applyPayload({}), deps);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('not_found');
    expect(outcome.message).toContain('快照校验失败');
    expect(listWorkspaces()).toHaveLength(0);
  });
});

// ── 10. 契约测试：构建器真实产出 → 应用器直接消费 ─────────────────────────

describe('applyMirrorSnapshot modelBinding 段（D4 / RM2-10）', () => {
  it('段在场 → 写目标默认模型偏好（provider.defaultModel + defaultChatModel）+ 成员覆盖回写（成员级：定义零写入，委派首跑病灶闭合）', async () => {
    const p = await createProvider({
      name: 'B 主供', baseUrl: 'https://api.b.example/v1',
      apiKey: 'sk-b-key-000000', platform: 'anthropic',
    }); // 目标态：provider 在场、无 defaultModel、全局未设默认模型
    const manifest = baseManifest({
      config: {
        agentMembers: [{ name: '镜像甲', customDefinition: customYaml('镜像甲', 'mirror-mb') }],
        modelBinding: { provider: 'anthropic', model: 'glm-5.3' },
      },
    });
    const archive = await makeArchive(manifest);

    const outcome = await applyMirrorSnapshot(applyPayload({}), makeDeps(archive));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.unresolvedRefs ?? []).not.toContain('modelBinding:anthropic');

    expect(listProviders().find((x) => x.platform === 'anthropic')?.defaultModel).toBe('glm-5.3');
    expect(getGlobalSettings().defaultChatModel).toEqual({ providerId: p.id, modelId: 'glm-5.3' });
    // spawn 硬校验闭合：内嵌定义（发布链不携带模型绑定 → modelProviderId 空）不动，
    // 缺的模型由自愈②回写到**成员覆盖**上
    const def = listAgentDefinitions().find((d) => d.slug === 'mirror-mb');
    expect(def?.modelProviderId).toBeNull();
    expect(memberModelOf('镜像甲')).toEqual({ source: 'member', providerId: p.id, modelName: 'glm-5.3', thinkingJson: null });
  });

  it('RM2-10：B 本机显式选择不覆盖（provider.defaultModel 与 defaultChatModel 均保留）', async () => {
    const p = await createProvider({
      name: 'B 自选', baseUrl: 'https://api.b.example/v1',
      apiKey: 'sk-b-key-000001', platform: 'anthropic', defaultModel: 'my-own-model',
    });
    updateGlobalSettings({ defaultChatModel: { providerId: p.id, modelId: 'my-own-model' } });
    const manifest = baseManifest({
      config: {
        agentMembers: [{ name: '镜像甲', customDefinition: customYaml('镜像甲', 'mirror-mb2') }],
        modelBinding: { provider: 'anthropic', model: 'glm-5.3' },
      },
    });
    const archive = await makeArchive(manifest);

    const outcome = await applyMirrorSnapshot(applyPayload({ workspaceName: 'prod-dev-2' }), makeDeps(archive));
    expect(outcome.ok).toBe(true);

    expect(listProviders().find((x) => x.platform === 'anthropic')?.defaultModel).toBe('my-own-model');
    expect(getGlobalSettings().defaultChatModel).toEqual({ providerId: p.id, modelId: 'my-own-model' });
    // 成员本身没有显式选择（定义与成员都没配）→ 成员覆盖回写兜底仍生效（不属「本机显式选择」）；
    // 定义零写入
    expect(listAgentDefinitions().find((d) => d.slug === 'mirror-mb2')?.modelProviderId).toBeNull();
    expect(memberModelOf('镜像甲', 'prod-dev-2')).toEqual({ source: 'member', providerId: p.id, modelName: 'glm-5.3', thinkingJson: null });
  });

  it('provider 不存在（platform 无匹配）→ 软失败入 unresolvedRefs，不阻断镜像', async () => {
    await createProvider({
      name: 'B 主供', baseUrl: 'https://api.b.example/v1',
      apiKey: 'sk-b-key-000002', platform: 'openai',
    });
    const manifest = baseManifest({
      config: { modelBinding: { provider: 'anthropic', model: 'claude-x' } },
    });
    const archive = await makeArchive(manifest);

    const outcome = await applyMirrorSnapshot(applyPayload({ workspaceName: 'prod-dev-3' }), makeDeps(archive));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.unresolvedRefs).toContain('modelBinding:anthropic');
    expect(getGlobalSettings().defaultChatModel).toBeUndefined();
  });

  it('旧快照无段（1.2.0 兼容）→ 应用照常，默认模型偏好零触碰', async () => {
    await createProvider({
      name: 'B 主供', baseUrl: 'https://api.b.example/v1',
      apiKey: 'sk-b-key-000003', platform: 'anthropic',
    });
    const archive = await makeArchive(baseManifest({ workspaceName: 'prod-dev-4' }));

    const outcome = await applyMirrorSnapshot(applyPayload({ workspaceName: 'prod-dev-4' }), makeDeps(archive));
    expect(outcome.ok).toBe(true);
    expect(listProviders().find((x) => x.platform === 'anthropic')?.defaultModel).toBeNull();
    expect(getGlobalSettings().defaultChatModel).toBeUndefined();
  });
});

describe('applyMirrorSnapshot defaultAgent 段（D2）', () => {
  it('空目标应用后默认实例在位——resolveAgentInstance 兜底链的两输入（默认位 + 在册成员）闭合', async () => {
    const manifest = baseManifest({
      workspaceName: 'prod-d2a',
      config: {
        agentMembers: [
          { name: '甲', customDefinition: customYaml('甲', 'd2-a') },
          { name: '乙', customDefinition: customYaml('乙', 'd2-b') },
        ],
        defaultAgent: '乙',
      },
    });
    const archive = await makeArchive(manifest);

    const outcome = await applyMirrorSnapshot(applyPayload({ workspaceName: 'prod-d2a' }), makeDeps(archive));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.unresolvedRefs ?? []).not.toContain('defaultAgent:乙');

    const ws = getWorkspace(listWorkspaces().find((w) => w.name === 'prod-d2a')!.id);
    const defaultInstanceId = ws?.defaultAgentInstanceId;
    expect(defaultInstanceId).toBeTruthy();
    // resolveAgentInstanceProduct 消费面逐层断言：默认位指向在册成员，且该成员
    // 的定义正是快照默认 agent（按名对齐——'乙' → def d2-b）
    const member = listMembers(ws!.id).find((m) => m.instanceId === defaultInstanceId);
    expect(member).toBeTruthy();
    expect(member?.agentName).toBe('乙');
    expect(getAgentDefinition(member!.agentDefinitionId)?.slug).toBe('d2-b');
  });

  it('段在场但成员未重建 → unresolvedRefs 记录，默认位不写', async () => {
    const manifest = baseManifest({
      workspaceName: 'prod-d2b',
      config: { agentMembers: [], defaultAgent: '幽灵成员' },
    });
    const archive = await makeArchive(manifest);

    const outcome = await applyMirrorSnapshot(applyPayload({ workspaceName: 'prod-d2b' }), makeDeps(archive));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.unresolvedRefs).toContain('defaultAgent:幽灵成员');
    const ws = listWorkspaces().find((w) => w.name === 'prod-d2b');
    expect(ws && getWorkspace(ws.id)?.defaultAgentInstanceId == null).toBe(true);
  });

  it('旧快照无段 → 默认位零触碰（1.2.0 兼容）', async () => {
    const manifest = baseManifest({
      workspaceName: 'prod-d2c',
      config: { agentMembers: [{ name: '甲', customDefinition: customYaml('甲', 'd2-c') }] },
    });
    const archive = await makeArchive(manifest);

    const outcome = await applyMirrorSnapshot(applyPayload({ workspaceName: 'prod-d2c' }), makeDeps(archive));
    expect(outcome.ok).toBe(true);
    const ws = listWorkspaces().find((w) => w.name === 'prod-d2c');
    expect(ws && getWorkspace(ws.id)?.defaultAgentInstanceId == null).toBe(true);
  });
});

describe('applyMirrorSnapshot modelBinding 自愈（D4 验收：重镜像修复 → 成员级）', () => {
  const buildMbArchive = (wsName: string, slug: string): Promise<ArchiveFixture> =>
    makeArchive(
      baseManifest({
        workspaceName: wsName,
        config: {
          agentMembers: [{ name: '甲', customDefinition: customYaml('甲', slug) }],
          modelBinding: { provider: 'anthropic', model: 'glm-5.3' },
        },
      }),
    );

  it('首镜 provider 缺席 → 注册 provider 后重镜像 → 既有成员空缺绑定回填到成员覆盖（定义零写入）', async () => {
    const archive = await buildMbArchive('prod-d4a', 'd4-a');
    const first = await applyMirrorSnapshot(applyPayload({ workspaceName: 'prod-d4a' }), makeDeps(archive));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.unresolvedRefs).toContain('modelBinding:anthropic');
    expect(listAgentDefinitions().find((d) => d.slug === 'd4-a')?.modelProviderId).toBeFalsy();
    expect(memberModelOf('甲', 'prod-d4a')).toBeNull(); // 首镜：成员与定义都没有模型

    const p = await createProvider({
      name: 'B 后注册', baseUrl: 'https://api.b.example/v1',
      apiKey: 'sk-d4-key-000000', platform: 'anthropic',
    });
    const second = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'prod-d4a', confirm: true }),
      makeDeps(await buildMbArchive('prod-d4a', 'd4-a')),
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.unresolvedRefs ?? []).not.toContain('modelBinding:anthropic');
    // 回填落在成员覆盖上；定义不被回写
    expect(listAgentDefinitions().find((d) => d.slug === 'd4-a')?.modelProviderId).toBeNull();
    expect(memberModelOf('甲', 'prod-d4a')).toEqual({ source: 'member', providerId: p.id, modelName: 'glm-5.3', thinkingJson: null });
  });

  it('worker 手设绑定在重镜像后保留（不被整体替换清回 NULL）；成员跟随定义的有效绑定、不写覆盖', async () => {
    const bindingP = await createProvider({
      name: '绑定供', baseUrl: 'https://api.b.example/v1',
      apiKey: 'sk-d4-key-000001', platform: 'anthropic',
    });
    const manualP = await createProvider({
      name: '手设供', baseUrl: 'https://api.b.example/v1',
      apiKey: 'sk-d4-key-000002', platform: 'openai',
    });
    const first = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'prod-d4b' }),
      makeDeps(await buildMbArchive('prod-d4b', 'd4-b')),
    );
    expect(first.ok).toBe(true);

    // worker 手设显式绑定（「编辑成员 → 模型供应商」UI 的 DB 等价路径）
    const defId = listAgentDefinitions().find((d) => d.slug === 'd4-b')!.id;
    updateAgentDefinition({ id: defId, modelProviderId: manualP.id, modelName: 'manual-model' });

    const second = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'prod-d4b', confirm: true }),
      makeDeps(await buildMbArchive('prod-d4b', 'd4-b')),
    );
    expect(second.ok).toBe(true);
    const def = listAgentDefinitions().find((d) => d.slug === 'd4-b');
    expect(def?.modelProviderId).toBe(manualP.id); // 有效绑定不动（RM2-10 显式选择语义）
    expect(def?.modelProviderId).not.toBe(bindingP.id);
    expect(def?.modelName).toBe('manual-model');
    // 自愈②「有有效绑定不动」：成员跟随定义的手设绑定，不另写成员覆盖
    expect(memberModelOf('甲', 'prod-d4b')).toEqual({ source: 'definition', providerId: manualP.id, modelName: 'manual-model', thinkingJson: null });
  });

  it('D4 自愈①：既有定义带 thinking_json、重镜像复用它 → 思维配置原样保留（有绑定、无绑定都保留，与 builtin 启动再同步同口径）', async () => {
    const preset = await createProvider({
      name: '本机已配供', baseUrl: 'https://preset.example/v1',
      apiKey: 'sk-d4-key-000008', platform: 'openai',
    });
    // 目标节点上已有的两个定义：一个已配绑定、一个没有绑定
    const seedDef = (id: string, name: string, slug: string, modelProviderId: string | null, modelName: string): void => {
      saveAgentDefinition({
        id, name, slug, version: '1.0.0', runtime: 'declarative', systemPrompt: `你是 ${name}`,
        defaultTools: [], source: 'custom', description: '', iconEmoji: '🤖', defaultMcps: [], defaultSkills: [],
        workspaceId: null, modelProviderId, modelName,
      });
    };
    seedDef('def-t-bound', '有绑手', 'd4-t-bound', preset.id, 'preset-model');
    seedDef('def-t-unbound', '无绑手', 'd4-t-unbound', null, 'legacy-model');
    const archive = await makeArchive(baseManifest({
      workspaceName: 'prod-d4t',
      config: {
        agentMembers: [
          { name: '有绑手', customDefinition: customYaml('有绑手', 'd4-t-bound') },
          { name: '无绑手', customDefinition: customYaml('无绑手', 'd4-t-unbound') },
        ],
      },
    }));
    const first = await applyMirrorSnapshot(applyPayload({ workspaceName: 'prod-d4t' }), makeDeps(archive));
    expect(first.ok).toBe(true);

    // 首镜之后 worker 在定义上手设思维配置。内嵌 YAML 不携思维配置——重镜像复用定义时
    // 若不保留，upsert 会把它清成 NULL（静默丢用户配置）
    updateAgentDefinition({ id: 'def-t-bound', thinkingJson: { mode: 'on', effort: 'high' } });
    updateAgentDefinition({ id: 'def-t-unbound', thinkingJson: { mode: 'off', effort: null } });

    const second = await applyMirrorSnapshot(applyPayload({ workspaceName: 'prod-d4t', confirm: true }), makeDeps(archive));
    expect(second.ok).toBe(true);

    const bound = listAgentDefinitions().find((d) => d.slug === 'd4-t-bound');
    expect(bound?.thinkingJson).toEqual({ mode: 'on', effort: 'high' });
    expect(bound?.modelProviderId).toBe(preset.id); // 绑定照旧保留
    const unbound = listAgentDefinitions().find((d) => d.slug === 'd4-t-unbound');
    // 没有绑定也保留：思维配置是独立的用户配置，不挂在「有没有绑定」上
    expect(unbound?.thinkingJson).toEqual({ mode: 'off', effort: null });
    expect(unbound?.modelProviderId).toBeNull();
  });

  it('成员级 · 镜像自愈②写成员覆盖：定义的绑定指向已删 provider（ghost）→ 成员覆盖修到 modelBinding 的本机 provider，定义不被改写', async () => {
    const survivor = await createProvider({
      name: '存活供', baseUrl: 'https://api.b.example/v1',
      apiKey: 'sk-d4-key-000004', platform: 'anthropic',
    });
    const first = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'prod-d4c' }),
      makeDeps(await buildMbArchive('prod-d4c', 'd4-c')),
    );
    expect(first.ok).toBe(true);
    // ghost 态直造（绕过 deleteProvider 引用守卫——备份恢复/异常态等真实可达）：
    // def.model_provider_id 指向已不存在的行（getProvider 判 null → spawn 链同败）
    const defId = listAgentDefinitions().find((d) => d.slug === 'd4-c')!.id;
    getDb()
      .prepare('UPDATE agent_definitions SET model_provider_id = ? WHERE id = ?')
      .run('ghost-provider-id', defId);

    const second = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'prod-d4c', confirm: true }),
      makeDeps(await buildMbArchive('prod-d4c', 'd4-c')),
    );
    expect(second.ok).toBe(true);
    // 定义保持原样（ghost 绑定原样留着）——任何镜像路径都不写定义；能跑的是成员覆盖
    const def = listAgentDefinitions().find((d) => d.slug === 'd4-c');
    expect(def?.modelProviderId).toBe('ghost-provider-id');
    expect(def?.modelName).toBe('glm-5.3');
    expect(memberModelOf('甲', 'prod-d4c')).toEqual({ source: 'member', providerId: survivor.id, modelName: 'glm-5.3', thinkingJson: null });
  });

  it('成员级 · 重镜像前成员覆盖指向的供应商已删（ghost）→ 整体置换后不残留：新成员拿到 modelBinding 的本机 provider，定义不被写', async () => {
    const survivor = await createProvider({
      name: '存活供', baseUrl: 'https://api.b.example/v1',
      apiKey: 'sk-d4-key-000005', platform: 'anthropic',
    });
    const first = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'prod-d4d' }),
      makeDeps(await buildMbArchive('prod-d4d', 'd4-d')),
    );
    expect(first.ok).toBe(true);
    // 首镜后 worker 在成员上手设过模型，之后那个供应商被删——成员覆盖成了 ghost（备份恢复 /
    // 异常态等真实可达），经真实写入函数落
    const wsId = listWorkspaces().find((w) => w.name === 'prod-d4d')!.id;
    const inst = listMembers(wsId).find((m) => m.agentName === '甲')!.instanceId;
    writeMemberModelOverride(inst, { providerId: 'ghost-provider-id', modelName: 'manual-x', thinkingJson: null });
    // 夹具自检：重镜像之前确实是成员级 ghost
    expect(resolveMemberModel(inst)).toMatchObject({ source: 'member', providerId: 'ghost-provider-id' });

    const second = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'prod-d4d', confirm: true }),
      makeDeps(await buildMbArchive('prod-d4d', 'd4-d')),
    );
    expect(second.ok).toBe(true);
    // 镜像 = 整体置换成员：旧成员行连同它的覆盖一起消失，重镜像后的成员是**新实例**——
    // 不会把一条失效的覆盖留给它，也不会被它挡住兜底
    const rebuilt = listMembers(wsId).find((m) => m.agentName === '甲')!;
    expect(rebuilt.instanceId).not.toBe(inst);
    expect(memberModelOf('甲', 'prod-d4d')).toEqual({ source: 'member', providerId: survivor.id, modelName: 'glm-5.3', thinkingJson: null });
    expect(listAgentDefinitions().find((d) => d.slug === 'd4-d')?.modelProviderId).toBeNull();
  });

  it('自愈②「有有效绑定不动」：本次镜像已为成员落了有效的成员覆盖 → 不被 modelBinding 改写', async () => {
    // modelBinding 段的同 platform provider 在场——自愈②才会被走到
    await createProvider({
      name: '绑定供', baseUrl: 'https://api.b.example/v1',
      apiKey: 'sk-d4-key-000006', platform: 'anthropic',
    });
    const chainProvider = await createProvider({
      name: '链①供', baseUrl: 'https://chain.example/v1',
      apiKey: 'sk-d4-key-000007', platform: 'openai',
    });
    upsertProviderModel(chainProvider.id, 'claude-x');
    const archive = await makeArchive(baseManifest({
      workspaceName: 'prod-d4e',
      config: {
        agentMembers: [{
          name: '甲', customDefinition: customYaml('甲', 'd4-e'),
          modelBinding: { providerName: '链①供', platform: 'openai', modelName: 'claude-x' },
        }],
        modelBinding: { provider: 'anthropic', model: 'glm-5.3' },
      },
    }));
    const outcome = await applyMirrorSnapshot(applyPayload({ workspaceName: 'prod-d4e' }), makeDeps(archive));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // modelBinding 段解析成功——自愈②确实跑到了（否则下面的「不动」是空转）
    expect(outcome.unresolvedRefs ?? []).not.toContain('modelBinding:anthropic');
    // 成员覆盖是链①落的那个（有效），自愈②不拿 modelBinding 覆盖它
    expect(memberModelOf('甲', 'prod-d4e')).toEqual({ source: 'member', providerId: chainProvider.id, modelName: 'claude-x', thinkingJson: null });
  });
});

describe('契约：buildWorkspaceSnapshot 产出 → applyMirrorSnapshot 消费', () => {
  it('真实归档（manifest.json 在根 + custom skill 内嵌）→ 目标侧整体复刻', async () => {
    // 源工作空间：custom 成员 + hub 记账引用成员 + 团队 + custom skill + prefs
    const srcId = await mkWorkspace('契约空间');
    const customInst = await seedCustomMember(srcId, '契约甲', 'pact-a');
    const marketInst = await seedCustomMember(srcId, '契约乙', 'pact-b');
    createTeam(srcId, '契约组', '🎯', [customInst, marketInst], customInst);
    const skillDir = path.join(tmpRoot, 'skills', 'pact-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: pact-skill 名\ndescription: 契约\nversion: 0.1.0\n---\n\n正文',
    );
    fs.writeFileSync(path.join(skillDir, '.sha256'), 'deadbeef');
    updateGlobalSettings({ maxToolCalls: 77 });
    // D4 全链：源设全局默认模型 → 段入快照 → 目标侧回写（成员覆盖兜底，成员级：定义零写入）
    const srcProvider = await createProvider({
      name: '契约供', baseUrl: 'https://api.pact.example/v1',
      apiKey: 'sk-pact-key-000000', platform: 'anthropic',
    });
    updateGlobalSettings({ defaultChatModel: { providerId: srcProvider.id, modelId: 'glm-5.3' } });
    // D2 全链：源设默认会话 agent → 段入快照 → 目标默认位回写
    setDefaultAgent(srcId, customInst);

    const built = await buildWorkspaceSnapshot(srcId);
    expect(built.manifest.workspaceName).toBe('契约空间');
    expect(built.manifest.config.agentMembers).toHaveLength(2);
    expect(built.manifest.config.modelBinding).toEqual({ provider: 'anthropic', model: 'glm-5.3' });
    expect(built.manifest.config.defaultAgent).toBe('契约甲');

    // 目标 = 同库同名空间整体替换（源空间即「同名已存在」的冲突面）
    const deps: MirrorApplierDeps = {
      fetchSnapshotArchive: async () => ({
        bytes: fs.readFileSync(built.archivePath),
        checksum: built.checksum,
      }),
      installResource: async () => undefined, // 无 hub 记账 resources 位——零补装
    };
    const conflict = await applyMirrorSnapshot(applyPayload({ workspaceName: '契约空间' }), deps);
    expect(conflict.ok).toBe(false);

    const applied = await applyMirrorSnapshot(applyPayload({ workspaceName: '契约空间', confirm: true }), deps);
    expect(applied.ok).toBe(true);

    // 复刻断言：成员/团队/prefs 与源一致；custom skill 内嵌包落位
    const target = listWorkspaces().find((w) => w.name === '契约空间');
    expect(target?.id).toBe(srcId); // 整体替换在原名空间上执行
    const members = listMembers(srcId);
    expect(members.map((m) => m.agentName).sort()).toEqual(['契约乙', '契约甲']); // 默认按码位：乙<甲
    const teams = listTeams(srcId);
    expect(teams.map((t) => t.name)).toEqual(['契约组']);
    expect(getGlobalSettings().maxToolCalls).toBe(77);
    expect(listInstalled().some((s) => s.slug === 'pact-skill')).toBe(true);
    // 段经真实 tar 归档存续 → 目标侧成员覆盖回写（spawn 硬校验闭合）；定义零写入
    expect(getGlobalSettings().defaultChatModel).toEqual({ providerId: srcProvider.id, modelId: 'glm-5.3' });
    expect(getAgentDefinition('def-pact-a')?.modelProviderId).toBeNull();
    expect(memberModelOf('契约甲', '契约空间')).toEqual({ source: 'member', providerId: srcProvider.id, modelName: 'glm-5.3', thinkingJson: null });
    // D2 全链断言：默认位经真实归档回写，指向重建后的契约甲实例（resolveAgent
    // 兜底链闭合——组内调度不指派 agentSlug 的首派不再必拒）
    const targetDefault = getWorkspace(srcId)?.defaultAgentInstanceId;
    const rebuiltMember = listMembers(srcId).find((m) => m.instanceId === targetDefault);
    expect(rebuiltMember?.agentName).toBe('契约甲');
    expect(getAgentDefinition(rebuiltMember!.agentDefinitionId)?.slug).toBe('pact-a');

    fs.rmSync(built.archivePath, { force: true });
  });
});

// ── M5.3 F2：成员模型配平链（四级）——写成员覆盖、定义零写入 ─────────────────
// spec docs/specs/2026-12-15-member-session-model-override-design.md §11：
//   链①②命中写成员覆盖、不看目标定义有没有模型——唯一例外：选中的供应商与模型正是目标定义
//   已绑定的 → 不写（实施期修订 R-P13）；链③只在目标定义无模型时写成员覆盖；
//   任何一级都不写定义。断言对象因此是「该成员实际使用的模型」（resolveMemberModel），
//   定义只断言「不变」。

describe('applyMirrorSnapshot 成员模型配平（M5.3 F2 → 成员级）', () => {
  /** 带 modelBinding 的 custom 成员 manifest（新建直落路径） */
  function memberManifest(memberName: string, binding: SnapshotMemberModelBinding) {
    return baseManifest({
      config: {
        agentMembers: [
          { name: memberName, customDefinition: customYaml(memberName, 'balance-coder'), modelBinding: binding },
        ],
      },
    });
  }

  /** 直接改 provider 行 created_at（创建序排序的确定性夹具控制） */
  function backdateProvider(providerId: string, createdAt: string): void {
    getDb().prepare('UPDATE model_providers SET created_at = ? WHERE id = ?').run(createdAt, providerId);
  }

  function defOfSlug(slug: string) {
    return listAgentDefinitions().find((d) => d.slug === slug);
  }

  /** 目标节点上已有、已配模型绑定的定义（重镜像复用路径；D4 自愈① 保留它的绑定） */
  function seedConfiguredDef(name: string, slug: string, providerId: string, modelName: string): void {
    saveAgentDefinition({
      id: `def-preset-${slug}`, name, slug, version: '1.0.0',
      runtime: 'declarative', systemPrompt: `你是 ${name}`, defaultTools: [], source: 'custom',
      description: '', iconEmoji: '🤖', defaultMcps: [], defaultSkills: [],
      workspaceId: null, modelProviderId: providerId, modelName,
    });
  }

  it('成员级 · 镜像链①②写成员覆盖：链①同名 provider 命中（目标定义已有模型）→ 定义不变，成员覆盖为快照绑定', async () => {
    // 快照绑定（智谱 / glm-5.3）与目标定义已有的模型（本机已配供 / preset-model）**不同**——
    // 链①照常写覆盖；相同的情况见下面的「就是目标定义已有的」用例
    const zhipu = await createProvider({
      name: '智谱开放平台', baseUrl: 'https://open.bigmodel.cn/api/paas',
      apiKey: 'sk-f2-key-111111111', platform: 'openai',
    });
    upsertProviderModel(zhipu.id, 'glm-5.3');
    const preset = await createProvider({
      name: '本机已配供', baseUrl: 'https://preset.example/v1',
      apiKey: 'sk-f2-key-aaaaaaaaaa', platform: 'openai',
    });
    seedConfiguredDef('既配手', 'balance-coder', preset.id, 'preset-model');

    const archive = await makeArchive(memberManifest('配平手', {
      providerName: '智谱开放平台', platform: 'openai', modelName: 'glm-5.3',
    }));
    const outcome = await applyMirrorSnapshot(applyPayload({ confirm: true }), makeDeps(archive));
    expect(outcome.ok).toBe(true);

    // 定义不变：供应商与模型名都还是落位前的值（改前这里会被链①改写成智谱的绑定）
    const def = defOfSlug('balance-coder');
    expect(def?.modelProviderId).toBe(preset.id);
    expect(def?.modelName).toBe('preset-model');
    // 成员覆盖 = 快照绑定（链①命中的本机同名 provider）；思维配置 NULL = 跟随模型级（段不携思维配置）
    expect(memberModelOf('配平手')).toEqual({ source: 'member', providerId: zhipu.id, modelName: 'glm-5.3', thinkingJson: null });
  });

  it('成员级 · 镜像链①②写成员覆盖：链②同 platform 命中（同名在场但缺该模型，目标定义已有模型）→ 定义不变，成员覆盖为快照绑定', async () => {
    // 快照绑定（备用通道 / claude-x）与目标定义已有的模型（本机已配供 / preset-model）**不同**——
    // 链②照常写覆盖
    const preset = await createProvider({
      name: '本机已配供', baseUrl: 'https://preset.example/v1',
      apiKey: 'sk-f2-key-cccccccccc', platform: 'openai',
    });
    seedConfiguredDef('既配手', 'balance-coder', preset.id, 'preset-model');
    const samePlatform = await createProvider({
      name: '备用通道', baseUrl: 'https://fallback.example/v1',
      apiKey: 'sk-f2-key-777777777', platform: 'anthropic',
    });
    upsertProviderModel(samePlatform.id, 'claude-x');
    // 同名 provider 在场但缺该模型——链①不得命中，落到链②
    await createProvider({
      name: '智谱开放平台', baseUrl: 'https://zhipu.example/v1',
      apiKey: 'sk-f2-key-888888888', platform: 'anthropic',
    });

    const archive = await makeArchive(memberManifest('兜底手', {
      providerName: '智谱开放平台', platform: 'anthropic', modelName: 'claude-x',
    }));
    const outcome = await applyMirrorSnapshot(applyPayload({}), makeDeps(archive));
    expect(outcome.ok).toBe(true);

    const def = defOfSlug('balance-coder');
    expect(def?.modelProviderId).toBe(preset.id);
    expect(def?.modelName).toBe('preset-model');
    expect(memberModelOf('兜底手')).toEqual({ source: 'member', providerId: samePlatform.id, modelName: 'claude-x', thinkingJson: null });
  });

  it('成员级 · 链①命中的供应商与模型就是目标定义已有的 → 不写成员覆盖，成员跟随定义（定义的思维配置仍生效）', async () => {
    const zhipu = await createProvider({
      name: '智谱开放平台', baseUrl: 'https://same-a.example/v1',
      apiKey: 'sk-f2-key-a1a1a1a1a1', platform: 'openai',
    });
    upsertProviderModel(zhipu.id, 'glm-5.3');
    seedConfiguredDef('同模手', 'balance-coder', zhipu.id, 'glm-5.3');
    // 定义带思维配置——「仍生效」的断言才有非空值可比（否则 null === null 空转）
    updateAgentDefinition({ id: defOfSlug('balance-coder')!.id, thinkingJson: { mode: 'on', effort: 'high' } });

    const archive = await makeArchive(memberManifest('同模手', {
      providerName: '智谱开放平台', platform: 'openai', modelName: 'glm-5.3',
    }));
    const outcome = await applyMirrorSnapshot(applyPayload({}), makeDeps(archive));
    expect(outcome.ok).toBe(true);

    // 改前：链①无条件写成员覆盖（thinkingJson: null），模型没变、定义的思维配置却对这个成员静默失效
    expect(memberModelOf('同模手')).toEqual({
      source: 'definition', providerId: zhipu.id, modelName: 'glm-5.3', thinkingJson: { mode: 'on', effort: 'high' },
    });
  });

  it('成员级 · 链②命中的供应商与模型就是目标定义已有的 → 不写成员覆盖，成员跟随定义', async () => {
    const preset = await createProvider({
      name: '定义已配供', baseUrl: 'https://same-b.example/v1',
      apiKey: 'sk-f2-key-b2b2b2b2b2', platform: 'anthropic',
    });
    upsertProviderModel(preset.id, 'claude-x');
    seedConfiguredDef('同模手', 'balance-coder', preset.id, 'claude-x');
    // 同名 provider 在场但缺该模型——链①不命中，落到链②，选中的正是定义绑定的那个供应商
    await createProvider({
      name: '智谱开放平台', baseUrl: 'https://same-b-zhipu.example/v1',
      apiKey: 'sk-f2-key-b3b3b3b3b3', platform: 'anthropic',
    });

    const archive = await makeArchive(memberManifest('同模手', {
      providerName: '智谱开放平台', platform: 'anthropic', modelName: 'claude-x',
    }));
    const outcome = await applyMirrorSnapshot(applyPayload({}), makeDeps(archive));
    expect(outcome.ok).toBe(true);

    expect(memberModelOf('同模手')).toEqual({ source: 'definition', providerId: preset.id, modelName: 'claude-x', thinkingJson: null });
  });

  it('成员级 · 链①命中的供应商与目标定义相同、模型不同 → 照常写成员覆盖（「跟随定义」要同供应商**且**同模型）', async () => {
    const zhipu = await createProvider({
      name: '智谱开放平台', baseUrl: 'https://same-c.example/v1',
      apiKey: 'sk-f2-key-c4c4c4c4c4', platform: 'openai',
    });
    upsertProviderModel(zhipu.id, 'glm-5.3');
    seedConfiguredDef('异模手', 'balance-coder', zhipu.id, 'glm-4.5');

    const archive = await makeArchive(memberManifest('异模手', {
      providerName: '智谱开放平台', platform: 'openai', modelName: 'glm-5.3',
    }));
    const outcome = await applyMirrorSnapshot(applyPayload({}), makeDeps(archive));
    expect(outcome.ok).toBe(true);

    expect(memberModelOf('异模手')).toEqual({ source: 'member', providerId: zhipu.id, modelName: 'glm-5.3', thinkingJson: null });
    // 定义不变
    expect(defOfSlug('balance-coder')?.modelName).toBe('glm-4.5');
  });

  it('配平排序（经链②多候选）：isDefault 优先胜出（创建序在后也胜）', async () => {
    // schema 现实：model_providers.name UNIQUE——同名多候选不可达；排序语义经链②
    //（同 platform 多候选合法存在）锁定，pickBy 排序与链①同一段代码
    const pLater = await createProvider({
      name: '通道乙', baseUrl: 'https://later.example/v1',
      apiKey: 'sk-f2-key-222222222', platform: 'openai', isDefault: true,
    });
    const pEarlier = await createProvider({
      name: '通道甲', baseUrl: 'https://earlier.example/v1',
      apiKey: 'sk-f2-key-333333333', platform: 'openai',
    });
    upsertProviderModel(pLater.id, 'glm-5.3');
    upsertProviderModel(pEarlier.id, 'glm-5.3');
    backdateProvider(pEarlier.id, '2026-01-01T00:00:00.000Z');
    backdateProvider(pLater.id, '2026-02-01T00:00:00.000Z');

    const archive = await makeArchive(memberManifest('优先手', {
      providerName: '目标没有的名字', platform: 'openai', modelName: 'glm-5.3',
    }));
    await applyMirrorSnapshot(applyPayload({}), makeDeps(archive));
    expect(memberModelOf('优先手')).toEqual({ source: 'member', providerId: pLater.id, modelName: 'glm-5.3', thinkingJson: null });
  });

  it('配平排序（经链②多候选）：全非 default → 创建序早者胜出', async () => {
    const pEarlier = await createProvider({
      name: '无标供甲', baseUrl: 'https://e5.example/v1', apiKey: 'sk-f2-key-444444444', platform: 'openai',
    });
    const pLater = await createProvider({
      name: '无标供乙', baseUrl: 'https://l6.example/v1', apiKey: 'sk-f2-key-555555555', platform: 'openai',
    });
    upsertProviderModel(pEarlier.id, 'glm-5.3');
    upsertProviderModel(pLater.id, 'glm-5.3');
    backdateProvider(pEarlier.id, '2026-03-01T00:00:00.000Z');
    backdateProvider(pLater.id, '2026-04-01T00:00:00.000Z');

    const archive = await makeArchive(memberManifest('序胜手', {
      providerName: '目标没有的名字', platform: 'openai', modelName: 'glm-5.3',
    }));
    await applyMirrorSnapshot(applyPayload({}), makeDeps(archive));
    expect(memberModelOf('序胜手')).toEqual({ source: 'member', providerId: pEarlier.id, modelName: 'glm-5.3', thinkingJson: null });
  });

  it('成员级 · 镜像链③只在定义无模型时写：定义有模型 → 不写覆盖，成员跟随定义（目标默认不覆盖已可用的配置）', async () => {
    const dcmProvider = await createProvider({
      name: '全局默认供', baseUrl: 'https://default.example/v1',
      apiKey: 'sk-f2-key-999999999', platform: 'openai',
    });
    updateGlobalSettings({ defaultChatModel: { providerId: dcmProvider.id, modelId: 'glm-4.5' } });
    const preset = await createProvider({
      name: '定义已配供', baseUrl: 'https://preset3.example/v1',
      apiKey: 'sk-f2-key-dddddddd', platform: 'openai',
    });
    seedConfiguredDef('既配手', 'balance-coder', preset.id, 'preset-model');

    const archive = await makeArchive(memberManifest('默认手', {
      providerName: '不存在的供', platform: 'anthropic', modelName: 'claude-x', // ①②全 miss
    }));
    const outcome = await applyMirrorSnapshot(applyPayload({}), makeDeps(archive));
    expect(outcome.ok).toBe(true);

    const def = defOfSlug('balance-coder');
    expect(def?.modelProviderId).toBe(preset.id);
    expect(def?.modelName).toBe('preset-model');
    expect(memberModelOf('默认手')).toEqual({ source: 'definition', providerId: preset.id, modelName: 'preset-model', thinkingJson: null });
  });

  it('成员级 · 镜像链③只在定义无模型时写：定义无模型 → 覆盖为目标默认模型（modelName 取默认值），定义不被写', async () => {
    const dcmProvider = await createProvider({
      name: '全局默认供', baseUrl: 'https://default.example/v1',
      apiKey: 'sk-f2-key-999999999', platform: 'openai',
    });
    updateGlobalSettings({ defaultChatModel: { providerId: dcmProvider.id, modelId: 'glm-4.5' } });

    const archive = await makeArchive(memberManifest('默认手', {
      providerName: '不存在的供', platform: 'anthropic', modelName: 'claude-x',
    }));
    const outcome = await applyMirrorSnapshot(applyPayload({}), makeDeps(archive));
    expect(outcome.ok).toBe(true);
    // 链③绑 defaultChatModel 的 modelId（非段内名）；写在成员覆盖上，定义保持未配置
    const def = defOfSlug('balance-coder');
    expect(def?.modelProviderId).toBeNull();
    expect(memberModelOf('默认手')).toEqual({ source: 'member', providerId: dcmProvider.id, modelName: 'glm-4.5', thinkingJson: null });
  });

  it('链④全 miss：无匹配 provider 且无 defaultChatModel → 保持未配置（定义与成员都不写，spawn 人话报错兜底）', async () => {
    const archive = await makeArchive(memberManifest('空手', {
      providerName: '不存在的供', platform: 'anthropic', modelName: 'claude-x',
    }));
    const outcome = await applyMirrorSnapshot(applyPayload({}), makeDeps(archive));
    expect(outcome.ok).toBe(true);
    const def = defOfSlug('balance-coder');
    expect(def?.modelProviderId).toBeNull();
    expect(def?.modelName).toBe('glm-5.3'); // YAML 原值不动
    expect(memberModelOf('空手')).toBeNull();
  });

  it('链③不命中：defaultChatModel 指向已删 provider（ghost 默认）→ 保持未配置，不把失效的默认模型写到成员上', async () => {
    // ghost 默认态直造（设置域的 defaultChatModel 引用已不存在的 provider 行）
    updateGlobalSettings({ defaultChatModel: { providerId: 'ghost-provider-id', modelId: 'ghost-model' } });

    const archive = await makeArchive(memberManifest('坏默认手', {
      providerName: '不存在的供', platform: 'anthropic', modelName: 'claude-x',
    }));
    const outcome = await applyMirrorSnapshot(applyPayload({}), makeDeps(archive));
    expect(outcome.ok).toBe(true);
    expect(defOfSlug('balance-coder')?.modelProviderId).toBeNull();
    expect(memberModelOf('坏默认手')).toBeNull();
  });

  it('成员无段（旧快照）→ 零触碰：定义保持未配置、成员无覆盖（既有行为回归锁）', async () => {
    const archive = await makeArchive(baseManifest({
      config: { agentMembers: [{ name: '裸手', customDefinition: customYaml('裸手', 'balance-coder') }] },
    }));
    const outcome = await applyMirrorSnapshot(applyPayload({}), makeDeps(archive));
    expect(outcome.ok).toBe(true);
    expect(defOfSlug('balance-coder')?.modelProviderId).toBeNull();
    expect(memberModelOf('裸手')).toBeNull();
  });

  it('成员级 · 镜像后定义零写入：整个 apply 过程 updateAgentDefinition 零调用，saveAgentDefinition 不改既有定义的模型配置（供应商 / 模型名 / 思维配置）', async () => {
    // 目标态：复用路径的既有定义（已配绑定 + 思维配置）+ 链①的同名 provider + 链③的全局默认模型
    const preset = await createProvider({
      name: '本机已配供', baseUrl: 'https://preset.example/v1',
      apiKey: 'sk-zero-key-0000001', platform: 'openai',
    });
    seedConfiguredDef('既有手', 'zero-reused', preset.id, 'preset-model');
    // 既有定义带思维配置——下面「思维配置不被改写」的对账才有非空值可比（否则 null === null 空转）
    updateAgentDefinition({ id: defOfSlug('zero-reused')!.id, thinkingJson: { mode: 'on', effort: 'high' } });
    const zhipu = await createProvider({
      name: '智谱开放平台', baseUrl: 'https://zero-zhipu.example/v1',
      apiKey: 'sk-zero-key-0000002', platform: 'openai',
    });
    upsertProviderModel(zhipu.id, 'glm-5.3');
    const dcm = await createProvider({
      name: '全局默认供', baseUrl: 'https://zero-default.example/v1',
      apiKey: 'sk-zero-key-0000003', platform: 'openai',
    });
    updateGlobalSettings({ defaultChatModel: { providerId: dcm.id, modelId: 'glm-4.5' } });
    const before = defModelBindings();

    // 一次 apply 走全四条写路径：复用既有定义（D4 自愈①）+ 链①、新定义 + 链③、无段成员（自愈②兜底）
    const manifest = baseManifest({
      config: {
        agentMembers: [
          { name: '既有手', customDefinition: customYaml('既有手', 'zero-reused'), modelBinding: { providerName: '智谱开放平台', platform: 'openai', modelName: 'glm-5.3' } },
          { name: '默认手', customDefinition: customYaml('默认手', 'zero-dcm'), modelBinding: { providerName: '不存在的供', platform: 'anthropic', modelName: 'claude-x' } },
          { name: '裸手', customDefinition: customYaml('裸手', 'zero-bare') },
        ],
        modelBinding: { provider: 'openai', model: 'glm-5.3' },
      },
    });
    // 两个 spy 都是透传的（真实写入照常发生），只记录调用；读数要在还原之前取——
    // mockRestore 会连同调用记录一起清掉
    const updateSpy = vi.spyOn(agentCrud, 'updateAgentDefinition');
    const saveSpy = vi.spyOn(agentCrud, 'saveAgentDefinition');
    let outcome: Awaited<ReturnType<typeof applyMirrorSnapshot>> | undefined;
    let updateCalls = -1;
    let savedDefs: AgentDefinition[] = [];
    try {
      outcome = await applyMirrorSnapshot(applyPayload({}), makeDeps(await makeArchive(manifest)));
      updateCalls = updateSpy.mock.calls.length;
      savedDefs = saveSpy.mock.calls.map(([def]) => def);
    } finally {
      updateSpy.mockRestore();
      saveSpy.mockRestore();
    }
    expect(outcome?.ok).toBe(true);
    if (!outcome?.ok) return;

    // 三条写路径都确实落到了成员上（否则下面的「零写入」是空转）
    expect(memberModelOf('既有手')).toEqual({ source: 'member', providerId: zhipu.id, modelName: 'glm-5.3', thinkingJson: null });
    expect(memberModelOf('默认手')).toEqual({ source: 'member', providerId: dcm.id, modelName: 'glm-4.5', thinkingJson: null });
    expect(memberModelOf('裸手')).toMatchObject({ source: 'member', modelName: 'glm-5.3' });

    // ① updateAgentDefinition：整个 apply 零调用
    expect(updateCalls).toBe(0);
    // ② saveAgentDefinition：既有定义传进去的供应商 / 模型名 / 思维配置 = 落位前库里的值；新建定义的供应商为空
    expect(savedDefs.length).toBeGreaterThan(0);
    for (const def of savedDefs) {
      const prior = before[def.id];
      if (prior) {
        expect(def.modelProviderId, `saveAgentDefinition(${def.id}) 传入的供应商`).toBe(prior.modelProviderId);
        expect(def.modelName, `saveAgentDefinition(${def.id}) 传入的模型名`).toBe(prior.modelName);
        expect(def.thinkingJson ?? null, `saveAgentDefinition(${def.id}) 传入的思维配置`).toEqual(prior.thinkingJson);
      } else {
        expect(def.modelProviderId, `新建定义 ${def.id} 的供应商`).toBeNull();
      }
    }
    // ③ 库里逐条对账：既有定义的模型配置原样；apply 新建的定义没有供应商绑定
    const after = defModelBindings();
    for (const [id, config] of Object.entries(before)) {
      expect(after[id], `定义 ${id} 的模型配置`).toEqual(config);
    }
    for (const [id, config] of Object.entries(after)) {
      if (before[id]) continue;
      expect(config.modelProviderId, `apply 新建的定义 ${id}`).toBeNull();
    }
  });

  it('回路契约（成员级）：builder 按成员配置导出段 → applier 链①写成员覆盖（源成员配置跨节点可跑，定义零写入）', async () => {
    // 源：模型配在成员上（定义本身没有模型）→ 真实 buildWorkspaceSnapshot 归档
    const srcId = await mkWorkspace('配平契约空间');
    const srcProvider = await createProvider({
      name: '契约智谱', baseUrl: 'https://pact-zhipu.example/v1',
      apiKey: 'sk-f2-key-contract1', platform: 'openai',
    });
    const inst = await seedCustomMember(srcId, '配平甲', 'pact-balance');
    writeMemberModelOverride(inst, { providerId: srcProvider.id, modelName: 'glm-5.3', thinkingJson: null });
    await seedCustomMember(srcId, '配平乙', 'pact-balance-b'); // 对照：源成员没有模型 → 不带段
    const built = await buildWorkspaceSnapshot(srcId);
    const members = built.manifest.config.agentMembers;
    expect(members.find((m) => m.name === '配平甲')?.modelBinding).toEqual({ providerName: '契约智谱', platform: 'openai', modelName: 'glm-5.3' });
    expect('modelBinding' in members.find((m) => m.name === '配平乙')!).toBe(false);

    // 目标：同库换名空间（新落）+ 同名 provider（不同 id）含该模型 → 链①闭合。
    // schema：model_providers.name UNIQUE——真实跨节点是两个库，此处删源行再建同名行
    // 模拟「目标节点自己的同名 provider」
    getDb().prepare('DELETE FROM model_providers WHERE id = ?').run(srcProvider.id);
    const targetProvider = await createProvider({
      name: '契约智谱', baseUrl: 'https://target-zhipu.example/v1',
      apiKey: 'sk-f2-key-contract2', platform: 'openai',
    });
    upsertProviderModel(targetProvider.id, 'glm-5.3');
    const deps: MirrorApplierDeps = {
      fetchSnapshotArchive: async () => ({ bytes: fs.readFileSync(built.archivePath), checksum: built.checksum }),
      installResource: async () => undefined,
    };
    const outcome = await applyMirrorSnapshot(applyPayload({ workspaceName: '配平契约空间-目标' }), deps);
    expect(outcome.ok).toBe(true);

    expect(memberModelOf('配平甲', '配平契约空间-目标')).toEqual({ source: 'member', providerId: targetProvider.id, modelName: 'glm-5.3', thinkingJson: null });
    expect(memberModelOf('配平乙', '配平契约空间-目标')).toBeNull();
    // 定义零写入：源上模型就没配到定义，目标落位后定义仍然没有模型
    expect(defOfSlug('pact-balance')?.modelProviderId).toBeNull();
    expect(defOfSlug('pact-balance-b')?.modelProviderId).toBeNull();
    fs.rmSync(built.archivePath, { force: true });
  });
});

// ── 11. 工作目录（workspaceRootDir，2026-10-27）────────────────────────────
// 消费面矩阵 .omo/feature-matrices/2026-10-27-hub-workspace-root-dir.md 行 1/5

describe('applyMirrorSnapshot 工作目录', () => {
  const noResDeps = (archive: ArchiveFixture): MirrorApplierDeps => ({
    fetchSnapshotArchive: async () => ({ bytes: archive.bytes, checksum: archive.checksum }),
    installResource: async () => undefined,
  });

  it('默认落位回归锁：无配置 → <userData>/workspaces/<清洗名>', async () => {
    const archive = await makeArchive(baseManifest({ workspaceName: '默认根空间' }));
    const outcome = await applyMirrorSnapshot(
      applyPayload({ workspaceName: '默认根空间' }),
      noResDeps(archive),
    );
    expect(outcome.ok).toBe(true);
    const ws = listWorkspaces().find((w) => w.name === '默认根空间');
    expect(ws?.directoryPath).toBe(path.join(tmpRoot, 'workspaces', '默认根空间'));
  });

  it('自定义根落位：配置后 → 自定义根/<清洗名>（-2 唯一化语义保留）', async () => {
    const customRoot = path.join(tmpRoot, 'custom-root');
    fs.mkdirSync(path.join(customRoot, '已占空间'), { recursive: true }); // 占位同名目录 → 触发 -2
    const { createHubWorkspaceDirStore } = await import('../../src/main/hub/workspace-dir-settings');
    createHubWorkspaceDirStore().write({ rootDir: customRoot });

    const archive = await makeArchive(baseManifest({ workspaceName: '已占空间' }));
    const outcome = await applyMirrorSnapshot(
      applyPayload({ workspaceName: '已占空间' }),
      noResDeps(archive),
    );
    expect(outcome.ok).toBe(true);
    const ws = listWorkspaces().find((w) => w.name === '已占空间');
    expect(ws?.directoryPath).toBe(path.join(customRoot, '已占空间-2'));
  });

  it('自定义根不可写 → 整体拒绝 + 人话错误，库内无该空间（不静默回退默认）', async () => {
    const roRoot = path.join(tmpRoot, 'ro-root');
    fs.mkdirSync(roRoot, { recursive: true });
    fs.chmodSync(roRoot, 0o555);
    const { createHubWorkspaceDirStore } = await import('../../src/main/hub/workspace-dir-settings');
    createHubWorkspaceDirStore().write({ rootDir: roRoot });
    try {
      const archive = await makeArchive(baseManifest({ workspaceName: '只读根空间' }));
      const outcome = await applyMirrorSnapshot(
        applyPayload({ workspaceName: '只读根空间' }),
        noResDeps(archive),
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.code).toBe('internal');
        expect(outcome.message).toMatch(/工作目录不可写/);
      }
      expect(listWorkspaces().some((w) => w.name === '只读根空间')).toBe(false);
    } finally {
      fs.chmodSync(roRoot, 0o755);
    }
  });

  // ── P2-11 错误精准化：仅 fs 权限三码（EACCES/EPERM/EROFS）标「工作目录不可写」，
  // 其余失败原样透传（改写会掩盖真实病因——DB 故障被报成目录不可写）──

  it('P2-11：DB 类失败（workspace_members 表损坏）→ 透传原文，不改写为「工作目录不可写」', async () => {
    // 真实 DB 故障注入：listWorkspaces 只读 workspaces 表不受影响，createWorkspace
    // 的第二条 INSERT（workspace_members）撞缺失表 → SqliteError 原文透传
    getDb().exec('DROP TABLE workspace_members');
    const archive = await makeArchive(baseManifest({ workspaceName: 'DB 故障空间' }));
    const outcome = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'DB 故障空间' }),
      noResDeps(archive),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('internal');
      expect(outcome.message).toMatch(/no such table: workspace_members/);
      expect(outcome.message).not.toMatch(/工作目录不可写/);
    }
  });

  it('P2-11：非权限类 fs 失败（根为普通文件 → mkdir ENOTDIR）→ 透传原文，不改写', async () => {
    // 根配置指向普通文件：path.join 后 mkdir 撞 ENOTDIR——非权限三码，须原样透传
    const fileRoot = path.join(tmpRoot, 'blocker-file');
    fs.writeFileSync(fileRoot, 'not a directory');
    const { createHubWorkspaceDirStore } = await import('../../src/main/hub/workspace-dir-settings');
    createHubWorkspaceDirStore().write({ rootDir: fileRoot });

    const archive = await makeArchive(baseManifest({ workspaceName: '根是文件空间' }));
    const outcome = await applyMirrorSnapshot(
      applyPayload({ workspaceName: '根是文件空间' }),
      noResDeps(archive),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('internal');
      expect(outcome.message).toMatch(/ENOTDIR/);
      expect(outcome.message).not.toMatch(/工作目录不可写/);
    }
  });

  it('既有空间零迁移：换根后重镜像（confirm）→ directory_path 不动', async () => {
    // 首次：默认根落位
    const archive = await makeArchive(baseManifest({ workspaceName: '存量空间' }));
    await applyMirrorSnapshot(applyPayload({ workspaceName: '存量空间' }), noResDeps(archive));
    const before = listWorkspaces().find((w) => w.name === '存量空间')?.directoryPath;
    expect(before).toBe(path.join(tmpRoot, 'workspaces', '存量空间'));

    // 换根 → 同名重镜像（confirm=true 整体替换）
    const { createHubWorkspaceDirStore } = await import('../../src/main/hub/workspace-dir-settings');
    createHubWorkspaceDirStore().write({ rootDir: path.join(tmpRoot, 'new-root') });
    const redo = await applyMirrorSnapshot(
      applyPayload({ workspaceName: '存量空间', confirm: true }),
      noResDeps(archive),
    );
    expect(redo.ok).toBe(true);
    expect(listWorkspaces().find((w) => w.name === '存量空间')?.directoryPath).toBe(before);
  });
});

// ── 12. catalog 自愈（2026-10-27：builtin catalog-install 类引用的按需落装）──
// 背景：builtin agent/skill 自 v1.1 走 marketplace 按需安装——「目标同有」假设
// 对 catalog-install 类不成立（双端同 catalog 但装态独立）。修复：目标未装且
// 本地内置 catalog 有该 slug → 按需落装（零网络，inline 包）→ 解析命中；
// catalog 也没有的仍软失败（superpowers 类私有 skill）。
// 2026-11-02 内置资源极简化：catalog 仅剩 general-assistant（Momo）一个 agent
// 条目；内置 skill 条目整批下架——skill 补装正例不复存在，已删 skill slug
// 的补装语义随之收敛为软失败（下下方极简化回归锁）。

describe('applyMirrorSnapshot catalog 自愈', () => {
  const noResDeps2 = (archive: ArchiveFixture): MirrorApplierDeps => ({
    fetchSnapshotArchive: async () => ({ bytes: archive.bytes, checksum: archive.checksum }),
    installResource: async () => undefined,
  });

  it('agent slug 引用目标未装、本地 catalog 有 → 自动落装并解析（无 agent unresolved）', async () => {
    const archive = await makeArchive(baseManifest({
      workspaceName: 'cat-agent',
      config: {
        agentMembers: [{ name: 'Momo', slug: 'general-assistant' }],
        teams: [], mcpEnabled: [], skills: [], pluginsEnabled: [], providerRefs: [], prefs: {},
      },
    }));
    const outcome = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'cat-agent' }),
      noResDeps2(archive),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.unresolvedRefs ?? []).toEqual([]); // catalog 补装生效——不再 agent:general-assistant
    const members = listMembers(listWorkspaces().find((w) => w.name === 'cat-agent')!.id);
    // 身份契约=slug（成员显示名随目标侧定义——catalog 项名与源端可不同）
    expect(members).toHaveLength(1);
    expect(getAgentDefinition(members[0]!.agentDefinitionId)?.slug).toBe('general-assistant');
  });

  it('已下架的内置 skill：catalog 无条目 → 软失败入 unresolved（2026-11-02 极简化回归锁）', async () => {
    const archive = await makeArchive(baseManifest({
      workspaceName: 'cat-skill',
      config: {
        agentMembers: [], teams: [], mcpEnabled: [],
        skills: ['code-review'], pluginsEnabled: [], providerRefs: [], prefs: {},
      },
    }));
    const outcome = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'cat-skill' }),
      noResDeps2(archive),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // 若未来按用户反馈恢复内置 skill 条目，本用例转红——届时应恢复「catalog 补装正例」用例
    expect(outcome.unresolvedRefs).toEqual(['skill:code-review']);
  });

  it('catalog 没有的 slug（私有 skill）→ 仍软失败入 unresolved（语义不变）', async () => {
    const archive = await makeArchive(baseManifest({
      workspaceName: 'cat-ghost',
      config: {
        agentMembers: [], teams: [], mcpEnabled: [],
        skills: ['brainstorming'], pluginsEnabled: [], providerRefs: [], prefs: {},
      },
    }));
    const outcome = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'cat-ghost' }),
      noResDeps2(archive),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.unresolvedRefs).toEqual(['skill:brainstorming']);
  });

  it('补装幂等：confirm 重放不重复装包不炸（.installed 跳过路径）', async () => {
    const manifest = baseManifest({
      workspaceName: 'cat-idem',
      config: {
        agentMembers: [{ name: 'Momo', slug: 'general-assistant' }], teams: [],
        mcpEnabled: [], skills: ['brainstorming'], pluginsEnabled: [], providerRefs: [], prefs: {},
      },
    });
    const archive = await makeArchive(manifest);
    const first = await applyMirrorSnapshot(applyPayload({ workspaceName: 'cat-idem' }), noResDeps2(archive));
    expect(first.ok).toBe(true);
    const second = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'cat-idem', confirm: true }),
      noResDeps2(archive),
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    // ghost skill 两轮稳定软失败；catalog agent 两轮幂等补装
    expect(second.unresolvedRefs ?? []).toEqual(['skill:brainstorming']);
  });
});

// ── builtin 预设自愈（2026-11-08：主从同步 unresolvedRefs 11 条修复回归锁）──
// 病灶：源侧 source='builtin' 的预设 agent（resources/agents/*.yaml）随快照按
// slug 引用携带；目标重建链此前只有「本地已装 → catalog 自愈」两腿，而内置
// catalog 仅 general-assistant——builtin YAML 预设（coder/pm-agent/…）在目标
// 全灭 → agent+team 连锁软失败（实测 ws2 → yyyy-1 十一条）。
describe('applyMirrorSnapshot builtin 预设自愈', () => {
  const builtinDir = path.join(tmpRoot, 'builtin-agents-fixture');

  beforeEach(() => {
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.writeFileSync(
      path.join(builtinDir, 'coder.yaml'),
      customYaml('编程助手', 'coder'),
    );
    setBuiltinAgentsDir(builtinDir);
  });
  afterEach(() => {
    setBuiltinAgentsDir(null);
  });

  it('builtin slug 引用目标未装、catalog 亦无 → YAML 逐字重建（source=builtin / 确定性 id / 模型留空）+ 成员落地', async () => {
    const archive = await makeArchive(baseManifest({
      workspaceName: 'builtin-heal',
      config: {
        agentMembers: [
          { name: 'coder', slug: 'coder' },
          { name: '幽灵', slug: 'ghost-agent' }, // YAML 也没有 → 维持软失败
        ],
        teams: [], mcpEnabled: [], skills: [], pluginsEnabled: [], providerRefs: [], prefs: {},
      },
    }));
    const outcome = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'builtin-heal' }),
      { fetchSnapshotArchive: async () => ({ bytes: archive.bytes, checksum: archive.checksum }), installResource: async () => undefined },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // 幽灵维持软失败；coder 不再入列（修复前为 ['agent:coder', 'agent:ghost-agent']）
    expect(outcome.unresolvedRefs).toEqual(['agent:ghost-agent']);

    // 定义形态契约：确定性 id + source=builtin + 模型字段留空（绑定交四级配平链）
    const def = listAgentDefinitions().find((d) => d.slug === 'coder');
    expect(def).toBeDefined();
    expect(def!.id).toBe('builtin-coder');
    expect(def!.source).toBe('builtin');
    expect(def!.modelProviderId).toBeNull();

    // 成员落地（身份契约=slug——显示名随目标侧定义，catalog 自愈用例同款）
    const members = listMembers(listWorkspaces().find((w) => w.name === 'builtin-heal')!.id);
    expect(members).toHaveLength(1);
    expect(getAgentDefinition(members[0]!.agentDefinitionId)?.slug).toBe('coder');
    expect(members[0]!.agentName).toBe('编程助手');
  });

  it('自愈的 builtin 成员可进团队：连锁 team unresolved 一并消除', async () => {
    const archive = await makeArchive(baseManifest({
      workspaceName: 'builtin-team',
      config: {
        agentMembers: [
          { name: 'coder', slug: 'coder' },
          { name: 'Momo', slug: 'general-assistant' }, // catalog 腿（真实内置目录）
        ],
        teams: [{ name: '研发组', leader: 'coder', members: ['coder', 'Momo'] }],
        mcpEnabled: [], skills: [], pluginsEnabled: [], providerRefs: [], prefs: {},
      },
    }));
    const outcome = await applyMirrorSnapshot(
      applyPayload({ workspaceName: 'builtin-team' }),
      { fetchSnapshotArchive: async () => ({ bytes: archive.bytes, checksum: archive.checksum }), installResource: async () => undefined },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // 修复前：agent:coder + team:研发组:coder + team:研发组 三连软失败
    expect(outcome.unresolvedRefs ?? []).toEqual([]);
    const teams = listTeams(listWorkspaces().find((w) => w.name === 'builtin-team')!.id);
    expect(teams).toHaveLength(1);
    // 成员名随目标侧定义名（编程助手=coder YAML 名）；团队按 manifest 名对齐成功
    expect(teams[0]!.members.map((m) => m.agentName).sort()).toEqual(['Momo', '编程助手']);
  });
});

// ── 5. 1.10.0 平行模式 applyTo:'binding'（spec 2026-11-05 §5.3）────────────

describe('applyMirrorSnapshot applyTo:binding', () => {
  it('applyTo 缺省按名（lf 组现状回归——绑定存在也不改落点）', async () => {
    const boundWs = await mkWorkspace('研发空间');
    createGroupBindingStore(getDb()).upsert('g-peer', boundWs);

    const manifest = baseManifest({
      config: {
        agentMembers: [{ name: '镜像成员', customDefinition: customYaml('镜像成员', 'mirror-member') }],
        mcpEnabled: [],
        prefs: { maxToolCalls: 21 },
      },
    });
    // 载荷 workspaceName=按名目标（不带 applyTo 键——旧 wire 形状）
    const outcome = await applyMirrorSnapshot(
      applyPayload({ workspaceName: '按名目标', confirm: true }),
      makeDeps(await makeArchive(manifest)),
    );
    expect(outcome.ok).toBe(true);
    // 落点是同名新空间「按名目标」，不是绑定空间
    expect(listWorkspaces().find((w) => w.name === '按名目标')).toBeDefined();
    expect(listMembers(boundWs)).toHaveLength(0);
  });

  it('applyTo=binding + groupId：解析绑定空间 replace；载荷 workspaceName（源名）不用于解析', async () => {
    const wsId = await mkWorkspace('研发空间');
    createGroupBindingStore(getDb()).upsert('g-peer', wsId);

    const manifest = baseManifest({
      config: {
        agentMembers: [{ name: '平行成员', customDefinition: customYaml('平行成员', 'peer-member') }],
        mcpEnabled: [],
        prefs: { maxToolCalls: 33 },
      },
    });
    const archive = await makeArchive(manifest);
    const deps = makeDeps(archive);
    const payload = {
      ...applyPayload({ workspaceName: '需求空间（源）' }),
      applyTo: 'binding' as const,
      groupId: 'g-peer',
    };
    const outcome = await applyMirrorSnapshot(payload, deps);
    expect(outcome.ok).toBe(true);
    // 落点是绑定空间（研发空间），且未创建同名「需求空间（源）」
    expect(listMembers(wsId).map((m) => m.agentName)).toEqual(['平行成员']);
    expect(listWorkspaces().find((w) => w.name === '需求空间（源）')).toBeUndefined();
  });

  it('applyTo=binding 但未绑定 → bad_request 人话（深度防御——hub 已闸）', async () => {
    const manifest = baseManifest({
      config: { agentMembers: [], mcpEnabled: [], prefs: {} },
    });
    const outcome = await applyMirrorSnapshot(
      {
        ...applyPayload({ workspaceName: 'x' }),
        applyTo: 'binding' as const,
        groupId: 'g-missing',
      },
      makeDeps(await makeArchive(manifest)),
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('bad_request');
    expect(outcome.message).toContain('未绑定');
  });
});
