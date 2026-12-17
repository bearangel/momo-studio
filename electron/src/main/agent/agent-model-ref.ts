// electron/src/main/agent/agent-model-ref.ts
//
// instance → 成员配置模型引用（providerId + modelName）解析的叶子模块。
// 取值 = 成员配置 ?? 定义（spec 2026-12-15-member-session-model-override §5.3 #5），是解析链
// member-model.resolveMemberModel 的 SQL 投影：本模块只依赖 storage/db，import 不了解析链
// （后者依赖 provider-crud / spawn-helpers，反向引用即成环），所以这里留一份 JOIN——解析链
// 改口径时这里要跟着改（tests/agent/member-model-read-sites.test.ts 在可达状态下锁两者一致）。
//
// 「成员配置在场」的判据与解析链同一条：供应商与模型名两列**都**非空才算（写入路径恒同时
// 写 / 同时清，半截行只有手工改库才会有）。半截行按没有配置处理、跟随定义——所以投影写成
// CASE WHEN 而不是逐列 COALESCE：逐列 COALESCE 会把「只有供应商」的半截行拼成
// 「成员的供应商 + 定义的模型名」这个从未存在过的组合（任务 5 评审 Minor #3，任务 6 统一）。
// 判据只有下面两个常量这一份：本模块的 resolveAgentModelRef 与闸门的在跑数 SQL
// （dispatch-concurrency-gate.countActiveDispatchRounds）都引用它们，改口径一处改。
//
// 消费方：dispatch-concurrency-gate（isBlockedForResume 的供应商解析、在跑数 SQL）。
// 派发准入（routeDispatch）自 2026-12-15 起不在这里解析——它要认会话临时模型，经主进程侧
// 的解析链 resolveTurnModel（该模块在解析链的 import 闭包里，import 不到）。
//
// 降级策略不在此处：查询异常如何处理由调用方各自决定（闸门 isBlockedForResume
// fail-safe 按不让位）。

import { getDb } from '../storage/db';

/**
 * 「成员配置 ?? 定义」的供应商列投影（与 member-model.ts memberOverrideOf 同判据）。
 * 闸门的在跑数 SQL 引用同一常量按供应商归账。
 */
export const MEMBER_OR_DEFINITION_PROVIDER_SQL =
  'CASE WHEN m.model_provider_id IS NOT NULL AND m.model_name IS NOT NULL THEN m.model_provider_id ELSE d.model_provider_id END';

/** 同一判据的模型名列投影（只在本模块的 resolveAgentModelRef 里用）。两个常量的投影写法都登记在
 *  直读锁 tests/agent/member-model-lookup-lock.test.ts 的 PROJECTION_SITES（两列各一处）——
 *  改成逐列 COALESCE 或换判据，登记的次数对不上即红 */
const MEMBER_OR_DEFINITION_MODEL_NAME_SQL =
  'CASE WHEN m.model_provider_id IS NOT NULL AND m.model_name IS NOT NULL THEN m.model_name ELSE d.model_name END';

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
 * 半截行（成员只写了一列）跟随定义。
 */
export function resolveAgentModelRef(instanceId: string): AgentModelRef | null {
  const row = getDb()
    .prepare(
      `SELECT ${MEMBER_OR_DEFINITION_PROVIDER_SQL} AS providerId,
               ${MEMBER_OR_DEFINITION_MODEL_NAME_SQL} AS modelName
        FROM workspace_agent_members m
        JOIN agent_definitions d ON d.id = m.agent_definition_id
        WHERE m.instance_id = ?`,
    )
    .get(instanceId) as { providerId: string | null; modelName: string } | undefined;
  if (!row) return null;
  return { providerId: row.providerId ?? null, modelName: row.modelName };
}
