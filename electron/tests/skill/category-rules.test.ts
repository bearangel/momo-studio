// electron/tests/skill/category-rules.test.ts
//
// 技能分类规则（技能库界面优化设计 2026-12-04 §6.1）单测：
//   - normalizeSkillCategory（分类名的唯一校验点）：trim；全空白 / 超 40 码点 / 含换行、
//     制表符等控制字符抛中文错误；非字符串输入同样抛中文错误（IPC 入参不保证类型）
//   - normalizeOptionalSkillCategory（留空归一，F2 修复波落位规则模块）：null 视同留空
//   - 缺省规则：用户值 > 插件名 > 系统预置 > 未分类
//   - applySkillCategories：只动已安装的技能行，就地写 skillCategory
//   - 叶子约束：category-rules.ts 只有 import type（硬要求——zip-uploader / form-create /
//     git-import 与 locate 的引用关系会让带依赖的版本成环）
// 上面的纯函数段零 IO；文件级三处 vi.mock 桩的是进程边界（locate 读盘 / 广播推窗 /
// 日志），为末尾的 setSkillCategory 段服务——该段夹具是真实迁移链 + 真实分类 repo。
//
// 编排层 loadSkillCategoryDeps（读分类表 + 插件技能清单）经 listResources 端到端测——
// 见 tests/resource/library.test.ts「技能分类读侧」。
vi.mock('../../src/main/skill/locate', () => ({ locateSkillDir: vi.fn() }));
vi.mock('../../src/main/resource/changed-emit', () => ({ broadcastResourceChanged: vi.fn() }));
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SKILL_CATEGORY_BUILTIN,
  SKILL_CATEGORY_MAX_CODE_POINTS,
  SKILL_CATEGORY_UNCATEGORIZED,
  applySkillCategories,
  defaultSkillCategory,
  normalizeOptionalSkillCategory,
  normalizeSkillCategory,
  resolveSkillCategory,
  type SkillCategoryDeps,
} from '../../src/main/skill/category-rules';
import { setSkillCategory } from '../../src/main/skill/category';
import { locateSkillDir } from '../../src/main/skill/locate';
import { broadcastResourceChanged } from '../../src/main/resource/changed-emit';
import { closeDb, runMigrations } from '../../src/main/storage/db';
import { getSkillCategoryMap } from '../../src/main/storage/skill-categories/repo';
import type { ResourceItem } from '../../src/main/resource/types';

const deps = (map: Record<string, string> = {}, plugins: Record<string, string> = {}): SkillCategoryDeps => ({
  categoryMap: new Map(Object.entries(map)),
  pluginSkillName: (slug) => plugins[slug],
});

describe('normalizeSkillCategory', () => {
  it('normalize：trim；全空白、超 40 码点、含换行都抛中文错误', () => {
    expect(normalizeSkillCategory('  数据库  ')).toBe('数据库');
    expect(normalizeSkillCategory('字'.repeat(40))).toHaveLength(40);
    expect(() => normalizeSkillCategory('   ')).toThrow(/分类/);
    expect(() => normalizeSkillCategory('字'.repeat(41))).toThrow(/分类/);
    expect(() => normalizeSkillCategory('数据\n库')).toThrow(/分类/);
  });

  it('长度按码点计，不是 UTF-16 单元：40 个 emoji（80 个单元）合法，41 个抛', () => {
    expect(normalizeSkillCategory('😀'.repeat(SKILL_CATEGORY_MAX_CODE_POINTS))).toHaveLength(80);
    expect(() => normalizeSkillCategory('😀'.repeat(41))).toThrow(/分类/);
  });

  it('首尾的全角空格、换行、制表符都算空白先去掉（全角空格是中文输入法的常见误输入）', () => {
    expect(normalizeSkillCategory('\u3000数据库\u3000')).toBe('数据库');
    expect(normalizeSkillCategory('\n\t数据库\r\n')).toBe('数据库');
  });

  it('内部的控制字符一律拒绝：制表符、C0、DEL、C1、行 / 段分隔符；普通空格不算', () => {
    expect(normalizeSkillCategory('数据 库')).toBe('数据 库');
    for (const bad of [
      '数据\t库',
      '数\u0000据',
      '数\u007F据',
      '数\u009F据',
      '数\u2028据',
      '数\u2029据',
    ]) {
      expect(() => normalizeSkillCategory(bad), JSON.stringify(bad)).toThrow(/分类/);
    }
  });

  it('非字符串输入（IPC 入参不保证类型）抛中文错误，而不是 TypeError', () => {
    for (const bad of [undefined, null, 42, {}]) {
      expect(() => normalizeSkillCategory(bad as unknown as string)).toThrow(/分类/);
    }
  });
});

// ── F2 修复波：留空归一 helper 落位在规则模块（唯一校验点），null 视同留空 ──────
// 四入口（create_skill / zip / Git / 表单）的「留空」口径此前不一致：模型给
// create_skill 传 null 会得到「分类名必须是字符串」，界面三入口的留空都是不写行。
describe('normalizeOptionalSkillCategory', () => {
  it('null / undefined / 空串 / 纯空白一律视为留空（返回 undefined = 不写分类行）', () => {
    expect(normalizeOptionalSkillCategory(null)).toBeUndefined();
    expect(normalizeOptionalSkillCategory(undefined)).toBeUndefined();
    expect(normalizeOptionalSkillCategory('')).toBeUndefined();
    expect(normalizeOptionalSkillCategory('   ')).toBeUndefined();
  });

  it('非空值过唯一校验点：trim 后原样返回；非字符串仍抛中文错误', () => {
    expect(normalizeOptionalSkillCategory('  数据库  ')).toBe('数据库');
    expect(() => normalizeOptionalSkillCategory(42 as unknown as string)).toThrow(/分类/);
    expect(() => normalizeOptionalSkillCategory('坏\n名')).toThrow(/分类/);
  });
});

describe('缺省规则', () => {
  it('优先级：用户值 > 插件名 > 系统预置 > 未分类', () => {
    expect(resolveSkillCategory('hub', 'x', deps({ 'hub:x': '数据库' }))).toBe('数据库');
    expect(resolveSkillCategory('plugin', 'p', deps({}, { p: 'Office Pro' }))).toBe('Office Pro');
    expect(resolveSkillCategory('plugin', 'p', deps())).toBe('未分类');
    expect(resolveSkillCategory('builtin', 'b', deps())).toBe('系统预置');
    expect(resolveSkillCategory('custom', 'c', deps())).toBe('未分类');
    // 系统预置技能也能设分类（设计 §6.1：所有来源都可改）——用户值压过「系统预置」
    expect(resolveSkillCategory('builtin', 'b', deps({ 'builtin:b': '常用' }))).toBe('常用');
  });

  it('两个常量的值', () => {
    expect(SKILL_CATEGORY_UNCATEGORIZED).toBe('未分类');
    expect(SKILL_CATEGORY_BUILTIN).toBe('系统预置');
  });

  it('defaultSkillCategory：系统预置 → 系统预置；插件 → 插件名（没有则为未分类）；其余未分类', () => {
    expect(defaultSkillCategory('builtin', undefined)).toBe('系统预置');
    expect(defaultSkillCategory('plugin', 'Office Pro')).toBe('Office Pro');
    expect(defaultSkillCategory('plugin', undefined)).toBe('未分类');
    expect(defaultSkillCategory('plugin', '   ')).toBe('未分类');
    // 非插件来源即使带了插件名也不用
    expect(defaultSkillCategory('custom', 'Office Pro')).toBe('未分类');
    for (const source of ['custom', 'hub', 'marketplace', 'smithery'] as const) {
      expect(defaultSkillCategory(source, undefined)).toBe('未分类');
    }
  });

  it('用户值优先于插件名（插件技能设过分类）', () => {
    const d = deps({ 'plugin:p': '数据库' }, { p: 'Office Pro' });
    expect(resolveSkillCategory('plugin', 'p', d)).toBe('数据库');
  });

  it('键按 (来源, slug) 区分：同 slug 不同来源各取各的', () => {
    const d = deps({ 'hub:x': '数据库' });
    expect(resolveSkillCategory('hub', 'x', d)).toBe('数据库');
    expect(resolveSkillCategory('custom', 'x', d)).toBe('未分类');
    expect(resolveSkillCategory('builtin', 'x', d)).toBe('系统预置');
  });

  it('非插件来源不查插件名（自定义技能与插件技能同 slug 时不串名）', () => {
    const pluginSkillName = vi.fn((_slug: string) => 'Office Pro');
    const d: SkillCategoryDeps = { categoryMap: new Map(), pluginSkillName };
    expect(resolveSkillCategory('custom', 'p', d)).toBe('未分类');
    expect(resolveSkillCategory('builtin', 'p', d)).toBe('系统预置');
    expect(pluginSkillName).not.toHaveBeenCalled();
    expect(resolveSkillCategory('plugin', 'p', d)).toBe('Office Pro');
    expect(pluginSkillName).toHaveBeenCalledWith('p');
  });

  it('分类表里的空白值视同没设置，回落缺省', () => {
    expect(resolveSkillCategory('custom', 'c', deps({ 'custom:c': '   ' }))).toBe('未分类');
  });

  it('其余来源（marketplace / smithery / hub）没设置过 → 未分类', () => {
    for (const source of ['marketplace', 'smithery', 'hub'] as const) {
      expect(resolveSkillCategory(source, 's', deps())).toBe('未分类');
    }
  });
});

describe('applySkillCategories', () => {
  it('applySkillCategories：只动已安装的技能行，就地写 skillCategory', () => {
    const skill = { id: 'custom-skill-c', type: 'skill', source: 'custom', slug: 'c', name: 'c', description: '', installed: true, installable: false, removable: true } as ResourceItem;
    const agent = { id: 'builtin-agent-a', type: 'agent', source: 'builtin', slug: 'a', name: 'a', description: '', installed: true, installable: false, removable: false } as ResourceItem;
    applySkillCategories([skill, agent], deps({ 'custom:c': 'superpowers' }));
    expect(skill.skillCategory).toBe('superpowers');
    expect(agent.skillCategory).toBeUndefined();
  });

  it('非技能行与未安装的技能行连字段都不加；空列表不抛', () => {
    const notInstalledSkill = {
      id: 'hub-skill-h',
      type: 'skill',
      source: 'hub',
      slug: 'h',
      name: 'h',
      description: '',
      installed: false,
      installable: true,
      removable: true,
    } as ResourceItem;
    const mcp = {
      id: 'custom-mcp-g',
      type: 'mcp',
      source: 'custom',
      slug: 'g',
      name: 'g',
      description: '',
      installed: true,
      installable: false,
      removable: true,
    } as ResourceItem;
    applySkillCategories([notInstalledSkill, mcp], deps());
    expect('skillCategory' in notInstalledSkill).toBe(false);
    expect('skillCategory' in mcp).toBe(false);
    expect(() => applySkillCategories([], deps())).not.toThrow();
  });

  it('每个已安装技能行都拿到非空分类，且写回的是传入的同一个对象', () => {
    const builtin = {
      id: 'builtin-skill-b',
      type: 'skill',
      source: 'builtin',
      slug: 'b',
      name: 'b',
      description: '',
      installed: true,
      installable: false,
      removable: false,
    } as ResourceItem;
    const custom = {
      id: 'custom-skill-c',
      type: 'skill',
      source: 'custom',
      slug: 'c',
      name: 'c',
      description: '',
      installed: true,
      installable: false,
      removable: true,
    } as ResourceItem;
    const items = [builtin, custom];
    const ret = applySkillCategories(items, deps());
    expect(ret).toBeUndefined();
    expect(items[0]).toBe(builtin);
    expect(builtin.skillCategory).toBe('系统预置');
    expect(custom.skillCategory).toBe('未分类');
  });
});

describe('叶子约束', () => {
  const MODULE_SRC = path.resolve(__dirname, '../../src/main/skill/category-rules.ts');

  /** 剥掉块注释与行注释——注释里举例的 import 不算数 */
  function stripComments(src: string): string {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  }

  /**
   * 取出全部 import / re-export 语句原文（支持多行写法）。export 只认 `export {…} from`
   * 与 `export * from` 两种再导出形态——`export const` 等普通导出不带模块依赖。
   */
  function importStatements(code: string): string[] {
    const out: string[] = [];
    let pending: string | null = null;
    for (const line of code.split('\n')) {
      if (pending === null) {
        if (!/^\s*(?:import\b|export\s*[\{*])/.test(line)) continue;
        pending = line;
      } else {
        pending += `\n${line}`;
      }
      if (
        /from\s+['"][^'"]+['"]\s*;?\s*$/.test(line) ||
        /^\s*import\s+['"][^'"]+['"]\s*;?\s*$/.test(pending)
      ) {
        out.push(pending);
        pending = null;
      }
    }
    return out;
  }

  it('category-rules.ts 只有 import type——零运行时依赖（叶子模块是硬要求）', () => {
    const code = stripComments(fs.readFileSync(MODULE_SRC, 'utf8'));
    const statements = importStatements(code);
    // 解析自检：至少认出既有的那条 import type，防止解析失效后「零语句恒绿」
    expect(
      statements.some((s) => /^\s*import\s+type\b/.test(s) && /resource\/types['"]/.test(s)),
    ).toBe(true);

    const runtimeImports = statements.filter((s) => !/^\s*(?:import|export)\s+type\b/.test(s));
    expect(runtimeImports, '带运行时依赖的 import / re-export').toEqual([]);
    // 动态加载与 CommonJS require 同样算运行时依赖
    expect(code).not.toMatch(/\brequire\(/);
    expect(code).not.toMatch(/\bimport\(/);
  });
});

describe('setSkillCategory', () => {
  const locateSkillDirMock = vi.mocked(locateSkillDir);
  const broadcastMock = vi.mocked(broadcastResourceChanged);

  let tmpRoot: string;

  beforeEach(() => {
    // 每条用例一个全新的用户数据目录：同 worker 内库文件跨用例留存，「零写入」类
    // 断言会被前序用例写的行污染（与 tests/storage/skill-categories-repo.test.ts 同口径）
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-category-set-'));
    process.env.AP_USER_DATA_DIR = tmpRoot;
    runMigrations();
    locateSkillDirMock.mockReset();
    broadcastMock.mockReset();
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('技能未安装 → 抛中文错误，分类表零写入', () => {
    locateSkillDirMock.mockReturnValue(null);
    expect(() => setSkillCategory('custom', 'ghost', '数据库')).toThrow(/未安装/);
    expect(getSkillCategoryMap().size).toBe(0);
    // 前置校验失败连广播都不该触发
    expect(broadcastMock).not.toHaveBeenCalled();
  });

  it('非法分类名拒绝且零写；合法名写入；null 删行；成功后广播', () => {
    locateSkillDirMock.mockReturnValue('/tmp/x');
    runMigrations();
    expect(() => setSkillCategory('custom', 'a', '  ')).toThrow(/分类/);
    expect(getSkillCategoryMap().size).toBe(0);
    expect(broadcastMock).not.toHaveBeenCalled();
    setSkillCategory('custom', 'a', ' 数据库 ');
    expect(getSkillCategoryMap().get('custom:a')).toBe('数据库');
    setSkillCategory('custom', 'a', null);
    expect(getSkillCategoryMap().has('custom:a')).toBe(false);
    expect(broadcastMock).toHaveBeenCalledTimes(2);
  });
});
