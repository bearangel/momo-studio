// electron/src/main/task/quota-resume.ts
//
// 配额续跑机器的收尾模块（2026-11-30 产品裁定 A：派发链 LLM 失败 / 配额上限一律
// 「失败并停止」——原 2026-11-04 事故的 assigned + scheduled_at 自动续跑已退役）。
//
// 调度/解析/通知全部删除；本模块只保留 routing_json 上旧计数标记的读写：
//   - resetQuotaRetryCount：任何结局清计数（settle 两入口调用，幂等）
//   - isQuotaResumePending / readQuotaRetryCount：兼容存量行（升级前排下的
//     标记行仍可能被 executor 捞起；标记存在时按 task-driven 续跑分流）
// 新代码不得再写入 quotaRetryCount——调度入口已不存在。
import { getDb } from '../storage/db';
import { updateTask } from '../storage/tasks/repo';

/** routing_json 附加键信封（与 hub 路由三选一共存于同一 JSON 对象，互不解析） */
interface QuotaEnvelope {
  quotaRetryCount?: number;
}

/** 读行上的信封（行缺失 / 非法 JSON → 空对象，永不抛） */
function readEnvelope(taskId: string): QuotaEnvelope {
  try {
    const row = getDb()
      .prepare('SELECT routing_json FROM tasks WHERE id = ?')
      .get(taskId) as { routing_json: string | null } | undefined;
    if (!row?.routing_json) return {};
    const parsed = JSON.parse(row.routing_json) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return parsed as QuotaEnvelope;
  } catch {
    return {};
  }
}

/** 当前行上的连续配额续跑计数（无标记 = 0）——仅存量行读取 */
export function readQuotaRetryCount(taskId: string): number {
  const n = readEnvelope(taskId).quotaRetryCount;
  return typeof n === 'number' && n > 0 ? Math.floor(n) : 0;
}

/**
 * 是否配额续跑排队/在途行（兼容升级前排下的存量行：标记行到点放行走
 * resumeTask 的 task-driven 续跑，不走通用 kickoff 的 ephemeral 回合）。
 */
export function isQuotaResumePending(taskId: string): boolean {
  return readEnvelope(taskId).quotaRetryCount !== undefined;
}

/**
 * 清零连续配额计数（任何结局：成功 / needs_input / 取消 / 判死 / 失败 / 预算耗尽）。
 * 幂等——无标记时 no-op（不产生写放大）。
 */
export function resetQuotaRetryCount(taskId: string): void {
  const env = readEnvelope(taskId);
  if (env.quotaRetryCount === undefined) return;
  const raw = getDb()
    .prepare('SELECT routing_json FROM tasks WHERE id = ?')
    .get(taskId) as { routing_json: string | null } | undefined;
  if (!raw) return;
  let cleaned: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw.routing_json ?? '') as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      cleaned = parsed as Record<string, unknown>;
    }
  } catch {
    // 非法原文——按空对象处理
  }
  delete cleaned.quotaRetryCount;
  updateTask(taskId, { routingJson: JSON.stringify(cleaned) });
}
