// electron/tests/agent/resource-ops.test.ts
//
// resource-ops 服务层单测（spec 2026-11-09-resource-creation-skills §5/§6）。
// DB 初始化沿用仓库既定模式（参考 crud-custom-def.test.ts / team-crud.test.ts）：
// AP_USER_DATA_DIR 指向临时目录 + runMigrations 全量迁移；成员夹具用真实 addMember
// 造（momo-test-rules：业务逻辑用真实实现，不 mock DB）。
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import AdmZip from 'adm-zip';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { logger } from '../../src/main/logger';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { addMember } from '../../src/main/agent/crud';
import {
  createProvider,
  setDefaultProvider,
  markProviderVerified,
  upsertProviderModel,
  setProviderModelEnabled,
  setProviderModelWindow,
} from '../../src/main/agent/provider-crud';
import { updateGlobalSettings } from '../../src/main/settings/crud';
import { getSkillsDir, listInstalled, uploadSkillZip } from '../../src/main/skill/zip-uploader';
import { createSkillFromForm } from '../../src/main/skill/form-create';
import { scanGitRepoSkills, importGitRepoSkills } from '../../src/main/skill/git-import';
import { setSkillCategory } from '../../src/main/skill/category';
import type { McpToolInfo } from '../../src/main/mcp/types';
import { McpHttpError } from '../../src/main/mcp/http-client';
import {
  executeResourceOp,
  buildConfirmPayload,
  INSTALL_NEXT_STEP,
  dropInstallPrep,
  installPrepCountForTest,
  prepareInstallSkill,
  stashInstallPrep,
} from '../../src/main/agent/resource-ops';
import type { AgentOpConfirmPayload } from '../../src/main/agent/agent-op-confirm';
import type { InstallPrep, InstallSkillResult, ListModelsResult, DescribeAgentResult, UpdateCapabilitiesResult, UpdateProfileResult, ResourceOpDeps, ResourceListResult } from '../../src/main/agent/resource-ops';
import { MAX_SKILL_ARCHIVE_BYTES } from '../../src/main/skill/skill-archive-base';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { __resolveForTest, resolvePendingByChildExit } from '../../src/main/agent/agent-op-confirm';
import { seedPluginSkill } from '../skill/plugin-skill-fixture';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { upsertSkillCategory } from '../../src/main/storage/skill-categories/repo';
import { listResources } from '../../src/main/resource/library';
import { parseResourceId } from '../../src/main/resource/types';
import { setPluginEnabled } from '../../src/main/plugin/registry';
import { AV, disablePluginIn, seedPluginAgentDef, seedMember } from './availability-fixture';

// 与 crud-custom-def.test.ts 同款 mock：crud.ts 引入的 runtime 依赖在测试环境不可用。
// updateCapabilities 的 restart 接线（2026-12-02 池内换芯设计 §3.3）也经这两个边界
// ——mock 面随配置变更改接扩：runtime-registry 加 reconfigureMemberRuntime（池内
// 重配置入口）；start-chain（拉起通道）整体 mock。
vi.mock('../../src/main/agent/runtime-status', () => ({
  isAgentRunning: vi.fn(() => false),
}));
vi.mock('../../src/main/agent/runtime-registry', () => ({
  stopAgentRuntime: vi.fn(),
  // 返回形状对齐生产（D19：失败的作用域键清单，空 = 全部成功）
  reconfigureMemberRuntime: vi.fn(async (): Promise<string[]> => []),
  // T3 触发源补全：updateSkill / updateMcp 写成功后的全局重配置边界替身
  //（本文件不测生效面，桩掉即可——写路径照常成功；op 内的调用期动态 import
  // 落到本替身上）
  reconfigureAllRunningMembers: vi.fn(async (): Promise<string[]> => []),
  // Task 8 起 resource-ops 引入 resource/mcp-config（updateMcpEntry），其模块图
  // 经 hub-install → delegation-runner 在顶层调用 broadcastWriteGrantDenied——
  // 本文件不测委派，桩掉即可
  broadcastWriteGrantDenied: vi.fn(),
}));
vi.mock('../../src/main/agent/start-chain', () => ({
  ensureMemberRuntime: vi.fn(),
}));

const tmpRoot = path.join(os.tmpdir(), `ap-resource-ops-${Date.now()}`);
const memStore = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) { memStore.set(k, v); },
  async getSecret(k) { return memStore.get(k) ?? null; },
  async deleteSecret(k) { memStore.delete(k); },
};

// 种子夹具（beforeEach 重建——每用例全新库，用例间零串扰）
let wsId = '';
let m1 = '';
let m2 = '';
let defSlug = '';
// 供应商行（defaultChatModel 兜底的前提）；defaultChatModel 本身按用例需要再设
// （definition-default-model.test.ts 同款手法：不设 = 「未配置」路径）
let provId = '';

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();

  // 外键依赖链：workspaces → agent_definitions → workspace_agent_members（team-crud 同款）
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces
       (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, '测试空间', '', '/tmp', 0, '@owner:s', '📁')`,
  ).run('ws-r');
  const seedDef = db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, system_prompt, model_name)
     VALUES (?, ?, ?, '1', 'p', 'm')`,
  );
  seedDef.run('def-a', '甲', 'agent-a');
  seedDef.run('def-b', '乙', 'agent-b');
  seedDef.run('def-c', '丙', 'agent-c');
  m1 = (await addMember('ws-r', 'def-a', 'agent-a-x')).instanceId;
  m2 = (await addMember('ws-r', 'def-b', 'agent-b-x')).instanceId;
  provId = (await createProvider({ name: 'GLM', baseUrl: 'https://example/v1', apiKey: 'k' })).id;
  wsId = 'ws-r';
  defSlug = 'agent-c';
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

describe('resource-ops 分发', () => {
  it('未知 op 拒绝', async () => {
    await expect(executeResourceOp('rm -rf', {}, wsId)).rejects.toThrow('未知 resource op');
  });

  it('op 入参携带 workspaceId 被忽略（归属只由主进程注入）', async () => {
    // 先在真 wsId 建团队：入参 forged workspaceId 不影响——结果属于注入的 wsId
    await executeResourceOp(
      'createTeam',
      { name: '真空间团队', memberInstanceIds: [m1, m2], leaderInstanceId: m1 },
      wsId,
    );
    const r = (await executeResourceOp('list', { type: 'teams', workspaceId: 'forged' }, wsId)) as {
      teams: Array<{ name: string }>;
    };
    expect(r.teams).toHaveLength(1);
    expect(r.teams[0]!.name).toBe('真空间团队');
  });
});

describe('list（resource_list 聚合）', () => {
  it('mcps 段含 transport 与启停态（spec §5.1——字段对齐 RegisteredMcp 真实形状）', async () => {
    const db = getDb();
    const seed = db.prepare(
      `INSERT INTO mcp_definitions (id, name, version, transport, command, enabled)
       VALUES (?, ?, '1.0.0', ?, 'echo', ?)`,
    );
    seed.run('mcp-on', 'stdio-server', 'stdio', 1);
    seed.run('mcp-off', 'remote-server', 'streamable_http', 0);

    const r = (await executeResourceOp('list', { type: 'mcps' }, wsId)) as {
      mcps: Array<{ name: string; transport: string; enabled: boolean }>;
    };
    const byName = new Map(r.mcps.map((m) => [m.name, m]));
    expect(byName.get('stdio-server')).toEqual({ name: 'stdio-server', transport: 'stdio', enabled: true });
    expect(byName.get('remote-server')).toEqual({ name: 'remote-server', transport: 'streamable_http', enabled: false });
  });

  it('resource_list 的 skills 条目带 category：用户值优先、来源缺省兜底', async () => {
    // 自定义技能（真实目录 + .sha256 标记）；分类行经 repo 写入（与界面写入口同表）
    const seed = (slug: string, name: string): void => {
      const dir = path.join(getSkillsDir(), slug);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: 测试\n---\n正文\n`);
      fs.writeFileSync(path.join(dir, '.sha256'), 'x');
    };
    seed('listed-skill', '用户分类技能');
    upsertSkillCategory('custom', 'listed-skill', '数据库');
    seed('plain-skill', '无分类技能');

    const r = (await executeResourceOp('list', { type: 'skills' }, wsId)) as {
      skills: Array<{ slug: string; name: string; source: string; category: string }>;
    };
    expect(r.skills.find((s) => s.slug === 'listed-skill')).toEqual({
      slug: 'listed-skill', name: '用户分类技能', source: 'custom', category: '数据库',
    });
    // 自定义源没设分类 → 「未分类」；内置源 → 「系统预置」（create-skill 随包发布）
    expect(r.skills.find((s) => s.slug === 'plain-skill')?.category).toBe('未分类');
    expect(r.skills.find((s) => s.slug === 'create-skill')?.category).toBe('系统预置');
  });
});

// 插件总闸 · 名单排除（计划 2026-12-05-plugin-master-switch-agents Task 7；设计 §3.3(c)）：resource_list 的
// agents / members 不列所属插件在本工作空间已停用的插件智能体。agents 按**本 op 的工作空间**判——定义是
// 全局的、启停按工作空间：同一个插件智能体定义，在插件启用的工作空间里照常列出。
describe('list agents / members：不可用的插件智能体不列（插件总闸）', () => {
  /** 按 type 分段取 agents 的 id 清单 */
  async function agentIds(ws: string): Promise<string[]> {
    const r = (await executeResourceOp('list', { type: 'agents' }, ws)) as Pick<ResourceListResult, 'agents'>;
    return r.agents!.map((a) => a.id);
  }

  /** 按 type 分段取 members 的 instanceId 清单 */
  async function memberIds(ws: string): Promise<string[]> {
    const r = (await executeResourceOp('list', { type: 'members' }, ws)) as Pick<ResourceListResult, 'members'>;
    return r.members!.map((m) => m.instanceId);
  }

  it('agents / members 都不列不可用的（整份清单与分段取一致）；插件启用的工作空间里同一个定义照常列出；每次现算', async () => {
    disablePluginIn(wsId);
    seedPluginAgentDef('plugin:pg:x', 'X');
    seedMember('inst-pg-x', wsId, 'plugin:pg:x');

    // 不带 type 的整份清单：既有的定义与成员都在，只有不可用的那一个不见
    const all = (await executeResourceOp('list', {}, wsId)) as Pick<ResourceListResult, 'agents' | 'members'>;
    expect(all.agents!.map((a) => a.id)).toEqual(expect.arrayContaining(['def-a', 'def-b', 'def-c']));
    expect(all.agents!.map((a) => a.id)).not.toContain('plugin:pg:x');
    expect(all.members!.map((m) => m.instanceId)).toEqual(expect.arrayContaining([m1, m2]));
    expect(all.members!.map((m) => m.instanceId)).not.toContain('inst-pg-x');

    // 按 type 分段取同样不列
    expect(await agentIds(wsId)).not.toContain('plugin:pg:x');
    expect(await memberIds(wsId)).not.toContain('inst-pg-x');

    // 定义是全局的、启停按工作空间：插件启用的工作空间里，同一个定义照常列出
    getDb()
      .prepare(
        `INSERT INTO workspaces
           (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
         VALUES (?, '启用空间', '', '/tmp', 0, '@owner:s', '📁')`,
      )
      .run('ws-r-on');
    setPluginEnabled(AV.pluginId, 'ws-r-on', true);
    expect(await agentIds('ws-r-on')).toContain('plugin:pg:x');

    // 每次现算：本空间启用后列出
    setPluginEnabled(AV.pluginId, wsId, true);
    expect(await agentIds(wsId)).toContain('plugin:pg:x');
    expect(await memberIds(wsId)).toContain('inst-pg-x');
  });
});

// ── F1 修复波：分类键与资源库同源的真实链路回归 ──────────────────────────────
// 评审 Important ②：资源库详情面板给已装技能写分类用的是资源库行 id
// （`<source>-skill-<slug>` → setSkillCategory 反解出 `${source}:${slug}`），
// 而 resource_list 曾直接拿 zip-uploader listInstalled 的来源标签查键——hub 已装
// 技能在库里的行一律标 'marketplace'，键错一格，agent 永远读到「未分类」。
// 验收标准：表单新建 / zip 导入 / Git 导入 / hub 已装四种来源的技能各一个，
// 都经界面同一条路——setSkillCategory(<资源库给这个技能的 item id>, '数据库')——
// 记上分类，然后 resource_list 必须对每一个都回「数据库」。
describe('list skills — 分类键与资源库同源（F1 修复波真实链路）', () => {
  /** zip 导入夹具：单技能包（`<slug>/SKILL.md` 两段结构） */
  function zipArchive(slug: string): Buffer {
    const zip = new AdmZip();
    zip.addFile(
      `${slug}/SKILL.md`,
      Buffer.from(`---\nname: ${slug}\ndescription: zip 导入\n---\n正文\n`),
    );
    return zip.toBuffer();
  }

  /** git 导入夹具：单技能仓库归档（fetchZip 注入，零网络） */
  function gitArchive(slug: string): Buffer {
    const zip = new AdmZip();
    zip.addFile(
      `repo-main/skills/${slug}/SKILL.md`,
      Buffer.from(`---\nname: ${slug}\ndescription: git 导入\n---\n正文\n`),
    );
    return zip.toBuffer();
  }

  /** hub 已装端态夹具：真实安装链落的三处痕迹（缓存目录 + skill_definitions + installed_packages）。
   *  hub 安装主链走网络（momo-hub 节点），单测造不出——按 installer.registerInstalledPackage
   *  与记账 upsert 的真实行形状落地安装后的端态，分类链消费的正是这些行。 */
  function seedHubInstalledSkill(slug: string): void {
    const cachePath = path.join(tmpRoot, 'hub-cache', slug, '1.0.0');
    fs.mkdirSync(cachePath, { recursive: true });
    fs.writeFileSync(
      path.join(cachePath, 'SKILL.md'),
      `---\nname: ${slug}\ndescription: hub 技能\n---\n正文\n`,
    );
    const db = getDb();
    // skill_definitions 行（registerInstalledPackage 的 INSERT OR REPLACE 同形状）
    db.prepare(
      `INSERT INTO skill_definitions (id, name, slug, version, description, allowed_tools, cache_path, tags)
       VALUES (?, ?, ?, '1.0.0', 'hub 技能', '[]', ?, '[]')`,
    ).run(`sd-${slug}`, slug, slug, cachePath);
    // installed_packages 记账行（hub 前缀 + cache_path 非空 = 真实安装，M5.2 口径）
    db.prepare(
      `INSERT INTO installed_packages (id, item_id, item_type, slug, version, cache_path, checksum)
       VALUES (?, ?, 'skill', ?, '1.0.0', ?, 'sha256:x')`,
    ).run(`ip-${slug}`, `hub:${slug}`, slug, cachePath);
  }

  it('四种来源各经 setSkillCategory(<资源库 item id>, …) 记分类后 resource_list 全部读得到', async () => {
    // 界面的唯一写入口：详情面板拿资源库行 id 走 resource:setSkillCategory——
    // handler 先按资源库 id 规则反解出 (source, slug) 再进服务函数（ipc.handlers
    // parseSkillResourceId 的同款两步；handler 本体要整套 Electron 桩，这里按同一
    // 反解函数走同一条链）。
    const setByItemId = (id: string, category: string): void => {
      const parsed = typeof id === 'string' ? parseResourceId(id) : null;
      if (parsed === null || parsed.type !== 'skill') throw new Error(`仅技能支持此操作：${id}`);
      setSkillCategory(parsed.source, parsed.slug, category);
    };

    // ① 表单新建 → custom
    createSkillFromForm({ name: 'Form Skill', description: '表单', body: '正文' });
    // ② zip 导入 → custom（uploadSkillZip 自 2026-12-22 起是异步的——必须 await，否则后面的断言靠时序通过）
    await uploadSkillZip(zipArchive('zip-skill'), 'zip-skill.zip');
    // ③ Git 导入 → custom
    const gitTmp = path.join(tmpRoot, 'git-tmp');
    fs.mkdirSync(gitTmp, { recursive: true });
    const scan = await scanGitRepoSkills('https://github.com/obra/repo', {
      fetchZip: async () => gitArchive('git-skill'),
      tmpDir: gitTmp,
    });
    const imported = await importGitRepoSkills(scan.importId, {});
    expect(imported.imported.map((s) => s.slug)).toEqual(['git-skill']);
    // ④ hub 已装（安装端态夹具，见上）
    seedHubInstalledSkill('hub-skill');

    // item id 一律取自资源库列表出口（listResources）：详情面板给的是资源库行 id，
    // 这里从同一条链取——资源库侧的 id 派生一旦漂移（来源标签 / 前缀变了），本用例
    // 立即红，锁得住 F1 的「分类键与资源库同源」
    const rows = await listResources({ type: 'skill' });
    const libraryItemId = (slug: string): string => {
      const row = rows.find((i) => i.type === 'skill' && i.slug === slug);
      if (!row) throw new Error(`资源库列表缺技能行：${slug}`);
      return row.id;
    };
    setByItemId(libraryItemId('form-skill'), '数据库');
    setByItemId(libraryItemId('zip-skill'), '数据库');
    setByItemId(libraryItemId('git-skill'), '数据库');
    setByItemId(libraryItemId('hub-skill'), '数据库');

    const r = (await executeResourceOp('list', { type: 'skills' }, wsId)) as {
      skills: Array<{ slug: string; source: string; category: string }>;
    };
    const bySlug = new Map(r.skills.map((s) => [s.slug, s]));
    expect(bySlug.get('form-skill')).toMatchObject({ source: 'custom', category: '数据库' });
    expect(bySlug.get('zip-skill')).toMatchObject({ source: 'custom', category: '数据库' });
    expect(bySlug.get('git-skill')).toMatchObject({ source: 'custom', category: '数据库' });
    // hub 行的来源与分类键都必须是资源库口径（hub），不是 listInstalled 的 marketplace 标签
    expect(bySlug.get('hub-skill')).toMatchObject({ source: 'hub', category: '数据库' });
  });
});

describe('list pluginTools（2026-11-19 插件工具清单暴露）', () => {
  /** 单文件多工具插件（db-pro 形态）：授权域/装配域共用的工具名来自 getDefs */
  function seedMultiToolPlugin(id: string): void {
    const root = path.join(tmpRoot, 'plugins', id);
    fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'tools', 'index.js'),
      `module.exports.createTools = function () {
        return {
          getDefs() {
            return [
              { name: 'query', description: '查询', inputSchema: {} },
              { name: 'write', description: '写入', inputSchema: {} },
            ];
          },
          getCatalog() { return []; },
          handles() { return true; },
          async execute() { return 'ok'; },
        };
      };`,
    );
    fs.writeFileSync(
      path.join(root, 'momo-plugin.json'),
      JSON.stringify({ id, name: `${id} 数据库工具`, version: '0.1.0', description: '', components: { tools: './tools' } }),
    );
    const db = getDb();
    db.prepare(
      `INSERT INTO plugins (id, version, manifest_json, state, source, source_path, installed_at)
       VALUES (?, '0.1.0', ?, 'active', 'dev', ?, 'x')`,
    ).run(id, fs.readFileSync(path.join(root, 'momo-plugin.json'), 'utf-8'), root);
    db.prepare(
      `INSERT INTO plugin_enablements (workspace_id, plugin_id, enabled) VALUES (?, ?, 1)`,
    ).run(wsId, id);
  }

  it('type=pluginTools → 列出全名（授权 ref 即用此形态）', async () => {
    seedMultiToolPlugin('db-x');
    const r = (await executeResourceOp('list', { type: 'pluginTools' }, wsId)) as {
      pluginTools: Array<{ pluginId: string; pluginName: string; toolName: string; fullName: string }>;
    };
    const names = r.pluginTools.map((t) => t.fullName).sort();
    expect(names).toEqual(['plugin:db-x/query', 'plugin:db-x/write']);
    expect(r.pluginTools[0]!.pluginName).toBe('db-x 数据库工具');
  });

  it('非法 pluginTool 授权报错附 pluginTools 查询指引', async () => {
    await expect(
      executeResourceOp(
        'updateCapabilities',
        { agent: m1, add: { pluginTools: ['db-x'] } },
        wsId,
      ),
    ).rejects.toThrow(/pluginTool=db-x.*type=pluginTools/s);
  });
});

describe('createTeam', () => {
  it('成员不足拒绝并透传 team.ts 事务错误', async () => {
    await expect(
      executeResourceOp('createTeam', { name: 'T', memberInstanceIds: [m1], leaderInstanceId: m1 }, wsId),
    ).rejects.toThrow('团队成员数至少 2');
  });

  it('成功返回 teamId 与成员数', async () => {
    const r = (await executeResourceOp(
      'createTeam',
      { name: '翻译组', memberInstanceIds: [m1, m2], leaderInstanceId: m1 },
      wsId,
    )) as { teamId: string; memberCount: number };
    expect(r.memberCount).toBe(2);
  });
});

describe('addMember（幂等）', () => {
  it('已加入返回既有成员不报错', async () => {
    const first = await executeResourceOp('addMember', { definitionIdOrSlug: defSlug }, wsId);
    const second = await executeResourceOp('addMember', { definitionIdOrSlug: defSlug }, wsId);
    expect((first as { instanceId: string }).instanceId).toBe(
      (second as { instanceId: string }).instanceId,
    );
  });

  it('slug 查不到报错并提示先 resource_list', async () => {
    await expect(
      executeResourceOp('addMember', { definitionIdOrSlug: 'no-such' }, wsId),
    ).rejects.toThrow('未找到 agent 定义');
  });
});

describe('createAgent', () => {
  const validYaml = `apiVersion: v1
kind: AgentDefinition
metadata:
  name: 翻译agent
  slug: translator
  version: 1.0.0
  description: 中英互译
spec:
  runtime: declarative
  declarative:
    systemPrompt: 你是翻译。
    model:
      provider: anthropic
      model: claude-sonnet-4-5
  defaultTools:
    - kind: builtin
      ref: read_file
`;
  const yamlWithOtherSlug = validYaml.replace('slug: translator', 'slug: translator-2');

  it('非法 manifest 逐字段透出 parser 错误', async () => {
    await expect(
      executeResourceOp('createAgent', { manifestYaml: 'apiVersion: v9\nkind: X' }, wsId),
    ).rejects.toThrow('manifest 校验失败');
  });

  it('slug 与既有定义冲突拒绝并带既有信息', async () => {
    // 种子：先建 slug=translator 的定义（defaultChatModel 兜底供模型绑定）
    updateGlobalSettings({ defaultChatModel: { providerId: provId, modelId: 'glm-5.3' } });
    await executeResourceOp('createAgent', { manifestYaml: validYaml }, wsId);
    await expect(
      executeResourceOp('createAgent', { manifestYaml: validYaml }, wsId),
    ).rejects.toThrow(/slug 已存在.*translator/);
  });

  it('全局无默认模型时报错指路设置', async () => {
    // 不设 defaultChatModel 且入参不带 modelProviderId → createCustomDef 兜底缺失
    await expect(
      executeResourceOp('createAgent', { manifestYaml: yamlWithOtherSlug }, wsId),
    ).rejects.toThrow('defaultChatModel');
  });

  it('addToWorkspace=true 返回成员 instanceId', async () => {
    updateGlobalSettings({ defaultChatModel: { providerId: provId, modelId: 'glm-5.3' } });
    const r = (await executeResourceOp(
      'createAgent',
      { manifestYaml: yamlWithOtherSlug, addToWorkspace: true },
      wsId,
    )) as { definitionId: string; member?: { instanceId: string } };
    expect(r.definitionId).toBeTruthy();
    expect(r.member?.instanceId).toBeTruthy();
  });
});

describe('createSkill', () => {
  // getSkillsDir() = <AP_USER_DATA_DIR>/skills = <tmpRoot>/skills（upload-zip.test.ts 同款隔离）
  const md = `---
name: 报告撰写
description: 写结构化报告时使用
---
## 工作流
1. 先列大纲
`;

  it('frontmatter 缺 name 拒绝', async () => {
    await expect(
      executeResourceOp('createSkill', { slug: 'report-writer', skillMd: '---\ndescription: x\n---\nbody' }, wsId),
    ).rejects.toThrow('name');
  });

  it('非法 slug 拒绝', async () => {
    await expect(
      executeResourceOp('createSkill', { slug: 'Bad/Slug', skillMd: md }, wsId),
    ).rejects.toThrow('非法 slug');
  });

  // 2026-11-19 用户实证：agent 把载荷包进 _raw（缺 slug/skillMd）时报「slug 必须为
  // 非空字符串」——没说缺什么、收到了什么，agent 连续盲试。锁：报错附期望形状
  // 与实际收到的键。
  it('载荷形状错误（缺 slug/skillMd）→ 报错附期望形状与实际收到的键', async () => {
    await expect(
      executeResourceOp('createSkill', { _raw: { references: [{ path: 'a.js', content: 'x' }] } }, wsId),
    ).rejects.toThrow(/slug.*skillMd.*_raw/s);
  });

  // 2026-11-19 用户实证：update_skill 报裸 EPERM mkdir（Windows 杀软/同步盘瞬时锁
  // 目录，实测 22s 后失败）——对 LLM/用户都不可行动。锁：IO 权限类错误翻译为
  // 中文 + 重试指引（实证 agent 收到可行动指引后重试即成功）。
  it('写盘 EPERM → 人话错误（含锁定原因推测与重试指引）', async () => {
    const skillsDir = path.join(tmpRoot, 'skills', 'eperm-skill');
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.writeFileSync(path.join(skillsDir, 'SKILL.md'), md, 'utf-8');
    fs.writeFileSync(path.join(skillsDir, '.sha256'), 'x');
    const spy = vi.spyOn(fs, 'mkdirSync');
    let installed = false;
    try {
      spy.mockImplementationOnce(() => {
        throw Object.assign(new Error("EPERM: operation not permitted, mkdir 'C:\\skills'"), { code: 'EPERM' });
      });
      installed = true;
      // references: [] = 全量替换分支（rm → mkdir），命中 mkdirSync
      await expect(
        executeResourceOp('updateSkill', { slug: 'eperm-skill', skillMd: md, references: [] }, wsId),
      ).rejects.toThrow(/写入技能目录失败.*EPERM.*重试/s);
    } finally {
      if (installed) spy.mockRestore();
    }
  });

  it('与既有 skill 同名拒绝并带来源', async () => {
    // 种子：先装 slug=report-writer；再建同名
    await executeResourceOp('createSkill', { slug: 'report-writer', skillMd: md }, wsId);
    await expect(
      executeResourceOp('createSkill', { slug: 'report-writer', skillMd: md }, wsId),
    ).rejects.toThrow(/skill 已存在.*custom/);
  });

  it('references 路径穿越拒绝且零落盘', async () => {
    await expect(
      executeResourceOp(
        'createSkill',
        { slug: 'safe-skill', skillMd: md, references: [{ path: '../escape.md', content: 'x' }] },
        wsId,
      ),
    ).rejects.toThrow('越界');
    expect(fs.existsSync(path.join(getSkillsDir(), 'escape.md'))).toBe(false);
    // 全部校验先于任何写盘——skill 目录本身也不得残留
    expect(fs.existsSync(path.join(getSkillsDir(), 'safe-skill'))).toBe(false);
  });

  it('成功：SKILL.md + references 落盘 + listInstalled 识别 custom 源', async () => {
    const r = (await executeResourceOp(
      'createSkill',
      { slug: 'ref-skill', skillMd: md, references: [{ path: 'references/tpl.md', content: '模板' }] },
      wsId,
    )) as { slug: string; name: string };
    expect(r.name).toBe('报告撰写');
    expect(fs.existsSync(path.join(getSkillsDir(), 'ref-skill', 'references', 'tpl.md'))).toBe(true);
    expect(fs.existsSync(path.join(getSkillsDir(), 'ref-skill', 'SKILL.md'))).toBe(true);
    // 与 zip/表单创建同链：.sha256 标记 → listInstalled 报 source='custom'（资源库可见）
    const installed = listInstalled().find((s) => s.slug === 'ref-skill');
    expect(installed?.source).toBe('custom');
    expect(installed?.name).toBe('报告撰写');
  });

  it('create_skill 带 category：安装成功且分类表有该行；非法名：零落盘（目录不存在）', async () => {
    // 分类名先 trim 再写入（normalizeSkillCategory 的唯一校验口径）
    await executeResourceOp(
      'createSkill',
      { slug: 'cat-skill', skillMd: md, category: '  数据库  ' },
      wsId,
    );
    const row = getDb()
      .prepare("SELECT category FROM skill_categories WHERE source = 'custom' AND slug = 'cat-skill'")
      .get() as { category: string } | undefined;
    expect(row?.category).toBe('数据库');
    expect(fs.existsSync(path.join(getSkillsDir(), 'cat-skill', 'SKILL.md'))).toBe(true);

    // 非法分类名：校验先于任何写盘——目录不建、分类行不写
    await expect(
      executeResourceOp(
        'createSkill',
        { slug: 'bad-cat-skill', skillMd: md, category: '坏\n分类' },
        wsId,
      ),
    ).rejects.toThrow('分类名不能含换行、制表符或控制字符');
    expect(fs.existsSync(path.join(getSkillsDir(), 'bad-cat-skill'))).toBe(false);
    const bad = getDb()
      .prepare("SELECT COUNT(*) AS n FROM skill_categories WHERE slug = 'bad-cat-skill'")
      .get() as { n: number };
    expect(bad.n).toBe(0);

    // 留空（空白串）= 没填分类，不写行（读侧按来源派生「未分类」）
    await executeResourceOp(
      'createSkill',
      { slug: 'blank-cat-skill', skillMd: md, category: '   ' },
      wsId,
    );
    const blank = getDb()
      .prepare("SELECT COUNT(*) AS n FROM skill_categories WHERE slug = 'blank-cat-skill'")
      .get() as { n: number };
    expect(blank.n).toBe(0);
  });

  // F2 修复波：模型给 create_skill 传 null 一律视同留空（不写行、不报错），
  // 与三个界面入口的留空同口径——此前得到「分类名必须是字符串」
  it('create_skill 传 category: null 视同留空：不报错、不写分类行', async () => {
    const r = (await executeResourceOp(
      'createSkill',
      { slug: 'null-cat-skill', skillMd: md, category: null },
      wsId,
    )) as { slug: string };
    expect(r.slug).toBe('null-cat-skill');
    expect(fs.existsSync(path.join(getSkillsDir(), 'null-cat-skill', 'SKILL.md'))).toBe(true);
    const row = getDb()
      .prepare("SELECT COUNT(*) AS n FROM skill_categories WHERE slug = 'null-cat-skill'")
      .get() as { n: number };
    expect(row.n).toBe(0);
  });

  // F3 修复波：返回值带生效分类（与 resource_list 同一个读侧派生函数）——
  // 建完报告不再可能说错分类；口径同步改对：留空沿用旧分类，不再说「未分类」
  it('create_skill 结果带生效分类：显式分类即写值；整体省略不写行、沿用该 slug 此前的分类', async () => {
    // 显式分类 → 结果 = trim 后的值
    const r1 = (await executeResourceOp(
      'createSkill',
      { slug: 'cat-result', skillMd: md, category: '  数据库  ' },
      wsId,
    )) as { slug: string; name: string; category: string };
    expect(r1.category).toBe('数据库');

    // 整体省略 → 不写分类行（显式断言，台账 L109）；从没归类过 → 生效分类「未分类」
    const r2 = (await executeResourceOp(
      'createSkill',
      { slug: 'cat-omitted', skillMd: md },
      wsId,
    )) as { category: string };
    const omittedRow = getDb()
      .prepare("SELECT COUNT(*) AS n FROM skill_categories WHERE slug = 'cat-omitted'")
      .get() as { n: number };
    expect(omittedRow.n).toBe(0);
    expect(r2.category).toBe('未分类');

    // 留空沿用旧行（R18）：该 slug 曾归「旧类」（删技能不删分类行）——重建时
    // 留空不写行，结果里的生效分类是旧值而不是「未分类」
    await executeResourceOp(
      'createSkill',
      { slug: 'cat-kept', skillMd: md, category: '旧类' },
      wsId,
    );
    fs.rmSync(path.join(getSkillsDir(), 'cat-kept'), { recursive: true, force: true });
    const r3 = (await executeResourceOp(
      'createSkill',
      { slug: 'cat-kept', skillMd: md },
      wsId,
    )) as { category: string };
    expect(r3.category).toBe('旧类');
  });
});

describe('listModels', () => {
  it('返回供应商与模型清单逐字段（含 globalDefault），且不含 apiKey/baseUrl（最小暴露面）', async () => {
    // 种：置默认 + 标记已验证 + 2 行模型（一 enabled 一 disabled）+ 全局默认聊天模型
    setDefaultProvider(provId);
    markProviderVerified(provId);
    upsertProviderModel(provId, 'glm-5.3', true, true);
    setProviderModelWindow(provId, 'glm-5.3', 131072);
    upsertProviderModel(provId, 'glm-4.5-air', true, false);
    setProviderModelEnabled(provId, 'glm-4.5-air', false);
    // 未知模型：目录/预设都无窗口 → 生效值仍为 null（null 表示真未知，不是误读）
    upsertProviderModel(provId, 'custom-unknown-x', true, false);
    updateGlobalSettings({ defaultChatModel: { providerId: provId, modelId: 'glm-5.3' } });

    const r = (await executeResourceOp('listModels', {}, wsId)) as ListModelsResult;

    expect(r.providers).toHaveLength(1);
    const p = r.providers[0]!;
    expect(p.providerId).toBe(provId);
    expect(p.name).toBe('GLM');
    expect(p.platform).toBe('openai');
    expect(p.isDefault).toBe(true);
    expect(p.verified).toBe(true);
    expect(p.defaultModel).toBeNull();
    const byModel = new Map(p.models.map((m) => [m.modelId, m]));
    expect(byModel.get('glm-5.3')).toEqual({ modelId: 'glm-5.3', enabled: true, contextWindow: 131072, vision: true, kind: 'chat' });
    // glm-4.5-air 行窗口列 NULL，但目录层（openai glm-4.x 条目）给出 128K——effective 口径
    // 取目录值（raw 列口径下这里是 null，2026-12-01 kind 能力位本任务对齐）
    expect(byModel.get('glm-4.5-air')).toEqual({ modelId: 'glm-4.5-air', enabled: false, contextWindow: 128000, vision: false, kind: 'chat' });
    expect(byModel.get('custom-unknown-x')).toEqual({ modelId: 'custom-unknown-x', enabled: true, contextWindow: null, vision: false, kind: 'chat' });
    expect(r.globalDefault).toEqual({ providerId: provId, modelId: 'glm-5.3' });
    // 安全锁：序列化结果不得泄漏凭证或端点字段
    const json = JSON.stringify(r);
    expect(json).not.toContain('apiKey');
    expect(json).not.toContain('baseUrl');
  });

  it('kind 透传且不做服务端过滤：embedding 行照常返回（spec §7.4——由工具描述引导选择）', async () => {
    // 预设供应商种子行：kind 列 NULL，预设层 embedding-3 → resolve 出 embedding
    const presetProv = (await createProvider({
      name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKey: 'k', presetKey: 'zhipu',
    })).id;

    const r = (await executeResourceOp('listModels', {}, wsId)) as ListModelsResult;
    const p = r.providers.find((x) => x.providerId === presetProv)!;
    const byModel = new Map(p.models.map((m) => [m.modelId, m]));
    // 非对话类别不被过滤掉
    expect(byModel.get('embedding-3')?.kind).toBe('embedding');
    expect(byModel.get('glm-5.3')?.kind).toBe('chat');
  });

  it('vision / contextWindow 走 effective 口径：种子行（列 NULL）不再误读 false / null', async () => {
    // 种子行由 seedPresetModels 写入：context_window / vision 列均为 NULL，能力真相在预设表
    const presetProv = (await createProvider({
      name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKey: 'k', presetKey: 'zhipu',
    })).id;

    const r = (await executeResourceOp('listModels', {}, wsId)) as ListModelsResult;
    const p = r.providers.find((x) => x.providerId === presetProv)!;
    const byModel = new Map(p.models.map((m) => [m.modelId, m]));

    // glm-4.6v：行 vision=NULL / context_window=NULL；预设 vision:true / 窗口 131072
    expect(byModel.get('glm-4.6v')).toEqual({
      modelId: 'glm-4.6v', enabled: true, contextWindow: 131072, vision: true, kind: 'chat',
    });
    // glm-5.2：预设无 vision → 生效 false（非 NULL 误读，也不是 undefined）
    expect(byModel.get('glm-5.2')?.vision).toBe(false);
    expect(byModel.get('glm-5.2')?.contextWindow).toBe(1_000_000);
  });

  it('globalDefault 清设置后返回 null', async () => {
    updateGlobalSettings({ defaultChatModel: { providerId: provId, modelId: 'glm-5.3' } });
    // undefined 键被 JSON.stringify 丢弃 = 清设置（读回 undefined → null）
    updateGlobalSettings({ defaultChatModel: undefined });
    const r = (await executeResourceOp('listModels', {}, wsId)) as ListModelsResult;
    expect(r.globalDefault).toBeNull();
  });
});

describe('createMcp', () => {
  it('非法 name 拒绝', async () => {
    await expect(
      executeResourceOp('createMcp', { name: 'Bad Name', transport: { kind: 'http', url: 'https://x' } }, wsId),
    ).rejects.toThrow('非法');
  });

  it('同名冲突拒绝', async () => {
    // 种子：mcp_definitions 预插 name=demo 行（直接 SQL，mirror mcp 既有测试）
    getDb()
      .prepare(
        `INSERT INTO mcp_definitions (id, name, version, transport, command)
         VALUES ('mcp-seed-demo', 'demo', '1.0.0', 'stdio', 'echo')`,
      )
      .run();
    await expect(
      executeResourceOp('createMcp', { name: 'demo', transport: { kind: 'http', url: 'https://x' } }, wsId),
    ).rejects.toThrow('MCP 已存在');
  });

  it('连通失败零落库并回传错误', async () => {
    const failingClient = {
      connect: async () => { throw new Error('connection refused'); },
      listTools: async () => [],
      disconnect: async () => undefined,
    };
    await expect(
      executeResourceOp('createMcp', { name: 'dead-server', transport: { kind: 'stdio', command: 'no-such-bin' } }, wsId, {
        makeClient: () => failingClient,
      }),
    ).rejects.toThrow('connection refused');
    const row = getDb().prepare('SELECT 1 FROM mcp_definitions WHERE name = ?').get('dead-server');
    expect(row).toBeUndefined();
  });

  it('撞 OAuth 401：落库（未绑定）并返回 needsAuthorization 引导（R14，判定口径同 host-manager）', async () => {
    const challengedClient = {
      connect: async () => {
        throw new McpHttpError('initialize', 401, 'Bearer resource_metadata="https://mcp.notion.com/.well-known/oauth-protected-resource"');
      },
      listTools: async () => [],
      disconnect: async () => undefined,
    };
    const r = (await executeResourceOp(
      'createMcp', { name: 'notion', transport: { kind: 'http', url: 'https://mcp.notion.com/mcp' } }, wsId,
      { makeClient: () => challengedClient },
    )) as { needsAuthorization?: boolean; notice?: string; toolCount: number };
    expect(r.needsAuthorization).toBe(true);
    expect(r.notice).toContain('资源库');
    expect(r.toolCount).toBe(0);
    // 落库且未绑定 OAuth（oauth_connection_id 空）——用户去资源库编辑弹窗走 401 横幅授权
    const row = getDb()
      .prepare('SELECT oauth_connection_id FROM mcp_definitions WHERE name = ?')
      .get('notion') as { oauth_connection_id: string | null };
    expect(row).toBeTruthy();
    expect(row.oauth_connection_id).toBeNull();
  });

  it('非 OAuth 形状的 401（手填 key 失效等）仍零落库——原语义锁', async () => {
    const plainFailClient = {
      // 普通 Error 携带 401 字样：不经 McpHttpError 结构化通道，非 OAuth 挑战
      connect: async () => { throw new Error('远程 MCP initialize 失败：HTTP 401'); },
      listTools: async () => [],
      disconnect: async () => undefined,
    };
    await expect(
      executeResourceOp('createMcp', { name: 'bad-key', transport: { kind: 'http', url: 'https://x' } }, wsId, {
        makeClient: () => plainFailClient,
      }),
    ).rejects.toThrow('HTTP 401');
    expect(getDb().prepare('SELECT 1 FROM mcp_definitions WHERE name = ?').get('bad-key')).toBeUndefined();
  });

  it('连通成功后落库并返回工具名摘要（截断至 20）', async () => {
    const okClient = {
      connect: async () => undefined,
      listTools: async () =>
        Array.from({ length: 25 }, (_, i): McpToolInfo => ({ name: `t${i}`, description: '', inputSchema: {} })),
      disconnect: async () => undefined,
    };
    const r = (await executeResourceOp(
      'createMcp', { name: 'live-server', transport: { kind: 'http', url: 'https://x' } }, wsId,
      { makeClient: () => okClient },
    )) as { toolCount: number; toolNames: string[] };
    expect(r.toolCount).toBe(25);
    expect(r.toolNames).toHaveLength(20);
    expect(getDb().prepare('SELECT 1 FROM mcp_definitions WHERE name = ?').get('live-server')).toBeTruthy();
  });
});

describe('updateMcp', () => {
  // 种子：预插一条 stdio 条目（source='custom'——updateMcpEntry 保 id/source/installed_at 的前提行）
  const seedMcp = (name: string): void => {
    getDb().prepare(`INSERT INTO mcp_definitions (id, name, version, transport, command, args, source)
                     VALUES (?, ?, '1.0.0', 'stdio', 'old-cmd', '[]', 'custom')`).run(`mid-${name}`, name);
  };
  // fake client 注入（沿 createMcp 块手法）：fail='oauth' 时 connect 抛 McpHttpError 401
  const mkDeps = (fail?: 'oauth'): { deps: ResourceOpDeps } => ({
    deps: {
      makeClient: () => ({
        connect: async () => { if (fail === 'oauth') throw new McpHttpError('initialize', 401, null); },
        listTools: async () => [{ name: 't1', description: '', inputSchema: {} }, { name: 't2', description: '', inputSchema: {} }] as McpToolInfo[],
        disconnect: async () => undefined,
      }),
    },
  });

  it('先测后落库：连通通过 → updateMcpEntry 收到新 command', async () => {
    seedMcp('fs');
    const r = (await executeResourceOp('updateMcp',
      { name: 'fs', transport: { kind: 'stdio', command: 'new-cmd' } }, wsId, mkDeps().deps)) as { toolCount: number };
    expect(r.toolCount).toBe(2);
    const row = getDb().prepare('SELECT command FROM mcp_definitions WHERE name = ?').get('fs') as { command: string };
    expect(row.command).toBe('new-cmd');
  });

  it('连通失败零落库（命令未变）', async () => {
    seedMcp('fs');
    const deps = { makeClient: () => ({ connect: async () => { throw new Error('ECONNREFUSED'); }, listTools: async () => [] as McpToolInfo[], disconnect: async () => undefined }) };
    await expect(executeResourceOp('updateMcp',
      { name: 'fs', transport: { kind: 'stdio', command: 'new-cmd' } }, wsId, deps))
      .rejects.toThrow('ECONNREFUSED');
    const row = getDb().prepare('SELECT command FROM mcp_definitions WHERE name = ?').get('fs') as { command: string };
    expect(row.command).toBe('old-cmd');
  });

  it('OAuth 401 → needsAuthorization 例外（落库 + 引导文案）', async () => {
    seedMcp('oauth-mcp');
    const r = (await executeResourceOp('updateMcp',
      { name: 'oauth-mcp', transport: { kind: 'http', url: 'https://x/v1' } }, wsId, mkDeps('oauth').deps)) as
      { needsAuthorization?: boolean; notice?: string };
    expect(r.needsAuthorization).toBe(true);
    expect(r.notice).toContain('授权');
    // 落库验证：stdio → http 的 transport 迁移确实写入
    const row = getDb().prepare('SELECT transport FROM mcp_definitions WHERE name = ?').get('oauth-mcp') as { transport: string };
    expect(row.transport).toBe('streamable_http');
  });

  it('name 未注册 → 指路 create_mcp', async () => {
    await expect(executeResourceOp('updateMcp',
      { name: 'ghost', transport: { kind: 'stdio', command: 'c' } }, wsId, mkDeps().deps))
      .rejects.toThrow('create_mcp');
  });

  it('凭证不回显：返回与 throw 信息不含 headers 值', async () => {
    seedMcp('sec');
    const r = (await executeResourceOp('updateMcp',
      { name: 'sec', transport: { kind: 'http', url: 'https://x/v1', headers: { Authorization: 'Bearer sekret' } } },
      wsId, mkDeps().deps)) as Record<string, unknown>;
    expect(JSON.stringify(r)).not.toContain('sekret');
    // throw 侧同样不回显（非法 url 触发形状错误——错误文本只含字段名）
    await expect(executeResourceOp('updateMcp',
      { name: 'sec', transport: { kind: 'http', url: '' } }, wsId, mkDeps().deps))
      .rejects.toThrow(/transport\.url/);
  });
});

describe('describeAgent（读面）', () => {
  it('instanceId 直查：定义 + 生效集 + 三层归因 + 跨 ws 计数', async () => {
    // 共享夹具的 def 行未写 source 列（列默认 'custom'，migration v3）——本用例
    // 显式置 builtin 以匹配断言（不改动共享 INSERT，避免影响既有用例）
    getDb().prepare(`UPDATE agent_definitions SET source = 'builtin' WHERE id = 'def-a'`).run();
    const r = (await executeResourceOp('describeAgent', { agent: m1 }, wsId)) as DescribeAgentResult;
    expect(r).toMatchObject({
      definition: { id: 'def-a', slug: 'agent-a', name: '甲', source: 'builtin' },
      member: { instanceId: m1 },
    });
    // def-a 无 defaultTools/Mcps/Skills 夹具值 → attribution 三段可断言空集形状
    expect(r.attribution).toHaveProperty('fromDefinition');
    expect(r.attribution).toHaveProperty('memberAdded');
    expect(typeof r.otherWorkspaceMembers).toBe('number');
  });

  it('slug 反查：当前 ws 内按 slug 定位唯一成员', async () => {
    const r = (await executeResourceOp('describeAgent', { agent: 'agent-a' }, wsId)) as DescribeAgentResult;
    expect(r.member.instanceId).toBe(m1);
  });

  it('查无目标报可行动错误', async () => {
    await expect(executeResourceOp('describeAgent', { agent: 'no-such' }, wsId)).rejects.toThrow('resource_list');
  });

  it('member delta 反映进 attribution.memberAdded', async () => {
    getDb().prepare(
      `INSERT INTO agent_assignment_capabilities (assignment_id, capability_type, mode, ref) VALUES (?, 'skill', 'add', 'weather')`,
    ).run(m1);
    const r = (await executeResourceOp('describeAgent', { agent: m1 }, wsId)) as DescribeAgentResult;
    expect(r.attribution.memberAdded).toContain('weather');
    expect(r.effective.skills).toContain('weather');
  });

  // ── 模型字段报实际模型（spec 2026-12-15-member-session-model-override §5.3 #12）──

  it('describe 报实际模型：有会话临时 → 会话临时；有成员配置 → 成员配置；都没有 → 定义', async () => {
    const sid = insertSession({ workspaceId: wsId, title: 'T', titleAuto: true, kind: 'chat' }).id;
    addSessionMember(sid, m1, true);
    const ctx = { background: false, sessionId: sid };
    const defRow = (): { model_provider_id: string | null; model_name: string } =>
      getDb()
        .prepare('SELECT model_provider_id, model_name FROM agent_definitions WHERE id = ?')
        .get('def-a') as { model_provider_id: string | null; model_name: string };
    // 夹具 def-a 的 model_name 是 'm'、没有供应商——给定义一个自己的模型，三层才分得开
    getDb().prepare(`UPDATE agent_definitions SET model_provider_id = ?, model_name = 'm-def' WHERE id = 'def-a'`).run(provId);

    // ① 三层只有定义：报定义的模型
    const none = (await executeResourceOp('describeAgent', { agent: m1 }, wsId, undefined, ctx)) as DescribeAgentResult;
    expect(none.model).toEqual({
      source: 'definition',
      providerId: provId,
      modelName: 'm-def',
      thinkingJson: null,
    });
    expect(none.modelOverride).toBeNull();

    // ② 有成员配置（供应商与模型名都换了）→ 报成员配置；定义自身的模型字段照旧是定义的
    getDb()
      .prepare(
        `UPDATE workspace_agent_members SET model_provider_id = ?, model_name = 'm-member', thinking_json = '{"mode":"on","effort":"high"}'
          WHERE instance_id = ?`,
      )
      .run(provId, m1);
    const overridden = (await executeResourceOp('describeAgent', { agent: m1 }, wsId, undefined, ctx)) as DescribeAgentResult;
    expect(overridden.model).toEqual({
      source: 'member',
      providerId: provId,
      modelName: 'm-member',
      thinkingJson: { mode: 'on', effort: 'high' },
    });
    expect(overridden.modelOverride).toEqual({
      providerId: provId,
      modelName: 'm-member',
      thinkingJson: { mode: 'on', effort: 'high' },
    });
    expect(overridden.definition).toMatchObject({ modelProviderId: provId, modelName: 'm-def' });
    expect(defRow()).toEqual({ model_provider_id: provId, model_name: 'm-def' });

    // ③ 本会话另有临时模型 → 报会话临时（发起 op 的回合所在会话，经 ctx.sessionId 带入）
    getDb()
      .prepare(
        `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name)
         VALUES (?, ?, ?, 'm-session')`,
      )
      .run(sid, m1, provId);
    const temped = (await executeResourceOp('describeAgent', { agent: m1 }, wsId, undefined, ctx)) as DescribeAgentResult;
    expect(temped.model).toMatchObject({ source: 'session', providerId: provId, modelName: 'm-session' });
    // 成员配置不因会话临时而变
    expect(temped.modelOverride).toMatchObject({ modelName: 'm-member' });
  });

  it('describe 不知道会话（ctx 没有 sessionId）时不报别的会话的临时模型：只到成员配置这一层', async () => {
    const sid = insertSession({ workspaceId: wsId, title: 'T', titleAuto: true, kind: 'chat' }).id;
    addSessionMember(sid, m1, true);
    getDb().prepare(`UPDATE agent_definitions SET model_provider_id = ?, model_name = 'm-def' WHERE id = 'def-a'`).run(provId);
    getDb()
      .prepare(
        `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name)
         VALUES (?, ?, ?, 'm-session')`,
      )
      .run(sid, m1, provId);

    const r = (await executeResourceOp('describeAgent', { agent: m1 }, wsId)) as DescribeAgentResult;

    expect(r.model).toMatchObject({ source: 'definition', modelName: 'm-def' });
  });

  it('describe 的成员三层都没有模型 → model 与 modelOverride 都是 null（不冒充定义的）', async () => {
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-nomodel', '无模型', 'agent-nomodel', '1', 'p', 'whatever', 'custom')`).run();
    const nm = (await addMember(wsId, 'def-nomodel', '@nm:1')).instanceId;

    const r = (await executeResourceOp('describeAgent', { agent: nm }, wsId)) as DescribeAgentResult;

    expect(r.model).toBeNull();
    expect(r.modelOverride).toBeNull();
  });
});

describe('updateCapabilities', () => {
  // .sha256 标记 = listInstalled 识别 custom skill 的前提（zip-uploader §3 扫描规则）——
  // 只写 SKILL.md 的目录对 ref 校验不可见
  const seedSkill = (slug: string): void => {
    const dir = path.join(getSkillsDir(), slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: d\n---\nbody`);
    fs.writeFileSync(path.join(dir, '.sha256'), 'seed');
  };

  it('member 加 skill：delta 落库 + restart=deferred 返回 needsRestart', async () => {
    seedSkill('weather');
    const r = (await executeResourceOp('updateCapabilities',
      { agent: m1, add: { skills: ['weather'] }, restart: 'deferred' }, wsId, undefined, { background: false })) as UpdateCapabilitiesResult;
    expect(r.appliedTo).toBe('member');
    expect(r.needsRestart).toBe(true);
    const deltas = getDb().prepare('SELECT * FROM agent_assignment_capabilities WHERE assignment_id = ?').all(m1) as Array<{ ref: string; mode: string }>;
    expect(deltas.some((d) => d.ref === 'weather' && d.mode === 'add')).toBe(true);
  });

  it('re-enable 行保全：def 禁 + added 重启用 → 无关 member 更新不擦除', async () => {
    // 回归锁（spawn 同源契约）：插件工具黑名单 = (def禁 ∪ removed) − added——
    // addedPluginTools 行可重启用 def 禁用的工具；不含 pluginTools 的 member
    // 更新不得让 setAssignmentDeltas 全量替换擦掉该行
    getDb().prepare(`UPDATE agent_definitions SET denied_tools = ? WHERE id = 'def-a'`)
      .run(JSON.stringify(['plugin:foo/bar']));
    getDb().prepare(
      `INSERT INTO agent_assignment_capabilities (assignment_id, capability_type, mode, ref)
       VALUES (?, 'plugin_tool', 'add', 'plugin:foo/bar')`,
    ).run(m1);
    seedSkill('weather');
    const r = (await executeResourceOp('updateCapabilities',
      { agent: m1, add: { skills: ['weather'] }, restart: 'deferred' }, wsId, undefined, { background: false })) as UpdateCapabilitiesResult;
    const rows = getDb().prepare(
      `SELECT ref, mode FROM agent_assignment_capabilities WHERE assignment_id = ? AND capability_type = 'plugin_tool'`,
    ).all(m1) as Array<{ ref: string; mode: string }>;
    expect(rows.some((x) => x.ref === 'plugin:foo/bar' && x.mode === 'add')).toBe(true);
    expect(r.effective.grantedPlugin).toContain('plugin:foo/bar');
  });

  it('ref 校验 fail-fast：全部非法项一次报出，零落库', async () => {
    seedSkill('weather');
    await expect(executeResourceOp('updateCapabilities',
      { agent: m1, add: { skills: ['weather', 'ghost-skill'], tools: ['no_such_tool'] } }, wsId))
      .rejects.toThrow(/ghost-skill.*no_such_tool|no_such_tool.*ghost-skill/s);
    const n = getDb().prepare('SELECT COUNT(*) c FROM agent_assignment_capabilities').get() as { c: number };
    expect(n.c).toBe(0);
  });

  it('scope=definition 且 builtin 定义 → 拒绝并指路 member/UI', async () => {
    // 共享夹具 source 缺省 'custom'——builtin 用例须显式置源（describeAgent 同款手法）；
    // 请求带合法非空 add，确保挡在 builtin 守卫而非空请求校验
    seedSkill('weather');
    getDb().prepare(`UPDATE agent_definitions SET source = 'builtin' WHERE id = 'def-a'`).run();
    await expect(executeResourceOp('updateCapabilities',
      { agent: m1, scope: 'definition', add: { skills: ['weather'] } }, wsId))
      .rejects.toThrow('builtin');
  });

  it('definition 分支（custom def）：增量落 def.defaultSkills + 停机返回 stoppedInstances', async () => {
    seedSkill('weather');
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-custom', '自', 'agent-custom', '1', 'p', 'm', 'custom')`).run();
    const cm = (await addMember(wsId, 'def-custom', '@c:1')).instanceId;
    const r = (await executeResourceOp('updateCapabilities',
      { agent: cm, scope: 'definition', add: { skills: ['weather'] } }, wsId)) as UpdateCapabilitiesResult;
    expect(r.appliedTo).toBe('definition');
    expect(typeof r.stoppedInstances).toBe('number');
    const def = getDb().prepare('SELECT default_skills FROM agent_definitions WHERE id = ?').get('def-custom') as { default_skills: string };
    expect(JSON.parse(def.default_skills)).toEqual([{ kind: 'skill', ref: 'weather' }]);
  });

  it('definition 分支自改（caller 是该 def 的运行成员）：即时池内重配置 + next-turn（绝不 mid-call 杀自己）', async () => {
    seedSkill('weather');
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-self-cap', '自改', 'agent-self-cap', '1', 'p', 'm', 'custom')`).run();
    const cm = (await addMember(wsId, 'def-self-cap', '@cap:1')).instanceId;
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    const { stopAgentRuntime, reconfigureMemberRuntime } = await import('../../src/main/agent/runtime-registry');
    vi.mocked(isAgentRunning).mockReturnValue(true);
    vi.mocked(stopAgentRuntime).mockClear();
    vi.mocked(reconfigureMemberRuntime).mockClear();
    const r = (await executeResourceOp('updateCapabilities',
      { agent: cm, scope: 'definition', add: { skills: ['weather'] } }, wsId, undefined,
      { background: false, callerInstanceId: cm })) as UpdateCapabilitiesResult;
    expect(r.appliedTo).toBe('definition');
    expect(r.stoppedInstances).toBe(0);
    expect(r.effectiveFrom).toBe('next-turn');
    expect(vi.mocked(reconfigureMemberRuntime)).toHaveBeenCalledWith(cm);
    expect(vi.mocked(stopAgentRuntime)).not.toHaveBeenCalled();
    vi.mocked(isAgentRunning).mockReturnValue(false);
  });

  it('definition 分支正值路径：目标成员运行中且非发起者 → 重配置不停机（计数返回）', async () => {
    seedSkill('weather');
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-stop-cap', '停机', 'agent-stop-cap', '1', 'p', 'm', 'custom')`).run();
    const sm = (await addMember(wsId, 'def-stop-cap', '@stopcap:1')).instanceId;
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    const { stopAgentRuntime, reconfigureMemberRuntime } = await import('../../src/main/agent/runtime-registry');
    vi.mocked(isAgentRunning).mockReturnValue(true);
    vi.mocked(stopAgentRuntime).mockClear();
    vi.mocked(reconfigureMemberRuntime).mockClear();
    try {
      const r = (await executeResourceOp('updateCapabilities',
        { agent: sm, scope: 'definition', add: { skills: ['weather'] } }, wsId, undefined,
        { background: false, callerInstanceId: 'unrelated-caller' })) as UpdateCapabilitiesResult;
      expect(r.appliedTo).toBe('definition');
      expect(r.stoppedInstances).toBeGreaterThanOrEqual(1);
      // definition 分支走 reconfigureRunningInstancesByDefinition（定义级配置变更
      // ——池内重配置、不再停机；旧断言 stopAgentRuntime 以「配置变更」被调已退役）
      expect(vi.mocked(reconfigureMemberRuntime)).toHaveBeenCalledWith(sm);
      expect(vi.mocked(stopAgentRuntime)).not.toHaveBeenCalled();
    } finally {
      vi.mocked(isAgentRunning).mockReturnValue(false);
    }
  });

  it('otherWorkspaceMembers：另一 ws 同 def 成员计数', async () => {
    seedSkill('weather');
    getDb().prepare(`INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
                     VALUES ('ws-2', '二', '', '/tmp', 0, '@o:s', '📁')`).run();
    await addMember('ws-2', 'def-a', '@a:2');
    const r = (await executeResourceOp('updateCapabilities',
      { agent: m1, add: { skills: ['weather'] }, restart: 'deferred' }, wsId, undefined, { background: false })) as UpdateCapabilitiesResult;
    expect(r.otherWorkspaceMembers).toBe(1);
  });

  it('restart=auto 且目标≠自身且在跑 → 池内重配置（restarted: true，不再 stop + 拉起）', async () => {
    seedSkill('weather');
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    const { stopAgentRuntime, reconfigureMemberRuntime } = await import('../../src/main/agent/runtime-registry');
    const { ensureMemberRuntime } = await import('../../src/main/agent/start-chain');
    vi.mocked(isAgentRunning).mockReturnValue(true);
    const r = (await executeResourceOp('updateCapabilities',
      { agent: m1, add: { skills: ['weather'] } }, wsId, undefined, { background: false, callerInstanceId: 'someone-else' })) as UpdateCapabilitiesResult;
    // D9：restarted 含义 = 运行时已池内重配置（字段名与值不变）
    expect(r.restarted).toBe(true);
    // 不再 stop + 拉起（2026-12-02 设计 §3.3）：只重配置
    expect(vi.mocked(reconfigureMemberRuntime)).toHaveBeenCalledWith(m1);
    expect(vi.mocked(stopAgentRuntime)).not.toHaveBeenCalled();
    expect(vi.mocked(ensureMemberRuntime)).not.toHaveBeenCalled();
    vi.mocked(isAgentRunning).mockReturnValue(false);
  });

  it('restart=auto 且目标==自身 → 立即池内重配置（effectiveFrom: next-turn，绝不 mid-call 杀自己）', async () => {
    seedSkill('weather');
    const { reconfigureMemberRuntime, stopAgentRuntime } = await import('../../src/main/agent/runtime-registry');
    vi.mocked(stopAgentRuntime).mockClear();
    const r = (await executeResourceOp('updateCapabilities',
      { agent: m1, add: { skills: ['weather'] } }, wsId, undefined, { background: false, callerInstanceId: m1 })) as UpdateCapabilitiesResult;
    expect(r.effectiveFrom).toBe('next-turn');
    expect(r.restarted).toBeUndefined();
    expect(vi.mocked(reconfigureMemberRuntime)).toHaveBeenCalledWith(m1);
    expect(vi.mocked(stopAgentRuntime)).not.toHaveBeenCalled();
  });

  it('目标未在跑 → needsRestart: false（下次派发现算快照）', async () => {
    seedSkill('weather');
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    vi.mocked(isAgentRunning).mockReturnValue(false);
    const r = (await executeResourceOp('updateCapabilities',
      { agent: m1, add: { skills: ['weather'] } }, wsId, undefined, { background: false, callerInstanceId: 'x' })) as UpdateCapabilitiesResult;
    expect(r.needsRestart).toBe(false);
  });

  // ── dispatchNotice（OBS-1 提示层回归锁）：目标是多成员会话 leader 且本次
  //    重配置/自改/deferred-在跑时，返回「派发工具面随重配置生效」提示 ──

  /** 造一个 m1 任 leader 的双成员会话（buildDispatchSnapshot 判 isLeader 的最小形状） */
  function seedLeaderSession(): void {
    const session = insertSession({ workspaceId: wsId, title: '新会话', titleAuto: true });
    addSessionMember(session.id, m1, true);
    addSessionMember(session.id, m2, false);
  }

  it('dispatchNotice：多成员会话 leader + 他人在跑重配置 → restarted 并附派发面提示', async () => {
    seedSkill('weather');
    seedLeaderSession();
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    try {
      vi.mocked(isAgentRunning).mockReturnValue(true);
      const r = (await executeResourceOp('updateCapabilities',
        { agent: m1, add: { skills: ['weather'] } }, wsId, undefined,
        { background: false, callerInstanceId: 'someone-else' })) as UpdateCapabilitiesResult;
      expect(r.restarted).toBe(true);
      expect(r.dispatchNotice).toBeDefined();
      expect(r.dispatchNotice).toContain('团队 leader');
      expect(r.dispatchNotice).toContain('重配置');
      // 不再有「重启 / respawn」措辞（2026-12-02 池内换芯——零停机）
      expect(r.dispatchNotice).not.toContain('重启');
      expect(r.dispatchNotice).not.toContain('respawn');
    } finally {
      vi.mocked(isAgentRunning).mockReturnValue(false);
    }
  });

  it('dispatchNotice：多成员会话 leader 自改 → 下一回合生效提示（effectiveFrom next-turn）', async () => {
    seedSkill('weather');
    seedLeaderSession();
    const r = (await executeResourceOp('updateCapabilities',
      { agent: m1, add: { skills: ['weather'] } }, wsId, undefined,
      { background: false, callerInstanceId: m1 })) as UpdateCapabilitiesResult;
    expect(r.effectiveFrom).toBe('next-turn');
    expect(r.dispatchNotice).toContain('下一回合');
    expect(r.dispatchNotice).not.toContain('respawn');
  });

  it('dispatchNotice：多成员会话 leader + deferred 且在跑 → 延后生效提示', async () => {
    seedSkill('weather');
    seedLeaderSession();
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    try {
      vi.mocked(isAgentRunning).mockReturnValue(true);
      const r = (await executeResourceOp('updateCapabilities',
        { agent: m1, add: { skills: ['weather'] }, restart: 'deferred' }, wsId, undefined,
        { background: false })) as UpdateCapabilitiesResult;
      expect(r.needsRestart).toBe(true);
      expect(r.dispatchNotice).toContain('延后生效');
    } finally {
      vi.mocked(isAgentRunning).mockReturnValue(false);
    }
  });

  it('dispatchNotice：非 leader（无会话）重配置 → 不出提示', async () => {
    seedSkill('weather');
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    try {
      vi.mocked(isAgentRunning).mockReturnValue(true);
      const r = (await executeResourceOp('updateCapabilities',
        { agent: m1, add: { skills: ['weather'] } }, wsId, undefined,
        { background: false, callerInstanceId: 'someone-else' })) as UpdateCapabilitiesResult;
      expect(r.restarted).toBe(true);
      expect(r.dispatchNotice).toBeUndefined();
    } finally {
      vi.mocked(isAgentRunning).mockReturnValue(false);
    }
  });

  it('dispatchNotice：单成员会话 leader（有效成员=1）→ 不出提示（锁定「成员 >1」条件）', async () => {
    seedSkill('weather');
    const session = insertSession({ workspaceId: wsId, title: '新会话', titleAuto: true });
    addSessionMember(session.id, m1, true);
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    try {
      vi.mocked(isAgentRunning).mockReturnValue(true);
      const r = (await executeResourceOp('updateCapabilities',
        { agent: m1, add: { skills: ['weather'] } }, wsId, undefined,
        { background: false, callerInstanceId: 'someone-else' })) as UpdateCapabilitiesResult;
      expect(r.restarted).toBe(true);
      expect(r.dispatchNotice).toBeUndefined();
    } finally {
      vi.mocked(isAgentRunning).mockReturnValue(false);
    }
  });

  it('dispatchNotice：leader 未在跑 → needsRestart false 且不出提示（无存量实例持旧快照）', async () => {
    seedSkill('weather');
    seedLeaderSession();
    const r = (await executeResourceOp('updateCapabilities',
      { agent: m1, add: { skills: ['weather'] } }, wsId, undefined,
      { background: false, callerInstanceId: 'someone-else' })) as UpdateCapabilitiesResult;
    expect(r.needsRestart).toBe(false);
    expect(r.dispatchNotice).toBeUndefined();
  });

  it('空请求（无 add 无 remove）报错', async () => {
    await expect(executeResourceOp('updateCapabilities', { agent: m1 }, wsId)).rejects.toThrow('至少');
  });
});

describe('updateProfile', () => {
  /** 成员行的模型配置三列（断言成员配置的终态） */
  function memberModelRow(instanceId: string): {
    model_provider_id: string | null;
    model_name: string | null;
    thinking_json: string | null;
  } {
    return getDb()
      .prepare(
        'SELECT model_provider_id, model_name, thinking_json FROM workspace_agent_members WHERE instance_id = ?',
      )
      .get(instanceId) as {
      model_provider_id: string | null;
      model_name: string | null;
      thinking_json: string | null;
    };
  }

  it('custom def 改 name/systemPrompt/model：档案字段落定义 + 停机计数；model 落成员配置、不写定义', async () => {
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-p', '改前', 'agent-p', '1', 'p0', 'm0', 'custom')`).run();
    const pm = (await addMember(wsId, 'def-p', '@p:1')).instanceId;
    const r = (await executeResourceOp('updateProfile',
      { agent: pm, name: '改后', systemPrompt: 'p1', model: { providerId: provId, modelName: 'glm-5' } }, wsId)) as UpdateProfileResult;
    expect(r.definition.name).toBe('改后');
    const row = getDb().prepare('SELECT name, system_prompt, model_provider_id, model_name FROM agent_definitions WHERE id = ?').get('def-p') as { name: string; system_prompt: string; model_provider_id: string | null; model_name: string };
    // 名称与提示词照旧写定义；模型是成员级配置（spec 2026-12-15 §7.3）——定义的模型三字段不变
    expect(row).toMatchObject({ name: '改后', system_prompt: 'p1', model_provider_id: null, model_name: 'm0' });
    expect(memberModelRow(pm)).toMatchObject({ model_provider_id: provId, model_name: 'glm-5' });
    expect(r.model).toMatchObject({ appliedTo: 'member', instanceId: pm, providerId: provId, modelName: 'glm-5' });
    expect(typeof r.stoppedInstances).toBe('number');
  });

  // ── 智能体自改模型落成员配置（spec 2026-12-15-member-session-model-override §7.3）──

  it('只带 model：写成员配置、定义的模型三字段不变；发起者在线时即时重配置发起者（下一轮生效）', async () => {
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source, model_provider_id, thinking_json)
                     VALUES ('def-m', '模型', 'agent-m', '1', 'p', 'm-old', 'custom', ?, '{"mode":"on","effort":"high"}')`).run(provId);
    const mm = (await addMember(wsId, 'def-m', '@m:1')).instanceId;
    const defBefore = getDb()
      .prepare('SELECT model_provider_id, model_name, thinking_json FROM agent_definitions WHERE id = ?')
      .get('def-m') as { model_provider_id: string | null; model_name: string; thinking_json: string | null };
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    const { reconfigureMemberRuntime, reconfigureAllRunningMembers } = await import('../../src/main/agent/runtime-registry');
    vi.mocked(isAgentRunning).mockReturnValue(true);
    vi.mocked(reconfigureMemberRuntime).mockClear();
    vi.mocked(reconfigureAllRunningMembers).mockClear();
    try {
      const other = await createProvider({ name: '别的供应商', baseUrl: 'https://other/v1', apiKey: 'k2' });
      const r = (await executeResourceOp('updateProfile',
        { agent: mm, model: { providerId: other.id, modelName: 'glm-9' } }, wsId, undefined,
        { background: false, callerInstanceId: mm })) as UpdateProfileResult;

      // 定义零写入：模型三字段逐值不变
      const defAfter = getDb()
        .prepare('SELECT model_provider_id, model_name, thinking_json FROM agent_definitions WHERE id = ?')
        .get('def-m') as typeof defBefore;
      expect(defAfter).toEqual(defBefore);
      // 成员配置 = 入参；思维配置留空（跟随模型级，不继承定义的）
      expect(memberModelRow(mm)).toEqual({
        model_provider_id: other.id,
        model_name: 'glm-9',
        thinking_json: null,
      });
      // 自改：即时重配置发起者自己（在跑回合不变，下一轮生效）；不做定义级批量重配置
      expect(vi.mocked(reconfigureMemberRuntime)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(reconfigureMemberRuntime)).toHaveBeenCalledWith(mm);
      expect(vi.mocked(reconfigureAllRunningMembers)).not.toHaveBeenCalled();
      expect(r.effectiveFrom).toBe('next-turn');
      expect(r.stoppedInstances).toBe(0);
      expect(r.model).toEqual({ appliedTo: 'member', instanceId: mm, providerId: other.id, modelName: 'glm-9' });
    } finally {
      vi.mocked(isAgentRunning).mockReturnValue(false);
    }
  });

  it('只带 model、改的是别的成员：目标在线 → 重配置目标成员；不重配置发起者', async () => {
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-t', '目标', 'agent-t', '1', 'p', 'm', 'custom')`).run();
    const tm = (await addMember(wsId, 'def-t', '@t:1')).instanceId;
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    const { reconfigureMemberRuntime } = await import('../../src/main/agent/runtime-registry');
    vi.mocked(reconfigureMemberRuntime).mockClear();
    // 只有目标在线（isAgentRunning 按实例区分）
    vi.mocked(isAgentRunning).mockImplementation((id: string) => id === tm);
    try {
      await executeResourceOp('updateProfile',
        { agent: tm, model: { providerId: provId, modelName: 'glm-9' } }, wsId, undefined,
        { background: false, callerInstanceId: m1 });

      expect(vi.mocked(reconfigureMemberRuntime)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(reconfigureMemberRuntime)).toHaveBeenCalledWith(tm);
      expect(memberModelRow(tm)).toMatchObject({ model_provider_id: provId, model_name: 'glm-9' });
      // 发起者（m1，另一个定义的成员）的模型配置不受影响
      expect(memberModelRow(m1)).toMatchObject({ model_provider_id: null, model_name: null });
    } finally {
      vi.mocked(isAgentRunning).mockReturnValue(false);
    }
  });

  it('只带 model、目标不在线：不触发任何重配置（下次拉起自然读到新配置）', async () => {
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-off', '离线', 'agent-off', '1', 'p', 'm', 'custom')`).run();
    const om = (await addMember(wsId, 'def-off', '@off:1')).instanceId;
    const { reconfigureMemberRuntime } = await import('../../src/main/agent/runtime-registry');
    vi.mocked(reconfigureMemberRuntime).mockClear();

    const r = (await executeResourceOp('updateProfile',
      { agent: om, model: { providerId: provId, modelName: 'glm-9' } }, wsId)) as UpdateProfileResult;

    expect(vi.mocked(reconfigureMemberRuntime)).not.toHaveBeenCalled();
    expect(r.stoppedInstances).toBe(0);
    expect(r.effectiveFrom).toBeUndefined();
    expect(memberModelRow(om)).toMatchObject({ model_provider_id: provId, model_name: 'glm-9' });
  });

  it('带其它字段（插件智能体）：名称照旧写定义；model 不写定义、落成员配置', async () => {
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source, model_provider_id)
                     VALUES ('def-plug', '插件旧名', 'agent-plug', '1', 'p', 'm-plug', 'plugin', ?)`).run(provId);
    const plug = (await addMember(wsId, 'def-plug', '@plug:1')).instanceId;

    await executeResourceOp('updateProfile',
      { agent: plug, name: '插件新名', model: { providerId: provId, modelName: 'glm-6' } }, wsId);

    const row = getDb()
      .prepare('SELECT name, source, model_provider_id, model_name FROM agent_definitions WHERE id = ?')
      .get('def-plug') as { name: string; source: string; model_provider_id: string | null; model_name: string };
    // 其它字段仍写定义、不新增限制（spec §7.3）；model 不写定义
    expect(row).toEqual({ name: '插件新名', source: 'plugin', model_provider_id: provId, model_name: 'm-plug' });
    expect(memberModelRow(plug)).toMatchObject({ model_provider_id: provId, model_name: 'glm-6' });
  });

  it('builtin 只带 model 放行（定义零写入）；带其它字段仍拒', async () => {
    getDb().prepare(`UPDATE agent_definitions SET source = 'builtin' WHERE id = 'def-a'`).run();
    const defBefore = getDb()
      .prepare('SELECT name, system_prompt, model_name, model_provider_id FROM agent_definitions WHERE id = ?')
      .get('def-a') as { name: string; system_prompt: string; model_name: string; model_provider_id: string | null };

    // 只带 model：放行，写的是成员配置
    const r = (await executeResourceOp('updateProfile',
      { agent: m1, model: { providerId: provId, modelName: 'glm-5' } }, wsId)) as UpdateProfileResult;
    expect(memberModelRow(m1)).toMatchObject({ model_provider_id: provId, model_name: 'glm-5' });
    expect(r.model).toMatchObject({ appliedTo: 'member', instanceId: m1 });
    const defAfter = getDb()
      .prepare('SELECT name, system_prompt, model_name, model_provider_id FROM agent_definitions WHERE id = ?')
      .get('def-a') as typeof defBefore;
    expect(defAfter).toEqual(defBefore);

    // model 之外带了别的字段：仍是「预设定义只读」——拒绝理由在 model 校验之前就定了，
    // 不因 model 写得对不对而变（此前 builtin 拒绝在最前，这里保持同序）
    await expect(executeResourceOp('updateProfile',
      { agent: m1, model: { providerId: 'nope', modelName: 'm' }, name: 'x' }, wsId))
      .rejects.toThrow('builtin 预设定义只读');
  });

  it('builtin 不带任何字段：仍拒（放行的只有「只带 model」）', async () => {
    getDb().prepare(`UPDATE agent_definitions SET source = 'builtin' WHERE id = 'def-a'`).run();
    await expect(executeResourceOp('updateProfile', { agent: m1 }, wsId))
      .rejects.toThrow('builtin 预设定义只读');
    expect(memberModelRow(m1)).toMatchObject({ model_provider_id: null, model_name: null });
  });

  it('model 校验失败（供应商不存在）→ 零写入：成员配置与定义都不动', async () => {
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-bad', '坏', 'agent-bad', '1', 'p', 'm', 'custom')`).run();
    const bm = (await addMember(wsId, 'def-bad', '@bad:1')).instanceId;

    await expect(executeResourceOp('updateProfile',
      { agent: bm, name: '不该落下', model: { providerId: 'nope', modelName: 'm' } }, wsId))
      .rejects.toThrow('供应商不存在');

    expect(memberModelRow(bm)).toMatchObject({ model_provider_id: null, model_name: null });
    const row = getDb().prepare('SELECT name FROM agent_definitions WHERE id = ?').get('def-bad') as { name: string };
    expect(row.name).toBe('坏');
  });

  it('builtin 定义拒绝（含指路文案）', async () => {
    // 共享夹具 def-a source 缺省 'custom'——builtin 用例须显式置源（describeAgent 同款手法）
    getDb().prepare(`UPDATE agent_definitions SET source = 'builtin' WHERE id = 'def-a'`).run();
    await expect(executeResourceOp('updateProfile', { agent: m1, name: 'x' }, wsId))
      .rejects.toThrow('builtin 预设定义只读');
  });

  it('model.providerId 不存在 → 友好报错（沿 opCreateAgent 口径）', async () => {
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-q', 'q', 'agent-q', '1', 'p', 'm', 'custom')`).run();
    const qm = (await addMember(wsId, 'def-q', '@q:1')).instanceId;
    await expect(executeResourceOp('updateProfile',
      { agent: qm, model: { providerId: 'nope', modelName: 'm' } }, wsId)).rejects.toThrow('供应商不存在');
  });

  it('deniedTools 整列覆盖；全字段缺省 → no-op 更新（值不变）', async () => {
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-r', 'r', 'agent-r', '1', 'p', 'm', 'custom')`).run();
    const rm = (await addMember(wsId, 'def-r', '@r:1')).instanceId;
    const r = (await executeResourceOp('updateProfile', { agent: rm, deniedTools: ['bash'] }, wsId)) as UpdateProfileResult;
    const row = getDb().prepare('SELECT denied_tools FROM agent_definitions WHERE id = ?').get('def-r') as { denied_tools: string };
    expect(JSON.parse(row.denied_tools)).toEqual(['bash']);
    expect(r.definition.deniedTools).toEqual(['bash']);
    // 全字段缺省：仅 agent 入参 → no-op（undefined=不改，原值保留）
    const noop = (await executeResourceOp('updateProfile', { agent: rm }, wsId)) as UpdateProfileResult;
    expect(noop.definition.name).toBe('r');
    expect(noop.definition.deniedTools).toEqual(['bash']);
    const after = getDb().prepare('SELECT name, denied_tools FROM agent_definitions WHERE id = ?').get('def-r') as { name: string; denied_tools: string };
    expect(after).toMatchObject({ name: 'r', denied_tools: JSON.stringify(['bash']) });
  });

  it('自改（caller 是该 def 的运行成员）：即时池内重配置 + next-turn（绝不 mid-call 杀自己）', async () => {
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-self', '自改', 'agent-self', '1', 'p', 'm', 'custom')`).run();
    const sm = (await addMember(wsId, 'def-self', '@self:1')).instanceId;
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    const { stopAgentRuntime, reconfigureMemberRuntime } = await import('../../src/main/agent/runtime-registry');
    vi.mocked(isAgentRunning).mockReturnValue(true);
    vi.mocked(stopAgentRuntime).mockClear();
    vi.mocked(reconfigureMemberRuntime).mockClear();
    const r = (await executeResourceOp('updateProfile',
      { agent: sm, name: '换名' }, wsId, undefined, { background: false, callerInstanceId: sm })) as UpdateProfileResult;
    expect(r.stoppedInstances).toBe(0);
    expect(r.effectiveFrom).toBe('next-turn');
    expect(vi.mocked(reconfigureMemberRuntime)).toHaveBeenCalledWith(sm);
    expect(vi.mocked(stopAgentRuntime)).not.toHaveBeenCalled();
    vi.mocked(isAgentRunning).mockReturnValue(false);
  });

  it('成功路径正值路径：目标定义有运行成员且 caller 缺席 → 重配置不停机、计数返回', async () => {
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-stop-p', '停机', 'agent-stop-p', '1', 'p', 'm', 'custom')`).run();
    const sm = (await addMember(wsId, 'def-stop-p', '@stopp:1')).instanceId;
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    const { stopAgentRuntime, reconfigureMemberRuntime } = await import('../../src/main/agent/runtime-registry');
    vi.mocked(isAgentRunning).mockReturnValue(true);
    vi.mocked(stopAgentRuntime).mockClear();
    vi.mocked(reconfigureMemberRuntime).mockClear();
    try {
      const r = (await executeResourceOp('updateProfile',
        { agent: sm, name: '新名' }, wsId, undefined, { background: false })) as UpdateProfileResult;
      expect(r.stoppedInstances).toBeGreaterThanOrEqual(1);
      // definition 分支走 reconfigureRunningInstancesByDefinition（定义级配置变更
      // ——池内重配置、不再停机）
      expect(vi.mocked(reconfigureMemberRuntime)).toHaveBeenCalledWith(sm);
      expect(vi.mocked(stopAgentRuntime)).not.toHaveBeenCalled();
    } finally {
      vi.mocked(isAgentRunning).mockReturnValue(false);
    }
  });

  it('改他人 def（caller 非该 def 成员）：重配置语义不变——其它运行成员照常池内重配置', async () => {
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES ('def-other', '他人', 'agent-other', '1', 'p', 'm', 'custom')`).run();
    const om = (await addMember(wsId, 'def-other', '@other:1')).instanceId;
    const { isAgentRunning } = await import('../../src/main/agent/runtime-status');
    const { stopAgentRuntime, reconfigureMemberRuntime } = await import('../../src/main/agent/runtime-registry');
    vi.mocked(isAgentRunning).mockReturnValue(true);
    vi.mocked(stopAgentRuntime).mockClear();
    vi.mocked(reconfigureMemberRuntime).mockClear();
    // caller = m1（def-a 成员，与 def-other 无关）→ om 不豁免
    const r = (await executeResourceOp('updateProfile',
      { agent: om, name: 'x' }, wsId, undefined, { background: false, callerInstanceId: m1 })) as UpdateProfileResult;
    expect(r.stoppedInstances).toBe(1);
    expect(r.effectiveFrom).toBeUndefined();
    expect(vi.mocked(reconfigureMemberRuntime)).toHaveBeenCalledWith(om);
    expect(vi.mocked(stopAgentRuntime)).not.toHaveBeenCalled();
    vi.mocked(isAgentRunning).mockReturnValue(false);
  });
});

// ─── updateProfile 的确认载荷：目标与字段行说准影响面（spec 2026-12-15 §7.3）──────────
// model 落的是**成员配置**（不动定义）。卡片此前恒写「定义（全部工作空间生效）」——只带 model
// 时把影响面说大了，builtin 只带 model 这条放行路径看着像在改预设定义，混合调用也分不清
// 哪个字段改定义、哪个改成员。
describe('updateProfile 确认载荷（buildConfirmPayload）', () => {
  /** 造一个成员并返回 { instanceId, defId }；定义名即成员名（addMember 取定义的 name） */
  async function seedProfileMember(defId: string, source: 'custom' | 'builtin' = 'custom'): Promise<{ instanceId: string; defId: string; name: string }> {
    const name = `成员-${defId}`;
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source)
                     VALUES (?, ?, ?, '1', 'p', 'm', ?)`).run(defId, name, defId, source);
    const instanceId = (await addMember(wsId, defId, `@${defId}:1`)).instanceId;
    return { instanceId, defId, name };
  }

  it('只带 model → 目标是成员（kind=member，带工作空间名）；model 行只写模型', async () => {
    const m = await seedProfileMember('def-cm-only');

    const p = buildConfirmPayload('updateProfile', { agent: m.instanceId, model: { providerId: provId, modelName: 'glm-5' } }, wsId)!;

    expect(p.diff.target).toEqual({ kind: 'member', name: m.name, workspaceName: '测试空间' });
    expect(p.diff.scope).toBeUndefined();
    expect(p.diff.fieldChanges).toEqual([{ field: 'model', after: `${provId} / glm-5` }]);
  });

  it('builtin 只带 model → 目标同样是成员（卡片不再说在改预设定义）', async () => {
    const m = await seedProfileMember('def-cm-builtin', 'builtin');

    const p = buildConfirmPayload('updateProfile', { agent: m.instanceId, model: { providerId: provId, modelName: 'glm-5' } }, wsId)!;

    expect(p.diff.target).toMatchObject({ kind: 'member', name: m.name });
  });

  it('混合（名称 + model）→ 目标仍是定义；model 行标「仅本工作空间该成员，不动定义」', async () => {
    const m = await seedProfileMember('def-cm-mixed');

    const p = buildConfirmPayload('updateProfile', { agent: m.instanceId, name: '新名', model: { providerId: provId, modelName: 'glm-5' } }, wsId)!;

    expect(p.diff.target).toEqual({ kind: 'definition', name: m.name, workspaceName: '测试空间' });
    expect(p.diff.fieldChanges).toEqual([
      { field: 'name', after: '新名' },
      { field: 'model', after: `${provId} / glm-5（仅本工作空间该成员，不动定义）` },
    ]);
  });

  it('五个定义级字段单独出现都算「带定义级字段」：目标 = 定义', async () => {
    const m = await seedProfileMember('def-cm-each');
    const cases: Array<Record<string, unknown>> = [
      { description: 'd' },
      { systemPrompt: 'p' },
      { iconEmoji: '🤖' },
      { deniedTools: ['bash'] },
    ];
    for (const extra of cases) {
      const p = buildConfirmPayload('updateProfile', { agent: m.instanceId, model: { providerId: provId, modelName: 'glm-5' }, ...extra }, wsId)!;
      expect(p.diff.target, JSON.stringify(extra)).toMatchObject({ kind: 'definition' });
      expect(p.diff.fieldChanges?.find((fc) => fc.field === 'model')?.after).toBe(`${provId} / glm-5（仅本工作空间该成员，不动定义）`);
    }
  });

  it('定义级字段键在但形状不对（执行时会被拒）→ 目标仍按定义算：宁可把影响面说大', async () => {
    const m = await seedProfileMember('def-cm-bad');

    const p = buildConfirmPayload('updateProfile', { agent: m.instanceId, name: 123, model: { providerId: provId, modelName: 'glm-5' } }, wsId)!;

    expect(p.diff.target).toMatchObject({ kind: 'definition' });
  });

  it('目标规则与 opUpdateProfile 的写入规则同源：卡片说是「成员目标」的那次调用，定义零写入', async () => {
    const m = await seedProfileMember('def-cm-tie');
    const args = { agent: m.instanceId, model: { providerId: provId, modelName: 'glm-5' } };
    const defBefore = getDb().prepare('SELECT name, model_name FROM agent_definitions WHERE id = ?').get(m.defId);
    expect(buildConfirmPayload('updateProfile', args, wsId)!.diff.target.kind).toBe('member');

    await executeResourceOp('updateProfile', args, wsId);

    expect(getDb().prepare('SELECT name, model_name FROM agent_definitions WHERE id = ?').get(m.defId)).toEqual(defBefore);
    expect(getDb()
      .prepare('SELECT model_name FROM workspace_agent_members WHERE instance_id = ?')
      .get(m.instanceId)).toEqual({ model_name: 'glm-5' });
  });

  it('载荷类型不变：target.kind 仍是既有四态之一（渲染层按 member 画「成员 @ 工作空间」）', async () => {
    const m = await seedProfileMember('def-cm-type');
    const p: Omit<AgentOpConfirmPayload, 'requestId' | 'expiresAt'> | null = buildConfirmPayload('updateProfile', { agent: m.instanceId, model: { providerId: provId, modelName: 'glm-5' } }, wsId);
    expect(p?.diff.target.kind).toBe('member');
  });
});

describe('updateSkill', () => {
  const seedCustom = (slug: string): void => {
    const dir = path.join(getSkillsDir(), slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: 旧名\ndescription: 旧\n---\n旧正文');
    fs.writeFileSync(path.join(dir, '.sha256'), 'deadbeef'); // custom 源标记
  };

  it('custom 源全量替换：SKILL.md/references/.sha256 全部换新', async () => {
    seedCustom('my-skill');
    const r = (await executeResourceOp('updateSkill', {
      slug: 'my-skill',
      skillMd: '---\nname: 新名\ndescription: 新\n---\n新正文',
      references: [{ path: 'refs/a.md', content: 'A' }],
    }, wsId)) as { name: string; refCount: number };
    expect(r.name).toBe('新名');
    expect(r.refCount).toBe(1);
    expect(fs.readFileSync(path.join(getSkillsDir(), 'my-skill', 'refs', 'a.md'), 'utf-8')).toBe('A');
    const hash = fs.readFileSync(path.join(getSkillsDir(), 'my-skill', '.sha256'), 'utf-8');
    expect(hash).not.toBe('deadbeef');
    // SKILL.md 换新（全量替换不是追加）
    expect(fs.readFileSync(path.join(getSkillsDir(), 'my-skill', 'SKILL.md'), 'utf-8')).toContain('新正文');
    // listInstalled 仍识别 custom 源（.sha256 重算后不丢标记）
    const installed = listInstalled().find((s) => s.slug === 'my-skill');
    expect(installed?.source).toBe('custom');
    expect(installed?.name).toBe('新名');
  });

  it('references 越界拒绝且零落盘（Review Focus ④）', async () => {
    seedCustom('my-skill');
    await expect(executeResourceOp('updateSkill', {
      slug: 'my-skill', skillMd: '---\nname: n\ndescription: d\n---\nb',
      references: [{ path: '../escape.md', content: 'x' }],
    }, wsId)).rejects.toThrow('越界');
    expect(fs.existsSync(path.join(getSkillsDir(), 'escape.md'))).toBe(false);
    // 旧内容原样保留（不是先删后炸）
    expect(fs.readFileSync(path.join(getSkillsDir(), 'my-skill', 'SKILL.md'), 'utf-8')).toContain('旧正文');
    // 旧 .sha256 标记原样保留
    expect(fs.readFileSync(path.join(getSkillsDir(), 'my-skill', '.sha256'), 'utf-8')).toBe('deadbeef');
  });

  it('slug 不存在 → 指路 create_skill', async () => {
    await expect(executeResourceOp('updateSkill',
      { slug: 'ghost', skillMd: '---\nname: n\ndescription: d\n---\nb' }, wsId))
      .rejects.toThrow('create_skill');
  });

  it('非 custom 源（无 .sha256 标记）拒绝并引导 UI', async () => {
    const dir = path.join(getSkillsDir(), 'builtin-like');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: b\ndescription: d\n---\nb');
    await expect(executeResourceOp('updateSkill',
      { slug: 'builtin-like', skillMd: '---\nname: n\ndescription: d\n---\nb' }, wsId))
      .rejects.toThrow('资源库');
  });

  it('frontmatter 缺 description 拒绝（与 createSkill 同链校验）', async () => {
    seedCustom('my-skill');
    await expect(executeResourceOp('updateSkill',
      { slug: 'my-skill', skillMd: '---\nname: 只有名\n---\nb' }, wsId))
      .rejects.toThrow('description');
    // 校验失败零落盘——旧内容原样
    expect(fs.readFileSync(path.join(getSkillsDir(), 'my-skill', 'SKILL.md'), 'utf-8')).toContain('旧正文');
  });

  it('agentsUsingIt：引用该 skill 的成员行计数', async () => {
    seedCustom('shared-skill');
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source, default_skills)
                     VALUES ('def-s', 's', 'agent-s', '1', 'p', 'm', 'custom', ?)`).run(JSON.stringify([{ kind: 'skill', ref: 'shared-skill' }]));
    await addMember(wsId, 'def-s', '@s:1');
    const r = (await executeResourceOp('updateSkill',
      { slug: 'shared-skill', skillMd: '---\nname: n\ndescription: d\n---\nb' }, wsId)) as { agentsUsingIt: number; needsRestart: boolean };
    expect(r.agentsUsingIt).toBeGreaterThanOrEqual(1);
    expect(r.needsRestart).toBe(true);
  });

  it('agentsUsingIt：成员 delta add 行也计数；无引用时 needsRestart=false', async () => {
    seedCustom('lone-skill');
    getDb().prepare(
      `INSERT INTO agent_assignment_capabilities (assignment_id, capability_type, mode, ref) VALUES (?, 'skill', 'add', 'lone-skill')`,
    ).run(m1);
    const r = (await executeResourceOp('updateSkill',
      { slug: 'lone-skill', skillMd: '---\nname: n\ndescription: d\n---\nb' }, wsId)) as { agentsUsingIt: number; needsRestart: boolean };
    expect(r.agentsUsingIt).toBeGreaterThanOrEqual(1);
    expect(r.needsRestart).toBe(true);
    // 无任何引用：needsRestart=false
    seedCustom('quiet-skill');
    const q = (await executeResourceOp('updateSkill',
      { slug: 'quiet-skill', skillMd: '---\nname: n\ndescription: d\n---\nb' }, wsId)) as { agentsUsingIt: number; needsRestart: boolean };
    expect(q.agentsUsingIt).toBe(0);
    expect(q.needsRestart).toBe(false);
  });

  it('references 省略 → 附属文件原样保留，SKILL.md 换新（undefined=不改，对齐工具描述）', async () => {
    seedCustom('keep-skill');
    fs.mkdirSync(path.join(getSkillsDir(), 'keep-skill', 'refs'), { recursive: true });
    fs.writeFileSync(path.join(getSkillsDir(), 'keep-skill', 'refs', 'a.md'), '旧模板');
    const r = (await executeResourceOp('updateSkill',
      { slug: 'keep-skill', skillMd: '---\nname: 换名\ndescription: 换\n---\n新正文' }, wsId)) as { refCount: number; name: string };
    // 附属文件原样保留（危险默认回归锁：修错别字不得毁 references）
    expect(fs.readFileSync(path.join(getSkillsDir(), 'keep-skill', 'refs', 'a.md'), 'utf-8')).toBe('旧模板');
    // SKILL.md 换新 + .sha256 重算
    expect(fs.readFileSync(path.join(getSkillsDir(), 'keep-skill', 'SKILL.md'), 'utf-8')).toContain('新正文');
    expect(fs.readFileSync(path.join(getSkillsDir(), 'keep-skill', '.sha256'), 'utf-8')).not.toBe('deadbeef');
    // refCount = 实际保留的附属文件数（诚实反映现状）
    expect(r.refCount).toBe(1);
    expect(r.name).toBe('换名');
  });

  it('references 显式 [] → 有意清空附属文件', async () => {
    seedCustom('clear-skill');
    fs.mkdirSync(path.join(getSkillsDir(), 'clear-skill', 'refs'), { recursive: true });
    fs.writeFileSync(path.join(getSkillsDir(), 'clear-skill', 'refs', 'a.md'), '旧模板');
    const r = (await executeResourceOp('updateSkill',
      { slug: 'clear-skill', skillMd: '---\nname: n\ndescription: d\n---\nb', references: [] }, wsId)) as { refCount: number };
    expect(fs.existsSync(path.join(getSkillsDir(), 'clear-skill', 'refs'))).toBe(false);
    expect(r.refCount).toBe(0);
  });

  it('references 非数组（字符串等形状歪输入）→ 形状错误 + 零落盘（绝不静默清空附属文件）', async () => {
    seedCustom('shape-skill');
    fs.mkdirSync(path.join(getSkillsDir(), 'shape-skill', 'refs'), { recursive: true });
    fs.writeFileSync(path.join(getSkillsDir(), 'shape-skill', 'refs', 'a.md'), '旧模板');
    await expect(executeResourceOp('updateSkill', {
      slug: 'shape-skill',
      skillMd: '---\nname: n\ndescription: d\n---\nb',
      references: '见附文件',
    }, wsId)).rejects.toThrow('references 必须为数组');
    // 既有附属文件与 SKILL.md / .sha256 原样（零落盘）
    expect(fs.readFileSync(path.join(getSkillsDir(), 'shape-skill', 'refs', 'a.md'), 'utf-8')).toBe('旧模板');
    expect(fs.readFileSync(path.join(getSkillsDir(), 'shape-skill', 'SKILL.md'), 'utf-8')).toContain('旧正文');
    expect(fs.readFileSync(path.join(getSkillsDir(), 'shape-skill', '.sha256'), 'utf-8')).toBe('deadbeef');
  });

  it('agentsUsingIt 子串防误报：LIKE 初筛命中 "kind":"skill" 字面量 / "my-skill" 子串时精确解析须排除（T7 回归锁）', async () => {
    // def 引用 my-skill（JSON 含 `"kind":"skill"` 字面量与 `"my-skill"` 子串）；
    // 更新一个恰好名为 skill 的不同技能——LIKE `%"skill"%` 初筛必命中该行，
    // JS 精确解析复核必须排除（ref !== 'skill'），agentsUsingIt === 0
    seedCustom('skill');
    getDb().prepare(`INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, source, default_skills)
                     VALUES ('def-sub', 's', 'agent-sub', '1', 'p', 'm', 'custom', ?)`).run(JSON.stringify([{ kind: 'skill', ref: 'my-skill' }]));
    await addMember(wsId, 'def-sub', '@sub:1');
    const r = (await executeResourceOp('updateSkill',
      { slug: 'skill', skillMd: '---\nname: n\ndescription: d\n---\nb' }, wsId)) as { agentsUsingIt: number; needsRestart: boolean };
    expect(r.agentsUsingIt).toBe(0);
    expect(r.needsRestart).toBe(false);
  });
});

// ─── installSkill（技能包安装通道设计 2026-12-22 §6.4）──────────────────────────────
// 三阶段：卡前（prepareInstallSkill：形状先验 → 取归档 → 扫描 + 撞名校验 → 归档暂存到 tmp）
// → 确认卡（桥建卡，载荷读暂存里的 plans / overwrite / unchanged）→ 用户同意后落盘
//（opInstallSkill）。op 可独立调用：没有暂存时自己走一遍卡前阶段，单测直接调
// executeResourceOp 不经桥也走得通。识别 / 校验 / 落盘的语义由 tests/skill/archive-install.test.ts
// 锁，这里锁「安装入口」这一层。
describe('installSkill', () => {
  const REPO_URL = 'https://github.com/obra/skills';
  /** 缺省暂存目录 = <AP_USER_DATA_DIR>/tmp（resolveTmpDir） */
  const tmpDir = path.join(tmpRoot, 'tmp');
  const skillMd = (slug: string, body: string): string =>
    `---\nname: ${slug}\ndescription: 技能包\n---\n\n${body}\n`;
  const categoryRow = (slug: string): { category: string } | undefined =>
    getDb()
      .prepare("SELECT category FROM skill_categories WHERE source = 'custom' AND slug = ?")
      .get(slug) as { category: string } | undefined;

  /** 仓库形态的归档（repo 规则：恒剥顶层 repo-main/） */
  function repoArchive(slug: string, body = 'v1'): Buffer {
    const zip = new AdmZip();
    zip.addFile(`repo-main/skills/${slug}/SKILL.md`, Buffer.from(skillMd(slug, body), 'utf-8'));
    return zip.toBuffer();
  }
  /** zip 文件形态的归档（zip 规则：<slug>/ 直接含 SKILL.md → 不剥，slug = 目录名） */
  function zipArchive(slug: string, body = 'v1'): Buffer {
    const zip = new AdmZip();
    zip.addFile(`${slug}/SKILL.md`, Buffer.from(skillMd(slug, body), 'utf-8'));
    return zip.toBuffer();
  }
  /** 往磁盘写一个 zip 文件并返回它的绝对路径（zipPath 用例用；同一路径可再写换内容） */
  function writeZipFile(file: string, slug: string, body = 'v1'): string {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, zipArchive(slug, body));
    return file;
  }
  /** 暂存目录里的 skill-install-* 文件名（升序） */
  const installArchives = (): string[] =>
    fs.existsSync(tmpDir)
      ? fs.readdirSync(tmpDir).filter((f) => f.startsWith('skill-install-')).sort()
      : [];

  /** fetchZip 替身：记下去下载的地址，回给定的归档 */
  function fetchReturning(buffer: Buffer): { fetchZip: (url: string) => Promise<Buffer>; received: string[]; calls: () => number } {
    const received: string[] = [];
    const fetchZip = vi.fn(async (url: string): Promise<Buffer> => {
      received.push(url);
      return buffer;
    });
    return { fetchZip, received, calls: () => fetchZip.mock.calls.length };
  }

  // 测试不得触真实网络：本组把全局 fetch 换成一碰就抛的桩。url 用例一律经 deps.fetchZip 注入
  // 归档；直接调 executeResourceOp（没有注入口）的用例走本地 zip。实现若意外走了真实下载，
  // 这里立刻红，而不是悄悄去连 GitHub。
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn((): Promise<void> => {
        throw new Error('测试不得触真实网络');
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('形状先验：都给 / 都不给 / 非字符串 → 中文错误并列出期望形状与实际收到的键；不下载、不落临时文件', async () => {
    const { fetchZip, calls } = fetchReturning(repoArchive('never-installed'));
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{}, /url 与 zipPath 须提供其中一个.*实际收到的键: \[\(空\)\]/],
      [{ url: REPO_URL, zipPath: 'a.zip' }, /url 与 zipPath 只能提供一个.*实际收到的键: \[url, zipPath\]/],
      [{ url: 42, category: 'x' }, /url 必须为字符串.*实际收到的键: \[url, category\]/],
      [{ zipPath: ['/a.zip'] }, /zipPath 必须为字符串.*实际收到的键: \[zipPath\]/],
      // 载荷被包进别的键（create_skill 实证过的形状）：把真正收到的键列出来
      [{ _raw: { url: REPO_URL } }, /url 与 zipPath 须提供其中一个.*实际收到的键: \[_raw\]/],
    ];
    for (const [args, expected] of cases) {
      await expect(prepareInstallSkill(args, wsId, { fetchZip, tmpDir }), JSON.stringify(args)).rejects.toThrow(expected);
    }
    expect(calls()).toBe(0);
    expect(installArchives()).toEqual([]);
    // op 直接调（不经桥）走同一套先验
    await expect(executeResourceOp('installSkill', { url: REPO_URL, zipPath: 'a.zip' }, wsId)).rejects.toThrow(/只能提供一个/);
    expect(calls()).toBe(0);
  });

  it('空白串与 null 视同没给：url 是空白、zipPath 有值 → 按 zipPath 走', async () => {
    const zipFile = writeZipFile(path.join(tmpRoot, 'blank.zip'), 'blank-skill');
    const { fetchZip, calls } = fetchReturning(repoArchive('x'));
    const prep = await prepareInstallSkill({ url: '   ', zipPath: zipFile, category: null }, wsId, { fetchZip, tmpDir });
    expect(prep.source).toBe(zipFile);
    expect(prep.plans.map((p) => p.slug)).toEqual(['blank-skill']);
    expect(calls()).toBe(0);
  });

  it('url 非白名单 host / 非 https / 缺 owner-repo → 中文错误拒绝，不下载', async () => {
    const { fetchZip, calls } = fetchReturning(repoArchive('x'));
    await expect(prepareInstallSkill({ url: 'https://gitee.com/octo/skills' }, wsId, { fetchZip, tmpDir })).rejects.toThrow('暂不支持 gitee.com');
    await expect(prepareInstallSkill({ url: 'http://github.com/octo/skills' }, wsId, { fetchZip, tmpDir })).rejects.toThrow('https://');
    await expect(prepareInstallSkill({ url: 'https://github.com/octo' }, wsId, { fetchZip, tmpDir })).rejects.toThrow('需含');
    expect(calls()).toBe(0);
    expect(installArchives()).toEqual([]);
  });

  it('url 三种形态：下载地址、标签与来源规则都取自地址解析（仓库 / archive 直链 → repo；Release 资产 → zip）', async () => {
    const release = 'https://github.com/obra/skills/releases/download/v8/ppt-master-skill-v8.0.0.zip';
    const cases = [
      { url: REPO_URL, download: 'https://codeload.github.com/obra/skills/zip/HEAD', label: 'skills', origin: 'repo' },
      { url: 'https://github.com/obra/skills/archive/HEAD.zip', download: 'https://github.com/obra/skills/archive/HEAD.zip', label: 'skills', origin: 'repo' },
      { url: release, download: release, label: 'ppt-master-skill-v8.0.0', origin: 'zip' },
    ];
    for (const c of cases) {
      const { fetchZip, received } = fetchReturning(repoArchive('shape-skill'));
      const prep = await prepareInstallSkill({ url: c.url }, wsId, { fetchZip, tmpDir });
      expect(received, c.url).toEqual([c.download]);
      expect(prep, c.url).toMatchObject({ source: c.url, label: c.label, origin: c.origin });
      fs.rmSync(prep.archivePath, { force: true });
    }
  });

  // 修复环 R27①（2026-12-22 评审）：本文件其余 url 用例都注入了 fetchZip，`?? fetchSkillArchive` 右侧的
  // 生产分支原先一次都没跑过。这条不注入，只把网络这一跳换成桩（真实 Response + ReadableStream 体），
  // 下载实现照跑——证明生产的默认下载分支真的接得到
  it('默认下载分支：不注入 fetchZip → 走生产的 fetchSkillArchive（fetch 桩回 ReadableStream 体），不触真实网络', async () => {
    const buffer = repoArchive('downloaded-skill');
    const half = Math.floor(buffer.length / 2);
    const fetchStub = vi.fn((_url: string, _init?: { signal?: AbortSignal }) =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              // 分两块吐——下载实现要按流累计
              controller.enqueue(new Uint8Array(buffer.subarray(0, half)));
              controller.enqueue(new Uint8Array(buffer.subarray(half)));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-length': String(buffer.length) } },
        ),
      ),
    );
    // 顶掉本组「fetch 一碰就抛」的护栏（afterEach 的 unstubAllGlobals 照常还原）——仍然零真实网络
    vi.stubGlobal('fetch', fetchStub);

    const prep = await prepareInstallSkill({ url: REPO_URL }, wsId, { tmpDir });

    // 下载的是地址解析出的归档地址，带 abort signal（停滞 / 总时长 / 超限靠它中断）
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(fetchStub.mock.calls[0]![0]).toBe('https://codeload.github.com/obra/skills/zip/HEAD');
    expect(fetchStub.mock.calls[0]![1]).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));
    // 流式累计后的字节原样进暂存，扫描结果来自这一份
    expect(prep.plans.map((p) => p.slug)).toEqual(['downloaded-skill']);
    expect(fs.readFileSync(prep.archivePath).equals(buffer)).toBe(true);
  });

  it('zipPath：相对路径按调用方工作空间的目录解析；工作空间不存在 → 拒绝（不落到进程当前目录）', async () => {
    const wsDir = path.join(tmpRoot, 'ws-dir');
    writeZipFile(path.join(wsDir, 'pkg.zip'), 'rel-skill');
    getDb()
      .prepare(
        `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
         VALUES ('ws-rel', '相对路径空间', '', ?, 0, '@owner:s', '📁')`,
      )
      .run(wsDir);
    const { fetchZip, calls } = fetchReturning(repoArchive('x'));

    const prep = await prepareInstallSkill({ zipPath: 'pkg.zip' }, 'ws-rel', { fetchZip, tmpDir });
    expect(prep.source).toBe(path.join(wsDir, 'pkg.zip'));
    expect(prep).toMatchObject({ label: 'pkg', origin: 'zip' });
    expect(prep.plans.map((p) => p.slug)).toEqual(['rel-skill']);
    fs.rmSync(prep.archivePath, { force: true });

    await expect(prepareInstallSkill({ zipPath: 'pkg.zip' }, 'ws-missing', { fetchZip, tmpDir })).rejects.toThrow(/工作空间.*ws-missing/);
    // 绝对路径不需要工作空间
    const abs = await prepareInstallSkill({ zipPath: path.join(wsDir, 'pkg.zip') }, 'ws-missing', { fetchZip, tmpDir });
    expect(abs.plans.map((p) => p.slug)).toEqual(['rel-skill']);
    expect(abs.source).toBe(path.join(wsDir, 'pkg.zip'));
    fs.rmSync(abs.archivePath, { force: true });
    expect(calls()).toBe(0);
    expect(installArchives()).toEqual([]);
  });

  it('zipPath：不存在 / 目录 / 非 .zip / 超过上限 → 逐项中文错误，不落临时文件', async () => {
    const base = path.join(tmpRoot, 'zips');
    fs.mkdirSync(path.join(base, 'folder.zip'), { recursive: true });
    fs.writeFileSync(path.join(base, 'plain.txt'), '这不是压缩包');
    const big = path.join(base, 'big.zip');
    fs.writeFileSync(big, '');
    fs.truncateSync(big, MAX_SKILL_ARCHIVE_BYTES + 1); // 稀疏文件：只占 inode，不占盘
    try {
      const run = (name: string): Promise<InstallPrep> =>
        prepareInstallSkill({ zipPath: path.join(base, name) }, wsId, { tmpDir });
      await expect(run('nope.zip')).rejects.toThrow('zip 文件不存在');
      await expect(run('folder.zip')).rejects.toThrow('普通文件');
      await expect(run('plain.txt')).rejects.toThrow('zipPath 必须是 .zip 文件');
      // 体积上限在 zipPath 这一层就拒（不先把 100MB 读进内存再由安装核拒）——认 zipPath 自己的那句文案
      await expect(run('big.zip')).rejects.toThrow('zip 文件超过大小上限');
      expect(installArchives()).toEqual([]);
    } finally {
      fs.rmSync(big, { force: true });
    }
  });

  // AGENTS.md 陷阱表「electron 的测试护栏不重定向 HOME」：os.homedir() 在 POSIX 上现读 $HOME，
  // 这组在测试内把 HOME 指到临时目录（beforeAll 记原值并设、afterAll 还原并删）；没能重定向时
  // 逐条 skip——绝不在真实家目录上跑。
  describe('zipPath 的 ~ 按家目录展开', () => {
    const realHome = process.env.HOME;
    let fakeHome = '';
    let redirected = false;

    beforeAll(() => {
      fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-install-home-'));
      process.env.HOME = fakeHome;
      redirected = os.homedir() === fakeHome;
    });
    afterAll(() => {
      process.env.HOME = realHome;
      fs.rmSync(fakeHome, { recursive: true, force: true });
    });

    it('~/… 与单独的 ~ 都按 os.homedir() 展开', async (ctx) => {
      if (!redirected) ctx.skip();
      const zipFile = writeZipFile(path.join(fakeHome, 'downloads', 'home-skill.zip'), 'home-skill');
      const prep = await prepareInstallSkill({ zipPath: '~/downloads/home-skill.zip' }, wsId, { tmpDir });
      // 展开到的是重定向后的家目录（os.homedir() 现读 $HOME）
      expect(prep.source).toBe(zipFile);
      expect(prep.source.startsWith(fakeHome + path.sep)).toBe(true);
      expect(prep.plans.map((p) => p.slug)).toEqual(['home-skill']);
    });

    it('~user/… 不展开（不是家目录的写法），照普通路径解析——不存在就报不存在', async (ctx) => {
      if (!redirected) ctx.skip();
      await expect(prepareInstallSkill({ zipPath: '~nobody/x.zip' }, wsId, { tmpDir })).rejects.toThrow('zip 文件不存在');
    });

    // 终审修复波 E1（台账 L159 / M1）：判「给了」用 trim、交出去的却是原文——模型给的参数带首尾空白是常态，
    // ' ~/Downloads/x.zip ' 此前报「zip 文件不存在」
    it('首尾空白不参与：zipPath 按 trim 后的串解析（绝对路径与 ~ 写法），卡上的来源行也是 trim 后的', async (ctx) => {
      if (!redirected) ctx.skip();
      const zipFile = writeZipFile(path.join(fakeHome, 'downloads', 'padded-skill.zip'), 'padded-skill');
      const home = await prepareInstallSkill({ zipPath: '  ~/downloads/padded-skill.zip \t' }, wsId, { tmpDir });
      expect(home.source).toBe(zipFile);
      expect(home.plans.map((p) => p.slug)).toEqual(['padded-skill']);
      fs.rmSync(home.archivePath, { force: true });
      // 纯空白仍视同没给（与 undefined / null 同义），不当成路径
      await expect(prepareInstallSkill({ zipPath: '   ' }, wsId, { tmpDir })).rejects.toThrow(/须提供其中一个/);
    });
  });

  it('首尾空白不参与：绝对路径与 url 都按 trim 后的串解析；url 的来源行是 trim 后的地址', async () => {
    const file = writeZipFile(path.join(tmpRoot, 'padded.zip'), 'padded-skill');
    const { fetchZip, received } = fetchReturning(repoArchive('padded-skill'));
    const zip = await prepareInstallSkill({ zipPath: `  ${file}  ` }, wsId, { tmpDir });
    expect(zip.source).toBe(file);
    expect(zip.plans.map((p) => p.slug)).toEqual(['padded-skill']);
    fs.rmSync(zip.archivePath, { force: true });
    // url 此前靠 new URL 的解析器兜着（WHATWG 剥首尾空白）；现在显式 trim，下载地址与来源行都不带空白
    const url = await prepareInstallSkill({ url: '  https://github.com/obra/skills \n' }, wsId, { fetchZip, tmpDir });
    expect(received).toEqual(['https://codeload.github.com/obra/skills/zip/HEAD']);
    expect(url.source).toBe('https://github.com/obra/skills');
    fs.rmSync(url.archivePath, { force: true });
  });

  it('prepare：下载 → 扫描 → 校验 → 归档落 tmp；返回 plans / overwrite / unchanged', async () => {
    const buffer = repoArchive('ppt-master', 'v1');
    const { fetchZip, received } = fetchReturning(buffer);
    const prep = await prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip, tmpDir });
    // 下载的是地址解析出的归档地址；标签 / 来源是 repo 规则
    expect(received).toEqual(['https://codeload.github.com/obra/skills/zip/HEAD']);
    expect(prep).toMatchObject({ source: REPO_URL, label: 'skills', origin: 'repo' });
    expect(prep.plans.map((p) => p.slug)).toEqual(['ppt-master']);
    // 全新技能：既不覆盖也不跳过
    expect(prep.overwrite).toEqual([]);
    expect(prep.unchanged).toEqual([]);
    // 归档原样暂存在 tmp（安装时读回的就是这一份）
    expect(installArchives()).toHaveLength(1);
    expect(prep.archivePath).toBe(path.join(tmpDir, installArchives()[0]!));
    expect(fs.readFileSync(prep.archivePath).equals(buffer)).toBe(true);

    // 装上 v1 之后：同内容 → unchanged；新内容 → overwrite；别的技能 → 两边都不在
    const installed = await executeResourceOp('installSkill', { url: REPO_URL }, wsId, undefined, { background: false, installPrep: prep });
    expect((installed as InstallSkillResult).imported.map((s) => s.outcome)).toEqual(['installed']);

    const same = await prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip: fetchReturning(repoArchive('ppt-master', 'v1')).fetchZip, tmpDir });
    expect(same.unchanged).toEqual(['ppt-master']);
    expect(same.overwrite).toEqual([]);
    const next = await prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip: fetchReturning(repoArchive('ppt-master', 'v2')).fetchZip, tmpDir });
    expect(next.overwrite).toEqual(['ppt-master']);
    expect(next.unchanged).toEqual([]);
    const other = await prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip: fetchReturning(repoArchive('brand-new')).fetchZip, tmpDir });
    expect(other.overwrite).toEqual([]);
    expect(other.unchanged).toEqual([]);

    // 目录在而 .sha256 不在（手工拷进技能目录的）：安装核会把它换掉，卡片也要说「将覆盖」——宁可说大
    const manual = path.join(getSkillsDir(), 'hand-copied');
    fs.mkdirSync(manual, { recursive: true });
    fs.writeFileSync(path.join(manual, 'SKILL.md'), skillMd('hand-copied', '手工'));
    const overManual = await prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip: fetchReturning(repoArchive('hand-copied')).fetchZip, tmpDir });
    expect(overManual.overwrite).toEqual(['hand-copied']);
  });

  it('category：留空 / 空串 / 纯空白 / null 都视同没填（装完不写分类行）；显式分类 trim 后记行；非法分类名 → 拒绝且不下载', async () => {
    const { fetchZip, calls } = fetchReturning(repoArchive('cat-skill'));
    for (const category of [undefined, '', '   ', null]) {
      const prep = await prepareInstallSkill({ url: REPO_URL, category }, wsId, { fetchZip, tmpDir });
      expect(prep.plans.map((p) => p.slug), String(category)).toEqual(['cat-skill']);
      fs.rmSync(prep.archivePath, { force: true });
    }
    // 留空装完：不写分类行（读侧按来源派生「未分类」）
    const blankArgs = { url: REPO_URL, category: '' };
    await executeResourceOp('installSkill', blankArgs, wsId, undefined, {
      background: false,
      installPrep: await prepareInstallSkill(blankArgs, wsId, { fetchZip, tmpDir }),
    });
    expect(categoryRow('cat-skill')).toBeUndefined();
    // 显式分类：归一后记行
    const explicitArgs = { url: REPO_URL, category: '  演示  ' };
    await executeResourceOp('installSkill', explicitArgs, wsId, undefined, {
      background: false,
      installPrep: await prepareInstallSkill(explicitArgs, wsId, { fetchZip, tmpDir }),
    });
    expect(categoryRow('cat-skill')).toEqual({ category: '演示' });

    // 非法分类名：校验先于下载
    await expect(prepareInstallSkill({ url: REPO_URL, category: '坏\n分类' }, wsId, { fetchZip, tmpDir })).rejects.toThrow('分类名不能含换行');
    await expect(prepareInstallSkill({ url: REPO_URL, category: 123 }, wsId, { fetchZip, tmpDir })).rejects.toThrow('分类名必须是字符串');
    expect(calls()).toBe(6);
  });

  it('prepare：撞插件名 / 撞系统预置名 / 包里没有 SKILL.md / 不是压缩包 / 下载失败 → 拒绝，tmp 下没有 skill-install-* 残留', async () => {
    seedPluginSkill(path.join(tmpRoot, 'plugins'), 'superpowers-plugin', 'brainstorming');
    const run = (buffer: Buffer): Promise<InstallPrep> =>
      prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip: async () => buffer, tmpDir });
    await expect(run(repoArchive('brainstorming'))).rejects.toThrow('插件 superpowers-plugin 已提供技能 brainstorming');
    await expect(run(repoArchive('create-skill'))).rejects.toThrow('系统预置技能已使用该名字：create-skill');
    const noSkill = new AdmZip();
    noSkill.addFile('repo-main/README.md', Buffer.from('# 不是技能包'));
    await expect(run(noSkill.toBuffer())).rejects.toThrow('未发现 SKILL.md');
    await expect(run(Buffer.from('这不是压缩包'))).rejects.toThrow('不是有效的压缩包');
    await expect(
      prepareInstallSkill({ url: REPO_URL }, wsId, {
        fetchZip: async () => {
          throw new Error('下载停滞超过 30 秒，网络不稳定，请稍后重试');
        },
        tmpDir,
      }),
    ).rejects.toThrow('下载停滞超过 30 秒');
    expect(installArchives()).toEqual([]);
    expect(fs.existsSync(path.join(getSkillsDir(), 'brainstorming'))).toBe(false);
    expect(fs.existsSync(path.join(getSkillsDir(), 'create-skill'))).toBe(false);
  });

  it('暂存文件写到一半失败（磁盘满）→ 错误回给调用方，tmp 下不留半个归档', async () => {
    // 暂存是异步写（修复环 R27②：≤100MB 的写盘不占主进程）——只拦写进暂存目录的那一次写入
    //（真实 logger 的文件传输也走 fs，落在别处）：先落下一截再抛，模拟写盘中途失败。扫描与撞名
    // 校验都排在写文件之前，这是「写了之后才失败」的唯一入口
    const realWriteFile = fs.promises.writeFile;
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(
      async (...args: Parameters<typeof fs.promises.writeFile>) => {
        const [file, data] = args;
        if (typeof file === 'string' && file.startsWith(tmpDir + path.sep)) {
          await realWriteFile(file, Buffer.from(data as string | Uint8Array).subarray(0, 8));
          throw new Error('ENOSPC: no space left on device, write');
        }
        return Reflect.apply(realWriteFile, undefined, args);
      },
    );
    try {
      await expect(
        prepareInstallSkill({ url: REPO_URL }, wsId, {
          fetchZip: fetchReturning(repoArchive('half-skill')).fetchZip,
          tmpDir,
        }),
      ).rejects.toThrow('ENOSPC');
    } finally {
      spy.mockRestore();
    }
    expect(installArchives()).toEqual([]);
  });

  it('残留清扫按龄：满 1 小时的 skill-install-* 被清掉；新的与别的文件不动', async () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    const stale = path.join(tmpDir, 'skill-install-stale.zip');
    fs.writeFileSync(stale, 'old');
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(stale, past, past);
    const fresh = path.join(tmpDir, 'skill-install-fresh.zip');
    fs.writeFileSync(fresh, 'new');
    const other = path.join(tmpDir, 'git-import-keep.zip');
    fs.writeFileSync(other, 'keep');

    await prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip: fetchReturning(repoArchive('sweep-skill')).fetchZip, tmpDir });
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.readFileSync(fresh, 'utf-8')).toBe('new');
    expect(fs.existsSync(other)).toBe(true);
  });

  it('op：有 prep → 从暂存归档安装并删除临时文件；返回 imported 与 nextStep（不再下载）', async () => {
    const { fetchZip, calls } = fetchReturning(repoArchive('staged-skill'));
    const prep = await prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip, tmpDir });
    expect(calls()).toBe(1);

    const result = (await executeResourceOp('installSkill', { url: REPO_URL }, wsId, undefined, {
      background: false,
      installPrep: prep,
    })) as InstallSkillResult;
    // 装的是暂存的那一份，没有再下载
    expect(calls()).toBe(1);
    expect(result).toEqual({
      source: REPO_URL,
      imported: [
        {
          slug: 'staged-skill',
          name: 'staged-skill',
          description: '技能包',
          dir: path.join(getSkillsDir(), 'staged-skill'),
          files: 1,
          bytes: expect.any(Number),
          topLevel: ['SKILL.md'],
          outcome: 'installed',
        },
      ],
      failures: [],
      nextStep: INSTALL_NEXT_STEP,
    });
    expect(INSTALL_NEXT_STEP).toContain('update_agent_capabilities');
    expect(fs.readFileSync(path.join(getSkillsDir(), 'staged-skill', 'SKILL.md'), 'utf-8')).toContain('v1');
    // 安装标记 = 卡前算出的内容 hash
    expect(fs.readFileSync(path.join(getSkillsDir(), 'staged-skill', '.sha256'), 'utf-8')).toBe(prep.plans[0]!.hash);
    expect(listInstalled().find((s) => s.slug === 'staged-skill')?.source).toBe('custom');
    expect(fs.existsSync(prep.archivePath)).toBe(false);
  });

  it('op：没有 prep → 自己取归档（直接调 executeResourceOp 可走通），装完不留临时归档', async () => {
    const zipFile = writeZipFile(path.join(tmpRoot, 'direct.zip'), 'direct-skill');
    const result = (await executeResourceOp('installSkill', { zipPath: zipFile }, wsId)) as InstallSkillResult;
    expect(result.source).toBe(zipFile);
    expect(result.imported.map((s) => [s.slug, s.outcome])).toEqual([['direct-skill', 'installed']]);
    expect(result.nextStep).toBe(INSTALL_NEXT_STEP);
    expect(fs.existsSync(path.join(getSkillsDir(), 'direct-skill', 'SKILL.md'))).toBe(true);
    expect(installArchives()).toEqual([]);
  });

  it('op：内容未变 → imported 的 outcome 为 skipped（零写盘）；内容变了 → overwritten', async () => {
    const file = writeZipFile(path.join(tmpRoot, 'idem.zip'), 'idem-skill', 'v1');
    const install = async (): Promise<InstallSkillResult> =>
      (await executeResourceOp('installSkill', { zipPath: file }, wsId)) as InstallSkillResult;
    expect((await install()).imported.map((s) => s.outcome)).toEqual(['installed']);
    const skillMdPath = path.join(getSkillsDir(), 'idem-skill', 'SKILL.md');
    const past = new Date('2020-01-02T03:04:05.000Z');
    fs.utimesSync(skillMdPath, past, past);
    expect((await install()).imported.map((s) => s.outcome)).toEqual(['skipped']);
    // 跳过 = 不动盘
    expect(fs.statSync(skillMdPath).mtime).toEqual(past);
    writeZipFile(file, 'idem-skill', 'v2');
    expect((await install()).imported.map((s) => s.outcome)).toEqual(['overwritten']);
    expect(fs.readFileSync(skillMdPath, 'utf-8')).toContain('v2');
  });

  // 修复环 R25（2026-12-22 评审）：有暂存而暂存文件读不到 → fail-closed。确认卡列出的是当时扫描到的那
  // 一份，重新下载的内容可能不同——不兜底重取，让 agent 重新发起（新的下载、新的确认卡）
  it('op：有 prep 而暂存文件已不在 → 报「安装暂存已失效，请重新发起安装」：不重新下载、零写入', async () => {
    const { fetchZip, calls } = fetchReturning(repoArchive('stale-skill'));
    // 暂存文件被清走（残留清扫 / 用户清了临时目录）
    const gone = await prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip, tmpDir });
    expect(calls()).toBe(1);
    fs.rmSync(gone.archivePath);
    await expect(
      executeResourceOp('installSkill', { url: REPO_URL }, wsId, undefined, { background: false, installPrep: gone }),
    ).rejects.toThrow('安装暂存已失效，请重新发起安装');
    expect(calls()).toBe(1);
    expect(fs.existsSync(path.join(getSkillsDir(), 'stale-skill'))).toBe(false);
    expect(installArchives()).toEqual([]);
  });

  // 终审修复波（I2 / R42）：确认卡承诺的内容与实际落盘的内容用归档摘要绑定。卡前对归档字节算一次
  // SHA-256 存进 prep，执行阶段读完暂存重算比对——卡与同意之间暂存若被换成另一份合法归档，装上的就是
  // 未经确认的内容。重扫比对是第三遍同步扫描、证明的命题还更弱，不采纳。
  /** 盯住主进程的告警（本文件其余用例走真实 logger；这里只收「不是同一份归档」那一类，并静音） */
  function spySwapWarn(): ReturnType<typeof vi.spyOn> {
    return vi.spyOn(logger, 'warn').mockImplementation(() => {});
  }

  it('卡前的 prep.archiveSha256 = 暂存归档字节的 SHA-256；同一份暂存 → 照常安装、无告警', async () => {
    const warn = spySwapWarn();
    try {
      const { fetchZip } = fetchReturning(repoArchive('bound-skill'));
      const prep = await prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip, tmpDir });
      expect(prep.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(prep.archiveSha256).toBe(
        crypto.createHash('sha256').update(fs.readFileSync(prep.archivePath)).digest('hex'),
      );
      const result = (await executeResourceOp('installSkill', { url: REPO_URL }, wsId, undefined, {
        background: false,
        installPrep: prep,
      })) as InstallSkillResult;
      expect(result.imported.map((s) => [s.slug, s.outcome])).toEqual([['bound-skill', 'installed']]);
      expect(fs.readFileSync(path.join(getSkillsDir(), 'bound-skill', 'SKILL.md'), 'utf-8')).toContain('v1');
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('不是同一份归档'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('op：有 prep 而暂存在卡后被换成另一份合法归档（技能同名、内容不同）→ 报「安装暂存已失效」：不装、零写入、暂存已删、不重新下载、留一条告警', async () => {
    const warn = spySwapWarn();
    try {
      const { fetchZip, calls } = fetchReturning(repoArchive('swapped-skill', '用户确认的是这一版'));
      const prep = await prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip, tmpDir });
      expect(calls()).toBe(1);
      // 换成另一份合法归档：同一个技能、内容不同——不拦的话装上的是没人确认过的那一版
      fs.writeFileSync(prep.archivePath, repoArchive('swapped-skill', '确认之后被换进来的另一版'));
      expect(crypto.createHash('sha256').update(fs.readFileSync(prep.archivePath)).digest('hex')).not.toBe(
        prep.archiveSha256,
      );
      await expect(
        executeResourceOp('installSkill', { url: REPO_URL }, wsId, undefined, { background: false, installPrep: prep }),
      ).rejects.toThrow('安装暂存已失效，请重新发起安装');
      // 零写入、不重新下载、暂存不留
      expect(fs.existsSync(path.join(getSkillsDir(), 'swapped-skill'))).toBe(false);
      expect(calls()).toBe(1);
      expect(fs.existsSync(prep.archivePath)).toBe(false);
      expect(installArchives()).toEqual([]);
      // 告警说清是哪一份暂存
      const swappedWarns = warn.mock.calls.filter((c) => String(c[0]).includes('不是同一份归档'));
      expect(swappedWarns).toHaveLength(1);
      expect(JSON.stringify(swappedWarns[0])).toContain(prep.archivePath);
    } finally {
      warn.mockRestore();
    }
  });

  it('op：已装的旧版本不被「换进来的暂存」动到（摘要不等 → 旧版本内容与安装标记原样）', async () => {
    const warn = spySwapWarn();
    try {
      const file = writeZipFile(path.join(tmpRoot, 'keep.zip'), 'keep-skill', '旧版本');
      await executeResourceOp('installSkill', { zipPath: file }, wsId); // 先装好旧版本
      const skillDir = path.join(getSkillsDir(), 'keep-skill');
      const oldMd = fs.readFileSync(path.join(skillDir, 'SKILL.md'));
      const oldMark = fs.readFileSync(path.join(skillDir, '.sha256'), 'utf-8');
      const prep = await prepareInstallSkill({ zipPath: file }, wsId, { tmpDir });
      fs.writeFileSync(prep.archivePath, zipArchive('keep-skill', '换进来的新版'));
      await expect(
        executeResourceOp('installSkill', { zipPath: file }, wsId, undefined, { background: false, installPrep: prep }),
      ).rejects.toThrow('安装暂存已失效，请重新发起安装');
      expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'))).toEqual(oldMd);
      expect(fs.readFileSync(path.join(skillDir, '.sha256'), 'utf-8')).toBe(oldMark);
      expect(fs.readdirSync(getSkillsDir()).sort()).toEqual(['keep-skill']);
    } finally {
      warn.mockRestore();
    }
  });

  it('op：手搓的旧形状 prep（没有 archiveSha256）→ 按不等处理：拒绝、零写入、暂存已删', async () => {
    const warn = spySwapWarn();
    try {
      const { fetchZip } = fetchReturning(repoArchive('old-shape'));
      const prep = await prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip, tmpDir });
      // 旧形状：没有 archiveSha256 字段（桥的形状闸不查它，缺字段的 prep 到得了这里）
      const { archiveSha256: _dropped, ...oldShape } = prep;
      expect(oldShape).not.toHaveProperty('archiveSha256');
      await expect(
        executeResourceOp('installSkill', { url: REPO_URL }, wsId, undefined, {
          background: false,
          installPrep: oldShape as unknown as InstallPrep,
        }),
      ).rejects.toThrow('安装暂存已失效，请重新发起安装');
      expect(fs.existsSync(path.join(getSkillsDir(), 'old-shape'))).toBe(false);
      expect(fs.existsSync(prep.archivePath)).toBe(false);
      // 对照：带字段的同一份归档照常装（证明上面被拒是因为缺字段，不是因为这份归档有问题）
      const again = await prepareInstallSkill({ url: REPO_URL }, wsId, { fetchZip, tmpDir });
      const result = (await executeResourceOp('installSkill', { url: REPO_URL }, wsId, undefined, {
        background: false,
        installPrep: again,
      })) as InstallSkillResult;
      expect(result.imported.map((s) => s.slug)).toEqual(['old-shape']);
    } finally {
      warn.mockRestore();
    }
  });

  // 安装阶段抛错 → 错误回给调用方，暂存归档照样删除。触发方式：执行时给的分类名非法（卡前校验的是
  // 卡前那份参数；安装核落盘前会再归一一次）。此前这条用「暂存被写成别的字节」触发——终审修复波起
  // 那种情形先被归档摘要绑定拦下（见上），报的是「安装暂存已失效」，不再是安装核的解析错误
  it('op：安装阶段抛错 → 错误回给调用方，暂存归档照样删除', async () => {
    const file = writeZipFile(path.join(tmpRoot, 'install-error.zip'), 'install-error-skill');
    const prep = await prepareInstallSkill({ zipPath: file }, wsId, { tmpDir });
    await expect(
      executeResourceOp('installSkill', { zipPath: file, category: '坏\n名' }, wsId, undefined, {
        background: false,
        installPrep: prep,
      }),
    ).rejects.toThrow('分类名不能含换行');
    expect(fs.existsSync(prep.archivePath)).toBe(false);
    expect(fs.existsSync(path.join(getSkillsDir(), 'install-error-skill'))).toBe(false);
  });

  it('暂存表：stash → drop 删表项与临时文件（重复 drop / 未知键不报错）；同键重复 stash 不漏掉旧文件', async () => {
    const a = await prepareInstallSkill({ zipPath: writeZipFile(path.join(tmpRoot, 'stash-a.zip'), 'stash-a') }, wsId, { tmpDir });
    const b = await prepareInstallSkill({ zipPath: writeZipFile(path.join(tmpRoot, 'stash-b.zip'), 'stash-b') }, wsId, { tmpDir });
    expect(installPrepCountForTest()).toBe(0);

    stashInstallPrep('me:1:r1', a);
    expect(installPrepCountForTest()).toBe(1);
    // 同键再 stash：旧的那份先被丢掉（它的临时文件不漏）
    stashInstallPrep('me:1:r1', b);
    expect(installPrepCountForTest()).toBe(1);
    expect(fs.existsSync(a.archivePath)).toBe(false);
    expect(fs.existsSync(b.archivePath)).toBe(true);

    dropInstallPrep('me:1:r1');
    expect(installPrepCountForTest()).toBe(0);
    expect(fs.existsSync(b.archivePath)).toBe(false);
    // 文件已不在 / 表里没有这个键：不报错
    expect(() => {
      dropInstallPrep('me:1:r1');
      dropInstallPrep('never-stashed');
    }).not.toThrow();
  });

  it('确认载荷与安装结果同源：卡片说「将覆盖」的装完是 overwritten，说「相同将跳过」的装完是 skipped', async () => {
    const file = writeZipFile(path.join(tmpRoot, 'tie.zip'), 'tie-skill', 'v1');
    await executeResourceOp('installSkill', { zipPath: file }, wsId);

    writeZipFile(file, 'tie-skill', 'v2');
    const over = await prepareInstallSkill({ zipPath: file }, wsId, { tmpDir });
    expect(buildConfirmPayload('installSkill', { zipPath: file }, wsId, over)!.riskNote).toContain('将覆盖已装技能：tie-skill');
    const overwritten = (await executeResourceOp('installSkill', { zipPath: file }, wsId, undefined, { background: false, installPrep: over })) as InstallSkillResult;
    expect(overwritten.imported.map((s) => s.outcome)).toEqual(['overwritten']);

    const same = await prepareInstallSkill({ zipPath: file }, wsId, { tmpDir });
    expect(buildConfirmPayload('installSkill', { zipPath: file }, wsId, same)!.riskNote).toContain('内容与已装版本相同，将跳过');
    const skipped = (await executeResourceOp('installSkill', { zipPath: file }, wsId, undefined, { background: false, installPrep: same })) as InstallSkillResult;
    expect(skipped.imported.map((s) => s.outcome)).toEqual(['skipped']);
  });

  // 真实链路：生产的卡前钩子（prepareInstallSkill）+ 真实 executor（executeResourceOp）+ 真实确认通道
  //（agent-op-confirm，只把窗口换成假件）。桥文件自己的用例注入了钩子与 executor 替身，这里补上
  // 「三段真的接在一起」的那一环——尤其是拒绝 / 子进程退出时的零写入与暂存清理。
  describe('经确认桥端到端（生产卡前钩子 + 真实 executor + 真实确认通道）', () => {
    // 每条用例一个子进程键（pid 递增）、暂存条数按相对值断言——上一条用例若中途失败不连带后面的
    let pid = 100;
    let bridgeCtx = { background: false, callerInstanceId: 'me', childKey: 'me:100' };
    let stashBase = 0;
    let handle: typeof import('../../src/main/agent/resource-ops-bridge').handleResourceOpMessage;
    let childKeyFor: typeof import('../../src/main/agent/resource-ops-bridge').childKeyFor;

    beforeAll(async () => {
      ({ handleResourceOpMessage: handle, childKeyFor } = await import('../../src/main/agent/resource-ops-bridge'));
    });
    beforeEach(() => {
      pid += 1;
      bridgeCtx = { background: false, callerInstanceId: 'me', childKey: `me:${pid}` };
      stashBase = installPrepCountForTest();
    });

    /** 注入一个假窗口收集主进程广播给渲染层的载荷；run 结束后还原（第一个带 requestId 的是确认卡） */
    async function withWindow<T>(run: (broadcasts: unknown[]) => Promise<T>): Promise<T> {
      const broadcasts: unknown[] = [];
      __setElectronApisForTest({
        BrowserWindow: {
          getAllWindows: () => [
            {
              isDestroyed: () => false,
              webContents: {
                send: (_channel: string, payload: unknown) => {
                  broadcasts.push(payload);
                },
              },
            },
          ],
        },
      });
      try {
        return await run(broadcasts);
      } finally {
        __setElectronApisForTest(null);
      }
    }
    const confirmCard = (broadcasts: unknown[]): AgentOpConfirmPayload | undefined =>
      broadcasts.find((p) => typeof (p as { requestId?: unknown }).requestId === 'string') as AgentOpConfirmPayload | undefined;

    it('无人在场（零窗口）→ 确认通道按拒绝收敛：零写入、暂存清空', async () => {
      const zipFile = writeZipFile(path.join(tmpRoot, 'nobody.zip'), 'nobody-skill');
      const send = vi.fn();
      const consumed = await handle(
        { type: 'resource-op', id: 'r-nobody', op: 'installSkill', args: { zipPath: zipFile } },
        wsId, send, undefined, bridgeCtx,
      );
      expect(consumed).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'resource-op', id: 'r-nobody', error: expect.stringContaining('拒绝'),
      }));
      expect(fs.existsSync(path.join(getSkillsDir(), 'nobody-skill'))).toBe(false);
      expect(installArchives()).toEqual([]);
      expect(installPrepCountForTest()).toBe(stashBase);
    });

    it('同意：先扫描暂存、再弹卡（卡挂起时还没写盘），卡上列出将安装的技能；同意后落盘、暂存清空', async () => {
      await withWindow(async (broadcasts) => {
        const zipFile = writeZipFile(path.join(tmpRoot, 'agree.zip'), 'agree-skill');
        const send = vi.fn();
        const done = handle(
          { type: 'resource-op', id: 'r-agree', op: 'installSkill', args: { zipPath: zipFile, category: '演示' } },
          wsId, send, undefined, bridgeCtx,
        );
        await vi.waitFor(() => expect(confirmCard(broadcasts)).toBeDefined());
        expect(confirmCard(broadcasts)).toMatchObject({
          workspaceId: wsId,
          requester: { agentName: zipFile, op: 'installSkill', toolName: 'install_skill' },
          diff: {
            target: { kind: 'skill', name: zipFile, workspaceName: '测试空间' },
            adds: [{ field: 'skills', ref: 'agree-skill' }],
            // 字段变更只列有才列的分类——来源在 target（卡上的来源行），不再重复（2026-12-23 裁定）
            fieldChanges: [{ field: 'category', after: '演示' }],
          },
          riskNote: '将安装第三方技能（含指令与脚本）到本机',
        });
        // 卡挂起期间：技能目录一个文件都没写，扫描好的归档在暂存里
        expect(fs.existsSync(path.join(getSkillsDir(), 'agree-skill'))).toBe(false);
        expect(installPrepCountForTest()).toBe(stashBase + 1);
        expect(installArchives()).toHaveLength(1);

        await __resolveForTest(confirmCard(broadcasts)!.requestId, true);
        await done;
        expect(send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'resource-op', id: 'r-agree',
          result: expect.objectContaining({
            source: zipFile,
            imported: [expect.objectContaining({ slug: 'agree-skill', outcome: 'installed' })],
            nextStep: INSTALL_NEXT_STEP,
          }),
        }));
        expect(fs.existsSync(path.join(getSkillsDir(), 'agree-skill', 'SKILL.md'))).toBe(true);
        expect(categoryRow('agree-skill')).toEqual({ category: '演示' });
        expect(installPrepCountForTest()).toBe(stashBase);
        expect(installArchives()).toEqual([]);
      });
    });

    // 修复环 R25：确认卡列出的是当时扫描到的那一份——卡挂着期间暂存被清走，同意后也不重新下载去装
    it('卡挂着期间暂存被清走 → 同意后不装：回错「安装暂存已失效，请重新发起安装」、零写入、暂存清空', async () => {
      await withWindow(async (broadcasts) => {
        const zipFile = writeZipFile(path.join(tmpRoot, 'gone.zip'), 'gone-skill');
        const send = vi.fn();
        const done = handle(
          { type: 'resource-op', id: 'r-gone', op: 'installSkill', args: { zipPath: zipFile } },
          wsId, send, undefined, bridgeCtx,
        );
        await vi.waitFor(() => expect(confirmCard(broadcasts)).toBeDefined());
        // 暂存被清走（用户清了临时目录 / 残留清扫）
        expect(installArchives()).toHaveLength(1);
        for (const name of installArchives()) fs.rmSync(path.join(tmpDir, name));

        await __resolveForTest(confirmCard(broadcasts)!.requestId, true);
        await done;
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'resource-op', id: 'r-gone', error: '安装暂存已失效，请重新发起安装',
        }));
        expect(fs.existsSync(path.join(getSkillsDir(), 'gone-skill'))).toBe(false);
        expect(installPrepCountForTest()).toBe(stashBase);
        expect(installArchives()).toEqual([]);
      });
    });

    it('子进程退出：在途确认按拒绝收敛（键与 runtime-registry 同源）→ 零写入、暂存清空；在途标记解除', async () => {
      await withWindow(async (broadcasts) => {
        const zipFile = writeZipFile(path.join(tmpRoot, 'exit.zip'), 'exit-skill');
        const send = vi.fn();
        const done = handle(
          { type: 'resource-op', id: 'r-exit', op: 'installSkill', args: { zipPath: zipFile } },
          wsId, send, undefined, bridgeCtx,
        );
        await vi.waitFor(() => expect(confirmCard(broadcasts)).toBeDefined());
        // runtime-registry 的 onExit 用的就是这个键（childKeyFor 单源派生）
        resolvePendingByChildExit(childKeyFor('me', { pid }));
        await done;
        expect(send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'resource-op', id: 'r-exit', error: expect.stringContaining('运行时已退出'),
        }));
        expect(fs.existsSync(path.join(getSkillsDir(), 'exit-skill'))).toBe(false);
        expect(installPrepCountForTest()).toBe(stashBase);
        expect(installArchives()).toEqual([]);

        // 该子进程的在途标记已解除：下一个安装请求照常进卡前阶段、照常弹卡
        broadcasts.length = 0;
        const again = handle(
          { type: 'resource-op', id: 'r-again', op: 'installSkill', args: { zipPath: zipFile } },
          wsId, send, undefined, bridgeCtx,
        );
        await vi.waitFor(() => expect(confirmCard(broadcasts)).toBeDefined());
        await __resolveForTest(confirmCard(broadcasts)!.requestId, false);
        await again;
        expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
          type: 'resource-op', id: 'r-again', error: expect.stringContaining('拒绝'),
        }));
        expect(installArchives()).toEqual([]);
      });
    });
  });
});
