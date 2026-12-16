// electron/src/main/agent/agent-queries.ts
//
// Agent 域只读查询叶子模块（行映射 + 列表/单条读取）。
//
// 为什么从 crud.ts 下沉（2026-09-30 工具目录派生改造，Task 3）：
//   tools/catalog.ts 改为从注册中心派生后引入 crud → catalog → tools/index 边，
//   与既有的 task-tools/session-tools/team → crud 回边构成循环依赖——
//   catalog 模块体顶层求值时 tools/index 尚未完成初始化，凡 import 链先触
//   index/crud 的模块全部崩（unconditionalModules is not a function）。
//   下沉 tools 域需要的只读查询到本叶子（只依赖 storage/db、llm/provider-presets、./types，
//   以及判定可用性的 ./definition-availability——后者自身只依赖 plugin/registry 与
//   storage/db），tools 域不再反向依赖 crud 的 CUD 服务面，环断开。
//   crud.ts 对这些符号做 re-export——21 个既有调用方（renderer store 经 IPC、
//   init-runtime、preset 等）零改动。
// 断环先例：removeMcpRefsFromAgents 的放置决策（见 crud.ts 对应注释）。

import { getDb } from '../storage/db';
import { parseThinkingConfig, type ThinkingConfig } from '../llm/provider-presets';
import type { AgentDefinition, WorkspaceAgentMember } from './types';
import { agentUnavailableReason } from './definition-availability';

/** agent_definitions 行的弱类型映射（v1.3 schema） */
export interface AgentDefRow {
  id: string;
  name: string;
  slug: string;
  version: string;
  runtime: string;
  system_prompt: string;
  default_tools: string;
  default_mcps: string;
  default_skills: string;
  source: string;
  description: string;
  icon_emoji: string;
  created_at: string;
  model_provider_id: string | null;
  model_name: string;
  task_driven: number;
  thinking_json: string | null;
  denied_tools: string | null;
}

/** workspace_agent_members 行的弱类型映射（v25 schema：无 role/parent/enabled）。
 *  导出供 team.ts 复用——WorkspaceAgentMember 行映射单点维护，防双映射漂移。
 *  v2.2：name/icon_emoji 为 JOIN agent_definitions 的可选展示列（单表 SELECT 路径无此二列）。
 *  成员级模型配置三列与密钥归属列（迁移 097）随 wam.* 带出；定义的模型三列是 JOIN 的别名列
 *  （def_*），rowToMember 据此算生效模型——喂给它的行必须带，列清单见 MEMBER_ROW_SELECT。 */
export interface WorkspaceMemberRow {
  instance_id: string;
  workspace_id: string;
  agent_definition_id: string;
  agent_user_id: string;
  api_key_override: number;
  last_running: number;
  created_at: string;
  /** 成员级模型配置（spec 2026-12-15-member-session-model-override §4；全 NULL = 跟随定义） */
  model_provider_id: string | null;
  model_name: string | null;
  thinking_json: string | null;
  /** 覆盖密钥所属的供应商（spec §5.4）；NULL = 未绑定（存量行定义无模型、迁移回填不到） */
  api_key_override_provider_id: string | null;
  /** 定义当前的模型三列（JOIN agent_definitions 的别名列，见 MEMBER_ROW_SELECT） */
  def_model_provider_id: string | null;
  def_model_name: string;
  def_thinking_json: string | null;
  name?: string;
  icon_emoji?: string;
}

/**
 * rowToMember 输入行的列清单（FROM workspace_agent_members wam JOIN agent_definitions d）。
 * 读成员清单的四处查询（本模块的 listMembers / getMemberByInstanceId、crud.addMember、
 * team.loadMembersByTeam）共用这一份。定义的模型三列必须起别名：wam.* 里已有同名的成员配置
 * 三列（迁移 097），不起别名会被后出现的列静默覆盖成定义的值；漏掉别名列则 rowToMember 抛错。
 */
export const MEMBER_ROW_SELECT = `wam.*, d.name, d.icon_emoji,
       d.model_provider_id AS def_model_provider_id,
       d.model_name AS def_model_name,
       d.thinking_json AS def_thinking_json`;

/**
 * thinking_json 列的共用读法（agent_definitions / workspace_agent_members /
 * session_model_overrides 三层同一口径，spec 2026-12-15-member-session-model-override §5.2）：
 * NULL、坏 JSON、形状不合法一律读回 null（= 跟随模型级），单行坏数据不炸读取点。
 * 只做解析与形状守卫，不做层间继承——哪一层的值由调用方决定。
 * 三层的读取点都从这里取，不要各写一份 try/catch。
 */
export function parseThinkingJsonColumn(text: string | null): ThinkingConfig | null {
  if (text === null) return null;
  try {
    return parseThinkingConfig(JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

/** 将 DB 行（snake_case + JSON 字符串）转换为强类型 AgentDefinition */
export function rowToDef(row: AgentDefRow): AgentDefinition {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    version: row.version,
    runtime: row.runtime as AgentDefinition['runtime'],
    systemPrompt: row.system_prompt,
    defaultTools: JSON.parse(row.default_tools) as AgentDefinition['defaultTools'],
    source: row.source as AgentDefinition['source'],
    description: row.description,
    iconEmoji: row.icon_emoji,
    defaultMcps: JSON.parse(row.default_mcps) as AgentDefinition['defaultMcps'],
    defaultSkills: JSON.parse(row.default_skills) as AgentDefinition['defaultSkills'],
    // v25 定义全局化：workspace_id 列已 DROP（migration v25），映射恒 null。
    // 字段保留是为 renderer 契约（types.d.ts），T12 起 UI 侧清理后可移除。
    workspaceId: null,
    modelProviderId: row.model_provider_id,
    modelName: row.model_name,
    createdAt: row.created_at,
    taskDriven: row.task_driven === 1,
    // v31：坏值容错读回 null（继承模型级），单行坏数据不炸列表（解析单点 parseThinkingJsonColumn）
    thinkingJson: parseThinkingJsonColumn(row.thinking_json),
    // 工作空间维度 v1.1：坏 JSON 容错读回 []（缺列=迁移前旧行，null 默认值覆盖）
    deniedTools: (() => {
      try {
        const parsed = JSON.parse(row.denied_tools ?? '[]') as unknown;
        return Array.isArray(parsed) ? (parsed.filter((x): x is string => typeof x === 'string')) : [];
      } catch {
        return [];
      }
    })(),
  };
}

/**
 * 成员行 → 模型三字段（rowToMember 的模型部分，spec 2026-12-15-member-session-model-override §8）。
 * 规则与解析链 member-model.ts 同口径（契约用例锁两者一致：tests/agent/agent-queries-member-model.test.ts
 * 的「清单上的模型字段与解析链逐值一致」）——清单从一次 JOIN 的行列算，不逐行再查库：
 *   - 成员配置在场 = 供应商与模型名两列都写了；半截行（手工改库的产物）按没有配置处理
 *   - 生效模型 = 成员配置 ?? 定义；定义没有模型（model_provider_id 可空）→ null
 *   - 思维配置取命中那一层；成员层留空 = null，不继承定义的（spec §5.2）
 */
function memberModelFields(
  row: WorkspaceMemberRow,
): Pick<WorkspaceAgentMember, 'modelOverride' | 'effectiveModel'> {
  const modelOverride =
    row.model_provider_id !== null && row.model_name !== null
      ? {
          providerId: row.model_provider_id,
          modelName: row.model_name,
          thinkingJson: parseThinkingJsonColumn(row.thinking_json),
        }
      : null;
  const effectiveModel =
    modelOverride ??
    (row.def_model_provider_id !== null
      ? {
          providerId: row.def_model_provider_id,
          modelName: row.def_model_name,
          thinkingJson: parseThinkingJsonColumn(row.def_thinking_json),
        }
      : null);
  return { modelOverride, effectiveModel };
}

/**
 * 将 DB 行转换为强类型 WorkspaceAgentMember（team.ts / crud.addMember 复用，见 WorkspaceMemberRow
 * 导出说明）。模型三字段与 hasApiKeyOverride 每次读清单时现算、不落库。
 */
export function rowToMember(row: WorkspaceMemberRow): WorkspaceAgentMember {
  // 输入契约：定义的模型三列必须在行上（SELECT 带 MEMBER_ROW_SELECT）。缺了不静默算成「没有生效
  // 模型」——那会让成员在界面上显示「未配置」而看不出原因。
  if (
    row.def_model_provider_id === undefined ||
    row.def_model_name === undefined ||
    row.def_thinking_json === undefined
  ) {
    throw new Error(
      `rowToMember：成员行 ${row.instance_id} 缺定义的模型列（SELECT 须带 MEMBER_ROW_SELECT 的 def_* 别名列）`,
    );
  }
  const { modelOverride, effectiveModel } = memberModelFields(row);
  // 覆盖密钥归属：没有覆盖密钥（标志 0）时恒 null——残留的归属列不冒充「有覆盖密钥」
  const apiKeyOverrideProviderId =
    row.api_key_override === 1 ? row.api_key_override_provider_id : null;
  return {
    instanceId: row.instance_id,
    workspaceId: row.workspace_id,
    agentDefinitionId: row.agent_definition_id,
    agentUserId: row.agent_user_id,
    agentName: row.name ?? row.agent_user_id,
    iconEmoji: row.icon_emoji ?? '',
    // 只对当前生效模型的供应商为真（spec 2026-12-15-member-session-model-override §5.4）：
    // 为别的供应商录的覆盖密钥不生效，归属见 apiKeyOverrideProviderId
    hasApiKeyOverride:
      apiKeyOverrideProviderId !== null && apiKeyOverrideProviderId === effectiveModel?.providerId,
    lastRunning: row.last_running === 1,
    createdAt: row.created_at,
    // 可用性每次现算（spec 2026-12-05-plugin-master-switch-agents §3.2）：非插件定义恒 null
    // 且不触库；插件自带的智能体在所属插件停用的工作空间里为 'plugin_disabled'
    unavailableReason: agentUnavailableReason(row.agent_definition_id, row.workspace_id),
    modelOverride,
    effectiveModel,
    apiKeyOverrideProviderId,
  };
}

/**
 * 列出 agent 定义。v25 定义全局化后 workspaceId 不再过滤结果（列已 DROP）——返回始终是
 * 全部定义。参数是**可用性判定的工作空间上下文**（spec 2026-12-05-plugin-master-switch-agents
 * §3.2，R15）：传了才给每条定义附 `unavailableReason`（插件自带的智能体在该工作空间停用时为
 * 'plugin_disabled'，否则 null）；不传（或传空串）则不判、不附这个键——缺省 = 可用。
 */
export function listAgentDefinitions(workspaceId?: string): AgentDefinition[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM agent_definitions ORDER BY source ASC, created_at DESC')
    .all() as AgentDefRow[];
  return rows.map((row) => {
    const def = rowToDef(row);
    if (!workspaceId) return def;
    return { ...def, unavailableReason: agentUnavailableReason(def.id, workspaceId) };
  });
}

/** 按 id 取单条 agent 定义，不存在返回 null */
export function getAgentDefinition(id: string): AgentDefinition | null {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM agent_definitions WHERE id = ?')
    .get(id) as AgentDefRow | undefined;
  return row ? rowToDef(row) : null;
}

/**
 * 按 instance_id 取单个成员（跨 workspace 查询）。
 * 与 listMembers 的差别：入参是成员主键而非 workspaceId，且带出 agentName/iconEmoji。
 * 消费方：effective-capabilities（批量生效能力查询按 instanceId 定位成员）。
 * 不存在返回 null。
 */
export function getMemberByInstanceId(instanceId: string): WorkspaceAgentMember | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT ${MEMBER_ROW_SELECT} FROM workspace_agent_members wam
       JOIN agent_definitions d ON d.id = wam.agent_definition_id
       WHERE wam.instance_id = ?`,
    )
    .get(instanceId) as WorkspaceMemberRow | undefined;
  return row ? rowToMember(row) : null;
}

/** 列出某 workspace 下所有 agent 成员（v2.2：JOIN definitions 带出 agentName/iconEmoji） */
export function listMembers(workspaceId: string): WorkspaceAgentMember[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT ${MEMBER_ROW_SELECT} FROM workspace_agent_members wam
       JOIN agent_definitions d ON d.id = wam.agent_definition_id
       WHERE wam.workspace_id = ?`,
    )
    .all(workspaceId) as WorkspaceMemberRow[];
  return rows.map(rowToMember);
}

/**
 * 某工作空间下**可用**的成员（插件总闸覆盖插件智能体，设计 2026-12-05-plugin-master-switch-agents
 * §3.3(c)「名单排除」）：listMembers 之后滤掉不可用的——所属插件在本工作空间已停用的插件智能体
 *（成员行上现算的 unavailableReason 非 null；可用带的是 null，缺键按可用算，与载荷「缺省 = 可用」
 * 的契约一致）。次序与 listMembers 相同。
 *
 * 「可用成员」的过滤表达式只此一份（整分支评审修复波）：读成员清单（WorkspaceAgentMember）的
 * 名单排除点——agent 工具 resource_list / list_delegation_targets、委派进站解析、节点查看——都从
 * 这里取，不在调用方各写一遍 `(m.unavailableReason ?? null) === null`。派发快照
 *（buildDispatchSnapshot）在行映射之前按定义 id 现判，是另一条输入；按**单个**成员判用
 * definition-availability 的 memberUnavailableReason，不要拿本函数的结果做 includes 代替。
 */
export function listAvailableMembers(workspaceId: string): WorkspaceAgentMember[] {
  return listMembers(workspaceId).filter((m) => (m.unavailableReason ?? null) === null);
}
