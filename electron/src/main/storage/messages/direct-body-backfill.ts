// electron/src/main/storage/messages/direct-body-backfill.ts
//
// 直落行补事件（远端会话 · 步 1；hub 1.15 Task 13 复验缺陷 D8 抽成叶子）：
// 已登记会话（session_remote_owners）里没有任何事件的 owner / system 行各补一条
// direct_body 事件（载荷 { body } = 行正文，seq 按该消息算 = 0）。消息行是正本，事件只给
// 它 rowid 位置——子节点 session.events 的分页按事件读，零事件的行在线上不可见
//（主节点副本里就没有这一行：任务书、系统行）。
//
// 叶子纪律：只依赖 db 与 events-repo（源码读取型锁 tests/storage/messages/
// direct-body-backfill.test.ts）。两个调用方——hub/session-server-ports.ts 的启动回填
//（不过滤：全部已登记会话）与 hub/delegation-ports.ts 的 registerRemoteOwner（按会话：
// 平行草稿接管时任务书行比登记早落库）——后者是主进程大环成员，本模块多一条依赖就
// 可能把环带进 storage 层。
//
// 直写库、不经事件缓冲：补的是已经落库的存量行，不需要（也不该）推给本机渲染层
//（D3 之后出口本就滤掉 direct_body）。
import { getDb } from '../db';
import { insertEvent, nextSeqForMessage } from './events-repo';

export interface DirectBodyBackfillResult {
  /** 补出的事件条数 */
  inserted: number;
  /** 单行补事件失败的行（跳过该行继续；怎么留痕由调用方决定——本模块不 import logger） */
  failures: ReadonlyArray<{ messageId: string; error: unknown }>;
}

/**
 * 给零事件的 owner / system 直落行补 direct_body。幂等：只处理零事件的行。
 * - `sessionId` 给定：只补该会话（调用方负责先确认它是已登记会话——JOIN 登记表，
 *   未登记的会话查不出行）
 * - `sessionId` 省略：全部已登记会话（启动回填）
 * 同一消息内 seq 与 rowid 同向的不变量照旧：经 nextSeqForMessage 现算后追加
 *（见 hub/session-server-ports.ts readEventsFromDb 的注释）。
 */
export function backfillDirectBodyEvents(input: { sessionId?: string } = {}): DirectBodyBackfillResult {
  const db = getDb();
  const bySession = input.sessionId !== undefined;
  // 「零事件」按 NOT EXISTS 判：已有事件的行（含别的写者写的）不碰
  const rows = db
    .prepare(
      `SELECT m.id AS id, m.body AS body
         FROM messages m
         JOIN session_remote_owners o ON o.session_id = m.session_id
        WHERE m.sender IN ('owner', 'system')
          ${bySession ? 'AND m.session_id = ?' : ''}
          AND NOT EXISTS (SELECT 1 FROM message_events e WHERE e.message_id = m.id)
        ORDER BY m.rowid ASC`,
    )
    .all(...(bySession ? [input.sessionId] : [])) as Array<{ id: string; body: string }>;

  let inserted = 0;
  const failures: Array<{ messageId: string; error: unknown }> = [];
  for (const row of rows) {
    try {
      insertEvent({
        messageId: row.id,
        seq: nextSeqForMessage(row.id),
        eventType: 'direct_body',
        payload: { body: row.body },
      });
      inserted += 1;
    } catch (err) {
      failures.push({ messageId: row.id, error: err });
    }
  }
  return { inserted, failures };
}
