// electron/src/main/im/session-title.ts
//
// 会话占位标题与首条消息截断命名的叶子模块：只依赖 storage/db。
// 远端会话引擎端口做「首条消息命名」时静态引本模块——不能引 session-naming / session-ops，
// 否则会把端口模块带进主进程的静态导入环。
import { getDb } from '../storage/db';

/** 快速/协作会话留空时的占位标题（Task 8 命名服务接管前的默认，spec D4） */
export const PLACEHOLDER_TITLE = '新会话';

/** 截断占位长度（spec §4.5：首条消息前 20 字符） */
const TRUNCATE_LIMIT = 20;

/** 去换行后取前 20 字符；首尾空白剔除，结果为空则返回空串（调用方跳过） */
function truncateForTitle(body: string): string {
  return body
    .replace(/[\r\n]/g, '')
    .slice(0, TRUNCATE_LIMIT)
    .trim();
}

/**
 * 首条用户消息截断占位。守卫语义（AND，缺一不可）：
 *   - title_auto=1：用户未手动改名、LLM 未替换过
 *   - title=占位：截断尚未发生过（首条消息语义，重复调用不覆盖）
 * 两个条件同时满足才更新；title_auto 保持 1（LLM 仍可接管替换）。
 */
export function applyFirstMessageTitle(sessionId: string, body: string): void {
  const truncated = truncateForTitle(body);
  if (!truncated) return; // 空消息保持占位（空串/纯空白/纯换行）
  getDb()
    .prepare(
      `UPDATE sessions SET title = ?, updated_at = ?
       WHERE id = ? AND title_auto = 1 AND title = ?`,
    )
    .run(truncated, Date.now(), sessionId, PLACEHOLDER_TITLE);
}
