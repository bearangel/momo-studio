// electron/src/main/storage/sessions/member-identity.ts
//
// 成员实例 → 定义上的展示身份（slug / name）——零业务依赖叶子（远端会话步 3，
// 自 hub/session-server-ports.ts 的私有函数迁出）：只 import storage/db。
// 两个消费方（session-server-ports 的成员快照、hub/remote-session-open 的目标翻译）
// 都在导入环敏感区，本模块不得 import 任何 agent / im / hub 层模块。
import { getDb } from '../db';

/**
 * 成员实例 → 成员的 slug / name（定义上的展示身份；成员行或定义行不存在 → null）。
 * SQL 自 session-server-ports.ts 原样搬（定义上的展示身份口径，不走解析链——
 * 这里读的是「定义是谁」，不是「这个成员用哪个模型」）。
 */
export function identityOfInstance(instanceId: string): { slug: string; name: string } | null {
  const row = getDb()
    .prepare(
      `SELECT d.slug AS slug, d.name AS name
         FROM workspace_agent_members m
         JOIN agent_definitions d ON d.id = m.agent_definition_id
        WHERE m.instance_id = ?`,
    )
    .get(instanceId) as { slug: string; name: string } | undefined;
  return row ?? null;
}
