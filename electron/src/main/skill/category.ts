// electron/src/main/skill/category.ts
//
// 技能分类的编排（纯规则在 category-rules.ts，那里是零依赖的叶子）：
// loadSkillCategoryDeps 把「分类表 + 插件技能清单」装配成 SkillCategoryDeps，
// 供 resource/library 在列表出口给技能行填 skillCategory（设计 2026-12-04 §6.1）。
import { listAllPluginSkills } from '../plugin/assembly';
import { logger } from '../logger';
import { getSkillCategoryMap } from '../storage/skill-categories/repo';
import type { SkillCategoryDeps } from './category-rules';

/**
 * 装配派生分类所需的依赖。分类表读不到（没跑迁移的库等）时只 warn 并用空 Map——
 * 分类全部按缺省派生，不阻断列表（设计 §6.1）。
 */
export function loadSkillCategoryDeps(): SkillCategoryDeps {
  let categoryMap: Map<string, string>;
  try {
    categoryMap = getSkillCategoryMap();
  } catch (err) {
    logger.warn('技能分类表读取失败，分类按缺省派生', {
      error: err instanceof Error ? err.message : String(err),
    });
    categoryMap = new Map();
  }

  // 插件技能 → 插件显示名。两个插件提供同名技能时取先列出的那个（插件 id 升序），
  // 与 zip-uploader / ownership 里 `listAllPluginSkills().find(…)` 的取法同口径。
  const pluginNames = new Map<string, string>();
  for (const skill of listAllPluginSkills()) {
    if (!pluginNames.has(skill.slug)) pluginNames.set(skill.slug, skill.pluginName);
  }

  return {
    categoryMap,
    pluginSkillName: (slug) => pluginNames.get(slug),
  };
}
