// renderer/src/lib/resource-helpers.ts
//
// renderer 端 sourceLabel 镜像——与 electron 端 resource/types.ts 的 SOURCE_LABELS
// 保持文案一致（builtin=系统预置 / custom=自定义 / marketplace=网络资源 /
// smithery=Smithery）。custom 2026-10-09 走查 A1 起与来源筛选
// chip 同名（旧名「我的上传」退役）。
// 2026-12-04 起兼放技能分类常量镜像（与 electron 端 skill/category-rules.ts 逐字一致）。
// 跨 workspace 不共享类型，仅结构对齐（与项目其他 renderer lib 同套做法）。
import type { ResourceSource } from '../ipc/types';

/** source 中文展示名（与 electron 端 SOURCE_LABELS 同步） */
const SOURCE_LABELS: Record<ResourceSource, string> = {
  builtin: '系统预置',
  custom: '自定义',
  marketplace: '网络资源',
  smithery: 'Smithery',
  hub: 'momo-hub',
  plugin: '插件',
};

/**
 * 返回某 source 的中文展示名。
 * 例：sourceLabel('builtin') === '系统预置'
 */
export function sourceLabel(source: ResourceSource): string {
  return SOURCE_LABELS[source];
}

// ===== 技能分类常量（技能库界面优化 2026-12-04）=====
// 与 electron 端 skill/category-rules.ts 的同名常量逐字镜像（contract 锁见
// resource-helpers.test.ts：读主进程源码比对，措辞漂移即红）。

/** 没设置过分类、又没有更具体缺省（插件名 / 系统预置）的技能落在这里 */
export const SKILL_CATEGORY_UNCATEGORIZED = '未分类';
/** 系统预置技能的缺省分类 */
export const SKILL_CATEGORY_BUILTIN = '系统预置';
/** 分类名长度上限（按 Unicode 码点计，不是 UTF-16 单元；消费见 SkillCategoryField 的超长即时提示） */
export const SKILL_CATEGORY_MAX_CODE_POINTS = 40;

/** 首字符是否 ASCII（拉丁字母 / 数字等）——分类名排序的分桶依据 */
const LEADING_ASCII = /^[\x00-\x7f]/;

/**
 * 分类名排序（groupSkillsByCategory 与 categoryCandidates 共用）：拉丁字母开头的
 * 名字在前，其余在后；同桶内按 zh-Hans（拼音）升序。
 * 为什么不直接 `localeCompare(other, 'zh-Hans')`：本机 ICU（Node 24 / full-icu）的
 * zh-Hans 整体把汉字脚本排在拉丁之前——「数据库」会排到「superpowers」前面，与
 * 任务书锁定的组序断言相反；先按首字符分桶再拼音，拉丁在前与 CJK 按拼音两头都成立，
 * 且不依赖运行环境默认 locale。
 */
export function compareCategoryNames(a: string, b: string): number {
  const bucketA = LEADING_ASCII.test(a) ? 0 : 1;
  const bucketB = LEADING_ASCII.test(b) ? 0 : 1;
  if (bucketA !== bucketB) return bucketA - bucketB;
  return a.localeCompare(b, 'zh-Hans');
}

/** 分类筛选下拉选项里分类名的码点上限（D5 修复轮定值：150px 定宽下拉内可读） */
export const CATEGORY_FILTER_LABEL_MAX_CODE_POINTS = 10;

/**
 * 分类筛选下拉的选项文案（D5 修复轮）：超长分类名按码点截到前 10 个 + 「…」，
 * 计数恒在文案末尾。原生 <select> 不出省略号，超长名在 150px 定宽里被硬裁切、
 * 连计数一起看不见，所以文案先截好。按码点计（不是 UTF-16 单元）——emoji 名字
 * 不被提前截断。只动展示文案：选项的 value 仍是全名（选中 / 过滤口径不变）。
 */
export function categoryFilterOptionLabel(name: string, count: number): string {
  const points = [...name];
  const shown =
    points.length > CATEGORY_FILTER_LABEL_MAX_CODE_POINTS
      ? `${points.slice(0, CATEGORY_FILTER_LABEL_MAX_CODE_POINTS).join('')}…`
      : name;
  return `${shown} ${count}`;
}
