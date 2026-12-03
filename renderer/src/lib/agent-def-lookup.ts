// renderer/src/lib/agent-def-lookup.ts
//
// 资源条目 → agent 定义行的纯查询（agent 配置界面统一规格 §3.4）。
// 匹配口径自 ResourceLibraryView 的 openPresetDialog / handleEditAgent 收敛而来
// （逐字等价），调用方不再各写一份：
//   - custom  → source === 'custom' && id === item.slug（custom 资源 slug = def.id，UUID）
//   - builtin → id === `builtin-${slug}`，兜底 slug（YAML slug 与行 slug 同形时）
//   - plugin  → id === item.slug（插件 agent 的 resource slug = def.id）
//   - 其余来源（marketplace / hub 等）→ slug === item.slug
// 非 agent 条目恒不命中——调用面只处理智能体，避免跨类型误配。
import type { AgentDefinition, ResourceItem } from '../ipc/types';

export function findAgentDefForResource(
  defs: AgentDefinition[],
  item: Pick<ResourceItem, 'type' | 'source' | 'slug'>,
): AgentDefinition | undefined {
  if (item.type !== 'agent') return undefined;
  switch (item.source) {
    case 'custom':
      return defs.find((d) => d.source === 'custom' && d.id === item.slug);
    case 'builtin':
      return defs.find((d) => d.id === `builtin-${item.slug}`) ?? defs.find((d) => d.slug === item.slug);
    case 'plugin':
      return defs.find((d) => d.id === item.slug);
    default:
      return defs.find((d) => d.slug === item.slug);
  }
}
