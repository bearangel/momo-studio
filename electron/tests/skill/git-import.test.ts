// electron/tests/skill/git-import.test.ts
//
// P2.6：Git 仓库 skill 导入服务测试（spec 2026-09-24 §3，D1-D6）。
//
// 测试覆盖（brief 10 用例清单展开）：
//   1. buildArchiveUrl：github codeload / 尾斜杠与 .git 后缀归一 / gitlab archive /
//      www.github.com 同 github / gitee 拒（暂不支持）/ http 拒（https）/ 缺 owner/repo 拒
//   2. scan：superpowers 形态归档 → 2 个 skill（slug/name/description 来自 frontmatter），
//      README/垃圾文件不产生条目；tmp 下存在 git-import-<importId>.zip
//   3. scan 根级 SKILL.md（无包裹目录）→ slug = nameToSlug(frontmatter.name)
//   4. scan 未发现 SKILL.md → 抛错
//   5. scan 残留清理：tmp 下既有 git-import-stale.zip 被删
//   6. import 落盘：SKILL.md + references 资产 + .sha256；README 不落盘；imported=2；tmp 清理
//   7. 幂等：同内容重扫重导 → .sha256 内容一致（内部跳过重写）
//   8. 覆盖更新：SKILL.md 内容变化后重导入 → 目标目录为新版
//   9. importId 一次性：同 importId 二次 import 抛「失效」
//   10. 路径防御：entry 名含 .. → 该条目不计入（不越界落盘）；只有这种条目的归档 → scan 抛
//
// 2026-12-22 起识别与落盘委托归档安装核（技能包安装通道设计 §6.2 / §6.3，语义由
// tests/skill/archive-install.test.ts 锁），本文件追加锁「Git 导入入口」这一层：
//   11. resolveSkillSourceUrl：仓库地址 → repo（codeload HEAD）；github.com 的
//       /archive/<ref>.zip → archive-direct（按 repo 规则恒剥顶层）；releases/download/
//       <tag>/<file>.zip → zip-direct（按 zip 规则、label = 文件名去 .zip）；非白名单 /
//       非 https 抛中文错
//   12. fetchSkillArchive（真实下载实现 + fetch 桩）：停滞 30 秒、总时长 10 分钟、
//       慢而不断装得完、大小上限、404 / 401 文案、网络层失败给人话（对齐 util/network-error
//       的单点：中段是人话、原文进告警日志、cause 保留；超时不经过这层）
//   13. 扫描阶段撞名（插件技能 / 系统预置）→ scan 拒绝，不建会话
//
// 隔离策略（mock 收窄——只 mock 网络边界）：
//   - fetchZip 注入 fixture zip（AdmZip 现场打包），零真实网络；下载用例只桩全局 fetch，
//     fetchSkillArchive 本体照跑
//   - tmpDir / skillsDir 注入临时目录，不依赖 AP_USER_DATA_DIR
//   - 解析 / 剥顶层 / 扫描 / 落盘全部走真实实现
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 重配置出口整模块替身（T6 触发源断言面）：本文件只关心「写成功后被发起」。
// git-import 对注册表是调用期动态 import（resource/ipc.handlers 求值期模块图纪律），
// 替身照常拦得到。
const { mockReconfigureAll } = vi.hoisted(() => ({
  mockReconfigureAll: vi.fn(async (): Promise<string[]> => []),
}));
vi.mock('../../src/main/agent/runtime-registry', () => ({
  // zip-uploader（本模块静态依赖）同图加载——常用出口一并给桩
  reconfigureAllRunningMembers: mockReconfigureAll,
  reconfigureMemberRuntime: vi.fn(async (): Promise<string[]> => []),
  stopAgentRuntime: vi.fn(async (): Promise<void> => undefined),
  broadcastWriteGrantDenied: vi.fn(),
}));
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import AdmZip from 'adm-zip';
import {
  FETCH_STALL_MS, FETCH_TOTAL_MS,
  archiveLabelOf, archiveOriginOf, buildArchiveUrl,
  fetchSkillArchive, importGitRepoSkills, resolveSkillSourceUrl, scanGitRepoSkills,
} from '../../src/main/skill/git-import';
import { MAX_SKILL_ARCHIVE_BYTES } from '../../src/main/skill/skill-archive-base';
import { closeDb, runMigrations } from '../../src/main/storage/db';
import { getSkillCategoryMap, upsertSkillCategory } from '../../src/main/storage/skill-categories/repo';
import { logger } from '../../src/main/logger';
import { seedPluginSkill } from './plugin-skill-fixture';

const tmpRoot = path.join(os.tmpdir(), `ap-git-import-${Date.now()}`);
const skillsDir = path.join(tmpRoot, 'skills');

/** 构造 superpowers 形态的归档 zip：顶层 <repo>-<branch>/ 包 skills/<名>/SKILL.md(+资产) */
function makeArchive(entries: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(entries)) zip.addFile(name, Buffer.from(content, 'utf-8'));
  return zip.toBuffer();
}

/**
 * 构造 entry 名真正含 `..` 的 zip：AdmZip addFile 的 fixPath 会把 `..` 归一化掉，
 * 故先用等长占位段 `qz/` 打包，再对 buffer 做等长二进制替换为 `../`（偏移与
 * filename length 字段零漂移）。entry 名在 zip 内出现两次（local header +
 * central directory），替换计数不符即抛错——防压缩数据意外碰撞导致静默污染。
 */
function makeArchiveWithDotDot(entries: Array<{ name: string; content: string }>): Buffer {
  const zip = new AdmZip();
  for (const e of entries) zip.addFile(e.name, Buffer.from(e.content, 'utf-8'));
  const buf = zip.toBuffer();
  const token = Buffer.from('qz/');
  const dots = Buffer.from('../');
  const expected =
    entries.reduce((n, e) => n + e.name.split('qz/').length - 1, 0) * 2; // local + central 各一份
  let idx = 0;
  let patched = 0;
  while ((idx = buf.indexOf(token, idx)) !== -1) {
    dots.copy(buf, idx);
    idx += token.length;
    patched += 1;
  }
  if (patched !== expected) {
    throw new Error(`占位符替换数异常：期望 ${expected} 实际 ${patched}（占位符与压缩数据冲突，请换 token）`);
  }
  return buf;
}
const SKILL_MD = (name: string, desc: string) =>
  `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(desc)}\n---\n\n正文 ${name}\n`;

const SUPERPOWERS_LIKE = {
  'superpowers-main/skills/brainstorming/SKILL.md': SKILL_MD('Brainstorming', '想法变设计'),
  'superpowers-main/skills/brainstorming/references/guide.md': '# 指南',
  'superpowers-main/skills/tdd/SKILL.md': SKILL_MD('TDD', '测试驱动'),
  'superpowers-main/README.md': '# 非 skill 文件',
  // 包裹级 __MACOSX 不被 isIgnoredEntry 过滤（只匹配根级前缀），但不在任何 skill 前缀下故无害
  'superpowers-main/__MACOSX/junk': '垃圾',
  'superpowers-main/skills/.DS_Store': '垃圾',
};

// 分类落库（任务 5）需要真实迁移链：库落在注入的 tmpRoot 下，不碰真实用户目录。
beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('buildArchiveUrl — host 适配与 URL 归一（D1/D6）', () => {
  it('github → codeload HEAD；尾斜杠 / .git 后缀 / www 前缀均归一', () => {
    const expected = 'https://codeload.github.com/obra/superpowers/zip/HEAD';
    expect(buildArchiveUrl('https://github.com/obra/superpowers')).toBe(expected);
    expect(buildArchiveUrl('https://github.com/obra/superpowers/')).toBe(expected);
    expect(buildArchiveUrl('https://github.com/obra/superpowers.git')).toBe(expected);
    expect(buildArchiveUrl('https://www.github.com/obra/superpowers')).toBe(expected);
  });

  it('gitlab → /-/archive/HEAD/<repo>.zip', () => {
    expect(buildArchiveUrl('https://gitlab.com/gitlab-org/gitlab')).toBe(
      'https://gitlab.com/gitlab-org/gitlab/-/archive/HEAD/gitlab.zip',
    );
  });

  it('非白名单 host / 非 https / 缺 owner-repo 均抛中文错', () => {
    expect(() => buildArchiveUrl('https://gitee.com/x/y')).toThrow(/暂不支持/);
    expect(() => buildArchiveUrl('http://github.com/x/y')).toThrow(/https/);
    // 消息为「需含 <owner>/<repo>」（尖括号隔开，不能写作 /owner\/repo/）
    expect(() => buildArchiveUrl('https://github.com/x')).toThrow(/需含 <owner>\/<repo>/);
  });
});

describe('scanGitRepoSkills — 下载 + 全深度扫描', () => {
  it('superpowers 形态归档 → 2 个 skill，name/description 来自 frontmatter；tmp 落盘 zip', async () => {
    const result = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => makeArchive(SUPERPOWERS_LIKE),
      tmpDir: tmpRoot,
    });

    // importId 是 importGitRepoSkills 的消费凭证——断言其真实形态（randomUUID）
    expect(result.importId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(result.skills).toHaveLength(2);
    expect(result.skills.map((s) => s.slug).sort()).toEqual(['brainstorming', 'tdd']);
    const bs = result.skills.find((s) => s.slug === 'brainstorming')!;
    expect(bs.name).toBe('Brainstorming');
    expect(bs.description).toBe('想法变设计');
    // README / __MACOSX / .DS_Store 不产生条目
    expect(result.skills.some((s) => s.slug === 'README.md' || s.slug === '__MACOSX')).toBe(false);
    // scan 阶段 zip 落 tmp（供 import 二次消费，避免二次下载——D5）
    expect(fs.existsSync(path.join(tmpRoot, `git-import-${result.importId}.zip`))).toBe(true);
  });

  it('根级 SKILL.md（无包裹目录）→ 1 个 skill，slug = nameToSlug(frontmatter.name)', async () => {
    const result = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => makeArchive({
        'SKILL.md': SKILL_MD('Root Level Skill', '根级'),
        'assets/a.md': '# a',
      }),
      tmpDir: tmpRoot,
    });
    expect(result.skills).toHaveLength(1);
    expect(result.skills[0]!.slug).toBe('root-level-skill');
    expect(result.skills[0]!.name).toBe('Root Level Skill');
    // 根级 skill 导入 = 全部文件直落 <slug>/（dirPrefix 为空分支）
    const imp = await importGitRepoSkills(result.importId, { skillsDir });
    expect(imp.imported.map((s) => s.slug)).toEqual(['root-level-skill']);
    expect(fs.existsSync(path.join(skillsDir, 'root-level-skill', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'root-level-skill', 'assets', 'a.md'))).toBe(true);
  });

  it('归档内无 SKILL.md（只有 README）→ 抛错', async () => {
    await expect(
      scanGitRepoSkills('https://github.com/obra/superpowers', {
        fetchZip: async () => makeArchive({ 'superpowers-main/README.md': '# x' }),
        tmpDir: tmpRoot,
      }),
    ).rejects.toThrow(/未发现 SKILL\.md/);
  });

  it('scan 前清理 tmp 下既有 git-import-* 残留（进程崩溃兜底——D5）', async () => {
    fs.writeFileSync(path.join(tmpRoot, 'git-import-stale.zip'), 'stale');
    await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => makeArchive(SUPERPOWERS_LIKE),
      tmpDir: tmpRoot,
    });
    expect(fs.existsSync(path.join(tmpRoot, 'git-import-stale.zip'))).toBe(false);
  });

  it('SKILL.md 所在条目名含 .. → 该条目被路径防御跳过，整包没有别的 SKILL.md → scan 阶段抛「未发现 SKILL.md」', async () => {
    // 2026-12-22 起条目过滤在归档安装核里：原始名含 `..` 的条目整条不计入（路径防御 1），
    // 不再走到「非法 slug」——无论哪一种，都是 scan 阶段拒绝、不建会话、零写入
    await expect(
      scanGitRepoSkills('https://github.com/obra/superpowers', {
        // qz/ 占位 → 二进制替换为 ../（AdmZip addFile 会归一化 ..，见 helper 注释）
        fetchZip: async () => makeArchiveWithDotDot([
          { name: 'superpowers-main/skills/qz/SKILL.md', content: SKILL_MD('Bad', 'x') },
        ]),
        tmpDir: tmpRoot,
      }),
    ).rejects.toThrow('未发现 SKILL.md');
    expect(fs.readdirSync(tmpRoot).filter((f) => f.startsWith('git-import-'))).toEqual([]);
  });
});

describe('importGitRepoSkills — 落盘 + 幂等/覆盖 + 一次性会话', () => {
  it('scan 后立即 import → SKILL.md + references 资产 + .sha256 落盘；README 不落盘；tmp 清理', async () => {
    const scan = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => makeArchive(SUPERPOWERS_LIKE),
      tmpDir: tmpRoot,
    });
    const imp = await importGitRepoSkills(scan.importId, { skillsDir });

    expect(imp.imported).toHaveLength(2);
    expect(imp.failures).toEqual([]);
    // brainstorming：SKILL.md + 资产 + hash 标记
    expect(fs.existsSync(path.join(skillsDir, 'brainstorming', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'brainstorming', 'references', 'guide.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'brainstorming', '.sha256'))).toBe(true);
    // tdd 同理
    expect(fs.existsSync(path.join(skillsDir, 'tdd', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'tdd', '.sha256'))).toBe(true);
    // 仓库根 README 不属于任何 skill 目录 → 不落盘
    expect(fs.existsSync(path.join(skillsDir, 'README.md'))).toBe(false);
    // tmp zip 一次性消费后清理（D5）
    expect(fs.existsSync(path.join(tmpRoot, `git-import-${scan.importId}.zip`))).toBe(false);
  });

  it('同内容重复 scan+import → .sha256 内容一致（幂等跳过，不重写）', async () => {
    const buf = makeArchive(SUPERPOWERS_LIKE);
    const s1 = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => buf, tmpDir: tmpRoot,
    });
    await importGitRepoSkills(s1.importId, { skillsDir });
    const hashFile = path.join(skillsDir, 'brainstorming', '.sha256');
    const hash1 = fs.readFileSync(hashFile, 'utf-8');
    const mtime1 = fs.statSync(hashFile).mtimeMs;

    const s2 = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => buf, tmpDir: tmpRoot,
    });
    const r2 = await importGitRepoSkills(s2.importId, { skillsDir });

    expect(r2.imported).toHaveLength(2);
    // 跳过重写：hash 内容等价且文件未被重写（mtime 不变）
    expect(fs.readFileSync(hashFile, 'utf-8')).toBe(hash1);
    expect(fs.statSync(hashFile).mtimeMs).toBe(mtime1);
  });

  it('SKILL.md 内容变化后重导入 → 目标目录为新版（覆盖更新语义）', async () => {
    const v1 = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => makeArchive(SUPERPOWERS_LIKE), tmpDir: tmpRoot,
    });
    await importGitRepoSkills(v1.importId, { skillsDir });

    const v2 = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => makeArchive({
        ...SUPERPOWERS_LIKE,
        'superpowers-main/skills/brainstorming/SKILL.md': SKILL_MD('Brainstorming', '新版描述'),
      }),
      tmpDir: tmpRoot,
    });
    const r2 = await importGitRepoSkills(v2.importId, { skillsDir });

    expect(r2.imported).toHaveLength(2);
    const md = fs.readFileSync(path.join(skillsDir, 'brainstorming', 'SKILL.md'), 'utf-8');
    expect(md).toContain('新版描述');
  });

  it('同 importId 第二次 import → 抛「导入会话已失效」', async () => {
    const scan = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => makeArchive(SUPERPOWERS_LIKE), tmpDir: tmpRoot,
    });
    await importGitRepoSkills(scan.importId, { skillsDir });
    await expect(importGitRepoSkills(scan.importId, { skillsDir })).rejects.toThrow(/失效/);
  });

  // 终审修复波（I2 的同类，R42）：与 agent 的 install_skill 同一形态——扫描时落 tmp、导入时读回。
  // 扫描时存归档的 SHA-256，导入读回后比对：预览清单列的是扫描到的那一份，暂存被换成另一份合法归档时
  // 不能照装。既有的「会话已失效」文案不变。
  it('扫描之后暂存被换成另一份合法归档（技能同名、内容不同）→ 导入报「导入会话已失效，请重新扫描」：零写入、tmp 文件已删、留一条告警', async () => {
    const scan = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => makeArchive(SUPERPOWERS_LIKE), tmpDir: tmpRoot,
    });
    const staged = path.join(tmpRoot, `git-import-${scan.importId}.zip`);
    expect(fs.existsSync(staged)).toBe(true);
    fs.writeFileSync(staged, makeArchive({
      'superpowers-main/skills/brainstorming/SKILL.md': SKILL_MD('Brainstorming', '确认之前被换进来的另一版'),
    }));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await expect(importGitRepoSkills(scan.importId, { skillsDir })).rejects.toThrow('导入会话已失效，请重新扫描');
      // 零写入：两个技能都没落盘；tmp 下的暂存已删；会话已消费（再导一次仍报失效）
      expect(fs.existsSync(path.join(skillsDir, 'brainstorming'))).toBe(false);
      expect(fs.existsSync(path.join(skillsDir, 'tdd'))).toBe(false);
      expect(fs.existsSync(staged)).toBe(false);
      expect(fs.readdirSync(tmpRoot).filter((f) => f.startsWith('git-import-'))).toEqual([]);
      const swappedWarns = warn.mock.calls.filter((c) => String(c[0]).includes('不是同一份归档'));
      expect(swappedWarns).toHaveLength(1);
      expect(JSON.stringify(swappedWarns[0])).toContain(staged);
    } finally {
      warn.mockRestore();
    }
  });

  it('扫描时的暂存原样 → 导入按它落盘（摘要一致，无告警）', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const scan = await scanGitRepoSkills('https://github.com/obra/superpowers', {
        fetchZip: async () => makeArchive(SUPERPOWERS_LIKE), tmpDir: tmpRoot,
      });
      const imp = await importGitRepoSkills(scan.importId, { skillsDir });
      expect(imp.imported.map((s) => s.slug).sort()).toEqual(['brainstorming', 'tdd']);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('不是同一份归档'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('根级 SKILL.md 无 frontmatter.name → scan/import 均以仓库名兜底 slug（对称，P2.6 Task 1 Minor ①）', async () => {
    // 根级无 name：scan 阶段 slug 兜底链落到仓库名（URL 第二段，.git 后缀已剥）；
    // import 阶段须从会话取同一仓库名重导出 collectSkillRoots——否则 slug 兜底为空串
    // 抛「非法 slug」，与 scan 结果不对称（根级条目永远导不进）。
    const scan = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => makeArchive({
        'SKILL.md': '---\ndescription: 根级无名字\n---\n\n正文\n',
      }),
      tmpDir: tmpRoot,
    });
    expect(scan.skills).toHaveLength(1);
    expect(scan.skills[0]!.slug).toBe('superpowers');
    expect(scan.skills[0]!.name).toBe('superpowers');
    const imp = await importGitRepoSkills(scan.importId, { skillsDir });
    expect(imp.imported.map((s) => s.slug)).toEqual(['superpowers']);
    expect(imp.failures).toEqual([]);
    expect(fs.existsSync(path.join(skillsDir, 'superpowers', 'SKILL.md'))).toBe(true);
  });

  it('skill 目录内 entry 名含 .. → 跳过（不抛错、不越界落盘）', async () => {
    // skillsDir 嵌套一层：越界路径 resolve 后落在 tmpRoot 内，断言完全隔离
    const nestedSkillsDir = path.join(tmpRoot, 'nested', 'skills');
    const scan = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      // qz/qz/qz 占位 → 二进制替换为 ../../../（AdmZip addFile 会归一化 ..，见 helper 注释）
      fetchZip: async () => makeArchiveWithDotDot([
        { name: 'superpowers-main/skills/evil/SKILL.md', content: SKILL_MD('Evil', 'x') },
        { name: 'superpowers-main/skills/evil/qz/qz/qz/etc/passwd', content: 'hacked' },
      ]),
      tmpDir: tmpRoot,
    });
    const imp = await importGitRepoSkills(scan.importId, { skillsDir: nestedSkillsDir });

    // 合法 skill 正常导入；越界条目被防御跳过（不产生 failure、不抛错）
    expect(imp.imported.map((s) => s.slug)).toEqual(['evil']);
    expect(imp.failures).toEqual([]);
    expect(fs.existsSync(path.join(nestedSkillsDir, 'evil', 'SKILL.md'))).toBe(true);
    // tmpRoot/nested/skills/evil/../../../etc/passwd → resolve = tmpRoot/etc/passwd（未写入）
    expect(fs.existsSync(path.join(tmpRoot, 'etc', 'passwd'))).toBe(false);
  });
});

// ─── 写成功 → 全局池内重配置（T6 触发源第二批）──────────────────────────────
// git 导入落盘成功后发起 reconfigureAllRunningMembers（fire-and-forget）；幂等
// 重导入（同 hash 零写盘）不发起（D17 口径）。断言面 = 出口函数被调用。
describe('git 导入 — 写成功接全局池内重配置（T6）', () => {
  it('导入落盘成功 → reconfigureAllRunningMembers 被发起一次', async () => {
    mockReconfigureAll.mockClear();
    const scan = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () =>
        makeArchive({
          'superpowers-main/skills/alpha/SKILL.md': SKILL_MD('Alpha', '重配置面'),
        }),
      tmpDir: tmpRoot,
    });
    const imp = await importGitRepoSkills(scan.importId, { skillsDir });
    expect(imp.imported.map((s) => s.slug)).toEqual(['alpha']);
    // fire 是 fire-and-forget（调用期动态 import 落在微任务里）——异步等它
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
  });

  it('同内容幂等重导入（零写盘）→ 不发起重配置', async () => {
    const archive = makeArchive({
      'superpowers-main/skills/beta/SKILL.md': SKILL_MD('Beta', '幂等面'),
    });
    const scan1 = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => archive,
      tmpDir: tmpRoot,
    });
    mockReconfigureAll.mockClear();
    await importGitRepoSkills(scan1.importId, { skillsDir }); // 首导落盘
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));

    mockReconfigureAll.mockClear();
    const scan2 = await scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => archive,
      tmpDir: tmpRoot,
    });
    const imp2 = await importGitRepoSkills(scan2.importId, { skillsDir }); // 同 hash 幂等
    expect(imp2.imported.map((s) => s.slug)).toEqual(['beta']); // imported 含幂等命中项
    await new Promise((r) => setTimeout(r, 20)); // flush 后台微任务
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });
});

// ─── 可选分类（任务 5）──────────────────────────────────────────────────────
// 语义三处统一：留空（undefined / 空串 / 全空白）= 不改动已有分类；新技能留空
// 由读侧派生「未分类」。分类名校验发生在消费导入会话之前——非法名时会话保持
// 有效，用户可带正确分类重试。夹具走真实迁移链 + 真实分类 repo。
describe('git 导入 — 可选分类', () => {
  const scanOnce = (archive: Buffer) =>
    scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => archive,
      tmpDir: tmpRoot,
    });

  it('imported 全部记分类（同 hash 跳过的也记）；留空不动已有分类', async () => {
    const archive = makeArchive({
      'superpowers-main/skills/cat-a/SKILL.md': SKILL_MD('Cat A', 'a'),
      'superpowers-main/skills/cat-b/SKILL.md': SKILL_MD('Cat B', 'b'),
    });

    const s1 = await scanOnce(archive);
    const r1 = await importGitRepoSkills(s1.importId, { skillsDir }, '归类');
    expect(r1.imported.map((s) => s.slug).sort()).toEqual(['cat-a', 'cat-b']);
    expect(getSkillCategoryMap().get('custom:cat-a')).toBe('归类');
    expect(getSkillCategoryMap().get('custom:cat-b')).toBe('归类');

    // 同内容重扫重导（两个都命中幂等跳过）→ imported 仍含它们，分类照常更新
    const s2 = await scanOnce(archive);
    const r2 = await importGitRepoSkills(s2.importId, { skillsDir }, '新归类');
    expect(r2.imported.map((s) => s.slug).sort()).toEqual(['cat-a', 'cat-b']);
    expect(getSkillCategoryMap().get('custom:cat-a')).toBe('新归类');
    expect(getSkillCategoryMap().get('custom:cat-b')).toBe('新归类');

    // 留空（缺省 / 全空白）→ 不动已有分类行
    const s3 = await scanOnce(archive);
    await importGitRepoSkills(s3.importId, { skillsDir });
    const s4 = await scanOnce(archive);
    await importGitRepoSkills(s4.importId, { skillsDir }, '   ');
    expect(getSkillCategoryMap().get('custom:cat-a')).toBe('新归类');
    expect(getSkillCategoryMap().get('custom:cat-b')).toBe('新归类');

    // F2 修复波：null 与留空同口径——不报错、不动已有分类行
    const s5 = await scanOnce(archive);
    await importGitRepoSkills(s5.importId, { skillsDir }, null as unknown as string);
    expect(getSkillCategoryMap().get('custom:cat-a')).toBe('新归类');
    expect(getSkillCategoryMap().get('custom:cat-b')).toBe('新归类');
  });

  // F6 修复波（台账 L91）：git 侧「空串留空」格——空串与缺省 / 全空白同口径，
  // 不改动已有分类行
  it('分类为空串视同留空：不报错、不改动已有分类', async () => {
    const archive = makeArchive({
      'superpowers-main/skills/cat-blank/SKILL.md': SKILL_MD('Cat Blank', 'b'),
    });
    // 先有旧分类行（如早前导入时归过类）
    upsertSkillCategory('custom', 'cat-blank', '旧类');

    const s = await scanOnce(archive);
    const imp = await importGitRepoSkills(s.importId, { skillsDir }, '');
    expect(imp.imported.map((x) => x.slug)).toEqual(['cat-blank']);
    expect(imp.failures).toEqual([]);
    expect(getSkillCategoryMap().get('custom:cat-blank')).toBe('旧类');
  });

  it('failures 里的技能不记分类', async () => {
    const s = await scanOnce(
      makeArchive({
        'superpowers-main/skills/cat-fail/SKILL.md': SKILL_MD('Cat Fail', 'f'),
      }),
    );
    // skillsDir 指向一个文件 → 每个 skill 落盘必失败（failures 非空、imported 空）
    const blockedDir = path.join(tmpRoot, 'blocked-skills');
    fs.writeFileSync(blockedDir, '不是目录');

    const imp = await importGitRepoSkills(s.importId, { skillsDir: blockedDir }, '归类');
    expect(imp.imported).toEqual([]);
    expect(imp.failures.map((f) => f.slug)).toEqual(['cat-fail']);
    expect(getSkillCategoryMap().size).toBe(0);
  });

  it('非法分类名：抛错且导入会话不被消费（可带正确分类重试）', async () => {
    const s = await scanOnce(
      makeArchive({
        'superpowers-main/skills/cat-retry/SKILL.md': SKILL_MD('Cat Retry', 'r'),
      }),
    );

    await expect(
      importGitRepoSkills(s.importId, { skillsDir }, '字'.repeat(41)),
    ).rejects.toThrow(/分类/);
    // 会话仍有效：tmp zip 未被清理（校验发生在 IMPORT_SESSIONS.delete 之前）
    expect(fs.existsSync(path.join(tmpRoot, `git-import-${s.importId}.zip`))).toBe(true);
    // 校验先于落盘：目录与分类表零写入
    expect(fs.existsSync(path.join(skillsDir, 'cat-retry'))).toBe(false);
    expect(getSkillCategoryMap().size).toBe(0);

    // 带正确分类重试成功
    const imp = await importGitRepoSkills(s.importId, { skillsDir }, '正确类');
    expect(imp.imported.map((x) => x.slug)).toEqual(['cat-retry']);
    expect(getSkillCategoryMap().get('custom:cat-retry')).toBe('正确类');
  });
});

// ─── 地址解析：仓库地址 / archive 直链 / Release 直链（技能包安装通道设计 §6.3）──────
// 界面 Git 导入与 agent 的 install_skill 共用这一个解析（Task 4 复用）：仓库地址 → 默认分支
// 归档；github.com 的两种 zip 直链原样下载；其余一律回落 buildArchiveUrl（白名单不放松）。
describe('resolveSkillSourceUrl / archiveOriginOf / archiveLabelOf', () => {
  it('仓库地址 → repo（codeload HEAD）；/tree/main 等多余段忽略', () => {
    const repo = {
      kind: 'repo',
      url: 'https://codeload.github.com/obra/superpowers/zip/HEAD',
      repoName: 'superpowers',
    };
    expect(resolveSkillSourceUrl('https://github.com/obra/superpowers')).toEqual(repo);
    expect(resolveSkillSourceUrl('https://github.com/obra/superpowers/tree/main/skills')).toEqual(repo);
    expect(resolveSkillSourceUrl('https://gitlab.com/gitlab-org/gitlab.git')).toEqual({
      kind: 'repo',
      url: 'https://gitlab.com/gitlab-org/gitlab/-/archive/HEAD/gitlab.zip',
      repoName: 'gitlab',
    });
  });

  it('releases/download/<tag>/<file>.zip → zip-direct，url 原样，label = 文件名去 .zip', () => {
    const raw = 'https://github.com/hugohe3/ppt-master/releases/download/v8.0.0/ppt-master-skill-v8.0.0.zip';
    expect(resolveSkillSourceUrl(raw)).toEqual({
      kind: 'zip-direct',
      url: raw,
      repoName: 'ppt-master',
      label: 'ppt-master-skill-v8.0.0',
    });
  });

  it('archive/<ref>.zip → archive-direct，url 原样', () => {
    for (const raw of [
      'https://github.com/hugohe3/ppt-master/archive/refs/heads/main.zip',
      'https://github.com/hugohe3/ppt-master/archive/abc1234.zip',
      'https://www.github.com/hugohe3/ppt-master/archive/main.zip',
    ]) {
      expect(resolveSkillSourceUrl(raw)).toEqual({ kind: 'archive-direct', url: raw, repoName: 'ppt-master' });
    }
  });

  it('非白名单 host / 非 https → 抛中文错（buildArchiveUrl 原口径）', () => {
    expect(() => resolveSkillSourceUrl('https://gitee.com/x/y/releases/download/v1/a.zip')).toThrow(/暂不支持/);
    expect(() => resolveSkillSourceUrl('http://github.com/x/y/archive/main.zip')).toThrow(/https/);
    expect(() => resolveSkillSourceUrl('https://github.com/x')).toThrow(/需含 <owner>\/<repo>/);
  });

  it('直链只认 github.com 的两种路径形态：其余 host 的归档地址、形态不符的 .zip 一律回落「仓库地址 → HEAD 归档」', () => {
    // gitlab 的归档直链不是直链形态：回落成 HEAD 归档（多余段忽略）
    expect(resolveSkillSourceUrl('https://gitlab.com/x/y/-/archive/main/y-main.zip')).toEqual({
      kind: 'repo',
      url: 'https://gitlab.com/x/y/-/archive/HEAD/y.zip',
      repoName: 'y',
    });
    // github.com 上别的 .zip 路径（如 /raw/）同样回落
    expect(resolveSkillSourceUrl('https://github.com/x/y/raw/main/pkg.zip')).toEqual({
      kind: 'repo',
      url: 'https://codeload.github.com/x/y/zip/HEAD',
      repoName: 'y',
    });
  });

  it('archiveOriginOf / archiveLabelOf：zip-direct → zip + 文件名标签；其余 → repo + 仓库名', () => {
    const release = resolveSkillSourceUrl('https://github.com/o/r/releases/download/v1/pkg.zip');
    const archive = resolveSkillSourceUrl('https://github.com/o/r/archive/main.zip');
    const repo = resolveSkillSourceUrl('https://gitlab.com/o/r');
    expect([archiveOriginOf(release), archiveLabelOf(release)]).toEqual(['zip', 'pkg']);
    expect([archiveOriginOf(archive), archiveLabelOf(archive)]).toEqual(['repo', 'r']);
    expect([archiveOriginOf(repo), archiveLabelOf(repo)]).toEqual(['repo', 'r']);
  });
});

// ─── 下载（fetchSkillArchive）：真实下载实现 + 全局 fetch 桩 ──────────────────────
// 停滞判定与总时长是两条独立的线（设计 §5 E-1）：连续 30 秒没有新字节才算断，慢而不断的
// 网络装得完；总时长另有 10 分钟上限。假定时器推进，流是真实的 ReadableStream——
// 它不会随 abort 拒绝 read()，正合「超时由定时器自己收口、不指望流替我们结束」的形态。
describe('fetchSkillArchive — 停滞判定 / 总时长 / 大小上限（真实 fetch 桩）', () => {
  const ARCHIVE_URL = 'https://codeload.github.com/obra/superpowers/zip/HEAD';
  const CHUNK = Buffer.from('PK\u0003\u0004chunk-of-archive', 'latin1');
  /** 最近一次 fetch 收到的 abort signal（断言「到点 / 超限中断连接」用） */
  let lastSignal: AbortSignal | undefined;

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** fetch 桩的 200 响应的吐块节奏 */
  interface StreamShape {
    chunk: Uint8Array;
    /** 之后每多少毫秒再吐一块（不给 = 紧接着吐，或只吐一块——见 count） */
    everyMs?: number;
    /** 吐满几块关闭流。不给：有节奏就一直吐、不关闭；没节奏只吐一块、不关闭（停滞的形态） */
    count?: number;
    headers?: Record<string, string>;
  }

  /**
   * fetch 桩的 200 响应：body 是真实 ReadableStream，并照真实 fetch 的行为响应 init.signal——
   * 连接被 abort 时流出错、挂着的 read() 以 abort 的理由拒绝。真实实现正靠这一点才需要
   * 「先让竞速以人话落定、再 abort」的次序；桩不仿真，次序写反也测不出来。
   */
  function streamingResponse(shape: StreamShape, signal?: AbortSignal): Response {
    const { chunk, everyMs, count, headers } = shape;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const abortSignal = signal;
        if (abortSignal) {
          abortSignal.addEventListener('abort', () => controller.error(abortSignal.reason), { once: true });
        }
        const push = (): void => {
          // 连接已断（abort 让流出了错）：真实连接不会再有数据来，桩也不许再碰控制器
          if (abortSignal?.aborted) return;
          controller.enqueue(chunk);
          sent += 1;
          if (sent === count) {
            controller.close();
            return;
          }
          if (everyMs !== undefined) timer = setTimeout(push, everyMs);
          else if (count !== undefined) push();
        };
        push();
      },
      cancel() {
        clearTimeout(timer);
      },
    });
    return new Response(stream, { status: 200, headers });
  }

  /** 桩全局 fetch：响应体按 shape 吐块；记下收到的 signal */
  function stubFetch(shape: StreamShape): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        lastSignal = init?.signal;
        return Promise.resolve(streamingResponse(shape, init?.signal));
      }),
    );
  }

  /** 桩全局 fetch：返回一个只有状态码、响应体不打算读的响应（「响应已到手就不读」的形态）；记下收到的 signal */
  function stubStatus(status: number, body: string | null = 'x'): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        lastSignal = init?.signal;
        return Promise.resolve(new Response(body, { status }));
      }),
    );
  }

  /**
   * 桩全局 fetch：响应头 200，响应体吐出一块后连接断开——下一次 read() 以给定的错误拒绝。
   * 仿真真实形态（2026-12-23 本机探针：服务端在响应头与第一块发出后 destroy 套接字，
   * Node 的 fetch 给的就是 `TypeError: terminated`，cause 的 code 是 UND_ERR_SOCKET）；记下收到的 signal。
   */
  function stubFetchErroringAfterFirstChunk(error: Error): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        lastSignal = init?.signal;
        let pulls = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            if (pulls === 1) controller.enqueue(CHUNK);
            else controller.error(error);
          },
        });
        return Promise.resolve(new Response(stream));
      }),
    );
  }

  /** 桩全局 fetch：以给定的错误拒绝——fetch 自己抛错的形态由调用方给（真实的失败形状挂在 cause 链上）；记下收到的 signal */
  function stubFetchRejecting(error: Error): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        lastSignal = init?.signal;
        return Promise.reject(error);
      }),
    );
  }

  /** 把下载的结局收成值：resolve → 归档字节，reject → Error 本身 */
  function settle(promise: Promise<Buffer>): Promise<Buffer | Error> {
    return promise.then(
      (buffer) => buffer,
      (err: Error) => err,
    );
  }

  /** 此刻看一眼结局：还没结束 → 'still-pending'（每次调用现竞速，不能提前建好——那就永远是最早那一刻的值） */
  async function peek(settled: Promise<Buffer | Error>): Promise<Buffer | Error | 'still-pending'> {
    return Promise.race([settled, Promise.resolve('still-pending' as const)]);
  }

  it('下载停滞：30 秒没有新字节 → 拒绝「下载停滞超过 30 秒」，并中断连接', async () => {
    vi.useFakeTimers();
    stubFetch({ chunk: CHUNK });
    const settled = settle(fetchSkillArchive(ARCHIVE_URL));
    await vi.advanceTimersByTimeAsync(FETCH_STALL_MS - 1);
    expect(await peek(settled)).toBe('still-pending');
    await vi.advanceTimersByTimeAsync(2);
    expect(await peek(settled)).toMatchObject({ message: '下载停滞超过 30 秒，网络不稳定，请稍后重试' });
    expect(lastSignal?.aborted).toBe(true);
    // 收尾清理（终审修复波 E9 / 台账 L132）：停滞定时器已到点、总时长定时器还挂着——finally 里必须清掉，
    // 不留一个吊着主进程的定时器（去掉 finally 里的 clearTimeout 这个变异此前会存活）
    expect(vi.getTimerCount()).toBe(0);
  });

  it('下载总时长超过 10 分钟 → 拒绝「下载超过 10 分钟」（期间一直有数据、从不停滞）', async () => {
    vi.useFakeTimers();
    stubFetch({ chunk: CHUNK, everyMs: 20_000 });
    const settled = settle(fetchSkillArchive(ARCHIVE_URL));
    await vi.advanceTimersByTimeAsync(FETCH_TOTAL_MS - 1);
    expect(await peek(settled)).toBe('still-pending');
    await vi.advanceTimersByTimeAsync(2);
    expect(await peek(settled)).toMatchObject({ message: '下载超过 10 分钟，请检查网络' });
    expect(lastSignal?.aborted).toBe(true);
    // 同上：总时长定时器已到点、最后一拍停滞定时器还挂着——收尾清掉
    expect(vi.getTimerCount()).toBe(0);
  });

  it('慢而不断的网络装得完：每 20 秒一块、共 2 分钟 → 不判停滞，完整返回', async () => {
    vi.useFakeTimers();
    stubFetch({ chunk: CHUNK, everyMs: 20_000, count: 7 });
    const settled = settle(fetchSkillArchive(ARCHIVE_URL));
    // 60 秒：单看时长早已超过停滞阈值，但数据一直在来——不该被判失败
    await vi.advanceTimersByTimeAsync(FETCH_STALL_MS * 2);
    expect(await peek(settled)).toBe('still-pending');
    await vi.advanceTimersByTimeAsync(20_000 * 5);
    expect(await peek(settled)).toEqual(Buffer.concat(Array(7).fill(CHUNK)));
  });

  it('下载到的不是 zip（HTML，HTTP 200）→ scanGitRepoSkills 拒绝「不是有效的压缩包」，不建会话', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('<!DOCTYPE html><html><body>门户劫持页</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      ),
    );
    await expect(scanGitRepoSkills('https://github.com/obra/superpowers')).rejects.toThrow(
      '不是有效的压缩包',
    );
    // 不建会话：tmp 下没有落下 git-import-*
    expect(fs.readdirSync(path.join(tmpRoot, 'tmp')).filter((f) => f.startsWith('git-import-'))).toEqual([]);
  });

  // 自家文案锚定首尾（2026-12-23 起网络层失败会包一层「下载失败：…——请检查网络或代理后重试」）：
  // 子串匹配查不出多出来的前后缀——响应到手后的这几条退出不经过那层包装
  it('404 / 401 → 「仓库不存在或为私有」；其它非 2xx → 带 HTTP 状态', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Not Found', { status: 404 })));
    await expect(fetchSkillArchive(ARCHIVE_URL)).rejects.toThrow(/^仓库不存在或为私有，当前仅支持公开仓库$/);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Unauthorized', { status: 401 })));
    await expect(fetchSkillArchive(ARCHIVE_URL)).rejects.toThrow(/^仓库不存在或为私有，当前仅支持公开仓库$/);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('oops', { status: 503 })));
    await expect(fetchSkillArchive(ARCHIVE_URL)).rejects.toThrow(/^仓库压缩包下载失败：HTTP 503$/);
  });

  it('content-length 超过 100MB → 不读响应体，拒绝「超过大小上限」', async () => {
    stubFetch({ chunk: CHUNK, headers: { 'content-length': String(MAX_SKILL_ARCHIVE_BYTES + 1) } });
    await expect(fetchSkillArchive(ARCHIVE_URL)).rejects.toThrow(/^仓库压缩包超过大小上限（100MB）$/);
  });

  /** 把一句话锚定成「恰好是它」的正则（终审修复波 E9 / 台账 L237：子串断言查不出多出来的前后缀——这几条退出紧挨着被包装的 reader.read()，将来重构时最可能被二次包裹） */
  const exact = (message: string): RegExp => new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

  it('响应已到手就不读的退出（404 / 401、其它非 2xx、无响应体、content-length 超限）→ 报错前先断开连接', async () => {
    // 响应体没人读，连接不该吊着：这几条都在响应头阶段退出、不经过竞速，直接 abort 再抛
    const cases: ReadonlyArray<[number, string | null, string]> = [
      [404, 'x', '仓库不存在或为私有，当前仅支持公开仓库'],
      [401, 'x', '仓库不存在或为私有，当前仅支持公开仓库'],
      [503, 'x', '仓库压缩包下载失败：HTTP 503'],
      [204, null, '仓库压缩包下载失败：无响应体'],
    ];
    for (const [status, body, message] of cases) {
      stubStatus(status, body);
      await expect(fetchSkillArchive(ARCHIVE_URL), `HTTP ${status}`).rejects.toThrow(exact(message));
      expect(lastSignal?.aborted, `HTTP ${status}`).toBe(true);
    }
    stubFetch({ chunk: CHUNK, headers: { 'content-length': String(MAX_SKILL_ARCHIVE_BYTES + 1) } });
    await expect(fetchSkillArchive(ARCHIVE_URL)).rejects.toThrow(exact('仓库压缩包超过大小上限（100MB）'));
    expect(lastSignal?.aborted, 'content-length 超限').toBe(true);
  });

  it('响应体累计超过 100MB（响应头没报长度）→ 流式上限拒绝，并中断连接', async () => {
    const big = Buffer.alloc(51 * 1024 * 1024); // 两块 = 102MB，超过上限
    stubFetch({ chunk: big, count: 2 });
    await expect(fetchSkillArchive(ARCHIVE_URL)).rejects.toThrow(exact('仓库压缩包超过大小上限（100MB）'));
    expect(lastSignal?.aborted).toBe(true);
  });

  // ─── 网络层失败给人话（R37：对齐 util/network-error 的单点）──────────────────
  // 中段永远是 describeNetworkError(err) 的人话——认得出给短句，认不出是它的回落「网络请求失败」。
  // Node 的 fetch 对域名解析不了 / 连接被拒 / TLS 失败 / 代理不可达一律同一句 fetch failed，区分原因的
  // 信息全在 cause 链上，所以它不透出；原始错误只进两处：告警日志（带 host、展开后的原文，不打 URL
  // 全文）与 cause。超时（自家 abort）与「响应到手就不读」的退出不经过这层——文案与次序各有锁。
  const DOWNLOAD_FAILED_LOG = '仓库压缩包下载失败';
  /** 带查询串的地址：核对「URL 全文不进日志」——token 只可能随完整地址泄漏 */
  const TOKEN_URL = `${ARCHIVE_URL}?token=SECRET-TOKEN-XYZ`;

  /** 「仓库压缩包下载失败」告警：条数 + 交给 electron-log 的 meta（host / pathname / error 三个字段） */
  const downloadWarns = (calls: unknown[][]): Array<{ host: string; pathname?: string; error: string }> =>
    calls
      .filter((call) => call[0] === DOWNLOAD_FAILED_LOG)
      .map((call) => call[1] as { host: string; pathname?: string; error: string });

  it('fetch 以 TypeError: fetch failed（cause: ENOTFOUND）拒绝 → 中段是人话「无法解析域名」；cause 保留；原文进告警日志（带 host，不带 URL 全文）', async () => {
    const original = new TypeError('fetch failed', {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND codeload.github.com'), { code: 'ENOTFOUND' }),
    });
    stubFetchRejecting(original);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const err = (await settle(fetchSkillArchive(TOKEN_URL))) as Error;
      expect(err).toMatchObject({ message: '下载失败：无法解析域名——请检查网络或代理后重试' });
      expect(err.message).not.toContain('fetch failed');
      // 诊断链保留：调用方仍拿得到原始错误（同一个对象）
      expect(err.cause).toBe(original);
      // 原文进日志：恰好一条、带 host。交给 electron-log 的 error 是**展开后的文本**——它的渲染只打
      // Error 的 name / message / stack，不带 cause（2026-12-23 用真实 electron-log 探针核过），
      // 底层原因要在这里就摊开
      const warns = downloadWarns(warnSpy.mock.calls);
      expect(warns).toHaveLength(1);
      // 不打 URL 全文：整条 meta 里没有查询串的 token（排在 host 断言之前——地址一旦被写进任何字段，
      // 红在这一条上）
      expect(JSON.stringify(warns[0])).not.toContain('SECRET-TOKEN-XYZ');
      expect(warns[0]!.host).toBe('codeload.github.com');
      // 终审修复波 E5（台账 L246 / M9）：告警只带 host 认不出是哪个仓库——另带 pathname（与 host 同处现算，
      // 不含查询串与 hash）
      expect(warns[0]!.pathname).toBe(new URL(ARCHIVE_URL).pathname);
      expect(typeof warns[0]!.error).toBe('string');
      expect(warns[0]!.error).toContain('TypeError: fetch failed');
      expect(warns[0]!.error).toContain('[cause]: Error: getaddrinfo ENOTFOUND codeload.github.com');
      expect(warns[0]!.error).toContain("code: 'ENOTFOUND'");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('响应体传到一半连接断开（terminated，cause: UND_ERR_SOCKET）→ 中段是 describeNetworkError 的回落「网络请求失败」；cause 保留；原文进告警日志', async () => {
    const original = new TypeError('terminated', {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    });
    stubFetchErroringAfterFirstChunk(original);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const err = (await settle(fetchSkillArchive(ARCHIVE_URL))) as Error;
      expect(err).toMatchObject({ message: '下载失败：网络请求失败——请检查网络或代理后重试' });
      expect(err.cause).toBe(original);
      const warns = downloadWarns(warnSpy.mock.calls);
      expect(warns).toHaveLength(1);
      expect(warns[0]!.error).toContain('terminated');
      expect(warns[0]!.error).toContain("code: 'UND_ERR_SOCKET'");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('未知形态的错误（没有 cause 的普通 Error）→ 中段回落「网络请求失败」而不是原始 message；cause 保留；原文只在告警日志里', async () => {
    const original = new Error('boom');
    stubFetchRejecting(original);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const err = (await settle(fetchSkillArchive(ARCHIVE_URL))) as Error;
      expect(err).toMatchObject({ message: '下载失败：网络请求失败——请检查网络或代理后重试' });
      // 包出来的是普通的 Error（不是第二种类外的错误），message 里没有原始 message
      expect(err.name).toBe('Error');
      expect(err.message).not.toContain('boom');
      expect(err.cause).toBe(original);
      const warns = downloadWarns(warnSpy.mock.calls);
      expect(warns).toHaveLength(1);
      expect(warns[0]!.error).toContain('boom');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('错误文本里自带查询串 token（个别错误形态会把请求地址带进 message）→ 进日志前脱敏', async () => {
    stubFetchRejecting(new Error('request to https://codeload.github.com/x.zip?token=SECRET-TOKEN-XYZ failed'));
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      await settle(fetchSkillArchive(ARCHIVE_URL));
      const warns = downloadWarns(warnSpy.mock.calls);
      expect(warns).toHaveLength(1);
      // redactSecrets 的口径：整个 `token=<值>` 换成 ***
      expect(warns[0]!.error).toContain('request to https://codeload.github.com/x.zip?*** failed');
      expect(warns[0]!.error).not.toContain('SECRET-TOKEN-XYZ');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('地址本身不合法（取不到 host）→ 报错路径上不再抛第二个错：照常包成「下载失败：…」，日志的 host 留空', async () => {
    const original = new TypeError('fetch failed');
    stubFetchRejecting(original);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const err = (await settle(fetchSkillArchive('not a url'))) as Error;
      expect(err).toMatchObject({ message: '下载失败：网络请求失败——请检查网络或代理后重试' });
      expect(err.cause).toBe(original);
      const warns = downloadWarns(warnSpy.mock.calls);
      expect(warns).toHaveLength(1);
      expect(warns[0]!.host).toBe('');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('超时（自家 abort 让 fetch / read 拒绝的那一份是竞速里的输家）不经过网络层包装：文案原样，也不记「仓库压缩包下载失败」告警', async () => {
    vi.useFakeTimers();
    stubFetch({ chunk: CHUNK });
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const settled = settle(fetchSkillArchive(ARCHIVE_URL));
      await vi.advanceTimersByTimeAsync(FETCH_STALL_MS + 2);
      expect(await peek(settled)).toMatchObject({ message: '下载停滞超过 30 秒，网络不稳定，请稍后重试' });
      // 输掉的那一份随 abort 拒绝、走完它的 catch 之后，再数告警
      await vi.advanceTimersByTimeAsync(0);
      expect(downloadWarns(warnSpy.mock.calls)).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// ─── 直链导入：archive 直链按 repo 规则、Release 资产按 zip 规则 ────────────────────
describe('直链导入 — 两种直链的识别规则与 label', () => {
  const RELEASE_URL =
    'https://github.com/hugohe3/ppt-master/releases/download/v8.0.0/ppt-master-skill-v8.0.0.zip';
  const ARCHIVE_DIRECT_URL = 'https://github.com/hugohe3/ppt-master/archive/refs/heads/main.zip';

  /** 扫描并记下 fetchZip 收到的地址 */
  async function scanDirect(url: string, archive: Buffer): Promise<{ received: string[]; scan: Awaited<ReturnType<typeof scanGitRepoSkills>> }> {
    const received: string[] = [];
    const scan = await scanGitRepoSkills(url, {
      fetchZip: async (fetchUrl) => {
        received.push(fetchUrl);
        return archive;
      },
      tmpDir: tmpRoot,
    });
    return { received, scan };
  }

  it('Release 直链：deps.fetchZip 收到原地址，识别按 zip 规则（顶层直接含 SKILL.md 时不剥）', async () => {
    const { received, scan } = await scanDirect(
      RELEASE_URL,
      makeArchive({
        'my-release-skill/SKILL.md': SKILL_MD('Release Skill', '发布资产'),
        'my-release-skill/scripts/run.sh': 'echo hi',
      }),
    );
    expect(received).toEqual([RELEASE_URL]);
    // zip 规则：唯一的顶层目录直接含 SKILL.md → 不剥，slug = 目录名
    // （repo 规则会恒剥、技能变成根级、slug 落到 frontmatter name 的 kebab 形式 = release-skill）
    expect(scan.skills.map((s) => [s.slug, s.name])).toEqual([['my-release-skill', 'Release Skill']]);
    const imp = await importGitRepoSkills(scan.importId, { skillsDir });
    expect(imp.imported.map((s) => s.slug)).toEqual(['my-release-skill']);
    expect(imp.failures).toEqual([]);
    expect(fs.existsSync(path.join(skillsDir, 'my-release-skill', 'scripts', 'run.sh'))).toBe(true);
  });

  it('Release 直链 + 根级 SKILL.md 无 name → slug 用文件名去 .zip（会话里的 label）', async () => {
    const { scan } = await scanDirect(
      RELEASE_URL,
      makeArchive({ 'SKILL.md': '---\ndescription: 根级无名字\n---\n\n正文\n' }),
    );
    expect(scan.skills.map((s) => s.slug)).toEqual(['ppt-master-skill-v8.0.0']);
    const imp = await importGitRepoSkills(scan.importId, { skillsDir });
    expect(imp.imported.map((s) => s.slug)).toEqual(['ppt-master-skill-v8.0.0']);
  });

  it('archive/<ref>.zip 直链：deps.fetchZip 收到原地址，识别按 repo 规则（恒剥顶层）', async () => {
    const { received, scan } = await scanDirect(
      ARCHIVE_DIRECT_URL,
      makeArchive({ 'ppt-master-main/SKILL.md': SKILL_MD('PPT Master', '仓库归档') }),
    );
    expect(received).toEqual([ARCHIVE_DIRECT_URL]);
    // repo 规则：仓库归档必带「仓库-分支/」顶层，哪怕顶层直接含 SKILL.md 也剥——技能是根级的，
    // slug 取 frontmatter name（zip 规则下会是不剥的目录名 ppt-master-main）
    expect(scan.skills.map((s) => s.slug)).toEqual(['ppt-master']);
  });
});

// ─── 扫描阶段撞名：校验在建会话之前——不过就抛 ──────────────────────────────────
describe('扫描阶段撞名（校验在建立会话之前）', () => {
  // dev 源插件提供技能 <slug>（listAllPluginSkills 真实扫描链）——共享夹具
  const pluginsRoot = path.join(tmpRoot, 'plugins');

  const scanWith = (entries: Record<string, string>) =>
    scanGitRepoSkills('https://github.com/obra/superpowers', {
      fetchZip: async () => makeArchive(entries),
      tmpDir: tmpRoot,
    });

  it('撞系统预置名 → scan 拒绝，不建会话（随后 import 抛「导入会话已失效」）', async () => {
    await expect(
      scanWith({ 'superpowers-main/skills/create-skill/SKILL.md': SKILL_MD('Create Skill', '顶掉内置指南') }),
    ).rejects.toThrow('系统预置技能已使用该名字：create-skill');
    // 不建会话：tmp 下没有落下归档；任意 importId 都消费不到
    expect(fs.readdirSync(tmpRoot).filter((f) => f.startsWith('git-import-'))).toEqual([]);
    await expect(importGitRepoSkills('00000000-0000-4000-8000-000000000000', { skillsDir })).rejects.toThrow(
      '导入会话已失效',
    );
    expect(fs.existsSync(path.join(skillsDir, 'create-skill'))).toBe(false);
  });

  it('撞插件已提供的技能名 → scan 拒绝（此前只有 zip 上传拦），不建会话', async () => {
    seedPluginSkill(pluginsRoot, 'superpowers-plugin', 'brainstorming');
    await expect(
      scanWith({ 'superpowers-main/skills/brainstorming/SKILL.md': SKILL_MD('Brainstorming', '副本') }),
    ).rejects.toThrow('插件 superpowers-plugin 已提供技能 brainstorming，无需导入副本');
    expect(fs.readdirSync(tmpRoot).filter((f) => f.startsWith('git-import-'))).toEqual([]);
  });
});
