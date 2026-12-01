// electron/src/main/agent/runtime-scope.ts
//
// 运行时作用域（2026-12-01 团队作用域设计 §4.1）：给运行时加一维「成员实例 + 团队」，
// 每个作用域一份 WarmPool + AgentRunner。作用域唯一来源是会话（sessions.team_id）——
// 同一成员实例可同时有基础作用域与若干团队作用域的运行时。
//
// 键形状单点派生（设计 D8）：运行键一律经 runtimeKey 产出、经 parseRuntimeKey 反解，
// 禁止在别处拼 `${instanceId}@${teamId}` 字符串。基础作用域的键就是 instanceId 本身，
// 所以无团队会话下既有的 `runners.get(instanceId)` 零改动即正确。
// 需要「按团队找活作用域」时不按 team_members 推导，遍历注册表键解构
// （runtime-registry 的 liveScopesOfMember / liveScopesOfTeam）。
//
// 依赖方向：叶子模块，只依赖 ../storage/db——注册表 / spawn 链可安全 import 本模块。

import { getDb } from '../storage/db';

/** 运行时作用域：成员实例 + 团队归属 */
export interface RuntimeScope {
  instanceId: string;
  /** null = 基础作用域 */
  teamId: string | null;
}

/** 运行键：基础作用域 → instanceId；团队作用域 → `${instanceId}@${teamId}` */
export function runtimeKey(scope: RuntimeScope): string {
  return scope.teamId === null ? scope.instanceId : `${scope.instanceId}@${scope.teamId}`;
}

/** 基础作用域（无团队归属） */
export function baseScope(instanceId: string): RuntimeScope {
  return { instanceId, teamId: null };
}

/**
 * 运行键反解：含 '@' → 团队作用域；否则基础作用域。
 * 空串 / '@' 开头 / '@' 结尾 → null（非法键，调用方按「不是活运行时」处理）。
 */
export function parseRuntimeKey(key: string): RuntimeScope | null {
  if (!key) return null;
  const at = key.indexOf('@');
  if (at === -1) return { instanceId: key, teamId: null };
  if (at === 0 || at === key.length - 1) return null;
  return { instanceId: key.slice(0, at), teamId: key.slice(at + 1) };
}

/** 键形状判定：含 '@' 即团队作用域键 */
export function isTeamRuntimeKey(key: string): boolean {
  return key.includes('@');
}

/** 作用域相等：instanceId 与 teamId 都相同 */
export function sameScope(a: RuntimeScope, b: RuntimeScope): boolean {
  return a.instanceId === b.instanceId && a.teamId === b.teamId;
}

/** sessions 表是否存在（sqlite_master 元数据）。库本身打不开时无从判断——返回 true：
 *  「库未初始化的静默」只认 sqlite_master 明确说没有表（先例 runtime-roles.ts 的 tasksTablePresent） */
function sessionsTablePresent(): boolean {
  try {
    return (
      getDb()
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
        .get() !== undefined
    );
  } catch {
    return true;
  }
}

/** 会话团队归属的单一读点：sessions.team_id；空串 / 行不存在 → undefined（区分「会话不存在」）。
 *  sessions 表不存在（没跑迁移的测试库）→ null（视为基础作用域，静默）；真实读库故障 →
 *  stderr 单行留痕后按「会话不存在」处理（undefined，调用方放弃，不回落 base） */
function sessionTeamId(sessionId: string): string | null | undefined {
  if (!sessionId) return undefined;
  try {
    const row = getDb()
      .prepare('SELECT team_id FROM sessions WHERE id = ?')
      .get(sessionId) as { team_id: string | null } | undefined;
    if (!row) return undefined;
    return row.team_id;
  } catch (err) {
    // 库未初始化（sessions 表不存在）只出现在没跑迁移的测试环境——静默视为基础
    // 作用域，不刷 stderr；生产里迁移先于任何 agent 回合执行，读库失败一律留痕
    if (!sessionsTablePresent()) return null;
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `会话作用域读库失败（按会话不存在处理）: sessionId=${sessionId} ${message}\n`,
    );
    return undefined;
  }
}

/**
 * 会话 → 作用域：读 `sessions.team_id`。
 * sessionId 空串或会话不存在 → null（调用方 warn 放弃，不得回落 base）。
 */
export function scopeForSession(sessionId: string, instanceId: string): RuntimeScope | null {
  const teamId = sessionTeamId(sessionId);
  if (teamId === undefined) return null;
  return { instanceId, teamId };
}

/** 会话的团队归属；sessionId 空串或会话不存在 → null */
export function teamIdForSession(sessionId: string): string | null {
  return sessionTeamId(sessionId) ?? null;
}
