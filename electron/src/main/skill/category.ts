// electron/src/main/skill/category.ts
//
// 技能分类的编排（纯规则在 category-rules.ts，那里是零依赖的叶子）：
// loadSkillCategoryDeps 把「分类表 + 插件技能清单」装配成 SkillCategoryDeps，
// 供 resource/library 在列表出口给技能行填 skillCategory（设计 2026-12-04 §6.1）。
// setSkillCategory 是按已装技能改分类的入口（定位 → 校验 → 写/删行 → 广播）。
// 初始分类不经这里：四个创建入口（表单 form-create / zip zip-uploader / Git
// git-import / agent 侧 create_skill resource-ops）在写盘后经 repo 直记分类。
import { listAllPluginSkills } from '../plugin/assembly';
import { logger } from '../logger';
import { broadcastResourceChanged } from '../resource/changed-emit';
import type { ResourceSource } from '../resource/types';
import {
  deleteSkillCategoryRow,
  getSkillCategoryMap,
  upsertSkillCategory,
} from '../storage/skill-categories/repo';
import { normalizeSkillCategory, type SkillCategoryDeps } from './category-rules';
import { locateSkillDir } from './locate';

/**
 * 装配派生分类所需的依赖。**本函数不抛错**：分类表与插件技能清单两处读取各自兜底、
 * 互不拖累——读不到的那一侧按「没有数据」处理并留一条 warn，另一侧照常生效
 * （设计 §6.1：数据库未就绪时按全部缺省处理并留 warn，不阻断列表）：
 *   - 分类表读不到（没跑迁移的库等）：用户值全部视同没设置，按来源落缺省；
 *   - 插件清单读不到（plugins 表缺、manifest 坏等）：插件技能查不到插件名，落「未分类」。
 */
export function loadSkillCategoryDeps(): SkillCategoryDeps {
  let categoryMap: Map<string, string> = new Map();
  try {
    categoryMap = getSkillCategoryMap();
  } catch (err) {
    logger.warn('技能分类表读取失败，分类按缺省派生', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 插件技能 → 插件显示名。两个插件提供同名技能时取先列出的那个（插件 id 升序），
  // 与 zip-uploader / ownership 里 `listAllPluginSkills().find(…)` 的取法同口径。
  const pluginNames = new Map<string, string>();
  try {
    for (const skill of listAllPluginSkills()) {
      if (!pluginNames.has(skill.slug)) pluginNames.set(skill.slug, skill.pluginName);
    }
  } catch (err) {
    logger.warn('插件技能清单读取失败，插件技能的分类按缺省派生', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    categoryMap,
    pluginSkillName: (slug) => pluginNames.get(slug),
  };
}

/**
 * 设置一个已装技能的分类（技能库界面优化设计 2026-12-04 §6.1）。初始分类由四个
 * 创建入口（表单 / zip / Git / agent create_skill）写盘后经 repo 直记，不经本函数。
 * `category = null` 表示清除（删行、回到缺省分类）。
 *
 * 顺序固定，任何前置校验失败都零写入、不广播：
 *   1. 先定位技能目录——定位不到说明这个技能没装（或目录已坏），拒绝写入垃圾行；
 *   2. 分类不是 null 时过一遍 normalizeSkillCategory（唯一校验点）；
 *   3. 写分类表（upsert）或删行；
 *   4. 写入成功后广播一次 `resource:changed`，让卡片、筛选计数与分组同步刷新。
 */
export function setSkillCategory(
  source: ResourceSource,
  slug: string,
  category: string | null,
): void {
  if (locateSkillDir(source, slug) === null) {
    throw new Error(`技能未安装：${source}:${slug}`);
  }
  // 清除不校验分类名；设置时校验先于写入（normalize 抛错时下面一行不会执行）
  if (category === null) {
    deleteSkillCategoryRow(source, slug);
  } else {
    upsertSkillCategory(source, slug, normalizeSkillCategory(category));
  }
  broadcastResourceChanged();
}
