// electron/src/main/storage/migrations/100_session_remote_parity.ts
//
// v100：远端会话（远端会话 · 步 1，spec docs/specs/2026-12-25-remote-session-parity-design.md）
//
// 两张表：
//   - session_remote_owners：会话归属哪个远端节点（远端节点持有的会话的登记），
//     按 session_id 唯一，删会话级联清除。
//   - session_remote_bindings：本节点会话绑定到远端会话的映射（来源、远端节点 / 群组、
//     远端工作空间名、远端会话 id、远端智能体快照、已消失标记、已消费的远端序号、
//     历史是否穷尽），按 session_id 唯一，删会话级联清除；remote_session_id 非空时唯一。
// human_requests 新增 remote_session_ref 列（远端会话引用）。
//
// forward-only：一次写定，无数据迁移。
import type { Migration } from './index';

export const migration100: Migration = {
  version: 100,
  sql: `
CREATE TABLE session_remote_owners (
  session_id    TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  owner_node_id TEXT NOT NULL,
  group_id      TEXT,
  created_at    INTEGER NOT NULL
);
CREATE TABLE session_remote_bindings (
  session_id        TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  origin            TEXT NOT NULL CHECK (origin IN ('delegation','direct')),
  node_id           TEXT,
  group_id          TEXT NOT NULL,
  workspace_name    TEXT NOT NULL,
  remote_session_id TEXT,
  agents_json       TEXT,
  gone              INTEGER NOT NULL DEFAULT 0,
  last_remote_seq   INTEGER NOT NULL DEFAULT 0,
  history_exhausted INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_session_remote_rsid ON session_remote_bindings(remote_session_id) WHERE remote_session_id IS NOT NULL;
CREATE INDEX idx_session_remote_node ON session_remote_bindings(node_id);
ALTER TABLE human_requests ADD COLUMN remote_session_ref TEXT;
`,
};
