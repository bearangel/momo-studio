// electron/tests/skill/locate.test.ts
//
// 技能目录四来源定位（技能库界面优化设计 2026-12-04 §6.6）：
//   - 四来源各能定位：自定义（须有 .sha256）、系统预置、hub（skill_definitions.cache_path）、插件
//   - 定位不到的各条路径：缺标记、缺 SKILL.md、不存在的 slug、smithery、插件 missing、读库失败
//   - 符号链接逃逸 → null；非法 slug → null
//
// 夹具：真实临时目录 + 真实迁移链（AP_USER_DATA_DIR + runMigrations / closeDb）。
//   - 自定义：<tmpRoot>/skills/<slug>（.sha256 标记）
//   - 系统预置：仓库里真实存在的 electron/resources/skills/create-skill
//   - hub / marketplace：skill_definitions 行，cache_path 用安装器的版本化布局
//     <tmpRoot>/cache/skills/<slug>/<version>
//   - 插件：upsertPlugin 登记 active + zip 源，技能目录在
//     resolvePluginInstalledDir(id, version)/skills/<slug>
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 只静音日志（每条用例跑完整条迁移链会打近百行「Applying migration」）——库、目录全部真实
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { locateSkillDir, resolveSkillDirCandidate } from '../../src/main/skill/locate';
import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { upsertPlugin } from '../../src/main/plugin/registry';
import { resolvePluginInstalledDir } from '../../src/main/paths';
import type { PluginRecord } from '../../src/main/plugin/types';

let tmpRoot: string;
let skillsDir: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-locate-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  // getSkillsDir() = <userData>/skills = <tmpRoot>/skills
  skillsDir = path.join(tmpRoot, 'skills');
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 造一个技能目录：SKILL.md，可选 .sha256 安装标记 */
function writeSkill(dir: string, opts: { marker?: boolean } = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: 测试\ndescription: 定位用\n---\n正文\n');
  if (opts.marker) fs.writeFileSync(path.join(dir, '.sha256'), 'deadbeef');
  return dir;
}

/** 往 skill_definitions 登记一行（hub / marketplace 安装面的记账） */
function insertSkillDefinition(slug: string, cachePath: string): void {
  getDb()
    .prepare(
      `INSERT INTO skill_definitions (id, name, slug, version, description, allowed_tools, cache_path, tags)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(`id-${slug}`, slug, slug, '1.2.3', '', '[]', cachePath, '[]');
}

/** 登记一个带 usage 技能的 active 插件（zip 源），技能目录在安装目录下；返回技能目录 */
function registerPlugin(id: string, over: Partial<PluginRecord> = {}): string {
  const version = '1.0.0';
  const pluginRoot = resolvePluginInstalledDir(id, version);
  const skillDir = writeSkill(path.join(pluginRoot, 'skills', 'usage'));
  upsertPlugin({
    id,
    version,
    manifestJson: JSON.stringify({ id, version, components: { skills: 'skills' } }),
    state: 'active',
    source: 'zip',
    sourcePath: null,
    installedAt: 'x',
    ...over,
  });
  return skillDir;
}

/** 登记一个 dev 源插件：sourcePath 指向的源码目录里有 skills/usage；返回技能目录 */
function registerDevPlugin(id: string, sourcePath: string): string {
  const skillDir = writeSkill(path.join(sourcePath, 'skills', 'usage'));
  upsertPlugin({
    id,
    version: '1.0.0',
    manifestJson: JSON.stringify({ id, version: '1.0.0', components: { skills: 'skills' } }),
    state: 'active',
    source: 'dev',
    sourcePath,
    installedAt: 'x',
  });
  return skillDir;
}

describe('skill/locate', () => {
  it('四来源各能定位：自定义（须有 .sha256）、系统预置、hub（skill_definitions.cache_path）、插件', () => {
    const custom = writeSkill(path.join(skillsDir, 'custom-skill'), { marker: true });
    const builtin = path.resolve(__dirname, '../../resources/skills/create-skill');
    const hubCache = writeSkill(path.join(tmpRoot, 'cache', 'skills', 'hub-skill', '1.2.3'));
    insertSkillDefinition('hub-skill', hubCache);
    const pluginSkill = registerPlugin('cg');

    // 四条断言非 null（任务书原文），并核对返回的就是磁盘上的真实目录
    expect(locateSkillDir('custom', 'custom-skill')).toBe(fs.realpathSync(custom));
    expect(locateSkillDir('builtin', 'create-skill')).toBe(fs.realpathSync(builtin));
    expect(locateSkillDir('hub', 'hub-skill')).toBe(fs.realpathSync(hubCache));
    expect(locateSkillDir('plugin', 'usage')).toBe(fs.realpathSync(pluginSkill));
  });

  it('自定义目录缺 .sha256 标记 → null；不存在的 slug → null；smithery → null', () => {
    // 有 SKILL.md 但没有 .sha256 标记——不是自定义上传的技能
    writeSkill(path.join(skillsDir, 'no-marker'));
    expect(locateSkillDir('custom', 'no-marker')).toBeNull();

    // 磁盘上有一个正经的自定义技能：不存在的 slug 与 smithery 都不许落到它上面
    writeSkill(path.join(skillsDir, 'present'), { marker: true });
    for (const source of ['custom', 'builtin', 'hub', 'marketplace', 'plugin'] as const) {
      expect(locateSkillDir(source, 'no-such-skill'), source).toBeNull();
    }
    expect(locateSkillDir('custom', 'present')).not.toBeNull();
    // smithery 来源没有技能——即便 slug 与某个真实技能同名
    expect(locateSkillDir('smithery', 'present')).toBeNull();
    expect(locateSkillDir('smithery', 'create-skill')).toBeNull();
  });

  it('符号链接指向根目录之外 → null', () => {
    // 技能本体在用户数据目录之外（另一个临时目录），自定义目录只是一个指过去的链接——
    // 标记与 SKILL.md 都齐全，只差「真实目录不在根目录内」这一条
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-outside-'));
    try {
      writeSkill(path.join(outside, 'real-skill'), { marker: true });
      fs.mkdirSync(skillsDir, { recursive: true });
      fs.symlinkSync(
        path.join(outside, 'real-skill'),
        path.join(skillsDir, 'escaped-skill'),
        'dir',
      );
      expect(locateSkillDir('custom', 'escaped-skill')).toBeNull();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('自定义技能有 .sha256 但缺 SKILL.md → null', () => {
    const dir = path.join(skillsDir, 'half-deleted');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.sha256'), 'deadbeef');
    expect(locateSkillDir('custom', 'half-deleted')).toBeNull();
  });

  it('marketplace 与 hub 读同一张表：同一条 skill_definitions 行两个来源都定位到 cache_path', () => {
    const cachePath = writeSkill(path.join(tmpRoot, 'cache', 'skills', 'shared', '2.0.0'));
    insertSkillDefinition('shared', cachePath);
    expect(locateSkillDir('marketplace', 'shared')).toBe(fs.realpathSync(cachePath));
    expect(locateSkillDir('hub', 'shared')).toBe(fs.realpathSync(cachePath));
  });

  it('hub / marketplace 行不存在 → 走自定义兜底；自定义也没有 → null', () => {
    // 库里没有这一行（没登记上的安装等）——退到自定义目录找同 slug 的
    const custom = writeSkill(path.join(skillsDir, 'local-only'), { marker: true });
    expect(locateSkillDir('hub', 'local-only')).toBe(fs.realpathSync(custom));
    expect(locateSkillDir('marketplace', 'local-only')).toBe(fs.realpathSync(custom));
    // 兜底同样认自定义口径：缺 .sha256 标记就不算
    writeSkill(path.join(skillsDir, 'local-no-marker'));
    expect(locateSkillDir('hub', 'local-no-marker')).toBeNull();
  });

  it('行在但目录不可用 → null，不串到同 slug 的自定义技能：cache_path 没有 SKILL.md / 是空串', () => {
    // 缓存目录被手动删掉，磁盘上只剩一个同 slug 的自定义技能——行在就不兜底
    insertSkillDefinition('dup', path.join(tmpRoot, 'cache', 'skills', 'dup', '1.0.0'));
    writeSkill(path.join(skillsDir, 'dup'), { marker: true });
    expect(locateSkillDir('hub', 'dup')).toBeNull();
    expect(locateSkillDir('marketplace', 'dup')).toBeNull();

    insertSkillDefinition('empty-path', '');
    writeSkill(path.join(skillsDir, 'empty-path'), { marker: true });
    expect(locateSkillDir('hub', 'empty-path')).toBeNull();
  });

  it('hub 的版本目录是指向根目录之外的符号链接 → null', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-outside-'));
    try {
      const real = writeSkill(path.join(outside, 'v1'));
      const cachePath = path.join(tmpRoot, 'cache', 'skills', 'linked', '1.0.0');
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.symlinkSync(real, cachePath, 'dir');
      insertSkillDefinition('linked', cachePath);
      expect(locateSkillDir('hub', 'linked')).toBeNull();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('hub 的版本目录是指向根目录之内的符号链接 → 照常定位到真实目录（判的是真实目录在不在根内，不是有没有链接）', () => {
    // 根目录 = cache_path 去掉版本段与 slug 段（<tmpRoot>/cache/skills）：链接目标在同级的
    // 另一个技能目录下，仍在根内
    const real = writeSkill(path.join(tmpRoot, 'cache', 'skills', 'other', '9.9.9'));
    const cachePath = path.join(tmpRoot, 'cache', 'skills', 'linked-in', '1.0.0');
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.symlinkSync(real, cachePath, 'dir');
    insertSkillDefinition('linked-in', cachePath);
    expect(locateSkillDir('hub', 'linked-in')).toBe(fs.realpathSync(real));
  });

  it('多个插件各带技能时按 slug 定位到所属插件，不串到别的插件', () => {
    // 顺序按插件 id 升序：alpha 的 usage 在前、beta 的 other 在后
    const first = registerPlugin('alpha');
    const second = writeSkill(path.join(resolvePluginInstalledDir('beta', '1.0.0'), 'skills', 'other'));
    upsertPlugin({
      id: 'beta',
      version: '1.0.0',
      manifestJson: JSON.stringify({ id: 'beta', version: '1.0.0', components: { skills: 'skills' } }),
      state: 'active',
      source: 'zip',
      sourcePath: null,
      installedAt: 'x',
    });
    expect(locateSkillDir('plugin', 'usage')).toBe(fs.realpathSync(first));
    expect(locateSkillDir('plugin', 'other')).toBe(fs.realpathSync(second));
  });

  it('插件 missing（dev 源目录被删）→ null；zip 源插件在位但技能目录被删 → null', () => {
    // dev 源插件：目录在时能定位（与 zip 源走同一条定位）
    const devRoot = path.join(tmpRoot, 'dev-plugin');
    const devSkill = registerDevPlugin('dev-gone', devRoot);
    expect(locateSkillDir('plugin', 'usage')).toBe(fs.realpathSync(devSkill));
    // 源目录被删 → listPlugins 读路径把它标成 missing → 技能清单里不再有它
    fs.rmSync(devRoot, { recursive: true, force: true });
    expect(locateSkillDir('plugin', 'usage')).toBeNull();

    const skillDir = registerPlugin('cg');
    fs.rmSync(skillDir, { recursive: true, force: true });
    expect(locateSkillDir('plugin', 'usage')).toBeNull();
  });

  it('插件 manifest 损坏（插件技能清单整体抛错）→ null，不抛', () => {
    registerPlugin('broken', { manifestJson: '{not json' });
    expect(() => locateSkillDir('plugin', 'usage')).not.toThrow();
    expect(locateSkillDir('plugin', 'usage')).toBeNull();
  });

  it('读库失败按定位不到处理，不抛：没跑迁移的空库下 hub / marketplace / 插件都定位不到，自定义与系统预置不走库、照常定位', () => {
    // 换到一个没跑过迁移的用户数据目录：getDb 现开一个空库，skill_definitions / plugins 两张表都不存在
    closeDb();
    const unmigrated = path.join(tmpRoot, 'unmigrated');
    process.env.AP_USER_DATA_DIR = unmigrated;
    // 磁盘上有同 slug 的自定义技能——读库失败不等于「行不存在」，不许兜底到它
    const custom = writeSkill(path.join(unmigrated, 'skills', 'custom-skill'), { marker: true });

    for (const source of ['hub', 'marketplace', 'plugin'] as const) {
      expect(() => locateSkillDir(source, 'custom-skill'), source).not.toThrow();
      expect(locateSkillDir(source, 'custom-skill'), source).toBeNull();
    }
    expect(locateSkillDir('custom', 'custom-skill')).toBe(fs.realpathSync(custom));
    expect(locateSkillDir('builtin', 'create-skill')).not.toBeNull();
  });

  it('非法 slug（空、.、..、含路径分隔符、借 .. 逃到同级目录）→ null', () => {
    writeSkill(path.join(skillsDir, 'target'), { marker: true });
    const bad = [
      '',
      '.',
      '..',
      '../target',
      'a/../target',
      'target/',
      'target/SKILL.md',
      'sub\\target',
    ];
    for (const slug of bad) {
      expect(locateSkillDir('custom', slug), JSON.stringify(slug)).toBeNull();
    }
    // 运行期类型防护：资源 id 反解出来的 slug 来自 IPC 入参，类型标注保证不了
    expect(locateSkillDir('custom', undefined as unknown as string)).toBeNull();
    expect(locateSkillDir('nonsense' as never, 'target')).toBeNull();
  });

  it('用户数据目录经符号链接访问时仍能定位：目录与根目录都取 realpath 后再比，路径别名不算越界', () => {
    // macOS 的 /var → /private/var 就是这种别名；这里用显式链接让各平台都走到同一分支
    const alias = path.join(tmpRoot, 'alias');
    fs.symlinkSync(tmpRoot, alias, 'dir');
    try {
      const viaAlias = writeSkill(path.join(alias, 'skills', 'linked-skill'), { marker: true });
      process.env.AP_USER_DATA_DIR = alias;
      expect(locateSkillDir('custom', 'linked-skill')).toBe(fs.realpathSync(viaAlias));
    } finally {
      fs.unlinkSync(alias);
    }
  });

  // 技能内容降级（任务 6 评审 Important 2）：目录不在 / 缺 SKILL.md 时仍要能给出
  // 一个可显示的路径，供详情面板禁用按钮并说明原因。候选解析不要求目录存在，
  // 但符号链接逃逸仍按不可用处理（不降级）。
  describe('resolveSkillDirCandidate（候选路径解析 / 降级）', () => {
    it('自定义与系统预置返回候选路径：目录存在给真实路径，不存在也给出规范路径', () => {
      const custom = writeSkill(path.join(skillsDir, 'candidate-custom'));
      expect(resolveSkillDirCandidate('custom', 'candidate-custom')).toBe(fs.realpathSync(custom));
      // 不存在：仍要给出规范路径（详情面板拿它显示 + 禁用按钮）
      expect(resolveSkillDirCandidate('custom', 'never-installed')).toBe(
        path.join(skillsDir, 'never-installed'),
      );

      const builtin = path.resolve(__dirname, '../../resources/skills/create-skill');
      expect(resolveSkillDirCandidate('builtin', 'create-skill')).toBe(fs.realpathSync(builtin));
      expect(resolveSkillDirCandidate('builtin', 'never-builtin')).toBe(
        path.resolve(__dirname, '../../resources/skills/never-builtin'),
      );
    });

    it('hub / marketplace 取 skill_definitions.cache_path：目录不存在也给出候选路径', () => {
      const existing = writeSkill(path.join(tmpRoot, 'cache', 'skills', 'hub-cand', '1.0.0'));
      insertSkillDefinition('hub-cand', existing);
      expect(resolveSkillDirCandidate('hub', 'hub-cand')).toBe(fs.realpathSync(existing));
      expect(resolveSkillDirCandidate('marketplace', 'hub-cand')).toBe(fs.realpathSync(existing));

      // 缓存目录被手动删掉：行还在，候选路径照常给出（handler 据此降级）
      const gone = path.join(tmpRoot, 'cache', 'skills', 'hub-gone', '1.0.0');
      insertSkillDefinition('hub-gone', gone);
      expect(resolveSkillDirCandidate('hub', 'hub-gone')).toBe(gone);
      expect(resolveSkillDirCandidate('marketplace', 'hub-gone')).toBe(gone);
    });

    it('插件取在位清单的 cachePath；未知 slug → null', () => {
      const skillDir = registerPlugin('cand');
      expect(resolveSkillDirCandidate('plugin', 'usage')).toBe(fs.realpathSync(skillDir));
      expect(resolveSkillDirCandidate('plugin', 'nope')).toBeNull();
    });

    it('插件不在位（dev 源目录被删）→ null', () => {
      const devRoot = path.join(tmpRoot, 'dev-cand');
      registerDevPlugin('dev-cand', devRoot);
      expect(resolveSkillDirCandidate('plugin', 'usage')).not.toBeNull();
      fs.rmSync(devRoot, { recursive: true, force: true });
      expect(resolveSkillDirCandidate('plugin', 'usage')).toBeNull();
    });

    it('读库失败返回 null，不抛：未迁移的库里 hub / marketplace / 插件都没有候选', () => {
      closeDb();
      const unmigrated = path.join(tmpRoot, 'unmigrated-candidate');
      process.env.AP_USER_DATA_DIR = unmigrated;
      for (const source of ['hub', 'marketplace', 'plugin'] as const) {
        expect(() => resolveSkillDirCandidate(source, 'any'), source).not.toThrow();
        expect(resolveSkillDirCandidate(source, 'any'), source).toBeNull();
      }
      // 自定义与系统预置不走库，候选照常
      expect(resolveSkillDirCandidate('custom', 'any')).toBe(path.join(unmigrated, 'skills', 'any'));
    });

    it('自定义候选是指向根外的符号链接 → null（逃逸不降级）；根内链接照常', () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-outside-'));
      try {
        writeSkill(path.join(outside, 'real'));
        fs.mkdirSync(skillsDir, { recursive: true });
        fs.symlinkSync(
          path.join(outside, 'real'),
          path.join(skillsDir, 'escaped-candidate'),
          'dir',
        );
        expect(resolveSkillDirCandidate('custom', 'escaped-candidate')).toBeNull();

        const inside = writeSkill(path.join(skillsDir, 'real-inside'));
        fs.symlinkSync(inside, path.join(skillsDir, 'linked-inside'), 'dir');
        expect(resolveSkillDirCandidate('custom', 'linked-inside')).toBe(fs.realpathSync(inside));
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('hub 候选 cache_path 是指向根外的符号链接 → null', () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-outside-'));
      try {
        const real = writeSkill(path.join(outside, 'v1'));
        const cachePath = path.join(tmpRoot, 'cache', 'skills', 'linked-cand', '1.0.0');
        fs.mkdirSync(path.dirname(cachePath), { recursive: true });
        fs.symlinkSync(real, cachePath, 'dir');
        insertSkillDefinition('linked-cand', cachePath);
        expect(resolveSkillDirCandidate('hub', 'linked-cand')).toBeNull();
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('目录在但缺 SKILL.md：locateSkillDir 为 null，候选照常给出路径', () => {
      const dir = path.join(skillsDir, 'empty-dir');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '.sha256'), 'deadbeef');
      expect(locateSkillDir('custom', 'empty-dir')).toBeNull();
      expect(resolveSkillDirCandidate('custom', 'empty-dir')).toBe(fs.realpathSync(dir));
    });

    it('非法 slug 与 smithery 一律 null（与 locateSkillDir 同款路径防御）', () => {
      for (const slug of ['', '.', '..', '../target', 'a/../target', 'target/', 'sub\\target']) {
        expect(resolveSkillDirCandidate('custom', slug), JSON.stringify(slug)).toBeNull();
      }
      expect(resolveSkillDirCandidate('custom', undefined as unknown as string)).toBeNull();
      expect(resolveSkillDirCandidate('smithery', 'present')).toBeNull();
      expect(resolveSkillDirCandidate('nonsense' as never, 'present')).toBeNull();
    });
  });
});
