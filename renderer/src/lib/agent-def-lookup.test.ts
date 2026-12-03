// renderer/src/lib/agent-def-lookup.test.ts
//
// 资源条目 → agent 定义行的匹配口径（规格 §3.4）：四种来源各一条 + 未命中。
// 规则自 ResourceLibraryView 的 openPresetDialog / handleEditAgent 收敛而来，
// 行为逐字等价（custom 按 id、builtin 按 builtin-<slug> 再兜底 slug、
// plugin 按 id、其余来源按 slug）。
import { describe, it, expect } from 'vitest';
import { findAgentDefForResource } from './agent-def-lookup';
import type { AgentDefinition, ResourceItem } from '../ipc/types';

/** 构造一个完整 AgentDefinition fixture（只有 id / source / slug 参与匹配） */
function buildDef(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: 'def-1',
    name: '原 agent',
    slug: 'orig',
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: '原 prompt',
    defaultTools: [],
    source: 'custom',
    description: 'd',
    iconEmoji: '🤖',
    defaultMcps: [],
    defaultSkills: [],
    workspaceId: null,
    modelProviderId: 'prov-1',
    modelName: 'gpt-4o',
    ...overrides,
  };
}

function item(overrides: Pick<ResourceItem, 'type' | 'source' | 'slug'>): Pick<ResourceItem, 'type' | 'source' | 'slug'> {
  return overrides;
}

describe('findAgentDefForResource', () => {
  it('custom：按 source=custom 且 id === item.slug 命中（custom 资源 slug = def.id）', () => {
    const def = buildDef({ id: 'def-1', source: 'custom' });
    expect(findAgentDefForResource([def], item({ type: 'agent', source: 'custom', slug: 'def-1' }))).toBe(def);
  });

  it('builtin：优先 id === builtin-<slug>，找不到时按 slug 兜底', () => {
    const primary = buildDef({ id: 'builtin-coder', source: 'builtin', slug: 'coder' });
    expect(findAgentDefForResource([primary], item({ type: 'agent', source: 'builtin', slug: 'coder' }))).toBe(primary);

    // 兜底：定义行 id 不是 builtin-<slug>（手工导入等），slug 同形仍命中
    const fallback = buildDef({ id: 'legacy-row', source: 'builtin', slug: 'coder' });
    expect(findAgentDefForResource([fallback], item({ type: 'agent', source: 'builtin', slug: 'coder' }))).toBe(
      fallback,
    );
  });

  it('plugin：按 id === item.slug 命中（插件资源 slug = def.id）', () => {
    const def = buildDef({ id: 'plugin:cg:reviewer', source: 'plugin', slug: 'reviewer' });
    expect(
      findAgentDefForResource([def], item({ type: 'agent', source: 'plugin', slug: 'plugin:cg:reviewer' })),
    ).toBe(def);
  });

  it('其余来源（marketplace / hub 等）：按 slug 命中', () => {
    const def = buildDef({ id: 'uuid-1', source: 'marketplace', slug: 'reviewer' });
    expect(findAgentDefForResource([def], item({ type: 'agent', source: 'marketplace', slug: 'reviewer' }))).toBe(
      def,
    );
    expect(findAgentDefForResource([def], item({ type: 'agent', source: 'hub', slug: 'reviewer' }))).toBe(def);
  });

  it('未命中 → undefined；非 agent 条目 → undefined', () => {
    const def = buildDef();
    expect(findAgentDefForResource([def], item({ type: 'agent', source: 'custom', slug: 'other' }))).toBeUndefined();
    expect(findAgentDefForResource([], item({ type: 'agent', source: 'builtin', slug: 'coder' }))).toBeUndefined();
    expect(findAgentDefForResource([def], item({ type: 'mcp', source: 'custom', slug: 'def-1' }))).toBeUndefined();
  });
});
