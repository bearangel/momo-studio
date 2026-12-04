// electron/src/main/resource/library.ts
//
// listResources：统一多源（builtin/custom/smithery 存量/hub/plugin）资源列表的
// 主入口。catalog 本地直读（2026-11-02 marketplace 远程通道下线——fetchCatalog
// 已收敛为纯本地，builtin 按 downloadUrl=="" 分流），custom 走 DB/fs 同步读、
// smithery 只映射已装 MCP（存量兼容——浏览/安装已随注册表通道退役）、hub 走
// momo-hub 目录（installed_packages 的 `hub:` 前缀记账且 cache_path 非空〔真实
// 安装〕判定已装——发布记账行不算，M5.2）。marketplace 映射已删除：存量已装
// 条目随 catalog 条目消失而隐身（未发板裁定，不做兜底行）。
//
// filter 支持按 type/source 过滤。filter.source 指定时短路不必要源。
//
// library-store-split（spec 2026-10-29 §2.4）：默认语义收窄为**本地实体**——
// 只返回 installed=true 的行（builtin/custom/plugin 行恒 true；smithery/hub
// 只保留已装出处条目）。库页一条卡 = 一个本地实体，远端目录浏览职能迁
// resource:registryList（momo-hub 弹窗通道），未装远端条目不混入本列表。

import { fetchCatalog } from '../marketplace/client';
import { listInstalled as listInstalledSkills, type InstalledSkill } from '../skill/zip-uploader';
import { applySkillCategories } from '../skill/category-rules';
import { loadSkillCategoryDeps } from '../skill/category';
import { listBuiltinResources } from './builtin';
import { listCustomResources } from './custom';
import { listHubCatalogResources, listHubInstalledResources } from './hub-install';
import { isHubInstallAccounted } from './hub/ownership';
import { listPluginResourceRows } from '../plugin/resources';
import { dedupePluginLocalCopies } from './plugin-dedup';
import {
  buildResourceId,
  parseResourceId,
  type ResourceFilter,
  type ResourceItem,
  type ResourceSource,
} from './types';
import { logger } from '../logger';

/**
 * 已装技能行（zip-uploader listInstalled）→ 资源库给它的来源标签（F1 修复波）。
 *
 * listInstalled 的 marketplace 行一律来自 skill_definitions 表——而 hub 已装技能
 * 走的也是这张表（installPackage 全链复用），真实来源要看 installed_packages 记账：
 * `hub:<slug>` 且 cache_path 非空 = 真从 hub 装过（isHubInstallAccounted 单源，
 * 与 listHubCatalogResources 兜底行同一条判定）。资源库行 id / 详情面板写分类的
 * 键都按本函数的来源走——消费方（resource_list 等）不得直接用 listInstalled 的
 * marketplace 标签拼 `${source}:${slug}`，否则 hub 已装技能的分类永远查不到。
 */
export function installedSkillLibrarySource(row: InstalledSkill): ResourceSource {
  if (row.source === 'marketplace' && isHubInstallAccounted('skill', row.slug)) return 'hub';
  return row.source;
}

export async function listResources(filter?: ResourceFilter): Promise<ResourceItem[]> {
  const needCatalog = !filter?.source || filter.source === 'builtin';
  const needCustom = !filter?.source || filter.source === 'custom';
  const needSmithery = !filter?.source || filter.source === 'smithery';
  // momo-hub 第五源：目录项经 provider 拉取（未接入/离线降级时为空目录，不抛错）
  const needHub = !filter?.source || filter.source === 'hub';

  // 并行：catalog（如需要）+ custom
  const tasks: Promise<unknown>[] = [];

  let builtinItems: ResourceItem[] = [];

  if (needCatalog) {
    tasks.push(
      fetchCatalog()
        .then((catalog) => {
          builtinItems = listBuiltinResources(catalog);
        })
        .catch((err) => {
          logger.warn('listResources: 本地 catalog 读取失败，builtin 返回空', { error: (err as Error).message });
        }),
    );
  }

  let customItems: ResourceItem[] = [];
  if (needCustom) {
    tasks.push(
      Promise.resolve().then(() => {
        customItems = listCustomResources(filter?.workspaceId);
      }),
    );
  }

  let hubItems: ResourceItem[] = [];
  if (needHub) {
    tasks.push(
      listHubCatalogResources(filter?.type)
        .then((items) => {
          hubItems = items;
        })
        .catch((err) => {
          logger.warn('listResources: hub 目录拉取失败，hub 源返回空', {
            error: err instanceof Error ? err.message : String(err),
          });
        }),
    );
  }

  await Promise.all(tasks);

  // v2.11 本地预置 skill（spec 2026-09-16 §6.4）：catalog 是 builtin 的网络面，
  // resources/skills/ 目录扫描（zip-uploader listInstalled 的 builtin 分支）是装机面——
  // 两面合并后 / 菜单技能组开箱即含预置包。slug 冲突时 catalog 优先（市场条目元数据
  // 更完整）；扫描失败降级为空，不阻塞列表。
  if (needCatalog && (!filter?.type || filter.type === 'skill')) {
    try {
      const catalogSkillSlugs = new Set(
        builtinItems
          .filter((i) => i.type === 'skill')
          .map((i) => i.slug),
      );
      for (const s of listInstalledSkills()) {
        if (s.source !== 'builtin' || catalogSkillSlugs.has(s.slug)) continue;
        builtinItems.push({
          id: buildResourceId('builtin', 'skill', s.slug),
          type: 'skill',
          source: 'builtin',
          slug: s.slug,
          name: s.name,
          description: s.description,
          installed: true,
          installable: false,
          removable: false,
        });
      }
    } catch (err) {
      logger.warn('listResources: 本地预置 skill 扫描失败，跳过', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // smithery：已装 smithery MCP（mcp_definitions 同步读，无 IO——不参与
  // 上面的并行任务）。id 即安装标识（qualifiedName 整体作 slug），Task 6 的
  // installed 翻转依赖本映射。
  let smitheryItems: ResourceItem[] = [];
  if (needSmithery) {
    smitheryItems = listHubInstalledResources(filter?.type);
  }

  // 插件（plugins 表同步读，spec 2026-10-15 §8.1）：source 归 custom 轨，
  // 特有元数据走 plugin namespace；workspaceId 供启停态解析（缺省按启用展示）。
  let pluginItems: ResourceItem[] = [];
  if (!filter?.type || filter.type === 'plugin') {
    try {
      pluginItems = listPluginResourceRows(filter?.workspaceId);
    } catch (err) {
      logger.warn('listResources: 插件行读取失败，跳过', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let items = [
    ...builtinItems,
    ...customItems,
    ...smitheryItems,
    ...hubItems,
    ...pluginItems,
  ];

  // 按 type 过滤
  if (filter?.type) {
    items = items.filter((i) => i.type === filter.type);
  }
  // 按 source 过滤（filter.source 已用于短路，但保险起见再过滤一次）
  if (filter?.source) {
    items = items.filter((i) => i.source === filter.source);
  }

  // library-store-split：收窄为本地实体——只保留已装行。builtin / custom /
  // plugin 行恒 installed=true（天然通过）；smithery / hub 的未装目录条目在
  // 此剔除，远端浏览走 resource:registryList 弹窗通道。
  items = items.filter((i) => i.installed);

  // M5.1 插件优先归并（spec 2026-10-30 §1.1，installed 收窄同层）：插件行在场
  // 时同 type+slug 的 custom 本地副本行不输出（隐藏非删除——清理走
  // resource:pluginDupScan / pluginDupCleanup 提示条一键清理）。
  items = dedupePluginLocalCopies(items);

  // 技能分类（技能库界面优化设计 2026-12-04 §6.1）：统一在出口给已安装的技能行填
  // skillCategory（用户值 > 插件名 > 系统预置 > 未分类），不放进各来源的拼装函数。
  // 没有技能行就不装配依赖（纯 agent / mcp 列表零额外 IO）。依赖装配自身不抛
  // （两处读取各自兜底，见 skill/category.ts）；这里的 try/catch 只是最后一道兜底——
  // 真落到这里时技能行不带该字段，渲染层按「未分类」处理。
  if (items.some((i) => i.type === 'skill')) {
    try {
      applySkillCategories(items, loadSkillCategoryDeps());
    } catch (err) {
      logger.warn('listResources: 技能分类填充失败，技能行不带分类', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return items;
}

export async function resolveResourceById(id: string): Promise<ResourceItem | null> {
  const parsed = parseResourceId(id);
  if (!parsed) return null;
  const items = await listResources({ type: parsed.type, source: parsed.source });
  return items.find((i) => i.id === id) ?? null;
}
