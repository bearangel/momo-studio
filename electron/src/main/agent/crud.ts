// electron/src/main/agent/crud.ts
//
// Agent 定义与 workspace 分配的持久化层。
//
// v1.3 重构（migration v12）：definition 不再含 type/parent/model 字段（移到 assignment 或
// model_providers 引用）；assignment 加 role/parent_instance_id/has_api_key_override。
// agent_definitions 用 INSERT OR REPLACE 实现 upsert（以 id 为主键）。

import { randomBytes, randomUUID } from 'node:crypto';
import { getDb } from '../storage/db';
import { setSecret, deleteSecret } from '../storage/keychain';
import { logger } from '../logger';
import { isAgentRunning } from './runtime-status';
import { reconfigureMemberRuntime, stopAgentRuntime } from './runtime-registry';
import { SAFE_MINIMUM_TOOLS } from './tools/catalog';
import { getGlobalSettings } from '../settings/crud';
import { getProvider } from './provider-crud';
// 密钥覆盖绑定供应商（spec 2026-12-15-member-session-model-override §5.4）：addMember 取成员当时的
// 生效供应商。member-model 是叶子，传递依赖不含本模块（不反向依赖 crud），此处引入不构成环。
import { resolveMemberModel } from './member-model';
import { parseThinkingConfig, type ThinkingConfig } from '../llm/provider-presets';
import type { AgentDefinition, WorkspaceAgentMember, ToolRef, McpRef, SkillRef } from './types';
import {
  rowToMember,
  getAgentDefinition,
  listAgentDefinitions,
  MEMBER_ROW_SELECT,
  type WorkspaceMemberRow,
} from './agent-queries';

// 只读查询已下沉到 agent-queries.ts（Task 3 断环：tools 目录派生后 catalog → index
// 与 tools 模块 → crud 的回边构成循环依赖，详见 agent-queries.ts 头注）。
// 此处 re-export 保持既有导出面——21 个调用方零改动。
export { rowToMember, getAgentDefinition, listAgentDefinitions, listMembers } from './agent-queries';
export type { WorkspaceMemberRow } from './agent-queries';

/** 规范化 slug：小写、连续非字母数字折叠为单短横线、去首尾短横线 */
function slugify(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** 6 字符随机后缀（base64url 字母表），保证同名 agent 重复分配不撞身份 */
function randomSuffix(): string {
  return randomBytes(4).toString('base64url').slice(0, 6);
}

/**
 * thinkingJson 写通道源头校验（终审 I-2）：形状非法即抛错，不让坏值落库。
 * 读侧 parseThinkingConfig 只会静默治愈为 null（UI 显示「跟随」，坏值被无声
 * 吃掉），与 setProviderModelThinking 的源头拒绝语义对齐。
 */
export function assertThinkingConfigShape(config: ThinkingConfig): void {
  if (parseThinkingConfig(config) === null) {
    throw new Error(
      `thinkingJson 形状非法（须为 { mode: 'auto' | 'off' | 'on', effort: string | null }）: ${JSON.stringify(config)}`,
    );
  }
}

/**
 * v2（Task 10）：生成本地 agent 身份 `agent-<slug>-<6位随机后缀>`。
 * 取代在 Matrix homeserver 上注册 bot 账号——agent_user_id 仅是本地展示/引用键，
 * 不再对应任何远端账号，也因此无需 keychain 凭据。
 */
export function generateAgentUserId(slug: string): string {
  const normalized = slugify(slug) || 'agent';
  return `agent-${normalized}-${randomSuffix()}`;
}

/**
 * v1.6 Task 9：createCustomDef 入参。
 * defaultTools/Mcps/Skills 可选；缺省时分别为 SAFE_MINIMUM_TOOLS / [] / []。
 */
export interface CreateCustomDefInput {
  name: string;
  slug: string;
  /** 可选；缺省 = 空串 */
  description?: string;
  systemPrompt: string;
  /** 可选；缺省 = '🤖' */
  iconEmoji?: string;
  modelProviderId: string;
  modelName: string;
  /** v1.6：默认工具，缺省 = SAFE_MINIMUM_TOOLS（kind='builtin'） */
  defaultTools?: ToolRef[];
  /** v1.6：默认 MCP，缺省 = [] */
  defaultMcps?: McpRef[];
  /** v1.6：默认 Skill，缺省 = [] */
  defaultSkills?: SkillRef[];
  /** v31：agent 级思维模式覆盖；缺省/null=继承模型级 */
  thinkingJson?: ThinkingConfig | null;
  /** 工作空间维度 v1.1：工具禁用模式串，缺省 = [] */
  deniedTools?: string[];
}

/**
 * v1.6 Task 9：创建自定义 agent 定义。
 * 不再 inline 在 ipc.handlers 里，便于单测 + 复用。
 * workspaceId 传 null=global，传字符串=该 workspace 私有。
 *
 * P3 Task 2：会话模型 fallback 消费——若 modelProviderId 缺省（空串），
 * 尝试从 getGlobalSettings().defaultChatModel 兜底（前提：引用的 provider 行仍存在）；
 * 兜底不可用 → 抛「未配置 modelProviderId」错误。仅影响新建路径，存量 def 不动。
 */
/** 工作空间维度 v1.1：deniedTools 形状校验（string[]；模式串字符白名单防注入面） */
function assertDeniedToolsShape(v: unknown): void {
  if (!Array.isArray(v)) throw new Error('deniedTools 须为字符串数组');
  for (const item of v) {
    if (typeof item !== 'string' || item.length === 0 || !/^[a-zA-Z0-9_:\/*-]+$/.test(item)) {
      throw new Error(`deniedTools 含非法模式串: ${String(item)}`);
    }
  }
}

export function createCustomDef(workspaceId: string | null, input: CreateCustomDefInput): AgentDefinition {
  assertDeniedToolsShape(input.deniedTools ?? []);
  // P3 Task 2：会话模型 fallback——仅当 modelProviderId 缺省时消费全局默认；modelName 一并由 default 提供
  let effectiveProviderId = input.modelProviderId?.trim() ?? '';
  let effectiveModelName = input.modelName?.trim() ?? '';
  if (!effectiveProviderId) {
    const defaultRef = getGlobalSettings().defaultChatModel;
    if (defaultRef && getProvider(defaultRef.providerId)) {
      effectiveProviderId = defaultRef.providerId;
      effectiveModelName = defaultRef.modelId;
      logger.info('createCustomDef 消费 defaultChatModel 兜底', {
        slug: input.slug,
        providerId: effectiveProviderId,
        modelId: effectiveModelName,
      });
    } else {
      // ghost provider：defaultChatModel 已设但 provider 行已删——可诊断信号，需 warn 便于排查
      if (defaultRef) {
        logger.warn('defaultChatModel 引用的 provider 不存在，跳过兜底', {
          providerId: defaultRef.providerId,
        });
      }
      throw new Error(
        '未配置 modelProviderId：请在表单选择供应商，或在「设置 → 默认模型」中设置 defaultChatModel',
      );
    }
  }

  // 终审 I-2：坏形状源头拒绝（null=缺省合法，走 ?? null 落库）
  if (input.thinkingJson != null) assertThinkingConfigShape(input.thinkingJson);

  const def: AgentDefinition = {
    id: randomUUID(),
    name: input.name,
    slug: input.slug,
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: input.systemPrompt,
    // 缺省 = SAFE_MINIMUM_TOOLS（kind='builtin'），避免新 agent 在用户未审查情况下拿到 bash 等高危权限
    defaultTools: input.defaultTools ?? SAFE_MINIMUM_TOOLS.map((ref) => ({ kind: 'builtin' as const, ref })),
    defaultMcps: input.defaultMcps ?? [],
    defaultSkills: input.defaultSkills ?? [],
    source: 'custom',
    description: input.description ?? '',
    iconEmoji: input.iconEmoji ?? '🤖',
    workspaceId,
    modelProviderId: effectiveProviderId,
    modelName: effectiveModelName,
    thinkingJson: input.thinkingJson ?? null,
    deniedTools: input.deniedTools ?? [],
  };
  saveAgentDefinition(def);
  logger.info('自定义 Agent 定义已创建', { slug: def.slug, workspaceId });
  return def;
}

/** 行映射与只读查询（AgentDefRow / WorkspaceMemberRow / rowToDef / rowToMember /
 *  listAgentDefinitions / getAgentDefinition / listMembers）已下沉 agent-queries.ts
 *  （Task 3 断环），本文件顶部 re-export 保持既有符号稳定 */

/**
 * 新增或覆盖写入一条 agent 定义（以 id 为唯一键）。
 *  v25 定义全局化：workspace_id 列已退役，不再写入（修复前写死列必炸）。
 *
 *  P2-4（M2.2 Task 4 / M2 D3）：覆盖写入必须用 ON CONFLICT(id) DO UPDATE 真 upsert，
 *  禁止 INSERT OR REPLACE——REPLACE 的冲突消解 = 先 DELETE 旧行再 INSERT，而
 *  workspace_agent_members.agent_definition_id 带 FK ON DELETE CASCADE（migration
 *  v25），DELETE 侧会把引用该 def 的全部成员行静默级联清空（session_members /
 *  leader 团队随 FK 连坐）。M2 验收 D3「同 slug 重装后成员清零」即此根因。
 *  附带修正：真 upsert 不重写 created_at（REPLACE 的 DELETE+INSERT 会重置默认值）。
 */
export function saveAgentDefinition(def: AgentDefinition): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_definitions
      (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
       source, description, icon_emoji, model_provider_id, model_name, task_driven, thinking_json, denied_tools)
     VALUES
      (@id, @name, @slug, @version, @runtime, @system_prompt, @default_tools, @default_mcps, @default_skills,
       @source, @description, @icon_emoji, @model_provider_id, @model_name, @task_driven, @thinking_json, @denied_tools)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       slug = excluded.slug,
       version = excluded.version,
       runtime = excluded.runtime,
       system_prompt = excluded.system_prompt,
       default_tools = excluded.default_tools,
       default_mcps = excluded.default_mcps,
       default_skills = excluded.default_skills,
       source = excluded.source,
       description = excluded.description,
       icon_emoji = excluded.icon_emoji,
       model_provider_id = excluded.model_provider_id,
       model_name = excluded.model_name,
       task_driven = excluded.task_driven,
       thinking_json = excluded.thinking_json,
       denied_tools = excluded.denied_tools`,
  ).run({
    id: def.id,
    name: def.name,
    slug: def.slug,
    version: def.version,
    runtime: def.runtime,
    system_prompt: def.systemPrompt,
    default_tools: JSON.stringify(def.defaultTools),
    default_mcps: JSON.stringify(def.defaultMcps ?? []),
    default_skills: JSON.stringify(def.defaultSkills ?? []),
    source: def.source,
    description: def.description,
    icon_emoji: def.iconEmoji,
    model_provider_id: def.modelProviderId,
    model_name: def.modelName,
    task_driven: 1, // Task 13 起 v1 长存进程双轨已删，恒为 task-driven
    thinking_json: def.thinkingJson != null ? JSON.stringify(def.thinkingJson) : null,
    denied_tools: JSON.stringify(def.deniedTools ?? []),
  });
}

/**
 * removeMember 结果（spec §4.1）：
 *  - `{ ok: true }`：已删除（或本就不存在——幂等）
 *  - `{ ok: false, blockedTeams }`：命中 leader 守卫，blockedTeams 为该成员担任
 *    leader 的团队名列表（供 UI 提示「先换 leader 或解散团队」）
 */
export type RemoveMemberResult = { ok: true } | { ok: false; blockedTeams: string[] };

/**
 * 把某个 agent 定义加入指定 workspace（v25 成员制，spec §4.1）。
 * 同 ws 同 def 唯一（idx_wam_unique）——重复添加 throw（先检友好报错，
 * UNIQUE 索引兜底并发窗口）。
 * apiKeyOverride 非空时同步写 keychain + DB 标志（复用 updateAssignmentApiKey）。
 *
 * 注：brief 接口原文为同步签名，但 keychain setSecret 仅异步实现（keytar），
 * 故为 async——见 task-3-report 偏离记录。
 * apiKeyOverride 绑定到成员**当时的生效供应商**（spec 2026-12-15 §5.4）：刚加入的成员没有成员
 * 配置，即定义此刻在库里的供应商（agent:addMember 处理器回写默认模型之后读，不用处理器早先
 * 取到的旧 def 对象）。定义没有模型时没有可绑定的供应商，updateAssignmentApiKey 拒绝设置。
 */
export async function addMember(
  workspaceId: string,
  agentDefinitionId: string,
  agentUserId: string,
  apiKeyOverride?: string,
): Promise<WorkspaceAgentMember> {
  const db = getDb();
  const dup = db
    .prepare(
      'SELECT instance_id FROM workspace_agent_members WHERE workspace_id = ? AND agent_definition_id = ?',
    )
    .get(workspaceId, agentDefinitionId);
  if (dup) {
    throw new Error(`该 agent 定义已加入 workspace ${workspaceId}，不可重复添加`);
  }

  const instanceId = randomUUID();
  db.prepare(
    `INSERT INTO workspace_agent_members
      (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES (?, ?, ?, ?)`,
  ).run(instanceId, workspaceId, agentDefinitionId, agentUserId);

  if (apiKeyOverride) {
    await updateAssignmentApiKey(
      instanceId,
      apiKeyOverride,
      resolveMemberModel(instanceId)?.providerId ?? null,
    );
  }

  const row = db
    .prepare(
      `SELECT ${MEMBER_ROW_SELECT} FROM workspace_agent_members wam
       JOIN agent_definitions d ON d.id = wam.agent_definition_id
       WHERE wam.instance_id = ?`,
    )
    .get(instanceId) as WorkspaceMemberRow;
  logger.info('Agent 已加入 workspace', {
    workspaceId, agentDefinitionId, agentUserId,
  });
  return rowToMember(row);
}

/**
 * 移除 workspace 成员（spec §4.1 leader 守卫）：
 *  1. 是任一团队的 leader → 拒绝，返回 blockedTeams（团队名列表），零破坏
 *  2. 非 leader → 单事务：置空引用它的 default_agent_instance_id
 *     （该 FK 无 ON DELETE 动作，不先置空则 DELETE 直接 FK 中止）
 *     + 删成员行（session_members / team_members 由 FK ON DELETE CASCADE 级联清理，
 *     已建会话快照的消息不受影响）
 * 幂等：不存在的 instanceId 返回 ok。
 */
export function removeMember(instanceId: string): RemoveMemberResult {
  const db = getDb();

  // leader 守卫（brief 指定 SQL）：teams.leader_instance_id 有 ON DELETE CASCADE，
  // 不拦截的话删成员会连带解散整个团队——必须显式拒绝
  const blockedTeams = db
    .prepare('SELECT t.name FROM teams t WHERE t.leader_instance_id = ?')
    .all(instanceId) as { name: string }[];
  if (blockedTeams.length > 0) {
    logger.warn('移除成员被拒：该 agent 是团队 leader', {
      instanceId,
      blockedTeams: blockedTeams.map((t) => t.name),
    });
    return { ok: false, blockedTeams: blockedTeams.map((t) => t.name) };
  }

  db.transaction(() => {
    db.prepare(
      'UPDATE workspaces SET default_agent_instance_id = NULL WHERE default_agent_instance_id = ?',
    ).run(instanceId);
    db.prepare('DELETE FROM workspace_agent_members WHERE instance_id = ?').run(instanceId);
  })();
  return { ok: true };
}

/**
 * 设置/清除成员的 API key override（覆盖密钥绑定「成员 + 供应商」，spec
 * 2026-12-15-member-session-model-override §5.4）。
 *  - 非空 apiKey：写入 keychain 'agent.<instanceId>.api_key_override' + DB 标志=1 + 归属=providerId。
 *    一个成员同时只有一把：为另一个供应商重设会覆盖前一把。
 *  - null：删除 keychain + DB 标志=0 + 归属=NULL（回退到供应商默认 key）。
 * providerId 是这把密钥属于哪个供应商——设置时必填：没有可绑定的供应商就不落密钥（未绑定的覆盖
 * 密钥按规则不生效，不制造这种半截状态），校验先于任何写入；清除时传 null。
 */
export async function updateAssignmentApiKey(
  instanceId: string,
  apiKey: string | null,
  providerId: string | null,
): Promise<void> {
  const key = `agent.${instanceId}.api_key_override`;
  const db = getDb();
  if (apiKey === null) {
    await deleteSecret(key);
    db.prepare(
      'UPDATE workspace_agent_members SET api_key_override = 0, api_key_override_provider_id = NULL WHERE instance_id = ?',
    ).run(instanceId);
  } else {
    if (!providerId) {
      throw new Error('设置成员的密钥覆盖必须指定它属于哪个供应商（成员没有生效模型时无法绑定）');
    }
    await setSecret(key, apiKey);
    db.prepare(
      'UPDATE workspace_agent_members SET api_key_override = 1, api_key_override_provider_id = ? WHERE instance_id = ?',
    ).run(providerId, instanceId);
  }
}

/** 定义删除/停用的影响面预查（2026-10-10 披露式级联——确认框文案数据源）。
 *  只读零副作用；def 不存在 throw。 */
export interface DefinitionImpact {
  /** 将被移出的成员总数（跨全部工作空间） */
  memberCount: number;
  /** 涉及的工作空间名（去重） */
  workspaceNames: string[];
  /** 将随 FK 级联解散的团队名（该 agent 成员为 leader） */
  ledTeamNames: string[];
  /** 全部成员失效、将变为只读的会话数（消息历史保留） */
  readOnlySessionCount: number;
  /** 将被清空默认 agent 设置的工作空间名 */
  defaultForWorkspaceNames: string[];
}

export function getDefinitionImpact(defId: string): DefinitionImpact {
  const def = getAgentDefinition(defId);
  if (!def) throw new Error(`未找到 agent 定义: ${defId}`);
  const db = getDb();
  const memberRows = db
    .prepare(
      `SELECT wam.instance_id, w.name AS ws_name FROM workspace_agent_members wam
       JOIN workspaces w ON w.id = wam.workspace_id
       WHERE wam.agent_definition_id = ?`,
    )
    .all(defId) as Array<{ instance_id: string; ws_name: string }>;
  const instanceIds = memberRows.map((r) => r.instance_id);
  if (instanceIds.length === 0) {
    return {
      memberCount: 0, workspaceNames: [], ledTeamNames: [],
      readOnlySessionCount: 0, defaultForWorkspaceNames: [],
    };
  }
  const ph = instanceIds.map(() => '?').join(', ');
  const ledTeamNames = (
    db.prepare(`SELECT name FROM teams WHERE leader_instance_id IN (${ph})`).all(...instanceIds) as {
      name: string;
    }[]
  ).map((r) => r.name);
  // 全员失效会话：session 成员全在待删集合（COUNT = 命中数；GROUP BY 组恒非空）；
  // 尚有存活成员的会话不计（继续可用，仅委派面收窄）
  const readOnlySessionCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM (
           SELECT sm.session_id FROM session_members sm GROUP BY sm.session_id
           HAVING COUNT(*) = SUM(CASE WHEN sm.instance_id IN (${ph}) THEN 1 ELSE 0 END)
         )`,
      )
      .get(...instanceIds) as { n: number }
  ).n;
  const defaultForWorkspaceNames = (
    db
      .prepare(`SELECT name FROM workspaces WHERE default_agent_instance_id IN (${ph})`)
      .all(...instanceIds) as { name: string }[]
  ).map((r) => r.name);
  return {
    memberCount: memberRows.length,
    workspaceNames: [...new Set(memberRows.map((r) => r.ws_name))],
    ledTeamNames,
    readOnlySessionCount,
    defaultForWorkspaceNames,
  };
}

/**
 * 级联移除 agent 定义（custom 删除与 builtin 停用共用内核，2026-10-10 披露式级联）：
 *  1. 停止运行中实例（事务外——stopAgentRuntime 异步且含子进程清理）
 *  2. 单事务：置空 default 引用 + 删成员行（session_members / team_members 由 FK
 *     ON DELETE CASCADE 级联清理；成员是团队 leader 时其 teams 行随 FK CASCADE
 *     一并解散——影响面已由前置确认框披露，logger.warn 留痕）+ 删定义行。
 *     事务化修复旧版「半状态后重试永远失败」（keychain 已清/部分成员已删/def 残留）
 *  3. 事务成功后 best-effort 清 keychain override（失败仅留孤儿 key——instanceId
 *     已不存在无引用风险；抛错反而让 UI 误判失败触发重放）
 */
async function cascadeRemoveDefinition(defId: string): Promise<{ stoppedInstanceIds: string[] }> {
  const def = getAgentDefinition(defId);
  if (!def) throw new Error(`未找到 agent 定义: ${defId}`);
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM workspace_agent_members WHERE agent_definition_id = ?')
    .all(defId) as WorkspaceMemberRow[];

  const stopped: string[] = [];
  for (const row of rows) {
    if (isAgentRunning(row.instance_id)) {
      // 用户动作：删除 custom 定义 / 停用 builtin 的级联停止（AL-R21 触发源）——成员级全停
      await stopAgentRuntime({ kind: 'member', instanceId: row.instance_id }, { by: 'user', cause: '定义删除' });
      stopped.push(row.instance_id);
    }
  }

  const instanceIds = rows.map((r) => r.instance_id);
  const withOverride = rows.filter((r) => r.api_key_override === 1).map((r) => r.instance_id);

  if (instanceIds.length > 0) {
    const ph = instanceIds.map(() => '?').join(', ');
    // leader 团队将随 FK 级联解散——留痕（确认框已披露，不阻断）
    const ledTeams = db
      .prepare(`SELECT name FROM teams WHERE leader_instance_id IN (${ph})`)
      .all(...instanceIds) as { name: string }[];
    for (const t of ledTeams) {
      logger.warn('定义删除/停用将解散团队（成员为 leader，FK 级联）', { team: t.name, defId });
    }
    db.transaction(() => {
      db.prepare(
        `UPDATE workspaces SET default_agent_instance_id = NULL WHERE default_agent_instance_id IN (${ph})`,
      ).run(...instanceIds);
      db.prepare('DELETE FROM workspace_agent_members WHERE agent_definition_id = ?').run(defId);
      db.prepare('DELETE FROM agent_definitions WHERE id = ?').run(defId);
    })();
  } else {
    db.prepare('DELETE FROM agent_definitions WHERE id = ?').run(defId);
  }

  for (const instanceId of withOverride) {
    try {
      await deleteSecret(`agent.${instanceId}.api_key_override`);
    } catch (err) {
      logger.warn('keychain override 清理失败（孤儿 key 无引用风险）', { instanceId, err: String(err) });
    }
  }
  logger.info('agent 定义已删除/停用', { defId, source: def.source, stoppedCount: stopped.length });
  return { stoppedInstanceIds: stopped };
}

/** 删除自定义 agent 定义（builtin 不可删——停用走 disablePreset）。级联内核见 cascadeRemoveDefinition。 */
export async function deleteDefinition(defId: string): Promise<{ stoppedInstanceIds: string[] }> {
  const def = getAgentDefinition(defId);
  if (!def) throw new Error(`未找到 agent 定义: ${defId}`);
  if (def.source === 'builtin') throw new Error('builtin agent 不可删除（停用请使用 disablePreset）');
  return cascadeRemoveDefinition(defId);
}

/**
 * 停用预设 agent（2026-10-10）：删 builtin def 行 = 回到「未启用」态；
 * 成员/团队/会话影响与删除 custom 同内核级联，影响面由确认框披露。
 * YAML 定义随应用分发恒在——重新启用走 enablePreset 既有管线（UPDATE 语义）恢复。
 */
export async function disablePreset(defId: string): Promise<{ stoppedInstanceIds: string[] }> {
  const def = getAgentDefinition(defId);
  if (!def) throw new Error(`未找到 agent 定义: ${defId}`);
  if (def.source !== 'builtin') throw new Error(`非 builtin 定义不支持停用: ${defId}`);
  return cascadeRemoveDefinition(defId);
}

/** keychain 引用 key：agent.<instanceId>.llm_api_key（旧版兼容；v1.3 起优先用 api_key_override） */
export function llmApiKeyRef(instanceId: string): string {
  return `agent.${instanceId}.llm_api_key`;
}

/**
 * 更新 agent 定义字段（v1.3 schema：不含 type/parent/model_provider/model_base_url）。
 * v25 定义全局化：workspaceId 入参已退役（列已 DROP，不再持久化）。
 *
 * v1.6：新增可选 defaultTools/defaultMcps/defaultSkills 入参，含则更新，不含保留原值（向后兼容）。
 */
export function updateAgentDefinition(input: {
  id: string;
  name?: string;
  description?: string;
  systemPrompt?: string;
  iconEmoji?: string;
  modelProviderId?: string;
  modelName?: string;
  /** v1.6：默认工具；undefined=不改，传值（含空数组）= 覆盖 */
  defaultTools?: ToolRef[];
  /** v1.6：默认 MCP；undefined=不改，传值（含空数组）= 覆盖 */
  defaultMcps?: McpRef[];
  /** v1.6：默认 Skill；undefined=不改，传值（含空数组）= 覆盖 */
  defaultSkills?: SkillRef[];
  /** v31：思维模式覆盖；undefined=不改，null=清除（继承模型级），传值=覆盖 */
  thinkingJson?: ThinkingConfig | null;
  /** 工作空间维度 v1.1：工具禁用模式串；undefined=不改（含则整体覆盖） */
  deniedTools?: string[];
}): AgentDefinition {
  const existing = getAgentDefinition(input.id);
  if (!existing) throw new Error(`Agent 定义不存在: ${input.id}`);
  // 终审 I-2：坏形状源头拒绝（null=清除合法；undefined=不改不校验）
  if (input.thinkingJson != null) assertThinkingConfigShape(input.thinkingJson);
  if (input.deniedTools !== undefined) assertDeniedToolsShape(input.deniedTools);
  const db = getDb();
  db.prepare(
    `UPDATE agent_definitions SET
       name = ?, description = ?, system_prompt = ?, icon_emoji = ?,
       model_provider_id = ?, model_name = ?,
       default_tools = ?, default_mcps = ?, default_skills = ?, thinking_json = ?, denied_tools = ?
     WHERE id = ?`,
  ).run(
    input.name ?? existing.name,
    input.description ?? existing.description,
    input.systemPrompt ?? existing.systemPrompt,
    input.iconEmoji ?? existing.iconEmoji,
    input.modelProviderId !== undefined ? input.modelProviderId : existing.modelProviderId,
    input.modelName ?? existing.modelName,
    input.defaultTools !== undefined ? JSON.stringify(input.defaultTools) : JSON.stringify(existing.defaultTools),
    input.defaultMcps !== undefined ? JSON.stringify(input.defaultMcps) : JSON.stringify(existing.defaultMcps),
    input.defaultSkills !== undefined ? JSON.stringify(input.defaultSkills) : JSON.stringify(existing.defaultSkills),
    input.thinkingJson !== undefined
      ? input.thinkingJson === null
        ? null
        : JSON.stringify(input.thinkingJson)
      : existing.thinkingJson != null
        ? JSON.stringify(existing.thinkingJson)
        : null,
    input.deniedTools !== undefined ? JSON.stringify(input.deniedTools) : JSON.stringify(existing.deniedTools ?? []),
    input.id,
  );
  return getAgentDefinition(input.id)!;
}

/**
 * P2.2 Task 5 卸载级联：从全部 agent 定义移除指定 MCP 引用，返回被清理的
 * agent 名单。供三个 deleteRegistered 生产断面（resource/ipc.handlers 直删 /
 * mcp/bundle-import bundle 卸载 / resource/hub-install hub 卸载）在删行
 * 成功后调用——放 agent 层而非 deleteRegistered 体内，避免 mcp 层反向
 * import agent/crud 成环（agent 层已经 host-manager 引用 mcp 层）。
 * 失败隔离：单行 update 失败仅 warn 不整体上抛（删行已成功，级联尽力而为，
 * 其余行继续清理）；列表读取失败同样降级返回空数组。
 */
export function removeMcpRefsFromAgents(name: string): string[] {
  let defs: AgentDefinition[];
  try {
    defs = listAgentDefinitions();
  } catch (err) {
    logger.warn('MCP 引用级联清理：agent 定义读取失败，跳过清理', {
      name,
      error: (err as Error).message,
    });
    return [];
  }
  const cleaned: string[] = [];
  for (const d of defs) {
    if (!d.defaultMcps.some((r) => r.ref === name)) continue;
    try {
      updateAgentDefinition({
        id: d.id,
        defaultMcps: d.defaultMcps.filter((r) => r.ref !== name),
      });
      cleaned.push(d.name);
    } catch (err) {
      // 级联失败单行 update 不整体上抛：该行保持原状（悬空留给扫描兜底），其余行继续
      logger.warn('MCP 引用级联清理：单行清理失败，跳过该 agent', {
        name,
        agent: d.name,
        error: (err as Error).message,
      });
    }
  }
  return cleaned;
}

/** 列出某定义的全部成员 instanceId（调用方再按 isAgentRunning 过滤） */
export function listRunningInstanceIdsByDefinition(definitionId: string): string[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT instance_id FROM workspace_agent_members WHERE agent_definition_id = ?')
    .all(definitionId) as { instance_id: string }[];
  return rows.map((r) => r.instance_id);
}

/** 更新实例的 LLM apiKey（旧版：写入 keychain agent.<instanceId>.llm_api_key） */
export async function updateAgentApiKey(instanceId: string, newKey: string): Promise<void> {
  await setSecret(llmApiKeyRef(instanceId), newKey);
}

/** 取某定义当前的「在跑」候选实例清单（在线成员，按 opts 豁免发起者）——只读、
 *  不重配置。`agent:updateDefinition` 用它先取候选清单，再后台发起重配置
 *  （fire-and-forget，D18：IPC 不等握手；返回给 renderer 的候选清单即本函数结果）。 */
export function listReconfigurableInstanceIdsByDefinition(
  definitionId: string,
  opts?: { excludeInstanceId?: string },
): string[] {
  const candidates: string[] = [];
  for (const instanceId of listRunningInstanceIdsByDefinition(definitionId)) {
    if (opts?.excludeInstanceId !== undefined && instanceId === opts.excludeInstanceId) continue;
    if (isAgentRunning(instanceId)) candidates.push(instanceId);
  }
  return candidates;
}

/** 实例清单重配置的结果（T2）：attempted = 已尝试清单（不论成败都计入，
 *  与旧返回语义一致）；failedScopes = 失败的作用域键（运行键，基础作用域 = instanceId） */
export interface ReconfigureInstancesResult {
  attempted: string[];
  failedScopes: string[];
}

/** 对给定实例清单逐个池内重配置（顺序处理；单个失败只 warn、继续其余——失败由
 *  runtime-registry 按作用域留痕并回传，这里跨成员聚合，不中断清单）。
 *  T2：失败清单如实回传（此前「已尝试」掩盖了失败——调用方以为全部成功）。 */
export async function reconfigureInstanceRuntimes(
  instanceIds: readonly string[],
): Promise<ReconfigureInstancesResult> {
  const attempted: string[] = [];
  const failedScopes: string[] = [];
  for (const instanceId of instanceIds) {
    // 配置变更只进 AGENT_CONFIG——池内重配置（2026-12-02 设计 §3.3），
    // 真正的停止只留给成员移除 / 定义删除（cascadeRemoveDefinition）等路径
    const failed = await reconfigureMemberRuntime(instanceId);
    attempted.push(instanceId);
    failedScopes.push(...failed);
  }
  return { attempted, failedScopes };
}

/** 配置变更某定义后，重配置该定义的全部运行中实例（2026-12-02 池内换芯设计
 *  §3.3——定义编辑后的停机语义已退役，改为池内重配置）：
 *  取候选清单（在线成员）后逐个 `reconfigureMemberRuntime`（池内换芯——在跑
 *  回合不受影响、下一轮生效；不再停机、last_running 不动），返回已尝试的实例 id
 *  与失败的作用域键（T2）。
 *  opts.excludeInstanceId：豁免该实例——会话内自改场景发起者正等 op 回包，
 *  由调用方的 callerReconfigureNow 即时重配置并发 'next-turn'。 */
export async function reconfigureRunningInstancesByDefinition(
  definitionId: string,
  opts?: { excludeInstanceId?: string },
): Promise<ReconfigureInstancesResult> {
  return reconfigureInstanceRuntimes(listReconfigurableInstanceIdsByDefinition(definitionId, opts));
}
