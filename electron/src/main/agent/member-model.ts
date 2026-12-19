// electron/src/main/agent/member-model.ts
//
// 模型解析链（spec docs/specs/2026-12-15-member-session-model-override-design.md §5）——
// 「这个成员用哪个模型」的唯一入口。三层：
//   会话临时（session_model_overrides，按会话 + 成员一行）
//     ?? 成员配置（workspace_agent_members 三列，NULL = 跟随定义）
//     ?? 定义（agent_definitions）。
// 所有读取点一律经本模块的函数，不得再手写 `def.modelProviderId ?? …` 或各写一份 SQL。
//
// 思维配置（thinking_json）按层取值（§5.2）：ResolvedModel.thinkingJson 是**命中那一层**的
// 配置；成员 / 会话这层留空 = null，表示跟随模型级（provider_models 里该模型的 thinking →
// auto），不继承定义的——定义的思维配置是给定义的模型调的，换到别的模型上档位可能越界。
// 真正的请求参数由 resolveThinkingConfig 按「有效定义」（applyMemberModel 的产出）解析。
// thinking_json 列的解析走 agent-queries.parseThinkingJsonColumn（三层读取点的共用单点）。
//
// 叶子纪律（源码读取型锁 tests/agent/member-model.test.ts）：只依赖 storage/db、
// llm/model-catalog、agent-queries、provider-crud、spawn-helpers 的 resolve 系列与类型模块；
// 禁止 import 注册表 / 路由 / start-chain。
// 降级策略不在此处：SQL 异常直接向上抛，由调用方各自决定（同 agent-model-ref）。

import { getDb } from '../storage/db';
import { resolveMaxTokensParam } from '../llm/model-catalog';
import { parseThinkingJsonColumn, rowToDef, type AgentDefRow } from './agent-queries';
import {
  DEFAULT_STREAM_IDLE_TIMEOUT_SEC,
  getProvider,
  resolveStreamIdleTimeoutMsOverride,
} from './provider-crud';
import {
  resolveApiKey,
  resolveModelLimits,
  resolveThinkingConfig,
  resolveVisionCapability,
} from './spawn-helpers';
import type { TurnModelOverride } from './runtime-config';
import type { AgentDefinition, MemberModelRef } from './types';

/** 模型来源：会话临时 / 成员配置 / 定义 */
export type ModelSource = 'session' | 'member' | 'definition';

/** 解析结果：带来源标注的模型引用（thinkingJson = 命中那一层的思维配置，null = 该层留空） */
export interface ResolvedModel extends MemberModelRef {
  source: ModelSource;
}

/** workspace_agent_members 的模型三列（成员级配置；全 NULL = 跟随定义） */
interface MemberModelRow {
  model_provider_id: string | null;
  model_name: string | null;
  thinking_json: string | null;
}

/** session_model_overrides 的模型列（两列 NOT NULL） */
interface SessionModelRow {
  model_provider_id: string;
  model_name: string;
  thinking_json: string | null;
}

/** 成员 → 定义的一次 JOIN：成员三列 + 定义的模型三字段 */
interface MemberDefinitionRow extends MemberModelRow {
  def_provider_id: string | null;
  def_model_name: string;
  def_thinking_json: string | null;
}

/**
 * 成员配置是否在场：供应商与模型名两列都写了才算——写入路径恒同时写 / 同时清，
 * 半截行（手工改库的产物）按没有配置处理，继续跟随定义，不产出空模型名。
 */
function memberOverrideOf(row: MemberModelRow | undefined): MemberModelRef | null {
  if (!row || row.model_provider_id === null || row.model_name === null) return null;
  return {
    providerId: row.model_provider_id,
    modelName: row.model_name,
    thinkingJson: parseThinkingJsonColumn(row.thinking_json),
  };
}

/** 成员的有效定义（成员 → 定义 JOIN；成员行或定义行不存在返回 null）。行映射走 agent-queries.rowToDef 单点 */
function definitionOfMember(instanceId: string): AgentDefinition | null {
  const row = getDb()
    .prepare(
      `SELECT d.* FROM workspace_agent_members m
        JOIN agent_definitions d ON d.id = m.agent_definition_id
       WHERE m.instance_id = ?`,
    )
    .get(instanceId) as AgentDefRow | undefined;
  return row ? rowToDef(row) : null;
}

/**
 * 读成员的配置模型（成员行三列）。没有配置（跟随定义）或成员行不存在 → null。
 * 成员留空思维配置时 thinkingJson 为 null——不继承定义的（§5.2）。
 */
export function readMemberModelOverride(instanceId: string): MemberModelRef | null {
  const row = getDb()
    .prepare(
      `SELECT model_provider_id, model_name, thinking_json
         FROM workspace_agent_members WHERE instance_id = ?`,
    )
    .get(instanceId) as MemberModelRow | undefined;
  return memberOverrideOf(row);
}

/**
 * 成员的配置模型：成员配置 ?? 定义。两处都没有模型（定义的 model_provider_id 为空）
 * 或成员行不存在 → null。
 */
export function resolveMemberModel(instanceId: string): ResolvedModel | null {
  const row = getDb()
    .prepare(
      `SELECT m.model_provider_id, m.model_name, m.thinking_json,
              d.model_provider_id AS def_provider_id,
              d.model_name AS def_model_name,
              d.thinking_json AS def_thinking_json
         FROM workspace_agent_members m
         JOIN agent_definitions d ON d.id = m.agent_definition_id
        WHERE m.instance_id = ?`,
    )
    .get(instanceId) as MemberDefinitionRow | undefined;
  if (!row) return null;
  const override = memberOverrideOf(row);
  if (override) return { source: 'member', ...override };
  if (row.def_provider_id === null) return null;
  return {
    source: 'definition',
    providerId: row.def_provider_id,
    modelName: row.def_model_name,
    thinkingJson: parseThinkingJsonColumn(row.def_thinking_json),
  };
}

/**
 * 某一轮实际使用的模型：会话临时 ?? 成员配置 ?? 定义。三层都没有 → null。
 * 会话层只在 (sessionId, instanceId) 有行时命中，别的会话不受影响。
 */
export function resolveTurnModel(sessionId: string, instanceId: string): ResolvedModel | null {
  const row = getDb()
    .prepare(
      `SELECT model_provider_id, model_name, thinking_json
         FROM session_model_overrides WHERE session_id = ? AND instance_id = ?`,
    )
    .get(sessionId, instanceId) as SessionModelRow | undefined;
  if (row) {
    return {
      source: 'session',
      providerId: row.model_provider_id,
      modelName: row.model_name,
      thinkingJson: parseThinkingJsonColumn(row.thinking_json),
    };
  }
  return resolveMemberModel(instanceId);
}

/**
 * 成员行在不在。resolveMemberModel / resolveTurnModel 对「成员行不存在」与「成员在、三层都没有
 * 模型」都回 null——回合起点的失败关闭（AgentRunner.failTurnOnNoModel）只针对后者：成员行不在
 * 的 runner（被移出的成员留下的运行时、不经成员表构造的测试夹具）维持「不带 model 照常派发」的
 * 既有行为。只看成员行自身，不 JOIN 定义、不读模型列。
 */
export function hasMemberRow(instanceId: string): boolean {
  const row = getDb()
    .prepare('SELECT 1 FROM workspace_agent_members WHERE instance_id = ?')
    .get(instanceId);
  return row !== undefined;
}

/**
 * 给 spawn / 重配置链用的「有效定义」：成员有配置时把定义的模型三字段（modelProviderId /
 * modelName / thinkingJson）换掉，其余字段原样；override 为 null 时原样返回同一个对象。
 * 换掉的 thinkingJson 含 null——留空表示跟随模型级，不保留定义的那份。
 */
export function applyMemberModel(
  def: AgentDefinition,
  override: MemberModelRef | null,
): AgentDefinition {
  if (!override) return def;
  return {
    ...def,
    modelProviderId: override.providerId,
    modelName: override.modelName,
    thinkingJson: override.thinkingJson,
  };
}

/**
 * 组装某一轮的模型覆盖载荷（spec §6.2）：十个字段全部必填；派生值用 spawn 同一套 resolve
 * 系列算好——与 buildSpawnOpts 对同一「有效定义」的产出逐字段一致（契约测试锁死）。
 * 唯一口径不同的一项：streamIdleTimeoutMs 恒发实际供应商的有效值（缺省 600000），
 * 因为并入本轮配置时它要压过 AGENT_CONFIG 里配置模型供应商的那一份。
 *   - 供应商不存在 → 抛「供应商不存在: <id>」（与 spawn 时同一口径；spec §6.5：不静默回落）
 *   - 成员行不存在（拿不到定义，思维配置无从按层解析）→ 抛「成员不存在: <instanceId>」
 *   - 密钥经 resolveApiKey(instanceId, providerId)：成员的覆盖密钥照常优先，缺失时抛错
 */
export async function buildTurnModelOverride(
  resolved: ResolvedModel,
  instanceId: string,
): Promise<TurnModelOverride> {
  const provider = getProvider(resolved.providerId);
  if (!provider) {
    throw new Error(`供应商不存在: ${resolved.providerId}`);
  }
  const def = definitionOfMember(instanceId);
  if (!def) {
    throw new Error(`成员不存在: ${instanceId}`);
  }

  // 与 buildSpawnOpts 同序：窗口元数据 → 思维配置（按有效定义解析）→ vision → 流空闲超时 → 密钥
  const limits = await resolveModelLimits(resolved.providerId, resolved.modelName);
  const thinking = resolveThinkingConfig(applyMemberModel(def, resolved), provider);
  const vision = resolveVisionCapability(provider.id, resolved.modelName);
  // 流空闲超时恒发「实际供应商」的有效值（评审 Important #1）：接收侧按 { ...config, ...model }
  // 并入本轮配置，这一项要压过 AGENT_CONFIG 里配置模型供应商的那一份——否则临时模型换到别的
  // 供应商时沿用原供应商的超时（原供应商 0 = 不限制 → 死连接永不超时；30 秒 → 空闲即被砍）。
  // 供应商没设覆盖值时发默认 600s：线协议是 JSON，值为 undefined 的键会被丢掉，
  // 「不带键」只能表示「沿用本轮配置」，表达不了「用默认」。
  const streamIdleTimeoutMs =
    resolveStreamIdleTimeoutMsOverride(provider.streamIdleTimeoutSec) ??
    DEFAULT_STREAM_IDLE_TIMEOUT_SEC * 1000;
  const llmApiKey = await resolveApiKey(instanceId, resolved.providerId);

  return {
    modelName: resolved.modelName,
    modelBaseUrl: provider.baseUrl,
    modelPlatform: provider.platform,
    llmApiKey,
    thinking,
    // 窗口元数据（null→0=未知）：子进程 auto 阈值压缩的依据，未知则 fail-safe 跳过
    contextWindow: limits?.contextWindow ?? 0,
    outputTokens: limits?.outputTokens ?? 0,
    modelMaxTokensParam: resolveMaxTokensParam(
      provider.platform,
      resolved.modelName,
      provider.baseUrl,
    ),
    streamIdleTimeoutMs,
    vision,
  };
}
