// electron/src/main/agent/agent-model-ref.ts
//
// instance → 成员配置模型引用（providerId + modelName）解析的叶子模块。
// 取值 = 成员配置 ?? 定义（spec 2026-12-15-member-session-model-override §5.3 #5），是解析链
// member-model.resolveMemberModel 的 SQL 投影：本模块只依赖 storage/db，import 不了解析链
// （后者依赖 provider-crud / spawn-helpers，反向引用即成环），所以这里留一份带 COALESCE 的
// JOIN——解析链改口径时这里要跟着改（tests/agent/member-model-read-sites.test.ts 在可达状态下
// 锁两者一致）。
// 与解析链的唯一差别在半截行（成员只写了供应商、没写模型名——写入路径恒同时写，只有手工改库
// 才会有）：这里逐列 COALESCE，解析链按「两列皆非空才算配置」跟随定义；消费方只取供应商。
//
// 消费方：dispatch-concurrency-gate 的 isBlockedForResume 与 spawn-helpers 的
// resolveDispatchProviderId 共用这一份 JOIN（2026-11-28 评审裁定：原两处逐字拷贝已漂移——
// 闸门那份有降级、spawn-helpers 那份直接抛——收敛到单点）。router-service.resolveTargetVision
// 的第三份拷贝不在本模块范围，接入任务另行处理。
//
// 降级策略不在此处：查询异常如何处理由调用方各自决定（闸门 isBlockedForResume
// fail-safe 按不让位；spawn-helpers 直接透传给派发路径）。

import { getDb } from '../storage/db';

/** 成员配置模型引用 */
export interface AgentModelRef {
  /** 供应商 id：成员配置的，没配则定义的；两者都没有时为 null（闸门按「无法解析 → 不限」处理） */
  providerId: string | null;
  /** 模型名：成员配置的，没配则定义的 */
  modelName: string;
}

/**
 * 解析成员实例的模型引用：成员配置（workspace_agent_members 三列）?? 定义（agent_definitions）。
 * 成员行缺失返回 null；定义存在但两处都未配供应商时 providerId 为 null。
 */
export function resolveAgentModelRef(instanceId: string): AgentModelRef | null {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(m.model_provider_id, d.model_provider_id) AS providerId,
              COALESCE(m.model_name, d.model_name) AS modelName
       FROM workspace_agent_members m
       JOIN agent_definitions d ON m.agent_definition_id = d.id
       WHERE m.instance_id = ?`,
    )
    .get(instanceId) as { providerId: string | null; modelName: string } | undefined;
  if (!row) return null;
  return { providerId: row.providerId ?? null, modelName: row.modelName };
}
