// electron/tests/resource/library.test.ts
//
// v1.7 Task 4：listResources / resolveResourceById 主入口测试。
// 2026-11-02 网络获取下线：marketplace 映射已删（存量孤儿行隐身）——合并面
// = builtin（catalog 内置 + 本地预置 skill）+ custom + smithery 存量 + hub。
// 覆盖：
//   - 合并面（builtin + custom）
//   - filter.type 按类型过滤
//   - filter.source 按来源过滤
//   - filter.source='custom' 短路 fetchCatalog（不读 catalog）
//   - fetchCatalog 失败时 builtin 返回空，但 custom 仍工作
//   - resolveResourceById 合法 id 反查
//   - resolveResourceById 非法 id 返回 null
//   - 技能分类读侧（技能库界面优化设计 2026-12-04 §6.1，见文末 describe）：技能行带
//     skillCategory（用户值 > 插件名 > 系统预置 > 未分类）、非技能行不带；分类表 / 插件
//     清单任一侧读不到都落缺省且不抛（库未就绪 → 全部落缺省），两侧互不拖累；依赖装配
//     意外抛错时 library.ts 的最后一道兜底让列表照常返回
// 隔离：vi.mock 替换 fetchCatalog / listCustomResources / installer.listInstalled /
// zip-uploader，避免真实 HTTP + 各来源拼装的 DB + fs 依赖。技能分类读侧走真实链：
// 真实迁移链建表（skill_categories / plugins），分类行经真实 repo 写入，插件技能清单
// 经 dev 源插件行 + 临时目录走真实扫描；logger 只静音（warn 可断言）。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listResources, resolveResourceById } from '../../src/main/resource/library';
import type { ResourceItem } from '../../src/main/resource/types';
import { closeDb, runMigrations } from '../../src/main/storage/db';
import { getSkillCategoryMap, upsertSkillCategory } from '../../src/main/storage/skill-categories/repo';
import { listAllPluginSkills } from '../../src/main/plugin/assembly';
import { upsertPlugin } from '../../src/main/plugin/registry';
import { loadSkillCategoryDeps } from '../../src/main/skill/category';
import { logger } from '../../src/main/logger';
const mockCatalog = {
  version: '1.0', updatedAt: '2026-11-02',
  items: [
    { id: 'builtin-1', type: 'agent', slug: 'pm', name: 'PM', version: '1',
      author: 'Momo', description: 'd', readme: 'r', tags: [], category: 'c',
      iconEmoji: '👔', verificationStatus: 'official', downloadUrl: '', checksum: '', sizeBytes: 0, installCount: 0 },
    // catalog 内置 skill（downloadUrl 空）——与本地预置扫描同 slug，锁「catalog 优先去重」
    { id: 'builtin-skill-remote', type: 'skill', slug: 'remote', name: 'Remote', version: '1',
      author: 'Momo', description: 'd', readme: 'r', tags: [], category: 'c',
      iconEmoji: '📦', verificationStatus: 'official', downloadUrl: '', checksum: '', sizeBytes: 0, installCount: 0 },
  ],
};

vi.mock('../../src/main/marketplace/client', () => ({
  fetchCatalog: vi.fn(async () => mockCatalog),
}));

vi.mock('../../src/main/resource/custom', () => ({
  listCustomResources: vi.fn(() => [
    { id: 'custom-mcp-github', type: 'mcp', source: 'custom', slug: 'github',
      name: 'github', description: 'd', installed: true, installable: false, removable: true,
      custom: { installedAt: '2026-08-11' } },
  ]),
}));

// mock marketplace/installer.listInstalled（catalog-adapter 用到）。
// listInstalled 返回值按用例覆写（installed_packages 记账行形态：
// itemId = catalog 的 MarketplaceItem.id）
const installerMocks = vi.hoisted(() => ({
  listInstalled: vi.fn(),
}));
vi.mock('../../src/main/marketplace/installer', () => ({
  listInstalled: installerMocks.listInstalled,
  installPackage: vi.fn(),
  uninstallPackage: vi.fn(),
}));

// mock 插件资源行（plugins 表/开发目录扫描——历史注：仓库曾内置 plugins/codegraph
// 目录，2026-11-03 已迁出至独立仓 momo-plugin；本文件只测三源纯合并逻辑）
vi.mock('../../src/main/plugin/resources', () => ({
  listPluginResourceRows: vi.fn(() => []),
}));

// mock agent 定义行（R2 全局隔离补漏）：catalog-adapter 对 builtin agent 计算
// agentEnabled 时查 agent_definitions——此前全局隔离缺省落地前该查询打的是生产
// 库（拿真实 agent 行当 fixture），隔离后空库抛 no such table 使 catalog 合并
// 整体降级为空。mock 为空数组与本文件「纯合并逻辑」的既定分工一致。
vi.mock('../../src/main/agent/crud', () => ({
  listAgentDefinitions: vi.fn(() => []),
}));

// mock skill zip-uploader（v2.11：library 直接消费其 listInstalled 的 builtin 分支——
// 本地预置 skill 并入 builtin 源；fixture 含与 marketplace 同 slug 的条目锁去重语义）
const { skillZipMocks } = vi.hoisted(() => ({
  skillZipMocks: {
    listInstalled: vi.fn(),
  },
}));
vi.mock('../../src/main/skill/zip-uploader', () => skillZipMocks);

// mock hub-install（P2 Task 5：smithery 已装 MCP；M1 Task 10：momo-hub 第五源目录项
// ——真实 DB 行为由 tests/resource/hub-install.test.ts 与 hub-install.e2e.test.ts 以
// 真实库覆盖，本文件只测五源合并逻辑）
const { hubInstallMocks } = vi.hoisted(() => ({
  hubInstallMocks: {
    listHubInstalledResources: vi.fn(),
    listHubCatalogResources: vi.fn(async (): Promise<ResourceItem[]> => []),
  },
}));
vi.mock('../../src/main/resource/hub-install', () => hubInstallMocks);

// ─── 技能分类读侧（技能库界面优化 2026-12-04 §6.1）──────────────────────────
// 只静音日志（控制台 / 日志文件边界）：真实迁移链每条用例打近百行 Applying migration。
// warn 可断言——分类表不可读、依赖装配失败各留一条。
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// 分类表 repo（任务 1）与插件技能清单：缺省行为 = 真实实现（vi.fn 只是包了一层，好让
// 个别用例用 mockImplementationOnce 让它抛一次）。「分类表不可读」原本想靠「不跑迁移」
// 模拟，但同文件其它用例已跑迁移，改为让 getSkillCategoryMap 抛错等价模拟。
vi.mock('../../src/main/storage/skill-categories/repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/storage/skill-categories/repo')>();
  return { ...actual, getSkillCategoryMap: vi.fn(actual.getSkillCategoryMap) };
});
vi.mock('../../src/main/plugin/assembly', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/plugin/assembly')>();
  return { ...actual, listAllPluginSkills: vi.fn(actual.listAllPluginSkills) };
});
// 依赖装配入口同理：loadSkillCategoryDeps 自身不抛，library.ts 的 try/catch 够不到——
// 「最后一道兜底」用例只能让它整个抛一次
vi.mock('../../src/main/skill/category', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/skill/category')>();
  return { ...actual, loadSkillCategoryDeps: vi.fn(actual.loadSkillCategoryDeps) };
});

let tmpRoot: string;

beforeEach(() => {
  installerMocks.listInstalled.mockReset();
  installerMocks.listInstalled.mockReturnValue([]);
  skillZipMocks.listInstalled.mockReset();
  skillZipMocks.listInstalled.mockReturnValue([
    { slug: 'code-review', name: '代码审查', description: '预置审查技能', source: 'builtin', installedAt: null },
    { slug: 'remote', name: '重复条目', description: '与 marketplace 同 slug', source: 'builtin', installedAt: null },
    { slug: 'my-upload', name: '我的上传', description: 'custom 源应被忽略', source: 'custom', installedAt: '2026-08-11' },
  ]);
  hubInstallMocks.listHubInstalledResources.mockReset();
  hubInstallMocks.listHubInstalledResources.mockReturnValue([]);
  hubInstallMocks.listHubCatalogResources.mockReset();
  hubInstallMocks.listHubCatalogResources.mockResolvedValue([]);
  // 真实迁移链（技能分类读侧要读 skill_categories / plugins 两张表）：每条用例一个全新的
  // 用户数据目录——分类行、插件行不跨用例留存
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-resource-library-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  // mockReset 把 vi.fn(真实实现) 复位回真实实现，并清掉上个用例残留的「抛一次」
  vi.mocked(getSkillCategoryMap).mockReset();
  vi.mocked(listAllPluginSkills).mockReset();
  vi.mocked(loadSkillCategoryDeps).mockReset();
  vi.mocked(logger.warn).mockClear();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('listResources', () => {
  it('合并面：catalog builtin + 本地预置 builtin + custom（marketplace 源已退役）', async () => {
    const items = await listResources();
    // 4 项 = 1 catalog builtin(agent pm) + 1 catalog builtin skill(remote) + 1 本地预置
    // builtin(code-review) + 1 custom(mcp)——'remote' 本地预置被 catalog 内置项去重
    expect(items).toHaveLength(4);
    expect(items.map((i) => i.source).sort()).toEqual(['builtin', 'builtin', 'builtin', 'custom']);
  });

  it('本地预置 skill 并入 builtin 源（catalog 内置同 slug 优先去重，custom 源条目忽略）', async () => {
    const skills = await listResources({ type: 'skill' });
    // code-review（本地预置）出现在 builtin 源，四态正确
    const local = skills.find((i) => i.slug === 'code-review');
    expect(local).toBeDefined();
    expect(local).toMatchObject({
      id: 'builtin-skill-code-review',
      type: 'skill',
      source: 'builtin',
      installed: true,
      installable: false,
      removable: false,
      name: '代码审查',
    });
    // slug='remote' 与 catalog 内置 skill 同名——catalog 优先，本地条目丢弃，不重复
    const remotes = skills.filter((i) => i.slug === 'remote');
    expect(remotes).toHaveLength(1);
    expect(remotes[0]!.source).toBe('builtin');
    expect(remotes[0]!.name).toBe('Remote');
    // listInstalled 的 custom 源条目不属于 builtin 合并面（custom 走 custom.ts，本测试其 mock 无 skill）
    expect(skills.some((i) => i.slug === 'my-upload')).toBe(false);
  });

  it('library-store-split 收窄：已装远端出处条目恒在，未装远端条目一律剔除', async () => {
    hubInstallMocks.listHubCatalogResources.mockResolvedValue([
      { id: 'hub-agent-installed', type: 'agent', source: 'hub', slug: 'h1', name: '已装 hub', description: 'd', installed: true, installable: false, removable: true, version: '1.0.0' },
      { id: 'hub-agent-catalog-only', type: 'agent', source: 'hub', slug: 'h2', name: '未装 hub 目录项', description: 'd', installed: false, installable: true, removable: false, version: '1.0.0' },
    ]);
    hubInstallMocks.listHubInstalledResources.mockReturnValue([
      { id: 'smithery-mcp-weather', type: 'mcp', source: 'smithery', slug: '@owner/weather', name: 'weather', description: 'd', installed: true, installable: false, removable: true },
    ] as ResourceItem[]);

    const items = await listResources();
    // builtin（恒在）+ custom（恒在）
    expect(items.some((i) => i.id === 'builtin-agent-pm')).toBe(true);
    expect(items.some((i) => i.id === 'custom-mcp-github')).toBe(true);
    // 已装远端出处条目保留
    expect(items.some((i) => i.id === 'hub-agent-installed')).toBe(true);
    expect(items.some((i) => i.id === 'smithery-mcp-weather')).toBe(true);
    // 未装远端条目剔除（hub 目录项不出现）
    expect(items.some((i) => i.id === 'hub-agent-catalog-only')).toBe(false);
    expect(items.every((i) => i.installed)).toBe(true);
  });

  it('filter.type 只返回对应类型', async () => {
    const skills = await listResources({ type: 'skill' });
    expect(skills.every((i) => i.type === 'skill')).toBe(true);
  });

  it('filter.source 只返回对应来源', async () => {
    const custom = await listResources({ source: 'custom' });
    expect(custom.every((i) => i.source === 'custom')).toBe(true);
    expect(custom).toHaveLength(1);
  });

  it('filter.source=builtin 不触发 fetchCatalog（短路 Promise.resolve([])）', async () => {
    const { fetchCatalog } = await import('../../src/main/marketplace/client');
    (fetchCatalog as ReturnType<typeof vi.fn>).mockClear();
    await listResources({ source: 'custom' });
    expect(fetchCatalog).not.toHaveBeenCalled();  // 不需要 catalog
  });

  it('fetchCatalog 失败时 marketplace 返回空，但 custom 与本地预置 builtin 仍工作', async () => {
    const { fetchCatalog } = await import('../../src/main/marketplace/client');
    (fetchCatalog as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('network'));
    const items = await listResources();
    // 本地预置 skill 是装机面扫描，不依赖 catalog 网络——网络失败仍可见（v2.11 语义）。
    // 此时去重集为空（catalog 缺席），fixture 的同 slug 'remote' 本地条目也合法出现（本地兜底）
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.source).sort()).toEqual(['builtin', 'builtin', 'custom']);
    expect(items.find((i) => i.slug === 'code-review')).toBeDefined();
    expect(items.find((i) => i.slug === 'remote')?.source).toBe('builtin');
  });

  it('M1 Task 10：hub 源目录项并入合并面（filter.source=hub 只走 hub 面）', async () => {
    hubInstallMocks.listHubCatalogResources.mockResolvedValue([
      { id: 'hub-agent-demo', type: 'agent', source: 'hub', slug: 'demo',
        name: '演示 Agent', description: 'd', installed: true, installable: false, removable: true },
    ]);

    const all = await listResources();
    expect(all.find((i) => i.id === 'hub-agent-demo')).toBeDefined();
    expect(hubInstallMocks.listHubCatalogResources).toHaveBeenCalledWith(undefined);

    const hubOnly = await listResources({ source: 'hub' });
    expect(hubOnly.map((i) => i.id)).toEqual(['hub-agent-demo']);
    // smithery 面不因 hub 过滤而混入
    expect(hubOnly.every((i) => i.source === 'hub')).toBe(true);
  });
});

describe('resolveResourceById', () => {
  it('合法 id 返回对应 ResourceItem', async () => {
    const item = await resolveResourceById('custom-mcp-github');
    expect(item?.slug).toBe('github');
  });

  it('非法 id 返回 null', async () => {
    const item = await resolveResourceById('invalid');
    expect(item).toBeNull();
  });
});

// ─── 技能分类读侧（技能库界面优化设计 2026-12-04 §6.1）──────────────────────
// listResources 出口统一给已安装的技能行填 skillCategory：用户值（skill_categories，
// 经任务 1 的 repo 写入）> 插件名（listAllPluginSkills 真实扫描）> 系统预置 > 未分类。
// custom / plugin 源的技能行经 listCustomResources 桩注入——library 只从它取这两类行
// （zip-uploader listInstalled 的非 builtin 条目在 library 的 builtin 合并面被跳过，
// 桩它出不了 custom 行）。
describe('技能分类读侧（listResources 出口给技能行填 skillCategory）', () => {
  /** 已安装的技能行（custom / plugin 源，形状同 resource/custom.ts 的产出） */
  function skillRow(source: 'custom' | 'plugin', slug: string): ResourceItem {
    return {
      id: `${source}-skill-${slug}`,
      type: 'skill',
      source,
      slug,
      name: slug,
      description: '',
      installed: true,
      installable: false,
      removable: source === 'custom',
      custom: { installedAt: '2026-12-04' },
    };
  }

  /** dev 源插件：momo-plugin.json（name 可缺省）+ skills/<slug>/SKILL.md——listAllPluginSkills 真实扫描链 */
  function seedDevPlugin(pluginId: string, name: string | undefined, skills: string[]): void {
    const root = path.join(tmpRoot, 'dev-plugins', pluginId);
    for (const slug of skills) {
      fs.mkdirSync(path.join(root, 'skills', slug), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'skills', slug, 'SKILL.md'),
        `---\nname: ${slug}\ndescription: 插件技能\n---\n\n插件正文。\n`,
      );
    }
    const manifest = JSON.stringify({
      id: pluginId,
      version: '1.0.0',
      description: '测试插件',
      components: { skills: './skills' },
      ...(name !== undefined ? { name } : {}),
    });
    fs.writeFileSync(path.join(root, 'momo-plugin.json'), manifest);
    upsertPlugin({
      id: pluginId,
      version: '1.0.0',
      manifestJson: manifest,
      state: 'active',
      source: 'dev',
      sourcePath: root,
      installedAt: new Date().toISOString(),
    });
  }

  /** 让下一次 listResources 的 listCustomResources 桩只返回这几行（同本文件对 fetchCatalog 的覆写写法） */
  async function withCustomRows(...rows: ResourceItem[]): Promise<void> {
    const { listCustomResources } = await import('../../src/main/resource/custom');
    vi.mocked(listCustomResources).mockReturnValueOnce([...rows]);
  }

  it('listResources：技能行带 skillCategory（用户值优先），非技能行不带', async () => {
    await withCustomRows(skillRow('custom', 'fx'));
    upsertSkillCategory('custom', 'fx', '数据库');

    const items = await listResources({ type: 'skill' });
    expect(items.find((i) => i.slug === 'fx')?.skillCategory).toBe('数据库');

    // 非技能行不带该字段（这次调用走 listCustomResources 的缺省桩：custom mcp 一行）
    const all = await listResources();
    expect(all.find((i) => i.id === 'custom-mcp-github')).toBeDefined();
    expect(all.filter((i) => i.type !== 'skill').some((i) => 'skillCategory' in i)).toBe(false);
  });

  it('没设置过分类的技能按来源落缺省：系统预置 →「系统预置」，自定义 →「未分类」', async () => {
    await withCustomRows(skillRow('custom', 'fx'));

    const skills = await listResources({ type: 'skill' });
    expect(skills.find((i) => i.slug === 'code-review')?.skillCategory).toBe('系统预置');
    expect(skills.find((i) => i.slug === 'remote')?.skillCategory).toBe('系统预置');
    expect(skills.find((i) => i.slug === 'fx')?.skillCategory).toBe('未分类');
  });

  it('系统预置技能设过分类：用户值优先于「系统预置」，没设过的照常落缺省', async () => {
    // 分类表对 source 没有约束，builtin 行写得进去——「给预置技能改分类」走的就是这条读路径
    upsertSkillCategory('builtin', 'code-review', '数据库');

    const skills = await listResources({ type: 'skill' });
    expect(skills.find((i) => i.slug === 'code-review')?.skillCategory).toBe('数据库');
    // 同为系统预置、没设过分类的 remote（catalog 内置技能）照常落「系统预置」
    expect(skills.find((i) => i.slug === 'remote')?.skillCategory).toBe('系统预置');
  });

  it('插件技能缺省 = 插件名（manifest 的 name）；设过分类则用户值优先', async () => {
    seedDevPlugin('office-pro', 'Office Pro', ['office-export']);

    await withCustomRows(skillRow('plugin', 'office-export'));
    const skills = await listResources({ type: 'skill' });
    expect(skills.find((i) => i.slug === 'office-export')?.skillCategory).toBe('Office Pro');

    upsertSkillCategory('plugin', 'office-export', '数据库');
    await withCustomRows(skillRow('plugin', 'office-export'));
    const categorized = await listResources({ type: 'skill' });
    expect(categorized.find((i) => i.slug === 'office-export')?.skillCategory).toBe('数据库');
  });

  it('manifest 没有 name 的插件：技能缺省分类 = 插件 id', async () => {
    seedDevPlugin('bare', undefined, ['bare-skill']);

    await withCustomRows(skillRow('plugin', 'bare-skill'));
    const skills = await listResources({ type: 'skill' });
    expect(skills.find((i) => i.slug === 'bare-skill')?.skillCategory).toBe('bare');
  });

  it('两个插件提供同名技能：取插件 id 升序第一个的插件名（与 listAllPluginSkills().find 同口径）', async () => {
    seedDevPlugin('plug-a', '甲插件', ['shared']);
    seedDevPlugin('plug-b', '乙插件', ['shared']);

    await withCustomRows(skillRow('plugin', 'shared'));
    const skills = await listResources({ type: 'skill' });
    expect(skills.find((i) => i.slug === 'shared')?.skillCategory).toBe('甲插件');
  });

  it('分类表不可读时全部落缺省且不抛', async () => {
    // 表里明明有用户值——「不可读」必须视同没有（落缺省），既不抛也不读到旧值
    upsertSkillCategory('custom', 'fx', '数据库');
    seedDevPlugin('office-pro', 'Office Pro', ['office-export']);
    await withCustomRows(skillRow('custom', 'fx'), skillRow('plugin', 'office-export'));
    vi.mocked(getSkillCategoryMap).mockImplementationOnce(() => {
      throw new Error('no such table: skill_categories');
    });

    const skills = await listResources({ type: 'skill' });
    // 同一条夹具技能行：落缺省「未分类」
    expect(skills.find((i) => i.slug === 'fx')?.skillCategory).toBe('未分类');
    // 缺省规则照常生效：插件名照常装配、系统预置照常
    expect(skills.find((i) => i.slug === 'office-export')?.skillCategory).toBe('Office Pro');
    expect(skills.find((i) => i.slug === 'code-review')?.skillCategory).toBe('系统预置');
    // 只留一条 warn
    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn).mock.calls[0]?.[0]).toMatch(/分类/);
  });

  it('插件清单读不到（如插件表不可读）：技能行仍带缺省分类，只 warn 不抛（库未就绪 → 全部落缺省）', async () => {
    // 插件确实提供 office-export——清单读不到时查不到插件名，只能落「未分类」
    seedDevPlugin('office-pro', 'Office Pro', ['office-export']);
    await withCustomRows(skillRow('custom', 'fx'), skillRow('plugin', 'office-export'));
    vi.mocked(listAllPluginSkills).mockImplementationOnce(() => {
      throw new Error('no such table: plugins');
    });

    const skills = await listResources({ type: 'skill' });
    expect(skills.find((i) => i.slug === 'fx')?.skillCategory).toBe('未分类');
    expect(skills.find((i) => i.slug === 'code-review')?.skillCategory).toBe('系统预置');
    expect(skills.find((i) => i.slug === 'office-export')?.skillCategory).toBe('未分类');
    // 只留一条 warn，且是插件清单那条（分类表读得好好的，不该替它背）
    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn).mock.calls[0]?.[0]).toMatch(/插件/);
  });

  it('分类表与插件清单互不拖累：插件清单读不到时，分类表里的用户值照常生效', async () => {
    upsertSkillCategory('custom', 'fx', '数据库');
    await withCustomRows(skillRow('custom', 'fx'));
    vi.mocked(listAllPluginSkills).mockImplementationOnce(() => {
      throw new Error('no such table: plugins');
    });

    const skills = await listResources({ type: 'skill' });
    expect(skills.find((i) => i.slug === 'fx')?.skillCategory).toBe('数据库');
  });

  it('依赖装配意外抛错（最后一道兜底）：列表照常返回、技能行不带分类，只 warn 不抛', async () => {
    await withCustomRows(skillRow('custom', 'fx'));
    vi.mocked(loadSkillCategoryDeps).mockImplementationOnce(() => {
      throw new Error('boom');
    });

    const skills = await listResources({ type: 'skill' });
    expect(skills.map((i) => i.slug).sort()).toEqual(['code-review', 'fx', 'remote']);
    expect(skills.some((i) => 'skillCategory' in i)).toBe(false);
    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn).mock.calls[0]?.[0]).toMatch(/分类/);
  });

  it('列表里没有技能行时不装配分类依赖（纯 agent / mcp 列表零额外 IO）', async () => {
    const agents = await listResources({ type: 'agent' });
    expect(agents.length).toBeGreaterThan(0);
    expect(agents.every((i) => i.type === 'agent')).toBe(true);
    expect(getSkillCategoryMap).not.toHaveBeenCalled();
    expect(listAllPluginSkills).not.toHaveBeenCalled();
  });
});

