// electron/src/main/workspace/crud.ts
//
// Workspace CRUD — 在 SQLite + 文件系统中创建、查询、删除一个 workspace。
// v25（spec 2026-08-31 §3.3）：team_session_id / coordinator_instance_id 退役 →
// default_agent_instance_id（默认会话 agent，语义就近迁移自 coordinator）。
// 创建即自动建「团队会话」的行为随 team_session_id 一并退役（会话创建方式
// 由 spec §4.4 快速/协作会话接管，后续 task 接线）。
// §4.3：setDefaultAgent 校验 instanceId 必须是该 ws 成员（防跨 ws 脏化）；
// 移除联动归 T3 removeMember 删除事务（本文件不重复实现），逻辑见 agent/crud.ts。
// git 初始化失败不应阻断 workspace 创建，因此单独 try/catch。

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../storage/db';
import { teardownWorkspaceRows } from '../storage/workspace-teardown';
import { logger } from '../logger';
import { clearSessionGrants, clearWorkspaceGrants } from '../sandbox/write-grant';
import type { Workspace, CreateWorkspaceInput } from './types';
import { initGitRepo } from './git';

interface WorkspaceRow {
  id: string;
  name: string;
  description: string;
  directory_path: string;
  git_initialized: number;
  created_at: string;
  owner_id: string;
  icon_emoji: string;
  default_agent_instance_id: string | null;
}

/** SQLite 行 → 领域对象（snake_case → camelCase） */
function rowToWorkspace(row: WorkspaceRow): Workspace {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    directoryPath: row.directory_path,
    gitInitialized: row.git_initialized === 1,
    createdAt: row.created_at,
    ownerId: row.owner_id,
    iconEmoji: row.icon_emoji,
    defaultAgentInstanceId: row.default_agent_instance_id,
  };
}

/**
 * D7（验收报告 2026-10-31）：目录只读探测——renderer 无 fs 权限，提交前确认
 * 弹层的数据源。resolvedPath 用主进程 path.resolve 消除相对路径/CWD 歧义。
 */
export function probeWorkspacePath(directoryPath: string): {
  exists: boolean;
  resolvedPath: string;
  hasGit: boolean;
} {
  const resolvedPath = path.resolve(directoryPath);
  const exists = fs.existsSync(resolvedPath);
  return {
    exists,
    resolvedPath,
    hasGit: exists && fs.existsSync(path.join(resolvedPath, '.git')),
  };
}

/** 创建一个新 workspace：分配 UUID → 创建目录 → git init → 写入 SQLite。
 * git init 失败仅记录警告，不抛出（git 是 nice-to-have，DB 记录才是核心）。 */
export async function createWorkspace(
  input: CreateWorkspaceInput,
  ownerUserId: string,
): Promise<Workspace> {
  const id = randomUUID();
  const dir = path.resolve(input.directoryPath);

  // 创建目录（如不存在）。workspace 直接建在该目录下，工作空间内部没有额外嵌套。
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // git init — 失败不阻断流程。D7：目录已是 git 仓时跳过——旧实现无条件
  // initGitRepo 会向既有仓覆写本地 user.name/email 并追加一条空提交（副作用）
  let gitInitialized = false;
  if (fs.existsSync(path.join(dir, '.git'))) {
    gitInitialized = true;
    logger.info('目录已是 git 仓库，跳过初始化直接复用', { dir });
  } else {
    try {
      await initGitRepo(dir);
      gitInitialized = true;
    } catch (err) {
      logger.warn('Git 初始化失败，继续创建 workspace', { error: (err as Error).message });
    }
  }

  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.name,
    input.description ?? '',
    dir,
    gitInitialized ? 1 : 0,
    ownerUserId,
    input.iconEmoji ?? '📁',
  );

  // 添加 owner 为成员（保证授权模型从一开始就有 owner 角色）
  db.prepare(
    `INSERT INTO workspace_members (workspace_id, matrix_user_id, role) VALUES (?, ?, 'owner')`,
  ).run(id, ownerUserId);


  const row = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as WorkspaceRow;
  logger.info('Workspace 已创建', { id, name: input.name, dir });
  return rowToWorkspace(row);
}

/** 列出所有 workspace，按 created_at 倒序（最新优先）。 */
export function listWorkspaces(): Workspace[] {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM workspaces ORDER BY created_at DESC').all() as WorkspaceRow[];
  return rows.map(rowToWorkspace);
}

/** 按 ID 查询，未找到返回 null。 */
export function getWorkspace(id: string): Workspace | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as WorkspaceRow | undefined;
  return row ? rowToWorkspace(row) : null;
}

/**
 * 按 ID 删除工作空间的全部数据库记录（注意：不删除磁盘上的 directory_path）。
 * 同步、纯数据库。成批删行经 `storage/workspace-teardown`（设计 2026-12-19 §5.3）：会话分组、
 * 工作空间级记忆这两处没有外键级联，`messages` / `tool_calls` 等一批表根本没有外键——
 * 按依赖顺序显式拆除，一个事务，任一步失败整体回滚、工作空间原样保留。
 * 停运行时 / 连接与清钥匙串 / 磁盘等收尾不在这里，归 `workspace/delete-workspace.ts` 的三段编排。
 */
export function deleteWorkspace(id: string): void {
  const db = getDb();
  // 会话授权 KV 键须在删行前手动补清——拆除同样不走 deleteSession 函数，否则残留且
  // 无任何清理路径（授权账本卫生红线）；且会话行一删就不知道该清哪些键了，只能先读先清
  const sessionIds = db
    .prepare('SELECT id FROM sessions WHERE workspace_id = ?')
    .all(id) as Array<{ id: string }>;
  for (const row of sessionIds) clearSessionGrants(row.id);
  const tables = teardownWorkspaceRows(id);
  // 工作空间持久授权随空间清理（spec 2026-10-03 §4）——防越权残留
  clearWorkspaceGrants(id);
  logger.info('Workspace 已删除', { id, tables });
}

/** 重命名 workspace（仅更新 name 列）。不存在时抛错。空/全空白名拒绝并抛错。 */
export function renameWorkspace(id: string, name: string): void {
  // 空名校验：trim 后为空视为空名（防止 "   " 这种全空白绕过）；存 DB 的是 trim 后的值。
  const trimmed = name.trim();
  if (!trimmed) throw new Error('工作空间名称不能为空');
  const db = getDb();
  const result = db.prepare('UPDATE workspaces SET name = ? WHERE id = ?').run(trimmed, id);
  if (result.changes === 0) throw new Error(`Workspace 不存在: ${id}`);
  logger.info('Workspace 已重命名', { id, name: trimmed });
}

/**
 * 设置/清空 workspace 的默认会话 agent（spec §4.3）。
 * instanceId 非 null 时，必须是该 ws 的成员（防跨 ws 脏化）；null 清空。
 * 移除联动归 T3 removeMember 删除事务，本函数不重复实现。
 */
export function setDefaultAgent(workspaceId: string, instanceId: string | null): void {
  const db = getDb();
  if (instanceId !== null) {
    const member = db
      .prepare('SELECT 1 FROM workspace_agent_members WHERE instance_id = ? AND workspace_id = ?')
      .get(instanceId, workspaceId);
    if (!member) {
      throw new Error(`Instance ${instanceId} 不是 workspace ${workspaceId} 的成员`);
    }
  }
  const result = db.prepare('UPDATE workspaces SET default_agent_instance_id = ? WHERE id = ?').run(
    instanceId,
    workspaceId,
  );
  if (result.changes === 0) throw new Error(`Workspace 不存在: ${workspaceId}`);
}
