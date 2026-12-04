// renderer/src/lib/resource-helpers.test.ts
// renderer 端 sourceLabel 契约锁——与 electron 端 resource/types.ts 的 SOURCE_LABELS
// 保持文案一致（builtin=系统预置 / custom=自定义 / marketplace=网络资源 /
// smithery=Smithery / hub=momo-hub / plugin=插件）。custom 2026-10-09 走查 A1 起
// 统一叫「自定义」（与来源筛选 chip 同名；旧名「我的上传」退役）。
// 通过导出函数 sourceLabel 逐源断言，锁住「行为面」——不再依赖注释或内部表的手抄断言。
// 技能分类常量（2026-12-04 技能库界面优化）：与 electron 端 skill/category-rules.ts
// 逐字镜像，按 turn-reconcile.test.ts 先例读主进程源码做契约锁。
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  SKILL_CATEGORY_BUILTIN,
  SKILL_CATEGORY_MAX_CODE_POINTS,
  SKILL_CATEGORY_UNCATEGORIZED,
  categoryFilterOptionLabel,
  compareCategoryNames,
  sourceLabel,
} from './resource-helpers';
import type { ResourceSource } from '../ipc/types';

const ALL_SOURCES: ReadonlyArray<{ source: ResourceSource; label: string }> = [
  { source: 'builtin', label: '系统预置' },
  { source: 'custom', label: '自定义' },
  { source: 'marketplace', label: '网络资源' },
  { source: 'smithery', label: 'Smithery' },
  { source: 'hub', label: 'momo-hub' },
  { source: 'plugin', label: '插件' },
];

describe('sourceLabel', () => {
  it.each(ALL_SOURCES)('$source → $label', ({ source, label }) => {
    expect(sourceLabel(source)).toBe(label);
  });

  it('全部来源覆盖——与 ResourceSource 类型枚举一一对应', () => {
    const enumerated: ResourceSource[] = [
      'builtin',
      'custom',
      'marketplace',
      'smithery',
      'hub',
      'plugin',
    ];
    expect(ALL_SOURCES.map((s) => s.source).sort()).toEqual(enumerated.sort());
  });
});

describe('技能分类常量（与 electron skill/category-rules.ts 镜像）', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const electronCategoryRules = readFileSync(
    path.join(here, '../../../electron/src/main/skill/category-rules.ts'),
    'utf-8',
  );

  it('分类常量与主进程 category-rules.ts 逐字一致', () => {
    const uncategorized = electronCategoryRules.match(
      /export const SKILL_CATEGORY_UNCATEGORIZED = '([^']+)';/,
    );
    const builtin = electronCategoryRules.match(/export const SKILL_CATEGORY_BUILTIN = '([^']+)';/);
    const maxCodePoints = electronCategoryRules.match(
      /export const SKILL_CATEGORY_MAX_CODE_POINTS = (\d+);/,
    );
    expect(uncategorized).not.toBeNull();
    expect(builtin).not.toBeNull();
    expect(maxCodePoints).not.toBeNull();
    expect(SKILL_CATEGORY_UNCATEGORIZED).toBe(uncategorized![1]);
    expect(SKILL_CATEGORY_BUILTIN).toBe(builtin![1]);
    expect(SKILL_CATEGORY_MAX_CODE_POINTS).toBe(Number(maxCodePoints![1]));
    // 字面量自锁：主进程与镜像一起漂移时上面的镜像锁不会红，这里钉住约定文案 / 定值
    expect(SKILL_CATEGORY_UNCATEGORIZED).toBe('未分类');
    expect(SKILL_CATEGORY_BUILTIN).toBe('系统预置');
    expect(SKILL_CATEGORY_MAX_CODE_POINTS).toBe(40);
  });
});

describe('compareCategoryNames（分类名排序：拉丁在前，CJK 按拼音）', () => {
  it('拉丁字母开头的名字排在前；CJK 之间按 zh-Hans 拼音而非码点', () => {
    // 码点序会把「数据库」(U+6570) 排在「爬虫」(U+722C) 前；拼音序 爬(pá) < 数(shù)——
    // 本断言区分两种序。zh-Hans 直接排会把汉字整体排在拉丁前（ICU 脚本序，实测），
    // 与任务书锁定的组序断言（superpowers 在 数据库 前）相反，故先分桶再拼音。
    expect(
      ['数据库', 'superpowers', '爬虫', '系统预置'].sort(compareCategoryNames),
    ).toEqual(['superpowers', '爬虫', '数据库', '系统预置']);
  });
});

describe('categoryFilterOptionLabel（分类筛选选项文案，D5 修复轮）', () => {
  // 真机证据 30-t16-long-category-filter-selected-closeup.png：原生 <select>（宽
  // 150px）里 40 字分类名被硬裁切、无省略号、计数不可见——文案先按码点截好，
  // 计数必须留在末尾。
  it('恰好 10 个码点不截；11 个码点截到前 10 + 「…」；计数恒在文案末尾', () => {
    expect(categoryFilterOptionLabel('一二三四五六七八九十', 2)).toBe('一二三四五六七八九十 2');
    expect(categoryFilterOptionLabel('一二三四五六七八九十A', 2)).toBe('一二三四五六七八九十… 2');
    expect(categoryFilterOptionLabel('ops', 3)).toBe('ops 3');
  });

  it('emoji 按码点计：10 个 emoji 不截，11 个截（按 UTF-16 单元会误判）', () => {
    expect(categoryFilterOptionLabel('😀'.repeat(10), 1)).toBe(`${'😀'.repeat(10)} 1`);
    expect(categoryFilterOptionLabel('😀'.repeat(11), 1)).toBe(`${'😀'.repeat(10)}… 1`);
  });

  it('空名与零计数也成立（防御）', () => {
    expect(categoryFilterOptionLabel('', 0)).toBe(' 0');
    expect(categoryFilterOptionLabel('😀'.repeat(11), 0)).toBe(`${'😀'.repeat(10)}… 0`);
  });
});
