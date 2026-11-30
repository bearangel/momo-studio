// electron/src/main/agent/tools/catalog-entry.ts
// 目录条目类型 + 模块内构造 helper（v2.x 目录自描述，spec §4.2）。
// 独立小文件不 import 任何模块——避免 catalog.ts ↔ 模块 循环依赖。

import type { LLMToolDef } from '../llm-provider';

/**
 * 工具层（派发链摘出任务看板 P2 §5.3）：
 *   - capability：能力工具——用户在 agent 编辑器里勾选、进能力合并面；
 *   - mechanism：协作机制工具（派发、追问、交回结果、提问、报告失败）——由平台按
 *     运行时角色注入，不进用户的工具清单、不提供勾选。
 */
export type ToolTier = 'capability' | 'mechanism';

/**
 * 协作机制工具名单——唯一真相源。本文件是零依赖的叶子模块：能力合并层、启动白名单、
 * runtime 启动可见面都读它（它们不能 import catalog.ts——那会拉进模块环）。与目录层
 * 字段的关系由 tools-catalog 测试双向锁死（tier === 'mechanism' 的条目名集合 === 本名单）。
 * complete_task（submit_task 的废弃别名）也在名单里：恒进白名单、对任何角色不可见。
 */
export const MECHANISM_TOOL_NAME_TUPLE = [
  'submit_task',
  'fail_task',
  'request_human',
  'complete_task',
  'request_adjudication',
] as const;

/** 机制工具名（由名单元组派生——闸的入参类型不再手抄一份） */
export type MechanismToolName = (typeof MECHANISM_TOOL_NAME_TUPLE)[number];

export const MECHANISM_TOOL_NAMES: ReadonlySet<string> = new Set(MECHANISM_TOOL_NAME_TUPLE);

/** 目录条目：IPC tools:getCatalog 的载荷单元，renderer 据此渲染分组勾选 */
export interface ToolCatalogEntry {
  name: string;
  /** 中文显示名（UI 主名，2026-10-12 工具名中文化）；name 保留为提交 ref 与日志对照 */
  displayName: string;
  description: string;
  category: string;
  categoryEmoji: string;
  /** Tier 1 公共默认集 = true（创建时默认勾选，可取消） */
  defaultOn: boolean;
  /** 高危组 UI 提示文案（可选） */
  riskNote?: string;
  /** 条件可用说明（LSP：仅 TS/JS workspace 注册） */
  conditional?: string;
  /** 插件系统 P2：目录来源（内置缺省；插件工具标记供 UI 分组与审计对照） */
  source?: 'builtin' | 'plugin';
  /** 工具层（见 ToolTier）；buildCatalog 保证条目上恒有值 */
  tier: ToolTier;
}

/**
 * per-tool 元数据（name/description 从 DEFS 取，不重复）。tier 可选：缺省视为
 * capability（绝大多数工具），只有协作机制工具需要显式标 mechanism。
 */
export type ToolMeta = Omit<ToolCatalogEntry, 'name' | 'description' | 'tier'> & { tier?: ToolTier };

/**
 * 按名字表把模块 DEFS 映射为目录条目。缺 meta 直接抛错——fail-fast，
 * 防止「新模块注册了工具但目录漏项」的静默漂移（Task 3 完备性测试双保险）。
 */
export function buildCatalog(
  defs: LLMToolDef[],
  metaByTool: Record<string, ToolMeta>,
): ToolCatalogEntry[] {
  return defs.map((d) => {
    const meta = metaByTool[d.name];
    if (!meta) {
      throw new Error(`工具 ${d.name} 缺少目录元数据（getCatalog meta 表漏项）`);
    }
    const { tier, ...rest } = meta;
    return { name: d.name, description: d.description, tier: tier ?? 'capability', ...rest };
  });
}
