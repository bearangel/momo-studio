// electron/src/main/skill/locate.ts
//
// 技能目录定位（技能库界面优化设计 2026-12-04 §6.6）：按资源 id 反解出来的
// (来源, slug) 找到技能目录的真实绝对路径，找不到返回 null。
//
//   - 自定义：getSkillsDir()/<slug>，须有 .sha256 标记与 SKILL.md
//   - 系统预置：resolveBuiltinSkillsDir()/<slug>，须有 SKILL.md
//   - hub / marketplace：skill_definitions.cache_path（版本化路径），须有 SKILL.md；
//     行不存在走自定义兜底
//   - 插件：listAllPluginSkills() 给出的 cachePath（插件在位且带 SKILL.md）
//
// smithery 来源没有技能，一律 null。
//
// **本函数不抛错**：读库、读文件系统任何一步失败（表不存在、库未就绪、权限、插件
// manifest 损坏）都按定位不到处理，返回 null。
//
// 防符号链接逃逸：命中后对目录与对应根目录各取一次 realpath，要求真实目录仍落在
// 真实根目录内。两边都先 realpath 再比，macOS 上 /var → /private/var 这类路径别名
// 才不会被误判成越界。各来源的根目录：自定义 = getSkillsDir()；系统预置 =
// resolveBuiltinSkillsDir()；hub / marketplace = cache_path 去掉版本段与 slug 段；
// 插件 = 该技能 cachePath 的上一级目录（插件的 skills 目录）。
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../storage/db';
import type { ResourceSource } from '../resource/types';
import { listAllPluginSkills } from '../plugin/assembly';
import { getSkillsDir, resolveBuiltinSkillsDir } from './zip-uploader';

/**
 * 解析技能的候选目录（技能库界面优化设计 2026-12-04 §6.7 降级面）：与
 * locateSkillDir 同源同路径，但**不要求目录存在**——目录被删、或缺 SKILL.md 时仍
 * 返回规范路径，供详情面板显示与禁用说明（ResourceItem 不带安装路径）。
 * smithery / 未知来源没有候选，返回 null。
 *
 * 安全边界：候选路径存在时必须仍 realpath 在该来源的根内——符号链接逃逸返回 null
 * （逃逸不降级）。路径不存在、读库 / 读文件系统失败都按「没有候选」处理，不抛。
 */
export function resolveSkillDirCandidate(
  source: ResourceSource,
  slug: string,
): string | null {
  if (!isSafeSlug(slug)) return null;
  try {
    switch (source) {
      case 'custom': {
        const root = getSkillsDir();
        return candidateWithin(path.join(root, slug), root);
      }
      case 'builtin': {
        const root = resolveBuiltinSkillsDir();
        return candidateWithin(path.join(root, slug), root);
      }
      case 'hub':
      case 'marketplace':
        return candidateCached(slug);
      case 'plugin':
        return candidatePlugin(slug);
      default:
        // smithery 来源没有技能
        return null;
    }
  } catch {
    // 读库 / 读文件系统失败——没有可用候选
    return null;
  }
}

/**
 * hub / marketplace 的候选：行在取 cache_path；行不存在退到自定义目录（与
 * locateCached 同口径）；cache_path 空串 / 非字符串按没有候选。根目录同样取
 * cache_path 去掉版本段与 slug 段。
 */
function candidateCached(slug: string): string | null {
  const row = getDb()
    .prepare('SELECT cache_path FROM skill_definitions WHERE slug = ?')
    .get(slug) as { cache_path: unknown } | undefined;
  if (row === undefined) {
    const root = getSkillsDir();
    return candidateWithin(path.join(root, slug), root);
  }
  const cachePath = row.cache_path;
  if (typeof cachePath !== 'string' || cachePath === '') return null;
  return candidateWithin(cachePath, path.resolve(cachePath, '..', '..'));
}

/** 插件候选：取在位清单里该技能的 cachePath；插件不在位 / 技能未声明 → 没有候选 */
function candidatePlugin(slug: string): string | null {
  const skill = listAllPluginSkills().find((s) => s.slug === slug);
  if (skill === undefined) return null;
  return candidateWithin(skill.cachePath, path.dirname(skill.cachePath));
}

/**
 * 候选路径的符号链接防线：路径不存在直接返回（「目录确实不在」是合法降级场景）；
 * 路径存在则要求 realpath 仍落在 root 内——逃逸返回 null（不降级）。root realpath
 * 失败同样按不可用处理（不抛）。
 */
function candidateWithin(candidate: string, root: string): string | null {
  if (!fs.existsSync(candidate)) return candidate;
  try {
    return realpathWithin(candidate, root);
  } catch {
    return null;
  }
}

/**
 * 按 (来源, slug) 定位技能目录，返回 realpath 后的绝对路径；定位不到返回 null。
 * 整个函数不抛错。
 */
export function locateSkillDir(source: ResourceSource, slug: string): string | null {
  if (!isSafeSlug(slug)) return null;
  try {
    switch (source) {
      case 'custom':
        return locateCustom(slug);
      case 'builtin':
        return locateBuiltin(slug);
      case 'hub':
      case 'marketplace':
        return locateCached(slug);
      case 'plugin':
        return locatePlugin(slug);
      default:
        // smithery 来源没有技能
        return null;
    }
  } catch {
    // 读库 / 读文件系统失败——按定位不到处理
    return null;
  }
}

/**
 * slug 路径防御（与 deleteCustomSkill / uploadSkillZip 同口径，另拒 `.`）：
 * slug 来自 IPC 入参（资源 id 反解），类型标注保证不了。空、含 `..`、含路径
 * 分隔符的一律定位不到——否则 `a/../b` 这种 slug 会落到同级的另一个技能上。
 */
function isSafeSlug(slug: string): boolean {
  return (
    typeof slug === 'string' &&
    slug !== '' &&
    slug !== '.' &&
    !slug.includes('..') &&
    !slug.includes('/') &&
    !slug.includes('\\')
  );
}

/** 自定义上传的技能：<skillsDir>/<slug>，须有 .sha256 安装标记 */
function locateCustom(slug: string): string | null {
  const root = getSkillsDir();
  const dir = path.join(root, slug);
  if (!fs.existsSync(path.join(dir, '.sha256'))) return null;
  return locateWithSkillMd(dir, root);
}

/** 系统预置的技能：<builtinSkillsDir>/<slug> */
function locateBuiltin(slug: string): string | null {
  const root = resolveBuiltinSkillsDir();
  return locateWithSkillMd(path.join(root, slug), root);
}

/**
 * hub / marketplace 安装面的技能：按 slug 查 skill_definitions.cache_path。
 * 行不存在（库里不认识这个技能）→ 退到自定义目录找同 slug 的。行在但目录不可用
 * （没有 SKILL.md、cache_path 是空串）→ null，不串到同 slug 的自定义技能上。
 */
function locateCached(slug: string): string | null {
  const row = getDb()
    .prepare('SELECT cache_path FROM skill_definitions WHERE slug = ?')
    .get(slug) as { cache_path: unknown } | undefined;
  if (row === undefined) return locateCustom(slug);
  const cachePath = row.cache_path;
  if (typeof cachePath !== 'string' || cachePath === '') return null;
  // cache_path 是版本化路径（…/<slug>/<版本>）：根目录去掉版本段与 slug 段
  return locateWithSkillMd(cachePath, path.resolve(cachePath, '..', '..'));
}

/**
 * 插件自带的技能：取 listAllPluginSkills() 给出的 cachePath（只列 active 且带
 * SKILL.md 的，插件 missing / 技能目录被删时那里就找不到）。manifest 损坏时
 * listAllPluginSkills 整体抛错，由 locateSkillDir 兜成 null。
 */
function locatePlugin(slug: string): string | null {
  const skill = listAllPluginSkills().find((s) => s.slug === slug);
  if (skill === undefined) return null;
  return realpathWithin(skill.cachePath, path.dirname(skill.cachePath));
}

/** 目录里得有 SKILL.md，且 realpath 后仍落在 root 内 */
function locateWithSkillMd(dir: string, root: string): string | null {
  if (!fs.existsSync(path.join(dir, 'SKILL.md'))) return null;
  return realpathWithin(dir, root);
}

/**
 * 取 dir 的 realpath，并要求它仍在 root 内。任一步 realpath 抛错（不存在、无权限）
 * 由 locateSkillDir 兜成 null。
 */
function realpathWithin(dir: string, root: string): string | null {
  const realDir = fs.realpathSync(dir);
  const realRoot = fs.realpathSync(root);
  return realDir === realRoot || realDir.startsWith(realRoot + path.sep) ? realDir : null;
}
