// electron/src/main/storage/skill-categories/repo.ts
//
// skill_categories 表读写（迁移 095，技能库界面优化设计 2026-12-04 §6.1）——
// 分类写入的唯一入口（设计 C6：分类的写入只经本模块）。
//
//   - 键 = (来源, slug)，与资源 id 的三元组一致；Map 的键拼成 `${source}:${slug}`。
//   - 只存用户显式设置的分类。缺省派生与分类名校验都不在这里（设计 §6.1：
//     normalizeSkillCategory 是唯一校验点，调用方先校验再写）。
//   - 全同步 better-sqlite3。
//   - 表不存在（没跑迁移的库等）时本模块不兜底：读、写都直接抛错，由调用方决定
//     降级方式（资源列表读侧失败只 warn、列表照常返回）。
import type { ResourceSource } from '../../resource/types';
import { getDb } from '../db';

type CategoryRow = {
  source: string;
  slug: string;
  category: string;
};

/** 全表读成「来源:slug → 分类」。空表返回空 Map（没设置过分类的正常状态）。 */
export function getSkillCategoryMap(): Map<string, string> {
  const rows = getDb()
    .prepare('SELECT source, slug, category FROM skill_categories')
    .all() as CategoryRow[];
  return new Map(rows.map((r): [string, string] => [`${r.source}:${r.slug}`, r.category]));
}

/**
 * 设置分类：同 (来源, slug) 已有行则覆盖。
 *
 * 用 ON CONFLICT … DO UPDATE 原地更新，不用 INSERT OR REPLACE——后者是先删旧行再
 * 插新行，会触发 DELETE 触发器。updated_at 取库端 datetime('now')，覆盖时一并刷新。
 */
export function upsertSkillCategory(source: ResourceSource, slug: string, category: string): void {
  getDb()
    .prepare(
      `INSERT INTO skill_categories (source, slug, category, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT (source, slug) DO UPDATE SET
         category   = excluded.category,
         updated_at = excluded.updated_at`,
    )
    .run(source, slug, category);
}

/** 删行（该技能回到缺省分类）。行不存在时是 no-op。 */
export function deleteSkillCategoryRow(source: ResourceSource, slug: string): void {
  getDb()
    .prepare('DELETE FROM skill_categories WHERE source = ? AND slug = ?')
    .run(source, slug);
}
