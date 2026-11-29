// electron/src/main/agent/agent-model-ref.ts
//
// instance → agent 定义模型引用（providerId + modelName）解析的叶子模块。
// 只依赖 storage/db——dispatch-concurrency-gate 的 isBlockedForResume 与
// spawn-helpers.resolveDispatchProviderId 共用这一份 JOIN（2026-11-28 评审裁定：
// 原两处逐字拷贝已漂移——闸门那份有降级、spawn-helpers 那份直接抛——收敛到单点）。
// router-service.resolveTargetVision 的第三份拷贝不在本次范围，接入任务另行处理。
//
// 降级策略不在此处：查询异常如何处理由调用方各自决定（闸门 isBlockedForResume
// fail-safe 按不让位；spawn-helpers 直接透传给派发路径）。

import { getDb } from '../storage/db';

/** agent 定义的模型引用 */
export interface AgentModelRef {
  /** 定义的供应商 id；定义未配置供应商时为 null（闸门按「无法解析 → 不限」处理） */
  providerId: string | null;
  /** 定义的模型名（agent_definitions.model_name NOT NULL） */
  modelName: string;
}

/**
 * 解析成员实例的模型引用：workspace_agent_members → agent_definitions。
 * 成员行缺失返回 null；定义存在但未配供应商时 providerId 为 null。
 */
export function resolveAgentModelRef(instanceId: string): AgentModelRef | null {
  const row = getDb()
    .prepare(
      `SELECT d.model_provider_id AS providerId, d.model_name AS modelName
       FROM workspace_agent_members m
       JOIN agent_definitions d ON m.agent_definition_id = d.id
       WHERE m.instance_id = ?`,
    )
    .get(instanceId) as { providerId: string | null; modelName: string } | undefined;
  if (!row) return null;
  return { providerId: row.providerId ?? null, modelName: row.modelName };
}
