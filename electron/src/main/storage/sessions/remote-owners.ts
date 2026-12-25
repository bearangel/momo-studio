// electron/src/main/storage/sessions/remote-owners.ts
//
// session_remote_owners 表 CRUD（远端会话 · 步 1）。
// 一行 = 某个会话归属哪个远端节点（迁移 100）；按 session_id upsert，删会话级联清除。
import { getDb } from '../db';

export function upsertRemoteOwner(input: {
  sessionId: string;
  ownerNodeId: string;
  groupId: string | null;
}): void {
  getDb()
    .prepare(
      `INSERT INTO session_remote_owners (session_id, owner_node_id, group_id, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         owner_node_id = excluded.owner_node_id,
         group_id = excluded.group_id`,
    )
    .run(input.sessionId, input.ownerNodeId, input.groupId, Date.now());
}

export function getRemoteOwner(
  sessionId: string,
): { ownerNodeId: string; groupId: string | null } | null {
  const row = getDb()
    .prepare('SELECT owner_node_id, group_id FROM session_remote_owners WHERE session_id = ?')
    .get(sessionId) as { owner_node_id: string; group_id: string | null } | undefined;
  return row ? { ownerNodeId: row.owner_node_id, groupId: row.group_id } : null;
}

export function isRemoteOwnedSession(sessionId: string): boolean {
  return (
    getDb()
      .prepare('SELECT 1 AS hit FROM session_remote_owners WHERE session_id = ?')
      .get(sessionId) !== undefined
  );
}
