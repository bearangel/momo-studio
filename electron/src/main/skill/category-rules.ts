// electron/src/main/skill/category-rules.ts
//
// 技能分类规则（技能库界面优化设计 2026-12-04 §6.1）——分类名的唯一校验点、缺省派生
// 与列表批量填充。全部是纯函数，外部数据经 SkillCategoryDeps 注入。
//
// **零运行时依赖的叶子模块（只允许 import type）**——硬约束，不要往这里加运行时 import：
//   本模块处在一条会成环的引用链上。写入口（zip-uploader / form-create / git-import）记
//   分类要校验分类名；编排层 skill/category.ts 的写入口要定位技能目录（skill/locate.ts）；
//   而 locate.ts 又引用 zip-uploader。规则一旦带上依赖（库、插件装配），
//   zip-uploader → category → locate → zip-uploader 即成环。所以读库、扫描插件这些
//   装配都放 skill/category.ts，本模块只放规则。
//   tests/skill/category-rules.test.ts「叶子约束」用源码读取锁住这条。
import type { ResourceItem, ResourceSource } from '../resource/types';

/** 没设置过分类、又没有更具体缺省（插件名 / 系统预置）的技能落在这里 */
export const SKILL_CATEGORY_UNCATEGORIZED = '未分类';
/** 系统预置技能的缺省分类 */
export const SKILL_CATEGORY_BUILTIN = '系统预置';
/** 分类名长度上限（按 Unicode 码点计，不是 UTF-16 单元） */
export const SKILL_CATEGORY_MAX_CODE_POINTS = 40;

/**
 * 是否含控制字符：C0（含换行、回车、制表符，U+0000–U+001F）、DEL 与 C1（U+007F–U+009F），
 * 外加 Unicode 的行分隔符 / 段分隔符（U+2028 / U+2029）。
 * 首尾的空白先被 trim 去掉，所以这里拦的是内部的。按码点逐个比数值，不写控制字符正则。
 */
function hasControlChars(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029) return true;
  }
  return false;
}

/** 派生分类所需的外部数据——由 skill/category.ts 的 loadSkillCategoryDeps 装配 */
export interface SkillCategoryDeps {
  /** 用户显式设置的分类。键 `${source}:${slug}`，与 storage/skill-categories/repo 读回的 Map 同形 */
  categoryMap: Map<string, string>;
  /** 插件提供的技能 → 插件显示名；不是插件技能（或查不到）返回 undefined */
  pluginSkillName: (slug: string) => string | undefined;
}

/**
 * 校验并规范化分类名（唯一校验点——写入前必须先过这里）。
 * 去掉首尾空白后 1–40 个码点，不得含换行、制表符或其他控制字符；不合法抛中文错误。
 * 返回 trim 后的字符串：归类键就是它，精确匹配（大小写与空白差异算不同分类）。
 */
export function normalizeSkillCategory(raw: string): string {
  // 运行期防类型：入参来自 IPC，TypeScript 的 string 标注保证不了
  if (typeof raw !== 'string') throw new Error('分类名必须是字符串');
  const trimmed = raw.trim();
  if (trimmed === '') throw new Error('分类名不能为空');
  if (hasControlChars(trimmed)) {
    throw new Error('分类名不能含换行、制表符或控制字符');
  }
  if ([...trimmed].length > SKILL_CATEGORY_MAX_CODE_POINTS) {
    throw new Error(`分类名最多 ${SKILL_CATEGORY_MAX_CODE_POINTS} 个字符`);
  }
  return trimmed;
}

/**
 * 四个创建入口（表单 / zip / Git / create_skill）共用的可选分类归一（F2 修复波起
 * 落位在规则模块——校验规则的唯一出口，此前在 zip-uploader 导致三处绕行 import）。
 * null / undefined / 空串 / 纯空白一律视为「留空」，返回 undefined——不写分类行，
 * 也不删已有行（同名技能重建时沿用旧行）；非空值一律过 normalizeSkillCategory
 * （唯一校验点；非字符串入参也由它抛中文错误，这里不能先 .trim()）。
 */
export function normalizeOptionalSkillCategory(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'string' && raw.trim() === '') return undefined;
  return normalizeSkillCategory(raw);
}

/**
 * 缺省分类（用户没设置时按来源派生）：系统预置 → 「系统预置」；插件 → 插件名（没有
 * 则「未分类」）；其余来源 → 「未分类」。
 */
export function defaultSkillCategory(
  source: ResourceSource,
  pluginName: string | undefined,
): string {
  if (source === 'builtin') return SKILL_CATEGORY_BUILTIN;
  if (source === 'plugin' && pluginName !== undefined && pluginName.trim() !== '')
    return pluginName;
  return SKILL_CATEGORY_UNCATEGORIZED;
}

/**
 * 一个技能的分类。优先级：用户值（trim 后非空才算有）> 插件名 > 系统预置 > 未分类。
 * 结果恒为非空字符串。
 */
export function resolveSkillCategory(
  source: ResourceSource,
  slug: string,
  deps: SkillCategoryDeps,
): string {
  const userValue = deps.categoryMap.get(`${source}:${slug}`);
  if (userValue !== undefined && userValue.trim() !== '') return userValue;
  // 只有插件技能才查插件名——自定义技能与插件技能同 slug 时不能串名
  const pluginName = source === 'plugin' ? deps.pluginSkillName(slug) : undefined;
  return defaultSkillCategory(source, pluginName);
}

/**
 * 给资源列表里已安装的技能行就地写 skillCategory（设计 §6.1：统一在 listResources
 * 出口填充，不放进各来源的拼装函数）。非技能行与未安装的行原样不动。
 */
export function applySkillCategories(items: ResourceItem[], deps: SkillCategoryDeps): void {
  for (const item of items) {
    if (item.type !== 'skill' || !item.installed) continue;
    item.skillCategory = resolveSkillCategory(item.source, item.slug, deps);
  }
}
