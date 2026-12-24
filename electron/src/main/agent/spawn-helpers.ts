// electron/src/main/agent/spawn-helpers.ts
//
// Agent spawn 共享逻辑：buildDispatchSnapshot + resolveApiKey + buildSpawnOpts。
// 把多个 spawn 站点（agent:addMember / agent:start / start-chain /
// initTaskDrivenRuntime）共用的 dispatch 快照 + apiKey 解析 +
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
// 插件总闸（2026-12-05-plugin-master-switch-agents §3.3(c)）：所属插件在本工作空间
//   已停用的插件智能体不进派发快照——不在 subAgents 里，也不计入「有效成员数 > 1」。

import path from 'node:path';
import fs from 'node:fs';
import { loadElectronApis } from '../electron-access';
import {
  dropUnknownToolRefs,
  mergeCapabilities,
  readAllocationLayer,
  readAssignmentDeltas,
  union,
} from './capability-merger';
// 团队附加能力层（2026-12-01 团队作用域设计 §5.1）：buildSpawnOpts 按 teamId 并入
import { listTeamCapabilities } from './team-capabilities';
import { collectModuleToolNames } from '../plugin/tool-catalog';
import { ALL_BUILTIN_TOOLS } from './tools/catalog';
// 协作机制工具名单（恒注入名单单点：spawn-helpers 恒注入、runtime-entry 启动剔除、
// 能力合并层剔除共用一份——唯一真相源在工具目录的叶子模块）
import { MECHANISM_TOOL_NAMES } from './tools/catalog-entry';
// 打开外部应用申请工具名（2026-12-24 设计 §5.4 / OE-R10）：恒注入启动白名单——
// 从协议叶子 import（不 import tools/index，避免与工具模块成环）
import { REQUEST_OPEN_EXTERNAL_TOOL_NAME } from '../sandbox/open-external-protocol';
import { resolveSkillsDir } from '../paths';
import { resolveBuiltinSkillsDir } from '../skill/zip-uploader';
import {
  buildPluginToolRefs,
  buildPluginSkillRefs,
  filterDisabledPluginMcps,
  filterPluginToolRefsByGrant,
  hasPluginHooks,
} from '../plugin/assembly';
import {
  getProvider,
  resolveStreamIdleTimeoutMsOverride,
  type ModelProvider,
} from './provider-crud';
// 拉起总闸（2026-12-05 插件总闸覆盖插件智能体）：插件自带的智能体在所属插件停用的
// 工作空间里装配不出 AGENT_CONFIG——叶子模块，只依赖 plugin/registry 与 storage/db。
// 同一模块的 agentUnavailableReason 给派发快照做名单排除（§3.3(c)）：可用性判定只此一个入口
import { agentUnavailableReason, assertAgentDefAvailable } from './definition-availability';
import { ModelNotConfiguredError } from './model-not-configured-error';
import { getSecret } from '../storage/keychain';
import { getDb, tableExists } from '../storage/db';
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

/** 快照查询的扁平行：会话内一个成员（含自己）对应一行 */
interface SnapshotRow {
  session_id: string;
  instance_id: string;
  agent_definition_id: string;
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
 *   4. 名单排除（2026-12-05 插件总闸设计 §3.3(c)）：所属插件在本工作空间已停用的
 *      插件智能体同样不计入成员数、不进 subAgents——取回后、分组之前经
 *      definition-availability 的 agentUnavailableReason 滤掉（判定的唯一入口；
 *      不在 SQL 里另写一份启停 JOIN）。只剩队长的会话 isLeader=false，不注入
 *      派发工具；滤掉的那个也不占 dispatch:<slug> 的名字
 *   5. 按 sessions.workspace_id 限定本 workspace，跨 ws 会话不串位
 *   6. 按 sessions.team_id 限定作用域（2026-12-01 团队作用域设计 §5.2）：
 *      teamId=null 只看无团会话；否则只看挂该团的会话——派发注入条件与
 *      subAgents 随运行时作用域收窄，跨作用域不串位
 *
 * 快照时点：spawn 时一次性计算并随 AGENT_CONFIG 定型；之后成员变化不影响
 * 已 spawn 的配置（下一次 spawn 才重算）。不按 last_running 过滤——spec §4.6
 * 接待路由对离线目标自动拉起，离线成员可被 dispatch。
 *
 * @param workspaceId 目标 workspace（会话归属过滤；也是可用性判定的工作空间）
 * @param instanceId 被判定的成员实例
 * @param teamId 运行时作用域的团队归属（null = 基础作用域，只看无团会话）
 */
export function buildDispatchSnapshot(
  workspaceId: string,
  instanceId: string,
  teamId: string | null = null,
): DispatchSnapshot {
  // 团队过滤拼进 SQL：teamId=null → IS NULL（命中无团会话），否则等值过滤。
  // 参数顺序固定在 WHERE 末尾（workspaceId → instanceId → [teamId]）
  const sql = `SELECT m.session_id, m.instance_id, a.agent_definition_id, d.slug, d.name, d.description
       FROM session_members m
       JOIN sessions s ON s.id = m.session_id
       JOIN workspace_agent_members a ON a.instance_id = m.instance_id
       JOIN agent_definitions d ON d.id = a.agent_definition_id
       WHERE s.workspace_id = ?
         AND m.session_id IN (
           SELECT session_id FROM session_members WHERE instance_id = ? AND is_leader = 1
         )
         ${teamId === null ? 'AND s.team_id IS NULL' : 'AND s.team_id = ?'}
       ORDER BY m.added_at ASC`;
  const allRows = (
    teamId === null
      ? getDb().prepare(sql).all(workspaceId, instanceId)
      : getDb().prepare(sql).all(workspaceId, instanceId, teamId)
  ) as SnapshotRow[];
  // 名单排除（§3.3(c)）：取回后、分组之前滤掉不可用的成员——过滤后的行才参与
  // 「有效成员数 > 1」与 subAgents 的去重。非插件定义不触库；插件定义每次现读启停表
  const rows = allRows.filter(
    (row) => agentUnavailableReason(row.agent_definition_id, workspaceId) === null,
  );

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
 * 成员的覆盖密钥绑定在哪个供应商上（spec 2026-12-15-member-session-model-override §5.4）。
 * 读成员行两列：标志位 0（没有覆盖密钥）时归属恒 null——残留的归属列不冒充「有覆盖密钥」。
 * 成员表不存在（没跑迁移的库）/ 成员行不存在 → null（没有绑定可言）。判定口径同 tableExists：
 * 只有 sqlite_master 明确说没有这张表才静默，真实读库故障照常向上抛。
 */
function apiKeyOverrideBinding(instanceId: string): { hasOverride: boolean; providerId: string | null } {
  if (!tableExists('workspace_agent_members')) return { hasOverride: false, providerId: null };
  const row = getDb()
    .prepare(
      `SELECT api_key_override, api_key_override_provider_id
         FROM workspace_agent_members WHERE instance_id = ?`,
    )
    .get(instanceId) as
    | { api_key_override: number; api_key_override_provider_id: string | null }
    | undefined;
  if (!row || row.api_key_override !== 1) return { hasOverride: false, providerId: null };
  return { hasOverride: true, providerId: row.api_key_override_provider_id };
}

/**
 * 解析 assignment 启动用的 API key。调用方传的 providerId 必须是**实际使用的供应商**
 *（spec 2026-12-15-member-session-model-override §5.4）：
 * 1. 成员的覆盖密钥（keychain 'agent.<instanceId>.api_key_override'）——绑定「成员 + 供应商」：
 *    仅当成员行的归属 === providerId 才用。成员配置 / 会话临时模型换到别的供应商时，
 *    为原供应商录的密钥不会发给新供应商的端点。
 * 2. 否则 fallback 到 'provider.<providerId>.api_key'
 * 3. 都没有则抛错（提示用户检查供应商设置）
 * 存量未回填的行（标志 1、归属 NULL：定义没有模型、迁移回填不到）按不生效处理并留一行日志。
 *
 * 调用方一律传**实际使用的供应商**（经解析链 agent/member-model 得出）：拉起链三处
 * （member-runtime-opts / init-runtime / ipc.handlers 的 agent:start）、buildTurnModelOverride、
 * 后台调用（memory/extraction 的记忆提取与压缩摘要、im/session-naming 的会话命名）。
 * 唯二例外：ipc.handlers 的 agent:addMember / agent:enablePreset 传定义的供应商——成员刚
 * 建立，必然还没有成员配置，定义的供应商就是实际供应商。
 */
export async function resolveApiKey(
  instanceId: string,
  providerId: string,
): Promise<string> {
  const binding = apiKeyOverrideBinding(instanceId);
  if (binding.hasOverride && binding.providerId === null) {
    logger.warn('成员的覆盖密钥未绑定供应商，不生效（存量行的定义没有模型、迁移未回填）', {
      instanceId,
      providerId,
    });
  }
  if (binding.hasOverride && binding.providerId === providerId) {
    const override = await getSecret(`agent.${instanceId}.api_key_override`);
    if (override) return override;
  }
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
  /**
   * 运行时作用域的团队归属（2026-12-01 团队作用域设计 §5.1）：传入时叠加团队
   * 附加能力层（最后的并集，成员 removed 不否决）并把 dispatch 快照收窄到挂团
   * 会话。缺省 / null = 基础作用域。
   */
  teamId?: string | null;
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

// 派发目标的供应商解析（原 resolveDispatchProviderId）已移至 RouterService.routeDispatch——经解析链认会话临时模型。

/**
 * 组⑤启停：spawn 时过滤 mcpNames——已注册且 enabled=false 的排除（禁用 MCP
 * 不进 agent 工具面）；未注册名保留（悬空引用语义归 listDanglingMcpRefs，
 * 不在 spawn 层吞掉）。
 */
export function filterEnabledMcps(names: string[]): string[] {
  return names.filter((name) => getMcpConfig(name)?.enabled !== false);
}

/**
 * 构建完整的 AgentRuntimeOpts，供 spawnAgent 使用。
 *
 * 入参 def 须是**有效定义**（spec 2026-12-15-member-session-model-override §5.3）：
 * 拉起链已把成员配置压在定义的模型三字段上（applyMemberModel 的产出），本函数不再读
 * 成员配置。直接传定义本身只适用于刚建立的成员（agent:addMember / agent:enablePreset
 * ——成员刚建立，必然还没有成员配置）。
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
 *
 * 拉起总闸（2026-12-05 插件总闸覆盖插件智能体）：所属插件在本工作空间已停用的
 * 插件智能体，本函数首行就抛 AgentUnavailableError——装配不出 AGENT_CONFIG，后面
 * 的读取与校验一概不做。手动启动 / 开机恢复 / 消息与任务懒拉起 / 配置变更重配置
 * 都经本函数取 opts，闸只设这一处。
 */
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

  // 拉起总闸：放在首行、先于其余校验——用户看到的是「所属插件已停用」这个真实原因，
  // 不是缺 provider 之类的次生错误
  assertAgentDefAvailable(def.id, workspaceId, def.name);

  // 校验 def 已配置 provider。类型化错误（ModelNotConfiguredError）：接待路由的失败气泡按它
  // 换标题——「未配置模型」不再说成「模型服务不可用」（真机验收 D2 的修复，2026-12-18）；message 不变
  if (!def.modelProviderId) {
    throw new ModelNotConfiguredError(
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

  // 流空闲超时（spec 2026-12-14 §5.1）：主进程单点解析（0=不限制，30–3600s→毫秒，null/脏值→undefined 回落 600s）
  const streamIdleTimeoutMs = resolveStreamIdleTimeoutMsOverride(provider.streamIdleTimeoutSec);

  // 会话快照：dispatch 注入条件 + subAgents（spec §4.7；spawn 时点定型）。
  // 团队作用域（2026-12-01 设计 §5.2）：快照按会话团队归属过滤——缺省 null
  // 只看无团会话，基础作用域行为与既有完全一致
  const { isLeader, subAgents } = buildDispatchSnapshot(workspaceId, instanceId, input.teamId ?? null);

  // 合并三层能力（Layer 1 def 默认 ∪ Layer 2 workspace allocation ∪/- Layer 3 per-assignment delta）
  // v1.6 修复：merged.tools 必须注入 opts.allowedTools。v1.5 此处丢弃 merged.tools，
  // 导致 RuntimeConfig.allowedTools 永远 undefined、permission.ts 全放行——所有 agent
  // 实际能用全部 24 个工具，与 def.defaultTools 配置完全无关（严重安全 bug）。
  const allocation = readAllocationLayer(workspaceId);
  const deltas = readAssignmentDeltas(instanceId);
  let merged = mergeCapabilities(def, allocation, deltas);
  // 团队附加能力层（2026-12-01 团队作用域设计 §5.1 / D1）：团队层是最后的并集，
  // 成员 removed 不否决团队层——团队挂的技能 / MCP 对从该团队建立的会话恒生效。
  // 团队挂的引用已下线时由既有失效过滤路径自然丢弃。
  if (input.teamId) {
    const teamCaps = listTeamCapabilities(input.teamId);
    merged = {
      ...merged,
      mcps: union(merged.mcps, teamCaps.mcps),
      skills: union(merged.skills, teamCaps.skills),
    };
  }
  // 协作机制工具恒注入（注入即授权，2026-11-29 设计 §5.3 / D2）：五个机制工具
  //（submit_task / fail_task / request_human / complete_task / request_adjudication）
  // 是任务生命周期的平台语义——agent 定义 / 镜像快照缺这几个工具时（实测 T-034：
  // 镜像 Momo 工具集缺失），执行中的任务无法提交 / 求助 → 委派链上报断头。
  // 名单单点读 MECHANISM_TOOL_NAMES（工具目录叶子模块 tools/catalog-entry.ts）。
  // 注入进 allowedTools 域（ALL_BUILTIN_TOOLS 已含；无任务时调用由工具侧人话拒绝）。
  // 与 2026-11-29 起生效的可见面规则的关系：恒注入只保证「执行期授权」放行，
  // 模型每一轮看到的机制工具由 runtime-entry runChatLoop 按当时角色决定（启动
  // 可见面里没有它们）——权限面与可见面分离，变的只是可见面。
  merged = {
    ...merged,
    tools: [...new Set([...merged.tools, ...MECHANISM_TOOL_NAMES])],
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
    // 有效定义的供应商（主进程侧元数据，子进程不消费）：池内重配置钉住底座模型时靠它。
    // 取已解析出的 provider 的 id（不另读定义的模型字段——直读锁的命中数不变）
    modelProviderId: provider.id,
    modelBaseUrl: provider.baseUrl,
    modelPlatform: provider.platform,
    llmApiKey,
    role,
    subAgents,
    // v1.6 修复：allowedTools 来自三层合并后的 merged.tools（非 undefined）
    // spec 2026-11-03 §6.3：再滤失效 ref（未知名永远匹配不上白名单，过滤即显式化）
    // 打开外部应用申请工具（2026-12-24 设计 §5.4 / OE-R10）：不在工具目录全集里，
    // 注入排在失效引用过滤之后（否则每次 spawn 都被当未知引用丢掉并打 warn）；
    // 仅 darwin 恒注入，对所有角色恒授权
    allowedTools: [
      ...filteredTools.kept,
      ...(process.platform === 'darwin' ? [REQUEST_OPEN_EXTERNAL_TOOL_NAME] : []),
    ],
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
    // 运行时作用域的团队归属（2026-12-01 团队作用域设计）：undefined → null 定型
    // （AGENT_CONFIG 恒携带该字段，缺省语义 = 基础作用域）
    teamId: input.teamId ?? null,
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
    // 流空闲超时覆盖（spec 2026-12-14 §5.1）：仅覆盖值（含 0）时挂键，缺省不附多余字段以保旧 wire 形态
    ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
  };
}
