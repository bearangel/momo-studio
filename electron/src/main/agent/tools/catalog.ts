// electron/src/main/agent/tools/catalog.ts
// v2.x 起目录常量从注册中心模块派生（单一真相源，spec §4.2）：
//   - 手写清单曾两次漂移（renderer 24 / electron 33 / 运行时 ≈60），
//     模块注册即目录，结构性根除漂移。
//   - 三个导出符号与历史形状兼容（string[] / Array<{label,emoji,tools}>），
//     crud.ts、marketplace installer 等既有消费者零改动。
// 工具名来源：各模块 getDefs() 的 name 字段（经 getCatalog 自描述聚合）。
import { unconditionalModules } from './index';
import { MECHANISM_TOOL_NAME_TUPLE, type ToolCatalogEntry } from './catalog-entry';

/** 全部内置工具目录（随模块注册自动扩展）。 */
export function buildToolCatalog(): ToolCatalogEntry[] {
  return unconditionalModules().flatMap((m) => m.getCatalog());
}

// 协作机制工具名单与层类型从叶子模块再导出（唯一真相源在 catalog-entry.ts——
// 不能 import 本模块的消费方直接读叶子）
export { MECHANISM_TOOL_NAMES, type MechanismToolName, type ToolTier } from './catalog-entry';

/**
 * 可勾选目录 = 只含能力工具（派发链摘出任务看板 P2 §5.3）：tools:getCatalog 由此下发，
 * 编辑器里不出现协作机制工具——它们由平台按运行时角色注入，不提供勾选。
 */
export function selectableToolCatalog(): ToolCatalogEntry[] {
  return buildToolCatalog().filter((e) => e.tier !== 'mechanism');
}

/** tools:getCatalog 的载荷（IPC 契约，renderer types.d.ts 同形）：可勾选目录 + 机制工具名单 */
export interface ToolCatalogPayload {
  tools: ToolCatalogEntry[];
  mechanismTools: string[];
}

/**
 * IPC 载荷：可勾选目录 + 机制工具名单。名单只读、不提供勾选——它的唯一用途是让消费方
 * 认出「预置 YAML 里声明的协作机制工具」，不把它们当成未识别引用（详情卡「未识别」组 /
 * 配置弹窗的未识别提示 / fork 种子）。
 */
export function toolCatalogPayload(): ToolCatalogPayload {
  return { tools: selectableToolCatalog(), mechanismTools: [...MECHANISM_TOOL_NAME_TUPLE] };
}

/** 全部内置工具名全集（派生自 buildToolCatalog，模块注册顺序） */
export const ALL_BUILTIN_TOOLS: string[] = buildToolCatalog().map((e) => e.name);

/**
 * 安全最小集 = Tier 1 公共默认集（spec §3.2，17 个：只读 13 + 文件写 4）。
 * 新建 custom agent 默认勾选。
 */
export const SAFE_MINIMUM_TOOLS: string[] = buildToolCatalog()
  .filter((e) => e.defaultOn)
  .map((e) => e.name);

/** 类别分组（派生：按目录条目首次出现的类别顺序聚合） */
export const TOOL_CATEGORIES: Array<{ label: string; emoji: string; tools: string[] }> = (() => {
  const order: string[] = [];
  const byCat = new Map<string, { label: string; emoji: string; tools: string[] }>();
  for (const e of buildToolCatalog()) {
    let g = byCat.get(e.category);
    if (!g) {
      g = { label: e.category, emoji: e.categoryEmoji, tools: [] };
      byCat.set(e.category, g);
      order.push(e.category);
    }
    g.tools.push(e.name);
  }
  return order.map((c) => byCat.get(c)!);
})();
