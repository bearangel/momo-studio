// electron/src/main/skill/zip-uploader.ts
//
// 自定义 skill 的三件事：zip 上传入口 uploadSkillZip、已装清单 listInstalled、删除 deleteCustomSkill。
//
// uploadSkillZip 自 2026-12-22 起是归档安装核（./archive-install，技能包安装通道设计 §6.1 / §6.2）
// 上的薄入口：识别（任意深度找 SKILL.md，技能根 = SKILL.md 所在目录）、整包校验（撞插件技能 /
// 撞系统预置 / 包内重名 / 非法分类名 → 一个文件都不写）、幂等（逐技能内容 hash 相同跳过）、
// 覆盖（挪开旧版本再换入）、分类、落盘后的池内重配置都在核里；这里只做两件事——把 zip 来源
// 与标签交给它、把结果映射成 UploadedSkill[]。写入阶段有技能失败时抛 SkillInstallPartialError
// （返回形状装不下 failures，界面上传靠这一条消息同时把「已装」与「失败」交给人）。
//
// 既有的三种 zip 结构照旧装得上：扁平（SKILL.md 在根目录，slug 取 frontmatter.name 的 kebab
// 形式、没有用 zip 文件名）/ 单目录包裹（<slug>/SKILL.md，slug = 目录名）/ 多目录批量。
// OS 元数据（__MACOSX/、.DS_Store、._*、Thumbs.db、*.bak）自动忽略；路径防御在核里。
//
// .sha256 标记文件写在 <targetDir>/.sha256（内容是逐技能内容 hash）——这是区分 custom
// （用户上传）vs marketplace（市场安装写 skill_definitions 表，cache_path 在别处）的关键：
// listInstalled 据此判定 custom；deleteCustomSkill 据此拒绝删 builtin/marketplace。

import fs from 'node:fs';
import path from 'node:path';
import { resolveSkillsDir } from '../paths';
import { logger } from '../logger';
import { getDb } from '../storage/db';
import { installSkillArchive, SkillInstallPartialError } from './archive-install';
import { parseFrontmatter, resolveBuiltinSkillsDir } from './skill-archive-base';

// 四个助手住在 ./skill-archive-base（零业务依赖的叶子，2026-12-22 归档安装核立项时搬过去）；
// 这里原样再导出——既有引用方（plugin/installer、spawn-helpers、context-expander、hub/publish、
// locate、form-create 与各测试）不必改 import 路径。
export { isIgnoredEntry, nameToSlug, parseFrontmatter, resolveBuiltinSkillsDir } from './skill-archive-base';

/** 已安装 skill 的对外展示结构（listInstalled 返回） */
export interface InstalledSkill {
  slug: string;
  name: string;
  description: string;
  /** 来源：builtin=应用内置 / marketplace=市场安装 / custom=用户 zip 上传 */
  source: 'builtin' | 'marketplace' | 'custom';
  /** 安装时间 ISO 字符串；builtin 为 null */
  installedAt: string | null;
  /** frontmatter version（M5.1：发布版本回写后本地卡版本与 hub 发布态同源）；缺省无 */
  version?: string;
}

/**
 * v1.6.2：单次 zip 上传的返回结构（uploadSkillZip 返回数组，即使只装一个 skill）。
 * 与 InstalledSkill 的区别：不含 source / installedAt（这两个由 listInstalled 二次解析）。
 */
export interface UploadedSkill {
  slug: string;
  /** 展示名（来自 frontmatter.name，无则用 slug 兜底） */
  name: string;
  description: string;
}

/** 自定义 skill zip 存放目录（<userData>/skills/）。内部统一走此函数。 */
export function getSkillsDir(): string {
  return resolveSkillsDir();
}

/**
 * 上传 zip → 落到 <skillsDir>/<slug>/（经归档安装核）。
 *
 * 返回 UploadedSkill[]——即使只装一个 skill 也返回长度为 1 的数组。来源恒为 zip 文件
 * （origin 'zip'：唯一的顶层目录直接含 SKILL.md 时不剥，包裹结构 slug = 目录名）；
 * 标签 = 文件名去 .zip（根级 SKILL.md 没有 frontmatter.name 时取 slug 用）。
 *
 * 失败形态（设计 §6.2「界面上传怎么交给人」）：
 *   - 校验阶段（非法分类名 / 非法 slug / 撞插件技能 / 撞系统预置 / 包内重名 / 不是有效的压缩包）
 *     → 安装核直接抛中文错误，一个文件都不写、不记分类；
 *   - 写入阶段有技能失败（磁盘满、杀软锁目录一类）→ 已装的保持已装，这里抛
 *     SkillInstallPartialError：message 同时列出已装与失败，imported / failures 原样可读。
 *
 * category 可选（任务 5）：留空 = 不改动已有分类；记给安装成功的技能（含幂等跳过的）。
 */
export async function uploadSkillZip(
  buffer: Buffer,
  filename: string,
  category?: string,
): Promise<UploadedSkill[]> {
  const outcome = await installSkillArchive(buffer, filename.replace(/\.zip$/i, ''), 'zip', { category });
  if (outcome.failures.length > 0) throw new SkillInstallPartialError(outcome);
  return outcome.imported.map(({ slug, name, description }) => ({ slug, name, description }));
}

/**
 * 列出所有已安装 skill，合并三个来源：
 *   - builtin：扫描 <resources>/skills/ 目录（应用内置，随版本发布）
 *   - marketplace：从 skill_definitions 表读（市场安装）
 *   - custom：扫描 <skillsDir>/ 下有 .sha256 标记的子目录（用户 zip 上传）
 *
 * DB 不可用或 skill_definitions 表不存在时 marketplace 返回空（不阻断 listInstalled）。
 */
export function listInstalled(): InstalledSkill[] {
  const result: InstalledSkill[] = [];

  // 1. builtin：扫描内置 skill 目录（当前可能不存在 → 返回空）
  const builtinDir = resolveBuiltinSkillsDir();
  if (fs.existsSync(builtinDir)) {
    for (const entry of fs.readdirSync(builtinDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillMdPath = path.join(builtinDir, entry.name, 'SKILL.md');
      if (!fs.existsSync(skillMdPath)) continue;
      try {
        const md = fs.readFileSync(skillMdPath, 'utf-8');
        const front = parseFrontmatter(md);
        result.push({
          slug: entry.name,
          name: front.name ?? entry.name,
          description: front.description ?? '',
          source: 'builtin',
          installedAt: null,
        });
      } catch (err) {
        logger.warn('内置 skill 解析失败，跳过', {
          dir: entry.name,
          error: (err as Error).message,
        });
      }
    }
  }

  // 2. marketplace：从 skill_definitions 表读
  try {
    const db = getDb();
    const rows = db
      .prepare('SELECT name, slug, description, created_at FROM skill_definitions')
      .all() as Array<{
      name: string;
      slug: string;
      description: string;
      created_at: string;
    }>;
    for (const row of rows) {
      result.push({
        slug: row.slug,
        name: row.name,
        description: row.description,
        source: 'marketplace',
        installedAt: row.created_at,
      });
    }
  } catch (err) {
    // DB 未初始化或表不存在——marketplace 返回空，不阻断 listInstalled
    logger.debug('skill_definitions 表读取跳过', { error: (err as Error).message });
  }

  // 3. custom：扫描 <skillsDir>/ 下有 .sha256 标记的子目录
  const skillsDir = getSkillsDir();
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      // 跳过 .bak.* 临时目录（理论上已被清理，防御性跳过）
      if (entry.name.endsWith('.bak')) continue;
      if (entry.name.startsWith('.')) continue;

      const hashFile = path.join(skillsDir, entry.name, '.sha256');
      if (!fs.existsSync(hashFile)) continue; // 无标记 = 非 custom 上传

      const skillMdPath = path.join(skillsDir, entry.name, 'SKILL.md');
      let name = entry.name;
      let description = '';
      let version: string | undefined;
      if (fs.existsSync(skillMdPath)) {
        try {
          const md = fs.readFileSync(skillMdPath, 'utf-8');
          const front = parseFrontmatter(md);
          if (front.name) name = front.name;
          if (front.description) description = front.description;
          if (front.version) version = front.version;
        } catch {
          // 解析失败用 dir name 兜底
        }
      }
      result.push({
        slug: entry.name,
        name,
        description,
        source: 'custom',
        installedAt: fs.statSync(hashFile).mtime.toISOString(),
        ...(version !== undefined ? { version } : {}),
      });
    }
  }

  return result;
}

/**
 * 删除自定义上传的 skill（仅限有 .sha256 标记的目录）。
 * builtin / marketplace 安装的 skill 不可通过此接口删除——提示用户走卸载按钮。
 */
export function deleteCustomSkill(slug: string): void {
  // 路径防御：拒绝含 `..`、路径分隔符的 slug
  if (slug.includes('..') || slug.includes('/') || slug.includes('\\') || slug === '') {
    throw new Error(`非法 slug：${slug}`);
  }
  const skillsDir = getSkillsDir();
  const targetDir = path.join(skillsDir, slug);
  const hashFile = path.join(targetDir, '.sha256');

  if (!fs.existsSync(hashFile)) {
    throw new Error(
      `Skill ${slug} 不是自定义上传（无 .sha256 标记），请通过卸载按钮移除市场安装的 skill`,
    );
  }

  fs.rmSync(targetDir, { recursive: true, force: true });
  logger.info('Custom skill 已删除', { slug });
}
