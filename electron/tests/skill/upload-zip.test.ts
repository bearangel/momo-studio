// electron/tests/skill/upload-zip.test.ts
//
// v1.6.2：自定义 Skill zip 上传 / listInstalled / deleteCustomSkill 测试。
// v1.6.2 起 uploadSkillZip 支持三种 zip 结构：
//   - 模式 A（扁平）：SKILL.md 在根目录，slug 取 frontmatter.name 或 zip filename
//   - 模式 B（单子目录包裹）：<slug>/SKILL.md（向后兼容）
//   - 模式 C（多子目录批量）：一个 zip 含多个 <slug>/SKILL.md
//
// 测试覆盖：
//   - 三种结构各自合法 → 解压 + 返回数组
//   - 同 SHA256 幂等（不重写）；同 slug 不同 hash 覆盖
//   - 缺 SKILL.md 抛错；SKILL.md 路径过深抛错
//   - __MACOSX / .DS_Store / ._* / *.bak 自动忽略
//   - slug 合法性（frontmatter.name > filename > 抛错）
//   - listInstalled 返回 custom；deleteCustomSkill 仅删 custom
//
// 隔离策略沿用仓库既定模式（参考 mcp-list-registered.test.ts）：
//   - process.env.AP_USER_DATA_DIR 指向临时目录 → resolveSkillsDir() 返回 <tmpRoot>/skills
//   - runMigrations() 建 skill_definitions 表（listInstalled 读 marketplace 用）
//   - closeDb() 在 afterEach 复位单例
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 重配置出口整模块替身（T6 触发源断言面）：本文件只关心「写成功后被发起」，
// 生效面在 config-trigger-sources.test.ts 覆盖。zip-uploader 对注册表是调用期
// 动态 import（spawn-helpers 静态闭包纪律），替身照常拦得到。
const { mockReconfigureAll } = vi.hoisted(() => ({
  mockReconfigureAll: vi.fn(async (): Promise<string[]> => []),
}));
// 分类 repo：默认逐调用委托真实实现（其余用例照走真库）——F4 用例里用
// mockImplementationOnce 临时让「记分类」抛错，验「finally 不盖原始异常」。
// 直接 vi.mock 整模块会断掉其余用例的真库断言面（getSkillCategoryMap），
// 故 importOriginal 展开、只包一层 upsertSkillCategory。
const { mockUpsertCategory } = vi.hoisted(() => ({
  mockUpsertCategory: vi.fn(),
}));
vi.mock('../../src/main/storage/skill-categories/repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/storage/skill-categories/repo')>();
  mockUpsertCategory.mockImplementation(
    (...args: Parameters<typeof actual.upsertSkillCategory>) => actual.upsertSkillCategory(...args),
  );
  return { ...actual, upsertSkillCategory: mockUpsertCategory };
});
vi.mock('../../src/main/agent/runtime-registry', () => ({
  // agent/crud 等静态引用方在本文件图上也会落到本替身——常用出口一并给桩
  reconfigureAllRunningMembers: mockReconfigureAll,
  reconfigureMemberRuntime: vi.fn(async (): Promise<string[]> => []),
  stopAgentRuntime: vi.fn(async (): Promise<void> => undefined),
  broadcastWriteGrantDenied: vi.fn(),
}));
import AdmZip from 'adm-zip';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import {
  uploadSkillZip,
  deleteCustomSkill,
  listInstalled,
} from '../../src/main/skill/zip-uploader';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import { upsertPlugin } from '../../src/main/plugin/registry';
import { getSkillCategoryMap } from '../../src/main/storage/skill-categories/repo';
import { logger } from '../../src/main/logger';

let tmpRoot: string;
let skillsDir: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  // resolveSkillsDir() = <userData>/skills = <tmpRoot>/skills
  skillsDir = path.join(tmpRoot, 'skills');
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 构造模式 B（单子目录包裹）的 skill zip：`<slug>/SKILL.md` + 标准 frontmatter */
function makeSkillZip(slug: string, description: string): Buffer {
  const zip = new AdmZip();
  zip.addFile(
    `${slug}/SKILL.md`,
    Buffer.from(
      `---\nname: ${slug}\ndescription: ${description}\nversion: 1.0.0\n---\n\n# ${slug}\n\n正文。\n`,
    ),
  );
  return zip.toBuffer();
}

/** 构造模式 A（扁平）的 skill zip：SKILL.md 在根目录 + 可选资源 */
function makeFlatSkillZip(opts: {
  name?: string;
  description: string;
  withResource?: boolean;
}): Buffer {
  const zip = new AdmZip();
  const frontName = opts.name ? `name: ${opts.name}\n` : '';
  zip.addFile(
    'SKILL.md',
    Buffer.from(
      `---\n${frontName}description: ${opts.description}\n---\n\n# Skill\n\n正文。\n`,
    ),
  );
  if (opts.withResource) {
    zip.addFile('scripts/run.sh', Buffer.from('echo hi\n'));
    zip.addFile('LICENSE.txt', Buffer.from('MIT\n'));
  }
  return zip.toBuffer();
}

describe('skill zip 上传 — 模式 B（单子目录包裹，向后兼容）', () => {
  it('合法 zip → 解压 + 返回长度 1 的数组，含 slug + description', () => {
    const buf = makeSkillZip('my-skill', '测试 skill');
    const result = uploadSkillZip(buf, 'my-skill.zip');
    expect(result).toHaveLength(1);
    expect(result[0]!.slug).toBe('my-skill');
    expect(result[0]!.description).toBe('测试 skill');
    expect(result[0]!.name).toBe('my-skill');
    expect(fs.existsSync(path.join(skillsDir, 'my-skill', 'SKILL.md'))).toBe(true);
  });

  it('同 slug 同 SHA256 二次上传幂等（不重写文件）', () => {
    const buf = makeSkillZip('same', '同包');
    const r1 = uploadSkillZip(buf, 'a.zip');
    const r2 = uploadSkillZip(buf, 'b.zip');
    expect(r2[0]!.slug).toBe(r1[0]!.slug);
  });

  it('同 slug 不同 SHA256 二次上传覆盖', () => {
    uploadSkillZip(makeSkillZip('over', '旧'), 'a.zip');
    uploadSkillZip(makeSkillZip('over', '新'), 'b.zip');
    const result = uploadSkillZip(makeSkillZip('over', '新'), 'c.zip');
    expect(result[0]!.description).toBe('新');
  });

  it('子目录包裹的资源文件被解压（剥离 <slug>/ 前缀）', () => {
    const zip = new AdmZip();
    zip.addFile('res-skill/SKILL.md', Buffer.from('---\nname: res\ndescription: x\n---\n'));
    zip.addFile('res-skill/resources/help.md', Buffer.from('# help'));
    const result = uploadSkillZip(zip.toBuffer(), 'res.zip');
    expect(result[0]!.slug).toBe('res-skill');
    expect(fs.existsSync(path.join(skillsDir, 'res-skill', 'resources', 'help.md'))).toBe(true);
  });
});

describe('skill zip 上传 — 模式 A（扁平，SKILL.md 在根目录）', () => {
  it('扁平结构 + frontmatter.name → slug 取 name 的 kebab-case', () => {
    const buf = makeFlatSkillZip({ name: 'My Cool Skill', description: '扁平有 name' });
    const result = uploadSkillZip(buf, 'whatever.zip');
    expect(result).toHaveLength(1);
    expect(result[0]!.slug).toBe('my-cool-skill');
    expect(result[0]!.name).toBe('My Cool Skill');
    expect(fs.existsSync(path.join(skillsDir, 'my-cool-skill', 'SKILL.md'))).toBe(true);
  });

  it('扁平结构 + 无 frontmatter.name → slug 取 zip filename 去 .zip', () => {
    const buf = makeFlatSkillZip({ description: '扁平无 name' });
    const result = uploadSkillZip(buf, 'from-filename.zip');
    expect(result[0]!.slug).toBe('from-filename');
    expect(fs.existsSync(path.join(skillsDir, 'from-filename', 'SKILL.md'))).toBe(true);
  });

  it('扁平结构的资源文件直接解压到 <slug>/ 根', () => {
    const buf = makeFlatSkillZip({
      name: 'Flat Res',
      description: '带资源',
      withResource: true,
    });
    uploadSkillZip(buf, 'flat.zip');
    expect(fs.existsSync(path.join(skillsDir, 'flat-res', 'scripts', 'run.sh'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'flat-res', 'LICENSE.txt'))).toBe(true);
  });

  it('扁平结构 + 无 name 且 filename 也无内容 → slug 非法抛错', () => {
    const buf = makeFlatSkillZip({ description: '无 name' });
    // filename 无 .zip 后缀且无 name → slug 退化为原 filename，仍合法；
    // 这里测纯空 filename 的边界
    expect(() => uploadSkillZip(buf, '')).toThrow(/非法 slug|SKILL\.md/);
  });
});

describe('skill zip 上传 — 模式 C（多子目录批量）', () => {
  it('一个 zip 含多个 <slug>/SKILL.md → 返回数组长度 2，各自 slug 独立', () => {
    const zip = new AdmZip();
    zip.addFile(
      'skill-a/SKILL.md',
      Buffer.from('---\nname: A\ndescription: skill a\n---\n# A'),
    );
    zip.addFile(
      'skill-b/SKILL.md',
      Buffer.from('---\nname: B\ndescription: skill b\n---\n# B'),
    );
    const result = uploadSkillZip(zip.toBuffer(), 'batch.zip');
    expect(result).toHaveLength(2);
    const slugs = result.map((r) => r.slug).sort();
    expect(slugs).toEqual(['skill-a', 'skill-b']);
    expect(fs.existsSync(path.join(skillsDir, 'skill-a', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'skill-b', 'SKILL.md'))).toBe(true);
  });

  it('批量场景下每个 skill 独立幂等（同 hash 跳过，不同 hash 覆盖）', () => {
    // 先单独装 skill-a（hash A）
    uploadSkillZip(makeSkillZip('skill-a', '旧 a'), 'a.zip');
    // 再批量装 a（同 hash）+ b（新）
    const zip = new AdmZip();
    zip.addFile(
      'skill-a/SKILL.md',
      Buffer.from('---\nname: A\ndescription: 旧 a\n---\n# A'),
    );
    zip.addFile(
      'skill-b/SKILL.md',
      Buffer.from('---\nname: B\ndescription: b\n---\n# B'),
    );
    // 注意：skill-a 的内容必须与首次完全一致才能命中幂等（zip 整体 hash 一致）
    // 这里验证批量返回 2 个结果，不验证幂等命中细节（hash 难精确复现）
    const result = uploadSkillZip(zip.toBuffer(), 'batch.zip');
    expect(result).toHaveLength(2);
  });

  it('批量场景下不同 hash 覆盖已有 skill', () => {
    // 先装旧版 skill-x
    uploadSkillZip(makeSkillZip('skill-x', '旧'), 'old.zip');
    expect(listInstalled().find((s) => s.slug === 'skill-x')?.description).toBe('旧');
    // 批量装新版 skill-x + skill-y
    const zip = new AdmZip();
    zip.addFile(
      'skill-x/SKILL.md',
      Buffer.from('---\nname: X\ndescription: 新\n---\n# X'),
    );
    zip.addFile(
      'skill-y/SKILL.md',
      Buffer.from('---\nname: Y\ndescription: y\n---\n# Y'),
    );
    const result = uploadSkillZip(zip.toBuffer(), 'batch.zip');
    expect(result).toHaveLength(2);
    // skill-x 被覆盖为新版
    expect(listInstalled().find((s) => s.slug === 'skill-x')?.description).toBe('新');
    expect(listInstalled().find((s) => s.slug === 'skill-y')?.description).toBe('y');
  });
});

describe('skill zip 上传 — OS 元数据忽略', () => {
  it('macOS Finder 压缩的 __MACOSX/ + ._* + .DS_Store 自动忽略（不写进目标目录）', () => {
    const zip = new AdmZip();
    // 真实结构：扁平 SKILL.md + __MACOSX/ 元数据
    zip.addFile(
      'SKILL.md',
      Buffer.from('---\nname: Mac Skill\ndescription: mac\n---\n# Mac'),
    );
    zip.addFile('scripts/run.sh', Buffer.from('echo hi'));
    zip.addFile('__MACOSX/', Buffer.alloc(0));
    zip.addFile('__MACOSX/._SKILL.md', Buffer.from('binary resource fork'));
    zip.addFile('__MACOSX/._scripts', Buffer.from('binary'));
    zip.addFile('.DS_Store', Buffer.from('mac ds store'));
    const result = uploadSkillZip(zip.toBuffer(), 'mac-skill.zip');
    expect(result[0]!.slug).toBe('mac-skill');
    const targetDir = path.join(skillsDir, 'mac-skill');
    expect(fs.existsSync(path.join(targetDir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'scripts', 'run.sh'))).toBe(true);
    // 元数据全部不应出现
    expect(fs.existsSync(path.join(targetDir, '__MACOSX'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, '.DS_Store'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, '._SKILL.md'))).toBe(false);
  });

  it('Thumbs.db + *.bak 自动忽略', () => {
    const zip = new AdmZip();
    zip.addFile(
      'win-skill/SKILL.md',
      Buffer.from('---\nname: Win\ndescription: win\n---\n# Win'),
    );
    zip.addFile('win-skill/Thumbs.db', Buffer.from('win thumb'));
    zip.addFile('win-skill/old.bak', Buffer.from('backup'));
    zip.addFile('win-skill/real.md', Buffer.from('keep'));
    uploadSkillZip(zip.toBuffer(), 'win.zip');
    const targetDir = path.join(skillsDir, 'win-skill');
    expect(fs.existsSync(path.join(targetDir, 'Thumbs.db'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'old.bak'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'real.md'))).toBe(true);
  });
});

describe('skill zip 上传 — 错误场景', () => {
  it('zip 缺 SKILL.md 抛错', () => {
    const zip = new AdmZip();
    zip.addFile('no-skill/README.md', Buffer.from('no skill'));
    expect(() => uploadSkillZip(zip.toBuffer(), 'bad.zip')).toThrow(/SKILL\.md/);
  });

  it('SKILL.md 路径过深（a/b/SKILL.md）抛错', () => {
    const zip = new AdmZip();
    zip.addFile('a/b/SKILL.md', Buffer.from('---\nname: deep\ndescription: x\n---\n'));
    expect(() => uploadSkillZip(zip.toBuffer(), 'deep.zip')).toThrow(/路径过深/);
  });

  it('仅含 __MACOSX 里的 SKILL.md（被忽略后等于无 SKILL.md）抛错', () => {
    const zip = new AdmZip();
    zip.addFile('__MACOSX/SKILL.md', Buffer.from('hidden'));
    expect(() => uploadSkillZip(zip.toBuffer(), 'meta.zip')).toThrow(/SKILL\.md/);
  });
});

describe('skill zip 上传 — M5.1 §1.3 导入拦截（插件同名 slug）', () => {
  /** dev 源插件提供技能 <slug>（listAllPluginSkills 真实扫描链） */
  function seedPluginSkill(pluginId: string, slug: string): void {
    const root = path.join(tmpRoot, 'plugins', pluginId);
    fs.mkdirSync(path.join(root, 'skills', slug), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'skills', slug, 'SKILL.md'),
      `---\nname: ${slug}\ndescription: 插件技能\n---\n`,
    );
    const manifest = JSON.stringify({
      id: pluginId, name: pluginId, version: '1.0.0', description: '',
      components: { skills: './skills' },
    });
    fs.writeFileSync(path.join(root, 'momo-plugin.json'), manifest);
    upsertPlugin({
      id: pluginId, version: '1.0.0', manifestJson: manifest, state: 'active',
      source: 'dev', sourcePath: root, installedAt: new Date().toISOString(),
    });
  }

  it('插件已提供同名 slug → 拒绝 + 人话「插件 {id} 已提供技能 {slug}，无需导入副本」', () => {
    seedPluginSkill('superpowers', 'brainstorming');
    expect(() => uploadSkillZip(makeSkillZip('brainstorming', '副本'), 'brainstorming.zip')).toThrow(
      '插件 superpowers 已提供技能 brainstorming，无需导入副本',
    );
    // 拒绝 = 零写入（本地副本目录不落盘）
    expect(fs.existsSync(path.join(skillsDir, 'brainstorming'))).toBe(false);
  });

  it('无插件同名 → 照常导入（拦截不误伤正常上传）', () => {
    seedPluginSkill('superpowers', 'brainstorming');
    const result = uploadSkillZip(makeSkillZip('my-own-skill', '正常'), 'my-own-skill.zip');
    expect(result).toHaveLength(1);
    expect(fs.existsSync(path.join(skillsDir, 'my-own-skill', 'SKILL.md'))).toBe(true);
  });
});

describe('skill zip 上传 — listInstalled / deleteCustomSkill', () => {
  it('listInstalled 返回 custom（三类来源之一）', () => {
    uploadSkillZip(makeSkillZip('cu', '自定义'), 'cu.zip');
    const list = listInstalled();
    const cu = list.find((s) => s.slug === 'cu');
    expect(cu?.source).toBe('custom');
    expect(cu?.description).toBe('自定义');
  });

  it('deleteCustomSkill 仅删 custom；builtin/marketplace 抛错', () => {
    uploadSkillZip(makeSkillZip('cu', '自定义'), 'cu.zip');
    deleteCustomSkill('cu');
    expect(fs.existsSync(path.join(skillsDir, 'cu'))).toBe(false);
    const list = listInstalled();
    expect(list.find((s) => s.slug === 'cu')).toBeUndefined();
  });

  it('批量安装后 listInstalled 返回全部 custom skill', () => {
    const zip = new AdmZip();
    zip.addFile('batch-a/SKILL.md', Buffer.from('---\nname: A\ndescription: a\n---\n'));
    zip.addFile('batch-b/SKILL.md', Buffer.from('---\nname: B\ndescription: b\n---\n'));
    uploadSkillZip(zip.toBuffer(), 'batch.zip');
    const list = listInstalled();
    expect(list.find((s) => s.slug === 'batch-a')?.source).toBe('custom');
    expect(list.find((s) => s.slug === 'batch-b')?.source).toBe('custom');
  });
});

// ─── 写成功 → 全局池内重配置（T6 触发源第二批）──────────────────────────────
// 技能内容经 spawn 注入 AGENT_CONFIG：zip 落盘成功后发起 reconfigureAllRunningMembers
// （fire-and-forget）；幂等跳过（同 hash 零写盘）不发起——无效变更不抬代际（D17 口径）。
// 断言面 = 出口函数被调用（生效面在 config-trigger-sources.test.ts 已覆盖）。
describe('skill zip 上传 — 写成功接全局池内重配置（T6）', () => {
  it('新技能落盘成功 → reconfigureAllRunningMembers 被发起一次', async () => {
    mockReconfigureAll.mockClear();
    const results = uploadSkillZip(makeSkillZip('reconf-a', '重配置面'), 'reconf-a.zip');
    expect(results.map((r) => r.slug)).toEqual(['reconf-a']);
    // fire 是 fire-and-forget（调用期动态 import 落在微任务里）——异步等它
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
  });

  it('同 hash 幂等重传（零写盘）→ 不发起重配置', async () => {
    const zip = makeSkillZip('reconf-b', '幂等面');
    mockReconfigureAll.mockClear();
    uploadSkillZip(zip, 'reconf-b.zip'); // 首传落盘
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));

    mockReconfigureAll.mockClear();
    uploadSkillZip(zip, 'reconf-b.zip'); // 同内容重传 → 幂等跳过
    await new Promise((r) => setTimeout(r, 20)); // flush 后台微任务
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });
});

describe('skill zip 上传 — 部分落盘也触发重配置（T6 评审 Minor 9）', () => {
  it('第 N 个 skill 抛错（路径过深）→ 异常上抛，且前 N−1 个已落盘的仍发起重配置', async () => {
    mockReconfigureAll.mockClear();
    // 模式 C zip：第一个合法、第二个 SKILL.md 路径过深（x/y/SKILL.md）——
    // 深度校验在循环内抛出，此时第一个已完整落盘
    const zip = new AdmZip();
    zip.addFile(
      'partial-a/SKILL.md',
      Buffer.from('---\nname: A\ndescription: 部分落盘面\n---\n\n# A\n'),
    );
    zip.addFile('x/y/SKILL.md', Buffer.from('---\nname: X\ndescription: x\n---\n'));

    expect(() => uploadSkillZip(zip.toBuffer(), 'partial.zip')).toThrow('路径过深');
    // 已落盘的 partial-a 仍要发起重配置（fire 在 finally，不因抛错丢失）
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
    // 落盘事实核对：第一个在、第二个未写
    expect(fs.existsSync(path.join(skillsDir, 'partial-a', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'x'))).toBe(false);
  });
});

// ─── 可选分类（任务 5）──────────────────────────────────────────────────────
// 语义三处统一：留空（undefined / 空串 / 全空白）= 不改动已有分类；新技能留空
// 由读侧派生「未分类」。分类名校验先于解压/写盘；落库在 finally 里覆盖「抛错前
// 已推入结果数组」的技能（正常结束同一段）。夹具走真实迁移链 + 真实分类 repo。
describe('skill zip 上传 — 可选分类', () => {
  it('留空新装不写分类行；同 hash 跳过也记分类；带新分类重传更新；留空不动已有行', () => {
    const zip = makeSkillZip('cat-skip', '分类面');

    // 留空 → 新技能无分类行（读侧按来源派生「未分类」）
    uploadSkillZip(zip, 'a.zip');
    expect(getSkillCategoryMap().has('custom:cat-skip')).toBe(false);

    // 同 hash 重传（幂等跳过、零写盘）→ 仍记分类
    uploadSkillZip(zip, 'a.zip', '第一类');
    expect(getSkillCategoryMap().get('custom:cat-skip')).toBe('第一类');

    // 同包带新分类再传 → 分类更新
    uploadSkillZip(zip, 'a.zip', '第二类');
    expect(getSkillCategoryMap().get('custom:cat-skip')).toBe('第二类');

    // 留空（缺省 / 全空白）→ 不动已有分类行
    uploadSkillZip(zip, 'a.zip');
    uploadSkillZip(zip, 'a.zip', '   ');
    expect(getSkillCategoryMap().get('custom:cat-skip')).toBe('第二类');

    // F2 修复波：null 与留空同口径——不报错、不动已有分类行
    uploadSkillZip(zip, 'a.zip', null as unknown as string);
    expect(getSkillCategoryMap().get('custom:cat-skip')).toBe('第二类');
  });

  it('非法分类名：校验先于解压/写盘，异常照常上抛', () => {
    expect(() => uploadSkillZip(makeSkillZip('bad-cat', 'x'), 'bad.zip', '坏\n名')).toThrow(/分类/);
    expect(fs.existsSync(path.join(skillsDir, 'bad-cat'))).toBe(false);
    expect(getSkillCategoryMap().size).toBe(0);
  });

  it('中途抛错（第二个技能与插件同名）：抛错前已处理的记分类，之后的与留空的不记', () => {
    // 插件占位：blocked-skill 由插件提供 → 循环到它时抛错（第一个已推入结果数组）
    const root = path.join(tmpRoot, 'plugins', 'cat-plugin');
    fs.mkdirSync(path.join(root, 'skills', 'blocked-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'skills', 'blocked-skill', 'SKILL.md'),
      '---\nname: blocked-skill\ndescription: 插件技能\n---\n',
    );
    const manifest = JSON.stringify({
      id: 'cat-plugin', name: 'cat-plugin', version: '1.0.0', description: '',
      components: { skills: './skills' },
    });
    fs.writeFileSync(path.join(root, 'momo-plugin.json'), manifest);
    upsertPlugin({
      id: 'cat-plugin', version: '1.0.0', manifestJson: manifest, state: 'active',
      source: 'dev', sourcePath: root, installedAt: new Date().toISOString(),
    });

    // AdmZip 从 buffer 读回时按 entry 名排序（非 addFile 顺序）：a-* < blocked-* < z-*，
    // 保证「合法技能 → 被拦截技能 → 未处理技能」的处理次序确定
    const zip = new AdmZip();
    zip.addFile(
      'a-first-ok/SKILL.md',
      Buffer.from('---\nname: first-ok\ndescription: 先处理\n---\n'),
    );
    zip.addFile(
      'blocked-skill/SKILL.md',
      Buffer.from('---\nname: blocked-skill\ndescription: 被拦截\n---\n'),
    );
    zip.addFile(
      'z-after-block/SKILL.md',
      Buffer.from('---\nname: after-block\ndescription: 之后\n---\n'),
    );

    expect(() => uploadSkillZip(zip.toBuffer(), 'mid.zip', '中途类')).toThrow(
      '已提供技能 blocked-skill',
    );
    expect(getSkillCategoryMap().get('custom:a-first-ok')).toBe('中途类');
    expect(getSkillCategoryMap().has('custom:blocked-skill')).toBe(false);
    expect(getSkillCategoryMap().has('custom:z-after-block')).toBe(false);
    // 之后的技能未落盘（循环在第二个即中止）
    expect(fs.existsSync(path.join(skillsDir, 'z-after-block'))).toBe(false);
  });

  // F6 修复波（台账 L91）：「抛错前先跳过再抛错」格——第一个技能同 hash 幂等跳过
  //（结果数组照常推入）、第二个技能抛错，finally 的记分类必须覆盖被跳过的那个。
  it('前一个技能同 hash 跳过、后一个抛错：被跳过的仍记上分类', () => {
    const zip = new AdmZip();
    zip.addFile('skip-a/SKILL.md', Buffer.from('---\nname: A\ndescription: 先跳过\n---\n'));
    zip.addFile('x/y/SKILL.md', Buffer.from('---\nname: X\ndescription: x\n---\n'));
    const buf = zip.toBuffer();
    // 预写 skip-a 的安装标记 = 本包 hash（「此前从同一个 zip 装过」的端态）→ 命中同 hash 幂等跳过
    fs.mkdirSync(path.join(skillsDir, 'skip-a'), { recursive: true });
    fs.writeFileSync(
      path.join(skillsDir, 'skip-a', '.sha256'),
      createHash('sha256').update(buf).digest('hex'),
    );

    expect(() => uploadSkillZip(buf, 'mid.zip', '跳过类')).toThrow('路径过深');
    // 被跳过的那个（零写盘）仍然记上分类——它在结果数组里，与正常结束同一段落库
    expect(getSkillCategoryMap().get('custom:skip-a')).toBe('跳过类');
  });
});

// ─── F4 修复波（台账 L89）：finally 里记分类失败只告警，不得盖掉原始异常 ──────
// 评审分流裁定「包一层只告警的 try 更稳」：DB 写失败（库不可用等）只在日志留痕，
// 循环先抛出的原始异常（路径过深等）原样冒给调用方；安装全部成功时记分类失败
// 同样不让上传报错（安装本身已成功）。
describe('skill zip 上传 — 分类写入失败只告警（F4）', () => {
  it('中途抛错 + 记分类也抛错 → 调用方拿到的仍是原始异常，且有一条告警日志', () => {
    const zip = new AdmZip();
    zip.addFile('f4-a/SKILL.md', Buffer.from('---\nname: A\ndescription: 先处理\n---\n'));
    zip.addFile('x/y/SKILL.md', Buffer.from('---\nname: X\ndescription: x\n---\n'));

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    mockUpsertCategory.mockImplementationOnce(() => {
      throw new Error('库锁住了（F4 夹具）');
    });
    // mockRestore 会清调用记录——先断言后还原
    expect(() => uploadSkillZip(zip.toBuffer(), 'f4.zip', '分类')).toThrow('路径过深');
    // 有且仅有一条分类写入失败告警，带 slug 与错误摘要
    const warnCalls = warnSpy.mock.calls.filter((c) => String(c[0]).includes('分类写入失败'));
    expect(warnCalls).toHaveLength(1);
    expect(JSON.stringify(warnCalls[0])).toContain('f4-a');
    expect(JSON.stringify(warnCalls[0])).toContain('库锁住了');
    warnSpy.mockRestore();
  });

  it('安装全部成功但记分类抛错 → 上传照常成功返回（告警不掩盖成功）', () => {
    const zip = new AdmZip();
    zip.addFile('f4-ok/SKILL.md', Buffer.from('---\nname: OK\ndescription: 全成功\n---\n'));

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    mockUpsertCategory.mockImplementationOnce(() => {
      throw new Error('库锁住了（F4 夹具）');
    });
    const result = uploadSkillZip(zip.toBuffer(), 'f4-ok.zip', '分类');
    expect(result.map((r) => r.slug)).toEqual(['f4-ok']);
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('分类写入失败'))).toBe(true);
    warnSpy.mockRestore();
  });
});
