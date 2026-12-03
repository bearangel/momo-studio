// renderer/src/components/resource-library/AgentCapabilityCard.tsx
//
// 资源库详情里的智能体能力卡（agent 配置界面统一计划 Task 9，规格 §3.6 / rev2 §8）。
// 只列已启用：模型卡 + 工具分组（组头 n/m + 名牌）+ MCP / 技能名牌 + 系统提示词
// （两行截断 + 展开）+ 技术信息（折叠）。数据来源全部在卡片内映射：
//   - 定义：custom / marketplace / hub / smithery / plugin → findAgentDefForResource；
//           builtin → previewBuiltinPreset（YAML 最新版；已启用与否另看 agent.list）
//   - 工具中文名 / 分组：useToolCatalog；插件工具：usePluginTools（「插件 · 插件名」组）
//   - MCP / 技能显示名：ipc.resource.list 的 slug → name，查不到回退 slug
//   - 模型供应商名：沿用 D4 行为——providers 为空时拉一次，失败回退裸 providerId
//
// 非智能体、或非 builtin 项查不到定义行 → 返回 null（ResourceDetail 维持旧渲染）。
// 名牌一律只读（CapabilityChip 不传 onChange），永不传 marker（R-P10）；
// title 只给「中文名 · 英文名」，风险说明由 CapabilityChip 自己追加（R-P8）。
import { useEffect, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import { ChevronDown, ChevronRight, CircleDot, Puzzle } from 'lucide-react';
import type {
  AgentDefinition,
  BuiltinPresetPreview,
  ModelProvider,
  PluginToolInfo,
  ResourceItem,
  ThinkingConfig,
} from '../../ipc/types';
import { ipc } from '../../ipc/client';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useProviderStore } from '../../stores/provider.store';
import { findAgentDefForResource } from '../../lib/agent-def-lookup';
import { useToolCatalog, type ToolCatalogData } from '../../lib/useToolCatalog';
import { usePluginTools } from '../../lib/usePluginTools';
import { CapabilityChip } from '../agent/CapabilityChip';
import { categoryIcon } from '../agent/tool-category-icons';

interface Props {
  item: ResourceItem;
}

/** 工具名牌（ref = 提交口径原名；label = 中文名 / 插件短名 / 未识别原名） */
interface ToolChipView {
  ref: string;
  label: string;
  title: string;
  riskNote?: string;
}

/** 一个工具分组：内置分类 / 插件 / 未识别 */
interface ToolGroupView {
  key: string;
  label: string;
  icon?: LucideIcon;
  /** 目录里没有 lucide 图标时的数据字段 emoji 回退 */
  emoji?: string;
  rows: ToolChipView[];
  /** 组总数 = 目录里该分类的全部工具 / 该插件的全部工具 / 未识别引用数 */
  total: number;
}

/** 已加载的卡片数据（loading / none / error / ready 四态） */
type CardState =
  | { status: 'loading' }
  | { status: 'none' }
  | { status: 'error'; message: string }
  | {
      status: 'ready';
      def: AgentDefinition | null;
      providerLabel: string | null;
      systemPrompt: string;
      toolRefs: string[];
      mcpRefs: string[];
      skillRefs: string[];
      mcpNames: Map<string, string>;
      skillNames: Map<string, string>;
      mcpTotal: number;
      skillTotal: number;
      identifier: string;
      version: string | undefined;
      hash: string | undefined;
      installedAt: string | undefined;
    };

/** 思维模式展示文案（null / auto = 跟随模型设置） */
function thinkingLabel(cfg: ThinkingConfig | null | undefined): string {
  if (!cfg || cfg.mode === 'auto') return '跟随模型设置';
  if (cfg.mode === 'off') return '关闭';
  return cfg.effort ? `开启 · ${cfg.effort}` : '开启';
}

/** plugin:<id>/<tool> 拆解；非插件引用返回 null */
function parsePluginRef(ref: string): { pluginId: string; toolRef: string } | null {
  if (!ref.startsWith('plugin:')) return null;
  const rest = ref.slice('plugin:'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return { pluginId: rest, toolRef: ref };
  return { pluginId: rest.slice(0, slash), toolRef: rest.slice(slash + 1) };
}

/** 去重并保序 */
function uniqueRefs(refs: readonly string[]): string[] {
  return [...new Set(refs)];
}

/** 资源列表与已启用引用取并集计数（列表失败时已启用数仍是下界） */
function unionTotal(items: readonly ResourceItem[], refs: readonly string[]): number {
  return new Set([...items.map((i) => i.slug), ...refs]).size;
}

/**
 * 工具分组视图（只含已启用的组）：内置分类按目录 categories 顺序，
 * 插件组按已启用引用的首次出现顺序，未识别组恒在末尾。
 */
function buildToolGroups(
  catalog: ToolCatalogData,
  pluginTools: readonly PluginToolInfo[],
  enabledRefs: readonly string[],
): ToolGroupView[] {
  const known = new Set(catalog.allTools);
  const entryByName = new Map(catalog.entries.map((e) => [e.name, e]));
  const groups: ToolGroupView[] = [];

  for (const category of catalog.categories) {
    const categoryTools = new Set(category.tools);
    const rows = enabledRefs
      .filter((ref) => categoryTools.has(ref))
      .map((ref): ToolChipView => {
        const label = catalog.displayName(ref);
        const chip: ToolChipView = { ref, label, title: `${label} · ${ref}` };
        const riskNote = entryByName.get(ref)?.riskNote;
        if (riskNote) chip.riskNote = riskNote;
        return chip;
      });
    if (rows.length > 0) {
      const group: ToolGroupView = {
        key: category.label,
        label: category.label,
        emoji: category.emoji,
        rows,
        total: category.tools.length,
      };
      const icon = categoryIcon(category.label);
      if (icon) group.icon = icon;
      groups.push(group);
    }
  }

  // 插件组：范围来自已启用引用（详细名与总数补自 usePluginTools）
  const refsByPlugin = new Map<string, string[]>();
  for (const ref of enabledRefs) {
    const parsed = parsePluginRef(ref);
    if (!parsed) continue;
    const list = refsByPlugin.get(parsed.pluginId) ?? [];
    list.push(ref);
    refsByPlugin.set(parsed.pluginId, list);
  }
  const toolsByPlugin = new Map<string, PluginToolInfo[]>();
  for (const tool of pluginTools) {
    const list = toolsByPlugin.get(tool.pluginId) ?? [];
    list.push(tool);
    toolsByPlugin.set(tool.pluginId, list);
  }
  for (const [pluginId, refs] of refsByPlugin) {
    const tools = toolsByPlugin.get(pluginId) ?? [];
    const byFullName = new Map(tools.map((t) => [t.fullName, t]));
    const pluginName = tools[0]?.pluginName ?? pluginId;
    const rows = refs.map((ref): ToolChipView => {
      const parsed = parsePluginRef(ref);
      const tool = byFullName.get(ref);
      const label = tool?.toolName ?? parsed?.toolRef ?? ref;
      return { ref, label, title: `${label} · ${ref} · 插件 ${pluginName}` };
    });
    const knownFullNames = new Set(tools.map((t) => t.fullName));
    const unknownRefs = refs.filter((ref) => !knownFullNames.has(ref)).length;
    groups.push({
      key: `plugin:${pluginId}`,
      label: `插件 · ${pluginName}`,
      icon: Puzzle,
      rows,
      total: tools.length + unknownRefs,
    });
  }

  const unrecognized = enabledRefs.filter(
    (ref) => !ref.startsWith('plugin:') && !known.has(ref),
  );
  if (unrecognized.length > 0) {
    groups.push({
      key: 'unrecognized',
      label: '未识别',
      icon: CircleDot,
      rows: unrecognized.map((ref): ToolChipView => ({
        ref,
        label: ref,
        title: `${ref} · 不在当前工具目录中（可能已下线），保存时原样保留`,
      })),
      total: unrecognized.length,
    });
  }

  return groups;
}

/** 分组头：图标 14 + 组名 12 + 计数（行高 20） */
function ToolGroupHeader({ group }: { group: ToolGroupView }): JSX.Element {
  const Icon = group.icon;
  return (
    <div className="flex h-5 items-center gap-1.5 text-xs text-secondary">
      {Icon ? (
        <Icon size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
      ) : (
        <span aria-hidden className="w-3.5 shrink-0 text-center text-xs leading-none">
          {group.emoji}
        </span>
      )}
      <span>{group.label}</span>
      <span className="ml-auto tabular-nums text-[11px] text-tertiary">
        {group.rows.length}/{group.total}
      </span>
    </div>
  );
}

/** 小节头：标题 + 可选计数（工具 / MCP / 技能） */
function SectionHead({
  title,
  count,
  testId,
}: {
  title: string;
  count?: string;
  testId?: string;
}): JSX.Element {
  return (
    <div className="flex items-center gap-1">
      <span className="text-xs text-tertiary">{title}</span>
      {count !== undefined && (
        <span data-testid={testId} className="ml-auto tabular-nums text-[11px] text-tertiary">
          {count}
        </span>
      )}
    </div>
  );
}

/** 只读名牌（R-P10：不传 marker；风险说明由 CapabilityChip 追加到 title） */
function ReadonlyChip({ chip }: { chip: ToolChipView }): JSX.Element {
  return (
    <CapabilityChip
      label={chip.label}
      inputLabel={chip.title}
      checked
      title={chip.title}
      riskNote={chip.riskNote}
      size="sm"
    />
  );
}

/** 技术信息一行 */
function TechRow({ label, value, mono }: { label: string; value: string; mono?: boolean }): JSX.Element {
  return (
    <div className="flex gap-2 text-xs">
      <span className="shrink-0 text-tertiary">{label}</span>
      <span className={mono ? 'break-all font-mono text-secondary' : 'break-all text-secondary'}>
        {value}
      </span>
    </div>
  );
}

export function AgentCapabilityCard({ item }: Props): JSX.Element | null {
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const { data: catalog, error: catalogError } = useToolCatalog();
  const { data: pluginTools, error: pluginToolsError } = usePluginTools(activeWorkspaceId);
  const [state, setState] = useState<CardState>({ status: 'loading' });
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [techExpanded, setTechExpanded] = useState(false);

  const isAgent = item.type === 'agent';

  useEffect(() => {
    if (!isAgent) {
      setState({ status: 'loading' });
      return;
    }
    let cancelled = false;
    setPromptExpanded(false);
    setTechExpanded(false);
    setState({ status: 'loading' });

    const run = async (): Promise<void> => {
      try {
        const isBuiltin = item.source === 'builtin';
        const [defs, preview] = await Promise.all([
          ipc.agent.list(),
          isBuiltin
            ? ipc.resource.previewBuiltinPreset(item.slug)
            : Promise.resolve<BuiltinPresetPreview | null>(null),
        ]);
        if (cancelled) return;

        const def = findAgentDefForResource(defs, item);
        // 非 builtin：查不到定义行 → 不出卡（维持 README + 元数据旧渲染）
        if (!isBuiltin && !def) {
          setState({ status: 'none' });
          return;
        }

        // D4（2026-10-23 验收）沿用：providers 未加载时拉一次；失败回落裸 providerId
        let providerLabel: string | null = null;
        if (def?.modelProviderId) {
          let providers = useProviderStore.getState().providers;
          if (providers.length === 0) {
            try {
              await useProviderStore.getState().loadProviders();
              providers = useProviderStore.getState().providers;
            } catch {
              providers = [];
            }
          }
          if (cancelled) return;
          providerLabel =
            providers.find((p: ModelProvider) => p.id === def.modelProviderId)?.name ??
            def.modelProviderId;
        }

        // MCP / 技能显示名：列表失败降级为 ref 本身（不整卡失败）
        let mcpItems: ResourceItem[] = [];
        let skillItems: ResourceItem[] = [];
        try {
          [mcpItems, skillItems] = await Promise.all([
            ipc.resource.list({ type: 'mcp', workspaceId: activeWorkspaceId ?? undefined }),
            ipc.resource.list({ type: 'skill', workspaceId: activeWorkspaceId ?? undefined }),
          ]);
        } catch {
          mcpItems = [];
          skillItems = [];
        }
        if (cancelled) return;

        const toolRefs = uniqueRefs(preview?.tools ?? def?.defaultTools.map((t) => t.ref) ?? []);
        const mcpRefs = uniqueRefs(preview?.mcps ?? (def?.defaultMcps ?? []).map((m) => m.ref));
        const skillRefs = uniqueRefs(
          preview?.skills ?? (def?.defaultSkills ?? []).map((s) => s.ref),
        );

        setState({
          status: 'ready',
          def: def ?? null,
          providerLabel,
          systemPrompt: preview?.systemPrompt ?? def?.systemPrompt ?? '',
          toolRefs,
          mcpRefs,
          skillRefs,
          mcpNames: new Map(mcpItems.map((i) => [i.slug, i.name])),
          skillNames: new Map(skillItems.map((i) => [i.slug, i.name])),
          mcpTotal: unionTotal(mcpItems, mcpRefs),
          skillTotal: unionTotal(skillItems, skillRefs),
          identifier: def?.slug ?? item.slug,
          version: def?.version ?? item.version,
          hash: item.custom?.agentSystemPromptHash,
          installedAt: item.custom?.installedAt,
        });
      } catch (err) {
        if (!cancelled) {
          setState({
            status: 'error',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [isAgent, item, activeWorkspaceId]);

  // 非智能体：钩子顺序要求仍先走到这里，再提前返回 null
  if (!isAgent) return null;

  const catalogLoading = catalog === null && catalogError === null;
  const pluginSettled =
    activeWorkspaceId === null || pluginTools !== null || pluginToolsError !== null;
  const failure =
    state.status === 'error' ? state.message : catalogError !== null ? catalogError : null;

  if (failure !== null) {
    return (
      <div data-testid="agent-capability-card" className="text-xs text-status-error">
        能力信息加载失败：{failure}
      </div>
    );
  }
  if (state.status === 'loading' || catalogLoading || !pluginSettled) {
    return (
      <div data-testid="agent-capability-card" className="text-xs text-tertiary">
        能力信息加载中…
      </div>
    );
  }
  if (state.status === 'none') return null;
  if (state.status !== 'ready' || catalog === null) return null;

  const tools = pluginTools ?? [];
  const toolGroups = buildToolGroups(catalog, tools, state.toolRefs);
  const knownPluginTools = new Set(tools.map((t) => t.fullName));
  const unknownPluginRefs = state.toolRefs.filter(
    (ref) => ref.startsWith('plugin:') && !knownPluginTools.has(ref),
  ).length;
  const unrecognizedCount = state.toolRefs.filter(
    (ref) => !ref.startsWith('plugin:') && !catalog.allTools.includes(ref),
  ).length;
  const totalToolCount =
    catalog.allTools.length + tools.length + unknownPluginRefs + unrecognizedCount;

  const mcpChips = state.mcpRefs.map((ref) => ({
    ref,
    label: state.mcpNames.get(ref) ?? ref,
  }));
  const skillChips = state.skillRefs.map((ref) => ({
    ref,
    label: state.skillNames.get(ref) ?? ref,
  }));

  const modelDef = state.def !== null && state.providerLabel !== null ? state.def : null;
  const isCustom = item.source === 'custom';
  const techHint = [
    '标识符',
    state.hash ? '提示词哈希' : null,
    state.version ? '版本' : null,
    state.installedAt ? (isCustom ? '上传时间' : '安装时间') : null,
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');

  return (
    <div data-testid="agent-capability-card" className="flex flex-col gap-3.5">
      {/* ── 模型 ── */}
      <section>
        <SectionHead title="模型" />
        {modelDef !== null && state.providerLabel !== null ? (
          <div className="rounded-md border border-subtle bg-surface-2 px-2.5 py-2">
            <div className="flex items-baseline gap-1.5 text-[13px] text-primary">
              <b className="font-semibold">{state.providerLabel}</b>
              <span className="text-tertiary">·</span>
              <span className="font-mono text-xs text-secondary">{modelDef.modelName}</span>
            </div>
            <div className="mt-0.5 flex gap-2 text-xs text-tertiary">
              <span>思维模式</span>
              <span className="text-secondary">{thinkingLabel(modelDef.thinkingJson)}</span>
            </div>
          </div>
        ) : (
          <div className="rounded-md border border-dashed border-subtle px-2.5 py-2">
            <div className="text-[13px] font-medium text-tertiary">未配置</div>
            <div className="mt-0.5 text-xs text-tertiary">启用时选择模型</div>
          </div>
        )}
      </section>

      {/* ── 工具（只列已启用） ── */}
      <section>
        <SectionHead
          title="工具"
          count={`${state.toolRefs.length} / ${totalToolCount}`}
          testId="cap-tool-count"
        />
        <div className="mt-1 flex flex-col gap-2">
          {toolGroups.map((group) => (
            <div key={group.key} data-testid={`cap-tool-group-${group.label}`}>
              <ToolGroupHeader group={group} />
              <div className="mt-1 flex flex-wrap gap-1">
                {group.rows.map((chip) => (
                  <ReadonlyChip key={chip.ref} chip={chip} />
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* ── MCP ── */}
      <section>
        <SectionHead
          title="MCP"
          count={`${state.mcpRefs.length} / ${state.mcpTotal}`}
          testId="cap-mcp-count"
        />
        {mcpChips.length === 0 ? (
          <div className="text-xs text-tertiary">无</div>
        ) : (
          <div className="mt-1 flex flex-wrap gap-1">
            {mcpChips.map((chip) => (
              <ReadonlyChip
                key={chip.ref}
                chip={{ ref: chip.ref, label: chip.label, title: `${chip.label} · ${chip.ref}` }}
              />
            ))}
          </div>
        )}
      </section>

      {/* ── 技能 ── */}
      <section>
        <SectionHead
          title="技能"
          count={`${state.skillRefs.length} / ${state.skillTotal}`}
          testId="cap-skill-count"
        />
        {skillChips.length === 0 ? (
          <div className="text-xs text-tertiary">无</div>
        ) : (
          <div className="mt-1 flex flex-wrap gap-1">
            {skillChips.map((chip) => (
              <ReadonlyChip
                key={chip.ref}
                chip={{ ref: chip.ref, label: chip.label, title: `${chip.label} · ${chip.ref}` }}
              />
            ))}
          </div>
        )}
      </section>

      {/* ── 系统提示词（两行截断 + 展开） ── */}
      <section>
        <div className="flex items-center gap-1">
          <span className="text-xs text-tertiary">系统提示词</span>
          <button
            type="button"
            onClick={() => setPromptExpanded((v) => !v)}
            className="ml-auto inline-flex items-center gap-0.5 text-xs text-accent-600 hover:underline dark:text-accent-300"
          >
            {promptExpanded ? (
              <ChevronDown size={14} strokeWidth={1.75} aria-hidden />
            ) : (
              <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
            )}
            {promptExpanded ? '收起' : '展开'}
          </button>
        </div>
        <p
          data-testid="cap-system-prompt"
          className={
            promptExpanded
              ? 'whitespace-pre-wrap text-[13px] leading-5 text-secondary'
              : 'line-clamp-2 whitespace-pre-wrap text-[13px] leading-5 text-secondary'
          }
        >
          {state.systemPrompt}
        </p>
      </section>

      {/* ── 技术信息（折叠） ── */}
      <section>
        <button
          type="button"
          onClick={() => setTechExpanded((v) => !v)}
          className="flex w-full items-center gap-1 text-left"
        >
          {techExpanded ? (
            <ChevronDown size={14} strokeWidth={1.75} aria-hidden className="text-tertiary" />
          ) : (
            <ChevronRight size={14} strokeWidth={1.75} aria-hidden className="text-tertiary" />
          )}
          <span className="text-xs text-tertiary">技术信息</span>
          <span className="ml-auto text-[11px] text-tertiary">{techHint}</span>
        </button>
        {techExpanded && (
          <div className="mt-1 flex flex-col gap-1">
            <TechRow label="标识符" value={state.identifier} />
            {state.hash && <TechRow label="提示词哈希" value={state.hash} mono />}
            {state.version && <TechRow label="版本" value={state.version} />}
            {state.installedAt && (
              <TechRow
                label={isCustom ? '上传时间' : '安装时间'}
                value={new Date(state.installedAt).toLocaleString('zh-CN')}
              />
            )}
          </div>
        )}
      </section>
    </div>
  );
}
