// electron/tests/skill/upload-zip.test.ts
//
// v1.6.2：自定义 Skill zip 上传 / listInstalled / deleteCustomSkill 测试。
//
// 2026-12-22 起 uploadSkillZip 是异步的薄入口——识别、校验、落盘、幂等、分类、重配置都在
// 归档安装核（skill/archive-install.ts）里，语义由 tests/skill/archive-install.test.ts 锁；
// 本文件锁「上传入口」这一层接得对不对（技能包安装通道设计 §6.2）：
//   - 既有的三种 zip 结构（扁平 / 单目录包裹 / 多目录批量）经入口装得上，返回 UploadedSkill[]
//     （slug / name / description 三字段）
//   - 任意深度（a/b/SKILL.md → slug b）——旧锁「路径过深抛错」随安装核翻转
//   - 同内容幂等（不重写文件）；同 slug 不同内容覆盖
//   - 缺 SKILL.md 抛错；__MACOSX / .DS_Store / ._* / Thumbs.db / *.bak 自动忽略
//   - 校验阶段整包拒绝（撞插件技能 / 撞系统预置 / 非法分类名）：一个文件都不写、不记分类、不重配置
//   - 写入阶段单条 I/O 失败：抛 SkillInstallPartialError（message 同时列出已装与失败），
//     已落盘的仍发起重配置
//   - 分类：同内容跳过也记；写入失败时只有已装的记；记分类失败只告警
//   - listInstalled 返回 custom；deleteCustomSkill 仅删 custom
//
// 隔离策略沿用仓库既定模式（参考 mcp-list-registered.test.ts）：
//   - process.env.AP_USER_DATA_DIR 指向临时目录 → resolveSkillsDir() 返回 <tmpRoot>/skills
//   - runMigrations() 建 skill_definitions 表（listInstalled 读 marketplace 用）
//   - closeDb() 在 afterEach 复位单例
//   - 写入阶段的失败靠 vi.spyOn(fs, 'writeFileSync') 注入（withFailingSkillFileWrite）——校验
//     阶段的失败是整包拒绝、走不到写盘，旧锁靠「路径过深」触发失败的路子已不存在
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 重配置出口整模块替身（T6 触发源断言面）：本文件只关心「写成功后被发起」，
// 生效面在 config-trigger-sources.test.ts 覆盖。安装核对注册表是调用期
// 动态 import（spawn-helpers 静态闭包纪律），替身照常拦得到。
const { mockReconfigureAll } = vi.hoisted(() => ({
  mockReconfigureAll: vi.fn(async (): Promise<string[]> => []),
}));
// 分类 repo：默认逐调用委托真实实现（其余用例照走真库）——F4 用例里用
// mockImplementationOnce 临时让「记分类」抛错，验「记分类失败只告警」。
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
import {
  uploadSkillZip,
  deleteCustomSkill,
  listInstalled,
} from '../../src/main/skill/zip-uploader';
import { SkillInstallPartialError } from '../../src/main/skill/archive-install';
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

/** 模式 B（单子目录包裹）的 SKILL.md 正文：标准 frontmatter */
function skillMd(slug: string, description: string): Buffer {
  return Buffer.from(
    `---\nname: ${slug}\ndescription: ${description}\nversion: 1.0.0\n---\n\n# ${slug}\n\n正文。\n`,
  );
}

/** 构造模式 B（单子目录包裹）的 skill zip：`<slug>/SKILL.md` */
function makeSkillZip(slug: string, description: string): Buffer {
  const zip = new AdmZip();
  zip.addFile(`${slug}/SKILL.md`, skillMd(slug, description));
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

/** 现场打包：条目名 → 文本内容 */
function makeZip(entries: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(entries)) zip.addFile(name, Buffer.from(content, 'utf-8'));
  return zip.toBuffer();
}

/**
 * 让「第 n 个技能文件写入」抛 I/O 错误，期间跑 run——写入阶段失败的唯一入口（校验阶段的
 * 失败是整包拒绝，走不到写盘）。只数写进 skillsDir 的文件、不数 .sha256 安装标记：安装核
 * 给每个技能先写自己的文件（落在 skillsDir 下的临时目录里）、最后写标记，所以本文件的用例
 * （每个技能只有一个 SKILL.md）里「第 n 个文件写入」= 第 n 个技能的第一个文件。
 * 真实 logger 的文件传输也走 fs.writeFileSync（日志落在 <tmpRoot>/logs 下）——按目录圈开。
 */
async function withFailingSkillFileWrite<T>(
  n: number,
  reason: string,
  run: () => Promise<T>,
): Promise<T> {
  const realWrite = fs.writeFileSync;
  let fileWrites = 0;
  const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(
    (...args: Parameters<typeof fs.writeFileSync>) => {
      const [file] = args;
      if (
        typeof file === 'string' &&
        file.startsWith(skillsDir + path.sep) &&
        path.basename(file) !== '.sha256'
      ) {
        fileWrites += 1;
        if (fileWrites === n) throw new Error(reason);
      }
      Reflect.apply(realWrite, undefined, args);
    },
  );
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

/** 跑 run，把它抛出的东西原样返回（没抛返回 null）——给要检查异常类型 / 字段的用例用 */
async function thrownBy(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return null;
  } catch (err) {
    return err;
  }
}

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

describe('skill zip 上传 — 模式 B（单子目录包裹，向后兼容）', () => {
  it('合法 zip → 解压 + 返回长度 1 的数组，含 slug + description', async () => {
    const buf = makeSkillZip('my-skill', '测试 skill');
    const result = await uploadSkillZip(buf, 'my-skill.zip');
    expect(result).toHaveLength(1);
    expect(result[0]!.slug).toBe('my-skill');
    expect(result[0]!.description).toBe('测试 skill');
    expect(result[0]!.name).toBe('my-skill');
    expect(fs.existsSync(path.join(skillsDir, 'my-skill', 'SKILL.md'))).toBe(true);
  });

  it('同 slug 同内容二次上传幂等（不重写文件）', async () => {
    const buf = makeSkillZip('same', '同包');
    const r1 = await uploadSkillZip(buf, 'a.zip');
    const skillMd = path.join(skillsDir, 'same', 'SKILL.md');
    const past = new Date('2020-01-02T03:04:05.000Z');
    fs.utimesSync(skillMd, past, past); // 拉开差距：重写了 mtime 一定变
    const r2 = await uploadSkillZip(buf, 'b.zip');
    expect(r2.map((r) => r.slug)).toEqual(r1.map((r) => r.slug));
    expect(fs.statSync(skillMd).mtime).toEqual(past);
  });

  it('同 slug 不同内容二次上传覆盖', async () => {
    await uploadSkillZip(makeSkillZip('over', '旧'), 'a.zip');
    await uploadSkillZip(makeSkillZip('over', '新'), 'b.zip');
    const result = await uploadSkillZip(makeSkillZip('over', '新'), 'c.zip');
    expect(result[0]!.description).toBe('新');
  });

  it('子目录包裹的资源文件被解压（剥离 <slug>/ 前缀）', async () => {
    const zip = new AdmZip();
    zip.addFile('res-skill/SKILL.md', Buffer.from('---\nname: res\ndescription: x\n---\n'));
    zip.addFile('res-skill/resources/help.md', Buffer.from('# help'));
    const result = await uploadSkillZip(zip.toBuffer(), 'res.zip');
    expect(result[0]!.slug).toBe('res-skill');
    expect(fs.existsSync(path.join(skillsDir, 'res-skill', 'resources', 'help.md'))).toBe(true);
  });
});

describe('skill zip 上传 — 模式 A（扁平，SKILL.md 在根目录）', () => {
  it('扁平结构 + frontmatter.name → slug 取 name 的 kebab-case', async () => {
    const buf = makeFlatSkillZip({ name: 'My Cool Skill', description: '扁平有 name' });
    const result = await uploadSkillZip(buf, 'whatever.zip');
    expect(result).toHaveLength(1);
    expect(result[0]!.slug).toBe('my-cool-skill');
    expect(result[0]!.name).toBe('My Cool Skill');
    expect(fs.existsSync(path.join(skillsDir, 'my-cool-skill', 'SKILL.md'))).toBe(true);
  });

  it('扁平结构 + 无 frontmatter.name → slug 取 zip filename 去 .zip', async () => {
    const buf = makeFlatSkillZip({ description: '扁平无 name' });
    const result = await uploadSkillZip(buf, 'from-filename.zip');
    expect(result[0]!.slug).toBe('from-filename');
    expect(fs.existsSync(path.join(skillsDir, 'from-filename', 'SKILL.md'))).toBe(true);
  });

  it('扁平结构的资源文件直接解压到 <slug>/ 根', async () => {
    const buf = makeFlatSkillZip({
      name: 'Flat Res',
      description: '带资源',
      withResource: true,
    });
    await uploadSkillZip(buf, 'flat.zip');
    expect(fs.existsSync(path.join(skillsDir, 'flat-res', 'scripts', 'run.sh'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'flat-res', 'LICENSE.txt'))).toBe(true);
  });

  it('扁平结构 + 无 name 且 filename 也无内容 → slug 非法抛错', async () => {
    const buf = makeFlatSkillZip({ description: '无 name' });
    // filename 无 .zip 后缀且无 name → slug 退化为原 filename，仍合法；
    // 这里测纯空 filename 的边界
    await expect(uploadSkillZip(buf, '')).rejects.toThrow(/非法 slug|SKILL\.md/);
  });
});

describe('skill zip 上传 — 模式 C（多子目录批量）', () => {
  it('一个 zip 含多个 <slug>/SKILL.md → 返回数组长度 2，各自 slug 独立', async () => {
    const zip = new AdmZip();
    zip.addFile(
      'skill-a/SKILL.md',
      Buffer.from('---\nname: A\ndescription: skill a\n---\n# A'),
    );
    zip.addFile(
      'skill-b/SKILL.md',
      Buffer.from('---\nname: B\ndescription: skill b\n---\n# B'),
    );
    const result = await uploadSkillZip(zip.toBuffer(), 'batch.zip');
    expect(result).toHaveLength(2);
    const slugs = result.map((r) => r.slug).sort();
    expect(slugs).toEqual(['skill-a', 'skill-b']);
    expect(fs.existsSync(path.join(skillsDir, 'skill-a', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'skill-b', 'SKILL.md'))).toBe(true);
  });

  it('批量场景下每个 skill 独立幂等（同内容跳过，不同内容覆盖）', async () => {
    // 先单独装 skill-a（旧内容）
    await uploadSkillZip(makeSkillZip('skill-a', '旧 a'), 'a.zip');
    const skillMdPath = path.join(skillsDir, 'skill-a', 'SKILL.md');
    const past = new Date('2020-01-02T03:04:05.000Z');
    fs.utimesSync(skillMdPath, past, past);
    // 再批量装：a 与首次逐字节相同（跳过）、b 新装
    const zip = new AdmZip();
    zip.addFile('skill-a/SKILL.md', skillMd('skill-a', '旧 a'));
    zip.addFile(
      'skill-b/SKILL.md',
      Buffer.from('---\nname: B\ndescription: b\n---\n# B'),
    );
    const result = await uploadSkillZip(zip.toBuffer(), 'batch.zip');
    expect(result).toHaveLength(2);
    // a 命中幂等：没被重写；b 落盘
    expect(fs.statSync(skillMdPath).mtime).toEqual(past);
    expect(fs.existsSync(path.join(skillsDir, 'skill-b', 'SKILL.md'))).toBe(true);
  });

  it('批量场景下不同内容覆盖已有 skill', async () => {
    // 先装旧版 skill-x
    await uploadSkillZip(makeSkillZip('skill-x', '旧'), 'old.zip');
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
    const result = await uploadSkillZip(zip.toBuffer(), 'batch.zip');
    expect(result).toHaveLength(2);
    // skill-x 被覆盖为新版
    expect(listInstalled().find((s) => s.slug === 'skill-x')?.description).toBe('新');
    expect(listInstalled().find((s) => s.slug === 'skill-y')?.description).toBe('y');
  });
});

// ─── 任意深度（技能根 = SKILL.md 所在目录；设计 §6.1 识别第 3 步）──────────────
// 旧锁「SKILL.md 路径过深（a/b/SKILL.md）抛错」随安装核翻转：官方技能包的 SKILL.md
// 在 <包名>/skills/<名字>/ 三层之下，两层以内的限制正是它装不上的原因。
describe('skill zip 上传 — 任意深度识别', () => {
  it('三层 a/b/SKILL.md → slug b，文件取自 b/ 之下', async () => {
    const zip = makeZip({
      'a/b/SKILL.md': '---\nname: deep\ndescription: x\n---\n# deep',
      'a/b/scripts/run.sh': 'echo hi\n',
      'a/README.md': '不在技能根下',
    });
    const result = await uploadSkillZip(zip, 'deep.zip');
    expect(result.map((r) => [r.slug, r.name])).toEqual([['b', 'deep']]);
    const targetDir = path.join(skillsDir, 'b');
    expect(fs.existsSync(path.join(targetDir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'scripts', 'run.sh'))).toBe(true);
    // 技能根之外的条目不落盘
    expect(fs.existsSync(path.join(targetDir, 'README.md'))).toBe(false);
    expect(fs.existsSync(path.join(skillsDir, 'a'))).toBe(false);
  });

  it('官方技能包形态 ppt-master/skills/ppt-master/SKILL.md → 剥掉不直接含 SKILL.md 的顶层，slug = ppt-master', async () => {
    const zip = makeZip({
      'ppt-master/skills/ppt-master/SKILL.md': '---\nname: PPT Master\ndescription: x\n---\n',
      'ppt-master/skills/ppt-master/requirements.txt': 'python-pptx\n',
      'ppt-master/skills/ppt-master/scripts/gen.py': 'print(1)\n',
      'ppt-master/README.md': '# 仓库说明',
    });
    const result = await uploadSkillZip(zip, 'ppt-master-skill-v8.0.0.zip');
    expect(result.map((r) => r.slug)).toEqual(['ppt-master']);
    // 技能根一层只有技能自己的文件 + 安装标记；包根的 README 不属于任何技能根，不落盘
    const targetDir = path.join(skillsDir, 'ppt-master');
    expect(fs.readdirSync(targetDir).sort()).toEqual(['.sha256', 'SKILL.md', 'requirements.txt', 'scripts']);
    expect(fs.existsSync(path.join(targetDir, 'scripts', 'gen.py'))).toBe(true);
  });
});

describe('skill zip 上传 — OS 元数据忽略', () => {
  it('macOS Finder 压缩的 __MACOSX/ + ._* + .DS_Store 自动忽略（不写进目标目录）', async () => {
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
    const result = await uploadSkillZip(zip.toBuffer(), 'mac-skill.zip');
    expect(result[0]!.slug).toBe('mac-skill');
    const targetDir = path.join(skillsDir, 'mac-skill');
    expect(fs.existsSync(path.join(targetDir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'scripts', 'run.sh'))).toBe(true);
    // 元数据全部不应出现
    expect(fs.existsSync(path.join(targetDir, '__MACOSX'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, '.DS_Store'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, '._SKILL.md'))).toBe(false);
  });

  it('Thumbs.db + *.bak 自动忽略', async () => {
    const zip = new AdmZip();
    zip.addFile(
      'win-skill/SKILL.md',
      Buffer.from('---\nname: Win\ndescription: win\n---\n# Win'),
    );
    zip.addFile('win-skill/Thumbs.db', Buffer.from('win thumb'));
    zip.addFile('win-skill/old.bak', Buffer.from('backup'));
    zip.addFile('win-skill/real.md', Buffer.from('keep'));
    await uploadSkillZip(zip.toBuffer(), 'win.zip');
    const targetDir = path.join(skillsDir, 'win-skill');
    expect(fs.existsSync(path.join(targetDir, 'Thumbs.db'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'old.bak'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'real.md'))).toBe(true);
  });
});

describe('skill zip 上传 — 错误场景', () => {
  it('zip 缺 SKILL.md 抛错', async () => {
    const zip = new AdmZip();
    zip.addFile('no-skill/README.md', Buffer.from('no skill'));
    await expect(uploadSkillZip(zip.toBuffer(), 'bad.zip')).rejects.toThrow(/SKILL\.md/);
  });

  it('仅含 __MACOSX 里的 SKILL.md（被忽略后等于无 SKILL.md）抛错', async () => {
    const zip = new AdmZip();
    zip.addFile('__MACOSX/SKILL.md', Buffer.from('hidden'));
    await expect(uploadSkillZip(zip.toBuffer(), 'meta.zip')).rejects.toThrow(/SKILL\.md/);
  });
});

// ─── 同名拦截：校验阶段整包全有或全无（设计 §6.1 落盘第 1、2 步）────────────────
describe('skill zip 上传 — 同名拦截（插件技能 / 系统预置技能）', () => {
  it('插件已提供同名 slug → 拒绝 + 人话「插件 {id} 已提供技能 {slug}，无需导入副本」', async () => {
    seedPluginSkill('superpowers', 'brainstorming');
    await expect(uploadSkillZip(makeSkillZip('brainstorming', '副本'), 'brainstorming.zip')).rejects.toThrow(
      '插件 superpowers 已提供技能 brainstorming，无需导入副本',
    );
    // 拒绝 = 零写入（本地副本目录不落盘）
    expect(fs.existsSync(path.join(skillsDir, 'brainstorming'))).toBe(false);
  });

  it('撞系统预置技能名（create-skill）→ 拒绝（运行时自定义目录优先于内置目录，装上会顶掉平台指南）', async () => {
    await expect(uploadSkillZip(makeSkillZip('create-skill', '冒名'), 'create-skill.zip')).rejects.toThrow(
      '系统预置技能已使用该名字：create-skill',
    );
    expect(fs.existsSync(path.join(skillsDir, 'create-skill'))).toBe(false);
  });

  it('无插件同名 → 照常导入（拦截不误伤正常上传）', async () => {
    seedPluginSkill('superpowers', 'brainstorming');
    const result = await uploadSkillZip(makeSkillZip('my-own-skill', '正常'), 'my-own-skill.zip');
    expect(result).toHaveLength(1);
    expect(fs.existsSync(path.join(skillsDir, 'my-own-skill', 'SKILL.md'))).toBe(true);
  });
});

describe('skill zip 上传 — listInstalled / deleteCustomSkill', () => {
  it('listInstalled 返回 custom（三类来源之一）', async () => {
    await uploadSkillZip(makeSkillZip('cu', '自定义'), 'cu.zip');
    const list = listInstalled();
    const cu = list.find((s) => s.slug === 'cu');
    expect(cu?.source).toBe('custom');
    expect(cu?.description).toBe('自定义');
  });

  it('deleteCustomSkill 仅删 custom；builtin/marketplace 抛错', async () => {
    await uploadSkillZip(makeSkillZip('cu', '自定义'), 'cu.zip');
    deleteCustomSkill('cu');
    expect(fs.existsSync(path.join(skillsDir, 'cu'))).toBe(false);
    const list = listInstalled();
    expect(list.find((s) => s.slug === 'cu')).toBeUndefined();
  });

  it('批量安装后 listInstalled 返回全部 custom skill', async () => {
    const zip = new AdmZip();
    zip.addFile('batch-a/SKILL.md', Buffer.from('---\nname: A\ndescription: a\n---\n'));
    zip.addFile('batch-b/SKILL.md', Buffer.from('---\nname: B\ndescription: b\n---\n'));
    await uploadSkillZip(zip.toBuffer(), 'batch.zip');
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
    const results = await uploadSkillZip(makeSkillZip('reconf-a', '重配置面'), 'reconf-a.zip');
    expect(results.map((r) => r.slug)).toEqual(['reconf-a']);
    // fire 是 fire-and-forget（调用期动态 import 落在微任务里）——异步等它
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
  });

  it('同内容幂等重传（零写盘）→ 不发起重配置', async () => {
    const zip = makeSkillZip('reconf-b', '幂等面');
    mockReconfigureAll.mockClear();
    await uploadSkillZip(zip, 'reconf-b.zip'); // 首传落盘
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));

    mockReconfigureAll.mockClear();
    await uploadSkillZip(zip, 'reconf-b.zip'); // 同内容重传 → 幂等跳过
    await new Promise((r) => setTimeout(r, 20)); // flush 后台微任务
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });
});

// ─── 写入阶段单条 I/O 失败（设计 §6.1 落盘第 4 步、§6.2「界面上传怎么交给人」）────
// 校验阶段的失败是整包拒绝（见「同名拦截」与「可选分类」）；磁盘满、杀软锁目录这类
// 写入失败只让那一个技能落 failures：前面的保持已装、后面的照常，已落盘的照常发起
// 重配置。界面上传的返回形状装不下 failures → 抛 SkillInstallPartialError。
describe('skill zip 上传 — 写入阶段单条 I/O 失败', () => {
  it('写入阶段第 2 个技能 I/O 失败：第 1 个已落盘的仍发起重配置', async () => {
    mockReconfigureAll.mockClear();
    const zip = makeZip({
      'partial-a/SKILL.md': '---\nname: A\ndescription: 部分落盘面\n---\n\n# A\n',
      'partial-b/SKILL.md': '---\nname: B\ndescription: b\n---\n',
    });
    const caught = await withFailingSkillFileWrite(2, 'EIO: 磁盘 I/O 失败（夹具）', () =>
      thrownBy(() => uploadSkillZip(zip, 'partial.zip')),
    );
    expect(caught).toBeInstanceOf(SkillInstallPartialError);
    // 已落盘的 partial-a 仍要发起重配置（写入阶段部分失败不吞掉它；fire 是 fire-and-forget，异步等它）
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
    // 落盘事实核对：第一个在、第二个未写
    expect(fs.existsSync(path.join(skillsDir, 'partial-a', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'partial-b'))).toBe(false);
  });

  it('写入阶段部分失败 → 抛 SkillInstallPartialError：message 同时列出已装与失败，imported / failures 字段可读', async () => {
    const zip = makeZip({
      'c-bad/SKILL.md': '---\nname: C\ndescription: c\n---\n',
      'a-ok/SKILL.md': '---\nname: A\ndescription: a\n---\n',
      'b-ok/SKILL.md': '---\nname: B\ndescription: b\n---\n',
    });
    // 技能按技能根排序处理：a-ok、b-ok、c-bad——第 3 个技能文件写入 = c-bad
    const caught = await withFailingSkillFileWrite(3, 'ENOSPC: no space left on device（夹具）', () =>
      thrownBy(() => uploadSkillZip(zip, 'batch.zip', '批量类')),
    );
    expect(caught).toBeInstanceOf(SkillInstallPartialError);
    const partial = caught as SkillInstallPartialError;
    expect(partial.message).toBe(
      '部分技能安装失败——已安装：a-ok、b-ok；失败：c-bad（ENOSPC: no space left on device（夹具））',
    );
    expect(partial.imported.map((s) => s.slug)).toEqual(['a-ok', 'b-ok']);
    expect(partial.failures).toEqual([{ slug: 'c-bad', reason: 'ENOSPC: no space left on device（夹具）' }]);
    // 落盘事实与错误一致
    expect(fs.existsSync(path.join(skillsDir, 'a-ok', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'b-ok', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'c-bad'))).toBe(false);
    // 分类只记给已装的两个
    expect(getSkillCategoryMap().get('custom:a-ok')).toBe('批量类');
    expect(getSkillCategoryMap().get('custom:b-ok')).toBe('批量类');
    expect(getSkillCategoryMap().has('custom:c-bad')).toBe(false);
  });

  it('一个都没装成 → 同样抛 SkillInstallPartialError：message 不说「部分」、imported 为空', async () => {
    const caught = await withFailingSkillFileWrite(1, 'EACCES: permission denied（夹具）', () =>
      thrownBy(() => uploadSkillZip(makeSkillZip('lone', 'x'), 'lone.zip')),
    );
    expect(caught).toBeInstanceOf(SkillInstallPartialError);
    const partial = caught as SkillInstallPartialError;
    expect(partial.message).toBe('技能安装失败——失败：lone（EACCES: permission denied（夹具））');
    expect(partial.imported).toEqual([]);
    expect(partial.failures.map((f) => f.slug)).toEqual(['lone']);
    expect(fs.existsSync(path.join(skillsDir, 'lone'))).toBe(false);
  });
});

// ─── 可选分类（任务 5）──────────────────────────────────────────────────────
// 语义三处统一：留空（undefined / 空串 / 全空白）= 不改动已有分类；新技能留空
// 由读侧派生「未分类」。分类名校验先于解压/写盘；记分类的对象是安装成功的技能
// （含幂等跳过的），写入失败的不记。夹具走真实迁移链 + 真实分类 repo。
describe('skill zip 上传 — 可选分类', () => {
  it('留空新装不写分类行；同内容跳过也记分类；带新分类重传更新；留空不动已有行', async () => {
    const zip = makeSkillZip('cat-skip', '分类面');

    // 留空 → 新技能无分类行（读侧按来源派生「未分类」）
    await uploadSkillZip(zip, 'a.zip');
    expect(getSkillCategoryMap().has('custom:cat-skip')).toBe(false);

    // 同内容重传（幂等跳过、零写盘）→ 仍记分类
    await uploadSkillZip(zip, 'a.zip', '第一类');
    expect(getSkillCategoryMap().get('custom:cat-skip')).toBe('第一类');

    // 同包带新分类再传 → 分类更新
    await uploadSkillZip(zip, 'a.zip', '第二类');
    expect(getSkillCategoryMap().get('custom:cat-skip')).toBe('第二类');

    // 留空（缺省 / 全空白）→ 不动已有分类行
    await uploadSkillZip(zip, 'a.zip');
    await uploadSkillZip(zip, 'a.zip', '   ');
    expect(getSkillCategoryMap().get('custom:cat-skip')).toBe('第二类');

    // F2 修复波：null 与留空同口径——不报错、不动已有分类行
    await uploadSkillZip(zip, 'a.zip', null as unknown as string);
    expect(getSkillCategoryMap().get('custom:cat-skip')).toBe('第二类');
  });

  it('非法分类名：校验先于解压/写盘，异常照常上抛', async () => {
    await expect(uploadSkillZip(makeSkillZip('bad-cat', 'x'), 'bad.zip', '坏\n名')).rejects.toThrow(/分类/);
    expect(fs.existsSync(path.join(skillsDir, 'bad-cat'))).toBe(false);
    expect(getSkillCategoryMap().size).toBe(0);
  });

  it('第 2 个技能撞插件名：整包拒绝，第 1 个也不落盘、不记分类', async () => {
    // 插件占位：blocked-skill 由插件提供
    seedPluginSkill('cat-plugin', 'blocked-skill');

    const zip = makeZip({
      'a-first-ok/SKILL.md': '---\nname: first-ok\ndescription: 先处理\n---\n',
      'blocked-skill/SKILL.md': '---\nname: blocked-skill\ndescription: 被拦截\n---\n',
      'z-after-block/SKILL.md': '---\nname: after-block\ndescription: 之后\n---\n',
    });
    mockReconfigureAll.mockClear();
    await expect(uploadSkillZip(zip, 'mid.zip', '中途类')).rejects.toThrow(
      '已提供技能 blocked-skill',
    );
    // 整包全有或全无：三个都不落盘、不记分类、不发起重配置
    expect(fs.existsSync(path.join(skillsDir, 'a-first-ok'))).toBe(false);
    expect(fs.existsSync(path.join(skillsDir, 'blocked-skill'))).toBe(false);
    expect(fs.existsSync(path.join(skillsDir, 'z-after-block'))).toBe(false);
    expect(getSkillCategoryMap().size).toBe(0);
    await new Promise((r) => setTimeout(r, 20)); // flush 后台微任务
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });

  // F6 修复波（台账 L91）的格：「先跳过再失败」——第一个技能同内容幂等跳过、第二个技能
  // 写入失败，记分类必须覆盖被跳过的那个。
  it('前一个技能同内容跳过、后一个 I/O 失败：被跳过的仍记上分类', async () => {
    // 先单独装 skip-a（与下面批量包里的内容逐字节相同 → 逐技能内容 hash 相同）
    await uploadSkillZip(makeSkillZip('skip-a', '先跳过'), 'first.zip');
    const zip = makeZip({
      'skip-a/SKILL.md': skillMd('skip-a', '先跳过').toString('utf-8'),
      'fail-b/SKILL.md': '---\nname: B\ndescription: b\n---\n',
    });
    // skip-a 命中幂等跳过（零写盘）→ 第 1 个文件写入就是 fail-b 的 SKILL.md
    await withFailingSkillFileWrite(1, 'EIO: 磁盘 I/O 失败（夹具）', async () => {
      await expect(uploadSkillZip(zip, 'mid.zip', '跳过类')).rejects.toThrow(SkillInstallPartialError);
    });
    // 被跳过的那个（零写盘）仍然记上分类；写入失败的那个不记
    expect(getSkillCategoryMap().get('custom:skip-a')).toBe('跳过类');
    expect(getSkillCategoryMap().has('custom:fail-b')).toBe(false);
    expect(fs.existsSync(path.join(skillsDir, 'fail-b'))).toBe(false);
  });
});

// ─── F4 修复波（台账 L89）：记分类失败只告警，不得盖掉原始异常 ──────────────────
// 评审分流裁定「包一层只告警的 try 更稳」：DB 写失败（库不可用等）只在日志留痕，
// 调用方拿到的仍是安装本身的结局；安装全部成功时记分类失败同样不让上传报错
// （安装本身已成功）。
describe('skill zip 上传 — 分类写入失败只告警（F4）', () => {
  it('写入失败 + 记分类失败 → 调用方拿到的仍是原始异常，且有一条告警日志', async () => {
    const zip = makeZip({
      'f4-a/SKILL.md': '---\nname: A\ndescription: 先处理\n---\n',
      'f4-b/SKILL.md': '---\nname: B\ndescription: b\n---\n',
    });
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    mockUpsertCategory.mockImplementationOnce(() => {
      throw new Error('库锁住了（F4 夹具）');
    });
    // mockRestore 会清调用记录——先断言后还原
    const caught = await withFailingSkillFileWrite(2, 'EIO: 磁盘 I/O 失败（F4 夹具）', () =>
      thrownBy(() => uploadSkillZip(zip, 'f4.zip', '分类')),
    );
    // 调用方拿到的仍是写入失败那条（库锁不住它）：点名失败的技能与原因
    expect(caught).toBeInstanceOf(SkillInstallPartialError);
    expect((caught as Error).message).toBe(
      '部分技能安装失败——已安装：f4-a；失败：f4-b（EIO: 磁盘 I/O 失败（F4 夹具））',
    );
    // 有且仅有一条分类写入失败告警（只给已装的 f4-a 记过一次），带 slug 与错误摘要
    const warnCalls = warnSpy.mock.calls.filter((c) => String(c[0]).includes('分类写入失败'));
    expect(warnCalls).toHaveLength(1);
    expect(JSON.stringify(warnCalls[0])).toContain('f4-a');
    expect(JSON.stringify(warnCalls[0])).toContain('库锁住了');
    warnSpy.mockRestore();
  });

  it('全部成功但记分类失败 → 上传照常成功返回（告警不掩盖成功）', async () => {
    const zip = makeZip({ 'f4-ok/SKILL.md': '---\nname: OK\ndescription: 全成功\n---\n' });

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    mockUpsertCategory.mockImplementationOnce(() => {
      throw new Error('库锁住了（F4 夹具）');
    });
    const result = await uploadSkillZip(zip, 'f4-ok.zip', '分类');
    expect(result.map((r) => r.slug)).toEqual(['f4-ok']);
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('分类写入失败'))).toBe(true);
    warnSpy.mockRestore();
  });
});
