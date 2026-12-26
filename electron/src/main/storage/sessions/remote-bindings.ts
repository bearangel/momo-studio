// electron/src/main/storage/sessions/remote-bindings.ts
//
// session_remote_bindings 表 CRUD（远端会话 · 步 1）。
// 一行 = 本节点某个会话绑定到一个远端会话（迁移 100）。
// 行映射 snake_case ↔ camelCase 照 sessions/repo.ts。
import { getDb } from '../db';

export type RemoteBindingOrigin = 'delegation' | 'direct';

export interface RemoteBindingRow {
  sessionId: string;
  origin: RemoteBindingOrigin;
  nodeId: string | null;
  groupId: string;
  workspaceName: string;
  remoteSessionId: string | null;
  agentsJson: string | null;
  gone: boolean;
  lastRemoteSeq: number;
  historyExhausted: boolean;
  createdAt: number;
  updatedAt: number;
}

export type RemoteBindingPatch = Partial<
  Pick<
    RemoteBindingRow,
    'nodeId' | 'remoteSessionId' | 'agentsJson' | 'gone' | 'lastRemoteSeq' | 'historyExhausted'
  >
>;

type SqlRow = {
  session_id: string;
  origin: string;
  node_id: string | null;
  group_id: string;
  workspace_name: string;
  remote_session_id: string | null;
  agents_json: string | null;
  gone: number;
  last_remote_seq: number;
  history_exhausted: number;
  created_at: number;
  updated_at: number;
};

function rowToCamel(r: SqlRow): RemoteBindingRow {
  return {
    sessionId: r.session_id,
    origin: r.origin as RemoteBindingOrigin,
    nodeId: r.node_id,
    groupId: r.group_id,
    workspaceName: r.workspace_name,
    remoteSessionId: r.remote_session_id,
    agentsJson: r.agents_json,
    gone: r.gone === 1,
    lastRemoteSeq: r.last_remote_seq,
    historyExhausted: r.history_exhausted === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function insertRemoteBinding(input: {
  sessionId: string;
  origin: RemoteBindingOrigin;
  nodeId: string | null;
  groupId: string;
  workspaceName: string;
  remoteSessionId?: string | null;
}): RemoteBindingRow {
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO session_remote_bindings
         (session_id, origin, node_id, group_id, workspace_name, remote_session_id,
          agents_json, gone, last_remote_seq, history_exhausted, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 0, 0, 0, ?, ?)`,
    )
    .run(
      input.sessionId,
      input.origin,
      input.nodeId,
      input.groupId,
      input.workspaceName,
      input.remoteSessionId ?? null,
      now,
      now,
    );
  return getRemoteBinding(input.sessionId)!;
}

// getRemoteBinding 是摘要 / 闸的高频单行查询：模块级惰性预编译一次（closeDb 后
// 下一次 getDb 是新实例，按实例身份失效重编——见 db.ts 的 closeDb）。
type Db = ReturnType<typeof getDb>;
type Stmt = ReturnType<Db['prepare']>;
let cachedStmtDb: Db | null = null;
let cachedGetRemoteBindingStmt: Stmt | null = null;

function getRemoteBindingStmt(): Stmt {
  const db = getDb();
  if (cachedStmtDb !== db || cachedGetRemoteBindingStmt === null) {
    cachedStmtDb = db;
    cachedGetRemoteBindingStmt = db.prepare(
      'SELECT * FROM session_remote_bindings WHERE session_id = ?',
    );
  }
  return cachedGetRemoteBindingStmt;
}

export function getRemoteBinding(sessionId: string): RemoteBindingRow | null {
  const row = getRemoteBindingStmt().get(sessionId) as SqlRow | undefined;
  return row ? rowToCamel(row) : null;
}

export function findRemoteBindingByRemoteSessionId(
  remoteSessionId: string,
): RemoteBindingRow | null {
  const row = getDb()
    .prepare('SELECT * FROM session_remote_bindings WHERE remote_session_id = ?')
    .get(remoteSessionId) as SqlRow | undefined;
  return row ? rowToCamel(row) : null;
}

export function updateRemoteBinding(sessionId: string, patch: RemoteBindingPatch): void {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  if (patch.nodeId !== undefined) {
    sets.push('node_id = ?');
    values.push(patch.nodeId);
  }
  if (patch.remoteSessionId !== undefined) {
    sets.push('remote_session_id = ?');
    values.push(patch.remoteSessionId);
  }
  if (patch.agentsJson !== undefined) {
    sets.push('agents_json = ?');
    values.push(patch.agentsJson);
  }
  if (patch.gone !== undefined) {
    sets.push('gone = ?');
    values.push(patch.gone ? 1 : 0);
  }
  if (patch.lastRemoteSeq !== undefined) {
    sets.push('last_remote_seq = ?');
    values.push(patch.lastRemoteSeq);
  }
  if (patch.historyExhausted !== undefined) {
    sets.push('history_exhausted = ?');
    values.push(patch.historyExhausted ? 1 : 0);
  }
  sets.push('updated_at = ?');
  values.push(Date.now());
  getDb()
    .prepare(`UPDATE session_remote_bindings SET ${sets.join(', ')} WHERE session_id = ?`)
    .run(...values, sessionId);
}

export function listRemoteBindings(): RemoteBindingRow[] {
  const rows = getDb()
    .prepare('SELECT * FROM session_remote_bindings ORDER BY created_at ASC, session_id ASC')
    .all() as SqlRow[];
  return rows.map(rowToCamel);
}

export function isRemoteBoundSession(sessionId: string): boolean {
  return (
    getDb()
      .prepare('SELECT 1 AS hit FROM session_remote_bindings WHERE session_id = ?')
      .get(sessionId) !== undefined
  );
}
