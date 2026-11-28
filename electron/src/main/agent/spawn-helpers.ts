// electron/src/main/agent/spawn-helpers.ts
//
// Agent spawn 共享逻辑：buildDispatchSnapshot + resolveApiKey + buildSpawnOpts。
// 把多个 spawn 站点（agent:addMember / agent:start / restartDefaultAgentInstance /
// start-chain / initTaskDrivenRuntime）共用的 dispatch 快照 + apiKey 解析 +
// opts 构建逻辑集中到一处，保证各路径产出一致的 AGENT_CONFIG（C1 精神延续）。
//
// v1.3 改造要点：
//   - apiKey 解析：override ?? provider key（spawn 前主进程解析，传给子进程）
//   - role 来自 assignment（不再从 def.type 推断）
//   - modelBaseUrl 来自 provider.baseUrl（spawn 前查 model_providers 表）
// v25（Task 10）：subAgents/isLeader 改按 session_members 会话快照计算
//   （取代 v1 parent_instance_id 链查询，spec §4.7）；opts 携带本地身份
//   agentUserId，不再传 Matrix 凭据。Task 15：团队会话 id 字段随团队会话
//   概念退役删除（dispatch 目标会话一律用 executionSessionId）。

import path from 'node:path';
import fs from 'node:fs';
import { loadElectronApis } from '../electron-access';
import {
  dropUnknownToolRefs,
  mergeCapabilities,
  readAllocationLayer,
  readAssignmentDeltas,
} from './capability-merger';
import { collectModuleToolNames } from '../plugin/tool-catalog';
import { ALL_BUILTIN_TOOLS } from './tools/catalog';
import { resolveSkillsDir } from '../paths';
import { resolveBuiltinSkillsDir } from '../skill/zip-uploader';
import {
  buildPluginToolRefs,
  buildPluginSkillRefs,
  filterDisabledPluginMcps,
  filterPluginToolRefsByGrant,
  hasPluginHooks,
} from '../plugin/assembly';
import { getProvider, type ModelProvider } from './provider-crud';
import { getSecret } from '../storage/keychain';
import { getDb } from '../storage/db';
import { logger } from '../logger';
import { getMcpConfig } from '../mcp/host-manager';
import {
  lookupModelLimits,
  lookupReasoningCapability,
  resolveMaxTokensParam,
  type ModelLimits,
} from '../llm/model-catalog';
import {
  getProviderPreset,
  getPresetModel,
  parseThinkingConfig,
  type ReasoningCapability,
  type ThinkingRequest,
  type ThinkingWire,
} from '../llm/provider-presets';
import type { AgentDefinition } from './types';
import type { SubAgentRef, RuntimeSkillRef } from './builtin-tools';
import type { AgentRuntimeOpts } from './runtime-config';

/** buildDispatchSnapshot 的产出：dispatch 注入条件 + subAgents 快照（spec §4.7） */
export interface DispatchSnapshot {
  /** 本实例是否为至少一个「有效成员数 > 1」会话的 leader（dispatch 注入条件） */
  isLeader: boolean;
  /** subAgents：上述会话的成员快照除自己（跨会话并集，按实例与 slug 去重） */
  subAgents: SubAgentRef[];
}

/** 快照查询的扁平行：会话内一个有效成员（含自己）对应一行 */
interface SnapshotRow {
  session_id: string;
  instance_id: string;
  slug: string;
  name: string;
  description: string;
}

/**
 * 会话快照判定（v25 Task 10，spec §4.7）：取代 v1 的 role==='main' +
 * assignment.parent_instance_id 链查询。
 *
 * 语义：
 *   1. dispatch 注入条件 = 「会话有效成员数 > 1 且自己是 is_leader」
 *      （is_leader 为建会时快照列，spec §3.3；单 agent / 快速会话唯一成员
 *      即自己 → 成员数 1 → 不注入）
 *   2. subAgents = 命中会话的成员快照除自己；实例在多个命中会话时取并集，
 *      按 instance_id 去重；同 def 两实例（slug 相同，dispatch:<slug> 工具名
 *      冲突）按 added_at 序先到先得
 *   3. 有效性过滤：JOIN workspace_agent_members + agent_definitions——被移出
 *      workspace 的成员（FK 级联通常已清行，防御历史残留）不计入成员数，
 *      也不进 subAgents
 *   4. 按 sessions.workspace_id 限定本 workspace，跨 ws 会话不串位
 *
 * 快照时点：spawn 时一次性计算并随 AGENT_CONFIG 定型；之后成员变化不影响
 * 已 spawn 的配置（下一次 spawn 才重算）。不按 last_running 过滤——spec §4.6
 * 接待路由对离线目标自动拉起，离线成员可被 dispatch。
 *
 * @param workspaceId 目标 workspace（会话归属过滤）
 * @param instanceId 被判定的成员实例
 */
export function buildDispatchSnapshot(
  workspaceId: string,
  instanceId: string,
): DispatchSnapshot {
  const rows = getDb()
    .prepare(
      `SELECT m.session_id, m.instance_id, d.slug, d.name, d.description
       FROM session_members m
       JOIN sessions s ON s.id = m.session_id
       JOIN workspace_agent_members a ON a.instance_id = m.instance_id
       JOIN agent_definitions d ON d.id = a.agent_definition_id
       WHERE s.workspace_id = ?
         AND m.session_id IN (
           SELECT session_id FROM session_members WHERE instance_id = ? AND is_leader = 1
         )
       ORDER BY m.added_at ASC`,
    )
    .all(workspaceId, instanceId) as SnapshotRow[];

  // 按会话分组：有效成员数 > 1 的 leader 会话才命中
  const bySession = new Map<string, SnapshotRow[]>();
  for (const row of rows) {
    const group = bySession.get(row.session_id);
    if (group) group.push(row);
    else bySession.set(row.session_id, [row]);
  }

  const subAgents: SubAgentRef[] = [];
  const seenInstanceIds = new Set<string>();
  const seenSlugs = new Set<string>();
  let isLeader = false;
  for (const group of bySession.values()) {
    if (group.length <= 1) continue; // 有效成员数 1（仅自己）→ 不算多成员会话
    isLeader = true;
    for (const member of group) {
      if (member.instance_id === instanceId) continue;
      if (seenInstanceIds.has(member.instance_id)) continue;
      if (seenSlugs.has(member.slug)) continue; // dispatch:<slug> 工具名冲突防线
      seenInstanceIds.add(member.instance_id);
      seenSlugs.add(member.slug);
      subAgents.push({
        slug: member.slug,
        assignmentId: member.instance_id,
        name: member.name,
        description: member.description,
      });
    }
  }
  return { isLeader, subAgents };
}

/**
 * 解析 assignment 启动用的 API key：
 * 1. 优先读 keychain 'agent.<instanceId>.api_key_override'
 * 2. fallback 到 'provider.<providerId>.api_key'
 * 3. 都没有则抛错（提示用户检查供应商设置）
 */
export async function resolveApiKey(
  instanceId: string,
  providerId: string,
): Promise<string> {
  const override = await getSecret(`agent.${instanceId}.api_key_override`);
  if (override) return override;
  const providerKey = await getSecret(`provider.${providerId}.api_key`);
  if (!providerKey) {
    throw new Error(`供应商 API key 丢失，请检查设置 → 供应商（providerId=${providerId}）`);
  }
  return providerKey;
}

/**
 * 把 skill slug 列表解析成子进程可用的 RuntimeSkillRef（双源回退）：
 *   1. <userData>/skills/<slug>/SKILL.md 存在 → custom 上传的物化目录，优先用之
 *   2. builtin 根（resolveBuiltinSkillsDir，与 context-expander 同一真相源）存在
 *      → builtin 技能直读 repo/打包资源目录——builtin 技能从不物化进 userData，
 *      无差别映射 userData 会让四册资源创建技能在子进程 register 抛「SKILL.md
 *      不存在」被吞，Layer 1 索引不注入（C1）
 *   3. 两处皆无 → 保留 userData 约定路径（悬空引用语义：register 抛错被吞，
 *      不阻塞 agent 上线）
 */
export function resolveSkillSlugs(slugs: string[]): RuntimeSkillRef[] {
  const skillsDir = resolveSkillsDir();
  const builtinDir = resolveBuiltinSkillsDir();
  return slugs.map((slug) => {
    if (fs.existsSync(path.join(skillsDir, slug, 'SKILL.md'))) {
      return { slug, cachePath: path.join(skillsDir, slug) };
    }
    if (fs.existsSync(path.join(builtinDir, slug, 'SKILL.md'))) {
      return { slug, cachePath: path.join(builtinDir, slug) };
    }
    return { slug, cachePath: path.join(skillsDir, slug) };
  });
}

/** buildSpawnOpts 的入参（v2 Task 10：本地身份形状，无 Matrix 凭据） */
export interface BuildSpawnOptsInput {
  instanceId: string;
  /** agent 本地身份（workspace_agent_members.agent_user_id） */
  agentUserId: string;
  workspaceId: string;
  workspaceDir: string;
  def: AgentDefinition;
  /**
   * v25 过渡态：assignment.role 已随去编排退役；缺省 'standalone'。
   * dispatch 注入不再看 role（v25 Task 10 起按会话快照判定，见 buildDispatchSnapshot）。
   */
  role?: AgentRuntimeOpts['role'];
  /** spawn 前主进程已解析的 LLM API key（override ?? provider key） */
  llmApiKey: string;
}

/**
 * 窗口元数据 resolve 链（spec 2026-09-09-provider-presets §4，单一真相源）：
 * provider_models.context_window（用户覆盖，非 NULL 且 >0）→ 预设模型表
 * （presetKey + modelId 命中）→ 正则目录（platform + 名称匹配）→ null（未知）。
 * 预设表与目录数字不一致时预设优先（spec §4；目录只服务自定义供应商与
 * 拉取的未知模型），与 UI 路径 listProviderModels 的 effectiveWindow 同链，
 * spawn 与 UI placeholder 行为不分叉（终审 I-1）。用户列只覆盖上下文窗口，
 * 输出上限沿用目录（无条目时 0=未知）。
 * 下游消费：buildSpawnOpts 把结果写入 AGENT_CONFIG；RuntimeConfig 0=未知 fail-safe。
 */
export async function resolveModelLimits(
  providerId: string,
  modelId: string,
): Promise<ModelLimits | null> {
  const provider = getProvider(providerId);
  if (!provider) return null;
  const row = getDb()
    .prepare(
      'SELECT context_window FROM provider_models WHERE provider_id = ? AND model_id = ?',
    )
    .get(providerId, modelId) as { context_window: number | null } | undefined;
  const userWindow = row?.context_window;
  const preset = provider.presetKey ? getProviderPreset(provider.presetKey) : null;
  const presetModel = preset?.models.find((m) => m.id === modelId) ?? null;
  const catalog = lookupModelLimits(provider.platform, modelId);
  if (typeof userWindow === 'number' && userWindow > 0) {
    return { contextWindow: userWindow, outputTokens: catalog?.outputTokens ?? 0 };
  }
  // 预设层兜底（终审 I-1）：catalog 缺位/数字过时时供给窗口，否则 miss →
  // 0=未知 → 自动压缩静默失效。预设两数字齐备且经查证，命中即整体采用（spec §4 预设优先）
  if (presetModel) {
    return { contextWindow: presetModel.contextWindow, outputTokens: presetModel.outputTokens };
  }
  return catalog;
}

/**
 * 思维方言解析内核：模型级覆写 → 预设级 → platform 兜底（anthropic→anthropic-budget，
 * openai→effort）。供无 AgentDefinition 的场景（onboarding 方案生成只持
 * providerId+modelId）复用同一条解析链——禁止手拼方言（D1 修复：两端漂移源）。
 */
export function resolveThinkingDialect(
  modelName: string,
  provider: ModelProvider,
): { wire: ThinkingWire; capability: ReasoningCapability } {
  const preset = provider.presetKey ? getProviderPreset(provider.presetKey) : null;
  const presetModel = preset?.models.find((m) => m.id === modelName) ?? null;
  const wire: ThinkingWire =
    presetModel?.thinkingWire ?? preset?.thinkingWire ??
    (provider.platform === 'anthropic' ? 'anthropic-budget' : 'effort');
  const capability =
    presetModel?.reasoning ?? lookupReasoningCapability(provider.platform, modelName);
  return { wire, capability };
}

/**
 * 思维配置 resolve（spec 2026-09-09-provider-presets §4，单点定型）：
 *   生效配置 = agent_definitions.thinking_json → provider_models.thinking_json → auto
 *   能力词汇表 = 预设模型表 → 正则目录 → none
 *   方言 = 模型级覆写 → 预设级 → platform 兜底（anthropic→anthropic-budget，openai→effort）
 * effort 越界在此处钳制回模型 default（warn 单点，请求层不再校验）。
 */
export function resolveThinkingConfig(
  def: AgentDefinition,
  provider: ModelProvider,
): ThinkingRequest {
  const { wire, capability } = resolveThinkingDialect(def.modelName, provider);

  const row = getDb()
    .prepare(
      'SELECT thinking_json FROM provider_models WHERE provider_id = ? AND model_id = ?',
    )
    .get(provider.id, def.modelName) as { thinking_json: string | null } | undefined;
  // DB 列是 JSON 文本：先安全解析再形状守卫（坏 JSON → null → 回退 auto；
  // 同 provider-crud safeParseJson 模式，parseThinkingConfig 只吃已解析对象）
  let modelThinking: unknown = null;
  if (typeof row?.thinking_json === 'string') {
    try {
      modelThinking = JSON.parse(row.thinking_json);
    } catch {
      modelThinking = null;
    }
  }
  const cfg =
    def.thinkingJson ?? parseThinkingConfig(modelThinking) ?? { mode: 'auto' as const, effort: null };

  let effort: string | null = null;
  if (capability.kind === 'effort' && cfg.mode === 'on') {
    effort =
      cfg.effort !== null && capability.values.includes(cfg.effort)
        ? cfg.effort
        : capability.default;
    if (effort !== cfg.effort) {
      logger.warn('thinking effort 越界，回退模型默认档', {
        providerId: provider.id,
        model: def.modelName,
        effort: cfg.effort,
        fallback: effort,
      });
    }
  }
  return { wire, kind: capability.kind, mode: cfg.mode, effort };
}

/**
 * vision 能力 resolve（spec 2026-09-26-image-input-multimodal §3.3/§7，单点定型）：
 *   生效能力 = provider_models.vision（用户覆盖，0/1 双向压过预设）
 *            → PresetModel.vision（presetKey + modelId 命中）
 *            → false
 * provider_models 仅按 (provider_id, model_id) 键控（无 workspace 维度），
 * 与 resolveModelLimits/resolveThinkingConfig 同款查询形态。
 * DB 查询失败降级 preset-only（warn + 永不抛错——vision 是能力提示，
 * 不值得炸 spawn / 成员列表）。
 */
export function resolveVisionCapability(providerId: string, modelId: string): boolean {
  let row: { vision: number | null } | undefined;
  try {
    row = getDb()
      .prepare('SELECT vision FROM provider_models WHERE provider_id = ? AND model_id = ?')
      .get(providerId, modelId) as { vision: number | null } | undefined;
  } catch (err) {
    logger.warn('provider_models vision 查询失败，降级预设表判定', {
      providerId,
      model: modelId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  // 三态（2026-09-26 P0 修复）：1=用户显式开 / 0=用户显式关（双向覆盖预设）/
  // NULL 或无行=未决定 → 预设表。旧行 0 来自列默认而非用户意愿（聚合商标题行
  // 如 zai-org/GLM-5.3 曾被误判显式关），迁移 046 已将其归 NULL。
  if (row?.vision === 1) return true;
  if (row?.vision === 0) return false;
  const provider = getProvider(providerId);
  if (!provider?.presetKey) return false;
  return getPresetModel(provider.presetKey, modelId)?.vision === true;
}

/**
 * 解析派发目标实例的供应商 id（并发上限 spec 2026-11-28 §5.3）：
 * 与 RouterService.resolveTargetVision（router-service.ts）同一条 JOIN，取 d.model_provider_id。
 * 成员行缺失 / 定义未配供应商 → null（闸门按「无法解析 → 不限、不计数」处理）。
 * 闸门模块不得反向 import 本模块（闸门被 provider-crud 依赖，反向引用会结成
 * 闸门→spawn-helpers→provider-crud→闸门 长环），故 dispatch-concurrency-gate 的
 * isBlockedForResume 在闸门内持有同形 JOIN——两处互为镜像，改 JOIN 时两边同改。
 */
export function resolveDispatchProviderId(instanceId: string): string | null {
  const row = getDb()
    .prepare(
      `SELECT d.model_provider_id AS providerId
       FROM workspace_agent_members m
       JOIN agent_definitions d ON m.agent_definition_id = d.id
       WHERE m.instance_id = ?`,
    )
    .get(instanceId) as { providerId: string | null } | undefined;
  return row?.providerId ?? null;
}

/**
 * 构建完整的 AgentRuntimeOpts，供 spawnAgent 使用。
 *
 * v1.3 改造：
 *   1. role 来自 assignment（外部传入）；subAgents 按 main 的 instanceId 查同 ws subs；
 *   2. modelBaseUrl 来自 provider.baseUrl（v1.3 删 def.model.baseUrl）；
 *   3. AGENT_CONFIG 不再带 modelProvider；
 *   4. def.modelProviderId 必须非空（未配置时拒绝 spawn）。
 *
 * P3 Task 1：opts 同时透传 modelPlatform = provider.platform（v24 model_providers.platform 列），
 *   运行时 runChatLoop 据此显式塞给 createLLMProvider，覆盖 baseUrl 启发式。
 * v25 Task 10：subAgents/isLeader 改由 buildDispatchSnapshot 会话快照计算
 *   （取代 v1 role==='main' + parent 链查询，spec §4.7）。
 */
/**
 * 组⑤启停：spawn 时过滤 mcpNames——已注册且 enabled=false 的排除（禁用 MCP
 * 不进 agent 工具面）；未注册名保留（悬空引用语义归 listDanglingMcpRefs，
 * 不在 spawn 层吞掉）。
 */
export function filterEnabledMcps(names: string[]): string[] {
  return names.filter((name) => getMcpConfig(name)?.enabled !== false);
}

export async function buildSpawnOpts(input: BuildSpawnOptsInput): Promise<AgentRuntimeOpts> {
  const {
    instanceId,
    agentUserId,
    workspaceId,
    workspaceDir,
    def,
    llmApiKey,
    role = 'standalone',
  } = input;

  // 校验 def 已配置 provider
  if (!def.modelProviderId) {
    throw new Error(
      `agent 定义「${def.name}」未配置 modelProviderId，请到 Agent 库配置`,
    );
  }

  // 取 provider（baseUrl 供 REST 调用与启发式回退；platform 显式透传给 runtime）
  const provider = getProvider(def.modelProviderId);
  if (!provider) {
    throw new Error(`供应商不存在: ${def.modelProviderId}`);
  }

  // 窗口元数据（spec 2026-09-09 §2.3）：resolve 链单点解析，随 AGENT_CONFIG 定型
  const limits = await resolveModelLimits(def.modelProviderId, def.modelName);

  // 思维配置（spec §4）：同 resolve 链单点解析，随 AGENT_CONFIG 定型
  const thinking = resolveThinkingConfig(def, provider);

  // vision 能力（spec 2026-09-26 §7）：spawn 时快照进 AGENT_CONFIG——运行时
  // 单一真相源（防换模型竞态，§8）
  const vision = resolveVisionCapability(provider.id, def.modelName);

  // 会话快照：dispatch 注入条件 + subAgents（spec §4.7；spawn 时点定型）
  const { isLeader, subAgents } = buildDispatchSnapshot(workspaceId, instanceId);

  // 合并三层能力（Layer 1 def 默认 ∪ Layer 2 workspace allocation ∪/- Layer 3 per-assignment delta）
  // v1.6 修复：merged.tools 必须注入 opts.allowedTools。v1.5 此处丢弃 merged.tools，
  // 导致 RuntimeConfig.allowedTools 永远 undefined、permission.ts 全放行——所有 agent
  // 实际能用全部 24 个工具，与 def.defaultTools 配置完全无关（严重安全 bug）。
  const allocation = readAllocationLayer(workspaceId);
  const deltas = readAssignmentDeltas(instanceId);
  let merged = mergeCapabilities(def, allocation, deltas);
  // D3-A 闭合工具恒注入（2026-11-19）：submit_task / fail_task / request_human
  //（含 complete_task 废弃别名）是任务生命周期的平台语义——agent 定义 / 镜像
  // 快照缺这几个工具时（实测 T-034：镜像 Momo 工具集缺失），执行中的任务
  // 无法提交 → 委派链上报 done → 发起方兜底 completed，两段式验收永不发生。
  // 注入进 allowedTools 域（ALL_BUILTIN_TOOLS 已含；无任务时调用由工具侧人话拒绝）
  merged = {
    ...merged,
    tools: [
      ...new Set([...merged.tools, 'submit_task', 'fail_task', 'request_human', 'complete_task']),
    ],
  };
  // spec 2026-11-03 §6.3：失效 ref 过滤（插件工具全名 + 内置全集为已知域）。
  // 必须先于 return 计算——allowedTools 是权限白名单，未知名永远匹配不上，
  // 留着只会让「引用了已下线工具」静默失效；过滤 + warn 让存量 agent 可自查。
  const allPluginRefs = buildPluginToolRefs(workspaceId);
  // 2026-11-19 口径统一：known 域与装配授权过滤共用一次模块实例化（单一真相源
  // ——插件工具名来自 getDefs().name，≠ 文件名；map 缺项=坏模块，装配侧回退 basename）
  const moduleToolNames = collectModuleToolNames(workspaceId);
  const knownToolNames = new Set<string>(ALL_BUILTIN_TOOLS);
  for (const { pluginId, names } of moduleToolNames.values()) {
    for (const name of names) knownToolNames.add(`plugin:${pluginId}/${name}`);
  }
  // 只留 plugin: 前缀条目（merged.tools 含内置名——对 loader 匹配域无意义）
  const pluginGrantSet = [...new Set([...merged.tools, ...(deltas.addedPluginTools ?? [])])].filter(
    (r) => r.startsWith('plugin:'),
  );
  const filteredTools = dropUnknownToolRefs(merged.tools, knownToolNames);
  if (filteredTools.dropped.length > 0) {
    logger.warn('能力引用了不存在或已下线的工具，已过滤', {
      instanceId,
      dropped: filteredTools.dropped,
    });
  }
  // 插件 skill 池（启用插件）与授权 slug 集合（spec §6：∩ merged.skills）
  const pluginSkillRefs = buildPluginSkillRefs(workspaceId);
  const pluginSkillSlugs = new Set(pluginSkillRefs.map((r) => r.slug));

  return {
    instanceId,
    workspaceId,
    workspaceDir,
    agentAssignmentId: instanceId,
    agentUserId,
    systemPrompt: def.systemPrompt,
    // P3 Task 1：modelPlatform 由 provider.platform 显式透传（v24 model_providers 列）。
    // runtime-entry runChatLoop 把此字段原样塞给 createLLMProvider 的 model.provider；
    // 非 anthropic.com 域名的 Anthropic 兼容供应商不再被 baseUrl 启发式误判为 openai。
    modelName: def.modelName,
    modelBaseUrl: provider.baseUrl,
    modelPlatform: provider.platform,
    llmApiKey,
    role,
    subAgents,
    // v1.6 修复：allowedTools 来自三层合并后的 merged.tools（非 undefined）
    // spec 2026-11-03 §6.3：再滤失效 ref（未知名永远匹配不上白名单，过滤即显式化）
    allowedTools: filteredTools.kept,
    // agent 级工具门控：三层合并终态（def 级基线 ∪ 成员 removed − 成员 added，
    // capability-merger 第 4 输出——builtin 只读对象经成员 deltas 管理的唯一通道）
    deniedTools: merged.deniedTools,
    skills: [
      // 非插件 slug 走 userData 目录约定；插件 slug 只经三层合并进入（spec §6）
      ...resolveSkillSlugs(merged.skills.filter((s) => !pluginSkillSlugs.has(s))),
      // 插件 skills：零复制 refs 直指插件目录，∩ merged.skills（授权门）
      ...pluginSkillRefs.filter((r) => merged.skills.includes(r.slug)),
    ],
    // 组⑤启停：禁用的 MCP 不进 agent 工具面；再滤禁用插件的贡献名（P2）
    mcpNames: filterDisabledPluginMcps(filterEnabledMcps(merged.mcps), workspaceId),
  // 插件工具装配快照（spec §6 白名单 + 2026-11-04 def 声明纳入）：授权集 =
    // merged.tools（def 声明 ∪ ws allocation ± 成员 tools deltas，与 MCP/Skill
    // 「定义声明是合法授权通道」语义对齐）∪ 成员插件勾选，再剔黑名单
    // （deniedTools 终态——黑名单优先保守语义）；spawn 时定型。
    // 2026-11-19：匹配键=模块工具名（moduleToolNames）；授权集随配置下发
    // （grantedPluginTools），子进程 loader 对单文件多工具模块逐工具收口
    pluginTools: filterPluginToolRefsByGrant(
      allPluginRefs,
      pluginGrantSet,
      merged.deniedTools,
      moduleToolNames,
    ),
    grantedPluginTools: pluginGrantSet.length > 0 ? pluginGrantSet : undefined,
    // 插件 hooks 存在标志（P3 spec §5.2）：无 hook 的 workspace 子进程零往返短路
    pluginHooks: hasPluginHooks(workspaceId),
    isLeader,
    // v1.4 嵌套：传 bot 展示信息，子 agent start chunk 据此填充 chip 头部
    botName: def.name,
    botAvatar: def.iconEmoji,
    // 窗口元数据（null→0=未知）：子进程 auto 阈值压缩的依据，未知则 fail-safe 跳过
    contextWindow: limits?.contextWindow ?? 0,
    outputTokens: limits?.outputTokens ?? 0,
    // B1（结果完整性 review 2026-09-24）：OpenAI 输出上限参数名单点解析——
    // 官方 reasoning 模型（gpt-5/o 系）+ 官方端点 → max_completion_tokens
    modelMaxTokensParam: resolveMaxTokensParam(provider.platform, def.modelName, provider.baseUrl),
    // 思维配置（spawn 时快照；mode=auto 请求层不发参数）
    thinking,
    // vision 能力（spawn 时快照；运行时剥图/降级注入的唯一判定位）
    vision,
    // 子进程落盘基准（apply_patch 备份等）：主进程在此单点解析 userData 绝对
    // 路径定型——子进程无 electron API。本模块仅主进程调用，但走 loadElectronApis
    // 惰性取用（顶层 import 会让 12 个无 electron mock 的 buildSpawnOpts 测试
    // 拿到 undefined app；主进程真实调用时 API 齐备）
    userDataDir: loadElectronApis().app?.getPath('userData'),
  };
}
