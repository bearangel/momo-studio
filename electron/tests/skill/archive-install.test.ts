// electron/tests/skill/archive-install.test.ts
//
// 归档安装核（skill/archive-install.ts）与基础助手（skill/skill-archive-base.ts）测试
// （技能包安装通道设计 2026-12-22 §6.1）。
//
// 测试覆盖：
//   - scanSkillArchive：zip / repo 两条剥顶层规则、根级 / 嵌套 / 批量技能根、逐技能内容 hash、
//     frontmatter 字段不是字符串、目录条目冒充 SKILL.md、解压后总量上限（在读任何条目数据之前判、
//     恰好到上限不抛）、非法归档、载荷损坏、元数据 / .git / `..` 条目、
//     非法 slug（空 / 含 .. / 含分隔符 / 目录名为 .）
//   - 解析前的归档预检（终审修复波，I1 / R41）：只读中央目录数条目数与 adm-zip 将补建的缺失祖先目录数，
//     条目数 / 目录数 / 每包技能数 / 将落盘字节（嵌套技能根的放大）四项上界各一条拒绝点与一条边界、
//     zip64 记录、中央目录损坏、预检次序（源码读取型）、与 adm-zip 实际补建数的对照锁
//   - validateSkillPlans：撞插件技能 / 撞系统预置 / 包内重名 → 抛中文错误；合法不抛
//   - installSkillArchive：落盘形状与 topLevel、幂等跳过（mtime 不变）、覆盖全量替换、
//     换入「挪开 → 换入 → 再删」（换入失败恢复旧版本、挪开失败旧版本原样、挪开目录最终删除、
//     删不掉只告警）、残留按龄清扫（≥ 1 小时回收、1 小时内的不动、校验失败的包不触发）、
//     校验失败零写入、分类（imported 含 skipped 记、failures 不记、记分类失败只告警）、
//     写入中途失败（旧版本原样保留、无 .tmp- 残留、单条失败不中断、已落盘的发起重配置）、
//     分批让出事件循环
//   - SkillInstallPartialError：message 同时列出已装与失败
//   - 契约锁：zip-uploader 再导出的四个助手与 base 是同一函数引用；base 的叶子约束；
//     archive-install 对 agent/runtime-registry 只有调用期动态 import
//
// 隔离策略照 tests/skill/upload-zip.test.ts：AP_USER_DATA_DIR 指向临时目录 + runMigrations()，
// afterEach 里 closeDb() 并删临时目录。解析 / 剥顶层 / hash / 落盘 / 分类落库全部走真实实现
// （真实文件系统、真库）；三处替身都是进程边界——runtime-registry（重配置出口，T6 触发源
// 断言面）、日志（只静音）、分类 repo（默认逐调用委托真实实现，只有「记分类抛错只告警」
// 用例让一次调用抛错）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 重配置出口整模块替身（T6 触发源断言面）：本文件只关心「写成功后被发起」，生效面在
// config-trigger-sources.test.ts 覆盖。安装核对注册表是调用期动态 import，替身照常拦得到；
// agent/crud 等静态引用方在本文件图上也会落到本替身——常用出口一并给桩。
const { mockReconfigureAll } = vi.hoisted(() => ({
  mockReconfigureAll: vi.fn(async (): Promise<string[]> => []),
}));
// 分类 repo：默认逐调用委托真实实现（其余用例照走真库）——「记分类抛错只告警」用例里用
// mockImplementationOnce 临时让「记分类」抛错。直接 vi.mock 整模块会断掉其余用例的
// 真库断言面（getSkillCategoryMap），故 importOriginal 展开、只包一层 upsertSkillCategory。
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
  reconfigureAllRunningMembers: mockReconfigureAll,
  reconfigureMemberRuntime: vi.fn(async (): Promise<string[]> => []),
  stopAgentRuntime: vi.fn(async (): Promise<void> => undefined),
  broadcastWriteGrantDenied: vi.fn(),
}));
// 只静音日志（每条用例跑完整条迁移链会打近百行「Applying migration」）——库、目录全部真实
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import AdmZip from 'adm-zip';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as base from '../../src/main/skill/skill-archive-base';
import * as zipUploader from '../../src/main/skill/zip-uploader';
import {
  MAX_SKILL_ARCHIVE_BYTES,
  MAX_SKILL_ARCHIVE_ENTRIES,
  MAX_SKILL_ARCHIVE_MISSING_DIRS,
  MAX_SKILL_UNPACKED_BYTES,
  MAX_SKILLS_PER_ARCHIVE,
  assertArchiveEntryBudget,
  countArchiveEntries,
  listBuiltinSkillSlugs,
} from '../../src/main/skill/skill-archive-base';
import {
  SkillInstallPartialError,
  __setArchiveLimitsForTest,
  __setUnpackedLimitForTest,
  installSkillArchive,
  scanSkillArchive,
  validateSkillPlans,
  type InstalledSkill,
  type InstallOutcome,
  type SkillPlan,
} from '../../src/main/skill/archive-install';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import { upsertPlugin } from '../../src/main/plugin/registry';
import { getSkillCategoryMap } from '../../src/main/storage/skill-categories/repo';
import { logger } from '../../src/main/logger';

let tmpRoot: string;
let skillsDir: string;
/** src/main/skill 的路径——归档预检的次序锁（源码读取型）用；模块纪律那组有自己的同名局部量 */
const SKILL_SRC_DIR = path.resolve(__dirname, '../../src/main/skill');

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-archive-install-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  // 不传 skillsDir 时的默认落点：resolveSkillsDir() = <userData>/skills = <tmpRoot>/skills
  skillsDir = path.join(tmpRoot, 'skills');
  mockReconfigureAll.mockClear();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 现场打包一个 zip：条目名 → 文本内容（照 tests/skill/git-import.test.ts） */
function makeArchive(entries: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(entries)) zip.addFile(name, Buffer.from(content, 'utf-8'));
  return zip.toBuffer();
}

const SKILL_MD = (name: string, desc: string) =>
  `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(desc)}\n---\n\n正文 ${name}\n`;

/**
 * 构造 entry 名是「adm-zip addFile 会归一化掉」的原始形态的 zip（`..` 段、`./`、`//`、
 * 反斜杠目录名——真实世界里来自别的打包工具，解析后原样保留）：先用等长占位段打包，再对
 * buffer 做等长二进制替换（偏移与 filename length 字段零漂移）。entry 名在 zip 内出现两次
 * （local header + central directory），替换计数不符即抛错——防压缩数据意外碰撞导致静默污染。
 * 照 tests/skill/git-import.test.ts 的 makeArchiveWithDotDot。
 */
function makeArchiveWithRawNames(
  patch: readonly [from: string, to: string],
  entries: Record<string, string>,
): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(entries)) zip.addFile(name, Buffer.from(content, 'utf-8'));
  const buf = zip.toBuffer();
  const from = Buffer.from(patch[0], 'utf-8');
  const to = Buffer.from(patch[1], 'utf-8');
  if (from.length !== to.length) throw new Error('占位符与替换串必须等长');
  const names = Object.keys(entries);
  const expected = names.reduce((n, name) => n + name.split(patch[0]).length - 1, 0) * 2;
  let idx = 0;
  let patched = 0;
  while ((idx = buf.indexOf(from, idx)) !== -1) {
    to.copy(buf, idx);
    idx += from.length;
    patched += 1;
  }
  if (patched !== expected) {
    throw new Error(`占位符替换数异常：期望 ${expected} 实际 ${patched}（占位符与压缩数据冲突，请换 token）`);
  }
  return buf;
}

/** dev 源插件提供技能 <slug>（listAllPluginSkills 真实扫描链，照 tests/skill/upload-zip.test.ts） */
function seedPluginSkill(pluginId: string, slug: string): void {
  const root = path.join(tmpRoot, 'plugins', pluginId);
  fs.mkdirSync(path.join(root, 'skills', slug), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'skills', slug, 'SKILL.md'),
    `---\nname: ${slug}\ndescription: 插件技能\n---\n`,
  );
  const manifest = JSON.stringify({
    id: pluginId,
    name: pluginId,
    version: '1.0.0',
    description: '',
    components: { skills: './skills' },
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

/**
 * 构造 STORED（不压缩）条目的 zip，可把条目头的声明大小（uncompressed size）改成谎报的值：
 * STORED 的实际长度 = 压缩数据的长度，读的时候不受声明约束——压缩包可以对声明的解压后大小撒谎。
 * 分两步：先按真实大小打包（STORED），读回后只改声明大小再序列化（compressedSize / crc 保持真实，
 * 条目照样读得出来）。declaredSize 为 null 时不改（如实声明）。
 */
function makeStoredArchive(entries: Record<string, Buffer>, declaredSize: number | null): Buffer {
  const zip = new AdmZip();
  for (const [name, data] of Object.entries(entries)) {
    zip.addFile(name, data);
    zip.getEntry(name)!.header.method = 0; // STORED
  }
  const reparsed = new AdmZip(zip.toBuffer());
  if (declaredSize !== null) {
    for (const name of Object.keys(entries)) reparsed.getEntry(name)!.header.size = declaredSize;
  }
  return reparsed.toBuffer();
}

/** skillsDir 下的临时目录残留（落盘途中崩溃 / 失败后不该留） */
function tmpLeftovers(dir: string = skillsDir): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.startsWith('.tmp-'));
}

describe('scanSkillArchive', () => {
  it("zip 来源：'my-skill/SKILL.md' 不剥顶层，slug = my-skill", () => {
    const plans = scanSkillArchive(
      makeArchive({ 'my-skill/SKILL.md': SKILL_MD('My Skill', 'd'), 'my-skill/scripts/a.py': 'x' }),
      'pkg',
      'zip',
    );
    expect(plans.map((p) => p.slug)).toEqual(['my-skill']);
    expect(plans[0]!.name).toBe('My Skill');
    expect(plans[0]!.fileCount).toBe(2);
    // 这个例子里 frontmatter name 的 kebab 形式恰好也是 my-skill——光看 slug 分不出剥没剥，
    // 技能根（dirPrefix）才是「不剥」的直接证据：剥了会变成根级（''）
    expect(plans[0]!.dirPrefix).toBe('my-skill/');
  });

  it("zip 来源：'ppt-master/skills/ppt-master/SKILL.md' 剥顶层，slug = ppt-master；顶层 README 不入技能", () => {
    const skillMd = SKILL_MD('PPT Master', '做 PPT');
    const plans = scanSkillArchive(
      makeArchive({
        'ppt-master/skills/ppt-master/SKILL.md': skillMd,
        'ppt-master/skills/ppt-master/scripts/a.py': 'print(1)',
        'ppt-master/README.md': '# 仓库说明',
      }),
      'ppt-master-skill-v8.0.0.zip',
      'zip',
    );
    expect(plans).toHaveLength(1);
    expect(plans[0]!.slug).toBe('ppt-master');
    // 剥掉的是仓库顶层 ppt-master/（目录名恰好与技能同名，仍要看技能根）
    expect(plans[0]!.dirPrefix).toBe('skills/ppt-master/');
    // fileCount / bytes 只数 skills/ppt-master/ 之下——仓库根的 README 不属于任何技能
    expect(plans[0]!.fileCount).toBe(2);
    expect(plans[0]!.bytes).toBe(Buffer.byteLength(skillMd) + Buffer.byteLength('print(1)'));
    expect(plans[0]!.description).toBe('做 PPT');
  });

  it("repo 来源：'repo-main/skills/ppt-master/SKILL.md' → ppt-master；'repo-main/SKILL.md'（顶层直接含）→ 根级", () => {
    const nested = scanSkillArchive(
      makeArchive({
        'repo-main/skills/ppt-master/SKILL.md': SKILL_MD('PPT Master', 'd'),
        'repo-main/README.md': '# x',
      }),
      'ppt-master',
      'repo',
    );
    expect(nested.map((p) => p.slug)).toEqual(['ppt-master']);
    expect(nested[0]!.dirPrefix).toBe('skills/ppt-master/');
    expect(nested[0]!.fileCount).toBe(1);

    // 归档必带「仓库-分支/」顶层：顶层直接含 SKILL.md 也剥——剥完是根级技能，slug 取 frontmatter name
    const wrapped = scanSkillArchive(
      makeArchive({
        'repo-main/SKILL.md': SKILL_MD('My Skill', 'd'),
        'repo-main/scripts/a.py': 'x',
      }),
      'repo-main',
      'repo',
    );
    expect(wrapped.map((p) => p.slug)).toEqual(['my-skill']);
    expect(wrapped[0]!.dirPrefix).toBe('');
    expect(wrapped[0]!.fileCount).toBe(2);
  });

  it('根级 SKILL.md：slug 取 name 的 kebab；无 name 用 label', () => {
    const flat = { 'SKILL.md': '---\ndescription: d\n---\n正文', 'assets/a.md': '# a' };
    expect(scanSkillArchive(makeArchive(flat), 'pkg', 'zip')[0]!.slug).toBe('pkg');
    // 标签带 .zip 后缀时去掉（设计 §6.1 识别第 3 步）
    expect(scanSkillArchive(makeArchive(flat), 'pkg.zip', 'zip')[0]!.slug).toBe('pkg');
    // 有 name：取 name 的 kebab 形式，标签不参与
    expect(scanSkillArchive(makeArchive({ 'SKILL.md': SKILL_MD('Cool Tool', 'd') }), 'pkg', 'zip')[0]!.slug).toBe(
      'cool-tool',
    );
    // 根级技能的文件集 = 整包
    expect(scanSkillArchive(makeArchive(flat), 'pkg', 'zip')[0]!.fileCount).toBe(2);
  });

  it('frontmatter 的 name / description 不是字符串（YAML 写成数字 / 列表）→ 当没有：slug 落到 label、description 为空，不抛', () => {
    const plans = scanSkillArchive(
      makeArchive({ 'SKILL.md': '---\nname: 123\ndescription: [a, b]\n---\n正文', 'x.txt': 'x' }),
      'pkg',
      'zip',
    );
    expect(plans[0]!.slug).toBe('pkg');
    expect(plans[0]!.name).toBe('pkg');
    expect(plans[0]!.description).toBe('');
  });

  it('frontmatter 文档不是对象（---\\nnull\\n--- 解析出 null）→ 当没有：name 回落 slug、description 为空，不抛', () => {
    // 根级技能（顶层平铺两个条目，没有包裹可剥）：name 取不到，slug 与 name 都落到 label
    const plans = scanSkillArchive(
      makeArchive({ 'SKILL.md': '---\nnull\n---\n正文', 'x.txt': 'x' }),
      'pkg',
      'zip',
    );
    expect(plans[0]!.slug).toBe('pkg');
    expect(plans[0]!.name).toBe('pkg');
    expect(plans[0]!.description).toBe('');
    expect(plans[0]!.fileCount).toBe(2);
  });

  it("批量：'a/SKILL.md' + 'b/SKILL.md' → 两个技能", () => {
    const plans = scanSkillArchive(
      makeArchive({
        'b/SKILL.md': SKILL_MD('B', '技能 b'),
        'a/SKILL.md': SKILL_MD('A', '技能 a'),
        'a/scripts/a.sh': 'echo a',
      }),
      'pkg',
      'zip',
    );
    expect(plans.map((p) => [p.slug, p.dirPrefix, p.fileCount])).toEqual([
      ['a', 'a/', 2],
      ['b', 'b/', 1],
    ]);
    expect(plans[1]!.description).toBe('技能 b');
  });

  it("嵌套技能根：'a/SKILL.md' 与 'a/b/SKILL.md' → 两个，a 的文件集含 b/", () => {
    const plans = scanSkillArchive(
      makeArchive({
        'a/SKILL.md': SKILL_MD('A', '外层'),
        'a/notes.md': 'n',
        'a/b/SKILL.md': SKILL_MD('B', '内层'),
        'a/b/c.md': 'c',
      }),
      'pkg',
      'zip',
    );
    expect(plans.map((p) => p.slug)).toEqual(['a', 'b']);
    const outer = plans.find((p) => p.slug === 'a')!;
    const inner = plans.find((p) => p.slug === 'b')!;
    expect(outer.fileCount).toBe(4); // SKILL.md + notes.md + b/SKILL.md + b/c.md
    expect(inner.fileCount).toBe(2);
    expect(outer.hash).not.toBe(inner.hash);
  });

  it('hash 是逐技能内容 hash：相对路径排序后「路径\\0内容\\0」串接的 SHA-256，与条目顺序和包里的位置无关', () => {
    const skillMd = SKILL_MD('X', 'd');
    const here = scanSkillArchive(
      makeArchive({
        'repo-main/skills/x/b.txt': 'B',
        'repo-main/skills/x/SKILL.md': skillMd,
        'repo-main/skills/x/a.txt': 'A',
        'repo-main/README.md': '包里别的文件不影响这个技能的 hash',
      }),
      'repo-main',
      'repo',
    );
    const there = scanSkillArchive(
      makeArchive({
        'other-repo-main/x/a.txt': 'A',
        'other-repo-main/x/SKILL.md': skillMd,
        'other-repo-main/x/b.txt': 'B',
      }),
      'other-repo-main',
      'repo',
    );
    // 独立按算法算一遍（排序：SKILL.md < a.txt < b.txt）
    const h = crypto.createHash('sha256');
    for (const [rel, data] of [['SKILL.md', skillMd], ['a.txt', 'A'], ['b.txt', 'B']] as const) {
      h.update(rel);
      h.update('\0');
      h.update(data);
      h.update('\0');
    }
    expect(here[0]!.hash).toBe(h.digest('hex'));
    expect(here[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(there[0]!.hash).toBe(here[0]!.hash);
  });

  it("SKILL.md 是目录条目 → 不当成技能根；整包没有真技能 → 抛「未发现 SKILL.md」", () => {
    const zip = new AdmZip();
    zip.addFile('a/SKILL.md/', Buffer.alloc(0)); // 尾斜杠 = 目录条目，不是文件
    zip.addFile('a/README.md', Buffer.from('x'));
    expect(() => scanSkillArchive(zip.toBuffer(), 'a.zip', 'zip')).toThrow(
      '未发现 SKILL.md（要求压缩包内含 SKILL.md 文件）',
    );
  });

  it('空归档（只有目录条目 / 元数据）→ 抛「未发现 SKILL.md」', () => {
    const zip = new AdmZip();
    zip.addFile('empty/', Buffer.alloc(0));
    zip.addFile('.DS_Store', Buffer.from('junk'));
    expect(() => scanSkillArchive(zip.toBuffer(), 'empty.zip', 'zip')).toThrow(/未发现 SKILL\.md/);
  });

  it('解压后总量超过 MAX_SKILL_UNPACKED_BYTES → 抛「解压后超过上限」，且不读任何条目数据', () => {
    // 条目头把解压后大小谎报成 2GiB（归档本身只有几十字节）；再把载荷弄坏——
    // 真去读数据 adm-zip 会先报 CRC 错。拿到的是上限错误 = 判定发生在读任何条目数据之前。
    const zip = new AdmZip();
    zip.addFile('big/SKILL.md', Buffer.from(SKILL_MD('Big', '谎报解压后大小')));
    zip.getEntry('big/SKILL.md')!.header.size = 2 * 1024 * 1024 * 1024;
    const buf = zip.toBuffer();
    const payloadOffset = 30 /* local file header */ + buf.readUInt16LE(26) /* filename length */ + 4;
    buf.writeUInt8(buf.readUInt8(payloadOffset) ^ 0xff, payloadOffset);
    // 对照：这个载荷确实读不出来
    expect(() => new AdmZip(buf).getEntry('big/SKILL.md')!.getData()).toThrow();
    expect(() => scanSkillArchive(buf, 'big.zip', 'zip')).toThrow('压缩包解压后超过上限（1GB）');
  });

  it('解压后总量恰好等于上限 → 不抛（超过才抛）', () => {
    const zip = new AdmZip();
    zip.addFile('edge/SKILL.md', Buffer.from(SKILL_MD('Edge', '恰好到上限')));
    zip.getEntry('edge/SKILL.md')!.header.size = MAX_SKILL_UNPACKED_BYTES;
    expect(scanSkillArchive(zip.toBuffer(), 'edge.zip', 'zip').map((p) => p.slug)).toEqual(['edge']);
  });

  it('归档超过 MAX_SKILL_ARCHIVE_BYTES（100MB）→ 抛「压缩包超过大小上限」，不去解析、不落盘', async () => {
    const oversized = Buffer.alloc(MAX_SKILL_ARCHIVE_BYTES + 1);
    expect(() => scanSkillArchive(oversized, 'x.zip', 'zip')).toThrow('压缩包超过大小上限（100MB）');
    await expect(installSkillArchive(oversized, 'x.zip', 'zip', { skillsDir })).rejects.toThrow(
      '压缩包超过大小上限（100MB）',
    );
    expect(fs.existsSync(skillsDir)).toBe(false);
    // 恰好到上限的归档不被这一道拦（后面的解析会报「不是有效的压缩包」，说明已经放行到解析）
    expect(() => scanSkillArchive(Buffer.alloc(MAX_SKILL_ARCHIVE_BYTES), 'x.zip', 'zip')).toThrow('不是有效的压缩包');
  });

  it('条目声明大小为 0 却带数据 → 抛人话错误、不读条目数据', () => {
    // adm-zip 的解压上限只在声明值 > 0 时生效（maxOutputLength），CRC 又以压缩包自己的中央目录为准：
    // 把声明大小写成 0 就能无上限地整个解压。先把条目头的声明大小改成 0，再把载荷弄坏——
    // 真去读数据会得到 CRC 错；拿到的是「不可信」那一句 = 判定发生在读条目数据之前。
    const zip = new AdmZip();
    zip.addFile('zero/SKILL.md', Buffer.from(SKILL_MD('Zero', '声明 0 却带数据')));
    const reparsed = new AdmZip(zip.toBuffer());
    expect(reparsed.getEntry('zero/SKILL.md')!.header.compressedSize).toBeGreaterThan(2);
    reparsed.getEntry('zero/SKILL.md')!.header.size = 0;
    const buf = reparsed.toBuffer();
    const payloadOffset = 30 /* local file header */ + buf.readUInt16LE(26) /* filename length */ + 4;
    buf.writeUInt8(buf.readUInt8(payloadOffset) ^ 0xff, payloadOffset);
    expect(() => new AdmZip(buf).getEntry('zero/SKILL.md')!.getData()).toThrow(); // 对照：载荷确实读不出来
    expect(() => scanSkillArchive(buf, 'zero.zip', 'zip')).toThrow(
      '压缩包不可信：条目 zero/SKILL.md 声明大小为 0 却带有数据',
    );

    // 真正的空文件不误伤，两种写法：adm-zip 自己写出的（size 0、压缩数据 0 字节），以及别的打包工具
    // 写出的空 DEFLATE 流（压缩数据恰 2 字节）——规则里的「> 2」就是为它留的
    const withEmpty = new AdmZip();
    withEmpty.addFile('honest/SKILL.md', Buffer.from(SKILL_MD('Honest', 'd')));
    withEmpty.addFile('honest/empty.txt', Buffer.alloc(0));
    withEmpty.addFile('honest/deflated-empty.txt', Buffer.from([0x03, 0x00]));
    withEmpty.getEntry('honest/deflated-empty.txt')!.header.method = 0; // 这 2 个字节原样存放
    const reparsedEmpty = new AdmZip(withEmpty.toBuffer());
    const deflatedEmpty = reparsedEmpty.getEntry('honest/deflated-empty.txt')!;
    deflatedEmpty.header.method = 8; // 再改成「空 DEFLATE 条目」：声明 0、压缩数据 2 字节
    deflatedEmpty.header.size = 0;
    deflatedEmpty.header.crc = 0; // 空数据的 CRC32 是 0
    expect(deflatedEmpty.header.compressedSize).toBe(2);
    const honestPlan = scanSkillArchive(reparsedEmpty.toBuffer(), 'honest.zip', 'zip')[0]!;
    expect(honestPlan.fileCount).toBe(3);
    expect(honestPlan.bytes).toBe(Buffer.byteLength(SKILL_MD('Honest', 'd')));
  });

  it('实际解压量累计超过上限 → 抛（STORED 条目谎报小 size：实际长度 = 压缩数据长度，声明管不着）', () => {
    // 三个 STORED 条目各声明 1 字节，实际解出 600 + 600 + SKILL.md
    const entries = {
      'liar/a.bin': Buffer.alloc(600, 0x61),
      'liar/b.bin': Buffer.alloc(600, 0x61),
      'liar/SKILL.md': Buffer.from(SKILL_MD('Liar', 'd')),
    };
    const actualBytes = 600 + 600 + Buffer.byteLength(SKILL_MD('Liar', 'd'));
    // 上限做成测试可注入的小值：1000 字节。谎报的归档声明合计只有 3 字节——前两道闸都放行，
    // 靠读取时的实际累计拦下
    __setUnpackedLimitForTest(1000);
    try {
      expect(() => scanSkillArchive(makeStoredArchive(entries, 1), 'liar.zip', 'zip')).toThrow(
        '压缩包解压后超过上限（1000 字节）',
      );
      // 对照：同一份归档如实声明（合计 1240）在同一上限下被前一道闸拦下
      expect(() => scanSkillArchive(makeStoredArchive(entries, null), 'liar.zip', 'zip')).toThrow(
        '压缩包解压后超过上限（1000 字节）',
      );
    } finally {
      __setUnpackedLimitForTest(undefined);
    }
    // 恢复缺省上限之后两份都能读，实际字节数照实统计
    expect(scanSkillArchive(makeStoredArchive(entries, 1), 'liar.zip', 'zip')[0]!.bytes).toBe(actualBytes);
    expect(scanSkillArchive(makeStoredArchive(entries, null), 'liar.zip', 'zip')[0]!.bytes).toBe(actualBytes);
  });

  it('不是 zip 的字节 → 抛「不是有效的压缩包」', () => {
    expect(() => scanSkillArchive(Buffer.from('<html>'), 'x', 'zip')).toThrow(/不是有效的压缩包/);
    expect(() => scanSkillArchive(Buffer.from('<html>'), 'x', 'zip')).toThrow(/^不是有效的压缩包：.+$/);
  });

  it('条目载荷损坏 → 抛「无法解压」并点名条目（不是 adm-zip 的英文异常）', () => {
    const zip = new AdmZip();
    zip.addFile('broken/SKILL.md', Buffer.from(SKILL_MD('Broken', '载荷损坏')));
    const buf = zip.toBuffer();
    const payloadOffset = 30 /* local file header */ + buf.readUInt16LE(26) /* filename length */ + 4;
    buf.writeUInt8(buf.readUInt8(payloadOffset) ^ 0xff, payloadOffset);
    expect(() => scanSkillArchive(buf, 'broken.zip', 'zip')).toThrow(/^无法解压压缩包内的条目 broken\/SKILL\.md：/);
  });

  it('OS 元数据与 .git 段忽略；entry 名含 .. 的条目不计入', () => {
    // qz/ 占位 → 二进制替换为 ../（adm-zip addFile 会归一化掉 ..）。
    // 目录名与 name 的 kebab 形式取同一个值：本用例只考条目过滤，不绑「zip 来源剥不剥顶层」
    const skillMd = SKILL_MD('Skill', 'd');
    const plans = scanSkillArchive(
      makeArchiveWithRawNames(['qz/', '../'], {
        'skill/SKILL.md': skillMd,
        'skill/real.txt': 'keep',
        'skill/.DS_Store': 'junk',
        'skill/Thumbs.db': 'junk',
        'skill/._real.txt': 'junk',
        'skill/old.txt.bak': 'junk',
        'skill/.git/config': 'junk',
        'skill/nested/.git/HEAD': 'junk',
        'skill/qz/qz/secret.txt': 'escaped',
        '__MACOSX/skill/._SKILL.md': 'junk',
      }),
      'skill.zip',
      'zip',
    );
    expect(plans).toHaveLength(1);
    expect(plans[0]!.slug).toBe('skill');
    expect(plans[0]!.fileCount).toBe(2);
    expect(plans[0]!.bytes).toBe(Buffer.byteLength(skillMd) + Buffer.byteLength('keep'));
  });

  it('非法 slug（空 / 含 .. / 含路径分隔符 / 目录名为 .）→ 抛「非法 slug：…」', () => {
    // 根级无 frontmatter name：slug 落到 label
    const flat = { 'SKILL.md': '---\ndescription: d\n---\n正文' };
    expect(() => scanSkillArchive(makeArchive(flat), '', 'zip')).toThrow('非法 slug：(空)');
    expect(() => scanSkillArchive(makeArchive(flat), 'my..pkg', 'zip')).toThrow('非法 slug：my..pkg');
    expect(() => scanSkillArchive(makeArchive(flat), 'a/b', 'zip')).toThrow('非法 slug：a/b');
    // 目录名是 .（条目名 x/./SKILL.md，放在第二层——剥不剥顶层都轮到它当 slug）：
    // <skillsDir>/<slug> 就会落在上一级，绝不能当成合法 slug
    expect(() =>
      scanSkillArchive(
        makeArchiveWithRawNames(['QZQ', '/./'], { 'xQZQSKILL.md': SKILL_MD('Dot', 'd') }),
        'dot.zip',
        'zip',
      ),
    ).toThrow('非法 slug：.');
    // 目录名为空（条目名 a//SKILL.md）
    expect(() =>
      scanSkillArchive(makeArchiveWithRawNames(['qq', '//'], { 'aqqSKILL.md': SKILL_MD('Empty', 'd') }), 'empty.zip', 'zip'),
    ).toThrow('非法 slug：(空)');
    // 目录名含反斜杠（条目名 aa\bb/SKILL.md）；根级另放一个文件，顶层就不止一个条目、没有包裹可剥
    expect(() =>
      scanSkillArchive(
        makeArchiveWithRawNames(
          ['zzqzz', 'aa\\bb'],
          { 'zzqzz/SKILL.md': SKILL_MD('Backslash', 'd'), 'README.md': '# 仓库说明' },
        ),
        'bs.zip',
        'zip',
      ),
    ).toThrow('非法 slug：aa\\bb');
  });

  it('点开头的 slug 拒绝（装进去 listInstalled 不列，名字恰为 .tmp-… 还会被按龄清扫当残留删掉）', () => {
    // 来源一：嵌套目录名以点开头（根级另放一个文件，顶层就不止一个条目、没有包裹可剥——
    // 本用例只考「点开头」，不绑「zip 来源剥不剥顶层」）
    expect(() =>
      scanSkillArchive(makeArchive({ '.foo/SKILL.md': SKILL_MD('Foo', 'd'), 'README.md': '# x' }), 'pkg', 'zip'),
    ).toThrow('非法 slug：.foo（不能以点开头）');
    // 来源二：根级无 frontmatter name，slug 落到 label
    expect(() =>
      scanSkillArchive(makeArchive({ 'SKILL.md': '---\ndescription: d\n---\n正文' }), '.foo.zip', 'zip'),
    ).toThrow('非法 slug：.foo（不能以点开头）');
    // 判定在写盘之前：目标目录不会被建出来
    expect(fs.existsSync(skillsDir)).toBe(false);
  });
});

/** ───────────────────────── 归档预检（解析前的上界）用的夹具 ─────────────────────────
 * 照终审的实验脚本 final-review-evidence/exp3.cjs、exp5.cjs 的拼法手工拼 zip：不经 adm-zip 的
 * 对象模型与压缩，几万个条目也在毫秒级。全部 STORED、0 字节——这些归档都在解析之前被拒，
 * 条目数据永远不被读；要被真正识别的 zip64 小归档另用 wrapInZip64 包 adm-zip 现造的包。 */

const SIG_LOCAL = 0x04034b50;
const SIG_CEN = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_RECORD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

interface RawZip {
  buf: Buffer;
  /** EOCD（22 字节）的偏移 */
  eocdOffset: number;
  /** zip64 EOCD 记录（56 字节）的偏移；非 zip64 归档为 -1 */
  zip64RecordOffset: number;
}

/**
 * 手工拼一个合法 zip（全部 STORED、0 字节条目，名字用 UTF-8 写入）。条目数 > 0xffff 或
 * opts.zip64 为真时带 zip64 EOCD 记录 + 定位符，EOCD 的条目数 / 目录大小 / 目录偏移写哨兵。
 * 返回各段偏移，供「弄坏某个字段」的用例按位置改写。
 */
function buildRawZip(names: string[], opts: { zip64?: boolean } = {}): RawZip {
  const need64 = opts.zip64 === true || names.length > 0xffff;
  const nameBytes = names.reduce((n, name) => n + Buffer.byteLength(name), 0);
  const buf = Buffer.alloc(names.length * 30 + nameBytes + names.length * 46 + nameBytes + (need64 ? 56 + 20 : 0) + 22);
  const localOffsets: number[] = [];
  let o = 0;
  for (const name of names) {
    const nb = Buffer.from(name, 'utf8');
    localOffsets.push(o);
    buf.writeUInt32LE(SIG_LOCAL, o);
    buf.writeUInt16LE(20, o + 4);
    buf.writeUInt16LE(0, o + 6);
    buf.writeUInt16LE(0, o + 8);
    buf.writeUInt16LE(0, o + 10);
    buf.writeUInt16LE(0, o + 12);
    buf.writeUInt16LE(nb.length, o + 26);
    nb.copy(buf, o + 30);
    o += 30 + nb.length;
  }
  const cenStart = o;
  names.forEach((name, i) => {
    const nb = Buffer.from(name, 'utf8');
    buf.writeUInt32LE(SIG_CEN, o);
    buf.writeUInt16LE(20, o + 4);
    buf.writeUInt16LE(20, o + 6);
    buf.writeUInt16LE(nb.length, o + 28);
    buf.writeUInt32LE(localOffsets[i]!, o + 42);
    nb.copy(buf, o + 46);
    o += 46 + nb.length;
  });
  const cenSize = o - cenStart;
  let zip64RecordOffset = -1;
  if (need64) {
    zip64RecordOffset = o;
    buf.writeUInt32LE(SIG_ZIP64_RECORD, o);
    buf.writeBigUInt64LE(44n, o + 4);
    buf.writeUInt16LE(45, o + 12);
    buf.writeUInt16LE(45, o + 14);
    buf.writeBigUInt64LE(BigInt(names.length), o + 24);
    buf.writeBigUInt64LE(BigInt(names.length), o + 32);
    buf.writeBigUInt64LE(BigInt(cenSize), o + 40);
    buf.writeBigUInt64LE(BigInt(cenStart), o + 48);
    o += 56;
    buf.writeUInt32LE(SIG_ZIP64_LOCATOR, o);
    buf.writeBigUInt64LE(BigInt(zip64RecordOffset), o + 8);
    buf.writeUInt32LE(1, o + 16);
    o += 20;
  }
  const eocdOffset = o;
  buf.writeUInt32LE(SIG_EOCD, o);
  buf.writeUInt16LE(need64 ? 0xffff : names.length, o + 8);
  buf.writeUInt16LE(need64 ? 0xffff : names.length, o + 10);
  buf.writeUInt32LE(need64 ? 0xffffffff : cenSize, o + 12);
  buf.writeUInt32LE(need64 ? 0xffffffff : cenStart, o + 16);
  expect(o + 22).toBe(buf.length);
  return { buf, eocdOffset, zip64RecordOffset };
}

/**
 * 给 adm-zip 现造的包（EOCD 恒在末尾 22 字节、无注释）外面加一层 zip64：记录 + 定位符插在 EOCD 之前。
 * recordEntries 是 zip64 记录里写的条目数；sentinel 为真时把 EOCD 的条目数 / 目录大小 / 目录偏移改成哨兵
 * （标准 zip64 形态），为假时 EOCD 保持原值（adm-zip 不看哨兵，看的是 EOCD 前 20 字节有没有定位符）。
 */
function wrapInZip64(zip: Buffer, recordEntries: number, opts: { sentinel: boolean }): RawZip {
  const srcEocd = zip.length - 22;
  expect(zip.readUInt32LE(srcEocd)).toBe(SIG_EOCD);
  expect(zip.readUInt16LE(srcEocd + 20)).toBe(0);
  const cenSize = zip.readUInt32LE(srcEocd + 12);
  const cenStart = zip.readUInt32LE(srcEocd + 16);
  const out = Buffer.alloc(zip.length + 56 + 20);
  zip.copy(out, 0, 0, srcEocd);
  let o = srcEocd;
  const zip64RecordOffset = o;
  out.writeUInt32LE(SIG_ZIP64_RECORD, o);
  out.writeBigUInt64LE(44n, o + 4);
  out.writeUInt16LE(45, o + 12);
  out.writeUInt16LE(45, o + 14);
  out.writeBigUInt64LE(BigInt(recordEntries), o + 24);
  out.writeBigUInt64LE(BigInt(recordEntries), o + 32);
  out.writeBigUInt64LE(BigInt(cenSize), o + 40);
  out.writeBigUInt64LE(BigInt(cenStart), o + 48);
  o += 56;
  out.writeUInt32LE(SIG_ZIP64_LOCATOR, o);
  out.writeBigUInt64LE(BigInt(zip64RecordOffset), o + 8);
  out.writeUInt32LE(1, o + 16);
  o += 20;
  zip.copy(out, o, srcEocd);
  if (opts.sentinel) {
    out.writeUInt16LE(0xffff, o + 8);
    out.writeUInt16LE(0xffff, o + 10);
    out.writeUInt32LE(0xffffffff, o + 12);
    out.writeUInt32LE(0xffffffff, o + 16);
  }
  return { buf: out, eocdOffset: o, zip64RecordOffset };
}

/** adm-zip 解析一个归档实际建了多少 ZipEntry 对象：真条目数 + 它补建的缺失祖先目录数 */
function admZipObjectCounts(buf: Buffer): { entries: number; missingDirs: number } {
  const zip = new AdmZip(buf);
  // getEntries() 触发加载，返回的是滤掉补建项的真条目；getEntryCount() 加载后 = entryList.length（含补建项）
  const real = zip.getEntries().length;
  return { entries: real, missingDirs: zip.getEntryCount() - real };
}

describe('归档预检：解析之前的条目与目录上界（终审 I1，R41）', () => {
  /** 把三个新上限换成用例里的小值，用完在 finally 里恢复 */
  function withLimits<T>(limits: { entries?: number; missingDirs?: number; skills?: number }, run: () => T): T {
    __setArchiveLimitsForTest(limits);
    try {
      return run();
    } finally {
      __setArchiveLimitsForTest(undefined);
    }
  }

  it('条目数超过上限 → 抛人话、带数字；不解析（载荷弄坏也读不到）、零写入', async () => {
    // 6 个条目、上限 5。没有这道闸时 6 个条目的包照常解析并识别出一个技能——闸在解析之前
    const zip = new AdmZip();
    zip.addFile('many/SKILL.md', Buffer.from(SKILL_MD('Many', '六个条目')));
    for (let i = 0; i < 5; i++) zip.addFile(`many/f${i}.txt`, Buffer.from(`f${i}`));
    const buf = zip.toBuffer();
    expect(admZipObjectCounts(buf).entries).toBe(6); // 夹具自检
    // 把第一个条目（many/f0.txt，按名字排序在最前）载荷的第一个字节弄坏：真去读数据 adm-zip 会报错；
    // 拿到的是上限错误 = 判定发生在读任何条目数据之前
    const payloadOffset = 30 + buf.readUInt16LE(26);
    buf.writeUInt8(buf.readUInt8(payloadOffset) ^ 0xff, payloadOffset);
    expect(() => new AdmZip(buf).getEntries()[0]!.getData()).toThrow();
    await withLimits({ entries: 5 }, async () => {
      const msg = '压缩包内条目过多（共 6 项，上限 5）——技能包用不了这么多文件，请检查是否把 node_modules 之类的目录打了进去';
      expect(() => scanSkillArchive(buf, 'many.zip', 'zip')).toThrow(msg);
      await expect(installSkillArchive(buf, 'many.zip', 'zip', { skillsDir })).rejects.toThrow(msg);
    });
    expect(fs.existsSync(skillsDir)).toBe(false);
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });

  it('条目数恰好等于上限 → 不抛（超过才抛）', () => {
    const zip = new AdmZip();
    zip.addFile('edge/SKILL.md', Buffer.from(SKILL_MD('Edge', '五个条目')));
    for (let i = 0; i < 4; i++) zip.addFile(`edge/f${i}.txt`, Buffer.from(`f${i}`));
    const buf = zip.toBuffer();
    expect(admZipObjectCounts(buf).entries).toBe(5);
    withLimits({ entries: 5 }, () => {
      expect(scanSkillArchive(buf, 'edge.zip', 'zip').map((p) => [p.slug, p.fileCount])).toEqual([['edge', 5]]);
    });
  });

  it('缺失的祖先目录数超过上限 → 抛人话（说明怎么重新打包）、不解析、零写入', async () => {
    // 不带目录条目：a/、a/b/、a/b/d/ 三个祖先目录 adm-zip 都要补建；上限 2
    const buf = makeArchive({ 'a/SKILL.md': SKILL_MD('A', '不带目录条目'), 'a/b/c.txt': 'c', 'a/b/d/e.txt': 'e' });
    expect(admZipObjectCounts(buf).missingDirs).toBe(3); // 夹具自检
    // 载荷弄坏 + 对照：判定发生在读任何条目数据之前
    const payloadOffset = 30 + buf.readUInt16LE(26);
    buf.writeUInt8(buf.readUInt8(payloadOffset) ^ 0xff, payloadOffset);
    expect(() => new AdmZip(buf).getEntries()[0]!.getData()).toThrow();
    await withLimits({ missingDirs: 2 }, async () => {
      const msg =
        '压缩包内目录过多（超过 2 个，上限 2）——压缩包没有为这些目录写目录条目，解析时要逐个补建；请用带目录条目的方式重新打包（例如 zip -r、macOS 访达的「压缩」、git archive），或减少包内的目录数';
      expect(() => scanSkillArchive(buf, 'a.zip', 'zip')).toThrow(msg);
      await expect(installSkillArchive(buf, 'a.zip', 'zip', { skillsDir })).rejects.toThrow(msg);
    });
    expect(fs.existsSync(skillsDir)).toBe(false);
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });

  it('缺失的祖先目录数恰好等于上限 → 不抛；带目录条目的包不因目录数被拒', () => {
    const two = makeArchive({ 'a/SKILL.md': SKILL_MD('A', 'd'), 'a/b/c.txt': 'c' });
    expect(admZipObjectCounts(two).missingDirs).toBe(2);
    withLimits({ missingDirs: 2 }, () => {
      expect(scanSkillArchive(two, 'a.zip', 'zip').map((p) => p.slug)).toEqual(['a']);
    });
    // 同样的目录结构、带上目录条目：补建数 0——上限调成 0 也放行（不误伤带目录条目的合法包）
    const zip = new AdmZip();
    for (const dir of ['a/', 'a/b/', 'a/b/d/']) zip.addFile(dir, Buffer.alloc(0));
    zip.addFile('a/SKILL.md', Buffer.from(SKILL_MD('A', '带目录条目')));
    zip.addFile('a/b/c.txt', Buffer.from('c'));
    zip.addFile('a/b/d/e.txt', Buffer.from('e'));
    const withDirs = zip.toBuffer();
    expect(admZipObjectCounts(withDirs).missingDirs).toBe(0);
    withLimits({ missingDirs: 0 }, () => {
      expect(scanSkillArchive(withDirs, 'a.zip', 'zip').map((p) => [p.slug, p.fileCount])).toEqual([['a', 3]]);
    });
  });

  it('默认上限、真实规模：30,001 个条目的归档在解析之前被拒（不建对象）', async () => {
    const { buf } = buildRawZip(Array.from({ length: MAX_SKILL_ARCHIVE_ENTRIES + 1 }, (_, i) => `f${i}`));
    const msg = `压缩包内条目过多（共 ${MAX_SKILL_ARCHIVE_ENTRIES + 1} 项，上限 ${MAX_SKILL_ARCHIVE_ENTRIES}）`;
    expect(() => scanSkillArchive(buf, 'huge.zip', 'zip')).toThrow(msg);
    await expect(installSkillArchive(buf, 'huge.zip', 'zip', { skillsDir })).rejects.toThrow(msg);
    expect(fs.existsSync(skillsDir)).toBe(false);
  });

  it('默认上限、真实规模：20,001 个不带目录条目的目录在解析之前被拒', async () => {
    // 每个目录一个文件：条目数 20,001（没超条目上限）、缺失祖先目录 20,001（超目录上限）
    const { buf } = buildRawZip(Array.from({ length: MAX_SKILL_ARCHIVE_MISSING_DIRS + 1 }, (_, i) => `d${i}/f.txt`));
    const msg = `压缩包内目录过多（超过 ${MAX_SKILL_ARCHIVE_MISSING_DIRS} 个，上限 ${MAX_SKILL_ARCHIVE_MISSING_DIRS}）`;
    expect(() => scanSkillArchive(buf, 'wide.zip', 'zip')).toThrow(msg);
    await expect(installSkillArchive(buf, 'wide.zip', 'zip', { skillsDir })).rejects.toThrow(msg);
    expect(fs.existsSync(skillsDir)).toBe(false);
  });

  it('默认上限：恰好 30,000 个条目 / 恰好 20,000 个缺失目录的归档过预检（超过才抛）', () => {
    expect(MAX_SKILL_ARCHIVE_ENTRIES).toBe(30_000);
    expect(MAX_SKILL_ARCHIVE_MISSING_DIRS).toBe(20_000);
    const flat = buildRawZip(Array.from({ length: MAX_SKILL_ARCHIVE_ENTRIES }, (_, i) => `f${i}`));
    expect(countArchiveEntries(flat.buf)).toEqual({ entries: MAX_SKILL_ARCHIVE_ENTRIES, missingDirs: 0 });
    expect(() => assertArchiveEntryBudget(flat.buf, { maxEntries: MAX_SKILL_ARCHIVE_ENTRIES, maxMissingDirs: MAX_SKILL_ARCHIVE_MISSING_DIRS })).not.toThrow();
    const wide = buildRawZip(Array.from({ length: MAX_SKILL_ARCHIVE_MISSING_DIRS }, (_, i) => `d${i}/f.txt`));
    expect(countArchiveEntries(wide.buf)).toEqual({ entries: MAX_SKILL_ARCHIVE_MISSING_DIRS, missingDirs: MAX_SKILL_ARCHIVE_MISSING_DIRS });
    expect(() => assertArchiveEntryBudget(wide.buf, { maxEntries: MAX_SKILL_ARCHIVE_ENTRIES, maxMissingDirs: MAX_SKILL_ARCHIVE_MISSING_DIRS })).not.toThrow();
  });

  it('zip64：EOCD 哨兵 + 定位符 + 记录 → 读的是记录里的真实条目数', () => {
    const { buf, eocdOffset, zip64RecordOffset } = buildRawZip(Array.from({ length: 70_000 }, (_, i) => `f${i}`));
    expect(zip64RecordOffset).toBeGreaterThanOrEqual(0);
    expect(buf.readUInt16LE(eocdOffset + 8)).toBe(0xffff); // 夹具自检：EOCD 写的是哨兵
    expect(admZipObjectCounts(buf).entries).toBe(70_000); // 夹具自检：adm-zip 读 zip64 记录、不被 0xffff 截断
    expect(countArchiveEntries(buf)).toEqual({ entries: 70_000, missingDirs: 0 });
    expect(() => scanSkillArchive(buf, 'z64.zip', 'zip')).toThrow(
      `压缩包内条目过多（共 70000 项，上限 ${MAX_SKILL_ARCHIVE_ENTRIES}）`,
    );
  });

  it('zip64：小归档带 zip64 记录 → 预检放行、照常识别；计数与 adm-zip 一致', () => {
    const { buf } = wrapInZip64(makeArchive({ 'z/SKILL.md': SKILL_MD('Z', 'zip64 小包'), 'z/a/b.txt': 'b' }), 2, { sentinel: true });
    expect(admZipObjectCounts(buf)).toEqual({ entries: 2, missingDirs: 2 });
    expect(countArchiveEntries(buf)).toEqual({ entries: 2, missingDirs: 2 });
    expect(scanSkillArchive(buf, 'z.zip', 'zip').map((p) => p.slug)).toEqual(['z']);
  });

  it('zip64：EOCD 没写哨兵但定位符在 → 仍以记录为准（adm-zip 看的是定位符，不看哨兵）', () => {
    // EOCD 说 2 个条目、记录说 70,000：adm-zip 用记录里的数去分配——预检也必须读记录，否则这道闸就被绕过
    const { buf, eocdOffset } = wrapInZip64(makeArchive({ 'z/SKILL.md': SKILL_MD('Z', 'd'), 'z/a.txt': 'a' }), 70_000, { sentinel: false });
    expect(buf.readUInt16LE(eocdOffset + 8)).toBe(2); // 夹具自检：EOCD 不是哨兵
    expect(() => new AdmZip(buf).getEntries()).toThrow(/too large/); // 对照：adm-zip 用的是记录里的 70,000
    // 预检在走中央目录之前就按记录里的条目数拒了；数到头的 countArchiveEntries 则如实报目录损坏（放不下 7 万项）
    expect(() => scanSkillArchive(buf, 'z.zip', 'zip')).toThrow('压缩包内条目过多（共 70000 项');
    expect(() => countArchiveEntries(buf)).toThrow('不是有效的压缩包：中央目录损坏');
  });

  it('zip64：定位符在、记录读不出（声明的记录长度不足）→ 抛「不是有效的压缩包：zip64 目录无法读取」', () => {
    const { buf, zip64RecordOffset } = wrapInZip64(makeArchive({ 'z/SKILL.md': SKILL_MD('Z', 'd') }), 1, { sentinel: true });
    buf.writeBigUInt64LE(0n, zip64RecordOffset + 4); // 记录声称自己只有 12 字节——adm-zip 对这种归档同样走不下去
    expect(() => new AdmZip(buf).getEntries()).toThrow(); // 对照：adm-zip 自己也报无效
    expect(() => scanSkillArchive(buf, 'z.zip', 'zip')).toThrow('不是有效的压缩包：zip64 目录无法读取');
  });

  it('中央目录损坏（签名不对 / 长度越界 / 偏移越界）→ 抛「不是有效的压缩包：中央目录损坏」', () => {
    const good = makeArchive({ 'c/SKILL.md': SKILL_MD('C', 'd'), 'c/a.txt': 'a' });
    expect(countArchiveEntries(good)).toEqual({ entries: 2, missingDirs: 1 });
    // 最后一条中央目录项的起点：adm-zip 写中央目录时按名字不分大小写排序（c/a.txt 在前），按签名找、不按名字猜
    const lastCen = good.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(lastCen).toBeGreaterThan(0);

    const badSig = Buffer.from(good);
    badSig.writeUInt32LE(0, lastCen); // 最后一条的签名抹掉
    expect(() => countArchiveEntries(badSig)).toThrow('不是有效的压缩包：中央目录损坏');
    expect(() => scanSkillArchive(badSig, 'c.zip', 'zip')).toThrow('不是有效的压缩包：中央目录损坏');

    const badLen = Buffer.from(good);
    badLen.writeUInt16LE(0xffff, lastCen + 32); // 注释长度越界
    expect(() => countArchiveEntries(badLen)).toThrow('不是有效的压缩包：中央目录损坏');

    const badOffset = Buffer.from(good);
    badOffset.writeUInt32LE(good.length - 10, badOffset.length - 22 + 16); // 目录偏移指向末尾（放不下两条）
    expect(() => countArchiveEntries(badOffset)).toThrow('不是有效的压缩包：中央目录损坏');

    const badCount = Buffer.from(good);
    badCount.writeUInt16LE(5, badCount.length - 22 + 8); // 条目数多报（目录里只有两条的位置）
    expect(() => countArchiveEntries(badCount)).toThrow('不是有效的压缩包：中央目录损坏');
  });

  it('EOCD 找不到 → countArchiveEntries 返回 null（让 adm-zip 随后自己报「不是有效的压缩包」）', () => {
    expect(countArchiveEntries(Buffer.from('<html>'))).toBeNull();
    expect(countArchiveEntries(Buffer.alloc(10))).toBeNull();
    expect(() => scanSkillArchive(Buffer.from('<html>'), 'x', 'zip')).toThrow(/^不是有效的压缩包：.+$/);
  });

  it('stopAfterMissingDirs：缺失目录数一超过阈值就提前返回（下界 = 阈值 + 1），不把整棵树走完', () => {
    // 单条目、三万层深：不设阈值时数出准确值；设了阈值就在第 101 个缺失目录处停
    const { buf } = buildRawZip(['a/'.repeat(30_000) + 'f']);
    expect(countArchiveEntries(buf)).toEqual({ entries: 1, missingDirs: 30_000 });
    expect(countArchiveEntries(buf, 100)).toEqual({ entries: 1, missingDirs: 101 });
  });

  // 终审修复波 E4（台账 L105 / M8）：归档体积上限的文案此前硬编码「100MB」，没走同文件已有的
  // formatLimit——常量一改文案就过期。输出逐字不变（既有字面断言照旧），锁的是「走常量」这件事
  it('归档体积上限的文案走 formatLimit(MAX_SKILL_ARCHIVE_BYTES)，不硬编码「100MB」', () => {
    const expected = `压缩包超过大小上限（${MAX_SKILL_ARCHIVE_BYTES / 1024 / 1024}MB）`;
    expect(expected).toBe('压缩包超过大小上限（100MB）'); // 解析自检：今天算出来就是这句
    expect(() => scanSkillArchive(Buffer.alloc(MAX_SKILL_ARCHIVE_BYTES + 1), 'x.zip', 'zip')).toThrow(expected);
    const source = fs.readFileSync(path.join(SKILL_SRC_DIR, 'archive-install.ts'), 'utf8');
    expect(source).not.toContain('压缩包超过大小上限（100MB）');
    expect(source).toContain('压缩包超过大小上限（${formatLimit(MAX_SKILL_ARCHIVE_BYTES)}）');
  });

  it('预检排在归档体积检查之后、解析之前（scanArchive 内的次序；解析只有一处调用，盖住三个入口与两次扫描）', () => {
    const source = fs.readFileSync(path.join(SKILL_SRC_DIR, 'archive-install.ts'), 'utf8');
    const start = source.indexOf('function scanArchive(');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = source.slice(start, source.indexOf('\n}\n', start));
    const sizeCheck = body.indexOf('MAX_SKILL_ARCHIVE_BYTES');
    const precheck = body.indexOf('assertArchiveEntryBudget(');
    const parse = body.indexOf('parseArchive(');
    // 解析自检：三处都在 scanArchive 的函数体里
    expect(sizeCheck).toBeGreaterThanOrEqual(0);
    expect(parse).toBeGreaterThanOrEqual(0);
    expect(precheck).toBeGreaterThan(sizeCheck);
    expect(parse).toBeGreaterThan(precheck);
    expect(body.split('parseArchive(').length - 1).toBe(1);
    // 预检不建 adm-zip 对象：叶子模块不 import adm-zip（叶子约束锁另有一条按 import 清单钉）
    const baseSource = fs.readFileSync(path.join(SKILL_SRC_DIR, 'skill-archive-base.ts'), 'utf8');
    expect(baseSource).not.toContain("from 'adm-zip'");
  });
});

describe('归档预检：countArchiveEntries 与 adm-zip 实际补建的目录数对照（makeTemporaryFolders 判定的复刻）', () => {
  /** 对照矩阵：名字形态 → 条目名清单（手工拼 STORED、0 字节；名字原样进中央目录，不经 adm-zip 归一化） */
  const rawCases: Array<[string, string[]]> = [
    ['不带目录条目', ['a/SKILL.md', 'a/b/c.txt', 'a/b/d/e.txt', 'x/y/z/w/f.txt']],
    ['带目录条目', ['a/', 'a/SKILL.md', 'a/b/', 'a/b/c.txt', 'a/b/d/', 'a/b/d/e.txt', 'x/', 'x/y/', 'x/y/z/', 'x/y/z/w/', 'x/y/z/w/f.txt']],
    ['部分目录条目', ['a/SKILL.md', 'a/b/', 'a/b/c.txt', 'a/b/d/e.txt']],
    ['重复名（adm-zip 的 entryTable 按名字去重）', ['a/b', 'a/b', 'a/c', 'a/c']],
    ['反斜杠目录名（isDirectory 认、makeTemporaryFolders 只按 / 切）', ['a\\b\\', 'a/b/c']],
    ['根级斜杠', ['/foo', '/', '//bar']],
    ['空名与无目录的名字', ['', 'f', 'g.txt']],
    ['嵌套深度 50', Array.from({ length: 50 }, (_, i) => 'd/'.repeat(i + 1) + 'f')],
    ['同前缀交错', ['a/b/c', 'a/d', 'a/b/e', 'a/b/', 'a/', 'a/b/c/d']],
    ['中文目录名', ['技能/目录/SKILL.md', '技能/目录/文件.txt', '技能/另一个/文件.txt']],
    ['以点开头的段', ['.hidden/SKILL.md', '.hidden/.git/config', 'x/.DS_Store']],
  ];
  const zip64 = wrapInZip64(makeArchive({ 'z/SKILL.md': SKILL_MD('Z', 'd'), 'z/a/b.txt': 'b' }), 2, { sentinel: true });

  const buffers: Array<[string, Buffer]> = [
    ...rawCases.map(([label, names]): [string, Buffer] => [label, buildRawZip(names).buf]),
    ['adm-zip 现造（makeArchive）', makeArchive({ 'm/SKILL.md': SKILL_MD('M', 'd'), 'm/x/y.txt': 'y' })],
    ['zip64 小归档', zip64.buf],
  ];

  it.each(buffers)('%s：预检计数 = adm-zip 真条目数与补建数', (_label, buf) => {
    expect(countArchiveEntries(buf)).toEqual(admZipObjectCounts(buf));
  });

  it('对照矩阵自检：既有要补建目录的形态、也有补建数为 0 的形态（否则上面的对照是空转）', () => {
    const missings = buffers.map(([, buf]) => admZipObjectCounts(buf).missingDirs);
    expect(Math.max(...missings)).toBeGreaterThanOrEqual(50);
    expect(Math.min(...missings)).toBe(0);
  });
});

describe('嵌套技能根的上界：将落盘字节与每包技能数（终审 I1）', () => {
  function withLimits<T>(limits: { entries?: number; missingDirs?: number; skills?: number }, run: () => T): T {
    __setArchiveLimitsForTest(limits);
    try {
      return run();
    } finally {
      __setArchiveLimitsForTest(undefined);
    }
  }

  /** N 层嵌套的技能根（d/d/…/SKILL.md）+ 最底层一个 fill 字节的文件 */
  function nestedArchive(depth: number, fillBytes: number): Buffer {
    const entries: Record<string, string> = {};
    for (let i = 1; i <= depth; i++) entries[`${'d/'.repeat(i)}SKILL.md`] = SKILL_MD(`L${i}`, '嵌套');
    entries[`${'d/'.repeat(depth)}big.bin`] = 'x'.repeat(fillBytes);
    return makeArchive(entries);
  }

  it('技能根相互嵌套：将落盘字节超过上限 → 抛人话点名嵌套、零写入；判定在逐层哈希之前', async () => {
    const mdLen = Buffer.byteLength(SKILL_MD('L1', '嵌套'));
    const fill = 500;
    // 3 层嵌套：声明合计 = 3 × mdLen + fill（三道解压闸都放行）；将落盘 = (3 + 2 + 1) × mdLen + 3 × fill
    const writeBytes = 6 * mdLen + 3 * fill;
    expect(writeBytes).toBeGreaterThan(3 * mdLen + fill); // 夹具自检：放大确实存在
    __setUnpackedLimitForTest(writeBytes - 1);
    try {
      const buf = nestedArchive(3, fill);
      const createHash = vi.spyOn(crypto, 'createHash');
      try {
        const msg = `压缩包解压后将写入的数据超过上限（${writeBytes - 1} 字节）：包内的技能根相互嵌套，外层技能的文件集包含内层、每个技能都会各写一遍——请检查 SKILL.md 的位置，不要把技能嵌在技能里`;
        expect(() => scanSkillArchive(buf, 'nest.zip', 'zip')).toThrow(msg);
        await expect(installSkillArchive(buf, 'nest.zip', 'zip', { skillsDir })).rejects.toThrow(msg);
        // 判定在算内容 hash 之前：一个 hash 都没算
        expect(createHash).not.toHaveBeenCalled();
      } finally {
        createHash.mockRestore();
      }
      expect(fs.existsSync(skillsDir)).toBe(false);
      expect(mockReconfigureAll).not.toHaveBeenCalled();
    } finally {
      __setUnpackedLimitForTest(undefined);
    }
  });

  it('将落盘字节恰好等于上限 → 不抛；各技能的 bytes 仍按各自的文件集统计', () => {
    const mdLen = Buffer.byteLength(SKILL_MD('L1', '嵌套'));
    const fill = 500;
    __setUnpackedLimitForTest(6 * mdLen + 3 * fill);
    try {
      const plans = scanSkillArchive(nestedArchive(3, fill), 'nest.zip', 'zip');
      expect(plans.map((p) => [p.slug, p.bytes])).toEqual([
        ['d', 3 * mdLen + fill],
        ['d', 2 * mdLen + fill],
        ['d', mdLen + fill],
      ]);
      expect(plans.reduce((sum, p) => sum + p.bytes, 0)).toBe(6 * mdLen + 3 * fill);
    } finally {
      __setUnpackedLimitForTest(undefined);
    }
  });

  it('每包技能数超过上限 → 抛人话、带数字、零写入', async () => {
    const buf = makeArchive({
      'a/SKILL.md': SKILL_MD('A', 'a'),
      'b/SKILL.md': SKILL_MD('B', 'b'),
      'c/SKILL.md': SKILL_MD('C', 'c'),
    });
    await withLimits({ skills: 2 }, async () => {
      const msg = '压缩包内技能过多（共 3 个，上限 2）——请把技能拆到多个压缩包里分别安装';
      expect(() => scanSkillArchive(buf, 'pkg.zip', 'zip')).toThrow(msg);
      await expect(installSkillArchive(buf, 'pkg.zip', 'zip', { skillsDir })).rejects.toThrow(msg);
    });
    expect(fs.existsSync(skillsDir)).toBe(false);
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });

  it('每包技能数恰好等于上限 → 不抛', () => {
    const buf = makeArchive({ 'a/SKILL.md': SKILL_MD('A', 'a'), 'b/SKILL.md': SKILL_MD('B', 'b') });
    withLimits({ skills: 2 }, () => {
      expect(scanSkillArchive(buf, 'pkg.zip', 'zip').map((p) => p.slug)).toEqual(['a', 'b']);
    });
  });

  it(`默认上限 MAX_SKILLS_PER_ARCHIVE = 200：201 个技能被拒、200 个放行`, () => {
    expect(MAX_SKILLS_PER_ARCHIVE).toBe(200);
    const atLimit: Record<string, string> = {};
    for (let i = 0; i < 200; i++) atLimit[`s${i}/SKILL.md`] = SKILL_MD(`S${i}`, 'd');
    expect(scanSkillArchive(makeArchive(atLimit), 'pkg.zip', 'zip')).toHaveLength(200);
    const over = { ...atLimit, 's200/SKILL.md': SKILL_MD('S200', 'd') };
    expect(() => scanSkillArchive(makeArchive(over), 'pkg.zip', 'zip')).toThrow('压缩包内技能过多（共 201 个，上限 200）');
  });
});

describe('validateSkillPlans', () => {
  const planOf = (slug: string): SkillPlan => ({
    slug,
    name: slug,
    description: '',
    dirPrefix: `${slug}/`,
    fileCount: 1,
    bytes: 1,
    hash: 'h',
  });

  it('撞插件已提供的技能 → 抛「插件 X 已提供技能 Y，无需导入副本」', () => {
    seedPluginSkill('superpowers', 'brainstorming');
    expect(() => validateSkillPlans([planOf('brainstorming')])).toThrow(
      '插件 superpowers 已提供技能 brainstorming，无需导入副本',
    );
    // 夹具自检：插件技能确实被真实扫描链看到，别的 slug 不受影响
    expect(() => validateSkillPlans([planOf('my-own-skill')])).not.toThrow();
  });

  it('撞系统预置技能（create-skill）→ 抛「系统预置技能已使用该名字：create-skill」', () => {
    expect(listBuiltinSkillSlugs()).toContain('create-skill');
    expect(() => validateSkillPlans([planOf('create-skill')])).toThrow('系统预置技能已使用该名字：create-skill');
  });

  it('包内两个技能同名 → 抛「压缩包内有重名技能」', () => {
    // 真实包形态：两个不同目录下的同名技能（scan 各自识别成一个技能）
    const plans = scanSkillArchive(
      makeArchive({
        'repo-main/skills/a/SKILL.md': SKILL_MD('A', 'skills 目录下'),
        'repo-main/plugins/a/SKILL.md': SKILL_MD('A', 'plugins 目录下'),
      }),
      'repo-main',
      'repo',
    );
    expect(plans.map((p) => p.slug)).toEqual(['a', 'a']);
    expect(() => validateSkillPlans(plans)).toThrow('压缩包内有重名技能：a');
  });

  it('大小写变体也算撞：macOS / Windows 默认文件系统大小写不敏感，会落进同一个目录', () => {
    // 包内 a 与 A 会写进同一个 <skillsDir>/a（后者悄悄顶掉前者）
    expect(() => validateSkillPlans([planOf('a'), planOf('A')])).toThrow('压缩包内有重名技能：A');
    // Create-Skill 会在运行时顶掉系统预置的 create-skill（resolveSkillSlugs 按路径存在性判定、自定义优先）
    expect(() => validateSkillPlans([planOf('Create-Skill')])).toThrow('系统预置技能已使用该名字：Create-Skill');
  });

  it('多处撞名一次报齐，逐条点名出问题的技能', () => {
    seedPluginSkill('superpowers', 'brainstorming');
    expect(() => validateSkillPlans([planOf('alpha'), planOf('brainstorming'), planOf('create-skill')])).toThrow(
      '插件 superpowers 已提供技能 brainstorming，无需导入副本；系统预置技能已使用该名字：create-skill',
    );
  });

  it('合法 → 不抛', () => {
    expect(() => validateSkillPlans([planOf('my-own-skill'), planOf('another-one')])).not.toThrow();
  });
});

describe('installSkillArchive', () => {
  it('落盘：SKILL.md + 资源 + .sha256；outcome=installed、topLevel 与 dir 正确', async () => {
    // 现场打包：带一个二进制资源（含 NUL 与 0xFF），验证原样落盘
    const blob = Buffer.from([0x00, 0xff, 0x01, 0x00, 0x7f, 0x80, 0xfe, 0x00, 0x42]);
    const zip = new AdmZip();
    zip.addFile('my-skill/SKILL.md', Buffer.from(SKILL_MD('My Skill', '带资源的技能')));
    zip.addFile('my-skill/scripts/a.py', Buffer.from('print(1)'));
    zip.addFile('my-skill/references/r.md', Buffer.from('# r'));
    zip.addFile('my-skill/requirements.txt', Buffer.from('pptx\n'));
    zip.addFile('my-skill/assets/blob.bin', blob);
    const buf = zip.toBuffer();

    const outcome = await installSkillArchive(buf, 'my-skill.zip', 'zip', { skillsDir });
    expect(outcome.failures).toEqual([]);
    expect(outcome.imported).toHaveLength(1);
    const skill = outcome.imported[0]!;
    const dir = path.join(skillsDir, 'my-skill');
    expect(skill.slug).toBe('my-skill');
    expect(skill.name).toBe('My Skill');
    expect(skill.description).toBe('带资源的技能');
    expect(skill.dir).toBe(dir);
    expect(skill.outcome).toBe('installed');
    expect(skill.files).toBe(5);
    // topLevel = 技能根目录一层条目名（升序）——agent 据此一眼看到 requirements.txt、scripts/ 这些
    expect(skill.topLevel).toEqual(['SKILL.md', 'assets', 'references', 'requirements.txt', 'scripts']);
    // 落盘事实：包裹前缀 my-skill/ 已剥，二进制原样
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')).toBe(SKILL_MD('My Skill', '带资源的技能'));
    expect(fs.readFileSync(path.join(dir, 'scripts', 'a.py'), 'utf-8')).toBe('print(1)');
    expect(fs.readFileSync(path.join(dir, 'references', 'r.md'), 'utf-8')).toBe('# r');
    expect(fs.readFileSync(path.join(dir, 'requirements.txt'), 'utf-8')).toBe('pptx\n');
    expect(fs.readFileSync(path.join(dir, 'assets', 'blob.bin'))).toEqual(blob);
    // .sha256 = 逐技能内容 hash（与 scanSkillArchive 给出的一致）；无临时目录残留
    const plan = scanSkillArchive(buf, 'my-skill.zip', 'zip')[0]!;
    expect(plan.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(skill.bytes).toBe(plan.bytes);
    expect(fs.readFileSync(path.join(dir, '.sha256'), 'utf-8')).toBe(plan.hash);
    expect(tmpLeftovers()).toEqual([]);
    // 实际落盘 → 发起一次全局池内重配置（T6）
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
  });

  it('repo 来源：仓库归档形态「<仓库-分支>/skills/<名字>/」→ 落到 <skillsDir>/<名字>，仓库根的文件不落盘', async () => {
    const outcome = await installSkillArchive(
      makeArchive({
        'ppt-master-main/skills/ppt-master/SKILL.md': SKILL_MD('PPT Master', 'd'),
        'ppt-master-main/skills/ppt-master/scripts/a.py': 'x',
        'ppt-master-main/README.md': '# 仓库说明',
        'ppt-master-main/docs/logo.svg': '<svg/>',
      }),
      'ppt-master',
      'repo',
      { skillsDir },
    );
    expect(outcome.imported.map((s) => [s.slug, s.files, s.dir])).toEqual([
      ['ppt-master', 2, path.join(skillsDir, 'ppt-master')],
    ]);
    expect(fs.existsSync(path.join(skillsDir, 'ppt-master', 'scripts', 'a.py'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'README.md'))).toBe(false);
    expect(fs.readdirSync(skillsDir).sort()).toEqual(['ppt-master']);
  });

  it('不传 skillsDir → 落到 resolveSkillsDir()（<userData>/skills）', async () => {
    const outcome = await installSkillArchive(
      makeArchive({ 'default-dir/SKILL.md': SKILL_MD('Default Dir', 'd') }),
      'd.zip',
      'zip',
    );
    expect(outcome.imported[0]!.dir).toBe(path.join(skillsDir, 'default-dir'));
    expect(fs.existsSync(path.join(skillsDir, 'default-dir', 'SKILL.md'))).toBe(true);
  });

  it('同内容重装 → skipped，SKILL.md 的 mtime 不变', async () => {
    const buf = makeArchive({ 'same/SKILL.md': SKILL_MD('Same', '同内容'), 'same/scripts/a.py': 'a' });
    const first = await installSkillArchive(buf, 'same.zip', 'zip', { skillsDir });
    expect(first.imported[0]!.outcome).toBe('installed');
    const skillMd = path.join(skillsDir, 'same', 'SKILL.md');
    const past = new Date('2020-01-02T03:04:05.000Z');
    fs.utimesSync(skillMd, past, past); // 拉开差距：重写了 mtime 一定变
    // 重配置是 fire-and-forget：先等首装那一次落到替身上，再清计数
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
    mockReconfigureAll.mockClear();
    const second = await installSkillArchive(buf, 'another-name.zip', 'zip', { skillsDir });
    expect(second.imported).toHaveLength(1);
    expect(second.imported[0]!.outcome).toBe('skipped');
    expect(fs.statSync(skillMd).mtime).toEqual(past);
    // 零写盘不发起重配置（D17 口径）
    await new Promise((r) => setTimeout(r, 20)); // flush 后台微任务
    expect(mockReconfigureAll).not.toHaveBeenCalled();
    expect(tmpLeftovers()).toEqual([]);
  });

  it('内容变化 → overwritten；旧版本多出的文件消失（全量替换）', async () => {
    const v1 = makeArchive({ 'over/SKILL.md': SKILL_MD('Over', '旧'), 'over/scripts/old.py': 'old' });
    await installSkillArchive(v1, 'over.zip', 'zip', { skillsDir });
    expect(fs.existsSync(path.join(skillsDir, 'over', 'scripts', 'old.py'))).toBe(true);

    const v2 = makeArchive({ 'over/SKILL.md': SKILL_MD('Over', '新'), 'over/scripts/new.py': 'new' });
    const outcome = await installSkillArchive(v2, 'over.zip', 'zip', { skillsDir });
    expect(outcome.failures).toEqual([]);
    expect(outcome.imported[0]!.outcome).toBe('overwritten');
    expect(outcome.imported[0]!.topLevel).toEqual(['SKILL.md', 'scripts']);
    // 全量替换：旧版本多出的 old.py 不残留
    expect(fs.existsSync(path.join(skillsDir, 'over', 'scripts', 'old.py'))).toBe(false);
    expect(fs.readFileSync(path.join(skillsDir, 'over', 'scripts', 'new.py'), 'utf-8')).toBe('new');
    expect(fs.readFileSync(path.join(skillsDir, 'over', 'SKILL.md'), 'utf-8')).toContain('新');
    expect(fs.readFileSync(path.join(skillsDir, 'over', '.sha256'), 'utf-8')).toBe(
      scanSkillArchive(v2, 'over.zip', 'zip')[0]!.hash,
    );
    expect(tmpLeftovers()).toEqual([]);
  });

  it('目标目录已存在但没有 .sha256（手工拷进技能目录的）→ 照常覆盖，outcome=overwritten', async () => {
    const dir = path.join(skillsDir, 'manual');
    fs.mkdirSync(path.join(dir, 'leftover'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '手工拷贝的旧文件');
    const outcome = await installSkillArchive(
      makeArchive({ 'manual/SKILL.md': SKILL_MD('Manual', 'd') }),
      'manual.zip',
      'zip',
      { skillsDir },
    );
    expect(outcome.failures).toEqual([]);
    expect(outcome.imported[0]!.outcome).toBe('overwritten');
    expect(fs.existsSync(path.join(dir, 'leftover'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')).toContain('Manual');
  });

  it('换入成功后挪开目录已删除（技能根下无 .old- 残留）', async () => {
    await installSkillArchive(
      makeArchive({ 'clean/SKILL.md': SKILL_MD('Clean', '旧版'), 'clean/scripts/old.py': 'old' }),
      'v1.zip',
      'zip',
      { skillsDir },
    );
    const outcome = await installSkillArchive(
      makeArchive({ 'clean/SKILL.md': SKILL_MD('Clean', '新版') }),
      'v2.zip',
      'zip',
      { skillsDir },
    );
    expect(outcome.failures).toEqual([]);
    expect(outcome.imported[0]!.outcome).toBe('overwritten');
    // 新版本在位；挪开的旧版本删掉了，技能目录下只剩它（没有 .old- / .tmp- 残留）
    expect(fs.readFileSync(path.join(skillsDir, 'clean', 'SKILL.md'), 'utf-8')).toContain('新版');
    expect(fs.readdirSync(skillsDir).sort()).toEqual(['clean']);
  });

  it('换入失败（第二个 rename 抛错）：旧版本仍在原位且内容未变、临时目录已清理、该技能落 failures、错误信息可读', async () => {
    const dir = path.join(skillsDir, 'swap-fail');
    await installSkillArchive(
      makeArchive({
        'swap-fail/SKILL.md': SKILL_MD('Swap Fail', '旧版'),
        'swap-fail/scripts/old.py': 'old',
      }),
      'v1.zip',
      'zip',
      { skillsDir },
    );
    const oldHash = fs.readFileSync(path.join(dir, '.sha256'), 'utf-8');
    // 重配置是 fire-and-forget：先等预装那一次落到替身上，再清计数
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
    mockReconfigureAll.mockClear();

    // 第二个 rename = 把临时目录改名成目标目录 → 抛 EPERM（Windows 上杀软正扫着新文件时的形态）
    const realRename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
      if (path.basename(String(args[0])).startsWith('.tmp-')) {
        throw Object.assign(
          new Error("EPERM: operation not permitted, rename '…/.tmp-x' -> '…/swap-fail'"),
          { code: 'EPERM' },
        );
      }
      return Reflect.apply(realRename, undefined, args);
    });
    let outcome: Awaited<ReturnType<typeof installSkillArchive>>;
    try {
      outcome = await installSkillArchive(
        makeArchive({ 'swap-fail/SKILL.md': SKILL_MD('Swap Fail', '新版') }),
        'v2.zip',
        'zip',
        { skillsDir },
      );
    } finally {
      spy.mockRestore();
    }

    expect(outcome.imported).toEqual([]);
    expect(outcome.failures.map((f) => f.slug)).toEqual(['swap-fail']);
    // 旧版本仍在原位、内容未变（安装标记也是旧的）
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')).toContain('旧版');
    expect(fs.readFileSync(path.join(dir, 'scripts', 'old.py'), 'utf-8')).toBe('old');
    expect(fs.readFileSync(path.join(dir, '.sha256'), 'utf-8')).toBe(oldHash);
    // 临时目录已清理，也没有挪开目录残留
    expect(fs.readdirSync(skillsDir).sort()).toEqual(['swap-fail']);
    // 错误信息说清了发生了什么、旧版本在哪
    expect(outcome.failures[0]!.reason).toBe(
      "换入新版本失败，旧版本已恢复原位：EPERM: operation not permitted, rename '…/.tmp-x' -> '…/swap-fail'",
    );
    // 没有技能落盘 → 不发起重配置
    await new Promise((r) => setTimeout(r, 20));
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });

  // 终审修复波 E9（M4）：换入「恢复也失败」这一步没有锁。旧版本留在挪开的目录里（点开头，listInstalled 不列），
  // 错误信息带路径、另留一条告警；它只保得住一小时——下一次任何安装的按龄清扫在它 mtime 满 1 小时后回收
  it('换入失败且恢复原名也失败（第二个 rename 与恢复的 rename 都抛错）：旧版本仍在挪开的目录里、内容未变；错误信息带它的路径、另留一条告警；一小时后按龄清扫回收', async () => {
    const dir = path.join(skillsDir, 'swap-restore-fail');
    await installSkillArchive(
      makeArchive({
        'swap-restore-fail/SKILL.md': SKILL_MD('SRF', '旧版'),
        'swap-restore-fail/scripts/old.py': 'old',
      }),
      'v1.zip',
      'zip',
      { skillsDir },
    );
    const oldHash = fs.readFileSync(path.join(dir, '.sha256'), 'utf-8');
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
    mockReconfigureAll.mockClear();
    vi.mocked(logger.warn).mockClear();

    // 目标位置的两个 rename 都失败：换入（临时目录 → 目标）EPERM、恢复（挪开目录 → 目标）EACCES
    const realRename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
      if (path.basename(String(args[1])) === 'swap-restore-fail') {
        throw path.basename(String(args[0])).startsWith('.tmp-')
          ? Object.assign(new Error("EPERM: operation not permitted, rename '…/.tmp-x' -> '…/swap-restore-fail'"), { code: 'EPERM' })
          : Object.assign(new Error("EACCES: permission denied, rename '…/.swap-restore-fail.old-x' -> '…/swap-restore-fail'"), { code: 'EACCES' });
      }
      return Reflect.apply(realRename, undefined, args);
    });
    let outcome: Awaited<ReturnType<typeof installSkillArchive>>;
    try {
      outcome = await installSkillArchive(
        makeArchive({ 'swap-restore-fail/SKILL.md': SKILL_MD('SRF', '新版') }),
        'v2.zip',
        'zip',
        { skillsDir },
      );
    } finally {
      spy.mockRestore();
    }

    expect(outcome.imported).toEqual([]);
    expect(outcome.failures.map((f) => f.slug)).toEqual(['swap-restore-fail']);
    // 旧版本仍在挪开的目录里：内容与安装标记都是旧的；目标位置空了（它没能回来）
    const leftovers = fs.readdirSync(skillsDir).filter((name) => name.includes('.old-'));
    expect(leftovers).toHaveLength(1);
    const asideDir = path.join(skillsDir, leftovers[0]!);
    expect(leftovers[0]).toMatch(/^\.swap-restore-fail\.old-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(fs.readFileSync(path.join(asideDir, 'SKILL.md'), 'utf-8')).toContain('旧版');
    expect(fs.readFileSync(path.join(asideDir, 'scripts', 'old.py'), 'utf-8')).toBe('old');
    expect(fs.readFileSync(path.join(asideDir, '.sha256'), 'utf-8')).toBe(oldHash);
    expect(fs.existsSync(dir)).toBe(false);
    // 错误信息带它的路径；另有一条告警也说清去向
    expect(outcome.failures[0]!.reason).toBe(
      `换入新版本失败，旧版本未能恢复原名、留在 ${asideDir}：EPERM: operation not permitted, rename '…/.tmp-x' -> '…/swap-restore-fail'`,
    );
    const restoreWarns = vi.mocked(logger.warn).mock.calls.filter((c) => String(c[0]).includes('旧版本恢复原名也失败'));
    expect(restoreWarns).toHaveLength(1);
    expect(JSON.stringify(restoreWarns[0])).toContain(asideDir);
    // 临时目录已清理；技能目录下只剩挪开的那个；没有技能落盘 → 不发起重配置
    expect(tmpLeftovers()).toEqual([]);
    expect(fs.readdirSync(skillsDir).sort()).toEqual([leftovers[0]!]);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockReconfigureAll).not.toHaveBeenCalled();
    // 点开头：listInstalled 不把它当成已装技能
    expect(zipUploader.listInstalled().filter((s) => s.source === 'custom').map((s) => s.slug)).not.toContain(
      'swap-restore-fail',
    );
    // 「旧版本仍在」只保得住一小时：拨到两小时前，再装一个别的技能 → 按龄清扫回收
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(asideDir, twoHoursAgo, twoHoursAgo);
    await installSkillArchive(makeArchive({ 'next-one/SKILL.md': SKILL_MD('Next One', 'd') }), 'n.zip', 'zip', {
      skillsDir,
    });
    await vi.waitFor(() => expect(fs.existsSync(asideDir)).toBe(false));
    expect(fs.readdirSync(skillsDir).sort()).toEqual(['next-one']);
  });

  it('挪开失败（第一个 rename 抛错）：旧版本原样、临时目录已清理、落 failures', async () => {
    const dir = path.join(skillsDir, 'move-fail');
    await installSkillArchive(
      makeArchive({
        'move-fail/SKILL.md': SKILL_MD('Move Fail', '旧版'),
        'move-fail/scripts/old.py': 'old',
      }),
      'v1.zip',
      'zip',
      { skillsDir },
    );
    const oldHash = fs.readFileSync(path.join(dir, '.sha256'), 'utf-8');
    const past = new Date('2020-01-02T03:04:05.000Z');
    fs.utimesSync(path.join(dir, 'SKILL.md'), past, past); // 旧版本连 mtime 都不该动
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
    mockReconfigureAll.mockClear();

    // 第一个 rename = 把旧版本挪到旁边 → 抛 EACCES
    const realRename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
      if (path.basename(String(args[1])).includes('.old-')) {
        throw Object.assign(
          new Error("EACCES: permission denied, rename '…/move-fail' -> '…/.move-fail.old-x'"),
          { code: 'EACCES' },
        );
      }
      return Reflect.apply(realRename, undefined, args);
    });
    let outcome: Awaited<ReturnType<typeof installSkillArchive>>;
    try {
      outcome = await installSkillArchive(
        makeArchive({ 'move-fail/SKILL.md': SKILL_MD('Move Fail', '新版') }),
        'v2.zip',
        'zip',
        { skillsDir },
      );
    } finally {
      spy.mockRestore();
    }

    expect(outcome.imported).toEqual([]);
    expect(outcome.failures).toEqual([
      {
        slug: 'move-fail',
        reason: "挪开旧版本失败，旧版本原样保留：EACCES: permission denied, rename '…/move-fail' -> '…/.move-fail.old-x'",
      },
    ]);
    // 旧版本原样：内容、mtime、安装标记都没动
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')).toContain('旧版');
    expect(fs.statSync(path.join(dir, 'SKILL.md')).mtime).toEqual(past);
    expect(fs.readFileSync(path.join(dir, 'scripts', 'old.py'), 'utf-8')).toBe('old');
    expect(fs.readFileSync(path.join(dir, '.sha256'), 'utf-8')).toBe(oldHash);
    expect(fs.readdirSync(skillsDir).sort()).toEqual(['move-fail']);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });

  it('安装开始时清掉 mtime ≥ 1 小时的 .tmp-* / .old-* 残留，1 小时内的不动', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    /** 造一个目录（里面有一个文件），可把目录自身的 mtime 拨到过去 */
    const makeResidue = (name: string, dirMtime?: Date): string => {
      const dir = path.join(skillsDir, name);
      fs.mkdirSync(path.join(dir, 'x'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'x', 'f.txt'), 'residue');
      if (dirMtime) fs.utimesSync(dir, dirMtime, dirMtime);
      return dir;
    };
    /** 清扫是异步的：给它落地的时间，之后「不该删的还在」才算数 */
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 50));
    const staleTmp = makeResidue('.tmp-stale', twoHoursAgo);
    const staleOld = makeResidue('.some-skill.old-11111111-2222-3333-4444-555555555555', twoHoursAgo);
    const freshTmp = makeResidue('.tmp-fresh');
    const freshOld = makeResidue('.other-skill.old-66666666-7777-8888-9999-aaaaaaaaaaaa');
    const unrelatedDot = makeResidue('.unrelated', twoHoursAgo); // 点开头，但不是这两种残留
    // mtime 很旧的已装技能：更不是清扫对象（清扫若只按龄不认名字，会把它排进删除、还会和随后的换入撞车）
    const installedOld = path.join(skillsDir, 'installed-old');
    fs.mkdirSync(installedOld, { recursive: true });
    fs.writeFileSync(path.join(installedOld, 'SKILL.md'), SKILL_MD('Installed Old', 'd'));
    fs.writeFileSync(path.join(installedOld, '.sha256'), 'deadbeef');
    fs.utimesSync(installedOld, twoHoursAgo, twoHoursAgo);

    // 校验失败的包不触发清扫——校验先于一切写盘
    seedPluginSkill('superpowers', 'brainstorming');
    await expect(
      installSkillArchive(
        makeArchive({ 'brainstorming/SKILL.md': SKILL_MD('Brainstorming', '副本') }),
        'b.zip',
        'zip',
        { skillsDir },
      ),
    ).rejects.toThrow('已提供技能 brainstorming');
    await settle();
    expect(fs.existsSync(staleTmp)).toBe(true);
    expect(fs.existsSync(staleOld)).toBe(true);

    await installSkillArchive(
      makeArchive({ 'sweeper/SKILL.md': SKILL_MD('Sweeper', 'd') }),
      's.zip',
      'zip',
      { skillsDir },
    );
    await vi.waitFor(() => {
      expect(fs.existsSync(staleTmp)).toBe(false);
      expect(fs.existsSync(staleOld)).toBe(false);
    });
    await settle();
    // 1 小时内的不动；不是这两种残留的目录（点开头的、已装技能）再旧也不动；本次安装的技能照常在
    for (const kept of [freshTmp, freshOld, unrelatedDot]) {
      expect(fs.existsSync(path.join(kept, 'x', 'f.txt'))).toBe(true);
    }
    expect(fs.existsSync(path.join(installedOld, 'SKILL.md'))).toBe(true);
    expect(fs.readdirSync(skillsDir).sort()).toEqual([
      '.other-skill.old-66666666-7777-8888-9999-aaaaaaaaaaaa',
      '.tmp-fresh',
      '.unrelated',
      'installed-old',
      'sweeper',
    ]);
  });

  it('换入成功后挪开目录删不掉只告警（安装照常成功）；它不被当成已装技能，按龄清扫会回收', async () => {
    const oldDir = path.join(skillsDir, 'aside-left');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await installSkillArchive(
      makeArchive({ 'aside-left/SKILL.md': SKILL_MD('Aside Left', '旧版') }),
      'v1.zip',
      'zip',
      { skillsDir },
    );
    // 旧版本是「两小时前」装的：目录自身的 mtime 很旧
    fs.utimesSync(oldDir, twoHoursAgo, twoHoursAgo);
    // 最终那一步 rmSync(挪开目录) 抛 EBUSY
    const realRm = fs.rmSync;
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((...args: Parameters<typeof fs.rmSync>) => {
      if (String(args[0]).includes('.old-')) {
        throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
      }
      return Reflect.apply(realRm, undefined, args);
    });
    let outcome: Awaited<ReturnType<typeof installSkillArchive>>;
    try {
      outcome = await installSkillArchive(
        makeArchive({ 'aside-left/SKILL.md': SKILL_MD('Aside Left', '新版') }),
        'v2.zip',
        'zip',
        { skillsDir },
      );
    } finally {
      spy.mockRestore();
    }
    expect(outcome.failures).toEqual([]);
    expect(outcome.imported[0]!.outcome).toBe('overwritten');
    // 留下的挪开目录：名字是 .<slug>.old-<uuid>，有一条告警
    const leftovers = fs.readdirSync(skillsDir).filter((name) => name.includes('.old-'));
    expect(leftovers).toHaveLength(1);
    const asideDir = path.join(skillsDir, leftovers[0]!);
    expect(leftovers[0]).toMatch(/^\.aside-left\.old-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    const warnTexts = vi.mocked(logger.warn).mock.calls.map((call) => String(call[0]));
    expect(warnTexts.filter((text) => text.includes('挪开的旧版本删除失败'))).toHaveLength(1);
    // 挪开目录的 mtime 是「挪开那一刻」，不是旧版本上次的 mtime——并发的按龄清扫靠它不把刚挪开的
    // 旧版本当残留（旧目录自身的 mtime 在改名前后都不动的话，它会立刻满足「满 1 小时」）
    expect(fs.statSync(asideDir).mtimeMs).toBeGreaterThan(Date.now() - 5_000);
    // 点开头：listInstalled 不把它当成已装技能
    expect(zipUploader.listInstalled().filter((s) => s.source === 'custom').map((s) => s.slug)).toEqual([
      'aside-left',
    ]);
    // 按龄清扫回收：拨到 2 小时前，再装一个别的技能
    fs.utimesSync(asideDir, twoHoursAgo, twoHoursAgo);
    await installSkillArchive(
      makeArchive({ 'next-one/SKILL.md': SKILL_MD('Next One', 'd') }),
      'n.zip',
      'zip',
      { skillsDir },
    );
    await vi.waitFor(() => expect(fs.existsSync(asideDir)).toBe(false));
    expect(fs.readdirSync(skillsDir).sort()).toEqual(['aside-left', 'next-one']);
  });

  it('长安装进行到一半时另一个安装开始：按龄清扫回收陈旧残留，但不碰它进行中的临时目录', async () => {
    // 只假 Date（setImmediate 与文件系统照常）：安装 A 从「现实时间 3 小时后」起算，每次让出之后把时钟
    // 拨快 2 小时——A 的临时目录的真实 mtime 在假时钟看来早就过了龄，全靠写入途中不断刷新
    vi.useFakeTimers({ toFake: ['Date'] });
    const realRm = fs.promises.rm;
    const rmSpy = vi
      .spyOn(fs.promises, 'rm')
      .mockImplementation((...args: Parameters<typeof fs.promises.rm>) => Reflect.apply(realRm, undefined, args));
    // 断言失败时安装可能还在跑：finally 里等它们落定，别把后台动作（落盘、重配置）漏给后面的用例
    const pending: Array<Promise<InstallOutcome>> = [];
    try {
      vi.setSystemTime(new Date(Date.now() + 3 * 60 * 60 * 1000));
      const stale = path.join(skillsDir, '.tmp-stale');
      fs.mkdirSync(path.join(stale, 'x'), { recursive: true }); // 上次崩溃留下的残留
      fs.writeFileSync(path.join(stale, 'x', 'f.txt'), 'residue');

      const entries: Record<string, string> = { 'long-a/SKILL.md': SKILL_MD('Long A', 'd') };
      for (let i = 0; i < 600; i++) entries[`long-a/assets/f${i}.txt`] = 'x'; // 600 个文件 → 让出 6 次
      const installA = installSkillArchive(makeArchive(entries), 'a.zip', 'zip', { skillsDir });
      pending.push(installA);
      // installA 同步跑到第一个让出点才返回，此时 A 的临时目录已在
      const tmpA = path.join(skillsDir, fs.readdirSync(skillsDir).find((name) => name.startsWith('.tmp-'))!);
      for (let i = 0; i < 3; i++) {
        vi.setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
        // 让事件循环转一圈：A 的续体先跑（写下一批之前把临时目录刷成「现在」），再轮到本用例
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(fs.existsSync(tmpA)).toBe(true);

      // 时钟已拨快 9 小时，此刻安装 B 开始。B 只有一个文件、不让出，同步就跑完——它的清扫已经做完
      const installB = installSkillArchive(
        makeArchive({ 'short-b/SKILL.md': SKILL_MD('Short B', 'd') }),
        'b.zip',
        'zip',
        { skillsDir },
      );
      pending.push(installB);
      const swept = rmSpy.mock.calls.map((call) => String(call[0]));
      expect(swept).toContain(stale); // 真正陈旧的残留回收
      expect(swept).not.toContain(tmpA); // 进行中的临时目录不碰

      const [outA, outB] = await Promise.all([installA, installB]);
      expect(outA.failures).toEqual([]);
      expect(outA.imported[0]!.files).toBe(601);
      expect(outB.failures).toEqual([]);
      expect(fs.readdirSync(path.join(skillsDir, 'long-a', 'assets'))).toHaveLength(600);
      await vi.waitFor(() => expect(fs.existsSync(stale)).toBe(false));
    } finally {
      rmSpy.mockRestore();
      vi.useRealTimers();
      await Promise.allSettled(pending);
    }
  });

  it('校验失败 → 零写入（目标目录不存在）', async () => {
    // 包里两个技能：撞插件名的 brainstorming 排在前面、合法的 ok-skill 排在后面
    seedPluginSkill('superpowers', 'brainstorming');
    await expect(
      installSkillArchive(
        makeArchive({
          'brainstorming/SKILL.md': SKILL_MD('B', '副本'),
          'ok-skill/SKILL.md': SKILL_MD('OK', '同包的合法技能'),
        }),
        'pkg.zip',
        'zip',
        { skillsDir, category: '归类' },
      ),
    ).rejects.toThrow('插件 superpowers 已提供技能 brainstorming，无需导入副本');
    // 整包全有或全无：撞名的与同包合法的都不落盘，不记分类，不发起重配置
    expect(fs.existsSync(path.join(skillsDir, 'brainstorming'))).toBe(false);
    expect(fs.existsSync(path.join(skillsDir, 'ok-skill'))).toBe(false);
    expect(getSkillCategoryMap().size).toBe(0);
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });

  it('非法分类名 → 零写入', async () => {
    await expect(
      installSkillArchive(makeArchive({ 'bad-cat/SKILL.md': SKILL_MD('Bad', 'x') }), 'bad.zip', 'zip', {
        skillsDir,
        category: '坏\n名',
      }),
    ).rejects.toThrow(/分类/);
    expect(fs.existsSync(path.join(skillsDir, 'bad-cat'))).toBe(false);
    expect(getSkillCategoryMap().size).toBe(0);
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });

  it('技能目录名为 .（条目名 x/./SKILL.md）→ 拒绝安装，已装的其它技能原样保留', async () => {
    await installSkillArchive(
      makeArchive({ 'existing/SKILL.md': SKILL_MD('Existing', '已装') }),
      'existing.zip',
      'zip',
      { skillsDir },
    );
    // 目标本可以是 <skillsDir>/.（技能目录本身）——拦下之后一个文件都没动
    await expect(
      installSkillArchive(
        makeArchiveWithRawNames(['QZQ', '/./'], { 'xQZQSKILL.md': SKILL_MD('Dot', '目录名是点') }),
        'dot.zip',
        'zip',
        { skillsDir },
      ),
    ).rejects.toThrow('非法 slug：.');
    expect(fs.readFileSync(path.join(skillsDir, 'existing', 'SKILL.md'), 'utf-8')).toContain('已装');
    expect(fs.readdirSync(skillsDir).sort()).toEqual(['existing']);
  });

  it('路径防御：entry 名含 .. 的条目不落盘、不越界（技能目录之外什么都没写）', async () => {
    // skillsDir 嵌套两层：越界路径 resolve 后落在 tmpRoot 内，断言完全隔离
    const nestedSkillsDir = path.join(tmpRoot, 'nested', 'skills');
    // qz/qz/qz 占位 → 二进制替换为 ../../../（adm-zip addFile 会归一化掉 ..）
    const outcome = await installSkillArchive(
      makeArchiveWithRawNames(
        ['qz/', '../'],
        {
          'skill/SKILL.md': SKILL_MD('Skill', 'd'),
          'skill/qz/qz/qz/etc/passwd': 'hacked',
        },
      ),
      'skill.zip',
      'zip',
      { skillsDir: nestedSkillsDir },
    );
    expect(outcome.imported.map((s) => s.slug)).toEqual(['skill']);
    expect(outcome.failures).toEqual([]);
    expect(fs.readdirSync(path.join(nestedSkillsDir, 'skill')).sort()).toEqual(['.sha256', 'SKILL.md']);
    // 越界条目若不被拦，会写到 <nestedSkillsDir>/.tmp-<uuid>/skill/../../../etc/passwd = <tmpRoot>/etc/passwd
    expect(fs.existsSync(path.join(tmpRoot, 'etc'))).toBe(false);
  });

  it('写入阶段第 N 个文件失败：旧版本原样保留、无 .tmp- 残留、落 failures、重配置被发起', async () => {
    // b-old 先装好旧版本——写入阶段失败时要原样保留的就是它
    await installSkillArchive(
      makeArchive({ 'b-old/SKILL.md': SKILL_MD('B Old', '旧版'), 'b-old/scripts/old.py': 'old' }),
      'v1.zip',
      'zip',
      { skillsDir },
    );
    const oldHash = fs.readFileSync(path.join(skillsDir, 'b-old', '.sha256'), 'utf-8');
    // 重配置是 fire-and-forget：先等预装那一次落到替身上，再清计数
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
    mockReconfigureAll.mockClear();

    // 新包三个技能（按技能根排序：a-fresh、b-old、c-after）：a 新装、b 覆盖到一半失败、c 新装
    const buf = makeArchive({
      'a-fresh/SKILL.md': SKILL_MD('A', 'a'),
      'b-old/SKILL.md': SKILL_MD('B Old', '新版'),
      'b-old/scripts/new.py': 'new',
      'c-after/SKILL.md': SKILL_MD('C', 'c'),
    });
    // 第 3 次 writeFileSync = b-old 的第 1 个文件（前两次是 a-fresh 的 SKILL.md 与 .sha256）→ 抛 EACCES
    const realWrite = fs.writeFileSync;
    let writes = 0;
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
      writes += 1;
      if (writes === 3) {
        throw Object.assign(new Error("EACCES: permission denied, open 'SKILL.md'"), { code: 'EACCES' });
      }
      Reflect.apply(realWrite, undefined, args);
    });
    let outcome: Awaited<ReturnType<typeof installSkillArchive>>;
    try {
      outcome = await installSkillArchive(buf, 'v2.zip', 'zip', { skillsDir });
    } finally {
      spy.mockRestore();
    }

    // 单条失败不中断：a 与 c 照常落盘，b 落 failures
    expect(outcome.imported.map((s) => [s.slug, s.outcome])).toEqual([
      ['a-fresh', 'installed'],
      ['c-after', 'installed'],
    ]);
    expect(outcome.failures).toEqual([{ slug: 'b-old', reason: "EACCES: permission denied, open 'SKILL.md'" }]);
    // 旧版本原样保留：内容、多出的文件、.sha256 都是旧的
    expect(fs.readFileSync(path.join(skillsDir, 'b-old', 'SKILL.md'), 'utf-8')).toContain('旧版');
    expect(fs.readFileSync(path.join(skillsDir, 'b-old', 'scripts', 'old.py'), 'utf-8')).toBe('old');
    expect(fs.existsSync(path.join(skillsDir, 'b-old', 'scripts', 'new.py'))).toBe(false);
    expect(fs.readFileSync(path.join(skillsDir, 'b-old', '.sha256'), 'utf-8')).toBe(oldHash);
    // 无 .tmp- 残留
    expect(fs.readdirSync(skillsDir).sort()).toEqual(['a-fresh', 'b-old', 'c-after']);
    expect(tmpLeftovers()).toEqual([]);
    // 已落盘的（a、c）照常发起重配置——写入阶段部分失败不吞掉它（fire 是 fire-and-forget，异步等它）
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
  });

  it('一个技能都没落盘（skillsDir 写不进）→ 全部落 failures，不记分类、不发起重配置', async () => {
    const blocked = path.join(tmpRoot, 'blocked-skills');
    fs.writeFileSync(blocked, '不是目录');
    const outcome = await installSkillArchive(
      makeArchive({ 'cat-fail/SKILL.md': SKILL_MD('Cat Fail', 'f') }),
      'f.zip',
      'zip',
      { skillsDir: blocked, category: '归类' },
    );
    expect(outcome.imported).toEqual([]);
    expect(outcome.failures.map((f) => f.slug)).toEqual(['cat-fail']);
    expect(outcome.failures[0]!.reason).not.toBe('');
    expect(getSkillCategoryMap().size).toBe(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });

  it('2000 个文件的归档：安装期间 setTimeout(0) 回调至少触发 10 次', async () => {
    const entries: Record<string, string> = { 'big/SKILL.md': SKILL_MD('Big', '两千个文件') };
    for (let i = 0; i < 2000; i++) entries[`big/assets/f${i}.txt`] = 'x'.repeat(1024);
    const buf = makeArchive(entries);
    // 落盘全程同步占主进程的话，安装 resolve 之前一次定时器都轮不到
    let ticks = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      ticks += 1;
      timer = setTimeout(tick, 0);
    };
    timer = setTimeout(tick, 0);
    try {
      const outcome = await installSkillArchive(buf, 'big.zip', 'zip', { skillsDir });
      expect(outcome.imported[0]!.files).toBe(2001);
      expect(fs.readdirSync(path.join(skillsDir, 'big', 'assets'))).toHaveLength(2000);
    } finally {
      clearTimeout(timer);
    }
    expect(ticks).toBeGreaterThanOrEqual(10);
  });

  it('分类：imported（含 skipped）记分类，failures 不记；记分类抛错只告警', async () => {
    const archive = makeArchive({ 'cat-a/SKILL.md': SKILL_MD('Cat A', 'a') });
    await installSkillArchive(archive, 'cat.zip', 'zip', { skillsDir, category: '归类' });
    expect(getSkillCategoryMap().get('custom:cat-a')).toBe('归类');
    // 同内容重装（幂等跳过）→ 仍记分类（可更新）
    const again = await installSkillArchive(archive, 'cat.zip', 'zip', { skillsDir, category: '新归类' });
    expect(again.imported[0]!.outcome).toBe('skipped');
    expect(getSkillCategoryMap().get('custom:cat-a')).toBe('新归类');
    // 留空 → 不动已有分类行
    await installSkillArchive(archive, 'cat.zip', 'zip', { skillsDir });
    expect(getSkillCategoryMap().get('custom:cat-a')).toBe('新归类');
    // failures 不记：skillsDir 指向一个文件 → 落盘必失败
    const blocked = path.join(tmpRoot, 'blocked-skills');
    fs.writeFileSync(blocked, '不是目录');
    const failed = await installSkillArchive(
      makeArchive({ 'cat-fail/SKILL.md': SKILL_MD('Cat Fail', 'f') }),
      'f.zip',
      'zip',
      { skillsDir: blocked, category: '归类' },
    );
    expect(failed.imported).toEqual([]);
    expect(failed.failures.map((f) => f.slug)).toEqual(['cat-fail']);
    expect(getSkillCategoryMap().has('custom:cat-fail')).toBe(false);
    // 记分类抛错只告警：安装照常成功返回
    mockUpsertCategory.mockImplementationOnce(() => {
      throw new Error('库锁住了（夹具）');
    });
    const warned = await installSkillArchive(
      makeArchive({ 'cat-warn/SKILL.md': SKILL_MD('Cat Warn', 'w') }),
      'w.zip',
      'zip',
      { skillsDir, category: '归类' },
    );
    expect(warned.imported.map((s) => s.slug)).toEqual(['cat-warn']);
    expect(warned.failures).toEqual([]);
    const warnCalls = vi.mocked(logger.warn).mock.calls.filter((c) => String(c[0]).includes('分类写入失败'));
    expect(warnCalls).toHaveLength(1);
    expect(JSON.stringify(warnCalls[0])).toContain('cat-warn');
    expect(JSON.stringify(warnCalls[0])).toContain('库锁住了');
  });
});

describe('SkillInstallPartialError', () => {
  const imported: InstalledSkill[] = [
    {
      slug: 'a',
      name: 'a',
      description: '',
      dir: '/skills/a',
      files: 1,
      bytes: 1,
      topLevel: ['SKILL.md'],
      outcome: 'installed',
    },
    {
      slug: 'b',
      name: 'b',
      description: '',
      dir: '/skills/b',
      files: 1,
      bytes: 1,
      topLevel: ['SKILL.md'],
      outcome: 'overwritten',
    },
  ];
  const failures = [{ slug: 'c', reason: 'EACCES: permission denied' }];

  it('message 同时列出已装与失败；imported / failures 可读', () => {
    const err = new SkillInstallPartialError({ imported, failures });
    expect(err.message).toBe('部分技能安装失败——已安装：a、b；失败：c（EACCES: permission denied）');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('SkillInstallPartialError');
    expect(err.imported.map((s) => s.slug)).toEqual(['a', 'b']);
    expect(err.failures).toEqual(failures);
  });

  it('一个都没装成 → 不说「部分」', () => {
    const err = new SkillInstallPartialError({ imported: [], failures });
    expect(err.message).toBe('技能安装失败——失败：c（EACCES: permission denied）');
  });
});

describe('skill-archive-base', () => {
  it('常量：归档 100MB、解压后 1GB', () => {
    expect(base.MAX_SKILL_ARCHIVE_BYTES).toBe(100 * 1024 * 1024);
    expect(MAX_SKILL_UNPACKED_BYTES).toBe(1024 * 1024 * 1024);
  });

  it('listBuiltinSkillSlugs：内置目录下直接含 SKILL.md 的一层子目录', () => {
    const slugs = listBuiltinSkillSlugs();
    expect(slugs).toContain('create-skill');
    const builtinDir = base.resolveBuiltinSkillsDir();
    const expected = fs
      .readdirSync(builtinDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(builtinDir, e.name, 'SKILL.md')))
      .map((e) => e.name)
      .sort();
    expect(slugs).toEqual(expected);
  });
});

describe('模块纪律（源码读取锁）', () => {
  const srcDir = path.resolve(__dirname, '../../src/main/skill');

  /** 取出全部 import / re-export 语句的模块说明符（支持多行；先剥注释——注释里举例的 import 不算数） */
  function importSpecifiers(source: string): string[] {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const out: string[] = [];
    const statement = /(?:^|\n)\s*(?:import|export)\b[^;'"]*?from\s*['"]([^'"]+)['"]/g;
    const sideEffect = /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g;
    for (const re of [statement, sideEffect]) {
      for (const m of code.matchAll(re)) out.push(m[1]!);
    }
    return out;
  }

  it('契约锁：zip-uploader 再导出的四个助手与 base 模块是同一函数引用', () => {
    expect(zipUploader.nameToSlug).toBe(base.nameToSlug);
    expect(zipUploader.isIgnoredEntry).toBe(base.isIgnoredEntry);
    expect(zipUploader.parseFrontmatter).toBe(base.parseFrontmatter);
    expect(zipUploader.resolveBuiltinSkillsDir).toBe(base.resolveBuiltinSkillsDir);
  });

  it('叶子约束：skill-archive-base 只依赖 node 内建、js-yaml 与 util/bundled-runtime（不 import skill/ 其它模块、agent/、electron）', () => {
    const specifiers = importSpecifiers(fs.readFileSync(path.join(srcDir, 'skill-archive-base.ts'), 'utf8'));
    // 解析自检：认得既有的几条 import，防止解析失效后「零语句恒绿」
    expect(specifiers).toContain('js-yaml');
    expect(specifiers).toContain('../util/bundled-runtime');
    const ALLOWED = ['node:fs', 'node:path', 'js-yaml', '../util/bundled-runtime'];
    expect(specifiers.filter((s) => !ALLOWED.includes(s))).toEqual([]);
  });

  it('导入纪律：archive-install 对 agent/runtime-registry 只有调用期动态 import（静态边会成环）', () => {
    const source = fs.readFileSync(path.join(srcDir, 'archive-install.ts'), 'utf8');
    const specifiers = importSpecifiers(source);
    // 解析自检：认得既有的静态 import
    expect(specifiers).toContain('./skill-archive-base');
    expect(specifiers).toContain('../plugin/assembly');
    expect(specifiers.some((s) => s.includes('runtime-registry'))).toBe(false);
    // 重配置出口确实在，且是动态 import
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).toMatch(/\bimport\(\s*['"]\.\.\/agent\/runtime-registry['"]\s*\)/);
  });
});
