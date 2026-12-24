// electron/src/main/sandbox/open-grant.ts
// 会话级「打开外部应用」授权存储（设计 2026-12-24 §5.1）：kv_store 键
// `sandbox_open_grant_session_<聊天会话 id>`，值 '1'，updated_at 记授权时间（datetime('now')）。
// 只依赖 storage/db（与 write-grant.ts 同一导入方向）——不得反向 import write-grant.ts。
// 清理挂在 write-grant.ts 的 clearSessionGrants 里：会话删除（storage/sessions/repo.ts）、
// 工作空间拆除（storage/workspace-teardown.ts）、只读委派档位（hub/delegation-ports.ts）
// 三处调用点因此全部覆盖。
import { getDb } from '../storage/db';

const KEY_PREFIX = 'sandbox_open_grant_session_';

function kvKey(sessionId: string): string {
  return `${KEY_PREFIX}${sessionId}`;
}

/** 该聊天会话是否已获「打开外部应用」授权；null（无会话上下文）恒为 false */
export function isSessionOpenGranted(sessionId: string | null): boolean {
  if (sessionId === null || sessionId === '') return false;
  const row = getDb()
    .prepare('SELECT value FROM kv_store WHERE key = ?')
    .get(kvKey(sessionId)) as { value: string } | undefined;
  // 脏值（非 '1'）按未授权处理（fail-closed）
  return row?.value === '1';
}

/** 写入 / 刷新会话级授权：重复授权只更新同一行，不产生第二条 */
export function grantSessionOpen(sessionId: string): void {
  getDb()
    .prepare(
      `INSERT INTO kv_store (key, value, updated_at) VALUES (?, '1', datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = datetime('now')`,
    )
    .run(kvKey(sessionId));
}

/** 清除单个会话的打开授权（本来不存在时 no-op；可在调用方事务内执行） */
export function clearSessionOpenGrant(sessionId: string): void {
  getDb().prepare('DELETE FROM kv_store WHERE key = ?').run(kvKey(sessionId));
}

/**
 * 列出全部会话级授权：按授权时间（updated_at）降序。
 * updated_at 为 NULL 的排在有时刻的之后（返回 grantedAt: null）；同一时刻按会话 id 升序，次序稳定。
 * 值不是 '1' 的脏行不算有效授权、不进列表（与 isSessionOpenGranted 同口径）。
 */
export function listSessionOpenGrants(): Array<{ sessionId: string; grantedAt: string | null }> {
  const rows = getDb()
    .prepare(
      `SELECT key, updated_at FROM kv_store
       WHERE key LIKE '${KEY_PREFIX}%' AND value = '1'
       ORDER BY updated_at DESC, key ASC`,
    )
    .all() as Array<{ key: string; updated_at: string | null }>;
  return rows.map((r) => ({
    sessionId: r.key.slice(KEY_PREFIX.length),
    grantedAt: r.updated_at ?? null,
  }));
}
